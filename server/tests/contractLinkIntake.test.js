'use strict';
/**
 * 회귀가드 — 인트라넷 「계약만 잇기」 (결정 524)
 *   POST /api/order/intake/source/:id/contract-link — 진짜 라우터 핸들러 + PGlite(작업오더 표 · 054 정산 연결 표 그대로).
 * 실행: node tests/contractLinkIntake.test.js (로컬 가짜 DB 만)
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');

const ROOT = path.join(__dirname, '..');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.ORDER_INTAKE_KEY = 'test-intake-key';
const pool = require(path.join(ROOT, 'src/db/pool.js'));
const router = require(path.join(ROOT, 'src/routes/order.routes.js'));
const layer = (router.stack || []).find(l => l.route && l.route.path === '/intake/source/:sourceReviewOrderId/contract-link' && l.route.methods.post);
assert.ok(layer, 'POST /intake/source/:sourceReviewOrderId/contract-link 라우트 없음');
const handler = layer.route.stack[layer.route.stack.length - 1].handle;

const BODY = { sales_id: 'sale-A', quote_id: 'q-A', contract_number: 'C-A', intranet_advertiser_id: 'adv-1', intranet_advertiser_name: '가짜상사' };

async function world(order = {}, { breakLinks = false } = {}) {
  const db = new PGlite();
  await db.exec(fs.readFileSync(path.join(ROOT, 'migrations', '054_trackb_settlement.sql'), 'utf8'));
  await db.exec(`CREATE TABLE work_orders (id TEXT PRIMARY KEY, source_review_order_id TEXT, title TEXT, created_by TEXT, start_date DATE, created_at TIMESTAMPTZ DEFAULT NOW(),
    recruit_count INT, source_revision INT, sync_version INT, deleted_at TIMESTAMPTZ, updated_at TIMESTAMPTZ,
    sales_id TEXT DEFAULT '', quote_id TEXT DEFAULT '', contract_number TEXT DEFAULT '',
    intranet_advertiser_id TEXT DEFAULT '', intranet_advertiser_name TEXT DEFAULT '', intranet_advertiser_contact TEXT DEFAULT '', intranet_advertiser_business_number TEXT DEFAULT '',
    linked_tab_sheet_id TEXT, linked_tab_name TEXT)`);
  const o = { id: 'wo_1', source_review_order_id: 'ro_1', title: '가짜 작업 10건', recruit_count: 10, source_revision: 3, sync_version: 7, sales_id: '', contract_number: '',
    intranet_advertiser_name: '', deleted_at: null, linked_tab_sheet_id: 'S1', linked_tab_name: ' 작업A ', ...order };
  const keys = Object.keys(o);
  await db.query(`INSERT INTO work_orders (${keys.join(',')}) VALUES (${keys.map((_, i) => '$' + (i + 1)).join(',')})`, keys.map(k => o[k]));
  const q = async (sql, params) => {
    if (breakLinks && /trackb_settlement_links/.test(sql)) throw new Error('연결 표 고장(시험)');
    // 서버 시작 때의 표 만들기(_ensureTables)는 이 시험의 대상이 아니다
    if (/^\s*(CREATE|ALTER)\s/i.test(String(sql))) return { rows: [], rowCount: 0 };
    const r = await db.query(sql, params || []);
    return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
  };
  pool.query = q;
  // ★ 진짜 pg 의 빌린 연결에도 connect 가 있다(부르면 던진다) — 이것이 빠진 흉내 때문에 실제 DB 에서만 연결이 실패했다(2026-12-23)
  pool.connect = async () => ({ query: q, release() {}, connect: async () => { throw new Error('Client has already been connected. You cannot reuse a client.'); } });
  return {
    db,
    order: async () => (await db.query('SELECT * FROM work_orders')).rows[0],
    links: async () => (await db.query('SELECT * FROM trackb_settlement_links WHERE deleted_at IS NULL')).rows,
    call: async (body = BODY, { key = 'test-intake-key', id = 'ro_1' } = {}) => {
      const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
      await handler({ body, params: { sourceReviewOrderId: id }, headers: key ? { 'x-intake-key': key } : {} }, res, e => { throw e; });
      return res;
    },
  };
}

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); console.log('  ✓ ' + name); pass += 1; } catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.stack || e)); fail += 1; }
}

(async () => {
  await t('작업오더와 정산 연결이 함께 이어진다 · 작업 내용·번호는 그대로 · 탭 이름 공백도 그대로', async () => {
    const w = await world(), before = await w.order(), res = await w.call(), after = await w.order(), links = await w.links();
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.settlement_link, 'linked');
    assert.deepStrictEqual([after.sales_id, after.quote_id, after.contract_number, after.intranet_advertiser_name], ['sale-A', 'q-A', 'C-A', '가짜상사']);
    for (const k of ['title', 'recruit_count', 'source_revision', 'sync_version', 'linked_tab_name']) assert.strictEqual(after[k], before[k], k);
    assert.deepStrictEqual(links.map(l => [l.sheet_id, l.tab_name, l.sales_id]), [['S1', ' 작업A ', 'sale-A']]);
  });
  await t('같은 요청을 다시 보내도 한 줄 그대로(멱등)', async () => {
    const w = await world(); await w.call(); const res = await w.call();
    assert.strictEqual(res.statusCode, 200); assert.strictEqual(res.body.already, true); assert.strictEqual(res.body.settlement_link, 'already');
    assert.strictEqual((await w.links()).length, 1);
  });
  await t('오더에 다른 계약이 있으면 409 · 아무것도 안 바뀐다', async () => {
    const w = await world({ sales_id: 'sale-OLD', contract_number: 'C-OLD' }), res = await w.call();
    assert.strictEqual(res.statusCode, 409); assert.strictEqual(res.body.code, 'order_has_contract'); assert.match(res.body.error, /C-OLD/);
    assert.strictEqual((await w.order()).sales_id, 'sale-OLD'); assert.strictEqual((await w.links()).length, 0);
  });
  await t('작업보드에 사람이 이은 다른 계약이 있으면 409 · 작업오더도 되돌린다(반쪽 금지)', async () => {
    const w = await world();
    await w.db.query(`INSERT INTO trackb_settlement_links (sheet_id,tab_name,sales_id,linked_by) VALUES ('S1',' 작업A ','sale-H','사람')`);
    const res = await w.call();
    assert.strictEqual(res.statusCode, 409); assert.strictEqual(res.body.code, 'tab_has_contract');
    assert.strictEqual((await w.order()).sales_id, ''); assert.deepStrictEqual((await w.links()).map(l => l.sales_id), ['sale-H']);
  });
  await t('정산 연결이 실패하면 성공이라고 답하지 않고 작업오더도 되돌린다', async () => {
    const w = await world({}, { breakLinks: true }), res = await w.call();
    assert.strictEqual(res.statusCode, 502); assert.strictEqual(res.body.ok, false); assert.strictEqual((await w.order()).sales_id, '');
  });
  await t('이미 있는 광고주 이름은 덮지 않는다', async () => {
    const w = await world({ intranet_advertiser_name: '원래업체' }); await w.call();
    assert.strictEqual((await w.order()).intranet_advertiser_name, '원래업체');
  });
  await t('오더에 이미 있던 견적·계약번호는 정산 연결에도 같은 값으로 들어간다(요청에 없어도 비우지 않는다)', async () => {
    const w = await world({ quote_id: 'q-OLD', contract_number: 'C-OLD' }), res = await w.call({ sales_id: 'sale-A' });
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual((await w.links()).map(l => [l.sales_id, l.quote_id, l.contract_number]), [['sale-A', 'q-OLD', 'C-OLD']]);
  });
  const OLD = { sales_id: 'sale-OLD', quote_id: 'q-OLD', contract_number: 'C-OLD', intranet_advertiser_name: '원래업체' };
  const autoLink = (w, sale = 'sale-OLD', by = '자동(작업오더)') => w.db.query(`INSERT INTO trackb_settlement_links (sheet_id,tab_name,sales_id,quote_id,contract_number,linked_by) VALUES ('S1',' 작업A ',$1,'q-OLD','C-OLD',$2)`, [sale, by]);
  await t('인트라넷이 「삭제된 계약」이라고 알려 준 그 계약이면 새 계약으로 바꾼다 · 견적·계약번호도 새 값 · 작업 내용은 그대로', async () => {
    for (const linked of [true, false]) {
      const w = await world(OLD); if (linked) await autoLink(w);
      const before = await w.order(), res = await w.call({ ...BODY, replaces_sales_id: 'sale-OLD' }), after = await w.order();
      assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body)); assert.strictEqual(res.body.settlement_link, linked ? 'relinked' : 'linked');
      assert.deepStrictEqual([after.sales_id, after.quote_id, after.contract_number, after.intranet_advertiser_name], ['sale-A', 'q-A', 'C-A', '원래업체']);
      for (const k of ['title', 'recruit_count', 'source_revision', 'sync_version']) assert.strictEqual(after[k], before[k], k);
      assert.deepStrictEqual((await w.links()).map(l => [l.sales_id, l.quote_id, l.contract_number]), [['sale-A', 'q-A', 'C-A']]);
      const again = await w.call({ ...BODY, replaces_sales_id: 'sale-OLD' }); assert.strictEqual(again.statusCode, 200); assert.strictEqual((await w.links()).length, 1);
    }
  });
  await t('삭제됐다고 알려 준 계약과 지금 붙은 계약이 다르면 409 · 사람이 이은 연결도 덮지 않고 되돌린다', async () => {
    const a = await world(OLD), ra = await a.call({ ...BODY, replaces_sales_id: 'sale-ELSE' });
    assert.strictEqual(ra.statusCode, 409); assert.strictEqual((await a.order()).sales_id, 'sale-OLD');
    const b = await world(OLD); await autoLink(b, 'sale-OLD', '사람'); const rb = await b.call({ ...BODY, replaces_sales_id: 'sale-OLD' });
    assert.strictEqual(rb.statusCode, 409); assert.strictEqual((await b.order()).contract_number, 'C-OLD'); assert.deepStrictEqual((await b.links()).map(l => l.sales_id), ['sale-OLD']);
  });
  await t('접수 전(작업보드 없음)이면 오더 칸만 채우고 pending', async () => {
    const w = await world({ linked_tab_sheet_id: '', linked_tab_name: '' }), res = await w.call();
    assert.strictEqual(res.statusCode, 200); assert.strictEqual(res.body.settlement_link, 'pending');
    assert.strictEqual((await w.order()).sales_id, 'sale-A'); assert.strictEqual((await w.links()).length, 0);
  });
  await t('삭제된 오더 · 없는 오더 404, 계약 없음 400, 키 틀림 401', async () => {
    assert.strictEqual((await (await world({ deleted_at: '2026-12-01' })).call()).statusCode, 404);
    const w = await world();
    assert.strictEqual((await w.call(BODY, { id: 'ro_x' })).statusCode, 404);
    assert.strictEqual((await w.call({ ...BODY, sales_id: '' })).statusCode, 400);
    assert.strictEqual((await w.call(BODY, { key: 'nope' })).statusCode, 401);
    assert.strictEqual((await w.call({ ...BODY, intakeKey: 'test-intake-key' }, { key: '' })).statusCode, 401);   // 본문 키는 받지 않는다
    assert.strictEqual((await w.order()).sales_id, '');
  });
  console.log(`\n${pass} pass / ${fail} fail`);
  process.exit(fail ? 1 : 0);
})();
