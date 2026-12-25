'use strict';
// 직원 화면(workdesk.html) 남은 덜컹 밀림(CLS) — 홈 `#hmwrap>div.hm-wrap` · 목록 뷰 `#viewroot>div.ovwrap` (결정 506).
// 운영 Cloudflare Web Analytics(2026-12-18, /workdesk 7일): `#hmwrap>div.hm-wrap` 0.185 × 8 · `#viewroot>div.ovwrap` 1.47 × 4 · `#wblMount` 0.389 × 2.
// 원인(가짜 서버 + 크롬으로 재현):
//  ① 홈: 작업 목록 박스(`#wblMount`)가 「불러오는 중」 → 목록으로 길어지며(관리자는 「오늘 확인할 것」도) 아래 빠른 메뉴·브리핑(`.hm-wrap`)을 통째로 민다.
//  ② 작업오더 뷰를 처음 여는(새로고침·딥링크) 윗줄 뒤집힘 폭 직원: 작업오더 뱃지는 이 뷰의 목록 응답이 채우는데 그 약속이 윗줄 뱃지 가림(결정 494)에 안 들어 있어
//     가림이 풀린 뒤 윗줄이 뒤집혀 본문 전체가 밀린다(0.2~0.9).
//  ③ 작업오더 `#wobody` 가 「불러오는 중」 줄을 안은 채 머리줄이 길어져 칸째 내려앉는다(0.08~0.2).
// 고침: ① 아래 칸만 visibility 로 가림(layout-settle.js 한 벌 · 1초) ② 작업오더 목록 약속을 윗줄 가림에 알림 ③ 「불러오는 중」 칸을 새 칸으로 갈아 끼움(같은 id·class).
// 이 파일은 그 장치를 실제로 실행해 확인한다(도우미는 진짜 js/layout-settle.js 를 vm 으로 돌린다). 옛 코드로: HOLS_FRONTEND_DIR=<옛 frontend 사본>.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const FE_DIR = process.env.HOLS_FRONTEND_DIR || path.join(__dirname, '..', '..', 'frontend');
const FE = p => { try { return fs.readFileSync(path.join(FE_DIR, p), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
const WD = FE('workdesk.html');
const SETTLE_SRC = FE('js/layout-settle.js');
let passed = 0, failed = 0;
const t = async (n, f) => { try { await f(); passed++; console.log('PASS ' + n); } catch (e) { failed++; console.log('FAIL ' + n + '\n     ' + String(e && e.message || e).split('\n')[0].slice(0, 240)); } };

function extractFn(src, name) {
  const i = src.indexOf('function ' + name + '(');
  assert.ok(i >= 0, name + ' 없음');
  const start = src.lastIndexOf('\n', i) + 1;
  const mm = /\)\s*\{/.exec(src.slice(i)); let depth = 0, j = i + mm.index + mm[0].length - 1;
  for (; j < src.length; j++) { if (src[j] === '{') depth++; else if (src[j] === '}' && --depth === 0) break; }
  return src.slice(start, j + 1);
}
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
  };
}
const flush = async () => { for (let k = 0; k < 40; k++) await Promise.resolve(); };
function deferred() { let resolve, reject; const p = new Promise((a, b) => { resolve = a; reject = b; }); return { p, resolve, reject }; }
function fakeEl(id) {
  const cls = new Set(); const styleWrites = [];
  const style = new Proxy({}, { set(o, k, v) { styleWrites.push([k, v]); o[k] = v; return true; } });
  return { id, style, styleWrites, _cls: cls, classList: { add: c => cls.add(c), remove: c => cls.delete(c), contains: c => cls.has(c) } };
}
function loadSettle(tm) {
  const doc = { head: { appendChild() {} }, createElement: () => ({ setAttribute() {} }), getElementById: () => null };
  const win = { document: doc };
  const ctx = { window: win, document: doc, setTimeout: tm.setTimeout, clearTimeout: tm.clearTimeout, Promise, console };
  vm.createContext(ctx); vm.runInContext(SETTLE_SRC, ctx);
  return win.RhSettle;
}

(async () => {
  // ═══ ① 홈 — 아래 칸 가림(_holdHomeBelow) ═══
  const homeCtx = (tm, { admin, noSettle, noMenu }) => {
    const menu = fakeEl('hm-wrap'), list = fakeEl('wblMount'), tck = fakeEl('tckHomeMount');
    const calls = [];
    const real = noSettle ? undefined : loadSettle(tm);
    const settle = real && { holdUntil: (el, ps, ms) => { calls.push({ el: el && el.id, n: ps.length, ms }); return real.holdUntil(el, ps, ms); } };
    const ctx = { window: { RhSettle: settle }, console,
      document: { querySelector: s => (s === '#hmwrap .hm-wrap' && !noMenu ? menu : null),
        getElementById: id => (id === 'wblMount' ? list : (id === 'tckHomeMount' && admin ? tck : null)) } };
    vm.createContext(ctx); vm.runInContext(extractFn(WD, '_holdHomeBelow') + '; this.f=_holdHomeBelow;', ctx);
    return { f: ctx.f, menu, list, calls };
  };
  await t('① 직원(AE): 목록 응답이 정리될 때까지만 빠른 메뉴·브리핑을 가린다 · 작업 목록 박스는 안 가린다 · 1초', async () => {
    const tm = fakeTimers(); const h = homeCtx(tm, { admin: false }); const tabs = deferred();
    h.f(tabs.p, Promise.resolve());
    assert.deepStrictEqual(h.calls.map(c => [c.el, c.ms]), [['hm-wrap', 1000]]);
    assert.ok(h.menu._cls.has('rh-hold'), '가림 클래스가 붙는다');
    assert.ok(!h.list._cls.has('rh-hold'), '작업 목록 박스는 그대로 보인다(「불러오는 중」 줄이 보여야 한다)');
    await flush(); assert.ok(h.menu._cls.has('rh-hold'), '응답 전엔 가림');
    tabs.resolve(); await flush(); assert.ok(!h.menu._cls.has('rh-hold'), '응답이 오면 풀린다');
  });
  await t('① 실패 응답도 · 1초가 지나도(응답 안 옴) 풀린다 — fail-open', async () => {
    const tm = fakeTimers(); const h = homeCtx(tm, { admin: false }); const tabs = deferred();
    h.f(tabs.p, null); tabs.reject(new Error('x')); await flush();
    assert.ok(!h.menu._cls.has('rh-hold'), '약속이 실패해도 「끝남」');
    const tm2 = fakeTimers(); const h2 = homeCtx(tm2, { admin: false }); h2.f(new Promise(() => {}), null);
    await tm2.advance(999); assert.ok(h2.menu._cls.has('rh-hold'), '999ms 에는 아직');
    await tm2.advance(2); assert.ok(!h2.menu._cls.has('rh-hold'), '1초(사용자 확정 2026-12-15)를 넘기지 않는다');
  });
  await t('① 관리자: 메뉴는 (목록 + 오늘 확인할 것) · 작업 목록 박스는 오늘 확인할 것만 기다린다', async () => {
    const tm = fakeTimers(); const h = homeCtx(tm, { admin: true }); const tabs = deferred(), tck = deferred();
    h.f(tabs.p, tck.p);
    assert.deepStrictEqual(h.calls.map(c => [c.el, c.n, c.ms]), [['hm-wrap', 2, 1000], ['wblMount', 1, 1000]]);
    tabs.resolve(); await flush();
    assert.ok(h.menu._cls.has('rh-hold') && h.list._cls.has('rh-hold'), '확인할 것이 아직이면 둘 다 가림');
    tck.resolve(); await flush();
    assert.ok(!h.menu._cls.has('rh-hold') && !h.list._cls.has('rh-hold'));
  });
  await t('① 관리자라도 목록을 이미 받아 둔 재방문(목록 약속 null): 메뉴는 확인할 것만 기다린다', async () => {
    const tm = fakeTimers(); const h = homeCtx(tm, { admin: true }); const tck = deferred();
    h.f(null, tck.p);
    assert.deepStrictEqual(h.calls.map(c => [c.el, c.n]), [['hm-wrap', 1], ['wblMount', 1]]);
  });
  await t('① 목록을 이미 받아 둔 직원 재방문(목록 약속 null · 확인할 것 없음): 가림 0 = 종전', () => {
    const tm = fakeTimers(); const h = homeCtx(tm, { admin: false });
    assert.strictEqual(h.f(null, null), null); assert.strictEqual(h.calls.length, 0);
    assert.ok(!h.menu._cls.has('rh-hold'));
  });
  await t('① 도우미가 없거나(옛 캐시) 칸이 없거나 던져도 가림 0 · 던지지 않는다', () => {
    const tm = fakeTimers();
    const a = homeCtx(tm, { admin: false, noSettle: true }); assert.doesNotThrow(() => a.f(new Promise(() => {}), null)); assert.ok(!a.menu._cls.has('rh-hold'));
    const b = homeCtx(tm, { admin: false, noMenu: true }); assert.doesNotThrow(() => b.f(new Promise(() => {}), null)); assert.strictEqual(b.calls.length, 0);
    const ctx = { window: { RhSettle: { holdUntil() { throw new Error('boom'); } } }, document: { querySelector: () => fakeEl('m'), getElementById: () => null }, console };
    vm.createContext(ctx); vm.runInContext(extractFn(WD, '_holdHomeBelow') + '; this.f=_holdHomeBelow;', ctx);
    assert.doesNotThrow(() => ctx.f(Promise.resolve(), null));
  });

  // ═══ ② _homeLoad 배선 — 요청 순서 불변 · 약속만 넘긴다 ═══
  const homeLoadBox = ({ tabsState, admin }) => {
    const order = []; const holds = []; const defs = {};
    const api = p => { const k = p.split('?')[0]; order.push(k); const d = deferred(); defs[k] = d; return d.p; };
    const ctx = { api, STATE: { tabsState }, _woSyncNavBadge() {}, _navBootNote: p => p, Promise, Number, String,
      _homeLoadTabs: () => { order.push('tabs'); const d = deferred(); defs.tabs = d; return d.p; },
      _loadCampPerm: () => { order.push('perm'); return Promise.resolve(); },
      _tckLoad: () => { order.push('tck'); const d = deferred(); defs.tck = d; return d.p; },
      _holdHomeBelow: (a, b) => { holds.push([a, b]); },
      document: { getElementById: id => (id === 'tckHomeMount' && admin ? {} : null) } };
    vm.createContext(ctx); vm.runInContext(extractFn(WD, '_homeLoad') + '; this.f=_homeLoad;', ctx);
    return { f: ctx.f, order, holds, defs };
  };
  await t('② _homeLoad: 요청 순서 불변(목록 → 권한 → 공고 → 작업오더 → 확인할 것) · 가림에는 목록·확인할 것 약속만 · 가림이 요청보다 뒤', async () => {
    const b = homeLoadBox({ tabsState: 'loading', admin: true });
    b.f(); await flush();
    assert.deepStrictEqual(b.order, ['tabs', 'perm', '/api/trackb/campaigns/list', '/api/trackb/work-orders/list', 'tck'], '요청 순서·수 불변');
    assert.strictEqual(b.holds.length, 1, '가림 판단은 한 번');
    assert.strictEqual(b.holds[0][0], b.defs.tabs.p, '목록 약속');
    assert.strictEqual(b.holds[0][1], b.defs.tck.p, '오늘 확인할 것 약속');
  });
  await t('② _homeLoad: 목록을 이미 받아 둔 재방문(tabsState ok)은 목록 약속을 넘기지 않는다', async () => {
    const b = homeLoadBox({ tabsState: 'ok', admin: false });
    b.f(); await flush();
    assert.strictEqual(b.holds[0][0], null); assert.ok(!b.holds[0][1] || typeof b.holds[0][1].then === 'function');
  });
  await t('② _homeLoad: 도우미 함수가 없는 곳(블록 단위 vm 가드)에서도 던지지 않는다 · 끝까지 기다린다(allSettled)', async () => {
    const ctx = { api: () => Promise.reject(new Error('x')), STATE: {}, _woSyncNavBadge() {}, _navBootNote: p => p, Promise, Number, String,
      _homeLoadTabs: () => Promise.resolve(), _loadCampPerm: () => Promise.resolve(), document: { getElementById: () => null } };
    vm.createContext(ctx); vm.runInContext(extractFn(WD, '_homeLoad') + '; this.f=_homeLoad;', ctx);
    await ctx.f();
  });

  // ═══ ③ 작업오더 — 목록 약속을 윗줄 뱃지 가림(결정 494)에 알린다 ═══
  // 결정 511(사용자 확정 2026-12-21): 권한·목록 요청은 같은 순간에 출발하고, 약속(`first`)은 **둘 다 끝나고 그린 뒤**에야 끝난다 — 506 의 「권한 다음 목록」 순서 단언은
  // 「같은 순간 출발 · 목록이 와야 끝남」으로 바뀐다(약속이 첫 로드 전체를 덮는다는 506 의 검사 의미는 그대로 + 권한까지 기다림을 더 강하게 본다).
  const ordersBox = () => {
    const calls = []; const noted = []; const loadPerm = deferred(), loadOrders = deferred();
    const viewroot = { innerHTML: '' };
    const NAVBOOT = { on: false, list: [] };
    const STATE = {};
    const ctx = { $: s => (s === '#viewroot' ? viewroot : null), Promise, STATE,
      _loadPerm: () => { calls.push('perm'); return loadPerm.p; }, _woListStart: () => { calls.push('list'); return { seq: 1, p: Promise.resolve(null) }; },
      _loadOrders: () => { calls.push('orders'); return loadOrders.p; }, _NAVBOOT: NAVBOOT };
    vm.createContext(ctx);
    vm.runInContext('function _navBootNote(p){ if(_NAVBOOT.on && p && typeof p.then===\'function\') _NAVBOOT.list.push(p); return p; }\n' + extractFn(WD, 'renderOrdersView') + '; this.f=renderOrdersView;', ctx);
    return { f: ctx.f, calls, NAVBOOT, loadPerm, loadOrders, viewroot };
  };
  await t('③ renderOrdersView: 부팅 중이면 「권한 + 목록」 첫 로드 전체를 약속으로 알린다 · 권한 → 목록 같은 순간 출발 · 목록 응답이 와야 끝난다', async () => {
    const o = ordersBox(); o.NAVBOOT.on = true;
    const done = o.f(); o.NAVBOOT.on = false;
    assert.strictEqual(o.NAVBOOT.list.length, 1, '약속 1개');
    let ended = false; o.NAVBOOT.list[0].then(() => { ended = true; });
    await flush(); assert.deepStrictEqual(o.calls, ['perm', 'list'], '결정 511: 권한과 목록 요청이 같은 순간에(권한 → 목록 순)');
    o.loadPerm.resolve(); await flush(); assert.deepStrictEqual(o.calls, ['perm', 'list', 'orders'], '권한이 끝나면 그리는 쪽(_loadOrders)이 이어진다');
    assert.ok(!ended, '목록 응답 전엔 안 끝남');
    o.loadOrders.resolve(); await flush(); assert.ok(ended, '목록이 끝나면 끝남');
    await done;
    assert.ok(/불러오는 중/.test(o.viewroot.innerHTML) && /id="wohead"/.test(o.viewroot.innerHTML) && /id="wobody"/.test(o.viewroot.innerHTML), '종전 틀 그대로');
  });
  await t('③ renderOrdersView: 부팅 중이 아니면(메뉴 클릭) 아무것도 모으지 않는다 · 도우미 함수가 없어도 던지지 않는다', async () => {
    const o = ordersBox(); const done = o.f(); assert.strictEqual(o.NAVBOOT.list.length, 0);
    o.loadPerm.resolve(); o.loadOrders.resolve(); await done;
    const calls = [];
    const ctx = { $: () => ({ innerHTML: '' }), Promise, STATE: {}, _loadPerm: () => Promise.resolve(), _woListStart: () => ({ seq: 1, p: Promise.resolve(null) }), _loadOrders: () => { calls.push('o'); return Promise.resolve(); } };
    vm.createContext(ctx); vm.runInContext(extractFn(WD, 'renderOrdersView') + '; this.f=renderOrdersView;', ctx);
    await ctx.f(); assert.deepStrictEqual(calls, ['o']);
  });
  await t('③ 실제 가림: 목록 약속이 가림 목록에 들어가면 응답이 올 때까지 #viewroot 가림(1초) — _holdViewrootForNavBadges 와 맞물림', async () => {
    const tm = fakeTimers(); const S = loadSettle(tm);
    const vroot = fakeEl('viewroot');
    const ctx = { window: { RhSettle: S }, document: { getElementById: id => (id === 'viewroot' ? vroot : null) }, _navBadgeFlipRisk: () => true, console };
    vm.createContext(ctx); vm.runInContext(extractFn(WD, '_holdViewrootForNavBadges') + '; this.f=_holdViewrootForNavBadges;', ctx);
    const o = ordersBox(); o.NAVBOOT.on = true; const done = o.f(); o.NAVBOOT.on = false;
    ctx.f(o.NAVBOOT.list.splice(0));
    assert.ok(vroot._cls.has('rh-hold'));
    o.loadPerm.resolve(); await flush(); assert.ok(vroot._cls.has('rh-hold'), '권한만 와서는 안 풀림');
    o.loadOrders.resolve(); await flush(); assert.ok(!vroot._cls.has('rh-hold'), '목록이 오면 풀림');
    await done;
  });

  // ═══ ④ 「불러오는 중」 칸 교체 ═══
  const mountBox = (initial) => {
    const doc = {}; const nodes = {};
    const mk = (id, kids, text) => {
      const n = { id, children: kids, firstElementChild: kids[0] || null, textContent: text, parentNode: null, _fresh: false,
        cloneNode(deep) { assert.strictEqual(deep, false, '자식은 복사하지 않는다'); const c = mk(id, [], ''); c._fresh = true; c.className = n.className; return c; } };
      return n;
    };
    const parent = { replaceChild(nw, old) { assert.strictEqual(nodes[old.id], old); nodes[old.id] = nw; nw.parentNode = parent; old.parentNode = null; }, };
    const kid = { classList: { contains: c => c === 'empty' } };
    const body = mk('wobody', initial === 'loading' ? [kid] : [], initial === 'loading' ? '불러오는 중…' : '표');
    if (initial === 'two') { body.children = [kid, kid]; }
    body.parentNode = parent; body.className = 'x'; nodes.wobody = body;
    doc.getElementById = id => nodes[id] || null;
    const ctx = { document: doc }; vm.createContext(ctx);
    vm.runInContext(extractFn(WD, '_freshLoadingMount') + '; this.f=_freshLoadingMount;', ctx);
    return { f: ctx.f, nodes, body };
  };
  await t('④ _freshLoadingMount: 「불러오는 중」 줄만 든 칸은 같은 id·class 의 빈 새 칸으로 바뀐다', () => {
    const m = mountBox('loading'); const nw = m.f('wobody');
    assert.ok(nw && nw._fresh && nw !== m.body && m.nodes.wobody === nw && nw.id === 'wobody' && nw.className === 'x');
  });
  await t('④ _freshLoadingMount: 이미 목록이 든 칸 · 칸이 없음 · 던짐 = 그대로(바꾸지 않음)', () => {
    const m = mountBox('table'); assert.strictEqual(m.f('wobody'), m.body); assert.strictEqual(m.nodes.wobody, m.body);
    const m2 = mountBox('two'); assert.strictEqual(m2.f('wobody'), m2.body);
    assert.strictEqual(m.f('nope'), null);
    const ctx = { document: { getElementById() { throw new Error('boom'); } } }; vm.createContext(ctx);
    vm.runInContext(extractFn(WD, '_freshLoadingMount') + '; this.f=_freshLoadingMount;', ctx); assert.strictEqual(ctx.f('x'), null);
  });
  await t('④ _loadOrders: 응답이 오면 머리줄·본문을 그리기 직전에 「불러오는 중」 칸을 교체한다(순서 · 한 줄 가드)', () => {
    const src = extractFn(WD, '_loadOrders');
    const a = src.indexOf("_freshLoadingMount('wobody')"), b = src.indexOf('_renderWoHead();');
    assert.ok(a > 0 && b > a, '교체가 그리기보다 앞');
    assert.ok(/typeof _freshLoadingMount==='function'/.test(src), 'typeof 가드(블록 단위 vm 가드 관용구)');
    assert.ok(/\{ _woSyncNavBadge\(\); return; \}\s*_renderWoHead\(\);/.test(src), '화면을 떠났는지 보는 가드와 그리기는 붙어 있다(기존 가드 workdeskFormLink 가 이 모양을 본다)');
  });

  // ═══ ⑤ 배선 · 최종 화면 불변 ═══
  await t('⑤ _homeLoad 는 가림 판단을 요청을 다 시작한 뒤에 한 번 부른다(typeof 가드) · 새 요청 문자열 0', () => {
    const src = extractFn(WD, '_homeLoad');
    assert.ok(/typeof _holdHomeBelow==='function'/.test(src));
    assert.ok(src.indexOf('_holdHomeBelow(') > src.indexOf('_tckLoad()'), '약속이 다 만들어진 뒤');
    assert.ok(src.indexOf('await Promise.allSettled(') > src.indexOf('_holdHomeBelow('), '기다리기 전에 가림');
    const urls = src.match(/\/api\/[a-z\-\/]+/g) || [];
    assert.deepStrictEqual([...new Set(urls)].sort(), ['/api/trackb/campaigns/list', '/api/trackb/work-orders/list']);
  });
  await t('⑤ 가림 CSS 사본 0 · 가림 외 스타일 쓰기 0 — 가림은 layout-settle.js 의 rh-hold(visibility) 하나', () => {
    assert.ok(!/\.rh-hold\s*\{/.test(WD), 'workdesk.html 에 rh-hold CSS 사본 금지');
    for (const n of ['_holdHomeBelow', '_freshLoadingMount']) {
      const src = extractFn(WD, n);
      assert.ok(!/\.style\b|visibility|display|min-height|\.height/.test(src), n + ' 은 style 을 직접 만지지 않는다');
    }
    const css = /\.rh-hold\{[^}]*\}/.exec(SETTLE_SRC);
    assert.ok(css && /visibility:hidden/.test(css[0]) && !/display|height|margin|padding/.test(css[0].replace('visibility:hidden', '')));
  });
  await t('⑤ 홈 CSS(.hm-wrap 등)는 이번에 안 바뀐다 — 최종 화면 불변의 정적 확인', () => {
    assert.ok(/\.hm-wrap\{display:grid;grid-template-columns:minmax\(0,1fr\) 300px;gap:14px;align-items:start;margin-top:16px\}/.test(WD));
    assert.ok(/#hmwrap\{max-width:1380px;padding:18px 22px 34px\}/.test(WD));
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
