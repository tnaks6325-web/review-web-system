'use strict';
/**
 * receiptOcrGate — 영수증 사진 올리기 입구의 「네이버 글자 인식(OCR)으로 읽히는 사진인가」 사전 검수 (결정 501)
 *
 * 입구 한 곳(POST /api/order/receipt-review-image)이 사진을 드라이브에 올리기 **전에** 부른다.
 * 인트라넷 리뷰오더 · 리뷰웹 관리자 공고 수정 창 · 작업보드 프록시가 전부 이 입구를 지난다(사본 0).
 *
 * 판정 = 같은 사진을 AI 가 **두 번 독립으로**(병렬) 읽은 결과를 비교한다.
 *   조사(2026-12-15)에서 한 번만 물으면 흐린 사진도 지어내서 「읽힘」이라고 답했다(사용자 예시 사진이 그랬다).
 *   지어낸 값은 두 번 읽으면 서로 달라진다 — 그 불일치 + 글자 방향 + 읽을 수 있다는 자기판정을 함께 본다.
 *
 *   거절(rejected)  = 아래 넷 중 하나 — 사진은 드라이브에도 목록에도 올라가지 않는다
 *     · rotated / upside_down : 두 번 읽은 결과가 모두 「글자가 옆으로 눕거나 거꾸로」(사진 가로세로 비율이 아니라 **글자 방향**)
 *     · too_small            : 사진 짧은 변이 바닥(MIN_SHORT_SIDE)보다 작다 · 또는 두 번 모두 못 읽겠다 + 「너무 작음·영수증이 작게 찍힘」 표시 · 또는 두 번 모두 「영수증이 작게 찍힘」 + 한쪽이 못 읽겠다
 *     · unreadable           : 두 번 모두 「네이버가 못 읽는다」 · 영수증이 아님 · 두 번 읽은 핵심 값이 둘 이상 서로 다름(지어낸 값)
 *   확인 못 함(unchecked) = AI 설정 없음·장애·시간 초과·응답 깨짐(재질문 1회 뒤에도)·사진을 못 열음·한쪽 읽기만 성공 — **막지 않는다**(올라가고 표시만)
 *   통과(ok)        = 위에 안 걸림
 *
 *   ★ 자동 세우기(사용자 확정 2026-12-16): 두 읽기가 **같은 방향**(top_right → 시계 270° · top_left → 90° · upside_down → 180°)을 말하면 서버가 sharp 로 돌려 세우고(EXIF 먼저) **돌린 사진으로 두 번 읽기를 다시** 한다.
 *     통과 = 돌린 바이트를 올린다(응답 rotated) · 다시 읽어도 못 읽으면 unreadable 거절(「세워서 다시」 문장 금지) · 방향이 엇갈리거나 돌릴 수 없거나(sharp 없음·오류·HEIC) 다시 읽기가 못 끝나면 **돌리지 않은 종전 거절**(잘못 통과시키지 않는다).
 * ★ fail 방향: 판정이 **못 끝나면** 항상 통과 + 「확인 못 함」. 막는 쪽은 두 번 읽은 결과가 같은 말을 할 때뿐이다(멀쩡한 영수증을 막는 쪽이 더 아프다).
 * ★ 스위치(운영): 기본 켜짐. 끄기 = app_settings.receipt_ocr_gate = {"mode":"off"} (재배포 없음 · 10초 캐시) 또는 환경변수 RECEIPT_OCR_GATE_OFF=1(비상).
 *   스위치 읽기 실패 = 검수를 건너뛴다(통과 + 확인 못 함). 꺼짐 = 종전 동작(응답에 ocr 칸이 아예 없다).
 * ★ 열쇠·호출은 gemini.service 단일 출처(readReceiptPhoto → _runModel) — 여기서 열쇠를 읽거나 내보내지 않는다. 사진 내용·AI 답은 로그에 남기지 않는다.
 */
const crypto = require('crypto');
const { logger } = require('../utils/logger');

const SETTING_KEY = 'receipt_ocr_gate';
const SWITCH_CACHE_MS = 10_000;

/** 사진 짧은 변이 이보다 작으면 AI 를 부르지 않고 바로 거절(영수증 한 장이 들어갈 수 없는 크기). 합성 평가세트의 「통과해야 하는 사진」 중 최소가 240px. */
const MIN_SHORT_SIDE = 200;
/** AI 에 보내는 사진의 긴 변 상한(넘으면 줄여서) — 요청 크기·시간을 줄인다. 확대는 하지 않는다. */
const SEND_MAX_SIDE = 2048;
/** 서버 판정 시한(한 장) — 실측 AI 한 번 중앙값 1.6초·최대 3.7초(조사 82회). 호출 한 번 8초·재시도 포함 전체 15초. 넘으면 「확인 못 함」으로 통과. */
const DEADLINE_MS = parseInt(process.env.RECEIPT_OCR_DEADLINE_MS || '15000', 10);
const CALL_TIMEOUT_MS = 8000;
const MAX_CONCURRENT_READS = Math.max(2, parseInt(process.env.RECEIPT_OCR_CONCURRENCY || '8', 10) || 8);

/** ★ 세워서 통과하려면 일반 사진보다 엄격하다(실측: 사용자 예시 같은 흐린 사진은 세워도 읽기마다 상호·전화·시각이 흔들리는데 값 불일치 「둘 이상」 규칙만으로는 6번 중 2번 통과했다).
 *  — 두 읽기 모두 7칸 중 이 수 이상 읽고 · 값이 하나도 갈리지 않아야 한다. 못 채우면 세우기를 포기하고 거절(= 세우기 이전과 같은 결과 · 회귀 없음). */
const ROTATE_MIN_READABLE = 6;

/** AI 가 읽을 수 있는 형식 — gif 는 지원 목록 밖(통과 + 확인 못 함). */
const AI_MIME = /^image\/(?:jpe?g|png|webp|heic|heif)$/i;

const MESSAGES = Object.freeze({
  too_small: '사진이 너무 작아요 — 영수증을 가까이서 다시 찍어 주세요',
  rotated: '영수증이 옆으로 누워 있어요 — 세워서 다시 올려 주세요',
  upside_down: '영수증이 거꾸로 되어 있어요 — 바로 세워서 다시 올려 주세요',
  unreadable: '글자를 읽을 수 없어요 — 흔들리지 않게 영수증만 크게 다시 찍어 주세요',
});
const UNCHECKED_MESSAGE = '글자 인식 검수를 하지 못했어요 — 사진은 올라갔어요';

/* ── 한 번 읽은 결과 → 비교용 모양 ─────────────────────────────────────── */
const _s = (v, n = 200) => String(v == null ? '' : v).trim().slice(0, n);
const _digits = v => _s(v, 80).replace(/\D/g, '');
const _name = v => _s(v, 80).toLowerCase().replace(/[\s\-_.()·,\/\\'"`~!@#$%^&*+=:;<>?|\[\]{}]/g, '');
/** 두 읽기가 같은 방향을 말할 때 시계 방향으로 돌려 세울 각도(top_right = 영수증 위쪽이 사진 오른쪽). 옛 값 rotated_90 은 방향을 몰라 돌리지 않는다. */
const FIX_DEG = Object.freeze({ top_right: 270, top_left: 90, upside_down: 180 });
const ORIENTATIONS = ['upright', 'top_right', 'top_left', 'upside_down', 'rotated_90'];
const PROBLEMS = ['low_resolution', 'too_small_in_frame', 'rotated', 'blurry', 'cropped', 'faint', 'busy_background'];

/** ★ 읽기 성공으로 칠 수 있는 응답 모양인가 — 판정에 쓰는 필수 칸(영수증인가 · 글자 방향 · 읽을 수 있나)이 제대로 있어야 한다.
 *  {} · 오류 모양({error}) · 칸 일부 없음 · 모르는 방향 값은 읽기 실패로 친다(→ 확인 못 함). normalizeRead 는 빠진 칸을 기본값으로 메우므로 이걸 먼저 거친다. */
function isCompleteRead(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return false;
  if (typeof p.isReceipt !== 'boolean' || typeof p.ocrUsable !== 'boolean') return false;
  return ORIENTATIONS.includes(_s(p.orientation, 20).toLowerCase());
}
function normalizeRead(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const ori = _s(p.orientation, 20).toLowerCase();
  return {
    isReceipt: p.isReceipt === false ? false : true,   // 없으면 영수증으로 본다(모르는 것을 거절 근거로 쓰지 않는다)
    orientation: ORIENTATIONS.includes(ori) ? ori : 'unknown',
    storeName: _s(p.storeName, 120), phoneOrBizNo: _s(p.phoneOrBizNo, 80), dateTime: _s(p.dateTime, 80),
    approvalNo: _s(p.approvalNo, 80), amount: _s(p.amount, 40),
    readableCount: Math.max(0, Math.min(7, parseInt(p.readableCount, 10) || 0)),
    ocrUsable: p.ocrUsable === true ? true : (p.ocrUsable === false ? false : null),
    problems: (Array.isArray(p.problems) ? p.problems : []).map(x => _s(x, 40)).filter(x => PROBLEMS.includes(x)),
  };
}

/* ── 두 번 읽은 핵심 값이 서로 다른가 ─────────────────────────────────── */
function _lev(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (!m || !n) return Math.max(m, n);
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}
/** 두 글자가 「같은 값을 읽었다」고 볼 수 있나 — 한쪽이 비면 비교하지 않는다(= 충돌 아님). */
function _digitsConflict(a, b, min) {
  const x = _digits(a), y = _digits(b);
  if (x.length < min || y.length < min) return false;
  return !(x === y || x.includes(y) || y.includes(x));
}
function _dateConflict(a, b) {
  const norm = d => (d.length >= 8 && d.startsWith('20') ? d.slice(2) : d).slice(0, 6);   // 2026-12-03 · 26/12/03 → 261203 (연도 두 자리·네 자리 표기 차이는 같은 값)
  const x = _digits(a), y = _digits(b);
  if (x.length < 6 || y.length < 6) return false;
  return norm(x) !== norm(y);   // 시각 표기 차이는 보지 않고 날짜(연월일)만 본다
}
function _nameConflict(a, b) {
  const x = _name(a), y = _name(b);
  if (x.length < 2 || y.length < 2) return false;
  if (x === y || x.includes(y) || y.includes(x)) return false;
  return _lev(x, y) > 1;
}
/** 서로 다르게 읽은 핵심 칸 이름들(상호·전화/사업자·일시·승인번호·금액). 한쪽이 빈 칸은 세지 않는다. */
function conflictingFields(a, b) {
  const out = [];
  if (_nameConflict(a.storeName, b.storeName)) out.push('storeName');
  if (_digitsConflict(a.phoneOrBizNo, b.phoneOrBizNo, 7)) out.push('phoneOrBizNo');
  if (_dateConflict(a.dateTime, b.dateTime)) out.push('dateTime');
  if (_digitsConflict(a.approvalNo, b.approvalNo, 4)) out.push('approvalNo');
  if (_digitsConflict(a.amount, b.amount, 3)) out.push('amount');
  return out;
}

/**
 * ★ 판정 표(순수 함수 — 가짜 AI 응답으로 시험한다). reads = 한 번씩 읽은 정규화 결과 둘(실패한 읽기는 null).
 * 읽기가 둘 다 성공하지 않으면 「확인 못 함」. 거절은 **두 읽기가 같은 말을 할 때만**.
 * @returns {{ status:'ok'|'rejected'|'unchecked', reason?:string, detail?:object }}
 */
function judgeReads(reads) {
  const r = (Array.isArray(reads) ? reads : []).filter(Boolean);
  if (r.length < 2) return { status: 'unchecked', reason: 'ai_incomplete' };
  const [a, b] = r;
  // ① 글자 방향 — 두 번 모두 눕거나 거꾸로(사진 가로세로가 아니라 글자 방향)
  if (a.orientation !== 'upright' && a.orientation !== 'unknown' && b.orientation !== 'upright' && b.orientation !== 'unknown') {
    const fix = (a.orientation === b.orientation && FIX_DEG[a.orientation]) || undefined;   // 같은 방향을 말할 때만 돌릴 각도가 생긴다
    return { status: 'rejected', reason: (a.orientation === 'upside_down' && b.orientation === 'upside_down') ? 'upside_down' : 'rotated', fix, detail: { orientation: [a.orientation, b.orientation] } };
  }
  const tooSmallFlag = x => x.problems.includes('too_small_in_frame') || x.problems.includes('low_resolution');
  // ② 영수증이 아니다 — 두 번 모두
  if (a.isReceipt === false && b.isReceipt === false) return { status: 'rejected', reason: 'unreadable', detail: { notReceipt: true } };
  // ③ 두 번 모두 「네이버가 못 읽는다」
  if (a.ocrUsable === false && b.ocrUsable === false) {
    return { status: 'rejected', reason: (tooSmallFlag(a) && tooSmallFlag(b)) ? 'too_small' : 'unreadable', detail: { readable: [a.readableCount, b.readableCount], problems: [a.problems, b.problems] } };
  }
  // ③-2 두 번 모두 「영수증이 사진에 작게 찍혔다」고 하고 한쪽이 못 읽는다고 함(합성 평가: 큰 배경 속 작은 영수증은 값은 맞게 읽혀도 읽기마다 판정이 갈렸다)
  if (a.problems.includes('too_small_in_frame') && b.problems.includes('too_small_in_frame') && (a.ocrUsable === false || b.ocrUsable === false)) {
    return { status: 'rejected', reason: 'too_small', detail: { smallInFrame: true } };
  }
  // ④ 두 번 읽은 핵심 값이 둘 이상 서로 다름 = 안 보이는 글자를 지어냈다
  const diff = conflictingFields(a, b);
  if (diff.length >= 2) return { status: 'rejected', reason: 'unreadable', detail: { conflict: diff } };
  return { status: 'ok', detail: { conflict: diff } };
}

/* ── 스위치 ───────────────────────────────────────────────────────────── */
let _swCache = null;   // { at, on }
function parseSwitch(raw) {
  let v; try { v = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (_) { return true; }   // 깨진 값 = 기본(켜짐)
  if (!v || typeof v !== 'object' || Array.isArray(v)) return true;
  return String(v.mode || '').trim().toLowerCase() !== 'off';
}
/** @returns {Promise<{on:boolean, failed?:boolean}>} failed = 읽기 실패(호출부가 검수를 건너뛰고 「확인 못 함」으로 통과) */
async function readSwitch(db, { now = Date.now(), env = process.env } = {}) {
  if (String(env.RECEIPT_OCR_GATE_OFF || '').trim() === '1') return { on: false, hardOff: true };
  if (_swCache && now - _swCache.at < SWITCH_CACHE_MS) return { on: _swCache.on };
  try {
    const { rows } = await (db || require('../db/pool')).query('SELECT value FROM app_settings WHERE key = $1 LIMIT 1', [SETTING_KEY]);
    const on = rows.length ? parseSwitch(rows[0].value) : true;   // 값 없음 = 켜짐
    _swCache = { at: now, on };
    return { on };
  } catch (_) { return { on: true, failed: true }; }   // 읽기 실패 = 캐시하지 않는다
}

/* ── 같은 사진 다시 올리면 다시 묻지 않는다(해시 · 10분 · 확정 판정만) ───────────── */
const _verdictCache = new Map();   // sha256 → { at, verdict }
const VERDICT_TTL_MS = 10 * 60 * 1000;
const VERDICT_MAX = 300;
function _cacheGet(h, now) { const e = _verdictCache.get(h); if (!e) return null; if (now - e.at > VERDICT_TTL_MS) { _verdictCache.delete(h); return null; } return e.verdict; }
function _cachePut(h, verdict, now) {
  if (_verdictCache.size >= VERDICT_MAX) _verdictCache.delete(_verdictCache.keys().next().value);
  _verdictCache.set(h, { at: now, verdict });
}

/* ── AI 동시 호출 상한(여러 직원이 한꺼번에 올려도 열쇠 한도를 넘지 않게) ────────── */
let _active = 0;
const _waiters = [];
function _acquire() {
  if (_active < MAX_CONCURRENT_READS) { _active++; return Promise.resolve(); }
  return new Promise(res => _waiters.push(res));
}
function _release() {
  const next = _waiters.shift();
  if (next) next(); else _active = Math.max(0, _active - 1);
}
/** ctx.cancelled = 이 올리기의 판정이 끝났다(시한 초과 등) → 줄 서 있던 읽기는 시작하지 않는다(Gemini 호출 낭비 · 새 올리기가 만료된 줄 뒤에서 기다리는 것을 막는다). 이미 시작한 읽기는 끝까지 둔다. */
async function _limited(fn, ctx) { await _acquire(); try { if (ctx && ctx.cancelled) throw new Error('screen finished'); return await fn(); } finally { _release(); } }

/* ── 사진 준비(방향 적용 · 크기 · 줄이기) ───────────────────────────── */
let _sharp; let _sharpTried = false;
function _getSharp() {
  if (_sharpTried) return _sharp;
  _sharpTried = true;
  try { _sharp = require('sharp'); } catch (_) { _sharp = null; }
  return _sharp;
}
/**
 * @returns {Promise<{ width:number, height:number, base64:string, mime:string }|null>} 못 열면 null(= 크기 규칙·방향 보정 없이 원본으로 AI 에게)
 * ★ EXIF 방향을 적용한 뒤 보낸다 — 폰이 눕혀 찍고 방향 표시만 단 사진은 사람 눈에는 바로 서 있다(그걸 눕힘으로 오판하지 않는다).
 */
async function prepareImage(buf, mime) {
  const sharp = _getSharp();
  if (!sharp || !/^image\/(?:jpe?g|png|webp)$/i.test(mime || '')) return null;
  try {
    const base = sharp(buf, { failOn: 'none' }).rotate();
    const meta = await sharp(buf, { failOn: 'none' }).metadata();
    const swap = Number(meta.orientation) >= 5;
    const width = swap ? meta.height : meta.width, height = swap ? meta.width : meta.height;
    if (!width || !height) return null;
    const out = await base.resize({ width: SEND_MAX_SIDE, height: SEND_MAX_SIDE, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer();
    return { width, height, base64: out.toString('base64'), mime: 'image/jpeg' };
  } catch (_) { return null; }
}

function _setSharpForTest(v) { if (v === undefined) { _sharp = undefined; _sharpTried = false; } else { _sharp = v; _sharpTried = true; } }

/**
 * ★ 영수증을 돌려 세운다(시계 방향 deg = 90|180|270). EXIF 방향을 먼저 반영하고(.rotate()) 그 위에 deg 만큼 더 돌린다 — 결과 화소에 EXIF 방향 표시는 남지 않는다(이중 회전 없음).
 * 같은 형식으로 다시 쓴다(jpeg q92 · png · webp). sharp 없음 · 돌릴 수 없는 형식(HEIC·gif) · 오류 = null(호출부가 돌리지 않은 종전 거절).
 * @returns {Promise<{ buffer:Buffer, mime:string }|null>}
 */
async function rotateUpright(buf, mime, deg) {
  const sharp = _getSharp();
  const m = /^image\/(jpe?g|png|webp)$/i.exec(String(mime || ''));
  if (!sharp || !m || ![90, 180, 270].includes(deg)) return null;
  try {
    const fmt = m[1].toLowerCase().replace('jpg', 'jpeg');
    let im = sharp(buf, { failOn: 'none' }).rotate().rotate(deg);
    im = fmt === 'jpeg' ? im.jpeg({ quality: 92 }) : (fmt === 'png' ? im.png() : im.webp({ quality: 92 }));
    const out = await im.toBuffer();
    return out && out.length ? { buffer: out, mime: 'image/' + fmt } : null;
  } catch (_) { return null; }
}

/**
 * 사진 한 장 검수. 호출부(입구)는 status 만 보면 된다.
 * @param {string} raw  data:URL 또는 base64
 * @param {string} mime 올라온 형식
 * @param {{ db?:object, now?:number, env?:object, read?:Function }} [opts]  read = 시험용 가짜 AI(base64, mime) → 원 응답 객체
 * @returns {Promise<{ run:boolean, status?:string, reason?:string, message?:string }>} run=false → 스위치 꺼짐(종전 동작 · 응답에 아무것도 더하지 않는다)
 */
async function screen(raw, mime, opts = {}) {
  const now = opts.now || Date.now();
  const sw = await readSwitch(opts.db, { now, env: opts.env || process.env });
  if (!sw.on) return { run: false };
  if (sw.failed) return { run: true, status: 'unchecked', reason: 'switch_unreadable', message: UNCHECKED_MESSAGE };
  const clean = String(raw || '').replace(/^data:[^;,]+;base64,/i, '').replace(/\s+/g, '');
  let buf;
  try { buf = Buffer.from(clean, 'base64'); } catch (_) { buf = null; }
  if (!buf || !buf.length) return { run: true, status: 'unchecked', reason: 'undecodable', message: UNCHECKED_MESSAGE };
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  const hit = _cacheGet(hash, now);
  if (hit) {
    if (hit.status === 'ok' && hit.rotated) {   // 세워서 통과했던 사진 — AI 는 다시 부르지 않고 같은 각도로 다시 세운다
      const again = await rotateUpright(buf, mime, hit.rotated);
      if (!again) return { run: true, status: 'rejected', reason: hit.legacyReason, message: MESSAGES[hit.legacyReason], cached: true };
      return { run: true, status: 'ok', rotated: hit.rotated, image: { base64: again.buffer.toString('base64'), mime: again.mime }, cached: true };
    }
    return { run: true, ...hit, cached: true };
  }

  const finish = (v) => {
    if (v.status !== 'unchecked') _cachePut(hash, v, Date.now());   // 확정 판정만 기억(장애를 기억하면 장애가 길어진다)
    return { run: true, ...v };
  };
  const unchecked = reason => ({ run: true, status: 'unchecked', reason, message: UNCHECKED_MESSAGE });
  const reject = reason => ({ status: 'rejected', reason, message: MESSAGES[reason] });

  const prep = await prepareImage(buf, mime);
  if (prep && Math.min(prep.width, prep.height) < MIN_SHORT_SIDE) return finish(reject('too_small'));
  if (!AI_MIME.test(String(mime || ''))) return unchecked('unsupported_format');
  const sendB64 = prep ? prep.base64 : clean;
  const sendMime = prep ? prep.mime : mime;

  const read = opts.read || ((b, m, o) => require('./gemini.service').readReceiptPhoto(b, m, o));
  const t0 = Date.now(), deadlineMs = opts.deadlineMs || DEADLINE_MS;
  const callMs = () => Math.max(1000, Math.min(CALL_TIMEOUT_MS, deadlineMs - (Date.now() - t0)));   // 호출 한 번 8초 · 전체 시한 안에서 남은 만큼
  const ctx = { cancelled: false };   // 판정이 끝나면 줄 선 읽기를 시작하지 않는다
  const twoReads = (b, m) => { const one = () => _limited(() => read(b, m, { timeoutMs: callMs(), maxAttempts: 2 }), ctx).then(p => (isCompleteRead(p) ? normalizeRead(p) : null), () => null); return Promise.all([one(), one()]); };
  let timer;
  const deadline = new Promise(res => { timer = setTimeout(() => res('timeout'), deadlineMs); });
  try {
    const got = await Promise.race([twoReads(sendB64, sendMime), deadline]);
    if (got === 'timeout') return unchecked('timeout');
    const v = judgeReads(got);
    if (v.status === 'rejected') {
      logger.info(`[receiptOcr] 거절 reason=${v.reason} ${prep ? prep.width + 'x' + prep.height : 'size?'} ${hash.slice(0, 8)}`);
      const legacy = { ...reject(v.reason), detail: v.detail };
      if (!v.fix) return finish(legacy);
      /* ★ 자동 세우기 — 두 읽기가 같은 방향을 말했다. 돌릴 수 없거나(sharp 없음·오류·HEIC) 다시 읽기가 못 끝나면 **돌리지 않은 종전 거절**(잘못 통과시키지 않는다 · 일시 장애라 기억하지는 않는다). */
      const rot = prep ? await rotateUpright(buf, mime, v.fix) : null;
      if (!rot) return finish(legacy);
      const prep2 = await prepareImage(rot.buffer, rot.mime);
      const got2 = await Promise.race([twoReads(prep2 ? prep2.base64 : rot.buffer.toString('base64'), prep2 ? prep2.mime : rot.mime), deadline]);
      const v2 = got2 === 'timeout' ? null : judgeReads(got2);
      if (!v2 || v2.status === 'unchecked') { logger.warn(`[receiptOcr] 세운 뒤 다시 읽기 못 끝남 → 종전 거절 ${hash.slice(0, 8)}`); return { run: true, ...legacy }; }
      if (v2.status === 'ok') {
        const [x, y] = got2;
        const solid = x.ocrUsable !== false && y.ocrUsable !== false && x.readableCount >= ROTATE_MIN_READABLE && y.readableCount >= ROTATE_MIN_READABLE && conflictingFields(x, y).length === 0;
        if (!solid) { logger.info(`[receiptOcr] 세웠지만 읽기가 흔들려 거절 readable=${x.readableCount}/${y.readableCount} ${hash.slice(0, 8)}`); return finish({ ...reject('unreadable'), detail: { triedRotate: v.fix, shaky: true } }); }
        logger.info(`[receiptOcr] 세움 rotated=${v.fix} ${prep.width}x${prep.height} ${hash.slice(0, 8)}`);
        _cachePut(hash, { status: 'ok', rotated: v.fix, legacyReason: v.reason }, Date.now());
        return { run: true, status: 'ok', rotated: v.fix, image: { base64: rot.buffer.toString('base64'), mime: rot.mime } };
      }
      // 세운 뒤에도 거절 — 이미 세웠으니 「세워서 다시」 문장은 쓰지 않는다(눕다/거꾸로 → 글자를 읽을 수 없어요)
      const reason2 = (v2.reason === 'rotated' || v2.reason === 'upside_down') ? 'unreadable' : v2.reason;
      logger.info(`[receiptOcr] 세운 뒤에도 거절 reason=${reason2} ${hash.slice(0, 8)}`);
      return finish({ ...reject(reason2), detail: { ...(v2.detail || {}), triedRotate: v.fix } });
    }
    if (v.status === 'ok') return finish({ status: 'ok' });
    return unchecked(v.reason || 'ai_incomplete');
  } catch (e) {
    logger.warn(`[receiptOcr] 검수 못 함(통과) ${String(e && e.name || 'Error').slice(0, 40)}`);
    return unchecked('error');
  } finally { ctx.cancelled = true; clearTimeout(timer); }
}

function _resetForTest() { _swCache = null; _verdictCache.clear(); _active = 0; _waiters.length = 0; }

module.exports = {
  screen, judgeReads, normalizeRead, isCompleteRead, conflictingFields, readSwitch, parseSwitch, prepareImage, rotateUpright, FIX_DEG, _setSharpForTest,
  MESSAGES, UNCHECKED_MESSAGE, MIN_SHORT_SIDE, ROTATE_MIN_READABLE, SETTING_KEY, DEADLINE_MS, _resetForTest,
};
