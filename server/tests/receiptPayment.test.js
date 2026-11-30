/**
 * receiptPayment.test.js — 영수증리뷰 5단계 회귀가드: 입금 = 리뷰비만(결제금액·주문 금액을 읽지 않는다) · 모르면 보류 (결정 437)
 * 실행: node tests/receiptPayment.test.js   (PGlite 필요 — 시험 실행기가 PGLITE_MODULE 을 준다 · 없으면 SKIP 으로 통과한 척하지 않고 실패)
 *
 * 위험:
 *  ① 영수증리뷰 줄이 상품 리뷰 규칙을 타 `no_price`(결제금액 조회안됨)로 멈춰 입금관리에 영영 안 올라온다(고를 줄이 없어 작업이 목록에서 통째로 빠짐).
 *  ② 보완 카드가 「결제금액 칸을 채우면 풀린다」고 말하고, 시키는 대로 하면 결제금액 + 리뷰비가 나간다(과지급).
 *  ③ 직원이 영수증 줄 결제금액 칸에 값을 적거나 주문 원장에 금액이 있으면 그 값이 입금에 섞인다(영수증리뷰는 영수증 금액을 어디서도 읽지 않는다).
 *  ④ 영수증 묶음 조회 실패·오더 계약 못 읽음·영수증 자리가 아닌 줄이 지급으로 접힌다(fail-open).
 *  ⑤ 영수증리뷰 회차 항목이 「리뷰비만 보낸 건」(결정 292 split 모양)으로 읽혀 입금일·지급완료 없이 끝난다(결정 321·376·411 과 같은 함정).
 *  ⑥ 다른 종류(리뷰·0원 구매·Q&A·예약리뷰·제품비 업체) 입금 결과가 달라진다(얼린 사본 대조).
 *  ⑦ 준비 중 목록(NOT_READY_WORK_KINDS)이 시험 뒤 배포 그대로가 아니다.
 * ★ 영수증 접수 → 신청 → 참여 확정 → 리뷰 제출 표시 → 입금 대상 → 회차 담기 → 이체 파일은 PGlite(저장소 migrations 그대로)에서 실제로 돌린다.
 *   운영 DB·드라이브에 닿지 않는다(가짜 이름·가짜 매장·가짜 계좌). 처리기는 시험 안에서만 준비 중 목록을 비워 돈다.
 * ★ 얼린 사본(FROZEN) = origin/main 코드에서 `RP5_DUMP=1 node tests/receiptPayment.test.js` 로 뽑은 값(뽑는 길 = 이 파일의 dump 모드 그대로).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0, fails = 0;
// RP5_SOFT=1 = 고치기 전 코드의 행동 RED 를 끝까지 보려는 용도(실패를 세고 계속 간다) — 평소에는 첫 실패에서 멈춘다
const SOFT = process.env.RP5_SOFT === '1';
const t = (name, cond) => {
  if (SOFT && !cond) { fails++; console.log('  ✗ ' + name); return; }
  assert(cond, name); pass++; console.log('  ✓ ' + name);
};
async function guard(label, fn) {
  if (!SOFT) return fn();
  try { return await fn(); } catch (e) { fails++; console.log('  ✗ ' + label + ' — 실행 중 오류: ' + (e && e.message)); }
}
const S = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const F = p => fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', p), 'utf8');

const SERVER = path.join(__dirname, '..');
const SRC = p => path.join(SERVER, 'src', p);
const TEMPLATE = { core: ['번호', '구매일자', '주문번호', '수취인', 'id', '연락처', '주소', '은행', '계좌번호', '예금주', '결제금액', '리뷰', '입금', '비고'] };
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-receipt-step5-secret';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';
const FID = n => `fake_receipt_${String(n).padStart(4, '0')}_abcdefghijk`;

/* ── 얼린 사본: origin/main 에서 뽑은 다른 종류 입금 결과 (RP5_DUMP=1 로 뽑는다) ── */
const FROZEN = /*FROZEN_BEGIN*/{
  "review": {
    "amount": 17400,
    "productPrice": 15900,
    "reviewFee": 1500,
    "issues": [
      "dual_bundle_check_failed"
    ],
    "payable": false,
    "zeroPricePurchase": false,
    "bookingFree": false,
    "isQna": false,
    "priceSource": "workboard",
    "priceMismatch": false,
    "payoutMode": "ours",
    "goodsByAdvertiser": false
  },
  "zeroPurchase": {
    "amount": 1500,
    "productPrice": 0,
    "reviewFee": 1500,
    "issues": [
      "dual_bundle_check_failed"
    ],
    "payable": false,
    "zeroPricePurchase": true,
    "bookingFree": false,
    "isQna": false,
    "priceSource": null,
    "priceMismatch": false,
    "payoutMode": "ours",
    "goodsByAdvertiser": false
  },
  "qna": {
    "amount": 1500,
    "productPrice": 0,
    "reviewFee": 1500,
    "issues": [
      "dual_bundle_check_failed"
    ],
    "payable": false,
    "zeroPricePurchase": false,
    "bookingFree": false,
    "isQna": true,
    "priceSource": null,
    "priceMismatch": false,
    "payoutMode": "ours",
    "goodsByAdvertiser": false
  },
  "splitReview": {
    "amount": 1500,
    "productPrice": 15900,
    "reviewFee": 1500,
    "issues": [
      "dual_bundle_check_failed"
    ],
    "payable": false,
    "zeroPricePurchase": false,
    "bookingFree": false,
    "isQna": false,
    "priceSource": "workboard",
    "priceMismatch": false,
    "payoutMode": "split",
    "goodsByAdvertiser": true
  },
  "bookingRefund": {
    "amount": 26500,
    "productPrice": 25000,
    "reviewFee": 1500,
    "issues": [
      "booking_no_reservation",
      "dual_bundle_check_failed"
    ],
    "payable": false,
    "zeroPricePurchase": false,
    "bookingFree": false,
    "isQna": false,
    "priceSource": "workboard",
    "priceMismatch": false,
    "payoutMode": "ours",
    "goodsByAdvertiser": false
  },
  "bookingFree": {
    "amount": 1500,
    "productPrice": 0,
    "reviewFee": 1500,
    "issues": [
      "booking_no_reservation",
      "dual_bundle_check_failed"
    ],
    "payable": false,
    "zeroPricePurchase": false,
    "bookingFree": true,
    "isQna": false,
    "priceSource": "workboard",
    "priceMismatch": false,
    "payoutMode": "ours",
    "goodsByAdvertiser": false
  }
}/*FROZEN_END*/;

/* ── 스텁 DB(실제 listPaymentTargets · 결정 376 시험과 같은 방식) ───────────── */
function withStubPool(handler, run) {
  const poolPath = require.resolve(SRC('db/pool'));
  const modPath = require.resolve(SRC('services/payment.service'));
  const advPath = require.resolve(SRC('services/advertiserPayout.service'));
  const stub = {
    query: async (sql, params) => (await handler(String(sql), params)) || { rows: [], rowCount: 0 },
    connect: async () => ({ query: stub.query, release() {} }),
  };
  const orig = require.cache[poolPath];
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: stub };
  delete require.cache[modPath]; delete require.cache[advPath];
  return Promise.resolve()
    .then(() => run(require(modPath)))
    .finally(() => {
      delete require.cache[modPath]; delete require.cache[advPath];
      if (orig) require.cache[poolPath] = orig; else delete require.cache[poolPath];
    });
}
const WO_ZERO = JSON.stringify([{ name: '더스트 휴그로 H', product_mode: 'none', base: { pay: 0, count: 10, daily: 2 }, options: [] }]);
const WO_PAID = JSON.stringify([{ name: 'x', base: { pay: 15900 }, options: [] }]);
const BOOKING_CONTRACT = payMode => JSON.stringify([{ name: '가짜식당', url: 'https://booking.naver.com/booking/6/bizes/000000', option_schema_version: 2, product_mode: 'none',
  base: { pay: payMode === 'refund' ? 25000 : 0, count: 2, daily: 0, review_type_mix: [] }, options: [],
  booking: { pay_mode: payMode, dates: [{ date: '2099-12-30', count: 2 }], review_deadline_days: 3, place_address: '서울 가짜구 가짜로 1' } }]);
const RECEIPT_CONTRACT = JSON.stringify([{ name: '가짜카페 역삼점', url: 'https://map.naver.com/p/entry/place/0000000', option_schema_version: 2, product_mode: 'none',
  base: { pay: 0, count: 1, daily: 0, review_type_mix: [] }, options: [],
  receipt: { review_deadline_days: 3, place_address: '서울 가짜구 가짜로 1', receipts: [{ file_id: FID(1) }] } }]);
/* o.amount 작업표 결제금액 칸 · o.bank 공고 이체은행 · o.fee · o.kind 공고 종류 · o.tabKind 탭 종류 · o.wo 연결 리뷰오더 · o.coordPrice 좌표 주문 금액
   o.booking 'refund'|'free' = 예약 설정 응답 · o.receiptRows 영수증 묶음 응답 · o.receiptSqlFail 묶음 조회 실패 */
function payHandler(o = {}) {
  const wo = o.wo === undefined ? { pay: 0, options: WO_ZERO } : o.wo;
  const woCols = wo ? { workOrderId: 'wo_1', workOrderPayAmount: wo.pay, workOrderOptionsJson: wo.options }
    : { workOrderId: null, workOrderPayAmount: null, workOrderOptionsJson: null };
  return (sql) => {
    if (/receipt_payout_seats/.test(sql)) {
      if (o.receiptSqlFail) throw new Error('db down');
      return { rows: o.receiptRows || [] };
    }
    if (/FROM booking_slots s JOIN work_orders wo/.test(sql)) {
      return { rows: o.booking ? [{ sheetId: 'S1', tabName: 'T1', id: 'wo_bk', work_kind: 'booking', workboard_schema_version: 2, recruit_count: 2,
        pay_amount: o.booking === 'refund' ? 50000 : 0, product_url: '', product_options_json: BOOKING_CONTRACT(o.booking) }] : [] };
    }
    if (/FROM review_index ri/.test(sql)) return { rows: [{
      sheetId: 'S1', tabName: 'T1', rowIndex: 3, reviewerName: '김리뷰', phone8: '12345678',
      startDate: '11 / 3 (월)', productName: '더스트 휴그로 H',
      amountCells: o.amount === undefined ? {} : { '결제금액': o.amount },
    }] };
    if (/SELECT transfer_bank FROM tab_configs/.test(sql)) return { rows: [{ transfer_bank: '' }] };
    if (/SELECT transfer_bank FROM recruit_campaigns/.test(sql)) return { rows: [] };
    if (/FROM recruit_campaigns c/.test(sql)) return { rows: [{
      id: 'camp_1', title: '휴그로 자사몰', sheetId: 'S1', tabName: 'T1', reviewFee: o.fee === undefined ? 1500 : o.fee,
      transferBank: o.bank || 'kbank', transferMemo: '휴그로망고', goodsCostType: '계산서(농협)',
      workKind: o.kind === undefined ? 'review' : o.kind, ...woCols }] };
    if (/FROM tab_configs tc/.test(sql)) return { rows: [{ sheetId: 'S1', tabName: 'T1', label: '휴그로 자사몰',
      transferBank: '', depositName: '', goodsCostType: '계산서(농협)', workKind: o.tabKind || '', ...woCols }] };
    if (/zero_price_linked_orders/.test(sql)) return { rows: (o.linkedPrices || ['0']).map(p => ({ sheetId: 'S1', tabName: 'T1', rowIndex: 3, price: p })) };
    if (/FROM order_submissions/.test(sql) && !/FROM unnest/.test(sql)) return { rows: o.coordPrice === undefined ? [] : [{
      sheetId: 'S1', tabName: 'T1', sheetRow: 3, price: o.coordPrice, feeSnapshot: null, orderedAt: '2026-11-03T09:00:00+09:00',
      bank: '국민은행', account: '12345678901', depositor: '김리뷰' }] };
    if (/FROM unnest/.test(sql) && /order_submissions/.test(sql) && /os\.bank/.test(sql)) return { rows: [{
      sheetId: 'S1', tabName: 'T1', rowIndex: 3, bank: '국민은행', account: '12345678901', depositor: '김리뷰',
      orderedAt: '2026-11-03T09:00:00+09:00' }] };
    return { rows: [] };
  };
}
const PICK = ['amount', 'productPrice', 'reviewFee', 'issues', 'payable', 'zeroPricePurchase', 'bookingFree', 'isQna', 'priceSource', 'priceMismatch', 'payoutMode', 'goodsByAdvertiser'];
const _otherIssues = it => (it.issues || []).filter(x => x !== 'dual_bundle_check_failed');   // 스텁 pool 한계(동시진행 재료 없음)
async function listOne(o) {
  return withStubPool(payHandler(o), async svc => {
    const r = await svc.listPaymentTargets({ includeFinished: true, includeAdvertiserPaid: true });
    assert.strictEqual(r.items.length, 1, '대상 계산에 줄이 실려야 한다');
    return r.items[0];
  });
}
const pick = it => { const o = {}; for (const k of PICK) o[k] = it[k]; return o; };
const FROZEN_SCENARIOS = {
  review: { amount: '15,900', wo: { pay: 159000, options: WO_PAID }, coordPrice: '15900' },
  zeroPurchase: { amount: '0' },
  qna: { kind: 'qna' },
  splitReview: { amount: '15,900', bank: 'split_kbank', wo: { pay: 159000, options: WO_PAID }, coordPrice: '15900' },
  bookingRefund: { kind: 'booking', booking: 'refund', amount: '25,000', wo: { pay: 50000, options: WO_PAID } },
  bookingFree: { kind: 'booking', booking: 'free', amount: '12,000', wo: { pay: 0, options: WO_ZERO } },
};

function fakeRes() {
  const res = { statusCode: 200, body: null, headers: {}, sent: null };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.send = b => { res.sent = b; return res; };
  res.set = (k, v) => { res.headers[k] = v; return res; };
  res.setHeader = res.set;
  return res;
}
function handlerOf(router, method, p) {
  const layer = router.stack.find(l => l.route && l.route.path === p && l.route.methods[method]);
  return layer && layer.route.stack[layer.route.stack.length - 1].handle;
}
async function openDb() {
  const mod = process.env.PGLITE_MODULE || '@electric-sql/pglite';
  const { PGlite } = require(mod);
  const extensions = {};
  const base = path.dirname(require.resolve(mod));
  const ext = n => require(require.resolve('@electric-sql/pglite/contrib/' + n, { paths: [base] }))[n];
  try { extensions.pgcrypto = ext('pgcrypto'); extensions.pg_trgm = ext('pg_trgm'); } catch (_) { /* 없으면 아래 확인이 알려 준다 */ }
  const db = new PGlite({ extensions });
  const dir = path.join(SERVER, 'migrations');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    try { await db.exec(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { /* PGlite 에서 안 도는 몇 파일 — 이 시험의 표와 무관(아래에서 필요한 칸을 확인) */ }
  }
  const cols = (await db.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'payment_batch_items'`)).rows.map(r => r.column_name);
  for (const c of ['account_snapshot_fingerprint', 'is_qna', 'zero_price_purchase']) assert(cols.includes(c), 'PGlite 회차 표에 ' + c + ' 칸이 없다(마이그레이션 적용 실패)');
  const rcols = (await db.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'receipt_pool'`)).rows.map(r => r.column_name);
  for (const c of ['seq', 'pool_seq', 'reviewed_at', 'review_deadline']) assert(rcols.includes(c), 'PGlite 영수증 표에 ' + c + ' 칸이 없다');
  return db;
}
function poolOf(db, hooks = {}) {
  const query = async (sql, params) => {
    if (hooks.beforeQuery) hooks.beforeQuery(String(sql));
    const r = await db.query(sql, params || []);
    return { rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length };
  };
  return { query, connect: async () => ({ query, release() {} }), on() {}, end: async () => {} };
}

(async () => {
  /* ── dump 모드: origin/main 에서 다른 종류 결과를 뽑는다 ───────────────── */
  if (process.env.RP5_DUMP === '1') {
    const out = {};
    for (const [k, o] of Object.entries(FROZEN_SCENARIOS)) out[k] = pick(await listOne(o));
    console.log('FROZEN_JSON=' + JSON.stringify(out));
    return;
  }
  console.log('\n▶ 영수증리뷰 5단계 — 입금(리뷰비만 · 결제금액·주문 금액을 읽지 않음 · 모르면 보류)\n');

  /* ── T5-1) 판정 표(순수) ────────────────────────────────────────── */
  console.log('T5-1) 판정 표 — receiptPayoutOf');
  const pay0 = require('../src/services/payment.service');
  t('판정 함수가 있다(payment.service 단일 출처)', typeof pay0.receiptPayoutOf === 'function');
  await guard('T5-1 판정 표', async () => {
    const { receiptPayoutOf } = pay0;
    const J = o => JSON.stringify(o);
    const place = { placeName: '가짜카페 역삼점', placeAddress: '서울', placeUrl: 'https://map.naver.com/p/entry/place/0000000', reviewDeadlineDays: 3 };
    const seat = { place, seatSeqs: new Set([1, 2, 3]) };
    t('영수증이 아니면 null(종전 규칙 그대로)', receiptPayoutOf({ isReceipt: false, seat, rowIndex: 1, payoutMode: 'ours' }) === null);
    t('인자 없이 불러도 null(던지지 않음)', receiptPayoutOf() === null);
    const ok = receiptPayoutOf({ isReceipt: true, seat, rowIndex: 2, payoutMode: 'ours' });
    t('★★ 정상(영수증 자리 · 우리 은행) = 제품비 0 · 리뷰비만 · 막는 사유 없음', ok.productPrice === 0 && ok.free === true && J(ok.issues) === '[]');
    t('★ 줄 번호가 문자("2")여도 같은 자리로 본다(Number)', J(receiptPayoutOf({ isReceipt: true, seat, rowIndex: '2', payoutMode: 'ours' }).issues) === '[]');
    t('★ 제품비 업체(split) 이체은행 = receipt_payout_mode(작업 조건에서 바꾸면 풀림)', J(receiptPayoutOf({ isReceipt: true, seat, rowIndex: 1, payoutMode: 'split' }).issues) === '["receipt_payout_mode"]');
    t('★★ 영수증 매장(오더 계약)을 모름 = receipt_place_unknown(fail-closed)', J(receiptPayoutOf({ isReceipt: true, seat: { place: null, seatSeqs: new Set([1]) }, rowIndex: 1, payoutMode: 'ours' }).issues) === '["receipt_place_unknown"]');
    t('★★ 영수증 자리가 아닌 줄(손으로 넣은 줄) = receipt_no_seat', J(receiptPayoutOf({ isReceipt: true, seat, rowIndex: 9, payoutMode: 'ours' }).issues) === '["receipt_no_seat"]');
    t('★★ 묶음 조회 실패(seat null) = receipt_place_unknown(지급으로 접지 않는다)', J(receiptPayoutOf({ isReceipt: true, seat: null, rowIndex: 1, payoutMode: 'ours' }).issues) === '["receipt_place_unknown"]');
    t('split + 자리 아님 = 두 사유 모두(순서: 이체은행 → 자리)', J(receiptPayoutOf({ isReceipt: true, seat, rowIndex: 9, payoutMode: 'split' }).issues) === '["receipt_payout_mode","receipt_no_seat"]');
    {
      const src = receiptPayoutOf.toString().replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      const sig = (src.match(/^function receiptPayoutOf\(\{([^}]*)\}/) || [])[1] || '';
      const body = src.slice(src.indexOf('{', src.indexOf('} = {})')) ).replace('productPrice: 0', '');   // 돌려주는 제품비 0 하나만 예외
      t('★★★ 판정 함수는 결제금액·주문 금액·영수증 금액을 받지도 읽지도 않는다(받는 인자 = 영수증 여부·자리·줄 번호·입금 방식뿐 · 본문에 금액 이름 0)',
        sig.split(',').map(x => x.trim()).sort().join() === 'isReceipt,payoutMode,rowIndex,seat' && !/price|amount|금액|cost|fee|\bpay\b/i.test(body));
    }
    t('결과를 바꿔도 다음 호출에 새지 않는다(issues 배열은 호출마다 새것)', receiptPayoutOf({ isReceipt: true, seat, rowIndex: 9, payoutMode: 'ours' }).issues !== receiptPayoutOf({ isReceipt: true, seat, rowIndex: 9, payoutMode: 'ours' }).issues);
  });

  /* ── 스텁 DB: 영수증 줄 배선 · fail 방향 · 얼린 사본 ──────────────── */
  console.log('\n스텁 DB(실제 listPaymentTargets) — 영수증 줄 배선 · fail 방향');
  const RC_ROW = (seq, extra = {}) => ({ sheetId: 'S1', tabName: 'T1', seq, status: 'open', poolSeq: 1, id: 'wo_rc', work_kind: 'receipt',
    workboard_schema_version: 2, recruit_count: 1, pay_amount: 0, product_url: '', review_fee: 1500, product_options_json: RECEIPT_CONTRACT, ...extra });
  {
    const it = await listOne({ kind: 'receipt', amount: '30,000', coordPrice: '50000', receiptRows: [RC_ROW(3)], wo: { pay: 0, options: WO_ZERO } });
    t('★★★ 스텁: 결제금액 칸 30,000 · 주문 금액 50,000 이 있어도 금액 = 리뷰비 1,500 · 제품비 0 · no_price 없음',
      it.amount === 1500 && it.productPrice === 0 && it.reviewFee === 1500 && !it.issues.includes('no_price') && _otherIssues(it).length === 0 && it.receiptFree === true && it.zeroPricePurchase === false);
    t('★ 스텁: 「수정값/원장」 딱지·금액 불일치 표시는 영수증 줄에 달리지 않는다(금액은 0 인데 딱지가 붙는 오해 방지)', it.priceSource === null && it.priceMismatch === false);
    const none = await listOne({ kind: 'receipt', amount: undefined, receiptRows: [RC_ROW(3)], wo: { pay: 0, options: WO_ZERO } });
    t('★ 스텁: 결제금액 칸이 아예 없어도 대상(영수증은 결제금액이 없는 작업)', _otherIssues(none).length === 0 && none.amount === 1500 && none.receiptFree === true);
    const noSeat = await listOne({ kind: 'receipt', amount: '0', receiptRows: [RC_ROW(7)] });
    t('★ 스텁: 영수증 자리(7번)가 아닌 줄(3번) = receipt_no_seat 보류', noSeat.payable === false && noSeat.issues.includes('receipt_no_seat') && noSeat.receiptFree === true);
    const noPool = await listOne({ kind: 'receipt', amount: '0', receiptRows: [] });
    t('★★ 스텁: 종류 칸은 receipt 인데 묶음이 없다 = receipt_place_unknown(지급 아님)', noPool.payable === false && noPool.issues.includes('receipt_place_unknown'));
    const down = await listOne({ kind: 'receipt', amount: '0', receiptSqlFail: true });
    t('★★★ 스텁: 묶음 조회 실패 = 종류 칸 receipt 줄은 receipt_place_unknown 보류(지급으로 접지 않음)', down.payable === false && down.issues.includes('receipt_place_unknown') && down.receiptFree === true);
    const tabOnly = await listOne({ kind: '', tabKind: '', amount: '0', receiptRows: [RC_ROW(3)] });
    t('★★ 스텁: 종류 칸은 비었는데 영수증 묶음이 있는 탭 = 영수증 규칙(fail-closed · 411 「자리표가 있음」과 같은 이유)', tabOnly.receiptFree === true && tabOnly.amount === 1500 && tabOnly.productPrice === 0);
    const tabKind = await listOne({ kind: '', tabKind: 'receipt', amount: '0', receiptRows: [] });
    t('스텁: 탭 종류만 receipt(공고 종류 빈칸)여도 영수증 규칙', tabKind.issues.includes('receipt_place_unknown') && tabKind.payable === false);
    const split = await listOne({ kind: 'receipt', bank: 'split_kbank', amount: '30,000', receiptRows: [RC_ROW(3)] });
    t('★ 스텁: 제품비 업체(split) = receipt_payout_mode · not_purchased/no_price 로 새지 않음', split.issues.includes('receipt_payout_mode') && !split.issues.includes('not_purchased') && !split.issues.includes('no_price') && split.payable === false);
    const zeroFee = await listOne({ kind: 'receipt', fee: 0, receiptRows: [RC_ROW(3)] });
    t('리뷰비 0 = 종전 zero_amount 보류(금액이 있어도 결제금액으로 채우지 않는다)', zeroFee.issues.includes('zero_amount') && zeroFee.amount === 0 && zeroFee.payable === false);
    const adv = await listOne({ kind: 'receipt', bank: 'advertiser', amount: '0', receiptRows: [RC_ROW(3)] });
    t('업체입금 작업은 종전처럼 맨 앞 사유가 업체입금', /^advertiser_pays/.test(adv.issues[0]) && adv.payable === false);
    const qnaFirst = await listOne({ kind: 'qna', receiptRows: [RC_ROW(3)] });
    t('★ Q&A 가 먼저(영수증 묶음이 같은 탭에 있어도 Q&A 규칙 — 판정을 섞지 않는다)', qnaFirst.isQna === true && !qnaFirst.receiptFree);
  }

  /* ── T5-11) ★ 얼린 사본: 다른 종류 불변 ───────────────────────── */
  console.log('\nT5-11) 얼린 사본 — 다른 종류 입금 결과가 origin/main 값과 글자 그대로');
  for (const [k, o] of Object.entries(FROZEN_SCENARIOS)) {
    const got = pick(await listOne(o));
    t('★ ' + k + ' 가 origin/main 값과 같다', JSON.stringify(got) === JSON.stringify(FROZEN[k]));
  }
  t('얼린 사본에 6갈래(리뷰·0원 구매·Q&A·split 리뷰·예약 환급형·예약 무료형)', Object.keys(FROZEN).sort().join() === Object.keys(FROZEN_SCENARIOS).sort().join());
  t('얼린 사본이 정말 서로 다른 갈래를 말한다(0원 구매 표시 · Q&A · 무료형 표시)', FROZEN.zeroPurchase.zeroPricePurchase === true && FROZEN.qna.isQna === true && FROZEN.bookingFree.bookingFree === true && FROZEN.splitReview.goodsByAdvertiser === true && FROZEN.review.amount === 17400);
  {
    // 묶음 조회가 실패해도(새 조회가 던져도) 같은 실행의 리뷰 작업 줄은 얼린 사본과 같다
    const gotDown = pick(await listOne({ ...FROZEN_SCENARIOS.review, receiptSqlFail: true }));
    t('★★ 묶음 조회 실패여도 같은 실행의 리뷰 작업 줄 = 얼린 사본 그대로', JSON.stringify(gotDown) === JSON.stringify(FROZEN.review));
    const gotDownBk = pick(await listOne({ ...FROZEN_SCENARIOS.bookingFree, receiptSqlFail: true }));
    t('★ 묶음 조회 실패여도 예약 무료형 = 얼린 사본 그대로', JSON.stringify(gotDownBk) === JSON.stringify(FROZEN.bookingFree));
    // 묶음이 같은 탭에 있어도 예약리뷰가 먼저(예약 판정 불변)
    const bkWithPool = await listOne({ ...FROZEN_SCENARIOS.bookingRefund, receiptRows: [RC_ROW(3)] });
    t('★ 예약리뷰가 먼저(영수증 묶음이 겹쳐도 예약 판정 그대로)', JSON.stringify(pick(bkWithPool)) === JSON.stringify(FROZEN.bookingRefund) && !bkWithPool.receiptFree);
  }

  /* ── PGlite 실제 흐름 ──────────────────────────────────────────── */
  console.log('\nPGlite — 실제 접수 · 신청 · 참여 확정 · 리뷰 제출 · 입금 대상 · 회차 · 이체 파일');
  const hooks = {};
  const db = await openDb();
  const pool = poolOf(db, hooks);
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  for (const k of Object.keys(require.cache)) if (k.startsWith(path.join(SERVER, 'src') + path.sep) && k !== poolPath) delete require.cache[k];
  const q = (s, p) => pool.query(s, p);
  const wk = require('../src/utils/workKind');
  const rp = require('../src/services/receiptPool.service');
  const pay = require('../src/services/payment.service');
  const drive = require('../src/services/drive.service');
  drive.downloadFile = async (id) => ({ buffer: Buffer.from('IMG:' + id), mimeType: 'image/jpeg', name: id });

  await q(`INSERT INTO app_settings (key, value) VALUES ('worktable_template', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(TEMPLATE)]);
  const acc = require('../src/services/sheetlessAccept.service');
  const works = {};
  async function makeWork({ key, tab, woId, campId, place, fid0, count, fee, manager }) {
    const receipts = Array.from({ length: count }, (_, i) => ({ file_id: FID(fid0 + i) }));
    const prod = { name: place, url: 'https://map.naver.com/p/entry/place/0000000', option_schema_version: 2, product_mode: 'none',
      base: { pay: 0, count, daily: 0, review_type_mix: [] }, options: [], receipt: { review_deadline_days: 3, place_address: '서울 가짜구 가짜로 1', receipts } };
    const poJson = JSON.stringify([prod]);
    const wo = { id: woId, title: tab, work_kind: 'receipt', workboard_schema_version: 2, recruit_count: count, review_fee: fee, pay_amount: 0, start_date: null, product_options_json: poJson, work_manager: manager };
    await q(`INSERT INTO work_orders (id, title, work_kind, workboard_schema_version, recruit_count, review_fee, pay_amount, product_options_json, status, work_manager)
             VALUES ($1, $2, 'receipt', 2, $3, $4, 0, $5, 'published', $6)`, [woId, tab, count, fee, poJson, manager]);
    for (const r of receipts) await rp.registerReceiptUpload(r.file_id, { source: 'upload:intranet', mimeType: 'image/jpeg' });
    const made = await acc.createSheetlessWorktable({ workOrder: wo, tabName: tab, by: 'test' });
    await q(`INSERT INTO tab_configs (sheet_id, tab_name, tab_gid, work_kind, sheetless, workboard_schema_version) VALUES ($1, $2, $3, 'receipt', TRUE, 2)`, [made.sheetId, tab, made.gid]);
    await made.persist();
    await q(`UPDATE work_orders SET linked_tab_sheet_id = $2, linked_tab_name = $3 WHERE id = $1`, [woId, made.sheetId, tab]);
    await q(`INSERT INTO recruit_campaigns (id, title, status, participation_mode, linked_sheet_id, linked_tab_name, linked_tab_gid, work_kind,
               recruit_total, daily_limit, hold_ttl_min, multi_account_mode, review_fee, transfer_bank, transfer_memo)
             VALUES ($1, $2, 'active', TRUE, $3, $4, $5, 'receipt', $6, $6, 20, FALSE, $7, '케이뱅크', '인애드')`, [campId, tab, made.sheetId, tab, made.gid, count, fee]);
    await q(`INSERT INTO campaign_options (campaign_id, opt_key, product_name, unit_kind, pay_amount, recruit_total, daily_limit, status, sort_order)
             VALUES ($1, $2, $2, 'product', 0, $3, 0, 'active', 0)`, [campId, place, count]);
    works[key] = { sheetId: made.sheetId, tab, campId, opt: place, woId, place, prod };
  }
  await makeWork({ key: 'A', tab: '12월 가짜카페 영수증', woId: 'wo_rc5_a', campId: 'camp_rc5_a', place: '가짜카페 역삼점', fid0: 1, count: 3, fee: 3000, manager: '만두' });
  await makeWork({ key: 'B', tab: '12월 가짜식당 영수증', woId: 'wo_rc5_b', campId: 'camp_rc5_b', place: '가짜식당 강남점', fid0: 11, count: 1, fee: 3000, manager: '망고' });
  t('준비: 영수증 작업표 2개 · 묶음 3장 + 1장', (await rp.poolForTab(pool, works.A.sheetId, works.A.tab)).length === 3 && (await rp.poolForTab(pool, works.B.sheetId, works.B.tab)).length === 1);

  /* T5-10) _placeFromWorkOrderRow 분리 무변화 */
  console.log('\nT5-10) 매장 안내 분리 무변화');
  {
    const svcSrc = S('src/services/receiptPool.service.js');
    t('★ 오더 행 → 매장 안내 변환이 비공개 함수 하나(_placeFromWorkOrderRow)로 빠졌고 placeInfoForTab 이 그것을 쓴다',
      /function _placeFromWorkOrderRow\(row\)/.test(svcSrc) && /async function placeInfoForTab[\s\S]{0,700}_placeFromWorkOrderRow\(rows\[0\]\)/.test(svcSrc) && !/_placeFromWorkOrderRow/.test(svcSrc.slice(svcSrc.indexOf('module.exports'))));
    const pa = await rp.placeInfoForTab(pool, works.A.sheetId, works.A.tab);
    t('★★ placeInfoForTab 결과 = 분리 전 값(얼린 값 · 키 순서까지 글자 그대로)', JSON.stringify(pa) === JSON.stringify({ placeName: '가짜카페 역삼점', placeAddress: '서울 가짜구 가짜로 1', placeUrl: 'https://map.naver.com/p/entry/place/0000000', reviewDeadlineDays: 3 }));
    t('없는 탭 = null(종전)', (await rp.placeInfoForTab(pool, 'nosheet', 'notab')) === null);
  }

  /* 신청 → 참여 확정 */
  console.log('\n신청 · 참여 확정(실제 처리기 · 시험 안에서만 준비 중 목록을 비움)');
  const campaignRoutes = require('../src/routes/campaign.routes');
  const submitRoutes = require('../src/routes/submit.routes');
  const apply = handlerOf(campaignRoutes, 'post', '/:id/apply');
  const joinH = handlerOf(submitRoutes, 'post', '/receipt');
  const rs = require('../src/services/reviewerSession.service');
  const call = async (h, { body = {}, params = {}, query = {}, headers = {} } = {}) => {
    const res = fakeRes(); let err = null;
    await h({ body, params, query, headers, ip: '127.0.0.1', get: () => '' }, res, e => { err = e; });
    if (err) throw err;
    return res;
  };
  const people = {};
  let n = 0;
  async function join(who, workKey) {
    n++;
    const w = works[workKey];
    const phone = '0105577' + String(1000 + n);
    const p8 = phone.slice(-8);
    await q(`INSERT INTO reviewers (name, phone, bank_name, bank_account, account_holder, address) VALUES ($1, $2, '국민은행', $3, $1, '서울 가짜구')`, [who, phone, '9000000000' + n]);
    const rid = (await q(`SELECT id FROM reviewers WHERE phone8 = $1`, [p8])).rows[0].id;
    const H = { 'x-reviewer-token': rs.issueReviewerSession({ ownerReviewerId: rid, loginName: who, loginPhone8: p8 }) };
    const ap = await call(apply, { params: { id: w.campId }, body: { name: who, phone, optionKey: w.opt }, headers: H });
    assert(ap.statusCode === 200 && ap.body.ok, '신청 실패 ' + who + ' ' + JSON.stringify(ap.body));
    await q('UPDATE campaign_applications SET owner_reviewer_id = $2 WHERE id = $1', [ap.body.applicationId, rid]);
    const jn = await call(joinH, { body: { campaignId: w.campId, campaignApplicationId: ap.body.applicationId, holdToken: ap.body.holdToken, holdPhone8: p8, loginPhone8: p8 }, headers: H });
    assert(jn.statusCode === 200 && jn.body.ok, '참여 확정 실패 ' + who + ' ' + JSON.stringify(jn.body));
    people[who] = { ...w, rowIndex: Number(jn.body.target.rowIndex), phone8: p8, phone, rid };
    return people[who];
  }
  const savedPins = wk.NOT_READY_WORK_KINDS.slice();
  t('★★ 배포 그대로: 준비 중 목록에 receipt 가 있다', wk.NOT_READY_WORK_KINDS.includes('receipt') && wk.isWorkKindReady('receipt') === false);
  wk.NOT_READY_WORK_KINDS.length = 0;   // ★ 시험 안에서만
  try {
    await join('가짜정상', 'A');      // 영수증 1번 — 정상 3,000
    await join('가짜금액섞음', 'A');   // 영수증 2번 — 직원이 결제금액 30,000 · 주문 금액 50,000 을 적어 둠
    await join('가짜리뷰전', 'A');     // 영수증 3번 — 참여 확정만(리뷰 아직)
    await join('가짜망고', 'B');       // 영수증 1번(망고 작업)
  } finally {
    wk.NOT_READY_WORK_KINDS.length = 0; wk.NOT_READY_WORK_KINDS.push(...savedPins);
  }
  t('★★★ 시험 뒤 준비 중 목록 원상 복귀(배포 그대로 · receipt 포함)', JSON.stringify(wk.NOT_READY_WORK_KINDS) === JSON.stringify(savedPins) && wk.NOT_READY_WORK_KINDS.includes('receipt'));
  t('준비: 영수증 번호 순서대로 작업표 줄이 배정됐다(1·2·3번 / 망고 1번)', [people['가짜정상'].rowIndex, people['가짜금액섞음'].rowIndex, people['가짜리뷰전'].rowIndex].every(x => Number.isInteger(x)) && people['가짜망고'].rowIndex >= 1);

  // 직원이 손으로 넣은 줄(영수증 자리가 아님) — 작업표 5번 줄
  const handPhone = '01055770999';
  await q(`INSERT INTO reviewers (name, phone, bank_name, bank_account, account_holder, address) VALUES ('가짜손입력', $1, '국민은행', '9000000999', '가짜손입력', '서울 가짜구')`, [handPhone]);
  const handSeq = 5;   // 영수증 3장 = 작업표 2·3·4번 줄(1번 = 머리줄) → 5번 줄은 영수증 자리가 아님
  await q(`INSERT INTO campaign_participants (id, sheet_id, tab_name, seq, row_json, phone8) VALUES (gen_random_uuid(), $1, $2, $3, $4::jsonb, $5)`,
    [works.A.sheetId, works.A.tab, handSeq, JSON.stringify({ '수취인': '가짜손입력', '연락처': handPhone, '은행': '국민은행', '계좌번호': '9000000999', '예금주': '가짜손입력' }), handPhone.slice(-8)]);
  t('준비: 손으로 넣은 줄(5번)은 영수증 묶음 자리가 아니다', !(await q('SELECT 1 FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3', [works.A.sheetId, works.A.tab, handSeq])).rows.length);

  // T5-3 재료: 직원이 작업보드에서 결제금액 30,000 · 주문 원장 금액 50,000
  const P2 = people['가짜금액섞음'];
  await q(`UPDATE campaign_participants SET row_json = jsonb_set(row_json, '{결제금액}', '"30,000"') WHERE sheet_id=$1 AND tab_name=$2 AND seq=$3`, [P2.sheetId, P2.tab, P2.rowIndex]);
  const P2order = (await q(`SELECT order_submission_id FROM campaign_participants WHERE sheet_id=$1 AND tab_name=$2 AND seq=$3`, [P2.sheetId, P2.tab, P2.rowIndex])).rows[0].order_submission_id;
  await q(`UPDATE order_submissions SET price = 50000 WHERE id = $1`, [P2order]);
  await q(`INSERT INTO participant_edits (sheet_id, tab_name, anchor_type, anchor_value, field, kind, value_text, created_by)
           VALUES ($1, $2, 'order', $3, 'col:결제금액', 'text', '30,000', 'staff#1')`, [P2.sheetId, P2.tab, String(P2order)]);

  // 리뷰 제출 표시(작업표 리뷰 칸 · 실제 상태 기록기) — 정상 · 금액섞음 · 망고 · 손입력 (리뷰전은 아님)
  const st = require('../src/services/sheetlessStatus.service');
  for (const [who, rowIndex, w] of [['가짜정상'], ['가짜금액섞음'], ['가짜망고']].map(([x]) => [x, people[x].rowIndex, people[x]]).concat([['가짜손입력', handSeq, works.A]])) {
    const r = await st.markStatusCell({ sheetId: w.sheetId, tabName: w.tab, rowIndex, kind: 'submit', by: 'test' });
    assert(r.handled && r.ok !== false, '리뷰 제출 표시 실패 ' + who + ' ' + JSON.stringify(r));
  }
  await require('../src/services/sheetlessLedger.service').rebuildLedgers({ sheetId: works.A.sheetId, tabName: works.A.tab, by: 'test' });
  await require('../src/services/sheetlessLedger.service').rebuildLedgers({ sheetId: works.B.sheetId, tabName: works.B.tab, by: 'test' });
  t('★ 리뷰 제출 표시가 영수증 「사용됨」(reviewed_at)도 새겼다 — 영수증 줄 3곳', (await q('SELECT COUNT(*)::int AS n FROM receipt_pool WHERE reviewed_at IS NOT NULL')).rows[0].n === 3);

  /* T5-2~4,7) 입금 대상 */
  console.log('\nT5-2·3·4·7) 입금 대상(실제 listPaymentTargets)');
  const itemOf = (items, who) => items.find(it => it.sheetId === people[who].sheetId && it.tabName === people[who].tab && Number(it.rowIndex) === people[who].rowIndex);
  const { items } = await pay.listPaymentTargets({ includeFinished: true });
  const OK = itemOf(items, '가짜정상'), MIX = itemOf(items, '가짜금액섞음'), PRE = itemOf(items, '가짜리뷰전'), MG = itemOf(items, '가짜망고');
  const HAND = items.find(it => it.sheetId === works.A.sheetId && Number(it.rowIndex) === handSeq);
  const brief = it => it && JSON.stringify({ p: it.productPrice, f: it.reviewFee, a: it.amount, i: it.issues, ok: it.payable, rf: it.receiptFree, mg: it.manager });
  console.log('    정상', brief(OK), '\n    금액섞음', brief(MIX), '\n    망고', brief(MG), '\n    손입력', brief(HAND));
  t('★★★ T5-2 정상 = 리뷰비 3,000 만 · 제품비 0 · no_price 없음 · 지급 대상 · receiptFree', OK && OK.payable === true && OK.amount === 3000 && OK.productPrice === 0 && OK.reviewFee === 3000 && !OK.issues.includes('no_price') && OK.receiptFree === true);
  t('★ T5-2 영수증리뷰는 「0원 구매」 판정(결정 376)·예약 무료형 표시를 타지 않는다(자기 표시 receiptFree)', OK.zeroPricePurchase === false && OK.bookingFree === false && OK.isQna === false);
  t('★ T5-2 영수증 줄 번호 = 영수증 자리(receipt_pool.seq)라는 가정을 실제 흐름으로 확인(입금 대상 줄 번호 = 배정된 영수증 줄)',
    OK.rowIndex === people['가짜정상'].rowIndex && (await q('SELECT 1 FROM receipt_pool WHERE sheet_id=$1 AND tab_name=$2 AND seq=$3', [OK.sheetId, OK.tabName, OK.rowIndex])).rows.length === 1);
  t('★ T5-2 담당자 = 작업담당(만두·망고) 그대로 — 입금관리 담당자 칩에 정상으로 실린다', OK.manager === '만두' && MG && MG.manager === '망고' && MG.payable === true && MG.amount === 3000);
  t('★★★ T5-3 결제금액 칸 30,000 · 주문 금액 50,000 이 있어도 금액 = 3,000(과지급 0)', MIX && MIX.amount === 3000 && MIX.productPrice === 0 && MIX.payable === true && MIX.receiptFree === true);
  t('★ T5-3 금액 칸 옆 「수정값/원장」 딱지가 영수증 줄에 달리지 않는다(금액 0 인데 설명이 거짓말이 되는 것 방지)', MIX.priceSource === null && MIX.priceMismatch === false);
  t('★ T5-4 리뷰 전(참여 확정만 한) 줄은 대상이 아니다', !PRE);
  t('★★ T5-7 직원이 손으로 넣은 줄이 리뷰를 내면 = receipt_no_seat 보류(사용자 확정 Q2 ①)', HAND && HAND.payable === false && HAND.issues.includes('receipt_no_seat') && !HAND.issues.includes('no_price') && HAND.amount === 3000);
  t('T5-7 영수증 자리 줄은 receipt_no_seat 가 없다', !OK.issues.includes('receipt_no_seat') && !MIX.issues.includes('receipt_no_seat'));

  /* T5-5) split */
  console.log('\nT5-5) 이체은행이 「제품비 업체 · 리뷰비 …」');
  {
    await q(`UPDATE recruit_campaigns SET transfer_bank = 'split_kbank' WHERE id = $1`, [works.A.campId]);
    const { items: sp } = await pay.listPaymentTargets({ includeFinished: true });
    const O = itemOf(sp, '가짜정상');
    t('★ T5-5 split = receipt_payout_mode 보류(리뷰비는 우리 은행에서 · 작업 조건에서 바꾸면 풀림) · not_purchased/no_price 로 새지 않음',
      O && O.payable === false && O.issues.includes('receipt_payout_mode') && !O.issues.includes('not_purchased') && !O.issues.includes('no_price'));
    await q(`UPDATE recruit_campaigns SET transfer_bank = '케이뱅크' WHERE id = $1`, [works.A.campId]);
    const { items: back } = await pay.listPaymentTargets({ includeFinished: true });
    t('이체은행을 되돌리면 풀린다(작업보드 표시값을 매번 읽는다)', itemOf(back, '가짜정상').payable === true);
  }

  /* T5-6) 묶음 조회 실패 */
  console.log('\nT5-6) 묶음 조회 실패(실제 SQL 이 던지게)');
  {
    hooks.beforeQuery = sql => { if (/receipt_payout_seats/.test(sql)) throw new Error('db down(시험)'); };
    let down;
    try { down = (await pay.listPaymentTargets({ includeFinished: true })).items; } finally { delete hooks.beforeQuery; }
    const O = itemOf(down, '가짜정상'), M = itemOf(down, '가짜금액섞음');
    t('★★★ T5-6 묶음 조회가 실패하면 영수증 줄은 receipt_place_unknown 보류(지급으로 접지 않음)', O && O.payable === false && O.issues.includes('receipt_place_unknown') && M && M.payable === false && M.issues.includes('receipt_place_unknown'));
    t('T5-6 공개 함수는 실패를 null 로 돌려준다(던지지 않음 · 호출부가 보류)', typeof rp.payoutInfoForTabs === 'function' && await rp.payoutInfoForTabs({ query: async () => { throw new Error('x'); } }, [{ sheetId: 's', tabName: 't' }]) === null);
  }

  /* payoutInfoForTabs 계약 */
  await guard('payoutInfoForTabs 계약', async () => {
    const m = await rp.payoutInfoForTabs(pool, [{ sheetId: works.A.sheetId, tabName: works.A.tab }, { sheetId: works.B.sheetId, tabName: works.B.tab }, { sheetId: 'none', tabName: 'none' }, null]);
    const a = m.get(works.A.sheetId + '||' + works.A.tab);
    t('★ payoutInfoForTabs: 묶음이 있는 탭만 키가 생긴다 · 매장 안내 = placeInfoForTab 과 같은 값 · 영수증 자리 = 묶음 줄 번호 집합',
      m instanceof Map && m.size === 2 && !m.has('none||none') && JSON.stringify(a.place) === JSON.stringify(await rp.placeInfoForTab(pool, works.A.sheetId, works.A.tab))
      && a.seatSeqs instanceof Set && a.seatSeqs.size === 3 && !a.seatSeqs.has(handSeq));
    t('빈 목록 = 빈 Map(조회 안 함)', (await rp.payoutInfoForTabs(pool, [])) instanceof Map);
  });

  /* T5-8,9) 회차 · 이체 파일 */
  console.log('\nT5-8·9) 회차 담기 · 이체 파일');
  await guard('T5-8·9 회차·이체 파일', async () => {
    const want = [OK, MIX, MG].map(it => ({ sheetId: it.sheetId, tabName: it.tabName, rowIndex: it.rowIndex, payoutFp: it.payoutFp, payoutMode: it.payoutMode }));
    const made = await pay.createBatch({ bank: 'kbank', rows: want, by: 'test' });
    t('회차 만들기 성공 · 세 건', made.ok === true && made.items.length === 3);
    const dbItems = (await q(`SELECT sheet_id, row_index, product_price, review_fee, amount, is_qna, zero_price_purchase, bank_code, bank_account, account_holder, transfer_memo
                                FROM payment_batch_items WHERE batch_id = $1 ORDER BY sheet_id, row_index`, [made.batch.id])).rows;
    t('★★★ T5-8 회차 항목: 제품비 0 · 금액 = 리뷰비 3,000 · 0원 구매 표시(리뷰비만이 정상인 항목) · Q&A 아님',
      dbItems.length === 3 && dbItems.every(r => Number(r.product_price) === 0 && Number(r.amount) === 3000 && Number(r.review_fee) === 3000 && r.zero_price_purchase === true && r.is_qna === false));
    t('★★ T5-8 「리뷰비만 보낸 건」(split)으로 읽히지 않는다(JS 판정)', dbItems.every(r => pay.isFeeOnlyItem(r) === false) && pay.isFeeOnlyItem(OK) === false);
    t('★★ T5-8 같은 판정 SQL 판에서도 빠진다(feeOnlyItemSql)', (await q(`SELECT COUNT(*)::int AS n FROM payment_batch_items i WHERE i.batch_id = $1 AND ${pay.feeOnlyItemSql('i')}`, [made.batch.id])).rows[0].n === 0);
    t('★ T5-8 표시 없이 같은 모양이면 split 으로 읽힌다(대조 — 표시가 판정을 가르는 근거)', pay.isFeeOnlyItem({ productPrice: 0, reviewFee: 3000, amount: 3000 }) === true);
    const XLSX = require('@e965/xlsx');
    for (const bank of ['kbank', 'hana']) {
      const buf = await pay.buildWorkbook(bank, dbItems);
      const wb = XLSX.read(buf, { type: 'buffer' });
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1 }).slice(1).filter(r => r.length);
      t(`★★ T5-9 이체 파일(${bank === 'kbank' ? '케이뱅크' : '하나'} 서식) 세 줄 · 금액 칸 = 3,000`, rows.length === 3 && rows.every(r => Number(r[2]) === 3000));
    }
    const { items: after } = await pay.listPaymentTargets({ includeFinished: true });
    t('담은 줄은 다시 대상이 아니다(회차 잠금 그대로)', !itemOf(after, '가짜정상') && !itemOf(after, '가짜망고'));
  });

  /* T5-12) 화면 */
  console.log('\nT5-12) 입금관리 화면');
  const wd = F('workdesk.html');
  await guard('T5-12 화면', async () => {
    const lb = wd.slice(wd.indexOf('const PAY_ISSUE_LABEL = {'), wd.indexOf('};', wd.indexOf('const PAY_ISSUE_LABEL = {')));
    const svc = S('src/services/payment.service.js');
    const codes = [...new Set([...svc.matchAll(/['"](receipt_[a-z_]+)['"]/g)].map(m => m[1]))].filter(c => /^receipt_(payout_mode|place_unknown|no_seat)$/.test(c));
    t('서버가 내는 영수증리뷰 보류 사유 3종', codes.sort().join() === 'receipt_no_seat,receipt_payout_mode,receipt_place_unknown');
    t('★ 영수증리뷰 보류 사유마다 한글 이름표(코드 이름이 화면에 뜨지 않게)', codes.every(c => new RegExp('\\b' + c + ":'").test(lb)));
    // 서버가 push 하는 모든 보류 사유 코드(문자 그대로 쓴 것)에 이름표가 있다
    const pushed = new Set();
    for (const m of svc.matchAll(/issues\.(?:push|unshift)\(\s*(?:goodsByAdvertiser \? )?'([a-z_]+)'/g)) pushed.add(m[1]);
    for (const m of svc.matchAll(/goodsByAdvertiser \? '([a-z_]+)' : '([a-z_]+)'/g)) { pushed.add(m[1]); pushed.add(m[2]); }
    const missing = [...pushed].filter(c => !new RegExp('\\b' + c + ":'").test(lb));
    t('★ 서버가 문자 그대로 push 하는 모든 보류 사유에 이름표가 있다 — 빠진 것 ' + JSON.stringify(missing), missing.length === 0 && pushed.size >= 12);
    t('이름표 문구: 영수증 줄이 아닌 줄은 「작업보드에서 어느 영수증인지 확인」', /receipt_no_seat:'영수증 자리가 아닌 줄 — 작업보드에서 이 줄이 어느 영수증인지 확인'/.test(lb));
    t('이름표 문구: 이체은행·설정 확인', /receipt_payout_mode:'영수증리뷰는 우리 은행에서 리뷰비를 보냅니다 — 작업 조건 › 이체은행을 확인해 주세요'/.test(lb)
      && /receipt_place_unknown:'영수증리뷰 설정\(리뷰오더의 매장·영수증\)을 확인하지 못함 — 담당자 확인'/.test(lb));
    // 카드 — 실제 실행
    const fn = wd.slice(wd.indexOf('function _pmBuildFix('), wd.indexOf('\n}\n', wd.indexOf('function _pmBuildFix(')) + 2);
    const ctx = { PAY_ACCT_ISSUES: ['bank_unknown', 'no_account', 'no_holder'], _pmKey: it => it.sheetId + '||' + it.tabName + '||' + it.rowIndex };
    vm.createContext(ctx);
    const consts = wd.match(/const PAY_RECEIPT_CHECK_ISSUES = \[[^\]]*\];/);
    const bkConsts = wd.match(/const PAY_BOOKING_CHECK_ISSUES = \[[^\]]*\];/);
    t('영수증리뷰 확인 사유 목록 하나(PAY_RECEIPT_CHECK_ISSUES = place_unknown · no_seat)', !!consts && /receipt_place_unknown/.test(consts[0]) && /receipt_no_seat/.test(consts[0]) && !/receipt_payout_mode/.test(consts[0]));
    vm.runInContext(((bkConsts ? bkConsts[0] : '') + (consts ? consts[0] : '')).replace(/const /g, 'var ') + '\n' + fn + '\nthis.b = _pmBuildFix;', ctx);
    const fix = ctx.b([
      { sheetId: 's', tabName: '영수증', rowIndex: 1, tabLabel: '영수증', issues: ['receipt_no_seat'], warnings: [] },
      { sheetId: 's', tabName: '영수증', rowIndex: 2, tabLabel: '영수증', issues: ['receipt_place_unknown'], warnings: [] },
      { sheetId: 's', tabName: '영수증', rowIndex: 3, tabLabel: '영수증', issues: ['receipt_payout_mode'], warnings: [] },
      { sheetId: 's', tabName: '영수증', rowIndex: 4, tabLabel: '영수증', issues: [], warnings: [], payable: true },
    ]);
    t('★ 보완 카드(실제 실행): 영수증리뷰 확인 2건(자리 아님 · 설정 모름)이 그 작업 카드에 실리고, 이체은행 1건은 작업 조건 줄로 묶인다',
      fix.works.length === 1 && fix.works[0].receiptCheck === 2 && fix.works[0].needPayoutMode === true && fix.works[0].payoutModeRows === 1 && fix.works[0].setupRows === 1);
    const blk = wd.slice(wd.indexOf('function _pmFixBlock('), wd.indexOf('\n}\n', wd.indexOf('function _pmFixBlock(')) + 2);
    t('보완 카드 문구: 영수증 번호를 작업보드에서 확인 · 결제금액 칸은 채우지 않는다고 말함', /🧾 영수증리뷰 확인 \$\{w\.receiptCheck\}건 — \[📋 작업보드\]에서 그 줄의 영수증 번호를 확인해 주세요\. 리뷰비만 보내는 작업이라 결제금액 칸은 채우지 않습니다\./.test(blk));
    {
      // 카드를 실제로 그려 본다(_pmBuildFix → _pmFixBlock · 소스 그대로 잘라 vm 에서 실행) — 문장이 글자만 있는 것이 아니라 화면에 나온다
      const pickFn = name => { const i = wd.indexOf('function ' + name + '('); return wd.slice(i, wd.indexOf('\n}\n', i) + 2); };
      const capLine = (wd.match(/const _PM_FIX_CARD_CAP\s*=\s*\d+;/) || [])[0];
      const code = [capLine, bkConsts[0], consts[0], ...['_pmBoardBtn', '_pmBuildFix', '_pmAcctName', '_pmAcctTail', '_pmAcctLabel', '_pmAcctPlain', '_pmFixBlock'].map(pickFn)].join('\n').replace(/^const /gm, 'var ');
      const sb = {
        esc: v => String(v == null ? '' : v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])),
        _pmKey: it => it.sheetId + '||' + it.tabName + '||' + it.rowIndex, _pmNum: n => String(Number(n) || 0),
        PAY_ACCT_ISSUES: ['bank_unknown', 'no_account', 'no_holder'], PAY_ISSUE_LABEL: {}, STATE: {},
      };
      vm.createContext(sb); new vm.Script(code).runInContext(sb);
      const mk = (rowIndex, issues) => ({ sheetId: 's', tabName: '영수증', rowIndex, tabLabel: '12월 가짜카페 영수증', issues, warnings: [], payable: !issues.length });
      sb.STATE.pmFix = sb._pmBuildFix([mk(1, ['receipt_no_seat']), mk(2, ['receipt_place_unknown']), mk(3, ['receipt_payout_mode']), mk(4, [])]);
      const html = sb._pmFixBlock();
      t('★★ 카드를 실제로 그리면: 「🧾 영수증리뷰 확인 2건 — … 결제금액 칸은 채우지 않습니다.」 + 「🏢 이체은행(영수증리뷰는 우리 은행)」 줄', /🧾 영수증리뷰 확인 2건 — \[📋 작업보드\]에서 그 줄의 영수증 번호를 확인해 주세요\. 리뷰비만 보내는 작업이라 결제금액 칸은 채우지 않습니다\./.test(html)
        && /이체은행\(영수증리뷰는 우리 은행\)/.test(html));
      t('★ 영수증 줄 카드는 「결제금액 칸을 채우면 풀립니다」를 말하지 않는다(과지급 안내 금지)', !/결제금액 없음|결제금액 칸을 채우면/.test(html));
      sb.STATE.pmFix = sb._pmBuildFix([mk(1, [])]);
      t('정상 줄만 있으면 카드가 없다(늑대소년 금지)', sb._pmFixBlock() === '');
    }
    t('이체은행 요약 줄: 영수증리뷰는 우리 은행', /영수증리뷰는 우리 은행/.test(blk));
    t('이체은행 사유(receipt_payout_mode)는 작업 조건 창구로 고친다(PAY_FIX_KIND work) · 표 [보완]도 같은 창구', /receipt_payout_mode:'work'/.test(wd) && /iss\.includes\('receipt_payout_mode'\)/.test(wd.slice(wd.indexOf('function _pmRowFix('), wd.indexOf('function _pmRowMemo('))));
    const src = wd.slice(wd.indexOf('const PAY_FIX_KIND = {'), wd.indexOf('};', wd.indexOf('const PAY_FIX_KIND = {')) + 2);
    const kctx = {}; vm.createContext(kctx); vm.runInContext(src.replace('const PAY_FIX_KIND', 'this.K'), kctx);
    t('★ 고치는 곳 표(실제 실행): 이체은행 사유 4종 = 작업 · 계좌 3사유 = 계좌(기존 칸 유지)',
      ['no_bank', 'order_goods_by_advertiser', 'booking_payout_mode', 'receipt_payout_mode'].every(k => kctx.K[k] === 'work') && ['bank_unknown', 'no_account', 'no_holder'].every(k => kctx.K[k] === 'account'));
    t('결제금액 안내 카드(「결제금액 없음」)는 영수증 줄을 말하지 않는다 — no_price 가 영수증 줄에 안 붙으므로(서버 계약)', !/receipt/.test(wd.slice(wd.indexOf("if(w.noPrice) lines.push"), wd.indexOf("if(w.noPrice) lines.push") + 300)));
  });

  /* 정적 계약 */
  console.log('\n정적 계약');
  {
    const svc = S('src/services/payment.service.js');
    t('★ 영수증 판정은 종류 칸 receipt 또는 묶음이 있는 탭(fail-closed) · Q&A·예약이 먼저', /const isReceipt = !isQna && !isBooking && \(resolveWorkKind\(\{ campaignKind: camp && camp\.workKind, tabKind: tab && tab\.workKind \}\) === 'receipt'\s*\|\| !!\(receiptSeats && receiptSeats\.has\(key\)\)\);/.test(svc));
    t('★ 제품비 자리 = 영수증은 0(결제금액·주문 금액을 금액 식에 넣지 않는다)', /const payPrice = booking \? booking\.productPrice : receipt \? 0 : productPrice;/.test(svc));
    t('★ 0원 구매(376) 판정을 타지 않는다(!booking && !receipt)', /const zeroPricePurchase = !booking && !receipt && zeroPricePurchaseOf\(/.test(svc));
    t('★ no_price 는 영수증 줄에 붙이지 않고 영수증 사유를 싣는다', /if \(!productPrice && !isQna && !zeroPricePurchase && !booking && !receipt\) issues\.push\(/.test(svc) && /if \(receipt\) for \(const x of receipt\.issues\) issues\.push\(x\);/.test(svc));
    t('★ 회차 담기의 0원 구매 표시 = 서버가 다시 계산한 값 · 모양 확인(제품비 0 · 금액 = 리뷰비) 그대로', /\(it\.zeroPricePurchase === true \|\| it\.bookingFree === true \|\| it\.receiptFree === true\) && Number\(it\.productPrice\) === 0 && Number\(it\.amount\) === Number\(it\.reviewFee\)/.test(svc));
    t('★ isFeeOnlyItem 에서 receiptFree 는 리뷰비만 보낸 건이 아니다', /if \(it\.receiptFree === true\) return false;/.test(svc));
    t('★ 묶음 조회는 receiptPool.service.payoutInfoForTabs 한 번(단일 출처 · 사본 0)', (svc.match(/payoutInfoForTabs/g) || []).length === 1);
    t('★ 결정 376·411 판정 함수는 영수증을 받지 않는다(시그니처 그대로)', /function zeroPricePurchaseOf\(\{ payoutMode, isQna, productPrice, workboardAmountZero, orderPrices, workOrder, fee \} = \{\}\) \{/.test(svc)
      && /function bookingPayoutOf\(\{ isBooking, place, payoutMode, productPrice, reservationNo \} = \{\}\) \{/.test(svc));
    t('★ 영수증 묶음 조회 SQL 에 표시(receipt_payout_seats)와 jsonb_to_recordset · 한 번의 SQL', /receipt_payout_seats/.test(S('src/services/receiptPool.service.js')) && /jsonb_to_recordset/.test(S('src/services/receiptPool.service.js').slice(S('src/services/receiptPool.service.js').indexOf('async function payoutInfoForTabs'))));
  }

  /* T5-13) 모듈 실제 불러오기 · 안전핀 */
  console.log('\nT5-13) 모듈 실제 불러오기 · 안전핀 원상 복귀');
  {
    for (const m of ['services/payment.service', 'services/receiptPool.service', 'routes/trackB.routes', 'routes/campaign.routes', 'routes/submit.routes']) {
      let err = null; try { require('../src/' + m); } catch (e) { err = e; }
      t('require ' + m + ' 던지지 않음', !err);
    }
    t('★★★ 시험 끝 준비 중 목록 = 배포 그대로(receipt 포함 · 이 단계는 안전핀을 풀지 않는다)', JSON.stringify(wk.NOT_READY_WORK_KINDS) === JSON.stringify(savedPins) && wk.NOT_READY_WORK_KINDS.includes('receipt') && wk.isWorkKindReady('receipt') === false);
    t('안전핀 파일 무변화(NOT_READY_WORK_KINDS 선언 글자 그대로)', /const NOT_READY_WORK_KINDS = \['receipt'\];/.test(S('src/utils/workKind.js')));
  }

  console.log(`\n${fails ? '❌' : '✅'} receiptPayment: ${pass}개 통과${fails ? ' · ' + fails + '개 실패(RP5_SOFT)' : ''}\n`);
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('\n❌ ' + (e && e.stack || e)); process.exit(1); });
