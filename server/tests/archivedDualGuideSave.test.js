'use strict';
/**
 * 결정 514 — 보관(마감)된 네이버·쿠팡 동시진행 공고는 글(리뷰가이드·특이사항·사진·구매처 유입가이드)만 고친다.
 *   · 연결 오더가 맞으면 글이 오더·인트라넷 전송 대기열까지(한 트랜잭션) · 글 외 공유 칸이 바뀌면 쓰기 0 409
 *   · 인트라넷에서 고친 글도 보관 공고에 글 칸만(결정 312 의 유일한 예외 · 그 밖의 칸 바이트 그대로)
 *   · 오더 삭제·진행 중 공고 있음 등 = 이 공고에만 저장 + 「인트라넷에는 보내지 않음」
 * 실제 접수·공고 생성·공고 수정 처리기(order.routes · campaign.routes)를 PGlite 위에서 그대로 돌린다(dualChannelCampaignAtomic 과 같은 바탕).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const runtime = require('../src/services/dualChannelRuntime.service');
const pool = require('../src/db/pool');
const shared = require('../src/services/sharedPatch.service');

const IMG = 'https://sublime-magic-production-790b.up.railway.app/api/order/guide-image/';
const product = () => ({ name: '리뷰웹 이름', option_schema_version: 2, product_mode: 'none', options: [], url: 'https://shop.example/n',
  base: { pay: 19000, count: 3, daily: 1 },
  channels: { naver: { url: 'https://shop.example/n', pay: 9000, inflow_type: 'guide', guide: { text: '네이버 검색 후 구매', images: [IMG + 'naverA'] } },
    coupang: { url: 'https://shop.example/c', pay: 10000, inflow_type: 'guide', guide: { text: '쿠팡 링크로 구매', images: [IMG + 'coupangA'] } } } });

async function setup() {
  const pg = new PGlite(); const calls = [];
  require('../src/utils/bidirSwitch')._resetBidirSwitchCacheForTest();
  const source = f => fs.readFileSync(path.resolve(__dirname, '../src', f), 'utf8');
  const cols = source('routes/order.routes.js').match(/INSERT INTO work_orders\s*\(([^)]+)\)\s*VALUES/)[1].split(',').map(x => x.trim());
  const ints = new Set(['pay_amount', 'review_fee', 'daily_count', 'recruit_count', 'source_revision', 'workboard_schema_version', 'work_round']);
  const bools = new Set(['courier_proxy', 'skip_weekends']);
  await pg.exec(`CREATE TABLE work_orders (${cols.map(k => `${k} ${ints.has(k) ? 'INTEGER' : bools.has(k) ? 'BOOLEAN' : 'TEXT'}${k === 'id' ? ' PRIMARY KEY' : ''}`).join(',')},created_at TIMESTAMPTZ DEFAULT NOW(),updated_at TIMESTAMPTZ DEFAULT NOW(),deleted_at TIMESTAMPTZ,linked_campaign_id TEXT DEFAULT '',bidir_state TEXT DEFAULT 'off',sync_version BIGINT DEFAULT 0,intranet_acked_version BIGINT DEFAULT 0,advertiser_id TEXT DEFAULT '',tab_deleted_at TIMESTAMPTZ);
 CREATE TABLE work_order_shared_snapshots(work_order_id TEXT,sync_version BIGINT,origin TEXT,op_id TEXT DEFAULT '',state JSONB,actor TEXT,created_at TIMESTAMPTZ DEFAULT NOW(),PRIMARY KEY(work_order_id,sync_version));
 CREATE TABLE shared_sync_outbox(work_order_id TEXT,sync_version BIGINT,view_scope TEXT DEFAULT 'full',status TEXT DEFAULT 'pending',attempts INT DEFAULT 0,next_at TIMESTAMPTZ DEFAULT NOW(),last_error TEXT DEFAULT '',updated_at TIMESTAMPTZ DEFAULT NOW(),UNIQUE(work_order_id,sync_version));
 CREATE TABLE app_settings(key TEXT PRIMARY KEY,value TEXT); INSERT INTO app_settings VALUES ('bidir_sync','{"in2rw":"apply","campaign_edit":"on","publish_reconcile":"on"}');`);
  const cs = source('routes/campaign.routes.js').match(/INSERT INTO recruit_campaigns\s*\(([^)]+)\)\s*VALUES/)[1].split(',').map(x => x.trim());
  const cn = new Set(['review_fee', 'sort_order', 'max_slots', 'daily_limit', 'recruit_total', 'close_buffer_min', 'hold_ttl_min', 'multi_daily_limit', 'sub_hold_ttl_min', 'repurchase_days']);
  const cb = new Set(['participation_mode', 'multi_account_mode', 'reviewer_hidden', 'skip_weekends', 'cash_receipt_required']);
  const cj = new Set(['work_detail', 'badges', 'review_type_mix', 'delivery_type_mix', 'delivery_review_fee_mix']);
  await pg.exec(`CREATE TABLE recruit_campaigns(${cs.map(k => `${k} ${cn.has(k) ? 'INTEGER' : cb.has(k) ? 'BOOLEAN' : cj.has(k) ? 'JSONB' : 'TEXT'}${k === 'id' ? ' PRIMARY KEY' : ''}`).join(',')},archived_at TIMESTAMPTZ,archived_by TEXT,created_at TIMESTAMPTZ DEFAULT NOW(),updated_at TIMESTAMPTZ DEFAULT NOW(),required_delivery_memo TEXT DEFAULT '',shipping_fee_type TEXT DEFAULT '',shipping_fee TEXT DEFAULT '',agreed_coupon TEXT DEFAULT '',published_at TIMESTAMPTZ);
 CREATE TABLE campaign_options(id SERIAL PRIMARY KEY,campaign_id TEXT,sort_order INT DEFAULT 0,status TEXT DEFAULT 'active',opt_key TEXT,product_name TEXT,unit_kind TEXT,option_url TEXT,product_url TEXT,pay_amount INT,recruit_total INT,daily_limit INT,review_type_mix JSONB,inflow_guide_html TEXT,inflow_guide_images JSONB,inflow_type TEXT,updated_at TIMESTAMPTZ);
 CREATE TABLE campaign_fee_schedules(campaign_id TEXT,effective_from DATE,review_fee INT,memo TEXT,updated_at TIMESTAMPTZ,PRIMARY KEY(campaign_id,effective_from));
 CREATE TABLE blacklist(phone TEXT,name TEXT,added_at TIMESTAMPTZ);
 CREATE TABLE campaign_reviewer_gates(campaign_id TEXT,phone8 TEXT,reviewer_name TEXT,mode TEXT,message_type TEXT,created_by TEXT,released_at TIMESTAMPTZ);`);
  const runtimeDdl = source('routes/order.routes.js').match(/async function _ensureTables\(\) \{[\s\S]*?\n\}/)[0];
  for (const match of runtimeDdl.matchAll(/pool\.query\(`(ALTER TABLE work_orders[^`]+)`\)/g)) await pg.exec(match[1]);
  const originals = { query: pool.query, connect: pool.connect };
  const query = async (s, p) => { calls.push(String(s)); return pg.query(s, p); };
  pool.query = query; pool.connect = async () => ({ query, release() {} });
  process.env.ORDER_INTAKE_KEY = 'local-archived';
  runtime.__setReadinessForTest({ settings: true, roundtrip: true });
  const orders = require('../src/routes/order.routes'); const campaigns = require('../src/routes/campaign.routes');
  const call = async (handler, body, params = {}) => {
    const res = { statusCode: 200, status(n) { this.statusCode = n; return this; }, json(b) { this.body = b; return this; }, set() { return this; }, setHeader() {} };
    let error;
    await handler({ body, params, admin: { name: 'local', role: 'admin' }, headers: { 'x-intake-key': 'local-archived' }, query: {} }, res, e => { error = e; });
    if (error) throw error; return res;
  };
  const intake = orders.stack.find(l => l.route?.path === '/intake' && l.route.methods.post).route.stack.at(-1).handle;
  const body = { title: 'local dual', source_system: 'inadd_intranet', source_review_order_id: 'source_local', source_revision: 1, idempotency_key: 'source_local:1:a',
    product_options_json: JSON.stringify([product()]), work_kind: 'review', recruit_count: 3, daily_count: 1, pay_amount: 57000, skip_weekends: false,
    purchase_channel: '네이버+쿠팡', inflow_type: 'guide', review_guide: '[리뷰등록 가이드]\n처음 가이드', special_notes: '처음 특이사항' };
  const intakeResult = await call(intake, body); assert.equal(intakeResult.statusCode, 200, JSON.stringify(intakeResult.body));
  const wo = intakeResult.body.data;
  const prefill = require('../src/utils/woCampaignPrefill.generated')._woCampaignPrefill(wo);
  const campaignBody = { ...prefill, title: 'local campaign', status: 'closed', participation_mode: true, review_type_mix: [], delivery_type_mix: [], delivery_review_fee_mix: [],
    source_work_order_id: wo.id, channel: '네이버+쿠팡', recruit_total: 3, daily_limit: 1, work_kind: 'review', required_delivery_memo: '문앞',
    work_detail: { reviewGuide: '처음 가이드', specialNotes: '처음 특이사항', reviewGuideImages: [], specialNotesImages: [], dualChannelProduct: product(), other: 'keep' } };
  const created = await call(campaigns.handlers.adminCreate, campaignBody); assert.equal(created.statusCode, 200, JSON.stringify(created.body));
  const campId = created.body.data.id;
  return { pg, calls, call, orders, campaigns, campId, body, close: async () => { pool.query = originals.query; pool.connect = originals.connect; runtime.__setReadinessForTest(null); await pg.close(); } };
}
const one = async (f, sql, p) => (await f.pg.query(sql, p)).rows[0];
const camp = f => one(f, 'SELECT * FROM recruit_campaigns WHERE id = $1', [f.campId]);
const order = f => one(f, 'SELECT * FROM work_orders');
const count = async (f, t) => Number((await one(f, `SELECT count(*)::int AS n FROM ${t}`)).n);
const archive = f => f.pg.query(`UPDATE recruit_campaigns SET archived_at = NOW(), archived_by = 'local' WHERE id = $1`, [f.campId]);
/** 화면처럼 지금 공고 값을 그대로 되돌려 보내는 저장 본문 + 바꾼 칸. */
async function editBody(f, change = {}, wdChange = {}, base = undefined) {
  const c = await camp(f);
  return { title: c.title, status: c.status, review_fee: c.review_fee, recruit_total: c.recruit_total, daily_limit: c.daily_limit, time_range: c.time_range,
    channel: '네이버+쿠팡', options: [], ...(base ? { bidir_base_sync_version: base } : {}),
    work_detail: { ...c.work_detail, ...wdChange }, ...change };
}
const snapshotOthers = c => { const wd = { ...c.work_detail }; for (const k of ['reviewGuide', 'specialNotes', 'reviewGuideImages', 'specialNotesImages']) delete wd[k];
  const dp = JSON.parse(JSON.stringify(wd.dualChannelProduct)); for (const ch of ['naver', 'coupang']) delete dp.channels[ch].guide; wd.dualChannelProduct = dp;
  const out = { ...c, work_detail: wd }; delete out.updated_at; delete out.title; return out; };

test('보관 동시진행 공고: 리뷰가이드·네이버 유입가이드만 고치면 공고·오더·전송 대기열까지 한 번에 — 그 밖의 칸은 그대로', async () => {
  const f = await setup(); try {
    await archive(f);
    const before = await camp(f); const w0 = await order(f); const outbox0 = await count(f, 'shared_sync_outbox');
    const p = JSON.parse(JSON.stringify(before.work_detail.dualChannelProduct)); p.channels.naver.guide = { text: '새 네이버 안내', images: [IMG + 'naverB'] };
    const out = await f.call(f.campaigns.handlers.adminUpdate, await editBody(f, {}, { reviewGuide: '새 리뷰가이드', dualChannelProduct: p }, Number(w0.sync_version)), { id: f.campId });
    assert.equal(out.statusCode, 200, JSON.stringify(out.body));
    assert.deepEqual(out.body.shared.archived, { mode: 'linked' });
    assert.ok(out.body.shared.changed.includes('리뷰가이드') && out.body.shared.changed.includes('네이버 유입가이드'), JSON.stringify(out.body.shared));
    const after = await camp(f); const w1 = await order(f);
    assert.equal(after.work_detail.reviewGuide, '새 리뷰가이드');
    assert.deepEqual(after.work_detail.dualChannelProduct.channels.naver.guide, { text: '새 네이버 안내', images: [IMG + 'naverB'] });
    assert.deepEqual(after.work_detail.dualChannelProduct.channels.coupang.guide, before.work_detail.dualChannelProduct.channels.coupang.guide);
    assert.deepEqual(snapshotOthers(after), snapshotOthers(before), '보관 공고의 글 외 칸은 바이트 그대로(결정 312)');
    assert.ok(String(w1.review_guide).includes('새 리뷰가이드'), w1.review_guide);
    const wp = JSON.parse(w1.product_options_json)[0];
    assert.equal(wp.channels.naver.guide.text, '새 네이버 안내'); assert.equal(wp.channels.naver.pay, 9000); assert.equal(wp.channels.coupang.url, 'https://shop.example/c');
    assert.ok(Number(w1.sync_version) > Number(w0.sync_version));
    assert.equal(await count(f, 'shared_sync_outbox'), outbox0 + 1, '인트라넷으로 보낼 거리 1건');
    // 같은 저장을 다시 보내도(손댄 칸 없음) 아무것도 안 바뀐다
    const again = await f.call(f.campaigns.handlers.adminUpdate, await editBody(f, {}, {}, Number(w1.sync_version)), { id: f.campId });
    assert.equal(again.statusCode, 200, JSON.stringify(again.body));
    assert.equal(Number((await order(f)).sync_version), Number(w1.sync_version)); assert.equal(await count(f, 'shared_sync_outbox'), outbox0 + 1);
  } finally { await f.close(); }
});

test('보관 동시진행 공고: 글 말고 인원·구매처 금액·리뷰비를 바꾸면 쓰기 0 · 409 archived_text_only', async () => {
  const f = await setup(); try {
    await archive(f);
    const tables = ['work_orders', 'recruit_campaigns', 'work_order_shared_snapshots', 'shared_sync_outbox', 'campaign_options'];
    const snap = async () => Promise.all(tables.map(t => f.pg.query(`SELECT * FROM ${t} ORDER BY 1`).then(r => r.rows)));
    const before = await snap();
    const c = await camp(f);
    const pricey = JSON.parse(JSON.stringify(c.work_detail.dualChannelProduct)); pricey.channels.naver.pay = 9500; pricey.base.pay = 19500;
    for (const [label, body] of [
      ['인원', await editBody(f, { recruit_total: 4 }, { reviewGuide: '같이 고친 가이드', dualChannelProduct: { ...c.work_detail.dualChannelProduct, base: { ...c.work_detail.dualChannelProduct.base, count: 4 } } })],
      ['구매처 금액', await editBody(f, {}, { reviewGuide: '같이 고친 가이드', dualChannelProduct: pricey })],
      ['리뷰비', await editBody(f, { review_fee: (Number(c.review_fee) || 0) + 1000 }, { reviewGuide: '같이 고친 가이드' })],
      ['구매시간', await editBody(f, { time_range: '13:00~15:00' }, { reviewGuide: '같이 고친 가이드' })],
    ]) {
      const out = await f.call(f.campaigns.handlers.adminUpdate, body, { id: f.campId });
      assert.equal(out.statusCode, 409, `${label}: ${JSON.stringify(out.body)}`);
      assert.equal(out.body.code, 'archived_text_only', label);
      assert.match(out.body.error, /글만 고칠 수 있어 저장하지 않았습니다/);
      assert.deepEqual(await snap(), before, `${label}: 쓰기 0`);
    }
  } finally { await f.close(); }
});

test('인트라넷이 고친 글 → 보관 공고에 글 칸만(결정 312 예외) · 금액만 바꾼 인트라넷 저장은 보관 공고 바이트 그대로', async () => {
  const f = await setup(); try {
    await archive(f);
    const before = await camp(f); let w = await order(f);
    const r1 = await shared.applySharedPatch({ workOrderId: w.id, mine: { special_notes: '인트라넷이 고친 특이사항' }, baseVersion: Number(w.sync_version), origin: 'intranet', actor: '인트라넷', conflictPolicy: 'last_writer' });
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.equal(r1.body.archived_campaign.id, f.campId);
    let after = await camp(f);
    assert.equal(after.work_detail.specialNotes, '인트라넷이 고친 특이사항');
    assert.deepEqual(snapshotOthers(after), snapshotOthers(before));
    // 구매처 금액만 바뀐 인트라넷 저장 — 보관 공고는 결정 312 그대로(글 외 칸 안 씀)
    w = await order(f);
    const prods = JSON.parse(w.product_options_json); prods[0].channels.naver.pay = 9900; prods[0].base.pay = 19900;
    const mid = await camp(f);
    const r2 = await shared.applySharedPatch({ workOrderId: w.id, mine: { product_options_json: JSON.stringify(prods) }, baseVersion: Number(w.sync_version), origin: 'intranet', actor: '인트라넷', conflictPolicy: 'last_writer', moneyCapable: true });
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    after = await camp(f);
    assert.equal(after.work_detail.dualChannelProduct.channels.naver.pay, 9000, '보관 공고 금액은 그대로');
    assert.deepEqual({ ...after, updated_at: null }, { ...mid, updated_at: null }, '글이 안 바뀐 저장은 보관 공고를 아예 쓰지 않는다');
    // 인트라넷이 쿠팡 유입가이드를 고치면 보관 공고의 쿠팡 가이드만
    w = await order(f);
    const p3 = JSON.parse(w.product_options_json); p3[0].channels.coupang.guide = { text: '인트라넷 쿠팡 안내', images: [] };
    const r3 = await shared.applySharedPatch({ workOrderId: w.id, mine: { product_options_json: JSON.stringify(p3) }, baseVersion: Number(w.sync_version), origin: 'intranet', actor: '인트라넷', conflictPolicy: 'last_writer', moneyCapable: true, guideCapable: true });
    assert.equal(r3.status, 200, JSON.stringify(r3.body));
    after = await camp(f);
    assert.deepEqual(after.work_detail.dualChannelProduct.channels.coupang.guide, { text: '인트라넷 쿠팡 안내', images: [] });
    assert.equal(after.work_detail.dualChannelProduct.channels.naver.pay, 9000);
  } finally { await f.close(); }
});

test('창을 연 뒤 인트라넷이 리뷰가이드를 고쳤으면 — 손대지 않은 리뷰가이드를 옛 글로 덮지 않고, 고친 특이사항만 보낸다', async () => {
  const f = await setup(); try {
    await archive(f);
    const w0 = await order(f);
    const opened = await editBody(f, {}, {}, Number(w0.sync_version));   // 창을 연 시점(옛 리뷰가이드)
    const r = await shared.applySharedPatch({ workOrderId: w0.id, mine: { review_guide: '[리뷰등록 가이드]\n인트라넷 새 가이드' }, baseVersion: Number(w0.sync_version), origin: 'intranet', actor: '인트라넷', conflictPolicy: 'last_writer' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await camp(f)).work_detail.reviewGuide, '인트라넷 새 가이드', '인트라넷 글이 보관 공고에도');
    const out = await f.call(f.campaigns.handlers.adminUpdate, { ...opened, work_detail: { ...opened.work_detail, specialNotes: '관리자가 고친 특이사항' } }, { id: f.campId });
    assert.equal(out.statusCode, 200, JSON.stringify(out.body));
    const c = await camp(f); const w = await order(f);
    assert.equal(c.work_detail.reviewGuide, '인트라넷 새 가이드'); assert.match(w.review_guide, /인트라넷 새 가이드/);
    assert.equal(c.work_detail.specialNotes, '관리자가 고친 특이사항'); assert.equal(w.special_notes, '관리자가 고친 특이사항');
    assert.deepEqual(out.body.shared.overwritten, []);
  } finally { await f.close(); }
});

test('창을 연 뒤 인트라넷이 쿠팡 금액을 바꿨어도 — 네이버 유입가이드만 고친 저장은 새 금액을 옛 금액으로 되돌리지 않는다', async () => {
  const f = await setup(); try {
    await archive(f);
    const w0 = await order(f);
    const opened = await editBody(f, {}, {}, Number(w0.sync_version));
    const prods = JSON.parse(w0.product_options_json); prods[0].channels.coupang.pay = 12000; prods[0].base.pay = 21000;
    const r = await shared.applySharedPatch({ workOrderId: w0.id, mine: { product_options_json: JSON.stringify(prods) }, baseVersion: Number(w0.sync_version), origin: 'intranet', actor: '인트라넷', conflictPolicy: 'last_writer', moneyCapable: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const p = JSON.parse(JSON.stringify(opened.work_detail.dualChannelProduct)); p.channels.naver.guide = { text: '관리자가 고친 네이버 안내', images: [] };
    const out = await f.call(f.campaigns.handlers.adminUpdate, { ...opened, work_detail: { ...opened.work_detail, dualChannelProduct: p } }, { id: f.campId });
    assert.equal(out.statusCode, 200, JSON.stringify(out.body));
    const wp = JSON.parse((await order(f)).product_options_json)[0];
    assert.equal(wp.channels.coupang.pay, 12000, '인트라넷이 바꾼 쿠팡 금액 유지'); assert.equal(wp.base.pay, 21000);
    assert.equal(wp.channels.naver.guide.text, '관리자가 고친 네이버 안내');
    const c = await camp(f);
    assert.equal(c.work_detail.dualChannelProduct.channels.naver.guide.text, '관리자가 고친 네이버 안내');
    assert.equal(c.work_detail.dualChannelProduct.channels.coupang.pay, 10000, '보관 공고 금액은 그대로(결정 312)');
  } finally { await f.close(); }
});

/** 보관 공고 글을 오더와 다르게 만든다(보관 뒤 공고에서만 고친 글 · 운영에 실제로 있는 모양). */
const diverge = (f, text) => f.pg.query(`UPDATE recruit_campaigns SET work_detail = jsonb_set(work_detail, '{reviewGuide}', to_jsonb($2::text)) WHERE id = $1`, [f.campId, text]);

test('리뷰 지적 1 — 창을 연 뒤 인트라넷이 리뷰가이드를 바꿨어도, 창에서 손대지 않은 (오더와 달랐던) 리뷰가이드로 덮지 않는다', async () => {
  const f = await setup(); try {
    await archive(f); await diverge(f, '공고에서만 고친 가이드');
    const w0 = await order(f);
    const opened = await editBody(f, {}, {}, Number(w0.sync_version));
    opened.archived_open_guides = { work_detail: JSON.parse(JSON.stringify(opened.work_detail)) };   // 화면이 연 시점 값을 돌려보낸다
    const r = await shared.applySharedPatch({ workOrderId: w0.id, mine: { review_guide: '[리뷰등록 가이드]\n인트라넷 새 가이드' }, baseVersion: Number(w0.sync_version), origin: 'intranet', actor: '인트라넷', conflictPolicy: 'last_writer' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await camp(f)).work_detail.reviewGuide, '인트라넷 새 가이드');
    const out = await f.call(f.campaigns.handlers.adminUpdate, { ...opened, work_detail: { ...opened.work_detail, specialNotes: '관리자 특이사항' } }, { id: f.campId });
    assert.equal(out.statusCode, 200, JSON.stringify(out.body));
    assert.match((await order(f)).review_guide, /인트라넷 새 가이드/, '창을 연 뒤 인트라넷이 바꾼 가이드 유지');
    assert.equal((await camp(f)).work_detail.reviewGuide, '인트라넷 새 가이드');
    assert.equal((await order(f)).special_notes, '관리자 특이사항');
  } finally { await f.close(); }
});

test('리뷰 지적 2 — 인트라넷이 금액만 바꾸면 보관 공고의 (오더와 다른) 글은 그대로 · 특이사항만 바꾸면 특이사항만', async () => {
  const f = await setup(); try {
    await archive(f); await diverge(f, '공고에서만 고친 가이드');
    let w = await order(f);
    const prods = JSON.parse(w.product_options_json); prods[0].channels.naver.pay = 9900; prods[0].base.pay = 19900;
    const r = await shared.applySharedPatch({ workOrderId: w.id, mine: { product_options_json: JSON.stringify(prods) }, baseVersion: Number(w.sync_version), origin: 'intranet', actor: '인트라넷', conflictPolicy: 'last_writer', moneyCapable: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await camp(f)).work_detail.reviewGuide, '공고에서만 고친 가이드');
    w = await order(f);
    const r2 = await shared.applySharedPatch({ workOrderId: w.id, mine: { special_notes: '인트라넷 특이사항' }, baseVersion: Number(w.sync_version), origin: 'intranet', actor: '인트라넷', conflictPolicy: 'last_writer' });
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    const c = await camp(f);
    assert.equal(c.work_detail.specialNotes, '인트라넷 특이사항'); assert.equal(c.work_detail.reviewGuide, '공고에서만 고친 가이드');
  } finally { await f.close(); }
});

test('리뷰 지적 3 — 일 진행 건수 0 과 칸 없음은 같은 값(글만 고친 저장이 「구매처 설정」으로 거절되지 않는다)', async () => {
  const f = await setup(); try {
    await archive(f);
    await f.pg.query(`UPDATE recruit_campaigns SET daily_limit = 0, work_detail = work_detail #- '{dualChannelProduct,base,daily}' WHERE id = $1`, [f.campId]);
    const c = await camp(f);
    const p = JSON.parse(JSON.stringify(c.work_detail.dualChannelProduct)); p.base.daily = 0;   // 화면(rfDualApplyToPayload)은 0 을 실어 보낸다
    const out = await f.call(f.campaigns.handlers.adminUpdate, await editBody(f, {}, { reviewGuide: '글만 고침', dualChannelProduct: p }), { id: f.campId });
    assert.equal(out.statusCode, 200, JSON.stringify(out.body));
    assert.equal((await camp(f)).work_detail.reviewGuide, '글만 고침');
  } finally { await f.close(); }
});

test('원본 오더 삭제 · 같은 오더의 진행 중 공고 있음 = 이 공고 글만 저장하고 「인트라넷에는 안 보냄」(오더·대기열 그대로)', async () => {
  for (const kind of ['order_missing', 'live_campaign']) {
    const f = await setup(); try {
      await archive(f);
      let liveId = null;
      if (kind === 'order_missing') await f.pg.query('UPDATE work_orders SET deleted_at = NOW()');
      else {
        liveId = 'camp_live_other';
        const c = await camp(f);
        await f.pg.query(`INSERT INTO recruit_campaigns (id, title, status, work_detail, source_work_order_id, channel) VALUES ($1, '재게시', 'active', $2::jsonb, $3, '네이버+쿠팡')`,
          [liveId, JSON.stringify(c.work_detail), c.source_work_order_id]);
      }
      const w0 = await order(f); const live0 = liveId ? await one(f, 'SELECT * FROM recruit_campaigns WHERE id = $1', [liveId]) : null;
      const outbox0 = await count(f, 'shared_sync_outbox');
      const out = await f.call(f.campaigns.handlers.adminUpdate, await editBody(f, {}, { reviewGuide: '여기만 고침' }), { id: f.campId });
      assert.equal(out.statusCode, 200, `${kind}: ${JSON.stringify(out.body)}`);
      assert.equal(out.body.shared.archived.mode, 'local'); assert.equal(out.body.shared.archived.reason, kind);
      assert.ok(out.body.shared.archived.reason_text);
      assert.equal((await camp(f)).work_detail.reviewGuide, '여기만 고침');
      assert.deepEqual(await order(f), w0, `${kind}: 오더 그대로`);
      assert.equal(await count(f, 'shared_sync_outbox'), outbox0);
      if (liveId) assert.deepEqual(await one(f, 'SELECT * FROM recruit_campaigns WHERE id = $1', [liveId]), live0, '진행 중 공고 그대로');
    } finally { await f.close(); }
  }
});

test('공고 창 열기(관리자 상세)는 보관 동시진행 공고에 archivedGuide 를 준다 · 살아 있는 동시진행 공고가 오더와 못 맞추면 500 대신 409', async () => {
  const f = await setup(); try {
    const svc = require('../src/services/archivedDualGuide.service');
    assert.equal(await svc.describeForEditor(pool, await camp(f)), null, '보관 전 = 없음(종전 연결 화면)');
    await archive(f);
    const w = await order(f);
    assert.deepEqual(await svc.describeForEditor(pool, await camp(f)), { mode: 'linked', sync_version: Number(w.sync_version), work_order_id: w.id });
    await f.pg.query(`UPDATE app_settings SET value = '{"in2rw":"apply","campaign_edit":"off"}' WHERE key = 'bidir_sync'`);
    require('../src/utils/bidirSwitch')._resetBidirSwitchCacheForTest();
    const d = await svc.describeForEditor(pool, await camp(f));
    assert.equal(d.mode, 'local'); assert.equal(d.reason, 'switch_off');
  } finally { await f.close(); }
  const g = await setup(); try {
    await g.pg.query('UPDATE work_orders SET deleted_at = NOW()');
    const out = await g.call(g.campaigns.handlers.adminUpdate, await editBody(g, {}, { reviewGuide: '살아 있는 공고' }), { id: g.campId });
    assert.equal(out.statusCode, 409, JSON.stringify(out.body)); assert.equal(out.body.code, 'dual_shared_inactive');
  } finally { await g.close(); }
});
