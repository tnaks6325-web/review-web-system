'use strict';
// 직원 화면(workdesk.html) 입금관리 「입금 대상 선택」(`#pmbody>div.lgwrap>section.pmselect`) 덜컹 밀림(CLS) — 게이지·미리 보낸 돈 요청 먼저 출발 (결정 509).
// 원인: 입금관리는 입금대상 집계(+회차)가 와서 표를 그린 **다음에야** 게이지(`_pmGaugeRefresh`)·미리 보낸 돈(`_pmPrefundRefresh`) 요청이 출발한다.
//       두 칸(`#pmGauge`·`#pmPrefund`)은 표 위에 있고 응답이 오면 그 자리에서 커져 아래 `pmselect` 와 돈 표를 통째로 민다(운영 0.221 · 가짜 서버 0.243/폰 0.425~0.835).
// 고침(사용자 확정 2026-12-18 · 안 B): 요청 **수·주소·인증·캐시는 그대로**, 출발 시점만 집계와 같은 순간으로 당긴다. 아무것도 가리지 않는다.
//   먼저 온 응답은 STATE 에 두었다가 첫 그림(_pmRender)이 최종 모양으로 한 번에 그린다.
// 이 파일은 진짜 renderPaymentView·_pmLoad·_pmGaugeRefresh·_pmPrefundRefresh·_pmEarlyStart·_pmEarlyTake 를 vm 으로 돌리고 응답 시점을 우리가 정한다.
// 옛 코드로: PGE_FRONTEND_DIR=<옛 frontend 사본>.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const FE_DIR = process.env.PGE_FRONTEND_DIR || path.join(__dirname, '..', '..', 'frontend');
const WD = fs.readFileSync(path.join(FE_DIR, 'workdesk.html'), 'utf8');
let passed = 0, failed = 0;
const t = async (n, f) => { try { await f(); passed++; console.log('PASS ' + n); } catch (e) { failed++; console.log('FAIL ' + n + '\n     ' + String(e && e.message || e).split('\n')[0].slice(0, 260)); } };

function extractFn(src, name, async_) {
  const head = (async_ ? 'async function ' : 'function ') + name + '(';
  const i = src.indexOf(head);
  if (i < 0) return '';
  const start = src.lastIndexOf('\n', i) + 1;
  const mm = /\)\s*\{/.exec(src.slice(i)); let depth = 0, j = i + mm.index + mm[0].length - 1;
  for (; j < src.length; j++) { if (src[j] === '{') depth++; else if (src[j] === '}' && --depth === 0) break; }
  return src.slice(start, j + 1);
}
const flush = async () => { for (let k = 0; k < 60; k++) await Promise.resolve(); };
function deferred() { let resolve, reject; const p = new Promise((a, b) => { resolve = a; reject = b; }); return { p, resolve, reject }; }

// 가짜 화면 — 칸(id)마다 innerHTML 쓰기 기록. #viewroot 를 다시 쓰면 #pmhead/#pmbody 새 칸, _pmPaint(진짜 _pmRender 모양) 는 #pmGauge/#pmPrefund 새 칸.
function mkEnv(opt = {}) {
  const els = new Map(); const apiLog = []; const waiting = []; const paints = []; let clock = 1000000;
  const mk = id => { const e = { id, writes: [], _h: '' }; Object.defineProperty(e, 'innerHTML', { configurable: true, get() { return e._h; }, set(v) { e._h = v; e.writes.push(v); } }); return e; };
  // 「불러오는 중」 줄 하나만 든 #pmbody — _freshLoadingMount 가 읽는 모양(자식 1개 .empty · 글자 · 부모 · cloneNode(false))
  const loadingBody = e => { e.children = [{ classList: { contains: c => c === 'empty' } }]; e.firstElementChild = e.children[0]; e.textContent = '불러오는 중…';
    e.parentNode = { replaceChild: (n, o) => { els.set(o.id, n); } }; e.cloneNode = () => { const n = mk(e.id); n.children = []; n.firstElementChild = null; n.textContent = ''; n.parentNode = e.parentNode; n.cloneNode = e.cloneNode; n.fresh = true; return n; }; return e; };
  const put = id => { const e = mk(id); if (id === 'pmbody') loadingBody(e); els.set(id, e); return e; };
  const doc = { getElementById: id => els.get(id) || null, visibilityState: 'visible', querySelector: s => (/pmworklist/.test(s) && els.get('pmbody') ? { scrollTop: 0 } : null) };
  const STATE = { view: 'payment' };
  const ctx = { STATE, document: doc, console, Promise, Date: { now: () => clock }, setTimeout, clearTimeout, AbortController,
    $: sel => els.get(String(sel).replace(/^#/, '')) || null,
    esc: s => String(s == null ? '' : s),
    _wdErr: () => 'err',
    _pmFilterState: () => ({ manager: '' }),
    _pmBankPollStart() {}, _pmLoadArchive() {}, _pmBankRefresh() { ctx.__bank = (ctx.__bank || 0) + 1; },
    _pmRenderWorkList() { ctx.__worklist = (ctx.__worklist || 0) + 1; },
    _pmKey: it => it.k,
    _pmGaugeHtml: () => !STATE.pmGauge ? 'G:받는중' : (STATE.pmGauge.error ? 'G:실패:' + STATE.pmGauge.error : 'G:' + STATE.pmGauge.tag),
    _pmPrefundHtml: () => !STATE.pmPrefund ? 'P:받는중' : (STATE.pmPrefund.error ? 'P:실패:' + STATE.pmPrefund.error : 'P:' + STATE.pmPrefund.tag),
    _pmPaint() {   // 진짜 _pmRender 처럼: 첫 그림에서 두 칸을 STATE 의 그 순간 값으로 한 번에 그린다
      const body = els.get('pmbody'); if (!body) return;
      const g = put('pmGauge'); g.innerHTML = ctx._pmGaugeHtml();
      const p = put('pmPrefund'); p.innerHTML = ctx._pmPrefundHtml();
      paints.push({ gauge: g._h, prefund: p._h, apiCount: apiLog.length });
    },
    api: (url, opts) => { const d = deferred(); apiLog.push(url); waiting.push({ url, d, opts }); return d.p; },
  };
  // #viewroot 를 쓰면 머리줄·본문 칸을 새로 만든다
  els.set('viewroot', (() => { const e = mk('viewroot'); Object.defineProperty(e, 'innerHTML', { get() { return e._h; }, set(v) { e._h = v; e.writes.push(v); put('pmhead'); put('pmbody'); els.delete('pmGauge'); els.delete('pmPrefund'); } }); return e; })());
  vm.createContext(ctx);
  const m = /^let _pmEarly[^\n]*$/m.exec(WD);
  vm.runInContext('let _pmGaugeBusy=false; let _pmPrefundBusy=false; let _pmLoadInFlight=null,_pmLoadGeneration=0;' + (m ? m[0] : ''), ctx);
  const fns = [['_pmTargetsUrl'], ['_pmEarlyStart'], ['_pmEarlyRedo'], ['_pmEarlyTake'], ['_pmGaugeRefresh', 1], ['_pmPrefundRefresh', 1], ['_pmLoad', 1], ['renderPaymentView', 1]].concat(opt.fresh ? [['_freshLoadingMount']] : []);
  vm.runInContext(fns.map(([n, a]) => extractFn(WD, n, a)).join('\n'), ctx);
  const pend = (needle, n = 0) => waiting.filter(w => w.url.includes(needle) && !w.done)[n];
  const settle = (needle, val, n = 0) => { const w = pend(needle, n); assert.ok(w, needle + ' 요청이 없다'); w.done = true; if (val instanceof Error) w.d.reject(val); else w.d.resolve(val); return w; };
  const T = { ok: true, items: [], summary: {} };
  return { ctx, STATE, els, apiLog, waiting, paints, pend, settle, T, tick: ms => { clock += ms; },
    run: code => vm.runInContext(code, ctx),
    count: needle => apiLog.filter(u => u.includes(needle)).length };
}
const GAUGE = tag => ({ ok: true, gauge: { tag }, tag });
const PRE = tag => ({ ok: true, today: {}, works: [], tag });

(async () => {
  await t('0) 새 도우미가 있다 · renderPaymentView 가 집계를 부른 직후 같은 순간에 두 요청을 출발시킨다(소스)', () => {
    assert.ok(extractFn(WD, '_pmEarlyStart'), '_pmEarlyStart 없음');
    assert.ok(extractFn(WD, '_pmEarlyTake'), '_pmEarlyTake 없음');
    const r = extractFn(WD, 'renderPaymentView', true);
    assert.match(r, /_pmLoad\(\)[^\n]*\n[^]*_pmEarlyStart\(\)[^]*await /, '집계 요청을 먼저 부르고(그 요청이 맨 앞) 같은 순간에 두 요청을 출발시킨다');
  });

  await t('1) 입금관리를 열면 집계가 오기 전에 집계·회차·게이지·미리 보낸 돈 4요청이 한꺼번에 출발한다 — 집계가 맨 앞', async () => {
    const E = mkEnv(); E.ctx.renderPaymentView();   // await 하지 않는다 — 같은 순간
    assert.deepStrictEqual(E.apiLog, ['/api/trackb/payment/targets', '/api/trackb/payment/batches?limit=30', '/api/trackb/payment/payback-gauge', '/api/trackb/payment/prefund']);
  });

  await t('2) 게이지·미리 보낸 돈이 집계보다 먼저 오면: 첫 그림이 이미 최종 모양 — 그 뒤 두 칸에 쓰기 0 · 요청 수 그대로(4)', async () => {
    const E = mkEnv(); const done = E.ctx.renderPaymentView();
    E.settle('payback-gauge', GAUGE('g1')); E.settle('payment/prefund', PRE('p1')); await flush();
    assert.strictEqual(E.paints.length, 0, '집계가 오기 전엔 아무것도 그리지 않는다(숨김 0 · 「불러오는 중」 그대로)');
    assert.strictEqual(E.els.get('pmbody').writes.length, 0);
    E.settle('payment/targets', E.T); E.settle('payment/batches', { ok: true, items: [] }); await done;
    assert.deepStrictEqual(E.paints.map(p => [p.gauge, p.prefund]), [['G:g1', 'P:p1']], '자리표시 없이 최종 모양으로 한 번에');
    assert.strictEqual(E.els.get('pmGauge').writes.length, 1); assert.strictEqual(E.els.get('pmPrefund').writes.length, 1, '그 뒤 자라는 쓰기 없음');
    assert.strictEqual(E.apiLog.length, 4, '요청 수 불변(집계·회차·게이지·미리 보낸 돈)');
    assert.strictEqual(E.count('payback-gauge'), 1); assert.strictEqual(E.count('payment/prefund'), 1);
    assert.strictEqual(E.ctx.__bank, 1, '통장 확인은 종전 그대로 그림 뒤에 한 번');
  });

  await t('3) 응답이 그림 뒤에 오면 종전처럼 그려진 자리표시 칸에 채운다 · 요청 수 4', async () => {
    const E = mkEnv(); const done = E.ctx.renderPaymentView();
    E.settle('payment/targets', E.T); E.settle('payment/batches', { ok: true, items: [] }); await done;
    assert.deepStrictEqual(E.paints.map(p => [p.gauge, p.prefund]), [['G:받는중', 'P:받는중']]);
    E.settle('payback-gauge', GAUGE('g2')); await flush();
    assert.strictEqual(E.els.get('pmGauge').innerHTML, 'G:g2');
    E.settle('payment/prefund', PRE('p2')); await flush();
    assert.strictEqual(E.els.get('pmPrefund').innerHTML, 'P:p2');
    assert.ok(E.ctx.__worklist >= 1, '미리 보낸 돈이 오면 작업 줄 「남은 돈」 칸을 채운다(종전)');
    assert.strictEqual(E.apiLog.length, 4);
  });

  await t('4) 한쪽만 먼저 오면 그쪽은 최종 모양, 다른 쪽은 자리표시 → 늦게 채움', async () => {
    const E = mkEnv(); const done = E.ctx.renderPaymentView();
    E.settle('payback-gauge', GAUGE('g3')); await flush();
    E.settle('payment/targets', E.T); E.settle('payment/batches', { ok: true, items: [] }); await done;
    assert.deepStrictEqual(E.paints.map(p => [p.gauge, p.prefund]), [['G:g3', 'P:받는중']]);
    assert.strictEqual(E.els.get('pmGauge').writes.length, 1);
    E.settle('payment/prefund', PRE('p3')); await flush();
    assert.strictEqual(E.els.get('pmPrefund').innerHTML, 'P:p3');
    assert.strictEqual(E.apiLog.length, 4);
  });

  await t('5) 실패는 종전과 같다 — 먼저 온 실패/던짐은 같은 오류 문구로 그려지고 표는 그대로 · 요청 수 4', async () => {
    const E = mkEnv(); const done = E.ctx.renderPaymentView();
    E.settle('payback-gauge', { ok: false, error: 'intranet_denied' });
    E.settle('payment/prefund', new Error('net')); await flush();
    E.settle('payment/targets', E.T); E.settle('payment/batches', { ok: true, items: [] }); await done;
    assert.deepStrictEqual(E.paints.map(p => [p.gauge, p.prefund]), [['G:실패:intranet_denied', 'P:실패:intranet_unreachable']]);
    assert.strictEqual(E.paints.length, 1, '표는 한 번 그려졌다');
    assert.strictEqual(E.apiLog.length, 4);
    // 게이지가 던지면 intranet_unreachable (종전 문구 그대로)
    const F = mkEnv(); const d2 = F.ctx.renderPaymentView();
    F.settle('payback-gauge', new Error('x')); F.settle('payment/targets', F.T); F.settle('payment/batches', { ok: true, items: [] }); await d2;
    assert.strictEqual(F.paints[0].gauge, 'G:실패:intranet_unreachable');
  });

  await t('6) 집계가 실패해도 게이지·미리 보낸 돈은 그대로 두었다가 「다시 시도」 성공 때 쓴다 — 다시 부르지 않는다(60초 안)', async () => {
    const E = mkEnv(); const done = E.ctx.renderPaymentView();
    E.settle('payback-gauge', GAUGE('g6')); E.settle('payment/prefund', PRE('p6'));
    E.settle('payment/targets', { ok: false, error: 'boom' }); E.settle('payment/batches', { ok: true, items: [] }); await done;
    assert.strictEqual(E.paints.length, 0, '실패 문구만 · 표 없음(종전)');
    E.ctx._pmLoad(); E.settle('payment/targets', E.T, 0); E.settle('payment/batches', { ok: true, items: [] }, 0); await flush();
    assert.deepStrictEqual(E.paints.map(p => [p.gauge, p.prefund]), [['G:g6', 'P:p6']]);
    assert.strictEqual(E.count('payback-gauge'), 1); assert.strictEqual(E.count('payment/prefund'), 1);
  });

  await t('6b) 먼저 출발한 요청이 60초보다 오래 전 것이면(집계가 한참 걸렸다) 그림 때 종전처럼 다시 받는다', async () => {
    const E = mkEnv(); const done = E.ctx.renderPaymentView();
    E.settle('payback-gauge', GAUGE('old')); E.settle('payment/prefund', PRE('old')); await flush();
    E.tick(61000);
    E.settle('payment/targets', E.T); E.settle('payment/batches', { ok: true, items: [] }); await done;
    assert.strictEqual(E.count('payback-gauge'), 2); assert.strictEqual(E.count('payment/prefund'), 2, '오래된 값은 종전 경로(그림 뒤)로 한 번 더');
  });

  await t('7) 첫 그림 뒤의 새로고침(_pmLoad(true)) · 다시 받기 경로는 종전 그대로 — 그림 뒤에 두 요청을 부른다', async () => {
    const E = mkEnv(); const done = E.ctx.renderPaymentView();
    E.settle('payback-gauge', GAUGE('g')); E.settle('payment/prefund', PRE('p'));
    E.settle('payment/targets', E.T); E.settle('payment/batches', { ok: true, items: [] }); await done;
    assert.strictEqual(E.apiLog.length, 4);
    E.ctx._pmLoad(true); E.settle('payment/targets', E.T, 0); E.settle('payment/batches', { ok: true, items: [] }, 0); await flush();
    assert.strictEqual(E.count('payback-gauge'), 2); assert.strictEqual(E.count('payment/prefund'), 2, '새로고침마다 종전처럼 한 번씩');
    E.settle('payback-gauge', GAUGE('x')); E.settle('payment/prefund', PRE('x')); await flush();
    E.ctx._pmGaugeRefresh(true); assert.ok(E.apiLog[E.apiLog.length - 1].endsWith('payback-gauge?force=1'), '다시 받기 = ?force=1');
    E.settle('payback-gauge', GAUGE('y')); await flush();
    E.ctx._pmPrefundRefresh(true); assert.ok(E.apiLog[E.apiLog.length - 1].endsWith('payment/prefund?force=1'));
    assert.strictEqual(E.STATE.pmPrefund, null, '다시 받기는 먼저 칸을 「받는 중」으로(종전)');
  });

  await t('8) 입금관리를 닫았다 다시 열면 옛 응답이 새 화면을 덮지 않는다 — 옛 응답은 버리고 새 화면이 새로 받는다', async () => {
    const E = mkEnv(); E.ctx.renderPaymentView();                       // 첫 열기: 게이지 요청 G1 출발(아직 안 옴)
    E.STATE.view = 'orders'; E.STATE.view = 'payment';
    const done2 = E.ctx.renderPaymentView();                            // 다시 열기
    assert.strictEqual(E.count('payback-gauge'), 1, '아직 첫 요청이 가는 중이라 겹쳐 보내지 않는다(중복 가드)');
    E.settle('payback-gauge', GAUGE('OLD')); await flush();             // 옛 화면 응답
    assert.notStrictEqual(E.STATE.pmGauge && E.STATE.pmGauge.tag, 'OLD', '옛 응답은 상태를 덮지 않는다');
    assert.strictEqual(E.count('payback-gauge'), 2, '새 화면이 새로 받는다');
    E.settle('payback-gauge', GAUGE('NEW')); await flush();
    assert.strictEqual(E.STATE.pmGauge.tag, 'NEW');
    // 같은 일이 미리 보낸 돈에도(던짐 포함)
    E.settle('payment/prefund', new Error('late')); await flush();
    assert.strictEqual(E.STATE.pmPrefund && E.STATE.pmPrefund.error, undefined, '옛 화면의 실패도 새 화면 상태로 새지 않는다');
    assert.strictEqual(E.count('payment/prefund'), 2);
    E.settle('payment/prefund', PRE('NEWP')); E.settle('payment/targets', E.T); E.settle('payment/batches', { ok: true, items: [] }); await done2;   // 두 번째 열기의 집계는 가는 중인 첫 요청을 같이 쓴다(종전)
    assert.deepStrictEqual(E.paints.map(p => [p.gauge, p.prefund]).pop(), ['G:NEW', 'P:NEWP']);
  });

  await t('8b) 옛 화면 응답이 올 때 입금관리 화면이 아니면(다른 메뉴로 갔다) 다시 받지 않는다', async () => {
    const E = mkEnv(); E.ctx.renderPaymentView(); E.ctx.renderPaymentView();
    E.STATE.view = 'orders';
    E.settle('payback-gauge', GAUGE('OLD')); await flush();
    assert.strictEqual(E.count('payback-gauge'), 1);
  });

  await t('9) 칸이 다시 그려졌어도(담당자 바꾸기 등) 응답은 그때 있는 칸에 쓴다 — 옛 칸·없는 칸에 쓰지 않고 던지지 않는다', async () => {
    const E = mkEnv(); const done = E.ctx.renderPaymentView();
    E.settle('payment/targets', E.T); E.settle('payment/batches', { ok: true, items: [] }); await done;
    const oldG = E.els.get('pmGauge'); E.ctx._pmPaint();                // 담당자 바꾸기 = 표 다시 그리기(새 칸)
    const newG = E.els.get('pmGauge'); assert.notStrictEqual(oldG, newG);
    E.settle('payback-gauge', GAUGE('g9')); await flush();
    assert.strictEqual(newG.innerHTML, 'G:g9'); assert.ok(!oldG.writes.includes('G:g9'));
    E.els.delete('pmPrefund');                                          // 칸이 없는 사이(다른 화면) — 던지지 않는다
    E.settle('payment/prefund', PRE('p9')); await flush();
    assert.strictEqual(E.STATE.pmPrefund.tag, 'p9');
  });

  await t('10) (덤) 첫 그림 직전에 「불러오는 중」 칸을 새 칸으로 갈아 끼운다(윗줄이 처음 그려지며 칸째 내려앉는 0.03~0.07 밀림 방지) · 실패 문구 칸은 그대로', async () => {
    const E = mkEnv({ fresh: true }); const body0 = E.els.get('pmbody'); const done = E.ctx.renderPaymentView();
    const b1 = E.els.get('pmbody'); assert.ok(b1.children.length === 1, '열린 직후엔 「불러오는 중」 칸');
    E.settle('payment/targets', E.T); E.settle('payment/batches', { ok: true, items: [] }); await done;
    assert.ok(E.els.get('pmbody').fresh, '그림 직전에 새 칸으로 갈렸다'); assert.notStrictEqual(E.els.get('pmbody'), b1);
    // 집계 실패 → 오류 문구가 든 칸은 갈지 않는다(입력·스크롤이 있는 칸 보호는 506 과 같은 규칙)
    const F = mkEnv({ fresh: true }); const d2 = F.ctx.renderPaymentView(); const fb = F.els.get('pmbody');
    F.settle('payment/targets', { ok: false }); F.settle('payment/batches', { ok: true, items: [] }); await d2;
    assert.strictEqual(F.els.get('pmbody'), fb); assert.strictEqual(F.paints.length, 0);
    // 도우미가 없으면(typeof 가드) 종전 그대로
    const G = mkEnv(); const d3 = G.ctx.renderPaymentView(); const gb = G.els.get('pmbody');
    G.settle('payment/targets', G.T); G.settle('payment/batches', { ok: true, items: [] }); await d3;
    assert.strictEqual(G.els.get('pmbody'), gb);
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})();
