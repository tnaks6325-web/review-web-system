'use strict';
/**
 * 결정 496 — 직원 작업보드(workdesk.html) 첫 그림(LCP)이 늦던 것: 맨 위 「제출물 미리보기」 칸의 사진(img.rvone).
 *
 * 운영 Cloudflare Web Analytics(2026-12-15, /workdesk 7일): LCP 좋음 79%(사이트 전체 97%) · P75 2.24초.
 * LCP 요소는 전부 `#rvPane … img.rvone`(/img/m/…). 구간 = 첫 바이트 6% · 리소스 로드 지연 41% · 요소 렌더 지연 53%.
 *
 * 고친 것(요청 수·최종 화면 불변): **순서** — 처음 작업을 열 때 제출물 목록(review-images)이 작업표(workdesk) 응답을 기다린 뒤에야
 *   출발했다. 주소는 작업 좌표(sheetId·tabName)뿐이라 작업표에 기대지 않는다 → 같은 순간 보내 두고 _rvBoot 가 그 한 번을 받는다.
 *   (첫 열기만 · 한 번 쓰면 비움 · 쓰이지 않으면 renderWorkdesk 직후 비움 · 이후 흐름은 종전 순서)
 * 고치지 않은 것: 사진의 loading="lazy" — 가짜 서버 실측에서 eager+fetchpriority 로 바꿔도 LCP 이득 0(2372 vs 2360ms)이라 그대로 둔다.
 *
 * 실제 frontend/workdesk.html 함수 본문을 vm 으로 떼어 가짜 DOM/api 로 실행한다(외부 요청 0).
 * 옛 코드로 돌려 보려면 LCPRV_FRONTEND_DIR=<옛 frontend 사본>.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FE_DIR = process.env.LCPRV_FRONTEND_DIR || path.join(__dirname, '..', '..', 'frontend');
const WD = fs.readFileSync(path.join(FE_DIR, 'workdesk.html'), 'utf8');

/** workdesk.html 최상위 선언 하나(function/const)를 다음 최상위 선언 직전까지 떼어 낸다. 없으면 null. */
function pickOpt(name) {
  const re = new RegExp('\\n(?:async function ' + name + '\\(|function ' + name + '\\(|const ' + name + '=)');
  const m = re.exec(WD);
  if (!m) return null;
  const from = m.index + 1;
  const rest = WD.slice(from + 1);
  const nx = /\n(?:async function |function |const |let |var |\/\*|<\/script>)/.exec(rest);
  return WD.slice(from, from + 1 + (nx ? nx.index : rest.length));
}

const FID = n => ('FAKEFILE' + n + 'abcdefghijklmnopqrstuvwx').slice(0, 30);
function deferred() { let resolve; const p = new Promise(r => { resolve = r; }); return { p, resolve }; }
const tick = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function setup({ folded = false, role = 'admin' } = {}) {
  const log = { api: [] };
  const pane = { innerHTML: '' };
  const gates = {};   // 경로 앞부분 → deferred (응답을 손으로 푼다)
  const store = { wd_top3_fold: folded ? '1' : null };
  const sb = {
    console, Date, JSON, Math, Object, String, Number, Promise, RegExp, Array, Boolean, Map, Set, encodeURIComponent,
    API_BASE: 'https://api.example.com', setTimeout: () => 0,
    localStorage: { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = v; }, removeItem: k => { delete store[k]; } },
    document: {
      getElementById: k => (k === 'rvPane' ? pane : null),
      querySelector: q => (q === '#gbody tr[data-rid]' ? { dataset: { rid: 'r1' } } : null),
      querySelectorAll: () => [],
      addEventListener() {},
    },
    $: q => (q === '#rvPane' ? pane : { innerHTML: '' }),
    DriveThumb: { attrs: (id, px, full) => ` src="${full}" data-dt-id="${id}"`, seed() {} },
    api: (u) => {
      log.api.push(u);
      const key = Object.keys(gates).find(k => u.startsWith(k));
      if (key) return gates[key].p;
      return Promise.resolve({ ok: true });
    },
    // _rvRender2 가 부르는 딴 조각들 — 이 시험의 관심사 밖이라 비운다
    _rvStatHtml: () => '', _dualPurchasePanel: () => '', _isInternalRole: () => true, _rvReceiptActive: () => false,
    _rvPopClose() {}, _rvBind() {}, _topToggle() {},
    // selTab 이 부르는 딴 조각들
    closeGridWidthSettings() {}, _clearCellUndoHistory() {}, _navPush() {}, _wGroups: () => [{ key: '', idxs: [0] }],
    _renderTabList() {}, _wtOpen() {}, closeGColMenu() {}, closeGHidMenu() {}, loadParity() {}, _wdQuotaAlert() {},
    _wdLoadFailHtml: () => 'fail', _selTabRetry() {},
  };
  sb.window = sb;
  vm.createContext(sb);
  const names = ['esc', '_rvUrl', '_rvNo', '_rvNoHtml', '_rvWho', '_rvReceiptApplies', '_rvKindFiles', '_topFolded',
    '_thumbAttrs', '_rvBoot', '_rvFetchImages', '_rvSeedEdge', '_rvSelect', '_rvRender', '_rvRender2', '_rvFill', 'selTab'];
  const src = names.map(pickOpt).filter(Boolean).join('\n');
  // renderWorkdesk 흉내 — 실제로는 표를 그린 뒤 `_rvBoot(STATE.cur)` 를 부른다(rvPane 은 늘 그려진다)
  vm.runInContext('var STATE = {};\n' + src + '\nfunction renderWorkdesk(wd){ if(!wd||!wd.ok) return; STATE.wd=wd; if(document.getElementById("rvPane")) _rvBoot(STATE.cur); }', sb);
  const S = vm.runInContext('STATE', sb);
  S.role = role; S.cur = null;
  S.tabs = [{ sheetId: 'sh1', tabName: '가짜 작업', tabGid: '' }, { sheetId: 'sh1', tabName: '둘째 작업', tabGid: '' }];
  S.wSeg = '';
  const wd = () => ({ ok: true, roster: [{ id: 'r1', seq: 2, submitted: true, rowJson: {} }], headers: [], counts: {}, meta: {} });
  const IMGS = { 2: [{ slot: 'order_capture', fileId: FID('C1') }, { slot: 'review', fileId: FID('R1') }] };
  return { sb, S, log, gates, pane, wd, IMGS, run: c => vm.runInContext(c, sb) };
}
const riCalls = e => e.log.api.filter(u => u.includes('/review-images'));
const wdCalls = e => e.log.api.filter(u => u.startsWith('/api/trackb/workdesk?'));

test('A) 처음 작업을 열 때 제출물 목록은 작업표와 같은 순간 출발한다(작업표 응답을 기다리지 않는다)', async () => {
  const e = setup();
  e.gates['/api/trackb/workdesk?'] = deferred();   // 작업표 응답은 아직
  e.gates['/api/trackb/workdesk/review-images'] = deferred();
  const p = e.run('selTab(0)');
  await tick();
  assert.equal(wdCalls(e).length, 1, '작업표 요청 1');
  assert.equal(riCalls(e).length, 1, '작업표 응답 전에 제출물 목록 요청이 이미 나갔다');
  assert.match(riCalls(e)[0], /sheetId=sh1&tabName=/, '같은 작업 좌표');
  e.gates['/api/trackb/workdesk?'].resolve(e.wd());
  e.gates['/api/trackb/workdesk/review-images'].resolve({ ok: true, rows: e.IMGS, receiptIncluded: true });
  await p; await tick();
  assert.equal(riCalls(e).length, 1, '제출물 목록 요청은 총 1번(요청 수 불변)');
  assert.ok(/class="rvone"/.test(e.pane.innerHTML), '사진이 그려졌다');
});

test('B) 요청 수 불변: 목록이 작업표보다 먼저 와도 · 늦게 와도 1번 · 두 번째 렌더(새로고침류)는 새로 받는다', async () => {
  const e = setup();
  e.gates['/api/trackb/workdesk?'] = deferred();
  const p = e.run('selTab(0)');
  await tick();   // 목록은 이미 응답(기본 { ok:true } — rows 없음 = 빈 목록)
  e.gates['/api/trackb/workdesk?'].resolve(e.wd());
  await p; await tick();
  assert.equal(riCalls(e).length, 1);
  // 같은 작업 화면을 다시 그리는 길(reloadWorkdesk·교체 뒤 등) = 선요청 없음 → 종전처럼 _rvBoot 가 받는다(옛 응답 재사용 금지)
  e.run('renderWorkdesk(' + JSON.stringify(e.wd()) + ')');
  await tick();
  assert.equal(riCalls(e).length, 2, '다시 그릴 때는 새로 한 번');
  e.run('renderWorkdesk(' + JSON.stringify(e.wd()) + ')');
  await tick();
  assert.equal(riCalls(e).length, 3);
});

test('C) 첫 열기만: 두 번째로 연 작업은 종전 순서(작업표 응답 뒤 목록) — 탭을 빠르게 넘겨도 헛요청이 안 생긴다', async () => {
  const e = setup();
  await e.run('selTab(0)'); await tick();
  assert.equal(riCalls(e).length, 1);
  e.gates['/api/trackb/workdesk?'] = deferred();
  const p = e.run('selTab(1)');
  await tick();
  assert.equal(riCalls(e).length, 1, '두 번째 열기: 작업표 응답 전에는 목록 요청이 없다');
  e.gates['/api/trackb/workdesk?'].resolve(e.wd());
  await p; await tick();
  assert.equal(riCalls(e).length, 2, '응답 뒤 종전처럼 1번');
});

test('D) 작업표를 못 받으면(오류) 남은 선요청을 비워 다음에 잘못 쓰지 않는다 — 실패 경로의 헛요청은 최대 1번', async () => {
  const e = setup();
  e.gates['/api/trackb/workdesk?'] = { p: Promise.reject(new Error('net')) };
  e.gates['/api/trackb/workdesk?'].p.catch(() => {});
  await e.run('selTab(0)'); await tick();
  assert.equal(e.S._rvPre, null, '선요청이 남지 않는다');
  assert.equal(riCalls(e).length, 1, '실패 경로의 헛요청은 최대 1번(첫 열기에 한함)');
  // 이어서 정상으로 그릴 때 옛 선요청 응답을 쓰지 않는다
  delete e.gates['/api/trackb/workdesk?'];
  e.run('renderWorkdesk(' + JSON.stringify(e.wd()) + ')');
  await tick();
  assert.equal(riCalls(e).length, 2, '새로 받는다(선요청 재사용 0)');
});

test('E) 다른 작업을 열어 버린 뒤 늦게 온 작업표 응답은 버리고 선요청도 비운다', async () => {
  const e = setup();
  e.gates['/api/trackb/workdesk?'] = deferred();
  const p = e.run('selTab(0)');
  await tick();
  e.S.cur = e.S.tabs[1];   // 사용자가 다른 작업으로 옮김
  e.gates['/api/trackb/workdesk?'].resolve(e.wd());
  await p; await tick();
  assert.equal(e.S._rvPre, null);
  assert.equal(e.pane.innerHTML, '', '옛 작업 화면을 덮지 않는다');
});

test('F) 사진 loading 속성은 종전 lazy 그대로 — 첫 열기 그림도 · 줄을 옮겨 다시 그린 그림도(eager 실험은 이득 0 이라 넣지 않았다)', async () => {
  const e = setup();
  e.gates['/api/trackb/workdesk/review-images'] = { p: Promise.resolve({ ok: true, rows: e.IMGS, receiptIncluded: true }) };
  e.run('STATE.cur=STATE.tabs[0]; STATE.wd=' + JSON.stringify(e.wd()) + '; _rvBoot(STATE.cur)');
  await tick();
  const first = e.pane.innerHTML.match(/<img class="rvone"[^>]*>/g) || [];
  assert.equal(first.length, 2, '구매·리뷰 사진 2장');
  first.forEach(t => { assert.match(t, /loading="lazy"/, t); assert.ok(!/fetchpriority|loading="eager"/.test(t), t); });
  e.run('_rvRender()');
  const again = e.pane.innerHTML.match(/<img class="rvone"[^>]*>/g) || [];
  assert.equal(again.length, 2);
  again.forEach(t => assert.match(t, /loading="lazy"/, t));
});

test('G) 사진 목록 요청의 단일 출처: 주소를 만드는 자리는 한 곳(_rvFetchImages) — 사본 0', () => {
  const n = (WD.match(/\/api\/trackb\/workdesk\/review-images\?sheetId=/g) || []).length;
  // _rvFetchImages(_rvBoot·selTab 공용) + _capRefreshImages(교체 뒤 다시 받기 — 별도 길)
  assert.equal(n, 2, '주소 문자열 2곳(공용 1 + 교체 뒤 새로고침 1)');
  assert.ok(/function _rvFetchImages\(/.test(WD));
});
