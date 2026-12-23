'use strict';
/**
 * 회귀가드 — 인트라넷 원본 수정이 오더의 계약을 바꾸면 정산 연결도 따라간다 (결정 489 · T2).
 *   PUT /api/order/intake/source/:id  — **진짜 라우터 핸들러** + 작업오더 표는 스텁 + 정산 연결 표는 PGlite(054 그대로).
 *
 * 고정하는 것:
 *   ① 계약 후속 매칭(잠긴 오더 · 부분 수정)  → 응답 settlement_link='linked' + 연결 표에 「자동(작업오더)」 한 줄
 *   ② 사람이 만든 연결이 있으면                → 'kept_existing' · 연결 표 한 글자도 안 바뀜 · 저장은 200
 *   ③ 자동 연결이 이전 계약이면 (Q4 가)        → 'relinked' · 활성 1개
 *   ④ 계약이 안 바뀐 저장                      → settlement_link 없음 · 연결 표 접근 0 (경고 로그 흔들기 금지)
 *   ⑤ 접수 전(탭 없음)                         → 아무것도 안 함(접수 때 붙는다)
 *   ⑥ 전체 저장 길(잠기지 않은 오더 + 탭 있음)  → 같은 함수로 연결
 *   ⑦ 연결 표가 깨져 있어도 저장은 200(fail-soft) + 'failed'
 *   ⑧ 세 저장 길(부분·전체·양방향)이 모두 같은 함수를 부른다(사본 금지)
 * 실행: node tests/settlementAutoLinkIntake.test.js (로컬 가짜 DB 만)
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');

const ROOT = path.join(__dirname, '..');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.ORDER_INTAKE_KEY = 'test-intake-key';

const pool = require(path.join(ROOT, 'src/db/pool.js'));
const quotaService = require(path.join(ROOT, 'src/services/linkedRecruitQuota.service.js'));
const { pickWorkManager } = require(path.join(ROOT, 'src/utils/workManager.js'));
const { workKindForStore } = require(path.join(ROOT, 'src/utils/workKind.js'));
quotaService.assertWorkOrderQuota = async () => null;
quotaService.syncWorkOrderRecruitTotal = async () => null;

const orderRouter = require(path.join(ROOT, 'src/routes/order.routes.js'));
const layer = (orderRouter.stack || []).find(l => l.route && l.route.path === '/intake/source/:sourceReviewOrderId' && l.route.methods.put);
assert.ok(layer, 'PUT /intake/source/:sourceReviewOrderId 라우트 없음');
const handler = layer.route.stack[layer.route.stack.length - 1].handle;

const SALES_NEW = 'sales-NEW', SALES_OLD = 'sales-OLD';
const BODY = {
  intakeKey: 'test-intake-key', source_review_order_id: 'ro_abc123', source_revision: 2, idempotency_key: 'ro_abc123:2',
  title: '8/19(네이버)좋은상황 상황버섯진액 10포 300건 실배송', start_date: '2026-08-19', manager_name: '김수만', work_manager: '박세희',
  product_option: '10포', pay_amount: 29000, review_fee: 0, daily_count: 10, daily_count_text: '10', purchase_channel: '네이버',
  purchase_time: '09:00 ~ 18:00', inflow_keyword: '상황버섯진액', inflow_type: '검색', inflow_guide: '검색 후 구매', delivery_type: '실배송',
  review_type: '포토', recruit_count: 300, review_guide: '직접 사용 후 작성', special_notes: '', product_url: 'https://smartstore.naver.com/x',
  work_sheet_url: '', goods_cost_type: '계산서', work_kind: '리뷰체험단',
  sales_id: SALES_NEW, contract_number: 'C-NEW', quote_id: 'q-new',
  intranet_advertiser_id: 'adv-1', intranet_advertiser_name: '주식회사 어니스트캄', intranet_advertiser_contact: '010-0000-0000', intranet_advertiser_business_number: '000-00-00000',
};
function baseOrder(extra) {
  return Object.assign({
    id: 'wo_0e8d6598058f', source_review_order_id: 'ro_abc123', source_revision: 1, intake_idempotency_key: 'ro_abc123:1',
    status: 'reviewing', deleted_at: null, linked_campaign_id: 'camp_1', advertiser_id: null,
    title: BODY.title, start_date: new Date(2026, 7, 19), manager_name: BODY.manager_name, work_manager: pickWorkManager(BODY),
    product_option: BODY.product_option, product_options_json: '', product_distribution_mode: 'balanced', pay_amount: BODY.pay_amount, review_fee: 0,
    daily_count: BODY.daily_count, daily_count_text: BODY.daily_count_text, purchase_channel: BODY.purchase_channel, purchase_time: BODY.purchase_time,
    inflow_keyword: BODY.inflow_keyword, inflow_type: BODY.inflow_type, inflow_guide: BODY.inflow_guide, guide_images: '',
    delivery_type: '실배송', courier_proxy: false, review_type: BODY.review_type, review_type_mix: [], recruit_count: BODY.recruit_count,
    review_guide: BODY.review_guide, special_notes: '', product_url: BODY.product_url, work_sheet_url: '', goods_cost_type: BODY.goods_cost_type,
    skip_weekends: null, holidays: null, work_kind: workKindForStore(BODY.work_kind),
    sales_id: '', contract_number: '', quote_id: '',
    linked_tab_sheet_id: 'S1', linked_tab_name: '작업A',          // 접수된 작업(탭 있음)
  }, extra || {});
}

async function makeLinkDb() {
  const db = new PGlite();
  await db.exec(fs.readFileSync(path.join(ROOT, 'migrations', '054_trackb_settlement.sql'), 'utf8'));
  return db;
}
async function call(order, body, { db, breakLinks = false } = {}) {
  const linkSql = [], all = [];
  // 저장 뒤의 작업오더 행 = 저장 전 행 + 이 요청의 계약 칸(스텁이 DB 대신 한다)
  const after = Object.assign({}, order, { source_revision: 2, sales_id: body.sales_id, contract_number: body.contract_number, quote_id: body.quote_id });
  let saved = false;
  const q = async (sql, params) => {
    const s = String(sql);
    all.push(s.replace(/\s+/g, ' ').trim() + (params && params.length ? ' ' + JSON.stringify(params) : ''));
    if (/FROM work_orders WHERE id = \$1$/.test(s.trim()) && /linked_tab_sheet_id/.test(s)) return { rows: [saved ? after : order].map(r => ({ ...r })) };   // 저장 직후 행 다시 읽기
    if (/SELECT \* FROM work_orders WHERE (?:source_review_order_id|id = \$1 FOR UPDATE)/.test(s)) return { rows: [Object.assign({}, order)] };
    if (/UPDATE work_orders SET/.test(s)) { saved = true; return { rows: [Object.assign({}, after)] }; }
    if (/trackb_settlement_links|^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)/i.test(s)) {
      linkSql.push(s.replace(/\s+/g, ' ').trim());
      if (breakLinks && /trackb_settlement_links/.test(s)) throw new Error('연결 표 고장(시험)');
      const r = await db.query(s, params || []);
      return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
    }
    return { rows: [] };
  };
  pool.query = q;
  // ★ 진짜 pg 의 빌린 연결에도 connect 가 있고, 이미 이어진 뒤 부르면 던진다 — 흉내에서 빠져 있어 운영 후속 매칭 2건이 모두 실패했다(2026-12-17 · 결정 524)
  pool.connect = async () => ({ query: q, release() {}, connect: async () => { throw new Error('Client has already been connected. You cannot reuse a client.'); } });
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await handler({ body, params: { sourceReviewOrderId: body.source_review_order_id }, headers: {} }, res, err => { throw err; });
  return { res, linkSql, all };
}
const links = async db => (await db.query('SELECT * FROM trackb_settlement_links ORDER BY id')).rows;

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); console.log('  ✓ ' + name); pass += 1; }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.stack || e)); fail += 1; }
}

(async () => {
  console.log('\n원본 수정 → 정산 연결 따라가기 (결정 489)');

  await t('① 계약 후속 매칭 → settlement_link=linked · 연결 표에 자동(작업오더) 한 줄', async () => {
    const db = await makeLinkDb();
    const { res } = await call(baseOrder(), BODY, { db });
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.contract_only, true);
    assert.strictEqual(res.body.settlement_link, 'linked');
    const r = await links(db);
    assert.strictEqual(r.length, 1);
    assert.deepStrictEqual([r[0].sheet_id, r[0].tab_name, r[0].sales_id, r[0].quote_id, r[0].contract_number, r[0].linked_by],
      ['S1', '작업A', SALES_NEW, 'q-new', 'C-NEW', '자동(작업오더)']);
  });

  await t('② 사람이 만든 연결이 있으면 안 덮는다 — kept_existing · 저장은 200', async () => {
    const db = await makeLinkDb();
    await db.query(`INSERT INTO trackb_settlement_links (sheet_id,tab_name,sales_id,quote_id,contract_number,linked_by) VALUES ('S1','작업A','${SALES_OLD}','q-h','C-H','이만수')`);
    const before = JSON.stringify(await links(db));
    const { res } = await call(baseOrder({ sales_id: SALES_OLD }), BODY, { db });
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.settlement_link, 'kept_existing');
    assert.strictEqual(JSON.stringify(await links(db)), before, '사람 연결은 한 글자도 안 바뀐다');
  });

  await t('③ 자동 연결이 이 오더의 이전 계약이면 새 계약으로 따라 바뀐다 (Q4 가) — relinked · 활성 1개', async () => {
    const db = await makeLinkDb();
    await db.query(`INSERT INTO trackb_settlement_links (sheet_id,tab_name,sales_id,linked_by) VALUES ('S1','작업A','${SALES_OLD}','자동(작업오더)')`);
    const { res } = await call(baseOrder({ sales_id: SALES_OLD, contract_number: 'C-OLD' }), BODY, { db });
    assert.strictEqual(res.body.settlement_link, 'relinked');
    const active = (await links(db)).filter(x => !x.deleted_at);
    assert.strictEqual(active.length, 1);
    assert.strictEqual(active[0].sales_id, SALES_NEW);
  });

  await t('③b 자동 연결이어도 이 오더의 이전 계약이 아니면(다른 계약) 안 바꾼다', async () => {
    const db = await makeLinkDb();
    await db.query(`INSERT INTO trackb_settlement_links (sheet_id,tab_name,sales_id,linked_by) VALUES ('S1','작업A','sales-OTHER','자동(작업오더)')`);
    const { res } = await call(baseOrder({ sales_id: SALES_OLD }), BODY, { db });
    assert.strictEqual(res.body.settlement_link, 'kept_existing');
    assert.strictEqual((await links(db))[0].sales_id, 'sales-OTHER');
  });

  await t('④ 계약이 안 바뀐 저장은 settlement_link 없음 · 연결 표 접근 0', async () => {
    const db = await makeLinkDb();
    const same = baseOrder({ sales_id: SALES_NEW, contract_number: 'C-NEW', quote_id: 'q-new' });
    const { res, linkSql } = await call(same, BODY, { db });
    assert.strictEqual(res.statusCode, 200);
    assert.ok(!('settlement_link' in res.body), JSON.stringify(res.body));
    assert.strictEqual(linkSql.filter(x => /trackb_settlement_links/.test(x)).length, 0);
  });

  await t('⑤ 접수 전(탭 없음) 오더는 아무것도 안 한다', async () => {
    const db = await makeLinkDb();
    const { res, linkSql } = await call(baseOrder({ linked_tab_sheet_id: null, linked_tab_name: null }), BODY, { db });
    assert.strictEqual(res.statusCode, 200);
    assert.ok(!('settlement_link' in res.body));
    assert.strictEqual(linkSql.filter(x => /trackb_settlement_links/.test(x)).length, 0, '연결 표 접근 0');
    assert.strictEqual((await links(db)).length, 0);
  });

  await t('⑥ 전체 저장 길(잠기지 않음 + 탭 있음)도 같은 함수로 연결한다', async () => {
    const db = await makeLinkDb();
    const { res, } = await call(baseOrder({ linked_campaign_id: '', advertiser_id: null }), Object.assign({}, BODY, { title: '내용까지 바꾼 원본 수정' }), { db });
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
    assert.ok(!res.body.contract_only);
    assert.strictEqual(res.body.settlement_link, 'linked');
    assert.strictEqual((await links(db)).length, 1);
  });

  await t('⑦ 연결 표가 깨져 있어도 저장은 200 · settlement_link=failed (fail-soft)', async () => {
    const db = await makeLinkDb();
    const { res } = await call(baseOrder(), BODY, { db, breakLinks: true });
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.ok, true);
    assert.strictEqual(res.body.settlement_link, 'failed');
  });

  await t('⑨ 같은 오더의 연결 보장은 줄을 선다 — 오더별 잠금을 잡은 **뒤에** 저장된 행을 읽는다(겹친 두 수정이 옛 계약을 되살리지 않게)', async () => {
    const db = await makeLinkDb();
    const { res, all } = await call(baseOrder(), BODY, { db });
    assert.strictEqual(res.body.settlement_link, 'linked');
    const iUpd = all.findIndex(x => /^UPDATE work_orders SET/.test(x));
    const iLock = all.findIndex((x, i) => i > iUpd && /pg_advisory_xact_lock.*settlement_link/.test(x));   // 저장 트랜잭션의 잠금이 아니라 연결 보장 전용 잠금
    const iRead = all.findIndex(x => /^SELECT sales_id, quote_id, contract_number, linked_tab_sheet_id/.test(x));
    assert.ok(iLock >= 0, '오더별 잠금을 안 잡는다');
    assert.ok(iRead > iLock, '잠금보다 먼저 행을 읽는다(옛 값으로 덮을 수 있다)');
    const iLink = all.findIndex(x => /trackb_settlement_links/.test(x));
    assert.ok(iLink > iRead, '연결 쓰기는 읽은 뒤');
  });

  await t('⑧ 세 저장 길(부분·전체·양방향)이 모두 같은 함수를 부른다 · 연결 표 SQL 사본은 order.routes 에 없다', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/routes/order.routes.js'), 'utf8');
    assert.strictEqual((src.match(/async function _settlementLinkAfterSourceEdit\(/g) || []).length, 1);
    for (const reason of ['source_partial', 'source_full', 'source_bidir']) {
      assert.ok(new RegExp(`_settlementLinkAfterSourceEdit\\(current, '${reason}'\\)`).test(src), `${reason} 길이 연결 보장을 안 부른다`);
    }
    assert.ok(!/INSERT INTO trackb_settlement_links|UPDATE trackb_settlement_links/.test(src), 'order.routes 에 연결 규칙 사본(SQL)이 생겼다');
  });

  console.log(`\nsettlementAutoLinkIntake: ${pass} 통과 / ${fail} 실패\n`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
