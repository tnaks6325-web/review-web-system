'use strict';

/**
 * capturePayment.service.js — 구매캡처 「결제금액」 규칙의 단일 출처 (사용자 확정 2026-12-07)
 *
 * ★ 정의: 작업의 결제금액 = 실제 청구금액 = **상품금액 + 배송비** (예 9,900 + 2,500 = 12,400).
 *   · 리뷰어 포인트·적립금·충전머니 사용은 **빼지 않는다**(최종 0원이어도 12,400).
 *   · 쿠폰·즉시할인은 작업 설정 「사전 협의 쿠폰 = 있음」일 때만 뺀다(없음·미설정은 안 뺌).
 *     ★ 예외(결정 554): 쿠폰을 뺀 금액이 그 공고의 금액과 **원 단위까지 같고** 빼기 전 금액은 공고 금액이 아니면 뺀다.
 *   · 작업 설정 「배송비 조건」(무료/유료[+금액])은 화면과 **대조**하고, 배송비 줄이 잘려 안 보일 때만 설정 금액으로 채운다.
 *
 * ★ AI 는 숫자를 고르지 않고 **읽기만** 한다(상품금액·배송비·쿠폰·포인트·최종결제). 계산은 이 파일(서버)이 한다.
 *   캐시에는 읽은 값(부품)만 두고, 계산은 호출마다 다시 한다(설정이 바뀌어도 캐시가 틀리지 않게).
 *
 * ★ fail 방향 = fail-open: 부품을 못 읽었거나 서로 안 맞으면(상품 + 배송 − 쿠폰 − 포인트 ≠ 최종결제) **옛 단일 값**(`price`)을 그대로 쓴다.
 *   (지금보다 나빠지지 않는다.) 설정과 화면이 어긋나도 막지 않는다 — 화면 금액을 쓰고 직원용 표시(flag `shipping_differs`)만 남긴다.
 *
 * 순수 함수만 둔다(DB·네트워크 없음) — 설정 조회는 `loadSettings` · 공고 금액 조회는 `loadNoticeAmounts`.
 */

/** ★ 판매가 할인(상품할인·즉시할인·판매가 할인 — 누구나 받는 가격)은 **항상 뺀다**(사용자 권장안 2026-12-07 · 확인 중).
 *   협의 쿠폰(쿠폰함·장바구니·첫구매 쿠폰 등 리뷰어가 가진 쿠폰)만 설정 「있음」일 때 뺀다. 확정이 뒤집히면 이 상수 하나만 바꾼다. */
const DEDUCT_INSTANT_DISCOUNT = true;

const SHIPPING_TYPES = new Set(['free', 'paid']);
const COUPON_VALUES = new Set(['none', 'has']);
const MAX_WON = 100000000;

const _str = (v) => (v == null ? '' : String(v));

/** 배송비 조건 — 'free' | 'paid' | ''(미설정). 모르는 값은 미설정(무료로 꾸미지 않는다). */
function normalizeShippingType(v) {
  const s = _str(v).trim().toLowerCase();
  return SHIPPING_TYPES.has(s) ? s : '';
}

/** 배송비 금액 — 0 이상 정수. 못 읽으면 null(0 으로 꾸미지 않는다). */
function normalizeShippingFee(v) {
  if (v == null || v === '') return null;
  const s = _str(v).replace(/[,\s원]/g, '');
  if (!/^\d{1,9}$/.test(s)) return null;
  const n = Number(s);
  return n >= 0 && n <= MAX_WON ? n : null;
}

/** 사전 협의 쿠폰 — 'has'(있음) | 'none'(없음) | ''(미설정). */
function normalizeAgreedCoupon(v) {
  const s = _str(v).trim().toLowerCase();
  return COUPON_VALUES.has(s) ? s : '';
}

/** DB 행(또는 요청 본문) → 설정. 금액은 유료일 때만 남긴다. */
function normalizeSettings(row) {
  const r = row || {};
  const shippingType = normalizeShippingType(r.shipping_fee_type !== undefined ? r.shipping_fee_type : r.shippingType);
  const rawFee = r.shipping_fee !== undefined ? r.shipping_fee : r.shippingFee;
  return {
    shippingType,
    shippingFee: shippingType === 'paid' ? normalizeShippingFee(rawFee) : null,
    agreedCoupon: normalizeAgreedCoupon(r.agreed_coupon !== undefined ? r.agreed_coupon : r.agreedCoupon),
  };
}

/** 직원용 표시에 쓰는 설정 라벨 — 'free' | 'paid:2500' | 'paid' | ''. */
function settingLabel(st) {
  const s = st || {};
  return s.shippingType === 'paid' && s.shippingFee ? 'paid:' + s.shippingFee : (s.shippingType || '');
}
/** 직원용 표시 한 건(captureFlags 에 넣는 모양 — 일반 제출·동시진행 묶음 제출이 같은 모양을 쓴다 · 문구는 trackB._captureCheckLabels). */
function shippingDiffersFlag({ setting, screen, paid }) {
  return { code: 'shipping_differs', setting: String(setting || ''), screen: screen == null ? 0 : Number(screen), paid: Number(paid) || 0 };
}

const EMPTY_SETTINGS = Object.freeze({ shippingType: '', shippingFee: null, agreedCoupon: '' });

/** 글자 → 원(정수). 빈 값·숫자 없음 = null · 0 은 0(무료 표기). */
function parseWon(v) {
  if (v == null) return null;
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 && v <= MAX_WON ? Math.trunc(v) : null;
  const s = _str(v).trim();
  if (!s) return null;
  if (/^(무료|무료배송|free)$/i.test(s)) return 0;
  const d = s.replace(/[^0-9]/g, '');
  if (!d) return null;
  const n = Number(d);
  return Number.isFinite(n) && n <= MAX_WON ? n : null;
}

/** AI 가 낸 payment 칸 → 숫자 부품(못 읽은 칸 = null). 모르는 모양 = 전부 null. */
function readParts(payment) {
  const p = payment && typeof payment === 'object' && !Array.isArray(payment) ? payment : {};
  return {
    itemAmount: parseWon(p.itemAmount),
    shippingFee: parseWon(p.shippingFee),
    instantDiscount: parseWon(p.instantDiscount),
    couponDiscount: parseWon(p.couponDiscount),
    unclassifiedDiscount: parseWon(p.unclassifiedDiscount),
    pointsUsed: parseWon(p.pointsUsed),
    finalPaid: parseWon(p.finalPaid),
  };
}

const _fmt = (n) => Number(n).toLocaleString('ko-KR');

/** 공고 금액 목록 → 양의 정수 집합(없음·모양이 다름 = 빈 집합 = 종전 판정). */
function _noticeSet(v) {
  return new Set((Array.isArray(v) ? v : []).filter((x) => Number.isInteger(x) && x > 0 && x <= MAX_WON));
}

/**
 * 결제금액 계산(순수).
 * @param {{price?:any, payment?:object}} raw  AI 가 읽은 값 — price = 옛 단일 값(화면의 총 결제금액/주문금액), payment = 부품
 * @param {object} [settings] normalizeSettings 결과(없음 = 미설정) · 선택 `noticeAmounts` = 이 공고의 금액들(결정 554)
 * @returns {{
 *   price: number|null,            // 계산 결과(없으면 옛 값 또는 null)
 *   legacy: number|null,           // 옛 단일 값
 *   source: 'parts'|'parts_unverified'|'legacy',
 *   reason: string,                // legacy 로 되돌린 이유('' | no_parts | parts_unreadable | parts_inconsistent | non_positive)
 *   itemAmount: number|null,       // 상품금액(부품을 쓴 경우)
 *   shippingScreen: number|null,   // 화면에서 읽은 배송비(null = 줄이 안 보임)
 *   shippingApplied: number,       // 결제금액에 더한 배송비
 *   shippingFromSetting: boolean,  // 배송비 줄이 안 보여 설정 금액을 더했는가
 *   shippingDerived: boolean,      // 배송비 줄을 못 읽었지만 최종결제 − 상품금액 차액으로 알아냈는가
 *   couponDeducted: number,        // 뺀 쿠폰 금액(협의 쿠폰 「있음」 또는 공고 금액 일치)
 *   couponMatchedNotice: boolean,  // 「있음」이 아닌데 쿠폰을 뺀 금액이 공고 금액과 같아서 뺐는가(결정 554)
 *   flags: string[]                // 직원용 표시 — 'shipping_differs'
 * }}
 */
function computeCapturePrice(raw, settings) {
  const st = settings || EMPTY_SETTINGS;
  const r = raw || {};
  const legacy = (() => { const n = parseWon(r.price); return n && n > 0 ? n : null; })();
  const out = {
    price: legacy, legacy, source: 'legacy', reason: '', itemAmount: null, shippingScreen: null,
    shippingApplied: 0, shippingFromSetting: false, shippingDerived: false, itemDerived: false, couponDeducted: 0, couponMatchedNotice: false, instantDeducted: 0, flags: [],
  };
  if (!r.payment || typeof r.payment !== 'object') { out.reason = 'no_parts'; return out; }
  const q = readParts(r.payment);

  const instant = q.instantDiscount || 0, coupon = q.couponDiscount || 0, points = q.pointsUsed || 0;
  const verified = q.finalPaid !== null;
  // 할인이 보이는데 판매가 할인인지 쿠폰인지 라벨로 구분이 안 되면 어느 쪽인지 모른다 → 옛 값(fail-open · 이유 기록).
  //   ★ 사용자 확정 2026-12-07: 구분 불가면 「최종결제 + (최종에서 빠진) 포인트 사용분」 — 할인은 이미 최종결제에 반영돼 있으니 쿠폰까지 뺀 값이 되지 않게 하는 안전한 옛 방식.
  //     최종결제가 안 보이거나 부품이 안 맞으면 옛 단일 값. 이유(reason = discount_unclassified)는 priceInfo 에 남는다.
  if ((q.unclassifiedDiscount || 0) > 0) {
    out.reason = 'discount_unclassified';
    if (verified && q.itemAmount > 0) {
      const base = q.itemAmount + (q.shippingFee || 0) - instant - coupon - q.unclassifiedDiscount;
      let p = null;
      if (q.finalPaid === base) p = q.finalPaid;
      else if (points > 0 && q.finalPaid === base - points) p = q.finalPaid + points;
      if (p > 0) return { ...out, price: p, source: 'final_based', shippingScreen: q.shippingFee };
    } else if (verified && !(q.itemAmount > 0) && q.finalPaid > 0) {
      return { ...out, price: q.finalPaid, source: 'final_based' };
    }
    return out;
  }
  const disc = instant + coupon;
  // 상품금액 줄을 못 읽었지만 최종결제가 보이면 거꾸로 알아낸다(최종 + 할인 − 배송비). 포인트는 결제수단이라 더하지 않는다.
  //   ★ Codex 리뷰(2026-12-08) — 포인트가 최종결제를 줄인 화면이면(최종 ≠ 포인트) 최종 = 상품+배송−할인−포인트 라서 위 식은 포인트만큼 상품을 **작게** 구한다.
  //     포인트가 있으면 어느 모양인지 모르므로 거꾸로 구하지 않고 옛 값을 유지한다(reason = parts_ambiguous). 포인트 전액 결제(포인트 == 최종)는 모양이 분명해 그대로 구한다.
  const pointsAmbiguous = points > 0 && q.finalPaid !== points;
  let itemDerived = false;
  if (!(q.itemAmount > 0) && verified && q.finalPaid > 0) {
    if (pointsAmbiguous) { out.reason = 'parts_ambiguous'; return out; }
    q.itemAmount = q.finalPaid + disc - (q.shippingFee || 0); itemDerived = q.itemAmount > 0;
  }
  if (!(q.itemAmount > 0)) { out.reason = 'parts_unreadable'; return out; }
  // 배송비 줄을 못 읽었는데(null) 최종결제가 「상품 − 할인」보다 **큰** 만큼은 상품 말고 더 낸 돈(= 배송비)이다 → 그 차액을 배송비로 본다.
  //   (판독 전후 시험: 올리브영 주문서에서 상품 15,130 · 최종 17,630 인데 배송비 줄을 못 읽은 장 — 차액 2,500 = 배송비.)
  //   차액이 0 이하면 건드리지 않는다(안 맞으면 아래 일관성 검사가 옛 값으로 되돌린다).
  let shippingDerived = false;
  //   ★ Codex 리뷰(2026-12-08) — 포인트가 최종결제를 줄였을 수 있다(최종 = 상품+배송−할인−포인트). 그러면 차액은 「배송비 − 포인트」라 배송비를 작게 구한다
  //     (상품 10,000 · 최종 10,500 · 포인트 2,000 → 차액 500 이 아니라 배송비 2,500). 두 모양(차액 · 차액+포인트) 중 **설정 배송비와 맞는 쪽 하나**만 받고,
  //     못 가리면 옛 값을 유지한다(reason = shipping_ambiguous).
  if (verified && q.shippingFee === null) {
    const gap = q.finalPaid - q.itemAmount + disc;
    if (gap > 0 && pointsAmbiguous) {
      const want = st.shippingType === 'paid' && st.shippingFee > 0 ? st.shippingFee : null;
      const pick = want === null ? [] : [gap, gap + points].filter((v) => v === want);
      if (pick.length !== 1) { out.reason = 'shipping_ambiguous'; return out; }
      q.shippingFee = pick[0]; shippingDerived = true;
    } else if (gap > 0) { q.shippingFee = gap; shippingDerived = true; }
  }
  if (verified) {
    // 상품 + 배송 − 할인 = 최종결제. 포인트는 「낸 방법」일 수도(최종 그대로) 「최종에서 빠진 것」일 수도 있어 두 모양 다 받는다.
    //   (전후 시험: 네이버·쿠팡에서 포인트 줄이 최종과 같은 금액으로 읽힌 장 — 포인트 전액 결제.) 안 맞으면 부품 어딘가를 잘못 읽은 것 → 옛 값.
    const base = q.itemAmount + (q.shippingFee || 0) - disc;
    if (q.finalPaid !== base && !(points > 0 && q.finalPaid === base - points)) { out.reason = 'parts_inconsistent'; return out; }
  } else if (legacy !== null) {
    // 화면이 잘려 최종결제를 못 읽은 경우: 옛 값이 부품으로 설명되지 않으면 믿지 않는다.
    const ship = q.shippingFee || 0;
    const ok = new Set([q.itemAmount, q.itemAmount + ship, q.itemAmount + ship - disc, q.itemAmount + ship - disc - points,
      q.itemAmount - disc, q.itemAmount - disc - points, q.itemAmount - points]);
    if (!ok.has(legacy)) { out.reason = 'parts_inconsistent'; return out; }
  }

  // ── 배송비: 화면 값이 기준, 줄이 안 보일 때(잘림)만 설정 금액 ──
  let applied = q.shippingFee === null ? 0 : q.shippingFee;
  let fromSetting = false;
  const flags = [];
  const shipVisible = q.shippingFee !== null || verified;   // 최종결제까지 보이는데 배송비 줄이 없으면 「배송비 0」으로 읽힌 화면
  if (st.shippingType === 'free') {
    if (applied > 0) flags.push('shipping_differs');
  } else if (st.shippingType === 'paid') {
    if (!shipVisible) {
      if (st.shippingFee > 0) { applied = st.shippingFee; fromSetting = true; }
    } else if (st.shippingFee !== null && applied !== st.shippingFee) {
      flags.push('shipping_differs');
    }
  }

  let couponDeducted = st.agreedCoupon === 'has' && coupon > 0 ? coupon : 0;   // 포인트는 어떤 경우에도 안 뺀다
  const instantDeducted = DEDUCT_INSTANT_DISCOUNT ? instant : 0;
  // 결정 554 — 공고 금액이 「쿠폰 적용 후 금액」인데 설정이 비어 있는 작업. 최종결제까지 확인된 화면에서, 빼기 전 금액은 공고 금액이 아니고
  //   뺀 금액은 공고 금액과 **정확히** 같을 때만 뺀다(근사치 금지 — 개인 쿠폰은 계속 안 뺀다).
  let couponMatchedNotice = false;
  if (st.agreedCoupon !== 'has' && coupon > 0 && verified) {
    const notice = _noticeSet(st.noticeAmounts);
    const before = q.itemAmount + applied - instantDeducted;
    if (!notice.has(before) && notice.has(before - coupon)) { couponDeducted = coupon; couponMatchedNotice = true; }
  }
  const deducted = couponDeducted + instantDeducted;
  const price = q.itemAmount + applied - deducted;
  if (!(price > 0)) { out.reason = 'non_positive'; return out; }
  return {
    // 거꾸로 구한 값(상품금액·배송비)이 들어간 계산은 「확인된 값(parts)」으로 표시하지 않는다(Codex 리뷰 2026-12-08)
    price, legacy, source: (shippingDerived || itemDerived) ? 'parts_derived' : (verified ? 'parts' : 'parts_unverified'), reason: '',
    // itemAmount = 비교용 상품금액(판매가 할인 · **협의 쿠폰 있음으로 뺀 쿠폰**까지 뺀 값 — 공고 금액은 쿠폰 적용 후 금액이므로 · Codex 리뷰 2026-12-08)
    itemAmount: q.itemAmount - instantDeducted - couponDeducted, shippingScreen: q.shippingFee, shippingApplied: applied,
    shippingSetting: settingLabel(st),
    shippingFromSetting: fromSetting, shippingDerived, itemDerived, couponDeducted, couponMatchedNotice, instantDeducted, flags,
  };
}

/**
 * 판독 결과(캐시에서 꺼낸 읽은 값 포함)에 계산을 붙인다 — 원본 객체는 바꾸지 않는다.
 * `price` 는 옛 단일 값과 같은 모양의 글자(「12,400」)로 돌려준다 — 화면·서명·금액 판정이 그대로 읽는다.
 * 새 값: priceLegacy(옛 단일 값) · priceInfo(계산 근거 — 안내 한 줄·직원 표시용) · payment(읽은 부품 숫자).
 */
function applyToExtracted(extracted, settings) {
  const e = extracted || {};
  const c = computeCapturePrice({ price: e.price, payment: e.payment }, settings);
  const parts = e.payment && typeof e.payment === 'object' ? readParts(e.payment) : null;
  const out = { ...e };
  out.priceLegacy = e.price == null ? '' : _str(e.price);
  if (c.source !== 'legacy') out.price = _fmt(c.price);
  out.priceInfo = {
    source: c.source, reason: c.reason, itemAmount: c.itemAmount, shippingScreen: c.shippingScreen,
    shippingApplied: c.shippingApplied, shippingSetting: c.shippingSetting || '', shippingFromSetting: c.shippingFromSetting, shippingDerived: c.shippingDerived, itemDerived: c.itemDerived, couponDeducted: c.couponDeducted, couponMatchedNotice: c.couponMatchedNotice, instantDeducted: c.instantDeducted, flags: c.flags,
  };
  if (parts) out.payment = parts;
  return out;
}

/**
 * 제출 때 서버가 같은 계산을 다시 한다(직원용 표시·금액 차이 판정의 「상품금액만」 값용).
 * 화면이 보낸 부품(JSON 글자 또는 객체)을 읽는다 — 못 읽으면 null(= 종전 동작).
 * ★ 화면이 보낸 값이라 믿는 용도가 아니다: 쓰임은 (가) 직원용 표시 한 줄 (나) 공고 금액이 상품가만인 작업의 오경고 방지뿐이다.
 */
function recomputeFromBody(body, settings) {
  const b = body || {};
  let blob = b.productCapturePayment;
  if (typeof blob === 'string') { try { blob = JSON.parse(blob); } catch (_) { blob = null; } }
  if (!blob || typeof blob !== 'object' || Array.isArray(blob)) return null;
  const c = computeCapturePrice({ price: blob.legacy, payment: blob.payment }, settings);
  return c.source === 'legacy' ? null : c;
}

/**
 * 제출 재계산에 쓸 설정(순수 · 결정 554) — 공고 금액은 **화면이 보낸 캡처 금액(productCapturePrice)이 공고 금액을 넣어 다시 계산한 값과 같을 때만** 태운다.
 * ★ 다르면 화면은 쿠폰 적용 전 금액을 채운 것이다(옛 화면은 공고를 알려 주지 않는다). 이때 상품금액만 낮춰 잡으면
 *   틀린 금액이 저장되면서 금액 차이 알림까지 꺼진다 → 받은 설정 그대로(= 종전 판정 · 알림 유지).
 */
function settingsForSubmit(body, settings, noticeAmounts) {
  if (!_noticeSet(noticeAmounts).size) return settings;
  const sent = parseWon((body || {}).productCapturePrice);
  if (sent === null) return settings;
  const withNotice = { ...(settings || EMPTY_SETTINGS), noticeAmounts };
  const c = recomputeFromBody(body, withNotice);
  return c && c.price === sent ? withNotice : settings;
}

/** 안내 한 줄(리뷰어 화면 · 자동채움 금액 칸 아래) — 부품으로 계산한 경우에만. 짧게(사용자 확정 2026-12-07 Q4). */
function reviewerNote(info) {
  if (!info || info.source === 'legacy') return '';
  const parts = [];
  if (info.source === 'final_based') return '할인 종류를 구분하기 어려워 최종 결제금액 기준이에요. 포인트로 낸 금액도 포함돼요.';
  if (info.shippingFromSetting) parts.push(`캡처에 배송비가 안 보여 작업 설정의 배송비 ${_fmt(info.shippingApplied)}원을 더했어요.`);
  else if (info.shippingApplied > 0) parts.push('배송비를 포함한 금액이에요.');
  else parts.push('상품금액 기준이에요(배송비 없음).');
  if (info.instantDeducted > 0) parts.push('판매가 할인은 뺀 금액이에요.');
  if (info.couponDeducted > 0) parts.push('협의된 쿠폰 할인은 뺐어요.');
  parts.push('포인트로 낸 금액도 포함돼요.');
  return parts.join(' ');
}

// ── 설정 조회 ──────────────────────────────────────────────────────────

let _pool = null;
function _db() { if (!_pool) _pool = require('../db/pool'); return _pool; }
function __setPoolForTest(p) { _pool = p || null; }

const SETTINGS_COLS = 'shipping_fee_type, shipping_fee, agreed_coupon';

/**
 * 이 작업(공고)의 결제금액 설정. 조회 실패·작업을 못 찾음 = 미설정(= 기본 규칙 · fail-open).
 * 공고 = 검증된 홀드의 공고 → 무시트 범위(campaign:<id>) → 작업표에 연결된 공고(설정이 있는 가장 최근 것)
 * — 필수 배송메세지 조회(requiredDeliveryMemo.requiredForSubmission)와 같은 순서.
 */
async function loadSettings({ holdCtx, campaignId, sheetId, tabName, db } = {}) {
  try {
    const d = db || _db();
    let cid = campaignId ? String(campaignId) : '';
    if (!cid && holdCtx && holdCtx.verified && holdCtx.campaignId) cid = String(holdCtx.campaignId);
    if (!cid) { const m = /^campaign:(.+)$/.exec(String(tabName || '')); if (m) cid = m[1]; }
    if (cid) {
      const { rows } = await d.query(`SELECT ${SETTINGS_COLS} FROM recruit_campaigns WHERE id = $1 LIMIT 1`, [cid]);
      return normalizeSettings(rows[0]);
    }
    if (!sheetId || !tabName) return { ...EMPTY_SETTINGS };
    const { rows } = await d.query(
      `SELECT rc.shipping_fee_type, rc.shipping_fee, rc.agreed_coupon
         FROM recruit_campaigns rc
         LEFT JOIN tab_configs tc ON tc.sheet_id = $1 AND tc.tab_name = $2
        WHERE rc.linked_sheet_id = $1
          AND (rc.linked_tab_name = $2 OR (COALESCE(tc.tab_gid, '') <> '' AND rc.linked_tab_gid = tc.tab_gid))
          AND (COALESCE(rc.shipping_fee_type, '') <> '' OR COALESCE(rc.agreed_coupon, '') <> '')
        ORDER BY rc.created_at DESC
        LIMIT 1`, [sheetId, tabName]);
    return normalizeSettings(rows[0]);
  } catch (e) {
    try { require('../utils/logger').logger.warn(`[capturePayment] 설정 조회 실패 — 미설정으로 판독: ${(e && e.message) || e}`); } catch (_) { /* 로그 실패는 무시 */ }
    return { ...EMPTY_SETTINGS };
  }
}

// ── 공고 금액 조회(결정 554) ───────────────────────────────────────────

const _warn = (msg, e) => { try { require('../utils/logger').logger.warn(`[capturePayment] ${msg}: ${(e && e.message) || e}`); } catch (_) { /* 로그 실패는 무시 */ } };

/** 공고 한 건의 금액들 — 삭제 안 된 옵션(마감 포함: 마감 전에 신청했을 수 있다) · 수량 단계 ·
 *  옵션이 없거나 금액이 0 인 옵션이 하나라도 있으면 공고 공통 1건 금액(`capturePriceCheck.loadExpected` 의 되돌림과 같게). */
async function _campaignAmounts(d, cid) {
  const opts = (await d.query(`SELECT pay_amount FROM campaign_options WHERE campaign_id = $1 AND COALESCE(status, 'active') <> 'deleted'`, [cid])).rows;
  const tiers = (await d.query('SELECT pay_amount FROM campaign_qty_tiers WHERE campaign_id = $1 AND pay_amount > 0', [cid])).rows;
  const out = [...opts, ...tiers].map((r) => Number(r.pay_amount));
  if (!opts.length || opts.some((r) => !(Number(r.pay_amount) > 0))) {
    const c = (await d.query(`SELECT work_detail->>'productLines' AS pl, work_detail->>'payAmount' AS pay FROM recruit_campaigns WHERE id = $1 LIMIT 1`, [cid])).rows[0];
    if (c) out.push(require('./capturePriceCheck.service').wholeCampaignPay(c.pl, c.pay));
  }
  return out;
}

/**
 * 이 작업의 공고 금액들(양의 정수 · 중복 없음). 던지지 않는다 — 실패·못 찾음 = [] (= 종전 판정).
 * 공고 찾는 순서는 `loadSettings` 와 같다(+ sheetId 의 campaign:<id>). 작업표 연결은 보관 안 된 공고를 최신순 5개까지 합친다.
 * 검증된 홀드가 있으면 고른 단계 금액과 신청 시각 금액(capturePriceCheck.loadExpected)도 더한다.
 */
async function loadNoticeAmounts({ holdCtx, campaignId, sheetId, tabName, db } = {}) {
  try {
    const d = db || _db();
    const held = holdCtx && holdCtx.verified ? holdCtx : null;
    let cid = campaignId ? String(campaignId) : '';
    if (!cid && held && held.campaignId) cid = String(held.campaignId);
    for (const v of [tabName, sheetId]) { if (!cid) { const m = /^campaign:(.+)$/.exec(String(v || '')); if (m) cid = m[1]; } }
    let ids = cid ? [cid] : [];
    if (!cid && sheetId && tabName) {
      ids = (await d.query(
        `SELECT rc.id
           FROM recruit_campaigns rc
           LEFT JOIN tab_configs tc ON tc.sheet_id = $1 AND tc.tab_name = $2
          WHERE rc.linked_sheet_id = $1
            AND (rc.linked_tab_name = $2 OR (COALESCE(tc.tab_gid, '') <> '' AND rc.linked_tab_gid = tc.tab_gid))
            AND rc.archived_at IS NULL
          ORDER BY rc.created_at DESC
          LIMIT 5`, [sheetId, tabName])).rows.map((r) => r.id);
    }
    const out = [];
    for (const id of ids) out.push(...await _campaignAmounts(d, id));
    if (held) {
      out.push(Number(held.qtyTierAmount));
      try {
        const ex = await require('./capturePriceCheck.service').loadExpected({ holdCtx: held, db: d });
        if (ex) out.push(ex.expected);
      } catch (e) { _warn('신청 시각 금액 조회 실패 — 나머지 공고 금액만 사용', e); }
    }
    return [..._noticeSet(out)];
  } catch (e) {
    _warn('공고 금액 조회 실패 — 쿠폰 대조 없이 판독', e);
    return [];
  }
}

module.exports = {
  settingsForSubmit, loadNoticeAmounts,
  DEDUCT_INSTANT_DISCOUNT,
  EMPTY_SETTINGS, settingLabel, shippingDiffersFlag, normalizeShippingType, normalizeShippingFee, normalizeAgreedCoupon, normalizeSettings,
  parseWon, readParts, computeCapturePrice, applyToExtracted, recomputeFromBody, reviewerNote, loadSettings, __setPoolForTest,
};
