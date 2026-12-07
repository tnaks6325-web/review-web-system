/**
 * campaignSharedEdit — 모집공고 편집 창에서 고친 **공유 글 칸**을 작업오더 값으로 되돌린다(결정 275 · 4단계-2).
 *
 * 정본은 작업오더 한 벌이고 공고는 그 투영(`projectToCampaignInTx`)이다. 공고 창에서 공유 칸을 고치면
 * "그 공고 값이 나오는 작업오더 값" 을 찾아 공유 저장(`applySharedPatch`)으로 보낸다.
 *
 * ★★ 손댄 칸 판정은 **창을 연 시점(기준 스냅숏)의 공고 모습** 과 비교한다 — 지금 공고 값과 비교하면, 창을 연 뒤
 *    인트라넷이 고친 칸을 관리자가 "옛 값으로 되돌린 것" 으로 읽어 조용히 덮는다(3단계 실측과 같은 함정).
 * ★★ 되돌린 값은 **다시 투영해 관리자가 보낸 값이 그대로 나오는지 확인**한다(왕복 검사). 안 나오면 그 칸은
 *    `unmappable` — 저장하지 않고 사람에게 말한다(추측해 근사값을 쓰지 않는다).
 * ★ 대상 칸(3단계 글 칸과 같은 범위): 리뷰가이드·특이사항·두 사진 묶음·유입방식(work_detail) · 썸네일 · 구매시간 ·
 *   상품 페이지(랜딩) · 구매채널. 5단계부터 리뷰비·결제금액(`planCampaignMoneyEdit`). 옵션 URL·옵션별 유입가이드·인원은 6·7단계.
 * ★ 순수 모듈 — DB·잠금 없음.
 */
'use strict';

const { _woCampaignPrefill, _woStripReviewMeta, _woPickSections } = require('./woCampaignPrefill.generated');
const { sanitizeGuideImages } = require('./sanitizeGuideHtml');
const { parsePurchaseTime } = require('./purchaseTimeWindow');
const { CANON } = require('./sharedFields');
const { unitInflowType, effectiveInflow, orderInflowMixed } = require('./unitInflow');
const { normalizeDualChannelProduct } = require('./dualChannel');

const KNOWN_CHANNELS = new Set(['쿠팡', '네이버', '올리브영', '카카오메이커스']);
const GUIDE_LABELS = ['리뷰등록 가이드', '리뷰가이드', '리뷰 가이드'];
const WD_KEYS = ['reviewGuide', 'specialNotes', 'reviewGuideImages', 'specialNotesImages', 'inflowType'];
const TOP_KEYS = ['thumbnail_url', 'time_range', 'landing_url', 'channel'];
const LABELS = {
  reviewGuide: '리뷰가이드', specialNotes: '특이사항', reviewGuideImages: '리뷰가이드 사진', specialNotesImages: '특이사항 사진',
  inflowType: '유입방식', thumbnail_url: '썸네일', time_range: '구매시간', landing_url: '상품 페이지 주소', channel: '구매채널',
  required_delivery_memo: '필수 배송메세지',
  shipping_fee_type: '배송비 조건', shipping_fee: '배송비 금액', agreed_coupon: '사전 협의 쿠폰',
};
/** 구매캡처 결제금액 규칙(2026-12-07) — 정규화 단일 출처 = capturePayment(조건·금액·쿠폰 짝: 금액은 유료일 때만 남는다). */
const _SHIP_KEYS = ['shipping_fee_type', 'shipping_fee', 'agreed_coupon'];
const _shipCoupon = (row) => {
  const s = require('../services/capturePayment.service').normalizeSettings(row || {});
  return { shipping_fee_type: s.shippingType, shipping_fee: s.shippingFee == null ? '' : String(s.shippingFee), agreed_coupon: s.agreedCoupon };
};
/** 필수 배송메세지(결정 260·287) — 저장 규칙 단일 출처. */
const _memo = v => require('../services/requiredDeliveryMemo.service').normalizeRequired(v);

const _t = v => String(v == null ? '' : v).replace(/\r\n?/g, '\n').trim();
const _isFree = text => /자유|자율/.test(String(text || ''));
const _hhmm = v => { const m = /^(\d{1,2}):(\d{2})/.exec(String(v || '').trim()); return m ? `${m[1].padStart(2, '0')}:${m[2]}` : ''; };

function _parseImages(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(String(v)); } catch (_) { return null; }
}

/** 칸마다 같은 뜻이면 같은 글자가 되게. */
function norm(key, v) {
  if (key === 'reviewGuideImages' || key === 'specialNotesImages') return JSON.stringify(sanitizeGuideImages(Array.isArray(v) ? v : []));
  if (key === 'inflowType') return _t(v) === 'guide' ? 'guide' : 'link';
  if (key === 'time_range') return CANON.time(v);
  if (key === 'channel') return _t(v);
  if (key === 'required_delivery_memo') return _memo(v);
  if (key === 'shipping_fee_type') return _shipCoupon({ shipping_fee_type: v }).shipping_fee_type;
  if (key === 'agreed_coupon') return _shipCoupon({ agreed_coupon: v }).agreed_coupon;
  if (key === 'shipping_fee') return require('../services/capturePayment.service').normalizeShippingFee(v) == null ? '' : String(require('../services/capturePayment.service').normalizeShippingFee(v));
  return _t(v);
}

/**
 * 작업오더 공유 상태 → 그 상태를 투영했을 때의 공고 모습(위 대상 칸만). 투영이 "쓰지 않는" 경우(빈 썸네일·빈 구매시간 등)는
 * 지금 공고 값이 남으므로 `camp` 값을 돌려준다 — 실제 `projectToCampaignInTx` 와 같은 규칙.
 */
function campaignViewOf(state, camp) {
  const o = JSON.parse(JSON.stringify(state || {}));
  const p = _woCampaignPrefill(o);
  const c = camp || {};
  const wd = (c.work_detail && typeof c.work_detail === 'object') ? c.work_detail : {};
  const inflowType = (o.inflow_type === 'guide' || o.inflow_type === 'link') ? o.inflow_type : (wd.inflowType || 'link');
  const thumb = _t(o.thumbnail_url) || _t(c.thumbnail_url);
  const time = _t(o.purchase_time);
  const timeOk = time && (_isFree(time) || parsePurchaseTime(time));
  const chSrc = _t(p.channel);
  const [channel, channelCustom] = chSrc ? (KNOWN_CHANNELS.has(chSrc) ? [chSrc, ''] : ['직접입력', chSrc]) : [_t(c.channel), _t(c.channel_custom)];
  return {
    reviewGuide: _t(p.wd_review), specialNotes: _t(p.wd_notes),
    reviewGuideImages: p.wd_review_images || [], specialNotesImages: p.wd_notes_images || [],
    inflowType, thumbnail_url: thumb,
    time_range: timeOk ? time : _t(c.time_range),
    landing_url: _t(p.landing_url) || _t(c.landing_url),
    channel: channel === '직접입력' ? channelCustom : channel,
    // 결정 287: 오더 값이 그대로 공고 칸이 된다(빈 값도 — projectToCampaignInTx 가 늘 쓴다)
    required_delivery_memo: _memo(o.required_delivery_memo),
    ..._shipCoupon(o),   // 결제금액 규칙: 오더 값이 그대로 공고 칸이 된다(빈 값 = 미설정도 — projectToCampaignInTx 가 늘 쓴다)
  };
}

/** 공고 편집 본문 → 대상 칸 값(보내지 않은 칸은 없음). 구매채널은 직접입력이면 그 글자. */
function bodyView(body, { landingShared = true } = {}) {
  const b = body || {};
  const out = {};
  const wd = b.work_detail && typeof b.work_detail === 'object' ? b.work_detail : null;
  if (wd) for (const k of WD_KEYS) if (Object.prototype.hasOwnProperty.call(wd, k)) out[k] = wd[k];
  if (b.thumbnail_url !== undefined && b.thumbnail_url !== null) out.thumbnail_url = b.thumbnail_url;
  if (b.time_range !== undefined && b.time_range !== null) out.time_range = b.time_range;
  // 상품 페이지(랜딩)는 링크유입일 때만 작업오더에서 나온다 — 가이드유입 공고의 랜딩은 공고 전용 값이라 공유 대상이 아니다.
  if (landingShared && b.landing_url !== undefined && b.landing_url !== null) out.landing_url = b.landing_url;
  if (b.channel !== undefined && b.channel !== null) out.channel = _t(b.channel) === '직접입력' ? _t(b.channel_custom) : _t(b.channel);
  if (b.required_delivery_memo !== undefined && b.required_delivery_memo !== null) out.required_delivery_memo = b.required_delivery_memo;   // 결정 287 — 칸이 있는 화면만 보낸다
  // 결제금액 규칙 — 칸이 있는 화면만 보낸다(미전송 = 건드리지 않음 · 옛 화면이 저장해도 안 지워진다). 유료가 아니면 금액은 비운 것으로 본다.
  for (const k of _SHIP_KEYS) if (b[k] !== undefined && b[k] !== null) out[k] = b[k];
  if (out.shipping_fee_type !== undefined && norm('shipping_fee_type', out.shipping_fee_type) !== 'paid') out.shipping_fee = '';
  return out;
}

/** 지금 공고 행 → 대상 칸 값(옛 화면 판정·대조용). */
function campaignRowView(camp) {
  const c = camp || {};
  const wd = (c.work_detail && typeof c.work_detail === 'object') ? c.work_detail : {};
  return {
    reviewGuide: wd.reviewGuide || '', specialNotes: wd.specialNotes || '',
    reviewGuideImages: wd.reviewGuideImages || [], specialNotesImages: wd.specialNotesImages || [],
    inflowType: wd.inflowType || 'link', thumbnail_url: c.thumbnail_url || '', time_range: c.time_range || '',
    landing_url: c.landing_url || '', channel: _t(c.channel) === '직접입력' ? _t(c.channel_custom) : _t(c.channel),
    required_delivery_memo: _memo(c.required_delivery_memo),
    ..._shipCoupon(c),
  };
}

/**
 * 리뷰가이드 글 → 작업오더 review_guide — 투영(`_woPickSections`)의 역방향.
 * 투영이 공고에 싣는 부분(첫 머리말 앞 글 · [리뷰등록 가이드] 구간 내용 · 사람이 쓴 제목 구간 — 결정 282)은 공고 글이 통째로 대신하고,
 * 투영이 버리는 부분(인트라넷 자동 머리말 구간 · 투영이 걷어내는 메타 줄)은 그대로 둔다.
 * ★ 사람이 쓴 제목 구간을 남긴 채 공고 글(그 구간 포함)을 넣으면 두 번 들어가 왕복 검사가 늘 실패한다(결정 286 — 282 의 역방향 누락).
 * 구간 분류는 투영 함수로 직접 물어 본다(자동 머리말 목록을 여기 다시 적지 않는다 — 단일 출처).
 */
function replaceReviewSection(raw, text) {
  const src = String(raw == null ? '' : raw);
  const body = _t(text);
  if (!/\[[^\]]+\]/.test(src)) return body;
  // 'machine' = 투영이 버림 · 'guide' = 머리말 떼고 내용만 · 'human' = 머리말째 남김
  const kindOf = label => {
    const r = _woPickSections(`[${label}]\nx`, GUIDE_LABELS);
    return r === '' ? 'machine' : (r === 'x' ? 'guide' : 'human');
  };
  const blocks = [{ kind: 'pre', header: null, label: '', same: '', lines: [] }];
  for (const ln of src.split(/\r?\n/)) {
    const m = ln.match(/^\s*\[([^\]]+)\]\s*(.*)$/);
    if (m) blocks.push({ kind: kindOf(m[1]), header: ln, label: m[1], same: m[2] || '', lines: [] });
    else blocks[blocks.length - 1].lines.push(ln);
  }
  const shown = b => b.kind !== 'machine' && (b.kind !== 'pre' || b.lines.some(l => l.trim()));
  // 투영이 걷어내는 메타 줄(첨부 파일 줄·상품번호 등)은 공고에 안 보이니 공고 글로 대신하지 않고 가이드 구간에 남긴다
  const meta = [];
  for (const b of blocks.filter(shown)) {
    if (b.kind === 'guide' && b.same && !_woStripReviewMeta(b.same)) meta.push(b.same);
    for (const l of b.lines) if (l.trim() && !_woStripReviewMeta(l)) meta.push(l);
  }
  const firstGuide = blocks.find(b => b.kind === 'guide');
  const head = `[${firstGuide ? firstGuide.label : '리뷰등록 가이드'}]`;
  const guideBlock = [head, ...(body ? [body] : []), ...meta];
  const out = [];
  let placed = false;
  for (const b of blocks) {
    if (b.kind === 'machine') { out.push(b.header, ...b.lines); continue; }
    if (!shown(b)) { out.push(...b.lines); continue; }
    if (!placed) { if (out.length) out.push(''); out.push(...guideBlock, ''); placed = true; }
  }
  if (!placed) return [head, body, '', src].join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function _setImages(cur, patch) {
  const parsed = _parseImages(cur);
  const obj = Array.isArray(parsed) ? { inflow: parsed } : (parsed && typeof parsed === 'object' ? { ...parsed } : {});
  for (const [k, v] of Object.entries(patch)) obj[k] = sanitizeGuideImages(Array.isArray(v) ? v : []);
  return JSON.stringify(obj);
}

/**
 * @param {{ baseState: object, camp: object, body: object }} p baseState = 창을 연 시점의 작업오더 공유 상태(스냅숏)
 * @returns {{ mine: object, changed: string[], unmappable: Array<{key,label,want,got}>, windowsWritable: boolean }}
 *   mine = 바뀐 칸만(작업오더 칸 이름) — `applySharedPatch` 의 mine 으로 그대로 보낸다.
 */
function planCampaignSharedEdit({ baseState, camp, body }) {
  const base = JSON.parse(JSON.stringify(baseState || {}));
  const baseView = campaignViewOf(base, camp);
  const sent = bodyView(body, { landingShared: landingIsShared(base, body) });
  const changed = Object.keys(sent).filter(k => norm(k, sent[k]) !== norm(k, baseView[k]));
  const mine = {};
  const unmappable = [];
  const imgPatch = {};
  for (const k of changed) {
    const v = sent[k];
    if (k === 'reviewGuide') mine.review_guide = replaceReviewSection(base.review_guide, v);
    else if (k === 'specialNotes') mine.special_notes = _t(v);
    else if (k === 'reviewGuideImages') imgPatch.review = v;
    else if (k === 'specialNotesImages') imgPatch.notes = v;
    else if (k === 'inflowType') mine.inflow_type = norm('inflowType', v);
    else if (k === 'thumbnail_url') mine.thumbnail_url = _t(v);
    else if (k === 'time_range') mine.purchase_time = _t(v);
    else if (k === 'channel') { mine.purchase_channel = _t(v); mine.purchase_channel_custom = !KNOWN_CHANNELS.has(_t(v)); }
    else if (k === 'required_delivery_memo') mine.required_delivery_memo = _memo(v);   // 결정 287
    else if (_SHIP_KEYS.includes(k)) mine[k] = norm(k, v);   // 결제금액 규칙(2026-12-07)
    else if (k === 'landing_url') {
      // 랜딩 = (링크유입) 유입가이드 첫 주소 || 상품 주소. 가이드에 주소가 있으면 상품 주소를 바꿔도 랜딩이 안 바뀐다 → 왕복 검사에서 걸린다.
      mine.product_url = _t(v);
    }
  }
  if (Object.keys(imgPatch).length) mine.guide_images = _setImages(base.guide_images, imgPatch);
  // ── 왕복 검사: 되돌린 값을 다시 투영하면 관리자가 보낸 값이 그대로 나와야 한다 ──
  if (changed.length) {
    const after = campaignViewOf({ ...base, ...mine }, camp);
    for (const k of changed) {
      if (norm(k, after[k]) !== norm(k, sent[k])) unmappable.push({ key: k, label: LABELS[k] || k, want: norm(k, sent[k]), got: norm(k, after[k]) });
    }
  }
  // 구매시간 시간창(참여형 공고): 시각은 글자에서 나온다.
  //   ㉮ 관리자가 글자를 고쳤으면 시각은 새 글자에서 — 화면이 보낸 시각이 다르면 남길 수 없다(공유 저장의 투영이 시각을 쓴다).
  //   ㉯ 글자를 안 고쳤으면 화면이 본 글자(기준)에서 나온 시각과 비교 — 다르면 "시각만 바꿈" = 남길 수 없다(조용히 버리지 않고 말한다).
  //      같고, 그 사이 글자도 안 바뀌었으면(지금 = 기준) 화면 시각을 써도 글자와 맞다 → 종전 저장이 쓰게 둔다(windowsWritable)
  //      — 글자는 있는데 시각이 비어 있던 공고가 저장으로 바로잡히던 종전 동작 유지. 그 사이 글자가 바뀌었으면 쓰지 않는다.
  let windowsWritable = false;
  if (camp && camp.participation_mode === true && body) {
    const auto = body.auto_order === true;
    const ws = auto ? '' : body.window_start, we = auto ? '' : body.window_end;
    if (ws !== undefined && ws !== null && we !== undefined && we !== null) {
      const touched = changed.includes('time_range');
      const text = touched ? _t(sent.time_range) : _t(baseView.time_range);
      const win = _isFree(text) ? { start: '', end: '' } : parsePurchaseTime(text);
      const expect = win ? [win.start, win.end] : [_hhmm(camp.window_start), _hhmm(camp.window_end)];
      if (_hhmm(ws) !== expect[0] || _hhmm(we) !== expect[1]) {
        unmappable.push({ key: 'time_range', label: '구매시간(시간창)', want: `${_hhmm(ws)}~${_hhmm(we)}`, got: `${expect[0]}~${expect[1]}` });
      } else if (!touched && win && norm('time_range', camp.time_range) === norm('time_range', baseView.time_range)) {
        windowsWritable = true;
      }
    }
  }
  return { mine, changed: changed.map(k => LABELS[k] || k), unmappable, windowsWritable };
}

/* ── 5단계 — 리뷰비 · 결제금액(결정 275 · 사용자 확정 D2·D3) ─────────────────────────────────────────────
   공고 창의 리뷰비 칸 = 작업오더 review_fee. 옵션표 금액 = 작업오더 상품 구성의 그 줄 금액(옵션 `pay` · 옵션 없는 상품 `base.pay`).
   옵션 없는 공고는 상품 안내 글(productLines)의 `결제금액 N원` 이 리뷰어가 보는 금액이다.
   ★ 손댄 칸 판정은 창을 연 시점(기준 스냅숏)의 투영 값과 비교한다(위 글 칸과 같은 규칙) — 그 사이 리뷰오더에서 바뀐 금액을
     옛 화면 값으로 되돌리지 않는다(옵션표는 `protectOptionLeaves`, 상품 안내 글은 keepProductLines 가 지금 값을 남긴다).
   ★ 되돌린 값은 다시 투영해 화면 값이 그대로 나오는지 본다(왕복 검사) — 안 나오면 unmappable(추측하지 않는다).
   ★ 구매수량 단계를 쓰는 상품의 금액은 리뷰오더에서만 고친다(단계별 금액 계산이 따로 있다). */

const _payAmountsFromWorkOrder = (j) => require('./workOrderPayAmounts').payAmountsFromWorkOrder(j);

function _parseProducts(raw) {
  if (Array.isArray(raw)) return JSON.parse(JSON.stringify(raw));
  try { const v = JSON.parse(String(raw || '')); return Array.isArray(v) ? v : null; } catch (_) { return null; }
}

function _hasTiers(p) {
  const t = p && p.qty_tiers;
  if (t == null) return false;
  if (Array.isArray(t)) return t.length > 0;
  return typeof t === 'object' ? Object.keys(t).length > 0 : String(t).trim() !== '';
}

/** 발행 프리필 `_woOptionRows` 와 같은 순서로 "그 줄이 상품 구성의 어느 자리에서 나왔나" 를 적는다(줄 i ↔ 자리 i). */
function _rowSources(products) {
  const out = [];
  products.forEach((prod, i) => {
    if (!prod || typeof prod !== 'object') return;
    const opts = Array.isArray(prod.options) ? prod.options : [];
    if (opts.length) opts.forEach((op, j) => out.push({ i, j }));
    else if (String(prod.name || '').replace(/\|/g, '').trim()) out.push({ i, j: -1 });
  });
  return out;
}

function _setPay(products, src, pay) {
  const prod = products[src.i];
  if (src.j >= 0) prod.options[src.j].pay = pay;
  else prod.base = { ...(prod.base && typeof prod.base === 'object' ? prod.base : {}), pay };
}

/** 공고 창 옵션 한 줄의 비교 열쇠 — 투영(`orderToCampaignProjection.optionShape`)과 같은 규칙. */
function _bodyOptKey(o) {
  const pn = String(o.productName ?? o.product_name ?? '').replace(/\|/g, '').trim();
  const unit = String(o.unitKind ?? o.unit_kind ?? '') === 'product' ? 'product' : 'option';
  const ok = String(o.optKey ?? o.opt_key ?? '').replace(/\|/g, '').trim();
  return `${pn}|${unit === 'product' ? '' : ok}`;
}

/** 그 줄의 가이드가 실제로 읽히는 자리 — 발행 프리필 `_woUnitGuide` 와 같다: 옵션 줄 = 그 옵션(단 "옵션 없음" 류 라벨은 상품),
 *  상품 줄 = 상품(`productUnitSrc` 가 base 를 가리키는 옛 초안이면 base 는 금액·인원 칸이라 여기서 못 고친다 → null). */
function _guideTarget(products, src) {
  const compose = require('./inflowGuideCompose');
  const prod = products[src.i];
  if (!prod) return null;
  if (src.j >= 0) {
    const op = prod.options[src.j];
    const lab = String(op && op.label || '').replace(/\|/g, '').trim();
    const isNone = !lab || /^(옵션\s*없음|없음|단일(상품)?|해당\s*없음)$/.test(lab);
    // "옵션 없음" 류 라벨 줄은 프리필이 상품 자리를 읽는데 인트라넷은 옵션 자리에 싣는다 — 어느 쪽에 써도 다음 저장이 되돌린다(검토 2026-10-20) → 못 고침
    return isNone ? null : { i: src.i, j: src.j };
  }
  return compose.productUnitSrc(prod) === prod ? { i: src.i, j: -1 } : null;
}

function _setGuide(products, t, guide) {
  const node = t.j >= 0 ? products[t.i].options[t.j] : products[t.i];
  // 비운 가이드도 칸은 남긴다({글:'', 사진:[]}) — 칸을 지우면 인트라넷 수신이 "안 실었다" 로 읽어 옛 가이드를 남긴다(검토 2026-10-20)
  node.guide = guide === null ? { text: '', images: [] } : guide;
}

/** 공고 창 한 줄의 가이드 → 오더 가이드(바뀌었을 때만). 인트라넷 화면 규칙과 같게 빈 가이드는 칸을 지운다. */
function _planGuideEdit({ products, src, srcCount, rowCount, o, name, baseRow, dbRow }) {
  const compose = require('./inflowGuideCompose');
  const { canonGuide, imageKey } = require('./guideCanon');
  const imgs = Array.isArray(o.inflowGuideImages) ? o.inflowGuideImages : [];
  const sent = canonGuide(o.inflowGuideHtml, imgs);
  // 비교는 자리 표시가 든 비교용 글(view) — 오더 투영(`_optionShape`)과 같은 모양. 오더에 싣는 것은 주소 줄이 든 글(text).
  const shapeKey = g => JSON.stringify([g.view, g.images.map(imageKey).join(',')]);
  // 손대지 않음 = 창을 연 시점 오더 투영과 같거나, 창이 불러온 지금 공고 값과 같다(공고에서만 고쳐 둔 옛 가이드를 저장 한 번에 오더로 끌어오지 않는다 · 검토 2026-10-20)
  if (baseRow && shapeKey(sent) === JSON.stringify([baseRow.inflow_guide_html, baseRow.inflow_guide_images])) return {};
  if (dbRow && dbRow.inflow_guide_html !== undefined && shapeKey(sent) === shapeKey(canonGuide(dbRow.inflow_guide_html, Array.isArray(dbRow.inflow_guide_images) ? dbRow.inflow_guide_images : []))) return {};
  if (!products || !src || srcCount !== rowCount) return { unmappable: { label: `유입가이드(${name})`, want: shapeKey(sent), got: '' } };
  const t = _guideTarget(products, src);
  const cur = t ? (t.j >= 0 ? products[t.i].options[t.j] : products[t.i]) : (src.j >= 0 ? products[src.i].options[src.j] : products[src.i]);
  const now = compose.composeUnitGuide(t ? cur : compose.productUnitSrc(products[src.i]));
  const was = canonGuide(now.html, now.images);
  if (shapeKey(was) === shapeKey(sent)) return {};               // 손대지 않음
  if (!t) return { unmappable: { label: `유입가이드(${name}) — 옛 형식 오더`, want: shapeKey(sent), got: shapeKey(was) } };
  const guide = (!sent.text && !sent.images.length) ? null : { text: sent.text, images: sent.images };
  return { guide, target: t, wantKey: shapeKey(sent) };
}

/**
 * 결정 277(사용자 확정 2026-10-22 「2.가」「4.가」) — 공고 창 한 줄의 옵션 주소·상품 메인 주소 → 오더 주소(바뀌었을 때만).
 *   옵션 줄 = 그 옵션 `url`(옵션 주소) + 그 상품 `url`(상품 메인 주소) · 상품 줄(옵션 없는 상품) = 그 상품 `url` 하나(두 칸이 같은 값).
 * ★ "바뀜" = 창을 연 시점 오더 투영과도, 지금 공고 값과도 다를 때(가이드와 같은 규칙) — 공고에서만 따로 고쳐 둔 옛 주소를
 *   손대지 않은 저장 한 번에 오더로 끌어오지 않는다. 안 보낸 칸(undefined·null)은 손대지 않은 것으로 본다(옛 화면 · 상품 주소를 모르는 줄).
 * @returns {{ opt?: string, prod?: string, unmappable?: object }}
 */
function _planUrlEdit({ products, src, srcCount, rowCount, o, row, dbRow, name }) {
  const t = v => String(v == null ? '' : v).trim();
  // 비교는 주소 모양을 맞춘 뒤 — 공고 쪽은 저장 때 URL.href 로 정규화된다(한글 경로 → %XX). 글자 인코딩만 다른 주소를 "고쳤다"로 보면
  // 손대지 않은 저장이 공고 쪽 표기로 오더를 다시 쓴다(코드 리뷰 실측 2026-10-22).
  const n = v => { const x = t(v); if (!x) return ''; try { return new URL(x).href; } catch (_) { return x; } };
  const sentOf = (camel, snake) => (o[camel] !== undefined && o[camel] !== null) ? t(o[camel]) : ((o[snake] !== undefined && o[snake] !== null) ? t(o[snake]) : null);
  const sentOpt = sentOf('optionUrl', 'option_url');
  const sentProd = sentOf('productUrl', 'product_url');
  const touched = (sent, baseV, dbV) => sent !== null && n(sent) !== n(baseV) && (dbV === undefined || n(sent) !== n(dbV));
  const optT = touched(sentOpt, row.option_url, dbRow ? dbRow.option_url : undefined);
  /* 상품 메인 주소의 "지금 공고 값":
     · 저장돼 있으면 그 값
     · 198 이전 줄(NULL)인데 옵션 없는 상품 줄이면 그 줄 주소(option_url) — 옵션 없는 상품은 두 칸이 같은 값이다.
       (안 그러면 공고에만 다르게 적혀 있던 옛 주소가 손대지 않은 저장 한 번에 오더 상품 주소를 덮는다 — 코드 리뷰 실측 2026-10-22)
     · 옵션 줄이면 "모름" — 기준 투영과만 비교한다 */
  const dbProd = !dbRow ? undefined
    : (dbRow.product_url != null ? dbRow.product_url : ((src && src.j < 0) ? dbRow.option_url : undefined));
  const prodT = touched(sentProd, row.product_url, dbProd);
  if (!optT && !prodT) return {};
  const label = `주소(${name})`;
  if (!products || !src || srcCount !== rowCount) return { unmappable: { label, want: sentOpt || sentProd || '', got: row.option_url } };
  if (src.j < 0) {
    // 옵션 없는 상품 — 옵션 주소와 상품 주소가 같은 칸(오더 상품 url)이다. 둘을 다르게 고치면 담을 수 없다.
    const opt = optT ? sentOpt : null, prod = prodT ? sentProd : null;
    if (opt !== null && prod !== null && opt !== prod) return { unmappable: { label: `${label} — 옵션 없는 상품은 상품 주소 하나만 둡니다`, want: opt, got: prod } };
    const v = opt !== null ? opt : prod;
    return { prod: v, unitProduct: true };
  }
  return { opt: optT ? sentOpt : undefined, prod: prodT ? sentProd : undefined };
}

/** 리뷰 혼합 수량 → 저장 모양 배열([{type, quantity}] · 0 은 뺀다). */
function _mixArray(v) {
  const { normalizeReviewTypeMix } = require('./reviewTypeMix');
  let raw = v;
  if (typeof raw === 'string') { try { raw = JSON.parse(raw || '[]'); } catch (_) { raw = []; } }
  const st = normalizeReviewTypeMix(Array.isArray(raw) ? raw : []);
  return (st.mix || []).filter(e => Number(e.quantity) > 0);
}

/**
 * 7단계-② 공고 창 인원 → 오더(사용자 확정 2026-10-20 ③: 오더는 "총모집 = 상품·옵션 인원 합계" — 무제한(0)·합계 다름은 담지 않는다).
 *   옵션 줄 인원·일건수·혼합 수량 → 그 줄의 자리(옵션 count/daily · 상품 줄 base · "옵션 없음" 류 줄의 혼합 수량은 상품 base — 프리필이 읽는 자리).
 *   옵션 줄 없는 공고 → 총모집·일건수·혼합 수량을 단일 선택지(상품 하나 · 옵션 하나 이하)의 자리로. 여럿이면 어느 것인지 정할 근거가 없다.
 *   공고 총모집·일건수는 옵션 합계와 같아야 한다(바꾼 경우). 구매수량 단계 상품은 못 고친다(4단계).
 */
/** 일건수 자리 — 인트라넷은 `daily`, 옛 모양은 `daily_limit`/`dailyLimit`(프리필은 daily_limit 을 먼저 읽는다). 있는 키는 모두 같은 값으로. */
function _setDaily(node, v) {
  node.daily = v;
  if (node.daily_limit !== undefined) node.daily_limit = v;
  if (node.dailyLimit !== undefined) node.dailyLimit = v;
}

function _planQuantityEdit({ base, products, baseRows, liveCampOpts, body, edited, suppressTotals = false }) {
  const out = { mine: {}, changed: [], unmappable: [], edited: null };
  const int = v => Math.max(0, Math.floor(Number(v) || 0));
  const pre = _woCampaignPrefill(JSON.parse(JSON.stringify(base)));
  const sentTop = v => v !== undefined && v !== null && v !== '';
  if (!products || !products.length) {
    // 상품 구성이 없는 오더 — 총모집·일 진행 건수는 오더 칸 그대로(종전에는 계획 없이 돌아가 "저장됨" 인데 아무 데도 안 바뀌었다 · 검토 2026-10-21)
    if (sentTop(body.recruit_total) && CANON.int(body.recruit_total) !== CANON.int(pre.recruit_total)) {
      if (int(body.recruit_total) === 0) out.unmappable.push({ key: 'recruit_total', label: '총모집 0(무제한)은 리뷰오더에 담을 수 없습니다', want: '0', got: CANON.int(pre.recruit_total) });
      else { out.mine.recruit_count = int(body.recruit_total); out.changed.push('총모집'); }
    }
    if (sentTop(body.daily_limit) && CANON.int(body.daily_limit) !== CANON.int(pre.daily_limit)) { out.mine.daily_count = int(body.daily_limit); out.changed.push('일 진행 건수'); }
    if (body.review_type_mix !== undefined && body.review_type_mix !== null
        && CANON.reviewTypeMix(_mixArray(body.review_type_mix)) !== CANON.reviewTypeMix(_mixArray(pre.review_type_mix))) {
      out.mine.review_type_mix = JSON.stringify(_mixArray(body.review_type_mix)); out.changed.push('리뷰타입 혼합 수량');
    }
    return out;
  }
  const srcs = _rowSources(products);
  const ed = edited || JSON.parse(JSON.stringify(products));
  let touched = false;
  const nodeOf = (src, forMix) => {
    const prod = ed[src.i];
    if (src.j >= 0) {
      const op = prod.options[src.j];
      const lab = String(op && op.label || '').replace(/\|/g, '').trim();
      const isNone = !lab || /^(옵션\s*없음|없음|단일(상품)?|해당\s*없음)$/.test(lab);
      if (!(forMix && isNone)) return op;
    }
    if (!prod.base || typeof prod.base !== 'object') prod.base = {};
    return prod.base;
  };
  const hasOptRows = liveCampOpts.length > 0 && baseRows.length > 0;
  if (Array.isArray(body.options) && hasOptRows) {
    const byKey = new Map(baseRows.map((r, k) => [r.key, k]));
    for (const o of body.options) {
      if (!o || typeof o !== 'object') continue;
      const key = _bodyOptKey(o);
      const k = byKey.get(key);
      if (k === undefined) {
        // 오더에 없는 줄 — 이름을 바꾼 줄이면 원래 줄(prevOptKey)의 인원·일건수와 같아야 한다(금액과 같은 막이 · 검토 2026-10-21).
        //   이름과 인원을 함께 바꾸면 오더와 짝을 못 지어, 옵션 저장이 하한 검사·오더 반영 없이 인원을 그대로 쓴다.
        const prev = String(o.prevOptKey ?? o.prev_opt_key ?? '').replace(/\|/g, '').trim();
        const was = prev ? liveCampOpts.find(r => String(r.opt_key || '') === prev) : null;
        const rt0 = o.recruitTotal ?? o.recruit_total, dl0 = o.dailyLimit ?? o.daily_limit;
        if (was && ((rt0 !== undefined && CANON.int(rt0) !== CANON.int(was.recruit_total)) || (dl0 !== undefined && CANON.int(dl0) !== CANON.int(was.daily_limit)))) {
          out.unmappable.push({ key, label: `인원(${prev} → ${String(o.optKey || '').trim()}) — 이름과 인원을 함께 바꿈. 이름을 먼저 바꿔 저장한 뒤 인원을 바꿔 주세요`, want: String(rt0), got: CANON.int(was.recruit_total) });
        }
        continue;
      }
      const br = baseRows[k];
      const rt = int(o.recruitTotal ?? o.recruit_total), dl = int(o.dailyLimit ?? o.daily_limit);
      const mxRaw = o.reviewTypeMix ?? o.review_type_mix;
      // 안 보낸 칸 = 손대지 않음(인원 칸이 없는 화면·호출이 0 으로 읽혀 "무제한으로 바꿨다" 가 되지 않게)
      const sentRt = (o.recruitTotal ?? o.recruit_total) !== undefined, sentDl = (o.dailyLimit ?? o.daily_limit) !== undefined;
      const cntCh = sentRt && CANON.int(rt) !== br.recruit_total, dlCh = sentDl && CANON.int(dl) !== br.daily_limit;
      const mxCh = mxRaw !== undefined && CANON.reviewTypeMix(_mixArray(mxRaw)) !== br.review_type_mix;
      if (!cntCh && !dlCh && !mxCh) continue;
      const label = `인원(${br.name})`;
      const src = srcs[k];
      if (!src || srcs.length !== baseRows.length) { out.unmappable.push({ key, label, want: String(rt), got: br.recruit_total }); continue; }
      if (_hasTiers(products[src.i])) { out.unmappable.push({ key, label: `${label} — 구매수량 단계 상품(구조 단계에서 엽니다)`, want: String(rt), got: br.recruit_total }); continue; }
      if (cntCh && rt === 0) { out.unmappable.push({ key, label: `${label} — 인원 0(무제한)은 리뷰오더에 담을 수 없습니다. 인원을 정해 주세요`, want: '0', got: br.recruit_total }); continue; }
      if (cntCh) nodeOf(src, false).count = rt;
      if (dlCh) _setDaily(nodeOf(src, false), dl);
      if (mxCh) nodeOf(src, true).review_type_mix = _mixArray(mxRaw);
      touched = true;
      out.changed.push(label);
    }
  } else if (!hasOptRows) {
    // 옵션 줄 없는 공고 — 공고 칸 = 단일 선택지
    const one = srcs.length === 1 ? srcs[0] : null;
    const tCh = body.recruit_total !== undefined && body.recruit_total !== null && body.recruit_total !== '' && CANON.int(body.recruit_total) !== CANON.int(pre.recruit_total);
    const dCh = body.daily_limit !== undefined && body.daily_limit !== null && body.daily_limit !== '' && CANON.int(body.daily_limit) !== CANON.int(pre.daily_limit);
    const mCh = body.review_type_mix !== undefined && body.review_type_mix !== null && CANON.reviewTypeMix(_mixArray(body.review_type_mix)) !== CANON.reviewTypeMix(_mixArray(pre.review_type_mix));
    if ((tCh || dCh || mCh) && (!one || _hasTiers(products[one.i]))) {
      out.unmappable.push({ key: 'recruit_total', label: '총모집·일 진행 건수 — 상품이 둘 이상이거나 구매수량 단계 상품이라 어느 상품의 인원인지 정할 수 없습니다', want: String(body.recruit_total), got: CANON.int(pre.recruit_total) });
      return out;
    }
    if (tCh && int(body.recruit_total) === 0) { out.unmappable.push({ key: 'recruit_total', label: '총모집 0(무제한)은 리뷰오더에 담을 수 없습니다', want: '0', got: CANON.int(pre.recruit_total) }); return out; }
    if (tCh) { nodeOf(one, false).count = int(body.recruit_total); touched = true; out.changed.push('총모집'); }
    if (dCh) { _setDaily(nodeOf(one, false), int(body.daily_limit)); touched = true; out.changed.push('일 진행 건수'); }
    if (mCh) { nodeOf(one, true).review_type_mix = _mixArray(body.review_type_mix); touched = true; }
  }
  if (!touched && !(body.review_type_mix !== undefined && body.review_type_mix !== null
      && CANON.reviewTypeMix(_mixArray(body.review_type_mix)) !== CANON.reviewTypeMix(_mixArray(pre.review_type_mix)))) {
    if (suppressTotals) return out;   // 7단계-④ 상품·옵션을 더하거나 지운 저장 — 합계 검사는 구조를 반영한 뒤 한 번 한다
    // 공고 칸만 바꾸고 옵션 줄은 그대로 = 합계와 달라진다(③)
    const tOnly = hasOptRows && body.recruit_total !== undefined && body.recruit_total !== null && body.recruit_total !== '' && CANON.int(body.recruit_total) !== CANON.int(pre.recruit_total);
    if (tOnly) out.unmappable.push({ key: 'recruit_total', label: '총모집 — 옵션별 인원 합계가 총모집이 되도록 맞춰 주세요', want: CANON.int(body.recruit_total), got: CANON.int(pre.recruit_total) });
    // 일 진행 건수만 바꾸고 옵션별 일건수는 그대로 = 공고 칸은 공유 저장이 안 쓰고(_bx) 오더에도 못 담아 "저장됨" 인데 아무 데도 안 바뀐다(검토 2026-10-21)
    const dOnly = hasOptRows && body.daily_limit !== undefined && body.daily_limit !== null && body.daily_limit !== '' && CANON.int(body.daily_limit) !== CANON.int(pre.daily_limit);
    if (dOnly) out.unmappable.push({ key: 'daily_limit', label: '일 진행 건수 — 옵션별 일건수 합계가 일 진행 건수가 되도록 맞춰 주세요', want: CANON.int(body.daily_limit), got: CANON.int(pre.daily_limit) });
    return out;
  }
  // 합계(오더 = 상품·옵션 인원 합계)
  let total = 0, daily = 0;
  for (const p of ed) {
    const opts = Array.isArray(p.options) ? p.options : [];
    const b0 = p.base && typeof p.base === 'object' ? p.base : {};
    if (opts.length) for (const op of opts) { total += int(op.count); daily += int(op.daily ?? op.daily_limit ?? op.dailyLimit); }
    else { total += int(b0.count); daily += int(b0.daily ?? b0.daily_limit ?? b0.dailyLimit); }
  }
  if (touched) {
    out.mine.recruit_count = total;
    if (daily > 0) out.mine.daily_count = daily;
    out.edited = ed;
  }
  // 공고 총모집·일건수를 바꿨으면 합계와 같아야 한다(③) — 상품·옵션을 더하거나 지운 저장은 구조를 반영한 뒤 따로 본다
  if (!suppressTotals && hasOptRows && body.recruit_total !== undefined && body.recruit_total !== null && body.recruit_total !== ''
      && CANON.int(body.recruit_total) !== CANON.int(pre.recruit_total) && int(body.recruit_total) !== total) {
    out.unmappable.push({ key: 'recruit_total', label: `총모집 — 옵션별 인원 합계(${total}명)가 총모집(${int(body.recruit_total)}명)이 되도록 맞춰 주세요`, want: CANON.int(body.recruit_total), got: String(total) });
  }
  if (!suppressTotals && hasOptRows && body.daily_limit !== undefined && body.daily_limit !== null && body.daily_limit !== ''
      && CANON.int(body.daily_limit) !== CANON.int(pre.daily_limit) && daily > 0 && int(body.daily_limit) !== daily) {
    out.unmappable.push({ key: 'daily_limit', label: `일 진행 건수 — 옵션별 일건수 합계(${daily})가 일 진행 건수(${int(body.daily_limit)})가 되도록 맞춰 주세요`, want: CANON.int(body.daily_limit), got: String(daily) });
  }
  // 공고 리뷰타입 혼합 수량(유형 구성은 그대로일 때만 — 공유 저장이 판정)
  if (body.review_type_mix !== undefined && body.review_type_mix !== null
      && CANON.reviewTypeMix(_mixArray(body.review_type_mix)) !== CANON.reviewTypeMix(_mixArray(pre.review_type_mix))) {
    out.mine.review_type_mix = JSON.stringify(_mixArray(body.review_type_mix));
    out.changed.push('리뷰타입 혼합 수량');
  }
  return out;
}

/**
 * 7단계-④ 공고 창 상품·옵션 더하기·지우기·다시 열기 → 오더 상품 구성(사용자 확정 2026-10-21).
 *   판정만 한다(`plan`) — 오더 반영은 `applyStructurePlan` 이 금액·인원 계획을 마친 상품 구성 위에 한다(자리 번호가 밀리지 않게).
 *   지운 줄 = 오더에서 뺀다(참여자가 있으면 공유 저장이 마감으로 되살린다) · 더한 줄 = 오더에 새 옵션(같은 상품) 또는 새 상품 ·
 *   마감 줄을 다시 열기 = 마감 표시를 뗀다(인원은 그 줄 칸).
 * ★ 이름 바꾸기·상품 이름·마감시키기(지우기로 한다)·옵션 없는 공고는 담지 않는다(unmappable).
 */
function _planStructureEdit({ products, baseRows, liveCampOpts, body, guideInflow, soleVirtual = false }) {
  const out = { any: false, removes: [], adds: [], reopens: [], renames: [], unmappable: [], changed: [], modeSwitch: new Set() };
  if (!Array.isArray(body.options)) return out;
  // ⑤-2 옵션 줄 없는 상품 하나짜리 공고를 여러 상품으로 — 원래 상품 줄은 같은 이름으로 남겨야 한다(그 줄이 옵션 없이 참여한 사람·품절 멈춤을 이어받는다).
  //   이름이 다르면 "지우고 더함" 으로 읽혀 참여 기록이 이어지지 않는다 → 막고 안내(줄이 생긴 뒤에는 이름 바꾸기·지우기가 종전대로 된다)
  const p0 = baseRows.length ? baseRows[0].key.split('|')[0] : '';
  // (⑤-3 옵션 있음으로 바꾸기 — 원래 상품 이름의 옵션 줄을 보낸 것도 원래 상품을 남긴 것이다)
  if (soleVirtual && !body.options.some(o => o && typeof o === 'object' && (_bodyOptKey(o) === baseRows[0].key
      || (String(o.unitKind ?? o.unit_kind ?? '') !== 'product' && String(o.productName ?? o.product_name ?? '').replace(/\|/g, '').trim() === p0)))) {
    out.unmappable.push({ key: baseRows[0].key, label: `상품 더하기 — 원래 상품(「${p0}」) 줄을 같은 이름의 옵션 없는 상품으로 남겨 주세요(옵션 없는 공고를 여러 상품으로 바꿀 때)`, want: p0, got: '' });
    return out;
  }
  if (!products || !(liveCampOpts.length > 0 && baseRows.length > 0)) {
    // 오더 상품 구성과 공고 줄을 짝지을 수 없는 오더(상품 정보 없음 · 옛 형식 · 옵션 줄 없는 공고) — 화면이 공고 줄을 더하거나 지우거나
    //   마감·다시 열기를 하면 오더에 담을 수 없다(종전엔 공고 줄만 바뀌었다 · 검토 2026-10-21). 손대지 않은 저장은 통과.
    const live = new Map(liveCampOpts.map(r => [String(r.opt_key || ''), String(r.status || 'active') === 'closed' ? 'closed' : 'active']));
    const sent = new Map(body.options.filter(o => o && typeof o === 'object')
      .map(o => [String(o.optKey ?? o.opt_key ?? '').replace(/\|/g, '').trim(), o.status === 'closed' ? 'closed' : (o.status === 'active' ? 'active' : null)]));
    const diff = [...sent.keys()].some(k => !live.has(k)) || [...live.keys()].some(k => !sent.has(k))
      || [...sent].some(([k, st]) => st && live.has(k) && live.get(k) !== st);
    if (diff) out.unmappable.push({ key: 'options', label: '상품·옵션 더하기·지우기 — 이 리뷰오더는 상품 구성과 공고 줄을 짝지을 수 없어 공고에서 바꿀 수 없습니다(리뷰오더에서 바꿔 주세요)', want: '', got: '' });
    return out;
  }
  const sentKeys = new Map();
  for (const o of body.options) if (o && typeof o === 'object') sentKeys.set(_bodyOptKey(o), o);
  const baseByKey = new Map(baseRows.map((r, k) => [r.key, k]));
  const srcs = _rowSources(products);
  const hasOptRows = true;
  const prevOf = o => String(o.prevOptKey ?? o.prev_opt_key ?? '').replace(/\|/g, '').trim();
  const renamedFrom = new Set();
  // 맞바꾸기·이어 바꾸기(새 이름이 원래 있던 다른 줄 이름) — 한 번에 담지 않는다(재검토 2026-10-21: 금액·인원만 맞바뀌고 참여 기록은 옛 이름에 남았다)
  for (const [key, o] of sentKeys) {
    const prev = prevOf(o);
    const cur = String(o.optKey ?? o.opt_key ?? '').replace(/\|/g, '').trim();
    if (prev && prev !== cur && baseByKey.has(key)) {
      out.unmappable.push({ key, label: `이름 바꾸기(${prev} → ${cur}) — 새 이름이 원래 있던 다른 줄 이름과 같습니다. 맞바꾸기는 한 번에 할 수 없습니다(먼저 겹치지 않는 이름으로 저장한 뒤 다시 바꿔 주세요)`, want: key, got: prev });
    }
  }
  for (const [key, o] of sentKeys) {
    if (baseByKey.has(key)) continue;
    const prev = prevOf(o);
    const wasRow = prev && baseRows.find(r => (r.unit_kind === 'product' ? r.key.split('|')[0] === prev : r.key.split('|')[1] === prev));
    if (wasRow && !sentKeys.has(wasRow.key)) {
      // 7단계-④ ③ 이름 바꾸기 — 옵션 이름 · 상품 이름(옵션 없는 상품은 줄 이름이 곧 상품 이름)
      renamedFrom.add(wasRow.key);
      const k = baseByKey.get(wasRow.key);
      const [oldP, oldOpt] = wasRow.key.split('|');
      const newP = String(o.productName ?? o.product_name ?? '').replace(/\|/g, '').trim() || (wasRow.unit_kind === 'product' ? String(o.optKey ?? o.opt_key ?? '').trim() : oldP);
      const newOpt = wasRow.unit_kind === 'product' ? '' : String(o.optKey ?? o.opt_key ?? '').replace(/\|/g, '').trim();
      const src = srcs[k];
      const node = src && (src.j >= 0 ? products[src.i].options[src.j] : products[src.i]);
      const { optionKey: rawKey } = require('./sharedPatchPlan');
      const label = `이름 바꾸기(${prev} → ${String(o.optKey ?? o.opt_key ?? '').trim()})`;
      if (!src || srcs.length !== baseRows.length) { out.unmappable.push({ key, label: `${label} — 리뷰오더 상품 구성과 짝을 지을 수 없습니다`, want: key, got: wasRow.key }); continue; }
      // 마감 줄은 옵션 이름은 못 바꾼다 — 상품 이름만 바뀐 경우(같은 상품 다른 줄과 함께)는 허용(재검토 2026-10-21)
      if (wasRow.status === 'closed' && (wasRow.unit_kind === 'product' || newOpt !== oldOpt)) { out.unmappable.push({ key, label: `${label} — 마감된 옵션은 이름을 바꿀 수 없습니다`, want: key, got: wasRow.key }); continue; }
      if (newOpt && src.j >= 0 && (rawKey(node) !== oldOpt || (node && node.option_2))) {
        out.unmappable.push({ key, label: `${label} — 2단 옵션이거나 다른 상품과 이름이 겹친 옵션은 리뷰오더에서 바꿔 주세요`, want: key, got: wasRow.key }); continue;
      }
      if (!newP || (wasRow.unit_kind !== 'product' && !newOpt)) { out.unmappable.push({ key, label: `${label} — 이름을 비울 수 없습니다`, want: key, got: '' }); continue; }
      out.renames.push({ src, oldP, newP, oldOpt: wasRow.unit_kind === 'product' ? '' : oldOpt, newOpt, name: label });
      continue;
    }
    if (!hasOptRows) { out.unmappable.push({ key, label: '옵션 없는 공고에 상품·옵션 더하기 — 옵션 있음·없음 바꾸기와 함께 엽니다', want: key, got: '' }); continue; }
    const pName = String(o.productName ?? o.product_name ?? '').replace(/\|/g, '').trim();
    const unit = String(o.unitKind ?? o.unit_kind ?? '') === 'product' ? 'product' : 'option';
    const same = products.find(p => p && String(p.name || '').replace(/\|/g, '').trim() === (unit === 'product' ? (pName || String(o.optKey ?? o.opt_key ?? '').trim()) : pName));
    // ⑤-3 옵션 있음↔없음 — 같은 상품의 원래 줄을 모두 빼고 다른 방식의 줄을 보냈으면 그 상품의 방식 바꾸기다(참여자 검사는 공유 저장이 한다)
    const sameName = same ? String(same.name || '').replace(/\|/g, '').trim() : '';
    const sameRows = same ? baseRows.filter(r => r.key.split('|')[0] === sameName) : [];
    const sameHasOpts = !!(same && Array.isArray(same.options) && same.options.length);
    if (same && sameRows.length && sameRows.every(r => !sentKeys.has(r.key) && !renamedFrom.has(r.key))
        && (unit === 'product' ? sameHasOpts : !sameHasOpts)) {
      out.modeSwitch.add(sameName);
      out.adds.push(o);
      continue;
    }
    if (same && (unit === 'product' || !(Array.isArray(same.options) && same.options.length))) {
      out.unmappable.push({ key, label: unit === 'product'
        ? `상품 추가(${pName}) — 같은 이름의 상품이 이미 있습니다`
        : `옵션 추가(${pName}) — 옵션 없는 상품에 옵션 더하기는 옵션 있음·없음 바꾸기와 함께 엽니다`, want: key, got: '' });
      continue;
    }
    out.adds.push(o);
  }
  if (hasOptRows) {
    baseRows.forEach((r, k) => {
      if (sentKeys.has(r.key) || renamedFrom.has(r.key)) return;
      out.removes.push({ src: srcs[k], name: r.name, closed: r.status === 'closed' });
    });
    for (const [key, o] of sentKeys) {
      const k = baseByKey.get(key);
      if (k === undefined) continue;
      const st = o.status === 'closed' ? 'closed' : (o.status === 'active' ? 'active' : null);
      if (!st || st === baseRows[k].status) continue;
      if (st === 'active') out.reopens.push({ src: srcs[k], name: baseRows[k].name, o });
      else out.unmappable.push({ key, label: `마감(${baseRows[k].name}) — 참여자가 있는 옵션은 지우면 마감으로 남습니다. 지우기로 해 주세요`, want: 'closed', got: 'active' });
    }
  }
  if (srcs.length !== baseRows.length && (out.removes.length || out.reopens.length)) {
    out.unmappable.push({ key: 'options', label: '상품·옵션 — 리뷰오더 상품 구성과 공고 줄을 짝지을 수 없습니다', want: '', got: '' });
  }
  // 상품 이름은 그 상품의 모든 줄에서 같이 바뀌어야 한다(일부 줄만 바꾸면 상품이 둘로 갈린다)
  const pRen = new Map();
  for (const r of out.renames) if (r.newP !== r.oldP) {
    if (pRen.has(r.oldP) && pRen.get(r.oldP) !== r.newP) out.unmappable.push({ key: r.oldP, label: `상품 이름(${r.oldP}) — 옵션마다 다른 이름으로 바꿀 수 없습니다`, want: r.newP, got: pRen.get(r.oldP) });
    pRen.set(r.oldP, r.newP);
  }
  for (const [oldP] of pRen) {
    const rowsOfP = baseRows.filter(r => r.key.split('|')[0] === oldP);
    if (rowsOfP.some(r => !renamedFrom.has(r.key))) out.unmappable.push({ key: oldP, label: `상품 이름(${oldP}) — 그 상품의 모든 옵션에서 같이 바꿔 주세요`, want: pRen.get(oldP), got: oldP });
  }
  for (const r of out.renames) if (_hasTiers(products[r.src.i])) out.unmappable.push({ key: r.name, label: `${r.name} — 구매수량 단계 상품은 이름을 바꿀 수 없습니다`, want: '', got: '' });
  for (const r of out.removes) if (_hasTiers(products[r.src.i])) out.unmappable.push({ key: r.name, label: `${r.name} — 구매수량 단계 상품은 접수 뒤 더하거나 지울 수 없습니다`, want: '', got: '' });
  out.guideInflow = guideInflow;
  for (const n of out.modeSwitch) if (_hasTiers(products.find(p => p && String(p.name || '').replace(/\|/g, '').trim() === n))) {
    out.unmappable.push({ key: n, label: `${n} — 구매수량 단계 상품은 옵션 있음·없음을 바꿀 수 없습니다`, want: '', got: '' });
  }
  out.any = out.adds.length + out.removes.length + out.reopens.length + out.renames.length > 0;
  out.modeSwitch.forEach(n => out.changed.push(`옵션 있음·없음(${n})`));
  out.renames.forEach(r => out.changed.push(r.name));
  out.removes.filter(r => !out.modeSwitch.has(String(r.name || '').split(' / ')[0].trim())).forEach(r => out.changed.push(`삭제(${r.name})`));
  out.adds.forEach(o => out.changed.push(`추가(${String(o.optKey ?? o.opt_key ?? o.productName ?? '').trim()})`));
  out.reopens.forEach(r => out.changed.push(`다시 열기(${r.name})`));
  return out;
}

/** 구조 계획을 상품 구성 사본(금액·인원 계획까지 반영된 것)에 적용한다. 자리(src)는 원래 상품 구성 기준이라 같은 사본의 노드 참조로 옮긴다. */
function applyStructurePlan(ed, st) {
  const int = v => Math.max(0, Math.floor(Number(v) || 0));
  const { canonGuide } = require('./guideCanon');
  const dropNodes = new Set();
  // 7단계-④ ③ 이름 바꾸기 먼저(자리 번호는 원래 상품 구성 기준) — 원래 이름을 실어 보낸다(공유 저장이 같은 줄로 잇는다)
  const prodRenamed = new Set();   // 이번 계획에서 원래 이름을 이미 적은 상품(같은 상품의 다른 줄이 바뀐 이름을 원래 이름으로 덮지 않게)
  for (const r of st.renames || []) {
    const prod = r.src && ed[r.src.i];
    if (!prod) continue;
    if (r.newOpt && r.src.j >= 0 && r.newOpt !== r.oldOpt) {
      const node = prod.options[r.src.j];
      const { optionKey: rawKey } = require('./sharedPatchPlan');
      node.prev_label = rawKey(node);   // 항상 지금 이름 — 예전에 남은 원래 이름 표시를 쓰지 않는다(재검토 2026-10-21)
      node.label = r.newOpt;
      node.option_1 = { ...(node.option_1 && typeof node.option_1 === 'object' ? node.option_1 : { name: '옵션' }), value: r.newOpt };
    }
    if (r.newP !== r.oldP && !prodRenamed.has(prod)) {
      prod.prev_name = String(prod.name || '').trim();   // 지금 이름(예전에 남은 표시를 쓰지 않는다)
      prod.name = r.newP;
      prodRenamed.add(prod);
    }
  }
  // ⑤-3 방식을 바꾸는 상품은 지우지 않고 그 자리에서 모양만 바꾼다(이름·주소·자리 유지 — 공유 저장이 같은 상품의 방식 바꾸기로 읽는다)
  const switchSet = st.modeSwitch instanceof Set ? st.modeSwitch : new Set();
  const nameOf0 = p => String(p && p.name || '').replace(/\|/g, '').trim();
  const switching = new Set();
  for (const r of st.removes) {
    const prod = r.src && ed[r.src.i];
    if (!prod) continue;
    if (switchSet.has(nameOf0(prod))) { switching.add(prod); continue; }
    dropNodes.add(r.src.j >= 0 ? prod.options[r.src.j] : prod);
  }
  for (const prod of switching) {
    const toOpt = !(Array.isArray(prod.options) && prod.options.length);
    prod.product_mode = toOpt ? 'opt' : 'none';
    prod.options = [];
    prod.base = { ...(prod.base && typeof prod.base === 'object' ? prod.base : {}), pay: 0, count: 0, daily: 0, review_type_mix: [] };
    if (prod.base.daily_limit !== undefined) prod.base.daily_limit = 0;
    if (prod.base.dailyLimit !== undefined) prod.base.dailyLimit = 0;
  }
  for (const r of st.reopens) {
    const prod = r.src && ed[r.src.i];
    if (!prod) continue;
    const node = r.src.j >= 0 ? prod.options[r.src.j] : prod;
    delete node.closed;
    const tgt = r.src.j >= 0 ? node : (prod.base = prod.base && typeof prod.base === 'object' ? prod.base : {});
    const rt = r.o.recruitTotal ?? r.o.recruit_total, dl = r.o.dailyLimit ?? r.o.daily_limit;
    if (rt !== undefined) tgt.count = int(rt);
    if (dl !== undefined) _setDaily(tgt, int(dl));
  }
  let list = ed.filter(p => !dropNodes.has(p)).map(p => {
    if (switching.has(p) || !Array.isArray(p.options) || !p.options.length) return p;
    const kept = p.options.filter(o => !dropNodes.has(o));
    return kept.length ? { ...p, options: kept } : null;   // 옵션을 다 지운 상품 = 상품째 지움
  }).filter(Boolean);
  const nameOf = p => String(p && p.name || '').replace(/\|/g, '').trim();
  for (const o of st.adds) {
    const pName = String(o.productName ?? o.product_name ?? '').replace(/\|/g, '').trim();
    const unit = String(o.unitKind ?? o.unit_kind ?? '') === 'product' ? 'product' : 'option';
    const optKey = String(o.optKey ?? o.opt_key ?? '').replace(/\|/g, '').trim();
    const pay = int(o.payAmount ?? o.pay_amount), count = int(o.recruitTotal ?? o.recruit_total), daily = int(o.dailyLimit ?? o.daily_limit);
    const mix = _mixArray(o.reviewTypeMix ?? o.review_type_mix);
    const url = String(o.optionUrl ?? o.option_url ?? '').trim();
    const g = canonGuide(o.inflowGuideHtml ?? o.inflow_guide_html ?? '', o.inflowGuideImages ?? o.inflow_guide_images ?? []);
    const guide = _rowInflow(o, null, st.guideInflow) === 'guide' && (g.text || g.images.length) ? { guide: { text: g.text, images: g.images } } : {};   // 결정 333 — 줄이 실제로 쓰는 유입방식
    if (unit === 'product') {
      const sw = list.find(p => switching.has(p) && nameOf(p) === (pName || optKey) && p.product_mode === 'none');
      if (sw) { sw.base = { ...sw.base, pay, count, daily, review_type_mix: mix }; _setDaily(sw.base, daily); if (guide.guide) sw.guide = guide.guide; continue; }
      list.push({ name: pName || optKey, url, option_schema_version: 2, product_mode: 'none', ...guide,
        base: { pay, count, daily, review_type_mix: mix }, options: [] });
      continue;
    }
    const opt = { option_1: { name: '옵션', value: optKey }, label: optKey, url, pay, count, daily, review_type_mix: mix, ...guide };
    const at = list.findIndex(p => nameOf(p) === pName && ((Array.isArray(p.options) && p.options.length) || (switching.has(p) && p.product_mode === 'opt')));
    if (at >= 0) list[at] = { ...list[at], options: [...list[at].options, opt] };
    else list.push({ name: pName, url, option_schema_version: 2, product_mode: 'opt', base: { pay: 0, count: 0, daily: 0, review_type_mix: [] }, options: [opt] });
  }
  let total = 0, daily = 0;
  for (const p of list) {
    const opts = Array.isArray(p.options) ? p.options : [];
    const b0 = p.base && typeof p.base === 'object' ? p.base : {};
    if (opts.length) for (const op of opts) { total += int(op.count); daily += int(op.daily ?? op.daily_limit ?? op.dailyLimit); }
    else { total += int(b0.count); daily += int(b0.daily ?? b0.daily_limit ?? b0.dailyLimit); }
  }
  return { products: list, total, daily };
}

/** 마감 줄(참여한 수로 굳은 옵션·상품)의 인원 합 — 공고 창 총모집은 열린 줄만 더한 값이라(진행상품 표 규칙) 오더 총모집과 비교하기 전에 더한다. */
function closedCountSum(products) {
  const int = v => Math.max(0, Math.floor(Number(v) || 0));
  return (Array.isArray(products) ? products : []).reduce((a, p) => {
    if (!p || typeof p !== 'object') return a;
    const opts = Array.isArray(p.options) ? p.options : [];
    if (opts.length) return a + opts.filter(o => o && o.closed === true).reduce((x, o) => x + int(o.count), 0);
    return a + (p.closed === true ? int(p.base && p.base.count) : 0);
  }, 0);
}

/**
 * @param {{ baseState:object, camp:object, body:object, campOptions?:object[] }} p
 * @returns {{ mine:object, changed:string[], unmappable:Array<{key,label,want,got}>, keepProductLines:boolean }}
 * 338: own work_detail.dualChannelProduct만 구매처별 역계획으로 읽는다. 기존 단일 상품의 이름·공통 가이드는
 * 보존하고 channels와 base.pay를 함께 계획한다. 인원·일건수는 기존 계획을 재사용하며, 실제 저장 기본닫힘은 그대로다.
 */
function planCampaignMoneyEdit({ baseState, camp, body, campOptions = [] }) {
  const { projectOrderToCampaign } = require('./orderToCampaignProjection');
  const { distinctAmountsInText } = require('../services/campaignPayAmountSync.service');
  const base = JSON.parse(JSON.stringify(baseState || {}));
  let b = body || {};
  // 공고 창은 열린 줄 중 하나라도 일건수가 비면(0) 일 진행 건수를 0 으로 보낸다(진행상품 표 규칙 — "모름") — 0 으로 바꿨다고 읽지 않는다(검토 2026-10-21)
  if (Array.isArray(b.options) && Number(b.daily_limit) === 0 && b.daily_limit !== '' && b.daily_limit !== null
      && b.options.some(o => o && o.status !== 'closed' && !(Number(o.dailyLimit ?? o.daily_limit) > 0))) {
    b = { ...b }; delete b.daily_limit;
  }
  const mine = {};
  const changed = [];
  const unmappable = [];
  let keepProductLines = false;

  const products = _parseProducts(base.product_options_json);
  // 구매처별 설정은 명시한 화면만 읽는다. 검증 통과는 실제 공유 저장 허용이 아니다(338).
  const dualSent = b.work_detail && typeof b.work_detail === 'object'
    && Object.prototype.hasOwnProperty.call(b.work_detail, 'dualChannelProduct');
  let dualProduct = null;
  if (dualSent) {
    try {
      dualProduct = normalizeDualChannelProduct(b.work_detail.dualChannelProduct);
      if (!products || products.length !== 1) throw new Error('기준 상품을 하나로 짝지을 수 없습니다.');
      normalizeDualChannelProduct(products[0]);
      // 결정 285: 남은 단위가 양쪽 하나이고, 이름 포함 또는 비어 있지 않은 같은 메인 주소가 있어야 한다.
      const name = p => String(p.name || '').replace(/\s/g, '');
      const a = name(products[0]), z = name(dualProduct);
      const sameUrl = _t(products[0].url) && _t(products[0].url) === _t(dualProduct.url);
      if (!(a && z && (a.includes(z) || z.includes(a))) && !sameUrl) {
        throw new Error('기준 상품과 이름·주소로 같은 상품임을 확인할 수 없습니다.');
      }
      const live = (campOptions || []).filter(r => String(r.status || '') !== 'deleted');
      if (live.length > 1 || live.some(r => r.unit_kind !== 'product' || r.status === 'closed')) {
        throw new Error('기존 선택지 구조를 구매처 설정과 함께 바꿀 수 없습니다.');
      }
      if (live.length) {
        const n = String(live[0].product_name || live[0].opt_key || '').replace(/\s/g, '');
        const url = _t(live[0].product_url || live[0].option_url);
        if (!(n && [a, z].some(x => x && (x.includes(n) || n.includes(x))))
            && !(url && [products[0].url, dualProduct.url].some(x => _t(x) === url))) {
          throw new Error('기존 선택지 원장을 같은 상품 단위로 짝지을 수 없습니다.');
        }
      }
      b = { ...b };
      const sentTop = v => v !== undefined && v !== null && v !== '';
      if (sentTop(b.recruit_total) && CANON.int(b.recruit_total) !== String(dualProduct.base.count)) {
        throw new Error('총모집과 구매처 상품의 사람 수가 다릅니다.');
      }
      b.recruit_total = dualProduct.base.count;
      if (Object.prototype.hasOwnProperty.call(dualProduct.base, 'daily')) {
        const raw = dualProduct.base.daily;
        const daily = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw;
        if (!Number.isSafeInteger(daily) || daily < 0 || daily > 100000) throw new Error('상품 일건수는 0~100000 정수여야 합니다.');
        if (sentTop(b.daily_limit) && CANON.int(b.daily_limit) !== String(daily)) throw new Error('일 진행 건수와 상품 일건수가 다릅니다.');
        b.daily_limit = daily;
      }
      if (Object.prototype.hasOwnProperty.call(dualProduct.base, 'review_type_mix')) {
        const mix = _mixArray(dualProduct.base.review_type_mix);
        if (b.review_type_mix !== undefined && CANON.reviewTypeMix(_mixArray(b.review_type_mix)) !== CANON.reviewTypeMix(mix)) {
          throw new Error('리뷰타입 혼합 수량과 상품 기본 수량이 다릅니다.');
        }
        b.review_type_mix = mix;
      }
      if (Object.prototype.hasOwnProperty.call(b, 'options')) {
        if (!Array.isArray(b.options) || b.options.length > 1 || (live.length && !b.options.length)) {
          throw new Error('구매처 설정과 상품·옵션 추가·삭제를 함께 계획할 수 없습니다.');
        }
        if (b.options.length) {
          const row = b.options[0];
          const pn = _t(row && (row.productName ?? row.product_name));
          const key = _t(row && (row.optKey ?? row.opt_key));
          const prev = _t(row && (row.prevOptKey ?? row.prev_opt_key));
          if (!row || (row.unitKind ?? row.unit_kind) !== 'product'
              || ![products[0].name, dualProduct.name].some(n => _t(n) === pn)
              || (key && key !== pn) || (prev && prev !== key)
              || ['closed', 'deleted'].includes(row.status)) {
            throw new Error('같은 옵션 없는 상품 단위 하나만 계획할 수 있습니다.');
          }
          const pay = row.payAmount ?? row.pay_amount;
          const count = row.recruitTotal ?? row.recruit_total;
          const daily = row.dailyLimit ?? row.daily_limit;
          const mix = row.reviewTypeMix ?? row.review_type_mix;
          if ((pay !== undefined && CANON.int(pay) !== String(dualProduct.base.pay))
              || (count !== undefined && CANON.int(count) !== String(dualProduct.base.count))
              || (daily !== undefined && sentTop(b.daily_limit) && CANON.int(daily) !== CANON.int(b.daily_limit))
              || (mix !== undefined && b.review_type_mix !== undefined && CANON.reviewTypeMix(_mixArray(mix)) !== CANON.reviewTypeMix(_mixArray(b.review_type_mix)))) {
            throw new Error('선택지 금액·인원과 구매처 상품 기본값이 다릅니다.');
          }
          // 시스템별 이름은 보존하고, 동일 상품의 숫자·가이드·주소 계획만 기존 계산에 얹는다.
          b.options = [{ ...row, productName: products[0].name, optKey: products[0].name,
            payAmount: dualProduct.base.pay, recruitTotal: dualProduct.base.count,
            ...(daily === undefined && b.daily_limit !== undefined ? { dailyLimit: b.daily_limit } : {}),
            ...(b.review_type_mix !== undefined ? { reviewTypeMix: b.review_type_mix } : {}) }];
        }
      }
    } catch (err) {
      return { mine: {}, changed: [], unmappable: [{ key: 'dualChannelProduct', label: `구매처별 설정 — ${err.message}`, want: '', got: '' }], keepProductLines: false };
    }
  }
  // ① 리뷰비 — 구매처 상품 검증 뒤에 투영한다(깨진 기준 상품도 예외 대신 전체 거부).
  if (b.review_fee !== undefined && b.review_fee !== null) {
    const sent = CANON.int(b.review_fee);
    const was = CANON.int(_woCampaignPrefill(JSON.parse(JSON.stringify(base))).review_fee);
    if (sent !== was) { mine.review_fee = Number(sent) || 0; changed.push('리뷰비'); }
  }
  const baseRows = projectOrderToCampaign(base).options;
  const dbCampOpts = (campOptions || []).filter(r => String(r.status || '') !== 'deleted');
  // 원장 없는 단일 상품도 같은 줄 계산을 재사용한다. 구조 계획의 추가·삭제는 위에서 금지했다.
  const liveCampOpts = dualSent && !dbCampOpts.length && Array.isArray(b.options) && b.options.length === 1
    ? baseRows.map(r => ({ opt_key: products[0].name, product_name: products[0].name, unit_kind: 'product',
      pay_amount: r.pay_amount, recruit_total: r.recruit_total, daily_limit: r.daily_limit, status: r.status })) : dbCampOpts;
  let edited = null;
  if (dualProduct && (CANON.json(dualProduct.channels) !== CANON.json(normalizeDualChannelProduct(products[0]).channels)
      || CANON.int(dualProduct.base.pay) !== CANON.int(products[0].base.pay))) {
    edited = JSON.parse(JSON.stringify(products));
    edited[0].channels = dualProduct.channels;
    edited[0].base.pay = dualProduct.base.pay;
    changed.push('구매처별 설정');
  }
  const want = new Map();   // 줄 열쇠 → 화면이 보낸 금액
  if (dualProduct && baseRows.length === 1) want.set(baseRows[0].key, String(dualProduct.base.pay));
  const guideWant = new Map();   // 줄 열쇠 → 화면이 보낸 가이드(투영 비교 모양)
  const urlWant = new Map();     // 줄 열쇠 → {option_url?, product_url?} 화면이 보낸 주소(결정 277)
  const prodUrlSet = new Map();  // 상품 자리 i → 새 상품 주소(같은 상품의 줄끼리 다르면 담을 수 없다)
  const wdIn = b.work_detail && typeof b.work_detail === 'object' && b.work_detail.inflowType !== undefined ? b.work_detail.inflowType : base.inflow_type;
  const guideInflow = String(wdIn || '').trim() === 'guide';

  if (Array.isArray(b.options) && baseRows.length && liveCampOpts.length) {
    // ② 옵션 있는 공고 — 옵션표 금액
    const byKey = new Map(baseRows.map((r, k) => [r.key, k]));
    const srcs = products ? _rowSources(products) : [];
    // ── 결정 277: 옵션 주소 · 상품 메인 주소 → 오더 url(줄 k = 기준 투영의 그 줄 · 이름을 바꾼 줄은 원래 이름의 줄) ──
    const planUrlRow = (k, o, key) => {
      const src = srcs[k];
      const dbRowU = liveCampOpts.find(r => String(r.opt_key || '') === String(o.optKey ?? o.opt_key ?? '').trim()
        || (String(o.unitKind ?? o.unit_kind ?? '') === 'product' && String(r.opt_key || '') === String(o.productName ?? o.product_name ?? '').trim()));
      const u = _planUrlEdit({ products, src, srcCount: srcs.length, rowCount: baseRows.length, o, row: baseRows[k], dbRow: dbRowU, name: baseRows[k].name });
      if (u.unmappable) unmappable.push({ key, ...u.unmappable });
      else if (u.opt !== undefined || u.prod !== undefined) {
        if (!edited) edited = JSON.parse(JSON.stringify(products));
        const w = {};
        if (u.unitProduct) {
          edited[src.i].url = u.prod; w.option_url = u.prod; w.product_url = u.prod;
          prodUrlSet.set(src.i, u.prod);
        } else {
          if (u.opt !== undefined) { edited[src.i].options[src.j].url = u.opt; w.option_url = u.opt; }
          if (u.prod !== undefined) {
            if (prodUrlSet.has(src.i) && prodUrlSet.get(src.i) !== u.prod) unmappable.push({ key, label: `상품 주소(${String(products[src.i].name || '')}) — 같은 상품의 줄마다 다른 주소`, want: u.prod, got: prodUrlSet.get(src.i) });
            prodUrlSet.set(src.i, u.prod);
            edited[src.i].url = u.prod; w.product_url = u.prod;
          }
        }
        urlWant.set(key, w);
        changed.push(`주소(${baseRows[k].name})`);
      }
    };
    for (const o of b.options) {
      if (!o || typeof o !== 'object') continue;
      const key = _bodyOptKey(o);
      const k = byKey.get(key);
      if (k === undefined) {
        // 오더에 없는 줄 — 이름을 바꾼 줄이면 원래 줄(prevOptKey)의 금액과 같아야 한다. 이름과 금액을 함께 바꾸면 오더와 짝을 지을 수 없다
        // (옵션 저장이 금액을 그대로 써 오더·공고가 갈라진다 · 검토 2026-10-20). 새로 더한 줄(원래 줄 없음)은 공고 전용이라 그대로 둔다.
        const prev = String(o.prevOptKey ?? o.prev_opt_key ?? '').replace(/\|/g, '').trim();
        const was = prev ? liveCampOpts.find(r => String(r.opt_key || '') === prev) : null;
        const pay = Math.max(0, Math.floor(Number(o.payAmount ?? o.pay_amount) || 0));
        if (was && CANON.int(pay) !== CANON.int(was.pay_amount)) {
          unmappable.push({ key, label: `결제금액(${prev} → ${String(o.optKey || '').trim()}) — 이름과 금액을 함께 바꿈`, want: String(pay), got: CANON.int(was.pay_amount) });
        }
        // 이름을 바꾼 줄의 주소 — 원래 이름의 줄 자리로(이름 바꾸기는 뒤의 구조 계획이 같은 사본에 얹는다 · 맞추기 화면에서 이름·주소를 함께 고르는 경우)
        if (prev) {
          const unitP = String(o.unitKind ?? o.unit_kind ?? '') === 'product';
          const pn = String(o.productName ?? o.product_name ?? '').replace(/\|/g, '').trim();
          const kPrev = byKey.get(unitP ? `${prev}|` : `${pn}|${prev}`);
          if (kPrev !== undefined) planUrlRow(kPrev, { ...o, optKey: prev, productName: unitP ? prev : pn }, baseRows[kPrev].key);
        }
        continue;
      }
      const src = srcs[k];
      // ── 6단계: 선택지 유입가이드(가이드유입 줄만 — 링크유입 줄의 가이드는 오더가 싣지 않는 공고 전용 값) ──
      //   ★ 결정 333 — 판정은 그 줄이 실제로 쓰는 유입방식(줄 값 → 없으면 그 상품의 오더 값 → 공고 전체 값)
      if (_rowInflow(o, products && src ? products[src.i] : null, guideInflow) === 'guide' && (o.inflowGuideHtml !== undefined || o.inflowGuideImages !== undefined)) {
        const dbRow = liveCampOpts.find(r => String(r.opt_key || '') === String(o.optKey ?? o.opt_key ?? '').trim());
        const gEdit = _planGuideEdit({ products, src, srcCount: srcs.length, rowCount: baseRows.length, o, name: baseRows[k].name, baseRow: baseRows[k], dbRow });
        if (gEdit.unmappable) unmappable.push({ key, ...gEdit.unmappable });
        else if (gEdit.guide !== undefined) {
          if (!edited) edited = JSON.parse(JSON.stringify(products));
          _setGuide(edited, gEdit.target, gEdit.guide);
          guideWant.set(key, gEdit.wantKey);
          changed.push(`유입가이드(${baseRows[k].name})`);
        }
      }
      planUrlRow(k, o, key);
      const pay = Math.max(0, Math.floor(Number(o.payAmount ?? o.pay_amount) || 0));
      if (CANON.int(pay) === baseRows[k].pay_amount) continue;  // 손대지 않음
      const label = `결제금액(${baseRows[k].name})`;
      if (!products || !src || srcs.length !== baseRows.length) { unmappable.push({ key, label, want: String(pay), got: baseRows[k].pay_amount }); continue; }
      if (_hasTiers(products[src.i])) { unmappable.push({ key, label: `${label} — 구매수량 단계 상품`, want: String(pay), got: baseRows[k].pay_amount }); continue; }
      if (!edited) edited = JSON.parse(JSON.stringify(products));
      _setPay(edited, src, pay);
      want.set(key, CANON.int(pay));
      changed.push(label);
    }
    if (edited) {
      const after = new Map(projectOrderToCampaign({ ...base, product_options_json: JSON.stringify(edited) }).options.map(r => [r.key, r]));
      baseRows.forEach((r, idx) => {
        const got = after.get(r.key);
        const expect = want.has(r.key) ? want.get(r.key) : r.pay_amount;
        if (!got || got.pay_amount !== expect) unmappable.push({ key: r.key, label: `결제금액(${r.name})`, want: expect, got: got ? got.pay_amount : '' });
        // 가이드 왕복 — 되돌린 오더 값을 다시 투영하면 화면이 보낸 {글, 사진} 이 그대로 나와야 한다(안 바꾼 줄은 그대로여야 한다)
        const gotGuide = got ? JSON.stringify([got.inflow_guide_html, got.inflow_guide_images]) : '';
        const expectGuide = guideWant.has(r.key) ? guideWant.get(r.key) : JSON.stringify([r.inflow_guide_html, r.inflow_guide_images]);
        if (gotGuide !== expectGuide) unmappable.push({ key: r.key, label: `유입가이드(${r.name})`, want: expectGuide, got: gotGuide });
        // 주소 왕복(결정 277) — 화면이 보낸 주소가 그대로 나와야 한다. 상품 주소를 바꾼 상품의 다른 줄은 그 주소를 따라가는 것이 맞다
        //   (옵션 주소가 빈 옵션 줄은 상품 주소로 접힌다 — 화면은 그 줄의 옛 주소를 보냈으므로 여기서 걸러 새로고침을 받는다).
        if (got && urlWant.size) {
          const uw = urlWant.get(r.key) || {};
          // 오더에서 옵션 주소가 빈 옵션 줄 = 상품 주소를 따라가는 줄 — 상품 주소를 바꾸면 그 줄 주소도 새 상품 주소가 되는 것이 맞다(막지 않는다)
          const sr = srcs[idx];
          const follows = uw.option_url === undefined && sr && sr.j >= 0 && products[sr.i] && products[sr.i].options[sr.j]
            && !String(products[sr.i].options[sr.j].url || '').trim() && prodUrlSet.has(sr.i);
          const expOpt = uw.option_url !== undefined ? uw.option_url : (follows ? prodUrlSet.get(sr.i) : r.option_url);
          if (got.option_url !== expOpt) unmappable.push({ key: r.key, label: `옵션 주소(${r.name}) — 리뷰오더에서 이 옵션 주소가 비어 상품 주소를 따라갑니다. 옵션 주소를 직접 넣어 주세요`, want: expOpt, got: got.option_url });
          if (uw.product_url !== undefined && got.product_url !== uw.product_url) unmappable.push({ key: r.key, label: `상품 주소(${r.name})`, want: uw.product_url, got: got.product_url });
        }
      });
      // 첫 상품 주소가 바뀌면 오더 상품 페이지 칸(product_url — 작업표 구매채널·링크유입 랜딩의 재료)도 같이 — 그 칸이 첫 상품 주소와 같았을 때만
      if (edited && prodUrlSet.has(0) && products && products[0] && String(base.product_url || '').trim() === String(products[0].url || '').trim()) {
        mine.product_url = prodUrlSet.get(0);
      }
    }
  } else if (!dualSent && !liveCampOpts.length && b.work_detail && typeof b.work_detail === 'object'
      && Object.prototype.hasOwnProperty.call(b.work_detail, 'productLines')) {
    // ③ 옵션 없는 공고(공고 옵션 줄 0개 — 단일 상품은 발행 프리필이 줄을 만들어도 공고에는 저장하지 않는다) — 상품 안내 글의 금액
    const wd = (camp && camp.work_detail && typeof camp.work_detail === 'object') ? camp.work_detail : {};
    const sentAmts = distinctAmountsInText(b.work_detail.productLines);
    const nowAmts = distinctAmountsInText(wd.productLines);
    const baseAmts = _payAmountsFromWorkOrder(base.product_options_json).distinct;
    const same = (x, y) => x.length === y.length && x.every((v, i) => v === y[i]);
    if (!same(sentAmts, nowAmts)) {
      if (same(sentAmts, baseAmts) && !same(nowAmts, baseAmts)) {
        // 창을 연 뒤 리뷰오더에서 바뀐 금액 — 지금 값 유지. 단 금액 말고 다른 문장까지 고쳤으면 통째 유지가 그 수정을 버리므로 새로고침을 받는다(검토 2026-10-20).
        const stripAmt = t => String(t == null ? '' : t).replace(/결제금액\s*[\d,]+\s*원/g, '결제금액 #원').replace(/\s+/g, ' ').trim();
        if (stripAmt(b.work_detail.productLines) === stripAmt(wd.productLines)) keepProductLines = true;
        else unmappable.push({ key: 'productLines', label: '상품 안내 — 창을 연 뒤 리뷰오더에서 금액이 바뀌었습니다. 새로고침한 뒤 다시 고쳐 주세요', want: sentAmts.join(','), got: nowAmts.join(',') });
      }
      else {
        const units = _payAmountsFromWorkOrder(base.product_options_json).units;
        const label = '결제금액';
        if (sentAmts.length !== 1 || !products || units.length !== 1 || _hasTiers(products.find(p => p && String(p.name || '').replace(/\|/g, '').trim() === units[0].productName))) {
          unmappable.push({ key: 'productLines', label: `${label} — 상품 안내에 금액이 여러 개이거나 상품이 둘 이상`, want: sentAmts.join(','), got: nowAmts.join(',') });
        } else {
          const srcs = _rowSources(products);
          if (srcs.length !== 1) unmappable.push({ key: 'productLines', label, want: String(sentAmts[0]), got: nowAmts.join(',') });
          else {
            edited = JSON.parse(JSON.stringify(products));
            _setPay(edited, srcs[0], sentAmts[0]);
            if (_payAmountsFromWorkOrder(JSON.stringify(edited)).single !== sentAmts[0]) {
              unmappable.push({ key: 'productLines', label, want: String(sentAmts[0]), got: nowAmts.join(',') });
              edited = null;
            } else changed.push(label);
          }
        }
      }
    }
  }
  // ⑤ 7단계-③ 주말 제외 — 참·거짓을 보냈고 기준(창을 연 버전)과 다를 때만(안 보냄 = 손대지 않음)
  //   ★ "바꿨다" = 기준(오더)과도 지금 공고 값과도 다를 때 — 공고 창은 공고 값으로 열린다. 오더·공고가 이미 갈라진 공고에서 손대지 않은 저장이
  //     오더를 공고 값으로 뒤집지 않게(검토 2026-10-21). 오더 값으로 되돌리는 토글은 공유 저장이 쓸 게 없어 공고 칸만 맞춘다(campaign.routes).
  if (typeof b.skip_weekends === 'boolean' && b.skip_weekends !== (CANON.bool(base.skip_weekends) === '1')
      && b.skip_weekends !== ((camp || {}).skip_weekends === true)) {
    mine.skip_weekends = b.skip_weekends;
    changed.push('주말 제외');
  }
  // ⑦ 7단계-④ ④ 리뷰타입 — 기준(오더)과도 지금 공고 값과도 다를 때만(주말과 같은 규칙 · 창은 공고 값으로 열린다). 오더는 인트라넷 표기(포토·혼합·자율리뷰)로.
  if (b.review_type !== undefined && b.review_type !== null) {
    const want = CANON.reviewType(b.review_type);
    if (want !== CANON.reviewType(base.review_type) && want !== CANON.reviewType((camp || {}).review_type)) {
      const { reviewTypeLabel } = require('./reviewType');
      mine.review_type = want ? (reviewTypeLabel(want) || String(b.review_type)) : '자율리뷰';
      changed.push('리뷰타입');
    }
  }
  // ⑧ 7단계-④ ⑤ 배송 한 종류 — 리뷰타입과 같은 규칙(기준(오더)과도 지금 공고 값과도 다를 때만). 오더는 기본형 그대로(실배송·빈박스·택배발송대행·직접배송(가구 등)).
  //   혼합·회수가 끼는 변경은 여기 오기 전에 structureBlocked 가 "새 리뷰오더로" 로 막는다.
  if (b.delivery_type !== undefined && b.delivery_type !== null) {
    const { deliveryBaseType } = require('./deliveryType');
    const want = deliveryBaseType(b.delivery_type);
    if (want && want !== deliveryBaseType(base.delivery_type) && want !== deliveryBaseType((camp || {}).delivery_type)) {
      mine.delivery_type = want;
      changed.push('배송 방식');
    }
  }
  // ⑥ 7단계-④ 상품·옵션 더하기·지우기·다시 열기(판정 — 반영은 금액·인원 계획 뒤)
  // ⑤-2 옵션 줄 없는 공고 — 상품 하나짜리면 그 상품 줄이 있는 것처럼 짝짓는다(저장 때 공유 저장이 실제 줄을 먼저 만든다 · _adoptSoleProductInTx).
  //   화면이 옵션표를 보낸 저장만 — 옵션 없는 모드 저장(빈 목록)은 손대지 않은 저장이다. 인원 계획도 같은 줄로 본다(안 그러면 총모집이 원래 상품 인원으로 읽힌다).
  const soleVirtual = !liveCampOpts.length && !!products && baseRows.length === 1 && baseRows[0].unit_kind === 'product'
    && Array.isArray(b.options) && b.options.some(o => o && typeof o === 'object');
  const liveForPlan = dualSent && !Array.isArray(b.options) ? [] : soleVirtual
    ? [{ opt_key: baseRows[0].key.split('|')[0], status: 'active', recruit_total: baseRows[0].recruit_total, daily_limit: baseRows[0].daily_limit }] : liveCampOpts;
  const st = _planStructureEdit({ products, baseRows, body: b, guideInflow, soleVirtual, liveCampOpts: liveForPlan });
  unmappable.push(...st.unmappable);
  // ④ 7단계-② 인원·일건수·리뷰타입 혼합 수량 — 공고 창 총모집(열린 줄만)에 마감 줄 인원을 더해 오더 총모집과 같은 기준으로
  const baseClosed = closedCountSum(products);
  const sentRt = b.recruit_total !== undefined && b.recruit_total !== null && b.recruit_total !== '';
  const bq = baseClosed && sentRt ? { ...b, recruit_total: Math.max(0, Math.floor(Number(b.recruit_total) || 0)) + baseClosed } : b;
  const q = _planQuantityEdit({ base, products, baseRows, liveCampOpts: liveForPlan, body: bq, edited, suppressTotals: st.any });
  unmappable.push(...q.unmappable);
  changed.push(...q.changed);
  Object.assign(mine, q.mine);
  if (q.edited) edited = q.edited;
  // 한 상품의 명시적 일건수 0도 값이다. 기존 다상품 합계의 "모름" 처리로 누락하지 않는다.
  if (dualProduct && edited && b.daily_limit !== undefined && CANON.int(b.daily_limit) !== CANON.int(base.daily_count)) {
    mine.daily_count = Number(b.daily_limit);
  }
  if (st.any && products) {
    const r = applyStructurePlan(edited || JSON.parse(JSON.stringify(products)), st);
    edited = r.products;
    changed.push(...st.changed);
    mine.recruit_count = r.total;
    if (r.daily > 0) mine.daily_count = r.daily;
    const int = v => Math.max(0, Math.floor(Number(v) || 0));
    const sentTop = v => v !== undefined && v !== null && v !== '';
    // 공고 총모집(열린 줄만) + 마감 줄 인원 = 구조를 반영한 합계여야 한다(지운 줄에 참여자가 있으면 저장 때 그 수만큼 더해진다)
    const openTotal = r.total - closedCountSum(r.products);
    if (sentTop(b.recruit_total) && int(b.recruit_total) !== openTotal) {
      unmappable.push({ key: 'recruit_total', label: `총모집 — 열린 상품·옵션 인원 합계(${openTotal}명)가 총모집(${int(b.recruit_total)}명)이 되도록 맞춰 주세요`, want: CANON.int(b.recruit_total), got: String(openTotal) });
    }
    if (sentTop(b.daily_limit) && r.daily > 0 && int(b.daily_limit) !== r.daily) {
      unmappable.push({ key: 'daily_limit', label: `일 진행 건수 — 상품·옵션 일건수 합계(${r.daily})가 일 진행 건수(${int(b.daily_limit)})가 되도록 맞춰 주세요`, want: CANON.int(b.daily_limit), got: String(r.daily) });
    }
  }
  // ⑨ 결정 333 — 상품마다 유입방식(공고 창 상품 카드 → 오더 상품 `inflow_type`). 줄에 유입방식을 실은 화면만(옛 화면 = 손대지 않음).
  const rowsCarryInflow = Array.isArray(b.options) && b.options.some(o => o && typeof o === 'object' && (o.inflowType !== undefined || o.inflow_type !== undefined));
  if (!rowsCarryInflow && wdIn !== base.inflow_type && unitInflowType(wdIn) !== (unitInflowType(base.inflow_type) || 'link')
      && orderInflowMixed(base.product_options_json, base.inflow_type)) {
    // 옛 공고 창이 상품마다 다른 오더의 전체 유입방식을 바꿈 — 상품별 값은 그 창이 모르므로 반만 바뀐다(검토 지적) → 새로고침을 받는다
    unmappable.push({ key: 'inflow', label: '유입방식 — 상품마다 유입방식이 다른 공고입니다. 창을 새로고침한 뒤 상품 카드에서 바꿔 주세요', want: String(wdIn || ''), got: String(base.inflow_type || '') });
  }
  if (rowsCarryInflow) {
    const inf = _planUnitInflowEdit({ base, products, list: edited || products, body: b, wdIn });
    unmappable.push(...inf.unmappable);
    if (inf.list) { edited = inf.list; changed.push('유입방식(상품별)'); }
    if (inf.summary) mine.inflow_type = inf.summary;
  }
  const dualBase = products && products.some(p => p && Object.prototype.hasOwnProperty.call(p, 'channels'));
  if (edited && (dualSent || dualBase)) {
    try {
      if (edited.length !== 1) throw new Error('구매처 상품은 정확히 하나여야 합니다.');
      const finalProduct = normalizeDualChannelProduct(edited[0]);
      if (dualProduct && (CANON.json(finalProduct.channels) !== CANON.json(dualProduct.channels)
          || finalProduct.base.pay !== dualProduct.base.pay || finalProduct.base.count !== dualProduct.base.count)) {
        throw new Error('다른 계획이 구매처별 설정·상품 기본값을 덮었습니다.');
      }
    } catch (err) {
      unmappable.push({ key: 'dualChannelProduct', label: `구매처별 설정 — ${err.message}`, want: '', got: '' });
    }
  }
  if ((dualSent || dualBase) && unmappable.length) return { mine: {}, changed: [], unmappable, keepProductLines: false };
  if (edited && !unmappable.length) mine.product_options_json = JSON.stringify(edited);
  return { mine, changed, unmappable, keepProductLines };
}

/** 그 줄이 실제로 쓰는 유입방식 — 화면이 보낸 줄 값(빈 값 = 공고 전체 값) · 안 보냈으면(옛 화면) 그 상품의 오더 값 · 공고 전체 값. */
function _rowInflow(o, product, guideInflow) {
  const top = guideInflow ? 'guide' : 'link';
  const sent = o && (o.inflowType !== undefined ? o.inflowType : o.inflow_type);
  if (sent !== undefined) return unitInflowType(sent) || top;
  return effectiveInflow(product && product.inflow_type, top);
}

/**
 * ⑨ 결정 333 — 공고 창 줄 유입방식 → 오더 상품 `inflow_type`.
 * ★ 오더 계약 그대로: **상품 단위**(같은 상품의 줄은 같은 값) · **상품마다 다를 때만** 키를 싣고(섞이면 오더 전체 값 = 'guide'),
 *   다 같아지면 키를 지우고 오더 전체 값을 그 값으로. 'mixed' 같은 새 값은 만들지 않는다(unitInflow 머리 주석).
 * ★ 담을 수 없으면(오더에 상품 구성이 없음 · 상품을 못 찾음 · 한 상품의 줄끼리 다름) 추측하지 않고 unmappable — 섞인 화면이 조용히 하나로 접히면
 *   링크 상품 리뷰어가 남의 검색 경로를 따른다.
 * @returns {{ list: object[]|null, summary: string, unmappable: object[] }} list = 바뀐 상품 구성(없으면 null) · summary = 바꿀 오더 전체 값('' = 그대로)
 */
function _planUnitInflowEdit({ base, products, list, body, wdIn }) {
  const unmappable = [];
  const top = unitInflowType(wdIn) || unitInflowType(base.inflow_type) || 'link';
  const clean = v => String(v == null ? '' : v).replace(/\|/g, '').trim();
  const want = new Map();   // 상품 이름 → 화면이 고른 유입방식(실제 값)
  for (const o of body.options) {
    if (!o || typeof o !== 'object' || String(o.status || '') === 'deleted') continue;
    const sent = o.inflowType !== undefined ? o.inflowType : o.inflow_type;
    if (sent === undefined) continue;
    const unitP = String(o.unitKind ?? o.unit_kind ?? '') === 'product';
    const name = clean(o.productName ?? o.product_name) || (unitP ? clean(o.optKey ?? o.opt_key) : '');
    if (!name) continue;
    const t = unitInflowType(sent) || top;
    if (want.has(name) && want.get(name) !== t) {
      unmappable.push({ key: `inflow:${name}`, label: `유입방식(${name}) — 같은 상품의 옵션끼리 유입방식이 다릅니다(유입방식은 상품마다 하나)`, want: t, got: want.get(name) });
    } else want.set(name, t);
  }
  const kindsWanted = new Set(want.values());
  if (!Array.isArray(list) || !list.length) {
    if (kindsWanted.size > 1) unmappable.push({ key: 'inflow', label: '유입방식(상품별) — 리뷰오더에 상품 구성이 없어 상품마다 다른 유입방식을 담을 수 없습니다', want: [...kindsWanted].join(','), got: '' });
    const one = kindsWanted.size === 1 ? [...kindsWanted][0] : '';
    return { list: null, summary: one && _summaryWrite(one, base, wdIn) ? one : '', unmappable };
  }
  const names = new Set(list.map(p => clean(p && p.name)));
  for (const n of want.keys()) {
    if (!names.has(n) && kindsWanted.size > 1) unmappable.push({ key: `inflow:${n}`, label: `유입방식(${n}) — 리뷰오더에서 이 상품을 찾지 못했습니다`, want: want.get(n), got: '' });
  }
  const eff = list.map(p => (p && typeof p === 'object' && !Array.isArray(p))
    ? (want.get(clean(p.name)) || effectiveInflow(p.inflow_type, top)) : '');
  const kinds = new Set(eff.filter(Boolean));
  const mixed = kinds.size > 1;
  const summary = mixed ? 'guide' : (kinds.size ? [...kinds][0] : top);
  let touched = false;
  const out = list.map((p, i) => {
    if (!p || typeof p !== 'object' || Array.isArray(p)) return p;
    const next = mixed ? eff[i] : '';
    if (unitInflowType(p.inflow_type) === next && (next || !Object.prototype.hasOwnProperty.call(p, 'inflow_type'))) return p;
    touched = true;
    const q = { ...p };
    if (next) q.inflow_type = next; else delete q.inflow_type;
    return q;
  });
  return { list: touched ? out : null, summary: _summaryWrite(summary, base, wdIn) ? summary : '', unmappable };
}

/** 오더 전체 값을 실어야 하나 — 지금 오더 값과 다르거나, 화면이 보낸 전체 값과 다를 때(글 칸 계획이 실은 값을 상품별 결과로 덮는다 · 섞이면 'guide'). */
function _summaryWrite(summary, base, wdIn) {
  return summary !== (unitInflowType(base.inflow_type) || 'link') || (unitInflowType(wdIn) || 'link') !== summary;
}

/** 옛 화면(기준 버전 없음)의 금액 판정 — 지금 공고 값과 다른 금액 칸 이름(있으면 저장 거부). */
function moneyDriftFromCampaign(camp, body, campOptions = []) {
  const { distinctAmountsInText } = require('../services/campaignPayAmountSync.service');
  const b = body || {};
  const c = camp || {};
  const out = [];
  if (b.review_fee !== undefined && b.review_fee !== null && CANON.int(b.review_fee) !== CANON.int(c.review_fee)) out.push('리뷰비');
  // 7단계-② — 총모집·일 진행 건수·옵션 인원(옛 화면은 기준 버전을 몰라 받지 않는다)
  // 공고 창 총모집은 열린 줄만 — 마감 줄 인원(공고 옵션 줄 status closed)을 더해 공고 총모집과 비교한다(7단계-④)
  const closedRt = (campOptions || []).filter(r => String(r.status || '') === 'closed').reduce((a, r) => a + Math.max(0, Math.floor(Number(r.recruit_total) || 0)), 0);
  if (b.recruit_total !== undefined && b.recruit_total !== null && b.recruit_total !== '' && CANON.int(Number(b.recruit_total) + closedRt) !== CANON.int(c.recruit_total)) out.push('총모집');
  if (b.daily_limit !== undefined && b.daily_limit !== null && b.daily_limit !== '' && CANON.int(b.daily_limit) !== CANON.int(c.daily_limit)) out.push('일 진행 건수');
  // 7단계-③ — 주말 제외(옛 화면은 기준 버전을 몰라 받지 않는다)
  if (typeof b.skip_weekends === 'boolean' && b.skip_weekends !== (c.skip_weekends === true)) out.push('주말 제외');
  const live = (campOptions || []).filter(r => String(r.status || '') !== 'deleted');
  if (Array.isArray(b.options) && live.length) {
    const now = new Map(live.map(r => [String(r.opt_key || ''), CANON.int(r.pay_amount)]));
    if (b.options.some(o => o && now.has(String(o.optKey ?? o.opt_key ?? '').trim())
        && now.get(String(o.optKey ?? o.opt_key ?? '').trim()) !== CANON.int(o.payAmount ?? o.pay_amount ?? 0))) out.push('결제금액');
    // 안 보낸 칸은 비교하지 않는다(인원 칸이 없는 호출이 "0 으로 바꿨다" 로 읽히지 않게)
    const rowOf = new Map(live.map(r => [String(r.opt_key || ''), r]));
    if (b.options.some(o => {
      const r = o && rowOf.get(String(o.optKey ?? o.opt_key ?? '').trim());
      if (!r) return false;
      const rt = o.recruitTotal ?? o.recruit_total, dl = o.dailyLimit ?? o.daily_limit;
      return (rt !== undefined && CANON.int(rt) !== CANON.int(r.recruit_total)) || (dl !== undefined && CANON.int(dl) !== CANON.int(r.daily_limit));
    })) out.push('옵션 인원');
    // 결정 277 — 옵션 주소·상품 메인 주소도 공유 칸이다(옛 화면은 기준 버전을 몰라 받지 않는다 · 안 보낸 칸 · 지금 값 모름(NULL)은 비교하지 않는다)
    const nu = v => { const t = String(v == null ? '' : v).trim(); if (!t) return ''; try { return new URL(t).href; } catch (_) { return t; } };
    if (b.options.some(o => {
      const r = o && rowOf.get(String(o.optKey ?? o.opt_key ?? '').trim());
      if (!r) return false;
      const u = o.optionUrl ?? o.option_url, pu = o.productUrl ?? o.product_url;
      return (u !== undefined && u !== null && nu(u) !== nu(r.option_url))
        || (pu !== undefined && pu !== null && r.product_url != null && nu(pu) !== nu(r.product_url));
    })) out.push('주소');
  } else if (!live.length && b.work_detail && typeof b.work_detail === 'object' && Object.prototype.hasOwnProperty.call(b.work_detail, 'productLines')) {
    const wd = c.work_detail && typeof c.work_detail === 'object' ? c.work_detail : {};
    if (distinctAmountsInText(b.work_detail.productLines).join(',') !== distinctAmountsInText(wd.productLines).join(',')) out.push('결제금액');
  }
  return out;
}

/** 랜딩이 공유 칸인가 — 저장 뒤 유입방식이 링크유입이면(화면이 보낸 유입방식 우선). */
function landingIsShared(baseState, body) {
  const wd = body && body.work_detail && typeof body.work_detail === 'object' ? body.work_detail : null;
  const t = wd && wd.inflowType !== undefined ? wd.inflowType : (baseState && baseState.inflow_type);
  return norm('inflowType', t) === 'link';
}

/** 옛 화면(기준 버전 없음) 판정 — 대상 칸 중 지금 공고 값과 다른 것(있으면 저장 거부, 새로고침 안내). */
function driftFromCampaign(camp, body) {
  const now = campaignRowView(camp);
  const sent = bodyView(body, { landingShared: norm('inflowType', (body && body.work_detail && body.work_detail.inflowType) || now.inflowType) === 'link' });
  return Object.keys(sent).filter(k => norm(k, sent[k]) !== norm(k, now[k])).map(k => LABELS[k] || k);
}

/**
 * 7단계-④ — 공고 창 저장이 연결 공고의 **구조**를 바꾸는가(옵션 구성·상품 방식·배송 방식·리뷰타입 종류·체험단 종류).
 * `store` = 라우트가 정규화한 저장 값(undefined/null = 안 보냄 = 유지). 인원·혼합 수량은 7단계-② 공유 저장이 맡아 여기서 보지 않는다.
 * `permanent` = 접수 뒤에는 바꾸지 않는 변경(사용자 확정 2026-10-21 「4.가」 — 체험단 종류 전환·배송 혼합·회수: 작업표 모양이 달라진다 · 운영 0건).
 * ★ 순수 함수 — DB 없음.
 * @returns {Array<{label:string, permanent:boolean}>}
 */
function structureChangesFromCampaign({ camp, campOptions = [], store = {}, normOpts = null } = {}) {
  const { deliveryBaseType } = require('./deliveryType');
  const c = camp || {};
  const s = store || {};
  const out = [];
  const add = (label, permanent = false) => {
    const hit = out.find(x => x.label === label);
    if (hit) hit.permanent = hit.permanent || permanent; else out.push({ label, permanent });
  };
  const sent = v => v !== undefined && v !== null;

  if (sent(s.work_kind) && CANON.workKind(s.work_kind) !== CANON.workKind(c.work_kind)) add('체험단 종류', true);

  // 배송 — 기본형이 바뀌거나 같은 기본형 안에서 글자가 바뀌면 구조. 혼합·회수가 끼면 접수 뒤에는 못 바꾼다.
  //   부속정보(혼합 수량·회수 정보)는 그 기본형일 때만 본다 — 기본형이 아니면 라우트가 빈 값으로 지우므로 남아 있던 옛 값과 비교하면 헛걸린다.
  const SPECIAL = new Set(['혼합', '회수']);
  const curBase = deliveryBaseType(c.delivery_type) || '';
  const nextBase = sent(s.delivery_type) ? (deliveryBaseType(s.delivery_type) || '') : curBase;
  if (nextBase !== curBase) add('배송 방식', SPECIAL.has(nextBase) || SPECIAL.has(curBase));
  else if (sent(s.delivery_type) && _t(s.delivery_type) !== _t(c.delivery_type)) add('배송 방식', SPECIAL.has(curBase));
  if (curBase === '혼합' && nextBase === '혼합' && sent(s.delivery_type_mix)
      && CANON.deliveryMix(s.delivery_type_mix) !== CANON.deliveryMix(c.delivery_type_mix)) add('배송 혼합', true);
  if (curBase === '회수' && nextBase === '회수'
      && ((sent(s.recall_courier) && _t(s.recall_courier) !== _t(c.recall_courier))
        || (sent(s.recall_product) && _t(s.recall_product) !== _t(c.recall_product)))) add('회수 정보', true);

  // 리뷰타입 — 종류만(수량은 7단계-②). 섞어 쓰기 안에서 섞는 종류가 바뀌어도 구조.
  const curRt = CANON.reviewType(c.review_type);
  const nextRt = sent(s.review_type) ? CANON.reviewType(s.review_type) : curRt;
  if (nextRt !== curRt) add('리뷰타입');
  else if (curRt === 'mixed' && sent(s.review_type_mix)) {
    const types = v => [...new Set(_mixArray(v).map(e => String(e.type)))].sort().join(',');
    if (types(s.review_type_mix) !== types(c.review_type_mix)) add('리뷰타입');
  }

  // 옵션·상품 구성 — 지금 공고 옵션 줄(지운 줄 제외)과 화면이 보낸 줄
  if (Array.isArray(normOpts)) {
    const cur = new Map((campOptions || []).filter(r => _t(r.status) !== 'deleted').map(r => [_t(r.opt_key), r]));
    const sentKeys = new Set(normOpts.map(o => o.optKey));
    const renamedFrom = new Set();
    for (const o of normOpts) {
      const r = cur.get(o.optKey);
      if (!r) {
        const prev = o.prevOptKey && o.prevOptKey !== o.optKey ? o.prevOptKey : '';
        if (prev && cur.has(prev) && !sentKeys.has(prev)) { renamedFrom.add(prev); add('옵션·상품 이름'); }
        else add('옵션·상품 추가');
        continue;
      }
      if (_t(o.productName) !== _t(r.product_name)) add('상품 이름');
      if ((o.unitKind === 'product' ? 'product' : 'option') !== (_t(r.unit_kind) === 'product' ? 'product' : 'option')) add('상품 방식(옵션 있음·없음)');
      if (o.status && o.status !== (_t(r.status) === 'closed' ? 'closed' : 'active')) add('옵션 마감·다시 열기');
    }
    for (const k of cur.keys()) if (!sentKeys.has(k) && !renamedFrom.has(k)) add('옵션·상품 삭제');
  }
  return out;
}

module.exports = {
  planCampaignSharedEdit, driftFromCampaign, campaignViewOf, campaignRowView, bodyView, replaceReviewSection, norm, landingIsShared,
  planCampaignMoneyEdit, moneyDriftFromCampaign, structureChangesFromCampaign, applyStructurePlan, closedCountSum,
  WD_KEYS, TOP_KEYS, LABELS,
};
