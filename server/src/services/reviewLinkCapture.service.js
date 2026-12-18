/**
 * reviewLinkCapture.service — 영수증리뷰·예약리뷰의 「리뷰 링크 제출」(결정 492).
 *
 * 리뷰어가 낸 네이버 리뷰 공유 링크를 Cloudflare Browser Run(review-capture-worker)으로 열어
 *   ① 그 리뷰 카드 사진 한 장  ② 매장·방문일·인증 수단 … 을 읽고  ③ 공고와 맞는지 판정해  ④ 기록한다.
 * 사진 저장은 이 서비스가 하지 않는다 — 화면이 돌려받은 사진을 기존 리뷰 캡처 업로드(`_campReviewCaptureSubmit`)로 그대로 낸다.
 *
 * ★ fail 방향
 *   · 링크 기능 자체(스위치·환경변수·Worker·시간 초과·비공개·차단)가 안 되면 **반려하지 않고** 「확인 못 함」 → 화면이 사진 길을 연다.
 *   · 자동 반려는 「확실히 다름」(매장이 완전히 다른 가게 · 인증 수단이 영수증↔예약으로 확실히 다름)일 때만.
 *     애매(지점명 표기 차이 · 일부 못 읽음 · 공고 매장 모름 · 같은 리뷰 재사용)는 반려 없이 `review`(직원 「확인 필요」).
 */
'use strict';

const crypto = require('crypto');
const { logger } = require('../utils/logger');

const SETTING_KEY = 'review_link_capture';
const CACHE_MS = 10_000;
const WORKER_DEADLINE_MS = 12_000;        // Worker 안에서 브라우저를 끝내는 시한(실측 성공 최대 10.1초 + 약 20% 여유)
const WORKER_FETCH_TIMEOUT_MS = 14_000;   // 서버가 Worker 응답을 기다리는 시한(= 전체 시한)
const REJECTS_FOR_PHOTO = 2;              // S1 — 같은 참여건에서 자동 반려 2번이면 사진 길
const PER_APP_PER_HOUR = 12;              // 참여건당 시간당 확인 상한
const MAX_CONCURRENT = 3;                 // 전체 동시 Worker 호출 상한
const BLOCK_COOLDOWN_MS = 10 * 60_000;    // 네이버 차단 징후 뒤 10분은 Worker 를 부르지 않는다
const RESULT_TTL_MS = 10 * 60_000;        // 같은 참여건·같은 링크는 10분 안에 Worker 를 다시 부르지 않는다
const RESULT_CACHE_MAX = 60;
const IMAGE_KEEP_DAYS = 30;

function _db() { return require('../db/pool'); }

/* ── 스위치 ─────────────────────────────────────────────────────────────────── */
let _swCache = null;   // { at, on }
/** app_settings.review_link_capture = {"mode":"on"} 일 때만 켜짐 · 환경변수 둘이 있어야 · REVIEW_LINK_HARD_OFF=1 이면 무조건 꺼짐. 읽기 실패 = 꺼짐(fail-open = 사진 길 그대로). */
function configured(env = process.env) {
  return !!(String(env.REVIEW_CAPTURE_URL || '').trim() && String(env.REVIEW_CAPTURE_TOKEN || '').trim());
}
function parseSwitch(raw) {
  let v; try { v = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (_) { return false; }
  return !!(v && typeof v === 'object' && !Array.isArray(v) && String(v.mode || '').trim() === 'on');
}
async function readSwitch(db, { now = Date.now(), env = process.env } = {}) {
  if (String(env.REVIEW_LINK_HARD_OFF || '').trim() === '1') return { on: false, hardOff: true };
  if (!configured(env)) return { on: false, configured: false };
  if (_swCache && now - _swCache.at < CACHE_MS) return { on: _swCache.on };
  try {
    const { rows } = await (db || _db()).query('SELECT value FROM app_settings WHERE key = $1 LIMIT 1', [SETTING_KEY]);
    const on = rows.length ? parseSwitch(rows[0].value) : false;
    _swCache = { at: now, on };
    return { on };
  } catch (_) { return { on: false }; }   // 읽기 실패 = 꺼짐(캐시하지 않는다)
}
function _resetForTest() { _swCache = null; _inflight.clear(); _resultCache.clear(); _active.n = 0; _blockedUntil = 0; }

/* ── 링크 판별 ──────────────────────────────────────────────────────────────── */
const MSG_NOT_NAVER = '네이버 리뷰 링크가 아니에요 — 내 리뷰의 [공유하기]에서 복사한 링크(naver.me/…)를 넣어 주세요.';
const MSG_TRUNCATED = '링크가 끝까지 붙여졌는지 확인해 주세요.';
/**
 * 붙여 넣은 글 → 허용되는 네이버 리뷰 링크 하나. 허용 = https://naver.me/<코드 6자 이상> 또는
 * https://m.place.naver.com/my/<id>/reviewfeed?…reviewId=<24자리>. 앞뒤에 다른 글이 붙어 있으면 링크만 뽑는다.
 * 화면(campaign.html `_lkCheck`)에 같은 규칙의 사본이 있다 — 회귀가드가 같은 표본으로 둘을 대조한다.
 */
function normalizeLink(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return { ok: false, code: 'empty', msg: '' };
  const m = s.match(/(?:https?:\/\/)?(naver\.me\/[A-Za-z0-9]+|m\.place\.naver\.com\/my\/[0-9a-fA-F]+\/reviewfeed\?[^\s"'<>]+)/i);
  if (!m) return { ok: false, code: 'not_naver', msg: MSG_NOT_NAVER };
  const body = m[1];
  if (/^naver\.me\//i.test(body)) {
    const code = body.split('/')[1] || '';
    if (code.length < 6) return { ok: false, code: 'truncated', msg: MSG_TRUNCATED };
    if (code.length > 24) return { ok: false, code: 'not_naver', msg: MSG_NOT_NAVER };
    return { ok: true, kind: 'short', url: 'https://naver.me/' + code };
  }
  const rid = (body.match(/[?&]reviewId=([0-9a-fA-F]{24})(?![0-9a-fA-F])/) || [])[1];
  if (!rid) return { ok: false, code: 'truncated', msg: MSG_TRUNCATED };
  const owner = body.split('/')[2];
  return { ok: true, kind: 'feed', url: 'https://m.place.naver.com/my/' + owner + '/reviewfeed?reviewId=' + rid.toLowerCase() };
}

/* ── 판정 ───────────────────────────────────────────────────────────────────── */
const METHOD_LABEL = { receipt: '영수증', booking: '예약' };
const GENERIC_WORDS = ['한의원', '한방병원', '치과의원', '치과', '병원', '의원', '약국', '본점', '지점', '역점', '점'];   // 길이 긴 것부터 지운다
function _norm(s) { return require('./bookingCaptureCheck.service').normPlaceName(s); }
function _hasHangul(s) { return /[가-힣]/.test(String(s || '')); }
function _core(s) {
  let t = _norm(s);
  for (const g of GENERIC_WORDS) t = t.split(g).join('');
  return t;
}
function _bigrams(t) { const set = new Set(); for (let i = 0; i + 2 <= t.length; i++) set.add(t.slice(i, i + 2)); return set; }
/**
 * 공고 매장 ↔ 링크에서 읽은 매장 → same | variant | differs | unknown.
 *   same    = 정규화(띄어쓰기·기호·대소문자 무시)해서 같다
 *   variant = 한쪽이 한쪽을 품는다(지점명을 빼거나 붙임) — 반려하지 않고 직원 「확인 필요」
 *   differs = 품지도 않고, 업종어·지점어(한의원·병원·점 …)를 뺀 뒤에도 두 글자 조각이 하나도 안 겹친다 — **이때만** 자동 반려 근거
 *   unknown = 한쪽이 비었거나 한글이 없거나(영문 상호 ↔ 한글 표기를 못 가린다) 너무 짧다
 */
function compareStore(expected, read) {
  const a = _norm(expected), b = _norm(read);
  if (a.length < 2 || b.length < 2) return 'unknown';
  if (a === b) return 'same';
  if (a.includes(b) || b.includes(a)) return 'variant';
  if (!_hasHangul(expected) || !_hasHangul(read)) return 'unknown';
  const ca = _core(expected), cb = _core(read);
  if (ca.length < 2 || cb.length < 2) return 'unknown';
  const ba = _bigrams(ca), bb = _bigrams(cb);
  for (const g of ba) if (bb.has(g)) return 'variant';   // 조각이 겹치면 같은 상호의 다른 지점일 수 있다 — 반려하지 않는다
  return 'differs';
}
/** 카드 첫 줄 매장과 제목(og:title)의 매장이 서로 어긋나면 어느 쪽도 믿지 않는다. */
function _readStoreCandidates(read) {
  const c = [read && read.store, read && read.storeFromTitle].map(x => String(x || '').trim()).filter(Boolean);
  return [...new Set(c)];
}
function storeVerdict(expected, read) {
  const cands = _readStoreCandidates(read);
  if (!cands.length) return { v: 'unknown', readStore: '' };
  if (cands.length === 2) {
    const inner = compareStore(cands[0], cands[1]);
    if (inner !== 'same' && inner !== 'variant') return { v: 'unknown', readStore: cands[0] };   // 읽은 두 값이 서로 안 맞음 = 못 믿음
  }
  const vs = cands.map(c => compareStore(expected, c));
  let v = 'unknown';
  if (vs.includes('same')) v = 'same';
  else if (vs.includes('variant')) v = 'variant';
  else if (vs.every(x => x === 'differs')) v = 'differs';
  return { v, readStore: cands[0] };
}
/** 「인증 수단」 글자 → receipt | booking | null(못 읽음·둘 다·다른 수단). */
function methodOf(raw) {
  const t = String(raw || '');
  const r = /영수증/.test(t), b = /예약/.test(t);
  if (r && !b) return 'receipt';
  if (b && !r) return 'booking';
  return null;
}
/** 방문일 보여주기 — 「5월 06일 수요일」+「1」 → 「5월 6일 (수) · 1번째 방문」. 못 읽으면 원문. */
function fmtVisit(read) {
  const long = String((read && read.visitDateLong) || ''), short = String((read && read.visitDate) || '');
  const m = long.match(/(\d{1,2})월\s*(\d{1,2})일\s*([월화수목금토일])/);
  let d = m ? `${Number(m[1])}월 ${Number(m[2])}일 (${m[3]})` : short;
  if (!d) return '';
  if (read && read.visitNth) d += ` · ${Number(read.visitNth)}번째 방문`;
  return d;
}
/**
 * 판정 한 곳(사본 0). 입력: kind('receipt'|'booking') · 공고 매장 이름 · Worker 가 읽은 값.
 * @returns {{state:'ok'|'review'|'reject', reason:string, store:string, method:string, storeVerdict, methodVerdict, readStore, readMethod, visit}}
 */
function judge({ kind, expectedPlace, read } = {}) {
  const r = read || {};
  const sv = storeVerdict(expectedPlace, r);
  const expectedPlaceOk = !!_norm(expectedPlace);
  const storeV = expectedPlaceOk ? sv.v : 'unknown';
  const readMethod = methodOf(r.verifyMethod);
  const methodV = readMethod ? (readMethod === kind ? 'same' : 'differs') : 'unknown';
  const visit = fmtVisit(r);
  const base = { storeVerdict: storeV, methodVerdict: methodV, readStore: sv.readStore, readMethod: readMethod || '', visit };
  if (storeV === 'differs') return { ...base, state: 'reject', reason: 'store_differs' };
  if (methodV === 'differs') return { ...base, state: 'reject', reason: 'method_differs' };
  if (storeV === 'same' && methodV === 'same' && visit) return { ...base, state: 'ok', reason: '' };
  let reason = 'name_variant';
  if (!expectedPlaceOk) reason = 'no_expected_place';
  else if (storeV === 'unknown') reason = 'store_unread';
  else if (methodV === 'unknown') reason = 'method_unread';
  else if (!visit) reason = 'visit_unread';
  return { ...base, state: 'review', reason };
}

/* ── Worker 호출 ────────────────────────────────────────────────────────────── */
/** 어떤 실패도 던지지 않고 {status:'error'} 로 접는다(= 링크 기능만 못 쓰고 사진 길). */
async function callWorker(url, { env = process.env, fetchImpl = globalThis.fetch, timeoutMs = WORKER_FETCH_TIMEOUT_MS } = {}) {
  if (!configured(env) || typeof fetchImpl !== 'function') return { status: 'error', error: 'not_configured' };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(String(env.REVIEW_CAPTURE_URL).trim(), {
      method: 'POST', signal: ac.signal,
      headers: { 'content-type': 'application/json', 'x-capture-token': String(env.REVIEW_CAPTURE_TOKEN).trim() },
      body: JSON.stringify({ url, deadlineMs: WORKER_DEADLINE_MS }),
    });
    if (!res.ok) return { status: 'error', error: 'http_' + res.status };
    const j = await res.json();
    if (!j || typeof j !== 'object') return { status: 'error', error: 'bad_body' };
    return j;
  } catch (e) {
    return { status: ac.signal.aborted ? 'timeout' : 'error', error: String((e && e.name) || e).slice(0, 80) };
  } finally { clearTimeout(timer); }
}

/* ── 한도 · 공유 ────────────────────────────────────────────────────────────── */
const _inflight = new Map();      // `${appId}|${url}` → Promise  — 같은 링크 동시 호출은 한 번만
const _byOwner = new Set();       // 리뷰어 1명 동시 1건
const _active = { n: 0 };
const _resultCache = new Map();   // `${appId}|${url}` → { at, worker }
let _blockedUntil = 0;

function _cacheGet(key, now) {
  const e = _resultCache.get(key);
  if (!e) return null;
  if (now - e.at > RESULT_TTL_MS) { _resultCache.delete(key); return null; }
  return e.worker;
}
function _cacheSet(key, worker, now) {
  _resultCache.set(key, { at: now, worker });
  while (_resultCache.size > RESULT_CACHE_MAX) _resultCache.delete(_resultCache.keys().next().value);
}

/* ── 기록 ───────────────────────────────────────────────────────────────────── */
async function _insert(db, rec) {
  const { rows } = await db.query(
    `INSERT INTO review_link_checks
       (application_id, campaign_id, owner_reviewer_id, work_kind, sheet_id, tab_name, row_index, link, final_url, review_id,
        state, reason, store_verdict, method_verdict, read_json, expected_json, reject_no, capture_hash, capture_jpeg, preview_y, duration_ms)
     VALUES ($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16::jsonb,
       CASE WHEN $11 = 'reject' THEN (SELECT COUNT(*)::int + 1 FROM review_link_checks WHERE application_id = $1 AND state = 'reject') ELSE 0 END,
       $17,$18,$19,$20)
     RETURNING id, reject_no`,
    [rec.applicationId, rec.campaignId || '', rec.ownerReviewerId || null, rec.kind, rec.sheetId || '', rec.tabName || '', Number(rec.rowIndex) || 0,
      String(rec.link || '').slice(0, 500), String(rec.finalUrl || '').slice(0, 500), rec.reviewId || '',
      rec.state, rec.reason || '', rec.storeVerdict || '', rec.methodVerdict || '',
      JSON.stringify(rec.read || {}), JSON.stringify(rec.expected || {}),
      rec.captureHash || '', rec.captureJpeg || null, rec.previewY == null ? null : Number(rec.previewY), Number(rec.durationMs) || 0]);
  return rows[0];
}
async function rejectCount(db, applicationId) {
  const { rows } = await db.query(`SELECT COUNT(*)::int AS n FROM review_link_checks WHERE application_id = $1 AND state = 'reject'`, [applicationId]);
  return (rows[0] && rows[0].n) || 0;
}
async function _recentCount(db, applicationId) {
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS n FROM review_link_checks WHERE application_id = $1 AND created_at > NOW() - INTERVAL '1 hour'`, [applicationId]);
  return (rows[0] && rows[0].n) || 0;
}
/** 같은 리뷰 id 를 **다른 참여건이 먼저** 받아들여진(ok·review) 상태로 냈나(이 참여건이 먼저 냈으면 재활용이 아니다 — 원래 주인이 도용 뒤에 표시되지 않게). */
async function _reusedByOther(db, applicationId, reviewId) {
  if (!reviewId) return false;
  const { rows } = await db.query(
    `SELECT 1 FROM review_link_checks o
      WHERE o.review_id = $1 AND o.application_id <> $2 AND o.state IN ('ok','review')
        AND o.id < COALESCE((SELECT MIN(m.id) FROM review_link_checks m WHERE m.review_id = $1 AND m.application_id = $2 AND m.state IN ('ok','review')), 9223372036854775807)
      LIMIT 1`, [reviewId, applicationId]);
  return rows.length > 0;
}
async function _pruneImages(db) {
  try { await db.query(`UPDATE review_link_checks SET capture_jpeg = NULL WHERE capture_jpeg IS NOT NULL AND created_at < NOW() - INTERVAL '${IMAGE_KEEP_DAYS} days'`); }
  catch (_) { /* 정리 실패는 삼킨다 */ }
}

/** 화면이 받는 결과 모양 — 읽은 값 + 공고 값 + 사진(받아들일 때 / 반려 미리보기). */
function _view({ j, rec, expectedPlace, kind, rejects, worker, state }) {
  const img = worker && worker.image && worker.image.base64 ? worker.image : null;
  return {
    state, reason: rec.reason || '',
    read: { store: rec.readStore || '', visit: rec.visit || '', method: rec.readMethod ? METHOD_LABEL[rec.readMethod] : '' },
    expected: { store: String(expectedPlace || ''), method: METHOD_LABEL[kind] || '' },
    storeSame: rec.storeVerdict === 'same' ? true : (rec.storeVerdict === 'differs' ? false : null),
    methodSame: rec.methodVerdict === 'same' ? true : (rec.methodVerdict === 'differs' ? false : null),
    rejects, photoOpen: rejects >= REJECTS_FOR_PHOTO,
    checkId: j ? j.id : null,
    image: img ? { mime: img.mime || 'image/jpeg', base64: img.base64, previewY: img.textTop == null ? null : Number(img.textTop), width: Number(img.width) || 0, height: Number(img.height) || 0 } : null,
  };
}
const UNAVAILABLE_REASON = { private: 'private', not_found: 'not_found', timeout: 'timeout', blocked: 'not_found', error: 'not_found', busy: 'timeout' };
function _unavailable(reason, rejects) {
  return { state: 'unavailable', reason, uiReason: UNAVAILABLE_REASON[reason] || 'not_found', rejects: rejects || 0, photoOpen: true, image: null };
}

/**
 * 기록 저장 — 「재사용 조회 → 기록」을 **한 트랜잭션 + 리뷰 id 키 잠금**으로 한다(결정 492 후속 · 코드리뷰 지적).
 *   잠금 없이 조회와 저장을 따로 하면, 서로 다른 리뷰어가 같은 리뷰 id 를 동시에 확인할 때 둘 다 조회를 끝낸 뒤에야 저장해서
 *   둘 다 `ok`(재사용 표시 0)가 된다(리뷰어별 동시 1건 상한은 소유자가 다르면 막지 못한다).
 *   ★ 잠금 순서: 이 함수는 `pg_advisory_xact_lock(hashtext('review_link_rid'), hashtext(<리뷰 id>))` **하나만** 잡고(잎 잠금) 그 안에서
 *     review_link_checks 읽기·쓰기만 한다 — 다른 advisory 잠금·행 잠금을 이어 잡지 않으므로 다른 경로와 순서가 엇갈릴 일이 없다.
 *   반려(reject)·리뷰 id 없음은 재사용 판정을 하지 않으므로 잠금 없이 바로 쓴다. 트랜잭션을 못 열거나 실패하면 잠금 없는 한 줄 기록으로 접는다(기록은 남긴다).
 * @returns {{row, reused:boolean}}  reused 이면 저장된 기록의 state='review' · reason='review_reused'
 */
async function recordCheck(db, rec) {
  const plain = async () => ({ row: await _insert(db, rec), reused: false });
  if (rec.state === 'reject' || !rec.reviewId || !db || typeof db.connect !== 'function') return plain();
  let client = null;
  try {
    client = await db.connect();
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('review_link_rid'), hashtext($1))`, [rec.reviewId]);
    const reused = await _reusedByOther(client, rec.applicationId, rec.reviewId);
    const row = await _insert(client, reused ? { ...rec, state: 'review', reason: 'review_reused' } : rec);
    await client.query('COMMIT');
    return { row, reused };
  } catch (e) {
    try { if (client) await client.query('ROLLBACK'); } catch (_) { /* 이미 끝남 */ }
    logger.warn(`[reviewLink] 잠금 기록 실패 — 잠금 없이 한 줄 기록으로: ${e.message}`);
    return plain();
  } finally { try { if (client) client.release(); } catch (_) { /* 반납 실패는 무시 */ } }
}

/**
 * 링크 한 건 확인 — 던지지 않는다(어떤 실패도 `unavailable` 로 접혀 사진 길이 열린다).
 * @param ctx {db, kind, link, applicationId, campaignId, ownerReviewerId, target:{sheetId,tabName,rowIndex}, expectedPlace}
 * @param deps 시험용 {callWorker, now}
 */
async function checkLink(ctx, deps = {}) {
  const db = ctx.db || _db();
  const now = deps.now ? deps.now() : Date.now();
  const doCall = deps.callWorker || callWorker;
  const norm = normalizeLink(ctx.link);
  if (!norm.ok) return { state: 'invalid', reason: norm.code, msg: norm.msg, rejects: 0, photoOpen: false };
  const key = `${ctx.applicationId}|${norm.url}`;
  if (_inflight.has(key)) return _inflight.get(key);   // 같은 링크 동시 호출 = 같은 결과(한 번만 부른다 · 기록도 한 번)
  const p = (async () => {
    let rejects = 0;
    try { rejects = await rejectCount(db, ctx.applicationId); } catch (_) { rejects = 0; }
    const t0 = Date.now();
    let worker = _cacheGet(key, now);
    let fromCache = !!worker;
    if (!worker) {
      if (now < _blockedUntil) return _unavailable('blocked', rejects);
      const ownerKey = String(ctx.ownerReviewerId || ctx.applicationId);
      if (_byOwner.has(ownerKey)) return _unavailable('busy', rejects);
      if (_active.n >= MAX_CONCURRENT) return _unavailable('busy', rejects);
      _byOwner.add(ownerKey); _active.n++;   // 자리를 **먼저** 잡는다(아래에서 DB 를 기다리는 사이 다른 호출이 같은 자리를 보지 않게)
      try {
        let recent = 0;
        try { recent = await _recentCount(db, ctx.applicationId); } catch (_) { recent = 0; }
        if (recent >= PER_APP_PER_HOUR) return _unavailable('busy', rejects);
        worker = await doCall(norm.url);
      } finally { _byOwner.delete(ownerKey); _active.n--; }
    }
    const status = String((worker && worker.status) || 'error');
    const baseRec = {
      applicationId: ctx.applicationId, campaignId: ctx.campaignId, ownerReviewerId: ctx.ownerReviewerId, kind: ctx.kind,
      sheetId: ctx.target && ctx.target.sheetId, tabName: ctx.target && ctx.target.tabName, rowIndex: ctx.target && ctx.target.rowIndex,
      link: norm.url, finalUrl: (worker && worker.finalUrl) || '', reviewId: /^[0-9a-f]{24}$/.test(String(worker && worker.reviewId || '')) ? worker.reviewId : '',
      durationMs: Number(worker && worker.ms) || (Date.now() - t0),
      expected: { placeName: String(ctx.expectedPlace || ''), method: METHOD_LABEL[ctx.kind] || '' },
    };
    if (status !== 'ok' || !worker.data || !worker.data.found || !worker.image || !worker.image.base64) {
      const reason = ['private', 'not_found', 'timeout', 'blocked'].includes(status) ? status : 'error';
      if (reason === 'blocked') { _blockedUntil = Date.now() + BLOCK_COOLDOWN_MS; logger.error('[reviewLink] 네이버 차단 징후 — 10분간 링크 확인을 쉰다(사진 길로 안내)'); }
      else if (reason === 'error') logger.warn(`[reviewLink] Worker 오류: ${worker && worker.error}`);
      try { await _insert(db, { ...baseRec, state: 'unavailable', reason }); } catch (e) { logger.warn(`[reviewLink] 기록 실패(무시): ${e.message}`); }
      return _unavailable(reason, rejects);
    }
    if (!fromCache) _cacheSet(key, worker, Date.now());
    const verdict = judge({ kind: ctx.kind, expectedPlace: ctx.expectedPlace, read: worker.data });
    let state = verdict.state, reason = verdict.reason;
    const jpegBuf = state === 'reject' ? Buffer.from(worker.image.base64, 'base64') : null;
    const hash = crypto.createHash('sha256').update(worker.image.base64).digest('hex');
    const readJson = { store: worker.data.store || '', storeFromTitle: worker.data.storeFromTitle || '', visitDate: worker.data.visitDate || '', visitDateLong: worker.data.visitDateLong || '',
      visitNth: worker.data.visitNth || '', verifyMethod: worker.data.verifyMethod || '', views: worker.data.views || '', rating: worker.data.rating || '' };
    let row = null;
    try {
      const rc = await recordCheck(db, { ...baseRec, state, reason, storeVerdict: verdict.storeVerdict, methodVerdict: verdict.methodVerdict,
        read: readJson, captureHash: hash, captureJpeg: jpegBuf, previewY: worker.image.textTop });
      row = rc.row;
      if (rc.reused) { state = 'review'; reason = 'review_reused'; }   // 재사용 판정은 저장과 같은 잠금 안에서 났다 — 응답도 그 결과를 따른다
    } catch (e) { logger.warn(`[reviewLink] 기록 실패(무시): ${e.message}`); }
    if (state === 'reject') { rejects = (row && row.reject_no) || rejects + 1; _pruneImages(db); }
    // 기록에 실패한 반려는 세어지지 않는다 — 반려로 막지 않고 「확인 필요」로 접는다(횟수를 못 세면 사진 길이 영영 안 열릴 수 있다)
    if (state === 'reject' && !row) { state = 'review'; reason = 'record_failed'; }
    return _view({ j: row, rec: { ...verdict, reason }, expectedPlace: ctx.expectedPlace, kind: ctx.kind, rejects, worker, state });
  })().catch((e) => { logger.warn(`[reviewLink] 확인 중 오류 — 사진 길로: ${e.message}`); return _unavailable('error', 0); });
  _inflight.set(key, p);
  try { return await p; } finally { _inflight.delete(key); }
}

/** 공고 매장 이름 — 리뷰어 화면·2차 검수·예약내역 검사와 같은 출처. 못 읽으면 ''(= 판정에서 「확인 필요」). */
async function expectedPlaceFor(db, kind, sheetId, tabName) {
  try {
    const info = kind === 'receipt'
      ? await require('./receiptPool.service').placeInfoForTab(db, sheetId, tabName)
      : await require('./bookingSlots.service').placeInfoForTab(db, sheetId, tabName);
    return (info && info.placeName) || '';
  } catch (_) { return ''; }
}

/** 참여 상세에 실을 칸 — 꺼져 있으면 null(칸 자체가 없다 = 구버전과 같다). */
async function detailView(db, { applicationId, kind } = {}) {
  try {
    const sw = await readSwitch(db);
    if (!sw.on || (kind !== 'receipt' && kind !== 'booking')) return null;
    return { on: true, rejects: await rejectCount(db, applicationId), photoAfter: REJECTS_FOR_PHOTO, kind, limitSec: Math.round(WORKER_DEADLINE_MS / 1000) };
  } catch (_) { return null; }
}

/* ── 직원 화면 ──────────────────────────────────────────────────────────────── */
const UNAVAILABLE_HEAD = {
  private: '링크 확인 못 함', not_found: '링크 확인 못 함', timeout: '링크 확인 못 함', blocked: '링크 확인 못 함', busy: '링크 확인 못 함', error: '링크 확인 못 함',
};
const UNAVAILABLE_DETAIL = {
  private: '리뷰 홈이 비공개예요', not_found: '링크가 안 열렸어요', timeout: '확인 시간이 지났어요', blocked: '링크가 안 열렸어요', busy: '확인 시간이 지났어요', error: '링크가 안 열렸어요',
};
const BAND_DETAIL = { private: '리뷰 홈 비공개', not_found: '링크 안 열림', timeout: '확인 시간 초과', blocked: '링크 안 열림', busy: '확인 시간 초과', error: '링크 안 열림' };
function _readLine(rd, ex, sv, mv) {
  const store = rd.store || rd.storeFromTitle || '';
  const bits = [];
  if (rd.visitDate) bits.push('방문 ' + rd.visitDate);
  const m = methodOf(rd.verifyMethod);
  if (m) bits.push(METHOD_LABEL[m]);
  const ok = [];
  if (sv === 'same') ok.push('매장'); if (mv === 'same') ok.push('인증 수단');
  const tail = ok.length ? ` (${ok.join('·')} 같음)` : '';
  return '읽은 값: ' + (store ? store + (bits.length ? ' · ' : '') : '') + bits.join(' · ') + tail;
}
/**
 * 검수 카드에 실을 글 — 판정과 같은 재료에서 한 곳에서 만든다(화면은 그리기만).
 * @returns {{head:string, detail:string, lines:string[], bandDetail?:string}}
 */
function staffText(rec) {
  const rd = rec.read_json || rec.read || {}, ex = rec.expected_json || rec.expected || {};
  const store = rd.store || rd.storeFromTitle || '';
  const q = (s) => `'${s}'`;
  const reason = rec.reason;
  if (rec.state === 'reject') {
    const n = Number(rec.reject_no) || 1;
    if (reason === 'method_differs') {
      return { head: '공고한 인증 수단과 달라요', detail: `링크는 ${METHOD_LABEL[methodOf(rd.verifyMethod)] || rd.verifyMethod || '?'} 리뷰 · 공고는 ${ex.method || ''} 리뷰`,
        lines: [`리뷰어에게 다시 내라고 안내했어요 · 반려 ${n}회`] };
    }
    return { head: '공고한 매장과 달라요', detail: `링크 ${q(store)} · 공고 ${q(ex.placeName || '')}`, lines: [`리뷰어에게 다시 내라고 안내했어요 · 반려 ${n}회`] };
  }
  if (rec.state === 'review') {
    const read = _readLine(rd, ex, rec.store_verdict, rec.method_verdict);
    const map = {
      name_variant: ['지점명 표기가 달라요', `링크 ${q(store)} · 공고 ${q(ex.placeName || '')}`],
      store_unread: ['매장 이름을 확실히 읽지 못했어요', `링크 ${q(store)} · 공고 ${q(ex.placeName || '')}`],
      method_unread: ['일부를 읽지 못했어요', '인증 수단을 읽지 못했어요'],
      visit_unread: ['일부를 읽지 못했어요', '방문일을 읽지 못했어요'],
      no_expected_place: ['공고 매장을 몰라 비교하지 못했어요', `링크 ${q(store)}`],
      review_reused: ['같은 리뷰를 다른 참여건에서도 냈어요', '다른 참여에서 이미 받은 리뷰 링크예요'],
      record_failed: ['확인 기록을 남기지 못했어요', '직접 확인해 주세요'],
    };
    const [head, detail] = map[reason] || ['직접 확인해 주세요', ''];
    return { head, detail, lines: [read] };
  }
  const key = ['private', 'not_found', 'timeout', 'blocked', 'busy', 'error'].includes(reason) ? reason : 'not_found';
  if (rec.state === 'unavailable' || reason === 'rejected_twice') {
    if (reason === 'rejected_twice') return { head: '자동 반려 2번 뒤 사진으로 냈어요', detail: '링크가 계속 맞지 않아 사진 길로 냈어요', lines: ['리뷰어가 캡처 사진을 직접 올렸어요'], bandDetail: '자동 반려 2번' };
    return { head: UNAVAILABLE_HEAD[key], detail: UNAVAILABLE_DETAIL[key], lines: ['리뷰어가 캡처 사진을 직접 올렸어요'], bandDetail: BAND_DETAIL[key] };
  }
  return { head: '', detail: '', lines: [] };
}

/**
 * 검수 항목(checks.link) — 그 작업 줄의 **가장 최근** 링크 확인 기록에서. 기록이 없으면 null(= checks 에 키를 만들지 않는다 · 종전과 같다).
 *   ok → pass · review → warn(link_review) · unavailable/reject 뒤 사진 제출 → warn(link_photo)
 */
async function evidenceForRow(db, { sheetId, tabName, rowIndex, fileId } = {}) {
  if (!sheetId || !tabName || !rowIndex) return null;
  try {
    /* ★ 제출한 캡처에 묶는다(결정 492 후속 · 코드리뷰 지적): 파일 번호가 오면 **그 파일을 낸 시각 이전**의 가장 최근 확인만 본다.
       리뷰는 「확인 → 제출」 순서라 그 캡처의 근거는 늘 낸 시각 이전에 있다 — 제출 뒤 다른(낡은) 탭에서 한 새 확인이 이미 낸 캡처에 붙어
       재검수 때 「비공개라 사진으로 냈어요」 같은 일어나지 않은 경고를 만들지 못하게 한다. 원장에 그 파일이 아직 없으면(첫 검수가 원장보다 먼저) 시각 제한 없이 가장 최근(= 방금 한 확인).
       파일 번호가 없는 호출(구버전)은 종전 그대로 줄의 가장 최근 확인. */
    const { rows } = await db.query(
      `SELECT c.id, c.state, c.reason, c.link, c.final_url, c.review_id, c.store_verdict, c.method_verdict, c.read_json, c.expected_json, c.reject_no, c.preview_y
         FROM review_link_checks c
        WHERE c.sheet_id = $1 AND c.tab_name = $2 AND c.row_index = $3
          AND ($4::text IS NULL OR c.created_at <= COALESCE((SELECT MIN(s.uploaded_at) FROM review_submissions s WHERE s.file_id = $4), 'infinity'::timestamptz))
        ORDER BY c.id DESC LIMIT 1`,
      [sheetId, tabName, Number(rowIndex), fileId ? String(fileId) : null]);
    const r = rows[0];
    if (!r) return null;
    const common = { checkId: Number(r.id), link: r.link, finalUrl: r.final_url, reviewId: r.review_id, previewY: r.preview_y == null ? null : Number(r.preview_y) };
    if (r.state === 'ok') return { verdict: 'pass', kind: 'ok', ...common };
    if (r.state === 'review') return { verdict: 'warn', kind: 'review', reason: r.reason, ...staffText(r), ...common };
    const t = r.state === 'reject' ? staffText({ ...r, state: 'unavailable', reason: 'rejected_twice' }) : staffText(r);
    return { verdict: 'warn', kind: 'photo', reason: r.state === 'reject' ? 'rejected_twice' : r.reason, ...t, ...common };
  } catch (_) { return null; }
}

/* ═══ 작업표 「리뷰링크」 칸 (결정 503) — 영수증·예약 작업표의 줄마다 리뷰어가 낸 리뷰 링크를 읽어 보여 준다 ═══
   ★ 읽기 전용 · 저장 0 · 마이그레이션 0 — `review_link_checks` 가 단일 출처(복사본을 만들지 않는다 → 재확인·정정과 갈리지 않는다).
   ★ 어느 기록인가 = `evidenceForRow` 와 같은 규칙: 그 줄의 **가장 최근 리뷰 사진 제출 시각 이전**의 가장 최근 확인.
     (줄마다 따로 부르면 N+1 이라 한 번에 묶는다.) 다른 점 하나 = 줄을 **지금 잡고 있는 신청**(상태 submitted)의 기록만 — 줄이 재배정돼도 앞사람 링크가 새 사람 줄에 붙지 않는다.
   ★ 보이는 state = ok · review 뿐. reject(자동 반려) · unavailable(비공개라 사진으로 제출) 은 빈칸 — 「링크를 낸 적이 없는 줄」과 「링크가 있는 줄」을 섞지 않는다. */
const REVIEW_LINK_HOSTS = new Set(['naver.me', 'm.place.naver.com', 'place.naver.com', 'pcmap.place.naver.com', 'map.naver.com', 'm.map.naver.com']);
/** 사람에게 보여 주고 엑셀·화면 링크로 쓸 수 있는 주소만 통과 — http(s) · 네이버 허용 호스트 · 로그인 정보·공백·따옴표·꺾쇠 없음 · 수식 시작(= + - @) 불가(http 로 시작해야 하므로 자연히 막힌다). 아니면 ''. */
function safeReviewUrl(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s || s.length > 500 || /[\s\u0000-\u001f"'<>\\`]/.test(s)) return '';
  let u;
  try { u = new URL(s); } catch (_) { return ''; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
  if (u.username || u.password || u.port) return '';
  if (!REVIEW_LINK_HOSTS.has(u.hostname.toLowerCase())) return '';
  return s;
}
/** 확인 기록 한 줄 → 작업표에 보일 {url, state}. ok·review 만 · 리뷰어가 낸 공유 링크(link) 우선 → 없거나 허용 밖이면 final_url · 둘 다 안 되면 null. */
function pickRowLink(rec) {
  if (!rec || (rec.state !== 'ok' && rec.state !== 'review')) return null;
  const url = safeReviewUrl(rec.link) || safeReviewUrl(rec.final_url);
  return url ? { url, state: rec.state } : null;
}
/**
 * 한 작업표의 줄별 리뷰 링크 — 쿼리 2번(해당 탭 판정 + 묶음 조회).
 *   null = 영수증·예약 작업표가 아니거나 판정을 못 했다(칸을 싣지 않는다 = 종전 표)
 *   {bySeq: Map(줄 번호 → {url, state}), unavailable} = 칸을 싣는다 · 묶음 조회가 실패하면 unavailable=true + 빈 Map(작업표는 정상 · 칸만 빈다)
 * 던지지 않는다.
 */
async function reviewLinksForTab(db, { sheetId, tabName } = {}) {
  if (!sheetId || !tabName) return null;
  try {
    const { rows } = await db.query(
      `SELECT (EXISTS (SELECT 1 FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2)
            OR EXISTS (SELECT 1 FROM booking_slots WHERE sheet_id = $1 AND tab_name = $2)) AS applies`, [sheetId, tabName]);
    if (!rows[0] || rows[0].applies !== true) return null;
  } catch (_) { return null; }
  const bySeq = new Map();
  try {
    const { rows } = await db.query(
      `SELECT sl.seq, c.state, c.link, c.final_url
         FROM (SELECT p.seq, p.id AS slot_id, 'receipt'::text AS kind FROM receipt_pool p
                WHERE p.sheet_id = $1 AND p.tab_name = $2 AND p.seq IS NOT NULL
               UNION ALL
               SELECT b.seq, b.id, 'booking'::text FROM booking_slots b
                WHERE b.sheet_id = $1 AND b.tab_name = $2 AND b.seq IS NOT NULL) sl
         JOIN (SELECT row_index, MAX(uploaded_at) AS up FROM review_submissions
                WHERE sheet_id = $1 AND tab_name = $2 AND slot_key = 'review' AND row_index IS NOT NULL
                GROUP BY row_index) f ON f.row_index = sl.seq
         JOIN LATERAL (
              SELECT k.state, k.link, k.final_url
                FROM review_link_checks k
                JOIN campaign_applications ca ON ca.id = k.application_id AND ca.status = 'submitted'
                 AND ((sl.kind = 'receipt' AND ca.receipt_pool_id = sl.slot_id) OR (sl.kind = 'booking' AND ca.booking_slot_id = sl.slot_id))
               WHERE k.sheet_id = $1 AND k.tab_name = $2 AND k.row_index = sl.seq
                 AND k.created_at <= COALESCE(f.up, 'infinity'::timestamptz)
               ORDER BY k.id DESC LIMIT 1) c ON TRUE`, [sheetId, tabName]);
    for (const r of rows) {
      const pick = pickRowLink(r);
      if (pick) bySeq.set(Number(r.seq), pick);
    }
  } catch (_) { return { bySeq: new Map(), unavailable: true }; }
  return { bySeq, unavailable: false };
}

/** 「자동 반려됨」 대상 조건 — 목록과 건수가 **같은 식**을 쓴다(둘이 어긋나면 칩 숫자와 카드 수가 갈린다). null = 담당 탭 0개(0건). */
function _rejectScope({ sheetId, tabName, tabs } = {}) {
  const where = [], params = [];
  if (sheetId) { params.push(sheetId); where.push(`c.sheet_id = $${params.length}`); }
  if (tabName) { params.push(tabName); where.push(`c.tab_name = $${params.length}`); }
  if (Array.isArray(tabs)) {
    if (!tabs.length) return null;   // 담당 탭 0개 = 0건(모르면 전체를 세지 않는다)
    params.push(tabs.map(t => String((t && t.sheetId) || ''))); params.push(tabs.map(t => String((t && t.tabName) || '')));
    where.push(`(c.sheet_id, c.tab_name) IN (SELECT s, t FROM unnest($${params.length - 1}::text[], $${params.length}::text[]) AS x(s, t))`);
  }
  return { where, params };
}
const _REJECT_PENDING_SQL = (where, inner) => `SELECT * FROM (
       SELECT DISTINCT ON (c.application_id) ${inner}
         FROM review_link_checks c LEFT JOIN campaign_applications ca ON ca.id = c.application_id
        WHERE c.created_at > NOW() - INTERVAL '${IMAGE_KEEP_DAYS} days' ${where.length ? 'AND ' + where.join(' AND ') : ''}
        ORDER BY c.application_id, c.id DESC) x
      WHERE x.state = 'reject'
        AND NOT EXISTS (SELECT 1 FROM review_submissions s WHERE s.sheet_id = x.sheet_id AND s.tab_name = x.tab_name AND s.row_index = x.row_index
                          AND COALESCE(s.slot_key, 'review') = 'review' AND s.uploaded_at > x.created_at)`;
/** 자동 반려 대기 건수 — 카드 상한(limit)과 무관한 **전체** 건수(유형 칩 합계용). */
async function countRejectCards(db, filter = {}) {
  const sc = _rejectScope(filter);
  if (!sc) return 0;
  const { rows } = await db.query(`SELECT COUNT(*)::int AS n FROM (${_REJECT_PENDING_SQL(sc.where, 'c.id, c.application_id, c.sheet_id, c.tab_name, c.row_index, c.state, c.created_at')}) y`, sc.params);
  return (rows[0] && rows[0].n) || 0;
}
/** 목록 + 전체 건수 + 잘림 여부 한 번에 — 라우트는 이것만 쓴다(길이를 건수로 더하지 않는다). 건수 조회가 실패하면 카드 수가 상한에 닿았는지로 잘림을 판단한다(모르면 잘렸다고 말한다). */
async function rejectListSummary(db, filter = {}) {
  const limit = Math.min(Number(filter.limit) || 100, 300);
  const cards = await listRejectCards(db, { ...filter, limit });
  let total = cards.length, exact = true;
  try { total = await countRejectCards(db, filter); } catch (_) { exact = false; }
  return { cards, total: Math.max(total, cards.length), truncated: exact ? total > cards.length : cards.length >= limit };
}
/** 직원 검수 목록에 끼울 「자동 반려됨」 카드 — 참여건마다 가장 최근 기록이 반려이고 그 뒤 리뷰 사진이 안 올라온 것만. */
async function listRejectCards(db, { sheetId, tabName, tabs, limit = 100 } = {}) {
  const sc = _rejectScope({ sheetId, tabName, tabs });
  if (!sc) return [];
  const params = sc.params.slice();
  params.push(Math.min(Number(limit) || 100, 300));
  const { rows } = await db.query(
    `${_REJECT_PENDING_SQL(sc.where, `c.id, c.application_id, c.work_kind, c.sheet_id, c.tab_name, c.row_index, c.link, c.final_url, c.review_id,
              c.state, c.reason, c.store_verdict, c.method_verdict, c.read_json, c.expected_json, c.reject_no, c.preview_y, c.created_at,
              (c.capture_jpeg IS NOT NULL) AS has_image, ca.applicant_name`)}
      ORDER BY x.created_at DESC LIMIT $${params.length}`, params);
  return rows.map(r => {
    const t = staffText(r);
    return {
      id: 'lk' + r.id, file_id: '', link_reject: true, link_check_id: Number(r.id), sheet_id: r.sheet_id, tab_name: r.tab_name, row_index: r.row_index,
      reviewer_name: r.applicant_name || '', slot_key: 'review', status: 'fail', channel: null,
      checks: { link: { verdict: 'fail', kind: 'auto_reject', reason: r.reason, head: t.head, detail: t.detail, lines: t.lines, link: r.link, finalUrl: r.final_url, rejects: r.reject_no, hasImage: !!r.has_image, previewY: r.preview_y == null ? null : Number(r.preview_y) } },
      created_at: r.created_at,
    };
  });
}
async function captureImage(db, id) {
  const { rows } = await db.query(`SELECT capture_jpeg FROM review_link_checks WHERE id = $1 AND state = 'reject' LIMIT 1`, [Number(id) || 0]);
  return rows[0] && rows[0].capture_jpeg ? rows[0].capture_jpeg : null;
}

module.exports = {
  SETTING_KEY, WORKER_DEADLINE_MS, WORKER_FETCH_TIMEOUT_MS, REJECTS_FOR_PHOTO, PER_APP_PER_HOUR, MAX_CONCURRENT, BLOCK_COOLDOWN_MS,
  configured, parseSwitch, readSwitch, normalizeLink, compareStore, storeVerdict, methodOf, fmtVisit, judge,
  callWorker, checkLink, expectedPlaceFor, detailView, rejectCount, staffText, evidenceForRow, safeReviewUrl, pickRowLink, reviewLinksForTab, listRejectCards, countRejectCards, rejectListSummary, recordCheck, captureImage,
  _resetForTest,
};
