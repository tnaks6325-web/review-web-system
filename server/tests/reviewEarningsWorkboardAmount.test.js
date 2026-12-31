'use strict';
// 결정 556 — 리뷰어 「받을 예정 금액」은 직원이 작업보드에서 고친 결제금액을 먼저 본다(입금과 같은 판정 · 같은 우선순위).
// 진짜 라우트 핸들러 + 진짜 마이그레이션(PGlite). 시나리오마다 리뷰어·작업을 따로 만든다.
// 실행: PGLITE_MODULE=$(node -e "console.log(require.resolve('@electric-sql/pglite'))") node tests/reviewEarningsWorkboardAmount.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

if (!process.env.PGLITE_MODULE) { console.log('SKIP reviewEarningsWorkboardAmount (PGLITE_MODULE 없음)'); process.exit(0); }
const { PGlite } = require(process.env.PGLITE_MODULE);

const pool = require('../src/db/pool');
const { logger } = require('../src/utils/logger');
const { loadWorkboardAmounts, workboardAmountKey } = require('../src/services/paymentWorkboardAmount.service');

const RESOLVER_SQL = /^\s*WITH targets AS/;
const SENT_SQL = /review_earnings_sent_prices/;   // 입금 완료 기록(실제 보낸 상품비) 조회
const FEE = 1000;
const PII = ['홍길동시험', '110-123-456789', '서울시 시험구 시험로 1'];

let db;
const seen = [];          // 라우트가 보낸 SQL
let failResolver = false;
let failSent = false;
const warnings = [];

async function open() {
  const base = path.dirname(require.resolve(process.env.PGLITE_MODULE));
  const ext = n => require(require.resolve('@electric-sql/pglite/contrib/' + n, { paths: [base] }))[n];
  db = new PGlite({ extensions: { pgcrypto: ext('pgcrypto'), pg_trgm: ext('pg_trgm') } });
  const dir = path.join(__dirname, '../migrations');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) await db.exec(fs.readFileSync(path.join(dir, f), 'utf8'));

  const run = async (sql, params) => {
    seen.push(sql);
    if ((failResolver && RESOLVER_SQL.test(sql)) || (failSent && SENT_SQL.test(sql))) throw Object.assign(new Error('canceling statement 홍길동시험'), { code: '57014' });
    if (params) return db.query(sql, params);
    const results = await db.exec(sql);   // BEGIN …; SET LOCAL … 처럼 문장이 여러 개
    return results[results.length - 1] || { rows: [] };
  };
  pool.query = run;
  pool.connect = async () => ({ query: run, release() {} });
  logger.warn = m => warnings.push(String(m));
}

const router = require('../src/routes/reviewer.routes');
const handler = router.stack.find(l => l.route && l.route.path === '/review-earnings').route.stack.slice(-1)[0].handle;

async function earnings(phone8) {
  const out = await new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      set() { return this; },
      json(body) { resolve({ status: this.statusCode, body }); return this; },
    };
    Promise.resolve(handler({ query: { phone8 }, headers: {} }, res, reject)).catch(reject);
  });
  assert.equal(out.status, 200, JSON.stringify(out.body) + '\n' + warnings.join('\n'));
  return out.body;
}

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
// 「리뷰」 = 제출 칸(실제 마이그레이션의 참여 원장이 이 칸으로 제출 여부를 정한다)
const rowJson = (amount, submitted = false) => ({ '결제금액': amount, '리뷰': submitted ? '제출' : '', '수취인': PII[0], '계좌번호': PII[1], '주소': PII[2] });

let serial = 0;
async function reviewer() {
  const phone8 = String(30000000 + (++serial));
  const { id } = await one(`INSERT INTO reviewers(name, phone) VALUES($1,$2) RETURNING id`, ['시험' + serial, '010' + phone8]);
  return { id, phone8 };
}

async function work() {
  const n = ++serial;
  const w = { sheetId: 'wt_556_' + n, tabName: '작업556_' + n, campaignId: 'camp_556_' + n };
  await db.query(`INSERT INTO recruit_campaigns(id, title, linked_sheet_id, linked_tab_name, review_fee) VALUES($1,$2,$3,$4,$5)`,
    [w.campaignId, '시험 공고 ' + n, w.sheetId, w.tabName, FEE]);
  return w;
}

/** 주문 1건. 기본 = 참여형(원장 좌표 campaign:<공고ID>) · 신청 연결 · 소유자 있음 */
async function order(w, who, { price = '130500', owned = true, application = true, sheetRow = 1, virtual = true, snapshot = null } = {}) {
  const sheet = virtual ? 'campaign:' + w.campaignId : w.sheetId;
  const tab = virtual ? 'campaign:' + w.campaignId : w.tabName;
  let appId = null;
  if (application) {
    ({ id: appId } = await one(
      `INSERT INTO campaign_applications(campaign_id, applicant_name, phone8, owner_reviewer_id, owner_phone8) VALUES($1,'시험',$2,$3,$2) RETURNING id`,
      [w.campaignId, who.phone8, owned ? who.id : null]));
  }
  const { id } = await one(
    `INSERT INTO order_submissions(sheet_id, tab_name, sheet_row, phone, price, owner_reviewer_id, campaign_application_id, blog_fast_bonus_snapshot)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb) RETURNING id`,
    [sheet, tab, sheetRow, '010' + who.phone8, price, owned ? who.id : null, appId, snapshot && JSON.stringify(snapshot)]);
  return { id, price: Number(String(price).replace(/[^0-9]/g, '')) };
}

async function seat(w, seq, { phone8, ownerId = null, orderId = null, amount = '130,500', submitted = false }) {
  await db.query(
    `INSERT INTO campaign_participants(sheet_id, tab_name, seq, reviewer_name, phone8, owner_reviewer_id, order_submission_id, row_json, is_submitted, source, submit_col)
     VALUES($1,$2,$3,'시험',$4,$5,$6,$7::jsonb,$8,'order','리뷰')`,
    [w.sheetId, w.tabName, seq, phone8, ownerId, orderId, JSON.stringify(rowJson(amount, submitted)), submitted]);
}

async function indexRow(w, seq, { phone8, amount = '130,500', submitted = false, paid = false }) {
  await db.query(
    `INSERT INTO review_index(reviewer_name, sheet_id, tab_name, row_index, phone8, row_json, is_submitted, is_submitted2, submit_col)
     VALUES('시험',$1,$2,$3,$4,$5::jsonb,$6,$7,'리뷰')`,
    [w.sheetId, w.tabName, seq, phone8, JSON.stringify(rowJson(amount, submitted)), submitted, paid ? 'PAID' : 'NONE']);
}

async function edit(w, orderId, value, { reverted = false } = {}) {
  await db.query(
    `INSERT INTO participant_edits(sheet_id, tab_name, anchor_type, anchor_value, field, kind, value_text, reverted_at)
     VALUES($1,$2,'order',$3,'col:결제금액','text',$4,$5)`,
    [w.sheetId, w.tabName, orderId, value, reverted ? new Date() : null]);
}

const checked = [];   // 마지막에 실제 입금 판정 함수와 전 행 대조
const card = (w, seq) => [w.sheetId, w.tabName, seq].join('||');

/** 리뷰어 1명 · 주문 1건 · 작업표 줄 1개. index=true 면 리뷰 내역 명단 줄도 만든다. */
async function scenario({ edits = [], index = false, physical = '130,500', submitted = false, paid = false, snapshot = null, riPhone, orderOpts = {} } = {}) {
  const who = await reviewer();
  const w = await work();
  const o = await order(w, who, { snapshot, ...orderOpts });
  await seat(w, 1, { phone8: who.phone8, ownerId: orderOpts.owned === false ? null : who.id, orderId: o.id, amount: physical, submitted });
  if (index) await indexRow(w, 1, { phone8: riPhone === undefined ? who.phone8 : riPhone, amount: physical, submitted, paid });
  for (const [value, opts] of edits) await edit(w, o.id, value, opts);
  const key = index ? card(w, 1) : 'order||' + o.id;
  return { who, w, o, key, physical };
}

/** 입금 회차 항목 1건 = 그 줄로 실제 보낸(또는 취소된) 이체 */
async function record(w, seq, { phone8, productPrice, status = 'paid' }) {
  const { id } = await one(`INSERT INTO payment_batches(bank, status, item_count, total_amount) VALUES('hana','applied',1,0) RETURNING id`);
  await db.query(
    `INSERT INTO payment_batch_items(batch_id, sheet_id, tab_name, row_index, phone8, product_price, review_fee, amount, status)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [id, w.sheetId, w.tabName, seq, phone8, productPrice, FEE, productPrice + FEE, status]);
}

/** 제출완료 + 입금완료 1건 — 카드와 누적 합계가 같은 금액인지 */
function assertDone(body, key, amount) {
  assert.equal(body.items[key] && body.items[key].productPrice, amount, '카드 ' + key);
  assert.deepStrictEqual(
    { p: body.doneTotals.productTotal, g: body.doneTotals.grandTotal, c: body.doneTotals.count, u: body.doneTotals.productUnknown },
    { p: amount, g: amount + FEE, c: 1, u: 0 }, '누적 합계');
}

/** 입금완료 명단 줄. submittedPrice = 리뷰어가 낸 금액(원장·작업표 칸) · board = 직원 수정 · sent = 이체 기록들 */
async function paidRow({ submittedPrice = '130,500', board, sent = [] }) {
  const s = await scenario({ edits: board ? [[board]] : [], index: true, physical: submittedPrice, submitted: true, paid: true,
    orderOpts: { price: submittedPrice.replace(/,/g, '') } });
  for (const r of sent) await record(s.w, 1, { phone8: s.who.phone8, ...r });
  return s;
}

/** 받을 예정(참여중) 1건 — 카드와 합계가 같은 금액인지 */
function assertPending(body, key, amount) {
  assert.equal(body.items[key] && body.items[key].productPrice, amount, '카드 ' + key);
  assert.deepStrictEqual(
    { p: body.totals.productTotal, g: body.totals.grandTotal, c: body.totals.count, u: body.totals.productUnknown },
    { p: amount, g: amount + FEE, c: 1, u: 0 }, '받을 예정 합계');
}

const remember = (s, label) => checked.push({ ...s, label });

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + String(e.message).split('\n').slice(0, 6).join('\n       ')); }
}

(async () => {
  await open();

  await t('참여형 주문 130,500 → 직원 수정 36,000: 카드·상품비·합계가 36,000 (명단 줄 없음 · 공고 대체 카드 포함)', async () => {
    const s = await scenario({ edits: [['36000']] });
    const body = await earnings(s.who.phone8);
    assertPending(body, s.key, 36000);
    assert.equal(body.items[s.w.campaignId + '||order'].productPrice, 36000);
    remember(s, 'sheetless');
  });

  await t('명단(review_index)에도 있는 줄: 카드·합계 36,000 · 주문 카드 중복 없음', async () => {
    const s = await scenario({ edits: [['36000']], index: true });
    const body = await earnings(s.who.phone8);
    assertPending(body, s.key, 36000);
    assert.ok(!body.items['order||' + s.o.id]);
    remember(s, 'indexed');
  });

  await t('원장 좌표가 작업표 줄인 주문(시트 좌표)도 36,000', async () => {
    const s = await scenario({ edits: [['36000']], index: true, orderOpts: { virtual: false } });
    assertPending(await earnings(s.who.phone8), s.key, 36000);
    remember(s, 'indexed-real-coordinate');
  });

  await t('중복 제거되는 주문의 되채움(priceMap)도 36,000 — 명단 줄에 연락처가 없어 주문 연결로만 확인', async () => {
    const s = await scenario({ edits: [['36000']], index: true, riPhone: null, orderOpts: { owned: false, application: false } });
    const body = await earnings(s.who.phone8);
    assertPending(body, s.key, 36000);
    assert.ok(!body.items['order||' + s.o.id]);
    remember(s, 'backfill');
  });

  await t('되돌린 수정 → 130,500', async () => {
    const s = await scenario({ edits: [['36000', { reverted: true }]], index: true });
    assertPending(await earnings(s.who.phone8), s.key, 130500);
    remember(s, 'reverted');
  });

  await t('수정 없음 → 그대로 130,500', async () => {
    const s = await scenario({ index: true });
    assertPending(await earnings(s.who.phone8), s.key, 130500);
    remember(s, 'untouched');
  });

  await t('수정 글자가 「36,000원」 → 36,000', async () => {
    const s = await scenario({ edits: [['36,000원']] });
    assertPending(await earnings(s.who.phone8), s.key, 36000);
    remember(s, 'won-text');
  });

  for (const value of ['', '0']) {
    await t(`빈칸·0 수정(「${value}」) → 입금과 같이 주문 금액 130,500`, async () => {
      const s = await scenario({ edits: [[value]], index: true });
      assertPending(await earnings(s.who.phone8), s.key, 130500);
      remember(s, 'empty-' + value);
    });
  }

  await t('작업보드 칸 값이 원장과 다르면(덧씌움 없음) 입금과 같은 우선순위 = 작업보드 129,000', async () => {
    const s = await scenario({ physical: '129,000', index: true, orderOpts: { virtual: false } });   // 종전 = 주문 금액 130,500
    assertPending(await earnings(s.who.phone8), s.key, 129000);
    remember(s, 'physical');
  });

  await t('제출완료 + 입금완료: 누적 합계도 36,000', async () => {
    const s = await scenario({ edits: [['36000']], index: true, submitted: true, paid: true });
    const body = await earnings(s.who.phone8);
    assert.equal(body.items[s.key].productPrice, 36000);
    assert.deepStrictEqual({ p: body.doneTotals.productTotal, g: body.doneTotals.grandTotal, c: body.doneTotals.count }, { p: 36000, g: 36000 + FEE, c: 1 });
    assert.equal(body.totals.count, 0);
    remember(s, 'paid');
  });

  await t('제출완료된 참여형 주문 카드도 36,000', async () => {
    const s = await scenario({ edits: [['36000']], submitted: true });
    const body = await earnings(s.who.phone8);
    assert.equal(body.items[s.key].productPrice, 36000);
    assert.equal(body.doneTotals.unpaidCount, 1);
    remember(s, 'submitted-sheetless');
  });

  await t('입금 기록이 있는 블로그 건은 기록 금액이 이긴다(결정 517)', async () => {
    const s = await scenario({ edits: [['36000']], index: true, submitted: true, paid: true,
      snapshot: [{ withinDays: 3, amount: 20000 }], orderOpts: { virtual: false } });
    const { id } = await one(`INSERT INTO payment_batches(bank, status, item_count, total_amount) VALUES('hana','applied',1,62000) RETURNING id`);
    await db.query(`INSERT INTO payment_batch_items(batch_id, sheet_id, tab_name, row_index, product_price, review_fee, amount, status)
      VALUES($1,$2,$3,1,12000,50000,62000,'paid')`, [id, s.w.sheetId, s.w.tabName]);
    const body = await earnings(s.who.phone8);
    assert.equal(body.items[s.key].paid && body.items[s.key].paid.productPrice, 12000, JSON.stringify(body.items[s.key]));
    assert.equal(body.doneTotals.productTotal, 12000);
    assert.equal(body.items[s.key].productPrice, 36000);   // 위 기록에는 연락처가 없다 = 이 줄의 기록으로 보지 않는다
    // 운영처럼 기록에 연락처가 있으면 카드의 상품비도 보낸 금액
    await db.query(`UPDATE payment_batch_items SET phone8=$2 WHERE sheet_id=$1`, [s.w.sheetId, s.who.phone8]);
    const same = await earnings(s.who.phone8);
    assert.equal(same.items[s.key].productPrice, 12000);
    assert.equal(same.items[s.key].paid.productPrice, 12000);
    assert.equal(same.doneTotals.productTotal, 12000);
    assert.equal(same.doneTotals.grandTotal, 62000);   // 블로그 리뷰비도 기록 금액
  });

  // ── 입금이 끝난 줄은 실제 보낸 상품비 ──
  await t('보낸 뒤 작업보드를 고침: 9,900 보냄 · 지금 12,400 → 카드·누적 9,900', async () => {
    const s = await paidRow({ submittedPrice: '9,900', board: '12400', sent: [{ productPrice: 9900 }] });
    assertDone(await earnings(s.who.phone8), s.key, 9900);
  });

  await t('제출 130,500 · 고침 36,000 · 36,000 보냄 → 36,000', async () => {
    const s = await paidRow({ board: '36000', sent: [{ productPrice: 36000 }] });
    assertDone(await earnings(s.who.phone8), s.key, 36000);
  });

  await t('제출 130,500 · 36,000 보냄 · 그 뒤 38,000 으로 고침 → 36,000', async () => {
    const s = await paidRow({ board: '38000', sent: [{ productPrice: 36000 }] });
    assertDone(await earnings(s.who.phone8), s.key, 36000);
  });

  await t('상품비 0 기록(Q&A·리뷰비만) → 종전 값 130,500(작업보드 값 아님)', async () => {
    const s = await paidRow({ board: '36000', sent: [{ productPrice: 0 }] });
    assertDone(await earnings(s.who.phone8), s.key, 130500);
  });

  await t('입금완료 기록이 둘 → 종전 값 130,500', async () => {
    // 실제 스키마는 uq_payment_items_active 가 둘을 막는다 — 방어 갈래를 보려고 이 시험 DB 에서만 잠깐 뗀다
    const { indexdef } = await one(`SELECT indexdef FROM pg_indexes WHERE indexname='uq_payment_items_active'`);
    await db.exec('DROP INDEX uq_payment_items_active');
    let s;
    try {
      s = await paidRow({ board: '36000', sent: [{ productPrice: 36000 }, { productPrice: 9900 }] });
      assertDone(await earnings(s.who.phone8), s.key, 130500);
    } finally {
      if (s) await db.query('DELETE FROM payment_batch_items WHERE sheet_id=$1', [s.w.sheetId]);
      await db.exec(indexdef);
    }
  });

  await t('취소된 기록은 세지 않는다 → 입금완료 기록 36,000', async () => {
    const s = await paidRow({ board: '38000', sent: [{ productPrice: 9900, status: 'cancelled' }, { productPrice: 36000 }] });
    assertDone(await earnings(s.who.phone8), s.key, 36000);
  });

  await t('같은 줄 번호라도 다른 연락처의 기록은 쓰지 않는다 → 작업보드 36,000', async () => {
    const s = await paidRow({ board: '36000', sent: [{ productPrice: 77777, phone8: '77770009' }] });
    const body = await earnings(s.who.phone8);
    assertDone(body, s.key, 36000);
    assert.ok(!JSON.stringify(body).includes('77777'));
  });

  await t('입금완료 표시는 있는데 기록이 없음 → 작업보드 36,000', async () => {
    const s = await paidRow({ board: '36000' });
    assertDone(await earnings(s.who.phone8), s.key, 36000);
  });

  await t('미입금 줄의 옛 취소 기록 → 작업보드 36,000', async () => {
    const s = await scenario({ edits: [['36000']], index: true });
    await record(s.w, 1, { phone8: s.who.phone8, productPrice: 9900, status: 'cancelled' });
    assertPending(await earnings(s.who.phone8), s.key, 36000);
  });

  await t('되채움 줄도 같은 규칙: 보낸 9,900 · 상품비 0 기록이면 종전 값(주문 금액 130,500)', async () => {
    for (const [productPrice, expected] of [[9900, 9900], [0, 130500]]) {
      const s = await scenario({ edits: [['36000']], index: true, physical: '120,000', submitted: true, paid: true,
        orderOpts: { owned: false, application: false } });
      await record(s.w, 1, { phone8: s.who.phone8, productPrice });
      assertDone(await earnings(s.who.phone8), s.key, expected);
    }
  });

  await t('입금 기록 조회 실패 → 200 · 전부 종전 금액 · 경고 한 줄', async () => {
    const s = await paidRow({ board: '36000', sent: [{ productPrice: 36000 }] });
    const pending = await work();   // 같은 리뷰어의 미입금 줄 — 작업보드 값도 함께 접는다
    const o = await order(pending, s.who);
    await seat(pending, 1, { phone8: s.who.phone8, ownerId: s.who.id, orderId: o.id });
    await edit(pending, o.id, '36000');
    warnings.length = 0;
    failSent = true;
    let body;
    try { body = await earnings(s.who.phone8); } finally { failSent = false; }
    assert.equal(body.items[s.key].productPrice, 130500);
    assert.equal(body.items['order||' + o.id].productPrice, 130500);
    assert.equal(warnings.length, 1, warnings.join(' / '));
    assert.match(warnings[0], /review-earnings.*57014/);
    assert.ok(!warnings[0].includes(s.who.phone8));
  });

  await t('추가 조회: 입금 줄이 몇 개든 2번 · 입금 줄이 없으면 1번', async () => {
    for (const paidCount of [0, 1, 6]) {
      const who = await reviewer();
      for (let i = 0; i <= paidCount; i++) {   // 미입금 1줄 + 입금 줄 paidCount
        const w = await work();
        const o = await order(w, who);
        const paid = i > 0;
        await seat(w, 1, { phone8: who.phone8, ownerId: who.id, orderId: o.id, submitted: paid });
        await indexRow(w, 1, { phone8: who.phone8, submitted: paid, paid });
        if (paid) await record(w, 1, { phone8: who.phone8, productPrice: 9900 });
      }
      seen.length = 0;
      const body = await earnings(who.phone8);
      assert.equal(body.doneTotals.productTotal, 9900 * paidCount);
      const extra = [seen.filter(sql => RESOLVER_SQL.test(sql)).length, seen.filter(sql => SENT_SQL.test(sql)).length];
      assert.deepStrictEqual(extra, [1, paidCount ? 1 : 0], '입금 ' + paidCount + '건');
    }
  });

  // ── 남의 줄 ──
  await t('밀린 명단 줄(내 줄 번호에 남의 작업표 줄): 남의 고친 금액이 나오지 않고 종전 값', async () => {
    const me = await reviewer();
    const w = await work();
    const stranger = '77770001';   // 미가입 번호
    const theirs = await order(w, { phone8: stranger }, { price: '55000', owned: false, application: false });
    await seat(w, 1, { phone8: stranger, orderId: theirs.id, amount: '55,000' });
    await edit(w, theirs.id, '77777');
    await indexRow(w, 1, { phone8: me.phone8, amount: '130,500' });
    await db.query(`INSERT INTO participation_links(sheet_id, tab_name, row_index, phone8, owner_reviewer_id) VALUES($1,$2,1,$3,$4)`,
      [w.sheetId, w.tabName, me.phone8, me.id]);
    const body = await earnings(me.phone8);
    assertPending(body, card(w, 1), 130500);
    assert.ok(!JSON.stringify(body).includes('77777'));
  });

  await t('명단 줄과 작업표 줄의 연락처가 같아도 내 것이라는 근거가 줄 번호뿐이면 종전 값', async () => {
    const me = await reviewer();
    const w = await work();
    const stranger = '77770002';
    const theirs = await order(w, { phone8: stranger }, { price: '55000', owned: false, application: false });
    await seat(w, 1, { phone8: stranger, orderId: theirs.id, amount: '55,000' });
    await edit(w, theirs.id, '77777');
    await indexRow(w, 1, { phone8: stranger, amount: '130,500' });
    await db.query(`INSERT INTO participation_links(sheet_id, tab_name, row_index, phone8, owner_reviewer_id) VALUES($1,$2,1,$3,$4)`,
      [w.sheetId, w.tabName, me.phone8, me.id]);
    const body = await earnings(me.phone8);
    assertPending(body, card(w, 1), 130500);
    assert.ok(!JSON.stringify(body).includes('77777'));
  });

  await t('내 작업표 줄이지만 명단 줄은 다른 사람 내용(밀림) → 종전 값', async () => {
    const me = await reviewer();
    const w = await work();
    const mine = await order(w, me, { price: '44000', virtual: false, sheetRow: 9 });
    await seat(w, 1, { phone8: me.phone8, ownerId: me.id, orderId: mine.id, amount: '44,000' });
    await edit(w, mine.id, '36000');
    await indexRow(w, 1, { phone8: '77770003', amount: '130,500' });
    const body = await earnings(me.phone8);
    assert.equal(body.items[card(w, 1)].productPrice, 130500);
  });

  await t('작업표 줄이 없는 명단 줄 → 종전 값(주문 금액)', async () => {
    const me = await reviewer();
    const w = await work();
    await order(w, me, { virtual: false });
    await indexRow(w, 1, { phone8: me.phone8, amount: '99,000' });
    assertPending(await earnings(me.phone8), card(w, 1), 130500);
  });

  await t('한 주문이 작업표 두 줄(모호) → 고친 값을 쓰지 않고 종전 130,500', async () => {
    const s = await scenario({ edits: [['36000']], index: true });
    await seat(s.w, 2, { phone8: s.who.phone8, ownerId: s.who.id, orderId: s.o.id });
    await indexRow(s.w, 2, { phone8: s.who.phone8 });
    const body = await earnings(s.who.phone8);
    assert.equal(body.items[card(s.w, 1)].productPrice, 130500);
    assert.equal(body.items[card(s.w, 2)].productPrice, 130500);
    assert.equal(body.totals.productTotal, 261000);
    remember(s, 'ambiguous');
  });

  // ── 판정은 실제 입금 함수와 같다 ──
  await t('전 시험 줄: 카드 금액 = loadWorkboardAmounts + 입금 우선순위(작업보드 || 주문)', async () => {
    assert.ok(checked.length >= 12, '대조 대상 ' + checked.length);
    for (const s of checked) {
      const target = { sheetId: s.w.sheetId, tabName: s.w.tabName, rowIndex: 1 };
      const map = await loadWorkboardAmounts(db, [{ ...target, rowJson: rowJson(s.physical) }]);
      const payment = Number(map.get(workboardAmountKey(target)).amount) || s.o.price;
      const body = await earnings(s.who.phone8);
      assert.equal(body.items[s.key].productPrice, payment, s.label);
    }
  });

  // ── 실패·모양·조회 수 ──
  const mixed = async (indexed) => {
    const who = await reviewer();
    for (let i = 0; i < indexed; i++) {
      const w = await work();
      const o = await order(w, who);
      await seat(w, 1, { phone8: who.phone8, ownerId: who.id, orderId: o.id });
      await edit(w, o.id, '36000');
      if (i % 2 === 0) await indexRow(w, 1, { phone8: who.phone8 });
    }
    return who;
  };
  const keys = (v, at = '') => (v && typeof v === 'object')
    ? Object.keys(v).sort().flatMap(k => [at + '.' + k, ...keys(v[k], at + '.' + k)]) : [];

  await t('작업보드 조회 실패 → 200 · 종전 금액 · 경고 한 줄(개인정보 없음)', async () => {
    const who = await mixed(2);
    warnings.length = 0;
    failResolver = true;
    let body;
    try { body = await earnings(who.phone8); } finally { failResolver = false; }
    assert.equal(body.ok, true);
    assert.equal(body.totals.productTotal, 261000);
    assert.equal(warnings.length, 1, warnings.join(' / '));
    assert.match(warnings[0], /review-earnings.*57014/);
    for (const secret of [...PII, who.phone8]) assert.ok(!warnings[0].includes(secret), warnings[0]);
  });

  await t('응답 칸은 종전과 똑같다 · 이름·계좌·주소 없음', async () => {
    const who = await mixed(3);
    failResolver = true;
    let before;
    try { before = await earnings(who.phone8); } finally { failResolver = false; }
    const after = await earnings(who.phone8);
    assert.equal(after.totals.productTotal, 36000 * 3);
    assert.deepStrictEqual(keys(after), keys(before));
    for (const item of Object.values(after.items)) {
      assert.deepStrictEqual(Object.keys(item).sort(), ['productPrice', 'purchaseDate', 'reviewFee', 'thumbnailUrl']);
    }
    for (const secret of PII) assert.ok(!JSON.stringify(after).includes(secret), secret);
  });

  await t('줄 수와 상관없이 추가 조회는 1번', async () => {
    for (const n of [1, 7]) {
      const who = await mixed(n);
      seen.length = 0;
      const body = await earnings(who.phone8);
      assert.equal(body.totals.productTotal, 36000 * n);
      assert.equal(seen.filter(sql => RESOLVER_SQL.test(sql)).length, 1, n + '건');
    }
  });

  console.log(`reviewEarningsWorkboardAmount: ${passed} passed, ${failed} failed`);
  await db.close();
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
