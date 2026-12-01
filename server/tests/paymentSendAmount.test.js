'use strict';
/**
 * 회귀가드 — 케이뱅크 보낼 돈 (결정 446 · migration 233)
 *
 * 실행: node tests/paymentSendAmount.test.js   (진짜 DB 불필요 — PGlite 로 실제 SQL 을 돌린다 · 외부 호출 0)
 *
 * 고정하는 것(완화 금지):
 *   §1 정의 단일 출처 — 보낼 돈 = 대량이체 금액 − 지난번 보내지 못해 케이뱅크에 남아 있는 돈 + 직접 더한 금액 (순수 함수 + 진짜 SQL)
 *   §2 지난번 보내지 못한 돈 — 케이뱅크 대량이체에서 **더 이른** 실패 · 같은 줄 · 항목당 한 번 · 하나은행은 0 · 자기 자신의 실패·나중 실패는 아님
 *   §3 직접 더한 금액 저장 — 케이뱅크만 · 취소 거부 · 과거 이체 기록 거부 · 0~10억 정수만 · 사람/시각 기록 · 새 계산 반환
 *   §4 인트라넷 피드 — 6개 키 추가 · 기존 키·지문 정의 불변(직접 더한 금액이 지문을 바꾸지 않는다) · 계산 실패 시 키만 빠진다
 *   §5 확인창 추정(화면) = 서버 계산 — 만들기 전 숫자와 만든 뒤 숫자가 같다(vm 으로 실제 함수 실행)
 *   §6 배선 — 라우트 권한 · 기동 필수 스키마 · 마이그레이션 멱등 · 사용자 문구 · 금지 UI(↗·이니셜 아바타)
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { PGlite } = require('@electric-sql/pglite');

const ROOT = path.join(__dirname, '..');
const R = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const WD = fs.readFileSync(path.join(ROOT, '..', 'frontend', 'workdesk.html'), 'utf8');

let pass = 0, fail = 0;
async function ta(name, fn) {
  try { await fn(); console.log('  ✓ ' + name); pass++; }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.stack || e)); fail++; }
}

function adapter(db) {
  let tail = Promise.resolve();
  const acquire = async () => { let unlock; const next = new Promise(r => { unlock = r; }); const prev = tail; tail = next; await prev; return unlock; };
  const run = async (sql, params = []) => {
    const out = await db.query(sql, params);
    return { ...out, rowCount: out.affectedRows ?? out.rows.length };
  };
  return {
    query: async (sql, params) => { const unlock = await acquire(); try { return await run(sql, params); } finally { unlock(); } },
    connect: async () => { const unlock = await acquire(); let released = false; return { query: run, release() { if (!released) { released = true; unlock(); } } }; },
    on() {}, end: async () => {},
  };
}

(async () => {
  console.log('\n▶ paymentSendAmount 회귀가드 (결정 446)\n');

  // ── 진짜 SQL 을 PGlite 로: 086(대량이체 표) + 150(조정 승인) + 233(이 기능의 칸)
  const db = new PGlite();
  await db.exec('CREATE TABLE recruit_campaigns (id TEXT PRIMARY KEY)');
  for (const f of ['086_payment_batches.sql', '100_payment_result_apply.sql', '150_payment_amount_mismatch_reconciliations.sql']) {
    await db.exec(R('migrations/' + f).replace(/CREATE EXTENSION[^;]*;/gi, ''));
  }
  // 117 이 더한 칸 하나(과거 이체 기록 표식) — 117 전체는 이 시험과 무관한 원장 표를 끌어온다
  const hk = R('migrations/117_manual_811_transfer_ledger.sql').match(/ALTER TABLE payment_batches[^;]*historical_key[^;]*;/);
  assert(hk, '117 의 historical_key 문장을 못 찾았다');
  await db.exec(hk[0]);
  const mig233 = R('migrations/233_payment_batch_manual_extra.sql');
  await db.exec(mig233);
  const pg = adapter(db);

  // 서비스는 `../db/pool` 을 직접 쓴다 — 그 자리에 PGlite 어댑터를 끼운다(진짜 pool 은 만들어지지도 않는다)
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pg };
  const send = require('../src/services/paymentSendAmount.service');
  const pay = require('../src/services/payment.service');
  const feed = require('../src/services/paybackLedgerFeed.service');

  let n = 0;
  async function mkBatch(bank, createdAt, extra = {}) {
    const { rows: [b] } = await db.query(
      `INSERT INTO payment_batches (bank, status, created_by, created_at${extra.key ? ', historical_key' : ''})
       VALUES ($1, $2, 't', $3${extra.key ? ', $4' : ''}) RETURNING id, seq`,
      extra.key ? [bank, extra.status || 'downloaded', createdAt, extra.key] : [bank, extra.status || 'downloaded', createdAt]);
    return b;
  }
  // items: [{row, product, fee, status}] — 같은 시트·탭의 줄 번호가 같으면 같은 리뷰어 줄
  async function addItems(batch, items) {
    let total = 0;
    for (const it of items) {
      const amount = it.product + it.fee;
      total += amount;
      await db.query(
        `INSERT INTO payment_batch_items (batch_id, sheet_id, tab_name, row_index, product_price, review_fee, amount, status)
         VALUES ($1, 'S1', 'T1', $2, $3, $4, $5, $6)`,
        [batch.id, it.row, it.product, it.fee, amount, it.status || 'pending']);
    }
    await db.query(`UPDATE payment_batches SET item_count = $2, total_amount = $3 WHERE id = $1`, [batch.id, items.length, total]);
    return total;
  }
  const DAY = d => `2026-12-0${d}T10:00:00Z`;
  const sendOf = async id => (await send.loadSendBreakdowns(pg, [id])).get(String(id)).send;

  /* ═══ §1 정의 ═══ */
  await ta('§1 순수 함수 — 보낼 돈 = 금액 − 남아 있는 돈 + 직접 더한 금액 (문자열 bigint 도 정수로)', async () => {
    const s = send.composeSend({ total_amount: '16200000', product_total: '16000000', fee_total: '200000', resend_amount: '300000', manual_extra_amount: 1100000, manual_extra_by: '김담당' });
    assert.deepStrictEqual([s.totalAmount, s.productTotal, s.feeTotal, s.resendAmount, s.extraAmount, s.sendAmount],
      [16200000, 16000000, 200000, 300000, 1100000, 17000000]);
    assert.strictEqual(s.extraBy, '김담당');
    const f = send.feedSendFields(s);
    assert.deepStrictEqual(Object.keys(f), ['total_amount', 'product_total', 'fee_total', 'resend_amount', 'extra_amount', 'send_amount']);
    for (const v of Object.values(f)) assert(Number.isInteger(v));
    // 칸이 비어 있어도(null) 0 으로 읽는다 — NaN 이 화면·피드에 새지 않는다
    assert.strictEqual(send.composeSend({}).sendAmount, 0);
  });

  await ta('§1 사용자 예시 — 제품비 1,600만 + 리뷰비 20만 = 케이뱅크로 정확히 1,620만', async () => {
    const b = await mkBatch('kbank', DAY(1));
    await addItems(b, [{ row: 1, product: 8000000, fee: 100000 }, { row: 2, product: 8000000, fee: 100000 }]);
    const s = await sendOf(b.id);
    assert.deepStrictEqual([s.totalAmount, s.productTotal, s.feeTotal, s.resendAmount, s.extraAmount, s.sendAmount],
      [16200000, 16000000, 200000, 0, 0, 16200000]);
  });

  await ta('§1 금액은 박제값 그대로 — 금액 조정 승인이 있어도 보낼 돈은 파일에 담긴 값(조정 승인 쿼리를 읽지 않는다)', async () => {
    const src = R('src/services/paymentSendAmount.service.js');
    assert(!/payment_amount_mismatch_reconciliations/.test(src.replace(/\/\*[\s\S]*?\*\//g, '')), '보낼 돈이 조정 승인 기록을 읽는다');
    assert(/b\.total_amount/.test(src) && /i\.amount/.test(src));
  });

  /* ═══ §2 지난번 보내지 못해 케이뱅크에 남아 있는 돈 ═══ */
  await ta('§2 더 이른 케이뱅크 대량이체에서 실패한 줄을 다시 담으면 그 금액만큼 빠진다 · 한 줄이 두 번 실패해도 한 번만', async () => {
    const k0 = await mkBatch('kbank', DAY(2));
    await addItems(k0, [{ row: 11, product: 10000, fee: 1000, status: 'failed' }]);          // 첫 실패
    const k1 = await mkBatch('kbank', DAY(3));
    await addItems(k1, [{ row: 11, product: 10000, fee: 1000, status: 'failed' },             // 다시 담았지만 또 실패
                         { row: 12, product: 20000, fee: 1000, status: 'paid' }]);
    const k2 = await mkBatch('kbank', DAY(4));
    const total = await addItems(k2, [{ row: 11, product: 10000, fee: 1000 }, { row: 13, product: 30000, fee: 1000 }]);
    const s = await sendOf(k2.id);
    assert.strictEqual(s.totalAmount, total);
    assert.strictEqual(s.resendAmount, 11000, '11번 줄은 두 번 실패했어도 한 번만 센다');
    assert.strictEqual(s.sendAmount, total - 11000);
    // k1: 11번 줄의 더 이른 실패(k0)가 있다 — 자기 자신의 실패(k1)는 세지 않는다
    assert.strictEqual((await sendOf(k1.id)).resendAmount, 11000);
    // k0: 더 이른 대량이체가 없다 — 나중 실패(k1)는 아무것도 바꾸지 않는다
    assert.strictEqual((await sendOf(k0.id)).resendAmount, 0);
  });

  await ta('§2 하나은행 실패는 케이뱅크 보낼 돈이 아니다 · 하나은행 대량이체에는 이 규칙을 쓰지 않는다', async () => {
    const h0 = await mkBatch('hana', DAY(5));
    await db.query(`UPDATE payment_batch_items SET status='failed' WHERE batch_id=$1`, [h0.id]);
    await addItems(h0, [{ row: 21, product: 5000, fee: 500, status: 'failed' }]);
    const k = await mkBatch('kbank', DAY(6));
    await addItems(k, [{ row: 21, product: 5000, fee: 500 }]);
    assert.strictEqual((await sendOf(k.id)).resendAmount, 0, '하나은행에서 실패한 줄을 케이뱅크 보낼 돈에서 뺐다');
    // 하나은행 대량이체 자신: 같은 줄이 더 이른 케이뱅크 실패였어도 0
    const k0 = await mkBatch('kbank', DAY(2));
    await addItems(k0, [{ row: 22, product: 5000, fee: 500, status: 'failed' }]);
    const h = await mkBatch('hana', DAY(7));
    await addItems(h, [{ row: 22, product: 5000, fee: 500 }]);
    assert.strictEqual((await sendOf(h.id)).resendAmount, 0, '하나은행 대량이체에 케이뱅크 규칙이 적용됐다');
  });

  await ta('§2 같은 줄이어도 시트·탭이 다르면 다른 줄이다', async () => {
    const k0 = await mkBatch('kbank', DAY(2));
    await addItems(k0, [{ row: 31, product: 7000, fee: 700, status: 'failed' }]);
    const k1 = await mkBatch('kbank', DAY(8));
    const { rows: [i] } = await db.query(
      `INSERT INTO payment_batch_items (batch_id, sheet_id, tab_name, row_index, product_price, review_fee, amount) VALUES ($1,'S2','T1',31,7000,700,7700) RETURNING id`, [k1.id]);
    await db.query(`UPDATE payment_batches SET item_count=1, total_amount=7700 WHERE id=$1`, [k1.id]);
    assert(i.id);
    assert.strictEqual((await sendOf(k1.id)).resendAmount, 0);
  });

  await ta('§2 확인창이 쓰는 줄별 표식(_loadKbankFailedKeys)과 서버 resend 가 같은 줄을 가리킨다 — 만들기 전 숫자 = 만든 뒤 숫자', async () => {
    const k0 = await mkBatch('kbank', DAY(2));
    await addItems(k0, [{ row: 41, product: 10000, fee: 1000, status: 'failed' }, { row: 42, product: 10000, fee: 1000, status: 'paid' }]);
    const h0 = await mkBatch('hana', DAY(2));
    await addItems(h0, [{ row: 43, product: 10000, fee: 1000, status: 'failed' }]);
    const targets = [41, 42, 43, 44].map(row => ({ sheetId: 'S1', tabName: 'T1', rowIndex: row }));   // 42 는 이미 이체 완료(paid) — 다시 담을 수 없는 줄
    const keys = await pay.__loadKbankFailedKeysForTest(targets);
    assert(keys instanceof Set);
    assert.deepStrictEqual(targets.map(t => keys.has(t.sheetId + '||' + t.tabName + '||' + t.rowIndex)), [true, false, false, false]);
    // 같은 줄을 실제로 다시 담은 대량이체의 서버 resend = 표식이 true 인 줄의 금액 합
    const kn = await mkBatch('kbank', DAY(9));
    const again = targets.filter(t => t.rowIndex !== 42);
    await addItems(kn, again.map(t => ({ row: t.rowIndex, product: 10000, fee: 1000 })));
    const expected = again.filter(t => keys.has(t.sheetId + '||' + t.tabName + '||' + t.rowIndex)).length * 11000;
    assert.strictEqual(expected, 11000);
    assert.strictEqual((await sendOf(kn.id)).resendAmount, expected);
  });

  /* ═══ §3 직접 더한 금액 저장 ═══ */
  await ta('§3 입력 검사 — 0~10억 정수만(음수·소수·쉼표·공백·문자·null·true·배열 거부)', async () => {
    for (const bad of [-1, 1.5, '1,000', ' 5', '5 ', '', '1e3', 'abc', null, undefined, true, [], {}, NaN, Infinity, 1000000001, '1000000001', '12345678901'])
      assert.strictEqual(send.parseExtraAmount(bad).ok, false, '받으면 안 되는 값: ' + JSON.stringify(bad));
    for (const [good, want] of [[0, 0], ['0', 0], [11000000, 11000000], ['11000000', 11000000], [1000000000, 1000000000]]) {
      const p = send.parseExtraAmount(good);
      assert(p.ok && p.amount === want, '받아야 하는 값: ' + good);
    }
  });

  await ta('§3 저장 — 케이뱅크 · 적은 사람/시각이 남고 새 계산이 돌아온다 · 0 으로 고쳐도 기록이 남는다', async () => {
    const k = await mkBatch('kbank', DAY(10));
    await addItems(k, [{ row: 51, product: 100000, fee: 10000 }]);
    const out = await pay.setExtraAmount(k.id, 11000000, '김담당');
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.send.extraAmount, 11000000);
    assert.strictEqual(out.send.sendAmount, 110000 + 11000000);
    assert.strictEqual(out.batch.send.sendAmount, out.send.sendAmount);
    const { rows: [row] } = await db.query(`SELECT manual_extra_amount, manual_extra_by, manual_extra_at FROM payment_batches WHERE id=$1`, [k.id]);
    assert.strictEqual(row.manual_extra_amount, 11000000);
    assert.strictEqual(row.manual_extra_by, '김담당');
    assert(row.manual_extra_at);
    const again = await pay.setExtraAmount(k.id, '0', '박담당');
    assert.strictEqual(again.ok, true);
    const { rows: [row2] } = await db.query(`SELECT manual_extra_amount, manual_extra_by FROM payment_batches WHERE id=$1`, [k.id]);
    assert.deepStrictEqual([row2.manual_extra_amount, row2.manual_extra_by], [0, '박담당']);
    assert.strictEqual((await sendOf(k.id)).sendAmount, 110000);
    // 목록에도 같은 숫자(listBatches 의 send)
    const hit = (await send.loadSendBreakdowns(pg)).get(String(k.id));
    assert.strictEqual(hit.send.sendAmount, 110000);
  });

  await ta('§3 거부 — 하나은행 · 취소 · 과거 이체 기록 · 없는 대량이체 · 잘못된 금액 (칸은 그대로)', async () => {
    const h = await mkBatch('hana', DAY(10));
    const c = await mkBatch('kbank', DAY(10), { status: 'cancelled' });
    const hist = await mkBatch('kbank', DAY(10), { key: 'historical-fee:test-446' });
    const ok = await mkBatch('kbank', DAY(10));
    const cases = [
      [h.id, 1000, 'not_kbank', 400], [c.id, 1000, 'cancelled', 400], [hist.id, 1000, 'history_only', 409],
      ['00000000-0000-4000-8000-000000000000', 1000, 'not_found', 404], ['not-a-uuid', 1000, 'not_found', 404],
      [ok.id, -5, 'bad_amount', 400], [ok.id, 1.5, 'bad_amount', 400], [ok.id, 2000000000, 'bad_amount', 400],
    ];
    for (const [id, amount, code, status] of cases) {
      const out = await pay.setExtraAmount(id, amount, 'x');
      assert.strictEqual(out.ok, false, code);
      assert.strictEqual(out.code, code);
      assert.strictEqual(out.status, status, code);
      assert(/[가-힣]/.test(out.error), '사람이 읽는 한국어 안내가 있어야 한다');
    }
    const { rows } = await db.query(`SELECT COUNT(*)::int AS n FROM payment_batches WHERE id = ANY($1::uuid[]) AND (manual_extra_amount <> 0 OR manual_extra_by IS NOT NULL)`, [[h.id, c.id, hist.id, ok.id]]);
    assert.strictEqual(rows[0].n, 0, '거부했는데 칸이 바뀌었다');
  });

  /* ═══ §4 인트라넷 피드 ═══ */
  await ta('§4 피드 — 회차마다 6개 키(정수) · 보낼 돈이 목록과 같다 · 기존 키 그대로', async () => {
    const k = await mkBatch('kbank', DAY(11));
    await addItems(k, [{ row: 61, product: 16000000, fee: 200000, status: 'paid' }]);
    await pay.setExtraAmount(k.id, 1100000, '김담당');
    const rows = await feed.batchSummaries(pg);
    const r = rows.find(x => x.id === k.id);
    for (const key of ['id', 'seq', 'bank', 'status', 'created_at', 'applied_at', 'paid_count', 'product_sum', 'fee_sum', 'amount_sum', 'pending_count', 'pending_amount', 'first_paid_at', 'last_paid_at', 'fingerprint'])
      assert(key in r, '기존 키가 사라졌다: ' + key);
    assert.deepStrictEqual([r.total_amount, r.product_total, r.fee_total, r.resend_amount, r.extra_amount, r.send_amount],
      [16200000, 16000000, 200000, 0, 1100000, 17300000]);
    for (const key of ['total_amount', 'product_total', 'fee_total', 'resend_amount', 'extra_amount', 'send_amount']) assert(Number.isInteger(r[key]), key);
    // 취소된 대량이체도 숫자는 싣는다(받는 쪽이 status 로 거른다)
    assert(rows.some(x => x.status === 'cancelled' && x.send_amount !== undefined));
  });

  await ta('§4 지문은 직접 더한 금액으로 바뀌지 않는다(지문 정의 불변) · 지급 건이 바뀌면 바뀐다', async () => {
    const k = await mkBatch('kbank', DAY(11));
    await addItems(k, [{ row: 71, product: 1000, fee: 100, status: 'paid' }]);
    const fp = async () => (await feed.batchSummaries(pg)).find(x => x.id === k.id).fingerprint;
    const before = await fp();
    await pay.setExtraAmount(k.id, 555000, 'x');
    assert.strictEqual(await fp(), before, '직접 더한 금액이 지문에 섞였다');
    await db.query(`UPDATE payment_batch_items SET amount = amount + 1 WHERE batch_id=$1`, [k.id]);
    assert.notStrictEqual(await fp(), before);
    assert(/md5\(COALESCE\(string_agg\(\s*i\.id::text \|\| ':' \|\| i\.product_price \|\| ':' \|\| i\.review_fee \|\| ':' \|\| i\.amount \|\| ':' \|\| COALESCE\(i\.paid_at::text, ''\)/.test(R('src/services/paybackLedgerFeed.service.js')), '지문 정의가 바뀌었다');
  });

  await ta('§4 보낼 돈 계산이 실패해도 기존 지급 기록은 그대로 나간다 — 키만 빠진다(0 으로 꾸미지 않는다)', async () => {
    const real = pg.query;
    const flaky = { query: async (sql, p) => { if (/failed_first/.test(sql)) throw new Error('boom'); return real(sql, p); } };
    const rows = await feed.batchSummaries(flaky);
    assert(rows.length > 0);
    for (const r of rows) {
      assert('fingerprint' in r && 'amount_sum' in r);
      for (const key of ['total_amount', 'product_total', 'fee_total', 'resend_amount', 'extra_amount', 'send_amount']) assert(!(key in r), key + ' 를 0 으로 꾸며 실었다');
    }
  });

  /* ═══ §5 확인창 추정(화면) = 서버 ═══ */
  function loadEstimate() {
    const src = fn => {
      const m = WD.match(new RegExp('^function ' + fn + '\\([\\s\\S]*?\\n}', 'm'));
      assert(m, fn + ' 없음');
      return m[0];
    };
    const sandbox = {};
    vm.createContext(sandbox);
    vm.runInContext('const _pmNum = n => (Number(n)||0).toLocaleString();\n' + src('_pmSendEstimate') + '\n' + src('_pmSendConfirmLines'), sandbox);
    return sandbox;
  }
  await ta('§5 확인창 숫자(_pmSendEstimate)가 만든 뒤 서버 숫자와 같다 — 제품비·리뷰비·남은 돈·보낼 돈', async () => {
    const sb = loadEstimate();
    const k0 = await mkBatch('kbank', DAY(2));
    await addItems(k0, [{ row: 81, product: 12000, fee: 1500, status: 'failed' }]);
    const picked = [
      { bank: 'kbank', sheetId: 'S1', tabName: 'T1', rowIndex: 81, amount: 13500, reviewFee: 1500, resendFromKbank: true },
      { bank: 'kbank', sheetId: 'S1', tabName: 'T1', rowIndex: 82, amount: 21000, reviewFee: 1000, resendFromKbank: false },
      { bank: 'kbank', sheetId: 'S1', tabName: 'T1', rowIndex: 83, amount: 2000, reviewFee: 2000, resendFromKbank: false },   // 리뷰비만(제품비 0)
    ];
    const est = sb._pmSendEstimate(picked);
    const kn = await mkBatch('kbank', DAY(12));
    await addItems(kn, picked.map(p => ({ row: p.rowIndex, product: p.amount - p.reviewFee, fee: p.reviewFee })));
    const srv = await sendOf(kn.id);
    assert.deepStrictEqual(
      [est.totalAmount, est.productTotal, est.feeTotal, est.resendAmount, est.extraAmount, est.sendAmount],
      [srv.totalAmount, srv.productTotal, srv.feeTotal, srv.resendAmount, srv.extraAmount, srv.sendAmount]);
    assert.strictEqual(est.unknownResend, false);
  });

  await ta('§5 확인창 문구 — 케이뱅크만 · 숫자와 내역 · 모르면 모른다고 말한다(0 으로 꾸미지 않는다) · 하나은행은 말하지 않는다', async () => {
    const sb = loadEstimate();
    const kb = [{ bank: 'kbank', amount: 16200000, reviewFee: 200000, resendFromKbank: false }];
    const text = sb._pmSendConfirmLines(kb);
    assert(/케이뱅크로 보낼 돈: 16,200,000원/.test(text));
    assert(/제품비 16,000,000원 \+ 리뷰비 200,000원/.test(text));
    assert(/직접 더한다면/.test(text) && /직접 더한 금액/.test(text));
    assert(!/지난번 보내지 못해/.test(text), '남은 돈이 없는데 그 줄을 말했다');
    const again = sb._pmSendConfirmLines([{ bank: 'kbank', amount: 10000, reviewFee: 1000, resendFromKbank: true }, ...kb]);
    assert(/− 지난번 보내지 못해 케이뱅크에 남아 있는 돈 10,000원\(1건\)/.test(again));
    assert(/케이뱅크로 보낼 돈: 16,200,000원/.test(again), '합계 16,210,000원에서 남은 돈 10,000원을 뺀 16,200,000원이어야 한다');
    const unknown = sb._pmSendConfirmLines([{ bank: 'kbank', amount: 5000, reviewFee: 500 }]);
    assert(/확인하지 못했습니다/.test(unknown), '옛 서버(표식 없음)인데 아는 척했다');
    assert.strictEqual(sb._pmSendConfirmLines([{ bank: 'hana', amount: 5000, reviewFee: 500 }]), '', '하나은행은 케이뱅크 보낼 돈이 아니다');
    assert.strictEqual(sb._pmSendConfirmLines([]), '');
  });

  await ta('§5 확인창 첫 줄 — 「케이뱅크로 / 하나은행으로」(받침 규칙 · 종전 「케이뱅크으로」 오타)', async () => {
    const m = WD.match(/^function _pmRo\([\s\S]*?\n}/m); assert(m, '_pmRo 없음');
    const sb = {}; vm.createContext(sb); vm.runInContext(m[0], sb);
    assert.strictEqual('케이뱅크' + sb._pmRo('케이뱅크'), '케이뱅크로');
    assert.strictEqual('하나은행' + sb._pmRo('하나은행'), '하나은행으로');
    assert.strictEqual(sb._pmRo('서울'), '로'); assert.strictEqual(sb._pmRo(''), '으로'); assert.strictEqual(sb._pmRo('abc'), '으로');
    const fn = WD.match(/function _pmDownloadConfirmText[\s\S]*?\n}/)[0];
    assert(/\$\{label\}\$\{_pmRo\(label\)\}/.test(fn) && !/\$\{label\}으로/.test(fn));
  });

  /* ═══ §6 배선 ═══ */
  await ta('§6 라우트 — PATCH extra-amount 는 입금관리와 같은 권한(authMiddleware + adminOrMasterMiddleware)', async () => {
    const routes = R('src/routes/trackB.routes.js');
    const m = routes.match(/router\.patch\('\/payment\/batch\/:id\/extra-amount',([^\n]*)/);
    assert(m, 'PATCH 라우트가 없다');
    assert(/authMiddleware,\s*adminOrMasterMiddleware/.test(m[1]), '권한이 입금관리와 다르다');
    assert(/paymentSvc\.setExtraAmount\(/.test(routes));
  });

  await ta('§6 기동 필수 스키마 · 마이그레이션 멱등(두 번 돌려도 같다) · 가산 전용', async () => {
    const idx = R('index.js');
    for (const c of ['manual_extra_amount', 'manual_extra_by', 'manual_extra_at']) assert(idx.includes(`'${c}'`), c + ' 가 REQUIRED_SCHEMA 에 없다');
    await db.exec(mig233); await db.exec(mig233);
    const body = mig233.replace(/--[^\n]*/g, '');
    assert(!/\b(DROP|DELETE|UPDATE|TRUNCATE)\b/i.test(body), '파괴적 문장이 있다');
    assert(/ADD COLUMN IF NOT EXISTS manual_extra_amount INTEGER NOT NULL DEFAULT 0/.test(body));
  });

  await ta('§6 화면 — 목록 칸·복사·고치기·만든 직후 안내창이 배선돼 있고 사람 말(대량이체·보낼 돈·직접 더한 금액)을 쓴다', async () => {
    assert(/<th>케이뱅크 보낼 돈<\/th>/.test(WD));
    assert(/_pmBatchSend\(b,i\)/.test(WD) && /_pmCopySend\(\$\{i\}\)/.test(WD) && /_pmEditExtra\(\$\{i\}\)/.test(WD));
    assert(/method:'PATCH'/.test(WD.slice(WD.indexOf('function _pmEditExtra'), WD.indexOf('function _pmBatchTable'))));
    assert(/extra-amount/.test(WD));
    const done = WD.slice(WD.indexOf('function _pmSendDoneDialog'), WD.indexOf('function _pmDownloadConfirmText'));
    assert(/케이뱅크로 \$\{_pmNum\(s\.sendAmount\)\}원을 보내세요/.test(done));
    assert(/_copyText\(String\(s\.sendAmount\)\)/.test(done), '복사는 쉼표 없는 숫자여야 한다');
    assert(/직접 더한 금액/.test(done));
    const dl = WD.slice(WD.indexOf('async function _pmDownload(bank)'), WD.indexOf('async function _pmRefile(id)'));
    assert(/_pmSendDoneDialog\(r\.batch\)/.test(dl) && /r\.batch\.bank==='kbank'/.test(dl), '만든 직후 안내가 케이뱅크에만 떠야 한다');
    assert(/confirm\(_pmDownloadConfirmText\(label, picked\)\)/.test(dl), '확인창 빌더 한 곳 규칙');
  });

  await ta('§6 금지 UI — 새 코드에 ↗ 아이콘·이니셜 아바타가 없다', async () => {
    const mine = WD.slice(WD.indexOf('/* ── 결정 446'), WD.indexOf('function _pmDownloadConfirmText') ) +
      WD.slice(WD.indexOf('/* 결정 446 — 목록의 「케이뱅크 보낼 돈」'), WD.indexOf('function _pmBatchTable')) +
      WD.slice(WD.indexOf('/* 결정 446 — 케이뱅크 보낼 돈(대량이체'), WD.indexOf('.pmtable tr.off'));
    assert(mine.length > 1500);
    assert(!/[↗⬈➚]/.test(mine), '↗ 아이콘');
    assert(!/avatar|initial|\.charAt\(0\)|\[0\]\.toUpperCase/i.test(mine), '이니셜 아바타');
  });

  console.log(`\n  ${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
