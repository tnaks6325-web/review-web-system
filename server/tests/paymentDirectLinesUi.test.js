'use strict';
const { wdErrSandbox } = require('./helpers/wdErrSandbox');  // 결정 469 — 실패 문장 한 벌을 실어 준다
/**
 * 회귀가드 — 입금관리 「직접 추가 줄」 화면 (결정 455) · 실제 workdesk.html 함수를 vm 에서 실행한다(정규식 문자열 검사가 아니라 동작).
 *   ★ 미리보기 서버(/direct/paste-preview)는 **진짜 파서(utils/directPasteParse)** 로 흉내 낸다 — 화면 ↔ 파서 계약이 어긋나면 여기서 깨진다.
 *
 * 고정하는 것:
 *   §1 연결 종류(차액·반품·보상) 담기 — 금액 0/상한 초과/사유 없음/작업·리뷰어 미선택은 목록에 못 올린다 · 같은 줄은 확인
 *   §2 붙여넣기 **표** — 아무 칸에서 붙이면 그 칸부터 채움 · 직접 고치기 · × · 역할 바꾸기 · 키보드 · 빨간 칸 · 빨간 줄이 하나라도 있으면 **아무것도 안 담긴다** · 고치면 담긴다 · 빼면 담긴다 · 같은 줄은 「그래도 담기」를 눌러야 · 이미 담은 같은 줄 표시 · 칸 역할을 바꾸면 다시 읽는다
 *   §3 요청 모양 — 차액·보상은 계좌 칸을 안 보낸다 · 밖 작업은 서버가 알아본 정식 은행 이름 · 선지급 줄 연결은 케이뱅크만 · 은행 묶음별로 따로 나간다
 *   §4 내려받기 — 은행별 줄만 · 직접 줄만 있어도 가능 · 409 는 한 번만 묻고 확인한 줄만 allowDuplicate · 성공하면 그 은행 줄만 비운다 · 실패하면 그 줄이 붉게
 *   §5 확인창 — 그 은행의 직접 줄 건수·합계를 따로 읽어 준다
 *   §6 실패한 줄 다시 담기 — 보통 경로 · 직접 실패 줄은 그 회차 은행으로 다시 올린다
 *   §7 동시진행 보류 — [보완하러 가기] → 기존 보완 창구
 *   §8 목록 — 같은 붙여넣기는 한 묶음 · 접고 펼침 · 전체 빼기 · 하나은행 줄 표시
 *   §9 소스
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const P = require('../src/utils/directPasteParse');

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
const FILTERS = grab('const PM_MANAGER_NICK=', 'function _pmSelectedPaymentTotal(') + grab('function _pmVisibleItems(){', '/** 담당자 칩 값');

/** /direct/paste-preview 를 진짜 파서로 흉내 낸다(서버 서비스가 하는 일 중 DB 를 뺀 것 — 이미 있는 같은 줄은 existing 으로 준다) */
function fakePreview(body, existing = new Set()) {
  if (body.split) return P.gridFromText(body.text);   // 표에 붙여 넣기 — 칸 나누기만
  const out = Array.isArray(body.rows) ? { ok: true, ...P.revalidateRows(body.rows), roles: null, columns: null, notes: [], ambiguous: false } : P.parsePaste(body.text, { roles: body.roles });
  if (!out.ok) return out;
  const wn = String(body.workName || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (wn) for (const r of out.rows) if (existing.has(`${wn}|${r.bankAccount}|${r.amount}`) && !r.problems.includes('dup_existing')) { r.problems.push('dup_existing'); r.dupExistingStatus = 'pending'; }
  out.problemCount = out.rows.filter(r => P.blockingProblems(r).length).length;
  return out;
}

function world(over = {}) {
  const log = { toasts: [], confirms: [], api: [], renders: 0, views: [], refile: [], loads: 0, forms: [] };
  const confirmQueue = over.confirms || [];
  const ctx = {
    STATE: Object.assign({ pmItems: [], pmExcluded: {}, pmBatches: [], pmDirect: [], pmFilter: { manager: '', workKeys: null }, pmPrefund: null }, over.state || {}),
    esc: s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])),
    _pmNum: n => (Number(n) || 0).toLocaleString('en-US'),
    toast: (m) => log.toasts.push(m), _toast: (m) => log.toasts.push(m), ...wdErrSandbox({ onErr: (m) => log.toasts.push(m) }),
    confirm: (m) => { log.confirms.push(m); return confirmQueue.length ? confirmQueue.shift() : true; },
    _pmRender: () => { log.renders++; },
    _pmFilterState: () => ctx.STATE.pmFilter, _pmManagerLabel: () => '전체 담당자',
    _pmKey: it => it.sheetId + '||' + it.tabName + '||' + it.rowIndex,
    _pmNeedsMemo: it => (it.warnings || []).includes('no_memo'),
    _pmOn: it => it.payable && !(it.warnings || []).includes('no_memo') && !ctx.STATE.pmExcluded[it.sheetId + '||' + it.tabName + '||' + it.rowIndex],
    _pmVisibleItems: () => ctx.STATE.pmItems, _pmWorkKey: it => it.sheetId + '||' + it.tabName, _pmSelectableRow: it => it.payable && !(it.warnings || []).includes('no_memo'),
    _pmPrefundConfirmLines: () => '', _pmEuro: w => (String(w).endsWith('뱅크') ? '로' : '으로'),
    PAY_BANKS: [['kbank', '케이뱅크'], ['hana', '하나은행']],
    PAY_ISSUE_LABEL: { dual_bundle_incomplete: '동시진행 보완 필요 — 네이버·쿠팡이 묶이지 않은 주문', no_bank: '이체은행 미지정' },
    PAY_FIX_KIND: { no_bank: 'work', dual_bundle_incomplete: 'dual' },
    _pmRefile: async (id) => { log.refile.push(id); }, _pmLoad: async () => { log.loads++; },
    _pmCloseDialog() {}, switchView: v => { log.views.push(v); },
    __dom: over.dom || {},
    document: { getElementById: id => (ctx.__dom && ctx.__dom[id]) || null, querySelector: () => null, querySelectorAll: () => [] },
    api: async (p, o) => {
      const body = o && o.body ? JSON.parse(o.body) : null;
      log.api.push({ p, body });
      if (/direct\/paste-preview$/.test(p)) return fakePreview(body, over.existing);
      return over.api ? over.api(p, o, log) : { ok: true };
    },
    setTimeout: (fn) => { fn(); return 0; }, clearTimeout() {}, canOpenExternalManualOrder: () => over.canOpen !== false, openExternalManualOrder: () => { log.forms.push('open'); },
    console, Number, String, Math, Array, Object, JSON, Set, Map,
  };
  vm.createContext(ctx);
  vm.runInContext(BLOCK, ctx); vm.runInContext(CONFIRM, ctx); vm.runInContext(DOWNLOAD, ctx); vm.runInContext(ROWFIX, ctx); vm.runInContext(PENDING, ctx); vm.runInContext(FILTERS, ctx);
  ctx.__log = log;
  return ctx;
}
function dom(values) {
  const out = {};
  for (const [id, value] of Object.entries(values)) out[id] = { value, style: {}, classList: { toggle() {}, add() {}, remove() {} }, setAttribute() {}, innerHTML: '', textContent: '' };
  return out;
}
const run = (w, code) => vm.runInContext(code, w);
const linkedDlg = (over = {}) => ({ kind: 'price_diff', work: { sheetId: 'S', tabName: 'T', label: '가짜 작업' }, row: { id: 'i1', rowIndex: 4, reviewerName: '가짜하나', bankName: '국민은행', accountTail: '1002', directLines: [] }, ...over });
const target = (row, o = {}) => ({ sheetId: 'S1', tabName: 'T1', tabLabel: 'T1', rowIndex: row, reviewerName: '가짜' + row, amount: 1000 * row, payable: true, issues: [], warnings: [], bank: 'kbank', payoutFp: 'fp', ...o });
const GOOD = '국민은행\t110-123-456789\t가짜하나\t30,000\n신한\t110123456780\t가짜둘\t25000\n카카오뱅크\t3333123456789\t가짜셋\t24900원';
const BAD1 = '국민은행\t110-123-456789\t가짜하나\t30,000\n없는은행\t110123456780\t가짜둘\t25000\n카카오뱅크\t3333123456789\t가짜셋\t24900원';
/** 붙여넣기 표를 열고(은행 선택) — 화면 함수 그대로 */
async function openGrid(w, { bank = 'kbank', workName = '가짜 블로그 체험단', reason = '블로그 체험단 리뷰비', manual = null } = {}) {
  w.__dom = dom({ pmDirWorkName: workName, pmDirReason: reason });
  run(w, `STATE.pmDirDlg={ kind:'external_work', bank:${JSON.stringify(bank)}, work:null, row:null, works:null, rows:null, manual:${JSON.stringify(manual)} }; _pmDirGridInit(STATE.pmDirDlg)`);
  return w.STATE.pmDirDlg;
}
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r)); };
/** 진짜 붙여넣기 이벤트 모양(clipboardData.getData) 으로 (r,c) 칸에서 붙인다 — 화면의 onpaste 함수 그대로 */
async function pasteAt(w, text, r, c) {
  w.__ev = { clipboardData: { getData: () => text }, preventDefault() { this.prevented = true; } };
  const p = run(w, `_pmDirPaste(__ev,${r},${c})`); if (p && p.then) await p; await settle();
  return w.__ev;
}
const commit = (w) => run(w, '_pmDirectCommit()');
const redN = (w) => w.STATE.pmDirDlg.grid.filter(r => run(w, `_pmDirRed(${JSON.stringify(r)})`).length).length;
const _blankRow = (r) => r.cells.every(c => !String(c).trim());
const _live = (d) => d.grid.filter(r => !_blankRow(r));

(async () => {
  console.log('\n▶ 직접 추가 줄 화면 회귀가드 (결정 455)\n');

  await ta('§1 연결 종류 담기 검증 — 금액 0 · 상한 초과 · 사유 없음 · 작업·리뷰어 미선택은 목록에 못 올린다', () => {
    const cases = [
      [{ pmDirProduct: '0', pmDirFee: '0', pmDirReason: '사유' }, linkedDlg(), /0원/], [{ pmDirProduct: '1000001', pmDirFee: '0', pmDirReason: '사유' }, linkedDlg(), /1,000,000/],
      [{ pmDirProduct: '3000', pmDirFee: '0', pmDirReason: '  ' }, linkedDlg(), /사유/],
      [{ pmDirProduct: '3000', pmDirFee: '0', pmDirReason: '사유' }, { kind: 'price_diff', work: null, row: null }, /작업을 먼저/],
      [{ pmDirProduct: '3000', pmDirFee: '0', pmDirReason: '사유' }, { kind: 'return_comp', work: { sheetId: 'S', tabName: 'T', label: 'x' }, row: null }, /리뷰어 줄/],
    ];
    for (const [f, dlg, re] of cases) {
      const w = world({ dom: dom(f), state: { pmDirDlg: dlg } });
      assert.strictEqual(commit(w), false, String(re)); assert.strictEqual(w.STATE.pmDirect.length, 0); assert.match(w.__log.toasts.join('|'), re);
    }
    const w = world({ dom: dom({ pmDirProduct: '3000', pmDirFee: '0', pmDirReason: '결제금액 차이' }), state: { pmDirDlg: linkedDlg() } });
    assert.strictEqual(commit(w), true); assert.strictEqual(w.STATE.pmDirect.length, 1);
    assert.strictEqual(w.STATE.pmDirect[0].bank, 'kbank', '차액·보상은 언제나 케이뱅크');
  });
  await ta('§1c [리뷰 P2] 연결 종류 금액 칸 — 입력한 글자를 그대로 검사한다: 「1,000.50」「-1,500」「12.5」「1e3」·글자 섞임은 거부(조용히 숫자만 남기지 않는다) · 천 단위 쉼표와 끝의 「원」은 허용 · 사유를 보여 준다', () => {
    const tryAmt = (product, fee = '0') => { const w = world({ dom: dom({ pmDirProduct: product, pmDirFee: fee, pmDirReason: '사유' }), state: { pmDirDlg: linkedDlg() } }); const ok = commit(w); return { ok, w }; };
    for (const [v, re] of [['1,000.50', /소수점/], ['-1,500', /마이너스|음수/], ['12.5', /소수점/], ['1e3', /숫자와 쉼표/], ['3a000', /숫자와 쉼표/], ['1,00', /쉼표/], ['１２３', /숫자와 쉼표/]]) {
      const { ok, w } = tryAmt(v); assert.strictEqual(ok, false, v); assert.strictEqual(w.STATE.pmDirect.length, 0, v); assert.match(w.__log.toasts.join('|'), re, v);
      const f = tryAmt('0', v); assert.strictEqual(f.ok, false, '리뷰비 칸도 같다: ' + v); assert.strictEqual(f.w.STATE.pmDirect.length, 0);
    }
    for (const [v, n] of [['1,500', 1500], ['1500원', 1500], [' 1,500 원 ', 1500], ['3000', 3000], ['', 0]]) {
      const { ok, w } = tryAmt(v, v === '' ? '2000' : '0'); assert.strictEqual(ok, true, JSON.stringify(v)); assert.strictEqual(w.STATE.pmDirect[0].amount, v === '' ? 2000 : n);
    }
    // 합계 줄(입력 중 표시)에도 바로 보인다
    const els = dom({ pmDirProduct: '1,000.50', pmDirFee: '0', pmDirSum: '' }); const w = world({ dom: els, state: { pmDirDlg: linkedDlg() } });
    run(w, '_pmDirectSumPaint()'); assert.match(els.pmDirSum.textContent, /소수점/);
    els.pmDirProduct.value = '1,500'; run(w, '_pmDirectSumPaint()'); assert.strictEqual(els.pmDirSum.textContent, '합계 1,500원');
  });
  await ta('§1b 같은 줄 — 목록·이미 담긴 직접 줄과 같으면 확인(취소하면 안 올라간다 · 확인하면 allowDuplicate)', () => {
    const row = { id: 'i1', rowIndex: 4, reviewerName: '가짜하나', bankName: '국민은행', accountTail: '1002', directLines: [{ kind: 'price_diff', amount: 3000, status: 'paid' }] };
    const w = world({ confirms: [false, true], dom: dom({ pmDirProduct: '3000', pmDirFee: '0', pmDirReason: '사유' }), state: { pmDirDlg: linkedDlg({ row }) } });
    assert.strictEqual(commit(w), false); assert.match(w.__log.confirms[0], /같은 줄이 이미 있습니다/); assert.strictEqual(w.STATE.pmDirect.length, 0);
    assert.strictEqual(commit(w), true); assert.strictEqual(w.STATE.pmDirect[0].allowDuplicate, true);
    const w2 = world({ dom: dom({ pmDirProduct: '3001', pmDirFee: '0', pmDirReason: '사유' }), state: { pmDirDlg: linkedDlg({ row }) } });
    assert.strictEqual(commit(w2), true); assert.strictEqual(w2.__log.confirms.length, 0);
  });

  /* ═══ §2 붙여넣기 표 ═══ */
  await ta('§2 빈 표의 첫 칸에 붙이면 칸 역할을 알아맞혀 채운다 · 머리글은 건너뛴다 · 전부 초록이면 담긴다(정식 은행 이름 · 사유/작업 이름은 전체에)', async () => {
    const w = world(); await openGrid(w);
    assert.strictEqual(w.STATE.pmDirDlg.grid.length, 5, '빈 표 = 빈 줄 5개'); assert.deepStrictEqual(Array.from(w.STATE.pmDirDlg.roles), ['bank', 'account', 'holder', 'product', 'fee']);
    await pasteAt(w, '은행\t계좌번호\t예금주\t이체금액\n' + GOOD, 0, 0);
    const d = w.STATE.pmDirDlg;
    assert.strictEqual(d.headerSkipped, true); assert.deepStrictEqual(d.roles.slice(0, 4), ['bank', 'account', 'holder', 'product']);
    assert.deepStrictEqual(d.grid.slice(0, 3).map(r => r.cells.slice(0, 4)), [['국민은행', '110-123-456789', '가짜하나', '30,000'], ['신한', '110123456780', '가짜둘', '25000'], ['카카오뱅크', '3333123456789', '가짜셋', '24900원']]);
    assert.strictEqual(d.grid.length, 5); assert.ok(_blankRow(d.grid[3]) && _blankRow(d.grid[4]), '아래는 빈 줄');
    assert.strictEqual(redN(w), 0); assert.strictEqual(commit(w), true);
    assert.deepStrictEqual(w.STATE.pmDirect.map(l => [l.kind, l.bank, l.workName, l.reason, l.bankName, l.bankAccount, l.accountHolder, l.productAmount, l.feeAmount, l.amount, l.manualRef]),
      [['external_work', 'kbank', '가짜 블로그 체험단', '블로그 체험단 리뷰비', '국민은행', '110123456789', '가짜하나', 30000, 0, 30000, null],
        ['external_work', 'kbank', '가짜 블로그 체험단', '블로그 체험단 리뷰비', '신한은행', '110123456780', '가짜둘', 25000, 0, 25000, null],
        ['external_work', 'kbank', '가짜 블로그 체험단', '블로그 체험단 리뷰비', '카카오뱅크', '3333123456789', '가짜셋', 24900, 0, 24900, null]]);
    assert.strictEqual(w.STATE.pmDirDlg, null); assert.ok(w.STATE.pmDirect.every(l => l.allowDuplicate === false));
  });
  await ta('§2a ★ 표의 3번째 줄 · 2번째 칸에서 붙이면 그 칸부터 채운다(스프레드시트처럼) — 위·왼쪽은 그대로 · 줄·칸은 필요한 만큼 늘어난다', async () => {
    const w = world(); await openGrid(w);
    await pasteAt(w, GOOD, 0, 0);
    const before = JSON.parse(JSON.stringify(w.STATE.pmDirDlg.grid.map(r => r.cells)));
    await pasteAt(w, 'AA\tBB\nCC\tDD', 2, 1);   // 3번째 줄(r=2) · 2번째 칸(c=1)
    const d = w.STATE.pmDirDlg;
    assert.deepStrictEqual(d.grid[2].cells.slice(0, 4), [before[2][0], 'AA', 'BB', before[2][3]], '3번째 줄: 첫 칸·넷째 칸은 그대로, 2·3번째 칸이 덮어써짐');
    assert.deepStrictEqual(d.grid[3].cells.slice(0, 4), ['', 'CC', 'DD', ''], '4번째 줄(빈 줄)도 2번째 칸부터');
    assert.deepStrictEqual(d.grid[0].cells, before[0]); assert.deepStrictEqual(d.grid[1].cells, before[1]);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(d.sel)), { ar: 2, ac: 1, fr: 3, fc: 2 }, '붙인 범위가 선택돼 보인다');
    // 줄이 모자라면 늘어난다
    await pasteAt(w, 'x1\ty1\nx2\ty2\nx3\ty3\nx4\ty4', 4, 0);
    assert.ok(d.grid.length >= 8); assert.deepStrictEqual(d.grid[7].cells.slice(0, 2), ['x4', 'y4']); assert.ok(_blankRow(d.grid[d.grid.length - 1]), '맨 아래는 늘 빈 줄');
    // 칸이 모자라면 늘어난다(새 칸은 무시 역할)
    await pasteAt(w, 'p\tq\tr', 0, 4);
    assert.strictEqual(d.roles.length, 7); assert.deepStrictEqual(d.roles.slice(5), ['skip', 'skip']); assert.deepStrictEqual(d.grid[0].cells.slice(4), ['p', 'q', 'r']); assert.ok(d.grid.every(r => r.cells.length === 7));
    // 한 칸짜리 글(탭·줄바꿈 없음)은 가로채지 않는다 — 입력칸이 그냥 붙인다
    let prevented = false; const r = run(w, '_pmDirPaste(' + '{ clipboardData:{ getData:()=>"110123456789" }, preventDefault(){ globalThis.__pd=true } }' + ',1,1)');
    assert.strictEqual(r, undefined); assert.ok(!w.__pd);
  });
  await ta('§2b ★ 빨간 칸이 하나라도 있으면 아무것도 담지 않는다 — 어느 칸이 붉은지(은행 칸) · 줄 아래 사유 문장 · 문제 줄 수', async () => {
    const w = world(); await openGrid(w); await pasteAt(w, BAD1, 0, 0);
    const d = w.STATE.pmDirDlg; assert.strictEqual(redN(w), 1);
    assert.deepStrictEqual(d.grid.map((r, i) => d.roles.map((_, c) => run(w, `_pmDirCellRed(STATE.pmDirDlg, STATE.pmDirDlg.grid[${i}], ${c})`)).filter(Boolean).length), [0, 1, 0, 0, 0]);
    assert.strictEqual(run(w, '_pmDirCellRed(STATE.pmDirDlg, STATE.pmDirDlg.grid[1], 0)'), true, '2번째 줄의 은행 칸만 붉다'); assert.strictEqual(run(w, '_pmDirCellRed(STATE.pmDirDlg, STATE.pmDirDlg.grid[1], 1)'), false);
    assert.match(run(w, '_pmDirProbText(STATE.pmDirDlg.grid[1])'), /은행 이름을 알 수 없습니다/);
    assert.strictEqual(commit(w), false); assert.strictEqual(w.STATE.pmDirect.length, 0); assert.match(w.__log.toasts.join('|'), /문제가 있는 줄이 1건/); assert.ok(w.STATE.pmDirDlg, '창은 그대로');
  });
  await ta('§2c 칸에 직접 쳐서 고치면 서버가 다시 검사한다 — 확인 전에는 담기지 않는다 · 고친 칸만 바뀐다 · 맨 아래 빈 줄 유지', async () => {
    const w = world(); await openGrid(w); await pasteAt(w, BAD1, 0, 0);
    const calls = w.__log.api.length;
    run(w, "_pmDirCellEdit(1,0,'신한은행')");
    const d = w.STATE.pmDirDlg; assert.strictEqual(d.dirty, true); assert.strictEqual(commit(w), false);
    await settle(w);
    assert.strictEqual(redN(w), 0); assert.strictEqual(d.grid[1].res.bankName, '신한은행'); assert.strictEqual(d.grid[0].cells[2], '가짜하나'); assert.ok(w.__log.api.length > calls);
    assert.strictEqual(commit(w), true); assert.strictEqual(w.STATE.pmDirect.length, 3); assert.deepStrictEqual(w.STATE.pmDirect.map(l => l.bankName), ['국민은행', '신한은행', '카카오뱅크']);
    // 마지막 줄까지 채우면 아래에 빈 줄이 새로 생긴다
    const e = world(); await openGrid(e); run(e, "_pmDirCellEdit(4,0,'국민은행')"); assert.ok(e.STATE.pmDirDlg.grid.length >= 6 && _blankRow(e.STATE.pmDirDlg.grid[e.STATE.pmDirDlg.grid.length - 1]));
  });
  await ta('§2d 줄 끝 ×로 줄을 지우면 다시 검사 — 빨간 줄을 지우면 나머지가 담긴다 · 다 지워도 빈 줄 5개는 남는다', async () => {
    const w = world(); await openGrid(w); await pasteAt(w, BAD1, 0, 0);
    const calls0 = w.__log.api.length;
    run(w, '_pmDirRowDel(1)'); await settle(w);
    assert.ok(w.__log.api.length > calls0, '줄을 지우면 다시 검사한다'); assert.deepStrictEqual(w.__log.api[w.__log.api.length - 1].body.rows.map(x => x.n), [1, 2], '남은 줄은 번호를 다시 매겨 보낸다');
    const d = w.STATE.pmDirDlg; assert.strictEqual(_live(d).length, 2); assert.strictEqual(redN(w), 0);
    // 같은 줄의 앞쪽을 지우면 뒤쪽은 더 이상 같은 줄이 아니다 — 다시 검사해야 풀린다(그래도 담기 없이)
    const dp = world(); await openGrid(dp); await pasteAt(dp, '국민은행\t110123456789\t가짜\t30000\n국민은행\t110-123-456789\t가짜\t30000', 0, 0);
    assert.strictEqual(redN(dp), 1); run(dp, '_pmDirRowDel(0)'); await settle(dp);
    assert.strictEqual(redN(dp), 0); assert.deepStrictEqual(dp.STATE.pmDirDlg.grid[0].res.problems, []); assert.strictEqual(commit(dp), true); assert.deepStrictEqual(dp.STATE.pmDirect.map(l => l.allowDuplicate), [false]);
    assert.strictEqual(commit(w), true); assert.deepStrictEqual(w.STATE.pmDirect.map(l => l.accountHolder), ['가짜하나', '가짜셋']);
    const e = world(); await openGrid(e); await pasteAt(e, BAD1, 0, 0);
    for (let i = 0; i < 3; i++) run(e, '_pmDirRowDel(0)');
    assert.strictEqual(e.STATE.pmDirDlg.grid.length >= 5, true); assert.strictEqual(_live(e.STATE.pmDirDlg).length, 0); assert.strictEqual(commit(e), false); assert.match(e.__log.toasts.join('|'), /표에 줄이 없습니다/);
  });
  await ta('§2e 금액·계좌·예금주 문제도 같다 — 어느 칸이 붉은지(금액 칸·계좌 칸·예금주 칸) · 담기 거부', async () => {
    const txt = ['국민은행\t110123456781\t가짜일\t0', '국민은행\t110123456782\t가짜이\t1000.5', '국민은행\t110123456783\t가짜삼\t-1', '국민은행\t110123456784\t가짜사\t1000001', '국민은행\t12345\t가짜오\t1000', '국민은행\t110123456786\t\t1000', '국민은행\t110123456787\t가짜칠\t1000'].join('\n');
    const w = world(); await openGrid(w); await pasteAt(w, txt, 0, 0); const d = w.STATE.pmDirDlg;
    assert.strictEqual(redN(w), 6); assert.deepStrictEqual(d.grid.slice(0, 7).map(r => (r.res.problems[0] || '')), ['amount_zero', 'amount_bad', 'amount_bad', 'amount_too_big', 'account_bad', 'holder_missing', '']);
    const redCols = i => d.roles.map((_, c) => c).filter(c => run(w, `_pmDirCellRed(STATE.pmDirDlg, STATE.pmDirDlg.grid[${i}], ${c})`));
    assert.deepStrictEqual([0, 1, 2, 3, 4, 5, 6].map(redCols), [[3], [3], [3], [3], [1], [2], []], '문제가 있는 칸만 붉다(금액 문제는 값이 적힌 금액 칸)');
    assert.strictEqual(commit(w), false); assert.strictEqual(w.STATE.pmDirect.length, 0);
  });
  await ta('§2f 같은 줄 — 「그래도 담기」를 눌러야 풀리고 그 줄만 allowDuplicate · 눌러도 다른 문제는 계속 막는다', async () => {
    const txt = '국민은행\t110123456789\t가짜\t30000\nKB국민\t110-123-456789\t가짜\t30,000\n신한은행\t110123456780\t가짜둘\t1000';
    const w = world(); await openGrid(w); await pasteAt(w, txt, 0, 0); const d = w.STATE.pmDirDlg;
    assert.deepStrictEqual(d.grid.slice(0, 3).map(r => r.res.problems), [[], ['dup_in_paste'], []]); assert.strictEqual(redN(w), 1); assert.strictEqual(commit(w), false);
    run(w, '_pmDirDupOk(1)'); assert.strictEqual(redN(w), 0); assert.strictEqual(commit(w), true);
    assert.deepStrictEqual(w.STATE.pmDirect.map(l => l.allowDuplicate), [false, true, false]);
    const e = world(); await openGrid(e); await pasteAt(e, txt + '\n국민은행\t110123456781\t가짜\t0', 0, 0);
    run(e, '_pmDirDupOk(1)'); assert.strictEqual(redN(e), 1, '0원 줄은 계속 빨강'); assert.strictEqual(commit(e), false);
    // 같은 줄이면서 예금주도 비었다 — 「그래도 담기」는 같은 줄만 풀고 예금주 문제는 그대로 막는다
    const h = world(); await openGrid(h); await pasteAt(h, '국민은행\t110123456789\t가짜\t30000\n국민은행\t110123456789\t\t30000', 0, 0);
    assert.deepStrictEqual(h.STATE.pmDirDlg.grid[1].res.problems.slice().sort(), ['dup_in_paste', 'holder_missing']);
    run(h, '_pmDirDupOk(1)'); assert.deepStrictEqual(run(h, '_pmDirRed(STATE.pmDirDlg.grid[1])'), ['holder_missing']); assert.strictEqual(commit(h), false); assert.strictEqual(h.STATE.pmDirect.length, 0);
    // 고치면 확인은 풀린다(내용이 달라졌으므로)
    const f = world(); await openGrid(f); await pasteAt(f, txt, 0, 0); run(f, '_pmDirDupOk(1)'); run(f, "_pmDirCellEdit(1,3,'30,001')"); assert.strictEqual(f.STATE.pmDirDlg.grid[1].dupOk, false);
  });
  await ta('§2g 이미 있는 같은 줄(서버 확인)과 이미 목록에 담은 같은 줄 — 둘 다 빨강 · 작업 이름이 다르면 같은 줄이 아니다', async () => {
    const existing = new Set(['가짜 블로그 체험단|110123456789|30000']);
    const w = world({ existing }); await openGrid(w); await pasteAt(w, GOOD, 0, 0); const d = w.STATE.pmDirDlg;
    assert.deepStrictEqual(d.grid[0].res.problems, ['dup_existing']); assert.match(run(w, '_pmDirProbText(STATE.pmDirDlg.grid[0])'), /이미 다른 대량이체에 있습니다 \(대기 중\)/);
    assert.strictEqual(commit(w), false);
    const o = world({ existing }); await openGrid(o, { workName: '다른 작업' }); await pasteAt(o, GOOD, 0, 0); assert.strictEqual(redN(o), 0);
    const s = world(); await openGrid(s); await pasteAt(s, GOOD, 0, 0); assert.strictEqual(commit(s), true);
    await openGrid(s); await pasteAt(s, GOOD, 0, 0); assert.deepStrictEqual(s.STATE.pmDirDlg.grid.slice(0, 3).map(r => r.res.problems), [['dup_staged'], ['dup_staged'], ['dup_staged']]); assert.strictEqual(commit(s), false);
    assert.strictEqual(s.STATE.pmDirect.length, 3, '두 번째는 담기지 않았다');
  });
  await ta('§2h 머리글 칸의 역할을 바꾸면 다시 읽고 다시 검사한다 — 같은 역할은 한 칸만(먼저 있던 칸은 무시) · 금액 칸을 리뷰비로 바꾸면 리뷰비로 담긴다', async () => {
    const txt = '국민은행\t110123456789\t가짜하나\t30000\t3000\n신한은행\t110123456780\t가짜둘\t25000\t3000';
    const w = world(); await openGrid(w); await pasteAt(w, txt, 0, 0); const d = w.STATE.pmDirDlg;
    assert.deepStrictEqual(d.roles.slice(0, 5), ['bank', 'account', 'holder', 'product', 'fee']); assert.strictEqual(d.ambiguous, true);
    assert.deepStrictEqual(d.grid.slice(0, 2).map(r => [r.res.productAmount, r.res.feeAmount]), [[30000, 3000], [25000, 3000]]);
    const calls = w.__log.api.length;
    run(w, "_pmDirRoleSet(3,'fee')");   // 4번째 칸을 리뷰비로 → 먼저 리뷰비였던 5번째 칸은 무시
    assert.deepStrictEqual(d.roles.slice(0, 5), ['bank', 'account', 'holder', 'fee', 'skip']); await settle(w);
    assert.ok(w.__log.api.length > calls, '역할을 바꾸면 다시 검사한다'); assert.deepStrictEqual(d.grid.slice(0, 2).map(r => [r.res.productAmount, r.res.feeAmount]), [[0, 30000], [0, 25000]]);
    const sent = w.__log.api.filter(a => /paste-preview/.test(a.p) && a.body.rows).pop().body.rows;
    assert.deepStrictEqual(sent.map(x => [x.productAmount, x.feeAmount]), [['', '30000'], ['', '25000']]);
    assert.strictEqual(d.notes.length, 0, '직원이 고르면 자동 읽기 안내는 지운다');
    assert.strictEqual(commit(w), true); assert.deepStrictEqual(w.STATE.pmDirect.map(l => [l.productAmount, l.feeAmount, l.amount]), [[0, 30000, 30000], [0, 25000, 25000]]);
    // 은행 칸이 없으면 모든 줄이 은행 없음(빨강)
    const e = world(); await openGrid(e); await pasteAt(e, txt, 0, 0); run(e, "_pmDirRoleSet(0,'skip')"); await settle(e);
    assert.deepStrictEqual(e.STATE.pmDirDlg.grid.slice(0, 2).map(r => r.res.problems), [['bank_missing'], ['bank_missing']]); assert.strictEqual(commit(e), false);
  });
  await ta('§2i 한도 — 2,001줄 글은 서버가 거절(문구 표시 · 표는 그대로) · 붙이면 2,000줄을 넘는 위치도 거절 · 확인 중에는 안 담긴다 · 서버가 못 줄 때도', async () => {
    const big = Array.from({ length: 2001 }, (_, i) => `국민은행\t${2000000000000 + i}\t가짜${i}\t1000`).join('\n');
    const w = world(); await openGrid(w); await pasteAt(w, big, 0, 0);
    assert.match(w.STATE.pmDirDlg.err, /2,000줄/); assert.strictEqual(_live(w.STATE.pmDirDlg).length, 0); assert.strictEqual(commit(w), false);
    const two = Array.from({ length: 1999 }, (_, i) => `국민은행\t${2000000000000 + i}\t가짜${i}\t1000`).join('\n');
    const x = world(); await openGrid(x); await pasteAt(x, two, 0, 0); assert.strictEqual(_live(x.STATE.pmDirDlg).length, 1999);
    await pasteAt(x, '국민은행\t1\t가\t1\n국민은행\t2\t나\t1', 1999, 0);   // 2000번째·2001번째 줄 → 거절
    assert.match(x.STATE.pmDirDlg.err, /2,000줄/); assert.strictEqual(_live(x.STATE.pmDirDlg).length, 1999);
    const w3 = world(); await openGrid(w3); await pasteAt(w3, GOOD, 0, 0); const d3 = w3.STATE.pmDirDlg; d3.busy = true; assert.strictEqual(commit(w3), false); assert.match(w3.__log.toasts.join('|'), /확인하는 중/);
    d3.busy = false; d3.dirty = true; assert.strictEqual(commit(w3), false);
    const g = world(); await openGrid(g); await pasteAt(g, GOOD, 0, 0); g.api = async () => null; run(g, "_pmDirCellEdit(0,0,'신한은행')"); await settle(g);
    assert.match(g.STATE.pmDirDlg.err, /확인하지 못했습니다/); assert.strictEqual(commit(g), false);
  });
  await ta('§2j 작업 이름·사유가 비면 안 담긴다', async () => {
    for (const [o, re] of [[{ workName: '' }, /작업 이름/], [{ reason: ' ' }, /사유/]]) {
      const w = world(); await openGrid(w, o); await pasteAt(w, GOOD, 0, 0);
      assert.strictEqual(commit(w), false); assert.match(w.__log.toasts.join('|'), re); assert.strictEqual(w.STATE.pmDirect.length, 0);
    }
  });
  await ta('§2k 키보드 — Enter/Shift+Enter 아래·위 · Tab/Shift+Tab 오른쪽·왼쪽(줄 끝에서 다음 줄 첫 칸) · 화살표 위·아래 · 왼쪽/오른쪽은 글 끝에서만 · 맨 위 위쪽은 기본 동작', async () => {
    const w = world(); await openGrid(w); const nav = (...a) => JSON.stringify(run(w, `_pmDirNavTarget(STATE.pmDirDlg,${a.map(x => JSON.stringify(x)).join(',')})`));
    assert.strictEqual(nav('Enter', false, 1, 2, false, false), '{"r":2,"c":2}'); assert.strictEqual(nav('Enter', true, 1, 2, false, false), '{"r":0,"c":2}');
    assert.strictEqual(nav('Tab', false, 0, 1, false, false), '{"r":0,"c":2}'); assert.strictEqual(nav('Tab', false, 0, 4, false, false), '{"r":1,"c":0}', '줄 끝 → 다음 줄 첫 칸');
    assert.strictEqual(nav('Tab', true, 1, 0, false, false), '{"r":0,"c":4}'); assert.strictEqual(nav('Tab', true, 0, 0, false, false), 'null');
    assert.strictEqual(nav('ArrowDown', false, 0, 0, false, false), '{"r":1,"c":0}'); assert.strictEqual(nav('ArrowUp', false, 0, 0, false, false), 'null');
    assert.strictEqual(nav('ArrowRight', false, 0, 0, false, false), 'null', '글 중간이면 입력칸이 처리'); assert.strictEqual(nav('ArrowRight', false, 0, 0, false, true), '{"r":0,"c":1}'); assert.strictEqual(nav('ArrowRight', false, 0, 4, false, true), 'null');
    assert.strictEqual(nav('ArrowLeft', false, 0, 2, true, false), '{"r":0,"c":1}'); assert.strictEqual(nav('ArrowLeft', false, 0, 0, true, false), 'null'); assert.strictEqual(nav('a', false, 0, 0, true, true), 'null');
    // 키 이벤트 → 포커스 이동 요청(DOM 없이: 선택만 확인)
    const ev = { key: 'Enter', shiftKey: false, preventDefault() { this.stopped = true; } };
    run(w, 'globalThis.__ev=null'); w.__ev = ev; run(w, '_pmDirGridKey(__ev,0,1,null)'); assert.ok(ev.stopped); assert.deepStrictEqual(JSON.parse(JSON.stringify(w.STATE.pmDirDlg.sel)), { ar: 1, ac: 1, fr: 1, fc: 1 });
  });
  await ta('§2l Delete/Backspace — 여러 칸을 선택했으면 그 범위를 비우고 다시 검사 · 한 칸이면 입력칸 기본 동작에 맡긴다 · Shift+방향키로 범위 넓히기', async () => {
    const w = world(); await openGrid(w); await pasteAt(w, GOOD, 0, 0); const d = w.STATE.pmDirDlg;
    d.sel = { ar: 0, ac: 2, fr: 1, fc: 3 };
    const del = { key: 'Delete', preventDefault() { this.stopped = true; } }; w.__ev = del; run(w, '_pmDirGridKey(__ev,0,2,null)');
    assert.ok(del.stopped, '범위 삭제는 기본 동작을 막는다'); assert.deepStrictEqual([d.grid[0].cells[2], d.grid[0].cells[3], d.grid[1].cells[2], d.grid[1].cells[3]], ['', '', '', '']); assert.strictEqual(d.grid[2].cells[2], '가짜셋', '범위 밖은 그대로');
    await settle(w); assert.ok(redN(w) >= 2, '비운 칸이 있으면 다시 검사해 붉게');
    const one = { key: 'Backspace', preventDefault() { this.stopped = true; } }; d.sel = { ar: 2, ac: 2, fr: 2, fc: 2 }; w.__ev = one; run(w, '_pmDirGridKey(__ev,2,2,null)');
    assert.ok(!one.stopped); assert.strictEqual(d.grid[2].cells[2], '가짜셋', '한 칸은 직접 지우지 않는다(입력칸이 지운다)');
    const sh = { key: 'ArrowDown', shiftKey: true, preventDefault() { this.stopped = true; } }; d.sel = { ar: 0, ac: 0, fr: 0, fc: 0 }; w.__ev = sh; run(w, '_pmDirGridKey(__ev,0,0,null)');
    assert.ok(sh.stopped); assert.deepStrictEqual(JSON.parse(JSON.stringify(d.sel)), { ar: 0, ac: 0, fr: 1, fc: 0 });
  });
  await ta('§2m 칸 색 · 줄 아래 문장 · 합계 · 「그래도 담기」 단추 그리기 — 붉은 칸만 .bad · 문제 문장은 줄 바로 아래에 항상 보인다(마우스 올리기 불필요) · 요약 한 줄', async () => {
    const els = {}; const mk = () => { const set = new Set(); const kids = {}; const e = { style: {}, textContent: '', innerHTML: '', classList: { toggle: (n, on) => { on ? set.add(n) : set.delete(n); }, add: n => set.add(n), remove: n => set.delete(n), has: n => set.has(n) }, querySelector: s => (kids[s] = kids[s] || mk()), querySelectorAll: () => [] }; return e; };
    const root = mk(); const sum = mk(), hint = mk(), notes = mk();
    const w = world({ dom: { pmDirGrid: root, pmDirGridSum: sum, pmDirGridHint: hint, pmDirGridNotes: notes } });
    w.document.getElementById = id => ({ pmDirGrid: root, pmDirGridSum: sum, pmDirGridHint: hint, pmDirGridNotes: notes, pmDirWorkName: { value: '가짜 블로그 체험단' }, pmDirReason: { value: '사유' } })[id] || null;
    w.api = async (p, o) => { const body = JSON.parse(o.body); return body.split ? P.gridFromText(body.text) : fakePreview(body); };
    run(w, "STATE.pmDirDlg={kind:'external_work',bank:'kbank',manual:null}; _pmDirGridInit(STATE.pmDirDlg)");
    await pasteAt(w, BAD1, 0, 0, true);
    const tr = i => root.querySelector(`tr.pmg-row[data-r="${i}"]`), note = i => root.querySelector(`tr.pmg-note[data-nr="${i}"]`);
    assert.ok(tr(1).classList.has('red')); assert.ok(!tr(0).classList.has('red')); assert.ok(tr(1).querySelector('td[data-c="0"]').classList.has('bad')); assert.ok(!tr(1).querySelector('td[data-c="1"]').classList.has('bad'));
    assert.strictEqual(note(1).style.display, ''); assert.match(note(1).querySelector('span').textContent, /은행 이름을 알 수 없습니다/); assert.strictEqual(note(0).style.display, 'none');
    assert.strictEqual(tr(0).querySelector('.pmg-sum').textContent, '30,000'); assert.strictEqual(tr(0).querySelector('.pmgres').textContent, '→ 국민은행 (004)');
    assert.strictEqual(tr(1).querySelector('.pmg-dup').style.display, 'none', '일반 문제 줄에는 「그래도 담기」가 없다');
    assert.match(sum.innerHTML, /<b>3줄<\/b> · 합계 <b>79,900원<\/b> · .*문제 1줄/); assert.ok(sum.classList.has('bad'));
    // 같은 줄 — 「그래도 담기」가 줄 안에 보인다
    await pasteAt(w, '국민은행\t110123456789\t가짜\t30000\nKB국민\t110-123-456789\t가짜\t30,000', 0, 0, true);
    assert.strictEqual(tr(1).querySelector('.pmg-dup').style.display, ''); assert.match(note(1).querySelector('span').textContent, /같은 줄이 있습니다/);
    run(w, '_pmDirDupOk(1)'); assert.strictEqual(tr(1).querySelector('.pmg-dup').style.display, 'none'); assert.ok(tr(1).classList.has('ok')); assert.match(note(1).querySelector('span').textContent, /확인하고 담기로/);
    // 행 HTML — 입력칸 · 문제 줄 · 지우기 ×
    const html1 = run(w, '_pmDirRowHtml(STATE.pmDirDlg,0)');
    assert.strictEqual((html1.match(/<input /g) || []).length, 5); assert.match(html1, /class="pmg-x"/); assert.match(html1, /onpaste="_pmDirPaste\(event,0,0\)"/); assert.match(html1, /class="pmg-note"|<tr class="pmg-note" data-nr="0"/);
  });

  await ta('§2n ★ [리뷰 P1] 검사 응답 경쟁 — 고치는 순간 이미 날아간 옛 응답은 버려진다(디바운스를 기다리지 않는다) · 화면에 보이는 대체 계좌가 원래 계좌로 담기지 않는다 · 확인 중에는 담기지 않는다', async () => {
    const w = world(); await openGrid(w);
    await pasteAt(w, '국민은행\t110123456789\t가짜하나\t30000', 0, 0);   // 원래 계좌 A
    assert.strictEqual(redN(w), 0); const d = w.STATE.pmDirDlg;
    // 디바운스 타이머와 서버 응답을 손으로 쥔다
    const timers = []; w.setTimeout = fn => { timers.push(fn); return timers.length; }; w.clearTimeout = id => { if (id) timers[id - 1] = null; };
    const held = []; w.api = (p, o) => new Promise(res => { const body = JSON.parse(o.body); held.push({ body, send: () => res(fakePreview(body)) }); });
    const fire = () => { const fs = timers.splice(0).filter(Boolean); fs.forEach(f => f()); };
    run(w, "_pmDirCellEdit(0,2,'가짜하나2')"); fire();            // 요청 R1(원래 계좌 A) 이 날아가 있다
    assert.strictEqual(held.length, 1); assert.strictEqual(held[0].body.rows[0].bankAccount, '110123456789');
    run(w, "_pmDirCellEdit(0,1,'110999999999')");                  // 직원이 계좌를 대체 계좌 B 로 고친다 — 디바운스는 아직 안 지났다
    held[0].send(); await settle(w);                               // 옛 응답(A) 도착
    assert.strictEqual(commit(w), false, '옛 응답이 와도 고친 뒤 새 검사가 끝나기 전에는 담기지 않는다'); assert.strictEqual(w.STATE.pmDirect.length, 0);
    assert.strictEqual(d.dirty, true);
    fire(); assert.strictEqual(held.length, 2); assert.strictEqual(held[1].body.rows[0].bankAccount, '110999999999');
    assert.strictEqual(commit(w), false, '새 요청이 날아가 있는 동안에도 담기지 않는다');
    held[1].send(); await settle(w);
    assert.strictEqual(commit(w), true); assert.deepStrictEqual(w.STATE.pmDirect.map(l => l.bankAccount), ['110999999999'], '화면에 보이던 계좌 그대로');
  });
  await ta('§2n-2 [리뷰 P1] 칸 역할 바꾸기 · 줄 지우기 · 범위 비우기 · 붙여넣기 · 작업 이름 바꾸기도 같다 — 옛 응답이 새 고침을 덮지 못한다 · 담을 값은 검사한 그 칸 내용과 같을 때만', async () => {
    const mut = {
      role: w => run(w, "_pmDirRoleSet(3,'fee')"), del: w => run(w, '_pmDirRowDel(1)'),
      clear: w => { w.STATE.pmDirDlg.sel = { ar: 0, ac: 1, fr: 0, fc: 1 }; run(w, '_pmDirSelClear()'); },
      name: w => run(w, '_pmDirWorkNameChanged()'),
    };
    for (const [k, fn] of Object.entries(mut)) {
      const w = world(); await openGrid(w); await pasteAt(w, GOOD, 0, 0);
      const timers = []; w.setTimeout = f => { timers.push(f); return timers.length; }; w.clearTimeout = id => { if (id) timers[id - 1] = null; };
      const held = []; w.api = (p, o) => new Promise(res => { const body = JSON.parse(o.body); held.push({ body, send: () => res(fakePreview(body)) }); });
      run(w, "_pmDirCellEdit(0,2,'가짜하나2')"); timers.splice(0).filter(Boolean).forEach(f => f());
      assert.strictEqual(held.length, 1, k); fn(w); held[0].send(); await settle(w);
      assert.strictEqual(commit(w), false, k + ': 옛 응답 뒤에도 안 담긴다'); assert.strictEqual(w.STATE.pmDirect.length, 0, k);
    }
    // 붙여넣기 — 응답을 기다리는 사이 직원이 다른 칸을 고쳐도 붙인 내용은 사라지지 않는다
    const p = world(); await openGrid(p);
    const timers = []; p.setTimeout = f => { timers.push(f); return timers.length; }; p.clearTimeout = id => { if (id) timers[id - 1] = null; };
    const held = []; p.api = (u, o) => new Promise(res => { const body = JSON.parse(o.body); held.push({ body, send: () => res(fakePreview(body)) }); });
    p.__ev = { clipboardData: { getData: () => GOOD }, preventDefault() {} }; run(p, '_pmDirPaste(__ev,0,0)');
    run(p, "_pmDirCellEdit(4,2,'끼어든 글')");
    held[0].send(); await settle(p);
    assert.strictEqual(_live(p.STATE.pmDirDlg).length, 4, '붙인 3줄 + 끼어든 1줄 — 붙인 글이 버려지지 않는다');
    assert.strictEqual(commit(p), false, '붙인 뒤 검사가 끝나기 전에는 담기지 않는다');
    // 검사한 내용과 칸 내용이 다르면 담기지 않는다(안전망 — 어떤 경로로든 res 가 칸과 어긋나면 거절)
    const q = world(); await openGrid(q); await pasteAt(q, GOOD, 0, 0); q.STATE.pmDirDlg.grid[0].cells[1] = '110999999999';
    assert.strictEqual(commit(q), false); assert.strictEqual(q.STATE.pmDirect.length, 0);
  });

  await ta('§2o [리뷰 P4] 계좌·금액이 빈 첫 수취인 줄 + 정상 둘째 줄을 붙이면 — 두 줄 모두 표에 있고 첫 줄은 빨강 · 담기 거부(첫 줄을 머리글로 버리지 않는다)', async () => {
    const w = world(); await openGrid(w);
    await pasteAt(w, '국민은행\t\t홍길동\t\n신한은행\t110123456780\t김둘\t25000', 0, 0);
    const d = w.STATE.pmDirDlg; assert.strictEqual(_live(d).length, 2); assert.strictEqual(d.headerSkipped, false);
    assert.deepStrictEqual(d.grid.slice(0, 2).map(r => r.cells.slice(0, 4)), [['국민은행', '', '홍길동', ''], ['신한은행', '110123456780', '김둘', '25000']]);
    assert.strictEqual(redN(w), 1); assert.ok(run(w, '_pmDirRed(STATE.pmDirDlg.grid[0])').length > 0);
    assert.strictEqual(commit(w), false); assert.strictEqual(w.STATE.pmDirect.length, 0); assert.match(w.__log.toasts.join('|'), /문제가 있는 줄이 1건/);
    run(w, '_pmDirRowDel(0)'); await settle(w); assert.strictEqual(commit(w), true); assert.strictEqual(w.STATE.pmDirect.length, 1);
  });

  /* ═══ §3 요청 모양 · 은행 묶음 ═══ */
  await ta('§3 요청 모양 — 차액·보상은 계좌 칸을 보내지 않는다(연결 줄 좌표만) · 밖 작업은 서버가 알아본 정식 은행 이름 · 줄마다 그 은행의 줄만', async () => {
    const w = world(); await openGrid(w); await pasteAt(w, GOOD, 0, 0); commit(w);
    w.STATE.pmDirDlg = linkedDlg(); w.__dom = dom({ pmDirProduct: '3000', pmDirFee: '0', pmDirReason: '차액' }); commit(w);
    const p = JSON.parse(run(w, "JSON.stringify(_pmDirectPayload('kbank'))"));
    assert.strictEqual(p.length, 4);
    const link = p.find(x => x.kind === 'price_diff');
    assert.deepStrictEqual(Object.keys(link).sort(), ['allowDuplicate', 'feeAmount', 'kind', 'productAmount', 'reason', 'rowIndex', 'sheetId', 'tabName']);
    const ext = p.filter(x => x.kind === 'external_work');
    assert.deepStrictEqual(ext.map(x => x.bankName), ['국민은행', '신한은행', '카카오뱅크'], '별칭 「신한」은 서버가 알아본 정식 이름으로 간다');
    assert.deepStrictEqual(Object.keys(ext[0]).sort(), ['accountHolder', 'allowDuplicate', 'bankAccount', 'bankName', 'feeAmount', 'kind', 'manualRef', 'memo', 'productAmount', 'reason', 'workName']);
    assert.strictEqual(JSON.parse(run(w, "JSON.stringify(_pmDirectPayload('hana'))")).length, 0, '하나은행 요청에는 케이뱅크 줄이 없다');
  });
  await ta('§3b 하나은행 묶음 — 줄에 bank:hana · 선지급 줄 연결은 담기지 않는다 · 케이뱅크 묶음은 연결 유지 · 창에서 하나은행으로 바꾸면 연결 해제 · 은행별 합계', async () => {
    const man = { id: 'ml_1', label: '가짜 선지급', remaining: 100 };
    const h = world(); await openGrid(h, { bank: 'hana', manual: man }); await pasteAt(h, GOOD, 0, 0); commit(h);
    assert.ok(h.STATE.pmDirect.every(l => l.bank === 'hana' && l.manualRef === null));
    assert.strictEqual(JSON.parse(run(h, "JSON.stringify(_pmDirectPayload('hana'))")).length, 3); assert.strictEqual(JSON.parse(run(h, "JSON.stringify(_pmDirectPayload('kbank'))")).length, 0);
    const k = world(); await openGrid(k, { bank: 'kbank', manual: man }); await pasteAt(k, GOOD, 0, 0); commit(k);
    assert.ok(k.STATE.pmDirect.every(l => l.bank === 'kbank' && l.manualRef === 'ml_1'));
    const s = world(); s.__dom = dom({});
    run(s, "STATE.pmDirDlg={kind:'external_work',bank:'kbank',manual:{id:'ml_1'}}; _pmDirGridInit(STATE.pmDirDlg); _pmDirBankPick('hana')"); assert.strictEqual(s.STATE.pmDirDlg.bank, 'hana'); assert.strictEqual(s.STATE.pmDirDlg.manual, null);
    const m = world(); await openGrid(m, { bank: 'hana' }); await pasteAt(m, GOOD, 0, 0); commit(m);
    await openGrid(m, { bank: 'kbank', workName: '다른 작업' }); await pasteAt(m, '국민은행\t110123456700\t가짜넷\t1000', 0, 0); commit(m);
    assert.deepStrictEqual([run(m, "_pmDirLines('hana').length"), run(m, "_pmDirLines('kbank').length"), run(m, "_pmDirectSum('hana')"), run(m, "_pmDirectSum('kbank')"), run(m, '_pmDirectSum()')], [3, 1, 79900, 1000, 80900]);
  });

  /* ═══ §4 내려받기 ═══ */
  const withLines = (extra = {}) => {
    const mk = (id, bank, o = {}) => ({ id, kind: 'external_work', bank, reason: 'r', workName: 'w', productAmount: 0, feeAmount: 5000, amount: 5000, bankName: '신한은행', bankAccount: '1101234567' + id.slice(-2), accountHolder: 'h' + id, memo: '', manualRef: null, allowDuplicate: false, ...o });
    return { pmItems: [], pmDirect: [mk('d01', 'kbank'), mk('d02', 'hana'), mk('d03', 'hana', { amount: 7000, feeAmount: 7000 }),
      { id: 'd04', kind: 'price_diff', bank: 'kbank', reason: 'r', productAmount: 3000, feeAmount: 0, amount: 3000, sheetId: 'S', tabName: 'T', rowIndex: 4, workLabel: 'L', name: 'n' }], ...extra };
  };
  await ta('§4 은행별 내려받기 — 보통 줄 없이 직접 줄만 있어도 · 그 은행의 줄만 · 성공하면 그 은행 줄만 비운다(다른 은행 줄은 그대로)', async () => {
    const w = world({ state: withLines(), api: async () => ({ ok: true, batch: { id: 'bh', itemCount: 2 }, skipped: [] }) });
    await run(w, "_pmDownload('hana')");
    const post = w.__log.api[0]; assert.strictEqual(post.p, '/api/trackb/payment/batch'); assert.strictEqual(post.body.bank, 'hana'); assert.deepStrictEqual(post.body.rows, []); assert.strictEqual(post.body.directLines.length, 2);
    assert.deepStrictEqual(post.body.directLines.map(l => l.kind), ['external_work', 'external_work']);
    assert.deepStrictEqual(w.__log.refile, ['bh']); assert.deepStrictEqual(w.STATE.pmDirect.map(l => l.id), ['d01', 'd04'], '하나은행 줄만 비워진다');
    assert.match(w.__log.confirms[0], /하나은행.*직접 추가 줄 2건\(12,000원\)/s); assert.doesNotMatch(w.__log.confirms[0], /결제금액 차액/);
    const k = world({ state: withLines(), api: async () => ({ ok: true, batch: { id: 'bk', itemCount: 2 }, skipped: [] }) });
    await run(k, "_pmDownload('kbank')");
    assert.deepStrictEqual(k.__log.api[0].body.directLines.map(l => l.kind), ['external_work', 'price_diff']); assert.deepStrictEqual(k.STATE.pmDirect.map(l => l.id), ['d02', 'd03']);
    assert.match(k.__log.confirms[0], /리뷰웹 밖 작업 1건\(5,000원\) · 결제금액 차액 1건\(3,000원\)/);
    const n = world({ state: { pmItems: [target(1)], pmDirect: [] }, api: async () => ({ ok: true, batch: { id: 'x', itemCount: 1 }, skipped: [] }) });
    await run(n, "_pmDownload('kbank')"); assert.strictEqual(n.__log.api[0].body.directLines, undefined, '직접 줄이 없으면 종전 요청 그대로');
  });
  await ta('§4b 같은 줄 409 — 여러 줄이어도 **한 번만** 묻고 · 확인한 줄만 allowDuplicate 로 다시 보낸다 · 취소하면 보내지 않고 그 줄을 붉게', async () => {
    let n = 0;
    const api = async () => (++n === 1 ? { ok: false, code: 'direct_duplicate', directIndex: 0, directIndexes: [0, 2], error: '같은 줄이 이미 있는 줄이 2건 있습니다' } : { ok: true, batch: { id: 'b2', itemCount: 3 }, skipped: [] });
    const lines = Array.from({ length: 3 }, (_, i) => ({ id: 'e0' + i, kind: 'external_work', bank: 'hana', reason: 'r', workName: 'w', productAmount: 0, feeAmount: 100 + i, amount: 100 + i, bankName: '신한은행', bankAccount: '11012345670' + i, accountHolder: 'h' + i, memo: '', manualRef: null, allowDuplicate: false }));
    const w = world({ confirms: [true, true], state: { pmItems: [], pmDirect: lines }, api });
    await run(w, "_pmDownload('hana')");
    assert.strictEqual(w.__log.confirms.filter(c => /같은 줄이 이미 있습니다/.test(c)).length, 1, '같은 줄 확인창은 한 번'); assert.ok(w.__log.confirms.some(c => /2줄/.test(c)));
    assert.strictEqual(w.__log.api.length, 2); assert.deepStrictEqual(w.__log.api[1].body.directLines.map(l => l.allowDuplicate), [true, false, true]);
    assert.deepStrictEqual(w.__log.refile, ['b2']);
    const c = world({ confirms: [true, false], state: { pmItems: [], pmDirect: lines.map(l => ({ ...l, allowDuplicate: false })) }, api: async () => ({ ok: false, code: 'direct_duplicate', directIndex: 0, directIndexes: [0, 2], error: 'x' }) });
    await run(c, "_pmDownload('hana')");
    assert.strictEqual(c.__log.api.length, 1, '취소하면 다시 보내지 않는다'); assert.strictEqual(c.STATE.pmDirect.length, 3); assert.strictEqual(c.STATE.pmDirectErr, 'e00'); assert.deepStrictEqual(c.__log.refile, []);
  });
  await ta('§4c 서버가 거절하면(은행 이름·연결 줄 …) 파일을 받지 않고 목록을 그대로 두고 그 줄을 표시한다', async () => {
    const w = world({ state: withLines(), api: async () => ({ ok: false, code: 'direct_bank_unknown', directIndex: 1, error: '은행 이름을 알 수 없습니다' }) });
    await run(w, "_pmDownload('hana')");
    assert.deepStrictEqual(w.__log.refile, []); assert.strictEqual(w.STATE.pmDirect.length, 4); assert.strictEqual(w.STATE.pmDirectErr, 'd03'); assert.match(w.__log.toasts[0], /은행 이름을 알 수 없습니다/);
  });

  /* ═══ §5 확인창 ═══ */
  await ta('§5 확인창 — 그 은행의 직접 줄 건수·합계를 따로 · 없으면 종전 문구 그대로', () => {
    const w = world({ state: withLines() }); const picked = [target(1)];
    const a = run(w, '_pmDownloadConfirmText("케이뱅크", ' + JSON.stringify(picked) + ', "kbank")');
    assert.match(a, /^케이뱅크로 1건\(1,000원\)을 내려받습니다\./); assert.match(a, /직접 추가 줄 2건\(8,000원\): 리뷰웹 밖 작업 1건\(5,000원\) · 결제금액 차액 1건\(3,000원\)/); assert.match(a, /리뷰웹 줄 뒤에 붙어/);
    const h = run(w, '_pmDownloadConfirmText("하나은행", ' + JSON.stringify(picked) + ', "hana")');
    assert.match(h, /직접 추가 줄 2건\(12,000원\): 리뷰웹 밖 작업 2건\(12,000원\)/); assert.doesNotMatch(h, /차액/);
    assert.doesNotMatch(run(w, '_pmDownloadConfirmText("케이뱅크", ' + JSON.stringify(picked) + ')'), /직접 추가 줄/);
  });

  /* ═══ §6 실패한 줄 다시 담기 ═══ */
  const failedRes = { ok: true,
    normal: [{ sheetId: 'S1', tabName: 'T1', tabLabel: 'T1', rowIndex: 1, reviewerName: '가짜1', amount: 1000 }, { sheetId: 'S1', tabName: 'T1', tabLabel: 'T1', rowIndex: 2, reviewerName: '가짜2', amount: 2000 },
      { sheetId: 'S1', tabName: 'T1', tabLabel: 'T1', rowIndex: 3, reviewerName: '가짜3', amount: 3000 }, { sheetId: 'S9', tabName: 'T9', tabLabel: 'T9', rowIndex: 9, reviewerName: '가짜9', amount: 9000 }],
    direct: [{ kind: 'external_work', reason: 'r', productAmount: 0, feeAmount: 5000, amount: 5000, workName: 'w', manualRef: null, bankName: '신한은행', bankAccount: '110123456789', accountHolder: 'h', memo: '' }] };
  await ta('§6 실패한 줄 다시 담기 — 담을 수 있는 줄은 체크 · 같은 계좌는 안 담고 · 고칠 줄/목록에 없는 줄은 따로 · 직접 실패 줄은 그 회차의 은행으로 한 번만', async () => {
    const items = [target(1), target(2, { warnings: ['failed_account'] }), target(3, { payable: false, issues: ['dual_bundle_incomplete'] })];
    const w = world({ state: { pmItems: items, pmExcluded: { 'S1||T1||1': true, 'S1||T1||2': true }, pmBatches: [{ id: 'b9', seq: 131, bank: 'hana', failedCount: 5 }], pmFilter: { manager: '만두', workKeys: ['x'] }, pmWorkQ: '검색' }, api: async () => failedRes });
    await run(w, '_pmRetryFailed(0)');
    assert.strictEqual(w.STATE.pmExcluded['S1||T1||1'], undefined); assert.strictEqual(w.STATE.pmExcluded['S1||T1||2'], true);
    const n = w.STATE.pmRetryNote;
    assert.deepStrictEqual([n.total, n.put, n.fix.length, n.same.length, n.gone.length, n.direct], [4, 1, 1, 1, 1, 1]);
    assert.strictEqual(w.STATE.pmDirect.length, 1); assert.strictEqual(w.STATE.pmDirect[0].bank, 'hana', '하나은행 회차에서 실패한 밖 작업 줄은 하나은행으로 다시 올라온다');
    await run(w, '_pmRetryFailed(0)'); assert.strictEqual(w.STATE.pmDirect.length, 1);
    assert.ok(w.__log.api.every(a => a.body === null && /failed-items$/.test(a.p)));
    assert.match(run(w, '_pmRetryNoteHtml()'), /실패한 직접 추가 줄 1건은 목록에 올라 있습니다/);
    const k = world({ state: { pmItems: items, pmBatches: [{ id: 'b9', seq: 1, bank: 'kbank', failedCount: 1 }] }, api: async () => ({ ok: true, normal: [], direct: [{ ...failedRes.direct[0], manualRef: 'ml_1' }] }) });
    await run(k, '_pmRetryFailed(0)'); assert.strictEqual(k.STATE.pmDirect[0].bank, 'kbank'); assert.strictEqual(k.STATE.pmDirect[0].manualRef, 'ml_1');
  });
  const effective = (w) => JSON.parse(JSON.stringify(run(w, "_pmVisibleItems().filter(it => _pmOn(it)).map(_pmKey)")));
  const retryWorld = (state, res) => world({ state: { pmExcluded: {}, pmBatches: [{ id: 'b9', seq: 1, bank: 'kbank', failedCount: 1 }], ...state }, api: async () => res });
  const A = (row, o = {}) => target(row, { sheetId: 'SA', tabName: 'TA', tabLabel: 'TA', manager: '만두', ...o }), B = (row, o = {}) => target(row, { sheetId: 'SB', tabName: 'TB', tabLabel: 'TB', manager: '만두', ...o }), C = (row, o = {}) => target(row, { sheetId: 'SC', tabName: 'TC', tabLabel: 'TC', manager: '망고', ...o });
  const fnorm = (r) => ({ ok: true, normal: r.map(([sid, tab, row]) => ({ sheetId: sid, tabName: tab, tabLabel: tab, rowIndex: row, reviewerName: '가짜' + row, amount: 1000 * row })), direct: [] });
  await ta('§6c ★ [리뷰 P1] 실패한 줄 다시 담기는 선택 경계를 넓히지 않는다 — A 작업만 선택했으면 B 작업의 줄은 체크도 선택도 안 된다 · 다시 담은 줄만 체크 · 그 작업의 다른 줄은 체크 안 함', async () => {
    const items = [A(1), A(2), B(5), B(6)];
    const w = retryWorld({ pmItems: items, pmExcluded: { 'SA||TA||1': true }, pmFilter: { manager: '', workKeys: ['SA||TA'] } }, fnorm([['SA', 'TA', 1]]));
    assert.deepStrictEqual(effective(w), ['SA||TA||2'], '전: A 작업의 2번 줄만 체크돼 있다(B 는 선택 밖)');
    await run(w, '_pmRetryFailed(0)');
    assert.deepStrictEqual(Array.from(w.STATE.pmFilter.workKeys), ['SA||TA'], 'A 만 선택 그대로'); assert.strictEqual(w.STATE.pmFilter.manager, '');
    assert.deepStrictEqual(effective(w), ['SA||TA||1'], '다시 담은 줄만 체크 — 같은 작업의 다른 줄(2번)·B 작업 줄은 아니다');
    assert.ok(!effective(w).some(k => k.startsWith('SB')));
    const n = w.STATE.pmRetryNote; assert.strictEqual(n.put, 1);
  });
  await ta('§6d [리뷰 P1] 선택이 「전체」(null)여도 · 다시 담을 줄이 선택 밖이어도 — 필터를 그 작업들로만 바꾼다(전체로 풀지 않는다) · 담당자 칩이 안 맞으면 칩만 푼다 · 다른 작업은 선택 안 됨', async () => {
    const items = [A(1), A(2), B(5), C(7)];
    // 전체(null)
    const a = retryWorld({ pmItems: items, pmExcluded: {}, pmFilter: { manager: '', workKeys: null } }, fnorm([['SA', 'TA', 1]]));
    assert.strictEqual(effective(a).length, 4); await run(a, '_pmRetryFailed(0)');
    assert.deepStrictEqual(Array.from(a.STATE.pmFilter.workKeys), ['SA||TA']); assert.deepStrictEqual(effective(a), ['SA||TA||1']);
    // 선택 밖(B 만 선택했는데 A 줄을 다시 담는다)
    const b = retryWorld({ pmItems: items, pmExcluded: { 'SA||TA||1': true }, pmFilter: { manager: '', workKeys: ['SB||TB'] } }, fnorm([['SA', 'TA', 1]]));
    await run(b, '_pmRetryFailed(0)'); assert.deepStrictEqual(Array.from(b.STATE.pmFilter.workKeys), ['SA||TA'], '정확히 그 작업들'); assert.deepStrictEqual(effective(b), ['SA||TA||1']);
    // 담당자 칩이 안 맞는다(망고 칩인데 만두 작업 줄)
    const c = retryWorld({ pmItems: items, pmExcluded: { 'SA||TA||1': true }, pmFilter: { manager: '망고', workKeys: ['SC||TC'] } }, fnorm([['SA', 'TA', 1]]));
    await run(c, '_pmRetryFailed(0)'); assert.strictEqual(c.STATE.pmFilter.manager, ''); assert.deepStrictEqual(Array.from(c.STATE.pmFilter.workKeys), ['SA||TA']); assert.deepStrictEqual(effective(c), ['SA||TA||1']);
    // 선택 안에 여러 작업 — 경계는 그대로 두고 다시 담은 줄만 체크, 같은 경계 안 다른 작업(C 아닌 B)의 줄은 체크 안 함
    const d = retryWorld({ pmItems: [A(1), A(2), B(5), B(6)], pmExcluded: { 'SA||TA||1': true }, pmFilter: { manager: '', workKeys: ['SA||TA', 'SB||TB'] } }, fnorm([['SA', 'TA', 1]]));
    await run(d, '_pmRetryFailed(0)'); assert.deepStrictEqual(Array.from(d.STATE.pmFilter.workKeys), ['SA||TA', 'SB||TB'], '경계 유지'); assert.deepStrictEqual(effective(d), ['SA||TA||1']);
  });
  await ta('§6e [리뷰 P1] 직접 줄만 있는 회차 — 보통 줄을 하나도 새로 선택·체크하지 않는다(필터·체크 그대로)', async () => {
    const items = [A(1), A(2), B(5)];
    const res = { ok: true, normal: [], direct: [{ kind: 'external_work', reason: 'r', productAmount: 0, feeAmount: 5000, amount: 5000, workName: 'w', manualRef: null, bankName: '신한은행', bankAccount: '110123456789', accountHolder: 'h', memo: '' }] };
    const w = retryWorld({ pmItems: items, pmExcluded: { 'SA||TA||2': true }, pmFilter: { manager: '만두', workKeys: ['SA||TA'] } }, res);
    const before = effective(w); await run(w, '_pmRetryFailed(0)');
    assert.deepStrictEqual(effective(w), before, '체크된 줄이 달라지지 않는다'); assert.deepStrictEqual(Array.from(w.STATE.pmFilter.workKeys), ['SA||TA']); assert.strictEqual(w.STATE.pmFilter.manager, '만두');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(w.STATE.pmExcluded)), { 'SA||TA||2': true }); assert.strictEqual(w.STATE.pmDirect.length, 1);
    const n = retryWorld({ pmItems: items, pmExcluded: {}, pmFilter: { manager: '', workKeys: null } }, res); const nb = effective(n); await run(n, '_pmRetryFailed(0)');
    assert.deepStrictEqual(effective(n), nb); assert.strictEqual(n.STATE.pmFilter.workKeys, null, '전체였으면 전체 그대로 — 새로 선택하지 않는다');
  });
  await ta('§6b 불러오지 못하면 아무것도 바꾸지 않고 안내한다', async () => {
    const w = world({ state: { pmItems: [target(1)], pmExcluded: { 'S1||T1||1': true }, pmBatches: [{ id: 'b9', seq: 1, failedCount: 1 }] }, api: async () => ({ ok: false }) });
    await run(w, '_pmRetryFailed(0)');
    assert.strictEqual(w.STATE.pmExcluded['S1||T1||1'], true); assert.ok(!w.STATE.pmRetryNote); assert.match(w.__log.toasts[0], /불러오지 못했습니다/);
  });

  /* ═══ §7 동시진행 보류 ═══ */
  await ta('§7 동시진행 보류 — [보완하러 가기]는 기존 보완 창구로(작업보드 › 외부모집 수동제출) · 이름표가 다르면 열지 않는다', async () => {
    const it = target(4, { payable: false, issues: ['dual_bundle_incomplete'], tabGid: '123' });
    const w = world({ state: { pmItems: [it], pmFix: { works: [], accts: [] } } });
    assert.strictEqual(run(w, '_pmFixLabel(' + JSON.stringify(it) + ')'), '보완하러 가기'); assert.strictEqual(run(w, '_pmFixLabel({issues:["no_bank"]})'), '보완');
    run(w, '_pmRowFix(0)');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(w.STATE.pendingTab)), { sheetId: 'S1', tabName: 'T1', tabGid: '123', spreadsheetTitle: '' });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(w.STATE.pendingCndFix)), { sheetId: 'S1', tabName: 'T1', kind: 'dual' }); assert.deepStrictEqual(w.__log.views, ['workdesk']);
    w.STATE.cur = { sheetId: 'S1', tabName: 'T1' }; run(w, '_runPendingCndFix()');
    assert.deepStrictEqual(w.__log.forms, ['open']); assert.strictEqual(w.STATE.pendingCndFix, null);
    const d = world({ canOpen: false, state: { cur: { sheetId: 'S1', tabName: 'T1' }, pendingCndFix: { sheetId: 'S1', tabName: 'T1', kind: 'dual' } } });
    run(d, '_runPendingCndFix()'); assert.deepStrictEqual(d.__log.forms, []); assert.match(d.__log.toasts[0], /외부모집 수동제출/);
    const o = world({ state: { cur: { sheetId: 'S2', tabName: 'T2' }, pendingCndFix: { sheetId: 'S1', tabName: 'T1', kind: 'dual' } } });
    run(o, '_runPendingCndFix()'); assert.deepStrictEqual(o.__log.forms, [], '다른 작업이 열렸으면 열지 않는다');
  });

  /* ═══ §8 목록 ═══ */
  await ta('§8 목록 — 같은 붙여넣기는 한 묶음(수백 줄을 늘어놓지 않는다) · 접고 펼침 · 전체 빼기 · 하나은행 표시 · 연결 종류는 줄마다', () => {
    const many = Array.from({ length: 450 }, (_, i) => ({ id: 'g' + i, kind: 'external_work', bank: 'hana', reason: '체험단', workName: '큰 묶음', productAmount: 0, feeAmount: 1000, amount: 1000, bankName: '신한은행', bankAccount: '11012345' + String(1000 + i), accountHolder: '가짜' + i, memo: '', manualRef: null, allowDuplicate: false }));
    const link = { id: 'l1', kind: 'price_diff', bank: 'kbank', reason: 'r', productAmount: 3000, feeAmount: 0, amount: 3000, sheetId: 'S', tabName: 'T', rowIndex: 4, workLabel: 'L', name: '가짜하나', bankName: '국민은행', accountTail: '1002' };
    const w = world({ state: { pmDirect: [...many, link] } });
    let h = run(w, '_pmDirectListHtml()');
    assert.strictEqual((h.match(/class="pmdirrow/g) || []).length, 2, '묶음 1줄 + 연결 종류 1줄'); assert.match(h, /리뷰웹 밖 작업 · 하나은행/); assert.match(h, /450줄/); assert.match(h, /직접 추가 줄 451건 · 453,000원/);
    assert.match(h, /케이뱅크 1줄 · 3,000원 \/ 하나은행 450줄 · 450,000원/); assert.match(h, /결제금액 차액 · 케이뱅크/);
    const key = run(w, '_pmDirGroups()[0].key'); run(w, `_pmDirToggle(${JSON.stringify(key)})`);
    h = run(w, '_pmDirectListHtml()'); assert.strictEqual((h.match(/class="pmdirrow/g) || []).length, 2 + 200, '펼쳐도 200줄까지만'); assert.match(h, /외 250줄은 접어 두었습니다/);
    run(w, `_pmDirectRemoveGroup(${JSON.stringify(key)})`); assert.deepStrictEqual(w.STATE.pmDirect.map(l => l.id), ['l1']);
    run(w, '_pmDirectRemove(0)'); assert.strictEqual(w.STATE.pmDirect.length, 0); assert.strictEqual(run(w, '_pmDirectListHtml()'), '');
  });
  await ta('§8b 표 그리기 — 빈 표는 머리글(역할 선택 6가지) · 빈 줄 5개 · 안내 문구 · 줄이 많아도 문제 줄이 그려진다 · 「문제 줄만」은 표 속성으로', () => {
    const box = { innerHTML: '' };
    const w = world({ dom: { pmDirGridBox: box } });
    run(w, "STATE.pmDirDlg={kind:'external_work',bank:'kbank',manual:null}; _pmDirGridInit(STATE.pmDirDlg); _pmDirGridRender()");
    assert.match(box.innerHTML, /구글 시트에서 칸을 끌어 복사한 뒤 여기 첫 칸을 누르고 붙여 넣으세요 \(Ctrl\/⌘\+V\)/);
    assert.strictEqual((box.innerHTML.match(/<tr class="pmg-row"/g) || []).length, 5); assert.strictEqual((box.innerHTML.match(/<th class="pmg-h"/g) || []).length, 5);
    for (const t of ['은행', '계좌', '예금주', '금액(상품값)', '리뷰비', '무시']) assert.ok(box.innerHTML.includes('>' + t + '</option>'), t);
    assert.ok(!/<textarea/.test(box.innerHTML), '입력칸은 표다 — 글상자가 아니다');
    run(w, "STATE.pmDirDlg.grid=Array.from({length:700},(_,i)=>({cells:['국민은행','11012345'+String(1000+i),'가'+i,'1000',''],dupOk:false,res:{problems:i===650?['bank_unknown']:[],amount:1000}})); _pmDirGridRender()");
    assert.strictEqual((box.innerHTML.match(/<tr class="pmg-row"/g) || []).length, 700); assert.ok(/data-r="650"/.test(box.innerHTML));
    assert.match(box.innerHTML, /data-view="all"/); run(w, "_pmDirView('problems')"); assert.match(box.innerHTML, /data-view="problems"/);
    assert.match(box.innerHTML, /다른 칸을 눌러 붙여 넣으면 그 칸부터 채워집니다/);
  });

  /* ═══ §9 소스 ═══ */
  await ta('§9 소스 — 서버 사유 라벨 · 금지 UI 없음 · 하나은행에도 직접 줄 길 · 내려받기는 그 은행 줄만 · 계좌 값을 만들지 않는다', () => {
    assert.match(html, /dual_bundle_incomplete:'동시진행 보완 필요 — 네이버·쿠팡이 묶이지 않은 주문'/);
    assert.ok(!/↗/.test(BLOCK), '↗ 아이콘 금지'); assert.ok(!/avatar|initial/i.test(BLOCK), '이니셜 아바타 금지');
    const sendBody = grab('async function _pmDownload(bank){', 'async function _pmRefile(id){');
    assert.ok(/_pmDirectPayload\(bank\)/.test(sendBody) && /_pmDirLines\(bank\)/.test(sendBody), '그 은행에 담은 줄만');
    assert.ok(!/bankAccount|bankName/.test(sendBody), '내려받기 함수는 계좌 값을 만들지 않는다 — 서버가 연결 줄에서 가져온다');
    assert.ok(/onclick="_pmDirectOpen\('\$\{bank\}'\)"/.test(html), '케이뱅크·하나은행 모두 [+ 직접 추가 줄]');
    assert.ok(!/한 번에 50줄|50줄까지/.test(BLOCK), '50줄 제한 문구 없음');
    assert.ok(/paste-preview/.test(BLOCK) && !/resolveBank|PM_DIRECT_BANK_RESOLVE/.test(BLOCK), '은행 이름 판정은 서버(사본 표 없음)');
    assert.ok(!/id="pmDirPaste"|<textarea[^>]*pmDirPaste/.test(html), '붙여넣기 입력은 글상자가 아니라 표');
    assert.ok(/id="pmDirGridBox"/.test(html) && /_pmDirGridRender\(\)/.test(grab('function _pmDirectOpen', '/** 리뷰웹 밖 작업')), '창에 표가 들어간다');
  });

  console.log(`\n${fail ? '✗' : '✓'} 통과 ${pass} / 실패 ${fail}\n`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
