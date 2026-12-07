/**
 * orderToCampaignProjection — 작업오더의 공유 칸이 **모집공고에서는 어떤 값이어야 하는가**(결정 275).
 *
 * ★★ 변환 규칙은 새로 만들지 않는다 — 발행 프리필 `_woCampaignPrefill`(화면 원본을 글자 그대로 옮긴
 *    `woCampaignPrefill.generated.js`)을 그대로 돌린다. 발행할 때 공고가 받는 값 = 동기화가 기대하는 값.
 * ★ 공고 쪽 값은 공고 행·옵션 행에서 같은 모양으로 읽어 칸별로 비교한다.
 *   `fill` = 오더가 비어 있고 공고만 값이 있음(공고 창·상품정보 수집이 채운 것 — 충돌 아님)
 *   `diff` = 둘 다 값이 있는데 다름
 * ★ 비교만 한다 — 아무것도 쓰지 않는다.
 */
'use strict';

const { _woCampaignPrefill } = require('./woCampaignPrefill.generated');
const { CANON } = require('./sharedFields');
const { canonGuide, imageKey } = require('./guideCanon');
const { unitInflowType, effectiveInflow } = require('./unitInflow');
const { normalizeDualChannelProduct } = require('./dualChannel');

function _jsonArr(v) {
  if (v == null || v === '') return [];
  try { const a = typeof v === 'string' ? JSON.parse(v) : v; return Array.isArray(a) ? a : []; } catch (_) { return []; }
}

const _s = (v) => (v == null ? '' : String(v)).trim();
/** 필수 배송메세지(결정 260·287) — 저장 규칙과 같은 정규화(공백 하나로·30자). 단일 출처 = requiredDeliveryMemo.normalizeRequired. */
const _memo = (v) => require('../services/requiredDeliveryMemo.service').normalizeRequired(v);

function _mix(v) { return CANON.reviewTypeMix(v); }

/** 구매캡처 결제금액 규칙(2026-12-07) — 배송비 조건·금액·사전 협의 쿠폰. 오더·공고 행 모두 같은 칸 이름 · 정규화 단일 출처 = capturePayment. */
function _shipCoupon(row) {
  const s = require('../services/capturePayment.service').normalizeSettings(row || {});
  return { shipping_fee_type: s.shippingType, shipping_fee: s.shippingFee == null ? '' : String(s.shippingFee), agreed_coupon: s.agreedCoupon };
}


function _optionShape(r, summaryInflow = '') {
  const unitKind = _s(r.unitKind) || 'option';
  // ★ 6단계·D4: 선택지 가이드는 글자 모양이 아니라 {글·사진 자리, 사진(파일 id)} 로 비교한다 — 서버 투영(주소 줄 자리 <img> + 사진 목록)과
  //   공고 창 저장(자리 <img> + 끝에 <img> + 사진 목록)은 리뷰어에게 똑같이 보인다(`utils/guideCanon`). 글은 자리 표시가 든 비교용 글(view).
  const g = canonGuide(r.inflowGuideHtml, Array.isArray(r.inflowGuideImages) ? r.inflowGuideImages : _jsonArr(r.inflowGuideImages));
  // ★ 상품 단위 줄(옵션 없는 상품)은 공고가 opt_key 에 상품명을 넣어 저장한다(발행 폼 규칙) —
  //   비교 열쇠는 상품명 하나로 맞춘다. 안 맞추면 같은 줄이 "있음/없음" 두 줄로 갈린다(운영 대조 실측).
  const optKey = unitKind === 'product' ? '' : _s(r.optKey);
  return {
    key: `${_s(r.productName)}|${optKey}`,
    name: `${_s(r.productName)}${optKey ? ' / ' + optKey : ''}`,
    unit_kind: unitKind,
    option_url: _s(r.optionUrl),
    // 결정 277 — 그 줄이 속한 상품의 메인 주소. 공고 쪽이 비어 있으면(198 이전 줄 · 옛 화면) "모름" 이라 비교하지 않는다(compareOrderCampaign).
    product_url: _s(r.productUrl),
    pay_amount: CANON.int(r.payAmount),
    recruit_total: CANON.int(r.recruitTotal),
    daily_limit: CANON.int(r.dailyLimit),
    review_type_mix: _mix(r.reviewTypeMix),
    inflow_guide_html: g.view,
    inflow_guide_images: g.images.map(imageKey).join(','),
    // 7단계-④ — 마감(참여자가 있어 지우지 않고 닫은 선택지). 오더는 그 줄에 closed:true, 공고는 status='closed'.
    status: r.closed === true || String(r.status || '') === 'closed' ? 'closed' : 'active',
    // ★ 결정 333 — 그 줄이 실제로 쓰는 유입방식(줄 값 → 없으면 오더·공고 전체 값). 비교는 한쪽이라도 줄 값이 있을 때만(`inflow_explicit`)
    //   — 전체 값만 다른 기존 작업이 줄마다 "다름" 으로 쏟아지지 않게(전체 값 차이는 이 비교의 대상이 아니다 · 종전 그대로).
    inflow_type: effectiveInflow(r.inflowType, summaryInflow),
    inflow_explicit: !!unitInflowType(r.inflowType),
  };
}

/**
 * 7단계-④ — 오더 상품 구성의 선택지 줄마다 마감 여부(발행 프리필 `_woOptionRows` 와 **같은 순서** — 상품 차례, 옵션 차례,
 * 옵션 없는 상품은 이름이 있을 때만 한 줄). 프리필은 마감을 모르므로 같은 순서로 짝지어 붙인다.
 */
function unitClosedFlags(productOptionsJson) {
  let arr = null;
  try { const p = typeof productOptionsJson === 'string' ? JSON.parse(productOptionsJson || '[]') : productOptionsJson; if (Array.isArray(p)) arr = p; } catch (_) { /* 없음 */ }
  const out = [];
  for (const prod of arr || []) {
    if (!prod || typeof prod !== 'object') continue;
    const opts = Array.isArray(prod.options) ? prod.options : [];
    if (opts.length) for (const op of opts) out.push(!!(op && op.closed === true));
    else if (String(prod.name || '').replace(/\|/g, '').trim()) out.push(prod.closed === true);
  }
  return out;
}

/** 작업오더 → 공고에 기대되는 공유 값. */
function projectOrderToCampaign(order) {
  // ★ 화면은 API 응답(JSON)을 받는다 — DB 행의 Date 등은 같은 직렬화를 거쳐야 같은 입력이 된다.
  const p = _woCampaignPrefill(JSON.parse(JSON.stringify(order || {})));
  return {
    time_range: CANON.time(p.time_range),
    review_fee: CANON.int(p.review_fee),
    recruit_total: CANON.int(p.recruit_total),
    daily_limit: CANON.int(p.daily_limit),
    delivery_type: _s(p.delivery_type),
    delivery_type_mix: CANON.deliveryMix(p.delivery_type_mix),
    recall_courier: _s(p.recall_courier),
    recall_product: _s(p.recall_product),
    review_type: CANON.reviewType(p.review_type),
    review_type_mix: _mix(p.review_type_mix),
    work_kind: CANON.workKind(p.work_kind),
    thumbnail_url: _s(p.thumbnail_url),
    // ★ 7단계 🔴6: 오더 주말 여부가 비어 있으면 "아직 안 정함" — 작업표는 이를 주말 제외로, 공고(프리필)는 포함으로 읽는다.
    //   어느 쪽과도 같다고 보지 않아 연결 판정에서 직원이 고르게 한다(설계 완화 금지 11 · 운영 0건 2026-10-20).
    skip_weekends: (order && (order.skip_weekends === null || order.skip_weekends === undefined || order.skip_weekends === '')) ? 'unset' : (p.skip_weekends ? '1' : '0'),
    required_delivery_memo: _memo(p.required_delivery_memo),
    ..._shipCoupon(order),
    ...(p.dualChannelProduct === undefined ? {} : {
      dual_channel_product: normalizeDualChannelProduct(p.dualChannelProduct),
    }),
    channel: _s(p.channel),
    landing_url: _s(p.landing_url),
    options: (() => {
      const closed = unitClosedFlags(order && order.product_options_json);
      return (p.options || []).map((o, i) => _optionShape({ ...o, closed: closed[i] === true }, p.inflowType));
    })(),
  };
}

/** 공고 행 + 옵션 행 → 같은 모양. */
function readCampaignShared(c, optionRows) {
  const camp = c || {};
  const channel = _s(camp.channel) === '직접입력' ? _s(camp.channel_custom) : _s(camp.channel);
  let wd = camp.work_detail;
  if (typeof wd === 'string') { try { wd = JSON.parse(wd); } catch (_) { wd = null; } }
  const summaryInflow = wd && typeof wd === 'object' ? wd.inflowType : '';
  return {
    time_range: CANON.time(camp.time_range),
    review_fee: CANON.int(camp.review_fee),
    recruit_total: CANON.int(camp.recruit_total),
    daily_limit: CANON.int(camp.daily_limit),
    delivery_type: _s(camp.delivery_type),
    delivery_type_mix: CANON.deliveryMix(camp.delivery_type_mix),
    recall_courier: _s(camp.recall_courier),
    recall_product: _s(camp.recall_product),
    review_type: CANON.reviewType(camp.review_type),
    review_type_mix: _mix(camp.review_type_mix),
    work_kind: CANON.workKind(camp.work_kind),
    thumbnail_url: _s(camp.thumbnail_url),
    skip_weekends: camp.skip_weekends ? '1' : '0',
    required_delivery_memo: _memo(camp.required_delivery_memo),
    ..._shipCoupon(camp),
    ...(wd && Object.prototype.hasOwnProperty.call(wd, 'dualChannelProduct') ? {
      dual_channel_product: normalizeDualChannelProduct(wd.dualChannelProduct),
    } : {}),
    channel,
    landing_url: _s(camp.landing_url),
    options: (optionRows || [])
      .filter(o => _s(o.status) !== 'deleted')
      .map(o => _optionShape({
        productName: o.product_name, optKey: o.opt_key, unitKind: o.unit_kind, optionUrl: o.option_url, productUrl: o.product_url,
        payAmount: o.pay_amount, recruitTotal: o.recruit_total, dailyLimit: o.daily_limit,
        reviewTypeMix: o.review_type_mix, inflowGuideHtml: o.inflow_guide_html, inflowGuideImages: o.inflow_guide_images, status: o.status,
        inflowType: o.inflow_type,
      }, summaryInflow)),
  };
}

const SCALAR_KEYS = ['time_range', 'review_fee', 'recruit_total', 'daily_limit', 'delivery_type', 'delivery_type_mix',
  'recall_courier', 'recall_product', 'review_type', 'review_type_mix', 'work_kind', 'thumbnail_url', 'skip_weekends',
  'channel', 'landing_url', 'required_delivery_memo', 'shipping_fee_type', 'shipping_fee', 'agreed_coupon'];
const OPTION_KEYS = ['unit_kind', 'option_url', 'pay_amount', 'recruit_total', 'daily_limit', 'review_type_mix',
  'inflow_guide_html', 'inflow_guide_images', 'status'];
/** 빈 값도 뜻이 있는 칸 — 오더가 비고 공고에 값이 있어도 "채우기(fill)" 가 아니라 다름이다.
 *  결정 287: 필수 배송메세지 빈 값 = "확인 안 함". fill 로 접으면 연결 판정이 그냥 이어 붙여 리뷰어는 막히는데 인트라넷에는 빈 칸으로 보인다. */
const EMPTY_IS_VALUE = new Set(['required_delivery_memo']);
/** 결정 277 — 상품 메인 주소는 공고 쪽에 값이 있을 때만 비교한다(198 이전 줄은 NULL = 모름 · 차이로 세면 연결된 공고가 전부 "다름" 이 된다). */
const OPTION_KEYS_IF_CAMPAIGN = ['product_url'];

/**
 * @returns {Array<{field:string, kind:'diff'|'fill', order:string, campaign:string}>}
 * ★ 공고에 옵션 행이 하나도 없으면(옵션 없이 공고 하나로 도는 작업) 옵션 비교를 하지 않는다 — 구조 차이지 값 차이가 아니다.
 */
function compareOrderCampaign(order, campaign, optionRows) {
  const a = projectOrderToCampaign(order);
  const b = readCampaignShared(campaign, optionRows);
  const out = [];
  const push = (field, x, y) => {
    if (x === y) return;
    out.push({ field, kind: (!x && y && !EMPTY_IS_VALUE.has(field)) ? 'fill' : 'diff', order: x, campaign: y });
  };
  for (const k of SCALAR_KEYS) push(k, a[k], b[k]);
  // 상품 이름은 시스템마다 따로다(285). 선택지 원장이 없어도 상품 안의 사람 수를 함께 비교한다.
  const dualA = a.dual_channel_product, dualB = b.dual_channel_product;
  if (dualA || dualB) {
    const shape = p => p ? CANON.json({ channels: p.channels, count: CANON.int(p.base.count),
      daily: CANON.int(p.base.daily ?? 0) }) : '';
    const x = shape(dualA);
    const y = shape(dualB);
    if (x !== y) out.push({ field: 'dual_channel_product', kind: 'diff', order: x, campaign: y });
  }
  // 결정 333 — 줄 유입방식은 한쪽이라도 줄 값이 있을 때만, 빈 값도 뜻이 있다(= 전체 값을 따름 · 채우기로 접지 않는다)
  const pushInflow = (oa, ob) => {
    if ((oa.inflow_explicit || ob.inflow_explicit) && oa.inflow_type !== ob.inflow_type) {
      // ★ 칸 이름은 **상품** 단위 — 유입방식은 상품마다 하나라 옵션마다 따로 고르면 맞출 수 없다(Codex P2 · 같은 상품의 옵션 줄은 한 칸으로 묶인다)
      out.push({ field: `option:${oa.key.split('|')[0]}.inflow_type`, kind: 'diff', order: oa.inflow_type, campaign: ob.inflow_type });
    }
  };
  if (b.options.length && a.options.length) {
    const byKey = new Map(b.options.map(o => [o.key, o]));
    const unmatchedA = [];
    for (const oa of a.options) {
      const ob = byKey.get(oa.key);
      if (!ob) { unmatchedA.push(oa); continue; }
      byKey.delete(oa.key);
      for (const k of OPTION_KEYS) push(`option:${oa.name}.${k}`, oa[k], ob[k]);
      for (const k of OPTION_KEYS_IF_CAMPAIGN) if (ob[k]) push(`option:${oa.name}.${k}`, oa[k], ob[k]);
      pushInflow(oa, ob);
    }
    const unmatchedB = [...byKey.values()];
    // ★ 이름이 바뀐 줄 — 남은 줄 수가 같으면 순서대로 짝짓고 "이름이 다름" 한 칸으로 센다
    //   (공고 창에서 "1번 ○○" 처럼 번호를 붙인 경우가 운영에 실제로 있다). 수가 다르면 짝을 추측하지 않는다.
    if (unmatchedA.length && unmatchedA.length === unmatchedB.length) {
      unmatchedA.forEach((oa, i) => {
        const ob = unmatchedB[i];
        push(`option:${oa.name}.name`, oa.name, ob.name);
        for (const k of OPTION_KEYS) push(`option:${oa.name}.${k}`, oa[k], ob[k]);
        for (const k of OPTION_KEYS_IF_CAMPAIGN) if (ob[k]) push(`option:${oa.name}.${k}`, oa[k], ob[k]);
        pushInflow(oa, ob);
      });
    } else {
      for (const oa of unmatchedA) out.push({ field: `option:${oa.name}`, kind: 'diff', order: 'present', campaign: 'missing' });
      for (const ob of unmatchedB) out.push({ field: `option:${ob.name}`, kind: 'diff', order: 'missing', campaign: 'present' });
    }
  }
  return out;
}

module.exports = { projectOrderToCampaign, readCampaignShared, compareOrderCampaign, optionShape: _optionShape, unitClosedFlags, SCALAR_KEYS, OPTION_KEYS, OPTION_KEYS_IF_CAMPAIGN };
