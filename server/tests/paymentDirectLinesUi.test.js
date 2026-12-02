'use strict';
/**
 * 회귀가드 — 입금관리 「직접 추가 줄」 화면 (결정 453) · 실제 workdesk.html 함수를 vm 에서 실행한다(정규식 문자열 검사가 아니라 동작).
 *
 * 고정하는 것:
 *   §1 담기 — 금액 0/상한 초과/사유 없음/작업·리뷰어 미선택/계좌 두 칸 불일치는 목록에 못 올린다 · 같은 줄은 확인(취소하면 안 올라간다)
 *   §2 요청 모양 — 차액·보상은 받는 계좌 칸을 아예 안 보낸다(계좌 고정) · 밖 작업은 계좌를 보낸다 · 하나은행에는 직접 줄을 안 보낸다
 *   §3 내려받기 — 직접 줄만 있어도 케이뱅크 내려받기 가능 · 409(같은 줄)에서 물어보고 allowDuplicate 로 다시 · 성공하면 목록을 비운다 · 실패하면 그 줄이 붉게
 *   §4 확인창 — 직접 줄 건수·합계를 따로 읽어 준다 · 직접 줄이 없으면 종전 문구 그대로
 *   §5 실패한 줄 다시 담기 — 보통 경로 · 고칠 것/같은 계좌/목록에 없는 줄을 따로 말한다 · 직접 실패 줄은 한 번만 다시 올린다
 *   §6 동시진행 보류 — 정확한 사유 + [보완하러 가기] → 기존 보완 창구(작업보드 › 외부모집 수동제출) · 새 우회로 없음
 *   §7 소스 — 금지 UI(↗ · 이니셜 아바타) 없음 · 직접 줄 목록은 보통 줄 선택(pmExcluded)을 건드리지 않는다
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'workdesk.html'), 'utf8');
let pass = 0, fail = 0;
async function ta(name, fn) {
  try { await fn(); console.log('  ✓ ' + name); pass++; }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.stack || e)); fail++; }
}
const grab = (start, end) => { const i = html.indexOf(start); const j = html.indexOf(end, i + start.length); assert.ok(i >= 0 && j > i, start); return html.slice(i, j); };
const BLOCK = grab('const PM_DIRECT_KINDS=[', '/* ★★ 확인창은 **무엇이 담기는지**를 그대로 읽어 준다');
const CONFIRM = grab('function _pmDownloadConfirmText(', '// 「…으로/…로」');
const DOWNLOAD = grab('async function _pmDownload(bank){', 'async function _pmRefile(id){');
const ROWFIX = grab('function _pmRowFix(idx){', '/** 표에서 통장표시 [미설정] 클릭');
const PENDING = grab('function _runPendingCndFix(){', '// ══ 업체 뷰어');

function world(over = {}) {
  const log = { toasts: [], confirms: [], api: [], renders: 0, views: [], refile: [], loads: 0, forms: [] };
  const confirmQueue = over.confirms || [];
  const ctx = {
    STATE: Object.assign({ pmItems: [], pmExcluded: {}, pmBatches: [], pmDirect: [], pmFilter: { manager: '', workKeys: null }, pmPrefund: null }, over.state || {}),
    esc: s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])),
    _pmNum: n => (Number(n) || 0).toLocaleString('en-US'),
    toast: (m) => log.toasts.push(m), _toast: (m) => log.toasts.push(m),
    confirm: (m) => { log.confirms.push(m); return confirmQueue.length ? confirmQueue.shift() : true; },
    _pmRender: () => { log.renders++; },
    _pmFilterState: () => ctx.STATE.pmFilter, _pmManagerLabel: () => '전체 담당자',
    _pmKey: it => it.sheetId + '||' + it.tabName + '||' + it.rowIndex,
    _pmNeedsMemo: it => (it.warnings || []).includes('no_memo'),
    _pmOn: it => it.payable && !(it.warnings || []).includes('no_memo') && !ctx.STATE.pmExcluded[it.sheetId + '||' + it.tabName + '||' + it.rowIndex],
    _pmVisibleItems: () => ctx.STATE.pmItems, _pmWorkKey: it => it.sheetId + '||' + it.tabName,
    _pmPrefundConfirmLines: () => '', _pmEuro: w => (String(w).endsWith('뱅크') ? '로' : '으로'),
    PAY_BANKS: [['kbank', '케이뱅크'], ['hana', '하나은행']],
    PAY_ISSUE_LABEL: { dual_bundle_incomplete: '동시진행 보완 필요 — 네이버·쿠팡이 묶이지 않은 주문', no_bank: '이체은행 미지정' },
    PAY_FIX_KIND: { no_bank: 'work', dual_bundle_incomplete: 'dual' },
    _pmRefile: async (id) => { log.refile.push(id); }, _pmLoad: async () => { log.loads++; },
    _pmCloseDialog() {}, switchView: v => { log.views.push(v); },
    document: { getElementById: id => (over.dom && over.dom[id]) || null, querySelector: () => null, querySelectorAll: () => [] },
    api: async (p, o) => { log.api.push({ p, body: o && o.body ? JSON.parse(o.body) : null }); return over.api ? over.api(p, o, log) : { ok: true }; },
    setTimeout: (fn) => { fn(); return 0; }, canOpenExternalManualOrder: () => over.canOpen !== false, openExternalManualOrder: () => { log.forms.push('open'); },
    console, Number, String, Math, Array, Object, JSON, Set, Map,
  };
  vm.createContext(ctx);
  vm.runInContext(BLOCK, ctx); vm.runInContext(CONFIRM, ctx); vm.runInContext(DOWNLOAD, ctx); vm.runInContext(ROWFIX, ctx); vm.runInContext(PENDING, ctx);
  ctx.__log = log;
  return ctx;
}
function dom(values) {
  const out = {};
  for (const [id, value] of Object.entries(values)) out[id] = { value, style: {}, classList: { toggle() {}, add() {} }, setAttribute() {} };
  return out;
}
const linkedDlg = (over = {}) => ({ kind: 'price_diff', work: { sheetId: 'S', tabName: 'T', label: '가짜 작업' }, row: { id: 'i1', rowIndex: 4, reviewerName: '가짜하나', bankName: '국민은행', accountTail: '1002', directLines: [] }, ...over });
const extDlg = () => ({ kind: 'external_work' });
const fields = (o = {}) => dom({ pmDirProduct: '0', pmDirFee: '5000', pmDirReason: '사유', pmDirWorkName: '가짜 작업', pmDirBank: '신한은행', pmDirHolder: '가짜받는이', pmDirAcct: '110123456789', pmDirAcct2: '110123456789', pmDirMemo: '', ...o });
const target = (row, o = {}) => ({ sheetId: 'S1', tabName: 'T1', tabLabel: 'T1', rowIndex: row, reviewerName: '가짜' + row, amount: 1000 * row, payable: true, issues: [], warnings: [], bank: 'kbank', payoutFp: 'fp', ...o });

(async () => {
  console.log('\n▶ 직접 추가 줄 화면 회귀가드 (결정 453)\n');

  await ta('§1 담기 검증 — 금액 0 · 상한 초과 · 사유 없음 · 미선택 · 계좌 두 칸 불일치는 목록에 못 올린다', () => {
    const cases = [
      [{ pmDirProduct: '0', pmDirFee: '0' }, extDlg(), /0원/], [{ pmDirFee: '1000001' }, extDlg(), /1,000,000/], [{ pmDirReason: '  ' }, extDlg(), /사유/],
      [{ pmDirWorkName: '' }, extDlg(), /작업 이름/], [{ pmDirAcct2: '110123456780' }, extDlg(), /두 칸이 서로 다릅니다/], [{ pmDirAcct: '1234', pmDirAcct2: '1234' }, extDlg(), /8~16/],
      [{ pmDirBank: '' }, extDlg(), /은행·예금주·계좌번호/],
      [{}, { kind: 'price_diff', work: null, row: null }, /작업을 먼저/], [{}, { kind: 'return_comp', work: { sheetId: 'S', tabName: 'T', label: 'x' }, row: null }, /리뷰어 줄/],
    ];
    for (const [f, dlg, re] of cases) {
      const w = world({ dom: fields(f), state: { pmDirDlg: dlg } });
      assert.strictEqual(vm.runInContext('_pmDirectCommit()', w), false, String(re));
      assert.strictEqual(w.STATE.pmDirect.length, 0); assert.match(w.__log.toasts.join('|'), re);
    }
    const ok = world({ dom: fields(), state: { pmDirDlg: extDlg() } });
    assert.strictEqual(vm.runInContext('_pmDirectCommit()', ok), true);
    assert.strictEqual(ok.STATE.pmDirect.length, 1); assert.strictEqual(ok.STATE.pmDirect[0].amount, 5000); assert.strictEqual(ok.__log.renders, 1);
  });

  await ta('§1b 같은 줄 — 목록·이미 담긴 직접 줄과 같으면 확인(취소하면 안 올라간다 · 확인하면 allowDuplicate)', () => {
    const w = world({ confirms: [false, true], dom: fields({ pmDirProduct: '3000', pmDirFee: '0' }), state: { pmDirDlg: linkedDlg({ row: { id: 'i1', rowIndex: 4, reviewerName: '가짜하나', bankName: '국민은행', accountTail: '1002', directLines: [{ kind: 'price_diff', amount: 3000, status: 'paid' }] } }) } });
    assert.strictEqual(vm.runInContext('_pmDirectCommit()', w), false); assert.match(w.__log.confirms[0], /같은 줄이 이미 있습니다/); assert.strictEqual(w.STATE.pmDirect.length, 0);
    assert.strictEqual(vm.runInContext('_pmDirectCommit()', w), true); assert.strictEqual(w.STATE.pmDirect[0].allowDuplicate, true);
    // 다른 종류/금액은 묻지 않는다
    const w2 = world({ dom: fields({ pmDirProduct: '3001', pmDirFee: '0' }), state: { pmDirDlg: linkedDlg({ row: { id: 'i1', rowIndex: 4, reviewerName: '가짜하나', bankName: '', accountTail: '', directLines: [{ kind: 'price_diff', amount: 3000, status: 'paid' }] } }) } });
    assert.strictEqual(vm.runInContext('_pmDirectCommit()', w2), true); assert.strictEqual(w2.__log.confirms.length, 0);
  });

  await ta('§2 요청 모양 — 차액·보상은 계좌 칸을 보내지 않는다(연결 줄 좌표만) · 밖 작업은 계좌를 보낸다', () => {
    const w = world({ dom: fields({ pmDirProduct: '3000', pmDirFee: '0' }), state: { pmDirDlg: linkedDlg() } });
    vm.runInContext('_pmDirectCommit()', w);
    w.STATE.pmDirDlg = extDlg(); w.document.getElementById = id => fields()[id] || null; vm.runInContext('_pmDirectCommit()', w);
    const p = JSON.parse(vm.runInContext('JSON.stringify(_pmDirectPayload())', w));
    assert.deepStrictEqual(Object.keys(p[0]).sort(), ['allowDuplicate', 'feeAmount', 'kind', 'productAmount', 'reason', 'rowIndex', 'sheetId', 'tabName']);
    assert.ok(!('bankAccount' in p[0]) && !('bankName' in p[0]) && !('accountHolder' in p[0]));
    assert.deepStrictEqual([p[1].kind, p[1].bankName, p[1].bankAccount, p[1].accountHolder, p[1].workName], ['external_work', '신한은행', '110123456789', '가짜받는이', '가짜 작업']);
  });

  const withDirect = (extra = {}) => ({ pmItems: [target(1)], pmDirect: [{ id: 'd1', kind: 'external_work', reason: 'r', productAmount: 0, feeAmount: 5000, amount: 5000, workName: 'w', bankName: '신한은행', bankAccount: '110123456789', accountHolder: 'h', memo: '' },
    { id: 'd2', kind: 'price_diff', reason: 'r', productAmount: 3000, feeAmount: 0, amount: 3000, sheetId: 'S', tabName: 'T', rowIndex: 4, workLabel: 'L', name: 'n' }], ...extra });
  await ta('§3 내려받기 — 보통 줄 없이 직접 줄만 있어도 케이뱅크 요청이 나가고 · 하나은행에는 직접 줄을 안 보내며 · 성공하면 목록을 비운다', async () => {
    const w = world({ state: withDirect({ pmItems: [] }), api: async () => ({ ok: true, batch: { id: 'b1', itemCount: 2 }, skipped: [] }) });
    await vm.runInContext("_pmDownload('kbank')", w);
    const post = w.__log.api[0]; assert.strictEqual(post.p, '/api/trackb/payment/batch'); assert.strictEqual(post.body.bank, 'kbank'); assert.deepStrictEqual(post.body.rows, []); assert.strictEqual(post.body.directLines.length, 2);
    assert.deepStrictEqual(w.__log.refile, ['b1']); assert.strictEqual(w.STATE.pmDirect.length, 0);
    assert.match(w.__log.confirms[0], /직접 추가 줄 2건\(8,000원\)/);
    const h = world({ state: withDirect({ pmItems: [target(1, { bank: 'hana' })] }), api: async () => ({ ok: true, batch: { id: 'h1', itemCount: 1 }, skipped: [] }) });
    await vm.runInContext("_pmDownload('hana')", h);
    assert.strictEqual(h.__log.api[0].body.directLines, undefined); assert.strictEqual(h.STATE.pmDirect.length, 2, '하나은행 내려받기는 직접 줄 목록을 건드리지 않는다');
    assert.doesNotMatch(h.__log.confirms[0], /직접 추가 줄/);
  });
  await ta('§3b 같은 줄 409 → 물어보고(취소=그대로) · 확인하면 그 줄만 allowDuplicate 로 다시 보낸다', async () => {
    let n = 0;
    const api = async () => (++n === 1 ? { ok: false, code: 'direct_duplicate', directIndex: 1, error: '같은 줄이 이미 있습니다' } : { ok: true, batch: { id: 'b2', itemCount: 2 }, skipped: [] });
    const w = world({ confirms: [true, true], state: withDirect({ pmItems: [] }), api });
    await vm.runInContext("_pmDownload('kbank')", w);
    assert.strictEqual(w.__log.api.length, 2); assert.strictEqual(w.__log.api[1].body.directLines[1].allowDuplicate, true); assert.strictEqual(w.__log.api[1].body.directLines[0].allowDuplicate, false);
    const c = world({ confirms: [true, false], state: withDirect({ pmItems: [] }), api: async () => ({ ok: false, code: 'direct_duplicate', directIndex: 1, error: 'x' }) });
    await vm.runInContext("_pmDownload('kbank')", c);
    assert.strictEqual(c.__log.api.length, 1, '취소하면 다시 보내지 않는다'); assert.strictEqual(c.STATE.pmDirect.length, 2); assert.strictEqual(c.STATE.pmDirectErr, 1); assert.deepStrictEqual(c.__log.refile, []);
  });
  await ta('§3c 서버가 거절하면(계좌 칸·연결 줄 아님 …) 파일을 받지 않고 목록을 그대로 두고 그 줄을 표시한다', async () => {
    const w = world({ state: withDirect({ pmItems: [] }), api: async () => ({ ok: false, code: 'direct_link_not_paid', directIndex: 0, error: '연결한 줄이 케이뱅크로 입금 완료된 줄이 아닙니다' }) });
    await vm.runInContext("_pmDownload('kbank')", w);
    assert.deepStrictEqual(w.__log.refile, []); assert.strictEqual(w.STATE.pmDirect.length, 2); assert.strictEqual(w.STATE.pmDirectErr, 0); assert.match(w.__log.toasts[0], /입금 완료된 줄이 아닙니다/);
  });

  await ta('§4 확인창 — 직접 줄은 건수·합계를 따로 · 없으면 종전 문구 그대로', () => {
    const w = world({ state: withDirect() });
    const picked = [target(1)];
    const a = vm.runInContext('_pmDownloadConfirmText("케이뱅크", ' + JSON.stringify(picked) + ', true)', w);
    assert.match(a, /^케이뱅크로 1건\(1,000원\)을 내려받습니다\./); assert.match(a, /직접 추가 줄 2건\(8,000원\): 리뷰웹 밖 작업 1건\(5,000원\) · 결제금액 차액 1건\(3,000원\)/);
    const b = vm.runInContext('_pmDownloadConfirmText("케이뱅크", ' + JSON.stringify(picked) + ')', w);
    assert.doesNotMatch(b, /직접 추가 줄/);
  });

  const failedRes = { ok: true,
    normal: [{ sheetId: 'S1', tabName: 'T1', tabLabel: 'T1', rowIndex: 1, reviewerName: '가짜1', amount: 1000 }, { sheetId: 'S1', tabName: 'T1', tabLabel: 'T1', rowIndex: 2, reviewerName: '가짜2', amount: 2000 },
      { sheetId: 'S1', tabName: 'T1', tabLabel: 'T1', rowIndex: 3, reviewerName: '가짜3', amount: 3000 }, { sheetId: 'S9', tabName: 'T9', tabLabel: 'T9', rowIndex: 9, reviewerName: '가짜9', amount: 9000 }],
    direct: [{ kind: 'external_work', reason: 'r', productAmount: 0, feeAmount: 5000, amount: 5000, workName: 'w', manualRef: null, bankName: '신한은행', bankAccount: '110123456789', accountHolder: 'h', memo: '' }] };
  await ta('§5 실패한 줄 다시 담기 — 담을 수 있는 줄은 체크 · 같은 계좌는 안 담고 · 고칠 줄/목록에 없는 줄은 따로 · 직접 실패 줄은 한 번만', async () => {
    const items = [target(1), target(2, { warnings: ['failed_account'] }), target(3, { payable: false, issues: ['dual_bundle_incomplete'] })];
    const w = world({ state: { pmItems: items, pmExcluded: { 'S1||T1||1': true, 'S1||T1||2': true }, pmBatches: [{ id: 'b9', seq: 131, failedCount: 5 }], pmFilter: { manager: '만두', workKeys: ['x'] }, pmWorkQ: '검색' }, api: async () => failedRes });
    await vm.runInContext('_pmRetryFailed(0)', w);
    assert.strictEqual(w.STATE.pmExcluded['S1||T1||1'], undefined, '담을 수 있는 줄은 체크가 켜진다');
    assert.strictEqual(w.STATE.pmExcluded['S1||T1||2'], true, '같은 계좌로 실패했던 줄은 자동으로 담지 않는다(결정 231)');
    const n = w.STATE.pmRetryNote;
    assert.deepStrictEqual([n.total, n.put, n.fix.length, n.same.length, n.gone.length, n.direct], [4, 1, 1, 1, 1, 1]);
    assert.match(n.fix[0].why, /동시진행 보완 필요/); assert.deepStrictEqual([w.STATE.pmFilter.manager, w.STATE.pmFilter.workKeys, w.STATE.pmWorkQ], ['', null, '']);
    assert.strictEqual(w.STATE.pmDirect.length, 1); assert.strictEqual(w.STATE.pmDirect[0].bankAccount, '110123456789');
    await vm.runInContext('_pmRetryFailed(0)', w);
    assert.strictEqual(w.STATE.pmDirect.length, 1, '같은 실패 줄을 두 번 눌러도 목록에 한 번만');
    // 서버 호출은 읽기뿐 — 쓰기 0
    assert.ok(w.__log.api.every(a => a.body === null && /failed-items$/.test(a.p)));
    const html2 = vm.runInContext('_pmRetryNoteHtml()', w);
    assert.match(html2, /4건 중 <b>1건<\/b>을 아래 입금 대상에 다시 담았습니다/); assert.match(html2, /실패한 직접 추가 줄 1건은 목록에 올라 있습니다/); assert.match(html2, /보완하러 가기/);
  });
  await ta('§5b 불러오지 못하면 아무것도 바꾸지 않고 안내한다', async () => {
    const w = world({ state: { pmItems: [target(1)], pmExcluded: { 'S1||T1||1': true }, pmBatches: [{ id: 'b9', seq: 1, failedCount: 1 }] }, api: async () => ({ ok: false }) });
    await vm.runInContext('_pmRetryFailed(0)', w);
    assert.strictEqual(w.STATE.pmExcluded['S1||T1||1'], true); assert.ok(!w.STATE.pmRetryNote); assert.match(w.__log.toasts[0], /불러오지 못했습니다/);
  });

  await ta('§6 동시진행 보류 — [보완하러 가기]는 기존 보완 창구로(작업보드 › 외부모집 수동제출) · 이름표가 다르면 열지 않는다', async () => {
    const it = target(4, { payable: false, issues: ['dual_bundle_incomplete'], tabGid: '123' });
    const w = world({ state: { pmItems: [it], pmFix: { works: [], accts: [] } } });
    assert.strictEqual(vm.runInContext('_pmFixLabel(' + JSON.stringify(it) + ')', w), '보완하러 가기');
    assert.strictEqual(vm.runInContext('_pmFixLabel({issues:["no_bank"]})', w), '보완');
    vm.runInContext('_pmRowFix(0)', w);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(w.STATE.pendingTab)), { sheetId: 'S1', tabName: 'T1', tabGid: '123', spreadsheetTitle: '' });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(w.STATE.pendingCndFix)), { sheetId: 'S1', tabName: 'T1', kind: 'dual' }); assert.deepStrictEqual(w.__log.views, ['workdesk']);
    // 작업보드가 열린 뒤 — 같은 작업이면 외부모집 수동제출 창, 권한이 없으면 안내만
    w.STATE.cur = { sheetId: 'S1', tabName: 'T1' }; vm.runInContext('_runPendingCndFix()', w);
    assert.deepStrictEqual(w.__log.forms, ['open']); assert.strictEqual(w.STATE.pendingCndFix, null);
    const d = world({ canOpen: false, state: { cur: { sheetId: 'S1', tabName: 'T1' }, pendingCndFix: { sheetId: 'S1', tabName: 'T1', kind: 'dual' } } });
    vm.runInContext('_runPendingCndFix()', d); assert.deepStrictEqual(d.__log.forms, []); assert.match(d.__log.toasts[0], /외부모집 수동제출/);
    const o = world({ state: { cur: { sheetId: 'S2', tabName: 'T2' }, pendingCndFix: { sheetId: 'S1', tabName: 'T1', kind: 'dual' } } });
    vm.runInContext('_runPendingCndFix()', o); assert.deepStrictEqual(o.__log.forms, [], '다른 작업이 열렸으면 열지 않는다');
  });

  await ta('§7 소스 — 서버 사유 라벨 · 금지 UI 없음 · 직접 줄 목록은 보통 줄 선택 상태를 건드리지 않는다', () => {
    assert.match(html, /dual_bundle_incomplete:'동시진행 보완 필요 — 네이버·쿠팡이 묶이지 않은 주문'/);
    assert.ok(!/↗/.test(BLOCK), '↗ 아이콘 금지'); assert.ok(!/avatar|initial/i.test(BLOCK), '이니셜 아바타 금지');
    assert.ok(!/pmExcluded|pmRetryOk/.test(BLOCK.replace(/\/\*[\s\S]*?\*\//g, '').replace(/STATE\.pmExcluded\[_pmKey\(it\)\]/g, '').replace(/STATE\.pmExcluded=STATE\.pmExcluded\|\|\{\};/g, '')) ||
      /delete STATE\.pmExcluded\[_pmKey\(it\)\]; put\.push\(f\);/.test(BLOCK), '다시 담기만 체크를 켠다');
    const sendBody = grab("async function _pmDownload(bank){", "async function _pmRefile(id){");
    assert.ok(/bank==='kbank' \? _pmDirectPayload\(\) : \[\]/.test(sendBody), '하나은행에는 직접 줄 없음');
    assert.ok(!/bankAccount|bankName|accountHolder/.test(sendBody), '내려받기 함수는 계좌 값을 만들지 않는다 — 서버가 연결 줄에서 가져온다');
  });

  console.log(`\n${fail ? '✗' : '✓'} 통과 ${pass} / 실패 ${fail}\n`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
