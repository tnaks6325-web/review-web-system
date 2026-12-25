/**
 * workdeskLoadFailStates.test.js — 결정 460 회귀가드
 * 실행: node tests/workdeskLoadFailStates.test.js
 *
 * 리뷰웹시스템[3버전](직원 화면)에서 서버가 잠깐 이상할 때(연결 끊김 · JSON 이 아닌 502 오류 화면)
 *  ① 「불러오는 중…」에서 영원히 멈추던 화면 — 작업표 열기·작업오더·리뷰어 로그·관측·모집공고 머리말 —
 *     이 「불러오지 못했습니다 + [다시 시도]」로 끝나는지
 *  ② 홈 작업 목록이 실패·받는 중에 「진행 중 0 · 진행 중인 작업이 없습니다」로 보이지 않는지
 *  ③ 모집공고 목록이 실패 응답을 「등록된 공고가 없습니다」로, 영어 오류 원문으로 보이지 않는지
 *  ④ 작업 A 를 열고 곧바로 B 를 열 때 늦게 온 A 의 응답이 B 화면을 덮지 않는지
 * 를 **실제 함수를 vm 으로 꺼내 실행**해 고정한다(문자열 grep 만으로는 실행 경로를 못 잡는다).
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..');
const WD = fs.readFileSync(path.join(ROOT, 'frontend', 'workdesk.html'), 'utf8');
const IR = fs.readFileSync(path.join(ROOT, 'frontend', 'js', 'index-recruit.js'), 'utf8');

let pass = 0;
async function t(name, fn) { await fn(); pass++; console.log('  ✓ ' + name); }

// `async function x(` 까지 포함해 함수 하나를 잘라 온다(중괄호 짝 맞추기).
function grab(src, name) {
  let i = src.indexOf('function ' + name + '(');
  assert.ok(i >= 0, name + ' 함수를 찾지 못했습니다');
  if (src.slice(i - 6, i) === 'async ') i -= 6;
  let d = 0, started = false, j = i;
  for (; j < src.length; j++) {
    const c = src[j];
    if (c === '{') { d++; started = true; }
    else if (c === '}') { d--; if (started && d === 0) { j++; break; } }
  }
  return src.slice(i, j);
}
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function el() { return { innerHTML: '', textContent: '' }; }
function deferred() { let res, rej; const p = new Promise((a, b) => { res = a; rej = b; }); return { p, res, rej }; }
const tick = () => new Promise(r => setTimeout(r, 0));
const htmlFail = () => Promise.reject(new SyntaxError("Unexpected token '<', \"<html><bod\"... is not valid JSON"));

function box(names, extra) {
  const els = {};
  const sb = Object.assign({
    STATE: { tabs: [], cur: null },
    esc, els, console,
    $: s => (els[s] || null),
    document: { getElementById: id => els['#' + id] || null },
  }, extra || {});
  vm.createContext(sb);
  vm.runInContext(names.map(n => grab(WD, n)).join('\n'), sb);
  return sb;
}

(async () => {
  console.log('\n▶ 결정 460 — 직원 화면 불러오기 실패 상태\n');

  console.log('① 「불러오는 중…」 영구 정지 제거');
  await t('작업표 열기(selTab) — 연결 실패면 「작업표를 불러오지 못했습니다」 + [다시 시도]', async () => {
    const sb = box(['selTab', '_rvFetchImages', '_wdLoadFailHtml', '_selTabRetry'], {
      api: () => htmlFail(),
      closeGridWidthSettings() {}, _clearCellUndoHistory() {}, _navPush() {}, _wGroups: () => [],
      closeGColMenu() {}, closeGHidMenu() {}, _renderTabList() {}, _wtOpen() {},
      renderWorkdesk() { throw new Error('실패 응답으로 그리면 안 된다'); }, loadParity() {}, _wdQuotaAlert() {},
    });
    sb.els['#main'] = el();
    sb.STATE.tabs = [{ sheetId: 's', tabName: 'A' }];
    await vm.runInContext('selTab(0)', sb);
    const h = sb.els['#main'].innerHTML;
    assert.ok(!h.includes('불러오는 중'), h);
    assert.ok(h.includes('작업표를 불러오지 못했습니다') && h.includes('_selTabRetry()') && h.includes('다시 시도'), h);
    assert.ok(!/Unexpected token/.test(h), '영어 오류 원문이 보이면 안 된다');
  });
  await t('작업표 [다시 시도] — 목록이 새 배열로 바뀌었어도 같은 작업을 기록 없이 다시 연다', async () => {
    const calls = [];
    const sb = box(['_selTabRetry'], { selTab: (i, o) => calls.push([i, o]) });
    sb.STATE.cur = { sheetId: 's', tabName: 'B' };
    sb.STATE.tabs = [{ sheetId: 's', tabName: 'A' }, { sheetId: 's', tabName: 'B' }];
    vm.runInContext('_selTabRetry()', sb);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(calls)), [[1, { nav: true }]]);
  });
  await t('작업오더(_loadPerm → _loadOrders) — 둘 다 연결 실패여도 실패 상자 + [다시 시도]', async () => {
    const sb = box(['_loadPerm', '_woListStart', '_loadOrders', '_wdLoadFailHtml'], { api: () => htmlFail(), URLSearchParams })   // 결정 511: 목록 요청 시작 도우미(_woListStart)도 함께 뽑는다;
    sb.els['#wobody'] = el(); sb.els['#wobody'].innerHTML = '<div class="empty">불러오는 중…</div>';
    sb.STATE.canEdit = null; sb.STATE.canManageEditors = null;
    const perm = await vm.runInContext('_loadPerm()', sb);
    assert.strictEqual(perm, false, '권한을 모르면 편집 불가로 접는다(fail-closed)');
    await vm.runInContext('_loadOrders()', sb);
    const h = sb.els['#wobody'].innerHTML;
    assert.ok(h.includes('작업오더를 불러오지 못했습니다') && h.includes('_loadOrders()'), h);
  });
  await t('권한 조회가 통신 실패였으면 다음 진입에 다시 묻는다(실패를 「권한 없음」으로 굳히지 않음)', async () => {
    let n = 0, up = false;
    const sb = box(['_loadPerm'], { api: () => { n++; return up ? Promise.resolve({ ok: true, canEdit: true, canManageEditors: true }) : htmlFail(); } });
    sb.STATE.canEdit = null; sb.STATE.canManageEditors = null;
    assert.strictEqual(await vm.runInContext('_loadPerm()', sb), false, '모르는 동안은 편집 숨김');
    up = true;
    assert.strictEqual(await vm.runInContext('_loadPerm()', sb), true, '연결이 돌아오면 다시 물어 진짜 권한을 받는다');
    assert.strictEqual(sb.STATE.canManageEditors, true);
    assert.strictEqual(n, 2);
    // 서버가 「권한 없음」이라고 답한 것은 종전처럼 굳힌다(다시 묻지 않음)
    const sb2 = box(['_loadPerm'], { api: () => { n++; return Promise.resolve({ ok: true, canEdit: false, canManageEditors: false }); } });
    sb2.STATE.canEdit = null; sb2.STATE.canManageEditors = null; n = 0;
    await vm.runInContext('_loadPerm()', sb2); await vm.runInContext('_loadPerm()', sb2);
    assert.strictEqual(n, 1);
  });
  await t('리뷰어 비정상로그(_loadLogs) — 연결 실패면 실패 상자 + [다시 시도]', async () => {
    const sb = box(['_loadLogs', '_wdLoadFailHtml'], { api: () => Promise.reject(new TypeError('Failed to fetch')) });
    sb.els['#lgbody'] = el(); sb.els['#lgbody'].innerHTML = '<div class="empty">불러오는 중…</div>';
    await vm.runInContext('_loadLogs()', sb);
    const h = sb.els['#lgbody'].innerHTML;
    assert.ok(h.includes('로그를 불러오지 못했습니다') && h.includes('_loadLogs()') && !h.includes('Failed to fetch'), h);
  });
  await t('관측(renderOverviewView) — 연결 실패면 실패 상자 + [다시 시도] · 서버 거절 문구는 종전 그대로', async () => {
    const sb = box(['renderOverviewView', '_wdLoadFailHtml'], { api: () => htmlFail() });
    const vr = el(); sb.els['#viewroot'] = vr; sb.els['#ovbody'] = el();
    await vm.runInContext('renderOverviewView()', sb);
    assert.ok(sb.els['#ovbody'].innerHTML.includes('관측 데이터를 불러오지 못했습니다') && sb.els['#ovbody'].innerHTML.includes('renderOverviewView()'));
    const sb2 = box(['renderOverviewView', '_wdLoadFailHtml'], { api: async () => ({ ok: false }) });
    sb2.els['#viewroot'] = el(); sb2.els['#ovbody'] = el();
    await vm.runInContext('renderOverviewView()', sb2);
    assert.ok(sb2.els['#ovbody'].innerHTML.includes('내부 담당자 권한 필요'));
  });
  await t('정적: 자리표시자를 깐 이 함수들에 맨 await api( 가 남지 않았다', async () => {
    for (const n of ['selTab', '_loadOrders', '_loadLogs', 'renderOverviewView']) {
      const body = grab(WD, n);
      assert.ok(!/(^|[^.\w])renderWorkdesk\(await api\(/.test(body), n + ' — 응답을 받자마자 그리는 옛 꼴');
      // 결정 511: `_loadOrders` 는 요청을 `_woListStart` 에서 시작하고 그 약속을 try 로 기다린다(통신 실패 = null → 실패 상자) — 검사 의미 불변(통신 실패를 받아내는 try 가 있다) + 도우미가 거절을 안에서 받는지도 본다
      const waitsOn = n === '_loadOrders' ? /try\s*\{[^}]*await h\.p\b/ : /try\s*\{[^}]*await api\(/;
      assert.ok(waitsOn.test(body), n + ' — 통신 실패를 받아내는 try 가 있어야 한다');
    }
    const ls = grab(WD, '_woListStart');
    assert.ok(/api\('\/api\/trackb\/work-orders\/list'/.test(ls) && /\.catch\(/.test(ls) && !/(^|[^.\w])await api\(/.test(ls), '_woListStart 는 목록 요청을 받자마자 거절을 접는다(미리 시작해도 처리 안 된 거절 0)');
    assert.ok(/await api\('\/api\/trackb\/perm'\)\.catch\(/.test(grab(WD, '_loadPerm')), '_loadPerm 은 통신 실패를 판정 실패로 접는다');
  });

  console.log('\n② 홈 작업 목록 — 「모름」을 「작업 없음·0」으로 꾸미지 않는다');
  const HOMEFNS = ['_finRenderList', '_homeLoadTabs', '_homeTabsFail', '_homeTabsRetry'];
  function homeBox(api) {
    const sb = box(HOMEFNS, { api, isFinished: t => !!(t && t.finished),
      _finAbsorb(r) { sb.STATE.tabs.push(...r.tabs); } });
    sb.els['#wblMount'] = el(); sb.els['#hmStTabs'] = el(); sb.els['#hmStTabs'].textContent = '?';
    return sb;
  }
  await t('받는 중 — 「작업 목록을 불러오는 중…」 · 히어로 ? (0 아님)', async () => {
    const sb = homeBox(() => new Promise(() => {}));
    sb.STATE.tabsState = 'loading';
    vm.runInContext('_finRenderList()', sb);
    assert.ok(sb.els['#wblMount'].innerHTML.includes('작업 목록을 불러오는 중'));
    assert.ok(!sb.els['#wblMount'].innerHTML.includes('진행 중인 작업이 없습니다'));
    assert.strictEqual(sb.els['#hmStTabs'].textContent, '?');
  });
  await t('실패 — 「작업 목록을 불러오지 못했습니다」 + [다시 시도] · 히어로 ?', async () => {
    const sb = homeBox(() => Promise.resolve({ ok: false }));
    sb.STATE.tabsState = 'loading';
    await vm.runInContext('_homeLoadTabs()', sb);
    const h = sb.els['#wblMount'].innerHTML;
    assert.strictEqual(sb.STATE.tabsState, 'failed');
    assert.ok(h.includes('작업 목록을 불러오지 못했습니다') && h.includes('_homeTabsRetry()'), h);
    assert.ok(!h.includes('진행 중인 작업이 없습니다') && !/진행 중 0/.test(h), h);
    assert.strictEqual(sb.els['#hmStTabs'].textContent, '?');
  });
  await t('연결 끊김(예외)도 같은 실패 상자', async () => {
    const sb = homeBox(() => htmlFail());
    sb.STATE.tabsState = 'loading';
    await vm.runInContext('_homeLoadTabs()', sb);
    assert.strictEqual(sb.STATE.tabsState, 'failed');
    assert.ok(sb.els['#wblMount'].innerHTML.includes('_homeTabsRetry()'));
  });
  await t('이미 받은 목록이 있으면 실패해도 덮지 않는다(그 목록이 사실)', async () => {
    const sb = homeBox(() => Promise.resolve(null));
    sb.STATE.tabsState = 'ok'; sb.STATE.tabs = [{ sheetId: 's', tabName: 'A' }];
    await vm.runInContext('_homeLoadTabs()', sb);
    assert.strictEqual(sb.STATE.tabsState, 'ok');
    assert.strictEqual(sb.STATE.tabs.length, 1);
  });
  await t('[다시 시도] → 받는 중 표시 → 성공하면 목록 상태 ok', async () => {
    const d = deferred();
    const sb = homeBox(() => d.p);
    sb.STATE.tabsState = 'failed';
    const pr = vm.runInContext('_homeTabsRetry()', sb);
    assert.ok(sb.els['#wblMount'].innerHTML.includes('불러오는 중'));
    // 성공 응답 → 실제 목록 렌더(여기서는 빈 목록 = 진짜 「없음」)까지 가는지만 본다: 렌더 의존 함수는 스텁
    Object.assign(sb, { _finVisible: () => [], _finCanEdit: () => false, _finSwitchHtml: () => '', _isInternalRole: () => false,
      _homeSetlChipsHtml: () => '', _homeSetlSumHtml: () => '', _finBodyHtml: () => '<div class="wbl-empty">진행 중인 작업이 없습니다.</div>',
      _finFilterNoteHtml: () => '', _finNoticeHtml: () => '', _finLegacyHtml: () => '', _homeSetlEnsure() {} });
    d.res({ ok: true, tabs: [] });
    await pr;
    assert.strictEqual(sb.STATE.tabsState, 'ok');
    assert.ok(sb.els['#wblMount'].innerHTML.includes('진행 중인 작업이 없습니다'), '목록을 받은 뒤의 빈 목록은 진짜 「없음」');
    assert.strictEqual(sb.els['#hmStTabs'].textContent, '0');
  });
  await t('상태 값이 없는 옛 STATE(다른 가드의 sandbox)는 종전 그대로 그린다', async () => {
    const body = grab(WD, '_finRenderList');
    assert.ok(/const unk=\(STATE\.tabsState==='loading'\|\|STATE\.tabsState==='failed'\)/.test(body));
    assert.ok(/tabsState:'loading'/.test(WD), '앱 시작 상태는 「받는 중」');
    assert.ok(/STATE\.tabs=r\.tabs\|\|\[\];\s*STATE\.tabsState='ok';/.test(grab(WD, 'loadTabs')), '작업바 목록을 받으면 ok');
  });

  console.log('\n③ 모집공고 목록 — 실패를 「등록된 공고가 없습니다」·영어 원문으로 보이지 않는다');
  function irBox(fetchImpl) {
    const wrap = el();
    const sb = { window: {}, document: { getElementById: id => (id === 'recruitListWrap' ? wrap : null) }, console: { warn() {}, log() {}, error() {} },
      fetch: fetchImpl, API_BASE_URL: '', location: { pathname: '/workdesk' },
      _getAuthHeaders: () => ({}), _syncArchiveBtn() {}, escHtml: esc, _recruitLastList: null,
      _renderRecruitCards() { wrap.innerHTML = 'CARDS'; } };
    sb.window = sb;
    vm.createContext(sb);
    vm.runInContext(grab(IR, '_campApi') + '\n' + grab(IR, 'loadRecruitList'), sb);
    return { sb, wrap };
  }
  const resp = (status, body) => Promise.resolve({ ok: status < 400, status, json: async () => body });
  await t('서버 실패 응답(ok:false) → 실패 안내 + [다시 시도]', async () => {
    const { sb, wrap } = irBox(() => resp(500, { ok: false, error: 'x' }));
    await vm.runInContext('loadRecruitList()', sb);
    assert.ok(wrap.innerHTML.includes('공고 목록을 불러오지 못했습니다') && wrap.innerHTML.includes('loadRecruitList()'), wrap.innerHTML);
    assert.ok(!wrap.innerHTML.includes('등록된 공고가 없습니다'));
  });
  await t('JSON 이 아닌 오류 화면 → 영어 원문 없이 같은 안내', async () => {
    const { sb, wrap } = irBox(() => Promise.resolve({ ok: false, status: 502, json: () => Promise.reject(new SyntaxError("Unexpected token '<'")) }));
    await vm.runInContext('loadRecruitList()', sb);
    assert.ok(wrap.innerHTML.includes('공고 목록을 불러오지 못했습니다') && !/Unexpected token/.test(wrap.innerHTML), wrap.innerHTML);
  });
  await t('진짜 빈 목록(data: []) 은 종전처럼 「등록된 공고가 없습니다」', async () => {
    const { sb, wrap } = irBox(() => resp(200, { ok: true, data: [] }));
    await vm.runInContext('loadRecruitList()', sb);
    assert.ok(wrap.innerHTML.includes('등록된 공고가 없습니다'), wrap.innerHTML);
  });
  await t('정상 목록은 카드로 그린다', async () => {
    const { sb, wrap } = irBox(() => resp(200, { ok: true, data: [{ id: 1 }] }));
    await vm.runInContext('loadRecruitList()', sb);
    assert.strictEqual(wrap.innerHTML, 'CARDS');
  });

  console.log('\n④ 작업을 빠르게 바꿀 때 늦게 온 옛 응답');
  function selBox() {
    const drawn = [];
    const q = {};
    const sb = box(['selTab', '_rvFetchImages', 'reloadWorkdesk', '_wdLoadFailHtml', '_selTabRetry'], {
      // 결정 496: 처음 열 때 selTab 이 제출물 목록(review-images)을 작업표와 같은 순간 보낸다 — 이 시험은 작업표 응답 처리만 보므로 목록은 바로 답한다(검사 의미 불변)
      api: p => { if (/review-images/.test(p)) return Promise.resolve({ ok: true }); const k = decodeURIComponent((p.match(/tabName=([^&]*)/) || [])[1] || ''); q[k] = q[k] || []; const d = deferred(); q[k].push(d); return d.p; },
      closeGridWidthSettings() {}, _clearCellUndoHistory() {}, _navPush() {}, _wGroups: () => [],
      closeGColMenu() {}, closeGHidMenu() {}, _renderTabList() {}, _wtOpen() {},
      renderWorkdesk: wd => drawn.push(wd.tab), loadParity() {}, _wdQuotaAlert() {},
    });
    sb.els['#main'] = el();
    sb.STATE.tabs = [{ sheetId: 's', tabName: 'A' }, { sheetId: 's', tabName: 'B' }];
    return { sb, drawn, q };
  }
  await t('A 열고 바로 B 열기 → B 먼저, A 나중 도착 → 화면은 B 만', async () => {
    const { sb, drawn, q } = selBox();
    const a = vm.runInContext('selTab(0)', sb); const b = vm.runInContext('selTab(1)', sb);
    q.B[0].res({ ok: true, tab: 'B' }); await b;
    q.A[0].res({ ok: true, tab: 'A' }); await a;
    assert.deepStrictEqual(drawn, ['B']);
  });
  await t('A 의 연결 실패가 B 를 연 뒤에 도착해도 B 화면을 실패 상자로 덮지 않는다', async () => {
    const { sb, drawn, q } = selBox();
    const a = vm.runInContext('selTab(0)', sb); const b = vm.runInContext('selTab(1)', sb);
    q.B[0].res({ ok: true, tab: 'B' }); await b;
    sb.els['#main'].innerHTML = 'B 화면';
    q.A[0].rej(new TypeError('Failed to fetch')); await a;
    assert.strictEqual(sb.els['#main'].innerHTML, 'B 화면');
    assert.deepStrictEqual(drawn, ['B']);
  });
  await t('새로고침(reloadWorkdesk) 중 다른 작업을 열면 옛 새로고침 응답은 버린다', async () => {
    const { sb, drawn, q } = selBox();
    sb.STATE.cur = sb.STATE.tabs[0];
    const r = vm.runInContext('reloadWorkdesk()', sb);
    const b = vm.runInContext('selTab(1)', sb);
    q.B[0].res({ ok: true, tab: 'B' }); await b;
    q.A[0].res({ ok: true, tab: 'A' }); await r;
    assert.deepStrictEqual(drawn, ['B']);
  });
  await tick();

  console.log(`\n✅ ${pass}건 통과\n`);
})().catch(e => { console.error(e); process.exit(1); });
