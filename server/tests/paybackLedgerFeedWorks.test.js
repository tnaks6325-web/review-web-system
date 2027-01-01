'use strict';
/**
 * 회귀가드 — 인트라넷 피드 `works` · `kbank_balance` (케이뱅크 미리 보내기 · 결정 452 · 계약 A)
 *
 * 실행: node tests/paybackLedgerFeedWorks.test.js   (PGlite 로 실제 SQL — 외부 호출 0 · 가짜 데이터)
 *
 * 고정하는 것(완화 금지):
 *   §1 계획 금액 — planned_product = work_orders.pay_amount(합계) · 리뷰비 = 082 단일 출처(구간표 → 공고 → 탭) · work_orders.review_fee 는 읽지 않는다
 *   §2 은행 = payment.resolveWorkBank(입금관리와 같은 함수) — 공고 > 탭 > 물건비 자동판정 · 업체입금 'advertiser' · 제품비 업체는 제품비 0
 *   §3 마감 = 🏁 trackb_tab_finished(활성) 또는 옛 ⬛ tab_configs.is_closed · 되돌린(deleted_at) 🏁 는 마감 아님
 *   §4 남은 줄 — 대량이체 pending + 제출했는데 입금·대량이체 없는 줄 · 입금 끝난 줄·종결 줄은 제외 · 제품비 업체는 입금 칸을 풀어 센다
 *   §5 범위 — 시작일 2026-10-01 이후 · 연결된 탭만 · 삭제된 작업오더는 deleted:true 로 함께(계산 없음)
 *   §6 kbank_balance — 가장 최근 거래의 잔액 · 없으면 null · 잔액 칸이 비면 null(옛 잔액으로 꾸미지 않는다)
 *   §7 라우트 — 기존 키 불변 · works 계산이 실패하면 그 키만 빠진다(빈 목록으로 꾸미지 않는다) · 개인정보 열 없음
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { PGlite } = require('@electric-sql/pglite');

const ROOT = path.join(__dirname, '..');
const R = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0, fail = 0;
async function ta(name, fn) {
  try { await fn(); console.log('  ✓ ' + name); pass++; }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.stack || e)); fail++; }
}
function adapter(db) {
  const run = async (sql, params = []) => { const out = await db.query(sql, params); return { ...out, rowCount: out.affectedRows ?? out.rows.length }; };
  return { query: run, connect: async () => ({ query: run, release() {} }), on() {}, end: async () => {} };
}

(async () => {
  console.log('\n▶ paybackLedgerFeed works/kbank_balance 회귀가드 (결정 452)\n');
  const db = new PGlite();
  // 진짜 마이그레이션(대량이체 · 조정 승인 · 통장 대조 · 작업오더 링크 · 작업 마감) + 이 시험이 읽는 칸만 가진 최소 표
  await db.exec(`CREATE TABLE recruit_campaigns (id TEXT PRIMARY KEY, title TEXT, linked_sheet_id TEXT, linked_tab_name TEXT, review_fee INTEGER,
    delivery_review_fee_mix JSONB, transfer_bank TEXT, transfer_memo TEXT, start_date DATE, work_kind TEXT, created_at TIMESTAMPTZ DEFAULT NOW(),
    status TEXT DEFAULT 'draft', archived_at TIMESTAMPTZ, recruit_total INTEGER DEFAULT 0, source_work_order_id TEXT DEFAULT '')`);
  // 결정 559 — 계획 제품비를 다시 계산할 때 읽는 공고 옵션 · 구매수량 단계
  await db.exec(`CREATE TABLE campaign_options (id SERIAL PRIMARY KEY, campaign_id TEXT, opt_key TEXT, pay_amount INTEGER DEFAULT 0,
      recruit_total INTEGER DEFAULT 0, status TEXT DEFAULT 'active');
    CREATE TABLE campaign_qty_tiers (id SERIAL PRIMARY KEY, campaign_id TEXT, qty INTEGER, people INTEGER, pay_amount INTEGER)`);
  for (const f of ['086_payment_batches.sql', '100_payment_result_apply.sql', '150_payment_amount_mismatch_reconciliations.sql', '203_payment_bank_reconcile.sql', '234_payment_direct_lines.sql']) {
    const file = fs.readdirSync(path.join(ROOT, 'migrations')).find(x => x.startsWith(f.split('_')[0] + '_'));
    await db.exec(R('migrations/' + file).replace(/CREATE EXTENSION[^;]*;/gi, ''));
  }
  await db.exec(`
    CREATE TABLE work_orders (id TEXT PRIMARY KEY, title TEXT, start_date DATE, recruit_count INTEGER DEFAULT 0, pay_amount INTEGER DEFAULT 0,
      review_fee INTEGER DEFAULT 0, goods_cost_type TEXT DEFAULT '', sales_id TEXT, contract_number TEXT, deleted_at TIMESTAMPTZ,
      linked_tab_sheet_id TEXT DEFAULT '', linked_tab_name TEXT DEFAULT '', linked_campaign_id TEXT DEFAULT '', product_options_json TEXT DEFAULT '', work_manager TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(), source_review_order_id TEXT, intranet_advertiser_id TEXT, intranet_advertiser_name TEXT);
    CREATE TABLE trackb_settlement_links (sheet_id TEXT, tab_name TEXT, sales_id TEXT, contract_number TEXT, deleted_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE trackb_work_order_links (id BIGSERIAL PRIMARY KEY, sheet_id TEXT, tab_name TEXT, work_order_id TEXT, deleted_at TIMESTAMPTZ);
    CREATE TABLE campaign_fee_schedules (campaign_id TEXT, effective_from DATE, review_fee INTEGER);
    CREATE TABLE tab_configs (sheet_id TEXT, tab_name TEXT, display_name TEXT, manager TEXT, transfer_bank TEXT, deposit_name TEXT,
      review_fee INTEGER, tab_gid TEXT, sheetless BOOLEAN DEFAULT FALSE, work_kind TEXT, is_closed BOOLEAN DEFAULT FALSE);
    CREATE TABLE trackb_tab_finished (sheet_id TEXT, tab_name TEXT, tab_gid TEXT, finished_at TIMESTAMPTZ DEFAULT NOW(), finished_by TEXT, deleted_at TIMESTAMPTZ);
    CREATE TABLE review_index (sheet_id TEXT, tab_name TEXT, row_index INTEGER, is_submitted BOOLEAN DEFAULT FALSE, is_submitted2 TEXT DEFAULT 'NONE',
      row_json JSONB, phone8 TEXT);
    CREATE TABLE payment_records (sheet_id TEXT, tab_name TEXT, row_index INTEGER, paid_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE campaign_participants (id BIGSERIAL PRIMARY KEY, sheet_id TEXT, tab_name TEXT, seq INTEGER, order_submission_id TEXT, identity_key TEXT,
      deleted_at TIMESTAMPTZ, active BOOLEAN DEFAULT TRUE, reviewer_name TEXT, recipient_name TEXT, phone8 TEXT, row_json JSONB,
      source TEXT DEFAULT 'import', updated_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE order_submissions (id TEXT PRIMARY KEY, sheet_id TEXT, price TEXT, deleted_at TIMESTAMPTZ);
    CREATE TABLE participant_edits (sheet_id TEXT, tab_name TEXT, anchor_type TEXT, anchor_value TEXT, field TEXT, kind TEXT, value_bool BOOLEAN,
      value_text TEXT, created_by TEXT, reverted_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE review_closed_targets (sheet_id TEXT, tab_name TEXT, row_index INTEGER, review_status TEXT);
  `);
  const pg = adapter(db);
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pg };
  const feed = require('../src/services/paybackLedgerFeed.service');
  const pay = require('../src/services/payment.service');

  let seq = 0;
  async function mkWork(o) {
    seq++; const id = o.id || 'wo_' + seq;
    const sheet = o.sheet === undefined ? 'S' + seq : o.sheet, tab = o.tab === undefined ? 'T' + seq : o.tab;
    await db.query(
      `INSERT INTO work_orders (id, title, start_date, recruit_count, pay_amount, review_fee, goods_cost_type, sales_id, contract_number, deleted_at, linked_tab_sheet_id, linked_tab_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [id, o.title || '작업' + seq, o.start || '2026-12-02', o.count ?? 100, o.pay ?? 2200000, o.woFee ?? 0, o.goods || '', o.sales || null, o.contract || null,
        o.deleted ? '2026-12-01T00:00:00Z' : null, o.link === false ? '' : (sheet || ''), o.link === false ? '' : (tab || '')]);
    if (sheet && tab) {
      await db.query(`INSERT INTO tab_configs (sheet_id, tab_name, display_name, transfer_bank, review_fee, is_closed) VALUES ($1,$2,$3,$4,$5,$6)`,
        [sheet, tab, o.label || tab, o.tabBank ?? null, o.tabFee ?? null, !!o.isClosed]);
    }
    if (o.campBank !== undefined || o.campFee !== undefined) {
      await db.query(`INSERT INTO recruit_campaigns (id, title, linked_sheet_id, linked_tab_name, review_fee, transfer_bank, work_kind) VALUES ($1,'c',$2,$3,$4,$5,$6)`,
        ['camp_' + id, sheet, tab, o.campFee ?? null, o.campBank ?? null, o.kind || null]);
      for (const [from, fee] of (o.schedule || [])) await db.query(`INSERT INTO campaign_fee_schedules VALUES ($1,$2,$3)`, ['camp_' + id, from, fee]);
    }
    return { id, sheet, tab };
  }
  const byId = (arr, id) => arr.find(w => w.work_order_id === id);
  const addRow = (w, row, o = {}) => db.query(`INSERT INTO review_index (sheet_id, tab_name, row_index, is_submitted, is_submitted2, row_json, phone8) VALUES ($1,$2,$3,$4,$5,$6,'12345678')`,
    [w.sheet, w.tab, row, o.submitted !== false, o.paid ? 'PAID' : 'NONE', o.cell ? JSON.stringify(o.cell) : null]);

  /* ═══ §1 계획 금액 ═══ */
  await ta('§1 순수 함수 — 합계 = 계획 제품비 + 모집인원 × 리뷰비 단가 (음수·문자열·NaN 은 0)', () => {
    assert.deepStrictEqual(feed.planWork({ payAmount: 2200000, recruitCount: 100, feeUnit: 1000 }),
      { planned_product: 2200000, recruit_count: 100, review_fee_unit: 1000, planned_fee: 100000, planned_total: 2300000 });
    assert.strictEqual(feed.planWork({ payAmount: 2200000, recruitCount: 100, feeUnit: 1000, noProduct: true }).planned_total, 100000);
    assert.deepStrictEqual(feed.planWork({ payAmount: '-5', recruitCount: 'x', feeUnit: null }).planned_total, 0);
  });

  const W = {};
  W.plain = await mkWork({ id: 'wo_plain', campBank: 'kbank', campFee: 1000, pay: 2200000, count: 100, sales: 'sales-1', contract: 'C-1' });
  W.sched = await mkWork({ id: 'wo_sched', campBank: 'kbank', campFee: 500, schedule: [['2026-11-01', 800], ['2026-12-05', 1500]], start: '2026-12-02', count: 10, pay: 100000 });
  W.sched2 = await mkWork({ id: 'wo_sched2', campBank: 'kbank', campFee: 500, schedule: [['2026-11-01', 800], ['2026-12-05', 1500]], start: '2026-12-06', count: 10, pay: 100000 });
  W.tabFee = await mkWork({ id: 'wo_tabfee', tabBank: '케이뱅크', tabFee: 700, count: 20, pay: 40000, woFee: 9999 });
  await ta('§1 리뷰비 — 시작일 기준 구간표 > 공고 값 > 탭 값 · work_orders.review_fee(9999)는 읽지 않는다', async () => {
    const out = await feed.works(pg);
    assert.strictEqual(byId(out, 'wo_plain').review_fee_unit, 1000);
    assert.strictEqual(byId(out, 'wo_plain').planned_fee, 100000);
    assert.strictEqual(byId(out, 'wo_plain').planned_product, 2200000, 'pay_amount 는 작업 합계 그대로');
    assert.strictEqual(byId(out, 'wo_plain').planned_total, 2300000);
    assert.strictEqual(byId(out, 'wo_sched').review_fee_unit, 800, '시작일 12/02 → 11/01 구간');
    assert.strictEqual(byId(out, 'wo_sched2').review_fee_unit, 1500, '시작일 12/06 → 12/05 구간');
    assert.strictEqual(byId(out, 'wo_tabfee').review_fee_unit, 700);
    assert.strictEqual(byId(out, 'wo_tabfee').planned_fee, 14000);
    const p = byId(out, 'wo_plain');
    assert.deepStrictEqual(Object.keys(p), ['work_order_id', 'sheet_id', 'tab_name', 'tab_label', 'title', 'start_date', 'recruit_count', 'planned_product',
      'review_fee_unit', 'planned_fee', 'planned_total', 'bank', 'closed', 'tab_count', 'open_count', 'open_amount', 'deleted', 'sales_id', 'contract_number',
      'recruit_state', 'filled_count', 'filled_product'], '계약 A 의 키 + 가산 키 tab_count + 결정 552 세 키(맨 뒤)');
    assert.strictEqual(p.sales_id, 'sales-1'); assert.strictEqual(p.contract_number, 'C-1'); assert.strictEqual(p.start_date, '2026-12-02');
  });

  /* ═══ §2 은행 ═══ */
  const B = {};
  B.camp = await mkWork({ id: 'wo_bcamp', campBank: 'kbank', tabBank: '하나은행' });
  B.tab = await mkWork({ id: 'wo_btab', tabBank: '케이뱅크' });
  B.autoK = await mkWork({ id: 'wo_autok', goods: '세금계산서' });
  B.autoH = await mkWork({ id: 'wo_autoh', goods: '현금이체' });
  B.none = await mkWork({ id: 'wo_none' });
  B.adv = await mkWork({ id: 'wo_adv', campBank: 'advertiser' });
  B.advTab = await mkWork({ id: 'wo_advtab', tabBank: '업체입금' });
  B.split = await mkWork({ id: 'wo_split', campBank: 'split_kbank', campFee: 1000, count: 50, pay: 1000000 });
  B.splitHana = await mkWork({ id: 'wo_splith', campBank: 'split_hana', campFee: 1000 });
  B.qna = await mkWork({ id: 'wo_qna', campBank: 'kbank', campFee: 300, count: 10, pay: 50000, kind: 'qna' });
  B.receipt = await mkWork({ id: 'wo_receipt', campBank: 'kbank', campFee: 300, count: 10, pay: 50000, kind: 'receipt' });
  await ta('§2 은행 — 공고 > 탭 > 물건비 자동 · 모르면 null · 업체입금은 advertiser', async () => {
    const out = await feed.works(pg);
    const bank = id => byId(out, id).bank;
    assert.strictEqual(bank('wo_bcamp'), 'kbank', '공고가 탭보다 먼저');
    assert.strictEqual(bank('wo_btab'), 'kbank');
    assert.strictEqual(bank('wo_autok'), 'kbank');
    assert.strictEqual(bank('wo_autoh'), 'hana');
    assert.strictEqual(bank('wo_none'), null);
    assert.strictEqual(bank('wo_adv'), 'advertiser');
    assert.strictEqual(bank('wo_advtab'), 'advertiser');
    assert.strictEqual(bank('wo_split'), 'kbank');
    assert.strictEqual(bank('wo_splith'), 'hana');
  });
  await ta('§2 은행 판정은 입금관리와 같은 함수 — resolveWorkBank 가 listPaymentTargets 의 은행 식과 같은 결과', () => {
    const cases = [['kbank', '하나은행', ''], [null, '케이뱅크', ''], ['', '', '계산서'], ['', '', '현금'], ['hana', '케이뱅크', '계산서'], ['split_kbank', '하나은행', '현금'], ['xyz', '', '']];
    for (const [c, t, g] of cases) {
      const wb = pay.resolveWorkBank({ campRaw: c, tabRaw: t, goodsCostType: g });
      const payout = pay.payoutModeFrom(c, t);
      const expect = payout.mode === 'split' ? payout.bank
        : (pay.normalizeBankChoice(c) || pay.normalizeBankChoice(t) || pay.bankFromGoodsCostType(g) || null);
      assert.strictEqual(wb.bank, expect, JSON.stringify([c, t, g]));
    }
    const src = R('src/services/payment.service.js');
    assert(/const \{ bank, bankSource \} = resolveWorkBank\(/.test(src), '입금 대상 계산이 resolveWorkBank 를 읽어야 한다(사본 금지)');
    assert(!/const bank = goodsByAdvertiser \? payout\.bank/.test(src), '옛 인라인 은행 식으로 되돌아가지 않는다');
  });
  await ta('§2 제품비를 우리가 안 보내는 작업(제품비 업체 · Q&A · 영수증) — 계획 제품비 0, 리뷰비만', async () => {
    const out = await feed.works(pg);
    for (const [id, fee, count] of [['wo_split', 1000, 50], ['wo_qna', 300, 10], ['wo_receipt', 300, 10]]) {
      const w = byId(out, id);
      assert.strictEqual(w.planned_product, 0, id);
      assert.strictEqual(w.planned_total, fee * count, id);
    }
  });

  /* ═══ §3 마감 ═══ */
  const C = {};
  C.open = await mkWork({ id: 'wo_copen', campBank: 'kbank' });
  C.fin = await mkWork({ id: 'wo_cfin', campBank: 'kbank' });
  C.reopened = await mkWork({ id: 'wo_creopen', campBank: 'kbank' });
  C.legacy = await mkWork({ id: 'wo_clegacy', campBank: 'kbank', isClosed: true });
  await db.query(`INSERT INTO trackb_tab_finished (sheet_id, tab_name) VALUES ($1,$2)`, [C.fin.sheet, C.fin.tab]);
  await db.query(`INSERT INTO trackb_tab_finished (sheet_id, tab_name, deleted_at) VALUES ($1,$2,NOW())`, [C.reopened.sheet, C.reopened.tab]);
  await ta('§3 마감 — 🏁 활성 또는 옛 ⬛ · 되돌린 🏁 는 아님', async () => {
    const out = await feed.works(pg);
    assert.strictEqual(byId(out, 'wo_copen').closed, false);
    assert.strictEqual(byId(out, 'wo_cfin').closed, true);
    assert.strictEqual(byId(out, 'wo_creopen').closed, false);
    assert.strictEqual(byId(out, 'wo_clegacy').closed, true);
  });

  /* ═══ §4 남은 줄 ═══ */
  const O = await mkWork({ id: 'wo_open', campBank: 'kbank', campFee: 1000, count: 10, pay: 100000 });   // 줄당 제품비 10,000 + 리뷰비 1,000
  await addRow(O, 1);                                                  // 제출 · 입금 아직 — 남음
  await addRow(O, 2);                                                  // 제출 · 입금 아직 — 남음
  await addRow(O, 3, { paid: true });                                  // 입금 표시(PAID) — 제외
  await addRow(O, 4, { cell: { '입금일': '12/03' } });                  // 입금 칸에 값 — 제외
  await addRow(O, 5, { submitted: false });                            // 미제출 — 제외
  await addRow(O, 6);                                                  // 대량이체 pending 에 담김 — pending 으로만 센다
  await addRow(O, 7);                                                  // 이미 paid 항목 — 제외
  await addRow(O, 8);                                                  // payment_records 있음 — 제외
  await addRow(O, 9);                                                  // 리뷰 안 써서 종결 — 제외
  await db.query(`INSERT INTO payment_records VALUES ($1,$2,8)`, [O.sheet, O.tab]);
  await db.query(`INSERT INTO review_closed_targets VALUES ($1,$2,9,'closed_no_review')`, [O.sheet, O.tab]);
  const { rows: [bt] } = await db.query(`INSERT INTO payment_batches (bank, status, created_by) VALUES ('kbank','downloaded','t') RETURNING id`);
  for (const [row, st, amt] of [[6, 'pending', 11000], [7, 'paid', 11000], [10, 'failed', 11000]]) {
    await db.query(`INSERT INTO payment_batch_items (batch_id, sheet_id, tab_name, row_index, product_price, review_fee, amount, status) VALUES ($1,$2,$3,$4,10000,1000,$5,$6)`,
      [bt.id, O.sheet, O.tab, row, amt, st]);
  }
  const S = await mkWork({ id: 'wo_splitopen', campBank: 'split_kbank', campFee: 1000, count: 5, pay: 500000 });
  await addRow(S, 1, { cell: { '입금일': '업체가 보낸 제품비' } });      // 제품비 업체 — 입금 칸은 업체 기록이라 남은 줄로 센다
  await addRow(S, 2, { paid: true });                                  // split: PAID 표시도 업체 제품비 기록 — 센다
  await ta('§4 남은 줄 — pending + 제출했는데 입금·대량이체 없는 줄(입금 끝남·종결·미제출·실패 항목은 제외)', async () => {
    const w = byId(await feed.works(pg), 'wo_open');
    // 남음: 행1·2(어림) + pending 행6(11,000 그대로) → 건수 3 · 금액 2×(10,000+1,000) + 11,000
    assert.strictEqual(w.open_count, 3);
    assert.strictEqual(w.open_amount, 2 * 11000 + 11000);
  });
  await ta('§4 제품비 업체(split) — 입금 칸·PAID 표시를 풀고 센다 · 줄당 어림 = 리뷰비만', async () => {
    const w = byId(await feed.works(pg), 'wo_splitopen');
    assert.strictEqual(w.open_count, 2);
    assert.strictEqual(w.open_amount, 2 * 1000);
  });
  await ta('§4 줄이 하나도 없는 작업 = 0(null 아님) · 삭제된 작업오더는 null', async () => {
    const out = await feed.works(pg);
    assert.strictEqual(byId(out, 'wo_plain').open_count, 0);
    assert.strictEqual(byId(out, 'wo_plain').open_amount, 0);
  });

  /* ═══ §5 범위 ═══ */
  await mkWork({ id: 'wo_old', campBank: 'kbank', start: '2026-09-30' });
  await mkWork({ id: 'wo_nolink', campBank: 'kbank', link: false });
  await mkWork({ id: 'wo_deleted', campBank: 'kbank', deleted: true });
  await mkWork({ id: 'wo_deleted_nolink', sheet: '', tab: '', deleted: true, link: false });
  await mkWork({ id: 'wo_deleted_old', deleted: true, start: '2026-09-01' });
  const L = await mkWork({ id: 'wo_viaLink', link: false, sheet: 'SL', tab: 'TL', campBank: 'kbank' });
  await db.query(`INSERT INTO trackb_work_order_links (sheet_id, tab_name, work_order_id) VALUES ('SL','TL','wo_viaLink')`);
  await ta('§5 범위 — 10/01 이후 · 연결된 탭만 · 삭제된 오더는 deleted:true(계산 없음)', async () => {
    const out = await feed.works(pg);
    assert(!byId(out, 'wo_old'), '10월 이전 제외');
    assert(!byId(out, 'wo_nolink'), '연결 없는 살아 있는 오더 제외');
    assert(!byId(out, 'wo_deleted_old'), '10월 이전 삭제 오더 제외');
    const d = byId(out, 'wo_deleted');
    assert.strictEqual(d.deleted, true); assert.strictEqual(d.open_count, null); assert.strictEqual(d.open_amount, null);
    const d2 = byId(out, 'wo_deleted_nolink');
    assert.strictEqual(d2.deleted, true); assert.strictEqual(d2.sheet_id, null); assert.strictEqual(d2.bank, null);
    assert.strictEqual(byId(out, 'wo_viaLink').sheet_id, 'SL', '명시 링크로 연결된 오더');
    assert.strictEqual(byId(out, 'wo_viaLink').bank, 'kbank');
    for (const w of out) assert(w.deleted === false || w.deleted === true);
  });
  await ta('§5 개인정보 열을 읽지 않는다', () => {
    const src = R('src/services/paybackLedgerFeed.service.js');
    const body = src.slice(src.indexOf('async function works('), src.indexOf('async function kbankBalance('));
    for (const col of ['reviewer_name', 'phone8_value', 'bank_account', 'account_holder', 'bank_name']) assert(!new RegExp('\\b' + col + '\\b').test(body.replace(/COALESCE\(ri\.phone8[^)]*\)/g, '')), col);
    assert(!/ri\.reviewer_name|ri\.phone8\s*[,)]\s*FROM/.test(body));
  });

  /* ═══ §6 케이뱅크 잔액 ═══ */
  await ta('§6 kbank_balance — 기록이 없으면 null', async () => { assert.strictEqual(await feed.kbankBalance(pg), null); });
  await db.query(`INSERT INTO payment_bank_rows (bank, tid, traded_at, amount, kind, balance) VALUES
    ('kbank','a','2026-12-01T01:00:00Z',1000,'other_out',5000000), ('kbank','b','2026-12-01T05:00:00Z',2000,'bulk_out',4998000),
    ('hana','c','2026-12-01T09:00:00Z',3000,'other_out',1)`);
  await ta('§6 kbank_balance — 케이뱅크 가장 최근 거래의 잔액(하나은행 기록은 안 섞는다)', async () => {
    assert.deepStrictEqual(await feed.kbankBalance(pg), { balance: 4998000, at: '2026-12-01T05:00:00.000Z' });
  });
  await db.query(`INSERT INTO payment_bank_rows (bank, tid, traded_at, amount, kind, balance) VALUES ('kbank','d','2026-12-01T08:00:00Z',10,'other_out',NULL)`);
  await ta('§6 kbank_balance — 가장 최근 거래의 잔액 칸이 비면 null(옛 잔액으로 꾸미지 않는다)', async () => { assert.strictEqual(await feed.kbankBalance(pg), null); });

  /* ═══ §7 라우트 ═══ */
  await ta('§7 summary 라우트 — 기존 키 불변 + works·kbank_balance · works 가 실패하면 그 키만 빠진다', async () => {
    process.env.ORDER_INTAKE_KEY = 'k-test';
    const router = require('../src/routes/order.routes');
    const layer = router.stack.find(l => l.route && l.route.path === '/payback-ledger/summary');
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;
    const call = async () => { const res = { body: null, code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
      await handler({ headers: { 'x-intake-key': 'k-test' }, query: {} }, res, e => { throw e; }); return res; };
    const ok = await call();
    assert.strictEqual(ok.body.ok, true);
    for (const k of ['generated_at', 'batches', 'tabs', 'works', 'kbank_balance']) assert(k in ok.body, k);
    assert(Array.isArray(ok.body.works) && ok.body.works.length > 10);
    const orig = feed.works;
    feed.works = async () => { throw new Error('boom'); };
    try {
      const bad = await call();
      assert.strictEqual(bad.body.ok, true);
      assert(!('works' in bad.body), 'works 계산 실패 — 키를 싣지 않는다(빈 목록 아님)');
      assert('batches' in bad.body && 'tabs' in bad.body && 'kbank_balance' in bad.body);
    } finally { feed.works = orig; delete process.env.ORDER_INTAKE_KEY; }
  });

  /* ═══ §8 한 작업오더에 탭이 여러 개 (리뷰 P1 · 결정 452) ═══ */
  // trackb_work_order_links 의 유일 색인은 탭당이지 오더당이 아니다 — 한 오더가 탭 여럿을 가질 수 있다.
  // 인트라넷은 「탭 하나」 기준으로 나간 돈을 합치므로 여러 탭 오더는 절대 자동 상계 대상이 되면 안 된다(closed:false + tab_count).
  const M = await mkWork({ id: 'wo_multi', campBank: 'kbank', campFee: 1000, count: 10, pay: 100000 });          // 주 탭(직접 연결)
  const M2 = await mkWork({ id: 'wo_multi_x2', sheet: 'SM2', tab: 'TM2', campBank: 'kbank', campFee: 1000, link: false, start: '2026-09-01' });   // 두 번째 탭의 설정 보관용(10월 이전 오더 · 피드에 안 나감)
  await db.query(`INSERT INTO trackb_work_order_links (sheet_id, tab_name, work_order_id) VALUES ('SM2','TM2','wo_multi')`);
  await db.query(`INSERT INTO trackb_tab_finished (sheet_id, tab_name) VALUES ($1,$2), ('SM2','TM2')`, [M.sheet, M.tab]);   // 두 탭 모두 마감
  await addRow(M, 1);                    // 주 탭에 남은 줄 1
  await addRow({ sheet: 'SM2', tab: 'TM2' }, 1); await addRow({ sheet: 'SM2', tab: 'TM2' }, 2);   // 두 번째 탭에 남은 줄 2
  await ta('§8 탭이 둘인 오더 — closed:false(두 탭 다 마감이어도) · tab_count 2 · 남은 줄은 두 탭을 합친다 · 보이는 탭은 주 탭(명시 링크 우선)', async () => {
    const out = await feed.works(pg);
    const w = byId(out, 'wo_multi');
    assert.strictEqual(w.tab_count, 2);
    assert.strictEqual(w.closed, false, '여러 탭 오더는 자동 상계 대상이 아니다');
    assert.strictEqual(w.open_count, 3, '주 탭 1 + 두 번째 탭 2');
    assert.strictEqual(w.open_amount, 3 * (10000 + 1000));
    assert.strictEqual(w.sheet_id, 'SM2', '명시 Track B 링크가 직접 연결보다 먼저(주 탭)');
    // 탭이 하나뿐인 오더는 종전 그대로
    assert.strictEqual(byId(out, 'wo_cfin').tab_count, 1);
    assert.strictEqual(byId(out, 'wo_cfin').closed, true);
    assert.strictEqual(byId(out, 'wo_copen').closed, false);
  });
  await ta('§8 탭이 둘이고 한쪽만 마감이어도 closed:false · 삭제된 오더는 tab_count 0', async () => {
    await db.query(`DELETE FROM trackb_tab_finished WHERE sheet_id = 'SM2'`);
    const out = await feed.works(pg);
    assert.strictEqual(byId(out, 'wo_multi').closed, false);
    assert.strictEqual(byId(out, 'wo_multi').tab_count, 2);
    assert.strictEqual(byId(out, 'wo_deleted_nolink').tab_count, 0);
  });

  /* ═══ §9 공고 리뷰비 구간표 조회가 실패하면 works 를 싣지 않는다 (리뷰 P2) ═══ */
  await ta('§9 구간표 조회 실패 — works() 가 거절(조용히 공고 값으로 계산하지 않는다) · 입금대상 쪽 로더는 종전대로 값을 돌려준다', async () => {
    const failing = { ...pg, query: (sql, params) => /campaign_fee_schedules/.test(String(sql)) ? Promise.reject(new Error('schedule boom')) : pg.query(sql, params) };
    await assert.rejects(() => feed.works(failing), /구간표|schedule/);
    // 입금관리(listPaymentTargets)가 읽는 로더는 실패를 삼키고 공고 값으로 계속한다 — 동작 불변
    const meta = await pay.loadWorkPayoutMeta(failing, [W.sched.sheet], [W.sched.tab]);
    const k = W.sched.sheet + '||' + W.sched.tab;
    assert.deepStrictEqual(meta.campMap[k].schedules, [], '구간표를 못 읽으면 빈 목록(종전 동작)');
    assert.strictEqual(meta.campMap[k].reviewFee, 500);
    assert.strictEqual(Object.keys(meta.campMap).join(), k, '표시용 실패 표식은 열거되지 않는다(키 목록 불변)');
    assert.strictEqual(meta.failed, true, '피드가 볼 수 있는 실패 표식');
    const okMeta = await pay.loadWorkPayoutMeta(pg, [W.sched.sheet], [W.sched.tab]);
    assert.strictEqual(okMeta.failed, false);
    assert.strictEqual((await feed.works(pg)).length > 10, true, '정상일 때는 그대로');
  });

  /* ═══ §10 「미입금 정정」을 읽는다 (리뷰 P1) ═══ */
  // 입금일을 잘못 적어 지운 줄: payment_records 는 남고, 관리자가 is_paid=false 정정(participant_edits)을 남긴다 →
  // 입금 대상 목록은 정정보다 오래된 원장을 무시한다. 피드도 같은 조건으로 남은 줄로 센다.
  const K = await mkWork({ id: 'wo_corr', campBank: 'kbank', campFee: 1000, count: 10, pay: 100000 });
  const KS = await mkWork({ id: 'wo_corr_split', campBank: 'split_kbank', campFee: 1000, count: 10, pay: 100000 });
  const corr = async (w, row, { at, by = '관리자', paidAt = '2026-12-01T01:00:00Z', anchorKey = 'ik-' + row } = {}) => {
    await db.query(`INSERT INTO campaign_participants (sheet_id, tab_name, seq, identity_key) VALUES ($1,$2,$3,$4)`, [w.sheet, w.tab, row, anchorKey]);
    await db.query(`INSERT INTO payment_records (sheet_id, tab_name, row_index, paid_at) VALUES ($1,$2,$3,$4)`, [w.sheet, w.tab, row, paidAt]);
    if (at) await db.query(`INSERT INTO participant_edits (sheet_id, tab_name, anchor_type, anchor_value, field, kind, value_bool, created_by, created_at)
      VALUES ($1,$2,'identity',$3,'is_paid','bool',FALSE,$4,$5)`, [w.sheet, w.tab, anchorKey, by, at]);
  };
  await addRow(K, 1); await corr(K, 1, { at: '2026-12-01T05:00:00Z' });                       // 원장 → 이후 정정 = 남은 줄
  await addRow(K, 2); await corr(K, 2);                                                       // 원장만(정정 없음) = 나간 돈
  await addRow(K, 3); await corr(K, 3, { at: '2026-12-01T05:00:00Z' });                       // 정정 뒤에 새 원장이 또 생김 = 나간 돈
  await db.query(`INSERT INTO payment_records (sheet_id, tab_name, row_index, paid_at) VALUES ($1,$2,3,'2026-12-01T09:00:00Z')`, [K.sheet, K.tab]);
  await addRow(K, 4); await corr(K, 4, { at: '2026-12-01T05:00:00Z', by: '업체#홍' });        // 업체가 자기 기록을 비운 것 = 우리 원장을 푸는 정정이 아님
  await addRow(K, 5); await corr(K, 5, { at: '2026-11-30T05:00:00Z' });                       // 원장보다 이른 정정 = 무시(나간 돈)
  await addRow(KS, 1); await corr(KS, 1, { at: '2026-12-01T05:00:00Z' });                     // 제품비 업체 작업은 정정 예외를 쓰지 않는다(원장이 있으면 나간 돈)
  await ta('§10 정정된 줄 — 정정이 더 늦은 원장만 풀려 남은 줄로 센다(입금 대상 목록과 같은 조건)', async () => {
    const w = byId(await feed.works(pg), 'wo_corr');
    assert.strictEqual(w.open_count, 1, '행 1 만 남은 줄');
    assert.strictEqual(w.open_amount, 11000);
  });
  await ta('§10 제품비 업체(split) — 입금 대상 목록과 같게 원장 예외를 쓰지 않는다(원장이 있으면 우리 리뷰비는 나간 돈) → 센 줄 0', async () => {
    const w = byId(await feed.works(pg), 'wo_corr_split');
    assert.strictEqual(w.open_count, 0);
  });
  await ta('§10 같은 조건 한 벌 — payment.paymentRecordLockSql 을 입금 대상 목록과 피드가 함께 읽는다(사본 0)', async () => {
    const payRepo = R('src/services/payment.service.js');
    const feedSrc = R('src/services/paybackLedgerFeed.service.js');
    assert(/function paymentRecordLockSql\(/.test(payRepo));
    assert(/paymentRecordLockSql\(inSplit\)/.test(payRepo), '입금 대상 목록이 같은 함수를 읽는다');
    assert(/paymentRecordLockSql,/.test(payRepo), 'export');
    assert(/paymentRecordLockSql\(/.test(feedSrc), '피드가 같은 함수를 읽는다');
    assert(!/pe\.field = 'is_paid'/.test(feedSrc), '정정 조건을 피드에 베끼지 않는다');
    assert.strictEqual((payRepo.match(/pe\.field = 'is_paid' AND pe\.kind = 'bool'/g) || []).length, 1, '정정 조건은 payment.service 에 한 군데');
  });

  /* ═══ §11 계약(sales_id·contract_number) = 그 작업 탭의 활성 정산 연결 > 작업오더 칸 (결정 539 · 290 5번과 같은 우선순위) ═══ */
  const addLink = (w, sales, contract, o = {}) => db.query(
    `INSERT INTO trackb_settlement_links (sheet_id, tab_name, sales_id, contract_number, deleted_at) VALUES ($1,$2,$3,$4,$5)`,
    [w.sheet, w.tab, sales, contract, o.deleted ? '2026-12-02T00:00:00Z' : null]);
  const K1 = await mkWork({ id: 'wo_k_over', campBank: 'kbank', sales: 'sales-WO', contract: 'C-WO' }); await addLink(K1, 'sales-LINK', 'C-LINK');
  const K2 = await mkWork({ id: 'wo_k_only', campBank: 'kbank' }); await addLink(K2, 'sales-LINK2', 'C-LINK2');
  const K3 = await mkWork({ id: 'wo_k_gone', campBank: 'kbank', sales: 'sales-WO3', contract: 'C-WO3' }); await addLink(K3, 'sales-GONE', 'C-GONE', { deleted: true });
  const K4 = await mkWork({ id: 'wo_k_blank', campBank: 'kbank', sales: 'sales-WO4', contract: 'C-WO4' }); await addLink(K4, '', 'C-X');
  const K5 = await mkWork({ id: 'wo_k_multi', campBank: 'kbank', sales: 'sales-WO5', contract: 'C-WO5' });   // 직접 연결 탭 K5 + 명시 링크 탭(주 탭)
  await db.query(`INSERT INTO trackb_work_order_links (sheet_id, tab_name, work_order_id) VALUES ('SK5B','TK5B','wo_k_multi')`);
  await addLink(K5, 'sales-LINK5', 'C-LINK5');                      // 연결은 주 탭이 아닌 두 번째 탭에만
  await ta('§11 작업보드에서 이은 계약이 작업오더 칸보다 먼저 · 연결만 있어도 보인다 · 지운 연결·빈 연결은 작업오더 칸으로', async () => {
    const out = await feed.works(pg);
    const pick = id => [byId(out, id).sales_id, byId(out, id).contract_number];
    assert.deepStrictEqual(pick('wo_k_over'), ['sales-LINK', 'C-LINK'], '연결 > 작업오더 칸(둘이 달라도 연결 · 계약번호도 연결 것)');
    assert.deepStrictEqual(pick('wo_k_only'), ['sales-LINK2', 'C-LINK2'], '작업오더 칸이 비어도 연결의 계약이 보인다');
    assert.deepStrictEqual(pick('wo_k_gone'), ['sales-WO3', 'C-WO3'], '소프트삭제된 연결은 보지 않는다');
    assert.deepStrictEqual(pick('wo_k_blank'), ['sales-WO4', 'C-WO4'], 'sales_id 가 빈 연결은 연결로 치지 않는다');
    assert.deepStrictEqual(pick('wo_plain'), ['sales-1', 'C-1'], '연결 없음 = 종전 그대로');
    assert.deepStrictEqual(pick('wo_deleted'), [null, ''], '삭제된 오더·연결 없음 = null');
  });
  await ta('§11 탭이 여럿이면 처음 연결이 있는 탭의 계약(주 탭에 없으면 다음 탭) · 응답 키는 그대로', async () => {
    const out = await feed.works(pg), m = byId(out, 'wo_k_multi');
    assert.strictEqual(m.tab_count, 2); assert.strictEqual(m.sheet_id, 'SK5B', '주 탭은 명시 링크');
    assert.deepStrictEqual([m.sales_id, m.contract_number], ['sales-LINK5', 'C-LINK5']);
    assert.deepStrictEqual(Object.keys(byId(out, 'wo_k_over')), Object.keys(byId(out, 'wo_plain')), '키 목록 불변');
  });
  await ta('§11 정산 연결 표를 못 읽으면 works 전체를 싣지 않는다(작업오더 칸으로 슬쩍 대신하지 않는다)', async () => {
    const failing = { ...pg, query: (sql, params) => /FROM trackb_settlement_links/.test(String(sql)) ? Promise.reject(new Error('link boom')) : pg.query(sql, params) };
    await assert.rejects(() => feed.works(failing), /link boom/);
  });

  /* ═══ §12 모집 상태 · 채워진 줄 · 채워진 줄의 상품값 (결정 552) ═══ */
  const addCamp = (w, id, o = {}) => db.query(
    `INSERT INTO recruit_campaigns (id, title, linked_sheet_id, linked_tab_name, transfer_bank, work_kind, status, archived_at) VALUES ($1,'c',$2,$3,$4,$5,$6,$7)`,
    [id, w.sheet, w.tab, o.bank === undefined ? 'kbank' : o.bank, o.kind || null, o.status || 'active', o.archived ? '2026-12-20T00:00:00Z' : null]);
  let seatSeq = 0;
  async function addSeat(w, o = {}) {
    const n = ++seatSeq;
    let orderId = null;
    if (o.orderPrice !== undefined) {
      orderId = 'os_' + n;
      await db.query(`INSERT INTO order_submissions (id, sheet_id, price, deleted_at) VALUES ($1,'campaign:x',$2,$3)`,
        [orderId, o.orderPrice, o.orderDeleted ? '2026-12-03T00:00:00Z' : null]);
    }
    const { rows: [p] } = await db.query(
      `INSERT INTO campaign_participants (sheet_id, tab_name, seq, reviewer_name, recipient_name, phone8, order_submission_id, row_json, deleted_at, active, identity_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [w.sheet, w.tab, n, o.name === undefined ? '가짜리뷰어' : o.name, o.recipient || null, o.phone || null, orderId,
        o.cell === undefined ? null : JSON.stringify({ '결제금액': o.cell }), o.deleted ? '2026-12-03T00:00:00Z' : null, o.active !== false,
        o.identity || null]);
    /* 작업보드에서 사람 칸에 손으로 적은 값 — 줄 원본은 빈 채로 편집 원장에만 남는다. 앵커 = 물리행(manual) 또는 identity_key */
    if (o.typed !== undefined) {
      const t = o.typed;
      await db.query(
        `INSERT INTO participant_edits (sheet_id, tab_name, anchor_type, anchor_value, field, kind, value_text, reverted_at) VALUES ($1,$2,$3,$4,$5,'text',$6,$7)`,
        [w.sheet, w.tab, t.anchor || 'manual', t.anchor === 'identity' ? o.identity : String(p.id), t.field || 'reviewer_name',
          t.value === undefined ? '손입력이름' : t.value, t.reverted ? '2026-12-04T00:00:00Z' : null]);
    }
    if (o.edit !== undefined) {
      await db.query(`INSERT INTO participant_edits (sheet_id, tab_name, anchor_type, anchor_value, field, kind, value_text) VALUES ($1,$2,$3,$4,'col:결제금액','text',$5)`,
        [w.sheet, w.tab, orderId ? 'order' : 'manual', orderId || String(p.id), o.edit]);
    }
  }
  /* 작업 하나 + 공고(기본 = 보관됨 → ended) + 줄들. 모집 10명 · 계획 제품비 100,000 → 평균 10,000 */
  async function mkRecruit(id, { camps = [{ archived: true }], seats = [], count = 10, pay = 100000, deleted = false } = {}) {
    const w = await mkWork({ id, count, pay, deleted });
    for (let i = 0; i < camps.length; i++) await addCamp(w, `rc_${id}_${i}`, camps[i]);
    for (const s of seats) await addSeat(w, s);
    return w;
  }
  const facts = async id => { const w = byId(await feed.works(pg), id); return [w.recruit_state, w.filled_count, w.filled_product]; };
  const TWO = () => [{ cell: '1000' }, { cell: '2000' }, { name: null }];   // 채워진 줄 2 + 빈 줄 1

  /* 상품값은 「끝남 · 마감 아님」 작업 중 덜 찬 것 + 다 찼거나 넘친 케이뱅크 것만 — 끝난 작업 전부의 줄을 읽으면 피드가 느려진다(결정 555).
     ★ 이 네 시험은 §12 맨 앞이어야 한다(아직 대상 작업이 하나도 없어야 「대상 없음」을 볼 수 있다). */
  const moneyQueries = async () => {
    const seen = { rows: [], board: [] };
    await feed.works({ ...pg, query: (sql, params) => {
      if (/payback_filled_rows/.test(String(sql))) seen.rows.push(params);
      if (/jsonb_to_recordset/.test(String(sql))) seen.board.push(JSON.parse(params[0]).map(r => r.sheetId));
      return pg.query(sql, params);
    } });
    return seen;
  };
  const rClosed = await mkRecruit('r_closed', { seats: TWO() });
  await db.query(`INSERT INTO trackb_tab_finished (sheet_id, tab_name) VALUES ($1,$2)`, [rClosed.sheet, rClosed.tab]);
  const rOld = await mkRecruit('r_closed_old', { seats: TWO() });
  await db.query(`UPDATE tab_configs SET is_closed = TRUE WHERE sheet_id = $1 AND tab_name = $2`, [rOld.sheet, rOld.tab]);
  const rClosedFull = await mkRecruit('r_closed_full', { count: 2, seats: TWO() });
  await db.query(`INSERT INTO trackb_tab_finished (sheet_id, tab_name) VALUES ($1,$2)`, [rClosedFull.sheet, rClosedFull.tab]);
  await mkRecruit('r_hana_full', { count: 2, camps: [{ archived: true, bank: 'hana' }], seats: TWO() });
  await mkRecruit('r_adv_full', { count: 1, camps: [{ archived: true, bank: 'advertiser' }], seats: TWO() });
  await ta('§12 마감된 작업(🏁 · 옛 ⬛) = filled_product null', async () => {
    assert.deepStrictEqual(await facts('r_closed'), ['ended', 2, null]);
    assert.deepStrictEqual(await facts('r_closed_old'), ['ended', 2, null]);
    assert.deepStrictEqual(await facts('r_closed_full'), ['ended', 2, null], '다 채운 케이뱅크도 마감이면 null');
  });
  await ta('§12 다 채웠거나 넘친 작업이라도 케이뱅크가 아니면(하나·업체입금) filled_product null', async () => {
    assert.deepStrictEqual(await facts('r_hana_full'), ['ended', 2, null]);
    assert.deepStrictEqual(await facts('r_adv_full'), ['ended', 2, null]);
  });
  await ta('§12 대상 작업이 없으면 줄 조회·작업보드 조회를 하지 않는다', async () => {
    assert.deepStrictEqual(await moneyQueries(), { rows: [], board: [] });
  });
  await ta('§12 줄 조회·작업보드 조회는 대상 작업의 줄만(마감·다른 은행 다 채움 옆에서)', async () => {
    const only = await mkRecruit('r_only', { seats: TWO() });
    assert.deepStrictEqual(await moneyQueries(), { rows: [[[only.sheet], [only.tab]]], board: [[only.sheet, only.sheet]] });
    assert.deepStrictEqual(await facts('r_only'), ['ended', 2, 3000]);
  });

  await mkRecruit('r_full', { count: 2, seats: TWO() });
  await mkRecruit('r_over', { count: 1, seats: TWO() });
  await ta('§12 다 채웠거나 넘친 케이뱅크 작업 = 채워진 줄 전부의 상품값 합(결정 555)', async () => {
    assert.deepStrictEqual(await facts('r_full'), ['ended', 2, 3000]);
    assert.deepStrictEqual(await facts('r_over'), ['ended', 2, 3000]);
  });

  await mkRecruit('r_open', { camps: [{ status: 'active' }], seats: TWO() });
  await mkRecruit('r_draft', { camps: [{ status: 'draft' }], seats: TWO() });
  await mkRecruit('r_paused', { camps: [{ status: 'closed' }], seats: TWO() });
  await mkRecruit('r_ended', { camps: [{ status: 'active', archived: true }], seats: TWO() });
  await mkRecruit('r_two_live', { camps: [{ archived: true }, { status: 'active' }], seats: TWO() });
  await mkRecruit('r_two_mix', { camps: [{ archived: true }, { status: 'draft' }], seats: TWO() });
  await mkRecruit('r_two_done', { camps: [{ archived: true }, { status: 'closed', archived: true }], seats: TWO() });
  await mkRecruit('r_nocamp', { camps: [], seats: TWO() });

  await ta('§12 open — 보관 안 된 모집중 공고 · 상품값은 계산하지 않는다(null)', async () => {
    assert.deepStrictEqual(await facts('r_open'), ['open', 2, null]);
  });
  await ta('§12 hidden(draft) — 게시를 잠깐 끈 공고는 끝난 것이 아니다', async () => {
    assert.deepStrictEqual(await facts('r_draft'), ['hidden', 2, null]);
  });
  await ta('§12 hidden(closed · 보관 안 됨)', async () => {
    assert.deepStrictEqual(await facts('r_paused'), ['hidden', 2, null]);
  });
  await ta('§12 ended — 공고가 전부 보관 · 채워진 줄의 상품값 합', async () => {
    assert.deepStrictEqual(await facts('r_ended'), ['ended', 2, 3000]);
    assert.deepStrictEqual(await facts('r_two_done'), ['ended', 2, 3000], '두 공고 다 보관');
  });
  await ta('§12 공고 둘 중 하나가 아직 모집중 = open', async () => {
    assert.deepStrictEqual(await facts('r_two_live'), ['open', 2, null]);
  });
  await ta('§12 보관 공고 + 보관 안 된 draft = hidden(하나라도 안 끝났으면 ended 아님)', async () => {
    assert.deepStrictEqual(await facts('r_two_mix'), ['hidden', 2, null]);
  });
  await ta('§12 공고 없음 = recruit_state null · 줄 수는 안다', async () => {
    assert.deepStrictEqual(await facts('r_nocamp'), [null, 2, null]);
  });
  const rm = await mkRecruit('r_multi', { seats: TWO() });
  await db.query(`INSERT INTO trackb_work_order_links (sheet_id, tab_name, work_order_id) VALUES ('SRM','TRM','r_multi')`);
  await addCamp({ sheet: 'SRM', tab: 'TRM' }, 'rc_r_multi_x', { archived: true });
  await mkRecruit('r_deleted', { seats: TWO(), deleted: true });
  await ta('§12 탭이 둘인 오더 = 셋 다 null', async () => {
    assert.strictEqual(byId(await feed.works(pg), 'r_multi').tab_count, 2, rm.id);
    assert.deepStrictEqual(await facts('r_multi'), [null, null, null]);
  });
  await ta('§12 삭제된 작업오더 = 셋 다 null', async () => {
    assert.deepStrictEqual(await facts('r_deleted'), [null, null, null]);
  });

  await mkRecruit('r_softdel', { seats: [{ cell: '1000' }, { cell: '2000' }, { cell: '4000', deleted: true }, { cell: '8000', active: false }] });
  await ta('§12 소프트삭제·비활성 줄은 줄 수에도 상품값에도 넣지 않는다', async () => {
    assert.deepStrictEqual(await facts('r_softdel'), ['ended', 2, 3000]);
  });
  await mkRecruit('r_filled', { seats: [
    { name: '가짜이름', cell: '1' }, { name: null, recipient: '가짜수취', cell: '10' }, { name: null, phone: '99887766', cell: '100' },
    { name: null, orderPrice: '1000' }, { name: '   ', cell: '5000' }, { name: null, cell: '7000' }] });
  await ta('§12 채워진 줄 — 주문 없이 이름·수취인·연락처만 있어도 · 공백·빈 줄은 금액이 있어도 아니다', async () => {
    assert.deepStrictEqual(await facts('r_filled'), ['ended', 4, 1111]);
  });

  /* 작업보드는 빈 준비 줄에 손으로 적은 이름도 사람으로 센다 — 피드가 빠뜨리면 그만큼 덜 보낸다(지급 부족) */
  const blank = o => ({ name: null, ...o });
  /* 줄 조회가 실제로 돌려준 줄(seq) — 줄 수와 상품값 줄이 같은 줄을 보는지 */
  const pricedSeqs = async w => {
    let seqs = [];
    await feed.works({ ...pg, query: async (sql, params) => {
      const res = await pg.query(sql, params);
      if (/payback_filled_rows/.test(String(sql))) seqs = res.rows.filter(r => r.sheetId === w.sheet && r.tabName === w.tab).map(r => r.rowIndex);
      return res;
    } });
    return seqs.sort((a, b) => a - b);
  };
  const seqsOf = async (w, cells) => (await db.query(
    `SELECT seq FROM campaign_participants WHERE sheet_id = $1 AND tab_name = $2 AND row_json->>'결제금액' = ANY($3::text[]) AND deleted_at IS NULL ORDER BY seq`,
    [w.sheet, w.tab, cells])).rows.map(r => r.seq);

  const rTyped = await mkRecruit('r_typed', { seats: [
    blank({ typed: {}, cell: '1500' }),
    blank({ typed: { field: 'phone8', value: '99887766' } }),
    blank({ typed: { field: 'recipient_name' }, cell: '30' }),
    blank({ typed: { reverted: true }, cell: '7000' }),
    blank({ typed: { value: '   ' }, cell: '8000' })] });
  await ta('§12 작업보드에서 빈 줄에 손으로 적은 이름·수취인·연락처 = 채워진 줄 · 상품값 = 표시값, 없으면 계획 평균', async () => {
    assert.deepStrictEqual(await facts('r_typed'), ['ended', 3, 11530]);
  });
  await ta('§12 되돌린 편집·공백만 적은 편집은 세지 않는다 · 줄 수와 상품값 줄이 같은 줄', async () => {
    const seqs = await pricedSeqs(rTyped);
    assert.deepStrictEqual([seqs.length, (await facts('r_typed'))[1]], [3, 3]);
    const excluded = await seqsOf(rTyped, ['7000', '8000']);
    assert.strictEqual(excluded.length, 2);
    for (const s of excluded) assert(!seqs.includes(s), String(s));
  });
  /* identity 앵커 — 편집 원장은 신원키에 매달린다. 같은 탭의 살아 있는 줄에 신원키가 겹치면 어느 줄인지 몰라 무시(작업보드와 같음).
     지운 줄·다른 탭의 같은 신원키는 겹침이 아니다 */
  const typedBy = (identity, cell, o = {}) => blank({ identity, cell, typed: { anchor: 'identity' }, ...o });
  const rIdent = await mkRecruit('r_typed_ident', { seats: [
    typedBy('key-a', '200'), blank({ identity: 'key-a', cell: '900', deleted: true }),
    typedBy('key-dup', '9000'), blank({ identity: 'key-dup', cell: '9001' })] });
  const rIdent2 = await mkRecruit('r_typed_ident2', { seats: [typedBy('key-a', '400')] });
  await ta('§12 신원키 편집 — 살아 있는 줄에서만 겹침을 본다(지운 줄·다른 탭의 같은 키는 무관) · 겹치면 안 셈', async () => {
    assert.deepStrictEqual(await facts('r_typed_ident'), ['ended', 1, 200]);
    assert.deepStrictEqual(await facts('r_typed_ident2'), ['ended', 1, 400]);
    assert.deepStrictEqual(await pricedSeqs(rIdent), await seqsOf(rIdent, ['200']));
    assert.deepStrictEqual(await pricedSeqs(rIdent2), await seqsOf(rIdent2, ['400']));
  });

  await mkRecruit('r_p_board', { seats: [{ cell: '12,300원', orderPrice: '99999' }] });
  await mkRecruit('r_p_edit', { seats: [{ cell: '12000', edit: '9,000' }, { cell: '12000', orderPrice: '12000', edit: '8000' }] });
  await mkRecruit('r_p_order', { seats: [{ orderPrice: '7,700원' }, { cell: '', orderPrice: '1100' }] });
  await mkRecruit('r_p_avg', { seats: [{}, { cell: '미정' }], pay: 100004 });
  await mkRecruit('r_p_zero', { seats: [{ cell: '0', orderPrice: '5000' }, { cell: '0원' }] });
  await mkRecruit('r_p_orderdel', { seats: [{ orderPrice: '99999', orderDeleted: true }] });
  await ta('§12 상품값 ① 작업보드 표시값(주문 금액보다 먼저)', async () => { assert.deepStrictEqual(await facts('r_p_board'), ['ended', 1, 12300]); });
  await ta('§12 상품값 ① 작업보드에서 고친 값(줄 앵커 · 주문 앵커)', async () => { assert.deepStrictEqual(await facts('r_p_edit'), ['ended', 2, 17000]); });
  await ta('§12 상품값 ② 표시값이 없으면 연결 주문 금액(campaign:* 원장도 줄의 주문 id 로)', async () => { assert.deepStrictEqual(await facts('r_p_order'), ['ended', 2, 8800]); });
  await ta('§12 상품값 ③ 둘 다 없으면 계획 평균 round(계획 제품비 ÷ 모집인원)', async () => { assert.deepStrictEqual(await facts('r_p_avg'), ['ended', 2, 20000]); });
  await ta('§12 상품값 — 표시값이 명시적 0 이면 0(주문 금액·평균으로 채우지 않는다)', async () => { assert.deepStrictEqual(await facts('r_p_zero'), ['ended', 2, 0]); });
  await ta('§12 상품값 — 삭제된 주문의 금액은 쓰지 않는다(평균)', async () => { assert.deepStrictEqual(await facts('r_p_orderdel'), ['ended', 1, 10000]); });

  await mkRecruit('r_split', { camps: [{ archived: true, bank: 'split_kbank' }], seats: TWO() });
  await mkRecruit('r_qna', { camps: [{ archived: true, kind: 'qna' }], seats: TWO() });
  await mkRecruit('r_booking', { camps: [{ archived: true, kind: 'booking' }], seats: TWO() });
  await mkRecruit('r_norows', { seats: [] });
  await mkRecruit('r_allblank', { seats: [{ name: null }, { name: null }] });
  await mkRecruit('r_nocount', { count: 0, seats: [{}] });
  await ta('§12 우리가 상품값을 안 보내는 작업(제품비 업체 · Q&A) = 0', async () => {
    assert.deepStrictEqual(await facts('r_split'), ['ended', 2, 0]);
    assert.deepStrictEqual(await facts('r_qna'), ['ended', 2, 0]);
  });
  await ta('§12 예약리뷰 = filled_product null(줄마다 규칙이 다르다)', async () => { assert.deepStrictEqual(await facts('r_booking'), ['ended', 2, null]); });
  await ta('§12 표에 줄이 하나도 없으면 filled_count null(0 아님)', async () => { assert.deepStrictEqual(await facts('r_norows'), ['ended', null, null]); });
  await ta('§12 줄은 있는데 채워진 줄이 없으면 0 · 0', async () => { assert.deepStrictEqual(await facts('r_allblank'), ['ended', 0, 0]); });
  await ta('§12 모집 0 + 금액 아는 줄 없음 = null(0 으로 꾸미지 않고 0 으로 나누지 않는다)',async () => { assert.deepStrictEqual(await facts('r_nocount'), ['ended', 1, null]); });

  /* ═══ §13 다 찼거나 넘친 끝난 작업 — 계획 합계를 믿지 않는다(결정 555) ═══ */
  /* 사고 모양: 모집 9 → 3 으로 줄였는데 pay_amount 는 9명 합계(900,000) 그대로 → 계획 평균 300,000 은 3배 */
  const inc = await mkRecruit('r_incident', { count: 9, pay: 900000, seats: [{ cell: '90000' }, { cell: '95000' }, { cell: '100000' }] });
  await db.query(`UPDATE tab_configs SET review_fee = 1000 WHERE sheet_id = $1 AND tab_name = $2`, [inc.sheet, inc.tab]);
  await addRow(inc, 1); await addRow(inc, 2);                        // 남은 줄 2
  const { rows: [bt13] } = await db.query(`INSERT INTO payment_batches (bank, status, created_by) VALUES ('kbank','downloaded','t') RETURNING id`);
  await db.query(`INSERT INTO payment_batch_items (batch_id, sheet_id, tab_name, row_index, product_price, review_fee, amount, status) VALUES ($1,$2,$3,3,49000,1000,50000,'pending')`,
    [bt13.id, inc.sheet, inc.tab]);                                  // 대량이체에 담긴 줄 1 — 담긴 금액 그대로
  await ta('§13 모집을 9 → 3 으로 줄인 작업 — 상품값 = 실제 3줄 합 · 남은 돈 어림도 실제 평균', async () => {
    await db.query(`UPDATE work_orders SET recruit_count = 3 WHERE id = 'r_incident'`);
    const w = byId(await feed.works(pg), 'r_incident');
    assert.deepStrictEqual([w.recruit_state, w.filled_count, w.filled_product], ['ended', 3, 285000]);
    assert.strictEqual(w.open_count, 3);
    assert.strictEqual(w.open_amount, 2 * (95000 + 1000) + 50000);
    assert.deepStrictEqual([w.planned_product, w.planned_total], [900000, 903000], '다른 값은 그대로');
  });
  await mkRecruit('r_f_mean', { count: 4, pay: 900000, seats: [{ cell: '1000' }, { orderPrice: '2,001원' }, {}, { cell: '미정' }] });
  await mkRecruit('r_f_zeromean', { count: 3, pay: 900000, seats: [{ cell: '0' }, { cell: '3000' }, {}] });
  await mkRecruit('r_f_nocountmean', { count: 0, pay: 900000, seats: [{ cell: '500' }, {}] });
  await ta('§13 금액 모르는 줄 = 같은 작업의 아는 금액(0 제외) 평균(반올림) — 계획 평균이 아니다', async () => {
    assert.deepStrictEqual(await facts('r_f_mean'), ['ended', 4, 1000 + 2001 + 1501 + 1501]);
    assert.deepStrictEqual(await facts('r_f_zeromean'), ['ended', 3, 6000], '0원 줄은 0 으로 더하고 평균에는 안 넣는다');
    assert.deepStrictEqual(await facts('r_f_nocountmean'), ['ended', 2, 1000], '모집 0 이어도 아는 평균');
  });
  const fUnknown = await mkRecruit('r_f_unknown', { count: 2, seats: [{}, { cell: '미정' }] });
  await mkRecruit('r_f_zerounknown', { count: 2, seats: [{ cell: '0' }, {}] });
  await mkRecruit('r_f_allzero', { count: 2, pay: 900000, seats: [{ cell: '0', orderPrice: '5000' }, { cell: '0원' }] });
  await addRow(fUnknown, 1);
  await ta('§13 아는 금액이 하나도 없고 모르는 줄이 있으면 null(0·계획 평균 금지) · 남은 돈 어림은 종전대로', async () => {
    assert.deepStrictEqual(await facts('r_f_unknown'), ['ended', 2, null]);
    assert.deepStrictEqual(await facts('r_f_zerounknown'), ['ended', 2, null]);
    assert.strictEqual(byId(await feed.works(pg), 'r_f_unknown').open_amount, 50000);
  });
  await ta('§13 전부 명시적 0 = 아는 값 0', async () => { assert.deepStrictEqual(await facts('r_f_allzero'), ['ended', 2, 0]); });
  const fNoFilled = await mkRecruit('r_f_nofilled', { seats: [{ name: null }] });
  await addRow(fNoFilled, 1);
  await ta('§13 채워진 줄이 0 이면 남은 돈 어림은 종전대로(0 으로 나누지 않는다)', async () => {
    const w = byId(await feed.works(pg), 'r_f_nofilled');
    assert.deepStrictEqual([w.filled_count, w.filled_product, w.open_amount], [0, 0, 10000]);
  });

  await ta('§12 작업이 늘어도 조회 수는 그대로(작업마다 조회하지 않는다)', async () => {
    let n = 0;
    const counting = { ...pg, query: (sql, params) => { n++; return pg.query(sql, params); } };
    await feed.works(counting);
    const before = n; n = 0;
    await mkRecruit('r_more', { seats: TWO() });
    await feed.works(counting);
    assert.strictEqual(n, before);
  });

  const strip3 = w => { const { recruit_state, filled_count, filled_product, ...rest } = w; return rest; };
  const noOpen = w => { const { open_amount, ...rest } = strip3(w); return rest; };
  for (const [label, pattern] of [['상태 조회', /payback_recruit_state/], ['줄 조회', /payback_filled_rows/], ['작업보드 금액 조회', /jsonb_to_recordset/]]) {
    await ta(`§12 ${label} 실패 — 모든 작업에서 세 키만 null · 남은 돈 어림은 계획 평균으로 · 다른 값 그대로 · 경고 로그`, async () => {
      const { logger } = require('../src/utils/logger');
      let okFired = 0, failFired = 0;
      const good = await feed.works(pg, { onFactsFailed: () => { okFired++; } });   // 공고 없음·탭 여럿의 null 은 실패가 아니다
      const warns = [], orig = logger.warn;
      logger.warn = m => { warns.push(String(m)); };
      let bad, hits = 0;
      try {
        bad = await feed.works({ ...pg, query: (sql, params) => (pattern.test(String(sql)) ? (hits++, Promise.reject(new Error('facts boom'))) : pg.query(sql, params)) },
          { onFactsFailed: () => { failFired++; } });
      } finally { logger.warn = orig; }
      assert(hits > 0, '그 조회가 실제로 있어야 한다');
      assert.deepStrictEqual([okFired, failFired], [0, 1], '실패했을 때만 한 번 알린다');
      assert(warns.some(m => /facts boom/.test(m)), '경고 로그');
      for (const w of bad) assert.deepStrictEqual([w.recruit_state, w.filled_count, w.filled_product], [null, null, null], w.work_order_id);
      assert.deepStrictEqual(bad.map(w => Object.keys(w)), good.map(w => Object.keys(w)), '키 목록 불변');
      assert.deepStrictEqual(bad.map(noOpen), good.map(noOpen), '다른 값 불변');
      /* 결정 555 — 상품값을 모르면 open_amount 만 계획 평균 어림으로 돌아간다(실제 평균과 다른 작업은 r_incident 하나) */
      assert.deepStrictEqual(bad.map(w => w.open_amount),
        good.map(w => (w.work_order_id === 'r_incident' ? 2 * (300000 + 1000) + 50000 : w.open_amount)));
    });
  }
  await ta('§12 개인정보를 싣지 않는다 — 줄의 이름·수취인·연락처·계좌가 응답에 없다', async () => {
    const out = await feed.works(pg);
    const text = JSON.stringify(out);
    for (const v of ['가짜리뷰어', '가짜이름', '가짜수취', '99887766', '손입력이름']) assert(!text.includes(v), v);
    for (const w of out) for (const k of Object.keys(w)) assert(!/name$|phone|account|holder/.test(k) || k === 'tab_name', k);
  });

  await ta('§12 진짜 마이그레이션 스키마에서도 세 값이 나온다(칸 이름이 틀리면 조용히 null 이 되므로)', async () => {
    const real = new PGlite();
    const dir = path.join(ROOT, 'migrations');
    const strip = sql => sql.replace(/CREATE EXTENSION[^;]*;/gi, '').replace(/CREATE INDEX[^;]*gin_trgm_ops[^;]*;/gi, '');
    for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
      const sql = fs.readFileSync(path.join(dir, f), 'utf8');
      try { await real.exec(sql); } catch (_) { try { await real.exec(strip(sql)); } catch (_) { /* 이 시험과 무관한 파일 */ } }
    }
    await real.query(`INSERT INTO work_orders (id, title, status, start_date, recruit_count, pay_amount, linked_tab_sheet_id, linked_tab_name)
      VALUES ('wo_real','작업','reviewing','2026-12-02',10,100000,'SREAL','TREAL')`);
    await real.query(`INSERT INTO recruit_campaigns (id, title, linked_sheet_id, linked_tab_name, status, archived_at) VALUES ('rc_real','c','SREAL','TREAL','closed',NOW())`);
    const { rows: [os] } = await real.query(`INSERT INTO order_submissions (sheet_id, tab_name, price) VALUES ('campaign:x','TREAL','7700') RETURNING id`);
    await real.query(`INSERT INTO campaign_participants (sheet_id, tab_name, seq, reviewer_name, order_submission_id) VALUES ('SREAL','TREAL',1,'가짜',$1), ('SREAL','TREAL',2,'가짜',NULL)`, [os.id]);
    const { rows: [typed] } = await real.query(`INSERT INTO campaign_participants (sheet_id, tab_name, seq, source) VALUES ('SREAL','TREAL',3,'manual') RETURNING id`);
    await real.query(`INSERT INTO participant_edits (sheet_id, tab_name, anchor_type, anchor_value, field, kind, value_text)
      VALUES ('SREAL','TREAL','manual',$1,'reviewer_name','text','손입력이름')`, [String(typed.id)]);
    const w = byId(await feed.works(adapter(real)), 'wo_real');
    assert.deepStrictEqual([w.recruit_state, w.filled_count, w.filled_product], ['ended', 3, 27700]);
    await real.close();
  });
  await ta('§12 채워진 줄 조건은 filledOverlaySql 을 부른다(줄 수·상품값 줄 둘 다 · 사본 금지)', async () => {
    const src = R('src/services/paybackLedgerFeed.service.js');
    assert.strictEqual((src.match(/\$\{filledOverlaySql\('cp'\)\}/g) || []).length, 2, '줄 수와 상품값 줄');
    assert(!/\bfilledSql\(/.test(src), '원본 칸만 보는 판을 다시 쓰지 않는다');
    assert(/\$\{anchorColsSql\('p'\)\}/.test(src), '앵커 칸도 단일 출처');
    assert(!/recipient_name/.test(src), '채워진 줄 조건을 피드에 베끼지 않는다');
  });

  /* ═══ §14 모집 인원과 상품 목록의 인원이 어긋난 오더 — 계획 제품비는 공고 옵션 합으로 (결정 559) ══ */
  // 사고 모양: 공고 창이 모집 인원만 오더에 썼다 → recruit_count 는 새 값, product_options_json·pay_amount 는 옛 인원분.
  // 기본 = 9명(A 6 · B 3)으로 접수해 120,000원이던 오더를 3명으로 줄임. 공고 옵션 = 2명×10,000 + 1명×20,000 = 40,000.
  // ★ 이 절은 파일 맨 뒤여야 한다 — 앞 절에는 어긋난 오더가 없어 「대상 없음」의 조회 수를 여기서 잰다.
  const list = (counts, extra = {}) => ({ name: '상품', product_mode: 'opt', base: { pay: 10000, count: 999 },
    options: counts.map((count, i) => ({ label: 'O' + i, pay: 10000, count })), ...extra });
  const products = (...items) => JSON.stringify(items);
  const OPTS = () => [{ total: 2, pay: 10000 }, { total: 1, pay: 20000 }];
  async function addPlanCamp(w, campId, o = {}) {
    const { total = 3, opts = OPTS(), link = 'wo', archived = false, tiers = false, kind = null } = o;
    await db.query(
      `INSERT INTO recruit_campaigns (id, title, linked_sheet_id, linked_tab_name, transfer_bank, review_fee, work_kind, status, archived_at, recruit_total, source_work_order_id)
       VALUES ($1,'c',$2,$3,'kbank',1000,$4,'active',$5,$6,$7)`,
      [campId, w.sheet, w.tab, kind, archived ? '2026-12-20T00:00:00Z' : null, total, link === 'camp' ? '' : w.id]);
    if (link !== 'wo') await db.query(`UPDATE work_orders SET linked_campaign_id = $2 WHERE id = $1`, [w.id, campId]);
    for (let i = 0; i < opts.length; i++) {
      await db.query(`INSERT INTO campaign_options (campaign_id, opt_key, pay_amount, recruit_total, status) VALUES ($1,$2,$3,$4,$5)`,
        [campId, 'O' + i, opts[i].pay, opts[i].total, opts[i].status === undefined ? 'active' : opts[i].status]);
    }
    if (tiers) await db.query(`INSERT INTO campaign_qty_tiers (campaign_id, qty, people, pay_amount) VALUES ($1,2,1,10000)`, [campId]);
  }
  async function mkPlan(id, o = {}) {
    const { count = 3, pay = 120000, json = products(list([6, 3])), camps = [{}], deleted = false } = o;
    const w = await mkWork({ id, count, pay, deleted });
    await db.query(`UPDATE work_orders SET product_options_json = $2 WHERE id = $1`, [id, json]);
    for (let i = 0; i < camps.length; i++) await addPlanCamp(w, `pc_${id}_${i}`, camps[i]);
    return w;
  }
  const planned = async id => byId(await feed.works(pg), id).planned_product;
  const countQueries = async () => {
    let all = 0, extra = 0;
    await feed.works({ ...pg, query: (sql, params) => { all++; if (/payback_plan_options/.test(String(sql))) extra++; return pg.query(sql, params); } });
    return { all, extra };
  };
  const noCandidate = await countQueries();
  /* works() 한 번에 남는 「못 고친 오더」 경고 줄 */
  const planLines = async () => {
    const { logger } = require('../src/utils/logger');
    const orig = logger.warn, lines = [];
    logger.warn = m => { lines.push(String(m)); };
    try { await feed.works(pg); } finally { logger.warn = orig; }
    return lines.filter(m => /계획 제품비를 못 고친/.test(m));
  };
  await ta('§14 어긋난 오더가 없으면 경고 없음', async () => { assert.deepStrictEqual(await planLines(), []); });

  /* 후보가 아닌 것 — 추가 조회 자체가 없어야 한다(조건 하나씩) */
  const skip = async (id, o, expected = 120000) => {
    await mkPlan(id, o);
    assert.strictEqual(await planned(id), expected, id);
    assert.deepStrictEqual(await countQueries(), noCandidate, id + ' — 추가 조회 없음');
  };
  await ta('§14 금액만 다른 오더(인원 일치) = pay_amount 그대로', async () => {
    await skip('p_price', { count: 9, camps: [{ total: 9, opts: [{ total: 6, pay: 12000 }, { total: 3, pay: 12000 }] }] });
  });
  await ta('§14 목록 인원 = 상품마다 옵션 인원 합, 옵션이 없으면 base.count', async () => {
    await skip('p_mixed', { json: products(list([2]), { name: '낱개', product_mode: 'none', base: { pay: 5000, count: 1 }, options: [] }) });
  });
  await ta('§14 오더에 구매수량 단계가 있으면 pay_amount 그대로', async () => {
    await skip('p_otier', { json: products(list([6, 3], { qty_tiers: { mode: 'common', rows: [{ qty: 1, people: 9, amount: 10000 }] } })) });
  });
  await ta('§14 동시진행(channels) 상품이 있으면 pay_amount 그대로', async () => {
    await skip('p_dual', { json: products({ name: '상품', product_mode: 'none', base: { pay: 20000, count: 9 }, options: [], channels: { naver: {}, coupang: {} } }) });
  });
  await ta('§14 예약리뷰 = pay_amount 그대로', async () => { await skip('p_booking', { camps: [{ kind: 'booking' }] }); });
  await ta('§14 제품비를 안 보내는 작업(Q&A) = 0', async () => { await skip('p_qna', { camps: [{ kind: 'qna' }] }, 0); });
  await ta('§14 삭제된 오더 = pay_amount 그대로', async () => { await skip('p_deleted', { deleted: true }); });
  await ta('§14 목록 인원을 모르면(없음·빈 글·깨짐·배열 아님·빈 배열·합 0) pay_amount 그대로', async () => {
    const bad = [null, '', '{깨짐', '{"a":1}', '[]', products(list([0, 0]))];
    for (let i = 0; i < bad.length; i++) await skip('p_unknown' + i, { json: bad[i] });
  });
  await ta('§14 모집 0 = pay_amount 그대로(0원으로 바꾸지 않는다)', async () => {
    await skip('p_zero', { count: 0, camps: [{ total: 0, opts: [{ total: 0, pay: 10000 }] }] });
  });

  /* 고치는 것 */
  await ta('§14 모집을 줄인 진행 중 작업(보낸 돈 없음) — 계획 제품비·합계·남은 돈 어림이 공고 옵션 합으로 · 조회는 1번만 더', async () => {
    const w = await mkPlan('p_live');
    await addRow(w, 1); await addRow(w, 2);
    const p = byId(await feed.works(pg), 'p_live');
    assert.deepStrictEqual([p.recruit_count, p.planned_product, p.planned_fee, p.planned_total], [3, 40000, 3000, 43000]);
    assert.deepStrictEqual([p.recruit_state, p.open_count, p.open_amount], ['open', 2, 2 * (13333 + 1000)]);
    assert.deepStrictEqual(await countQueries(), { all: noCandidate.all + 1, extra: 1 });
  });
  await ta('§14 모집을 늘린 작업(3 → 6) — 늘어난 인원분으로', async () => {
    await mkPlan('p_raised', { count: 6, pay: 40000, json: products(list([2, 1])), camps: [{ total: 6, opts: [{ total: 4, pay: 10000 }, { total: 2, pay: 20000 }] }] });
    const p = byId(await feed.works(pg), 'p_raised');
    assert.deepStrictEqual([p.planned_product, p.planned_total], [80000, 86000]);
  });
  await ta('§14 오더·공고를 잇는 길 셋(오더 쪽 · 공고 쪽 · 둘 다) — 한 번만 센다', async () => {
    for (const link of ['camp', 'wo', 'both']) {
      await mkPlan('p_link_' + link, { camps: [{ link }] });
      assert.strictEqual(await planned('p_link_' + link), 40000, link);
    }
  });
  await ta('§14 인원 0 인 마감 옵션·인원 0 인 금액 빈 옵션·지운(deleted) 옵션은 막지 않는다', async () => {
    await mkPlan('p_zeroopts', { camps: [{ opts: [...OPTS(), { total: 0, pay: 0, status: 'closed' }, { total: 0, pay: 0 }, { total: 5, pay: 1, status: 'deleted' }] }] });
    assert.strictEqual(await planned('p_zeroopts'), 40000);
  });
  await ta('§14 보관 + 덜 참 — 금액 모르는 줄은 고친 계획 평균으로', async () => {
    const w = await mkPlan('p_short', { camps: [{ archived: true }] });
    await addSeat(w, { cell: '10000' }); await addSeat(w, {});
    const p = byId(await feed.works(pg), 'p_short');
    assert.deepStrictEqual([p.planned_product, p.recruit_state, p.filled_count, p.filled_product], [40000, 'ended', 2, 10000 + 13333]);
  });
  await ta('§14 보관 + 다 참 + 아는 금액 없음 — filled_product 는 null, 계획 제품비는 고친 값', async () => {
    const w = await mkPlan('p_full', { camps: [{ archived: true }] });
    await addSeat(w, {}); await addSeat(w, {}); await addSeat(w, {});
    await addRow(w, 1);
    const p = byId(await feed.works(pg), 'p_full');
    assert.deepStrictEqual([p.planned_product, p.filled_count, p.filled_product, p.open_amount], [40000, 3, null, 13333 + 1000]);
  });
  await ta('§14 한 공고를 두 오더가 가리키면 두 오더 모두 그 공고 금액(현재 동작)', async () => {
    await mkPlan('p_share_a', { camps: [{ link: 'camp' }] });
    await mkPlan('p_share_b', { camps: [] });
    await db.query(`UPDATE work_orders SET linked_campaign_id = 'pc_p_share_a_0' WHERE id = 'p_share_b'`);
    assert.deepStrictEqual([await planned('p_share_a'), await planned('p_share_b')], [40000, 40000]);
  });
  await ta('§14 상태 칸이 빈(NULL) 옵션은 마감 아닌 옵션으로 센다(현재 동작)', async () => {
    await mkPlan('p_nullstatus', { camps: [{ opts: OPTS().map(o => ({ ...o, status: null })) }] });
    assert.strictEqual(await planned('p_nullstatus'), 40000);
  });
  await ta('§14 어긋난 오더를 모두 고쳤으면 경고 없음', async () => { assert.deepStrictEqual(await planLines(), []); });

  /* 후보지만 공고를 믿을 수 없는 것 — 조건 하나씩 */
  const keep = [
    ['공고 총 모집이 오더 모집과 다름', 'p_ctotal', { camps: [{ total: 4 }] }],
    ['연결 공고가 둘(보관 1 · 진행 1)', 'p_two', { camps: [{}, { archived: true }] }],
    ['연결 공고가 둘(하나는 옵션 없음 — 합쳐 세어도 인원이 맞는 모양)', 'p_two_bare', { camps: [{}, { archived: true, opts: [] }] }],
    ['연결 공고 없음', 'p_nocamp', { camps: [] }],
    ['공고에 구매수량 단계', 'p_ctier', { camps: [{ tiers: true }] }],
    ['인원이 있는 마감 옵션', 'p_closedopt', { camps: [{ opts: [{ total: 2, pay: 10000, status: 'closed' }, { total: 3, pay: 10000 }] }] }],
    ['인원이 있는 마감 옵션(마감분까지 합쳐야 모집 인원)', 'p_closedopt_in', { camps: [{ opts: [{ total: 1, pay: 10000, status: 'closed' }, { total: 2, pay: 10000 }] }] }],
    ['옵션 인원 합이 오더 모집과 다름', 'p_sum', { camps: [{ opts: [{ total: 2, pay: 10000 }] }] }],
    ['인원이 있는 옵션의 금액이 0', 'p_nopay', { camps: [{ opts: [{ total: 2, pay: 10000 }, { total: 1, pay: 0 }] }] }],
    ['옵션 없는 공고', 'p_noopt', { camps: [{ opts: [] }] }],
    ['차수를 더한 모양(옵션 합 100 · 공고·오더 200)', 'p_rounds', { count: 200, json: products(list([100])), camps: [{ total: 200, opts: [{ total: 100, pay: 10000 }] }] }],
  ];
  for (const [label, id, o] of keep) {
    await ta(`§14 ${label} = pay_amount 그대로`, async () => {
      await mkPlan(id, o);
      assert.strictEqual(await planned(id), 120000);
    });
  }
  await ta('§14 어긋난 오더가 여럿이어도 추가 조회는 정확히 1번', async () => {
    assert.deepStrictEqual(await countQueries(), { all: noCandidate.all + 1, extra: 1 });
  });
  await ta('§14 못 고친 오더는 works() 한 번에 경고 한 줄 — 오더 id 와 사유만(고친 오더는 없음)', async () => {
    const lines = await planLines();
    assert.strictEqual(lines.length, 1, lines.join('\n'));
    const [head, body] = lines[0].split(': ');
    assert.strictEqual(head, '[payback-ledger] 계획 제품비를 못 고친 오더(합계 그대로)');
    const pairs = body.split(', ').map(x => x.split('='));
    assert.strictEqual(new Set(pairs.map(p => p[0])).size, pairs.length, '오더마다 한 번');
    assert.deepStrictEqual(Object.fromEntries(pairs), {
      p_ctotal: '공고 총 모집 다름', p_two: '공고 둘 이상', p_two_bare: '공고 둘 이상', p_nocamp: '공고 없음', p_ctier: '구매수량 단계',
      p_closedopt: '인원 있는 마감 옵션', p_closedopt_in: '인원 있는 마감 옵션', p_sum: '옵션 합 다름', p_noopt: '옵션 합 다름',
      p_rounds: '옵션 합 다름', p_nopay: '금액 없는 옵션',
    });
  });
  await ta('§14 공고 옵션 조회 실패 — works() 가 거절(옛 계획을 조용히 되돌려 넣지 않는다) · 라우트는 works 키를 뺀다', async () => {
    const orig = pg.query;
    pg.query = (sql, params) => (/payback_plan_options/.test(String(sql)) ? Promise.reject(new Error('plan boom')) : orig(sql, params));
    process.env.ORDER_INTAKE_KEY = 'k-test';
    try {
      await assert.rejects(() => feed.works(pg), /plan boom/);
      const router = require('../src/routes/order.routes');
      const layer = router.stack.find(l => l.route && l.route.path === '/payback-ledger/summary');
      const res = { body: null, status() { return this; }, json(b) { this.body = b; return this; } };
      await layer.route.stack[layer.route.stack.length - 1].handle({ headers: { 'x-intake-key': 'k-test' }, query: {} }, res, e => { throw e; });
      assert.strictEqual(res.body.ok, true);
      assert(!('works' in res.body), 'works 키 없음');
      assert('batches' in res.body);
    } finally { pg.query = orig; delete process.env.ORDER_INTAKE_KEY; }
  });
  await ta('§14 진짜 마이그레이션 스키마에서도 고친 값이 나온다(칸 이름이 틀리면 works 가 통째로 빠지므로)', async () => {
    const real = new PGlite();
    const dir = path.join(ROOT, 'migrations');
    const strip = sql => sql.replace(/CREATE EXTENSION[^;]*;/gi, '').replace(/CREATE INDEX[^;]*gin_trgm_ops[^;]*;/gi, '');
    for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
      const sql = fs.readFileSync(path.join(dir, f), 'utf8');
      try { await real.exec(sql); } catch (_) { try { await real.exec(strip(sql)); } catch (_) { /* 이 시험과 무관한 파일 */ } }
    }
    await real.query(`INSERT INTO work_orders (id, title, status, start_date, recruit_count, pay_amount, product_options_json, linked_tab_sheet_id, linked_tab_name)
      VALUES ('wo_plan','작업','reviewing','2026-12-02',3,120000,$1,'SPLAN','TPLAN')`, [products(list([6, 3]))]);
    await real.query(`INSERT INTO recruit_campaigns (id, title, linked_sheet_id, linked_tab_name, status, recruit_total, source_work_order_id)
      VALUES ('rc_plan','c','SPLAN','TPLAN','closed',3,'wo_plan')`);
    await real.query(`INSERT INTO campaign_options (campaign_id, opt_key, pay_amount, recruit_total) VALUES ('rc_plan','A',10000,2), ('rc_plan','B',20000,1)`);
    assert.strictEqual(byId(await feed.works(adapter(real)), 'wo_plan').planned_product, 40000);
    await real.close();
  });

  console.log(`\n  ${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})();
