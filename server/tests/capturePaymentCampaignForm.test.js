'use strict';
/**
 * 결정 554 추기(2026-12-31) — 공고 안 구매양식에서도 작업 설정 「배송비 조건」·「사전 협의 쿠폰」(결정 471)이 동작한다.
 *
 * 공고 안 구매양식은 작업 좌표(sheetId·tabName) 없이 campaignId 만 보낸다. 판독 라우트가 그 값을 설정 조회에 넘기지 않으면
 * 화면은 「설정 없음」으로 계산하고 제출(검증된 홀드)은 설정대로 계산해 두 값이 어긋난다.
 *
 * 실제 /image-extract 라우트 + 실제 capturePayment + PGlite(저장소 migrations). 판독기(gemini)만 가짜 —
 * 읽은 부품에 서버 계산을 그대로 붙인다. 개인정보·네트워크 없음.
 *
 * 실행: PGLITE_MODULE=<@electric-sql/pglite 경로> node tests/capturePaymentCampaignForm.test.js
 */
const assert = require('assert');
const path = require('path');
const http = require('http');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-campaign-form-settings';
process.env.NODE_ENV = 'test';

const SERVER = path.join(__dirname, '..');
const cp = require('../src/services/capturePayment.service');   // db/pool 은 첫 조회 때 읽는다 — 아래 PGlite 를 먼저 끼운다

let n = 0;
let failed = 0;
const check = async (name, fn) => {
  try { await fn(); n++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.log('  ✗ ' + name + ' :: ' + String((e && e.message) || e).split('\n').slice(0, 8).join(' | ').slice(0, 400)); }
};
const eq = assert.deepStrictEqual;

const P = (item, ship, coupon, fin) => ({ itemAmount: item, shippingFee: ship, couponDiscount: coupon, finalPaid: fin });
// 판독기가 읽었다고 치는 화면들. price = 옛 단일 값(화면의 총 결제금액/주문금액).
const COUPON_SHOT = { price: '30,000', payment: P('30000', '0', '5000', '25000') };      // 쿠폰 5,000 · 최종 25,000
const NO_SHIP_SHOT = { price: '30,000', payment: P('30000', '', '', '') };               // 아래가 잘려 배송비·최종결제가 안 보임
const SHIP_SHOT = { price: '33,000', payment: P('30000', '3000', '', '33000') };         // 배송비 3,000 이 보임

const EMPTY = { shippingType: '', shippingFee: null, agreedCoupon: '' };

async function main() {
  if (!process.env.PGLITE_MODULE) { console.log('SKIP — PGLITE_MODULE 이 없어 PGlite 시험을 건너뜁니다.'); return; }
  const { installPglitePool } = require('./helpers/r1QtyTiersFixture');
  const { pool } = await installPglitePool();

  const camp = async (id, { agreed = '', ship = '', fee = '', pay = 99999, sheet = '', tab = '' } = {}) => {
    await pool.query(
      `INSERT INTO recruit_campaigns (id, title, channel, work_detail, linked_sheet_id, linked_tab_name, agreed_coupon, shipping_fee_type, shipping_fee)
       VALUES ($1, '가짜 공고', '네이버', $2::jsonb, $3, $4, $5, $6, $7)`,
      [id, JSON.stringify({ payAmount: String(pay) }), sheet, tab, agreed, ship, fee]);
    return id;
  };

  let reading = COUPON_SHOT;
  let seen = null;
  const gemPath = require.resolve(path.join(SERVER, 'src/services/gemini.service'));
  require.cache[gemPath] = { id: gemPath, filename: gemPath, loaded: true, exports: {
    extractOrderFromImage: async (b64, mime, opts) => {
      seen = opts.paymentSettings;
      return { ...cp.applyToExtracted({ ok: true, recipient: '', orderNumber: '', productName: '', ...reading }, opts.paymentSettings) };
    },
    verifyAddressMatch: async () => ({}), classifySubmissionImage: async () => ({}),
  } };
  const inspectPath = require.resolve(path.join(SERVER, 'src/services/reviewInspect.service'));
  require.cache[inspectPath] = { id: inspectPath, filename: inspectPath, loaded: true, exports: { loadOrderExtractionSamples: async () => [] } };
  const express = require('express');
  const app = express(); app.use(express.json()); app.use('/api/image', require('../src/routes/diag.routes'));
  const server = http.createServer(app); await new Promise((r) => server.listen(0, r));
  // 분당 10회 판독 제한(imageApiLimiter)은 로그인 직원 토큰이면 건너뛴다 — 라우트 본문은 이 헤더를 읽지 않는다.
  const staff = require('jsonwebtoken').sign({ role: 'admin', name: '가짜' }, process.env.JWT_SECRET);
  // 공고 안 구매양식의 판독 요청 모양: 작업 좌표는 빈 글자 + campaignId
  const post = async (shot, extra) => {
    reading = shot; seen = null;
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/image/image-extract`, {
      method: 'POST', headers: { 'content-type': 'application/json', connection: 'close', authorization: `Bearer ${staff}` },
      body: JSON.stringify({ imageBase64: 'aGVsbG8=', mimeType: 'image/jpeg', sheetId: '', tabName: '', ...extra }) });
    return { json: await r.json(), seen };
  };

  try {
    await camp('has', { agreed: 'has' });
    await camp('paid', { ship: 'paid', fee: '2500' });
    await camp('free', { ship: 'free' });
    await camp('none-notice', { agreed: 'none', pay: 25000 });
    await camp('unset', { pay: 25000 });

    await check('협의 쿠폰 「있음」 → 쿠폰을 뺀다(결과가 공고 금액이 아니어도)', async () => {
      const r = await post(COUPON_SHOT, { campaignId: 'has' });
      eq([r.seen.agreedCoupon, r.seen.noticeAmounts], ['has', [99999]]);
      eq([r.json.ok, r.json.price, r.json.priceInfo.couponDeducted, r.json.priceInfo.couponMatchedNotice], [true, '25,000', 5000, false]);
    });
    await check('배송비 「유료 2,500」 · 캡처에 배송비가 안 보임 → 설정 배송비를 더한다', async () => {
      const r = await post(NO_SHIP_SHOT, { campaignId: 'paid' });
      eq([r.seen.shippingType, r.seen.shippingFee], ['paid', 2500]);
      eq([r.json.price, r.json.priceInfo.shippingFromSetting, r.json.priceInfo.shippingApplied], ['32,500', true, 2500]);
    });
    await check('배송비 「무료」 → 화면 값을 쓰고, 화면에 배송비가 보이면 직원용 표시만 남긴다(결정 471)', async () => {
      const shown = await post(SHIP_SHOT, { campaignId: 'free' });
      eq([shown.seen.shippingType, shown.json.price, shown.json.priceInfo.flags], ['free', '33,000', ['shipping_differs']]);
      const hidden = await post(NO_SHIP_SHOT, { campaignId: 'free' });
      eq([hidden.json.price, hidden.json.priceInfo.shippingApplied, hidden.json.priceInfo.flags], ['30,000', 0, []]);
    });
    await check('협의 쿠폰 「없음」이어도 쿠폰 적용 후 금액 = 공고 금액이면 뺀다(결정 554 그대로)', async () => {
      const r = await post(COUPON_SHOT, { campaignId: 'none-notice' });
      eq([r.seen.agreedCoupon, r.json.price, r.json.priceInfo.couponMatchedNotice], ['none', '25,000', true]);
    });
    await check('설정이 없는 공고 = 이 변경 전과 같은 설정·같은 금액', async () => {
      const before = { ...EMPTY, noticeAmounts: [25000] };
      for (const shot of [COUPON_SHOT, NO_SHIP_SHOT, SHIP_SHOT]) {
        const r = await post(shot, { campaignId: 'unset' });
        eq(r.seen, before);
        const want = cp.applyToExtracted(shot, before);
        eq([r.json.price, r.json.priceInfo], [want.price, want.priceInfo]);
      }
    });
    await check('모르는 · 80자 초과 · 글자가 아닌 campaignId = 설정 없음 · 판독은 정상', async () => {
      await camp('x'.repeat(81), { agreed: 'has' });
      for (const campaignId of ['nope', 'x'.repeat(81), ['has'], { id: 'has' }, 7, undefined]) {
        const r = await post(COUPON_SHOT, { campaignId });
        eq(r.seen, { ...EMPTY, noticeAmounts: [] }, JSON.stringify(campaignId));
        eq([r.json.ok, r.json.price], [true, '30,000']);
      }
    });
    await check('DB 조회 실패 = 설정·공고 금액 없이 판독은 계속', async () => {
      let asked = 0;
      cp.__setPoolForTest({ query: async () => { asked++; throw new Error('db down'); } });
      try {
        const r = await post(COUPON_SHOT, { campaignId: 'has' });
        eq(r.seen, { ...EMPTY, noticeAmounts: [] });
        eq([r.json.ok, r.json.price], [true, '30,000']);
        assert(asked > 0, '실패하는 DB 를 실제로 거쳤다');
      } finally { cp.__setPoolForTest(null); }
    });
    await check('링크 양식(sheetId·tabName · campaignId 없음)은 종전 그대로 — 작업표에 연결된 공고의 설정', async () => {
      await camp('linked', { agreed: 'has', ship: 'paid', fee: '2500', sheet: 'sheetL', tab: '작업' });
      const r = await post(COUPON_SHOT, { sheetId: 'sheetL', tabName: '작업' });
      eq(r.seen, { shippingType: 'paid', shippingFee: 2500, agreedCoupon: 'has', noticeAmounts: [99999] });
      const other = await post(COUPON_SHOT, { sheetId: 'sheetL', tabName: '다른 작업' });
      eq([other.seen, other.json.price], [{ ...EMPTY, noticeAmounts: [] }, '30,000']);
    });

    // ── 화면과 제출이 같은 금액을 낸다 ──
    const check319 = require('../src/services/capturePriceCheck.service');
    const CASES = [
      ['협의 쿠폰 있음', { agreed: 'has' }, COUPON_SHOT, 25000],
      ['유료 배송 · 안 보임', { ship: 'paid', fee: '2500' }, NO_SHIP_SHOT, 32500],
      ['무료 배송 · 화면에 배송비', { ship: 'free' }, SHIP_SHOT, 33000],
      ['무료 배송 · 안 보임', { ship: 'free' }, NO_SHIP_SHOT, 30000],
      ['협의 쿠폰 없음 · 공고 금액 일치', { agreed: 'none' }, COUPON_SHOT, 25000],
      ['둘 다 설정(쿠폰 있음 + 유료 배송)', { agreed: 'has', ship: 'paid', fee: '2500' }, { price: '30,000', payment: P('30000', '', '5000', '') }, 27500],
      ['설정 없음', {}, SHIP_SHOT, 33000],
    ];
    for (const [i, [label, settings, shot, notice]] of CASES.entries()) {
      await check(`화면 = 제출 재계산 · 공고 금액이면 금액 차이 없음: ${label} → ${notice}`, async () => {
        const id = await camp('agree-' + i, { ...settings, pay: notice });
        const { json } = await post(shot, { campaignId: id });
        eq(cp.parseWon(json.price), notice, '자동채움 금액');
        // submit.routes 와 같은 순서 — 검증된 홀드 · 무시트 주문 좌표 campaign:<id>
        const holdCtx = { verified: true, campaignId: id };
        const scope = { sheetId: `campaign:${id}`, tabName: `campaign:${id}` };
        const body = { productCapturePrice: json.price, productCapturePayment: JSON.stringify({ legacy: json.priceLegacy, payment: json.payment }) };
        const loaded = await cp.loadSettings({ holdCtx, ...scope });
        const stg = cp.settingsForSubmit(body, loaded, await cp.loadNoticeAmounts({ holdCtx, ...scope }));
        const rc = cp.recomputeFromBody(body, stg);
        eq(rc.price, cp.parseWon(json.price), '제출 재계산 금액');
        // 적은 금액은 비워 둔다 — 「양식 금액 = 공고 금액」 통과가 아니라 캡처 금액 자체로 판정시킨다
        const d = await check319.decideAtSubmit({ holdCtx, capturePrice: json.price, typedPrice: '', captureItemPrice: rc.itemAmount, db: pool });
        eq(d.action, 'none');
      });
    }
  } finally { server.close(); }
}

main()
  .then(() => { console.log(`\n${n} passed, ${failed} failed`); process.exit(failed ? 1 : 0); })
  .catch((e) => { console.error(e); process.exit(1); });
