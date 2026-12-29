/**
 * paymentRefundPg.test.js — 결정 550 중복입금 회수 요청 · **진짜 PG** 동시성 검증
 * 실행: PGTEST_URL=postgres://... node tests/paymentRefundPg.test.js   (★ 마이그레이션된 **복사본** DB 에서만 — 행을 넣고 지운다)
 *
 *   PGlite 시험은 잠금을 흉내 내므로, 진짜 `pg_advisory_xact_lock` 으로 「같은 이체를 12번 동시에 눌러도 요청 1건」을 확인한다.
 */
'use strict';

if (process.env.PGTEST_URL) process.env.DATABASE_URL = process.env.PGTEST_URL;
if (!process.env.PGTEST_URL) {
  console.log('PGTEST_URL 미설정 — 진짜 PG 검증 건너뜀 (규칙은 paymentRefund.test.js)');
  process.exit(0);
}

const assert = require('assert');
const pool = require('../src/db/pool');
const svc = require('../src/services/paymentRefund.service');

const stamp = Date.now();
const SHEET = `wt_refundpg${stamp}`;
const TAB = '회수동시성검증탭';
const NAME = '가짜동시리뷰어';
const ACCT = '90000000999901';
const PRICE = 15000;
const DAY = 24 * 60 * 60 * 1000;
const q = async (sql, args) => (await pool.query(sql, args)).rows;
const kstMinute = ms => new Date(ms + 9 * 60 * 60 * 1000).toISOString().slice(0, 16);

(async () => {
  let batchId = null, participantId = null;
  try {
    const company = await svc.getCompanyAccount();
    if (!company.bank || !company.account || !company.holder) {
      await svc.saveCompanyAccount({ bank: '가짜은행', account: '90000000000001', holder: '가짜예금주', confirm: true, by: 'pg-test' });
    }
    await q(`INSERT INTO tab_configs (sheet_id, tab_name, display_name) VALUES ($1,$2,$2)`, [SHEET, TAB]);
    [{ id: participantId }] = await q(
      `INSERT INTO campaign_participants (sheet_id, tab_name, seq, reviewer_name, phone8, row_json, source)
       VALUES ($1,$2,1,$3,'00009999','{}'::jsonb,'manual') RETURNING id`, [SHEET, TAB, NAME]);
    [{ id: batchId }] = await q(`INSERT INTO payment_batches (bank, created_by) VALUES ('kbank','pg-test') RETURNING id`);
    const paidAt = Date.now() - 2 * DAY;
    await q(
      `INSERT INTO payment_batch_items (batch_id, sheet_id, tab_name, row_index, reviewer_name, bank_name, bank_account, product_price, amount, transfer_memo, status, paid_at)
       VALUES ($1,$2,$3,1,$4,'가짜은행',$5,$6,$6,'가짜통장표시','paid',$7)`,
      [batchId, SHEET, TAB, NAME, ACCT, PRICE, new Date(paidAt).toISOString()]);

    const found = await svc.lookupTransfers({ participantId });
    const first = found.transfers.find(t => t.selectable && t.amount === PRICE);
    assert.ok(first, '처음 입금 후보가 있어야 한다');

    // 분이 1 다른 두 모양을 섞는다 — 키가 달라도 같은 이체로 막혀야 한다(유니크 색인만으로는 못 막는 경우).
    const base = paidAt + DAY;
    const out = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => svc.createRequest({
      participantId, firstKey: first.key, manual: { at: kstMinute(base + (i % 2) * 60000), amount: PRICE }, recipientConfirmed: true, by: 'pg-test',
    })));
    assert.strictEqual(out.filter(o => o.status === 'fulfilled').length, 1, '동시 12번 → 1건');
    const codes = out.filter(o => o.status === 'rejected').map(o => o.reason.code);
    assert.ok(codes.every(c => c === 'already_requested'), `나머지는 already_requested: ${[...new Set(codes)]}`);
    const [{ c }] = await q(`SELECT COUNT(*)::int AS c FROM payment_refund_requests WHERE participant_id = $1`, [participantId]);
    assert.strictEqual(c, 1);
    console.log('✅ paymentRefundPg: 동시 12번 → 1건');
  } finally {
    // 이 시험이 넣은 행만 지운다.
    if (participantId) await q('DELETE FROM payment_refund_requests WHERE participant_id = $1', [participantId]);
    if (batchId) {
      await q('DELETE FROM payment_batch_items WHERE batch_id = $1', [batchId]);
      await q('DELETE FROM payment_batches WHERE id = $1', [batchId]);
    }
    await q('DELETE FROM campaign_participants WHERE sheet_id = $1', [SHEET]);
    await q('DELETE FROM tab_configs WHERE sheet_id = $1', [SHEET]);
    await pool.end();
  }
})().catch(e => { console.error(e); process.exit(1); });
