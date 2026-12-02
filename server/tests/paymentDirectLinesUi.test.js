'use strict';
/**
 * 회귀가드 — 입금관리 「직접 추가 줄」 화면 (결정 453) · 실제 workdesk.html 함수를 vm 에서 실행한다(정규식 문자열 검사가 아니라 동작).
 *   ★ 미리보기 서버(/direct/paste-preview)는 **진짜 파서(utils/directPasteParse)** 로 흉내 낸다 — 화면 ↔ 파서 계약이 어긋나면 여기서 깨진다.
 *
 * 고정하는 것:
 *   §1 연결 종류(차액·반품·보상) 담기 — 금액 0/상한 초과/사유 없음/작업·리뷰어 미선택은 목록에 못 올린다 · 같은 줄은 확인
 *   §2 붙여넣기 담기 — 빨간 줄이 하나라도 있으면 **아무것도 안 담긴다** · 고치면 담긴다 · 빼면 담긴다 · 같은 줄은 「그래도 담기」를 눌러야 · 이미 담은 같은 줄 표시 · 칸 역할을 바꾸면 다시 읽는다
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

/** /direct/paste-preview 를 진짜 파서로 흉내 낸다(서버 서비스가 하는 일 중 DB 를 뺀 것 — 이미 있는 같은 줄은 existing 으로 준다) */
function fakePreview(body, existing = new Set()) {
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
  vm.runInContext(BLOCK, ctx); vm.runInContext(CONFIRM, ctx); vm.runInContext(DOWNLOAD, ctx); vm.runInContext(ROWFIX, ctx); vm.runInContext(PENDING, ctx);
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
/** 붙여넣기 창을 열고(은행 선택) 글을 넣어 미리보기까지 — 화면 함수 그대로 */
async function openPaste(w, { text, bank = 'kbank', workName = '가짜 블로그 체험단', reason = '블로그 체험단 리뷰비', manual = null } = {}) {
  w.__dom = dom({ pmDirWorkName: workName, pmDirReason: reason, pmDirPaste: text });
  run(w, `STATE.pmDirDlg={ kind:'external_work', bank:${JSON.stringify(bank)}, work:null,row:null,works:null,rows:null,text:${JSON.stringify(text)},rolesOverride:null,cols:[],notes:[],ambiguous:false,delimiter:'',headerSkipped:false,lines:[],gen:0,busy:false,dirty:false,err:'',view:'all',manual:${JSON.stringify(manual)} }`);
  await run(w, "_pmDirPreview('text')");
  return w.STATE.pmDirDlg;
}
const commit = (w) => run(w, '_pmDirectCommit()');
const red = (w) => w.STATE.pmDirDlg.lines.filter(r => run(w, `_pmDirRowRed(${JSON.stringify(r)})`).length).length;

(async () => {
  console.log('\n▶ 직접 추가 줄 화면 회귀가드 (결정 453)\n');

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
  await ta('§1b 같은 줄 — 목록·이미 담긴 직접 줄과 같으면 확인(취소하면 안 올라간다 · 확인하면 allowDuplicate)', () => {
    const row = { id: 'i1', rowIndex: 4, reviewerName: '가짜하나', bankName: '국민은행', accountTail: '1002', directLines: [{ kind: 'price_diff', amount: 3000, status: 'paid' }] };
    const w = world({ confirms: [false, true], dom: dom({ pmDirProduct: '3000', pmDirFee: '0', pmDirReason: '사유' }), state: { pmDirDlg: linkedDlg({ row }) } });
    assert.strictEqual(commit(w), false); assert.match(w.__log.confirms[0], /같은 줄이 이미 있습니다/); assert.strictEqual(w.STATE.pmDirect.length, 0);
    assert.strictEqual(commit(w), true); assert.strictEqual(w.STATE.pmDirect[0].allowDuplicate, true);
    const w2 = world({ dom: dom({ pmDirProduct: '3001', pmDirFee: '0', pmDirReason: '사유' }), state: { pmDirDlg: linkedDlg({ row }) } });
    assert.strictEqual(commit(w2), true); assert.strictEqual(w2.__log.confirms.length, 0);
  });

  /* ═══ §2 붙여넣기 담기 ═══ */
  await ta('§2 전부 초록이면 담긴다 — 줄마다 정식 은행 이름 · 사유·작업 이름은 전체에 같이 · 한 묶음', async () => {
    const w = world(); const d = await openPaste(w, { text: GOOD });
    assert.strictEqual(d.lines.length, 3); assert.strictEqual(red(w), 0); assert.strictEqual(d.busy, false); assert.strictEqual(d.dirty, false);
    assert.strictEqual(commit(w), true);
    assert.deepStrictEqual(w.STATE.pmDirect.map(l => [l.kind, l.bank, l.workName, l.reason, l.bankName, l.bankAccount, l.accountHolder, l.productAmount, l.feeAmount, l.amount, l.manualRef]),
      [['external_work', 'kbank', '가짜 블로그 체험단', '블로그 체험단 리뷰비', '국민은행', '110123456789', '가짜하나', 30000, 0, 30000, null],
        ['external_work', 'kbank', '가짜 블로그 체험단', '블로그 체험단 리뷰비', '신한은행', '110123456780', '가짜둘', 25000, 0, 25000, null],
        ['external_work', 'kbank', '가짜 블로그 체험단', '블로그 체험단 리뷰비', '카카오뱅크', '3333123456789', '가짜셋', 24900, 0, 24900, null]]);
    assert.strictEqual(w.STATE.pmDirDlg, null); assert.ok(w.STATE.pmDirect.every(l => l.allowDuplicate === false));
  });
  await ta('§2b ★ 빨간 줄이 하나라도 있으면 아무것도 담지 않는다 — 고치기 전에는 · 문제 줄 수를 말한다', async () => {
    const w = world(); const d = await openPaste(w, { text: BAD1 });
    assert.strictEqual(d.lines.length, 3); assert.strictEqual(red(w), 1); assert.deepStrictEqual(d.lines[1].problems, ['bank_unknown']);
    assert.strictEqual(commit(w), false); assert.strictEqual(w.STATE.pmDirect.length, 0); assert.match(w.__log.toasts.join('|'), /문제가 있는 줄이 1건/); assert.ok(w.STATE.pmDirDlg, '창은 그대로');
    assert.match(run(w, `_pmDirProbText(${JSON.stringify(d.lines[1])})`), /은행 이름을 알 수 없습니다/);
  });
  await ta('§2c 인라인으로 고치면(은행 이름 정정) 다시 검사해 초록이 되고 담긴다 · 입력값은 그대로 · 고친 줄 이외는 안 바뀐다', async () => {
    const w = world(); const d = await openPaste(w, { text: BAD1 });
    run(w, "_pmDirEdit(1,'bankIn','신한은행')");
    assert.strictEqual(d.dirty, true, '고치는 중 — 확인 전에는 담기지 않는다'); assert.strictEqual(commit(w), false);
    await run(w, "_pmDirPreview('rows')");
    assert.strictEqual(red(w), 0); assert.strictEqual(d.lines[1].bankIn, '신한은행'); assert.strictEqual(d.lines[1].bankName, '신한은행'); assert.strictEqual(d.lines[0].holderIn, '가짜하나');
    assert.strictEqual(commit(w), true); assert.strictEqual(w.STATE.pmDirect.length, 3);
    assert.deepStrictEqual(w.STATE.pmDirect.map(l => l.bankName), ['국민은행', '신한은행', '카카오뱅크']);
  });
  await ta('§2d 문제 줄을 빼면 나머지가 담긴다 · 다 빼면 담을 줄이 없다', async () => {
    const w = world(); const d = await openPaste(w, { text: BAD1 });
    run(w, '_pmDirLineRemove(1)'); await run(w, "_pmDirPreview('rows')");
    assert.strictEqual(d.lines.length, 2); assert.strictEqual(red(w), 0);
    assert.strictEqual(commit(w), true); assert.deepStrictEqual(w.STATE.pmDirect.map(l => l.accountHolder), ['가짜하나', '가짜셋']);
    const e = world(); const d2 = await openPaste(e, { text: BAD1 });
    d2.lines.splice(0, 3); assert.strictEqual(commit(e), false); assert.match(e.__log.toasts.join('|'), /붙여 넣은 줄이 없습니다/);
  });
  await ta('§2e 금액·계좌·예금주 문제도 같다 — 0원 · 소수 · 음수 · 상한 초과 · 짧은 계좌 · 예금주 없음 모두 빨강(담기 거부)', async () => {
    const txt = ['국민은행\t110123456781\t가짜일\t0', '국민은행\t110123456782\t가짜이\t1000.5', '국민은행\t110123456783\t가짜삼\t-1', '국민은행\t110123456784\t가짜사\t1000001', '국민은행\t12345\t가짜오\t1000', '국민은행\t110123456786\t\t1000', '국민은행\t110123456787\t가짜칠\t1000'].join('\n');
    const w = world(); const d = await openPaste(w, { text: txt });
    assert.strictEqual(red(w), 6); assert.deepStrictEqual(d.lines.map(r => r.problems[0] || ''), ['amount_zero', 'amount_bad', 'amount_bad', 'amount_too_big', 'account_bad', 'holder_missing', '']);
    assert.strictEqual(commit(w), false); assert.strictEqual(w.STATE.pmDirect.length, 0);
  });
  await ta('§2f 붙여 넣은 글 안의 같은 줄 — 「그래도 담기」를 눌러야 풀리고 그 줄만 allowDuplicate · 눌러도 다른 문제는 계속 막는다', async () => {
    const txt = '국민은행\t110123456789\t가짜\t30000\nKB국민\t110-123-456789\t가짜\t30,000\n신한은행\t110123456780\t가짜둘\t1000';
    const w = world(); const d = await openPaste(w, { text: txt });
    assert.deepStrictEqual(d.lines.map(r => r.problems), [[], ['dup_in_paste'], []]); assert.strictEqual(red(w), 1); assert.strictEqual(commit(w), false);
    run(w, '_pmDirDupOk(1)'); assert.strictEqual(red(w), 0); assert.strictEqual(commit(w), true);
    assert.deepStrictEqual(w.STATE.pmDirect.map(l => l.allowDuplicate), [false, true, false]);
    const e = world(); await openPaste(e, { text: txt + '\n국민은행\t110123456781\t가짜\t0' });
    run(e, '_pmDirDupOk(1)'); assert.strictEqual(red(e), 1, '0원 줄은 계속 빨강'); assert.strictEqual(commit(e), false);
  });
  await ta('§2g 이미 있는 같은 줄(서버 확인 · 대기/입금 완료)과 이미 목록에 담은 같은 줄 — 둘 다 빨강 · 작업 이름이 다르면 같은 줄이 아니다', async () => {
    const existing = new Set(['가짜 블로그 체험단|110123456789|30000']);
    const w = world({ existing }); const d = await openPaste(w, { text: GOOD });
    assert.deepStrictEqual(d.lines[0].problems, ['dup_existing']); assert.strictEqual(d.lines[0].dupExistingStatus, 'pending'); assert.match(run(w, `_pmDirProbText(${JSON.stringify(d.lines[0])})`), /이미 다른 대량이체에 있습니다 \(대기 중\)/);
    assert.strictEqual(commit(w), false);
    const o = world({ existing }); await openPaste(o, { text: GOOD, workName: '다른 작업' }); assert.strictEqual(red(o), 0);
    const s = world(); await openPaste(s, { text: GOOD }); assert.strictEqual(commit(s), true);
    const d3 = await openPaste(s, { text: GOOD }); assert.deepStrictEqual(d3.lines.map(r => r.problems), [['dup_staged'], ['dup_staged'], ['dup_staged']]); assert.strictEqual(commit(s), false);
    assert.strictEqual(s.STATE.pmDirect.length, 3, '두 번째는 담기지 않았다');
  });
  await ta('§2h 칸 역할 바꾸기 — 직원이 고른 역할을 그대로 서버에 보내고(roles) · 금액 칸을 리뷰비로 바꾸면 리뷰비로 담긴다', async () => {
    const txt = '국민은행\t110123456789\t가짜하나\t30000\t3000\n신한은행\t110123456780\t가짜둘\t25000\t3000';
    const w = world(); const d = await openPaste(w, { text: txt });
    assert.deepStrictEqual(d.cols.map(c => c.role), ['bank', 'account', 'holder', 'product', 'fee']); assert.strictEqual(d.ambiguous, true);
    run(w, "_pmDirRoleSet(3,'skip')"); await new Promise(r => setImmediate(r));
    const sent = w.__log.api.filter(a => /paste-preview/.test(a.p)).map(a => a.body);
    assert.deepStrictEqual(sent[sent.length - 1].roles, ['bank', 'account', 'holder', 'skip', 'fee']);
    assert.deepStrictEqual(w.STATE.pmDirDlg.lines.map(r => [r.productAmount, r.feeAmount]), [[0, 3000], [0, 3000]]);
    assert.strictEqual(commit(w), true); assert.deepStrictEqual(w.STATE.pmDirect.map(l => [l.productAmount, l.feeAmount, l.amount]), [[0, 3000, 3000], [0, 3000, 3000]]);
  });
  await ta('§2i 2,001줄은 거부 문구를 보여 주고 담기지 않는다 · 확인 중(busy/dirty)에도 안 담긴다', async () => {
    const big = Array.from({ length: 2001 }, (_, i) => `국민은행\t${2000000000000 + i}\t가짜${i}\t1000`).join('\n');
    const w = world(); const d = await openPaste(w, { text: big });
    assert.strictEqual(d.lines.length, 0); assert.match(d.err, /2,000줄/); assert.strictEqual(commit(w), false); assert.strictEqual(w.STATE.pmDirect.length, 0);
    const w3 = world(); const d3 = await openPaste(w3, { text: GOOD }); d3.busy = true; assert.strictEqual(commit(w3), false); assert.match(w3.__log.toasts.join('|'), /확인하는 중/);
    d3.busy = false; d3.dirty = true; assert.strictEqual(commit(w3), false);
    // 서버가 못 줄 때
    const g = world(); g.__dom = dom({ pmDirWorkName: 'w', pmDirReason: 'r', pmDirPaste: GOOD }); g.api = async () => null;
    run(g, "STATE.pmDirDlg={kind:'external_work',bank:'kbank',text:'x',rolesOverride:null,cols:[],notes:[],lines:[],gen:0,busy:false,dirty:false,err:'',view:'all'}");
    await run(g, "_pmDirPreview('text')"); assert.match(g.STATE.pmDirDlg.err, /불러오지 못했습니다/); assert.strictEqual(commit(g), false);
  });
  await ta('§2j 작업 이름·사유가 비면 안 담긴다', async () => {
    for (const [o, re] of [[{ workName: '' }, /작업 이름/], [{ reason: ' ' }, /사유/]]) {
      const w = world(); await openPaste(w, { text: GOOD, ...o });
      assert.strictEqual(commit(w), false); assert.match(w.__log.toasts.join('|'), re); assert.strictEqual(w.STATE.pmDirect.length, 0);
    }
  });

  /* ═══ §3 요청 모양 · 은행 묶음 ═══ */
  await ta('§3 요청 모양 — 차액·보상은 계좌 칸을 보내지 않는다(연결 줄 좌표만) · 밖 작업은 서버가 알아본 정식 은행 이름 · 줄마다 그 은행의 줄만', async () => {
    const w = world(); await openPaste(w, { text: GOOD }); commit(w);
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
    const h = world(); await openPaste(h, { text: GOOD, bank: 'hana', manual: man }); commit(h);
    assert.ok(h.STATE.pmDirect.every(l => l.bank === 'hana' && l.manualRef === null));
    assert.strictEqual(JSON.parse(run(h, "JSON.stringify(_pmDirectPayload('hana'))")).length, 3); assert.strictEqual(JSON.parse(run(h, "JSON.stringify(_pmDirectPayload('kbank'))")).length, 0);
    const k = world(); await openPaste(k, { text: GOOD, bank: 'kbank', manual: man }); commit(k);
    assert.ok(k.STATE.pmDirect.every(l => l.bank === 'kbank' && l.manualRef === 'ml_1'));
    const s = world(); s.__dom = dom({});
    run(s, "STATE.pmDirDlg={kind:'external_work',bank:'kbank',manual:{id:'ml_1'},lines:[]}; _pmDirBankPick('hana')"); assert.strictEqual(s.STATE.pmDirDlg.bank, 'hana'); assert.strictEqual(s.STATE.pmDirDlg.manual, null);
    const m = world(); await openPaste(m, { text: GOOD, bank: 'hana' }); commit(m); await openPaste(m, { text: '국민은행\t110123456700\t가짜넷\t1000', bank: 'kbank', workName: '다른 작업' }); commit(m);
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
  await ta('§8b 미리보기 — 문제 줄은 반드시 그려진다(많은 줄이어도 접히지 않는다) · 문제 줄만 보기', () => {
    const lines = Array.from({ length: 700 }, (_, i) => ({ n: i + 1, cells: [], bankIn: '국민은행', accountIn: '11012345' + String(1000 + i), holderIn: '가' + i, productIn: '1000', feeIn: '', problems: i === 650 ? ['bank_unknown'] : [], bankName: '국민은행', bankCode: '004', bankAccount: '', amount: 1000 }));
    const els = { pmDirPrev: { innerHTML: '' }, pmDirMap: { innerHTML: '' }, pmDirPrevSum: { classList: { remove() {}, toggle() {}, add() {} }, innerHTML: '' } };
    const w = world({ dom: els, state: { pmDirDlg: { kind: 'external_work', bank: 'kbank', lines, cols: [], notes: [], view: 'all', err: '', busy: false, dirty: false } } });
    run(w, '_pmDirPrevFull()');
    const box = els.pmDirPrev;
    assert.ok(/data-i="650"/.test(box.innerHTML), '문제 줄(651번째)은 접히지 않는다'); assert.strictEqual((box.innerHTML.match(/class="pmdirpr[ "]/g) || []).length, 300); assert.match(box.innerHTML, /문제 없는 400줄은 접어 두었습니다/);
    run(w, "_pmDirView('problems')"); assert.strictEqual((box.innerHTML.match(/class="pmdirpr[ "]/g) || []).length, 1);
    assert.match(els.pmDirPrevSum.innerHTML, /700줄/); assert.match(els.pmDirPrevSum.innerHTML, /문제 1줄/);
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
  });

  console.log(`\n${fail ? '✗' : '✓'} 통과 ${pass} / 실패 ${fail}\n`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
