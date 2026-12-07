// ═══════════════════════════════════════════════════════════════════════════
// 오더·공고 맞추기 — 값이 서로 다른(아직 양방향 연결 전) 작업오더 ↔ 모집공고를 직원이 칸마다 쪽을 골라 맞추고 연결한다
// (결정 275 · 사용자 확정 2026-10-21 「C스타일 · 리뷰웹 관리자 · 칸마다 고르기 + 전부 한쪽 · 관리자 이상」)
//
// ★★ 판정·변환을 새로 만들지 않는다 — 단일 출처를 태운다:
//    · 무엇이 다른가 = `compareOrderCampaign`(연결 판정 `linkSharedOrder` · 대조 보고서와 같은 비교)
//    · 공고 값 → 오더 값 = 공고 편집 창 저장이 쓰는 되돌리기 계산(`planCampaignSharedEdit` · `planCampaignMoneyEdit`, 왕복 검사 포함)
//    · 오더 값 → 공고 = 공유 저장(`applySharedPatch`, origin 'reconcile')의 공고 반영 본체
// ★★ 두 단계(한 트랜잭션 — `applySharedPatch` 안에서):
//    ① P = 오더를 지금 공고와 같게(공고 쪽으로 옮길 수 있는 모든 칸) — 오더 행만 바꾸고 기준 스냅숏으로 적는다(공고는 이미 그 값)
//    ② T = P 에서 "오더 쪽" 을 고른 칸만 원래 오더 값으로 — 공유 저장의 보통 길(이름 바꾸기·마감·인원·금액 투영)로 공고에 반영
//    끝에 다시 비교해 한 칸이라도 다르면 통째로 되돌린다(fail-closed · `reconcile_incomplete`).
// ★ 공고 쪽으로 옮길 수 없는 칸(왕복 검사 실패 · 옵션 주소 등)은 "공고 쪽" 을 잠근다(campaignSide.ok=false). 오더 쪽은 공고 반영을 강제로 건다(`force`).
// ★ 접수 뒤 영구 금지 칸(체험단 종류 · 배송 혼합 · 회수)이 다르면 그 작업은 여기서 맞추지 않는다(blocked — 이유를 말한다).
// ★ 화면이 본 차이와 지금 차이가 다르면(그 사이 누가 고침) 409 `reconcile_stale` — 새로고침 안내(지문 fingerprint).
// ═══════════════════════════════════════════════════════════════════════════
'use strict';

const crypto = require('crypto');
const { compareOrderCampaign, projectOrderToCampaign, readCampaignShared } = require('../utils/orderToCampaignProjection');
const { CANON } = require('../utils/sharedFields');

const PERMANENT = new Set(['work_kind', 'delivery_type_mix', 'recall_courier', 'recall_product']);
const SCALAR_LABEL = {
  time_range: '구매시간', review_fee: '리뷰비', recruit_total: '총모집', daily_limit: '일 진행 건수', delivery_type: '배송 방식',
  delivery_type_mix: '배송 혼합', recall_courier: '회수 택배사', recall_product: '회수 상품', review_type: '리뷰타입',
  review_type_mix: '리뷰타입 혼합 수량', work_kind: '체험단 종류', thumbnail_url: '썸네일', skip_weekends: '주말 제외',
  channel: '구매채널', landing_url: '상품 페이지 주소', required_delivery_memo: '필수 배송메세지',
  shipping_fee_type: '배송비 조건', shipping_fee: '배송비 금액', agreed_coupon: '사전 협의 쿠폰',   // 결제금액 규칙(2026-12-07)
};
const LEAF_LABEL = {
  name: '이름', unit_kind: '옵션 있음·없음', option_url: '주소', product_url: '상품 주소', pay_amount: '결제금액', recruit_total: '인원', daily_limit: '일건수',
  review_type_mix: '리뷰타입 수량', guide: '유입가이드', status: '마감 여부', inflow_type: '유입방식',
};
/** 공고 쪽 값을 오더로 옮기는 계산이 없는 칸 — 오더 쪽만(공고 반영을 강제로 건다).
 *  결정 277(2026-10-22): 옵션 주소·상품 주소도 공고 → 오더 계산이 생겼다(`planCampaignMoneyEdit` 주소 계획) — 비었다. */
const ORDER_ONLY_LEAVES = new Set([]);
/** 오더 쪽으로 고르면 공고 주소 반영을 강제로 거는 줄 칸. */
const URL_LEAVES = new Set(['option_url', 'product_url']);

const _s = v => (v == null ? '' : String(v)).trim();

/** 비교 모양의 리뷰타입 수량(CANON 글자 "photo:3,text:2") → 편집 본문 배열. 읽을 수 없는 값(`invalid:…`)은 던진다 — 부르는 쪽이 그 칸을 잠근다(검토 2026-10-21). */
function _mixArr(v) {
  const s = _s(v);
  if (!s) return [];
  if (s.startsWith('invalid:')) { const e = new Error('mix_invalid'); e.code = 'mix_invalid'; throw e; }
  return s.split(',').filter(Boolean).map(p => { const [type, q] = p.split(':'); return { type, quantity: Number(q) || 0 }; });
}

const _rtName = k => require('../utils/reviewType').reviewTypeLabel(k) || k;   // 이름표 단일 출처
const _won = v => `${Number(v || 0).toLocaleString('ko-KR')}원`;
/** 사람이 읽는 값 — 칸 종류별(화면은 이 글자를 그대로 보여 준다). 빈 값 = "(비어 있음)". */
function _text(key, raw) {
  const v = raw == null ? '' : String(raw);
  if (key === 'presence') return v === 'present' ? '있음' : '없음';
  if (key === 'review_type' && v === '') return '자율리뷰';
  if (v === '') return '(비어 있음)';
  if (key === 'review_fee' || key === 'pay_amount') return _won(v);
  if (key === 'recruit_total') return `${Number(v) || 0}명`;
  if (key === 'daily_limit') return `하루 ${Number(v) || 0}건`;
  if (key === 'skip_weekends') return v === '1' ? '주말 제외' : (v === '0' ? '주말 포함' : '아직 안 정함');
  if (key === 'review_type') return _rtName(v);
  if (key === 'status') return v === 'closed' ? '마감' : '모집 중';
  if (key === 'unit_kind') return v === 'product' ? '옵션 없음' : '옵션 있음';
  if (key === 'inflow_type') return v === 'guide' ? '가이드유입' : (v === 'link' ? '링크유입' : v);
  if (key === 'review_type_mix') {
    try { const a = _mixArr(v); return a.length ? a.map(e => `${_rtName(e.type)} ${e.quantity}`).join(' · ') : '없음'; } catch (_) { return '(읽을 수 없는 값)'; }
  }
  return v;
}

/** 비교 결과(옵션 줄 짝짓기 포함)를 칸 묶음으로 — 가이드 글·사진은 한 칸("유입가이드")으로 고른다. */
function diffFields(wo, camp, opts) {
  const raw = compareOrderCampaign(wo, camp, opts).filter(d => d.kind === 'diff');
  const out = new Map();
  for (const d of raw) {
    let id = d.field, label, group = 'scalar', key = d.field, leaf = null, row = null;
    const m = /^option:(.+?)(?:\.(\w+))?$/.exec(d.field);
    if (m) {
      row = m[1]; leaf = m[2] || 'presence';
      if (leaf === 'inflow_guide_html' || leaf === 'inflow_guide_images') leaf = 'guide';
      id = `option:${row}.${leaf}`; group = 'option'; key = leaf;
      label = leaf === 'presence' ? `줄 있음·없음 (${row})` : `${LEAF_LABEL[leaf] || leaf} (${row})`;
    } else label = SCALAR_LABEL[d.field] || d.field;
    const cur = out.get(id) || { id, label, group, key, row, leaf, order: [], campaign: [], parts: [], _o: {}, _c: {} };
    cur.parts.push(d.field); cur.order.push(d.order); cur.campaign.push(d.campaign);
    const part = /\.(\w+)$/.exec(d.field); const pk = part ? part[1] : d.field;
    cur._o[pk] = d.order; cur._c[pk] = d.campaign;
    out.set(id, cur);
  }
  const guideText = (o) => {
    const t = String(o.inflow_guide_html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const n = String(o.inflow_guide_images || '').split(',').filter(Boolean).length;
    return [t ? (t.length > 40 ? t.slice(0, 40) + '…' : t) : '(글 없음)', n ? `사진 ${n}장` : ''].filter(Boolean).join(' · ');
  };
  return [...out.values()].map(f => {
    const orderText = f.leaf === 'guide' ? guideText(f._o) : _text(f.key, f.order[0]);
    const campaignText = f.leaf === 'guide' ? guideText(f._c) : _text(f.key, f.campaign[0]);
    const { _o, _c, ...rest } = f;
    return { ...rest, order: f.order.join(' · '), campaign: f.campaign.join(' · '), orderText, campaignText };
  });
}

function fingerprint(fields) {
  const src = fields.map(f => `${f.id}=${f.order}␟${f.campaign}`).sort().join('\n');
  return crypto.createHash('sha1').update(src).digest('hex').slice(0, 16);
}

/* ── 줄 짝짓기 — compareOrderCampaign 과 같은 규칙(같은 열쇠 → 남은 수가 같으면 순서대로). 칸 id 이름 = 오더 줄 이름(없으면 공고 줄). ── */
function _pairRows(orderRows, campRows) {
  const byKey = new Map(campRows.map(o => [o.key, o]));
  const out = [], onlyOrder = [];
  for (const oa of orderRows) {
    const ob = byKey.get(oa.key);
    if (!ob) { onlyOrder.push(oa); continue; }
    byKey.delete(oa.key);
    out.push({ name: oa.name, o: oa, c: ob, renamed: false });
  }
  const onlyCamp = [...byKey.values()];
  if (onlyOrder.length && onlyOrder.length === onlyCamp.length) {
    onlyOrder.forEach((oa, i) => out.push({ name: oa.name, o: oa, c: onlyCamp[i], renamed: true }));
  } else {
    for (const oa of onlyOrder) out.push({ name: oa.name, o: oa, c: null, renamed: false });
    for (const ob of onlyCamp) out.push({ name: ob.name, o: null, c: ob, renamed: false });
  }
  return out;
}

/** 공고 줄 하나(투영 비교 모양) → 공고 편집 본문 줄. */
function _bodyRow(r, extra = {}) {
  const [pName, optKey] = r.key.split('|');
  return {
    productName: pName, optKey: r.unit_kind === 'product' ? '' : optKey, unitKind: r.unit_kind,
    optionUrl: r.option_url, productUrl: r.product_url || null,
    payAmount: Number(r.pay_amount) || 0, recruitTotal: Number(r.recruit_total) || 0, dailyLimit: Number(r.daily_limit) || 0,
    reviewTypeMix: _mixArr(r.review_type_mix),
    inflowGuideHtml: r.inflow_guide_html, inflowGuideImages: r._images || [],
    inflowType: r.inflow_type || '',   // 결정 333 — 실제로 쓰는 유입방식(되돌리기 계산이 상품별 값으로 옮긴다)
    status: r.status, ...extra,
  };
}

/** 공고 DB 줄 모양(되돌리기 계산의 liveCampOpts) — 상품 단위 줄은 opt_key 에 상품명(발행 규칙). */
function _dbRow(r) {
  const [pName, optKey] = r.key.split('|');
  return {
    opt_key: r.unit_kind === 'product' ? pName : optKey, product_name: pName, unit_kind: r.unit_kind, status: r.status,
    option_url: r.option_url, product_url: r.product_url || null,
    recruit_total: Number(r.recruit_total) || 0, daily_limit: Number(r.daily_limit) || 0, pay_amount: Number(r.pay_amount) || 0,
    inflow_guide_html: r.inflow_guide_html, inflow_guide_images: r._images || [], review_type_mix: r.review_type_mix,
  };
}

/**
 * 공고 편집 본문을 만든다 — `from`(지금 모습) 에서 시작해, 고른 칸(S)만 `to`(바꿀 모습) 값으로.
 * 줄은 원래 비교의 짝(오더 줄 ↔ 공고 줄)을 따른다. `fromIsOrder` = from 이 오더 쪽이면 true(①), 공고 쪽이면 false(②).
 */
function _mixedBody({ from, to, pairs, S, fromIsOrder, hasRows }) {
  const pick = id => S.has(id);
  const b = {};
  const sc = (k, conv = v => v) => { b[k] = conv(pick(k) ? to[k] : from[k]); };
  sc('review_fee', v => Number(v) || 0);
  sc('time_range'); sc('thumbnail_url'); sc('landing_url');
  { const ch = pick('channel') ? to.channel : from.channel; b.channel = ch; b.channel_custom = ''; }
  sc('skip_weekends', v => v === '1');
  sc('review_type'); sc('delivery_type');
  sc('required_delivery_memo');   // 결정 287
  sc('shipping_fee_type'); sc('shipping_fee'); sc('agreed_coupon');   // 결제금액 규칙(2026-12-07)
  if (!hasRows) { sc('recruit_total', v => Number(v) || 0); sc('daily_limit', v => Number(v) || 0); sc('review_type_mix', _mixArr); }
  if (!hasRows) return b;
  // 줄 — 짝마다 from 줄에서 시작해 고른 잎만 to 값으로. 이름을 to 로 고르면 이름을 바꾸고 원래 이름(prevOptKey)을 싣는다.
  const opts = [];
  for (const pr of pairs) {
    const f = fromIsOrder ? pr.o : pr.c, t = fromIsOrder ? pr.c : pr.o;
    const L = leaf => pick(`option:${pr.name}.${leaf}`);
    if (!f) { if (t && L('presence')) opts.push(_bodyRow(t)); continue; }      // from 에 없는 줄 — 고르면 더한다
    if (!t) { if (!L('presence')) opts.push(_bodyRow(f)); continue; }           // to 에 없는 줄 — 고르면 뺀다
    const row = _bodyRow(f);
    if (L('pay_amount')) row.payAmount = Number(t.pay_amount) || 0;
    if (L('recruit_total')) row.recruitTotal = Number(t.recruit_total) || 0;
    if (L('daily_limit')) row.dailyLimit = Number(t.daily_limit) || 0;
    if (L('review_type_mix')) row.reviewTypeMix = _mixArr(t.review_type_mix);
    if (L('guide')) { row.inflowGuideHtml = t.inflow_guide_html; row.inflowGuideImages = t._images || []; }
    if (L('status')) row.status = t.status;
    if (pick(`option:${String((pr.o || pr.c).key || '').split('|')[0]}.inflow_type`)) row.inflowType = t.inflow_type || '';   // 상품 단위 칸 — 같은 상품의 옵션 줄이 함께 바뀐다
    if (L('option_url')) row.optionUrl = t.option_url;
    if (L('product_url')) row.productUrl = t.product_url;
    if (L('name') && f.key !== t.key) {
      const [tp, to2] = t.key.split('|');
      const [fp, fo] = f.key.split('|');
      row.productName = tp; row.optKey = t.unit_kind === 'product' ? '' : to2;
      row.prevOptKey = f.unit_kind === 'product' ? fp : fo;
    }
    opts.push(row);
  }
  b.options = opts;
  return b;
}

/** 투영 비교 모양 + 사진 원본(되돌리기 계산은 사진 목록 원본을 받는다). */
function _withImages(rows, srcRows) {
  return rows.map((r, i) => ({ ...r, _images: Array.isArray(srcRows[i] && srcRows[i].inflowGuideImages) ? srcRows[i].inflowGuideImages
    : (srcRows[i] && Array.isArray(srcRows[i].inflow_guide_images) ? srcRows[i].inflow_guide_images : []) }));
}

function _orderView(state) {
  const { _woCampaignPrefill } = require('../utils/woCampaignPrefill.generated');
  const v = projectOrderToCampaign(state);
  const pre = _woCampaignPrefill(JSON.parse(JSON.stringify(state || {})));
  v.options = _withImages(v.options, pre.options || []);
  return v;
}

function _campView(camp, opts) {
  const v = readCampaignShared(camp, opts);
  const live = (opts || []).filter(o => _s(o.status) !== 'deleted');
  v.options = _withImages(v.options, live);
  return v;
}

/** 되돌리기 계산에 넘길 "지금 공고" — 실제 공고 행 위에, 비교하는 칸만 `view` 값으로 덮는다(그 계산은 "지금 공고와 다른 칸" 만 바꿨다고 읽는다). */
function _fakeCamp(camp, view) {
  const ch = _s(view.channel);
  const known = new Set(['쿠팡', '네이버', '올리브영', '카카오메이커스']);
  return { ...camp, review_type: view.review_type, delivery_type: view.delivery_type, skip_weekends: view.skip_weekends === '1',
    time_range: view.time_range, thumbnail_url: view.thumbnail_url, landing_url: view.landing_url,
    required_delivery_memo: view.required_delivery_memo,
    shipping_fee_type: view.shipping_fee_type, shipping_fee: view.shipping_fee, agreed_coupon: view.agreed_coupon,
    channel: ch ? (known.has(ch) ? ch : '직접입력') : camp.channel, channel_custom: ch && !known.has(ch) ? ch : '' };
}

/**
 * base 상태(오더 공유 상태)를 `to` 모습 쪽으로 S 칸만 옮긴 새 상태 — 공고 편집 창 저장의 되돌리기 계산 그대로.
 * @returns {{ state: object, mine: object, unmappable: Array<{label:string}> }}
 */
function _planToward({ baseState, camp, from, to, pairs, S, fromIsOrder, hasRows }) {
  const { planCampaignSharedEdit, planCampaignMoneyEdit } = require('../utils/campaignSharedEdit');
  const body = _mixedBody({ from, to, pairs, S, fromIsOrder, hasRows });
  const fake = _fakeCamp(camp, from);
  const fakeOpts = hasRows ? from.options.map(_dbRow) : [];
  const a = planCampaignSharedEdit({ baseState, camp: fake, body });
  const m = planCampaignMoneyEdit({ baseState, camp: fake, body, campOptions: fakeOpts });
  const mine = { ...a.mine, ...m.mine };
  // 오더 주말 제외가 "아직 안 정함" 이면 되돌리기 계산은 거짓과 같게 읽어 안 바뀐 것으로 본다 → 고른 값을 직접 싣는다(검토 2026-10-21)
  if (S.has('skip_weekends') && (to.skip_weekends === '1' || to.skip_weekends === '0') && !('skip_weekends' in mine)
      && CANON.bool(baseState.skip_weekends) === 'unset') mine.skip_weekends = to.skip_weekends === '1';
  return { state: { ...baseState, ...mine }, mine, unmappable: [...a.unmappable, ...m.unmappable] };
}

/** 상품·옵션 이름 바꾸기 표시(prev_name/prev_label)를 걷어낸 상태 — 기준으로 적을 P 에 남기지 않는다(검토 2026-10-21). */
function _stripRenameMarks(state) {
  const raw = state.product_options_json;
  if (raw == null || raw === '') return state;
  let list;
  try { list = typeof raw === 'string' ? JSON.parse(raw) : JSON.parse(JSON.stringify(raw)); } catch (_) { return state; }
  if (!Array.isArray(list)) return state;
  let changed = false;
  for (const p of list) {
    if (!p || typeof p !== 'object') continue;
    if ('prev_name' in p) { delete p.prev_name; changed = true; }
    for (const o of Array.isArray(p.options) ? p.options : []) if (o && typeof o === 'object' && 'prev_label' in o) { delete o.prev_label; changed = true; }
  }
  if (!changed) return state;
  return { ...state, product_options_json: typeof raw === 'string' ? JSON.stringify(list) : list };
}

/**
 * 한 작업의 맞추기 계획.
 * @param {object} wo  작업오더 행
 * @param {object} camp 살아 있는 공고 행
 * @param {object[]} opts 공고 옵션 행
 * @param {Record<string,'order'|'campaign'>} [picks] 칸 id → 남길 쪽(없으면 고르기 전 — 칸 목록·가능 여부만)
 */
function planReconcile(wo, camp, opts, picks = null) {
  const { readSharedState } = require('./sharedPatch.service');
  const fields = diffFields(wo, camp, opts);
  const fp = fingerprint(fields);
  const O = readSharedState(wo);
  const ov = _orderView(O), cv = _campView(camp, opts);
  const hasRows = cv.options.length > 0 && ov.options.length > 0;
  const pairList = hasRows ? _pairRows(ov.options, cv.options) : [];

  const blocked = fields.filter(f => PERMANENT.has(f.key) && f.group === 'scalar');
  const base = { fields, fingerprint: fp, blocked: blocked.length ? `${blocked.map(f => f.label).join('·')}이(가) 서로 달라 여기서 맞출 수 없습니다 — 접수 뒤에는 바꿀 수 없는 칸입니다. 개발 담당에게 알려 주세요.` : null };
  if (base.blocked || !fields.length) return { ...base, hasRows };

  // 칸마다 "공고 쪽" 을 고를 수 있나 — 그 칸 하나만 옮겨 보고 왕복 검사가 통과하는지
  const tryOne = id => _planToward({ baseState: O, camp, from: ov, to: cv, pairs: pairList, S: new Set([id]), fromIsOrder: true, hasRows });
  for (const f of fields) {
    // 오더 쪽 — 공고는 참·거짓만 담는다. 오더가 "아직 안 정함" 이면 오더 쪽으로 맞출 수 없다
    if (f.group === 'scalar' && f.key === 'skip_weekends' && ov.skip_weekends === 'unset') f.orderSide = { ok: false, reason: '오더에 아직 정하지 않은 값이라 공고 쪽으로만 맞춥니다' };
    if (f.group === 'scalar' && ['recruit_total', 'daily_limit', 'review_type_mix'].includes(f.key) && hasRows) {
      f.derived = true;   // 옵션 줄 있는 공고 — 줄 인원·일건수·수량을 고르면 따라온다(따로 고르지 않는다)
      f.campaignSide = { ok: false, reason: '옵션별 인원·일건수를 고르면 따라 맞춰집니다' };
      continue;
    }
    if (f.group === 'option' && ORDER_ONLY_LEAVES.has(f.leaf)) { f.campaignSide = { ok: false, reason: '공고 쪽 값은 오더로 옮길 수 없는 칸입니다 — 오더 쪽으로만 맞춥니다' }; continue; }
    let r;
    try { r = tryOne(f.id); } catch (e) { f.campaignSide = { ok: false, reason: '공고 쪽 값을 읽을 수 없습니다' }; continue; }
    if (r.unmappable.length) { f.campaignSide = { ok: false, reason: r.unmappable.map(u => u.label).join(' · ') }; continue; }
    // 옮겨 본 뒤 그 칸이 정말 같아지나 — 계산이 조용히 아무것도 안 바꾸면 공고 쪽을 잠근다(검토 2026-10-21)
    let still = true;
    try { still = diffFields({ ...wo, ...r.state }, camp, opts).some(x => x.id === f.id); } catch (_) { still = true; }
    f.campaignSide = still ? { ok: false, reason: '공고 쪽 값으로 옮겨지지 않는 칸입니다 — 오더 쪽으로만 맞춥니다' } : { ok: true };
  }
  if (!picks) return { ...base, hasRows };

  // ── 고른 대로 ──
  const want = new Set(fields.filter(f => !f.derived).map(f => f.id));
  const missing = [...want].filter(id => picks[id] !== 'order' && picks[id] !== 'campaign');
  if (missing.length) return { ...base, hasRows, error: { code: 'reconcile_unpicked', fields: missing } };
  const badCamp = fields.filter(f => picks[f.id] === 'campaign' && !(f.campaignSide && f.campaignSide.ok));
  if (badCamp.length) return { ...base, hasRows, error: { code: 'reconcile_campaign_side_locked', fields: badCamp.map(f => f.id), labels: badCamp.map(f => f.label) } };
  const badOrder = fields.filter(f => picks[f.id] === 'order' && f.orderSide && f.orderSide.ok === false);
  if (badOrder.length) return { ...base, hasRows, error: { code: 'reconcile_order_side_locked', fields: badOrder.map(f => f.id), labels: badOrder.map(f => f.label) } };
  // 옵션 줄 있는 공고의 총모집·일건수·수량(파생)은 줄 고르기를 따라간다 — 줄 인원을 하나라도 공고 쪽으로 고르면 공고 쪽(합계 = 줄 합)
  const derivedIds = fields.filter(f => f.derived).map(f => f.id);

  // ① P = 오더를 공고 쪽으로(공고 쪽으로 옮길 수 있는 모든 칸)
  const allCamp = new Set(fields.filter(f => f.campaignSide && f.campaignSide.ok).map(f => f.id));
  let P1;
  try { P1 = _planToward({ baseState: O, camp, from: ov, to: cv, pairs: pairList, S: allCamp, fromIsOrder: true, hasRows }); }
  catch (e) { return { ...base, hasRows, error: { code: 'reconcile_unmappable', labels: ['읽을 수 없는 값'] } }; }
  if (P1.unmappable.length) return { ...base, hasRows, error: { code: 'reconcile_unmappable', labels: P1.unmappable.map(u => u.label) } };
  const P = _stripRenameMarks(P1.state);
  // ② T = P 에서 오더 쪽으로 고른 칸(공고 쪽으로 옮길 수 있었던 칸만 — 못 옮긴 칸은 P 에 이미 오더 값)
  const toOrder = new Set(fields.filter(f => picks[f.id] === 'order' && allCamp.has(f.id)).map(f => f.id));
  const pv = _orderView(P);
  // ② 의 짝 — P 줄(= 공고 모습) ↔ 오더 줄. P 줄은 공고 줄과 열쇠가 같다(이름까지 옮겼으므로).
  const pByKey = new Map(pv.options.map(r => [r.key, r]));
  // P 에 남은 줄 — 공고 줄 열쇠(이름까지 옮겼으면) 또는 오더 줄 열쇠(공고 쪽으로 못 옮겨 오더 줄이 그대로 남았으면)
  const pairs2 = pairList.map(p => ({ name: p.name, o: p.o, c: (p.c && pByKey.get(p.c.key)) || (p.o && pByKey.get(p.o.key)) || null }));
  let T = P, Tmine = {};
  if (toOrder.size) {
    let T1;
    try { T1 = _planToward({ baseState: P, camp, from: pv, to: ov, pairs: pairs2, S: toOrder, fromIsOrder: false, hasRows }); }
    catch (e) { return { ...base, hasRows, error: { code: 'reconcile_unmappable', labels: ['읽을 수 없는 값'] } }; }
    if (T1.unmappable.length) return { ...base, hasRows, error: { code: 'reconcile_unmappable', labels: T1.unmappable.map(u => u.label) } };
    T = T1.state; Tmine = T1.mine;
  }
  // 공고 쪽으로 못 옮긴 칸(오더 쪽 고정)은 P 에 오더 값이 남아 ② 에 차이가 없다 → 공고 반영을 강제로 건다
  const forced = fields.filter(f => picks[f.id] === 'order' && !allCamp.has(f.id) && !f.derived);
  const force = { urlTouched: forced.some(f => URL_LEAVES.has(f.leaf)) || forced.some(f => f.key === 'landing_url'), keys: [],
    inflow: forced.some(f => f.leaf === 'inflow_type'),   // 결정 333 — 오더 쪽 고정 칸이면 공고 줄 유입방식을 오더 값으로 다시 투영한다
    quantity: derivedIds.length > 0 };   // 줄 있는 공고의 총모집·일건수가 줄 합과 어긋남 — 오더(줄 합)로 공고를 다시 맞춘다(검토 2026-10-21)
  const KEYMAP = { review_fee: 'review_fee', time_range: 'purchase_time', thumbnail_url: 'thumbnail_url', channel: 'purchase_channel', skip_weekends: 'skip_weekends', delivery_type: 'delivery_type', landing_url: 'product_url', required_delivery_memo: 'required_delivery_memo',
    shipping_fee_type: 'shipping_fee_type', shipping_fee: 'shipping_fee', agreed_coupon: 'agreed_coupon' };
  for (const f of forced) if (f.group === 'scalar' && KEYMAP[f.key]) force.keys.push(KEYMAP[f.key]);
  const forcedUnknown = forced.filter(f => !(f.group === 'option' && (URL_LEAVES.has(f.leaf) || f.leaf === 'inflow_type')) && !(f.group === 'scalar' && KEYMAP[f.key]));
  if (forcedUnknown.length) return { ...base, hasRows, error: { code: 'reconcile_unmappable', labels: forcedUnknown.map(f => `${f.label} — ${f.campaignSide.reason}`) } };
  return { ...base, hasRows, derivedIds, P, T, Tmine, force, O };
}

/**
 * 맞추고 연결한다(또는 dryRun = 끝까지 해 보고 되돌린다) — 쓰기는 공유 저장 한 곳(`applySharedPatch`, origin 'reconcile').
 * @returns {Promise<{status:number, body:object}>}
 */
async function reconcileSharedOrder({ workOrderId, picks, fingerprint: fp, dryRun = false, archived = false, actor = '', opId = '', db } = {}) {
  const { applySharedPatch } = require('./sharedPatch.service');
  return applySharedPatch({ workOrderId, origin: 'reconcile', actor, opId: dryRun ? '' : opId, db,
    mine: {}, baseVersion: 0, reconcile: { picks: picks || {}, fingerprint: fp, dryRun: !!dryRun, archived: archived === true } });
}

/* ★★ 결정 312 — 마감(보관)된 공고로 맞추기. 살아 있는 공고가 없을 때만, 짝지어진(LINKED_WO_ON) 보관 공고 중 가장 최근에 보관된 것 하나.
   목록(listReconcile archived)과 저장(applySharedPatch)이 **이 한 SQL** 을 같이 쓴다(짝 고르는 규칙이 갈리면 화면과 저장이 다른 공고를 본다). */
function archivedCampaignSql(woExpr, lock) {
  const { LINKED_WO_ON } = require('./linkedRecruitQuota.service');
  return `SELECT c.* FROM recruit_campaigns c JOIN work_orders w ON w.id = ${woExpr}
     WHERE c.archived_at IS NOT NULL AND ${LINKED_WO_ON}
       AND NOT EXISTS (SELECT 1 FROM recruit_campaigns l WHERE l.archived_at IS NULL
                        AND ((NULLIF(w.linked_campaign_id, '') = l.id) OR (NULLIF(l.source_work_order_id, '') = w.id)))
     ORDER BY c.archived_at DESC, c.id DESC LIMIT 1${lock ? ' FOR UPDATE OF c' : ''}`;
}
const ARCHIVED_ORDER_SIDE = { ok: false, reason: '마감된 공고는 바꾸지 않습니다 — 공고 쪽으로만 맞출 수 있습니다' };

/**
 * 값이 다른 작업 목록 — 인트라넷 리뷰오더로 들어와 살아 있는(보관 아님) 공고가 있고 아직 연결(on) 전인 오더 중 다른 칸이 있는 것.
 * ★ 읽기만 한다.
 */
async function listReconcile(db, { archived = false } = {}) {
  if (archived) return _listArchivedReconcile(db);
  const { LINKED_WO_ON } = require('./linkedRecruitQuota.service');
  // 공고 찾기 = liveCampaignForWorkOrders 와 같은 규칙(정방향·역방향 짝 · 보관 제외 · 가장 먼저 만든 것 하나)
  const { rows } = await db.query(`
    SELECT w.*, row_to_json(c.*) AS _campaign,
           (SELECT COALESCE(json_agg(o.* ORDER BY o.sort_order, o.id), '[]'::json) FROM campaign_options o WHERE o.campaign_id = c.id) AS _options
      FROM work_orders w
      JOIN LATERAL (SELECT c.* FROM recruit_campaigns c WHERE c.archived_at IS NULL AND ${LINKED_WO_ON}
                     ORDER BY c.created_at ASC NULLS LAST, c.id ASC LIMIT 1) c ON TRUE
     WHERE w.deleted_at IS NULL AND COALESCE(w.source_review_order_id, '') <> '' AND COALESCE(w.bidir_state, 'off') <> 'on'
     ORDER BY w.created_at DESC`);
  const items = [];
  let usedFor = null;
  try { usedFor = require('./linkedRecruitQuota.service').usedByOption; } catch (_) { usedFor = null; }
  for (const r of rows) {
    const camp = r._campaign, opts = r._options || [];
    let plan;
    try { plan = planReconcile(r, camp, opts); }
    catch (e) {   // 한 작업의 값이 깨져도 목록 전체가 안 열리면 안 된다 — 그 작업만 막힘으로
      items.push({ workOrderId: r.id, sourceReviewOrderId: r.source_review_order_id, title: r.title, workManager: r.work_manager || '',
        campaignId: camp.id, campaignTitle: camp.title, fields: [], fingerprint: '', blocked: '이 작업의 값을 읽지 못해 여기서 맞출 수 없습니다 — 개발 담당에게 알려 주세요.' });
      continue;
    }
    if (!plan.fields.length) continue;
    // 이름·줄 있음·없음 칸 — 이미 참여·구매한 수(안내용 · 못 읽으면 빈 값)
    let used = null;
    if (usedFor && plan.fields.some(f => f.leaf === 'name' || f.leaf === 'presence')) {
      try { used = await usedFor(db, camp.id); } catch (_) { used = null; }
    }
    const cvRows = readCampaignShared(camp, opts).options;
    for (const f of plan.fields) {
      if (!used || !(f.leaf === 'name' || f.leaf === 'presence')) continue;
      const cr = cvRows.find(x => x.name === f.row) || (f.leaf === 'name' ? cvRows.find(x => x.name === f.campaign) : null);
      if (!cr) continue;
      const [pn, ok] = cr.key.split('|');
      const n = used.get(cr.unit_kind === 'product' ? pn : ok) || 0;
      if (n) f.used = n;
    }
    items.push({ workOrderId: r.id, sourceReviewOrderId: r.source_review_order_id, title: r.title, workManager: r.work_manager || '',
      campaignId: camp.id, campaignTitle: camp.title, fields: plan.fields, fingerprint: plan.fingerprint, blocked: plan.blocked,
      ..._skipInfo(r), joined: await _joinedCount(db, camp) });
  }
  return { items, counts: { diverged: items.length } };
}

/**
 * 결정 312 — 마감(보관)된 공고와 값이 다른 연결 전 오더 목록(관리자 「마감된 공고」 묶음 전용 · 담당자 팝업은 부르지 않는다).
 * 칸마다 오더 쪽은 막는다(공고는 바꾸지 않는다). 공고 쪽으로 못 맞추는 칸이 하나라도 있으면 그 작업은 막힘.
 * ★ 읽기만 한다.
 */
async function _listArchivedReconcile(db) {
  const { rows } = await db.query(`
    SELECT w0.*, row_to_json(c.*) AS _campaign,
           (SELECT COALESCE(json_agg(o.* ORDER BY o.sort_order, o.id), '[]'::json) FROM campaign_options o WHERE o.campaign_id = c.id) AS _options
      FROM work_orders w0
      JOIN LATERAL (${archivedCampaignSql('w0.id', false)}) c ON TRUE
     WHERE w0.deleted_at IS NULL AND COALESCE(w0.source_review_order_id, '') <> '' AND COALESCE(w0.bidir_state, 'off') <> 'on'
     ORDER BY c.archived_at DESC`);
  const items = [];
  for (const r of rows) {
    const camp = r._campaign, opts = r._options || [];
    const base = { workOrderId: r.id, sourceReviewOrderId: r.source_review_order_id, title: r.title, workManager: r.work_manager || '',
      campaignId: camp.id, campaignTitle: camp.title, archived: true, archivedAt: camp.archived_at };
    let plan;
    try { plan = planReconcile(r, camp, opts); }
    catch (e) { items.push({ ...base, fields: [], fingerprint: '', blocked: '이 작업의 값을 읽지 못해 여기서 맞출 수 없습니다 — 개발 담당에게 알려 주세요.' }); continue; }
    if (!plan.fields.length) continue;
    const fields = plan.fields.map(f => f.derived ? f : { ...f, orderSide: ARCHIVED_ORDER_SIDE });
    const stuck = fields.filter(f => !f.derived && !(f.campaignSide && f.campaignSide.ok));
    const blocked = plan.blocked || (stuck.length ? `공고 쪽으로 맞출 수 없는 칸이 있어 마감된 공고로는 맞출 수 없습니다: ${stuck.map(f => f.label).join(', ')}` : null);
    items.push({ ...base, fields, fingerprint: plan.fingerprint, blocked, joined: await _joinedCount(db, camp) });
  }
  // archived:true = 화면이 「마감 묶음을 아는 서버」 임을 확인하는 표시(배포 스큐 — 옛 서버는 ?archived=1 을 무시하고 진행 중 목록을 준다 · Codex P1)
  return { items, counts: { diverged: items.length }, archived: true };
}

/** 「따로 두기」 표시(결정 284) — 담당자 팝업이 다시 묻지 않는 작업. 칸이 없는 옛 DB = 정하지 않음. */
function _skipInfo(r) {
  return r && r.bidir_reconcile_skip_at
    ? { skipped: true, skippedAt: r.bidir_reconcile_skip_at, skippedBy: r.bidir_reconcile_skip_by || '' }
    : { skipped: false };
}

/** 지금까지 참여한 사람 수(안내용 · 작업표 채워진 줄 = 진행 현황 참여자와 같은 판정). 작업표가 없거나 못 읽으면 null(0 위장 금지). */
async function _joinedCount(db, camp) {
  if (!camp || !camp.linked_sheet_id || !camp.linked_tab_name) return null;
  try {
    const { filledSql } = require('../utils/rowNumbering');
    const { rows } = await db.query(
      `SELECT COUNT(*)::int AS n FROM campaign_participants p
        WHERE p.sheet_id = $1 AND p.tab_name = $2 AND p.active = TRUE AND p.deleted_at IS NULL AND ${filledSql('p')}`,
      [camp.linked_sheet_id, camp.linked_tab_name]);
    return rows[0] ? Number(rows[0].n) : null;
  } catch (_) { return null; }
}

/**
 * 「따로 두기」 켜고 끄기(결정 284) — 값이 다른 작업을 담당자 팝업이 더 묻지 않게(켜기) · 다시 묻게(끄기).
 * ★ 연결·값은 건드리지 않는다 — 이 표시는 "묻지 않음" 하나뿐이다. 이미 연결된(on) 작업·지운 작업은 거절한다.
 * @returns {Promise<{status:number, body:object}>}
 */
async function setReconcileSkip({ workOrderId, skip, actor = '', db } = {}) {
  const pool = db || require('../db/pool');
  const id = String(workOrderId || '').trim();
  if (!id) return { status: 400, body: { ok: false, code: 'work_order_required', error: '작업오더가 없습니다.' } };
  const { rows } = await pool.query(
    `UPDATE work_orders
        SET bidir_reconcile_skip_at = CASE WHEN $2::boolean THEN COALESCE(bidir_reconcile_skip_at, NOW()) ELSE NULL END,
            bidir_reconcile_skip_by = CASE WHEN $2::boolean THEN $3 ELSE '' END
      WHERE id = $1 AND deleted_at IS NULL AND COALESCE(bidir_state, 'off') <> 'on'
      RETURNING id, bidir_reconcile_skip_at, bidir_reconcile_skip_by`, [id, !!skip, String(actor || '').slice(0, 80)]);
  if (!rows.length) return { status: 409, body: { ok: false, code: 'reconcile_skip_not_applicable', error: '이미 맞춰졌거나 지워진 작업입니다. 새로고침해 주세요.' } };
  return { status: 200, body: { ok: true, workOrderId: id, ..._skipInfo(rows[0]) } };
}

/**
 * ★★ 결정 313 — 발행 때 자동 맞추기(사용자 확정 2026-10-30 「1.가」). 인트라넷 오더로 방금 만든 공고가 오더와 값이 다르면(발행 창에서
 * 상품 이름·구매시간 등을 고쳤다) 오더를 **공고 값으로** 맞추고 연결한다 = 담당자 팝업의 [공고대로 맞추기] 와 같은 판정·같은 저장 길.
 * 상품 이름은 시스템마다 따로(결정 285) — 맞추기 안에서 이미 지켜진다.
 * 공고 쪽으로 못 맞추는 칸이 하나라도 있거나 · 방금 만든 공고가 그 오더의 기준 공고가 아니면 **아무것도 바꾸지 않고** 이유만 돌려준다(fail-closed).
 * @returns {Promise<{ok:boolean, code?:string, reason?:string, labels:string[]}>}
 */
async function reconcileOnPublish({ workOrderId, campaignId, actor = '', db } = {}) {
  const pool = db || require('../db/pool');
  const lrq = require('./linkedRecruitQuota.service');
  const peek = await lrq.liveCampaignForWorkOrders(pool, [workOrderId]);
  if (!peek || String(peek.id) !== String(campaignId)) {
    return { ok: false, code: 'publish_reconcile_other_campaign', reason: '이 오더에 먼저 연결된 다른 공고가 있어 자동으로 맞추지 않았습니다', labels: [] };
  }
  const { rows: woRows } = await pool.query('SELECT * FROM work_orders WHERE id = $1', [workOrderId]);
  const { rows: cRows } = await pool.query('SELECT * FROM recruit_campaigns WHERE id = $1', [campaignId]);
  const { rows: opts } = await pool.query('SELECT * FROM campaign_options WHERE campaign_id = $1 ORDER BY sort_order, id', [campaignId]);
  if (!woRows[0] || !cRows[0]) return { ok: false, code: 'publish_reconcile_missing', reason: '오더나 공고를 다시 읽지 못했습니다', labels: [] };
  const plan = planReconcile(woRows[0], cRows[0], opts);
  // 안내용 칸 이름 — 상품 이름 칸은 뺀다(인트라넷은 자기 상품 이름을 지킨다 · 결정 285 — 「이름도 맞췄다」 로 읽히면 틀린 안내)
  const labels = [...new Set(plan.fields.filter(f => f.leaf !== 'name').map(f => f.label))];
  if (!plan.fields.length) return { ok: false, code: 'publish_reconcile_no_fields', reason: '다른 칸을 찾지 못했습니다', labels };
  if (plan.blocked) {   // 접수 뒤 못 바꾸는 칸 — 맞추기 화면에서도 못 맞춘다(그 칸만 알린다)
    const bl = [...new Set(plan.fields.filter(f => PERMANENT.has(f.key) && f.group === 'scalar').map(f => f.label))];
    return { ok: false, code: 'reconcile_blocked', reason: '접수 뒤에는 바꿀 수 없는 칸이라 맞출 수 없습니다', labels: bl };
  }
  // 고를 칸 = 파생(옵션 줄을 따라오는 합계) 아닌 칸 — 팝업 [공고대로 맞추기] 와 같은 규칙(reconcile-prompt.js sideBlock·picksFor)
  const pickable = plan.fields.filter(f => !f.derived);
  if (!pickable.length) return { ok: false, code: 'publish_reconcile_derived_only', reason: '옵션별 값은 같고 합계만 달라 공고 쪽으로 고를 칸이 없습니다', labels };
  const locked = pickable.find(f => !(f.campaignSide && f.campaignSide.ok));
  if (locked) return { ok: false, code: 'reconcile_campaign_side_locked', reason: `${locked.label} — ${(locked.campaignSide && locked.campaignSide.reason) || '공고 쪽으로 맞출 수 없는 칸입니다'}`, labels };
  const picks = {};
  for (const f of pickable) picks[f.id] = 'campaign';
  const r = await reconcileSharedOrder({ workOrderId, picks, fingerprint: plan.fingerprint, actor, opId: `publish-${campaignId}`, db });
  if (r.status === 200 && r.body && r.body.ok) return { ok: true, labels };
  return { ok: false, code: (r.body && r.body.code) || 'reconcile_failed', reason: (r.body && r.body.error) || '맞추지 못했습니다', labels };
}

module.exports = { reconcileSharedOrder, reconcileOnPublish, listReconcile, archivedCampaignSql, ARCHIVED_ORDER_SIDE, setReconcileSkip, _skipInfo, diffFields, _mixArr, _stripRenameMarks, fingerprint, planReconcile, _pairRows, _mixedBody, PERMANENT, SCALAR_LABEL, LEAF_LABEL };
