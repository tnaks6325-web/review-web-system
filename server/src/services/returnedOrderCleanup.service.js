/**
 * returnedOrderCleanup.service.js — 반려·보완요청 뒤 7일 동안 변화가 없는 오더의 자동 삭제 (결정 529 · 사용자 확정 2026-12-23)
 *
 * 하루 한 번 도는 쪽은 인트라넷이다(등록한 직원에게 하루 전 알림 → 양쪽 삭제). 여기는 「지워도 되나」 판정과 삭제만 한다.
 * ★★ 사람 확인 없이 지우는 길이다 — 모르면 지우지 않는다. 판정은 judge 한 함수(목록·삭제 공용)이고, 삭제는 줄을 잠근 뒤 다시 판정한다.
 * ★★ 직원이 보완해 저장해도 상태는 「보완요청」 그대로다 → 돌려보낸 때의 원본 번호·공유 번호와 비교해 보완한 오더를 뺀다.
 * ★ 삭제 = 기존 오더 삭제와 같은 deleted_at 표시(줄·이력은 남는다). 끄기 = RETURNED_ORDER_AUTO_DELETE=0.
 */
'use strict';

const getPool = () => require('../db/pool');
const { logger } = require('../utils/logger');

const IDLE_MS = 7 * 24 * 60 * 60 * 1000;
const RETURNED = ['rejected', 'revision'];
const AUTO_BY = 'auto:returned';
const AUTO_NAME = '자동 삭제(7일 동안 변화 없음)';
const enabled = () => process.env.RETURNED_ORDER_AUTO_DELETE !== '0';

/** 마지막 메모 시각(ms) — 메모 없음 = 0 · 못 읽음 = null */
function lastMemoAt(raw) {
  if (!String(raw || '').trim()) return 0;
  try {
    const log = JSON.parse(raw);
    if (!Array.isArray(log)) return null;
    const times = log.map(m => Date.parse(m && m.at));
    // 결정 549: 가격 변동 자동알림은 직원의 「변화」가 아니다 — 삭제 시점을 미루지 않는다(못 읽는 시각은 종류와 무관하게 「모름」).
    return times.some(t => !Number.isFinite(t)) ? null : Math.max(0, ...times.filter((_, i) => log[i].kind !== 'price_alert'));
  } catch (_) { return null; }
}

/** @returns {{ idleSince: number, blocked: string[] }} blocked 가 비어 있고 7일이 지나야 지울 수 있다. */
function judge(o) {
  const blocked = [];
  if (!String(o.source_review_order_id || '').trim()) blocked.push('no_source');
  if (!o.returned_at) blocked.push('no_returned_at');
  if (o.status === 'revision' && (Number(o.source_revision || 0) !== Number(o.returned_source_revision ?? -1)
    || Number(o.sync_version || 0) !== Number(o.returned_sync_version ?? -1))) blocked.push('supplemented');
  const memoAt = lastMemoAt(o.memo_log);
  if (memoAt === null) blocked.push('memo_unreadable');
  if (o.has_campaign) blocked.push('has_campaign');
  if (o.has_worktable) blocked.push('has_worktable');
  return { idleSince: Math.max(o.returned_at ? new Date(o.returned_at).getTime() : 0, new Date(o.updated_at).getTime(), memoAt || 0), blocked };
}

// 보관된 공고도 「있음」으로 센다 — 참여 기록이 있을 수 있다.
const LINKS_SQL = `
  (COALESCE(w.linked_campaign_id, '') <> '' OR EXISTS (SELECT 1 FROM recruit_campaigns rc WHERE rc.source_work_order_id = w.id)) AS has_campaign,
  (COALESCE(w.linked_tab_sheet_id, '') <> '' OR COALESCE(w.linked_tab_name, '') <> ''
    OR EXISTS (SELECT 1 FROM trackb_work_order_links l WHERE l.work_order_id = w.id AND l.deleted_at IS NULL)) AS has_worktable`;

/** 돌려보낸 오더 전부와 지울 수 있는 때 — 읽기 전용. 언제 알리고 지울지는 인트라넷이 정한다. */
async function listReturnedOrders({ pool = getPool() } = {}) {
  if (!enabled()) return { ok: true, enabled: false, orders: [] };
  const { rows } = await pool.query(
    `SELECT w.*, ${LINKS_SQL} FROM work_orders w
      WHERE w.deleted_at IS NULL AND w.status = ANY($1::text[]) AND COALESCE(w.source_review_order_id, '') <> ''
      ORDER BY w.id`, [RETURNED]);
  return { ok: true, enabled: true, orders: rows.map(o => {
    const { idleSince, blocked } = judge(o);
    return { id: o.id, source_review_order_id: o.source_review_order_id, title: o.title || '', status: o.status, reason: o.admin_memo || '',
      idle_since: new Date(idleSince).toISOString(), due_at: new Date(idleSince + IDLE_MS).toISOString(), blocked };
  }) };
}

/** 한 건 삭제 — 인트라넷이 본 상태·변화 시각이 그대로일 때만. 거절 = { ok:false, code } · 조회 실패 = throw(삭제 0). */
async function deleteReturnedOrder(id, { status, idleSince, pool = getPool() } = {}) {
  if (!enabled()) return { ok: false, code: 'switch_off' };
  const client = await pool.connect();
  let broken;
  try {
    await client.query('BEGIN');
    // 먼저 줄을 잠그고, 연결 여부는 잠근 뒤에 새로 읽는다(기다리는 동안 붙은 공고·작업표를 놓치지 않게).
    const { rows: locked } = await client.query('SELECT id FROM work_orders WHERE id = $1 FOR UPDATE', [id]);
    const o = locked.length ? (await client.query(`SELECT w.*, ${LINKS_SQL} FROM work_orders w WHERE w.id = $1`, [id])).rows[0] : null;
    const stop = async out => { await client.query('ROLLBACK'); return out; };
    if (!o) return await stop({ ok: false, code: 'not_found' });
    if (o.deleted_at) return await stop(o.deleted_by === AUTO_BY ? { ok: true, id, alreadyDeleted: true } : { ok: false, code: 'deleted_by_other' });
    if (!RETURNED.includes(o.status)) return await stop({ ok: false, code: 'not_returned' });
    const v = judge(o);
    if (v.blocked.length) return await stop({ ok: false, code: v.blocked[0] });
    if (v.idleSince + IDLE_MS > Date.now()) return await stop({ ok: false, code: 'not_due' });
    if (o.status !== status || new Date(v.idleSince).toISOString() !== idleSince) return await stop({ ok: false, code: 'changed' });
    await client.query(
      `UPDATE work_orders SET deleted_at = NOW(), deleted_by = $2, deleted_by_name = $3, updated_at = NOW() WHERE id = $1 AND deleted_at IS NULL`,
      [id, AUTO_BY, AUTO_NAME]);
    await client.query('COMMIT');
    logger.info(`[returned-order] 자동 삭제: ${id} (${o.status} · 마지막 변화 ${idleSince})`);
    return { ok: true, id };
  } catch (e) {
    broken = await client.query('ROLLBACK').then(() => undefined, err => err);
    throw e;
  } finally { client.release(broken); }
}

/**
 * 직원이 이 오더로 일을 시작할 때(접수 · 공고 만들기 · 공고 연결) 먼저 부른다 — 자동 삭제와 같은 순간에 겹치지 않게.
 * 돌려보낸 오더면 마지막 변화를 지금으로 적는다: 삭제가 먼저면 여기서 false(이미 지워짐), 이쪽이 먼저면 삭제가 줄 잠금을 기다린 뒤 not_due 로 물러난다.
 * ★ 공고·작업표를 만들기 **전에**, 자기 트랜잭션 밖에서 부른다(바로 커밋돼야 한다).
 */
async function claimReturnedOrder(id, { pool = getPool() } = {}) {
  const woId = String(id || '').trim();
  if (!woId) return true;
  const { rows } = await pool.query(
    'UPDATE work_orders SET updated_at = NOW() WHERE id = $1 AND deleted_at IS NULL AND status = ANY($2::text[]) RETURNING id', [woId, RETURNED]);
  if (rows.length) return true;
  const { rows: gone } = await pool.query('SELECT id AS auto_deleted FROM work_orders WHERE id = $1 AND deleted_at IS NOT NULL AND deleted_by = $2', [woId, AUTO_BY]);
  return !(gone[0] && gone[0].auto_deleted);
}
const AUTO_DELETED_BODY = Object.freeze({ ok: false, code: 'WORK_ORDER_AUTO_DELETED', error: '7일 동안 변화가 없어 자동 삭제된 오더입니다. 화면을 새로고침해 주세요.' });

module.exports = { claimReturnedOrder, AUTO_DELETED_BODY, listReturnedOrders, deleteReturnedOrder, judge, IDLE_MS };
