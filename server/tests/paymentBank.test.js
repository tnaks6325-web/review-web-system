/**
 * paymentBank.test.js — 결정 293 통장 자동 대조 회귀가드(스텁 · DB 없이)
 * 끝까지 실제 PG 로 도는 검증은 paymentBankPg.test.js(PGTEST_URL 필요).
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); console.log('  ✓ ' + name); pass++; }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.message)); fail++; }
}

const MIN = 60 * 1000;
const T = Date.parse('2026-10-26T03:39:00Z');   // 10/26 12:39 KST
const row = (amount, at, kind = 'bulk_out') => ({ tid: `${kind}-${amount}-${at}`, at, amount, kind });
const item = (id, amount, status = 'pending', resultStatus = '') => ({ id, amount, status, resultStatus });

(async () => {
  const bank = require('../src/services/paymentBank.service');
  const { reconcileBatch, planConfirm, outsideTransfers, toBankRow } = bank;

  console.log('§1 거래 한 줄 → 저장 모양');
  await t('1a 이름·적요는 버리고 시각·금액·구분만 · 한국 시간 해석', () => {
    const r = toBankRow({ tradeDT: '20261026123901', tradeAmt: 24000, tran_type: 'withdraw', remark1: '대량이체', remark3: '대량이체', balance: 100, tid: 'X1' });
    assert.deepStrictEqual(r, { tid: 'X1', at: Date.parse('2026-10-26T12:39:01+09:00'), amount: 24000, kind: 'bulk_out', balance: 100 });
    const back = toBankRow({ tradeDT: '20261026123930', tradeAmt: 24000, tran_type: 'deposit', remark1: '대량이체', remark3: '취소', tid: 'X2' });
    assert.strictEqual(back.kind, 'refund_in');
    const named = toBankRow({ tradeDT: '20261026130000', tradeAmt: 30000, tran_type: 'withdraw', remark1: '홍길동', remark3: '즉시이체', tid: 'X3' });
    assert.strictEqual(named.kind, 'other_out');
    assert.ok(!JSON.stringify(named).includes('홍길동'), '받는 사람 이름이 남으면 안 된다');
    assert.strictEqual(toBankRow({ tradeDT: '', tradeAmt: 1 }), null);
    assert.strictEqual(toBankRow({ tradeDT: '20261026130000', tradeAmt: 0 }), null);
  });
  await t('1b 거래번호가 없으면 시각·금액·잔액으로 대신 만든다(같은 거래를 두 번 담지 않게)', () => {
    const a = toBankRow({ tradeDT: '20261026130000', tradeAmt: 5000, tran_type: 'withdraw', remark3: '대량이체', balance: 7 });
    assert.strictEqual(a.tid, 'dt:20261026130000:5000:7:bulk_out');
  });

  console.log('§2 회차 대조');
  const batch = { createdAt: T - 10 * MIN };
  await t('2a 같은 시각 같은 건수 · 10분 지남 → clean', () => {
    const r = reconcileBatch({ batch, items: [item('a', 5980), item('b', 5980), item('c', 3000)],
      rows: [row(5980, T), row(5980, T + 5000), row(3000, T + 9000)], now: T + 20 * MIN });
    assert.strictEqual(r.state, 'clean');
    assert.deepStrictEqual(r.outside, { count: 0, sum: 0 });
  });
  await t('2b ★ 이체 직후(10분 안)는 확정하지 않는다(취소 반환 대기)', () => {
    const r = reconcileBatch({ batch, items: [item('a', 5980)], rows: [row(5980, T)], now: T + 5 * MIN });
    assert.strictEqual(r.state, 'settling');
  });
  await t('2c 통장 부족 → review · 부족 건수만큼 실패', () => {
    const r = reconcileBatch({ batch, items: [item('a', 9800), item('b', 9800), item('c', 3000)],
      rows: [row(9800, T), row(3000, T + 1000)], now: T + 20 * MIN });
    assert.strictEqual(r.state, 'review');
    assert.strictEqual(r.amounts.find(x => x.amount === 9800).failures, 1);
    assert.strictEqual(r.amounts.find(x => x.amount === 3000).failures, 0);
  });
  await t('2d 출금 뒤 취소 반환(82회차 실측: 같은 분) → 그 금액 실패 1', () => {
    const r = reconcileBatch({ batch, items: [item('a', 24000), item('b', 7000)],
      rows: [row(24000, T), row(7000, T + 1000), row(24000, T + 30 * 1000, 'refund_in')], now: T + 20 * MIN });
    const a = r.amounts.find(x => x.amount === 24000);
    assert.deepStrictEqual([r.state, a.refunds, a.failures], ['review', 1, 1]);
  });
  await t('2e ★ 같은 금액이 회차보다 더 찍히면(회차 밖 줄 섞임) 통장으로 정하지 않는다', () => {
    const r = reconcileBatch({ batch, items: [item('a', 5980), item('b', 5980)],
      rows: [row(5980, T), row(5980, T + 1000), row(5980, T + 2000)], now: T + 20 * MIN });
    assert.strictEqual(r.state, 'review');
    assert.strictEqual(r.amounts[0].failures, null);
    assert.deepStrictEqual(r.outside, { count: 1, sum: 5980 });
  });
  /* 결정 317(방식 B · 사용자 확정 2026-11-02) — 종전 2f(「회차 밖 다른 금액 줄은 확정을 막지 않는다」)를 바꿨다:
       리뷰웹 밖 작업 줄이 섞인 묶음은 통장으로 정하지 않는다(회차 사람 실패 + 밖의 같은 금액 줄이면 못 받은 사람을 완료로 적게 됨). */
  await t('2f ★ 회차 밖 줄이 섞인 묶음은 통장으로 정하지 않는다(mixed · 모든 금액 모름) · 회차 밖으로 센다', () => {
    const r = reconcileBatch({ batch, items: [item('a', 5980)], rows: [row(5980, T), row(39900, T + 1000)], now: T + 20 * MIN });
    assert.deepStrictEqual([r.state, r.mixed, r.outside.count, r.outside.sum], ['review', true, 1, 39900]);
    assert.ok(r.amounts.every(x => x.failures === null));
    const plan = planConfirm(r, [{ ...item('a', 5980), status: 'pending' }], [], { auto: true });
    assert.deepStrictEqual([plan.paid.length, plan.failed.length], [0, 0], '아무도 확정하지 않는다 — 결과 파일로');
  });
  await t('2f2 ★ 위험 장면 — 회차 1명 실패 + 밖의 같은 금액 1줄 + 밖의 다른 금액 → 건수가 맞아 보여도 완료로 적지 않는다', () => {
    const items = [item('a', 5980), item('b', 5980)];
    const r = reconcileBatch({ batch, items, rows: [row(5980, T), row(5980, T + 500), row(30000, T + 900)], now: T + 20 * MIN });
    assert.strictEqual(r.mixed, true);
    const plan = planConfirm(r, items.map(x => ({ ...x, status: 'pending' })), [], { auto: true });
    assert.strictEqual(plan.paid.length, 0);
  });
  await t('2f3 회차 밖 줄이 없으면 종전대로 clean(mixed 아님)', () => {
    const r = reconcileBatch({ batch, items: [item('a', 5980)], rows: [row(5980, T)], now: T + 20 * MIN });
    assert.deepStrictEqual([r.state, r.mixed], ['clean', false]);
  });
  await t('2g 통장에 이 회차 이체가 없으면 not_found · 절반도 안 맞아도 not_found', () => {
    assert.strictEqual(reconcileBatch({ batch, items: [item('a', 5980)], rows: [], now: T + 20 * MIN }).state, 'not_found');
    const r = reconcileBatch({ batch, items: [item('a', 1), item('b', 2), item('c', 3)], rows: [row(1, T)], now: T + 20 * MIN });
    assert.strictEqual(r.state, 'not_found');
  });
  await t('2h ★ 다른 회차가 이미 완료한 묶음은 이 회차 것으로 보지 않는다', () => {
    const r = reconcileBatch({ batch, items: [item('a', 5980)], rows: [row(5980, T)], claimedTimes: [T + 30 * 1000], now: T + 20 * MIN });
    assert.strictEqual(r.state, 'not_found');
  });
  await t('2i 회차 만들기 전 이체는 후보가 아니다', () => {
    const r = reconcileBatch({ batch: { createdAt: T + 10 * MIN }, items: [item('a', 5980)], rows: [row(5980, T)], now: T + 30 * MIN });
    assert.strictEqual(r.state, 'not_found');
  });
  await t('2j ★ 결과 파일로 처리된 건이 있으면 통장으로 덮지 않는다(file) · 다 끝났으면 done', () => {
    assert.strictEqual(reconcileBatch({ batch, items: [item('a', 5980, 'paid', ''), item('b', 5980)], rows: [row(5980, T)], now: T + 20 * MIN }).state, 'file');
    assert.strictEqual(reconcileBatch({ batch, items: [item('a', 5980, 'paid', '통장 확인')], rows: [row(5980, T)], now: T + 20 * MIN }).state, 'done');
    assert.notStrictEqual(reconcileBatch({ batch, items: [item('a', 5980, 'failed', '통장 확인: 실패'), item('b', 3000)], rows: [row(3000, T)], now: T + 20 * MIN }).state, 'file');
  });

  console.log('§3 확정 계획(고른 실패자)');
  const rec = reconcileBatch({ batch, items: [item('a', 9800), item('b', 9800), item('c', 3000)],
    rows: [row(9800, T), row(3000, T + 1000)], now: T + 20 * MIN });
  const its = [item('a', 9800), item('b', 9800), item('c', 3000)];
  await t('3a 고르지 않으면 맞는 금액만 완료 · 나머지는 그대로', () => {
    const p = planConfirm(rec, its, []);
    assert.deepStrictEqual(p.paid.map(x => x.item.id), ['c']);
    assert.deepStrictEqual(p.failed, []);
    assert.strictEqual(p.unresolved[0].amount, 9800);
  });
  await t('3b 부족 건수만큼 고르면 고른 사람 실패 · 나머지 완료(이체 시각 = 통장 시각)', () => {
    const p = planConfirm(rec, its, ['b']);
    assert.deepStrictEqual(p.paid.map(x => x.item.id).sort(), ['a', 'c']);
    assert.deepStrictEqual(p.failed.map(x => x.item.id), ['b']);
    assert.ok(p.paid.every(x => Number.isFinite(x.at)));
  });
  await t('3c ★ 건수가 틀리거나 · 맞는 금액·다른 회차 사람을 고르면 거부', () => {
    assert.throws(() => planConfirm(rec, its, ['a', 'b']), e => e.code === 'pick_count');
    assert.throws(() => planConfirm(rec, its, ['c']), e => e.code === 'bad_pick');
    assert.throws(() => planConfirm(rec, its, ['zz']), e => e.code === 'bad_pick');
  });
  await t('3d 같은 금액이 더 찍힌 금액은 고를 수 없다(결과 파일로)', () => {
    const r2 = reconcileBatch({ batch, items: [item('a', 5980), item('b', 5980)], rows: [row(5980, T), row(5980, T + 1), row(5980, T + 2)], now: T + 20 * MIN });
    assert.throws(() => planConfirm(r2, [item('a', 5980), item('b', 5980)], ['a']), e => e.code === 'bad_pick');
    assert.deepStrictEqual(planConfirm(r2, [item('a', 5980), item('b', 5980)], []).paid, []);
  });

  console.log('§4 회차 밖으로 나간 돈');
  await t('4a 묶음 − 회차 완료(같은 금액·±2분) − 취소 반환 = 회차 밖', () => {
    const rows = [row(5980, T), row(5980, T + 1000), row(12345, T + 2000), row(24000, T + 3000), row(24000, T + 5000, 'refund_in')];
    const o = outsideTransfers(rows, [{ at: T + 500, amount: 5980 }, { at: T + 600, amount: 5980 }], [], T + 30 * MIN);
    assert.deepStrictEqual([o.count, o.sum], [1, 12345]);
    assert.strictEqual(o.days[0].date, '2026-10-26');
  });
  await t('4b 처리 전 회차가 차지한 묶음·이체 직후 묶음은 아직 세지 않는다(거짓 알림 방지)', () => {
    const rows = [row(5980, T)];
    assert.strictEqual(outsideTransfers(rows, [], [{ start: T, end: T }], T + 30 * MIN).count, 0);
    assert.strictEqual(outsideTransfers(rows, [], [], T + 2 * MIN).count, 0);
    assert.strictEqual(outsideTransfers(rows, [], [], T + 30 * MIN).count, 1);
  });

  console.log('§5 통장 받기(중계 서버)');
  await t('5a 설정이 없으면 받지 않는다(not_configured)', async () => {
    const r = await bank.syncBank({ env: {} });
    assert.strictEqual(r.code, 'not_configured');
  });
  await t('5b 서버 열쇠(X-Relay-Key)를 붙이고 · 모든 쪽 + 덜 받음/모으는 중이면 저장하지 않는다', async () => {
    const calls = [];
    const queries = [];
    const stubPool = {
      query: async (sql, params) => { queries.push(sql); if (/UPDATE payment_bank_sync SET last_synced_at/.test(sql)) return { rows: [{ bank: 'kbank' }] }; return { rows: [] }; },
      connect: async () => ({ query: async (sql) => { queries.push(sql); return { rows: [] }; }, release() {} }),
    };
    bank.__setPoolForTest(stubPool);
    const hanaReply = { success: true, allPages: true, truncated: false, list: [] };
    let reply = { success: true, allPages: true, truncated: false, list: [
      { tradeDT: '20261026123901', tradeAmt: 5980, tran_type: 'withdraw', remark1: '대량이체', remark3: '대량이체', tid: 'k1', balance: 1 },
      { tradeDT: '20261026130000', tradeAmt: 30000, tran_type: 'withdraw', remark1: '홍길동', remark3: '즉시이체', tid: 'k2', balance: 2 },
    ] };
    bank.__setFetchForTest(async (url, init) => {
      calls.push({ url, key: init && init.headers && init.headers['X-Relay-Key'], body: init && init.body });
      if (url.endsWith('/api/bank/accounts')) return { status: 200, ok: true, json: async () => ({ accounts: [{ bankCode: '0089', accountNumber: '700' }, { bankCode: '0081', accountNumber: '402' }] }) };
      if (JSON.parse(init.body).bankCode === '0081') return { status: 200, ok: true, json: async () => hanaReply };
      if (reply.__status) return { status: reply.__status, ok: false, json: async () => reply };
      return { status: 200, ok: true, json: async () => reply };
    });
    const env = { POPBILL_RELAY_URL: 'http://relay.test/', POPBILL_RELAY_KEY: 'rk' };
    const r = await bank.syncBank({ by: 'u', force: true, env, now: T + 60 * MIN });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.fetched, 2);
    assert.ok(calls.every(c => c.key === 'rk'), '모든 호출에 열쇠');
    assert.strictEqual(JSON.parse(calls[1].body).allPages, true);
    const inserts = queries.filter(q => /INSERT INTO payment_bank_rows/.test(q));
    assert.strictEqual(inserts.length, 2);
    assert.strictEqual(JSON.parse(calls[2].body).bankCode, '0081', '하나은행도 받는다');
    assert.strictEqual(calls.filter(c => c.url.endsWith('/api/bank/accounts')).length, 1, '계좌 목록은 한 번만');
    calls.length = 0;
    for (const [bad, code] of [[{ success: true, allPages: true, truncated: true, list: [] }, 'truncated'],
      [{ success: true, list: [] }, 'relay_old'], [{ __status: 202 }, 'collecting'], [{ __status: 401, error: 'no_key' }, 'relay_failed']]) {
      reply = bad; queries.length = 0;
      const x = await bank.syncBank({ by: 'u', force: true, env, now: T + 60 * MIN });
      assert.strictEqual(x.code, code, JSON.stringify(x));
      assert.ok(!queries.some(q => /INSERT INTO payment_bank_rows/.test(q)), code + ' 이면 저장하지 않는다');
    }
    bank.__setPoolForTest(null); bank.__setFetchForTest(null);
  });

  console.log('§5h 하나은행(결정 303)');
  await t('5h-1 하나은행 줄 — 타행송금·당행송금 = 대량이체 출금 · 이름이 반환 같은 입금 = 반환 · 나머지 입금 = 기타', () => {
    const o = toBankRow({ tradeDT: '20261019145300', tradeAmt: 2000, tradeType: 'O', remark1: '홍길동', remark2: '인터넷뱅킹', remark3: '타행송금', tid: 'H1' }, 'hana');
    const o2 = toBankRow({ tradeDT: '20261019145300', tradeAmt: 2000, tradeType: 'O', remark3: '당행송금', tid: 'H2' }, 'hana');
    const back = toBankRow({ tradeDT: '20261019150000', tradeAmt: 2000, tradeType: 'I', remark3: '이체불능반환', tid: 'H3' }, 'hana');
    const dep = toBankRow({ tradeDT: '20261013155600', tradeAmt: 1768000, tradeType: 'I', remark3: '대체', tid: 'H4' }, 'hana');
    assert.deepStrictEqual([o.kind, o2.kind, back.kind, dep.kind], ['bulk_out', 'bulk_out', 'refund_in', 'other_in']);
    assert.ok(!('remark1' in o) && !JSON.stringify(o).includes('홍길동'), '이름은 버린다');
    // 케이뱅크 규칙은 그대로(하나 기준이 섞이지 않는다)
    assert.strictEqual(toBankRow({ tradeDT: '20261019145300', tradeAmt: 2000, tradeType: 'O', remark3: '타행송금', tid: 'K' }).kind, 'other_out');
  });
  await t('5h-2 ★ 하나은행 — 출금 뒤 30분 안에 같은 금액으로 들어온 돈은 반환으로 본다(한 줄에 한 번) → 그 금액은 확인 필요', () => {
    const rows = [
      { tid: 'a', at: T, amount: 2000, kind: 'bulk_out' }, { tid: 'b', at: T, amount: 2000, kind: 'bulk_out' },
      { tid: 'c', at: T + 5 * MIN, amount: 2000, kind: 'other_in' },
      { tid: 'd', at: T + 6 * MIN, amount: 2000, kind: 'other_in' }, { tid: 'e', at: T + 7 * MIN, amount: 2000, kind: 'other_in' },
      { tid: 'f', at: T + 50 * MIN, amount: 7000, kind: 'other_in' },
    ];
    bank._markHanaRefunds(rows);
    assert.deepStrictEqual(rows.map(r => r.kind), ['bulk_out', 'bulk_out', 'refund_in', 'refund_in', 'other_in', 'other_in']);
    // 이름으로 반환인 입금이 먼저 그 출금을 차지한다 — 출금 하나에 반환 둘 금지
    const r2 = [{ at: T, amount: 2000, kind: 'bulk_out' }, { at: T + 5 * MIN, amount: 2000, kind: 'refund_in' }, { at: T + 10 * MIN, amount: 2000, kind: 'other_in' }];
    bank._markHanaRefunds(r2);
    assert.deepStrictEqual(r2.map(r => r.kind), ['bulk_out', 'refund_in', 'other_in']);
    const items = [{ id: 1, amount: 2000, status: 'pending' }, { id: 2, amount: 2000, status: 'pending' }];
    const rec = reconcileBatch({ batch: { createdAt: T - MIN }, items, rows, now: T + 120 * MIN, settleMs: bank.BANKS.hana.settleMs });
    assert.strictEqual(rec.state, 'review');
    assert.strictEqual(rec.amounts[0].failures, 2);
  });
  await t('5h-3 하나은행은 묶음 끝 30분 전에는 확정하지 않는다(실패 반환 모양 실측 없음)', () => {
    const rows = [{ at: T, amount: 2000, kind: 'bulk_out' }];
    const items = [{ id: 1, amount: 2000, status: 'pending' }];
    assert.strictEqual(reconcileBatch({ batch: { createdAt: T - MIN }, items, rows, now: T + 20 * MIN, settleMs: bank.BANKS.hana.settleMs }).state, 'settling');
    assert.strictEqual(reconcileBatch({ batch: { createdAt: T - MIN }, items, rows, now: T + 31 * MIN, settleMs: bank.BANKS.hana.settleMs }).state, 'clean');
    assert.strictEqual(reconcileBatch({ batch: { createdAt: T - MIN }, items, rows, now: T + 20 * MIN }).state, 'clean', '케이뱅크는 10분');
  });
  await t('5h-4 ★ 한 은행이 실패해도 다른 은행은 받는다 · 실패한 은행 회차는 자동 확정하지 않는다', async () => {
    const queries = [];
    bank.__setPoolForTest({
      query: async (sql, params) => { queries.push({ sql, params }); if (/UPDATE payment_bank_sync SET last_synced_at/.test(sql)) return { rows: [{ bank: params[0] }] }; return { rows: [] }; },
      connect: async () => ({ query: async (sql, params) => { queries.push({ sql, params }); return { rows: [] }; }, release() {} }),
    });
    bank.__setFetchForTest(async (url, init) => {
      if (url.endsWith('/api/bank/accounts')) return { status: 200, ok: true, json: async () => ({ accounts: [{ bankCode: '0089', accountNumber: '700' }, { bankCode: '0081', accountNumber: '402' }] }) };
      if (JSON.parse(init.body).bankCode === '0081') return { status: 500, ok: false, json: async () => ({ error: '수집 실패' }) };
      return { status: 200, ok: true, json: async () => ({ success: true, allPages: true, list: [{ tradeDT: '20261026123901', tradeAmt: 5980, tradeType: 'O', remark3: '대량이체', tid: 'k1' }] }) };
    });
    const r = await bank.syncBank({ by: 'u', force: true, env: { POPBILL_RELAY_URL: 'http://relay.test' }, now: T + 60 * MIN });
    assert.strictEqual(r.ok, false); assert.strictEqual(r.anyOk, true);
    assert.strictEqual(r.banks.kbank.ok, true); assert.strictEqual(r.banks.hana.ok, false);
    assert.match(r.error, /^하나은행: /);
    const ins = queries.filter(q => /INSERT INTO payment_bank_rows/.test(q.sql));
    assert.deepStrictEqual(ins.map(q => q.params[0]), ['kbank']);
    const auto = queries.find(q => /SELECT b\.id FROM payment_batches b/.test(q.sql));
    assert.deepStrictEqual(auto.params[0], ['kbank'], '자동 확정은 받은 은행만');
    assert.ok(queries.some(q => /last_ok = FALSE/.test(q.sql) && q.params[0] === 'hana'), '하나은행 실패를 기록');
    bank.__setPoolForTest(null); bank.__setFetchForTest(null);
  });

  console.log('§6 배선 · 단일 출처');
  const svc = read('src/services/paymentBank.service.js');
  const res = read('src/services/paymentResult.service.js');
  await t('6a ★ 통장 확정은 결과 파일 반영과 같은 _commitBatchOutcome 으로만 기록한다(사본 금지)', () => {
    assert.match(svc, /result\._commitBatchOutcome\(\{/);
    assert.doesNotMatch(svc, /UPDATE payment_batch_items/);
    assert.doesNotMatch(svc, /INSERT INTO payment_records|recordDeposits\(/);
    assert.match(res, /const \{ paidItems,(?: directPaid,)? board, notified, notifyTargets \} = await _commitBatchOutcome\(\{/);   // 결정 455 — directPaid(직접 추가 줄 반영 건수)가 더해졌다 · 같은 단일 경로
  });
  await t('6b 통장 확정은 남은 건이 있으면 회차를 반영완료로 바꾸지 않는다', () => {
    assert.match(svc, /markApplied: 'when_done'/);
    assert.match(res, /markApplied === 'when_done' && remaining === 0/);
  });
  await t('6c 파일 미리보기는 통장 기록 줄을 고르지 않는다 · 회차 목록은 출처를 구분한다', () => {
    assert.match(res, /COALESCE\(file_format, ''\) <> 'bank'/);
    assert.match(read('src/services/payment.service.js'), /result_summary\.source === 'bank'/);
  });
  await t('6d 라우트 4개 · 관리자 전용', () => {
    const r = read('src/routes/trackB.routes.js');
    for (const p of ["router.get('/payment/bank',", "router.post('/payment/bank/sync',", "router.get('/payment/batch/:id/bank',", "router.post('/payment/batch/:id/bank-confirm',"]) {
      const at = r.indexOf(p);
      assert.ok(at > 0, p);
      assert.match(r.slice(at, at + 160), /authMiddleware, adminOrMasterMiddleware/);
    }
  });
  await t('6e 마이그레이션 203 = 필수 표', () => {
    const idx = read('index.js');
    assert.match(idx, /'payment_bank_rows',/);
    assert.match(idx, /'payment_bank_sync',/);
    assert.match(read('migrations/203_payment_bank_rows.sql'), /PRIMARY KEY \(bank, tid\)/);
  });

  console.log('§8 자동 받기·자동 확정(결정 304)');
  await t('8a 다운로드 뒤 1시간 안 5분 · 1~2시간 30분 · 2시간 뒤 안 받음', () => {
    const { autoSyncGap } = bank;
    assert.strictEqual(autoSyncGap(0), 5 * MIN);
    assert.strictEqual(autoSyncGap(59 * MIN), 5 * MIN);
    assert.strictEqual(autoSyncGap(60 * MIN), 30 * MIN);
    assert.strictEqual(autoSyncGap(119 * MIN), 30 * MIN);
    assert.strictEqual(autoSyncGap(120 * MIN), null);
    assert.strictEqual(autoSyncGap(-1), null, '미래 시각(시계 어긋남)은 받지 않는다');
    assert.strictEqual(autoSyncGap(NaN), null);
  });
  await t('8b 받을 은행 — 마지막 받은 지 간격(1분 여유)이 지났거나 한 번도 안 받은 은행만', () => {
    const { autoSyncDue } = bank;
    const now = T;
    const rows = [{ bank: 'kbank', downloadedAt: now - 10 * MIN }, { bank: 'hana', downloadedAt: now - 70 * MIN }];
    assert.deepStrictEqual(autoSyncDue(rows, { kbank: now - 4 * MIN - 1000, hana: now - 29 * MIN - 1000 }, now), ['kbank', 'hana'], '5분 크론이 몇 초 늦어도 건너뛰지 않는다');
    assert.deepStrictEqual(autoSyncDue(rows, { kbank: now - 2 * MIN, hana: now - 20 * MIN }, now), []);
    assert.deepStrictEqual(autoSyncDue(rows, {}, now), ['kbank', 'hana']);
    assert.deepStrictEqual(autoSyncDue([{ bank: 'kbank', downloadedAt: now - 3 * 3600 * 1000 }], {}, now), [], '2시간 지나면 안 받는다');
  });
  await t('8c ★ 자동 확정은 고르지 않는다 — 건수가 안 맞는 금액은 거부 대신 남기고 다른 금액은 완료', () => {
    const r = reconcileBatch({ batch, items: [item('a', 9800), item('b', 9800), item('c', 3000)],
      rows: [row(9800, T), row(3000, T + 1000)], now: T + 20 * MIN });
    // b 는 이미 실패로 정했는데 통장 부족은 1 — 맞음 → a 완료 / 건수 어긋남(이미 실패 2명인데 부족 1)은 자동이면 남긴다
    const its2 = [item('a', 9800), item('b', 9800, 'failed', '통장 확인: 실패'), item('c', 3000)];
    assert.deepStrictEqual(planConfirm(r, its2, [], { auto: true }).paid.map(x => x.item.id).sort(), ['a', 'c']);
    const r3 = reconcileBatch({ batch, items: [item('a', 9800), item('b', 9800), item('d', 9800), item('c', 3000)],
      rows: [row(9800, T), row(3000, T + 1000)], now: T + 20 * MIN });
    const its3 = [item('a', 9800), item('b', 9800, 'failed', '통장 확인: 실패'), item('d', 9800), item('c', 3000)];
    assert.throws(() => planConfirm(r3, its3, []), e => e.code === 'pick_count', '사람이 누르면 종전대로 거부');
    const p = planConfirm(r3, its3, [], { auto: true });
    assert.deepStrictEqual(p.paid.map(x => x.item.id), ['c']);
    assert.strictEqual(p.unresolved[0].amount, 9800);
  });
  await t('8d 자동 확정 대상 = clean + review(맞는 금액만) · 크론은 다운로드 기준 자동 받기를 건다', () => {
    const src = read('src/services/paymentBank.service.js');
    assert.ok(/rec\.state !== 'clean' && rec\.state !== 'review'/.test(src));
    assert.ok(/by: `통장 자동확인[\s\S]{0,40}, auto: true \}\)/.test(src));
    assert.ok(/MAX\(b\.last_downloaded_at\)/.test(src), '기준 = 다운로드 시각');
    const cron = read('src/jobs/cron.js');
    assert.ok(/withJobLock\('payment_bank_auto_sync', \(\) => paymentBank\.autoSync\(\)\)/.test(cron));
    assert.ok(/refreshBankChecks\(\{ by: '자동' \}\)/.test(cron), '받은 뒤 오늘 확인할 것 갱신');
  });
  await t('8e 입금관리 1분 재확인은 읽기만(통장 받기 호출 없음)', () => {
    const html = fs.readFileSync(path.join(ROOT, '..', 'frontend', 'workdesk.html'), 'utf8');
    const m = html.match(/async function _pmBankPoll\(\)\{[\s\S]*?\n\}/);
    assert.ok(m, '_pmBankPoll 있음');
    assert.ok(!/bank\/sync/.test(m[0]), '팝빌을 부르는 받기 주소를 쓰지 않는다');
    assert.ok(/STATE\.view!=='payment' \|\| document\.visibilityState!=='visible'/.test(m[0]), '다른 화면·숨은 탭이면 쉰다');
    // 결정 509 — 입금관리를 열면 1분 재확인 타이머를 먼저 켜고 집계를 불러 기다리는 흐름은 그대로. 집계를 부른 직후 같은 순간에 게이지·미리 보낸 돈 요청을 먼저 출발시키는 한 줄(_pmEarlyStart)이 사이에 낀 것뿐(검사 의미 불변 + 강화)
    assert.ok(/_pmBankPollStart\(\);[^]*?const loading=_pmLoad\(\);\n  _pmEarlyStart\(\);\n  await loading;/.test(html));
  });

  console.log('§7 다른 회차 결과 파일 막기');
  const result = require('../src/services/paymentResult.service');
  await t('7a ★ 이 회차와 절반도 안 맞고 다른 회차와 80% 이상 맞으면 거부 · 두 회차 섞인 파일은 통과', async () => {
    const acct = n => '1100' + String(n).padStart(6, '0');
    const fileRows = Array.from({ length: 10 }, (_, i) => ({ accountDigits: acct(i), amount: 1000 + i }));
    const otherItems = fileRows.map(r => ({ id: 'o', seq: 78, bank_account: r.accountDigits, amount: r.amount }));
    result.__setPoolForTest({ query: async () => ({ rows: otherItems }) });
    const b = { id: 'b76', bank: 'kbank', created_at: new Date(T) };
    await assert.rejects(result.__assertFileBelongsToBatchForTest(b, [], fileRows), e => e.code === 'wrong_batch' && /#78/.test(e.message));
    const half = fileRows.slice(0, 5).map(r => ({ bankAccount: r.accountDigits, amount: r.amount }));
    await result.__assertFileBelongsToBatchForTest(b, half, fileRows);   // 절반 맞으면 통과
    await result.__assertFileBelongsToBatchForTest(b, [], fileRows.slice(0, 4));   // 4줄은 판단 안 함
    result.__setPoolForTest(null);
  });

  console.log('§17 결정 317 — 하나은행 이름 맞추기(순수 계산)');
  await t('17a 이름 정리 = 띄어쓰기·(주)·㈜·주식회사 제거', () => {
    assert.strictEqual(bank.normPayee(' 홍 길동 '), '홍길동');
    assert.strictEqual(bank.normPayee('(주)인애드'), '인애드');
    assert.strictEqual(bank.normPayee('㈜인애드'), '인애드');
    assert.strictEqual(bank.normPayee('주식회사 인애드'), '인애드');
  });
  await t('17b 같은 금액 셋 중 이름이 맞는 둘만 · 리뷰웹 밖 줄은 짝 없음 · 앞부분(2자) 일치 허용', () => {
    const C = T - 10 * MIN;
    const its = [{ id: 'i1', amount: 3000, holder: '김가나다', createdAt: C }, { id: 'i2', amount: 3000, holder: '이라마', createdAt: C }, { id: 'i3', amount: 3000, holder: '박바사', createdAt: C }];
    const rows = [{ tid: 'r1', at: T, amount: 3000, kind: 'bulk_out', name: '김가나' }, { tid: 'r2', at: T, amount: 3000, kind: 'bulk_out', name: '최바깥' },
      { tid: 'r3', at: T, amount: 3000, kind: 'bulk_out', name: '이라마' }, { tid: 'r4', at: T, amount: 3000, kind: 'bulk_out', name: '박' }];
    const m = bank.matchByName(rows, its);
    assert.deepStrictEqual([...m.entries()].sort(), [['r1', 'i1'], ['r3', 'i2']]);
  });
  await t('17c 금액이 다르거나 대량이체를 만들기 전 출금이면 맞추지 않는다 · 저장된 짝은 그대로', () => {
    const C = T - 10 * MIN;
    const its = [{ id: 'i1', amount: 3000, holder: '홍길동', createdAt: C }, { id: 'i2', amount: 3000, holder: '홍길동', createdAt: C }];
    assert.strictEqual(bank.matchByName([{ tid: 'x', at: T, amount: 3100, kind: 'bulk_out', name: '홍길동' }], its).size, 0);
    assert.strictEqual(bank.matchByName([{ tid: 'x', at: C - 5 * MIN, amount: 3000, kind: 'bulk_out', name: '홍길동' }], its).size, 0);
    const taken = { byTid: new Map([['old', 'i1']]), items: new Set(['i1']) };
    const m = bank.matchByName([{ tid: 'old', at: T, amount: 3000, kind: 'bulk_out', name: '홍길동' }, { tid: 'new', at: T + 1000, amount: 3000, kind: 'bulk_out', name: '홍길동' }], its, taken);
    assert.deepStrictEqual([...m.entries()], [['old', 'i1'], ['new', 'i2']]);
  });
  await t('17d 이름 대조 = 맞춘 사람만 완료 · 못 맞춘 사람은 실패가 아니라 남김 · 실패 고르기 거부', () => {
    const its = [item('h1', 3000), item('h2', 3000)];
    const rows = [{ tid: 'n1', at: T, amount: 3000, kind: 'bulk_out', matchedItemId: 'h1' }, { tid: 'n2', at: T, amount: 3000, kind: 'bulk_out', matchedItemId: null }];
    const rec = reconcileBatch({ batch, items: its, rows, now: T + 60 * MIN, mode: 'name' });
    assert.strictEqual(rec.mode, 'name');
    assert.strictEqual(rec.state, 'review');
    const plan = planConfirm(rec, its);
    assert.deepStrictEqual(plan.paid.map(p => p.item.id), ['h1']);
    assert.strictEqual(plan.failed.length, 0);
    assert.strictEqual(plan.unresolved.length, 1);
    assert.throws(() => planConfirm(rec, its, ['h2']), e => e.code === 'bad_pick');
    assert.strictEqual(reconcileBatch({ batch, items: its, rows: rows.map(r => ({ ...r, matchedItemId: null })), now: T + 60 * MIN, mode: 'name' }).state, 'not_found');
  });
  await t('17e 은행별 완료 방식 = 케이뱅크 결과 파일 · 하나은행 이름', () => {
    assert.strictEqual(bank.BANKS.kbank.confirmBy, 'file');
    assert.strictEqual(bank.BANKS.hana.confirmBy, 'name');
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
