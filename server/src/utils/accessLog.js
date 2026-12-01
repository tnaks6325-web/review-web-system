'use strict';
/**
 * 서버 접속 기록(morgan combined) — 주소 칸의 이름·번호·열쇠 값을 ***로 가린다 (결정 449 M5).
 *
 * 로그인(`GET /api/reviewer/verify?phone8=…&name=…`)·공고 상세(`work-detail?phone8=…&holdToken=…`) 등은
 * 값이 주소 쿼리에 실려 와서, 날것 `combined` 형식은 이름·번호 뒤 8자리(= 무비밀번호 로그인 열쇠)·참여 열쇠를 한 줄에 그대로 남겼다.
 * 줄 모양은 morgan 의 `combined` 와 같고 `:url` 한 칸만 `:safe-url` 로 바꾼다.
 * ★ 완화 금지 — 날것 `morgan('combined')` 로 되돌리지 않는다. 가릴 칸을 늘릴 때는 아래 SENSITIVE_KEYS 에만 더한다.
 */
const morgan = require('morgan');

const SENSITIVE_KEYS = new Set(['phone8', 'phone', 'name', 'holdtoken']);

function _keyOf(pair) {
  const raw = pair.split('=')[0];
  try { return decodeURIComponent(raw.replace(/\+/g, ' ')).toLowerCase(); } catch (_) { return raw.toLowerCase(); }
}

/** `/path?a=1&phone8=12345678` → `/path?a=1&phone8=***` (쿼리가 없거나 가릴 칸이 없으면 그대로). */
function redactAccessLogUrl(url) {
  if (url === undefined || url === null || url === '') return '-';
  const s = String(url);
  const q = s.indexOf('?');
  if (q < 0) return s;
  const head = s.slice(0, q + 1);
  const out = s.slice(q + 1).split('&').map((pair) => {
    const eq = pair.indexOf('=');
    if (eq < 0 || !SENSITIVE_KEYS.has(_keyOf(pair))) return pair;
    return pair.slice(0, eq + 1) + '***';
  });
  return head + out.join('&');
}

morgan.token('safe-url', (req) => redactAccessLogUrl(req.originalUrl || req.url));

// morgan.combined 와 같은 줄 — `:url` 만 `:safe-url`.
const FORMAT = ':remote-addr - :remote-user [:date[clf]] ":method :safe-url HTTP/:http-version" :status :res[content-length] ":referrer" ":user-agent"';

function createAccessLogger(stream) {
  return morgan(FORMAT, stream ? { stream } : {});
}

module.exports = { createAccessLogger, redactAccessLogUrl, SENSITIVE_KEYS, FORMAT };
