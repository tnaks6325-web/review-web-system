/**
 * reviewerGate.service.js — 모집공고별 참여가능 리뷰어 게이트 (migration 091)
 *
 * 판정 규칙은 utils/reviewerGate.js 가 **단일 출처**(여기서는 조회·저장만).
 * 쓰기 표면 = campaign_reviewer_gates + app_settings('reviewer_gate_criteria') 두 곳뿐 —
 * 홀드·정원·시트·주문원장 무접촉(차단은 apply 게이트의 403 하나로만 작동한다).
 *
 * ★ 검색은 2000여명 전체 로드 금지(사용자 확정): 이름/전화 뒤4자리/계좌번호로 좁혀
 *   LIMIT 50 만 반환. 응답의 연락처·계좌는 뒤4자리만(데이터 최소화 — 화면공유 유출 차단).
 * ★ 이전 리뷰 상태(미작성/기한 경과)는 review_index + order_submissions 파생 — 집계 실패는
 *   fail-soft('조회 실패' 표기, 0으로 꾸미지 않음)이고 차단 판정에는 일절 미참조(표시 보조).
 */
const pool = require('../db/pool');
const { logger } = require('../utils/logger');
const {
  decideReviewerGate, globalGateEnabled, normalizeMessageType, normalizeCriteria, summarizeHistory,
} = require('../utils/reviewerGate');
const { clockStartLateralSql } = require('../utils/reviewClockStart');   // 결정 423 — 리뷰 날수 시작일 단일 출처

const CRITERIA_KEY = 'reviewer_gate_criteria';
const SEARCH_LIMIT = 50;
const MAX_CHANGES = 200;

/* ── apply 게이트 (campaign.routes apply 가 SAVEPOINT 안에서 호출 — 실패는 호출측 fail-open) ── */
async function checkApplyGate(client, campaignId, phone8) {
  const g = await client.query(
    `SELECT mode, message_type FROM campaign_reviewer_gates
      WHERE campaign_id = $1 AND phone8 = $2 AND released_at IS NULL LIMIT 1`,
    [campaignId, phone8]);
  let inGlobal = false;
  if (globalGateEnabled() && !(g.rows[0] && g.rows[0].mode === 'allow')) {
    // 전역 조회는 옵트인일 때만(평상시 왕복 순증 0). phone8 비교는 reviewers 와 같은 숫자 정규화.
    const b = await client.query(
      `SELECT 1 FROM blacklist WHERE RIGHT(REGEXP_REPLACE(phone,'[^0-9]','','g'), 8) = $1 LIMIT 1`,
      [phone8]);
    inGlobal = !!b.rows.length;
  }
  return decideReviewerGate({ gateRow: g.rows[0] || null, inGlobalBlacklist: inGlobal });
}

/* ── 예외 목록 + 이력 + 요약 (모달 기본 화면 = 저장된 예외만, 전체 리뷰어 미로드) ── */
async function listGates(campaignId, db = pool) {
  const { rows } = await db.query(
    `SELECT id, phone8, reviewer_name, mode, message_type, created_by, created_at, released_at, released_by
       FROM campaign_reviewer_gates
      WHERE campaign_id = $1
      ORDER BY created_at DESC
      LIMIT 500`, [campaignId]);
  const active = rows.filter(r => !r.released_at);
  return {
    blocks: active.filter(r => r.mode === 'block'),
    allows: active.filter(r => r.mode === 'allow'),
    history: rows,
    counts: { block: active.filter(r => r.mode === 'block').length, allow: active.filter(r => r.mode === 'allow').length },
  };
}

/* ── 리뷰어 검색 — 이름 부분일치 ∪ 숫자(전화 뒤자리·계좌번호) 부분일치 ──
   ★ 동적 WHERE 의 자리표시자↔파라미터 개수 정합이 유일한 함정(부품4g 실측 500)
     — 안 쓸 $n 을 push 하지 않는다. */
async function searchReviewers(campaignId, q, db = pool) {
  const term = String(q || '').trim();
  if (!term) return { items: [], hasMore: false, total: 0 };
  const digits = term.replace(/[^0-9]/g, '');
  const conds = [];
  const params = [];
  if (term.replace(/[0-9\s-]/g, '')) {                 // 문자 포함 → 이름 검색
    params.push(`%${term}%`);
    conds.push(`name ILIKE $${params.length}`);
  }
  if (digits.length >= 2) {                            // 숫자 → 전화 뒤자리 ∪ 계좌번호 부분일치
    params.push(`%${digits}`);
    conds.push(`REGEXP_REPLACE(phone,'[^0-9]','','g') LIKE $${params.length}`);
    params.push(`%${digits}%`);
    conds.push(`REGEXP_REPLACE(COALESCE(bank_account,''),'[^0-9]','','g') LIKE $${params.length}`);
  }
  if (!conds.length) return { items: [], hasMore: false, total: 0 };
  params.push(SEARCH_LIMIT + 1);
  const { rows } = await db.query(
    `SELECT name, phone8, phone, bank_account, status, registered_at
       FROM reviewers
      WHERE (${conds.join(' OR ')})
      ORDER BY registered_at DESC
      LIMIT $${params.length}`, params);
  const hasMore = rows.length > SEARCH_LIMIT;
  const slice = rows.slice(0, SEARCH_LIMIT);
  const p8s = [...new Set(slice.map(r => r.phone8).filter(Boolean))];

  // 이 공고 예외 행 + 전역 블랙리스트 소속 + 이전 리뷰 집계(전부 후속 주석 — 실패해도 목록은 나간다)
  let gateMap = new Map(), globalSet = new Set(), histMap = null;
  try {
    if (p8s.length) {
      const g = await db.query(
        `SELECT phone8, mode, message_type FROM campaign_reviewer_gates
          WHERE campaign_id = $1 AND phone8 = ANY($2) AND released_at IS NULL`, [campaignId, p8s]);
      g.rows.forEach(r => gateMap.set(r.phone8, r));
      const b = await db.query(
        `SELECT RIGHT(REGEXP_REPLACE(phone,'[^0-9]','','g'), 8) AS p8 FROM blacklist
          WHERE RIGHT(REGEXP_REPLACE(phone,'[^0-9]','','g'), 8) = ANY($1)`, [p8s]);
      b.rows.forEach(r => globalSet.add(r.p8));
      histMap = await _reviewHistory(p8s, db);
    } else { histMap = new Map(); }
  } catch (e) {
    logger.warn('[reviewerGate] 검색 주석 조회 실패(fail-soft): ' + e.message);
    histMap = null; // null = '조회 실패' 표기(0으로 꾸미지 않음)
  }

  const items = slice.map(r => {
    const digitsPhone = String(r.phone || '').replace(/[^0-9]/g, '');
    const acctDigits = String(r.bank_account || '').replace(/[^0-9]/g, '');
    const gate = gateMap.get(r.phone8) || null;
    return {
      name: r.name,
      phone8: r.phone8,
      phoneMasked: digitsPhone ? ('***-' + digitsPhone.slice(-4)) : '',
      accountTail: acctDigits ? ('…' + acctDigits.slice(-4)) : '',
      inGlobalBlacklist: globalSet.has(r.phone8),
      gate: gate ? { mode: gate.mode, messageType: gate.message_type } : null,
      history: histMap ? summarizeHistory(histMap.get(r.phone8) || { joined: 0 }) : summarizeHistory(null),
    };
  });
  return { items, hasMore, total: slice.length };
}

/** 이전 리뷰 집계 — 판정 일수는 설정탭 "블랙리스트 관리기준".
 *  ★ 재정의(2026-08-05 사용자 확정): 두 값 모두 **미제출 행**의 경과일수 —
 *    기한경과 = 14일↑(단 30일 미만 — 넘으면 미작성으로 승격, 이중 계수 없음) / 리뷰미작성 = 30일↑.
 *  구매 시점을 모르는 행(주문원장 미연결)은 경과일수를 셀 수 없어 건수에서 제외(누적참여에는 포함).
 *  ★ 결정 423 — 경과일수의 시작일 = utils/reviewClockStart 단일 출처(기본 = 구매양식 제출 시각 그대로 ·
 *    네이버예약리뷰 = 이용일 KST 0시). 예약 줄의 이용일을 모르면 시작일 = NULL → 세지 않는다(fail-safe · 로그 ·
 *    제출 시각으로 되돌아가지 않는다). 이용일이 아직 안 온 줄은 경과일수가 음수라 저절로 안 센다. */
async function _reviewHistory(p8s, db = pool) {
  const c = await getCriteria(db);
  const { rows } = await db.query(
    `SELECT ri.phone8,
            COUNT(*)::int AS joined,
            COUNT(*) FILTER (WHERE ri.is_submitted = TRUE OR ri.review_file_id IS NOT NULL)::int AS done,
            COUNT(*) FILTER (WHERE NOT (ri.is_submitted = TRUE OR ri.review_file_id IS NOT NULL)
                               AND clk.start_at IS NOT NULL
                               AND clk.start_at < NOW() - ($3 || ' days')::interval)::int AS nowrite,
            COUNT(*) FILTER (WHERE NOT (ri.is_submitted = TRUE OR ri.review_file_id IS NOT NULL)
                               AND clk.start_at IS NOT NULL
                               AND clk.start_at < NOW() - ($2 || ' days')::interval
                               AND clk.start_at >= NOW() - ($3 || ' days')::interval)::int AS overdue,
            COUNT(*) FILTER (WHERE NOT (ri.is_submitted = TRUE OR ri.review_file_id IS NOT NULL)
                               AND os.submitted_at IS NOT NULL AND clk.start_at IS NULL)::int AS clock_unknown
       FROM review_index ri
       LEFT JOIN order_submissions os
              ON os.sheet_id = ri.sheet_id AND os.tab_name = ri.tab_name
             AND os.sheet_row = ri.row_index AND os.deleted_at IS NULL
       JOIN LATERAL (${clockStartLateralSql({ alias: 'ri', submittedAt: 'os.submitted_at' })}) clk ON TRUE
      WHERE ri.phone8 = ANY($1)
      GROUP BY ri.phone8`,
    [p8s, String(c.overdueDays), String(c.nowriteDays)]);
  const m = new Map();
  let unknown = 0;
  rows.forEach(r => { m.set(r.phone8, r); unknown += Number(r.clock_unknown) || 0; });
  if (unknown) logger.warn(`[reviewerGate] 블랙 집계 — 네이버예약리뷰 이용일을 확인하지 못한 미제출 줄 ${unknown}건은 기한경과·미작성으로 세지 않음(fail-safe)`);
  return m;
}

/* ── 등록리뷰어DB 목록 주석(누적참여·이전 리뷰·블랙리스트) — 페이지 행(≤200)만 배치 집계 ──
   rows: [{phone8, phone, subPhone8s:[]}] → 같은 순서의 배열 반환.
   ★ 누적참여·미작성·기한경과는 **본인+타계정 phone8 합산**(사용자 지시 "타계정 포함").
   ★ 실패는 호출측 fail-soft('?') — 여기서는 throw 그대로 올린다(조용한 0 금지). */
async function annotateReviewerRows(rows, db = pool) {
  const list = Array.isArray(rows) ? rows : [];
  const all = [...new Set(list.flatMap(r => [r.phone8, ...(r.subPhone8s || [])]).filter(p => p && p.length === 8))];
  const hist = all.length ? await _reviewHistory(all, db) : new Map();
  let blkMap = new Map();
  if (all.length) {
    const b = await db.query(
      `SELECT RIGHT(REGEXP_REPLACE(phone,'[^0-9]','','g'), 8) AS p8, reason, added_by, added_at
         FROM blacklist
        WHERE RIGHT(REGEXP_REPLACE(phone,'[^0-9]','','g'), 8) = ANY($1)`, [all]);
    b.rows.forEach(r => blkMap.set(r.p8, r));
  }
  const zero = { joined: 0, done: 0, nowrite: 0, overdue: 0 };
  return list.map(r => {
    const own = hist.get(r.phone8) || zero;
    const subs = (r.subPhone8s || []).map(p => hist.get(p) || zero);
    const sum = (k) => (Number(own[k]) || 0) + subs.reduce((a, h) => a + (Number(h[k]) || 0), 0);
    const blk = blkMap.get(r.phone8) || null;
    return {
      stats: {
        joined: sum('joined'), joinedSub: subs.reduce((a, h) => a + (Number(h.joined) || 0), 0),
        done: sum('done'), nowrite: sum('nowrite'), overdue: sum('overdue'),
      },
      candidate: sum('nowrite') >= 1,   // 미작성 1건↑ = 블랙리스트 후보(표시만 — 자동 차단 없음)
      blacklisted: blk ? { reason: blk.reason || '', addedBy: blk.added_by || '', addedAt: blk.added_at } : null,
    };
  });
}

/* ── ★★ 블랙리스트 → 공고별 「참여 불가」 자동 반영 (결정 050 개정 · 사용자 확정 2026-11-05 「b」) ──
   종전(Q1=B)은 공고 팝업의 「모두 차단」을 누르는 순간의 명단을 복사했다 → 나중에 추가한 사람은 이미 차단을 눌러 둔
   공고에서 빠졌다(운영 실측 11/05: 진행 공고 17곳 모두 「모두 차단」을 눌러 둠 · 그중 1곳에 1명 누락).
   이제 ① 블랙리스트에 넣는 순간 보관 안 된 공고 전부에 ② 새로 만드는 공고에는 만들 때 블랙리스트 전원을 「참여 불가」로 넣는다.
   ★ 대상 = 보관(archived_at) 안 된 공고 전부(작성중·게시중·마감) — 마감 뒤 다시 여는 공고도 빠지지 않게.
   ★ 그 공고에 이미 활성 행(허용 예외 'allow' · 이미 차단)이 있으면 건드리지 않는다 — 사람이 정한 예외가 이긴다.
   ★ 보이는 문구 = 'closed'(「마감」 — 기존 차단 3,641건 중 3,639건과 같음).
   ★ 푸는 쪽은 종전 그대로 — 블랙리스트에서 빼면 그 번호의 모든 공고 차단을 함께 푼다(releaseCampaignBlocks). */
const AUTO_BLOCK_BY = (by) => (String(by || '').slice(0, 60) + ' · 블랙리스트 자동').trim();
/* ★ 등록과 공고 생성이 겹치면(Codex 리뷰) 등록 쪽 공고 훑기가 새 공고 커밋 전에 끝나고, 새 공고 쪽 명단 읽기가 등록 커밋 전에
   끝나 둘 다 놓칠 수 있다 → 같은 트랜잭션 잠금으로 줄을 세운다. 새 공고 쪽은 공고가 커밋된 **뒤** 잠그므로,
   등록이 먼저 잠그면 새 공고 쪽이 기다렸다가 등록된 명단을 보고, 새 공고 쪽이 먼저면 등록 쪽 훑기가 새 공고를 본다. */
const PROPAGATION_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtext('blacklist_campaign_blocks'))`;
async function _inTx(db, fn) {
  const client = typeof db.connect === 'function' ? await db.connect() : null;
  const q = client || db;
  try {
    if (client) await q.query('BEGIN');
    await q.query(PROPAGATION_LOCK_SQL);
    const out = await fn(q);
    if (client) await q.query('COMMIT');
    return out;
  } catch (err) {
    if (client) { try { await q.query('ROLLBACK'); } catch (_) { /* noop */ } }
    throw err;
  } finally { if (client) client.release(); }
}

async function blockOnOpenCampaigns({ phone8, name, by }, db = pool) {
  const p8 = String(phone8 || '').replace(/[^0-9]/g, '').slice(-8);
  if (p8.length !== 8) return { added: 0 };
  const { rowCount } = await db.query(
    `INSERT INTO campaign_reviewer_gates (campaign_id, phone8, reviewer_name, mode, message_type, created_by)
     SELECT c.id, $1, $2, 'block', 'closed', $3
       FROM recruit_campaigns c
      WHERE c.archived_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM campaign_reviewer_gates g
                         WHERE g.campaign_id = c.id AND g.phone8 = $1 AND g.released_at IS NULL)
     ON CONFLICT DO NOTHING`,
    [p8, String(name || '').slice(0, 40), AUTO_BLOCK_BY(by)]);
  return { added: rowCount | 0 };
}

/** 새 공고 — 블랙리스트 전원을 이 공고의 「참여 불가」로 넣는다(공고가 커밋된 뒤 · 등록과 같은 잠금). */
async function blockBlacklistOnCampaign(campaignId, by, db = pool) {
  if (!campaignId) return { added: 0 };
  return _inTx(db, async (q) => {
    const { rowCount } = await q.query(
      `INSERT INTO campaign_reviewer_gates (campaign_id, phone8, reviewer_name, mode, message_type, created_by)
       SELECT $1, b.p8, b.name, 'block', 'closed', $2
         FROM (SELECT DISTINCT ON (p8) p8, LEFT(COALESCE(name, ''), 40) AS name
                 FROM (SELECT RIGHT(REGEXP_REPLACE(phone,'[^0-9]','','g'), 8) AS p8, name, added_at FROM blacklist) x
                WHERE LENGTH(p8) = 8
                ORDER BY p8, added_at DESC) b
        WHERE NOT EXISTS (SELECT 1 FROM campaign_reviewer_gates g
                           WHERE g.campaign_id = $1 AND g.phone8 = b.p8 AND g.released_at IS NULL)
       ON CONFLICT DO NOTHING`,
      [String(campaignId), AUTO_BLOCK_BY(by)]);
    return { added: rowCount | 0 };
  });
}

/* ── 전역 블랙리스트 등록/해제 — 등록리뷰어DB 토글(즉시 적용, 사용자 확정) ──
   기존 blacklist 테이블(001, phone UNIQUE) 재사용. 등록 = 같은 트랜잭션에서 보관 안 된 공고 전부에 「참여 불가」(위 개정).
   (CAMPAIGN_REVIEWER_GATE_GLOBAL 옵트인은 종전 그대로 — 꺼져 있다.) */
async function setGlobalBlacklist({ phone, on, reason, by, name }, db = pool) {
  const clean = String(phone || '').replace(/[^0-9]/g, '');
  if (clean.length < 8) throw new Error('전화번호가 올바르지 않습니다.');
  if (on) {
    // name = 옛 관리자 창구(/api/blacklist add)가 적어 보낸 이름 — 없으면 종전대로 리뷰어 명부의 이름
    return _inTx(db, async (q) => {
      const { rows: [b] } = await q.query(
        `INSERT INTO blacklist (phone, name, reason, added_by)
         SELECT $1, COALESCE(NULLIF($4, ''), (SELECT name FROM reviewers WHERE REGEXP_REPLACE(phone,'[^0-9]','','g') = $1 LIMIT 1)), $2, $3
         ON CONFLICT (phone) DO UPDATE SET name = COALESCE(NULLIF($4, ''), blacklist.name),
                                           reason = EXCLUDED.reason, added_by = EXCLUDED.added_by, added_at = NOW()
         RETURNING name`,
        [clean, String(reason || '').slice(0, 200), String(by || ''), String(name || '').trim()]);
      const { added } = await blockOnOpenCampaigns({ phone8: clean, name: b && b.name, by }, q);
      return { on: true, campaignBlocksAdded: added };
    });
  }
  /* ★★ 블랙리스트 해제 = 다시 참여 가능 (사용자 확정 2026-10-01 — "똑같이 풀어져야 한다")
       공고별 "참여 불가"(campaign_reviewer_gates block)는 별개 표라, 블랙리스트만 지우면 리뷰어에게는
       계속 "마감"으로 보였다(실측: 이미정 39곳 · 다른 6명 31곳). 해제할 때 그 번호의 공고별 차단도
       **같은 트랜잭션에서** 함께 푼다(묻지 않는다). ★ 'allow'(허용 예외)는 무접촉 · 소프트 해제(이력 보존). */
  const client = typeof db.connect === 'function' ? await db.connect() : null;
  const q = client || db;
  try {
    if (client) await q.query('BEGIN');
    await q.query(`DELETE FROM blacklist WHERE REGEXP_REPLACE(phone,'[^0-9]','','g') = $1`, [clean]);
    const { released } = await releaseCampaignBlocks(clean, by, q);
    if (client) await q.query('COMMIT');
    return { on: false, campaignBlocksReleased: released };
  } catch (err) {
    if (client) { try { await q.query('ROLLBACK'); } catch (_) { /* noop */ } }
    throw err;
  } finally { if (client) client.release(); }
}

/* ── 블랙리스트를 풀어도 공고별 차단은 남는다 (2026-10-01 이미정 건) ──
   공고별 [🚫 리뷰어] 의 "참여 불가"(campaign_reviewer_gates mode='block')는 전역 블랙리스트와
   **별개 표**라, 등록리뷰어DB에서 블랙리스트를 풀어도 그대로 남아 리뷰어에게는 계속 "마감"으로 보였다
   (실측: 공고 39곳 · 그중 모집 중 7곳). 해제 응답이 남은 개수를 말하고, 사람이 확인하면 함께 푼다.
   ★ 'block' 만 센다·푼다 — 사람이 정한 허용 예외('allow')는 건드리지 않는다.
   ★ 소프트 해제(released_at) — 관리 이력은 보존(applyGateChanges 와 같은 규율). */
async function countCampaignBlocks(phone, db = pool) {
  const p8 = String(phone || '').replace(/[^0-9]/g, '').slice(-8);
  if (p8.length !== 8) return null;
  const { rows: [r] } = await db.query(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE c.status = 'active' AND c.archived_at IS NULL)::int AS live
       FROM campaign_reviewer_gates g
       LEFT JOIN recruit_campaigns c ON c.id = g.campaign_id
      WHERE g.phone8 = $1 AND g.mode = 'block' AND g.released_at IS NULL`, [p8]);
  return { total: r.total | 0, live: r.live | 0 };
}

async function releaseCampaignBlocks(phone, by, db = pool) {
  const p8 = String(phone || '').replace(/[^0-9]/g, '').slice(-8);
  if (p8.length !== 8) throw new Error('전화번호가 올바르지 않습니다.');
  const { rowCount } = await db.query(
    `UPDATE campaign_reviewer_gates SET released_at = NOW(), released_by = $2
      WHERE phone8 = $1 AND mode = 'block' AND released_at IS NULL`, [p8, String(by || '').slice(0, 100)]);
  return { released: rowCount | 0 };
}

/* ── 공고별 팝업 상단용: 전역 블랙리스트 목록(+이 공고 예외 상태·이전 리뷰) ── */
async function listGlobalBlacklist(campaignId, db = pool) {
  const { rows } = await db.query(
    `SELECT b.name, b.reason, b.added_by, b.added_at,
            REGEXP_REPLACE(b.phone,'[^0-9]','','g') AS digits,
            RIGHT(REGEXP_REPLACE(b.phone,'[^0-9]','','g'), 8) AS p8
       FROM blacklist b
      ORDER BY b.added_at DESC
      LIMIT 200`);
  const p8s = [...new Set(rows.map(r => r.p8).filter(p => p && p.length === 8))];
  let hist = null;
  try { hist = p8s.length ? await _reviewHistory(p8s, db) : new Map(); }
  catch (e) { logger.warn('[reviewerGate] 블랙리스트 이력 집계 실패(fail-soft): ' + e.message); }
  return rows.map(r => ({
    name: r.name || '',
    phone8: r.p8,
    phoneMasked: r.digits ? ('***-' + r.digits.slice(-4)) : '',
    reason: r.reason || '',
    inGlobalBlacklist: true,
    history: hist ? summarizeHistory(hist.get(r.p8) || { joined: 0 }) : summarizeHistory(null),
  }));
}

/* ── 일괄 적용 — 기존 활성 행 release 후 INSERT(append-only = 관리 이력 보존) ── */
async function applyGateChanges(campaignId, changes, adminName, db = pool) {
  const list = Array.isArray(changes) ? changes.slice(0, MAX_CHANGES) : [];
  const applied = [];
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    for (const ch of list) {
      const p8 = String(ch && ch.phone8 || '').replace(/[^0-9]/g, '');
      const mode = ch && ch.mode;
      if (p8.length !== 8 || !['block', 'allow', 'clear'].includes(mode)) continue;
      await client.query(
        `UPDATE campaign_reviewer_gates SET released_at = NOW(), released_by = $3
          WHERE campaign_id = $1 AND phone8 = $2 AND released_at IS NULL`,
        [campaignId, p8, adminName || '']);
      if (mode === 'block' || mode === 'allow') {
        await client.query(
          `INSERT INTO campaign_reviewer_gates (campaign_id, phone8, reviewer_name, mode, message_type, created_by)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [campaignId, p8, String(ch.name || '').slice(0, 40), mode,
           mode === 'block' ? normalizeMessageType(ch.messageType) : null, adminName || '']);
      }
      applied.push({ phone8: p8, mode });
    }
    await client.query('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_e) { /* noop */ }
    throw e;
  } finally {
    client.release();
  }
  return { applied };
}

/* ── 블랙리스트 관리기준 (app_settings 1키 — 신규 테이블 0) ── */
async function getCriteria(db = pool) {
  try {
    const { rows } = await db.query(`SELECT value FROM app_settings WHERE key = $1`, [CRITERIA_KEY]);
    return normalizeCriteria(rows.length ? JSON.parse(rows[0].value || '{}') : null);
  } catch (e) {
    logger.warn('[reviewerGate] 기준 조회 실패(기본값 폴백): ' + e.message);
    return normalizeCriteria(null);
  }
}

async function saveCriteria(raw, db = pool) {
  const c = normalizeCriteria(raw);
  await db.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [CRITERIA_KEY, JSON.stringify(c)]);
  return c;
}

/* ── 다른 공고 참여자 불러오기 — 새 공고에서 「참여 불가」로 일괄 표시할 후보 (결정 498)
   ★ 읽기 전용. 차단 저장은 종전 applyGateChanges 한 길(사람이 [선택 적용]을 눌러야 저장).
   ★ 참여자 = 이 공고에 실제로 자리를 잡았거나 구매양식을 낸 사람:
        campaign_applications 의 applied(만료 전 홀드)·submitted·confirmed(레거시) ∪
        그 공고에 연결된 작업표(linked_sheet_id/linked_tab_name)의 취소 안 된 주문(수동제출 포함).
     expired·cancelled 는 자리를 돌려준 상태라 세지 않는다.
   ★ 키는 소유자(로그인) phone8 — 타계정 명의 구매는 못 잡는다(기존 게이트와 같은 문서화된 한계). */
const IMPORT_SOURCE_LIMIT = 60;

// $1 = 공고 id 배열 → (campaign_id, p8, name) 한 사람당 공고마다 1행. 목록의 「참여 N명」과 불러오기가 같은 식을 쓴다.
// ★ 결정 530 — 「참여자」 조각(_PARTS_CTE)은 한 벌: 명단 만들기(_PARTICIPANTS_SQL)와 참여하는 순간 확인(personParticipatedIn)이 같이 쓴다.
const _PARTS_CTE = `
  WITH src AS (
    SELECT id, COALESCE(linked_sheet_id,'') AS sheet_id, COALESCE(linked_tab_name,'') AS tab_name
      FROM recruit_campaigns WHERE id = ANY($1::text[])
  ), parts AS (
    SELECT ca.campaign_id AS cid, ca.phone8 AS p8, ca.applicant_name AS nm,
           COALESCE(ca.owner_phone8, ca.phone8) AS owner8, ca.owner_reviewer_id AS owner_id
      FROM campaign_applications ca
     WHERE ca.campaign_id = ANY($1::text[]) AND COALESCE(ca.phone8,'') <> ''
       AND (ca.status IN ('submitted','confirmed')
            OR (ca.status = 'applied' AND (ca.expires_at IS NULL OR ca.expires_at > NOW())))
    UNION ALL
    SELECT src.id AS cid, RIGHT(REGEXP_REPLACE(COALESCE(os.phone,''),'[^0-9]','','g'), 8) AS p8, os.orderer AS nm,
           NULL AS owner8, os.owner_reviewer_id AS owner_id
      FROM src JOIN order_submissions os
        ON os.sheet_id = src.sheet_id AND os.tab_name = src.tab_name AND os.deleted_at IS NULL
     WHERE src.sheet_id <> '' AND src.tab_name <> ''
  )`;
const _PARTICIPANTS_SQL = `${_PARTS_CTE}
  SELECT cid, p8, MAX(NULLIF(BTRIM(nm),'')) AS name FROM parts
   WHERE LENGTH(p8) = 8
   GROUP BY cid, p8 ORDER BY cid, p8`;

/** 불러올 수 있는 공고 목록(최근 순) — 이 공고 자신은 뺀다. 실패는 호출측이 알린다(0으로 꾸미지 않음).
 *  검색어(q)가 있으면 최근 60개가 아니라 **전체 공고**에서 이름으로 찾는다(결정 519) — 띄어쓰기·대소문자는 무시하고 낱말이 모두 들어 있어야 한다. */
async function listImportSources(campaignId, db = pool, q = '') {
  const words = String(q || '').slice(0, 100).split(/\s+/).filter(Boolean)
    .map(w => '%' + w.replace(/[\\%_]/g, '\\$&') + '%');
  const { rows } = await db.query(
    `SELECT id, title, status, created_at FROM recruit_campaigns
      WHERE id <> $1${words.length ? ` AND REGEXP_REPLACE(COALESCE(title,''), '\\s+', '', 'g') ILIKE ALL($2::text[])` : ''}
      ORDER BY created_at DESC LIMIT ${IMPORT_SOURCE_LIMIT}`, words.length ? [String(campaignId), words] : [String(campaignId)]);
  const joined = new Map();
  if (rows.length) {
    const parts = await db.query(_PARTICIPANTS_SQL, [rows.map(r => r.id)]);
    parts.rows.forEach(r => joined.set(r.cid, (joined.get(r.cid) || 0) + 1));
  }
  return rows.map(r => ({ id: r.id, title: r.title || '', status: r.status || '', createdAt: r.created_at, joined: joined.get(r.id) || 0 }));
}

/** 한 공고의 참여자 → 이 공고(targetId)의 현재 차단·허용 상태를 함께 돌려준다. 최대 MAX_CHANGES 명. */
async function listImportParticipants(targetId, sourceId, db = pool) {
  const src = String(sourceId || '');
  if (!src || src === String(targetId)) return { ok: false, error: '불러올 공고를 다시 골라 주세요.' };
  const exists = await db.query('SELECT 1 FROM recruit_campaigns WHERE id = $1', [src]);
  if (!exists.rows.length) return { ok: false, error: '그 공고를 찾을 수 없습니다.' };
  const { rows } = await db.query(_PARTICIPANTS_SQL, [[src]]);
  const total = rows.length;
  const p8all = rows.map(r => r.p8);
  const gateMap = new Map();
  const nameMap = new Map();
  if (p8all.length) {
    const g = await db.query(
      `SELECT phone8, mode FROM campaign_reviewer_gates
        WHERE campaign_id = $1 AND phone8 = ANY($2) AND released_at IS NULL`, [String(targetId), p8all]);
    g.rows.forEach(r => gateMap.set(r.phone8, r.mode));
  }
  // 아직 아무 상태가 없는 사람을 앞에 — 인원이 한도를 넘어도 [선택 적용] 뒤 다시 불러오면 나머지가 이어서 나온다.
  const todo = rows.filter(r => !gateMap.has(r.p8));
  const gated = rows.filter(r => gateMap.has(r.p8));
  const slice = todo.concat(gated).slice(0, MAX_CHANGES);
  if (slice.length) {
    const n = await db.query(`SELECT phone8, name FROM reviewers WHERE phone8 = ANY($1)`, [slice.map(r => r.p8)]);
    n.rows.forEach(r => { if (r.name) nameMap.set(r.phone8, r.name); });
  }
  const modes = Array.from(gateMap.values());
  return {
    ok: true, total, capped: todo.length > MAX_CHANGES, limit: MAX_CHANGES,
    counts: { todo: todo.length, block: modes.filter(m => m === 'block').length, allow: modes.filter(m => m === 'allow').length },
    items: slice.map(r => ({
      phone8: r.p8,
      name: nameMap.get(r.p8) || r.name || '',
      phoneMasked: '***-' + String(r.p8).slice(-4),
      gateMode: gateMap.get(r.p8) || '',
    })),
  };
}

/** 여러 공고의 참여자(한 사람 한 번) — 인트라넷 오더의 투입금지설정이 쓴다. 정의는 _PARTICIPANTS_SQL 한 곳. */
async function listParticipantsOfCampaigns(campaignIds, db = pool) {
  const ids = Array.from(new Set((campaignIds || []).map(String).filter(Boolean)));
  if (!ids.length) return [];
  const { rows } = await db.query(_PARTICIPANTS_SQL, [ids]);
  const byP8 = new Map();
  rows.forEach(r => { if (!byP8.has(r.p8)) byP8.set(r.p8, { phone8: r.p8, name: r.name || '' }); else if (!byP8.get(r.p8).name && r.name) byP8.get(r.p8).name = r.name; });
  return Array.from(byP8.values());
}

/** 이 사람이 그 공고들 중 하나에 지금 참여 중인가(자리 잡음·제출) — 참여하는 순간 확인용(결정 530).
 *  같은 사람 = 이번에 쓰는 이름의 번호(phones) · 로그인 번호로 한 타계정 참여(owner8) · 번호를 바꾼 뒤에도 남는 사람 id(owner_id).
 *  ★ 내 타계정 목록에 적힌 남이 **자기 계정으로** 한 참여는 내 참여가 아니다(목록은 소유 증명이 아니다 — 1인 1회 판정과 같은 기준). */
async function personParticipatedIn(campaignIds, { ownerPhone8, phones, ownerReviewerId }, db = pool) {
  const ids = Array.from(new Set((campaignIds || []).map(String).filter(Boolean)));
  const p8s = Array.from(new Set((phones || []).map(String).filter(p => p.length === 8)));
  if (!ids.length || !p8s.length) return false;
  const { rows } = await db.query(`${_PARTS_CTE}
  SELECT 1 FROM parts
   WHERE p8 = ANY($2::text[]) OR owner8 = $3 OR owner_id = $4::uuid
   LIMIT 1`, [ids, p8s, String(ownerPhone8 || ''), ownerReviewerId || null]);
  return rows.length > 0;
}

module.exports = {
  countCampaignBlocks, releaseCampaignBlocks, blockOnOpenCampaigns, blockBlacklistOnCampaign,
  checkApplyGate, listGates, searchReviewers, applyGateChanges,
  getCriteria, saveCriteria,
  annotateReviewerRows, setGlobalBlacklist, listGlobalBlacklist,
  listImportSources, listImportParticipants, listParticipantsOfCampaigns, personParticipatedIn, IMPORT_SOURCE_LIMIT,
  CRITERIA_KEY, SEARCH_LIMIT, MAX_CHANGES,
};
