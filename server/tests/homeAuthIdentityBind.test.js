'use strict';
/* 결정 447 리뷰 보강(PR #1910 코드 리뷰 P1) — 홈이 홈 신원 A 이름으로 보내는 요청에 다른 리뷰어 B 의 열쇠가 실려 나가지 않는다.
 *
 * 상황: 홈 신원 A 의 열쇠가 낡았고(어제 로그인), 공용 로그인 기록(rapp_reviewer_auth)에는 다른 탭·다른 계정이 방금 적은 B 의 유효한 기록이 있다.
 *       A 의 열쇠 갱신이 끊겨 홈은 A 로 열린다. syncSearchSession 은 B 를 지키려고 안 덮는데, api.js `_getAuthHeaders` 는 공용 기록의 열쇠(B)를 붙인다.
 *       서버(REVIEWER_CAPTURE_IDENTITY_ENABLED=true)는 열쇠 주인으로 덮어쓰므로 A 의 화면에 B 의 정보가 뜨고 A 가 고친 주소가 B 계정에 저장됐다.
 * 세 화면의 **실제 함수 본문**(api.js gasGet/gasPost/_getAuthHeaders · index.html initPage/loadInlineProfile/saveAddressInline …)을 vm 에서 돌린다.
 * 가짜 서버는 「열쇠 주인」으로 일한다(실제 서버의 bindProfileOwnerWhenEnabled 와 같다) — 옛 코드는 행동으로 실패한다.
 * 실행: cd server && nice -n 10 node --test tests/homeAuthIdentityBind.test.js
 */
const test = require('node:test');
const { rvFailSrc } = require('./helpers/rvFailSandbox');   // 결정 473: 실패 문장 도우미(실물)
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
const INDEX = fs.readFileSync(path.join(ROOT, 'frontend/index.html'), 'utf8');
const CAMP = fs.readFileSync(path.join(ROOT, 'frontend/campaign.html'), 'utf8');
const API = fs.readFileSync(path.join(ROOT, 'frontend/api.js'), 'utf8');
const SEARCH_APP = fs.readFileSync(path.join(ROOT, 'frontend/js/search-app.js'), 'utf8');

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
function fn(src, name) {
  let i = src.indexOf('\nfunction ' + name + '(');
  if (i < 0) i = src.indexOf('\nasync function ' + name + '(');
  if (i < 0) return '';
  i += 1;
  return src.slice(i, braceEnd(src, src.indexOf('{', src.indexOf(')', i))) + 1) + '\n';
}
const store = (m = {}) => ({ m, getItem: (k) => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = String(v); }, removeItem: (k) => { delete m[k]; } });
const settle = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const H = 3600e3;
/** who = 열쇠 주인(가짜 서버가 이 값으로 「누구의 요청인가」를 정한다) */
const jwt = (who, expMs) => 'h.' + b64u({ exp: Math.floor(expMs / 1000), scope: 'reviewer_session', who }) + '.sig';
const whoOf = (tok) => { try { return JSON.parse(Buffer.from(String(tok).split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString()).who; } catch (_) { return null; } };
const expOf = (tok) => { try { return JSON.parse(Buffer.from(String(tok).split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString()).exp * 1000; } catch (_) { return 0; } };

const A = { name: '김예시', phone8: '00000000' };
const B = { name: '이타계', phone8: '11112222' };
const A_STALE = () => jwt('A', Date.now() - 2 * H);
const B_LIVE = () => jwt('B', Date.now() + 5 * H);
const rec = (u, tok) => ({ name: u.name, verified: true, registeredMember: true, phone8: u.phone8, reviewerToken: tok, expAt: expOf(tok) });

const actionLine = (name) => (API.match(new RegExp("^\\s*'" + name + "':.*$", 'm')) || [''])[0];

function world({ home, shared, verify = 'network', verifyOk } = {}) {
  const ls = store(), ss = store();
  ls.setItem('iad_reviewer_user', JSON.stringify(home));
  if (shared) ls.setItem('rapp_reviewer_auth', JSON.stringify(shared));
  const els = {};
  const mk = (id) => {
    const e = { id, value: '', textContent: '', innerHTML: '', style: { display: '' }, dataset: {}, disabled: false, children: [], _cls: new Set(),
      classList: { add: (c) => e._cls.add(c), remove: (c) => e._cls.delete(c), contains: (c) => e._cls.has(c), toggle: (c, on) => { on ? e._cls.add(c) : e._cls.delete(c); return !!on; } },
      setAttribute() {}, appendChild(c) { e.children.push(c); if (c.id) els[c.id] = c; }, insertBefore(c) { e.children.push(c); if (c.id) els[c.id] = c; },
      querySelector: () => null, querySelectorAll: () => [], focus() {}, select() {} };
    els[id] = e; return e;
  };
  ['viewLogin', 'viewHome', 'loginName', 'loginPhone', 'inlineProfileSection', 'inlineSelfName', 'inlineAddressInput', 'btnSaveAddress', 'pfLoadError'].forEach(mk);
  const hero = mk('__hero'); hero.querySelector = (s) => (s === 'h1' ? mk('__h1') : null);
  const log = { requests: [], toasts: [], timers: [], shown: [], errorBox: [] };
  const server = { profileReadAs: [], addressSavedFor: {} };   // 가짜 서버가 「누구로」 읽고 썼는지
  const sb = {
    console, JSON, String, Number, Date, Math, Promise, Object, Array, RegExp, Buffer, encodeURIComponent, URLSearchParams,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    localStorage: ls, sessionStorage: ss, API_BASE_URL: 'http://api.test',
    location: { search: '', hash: '', pathname: '/' }, history: { replaceState() {} },
    AbortController: class { constructor() { this.signal = { aborted: false }; } abort() { this.signal.aborted = true; } },
    setTimeout: (f, ms) => { log.timers.push({ f, ms }); return log.timers.length; }, clearTimeout() {},
    document: {
      getElementById: (id) => els[id] || null,
      querySelector: (s) => (/login-hero/.test(s) ? hero : (els[String(s).replace(/^#/, '')] || null)),
      createElement: (t) => { const e = mk('__new_' + t + '_' + Object.keys(els).length); delete els[e.id]; e.id = ''; return e; },
    },
    showToast: (m) => log.toasts.push(m), consumeAdminReviewerHomeLink: async () => false, _rhErrMsg: (e) => String(e && e.message || e),
    renderSelfKakaoId() {}, renderSelfIncomeInfo() {}, renderSelfAddress() {}, renderBankInfo() {}, renderInlineSubList() {}, cancelAddressForm() {},
    _showInlineProfileLoadError: (on) => log.errorBox.push(!!on),
    _rhLoginNote: () => mk('__note_' + Object.keys(els).length), _rhLoginResuming() {}, _rhLoginRejected() {},
  };
  sb.window = sb;
  // ── 가짜 서버 ─────────────────────────────────────────────────────────────────
  let verifyCalls = 0;
  sb.fetch = async (url, init = {}) => {
    const headers = init.headers || {};
    const tok = headers['X-Reviewer-Token'] || '';
    log.requests.push({ url: String(url), method: init.method || 'GET', headers: { ...headers }, token: tok });
    const json = (o, status = 200) => ({ ok: status < 400, status, json: async () => o });
    if (/\/api\/reviewer\/verify/.test(url)) {
      verifyCalls++;
      const mode = typeof verify === 'function' ? verify(verifyCalls) : verify;
      if (mode === 'network') throw new TypeError('Failed to fetch');
      return json({ ok: true, name: A.name, phone: '010-0000-0000', reviewerToken: jwt('A', Date.now() + 12 * H) });
    }
    // 열쇠가 필요한 길 — 실제 서버처럼 「열쇠 주인」으로 일한다(bindProfileOwnerWhenEnabled)
    if (!tok) return json({ ok: false, code: 'REVIEWER_AUTH_REQUIRED', error: '리뷰어 로그인이 필요합니다.' }, 401);
    if (expOf(tok) <= Date.now()) return json({ ok: false, code: 'REVIEWER_SESSION_EXPIRED', error: '리뷰어 로그인이 만료되었거나 유효하지 않습니다.' }, 401);
    const owner = whoOf(tok);
    if (/\/api\/reviewer\/profile\/secure/.test(url)) return json({ ok: true, profile: { identities: [{ type: 'self', identityKey: 'self', shoppingId: '' }] } });
    if (/\/api\/reviewer\/profile$/.test(url)) {
      const body = JSON.parse(init.body || '{}');
      if (body.action === 'saveAddress') { server.addressSavedFor[owner] = body.address; return json({ ok: true }); }
      server.profileReadAs.push(owner);
      return json({ ok: true, profile: { name: owner === 'A' ? A.name : B.name, phone: '010-0000-0000', address: owner + '-주소', subAccounts: [] } });
    }
    return json({ ok: false, error: 'unknown' }, 404);
  };
  vm.createContext(sb);vm.runInContext(rvFailSrc(), sb);
  vm.runInContext(
    'const USER_KEY = "iad_reviewer_user"; const HOME_SESSION_KEY = "iad_reviewer_home_session"; const _REVIEWER_AUTH_STORAGE_KEY = "rapp_reviewer_auth";\n'
    + 'let _inlineProfileGen = 0, _secureProfileGen = 0, _inlineProfileUser = null;\n'
    + [actionLine('getReviewerProfile'), actionLine('saveAddress')].join('\n').replace(/^/, 'const _ACTION_MAP = {\n') + '\n};\n'
    + 'function _resolveApiPath(p) { return p; }\n'
    + ['_getReviewerSessionStore', '_getReviewerSession', '_prepareReviewerLocalSession', '_getAuthHeaders', 'gasGet', 'gasPost'].map((n) => fn(API, n)).join('\n')
    + ['_reviewerTokenExpMs', '_reviewerTokenFresh', 'getSavedUser', '_adoptSharedReviewerLogin', '_refreshReviewerHomeSession', 'syncSearchSession',
      '_homeSameReviewer', '_homeBindAuthHeaders', '_installHomeAuthBinding', '_parseSubAccounts',
      'loadInlineProfile', 'loadSecureIdentityProfile', 'saveAddressInline', 'initPage'].map((n) => fn(INDEX, n)).join('\n'), sb);
  const run = (c) => vm.runInContext(c, sb);
  // 진짜 showHome 은 맨 먼저 syncSearchSession(user) 을 부른다 — 그 부분만 흉내(나머지 화면 그리기는 이 시험의 대상이 아니다)
  sb.showHome = (u) => { log.shown.push(u); run('syncSearchSession')(u); };
  // index.html 의 맨 아래 한 줄(`_installHomeAuthBinding();`)과 같은 일 — 옛 코드엔 이 함수가 없다
  if (run('typeof _installHomeAuthBinding') === 'function') run('_installHomeAuthBinding()');
  const raw = () => JSON.parse(ls.getItem('rapp_reviewer_auth') || 'null');
  return { sb, ls, els, log, server, run, raw };
}

const tokensSent = (w) => w.log.requests.map((r) => r.token).filter(Boolean);
const sentB = (w) => w.log.requests.filter((r) => whoOf(r.token) === 'B');

test('P1-1 홈 A(열쇠 낡음) + 공용 기록 B(유효) + 갱신 끊김 → 홈 열기·내정보 불러오기·저장에 B 의 열쇠가 실리지 않는다', async () => {
  const bRec = rec(B, B_LIVE());
  const w = world({ home: { ...A, reviewerToken: A_STALE(), loginAt: Date.now() - 20 * H }, shared: bRec });
  assert.strictEqual(await w.run('initPage()'), true, '끊김이면 종전처럼 낡은 신원으로 홈이 열린다(결정 447)');
  assert.deepStrictEqual(w.raw(), bRec, '★ 447 의 보호 유지 — 낡은 A 가 B 의 유효한 기록을 덮지 않는다');

  await w.run('loadInlineProfile(getSavedUser())');
  w.els.inlineAddressInput.value = '서울시 A 가 고친 주소';
  await w.run('saveAddressInline()');
  await settle();

  assert.deepStrictEqual(sentB(w).map((r) => r.url), [], '★ B 의 열쇠가 나간 요청이 없다');
  assert.deepStrictEqual(w.server.profileReadAs.filter((x) => x === 'B'), [], '★ 서버가 B 로 내정보를 읽지 않았다(A 화면에 B 정보가 뜨지 않는다)');
  assert.strictEqual(w.server.addressSavedFor.B, undefined, '★ A 가 고친 주소가 B 계정에 저장되지 않았다');
  assert.ok(w.run('window._reviewerProfile') === null || w.run('window._reviewerProfile') === undefined, '내정보는 불러오지 못한 상태(B 정보가 아님)');
  assert.ok(w.log.errorBox.includes(true), '기존 불러오기 실패 안내가 뜬다');
  // 프로필 요청들은 홈 사람(A) 본인 열쇠로 나갔다 — 서버는 만료로 답한다
  const prof = w.log.requests.filter((r) => /\/api\/reviewer\/profile$/.test(r.url));
  assert.ok(prof.length >= 2, '불러오기(+한 번 갱신 뒤 다시) 와 저장 요청이 실제로 나갔다');
  prof.forEach((r) => assert.ok(!r.token || whoOf(r.token) === 'A', '열쇠가 없거나 A 본인 것'));
  assert.ok(w.raw().name === B.name && whoOf(w.raw().reviewerToken) === 'B', 'B 의 공용 기록은 끝까지 그대로');
});

test('P1-2 낡은 열쇠 거절 → 한 번 갱신 후 다시(기존 길)는 그대로 — 갱신이 성공하면 A 본인의 새 열쇠로 A 정보가 뜬다', async () => {
  const w = world({ home: { ...A, reviewerToken: A_STALE(), loginAt: Date.now() - 20 * H }, shared: rec(B, B_LIVE()), verify: (n) => (n === 1 ? 'network' : 'ok') });
  await w.run('initPage()');                       // 첫 갱신은 끊김
  await w.run('loadInlineProfile(getSavedUser())'); // 거절 → 갱신(성공) → 다시
  await settle();
  assert.deepStrictEqual(sentB(w).map((r) => r.url), [], 'B 의 열쇠는 어디에도 실리지 않았다');
  assert.deepStrictEqual(w.server.profileReadAs, ['A'], '서버는 A 로만 읽었다');
  assert.strictEqual(w.run('window._reviewerProfile && window._reviewerProfile.name'), A.name, 'A 의 정보가 뜬다');
  const last = w.log.requests.filter((r) => /\/api\/reviewer\/profile$/.test(r.url)).pop();
  assert.strictEqual(whoOf(last.token), 'A');
  assert.ok(expOf(last.token) > Date.now(), '다시 보낸 요청은 새(유효한) A 열쇠');
});

test('P1-3 같은 사람이면 종전 그대로 — 공용 기록(A 본인 것)의 열쇠를 쓴다 / 공용 기록이 없으면 열쇠 헤더 없음(결정 447 §4)', async () => {
  const live = jwt('A', Date.now() + 5 * H);
  const same = world({ home: { ...A, reviewerToken: live }, shared: rec(A, live) });
  await same.run('loadInlineProfile(getSavedUser())');
  assert.deepStrictEqual(same.server.profileReadAs, ['A']);
  assert.strictEqual(same.log.requests.find((r) => /profile$/.test(r.url)).token, live);

  const none = world({ home: { ...A, reviewerToken: A_STALE() }, shared: null });
  await none.run('loadInlineProfile(getSavedUser())');
  assert.strictEqual(none.log.requests.find((r) => /\/api\/reviewer\/profile$/.test(r.url)).token, '', '공용 기록이 없으면 종전처럼 열쇠 헤더 없음');
});

test('P1-4 이름이 NFD 로 적혀 있어도 같은 사람이면(글자 조합만 다름) 같은 사람으로 본다 · 번호가 다르면 다른 사람', () => {
  const w = world({ home: { ...A, reviewerToken: A_STALE() } });
  assert.strictEqual(w.run(`_homeSameReviewer({name:${JSON.stringify(A.name)},phone8:'00000000'},{name:${JSON.stringify(A.name.normalize('NFD'))},phone8:'00000000'})`), true);
  assert.strictEqual(w.run(`_homeSameReviewer({name:${JSON.stringify(A.name)},phone8:'00000000'},{name:${JSON.stringify(A.name)},phone8:'00000001'})`), false);
  assert.strictEqual(w.run(`_homeSameReviewer({name:${JSON.stringify(A.name)},phone8:'00000000'},{name:${JSON.stringify(B.name)},phone8:'00000000'})`), false, '같은 번호·다른 이름(타계정 로그인)도 다른 사람');
  assert.strictEqual(w.run(`_homeSameReviewer({name:'',phone8:'00000000'},{name:'',phone8:'00000000'})`), false, '이름이 비면 같다고 하지 않는다');
});

test('P1-5 fail-closed — 홈 신원을 읽다 예외가 나면 열쇠를 빼고 보낸다(B 열쇠가 새지 않는다)', () => {
  const w = world({ home: { ...A, reviewerToken: A_STALE() }, shared: rec(B, B_LIVE()) });
  w.run('getSavedUser = () => { throw new Error("저장소 오류"); }');
  const h = w.run('_getAuthHeaders()');
  assert.strictEqual(h['X-Reviewer-Token'], undefined);
});

test('P1-6 gasPost·gasGet·직접 fetch(_getAuthHeaders) 모두 같은 전역을 부른다 — 홈이 쓰는 호출 자리가 한 곳(감싸기)으로 묶인다', async () => {
  const w = world({ home: { ...A, reviewerToken: A_STALE() }, shared: rec(B, B_LIVE()) });
  await w.run('loadSecureIdentityProfile()');   // 직접 fetch + _getAuthHeaders()
  await w.run('gasPost({ action:"saveAddress", name:"김예시", phone8:"00000000", address:"x" })');
  await w.run('gasGet({ action:"getReviewerProfile", name:"김예시", phone8:"00000000" })');
  assert.strictEqual(w.log.requests.length, 3);
  w.log.requests.forEach((r) => assert.ok(whoOf(r.token) !== 'B', r.url));
});

test('P1-7 설치는 홈(index.html)에서만 — campaign.html·search-app.js 는 공용 기록의 사람으로 일하는 것이 설계라 감싸지 않는다', () => {
  assert.match(INDEX, /\n_installHomeAuthBinding\(\);\n/, '홈은 맨 위 수준에서 한 번 설치');
  assert.strictEqual((INDEX.match(/_installHomeAuthBinding\(\)/g) || []).length, 2, '정의 1 + 호출 1');
  assert.doesNotMatch(CAMP, /_installHomeAuthBinding|_homeBindAuthHeaders/);
  assert.doesNotMatch(SEARCH_APP, /_installHomeAuthBinding|_homeBindAuthHeaders/);
  assert.doesNotMatch(API, /_homeBindAuthHeaders/, 'api.js 는 그대로(?v= 올릴 파일 없음)');
});

test('P1-8 호출 자리 전수(기록) — 홈이 공용 기록 열쇠를 쓰는 길은 gasGet/gasPost/gasPostUpload/직접 _getAuthHeaders 뿐이고 그 밖은 홈 사람 본인 열쇠', () => {
  const direct = (INDEX.match(/\b_getAuthHeaders\(\)/g) || []).length;
  assert.strictEqual(direct, 3, '직접 호출 3곳(profile/secure · shopping-id · review-earnings) — 늘면 이 시험의 전수 목록도 갱신');
  // 공용 기록을 직접 읽어 열쇠로 쓰는 자리는 「홈 사람과 같은 번호·이름」 확인이 붙은 한 곳(구매캡처 상태)뿐
  const tokenFromShared = INDEX.split('\n').filter((l) => /auth\.reviewerToken/.test(l));
  assert.strictEqual(tokenFromShared.length, 1);
  assert.match(INDEX, /samePhone && sameName/);
});
