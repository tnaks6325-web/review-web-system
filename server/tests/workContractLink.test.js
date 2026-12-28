'use strict';
/**
 * 회귀가드 — 작업 기준 계약 잇기·끊기 (결정 539)
 *   POST /api/order/intake/work-contract-link · /work-contract-unlink — 진짜 라우터 핸들러 + PGlite(작업오더 표 · 051 작업 링크 · 054 정산 연결 표 그대로).
 *
 * 고정하는 것(완화 금지):
 *   §1 작업 찾기 — 작업오더 id(옛 wo_…) · 탭(직접 연결 / 명시 Track B 링크) · 작업오더 없는 탭만 있는 작업 · 없으면 404 · 삭제된 오더는 건너뜀
 *   §2 현재 계약 = 작업보드 연결 > 작업오더 칸 · 다른 계약이면 409(has_other_contract + current_sales_id) · 같은 계약은 멱등
 *   §3 바꿔 잇기 — replaces_sales_id 가 「지금 붙은 바로 그 계약」일 때만 · 견적·계약번호 새 값 · 옛 연결 소프트삭제 + 새 연결(자동 표기) · 사람이 이은 연결도 옮김
 *   §4 작업 내용·모집인원·source_revision·sync_version 불변 · 한 트랜잭션(연결 실패 시 작업오더도 되돌림) · 접수 전 pending · 시트/탭 엉뚱하면 409
 *   §5 끊기 — 현재 계약이 그 계약일 때만 · 아니면 409 not_current · 비어 있으면 멱등
 *   §6 인증 — 키는 헤더로만 · 기존 source/:id/contract-link 입구는 그대로
 *   §7 정적 — INSERT 사본 금지(연결 표 INSERT 는 settlementAutoLink 한 곳) · 작업오더 UPDATE 는 작업 내용·번호 칸을 안 건드림
 * 실행: node tests/workContractLink.test.js (로컬 가짜 DB 만)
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
const post = p => {
  const layer = (router.stack || []).find(l => l.route && l.route.path === p && l.route.methods.post);
  assert.ok(layer, `POST ${p} 라우트 없음`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
};
const linkHandler = post('/intake/work-contract-link');
const unlinkHandler = post('/intake/work-contract-unlink');

const BODY = { sheet_id: 'S1', tab_name: ' 작업A ', work_order_id: 'wo_1', sales_id: 'sale-A', quote_id: 'q-A', contract_number: 'C-A', intranet_advertiser_id: 'adv-1', intranet_advertiser_name: '가짜상사' };

async function world(order = {}, { breakLinks = false, noOrder = false, tabConfig = true, extraLinks = [], afterRead = null } = {}) {
  const db = new PGlite();
  await db.exec(fs.readFileSync(path.join(ROOT, 'migrations', '054_trackb_settlement.sql'), 'utf8'));
  await db.exec(fs.readFileSync(path.join(ROOT, 'migrations', '051_trackb_work_order_links.sql'), 'utf8'));
  await db.exec(`CREATE TABLE work_orders (id TEXT PRIMARY KEY, source_review_order_id TEXT, title TEXT, created_by TEXT, start_date DATE, created_at TIMESTAMPTZ DEFAULT NOW(),
    recruit_count INT, source_revision INT, sync_version INT, deleted_at TIMESTAMPTZ, updated_at TIMESTAMPTZ,
    sales_id TEXT DEFAULT '', quote_id TEXT DEFAULT '', contract_number TEXT DEFAULT '',
    intranet_advertiser_id TEXT DEFAULT '', intranet_advertiser_name TEXT DEFAULT '', intranet_advertiser_contact TEXT DEFAULT '', intranet_advertiser_business_number TEXT DEFAULT '',
    linked_tab_sheet_id TEXT, linked_tab_name TEXT);
    CREATE TABLE tab_configs (sheet_id TEXT, tab_name TEXT);
    CREATE TABLE review_index (sheet_id TEXT, tab_name TEXT, row_index INT)`);
  if (!noOrder) {
    const o = { id: 'wo_1', source_review_order_id: null, title: '가짜 작업 10건', recruit_count: 10, source_revision: 3, sync_version: 7, sales_id: '', contract_number: '',
      intranet_advertiser_name: '', deleted_at: null, linked_tab_sheet_id: 'S1', linked_tab_name: ' 작업A ', ...order };
    const keys = Object.keys(o);
    await db.query(`INSERT INTO work_orders (${keys.join(',')}) VALUES (${keys.map((_, i) => '$' + (i + 1)).join(',')})`, keys.map(k => o[k]));
  }
  if (tabConfig) await db.query(`INSERT INTO tab_configs VALUES ('S1',' 작업A '), ('S2','탭만')`);
  for (const l of extraLinks) await db.query(l);
  const q = async (sql, params) => {
    if (breakLinks && /INSERT INTO trackb_settlement_links/.test(sql)) throw new Error('연결 표 고장(시험)');   // 연결 쓰기만 고장 — 읽기는 정상(결정 489 의 fail-soft 구간)
    if (/^\s*(CREATE|ALTER)\s/i.test(String(sql))) return { rows: [], rowCount: 0 };   // 서버 시작 때의 표 만들기는 이 시험의 대상이 아니다
    const r = await db.query(sql, params || []);
    // 동시 쓰기 흉내 — 서비스가 정산 연결을 처음 읽은 **직후** 다른 쪽(작업보드)이 끼어든 것처럼 한 번만 실행한다(PGlite 는 연결이 하나라 진짜 동시성은 못 만든다)
    if (afterRead && /SELECT id, sales_id, quote_id, contract_number, linked_by FROM trackb_settlement_links/.test(String(sql))) { const f = afterRead; afterRead = null; await f(db); }
    return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
  };
  pool.query = q;
  // ★ 진짜 pg 의 빌린 연결에도 connect 가 있다(부르면 던진다) — 결정 524 의 실패 재현을 그대로 둔다
  pool.connect = async () => ({ query: q, release() {}, connect: async () => { throw new Error('Client has already been connected. You cannot reuse a client.'); } });
  const run = h => async (body, { key = 'test-intake-key' } = {}) => {
    const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await h({ body, params: {}, headers: key ? { 'x-intake-key': key } : {} }, res, e => { throw e; });
    return res;
  };
  return {
    db,
    order: async (id = 'wo_1') => (await db.query('SELECT * FROM work_orders WHERE id=$1', [id])).rows[0],
    links: async () => (await db.query('SELECT * FROM trackb_settlement_links WHERE deleted_at IS NULL ORDER BY id')).rows,
    allLinks: async () => (await db.query('SELECT * FROM trackb_settlement_links ORDER BY id')).rows,
    call: (body = BODY, o) => run(linkHandler)(body, o),
    unlink: (body, o) => run(unlinkHandler)(body, o),
  };
}
const humanLink = (w, sale = 'sale-OLD', tab = ' 작업A ', by = '사람') =>
  w.db.query(`INSERT INTO trackb_settlement_links (sheet_id,tab_name,sales_id,quote_id,contract_number,linked_by) VALUES ('S1',$3,$1,'q-OLD','C-OLD',$2)`, [sale, by, tab]);

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); console.log('  ✓ ' + name); pass += 1; } catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.stack || e)); fail += 1; }
}

(async () => {
  console.log('\n▶ workContractLink 회귀가드 (결정 539)\n');

  // ═══ §1 작업 찾기 ═══
  await t('§1 인트라넷 오더 id 가 없는 작업(옛 wo_… · source_review_order_id 없음)도 계약을 받는다 · 작업 내용·번호 불변 · 탭 이름 공백 그대로', async () => {
    const w = await world(), before = await w.order(), res = await w.call(), after = await w.order(), links = await w.links();
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(res.body, { ok: true, work_order_id: 'wo_1', previous_sales_id: null, settlement: 'linked' });
    assert.deepStrictEqual([after.sales_id, after.quote_id, after.contract_number, after.intranet_advertiser_name], ['sale-A', 'q-A', 'C-A', '가짜상사']);
    for (const k of ['title', 'recruit_count', 'source_revision', 'sync_version', 'linked_tab_name', 'source_review_order_id']) assert.strictEqual(after[k], before[k], k);
    assert.deepStrictEqual(links.map(l => [l.sheet_id, l.tab_name, l.sales_id, l.quote_id, l.contract_number, l.linked_by]), [['S1', ' 작업A ', 'sale-A', 'q-A', 'C-A', '자동(작업오더)']]);
  });
  await t('§1 작업오더 id 없이 탭만 보내도 그 탭의 작업오더(직접 연결)를 찾는다', async () => {
    const w = await world(), res = await w.call({ ...BODY, work_order_id: undefined });
    assert.strictEqual(res.statusCode, 200); assert.strictEqual(res.body.work_order_id, 'wo_1'); assert.strictEqual((await w.order()).sales_id, 'sale-A');
  });
  await t('§1 명시 Track B 링크로만 이어진 작업오더도 탭으로 찾는다(직접 연결 칸이 비어도)', async () => {
    const w = await world({ linked_tab_sheet_id: '', linked_tab_name: '' }, { extraLinks: [`INSERT INTO trackb_work_order_links (sheet_id,tab_name,work_order_id) VALUES ('S1',' 작업A ','wo_1')`] });
    const res = await w.call({ ...BODY, work_order_id: undefined });
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body)); assert.strictEqual(res.body.work_order_id, 'wo_1'); assert.strictEqual(res.body.settlement, 'linked');
    assert.strictEqual((await w.links()).length, 1);
  });
  await t('§1 작업오더 없는 탭만 있는 작업 — 정산 연결만 생기고 work_order_id 는 null · 멱등', async () => {
    const w = await world({}, { noOrder: true });
    const b = { sheet_id: 'S2', tab_name: '탭만', sales_id: 'sale-T', quote_id: 'q-T', contract_number: 'C-T' };
    const res = await w.call(b);
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body)); assert.deepStrictEqual(res.body, { ok: true, work_order_id: null, previous_sales_id: null, settlement: 'linked' });
    assert.deepStrictEqual((await w.links()).map(l => [l.sheet_id, l.tab_name, l.sales_id, l.quote_id, l.contract_number]), [['S2', '탭만', 'sale-T', 'q-T', 'C-T']]);
    const again = await w.call(b); assert.strictEqual(again.statusCode, 200); assert.strictEqual((await w.links()).length, 1);
  });
  await t('§1 없는 탭 · 없는 작업오더 · 삭제된 작업오더만 있는 경우 404 · 아무것도 안 바뀐다 · 정보 부족은 400', async () => {
    const w = await world({}, { noOrder: true });
    assert.strictEqual((await w.call({ ...BODY, sheet_id: 'S9', tab_name: '없음', work_order_id: undefined })).statusCode, 404);
    assert.strictEqual((await w.call({ sales_id: 'sale-A', work_order_id: 'wo_nope' })).statusCode, 404);
    assert.strictEqual((await w.call({ sales_id: 'sale-A' })).statusCode, 400);
    assert.strictEqual((await w.call({ sales_id: 'sale-A', sheet_id: 'S1' })).statusCode, 400);
    assert.strictEqual((await w.call({ ...BODY, sales_id: '' })).statusCode, 400);
    assert.strictEqual((await w.allLinks()).length, 0);
    const d = await world({ deleted_at: '2026-12-01' }, { tabConfig: false });
    assert.strictEqual((await d.call()).statusCode, 404); assert.strictEqual((await d.order()).sales_id, '');
  });

  // ═══ §2 현재 계약 · 409 · 멱등 ═══
  await t('§2 같은 요청을 다시 보내도 한 줄 그대로(멱등) · previous_sales_id 는 null', async () => {
    const w = await world(); await w.call(); const res = await w.call();
    assert.strictEqual(res.statusCode, 200); assert.strictEqual(res.body.previous_sales_id, null); assert.strictEqual(res.body.settlement, 'linked');
    assert.strictEqual((await w.allLinks()).length, 1);
  });
  await t('§2 작업오더 칸에 다른 계약이 있으면(연결 없음) 409 has_other_contract + current_sales_id · 아무것도 안 바뀐다', async () => {
    const w = await world({ sales_id: 'sale-OLD', contract_number: 'C-OLD' }), res = await w.call();
    assert.strictEqual(res.statusCode, 409); assert.strictEqual(res.body.code, 'has_other_contract'); assert.strictEqual(res.body.current_sales_id, 'sale-OLD'); assert.match(res.body.error, /C-OLD/);
    assert.strictEqual((await w.order()).sales_id, 'sale-OLD'); assert.strictEqual((await w.allLinks()).length, 0);
  });
  await t('§2 작업보드 연결(사람이 이은)에 다른 계약이 있으면 작업오더 칸이 비어 있어도 409 · 연결 우선', async () => {
    const w = await world(); await humanLink(w);
    const res = await w.call();
    assert.strictEqual(res.statusCode, 409); assert.strictEqual(res.body.current_sales_id, 'sale-OLD');
    assert.strictEqual((await w.order()).sales_id, ''); assert.deepStrictEqual((await w.links()).map(l => l.sales_id), ['sale-OLD']);
  });
  await t('§2 연결과 작업오더 칸이 어긋나 있으면 연결이 현재 계약 — 작업오더 칸 값으로 replaces 를 짚어도 409', async () => {
    const w = await world({ sales_id: 'sale-WO' }); await humanLink(w, 'sale-LINK');
    const res = await w.call({ ...BODY, replaces_sales_id: 'sale-WO' });
    assert.strictEqual(res.statusCode, 409); assert.strictEqual(res.body.current_sales_id, 'sale-LINK');
    const ok = await w.call({ ...BODY, replaces_sales_id: 'sale-LINK' }); assert.strictEqual(ok.statusCode, 200);
    assert.strictEqual((await w.order()).sales_id, 'sale-A'); assert.deepStrictEqual((await w.links()).map(l => l.sales_id), ['sale-A']);
  });
  await t('§2 작업오더 칸에만 같은 계약이 있고 연결이 없으면 연결을 채운다(양쪽 똑같이)', async () => {
    const w = await world({ sales_id: 'sale-A', contract_number: 'C-A' }), res = await w.call({ ...BODY, quote_id: '', contract_number: '' });
    assert.strictEqual(res.statusCode, 200); assert.strictEqual(res.body.settlement, 'linked');
    assert.deepStrictEqual((await w.links()).map(l => [l.sales_id, l.contract_number]), [['sale-A', 'C-A']]);   // 오더에 있던 번호가 연결에도
  });

  // ═══ §3 바꿔 잇기 ═══
  await t('§3 replaces_sales_id 가 지금 붙은 그 계약이면 새 계약으로 바꾼다 — 견적·계약번호는 새 값 · 옛 연결 소프트삭제 · 새 연결은 자동 표기 · 작업 내용 불변', async () => {
    for (const humanMade of [true, false]) {
      const w = await world({ sales_id: 'sale-OLD', quote_id: 'q-OLD', contract_number: 'C-OLD', intranet_advertiser_name: '원래업체' });
      await humanLink(w, 'sale-OLD', ' 작업A ', humanMade ? '이만수' : '자동(작업오더)');
      const before = await w.order(), res = await w.call({ ...BODY, replaces_sales_id: 'sale-OLD' }), after = await w.order();
      assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
      assert.deepStrictEqual(res.body, { ok: true, work_order_id: 'wo_1', previous_sales_id: 'sale-OLD', settlement: 'linked' });
      assert.deepStrictEqual([after.sales_id, after.quote_id, after.contract_number, after.intranet_advertiser_name], ['sale-A', 'q-A', 'C-A', '원래업체']);
      for (const k of ['title', 'recruit_count', 'source_revision', 'sync_version']) assert.strictEqual(after[k], before[k], k);
      assert.deepStrictEqual((await w.links()).map(l => [l.sales_id, l.quote_id, l.contract_number, l.linked_by]), [['sale-A', 'q-A', 'C-A', '자동(작업오더)']]);
      const all = await w.allLinks(); assert.strictEqual(all.length, 2); assert.ok(all[0].deleted_at, '옛 연결은 지우지 않고 소프트삭제');
      const again = await w.call({ ...BODY, replaces_sales_id: 'sale-OLD' }); assert.strictEqual(again.statusCode, 200); assert.strictEqual(again.body.previous_sales_id, null);
      assert.strictEqual((await w.allLinks()).length, 2);   // 다시 보내도 늘지 않는다
    }
  });
  await t('§3 짚은 계약이 지금 붙은 계약과 다르면 409 · 둘 다 그대로', async () => {
    const w = await world({ sales_id: 'sale-OLD', contract_number: 'C-OLD' }); await humanLink(w);
    const res = await w.call({ ...BODY, replaces_sales_id: 'sale-ELSE' });
    assert.strictEqual(res.statusCode, 409); assert.strictEqual(res.body.code, 'has_other_contract');
    assert.strictEqual((await w.order()).sales_id, 'sale-OLD'); assert.deepStrictEqual((await w.links()).map(l => l.sales_id), ['sale-OLD']);
  });
  await t('§3 탭만 있는 작업도 바꿔 잇는다 · replaces 가 새 계약과 같으면 무시(바꾸기 아님)', async () => {
    const w = await world({}, { noOrder: true, extraLinks: [`INSERT INTO trackb_settlement_links (sheet_id,tab_name,sales_id,contract_number,linked_by) VALUES ('S2','탭만','sale-OLD','C-OLD','사람')`] });
    const b = { sheet_id: 'S2', tab_name: '탭만', sales_id: 'sale-T', contract_number: 'C-T' };
    assert.strictEqual((await w.call(b)).statusCode, 409);
    const res = await w.call({ ...b, replaces_sales_id: 'sale-OLD' });
    assert.strictEqual(res.statusCode, 200); assert.deepStrictEqual(res.body, { ok: true, work_order_id: null, previous_sales_id: 'sale-OLD', settlement: 'linked' });
    assert.deepStrictEqual((await w.links()).map(l => [l.sales_id, l.contract_number]), [['sale-T', 'C-T']]);
    const same = await w.call({ ...b, replaces_sales_id: 'sale-T' }); assert.strictEqual(same.statusCode, 200); assert.strictEqual(same.body.previous_sales_id, null);
  });

  // ═══ §4 불변 · 한 트랜잭션 · pending · 탭 불일치 ═══
  await t('§4 정산 연결이 실패하면 성공이라고 답하지 않고 작업오더도 되돌린다(502)', async () => {
    const w = await world({}, { breakLinks: true }), res = await w.call();
    assert.strictEqual(res.statusCode, 502); assert.strictEqual(res.body.ok, false); assert.strictEqual((await w.order()).sales_id, '');
  });
  await t('§4 바꿔 잇기 도중 연결 쓰기가 실패하면 옛 연결·작업오더 칸이 그대로(반쪽 금지 · 성공 응답 없이 던져 롤백)', async () => {
    const w = await world({ sales_id: 'sale-OLD', contract_number: 'C-OLD' }, { breakLinks: true }); await humanLink(w);
    let threw = false; try { await w.call({ ...BODY, replaces_sales_id: 'sale-OLD' }); } catch (_) { threw = true; }
    assert.ok(threw, '바꿔 잇기의 INSERT 실패는 던져 롤백(성공 응답 없음)');
    assert.strictEqual((await w.order()).sales_id, 'sale-OLD'); assert.deepStrictEqual((await w.links()).map(l => l.sales_id), ['sale-OLD']);
  });
  await t('§4 접수 전(탭 없음)이면 작업오더 칸만 채우고 pending · 연결 0', async () => {
    const w = await world({ linked_tab_sheet_id: '', linked_tab_name: '' }), res = await w.call({ sales_id: 'sale-A', work_order_id: 'wo_1', contract_number: 'C-A' });
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body)); assert.strictEqual(res.body.settlement, 'pending');
    assert.strictEqual((await w.order()).sales_id, 'sale-A'); assert.strictEqual((await w.allLinks()).length, 0);
  });
  await t('§4 짚은 시트·탭이 그 작업오더의 탭이 아니면 409 tab_mismatch · 아무것도 안 바뀐다', async () => {
    const w = await world(), res = await w.call({ ...BODY, sheet_id: 'S2', tab_name: '탭만' });
    assert.strictEqual(res.statusCode, 409); assert.strictEqual(res.body.code, 'tab_mismatch');
    assert.strictEqual((await w.order()).sales_id, ''); assert.strictEqual((await w.allLinks()).length, 0);
  });
  await t('§4 이미 있는 광고주 이름은 덮지 않는다', async () => {
    const w = await world({ intranet_advertiser_name: '원래업체' }); await w.call();
    assert.strictEqual((await w.order()).intranet_advertiser_name, '원래업체');
  });

  // ═══ §5 끊기 ═══
  await t('§5 현재 계약이 그 계약이면 연결을 소프트삭제하고 작업오더 칸(계약·견적·계약번호)을 비운다 · 작업 내용 불변', async () => {
    const w = await world(); await w.call(); const before = await w.order();
    const res = await w.unlink({ sheet_id: 'S1', tab_name: ' 작업A ', work_order_id: 'wo_1', sales_id: 'sale-A' }), after = await w.order();
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body)); assert.deepStrictEqual(res.body, { ok: true, work_order_id: 'wo_1', settlement: 'unlinked' });
    assert.deepStrictEqual([after.sales_id, after.quote_id, after.contract_number], ['', '', '']);
    for (const k of ['title', 'recruit_count', 'source_revision', 'sync_version']) assert.strictEqual(after[k], before[k], k);
    assert.strictEqual((await w.links()).length, 0); assert.strictEqual((await w.allLinks()).length, 1);
    const again = await w.unlink({ sheet_id: 'S1', tab_name: ' 작업A ', work_order_id: 'wo_1', sales_id: 'sale-A' });   // 이미 비었다 — 멱등
    assert.strictEqual(again.statusCode, 200); assert.strictEqual(again.body.settlement, 'none');
  });
  await t('§5 현재 계약이 다른 계약이면 409 not_current · 아무것도 안 바뀐다', async () => {
    const w = await world({ sales_id: 'sale-OLD', contract_number: 'C-OLD' }); await humanLink(w);
    const res = await w.unlink({ sheet_id: 'S1', tab_name: ' 작업A ', sales_id: 'sale-A' });
    assert.strictEqual(res.statusCode, 409); assert.strictEqual(res.body.code, 'not_current'); assert.strictEqual(res.body.current_sales_id, 'sale-OLD');
    assert.strictEqual((await w.order()).sales_id, 'sale-OLD'); assert.strictEqual((await w.links()).length, 1);
  });
  await t('§5 탭만 있는 작업 끊기 · 작업오더 칸에만 있던 계약 끊기', async () => {
    const t1 = await world({}, { noOrder: true }); await t1.call({ sheet_id: 'S2', tab_name: '탭만', sales_id: 'sale-T' });
    const r1 = await t1.unlink({ sheet_id: 'S2', tab_name: '탭만', sales_id: 'sale-T' });
    assert.strictEqual(r1.statusCode, 200); assert.deepStrictEqual(r1.body, { ok: true, work_order_id: null, settlement: 'unlinked' }); assert.strictEqual((await t1.links()).length, 0);
    const t2 = await world({ sales_id: 'sale-A', contract_number: 'C-A', quote_id: 'q-A' });
    const r2 = await t2.unlink({ work_order_id: 'wo_1', sales_id: 'sale-A' });
    assert.strictEqual(r2.statusCode, 200); assert.strictEqual(r2.body.settlement, 'unlinked'); assert.deepStrictEqual([(await t2.order()).sales_id, (await t2.order()).contract_number], ['', '']);
  });
  await t('§5 없는 작업은 404 · 계약 없음 400', async () => {
    const w = await world({}, { noOrder: true });
    assert.strictEqual((await w.unlink({ sheet_id: 'S9', tab_name: '없음', sales_id: 'sale-A' })).statusCode, 404);
    assert.strictEqual((await w.unlink({ sheet_id: 'S2', tab_name: '탭만', sales_id: '' })).statusCode, 400);
  });

  // ═══ §6 인증 · 기존 입구 ═══
  await t('§6 키는 헤더로만 — 틀림·없음·본문 키는 401, 서버에 키 없으면 503 · 아무것도 안 바뀐다', async () => {
    const w = await world();
    for (const call of [w.call, w.unlink]) {
      assert.strictEqual((await call(BODY, { key: 'nope' })).statusCode, 401);
      assert.strictEqual((await call({ ...BODY, intakeKey: 'test-intake-key' }, { key: '' })).statusCode, 401);
    }
    assert.strictEqual((await w.order()).sales_id, ''); assert.strictEqual((await w.allLinks()).length, 0);
    const saved = process.env.ORDER_INTAKE_KEY; delete process.env.ORDER_INTAKE_KEY;
    try { assert.strictEqual((await w.call()).statusCode, 503); } finally { process.env.ORDER_INTAKE_KEY = saved; }
  });
  await t('§6 기존 source/:id/contract-link 입구와 그 규칙은 그대로다(결정 524·526)', () => {
    assert.ok((router.stack || []).some(l => l.route && l.route.path === '/intake/source/:sourceReviewOrderId/contract-link' && l.route.methods.post));
    const cl = fs.readFileSync(path.join(ROOT, 'src/services/contractLink.service.js'), 'utf8');
    assert.ok(/order_has_contract/.test(cl) && /tab_has_contract/.test(cl) && /replacesSalesId/.test(cl), '기존 계약만 잇기의 거절 코드·replaces 규칙 불변');
    assert.ok(!/workContractLink/.test(cl), '기존 서비스는 새 서비스를 모른다(두 길이 서로 규칙을 빌리지 않는다)');
  });

  // ═══ §7 정적 가드 ═══
  const SVC = fs.readFileSync(path.join(ROOT, 'src/services/workContractLink.service.js'), 'utf8');
  const ALS = fs.readFileSync(path.join(ROOT, 'src/services/settlementAutoLink.service.js'), 'utf8');
  await t('§7 연결 표 INSERT 사본 금지 — 새 서비스에는 INSERT 가 없고 settlementAutoLink 의 INSERT 는 여전히 한 곳 · 새 서비스의 연결 표 UPDATE 는 소프트삭제 둘뿐', () => {
    assert.ok(!/INSERT INTO trackb_settlement_links/.test(SVC), '새 서비스에 연결 표 INSERT 사본이 없다');
    assert.strictEqual((ALS.match(/INSERT INTO trackb_settlement_links/g) || []).length, 1);
    assert.ok(/insertAutoSettlementLink: _insertLink/.test(ALS));
    const upd = SVC.match(/UPDATE trackb_settlement_links SET[^`']*/g) || [];
    assert.strictEqual(upd.length, 2, '바꿔 잇기 소프트삭제 · 끊기 소프트삭제');
    for (const u of upd) assert.ok(/^UPDATE trackb_settlement_links SET deleted_at = NOW\(\) WHERE/.test(u), '소프트삭제만(값을 바꾸지 않는다)');
    assert.ok(/ensureSettlementLinkForWorkOrder\(client,/.test(SVC), '빈 칸 채우기·같은 계약은 결정 489 함수 그대로');
  });
  await t('§7 작업오더 UPDATE 는 계약 칸·광고주 빈 칸만 — 작업 내용·모집인원·source_revision·sync_version 을 쓰지 않는다', () => {
    const upds = SVC.match(/UPDATE work_orders SET[\s\S]*?(?:RETURNING|WHERE)/g) || [];
    assert.strictEqual(upds.length, 2, '잇기 · 끊기');
    for (const u of upds) assert.ok(!/source_revision|sync_version|recruit_count|title|start_date|review_guide|pay_amount/.test(u), u.slice(0, 80));
    assert.ok(/pg_advisory_xact_lock\(hashtext\(\$1\)\)[\s\S]{0,40}settlement_link:/.test(SVC) || /`settlement_link:\$\{wo\.id\}`/.test(SVC), '기존 연결 보장과 같은 작업오더 잠금 열쇠');
    assert.ok(/AUTO_LINK_BY|insertAutoSettlementLink/.test(SVC), '새 연결은 자동 표기');
  });
  await t('§7 order.routes 에 연결 표 SQL 이 없다(결정 489) · 새 라우트는 서비스만 부른다', () => {
    const OR = fs.readFileSync(path.join(ROOT, 'src/routes/order.routes.js'), 'utf8');
    const seg = OR.slice(OR.indexOf('작업 기준 계약 잇기·끊기(결정 539)'), OR.indexOf('양방향 수정 기준(결정 275 · 3단계)'));
    assert.ok(seg.length > 200 && !/trackb_settlement_links/.test(seg) && /workContractLink\.service/.test(seg));
    assert.ok(/_intakeKeyMatches\(req\.headers\['x-intake-key'\]/.test(seg), '키는 헤더만');
  });

  // ═══ §8 동시성·어긋남 정리·주 탭 (결정 539 리뷰 3건) ═══
  await t('§8 [P1] 읽은 연결 A 를 지우기 전에 다시 확인 — 그 사이 작업보드가 계약 C 로 바꿨으면 C 를 지우지 않고 409(허락받은 건 A 뿐)', async () => {
    const w = await world({}, { afterRead: async db => {
      await db.query(`UPDATE trackb_settlement_links SET deleted_at = NOW() WHERE sheet_id='S1' AND tab_name=' 작업A ' AND deleted_at IS NULL`);
      await db.query(`INSERT INTO trackb_settlement_links (sheet_id,tab_name,sales_id,quote_id,contract_number,linked_by) VALUES ('S1',' 작업A ','sale-C','q-C','C-C','작업보드')`);
    } });
    await humanLink(w, 'sale-OLD');
    const res = await w.call({ ...BODY, replaces_sales_id: 'sale-OLD' });
    assert.strictEqual(res.statusCode, 409, JSON.stringify(res.body)); assert.strictEqual(res.body.code, 'has_other_contract'); assert.strictEqual(res.body.current_sales_id, 'sale-C');
    assert.strictEqual((await w.order()).sales_id, '', '작업오더 칸도 안 바뀐다');
    assert.ok(!(await w.links()).some(l => l.sales_id === 'sale-A'), '허락받지 않은 상태에서 새 계약(B)을 심지 않는다');
  });
  await t('§8 [P1] 읽은 연결이 없고 작업오더 칸만 옛 계약일 때 그 사이 다른 연결이 생겼으면 유일 색인이 막고 409 — 전부 되돌린다(500 으로 새지 않는다)', async () => {
    const w = await world({ sales_id: 'sale-OLD', contract_number: 'C-OLD' }, { afterRead: async db => {
      await db.query(`INSERT INTO trackb_settlement_links (sheet_id,tab_name,sales_id,quote_id,contract_number,linked_by) VALUES ('S1',' 작업A ','sale-C','q-C','C-C','작업보드')`);
    } });
    const res = await w.call({ ...BODY, replaces_sales_id: 'sale-OLD' });
    assert.strictEqual(res.statusCode, 409, JSON.stringify(res.body)); assert.strictEqual(res.body.code, 'has_other_contract');
    assert.strictEqual((await w.order()).sales_id, 'sale-OLD');
  });
  await t('§8 [P2] 작업보드 연결은 이미 B 인데 작업오더 칸이 옛 A 로 남은 어긋남 — B 를 요청하면 견적·계약번호도 B 값으로(A 의 값이 남지 않는다)', async () => {
    const w = await world({ sales_id: 'sale-OLD', quote_id: 'q-OLD', contract_number: 'C-OLD' });
    await w.db.query(`INSERT INTO trackb_settlement_links (sheet_id,tab_name,sales_id,quote_id,contract_number,linked_by) VALUES ('S1',' 작업A ','sale-A','q-A','C-A','사람')`);
    const res = await w.call();   // replaces 없음 — 현재 계약(연결)이 이미 B
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
    const o = await w.order(); assert.deepStrictEqual([o.sales_id, o.quote_id, o.contract_number], ['sale-A', 'q-A', 'C-A']);
    assert.deepStrictEqual((await w.links()).map(l => [l.sales_id, l.quote_id, l.contract_number]), [['sale-A', 'q-A', 'C-A']]);
    // 요청에 견적·번호가 없으면 옛 계약의 값을 남기지 않고 비운다
    const w2 = await world({ sales_id: 'sale-OLD', quote_id: 'q-OLD', contract_number: 'C-OLD' });
    await w2.db.query(`INSERT INTO trackb_settlement_links (sheet_id,tab_name,sales_id,linked_by) VALUES ('S1',' 작업A ','sale-A','사람')`);
    await w2.call({ ...BODY, quote_id: '', contract_number: '' });
    const o2 = await w2.order(); assert.deepStrictEqual([o2.sales_id, o2.quote_id, o2.contract_number], ['sale-A', '', '']);
  });
  await t('§8 [P2] 작업오더 칸 계약이 그대로(같은 계약)면 종전처럼 값이 있는 칸은 덮지 않고 빈 칸만 채운다', async () => {
    const w = await world({ sales_id: 'sale-A', quote_id: 'q-KEEP', contract_number: '' });
    const res = await w.call({ ...BODY, quote_id: 'q-NEW', contract_number: 'C-A' });
    assert.strictEqual(res.statusCode, 200); const o = await w.order(); assert.deepStrictEqual([o.quote_id, o.contract_number], ['q-KEEP', 'C-A']);
  });
  await t('§8 [P3] 작업오더 id 만 보내면 피드와 같은 주 탭 — 명시 Track B 링크(id 순)가 직접 연결보다 먼저', async () => {
    const w = await world({}, { extraLinks: [`INSERT INTO trackb_work_order_links (sheet_id,tab_name,work_order_id) VALUES ('S2','탭만','wo_1')`] });
    const res = await w.call({ sales_id: 'sale-A', work_order_id: 'wo_1', quote_id: 'q-A', contract_number: 'C-A' });
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepStrictEqual((await w.links()).map(l => [l.sheet_id, l.tab_name, l.sales_id]), [['S2', '탭만', 'sale-A']], '피드의 주 탭(명시 링크) 에 붙고 직접 연결 탭(S1)에는 붙지 않는다');
    // 피드(works)가 그 작업의 주 탭으로 고르는 것과 같은 탭인지 — 같은 SQL 한 문장을 같이 쓴다
    const { WORK_ORDER_TABS_SQL } = require(path.join(ROOT, 'src/services/workOrderTabs.js'));
    const prim = (await w.db.query(WORK_ORDER_TABS_SQL, [['wo_1']])).rows[0];
    assert.deepStrictEqual([prim.sheet_id, prim.tab_name], ['S2', '탭만']);
  });
  await t('§8 [P3] 직접 연결만 있으면 그 탭 · 둘 다 같은 탭이어도 한 번만', async () => {
    const w = await world(), res = await w.call({ sales_id: 'sale-A', work_order_id: 'wo_1' });
    assert.strictEqual(res.statusCode, 200); assert.deepStrictEqual((await w.links()).map(l => [l.sheet_id, l.tab_name]), [['S1', ' 작업A ']]);
  });

  await t('§8 정적 — 연결 읽기는 FOR UPDATE · 바꿔 잇기 소프트삭제는 읽은 id+sales_id 조건 · 주 탭 SQL 은 피드와 한 문장을 공유', () => {
    assert.ok(/trackb_settlement_links[\s\S]{0,160}LIMIT 1 FOR UPDATE/.test(SVC), '읽은 연결 행을 잠근다');
    assert.ok(/UPDATE trackb_settlement_links SET deleted_at = NOW\(\) WHERE id = \$1 AND COALESCE\(sales_id,''\) = \$2 AND deleted_at IS NULL/.test(SVC), '읽은 바로 그 연결만 지운다');
    assert.ok(!/UPDATE trackb_settlement_links SET deleted_at = NOW\(\) WHERE sheet_id/.test(SVC), '탭 전체 소프트삭제(허락 안 받은 계약까지 지움)로 되돌리지 않는다');
    const FEED = fs.readFileSync(path.join(ROOT, 'src/services/paybackLedgerFeed.service.js'), 'utf8');
    assert.ok(/WORK_ORDER_TABS_SQL/.test(FEED) && /WORK_ORDER_TABS_SQL/.test(SVC), '피드와 작업 기준 계약 잇기가 같은 주 탭 SQL 을 쓴다');
    assert.ok(!/ORDER BY x\.work_order_id, x\.pri/.test(FEED) && !/ORDER BY x\.work_order_id, x\.pri/.test(SVC), '순서 SQL 사본 금지(workOrderTabs.js 한 곳)');
  });

  console.log(`\n${pass} pass / ${fail} fail`);
  process.exit(fail ? 1 : 0);
})();
