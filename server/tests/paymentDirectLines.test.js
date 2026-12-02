'use strict';
/**
 * 회귀가드 — 케이뱅크 대량이체 「직접 추가 줄」 (결정 455 · migration 234)
 *
 * 실행: node tests/paymentDirectLines.test.js   (PGlite 로 실제 SQL — 외부 호출 0 · 가짜 데이터 · 가짜 계좌)
 *       ★ 단독 실행 때 PGLITE_MODULE 이 없으면 건너뜀(SKIP) — run-tests.js 가 세팅한다. 빈 줄 SKIP 은 통과가 아니다.
 *
 * 고정하는 것(완화 금지 — 돈이 두 번 나가거나 엉뚱한 사람에게 간다):
 *   §1 스키마 — 줄 번호 없는 항목은 직접 추가 줄뿐(CHECK) · 종류마다 필수 칸
 *   §2 줄 잠금 독립 — 직접 추가 줄은 uq_payment_items_active 를 잡지도 풀지도 않는다(보통 줄은 그대로 잠기고, 실패하면 풀리고, 직접 줄이 있어도 다시 담긴다)
 *   §3 회차 만들기 — 직접 줄만 있는 회차 · 합계/건수 · 케이뱅크만 · 입력 검증(은행 이름 정확 일치 · 금액 상한 · 사유 필수)
 *   §4 계좌 고정 — 차액·보상은 연결 줄의 마지막 입금 계좌로만 · 계좌 칸을 보내면 거부 · 입금 완료(케이뱅크)가 아닌 줄엔 못 붙임
 *   §5 중복 확인 — 같은 (연결 항목·종류·금액)은 allowDuplicate 없이는 거부 · 같은 요청 안 중복 · 동시 두 요청에서도 한 번만
 *   §6 파일 — 케이뱅크 엑셀에 직접 줄이 문자열 셀(앞 0 보존)로 들어간다
 *   §7 결과 반영 — 직접 줄은 paid/failed 만 바뀌고 입금 원장·작업보드 입금칸·리뷰어 문의 안내는 0 · 보통 줄은 종전대로
 *   §8 실패한 줄 다시 담기 — 실패 줄 재료 · 실패한 직접 줄은 다시 담을 수 있다
 *   §9 피드 — 직접 줄 모양(연결/밖 작업) · 보통 항목 모양 불변 · 밖 작업은 작업 연결 목록에 안 나온다
 *   §10 수동 대조 거부 · 영수증 판정 제외 · 소스 가드
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

if (!process.env.PGLITE_MODULE) { console.log('SKIP paymentDirectLines (PGLITE_MODULE not set)'); process.exit(0); }
const { PGlite } = require('@electric-sql/pglite');
const XLSX = require('@e965/xlsx');
const ExcelJS = require('exceljs');

const ROOT = path.join(__dirname, '..');
const R = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const mig = f => fs.readFileSync(path.join(ROOT, 'migrations', f), 'utf8').replace(/CREATE EXTENSION[^;]*;/gi, '');

let pass = 0, fail = 0;
async function ta(name, fn) {
  try { await fn(); console.log('  ✓ ' + name); pass++; }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.stack || e)); fail++; }
}
/* PGlite 는 연결이 하나다 — 트랜잭션 하나가 끝날 때까지 다른 호출이 기다리게(실제 PG 의 잠금 대기와 같은 직렬화) 뮤텍스를 둔다.
   ★ 이것은 「동시에 두 요청이 와도 한 번만」의 의미 시험이지 다중 연결 PG 의 잠금 증명이 아니다(그건 PGTEST 네이티브 시험 몫). */
function adapter(db) {
  let tail = Promise.resolve();
  const acquire = async () => { let unlock; const next = new Promise(r => { unlock = r; }); const prev = tail; tail = next; await prev; return unlock; };
  const run = async (sql, params = []) => { const out = await db.query(sql, params); return { ...out, rowCount: out.affectedRows ?? out.rows.length }; };
  return {
    query: async (sql, params) => { const u = await acquire(); try { return await run(sql, params); } finally { u(); } },
    connect: async () => { const u = await acquire(); let rel = false; return { query: run, release() { if (!rel) { rel = true; u(); } } }; },
    on() {}, end: async () => {},
  };
}

(async () => {
  console.log('\n▶ 직접 추가 줄 회귀가드 (결정 455)\n');
  const db = new PGlite();
  await db.exec(`CREATE TABLE recruit_campaigns (id TEXT PRIMARY KEY, linked_sheet_id TEXT, linked_tab_name TEXT, transfer_bank TEXT, transfer_memo TEXT)`);
  const tables001 = fs.readFileSync(path.join(ROOT, 'migrations/001_create_tables.sql'), 'utf8');
  for (const t of ['tab_configs', 'review_index', 'payment_records']) {
    const m = tables001.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${t} \\([\\s\\S]*?\\n\\);`)); assert.ok(m, t); await db.exec(m[0]);
  }
  await db.exec(`ALTER TABLE tab_configs ADD COLUMN IF NOT EXISTS sheetless BOOLEAN DEFAULT FALSE;   -- 실제 칸(sheetless · 137)은 입금 반영이 읽는다
    CREATE TABLE campaign_participants (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), sheet_id TEXT, tab_name TEXT, seq INTEGER, phone8 TEXT,
      submit_col2 TEXT, tab_gid TEXT, deleted_at TIMESTAMPTZ, active BOOLEAN DEFAULT TRUE);
    ALTER TABLE recruit_campaigns ADD COLUMN linked_tab_gid TEXT;`);
  const rawTc = fs.readFileSync(path.join(ROOT, 'migrations/137_workboard_status_column_bindings.sql'), 'utf8').match(/ALTER TABLE tab_configs[\s\S]*?;/); assert.ok(rawTc); await db.exec(rawTc[0]);
  for (const f of ['086_payment_batches.sql', '100_payment_result_apply.sql', '109_payment_result_file_archive.sql', '110_payment_batch_board_write.sql',
    '117_manual_811_transfer_ledger.sql', '119_payment_account_mismatch_reconciliations.sql', '122_payment_mismatch_reconciliation_upload_scope.sql',
    '150_payment_amount_mismatch_reconciliations.sql', '212_payment_item_qna.sql', '224_payment_item_zero_price_purchase.sql']) await db.exec(mig(f));
  for (const [f, t] of [['124_unconfirmed_transfer_reviews.sql', 'unconfirmed_transfer_reviews'], ['208_external_work_transfers.sql', 'external_work_transfers']]) {
    const m = fs.readFileSync(path.join(ROOT, 'migrations', f), 'utf8').match(new RegExp(`CREATE TABLE IF NOT EXISTS ${t} \\([\\s\\S]*?\\n\\);`)); assert.ok(m, t); await db.exec(m[0]);
  }
  // 실제 마이그레이션(120·121·142·215)이 더하는 칸 중 이 시험이 쓰는 것 — 재질의 FK 가 가리키는 표 없이 칸만(그 파일들은 사용자·신원 표가 필요하다)
  await db.exec(`ALTER TABLE payment_batch_items
    ADD COLUMN account_reviewer_id UUID, ADD COLUMN account_source TEXT, ADD COLUMN account_sub_phone8 TEXT, ADD COLUMN account_fingerprint TEXT,
    ADD COLUMN account_snapshot_fingerprint TEXT, ADD COLUMN owner_reviewer_id UUID, ADD COLUMN participant_identity_id UUID,
    ADD COLUMN order_submission_id UUID, ADD COLUMN eligibility_fingerprint TEXT;
    `);
  await db.exec(mig('234_payment_direct_lines.sql'));
  await db.exec(`CREATE TABLE IF NOT EXISTS payment_bank_rows (tid TEXT, bank TEXT, traded_at TIMESTAMPTZ, collected_at TIMESTAMPTZ, balance BIGINT, matched_item_id UUID);`);

  await db.exec(`
    CREATE TABLE work_orders (id TEXT PRIMARY KEY, title TEXT, sales_id TEXT, contract_number TEXT, deleted_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT NOW(),
      linked_tab_sheet_id TEXT DEFAULT '', linked_tab_name TEXT DEFAULT '', source_review_order_id TEXT, intranet_advertiser_id TEXT, intranet_advertiser_name TEXT);
    CREATE TABLE trackb_settlement_links (sheet_id TEXT, tab_name TEXT, sales_id TEXT, contract_number TEXT, deleted_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE trackb_work_order_links (id BIGSERIAL PRIMARY KEY, sheet_id TEXT, tab_name TEXT, work_order_id TEXT, deleted_at TIMESTAMPTZ);`);
  const pg = adapter(db);
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pg };
  require('../src/services/bankNameOverride.service').ensureBankOverrides = async () => {};   // 오버레이 표(app_settings)는 이 시험에 없다 — 기본 은행 표만
  const pay = require('../src/services/payment.service');
  const dl = require('../src/services/paymentDirectLines.service');
  const feed = require('../src/services/paybackLedgerFeed.service');
  const RES = require('../src/services/paymentResult.service');
  RES.__setPoolForTest(pg);
  const realApply = require('../src/services/paymentApply.service');
  const boardCalls = []; let noticeCalls = 0;
  RES.__setPaymentApplyForTest({ ...realApply,
    async markDepositCells(items) { boardCalls.push(...items); return { recorded: items.length, failed: 0, skipped: 0, queued: 0 }; },
    async verifyDepositCells(items) { return { verified: items.length, missing: 0 }; } });
  const csPath = require.resolve('../src/services/csBridge.service');
  require.cache[csPath] = { id: csPath, filename: csPath, loaded: true, exports: { postAdminNotice: async () => { noticeCalls++; return true; } } };

  const q = (sql, p) => db.query(sql, p).then(r => r.rows);
  const ins = async (batchId, lines) => {   // 회차 만들기와 같은 모양 — 트랜잭션 안에서 삽입
    const c = await pg.connect();
    try { await c.query('BEGIN'); const r = await dl.insertDirectLines(c, batchId, lines); await c.query('COMMIT'); return r; }
    catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  };
  const S = 'sheet-A', T = '작업A';
  await db.query(`INSERT INTO tab_configs (sheet_id, tab_name, display_name) VALUES ($1,$2,'가짜 작업 A')`, [S, T]);
  const mkBatch = async (bank = 'kbank', status = 'applied') => (await q(`INSERT INTO payment_batches (bank, status, created_by) VALUES ($1,$2,'t') RETURNING id`, [bank, status]))[0].id;
  async function mkItem(batchId, o = {}) {
    return (await q(
      `INSERT INTO payment_batch_items (batch_id, sheet_id, tab_name, row_index, reviewer_name, phone8, bank_name, bank_code, bank_account, account_holder,
          product_price, review_fee, amount, transfer_memo, status, paid_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
      [batchId, o.sheet || S, o.tab || T, o.row, o.name || '가짜리뷰어', '12345678', o.bankName || '국민은행', o.bankCode || '004', o.account || '00123400056789',
        o.holder || o.name || '가짜리뷰어', o.product ?? 20000, o.fee ?? 1000, (o.product ?? 20000) + (o.fee ?? 1000), o.memo || '파우더망고', o.status || 'paid',
        o.status === 'pending' ? null : (o.paidAt || '2026-12-01T10:00:00+09:00')]))[0];
  }
  const kbPaid = await mkBatch('kbank', 'applied');
  const hanaPaid = await mkBatch('hana', 'applied');
  const P5 = await mkItem(kbPaid, { row: 5, name: '가짜오', account: '00123400056789' });           // 케이뱅크로 입금 완료
  const P6 = await mkItem(kbPaid, { row: 6, name: '가짜육', account: '99887766554433', bankName: '카카오뱅크', bankCode: '090' });
  const H7 = await mkItem(hanaPaid, { row: 7, name: '가짜칠' });                                      // 하나은행으로 입금 완료
  const PEND8 = await mkItem(await mkBatch('kbank', 'downloaded'), { row: 8, name: '가짜팔', status: 'pending' });
  const FAIL9 = await mkItem(kbPaid, { row: 9, name: '가짜구', status: 'failed' });

  const ext = (o = {}) => ({ kind: 'external_work', reason: '블로그 체험단 리뷰비', workName: '가짜 블로그 체험단', productAmount: 0, feeAmount: 5000,
    bankName: '신한', bankAccount: '110-123-456789', accountHolder: '가짜받는이', ...o });
  const lnk = (kind, row, o = {}) => ({ kind, reason: '결제금액이 달랐음', sheetId: S, tabName: T, rowIndex: row, productAmount: 3000, feeAmount: 0, ...o });

  /* ═══ §1 스키마 ═══ */
  await ta('§1 줄 번호 없는 보통 항목은 DB 가 거부(CHECK) · 직접 줄은 종류별 필수 칸이 없으면 거부', async () => {
    const b = await mkBatch('kbank', 'downloaded');
    const ins = (cols, vals) => db.query(`INSERT INTO payment_batch_items (batch_id, ${cols.join(',')}, amount) VALUES ($1, ${vals.map((_, i) => '$' + (i + 2)).join(',')}, 1000)`, [b, ...vals]);
    await assert.rejects(ins(['sheet_id', 'tab_name'], [S, T]), /ck_payment_direct_shape/, '보통 항목(직접 종류 없음)인데 row_index NULL');
    await assert.rejects(ins(['sheet_id', 'tab_name', 'row_index', 'direct_kind', 'direct_reason', 'direct_work_name'], ['', '', 3, 'external_work', 'r', 'w']), /ck_payment_direct_shape/, '직접 줄이 줄 번호를 가짐');
    await assert.rejects(ins(['sheet_id', 'tab_name', 'direct_kind', 'direct_reason'], [S, T, 'price_diff', 'r']), /ck_payment_direct_shape/, '차액인데 연결 줄 없음');
    await assert.rejects(ins(['sheet_id', 'tab_name', 'direct_kind', 'direct_reason'], ['', '', 'external_work', 'r']), /ck_payment_direct_shape/, '밖 작업인데 작업 이름 없음');
    await assert.rejects(ins(['sheet_id', 'tab_name', 'direct_kind', 'direct_reason', 'direct_work_name'], [S, T, 'external_work', 'r', 'w']), /ck_payment_direct_shape/, '밖 작업이 작업표 좌표를 가짐');
    await assert.rejects(ins(['sheet_id', 'tab_name', 'direct_kind', 'direct_reason', 'direct_link_row_index'], [S, T, 'bogus', 'r', 1]), /ck_payment_direct_shape/, '모르는 종류');
    await db.query(`DELETE FROM payment_batches WHERE id = $1`, [b]);
  });

  /* ═══ §2 줄 잠금 독립 ═══ */
  await ta('§2 직접 줄은 보통 줄 잠금(uq_payment_items_active)을 잡지도 풀지도 않는다', async () => {
    const b = await mkBatch('kbank', 'downloaded');
    // (a) 연결 줄(5번)에 직접 줄 pending 이 있어도 보통 줄 5번의 잠금은 그대로 — 새 보통 pending 은 23505
    const d1 = (await ins(b, dl.parseDirectLines([lnk('price_diff', 5)])))[0];
    assert.strictEqual(d1.row_index, null);
    await assert.rejects(mkItem(b, { row: 5, status: 'pending' }), /uq_payment_items_active/, '보통 줄은 여전히 paid 로 잠겨 있다');
    // (b) 보통 줄이 실패해 풀린 5번이 다시 담긴다 — 직접 줄(pending)이 같은 좌표에 있어도 막히지 않는다
    await db.query(`UPDATE payment_batch_items SET status='failed' WHERE id=$1`, [P5.id]);
    const re = await mkItem(b, { row: 5, status: 'pending' });
    assert.ok(re.id, '직접 줄이 있어도 보통 줄은 다시 담긴다');
    // (c) 직접 줄 둘이 같은 좌표에 있어도 DB 는 막지 않는다(중복 확인은 앱 계층 — §5)
    await ins(b, dl.parseDirectLines([lnk('return_comp', 6, { amount: 1 })]));
    // 되돌림 — 이후 시험은 5번이 paid
    await db.query(`DELETE FROM payment_batch_items WHERE batch_id = $1`, [b]);
    await db.query(`UPDATE payment_batch_items SET status='paid' WHERE id=$1`, [P5.id]);
    await db.query(`DELETE FROM payment_batches WHERE id = $1`, [b]);
  });

  await ta('§2b 직접 줄 pending/paid 는 보통 줄을 「입금됨」으로도 「미입금」으로도 바꾸지 않는다(줄 좌표 조회에 안 잡힘)', async () => {
    const b = await mkBatch('kbank', 'downloaded');
    await ins(b, dl.parseDirectLines([lnk('price_diff', 6), ext()]));
    const locked = await q(`SELECT row_index FROM payment_batch_items WHERE sheet_id=$1 AND tab_name=$2 AND row_index = 6 AND status IN ('pending','paid')`, [S, T]);
    assert.strictEqual(locked.length, 1, '6번 줄의 잠금은 원래 paid 항목 하나뿐');
    assert.strictEqual(locked.length, (await q(`SELECT 1 FROM payment_batch_items WHERE id=$1 AND status='paid'`, [P6.id])).length);
    await db.query(`DELETE FROM payment_batch_items WHERE batch_id=$1`, [b]); await db.query(`DELETE FROM payment_batches WHERE id=$1`, [b]);
  });

  /* ═══ §3 회차 만들기 ═══ */
  let direct1;
  await ta('§3 직접 줄만 있는 케이뱅크 회차 — 합계·건수·항목 모양(밖 작업)', async () => {
    const out = await pay.createBatch({ bank: 'kbank', rows: [], directLines: [ext(), ext({ workName: '가짜 예약리뷰', productAmount: 25000, feeAmount: 2000, bankName: '카카오뱅크', bankAccount: '3333-01-0123456', accountHolder: '가짜둘', memo: '예약리뷰' })], by: 't' });
    assert.ok(out.ok, JSON.stringify(out));
    assert.strictEqual(out.batch.itemCount, 2); assert.strictEqual(out.batch.totalAmount, 5000 + 27000);
    assert.deepStrictEqual(out.directItems.map(x => [x.kind, x.amount]), [['external_work', 5000], ['external_work', 27000]]);
    const rows = await q(`SELECT * FROM payment_batch_items WHERE batch_id = $1 ORDER BY amount`, [out.batch.id]);
    assert.ok(rows.every(r => r.row_index === null && r.sheet_id === '' && r.tab_name === '' && r.status === 'pending' && r.direct_kind === 'external_work'));
    assert.strictEqual(rows[0].bank_code, '088'); assert.strictEqual(rows[0].bank_account, '110123456789'); assert.strictEqual(rows[0].bank_name, '신한은행');
    assert.strictEqual(rows[1].product_price, 25000); assert.strictEqual(rows[1].review_fee, 2000); assert.strictEqual(rows[1].transfer_memo, '예약리뷰');
    direct1 = out;
  });
  await ta('§3b 은행별 규칙 — 밖 작업은 케이뱅크·하나은행 모두 · 차액·보상은 케이뱅크만 · 선지급 줄 연결은 케이뱅크만(하나은행이면 거부 · 회차도 안 생김)', async () => {
    const count = async () => (await q(`SELECT COUNT(*)::int n FROM payment_batches`))[0].n;
    const before = await count();
    const hn = await pay.createBatch({ bank: 'hana', rows: [], directLines: [ext({ workName: '하나 시험', feeAmount: 4100 })], by: 't' });
    assert.ok(hn.ok, JSON.stringify(hn)); assert.strictEqual(hn.batch.bank, 'hana');
    const hrow = (await q(`SELECT * FROM payment_batch_items WHERE batch_id=$1`, [hn.batch.id]))[0];
    assert.deepStrictEqual([hrow.direct_kind, hrow.bank_code, hrow.bank_account, hrow.row_index, hrow.direct_manual_ref], ['external_work', '088', '110123456789', null, null]);
    for (const kind of ['price_diff', 'return_comp']) {
      const out = await pay.createBatch({ bank: 'hana', rows: [], directLines: [lnk(kind, 5)], by: 't' });
      assert.strictEqual(out.ok, false); assert.strictEqual(out.code, 'direct_kbank_only'); assert.strictEqual(out.directIndex, 0);
    }
    const n1 = await count();
    const ref = await pay.createBatch({ bank: 'hana', rows: [], directLines: [ext({ workName: '하나 선지급', feeAmount: 4200 }), ext({ workName: '하나 선지급', feeAmount: 4201, manualRef: 'ml_1' })], by: 't' });
    assert.strictEqual(ref.ok, false); assert.strictEqual(ref.code, 'direct_manual_ref_kbank_only'); assert.strictEqual(ref.directIndex, 1);
    assert.strictEqual(await count(), n1, '거부된 하나은행 요청은 회차를 만들지 않는다');
    const kb = await pay.createBatch({ bank: 'kbank', rows: [], directLines: [ext({ workName: '케이 선지급', feeAmount: 4300, manualRef: 'ml_1' })], by: 't' });
    assert.ok(kb.ok); assert.strictEqual((await q(`SELECT direct_manual_ref FROM payment_batch_items WHERE batch_id=$1`, [kb.batch.id]))[0].direct_manual_ref, 'ml_1');
    assert.ok(before < await count());
    await db.query(`UPDATE payment_batch_items SET status='cancelled' WHERE batch_id = ANY($1::uuid[])`, [[hn.batch.id, kb.batch.id]]);   // 이후 시험이 중복으로 읽지 않게
  });
  await ta('§3c 입력 검증 — 사유 필수·금액 0/상한/소수·은행 이름 모르면 거부·계좌 자릿수·작업 이름·한 줄이라도 틀리면 회차 0', async () => {
    const before = (await q(`SELECT COUNT(*)::int n FROM payment_batches`))[0].n;
    const bad = async (line, code) => {
      const out = await pay.createBatch({ bank: 'kbank', rows: [], directLines: [ext({ workName: '정상' }), line], by: 't' });
      assert.strictEqual(out.ok, false, code); assert.strictEqual(out.code, code); assert.strictEqual(out.directIndex, 1);
    };
    await bad(ext({ reason: '  ' }), 'direct_no_reason');
    await bad(ext({ productAmount: 0, feeAmount: 0 }), 'direct_bad_amount');
    await bad(ext({ feeAmount: 1.5 }), 'direct_bad_amount');
    await bad(ext({ feeAmount: -1 }), 'direct_bad_amount');
    await bad(ext({ productAmount: 1000000, feeAmount: 1 }), 'direct_amount_too_big');
    await bad(ext({ bankName: '신한은행이요' }), 'direct_bank_unknown');
    await bad(ext({ bankName: '신' }), 'direct_bank_unknown');
    await bad(ext({ bankAccount: '12345' }), 'direct_bad_account');
    await bad(ext({ accountHolder: '' }), 'direct_no_account');
    await bad(ext({ workName: '' }), 'direct_no_work_name');
    await bad({ ...ext(), kind: 'nope' }, 'direct_bad_kind');
    assert.strictEqual((await q(`SELECT COUNT(*)::int n FROM payment_batches`))[0].n, before, '검증 실패는 회차를 만들지 않는다');
    assert.strictEqual(dl.parseDirectLines(Array.from({ length: 51 }, () => ext())).length, 51, '줄 수 50 제한은 없다');
    assert.throws(() => dl.parseDirectLines(Array.from({ length: 2001 }, () => ext())), e => e.code === 'direct_too_many' && /2,000줄/.test(e.message));
  });
  await ta('§3c-2 [리뷰 P2] 금액 글자 그대로 들어와도 거부 — 「1,000.50」→100050 · 「-1,500」→1500 처럼 조용히 바뀌지 않는다(숫자 글자만 · 정수만)', async () => {
    const mk = (v) => () => dl.parseDirectLines([ext({ productAmount: v, feeAmount: 0 })]);
    for (const v of ['1,000.50', '-1,500', '1,500', '1.5', '1e3', '0x10', ' 12 ', '1 000', '１２３', 'abc', '+5', '--1', '12원']) {
      assert.throws(mk(v), e => e.code === 'direct_bad_amount', JSON.stringify(v));
    }
    assert.strictEqual(dl.parseDirectLines([ext({ productAmount: '1500', feeAmount: '' })])[0].amount, 1500, '숫자만 있는 글자는 정수로');
    assert.strictEqual(dl.parseDirectLines([ext({ productAmount: 1500, feeAmount: null })])[0].amount, 1500);
    assert.throws(() => dl.parseDirectLines([lnk('price_diff', 5, { productAmount: '1,000.50' })]), e => e.code === 'direct_bad_amount');
    assert.throws(() => dl.parseDirectLines([lnk('return_comp', 5, { productAmount: 0, feeAmount: '-1500' })]), e => e.code === 'direct_bad_amount');
  });

  /* ═══ §4 계좌 고정 ═══ */
  await ta('§4 차액·보상은 연결 줄의 마지막 입금 계좌로만 — 복사된 계좌·통장표시·작업 좌표', async () => {
    const out = await pay.createBatch({ bank: 'kbank', rows: [], directLines: [lnk('price_diff', 5), lnk('return_comp', 6, { productAmount: 0, feeAmount: 8000 })], by: 't' });
    assert.ok(out.ok, JSON.stringify(out));
    const rows = await q(`SELECT * FROM payment_batch_items WHERE batch_id=$1 ORDER BY amount`, [out.batch.id]);
    const d = rows.find(r => r.direct_kind === 'price_diff');
    assert.strictEqual(d.bank_account, P5.bank_account); assert.strictEqual(d.bank_code, '004'); assert.strictEqual(d.account_holder, P5.account_holder);
    assert.strictEqual(d.transfer_memo, '파우더망고'); assert.strictEqual(d.sheet_id, S); assert.strictEqual(d.tab_name, T);
    assert.strictEqual(d.row_index, null); assert.strictEqual(d.direct_link_row_index, 5); assert.strictEqual(d.direct_link_item_id, P5.id);
    assert.strictEqual(d.product_price, 3000); assert.strictEqual(d.review_fee, 0);
    const r6 = rows.find(r => r.direct_kind === 'return_comp');
    assert.strictEqual(r6.bank_account, '99887766554433'); assert.strictEqual(r6.bank_code, '090');
    await db.query(`UPDATE payment_batch_items SET status='cancelled' WHERE batch_id=$1`, [out.batch.id]);   // §5 가 중복으로 읽지 않게
  });
  await ta('§4b 차액·보상에 받는 계좌를 직접 보내면 거부(조용히 무시하지 않는다)', async () => {
    for (const k of ['bankName', 'bankAccount', 'accountHolder']) {
      const out = await pay.createBatch({ bank: 'kbank', rows: [], directLines: [lnk('price_diff', 5, { [k]: '가짜' })], by: 't' });
      assert.strictEqual(out.ok, false); assert.strictEqual(out.code, 'direct_account_locked', k);
    }
  });
  await ta('§4c 케이뱅크로 입금 완료된 줄에만 연결 — 하나은행 입금·대기·실패·없는 줄·취소된 회차는 거부하고 회차도 안 생김', async () => {
    const before = (await q(`SELECT COUNT(*)::int n FROM payment_batches`))[0].n;
    for (const row of [7, 8, 9, 99]) {
      const out = await pay.createBatch({ bank: 'kbank', rows: [], directLines: [lnk('price_diff', row)], by: 't' });
      assert.strictEqual(out.ok, false, 'row ' + row); assert.strictEqual(out.code, 'direct_link_not_paid', 'row ' + row);
    }
    await db.query(`UPDATE payment_batches SET status='cancelled' WHERE id=$1`, [kbPaid]);
    assert.strictEqual((await pay.createBatch({ bank: 'kbank', rows: [], directLines: [lnk('price_diff', 5)], by: 't' })).ok, false);
    await db.query(`UPDATE payment_batches SET status='applied' WHERE id=$1`, [kbPaid]);
    assert.strictEqual((await q(`SELECT COUNT(*)::int n FROM payment_batches`))[0].n, before);
  });
  await ta('§4d 마지막 입금 항목 = 직접 줄이 아닌 보통 paid 항목(직접 줄 paid 에 다시 연결되지 않는다)', async () => {
    const b = await mkBatch('kbank', 'applied');
    // 같은 좌표(5번)에 직접 줄이 paid 여도 연결 대상은 P5
    const d = (await ins(b, dl.parseDirectLines([lnk('price_diff', 5, { productAmount: 1234 })])))[0];
    await db.query(`UPDATE payment_batch_items SET status='paid', paid_at=NOW() WHERE id=$1`, [d.id]);
    const link = await dl.loadLinkedPaidItem(pg, { sheetId: S, tabName: T, rowIndex: 5 });
    assert.strictEqual(link.id, P5.id);
    await db.query(`DELETE FROM payment_batch_items WHERE batch_id=$1`, [b]); await db.query(`DELETE FROM payment_batches WHERE id=$1`, [b]);
  });

  /* ═══ §5 중복 확인 ═══ */
  await ta('§5 같은 (연결 줄·종류·금액)이 pending/paid 로 이미 있으면 거부(확인 필요) · allowDuplicate 면 담김 · 취소/실패 건은 중복이 아니다', async () => {
    const first = await pay.createBatch({ bank: 'kbank', rows: [], directLines: [lnk('price_diff', 5, { productAmount: 777 })], by: 't' });
    assert.ok(first.ok);
    const dup = await pay.createBatch({ bank: 'kbank', rows: [], directLines: [lnk('price_diff', 5, { productAmount: 777 })], by: 't' });
    assert.strictEqual(dup.ok, false); assert.strictEqual(dup.code, 'direct_duplicate'); assert.strictEqual(dup.needsConfirm, true); assert.strictEqual(dup.directIndex, 0);
    // 다른 금액·다른 종류는 중복이 아니다
    assert.ok((await pay.createBatch({ bank: 'kbank', rows: [], directLines: [lnk('price_diff', 5, { productAmount: 778 }), lnk('return_comp', 5, { productAmount: 777 })], by: 't' })).ok);
    const ok = await pay.createBatch({ bank: 'kbank', rows: [], directLines: [lnk('price_diff', 5, { productAmount: 777, allowDuplicate: true })], by: 't' });
    assert.ok(ok.ok); assert.strictEqual((await q(`SELECT direct_duplicate_ok FROM payment_batch_items WHERE batch_id=$1`, [ok.batch.id]))[0].direct_duplicate_ok, true);
    // 처음 것을 실패로 돌리면 중복이 아니다
    await db.query(`UPDATE payment_batch_items SET status='failed' WHERE batch_id=$1`, [first.batch.id]);
    await db.query(`UPDATE payment_batch_items SET status='cancelled' WHERE batch_id=$1`, [ok.batch.id]);
    const afterFail = await pay.createBatch({ bank: 'kbank', rows: [], directLines: [lnk('price_diff', 5, { productAmount: 777 })], by: 't' });
    assert.ok(afterFail.ok, '실패/취소된 줄은 살아 있는 중복이 아니다');
    await db.query(`UPDATE payment_batch_items SET status='cancelled' WHERE direct_kind IS NOT NULL AND sheet_id=$1 AND status='pending'`, [S]);
  });
  await ta('§5b 같은 요청 안의 같은 줄 둘 → 둘째는 확인 필요 · 밖 작업은 (작업 이름·계좌 숫자·금액)으로 같은 줄을 판정', async () => {
    const out = await pay.createBatch({ bank: 'kbank', rows: [], directLines: [lnk('price_diff', 6, { productAmount: 500 }), lnk('price_diff', 6, { productAmount: 500 })], by: 't' });
    assert.strictEqual(out.ok, false); assert.strictEqual(out.code, 'direct_duplicate'); assert.strictEqual(out.directIndex, 1);
    const e1 = await pay.createBatch({ bank: 'kbank', rows: [], directLines: [ext({ workName: '중복검사 작업', feeAmount: 4321 })], by: 't' });
    assert.ok(e1.ok);
    const e2 = await pay.createBatch({ bank: 'kbank', rows: [], directLines: [ext({ workName: ' 중복검사   작업', feeAmount: 4321, bankAccount: '110123456789' })], by: 't' });
    assert.strictEqual(e2.code, 'direct_duplicate', '이름 공백·계좌 하이픈이 달라도 같은 줄');
    assert.ok((await pay.createBatch({ bank: 'kbank', rows: [], directLines: [ext({ workName: '중복검사 작업', feeAmount: 4321, bankAccount: '110123456780' })], by: 't' })).ok, '계좌가 다르면 다른 줄');
  });
  await ta('§5c 동시에 같은 줄을 담는 두 요청 → 한 번만(트랜잭션 직렬화 · 의미 시험)', async () => {
    const line = () => lnk('return_comp', 6, { productAmount: 31337 });
    const [a, b] = await Promise.all([
      pay.createBatch({ bank: 'kbank', rows: [], directLines: [line()], by: 'A' }),
      pay.createBatch({ bank: 'kbank', rows: [], directLines: [line()], by: 'B' })]);
    assert.strictEqual([a, b].filter(x => x.ok).length, 1, JSON.stringify([a.code, b.code]));
    assert.strictEqual([a, b].find(x => !x.ok).code, 'direct_duplicate');
    assert.strictEqual((await q(`SELECT COUNT(*)::int n FROM payment_batch_items WHERE direct_kind='return_comp' AND amount=31337 AND status IN ('pending','paid')`))[0].n, 1);
  });

  /* ═══ §6 파일 ═══ */
  await ta('§6 케이뱅크 엑셀 — 직접 줄도 문자열 셀(앞 0 보존) · 계좌는 숫자만 · 금액은 숫자', async () => {
    const out = await pay.createBatch({ bank: 'kbank', rows: [], directLines: [ext({ workName: '파일 시험', bankName: '농협', bankAccount: '012-3456-7890-12', accountHolder: '가짜파일', feeAmount: 12000, memo: '파일시험' }), lnk('price_diff', 6, { productAmount: 456 })], by: 't' });
    assert.ok(out.ok);
    const got = await pay.getBatch(out.batch.id, { db: pg });
    const buf = await pay.buildWorkbook('kbank', got.items.filter(i => i.status !== 'cancelled'));
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf);
    const ws = wb.worksheets[0];
    assert.strictEqual(ws.rowCount, 3);
    const byAmount = {}; ws.eachRow((row, i) => { if (i > 1) byAmount[row.getCell(3).value] = row; });
    const r1 = byAmount[12000];
    assert.strictEqual(r1.getCell(2).value, '01234567890' + '12'); assert.strictEqual(typeof r1.getCell(2).value, 'string');
    assert.strictEqual(r1.getCell(1).value, 'NH농협은행'); assert.strictEqual(typeof r1.getCell(3).value, 'number');
    assert.strictEqual(r1.getCell(4).value, '파일시험'); assert.strictEqual(r1.getCell(5).value, '가짜파일');
    const r2 = byAmount[456];
    assert.strictEqual(r2.getCell(2).value, '99887766554433'); assert.strictEqual(r2.getCell(5).value, '가짜육');
    await db.query(`UPDATE payment_batch_items SET status='cancelled' WHERE batch_id=$1`, [out.batch.id]);
  });

  /* ═══ §7 결과 반영 ═══ */
  const ctx7 = {};
  const kbankFile = (rows) => {
    const aoa = [['', '이체일시', '입금계좌', '이체금액', '예금주', '통장 표시', '처리결과']];
    rows.forEach(r => aoa.push(['', '2026-12-02 12:26:09', `${r.bank || '국민은행'} ${r.account}`, String(r.amount), r.holder || '가짜', r.memo || '', r.ok === false ? '오류' : '이체완료']));
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Sheet1');
    return { fileName: 'kbank-result.xlsx', base64: XLSX.write(wb, { type: 'base64', bookType: 'xlsx' }) };
  };
  await ta('§7 결과 반영 — 직접 줄은 paid/failed 만(입금 원장 0 · 작업보드 입금칸 0 · 리뷰어 안내 0) · 같은 회차의 보통 줄은 종전대로', async () => {
    // 보통 pending 줄 2개(10·11번 — 입금 대상 줄) + 직접 줄 3개(밖 작업 2 · 차액 1)를 한 회차에
    const b = await mkBatch('kbank', 'downloaded');
    await db.query(`INSERT INTO tab_configs (sheet_id, tab_name, display_name, sheetless) VALUES ('sheet-B','작업B','가짜 작업 B',FALSE)`);
    for (const r of [10, 11]) await db.query(`INSERT INTO review_index (sheet_id, tab_name, row_index, reviewer_name, is_submitted, is_submitted2) VALUES ('sheet-B','작업B',$1,'가짜',TRUE,'NONE')`, [r]);
    const n10 = await mkItem(b, { sheet: 'sheet-B', tab: '작업B', row: 10, name: '가짜십', status: 'pending', account: '55500011122233', product: 10000, fee: 1000 });
    const n11 = await mkItem(b, { sheet: 'sheet-B', tab: '작업B', row: 11, name: '가짜십일', status: 'pending', account: '55500011122244', product: 10000, fee: 1000 });
    const dsaved = await ins(b, dl.parseDirectLines([
      ext({ workName: '반영 시험 A', feeAmount: 6000, bankAccount: '777000111222' }), ext({ workName: '반영 시험 B', feeAmount: 7000, bankAccount: '777000111333' }),
      lnk('price_diff', 5, { productAmount: 1500 })]));
    await db.query(`UPDATE payment_batches SET item_count=5 WHERE id=$1`, [b]);
    const recordsBefore = (await q(`SELECT COUNT(*)::int n FROM payment_records`))[0].n;
    boardCalls.length = 0; noticeCalls = 0;
    const file = kbankFile([
      { account: '55500011122233', amount: 11000, holder: '가짜십' },                          // 보통 줄 10: 성공
      { account: '55500011122244', amount: 11000, holder: '가짜십일', ok: false },           // 보통 줄 11: 은행 실패 → 안내 대상
      { bank: '신한은행', account: '777000111222', amount: 6000 },                            // 직접 A: 성공
      { account: '00123400056789', amount: 1500 },                                             // 직접 차액(5번 계좌): 성공
      /* 직접 B(7000원)는 결과 파일에 없음 → 실패 */]);
    const out = await RES.applyResultFile({ batchId: b, fileName: file.fileName, base64: file.base64, by: 't', notifyFailed: true });
    assert.ok(out.ok, JSON.stringify(out));
    const st = Object.fromEntries((await q(`SELECT id, status, direct_kind FROM payment_batch_items WHERE batch_id=$1`, [b])).map(r => [r.id, r]));
    assert.strictEqual(st[n10.id].status, 'paid'); assert.strictEqual(st[n11.id].status, 'failed');
    const dA = dsaved[0], dB = dsaved[1], dC = dsaved[2];
    assert.strictEqual(st[dA.id].status, 'paid'); assert.strictEqual(st[dB.id].status, 'failed'); assert.strictEqual(st[dC.id].status, 'paid');
    // 입금 원장·작업보드: 보통 줄 10 하나만
    const recs = await q(`SELECT sheet_id, tab_name, row_index FROM payment_records ORDER BY id`);
    assert.strictEqual(recs.length - recordsBefore, 1); assert.deepStrictEqual(recs.slice(-1)[0], { sheet_id: 'sheet-B', tab_name: '작업B', row_index: 10 });
    assert.deepStrictEqual(boardCalls.map(x => [x.sheetId, x.rowIndex]), [['sheet-B', 10]], '작업보드 입금칸은 보통 줄만');
    assert.strictEqual((await q(`SELECT is_submitted2 FROM review_index WHERE tab_name='작업B' AND row_index=10`))[0].is_submitted2, 'PAID');
    // 연결 줄 5번 — 차액이 paid 여도 보통 줄 잠금/표시는 그대로(원래 paid 항목 하나)
    assert.strictEqual((await q(`SELECT COUNT(*)::int n FROM payment_batch_items WHERE sheet_id=$1 AND tab_name=$2 AND row_index=5 AND status IN ('pending','paid')`, [S, T]))[0].n, 1);
    assert.strictEqual(noticeCalls, 1, '리뷰어 문의 안내는 보통 실패 줄(11)에만 — 직접 줄 실패(B)는 보내지 않는다');
    assert.strictEqual(out.applied, 3, '반영 건수 = 보통 1 + 직접 2');
    assert.strictEqual((await q(`SELECT status FROM payment_batches WHERE id=$1`, [b]))[0].status, 'applied');
    // 같은 파일 다시 반영 — 이미 처리됨(이중 반영 0)
    await assert.rejects(RES.applyResultFile({ batchId: b, fileName: file.fileName, base64: file.base64, by: 't' }), e => ['duplicate_file', 'empty', 'already_applied', 'file_used'].includes(e.code) || /이미|사용/.test(e.message));
    assert.strictEqual((await q(`SELECT COUNT(*)::int n FROM payment_records`))[0].n - recordsBefore, 1);
    assert.strictEqual((await q(`SELECT fail_reason FROM payment_batch_items WHERE id=$1`, [dB.id]))[0].fail_reason.includes('결과 파일'), true);
    Object.assign(ctx7, { b, dB });
  });
  await ta('§7b 입금일 소급(backfill)도 직접 줄을 작업보드로 보내지 않는다 — 직접 줄만 paid 인 회차는 기록할 항목 0', async () => {
    const b = await mkBatch('kbank', 'applied');
    const d = (await ins(b, dl.parseDirectLines([lnk('price_diff', 5, { productAmount: 999 })])))[0];
    await db.query(`UPDATE payment_batch_items SET status='paid', paid_at=NOW() WHERE id=$1`, [d.id]);
    await assert.rejects(RES.backfillPaidDepositStamp({ batchId: b, by: 't' }), e => e.code === 'no_paid_items');
  });

  /* ═══ §8 실패한 줄 다시 담기 ═══ */
  await ta('§8 실패 줄 재료 — 보통 실패 줄은 줄 좌표 · 직접 실패 줄은 다시 만들 수 있는 내용 · 다시 담으면 새 회차(실패 건은 중복 아님)', async () => {
    const failedBatch = (await q(`SELECT batch_id FROM payment_batch_items WHERE status='failed' AND direct_work_name='반영 시험 B'`))[0].batch_id;
    const list = await dl.listFailedItems(failedBatch, { db: pg });
    assert.deepStrictEqual(list.normal.map(x => [x.sheetId, x.tabName, x.rowIndex, x.reviewerName]), [['sheet-B', '작업B', 11, '가짜십일']]);
    assert.strictEqual(list.direct.length, 1);
    const f = list.direct[0];
    assert.deepStrictEqual([f.kind, f.workName, f.amount, f.feeAmount, f.bankAccount, f.bankName], ['external_work', '반영 시험 B', 7000, 7000, '777000111333', '신한은행']);
    const again = await pay.createBatch({ bank: 'kbank', rows: [], directLines: [{ kind: f.kind, reason: f.reason, workName: f.workName, manualRef: f.manualRef, productAmount: f.productAmount, feeAmount: f.feeAmount, bankName: f.bankName, bankAccount: f.bankAccount, accountHolder: f.accountHolder }], by: 't' });
    assert.ok(again.ok, JSON.stringify(again));
    // 보통 실패 줄(11번)은 잠금이 풀려 있다 — 보통 경로로 다시 담긴다(직접 줄 없이)
    const re = await q(`INSERT INTO payment_batch_items (batch_id, sheet_id, tab_name, row_index, amount, status) VALUES ($1,'sheet-B','작업B',11,11000,'pending') RETURNING id`, [again.batch.id]);
    assert.ok(re[0].id);
  });

  /* ═══ §9 피드 ═══ */
  await ta('§9 피드 — 보통 항목 모양 불변 · 연결 줄 = 작업 좌표+direct_kind · 밖 작업 = external · 작업 연결 목록에서 밖 작업 제외', async () => {
    const batches = await feed.batchSummaries(pg);
    const b = (await q(`SELECT DISTINCT batch_id FROM payment_batch_items WHERE direct_work_name='반영 시험 A'`))[0].batch_id;
    const sum = batches.find(x => x.id === b);
    assert.strictEqual(sum.paid_count, 3); assert.strictEqual(sum.amount_sum, 11000 + 6000 + 1500);
    const items = (await feed.batchItems([b], pg)).items;
    const normal = items.find(i => i.row_index === 10);
    assert.deepStrictEqual(Object.keys(normal).sort(), ['adjusted', 'amount', 'batch_id', 'campaign_id', 'id', 'paid_at', 'product_price', 'review_fee', 'row_index', 'sheet_id', 'snapshot_amount', 'tab_name']);
    const ex = items.find(i => i.direct_kind === 'external_work');
    assert.strictEqual(ex.sheet_id, null); assert.strictEqual(ex.tab_name, null); assert.strictEqual(ex.row_index, null);
    assert.deepStrictEqual(ex.external, { work_name: '반영 시험 A', intranet_manual_ref: null });
    assert.strictEqual(ex.amount, 6000); assert.strictEqual(ex.review_fee, 6000); assert.strictEqual(ex.product_price, 0);
    const lk = items.find(i => i.direct_kind === 'price_diff');
    assert.deepStrictEqual([lk.sheet_id, lk.tab_name, lk.row_index, lk.link_row_index, lk.amount, lk.product_price], [S, T, null, 5, 1500, 1500]);
    assert.strictEqual(Object.keys(lk).join().includes('external'), false);
    // 인트라넷 선지급 줄 연결이 있는 밖 작업
    const mb = await mkBatch('kbank', 'applied');
    const [m] = await ins(mb, dl.parseDirectLines([ext({ workName: '연결 시험', manualRef: 'ml_77', feeAmount: 100 })]));
    await db.query(`UPDATE payment_batch_items SET status='paid', paid_at=NOW() WHERE id=$1`, [m.id]);
    const mi = (await feed.batchItems([mb], pg)).items[0];
    assert.deepStrictEqual(mi.external, { work_name: '연결 시험', intranet_manual_ref: 'ml_77' });
    assert.ok(!JSON.stringify(items).includes('가짜받는이') && !JSON.stringify(items).includes('블로그 체험단 리뷰비') && !JSON.stringify(items).includes('777000111222'), '이름·계좌·사유 글은 피드에 없다');
    const links = await feed.tabLinks(pg);
    assert.ok(links.every(l => l.sheet_id !== ''), '리뷰웹 밖 작업은 작업 연결 목록에 없다');
    assert.ok(links.some(l => l.sheet_id === S));
  });

  /* ═══ §10 수동 대조 거부 · 영수증 판정 제외 ═══ */
  await ta('§10 수동 대조(계좌/금액 불일치)는 직접 줄을 거부 · 영수증 판정은 직접 줄을 보지 않는다', async () => {
    // §7 에서 반영한 회차의 직접 줄(7000원 · 결과 파일에 없어 실패)을 「이체완료 미확인 행」에 수동으로 붙이려는 시도 — 입금 원장·작업보드 기록으로 이어지는 길이라 거부해야 한다
    const { b, dB } = ctx7;
    const up = (await q(`SELECT id FROM payment_result_uploads WHERE batch_id=$1`, [b]))[0].id;
    await db.query(`UPDATE payment_result_uploads SET summary = COALESCE(summary,'{}'::jsonb) || $2::jsonb WHERE id=$1`,
      [up, JSON.stringify({ preview: { unmatchedResults: [{ seq: 99, success: true, amount: 7000, accountTail: '1333', transferredAt: '2026-12-02 12:26:09' }] } })]);
    const recBefore = (await q(`SELECT COUNT(*)::int n FROM payment_records`))[0].n;
    await assert.rejects(RES.reconcileAccountMismatch({ batchId: b, uploadId: up, itemId: dB.id, resultSeq: 99, by: 't' }), e => e.code === 'not_eligible' && /직접 추가 줄/.test(e.message));
    await assert.rejects(RES.reconcileAmountMismatch({ batchId: b, uploadId: up, itemId: dB.id, resultSeq: 99, note: 'x', by: 't' }), e => e.code === 'not_eligible' && /직접 추가 줄/.test(e.message));
    assert.strictEqual((await q(`SELECT status FROM payment_batch_items WHERE id=$1`, [dB.id]))[0].status, 'failed', '거부 뒤에도 항목 상태 그대로');
    assert.strictEqual((await q(`SELECT COUNT(*)::int n FROM payment_records`))[0].n, recBefore);
    const bb = await mkBatch('kbank', 'downloaded');
    await ins(bb, dl.parseDirectLines([ext({ workName: '영수증 시험', feeAmount: 4000 })]));
    const got = await pay.getBatch(bb, { db: pg });
    const rc = await pay.checkBatchReceiptEligibility(got, { db: pg });
    assert.deepStrictEqual(rc, { ok: true, blocked: [] });
  });


  /* ═══ §12 줄 수 — 50줄 제한 없음 · 기술 상한 2,000 ═══ */
  await ta('§12 붙여 넣은 많은 줄 — 51줄·2,000줄 모두 한 회차에(50줄 제한 없음) · 2,001줄은 분명한 말로 거부(회차 0)', async () => {
    assert.strictEqual(dl.MAX_LINES, 2000); assert.strictEqual(dl.MAX_LINES, require('../src/utils/directPasteParse').MAX_PASTE_ROWS);
    assert.strictEqual(dl.MAX_LINE_AMOUNT, require('../src/utils/directPasteParse').MAX_LINE_AMOUNT, '화면 미리보기와 서버 상한이 같은 값');
    const mk = (n, base) => Array.from({ length: n }, (_, i) => ext({ workName: '대량 시험 ' + base, feeAmount: 1000 + (i % 7), bankAccount: String(2000000000000 + base * 100000 + i), accountHolder: '가짜' + i }));
    const t0 = Date.now();
    const o51 = await pay.createBatch({ bank: 'kbank', rows: [], directLines: mk(51, 1), by: 't' });
    assert.ok(o51.ok, JSON.stringify(o51).slice(0, 200)); assert.strictEqual(o51.batch.itemCount, 51);
    const o2000 = await pay.createBatch({ bank: 'hana', rows: [], directLines: mk(2000, 2), by: 't' });
    assert.ok(o2000.ok, JSON.stringify(o2000).slice(0, 200)); assert.strictEqual(o2000.batch.itemCount, 2000);
    assert.strictEqual(o2000.batch.totalAmount, mk(2000, 2).reduce((a, l) => a + l.feeAmount, 0));
    console.log(`    · 2,000줄 회차 생성 ${Date.now() - t0}ms(51줄 + 2,000줄 · PGlite)`);
    const n = (await q(`SELECT COUNT(*)::int n FROM payment_batches`))[0].n;
    const o2001 = await pay.createBatch({ bank: 'kbank', rows: [], directLines: mk(2001, 3), by: 't' });
    assert.strictEqual(o2001.ok, false); assert.strictEqual(o2001.code, 'direct_too_many'); assert.match(o2001.error, /2,000줄/); assert.match(o2001.error, /2,001줄/);
    assert.strictEqual((await q(`SELECT COUNT(*)::int n FROM payment_batches`))[0].n, n);
    await db.query(`UPDATE payment_batch_items SET status='cancelled' WHERE batch_id = ANY($1::uuid[])`, [[o51.batch.id, o2000.batch.id]]);
  });

  /* ═══ §13 파일 — 리뷰웹 줄 뒤에 직접 줄 · 하나은행 .xls ═══ */
  const kindsOf = (items) => items.map(i => i.direct_kind || 'normal');
  const sheetRows = (buf) => XLSX.utils.sheet_to_json(XLSX.read(buf, { type: 'buffer' }).Sheets[XLSX.read(buf, { type: 'buffer' }).SheetNames[0]], { header: 1, raw: true, blankrows: false });
  async function mixedBatch(bank) {
    const b = await mkBatch(bank, 'downloaded');
    const c = await pg.connect();   // 회차 만들기와 같은 모양 — 보통 줄과 직접 줄이 **같은 트랜잭션**(같은 NOW())
    try {
      await c.query('BEGIN');
      for (const [row, name, acct, bc] of [[31, '가짜일', '55500011122201', '004'], [32, '가짜이', '55500011122202', '090'], [33, '가짜삼', '55500011122203', '088']]) {
        await c.query(`INSERT INTO payment_batch_items (batch_id, sheet_id, tab_name, row_index, reviewer_name, bank_name, bank_code, bank_account, account_holder, product_price, review_fee, amount, transfer_memo, status)
          VALUES ($1,'sheet-F','작업F',$2,$3,'x',$4,$5,$3,10000,1000,11000,'정상','pending')`, [b, row, name, bc, acct]);
      }
      await dl.insertDirectLines(c, b, dl.parseDirectLines([
        ext({ workName: '순서 시험', feeAmount: 5000, bankAccount: '777000111901', accountHolder: '가짜받음일' }),
        ext({ workName: '순서 시험', feeAmount: 6000, bankAccount: '777000111902', accountHolder: '가짜받음이', bankName: '카카오뱅크' }),
        ext({ workName: '순서 시험', feeAmount: 7000, bankAccount: '0123400056789', accountHolder: '가짜받음삼', bankName: '하나은행' })], { bank }));
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
    return b;
  }
  await ta('§13 파일 순서 — 케이뱅크·하나은행 모두 리뷰웹 줄이 먼저 · 직접 줄은 담은 순서로 뒤에 · 같은 트랜잭션이어도', async () => {
    for (const bank of ['kbank', 'hana']) {
      const b = await mixedBatch(bank);
      const got = await pay.getBatch(b, { db: pg });
      assert.deepStrictEqual(kindsOf(got.items), ['normal', 'normal', 'normal', 'external_work', 'external_work', 'external_work'], bank + ' 회차 항목 정렬(created_at,id)');
      assert.deepStrictEqual(got.items.slice(3).map(i => Number(i.amount)), [5000, 6000, 7000], '직접 줄은 담은 순서');
      // 항목 순서가 뒤섞여 들어와도(직접 줄이 앞에 와도) 파일에서는 보통 줄이 먼저 · 각 묶음 안의 순서는 그대로
      const scrambled = [...got.items.slice(3), ...got.items.slice(0, 3)];
      const buf = await pay.buildWorkbook(bank, scrambled);
      const rows = bank === 'kbank' ? (await (async () => { const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf); const o = []; wb.worksheets[0].eachRow(r => o.push(r.values.slice(1))); return o; })()) : sheetRows(buf);
      const amtCol = bank === 'kbank' ? 2 : 2;
      const amounts = rows.slice(1).map(r => Number(r[amtCol]));
      assert.deepStrictEqual(amounts, [11000, 11000, 11000, 5000, 6000, 7000], bank + ' 파일 금액 순서');
      const kindByKey = new Map(got.items.map(i => [`${String(i.bank_account).replace(/\D/g, '')}|${Number(i.amount)}|${i.account_holder}`, i.direct_kind || 'normal']));
      const kinds = rows.slice(1).map(r => kindByKey.get(`${String(r[1]).replace(/\D/g, '')}|${Number(r[2])}|${bank === 'kbank' ? r[4] : r[3]}`));   // 파일의 계좌·금액·예금주 → DB 항목 종류
      assert.ok(kinds.every(Boolean), '파일 줄 모두 DB 항목과 짝이 맞다');
      console.log(`    · ${bank === 'kbank' ? '케이뱅크 .xlsx' : '하나은행 .xls'} 파일 줄 순서(종류): ${kinds.join(' → ')} · 첫 줄=${kinds[0]} · 마지막 줄=${kinds[kinds.length - 1]} · 금액 ${amounts.join(',')}`);
      assert.strictEqual(kinds[0], 'normal'); assert.strictEqual(kinds[kinds.length - 1], 'external_work');
      if (bank === 'hana') {
        assert.strictEqual(pay.batchFileFormat('hana').ext, 'xls');
        assert.deepStrictEqual([...buf.slice(0, 4)], [0xD0, 0xCF, 0x11, 0xE0], 'BIFF8/OLE2 (.xls)');
        assert.deepStrictEqual(rows[0], ['입금은행코드', '입금계좌번호', '이체금액', '예상예금주', '보내는분 통장표시내용', '받는분 통장표시내용', 'CMS/모집인코드']);
        const ext1 = rows[4]; assert.strictEqual(ext1[0], '088', '은행코드는 문자열 · 앞 0 보존'); assert.strictEqual(typeof ext1[0], 'string');
        assert.strictEqual(ext1[1], '777000111901'); assert.strictEqual(ext1[3], '가짜받음일');
        const last = rows[6]; assert.strictEqual(last[0], '081'); assert.strictEqual(last[1], '0123400056789'); assert.strictEqual(typeof last[1], 'string');
        const wb = XLSX.read(buf, { type: 'buffer' }); const ws = wb.Sheets[wb.SheetNames[0]];
        assert.strictEqual(ws['B7'].t, 's'); assert.strictEqual(ws['C7'].t, 'n');
      } else {
        assert.strictEqual(pay.batchFileFormat('kbank').ext, 'xlsx');
      }
      await db.query(`UPDATE payment_batch_items SET status='cancelled' WHERE batch_id=$1`, [b]);
    }
  });
  await ta('§13b 회차 항목 정렬이 파일·결과 반영·통장이 보는 순서(created_at,id)와 같다 — 직접 줄은 보통 줄 created_at 보다 늦다', async () => {
    const b = await mixedBatch('hana');
    const r = await q(`SELECT direct_kind, created_at FROM payment_batch_items WHERE batch_id=$1`, [b]);
    const maxNormal = Math.max(...r.filter(x => !x.direct_kind).map(x => +new Date(x.created_at)));
    assert.ok(r.filter(x => x.direct_kind).every(x => +new Date(x.created_at) > maxNormal));
    await db.query(`UPDATE payment_batch_items SET status='cancelled' WHERE batch_id=$1`, [b]);
  });

  /* ═══ §14 하나은행 이름 맞추기 격리 (결정 317 §7) ═══ */
  await ta('§14 하나은행 — 직접 줄은 이름 맞추기 후보에서 빠지고 · 같은 금액·겹치는 이름의 리뷰웹 줄도 빠진다(서로의 통장 줄을 가져가지 않는다)', async () => {
    const bankSvc = require('../src/services/paymentBank.service');
    const T0 = Date.now() + 5000;
    const it = (id, holder, amount, direct) => ({ id, amount, holder: bankSvc.normPayee(holder), createdAt: T0 - 60000, direct: !!direct });
    const row = (tid, name, amount) => ({ tid, at: T0, amount, kind: 'bulk_out', name: bankSvc.normPayee(name) });
    // (순수) 이름·금액이 같은 리뷰웹 줄 + 직접 줄 → 둘 다 후보 제외 → 같은 통장 줄을 누구도 가져가지 못함
    let pool_ = bankSvc.isolateDirectLines([it('N', '홍길동', 5000), it('E', '홍길동', 5000, true)]);
    assert.deepStrictEqual(pool_.map(x => x.id), []); assert.strictEqual(bankSvc.matchByName([row('t1', '홍길동', 5000)], pool_).size, 0);
    // 이름이 앞부분만 겹쳐도(은행이 이름을 자르는 규칙) 같은 취급
    pool_ = bankSvc.isolateDirectLines([it('N', '김철수', 6000), it('E', '김철', 6000, true)]);
    assert.deepStrictEqual(pool_.map(x => x.id), []);
    // 금액이 다르거나 이름이 겹치지 않으면 리뷰웹 줄은 종전대로 맞춘다 · 직접 줄은 언제나 후보가 아니다
    pool_ = bankSvc.isolateDirectLines([it('N1', '가짜일', 4000), it('N2', '가짜삼', 4000), it('N3', '홍길동', 5100), it('E1', '가짜이', 4000, true), it('E2', '홍길동', 5000, true)]);
    assert.deepStrictEqual(pool_.map(x => x.id).sort(), ['N1', 'N2', 'N3']);
    const m = bankSvc.matchByName([row('a', '가짜일', 4000), row('b', '가짜이', 4000), row('c', '가짜삼', 4000), row('d', '홍길동', 5100), row('e', '홍길동', 5000)], pool_);
    assert.deepStrictEqual([...m.entries()].sort(), [['a', 'N1'], ['c', 'N2'], ['d', 'N3']], '직접 줄(가짜이·홍길동 5000)의 통장 줄은 짝 없음');
    assert.deepStrictEqual(bankSvc.isolateDirectLines([it('X', '가짜', 1)]).map(x => x.id), ['X'], '직접 줄이 없으면 종전 그대로');
    // (진짜 SQL) 하나은행 회차들을 읽는 _matchNames — 같은 흐름
    const hb = await mkBatch('hana', 'downloaded');
    const nm = async (name, amt) => (await q(`INSERT INTO payment_batch_items (batch_id, sheet_id, tab_name, row_index, reviewer_name, bank_name, bank_code, bank_account, account_holder, product_price, review_fee, amount, status)
      VALUES ($1,'sheet-H','작업H',$2,$3,'하나은행','081','9990000111',$3,$4,0,$4,'pending') RETURNING id`, [hb, 100 + Math.floor(Math.random() * 1e6), name, amt]))[0].id;
    const n1 = await nm('가짜일', 4001), n3 = await nm('가짜삼', 4001), nHong = await nm('홍길순', 5001), nKeep = await nm('가짜오', 7001);
    const he = await pay.createBatch({ bank: 'hana', rows: [], directLines: [ext({ workName: '이름 격리', feeAmount: 4001, bankAccount: '880000111001', accountHolder: '가짜이' }),
      ext({ workName: '이름 격리', feeAmount: 5001, bankAccount: '880000111002', accountHolder: '홍길순' })], by: 't' });
    assert.ok(he.ok);
    const [dE1, dE2] = (await q(`SELECT id, amount FROM payment_batch_items WHERE batch_id=$1 ORDER BY created_at, id`, [he.batch.id]));
    const rowsIn = [row('s1', '가짜일', 4001), row('s2', '가짜이', 4001), row('s3', '가짜삼', 4001), row('s4', '홍길순', 5001), row('s5', '가짜오', 7001)];
    const out = await bankSvc.__matchNamesForTest(pg, 'hana', rowsIn, Date.now() - 3600 * 1000);
    assert.deepStrictEqual([...out.entries()].sort(), [['s1', n1], ['s3', n3], ['s5', nKeep]].sort(), '직접 줄 이름(가짜이)과 같은 금액의 통장 줄은 어느 줄과도 짝짓지 않고 · 이름이 겹치는 리뷰웹 줄(홍길순)은 후보에서 빠진다');
    assert.ok(![...out.values()].includes(dE1.id) && ![...out.values()].includes(dE2.id) && ![...out.values()].includes(nHong));
    await db.query(`UPDATE payment_batch_items SET status='cancelled' WHERE batch_id = ANY($1::uuid[])`, [[hb, he.batch.id]]);
  });

  await ta('§14b ★ [리뷰 P1] 은행이 이름을 자른 줄(김철)이 리뷰웹 줄(김철수)과 직접 줄(김철민)에 **둘 다** 맞을 수 있으면 — 리뷰웹 줄도 통장으로 완료하지 않는다(결과 파일로) · 정확히 한쪽만 맞는 줄은 종전대로', async () => {
    const bankSvc = require('../src/services/paymentBank.service');
    const T0 = Date.now() + 5000;
    const it = (id, holder, amount, direct) => ({ id, amount, holder: bankSvc.normPayee(holder), createdAt: T0 - 60000, direct: !!direct, status: 'pending' });
    const row = (tid, name, amount) => ({ tid, at: T0, amount, kind: 'bulk_out', name: bankSvc.normPayee(name) });
    // 정확한 재현 — isolateDirectLines → matchByName → planConfirm
    const items = [it('N', '김철수', 6000), it('E', '김철민', 6000, true)];
    const rowsT = [row('t1', '김철', 6000)];
    const pool_ = bankSvc.isolateDirectLines(items, rowsT);
    const matched = bankSvc.matchByName(rowsT, pool_);
    assert.strictEqual(matched.size, 0, '잘린 이름(김철)은 김철수·김철민 둘 다에 맞을 수 있다 — 어느 쪽 이체인지 알 수 없으니 누구와도 짝짓지 않는다');
    const rec = { mode: 'name', matched: new Map([...matched].map(([tid, id]) => [id, T0])) };
    const plan = bankSvc.planConfirm(rec, items.filter(x => !x.direct));
    assert.deepStrictEqual(plan.paid.map(x => x.item.id), [], '리뷰웹 줄(김철수)이 이체 완료로 적히지 않는다'); assert.strictEqual(plan.unresolved.length, 1);
    // 통장 줄을 넘기지 않는 호출은 종전 규칙만(③ 건너뜀) — 그래서 호출하는 곳이 반드시 넘긴다(아래 소스 가드)
    assert.deepStrictEqual(bankSvc.isolateDirectLines(items).map(x => x.id), ['N']);
    assert.ok(/isolateDirectLines\(items\.map\([\s\S]*?direct: !!it\.direct_kind \}\)\), rows\)/.test(require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'services', 'paymentBank.service.js'), 'utf8')), '_matchNames 는 통장 줄(rows)을 넘긴다');
    // 은행이 전체 이름을 찍었으면 정확히 한쪽에만 맞는다 — 리뷰웹 줄은 종전대로 맞는다
    const full = [row('f1', '김철수', 6000), row('f2', '김철민', 6000)];
    const p2 = bankSvc.isolateDirectLines(items, full); assert.deepStrictEqual(p2.map(x => x.id), ['N']); assert.deepStrictEqual([...bankSvc.matchByName(full, p2).entries()], [['f1', 'N']]);
    const only = [row('o1', '김철수', 6000)]; assert.deepStrictEqual(bankSvc.isolateDirectLines(items, only).map(x => x.id), ['N'], '김철수 줄 하나뿐이면 김철민(직접)에는 맞지 않는다');
    // 금액이 다르거나 시간 창 밖이면 상관없다
    assert.deepStrictEqual(bankSvc.isolateDirectLines(items, [row('x', '김철', 7000)]).map(x => x.id), ['N'], '다른 금액의 잘린 줄은 상관없다');
    assert.deepStrictEqual(bankSvc.isolateDirectLines(items, [{ ...row('y', '김철', 6000), at: T0 + 30 * 24 * 3600 * 1000 }]).map(x => x.id), ['N'], '시간 창 밖의 줄은 상관없다');
    // 한 글자(김)는 맞추지 않는 규칙 그대로 — 한 글자 이름 줄은 어느 쪽도 막지 않는다
    assert.deepStrictEqual(bankSvc.isolateDirectLines(items, [row('z', '김', 6000)]).map(x => x.id), ['N']);
    // 리뷰웹 줄끼리(직접 줄 없음)는 종전 그대로
    assert.deepStrictEqual(bankSvc.isolateDirectLines([it('A', '김철수', 6000), it('B', '김철민', 6000)], rowsT).map(x => x.id), ['A', 'B']);
    // (진짜 SQL) 같은 흐름 — _matchNames 가 통장 줄을 함께 넘긴다
    const hb = await mkBatch('hana', 'downloaded');
    const nId = (await q(`INSERT INTO payment_batch_items (batch_id, sheet_id, tab_name, row_index, reviewer_name, bank_name, bank_code, bank_account, account_holder, product_price, review_fee, amount, status)
      VALUES ($1,'sheet-H','작업H',$2,'김철수','하나은행','081','9990000222','김철수',6002,0,6002,'pending') RETURNING id`, [hb, 700 + Math.floor(Math.random() * 1e6)]))[0].id;
    const he = await pay.createBatch({ bank: 'hana', rows: [], directLines: [ext({ workName: '잘린 이름', feeAmount: 6002, bankAccount: '880000222001', accountHolder: '김철민' })], by: 't' });
    assert.ok(he.ok);
    const out = await bankSvc.__matchNamesForTest(pg, 'hana', [row('q1', '김철', 6002)], Date.now() - 3600 * 1000);
    assert.strictEqual(out.size, 0, '잘린 줄은 리뷰웹 줄(김철수)에도 직접 줄(김철민)에도 짝짓지 않는다'); assert.ok(![...out.values()].includes(String(nId)));
    const out2 = await bankSvc.__matchNamesForTest(pg, 'hana', [row('q2', '김철수', 6002)], Date.now() - 3600 * 1000);
    assert.deepStrictEqual([...out2.entries()], [['q2', String(nId)]], '전체 이름이 찍힌 줄은 종전대로 리뷰웹 줄과 맞는다');
    await db.query(`UPDATE payment_batch_items SET status='cancelled' WHERE batch_id = ANY($1::uuid[])`, [[hb, he.batch.id]]);
  });

  /* ═══ §15 하나은행 결과 파일 반영 ═══ */
  await ta('§15 하나은행 결과 파일 — 직접 줄도 paid/failed(입금 원장·작업보드 0) · 보통 줄은 종전대로 · 계좌+금액으로 짝(이름·표시는 쓰지 않는다)', async () => {
    const b = await mkBatch('hana', 'downloaded');
    await db.query(`INSERT INTO tab_configs (sheet_id, tab_name, display_name, sheetless) VALUES ('sheet-C','작업C','가짜 작업 C',FALSE) ON CONFLICT DO NOTHING`);
    await db.query(`INSERT INTO review_index (sheet_id, tab_name, row_index, reviewer_name, is_submitted, is_submitted2) VALUES ('sheet-C','작업C',20,'가짜',TRUE,'NONE')`);
    const n = await mkItem(b, { sheet: 'sheet-C', tab: '작업C', row: 20, name: '가짜스물', status: 'pending', account: '66600011122233', product: 10000, fee: 1000, bankName: '하나은행', bankCode: '081' });
    const d = await ins(b, dl.parseDirectLines([ext({ workName: '하나 반영', feeAmount: 8800, bankAccount: '777000111555', accountHolder: '가짜받는이' }), ext({ workName: '하나 반영', feeAmount: 8900, bankAccount: '777000111556', accountHolder: '가짜받는이2' })], { bank: 'hana' }));
    await db.query(`UPDATE payment_batches SET item_count=3 WHERE id=$1`, [b]);
    const recBefore = (await q(`SELECT COUNT(*)::int n FROM payment_records`))[0].n; boardCalls.length = 0;
    const aoa = [['이체처리(예정)일', '입금계좌', '이체금액', '받는분', '받는분 통장표시', '처리상태'],
      ['2026-12-02', '하나은행 66600011122233', '11000', '가짜스물', '', '처리완료'], ['2026-12-02', '신한은행 777000111555', '8800', '가짜받는이', '', '처리완료']];   // 직접 둘째(8,900원)는 파일에 없음
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Sheet1');
    const out = await RES.applyResultFile({ batchId: b, fileName: 'hana-result.xlsx', base64: XLSX.write(wb, { type: 'base64', bookType: 'xlsx' }), by: 't', notifyFailed: false });
    assert.ok(out.ok, JSON.stringify(out));
    const st = Object.fromEntries((await q(`SELECT id, status FROM payment_batch_items WHERE batch_id=$1`, [b])).map(r => [r.id, r.status]));
    assert.deepStrictEqual([st[n.id], st[d[0].id], st[d[1].id]], ['paid', 'paid', 'failed']);
    assert.strictEqual((await q(`SELECT COUNT(*)::int n FROM payment_records`))[0].n - recBefore, 1, '입금 원장은 보통 줄 하나뿐');
    assert.deepStrictEqual(boardCalls.map(x => [x.sheetId, x.rowIndex]), [['sheet-C', 20]]);
  });

  /* ═══ §16 같은 줄 확인 — 한 번에 모아서 · 보통 줄과 겹침 ═══ */
  await ta('§16 같은 줄이 여럿이면 한 번에 모아 돌려준다(directIndexes) · 확인한 줄만 allowDuplicate 로 담긴다 · 회차의 보통 줄과 같은 계좌·금액이면 확인 필요', async () => {
    const first = await pay.createBatch({ bank: 'kbank', rows: [], directLines: [ext({ workName: '모아 시험', feeAmount: 2001, bankAccount: '910000000001' }), ext({ workName: '모아 시험', feeAmount: 2002, bankAccount: '910000000002' })], by: 't' });
    assert.ok(first.ok);
    const lines = (o = {}) => [ext({ workName: '모아 시험', feeAmount: 2001, bankAccount: '910000000001', ...(o[0] || {}) }), ext({ workName: '모아 시험', feeAmount: 2003, bankAccount: '910000000003' }), ext({ workName: '모아 시험', feeAmount: 2002, bankAccount: '910-0000-00002', ...(o[2] || {}) })];
    const n = (await q(`SELECT COUNT(*)::int n FROM payment_batches`))[0].n;
    const dup = await pay.createBatch({ bank: 'hana', rows: [], directLines: lines(), by: 't' });
    assert.strictEqual(dup.code, 'direct_duplicate'); assert.deepStrictEqual(dup.directIndexes, [0, 2]); assert.strictEqual(dup.directIndex, 0); assert.strictEqual(dup.needsConfirm, true);
    assert.strictEqual((await q(`SELECT COUNT(*)::int n FROM payment_batches`))[0].n, n, '확인이 필요하면 회차 0');
    const partial = await pay.createBatch({ bank: 'hana', rows: [], directLines: lines({ 0: { allowDuplicate: true } }), by: 't' });
    assert.deepStrictEqual(partial.directIndexes, [2], '확인한 줄은 빠지고 나머지만 남는다');
    const ok = await pay.createBatch({ bank: 'hana', rows: [], directLines: lines({ 0: { allowDuplicate: true }, 2: { allowDuplicate: true } }), by: 't' });
    assert.ok(ok.ok); assert.strictEqual(ok.batch.itemCount, 3);
    assert.deepStrictEqual((await q(`SELECT direct_duplicate_ok d FROM payment_batch_items WHERE batch_id=$1 ORDER BY created_at, id`, [ok.batch.id])).map(r => r.d), [true, false, true]);
    // 회차의 보통 줄과 같은 계좌·같은 금액
    const b = await mkBatch('kbank', 'downloaded'); const c = await pg.connect();
    try {
      await c.query('BEGIN');
      await c.query(`INSERT INTO payment_batch_items (batch_id, sheet_id, tab_name, row_index, reviewer_name, bank_name, bank_code, bank_account, account_holder, product_price, review_fee, amount, status)
        VALUES ($1,'sheet-G','작업G',41,'가짜겹침','국민은행','004','4440001112223','가짜겹침',9000,1000,10000,'pending')`, [b]);
      await assert.rejects(dl.insertDirectLines(c, b, dl.parseDirectLines([ext({ workName: '겹침', feeAmount: 10000, bankAccount: '444-0001-112223' })])), e => e.code === 'direct_duplicate' && e.indexes[0] === 0);
      await c.query('ROLLBACK'); await c.query('BEGIN');
      await c.query(`INSERT INTO payment_batch_items (batch_id, sheet_id, tab_name, row_index, reviewer_name, bank_name, bank_code, bank_account, account_holder, product_price, review_fee, amount, status)
        VALUES ($1,'sheet-G','작업G',41,'가짜겹침','국민은행','004','4440001112223','가짜겹침',9000,1000,10000,'pending')`, [b]);
      const saved = await dl.insertDirectLines(c, b, dl.parseDirectLines([ext({ workName: '겹침', feeAmount: 10000, bankAccount: '444-0001-112223', allowDuplicate: true })]));
      assert.strictEqual(saved.length, 1); await c.query('ROLLBACK');
    } finally { c.release(); }
  });

  /* ═══ §17 붙여넣기 미리보기(서버) ═══ */
  await ta('§17 미리보기 — 줄마다 문제 · 이미 있는 같은 줄(작업 이름 기준) · 직원이 고친 줄 다시 검사 · 쓰기 0', async () => {
    const txt = '은행\t계좌\t예금주\t이체금액\n국민은행\t110-123-456789\t가짜하나\t30,000\n없는은행\t110123456780\t가짜둘\t25000\n신한\t110123456781\t\t1000\n카카오뱅크\t3333123456789\t가짜넷\t24900원\n';
    const before = (await q(`SELECT COUNT(*)::int n FROM payment_batch_items`))[0].n;
    const pv = await dl.previewPaste({ text: txt, workName: '' });
    assert.ok(pv.ok); assert.deepStrictEqual([pv.count, pv.headerSkipped, pv.problemCount], [4, true, 2]);
    assert.deepStrictEqual(pv.rows.map(r => r.problems), [[], ['bank_unknown'], ['holder_missing'], []]);
    assert.strictEqual(pv.total, 30000 + 25000 + 1000 + 24900);
    // 이미 있는 같은 줄
    await db.query(`UPDATE payment_batch_items SET status='cancelled' WHERE direct_work_name = '미리보기 작업'`);
    const ex = await pay.createBatch({ bank: 'kbank', rows: [], directLines: [ext({ workName: '미리보기 작업', feeAmount: 30000, bankAccount: '110123456789', bankName: '국민은행' })], by: 't' });
    assert.ok(ex.ok);
    const pv2 = await dl.previewPaste({ text: txt, workName: ' 미리보기  작업 ' });
    assert.ok(pv2.rows[0].problems.includes('dup_existing')); assert.strictEqual(pv2.rows[0].dupExistingStatus, 'pending'); assert.ok(!pv2.rows[3].problems.includes('dup_existing'));
    assert.strictEqual((await dl.previewPaste({ text: txt, workName: '다른 작업' })).rows[0].problems.includes('dup_existing'), false, '작업 이름이 다르면 같은 줄이 아니다');
    // 고친 줄 다시 검사
    const fixed = await dl.previewPaste({ rows: [{ n: 2, bankName: '신한은행', bankAccount: '110123456780', accountHolder: '가짜둘', productAmount: 25000, feeAmount: 0 }, { n: 3, bankName: '신한', bankAccount: '1', accountHolder: 'x', productAmount: 0, feeAmount: 0 }], workName: '' });
    assert.deepStrictEqual(fixed.rows.map(r => r.problems), [[], ['account_bad', 'amount_zero']]);
    assert.strictEqual((await q(`SELECT COUNT(*)::int n FROM payment_batch_items`))[0].n, before + 1, '미리보기는 쓰지 않는다(위 createBatch 한 줄만 늘었다)');
    assert.strictEqual((await dl.previewPaste({ text: Array.from({ length: 2001 }, (_, i) => `국민은행\t110123456${String(i).padStart(3, '0')}\t가짜\t1000`).join('\n') })).code, 'direct_too_many');
    // 표에 붙이는 칸 나누기(split) — 해석하지 않고 칸 배열만 · 쓰기 0
    const gp = await dl.previewPaste({ text: '은행\t계좌\t예금주\t금액\n국민은행\t110-123-456789\t가짜\t1000', split: true });
    assert.strictEqual(gp.ok, true); assert.deepStrictEqual(gp.matrix, [['국민은행', '110-123-456789', '가짜', '1000']]); assert.strictEqual(gp.rows, undefined);
    assert.strictEqual((await q(`SELECT COUNT(*)::int n FROM payment_batch_items`))[0].n, before + 1, '칸 나누기도 쓰지 않는다');
    await db.query(`UPDATE payment_batch_items SET status='cancelled' WHERE batch_id=$1`, [ex.batch.id]);
  });

  /* ═══ §18 피드 — 은행 ═══ */
  await ta('§18 피드 — 직접 줄만 `bank`(회차 은행)를 싣는다(하나은행 밖 작업 포함) · 보통 항목 모양 그대로', async () => {
    const hb = await mkBatch('hana', 'applied'); const kb = await mkBatch('kbank', 'applied');
    const [h] = await ins(hb, dl.parseDirectLines([ext({ workName: '피드 은행 하나', feeAmount: 3300, bankAccount: '770000000011' })], { bank: 'hana' }));
    const [k] = await ins(kb, dl.parseDirectLines([ext({ workName: '피드 은행 케이', feeAmount: 3400, bankAccount: '770000000012' }), lnk('price_diff', 5, { productAmount: 1357 })]));
    await db.query(`UPDATE payment_batch_items SET status='paid', paid_at=NOW() WHERE batch_id = ANY($1::uuid[])`, [[hb, kb]]);
    const items = (await feed.batchItems([hb, kb], pg)).items;
    const byId = Object.fromEntries(items.map(i => [i.id, i]));
    assert.strictEqual(byId[h.id].bank, 'hana'); assert.strictEqual(byId[k.id].bank, 'kbank');
    assert.ok(items.filter(i => i.direct_kind).every(i => i.bank === 'hana' || i.bank === 'kbank'));
    assert.strictEqual(items.find(i => i.direct_kind === 'price_diff').bank, 'kbank');
    assert.ok(items.filter(i => !i.direct_kind).every(i => !('bank' in i)), '보통 항목에는 키를 더하지 않는다');
    const sums = await feed.batchSummaries(pg);
    assert.strictEqual(sums.find(x => x.id === hb).bank, 'hana'); assert.strictEqual(sums.find(x => x.id === kb).bank, 'kbank');
    assert.ok(!JSON.stringify(items).includes('가짜받는이'));
  });

  /* ═══ 소스 가드 ═══ */
  await ta('§11 소스 가드 — 결과 반영은 DB 가 돌려준 direct_kind 로 가른다 · 입금일 소급 SQL 제외 · 줄 번호 NULL 을 읽는 세 곳 제외 · 필수 스키마', () => {
    const resSrc = R('src/services/paymentResult.service.js');
    assert.ok(/RETURNING direct_kind[\s\S]{0,700}directPaid\+\+; continue;/.test(resSrc), 'paid 분기');
    assert.ok(/RETURNING notified_at, direct_kind[\s\S]{0,400}!r\.rows\[0\]\.direct_kind/.test(resSrc), 'failed 안내 분기');
    assert.ok(/i\.status = 'paid' AND i\.direct_kind IS NULL/.test(resSrc), '입금일 소급');
    const tb = R('src/services/trackB.service.js');
    assert.strictEqual((tb.match(/direct_kind IS NULL/g) || []).length, 3, 'row_index 를 읽는 세 곳');
    assert.ok(/\['direct_kind', 'direct_link_item_id'\]/.test(R('index.js')), '필수 스키마 목록');
    const mg = R('migrations/234_payment_direct_lines.sql');
    assert.ok(!/DROP INDEX|uq_payment_items_active/.test(mg.replace(/--[^\n]*/g, '')), '줄 잠금 인덱스를 건드리지 않는다');
    const svc = R('src/services/paymentDirectLines.service.js');
    assert.ok(!/payment_records|markDepositCells|recordDeposits|is_submitted2/.test(svc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')), '직접 줄 서비스는 입금 원장·작업보드를 쓰지 않는다');
    const paySrc = R('src/services/payment.service.js');
    assert.ok(/items = \[\.\.\.items\.filter\(it => !isDirect\(it\)\), \.\.\.items\.filter\(isDirect\)\]/.test(paySrc), '파일은 직접 줄을 뒤로');
    assert.ok(!/direct_kbank_only'?,? error: '직접 추가 줄은 케이뱅크/.test(paySrc), '밖 작업은 하나은행 회차도 담긴다');
    const bk = R('src/services/paymentBank.service.js');
    assert.ok(/isolateDirectLines\(items\.map/.test(bk) && /i\.direct_kind/.test(bk), '이름 맞추기는 직접 줄을 격리한다');
    assert.ok(/direct\/paste-preview/.test(R('src/routes/trackB.routes.js')), '미리보기 길');
    assert.ok(!/MAX_LINES = 50\b/.test(svc), '50줄 제한 없음');
  });

  console.log(`\n${fail ? '✗' : '✓'} 통과 ${pass} / 실패 ${fail}\n`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
