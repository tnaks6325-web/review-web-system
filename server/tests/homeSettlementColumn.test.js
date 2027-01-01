/**
 * 홈 작업목록 「업체 정산」 칸 + [업체 미입금]·[계약 미매칭] 회귀가드 (결정 421 · 사용자 확정 2026-11-25 A안)
 *   A. 서버 묶음(homeSettlementSummary) — 진행 중/보관함 분리 · 같은 계약은 한 번만 조회 · 동시 조회 6건 상한 ·
 *      계약 조회 실패는 그 작업만 proxyDown · 공유 배지 재료 · 60초 다시 쓰기 + fresh 우회 · 마감 조회 실패 = 거절
 *   B. 단일 출처 — 홈 묶음의 칸 값 == 작업보드 정산 칸(settlementForTab)의 같은 칸 값
 *   C. 경로 — GET 전용 · 내부 직원(internalMiddleware)만
 *   D. 입금 판정 금액 기준 — 인트라넷이 일부만 들어와도 'paid' 로 저장하는 계약을 「입금완료」로 그리지 않는다
 *   E. 화면 — 칸 상태(받는 중·못 받음·계약 없음) · 미입금 판정 = 업체관리 칩과 같은 함수 · 합계는 계약당 한 번 ·
 *      거름·정렬 · 홈 칸에서 누른 버튼은 그 줄의 작업으로 열린다(작업보드 정산 상태를 덮지 않는다)
 *   G. 묶음 조회(결정 564) — 80건당 요청 1번 · 하나씩 물을 때와 같은 칸 값 · 실패한 묶음만 하나씩(동시 6) ·
 *      없는 계약 = 404 와 같게 · 공유 20초 저장을 쓰지도 읽지도 않는다
 *   ★ A·B 의 가짜 인트라넷은 묶음 통로가 없는 **옛 인트라넷**(404) — 하나씩 묻는 길을 그대로 검사한다.
 * 실행: node tests/homeSettlementColumn.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const svc = require('../src/services/trackB.service');
const participants = require('../src/services/participants.service');
const { logger } = require('../src/utils/logger');

let pass = 0;
const ok = (c, m) => { assert.ok(c, m); pass++; console.log('  ✓ ' + m); };
const WD = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'workdesk.html'), 'utf8');
const ROUTES = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'trackB.routes.js'), 'utf8');

function pool(routes) {
  const q = [];
  return { q, async query(sql, params) {
    const s = String(sql).replace(/\s+/g, ' ').trim(); q.push({ s, params });
    for (const [re, fn] of routes) if (re.test(s)) return fn(s, params);
    return { rows: [], rowCount: 0 };
  } };
}

// 작업 4개: R1·R2 진행 중(같은 계약 S1 공유) · R3 진행 중(계약 조회 실패 S9) · F1 마감(S2) · R4 진행 중 계약 없음
const TABS = [
  { sheetId: 'sl', tabName: 'R1', tabGid: '1' }, { sheetId: 'sl', tabName: 'R2', tabGid: '2' },
  { sheetId: 'sl', tabName: 'R3', tabGid: '3' }, { sheetId: 'sl', tabName: 'F1', tabGid: '4' },
  { sheetId: 'sl', tabName: 'R4', tabGid: '5' },
];
const LINKS = [
  { sheetId: 'sl', tabName: 'R1', salesId: 'S1', contractNumber: 'C-1' },
  { sheetId: 'sl', tabName: 'R2', salesId: 'S1', contractNumber: 'C-1' },
  { sheetId: 'sl', tabName: 'R3', salesId: 'S9', contractNumber: 'C-9' },
  { sheetId: 'sl', tabName: 'F1', salesId: 'S2', contractNumber: 'C-2' },
  { sheetId: 'other', tabName: 'X', salesId: 'S1', contractNumber: 'C-1' },   // 홈 범위 밖 작업이지만 같은 계약 공유
];
const INTRA = {
  // S1: 인트라넷 상태는 'paid' 인데 입금 300만 / 견적 500만 — 일부 입금
  S1: { sales: { id: 'S1', contract_number: 'C-1', amount: 5000000, payment_status: 'paid', payment_date: '2026-11-20', matched_bank_amount: 3000000, matched_bank_date: '2026-11-20', invoice_status: 'issued', invoice_date: '2026-11-18' },
        quotes: [{ id: 'q', quote_number: 'Q-1', status: 'accepted', quote_date: '2026-11-10', total_amount: 5000000 }], inv: [] },
  S2: { sales: { id: 'S2', contract_number: 'C-2', amount: 2000000, payment_status: 'paid', matched_bank_amount: 2000000, matched_bank_date: '2026-11-02', invoice_status: 'issued', invoice_date: '2026-11-01' },
        quotes: [{ id: 'q2', quote_number: 'Q-2', status: 'accepted', quote_date: '2026-10-28', total_amount: 2000000 }], inv: [] },
  // S9: 계약 조회가 실패한다
};
let calls = [], inFlight = 0, maxInFlight = 0;
global.fetch = async (url) => {
  const u = String(url); calls.push(u);
  inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
  await new Promise(r => setImmediate(r));
  inFlight--;
  if (u.includes('/api/review-web/settlement-sources')) return { ok: false, status: 404, json: async () => ({}) };   // 옛 인트라넷
  let m = u.match(/\/api\/tables\/sales\/(\w+)/);
  if (m) { if (!INTRA[m[1]]) throw new Error('intranet down'); return { ok: true, json: async () => ({ data: INTRA[m[1]].sales }) }; }
  m = u.match(/\/api\/tables\/quotes\?where=sales_id=(\w+)/);
  if (m) { if (!INTRA[m[1]]) throw new Error('intranet down'); return { ok: true, json: async () => ({ data: INTRA[m[1]].quotes }) }; }
  m = u.match(/\/api\/tables\/tax_invoices\?where=sales_id=(\w+)/);
  if (m) return { ok: true, json: async () => ({ data: (INTRA[m[1]] || {}).inv || [] }) };
  return { ok: true, json: async () => ({ data: [] }) };
};
let finFails = false;
const svcPool = () => pool([
  [/FROM trackb_tab_finished WHERE deleted_at IS NULL/, () => { if (finFails) throw new Error('fin boom'); return { rows: [{ sheetId: 'sl', tabName: 'F1', tabGid: '4', finishedAt: '2026-11-10', finishedBy: '자동 마감' }] }; }],
  [/FROM trackb_settlement_links WHERE deleted_at IS NULL$/, () => ({ rows: LINKS })],
  [/FROM trackb_settlement_links l LEFT JOIN tab_configs tc .*sales_id = ANY/, (_s, p) => ({ rows: LINKS.filter(l => p[0].includes(l.salesId)).map(l => ({ ...l, label: l.tabName })) })],
  [/FROM trackb_settlement_links WHERE sheet_id=\$1 AND tab_name=\$2/, (_s, p) => ({ rows: LINKS.filter(l => l.sheetId === p[0] && l.tabName === p[1]).map(l => ({ salesId: l.salesId, contractNumber: l.contractNumber, linkedBy: 'x' })) })],
  [/FROM trackb_settlement_links l LEFT JOIN tab_configs tc .*sales_id = \$1/, (_s, p) => {
    const others = LINKS.filter(l => l.salesId === p[0] && !(l.sheetId === p[1] && l.tabName === p[2]));
    return { rows: others.map(l => ({ sheetId: l.sheetId, tabName: l.tabName, label: l.tabName, total: others.length })) };
  }],
]);

async function serverPart() {
  console.log('A. 서버 묶음');
  participants.__setPoolForTest(pool([[/WITH raw_tabs AS/, () => ({ rows: TABS.map(t => ({ ...t })) })]]));
  svc.__setPoolForTest(svcPool());
  calls = []; maxInFlight = 0;
  const run = await svc.homeSettlementSummary({ role: 'staff', staffName: '직원', scope: 'run', force: true });
  const by = Object.fromEntries(run.map(x => [x.tabName, x]));
  ok(Object.keys(by).sort().join() === 'R1,R2,R3', '진행 중 묶음 = 계약이 매칭된 진행 중 작업만(마감·계약 없음·범위 밖 작업 제외)');
  ok(calls.filter(u => /\/sales\/S1/.test(u)).length === 1, '같은 계약(S1)을 나눠 쓰는 두 작업이어도 인트라넷엔 한 번만 묻는다');
  ok(maxInFlight <= 6, `인트라넷 동시 조회는 6건 이하(${maxInFlight})`);
  ok(by.R3.proxyDown === true && by.R1.proxyDown === false, '계약 조회 실패는 그 작업만 「확인 필요」(proxyDown) — 다른 작업은 멀쩡');
  ok(by.R1.totalCost === 5000000 && by.R1.paidAmount === 3000000, '총비용 = 견적 합계 · 입금액 = 인트라넷 입금 누계');
  ok(by.R1.sharedTabCount === 3 && by.R1.sharedTabs.map(s => s.tabName).sort().join() === 'R2,X', '공유 배지 재료 — 같은 계약을 함께 쓰는 다른 작업(범위 밖 작업 포함 전체 수)');
  const fin = await svc.homeSettlementSummary({ role: 'admin', scope: 'fin', force: true });
  ok(fin.length === 1 && fin[0].tabName === 'F1', '보관함 묶음 = 마감된 작업만');
  await svc.homeSettlementSummary({ role: 'admin', scope: 'run' });   // (위 fin fresh 가 run 저장분도 버렸다) 다시 저장
  calls = [];
  await svc.homeSettlementSummary({ role: 'admin', scope: 'run' });
  ok(calls.length === 0, '60초 안에는 받아 둔 값을 다시 쓴다(인트라넷 조회 0)');
  await svc.homeSettlementSummary({ role: 'admin', scope: 'run', force: true });
  ok(calls.length > 0, 'fresh(계약 매칭 직후)는 저장분을 건너뛰고 새로 묻는다');
  // 리뷰 지적(PR 1885 ①): 마감/복귀 직후 fresh 로 한 범위를 새로 받으면 다른 범위의 60초 저장분도 버린다
  //   (작업이 진행 중 ↔ 보관함으로 옮겨졌는데 다른 범위 저장분이 옛 구성을 60초 더 내주지 않게).
  //   (계약 조회는 아래 단계에도 20초 저장이 있어 인트라넷 호출 수로는 못 본다 → 묶음을 새로 만들었는지 = 마감 목록을 다시 읽었는지)
  const P1 = svcPool(); svc.__setPoolForTest(P1);
  const finReads = () => P1.q.filter(x => /trackb_tab_finished/.test(x.s)).length;
  await svc.homeSettlementSummary({ role: 'admin', scope: 'fin' });   // fin 저장
  await svc.homeSettlementSummary({ role: 'admin', scope: 'fin' });
  const n0 = finReads();
  await svc.homeSettlementSummary({ role: 'admin', scope: 'run', force: true });
  const n1 = finReads();
  await svc.homeSettlementSummary({ role: 'admin', scope: 'fin' });
  ok(finReads() > n1 && n1 > n0, 'fresh 는 두 범위 저장분을 함께 버린다(마감/복귀로 작업이 범위를 옮긴다)');
  finFails = true;
  let threw = false;
  try { await svc.homeSettlementSummary({ role: 'admin', scope: 'run', force: true }); } catch (_) { threw = true; }
  ok(threw, '마감 여부를 못 읽으면 진행 중/보관함을 섞어 내보내지 않고 실패한다');
  finFails = false;

  console.log('B. 단일 출처 — 작업보드 정산 칸과 같은 값');
  svc.__setPoolForTest(svcPool());
  const one = await svc.settlementForTab({ sheetId: 'sl', tabName: 'R1', role: 'admin' });
  for (const k of ['linked', 'contractNumber', 'salesId', 'proxyDown', 'quote', 'quoteLookupFailed', 'invoice', 'totalCost', 'payment', 'amount', 'paidAmount', 'paidDate', 'sharedTabCount'])
    assert.deepStrictEqual(by.R1[k], one[k], `칸 ${k} 가 작업보드와 다르다`);
  ok(true, '홈 묶음의 칸 값 13가지가 작업보드 정산 칸(settlementForTab)과 같다');
  const SVC = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'trackB.service.js'), 'utf8');
  ok((SVC.match(/function _settlementTabView\(/g) || []).length === 1 && (SVC.match(/[^n] _settlementTabView\(\{|\._settlementTabView\(\{|= _settlementTabView\(\{/g) || []).length === 2,
    '표시값을 만드는 함수는 한 벌(_settlementTabView) — 두 경로가 함께 부른다');

  console.log('C. 경로');
  const router = require('../src/routes/trackB.routes');
  const layer = (router.stack || []).filter(l => l.route && l.route.path === '/home/settlement');
  ok(layer.length === 1 && layer[0].route.methods.get === true && !layer[0].route.methods.post, 'GET /home/settlement 하나만(읽기 전용)');
  ok(/router\.get\('\/home\/settlement', authMiddleware, internalMiddleware/.test(ROUTES), '내부 직원만(광고주·리뷰어 차단)');
  participants.__setPoolForTest(null); svc.__setPoolForTest(null);
}

function grab(name) {
  const m = new RegExp('\\n(?:async )?function ' + name + '\\s*\\(').exec(WD);
  assert(m, name + ' 을 찾지 못했다');
  const st = WD.indexOf('{', m.index + name.length + 10);
  let d = 0, i = st;
  for (; i < WD.length; i++) { const c = WD[i]; if (c === '{') d++; else if (c === '}') { d--; if (!d) break; } }
  return WD.slice(m.index, i + 1) + '\n';
}

function screenPart() {
  console.log('D. 입금 판정 — 금액 기준');
  const names = ['_setlPayState', '_dueView', 'setlSummaryHtml', '_awMD', '_manWon', '_shareBadge', '_wonFmt', '_setlIssueInvoiceUrl', '_homeSetlBag', '_homeSetlOf', '_setlIsUnpaid',
    '_setlUnpaidRest', '_homeSetlMatch', '_homeSetlSumHtml', '_homeSetlChipsHtml', '_homeSetlCellHtml', '_homeSetlCtx', '_finVisible', '_openSettlementPaymentFor', 'openSettlementDocument',
    '_homeSetlReady', '_homeSetlInvalidate', '_homeSetlLoad', '_homeSetlRefresh', '_homeSetlPick', '_finRefresh', '_finSearch'];
  const modal = [];
  const box = {
    STATE: { role: 'admin', tabs: [], finTab: 'run', finFilter: '', finQ: '', finMgr: '' },
    esc: s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    isFinished: t => !!t.finished, _tabSearchText: t => t.tabName, _finMatchFilter: () => true, _finUnpaid: () => 0,
    _modal: (title, body) => modal.push({ title, body }), awDocOpen: () => {}, openSettlementPayment: () => modal.push({ title: 'WORKDESK' }),
    _isInternalRole: () => true, HOME_SETL_TTL_MS: 60000, Date,
    // 정산 묶음 요청 — 테스트가 응답 시점을 쥔다
    apiCalls: [], api(u) { return new Promise((res) => box.apiCalls.push({ u, res })); },
    // 홈 DOM 흉내(본문·거름 단추·합계 줄만)
    dom: { wblMount: {}, wblBody: { innerHTML: '' }, wblSetlF: { outerHTML: '' }, wblSetlSum: { outerHTML: '' } },
    document: { getElementById: id => box.dom[id] || null },
    _finBodyHtml: () => 'BODY', _finRenderList: () => { box.rendered++; }, rendered: 0, _finHoldHeight: () => {}, _finRenderLegacy: () => {},
    _finEnsureStats: async () => {}, _wtPruneFinished: () => {}, _renderTabList: () => {}, _renderWorktabs: () => {}, _finBarHtml: () => '',
  };
  vm.createContext(box);
  vm.runInContext('const _SETTLE_PAY={unpaid:[\'미입금\',\'bad\'],partial:[\'부분입금\',\'warn\'],paid:[\'입금완료\',\'safe\']};\n' + names.map(grab).join(''), box);
  const PART = { linked: true, totalCost: 5000000, paidAmount: 3000000, payment: { status: 'paid', date: '2026-11-20' }, paidDate: '2026-11-20', invoice: { status: 'issued', date: '2026-11-18' }, quote: { quoteNumber: 'Q', quoteDate: '2026-11-10', count: 1, acceptedCount: 1 } };
  ok(box._setlPayState(PART) === 'partial', '인트라넷 상태가 paid 여도 입금 300만 < 총비용 500만이면 일부 입금');
  const html = box.setlSummaryHtml(PART);
  ok(/tp3doc part[^>]*>[\s\S]*?입금<span class="tp3sub">300만 \/ 500만/.test(html) && !/입금완료/.test(html), '작업보드·홈 입금 칸 = 「300만 / 500만」(종전 「입금완료」 아님)');
  ok(box._setlPayState({ ...PART, paidAmount: 5000000 }) === 'paid', '다 들어오면 입금완료');
  ok(box._setlPayState({ linked: true, totalCost: null, paidAmount: 0, payment: { status: 'paid' } }) === 'paid', '총비용을 모르면 종전처럼 인트라넷 상태를 쓴다');
  ok(box._setlPayState({ linked: true, totalCost: 5000000, paidAmount: 0, payment: { status: 'unpaid' } }) === 'unpaid', '한 푼도 안 들어왔으면 미입금');

  console.log('D2. 입금기한(결정 570)');
  const UNPAID = { linked: true, totalCost: 5000000, paidAmount: 0, payment: { status: 'unpaid' } };
  const payBtn = h => (h.match(/<button[^>]*openSettlementDocument\(event,'payment'\)[\s\S]*?<\/button>/) || [''])[0];
  ok(payBtn(box.setlSummaryHtml(UNPAID)) === '<button type="button" class="tp3doc" disabled onclick="openSettlementDocument(event,\'payment\')"><span class="tp3dot"></span>입금<span class="tp3sub">미입금</span></button>',
    '기한이 없으면 입금 칸은 종전과 같다(미입금 · 누를 수 없음)');
  const dueBtn = payBtn(box.setlSummaryHtml({ ...UNPAID, dueDate: '2027-01-15', dueState: 'soon' }));
  ok(/class="tp3doc due soon"/.test(dueBtn) && !/disabled/.test(dueBtn) && /<span class="tp3sub">1\/15까지<\/span>/.test(dueBtn),
    '기한이 있으면 「1/15까지」 · due 표시 · 눌러 볼 수 있다');

  console.log('E. 홈 칸·거름');
  const t = (n, o) => ({ sheetId: 'sl', tabName: n, stats: {}, ...o });
  const A = t('A'), B = t('B'), Cc = t('C'), D = t('D'), E = t('E'), F = t('F', { finished: true });
  box.STATE.tabs = [A, B, Cc, D, E, F];
  ok(box._homeSetlOf(A) === null, '받기 전 = null → 칸은 작업보드와 같은 「…」');
  box.STATE.homeSettle = { run: { failed: true, at: 1 }, fin: null };
  const fail = box._homeSetlOf(A);
  ok(fail.proxyDown === true && fail.linked === true, '못 받으면 「확인 필요」(미입금·계약 없음으로 꾸미지 않는다)');
  ok(/disabled[^>]*>업체 미입금 …/.test(box._homeSetlChipsHtml(box.STATE.tabs)), '못 받으면 거름 단추는 꺼지고 숫자 대신 「…」 + 사유');
  box.STATE.homeSettle = { run: { at: 1, map: {
    'sl\tA': { linked: true, salesId: 'S1', totalCost: 5000000, paidAmount: 3000000 },   // 200만 남음(S1)
    'sl\tB': { linked: true, salesId: 'S1', totalCost: 5000000, paidAmount: 3000000 },   // 같은 계약
    'sl\tC': { linked: true, salesId: 'S3', totalCost: 1000000, paidAmount: 0 },         // 100만
    'sl\tD': { linked: true, salesId: 'S4', totalCost: 800000, paidAmount: 800000 },     // 완납
    // E: 계약 없음
  } }, fin: null };
  ok(box._homeSetlOf(E).linked === false, '계약이 없는 작업 = linked:false → 칸에 [계약 매칭]');
  ok(/계약 매칭/.test(box._homeSetlCellHtml(E, 4)) && /data-setl-i="4"/.test(box._homeSetlCellHtml(E, 4)), '칸은 작업보드 렌더러 그대로 + 줄 번호만 붙는다');
  ok(box._setlIsUnpaid({ linked: true, proxyDown: true, totalCost: 1, paidAmount: 0 }) === false, '조회 실패는 미입금으로 세지 않는다');
  const chips = box._homeSetlChipsHtml(box.STATE.tabs);
  ok(/업체 미입금 3/.test(chips) && /계약 미매칭 1/.test(chips), '건수는 진행 중 탭 작업만(마감 F 제외) — 미입금 3 · 미매칭 1');
  box.STATE.homeSetlF = 'unpaid';
  const vis = box._finVisible();
  ok(vis.map(x => x.tabName).join() === 'A,B,C', '[업체 미입금] = 미입금 작업만, 남은 돈 큰 순');
  ok(/업체 미입금 <b>3건<\/b> · 남은 금액 합계 <b>3,000,000원<\/b>/.test(box._homeSetlSumHtml(box.STATE.tabs)), '합계는 같은 계약을 한 번만 더한다(200만 + 100만 = 300만, 두 배 아님)');
  box.STATE.homeSetlF = 'nomatch';
  ok(box._finVisible().map(x => x.tabName).join() === 'E', '[계약 미매칭] = 계약 없는 작업만');
  box.STATE.homeSetlF = '';
  ok(/function _ovmRowMatch\(t,f,q\)\{[\s\S]{0,400}f==='unpaid' && !_setlIsUnpaid\(st\)/.test(WD), '업체관리 「미입금」 칩도 같은 판정 함수를 쓴다(사본 0)');

  // 홈 칸에서 누른 입금 버튼 → 그 줄의 작업 · 작업보드 정산 상태(STATE.settle)는 그대로
  box.STATE.settle = { data: { linked: true }, tab: { tabName: '작업보드에 열어 둔 작업' } };
  const td = { getAttribute: k => (k === 'data-setl-i' ? '2' : null) };
  const ev = { stopPropagation() {}, preventDefault() {}, target: { closest: sel => (sel === 'td[data-setl-i]' ? td : null) } };
  box.openSettlementDocument(ev, 'payment');
  ok(modal.length === 1 && /입금 — C/.test(modal[0].title), '홈 칸의 입금 버튼은 그 줄 작업(C)의 입금 창을 연다');
  ok(box.STATE.settle.tab.tabName === '작업보드에 열어 둔 작업', '작업보드에 열어 둔 정산 상태를 덮지 않는다');
  modal.length = 0;
  box.openSettlementDocument({ stopPropagation() {}, preventDefault() {}, target: { closest: () => null } }, 'payment');
  ok(modal.length === 1 && modal[0].title === 'WORKDESK', '작업보드 칸에서 누르면 종전 경로 그대로');
  ok(/const st=\(ev&&_homeSetlCtx\(ev\)\)\|\|STATE\.settle/.test(WD), '[계약 매칭] 도 홈 칸이면 그 줄 작업으로 연다');
  ok(/_homeSetlInvalidate\(\)/.test(grab('_contractMatchApplied')), '계약 매칭/해제 직후 홈 묶음을 버리고 새로 받는다(옛 계약 금액이 남지 않게)');
  ok(!/_finRenderList\(\)/.test(grab('_homeSetlRefresh')) && !/_finRenderList\(\)/.test(grab('_homeSetlLoad')),
    '★ 정산이 늦게 도착해도 머리줄(검색칸)을 다시 그리지 않는다 — 한글 입력이 깨지지 않게');
  return box;
}

/* F. 리뷰 지적 4건(PR 1885) — 실제 함수를 vm 에서 돌린다 */
async function reviewPart(box) {
  console.log('F. 리뷰 지적');
  const flush = () => new Promise(r => setImmediate(r));
  const t = (n, o) => ({ sheetId: 'sl', tabName: n, stats: { manager: '' }, ...o });
  const MAP = { 'sl\tA': { linked: true, salesId: 'S1', totalCost: 5000000, paidAmount: 0 }, 'sl\tB': { linked: true, salesId: 'S2', totalCost: 1000000, paidAmount: 0 } };
  const A = t('A', { stats: { manager: '김' } }), B = t('B', { stats: { manager: '이' } });
  box.STATE.tabs = [A, B]; box.STATE.finTab = 'run'; box.STATE.finMgr = ''; box.STATE.finQ = ''; box.STATE.homeSetlF = '';

  // ③ 뒤늦게 온 옛 응답이 계약 매칭 뒤 새 응답을 덮지 않는다
  box.STATE.homeSettle = { run: { at: 1, map: { ...MAP } }, fin: null };
  box.apiCalls.length = 0;
  box._homeSetlLoad('run', false);                       // 60초 지나 다시 받는 중(옛 응답)
  box._homeSetlInvalidate();                             // 그 사이 계약 매칭 → 버리고 fresh 로 다시
  ok(box.apiCalls.length === 2 && /fresh=1/.test(box.apiCalls[1].u), '계약 매칭 직후 fresh 로 다시 받는다');
  box.apiCalls[1].res({ ok: true, items: [{ sheetId: 'sl', tabName: 'A', linked: true, salesId: 'NEW', totalCost: 7, paidAmount: 7 }] }); await flush();
  box.apiCalls[0].res({ ok: true, items: [{ sheetId: 'sl', tabName: 'A', linked: true, salesId: 'OLD', totalCost: 5, paidAmount: 0 }] }); await flush();
  ok(box._homeSetlOf(A).salesId === 'NEW', '★ 뒤늦게 도착한 옛 응답은 버린다(새 계약 값이 옛 계약으로 되돌아가지 않는다)');

  // ① 마감/복귀 직후 홈 묶음을 버리고 새로 받는다(작업이 범위를 옮긴다)
  box.STATE.homeSettle = { run: { at: Date.now(), map: { ...MAP } }, fin: { at: Date.now(), map: {} } };
  box.apiCalls.length = 0;
  await box._finRefresh();
  ok(box.STATE.homeSettle.fin === null && box.apiCalls.length === 1 && /fresh=1/.test(box.apiCalls[0].u),
    '★ 마감/복귀(_finRefresh) 직후 두 범위 저장분을 버리고 fresh 로 다시 받는다(옮겨 간 작업이 「계약 매칭」으로 보이지 않게)');
  box.apiCalls[0].res({ ok: true, items: Object.entries(MAP).map(([k, v]) => ({ sheetId: 'sl', tabName: k.split('\t')[1], ...v })) }); await flush();

  // ② 합계는 지금 보이는 목록(담당·검색 거름 포함)으로
  box.STATE.homeSetlF = 'unpaid'; box.STATE.finMgr = '김';
  ok(/업체 미입금 <b>1건<\/b> · 남은 금액 합계 <b>5,000,000원<\/b>/.test(box._homeSetlSumHtml(box.STATE.tabs)), '★ 담당자를 고르면 합계도 그 담당 작업만(다른 담당의 미입금을 더하지 않는다)');
  box.STATE.finMgr = '';
  box.dom.wblSetlSum.outerHTML = '';
  box._finSearch('B');
  ok(/업체 미입금 <b>1건<\/b> · 남은 금액 합계 <b>1,000,000원<\/b>/.test(box.dom.wblSetlSum.outerHTML), '★ 검색어를 바꾸면 합계 줄도 그 목록으로 다시 센다');
  box._finSearch(''); box.STATE.finQ = '';

  // ④ 못 받았을 때 켜 둔 거름을 끌 수 있고, 빈 목록으로 꾸미지 않는다
  box.STATE.homeSetlF = 'unpaid';
  box.STATE.homeSettle = { run: { failed: true, at: 1 }, fin: null };
  const chips = box._homeSetlChipsHtml(box.STATE.tabs);
  ok(/<button class="wbl-chip on"(?![^>]*disabled)[^>]*>업체 미입금/.test(chips), '★ 못 받아도 켜 둔 거름 단추는 눌러서 끌 수 있다');
  ok(/disabled[^>]*>계약 미매칭/.test(chips), '켜지 않은 다른 단추는 그대로 꺼 둔다');
  ok(box._finVisible().length === 2, '★ 못 받으면 거름을 쉬고 전체 목록을 보인다(미입금 0건처럼 빈 목록으로 꾸미지 않는다)');
  ok(/불러오지 못해/.test(box._homeSetlSumHtml(box.STATE.tabs)), '거름을 쉬는 이유를 목록 위에 말한다');
  box.STATE.homeSetlF = '';
}

/* G. 묶음 조회(결정 564) */
// 통로 계약(contract.md)의 칸 — 서비스의 상수를 가져오지 않고 여기 따로 적는다.
const COLS = {
  sales: ['id', 'contract_number', 'amount', 'contract_amount', 'payment_status', 'payment_date', 'invoice_status', 'invoice_date', 'matched_bank_amount', 'matched_bank_date', 'sales_type', 'invoice_leg_amount'],
  quotes: ['sales_id', 'quote_number', 'status', 'quote_date', 'total_amount', 'plan_label', 'plan_selected', 'created_at'],
  invoices: ['sales_id', 'issue_date', 'status', 'total_amount'],
};
const only = (row, cols) => Object.fromEntries(cols.map(k => [k, row[k] === undefined ? null : row[k]]));

// 계약 하나 = { sales(null = 없는 계약), quotes, inv }
function worldOf(contracts, tabsPer = {}) {
  const tabs = [], links = [];
  Object.keys(contracts).forEach((id) => {
    for (let n = 0; n < (tabsPer[id] || 1); n++) {
      const tabName = `T${tabs.length}`;
      tabs.push({ sheetId: 'g', tabName, tabGid: String(100 + tabs.length) });
      links.push({ sheetId: 'g', tabName, salesId: id, contractNumber: `L-${tabs.length}` });
    }
  });
  return { contracts, ids: Object.keys(contracts), tabs, links };
}
const cid = i => `C${String(i).padStart(3, '0')}`;
const simple = (id, i) => ({
  sales: { id, contract_number: `NO-${i}`, amount: 1000000 + i, payment_status: 'paid', matched_bank_amount: 500000, advertiser_name: '가짜업체' },
  quotes: [{ sales_id: id, quote_number: `QN-${i}`, status: 'accepted', quote_date: '2026-12-01', total_amount: 1000000 + i }],
  inv: [],
});
const simpleWorld = n => worldOf(Object.fromEntries(Array.from({ length: n }, (_, i) => [cid(i), simple(cid(i), i)])));
function variedWorld() {
  const Q = (id, number, status, total, more = {}) => ({ sales_id: id, quote_number: number, status, quote_date: '2026-12-01', total_amount: total, created_at: '2026-12-01 10:00:00', ...more });
  const I = (id, date, status, total) => ({ sales_id: id, issue_date: date, status, total_amount: total });
  const S = (id, more) => ({ id, contract_number: `NO-${id}`, advertiser_name: '가짜업체', product_name: '가짜상품', manager: '가짜담당', amount: 5000000, payment_status: 'unpaid', invoice_status: 'not_issued', matched_bank_amount: 0, ...more });
  return worldOf({
    multi: { sales: S('multi', { payment_status: 'paid', matched_bank_amount: 3000000, matched_bank_date: '2026-12-20', payment_date: '2026-12-19' }),
      quotes: [Q('multi', 'B', 'sent', 2000000, { quote_date: '2026-12-05' }), Q('multi', 'A', 'accepted', 3000000)], inv: [I('multi', '2026-12-02', '발행', 2000000)] },
    plans: { sales: S('plans', {}), quotes: [Q('plans', 'P-A', 'accepted', 4000000, { plan_label: 'A', plan_selected: 1 }), Q('plans', 'P-B', 'sent', 9000000, { plan_label: 'B', plan_selected: 0 }), Q('plans', 'P-X', 'accepted', 1000000)], inv: [] },
    rejected: { sales: S('rejected', {}), quotes: [Q('rejected', 'R-1', 'rejected', 7000000), Q('rejected', 'R-2', 'accepted', 1500000)], inv: [] },
    allrej: { sales: S('allrej', {}), quotes: [Q('allrej', 'R-3', 'rejected', 7000000)], inv: [] },
    mixed: { sales: S('mixed', { sales_type: 'mixed', invoice_leg_amount: 2000000, invoice_status: 'issued', invoice_date: '2026-12-03' }), quotes: [], inv: [I('mixed', '2026-12-03', '발행', 1000000)] },
    voided: { sales: S('voided', { invoice_status: 'issued', invoice_date: '2026-12-03' }), quotes: [], inv: [I('voided', '2026-12-03', '발행취소', 5000000), I('voided', '2026-12-04', '거부', 5000000)] },
    someVoid: { sales: S('someVoid', {}), quotes: [], inv: [I('someVoid', '20261203', '발행취소', 5000000), I('someVoid', '20261210', '발행', 5000000), I('other-contract', '2026-12-11', '발행', 999)] },
    gone: { sales: null, quotes: [Q('gone', 'G-1', 'accepted', 800000)], inv: [I('gone', '2026-12-03', '발행', 800000)] },
    goneEmpty: { sales: null, quotes: [], inv: [] },
    legacy: { sales: S('legacy', { amount: 0, contract_amount: 700000, payment_status: null, invoice_status: null }), quotes: [], inv: [] },
    'odd id,&=?#': { sales: S('odd id,&=?#', {}), quotes: [Q('odd id,&=?#', 'O-1', 'accepted', 100)], inv: [] },
  }, { multi: 2 });
}

// 같은 자료를 계약 id 만 바꿔 쓴다 — 앞선 검사가 채운 20초 저장(실패하면 오래돼도 돌려준다)이 섞이지 않게.
function renamed(p) {
  const base = variedWorld().contracts;
  return worldOf(Object.fromEntries(Object.entries(base).map(([id, c]) => [p + id, {
    sales: c.sales && { ...c.sales, id: p + id },
    quotes: c.quotes.map(q => ({ ...q, sales_id: p + id })),
    inv: c.inv.map(t => ({ ...t, sales_id: t.sales_id === id ? p + id : t.sales_id })),
  }])), { [p + 'multi']: 2 });
}

const net = { world: null, batch: null, down: false, log: [], warns: [], flight: { batch: 0, one: 0 }, max: { batch: 0, one: 0 } };
const goodBatch = ids => ({ ok: true, items: Object.fromEntries(ids.map((id) => {
  const c = net.world.contracts[id];
  return [id, { sales: c.sales ? only(c.sales, COLS.sales) : null, quotes: c.quotes.map(q => only(q, COLS.quotes)), invoices: c.inv.map(t => only(t, COLS.invoices)) }];
})) });
async function batchFetch(url, opts = {}) {
  const u = String(url);
  const kind = u.includes('/api/review-web/settlement-sources') ? 'batch' : 'one';
  const entry = { kind, url: u, headers: opts.headers || {} };
  if (kind === 'batch') entry.ids = u.split('?ids=')[1].split(',').map(decodeURIComponent);
  else entry.id = decodeURIComponent((u.match(/\/sales\/([^/?]+)$/) || u.match(/where=sales_id=([^&]+)/))[1]);
  net.log.push(entry);
  net.flight[kind]++; net.max[kind] = Math.max(net.max[kind], net.flight[kind]);
  await new Promise(r => setImmediate(r));
  net.flight[kind]--;
  if (net.down) throw new TypeError('fetch failed');   // 인트라넷 전체 장애
  // 실제 통신처럼 받을 때마다 새 객체 — 같은 객체를 주면 저장된 값까지 함께 바뀌어 「저장을 읽었는지」를 못 가린다.
  const ok200 = body => ({ ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(body)) });
  const status = n => ({ ok: false, status: n, json: async () => ({}) });
  if (kind === 'batch') {
    const mode = typeof net.batch === 'function' ? net.batch(entry.ids) : net.batch;
    if (typeof mode === 'number') return status(mode);
    if (mode === 'network') throw new TypeError('fetch failed');
    if (mode === 'badjson') return { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token N, "NO-multi 5000000" is not valid JSON'); } };
    if (mode === 'hang') return new Promise((_, rej) => opts.signal.addEventListener('abort', () => { const e = new Error('This operation was aborted'); e.name = 'AbortError'; rej(e); }));
    if (mode && mode.edit) { const body = goodBatch(entry.ids); return ok200(mode.edit(body) || body); }
    return ok200(goodBatch(entry.ids));
  }
  const c = net.world.contracts[entry.id] || { sales: null, quotes: [], inv: [] };
  if (/\/api\/tables\/sales\//.test(u)) return c.sales ? ok200({ data: c.sales }) : status(404);
  return ok200({ data: /\/api\/tables\/quotes\?/.test(u) ? c.quotes : c.inv });
}
const gPool = () => pool([
  [/FROM trackb_settlement_links WHERE deleted_at IS NULL$/, () => ({ rows: net.world.links })],
  [/FROM trackb_settlement_links l LEFT JOIN tab_configs tc .*sales_id = ANY/, (_s, p) => ({ rows: net.world.links.filter(l => p[0].includes(l.salesId)).map(l => ({ ...l, label: l.tabName })) })],
  [/FROM trackb_settlement_links WHERE sheet_id=\$1 AND tab_name=\$2/, (_s, p) => ({ rows: net.world.links.filter(l => l.sheetId === p[0] && l.tabName === p[1]).map(l => ({ salesId: l.salesId, contractNumber: l.contractNumber, linkedBy: 'x' })) })],
]);

async function batchPart() {
  console.log('G. 묶음 조회(결정 564)');
  const realNow = Date.now, realTimeout = global.setTimeout, realWarn = logger.warn, realFetch = global.fetch, realKey = process.env.INTRANET_API_KEY;
  let skew = 0;
  const delays = [];
  Date.now = () => realNow() + skew;
  global.setTimeout = (fn, ms, ...a) => { delays.push(ms); return realTimeout(fn, ms === 10000 ? 20 : ms, ...a); };
  // 정산 경고만 센다 — DB 없는 내 컴퓨터에서는 다른 모듈의 시작 경고가 아무 때나 섞여 들어온다.
  logger.warn = (m) => { if (String(m).startsWith('[settlement]')) net.warns.push(String(m)); };
  global.fetch = batchFetch;
  process.env.INTRANET_API_KEY = 'test-key';
  const expire = () => { skew += 61000; };   // 20초 저장 · 60초 묶음 저장이 모두 지난 시각
  const reset = () => { net.log = []; net.warns = []; net.max = { batch: 0, one: 0 }; delays.length = 0; };
  const use = (world, batch = null) => {
    net.world = world; net.batch = batch; net.down = false;
    participants.__setPoolForTest(pool([[/WITH raw_tabs AS/, () => ({ rows: world.tabs.map(t => ({ ...t })) })]]));
    svc.__setPoolForTest(gPool());
  };
  const home = (scope = 'run') => { reset(); return svc.homeSettlementSummary({ role: 'admin', scope, force: true }); };
  const of = kind => net.log.filter(x => x.kind === kind);

  const counts = [];
  for (const n of [0, 1, 80, 81, 175]) {
    expire(); use(simpleWorld(n));
    const items = await home();
    counts.push(net.log.length);
    assert.strictEqual(items.length, n);
  }
  assert.deepStrictEqual(counts, [0, 1, 1, 2, 3], `계약 0·1·80·81·175건의 인트라넷 요청 수 = ${counts.join('·')}`);
  ok(true, '계약 0·1·80·81·175건 = 인트라넷 요청 0·1·1·2·3번');
  assert.deepStrictEqual(of('batch').flatMap(x => x.ids).sort(), net.world.ids.slice().sort());
  ok(of('batch').every(x => x.ids.length <= 80 && x.headers['X-Api-Key'] === 'test-key'), '매칭된 계약 전부를 한 번씩 · 한 번에 80건 이하 · 서버 키를 실어 보낸다');
  ok(net.max.batch === 3 && delays.filter(ms => ms === 10000).length === 3, '묶음 셋은 동시에 묻고, 하나당 10초까지 기다린다');

  expire(); use(variedWorld());
  const batched = await home();
  ok(of('batch').length === 1 && of('one').length === 0 && net.warns.length === 0 && of('batch')[0].ids.filter(i => i === 'multi').length === 1,
    '정상 답이면 하나씩 묻는 요청 0 · 작업 둘이 나눠 쓰는 계약도 한 번만');
  expire(); use(variedWorld(), 404);
  const oneByOne = await home();
  ok(of('one').length === 9 * 3 + 2 * 2, '옛 인트라넷(404) = 종전대로 계약마다 3번(없는 계약은 계산서를 묻지 않아 2번)');
  assert.deepStrictEqual(batched, oneByOne);
  ok(true, '묶음으로 받은 칸 값 전체 = 하나씩 물은 칸 값 전체(견적 여러 장·비교견적·반려·혼합계약·취소 계산서·없는 계약)');
  const row = id => batched.find(x => x.salesId === id);
  ok(row('multi').totalCost === 5000000 && row('multi').quote.status === 'sent' && row('multi').sharedTabCount === 2 && row('plans').totalCost === 5000000
    && row('rejected').totalCost === 1500000 && row('allrej').quote === null && row('mixed').invoice.status === 'partial'
    && row('voided').invoice.status === 'not_issued' && row('someVoid').invoice.issuedAmount === 5000000 && row('legacy').amount === 700000,
    '위 비교의 자료가 갈래를 실제로 지난다(합계·공유·반려 제외·일부 발행·취소 제외)');
  ok(row('gone').proxyDown === true && row('gone').invoice === null && row('gone').payment === null && row('gone').totalCost === 800000 && row('gone').quoteLookupFailed === false
    && row('goneEmpty').proxyDown === true && row('goneEmpty').quote === null,
    'sales:null = 404 와 같다 — 「확인 필요」· 계산서 없음 · 견적은 종전처럼 그대로');
  // 칸 값에는 안 드러나는 재료(없는 계약의 계산서)까지 — 두 조회 함수의 결과를 직접 맞춰 본다.
  expire(); use(variedWorld()); reset();
  const many = await svc.__settlementSourcesForTest.many(['gone']);
  expire();
  assert.deepStrictEqual(many.get('gone'), await svc.__settlementSourcesForTest.one('gone'));
  ok(many.get('gone').invRows === null, '없는 계약의 재료 = 하나씩 물을 때와 같다(계산서 null)');

  console.log('G-2. 묶음 실패 → 하나씩');
  const target = f => ({ edit: (body) => { f(body.items.multi, body); } });
  const failures = [
    ['403', 403, 'intranet HTTP 403'], ['404', 404, 'intranet HTTP 404'], ['500', 500, 'intranet HTTP 500'], ['502', 502, 'intranet HTTP 502'],
    ['연결 끊김', 'network', 'network'], ['JSON 아님', 'badjson', 'bad_json'], ['시간초과', 'hang', 'timeout'],
    ['ok 아님', { edit: b => { b.ok = false; } }, 'bad_shape'], ['items 없음', { edit: () => ({ ok: true, data: [] }) }, 'bad_shape'],
    ['items 가 배열', { edit: () => ({ ok: true, items: [] }) }, 'bad_shape'],
    ['id 키 빠짐', target((_i, b) => { delete b.items.multi; }), 'missing_id'],
    ['계약 칸이 null', target((_i, b) => { b.items.multi = null; }), 'bad_shape'],
    ['sales 없음', target(i => { delete i.sales; }), 'bad_shape'],
    ['입금액 칸 빠짐', target(i => { delete i.sales.matched_bank_amount; }), 'bad_shape'],
    ['다른 계약의 sales', target(i => { i.sales.id = 'plans'; }), 'bad_shape'],
    ['quotes 가 배열 아님', target(i => { i.quotes = null; }), 'bad_shape'],
    ['견적 금액 칸 빠짐', target(i => { delete i.quotes[0].total_amount; }), 'bad_shape'],
    ['invoices 빠짐', target(i => { delete i.invoices; }), 'bad_shape'],
    ['계산서 금액 칸 빠짐', target(i => { delete i.invoices[0].total_amount; }), 'bad_shape'],
  ];
  for (const [label, mode, reason] of failures) {
    expire(); use(variedWorld(), mode);
    const items = await home();
    assert.deepStrictEqual(items, batched, `${label}: 칸 값이 달라졌다`);
    assert.strictEqual(of('one').length, 31, `${label}: 하나씩 묻지 않았다`);
    assert(net.warns.length === 1 && net.warns[0].includes(`(${reason})`) && net.warns[0].includes('1/1번') && net.warns[0].includes('11건'), `${label}: 경고 ${JSON.stringify(net.warns)}`);
    assert(!/multi|plans|NO-|5000000|가짜/.test(net.warns[0]), `${label}: 경고에 계약 자료가 실렸다 — ${net.warns[0]}`);
  }
  ok(true, `실패 ${failures.length}가지 모두 하나씩 다시 물어 칸 값이 같다(「견적 없음」·「미입금」으로 바뀌지 않음) · 경고 1줄 · 계약 자료 없음`);

  expire(); use(simpleWorld(175));
  const all = await home();
  const ids = net.world.ids;
  for (const [label, bad, expected] of [
    ['둘째 묶음만', [ids[80]], ids.slice(80, 160)],
    ['첫째·셋째 묶음', [ids[0], ids[160]], [...ids.slice(0, 80), ...ids.slice(160)]],
  ]) {
    expire(); use(simpleWorld(175), chunk => (bad.some(id => chunk.includes(id)) ? 500 : null));
    const items = await home();
    assert.deepStrictEqual(items, all, `${label}: 칸 값이 달라졌다`);
    assert.deepStrictEqual([...new Set(of('one').map(x => x.id))].sort(), expected, `${label}: 실패한 묶음의 계약만 하나씩`);
    assert.strictEqual(of('one').length, expected.length * 3);
    // 계약 하나가 견적·계산서를 차례로 묻으므로 동시 요청 수 = 동시에 묻는 계약 수
    assert.strictEqual(net.max.one, 6, `${label}: 하나씩 묻기 동시 ${net.max.one}건`);
    assert(net.warns.length === 1 && net.warns[0].includes(`${bad.length}/3번`) && net.warns[0].includes(`${expected.length}건`), `${label}: 경고 ${JSON.stringify(net.warns)}`);
    ok(true, `${label} 실패 — 그 ${expected.length}건만 하나씩(동시 6건) · 나머지는 묶음 값 · 경고 1줄`);
  }

  console.log('G-3. 공유 20초 저장');
  const forTab = (id) => { reset(); const l = net.world.links.find(x => x.salesId === id); return svc.settlementForTab({ sheetId: l.sheetId, tabName: l.tabName, role: 'admin' }); };
  expire(); use(variedWorld());
  await home();
  const board = await forTab('multi');
  ok(of('one').length === 3 && board.salesInfo.advertiserName === '가짜업체' && board.salesInfo.manager === '가짜담당',
    '묶음 뒤에 연 작업보드는 자기가 다시 묻는다(칸이 적은 묶음 줄을 저장에 쓰지 않는다 — 업체명이 비지 않는다)');
  expire(); use(variedWorld());
  await forTab('multi');                                   // 20초 저장이 채워진다
  Object.assign(net.world.contracts.multi.sales, { matched_bank_amount: 5000000 });
  net.world.contracts.multi.quotes[0].total_amount = 2500000;
  net.world.contracts.multi.inv[0].total_amount = 5000000;
  const after = (await home()).find(x => x.salesId === 'multi');
  ok(after.paidAmount === 5000000 && after.totalCost === 5500000 && after.invoice.issuedAmount === 5000000,
    '계약 매칭 직후(fresh=1) 묶음은 20초 저장을 읽지 않고 새 값을 받는다');

  console.log('G-4. 묶음 동시 상한');
  expire(); use(simpleWorld(481));
  const seven = await home();
  ok(seven.length === 481 && of('batch').length === 7 && net.max.batch === 6, `묶음 7개(481건)도 동시에는 6개까지(${net.max.batch})`);

  console.log('G-5. 인트라넷 장애 — 홈이 마지막으로 받은 값');
  const outage = () => { expire(); net.down = true; return home(); };
  const bare = (items, p) => items.map(x => ({ ...x, salesId: x.salesId.slice(p.length) }));
  // 종전(origin/main) = 하나씩 묻기만(묶음 404) → 20초 저장에 남은 마지막 값
  expire(); use(renamed('old-'), 404); await home();
  const before = bare(await outage(), 'old-');
  expire(); use(renamed('new-')); await home();
  const down1 = bare(await outage(), 'new-');
  assert.deepStrictEqual(down1, before);
  const m = down1.find(x => x.salesId === 'multi');
  ok(m.proxyDown === false && m.paidAmount === 3000000 && m.quote.totalAmount === 5000000 && m.quoteLookupFailed === true && m.invoice.issuedAmount === 2000000,
    '정상 묶음 뒤 전체 장애 = 종전과 같은 칸 값(금액·계산서 유지 · 견적은 「확인 실패」 표시)');
  assert.deepStrictEqual(bare(await outage(), 'new-'), before);
  ok(true, '장애가 이어져도 마지막 값은 지워지지 않는다');
  const boardDown = await forTab('new-multi');
  ok(boardDown.proxyDown === true && boardDown.quote === null, '홈의 기억은 홈에서만 쓴다(작업보드 조회는 읽지 않는다)');

  expire(); use(renamed('never-')); net.down = true;
  const never = await home();
  ok(never.every(x => x.proxyDown === true && x.quote === null && x.quoteLookupFailed === true && x.invoice === null && x.paidAmount === null),
    '한 번도 못 받은 계약은 장애 때 종전대로 「확인 필요」');

  const one = (items, id) => items.find(x => x.salesId === id);
  const pay = (id, n) => { net.world.contracts[id].sales.matched_bank_amount = n; };
  expire(); use(renamed('gone-')); await home();
  Object.assign(net.world.contracts['gone-multi'], { sales: null, quotes: [], inv: [] });
  expire(); await home();                                 // 정상 답 sales:null
  const removed = one(await outage(), 'gone-multi');
  ok(removed.proxyDown === true && removed.amount === null && removed.quote === null && removed.invoice === null, '없어진 계약(sales:null)은 장애 때 되살아나지 않는다');

  expire(); use(renamed('rec-')); await home(); await outage();
  net.down = false; pay('rec-multi', 4000000); expire();
  ok(one(await home(), 'rec-multi').paidAmount === 4000000, '복구되면 새 값(옛 값 아님)');
  expire(); net.batch = 404; pay('rec-multi', 4500000);
  ok(one(await home(), 'rec-multi').paidAmount === 4500000, '하나씩 묻기가 성공하면 그 답이 홈의 기억보다 먼저다');
  ok(one(await outage(), 'rec-multi').paidAmount === 4500000, '그 뒤 장애 = 더 최근에 받은 값(20초 저장)이지 더 옛 홈 기억이 아니다');

  expire(); use(renamed('late-')); pay('late-multi', 1000000); await forTab('late-multi');   // 작업보드가 먼저 읽고
  expire(); pay('late-multi', 2000000); await home();                                        // 홈이 나중에 읽었다
  ok(one(await outage(), 'late-multi').paidAmount === 2000000, '옛 20초 저장이 있어도 홈이 더 늦게 받은 값을 쓴다');

  const linked = renamed('link-');
  const without = { ...linked, links: linked.links.filter(l => l.salesId !== 'link-multi') };
  expire(); use(linked); await home(); await home('fin');   // 다른 범위 묶음은 진행 중 계약을 잊지 않는다
  ok(one(await outage(), 'link-multi').paidAmount === 3000000, '마감 보관함을 읽어도 진행 중 계약의 마지막 값은 남는다');
  expire(); use(without); await home();                     // 계약 매칭 해제
  expire(); use(linked); net.down = true;
  ok(one(await home(), 'link-multi').proxyDown === true && one(await home(), 'link-plans').proxyDown === false,
    '매칭이 해제된 계약은 기억에서 지운다(다른 계약은 남는다)');
  net.down = false;

  const SVC = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'trackB.service.js'), 'utf8');
  ok((SVC.match(/await _settlementSourcesMany\(/g) || []).length === 1 &&(SVC.match(/t\.sales_id \|\| salesId/g) || []).length === 1
    && (SVC.match(/[=:] _summarizeQuotes\(_liveQuotes\(/g) || []).length === 2, '묶음도 같은 변환·거름 함수를 쓴다(계산서 거름 한 벌)');

  Date.now = realNow; global.setTimeout = realTimeout; logger.warn = realWarn; global.fetch = realFetch;
  if (realKey === undefined) delete process.env.INTRANET_API_KEY; else process.env.INTRANET_API_KEY = realKey;
  participants.__setPoolForTest(null); svc.__setPoolForTest(null);
}

(async () => {
  await serverPart();
  await reviewPart(screenPart());
  await batchPart();
  console.log(`\nhomeSettlementColumn: ${pass} passed`);
})().catch(e => { console.error('❌', e && e.message); process.exit(1); });
