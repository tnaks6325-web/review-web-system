'use strict';
/**
 * 구매캡처 결제금액 규칙 — Codex 리뷰 4건 보강(PR #1938, 2026-12-08)
 *   ① 포인트가 최종결제를 줄인 화면에서 배송비·상품금액을 거꾸로 구하면 작게 나온다 → 설정과 맞는 한 가지만 받고, 못 가리면 옛 값 · 거꾸로 구한 값은 「확인된 값」이 아니다
 *   ② 협의 쿠폰을 뺀 상품금액(비교용 itemAmount)도 쿠폰 차감 후 값이어야 금액 차이 판정이 정상 구매를 막지 않는다
 *   ③ 동시진행(네이버+쿠팡) 묶음 제출도 shipping_differs 직원용 표시를 채널별로 남긴다
 *   ④ 캡처를 바꾸거나 지울 때 이전 사진의 금액 부품(priceParts)이 남지 않는다 + 서버가 판독 지문을 대조한다
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const cp = require('../src/services/capturePayment.service');
const ROOT = path.join(__dirname, '../..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

let n = 0;
const failed = [];
const section = (title, fn) => { console.log(title); try { fn(); } catch (e) { failed.push(title + ' → ' + String(e.message).split('\n')[0]); console.log('  ✗', String(e.message).split('\n')[0]); } };
const ok = (name, cond, extra) => { assert.ok(cond, name + (extra ? ' :: ' + extra : '')); n++; console.log('  ✓', name); };
const eq = (name, a, b) => { assert.deepStrictEqual(a, b, name); n++; console.log('  ✓', name); };
const P = (o) => ({ itemAmount: '', shippingFee: '', instantDiscount: '', couponDiscount: '', unclassifiedDiscount: '', pointsUsed: '', finalPaid: '', ...o });
const calc = (raw, st) => cp.computeCapturePrice(raw, cp.normalizeSettings(st || {}));
const fnSrc = (src, name) => {
  const i = src.search(new RegExp('(async )?function ' + name + '\\b'));
  assert.ok(i >= 0, name + ' 없음');
  let depth = 0, j = src.indexOf('{', i);
  for (; j < src.length; j++) { if (src[j] === '{') depth++; else if (src[j] === '}') { depth--; if (depth === 0) break; } }
  return src.slice(i, j + 1);
};

section('[1] 포인트가 최종결제를 줄인 화면 — 거꾸로 구하기', () => {
  // 사고 예: 상품 10,000 · 최종 10,500 · 포인트 2,000 · 배송비 줄 못 읽음 · 설정 유료 2,500 → 맞는 값 12,500(옛 코드: 배송비 500 · 10,500)
  const raw = { price: '10,500', payment: P({ itemAmount: '10,000', pointsUsed: '2,000', finalPaid: '10,500' }) };
  let c = calc(raw, { shipping_fee_type: 'paid', shipping_fee: 2500 });
  eq('포인트가 최종을 줄임 + 설정 2,500 → 배송비 2,500 · 결제금액 12,500', [c.price, c.shippingApplied, c.shippingDerived], [12500, 2500, true]);
  ok('거꾸로 구한 값은 「확인된 값(parts)」으로 표시하지 않는다', c.source === 'parts_derived', c.source);
  c = calc(raw, {});
  eq('설정이 없으면 두 모양을 못 가린다 → 옛 값(10,500) 유지 · 이유 기록', [c.source, c.reason, c.price], ['legacy', 'shipping_ambiguous', 10500]);
  c = calc(raw, { shipping_fee_type: 'free' });
  eq('무료 설정이면 차액 500 도 2,500 도 0 이 아니다 → 옛 값 유지', [c.source, c.reason], ['legacy', 'shipping_ambiguous']);
  c = calc(raw, { shipping_fee_type: 'paid' });
  eq('유료인데 금액을 모르면 못 가린다 → 옛 값 유지', [c.source, c.reason], ['legacy', 'shipping_ambiguous']);
  // 포인트가 결제수단(최종 그대로)인 모양: 상품 10,000 · 최종 10,500 · 포인트 2,000 · 설정 500 → 차액 500 이 배송비
  c = calc(raw, { shipping_fee_type: 'paid', shipping_fee: 500 });
  eq('설정이 차액(500)과 맞으면 그 모양 — 배송비 500 · 10,500', [c.price, c.shippingApplied, c.source], [10500, 500, 'parts_derived']);
  // 포인트가 없으면 종전대로(올리브영 15,130 + 2,500) — 확인된 값은 아니지만 모양은 하나뿐
  c = calc({ price: '17,630', payment: P({ itemAmount: '15,130', finalPaid: '17,630' }) });
  eq('포인트 없음 + 차액 2,500 → 종전대로 배송비 2,500 (거꾸로 구한 값 표시)', [c.price, c.shippingApplied, c.source, c.shippingDerived], [17630, 2500, 'parts_derived', true]);
  // 포인트 전액 결제(포인트 == 최종)는 모양이 분명 — 종전대로
  c = calc({ price: '11,790', payment: P({ itemAmount: '9,750', shippingFee: '3,000', instantDiscount: '960', pointsUsed: '11,790', finalPaid: '11,790' }) });
  eq('포인트 전액 결제(배송비 줄 있음)는 그대로 11,790', [c.source, c.price], ['parts', 11790]);
  c = calc({ price: '9,900', payment: P({ itemAmount: '9,900', pointsUsed: '9,900', finalPaid: '9,900' }) });
  eq('포인트 전액 결제(포인트 == 최종) 차액 0 — 배송비를 꾸미지 않는다', [c.price, c.shippingApplied, c.source], [9900, 0, 'parts']);

  // 상품금액을 거꾸로 구하는 경로 — 같은 함정
  const rawItem = { price: '10,500', payment: P({ shippingFee: '2,500', pointsUsed: '2,000', finalPaid: '10,500' }) };
  c = calc(rawItem, {});
  eq('상품금액을 못 읽음 + 포인트가 최종을 줄였을 수 있음 → 거꾸로 구하지 않고 옛 값(10,500) 유지', [c.source, c.reason, c.price], ['legacy', 'parts_ambiguous', 10500]);
  c = calc({ price: '44,800', payment: P({ shippingFee: '4,000', finalPaid: '44,800' }) });
  eq('포인트 없음 → 종전대로 거꾸로 구한다 · 확인된 값 아님', [c.price, c.itemDerived, c.source], [44800, true, 'parts_derived']);
  c = calc({ price: '11,790', payment: P({ shippingFee: '3,000', instantDiscount: '960', pointsUsed: '11,790', finalPaid: '11,790' }) });
  eq('포인트 전액 결제(포인트 == 최종) + 상품금액 못 읽음 → 종전대로 9,750 을 구한다', [c.price, c.itemDerived, c.source], [11790, true, 'parts_derived']);
});

section('[2] 협의 쿠폰 · 판매가 할인 — 비교용 상품금액(itemAmount)', () => {
  // 쿠폰 3,000 · 협의 있음: 결제금액 = 상품 + 배송 − 쿠폰, 비교용 상품금액도 쿠폰을 뺀 값(공고 금액은 쿠폰 적용 후 금액)
  const raw = { price: '9,400', payment: P({ itemAmount: '10,000', shippingFee: '2,500', couponDiscount: '3,000', finalPaid: '9,500' }) };
  let c = calc(raw, { agreed_coupon: 'has' });
  eq('협의 쿠폰 있음 → 결제금액 9,500 · 비교용 상품금액 7,000(쿠폰 뺀 값)', [c.price, c.itemAmount, c.couponDeducted], [9500, 7000, 3000]);
  c = calc(raw, { agreed_coupon: 'none' });
  eq('협의 쿠폰 없음 → 쿠폰을 안 빼니 비교용 상품금액 10,000', [c.price, c.itemAmount, c.couponDeducted], [12500, 10000, 0]);
  c = calc({ price: '9,500', payment: P({ itemAmount: '10,000', shippingFee: '2,500', instantDiscount: '3,000', finalPaid: '9,500' }) }, {});
  eq('판매가 할인은 항상 뺀다 — 결제금액 9,500 · 비교용 상품금액 7,000 (종전과 같다)', [c.price, c.itemAmount], [9500, 7000]);
  c = calc({ price: '6,500', payment: P({ itemAmount: '10,000', shippingFee: '2,500', instantDiscount: '3,000', couponDiscount: '3,000', finalPaid: '6,500' }) }, { agreed_coupon: 'has' });
  eq('판매가 할인 + 협의 쿠폰 둘 다 — 비교용 상품금액 4,000', [c.price, c.itemAmount], [6500, 4000]);
  // 금액 차이 판정(결정 319): 공고 금액이 쿠폰 적용 후 상품가(7,000)인 작업에서 정상 구매를 「비싸다」로 막지 않는다
  const pc = require('../src/services/capturePriceCheck.service');
  const prevEnv = process.env.CAPTURE_PRICE_CHECK;
  const d = pc.decideForExpected({ channel: '쿠팡', expected: 7000, capturePrice: '9,500', captureItemPrice: calc(raw, { agreed_coupon: 'has' }).itemAmount });
  ok('쿠폰 뺀 상품금액이 공고 금액과 같으면 막지 않는다(action none)', d.action === 'none', JSON.stringify(d));
  const dOld = pc.decideForExpected({ channel: '쿠팡', expected: 7000, capturePrice: '9,500', captureItemPrice: 10000 });
  ok('(대조) 쿠폰을 안 뺀 상품금액 10,000 이면 같은 구매가 막힌다 — 이것이 고친 사고', dOld.action !== 'none' || process.env.CAPTURE_PRICE_CHECK === '0', JSON.stringify(dOld));
  void prevEnv;
});

section('[3] 동시진행 묶음 제출 — 배송비 불일치 직원용 표시', () => {
  const DS = read('server/src/services/dualPurchaseSubmission.service.js');
  const body = fnSrc(DS, 'inspectBundle');
  ok('inspectBundle 이 판독의 shipping_differs 를 captureFlags 로 넘긴다', /shipping_differs/.test(body) && /shippingDiffersFlag/.test(body) && /captureFlags\.push\(\{channel,\.\.\.cp\.shippingDiffersFlag/.test(body));
  ok('일반 제출도 같은 모양 함수를 쓴다(새 판정 사본 없음)', /shippingDiffersFlag\(shippingDiffers\)/.test(read('server/src/routes/submit.routes.js')));
  // 모양: 직원용 문구(trackB)가 읽는 키 그대로
  const f = cp.shippingDiffersFlag({ setting: 'paid:2500', screen: 0, paid: '12,400' });
  eq('표시 모양 = code/setting/screen/paid', f, { code: 'shipping_differs', setting: 'paid:2500', screen: 0, paid: 0 });
  const g = cp.shippingDiffersFlag({ setting: 'free', screen: 2500, paid: 12400 });
  eq('무료 설정인데 화면 2,500', g, { code: 'shipping_differs', setting: 'free', screen: 2500, paid: 12400 });
  // 판독 → priceInfo 에 설정 라벨이 실려 묶음 제출이 설정 값을 알 수 있다
  const ex = cp.applyToExtracted({ price: '12,400', payment: { itemAmount: 9900, shippingFee: 2500, finalPaid: 12400 } }, cp.normalizeSettings({ shipping_fee_type: 'free' }));
  eq('priceInfo 에 flags · shippingSetting · shippingScreen', [ex.priceInfo.flags, ex.priceInfo.shippingSetting, ex.priceInfo.shippingScreen], [['shipping_differs'], 'free', 2500]);
  // 실행: inspectBundle 의 표시 조립 부분만 떼어 돌린다
  let piece = body.slice(body.indexOf('const pi=a.ok===false'), body.indexOf('const input='));
  piece = piece.slice(0, piece.lastIndexOf('}'));   // for 문을 닫는 괄호는 뺀다
  const run = (a) => { const captureFlags = []; const channel = '쿠팡'; new Function('a', 'captureFlags', 'channel', 'require', piece)(a, captureFlags, channel, (m) => require(path.join(ROOT, 'server/src/services', m))); return captureFlags; };
  const flagged = run({ ok: true, extracted: { price: '12,400', priceInfo: ex.priceInfo } });
  eq('채널별 표시가 남는다(채널 · 설정 · 화면 배송비 · 결제금액)', flagged, [{ channel: '쿠팡', code: 'shipping_differs', setting: 'free', screen: 2500, paid: 12400 }]);
  eq('불일치가 없으면 표시 없음', run({ ok: true, extracted: { price: '12,400', priceInfo: { flags: [] } } }), []);
  eq('판독 실패(ok:false)면 표시 없음(던지지 않는다)', run({ ok: false, extracted: null }), []);
  eq('옛 판독 기록(priceInfo 없음)이어도 던지지 않는다', run({ ok: true, extracted: { price: '9,900' } }), []);
});

section('[4] 캡처 교체·삭제 — 이전 사진의 금액 부품', () => {
  const SA = read('frontend/js/search-app.js');
  const call = fnSrc(SA, '_callCardExtractAi');
  const startAt = call.indexOf('st.extracted = null');
  const clearAt = call.indexOf('st.priceParts = null');
  const firstAwait = call.indexOf('await gasPostUpload');
  ok('새 판독을 시작하는 순간 부품을 비운다(판독 요청 전)', clearAt > startAt && clearAt < firstAwait, `${startAt}/${clearAt}/${firstAwait}`);
  ok('사진을 지울 때도 부품을 비운다', /st\.priceParts\s*=\s*null/.test(fnSrc(SA, 'removeCardImg')) && /st\.imageHash\s*=\s*""/.test(fnSrc(SA, 'removeCardImg')));
  ok('판독 성공 때 부품에 판독 지문을 찍는다', /payment: json\.payment, imageHash: json\.imageHash/.test(call));
  // 제출에 싣는 식 — 실행해서 본다
  const m = SA.match(/productCapturePaymentRaw: \(\(\) => \{[\s\S]*?\}\)\(\),/);
  ok('제출 식이 있다', !!m);
  const sendExpr = m[0].replace('productCapturePaymentRaw:', '').replace(/,$/, '');
  const run = (st) => new Function('_cardAiState', 'cid', 'return ' + sendExpr)({ c1: st }, 'c1');
  const parts = { legacy: '9,900', payment: { itemAmount: 9900 }, imageHash: 'H1' };
  ok('지금 사진의 부품이면 싣는다', run({ extracted: { price: '1' }, priceParts: parts, imageHash: 'H1' }) === JSON.stringify(parts));
  eq('판독이 없으면(지움·실패) 안 싣는다', run({ extracted: null, priceParts: parts, imageHash: '' }), '');
  eq('부품의 지문이 지금 사진과 다르면 안 싣는다', run({ extracted: { price: '1' }, priceParts: parts, imageHash: 'H2' }), '');
  eq('부품이 없으면 안 싣는다(종전 payload 와 같다)', run({ extracted: { price: '1' }, priceParts: null, imageHash: 'H1' }), '');
  ok('복원된 사진은 부품을 모른다', /_cardAiState\[cid\]\.priceParts = null/.test(SA));
  // 같은 부류 전수: 부품을 보내는 화면은 이 한 곳(search-app)뿐 · 동시진행은 서버 보관 판독을 쓴다
  const hits = ['frontend/js/manual-order.js', 'frontend/js/dual-channel-reviewer.js', 'frontend/js/reviewer-purchase-capture.js']
    .filter((f) => fs.existsSync(path.join(ROOT, f))).filter((f) => /priceParts|productCapturePayment/.test(read(f)));
  eq('부품 상태를 쓰는 다른 화면 없음', hits, []);
  // 서버: 판독 지문 대조
  const jwt = require('jsonwebtoken');
  const id = require('../src/services/reviewerOrderIdentity.service');
  const sign = (payload) => jwt.sign(payload, process.env.JWT_SECRET, { issuer: 'review-web-system', audience: 'reviewer-order-identity', expiresIn: '5m' });
  eq('승인 서명의 판독 지문을 읽는다', id.readApprovalImageHash(sign({ purpose: 'reviewer_identity_approval', imageHash: 'H1' })), 'H1');
  eq('서명이 틀리거나 없으면 빈 값(던지지 않는다)', [id.readApprovalImageHash('x'), id.readApprovalImageHash(undefined), id.readApprovalImageHash(sign({ purpose: 'other', imageHash: 'H1' }))], ['', '', '']);
  const SR = read('server/src/routes/submit.routes.js');
  ok('제출: 부품의 지문 ≠ 승인 지문이면 부품을 버린다(종전 판정)', /partsStale = !!\(partsHash && approvedHash && partsHash !== approvedHash\)/.test(SR) && /partsStale \? null : cp\.recomputeFromBody\(b, stg\)/.test(SR));
});

console.log(`\ncapturePaymentCodexReview2: ${n} passed`);
if (failed.length) { console.log('\n실패 ' + failed.length + '묶음:\n' + failed.join('\n')); process.exit(1); }
