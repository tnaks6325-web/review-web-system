'use strict';

// 2026-12-14 신고 — 「실배송 / 빈박스 혼합인데 리뷰비 구분이 안 됨」(쿠팡 레브_비트록신정 10건).
// 인트라넷 오더에는 기본리뷰비 한 칸뿐이라 혼합 오더의 공고 폼이 빈 금액으로 열리고, 공고 폼은 별표(필수)인데 두 칸을 비운 채 저장돼
// 실배송·빈박스가 전부 한 칸 리뷰비로 입금됐다. 이 가드는 ① 접수가 유형별 리뷰비를 받아 두고 ② 발행 프리필이 공고 폼으로 옮기고
// ③ 접수된(공고가 정본인) 오더는 이 칸을 조용히 버리지 않고 거절하며 ④ 옛 인트라넷(칸 없음)은 종전대로 접수되는 것을 **실제 핸들러**로 고정한다.
// 운영 DB·외부 주소에는 연결하지 않는다(메모리 PGlite).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { PGlite } = require('@electric-sql/pglite');

process.env.JWT_SECRET = 'fee-mix-intake-test-secret';
process.env.ORDER_INTAKE_KEY = 'fee-mix-intake-test';
delete process.env.BIDIR_HARD_OFF;

async function main() {
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE work_orders (
      id TEXT PRIMARY KEY, source_review_order_id TEXT NOT NULL DEFAULT '', work_manager TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'reviewing', deleted_at TIMESTAMPTZ, linked_campaign_id TEXT NOT NULL DEFAULT '',
      sync_version BIGINT NOT NULL DEFAULT 0, intranet_acked_version BIGINT NOT NULL DEFAULT 0,
      source_revision INTEGER NOT NULL DEFAULT 0, intake_idempotency_key TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), created_by TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), workboard_schema_version SMALLINT NOT NULL DEFAULT 1,
      work_series_id TEXT NOT NULL DEFAULT '', work_round INTEGER NOT NULL DEFAULT 1,
      title TEXT NOT NULL DEFAULT '', start_date DATE, product_option TEXT NOT NULL DEFAULT '', product_options_json TEXT NOT NULL DEFAULT '[]',
      pay_amount INTEGER NOT NULL DEFAULT 0, review_fee INTEGER NOT NULL DEFAULT 0, daily_count INTEGER NOT NULL DEFAULT 0,
      daily_count_text TEXT NOT NULL DEFAULT '', product_distribution_mode TEXT NOT NULL DEFAULT 'balanced', purchase_channel TEXT NOT NULL DEFAULT '',
      purchase_time TEXT NOT NULL DEFAULT '', inflow_keyword TEXT NOT NULL DEFAULT '', inflow_type TEXT NOT NULL DEFAULT '', inflow_guide TEXT NOT NULL DEFAULT '',
      guide_images TEXT NOT NULL DEFAULT '', thumbnail_url TEXT NOT NULL DEFAULT '', required_delivery_memo TEXT NOT NULL DEFAULT '', shipping_fee_type TEXT NOT NULL DEFAULT '', shipping_fee TEXT NOT NULL DEFAULT '', agreed_coupon TEXT NOT NULL DEFAULT '',
      delivery_type TEXT NOT NULL DEFAULT '', courier_proxy BOOLEAN NOT NULL DEFAULT FALSE, review_type TEXT NOT NULL DEFAULT '',
      delivery_type_mix TEXT NOT NULL DEFAULT '', recall_courier TEXT NOT NULL DEFAULT '', recall_product TEXT NOT NULL DEFAULT '',
      review_type_mix JSONB NOT NULL DEFAULT '[]', recruit_count INTEGER NOT NULL DEFAULT 0, review_guide TEXT NOT NULL DEFAULT '',
      special_notes TEXT NOT NULL DEFAULT '', product_url TEXT NOT NULL DEFAULT '', work_sheet_url TEXT NOT NULL DEFAULT '', goods_cost_type TEXT NOT NULL DEFAULT '',
      manager_name TEXT NOT NULL DEFAULT '', skip_weekends BOOLEAN, holidays TEXT, work_kind TEXT NOT NULL DEFAULT 'review', memo_log JSONB NOT NULL DEFAULT '[]',
      intranet_advertiser_name TEXT NOT NULL DEFAULT '', intranet_advertiser_contact TEXT NOT NULL DEFAULT '',
      intranet_advertiser_business_number TEXT NOT NULL DEFAULT '', sales_id TEXT NOT NULL DEFAULT '', quote_id TEXT NOT NULL DEFAULT '',
      contract_number TEXT NOT NULL DEFAULT '', intranet_advertiser_id TEXT NOT NULL DEFAULT '', purchase_channel_custom BOOLEAN NOT NULL DEFAULT FALSE,
      linked_tab_sheet_id TEXT NOT NULL DEFAULT '', linked_tab_name TEXT NOT NULL DEFAULT '', linked_tab_gid TEXT NOT NULL DEFAULT '',
      bidir_state TEXT NOT NULL DEFAULT 'off'
    );
    CREATE TABLE recruit_campaigns (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', source_work_order_id TEXT NOT NULL DEFAULT '', linked_sheet_id TEXT NOT NULL DEFAULT '', linked_tab_name TEXT NOT NULL DEFAULT '', archived_at TIMESTAMPTZ, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
    CREATE TABLE work_order_shared_snapshots (
      work_order_id TEXT NOT NULL, sync_version BIGINT NOT NULL, origin TEXT NOT NULL, op_id TEXT NOT NULL DEFAULT '',
      state JSONB NOT NULL, actor TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (work_order_id, sync_version)
    );
    CREATE TABLE shared_sync_outbox (
      id BIGSERIAL PRIMARY KEY, work_order_id TEXT NOT NULL, sync_version BIGINT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', attempts INT NOT NULL DEFAULT 0, next_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_error TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (work_order_id, sync_version)
    );
    CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE trackb_tab_finished (sheet_id TEXT NOT NULL, tab_name TEXT NOT NULL, tab_gid TEXT NOT NULL DEFAULT '',
      finished_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), finished_by TEXT NOT NULL DEFAULT '', deleted_at TIMESTAMPTZ);
    CREATE TABLE trackb_work_order_links (work_order_id TEXT NOT NULL, sheet_id TEXT NOT NULL, tab_name TEXT NOT NULL,
      deleted_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
  `);
  await db.exec(fs.readFileSync(path.join(__dirname, '..', 'migrations/206_shared_sync_outbox_scope.sql'), 'utf8'));
  await db.exec(fs.readFileSync(path.join(__dirname, '..', 'migrations/240_work_order_delivery_review_fee_mix.sql'), 'utf8'));
  await db.query(`INSERT INTO app_settings(key,value) VALUES ('bidir_sync', $1)`, [JSON.stringify({ in2rw: 'apply', push: 'on' })]);
  // ── 실제 pool 자리에 PGlite 를 끼운다. 트랜잭션은 BEGIN~COMMIT/ROLLBACK 동안 한 줄로 세운다(한 세션 PGlite 라
  //    두 트랜잭션이 섞이지 않게). 트랜잭션 밖 조회는 기다리지 않는다(종전 하네스와 같다).
  const pool = require('../src/db/pool');
  const dbQuery = db.query.bind(db);
  let txTail = Promise.resolve();
  const makeClient = () => {
    let release = null;
    return {
      async query(sql, params) {
        const s = String(sql).trim().toUpperCase();
        if (s === 'BEGIN') {
          let done; const gate = new Promise(r => { done = r; });
          const prev = txTail; txTail = prev.then(() => gate);
          await prev; release = done;
        }
        try { return await dbQuery(sql, params); }
        finally {
          if ((s === 'COMMIT' || s === 'ROLLBACK') && release) { const r = release; release = null; r(); }
        }
      },
      release() { if (release) { const r = release; release = null; r(); } },
    };
  };
  pool.query = async (sql, params) => {
    if (/CREATE TABLE|ALTER TABLE|CREATE INDEX|CREATE UNIQUE INDEX/.test(String(sql))) return { rows: [] };
    return dbQuery(sql, params);
  };
  pool.connect = async () => makeClient();

  const switchReader = require('../src/utils/bidirSwitch');
  switchReader._resetBidirSwitchCacheForTest();
  const orderRouter = require('../src/routes/order.routes');
  const routeOf = (p, m) => (orderRouter.stack || []).find(l => l.route && l.route.path === p && l.route.methods[m]).route.stack.at(-1).handle;
  const intakeHandler = routeOf('/intake', 'post');
  const sourceHandler = routeOf('/intake/source/:sourceReviewOrderId', 'put');
  const response = () => ({ code: 200, body: null, status(n) { this.code = n; return this; }, json(v) { this.body = v; return this; } });
  const run = async (handler, req) => { const res = response(); await handler({ headers: { 'x-intake-key': 'fee-mix-intake-test' }, params: {}, query: {}, ...req }, res, e => { throw e; }); return res; };
  const row = async id => (await db.query('SELECT * FROM work_orders WHERE id=$1', [id])).rows[0];
  const failures = [];
  const section = async (name, fn) => {
    try { await fn(); console.log(`✓ ${name}`); }
    catch (e) { failures.push(name); console.error(`✗ ${name}\n  ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n  ') : e}`); }
  };

  const REAL0_EMPTY1000 = [{ type: 'real', reviewFee: 0 }, { type: 'empty', reviewFee: 1000 }];
  let n = 0;
  const intakeBody = (extra = {}) => {
    n += 1;
    return { title: `혼합 리뷰비 ${n}`, recruit_count: 10, daily_count: 2, requester_name: '가짜 AE',
      source_review_order_id: `ro_fee_${n}`, source_revision: 1, idempotency_key: `fee_key_${n}`, workboard_schema_version: 1,
      delivery_type: '혼합(실배송 5건, 빈박스 5건)', delivery_type_mix: [{ type: 'real', quantity: 5 }, { type: 'empty', quantity: 5 }],
      review_fee: 0, ...extra };
  };
  const editBody = (r, rev, extra = {}) => ({
    source_system: 'inadd_intranet', source_review_order_id: r.source_review_order_id, source_revision: rev,
    idempotency_key: `fee_edit_${r.id}_${rev}`, workboard_schema_version: 1, work_series_id: '', work_round: 1,
    title: r.title, start_date: r.start_date, product_option: r.product_option, product_options_json: r.product_options_json,
    pay_amount: r.pay_amount, review_fee: r.review_fee, daily_count: r.daily_count, daily_count_text: r.daily_count_text,
    product_distribution_mode: r.product_distribution_mode, purchase_channel: r.purchase_channel, purchase_time: r.purchase_time,
    inflow_keyword: r.inflow_keyword, inflow_type: r.inflow_type, inflow_guide: r.inflow_guide, guide_images: [],
    thumbnail_url: r.thumbnail_url, required_delivery_memo: r.required_delivery_memo,
    delivery_type: '혼합(실배송 5건, 빈박스 5건)', delivery_type_mix: [{ type: 'real', quantity: 5 }, { type: 'empty', quantity: 5 }],
    courier_proxy: r.courier_proxy, review_type: r.review_type, review_type_mix: r.review_type_mix, recruit_count: r.recruit_count,
    review_guide: r.review_guide, special_notes: r.special_notes, product_url: r.product_url, work_sheet_url: r.work_sheet_url,
    goods_cost_type: r.goods_cost_type, manager_name: r.manager_name, skip_weekends: r.skip_weekends, holidays: [], work_kind: r.work_kind,
    ...extra,
  });
  const feeOf = r => (typeof r.delivery_review_fee_mix === 'string' ? JSON.parse(r.delivery_review_fee_mix) : r.delivery_review_fee_mix);

  await section('1) 접수 — 혼합 + 유형별 리뷰비 → 그대로 저장(0원도 값)', async () => {
    const res = await run(intakeHandler, { body: intakeBody({ delivery_review_fee_mix: REAL0_EMPTY1000 }) });
    assert.equal(res.code, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(feeOf(await row(res.body.data.id)), REAL0_EMPTY1000);
  });

  await section('2) 접수 — 옛 인트라넷(칸 안 보냄)은 종전대로 접수(빈 배열) — 배포 순서 무관', async () => {
    const res = await run(intakeHandler, { body: intakeBody() });
    assert.equal(res.code, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(feeOf(await row(res.body.data.id)), []);
  });

  await section('3) 접수 — 혼합인데 한 유형만·빈 값·음수는 400(조용히 빈 배열로 접어 0원이 되지 않는다) · 행 0건', async () => {
    const before = Number((await db.query('SELECT COUNT(*)::int c FROM work_orders')).rows[0].c);
    for (const bad of [[{ type: 'real', reviewFee: 0 }], [{ type: 'real', reviewFee: 0 }, { type: 'empty', reviewFee: '' }], [{ type: 'real', reviewFee: 0 }, { type: 'empty', reviewFee: -5 }], 'not-json']) {
      const res = await run(intakeHandler, { body: intakeBody({ delivery_review_fee_mix: bad }) });
      assert.equal(res.code, 400, JSON.stringify(bad) + ' → ' + JSON.stringify(res.body));
      assert.equal(res.body.code, 'delivery_fee_mix_invalid');
    }
    assert.equal(Number((await db.query('SELECT COUNT(*)::int c FROM work_orders')).rows[0].c), before, '거절된 접수는 저장 0건');
  });

  await section('4) 접수 — 혼합이 아니면 보낸 값이 있어도 비운다(옛 값이 다음 오더로 번지지 않게) · 거절도 안 한다', async () => {
    const res = await run(intakeHandler, { body: intakeBody({ delivery_type: '빈박스', delivery_type_mix: undefined, delivery_review_fee_mix: REAL0_EMPTY1000 }) });
    assert.equal(res.code, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(feeOf(await row(res.body.data.id)), []);
  });

  await section('5) 수정(접수 전) — 금액 변경 반영 · 안 보내면 유지 · 혼합 해제하면 비움 · 깨진 값은 400', async () => {
    const created = await run(intakeHandler, { body: intakeBody({ delivery_review_fee_mix: REAL0_EMPTY1000 }) });
    const id = created.body.data.id;
    let r = await row(id);
    const NEW = [{ type: 'real', reviewFee: 500 }, { type: 'empty', reviewFee: 1500 }];
    let res = await run(sourceHandler, { params: { sourceReviewOrderId: r.source_review_order_id }, body: editBody(r, 2, { delivery_review_fee_mix: NEW }) });
    assert.equal(res.code, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(feeOf(await row(id)), NEW, '금액 변경이 저장된다');
    r = await row(id);
    res = await run(sourceHandler, { params: { sourceReviewOrderId: r.source_review_order_id }, body: editBody(r, 3, { title: '이름만 바꿈' }) });
    assert.equal(res.code, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(feeOf(await row(id)), NEW, '칸을 안 보낸 저장(옛 창)은 유지한다 — 조용히 지우지 않는다');
    r = await row(id);
    res = await run(sourceHandler, { params: { sourceReviewOrderId: r.source_review_order_id }, body: editBody(r, 4, { delivery_review_fee_mix: [{ type: 'real', reviewFee: 1 }] }) });
    assert.equal(res.code, 400, JSON.stringify(res.body));
    assert.deepStrictEqual(feeOf(await row(id)), NEW, '거절되면 값은 그대로');
    r = await row(id);
    res = await run(sourceHandler, { params: { sourceReviewOrderId: r.source_review_order_id }, body: editBody(r, 4, { delivery_type: '빈박스', delivery_type_mix: [], delivery_review_fee_mix: [] }) });
    assert.equal(res.code, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(feeOf(await row(id)), [], '혼합이 아니게 바뀌면 비운다');
  });

  await section('6) ★ 접수된(공고 연결) 오더 — 금액이 바뀐 저장은 409 로 말하고 아무것도 안 쓴다 · 같은 값 재전송은 통과', async () => {
    const created = await run(intakeHandler, { body: intakeBody({ delivery_review_fee_mix: REAL0_EMPTY1000 }) });
    const id = created.body.data.id;
    await db.query(`UPDATE work_orders SET linked_campaign_id='camp-locked-1' WHERE id=$1`, [id]);
    let r = await row(id);
    const before = JSON.stringify(r);
    let res = await run(sourceHandler, { params: { sourceReviewOrderId: r.source_review_order_id }, body: editBody(r, 2, { delivery_review_fee_mix: [{ type: 'real', reviewFee: 700 }, { type: 'empty', reviewFee: 700 }] }) });
    assert.equal(res.code, 409, JSON.stringify(res.body));
    assert.ok((res.body.blocked_fields || []).includes('delivery_review_fee_mix'), JSON.stringify(res.body));
    assert.match(res.body.error, /유형별 리뷰비/, '사람이 읽는 이름으로 말한다');
    assert.equal(JSON.stringify(await row(id)), before, '거절된 저장은 아무 칸도 바꾸지 않는다');
    res = await run(sourceHandler, { params: { sourceReviewOrderId: r.source_review_order_id }, body: editBody(r, 2, { delivery_review_fee_mix: REAL0_EMPTY1000, special_notes: '안내 문구만 수정' }) });
    assert.equal(res.code, 200, '같은 값 + 접수 뒤에도 고치는 칸만 바뀐 저장은 통과: ' + JSON.stringify(res.body));
    assert.deepStrictEqual(feeOf(await row(id)), REAL0_EMPTY1000);
  });

  await section('7) ★ 양방향으로 연결된 오더 — 공유 저장은 이 칸을 못 읽어 200 인데 버려졌을 자리 → 409 · 안 보낸 옛 창·같은 값은 통과', async () => {
    const created = await run(intakeHandler, { body: intakeBody({ delivery_review_fee_mix: REAL0_EMPTY1000 }) });
    const id = created.body.data.id;
    await db.query(`UPDATE work_orders SET bidir_state='on', sync_version=5, intranet_acked_version=5, linked_campaign_id='camp-bidir-1' WHERE id=$1`, [id]);
    switchReader._resetBidirSwitchCacheForTest();
    const r = await row(id);
    const bidir = { base_sync_version: 5 };
    const res = await run(sourceHandler, { params: { sourceReviewOrderId: r.source_review_order_id }, body: editBody(r, 2, { bidir, delivery_review_fee_mix: [{ type: 'real', reviewFee: 9 }, { type: 'empty', reviewFee: 9 }] }) });
    assert.equal(res.code, 409, JSON.stringify(res.body));
    assert.equal(res.body.code, 'delivery_fee_mix_locked');
    assert.match(res.body.error, /모집공고에서 고쳐/);
    assert.deepStrictEqual(feeOf(await row(id)), REAL0_EMPTY1000, '값은 그대로');
    const same = await run(sourceHandler, { params: { sourceReviewOrderId: r.source_review_order_id }, body: editBody(r, 2, { bidir, delivery_review_fee_mix: REAL0_EMPTY1000, idempotency_key: 'k-same' }) });
    assert.notEqual(same.body && same.body.code, 'delivery_fee_mix_locked', '같은 값 재전송은 이 거절에 걸리지 않는다: ' + JSON.stringify(same.body));
    const legacy = await run(sourceHandler, { params: { sourceReviewOrderId: r.source_review_order_id }, body: editBody(r, 2, { bidir, idempotency_key: 'k-legacy' }) });
    assert.notEqual(legacy.body && legacy.body.code, 'delivery_fee_mix_locked', '칸을 안 보낸 옛 창은 이 거절에 걸리지 않는다: ' + JSON.stringify(legacy.body));
  });

  await section('8) 발행 프리필 — 오더의 유형별 리뷰비가 공고 폼 입력으로 넘어간다(서버 사본 = 화면 사본)', async () => {
    const { _woCampaignPrefill } = require('../src/utils/woCampaignPrefill.generated');
    const created = await run(intakeHandler, { body: intakeBody({ delivery_review_fee_mix: REAL0_EMPTY1000 }) });
    const order = JSON.parse(JSON.stringify(await row(created.body.data.id)));
    const pf = _woCampaignPrefill(order);
    assert.deepStrictEqual(pf.delivery_review_fee_mix, REAL0_EMPTY1000);
    assert.deepStrictEqual(pf.delivery_type_mix, order.delivery_type_mix, '배송 조합과 같이 넘어간다');
    const noFee = _woCampaignPrefill(JSON.parse(JSON.stringify(await row((await run(intakeHandler, { body: intakeBody() })).body.data.id))));
    assert.ok(!noFee.delivery_review_fee_mix || noFee.delivery_review_fee_mix.length === 0, '옛 오더(칸 없음)는 종전대로 빈 칸');
  });

  await section('9) 배선 — 마이그레이션 · REQUIRED_SCHEMA · 공유 칸이 아님(공고가 정본) · 접수 뒤 수정 허용 목록에 없음', async () => {
    const mig = fs.readFileSync(path.join(__dirname, '..', 'migrations/240_work_order_delivery_review_fee_mix.sql'), 'utf8');
    assert.match(mig, /ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS delivery_review_fee_mix JSONB NOT NULL DEFAULT '\[\]'::jsonb/);
    assert.ok(!/UPDATE |DELETE |DROP /i.test(mig.replace(/--.*$/gm, '')), '추가만 · 백필 0');
    const idx = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
    assert.match(idx, /\['work_orders', 'delivery_review_fee_mix'\]/);
    const { SHARED_FIELDS } = require('../src/utils/sharedFields');
    assert.ok(!SHARED_FIELDS.some(f => f.key === 'delivery_review_fee_mix'),
      '양방향 공유 칸에 넣지 않는다 — 넣으면 인트라넷에서 금액을 고치는 순간 진행 중 공고 금액이 바뀐다(완화 금지)');
    const src = fs.readFileSync(path.join(__dirname, '..', 'src/routes/order.routes.js'), 'utf8');
    const afterAccept = src.slice(src.indexOf('const SOURCE_EDIT_AFTER_ACCEPT = ['), src.indexOf('];', src.indexOf('const SOURCE_EDIT_AFTER_ACCEPT = [')));
    assert.ok(!/delivery_review_fee_mix/.test(afterAccept), '접수 뒤 수정 허용 목록에 넣지 않는다(공고가 정본)');
  });

  await db.close();
  if (failures.length) throw new Error(`실패 ${failures.length}갈래: ${failures.join(' / ')}`);
  console.log('deliveryFeeMixIntake: all cases passed');
}

main().catch(err => { console.error(err); process.exitCode = 1; });
