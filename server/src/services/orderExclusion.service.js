'use strict';
/**
 * orderExclusion.service.js — 인트라넷 리뷰오더의 「타 공고 참여자 투입금지설정」 (결정 500)
 *
 * 인트라넷 오더가 고른 「이전 오더」들의 공고 참여자를, 이 오더로 만든 공고의 「참여 불가」(campaign_reviewer_gates)에 맞춘다.
 *
 * ★ 한 함수(reconcileCampaign)가 다 한다 — 공고를 만들 때 · 오더를 고쳐 다시 보낼 때 · 직원이 [오더 기준으로 다시 맞추기]를 누를 때 같은 식.
 *   멱등(여러 번 돌려도 같은 결과) · 늘 「원하는 상태」로 맞춘다: 빠진 사람은 넣고, 이 기능이 넣었는데 지금은 대상이 아닌 사람은 푼다.
 * ★ 사람이 정한 것은 건드리지 않는다:
 *     - 이미 활성 행(직원이 정한 차단·허용 예외 · 다른 자동 차단)이 있는 사람 = 그대로
 *     - 이 기능이 넣은 차단을 직원이 직접 푼 사람(released_by 가 이 기능 표지가 아님) = 다시 넣지 않는다
 *     - 푸는 것도 이 기능이 넣은 행(created_by = 표지)만
 * ★ 오더 id → 공고: work_orders.source_review_order_id → linked_campaign_id(+ 그 오더를 원본으로 만든 공고). 아직 공고가 없는 오더는
 *   「공고 없음」으로 돌려준다(조용히 0명으로 꾸미지 않는다).
 * ★ 참여자 정의 = reviewerGate.service._PARTICIPANTS_SQL 한 곳(결정 498 · 사본 0).
 */
const pool = require('../db/pool');
const { logger } = require('../utils/logger');
const gate = require('./reviewerGate.service');

const AUTO_BY = '타 공고 참여자 투입금지설정(오더)';
const MAX_SOURCE_ORDERS = 20;

/** 요청 값 → 깨끗한 인트라넷 오더 id 배열. undefined(옛 인트라넷) = undefined 그대로, 깨진 모양 = { error }. */
function normalizeExcludeSourceOrders(raw, ownSourceId = '') {
  if (raw === undefined) return { provided: false };
  if (raw === null) return { provided: true, ids: [] };
  let v = raw;
  if (typeof v === 'string') { try { v = JSON.parse(v || '[]'); } catch (_) { return { provided: true, error: '타 공고 참여자 투입금지설정 값을 읽을 수 없습니다.' }; } }
  if (!Array.isArray(v)) return { provided: true, error: '타 공고 참여자 투입금지설정 값을 읽을 수 없습니다.' };
  const ids = [];
  for (const x of v) {
    const id = String(x == null ? '' : x).trim();
    if (!id) continue;
    if (id.length > 100) return { provided: true, error: '타 공고 참여자 투입금지설정의 오더 번호가 너무 깁니다.' };
    if (id === String(ownSourceId || '')) continue;      // 자기 자신은 뺀다
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length > MAX_SOURCE_ORDERS) return { provided: true, error: `타 공고 참여자 투입금지설정은 오더 ${MAX_SOURCE_ORDERS}건까지 고를 수 있습니다.` };
  return { provided: true, ids };
}

/** 인트라넷 오더 id 들 → { campaignIds, resolved:[{sourceOrderId, campaignIds}], unresolved:[sourceOrderId] } */
async function resolveSourceOrders(sourceOrderIds, db = pool) {
  const ids = (sourceOrderIds || []).map(String).filter(Boolean);
  if (!ids.length) return { campaignIds: [], resolved: [], unresolved: [] };
  const { rows } = await db.query(
    `SELECT w.source_review_order_id AS sid,
            COALESCE(ARRAY(
              SELECT DISTINCT cid FROM (
                SELECT NULLIF(w.linked_campaign_id, '') AS cid
                UNION ALL SELECT c.id FROM recruit_campaigns c WHERE c.source_work_order_id = w.id
              ) x WHERE cid IS NOT NULL), '{}') AS cids
       FROM work_orders w
      WHERE w.source_review_order_id = ANY($1::text[]) AND w.deleted_at IS NULL`, [ids]);
  const bySid = new Map(rows.map(r => [r.sid, (r.cids || []).filter(Boolean)]));
  const resolved = [], unresolved = [], all = [];
  ids.forEach(id => {
    const c = bySid.get(id) || [];
    if (c.length) { resolved.push({ sourceOrderId: id, campaignIds: c }); c.forEach(x => all.push(x)); }
    else unresolved.push(id);
  });
  return { campaignIds: Array.from(new Set(all)), resolved, unresolved };
}

/**
 * 한 공고의 투입금지를 「원하는 상태」로 맞춘다.
 * @param {string} campaignId  맞출 공고(이 오더로 만든 새 공고)
 * @param {string[]} sourceOrderIds 인트라넷 오더 id 들(이 오더가 고른 이전 오더)
 * @returns {Promise<{added:number, released:number, desired:number, unresolved:string[]}>}
 */
async function reconcileCampaign(campaignId, sourceOrderIds, db = pool, opts = {}) {
  const cid = String(campaignId || '');
  if (!cid) return { added: 0, released: 0, desired: 0, unresolved: [] };
  const { campaignIds, unresolved } = await resolveSourceOrders(sourceOrderIds, db);
  const people = (await gate.listParticipantsOfCampaigns(campaignIds.filter(x => x !== cid), db));
  const desired = new Map(people.map(p => [p.phone8, p.name]));
  // opts.inTx — 호출자가 이미 트랜잭션을 열어 둔 클라이언트를 넘긴 경우(오더 저장과 한 몸으로 맞춘다). 아니면 여기서 연다.
  const client = !opts.inTx && typeof db.connect === 'function' ? await db.connect() : null;
  const q = client || db;
  try {
    if (client) await q.query('BEGIN');
    // 같은 공고를 동시에 맞추는 두 요청이 서로 다른 선택으로 뒤엉키지 않게 공고 하나당 한 번에 하나(트랜잭션이 끝나면 풀린다)
    await q.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, ['order-exclusion:' + cid]);
    // 1) 이 기능이 넣었는데 이제 대상이 아닌 사람 = 해제(소프트 — 이력 보존)
    const keep = Array.from(desired.keys());
    const rel = await q.query(
      `UPDATE campaign_reviewer_gates SET released_at = NOW(), released_by = $2
        WHERE campaign_id = $1 AND created_by = $2 AND released_at IS NULL AND mode = 'block'
          AND NOT (phone8 = ANY($3::text[]))`, [cid, AUTO_BY, keep]);
    // 2) 빠진 사람 = 넣는다. 이미 활성 행이 있거나, 직원이 이 기능의 차단을 직접 푼 사람은 건너뛴다.
    let added = 0;
    if (keep.length) {
      const names = keep.map(p => String(desired.get(p) || '').slice(0, 40));
      const ins = await q.query(
        `INSERT INTO campaign_reviewer_gates (campaign_id, phone8, reviewer_name, mode, message_type, created_by)
         SELECT $1, t.p8, t.nm, 'block', 'closed', $2
           FROM UNNEST($3::text[], $4::text[]) AS t(p8, nm)
          WHERE NOT EXISTS (SELECT 1 FROM campaign_reviewer_gates g
                             WHERE g.campaign_id = $1 AND g.phone8 = t.p8 AND g.released_at IS NULL)
            AND NOT EXISTS (SELECT 1 FROM campaign_reviewer_gates g
                             WHERE g.campaign_id = $1 AND g.phone8 = t.p8 AND g.created_by = $2
                               AND g.released_at IS NOT NULL AND COALESCE(g.released_by, '') <> $2)
         ON CONFLICT DO NOTHING`, [cid, AUTO_BY, keep, names]);
      added = ins.rowCount | 0;
    }
    if (client) await q.query('COMMIT');
    return { added, released: rel.rowCount | 0, desired: desired.size, unresolved };
  } catch (err) {
    if (client) { try { await q.query('ROLLBACK'); } catch (_) { /* noop */ } }
    throw err;
  } finally { if (client) client.release(); }
}

/** 작업오더(리뷰웹 id) 하나에 딸린 모든 공고를 그 오더의 현재 선택으로 맞춘다. 결과 = 공고별 합계. */
async function reconcileForWorkOrder(workOrderId, db = pool, opts = {}) {
  const { rows: [wo] } = await db.query(
    `SELECT id, linked_campaign_id, exclude_source_orders FROM work_orders WHERE id = $1 AND deleted_at IS NULL`, [String(workOrderId || '')]);
  if (!wo) return { ok: false, campaigns: 0, added: 0, released: 0, unresolved: [] };
  const ids = Array.isArray(wo.exclude_source_orders) ? wo.exclude_source_orders.map(String) : [];
  const { rows } = await db.query(
    `SELECT DISTINCT cid FROM (
        SELECT NULLIF($2, '') AS cid
        UNION ALL SELECT c.id FROM recruit_campaigns c WHERE c.source_work_order_id = $1
     ) x WHERE cid IS NOT NULL`, [wo.id, wo.linked_campaign_id || '']);
  let added = 0, released = 0, unresolved = [];
  for (const r of rows) {
    const out = await reconcileCampaign(r.cid, ids, db, opts);
    added += out.added; released += out.released; unresolved = out.unresolved;
  }
  return { ok: true, campaigns: rows.length, added, released, unresolved };
}

/** 공고를 만든 직후 — 그 공고의 원본 오더(source_work_order_id)의 선택으로 맞춘다. 원본 오더가 없으면 아무것도 안 한다. */
async function reconcileNewCampaign(campaignId, sourceWorkOrderId, db = pool) {
  if (!campaignId || !sourceWorkOrderId) return { ok: true, skipped: true, added: 0, released: 0, unresolved: [] };
  const { rows: [wo] } = await db.query(
    `SELECT exclude_source_orders FROM work_orders WHERE id = $1 AND deleted_at IS NULL`, [String(sourceWorkOrderId)]);
  const ids = wo && Array.isArray(wo.exclude_source_orders) ? wo.exclude_source_orders.map(String) : [];
  if (!ids.length) return { ok: true, skipped: true, added: 0, released: 0, unresolved: [] };
  return { ok: true, ...(await reconcileCampaign(campaignId, ids, db)) };
}

/** 이 공고에 걸린 오더와 그 선택 — 공고 창 안내와 참여 순간 확인이 같이 쓴다. 공고가 없으면 null. */
async function _selectionOfCampaign(campaignId, db) {
  const { rows: [c] } = await db.query(`SELECT id, source_work_order_id FROM recruit_campaigns WHERE id = $1`, [String(campaignId)]);
  if (!c) return null;
  const { rows: [wo] } = await db.query(
    `SELECT id, title, exclude_source_orders FROM work_orders
      WHERE deleted_at IS NULL AND (id = $2 OR linked_campaign_id = $1) ORDER BY (id = $2) DESC LIMIT 1`, [String(campaignId), String(c.source_work_order_id || '')]);
  return { wo: wo || null, ids: wo && Array.isArray(wo.exclude_source_orders) ? wo.exclude_source_orders.map(String) : [] };
}

/**
 * 참여하는 순간 확인(결정 530) — 이 사람이 「투입금지로 고른 오더」의 공고에 **지금** 참여 중이면 true.
 * ★ 저장해 둔 명단(reconcileCampaign)은 공고 생성·오더 저장·[다시 맞추기] 때만 만들어진다 — 두 공고가 동시에 모집 중이면
 *   그 뒤에 들어온 사람을 못 막는다(2026-12-17 두 지점 14명). 명단은 그대로 두고, 신청 때 한 번 더 본다.
 * ★ 읽기 전용 · 호출자가 사람 단위 잠금(camp_hold_owner) 안에서 부른다(두 공고를 동시에 눌러도 하나만).
 * ★ 직원이 정한 예외가 이긴다: 허용 예외(활성 allow) · 이 기능의 차단을 직원이 직접 푼 기록 = 통과(reconcileCampaign 과 같은 규율).
 */
async function blockedByLiveParticipation(db, { campaignId, ownerPhone8, holdPhone8, ownerReviewerId }) {
  const cid = String(campaignId || '');
  const sel = await _selectionOfCampaign(cid, db);
  if (!sel || !sel.ids.length) return false;
  const { campaignIds } = await resolveSourceOrders(sel.ids, db);
  const others = campaignIds.filter(x => x !== cid);
  if (!others.length) return false;
  const phones = [ownerPhone8, holdPhone8];
  if (!(await gate.personParticipatedIn(others, { ownerPhone8, phones, ownerReviewerId }, db))) return false;
  const { rows: ex } = await db.query(
    `SELECT 1 FROM campaign_reviewer_gates
      WHERE campaign_id = $1 AND phone8 = ANY($2::text[])
        AND ((mode = 'allow' AND released_at IS NULL)
          OR (created_by = $3 AND released_at IS NOT NULL AND COALESCE(released_by, '') <> $3))
      LIMIT 1`, [cid, phones, AUTO_BY]);
  return !ex.length;
}

/** 공고 창 안내용 — 이 공고에 걸린 오더 선택이 무엇인지(읽기 전용). */
async function describeForCampaign(campaignId, db = pool) {
  const sel = await _selectionOfCampaign(campaignId, db);
  if (!sel) return null;
  const { wo, ids } = sel;
  if (!wo || !ids.length) return { workOrderId: wo ? wo.id : '', sourceOrders: [] };
  const { rows } = await db.query(
    `SELECT source_review_order_id AS sid, title FROM work_orders WHERE source_review_order_id = ANY($1::text[]) AND deleted_at IS NULL`, [ids]);
  const titleBy = new Map(rows.map(r => [r.sid, r.title || '']));
  const { unresolved } = await resolveSourceOrders(ids, db);
  return {
    workOrderId: wo.id,
    sourceOrders: ids.map(id => ({ sourceOrderId: id, title: titleBy.get(id) || '(리뷰웹에서 찾을 수 없는 오더)', hasCampaign: !unresolved.includes(id) })),
  };
}

/** 직원이 [오더 기준으로 다시 맞추기]를 눌렀을 때 — 이 공고 하나를 그 공고에 걸린 오더의 현재 선택으로 맞춘다. */
async function syncCampaign(campaignId, db = pool) {
  const info = await describeForCampaign(campaignId, db);
  if (!info || !info.workOrderId) return { ok: false, error: '이 공고와 연결된 인트라넷 오더를 찾을 수 없습니다.' };
  const ids = info.sourceOrders.map(o => o.sourceOrderId);
  const out = await reconcileCampaign(campaignId, ids, db);
  return { ok: true, ...out, sourceOrders: info.sourceOrders };
}

/**
 * 인트라넷이 보낸 선택을 저장하고 그 오더의 공고를 맞춘다 — 접수·원본 수정 응답 직전에 부른다.
 * ★ 한 트랜잭션 + 오더 행 잠금: 저장과 맞추기가 한 몸이라, 맞추기가 실패하면 저장도 되돌아간다(재전송이 같은 일을 다시 한다).
 * ★ 원본 번호(revision) 순서를 지킨다: 요청의 번호가 저장된 번호와 다르면(더 새 수정이 이미 반영됨) 덮어쓰지 않는다 — 새 수정의 래퍼가 자기 선택을 맞춘다.
 * ★ 선택이 같아도, 비어 있어도 맞춘다 — 이전에 맞추기가 실패한 뒤 같은 요청을 다시 받았을 때 풀리지 않은 차단이 남지 않게(멱등).
 * @returns {Promise<{ applied:boolean, skipped?:string, added?:number, released?:number, campaigns?:number, unresolved?:string[] }>}
 */
async function persistSelection(workOrderId, ids, requestRevision, db = pool) {
  const id = String(workOrderId || '');
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows: [wo] } = await client.query(
      `SELECT id, source_revision FROM work_orders WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
    if (!wo) { await client.query('ROLLBACK'); return { applied: false, skipped: 'no_work_order' }; }
    const stored = Number(wo.source_revision || 0);
    const asked = Number(requestRevision);
    if (Number.isFinite(asked) && asked > 0 && stored !== asked) {
      await client.query('ROLLBACK');
      return { applied: false, skipped: 'stale_revision', stored, asked };
    }
    await client.query(`UPDATE work_orders SET exclude_source_orders = $2::jsonb WHERE id = $1`, [id, JSON.stringify(ids || [])]);
    const out = await reconcileForWorkOrder(id, client, { inTx: true });
    await client.query('COMMIT');
    return { applied: true, added: out.added, released: out.released, campaigns: out.campaigns, unresolved: out.unresolved };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    throw err;
  } finally { client.release(); }
}

module.exports = {
  AUTO_BY, MAX_SOURCE_ORDERS,
  normalizeExcludeSourceOrders, resolveSourceOrders,
  reconcileCampaign, reconcileForWorkOrder, reconcileNewCampaign, describeForCampaign, syncCampaign, persistSelection,
  blockedByLiveParticipation,
};
