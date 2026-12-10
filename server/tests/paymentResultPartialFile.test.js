/**
 * paymentResultPartialFile.test.js — 결정 482 회귀가드: 「일부만 담긴」 이체결과 파일(스텁 · DB 없이)
 * 실행: node tests/paymentResultPartialFile.test.js
 *
 * 고정하는 것(되돌리면 보내지도 않은 사람이 「이체 실패」가 되고 실패 안내가 나간다):
 *  1. 판정 단일 출처 resultFileCoverage — 전체(파일 절반 초과 · 대상 절반 초과 2줄 이상) / 일부(1줄 이상) / 없음
 *  2. 일부 파일 반영 = 맞는 사람만 결과대로 · 파일에 없는 사람은 pending 그대로 · 실패 안내 0 · 대량이체를 「반영완료」로 닫지 않음
 *  3. 전체 파일 반영은 종전 그대로 — 파일에 없는 사람 = 이체 실패(계좌 오류로 은행이 뺀 사람)
 *  4. 찾기(findBatchForResultFile) — 일부 파일은 처리 전 사람과 1줄 이상 맞을 때만 고른다(다 끝난 옛 대량이체에 붙지 않음)
 *  5. 목록 — 일부 파일 대량이체는 「업로드 − 성공 = 실패」로 세지 않는다 · 화면 배선(남은 사람 풀기 · 문구)
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const XLSX = require('@e965/xlsx');
const RES = require('../src/services/paymentResult.service');
const APPLY = require('../src/services/paymentApply.service');
const { HANA_AOA, KBANK_AOA } = require('./fixtures/paymentResultFixtures');
const { parseResultAoa, matchKey } = require('../src/utils/paymentResultParse');

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); console.log('  ✓ ' + name); pass++; }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.stack || e)); fail++; }
}
const b64 = aoa => { const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'S'); return XLSX.write(wb, { type: 'base64', bookType: 'xlsx' }); };

const H = parseResultAoa(HANA_AOA, { expectBank: 'hana' });
assert(H.ok, H.error);
const keyN = new Map();
for (const r of H.rows) { const k = matchKey(r.accountDigits, r.amount); keyN.set(k, (keyN.get(k) || 0) + 1); }
const OK = H.rows.filter(r => r.success && keyN.get(matchKey(r.accountDigits, r.amount)) === 1);
assert(OK.length >= 3, '유일 키 성공 줄 3건 이상');
assert(H.rows.length >= 6, '파일 줄 6줄 이상(일부 파일 장면)');
const FILE = b64(HANA_AOA);

function itemRow(id, acct, amount, status = 'pending') {
  return { id, sheet_id: 'S1', tab_name: '탭A', row_index: Number(String(id).replace(/\D/g, '')) || 1,
    reviewer_name: '리뷰어' + id, phone8: '12345678', bank_name: '하나', bank_account: acct, account_holder: '홍',
    amount, transfer_memo: '망고', status, notified_at: null };
}
const outsider = (i) => itemRow('none' + i, '99990000' + String(100 + i), 777000 + i);

function makePool(items) {
  const calls = [];
  const state = items.map(x => ({ ...x }));
  const client = {
    query: async (sql, params) => {
      const s = String(sql); calls.push({ sql: s.replace(/\s+/g, ' ').trim(), params, tx: true });
      if (/SELECT \* FROM payment_batches WHERE id = \$1 FOR UPDATE/.test(s)) return { rows: [{ id: 'B1', seq: 7, bank: 'hana', status: 'downloaded' }], rowCount: 1 };
      if (/UPDATE payment_batch_items[\s\S]*status = 'paid'/.test(s)) {
        const it = state.find(x => x.id === params[0] && x.status === 'pending');
        if (!it) return { rows: [], rowCount: 0 };
        it.status = 'paid'; it.paid_at = params[1]; return { rows: [{ direct_kind: null }], rowCount: 1 };
      }
      if (/UPDATE payment_batch_items[\s\S]*status = 'failed'/.test(s)) {
        const it = state.find(x => x.id === params[0] && x.status === 'pending');
        if (!it) return { rows: [], rowCount: 0 };
        it.status = 'failed'; return { rows: [{ notified_at: null, direct_kind: null }], rowCount: 1 };
      }
      if (/COUNT\(\*\)::int AS n FROM payment_batch_items/.test(s)) return { rows: [{ n: state.filter(x => x.status === 'pending').length }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
    release: () => {},
  };
  return {
    calls, state, connect: async () => client,
    query: async (sql, params) => {
      const s = String(sql); calls.push({ sql: s.replace(/\s+/g, ' ').trim(), params, tx: false });
      if (/SELECT \* FROM payment_batches WHERE id = \$1$/.test(s.trim())) return { rows: [{ id: 'B1', seq: 7, bank: 'hana', status: 'downloaded', created_at: '2026-08-01T00:00:00Z' }], rowCount: 1 };
      if (/SELECT \* FROM payment_batch_items WHERE batch_id/.test(s)) return { rows: state, rowCount: state.length };
      if (/INSERT INTO payment_result_uploads/.test(s)) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  };
}

(async () => {
  // 실제 입금 기록·작업보드 쓰기·안내 발송은 이 가드의 대상이 아니다 — 무해화하고 호출만 센다
  const notices = [];
  const csb = require('../src/services/csBridge.service');
  csb.postAdminNotice = async (p) => { notices.push(p); return { threadId: 1, messageId: 2 }; };
  APPLY.markDepositCells = async (items) => ({ total: items.length, recorded: items.length, queued: 0, skipped: 0, failed: 0 });
  APPLY.verifyDepositCells = async (items) => ({ total: items.length, verified: items.length, missing: 0 });
  const proof = require('../src/services/paymentProof.service');
  proof.assertBatchNotHistoryOnly = async () => {};
  proof.lockFileProof = async () => {};
  proof.assertProofRowsUnused = async () => {};
  const pay = require('../src/services/payment.service');
  if (pay.recordDeposits) pay.recordDeposits = async () => {};

  await t('1 판정 단일 출처 — 전체 · 일부 · 없음', () => {
    const c = RES.resultFileCoverage;
    assert.strictEqual(c({ matched: 0, fileRows: 29, batchTotal: 23 }), 'none');
    assert.strictEqual(c({ matched: 3, fileRows: 29, batchTotal: 23 }), 'partial', '2026-12-09 망고 파일: 29줄 중 3줄 · 대상 23명');
    assert.strictEqual(c({ matched: 1, fileRows: 29, batchTotal: 1 }), 'partial', '대상 기준은 2줄 이상일 때만(결정 317)');
    assert.strictEqual(c({ matched: 4, fileRows: 10, batchTotal: 4 }), 'full', '결정 317 — 대상 4/4');
    assert.strictEqual(c({ matched: 6, fileRows: 10, batchTotal: 100 }), 'full', '결정 309 — 파일 6/10');
    assert.strictEqual(c({ matched: 5, fileRows: 10, batchTotal: 11 }), 'partial', '정확히 절반은 넘지 않음');
  });

  await t('2 ★ 일부 파일 — 맞는 2명만 입금완료 · 파일에 없는 6명은 pending 그대로 · 실패 안내 0 · 반영완료로 닫지 않음', async () => {
    const items = [itemRow('a1', OK[0].accountDigits, OK[0].amount), itemRow('a2', OK[1].accountDigits, OK[1].amount),
      ...Array.from({ length: 6 }, (_, i) => outsider(i))];
    const pool = makePool(items); RES.__setPoolForTest(pool); notices.length = 0;
    const r = await RES.applyResultFile({ batchId: 'B1', fileName: 'r.xlsx', base64: FILE, by: '관리자' });
    assert.strictEqual(r.partial, true);
    assert.strictEqual(r.applied, 2);
    assert.strictEqual(r.failed, 0, '파일에 없는 사람을 실패로 세지 않는다');
    assert.strictEqual(r.notInFile, 0);
    assert.strictEqual(r.leftPending, 6);
    assert.strictEqual(r.summary.leftPending, 6);
    assert.strictEqual(r.summary.partial, true);
    assert.deepStrictEqual(pool.state.filter(x => x.id.startsWith('none')).map(x => x.status), Array(6).fill('pending'));
    assert.strictEqual(notices.length, 0, '실패 안내 0');
    assert.ok(!pool.calls.some(c => /UPDATE payment_batches SET status = 'applied'/.test(c.sql)), '남은 사람이 있으면 반영완료로 닫지 않는다');
    const up = pool.calls.find(c => /INSERT INTO payment_result_uploads[\s\S]*applied_count/.test(c.sql));
    assert.ok(up && JSON.parse(up.params[9]).apply.partial === true, '반영 기록에 일부 파일 표시');
  });

  await t('3 전체 파일은 종전 그대로 — 파일에 없는 사람 = 이체 실패 + 안내 · 반영완료', async () => {
    const items = [itemRow('a1', OK[0].accountDigits, OK[0].amount), itemRow('a2', OK[1].accountDigits, OK[1].amount),
      itemRow('a3', OK[2].accountDigits, OK[2].amount), outsider(0)];
    const pool = makePool(items); RES.__setPoolForTest(pool); notices.length = 0;
    const r = await RES.applyResultFile({ batchId: 'B1', fileName: 'r.xlsx', base64: FILE, by: '관리자' });
    assert.strictEqual(r.partial, false);
    assert.strictEqual(r.notInFile, 1); assert.strictEqual(r.leftPending, 0);
    assert.strictEqual(pool.state.find(x => x.id === 'none0').status, 'failed');
    assert.strictEqual(notices.length, 1);
    assert.ok(pool.calls.some(c => /UPDATE payment_batches SET status = 'applied'/.test(c.sql)));
  });

  await t('3b 일부 파일인데 남은 사람이 0 이면(다 처리) 반영완료로 닫는다', async () => {
    // 대상 = 맞는 1명 + 이미 완료된 사람 3명(파일에 없음) → 맞는 줄 1 · 대상 4 · 파일 N → 일부. pending 은 맞는 1명뿐
    const items = [itemRow('a1', OK[0].accountDigits, OK[0].amount),
      ...Array.from({ length: 3 }, (_, i) => ({ ...outsider(i), status: 'paid' }))];
    const pool = makePool(items); RES.__setPoolForTest(pool);
    const r = await RES.applyResultFile({ batchId: 'B1', fileName: 'r.xlsx', base64: FILE, by: '관리자' });
    assert.strictEqual(r.partial, true); assert.strictEqual(r.applied, 1); assert.strictEqual(r.leftPending, 0);
    assert.ok(pool.calls.some(c => /UPDATE payment_batches SET status = 'applied'/.test(c.sql)));
  });

  // ── 4 찾기 ──
  const K = parseResultAoa(KBANK_AOA, {}); assert(K.ok);
  const kFile = b64(KBANK_AOA);
  const itemsOf = (rows, status = 'pending') => rows.map(r => ({ bank_account: r.accountDigits, amount: r.amount, item_status: status }));
  const stub = batches => ({ query: async (sql, params) => {
    const out = [];
    for (const b of batches) { if (b.bank !== params[0]) continue; for (const it of b.items) out.push({ id: b.id, seq: b.seq, status: 'downloaded', ...it }); }
    return { rows: out };
  } });
  const others = n => Array.from({ length: n }, (_, i) => ({ bank_account: '9999000011' + i, amount: 1234, item_status: 'pending' }));

  await t('4 ★ 일부 파일 찾기 — 파일 몇 줄만 맞아도 처리 전 사람이 있는 그 대량이체를 고른다(partial 표시)', async () => {
    RES.__setPoolForTest(stub([{ id: 'A', seq: 122, bank: 'kbank', items: [...itemsOf(K.rows.slice(0, 2)), ...others(20)] }]));
    const f = await RES.findBatchForResultFile({ fileName: 'r.xlsx', base64: kFile });
    assert.deepStrictEqual([f.batchId, f.partial, f.matchedRows], ['A', true, 2]);
  });
  await t('4b 전체 파일 찾기는 partial=false', async () => {
    RES.__setPoolForTest(stub([{ id: 'A', seq: 87, bank: 'kbank', items: itemsOf(K.rows) }]));
    const f = await RES.findBatchForResultFile({ fileName: 'r.xlsx', base64: kFile });
    assert.strictEqual(f.partial, false);
  });
  await t('4c ★ 다 끝난 옛 대량이체에 우연히 맞은 일부 파일은 고르지 않는다(가짜 미확인 방지) · 맞는 줄 0 도 거부', async () => {
    RES.__setPoolForTest(stub([{ id: 'A', seq: 90, bank: 'kbank', items: [...itemsOf(K.rows.slice(0, 1), 'paid'), ...others(5).map(x => ({ ...x, item_status: 'paid' }))] }]));
    await assert.rejects(RES.findBatchForResultFile({ fileName: 'r.xlsx', base64: kFile }), e => e.code === 'no_batch' && /이미 처리/.test(e.message));
    RES.__setPoolForTest(stub([]));
    await assert.rejects(RES.findBatchForResultFile({ fileName: 'r.xlsx', base64: kFile }), e => e.code === 'no_batch' && /작업보드에서 입금일/.test(e.message));
  });
  await t('4d 일부 파일도 두 대량이체가 비슷하면 거부(ambiguous)', async () => {
    RES.__setPoolForTest(stub([
      { id: 'A', seq: 121, bank: 'kbank', items: [...itemsOf(K.rows.slice(0, 2)), ...others(20)] },
      { id: 'B', seq: 122, bank: 'kbank', items: [...itemsOf(K.rows.slice(0, 2)), ...others(10)] },
    ]));
    await assert.rejects(RES.findBatchForResultFile({ fileName: 'r.xlsx', base64: kFile }), e => e.code === 'ambiguous');
  });
  RES.__setPoolForTest(null);

  await t('5 목록·화면 배선 — 일부 파일은 실패로 세지 않음 · 남은 사람 풀기 · 문구', () => {
    const ps = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'payment.service.js'), 'utf8');
    assert.match(ps, /const resultFailedCount = b\.result_upload_id && resultSource === 'file' && !resultPartial/);
    assert.match(ps, /resultPartial,/);
    const wd = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'workdesk.html'), 'utf8');
    assert.match(wd, /onclick="_pmConfirmFailures\(\$\{i\}\)"[^>]*>남은 \$\{b\.pendingCount\}명 풀기<\/button>/);
    // 실제 _pmBatchActions 를 돌려 본다 — 결과 대기 · 적용완료 처리 뒤(일부 파일) 모두 버튼 · 옛 applied(일부 파일 아님)·통장 확정은 없음
    const vm = require('vm');
    const fnSrc = wd.match(/function _pmBatchActions\(b,i\)\{[\s\S]*?\n\}\n/)[0];
    const ctx = { STATE: { pmBank: { banks: [{ bank: 'kbank', confirmBy: 'file' }], batches: [] } }, _PM_RESULT_UPLOAD_ON: false,
      _pmReconciledBanks: () => ['kbank'], _pmFileOnlyBank: () => true, _pmBankOf: () => null };
    vm.createContext(ctx); vm.runInContext(fnSrc, ctx);
    const base = { id: 'x', seq: 122, bank: 'kbank', resultUploadId: 'u', resultSource: 'file', paidCount: 3, pendingCount: 20, failedCount: 0 };
    const has = b => /남은 20명 풀기/.test(ctx._pmBatchActions(b, 0));
    assert.ok(has({ ...base, status: 'downloaded', resultPartial: true }), '결과 대기');
    assert.ok(has({ ...base, status: 'applied', resultPartial: true }), '적용완료 처리 뒤에도(Codex P2)');
    assert.ok(!has({ ...base, status: 'applied', resultPartial: false }), '옛 applied 대량이체 화면 그대로');
    assert.ok(!has({ ...base, status: 'downloaded', resultSource: 'bank' }), '통장 확정 대량이체는 아님');
    assert.ok(!has({ ...base, status: 'cancelled', resultPartial: true }), '취소됨은 아님');
    assert.match(wd, /파일에 없음 → 그대로/);
    assert.match(wd, /const PMO = s\.partial \? \{ \.\.\.PM_OUTCOME, not_in_file:'파일에 없음\(그대로\)' \} : PM_OUTCOME;/);
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
