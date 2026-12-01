'use strict';
/* 결정 447 — 리뷰어 로그인 기록을 정직하게 · 공고 화면의 조용한 다시 로그인 · 다시 온 리뷰어에게 로그인 화면이 깜빡이지 않게
 * (첫 로그인 점검 2026-11-25 M3 · L1 · L8).
 *
 *   M3 홈이 로그인 다시 받기에 실패해도 공용 로그인 기록(rapp_reviewer_auth)에 낡은 열쇠를 「앞으로 12시간 유효」로 적었다.
 *      → expAt = 열쇠(JWT)의 진짜 만료(exp). 이미 만료된 열쇠는 유효한 기존 기록을 덮지 않는다.
 *      → 갱신이 「업무상 거절」(HTTP 200 + ok:false — 미가입·이름 불일치)이면 로그인 화면 + 쉬운 이유 + 저장된 신원 지움.
 *        끊김·시간 초과·5xx·429·읽기 실패는 거절이 아니다 = 종전처럼 홈을 연다(기록은 정직하게 만료로).
 *   L1 공고 화면: 12시간이 지나 본인 확인 창이 뜰 판이면, 기기에 저장된 이름·번호로 15초 제한 조용한 확인을 한 번 먼저 → 실패하면 창(칸 채움).
 *   L8 홈: 저장된 신원이 있는 채 열쇠가 낡았으면 갱신이 끝날 때까지 로그인 칸 대신 「확인 중」 → 로그인 칸이 보였다 바뀌지 않는다.
 *
 * 세 화면의 **실제 함수 본문**을 vm 에서 돌린다(가짜 저장소·가짜 fetch·가짜 타이머). 옛 코드는 행동으로 실패한다.
 * 실행: cd server && nice -n 10 node --test tests/loginSessionKeep.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
const INDEX = fs.readFileSync(path.join(ROOT, 'frontend/index.html'), 'utf8');
const CAMP = fs.readFileSync(path.join(ROOT, 'frontend/campaign.html'), 'utf8');
const API = fs.readFileSync(path.join(ROOT, 'frontend/api.js'), 'utf8');
const CSCRIPT = (CAMP.match(/<script>([\s\S]*?)<\/script>/) || [])[1] || '';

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
const store = (m = {}) => ({ m, getItem: (k) => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = String(v); }, removeItem: (k) => { delete m[k]; } });
const settle = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const jwt = (expMs) => 'h.' + b64u({ exp: Math.floor(expMs / 1000), scope: 'reviewer_session' }) + '.sig';
const H = 3600e3;
const REASON = '로그인 정보가 바뀌었어요. 다시 로그인해 주세요.';
const NOT_REG = '가입되지 않은 정보입니다. 이름과 전화번호를 확인하시거나, 먼저 리뷰어 등록을 해 주세요.';

/* ═════════════ 가짜 서버 응답 ═════════════ */
const resp = {
  ok: (tok, name = '김예시') => ({ ok: true, status: 200, json: async () => ({ ok: true, name, phone: '010-0000-0000', reviewerToken: tok }) }),
  reject: (error = NOT_REG) => ({ ok: true, status: 200, json: async () => ({ ok: false, error, field: 'name' }) }),
  s500: () => ({ ok: false, status: 500, json: async () => ({ ok: false, error: '로그인 처리 중 오류: Connection terminated' }) }),
  s429: () => ({ ok: false, status: 429, json: async () => ({ error: '요청이 너무 많습니다.' }) }),
  html: () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } }),
};

/* ═════════════ 리뷰어 홈(index.html) ═════════════ */
function homeWorld({ user, rapp, fetchPlan = [], ssKeys } = {}) {
  const ls = store(), ss = store();
  if (user) ls.setItem('iad_reviewer_user', JSON.stringify(user));
  if (rapp) ls.setItem('rapp_reviewer_auth', JSON.stringify(rapp));
  Object.entries(ssKeys || {}).forEach(([k, v]) => ss.setItem(k, v));
  const els = {};
  const mk = (id) => {
    const e = { id, value: '', textContent: '', innerHTML: '', style: { display: '' }, children: [], _cls: new Set(), className: '',
      classList: { add: (c) => e._cls.add(c), remove: (c) => e._cls.delete(c), contains: (c) => e._cls.has(c),
        toggle: (c, on) => { const want = on === undefined ? !e._cls.has(c) : !!on; want ? e._cls.add(c) : e._cls.delete(c); return want; } },
      setAttribute() {}, appendChild(c) { e.children.push(c); if (c.id) els[c.id] = c; },
      insertBefore(c) { e.children.push(c); if (c.id) els[c.id] = c; }, querySelector: () => null, focus() {}, select() {} };
    els[id] = e; return e;
  };
  ['viewLogin', 'viewHome', 'loginName', 'loginPhone'].forEach(mk);
  const hero = mk('__hero');
  hero.querySelector = (s) => (s === 'h1' || s === '.sub' ? mk('__' + s) : null);
  const log = { shown: [], fetches: [], timers: [], toasts: [] };
  let plan = fetchPlan.slice();
  const sb = {
    console, JSON, String, Number, Date, Math, Promise, Object, Array, RegExp, encodeURIComponent, URLSearchParams, Buffer,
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
    fetch: (url, init) => { log.fetches.push({ url, init }); const nx = plan.shift(); if (typeof nx === 'function') return nx(init); if (nx instanceof Error) return Promise.reject(nx); return Promise.resolve(nx || resp.s500()); },
    showHome: (u) => { log.shown.push(u); }, consumeAdminReviewerHomeLink: async () => false, showToast: (m) => log.toasts.push(m),
    _rhErrMsg: (e) => String(e && e.message || e),
  };
  vm.createContext(sb);
  vm.runInContext('const USER_KEY = "iad_reviewer_user"; const HOME_SESSION_KEY = "iad_reviewer_home_session"; const _REVIEWER_AUTH_STORAGE_KEY = "rapp_reviewer_auth";\n'
    + ['_getReviewerSessionStore', '_getReviewerSession', '_prepareReviewerLocalSession'].map((n) => fn(API, n)).join('\n')
    + ['_reviewerTokenExpMs', '_reviewerTokenFresh', 'getSavedUser', '_adoptSharedReviewerLogin', '_refreshReviewerHomeSession', 'syncSearchSession',
      '_rhLoginNote', '_rhLoginResuming', '_rhLoginRejected', 'initPage'].map((n) => fn(INDEX, n)).join('\n'), sb);
  const run = (c) => vm.runInContext(c, sb);
  // 진짜 showHome 은 맨 먼저 syncSearchSession(user) 을 부른다(공용 로그인 기록 쓰기) — 그 부분만 흉내
  sb.showHome = (u) => { log.shown.push(u); run('syncSearchSession')(u); };
  const shared = () => run('_getReviewerSession()');            // 공고·제출 화면이 보는 「지금 유효한 공용 로그인」
  const raw = () => JSON.parse(ls.getItem('rapp_reviewer_auth') || 'null');
  return { sb, ls, ss, els, log, run, shared, raw, resolveTimers: () => log.timers.forEach((t) => t.f()) };
}
const STALE_USER = () => ({ name: '김예시', phone: '010-0000-0000', phone8: '00000000', reviewerToken: jwt(Date.now() - 2 * H), loginAt: Date.now() - 20 * H });

/* ───────── M3 — 공용 기록의 expAt = 열쇠의 진짜 만료 ───────── */
test('M3-1 syncSearchSession: expAt = 열쇠의 진짜 만료(지금+12시간이 아니다) — 10시간 전에 받은 열쇠는 2시간만 유효로 적힌다', () => {
  const exp = Date.now() + 2 * H;
  const w = homeWorld();
  assert.ok(w.run('typeof _reviewerTokenExpMs') === 'function', '열쇠 만료 읽는 도우미');
  w.run(`syncSearchSession({ name:'김예시', phone8:'00000000', reviewerToken:${JSON.stringify(jwt(exp))} })`);
  const rec = w.raw();
  assert.ok(rec, '기록은 적힌다');
  assert.strictEqual(rec.expAt, Math.floor(exp / 1000) * 1000, '★ expAt = 열쇠 exp');
  assert.ok(rec.expAt < Date.now() + 3 * H, '★ 지금+12시간이 아니다');
  assert.ok(w.shared(), '아직 유효하니 공고·제출 화면은 로그인으로 본다');
});

test('M3-2 만료된 열쇠를 「유효」로 적지 않는다 — 공고·제출 화면이 읽으면 로그인 없음(null)', () => {
  const w = homeWorld();
  w.run(`syncSearchSession({ name:'김예시', phone8:'00000000', reviewerToken:${JSON.stringify(jwt(Date.now() - 2 * H))} })`);
  assert.strictEqual(w.shared(), null, '★ 낡은 열쇠로 로그인된 척하지 않는다');
  const rec = w.raw();
  assert.ok(!rec || rec.expAt <= Date.now(), '적혔더라도 만료 시각으로');
});

test('M3-3 만료된 열쇠가 다른 탭이 방금 적은 유효한 기록을 덮지 않는다(다른 사람이어도)', () => {
  const live = { name: '이타계', verified: true, registeredMember: true, phone8: '11112222', reviewerToken: jwt(Date.now() + 5 * H), expAt: Date.now() + 5 * H };
  const w = homeWorld({ rapp: live });
  w.run(`syncSearchSession({ name:'김예시', phone8:'00000000', reviewerToken:${JSON.stringify(jwt(Date.now() - 2 * H))} })`);
  assert.deepStrictEqual(w.raw(), live, '★ 유효한 기존 기록 그대로');
});

test('M3-4 열쇠 모양을 못 읽으면(옛 모양·빈 값) 종전 12시간 — 관리자 홈 탭은 탭 한정 칸에', () => {
  const w = homeWorld();
  w.run(`syncSearchSession({ name:'김예시', phone8:'00000000', reviewerToken:'not-a-jwt' })`);
  const left = w.raw().expAt - Date.now();
  assert.ok(left > 11.9 * H && left <= 12 * H, '종전 동작');
  const p = homeWorld();
  p.run(`syncSearchSession({ name:'김예시', phone8:'00000000', adminPreview:true, reviewerToken:${JSON.stringify(jwt(Date.now() + 3 * H))} })`);
  assert.strictEqual(p.ls.getItem('rapp_reviewer_auth'), null, '관리자 홈 탭은 일반 로그인 칸을 안 건드림');
  assert.ok(p.ss.getItem('rapp_reviewer_auth'), '탭 한정 칸에');
});

/* ───────── M3 — 홈 initPage: 갱신 실패 두 갈래 ───────── */
test('M3-5 갱신이 끊김·시간 초과·5xx·429·읽기 실패로 끝나면 종전처럼 홈을 연다 — 공용 기록은 만료로 정직하게', async () => {
  const plans = {
    net: [new TypeError('Failed to fetch')],
    s500: [resp.s500()], s429: [resp.s429()], html: [resp.html()],
  };
  for (const [k, plan] of Object.entries(plans)) {
    const w = homeWorld({ user: STALE_USER(), fetchPlan: plan });
    const ok = await w.run('initPage()');
    assert.strictEqual(ok, true, k + ': 홈이 열린다');
    assert.strictEqual(w.log.shown.length, 1, k + ': showHome 1번');
    assert.strictEqual(w.shared(), null, k + ': ★ 공용 기록에 낡은 열쇠가 유효로 적히지 않았다(공고 화면은 로그인을 묻는다)');
    assert.ok(w.ls.getItem('iad_reviewer_user'), k + ': 홈 신원은 남는다(끊김일 뿐)');
    assert.strictEqual(w.els.viewLogin._cls.has('rh-resuming'), false, k + ': 확인 중 표시는 걷힌다');
  }
});

test('M3-6 갱신이 업무상 거절(HTTP 200 + ok:false — 미가입·이름 불일치)이면 홈을 열지 않고 로그인 화면 + 쉬운 이유 + 저장된 신원 지움 + 칸 채움', async () => {
  const w = homeWorld({ user: STALE_USER(), rapp: { name: '김예시', phone8: '00000000', reviewerToken: 'x', expAt: Date.now() + 1 * H }, fetchPlan: [resp.reject()] });
  const ok = await w.run('initPage()');
  assert.strictEqual(ok, false);
  assert.strictEqual(w.log.shown.length, 0, '★ 홈을 열지 않는다');
  assert.strictEqual(w.els.viewLogin.style.display, '', '로그인 화면');
  assert.strictEqual(w.els.viewHome.style.display, 'none');
  assert.strictEqual(w.els.viewLogin._cls.has('rh-resuming'), false, '확인 중 표시는 걷히고 로그인 칸이 보인다');
  const note = w.els.loginResumeNote;
  assert.ok(note, '이유 자리');
  const text = note.textContent + ' ' + (note.children || []).map((c) => c.textContent).join(' ');
  assert.ok(text.includes(REASON), '★ 쉬운 한국어 이유: ' + text);
  assert.strictEqual(w.ls.getItem('iad_reviewer_user'), null, '★ 저장된 신원 지움(홈·공고가 로그인된 척하지 않게)');
  assert.strictEqual(w.ls.getItem('rapp_reviewer_auth'), null, '같은 번호의 공용 기록도 지움');
  assert.strictEqual(w.els.loginName.value, '김예시', '이름 칸 채움');
  assert.strictEqual(w.els.loginPhone.value, '00000000', '번호 칸 채움');
});

test('M3-7 거절이어도 다른 사람의 공용 기록은 지우지 않는다 · 관리자 홈 탭은 아무것도 지우지 않고 로그인 화면에 남는다(결정 246·417)', async () => {
  const other = { name: '이타계', phone8: '11112222', reviewerToken: 'x', expAt: Date.now() + 5 * H };
  const w = homeWorld({ user: STALE_USER(), rapp: other, fetchPlan: [resp.reject()] });
  await w.run('initPage()');
  assert.deepStrictEqual(w.raw(), other, '★ 다른 탭의 다른 사람 로그인은 그대로');
  const preview = { ...STALE_USER(), adminPreview: true };
  const p = homeWorld({ ssKeys: { iad_reviewer_home_session: JSON.stringify(preview) }, user: { name: '다른이', phone8: '99999999', reviewerToken: jwt(Date.now() + H) }, fetchPlan: [resp.reject()] });
  const ok = await p.run('initPage()');
  assert.strictEqual(ok, false);
  assert.strictEqual(p.log.shown.length, 0);
  assert.ok(p.ss.getItem('iad_reviewer_home_session'), '탭 한정 신원 그대로');
  assert.ok(p.ls.getItem('iad_reviewer_user'), '같은 기기의 다른 리뷰어 신원은 그대로');
  assert.strictEqual(p.els.loginName.value, '', '관리자 미리보기의 신원을 칸에 채우지 않는다');
});

/* ───────── L8 — 다시 온 리뷰어에게 로그인 칸이 깜빡이지 않는다 ───────── */
test('L8-1 저장된 신원 + 낡은 열쇠: 갱신을 기다리는 동안 로그인 칸 대신 「확인 중」(rh-resuming) → 성공하면 바로 홈', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const w = homeWorld({ user: STALE_USER(), fetchPlan: [() => gate] });
  const p = w.run('initPage()');
  await settle();
  assert.strictEqual(w.els.viewLogin._cls.has('rh-resuming'), true, '★ 기다리는 동안 로그인 칸이 아니라 확인 중 상태');
  assert.strictEqual(w.log.shown.length, 0);
  const note = w.els.loginResumeNote;
  assert.ok(note && /확인/.test(note.textContent), '확인 중 안내 글: ' + (note && note.textContent));
  release(resp.ok(jwt(Date.now() + 12 * H)));
  assert.strictEqual(await p, true);
  assert.strictEqual(w.log.shown.length, 1);
  assert.strictEqual(w.els.viewLogin._cls.has('rh-resuming'), false);
  assert.ok(w.shared(), '갱신 성공 → 공용 기록은 새 열쇠로 유효');
  assert.ok(w.raw().expAt - Date.now() > 11.9 * H, '새 열쇠의 진짜 만료(≈12시간)');
});

test('L8-2 갱신이 15초를 넘기면(시간 초과) 홈을 연다 · 열쇠가 아직 새것이면 기다리지도 않는다 · 저장된 신원이 없으면 바로 로그인 화면', async () => {
  const w = homeWorld({ user: STALE_USER(), fetchPlan: [(init) => new Promise((_, rej) => { init.signal.onabort = null; w.__rej = rej; })] });
  const p = w.run('initPage()');
  await settle();
  assert.strictEqual(w.log.timers.length > 0 && w.log.timers[0].ms, 15000, '15초 제한(결정 359) 그대로');
  assert.strictEqual(w.els.viewLogin._cls.has('rh-resuming'), true);
  w.resolveTimers(); w.__rej(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  assert.strictEqual(await p, true, '시간 초과 = 거절 아님 → 홈');
  assert.strictEqual(w.shared(), null, '낡은 열쇠를 유효로 적지 않음');

  const fresh = homeWorld({ user: { ...STALE_USER(), reviewerToken: jwt(Date.now() + 5 * H) } });
  assert.strictEqual(await fresh.run('initPage()'), true);
  assert.strictEqual(fresh.log.fetches.length, 0, '새 열쇠는 갱신 요청 0');
  assert.strictEqual(fresh.els.viewLogin._cls.has('rh-resuming'), false, '깜빡임 표시도 없다');

  const none = homeWorld();
  assert.strictEqual(await none.run('initPage()'), false);
  assert.strictEqual(none.els.viewLogin._cls.has('rh-resuming'), false, '신원 없음 = 종전처럼 바로 로그인 화면');
  assert.strictEqual(none.els.viewLogin.style.display, '');
});

/* ───────── L1 — 공고 화면 조용한 다시 로그인 ───────── */
function campWorld({ user, fetchPlan = [], ssKeys, rapp } = {}) {
  const ls = store(), ss = store();
  if (user) ls.setItem('iad_reviewer_user', JSON.stringify(user));
  if (rapp) ls.setItem('rapp_reviewer_auth', JSON.stringify(rapp));
  Object.entries(ssKeys || {}).forEach(([k, v]) => ss.setItem(k, v));
  const el = (id) => ({ id, value: '', textContent: '', style: { display: '' } });
  const els = { liName: el('liName'), liPhone: el('liPhone'), loginSheet: el('loginSheet'), liMsg: Object.assign(el('liMsg'), { style: { display: 'none' } }), toast: el('toast') };
  const log = { toasts: [], fetches: [], opened: 0, after: 0 };
  const plan = fetchPlan.slice();
  const sb = {
    console, JSON, String, Number, Date, Promise, encodeURIComponent, setTimeout, clearTimeout,
    localStorage: ls, sessionStorage: ss, API_BASE_URL: 'http://api.test', CAMP_ID: 'c1',
    document: { getElementById: (id) => els[id] || null },
    toast: (m) => { log.toasts.push(m); els.toast.textContent = m; els.toast.style.display = 'block'; }, _sheetOpen: (id) => { log.opened++; els[id].style.display = 'flex'; }, _sheetClose: (id) => { els[id].style.display = 'none'; },
    _CAMP_MSG_SERVER: '서버에 일시적인 문제가 있어요. 잠시 후 다시 시도해 주세요.',
    _campFetch: async (url, opts, o) => {
      log.fetches.push({ url, o });
      const nx = plan.shift();
      if (nx instanceof Error) throw nx;
      if (typeof nx === 'function') return nx();
      return nx;
    },
    _campTempFail: (r) => !r || r.bad || (!r.ok && r.status >= 500),
    _campErrText: () => '인터넷 연결이 불안정해요. 잠시 후 다시 시도해 주세요.',
  };
  vm.createContext(sb);
  vm.runInContext('var _afterLogin = null; const _REVIEWER_AUTH_STORAGE_KEY = "rapp_reviewer_auth";\n'
    + ['_getReviewerSessionStore', '_getReviewerSession', '_prepareReviewerLocalSession'].map((n) => fn(API, n)).join('\n')
    + ['$', 'getSession', 'saveSession', '_storedReviewerIdentity', '_silentReloginStart', '_silentRelogin', 'needLogin', 'hideSheet', '_liMsg']
      .map((n) => fn(CSCRIPT, n)).join('\n'), sb);
  return { sb, ls, ss, els, log, run: (c) => vm.runInContext(c, sb), raw: () => JSON.parse(ls.getItem('rapp_reviewer_auth') || 'null') };
}
const campOk = (tok = jwt(Date.now() + 12 * H)) => ({ ok: true, status: 200, headers: {}, j: { ok: true, name: '김예시', phone: '010-0000-0000', reviewerToken: tok }, bad: false });
const campReject = (error = NOT_REG) => ({ ok: true, status: 200, headers: {}, j: { ok: false, error, field: 'name' }, bad: false });
const campDown = () => ({ ok: false, status: 502, headers: {}, j: {}, bad: true });
const DEVICE_USER = () => ({ name: '김예시', phone: '010-0000-0000', phone8: '00000000', reviewerToken: jwt(Date.now() - 3 * H), loginAt: Date.now() - 30 * H });

test('L1-1 기기에 저장된 이름·번호가 있으면 본인 확인 창 대신 조용히 한 번 확인 → 성공하면 창 없이 하려던 동작을 이어서 한 번', async () => {
  const w = campWorld({ user: DEVICE_USER(), fetchPlan: [campOk()] });
  assert.strictEqual(w.run('getSession()'), null, '낡은 상태: 공용 로그인 없음');
  w.run('needLogin(() => { globalThis.__after = (globalThis.__after||0) + 1; })');
  assert.strictEqual(w.log.opened, 0, '★ 창을 바로 열지 않는다');
  await settle();
  assert.strictEqual(w.log.fetches.length, 1, '확인 요청 1번');
  const u = new URL(w.log.fetches[0].url);
  assert.strictEqual(u.pathname, '/api/reviewer/verify');
  assert.strictEqual(u.searchParams.get('phone8'), '00000000');
  assert.strictEqual(u.searchParams.get('name'), '김예시');
  assert.ok(!w.log.fetches[0].o || !w.log.fetches[0].o.timeoutMs || w.log.fetches[0].o.timeoutMs === 15000, '15초(홈·공고 공통) 제한');
  assert.strictEqual(w.log.opened, 0, '성공하면 창은 한 번도 안 뜬다');
  assert.deepStrictEqual(w.log.toasts, ['로그인 정보를 확인하고 있어요…'], '기다리는 동안 한 줄 안내');
  assert.strictEqual(w.els.toast.style.display, 'none', '끝나면 안내를 걷는다');
  assert.strictEqual(w.run('globalThis.__after'), 1, '이어서 한 번');
  assert.ok(w.run('getSession()'), '공용 로그인이 기존 쓰기 함수(saveSession)로 적혔다');
  assert.ok(w.raw().expAt > Date.now() + 11 * H);
});

test('L1-2 조용한 확인이 거절·끊김·서버 오류로 끝나면 그제서야 창 — 마지막 이름·번호 칸 채움 + 안내는 창 안에', async () => {
  for (const [k, r, expectMsg] of [
    ['reject', campReject(), NOT_REG],
    ['5xx', campDown(), '서버에 일시적인 문제가 있어요. 잠시 후 다시 시도해 주세요.'],
    ['net', new Error('x'), '인터넷 연결이 불안정해요. 잠시 후 다시 시도해 주세요.'],
  ]) {
    const w = campWorld({ user: DEVICE_USER(), fetchPlan: [r] });
    w.run('needLogin(() => {})');
    await settle();
    assert.strictEqual(w.log.opened, 1, k + ': 창이 뜬다');
    assert.strictEqual(w.els.liName.value, '김예시', k + ': 이름 채움');
    assert.strictEqual(w.els.liPhone.value, '00000000', k + ': 번호 채움');
    assert.strictEqual(w.els.liMsg.textContent, expectMsg, k + ': 창 안 안내');
    assert.strictEqual(w.els.toast.style.display, 'none', k + ': 기다림 안내가 창의 [취소]를 덮지 않는다');
    assert.strictEqual(w.run('getSession()'), null, k + ': 로그인 안 됨');
    // 같은 화면에서 또 필요하면 조용한 확인을 되풀이하지 않고 곧장 창(실패를 되풀이하며 기다리게 하지 않는다)
    w.run('hideSheet()'); w.run('needLogin(() => {})');
    assert.strictEqual(w.log.fetches.length, 1, k + ': 두 번째는 요청 0');
    assert.strictEqual(w.log.opened, 2, k + ': 곧장 창');
    assert.strictEqual(w.els.liName.value, '김예시');
  }
});

test('L1-3 확인 중에 또 눌러도 요청은 1번 · 성공 직후 곧바로 다시 필요해지면(서버가 또 거절) 조용한 확인을 되풀이하지 않고 창', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  const w = campWorld({ user: DEVICE_USER(), fetchPlan: [() => gate] });
  w.run('needLogin(() => { globalThis.__a = (globalThis.__a||0) + 1; })');
  w.run('needLogin(() => { globalThis.__a = (globalThis.__a||0) + 10; })');
  await settle();
  assert.strictEqual(w.log.fetches.length, 1, '진행 중에는 요청을 더 만들지 않는다');
  assert.strictEqual(w.log.opened, 0);
  release(campOk());
  await settle();
  assert.strictEqual(w.run('globalThis.__a'), 10, '마지막으로 누른 동작을 이어서 한 번');
  w.ss.removeItem('x'); w.ls.removeItem('rapp_reviewer_auth');   // 서버가 방금 받은 열쇠를 또 거절하는 상황
  w.run('needLogin(() => {})');
  assert.strictEqual(w.log.fetches.length, 1, '★ 무한 되풀이 없음');
  assert.strictEqual(w.log.opened, 1, '창');
});

test('L1-4 저장된 신원이 없거나 관리자 홈 탭이면 조용한 확인을 하지 않고 종전처럼 곧장 창', async () => {
  const none = campWorld({});
  none.run('needLogin(() => {})');
  assert.strictEqual(none.log.opened, 1, '신원 없음 = 곧장 창(동기)');
  assert.strictEqual(none.log.fetches.length, 0);
  const preview = campWorld({ user: DEVICE_USER(), ssKeys: { iad_reviewer_home_session: JSON.stringify({ ...DEVICE_USER(), adminPreview: true }) }, fetchPlan: [campOk()] });
  preview.run('needLogin(() => {})');
  assert.strictEqual(preview.log.opened, 1, '★ 관리자 홈 탭 = 곧장 창(미리보기가 실제 로그인으로 번지지 않게)');
  assert.strictEqual(preview.log.fetches.length, 0);
  assert.strictEqual(preview.raw(), null);
  const tabAuth = campWorld({ user: DEVICE_USER(), ssKeys: { rapp_reviewer_auth: '' }, fetchPlan: [campOk()] });
  tabAuth.run('needLogin(() => {})');
  assert.strictEqual(tabAuth.log.fetches.length, 0, '탭 한정 로그인 칸이 있어도 같음');
  const nophone = campWorld({ user: { name: '김예시' }, fetchPlan: [campOk()] });
  nophone.run('needLogin(() => {})');
  assert.strictEqual(nophone.log.fetches.length, 0, '번호가 없으면 확인하지 않음');
});

/* ───────── 단일 출처 · 쓰기 표면 ───────── */
test('S-1 공용 로그인 기록을 쓰는 곳은 늘지 않았다(홈 syncSearchSession · 공고 saveSession · 등록 화면 _saveAuthSession 각 1곳)', () => {
  const homeScript = INDEX.slice(INDEX.indexOf('리뷰어 홈 JS'));
  assert.strictEqual((homeScript.match(/localStorage\.setItem\(\s*(REVIEWER_AUTH_KEY|["']rapp_reviewer_auth["'])/g) || []).length, 1, '홈');
  assert.strictEqual((homeScript.match(/sessionStorage\.setItem\(\s*(REVIEWER_AUTH_KEY|["']rapp_reviewer_auth["'])/g) || []).length, 1, '홈(관리자 탭)');
  assert.strictEqual((CAMP.match(/setItem\(\s*['"]rapp_reviewer_auth['"]/g) || []).length, 1, '공고');
  assert.strictEqual((fn(CSCRIPT, '_silentRelogin').match(/saveSession\(/g) || []).length, 1, '조용한 확인은 기존 saveSession 을 태운다');
  assert.ok(!/setItem\(/.test(fn(CSCRIPT, '_silentRelogin') + fn(CSCRIPT, '_silentReloginStart')), '조용한 확인이 직접 저장하지 않는다');
});

test('M3-8 홈 내정보 불러오기는 열쇠가 낡아 거절되면(만료·없음·서명 불일치) 한 번 갱신하고 다시 — 갱신이 끊겼다 돌아온 뒤에도 내정보가 뜬다', () => {
  const lp = fn(INDEX, 'loadInlineProfile');
  assert.match(lp, /REVIEWER_\(SESSION_EXPIRED\|AUTH_REQUIRED\|AUTH_INVALID\)/, '인증 코드 세 가지');
  assert.match(lp, /_refreshReviewerHomeSession\(user\)[\s\S]{0,160}gasGet\(\{ action: "getReviewerProfile"/, '갱신 뒤 같은 요청을 다시');
  assert.strictEqual((lp.match(/_refreshReviewerHomeSession\(/g) || []).length, 1, '한 번만(되풀이 없음)');
  assert.match(lp, /!user\.adminPreview/, '관리자 홈 탭은 갱신으로 일반 로그인 칸을 건드리지 않음');
});

test('S-2 홈이 읽는 곳 — initPage 가 갱신 뒤 거절을 읽는 순서 · 입력칸 HTML 은 JS 로만 안내를 더한다(다른 작업과 겹치지 않게)', () => {
  const ip = fn(INDEX, 'initPage');
  assert.match(ip, /_adoptSharedReviewerLogin\(\);[^\n]*\n\s*let user = getSavedUser\(\);/, '결정 417 순서 그대로');
  assert.match(ip, /_rhLoginResuming\(true/, 'L8');
  assert.match(ip, /lastRejection/, 'M3 거절 읽기');
  assert.match(INDEX, /\.login-resume-note/, '스타일');
});
