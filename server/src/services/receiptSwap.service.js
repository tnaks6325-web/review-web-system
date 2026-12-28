/**
 * receiptSwap.service.js — 영수증리뷰 [다른 영수증으로 바꾸기] 실행부 (결정 533 · 사용자 확정 2026-12-25 · migration 257).
 *
 * 무슨 일을 하나
 *   참여가 확정된(submitted) 리뷰 전 참여의 영수증이 네이버에서 「인식할 수 없는 영수증」 · 「이미 쓴 영수증」 · 「다른 지점」으로 나올 때,
 *   그 영수증을 「문제 영수증」으로 표시하고(이유·누가·언제) 안 쓴 영수증 한 장을 같은 참여에 새로 붙인다. 문제 영수증은 다시 배정되지 않는다.
 *   참여 · 주문 · 작업표 줄(사람 줄) · 참여일 · 리뷰 마감일은 그대로 — 영수증만 바뀐다.
 *
 * 어떻게 (한 트랜잭션)
 *   영수증 자리(receipt_pool 한 줄)와 작업표 줄은 pool.seq 로 1:1 이다. 그래서 두 영수증의 줄 번호(seq)를 **맞바꾼다**:
 *     새 영수증 → 사람이 앉은 줄(S1) · 문제 영수증 → 새 영수증이 있던 빈 줄(S2) · 두 줄의 「영수증」 칸 글자(N번)도 맞교환.
 *   (탭, 줄번호) 유일 색인을 지키려고 문제 영수증을 NULL 로 잠깐 비웠다가 마지막에 S2 를 준다. 신청(receipt_pool_id)은 새 영수증을 가리킨다.
 *   ★ 문제 영수증도 모집 수(취소 아닌 영수증)에 그대로 든다(status 는 open 그대로 — 결정 444 불변식). 배정·남은 영수증 수에서만 빠진다(`problem_at`).
 *   ★ 문제 영수증의 참여일·마감일은 비워 새 영수증이 이어받는다 — 그날 참여 수(결정 485)가 두 번 세이지도, 옛 날짜가 남지도 않는다.
 *   ★ 새 영수증 고르기 = receiptPool.pickReceiptInTx 하나(사본 판정 금지 · SKIP LOCKED · 문제 영수증 제외 · 줄이 비어 있을 때만).
 *
 * 잠금 순서(결정 439): 탭 잠금(sheetless_worktable) → 공고 행 → 참여 잠금(camp_tab_daily) → 영수증 줄 → 작업표 줄 → 신청.
 *   참여(apply)는 공고 행 → camp_tab_daily 순이라 같은 방향 — 마지막 한 장을 새 참여자와 동시에 노려도 한 쪽만 받는다.
 *   40P01(교착)이 나면 통째로 되돌려진 상태라 처음부터 다시 한다(최대 3번) — 업무 거절은 다시 하지 않는다.
 *
 * 남용 방지: 리뷰어는 **같은 공고에서 한 사람당 1번**(receipt_swap_log 의 리뷰어 줄 · `_reviewerSwapCount` 하나로 센다). 취소하고 다시 참여해도, 타계정으로 참여해도 같은 1번이다. 직원은 제한 없음. 리뷰를 낸(영수증 「리뷰 냄」) 참여는 둘 다 거절.
 * ★ 영수증 파일 번호는 이 파일의 어떤 응답에도 싣지 않는다 · 새 영수증이 없으면 아무것도 바꾸지 않는다(기회도 안 쓴다).
 */
'use strict';

const { logger } = require('../utils/logger');

function _pool() { return require('../db/pool'); }

/** 리뷰어가 고르는 이유 3가지(자유 입력 없음). 코드 → 화면 글자. */
const REVIEWER_REASONS = Object.freeze({
  unreadable: '영수증이 인식되지 않아요',
  used: '이미 쓴 영수증이라고 나와요',
  other_store: '다른 매장으로 나와요',
});
/** 직원은 위 셋 + 직원 판단. */
const STAFF_REASONS = Object.freeze({ ...REVIEWER_REASONS, staff_other: '직원이 확인해서 뺐어요' });
const REVIEWER_SWAP_LIMIT = 1;
const REVIEWER_CANCEL_MARK_LIMIT = 1;   // 결정 539 — 취소하면서 「영수증 문제」로 표시할 수 있는 횟수(같은 공고 · 한 사람)
const SWAP_DEADLOCK_ATTEMPTS = 3;

class SwapError extends Error {
  constructor(code, extra = {}) { super(code); this.name = 'SwapError'; this.code = code; this.extra = extra; }
}

const REVIEWER_MESSAGES = Object.freeze({
  reason: '어떤 문제인지 골라 주세요.',
  not_joined: '참여 확인이 끝난 뒤에 바꿀 수 있어요. 잠시 뒤에 다시 눌러 주세요.',
  reviewed: '리뷰를 이미 올려서 영수증을 바꿀 수 없어요.',
  limit: '영수증은 한 번만 바꿀 수 있어요. 또 문제가 있으면 1:1문의로 알려 주세요.',
  no_receipt: '지금은 바꿔 드릴 영수증이 없어요. 잠시 뒤에 다시 눌러 보시거나 1:1문의로 알려 주세요.',
  forbidden: '본인 참여만 바꿀 수 있어요.',
  busy: '지금은 바꿀 수 없어요. 잠시 뒤에 다시 눌러 주세요.',
  ok: '새 영수증으로 바꿨어요. 이전 영수증은 이제 쓰지 마세요.',
});
const STAFF_MESSAGES = Object.freeze({
  action: '알 수 없는 동작입니다.',
  reason: '이유를 골라 주세요.',
  not_found: '이 줄을 찾지 못했습니다. 새로고침 후 다시 시도해 주세요.',
  not_receipt: '영수증 자리가 아닌 줄입니다.',
  not_joined: '리뷰어 참여가 확정된 줄만 바꿀 수 있습니다(참여자가 없는 빈 줄은 [이 영수증 쓰지 않기]를 쓰세요).',
  reviewed: '리뷰를 이미 낸 참여라 영수증을 바꿀 수 없습니다.',
  no_receipt: '바꿔 줄 안 쓴 영수증이 없습니다. 영수증을 더 붙이거나 [다시 쓰기]로 되살려 주세요.',
  taken: '이미 리뷰어에게 간 영수증입니다 — [다른 영수증으로 바꾸기]를 쓰세요.',
  already_problem: '이미 문제 영수증으로 표시돼 있습니다.',
  not_problem: '문제 영수증이 아닙니다.',
  busy: '지금은 바꿀 수 없습니다. 잠시 뒤에 다시 눌러 주세요.',
  ok_swap: '다른 영수증으로 바꿨습니다.',
  ok_unuse: '이 영수증을 쓰지 않도록 표시했습니다.',
  ok_restore: '다시 쓸 수 있게 되살렸습니다.',
});

const _sleep = ms => new Promise(r => setTimeout(r, ms));
const _label = (n) => require('../utils/receiptPool').receiptPoolLabel(n);
const _header = () => require('../utils/worktablePlan').RECEIPT_POOL_HEADER;

/** 트랜잭션 하나를 돌린다 — SwapError 는 거절 본문으로, 40P01 은 처음부터 다시. */
async function _run(fn) {
  for (let attempt = 1; attempt <= SWAP_DEADLOCK_ATTEMPTS; attempt++) {
    const client = await _pool().connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) { /* 연결이 이미 끊김 */ }
      if (e instanceof SwapError) return { ok: false, code: e.code, ...e.extra };
      if (e && e.code === '40P01' && attempt < SWAP_DEADLOCK_ATTEMPTS) {
        logger.warn(`[receiptSwap] 교착(40P01) — 처음부터 다시 ${attempt + 1}/${SWAP_DEADLOCK_ATTEMPTS}`);
        await _sleep(20 + Math.floor(Math.random() * 80) * attempt);
        continue;
      }
      logger.error(`[receiptSwap] 실패: ${e && e.message}`);
      return { ok: false, code: 'busy', pgCode: e && e.code };
    } finally {
      client.release();
    }
  }
  return { ok: false, code: 'busy' };
}

/** ★ 잠금 순서의 첫 세 칸 — 탭 → 공고 행 → 참여(camp_tab_daily). 이 아래에서만 영수증 줄·작업표 줄을 잠근다. */
async function _lockTabInTx(client, sheetId, tabName) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`sheetless_worktable:${sheetId}:${tabName}`]);
  await client.query('SELECT id FROM recruit_campaigns WHERE linked_sheet_id = $1 AND linked_tab_name = $2 ORDER BY id FOR UPDATE', [sheetId, tabName]);
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('camp_tab_daily:' || $1::text), hashtext($2::text))`, [sheetId, tabName]);
}

function _checkReason(reason, allowed) {
  const r = String(reason == null ? '' : reason);
  if (!Object.prototype.hasOwnProperty.call(allowed, r)) throw new SwapError('reason');
  return r;
}

async function _logInTx(client, { workOrderId, sheetId, tabName, action, applicationId = null, fromPoolId = null, toPoolId = null, reason = null, actorKind, actor }) {
  await client.query(
    `INSERT INTO receipt_swap_log (work_order_id, sheet_id, tab_name, action, application_id, from_pool_id, to_pool_id, reason, actor_kind, actor)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [workOrderId == null ? null : String(workOrderId), sheetId, tabName, action, applicationId, fromPoolId, toPoolId, reason, actorKind, String(actor || '').slice(0, 100) || null]);
}

/**
 * 이 사람이 이 공고에서 이미 바꾼 횟수 — 실행(거절)과 화면(버튼) 판정이 함께 쓰는 하나뿐인 셈.
 * 사람 = 신청의 owner_reviewer_id(로그인한 사람 · 타계정 참여 포함). 주인을 모르는 옛 신청은 그 신청 한 건만 센다.
 * 취소한 신청도 센다(신청 행은 지워지지 않는다) — 취소 후 재참여로 횟수가 되살아나지 않게.
 */
async function _reviewerSwapCount(db, applicationId, action = 'swap') {
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS n
       FROM campaign_applications me
       JOIN campaign_applications a ON a.campaign_id = me.campaign_id AND (a.id = me.id OR a.owner_reviewer_id = me.owner_reviewer_id)
       JOIN receipt_swap_log l ON l.application_id = a.id AND l.action = $2 AND l.actor_kind = 'reviewer'
      WHERE me.id = $1`, [Number(applicationId) || 0, action]);
  return rows[0] ? rows[0].n : 0;
}

/**
 * 바꾸기 본체 — 잠금 안에서 신청 · 영수증 · 줄을 다시 읽고 판정한 뒤 맞바꾼다.
 * @param {object} p { applicationId, sheetId, tabName, reason, actorKind('reviewer'|'staff'), actor, ownerReviewerId?, rowId? }
 *   리뷰어 = applicationId + ownerReviewerId(본인 확인을 한 번 더) · 직원 = rowId(작업표 줄) 로 신청을 찾는다.
 */
async function _swapInTx(client, p) {
  const { sheetId, tabName, reason, actorKind, actor } = p;
  await _lockTabInTx(client, sheetId, tabName);

  // ① 신청 · 지금 영수증(P1) — 잠금 안에서 다시 읽는다
  let app, p1;
  if (p.applicationId != null) {
    const { rows } = await client.query(
      `SELECT ca.id, ca.status, ca.owner_reviewer_id, ca.order_submission_id, ca.receipt_pool_id
         FROM campaign_applications ca WHERE ca.id = $1 FOR UPDATE`, [p.applicationId]);
    app = rows[0];
    if (!app || app.receipt_pool_id == null) throw new SwapError('not_joined');
    if (actorKind === 'reviewer' && (!app.owner_reviewer_id || String(app.owner_reviewer_id) !== String(p.ownerReviewerId))) throw new SwapError('forbidden');
    if (app.status !== 'submitted') throw new SwapError('not_joined');
    const r = await client.query(`SELECT * FROM receipt_pool WHERE id = $1 AND sheet_id = $2 AND tab_name = $3 FOR UPDATE`, [app.receipt_pool_id, sheetId, tabName]);
    p1 = r.rows[0];
  } else {
    const { rows: part } = await client.query(
      `SELECT seq FROM campaign_participants WHERE id = $1 AND sheet_id = $2 AND tab_name = $3 AND deleted_at IS NULL`, [p.rowId, sheetId, tabName]);
    if (!part.length) throw new SwapError('not_found');
    const r = await client.query(`SELECT * FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3 FOR UPDATE`, [sheetId, tabName, part[0].seq]);
    p1 = r.rows[0];
    if (!p1) throw new SwapError('not_receipt');
    const a = await client.query(
      `SELECT ca.id, ca.status, ca.owner_reviewer_id, ca.order_submission_id, ca.receipt_pool_id
         FROM campaign_applications ca WHERE ca.receipt_pool_id = $1 AND ca.status = 'submitted' ORDER BY ca.id DESC LIMIT 1 FOR UPDATE`, [p1.id]);
    app = a.rows[0];
    if (!app) throw new SwapError('not_joined');
  }
  if (!p1 || p1.seq == null || p1.status !== 'open') throw new SwapError('not_joined');
  if (p1.problem_at) throw new SwapError('not_joined');
  if (p1.reviewed_at) throw new SwapError('reviewed');

  // ② 사람이 앉은 줄(S1) — 같은 주문이 앉아 있어야 한다(참여 확정 도중이면 거절) · 리뷰 냄 판정 = 줄 삭제·취소와 같은 함수
  const { rows: s1rows } = await client.query(
    `SELECT id, seq, order_submission_id FROM campaign_participants WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3 AND deleted_at IS NULL FOR UPDATE`,
    [sheetId, tabName, p1.seq]);
  const s1 = s1rows[0];
  if (!s1 || !s1.order_submission_id || !app.order_submission_id || String(s1.order_submission_id) !== String(app.order_submission_id)) throw new SwapError('not_joined');
  const done = await require('./trackB.service').rowReviewDoneInTx(client, { rowId: s1.id, sheetId, tabName, seq: s1.seq });
  if (done !== false) throw new SwapError('reviewed');

  // ③ 남용 방지 — 리뷰어는 같은 공고에서 한 사람당 1번(탭 잠금 안이라 같은 사람의 두 참여가 동시에 눌러도 1번)
  if (actorKind === 'reviewer' && await _reviewerSwapCount(client, app.id) >= REVIEWER_SWAP_LIMIT) throw new SwapError('limit');

  // ④ 새 영수증 — 배정과 같은 함수(문제 영수증 제외 · SKIP LOCKED · 줄이 비어 있을 때만). 없으면 아무것도 바꾸지 않는다.
  const p2 = await require('./receiptPool.service').pickReceiptInTx(client, { sheetId, tabName, emptyRowOnly: true });
  if (!p2) throw new SwapError('no_receipt');
  const { rows: s2rows } = await client.query(
    `SELECT id, seq, order_submission_id FROM campaign_participants WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3 AND deleted_at IS NULL FOR UPDATE`,
    [sheetId, tabName, p2.seq]);
  const s2 = s2rows[0];
  if (!s2 || s2.order_submission_id) throw new SwapError('no_receipt');   // 줄이 사라졌거나 누가 앉았다 — 옮기지 않는다(fail-closed)

  // ⑤ 맞바꾸기 — (탭, 줄번호) 유일 색인: P1 을 잠깐 비우고 → P2 를 S1 에 → P1 을 S2 에
  const s1seq = Number(p1.seq), s2seq = Number(p2.seq);
  await client.query(`UPDATE receipt_pool SET seq = NULL, updated_at = NOW() WHERE id = $1`, [p1.id]);
  await client.query(
    `UPDATE receipt_pool SET seq = $2, updated_at = NOW(),
            joined_date = (SELECT joined_date FROM receipt_pool WHERE id = $3),
            review_deadline = (SELECT review_deadline FROM receipt_pool WHERE id = $3)
      WHERE id = $1`, [p2.id, s1seq, p1.id]);
  await client.query(
    `UPDATE receipt_pool SET seq = $2, joined_date = NULL, review_deadline = NULL, updated_at = NOW(),
            problem_at = NOW(), problem_reason = $3, problem_by = $4
      WHERE id = $1`, [p1.id, s2seq, reason, actorKind === 'reviewer' ? '리뷰어' : `직원 ${String(actor || '').slice(0, 40)}`.trim()]);
  const mv = await client.query(
    `UPDATE campaign_applications SET receipt_pool_id = $2 WHERE id = $1 AND status = 'submitted' AND receipt_pool_id = $3`, [app.id, p2.id, p1.id]);
  if (!(mv.rowCount > 0)) throw new SwapError('busy');
  // 두 줄의 「영수증」 칸 글자 맞교환 — 사람 줄 = 새 영수증 번호 · 빈 줄 = 문제 영수증 번호
  const setCell = (rowId, no) => client.query(
    `UPDATE campaign_participants SET row_json = jsonb_set(COALESCE(row_json, '{}'::jsonb), ARRAY[$2::text], to_jsonb($3::text), true),
            updated_by = $4, updated_at = NOW() WHERE id = $1`, [rowId, _header(), _label(Number(no)), `receipt-swap:${actorKind}`]);
  await setCell(s1.id, p2.pool_seq);
  await setCell(s2.id, p1.pool_seq);
  await _logInTx(client, { workOrderId: p1.work_order_id, sheetId, tabName, action: 'swap', applicationId: app.id, fromPoolId: p1.id, toPoolId: p2.id, reason, actorKind, actor });

  // ⑥ 불변식 — 두 영수증이 모두 줄을 쥐고 있고 줄이 맞바뀌었다. 아니면 통째로 되돌린다(호출부 ROLLBACK).
  const { rows: chk } = await client.query(
    `SELECT COUNT(*) FILTER (WHERE id = $1 AND seq = $3)::int AS a, COUNT(*) FILTER (WHERE id = $2 AND seq = $4)::int AS b FROM receipt_pool WHERE id IN ($1, $2)`,
    [p2.id, p1.id, s1seq, s2seq]);
  if (!chk[0] || chk[0].a !== 1 || chk[0].b !== 1) throw new Error('receipt_swap_invariant');
  logger.info(`[receiptSwap] ${actorKind} 바꾸기 app=${app.id} ${p1.pool_seq}번 → ${p2.pool_seq}번 사유=${reason}`);
  return { ok: true, receiptNo: Number(p2.pool_seq), oldReceiptNo: Number(p1.pool_seq), applicationId: Number(app.id), rowSeq: s1seq };
}

/** 리뷰어 [다른 영수증으로 바꾸기]. 호출부가 리뷰어 세션·홀드 열쇠 확인(_receiptCtx)을 끝낸 뒤에만 부른다. */
async function swapByReviewer({ applicationId, ownerReviewerId, reason } = {}) {
  let code;
  try { code = _checkReason(reason, REVIEWER_REASONS); } catch (e) { return { ok: false, code: 'reason', status: 400, error: REVIEWER_MESSAGES.reason }; }
  // 어느 탭인지는 잠금 전에 읽는다(잠금 키가 탭이라 · 잠금 안에서 다시 확인한다)
  const { rows } = await _pool().query(
    `SELECT p.sheet_id, p.tab_name FROM campaign_applications ca JOIN receipt_pool p ON p.id = ca.receipt_pool_id WHERE ca.id = $1`, [Number(applicationId) || 0]);
  if (!rows.length) return { ok: false, code: 'not_joined', status: 409, error: REVIEWER_MESSAGES.not_joined };
  const out = await _run(c => _swapInTx(c, { applicationId: Number(applicationId), sheetId: rows[0].sheet_id, tabName: rows[0].tab_name, reason: code, actorKind: 'reviewer', actor: '리뷰어', ownerReviewerId }));
  if (out.ok) return { ok: true, receiptNo: out.receiptNo, message: REVIEWER_MESSAGES.ok };
  const msg = REVIEWER_MESSAGES[out.code] || REVIEWER_MESSAGES.busy;
  return { ok: false, code: out.code, status: out.code === 'forbidden' ? 403 : 409, error: msg };
}

/** 직원 작업보드 줄 메뉴 — action = swap(다른 영수증으로 바꾸기) · unuse(이 영수증 쓰지 않기) · restore(다시 쓰기). 호출부가 권한(내부 직원 + 편집 권한)을 이미 확인했다. */
async function staffAction({ sheetId, tabName, rowId, action, reason, actor } = {}) {
  const fail = (code, status) => ({ ok: false, code, status, error: STAFF_MESSAGES[code] || STAFF_MESSAGES.busy });
  if (!['swap', 'unuse', 'restore'].includes(action)) return fail('action', 400);
  let why = null;
  if (action !== 'restore') { try { why = _checkReason(reason, STAFF_REASONS); } catch (_) { return fail('reason', 400); } }
  if (!sheetId || !tabName || !rowId) return fail('not_found', 404);
  const out = await _run(async (client) => {
    if (action === 'swap') return _swapInTx(client, { rowId, sheetId, tabName, reason: why, actorKind: 'staff', actor });
    await _lockTabInTx(client, sheetId, tabName);
    const { rows: part } = await client.query(
      `SELECT seq FROM campaign_participants WHERE id = $1 AND sheet_id = $2 AND tab_name = $3 AND deleted_at IS NULL FOR UPDATE`, [rowId, sheetId, tabName]);
    if (!part.length) throw new SwapError('not_found');
    const { rows } = await client.query(`SELECT * FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3 FOR UPDATE`, [sheetId, tabName, part[0].seq]);
    const p1 = rows[0];
    if (!p1 || p1.status !== 'open') throw new SwapError('not_receipt');
    if (action === 'unuse') {
      if (p1.problem_at) throw new SwapError('already_problem');
      const grace = require('./campaignHold.service').HOLD_GRACE_SEC;
      const { rows: tk } = await client.query(`SELECT ${require('./receiptPool.service').receiptTakenSql('p', '$2')} AS taken FROM receipt_pool p WHERE p.id = $1`, [p1.id, grace]);
      if (!tk[0] || tk[0].taken !== false) throw new SwapError('taken');   // 모르면(null) 간 영수증으로 본다 — 안 쓰기를 거절
      await client.query(
        `UPDATE receipt_pool SET problem_at = NOW(), problem_reason = $2, problem_by = $3, joined_date = NULL, review_deadline = NULL, updated_at = NOW() WHERE id = $1`,
        [p1.id, why, `직원 ${String(actor || '').slice(0, 40)}`.trim()]);
      await _logInTx(client, { workOrderId: p1.work_order_id, sheetId, tabName, action: 'unuse', fromPoolId: p1.id, reason: why, actorKind: 'staff', actor });
      return { ok: true, receiptNo: Number(p1.pool_seq) };
    }
    if (!p1.problem_at) throw new SwapError('not_problem');
    await client.query(`UPDATE receipt_pool SET problem_at = NULL, problem_reason = NULL, problem_by = NULL, updated_at = NOW() WHERE id = $1`, [p1.id]);
    await _logInTx(client, { workOrderId: p1.work_order_id, sheetId, tabName, action: 'restore', toPoolId: p1.id, reason: p1.problem_reason, actorKind: 'staff', actor });
    return { ok: true, receiptNo: Number(p1.pool_seq) };
  });
  if (out.ok) return { ok: true, receiptNo: out.receiptNo, message: STAFF_MESSAGES['ok_' + action] };
  const status = out.code === 'not_found' ? 404 : (out.code === 'reason' || out.code === 'action') ? 400 : 409;
  return fail(out.code, status);
}

/**
 * ★ 결정 539 — 리뷰어가 「영수증 문제」를 이유로 참여를 취소할 때, 그 영수증을 문제 영수증으로 표시한다(다음 참여자에게 나가지 않는다).
 *   부르는 곳 = 줄 삭제 실행부(trackB._hideParticipantInTx) 하나 — 영수증이 보충 줄로 옮겨 간 **뒤**, 취소와 같은 트랜잭션 안(탭 잠금을 이미 쥐고 있다).
 *   seq = 보충 줄 번호 · applicationId = 취소하는 신청(그 영수증을 지금 쥔 신청이 아니면 표시하지 않는다). 리뷰를 낸 영수증 · 이미 문제인 영수증 · 모르는 이유 = 표시하지 않는다(취소는 그대로).
 *   남용 방지: 같은 공고에서 한 사람당 1번만 표시한다(바꾸기 1번과 따로 센다 — 바꾼 영수증도 안 되면 취소로 한 번 더 알릴 수 있다). 넘으면 취소만 되고 이유는 기록에 남는다.
 * @returns {Promise<boolean>} 표시했으면 true
 */
async function markProblemOnCancelInTx(client, { sheetId, tabName, seq, reason, applicationId } = {}) {
  if (!Object.prototype.hasOwnProperty.call(REVIEWER_REASONS, String(reason || ''))) return false;
  const { rows } = await client.query(
    `SELECT id, work_order_id, status, problem_at, reviewed_at FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3 FOR UPDATE`, [sheetId, tabName, seq]);
  const p = rows[0];
  if (!p || p.status !== 'open' || p.problem_at || p.reviewed_at) return false;
  // 취소한 그 신청만 — 영수증으로 되짚으면 앞서 그 영수증을 돌려준 다른 사람이 잡힌다(바꾸기로 옮겨 온 경우)
  const { rows: apps } = await client.query('SELECT id FROM campaign_applications WHERE id = $1 AND receipt_pool_id = $2', [Number(applicationId) || 0, p.id]);
  if (!apps.length || await _reviewerSwapCount(client, apps[0].id, 'cancel') >= REVIEWER_CANCEL_MARK_LIMIT) return false;
  await client.query(
    `UPDATE receipt_pool SET problem_at = NOW(), problem_reason = $2, problem_by = '리뷰어(참여 취소)', joined_date = NULL, review_deadline = NULL, updated_at = NOW() WHERE id = $1`, [p.id, reason]);
  await _logInTx(client, { workOrderId: p.work_order_id, sheetId, tabName, action: 'cancel', applicationId: apps[0].id, fromPoolId: p.id, reason, actorKind: 'reviewer', actor: '리뷰어' });
  return true;
}

/** 작업보드 영수증 칸에 쓸 문제 영수증 표시 — { [줄 번호]: { no, reason, label, by, at } }. 파일 번호 없음. 실패 = null(표시만 생략). */
async function problemSeatsForTab(db, sheetId, tabName) {
  try {
    const { rows } = await (db || _pool()).query(
      `SELECT seq, pool_seq, problem_reason, problem_by, problem_at FROM receipt_pool
        WHERE sheet_id = $1 AND tab_name = $2 AND status = 'open' AND seq IS NOT NULL AND problem_at IS NOT NULL ORDER BY seq`, [sheetId, tabName]);
    const out = {};
    for (const r of rows) {
      out[String(r.seq)] = { no: Number(r.pool_seq), reason: r.problem_reason || '', label: STAFF_REASONS[r.problem_reason] || '', by: r.problem_by || '', at: r.problem_at ? new Date(r.problem_at).toISOString() : null };
    }
    return out;
  } catch (e) {
    logger.warn(`[receiptSwap] 문제 영수증 표시 조회 실패 — 작업보드는 표시 없이(종전 모양): ${e.message}`);
    return null;
  }
}

/** 참여 상세의 「바꾸기」 안내 — { used(이미 한 번 바꿈), canSwap, limit }. 조회 실패 = null(버튼을 그리지 않는다 · 서버가 다시 판정). */
async function reviewerSwapView(db, { applicationId, joined, reviewed } = {}) {
  try {
    const used = await _reviewerSwapCount(db || _pool(), applicationId) >= REVIEWER_SWAP_LIMIT;
    return { used, canSwap: !!joined && !reviewed && !used, limit: REVIEWER_SWAP_LIMIT };
  } catch (e) {
    logger.warn(`[receiptSwap] 바꾸기 횟수 조회 실패 — 버튼 없이(서버가 다시 판정): ${e.message}`);
    return null;
  }
}

module.exports = {
  REVIEWER_REASONS, STAFF_REASONS, REVIEWER_SWAP_LIMIT, REVIEWER_MESSAGES, STAFF_MESSAGES,
  swapByReviewer, staffAction, markProblemOnCancelInTx, problemSeatsForTab, reviewerSwapView,
};
