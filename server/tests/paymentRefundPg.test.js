/**
 * paymentRefundPg.test.js — 결정 550 중복입금 회수 요청 · **진짜 PG** 동시성 검증
 * 실행: PGTEST_URL=postgres://... node tests/paymentRefundPg.test.js   (★ 마이그레이션된 **복사본** DB 에서만 — 행을 넣고 지운다)
 *
 *   PGlite 시험은 잠금을 흉내 내므로, 진짜 `pg_advisory_xact_lock` 으로 확인한다.
 *     ① 같은 이체를 12번 동시에 눌러도 요청 1건
 *     ② 승인과 회수 요청이 동시에 — 같은 결과 파일 줄은 둘 중 하나만 가져간다
 */
'use strict';

if (process.env.PGTEST_URL) process.env.DATABASE_URL = process.env.PGTEST_URL;
if (!process.env.PGTEST_URL) {
  console.log('⚠ 건너뜀: paymentRefundPg — PGTEST_URL 미설정. 진짜 PG 검증(동시 12번 · 승인과 회수 요청 동시)은 돌리지 않았습니다.');
  process.exit(0);
}

const assert = require('assert');
const crypto = require('crypto');
const XLSX = require('@e965/xlsx');
const pool = require('../src/db/pool');
const svc = require('../src/services/paymentRefund.service');
const paymentProof = require('../src/services/paymentProof.service');

const stamp = Date.now();
const SHEET = `wt_refundpg${stamp}`;
const TAB = '회수동시성검증탭';
const NAME = '가짜동시리뷰어';
const ACCT = '90000000999901';
const PRICE = 15000;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const KST = 9 * HOUR;
const q = async (sql, args) => (await pool.query(sql, args)).rows;
const kstMinute = ms => new Date(ms + KST).toISOString().slice(0, 16);
const bankStamp = ms => new Date(ms + KST).toISOString().slice(0, 19).replace('T', ' ').replace(/-/g, '.');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** 성공 줄 두 개짜리 가짜 결과 파일을 올린다. */
async function uploadResult(batchId, times) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ['처리결과', '이체일시', '입금계좌', '이체금액', '예금주', '통장 표시'],
    ...times.map(at => ['이체완료', bankStamp(at), `가짜은행 ${ACCT}`, String(PRICE), '가짜예금주', '가짜통장표시']),
  ]), 's');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([[SHEET]]), 'x');   // 실행마다 지문이 다르게
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const [{ id }] = await q(
    `INSERT INTO payment_result_uploads (batch_id, bank, file_name, file_format, file_blob, file_sha256)
     VALUES ($1,'kbank','fake.xlsx','xlsx',$2,$3) RETURNING id`, [batchId, buf, sha]);
  return { sha, uploadId: id };
}

/** 미확인 승인이 하는 순서 그대로: 지문 잠금 → 증빙 미사용 확인 → 다른 줄(2번)로 승인 기록. */
async function approve({ batchId, uploadId, sha, seq }, beforeCommit) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await paymentProof.lockFileProof(client, sha);
    await paymentProof.assertProofUnused(client, { sha, uploadId, batchId, resultSeq: seq });
    await client.query(
      `INSERT INTO unconfirmed_transfer_reviews
         (batch_id, upload_id, result_seq, memo, sheet_id, tab_name, participant_row_index, decision, reviewed_by)
       VALUES ($1,$2,$3,'가짜통장표시',$4,$5,2,'APPROVED','pg-test')`, [batchId, uploadId, seq, SHEET, TAB]);
    if (beforeCommit) await beforeCommit();
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

const lockWaiters = async () => (await q(
  `SELECT COUNT(*)::int AS c FROM pg_locks
    WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`))[0].c;

(async () => {
  let batchId = null, participantId = null, pending = null;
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
    const paidAt = Math.floor(Date.now() / 1000) * 1000 - 2 * DAY;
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

    /* ── ② 승인과 회수 요청이 동시에 ── */
    await q('DELETE FROM payment_refund_requests WHERE participant_id = $1', [participantId]);
    const { sha, uploadId } = await uploadResult(batchId, [paidAt, paidAt + DAY + 6 * HOUR]);
    const lines = (await svc.lookupTransfers({ participantId })).transfers
      .filter(t => t.selectable && t.key.startsWith(`file:${sha}:`))
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    assert.strictEqual(lines.length, 2, '파일 줄 두 개가 후보여야 한다');
    const proof = { batchId, uploadId, sha, seq: Number(lines[1].key.split(':')[2]) };
    const make = () => svc.createRequest({ participantId, firstKey: lines[0].key, secondKey: lines[1].key, recipientConfirmed: true, by: 'pg-test' });
    const clear = async () => {
      await q('DELETE FROM payment_refund_requests WHERE participant_id = $1', [participantId]);
      await q('DELETE FROM unconfirmed_transfer_reviews WHERE batch_id = $1', [batchId]);
    };
    const counts = async () => (await q(
      `SELECT (SELECT COUNT(*)::int FROM payment_refund_requests WHERE participant_id = $1) AS requests,
              (SELECT COUNT(*)::int FROM unconfirmed_transfer_reviews WHERE batch_id = $2) AS reviews`, [participantId, batchId]))[0];

    // 승인이 지문 잠금을 먼저 쥔 채로: 만들기는 승인 기록이 아직 안 보이는 상태로 찾고, 잠금 앞에서 기다렸다가, 저장 직전에 다시 보고 거부해야 한다.
    let settled = null;
    await approve(proof, async () => {
      pending = make().then(value => (settled = { value }), error => (settled = { error }));
      for (let i = 0; i < 200 && !settled; i++) {
        if (await lockWaiters()) return;
        await sleep(50);
      }
      assert.fail(`만들기가 지문 잠금에서 기다리지 않았습니다: ${settled ? (settled.error ? settled.error.code : '저장됨') : '시간 초과'}`);
    });
    await pending;
    assert.ok(settled.error, '승인이 먼저면 회수 요청은 거부');
    assert.strictEqual(settled.error.code, 'transfer_in_use');
    assert.deepStrictEqual(await counts(), { requests: 0, reviews: 1 });
    console.log('✅ paymentRefundPg: 승인이 먼저 잠그면 회수 요청은 transfer_in_use');

    // 둘이 한꺼번에 출발: 누가 이기든 하나만 남는다.
    for (let round = 0; round < 5; round++) {
      await clear();
      const [made, approved] = await Promise.allSettled([make(), approve(proof)]);
      const won = [made, approved].filter(o => o.status === 'fulfilled').length;
      assert.strictEqual(won, 1, `둘 중 하나만 (${round + 1}회차: ${won})`);
      if (made.status === 'rejected') assert.strictEqual(made.reason.code, 'transfer_in_use');
      else assert.strictEqual(approved.reason.code, 'proof_already_used');
      const after = await counts();
      assert.strictEqual(after.requests + after.reviews, 1);
    }
    console.log('✅ paymentRefundPg: 승인과 회수 요청 동시 5회 → 늘 하나만');
  } finally {
    if (pending) await pending;
    // 이 시험이 넣은 행만 지운다.
    if (participantId) await q('DELETE FROM payment_refund_requests WHERE participant_id = $1', [participantId]);
    if (batchId) {
      await q('DELETE FROM unconfirmed_transfer_reviews WHERE batch_id = $1', [batchId]);
      await q('DELETE FROM payment_result_uploads WHERE batch_id = $1', [batchId]);
      await q('DELETE FROM payment_batch_items WHERE batch_id = $1', [batchId]);
      await q('DELETE FROM payment_batches WHERE id = $1', [batchId]);
    }
    await q('DELETE FROM campaign_participants WHERE sheet_id = $1', [SHEET]);
    await q('DELETE FROM tab_configs WHERE sheet_id = $1', [SHEET]);
    await pool.end();
  }
})().catch(e => { console.error(e); process.exit(1); });
