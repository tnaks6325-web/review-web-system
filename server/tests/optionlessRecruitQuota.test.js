'use strict';
// ★ 결정 488 — 옵션 행이 0건인 공고(상품 모드 none: 리뷰·영수증·예약·Q&A)는 오더→공고 모집 인원 맞추기에서 막지 않는다.
//   막아야 할 것(옵션이 있어야 하는데 활성 0 · 모드 불명)은 종전대로 거절한다. 실제 SQL = PGlite.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { PGlite } = require('@electric-sql/pglite');
const serviceDir = path.join(__dirname, '../src/services');
const S = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

function load(name, pool, injected = {}) {
  const filename = path.join(serviceDir, name + '.service.js');
  const realRequire = createRequire(filename), mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module: mod, exports: mod.exports, process, console, Buffer, URL, setTimeout, clearTimeout,
    require(id) {
      if (id === '../db/pool') return pool;
      if (id === '../utils/logger') return { logger: { info() {}, warn() {}, error() {} } };
      if (Object.hasOwn(injected, id)) return injected[id];
      return realRequire(id);
    },
  }, { filename });
  return mod.exports;
}
const PRODUCT = (mode, options) => JSON.stringify([{ name: '매장', product_mode: mode, ...(options ? { options } : {}), base: { pay: 0, count: 3 } }]);

async function fixture({ withProductColumn = true } = {}) {
  const pg = new PGlite();
  await pg.exec(`
    CREATE TABLE recruit_campaigns(id TEXT PRIMARY KEY, participation_mode BOOLEAN DEFAULT TRUE,
      status TEXT DEFAULT 'active', recruit_total INT DEFAULT 3, source_work_order_id TEXT,
      linked_sheet_id TEXT, linked_tab_name TEXT, linked_tab_gid TEXT, archived_at TIMESTAMPTZ,
      work_detail JSONB DEFAULT '{}', channel TEXT, updated_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE campaign_applications(id SERIAL PRIMARY KEY, campaign_id TEXT, status TEXT DEFAULT 'applied', option_key TEXT);
    CREATE TABLE work_orders(id TEXT PRIMARY KEY, linked_campaign_id TEXT, recruit_count INT,
      ${withProductColumn ? 'product_options_json TEXT DEFAULT \'\',' : ''}
      updated_at TIMESTAMPTZ DEFAULT NOW(), deleted_at TIMESTAMPTZ);
    CREATE TABLE campaign_options(id SERIAL PRIMARY KEY, campaign_id TEXT, opt_key TEXT, recruit_total INT, status TEXT, sort_order INT, updated_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE campaign_rounds(campaign_id TEXT, round_no INT, slot_count INT);
  `);
  const calls = [];
  const query = async (sql, params) => {
    const text = String(sql); calls.push(text);
    if (/pg_advisory_xact_lock/.test(text)) return { rows: [], rowCount: 1 };
    const r = await pg.query(text, params);
    return { ...r, rowCount: r.affectedRows ?? r.rows.length };
  };
  const db = { query, connect: async () => ({ query, release() {} }) };
  const injected = {
    './qnaSlots.service': { isQnaTab: async () => false }, './bookingSlots.service': { isBookingTab: async () => false },
    './receiptPool.service': { isReceiptPoolTab: async () => false },
    './quotaFloor.service': { campaignUsedFloor: async () => ({ known: true, total: 0 }), optionDirectOrders: async () => new Map() },
    './campaignState.service': { loadSequentialSchedule: async () => null },
    './campaignPlan.service': { relayCampaignWorktable: async () => ({ relayed: true }) },
    './sheetlessLedger.service': { rebuildLedgers: async () => ({}) }, './rowNumbering.service': { renumberTab: async () => ({}) },
  };
  const add = async (id, productJson, opts = []) => {
    await pg.query('INSERT INTO recruit_campaigns(id, source_work_order_id, recruit_total) VALUES ($1,$2,3)', [id, 'wo-' + id]);
    if (withProductColumn) await pg.query('INSERT INTO work_orders(id, linked_campaign_id, recruit_count, product_options_json) VALUES ($1,$2,3,$3)', ['wo-' + id, id, productJson]);
    else await pg.query('INSERT INTO work_orders(id, linked_campaign_id, recruit_count) VALUES ($1,$2,3)', ['wo-' + id, id]);
    for (const [i, [key, total, status]] of opts.entries()) {
      await pg.query('INSERT INTO campaign_options(campaign_id,opt_key,recruit_total,status,sort_order) VALUES ($1,$2,$3,$4,$5)', [id, key, total, status, i]);
    }
  };
  return { pg, db, calls, add, quota: load('linkedRecruitQuota', db, injected) };
}
const total = async (f, id) => (await f.pg.query('SELECT recruit_total FROM recruit_campaigns WHERE id=$1', [id])).rows[0].recruit_total;

test('상품 모드가 모두 none 이고 옵션 행 0건 — 미리 검사·실제 맞추기 모두 통과, 총원·오더 값 갱신', async () => {
  const f = await fixture();
  try {
    await f.add('c-none', PRODUCT('none', []));
    await f.quota.assertWorkOrderQuota({ workOrderId: 'wo-c-none', recruitTotal: 5 });
    const out = await f.quota.syncWorkOrderRecruitTotal({ workOrderId: 'wo-c-none', recruitTotal: 5 });
    assert.equal(out.linked, true); assert.equal(out.optionCount, 0);
    assert.equal(await total(f, 'c-none'), 5);
    // 옵션 배분만 건너뛴다 — 옵션 표는 안 건드린다(없다)
    assert.equal((await f.pg.query('SELECT COUNT(*)::int n FROM campaign_options')).rows[0].n, 0);
  } finally { await f.pg.close(); }
});

test('InTx 실행부(영수증 붙이기·빼기가 부르는 길)도 통과 — 같은 트랜잭션 안에서', async () => {
  const f = await fixture();
  try {
    await f.add('c-in', PRODUCT('none', []));
    const client = await f.db.connect();
    await client.query('BEGIN');
    const r = await f.quota.syncWorkOrderRecruitTotalInTx(client, { workOrderId: 'wo-c-in', recruitTotal: 7, lockedScope: null });
    await client.query('COMMIT');
    assert.equal(r.linked, true); assert.equal(await total(f, 'c-in'), 7);
  } finally { await f.pg.close(); }
});

test('★ 풀면 안 되는 것 — 상품 모드가 none 이 아니거나 불명이면 옵션 0건이어도 종전대로 거절(미리 검사·실제 둘 다)', async () => {
  const f = await fixture();
  try {
    const cases = {
      'c-opt': PRODUCT('opt', []),                                   // 옵션이 있어야 하는 모드인데 옵션 0
      'c-opt-has': PRODUCT('none', [{ label: 'A', pay: 1, count: 3 }]), // none 이라는데 옵션이 들어 있음(모순)
      'c-nomode': JSON.stringify([{ name: '매장', options: [], base: { count: 3 } }]), // 모드 키 없음
      'c-empty': '',                                                 // 상품 JSON 없음
      'c-broken': '{not json',                                       // 깨짐
      'c-mixed': JSON.stringify([{ name: 'a', product_mode: 'none', options: [] }, { name: 'b', product_mode: 'opt', options: [] }]),
      'c-emptyarr': '[]',
    };
    for (const [id, json] of Object.entries(cases)) {
      await f.add(id, json);
      await assert.rejects(f.quota.assertWorkOrderQuota({ workOrderId: 'wo-' + id, recruitTotal: 5 }), e => e.code === 'recruit_quota_no_active_option', id + ' assert');
      await assert.rejects(f.quota.syncWorkOrderRecruitTotal({ workOrderId: 'wo-' + id, recruitTotal: 5 }), e => e.code === 'recruit_quota_no_active_option', id + ' sync');
      assert.equal(await total(f, id), 3, id + ' 총원 그대로');
    }
  } finally { await f.pg.close(); }
});

test('★ 옵션 행이 있는데 전부 마감(활성 0)이면 모드가 none 이어도 종전대로 거절', async () => {
  const f = await fixture();
  try {
    await f.add('c-closed', PRODUCT('none', []), [['A', 3, 'closed']]);
    await assert.rejects(f.quota.assertWorkOrderQuota({ workOrderId: 'wo-c-closed', recruitTotal: 5 }), e => e.code === 'recruit_quota_no_active_option');
    await assert.rejects(f.quota.syncWorkOrderRecruitTotal({ workOrderId: 'wo-c-closed', recruitTotal: 5 }), e => e.code === 'recruit_quota_no_active_option');
  } finally { await f.pg.close(); }
});

test('옵션이 정상으로 있는 공고는 종전 배분 그대로(옵션 인원 = 새 총원)', async () => {
  const f = await fixture();
  try {
    await f.add('c-ok', PRODUCT('opt', [{ label: 'A' }]), [['A', 3, 'active']]);
    await f.quota.assertWorkOrderQuota({ workOrderId: 'wo-c-ok', recruitTotal: 5 });
    await f.quota.syncWorkOrderRecruitTotal({ workOrderId: 'wo-c-ok', recruitTotal: 5 });
    assert.equal((await f.pg.query("SELECT recruit_total FROM campaign_options WHERE campaign_id='c-ok'")).rows[0].recruit_total, 5);
  } finally { await f.pg.close(); }
});

test('총원 하한(이미 참여한 인원)은 옵션이 없어도 그대로 막는다 — 옵션 배분만 건너뛴다', async () => {
  const f = await fixture();
  try {
    await f.add('c-floor', PRODUCT('none', []));
    await f.pg.query("INSERT INTO campaign_applications(campaign_id,status) VALUES ('c-floor','applied'),('c-floor','submitted'),('c-floor','applied')");
    await assert.rejects(f.quota.assertWorkOrderQuota({ workOrderId: 'wo-c-floor', recruitTotal: 2 }), e => e.code === 'recruit_quota_below_used');
    await assert.rejects(f.quota.syncWorkOrderRecruitTotal({ workOrderId: 'wo-c-floor', recruitTotal: 2 }), e => e.code === 'recruit_quota_below_used');
    assert.equal(await total(f, 'c-floor'), 3);
  } finally { await f.pg.close(); }
});

test('상품 JSON 칸이 없는 옛 스키마·시험 환경에서는 막힌 채(읽기 실패 = 못 푼다)', async () => {
  const f = await fixture({ withProductColumn: false });
  try {
    await f.add('c-old', null);
    await assert.rejects(f.quota.assertWorkOrderQuota({ workOrderId: 'wo-c-old', recruitTotal: 5 }), e => e.code === 'recruit_quota_no_active_option');
    await assert.rejects(f.quota.syncWorkOrderRecruitTotal({ workOrderId: 'wo-c-old', recruitTotal: 5 }), e => e.code === 'recruit_quota_no_active_option');
  } finally { await f.pg.close(); }
});

test('동시진행(옵션 0건)도 미리 검사에서 같은 판정으로 통과(종전엔 실제 쪽만 예외였다)', async () => {
  const f = await fixture();
  try {
    await f.add('c-dual', '');
    await f.pg.query(`UPDATE recruit_campaigns SET work_detail='{"dualChannelProduct":{}}' WHERE id='c-dual'`);
    const lifecycle = { discoverDualScope: async () => null, lockDualScopeInTx: async () => {}, assertDualProvenanceUnchanged: async () => {}, assertDualScopeCovers: async () => {} };
    const q = load('linkedRecruitQuota', f.db, { './qnaSlots.service': { isQnaTab: async () => false }, './bookingSlots.service': { isBookingTab: async () => false }, './receiptPool.service': { isReceiptPoolTab: async () => false }, './quotaFloor.service': { campaignUsedFloor: async () => ({ known: true, total: 0 }), optionDirectOrders: async () => new Map() }, './campaignState.service': { loadSequentialSchedule: async () => null }, './campaignPlan.service': { relayCampaignWorktable: async () => ({}) }, './dualChannelLifecycle.service': lifecycle });
    await q.assertWorkOrderQuota({ workOrderId: 'wo-c-dual', recruitTotal: 5 });
  } finally { await f.pg.close(); }
});

test('배선: 두 호출 지점이 같은 판정 함수 하나를 쓴다 · 옵션 배분 호출 문자열 유지 · 거절 문구는 실제 원인', () => {
  const svc = S('src/services/linkedRecruitQuota.service.js');
  assert.equal((svc.match(/await campaignIsOptionlessInTx\(client,/g) || []).length, 2, '판정 호출 = assert·sync 두 곳');
  assert.equal((svc.match(/allocateOptionQuotas\(await _sequentialPastAsClosed\(/g) || []).length, 2);
  assert.ok(!/optionlessDual/.test(svc), '옛 동시진행 전용 사본 판정이 남아 있지 않다');
  assert.ok(/모집 중인 상품이 없어 인원을 나눌 수 없어요/.test(svc), '서비스 거절 문구');
  const ord = S('src/routes/order.routes.js');
  assert.ok(/recruit_quota_no_active_option[\s\S]{0,200}receipt_no_active_product/.test(ord), '영수증 길: 옵션 없음 거절은 table_mismatch 로 뭉개지 않는다');
  const M = require('../src/utils/receiptPool').RECEIPT_EDIT_MESSAGES;
  assert.ok(/모집 중인 상품이 없어 인원을 나눌 수 없어요/.test(M.no_active_product) && !/영수증 장수/.test(M.no_active_product), '영수증 길 문구 = 실제 원인');
  assert.ok(/'receipt_no_active_product'/.test(ord) && /^receipt_/.test('receipt_no_active_product'), '코드는 receipt_ 접두(인트라넷이 접두로 읽는다)');
});
