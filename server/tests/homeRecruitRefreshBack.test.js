/**
 * homeRecruitRefreshBack.test.js — 결정 434 회귀가드 (모집안내 점검 M1 · L7)
 *
 *   M1a 리뷰어 홈 모집 목록은 화면으로 「돌아오면」 다시 받는다 — 저장된 화면 복원(pageshow persisted · 휴대폰 [뒤로])과
 *       30초 넘게 가려졌다가 다시 보일 때(visibilitychange). 짧게 가렸다 오면 안 받는다 · 겹쳐 와도 한 번 ·
 *       (결정 470: 옛 신청칸을 걷어 「신청칸에 쓰는 중이면 안 받는다」 보류도 없앴다) · 재참여 대기(재참여 조회)도 다시 묻는다 · 실패하면 보던 목록 그대로(결정 359) ·
 *       받는 동안 목록을 비우지 않고 보던 자리(스크롤)도 그대로.
 *   M1b 공고 화면 위쪽 ← = 리뷰어 홈·공유 목록에서 들어왔으면 그 칸으로 되돌아간다(history.go · 기록 칸 0 · 보던 자리) ·
 *       아니면(바로 연 링크·다른 사이트·기록 없음) 홈을 replace(새 칸 0). 규칙은 도우미 RhSheetBack.back 한 곳(결정 413 규칙 5 와 같은 판단).
 *   L7  카드의 시각 글자(🕑 13:10~21:10 · 「…까지 제출」 · 오픈 안내 · 재참여 가능일)는 휴대폰 시간대와 상관없이 한국 시간.
 *
 * VM 검사는 항상 돈다(진짜 파일의 진짜 함수). 브라우저 검사는 Playwright 가 있을 때만(없으면 skip 으로 드러낸다).
 * 실행: cd server && node --test tests/homeRecruitRefreshBack.test.js
 */
'use strict';
process.env.TZ = 'America/Los_Angeles';   // L7 — 휴대폰 시간대가 한국이 아닌 경우(이 파일의 모든 Date 가 LA 기준)
const nodeTest = require('node:test');
const { rhSlowSrc } = require('./helpers/rhSlowSandbox');   // 결정 498 — 늦음 안내 도우미(실물)
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');

const FRONT = path.resolve(__dirname, '..', '..', 'frontend');
const read = (f) => fs.readFileSync(path.join(FRONT, f), 'utf8');
const CARDS = read('js/campaign-cards.js');
const HELPER = read('js/reviewer-sheet-back.js');
const HOME = read('index.html');
const CAMP = read('campaign.html');

let pw = null;
try { pw = require(process.env.PLAYWRIGHT_MODULE || 'playwright'); } catch (e) { if (process.env.PLAYWRIGHT_MODULE) throw e; }
const test = (name, fn) => nodeTest(name, { skip: !pw && !name.startsWith('VM ') ? 'Playwright unavailable; set PLAYWRIGHT_MODULE' : false }, fn);

/** 함수 하나를 통째로(앞의 async 포함) — 따옴표·주석 안의 중괄호는 세지 않는다. */
function grab(src, name) {
  let i = src.indexOf('function ' + name + '(');
  assert.ok(i >= 0, '함수 없음: ' + name);
  if (src.slice(i - 6, i) === 'async ') i -= 6;
  let depth = 0, k = src.indexOf('{', src.indexOf(')', i));
  for (; k < src.length; k++) {
    const c = src[k];
    if (c === "'" || c === '"' || c === '`') { const q = c; for (k++; k < src.length && src[k] !== q; k++) if (src[k] === '\\') k++; continue; }
    if (c === '/' && src[k + 1] === '/') { k = src.indexOf('\n', k); continue; }
    if (c === '/' && src[k + 1] === '*') { k = src.indexOf('*/', k) + 1; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (!depth) return src.slice(i, k + 1); }
  }
  throw new Error('중괄호 불균형: ' + name);
}

// ───────────────────────── L7 — 카드 시각 글자 = 한국 시간 ─────────────────────────
function cardsWorld() {
  const sb = { console, Date, JSON, Math, Object, Array, String, Number, isNaN, isFinite, encodeURIComponent, Promise, setTimeout, clearTimeout, setInterval, clearInterval };
  sb.window = sb;
  sb.document = { getElementById: () => ({}), createElement: () => ({ style: {} }), head: { appendChild() {} }, body: { appendChild() {}, contains: () => false }, addEventListener() {}, querySelectorAll: () => [] };
  sb.sessionStorage = { getItem: () => null, setItem() {} };
  sb.localStorage = { getItem: () => null, setItem() {} };
  vm.createContext(sb);
  vm.runInContext(CARDS, sb);
  return sb.CampCards;
}
const KST = (s) => new Date(s + '+09:00').toISOString();   // '2026-11-28T13:10' (한국 시각) → ISO(Z)

test('VM L7 이 시험은 휴대폰 시간대가 한국이 아닌 상태에서 돈다(LA)', () => {
  assert.notStrictEqual(new Date(KST('2026-11-28T13:10')).getHours(), 13, 'TZ=America/Los_Angeles 가 먹어야 의미가 있다');
});

test('VM L7 _fmtHM — 휴대폰이 LA 시간대여도 한국 시각(13:10 · 21:10 · 00:00)', () => {
  const C = cardsWorld();
  assert.strictEqual(C._fmtHM(KST('2026-11-28T13:10')), '13:10');
  assert.strictEqual(C._fmtHM(KST('2026-11-28T21:10')), '21:10');
  assert.strictEqual(C._fmtHM(KST('2026-11-29T00:00')), '00:00');
  assert.strictEqual(C._fmtHM(''), '');
});

test('VM L7 오픈 안내 — 같은 날/다음 날·요일도 한국 날짜로 가른다', () => {
  const C = cardsWorld();
  C.setServerNow(KST('2026-11-28T18:00'));   // 한국 11/28(토) 18:00 = LA 11/28 01:00
  // 한국 11/29(일) 08:00 — LA 로는 「같은 날 15:00」 이라 종전엔 「매일 15:00 오픈」
  assert.strictEqual(C._fmtOpenLabel(KST('2026-11-29T08:00')), '11/29(일) 08:00 오픈');
  assert.strictEqual(C._fmtOpenLabel(KST('2026-11-28T20:30')), '매일 20:30 오픈');
  assert.strictEqual(C._fmtOpenLabel(KST('2026-11-30T00:00')), '11/30(월) 오픈', '자정 오픈은 시각 생략');
});

test('VM L7 카드 — 🕑 시간창 · 「진행 중인 분은 …까지 제출」 · 재참여 가능일이 한국 시간', () => {
  const C = cardsWorld();
  C.setServerNow(KST('2026-11-28T18:00'));
  const base = { id: 'c1', title: '가짜', participation_mode: true, status: 'active', work_kind: 'review', opensAt: KST('2026-11-28T13:10'), closesAt: KST('2026-11-28T21:10') };
  const open = C.cardHtml(Object.assign({}, base, { state: 'open', cutoffAt: KST('2026-11-28T21:00') }));
  assert.match(open, /13:10~21:10/, '시간창이 한국 시각');
  const cut = C.cardHtml(Object.assign({}, base, { state: 'cutoff' }));
  assert.match(cut, /진행 중인 분은 21:10까지 제출/);
  // 재참여 가능일 — 한국 12/2(수) 00:30 은 LA 로는 12/1(화)
  const rep = C.cardHtml(Object.assign({}, base, { state: 'open', repurchase: { accounts: [{ status: 'locked', type: 'main', availableFrom: KST('2026-12-02T00:30') }] } }));
  assert.match(rep, /12\/2\(수\) 재참여 가능/);
});

test('VM L7 campaign-cards.js 의 화면 글자 함수에 기기 시간대 getHours·getDate·getDay·getMonth 가 남지 않는다', () => {
  for (const fn of ['_fmtHM', '_fmtOpenWhen', '_fmtDateKo', '_sourceOrderDeletedHtml']) {
    const body = grab(CARDS, fn);
    assert.doesNotMatch(body, /\.get(Hours|Minutes|Date|Day|Month|FullYear)\(\)/, fn + ' 은 한국 시간 조각(_kst)으로 그린다');
  }
});

// ───────────────────────── M1b — 도우미 RhSheetBack.back ─────────────────────────
/** 가짜 브라우저: 기록 칸 · 비동기 go · popstate · 다른 문서로 가면 「떠남」 */
function backWorld({ referrer = '', entries = ['http://s.test/'], here = 'http://s.test/campaign.html?id=c1', depth = 0 } = {}) {
  const log = { go: [], replace: [], assign: [], left: null };
  const timers = [];
  const hist = { stack: entries.concat([here]).map((u, i, a) => ({ url: u, state: i === a.length - 1 && depth ? { rhSheetDepth: depth } : null })), idx: entries.length };
  const listeners = {};
  const w = {
    document: { referrer },
    location: { href: here, origin: new URL(here).origin, replace(u) { log.replace.push(u); log.left = log.left || 'replace:' + u; }, assign(u) { log.assign.push(u); log.left = log.left || 'assign:' + u; } },
    history: {
      get length() { return hist.stack.length; },
      get state() { return hist.stack[hist.idx].state; },
      pushState(st, _t, u) { hist.stack.splice(hist.idx + 1); hist.stack.push({ url: u, state: st }); hist.idx++; },
      replaceState(st) { hist.stack[hist.idx].state = st; },
      go(n) { log.go.push(n); const to = hist.idx + n; if (to >= 0 && to < hist.stack.length) { hist.idx = to; log.left = log.left || 'go:' + hist.stack[to].url; } },
      back() { this.go(-1); },
    },
    setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; },
    clearTimeout(id) { if (timers[id - 1]) timers[id - 1].fn = null; },
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    URL,
  };
  w.window = w;
  vm.createContext(w);
  vm.runInContext(HELPER, w);
  const fire = (t, e) => (listeners[t] || []).forEach(fn => fn(e || {}));
  const runTimers = (ms) => timers.forEach(t => { if (t.fn && t.ms <= ms) { const f = t.fn; t.fn = null; f(); } });
  return { w, log, fire, runTimers, hist };
}
const LIST_FROM = /^\/(index(\.html)?|recruit(\.html)?)?$/;

test('VM M1b 도우미 back — 홈에서 들어왔으면 history.go(-1) (새 칸 0 · replace 0)', () => {
  const { w, log } = backWorld({ referrer: 'http://s.test/' });
  assert.strictEqual(typeof w.RhSheetBack.back, 'function', '도우미에 back(fallback, from) 이 있어야 한다');
  w.RhSheetBack.back('/', LIST_FROM);
  assert.deepStrictEqual(log.go, [-1]);
  assert.deepStrictEqual(log.replace, []);
  assert.deepStrictEqual(log.assign, []);
});

test('VM M1b 도우미 back — 공유 목록(/recruit · /recruit.html)에서 들어왔으면 그 칸으로', () => {
  for (const ref of ['http://s.test/recruit', 'http://s.test/recruit.html?kind=blog', 'http://s.test/index.html#review']) {
    const { w, log } = backWorld({ referrer: ref, entries: [ref] });
    w.RhSheetBack.back('/', LIST_FROM);
    assert.deepStrictEqual(log.go, [-1], ref);
  }
});

test('VM M1b 도우미 back — 바로 연 링크·다른 사이트·다른 화면·기록 없음 = 홈을 replace(새 칸 0)', () => {
  const cases = [
    { referrer: '', entries: [] },                                        // 카톡 링크로 바로 엶(기록 1칸)
    { referrer: '', entries: ['http://other.test/'] },                   // referrer 없음(정책·새 탭)
    { referrer: 'http://other.test/x', entries: ['http://other.test/x'] }, // 다른 사이트
    { referrer: 'http://s.test/campaign.html?id=c0', entries: ['http://s.test/campaign.html?id=c0'] }, // 다른 공고(목록 아님)
    { referrer: 'http://s.test/', entries: [] },                          // referrer 는 홈인데 기록이 없음(새 탭으로 복사)
  ];
  for (const c of cases) {
    const { w, log } = backWorld(c);
    w.RhSheetBack.back('/', LIST_FROM);
    assert.deepStrictEqual(log.go, [], JSON.stringify(c));
    assert.deepStrictEqual(log.replace, ['/'], JSON.stringify(c));
    assert.deepStrictEqual(log.assign, [], '새 칸(assign)을 쌓지 않는다');
  }
});

test('VM M1b 도우미 back — 창 칸 위에서 눌러도 들어온 칸으로 한 번에(1 + 창 칸 수)', () => {
  const { w, log } = backWorld({ referrer: 'http://s.test/', entries: ['http://s.test/', 'http://s.test/campaign.html?id=c1'], depth: 1 });
  w.RhSheetBack.back('/', LIST_FROM);
  assert.deepStrictEqual(log.go, [-2]);
});

test('VM M1b 도우미 back — 4초 안에 못 떠나면 홈 replace · 떠나면(pagehide) 예약 취소', () => {
  const a = backWorld({ referrer: 'http://s.test/' });
  a.w.history.go = (n) => { a.log.go.push(n); };   // 기록이 예상과 달라 이 문서에 남음
  a.w.RhSheetBack.back('/', LIST_FROM);
  a.runTimers(4000);
  assert.deepStrictEqual(a.log.replace, ['/']);
  const b = backWorld({ referrer: 'http://s.test/' });
  b.w.RhSheetBack.back('/', LIST_FROM);
  b.fire('pagehide');
  b.runTimers(4000);
  assert.deepStrictEqual(b.log.replace, [], '떠난 뒤에는 홈을 다시 열지 않는다');
});

test('VM M1b 도우미 기존 함수(opened/closed/leave/depth) 그대로', () => {
  const { w } = backWorld();
  for (const k of ['opened', 'closed', 'leave', 'depth', 'back']) assert.strictEqual(typeof w.RhSheetBack[k], 'function', k);
});

// ───────────────────────── M1b — 공고 화면 ← ─────────────────────────
const CAMP_SCRIPT = (CAMP.match(/<script>([\s\S]*?)<\/script>/) || [])[1] || '';

test('VM M1b 공고 화면 ← 는 도우미 back 을 부른다(목록 화면만 · 없으면 종전 href)', () => {
  const tag = (CAMP.match(/<a class="hd-back"[^>]*>/) || [])[0] || '';
  assert.match(tag, /href="\/"/, '도우미가 없을 때를 위해 href="/" 는 남긴다');
  assert.match(tag, /onclick="return _campHeaderBack\(event\)"/, '← 를 누르면 _campHeaderBack');
  const fn = grab(CAMP_SCRIPT, '_campHeaderBack');
  const calls = [];
  const sb = { window: { RhSheetBack: { back: (u, re) => calls.push([u, re]) } } };
  vm.createContext(sb);
  vm.runInContext(fn, sb);
  let prevented = 0;
  const r = sb._campHeaderBack({ preventDefault() { prevented++; } });
  assert.strictEqual(r, false, '도우미가 처리하면 기본 이동(href)을 막는다');
  assert.strictEqual(prevented, 1);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0][0], '/');
  const re = calls[0][1];
  for (const p of ['/', '/index.html', '/index', '/recruit', '/recruit.html']) assert.ok(re.test(p), '되돌아갈 화면: ' + p);
  for (const p of ['/campaign.html', '/campaign', '/search', '/register.html', '/workdesk.html']) assert.ok(!re.test(p), '되돌아가지 않는 화면: ' + p);
  // 옛 도우미(back 없음)·차단 = 종전 href 그대로
  const sb2 = { window: { RhSheetBack: { opened() {} } } };
  vm.createContext(sb2); vm.runInContext(fn, sb2);
  assert.strictEqual(sb2._campHeaderBack({ preventDefault() { throw new Error('막으면 안 됨'); } }), true);
  const sb3 = { window: {} };
  vm.createContext(sb3); vm.runInContext(fn, sb3);
  assert.strictEqual(sb3._campHeaderBack({}), true);
});

test('VM M1b 공고 화면 스크립트에 pushState·popstate·history.back 를 따로 두지 않는다(도우미 하나 · 결정 403)', () => {
  assert.doesNotMatch(CAMP_SCRIPT, /pushState|addEventListener\(\s*['"]popstate|history\.back\(|history\.go\(/);
});

// ───────────────────────── M1a — 홈 목록 돌아오면 다시 받기 ─────────────────────────
function homeBlock() {
  const a = HOME.indexOf('/* ═══ ★ 결정 434 — 홈 모집 목록');
  const b = HOME.indexOf('/* ═══ 결정 434 끝 ═══ */');
  assert.ok(a >= 0 && b > a, 'index.html 에 결정 434 블록(돌아오면 다시 받기)이 있어야 한다');
  return HOME.slice(a, b);
}
function homeWorld({ loadImpl } = {}) {
  const listeners = { win: {}, doc: {} };
  let now = 1_000_000;
  const log = { loads: 0 };
  const sb = {
    console, JSON, Math, Object, Array, String, Number, Promise,
    Date: Object.assign(function () {}, { now: () => now }),
    document: {
      visibilityState: 'visible', hidden: false,
      addEventListener(t, fn) { (listeners.doc[t] = listeners.doc[t] || []).push(fn); },
      querySelectorAll: () => [],
    },
    window: { addEventListener(t, fn) { (listeners.win[t] = listeners.win[t] || []).push(fn); } },
    loadRecruitPreview: loadImpl || (async () => { log.loads++; }),
  };
  vm.createContext(sb);
  vm.runInContext('let _rcRepurchaseFetchKey = "phone|c1|123";\n' + homeBlock() + '\n;this.__key = () => _rcRepurchaseFetchKey;', sb);
  const fireWin = (t, e) => (listeners.win[t] || []).forEach(fn => fn(e || {}));
  const fireDoc = (t) => (listeners.doc[t] || []).forEach(fn => fn({}));
  const setVis = (v) => { sb.document.visibilityState = v; sb.document.hidden = v === 'hidden'; fireDoc('visibilitychange'); };
  const tick = () => new Promise(r => setImmediate(r));
  return { sb, log, fireWin, setVis, tick, adv: (ms) => { now += ms; } };
}

test('VM M1a 저장된 화면 복원(pageshow persisted) = 목록 다시 받기 + 재참여 조회 키 비움 · 처음 열기(persisted 아님)는 안 받음', async () => {
  const h = homeWorld();
  h.fireWin('pageshow', { persisted: false });
  await h.tick();
  assert.strictEqual(h.log.loads, 0, '처음 열기는 DOMContentLoaded 가 이미 받는다');
  h.fireWin('pageshow', { persisted: true });
  await h.tick();
  assert.strictEqual(h.log.loads, 1);
  assert.strictEqual(h.sb.__key(), '', '재참여 대기(재참여 가능일)도 다시 묻는다');
});

test('VM M1a 30초 넘게 가렸다 보이면 다시 받기 · 짧게(10초)는 안 받음', async () => {
  const h = homeWorld();
  h.setVis('hidden'); h.adv(10_000); h.setVis('visible'); await h.tick();
  assert.strictEqual(h.log.loads, 0, '10초 = 안 받음');
  h.setVis('hidden'); h.adv(60_000); h.setVis('visible'); await h.tick();
  assert.strictEqual(h.log.loads, 1, '60초 = 받음');
  h.adv(1000); h.setVis('visible'); await h.tick();
  assert.strictEqual(h.log.loads, 1, '가린 적 없이 visible 만 또 오면 안 받음');
});

test('VM M1a 복원(pageshow)과 다시 보임(visibilitychange)이 겹쳐 와도 한 번 · 받는 중엔 또 부르지 않음', async () => {
  let release;
  const h = homeWorld({ loadImpl: () => { h.log.loads++; return new Promise(r => { release = r; }); } });
  h.setVis('hidden'); h.adv(60_000);
  h.fireWin('pageshow', { persisted: true });
  h.setVis('visible');
  await h.tick();
  assert.strictEqual(h.log.loads, 1);
  h.adv(10_000); h.fireWin('pageshow', { persisted: true }); await h.tick();
  assert.strictEqual(h.log.loads, 1, '앞 요청이 아직 안 끝났으면 또 부르지 않는다');
  release(); await h.tick(); await h.tick();
  h.adv(10_000); h.fireWin('pageshow', { persisted: true }); await h.tick();
  assert.strictEqual(h.log.loads, 2, '끝난 뒤엔 다시 받을 수 있다');
});

test('VM M1a (결정 470) 옛 신청칸이 없으니 「신청칸을 연 채면 다시 그리지 않는다」 보류도 없다 — 돌아오면 받는다', async () => {
  assert.ok(!/_rcInlineFormOpen|rc-inline-form/.test(HOME), '신청칸 보류 코드가 남아 있다');
  const h = homeWorld();
  h.fireWin('pageshow', { persisted: true });
  await h.tick();
  assert.strictEqual(h.log.loads, 1);
});

test('VM M1a 다시 받다 실패해도 보던 목록 그대로(결정 359 · 진짜 loadRecruitPreview)', async () => {
  const fn = grab(HOME, 'loadRecruitPreview');
  const els = { recruitPreviewList: { innerHTML: 'OLD' }, recruitPreviewList2: { innerHTML: 'OLD' } };
  const sb = {
    API_BASE_URL: 'http://api.test', _rcLastJson: { data: [] }, window: {},
    _rhFetchJson: async () => { throw new Error('Failed to fetch'); },
    _renderRecruitPreview: () => { throw new Error('그리면 안 됨'); },
    _rhErrMsg: () => 'x', escHtml: (s) => s,
    document: { getElementById: (id) => els[id] },
  };
  vm.createContext(sb);
  vm.runInContext(rhSlowSrc() + fn, sb);
  await sb.loadRecruitPreview();
  assert.strictEqual(els.recruitPreviewList2.innerHTML, 'OLD');
  assert.strictEqual(els.recruitPreviewList.innerHTML, 'OLD');
});

test('VM 카드 파일·도우미 버전 표를 올렸다(index · campaign · workdesk) — /js/* no-cache 도 그대로', () => {
  for (const f of ['index.html', 'campaign.html', 'workdesk.html']) {
    const m = read(f).match(/js\/campaign-cards\.js\?v=(\d{8})-([a-z0-9-]+)/);
    assert.ok(m, f);
    assert.ok(m[1] + '-' + m[2] !== '20261127-onevoice' && +m[1] >= 20261127, f + ' campaign-cards.js 버전: ' + m[0]);
  }
  for (const f of ['index.html', 'campaign.html']) {
    const m = read(f).match(/js\/reviewer-sheet-back\.js\?v=(\d{8})-([a-z0-9-]+)/);
    assert.ok(m && +m[1] >= 20261127, f + ' reviewer-sheet-back.js 버전: ' + (m && m[0]));
  }
  assert.match(read('_headers'), /\/js\/\*\s*\n\s*Cache-Control:\s*no-cache/);
});

// ───────────────────────── 실제 브라우저(진짜 index.html · campaign.html) ─────────────────────────
const LIST = {
  ok: true, serverNow: KST('2026-11-28T15:00'),
  data: Array.from({ length: 24 }, (_, i) => ({
    id: 'c' + i, title: '[가짜] 공고 ' + i, participation_mode: true, status: 'active', state: 'open', work_kind: 'review',
    opensAt: KST('2026-11-28T13:10'), closesAt: KST('2026-11-28T21:10'), cutoffAt: KST('2026-11-28T21:00'),
    total_slots: 20, filled: 3, review_fee: 1000,
  })),
};
async function site(fn, { engine = 'chromium', timezoneId } = {}) {
  const hits = { list: 0 };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    let p = u.pathname;
    if (p.startsWith('/api/')) {
      res.setHeader('Content-Type', 'application/json');
      if (p === '/api/campaign/list') { hits.list++; return res.end(JSON.stringify(LIST)); }
      const one = /^\/api\/campaign\/(c\d+)$/.exec(p);
      if (one) { const c = LIST.data.find(x => x.id === one[1]); return res.end(JSON.stringify(c ? { ok: true, serverNow: LIST.serverNow, data: Object.assign({ product_name: '가짜 상품', guide_text: '' }, c) } : { ok: false, error: '없음' })); }
      return res.end(JSON.stringify({ ok: true, data: [], items: [] }));
    }
    if (p === '/') p = '/index.html';
    else if (!path.extname(p)) p += '.html';
    try {
      const body = fs.readFileSync(path.join(FRONT, p));
      const ext = path.extname(p);
      res.setHeader('Content-Type', ext === '.html' ? 'text/html; charset=utf-8' : ext === '.css' ? 'text/css' : ext === '.js' ? 'text/javascript' : 'application/octet-stream');
      res.end(body);
    } catch { res.statusCode = 404; res.end(''); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const browser = await pw[engine].launch({ executablePath: pw[engine].executablePath() });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: engine === 'chromium', hasTouch: true, timezoneId });
  await ctx.addInitScript(() => { window.REVIEW_API_URL = location.origin; });
  await ctx.route('**/*', (route) => { const h = new URL(route.request().url()).hostname; return h === '127.0.0.1' ? route.continue() : route.abort(); });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  try { await fn(page, { base, hits, ctx }); }
  finally { await browser.close(); await new Promise(r => server.close(r)); }
}
// 공고 화면 ← 는 아이콘 글꼴을 외부에서 받는다(시험에선 막음) — 요소의 진짜 click() 으로 누른다(onclick + 기본 이동 그대로).
const cardsShown = (page) => page.evaluate(() => Array.from(document.querySelectorAll('article.pcard')).filter(e => e.getClientRects().length).length);

for (const engine of ['chromium', 'webkit']) {
  test(`${engine} M1a 홈 — 복원(pageshow persisted) 뒤 목록을 다시 받고, 비우지 않고, 보던 자리 그대로`, async () => {
    await site(async (page, { base, hits }) => {
      await page.goto(base + '/');
      await page.waitForFunction(() => document.querySelectorAll('article.pcard').length > 0);
      const shown = await cardsShown(page);
      assert.ok(shown >= 10, '카드가 보여야 한다: ' + shown);
      await page.evaluate(() => window.scrollTo(0, 900));
      await page.waitForTimeout(200);
      const y0 = await page.evaluate(() => window.scrollY);
      assert.ok(y0 > 500, 'scroll ' + y0);
      const before = hits.list;
      await page.evaluate(() => {
        window.__emptied = 0;
        new MutationObserver(() => { if (!document.querySelectorAll('article.pcard').length) window.__emptied++; }).observe(document.body, { childList: true, subtree: true });
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
      });
      await page.waitForTimeout(800);
      assert.strictEqual(hits.list - before, 1, '복원 뒤 목록 다시 받기 1번');
      assert.strictEqual(await page.evaluate(() => window.__emptied), 0, '받는 동안 목록을 비우지 않는다');
      assert.strictEqual(await cardsShown(page), shown);
      assert.ok(Math.abs((await page.evaluate(() => window.scrollY)) - y0) <= 2, '보던 자리 그대로');
    }, { engine });
  });

  test(`${engine} M1a 홈 — 60초 가렸다 보이면 다시 받기 · 5초는 안 받기`, async () => {
    await site(async (page, { base, hits }) => {
      await page.goto(base + '/');
      await page.waitForFunction(() => document.querySelectorAll('article.pcard').length > 0);
      await page.evaluate(() => {
        window.__vis = 'visible'; window.__off = 0; const real = Date.now.bind(Date);
        Date.now = () => real() + window.__off;
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.__vis });
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__vis === 'hidden' });
        window.__flip = (v, add) => { window.__vis = v; window.__off += add || 0; document.dispatchEvent(new Event('visibilitychange')); };
      });
      const n0 = hits.list;
      await page.evaluate(() => { __flip('hidden'); __flip('visible', 5000); });
      await page.waitForTimeout(600);
      assert.strictEqual(hits.list - n0, 0, '5초 = 안 받음');
      await page.evaluate(() => { __flip('hidden'); __flip('visible', 60000); });
      await page.waitForTimeout(800);
      assert.strictEqual(hits.list - n0, 1, '60초 = 받음');
    }, { engine });
  });

  test(`${engine} M1b 공고 ← — 홈에서 들어왔으면 홈의 그 칸으로(기록 수 그대로 · 보던 자리)`, async () => {
    await site(async (page, { base }) => {
      await page.goto(base + '/');
      await page.waitForFunction(() => document.querySelectorAll('article.pcard').length > 0);
      await page.evaluate(() => window.scrollTo(0, 900));
      await page.waitForTimeout(200);
      const y0 = await page.evaluate(() => window.scrollY);
      await Promise.all([page.waitForURL(/campaign\.html\?id=c3/), page.evaluate(() => { location.href = 'campaign.html?id=c3'; })]);
      await page.waitForSelector('a.hd-back', { state: 'attached' });
      const len = await page.evaluate(() => history.length);
      await Promise.all([page.waitForURL(u => new URL(u).pathname === '/' || new URL(u).pathname === '/index.html'), page.evaluate(() => document.querySelector('a.hd-back').click())   /* 아이콘 글꼴(외부)을 막아 크기 0 — 진짜 click 이벤트로 */]);
      await page.waitForTimeout(600);
      assert.strictEqual(await page.evaluate(() => history.length), len, '기록 칸이 늘지 않는다');
      const y1 = await page.evaluate(() => window.scrollY);
      assert.ok(Math.abs(y1 - y0) <= 40, `보던 자리(${y0}) 그대로: ${y1}`);
    }, { engine });
  });

  test(`${engine} M1b 공고 ← — 바로 연 링크(기록 없음)면 홈을 replace(기록 1칸 그대로)`, async () => {
    await site(async (page, { base }) => {
      await page.goto(base + '/campaign.html?id=c3');
      await page.waitForSelector('a.hd-back', { state: 'attached' });
      const len = await page.evaluate(() => history.length);
      await Promise.all([page.waitForURL(u => new URL(u).pathname === '/'), page.evaluate(() => document.querySelector('a.hd-back').click())   /* 아이콘 글꼴(외부)을 막아 크기 0 — 진짜 click 이벤트로 */]);
      assert.strictEqual(await page.evaluate(() => history.length), len);
    }, { engine });
  });

  test(`${engine} M1b 공고 ← — 공유 목록(recruit.html)에서 들어왔으면 공유 목록으로`, async () => {
    await site(async (page, { base }) => {
      await page.goto(base + '/recruit.html');
      await page.waitForTimeout(300);
      await Promise.all([page.waitForURL(/campaign\.html\?id=c3/), page.evaluate(() => { location.href = 'campaign.html?id=c3'; })]);
      await page.waitForSelector('a.hd-back', { state: 'attached' });
      await Promise.all([page.waitForURL(/\/recruit(\.html)?$/), page.evaluate(() => document.querySelector('a.hd-back').click())   /* 아이콘 글꼴(외부)을 막아 크기 0 — 진짜 click 이벤트로 */]);
    }, { engine });
  });

  test(`${engine} L7 홈 카드 시각 — 휴대폰 시간대 LA 에서도 🕑 13:10~21:10`, async () => {
    await site(async (page, { base }) => {
      await page.goto(base + '/');
      await page.waitForFunction(() => document.querySelectorAll('article.pcard').length > 0);
      const tz = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
      assert.strictEqual(tz, 'America/Los_Angeles');
      const txt = await page.evaluate(() => document.querySelector('article.pcard').textContent);
      assert.match(txt, /13:10~21:10/);
    }, { engine, timezoneId: 'America/Los_Angeles' });
  });
}
