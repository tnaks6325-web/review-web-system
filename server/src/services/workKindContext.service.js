// ═══════════════════════════════════════════════════════════════════════════
// 탭의 체험단 종류(리뷰/블로그) 조회 — 소비처 단일 출처 (099 · 블로그체험단 M2)
//
// 판정 규칙 자체는 `utils/workKind`(resolveWorkKind: 공고 > 탭)가 소유하고, 여기서는
// **그 두 값을 한 번에 읽어 오는 일**만 한다. 소비처가 각자 SQL 을 쓰면 조용히 갈라진다
// (리뷰타입에서 이미 밟은 자리 — reviewTypeContext 와 같은 모양·같은 규율).
//
// ★ 공고 LATERAL 은 utils/campaignTabLateral 공유 조각(gid 폴백 · 값이 있는 최신 공고).
// ★ 조회 실패는 **null**(= 판정 불가) — 호출부가 "종전 동작"으로 접는다. 모른다고 블로그로
//   단정하면 리뷰 작업의 준비 행 기준이 통째로 바뀐다(오탐이 훨씬 비싸다).
// ★ 실패는 캐시에 넣지 않는다 — 일시 장애를 60초 굳히지 않는다.
// ═══════════════════════════════════════════════════════════════════════════
const { resolveWorkKind } = require('../utils/workKind');
const { campaignColLateral } = require('../utils/campaignTabLateral');
const { logger } = require('../utils/logger');

const CAMPAIGN_WORK_KIND_LATERAL = campaignColLateral('work_kind', 'wk');

let _pool;
function _db() { if (!_pool) _pool = require('../db/pool'); return _pool; }
function __setPoolForTest(p) { _pool = p || null; _cache.clear(); }

const TTL = Number(process.env.WORK_KIND_CACHE_MS || 60 * 1000);
const _cache = new Map();   // `${sheetId}\u0000${tabName}` → { v, ts }

/**
 * @returns {Promise<string|null>} 'review' | 'blog' | null(판정 불가 — 종전 동작)
 */
const _keyOf = (sheetId, tabName) => `${sheetId}\u0000${tabName}`;
function _fresh(key) {
  const hit = _cache.get(key);
  return hit && Date.now() - hit.ts < TTL ? hit : null;
}

async function workKindForTab({ sheetId, tabName, client } = {}) {
  if (!sheetId || !tabName) return null;
  const key = _keyOf(sheetId, tabName);
  const hit = _fresh(key);
  if (hit) return hit.v;

  let v = null;
  try {
    const db = client || _db();
    const { rows } = await db.query(
      `SELECT c.work_kind AS tab_work_kind, wk.work_kind AS camp_work_kind
         FROM tab_configs c${CAMPAIGN_WORK_KIND_LATERAL}
        WHERE c.sheet_id = $1 AND c.tab_name = $2
        LIMIT 1`,
      [sheetId, tabName]
    );
    const r = rows[0];
    if (!r) return null;                       // 미등록 탭 — 캐시에 넣지 않는다(접수되면 바로 보이게)
    v = resolveWorkKind({ campaignKind: r.camp_work_kind, tabKind: r.tab_work_kind });
  } catch (e) {
    logger.warn(`[workKind] 탭 체험단 종류 조회 실패(종전 동작): ${e.message}`);
    return null;
  }
  _cache.set(key, { v, ts: Date.now() });
  return v;
}

/**
 * ★ 결정 571 — 잠금 트랜잭션 **안**에서 쓰는 판: 풀 연결을 빌리지 않는다. 캐시가 살아 있으면 문장 0,
 * 없으면 그 client 로 SAVEPOINT 안에서 읽는다. 실패 = null(판정 불가 — 종전 동작)이고 트랜잭션은 산다.
 */
async function workKindForTabInTx({ sheetId, tabName, client } = {}) {
  if (!sheetId || !tabName || !client) return null;
  const hit = _fresh(_keyOf(sheetId, tabName));
  if (hit) return hit.v;
  try { await client.query('SAVEPOINT work_kind'); } catch (_) { return null; }
  let failed = false;
  const watched = { query: async (sql, params) => { try { return await client.query(sql, params); } catch (e) { failed = true; throw e; } } };
  const v = await workKindForTab({ sheetId, tabName, client: watched });
  if (failed) await client.query('ROLLBACK TO SAVEPOINT work_kind');
  await client.query('RELEASE SAVEPOINT work_kind');
  return v;
}

/**
 * 여러 탭을 한 번에 — 검색 결과처럼 탭이 섞인 목록용(행마다 조회하면 왕복이 폭증한다).
 * ★ `reviewTypesForTabs` 와 같은 모양: 중복 제거 후 탭당 1회(그마저도 60초 캐시가 흡수).
 * @returns {Promise<Map<string, 'review'|'blog'|null>>} 키 = `${sheetId} ${tabName}`
 */
async function workKindsForTabs(pairs) {
  const out = new Map();
  const uniq = [];
  for (const p of pairs || []) {
    if (!p || !p.sheetId || !p.tabName) continue;
    const k = `${p.sheetId} ${p.tabName}`;
    if (!out.has(k)) { out.set(k, null); uniq.push(p); }
  }
  for (const p of uniq) {
    out.set(`${p.sheetId} ${p.tabName}`, await workKindForTab(p));
  }
  return out;
}

module.exports = { workKindForTab, workKindForTabInTx, workKindsForTabs, __setPoolForTest, CAMPAIGN_WORK_KIND_LATERAL };
