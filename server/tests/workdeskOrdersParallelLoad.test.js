'use strict';
// 직원 화면(workdesk.html) 작업오더 뷰 — 권한(/api/trackb/perm)과 목록(/api/trackb/work-orders/list)을 **같은 순간에 출발**(결정 511 · 사용자 확정 2026-12-21).
// 결정 506 「새 요청을 더하거나 요청 순서를 바꾸지 않는다(권한·목록 병렬화 포함 — 별도 결정)」가 따로 결정하라고 남긴 그 요청 순서 변경에 대한 사용자 승인.
// 종전: renderOrdersView 가 `await _loadPerm(); await _loadOrders();` — 권한 응답을 받은 뒤에야 목록 요청이 나가 왕복이 한 번 더 걸렸다.
// 지금: 두 요청이 같은 순간에 나가고, **둘 다 끝난 뒤에만** 그린다(편집 허용명단·편집 버튼이 최종 권한으로 그려진다 — 깜빡임 0).
// 이 파일은 진짜 함수(_loadPerm·_woListStart·_loadOrders·renderOrdersView)를 vm 으로 꺼내 deferred 가짜 api 로 실행한다. 옛 코드로: ORD_FRONTEND_DIR=<옛 frontend 사본>.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const FE_DIR = process.env.ORD_FRONTEND_DIR || path.join(__dirname, '..', '..', 'frontend');
const WD = fs.readFileSync(path.join(FE_DIR, 'workdesk.html'), 'utf8');
let passed = 0, failed = 0;
const t = async (n, f) => { try { await f(); passed++; console.log('PASS ' + n); } catch (e) { failed++; console.log('FAIL ' + n + '\n     ' + String(e && e.message || e).split('\n')[0].slice(0, 260)); } };

function hasFn(name) { return WD.indexOf('function ' + name + '(') >= 0; }
function extractFn(src, name) {
  const i = src.indexOf('function ' + name + '(');
  assert.ok(i >= 0, name + ' 없음');
  let start = src.lastIndexOf('\n', i) + 1;
  const mm = /\)\s*\{/.exec(src.slice(i)); let depth = 0, j = i + mm.index + mm[0].length - 1;
  for (; j < src.length; j++) { if (src[j] === '{') depth++; else if (src[j] === '}' && --depth === 0) break; }
  return src.slice(start, j + 1);
}
const flush = async () => { for (let k = 0; k < 60; k++) await Promise.resolve(); };
function deferred() { let resolve, reject; const p = new Promise((a, b) => { resolve = a; reject = b; }); return { p, resolve, reject }; }
const PERM = '/api/trackb/perm', LIST = '/api/trackb/work-orders/list';

// 진짜 함수들 + 가짜 화면/통신. 그리기(_renderWoHead·_renderWoBody)는 「그 순간의 권한」을 기록한다.
function mkBox(init) {
  const calls = []; const draws = []; const notes = []; const wobody = { innerHTML: '불러오는 중…' }; const viewroot = { innerHTML: '' };
  const STATE = Object.assign({ canEdit: null, canManageEditors: null, woStatus: '', woq: '', woRecon: false, view: 'orders' }, init || {});
  const els = { '#wobody': wobody, '#wohead': { innerHTML: '' }, '#viewroot': viewroot };
  const ctx = {
    STATE, Promise, URLSearchParams, console, Object, Array, String, Number, Boolean, JSON,
    $: s => els[s] || null,
    esc: s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])),
    api: p => { const d = deferred(); calls.push({ path: p, d }); return d.p; },
    _freshLoadingMount() {}, _woSyncNavBadge() {}, _rcAllowed: () => false, _rcLoad() {},
    _renderWoHead() { draws.push({ part: 'head', canEdit: STATE.canEdit, cme: STATE.canManageEditors, wo: STATE.wo }); },
    _renderWoBody() { draws.push({ part: 'body', canEdit: STATE.canEdit, cme: STATE.canManageEditors, wo: STATE.wo }); },
    _NAVBOOT: { on: true, list: notes },
  };
  vm.createContext(ctx);
  const names = ['_wdLoadFailHtml', '_loadPerm'].concat(hasFn('_woListStart') ? ['_woListStart'] : [], ['_loadOrders', 'renderOrdersView']);
  vm.runInContext('function _navBootNote(p){ if(_NAVBOOT.on && p && typeof p.then===\'function\') _NAVBOOT.list.push(p); return p; }\n'
    + names.map(n => extractFn(WD, n)).join('\n')
    + '\nthis.f={renderOrdersView,_loadOrders,_loadPerm};', ctx);
  const find = (prefix, nth) => calls.filter(c => c.path.startsWith(prefix))[nth || 0];
  return { ctx, STATE, calls, draws, notes, wobody, viewroot, f: ctx.f, find,
    perm: v => find(PERM).d.resolve(v), list: (v, n) => find(LIST, n).d.resolve(v),
    paths: () => calls.map(c => c.path) };
}
const PERM_OK = (ce, cme) => ({ ok: true, canEdit: ce, canManageEditors: cme });
const LIST_OK = (extra) => Object.assign({ ok: true, data: [{ id: 'wo1' }], counts: { submitted: 1 } }, extra || {});

(async () => {
  await t('① 두 요청이 어느 쪽 응답보다 먼저 같은 순간에 나간다(권한 → 목록 순으로 출발 · 요청은 딱 2개)', async () => {
    const b = mkBox(); const done = b.f.renderOrdersView();
    assert.deepStrictEqual(b.paths(), [PERM, LIST], '응답 하나도 안 왔는데 두 요청이 모두 나가 있어야 한다');
    b.perm(PERM_OK(true, true)); b.list(LIST_OK()); await done;
    assert.deepStrictEqual(b.paths(), [PERM, LIST], '요청 수·주소 불변');
  });
  await t('② 목록만 먼저 와도 그리지 않는다 — 권한이 와야 그린다(편집 불가 모습이 깜빡이지 않음)', async () => {
    const b = mkBox(); const done = b.f.renderOrdersView();
    b.list(LIST_OK()); await flush(); assert.strictEqual(b.draws.length, 0, '권한 전에는 그림 0');
    b.perm(PERM_OK(true, true)); await done;
    assert.ok(b.draws.length >= 1);
    for (const d of b.draws) { assert.strictEqual(d.canEdit, true); assert.strictEqual(d.cme, true, '머리줄이 그려질 때 이미 최종 권한(편집 허용명단 버튼 보임)'); }
  });
  await t('② 권한만 먼저 와도 그리지 않는다 — 목록이 와야 그린다 · 그림은 최종 권한으로', async () => {
    const b = mkBox(); const done = b.f.renderOrdersView();
    b.perm(PERM_OK(true, true)); await flush(); assert.strictEqual(b.draws.length, 0);
    b.list(LIST_OK()); await done; assert.ok(b.draws.length >= 1 && b.draws.every(d => d.canEdit === true && d.cme === true));
  });
  for (const order of ['권한 먼저', '목록 먼저']) {
    await t('③ canEdit 우선순위(' + order + '): 목록이 boolean 이면 목록 값이 최종 — 종전(권한 쓰기 → 목록 쓰기)과 같다', async () => {
      for (const [pe, le, want] of [[false, true, true], [true, false, false], [true, true, true], [false, false, false]]) {
        const b = mkBox(); const done = b.f.renderOrdersView();
        if (order === '권한 먼저') { b.perm(PERM_OK(pe, true)); await flush(); b.list(LIST_OK({ canEdit: le })); } else { b.list(LIST_OK({ canEdit: le })); await flush(); b.perm(PERM_OK(pe, true)); }
        await done; assert.strictEqual(b.STATE.canEdit, want, `perm=${pe} list=${le}`);
        assert.ok(b.draws.length >= 1 && b.draws.every(d => d.canEdit === want), '그림이 본 값 = 최종 값');
      }
    });
    await t('③ canEdit 우선순위(' + order + '): 목록에 canEdit 이 없거나 boolean 이 아니면 권한 값 그대로', async () => {
      for (const le of [undefined, null, 'yes', 1]) {
        const b = mkBox(); const done = b.f.renderOrdersView();
        if (order === '권한 먼저') { b.perm(PERM_OK(true, false)); await flush(); b.list(LIST_OK({ canEdit: le })); } else { b.list(LIST_OK({ canEdit: le })); await flush(); b.perm(PERM_OK(true, false)); }
        await done; assert.strictEqual(b.STATE.canEdit, true, String(le)); assert.strictEqual(b.STATE.canManageEditors, false);
      }
    });
  }
  await t('④ 권한 통신 실패 + 목록 정상: canEdit=false · canManageEditors=null(굳히지 않음 · 결정 460) · 목록은 그려진다', async () => {
    const b = mkBox(); const done = b.f.renderOrdersView();
    b.list(LIST_OK()); await flush(); b.find(PERM).d.reject(new TypeError('Failed to fetch')); await done;
    assert.strictEqual(b.STATE.canEdit, false); assert.strictEqual(b.STATE.canManageEditors, null);
    assert.ok(b.draws.length >= 1 && b.draws.every(d => d.canEdit === false && d.cme === null)); assert.deepStrictEqual(b.STATE.wo, [{ id: 'wo1' }]);
  });
  await t('④ 권한 응답이 「권한 없음」: 종전처럼 굳힌다(다음 진입에 다시 묻지 않음)', async () => {
    const b = mkBox(); const done = b.f.renderOrdersView(); b.perm({ ok: true, canEdit: false, canManageEditors: false }); b.list(LIST_OK()); await done;
    assert.strictEqual(b.STATE.canEdit, false); assert.strictEqual(b.STATE.canManageEditors, false);
  });
  await t('⑤ 목록 통신 실패(권한 정상): 종전 실패 상자 + [다시 시도] · 권한은 정상 반영 · 던지지 않음', async () => {
    const b = mkBox(); const done = b.f.renderOrdersView();
    b.perm(PERM_OK(true, true)); await flush(); b.find(LIST).d.reject(new SyntaxError("Unexpected token '<'")); await done;
    assert.ok(b.wobody.innerHTML.includes('작업오더를 불러오지 못했습니다') && b.wobody.innerHTML.includes('_loadOrders()'), b.wobody.innerHTML);
    assert.strictEqual(b.draws.length, 0); assert.strictEqual(b.STATE.canEdit, true); assert.strictEqual(b.STATE.canManageEditors, true);
  });
  await t('⑤ 목록이 권한보다 먼저 거절돼도 「처리 안 된 거절」이 생기지 않는다 · 서버 거절(ok:false)도 같은 상자', async () => {
    const seen = []; const h = e => seen.push(e); process.on('unhandledRejection', h);
    try {
      const b = mkBox(); const done = b.f.renderOrdersView();
      b.find(LIST).d.reject(new Error('boom')); await flush(); await new Promise(r => setTimeout(r, 20));
      b.perm(PERM_OK(false, false)); await done; await new Promise(r => setTimeout(r, 20));
      assert.strictEqual(seen.length, 0, '처리 안 된 거절 ' + seen.length); assert.ok(b.wobody.innerHTML.includes('불러오지 못했습니다'));
      const c = mkBox(); const d2 = c.f.renderOrdersView(); c.perm(PERM_OK(true, true)); c.list({ ok: false }); await d2;
      assert.ok(c.wobody.innerHTML.includes('작업오더를 불러오지 못했습니다'));
    } finally { process.removeListener('unhandledRejection', h); }
  });
  await t('⑥ 권한이 이미 캐시됨: 목록 요청 하나만 나가고 응답이 오면 곧바로 그린다(종전과 같다)', async () => {
    const b = mkBox({ canEdit: true, canManageEditors: true }); const done = b.f.renderOrdersView();
    assert.deepStrictEqual(b.paths(), [LIST]); b.list(LIST_OK({ canEdit: false })); await done;
    assert.strictEqual(b.STATE.canEdit, false, '목록 boolean 이 최종'); assert.strictEqual(b.STATE.canManageEditors, true);
    assert.ok(b.draws.length >= 1);
  });
  await t('⑥ canManageEditors 만 모르면(통신 실패 뒤 재진입) 권한을 다시 묻는다 — 두 요청 동시', async () => {
    const b = mkBox({ canEdit: false, canManageEditors: null }); const done = b.f.renderOrdersView();
    assert.deepStrictEqual(b.paths(), [PERM, LIST]); b.perm(PERM_OK(true, true)); b.list(LIST_OK()); await done;
    assert.strictEqual(b.STATE.canManageEditors, true);
  });
  await t('⑦ 필터·검색어가 있어도 목록 주소(쿼리)는 종전 그대로 한 곳에서 만든다', async () => {
    const b = mkBox({ woStatus: 'submitted', woq: '가습기 A' }); const done = b.f.renderOrdersView();
    assert.deepStrictEqual(b.paths(), [PERM, LIST + '?status=submitted&q=%EA%B0%80%EC%8A%B5%EA%B8%B0+A']);
    b.perm(PERM_OK(true, true)); b.list(LIST_OK()); await done;
  });
  await t('⑧ 새 목록 호출(필터 바꿈·새 오더 알림·다시 시도)이 있으면 그 호출이 이긴다 — 권한 대기 중이어도 옛 첫 응답이 새 목록을 덮지 않는다', async () => {
    const b = mkBox(); const done = b.f.renderOrdersView();
    b.STATE.woStatus = 'revision'; const second = b.f._loadOrders();
    assert.strictEqual(b.calls.filter(c => c.path.startsWith(LIST)).length, 2);
    b.list(LIST_OK({ data: [{ id: 'new' }] }), 1); b.list(LIST_OK({ data: [{ id: 'old' }] }), 0); b.perm(PERM_OK(true, true));
    await Promise.all([done, second]);
    assert.deepStrictEqual(b.STATE.wo, [{ id: 'new' }], '새 요청의 결과가 최종');
    assert.ok(b.draws.length >= 1 && b.draws.every(d => d.wo[0].id === 'new' && d.cme === true), '그려진 것은 새 목록 + 최종 권한뿐');
  });
  await t('⑧ 새 호출의 목록이 권한보다 먼저 와도(새 오더 알림 · 첫 0.5초) 권한을 기다린 뒤 그린다 — 「편집 허용명단」 버튼이 빠지지 않는다', async () => {
    const b = mkBox(); const done = b.f.renderOrdersView(); const second = b.f._loadOrders();
    b.list(LIST_OK({ data: [{ id: 'new' }] }), 1); await flush(); assert.strictEqual(b.draws.length, 0, '권한 전에는 그림 0');
    b.perm(PERM_OK(true, true)); b.list(LIST_OK({ data: [{ id: 'old' }] }), 0); await Promise.all([done, second]);
    assert.ok(b.draws.length >= 1 && b.draws.every(d => d.wo[0].id === 'new' && d.cme === true));
  });
  await t('⑧ 다른 호출자(권한 대기가 없을 때): 요청 1개 · 응답이 오면 곧바로 그린다 — 종전과 같다', async () => {
    const b = mkBox({ canEdit: true, canManageEditors: true, woStatus: 'x' }); const p = b.f._loadOrders();
    assert.deepStrictEqual(b.paths(), [LIST + '?status=x']); b.list(LIST_OK()); await p; assert.ok(b.draws.length >= 1);
    const seq1 = b.STATE._woReqSeq; const p2 = b.f._loadOrders(); const p3 = b.f._loadOrders(); assert.strictEqual(b.STATE._woReqSeq, seq1 + 2, '호출마다 순번 +1');
    b.list(LIST_OK({ data: [{ id: 'c' }] }), 2); b.list(LIST_OK({ data: [{ id: 'b' }] }), 1); await Promise.all([p2, p3]);
    assert.deepStrictEqual(b.STATE.wo, [{ id: 'c' }], '마지막 호출이 이긴다(응답이 뒤바뀌어도)');
  });
  await t('⑨ _navBootNote 에는 첫 로드 전체(권한+목록+그림)를 덮는 약속 1개가 간다 — 다 끝난 뒤에야 끝난다', async () => {
    const b = mkBox(); const done = b.f.renderOrdersView(); assert.strictEqual(b.notes.length, 1);
    let ended = false; b.notes[0].then(() => { ended = true; });
    b.list(LIST_OK()); await flush(); assert.ok(!ended, '목록만으로는 안 끝남');
    b.perm(PERM_OK(true, true)); await done; await flush(); assert.ok(ended);
    assert.ok(b.draws.length >= 1, '약속이 끝난 시점엔 이미 그려져 있다');
    assert.ok(/id="wohead"/.test(b.viewroot.innerHTML) && /id="wobody"/.test(b.viewroot.innerHTML) && /불러오는 중/.test(b.viewroot.innerHTML), '종전 틀 그대로');
  });
  await t('⑨ 부팅 중이 아니면(메뉴 클릭) 아무것도 모으지 않는다', async () => {
    const b = mkBox(); b.ctx._NAVBOOT.on = false; const done = b.f.renderOrdersView(); assert.strictEqual(b.notes.length, 0);
    b.perm(PERM_OK(true, true)); b.list(LIST_OK()); await done;
  });
  await t('⑩ 정적: 목록 주소 만들기(URLSearchParams·순번)는 한 곳(_woListStart)뿐 — _loadOrders·renderOrdersView 에 사본 없음 · 옛 직렬 줄 없음', () => {
    assert.ok(hasFn('_woListStart'), '_woListStart 없음');
    const ls = extractFn(WD, '_woListStart'), lo = extractFn(WD, '_loadOrders'), ro = extractFn(WD, 'renderOrdersView');
    assert.ok(/new URLSearchParams/.test(ls) && /_woReqSeq/.test(ls) && /\/api\/trackb\/work-orders\/list/.test(ls));
    assert.ok(!/new URLSearchParams|work-orders\/list/.test(lo + ro), '사본 금지');
    assert.ok(!/await _loadPerm\(\);\s*await _loadOrders\(\)/.test(ro), '직렬 줄이 남아 있다');
    assert.ok(/\.catch\(/.test(ls), '목록 약속은 거절을 도우미 안에서 받는다(처리 안 된 거절 방지)');
  });
  await t('⑩ 정적: _loadOrders 의 응답 뒤 순서 불변 — 순번 확인 → 그림 가드 → 교체 → 머리줄 → 배지 → _rcLoad', () => {
    const lo = extractFn(WD, '_loadOrders');
    const idx = ['STATE._woReqSeq', '_wdLoadFailHtml', 'STATE.wo=', "_freshLoadingMount('wobody')", '_renderWoHead();', '_woSyncNavBadge();\n  if(_rcAllowed())'].map(s => lo.indexOf(s));
    assert.ok(idx.every(i => i >= 0), JSON.stringify(idx));
    assert.ok(lo.indexOf('seq!==STATE._woReqSeq') > 0 && lo.indexOf('seq!==STATE._woReqSeq') < lo.indexOf('STATE.wo='), '순번 확인이 상태 쓰기보다 앞');
    assert.ok(/\{ _woSyncNavBadge\(\); return; \}\s*_renderWoHead\(\);/.test(lo));
  });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
