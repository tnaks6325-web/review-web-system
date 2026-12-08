'use strict';
/* 결정 446 — 첫 로그인 입력·오류 다듬기 (첫 로그인 점검 2026-11-25 M1·M2·M4·L2·L7 · 묶음 A)
 *
 *   M1 전화번호 「뒤 8자리」 칸이 maxlength=8 이라 `01012345678` 을 치면 `01012345` 로 잘려 엉뚱한 번호로 로그인했다.
 *      → 칸 길이를 13 으로 풀고, 숫자만 남긴 뒤 「01 로 시작하는 11자리」면 뒤 8자리. 세 화면이 api.js 의 한 함수를 쓴다.
 *   M2 홈·공고창의 로그인 실패 안내가 3초 토스트뿐 → 입력칸 아래 남는 문장(제출 화면 _showLoginErr 방식) · 다시 칠 때 지움.
 *   M4 서버 verify 500 이 「로그인 처리 중 오류: Connection terminated…」 영어를 그대로 보냈다 → 한국어 고정 문구(원문은 기록에만).
 *      홈은 5xx 를 _rhErrMsg 로 쉬운 말로.
 *   L2 공고창 Enter = 확인 · 확인 중 「확인 중…」+ 잠금 · 홈/제출 화면 로그인은 이미 확인 중이면 두 번째 Enter 를 무시.
 *   L7 로그인 칸 <label for> 연결 · 공고창 전화 칸 type=tel. (확대 허용은 결정 441 이 이미 — 되돌아가지 않았는지만 확인)
 *
 * 세 화면의 **실제 함수 본문**·HTML 의 **실제 인라인 핸들러 문자열**을 vm 에서 돌린다. 옛 코드는 행동으로 실패한다.
 * 실행: cd server && node --test tests/loginInputErrors.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
const rd = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const INDEX = rd('frontend/index.html');
const CAMP = rd('frontend/campaign.html');
const SEARCH = rd('frontend/search.html');
const SA = rd('frontend/js/search-app.js');
const API = rd('frontend/api.js');
const ROUTES = rd('server/src/routes/reviewer.routes.js');

function braceEnd(src, k) {
  let depth = 0;
  for (; k < src.length; k++) {
    const c = src[k];
    if (c === "'" || c === '"' || c === '`') { const q = c; for (k++; k < src.length && src[k] !== q; k++) if (src[k] === '\\') k++; continue; }
    if (c === '/' && src[k + 1] === '/') { k = src.indexOf('\n', k); continue; }
    if (c === '/' && src[k + 1] === '*') { k = src.indexOf('*/', k) + 1; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (!depth) return k; }
  }
  throw new Error('중괄호 불균형');
}
/** 함수 본문 그대로(없으면 '' — 옛 코드는 아래 행동 검사에서 실패한다). */
function fn(src, name) {
  let i = src.indexOf('\nfunction ' + name + '(');
  if (i < 0) i = src.indexOf('\nasync function ' + name + '(');
  if (i < 0) return '';
  i += 1;
  return src.slice(i, braceEnd(src, src.indexOf('{', src.indexOf(')', i))) + 1) + '\n';
}
const settle = async (n = 12) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
const el = (id) => {
  const e = { id, value: '', textContent: '', innerHTML: '', disabled: false, style: { display: '' }, focused: 0,
    classList: { add() {}, remove() {}, contains: () => false }, focus() { e.focused++; }, select() {}, closest() { return null; },
    addEventListener() {}, removeEventListener() {} };
  return e;
};
/** HTML 의 <input id="X" …> 한 개의 태그 문자열 */
const tag = (html, id) => { const m = new RegExp('<input\\b[^>]*\\bid="' + id + '"[^>]*>').exec(html); return m ? m[0] : ''; };
const attr = (t, name) => { const m = new RegExp('\\s' + name + '="([^"]*)"').exec(t); return m ? m[1] : null; };
/** 인라인 핸들러 문자열을 진짜로 실행 */
function runHandler(sb, code, thisEl, ev = {}) {
  return vm.runInContext('(function(event){' + code + '\n})', sb).call(thisEl, ev);
}

const SERVER_MSG = '서버에 일시적인 문제가 있어요. 잠시 후 다시 시도해 주세요.';
const NOT_REG = '가입되지 않은 정보입니다. 이름과 전화번호를 확인하시거나, 먼저 리뷰어 등록을 해 주세요.';
const WRONG_NAME = "이 번호는 '김예시' 이름으로 가입돼 있어요. 이름을 '김예시' 그대로 넣고 로그인해 주세요.";

/* ═════════════ M1 — 한 함수(api.js) ═════════════ */
function normalizer() {
  const sb = { String };
  vm.createContext(sb);
  vm.runInContext(['normalizeReviewerPhone8', 'reviewerPhoneInput'].map((n) => fn(API, n)).join('\n'), sb);
  return sb;
}

test('M1-1 normalizeReviewerPhone8 — 숫자만 · 01 로 시작하는 11자리면 뒤 8자리 · 그 밖은 자르지 않는다', () => {
  const sb = normalizer();
  assert.strictEqual(typeof sb.normalizeReviewerPhone8, 'function', '★ api.js 에 한 벌');
  const n = (v) => sb.normalizeReviewerPhone8(v);
  assert.strictEqual(n('01012345678'), '12345678', '타자로 친 010 번호');
  assert.strictEqual(n('010-1234-5678'), '12345678', '문자에서 복사해 붙인 번호');
  assert.strictEqual(n(' 010 1234 5678 '), '12345678');
  assert.strictEqual(n('12345678'), '12345678', '뒤 8자리만 친 경우 그대로');
  assert.strictEqual(n('1234-5678'), '12345678');
  assert.strictEqual(n('01012345'), '01012345', '8자리면 앞이 01 이어도 그대로(뒤 8자리가 01012345 일 수 있다)');
  assert.strictEqual(n('0101234'), '0101234', '7자리는 건드리지 않는다(서버가 「8자리」 안내)');
  assert.strictEqual(n('11012345678'), '11012345678', '01 로 시작하지 않는 11자리는 자르지 않는다(잘못 자르지 않음)');
  assert.strictEqual(n('821012345678'), '821012345678', '12자리는 자르지 않는다');
  assert.strictEqual(n('abc'), '');
  assert.strictEqual(n(null), '');
  assert.strictEqual(n(undefined), '');
});

test('M1-2 reviewerPhoneInput(칸) — 칸 값을 정규화해 다시 쓴다(바뀔 때만 — 커서가 튀지 않게)', () => {
  const sb = normalizer();
  assert.strictEqual(typeof sb.reviewerPhoneInput, 'function');
  let writes = 0; let v = '010-1234-5678';
  const input = { get value() { return v; }, set value(x) { writes++; v = x; } };
  sb.reviewerPhoneInput(input);
  assert.strictEqual(v, '12345678'); assert.strictEqual(writes, 1);
  sb.reviewerPhoneInput(input);
  assert.strictEqual(writes, 1, '이미 정규화된 값이면 다시 쓰지 않는다');
});

test('M1-3 세 화면 전화번호 칸 — maxlength=8 이 없고(13) 인라인 핸들러가 api.js 한 함수를 부른다', () => {
  for (const [name, html, id] of [['홈', INDEX, 'loginPhone'], ['제출 화면', SEARCH, 'loginPhoneInput'], ['공고창', CAMP, 'liPhone']]) {
    const t = tag(html, id);
    assert.ok(t, name + ' 칸');
    assert.notStrictEqual(attr(t, 'maxlength'), '8', name + ' — ★ 8자리에서 잘리면 안 된다');
    assert.strictEqual(attr(t, 'maxlength'), '13', name + ' — 붙여넣기 「010-1234-5678」(13자)까지');
    assert.match(attr(t, 'oninput') || '', /reviewerPhoneInput\(this\)/, name + ' — 한 함수');
    assert.doesNotMatch(attr(t, 'oninput') || '', /replace\(\/\[\^0-9\]/, name + ' — 화면마다 따로 쓰던 숫자 필터 없음');
    assert.strictEqual(attr(t, 'inputmode'), 'numeric', name);
    assert.strictEqual(attr(t, 'type'), 'tel', name + ' — 「전화번호」 칸으로 알려진다');
  }
});

test('M1-4 칸에 타자 01012345678 → 칸이 8자리로 정리 · 서버로 간 phone8 = 12345678 (홈·공고창·제출 화면)', async () => {
  // 홈
  const h = homeWorld({ res: { ok: true, status: 200, json: async () => ({ ok: true, name: '김예시', phone: '01012345678', reviewerToken: 't' }) } });
  h.els.loginName.value = '김예시';
  h.els.loginPhone.value = '01012345678';
  runHandler(h.sb, attr(tag(INDEX, 'loginPhone'), 'oninput'), h.els.loginPhone);
  assert.strictEqual(h.els.loginPhone.value, '12345678', '홈 칸 값');
  await h.sb.doLogin(); await settle();
  assert.match(h.log.urls[0], /[?&]phone8=12345678(&|$)/, '★ 홈이 보낸 phone8');

  // 붙여넣기(칸에 이미 들어온 값 그대로 doLogin) — oninput 을 못 탄 경로도 안전
  const h2 = homeWorld({ res: { ok: true, status: 200, json: async () => ({ ok: false, error: NOT_REG }) } });
  h2.els.loginName.value = '김예시'; h2.els.loginPhone.value = '010-1234-5678';
  await h2.sb.doLogin(); await settle();
  assert.match(h2.log.urls[0], /[?&]phone8=12345678(&|$)/, '붙여넣은 값도 doLogin 이 한 번 더 정리');

  // 공고창
  const c = campWorld({ ok: true, status: 200, j: { ok: false, error: NOT_REG } });
  c.els.liName.value = '김예시'; c.els.liPhone.value = '01012345678';
  runHandler(c.sb, attr(tag(CAMP, 'liPhone'), 'oninput'), c.els.liPhone);
  assert.strictEqual(c.els.liPhone.value, '12345678', '공고창 칸 값');
  await c.sb.doVerify(); await settle();
  assert.match(c.log.urls[0], /[?&]phone8=12345678(&|$)/, '★ 공고창이 보낸 phone8');

  // 제출 화면
  const s = searchWorld({ gas: async () => ({ ok: false, error: NOT_REG }) });
  s.els.loginNameInput.value = '김예시'; s.els.loginPhoneInput.value = '01012345678';
  runHandler(s.sb, attr(tag(SEARCH, 'loginPhoneInput'), 'oninput'), s.els.loginPhoneInput);
  assert.strictEqual(s.els.loginPhoneInput.value, '12345678', '제출 화면 칸 값');
  await s.sb._doLoginDirect(); await settle();
  assert.strictEqual(s.log.gets[0] && s.log.gets[0].phone8, '12345678', '★ 제출 화면이 보낸 phone8');
});

test('M1-5 공고창에 「010」 표시(홈과 같은 접두) · 칸 이름이 「뒤 8자리」', () => {
  const sheet = CAMP.slice(CAMP.indexOf('id="loginSheet"'), CAMP.indexOf('id="toast"'));
  assert.match(sheet, /class="li-phone-pre"[^>]*>\s*010\s*</, '★ 010 접두 표시');
  assert.match(sheet, /id="liPhone"/);
  assert.match(sheet, /뒤 8자리/);
});

/* ═════════════ 홈 하네스 ═════════════ */
function homeWorld({ res, fetchImpl } = {}) {
  const els = { loginName: el('loginName'), loginPhone: el('loginPhone'), loginMsg: el('loginMsg') };
  els.loginMsg.style.display = 'none';
  const btn = Object.assign(el('btn'), { innerHTML: '로그인' });
  const log = { urls: [], toasts: [], shown: [], highlight: [], store: {} };
  const sb = {
    console, URLSearchParams, JSON, Promise, String, Number, Date, setTimeout, clearTimeout, encodeURIComponent, AbortController,
    document: { getElementById: (id) => els[id] || null, querySelector: (s) => (s === '.login-btn' ? btn : null) },
    localStorage: { setItem: (k, v) => { log.store[k] = v; }, getItem: () => null, removeItem() {} },
    API_BASE_URL: 'http://api.test', USER_KEY: 'iad_reviewer_user',
    showToast: (m) => log.toasts.push(m), showHome: (u) => log.shown.push(u),
    _applyEntryHashTab: () => { log.hashTab = (log.hashTab || 0) + 1; },   // 결정 477 — 로그인 직후 #cs 등 링크 탭 열기(이 하네스 밖 함수)
    fetch: async (url) => { log.urls.push(url); if (fetchImpl) return fetchImpl(url); return res; },
  };
  vm.createContext(sb);
  vm.runInContext(fn(API, 'apiFriendlyErrorMessage') + fn(API, 'normalizeReviewerPhone8') + fn(API, 'reviewerPhoneInput') + ['_rhErrMsg', '_loginMsg', 'doLogin', '_highlightLoginField'].map((n) => fn(INDEX, n)).join('\n'), sb);
  return { sb, els, btn, log };
}

/* ═════════════ M2 — 실패 안내는 칸 아래 남는 문장 ═════════════ */
test('M2-1 홈 — 실패(서버 거절)는 칸 아래 문장으로 남고 토스트로 뜨지 않는다 · 틀린 칸 강조는 종전 그대로', async () => {
  const h = homeWorld({ res: { ok: true, status: 200, json: async () => ({ ok: false, error: WRONG_NAME, field: 'name' }) } });
  h.els.loginName.value = '홍길동'; h.els.loginPhone.value = '12345678';
  await h.sb.doLogin(); await settle();
  assert.strictEqual(h.els.loginMsg.textContent, WRONG_NAME, '★ 서버 문구 그대로(가입된 이름 안내 — 결정 226)');
  assert.notStrictEqual(h.els.loginMsg.style.display, 'none', '보인다');
  assert.deepStrictEqual(h.log.toasts, [], '★ 3초 뒤 사라지는 토스트가 아니다');
  assert.strictEqual(h.log.shown.length, 0);
  assert.strictEqual(h.btn.disabled, false); assert.match(h.btn.innerHTML, /로그인/);
});

test('M2-2 홈 — 이름 없음·번호 자리수 모자람 검사도 같은 자리(문장)로 · 다시 시도하면 지난 안내는 지운다', async () => {
  const h = homeWorld({ res: { ok: true, status: 200, json: async () => ({ ok: true, name: '김예시', reviewerToken: 't' }) } });
  h.els.loginPhone.value = '12345678';
  await h.sb.doLogin();
  assert.match(h.els.loginMsg.textContent, /이름을 입력/); assert.strictEqual(h.log.urls.length, 0);
  h.els.loginName.value = '김예시'; h.els.loginPhone.value = '1234';
  await h.sb.doLogin();
  assert.match(h.els.loginMsg.textContent, /전화번호 뒤 8자리/); assert.strictEqual(h.log.urls.length, 0);
  assert.deepStrictEqual(h.log.toasts, [], '검사 안내도 토스트가 아니다');
  h.els.loginPhone.value = '12345678';
  await h.sb.doLogin(); await settle();
  assert.strictEqual(h.log.shown.length, 1, '성공은 종전 그대로 홈으로');
  assert.strictEqual(h.log.hashTab, 1, '결정 477 — 성공 직후 링크(해시) 탭 열기를 한 번 부른다');
  assert.strictEqual(h.els.loginMsg.style.display, 'none', '성공하면 안내는 없다');
});

test('M2-3 홈 — 이름 칸·번호 칸을 다시 치면 안내가 지워진다(실제 인라인 핸들러)', async () => {
  const h = homeWorld({ res: { ok: true, status: 200, json: async () => ({ ok: false, error: NOT_REG }) } });
  h.els.loginName.value = '홍길동'; h.els.loginPhone.value = '12345678';
  await h.sb.doLogin(); await settle();
  assert.strictEqual(h.els.loginMsg.textContent, NOT_REG);
  for (const id of ['loginPhone', 'loginName']) {
    h.els.loginMsg.textContent = NOT_REG; h.els.loginMsg.style.display = '';
    const code = attr(tag(INDEX, id), 'oninput');
    assert.ok(code, id + ' oninput');
    runHandler(h.sb, code, h.els[id]);
    assert.strictEqual(h.els.loginMsg.style.display, 'none', id + ' 를 다시 치면 안내를 지운다');
  }
  assert.match(INDEX, /id="loginMsg"[^>]*role="alert"/, '안내 자리(스크린리더에 읽힘)');
});

function campWorld(fetchResult, { slow = false } = {}) {
  const els = { liName: el('liName'), liPhone: el('liPhone'), loginSheet: el('loginSheet'), liSubmit: Object.assign(el('liSubmit'), { textContent: '확인하고 계속하기' }), liMsg: el('liMsg') };
  els.liMsg.style.display = 'none';
  const log = { toasts: [], urls: [], saved: [], left: [], states: [] };
  let release; const gate = new Promise((r) => { release = r; });
  const sb = {
    console, URLSearchParams, JSON, Promise, String, Number, setTimeout, clearTimeout, encodeURIComponent,
    document: { getElementById: (id) => els[id] || null },
    API_BASE_URL: 'http://api.test', CAMP_ID: 'c1', _CAMP_MSG_SERVER: SERVER_MSG,
    toast: (m) => log.toasts.push(m), _sheetOpen: (id) => { els[id].style.display = 'flex'; }, _sheetClose: (id) => { els[id].style.display = 'none'; },
    _sheetLeave: (u) => log.left.push(u),
    _campFetch: async (url) => { log.urls.push(url); if (slow) { log.states.push({ disabled: els.liSubmit.disabled, text: els.liSubmit.textContent }); await gate; } return fetchResult; },
    _campTempFail: (r) => !!(r && r.status >= 500), _campErrText: () => '인터넷 연결이 불안정해요. 잠시 후 다시 시도해 주세요.',
    saveSession: (...a) => log.saved.push(a),
  };
  vm.createContext(sb);
  vm.runInContext('var _afterLogin = null;\n' + fn(API, 'normalizeReviewerPhone8') + fn(API, 'reviewerPhoneInput')
    + ['$', 'needLogin', 'hideSheet', '_liMsg', '_liBusy', 'doVerify'].map((n) => fn(CAMP, n)).join('\n'), sb);
  return { sb, els, log, release, run: (c) => vm.runInContext(c, sb) };
}

test('M2-4 공고창 — 실패는 창 안 문장으로만 남고 토스트가 [취소] 를 덮지 않는다 · 다시 치면 지운다', async () => {
  for (const [r, want] of [
    [{ ok: true, status: 200, j: { ok: false, error: NOT_REG, field: 'name' } }, NOT_REG],
    [{ ok: true, status: 200, j: { ok: false, error: WRONG_NAME, field: 'name' } }, WRONG_NAME],
    [{ ok: false, status: 503, j: {} }, SERVER_MSG],
  ]) {
    const w = campWorld(r);
    w.els.liName.value = '홍길동'; w.els.liPhone.value = '99998888';
    await w.sb.doVerify(); await settle();
    assert.strictEqual(w.els.liMsg.textContent, want, '창 안 문장');
    assert.notStrictEqual(w.els.liMsg.style.display, 'none');
    assert.deepStrictEqual(w.log.toasts, [], '★ 토스트 0');
    assert.strictEqual(w.els.loginSheet.style.display === 'none', false);
    for (const id of ['liName', 'liPhone']) {
      w.els.liMsg.style.display = '';
      runHandler(w.sb, attr(tag(CAMP, id), 'oninput'), w.els[id]);
      assert.strictEqual(w.els.liMsg.style.display, 'none', id + ' 를 다시 치면 지운다');
    }
  }
  // 끊김(예외)도 창 안 문장
  const w2 = campWorld(null); w2.sb._campFetch = async () => { throw new Error('Failed to fetch'); };
  w2.els.liName.value = '홍길동'; w2.els.liPhone.value = '99998888';
  await w2.sb.doVerify(); await settle();
  assert.match(w2.els.liMsg.textContent, /인터넷 연결이 불안정/); assert.deepStrictEqual(w2.log.toasts, []);
  // 입력 검사
  const w3 = campWorld(null);
  await w3.sb.doVerify();
  assert.match(w3.els.liMsg.textContent, /이름을 입력/); assert.deepStrictEqual(w3.log.toasts, []);
  w3.els.liName.value = '홍길동'; w3.els.liPhone.value = '12';
  await w3.sb.doVerify();
  assert.match(w3.els.liMsg.textContent, /8자리/); assert.deepStrictEqual(w3.log.toasts, []); assert.strictEqual(w3.log.urls.length, 0);
});

/* ═════════════ M4 — 서버 500 에 영어 없음 ═════════════ */
test('M4-1 홈 — 서버 5xx 는 _rhErrMsg 로 쉬운 말(영어 본문·HTML 오류 페이지를 그대로 보이지 않음)', async () => {
  const eng = 'Connection terminated due to connection timeout';
  const h = homeWorld({ res: { ok: false, status: 500, json: async () => ({ ok: false, error: '로그인 처리 중 오류: ' + eng }) } });
  h.els.loginName.value = '김예시'; h.els.loginPhone.value = '12345678';
  await h.sb.doLogin(); await settle();
  assert.strictEqual(h.els.loginMsg.textContent, SERVER_MSG, '★ 옛 서버가 영어 섞인 문구를 보내도 홈은 쉬운 말');
  assert.doesNotMatch(h.els.loginMsg.textContent, /Connection|timeout/);
  assert.deepStrictEqual(h.log.toasts, []);
  // 502 + HTML 본문(JSON 아님)
  const h2 = homeWorld({ res: { ok: false, status: 502, json: async () => { throw new SyntaxError('Unexpected token < in JSON at position 0'); } } });
  h2.els.loginName.value = '김예시'; h2.els.loginPhone.value = '12345678';
  await h2.sb.doLogin(); await settle();
  assert.strictEqual(h2.els.loginMsg.textContent, SERVER_MSG);
  // 끊김 · 시간 초과
  const h3 = homeWorld({ fetchImpl: async () => { throw new TypeError('Failed to fetch'); } });
  h3.els.loginName.value = '김예시'; h3.els.loginPhone.value = '12345678';
  await h3.sb.doLogin(); await settle();
  assert.match(h3.els.loginMsg.textContent, /인터넷 연결이 불안정/);
  // 업무상 거절(HTTP 200 + ok:false)은 서버 문구 그대로 — 가리지 않는다
  const h4 = homeWorld({ res: { ok: true, status: 200, json: async () => ({ ok: false, error: NOT_REG, field: 'name' }) } });
  h4.els.loginName.value = '김예시'; h4.els.loginPhone.value = '12345678';
  await h4.sb.doLogin(); await settle();
  assert.strictEqual(h4.els.loginMsg.textContent, NOT_REG);
});

test('M4-2 서버 GET /api/reviewer/verify — DB 끊김 500 은 한국어 고정 문구 · 원문은 서버 기록에만', async () => {
  const pool = require('../src/db/pool');
  const origQ = pool.query;
  const origErr = console.error;
  const logged = [];
  const eng = 'Connection terminated due to connection timeout';
  pool.query = async () => { throw new Error(eng); };
  console.error = (...a) => logged.push(a.map(String).join(' '));
  try {
    const router = require('../src/routes/reviewer.routes');
    const layer = router.stack.find((l) => l.route && l.route.path === '/verify' && l.route.methods.get);
    assert.ok(layer, 'GET /verify 라우트');
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;   // 결정 448 로 앞에 시도 제한 미들웨어가 붙었다 — 본 처리기는 맨 끝
    const out = { status: 200, body: null };
    const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
    await handler({ query: { name: '김예시', phone8: '12345678' } }, res, (e) => { out.next = e; });
    assert.strictEqual(out.status, 500);
    assert.strictEqual(out.body.ok, false);
    assert.strictEqual(out.body.error, '잠시 후 다시 시도해 주세요.', '★ 한국어 고정 문구');
    assert.ok(!/Connection|timeout|terminated/i.test(JSON.stringify(out.body)), '영어 원문이 응답에 없다');
    assert.ok(logged.some((l) => l.includes(eng)), '원문은 서버 기록에 남는다');
  } finally { pool.query = origQ; console.error = origErr; }
});

test('M4-3 같은 갈래 전수 — 리뷰어 라우트의 500·본문 없는 오류 응답에 err.message 를 싣지 않는다', () => {
  // res.status(5xx).json({…err.message…}) 와 res.json({ok:false,error:err.message}) (상태 없는 오류 — 405 아님)
  const bad = [];
  const re = /res(?:\.status\(\s*5\d\d\s*\))?\.json\(\s*\{[^}]*\b(?:err|e|error)\.message/g;
  let m; while ((m = re.exec(ROUTES))) bad.push(ROUTES.slice(0, m.index).split('\n').length + ': ' + m[0].slice(0, 90));
  assert.deepStrictEqual(bad, [], '리뷰어 화면이 부르는 라우트가 내부 오류 문장을 그대로 보낸다');
  assert.doesNotMatch(ROUTES, /error:\s*'[^']*'\s*\+\s*err\.message/, "'…: ' + err.message 꼴");
});

/* ═════════════ L2 — Enter · 확인 중 잠금 ═════════════ */
test('L2-1 홈 — Enter 를 빠르게 두 번(확인 중 두 번째 호출)이어도 요청은 1번 · 끝나면 다시 눌러진다', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  const h = homeWorld({ fetchImpl: async () => { await gate; return { ok: true, status: 200, json: async () => ({ ok: false, error: NOT_REG }) }; } });
  h.els.loginName.value = '김예시'; h.els.loginPhone.value = '12345678';
  const a = h.sb.doLogin(); const b = h.sb.doLogin();
  await settle(2);
  assert.strictEqual(h.log.urls.length, 1, '★ 요청 1번');
  assert.strictEqual(h.btn.disabled, true);
  release(); await a; await b; await settle();
  assert.strictEqual(h.btn.disabled, false, '끝나면 되살아난다');
  h.sb.doLogin(); await settle();
  assert.strictEqual(h.log.urls.length, 2, '끝난 뒤 다시 누르면 새 요청');
  // 입력 검사에 걸린 호출은 잠금을 남기지 않는다
  const h2 = homeWorld({ res: { ok: true, status: 200, json: async () => ({ ok: true }) } });
  await h2.sb.doLogin(); assert.strictEqual(h2.btn.disabled, false);
});

test('L2-2 공고창 — 전화 칸 Enter = 확인 · 이름 칸 Enter = 전화 칸으로 · 키보드 단추 이름(enterkeyhint)', async () => {
  const w = campWorld({ ok: true, status: 200, j: { ok: false, error: NOT_REG } });
  w.els.liName.value = '홍길동'; w.els.liPhone.value = '99998888';
  const tName = tag(CAMP, 'liName'), tPhone = tag(CAMP, 'liPhone');
  const kPhone = attr(tPhone, 'onkeydown'), kName = attr(tName, 'onkeydown');
  assert.ok(kPhone && kName, '★ 키 처리');
  runHandler(w.sb, kName, w.els.liName, { key: 'Enter', preventDefault() {} });
  assert.strictEqual(w.els.liPhone.focused, 1, '이름 Enter → 전화 칸');
  assert.strictEqual(w.log.urls.length, 0);
  runHandler(w.sb, kPhone, w.els.liPhone, { key: 'Enter', preventDefault() {} });
  await settle();
  assert.strictEqual(w.log.urls.length, 1, '★ 전화 Enter → 확인 요청');
  runHandler(w.sb, kPhone, w.els.liPhone, { key: 'a', preventDefault() {} }); await settle();
  assert.strictEqual(w.log.urls.length, 1, 'Enter 가 아닌 키는 아무 일 없다');
  assert.strictEqual(attr(tName, 'enterkeyhint'), 'next'); assert.strictEqual(attr(tPhone, 'enterkeyhint'), 'go');
});

test('L2-3 공고창 — 확인 중에는 「확인 중…」 + 잠금 · 두 번 눌러도 요청 1번 · 끝나면 원래 글자로', async () => {
  const w = campWorld({ ok: true, status: 200, j: { ok: false, error: NOT_REG } }, { slow: true });
  w.els.liName.value = '홍길동'; w.els.liPhone.value = '99998888';
  const a = w.sb.doVerify(); const b = w.sb.doVerify();
  await settle(2);
  assert.strictEqual(w.log.urls.length, 1, '★ 두 번 눌러도 요청 1번');
  assert.deepStrictEqual(w.log.states[0], { disabled: true, text: '확인 중…' }, '★ 기다리는 동안 단추');
  w.release(); await a; await b; await settle();
  assert.strictEqual(w.els.liSubmit.disabled, false);
  assert.strictEqual(w.els.liSubmit.textContent, '확인하고 계속하기', '실패 뒤 원래 글자');
  assert.match(CAMP, /id="liSubmit"[^>]*onclick="doVerify\(\)"|onclick="doVerify\(\)"[^>]*id="liSubmit"/, '단추에 id');
  // 성공해도 단추는 되살아난다(창을 다시 열면 바로 쓸 수 있게)
  const ok = campWorld({ ok: true, status: 200, j: { ok: true, name: '김예시', reviewerToken: 't' } });
  ok.els.liName.value = '김예시'; ok.els.liPhone.value = '00000000';
  await ok.sb.doVerify(); await settle();
  assert.strictEqual(ok.els.liSubmit.disabled, false); assert.strictEqual(ok.els.liSubmit.textContent, '확인하고 계속하기');
  assert.strictEqual(ok.log.saved.length, 1, '성공 흐름은 종전 그대로');
});

function searchWorld({ gas }) {
  const els = { loginNameInput: el('loginNameInput'), loginPhoneInput: el('loginPhoneInput'), btnLoginLookup: el('btnLoginLookup') };
  const log = { gets: [], errs: [] };
  const sb = {
    console, String, Promise, setTimeout,
    document: { getElementById: (id) => els[id] || null },
    APP_CONFIG: { GAS_WEB_APP_URL: 'http://api.test' },
    gasGet: async (p) => { log.gets.push(p); return gas(p); },
    _showLoginErr: (m) => log.errs.push(m), _clearLoginErr() {}, _hideLoginBlocked() {}, _showLoginBlocked() {},
    _saveAuthSession() {}, _authDoneLeave: () => true, _applyLoginUI() {}, doSearch: async () => {}, initOrderFormMode() {}, window: {},
    apiFriendlyErrorMessage: undefined,
  };
  vm.createContext(sb);
  vm.runInContext(fn(API, 'normalizeReviewerPhone8') + fn(API, 'reviewerPhoneInput') + fn(API, 'apiFriendlyErrorMessage') + fn(SA, '_doLoginDirect'), sb);
  return { sb, els, log };
}

test('L2-4 제출 화면 — 로그인 확인 중 두 번째 Enter 는 무시(요청 1번) · 영어 예외 문구를 그대로 보이지 않는다', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  const s = searchWorld({ gas: async () => { await gate; return { ok: false, error: NOT_REG }; } });
  s.els.loginNameInput.value = '김예시'; s.els.loginPhoneInput.value = '12345678';
  const a = s.sb._doLoginDirect(); const b = s.sb._doLoginDirect();
  await settle(2);
  assert.strictEqual(s.log.gets.length, 1, '★ 요청 1번');
  release(); await a; await b; await settle();
  assert.strictEqual(s.els.btnLoginLookup.disabled, false);
  assert.deepStrictEqual(s.log.errs, [NOT_REG], '실패 안내는 종전 그대로(문장)');
  // 예외(끊김) — 「오류: Failed to fetch」 가 아니라 쉬운 말
  const s2 = searchWorld({ gas: async () => { throw new TypeError('Failed to fetch'); } });
  s2.els.loginNameInput.value = '김예시'; s2.els.loginPhoneInput.value = '12345678';
  await s2.sb._doLoginDirect(); await settle();
  assert.doesNotMatch(s2.log.errs[0] || '', /Failed to fetch/);
  assert.match(s2.log.errs[0] || '', /인터넷 연결이 불안정/);
});

/* ═════════════ L7 — 이름표 · 확대 ═════════════ */
test('L7-1 로그인 칸마다 <label for> 가 있다(세 화면 · 이름·전화번호)', () => {
  const labelFor = (html, id) => new RegExp('<label\\b[^>]*\\bfor="' + id + '"[^>]*>').test(html);
  for (const [html, ids, name] of [[INDEX, ['loginName', 'loginPhone'], '홈'], [SEARCH, ['loginNameInput', 'loginPhoneInput'], '제출 화면'], [CAMP, ['liName', 'liPhone'], '공고창']]) {
    for (const id of ids) {
      assert.ok(labelFor(html, id), name + ' ' + id + ' 이름표');
      assert.ok(tag(html, id), name + ' ' + id + ' 칸이 있어야 이름표가 가리킨다');
    }
  }
  // 이름표 글자 = 칸이 하는 일
  assert.match(CAMP, /<label[^>]*for="liPhone"[^>]*>[^<]*전화번호[^<]*8자리/, '공고창 전화 이름표');
  assert.match(CAMP, /<label[^>]*for="liName"[^>]*>[^<]*이름/);
});

test('L7-2 확대 — 홈·공고 화면 viewport 에 maximum-scale/user-scalable 없음 · 아이폰 전용 스크립트(결정 441) 그대로', () => {
  for (const [name, html] of [['홈', INDEX], ['공고', CAMP]]) {
    const vp = /<meta name="viewport" content="([^"]*)"/.exec(html);
    assert.ok(vp, name);
    assert.doesNotMatch(vp[1], /user-scalable|maximum-scale/, name + ' viewport — 결정 441 완화 금지');
    assert.match(html, /<script id="ios-zoom-441">/, name + ' 아이폰 전용 보정(맨 <script> 아님)');
  }
});
