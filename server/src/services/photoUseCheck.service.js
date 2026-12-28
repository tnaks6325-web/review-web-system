'use strict';
/**
 * 포토사진 분배 2단계 (결정 516) — 받은 사진을 리뷰에 썼는가.
 *
 *  ① 리뷰를 낸 줄(배정 reviewed_at)의 리뷰 캡처와 받은 묶음 사진을 AI 가 **독립 두 번** 비교한다(gemini.comparePhotoUse).
 *  ② 두 번 모두 「하나도 안 보임(확신 높음)」일 때만 자동 반려(hold) — 엇갈림·애매 = 「확인 필요」(직원 판단) · AI 장애·시간 초과·깨진 응답 = 기록만(반려 안 함).
 *  ③ 입금 판정의 단일 출처는 holdKeys() — payment.service 가 이 한 곳만 읽는다(별도 사본 없음).
 *  ④ 결정 118(「AI 판정만으로 반려 금지」)의 좁은 예외: 일반 공고 · 받은 사진이 있는 줄 · 「제공 사진 미사용」 한 사유만.
 *
 * 규율: 스위치 꺼짐/환경변수 PHOTO_USE_CHECK_OFF=1 = 판정·반려 0(이미 걸린 hold 는 그대로 — 직원 [정상으로 되돌리기] 로만 풀린다).
 *       사진·AI 답 글은 로그·DB 에 남기지 않는다(판정 숫자·코드만). 제출 응답을 막지 않는다(제출 뒤 비동기 kick + 크론 보강).
 *       잠금: 이 서비스는 작업표·참여행을 쓰지 않는다 — 자기 표(photo_use_checks)만 행 잠금(결정 439/444 의 탭→공고→참여 순서와 무관).
 */
const crypto = require('crypto');
const { logger } = require('../utils/logger');

const SETTING_KEY = 'photo_use_check';
const SWITCH_CACHE_MS = 10_000;
const MAX_CAPTURES = 6;          // 이보다 많으면 AI 가 다 못 본다 → 반려로 기울지 않는다(확인 필요까지만)
const MAX_PHOTOS = 12;
const MAX_ATTEMPTS = 3;          // 같은 제출에 대한 AI 장애 재시도 상한(크론 10분 간격)
const SWEEP_LIMIT = 20;
const KICK_DELAY_MS = 3000;

function _pool() { return require('../db/pool'); }
function _pb() { return require('./photoBundle.service'); }

/* ── 스위치 ─────────────────────────────────────────────────────────────── */
let _swCache = null;
function parseSwitch(raw) {
  let v; try { v = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (_) { return true; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return true;
  return String(v.mode || '').trim().toLowerCase() !== 'off';
}
/** 기본 켜짐(결정 516 Q7 ②). 읽기 실패 = 꺼짐(새 반려를 만들지 않는다 · 캐시하지 않음). */
async function enabled(db, { now = Date.now(), env = process.env } = {}) {
  if (String(env.PHOTO_USE_CHECK_OFF || '').trim() === '1') return false;
  if (_swCache && now - _swCache.at < SWITCH_CACHE_MS) return _swCache.on;
  try {
    const { rows } = await (db || _pool()).query('SELECT value FROM app_settings WHERE key = $1 LIMIT 1', [SETTING_KEY]);
    const on = rows.length ? parseSwitch(rows[0].value) : true;
    _swCache = { at: now, on };
    return on;
  } catch (_) { return false; }
}
function _resetForTest() { _swCache = null; _sweepOffset = 0; }

/* ── 판정(순수) ─────────────────────────────────────────────────────────── */
/** 두 번의 판독 → 'reject' | 'pass' | 'review' | 'unknown'. 판독 = { visible:number[], certainty:'high'|'low' } 또는 못 끝냄(null/{error}). */
function decide(a, b, { limited = false } = {}) {
  const bad = r => !r || r.error || !Array.isArray(r.visible);
  if (bad(a) || bad(b)) return 'unknown';
  const na = a.visible.length, nb = b.visible.length;
  if (na >= 1 && nb >= 1) return 'pass';
  if (na === 0 && nb === 0 && a.certainty === 'high' && b.certainty === 'high' && !limited) return 'reject';
  return 'review';
}
function fingerprintOf(fileIds) {
  const ids = [...new Set((fileIds || []).map(String))].sort();
  return crypto.createHash('md5').update(ids.join('\n')).digest('hex').slice(0, 20);
}
const _sum = r => (r && Array.isArray(r.visible)) ? { n: r.visible.length, c: r.certainty === 'high' ? 'high' : 'low' } : { err: 1 };

/* ── 재료 읽기 ──────────────────────────────────────────────────────────── */
/** 그 줄의 「지금 배정」(리뷰 냄) + 받은 사진 + 리뷰 캡처 + 지문. 대상이 아니면 null. 읽기 실패는 던진다. */
async function loadContext(db, { sheetId, tabName, rowIndex }) {
  const q = (s, p) => db.query(s, p);
  const pb = _pb();
  const { rows: asg } = await q(
    `SELECT a.id, a.bundle_id, a.order_submission_id FROM photo_assignments a
      WHERE a.sheet_id = $1 AND a.tab_name = $2 AND a.row_index = $3 AND a.released_at IS NULL AND a.reviewed_at IS NOT NULL AND ${pb.ASG_IS_CURRENT('a')}
      ORDER BY a.id DESC LIMIT 1`, [sheetId, tabName, rowIndex]);
  if (!asg.length) return null;
  const [{ rows: photos }, { rows: caps }] = await Promise.all([
    q('SELECT file_id FROM photo_items WHERE bundle_id = $1 AND deleted_at IS NULL ORDER BY id', [asg[0].bundle_id]),
    q(`SELECT file_id FROM review_submissions WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3 AND slot_key = 'review'
          AND superseded_at IS NULL AND file_id IS NOT NULL ORDER BY id`, [sheetId, tabName, rowIndex]),
  ]);
  const captureIds = caps.map(r => r.file_id), photoIds = photos.map(r => r.file_id);
  return { assignmentId: Number(asg[0].id), bundleId: Number(asg[0].bundle_id), photoIds, captureIds, fingerprint: fingerprintOf(captureIds) };
}

/** 이 줄이 검사 대상인 공고인가 — 일반 공고 · 사진 사용 켜진 공고(1단계 eligibility 단일 출처) · 텍스트 전환 줄 아님. 실패 = false(검사 안 함). */
async function inScope(db, t) {
  try {
    const pb = _pb();
    const camp = await pb.campaignForTab(db, t.sheetId, t.tabName);
    if (!camp || !camp.photoUse || !pb.eligibility(camp).ok) return false;
    if (await pb.isTextFallback(db, { sheetId: t.sheetId, tabName: t.tabName, rowIndex: t.rowIndex })) return false;
    return true;
  } catch (_) { return false; }
}

/* ── 사진 준비(운영 입력 규격 — 평가와 같은 값) ─────────────────────────── */
async function _prep(buf, maxW, maxH, q) {
  const sharp = require('sharp');
  const out = await sharp(buf).rotate().resize(maxW, maxH, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: q }).toBuffer();
  return { base64: out.toString('base64'), mime: 'image/jpeg' };
}
function _deps(d = {}) {
  return {
    download: d.download || (async id => (await require('./drive.service').downloadFile(id)).buffer),
    compare: d.compare || ((c, p) => require('./gemini.service').comparePhotoUse(c, p)),
    prep: d.prep || _prep,
    notify: d.notify || _notifyReviewer,
    notifyRelease: d.notifyRelease || _notifyRelease,
  };
}

/* ── 판정 한 건 ─────────────────────────────────────────────────────────── */
/**
 * 한 줄을 판정하고 결과를 쓴다. 절대 던지지 않는다(제출·크론을 죽이지 않는다).
 * @returns {{ skipped?:string, stale?:boolean, status?:string, hold?:boolean }}
 */
async function checkRow(db, target, deps = {}) {
  const t = { sheetId: target.sheetId, tabName: target.tabName, rowIndex: Number(target.rowIndex) };
  try {
    db = db || _pool();
    if (!(await enabled(db))) return { skipped: 'off' };
    if (!t.sheetId || !t.tabName || !Number.isInteger(t.rowIndex)) return { skipped: 'bad_target' };
    if (!(await inScope(db, t))) return { skipped: 'out_of_scope' };
    const ctx = await loadContext(db, t);
    if (!ctx) return { skipped: 'no_assignment' };
    if (!ctx.captureIds.length || !ctx.photoIds.length) return { skipped: 'no_input' };
    const { rows: [cur] } = await db.query('SELECT status, fingerprint, attempt_fp, attempts FROM photo_use_checks WHERE assignment_id = $1', [ctx.assignmentId]);
    if (cur && cur.fingerprint === ctx.fingerprint && DONE.includes(cur.status)) {
      // 같은 제출 — 다시 판정하지 않는다(스윕이 이 줄만 맴돌지 않게 순서만 뒤로 보낸다).
      await db.query('UPDATE photo_use_checks SET updated_at = NOW() WHERE assignment_id = $1', [ctx.assignmentId]).catch(() => {});
      return { skipped: 'done' };
    }
    if (cur && cur.attempt_fp === ctx.fingerprint && Number(cur.attempts) >= MAX_ATTEMPTS) return { skipped: 'gave_up' };
    // 시도 기록(같은 제출이면 +1 · 새 제출이면 1부터) — 판정이 오래 걸려도 같은 제출을 무한 재시도하지 않는다.
    await db.query(
      `INSERT INTO photo_use_checks (assignment_id, sheet_id, tab_name, row_index, attempts, attempt_fp)
       VALUES ($1, $2, $3, $4, 1, $5)
       ON CONFLICT (assignment_id) DO UPDATE SET attempts = CASE WHEN photo_use_checks.attempt_fp = EXCLUDED.attempt_fp THEN photo_use_checks.attempts + 1 ELSE 1 END,
         attempt_fp = EXCLUDED.attempt_fp, updated_at = NOW()`,
      [ctx.assignmentId, t.sheetId, t.tabName, t.rowIndex, ctx.fingerprint]);

    const d = _deps(deps);
    const limited = ctx.captureIds.length > MAX_CAPTURES || ctx.photoIds.length > MAX_PHOTOS;
    let a = null, b = null, errCode = null;
    try {
      const caps = await Promise.all(ctx.captureIds.slice(0, MAX_CAPTURES).map(async id => d.prep(await d.download(id), 1600, 2400, 75)));
      const phs = await Promise.all(ctx.photoIds.slice(0, MAX_PHOTOS).map(async id => d.prep(await d.download(id), 768, 768, 70)));
      const one = () => Promise.resolve().then(() => d.compare(caps, phs)).catch(e => ({ error: String((e && (e.code || e.name)) || 'error').slice(0, 40) }));
      [a, b] = await Promise.all([one(), one()]);
    } catch (e) { errCode = String((e && (e.code || e.name)) || 'input_error').slice(0, 40); }
    const result = errCode ? 'unknown' : decide(a, b, { limited });
    if (result === 'unknown' && !errCode) errCode = String((a && a.error) || (b && b.error) || 'bad_response').slice(0, 40);
    return await _write(db, t, ctx, result, a, b, errCode, d);
  } catch (e) {
    logger.warn(`[photoUseCheck] 판정 실패(반려 안 함) tab=${target && target.tabName} row=${target && target.rowIndex}: ${String(e && e.message).slice(0, 120)}`);
    return { skipped: 'error' };
  }
}

/** 결과 쓰기 — 지문·배정이 판정 시작 때와 같을 때만(늦게 온 판정 폐기). 반려가 새로 걸리면 리뷰어 안내(커밋 뒤). */
const DONE = ['pass', 'rejected', 'review', 'restored'];
async function _write(db, t, ctx, result, a, b, errCode, d) {
  const client = await db.connect();
  let newHold = false, released = false, status = null, hold = null, rowId = null;
  try {
    await client.query('BEGIN');
    const { rows: [row] } = await client.query('SELECT id, hold, status, fingerprint FROM photo_use_checks WHERE assignment_id = $1 FOR UPDATE', [ctx.assignmentId]);
    if (!row) { await client.query('ROLLBACK'); return { stale: true }; }
    // ★ 겹친 판정(제출 직후 kick ↔ 크론 스윕): 같은 제출이 이미 끝났거나(직원이 되돌린 것 포함) 늦게 도착한 판정은 버린다 — 직원 판정·감사 칸을 덮어쓰지 않는다.
    if (row.fingerprint === ctx.fingerprint && DONE.includes(row.status)) { await client.query('ROLLBACK'); return { stale: true }; }
    const now = await loadContext(client, t);
    if (!now || now.assignmentId !== ctx.assignmentId || now.fingerprint !== ctx.fingerprint) { await client.query('ROLLBACK'); return { stale: true }; }
    rowId = row.id;
    const wasHold = row.hold === true;
    if (result === 'unknown') {
      // 못 끝냄 = 기록만. 이미 있던 판정·hold 는 건드리지 않는다(재제출 중 AI 장애가 반려를 풀지도, 새로 걸지도 않는다).
      await client.query(`UPDATE photo_use_checks SET last_error = $2, status = CASE WHEN status = 'pending' THEN 'unknown' ELSE status END, updated_at = NOW() WHERE id = $1`, [rowId, errCode || 'error']);
      status = row.status === 'pending' ? 'unknown' : row.status; hold = wasHold;
    } else {
      status = result === 'reject' ? 'rejected' : result;                  // pass | review | rejected
      hold = result === 'reject' ? true : result === 'pass' ? false : wasHold;   // 확인 필요 = hold 그대로(직원이 정한다)
      await client.query(
        `UPDATE photo_use_checks SET status = $2, hold = $3, fingerprint = $4, verdict1 = $5, verdict2 = $6, decided_at = NOW(), last_error = NULL,
                resolved_by = NULL, resolved_at = NULL, resolution = NULL, updated_at = NOW() WHERE id = $1`,
        [rowId, status, hold, ctx.fingerprint, JSON.stringify(_sum(a)), JSON.stringify(_sum(b))]);
      newHold = hold && !wasHold;
      released = wasHold && hold === false;   // 새 캡처가 통과해 반려가 풀림 — 리뷰어에게 해제 안내 1건(결정 516 후속)
    }
    await client.query('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* 연결이 이미 끊김 */ }
    throw e;
  } finally { client.release(); }
  if (newHold) await _afterReject(db, t, rowId, d);
  if (released) await _afterRelease(db, t, rowId, ctx.fingerprint, d);
  return { status, hold };
}

/** 반려 안내(커밋 뒤 · 실패해도 반려·hold 는 유지 — 직원 카드가 「안내 못 보냄」을 말한다). */
async function _afterReject(db, t, rowId, d) {
  let err = null;
  try { const out = await d.notify(db, t); if (!out || !out.sent) err = String((out && out.error) || 'not_sent').slice(0, 60); }
  catch (e) { err = String((e && (e.code || e.name)) || 'error').slice(0, 60); }
  try {
    await db.query('UPDATE photo_use_checks SET notified_at = CASE WHEN $2::text IS NULL THEN NOW() ELSE notified_at END, notify_error = $2 WHERE id = $1', [rowId, err]);
  } catch (_) { /* 기록 실패는 무시 */ }
}

/** 반려 해제 안내(커밋 뒤 · 실패해도 해제는 유지 — 기록 칸 없이 경고 로그만). 같은 (줄 기록 · 제출 지문)에는 1:1 문의에 한 번만 남는다(csBridge 다시 보내기 키). */
async function _afterRelease(db, t, rowId, fingerprint, d) {
  try { await d.notifyRelease(db, t, `photorel-${rowId}-${fingerprint}`); }
  catch (e) { logger.warn(`[photoUseCheck] 반려 해제 안내 실패(해제는 유지) tab=${t.tabName} row=${t.rowIndex}: ${String(e && (e.code || e.message)).slice(0, 80)}`); }
}
async function _reviewerOf(db, t) {
  const { rows } = await db.query(
    `SELECT phone8, reviewer_name FROM review_index WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3 AND COALESCE(phone8, '') <> '' LIMIT 1`,
    [t.sheetId, t.tabName, t.rowIndex]);
  return rows[0] || null;
}
async function messageText(db, key = 'photo_unused') {
  const im = require('../utils/inspectMessages');
  let saved = null;
  try { const { rows } = await db.query('SELECT value FROM app_settings WHERE key = $1 LIMIT 1', [im.SETTING_KEY]); if (rows.length) saved = typeof rows[0].value === 'string' ? JSON.parse(rows[0].value) : rows[0].value; } catch (_) { saved = null; }
  return im.merge(saved)[key];
}
async function _notifyReviewer(db, t, by = '시스템') {
  const who = await _reviewerOf(db, t);
  if (!who) return { sent: false, error: 'no_reviewer_contact' };
  const out = await require('./csBridge.service').postInspectionReject({
    sheetId: t.sheetId, tabName: t.tabName, rowIndex: t.rowIndex, reviewerName: who.reviewer_name, phone8: who.phone8,
    message: await messageText(db), by, card: null,
  });
  return out ? { sent: true } : { sent: false, error: 'send_failed' };
}

async function _notifyRelease(db, t, clientMsgId, by = '시스템') {
  const who = await _reviewerOf(db, t);
  if (!who) return { sent: false, error: 'no_reviewer_contact' };
  const out = await require('./csBridge.service').postInspectionReject({
    sheetId: t.sheetId, tabName: t.tabName, rowIndex: t.rowIndex, reviewerName: who.reviewer_name, phone8: who.phone8,
    message: await messageText(db, 'photo_unused_release'), by, card: null, clientMsgId,
  });
  return out ? { sent: true } : { sent: false, error: 'send_failed' };
}

/* ── 제출 직후 한 번(비동기) · 크론 보강 ───────────────────────────────── */
const _kicked = new Map();
/** 리뷰 제출 직후 부른다 — 응답을 막지 않는다(타이머 뒤 백그라운드). 같은 줄 중복 호출은 하나로. */
function kick(target) {
  try {
    const k = `${target.sheetId}|${target.tabName}|${target.rowIndex}`;
    if (_kicked.has(k)) return;
    const h = setTimeout(() => { _kicked.delete(k); checkRow(null, target).catch(() => {}); }, KICK_DELAY_MS);
    if (h.unref) h.unref();
    _kicked.set(k, h);
  } catch (_) { /* 제출은 이미 끝났다 */ }
}
/** 검사가 필요한 줄 — 리뷰 낸 배정 중 (기록 없음 | 제출이 바뀜 | 이전 시도가 AI 장애로 끝남). 지문은 줄마다 다시 읽는다. */
const SWEEP_FP_SQL = `left(md5((SELECT string_agg(f, E'\\n' ORDER BY f COLLATE "C") FROM (SELECT DISTINCT s.file_id AS f FROM review_submissions s
                 WHERE s.sheet_id = a.sheet_id AND s.tab_name = a.tab_name AND s.row_index = a.row_index AND s.slot_key = 'review' AND s.superseded_at IS NULL AND s.file_id IS NOT NULL) x)), 20)`;
async function sweepCandidates(db, limit = SWEEP_LIMIT, offset = 0) {
  // 재제출 감지 = 지금 캡처 묶음 지문이 마지막 판정 지문과 다름(새 행 추가 · 승인된 이미지 교체로 file_id 만 바뀐 경우 모두). 더는 시도하지 않는(gave_up) 같은 제출은 제외.
  const { rows } = await db.query(
    `SELECT a.sheet_id, a.tab_name, a.row_index FROM photo_assignments a
       LEFT JOIN photo_use_checks c ON c.assignment_id = a.id
      WHERE a.released_at IS NULL AND a.reviewed_at IS NOT NULL AND ${_pb().ASG_IS_CURRENT('a')}
        AND EXISTS (SELECT 1 FROM recruit_campaigns rc WHERE rc.linked_sheet_id = a.sheet_id AND rc.linked_tab_name = a.tab_name AND rc.photo_use = TRUE)
        AND (c.id IS NULL
             OR (c.status IN ('pending', 'unknown') AND c.attempts < ${MAX_ATTEMPTS})
             OR (${SWEEP_FP_SQL} IS DISTINCT FROM c.fingerprint AND (c.attempt_fp IS DISTINCT FROM ${SWEEP_FP_SQL} OR c.attempts < ${MAX_ATTEMPTS})))
      ORDER BY (c.id IS NULL) DESC, COALESCE(c.updated_at, a.reviewed_at) ASC
      LIMIT $1 OFFSET $2`, [Math.max(limit * 5, 100), Math.max(0, Number(offset) || 0)]);
  return rows.map(r => ({ sheetId: r.sheet_id, tabName: r.tab_name, rowIndex: r.row_index }));
}
// 검사 대상이 아닌 줄(텍스트 전환·종류 제외 등)은 기록이 안 남아 맨 앞에 계속 머문다 → 한 번 훑고 하나도 판정 못 했으면 다음 쪽으로(판정이 있거나 끝에 닿으면 처음으로).
let _sweepOffset = 0;
async function runSweep(db, deps = {}, { limit = SWEEP_LIMIT } = {}) {
  db = db || _pool();
  const out = { scanned: 0, judged: 0, skipped: 0 };
  if (!(await enabled(db))) return { ...out, off: true };
  const page = Math.max(limit * 5, 100);
  let cands;
  try { cands = await sweepCandidates(db, limit, _sweepOffset); } catch (e) { logger.warn(`[photoUseCheck] 스윕 후보 읽기 실패: ${String(e.message).slice(0, 100)}`); return out; }
  for (const c of cands) {
    if (out.judged >= limit) break;
    out.scanned++;
    const r = await checkRow(db, c, deps);
    if (r && (r.status || r.stale)) out.judged++; else out.skipped++;
  }
  _sweepOffset = (out.judged === 0 && cands.length >= page) ? _sweepOffset + page : 0;
  return out;
}

/* ── 입금 보류 — 단일 출처 ──────────────────────────────────────────────── */
const rowKey = (sheetId, tabName, rowIndex) => `${sheetId}||${tabName}||${Number(rowIndex)}`;
/**
 * 입금을 막을 줄 집합(키 = `시트||탭||줄`). 조건 = 지금 배정이 살아 있고(풀린 배정·담당 바뀐 주문 제외) hold 가 켜진 줄.
 * ★ 스위치와 무관하게 읽는다 — 꺼도 이미 걸린 hold 는 직원이 풀 때까지 남는다(돈 쪽 fail-closed).
 * ★ 읽기 실패는 던진다 — 호출부(입금 대상 계산)가 목록을 못 띄운다 = 돈이 안 나간다(fail-closed).
 */
async function holdKeys(db, rows) {
  const out = new Set();
  const list = (rows || []).filter(r => r && r.sheetId && r.tabName && Number.isFinite(Number(r.rowIndex)));
  if (!list.length) return out;
  const { rows: hit } = await (db || _pool()).query(
    `SELECT c.sheet_id, c.tab_name, c.row_index FROM photo_use_checks c
       JOIN photo_assignments a ON a.id = c.assignment_id
      WHERE c.hold = TRUE AND a.released_at IS NULL AND ${_pb().ASG_IS_CURRENT('a')}
        AND (c.sheet_id, c.tab_name, c.row_index) IN (SELECT u.s, u.t, u.r FROM UNNEST($1::text[], $2::text[], $3::int[]) AS u(s, t, r))`,
    [list.map(r => r.sheetId), list.map(r => r.tabName), list.map(r => Number(r.rowIndex))]);
  for (const h of hit) out.add(rowKey(h.sheet_id, h.tab_name, h.row_index));
  return out;
}

/* ── 직원: 목록 · 판정 ───────────────────────────────────────────────────── */
/** 탭 단위 요약(작업표 칩·칸) — { rows:{[rowIndex]:'rejected'|'review'}, counts:{rejected,review} }. 실패 = 빈 값(표시만 생략). */
async function tabSummary(db, sheetId, tabName) {
  const none = { rows: {}, counts: { rejected: 0, review: 0 } };
  try {
    const { rows } = await (db || _pool()).query(
      `SELECT c.row_index, c.status, c.hold FROM photo_use_checks c JOIN photo_assignments a ON a.id = c.assignment_id
        WHERE c.sheet_id = $1 AND c.tab_name = $2 AND a.released_at IS NULL AND ${_pb().ASG_IS_CURRENT('a')} AND (c.hold = TRUE OR c.status = 'review')`, [sheetId, tabName]);
    const out = { rows: {}, counts: { rejected: 0, review: 0 } };
    for (const r of rows) {
      const k = r.hold ? 'rejected' : 'review';
      out.rows[r.row_index] = k; out.counts[k]++;
    }
    return out;
  } catch (e) { logger.warn(`[photoUseCheck] 작업표 요약 읽기 실패 → 표시 없음: ${String(e.message).slice(0, 100)}`); return none; }
}
/** 검수 카드 목록 — 자동 반려(hold) · 확인 필요(review). scope = { sheetId, tabName, tabs:[{sheetId,tabName}] } */
async function listCards(db, { sheetId, tabName, tabs, limit = 100 } = {}) {
  const w = ['a.released_at IS NULL', `(c.hold = TRUE OR c.status = 'review')`];
  const p = [];
  if (sheetId && tabName) { p.push(sheetId, tabName); w.push(`c.sheet_id = $1 AND c.tab_name = $2`); }
  else if (Array.isArray(tabs)) {
    if (!tabs.length) return { cards: [], total: 0, rejected: 0, review: 0 };
    p.push(tabs.map(x => x.sheetId), tabs.map(x => x.tabName));
    w.push(`(c.sheet_id, c.tab_name) IN (SELECT u.s, u.t FROM UNNEST($1::text[], $2::text[]) AS u(s, t))`);
  }
  const where = `${w.join(' AND ')} AND ${_pb().ASG_IS_CURRENT('a')}`;
  const base = `FROM photo_use_checks c JOIN photo_assignments a ON a.id = c.assignment_id WHERE ${where}`;
  const { rows: cnt } = await db.query(`SELECT COUNT(*) FILTER (WHERE c.hold)::int AS rejected, COUNT(*) FILTER (WHERE NOT c.hold AND c.status = 'review')::int AS review ${base}`, p);
  const { rows } = await db.query(
    `SELECT c.id, c.assignment_id, c.sheet_id, c.tab_name, c.row_index, c.status, c.hold, c.verdict1, c.verdict2, c.decided_at, c.notified_at, c.notify_error, c.resolved_by, c.resolved_at, c.resolution, a.bundle_id,
            (SELECT reviewer_name FROM review_index ri WHERE ri.sheet_id = c.sheet_id AND ri.tab_name = c.tab_name AND ri.row_index = c.row_index LIMIT 1) AS reviewer_name
       ${base} ORDER BY c.updated_at DESC LIMIT ${Math.max(1, Math.min(200, Number(limit) || 100))}`, p);
  const cards = [];
  for (const r of rows) {
    const [{ rows: photos }, { rows: caps }] = await Promise.all([
      db.query('SELECT file_id FROM photo_items WHERE bundle_id = $1 AND deleted_at IS NULL ORDER BY id', [r.bundle_id]),
      db.query(`SELECT file_id FROM review_submissions WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3 AND slot_key = 'review' AND superseded_at IS NULL AND file_id IS NOT NULL ORDER BY id LIMIT 6`, [r.sheet_id, r.tab_name, r.row_index]),
    ]);
    cards.push({
      checkId: Number(r.id), sheetId: r.sheet_id, tabName: r.tab_name, rowIndex: r.row_index, reviewerName: r.reviewer_name || '',
      state: r.hold ? 'rejected' : 'review', verdict1: r.verdict1, verdict2: r.verdict2, decidedAt: r.decided_at,
      notified: !!r.notified_at, notifyError: r.notify_error || null, photoCount: photos.length, captureFileIds: caps.map(x => x.file_id),
    });
  }
  return { cards, total: (cnt[0].rejected || 0) + (cnt[0].review || 0), rejected: cnt[0].rejected || 0, review: cnt[0].review || 0 };
}
/**
 * 직원 판정 — action: 'restore'(자동 반려 → 정상) | 'ok'(확인 필요 → 정상) | 'reject'(확인 필요 → 반려).
 * 같은 줄 잠금 안에서 현재 상태를 다시 읽는다(화면 값을 믿지 않는다). 지문은 그대로 둔다 — 같은 제출은 다시 판정하지 않는다.
 */
async function resolve(db, { checkId, action, by } = {}) {
  db = db || _pool();
  const client = await db.connect();
  let target = null, newHold = false, released = false, fp = '', rowId = null;
  try {
    await client.query('BEGIN');
    const { rows: [row] } = await client.query(
      `SELECT c.id, c.sheet_id, c.tab_name, c.row_index, c.status, c.hold, c.assignment_id, c.fingerprint FROM photo_use_checks c WHERE c.id = $1 FOR UPDATE`, [Number(checkId) || 0]);
    if (!row) { await client.query('ROLLBACK'); return { ok: false, status: 404, error: '대상을 찾지 못했습니다.' }; }
    const { rows: live } = await client.query(`SELECT 1 FROM photo_assignments a WHERE a.id = $1 AND a.released_at IS NULL AND ${_pb().ASG_IS_CURRENT('a')}`, [row.assignment_id]);
    if (!live.length) { await client.query('ROLLBACK'); return { ok: false, status: 409, error: '이미 사진 배정이 풀린 줄입니다.' }; }
    const isHold = row.hold === true;
    if (action === 'restore') {
      if (!isHold) { await client.query('ROLLBACK'); return { ok: false, status: 409, error: '이미 반려가 풀려 있습니다.' }; }
      await client.query(`UPDATE photo_use_checks SET hold = FALSE, status = 'restored', resolution = 'restored', resolved_by = $2, resolved_at = NOW(), updated_at = NOW() WHERE id = $1`, [row.id, by || '']);
      released = true; fp = row.fingerprint || '';
    } else if (action === 'ok') {
      if (isHold || row.status !== 'review') { await client.query('ROLLBACK'); return { ok: false, status: 409, error: '확인이 필요한 상태가 아닙니다.' }; }
      await client.query(`UPDATE photo_use_checks SET status = 'restored', resolution = 'staff_ok', resolved_by = $2, resolved_at = NOW(), updated_at = NOW() WHERE id = $1`, [row.id, by || '']);
    } else if (action === 'reject') {
      if (isHold || row.status !== 'review') { await client.query('ROLLBACK'); return { ok: false, status: 409, error: '확인이 필요한 상태가 아닙니다.' }; }
      await client.query(`UPDATE photo_use_checks SET hold = TRUE, status = 'rejected', resolution = 'staff_reject', resolved_by = $2, resolved_at = NOW(), updated_at = NOW() WHERE id = $1`, [row.id, by || '']);
      newHold = true;
    } else { await client.query('ROLLBACK'); return { ok: false, status: 400, error: '알 수 없는 조치입니다.' }; }
    await client.query('COMMIT');
    target = { sheetId: row.sheet_id, tabName: row.tab_name, rowIndex: row.row_index }; rowId = row.id;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* 이미 끝남 */ }
    throw e;
  } finally { client.release(); }
  let notify = null;
  if (released) { await _afterRelease(db, target, rowId, fp || 'nofingerprint', { notifyRelease: (d, t, key) => _notifyRelease(d, t, key, by || '직원') }); notify = { attempted: true, kind: 'release' }; }
  if (newHold) { await _afterReject(db, target, rowId, { notify: (d, t) => _notifyReviewer(d, t, by || '직원') }); notify = { attempted: true }; }
  return { ok: true, action, notify };
}

module.exports = {
  SETTING_KEY, MAX_CAPTURES, MAX_PHOTOS, MAX_ATTEMPTS,
  parseSwitch, enabled, decide, fingerprintOf, loadContext, inScope, checkRow, kick, sweepCandidates, runSweep,
  holdKeys, rowKey, tabSummary, listCards, resolve, messageText,
  _resetForTest,
};
