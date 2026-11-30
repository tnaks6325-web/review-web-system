/**
 * listScrollKeep.test.js — 결정 434 보강 회귀가드: 「새로 불러온 [뒤로]」에도 목록 자리를 되돌린다.
 *
 *   안드로이드 크롬은 공고 화면에서 [뒤로]로 리뷰어 홈(index.html)·공유 목록(recruit.html)에 오면 저장된 화면 복원(bfcache)이 아니라
 *   **새로 불러온다**(navigation type 'back_forward'). 목록은 받아 온 뒤에 그려서, 크롬이 기억한 자리로 돌려놓을 때는 문서가 아직 짧아
 *   리뷰어가 맨 위 가까이에 떨어졌다(실측 홈 1274→104 · 공유 목록 425→56 · 위쪽 ← 1123→1050).
 *   → 도우미 js/list-scroll-keep.js(한 곳) — 떠날 때(pagehide · 가려질 때) 자리를 sessionStorage 에 적고,
 *     'back_forward' 로 새로 불러온 문서에서만 목록이 처음 그려진 뒤 한 번 되돌린다.
 *     리뷰어가 먼저 손대면(터치·휠·키·마우스) 안 한다 · 8초 넘으면 포기 · 문서 높이까지만 · 보통 열기·새로고침·저장된 화면 복원은 손대지 않는다.
 *
 * VM 검사는 항상 돈다(진짜 도우미 파일). 브라우저 검사는 Playwright 가 있을 때만(없으면 skip).
 * 실행: cd server && PLAYWRIGHT_MODULE=… node --test tests/listScrollKeep.test.js
 */
'use strict';
const nodeTest = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');

const FRONT = path.resolve(__dirname, '..', '..', 'frontend');
const read = (f) => fs.readFileSync(path.join(FRONT, f), 'utf8');
const readOr = (f) => { try { return read(f); } catch (_) { return ''; } };
const HELPER_FILE = 'js/list-scroll-keep.js';
const HELPER = readOr(HELPER_FILE);
const HOME = read('index.html');
const RECRUIT = read('recruit.html');

let pw = null;
try { pw = require(process.env.PLAYWRIGHT_MODULE || 'playwright'); } catch (e) { if (process.env.PLAYWRIGHT_MODULE) throw e; }
const test = (name, fn) => nodeTest(name, { skip: !pw && !name.startsWith('VM ') ? 'Playwright unavailable; set PLAYWRIGHT_MODULE' : false }, fn);

/* ───────────── VM: 가짜 창(시계·저장소·스크롤·이벤트)에 진짜 도우미를 싣는다 ───────────── */
function world({ type = 'back_forward', saved, pathname = '/index.html', search = '', height = 3000, inner = 844, noNavEntry = false } = {}) {
  const store = new Map();
  const KEY = 'lsk1:' + pathname + search;
  if (saved !== undefined) store.set(KEY, typeof saved === 'string' ? saved : JSON.stringify(saved));
  let now = 0;
  const timers = [];
  const L = { win: {}, doc: {} };
  const add = (bag) => (t, f) => { (bag[t] = bag[t] || []).push(f); };
  const rem = (bag) => (t, f) => { bag[t] = (bag[t] || []).filter(x => x !== f); };
  const H = { h: height };
  const scrolls = [];
  const doc = {
    visibilityState: 'visible',
    documentElement: { get scrollHeight() { return H.h; }, clientHeight: inner, scrollTop: 0 },
    body: { get scrollHeight() { return H.h; } },
    addEventListener: add(L.doc), removeEventListener: rem(L.doc),
  };
  const w = {
    document: doc,
    location: { pathname, search },
    performance: {
      now: () => now,
      getEntriesByType: (k) => (k === 'navigation' && !noNavEntry ? [{ type }] : []),
      navigation: { type: type === 'back_forward' ? 2 : type === 'reload' ? 1 : 0 },
    },
    sessionStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
      removeItem: (k) => { store.delete(k); },
    },
    scrollY: 0, pageYOffset: 0, innerHeight: inner,
    scrollTo(x, y) { if (typeof x === 'object') y = x.top; const v = Math.max(0, Math.min(Number(y) || 0, H.h - inner)); w.scrollY = w.pageYOffset = v; scrolls.push(Number(y)); },
    addEventListener: add(L.win), removeEventListener: rem(L.win),
    setTimeout(f, ms) { timers.push({ at: now + (ms || 0), f }); return timers.length; },
    clearTimeout(id) { if (timers[id - 1]) timers[id - 1].f = null; },
  };
  w.window = w;
  const ctx = vm.createContext({ window: w, document: doc, JSON, Math, Number, String, Date, Object, Array });
  vm.runInContext(HELPER, ctx, { filename: HELPER_FILE });
  const fire = (bag, t, e) => (bag[t] || []).slice().forEach(f => f(Object.assign({ type: t }, e || {})));
  return {
    w, store, KEY, H, scrolls,
    K: w.ListScrollKeep,
    advance(ms) {
      const end = now + ms;
      for (;;) {
        let next = null;
        for (const t of timers) if (t.f && t.at <= end && (!next || t.at < next.at)) next = t;
        if (!next) break;
        now = next.at; const f = next.f; next.f = null; f();
      }
      now = end;
    },
    winEvent: (t, e) => fire(L.win, t, e),
    docEvent: (t, e) => fire(L.doc, t, e),
    listeners: () => Object.keys(L.win).filter(k => L.win[k].length),
  };
}
const SAVED = { y: 1200, tag: 'home:review' };
const tagHome = () => 'home:review';

test('VM 도우미 파일이 있고 ListScrollKeep(ready · save) 를 내보낸다', () => {
  assert.ok(HELPER.length > 0, HELPER_FILE + ' 가 없다');
  const W = world({ type: 'navigate' });
  assert.ok(W.K && typeof W.K.ready === 'function' && typeof W.K.save === 'function');
});

test('VM 새로 불러온 [뒤로](back_forward) — 목록이 처음 그려지면 떠날 때 자리(1200)로 한 번 되돌린다', () => {
  const W = world({ saved: SAVED });
  W.advance(900);
  assert.deepStrictEqual(W.scrolls, [], '목록이 그려지기 전엔 움직이지 않는다');
  W.K.ready(tagHome);
  assert.deepStrictEqual(W.scrolls, [1200]);
  assert.strictEqual(W.w.scrollY, 1200);
  W.w.scrollTo(0, 300);   // 리뷰어가 움직인 뒤
  W.K.ready(tagHome);      // 다시 그리기(재참여 결과 · 카운트다운 0 · 돌아오면 다시 받기)
  W.advance(10000);
  assert.deepStrictEqual(W.scrolls, [1200, 300], '한 번만 — 다시 그릴 때 또 끌어가지 않는다');
});

test('VM 보통 열기(navigate)·새로고침(reload)·기록 없음 = 되돌리지 않는다(종전 그대로)', () => {
  for (const type of ['navigate', 'reload', 'prerender']) {
    const W = world({ type, saved: SAVED });
    W.K.ready(tagHome); W.advance(9000);
    assert.deepStrictEqual(W.scrolls, [], type);
  }
  const W = world({ saved: undefined });
  W.K.ready(tagHome); W.advance(9000);
  assert.deepStrictEqual(W.scrolls, [], '적어 둔 자리 없음');
  const B = world({ saved: '{broken' });
  B.K.ready(tagHome); B.advance(9000);
  assert.deepStrictEqual(B.scrolls, [], '깨진 값');
});

test('VM 옛 브라우저(navigation 항목 없음)는 performance.navigation.type 2 로 판단', () => {
  const W = world({ saved: SAVED, noNavEntry: true });
  W.K.ready(tagHome);
  assert.deepStrictEqual(W.scrolls, [1200]);
});

test('VM 보던 화면이 다르면(다른 탭·종류) 되돌리지 않는다 — 꼬리표(tag) 비교', () => {
  const W = world({ saved: SAVED });
  W.K.ready(() => 'home:blog');
  W.advance(9000);
  assert.deepStrictEqual(W.scrolls, []);
  const V = world({ saved: SAVED });
  V.K.ready(() => '');     // 홈이 아닌 탭(리뷰 내역 등) = 되돌릴 대상 아님
  V.advance(9000);
  assert.deepStrictEqual(V.scrolls, []);
});

test('VM 리뷰어가 먼저 손대면(터치·휠·스크롤 키·마우스) 되돌리지 않는다', () => {
  for (const [t, e] of [['touchstart'], ['wheel'], ['mousedown'], ['keydown', { key: 'PageDown' }]]) {
    const W = world({ saved: SAVED });
    W.advance(300);
    W.winEvent(t, e);
    W.K.ready(tagHome); W.advance(9000);
    assert.deepStrictEqual(W.scrolls, [], t);
  }
  const K = world({ saved: SAVED });
  K.winEvent('keydown', { key: 'a' });   // 글자 키는 스크롤이 아니다
  K.K.ready(tagHome);
  assert.deepStrictEqual(K.scrolls, [1200]);
});

test('VM 8초 안에 목록이 안 그려지면 포기(늦게 그려져도 끌어가지 않는다)', () => {
  const W = world({ saved: SAVED });
  W.advance(8100);
  W.K.ready(tagHome); W.advance(3000);
  assert.deepStrictEqual(W.scrolls, []);
});

test('VM 그렸는데 문서가 아직 짧으면 자랄 때까지 기다렸다가 · 끝내 짧으면 끝까지만(clamp)', () => {
  const W = world({ saved: SAVED, height: 1500 });   // 끝 = 1500-844 = 656
  W.K.ready(tagHome);
  assert.deepStrictEqual(W.scrolls, [], '바로 끌지 않는다');
  W.advance(500); W.H.h = 2400; W.advance(200);
  assert.deepStrictEqual(W.scrolls, [1200], '자라면 그 자리로');
  const S = world({ saved: SAVED, height: 1500 });
  S.K.ready(tagHome); S.advance(3000);
  assert.strictEqual(S.scrolls.length, 1);
  assert.strictEqual(S.scrolls[0], 656, '문서 끝까지만');
  S.advance(9000);
  assert.strictEqual(S.scrolls.length, 1);
});

test('VM 떠날 때(pagehide)·가려질 때 자리와 꼬리표를 적는다 · 홈이 아니면 지운다 · 되돌리기 전에 떠나면 받은 자리 그대로', () => {
  const W = world({ type: 'navigate' });
  W.K.ready(tagHome);
  W.w.scrollTo(0, 777);
  W.winEvent('pagehide', { persisted: false });
  assert.deepStrictEqual(JSON.parse(W.store.get(W.KEY)), { y: 777, tag: 'home:review' });
  W.w.scrollTo(0, 500);
  W.doc = W.w.document; W.w.document.visibilityState = 'hidden'; W.docEvent('visibilitychange');
  assert.strictEqual(JSON.parse(W.store.get(W.KEY)).y, 500);
  // 목록이 한 번도 안 그려졌거나 홈이 아닌 탭 = 지운다(옛 자리가 남지 않게)
  const N = world({ type: 'navigate', saved: SAVED });
  N.winEvent('pagehide', {});
  assert.strictEqual(N.store.has(N.KEY), false);
  const T = world({ type: 'navigate', saved: SAVED });
  T.K.ready(() => '');
  T.winEvent('pagehide', {});
  assert.strictEqual(T.store.has(T.KEY), false);
  // 새로 불러온 [뒤로] 직후 목록이 오기 전에 또 떠나면 — 맨 위(0)를 적지 않고 받아 둔 1200 을 남긴다
  const P = world({ saved: SAVED });
  P.advance(300);
  P.winEvent('pagehide', {});
  assert.deepStrictEqual(JSON.parse(P.store.get(P.KEY)), SAVED);
  P.K.ready(tagHome); P.advance(9000);
  assert.deepStrictEqual(P.scrolls, [], '떠난 문서는 되돌리지 않는다');
});

test('VM 열쇠 = 경로 + 주소 뒤 ?(search) — 다른 주소의 자리를 쓰지 않는다', () => {
  const W = world({ pathname: '/recruit.html', search: '?k=1', saved: SAVED });
  assert.strictEqual(W.KEY, 'lsk1:/recruit.html?k=1');
  W.K.ready(tagHome);
  assert.deepStrictEqual(W.scrolls, [1200]);
  const X = world({ pathname: '/recruit.html', search: '' });
  X.store.set('lsk1:/index.html', JSON.stringify(SAVED));
  X.K.ready(tagHome);
  assert.deepStrictEqual(X.scrolls, []);
});

test('VM 다 끝나면 손길 감지 이벤트를 떼어 낸다', () => {
  const W = world({ saved: SAVED });
  assert.ok(W.listeners().includes('touchstart'));
  W.K.ready(tagHome);
  assert.ok(!W.listeners().includes('touchstart') && !W.listeners().includes('wheel'));
});

test('VM 도우미는 기록·주소를 건드리지 않는다(pushState·replaceState·history.go·fetch 0)', () => {
  const code = HELPER.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  assert.ok(!/history\.|pushState|replaceState|fetch\(|XMLHttpRequest|scrollRestoration\s*=/.test(code), '도우미 코드');
});

test('VM 두 화면이 도우미를 ?v= 로 싣고, 목록을 다 그린 자리에서 ready 를 부른다(try · 없으면 종전)', () => {
  for (const [name, src] of [['index.html', HOME], ['recruit.html', RECRUIT]]) {
    const m = src.match(/<script src="js\/list-scroll-keep\.js\?v=(\d{8})-[\w-]+"><\/script>/);
    assert.ok(m && +m[1] >= 20261128, name + ' 도우미 싣기');
    assert.ok(/try\s*\{\s*if\s*\(window\.ListScrollKeep\)\s*ListScrollKeep\.ready\(/.test(src), name + ' ready 호출(try · 없으면 건너뜀)');
  }
  const body = (src, fn) => { const i = src.indexOf('function ' + fn + '('); const j = src.indexOf('\nfunction ', i + 10); return src.slice(i, j); };
  assert.match(body(HOME, '_renderRecruitPreview'), /ListScrollKeep\.ready\(/, '홈 목록 그리기 끝');
  assert.match(body(RECRUIT, '_rcRender'), /ListScrollKeep\.ready\(/, '공유 목록 그리기 끝');
});

/* ───────────── 브라우저: 진짜 index.html·recruit.html + 가짜 API(목록 응답을 늦춘다) ───────────── */
const KST = (s) => new Date(s + ':00+09:00').toISOString();
const LIST = {
  ok: true, serverNow: KST('2026-11-28T15:00'),
  data: Array.from({ length: 24 }, (_, i) => ({
    id: 'c' + i, title: '[가짜] 공고 ' + i, participation_mode: true, status: 'active', state: 'open', work_kind: 'review',
    opensAt: KST('2026-11-28T13:10'), closesAt: KST('2026-11-28T21:10'), cutoffAt: KST('2026-11-28T21:00'),
    total_slots: 20, filled: 3, review_fee: 1000,
  })),
};
async function site(fn, { engine = 'chromium' } = {}) {
  const ctl = { list: 0, delay: 0 };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    let p = u.pathname;
    if (p.startsWith('/api/')) {
      res.setHeader('Content-Type', 'application/json');
      if (p === '/api/campaign/list') { ctl.list++; return setTimeout(() => res.end(JSON.stringify(LIST)), ctl.delay); }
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
      res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
      res.end(body);
    } catch { res.statusCode = 404; res.end(''); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const browser = await pw[engine].launch({ executablePath: pw[engine].executablePath() });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: engine === 'chromium', hasTouch: true });
  await ctx.addInitScript(() => { window.REVIEW_API_URL = location.origin; });
  await ctx.route('**/*', (route) => { const h = new URL(route.request().url()).hostname; return h === '127.0.0.1' ? route.continue() : route.abort(); });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  try { await fn(page, { base, ctl }); }
  finally { await browser.close(); await new Promise(r => server.close(r)); }
}
const Y = (page) => page.evaluate(() => Math.round(window.scrollY));
const navType = (page) => page.evaluate(() => (performance.getEntriesByType('navigation')[0] || {}).type);
async function listShown(page) { await page.waitForFunction(() => Array.from(document.querySelectorAll('article.pcard')).some(e => e.getClientRects().length)); }
async function scrolledTo(page, y) { await page.evaluate((y) => window.scrollTo(0, y), y); await page.waitForTimeout(250); return Y(page); }
async function toCampaign(page) { await Promise.all([page.waitForURL(/campaign\.html\?id=c3/), page.evaluate(() => { location.href = 'campaign.html?id=c3'; })]); await page.waitForTimeout(600); }

for (const engine of ['chromium', 'webkit']) {
  for (const [label, url] of [['홈', '/'], ['공유 목록', '/recruit.html']]) {
    test(`${engine} ${label} → 공고 → [뒤로](새로 불러오기 · 목록 0.8초 늦게) = 떠날 때 자리로 돌아온다`, async () => {
      await site(async (page, { base, ctl }) => {
        await page.goto(base + url);
        await listShown(page);
        const y0 = await scrolledTo(page, 1200);
        assert.ok(y0 > 800, 'scroll ' + y0);
        await toCampaign(page);
        ctl.delay = 800;
        await page.goBack();
        await listShown(page);
        await page.waitForTimeout(700);
        assert.strictEqual(await navType(page), 'back_forward', '새로 불러온 [뒤로]');
        const y1 = await Y(page);
        assert.ok(Math.abs(y1 - y0) <= 40, `떠날 때 ${y0} → 돌아와서 ${y1}`);
      }, { engine });
    });
  }

  test(`${engine} 홈 → 공고 → 위쪽 ←(결정 434 history.go) · 목록 늦게 = 같은 자리`, async () => {
    await site(async (page, { base, ctl }) => {
      await page.goto(base + '/');
      await listShown(page);
      const y0 = await scrolledTo(page, 1200);
      await toCampaign(page);
      await page.waitForSelector('a.hd-back', { state: 'attached' });
      ctl.delay = 800;
      await Promise.all([page.waitForURL(u => /^\/(index\.html)?$/.test(new URL(u).pathname)), page.evaluate(() => document.querySelector('a.hd-back').click())]);
      await listShown(page);
      await page.waitForTimeout(700);
      const y1 = await Y(page);
      assert.ok(Math.abs(y1 - y0) <= 40, `떠날 때 ${y0} → 돌아와서 ${y1}`);
    }, { engine });
  });

  test(`${engine} 홈 새로고침(reload) = 우리가 끌어내리지 않는다(종전 그대로)`, async () => {
    await site(async (page, { base, ctl }) => {
      await page.goto(base + '/');
      await listShown(page);
      const y0 = await scrolledTo(page, 1200);
      ctl.delay = 800;
      await page.reload();
      await listShown(page);
      await page.waitForTimeout(700);
      assert.strictEqual(await navType(page), 'reload');
      const y1 = await Y(page);
      assert.ok(Math.abs(y1 - y0) > 300, `새로고침은 되돌리지 않는다: ${y1}`);
    }, { engine });
  });
}
