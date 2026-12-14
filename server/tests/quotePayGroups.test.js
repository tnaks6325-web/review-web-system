/**
 * quotePayGroups.test.js — 인트라넷 견적서용 「인당 결제금액 묶음」 회귀가드.
 *   GET /api/order/quote-pay-groups?quote_id=&sales_id=  (X-Intake-Key · 읽기 전용 · 개인정보 0)
 *
 * 고정하는 것:
 *   §1 라우트 — 키 미설정 503 · 틀린 키 401 · 주소(쿼리)의 키는 안 받음 · quote_id/sales_id 둘 다 없으면 400
 *   §2 탭 찾기 — quote_id 우선 · 없으면 sales_id 대체 · 둘 다 없으면 linked:false
 *   §3 묶음 — (상품 × 금액) · 두 탭 합산 · 상품·금액 오름차순 · '12,400원' 파싱 · 금액 없음 = missing(묶음 제외)
 *   §4 채워진 줄 전부(제출·입금 여부 무관) · 빈 슬롯 제외
 *   §5 작업보드 표시값 — 결제금액/상품 셀 편집(col:*) 이 물리값을 이긴다 · 물리행(manual) 앵커 편집 승격
 *   §6 응답에 이름·연락처·계좌·주문번호·시트 id 없음 · SELECT 만(쓰기·외부 호출 0)
 *
 * 로컬 스텁 pool 만 쓴다(운영 DB 접속 0). 실행: node tests/quotePayGroups.test.js
 */
'use strict';
const assert = require('assert');
const path = require('path');

let pass = 0, fail = 0;
async function ta(name, fn) {
  try { await fn(); console.log('  ✓ ' + name); pass++; }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.stack || e)); fail++; }
}
const SRC = p => path.join(__dirname, '..', 'src', p);
const svc = require(SRC('services/trackB.service'));
const router = require(SRC('routes/order.routes'));

// ── 스텁 pool ─────────────────────────────────────────────────────────────
// links: [{ id, sheetId, tabName, quote_id, sales_id }]  parts: { 'sheet|tab': [campaign_participants 행] }  edits: { 'sheet|tab': [participant_edits 행] }
function makePool({ links = [], parts = {}, edits = {}, workOrders = [], breakPending = false } = {}) {
  const q = [];
  return {
    q,
    async query(sql, params) {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      q.push({ s, params });
      if (/^\s*(INSERT|UPDATE|DELETE)/i.test(s)) throw new Error('읽기 전용 위반: ' + s);
      if (/FROM work_orders/.test(s)) {   // 결정 489 — 「접수 전 작업 N건」(읽기 전용 COUNT) · 견적 → 계약 순서
        if (breakPending) throw new Error('work_orders 조회 고장(시험)');
        assert.ok(/COUNT\(\*\)/.test(s) && /deleted_at IS NULL/.test(s) && /status IN \('submitted','revision'\)/.test(s) && /COALESCE\(linked_tab_name,''\) = ''/.test(s), '접수 전 판정 조건');
        const col = /WHERE quote_id = \$1/.test(s) ? 'quote_id' : 'sales_id';
        const n = workOrders.filter(w => w[col] === params[0] && !w.deleted && ['submitted', 'revision'].includes(w.status) && !w.tab).length;
        return { rows: [{ n }] };
      }
      if (/FROM trackb_settlement_links/.test(s)) {
        const byQuote = /quote_id = \$1/.test(s);
        const rows = links.filter(l => (byQuote ? l.quote_id === params[0] : l.sales_id === params[0]))
          .map(l => ({ sheetId: l.sheetId, tabName: l.tabName }));
        return { rows };
      }
      if (/FROM campaign_participants/.test(s)) return { rows: (parts[params[0] + '|' + params[1]] || []).map(r => ({ ...r })) };
      if (/FROM participant_edits/.test(s)) return { rows: (edits[params[0] + '|' + params[1]] || []).map(r => ({ ...r })) };
      return { rows: [] };
    },
  };
}
// 채워진 줄(주문 붙음 + 개인정보 칸 가득) — 응답에 새면 안 되는 값은 전부 'PII-' 접두
let _id = 0;
function person({ amount, product, submitted = false, paid = false, rowJson, productName = null, orderId = null } = {}) {
  _id++;
  const rj = { 결제금액: amount, ...(product !== undefined ? { 상품: product } : {}), ...(rowJson || {}) };
  if (amount === undefined) delete rj.결제금액;
  return {
    id: _id, seq: _id + 1, name: 'PII-이름' + _id, recipient: 'PII-수취인' + _id, phone8: '1234' + String(1000 + _id),
    round: null, option: null, product: productName, submitted, paid, submittedAt: null, startDate: '2026-12-01',
    source: 'order', order_submission_id: orderId || ('PII-ORDER-' + _id), identity_key: 'PII-ident-' + _id,
    row_json: { ...rj, 이름: 'PII-이름' + _id, 계좌: 'PII-계좌' + _id, 주소: 'PII-주소' + _id },
  };
}
function emptySlot() {
  _id++;
  return { id: _id, seq: _id + 1, name: '', recipient: '', phone8: '', round: null, option: null, product: null, submitted: false,
    paid: false, submittedAt: null, startDate: null, source: 'sheet', order_submission_id: null, identity_key: null, row_json: { 결제금액: '99,000' } };
}

(async () => {
  console.log('quotePayGroups');

  await ta('§1 라우트 — 헤더 키만 · 503/401/400', async () => {
    const layer = router.stack.find(l => l.route && l.route.path === '/quote-pay-groups');
    assert(layer, '/quote-pay-groups 라우트가 있어야 한다');
    assert(layer.route.methods.get, 'GET');
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;
    const call = async (headers, query = {}) => {
      const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
      await handler({ headers, query }, res, e => { throw e; });
      return res;
    };
    const saved = process.env.ORDER_INTAKE_KEY;
    try {
      delete process.env.ORDER_INTAKE_KEY;
      assert.strictEqual((await call({ 'x-intake-key': 'k' }, { quote_id: 'q1' })).code, 503);
      process.env.ORDER_INTAKE_KEY = 'secret-key';
      assert.strictEqual((await call({ 'x-intake-key': 'wrong' }, { quote_id: 'q1' })).code, 401);
      assert.strictEqual((await call({}, { quote_id: 'q1' })).code, 401, '키 없음');
      assert.strictEqual((await call({}, { quote_id: 'q1', intakeKey: 'secret-key', key: 'secret-key' })).code, 401, '주소(쿼리)의 키는 받지 않는다');
      // 올바른 키 + 인자 없음 → 400 (DB 를 부르지 않는다)
      svc.__setPoolForTest(makePool());
      assert.strictEqual((await call({ 'x-intake-key': 'secret-key' }, {})).code, 400);
      // 올바른 키 + 스텁 DB → 200 · 연결 없음
      const ok = await call({ 'x-intake-key': 'secret-key' }, { quote_id: 'q-none' });
      assert.strictEqual(ok.code, 200);
      assert.deepStrictEqual(ok.body, { ok: true, linked: false, tabs: [], groups: [], pendingOrders: 0 });
    } finally {
      svc.__setPoolForTest(null);
      if (saved === undefined) delete process.env.ORDER_INTAKE_KEY; else process.env.ORDER_INTAKE_KEY = saved;
    }
  });

  await ta('§2 탭 찾기 — quote_id 우선 · sales_id 대체 · 없으면 linked:false', async () => {
    const links = [
      { sheetId: 'S1', tabName: 'A탭', quote_id: 'Q1', sales_id: 'SALE1' },
      { sheetId: 'S2', tabName: 'B탭', quote_id: 'Q9', sales_id: 'SALE2' },
    ];
    const parts = { 'S1|A탭': [person({ amount: '10,000' })], 'S2|B탭': [person({ amount: '20,000' })] };
    svc.__setPoolForTest(makePool({ links, parts }));
    try {
      const byQuote = await svc.quotePayGroups({ quoteId: 'Q1', salesId: 'SALE2' });   // quote 가 맞으면 sales 는 무시
      assert.deepStrictEqual(byQuote.tabs.map(t => t.tabName), ['A탭']);
      assert.deepStrictEqual(byQuote.groups, [{ product: '', amount: 10000, count: 1 }]);
      const bySales = await svc.quotePayGroups({ quoteId: 'Q-없음', salesId: 'SALE2' });   // quote 못 찾으면 sales 로
      assert.deepStrictEqual(bySales.tabs.map(t => t.tabName), ['B탭']);
      assert.deepStrictEqual(bySales.groups, [{ product: '', amount: 20000, count: 1 }]);
      const noSales = await svc.quotePayGroups({ quoteId: 'Q-없음' });
      assert.deepStrictEqual(noSales, { ok: true, linked: false, tabs: [], groups: [], pendingOrders: 0 });
      const none = await svc.quotePayGroups({ quoteId: 'Q-없음', salesId: 'SALE-없음' });
      assert.deepStrictEqual(none, { ok: true, linked: false, tabs: [], groups: [], pendingOrders: 0 });
    } finally { svc.__setPoolForTest(null); }
  });

  await ta('§3·§4 묶음 — 100명 예시 · 두 탭 합산 · 상품 분리 · 정렬 · 제출/입금 무관 · 빈 슬롯 제외', async () => {
    const mk = (n, o) => Array.from({ length: n }, (_, i) => person({ ...o, submitted: i % 2 === 0, paid: i % 3 === 0 }));
    const tab1 = [...mk(50, { amount: '10,000', product: 'A상품' }), ...mk(20, { amount: '10,000원', product: 'B상품' }), emptySlot(), emptySlot()];
    const tab2 = [...mk(20, { amount: '12000', product: 'A상품' }), ...mk(10, { amount: ' 12,500 원 ', product: 'A상품' }),
      ...mk(3, { amount: undefined, product: 'A상품' }), ...mk(2, { amount: '-', product: 'A상품' }), ...mk(1, { amount: '0원', product: 'A상품' })];
    const links = [{ sheetId: 'S1', tabName: '탭1', quote_id: 'Q1' }, { sheetId: 'S2', tabName: '탭2', quote_id: 'Q1' }];
    const pool = makePool({ links, parts: { 'S1|탭1': tab1, 'S2|탭2': tab2 } });
    svc.__setPoolForTest(pool);
    try {
      const r = await svc.quotePayGroups({ quoteId: 'Q1' });
      assert.strictEqual(r.ok, true); assert.strictEqual(r.linked, true);
      assert.deepStrictEqual(r.tabs, [
        { tabName: '탭1', people: 70, withAmount: 70, missing: 0 },
        { tabName: '탭2', people: 36, withAmount: 30, missing: 6 },
      ]);
      assert.deepStrictEqual(r.groups, [
        { product: 'A상품', amount: 10000, count: 50 },
        { product: 'A상품', amount: 12000, count: 20 },
        { product: 'A상품', amount: 12500, count: 10 },
        { product: 'B상품', amount: 10000, count: 20 },
      ]);
      assert(pool.q.every(x => /^SELECT/i.test(x.s)), 'SELECT 만 쓴다');
    } finally { svc.__setPoolForTest(null); }
  });

  await ta('§3 상품 없는 작업 — 같은 금액은 한 줄(product "") · 같은 탭 100명 예시 70/20/10', async () => {
    const rows = [
      ...Array.from({ length: 70 }, () => person({ amount: '10,000' })),
      ...Array.from({ length: 20 }, () => person({ amount: '12,000원' })),
      ...Array.from({ length: 10 }, () => person({ amount: '12500' })),
    ];
    svc.__setPoolForTest(makePool({ links: [{ sheetId: 'S', tabName: 'T', quote_id: 'Q' }], parts: { 'S|T': rows } }));
    try {
      const r = await svc.quotePayGroups({ quoteId: 'Q' });
      assert.deepStrictEqual(r.groups, [
        { product: '', amount: 10000, count: 70 }, { product: '', amount: 12000, count: 20 }, { product: '', amount: 12500, count: 10 },
      ]);
      assert.deepStrictEqual(r.tabs, [{ tabName: 'T', people: 100, withAmount: 100, missing: 0 }]);
    } finally { svc.__setPoolForTest(null); }
  });

  await ta('§5 작업보드 표시값 — 셀 편집(col:결제금액·col:상품)이 물리값을 이긴다', async () => {
    const a = person({ amount: '10,000', product: 'A상품', orderId: 'ORD-A' });
    const b = person({ amount: '10,000', product: 'A상품', orderId: 'ORD-B' });
    const c = person({ amount: undefined, product: 'A상품', orderId: 'ORD-C' });          // 물리 금액 없음 → 편집으로 채움
    const d = person({ amount: '10,000', product: 'A상품', orderId: 'ORD-D' });          // 편집으로 지워도 다른 후보 칸이 없으니 missing
    const e = person({ amount: '10,000', productName: 'PN상품', orderId: 'ORD-E' });     // 「상품」 칸 없음 → product_name
    delete e.row_json['상품'];
    const f = person({ amount: '10,000', orderId: 'ORD-F' });                             // 물리행(manual) 앵커로 둔 편집이 주문 앵커 승격 뒤에도 보임
    const edits = [
      { anchor_type: 'order', anchor_value: 'ORD-B', field: 'col:결제금액', kind: 'text', value_bool: null, value_text: '12,400원' },
      { anchor_type: 'order', anchor_value: 'ORD-B', field: 'col:상품', kind: 'text', value_bool: null, value_text: 'B상품' },
      { anchor_type: 'order', anchor_value: 'ORD-C', field: 'col:결제금액', kind: 'text', value_bool: null, value_text: '8,000' },
      { anchor_type: 'order', anchor_value: 'ORD-D', field: 'col:결제금액', kind: 'text', value_bool: null, value_text: '' },
      { anchor_type: 'order', anchor_value: 'ORD-E', field: 'product_name', kind: 'text', value_bool: null, value_text: 'PN편집' },
      { anchor_type: 'manual', anchor_value: String(f.id), field: 'col:결제금액', kind: 'text', value_bool: null, value_text: '15,000' },
    ];
    svc.__setPoolForTest(makePool({
      links: [{ sheetId: 'S', tabName: 'T', quote_id: 'Q' }],
      parts: { 'S|T': [a, b, c, d, e, f] }, edits: { 'S|T': edits },
    }));
    try {
      const r = await svc.quotePayGroups({ quoteId: 'Q' });
      assert.deepStrictEqual(r.tabs, [{ tabName: 'T', people: 6, withAmount: 5, missing: 1 }]);
      assert.deepStrictEqual(r.groups, [
        { product: '', amount: 15000, count: 1 },           // f (상품 칸 없음 · product_name 없음)
        { product: 'A상품', amount: 8000, count: 1 },        // c
        { product: 'A상품', amount: 10000, count: 1 },       // a
        { product: 'B상품', amount: 12400, count: 1 },       // b (편집값이 물리 10,000 을 이김)
        { product: 'PN편집', amount: 10000, count: 1 },      // e (product_name 편집)
      ]);
    } finally { svc.__setPoolForTest(null); }
  });

  await ta('§6 응답에 개인정보·주문번호·시트 id 없음', async () => {
    const rows = [person({ amount: '10,000', product: 'A상품' }), person({ amount: undefined, product: 'A상품' })];
    svc.__setPoolForTest(makePool({ links: [{ sheetId: 'SHEET-SECRET-ID', tabName: 'T', quote_id: 'Q' }], parts: { 'SHEET-SECRET-ID|T': rows } }));
    try {
      const r = await svc.quotePayGroups({ quoteId: 'Q' });
      const text = JSON.stringify(r);
      for (const bad of ['PII-', 'SHEET-SECRET-ID', 'phone', 'name', 'account', 'address', 'order', '1234100']) {
        assert(!text.includes(bad), '응답에 새면 안 됨: ' + bad);
      }
      assert.deepStrictEqual(Object.keys(r).sort(), ['groups', 'linked', 'ok', 'pendingOrders', 'tabs']);
      assert.deepStrictEqual(Object.keys(r.tabs[0]).sort(), ['missing', 'people', 'tabName', 'withAmount']);
      assert.deepStrictEqual(Object.keys(r.groups[0]).sort(), ['amount', 'count', 'product']);
    } finally { svc.__setPoolForTest(null); }
  });

  await ta('§7 접수 전 작업 N건(결정 489) — 연결 없음 + 접수 전 오더 → linked:false · pendingOrders:N (견적 우선 → 계약)', async () => {
    const wo = [
      { quote_id: 'Q7', sales_id: 'S7', status: 'submitted', tab: '' }, { quote_id: 'Q7', sales_id: 'S7', status: 'revision', tab: '' },
      { quote_id: 'Q7', sales_id: 'S7', status: 'submitted', tab: '접수된탭' },   // 탭 있음 = 접수 뒤
      { quote_id: 'Q7', sales_id: 'S7', status: 'submitted', tab: '', deleted: true },   // 삭제
      { quote_id: 'Q7', sales_id: 'S7', status: 'reviewing', tab: '' },   // 접수 뒤 상태
      { quote_id: 'Q-other', sales_id: 'S7', status: 'submitted', tab: '' },   // 같은 계약의 다른 견적
    ];
    svc.__setPoolForTest(makePool({ workOrders: wo }));
    try {
      assert.deepStrictEqual(await svc.quotePayGroups({ quoteId: 'Q7' }), { ok: true, linked: false, tabs: [], groups: [], pendingOrders: 2 });
      // 견적으로 못 찾으면 계약으로(첫 키에서 찾으면 그 키)
      assert.strictEqual((await svc.quotePayGroups({ quoteId: 'Q-없음', salesId: 'S7' })).pendingOrders, 3);
      assert.strictEqual((await svc.quotePayGroups({ quoteId: 'Q7', salesId: 'S7' })).pendingOrders, 2, '견적에서 찾으면 계약은 안 본다');
    } finally { svc.__setPoolForTest(null); }
  });

  await ta('§7 연결이 있어도 접수 전 작업 수를 함께 준다(묶음·탭은 종전 그대로)', async () => {
    svc.__setPoolForTest(makePool({
      links: [{ sheetId: 'S1', tabName: 'A탭', quote_id: 'Q1', sales_id: 'SALE1' }],
      parts: { 'S1|A탭': [person({ amount: '10,000' })] },
      workOrders: [{ quote_id: 'Q1', sales_id: 'SALE1', status: 'submitted', tab: '' }],
    }));
    try {
      const r = await svc.quotePayGroups({ quoteId: 'Q1' });
      assert.strictEqual(r.linked, true); assert.strictEqual(r.pendingOrders, 1);
      assert.deepStrictEqual(r.groups, [{ product: '', amount: 10000, count: 1 }]);
      assert.deepStrictEqual(r.tabs.map(t => t.tabName), ['A탭']);
    } finally { svc.__setPoolForTest(null); }
  });

  await ta('§7 접수 전 작업 수를 못 읽어도 불러오기는 종전대로 · 칸을 싣지 않는다(0 으로 꾸미지 않는다)', async () => {
    svc.__setPoolForTest(makePool({
      links: [{ sheetId: 'S1', tabName: 'A탭', quote_id: 'Q1' }], parts: { 'S1|A탭': [person({ amount: '10,000' })] }, breakPending: true,
    }));
    try {
      const r = await svc.quotePayGroups({ quoteId: 'Q1' });
      assert.strictEqual(r.linked, true); assert.ok(!('pendingOrders' in r), '못 읽었는데 칸이 있다');
      assert.deepStrictEqual(await svc.quotePayGroups({ quoteId: 'Q-없음' }), { ok: true, linked: false, tabs: [], groups: [] });
    } finally { svc.__setPoolForTest(null); }
  });

  console.log(`\n  ${pass} passed, ${fail} failed\n`);
  if (fail) process.exit(1);
})();
