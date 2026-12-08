'use strict';
/**
 * 리뷰어 「정지」 — 즉시 차단의 단일 출처 (결정 450 · 사용자 확정 2026-12-01)
 *
 * ★ 판정은 결정 448 `reviewer.service.reviewerStatusBlock` **한 함수**다(막는 값 = 정확히 「정지」「탈퇴」 · 문구·코드 한 곳 ·
 *   비상 스위치 REVIEWER_STATUS_BLOCK_MODE=off 도 그 안에 있다 → 새 즉시 차단도 같은 스위치로 꺼진다).
 *   이 파일은 「누구의 상태를 어디서 읽어 그 함수에 넣는가」와 「정지 설정」만 맡는다. 문구·코드 사본을 두지 않는다.
 *
 * ★ 로그인표(12시간)는 DB 를 보지 않는다 — 그래서 참여·구매양식·리뷰 제출 입구가 이 도우미로 **요청마다** 상태를 본다.
 *   입구 목록은 docs/decisions/450 · 회귀가드 tests/reviewerSuspend.test.js(입구별 403 + 뒤 로직에 안 닿음).
 *
 * ★ fail 방향(완화 금지): 상태 조회가 **오류**를 내면 통과(fail-open) + logger.warn.
 *   DB 일시 장애 한 번에 모든 리뷰어의 참여·제출이 막히는 것이, 정지 한 명이 장애 몇 초 동안 더 통과하는 것보다 훨씬 나쁘다(448 과 같은 규율).
 *   값이 없음(리뷰어 행 없음)·모르는 status 도 통과 — 미등록 판정은 각 입구가 원래 하던 대로 한다.
 *
 * ★ 타계정(sub_accounts)은 본계정 행 안의 JSONB 로만 있다(별도 행 없음) → 로그인표는 본계정 id(ownerReviewerId)를 싣는다.
 *   열쇠가 있으면 그 id 로, 번호만 오면 본계정 번호 → 없으면 타계정 번호 순으로 읽는다. 본계정 정지 = 타계정도 막힘.
 */
const pool = require('../db/pool');
const { logger } = require('../utils/logger');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUSPEND_VALUE = '정지';

function _blockFn() { return require('./reviewer.service').reviewerStatusBlock; }
const _digits8 = (v) => String(v == null ? '' : v).replace(/\D/g, '').slice(-8);

/** 요청 머리의 로그인표를 조용히 읽는다(없거나 낡았으면 null — 그 거절은 각 입구의 원래 인증이 한다). */
function _sessionFromHeader(req) {
  try {
    const tok = req && req.headers && req.headers['x-reviewer-token'];
    if (!tok) return null;
    return require('./reviewerSession.service').verifyReviewerSession(tok);
  } catch (_) { return null; }
}

/**
 * 리뷰어(본계정 id 또는 번호 뒤 8자리)가 막힌 상태면 응답 본문, 아니면 null. 조회 오류는 던진다(호출부가 fail-open 으로 접는다).
 */
async function lookupBlock({ ownerReviewerId, phone8, skipPhone8 = false, db = pool } = {}) {
  const block = _blockFn();
  const id = ownerReviewerId ? String(ownerReviewerId) : '';
  if (id) {
    const { rows } = await db.query('SELECT status FROM reviewers WHERE id = $1 LIMIT 1', [id]);
    for (const r of rows) { const b = block(r.status); if (b) return b; }
  }
  const p8 = _digits8(phone8);
  if (p8.length === 8 && !skipPhone8) {
    const { rows } = await db.query('SELECT status FROM reviewers WHERE phone8 = $1 LIMIT 5', [p8]);
    for (const r of rows) { const b = block(r.status); if (b) return b; }
    if (!rows.length) {
      // 본계정 번호가 아니면 타계정 번호일 수 있다(타계정 번호는 본계정 행의 sub_accounts 안에만 있다).
      const { rows: subs } = await db.query(
        `SELECT status FROM reviewers
          WHERE jsonb_typeof(sub_accounts) = 'array'
            AND EXISTS (SELECT 1 FROM jsonb_array_elements(sub_accounts) AS sub(value)
                         WHERE RIGHT(REGEXP_REPLACE(COALESCE(sub.value->>'phone', ''), '[^0-9]', '', 'g'), 8) = $1)
          LIMIT 5`, [p8]);
      for (const r of subs) { const b = block(r.status); if (b) return b; }
    }
  }
  return null;
}

/**
 * 입구에서 부르는 도우미 — 막힌 리뷰어면 **HTTP 403** 으로 응답하고 true 를 돌려준다(호출부는 `if (await assertReviewerActive(...)) return;`).
 *   body = { ok:false, status, code, error } — code·문구는 reviewerStatusBlock(448)이 만든 그대로 (로그인과 달리 200 이 아니다 —
 *   200+ok:false 는 홈 자동 갱신의 「업무상 거절」 판정이었고, 이 입구들은 그 경로가 아니다).
 * 신원 = 명시한 ownerReviewerId → req.reviewer(세션 미들웨어 뒤) → 머리의 로그인표 순. 번호(phone8)를 주면 함께 본다.
 * 조회 오류 = 통과 + 경고(fail-open).
 */
async function assertReviewerActive(req, res, { phone8, ownerReviewerId } = {}) {
  let blockBody = null;
  try {
    let sess = null;
    let owner = ownerReviewerId || (req && req.reviewer && req.reviewer.ownerReviewerId) || null;
    if (!owner) { sess = _sessionFromHeader(req); owner = sess && sess.ownerReviewerId; }
    else sess = (req && req.reviewer) || null;
    const loginP8 = sess ? _digits8(sess.loginPhone8) : '';
    const want = _digits8(phone8);
    // 로그인표 주인과 같은 번호면 한 번 더 읽지 않는다(번호만 오는 요청이거나 다른 번호일 때만 번호로도 본다)
    const skipPhone8 = !!owner && (!want || want === loginP8);
    if (owner || want.length === 8) blockBody = await lookupBlock({ ownerReviewerId: owner, phone8: want, skipPhone8 });
  } catch (err) {
    logger.warn(`[reviewerSuspension] 정지 상태 조회 실패(fail-open — 통과시킴): ${err && err.message}`);
    return false;
  }
  if (!blockBody) return false;
  res.status(403).json(blockBody);
  return true;
}

/** 세션 라우트용 — reviewerSessionMiddleware **뒤에** 건다(req.reviewer 사용). 이 미들웨어는 던지지 않는다. */
function rejectSuspendedReviewer(req, res, next) {
  assertReviewerActive(req, res).then((responded) => { if (!responded) next(); }, () => next());
}

/**
 * 직원 「정지」/「정지 해제」 — POST /api/trackb/reviewers/status 의 실행부. 반환 { http, body }.
 *  · 정지: 사유 필수. 이전 status 를 status_prev 에 보관(해제하면 그대로 복원 — inactive 의 뜻을 지우지 않는다).
 *  · 탈퇴 행은 직원이 건드리지 않는다(409). 이미 정지/정지 아님은 멱등(ok + already · 쓰기 0).
 *  · 읽기→조건부 쓰기(현재 값이 그대로일 때만) — 그 사이 다른 직원이 바꿨으면 409.
 *  · 마이그레이션 233 전(42703·42P01) = 200 {ok:false, code:'not_ready'} — 값은 안 바뀐다(UPDATE 한 문장이 통째로 실패).
 */
async function setReviewerSuspended({ id, suspend, reason, by, db = pool } = {}) {
  const rid = String(id || '').trim();
  if (!UUID_RE.test(rid)) return { http: 400, body: { ok: false, error: 'id(UUID)가 필요합니다.' } };
  if (typeof suspend !== 'boolean') return { http: 400, body: { ok: false, error: 'suspend(true/false)가 필요합니다.' } };
  const why = String(reason == null ? '' : reason).trim().slice(0, 500);
  if (suspend && !why) return { http: 400, body: { ok: false, code: 'reason_required', error: '정지 사유를 입력해 주세요.' } };
  const notReady = { http: 200, body: { ok: false, code: 'not_ready', error: '정지 기능 준비 전입니다(migration 233 미적용) — 배포 완료 후 다시 시도해주세요.' } };
  const who = String(by || 'admin').slice(0, 100);
  const { normalizeReviewerName } = require('../utils/reviewerName');
  try {
    const { rows } = await db.query('SELECT id, name, phone, status, status_prev FROM reviewers WHERE id = $1', [rid]);
    if (!rows.length) return { http: 404, body: { ok: false, code: 'not_found', error: '해당 리뷰어를 찾을 수 없습니다.' } };
    const cur = rows[0];
    const curNorm = normalizeReviewerName(cur.status);
    if (curNorm === '탈퇴') return { http: 409, body: { ok: false, code: 'withdrawn', error: '탈퇴한 계정은 정지·해제할 수 없어요.' } };
    const tail = String(cur.phone || '').replace(/\D/g, '').slice(-4);
    if (suspend) {
      if (curNorm === SUSPEND_VALUE) return { http: 200, body: { ok: true, already: true, status: SUSPEND_VALUE } };
      const prev = normalizeReviewerName(cur.status) || 'active';
      const r = await db.query(
        `UPDATE reviewers
            SET status_prev = $2, status = '정지', status_reason = $3, status_changed_by = $4, status_changed_at = NOW()
          WHERE id = $1 AND status IS NOT DISTINCT FROM $5
        RETURNING status_changed_at`, [rid, prev, why, who, cur.status == null ? null : cur.status]);
      if (!r.rowCount) return { http: 409, body: { ok: false, code: 'changed', error: '그 사이 상태가 바뀌었어요. 새로고침한 뒤 다시 해 주세요.' } };
      logger.info(`[reviewers/status] ${who} — ${rid.slice(0, 8)}/***${tail} 정지 (이전 ${prev}) 사유: ${why}`);
      const at = (r.rows[0] && r.rows[0].status_changed_at) || new Date().toISOString();
      return { http: 200, body: { ok: true, status: SUSPEND_VALUE, statusReason: why, statusChangedBy: who, statusChangedAt: at } };
    }
    if (curNorm !== SUSPEND_VALUE) return { http: 200, body: { ok: true, already: true, status: cur.status == null ? 'active' : cur.status } };
    const prevRaw = normalizeReviewerName(cur.status_prev);
    const restored = prevRaw && prevRaw !== SUSPEND_VALUE && prevRaw !== '탈퇴' ? prevRaw : 'active';
    const r = await db.query(
      `UPDATE reviewers
          SET status = $2, status_prev = NULL, status_reason = NULL, status_changed_by = $3, status_changed_at = NOW()
        WHERE id = $1 AND status IS NOT DISTINCT FROM $4
      RETURNING status_changed_at`, [rid, restored, who, cur.status == null ? null : cur.status]);
    if (!r.rowCount) return { http: 409, body: { ok: false, code: 'changed', error: '그 사이 상태가 바뀌었어요. 새로고침한 뒤 다시 해 주세요.' } };
    logger.info(`[reviewers/status] ${who} — ${rid.slice(0, 8)}/***${tail} 정지 해제 (복원 ${restored})`);
    const at = (r.rows[0] && r.rows[0].status_changed_at) || new Date().toISOString();
    return { http: 200, body: { ok: true, status: restored, statusChangedBy: who, statusChangedAt: at } };
  } catch (err) {
    if (err && (err.code === '42703' || err.code === '42P01')) return notReady;
    throw err;
  }
}

/** 리뷰어 DB 목록 보강 — 정지 행의 사유·담당자·시각. 조회 실패는 삼킨다(목록은 이 칸 없이도 살아야 한다 · 칸이 아직 없을 수 있다). */
async function auditForSuspended(rows, db = pool) {
  const out = new Map();
  try {
    const { normalizeReviewerName } = require('../utils/reviewerName');
    const ids = (rows || []).filter((r) => normalizeReviewerName(r.status) === SUSPEND_VALUE).map((r) => r.id);
    if (!ids.length) return out;
    const { rows: aud } = await db.query(
      `SELECT id, status_reason, status_changed_by, status_changed_at FROM reviewers WHERE id = ANY($1::uuid[])`, [ids]);
    for (const a of aud) out.set(String(a.id), a);
  } catch (err) {
    logger.warn(`[reviewers] 정지 감사 칸 조회 실패(목록은 계속): ${err && err.message}`);
  }
  return out;
}

module.exports = { assertReviewerActive, rejectSuspendedReviewer, lookupBlock, setReviewerSuspended, auditForSuspended };
