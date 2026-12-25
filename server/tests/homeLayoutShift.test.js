'use strict';
// 리뷰어 홈(index.html)·구매양식(search.html) 화면 덜컹 밀림(CLS) 방지 — 결정 473.
// 「나중에 도착한 칸이 위에 끼어들어 이미 보이던 칸을 밀어내는」 길을 막는 장치를 실제로 실행해 확인한다.
//   ① js/layout-settle.js  — 칸을 자리 잡을 때까지 숨겼다가(visibility:hidden — 자리·높이는 그대로) 신호가 다 오면 보인다
//   ② index.html 홈 탭     — 모집공고 칸은 소식·광고배너 응답이 정리된 뒤에 보인다(위 칸이 늘어나며 아래 칸을 미는 것 방지)
//   ③ index.html 리뷰내역  — 「받을 예정 금액」 요약은 목록이 처음 그려지기 전에 받아 둔다(목록 위에 끼어들어 밀던 것 방지)
//   ④ search-app.js 구매양식 — 제공정보·상품 고르기·옵션·내정보 안내가 정리된 뒤에 폼을 보인다
// 어느 것도 「최종 화면」(다 도착한 뒤의 배치·높이)을 바꾸지 않는다 — 숨김은 visibility 뿐(자리 그대로), 실패·시간 초과는 그냥 보인다(fail-open).
const assert = require('assert');
const { rhSlowSrc } = require('./helpers/rhSlowSandbox');   // 결정 534 — 늦음 안내 도우미(실물)
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const FE_DIR = process.env.HLS_FRONTEND_DIR || path.join(__dirname, '..', '..', 'frontend');   // 다른 프론트 사본(수정 전 코드)으로도 돌려 볼 수 있게
const FE = p => { try { return fs.readFileSync(path.join(FE_DIR, p), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };   // 파일 자체가 없으면 그 검사만 실패하게
const HOME = FE('index.html');
const SEARCH_HTML = FE('search.html');
const SEARCH_JS = FE('js/search-app.js');
let passed = 0, failed = 0; const t = async (n, f) => { try { await f(); passed++; console.log('PASS ' + n); } catch (e) { failed++; console.log('FAIL ' + n + '\n     ' + String(e && e.message || e).split('\n')[0].slice(0, 200)); } };

function extractFn(src, name) {
  const i = src.indexOf('function ' + name + '(');
  assert.ok(i >= 0, name + ' 없음');
  const start = src.lastIndexOf('\n', i) + 1;
  const mm = /\)\s*\{/.exec(src.slice(i)); let depth = 0, j = i + mm.index + mm[0].length - 1;   // 매개변수 기본값의 {} 를 건너뛰고 본문 { 부터
  for (; j < src.length; j++) { if (src[j] === '{') depth++; else if (src[j] === '}' && --depth === 0) break; }
  return src.slice(start, j + 1);
}
// 가짜 타이머 — 시간을 손으로 흘린다
function fakeTimers() {
  let now = 0, seq = 0; const q = new Map();
  return {
    setTimeout: (fn, ms) => { const id = ++seq; q.set(id, { at: now + (ms || 0), fn }); return id; },
    clearTimeout: id => { q.delete(id); },
    advance: async ms => {
      const end = now + ms;
      for (;;) {
        const due = [...q.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        q.delete(due[0]); now = due[1].at; due[1].fn();
        for (let k = 0; k < 20; k++) await Promise.resolve();
      }
      now = end;
      for (let k = 0; k < 20; k++) await Promise.resolve();
    },
    pending: () => q.size,
  };
}
const flush = async () => { for (let k = 0; k < 40; k++) await Promise.resolve(); };
function deferred() { let resolve, reject; const p = new Promise((a, b) => { resolve = a; reject = b; }); return { p, resolve, reject }; }
function fakeEl() {
  const cls = new Set();
  return { classList: { add: c => cls.add(c), remove: c => cls.delete(c), contains: c => cls.has(c) }, _cls: cls };
}

(async () => {
  // ═══ ① 도우미: js/layout-settle.js ═══
  const SETTLE_SRC = FE('js/layout-settle.js');
  function loadSettle() {
    const tm = fakeTimers();
    const styles = [];
    const doc = {
      head: { appendChild: n => styles.push(n) },
      createElement: () => ({ set textContent(v) { this._t = v; }, get textContent() { return this._t; }, setAttribute() {} }),
      getElementById: () => null,
    };
    const win = { document: doc }; const ctx = { window: win, document: doc, setTimeout: tm.setTimeout, clearTimeout: tm.clearTimeout, Promise, console };
    vm.createContext(ctx); vm.runInContext(SETTLE_SRC, ctx);
    return { RhSettle: win.RhSettle, tm, styles };
  }

  await t('① 도우미가 있고 window.RhSettle.holdUntil 을 내보낸다', () => {
    const { RhSettle } = loadSettle();
    assert.ok(RhSettle && typeof RhSettle.holdUntil === 'function');
  });

  await t('① 칸을 바로 숨기고(rh-hold) 신호가 다 오면 보인다', async () => {
    const { RhSettle } = loadSettle(); const el = fakeEl(); const a = deferred(), b = deferred();
    RhSettle.holdUntil(el, [a.p, b.p], 2500);
    assert.ok(el._cls.has('rh-hold'), '부르는 즉시 숨김');
    a.resolve(); await flush();
    assert.ok(el._cls.has('rh-hold'), '하나만 오면 아직 숨김');
    b.resolve(); await flush();
    assert.ok(!el._cls.has('rh-hold'), '다 오면 보임');
  });

  await t('① 실패한 신호도 「정리됨」으로 센다 — 실패가 칸을 영영 숨기지 않는다(fail-open)', async () => {
    const { RhSettle } = loadSettle(); const el = fakeEl(); const a = deferred();
    RhSettle.holdUntil(el, [a.p, Promise.reject(new Error('x'))], 2500);
    a.reject(new Error('y')); await flush();
    assert.ok(!el._cls.has('rh-hold'));
  });

  await t('① 신호가 영영 안 와도 제한 시간(기본 2.5초)이 지나면 보인다', async () => {
    const { RhSettle, tm } = loadSettle(); const el = fakeEl();
    RhSettle.holdUntil(el, [new Promise(() => {})]);
    await tm.advance(2400); assert.ok(el._cls.has('rh-hold'), '2.4초엔 아직');
    await tm.advance(200); assert.ok(!el._cls.has('rh-hold'), '2.6초엔 보임');
    const e2 = fakeEl(); RhSettle.holdUntil(e2, [new Promise(() => {})], 800);
    await tm.advance(900); assert.ok(!e2._cls.has('rh-hold'), '지정한 제한 시간');
  });

  await t('① 같은 칸에 두 번 걸어도(로그인 다시·재조회) 둘 다 끝나야 보인다 · 정리되면 타이머도 치운다', async () => {
    const { RhSettle, tm } = loadSettle(); const el = fakeEl(); const a = deferred(), b = deferred();
    RhSettle.holdUntil(el, [a.p], 2500); RhSettle.holdUntil(el, [b.p], 2500);
    a.resolve(); await flush(); assert.ok(el._cls.has('rh-hold'), '첫 번째만 끝남');
    b.resolve(); await flush(); assert.ok(!el._cls.has('rh-hold'));
    assert.strictEqual(tm.pending(), 0, '남은 타이머 없음');
  });

  await t('① 빈 칸·신호 없음·이상한 값에도 던지지 않는다', async () => {
    const { RhSettle } = loadSettle();
    RhSettle.holdUntil(null, [Promise.resolve()]); RhSettle.holdUntil(undefined);
    const el = fakeEl(); RhSettle.holdUntil(el); await flush();
    assert.ok(!el._cls.has('rh-hold'), '기다릴 신호가 없으면 바로 보임');
    RhSettle.holdUntil(el, 'x', -5); RhSettle.holdUntil(el, [null, 1, 'a'], NaN); await flush();
  });

  await t('① CSS 는 visibility 만 쓴다(높이·여백·display 0 = 최종 화면 불변) + JS 가 못 돌아도 3초 뒤 저절로 보이는 안전장치', () => {
    const { styles } = loadSettle();
    assert.ok(styles.length >= 1, '스타일 주입');
    const css = styles.map(s => s.textContent).join('\n');
    assert.match(css, /\.rh-hold\s*\{[^}]*visibility\s*:\s*hidden/);
    const rule = css.match(/\.rh-hold\s*\{([^}]*)\}/)[1];
    assert.ok(!/(display|height|margin|padding|position|overflow|opacity|transform)\s*:/.test(rule), '자리·크기를 바꾸는 속성 없음: ' + rule);
    assert.match(css, /\.rh-hold\s+\.rh-keep\s*\{\s*visibility\s*:\s*visible\s*\}/, '가려진 칸 안에서 계속 보일 줄(불러오는 중)');
    assert.match(css, /@keyframes\s+rhHoldFailsafe\s*\{[^}]*visibility\s*:\s*visible/);
    assert.match(rule, /animation\s*:\s*rhHoldFailsafe\s+0s\s+linear\s+3s\s+forwards/);
  });

  // ═══ ② index.html 홈 탭 — 모집공고 칸은 소식·배너가 정리된 뒤에 ═══
  await t('② index.html 이 도우미를 쓴다(?v= · 화면 코드보다 먼저) — 없어도 홈은 종전대로(fail-open)', () => {
    const m = HOME.match(/<script src="js\/layout-settle\.js\?v=(\d{8}-[a-z0-9-]+)"><\/script>/);
    assert.ok(m, 'layout-settle.js?v= 태그');
    assert.ok(HOME.indexOf(m[0]) < HOME.indexOf('<script>\n/* ═══════════════════════════════════════\n   리뷰어 홈 JS'), '홈 JS 보다 먼저');
  });

  await t('② _rhHoldRecruit: 모집공고 칸(#sectionRecruit)을 소식·배너 응답이 정리될 때까지만 숨긴다 · 도우미 없으면 아무것도 안 함', () => {
    const src = extractFn(HOME, '_rhHoldRecruit');
    const calls = []; const recruit = { id: 'sectionRecruit' };
    const ctx = { window: { RhSettle: { holdUntil: (...a) => calls.push(a) } }, document: { getElementById: id => (id === 'sectionRecruit' ? recruit : null) } };
    vm.createContext(ctx); vm.runInContext(src + '; this.f = _rhHoldRecruit;', ctx);
    const p1 = Promise.resolve(), p2 = Promise.resolve();
    ctx.f([p1, p2]);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0][0], recruit); assert.deepStrictEqual(calls[0][1], [p1, p2]);
    assert.ok(calls[0][2] > 0 && calls[0][2] <= 3000, '제한 시간은 CSS 안전장치(3초) 안: ' + calls[0][2]);
    const ctx2 = { window: {}, document: { getElementById: () => recruit } };
    vm.createContext(ctx2); vm.runInContext(src + '; this.f = _rhHoldRecruit;', ctx2);
    ctx2.f([p1]);   // 던지지 않는다
    const ctx3 = { window: { RhSettle: { holdUntil() { throw new Error('boom'); } } }, document: { getElementById: () => recruit } };
    vm.createContext(ctx3); vm.runInContext(src + '; this.f = _rhHoldRecruit;', ctx3);
    ctx3.f([p1]);   // 도우미가 터져도 홈은 계속
  });

  await t('② showHome 이 소식·광고배너 요청의 약속(Promise)을 받아 모집공고 칸 숨김에 넘긴다', () => {
    const body = extractFn(HOME, 'showHome');
    assert.match(body, /const\s+noticesP\s*=\s*loadReviewerNoticesHome\(\)/);
    assert.match(body, /const\s+bannerP\s*=\s*loadReviewerHomeBanner\(\)/);
    assert.match(body, /_rhHoldRecruit\(\s*\[\s*noticesP\s*,\s*bannerP\s*\]\s*\)/);
    // 요청 수·순서 불변 — 소식·배너 호출은 각각 한 번씩
    assert.strictEqual((body.match(/loadReviewerNoticesHome\(/g) || []).length, 1);
    assert.strictEqual((body.match(/loadReviewerHomeBanner\(/g) || []).length, 1);
  });

  await t('② 소식·배너 함수는 실패해도 약속이 풀린다(던지지 않는다) — 숨김이 영영 안 풀리는 길이 없다', async () => {
    for (const [name, mk] of [['loadReviewerNoticesHome', () => ({ _rhFetchJson: () => Promise.reject(new Error('net')), _rhErrMsg: () => 'x', escHtml: s => s })],
      ['loadReviewerHomeBanner', () => ({ fetch: () => Promise.reject(new Error('net')), API_BASE_URL: 'http://x', escHtml: s => s, _rhSyncHomeOnly() {} })]]) {
      const el = { innerHTML: '', style: {}, dataset: {} };
      const ctx = Object.assign({ document: { getElementById: () => el }, API_BASE_URL: 'http://x', console }, mk());
      vm.createContext(ctx); vm.runInContext(rhSlowSrc() + extractFn(HOME, name) + '; this.f = ' + name + ';', ctx);
      const r = ctx.f(); assert.ok(r && typeof r.then === 'function', name + ' 은 약속을 돌려준다');
      await r;   // 거절되면 여기서 던진다
    }
  });

  // ═══ ③ index.html 리뷰내역 — 받을 예정 금액 요약을 목록보다 먼저 받아 둔다 ═══
  function reviewListCtx({ earningsMode }) {
    const tm = fakeTimers(); const log = []; const earn = deferred(); const hist = deferred();
    let earnFetches = 0;
    const ctx = {
      console, Promise, Error, setTimeout: tm.setTimeout, clearTimeout: tm.clearTimeout, window: {},
      API_BASE_URL: 'http://x',
      fetch: url => {
        if (/review-earnings/.test(url)) {
          earnFetches++; log.push('fetch:earn');
          if (earningsMode === 'fail') return Promise.reject(new Error('net'));
          return earn.p.then(v => ({ json: async () => v }));
        }
        throw new Error('모르는 요청 ' + url);
      },
      _getAuthHeaders: () => ({}),
      holds: [],
    };
    ctx.document = { querySelector: sel => (sel === '#sectionReviewList .review-subtabs' ? { id: 'subtabs' } : null), getElementById: id => (id === 'reviewResultsList' ? { id: 'list' } : null) };
    ctx.window = { RhSettle: { holdUntil: (el, ps, ms) => { ctx.holds.push({ el, ps, ms }); ctx.window.__holdState = 'held'; Promise.all(ps).then(() => { ctx.window.__holdState = 'released'; log.push('hold:released'); }); } } };
    vm.createContext(ctx);
    vm.runInContext(`
      var _historySessionKey = '', _historyGeneration = 0, _historyMoreBusy = false, _reviewListData = { pending: [], done: [] }, _historyCounts = null,
          _historyCursors = { pending: null, done: null }, _reviewListError = '', _reviewEarnings = { totals: null, doneTotals: null, items: {} }, _orderPollTimer = null,
          _reviewListLoading = false, _historyAppliedResponse = null, _historyMode = 'legacy', _reEditTabUser = null, _reviewListTruncated = false, _reviewSubTab = 'pending',
          _reviewEarningsReady = false, _reviewEarningsFirst = null, _rhReviewHold = null;
      var renders = [];
      function _historyKey(u) { return 'k|' + (u && u.phone8); }
      var _historyCoordinator = { load: function (k, fn) { return fn().then(function (v) { return { value: v, stale: false }; }); } };
      var __hist = null; function _fetchReviewHistory() { __log('history:start'); return __hist; }
      function __log(x) { logArr.push(x); }
      function renderReviewSubTab() { renders.push({ loading: _reviewListLoading, earn: !!(_reviewEarnings && _reviewEarnings.totals), n: _reviewListData.pending.length }); logArr.push('render:' + (_reviewListLoading ? 'loading' : 'list') + ':' + (_reviewEarnings && _reviewEarnings.totals ? 'earn' : 'noearn')); }
      function renderReviewSummary() { logArr.push('summary'); }
      function _rhErrMsg(e, f) { return f; }
      function _refreshReviewerHomeSession() { return Promise.resolve(null); }
      function _loadAllDoneHistory() {} function _scheduleOrderPendingRefresh() {} function _loadMissingCaptures() {}
    `, Object.assign(ctx, { logArr: log }) && ctx);
    ctx.__setHist = h => { vm.runInContext('__hist = __h;', Object.assign(ctx, { __h: h })); };
    ctx.__setHist(hist.p.then(v => v));
    for (const n of ['_fetchReviewEarningsState', '_reviewEarningsFirstFor', '_rhWaitMax', '_rhHoldReviewList', '_rhReleaseReviewList', '_applyReviewEarnings', '_loadReviewEarnings', 'loadReviewList']) vm.runInContext(extractFn(HOME, n) + '\nthis.' + n + ' = ' + n + ';', ctx);
    return { ctx, tm, log, earn, hist, earnFetches: () => earnFetches, renders: () => vm.runInContext('renders', ctx) };
  }
  const USER = { name: '김예시', phone8: '00000000', reviewerToken: 'tok' };
  const HISTORY = { ok: true, data: [{ isSubmitted: false, id: 1 }], counts: null };
  const EARN = { ok: true, totals: { count: 1, productTotal: 1000, reviewTotal: 500, grandTotal: 1500 }, doneTotals: null, items: {} };

  await t('③ 처음 불러올 때: 받을 예정 금액 요청이 목록 요청과 함께(먼저) 나가고, 목록은 그 값을 담아 한 번에 그려진다', async () => {
    const h = reviewListCtx({});
    const p = h.ctx.loadReviewList(USER);
    await flush();
    assert.strictEqual(h.earnFetches(), 1, '요약 요청은 목록 응답을 기다리지 않고 바로 나간다');
    assert.ok(h.log.indexOf('fetch:earn') >= 0 && h.log.indexOf('fetch:earn') < h.log.indexOf('history:start') + 3, '목록 요청 가까이에서 시작');
    h.hist.resolve(HISTORY); await flush();
    assert.ok(!h.renders().some(r => !r.loading), '요약이 오기 전에는 목록을 그리지 않는다(불러오는 중 줄 그대로)');
    h.earn.resolve(EARN); await p; await flush();
    const lists = h.renders().filter(r => !r.loading);
    assert.strictEqual(lists.length >= 1, true);
    assert.strictEqual(lists[0].earn, true, '처음 그린 목록에 이미 요약 값이 있다 — 나중에 위에 끼어들지 않는다');
    assert.strictEqual(h.earnFetches(), 1, '요청 수 불변(처음 한 번)');
    assert.strictEqual(vm.runInContext('_reviewEarningsReady', h.ctx), true);
  });

  await t('③ 요약이 목록보다 먼저 와도 똑같이 한 번에', async () => {
    const h = reviewListCtx({});
    const p = h.ctx.loadReviewList(USER); await flush();
    h.earn.resolve(EARN); await flush(); h.hist.resolve(HISTORY); await p; await flush();
    const lists = h.renders().filter(r => !r.loading);
    assert.strictEqual(lists[0].earn, true); assert.strictEqual(h.earnFetches(), 1);
  });

  await t('③ 요약이 1.5초 넘게 안 오면 기다리지 않고 목록부터 그린다(fail-open) — 늦게 오면 종전처럼 다시 그린다', async () => {
    const h = reviewListCtx({});
    const p = h.ctx.loadReviewList(USER); await flush();
    h.hist.resolve(HISTORY); await flush();
    assert.ok(!h.renders().some(r => !r.loading));
    await h.tm.advance(1400); assert.ok(!h.renders().some(r => !r.loading), '1.4초엔 아직');
    await h.tm.advance(200); await p;
    const first = h.renders().filter(r => !r.loading)[0];
    assert.ok(first && first.earn === false, '시간 초과 → 요약 없이 목록');
    h.earn.resolve(EARN); await flush();
    const last = h.renders().filter(r => !r.loading).pop();
    assert.strictEqual(last.earn, true, '늦게 온 요약은 종전처럼 반영');
    assert.strictEqual(h.earnFetches(), 1, '시간 초과해도 요청은 한 번뿐');
  });

  await t('③ (리뷰 P2) 첫 요약이 시간 초과로 멈춰 있어도, 다시 불러오기(강제)는 요약을 새로 요청한다 — 멈춘 첫 요청에 묶이지 않고, 뒤늦은 옛 값이 새 값을 덮지 않는다', async () => {
    const h = reviewListCtx({});
    const calls = [];
    h.ctx.fetch = url => {
      if (/review-earnings/.test(url)) { const d = deferred(); calls.push(d); return d.p.then(v => ({ json: async () => v })); }
      throw new Error('모르는 요청 ' + url);
    };
    const p = h.ctx.loadReviewList(USER); await flush();
    h.hist.resolve(HISTORY); await flush();
    await h.tm.advance(1600); await p; await flush();
    assert.strictEqual(calls.length, 1, '처음엔 한 번');
    const p2 = h.ctx.loadReviewList(USER, { force: true }); await flush();
    assert.strictEqual(calls.length, 2, '강제 다시 불러오기는 요약을 새로 요청한다(멈춘 첫 요청을 다시 쓰지 않는다)');
    const NEW = { ok: true, totals: { count: 2, productTotal: 1500, reviewTotal: 500, grandTotal: 2000 }, doneTotals: null, items: {} };
    calls[1].resolve(NEW); await flush(); await h.tm.advance(1600); await p2; await flush();
    assert.strictEqual(vm.runInContext('_reviewEarnings.totals.grandTotal', h.ctx), 2000);
    calls[0].resolve(EARN); await flush();
    assert.strictEqual(vm.runInContext('_reviewEarnings.totals.grandTotal', h.ctx), 2000, '멈췄던 첫 요청이 뒤늦게 와도 새 값을 덮지 않는다');
  });

  await t('③ 요약 요청이 실패해도 목록은 그려진다(요약 칸만 숨김 · 종전과 같다)', async () => {
    const h = reviewListCtx({ earningsMode: 'fail' });
    const p = h.ctx.loadReviewList(USER); await flush(); h.hist.resolve(HISTORY); await p; await flush();
    const lists = h.renders().filter(r => !r.loading);
    assert.ok(lists.length >= 1 && lists[0].earn === false);
    assert.strictEqual(vm.runInContext('_reviewEarnings.totals', h.ctx), null);
  });

  await t('③ 목록 요청이 실패해도 요약 때문에 멈추지 않는다(오류 화면 그대로)', async () => {
    const h = reviewListCtx({});
    vm.runInContext('__hist = Promise.reject(new Error("net"));', h.ctx);
    const p = h.ctx.loadReviewList(USER); await flush(); h.earn.resolve(EARN); await p; await flush();
    assert.ok(vm.runInContext('_reviewListError', h.ctx).length > 0, '오류 문구');
    assert.ok(h.renders().some(r => !r.loading));
  });

  await t('③ 이미 한 번 받은 뒤(탭 다시 열기·재조회)는 종전 그대로: 목록은 바로, 요약은 그 뒤에 다시 받는다', async () => {
    const h = reviewListCtx({});
    vm.runInContext('_reviewEarningsReady = true; _historySessionKey = "k|00000000"; _reviewListData = { pending: [{id:1}], done: [] };', h.ctx);
    const p = h.ctx.loadReviewList(USER); await flush();
    assert.strictEqual(h.earnFetches(), 0, '목록이 오기 전에는 요약을 부르지 않는다(종전)');
    h.hist.resolve(HISTORY); await flush();
    assert.ok(h.renders().some(r => !r.loading), '기다림 없이 바로 그린다');
    assert.strictEqual(h.earnFetches(), 1, '그 뒤 한 번 받는다(종전)');
    h.earn.resolve(EARN); await p; await flush();
  });

  await t('③ 조용한 재조회(silent)도 종전 그대로 — 목록을 요약 때문에 붙잡지 않는다', async () => {
    const h = reviewListCtx({});
    const p = h.ctx.loadReviewList(USER, { silent: true }); await flush();
    assert.strictEqual(h.earnFetches(), 0);
    h.hist.resolve(HISTORY); await flush();
    assert.ok(h.renders().some(r => !r.loading));
    h.earn.resolve(EARN); await p; await flush();
  });

  await t('③ 로그아웃·계정 바뀜으로 요약 준비 표시도 함께 지운다(두 곳)', () => {
    const n = (HOME.match(/_reviewEarnings\s*=\s*\{\s*totals:\s*null,\s*doneTotals:\s*null,\s*items:\s*\{\}\s*\}\s*;/g) || []).length;
    const m = (HOME.match(/_reviewEarningsReady\s*=\s*false/g) || []).length;
    assert.ok(m >= 3, '선언 1 + 초기화 2 이상: ' + m + ' (비우는 곳 ' + n + ')');
  });

  await t('③ 처음 불러오는 동안 [참여중·제출완료] 줄(.review-subtabs)과 목록 칸을 가렸다가, 목록이 그려지는 순간 함께 푼다', async () => {
    const h = reviewListCtx({});
    const p = h.ctx.loadReviewList(USER); await flush();
    assert.strictEqual(h.ctx.holds.length, 2, '[참여중·제출완료] 줄 + 목록 칸, 각각 한 번만 건다');
    assert.deepStrictEqual(h.ctx.holds.map(x => x.el.id).sort(), ['list', 'subtabs']); assert.ok(h.ctx.holds.every(x => x.ms > 0 && x.ms <= 3000));
    assert.notStrictEqual(h.ctx.window.__holdState, 'released', '목록 전에는 가린 채');
    h.hist.resolve(HISTORY); await flush(); h.earn.resolve(EARN); await p; await flush();
    assert.strictEqual(h.ctx.window.__holdState, 'released');
    const iList = h.log.findIndex(x => x.startsWith('render:list')), iRel = h.log.indexOf('hold:released');
    assert.ok(iList >= 0 && iRel > iList, '가림은 목록이 그려진 뒤에 풀린다: ' + h.log.join(','));
  });

  await t('③ 목록 요청이 실패해도(오류 화면) 가림이 풀린다 · 같은 로드의 겹친 호출은 한 번만 건다', async () => {
    const h = reviewListCtx({});
    vm.runInContext('__hist = Promise.reject(new Error("net"));', h.ctx);
    const p1 = h.ctx.loadReviewList(USER); const p2 = h.ctx.loadReviewList(USER); await flush(); h.earn.resolve(EARN); await Promise.all([p1, p2]); await flush();
    assert.strictEqual(h.ctx.holds.length, 2);
    assert.strictEqual(h.ctx.window.__holdState, 'released');
  });

  await t('③ 이미 목록이 있는 재조회·조용한 재조회는 가리지 않는다(종전 그대로)', async () => {
    const h = reviewListCtx({});
    vm.runInContext('_reviewListData = { pending: [{id:1}], done: [] }; _historySessionKey = "k|00000000"; _reviewEarningsReady = true;', h.ctx);
    const p = h.ctx.loadReviewList(USER); await flush(); h.hist.resolve(HISTORY); await flush(); h.earn.resolve(EARN); await p;
    assert.strictEqual(h.ctx.holds.length, 0);
    const h2 = reviewListCtx({}); const p2 = h2.ctx.loadReviewList(USER, { silent: true }); await flush(); h2.hist.resolve(HISTORY); await flush(); h2.earn.resolve(EARN); await p2;
    assert.strictEqual(h2.ctx.holds.length, 0);
  });

  await t('③ 도우미가 없으면(옛 캐시) 가리지 않고 종전 그대로 동작한다', async () => {
    const h = reviewListCtx({}); h.ctx.window = {};
    const p = h.ctx.loadReviewList(USER); await flush(); h.hist.resolve(HISTORY); await flush(); h.earn.resolve(EARN); await p;
    assert.strictEqual(h.ctx.holds.length, 0);
    assert.ok(h.renders().some(r => !r.loading));
  });

  await t('③ 「불러오는 중」 줄에는 rh-keep 이 붙어 있다(가려진 목록 칸 안에서도 보임) — 모양 클래스는 그대로(empty-state)', () => {
    const body = extractFn(HOME, 'renderReviewSubTab');
    assert.match(body, /<div class="empty-state rh-keep"><i class="fas fa-circle-notch fa-spin"><\/i> 불러오는 중\.\.\.<\/div>/);
    assert.ok(!/\.rh-keep\s*\{/.test(HOME), 'rh-keep 은 모양을 따로 정하지 않는다(보이기만)');
  });

  // ═══ ④ search-app.js 구매양식 — 위에 끼어드는 안내가 정리된 뒤에 폼을 보인다 ═══
  await t('④ search.html 이 도우미를 search-app.js 보다 먼저 싣는다(?v=)', () => {
    const a = SEARCH_HTML.search(/<script src="js\/layout-settle\.js\?v=\d{8}-[a-z0-9-]+"><\/script>/);
    const b = SEARCH_HTML.indexOf('<script src="js/search-app.js');
    assert.ok(a > 0 && a < b);
  });

  await t('④ _ofSettleHold: 구매양식 본문(#screenOrderForm main)을 응답들이 정리될 때까지만 숨긴다 · 도우미 없으면 종전', () => {
    const src = extractFn(SEARCH_JS, '_ofSettleHold');
    const calls = []; const main = { tag: 'main' };
    const mk = rh => ({ window: rh ? { RhSettle: { holdUntil: (...a) => calls.push(a) } } : {}, document: { querySelector: s => (s === '#screenOrderForm > main.screen-body' || s === '#screenOrderForm main.screen-body' ? main : null) } });
    const c1 = mk(true); vm.createContext(c1); vm.runInContext(src + '; this.f=_ofSettleHold;', c1);
    const ps = [Promise.resolve(), Promise.resolve()]; c1.f(ps);
    assert.strictEqual(calls.length, 1); assert.strictEqual(calls[0][0], main); assert.deepStrictEqual(calls[0][1], ps);
    assert.ok(calls[0][2] > 0 && calls[0][2] <= 3000);
    const c2 = mk(false); vm.createContext(c2); vm.runInContext(src + '; this.f=_ofSettleHold;', c2); c2.f(ps);
  });

  await t('④ initOrderFormMode 가 제공정보·상품 고르기·옵션·내정보 안내 요청의 약속을 모아 폼 숨김에 넘긴다', () => {
    const body = extractFn(SEARCH_JS, 'initOrderFormMode');
    assert.match(body, /_ofSettleHold\(\s*_ofSettle\s*\)/);
        for (const fn of ['_loadProviderInfo', '_ofpLoad', '_loadReviewerOptionData', '_precheckProfileGateOnEntry'])
      assert.ok(new RegExp('\\b' + fn + '\\b').test(body), fn + ' 은 여전히 불린다');
    assert.match(body, /const\s+_ofSettle\w*\s*=\s*\[\]/);
    for (const fn of ['_loadProviderInfo', '_ofpLoad', '_loadReviewerOptionData', '_precheckProfileGateOnEntry'])
      assert.ok(new RegExp('_ofSettle\\w*\\.push\\([^;]*' + fn).test(body), fn + ' 약속을 모은다');
    // 호출 수 불변 — 각 요청은 한 번씩만
    for (const fn of ['_loadProviderInfo(', '_ofpLoad(', '_loadReviewerOptionData(', '_precheckProfileGateOnEntry('])
      assert.strictEqual(body.split(fn).length - 1, 1, fn + ' 호출은 한 번');
  });

  await t('④ 이 안내들을 부르는 함수는 모두 async(약속) — 실패해도 던지지 않고 정리된다', () => {
    for (const fn of ['_loadProviderInfo', '_ofpLoad', '_loadReviewerOptionData', '_precheckProfileGateOnEntry'])
      assert.ok(new RegExp('async function ' + fn + '\\(').test(SEARCH_JS), fn + ' async');
  });

  console.log('\n' + passed + ' 통과 / ' + failed + ' 실패');
  if (failed) process.exit(1);
})().catch(e => { console.error(e); process.exit(1); });
