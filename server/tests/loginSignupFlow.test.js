'use strict';
/* 결정 449 — 첫 로그인 묶음 D (점검 2026-11-25 M5 · M6 · M7 · L5).
 *
 *   M5 로그인 주소(GET /api/reviewer/verify?phone8=…&name=…)가 서버 접속 기록(morgan combined)에 이름·번호째 남았다
 *      → 접속 기록의 주소 칸에서 phone8·phone·name·holdToken 값을 ***로 가린다(줄 모양은 그대로).
 *   M6 공고 「내 정보를 먼저 등록해주세요」 단추가 홈 첫 탭(/)으로 보냈다 → 타계정과 같은 길(index.html?returnCamp=<id>#my)로,
 *      홈 배너는 본계정 문장 + [등록 후 공고로 돌아가기].
 *   M7 가입 화면: 소득정보 저장을 기다린 뒤 내정보를 그린다 · 저장 실패는 확인을 누를 때까지 남는 안내 ·
 *      주민번호는 정확히 13자리(화면 + 서버 saveIncomeInfo).
 *   L5 말 통일 — 「리뷰어 등록」 · 개발자 말(GAS URL·서버 URL) 제거.
 *
 * 세 화면의 **실제 함수 본문**을 vm 에서 + 서버 서비스·접속 기록기를 실제로 돌린다. 옛 코드는 행동으로 실패한다.
 * 실행: cd server && nice -n 10 node --test tests/loginSignupFlow.test.js
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'login-signup-test-secret';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const CAMP = read('frontend/campaign.html');
const INDEX = read('frontend/index.html');
const SA = read('frontend/js/search-app.js');
const SEARCH_HTML = read('frontend/search.html');
const APP_JS = read('server/src/app.js');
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
/** 함수 본문 그대로(없으면 '' — 옛 코드는 행동 검사에서 실패한다). */
function fn(src, name) {
  let i = src.indexOf('\nfunction ' + name + '(');
  if (i < 0) i = src.indexOf('\nasync function ' + name + '(');
  if (i < 0) return '';
  i += 1;
  return src.slice(i, braceEnd(src, src.indexOf('{', src.indexOf(')', i))) + 1) + '\n';
}
const settle = async (n = 12) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
const el = (id) => ({ id, value: '', checked: false, textContent: '', innerHTML: '', disabled: false, style: { display: '' }, classList: { add() {}, remove() {}, contains: () => false },
  focus() { this.focused = true; }, select() {}, closest() { return null; } });

/* ═════════════ M5 — 접속 기록에 이름·번호가 남지 않는다 ═════════════ */
let accessLog = {}; try { accessLog = require('../src/utils/accessLog'); } catch (_) { /* 옛 코드 — 아래 행동 검사에서 실패 */ }
const createAccessLogger = (...a) => accessLog.createAccessLogger(...a);
const redactAccessLogUrl = (...a) => accessLog.redactAccessLogUrl(...a);

async function logLine(urlPath, headers = {}) {
  const express = require('express');
  const lines = [];
  const app = express();
  app.use(createAccessLogger({ write: (s) => lines.push(s) }));
  app.use((req, res) => res.json({ ok: true }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  await new Promise((resolve, reject) => {
    http.get({ port, path: urlPath, headers: Object.assign({ 'User-Agent': 'ua-test' }, headers) }, (res) => { res.resume(); res.on('end', resolve); }).on('error', reject);
  });
  server.close();
  return lines[0] || '';
}

test('M5-1 로그인 주소의 이름·번호는 접속 기록 한 줄에 ***로 남는다(원래 값은 한 글자도 없다)', async () => {
  const line = await logLine('/api/reviewer/verify?phone8=12345678&name=' + encodeURIComponent('김예시'));
  assert.match(line, /"GET \/api\/reviewer\/verify\?phone8=\*\*\*&name=\*\*\* HTTP\/1\.1" 200 /, '★ 주소는 남고 값만 가려진다: ' + line);
  assert.ok(!line.includes('12345678'), '번호 없음');
  assert.ok(!line.includes('김예시') && !line.includes(encodeURIComponent('김예시')), '이름 없음(원문·퍼센트 인코딩 모두)');
});

test('M5-2 줄 모양은 그대로(combined) · 번호·열쇠가 아닌 쿼리 값은 그대로 남는다', async () => {
  const line = await logLine('/api/campaign/c1/work-detail?phone8=12345678&holdToken=abc.def&view=full&id=c1');
  assert.match(line, /^\S+ - - \[[^\]]+\] "GET \/api\/campaign\/c1\/work-detail\?phone8=\*\*\*&holdToken=\*\*\*&view=full&id=c1 HTTP\/1\.1" 200 \d+ "-" "ua-test"\s*$/, line);
});

test('M5-3 쿼리 없는 요청·가릴 칸 없는 요청은 한 글자도 안 바뀐다 · 대소문자·중복 칸·값 없는 칸', async () => {
  assert.strictEqual(redactAccessLogUrl('/api/health'), '/api/health');
  assert.strictEqual(redactAccessLogUrl('/api/x?id=1&page=2'), '/api/x?id=1&page=2');
  assert.strictEqual(redactAccessLogUrl('/api/x?Phone8=1&NAME=a&name=b&flag&phone8='), '/api/x?Phone8=***&NAME=***&name=***&flag&phone8=***');
  assert.strictEqual(redactAccessLogUrl('/api/x?%6Eame=%ED%99%8D'), '/api/x?%6Eame=***', '키가 퍼센트 인코딩이어도 가린다');
  assert.strictEqual(redactAccessLogUrl(undefined), '-');
});

test('M5-4 서버는 이 기록기 하나만 쓴다(날것 morgan combined 가 다시 들어오지 않는다)', () => {
  assert.match(APP_JS, /app\.use\(createAccessLogger\(\)\)/);
  assert.ok(!/morgan\(\s*['"]combined['"]\s*\)/.test(APP_JS), '★ 날것 morgan(combined)은 주소 전체를 남긴다');
});

/* ═════════════ M6 — 「내 정보를 먼저 등록해주세요」 → 내정보 탭 + 공고 복귀 ═════════════ */
function campWorld(id = 'c1') {
  const left = [];
  const ss = { m: {}, setItem(k, v) { this.m[k] = String(v); }, getItem(k) { return k in this.m ? this.m[k] : null; } };
  const sb = { console, encodeURIComponent, sessionStorage: ss, CAMP_ID: id, _sheetLeave: (u) => left.push(u) };
  vm.createContext(sb);
  vm.runInContext(['_registerInfoUrl', 'goRegisterSub', 'goRegisterSelf'].map((n) => fn(CSCRIPT, n)).join('\n'), sb);
  return { sb, left, run: (c) => vm.runInContext(c, sb) };
}
const MISSING_VIEW = CAMP.slice(CAMP.indexOf('id="vMissing"'), CAMP.indexOf('<!-- 참여 후 -->'));

test('M6-1 미비 안내의 [내 정보 등록하기]는 홈 첫 탭(/)이 아니라 내정보 탭 + 돌아올 공고 길로 간다', () => {
  assert.ok(MISSING_VIEW.length > 100, '미비 안내 화면');
  assert.ok(!/location\.href\s*=\s*'\/'/.test(MISSING_VIEW.split('다음에 할게요')[0]), '★ 홈 첫 탭으로 보내던 길 제거');
  assert.match(MISSING_VIEW, /onclick="goRegisterSelf\(\)"/, '같은 길을 만드는 함수 한 곳');
  const w = campWorld('c1');
  w.run('goRegisterSelf()');
  assert.deepStrictEqual(w.left, ['/index.html?returnCamp=c1&reg=self#my'], '★ 내정보 탭(#my) + 돌아올 공고(returnCamp) + 본계정 표시');
  assert.strictEqual(w.sb.sessionStorage.getItem('sub_return_camp'), 'c1', '타계정과 같은 기록');
  assert.match(fn(CSCRIPT, 'goRegisterSelf'), /_sheetLeave\(|_registerInfoUrl\(/, '창을 연 채 떠나는 길(결정 403)을 같은 함수로');
});

test('M6-2 타계정 길의 주소는 한 글자도 안 바뀐다(결정 063 · campaignSheetBack 이 끝 글자까지 고정)', () => {
  const w = campWorld('c1');
  w.run('goRegisterSub()');
  assert.deepStrictEqual(w.left, ['/index.html?returnCamp=c1#my']);
  const w2 = campWorld('a/b?c');
  w2.run('goRegisterSelf()');
  assert.deepStrictEqual(w2.left, ['/index.html?returnCamp=a%2Fb%3Fc&reg=self#my'], '공고 id 는 인코딩');
});

function bannerWorld(search) {
  const registered = {};
  const btn = { id: 'subReturnGo', onclick: null };
  const bar = { id: '', style: {}, innerHTML: '' };
  const host = { insertBefore: (n) => { registered.bar = n; }, firstChild: null };
  const loc = { search, href: '' };
  const sb = {
    console, URLSearchParams, location: loc, switchTabCalls: [],
    switchTab: (t) => sb.switchTabCalls.push(t),
    document: {
      getElementById: (id) => (id === 'sectionProfile' ? host : id === 'subReturnBanner' ? (registered.bar ? bar : null) : id === 'subReturnGo' ? btn : null),
      createElement: () => bar, body: host,
    },
  };
  vm.createContext(sb);
  vm.runInContext(fn(INDEX, 'showSubReturnBanner'), sb);
  return { sb, bar, btn, loc, registered, run: (c) => vm.runInContext(c, sb) };
}

test('M6-3 홈은 returnCamp 로 열리면 내정보 탭 + 「등록 후 공고로 돌아가기」 — 본계정 문장(reg=self) / 타계정 문장(종전)', () => {
  const self = bannerWorld('?returnCamp=c1&reg=self');
  self.run('showSubReturnBanner()');
  assert.deepStrictEqual(self.sb.switchTabCalls, ['my'], '내정보 탭');
  assert.match(self.bar.innerHTML, /등록 후 공고로 돌아가기/, '★ 단추 글자');
  assert.ok(!/타계정/.test(self.bar.innerHTML), '★ 본계정 문장에 타계정 말이 없다');
  assert.match(self.bar.innerHTML, /내 정보/, '본계정 문장');
  self.btn.onclick();
  assert.strictEqual(self.loc.href, 'campaign.html?id=c1', '같은 사이트 공고로');

  const sub = bannerWorld('?returnCamp=c1');
  sub.run('showSubReturnBanner()');
  assert.match(sub.bar.innerHTML, /타계정을 추가한 뒤 공고로 돌아가면 그 명의로 바로 참여할 수 있어요/, '타계정 문장 종전 그대로');
  assert.match(sub.bar.innerHTML, />공고로 돌아가기</, '타계정 단추 글자 종전 그대로');

  const bad = bannerWorld('?returnCamp=' + encodeURIComponent('//evil.example') + '&reg=self');
  bad.run('showSubReturnBanner()');
  assert.deepStrictEqual(bad.sb.switchTabCalls, [], '형식이 아니면 아무것도 안 한다(오픈 리다이렉트 차단 유지)');
});

/* ═════════════ M7 — 가입 소득정보 ═════════════ */
const MSG_INCOME_FAIL = '소득 정보는 저장하지 못했어요 — 내정보에서 다시 넣어 주세요';
function regWorld({ jumin = '', incomeName = '', post, dest = false } = {}) {
  const els = Object.fromEntries(['regNameInline', 'regPhone1Inline', 'regPhone2Inline', 'regKakaoInline', 'regConsentInline', 'regIncomeNameInline', 'regJuminNoInline', 'btnRegisterInline', 'nameInput', 'loginPhoneInput', 'loginNameInput']
    .map((i) => [i, el(i)]));
  els.regNameInline.value = '최신규'; els.regPhone1Inline.value = '5555'; els.regPhone2Inline.value = '6666';
  els.regKakaoInline.value = 'newbie_01'; els.regConsentInline.checked = true;
  els.regIncomeNameInline.value = incomeName; els.regJuminNoInline.value = jumin;
  const log = { order: [], regErr: [], clears: 0, confirm: 0, alerts: [], replace: [], posts: [], gets: [] };
  let overlay = null;
  const win = {}; win.self = win; win.top = win;
  win.location = { hash: dest ? '#register' : '', search: '', replace: (u) => { log.replace.push(u); log.order.push('replace'); } };
  const sb = {
    console, URLSearchParams, JSON, Promise, String, Number, Date, clearTimeout, clearInterval, encodeURIComponent,
    setTimeout: (f, ms) => setTimeout(f, ms >= 10000 ? 120 : ms),    // 12초 제한을 시험에서 0.12초로(저장 지연 30ms 보다는 길게)
    setInterval: (f, ms) => setInterval(f, Math.min(ms, 5)),
    window: win, location: win.location,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: { getElementById: (id) => (id === '_centerAlertOverlay' ? overlay : els[id] || null) },
    APP_CONFIG: { GAS_WEB_APP_URL: 'http://api.test' },
    gasGet: async (p) => { log.gets.push(p.action); if (p.action === 'verifyReviewer') return { ok: true, name: '최신규', phone8: '55556666', reviewerToken: 'tok-new' }; if (post) return post(p); return { ok: true }; },
    gasPost: async (p) => {
      log.posts.push(p);
      if (p.action === 'registerReviewer') return { ok: true };
      if (p.action === 'saveIncomeInfo') { await new Promise((r) => setTimeout(r, 30)); log.order.push('income-done'); return post ? post(p) : { ok: true }; }
      return { ok: true };
    },
    showToast() {}, _saveAuthSession() {}, _syncReviewerHomeSessionForReturn() {}, _clearRegErr() { log.clears++; }, _switchAuthTab() {}, _showLoginErr() {},
    _showRegErr: (m) => log.regErr.push(m), _showRegConfirm: () => { log.confirm++; },
    _applyLoginUI: () => { log.order.push('applyUI'); }, doSearch: async () => { log.order.push('doSearch'); },
    showCenterAlert: (m) => { log.alerts.push(m); log.order.push('alert'); overlay = { remove() { overlay = null; log.order.push('alert-closed'); } }; },
  };
  vm.createContext(sb);
  vm.runInContext(['_authDoneDest', '_authDoneLeave', '_saveRegisterIncome', '_regIncomeFailNotice', '_doRegister', '_submitRegister'].map((n) => fn(SA, n)).join(''), sb);
  return { sb, els, log, run: (c) => vm.runInContext(c, sb), closeAlert: () => overlay && overlay.remove(), hasAlert: () => !!overlay };
}

test('M7-1 주민번호는 정확히 13자리일 때만 — 6자리·12자리는 가입 확인으로 가지 않고 안내(칸에 초점)', async () => {
  for (const bad of ['900101', '900101-123456', '9001011']) {
    const w = regWorld({ jumin: bad });
    await w.run('_doRegister()');
    assert.strictEqual(w.log.confirm, 0, '확인 창으로 가지 않는다: ' + bad);
    assert.match(w.log.regErr.join('|'), /주민번호는 숫자 13자리/, '★ 쉬운 안내: ' + bad);
    assert.strictEqual(w.els.regJuminNoInline.focused, true, '칸에 초점');
  }
  for (const good of ['', '900101-1234567', '9001011234567']) {
    const w = regWorld({ jumin: good });
    await w.run('_doRegister()');
    assert.strictEqual(w.log.confirm, 1, '비워 두거나 13자리면 그대로 확인 창: ' + good);
    assert.ok(w.log.clears >= 1, '앞 시도의 안내를 지우고 시작(고쳐 다시 눌렀는데 빨간 안내가 남지 않게)');
    assert.deepStrictEqual(w.log.regErr, []);
  }
});

test('M7-2 내정보(로그인 완료 화면)는 소득정보 저장이 끝난 뒤에 그린다 — 저장 요청보다 조회가 먼저 나가지 않는다', async () => {
  const w = regWorld({ incomeName: '최신규', jumin: '900101-1234567' });
  await w.run('_submitRegister("최신규", "01055556666", "5555", "6666", "newbie_01")');
  assert.deepStrictEqual(w.log.order, ['income-done', 'applyUI', 'doSearch'], '★ 저장 → 내정보 그림');
  const saved = w.log.posts.find((p) => p.action === 'saveIncomeInfo');
  assert.deepStrictEqual([saved.phone8, saved.incomeName, saved.jumin], ['55556666', '최신규', '9001011234567']);
  assert.strictEqual(w.log.alerts.length, 0, '성공하면 안내 없음');
});

test('M7-3 소득정보를 안 넣은 가입은 기다림 0 · 저장 요청 0 (종전 그대로)', async () => {
  const w = regWorld();
  await w.run('_submitRegister("최신규", "01055556666", "5555", "6666", "newbie_01")');
  assert.deepStrictEqual(w.log.order, ['applyUI', 'doSearch']);
  assert.ok(!w.log.posts.some((p) => p.action === 'saveIncomeInfo'));
});

test('M7-4 저장 실패는 확인을 누를 때까지 화면에 남는 안내 — 서버 거절·끊김·시간 초과 모두(콘솔에만 남기지 않는다)', async () => {
  const cases = {
    '서버 거절': () => ({ ok: false, error: '주민번호는 숫자 13자리로 입력해 주세요.' }),
    '끊김': () => { throw new Error('Failed to fetch'); },
    '시간 초과': () => new Promise(() => {}),
  };
  for (const [label, post] of Object.entries(cases)) {
    const w = regWorld({ incomeName: '최신규', jumin: '9001011234567', post });
    const done = w.run('_submitRegister("최신규", "01055556666", "5555", "6666", "newbie_01")');
    await new Promise((r) => setTimeout(r, 350));
    assert.strictEqual(w.log.alerts.length, 1, label + ' — 안내 한 번');
    assert.ok(w.log.alerts[0].includes(MSG_INCOME_FAIL), label + ' — 문장: ' + w.log.alerts[0]);
    assert.strictEqual(w.hasAlert(), true, label + ' — ★ 확인을 누를 때까지 남는다(저절로 안 사라짐)');
    assert.ok(!w.log.order.includes('doSearch'), label + ' — 안내를 읽기 전에 다음 화면으로 넘어가지 않는다');
    w.closeAlert();
    await done;
    assert.deepStrictEqual(w.log.order.slice(-2), ['alert-closed', 'doSearch'], label + ' — 확인 뒤에 계속');
  }
  // 곧 떠나는 길(등록 화면 → 홈/공고)에서도 안내를 읽고 나서 떠난다
  const w = regWorld({ incomeName: '최신규', jumin: '9001011234567', post: () => ({ ok: false }), dest: true });
  const done = w.run('_submitRegister("최신규", "01055556666", "5555", "6666", "newbie_01")');
  await new Promise((r) => setTimeout(r, 350));
  assert.deepStrictEqual(w.log.replace, [], '★ 안내를 확인하기 전에는 떠나지 않는다');
  w.closeAlert(); await done;
  assert.deepStrictEqual(w.log.replace, ['/'], '확인 뒤 홈으로');
});

test('M7-5 서버 saveIncomeInfo — 주민번호는 숫자 13자리만 저장, 아니면 한국어 업무 오류 + 쓰기 0 (6자리를 조용히 저장하지 않는다)', async () => {
  const pool = require('../src/db/pool');
  const reviewerService = require('../src/services/reviewer.service');
  require('../src/services/reviewerIdentityCards.service').syncOwnerCardsSoon = () => {};
  const orig = pool.query;
  const queries = [];
  pool.query = async (sql, params = []) => { queries.push({ sql: String(sql), params }); return { rows: [{ id: 'r1' }], rowCount: 1 }; };
  try {
    for (const bad of ['900101', '900101-12345', '90010112345678', '9001011234']) {
      queries.length = 0;
      const r = await reviewerService.handleReviewerProfile({ action: 'saveIncomeInfo', phone8: '55556666', incomeName: '최신규', residentNum: bad });
      assert.strictEqual(r.ok, false, '거절: ' + bad);
      assert.match(r.error, /주민번호는 숫자 13자리/, '쉬운 한국어: ' + bad);
      assert.ok(!queries.some((q) => /UPDATE reviewers/.test(q.sql)), '★ 쓰기 0: ' + bad);
    }
    queries.length = 0;
    const jumin = await reviewerService.handleReviewerProfile({ action: 'saveIncomeInfo', phone8: '55556666', incomeName: '최신규', jumin: '900101-1234567' });
    assert.strictEqual(jumin.ok, true);
    const upd = queries.find((q) => /UPDATE reviewers SET[\s\S]*resident_num/.test(q.sql));
    assert.ok(upd, '13자리는 저장');
    assert.deepStrictEqual([upd.params[0], upd.params[1]], ['최신규', '9001011234567'], '숫자만 저장');
    queries.length = 0;
    const nameOnly = await reviewerService.handleReviewerProfile({ action: 'saveIncomeInfo', phone8: '55556666', incomeName: '최신규' });
    assert.strictEqual(nameOnly.ok, true, '주민번호를 안 보내면(이름만) 종전 그대로');
    assert.ok(queries.some((q) => /UPDATE reviewers SET/.test(q.sql)));
  } finally { pool.query = orig; }
});

test('M7-6 서버에서 resident_num 을 쓰는 곳은 saveIncomeInfo 한 곳뿐이다(규칙이 한 곳에서만 지켜지면 되도록)', () => {
  const { execSync } = require('child_process');
  const out = execSync(`grep -rn "resident_num *=" src --include=*.js || true`, { cwd: path.join(ROOT, 'server'), encoding: 'utf8' });
  const writers = out.split('\n').filter((l) => /resident_num\s*=\s*COALESCE/.test(l));
  assert.strictEqual(writers.length, 1, '쓰는 곳:\n' + out);
  assert.match(writers[0], /reviewer\.service\.js/);
});

/* ═════════════ L5 — 말 통일 ═════════════ */
test('L5-1 홈 가입 링크는 「리뷰어 등록하기」(회사 내부 이름 「인애드」 없음)', () => {
  assert.match(INDEX, /처음이신가요\? <a href="\/search#register">리뷰어 등록하기 →<\/a>/);
  assert.ok(!/인애드 등록/.test(INDEX.replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '')), '홈에 「인애드 등록」 없음');
});

test('L5-2 서버 미가입 안내는 「먼저 리뷰어 등록을 해 주세요」 · 「회원가입」 없음 · 앞 문장은 그대로(다른 가드가 읽는다)', async () => {
  const pool = require('../src/db/pool');
  const { verifyReviewer } = require('../src/services/reviewer.service');
  const orig = pool.query;
  pool.query = async () => ({ rows: [], rowCount: 0 });
  try {
    const r = await verifyReviewer('최없음', '99998888');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, '가입되지 않은 정보입니다. 이름과 전화번호를 확인하시거나, 먼저 리뷰어 등록을 해 주세요.');
    assert.ok(!/회원가입/.test(r.error));
  } finally { pool.query = orig; }
  assert.ok(!/회원가입/.test(fs.readFileSync(path.join(ROOT, 'server/src/services/reviewer.service.js'), 'utf8').replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '')), '서버 코드(주석 제외)에 「회원가입」 없음');
});

test('L5-3 리뷰어 화면에 개발자 말(GAS URL·서버 URL)이 없다 — 로그인·등록 두 곳은 「잠시 후 다시 시도해 주세요」', () => {
  for (const name of ['_doLoginDirect', '_doRegister']) {
    const body = fn(SA, name);
    assert.ok(body.length > 100, name);
    assert.ok(!/GAS URL|서버 URL/.test(body.replace(/\/\/[^\n]*/g, '')), name + ' 에 개발자 말 없음');
    assert.match(body, /잠시 후 다시 시도해 주세요/, name);
  }
});

test('L5-4 제출 화면 탭·링크 이름은 「리뷰어 등록」 하나 (search.html)', () => {
  assert.match(SEARCH_HTML, /fa-user-plus"><\/i> 리뷰어 등록\n/);
  assert.match(SEARCH_HTML, /리뷰어 등록하기 →/);
  const visible = SEARCH_HTML.replace(/<!--[\s\S]*?-->/g, '').replace(/<script[\s\S]*?<\/script>/g, '');
  assert.ok(!/회원가입|인애드 등록/.test(visible), '화면에 보이는 글에 「회원가입」·「인애드 등록」 없음');
});

test('?v= — search-app.js 새 판을 받게 올렸다(login-signup · 20261202)', () => {
  const v = /js\/search-app\.js\?v=(\d{8})-([\w-]+)/.exec(SEARCH_HTML);
  assert.ok(v && v[1] >= '20261202' && /login-signup/.test(v[2]), v && v[0]);
});
