'use strict';
/**
 * 구매캡처 결제금액 규칙(2026-12-07) — 상품금액 + 배송비 · 포인트 안 뺌 · 사전 협의 쿠폰 「있음」일 때만 쿠폰 차감 · 도로명 하나만.
 * 실제 SDK·네트워크·운영 데이터 없음(가짜 SDK·가짜 pool).
 *   [A] 순수 계산(capturePayment) — 기본 규칙 · 설정별 · fail-open(부품 못 읽음·안 맞음 → 옛 단일 값)
 *   [B] 판독(gemini) — 프롬프트 줄 · 캐시는 부품만(설정이 바뀌면 같은 사진도 다른 금액) · 도로명 하나만
 *   [C] 금액 차이 판정(결정 319) — 공고 금액이 상품가만인 작업에 오경고 없음 · 종전 판정 불변
 *   [D] 고른 상품·개수 확인 — 배송비가 우연히 다른 상품 가격이 돼도 묻지 않는다
 *   [E] 설정 조회·제출 재계산·직원용 표시 문구
 */
const assert = require('assert');
const path = require('path');
const cp = require('../src/services/capturePayment.service');

let n = 0;
const ok = (name, cond, extra) => { assert.ok(cond, name + (extra ? ' :: ' + extra : '')); n++; console.log('  ✓', name); };
const eq = (name, a, b) => { assert.deepStrictEqual(a, b, name); n++; console.log('  ✓', name); };

const P = (item, ship, coupon, points, fin) => ({ itemAmount: item, shippingFee: ship, couponDiscount: coupon, pointsUsed: points, finalPaid: fin });
const calc = (raw, st) => cp.computeCapturePrice(raw, cp.normalizeSettings(st || {}));

console.log('[A] 순수 계산');
{
  // 사용자 확정 예: 9,900 + 2,500 = 12,400
  let c = calc({ price: '9,900', payment: P('9,900', '2,500', '', '', '12,400') });
  eq('상품 9,900 + 배송비 2,500 = 12,400', [c.price, c.source, c.shippingApplied, c.flags], [12400, 'parts', 2500, []]);
  // 포인트는 빼지 않는다 — 최종 0원이어도 12,400
  c = calc({ price: '0', payment: P('12,400', '0', '', '12,400', '0') });
  eq('포인트로 전액 결제(최종 0원) = 상품금액 그대로', [c.price, c.source], [12400, 'parts']);
  c = calc({ price: '5,400', payment: P('9,900', '2,500', '', '7,000', '5,400') });
  eq('포인트 7,000원 사용해도 12,400 (포인트 안 뺌)', c.price, 12400);
  // 쿠폰: 설정 「있음」일 때만 뺀다
  const withCoupon = { price: '10,400', payment: P('9,900', '2,500', '2,000', '', '10,400') };
  eq('쿠폰 설정 미설정 → 안 뺌', calc(withCoupon).price, 12400);
  eq('쿠폰 설정 「없음」 → 안 뺌', calc(withCoupon, { agreed_coupon: 'none' }).price, 12400);
  c = calc(withCoupon, { agreed_coupon: 'has' });
  eq('쿠폰 설정 「있음」 → 쿠폰 2,000 차감 = 10,400', [c.price, c.couponDeducted], [10400, 2000]);
  c = calc({ price: '10,400', payment: P('9,900', '2,500', '', '', '12,400') }, { agreed_coupon: 'has' });
  eq('「있음」인데 화면에 쿠폰 줄이 없으면 안 뺌', [c.price, c.couponDeducted], [12400, 0]);
  c = calc({ price: '3,000', payment: P('9,900', '2,500', '2,000', '7,400', '3,000') }, { agreed_coupon: 'has' });
  eq('쿠폰만 빼고 포인트는 안 뺌(쿠폰 있음 + 포인트 사용)', c.price, 10400);

  // 배송비 설정과 화면
  c = calc({ price: '9,900', payment: P('9,900', '', '', '', '') }, { shipping_fee_type: 'paid', shipping_fee: 2500 });
  eq('유료 2,500 + 배송비 줄이 잘려 안 보임 → 설정 금액을 더함', [c.price, c.source, c.shippingFromSetting, c.flags], [12400, 'parts_unverified', true, []]);
  c = calc({ price: '9,900', payment: P('9,900', '', '', '', '') }, { shipping_fee_type: 'free' });
  eq('무료 + 배송비 안 보임 → 상품금액 그대로', [c.price, c.flags], [9900, []]);
  c = calc({ price: '9,900', payment: P('9,900', '', '', '', '') });
  eq('미설정 + 배송비 안 보임 → 상품금액만(지금과 같음)', [c.price, c.shippingFromSetting], [9900, false]);
  c = calc({ price: '12,400', payment: P('9,900', '2,500', '', '', '12,400') }, { shipping_fee_type: 'free' });
  eq('무료 설정인데 화면에 배송비 2,500 → 화면 금액 + 직원용 표시', [c.price, c.flags], [12400, ['shipping_differs']]);
  c = calc({ price: '12,900', payment: P('9,900', '3,000', '', '', '12,900') }, { shipping_fee_type: 'paid', shipping_fee: 2500 });
  eq('유료 2,500 설정인데 화면 배송비 3,000 → 화면 금액 + 직원용 표시', [c.price, c.flags], [12900, ['shipping_differs']]);
  c = calc({ price: '9,900', payment: P('9,900', '0', '', '', '9,900') }, { shipping_fee_type: 'paid', shipping_fee: 2500 });
  eq('유료 설정인데 화면은 무료(0) → 화면 금액 + 직원용 표시', [c.price, c.flags], [9900, ['shipping_differs']]);
  c = calc({ price: '12,400', payment: P('9,900', '2,500', '', '', '12,400') }, { shipping_fee_type: 'paid', shipping_fee: 2500 });
  eq('유료 2,500 = 화면 2,500 → 표시 없음', [c.price, c.flags], [12400, []]);
  c = calc({ price: '12,400', payment: P('9,900', '2,500', '', '', '12,400') }, { shipping_fee_type: 'paid' });
  eq('유료(금액 안 적음) → 화면 배송비를 그대로 쓴다 · 표시 없음', [c.price, c.flags], [12400, []]);
  c = calc({ price: '12,400', payment: P('9,900', '2,500', '', '', '12,400') }, { shipping_fee_type: 'free', shipping_fee: 2500 });
  eq('무료일 때 금액 칸 값은 버린다', cp.normalizeSettings({ shipping_fee_type: 'free', shipping_fee: 2500 }).shippingFee, null);

  // 배송비 줄을 못 읽었지만 최종결제가 상품보다 큰 만큼 = 배송비(판독 전후 시험에서 나온 모양)
  c = calc({ price: '17,630', payment: P('15,130', '', '', '', '17,630') });
  eq('배송비 줄을 못 읽음 + 최종결제 − 상품 = 2,500 → 배송비로 본다', [c.price, c.source, c.shippingApplied, c.shippingDerived], [17630, 'parts_derived', 2500, true]);
  c = calc({ price: '17,630', payment: P('17,800', '', '0', '0', '17,630') });
  eq('차액이 음수(상품 17,800 > 최종 17,630 · 쿠폰 0)는 건드리지 않고 옛 값(fail-open)', [c.source, c.reason, c.price], ['legacy', 'parts_inconsistent', 17630]);
  c = calc({ price: '12,000', payment: P('9,000', '', '1,000', '', '11,000') });
  eq('쿠폰이 보이는 장: 차액 = 최종 − 상품 + 쿠폰 = 3,000 → 배송비(쿠폰은 설정이 없으니 안 뺌)', [c.price, c.shippingApplied], [12000, 3000]);
  c = calc({ price: '9,900', payment: P('9,900', '0', '', '', '12,400') });
  eq('배송비를 0 으로 읽었는데 최종이 더 크면 서로 안 맞다 → 옛 값', [c.source, c.reason], ['legacy', 'parts_inconsistent']);
  // ── 판매가 할인(항상 뺌) vs 쿠폰(협의 「있음」일 때만) — 2026-12-07 권장안 ──
  const PI = (item, ship, instant, coupon, uncl, points, fin) => ({ itemAmount: item, shippingFee: ship, instantDiscount: instant, couponDiscount: coupon, unclassifiedDiscount: uncl, pointsUsed: points, finalPaid: fin });
  c = calc({ price: '199,000', payment: PI('249,000', '0', '50,000', '', '', '', '199,000') });
  eq('판매가 할인 50,000 은 설정과 무관하게 뺀다(249,000 → 199,000)', [c.price, c.source, c.instantDeducted], [199000, 'parts', 50000]);
  eq('판매가 할인 판매가(captureItemPrice 용 상품금액) = 199,000', c.itemAmount, 199000);
  c = calc({ price: '9,900', payment: PI('12,000', '2,500', '2,100', '1,000', '', '', '11,400') });
  eq('판매가 할인 + 쿠폰: 설정 미설정이면 쿠폰은 안 뺌 → 12,000 + 2,500 − 2,100 = 12,400', [c.price, c.couponDeducted], [12400, 0]);
  c = calc({ price: '9,900', payment: PI('12,000', '2,500', '2,100', '1,000', '', '', '11,400') }, { agreed_coupon: 'has' });
  eq('같은 장 + 쿠폰 「있음」 → 쿠폰 1,000 도 뺀다 = 11,400', [c.price, c.couponDeducted], [11400, 1000]);
  c = calc({ price: '12,900', payment: PI('25,000', '0', '', '12,100', '', '', '12,900') });
  eq('쿠폰만 있는 장 + 설정 없음 → 정가 그대로(쿠폰은 협의 없으면 안 뺌)', c.price, 25000);
  c = calc({ price: '12,900', payment: PI('25,000', '0', '', '', '12,100', '', '12,900') });
  eq('구분 불가 할인 → 「최종결제 기준」 안전한 옛 방식(12,900) · 이유 기록', [c.source, c.reason, c.price], ['final_based', 'discount_unclassified', 12900]);
  c = calc({ price: '7,000', payment: PI('25,000', '0', '', '', '12,100', '5,000', '7,900') });
  eq('구분 불가 + 포인트가 최종에서 빠진 모양 → 최종 + 포인트 사용분 = 12,900', [c.source, c.price], ['final_based', 12900]);
  c = calc({ price: '12,900', payment: PI('25,000', '0', '', '', '12,100', '', '') });
  eq('구분 불가 + 최종결제 안 보임 → 옛 단일 값(fail-open)', [c.source, c.reason, c.price], ['legacy', 'discount_unclassified', 12900]);
  // 포인트 = 결제수단(최종 그대로) 또는 최종에서 빠진 것 — 둘 다 일관
  c = calc({ price: '11,790', payment: PI('9,750', '3,000', '960', '', '', '11,790', '11,790') });
  eq('포인트 전액 결제(포인트 == 최종 == 상품+배송−할인): 9,750+3,000−960 = 11,790', [c.source, c.price], ['parts', 11790]);
  c = calc({ price: '15,900', payment: PI('15,900', '0', '', '', '', '5,401', '15,900') });
  eq('포인트 줄이 있어도 최종 = 상품이면 포인트는 결제수단 — 15,900', [c.source, c.price], ['parts', 15900]);
  c = calc({ price: '10,499', payment: PI('15,900', '0', '', '', '', '5,401', '10,499') });
  eq('포인트가 최종에서 빠진 모양(15,900 − 5,401 = 10,499)도 일관 → 포인트는 안 뺌 = 15,900', [c.source, c.price], ['parts', 15900]);
  // 상품금액 줄이 없고 최종만 보이면 거꾸로
  c = calc({ price: '44,800', payment: PI('', '4,000', '', '', '', '', '44,800') });
  eq('상품금액을 못 읽음 + 배송비·최종 있음 → 최종 + 할인 − 배송비 로 상품금액을 알아낸다', [c.source, c.price, c.itemDerived], ['parts_derived', 44800, true]);
  // fail-open: 옛 단일 값
  c = calc({ price: '12,400' });
  eq('부품 없음(옛 캐시·모델이 못 따름) → 옛 단일 값', [c.price, c.source, c.reason], [12400, 'legacy', 'no_parts']);
  c = calc({ price: '12,400', payment: P('', '', '', '', '') });
  eq('상품금액을 못 읽음 → 옛 단일 값', [c.price, c.source, c.reason], [12400, 'legacy', 'parts_unreadable']);
  c = calc({ price: '12,400', payment: P('9,900', '2,500', '', '', '15,000') });
  eq('상품 + 배송 ≠ 최종결제(어딘가 잘못 읽음) → 옛 단일 값', [c.price, c.source, c.reason], [12400, 'legacy', 'parts_inconsistent']);
  c = calc({ price: '30,000', payment: P('9,900', '2,500', '', '', '') });
  eq('최종결제 없음 + 옛 값이 부품으로 설명 안 됨 → 옛 단일 값', [c.source, c.reason], ['legacy', 'parts_inconsistent']);
  c = calc({ price: '', payment: P('', '', '', '', '') });
  eq('아무것도 못 읽음 → price null', c.price, null);
  c = calc({ price: '7,000', payment: P('1,000', '', '3,000', '', '') }, { agreed_coupon: 'has' });
  ok('쿠폰이 상품금액보다 커서 0 이하가 되면 옛 값(꾸며내지 않는다)', c.source === 'legacy' || c.price > 0);
  c = calc(null); eq('입력이 null 이어도 던지지 않는다', c.price, null);

  // 정규화
  eq('설정 정규화: 모르는 값 = 미설정(무료로 꾸미지 않는다)', cp.normalizeSettings({ shipping_fee_type: '무료', agreed_coupon: '있음' }), { shippingType: '', shippingFee: null, agreedCoupon: '' });
  eq('설정 정규화: 금액은 유료일 때만', cp.normalizeSettings({ shipping_fee_type: 'paid', shipping_fee: '2,500' }).shippingFee, 2500);
  eq('금액 칸 TEXT(\'\')도 읽는다', cp.normalizeSettings({ shipping_fee_type: 'paid', shipping_fee: '' }).shippingFee, null);
  eq('parseWon: 무료 = 0 · 빈 값 = null', [cp.parseWon('무료'), cp.parseWon(''), cp.parseWon('0원'), cp.parseWon('12,400원')], [0, null, 0, 12400]);

  // applyToExtracted — 옛 모양 유지
  const ex = cp.applyToExtracted({ ok: true, price: '9,900', orderNumber: 'X1', payment: P('9,900', '2,500', '', '', '12,400') }, cp.EMPTY_SETTINGS);
  eq('applyToExtracted: price 는 옛 단일 값과 같은 모양(「12,400」) · 옛 값은 priceLegacy', [ex.price, ex.priceLegacy, ex.priceInfo.itemAmount], ['12,400', '9,900', 9900]);
  const legacyOnly = cp.applyToExtracted({ ok: true, price: '9,900' }, cp.EMPTY_SETTINGS);
  eq('부품이 없으면 price 글자를 한 글자도 안 바꾼다', legacyOnly.price, '9,900');
  const src = { ok: true, price: '9,900', payment: P('9,900', '2,500', '', '', '12,400') };
  cp.applyToExtracted(src, cp.EMPTY_SETTINGS);
  eq('원본(캐시) 객체는 안 바뀐다', src.price, '9,900');

  // 안내 한 줄
  ok('안내: 배송비 포함 · 포인트 포함', /^배송비를 포함한 금액이에요\. 포인트로 낸 금액도 포함돼요\.$/.test(cp.reviewerNote(ex.priceInfo)), cp.reviewerNote(ex.priceInfo));
  eq('안내: 옛 단일 값이면 줄 없음', cp.reviewerNote(legacyOnly.priceInfo), '');
  const fromSet = cp.applyToExtracted({ price: '9,900', payment: P('9,900', '', '', '', '') }, cp.normalizeSettings({ shipping_fee_type: 'paid', shipping_fee: 2500 }));
  ok('안내: 설정 금액을 더했으면 그 사실을 말한다', /작업 설정의 배송비 2,500원을 더했어요/.test(cp.reviewerNote(fromSet.priceInfo)));
}

console.log('[E] 제출 재계산 · 설정 조회');
{
  const body = { productCapturePayment: JSON.stringify({ legacy: '9,900', payment: P('9,900', '2,500', '', '', '12,400') }) };
  const rc = cp.recomputeFromBody(body, cp.normalizeSettings({ shipping_fee_type: 'free' }));
  eq('재계산: 상품금액(배송비 뺀 값) · 직원용 표시', [rc.itemAmount, rc.flags], [9900, ['shipping_differs']]);
  eq('재계산: 깨진 글자·없음 = null(종전 판정)', [cp.recomputeFromBody({ productCapturePayment: '{깨짐' }, {}), cp.recomputeFromBody({}, {}), cp.recomputeFromBody({ productCapturePayment: '[]' }, {})], [null, null, null]);
  eq('재계산: 부품을 못 쓰는 값(옛 값으로 되돌림) = null', cp.recomputeFromBody({ productCapturePayment: JSON.stringify({ legacy: '1', payment: P('', '', '', '', '') }) }, {}), null);
}
(async () => {
  const asked = [];
  const mk = (rows) => ({ query: async (sql, params) => { asked.push({ sql, params }); if (rows instanceof Error) throw rows; return { rows }; } });
  let s = await cp.loadSettings({ campaignId: 'c1', db: mk([{ shipping_fee_type: 'paid', shipping_fee: '2500', agreed_coupon: 'has' }]) });
  eq('설정 조회: 공고 id', s, { shippingType: 'paid', shippingFee: 2500, agreedCoupon: 'has' });
  s = await cp.loadSettings({ tabName: 'campaign:abc', db: mk([{ shipping_fee_type: 'free', shipping_fee: '', agreed_coupon: '' }]) });
  eq('설정 조회: 무시트 범위(campaign:<id>)', [s.shippingType, asked[asked.length - 1].params], ['free', ['abc']]);
  s = await cp.loadSettings({ sheetId: 'S', tabName: 'T', db: mk([]) });
  eq('설정 조회: 연결 작업표 · 공고 없음 = 미설정', s, cp.EMPTY_SETTINGS);
  s = await cp.loadSettings({ campaignId: 'c1', db: mk(new Error('db down')) });
  eq('설정 조회 실패 = 미설정(fail-open · 판독을 막지 않는다)', s, cp.EMPTY_SETTINGS);
  s = await cp.loadSettings({ db: mk([]) });
  eq('작업 좌표 없음 = 미설정', s, cp.EMPTY_SETTINGS);

  console.log('[B] 판독(gemini)');
  const SDK = require.resolve('@google/generative-ai');
  const SVC = path.join(__dirname, '../src/services/gemini.service.js');
  const load = (replies) => {
    const calls = [];
    delete require.cache[SVC];
    require.cache[SDK] = { id: SDK, filename: SDK, loaded: true, exports: { GoogleGenerativeAI: class {
      getGenerativeModel() { return { generateContent: async (req) => { calls.push(req); const r = replies.shift(); if (r instanceof Error) throw r; return { response: { text: () => JSON.stringify(r) } }; } }; }
    } } };
    for (const k of ['GEMINI_MODEL', 'GEMINI_API_KEY', 'GEMINI_API_KEYS']) delete process.env[k];
    process.env.GEMINI_API_KEY = 'k';
    return { svc: require(SVC), calls };
  };
  const BASE = { orderNumber: '2026113012345678', recipient: '홍길동', phone: '010-1234-5678', address: '서울 중구 세종대로 1', price: '9,900',
    orderer: '', productName: '상품', productOption: '', orderDate: '2026.11.30', store: '올리브영', deliveryMemo: '',
    payment: P('9,900', '2,500', '', '', '12,400') };
  const IMG = Buffer.from('fake image ' + Math.random()).toString('base64');
  {
    const { svc, calls } = load([BASE]);
    const g = svc._test;
    ok('캐시 접두 extract9', g.EXTRACT_CACHE_VERSION === 'extract9');
    ok('프롬프트: 나눠 읽기 칸 5개', ['itemAmount', 'shippingFee', 'instantDiscount', 'couponDiscount', 'unclassifiedDiscount', 'pointsUsed', 'finalPaid'].every(k => g.EXTRACT_PROMPT.includes(k)));
    ok('프롬프트: 읽기만 · 계산은 서버', /그대로 옮기기만/.test(g.EXTRACT_PROMPT) && /서버가 계산/.test(g.EXTRACT_PROMPT));
    ok('프롬프트: 도로명 하나만 · 지번만 있으면 그대로(변환 금지)', /도로명 주소 하나만/.test(g.EXTRACT_PROMPT) && /도로명으로 바꾸거나 추정하지 말 것/.test(g.EXTRACT_PROMPT));
    ok('프롬프트: 옛 단일 값 price 규칙은 그대로(되돌림 근거)', /실제 "총 결제금액" 또는 "주문금액"을 우선할 것/.test(g.EXTRACT_PROMPT));
    const r = await svc.extractOrderFromImage(IMG, 'image/png');
    eq('판독 → 기본 규칙(미설정): 12,400', [r.price, r.priceLegacy, r.priceInfo.source], ['12,400', '9,900', 'parts']);
    ok('payment 부품이 응답에 실린다(숫자)', r.payment && r.payment.itemAmount === 9900 && r.payment.shippingFee === 2500);
    // 같은 사진 → 캐시 HIT 이지만 설정이 다르면 다른 금액(캐시에는 부품만)
    const r2 = await svc.extractOrderFromImage(IMG, 'image/png', { paymentSettings: cp.normalizeSettings({ shipping_fee_type: 'free' }) });
    eq('캐시 HIT + 설정 「무료」 → 금액은 화면 그대로 + 표시', [calls.length, r2.cached === true, r2.price, r2.priceInfo.flags], [1, true, '12,400', ['shipping_differs']]);
    const r3 = await svc.extractOrderFromImage(IMG, 'image/png');
    eq('설정이 바뀌어도 캐시 값이 안 오염된다(미설정으로 다시 = 같은 값)', [r3.price, r3.priceInfo.flags], ['12,400', []]);
  }
  {
    // 도로명·지번이 한 줄로 붙어 온 판독 → 도로명만
    const { svc } = load([{ ...BASE, address: '도로명 : 서울시 강남구 테헤란로 1 101동 202호 지 번 : 서울시 강남구 역삼동 1 101동 202호' }]);
    const r = await svc.extractOrderFromImage(IMG + 'a', 'image/png');
    eq('도로명·지번이 둘 다 → 도로명 하나만(건물 동·호 포함)', r.address, '서울시 강남구 테헤란로 1 101동 202호');
  }
  {
    const { svc } = load([{ ...BASE, address: '서울시 강남구 테헤란로 1', price: '12,400', payment: undefined }]);
    const r = await svc.extractOrderFromImage(IMG + 'b', 'image/png');
    eq('모델이 부품을 안 내면(옛 모양) → 옛 단일 값 그대로', [r.price, r.priceInfo.source, r.priceInfo.reason], ['12,400', 'legacy', 'no_parts']);
    eq('주소 한 줄은 그대로', r.address, '서울시 강남구 테헤란로 1');
  }
  {
    const g = load([BASE]).svc._test;
    eq('지번만 보이면 그대로(변환·추정 없음)', g._roadAddressOnly('서울시 강남구 역삼동 1'), '서울시 강남구 역삼동 1');
    eq('가림(*)·호 보존', g._roadAddressOnly('도로명 : 서울 **구 ***로 *** 101동 ***호 지번 : 서울 **구 **동 ***'), '서울 **구 ***로 *** 101동 ***호');
    eq('한쪽 라벨만 붙어 오면 라벨만 뗀다', g._roadAddressOnly('지 번 : 서울시 강남구 역삼동 1'), '서울시 강남구 역삼동 1');
    ok('도로명 칸이 비어 있으면 빈 주소를 만들지 않는다(fail-open)', g._roadAddressOnly('도로명 : 지번 : 서울 1').includes('서울 1'));
  }

  console.log('[C] 금액 차이 판정(결정 319)');
  const cpc = require('../src/services/capturePriceCheck.service');
  {
    const db = (pay, channel = '올리브영') => ({ query: async () => ({ rows: [{ channel, pl: `상품 결제금액 ${pay}원`, pay: String(pay) }] }) });
    const hold = { verified: true, campaignId: 'c1', applicationId: 1 };
    // 공고 9,900(상품가만) · 캡처 상품 9,900 + 배송비 2,500 = 12,400 → 종전엔 9,900 이라 통과, 이제 12,400 이라 알림이 날 자리
    let d = await cpc.decideAtSubmit({ holdCtx: hold, capturePrice: '12,400', typedPrice: '12,400', db: db(9900) });
    eq('공고가 상품가만(9,900)인 작업 + 배송비 포함 12,400 + 상품금액 정보 없음 = 종전 판정(알림)', d.action, 'warn');
    d = await cpc.decideAtSubmit({ holdCtx: hold, capturePrice: '12,400', captureItemPrice: 9900, typedPrice: '12,400', db: db(9900) });
    eq('같은 상황 + 캡처 상품금액 9,900 = 공고 금액 → 알림 없음', [d.action, d.itemMatch], ['none', true]);
    d = await cpc.decideAtSubmit({ holdCtx: hold, capturePrice: '12,400', captureItemPrice: 9900, typedPrice: '12,400', db: db(12400) });
    eq('공고가 배송비 포함(12,400)이면 캡처 12,400 과 같아 통과(종전 11/05 개정과 같은 결과)', d.action, 'none');
    d = await cpc.decideAtSubmit({ holdCtx: hold, capturePrice: '43,000', captureItemPrice: 41000, typedPrice: '43,000', db: db(25000, '쿠팡') });
    eq('쿠팡 43,000(상품 41,000) vs 공고 25,000 → 여전히 막는다(상품금액 정보가 우회로가 되지 않는다)', d.action, 'block');
    d = await cpc.decideAtSubmit({ holdCtx: hold, capturePrice: '16,000', captureItemPrice: 13000, typedPrice: '16,000', db: db(9900) });
    eq('상품금액도 공고와 3,100원 이상 다르면 종전대로 알림', d.action, 'warn');
    ok('itemMatchesExpected: 빈 값·0 은 아니다', !cpc.itemMatchesExpected('', 9900) && !cpc.itemMatchesExpected(0, 9900) && cpc.itemMatchesExpected(9500, 9900));
    const dual = cpc.decideForExpected({ channel: '올리브영', expected: 9900, capturePrice: '12,400', captureItemPrice: 9900, typedPrice: '12,400' });
    eq('동시진행 판정도 같은 규칙(decideForExpected)', dual.action, 'none');
  }

  console.log('[D] 고른 상품·개수 확인');
  const pv = require('../src/services/productMismatchVerify.service');
  {
    // 상품 A 9,900 · 상품 B 12,400 인 공고(둘 다 상품가만). A 를 사서 배송비 2,500 포함 12,400 이 읽혔다 → 종전 로직이면 「B 가격」 근거
    const opts = [{ opt_key: 'A', pay_amount: 9900 }, { opt_key: 'B', pay_amount: 12400 }];
    ok('종전: 12,400 은 B 가격으로 읽힌다(근거 있음)', !!pv.priceOtherOption(opts, 'A', '12,400'));
    ok('새 정보: 캡처 상품금액 9,900 = 고른 A 가격이면 근거가 아니다', pv.priceOtherOption(opts, 'A', '12,400', null, 0, '9,900') === null);
    ok('새 정보가 있어도 상품금액이 A 가 아니면 종전 판정 그대로', !!pv.priceOtherOption(opts, 'A', '12,400', null, 0, '11,000'));
    ok('진짜 다른 상품(B 를 사서 12,400, 상품금액 12,400)은 그대로 묻는다', !!pv.priceOtherOption(opts, 'A', '12,400', null, 0, '12,400'));
  }

  console.log('[F] 화면 · 배선(vm 실행 + 정적)');
  {
    const fs = require('fs'); const vm = require('vm');
    const ROOT = path.join(__dirname, '../..');
    const SA = fs.readFileSync(path.join(ROOT, 'frontend/js/search-app.js'), 'utf8');
    const fnSrc = (src, name) => { const i = src.indexOf('function ' + name + '('); assert.ok(i >= 0, name); let d = 0, j = src.indexOf('{', i); for (let k = j; k < src.length; k++) { if (src[k] === '{') d++; else if (src[k] === '}' && --d === 0) return src.slice(i, k + 1); } };
    // 안내 줄: 금액 칸 바로 아래에 붙고 · 빈 값이면 지운다 · 같은 칸에 두 줄이 생기지 않는다
    const nodes = {}; const mkEl = (id) => ({ id, className: '', textContent: '', removed: false, remove() { this.removed = true; delete nodes[this.id]; }, parentElement: null });
    const host = { insertAdjacentElement(pos, el) { assert.equal(pos, 'afterend'); nodes[el.id] = el; return el; } };
    const priceEl = Object.assign(mkEl('c1_price'), { parentElement: host });
    nodes.c1_price = priceEl;
    const ctx = { document: { getElementById: id => nodes[id] || null, createElement: () => mkEl('') } };
    vm.runInNewContext(fnSrc(SA, '_setPriceNote') + ';this._setPriceNote=_setPriceNote', ctx);
    ctx._setPriceNote('c1', '배송비를 포함한 금액이에요. 포인트로 낸 금액도 포함돼요.');
    ok('안내 줄이 금액 칸 아래에 생긴다', nodes.c1_priceNote && nodes.c1_priceNote.textContent.startsWith('배송비를 포함한 금액이에요') && nodes.c1_priceNote.className === 'of-price-note');
    const first = nodes.c1_priceNote; ctx._setPriceNote('c1', '다른 문구');
    ok('다시 불러도 한 줄만(재사용)', nodes.c1_priceNote === first && first.textContent === '다른 문구');
    ctx._setPriceNote('c1', ''); ok('빈 값이면 줄을 지운다', !nodes.c1_priceNote);
    ctx._setPriceNote('nope', 'x'); ok('금액 칸이 없으면 조용히 건너뛴다(던지지 않는다)', true);
    ok('안내 줄은 ↗ 아이콘·이니셜 동그라미를 쓰지 않는다', !/↗|↖/.test(fnSrc(SA, '_setPriceNote')));
    const css = fs.readFileSync(path.join(ROOT, 'frontend/css/search.css'), 'utf8');
    ok('CSS 가 있다(of-price-note · 작은 글씨 · 외부 리소스 0)', /\.of-price-note\s*\{[^}]+\}/.test(css) && !/url\(\s*['"]?https?:/.test(css.match(/\.of-price-note\s*\{[^}]+\}/)[0]));
    // 배선: 판독 요청에 작업 좌표 · 제출에 부품 · 서버가 같은 계산
    const MO = fs.readFileSync(path.join(ROOT, 'frontend/js/manual-order.js'), 'utf8');
    ok('판독 요청이 작업 좌표(sheetId·tabName)를 보낸다', /sheetId/.test(MO.slice(MO.indexOf('image-extract') - 600, MO.indexOf('image-extract') + 600)) || /sheetId[\s\S]{0,200}tabName/.test(MO));
    ok('제출: 부품이 없으면 키를 싣지 않는다(종전 payload 바이트 동일)', /\.\.\.\(\(\(bh \|\| \(_EMBED_CTX && _EMBED_CTX\.app\)\) && o\.productCapturePaymentRaw\) \? \{ productCapturePayment: o\.productCapturePaymentRaw \} : \{\}\)/.test(SA));
    const SR = fs.readFileSync(path.join(ROOT, 'server/src/routes/submit.routes.js'), 'utf8');
    ok('서버는 화면이 보낸 금액을 믿지 않고 같은 계산(capturePayment)으로 다시 돌린다', /cp\.recomputeFromBody\(b, stg\)/.test(SR) && /cp\.loadSettings\(\{ holdCtx/.test(SR));
    ok('직원용 표시 = 기존 captureFlags 관용(새 판정 사본 없음)', /captureFlags\.push\(require\('\.\.\/services\/capturePayment\.service'\)\.shippingDiffersFlag\(shippingDiffers\)\)/.test(SR));
    // 입금 계산 경로는 바꾸지 않는다
    for (const f of ['server/src/services/payment.service.js', 'server/src/services/depositCalc.service.js']) {
      if (fs.existsSync(path.join(ROOT, f))) ok(f + ' 는 새 규칙을 모른다(입금 = 제출값 그대로)', !/capturePayment|shipping_fee|agreed_coupon/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
    }
    // 공고 창 payload 조각
    const IR = fs.readFileSync(path.join(ROOT, 'frontend/js/index-recruit.js'), 'utf8');
    const els = { rf_shipping_fee_type: { value: 'paid' }, rf_shipping_fee: { value: '2,500원' }, rf_agreed_coupon: { value: 'has' } };
    const c2 = { document: { getElementById: id => els[id] || null } };
    vm.runInNewContext(fnSrc(IR, 'rfShippingCouponPayload') + ';this.f=rfShippingCouponPayload', c2);
    eq('공고 창 저장: 유료 + 숫자만 + 쿠폰 있음', JSON.parse(JSON.stringify(c2.f())), { shipping_fee_type: 'paid', shipping_fee: '2500', agreed_coupon: 'has' });
    els.rf_shipping_fee_type.value = 'free'; els.rf_agreed_coupon.value = '이상한값';
    eq('무료면 금액은 빈 값 · 모르는 쿠폰 값 = 미설정', JSON.parse(JSON.stringify(c2.f())), { shipping_fee_type: 'free', shipping_fee: '', agreed_coupon: '' });
    delete els.rf_shipping_fee_type; delete els.rf_agreed_coupon;
    eq('칸이 없는 화면(옛 화면)은 아무것도 안 보낸다(= 유지)', JSON.parse(JSON.stringify(c2.f())), {});
  }
  console.log(`\ncapturePayment: ${n} passed`);
})().catch(e => { console.error(e); process.exit(1); });
