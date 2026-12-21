'use strict';
/**
 * ★★ 결정 514 — 보관(마감)된 네이버·쿠팡 동시진행 공고는 「글」만 고친다 · 고친 글은 연결 리뷰오더(인트라넷)에도 · 인트라넷에서 고친 글도 보관 공고에 (사용자 확정 2026-12-21)
 *
 * 글 = 리뷰가이드·특이사항·두 사진 묶음(work_detail.reviewGuide/specialNotes/reviewGuideImages/specialNotesImages)
 *    + 구매처별 유입가이드 글·사진(work_detail.dualChannelProduct.channels.{naver,coupang}.guide).
 * ★ 글 말고 공유 칸(인원·금액·구매시간·배송·구매처 주소·유입방식 …)이 바뀐 저장은 쓰기 0 으로 거절한다(사용자 확정 3.가).
 * ★ 보관 공고는 그 밖의 칸을 절대 다시 쓰지 않는다 — 결정 312 「보관 공고는 읽기만」의 예외는 글 칸 하나뿐이다(완화 금지).
 *   그래서 projectToCampaignInTx(상품·금액·주소까지 쓰는 투영)를 재사용하지 않고 글 전용 쓰기(writeGuidesInTx) 하나만 둔다.
 * ★ 연결 판정(정확히 오더 1개 · bidir on · 스위치 on · 같은 오더에 살아 있는 공고 0 · 그 오더의 보관 공고 = 이 공고 하나)이
 *   하나라도 어긋나면 「이 공고에만 저장 · 인트라넷에는 보내지 않음」(사용자 확정 4.가).
 * ★ 「손댄 글」 판정은 지금 공고 저장값과 비교한다(창이 보여 준 값) — 오더 스냅숏과만 비교하면 보관 뒤 갈라진 글을
 *   손대지 않아도 「바뀜」으로 읽어 인트라넷의 새 글을 옛 글로 덮는다(레드팀 3-1). 창을 연 시점 기준(bidir_base_sync_version)이
 *   있으면 그 시점 투영과도 같지 않아야 손댄 것으로 본다(창을 연 뒤 인트라넷이 고친 글을 옛 화면 값으로 덮지 않게).
 * ★ 오더 쓰기는 「지금 오더 값」 위에 손댄 글만 바꿔 공유 저장(applySharedPatch · origin campaign)으로 보낸다 —
 *   구매처 칸(channels)은 통째 한 칸이라 기준 스냅숏 위에 얹으면 창을 연 뒤 인트라넷이 바꾼 금액·주소를 옛 값으로 되돌린다.
 */
const { logger } = require('../utils/logger');
const { campaignHasDualChannels, normalizeDualChannelProduct } = require('../utils/dualChannel');

const TEXT_KEYS = Object.freeze(['reviewGuide', 'specialNotes', 'reviewGuideImages', 'specialNotesImages']);
const CHANNELS = Object.freeze(['naver', 'coupang']);
const TEXT_LABELS = Object.freeze({ reviewGuide: '리뷰가이드', specialNotes: '특이사항', reviewGuideImages: '리뷰가이드 사진', specialNotesImages: '특이사항 사진' });
const CHANNEL_LABELS = Object.freeze({ naver: '네이버 유입가이드', coupang: '쿠팡 유입가이드' });
/** 오더로 못 보낼 때의 이유(사람 말) — 화면·응답이 그대로 보여 준다. */
const REASON_TEXT = Object.freeze({
  order_missing: '연결된 리뷰오더가 삭제됐거나 없어',
  order_multiple: '이 공고에 연결된 리뷰오더가 둘 이상이라',
  order_not_linked: '리뷰오더와 아직 맞춰지지 않은 공고라',
  switch_off: '리뷰오더와 맞추는 저장이 잠시 꺼져 있어',
  live_campaign: '같은 리뷰오더로 진행 중인 다른 모집공고가 있어',
  archived_multiple: '같은 리뷰오더에 보관된 공고가 여럿이라',
});

const _t = v => String(v == null ? '' : v).replace(/\r\n?/g, '\n').trim();
function _wd(camp) {
  let wd = camp && camp.work_detail;
  if (typeof wd === 'string') { try { wd = JSON.parse(wd); } catch (_) { wd = null; } }
  return wd && typeof wd === 'object' && !Array.isArray(wd) ? wd : {};
}
/** 키 순서와 무관한 비교용 글자. */
function _canon(v) {
  if (Array.isArray(v)) return `[${v.map(_canon).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${_canon(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}
function _product(raw) {
  if (!raw) return null;
  try { return normalizeDualChannelProduct(typeof raw === 'string' ? JSON.parse(raw) : raw); } catch (_) { return null; }
}
function _orderProduct(state) {
  let list = state && state.product_options_json;
  if (typeof list === 'string') { try { list = JSON.parse(list); } catch (_) { return null; } }
  return Array.isArray(list) && list.length === 1 ? _product(list[0]) : null;
}
const _guideOf = (p, ch) => {
  const g = p && p.channels && p.channels[ch] && p.channels[ch].guide;
  return { text: g && typeof g.text === 'string' ? g.text : '', images: g && Array.isArray(g.images) ? g.images.slice() : [] };
};
const _guideKey = g => JSON.stringify([_t(g.text), g.images.map(String)]);
const _textNorm = (k, v) => require('../utils/campaignSharedEdit').norm(k, v);

/** 보관된 동시진행 공고인가(이 모듈이 맡는 공고). */
function isArchivedDual(camp) {
  return !!(camp && camp.archived_at && campaignHasDualChannels(camp));
}

/** 오더 → 그 오더와 짝인 보관 공고들(짝짓기 단일 출처 LINKED_WO_ON). */
async function _archivedCampaignsForOrder(db, woId, lock = false) {
  const { LINKED_WO_ON } = require('./linkedRecruitQuota.service');
  const { rows } = await db.query(
    `SELECT c.* FROM recruit_campaigns c JOIN work_orders w ON w.id = $1
      WHERE c.archived_at IS NOT NULL AND ${LINKED_WO_ON}
      ORDER BY c.id${lock ? ' FOR UPDATE OF c' : ''}`, [String(woId)]);
  return rows;
}
/** 공고 → 짝인 (지워지지 않은) 오더들. */
async function _ordersForCampaign(db, campaignId) {
  const { LINKED_WO_ON } = require('./linkedRecruitQuota.service');
  const { rows } = await db.query(
    `SELECT w.* FROM work_orders w JOIN recruit_campaigns c ON c.id = $1
      WHERE w.deleted_at IS NULL AND ${LINKED_WO_ON} ORDER BY w.id`, [String(campaignId)]);
  return rows;
}

/**
 * 보관 동시진행 공고의 글을 오더로 보낼 수 있나.
 * ★ 저장에서는 잠금(L1 · 공고 행) 안에서 부른다. 화면 열기(GET)는 표시용으로 잠금 없이 부른다.
 * @returns {Promise<{mode:'linked', wo:object} | {mode:'local', reason:string}>}
 */
async function resolveLink(db, camp) {
  const local = reason => ({ mode: 'local', reason });
  const wos = await _ordersForCampaign(db, camp.id);
  if (!wos.length) return local('order_missing');
  if (wos.length > 1) return local('order_multiple');
  const wo = wos[0];
  if (wo.bidir_state !== 'on') return local('order_not_linked');
  const sw = await require('../utils/bidirSwitch').readBidirSwitch(db);
  if (sw.campaign_edit !== 'on') return local('switch_off');
  const live = await require('./linkedRecruitQuota.service').liveCampaignForWorkOrders(db, [wo.id]);
  if (live) return local('live_campaign');
  const arch = await _archivedCampaignsForOrder(db, wo.id);
  if (arch.length !== 1 || String(arch[0].id) !== String(camp.id)) return local('archived_multiple');
  return { mode: 'linked', wo };
}

/**
 * 인트라넷 등 다른 출처의 오더 저장 → 글을 따라 쓸 보관 공고(살아 있는 공고가 없는 오더에서만 부른다 · 잠근다).
 * 정확히 하나 · 동시진행 · 그 공고와 짝인 오더도 이 오더 하나일 때만. 아니면 null(쓰지 않음).
 */
async function archivedTargetForOrderInTx(client, woId) {
  const rows = await _archivedCampaignsForOrder(client, woId, true);
  if (rows.length !== 1 || !campaignHasDualChannels(rows[0])) return null;
  const wos = await _ordersForCampaign(client, rows[0].id);
  if (wos.length !== 1 || String(wos[0].id) !== String(woId)) return null;
  return rows[0];
}

/**
 * 글 칸만 공고에 쓴다(보관 공고만 · 그 밖의 칸은 바이트 그대로). values = { text: {키: 값}, guides: {naver|coupang: {text, images}} }.
 * 구매처 가이드는 공고에 구매처 설정이 있을 때 그 구매처의 guide 만 바꾼다(주소·금액·유입방식은 손대지 않는다).
 * @returns {Promise<string[]>} 실제로 바뀐 칸 이름(사람 말)
 */
async function writeGuidesInTx(client, campaignId, values) {
  const { rows } = await client.query('SELECT work_detail FROM recruit_campaigns WHERE id = $1 AND archived_at IS NOT NULL FOR UPDATE', [String(campaignId)]);
  if (!rows.length) throw Object.assign(new Error('보관된 공고를 찾지 못했습니다.'), { code: 'archived_campaign_missing' });
  const wd = _wd(rows[0]);
  const next = JSON.parse(JSON.stringify(wd));
  const applied = [];
  for (const [k, v] of Object.entries((values && values.text) || {})) {
    if (!TEXT_KEYS.includes(k)) continue;
    const cur = wd[k] === undefined ? (Array.isArray(v) ? [] : '') : wd[k];
    if (JSON.stringify(cur) !== JSON.stringify(v)) { next[k] = v; applied.push(TEXT_LABELS[k]); }
  }
  const dp = next.dualChannelProduct;
  for (const [ch, g] of Object.entries((values && values.guides) || {})) {
    if (!CHANNELS.includes(ch) || !dp || !dp.channels || !dp.channels[ch] || typeof dp.channels[ch] !== 'object') continue;
    const want = { text: String(g.text || ''), images: Array.isArray(g.images) ? g.images.map(String) : [] };
    if (JSON.stringify(_guideOf(dp, ch)) !== JSON.stringify(want)) { dp.channels[ch].guide = want; applied.push(CHANNEL_LABELS[ch]); }
  }
  if (applied.length) {
    await client.query('UPDATE recruit_campaigns SET work_detail = $2::jsonb, updated_at = NOW() WHERE id = $1 AND archived_at IS NOT NULL', [String(campaignId), JSON.stringify(next)]);
  }
  return applied;
}

/** 오더 상태 → 보관 공고에 실을 글(살아 있는 공고 투영과 같은 프리필 · 구매처 가이드는 정규화한 상품에서). */
function guideValuesFromOrder(state) {
  const p = require('./sharedPatch.service')._prefillOf(state);
  const text = {
    reviewGuide: String(p.wd_review || ''), reviewGuideImages: p.wd_review_images || [],
    specialNotes: String(p.wd_notes || ''), specialNotesImages: p.wd_notes_images || [],
  };
  const prod = _orderProduct(state);
  const guides = {};
  if (prod) for (const ch of CHANNELS) guides[ch] = _guideOf(prod, ch);
  return { text, guides };
}

/** 오더의 글을 보관 공고에 맞춘다(같은 트랜잭션). */
async function projectFromOrderInTx(client, campaignId, orderState) {
  return writeGuidesInTx(client, campaignId, guideValuesFromOrder(orderState));
}

/**
 * 오더 저장 전·후에 **실제로 바뀐 글만** (리뷰 지적 2 — 금액만 바꾼 저장이 보관 공고의, 오더와 다른 글을 오더의 옛 글로 덮지 않게).
 * 비교는 공고에 실릴 모양(guideValuesFromOrder) 기준. @returns {{text:object, guides:object}}
 */
function changedGuideValues(beforeState, afterState) {
  const a = guideValuesFromOrder(beforeState), b = guideValuesFromOrder(afterState);
  const text = {}, guides = {};
  for (const k of TEXT_KEYS) if (JSON.stringify(a.text[k]) !== JSON.stringify(b.text[k])) text[k] = b.text[k];
  for (const ch of CHANNELS) if (b.guides[ch] && (!a.guides[ch] || _guideKey(a.guides[ch]) !== _guideKey(b.guides[ch]))) guides[ch] = b.guides[ch];
  return { text, guides };
}
async function projectChangedFromOrderInTx(client, campaignId, beforeState, afterState) {
  return writeGuidesInTx(client, campaignId, changedGuideValues(beforeState, afterState));
}

/**
 * 글 말고 바뀐 칸(지금 공고 저장값과 비교 · 정규화는 기존 판정 함수 그대로) → 사람 말 목록. 있으면 저장 전체를 거절한다.
 * body = normalizeCampaignSettings 를 거친 저장 본문.
 */
function otherChanges({ camp, body, feeRows = null }) {
  const edit = require('../utils/campaignSharedEdit');
  const b = body || {};
  const wdS = _wd(camp);
  const wdB = b.work_detail && typeof b.work_detail === 'object' ? b.work_detail : {};
  const out = [];
  // 썸네일·구매시간·상품 페이지·구매채널·필수 배송메세지·배송비·쿠폰·유입방식(글 칸은 뺀다)
  const noText = { ...b, work_detail: Object.fromEntries(Object.entries(wdB).filter(([k]) => !TEXT_KEYS.includes(k))) };
  out.push(...edit.driftFromCampaign({ ...camp, work_detail: wdS }, noText));
  const sent = v => v !== undefined && v !== null && v !== '';
  const num = v => Number(v) || 0;
  if (sent(b.review_fee) && num(b.review_fee) !== num(camp.review_fee)) out.push('리뷰비');
  if (sent(b.recruit_total) && num(b.recruit_total) !== num(camp.recruit_total)) out.push('총모집');
  if (sent(b.daily_limit) && num(b.daily_limit) !== num(camp.daily_limit)) out.push('일 진행 건수');
  if (typeof b.skip_weekends === 'boolean' && b.skip_weekends !== (camp.skip_weekends === true)) out.push('주말 제외');
  for (const [k, label] of [['delivery_type', '배송 방식'], ['work_kind', '체험단 종류'], ['review_type', '리뷰타입']]) {
    if (sent(b[k]) && _t(b[k]) !== _t(camp[k])) out.push(label);
  }
  if (Array.isArray(b.review_type_mix) && _canon(b.review_type_mix) !== _canon(Array.isArray(camp.review_type_mix) ? camp.review_type_mix : [])) out.push('리뷰타입 수량');
  if (Object.prototype.hasOwnProperty.call(wdB, 'payAmount') && num(wdB.payAmount) !== num(wdS.payAmount)) out.push('결제금액');
  if (Object.prototype.hasOwnProperty.call(wdB, 'inflowGuideHtml') && _t(wdB.inflowGuideHtml) !== _t(wdS.inflowGuideHtml)) out.push('공통 유입가이드');
  // 구매처 설정 — 구매처별 가이드 글·사진만 빼고 같아야 한다(주소·금액·유입방식·인원·상품 이름)
  if (Object.prototype.hasOwnProperty.call(wdB, 'dualChannelProduct')) {
    // 리뷰 지적 3 — 일 진행 건수 0 과 칸 없음은 같은 값(수량 계약: 둘 다 「지정 안 함」 · 화면은 0 을 실어 보낸다)
    const strip = p => { const c = JSON.parse(JSON.stringify(p)); for (const ch of CHANNELS) if (c.channels && c.channels[ch]) delete c.channels[ch].guide;
      if (c.base && typeof c.base === 'object' && !Number(c.base.daily)) delete c.base.daily; return c; };
    const pb = _product(wdB.dualChannelProduct), ps = _product(wdS.dualChannelProduct);
    if (!pb || !ps || _canon(strip(pb)) !== _canon(strip(ps))) out.push('구매처 설정(주소·금액·유입방식·인원)');
  }
  if (Array.isArray(b.fee_schedules) && Array.isArray(feeRows)) {
    const { normalizeFeeSchedules } = require('../utils/campaignFee');
    const key = list => (list || []).map(r => `${r.effectiveFrom}~${Number(r.reviewFee)}`).join('|');
    if (key(normalizeFeeSchedules(b.fee_schedules)) !== key(feeRows)) out.push('기간별 리뷰비');
  }
  return [...new Set(out)];
}

/**
 * 손댄 글.
 * ★ 리뷰 지적 1 — 화면이 창을 연 시점의 공고 글(archived_open_guides)을 돌려보내면 그것 **하나만** 기준이다(사람이 본 값).
 *   지금 DB 값·오더 스냅숏과 비교하면, 창을 연 뒤 인트라넷이 바꿔 공고에 투영된 글을 손대지 않은 옛 글로 덮는다.
 * 기준이 없으면(옛 화면) 종전: 지금 공고 값과 다르고, 창을 연 시점 오더 투영(있으면)과도 다른 것.
 * @returns {{ text: string[], channels: string[] }}
 */
function touchedGuides({ camp, body, baseView = null, baseProduct = null, openWd = null }) {
  const wdS = _wd(camp);
  const wdB = body && body.work_detail && typeof body.work_detail === 'object' ? body.work_detail : {};
  const blank = k => (k.endsWith('Images') ? [] : '');
  const text = [];
  for (const k of TEXT_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(wdB, k)) continue;
    const nb = _textNorm(k, wdB[k]);
    if (openWd) { if (nb !== _textNorm(k, openWd[k] === undefined ? blank(k) : openWd[k])) text.push(k); continue; }
    if (nb === _textNorm(k, wdS[k] === undefined ? blank(k) : wdS[k])) continue;
    if (baseView && nb === _textNorm(k, baseView[k])) continue;
    text.push(k);
  }
  const channels = [];
  const pb = Object.prototype.hasOwnProperty.call(wdB, 'dualChannelProduct') ? _product(wdB.dualChannelProduct) : null;
  const ps = _product(wdS.dualChannelProduct);
  const po = openWd ? _product(openWd.dualChannelProduct) : null;
  if (pb && (ps || po)) {
    for (const ch of CHANNELS) {
      const gb = _guideKey(_guideOf(pb, ch));
      if (po) { if (gb !== _guideKey(_guideOf(po, ch))) channels.push(ch); continue; }
      if (gb === _guideKey(_guideOf(ps, ch))) continue;
      if (baseProduct && gb === _guideKey(_guideOf(baseProduct, ch))) continue;
      channels.push(ch);
    }
  }
  return { text, channels };
}
/** 화면이 돌려보낸 「창을 연 시점의 공고 글」 — 저장 본문과 같은 다듬기를 거친다. 모양이 이상하면 null(종전 판정). */
function _openWdOf(b) {
  const o = b && b.archived_open_guides;
  const wd = o && typeof o === 'object' && o.work_detail && typeof o.work_detail === 'object' && !Array.isArray(o.work_detail) ? o.work_detail : null;
  if (!wd) return null;
  try { return require('../utils/sanitizeGuideHtml').sanitizeWorkDetail({ ...wd }); } catch (_) { return null; }
}

const _labels = t => [...t.text.map(k => TEXT_LABELS[k]), ...t.channels.map(ch => CHANNEL_LABELS[ch])];

/**
 * 보관 동시진행 공고 저장(같은 트랜잭션 · 호출부 = dualChannelSettings.saveCampaignSettingsInTx 가 L1·공고 행을 이미 잠갔다).
 * 돌려주는 모양은 applyCampaignSharedSave 와 같게 맞춘다(active=true → 호출부는 공유 칸을 쓰지 않고 공유 work_detail 키를 지금 DB 값으로 되살린다).
 * @returns {Promise<{response:{status,body}} | object>}
 */
async function saveInTx(client, { current, body, actor = '' }) {
  const camp = { ...current, work_detail: _wd(current) };
  const b = body || {};
  let feeRows = null;
  if (Array.isArray(b.fee_schedules)) {
    const { rows } = await client.query(
      `SELECT to_char(effective_from,'YYYY-MM-DD') AS "effectiveFrom", review_fee AS "reviewFee"
         FROM campaign_fee_schedules WHERE campaign_id = $1 ORDER BY effective_from`, [camp.id]);
    feeRows = rows;
  }
  const other = otherChanges({ camp, body: b, feeRows });
  if (other.length) {
    return { response: { status: 409, body: { ok: false, code: 'archived_text_only', fields: other,
      error: `보관된 공고는 리뷰가이드·특이사항·사진·구매처 유입가이드 글만 고칠 수 있어 저장하지 않았습니다. 바뀐 칸: ${other.join(', ')}. 창을 닫고 다시 열어 글만 고쳐 주세요.` } } };
  }
  const strip = shared => ({ active: true, archived: true, link: null, shared, windowsWritable: false,
    participation: camp.participation_mode === true, landingShared: true, keepProductLines: false });
  const link = await resolveLink(client, camp);
  const wdB = b.work_detail && typeof b.work_detail === 'object' ? b.work_detail : {};
  const pb = Object.prototype.hasOwnProperty.call(wdB, 'dualChannelProduct') ? _product(wdB.dualChannelProduct) : null;
  const openWd = _openWdOf(b);

  if (link.mode === 'local') {
    const t = touchedGuides({ camp, body: b, openWd });
    const values = { text: Object.fromEntries(t.text.map(k => [k, wdB[k]])), guides: Object.fromEntries(t.channels.map(ch => [ch, _guideOf(pb, ch)])) };
    const applied = await writeGuidesInTx(client, camp.id, values);
    if (applied.length) logger.info(`[archived-dual] ${camp.id} 글만 공고에 저장(오더 미전송 · ${link.reason}): ${applied.join(', ')}`);
    return strip({ archived: { mode: 'local', reason: link.reason, reason_text: REASON_TEXT[link.reason] || '' },
      changed: [], local_changed: applied, overwritten: [], applied: [] });
  }

  // ── 연결: 손댄 글만 지금 오더 위에 얹어 공유 저장 → 오더 글을 보관 공고에 맞춘다 ──
  const shared = require('./sharedPatch.service');
  const edit = require('../utils/campaignSharedEdit');
  const wo = link.wo;
  const theirs = shared.readSharedState(wo);
  let baseView = null, baseProduct = null;
  const bv = Number(b.bidir_base_sync_version) || 0;
  if (bv) {
    const { rows } = await client.query('SELECT state FROM work_order_shared_snapshots WHERE work_order_id = $1 AND sync_version = $2', [wo.id, bv]);
    if (rows.length) { baseView = edit.campaignViewOf(rows[0].state, camp); baseProduct = _orderProduct(rows[0].state); }
  }
  const t = touchedGuides({ camp, body: b, baseView, baseProduct, openWd });
  const theirsView = edit.campaignViewOf(theirs, camp);
  const mine = {};
  if (t.text.length) {
    const synthetic = { work_detail: Object.fromEntries(TEXT_KEYS.map(k => [k, t.text.includes(k) ? wdB[k] : theirsView[k]])) };
    const plan = edit.planCampaignSharedEdit({ baseState: theirs, camp, body: synthetic });
    if (plan.unmappable.length) {
      const labels = [...new Set(plan.unmappable.map(u => u.label))];
      return { response: { status: 409, body: { ok: false, code: 'campaign_field_unmappable', fields: plan.unmappable,
        error: `이 칸은 공고에서 이 모양으로 바꿀 수 없어 저장하지 않았습니다: ${labels.join(', ')}. 리뷰오더(인트라넷)에서 고쳐 주세요.` } } };
    }
    Object.assign(mine, plan.mine);
  }
  if (t.channels.length) {
    let list = theirs.product_options_json;
    if (typeof list === 'string') { try { list = JSON.parse(list); } catch (_) { list = null; } }
    if (!Array.isArray(list) || list.length !== 1 || !list[0] || !list[0].channels) {
      return { response: { status: 409, body: { ok: false, code: 'archived_order_product_missing',
        error: '연결된 리뷰오더의 구매처 설정을 읽지 못해 구매처 유입가이드를 저장하지 않았습니다. 개발 담당에게 알려 주세요.' } } };
    }
    const next = JSON.parse(JSON.stringify(list));
    for (const ch of t.channels) {
      if (!next[0].channels[ch]) continue;
      next[0].channels[ch] = { ...next[0].channels[ch], guide: _guideOf(pb, ch) };
    }
    mine.product_options_json = JSON.stringify(next);
  }
  // 창을 연 뒤 리뷰오더(인트라넷)에서 먼저 바뀐 글을 이 저장이 덮는가(나중 저장 우선 · 결정 275 와 같은 알림)
  const overwritten = [];
  if (baseView) for (const k of t.text) {
    if (_textNorm(k, theirsView[k]) !== _textNorm(k, baseView[k])) overwritten.push({ label: TEXT_LABELS[k], before: k.endsWith('Images') ? '사진 묶음' : String(theirsView[k] || '').slice(0, 60) });
  }
  if (baseProduct) {
    const tp = _orderProduct(theirs);
    for (const ch of t.channels) {
      if (tp && _guideKey(_guideOf(tp, ch)) !== _guideKey(_guideOf(baseProduct, ch))) overwritten.push({ label: CHANNEL_LABELS[ch], before: String(_guideOf(tp, ch).text || '').slice(0, 60) });
    }
  }
  let out = null;
  if (Object.keys(mine).length) {
    out = await shared.applySharedPatchInTx(client, { workOrderId: wo.id, mine, baseVersion: Number(wo.sync_version) || 0,
      origin: 'campaign', conflictPolicy: 'last_writer', actor: actor || '리뷰웹 공고(보관)', archivedCampaignId: camp.id,
      opId: b.bidir_op_id ? String(b.bidir_op_id).slice(0, 120) : '' });
    if (out.status !== 200) return { response: { status: out.status, body: out.body } };
  }
  // 오더 글 → 보관 공고. 오더에서 바뀐 글은 공유 저장 안(applySharedPatch · archivedCampaignId)이 이미 맞췄다.
  // 여기서는 **손댄 글만** 오더 값으로 한 번 더 맞춘다(손댄 값이 이미 오더와 같아 오더가 안 바뀐 경우 · 리뷰 지적 2 — 손대지 않은 글은 건드리지 않는다).
  const { rows: w2 } = await client.query('SELECT * FROM work_orders WHERE id = $1', [wo.id]);
  const fromOrder = guideValuesFromOrder(shared.readSharedState(w2[0]));
  const applied = await writeGuidesInTx(client, camp.id, {
    text: Object.fromEntries(t.text.map(k => [k, fromOrder.text[k]])),
    guides: Object.fromEntries(t.channels.filter(ch => fromOrder.guides[ch]).map(ch => [ch, fromOrder.guides[ch]])) });
  if (applied.length) logger.info(`[archived-dual] ${camp.id} 오더 글을 보관 공고에 맞춤: ${applied.join(', ')}`);
  return strip({ archived: { mode: 'linked' }, sync_version: out ? out.body.sync_version : Number(wo.sync_version) || 0,
    changed: out && (out.body.applied || []).length ? _labels(t) : [], overwritten, applied: out ? out.body.applied || [] : [], idempotent: !!(out && out.body.idempotent) });
}

/** 화면 열기(GET)용 — 보관 동시진행 공고면 { mode, reason?, reason_text?, sync_version?, work_order_id? }, 아니면 null. 실패 = null(종전 화면). */
async function describeForEditor(db, camp) {
  if (!isArchivedDual(camp)) return null;
  const link = await resolveLink(db, camp);
  if (link.mode === 'local') return { mode: 'local', reason: link.reason, reason_text: REASON_TEXT[link.reason] || '' };
  return { mode: 'linked', sync_version: Number(link.wo.sync_version) || 0, work_order_id: link.wo.id };
}

module.exports = {
  TEXT_KEYS, CHANNELS, REASON_TEXT, isArchivedDual, resolveLink, archivedTargetForOrderInTx, writeGuidesInTx,
  guideValuesFromOrder, projectFromOrderInTx, changedGuideValues, projectChangedFromOrderInTx, otherChanges, touchedGuides, saveInTx, describeForEditor,
};
