/**
 * pwaStartAndTabs.test.js — 결정 454 회귀가드
 *   (남은화면 점검 B · L1 시작 주소 · L2 서비스워커 매니페스트·아이콘 · L3 오프라인 화면 · L4 새 배포 알림 ·
 *    L6 공유 목록 ← 홈 · L10 같은 뜻 같은 말 · L11 날짜(한국 시간) · L12 글자 11px · L13 누르는 곳 40px)
 *
 * 방법: 정적 문자열만으로 끝내지 않는다 — sw.js·offline.html·pwa.js 는 vm 에서 **실제로 실행**하고,
 *       index.html 의 날짜 함수는 잘라서 기기 시간대(TZ)를 바꿔 가며 실행하고, CSS 하한은 규칙을 파싱해 값을 대조한다.
 * 실행: node --test tests/pwaStartAndTabs.test.js
 */
'use strict';
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FRONT = path.resolve(__dirname, '..', '..', 'frontend');
const rd = (f) => fs.readFileSync(path.join(FRONT, f), 'utf8');
const INDEX = rd('index.html');
const RECRUIT = rd('recruit.html');
const CAMPAIGN = rd('campaign.html');
const CARDS = rd('js/campaign-cards.js');
const API = rd('api.js');
const SW = rd('sw.js');
const OFFLINE = rd('offline.html');
const PWA = rd('js/pwa.js');
const MANIFEST = JSON.parse(rd('manifest.webmanifest'));

function fnSrc(src, name) {
  const re = new RegExp('(?:async\\s+)?function ' + name.replace(/\$/g, '\\$') + '\\s*\\(');
  const m = re.exec(src);
  if (!m) return '';
  const i = m.index;
  let depth = 0; const j = src.indexOf('{', src.indexOf(')', i));
  for (let k = j; k < src.length; k++) { if (src[k] === '{') depth++; else if (src[k] === '}' && --depth === 0) return src.slice(i, k + 1); }
  return '';
}
const flush = () => new Promise((r) => setImmediate(r));
async function settle() { for (let i = 0; i < 6; i++) await flush(); }

/* ═══ L1 시작 주소 ═══════════════════════════════════════════ */
test('L1-1 설치한 앱의 시작 주소는 홈(/) — 제출 화면을 받아서 홈으로 튕기지 않는다', () => {
  assert.strictEqual(MANIFEST.start_url, '/', 'start_url = ' + MANIFEST.start_url);
  assert.strictEqual(MANIFEST.scope, '/');
  assert.strictEqual(MANIFEST.display, 'standalone');
});
test('L1-2 앱 정체성(id)은 옛 시작 주소로 고정 — 이미 설치한 앱이 다른 앱으로 보이지 않게', () => {
  assert.strictEqual(MANIFEST.id, '/search.html', 'id 는 옛 start_url 그대로여야 기존 설치가 같은 앱으로 이어진다');
});
test('L1-3 같은 PR 에서 서비스워커 VERSION 을 올렸다(안 올리면 옛 매니페스트가 계속 나간다)', () => {
  const v = /const VERSION = 'iarev-pwa-v(\d+)'/.exec(SW);
  assert.ok(v, 'VERSION 형식');
  assert.ok(Number(v[1]) >= 3, '아직 v2 — 올리지 않았다 :: ' + v[0]);
  assert.match(SW, /VERSION[\s\S]{0,400}매니페스트|매니페스트[\s\S]{0,400}VERSION/, 'VERSION 을 올려야 하는 때(매니페스트·offline.html 변경)를 sw.js 맨 위에 적어 둔다');
});

/* ═══ L2 서비스워커 ═════════════════════════════════════════ */
function loadSw({ cacheHit = null, netImpl } = {}) {
  const listeners = {};
  const store = new Map();
  if (cacheHit) store.set('HIT', cacheHit);
  const added = [];
  const cache = {
    add: async (u) => { added.push(u); },
    put: async (req, res) => { store.set(typeof req === 'string' ? req : req.url, res); },
  };
  const caches = {
    open: async () => cache,
    keys: async () => [],
    match: async (req) => {
      const u = typeof req === 'string' ? req : req.url;
      if (cacheHit && /\/icons\//.test(u)) return cacheHit;
      if (cacheHit && u === '/offline.html') return cacheHit;
      return store.get(u) || null;
    },
  };
  const calls = [];
  const fetchFn = async (req, init) => { calls.push({ url: typeof req === 'string' ? req : req.url, init }); return netImpl(req, init); };
  const self = { location: { origin: 'https://x.pages.dev' }, addEventListener: (e, f) => { listeners[e] = f; }, skipWaiting: () => {}, clients: { claim: () => {} } };
  vm.runInNewContext(SW, { self, caches, fetch: fetchFn, URL, Promise, Promise_: Promise }, { filename: 'sw.js' });
  const run = (url, { mode = 'cors', accept = '' } = {}) => {
    let p = null;
    listeners.fetch({ request: { method: 'GET', url, mode, headers: { get: (k) => (k === 'accept' ? accept : null) } }, respondWith: (x) => { p = Promise.resolve(x); } });
    return p;
  };
  return { listeners, run, calls, added, store };
}
test('L2-1 매니페스트는 서비스워커가 붙잡지 않는다(브라우저가 직접 받는다) · 미리 저장 목록에서도 뺐다', async () => {
  const sw = loadSw({ netImpl: async () => ({ ok: true }) });
  assert.strictEqual(sw.run('https://x.pages.dev/manifest.webmanifest'), null, '매니페스트에 respondWith 를 불렀다(영구 보관 함정)');
  assert.ok(!/PRECACHE\s*=\s*\[[^\]]*manifest/.test(SW), '미리 저장 목록에 매니페스트가 있다');
  // 설치 때 offline.html 만 저장
  let done; sw.listeners.install({ waitUntil: (p) => { done = p; } }); await done;
  assert.deepStrictEqual(sw.added, ['/offline.html']);
});
test('L2-2 아이콘은 네트워크 우선 — 같은 이름으로 바꿔 올려도 새 그림이 나가고, 네트워크가 끊겼을 때만 저장본', async () => {
  const fresh = { ok: true, tag: 'fresh', clone() { return this; } };
  const stale = { ok: true, tag: 'stale' };
  const sw = loadSw({ cacheHit: stale, netImpl: async () => fresh });
  const out = await sw.run('https://x.pages.dev/icons/icon-192.png');
  assert.strictEqual(out.tag, 'fresh', '저장본이 이겼다(캐시 우선)');
  assert.strictEqual(sw.calls[0].init && sw.calls[0].init.cache, 'no-cache', '브라우저 1년 보관(immutable)을 다시 확인하지 않는다');
  const off = loadSw({ cacheHit: stale, netImpl: async () => { throw new TypeError('Failed to fetch'); } });
  assert.strictEqual((await off.run('https://x.pages.dev/icons/icon-192.png')).tag, 'stale', '오프라인에서는 저장본');
});
test('L2-3 페이지 이동은 종전 그대로 — 네트워크 우선, 끊기면 offline.html', async () => {
  const off = loadSw({ cacheHit: { tag: 'offline' }, netImpl: async () => { throw new TypeError('x'); } });
  const r = await off.run('https://x.pages.dev/recruit', { mode: 'navigate' });
  assert.strictEqual(r.tag, 'offline');
});

/* ═══ L3 오프라인 화면 ═══════════════════════════════════════ */
function offlineScript() {
  const m = /<script>([\s\S]*?)<\/script>/.exec(OFFLINE);
  return m ? m[1] : '';
}
function runOffline({ fetchImpl }) {
  const handlers = {}; const timers = []; let reloads = 0; const els = {};
  const el = (id) => (els[id] = els[id] || { id, textContent: '', hidden: false, style: {}, setAttribute() {}, addEventListener() {} });
  const win = {
    addEventListener: (e, f) => { (handlers[e] = handlers[e] || []).push(f); },
    location: { href: 'https://x.pages.dev/recruit?a=1', pathname: '/recruit', search: '?a=1', reload: () => { reloads++; } },
  };
  const doc = { visibilityState: 'visible', addEventListener: (e, f) => { (handlers['doc:' + e] = handlers['doc:' + e] || []).push(f); }, getElementById: el };
  const sb = { window: win, document: doc, location: win.location, navigator: { onLine: false }, fetch: fetchImpl,
    setInterval: (f, ms) => { timers.push({ f, ms }); return timers.length; }, setTimeout: () => 1, clearTimeout() {}, clearInterval() {},
    AbortController, console };
  vm.createContext(sb);
  vm.runInContext(offlineScript(), sb, { filename: 'offline.html' });
  return { handlers, timers, reloads: () => reloads, els };
}
test('L3-1 연결이 돌아오면(online 이벤트) 스스로 원래 화면으로 돌아간다', () => {
  assert.ok(offlineScript().length > 50, 'offline.html 에 스크립트가 없다');
  const o = runOffline({ fetchImpl: async () => { throw new TypeError('offline'); } });
  assert.ok((o.handlers.online || []).length >= 1, 'online 이벤트 처리가 없다');
  o.handlers.online[0]();
  assert.strictEqual(o.reloads(), 1);
});
test('L3-2 이벤트를 못 받는 기기를 위해 몇 초마다 직접 확인한다 — 되면 돌아가고, 안 되면 가만히 있는다', async () => {
  const bad = runOffline({ fetchImpl: async () => { throw new TypeError('offline'); } });
  assert.ok(bad.timers.length >= 1 && bad.timers[0].ms >= 2000 && bad.timers[0].ms <= 15000, '주기 확인이 없거나 간격이 이상하다 :: ' + JSON.stringify(bad.timers.map((t) => t.ms)));
  await bad.timers[0].f(); await settle();
  assert.strictEqual(bad.reloads(), 0, '연결이 안 되는데 새로고침했다(무한 깜빡임)');
  const good = runOffline({ fetchImpl: async () => ({ ok: true, status: 200 }) });
  await good.timers[0].f(); await settle();
  assert.strictEqual(good.reloads(), 1);
  const srv5 = runOffline({ fetchImpl: async () => ({ ok: false, status: 502 }) });
  await srv5.timers[0].f(); await settle();
  assert.strictEqual(srv5.reloads(), 0, '서버가 502 인 동안은 돌아가지 않는다(오프라인 화면이 더 낫다)');
});
test('L3-3 안내가 쉬운 말 — 무엇이 문제인지 · 저절로 돌아간다 · [다시 시도] 유지 · [홈으로] 길', () => {
  const body = OFFLINE.slice(OFFLINE.indexOf('<body'));
  const text = body.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  assert.match(text, /인터넷/, '무엇이 문제인지(인터넷)');
  assert.match(text, /(저절로|자동으로)[^.]*돌아/, '연결되면 저절로 돌아간다는 말');
  assert.match(text, /다시 시도/, '[다시 시도] 유지');
  assert.match(body, /<button[^>]*>\s*다시 시도\s*<\/button>/, '[다시 시도]는 단추');
  assert.match(body, /<a [^>]*href="\/"[^>]*>[^<]*홈[^<]*<\/a>/, '[홈으로] 링크');
  assert.match(body, /아이에이리뷰/, '앱 이름');
  assert.match(body, /aria-live=/, '상태 글을 화면 읽기 프로그램에 알린다');
  const css = OFFLINE.slice(OFFLINE.indexOf('<style'), OFFLINE.indexOf('</style>'));
  assert.match(css, /min-height:\s*4[4-9]px|padding:\s*1[4-9]px/, '단추 높이 44px 안팎');
});

/* ═══ L4 새 배포 알림 ════════════════════════════════════════ */
function runPwa({ standalone = true, top = true, controller = true, headStamp = 'W/"v1"', headImpl } = {}) {
  const handlers = {}; const dhandlers = {}; const swHandlers = {};
  const calls = { fetch: [], reload: 0, regUpdate: 0, regs: 0 };
  let now = 1_000_000;
  const created = [];
  const mk = (tag) => {
    const e = { tag, id: '', style: { cssText: '' }, children: [], attrs: {}, textContent: '', parentNode: null, handlers: {},
      setAttribute(k, v) { this.attrs[k] = v; }, appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
      addEventListener(ev, f) { this.handlers[ev] = f; }, remove() { if (this.parentNode) { this.parentNode.children = this.parentNode.children.filter((x) => x !== this); this.parentNode = null; } },
      getBoundingClientRect() { return { height: 0 }; } };
    created.push(e); return e;
  };
  const body = mk('body');
  const doc = { readyState: 'complete', visibilityState: 'visible', body, head: mk('head'),
    createElement: mk, getElementById: (id) => { const f = (n) => { for (const c of n.children) { if (c.id === id) return c; const r = f(c); if (r) return r; } return null; }; return f(body); },
    querySelector: () => null, addEventListener: (e, f) => { dhandlers[e] = f; } };
  const win = { addEventListener: (e, f) => { handlers[e] = f; }, matchMedia: () => ({ matches: standalone }), navigator: {},
    document: doc, location: null, setInterval: () => 1 };
  const nav = { userAgent: 'Mozilla/5.0 (iPhone)', standalone,
    serviceWorker: { controller: controller ? {} : null, register: () => { calls.regs++; return Promise.resolve(); },
      addEventListener: (e, f) => { swHandlers[e] = f; }, getRegistration: () => Promise.resolve({ update: () => { calls.regUpdate++; return Promise.resolve(); } }) } };
  const loc = { pathname: '/', href: 'https://x.pages.dev/', search: '', reload: () => { calls.reload++; } };
  win.location = loc; win.navigator = nav; win.top = top ? win : {};
  const stamp = { v: headStamp };
  const fetchImpl = headImpl || (async (url, init) => { calls.fetch.push({ url, init }); return { ok: true, status: 200, headers: { get: (k) => (k.toLowerCase() === 'etag' ? stamp.v : null) } }; });
  const sb = { window: win, document: doc, navigator: nav, location: loc, fetch: fetchImpl, console,
    setTimeout: (f) => { f(); return 1; }, setInterval: () => 1, clearTimeout() {}, Promise, Date: { now: () => now } };
  vm.createContext(sb);
  vm.runInContext(PWA, sb, { filename: 'pwa.js' });
  return { handlers, dhandlers, swHandlers, calls, doc, body, stamp, advance: (ms) => { now += ms; }, notice: () => doc.getElementById('iarev-update') };
}
test('L4-1 새 배포가 있으면(화면 표식이 바뀜) 돌아왔을 때 「새 버전이 있어요 — 새로고침」을 띄운다 — 스스로 새로고침하지 않는다', async () => {
  const p = runPwa(); await settle();   // 화면 열 때 기준 표식을 잡는다
  assert.strictEqual(p.notice(), null, '배포가 없는데 안내가 떴다');
  p.stamp.v = 'W/"v2"';
  p.advance(11 * 60 * 1000);
  p.dhandlers.visibilitychange(); await settle();
  const n = p.notice();
  assert.ok(n, '새 버전 안내가 없다');
  const all = []; const walk = (e) => { all.push(e); e.children.forEach(walk); }; walk(n);
  const txt = all.map((e) => e.textContent).join('|');
  assert.match(txt, /새 버전이 있어요/);
  const go = all.find((e) => /새로고침/.test(e.textContent) && e.handlers.click);
  assert.ok(go, '[새로고침] 단추');
  assert.strictEqual(p.calls.reload, 0, '사용자가 누르기 전에 새로고침했다(쓰던 내용 유실 위험)');
  assert.match(n.attrs.role || '', /status|alert/, '화면 읽기 프로그램에 알린다');
  // 모양(실제 브라우저 실측에서 잡은 결함): 가운데 맞춤을 left:50% 로 하면 폭이 절반으로 잡혀 글자가 세로로 쪼개진다
  assert.ok(!/left:\s*50%/.test(n.style.cssText), '가운데 맞춤이 left:50% 방식');
  assert.match(n.style.cssText, /width:\s*fit-content/);
  for (const e of all.filter((x) => x.tag === 'button')) assert.match(e.style.cssText, /white-space:\s*nowrap/, '단추 글자가 줄바꿈된다');
  for (const e of all.filter((x) => x.tag === 'button')) assert.match(e.style.cssText, /min-height:\s*4\d+px/, '누르는 칸 40px');
  go.handlers.click();
  assert.strictEqual(p.calls.reload, 1);
});
test('L4-2 같은 배포면 조용하다 · 10분 안에는 다시 묻지 않는다 · 확인이 실패해도 조용하다', async () => {
  const same = runPwa(); await settle();
  same.advance(11 * 60 * 1000); same.dhandlers.visibilitychange(); await settle();
  assert.strictEqual(same.notice(), null);
  const n0 = same.calls.fetch.length;
  same.advance(60 * 1000); same.dhandlers.visibilitychange(); await settle();
  assert.strictEqual(same.calls.fetch.length, n0, '1분 만에 또 물었다(헛요청)');
  const bad = runPwa({ headImpl: async () => { throw new TypeError('Failed to fetch'); } }); await settle();
  bad.advance(11 * 60 * 1000); bad.dhandlers.visibilitychange(); await settle();
  assert.strictEqual(bad.notice(), null, '확인 실패를 새 버전으로 오해했다');
});
test('L4-3 서비스워커가 바뀌어 넘어가면(controllerchange) 안내 — 처음 설치 때는 안내하지 않는다 · 화면 틀(iframe) 안에서는 안 한다', async () => {
  const had = runPwa({ controller: true }); await settle();
  had.swHandlers.controllerchange(); await settle();
  assert.ok(had.notice(), '서비스워커가 바뀌었는데 안내가 없다');
  const first = runPwa({ controller: false }); await settle();
  if (first.swHandlers.controllerchange) first.swHandlers.controllerchange();
  await settle();
  assert.strictEqual(first.notice(), null, '처음 설치(제어권 최초 획득)에 안내가 떴다');
  const framed = runPwa({ top: false }); await settle();
  if (framed.swHandlers.controllerchange) framed.swHandlers.controllerchange();
  framed.stamp.v = 'W/"v2"'; framed.advance(11 * 60 * 1000); if (framed.dhandlers.visibilitychange) framed.dhandlers.visibilitychange(); await settle();
  assert.strictEqual(framed.notice(), null, '틀 안(구매양식)에서 안내가 떴다');
});
test('L4-4 [나중에]를 누르면 닫히고, 같은 배포로는 다시 뜨지 않는다', async () => {
  const p = runPwa(); await settle();
  p.stamp.v = 'W/"v2"'; p.advance(11 * 60 * 1000); p.dhandlers.visibilitychange(); await settle();
  const n = p.notice(); assert.ok(n);
  const all = []; const walk = (e) => { all.push(e); e.children.forEach(walk); }; walk(n);
  const later = all.find((e) => /나중에/.test(e.textContent) && e.handlers.click);
  assert.ok(later, '[나중에] 단추');
  later.handlers.click();
  assert.strictEqual(p.notice(), null);
  p.advance(11 * 60 * 1000); p.dhandlers.visibilitychange(); await settle();
  assert.strictEqual(p.notice(), null, '같은 배포로 또 떴다');
});
test('L4-5 새 배포 알림 코드는 pwa.js 맨 끝의 따로 구분된 함수 묶음이다(인앱 배너 부분을 건드리지 않는다)', () => {
  const marker = '결정 454 — 새 배포 알림';
  const i = PWA.indexOf(marker);
  assert.ok(i > 0, '구분 주석이 없다');
  const tail = PWA.slice(PWA.lastIndexOf('/*', i));
  assert.ok(tail.length < PWA.length * 0.6, '앞부분(인앱 브라우저)과 섞였다');
  assert.ok(/\}\)\(\);\s*$/.test(PWA), '파일 끝이 별도 IIFE 가 아니다');
  assert.ok(!/location\.reload\(\)\s*;?\s*\}\s*,\s*\d/.test(tail), '타이머로 자동 새로고침');
});

/* ═══ L6 공유 목록 ← 홈 ══════════════════════════════════════ */
test('L6-1 공유 목록 머리에 「← 홈」 길이 있다(앱·기록 없음일 때만 보인다) — 도우미 RhSheetBack 한 곳으로 되돌아간다', () => {
  assert.match(RECRUIT, /<a [^>]*id="rcHomeBack"[^>]*href="\/"[^>]*>/, '← 홈 링크');
  assert.match(RECRUIT, /id="rcHomeBack"[^>]*hidden|id="rcHomeBack"[^>]*display:\s*none/, '기본은 숨김');
  assert.match(RECRUIT, /<script src="js\/reviewer-sheet-back\.js\?v=[^"]+"><\/script>/, '뒤로가기 도우미를 불러온다');
});
function runRecruitBack({ standalone, historyLen, helper }) {
  const m = /<script id="rc-home-back-454">([\s\S]*?)<\/script>/.exec(RECRUIT);
  assert.ok(m, 'rc-home-back-454 스크립트가 없다');
  const link = { hidden: true, style: {}, handlers: {}, addEventListener(e, f) { this.handlers[e] = f; }, removeAttribute(a) { if (a === 'hidden') this.hidden = false; } };
  const win = { matchMedia: () => ({ matches: standalone }), navigator: { standalone: false }, history: { length: historyLen }, RhSheetBack: helper, addEventListener() {} };
  const sb = { window: win, document: { getElementById: (id) => (id === 'rcHomeBack' ? link : null), readyState: 'complete', addEventListener() {} }, navigator: win.navigator, history: win.history, console };
  vm.createContext(sb); vm.runInContext(m[1], sb);
  return { link, win, sb };
}
test('L6-2 홈 화면 앱(standalone)이거나 돌아갈 기록이 없으면 보이고, 주소창이 있는 평소 브라우저에서는 숨는다', () => {
  assert.strictEqual(runRecruitBack({ standalone: true, historyLen: 5 }).link.hidden, false, '앱 안에서 안 보인다');
  assert.strictEqual(runRecruitBack({ standalone: false, historyLen: 1 }).link.hidden, false, '기록 없음인데 안 보인다');
  assert.strictEqual(runRecruitBack({ standalone: false, historyLen: 6 }).link.hidden, true, '평소 브라우저에서 보인다(뒤로가기 단추가 있는데 중복)');
});
test('L6-3 누르면 RhSheetBack.back 로(홈·공유 목록에서 왔을 때만 되돌아가고 아니면 홈 replace) — 도우미 없으면 종전 링크 그대로', () => {
  const calls = [];
  const r = runRecruitBack({ standalone: true, historyLen: 3, helper: { back: (...a) => { calls.push(a); return 'replace'; } } });
  let prevented = 0;
  const ret = r.sb.window._rcHomeBack ? r.sb.window._rcHomeBack({ preventDefault() { prevented++; } }) : r.sb._rcHomeBack({ preventDefault() { prevented++; } });
  assert.strictEqual(prevented, 1);
  assert.strictEqual(ret, false);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0][0], '/');
  assert.strictEqual(Object.prototype.toString.call(calls[0][1]), '[object RegExp]');
  assert.ok(calls[0][1].test('/index.html') && calls[0][1].test('/') && !calls[0][1].test('/campaign.html'));
  const none = runRecruitBack({ standalone: true, historyLen: 3, helper: undefined });
  const fn = none.sb.window._rcHomeBack || none.sb._rcHomeBack;
  assert.strictEqual(fn({ preventDefault() { throw new Error('no'); } }), true, '도우미가 없는데 링크 이동을 막았다');
});
test('L6-4 ← 홈 은 40px 이상 누르는 칸', () => {
  const m = /\.rc-home-back\s*\{([^}]*)\}/.exec(RECRUIT);
  assert.ok(m, '.rc-home-back 규칙');
  assert.match(m[1], /min-height:\s*(4\d|5\d)px/);
});

/* ═══ L10 같은 뜻 같은 말 ═══════════════════════════════════ */
test('L10-1 돌려받는 돈은 「환급」 한 가지 — 홈 합계 칸·공고 화면(돌려받을·실지급액·정산·입금 혼용 제거)', () => {
  assert.ok(!/돌려받/.test(INDEX.replace(/\/\*[\s\S]*?\*\//g, '')), '홈에 「돌려받」이 남았다 :: ' + (INDEX.match(/.{0,20}돌려받.{0,12}/) || [''])[0]);
  assert.ok(!/실지급액/.test(INDEX), '「실지급액」이 남았다');
  assert.ok(!/정산·입금/.test(INDEX), '「정산·입금」이 남았다');
  assert.match(INDEX, /구매 후 환급받을 금액/);
  assert.match(INDEX, /구매 후 환급받은 금액/);
  assert.match(INDEX, /입금 상태에 따라 실제 입금액은 달라질 수 있어요/);
});
test('L10-2 끝난 모집은 「모집 종료」 한 가지(옛 방식 카드의 「모집 마감」·「모집마감」 제거) — 오늘만 닫힘 「오늘 마감」은 그대로', () => {
  const body = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!/모집\s?마감/.test(body(API)), 'api.js 에 「모집 마감」');
  assert.ok(!/모집\s?마감/.test(body(RECRUIT)), 'recruit.html 에 「모집 마감」');
  assert.ok(!/모집\s?마감/.test(body(INDEX)), 'index.html 에 「모집 마감」');
  assert.match(API, /label: '모집 종료'/);
  assert.match(CARDS, /오늘 마감/, '「오늘 마감」은 그대로');
});
test('L10-3 공고 화면 설명문도 「이 공고는」(캠페인 혼용 제거) — 사용자 확정 문구(모집공고·오늘 마감)는 그대로', () => {
  assert.ok(!/이 캠페인은/.test(CAMPAIGN), '「이 캠페인은」이 남았다');
  assert.match(CAMPAIGN, /이 공고는 상품을 직접 구매\(선결제\)한 뒤 리뷰비와 함께 환급받는 방식이에요/);
  assert.match(CAMPAIGN, /이 공고는 상품을 사지 않아요/);
});

/* ═══ L11 날짜 ════════════════════════════════════════════════ */
function loadCards() {
  const el = () => ({ style: {}, classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
    appendChild() {}, setAttribute() {}, removeAttribute() {}, addEventListener() {},
    getBoundingClientRect: () => ({}), querySelector: () => null, querySelectorAll: () => [],
    insertAdjacentHTML() {}, remove() {}, contains: () => true, innerHTML: '', textContent: '' });
  const win = { location: { hostname: 'x' }, addEventListener() {}, sessionStorage: { getItem: () => null }, localStorage: { getItem: () => null }, confirm: () => true };
  const doc = { head: el(), body: el(), createElement: () => el(), getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
  const sb = { window: win, document: doc, console: { log() {}, warn() {}, error() {} }, setTimeout, fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }), API_BASE_URL: '' };
  sb.globalThis = sb; win.document = doc;
  vm.createContext(sb);
  vm.runInContext(CARDS, sb, { filename: 'campaign-cards.js' });
  return sb.window.CampCards;
}
function homeDateCtx(nowIso) {
  const CC = loadCards();
  const RealDate = Date;
  const fixed = RealDate.parse(nowIso);
  class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(fixed); else super(...a); } static now() { return fixed; } }
  const win = { CampCards: CC };
  const sb = { window: win, CampCards: CC, Date: FakeDate, Intl, isNaN, Number, String, escHtml: (s) => String(s), console };
  vm.createContext(sb);
  const src = ['_rvKst', '_rvFmtMD', '_rvFmtHM', '_rvFmtMDHM', '_fmtReviewDate', '_fmtReviewDateMeta', '_csTimeLabel', '_orwFormatSubmittedAt']
    .map((n) => { const s = fnSrc(INDEX, n); assert.ok(s, 'index.html 에 ' + n + ' 가 없다'); return s; }).join('\n');
  vm.runInContext(src, sb, { filename: 'index-date-fns' });
  return sb;
}
test('L11-1 한국 시간 도우미 한 벌 — 카드 모듈의 _kst 를 내보내 홈이 그대로 쓴다(사본 0)', () => {
  assert.match(CARDS, /window\.CampCards = \{[^}]*\bkst: _kst\b/, 'CampCards 에 kst 내보내기');
  const fn = fnSrc(INDEX, '_rvKst');
  assert.ok(fn && /CampCards[\s\S]*kst/.test(fn), '홈 도우미가 CampCards.kst 를 쓴다');
  assert.ok(!/9\s*\*\s*3600/.test(fn), '홈에 +9시간 사본을 만들었다');
});
test('L11-2 제출일은 휴대폰 시간대와 상관없이 한국 날짜 — 로스앤젤레스·키리바시에서도 같은 값', () => {
  const prev = process.env.TZ;
  try {
    for (const tz of ['Asia/Seoul', 'America/Los_Angeles', 'Pacific/Kiritimati', 'UTC']) {
      process.env.TZ = tz;
      const c = homeDateCtx('2026-12-02T03:00:00.000Z');
      const f = (v) => vm.runInContext(`_fmtReviewDateMeta(${JSON.stringify(v)})`, c);
      const g = (v) => vm.runInContext(`_fmtReviewDate(${JSON.stringify(v)})`, c);
      assert.strictEqual(f('2026-11-25T16:00:00Z'), '11/26', tz + ' 한국 11/26 01:00 이 하루 어긋난다');
      assert.strictEqual(f('2026-11-25T14:30:00Z'), '11/25', tz + ' 한국 11/25 23:30');
      assert.strictEqual(g('2026-11-25T16:00:00Z'), '11/26', tz);
      assert.strictEqual(f('2025-12-31T15:30:00Z'), '1/1', tz + ' 한국 2026-01-01 00:30 — 올해 1/1');
      assert.strictEqual(f('2025-12-31T14:00:00Z'), '2025/12/31', tz + ' 지난 해 날짜는 연도를 붙인다(한국 기준)');
      assert.strictEqual(f(''), ''); assert.strictEqual(f('not-a-date'), '');
    }
  } finally { if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev; }
});
test('L11-3 같은 날짜 표기 한 가지(M/D · 시각은 24시간 HH:MM) — 제출일·구매양식 제출·문의 시각·알림 날짜', () => {
  const prev = process.env.TZ;
  try {
    process.env.TZ = 'America/Los_Angeles';
    const c = homeDateCtx('2026-12-02T03:00:00.000Z');   // 한국 12/2 12:00
    const run = (e) => vm.runInContext(e, c);
    assert.strictEqual(run(`_orwFormatSubmittedAt('2026-11-24T05:05:00Z')`), '구매양식 제출 11/24 14:05');
    assert.strictEqual(run(`_csTimeLabel('2026-12-02T01:06:00Z')`), '10:06', '오늘(한국) 문의 시각은 24시간 HH:MM(오전/오후 없음)');
    assert.strictEqual(run(`_csTimeLabel('2026-12-02T04:06:00Z')`), '13:06');
    assert.strictEqual(run(`_csTimeLabel('2026-12-01T05:00:00Z')`), '어제');
    assert.strictEqual(run(`_csTimeLabel('2026-11-20T05:00:00Z')`), '11/20');
    assert.ok(!/toLocale(Date|Time)String/.test(fnSrc(INDEX, '_csTimeLabel')), '문의 시각이 기기 시간대 함수를 쓴다');
  } finally { if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev; }
});
test('L11-4 홈의 날짜 글자를 만드는 곳에 기기 시간대 함수(getDate·getMonth·toLocale*String)가 남지 않았다', () => {
  for (const n of ['_fmtReviewDate', '_fmtReviewDateMeta', '_csTimeLabel', '_orwFormatSubmittedAt', '_partInfoCaptureTime']) {
    const s = fnSrc(INDEX, n);
    assert.ok(s, n + ' 없음');
    assert.ok(!/\.(getFullYear|getMonth|getDate|getHours)\(\)|toLocale(Date|Time)String/.test(s), n + ' 가 기기 시간대를 쓴다');
  }
  assert.ok(!/new Date\(n\.createdAt\)\.toLocaleDateString/.test(INDEX), '홈 소식 날짜가 기기 시간대');
});

/* ═══ L12 글자 11px · L13 누르는 곳 40px ═══════════════════ */
function floorBlock(src, marker) {
  const at = src.indexOf(marker);
  assert.ok(at > -1, '하한 블록이 없다 :: ' + marker);
  const a = src.lastIndexOf('/*', at);   // 표시가 든 주석의 시작부터(주석째로 잘라야 아래 규칙 파싱이 안 깨진다)
  const end = src.indexOf('/* /결정 454 */', a);
  assert.ok(end > a, '하한 블록 끝 표시 없음');
  return src.slice(a, end);
}
const rules = (block) => [...block.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: m[1].trim(), body: m[2] }));
const remPx = (v) => Number(v) * 16;

test('L12-1 홈 글자 하한 블록 — 모든 규칙이 11px(.69rem) 이상 · 하단 탭·리뷰내역·1:1문의·내정보 글자가 들어 있다', () => {
  const block = floorBlock(INDEX, '결정 454 — 글자 하한');
  const rs = rules(block).filter((r) => /font-size/.test(r.body));
  const nSel = rs.reduce((n, r) => n + r.sel.split(',').length, 0);
  assert.ok(nSel >= 20, '선택자가 너무 적다 ' + nSel);
  for (const r of rs) {
    const m = /font-size:\s*([\d.]+)rem/.exec(r.body);
    assert.ok(m && remPx(m[1]) >= 11, '11px 미만 :: ' + r.sel + ' ' + r.body);
  }
  const must = ['.tabbar button', '#rcsTabDot', '.fee', '.status-badge-order', '.result-group-badge', '.result-group-item-badge', '.review-subtab .cnt',
    '.cs-room .cs-tm', '.cs-room .cs-closed', '.cs-room .cs-n', '.cs-hint', '.pf-chip', '.pf-k', '.pf-mini', '.sumnote', '.rc-channel', '.rc-status', '.rc-badge'];
  for (const sel of must) assert.ok(rs.some((r) => r.sel.split(',').some((x) => x.trim() === sel || x.trim().endsWith(' ' + sel))), '하한 규칙 없음: ' + sel);
});
test('L12-2 리뷰내역 카드의 글자 안에 박힌 .6rem·.62rem(묶음 2차·현금영수증 미제출)도 11px 이상 — 그 밖의 인라인 .5~.6rem 은 하한 규칙이 안전망', () => {
  const blk = floorBlock(INDEX, '결정 454 — 글자 하한');
  assert.ok(/\[style\*="font-size:\.5"\]/.test(blk) && /\[style\*="font-size:\.6"\]/.test(blk), '인라인 style 안전망 규칙 없음');
  assert.ok(!/font-size:\.6rem;font-weight:700;padding:1px 6px/.test(INDEX), '묶음 「2차」 배지가 9.6px');
  assert.ok(!/font-size:\.62rem;font-weight:800;color:#B45309/.test(INDEX), '현금영수증 미제출 글자가 9.9px');
});
test('L12-3 공고 화면 머리 카드(#preCard)와 공유 목록 글자도 11px 이상 — 관리자 격자는 그대로', () => {
  const block = floorBlock(CARDS, '결정 454 — 공고 화면 머리 카드 글자·누르는 곳 하한');
  const rs = rules(block);
  assert.ok(rs.reduce((n, r) => n + r.sel.split(',').length, 0) >= 8);
  for (const r of rs) {
    for (const one of r.sel.split(',').map((x) => x.trim())) {
      assert.ok((/^#preCard /.test(one) && !/pc-admin/.test(one)) || /:not\(\.pc-admin\)/.test(one), '범위가 리뷰어 머리 카드에 한정되지 않았다 :: ' + one);
    }
    for (const m of r.body.matchAll(/font-size:\s*([\d.]+)rem/g)) assert.ok(remPx(m[1]) >= 11, '11px 미만 :: ' + r.sel);
  }
  const must = ['.pt-badge', '.pt-live', '.pt-ribbon', '.pnote', '.live-pill', '.pg-lb', '.pg-vl'];
  for (const sel of must) assert.ok(rs.some((r) => r.sel.includes(sel)), '규칙 없음: ' + sel);
  // 441 하한 블록은 손대지 않았다
  assert.match(CARDS, /결정 441 — 리뷰어 카드 글자 하한/);
  const rc = RECRUIT.slice(0, RECRUIT.indexOf('</style>'));
  assert.ok(!/\.rc-channel-badge\s*\{[^}]*font-size:\s*\.6[0-8]rem/.test(rc), '공유 목록 채널 글자 11px 미만');
});
test('L13-1 하단 탭만 실제 높이 44px — 그 밖의 단추·입력칸은 보이는 높이를 키우지 않는다(min-height·padding 로 키우면 화면이 길어진다 — 후속 2026-12-02)', () => {
  const block = floorBlock(INDEX, '결정 454 — 누르는 곳 하한');
  const rs = rules(block);
  const tab = rs.find((r) => r.sel.split(',').some((x) => x.trim() === '.tabbar button'));
  assert.ok(tab && /min-height:\s*44px/.test(tab.body), '하단 탭 44px');
  // 하단 탭 말고는 이 블록 안에 min-height·height·padding 이 없다 = 보이는 크기 불변
  for (const r of rs) {
    if (r.sel.split(',').some((x) => x.trim() === '.tabbar button' || x.trim() === '.tabbar')) continue;
    assert.ok(!/(^|[;\s])(min-height|height|padding[a-z-]*)\s*:/.test(r.body), '보이는 크기를 키우는 규칙 :: ' + r.sel + ' { ' + r.body.trim() + ' }');
  }
  assert.ok(!/\.pf-v input\[type="?text"?\][^{]*\{[^}]*(min-)?height/.test(block), '내정보 입력칸 높이를 키웠다(화면이 길어진다)');
});
test('L13-2 서브탭·보기 전환·타계정 추가·일반 문의·내정보 수정/저장/삭제/눈·관리자 링크는 누르는 자리(::after)만 40px 이상으로 넓힌다 — 보이는 모양은 그대로', () => {
  const block = floorBlock(INDEX, '결정 454 — 누르는 곳 하한');
  const rs = rules(block);
  // [선택자, 보이는 상자 높이(main 실측 px), ::after 위아래 확장 하한]
  const want = [['.review-subtab::after', 31, 5], ['.rc-vt-list::after', 36, 2], ['.cs-general-btn::after', 25, 7.5], ['.pf-subadd::after', 25, 7.5],
    ['.pf-edit::after', 22, 9], ['.pf-eye::after', 22, 9], ['.pf-mini::after', 21, 9.5], ['#viewHome .home-header-actions a::after', 26, 7]];
  for (const [sel, box, minOut] of want) {
    const r = rs.find((x) => x.sel.split(',').some((y) => y.trim() === sel));
    assert.ok(r, '::after 규칙 없음: ' + sel);
    const m = /inset:\s*(-?[\d.]+)px\s+(-?[\d.]+)(?:px)?/.exec(r.body);
    assert.ok(m, 'inset 없음 :: ' + sel);
    const out = -Number(m[1]);
    assert.ok(out >= minOut && box + out * 2 >= 39, sel + ' 누르는 높이 ' + (box + out * 2) + 'px');
    assert.ok(/position:\s*absolute/.test(r.body) || /\.pf-(edit|eye)::after/.test(sel), sel + ' absolute');
  }
  assert.ok(rs.some((r) => /\.rc-vt-card::after/.test(r.sel)), '.rc-vt-card::after');
  assert.ok(/\.review-subtab[^{]*\.pf-mini\s*\{[^}]*position:\s*relative/.test(block) || /\.pf-mini\s*\{[^}]*position:\s*relative/.test(block), 'position:relative');
});
test('L13-3 카드 [참여하기]는 보이는 높이(홈 30 · 공유 목록 33)를 그대로 두고 누르는 자리(::after 위아래 6px)만 넓힌다 — 카드가 길어지지 않는다', () => {
  const block = floorBlock(CARDS, '결정 454 — 공고 화면 머리 카드 글자·누르는 곳 하한');
  assert.ok(!/\.pbtn[^{]*\{[^}]*(min-)?height\s*:/.test(block), '[참여하기] 높이를 키웠다');
  assert.ok(!/\.pbtn[^{]*\{[^}]*padding/.test(block), '[참여하기] padding 을 키웠다');
  const rel = /pcards-grid:not\(\.pc-admin\)\s+\.pcard\s+\.pbtn\s*\{([^}]*)\}/.exec(block);
  assert.ok(rel && /position:\s*relative/.test(rel[1]), '리뷰어 카드 단추 position:relative');
  const af = /pcards-grid:not\(\.pc-admin\)\s+\.pcard\s+\.pbtn::after\s*\{([^}]*)\}/.exec(block);
  assert.ok(af, '리뷰어 카드 단추 ::after 규칙 없음');
  const top = /top:\s*-(\d+)px/.exec(af[1]), bottom = /bottom:\s*-(\d+)px/.exec(af[1]);
  assert.ok(top && bottom && 30 + Number(top[1]) + Number(bottom[1]) >= 40, '홈 30px 단추 누르는 자리 ' + (top && bottom && (30 + +top[1] + +bottom[1])));
  assert.ok(/pcards-grid:not\(\.pc-admin\)/.test(af[0]), '관리자 격자 제외');
  // 카드 원래 단추 규칙(보이는 높이)은 손대지 않았다 — 441 이후 padding 그대로
  assert.match(CARDS, /\.pcard \.pbtn\{display:block;text-align:center;border:none;width:100%;background:linear-gradient\(135deg,#3182f6,#1b64da\);/);
});
test('L13-4 이번 변경으로 11px 하한 블록(441)과 관리자 격자는 그대로', () => {
  const a = CARDS.indexOf('결정 441 — 리뷰어 카드 글자 하한');
  const block441 = CARDS.slice(a, CARDS.indexOf('`;', a));
  assert.ok(!/min-height/.test(block441), '441 블록에 누르는 곳 규칙을 섞었다(441 가드는 글자 규칙만 본다)');
  assert.ok(!/(?<!:not\()\.pc-admin[^{]*\{[^}]*min-height/.test(CARDS.slice(CARDS.indexOf('결정 454 — 공고 화면 머리 카드'))), '관리자 격자가 바뀐다');
});
