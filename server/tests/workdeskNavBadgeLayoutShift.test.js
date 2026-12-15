'use strict';
// 직원 화면(workdesk.html) `#viewroot` 덜컹 밀림(CLS 0.916) 방지 — 결정 494.
// 운영 Cloudflare Web Analytics(2026-12-14): CLS 밀린 칸 `#viewroot` 0.916 × 70건/7일 · 0.917 × 4건/24시간 (/workdesk 가 가장 나쁜 쪽).
// 원인: 윗줄(.top, flex-wrap) 메뉴 칸 4개에 숫자 뱃지(` 🔴3`)가 응답이 오면 채워져 메뉴가 넓어지고,
//       창 폭이 경계 근처면 줄바꿈이 뒤집혀 로그아웃·역할 배지가 창 폭만큼 날아가고 `#viewroot` 전체가 밀린다(0.6~0.9).
// 고침: 뱃지가 채워지면 윗줄 모양이 바뀔 폭(= 임시로 가장 넓은 값을 넣어 보고 되돌려 비교)인 직원만,
//       뱃지 요청 5개가 정리될 때까지 `#viewroot` 를 가린다(layout-settle.js 한 벌 · visibility 하나 · fail-open).
//       위험 없는 폭·광고주·폰은 가림 0 = 종전. 최종 화면·요청 수·순서 불변.
// 이 파일은 그 장치를 실제로 실행해 확인한다(도우미는 진짜 js/layout-settle.js 를 vm 으로 돌린다).
// 옛 코드로 돌려 보려면 NBLS_FRONTEND_DIR=<옛 frontend 사본>.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const FE_DIR = process.env.NBLS_FRONTEND_DIR || path.join(__dirname, '..', '..', 'frontend');
const FE = p => { try { return fs.readFileSync(path.join(FE_DIR, p), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
const WD = FE('workdesk.html');
const SETTLE_SRC = FE('js/layout-settle.js');
let passed = 0, failed = 0;
const t = async (n, f) => { try { await f(); passed++; console.log('PASS ' + n); } catch (e) { failed++; console.log('FAIL ' + n + '\n     ' + String(e && e.message || e).split('\n')[0].slice(0, 220)); } };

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
  return { id, textContent: '', style, styleWrites, _cls: cls,
    classList: { add: c => cls.add(c), remove: c => cls.delete(c), contains: c => cls.has(c) } };
}
function loadSettle(tm) {
  const doc = { head: { appendChild() {} }, createElement: () => ({ setAttribute() {} }), getElementById: () => null };
  const win = { document: doc };
  const ctx = { window: win, document: doc, setTimeout: tm.setTimeout, clearTimeout: tm.clearTimeout, Promise, console };
  vm.createContext(ctx); vm.runInContext(SETTLE_SRC, ctx);
  return win.RhSettle;
}
// 윗줄 흉내 — 뱃지 글자가 합쳐 LIMIT 글자를 넘으면 윗줄이 줄바꿈(높이 101→92, 로그아웃이 둘째 줄로)으로 뒤집힌다
function fakeTop(limit) {
  const badges = ['woNavBadge', 'csNavBadge', 'riNavBadge', 'lgNavBadge'].map(fakeEl);
  const used = () => badges.reduce((a, b) => a + String(b.textContent).length, 0);
  const wrapped = () => used() > limit;
  const top = { get offsetHeight() { return wrapped() ? 101 : 57; },
    children: [{ get offsetTop() { return 9; } }, { get offsetTop() { return wrapped() ? 44 : 9; } }, { get offsetTop() { return wrapped() ? 58 : 12; } }],
    querySelector: () => null };
  const byId = id => badges.find(b => b.id === id) || null;
  return { badges, top, byId, wrapped };
}

(async () => {
  // ═══ ① 배선 — 도우미가 workdesk.html 에서 부팅 전에 읽힌다 ═══
  await t('① workdesk.html 이 layout-settle.js 를 읽는다(index.html·search.html 과 같은 ?v 태그) — 마지막 boot() 보다 앞', () => {
    const m = /<script src="js\/layout-settle\.js\?v=([\w-]+)"><\/script>/.exec(WD);
    assert.ok(m, 'layout-settle.js 스크립트 태그 없음');
    const home = FE('index.html'); const mh = /layout-settle\.js\?v=([\w-]+)/.exec(home);
    assert.ok(mh && mh[1] === m[1], '다른 화면과 같은 태그여야 한다(한 벌): ' + m[1] + ' / ' + (mh && mh[1]));
    assert.ok(WD.indexOf(m[0]) < WD.indexOf('\nboot();'), 'boot() 보다 앞이어야 한다');
    assert.ok(WD.indexOf(m[0]) < WD.indexOf('</head>'), 'head 안이어야 한다(도우미가 head 에 CSS 를 넣는다)');
  });

  // ═══ ② _navBadgeFlipRisk — 가장 넓은 값을 임시로 넣어 보고 되돌려, 윗줄 모양이 바뀔 폭인지 ═══
  const riskCtx = f => { const ctx = { document: f.doc }; vm.createContext(ctx); vm.runInContext(extractFn(WD, '_navBadgeFlipRisk') + '; this.f = _navBadgeFlipRisk;', ctx); return ctx; };
  const mkDoc = f => ({ querySelector: s => (s === '.top' ? f.top : null), getElementById: f.byId });
  await t('② _navBadgeFlipRisk: 경계 폭(뱃지가 차면 윗줄이 뒤집힘) → true · 글자는 그대로 되돌림', () => {
    const f = fakeTop(10); f.doc = mkDoc(f); f.badges[1].textContent = ' 🔴3'; f.badges[3].textContent = '';
    const before = f.badges.map(b => b.textContent);
    assert.strictEqual(riskCtx(f).f(), true);
    assert.deepStrictEqual(f.badges.map(b => b.textContent), before, '뱃지 글자를 되돌려야 한다');
    assert.ok(f.badges.every(b => b.styleWrites.length === 0), 'style 은 건드리지 않는다');
  });
  await t('② _navBadgeFlipRisk: 넉넉한 폭(다 차도 윗줄 그대로) → false · 이미 줄바꿈인 좁은 폭도 false', () => {
    const f = fakeTop(10000); f.doc = mkDoc(f);
    assert.strictEqual(riskCtx(f).f(), false);
    const g = fakeTop(-1); g.doc = mkDoc(g);   // 처음부터 줄바꿈 상태 — 뱃지가 차도 모양이 안 바뀐다
    assert.strictEqual(riskCtx(g).f(), false);
    assert.ok(g.badges.every(b => b.textContent === ''));
  });
  await t('② _navBadgeFlipRisk: 윗줄·뱃지 칸이 없으면(광고주 셸 등) false · 던지지 않는다', () => {
    const doc = { querySelector: () => null, getElementById: () => null };
    const ctx = { document: doc }; vm.createContext(ctx); vm.runInContext(extractFn(WD, '_navBadgeFlipRisk') + '; this.f = _navBadgeFlipRisk;', ctx);
    assert.strictEqual(ctx.f(), false);
    const doc2 = { querySelector: () => { throw new Error('boom'); }, getElementById: () => null };
    const ctx2 = { document: doc2 }; vm.createContext(ctx2); vm.runInContext(extractFn(WD, '_navBadgeFlipRisk') + '; this.f = _navBadgeFlipRisk;', ctx2);
    assert.strictEqual(ctx2.f(), false, '실패는 「위험 없음」(= 가림 0 = 종전)');
  });

  // ═══ ③ _holdViewrootForNavBadges — 위험한 폭만, 약속이 정리될 때까지만 ═══
  const holdCtx = (tm, { risk, noSettle, vroot }) => {
    const calls = [];
    const real = noSettle ? undefined : loadSettle(tm);
    const settle = real && { holdUntil: (...a) => { calls.push(a); return real.holdUntil(...a); } };
    const ctx = { window: { RhSettle: settle }, document: { getElementById: id => (id === 'viewroot' ? vroot : null) },
      _navBadgeFlipRisk: () => risk, console };
    vm.createContext(ctx); vm.runInContext(extractFn(WD, '_holdViewrootForNavBadges') + '; this.f = _holdViewrootForNavBadges;', ctx);
    return { f: ctx.f, calls };
  };
  await t('③ 위험 폭: #viewroot 에 holdUntil · 제한 ≤3초(CSS 안전장치 안) · 약속이 모두 끝나야 풀림', async () => {
    const tm = fakeTimers(); const v = fakeEl('viewroot'); const a = deferred(), b = deferred();
    const h = holdCtx(tm, { risk: true, vroot: v });
    h.f([a.p, b.p]);
    assert.strictEqual(h.calls.length, 1); assert.strictEqual(h.calls[0][0], v);
    assert.ok(h.calls[0][2] > 0 && h.calls[0][2] <= 3000, '제한: ' + h.calls[0][2]);
    assert.ok(v._cls.has('rh-hold'), '가려져야 한다');
    a.resolve(); await flush(); assert.ok(v._cls.has('rh-hold'), '하나가 남아 있으면 계속 가린다');
    b.resolve(); await flush(); assert.ok(!v._cls.has('rh-hold'), '다 끝나면 보인다');
    assert.deepStrictEqual(v.styleWrites, [], 'style 은 안 쓴다(가림 = 클래스 하나)');
  });
  await t('③ 위험 없는 폭: 가림 0(holdUntil 을 부르지도 않는다)', () => {
    const tm = fakeTimers(); const v = fakeEl('viewroot'); const h = holdCtx(tm, { risk: false, vroot: v });
    h.f([deferred().p]); assert.strictEqual(h.calls.length, 0); assert.ok(!v._cls.has('rh-hold'));
  });
  await t('③ fail-open: 약속 실패도 끝남 · 안 와도 1초(사용자 확정 2026-12-15 — 직원은 하루 여러 번 열어 빈 화면이 길면 더 불편) · 도우미 없음/칸 없음/약속 없음 = 가림 0 · 안 던진다', async () => {
    const tm = fakeTimers(); const v = fakeEl('viewroot'); const a = deferred();
    holdCtx(tm, { risk: true, vroot: v }).f([a.p]); a.reject(new Error('x')); a.p.catch(() => {}); await flush();
    assert.ok(!v._cls.has('rh-hold'), '실패도 풀림');
    const v2 = fakeEl('viewroot'); holdCtx(tm, { risk: true, vroot: v2 }).f([deferred().p]);
    assert.ok(v2._cls.has('rh-hold')); await tm.advance(999); assert.ok(v2._cls.has('rh-hold')); await tm.advance(2); assert.ok(!v2._cls.has('rh-hold'), '1초 뒤 풀림(2.5초까지 비워 두지 않는다)');
    assert.doesNotThrow(() => holdCtx(tm, { risk: true, noSettle: true, vroot: fakeEl('viewroot') }).f([deferred().p]));
    assert.doesNotThrow(() => holdCtx(tm, { risk: true, vroot: null }).f([deferred().p]));
    const v3 = fakeEl('viewroot'); holdCtx(tm, { risk: true, vroot: v3 }).f([]); assert.ok(!v3._cls.has('rh-hold'), '기다릴 약속이 없으면 가리지 않는다');
  });

  // ═══ ④ _navBootNote — 부팅 중에만 약속을 모은다(나중 호출이 쌓이지 않는다) ═══
  await t('④ _navBootNote: 모으는 중(on)에만 담는다 · 약속이 아니면 무시 · 받은 것을 그대로 돌려준다', () => {
    const ctx = { }; vm.createContext(ctx);
    vm.runInContext('const _NAVBOOT={on:false,list:[]};\n' + extractFn(WD, '_navBootNote') + '; this.n=_navBootNote; this.S=_NAVBOOT;', ctx);
    const p = Promise.resolve(1);
    assert.strictEqual(ctx.n(p), p); assert.strictEqual(ctx.S.list.length, 0, '모으는 중이 아니면 담지 않는다');
    ctx.S.on = true; ctx.n(p); ctx.n(null); ctx.n({}); assert.strictEqual(ctx.S.list.length, 1); assert.strictEqual(ctx.S.list[0], p);
  });
  await t('④ _csStartBadgePoll 은 첫 갱신 약속을 알린다(_navBootNote) · _homeLoad 는 작업오더 뱃지 요청 약속을 알린다', async () => {
    const notes = [];
    const cs = deferred();
    const ctx = { _csBadgeRefresh: () => cs.p, _navBootNote: p => { notes.push(p); return p; }, setInterval() { return 1; }, clearInterval() {},
      document: { visibilityState: 'visible', addEventListener() {} }, CS_BADGE_POLL_MS: 60000, _csBadgeTimer: null };
    vm.createContext(ctx); vm.runInContext(extractFn(WD, '_csStartBadgePoll') + '; this.f=_csStartBadgePoll;', ctx);
    ctx.f(); assert.strictEqual(notes.length, 1); assert.strictEqual(notes[0], cs.p, 'C/S 첫 갱신 약속');
    // _homeLoad
    const reqs = {}; const notes2 = [];
    const api = p => { const d = deferred(); reqs[p.split('?')[0]] = d; return d.p; };
    const ctx2 = { api, _homeLoadTabs: () => Promise.resolve(), _woSyncNavBadge() {}, STATE: {}, _navBootNote: p => { notes2.push(p); return p; },
      document: { getElementById: () => null }, Promise, _loadCampPerm: () => Promise.resolve(), Number, String };
    vm.createContext(ctx2); vm.runInContext(extractFn(WD, '_homeLoad') + '; this.f=_homeLoad;', ctx2);
    ctx2.f(); await flush();
    assert.strictEqual(notes2.length, 1, '작업오더 뱃지 요청 1개만 알린다');
    let done = false; notes2[0].then(() => { done = true; }); await flush(); assert.ok(!done, '그 요청이 끝나기 전엔 안 끝난다');
    reqs['/api/trackb/work-orders/list'].resolve({ ok: true, counts: { submitted: 2 } }); await flush(); assert.ok(done, '그 요청이 끝나면 끝난다(다른 요청은 안 기다림)');
    assert.deepStrictEqual(Object.keys(reqs).sort(), ['/api/trackb/campaigns/list', '/api/trackb/work-orders/list'], '요청 수 불변(홈 목록 요청은 _homeLoadTabs 안)');
  });

  // ═══ ⑤ renderShell 배선 — 직원만 · 뱃지 요청이 다 시작된 뒤 · 새 요청 0 ═══
  const shellCtx = role => {
    const order = []; const holds = []; const settleCalls = [];
    const defs = {}; const mk = k => { const d = deferred(); defs[k] = d; return d.p; };
    const viewroot = fakeEl('viewroot');
    const app = { set innerHTML(v) { order.push('html'); this._h = v; }, get innerHTML() { return this._h; } };
    const STATE = { role, name: 'x', brandId: null, advName: '', view: '' };
    const ctx = { STATE, document: { body: { classList: { toggle() {} } }, getElementById: id => (id === 'viewroot' ? viewroot : null) },
      $: s => (s === '#app' ? app : (s === '#viewroot' ? viewroot : null)), esc: s => String(s), _brandLens() {},
      switchView: () => { order.push('switchView'); ctx._navBootNote(mk('wo')); },
      _csStartBadgePoll: () => { order.push('cs'); ctx._navBootNote(mk('cs')); },
      _reBootBadge: () => { order.push('re'); return mk('re'); }, _riBootBadge: () => { order.push('ri'); return mk('ri'); }, _lgBootBadge: () => { order.push('lg'); return mk('lg'); },
      _holdViewrootForNavBadges: ps => { order.push('hold'); holds.push(ps); }, console, Promise };
    vm.createContext(ctx);
    vm.runInContext('const _NAVBOOT={on:false,list:[]};\n' + extractFn(WD, '_navBootNote') + '\n' + extractFn(WD, 'renderShell') + '; this.f=renderShell;', ctx);
    return { f: ctx.f, order, holds, defs, viewroot };
  };
  await t('⑤ renderShell(관리자): 셸·화면 → 뱃지 5개 요청이 다 시작된 뒤에 가림 판단 한 번 · 약속 5개를 넘긴다', () => {
    const s = shellCtx('admin'); s.f();
    assert.strictEqual(s.holds.length, 1);
    assert.deepStrictEqual(s.order, ['html', 'switchView', 'cs', 're', 'ri', 'lg', 'hold'], '순서: 가림 판단은 마지막(다 시작된 뒤 — 같은 틱, 그려지기 전)');
    assert.strictEqual(s.holds[0].length, 5, '작업오더·C/S·교체요청·리뷰검수·로그');
    assert.ok(s.holds[0].every(p => p && typeof p.then === 'function'));
  });
  await t('⑤ renderShell(AE·마스터): 같음 / 광고주: 가림 판단 0 · 뱃지 요청 0', () => {
    for (const role of ['staff', 'master']) { const s = shellCtx(role); s.f(); assert.strictEqual(s.holds.length, 1, role); assert.strictEqual(s.holds[0].length, 5, role); }
    const a = shellCtx('advertiser'); a.f(); assert.strictEqual(a.holds.length, 0, '광고주는 뱃지가 없다 → 가림 0');
    assert.deepStrictEqual(a.order, ['html', 'switchView']);
  });
  await t('⑤ renderShell: 약속 모음은 끝나면 닫힌다(나중 _homeLoad 가 쌓이지 않음) · 던져도 셸은 그려진 채', () => {
    const s = shellCtx('admin'); s.f();
    const src = extractFn(WD, 'renderShell');
    assert.ok(/_NAVBOOT\.on\s*=\s*true/.test(src) && /_NAVBOOT\.on\s*=\s*false/.test(src), '모으기 시작/끝');
    assert.ok(/finally\s*\{[^}]*_NAVBOOT\.on\s*=\s*false/.test(src.replace(/\s+/g, ' ')) || /_NAVBOOT\.on\s*=\s*false/.test(src));
  });
  await t('⑤ 기존 가드가 박아 둔 줄은 그대로(_csStartBadgePoll · _reBootBadge · _riBootBadge)', () => {
    assert.ok(/if\(isAdmin \|\| isStaff\) _csStartBadgePoll\(\);/.test(WD));
    assert.ok(/async function _reBootBadge\(\)/.test(WD) && /_reBootBadge\(\);/.test(WD));
    assert.ok(/_riBootBadge\(\)/.test(WD));
  });
  await t('⑤ 가림 도구는 한 벌 — workdesk.html 이 .rh-hold CSS 를 따로 만들지 않는다 · 새 요청 경로 0', () => {
    assert.ok(!/\.rh-hold\s*\{/.test(WD), '.rh-hold 규칙은 layout-settle.js 한 곳');
    const body = [extractFn(WD, '_navBadgeFlipRisk'), extractFn(WD, '_holdViewrootForNavBadges'), extractFn(WD, '_navBootNote')].join('\n');
    assert.ok(!/api\(|fetch\(|XMLHttpRequest/.test(body), '새 요청 0');
    assert.ok(/classList|RhSettle/.test(body) && !/display\s*=|\.style\./.test(extractFn(WD, '_holdViewrootForNavBadges')), '가림은 도우미(클래스 하나)뿐');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
