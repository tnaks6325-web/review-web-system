const express = require('express');
const router = express.Router();
// Track B(trackB.routes.js)가 경로 문자열 대신 이름으로 부르는 핸들러 모음 — 맨 아래 router.handlers 로 내보낸다(결정 270).
const { lastRouteHandler } = require('../utils/routeHandlers');
const _handlers = {};
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const pool = require('../db/pool');
const campaignQtyTiers = require('../services/campaignQtyTiers.service');   // ★ 결정 289 — 인당 구매수량 단계
const blogGuideSvc = require('../services/blogGuide.service');   // ★ 결정 522 — 블로그 가이드 칸(공고 저장 · 공개 보기)
const blogFastBonusSvc = require('../services/blogFastBonus.service');   // ★ 결정 512 — 블로그 빠른 포스팅 추가금 구간표(공고 저장 · 신청 박제)
const blogGradeSvc = require('../services/blogGrade.service');   // ★ 결정 508 — 블로그 블덱스 등급 기록 · 공고 최소 등급
const blogPurchaseDate = require('../utils/blogPurchaseDate');   // ★ 결정 509 — 블로그 승인 때 정하는 구매 날짜(배정일) · 날짜 검증·기한·문구 단일 출처
const { authMiddleware, adminOrMasterMiddleware } = require('../middleware/auth.middleware');
const { appendSheet, readSheet } = require('../services/sheets.service');
const { logger } = require('../utils/logger');
const {
  computeCampaignState, nextOpenAt,
  fetchCampaignCounts,
  totalQuotaUsage,
  seatsExhausted,
  fetchOptionCounts,
  fetchOptionCountsBatch,
  computeOptionView,
  computeOptionViews,
  fetchSequentialCampaignIds,
  sequentialFor,   // ★ 결정 228 — 순차진행 일정표 꺼내기
  withoutOwnHold,
  liveOptions,
  timeStrToMinutes,
  kstDayStartUtc,
  kstTodayAt,
  isArchivedCampaign,      // ★ 결정 432 — 보관 판정 한 곳(참여 관문 · 공개 상세)
  receiptShownTodayFilled,   // ★ 결정 507 — 영수증 공고 「오늘 모집」 표시 숫자
  reviewerArchivedState,
} = require('../services/campaignState.service');
const { deriveSchedules, tabsOfCampaigns, scheduleFor, describeTabDates } = require('../services/campaignSchedule.service');
const { sequentialDisplay, joinedDisplay } = require('../utils/sequentialDisplay');   // ★ 결정 214
const { sanitizeWorkDetail, sanitizeGuideHtml, sanitizeGuideImages, GUIDE_IMAGE_FIELDS } = require('../utils/sanitizeGuideHtml');
const { isIntranetAdminCampaignToken } = require('../services/reviewerCampaignEditor.service');
const {
  normalizeFeeSchedules, currentReviewFee, resolveReviewFee, kstDateStr,
} = require('../utils/campaignFee');
// ★ 087: 리뷰타입 판정은 utils/reviewType 단일 출처 — 여기서 정규식을 다시 만들지 말 것
//   (화면마다 규칙을 두면 "공고는 구매확정인데 검수는 리뷰"로 갈라진다)
const { normalizeReviewType } = require('../utils/reviewType');
const { unitInflowType, effectiveInflow, guideMissingUnits } = require('../utils/unitInflow');   // ★ 결정 333 — 선택지마다 유입방식
const { campaignHasDualChannels, DUAL_CHANNEL_NOT_READY } = require('../utils/dualChannel');
const { normalizeReviewTypeMix, validateReviewTypeMix, validateOptionReviewTypeMix } = require('../utils/reviewTypeMix');
const { normalizeDeliveryTypeMix, validateDeliveryTypeMix } = require('../utils/deliveryTypeMix');
const { deliveryBaseType } = require('../utils/deliveryType');
const { normalizeDeliveryReviewFeeMix, validateDeliveryReviewFeeMix, DELIVERY_MIX_KEYS } = require('../utils/deliveryReviewFee');
const { normalizeRecruitBadges } = require('../utils/recruitBadges');
// ★ 099: 체험단 종류(리뷰/블로그) 저장 정규화 — 판정 단일 출처. 사본을 만들지 않는다.
const { workKindForStore, resolveWorkKind, isBlogKind, isQnaKind, isBookingKind, isReceiptKind, isWorkKindReady, workKindNotReadyBody } = require('../utils/workKind');
const { weekendPublicationState } = require('../services/campaignWeekend.service');
// ★ 101 블로그URL — 형식 판정은 포스팅URL 과 **같은 단일 출처**(둘 다 "사람이 붙여넣는 주소").
//   라벨만 다르다: 블로그URL = 블로그 주소 / 포스팅URL = 쓴 글 주소.
const { isPostUrl, BLOG_URL_HINT } = require('../utils/blogPostUrl');
const { workKindForTab: tabWorkKind, workKindForTabInTx: tabWorkKindInTx } = require('../services/workKindContext.service');
const applyQueue = require('../services/applyQueue.service');
const publicRead = require('../services/publicReadFacade.service');   // ★ 결정 571 — 로그인 없는 공고 화면의 공유 읽기(관리자·참여·주문은 쓰지 않는다)
const qnaSlots = require('../services/qnaSlots.service');   // ★ 결정 321 3단계 — Q&A 자리 묶기
const bookingSlots = require('../services/bookingSlots.service');   // ★ 결정 409 — 네이버예약리뷰 날짜 자리 묶기
const receiptPoolSvc = require('../services/receiptPool.service');   // ★ 결정 434 — 영수증리뷰 참여 순간 영수증 한 장 배정
const { syncCampaignRecruitTotal, displayRecruitTotalForCampaign, assertCampaignRecruitTotal } = require('../services/linkedRecruitQuota.service');
const { loadPopularCreditMatches, loadPopularCreditState, canUsePopularCredit } = require('../services/popularCredit.service');
const campaignPair = require('../services/campaignPair.service');   // ★ 결정 548 — 함께 신청 판정 단일 출처
const { normName } = require('../services/identity.service');
const { repurchaseDays } = require('../utils/repurchaseGuard');
const { reviewerSessionMiddleware } = require('../services/reviewerSession.service');
const { assertReviewerActive } = require('../services/reviewerSuspension.service');   // ★ 결정 450
const { recoverActiveHolds } = require('../services/campaignHoldRecovery.service');

/** work_detail 저장용 정규화(M2 변경②): 발행/수정 시점 sanitize(§03-E 이중 적용의 1차) + JSON 문자열화 */
function _prepWorkDetail(wd) {
  if (wd === undefined) return undefined;              // 미전달 = 변경 없음(COALESCE 유지)
  if (!wd || typeof wd !== 'object') return null;      // 명시적 비움
  const out = { ...wd, inflowGuideHtml: sanitizeGuideHtml(wd.inflowGuideHtml) };
  // ★ 첨부 이미지 배열(리뷰가이드·특이사항)은 우리 프록시 주소만 · 칸당 4장 — 화면만 믿지 않는다.
  //   미전송 필드는 만들지 않는다(옛 스냅샷에 빈 배열을 심지 않기 위해).
  for (const f of GUIDE_IMAGE_FIELDS) {
    if (out[f] !== undefined) out[f] = sanitizeGuideImages(out[f]);
  }
  return JSON.stringify(out);
}

// ID 생성 헬퍼
/**
 * ★ 086: 이체 은행 값 정규화 — 'kbank' | 'hana' 두 값만 통과시킨다.
 *   그 외(오타·구버전 클라이언트·임의 문자열)는 **null**(=자동 판정으로 되돌림).
 *   자유 문자열을 그대로 저장하면 대상 추출에서 어느 은행에도 안 잡혀 그 탭 전체가
 *   조용히 입금에서 빠진다 — 틀린 값보다 빈 값(레포 규율).
 */
function _normTransferBank(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  // 결정 247(2026-10-15) — 'advertiser' = 업체입금(업체가 페이백을 직접 보낸다 · 우리 이체에서 빠진다).
  // 결정 292(2026-10-26) — 'split_kbank'|'split_hana' = 제품비는 업체 · 리뷰비만 우리(그 은행으로).
  return (s === 'kbank' || s === 'hana' || s === 'advertiser' || s === 'split_kbank' || s === 'split_hana') ? s : null;
}
/* 결정 292 — 제품비를 업체가 보내는 이체은행 값인가(업체입금 · 제품비 업체) */
function _isGoodsAdvBank(v) { const s = _normTransferBank(v); return s === 'advertiser' || s === 'split_kbank' || s === 'split_hana'; }
/* 그 작업의 실제 입금 방식(공고 → 탭)을 이체은행 코드로 — 제품비를 업체가 보내면 그 코드, 아니면 '' */
function _effGoodsAdvCode(pay, campRaw, tabRaw) {
  const m = pay.payoutModeFrom(campRaw, tabRaw);
  return m.mode === 'advertiser' ? 'advertiser' : m.mode === 'split' ? pay.SPLIT_PAYOUT[m.bank] : '';
}
/* 업체입금을 고를 수 있는 공고인가(시트 없는 연결 작업 + 주인 업체) — 못 고르면 저장 전체를 막고 이유를 말한다(막다른 길 방지). */
async function _advertiserPayoutGate(sheetId, tabName) {
  return require('../services/advertiserPayout.service').checkAdvertiserPayoutAllowed({ sheetId, tabName });
}

function _genCampaignId() {
  return 'camp_' + crypto.randomBytes(6).toString('hex');
}

/** 공고에 연결된 작업오더의 유입방식(inflow_type)을 라이브 역조회.
 *  우선순위: work_orders.linked_campaign_id = campId(발행 시 기록) → source_work_order_id 보조.
 *  Track A 무접촉(읽기만) · 실패/미연결은 '' 폴백(fail-soft — 홀드/제출 경로에 영향 없음). */
/* ★★ 짝짓기 규칙 사본 금지 — 정원 폴백·혼합 조합과 **같은 작업오더**를 본다
     (`linkedRecruitQuota` 공유 조각). ⚠ 이 통합으로 **소프트삭제된 오더는 근거에서 빠진다**
     (종전에는 `deleted_at` 필터가 없어 지워진 오더의 값도 썼다) — 레포의 반복 규율과 같은 방향이다. */
async function _lookupInflowType(campId, sourceWoId, db) {
  try {
    const { linkedWorkOrderForCampaign } = require('../services/linkedRecruitQuota.service');
    const wo = await linkedWorkOrderForCampaign(
      { id: campId || '', source_work_order_id: sourceWoId || '' }, ['inflow_type'], db);
    return (wo && wo.inflow_type) || '';
  } catch (_) {
    return '';   // 컬럼/테이블 이슈 등은 조용히 폴백(라이브 핫패스 보호)
  }
}

/** 저장된 유입방식(둘 중 하나일 때만 값) — 없으면 ''(= 작업오더 폴백 대상). */
function _savedInflowType(workDetail) {
  const v = String((workDetail && workDetail.inflowType) || '');
  return (v === 'guide' || v === 'link') ? v : '';
}

/**
 * 현금영수증 안내(1단계) — 모집공고의 직접 설정이 진실원본이고, 이전 탭 진행방식의
 * '현영' 표기는 호환용 폴백이다. 무시트 작업은 tab_configs가 없으므로 직접 설정 없이는
 * 리뷰어 구매 안내가 사라진다.
 *   리뷰어가 결제 단계에서 지출증빙 발행을 놓치지 않도록 work-detail에 사업자번호 +
 *   채널별(네이버/쿠팡) 발행방법 이미지를 동봉한다. 발행 여부의 진실원본은 탭 설정
 *   (tab_configs.income_type)은 이전 공고만을 위한 호환 폴백이며, 신규 공고 폼은 직접 설정한다.
 *   실패는 null(fail-soft) — 안내 조회 장애가 작업내용 응답을 막지 않는다.
 */
/* ══ 결정 354 남은 화면 — 가이드·공고 사진의 빠른 길 서명 ══
   ★ 저장 값(가이드 HTML·사진 주소 배열·썸네일 주소 — 인트라넷에도 주소째 저장)은 **바꾸지 않는다**.
     응답에 서명 주소 목록만 **가산**하고, 화면(drive-thumb.js)이 그릴 때 그 번호의 <img> 만 갈아 끼운다.
   ★ 허용 목록(결정 352) 통과 번호만 서명 · 조회 실패(fail-open)는 서명 0 = 화면은 종전 주소(edge.signAllowed 한 곳).
   ★ 무인증 서명 입구를 새로 열지 않는다 — 이 공고 응답이 이미 내주는 주소 안의 번호뿐이다. 열쇠 없으면 필드 없음. */
const imageEdge = require('../services/imageEdge.service');
async function _guideThumbs(...parts) {
  if (!imageEdge.signingEnabled()) return undefined;
  try {
    const urls = await imageEdge.signAllowed(imageEdge.guideIdsIn(parts), 'm', { budgetMs: 800 });
    return Object.values(urls);
  } catch (_) { return undefined; }
}
/** 공개 목록 카드 썸네일(우리 가이드 사진 통로 주소만) → t 서명. 목록은 지연이 곧 체감이라 예산 150ms. */
async function _listThumbs(data) {
  if (!imageEdge.signingEnabled() || !Array.isArray(data)) return undefined;
  try {
    const ids = imageEdge.guideIdsIn(data.map(v => {
      const u = String((v && v.thumbnail_url) || '');
      return /\/api\/order\/guide-image\//.test(u) ? u : '';
    }), 300);
    if (!ids.length) return undefined;
    const urls = await imageEdge.signAllowed(ids, 't', { budgetMs: 150 });
    return Object.values(urls);
  } catch (_) { return undefined; }
}

/* ★ 결정 386 — 리뷰어 작업가이드에 보일 필수 배송메세지(결정 260 칸). 구매양식 검사와 같은 정규화 함수 하나만 쓴다.
   없음·조회 실패 = '' (카드 없음 = 종전 화면). 이미 구매양식이 그 글자로 검사하는 값이라 새로 드러나는 정보는 없다. */
function _requiredMemoView(camp) {
  try {
    return require('../services/requiredDeliveryMemo.service').normalizeRequired(camp && camp.required_delivery_memo);
  } catch (_) { return ''; }
}

async function _cashReceiptInfo(camp, db = pool) {
  try {
    if (!camp) return null;
    let incomeType = '';
    if (camp.linked_sheet_id && camp.linked_tab_name) {
      const { rows } = await db.query(
        'SELECT income_type FROM tab_configs WHERE sheet_id = $1 AND tab_name = $2 LIMIT 1',
        [camp.linked_sheet_id, camp.linked_tab_name]
      );
      incomeType = rows[0]?.income_type || '';
    }
    const required = camp.cash_receipt_required === true || incomeType.includes('현영');
    if (!required) return null;
    // 채널 목록·판정은 utils/cashReceiptChannels 단일 출처 — 저장 라우트·설정 화면과 같은 표를 본다.
    const { CASH_RECEIPT_SETTING_KEYS, cashReceiptSettingKey, cashReceiptChannelKey } =
      require('../utils/cashReceiptChannels');
    const { rows: s } = await db.query(
      `SELECT key, value FROM app_settings WHERE key = ANY($1::text[])`,
      [['company_business_no', ...CASH_RECEIPT_SETTING_KEYS]]
    );
    const map = {};
    for (const r of s) map[r.key] = r.value || '';
    const ch = String(camp.channel === '직접입력' ? (camp.channel_custom || '') : (camp.channel || ''));
    const chKey = cashReceiptChannelKey(ch);
    // 판정 안 되는 채널 = 이미지 없이 문구 안내만(틀린 발행방법을 보여주는 것보다 낫다)
    const guideImageUrl = chKey ? (map[cashReceiptSettingKey(chKey)] || '') : '';
    return { required: true, incomeType: incomeType || '현금영수증 발행', businessNo: map.company_business_no || '', guideImageUrl };
  } catch (_) {
    return null;
  }
}

/**
 * 현금영수증 대상 여부 배치 판정(D안 ① — 참여 전 예고).
 *   공개 목록/상세 카드에 "🧾 현금영수증" 배지를 띄우기 위한 **불리언 하나만** 파생한다
 *   (사업자번호·발행방법 이미지는 종전대로 참여 후 work-detail에서만 — 공개 표면 최소화).
 *   판정 규칙은 utils/captureSlots.isCashReceiptIncome 단일 출처(슬롯 파생과 같은 규칙).
 *   실패는 null(fail-soft) — 호출부는 null이면 필드를 아예 싣지 않는다(false로 꾸미지 않음).
 * @returns {Map<string,boolean>|null}  키 = campaign id
 */
async function _cashReceiptFlags(rows, db = pool) {
  try {
    const { isCashReceiptIncome } = require('../utils/captureSlots');
    const pairs = [];
    const seen = new Set();
    for (const r of rows || []) {
      if (!r.linked_sheet_id || !r.linked_tab_name) continue;
      const k = r.linked_sheet_id + '' + r.linked_tab_name;
      if (!seen.has(k)) { seen.add(k); pairs.push([r.linked_sheet_id, r.linked_tab_name]); }
    }
    const tabMap = new Map();
    if (pairs.length) {
      const { rows: tcs } = await db.query(
        `SELECT sheet_id, tab_name, income_type FROM tab_configs
          WHERE (sheet_id, tab_name) IN (SELECT unnest($1::text[]), unnest($2::text[]))`,
        [pairs.map(p => p[0]), pairs.map(p => p[1])]
      );
      for (const t of tcs) tabMap.set(t.sheet_id + '' + t.tab_name, isCashReceiptIncome(t.income_type));
    }
    const out = new Map();
    for (const r of rows || []) {
      if (r.cash_receipt_required === true) out.set(r.id, true);
    }
    for (const r of rows || []) {
      if (out.has(r.id)) continue;
      out.set(r.id, tabMap.get((r.linked_sheet_id || '') + '' + (r.linked_tab_name || '')) === true);
    }
    return out;
  } catch (_) {
    return null;
  }
}

// ═══════════════════════════════════════════════════════════
// 상품옵션(campaign_options) 헬퍼 (061, PRD v1.1)
//   opt_key는 시트 옵션열 기입값(selected_opt_key)과 동일 문자열 → 파이프 '|'(다중옵션 구분자) 제거.
// ═══════════════════════════════════════════════════════════
function _normOptKey(s) {
  return String(s == null ? '' : s).replace(/\|/g, '').trim().slice(0, 200);
}
function _optNum(v) { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; }
function _normalizeOptionUrl(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw || raw.length > 2048) return '';
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? parsed.href : '';
  } catch (_) {
    return '';
  }
}

/**
 * ★ 결정 214: 선택지별 사진 주소 — `<img src>` 로 그대로 나가므로 **https 만**, 공백·따옴표·꺾쇠 없는 2048자 이내.
 * 미전달(undefined) = null = 저장된 값 유지(구버전 화면이 저장해도 사진이 지워지지 않게). '' = 지움. 형식 불량 = ''(지움 아님 — 아래 save 가 판정).
 */
function _normalizeOptionThumb(value) {
  if (value === undefined) return null;
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  if (raw.length > 2048 || !/^https:\/\/[^\s"'<>]+$/i.test(raw)) return undefined;   // 형식 불량 = 저장 거절(호출부)
  return raw;
}

/** 입력 옵션 배열 → 정규화·중복제거 행 배열. 배열 아님=null(미전달=변경없음). 빈 optKey 제거. */
function _normalizeOptionsInput(arr) {
  if (!Array.isArray(arr)) return null;
  const seen = new Set();
  const out = [];
  for (const o of arr) {
    if (o == null) continue;
    const raw = (typeof o === 'string') ? o : (o.optKey ?? o.opt_key ?? o.name ?? o.label);
    const optKey = _normOptKey(raw);
    if (!optKey || seen.has(optKey)) continue;
    seen.add(optKey);
    const obj = (typeof o === 'object' && o) || {};
    const reviewMixState = normalizeReviewTypeMix(obj.reviewTypeMix ?? obj.review_type_mix);
    out.push({
      optKey,
      // ★★ 이름 바꾸기(rename): 이 줄이 원래 어떤 선택지였는지(저장된 opt_key). 없으면 '' = 종전 동작.
      prevOptKey: _normOptKey(obj.prevOptKey ?? obj.prev_opt_key) || '',
      optionUrl: _normalizeOptionUrl(obj.optionUrl ?? obj.option_url ?? obj.url),
      // ★ 결정 277(사용자 확정 2026-10-22 「2.가」): 그 선택지가 속한 **상품의 메인 주소**(인트라넷 상품 카드의 상품 메인 URL).
      //   같은 상품의 줄은 같은 값. 미전달(undefined) = null = 저장된 값 유지(옛 화면이 저장해도 지워지지 않게) · '' = 지움.
      // 결정 277: 안 보냄(undefined·null) = 저장값 유지(null). 값이 있는데 형식이 틀리면 지우지 않고 유지(null) — 빈 값('')은 사람이 비운 것
      productUrl: (() => {
        const raw = obj.productUrl ?? obj.product_url;
        if (raw === undefined || raw === null) return null;
        const v = _normalizeOptionUrl(raw);
        return (!v && String(raw).trim()) ? null : v;
      })(),
      // ★ 결정 214: 선택지별 사진(3상태 — null 유지 · '' 지움 · https 주소). 형식 불량은 thumbError 로 거절.
      thumbnailUrl: _normalizeOptionThumb(obj.thumbnailUrl !== undefined ? obj.thumbnailUrl : obj.thumbnail_url),
      thumbError: _normalizeOptionThumb(obj.thumbnailUrl !== undefined ? obj.thumbnailUrl : obj.thumbnail_url) === undefined
        && (obj.thumbnailUrl !== undefined || obj.thumbnail_url !== undefined),
      // ★ 134 복합 작업: 선택 단위(unit)의 소속 상품명과 종류.
      //   unit_kind='product' = 옵션 없는 상품 자체가 선택지 → 시트 옵션 칸에 쓰지 않는다(submit.routes).
      //   모르는 값은 'option'(종전 동작) — 추측해서 상품 단위로 승격하지 않는다.
      productName: _normOptKey(obj.productName ?? obj.product_name),
      unitKind: (String(obj.unitKind ?? obj.unit_kind ?? '') === 'product') ? 'product' : 'option',
      // ★ 선택지별 유입가이드 — 저장 시 1차 정화(응답 직전 재정화와 이중 적용, §03-E 규율).
      //   빈 값 = "이 선택지 전용 가이드 없음" = 공고 공통 가이드로 접힌다(자동 폴백).
      inflowGuideHtml: sanitizeGuideHtml(obj.inflowGuideHtml ?? obj.inflow_guide_html ?? ''),
      inflowGuideImages: sanitizeGuideImages(obj.inflowGuideImages ?? obj.inflow_guide_images),
      // ★ 결정 333 — 그 선택지의 유입방식('guide'|'link'|'' = 공고 전체 값을 따름).
      //   안 보냄(undefined·null) = null = 저장된 값 유지 — 상품별 유입을 모르는 옛 공고 창이 저장해도 지워지지 않게(198 product_url 과 같은 3상태).
      inflowType: (() => {
        const raw = obj.inflowType !== undefined ? obj.inflowType : obj.inflow_type;
        return (raw === undefined || raw === null) ? null : unitInflowType(raw);
      })(),
      payAmount: _optNum(obj.payAmount ?? obj.pay_amount),
      recruitTotal: _optNum(obj.recruitTotal ?? obj.recruit_total),
      dailyLimit: _optNum(obj.dailyLimit ?? obj.daily_limit),
      reviewTypeMix: reviewMixState.mix || [],
      reviewMixError: reviewMixState.error,
      sortOrder: out.length,
      // ★ 063 심층방어(레드 #6): 'closed'|'active'(명시)|null(미지정=기존 상태 유지) 3상태 —
      //   status를 안 싣는 호출자가 closed 옵션을 조용히 재오픈하지 못하게(자사 UI는 항상 명시 전송이라 동작 불변)
      status: (obj.status === 'closed') ? 'closed' : (obj.status === 'active' ? 'active' : null),
    });
  }
  return out;
}

/** ★ 결정 214: 선택지 사진 주소 형식 불량 → 저장 거절 문구(없으면 ''). */
function _optionThumbError(options) {
  const bad = (Array.isArray(options) ? options : []).filter(o => o && o.thumbError).map(o => o.optKey);
  return bad.length ? `상품 사진은 https 로 시작하는 이미지 주소여야 합니다: ${bad.join(', ')}` : '';
}

/** 가이드유입은 실제 참여 가능한 선택지마다 안내가 있어야 한다.
 * 공통 유입가이드는 레거시 공고를 읽는 호환값일 뿐, 신규 공고의 누락을 메우지 않는다. */
/* ★ 결정 333 — 줄마다 **실제로 쓰는 유입방식**으로 본다(링크유입 상품 줄은 가이드가 필요 없다).
 *   줄이 유입방식을 안 보냈으면(null = 저장값 유지) 저장된 값(`storedTypes` optKey → 값)으로, 그것도 없으면 공고 전체 값으로 판정한다. */
/* ★ 결정 481 — 네이버예약리뷰·영수증리뷰도 가이드유입을 고를 수 있다. 가이드유입이면 매장 카드의 예약·플레이스 주소를 응답에서 뺀다
   (화면만 숨기면 주소가 응답에 남아 가이드를 건너뛰는 길이 된다 — 결정 124 의 취지). 판정 = 그 공고의 유입방식 값('guide') 하나.
   값이 없거나 'link' 면 종전 그대로(옛 공고 불변 · 모르면 링크). 원본 객체는 바꾸지 않는다(검수·입금이 같은 함수를 쓴다). */
function _storeLinkForInflow(place, key, inflowType) {
  if (!place || String(inflowType || '') !== 'guide') return place;
  return { ...place, [key]: '' };
}

function _validateActiveUnitInflowGuides(inflowType, options, storedTypes = null) {
  if (!Array.isArray(options)) return '';
  const rows = options
    .filter(option => option && option.status !== 'closed')
    .map(option => ({ ...option, inflowType: option.inflowType !== null && option.inflowType !== undefined
      ? option.inflowType : ((storedTypes && (storedTypes.get(option.prevOptKey || option.optKey) ?? storedTypes.get(option.optKey))) || '') }));   // 이름을 바꾼 줄은 원래 이름으로
  const missing = guideMissingUnits(rows, inflowType);
  return missing.length
    ? `가이드유입은 모든 활성 상품·옵션에 유입가이드를 설정해야 합니다: ${missing.join(', ')}`
    : '';
}

/** 옵션 저장(replace-set): 제공 옵션 upsert + 목록에서 빠진 기존 옵션은 참여자 있으면 closed, 없으면 삭제.
 *  ★ 참여자 있는 옵션은 절대 삭제하지 않음(기록·정원 보호).
 *  ★★ 원자성·상호배제(레드/블루 #2·#7): 자체 트랜잭션 + recruit_campaigns 행 FOR UPDATE로
 *     apply/change-option과 동일 락 계층 확보 → "사용여부 SELECT→DELETE" 사이 동시 apply가
 *     끼어들어 방금 참여한 옵션을 삭제하는 TOCTOU를 봉합. 실패 시 전체 롤백(부분 저장 없음). */
/**
 * ★★ 선택지 이름 바꾸기(rename) — 같은 선택지를 새 이름으로 잇는다 (사용자 확정 2026-10-02).
 * 종전엔 선택지를 이름(opt_key)으로만 구분해 이름을 바꾸면 "옛 선택지 빠짐 + 새 선택지 생김"이 되어
 *  ① 참여자 있는 옛 이름이 리뷰어 화면에 '마감'으로 남고 ② 새 이름은 0명부터 다시 세어 정원 초과 모집이 됐다.
 * → 화면이 보낸 prevOptKey(그 줄이 원래 어떤 선택지였는지)로 **선택지 행과 참여 기록의 이름을 함께 바꾼다**.
 * ★ 바꾸는 곳 = campaign_options.opt_key + campaign_applications.option_key + 품절 신고·알림 + **아직 아무도 채우지 않은 작업표 빈 줄**
 *   (사용자 확정 2026-10-21 「2.가」 — 안 바꾸면 빈 줄이 옛 이름에 묶여 새 이름 주문이 들어갈 자리가 없다).
 *   이미 접수된 주문(order_submissions.selected_opt_key)·**채운 줄**은 **옛 이름 그대로 둔다**(사용자 확정 (나) — 산 시점의 사실 · 완화 금지).
 * ★ fail-safe: 옛 이름이 이번 목록에도 그대로 있거나 / 원장에 없거나 / 같은 옛 이름을 두 줄이 주장하거나 /
 *   새 이름이 이미 다른 선택지로 살아 있으면 **바꾸지 않는다**(종전 동작 = 새로 만들고 옛 것은 마감·삭제).
 * ★ 서로 이름을 맞바꾸는 경우를 위해 임시 이름을 거쳐 두 단계로 바꾼다(유니크 충돌 방지).
 * 호출자가 같은 트랜잭션·캠페인 행 잠금 안에서 부른다.
 */
function _planOptionRenames(currentKeys, options, keep) {   // 단일 출처 = services/campaignOptionRename(공유 저장과 같은 규칙)
  return require('../services/campaignOptionRename.service').planOptionRenames(currentKeys, options);
}

async function _applyOptionRenames(client, campaignId, options, keep) {
  return require('../services/campaignOptionRename.service').applyOptionRenames(client, campaignId, options);
}

/**
 * @param {{linked?: boolean}} [opts] linked = 리뷰오더와 맞춰지는 공고(공유 저장이 켜진 저장) — 줄 구성(더하기·지우기·마감·다시 열기·이름)은
 *   공유 저장이 오더와 함께 이미 맞췄다(7단계-④). 여기서는 **있는 줄의 칸만** 쓴다: 없는 줄은 만들지 않고, 화면에 없는 줄은 지우거나 닫지 않고,
 *   마감 상태는 그대로 둔다(창을 연 뒤 인트라넷이 더하거나 지우거나 마감한 줄을 낡은 창이 되돌리지 않게 · 검토 2026-10-21).
 */
async function _saveCampaignOptions(campaignId, options, { linked = false } = {}) {
  if (!Array.isArray(options)) return; // 미전달=변경 없음
  const keep = new Set(options.map(o => o.optKey));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: lock } = await client.query('SELECT id FROM recruit_campaigns WHERE id=$1 FOR UPDATE', [campaignId]);
    if (!lock.length) { await client.query('ROLLBACK'); return; }
    // ★ 결정 229(코드리뷰 P2): 지운·마감 상품에 남은 품절 신고·알림을 먼저 정리 — 이름 바꾸기가 "알림은 상품마다 하나"에 걸리지 않게
    await require('../services/campaignOptionPause.service').closeStaleForCampaign(client, campaignId);
    // ★ 결정 405 — 저장 전 선택지(상품 이름)를 기억해 둔다: 상품 이름만 바꾼 저장도 빈 줄 표시·상품 칸이 따라가게(아래 COMMIT 직전)
    const { rows: _pnBefore } = await client.query('SELECT opt_key, product_name, status FROM campaign_options WHERE campaign_id=$1', [campaignId]);
    let _renamed = [];
    if (linked) {
      const { rows: have } = await client.query(`SELECT opt_key FROM campaign_options WHERE campaign_id=$1 AND COALESCE(status,'active') <> 'deleted'`, [campaignId]);
      const haveKeys = new Set(have.map(r => r.opt_key));
      // ★ 결정 333 — 연결 공고의 줄 유입방식은 공유 저장(오더와 한 트랜잭션)만 쓴다 — 오래 열어 둔 창이 방금 인트라넷이 바꾼 값을 덮지 않게(null = 유지)
      options = options.filter(o => haveKeys.has(o.optKey)).map(o => ({ ...o, status: null, inflowType: null }));
    } else {
      _renamed = (await _applyOptionRenames(client, campaignId, options, keep)) || [];
    }
    // ★ 결정 289(사용자 확정 2026-10-26 「가」): 구매수량 단계가 있는 공고는 상품 이름을 바꾸지 않는다 —
    //   상품 공통 단계는 상품 이름으로 짝지어져 있어, 바꾸면 단계가 조용히 빠져 모두 1개씩 산다. 통째로 되돌린다(호출부가 경고로 알린다).
    {
      const { rows: tq } = await client.query('SELECT 1 FROM campaign_qty_tiers WHERE campaign_id=$1 LIMIT 1', [campaignId]);
      if (tq.length) {
        const { rows: cur } = await client.query('SELECT opt_key, product_name FROM campaign_options WHERE campaign_id=$1', [campaignId]);
        const curName = new Map(cur.map(r => [r.opt_key, String(r.product_name || '')]));
        const bad = options.find(o => curName.has(o.optKey) && String(o.productName || '') !== curName.get(o.optKey));
        if (bad) throw Object.assign(new Error(`구매수량 단계가 있는 공고라 상품 이름(「${curName.get(bad.optKey)}」)을 바꿀 수 없습니다 — 새 리뷰오더로 만들어 주세요.`), { code: 'qty_tiers_present' });
      }
    }
    // ★ 결정 275 5단계(사용자 확정 2026-10-20 「모든 공고」) — 금액이 바뀐 옵션은 이력을 남긴다(잘못구매 판정이 신청 시각 금액을 쓴다).
    const { rows: prevPays } = await client.query('SELECT id, opt_key, pay_amount FROM campaign_options WHERE campaign_id=$1', [campaignId]);
    const prevPayByKey = new Map(prevPays.map(r => [r.opt_key, r]));
    for (const o of options) {
      const was = prevPayByKey.get(o.optKey);
      if (was && Number(was.pay_amount) !== Number(o.payAmount)) {
        await require('../services/campaignPriceHistory.service').recordOptionPriceChangeInTx(client,
          { campaignId, optionId: was.id, oldPay: was.pay_amount, newPay: o.payAmount, actor: '모집공고 편집' });
      }
      await client.query(
        `INSERT INTO campaign_options (campaign_id, opt_key, option_url, pay_amount, recruit_total, daily_limit, review_type_mix, sort_order, status,
                                      product_name, unit_kind, inflow_guide_html, inflow_guide_images, thumbnail_url, product_url, inflow_type, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,COALESCE($9,'active'),$10,$11,$12,$13::jsonb,COALESCE($14,''),$15,COALESCE($16,''),NOW())
         ON CONFLICT (campaign_id, opt_key) DO UPDATE SET
           option_url=EXCLUDED.option_url, pay_amount=EXCLUDED.pay_amount, recruit_total=EXCLUDED.recruit_total,
           daily_limit=EXCLUDED.daily_limit, review_type_mix=EXCLUDED.review_type_mix, sort_order=EXCLUDED.sort_order,
           status=COALESCE($9, campaign_options.status),
           product_name=EXCLUDED.product_name, unit_kind=EXCLUDED.unit_kind,
           inflow_guide_html=EXCLUDED.inflow_guide_html, inflow_guide_images=EXCLUDED.inflow_guide_images,
           thumbnail_url=COALESCE($14, campaign_options.thumbnail_url),
           product_url=COALESCE($15, campaign_options.product_url),
           inflow_type=COALESCE($16, campaign_options.inflow_type),
           updated_at=NOW()`,
        [campaignId, o.optKey, o.optionUrl, o.payAmount, o.recruitTotal, o.dailyLimit, JSON.stringify(o.reviewTypeMix || []), o.sortOrder, o.status,
         o.productName || '', o.unitKind || 'option', o.inflowGuideHtml || '', JSON.stringify(o.inflowGuideImages || []),
         (typeof o.thumbnailUrl === 'string') ? o.thumbnailUrl : null,
         (typeof o.productUrl === 'string') ? o.productUrl : null,
         (typeof o.inflowType === 'string') ? o.inflowType : null]);
    }
    const { rows: existing } = await client.query('SELECT opt_key FROM campaign_options WHERE campaign_id=$1', [campaignId]);
    // ★ 결정 239 — 바로 구매(정원 엔진이 그 상품에 귀속한 공고 밖 주문)만 있는 상품도 지우지 않고 닫는다.
    //   지우면 그 구매의 상품 귀속이 사라져 남은 자리·상품별 정원이 틀어진다. 조회 실패는 빈 Map(종전 판정).
    let directByOpt = new Map();
    if (existing.some(e => !keep.has(e.opt_key))) {
      try { directByOpt = await require('../services/quotaFloor.service').optionDirectOrders(client, campaignId); }
      catch (e) { logger.warn(`[campaign/options] 바로 구매 귀속 조회 실패(종전 판정) camp=${campaignId}: ${e.message}`); }
    }
    for (const e of existing) {
      if (linked || keep.has(e.opt_key)) continue;   // 연결 공고 = 줄을 지우거나 닫는 것은 공유 저장만
      const { rows: used } = await client.query(
        `SELECT 1 FROM campaign_applications
          WHERE campaign_id=$1 AND option_key=$2 AND status IN ('applied','submitted') LIMIT 1`,
        [campaignId, e.opt_key]);
      if (used.length || directByOpt.get(e.opt_key) > 0) {
        await client.query("UPDATE campaign_options SET status='closed', updated_at=NOW() WHERE campaign_id=$1 AND opt_key=$2", [campaignId, e.opt_key]);
      } else {
        await client.query('DELETE FROM campaign_options WHERE campaign_id=$1 AND opt_key=$2', [campaignId, e.opt_key]);
      }
    }
    // ★ 결정 229: 이번 저장으로 지우거나 마감한 상품의 품절 신고·알림 정리(같은 이름으로 다시 열면 처음부터 센다)
    await require('../services/campaignOptionPause.service').closeStaleForCampaign(client, campaignId);
    {
      // ★ 결정 405 — 상품 이름이 바뀐 선택지가 있으면 작업보드 빈 줄도 같은 함수(양방향 공유 저장과 같은 relabelEmptySlotsInTx)로 따라간다.
      //   짝 = productRenamePairs(갈리거나 옛 이름이 남으면 버림) · 빈 줄 함수는 자체 SAVEPOINT — 실패해도 저장은 이어 간다.
      const _ren = require('../services/campaignOptionRename.service');
      const { rows: _pnAfter } = await client.query('SELECT opt_key, product_name, status FROM campaign_options WHERE campaign_id=$1', [campaignId]);
      const _pPairs = _ren.productRenamePairs(_pnBefore, _pnAfter, _renamed);
      // ★ Q&A체험단(결정 321) — 자리표는 접수 때 이름으로 깔린 날짜별 자리다 · 이름 바꾸기 단일 출처(applyRenamePlanInTx)와 같이 자리표는 건드리지 않는다
      let _qna = false;
      if (_pPairs.length) {
        const { rows: _lc } = await client.query('SELECT linked_sheet_id, linked_tab_name FROM recruit_campaigns WHERE id=$1', [campaignId]);
        _qna = !!(_lc[0] && _lc[0].linked_sheet_id && _lc[0].linked_tab_name
          && await require('../services/qnaSlots.service').isQnaTab(client, _lc[0].linked_sheet_id, _lc[0].linked_tab_name));
      }
      if (_pPairs.length && !_qna) await _ren.relabelEmptySlotsInTx(client, campaignId, [], _pPairs);
    }
    await client.query('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    throw e;
  } finally {
    client.release();
  }
}

// 실제 상품명·주문·참여 이력과 분리된, 작업보드 탭 전용 표시값이다.
// 빈 값은 별칭 해제이며 화면은 기존 상품명으로 폴백한다.
function _normalizeWorkboardDisplayName(value) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, ' ')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function _normalizeRepurchaseDays(value, fallback) {
  if (value === undefined || value === null) return { value: fallback };
  const raw = typeof value === 'number' ? String(value) : (typeof value === 'string' ? value.trim() : '');
  const days = Number(raw);
  if (!/^\d{1,3}$/.test(raw) || !Number.isInteger(days) || days < 0 || days > 365) {
    return { error: '재참여 제한 기간은 제한 없음(0일) 또는 1~365일로 설정해주세요.' };
  }
  return { value: days };
}

async function _saveWorkboardDisplayName({ sheetId, tabName, displayName }) {
  const sid = String(sheetId || '').trim();
  const tab = String(tabName || '').trim();
  const name = _normalizeWorkboardDisplayName(displayName);
  if (!sid || !tab) throw new Error('작업보드 표시명은 연결된 작업보드에서만 설정할 수 있습니다.');
  if (name.length > 100) throw new Error('작업보드 표시명은 100자 이하로 입력해주세요.');
  const { rows } = await pool.query(
    `INSERT INTO tab_configs (sheet_id, tab_name, workboard_display_name, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (sheet_id, tab_name) DO UPDATE SET
       workboard_display_name = EXCLUDED.workboard_display_name,
       updated_at = NOW()
     RETURNING workboard_display_name`,
    [sid, tab, name]
  );
  return (rows[0] && rows[0].workboard_display_name) || '';
}

/**
 * ★★ 공고 옵션 ↔ 작업표 옵션 칸 정합 (2026-08-20 실측 사고) ─────────────────────
 * 작업표 열 구성(`worktablePlan.buildColumns`)은 **작업오더의 옵션만** 본다 —
 * `campaign_options` 는 참조하지 않는다. 그래서 "작업오더엔 옵션이 없고 공고에서 옵션을
 * 나눈" 작업은 **옵션 칸 없이** 만들어졌고, 리뷰어가 고른 옵션이 원장에는 남는데
 * 작업표·화면에는 **경고 한 줄 없이 사라졌다**.
 *
 * → 옵션이 2종 이상인 공고를 저장하면 연결된 무시트 작업표에 옵션 칸을 **보장**한다
 *   (이미 있으면 아무 것도 하지 않는 조회 3번 = 사실상 무비용).
 *
 * ★ 완화 금지: 실행부는 `worktableOptionColumn.service` **한 벌**(복구 창구와 같은 함수) —
 *   여기서 헤더를 직접 만지면 두 경로가 다른 칸을 만든다.
 * ★ **절대 throw 하지 않는다** — 정합 보조가 공고 저장을 죽이면 안 된다(082 apply 규율).
 * ★ 시트 기반 탭·미등록 탭은 서비스가 fail-closed 로 거부한다(열은 시트가 정한다).
 */
async function _ensureLinkedWorktableOptionColumn(campaignId, by = 'campaign') {
  try {
    const { rows } = await pool.query(
      /* ★★ 컬럼명 주의: `recruit_campaigns` 는 `linked_sheet_id` 다 — `linked_tab_sheet_id` 는
         **`work_orders`** 의 컬럼이다(033). 그걸 여기 쓰면 42703 이 나는데 아래 catch 가
         "해당 없음" 으로 삼켜, 이 재발 방지 훅이 **배포 이래 한 번도 안 돌았다**(2026-08-23 실측). */
      `SELECT c.linked_sheet_id AS "sheetId", c.linked_tab_name AS "tabName",
              (SELECT COUNT(*) FROM campaign_options o
                WHERE o.campaign_id = c.id AND COALESCE(o.status,'active') <> 'closed') AS "liveOpts"
         FROM recruit_campaigns c WHERE c.id = $1`, [campaignId]);
    const r = rows[0];
    if (!r || !r.sheetId || !r.tabName) return null;
    if (Number(r.liveOpts || 0) < 2) return null;   // 선택지가 하나면 기입 의미가 없다(배분 규칙과 같은 기준)
    const { ensureOptionColumn } = require('../services/worktableOptionColumn.service');
    const out = await ensureOptionColumn({
      sheetId: r.sheetId, tabName: r.tabName, dryRun: false, backfill: true, by: `campaign:${by}`,
    });
    if (out && (out.headerAdded || out.backfillCount)) {
      logger.info(`[campaign/options] 작업표 옵션 칸 정합 ${r.sheetId}/${r.tabName} 열추가=${out.headerAdded} 소급=${out.backfillCount}`);
    }
    return out;
  } catch (e) {
    // not_sheetless·tab_not_registered·no_headers 는 정상적인 "해당 없음" 이다.
    logger.warn(`[campaign/options] 작업표 옵션 칸 정합 생략(${campaignId}): ${(e && e.message) || e}`);
    return null;
  }
}

/**
 * 공고 저장 시 연결된 **무시트 작업표**에 「상품」 칸을 보장하고 선택을 소급 기입한다(138).
 * ★ 옵션 칸 훅과 같은 자리·같은 규율 — **절대 throw 하지 않는다**(열 보장 실패가 공고 저장을 죽이면 안 된다).
 * ★★ 문턱은 **상품 2종 이상**(살아있는 옵션 기준) — 상품이 하나면 리뷰어가 고를 여지가 없어
 *   적을 값이 없다(옵션 칸 훅의 "옵션 2종 이상"과 같은 기준).
 * ★ 컬럼명 주의: recruit_campaigns 는 linked_sheet_id 다(work_orders 의 linked_tab_sheet_id 아님) —
 *   옵션 칸 훅이 이 오타로 배포 이래 한 번도 안 돌았던 자리다(2026-08-23 실측).
 */
async function _ensureLinkedWorktableProductColumn(campaignId, by = 'campaign') {
  try {
    const { rows } = await pool.query(
      `SELECT c.linked_sheet_id AS "sheetId", c.linked_tab_name AS "tabName",
              (SELECT COUNT(DISTINCT o.product_name) FROM campaign_options o
                WHERE o.campaign_id = c.id AND COALESCE(o.status,'active') <> 'closed'
                  AND COALESCE(o.product_name,'') <> '') AS "liveProducts"
         FROM recruit_campaigns c WHERE c.id = $1`, [campaignId]);
    const r = rows[0];
    if (!r || !r.sheetId || !r.tabName) return null;
    if (Number(r.liveProducts || 0) < 2) return null;
    const { ensureProductColumn } = require('../services/worktableProductColumn.service');
    const out = await ensureProductColumn({
      sheetId: r.sheetId, tabName: r.tabName, dryRun: false, backfill: true, by: `campaign:${by}`,
    });
    if (out && (out.headerAdded || out.backfillCount)) {
      logger.info(`[campaign/products] 작업표 상품 칸 정합 ${r.sheetId}/${r.tabName} 열추가=${out.headerAdded} 소급=${out.backfillCount}`);
    }
    return out;
  } catch (e) {
    // not_sheetless·tab_not_registered·no_live_products 는 정상적인 "해당 없음" 이다.
    logger.warn(`[campaign/products] 작업표 상품 칸 정합 생략(${campaignId}): ${(e && e.message) || e}`);
    return null;
  }
}

/**
 * 회수·혼합 공고 저장 시 연결된 **무시트 작업표**에 부속 열을 보장한다(135).
 * ★ 옵션 칸 훅(_ensureLinkedWorktableOptionColumn)과 같은 자리·같은 규율 —
 *   **절대 throw 하지 않는다**(열 보장 실패가 공고 저장을 죽이면 안 된다).
 * ★ 열 이름·자리·배분은 worktablePlan 단일 출처(서비스가 그것을 그대로 쓴다).
 */
async function _ensureLinkedWorktableDeliveryColumns(campaignId, by = 'campaign') {
  try {
    const { rows } = await pool.query(
      /* ★ 컬럼명 주의: recruit_campaigns 는 linked_sheet_id 다(work_orders 의 linked_tab_sheet_id 아님) —
         옵션 칸 훅이 이 오타로 배포 이래 한 번도 안 돌았던 자리다(2026-08-23 실측). */
      `SELECT linked_sheet_id AS "sheetId", linked_tab_name AS "tabName",
              delivery_type, delivery_type_mix, recall_courier, recall_product
         FROM recruit_campaigns WHERE id = $1`, [campaignId]);
    const r = rows[0];
    if (!r || !r.sheetId || !r.tabName) return null;
    const base = deliveryBaseType(r.delivery_type);
    if (base !== '혼합' && base !== '회수') return null;
    const { ensureDeliveryColumns } = require('../services/worktableDeliveryColumn.service');
    const out = await ensureDeliveryColumns({
      sheetId: r.sheetId, tabName: r.tabName, deliveryBase: base,
      mix: r.delivery_type_mix, recall: { courier: r.recall_courier, product: r.recall_product },
      dryRun: false, backfill: true, by: `campaign:${by}`,
    });
    if (out && ((out.headerAdded && out.headerAdded.length) || out.backfillCount)) {
      logger.info(`[campaign/delivery] 작업표 배송 칸 정합 ${r.sheetId}/${r.tabName} 열추가=${(out.headerAdded || []).join(',')} 소급=${out.backfillCount}`);
    }
    return out;
  } catch (e) {
    // not_applicable·not_sheetless·tab_not_registered·no_headers·no_delivery_mix 는 정상적인 "해당 없음".
    logger.warn(`[campaign/delivery] 작업표 배송 칸 정합 생략(${campaignId}): ${(e && e.message) || e}`);
    return null;
  }
}

// ═══════════════════════════════════════════════════════════
// 기간별 리뷰비(082) — 구간표 저장·조회
//   판정 자체는 utils/campaignFee.js 가 **단일 출처**(화면마다 규칙을 따로 만들면
//   "카드는 1,000원인데 합계는 1,500원"으로 갈라진다). 여기는 원장 입출력만 담당.
// ═══════════════════════════════════════════════════════════

/** 구간 저장(replace-set). 배열 아님=미전달=변경 없음(옵션표와 같은 계약).
 *  ★ 옵션 저장과 동일한 잠금 계층(recruit_campaigns 행 FOR UPDATE)을 써서 apply 와 상호배제 —
 *    참여 판정이 "저장 중간 상태"의 구간표를 보는 창을 없앤다. 실패 시 전체 롤백(부분 저장 없음). */
async function _saveFeeSchedules(campaignId, schedules, inTxClient = null) {
  if (!Array.isArray(schedules)) return;
  const client = inTxClient || await pool.connect();
  try {
    if (!inTxClient) await client.query('BEGIN');
    const { rows: lock } = await client.query('SELECT id FROM recruit_campaigns WHERE id=$1 FOR UPDATE', [campaignId]);
    if (!lock.length) { if (!inTxClient) await client.query('ROLLBACK'); return; }
    const keep = schedules.map(s => s.effectiveFrom);
    for (const s of schedules) {
      await client.query(
        `INSERT INTO campaign_fee_schedules (campaign_id, effective_from, review_fee, memo, updated_at)
         VALUES ($1,$2,$3,$4,NOW())
         ON CONFLICT (campaign_id, effective_from) DO UPDATE SET
           review_fee = EXCLUDED.review_fee, memo = EXCLUDED.memo, updated_at = NOW()`,
        [campaignId, s.effectiveFrom, s.reviewFee, s.memo || '']);
    }
    // 목록에서 빠진 구간은 삭제 — 구간은 "설정값"이라 참여 이력을 들고 있지 않다.
    // ★ 이미 참여한 건은 review_fee_snapshot 이 지켜주므로 구간을 지워도 과거 표기는 안 바뀐다.
    if (keep.length) {
      await client.query('DELETE FROM campaign_fee_schedules WHERE campaign_id=$1 AND effective_from <> ALL($2::date[])',
        [campaignId, keep]);
    } else {
      await client.query('DELETE FROM campaign_fee_schedules WHERE campaign_id=$1', [campaignId]);
    }
    if (!inTxClient) await client.query('COMMIT');
  } catch (e) {
    try { if (!inTxClient) await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    throw e;
  } finally {
    if (!inTxClient) client.release();
  }
}

/** 공고 1건의 구간 목록(프리필·판정 공용). 조회 실패는 [](=기존 review_fee 폴백) — fail-soft. */
async function _loadFeeSchedules(db, campaignId) {
  try {
    const { rows } = await db.query(
      `SELECT to_char(effective_from,'YYYY-MM-DD') AS "effectiveFrom",
              review_fee AS "reviewFee", COALESCE(memo,'') AS memo
         FROM campaign_fee_schedules WHERE campaign_id=$1 ORDER BY effective_from`,
      [campaignId]);
    return rows;
  } catch (_) {
    return [];
  }
}

/** 목록용 배치 조회(캠페인 N개 → 1쿼리). @returns Map campaignId → 구간배열 */
async function _fetchFeeSchedulesFor(db, ids) {
  const out = new Map();
  const list = (ids || []).filter(Boolean);
  if (!list.length) return out;
  try {
    const { rows } = await db.query(
      `SELECT campaign_id AS "campaignId", to_char(effective_from,'YYYY-MM-DD') AS "effectiveFrom",
              review_fee AS "reviewFee"
         FROM campaign_fee_schedules WHERE campaign_id = ANY($1) ORDER BY campaign_id, effective_from`,
      [list]);
    for (const r of rows) {
      if (!out.has(r.campaignId)) out.set(r.campaignId, []);
      out.get(r.campaignId).push({ effectiveFrom: r.effectiveFrom, reviewFee: r.reviewFee });
    }
  } catch (_) { /* fail-soft: 구간 없음 = 기존 review_fee */ }
  return out;
}

/** 카드·목록에 보일 리뷰비를 "오늘 기준 구간값"으로 덮어쓴다(구간 없으면 무동작 = 기존 값 그대로).
 *  ★ 프론트는 종전대로 review_fee 한 필드만 읽는다 — 화면 코드를 건드리지 않고 표시를 맞춘다. */
function _applyCurrentFee(view, schedules, now) {
  if (!view || !Array.isArray(schedules) || !schedules.length) return view;
  if (view.review_fee !== undefined) view.review_fee = currentReviewFee(schedules, view.review_fee, now);
  return view;
}

/** 캠페인 옵션 뷰 목록(정렬: 활성 먼저, 마감 하단). campState 반영해 selectable 계산. 옵션 없으면 []. */
async function _loadOptionViews(db, campaignId, campState, now = new Date()) {
  const { rows } = await db.query(
    `SELECT opt_key, option_url, pay_amount, recruit_total, daily_limit, status, inflow_type,
            product_name, unit_kind, inflow_guide_html, inflow_guide_images, thumbnail_url, paused_at
       FROM campaign_options WHERE campaign_id=$1 ORDER BY (status='closed'), sort_order, id`,
    [campaignId]);
  if (!rows.length) return [];
  const counts = await fetchOptionCounts(db, campaignId, now);
  // ★ 결정 212: 순차진행 공고는 앞 선택지가 찰 때까지 뒤 선택지를 잠근다(판정 단일 출처 = computeOptionViews).
  const sequential = sequentialFor(await fetchSequentialCampaignIds(db, [campaignId]), campaignId);   // ★ 결정 228: 일정표 | true | false
  // ★ 134: 선택지별 유입가이드는 리뷰어 화면(work-detail)으로 나가는 HTML이므로 **응답 직전 재정화**
  //   (저장 시 1차 정화와 이중 적용 — §03-E 규율. 옛 행·직접 DB 수정분을 신뢰하지 않는다).
  return computeOptionViews(rows, counts, campState, { sequential }).map(v => {
    v.inflowGuideHtml = sanitizeGuideHtml(v.inflowGuideHtml);
    v.inflowGuideImages = sanitizeGuideImages(v.inflowGuideImages);
    return v;
  });
}

/**
 * ★★ 결정 212 — 옵션 변경 판정 단일 출처(change-option 거절·work-detail 의 [옵션 변경] 버튼 노출이 같은 값을 본다).
 * 신청자 자신의 홀드를 원래 선택지에서 뺀 카운트로 목록 뷰를 계산한다(순차진행 순서 우회 차단 — Codex P1).
 * 캠페인 상태는 보지 않는다(이미 참여 중 — 종전 { state:'open' } 규율).
 */
async function _optionChangeViews(db, campaignId, app, now = new Date()) {
  const { rows } = await db.query(
    `SELECT opt_key, pay_amount, recruit_total, daily_limit, status, sort_order, paused_at
       FROM campaign_options WHERE campaign_id=$1 ORDER BY (status='closed'), sort_order, id`, [campaignId]);
  const appliedToday = !!(app && app.applied_at && new Date(app.applied_at) >= kstDayStartUtc(now));
  const counts = withoutOwnHold(await fetchOptionCounts(db, campaignId, now), app && app.option_key, appliedToday);
  const sequential = sequentialFor(await fetchSequentialCampaignIds(db, [campaignId]), campaignId);   // ★ 결정 228
  return { rows, views: computeOptionViews(rows, counts, { state: 'open' }, { sequential }) };
}

/** 참여 전 공개용 옵션 뷰: 옵션명+잔여만(금액은 참여 후 공개 원칙 — payAmount·상세카운트 제외).
 *  ★ 134: 선택지 묶음 머리에 쓸 상품명·단위 종류는 공개(민감정보 아님 — 참여 전 카드에서
 *    "상품A의 옵션1 / 상품A의 옵션2 / 상품B" 를 구분해 보여줘야 한다).
 *  ★★ 선택지별 유입가이드(inflowGuideHtml/Images)는 **여기에 절대 싣지 않는다** —
 *    가이드는 종전 공통 가이드와 같이 홀드 게이트(work-detail) 뒤에서만 공개한다. */
function _publicOptionView(v) {
  return {
    optKey: v.optKey,
    productName: v.productName || '',
    unitKind: v.unitKind || 'option',
    remaining: v.remaining,           // null=무제한
    todayRemaining: v.todayRemaining, // null=옵션 일일제한 없음
    status: v.status,                 // open|soldout|today_done|closed|waiting(순차진행 — 앞 선택지 마감 후 열림)|paused(결정 229 품절 일시 멈춤)
    selectable: v.selectable,
    // ★ 결정 214: 선택지별 사진·지금 모집 중 표시(민감정보 아님 — 참여 전 카드가 쓴다)
    thumbnailUrl: v.thumbnailUrl || '',
    sequenceCurrent: v.sequenceCurrent === true,
    // ★ 결정 228: 날짜별 상품 일정표 공고 — 대기 상품이 처음 열리는 날 · 오늘 상품이 다음에 열리는 날(없으면 null)
    ...(v.seqDays ? { seqDays: true, opensOn: v.opensOn || null } : {}),
  };
}

/** ★ 결정 228: 차례가 아닌 상품을 고를 때 거절 문구 — 일정표 공고는 여는 날로 말한다(212 대체 규칙이면 종전 문구). */
function _waitingMsg(ov) {
  if (ov && ov.seqDays) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ov.opensOn || ''));
    return m ? `아직 차례가 아닌 상품이에요. ${Number(m[2])}/${Number(m[3])}에 열려요.`
      : '아직 차례가 아닌 상품이에요. 정규 일정이 끝난 뒤 담당자가 추가 모집 여부를 정해요.';
  }
  return '아직 차례가 아닌 상품이에요. 앞 상품이 마감되면 열려요.';
}

/** ★ 결정 214: 순차진행 공고의 참여 전 제목·사진을 지금 모집 중인 상품으로 바꾼다(단일 출처 utils/sequentialDisplay).
 *  저장된 제목·사진은 baseTitle·baseThumbnailUrl 로 남긴다(관리자 화면·되돌리기 참고용). 순차진행이 아니면 무변경. */
function _applySequentialDisplay(view, optViews) {
  const d = sequentialDisplay({ title: view.title, thumbnailUrl: view.thumbnail_url }, optViews);
  if (!d) return view;
  view.baseTitle = view.title;
  view.baseThumbnailUrl = view.thumbnail_url || '';
  view.title = d.title;
  view.thumbnail_url = d.thumbnailUrl;
  // ★ Codex P2: "지금 모집" 줄은 공고가 실제로 열려 있을 때만(오픈 전·오늘 마감·종료 공고 옆에 쓰면 참여 게이트와 모순)
  if (d.nowRecruiting && view.state === 'open') view.nowRecruiting = d.nowRecruiting;
  return view;
}

/** 홀드 게이트 뒤(work-detail·관리자 미리보기)로 나가는 **옵션 목록**에서 선택지별 유입가이드를 덜어낸다(134).
 *  목록은 옵션 변경 시트·잠금표시용이라 가이드를 쓰지 않는다 — 리뷰어가 고르지도 않은 선택지의
 *  안내 HTML·이미지를 통째로 실어 보낼 이유가 없다(데이터 최소화 + 페이로드).
 *  ★★ `selectedOption` 은 목록과 **같은 객체를 가리키므로 반드시 먼저 골라 두고** 목록만 사본으로 바꾼다
 *    (여기서 원본을 지우면 내가 참여한 선택지의 가이드까지 함께 사라진다).
 *  ★ 제거는 rest 문법(가산적) — computeOptionView 에 필드가 늘어도 그대로 흐른다. */
function _optionListForReviewer(options) {
  return (options || []).map(v => {
    const { inflowGuideHtml, inflowGuideImages, ...rest } = v || {};
    return rest;
  });
}

/** 목록용 배치 옵션 조회(캠페인 N개 → 옵션행+카운트 2쿼리). 5초 리스트 캐시로 비용 상각.
 *  @returns Map campaignId → [{ row, cnt }]  (정렬 유지) */
async function _fetchOptionsForCampaigns(db, ids, now = new Date()) {
  const out = new Map();
  const list = (ids || []).filter(Boolean);
  if (!list.length) return out;
  const { rows: optRows } = await db.query(
    `SELECT campaign_id, opt_key, inflow_type, pay_amount, recruit_total, daily_limit, status, product_name, unit_kind, thumbnail_url, paused_at
       FROM campaign_options WHERE campaign_id = ANY($1) ORDER BY campaign_id, (status='closed'), sort_order, id`, [list]);
  if (!optRows.length) return out;
  // ★ 결정 210: 선택지 카운트는 단일 출처(fetchOptionCountsBatch — 공고 밖 주문 포함)로 센다.
  const campIds = [...new Set(optRows.map(r => r.campaign_id))];
  const cntBy = await fetchOptionCountsBatch(db, campIds, now);
  const seqIds = await fetchSequentialCampaignIds(db, campIds);   // ★ 결정 212
  for (const row of optRows) {
    if (!out.has(row.campaign_id)) out.set(row.campaign_id, []);
    const _cm = cntBy.get(row.campaign_id) || new Map();
    out.get(row.campaign_id).push({ row, cnt: _cm.get(row.opt_key),
      sequential: sequentialFor(seqIds, row.campaign_id),   // ★ 결정 228: 일정표 | true | false
      qnaToday: _cm.qnaToday instanceof Map ? _cm.qnaToday : null });   // ★ 321: 선택지별 오늘 자리 수(맵을 다시 만들 때 함께 옮긴다)
  }
  return out;
}

/** 관리 편집용 원본 옵션 목록(카운트 없이 설정값 그대로 — 프리필용). */
async function _loadOptionsRaw(db, campaignId) {
  const { rows } = await db.query(
    `SELECT opt_key AS "optKey", option_url AS "optionUrl", pay_amount AS "payAmount", recruit_total AS "recruitTotal", review_type_mix AS "reviewTypeMix",
            daily_limit AS "dailyLimit", sort_order AS "sortOrder", status,
            product_name AS "productName", unit_kind AS "unitKind", COALESCE(inflow_type,'') AS "inflowType",
            inflow_guide_html AS "inflowGuideHtml", inflow_guide_images AS "inflowGuideImages",
            thumbnail_url AS "thumbnailUrl", product_url AS "productUrl", paused_at AS "pausedAt", paused_reason AS "pausedReason"
       FROM campaign_options WHERE campaign_id=$1 ORDER BY (status='closed'), sort_order, id`,
    [campaignId]);
  // ★ 응답 직전 재정화(§03-E 이중 적용) — 저장 시 정화본이라도 옛 행·직접 DB 수정분을 신뢰하지 않는다.
  return rows.map(r => ({
    ...r,
    inflowGuideHtml: sanitizeGuideHtml(r.inflowGuideHtml),
    inflowGuideImages: sanitizeGuideImages(r.inflowGuideImages),
  }));
}

// ═══════════════════════════════════════════════════════════
// 공개 응답 화이트리스트 (M1 선행 보안 — PRD §08)
//   ★★ 이 두 목록이 로그인 없는 공고 목록(GET /list)·공고 상세(GET /:id)에 실리는 **행 칸의 유일한 출처**다
//     (_publicView 가 _pick 으로만 고른다 — 결정 431 · 완화 금지). 칸을 더하려면 리뷰어 화면 소비처를 먼저 찾고
//     tests/campaignPublicListFields.test.js 의 허용 목록을 함께 고친다. 직원 화면은 /admin/list · 관리자 JWT 상세(전체 행)를 쓴다.
//   레거시(participation_mode=false): 카드가 그리는 칸 + 카톡 신청 플로우(chat_url)만.
//     ★ 결정 431: description(내부 설명)·linked_sheet_id(구글 시트 고유번호)·linked_tab_name(작업 탭 이름) 제거 —
//       리뷰어 화면 소비처 0(공유 목록·홈 옛 카드·공고 화면 모두 안 읽는다). 시트 고유번호만으로 시트가 열릴 수 있다.
//   참여형(participation_mode=true): chat_url·notes·description·max/current_slots·linked_*·manager 미반환
//     — 작업내용·카톡URL은 신청(홀드) 후 work-detail 게이트에서만, 총원 계열은 어디에도 노출 금지.
//     ★ 결정 431: manager(담당 칸) 제거 — 참여형 카드·공고 화면 소비처 0(관리자 카드는 /admin/list 를 쓴다).
// ═══════════════════════════════════════════════════════════
const PUBLIC_FIELDS_LEGACY = [
  'id', 'title', 'channel', 'channel_custom', 'manager', 'time_range',
  'delivery_type', 'review_fee', 'badges', 'notes', 'chat_url',
  'status', 'sort_order', 'max_slots', 'current_slots', 'deadline',
  'created_at',
  // ★ 139: 공개 목록도 서버가 저장한 이월 배치 방식을 전달해야 카드·일정 모달이
  // 다음날 가산 기본값으로 되돌아가지 않는다. 민감정보가 아닌 운영 규칙값이다.
  'carry_strategy',
  'is_popular', // ★ 064: [인기!] 배지(표시용 — 선행참여 게이트는 참여형 apply에서만 판정)
  'work_kind',  // ★ 127: 리뷰어 홈 공고 탭(리뷰/블로그) 필터 재료 — 레거시 공고도 같은 축으로 갈린다
];
const PUBLIC_FIELDS_PARTICIPATION = [
  'id', 'title', 'channel', 'channel_custom', 'time_range',
  'delivery_type', 'review_fee', 'delivery_review_fee_mix', 'badges', 'status', 'sort_order',
  'thumbnail_url', 'created_at',
  'hold_ttl_min', 'close_buffer_min', // 민감정보 아님 — 프론트 안내문("N분 안에 제출")의 정확성용
  'multi_account_mode', 'sub_hold_ttl_min', // ★ 063: 카드 "타계정 가능" 배지(§09-4)+타계정 10분 안내. multi_daily_limit는 비공개(409 사유로만 전달)
  // ★ 139: 서버 영속 이월 방식. 이 값이 없으면 프런트가 이전 next 동작으로 폴백한다.
  'carry_strategy',
  'is_popular', // ★ 064: [인기!] 배지 + 선행참여 안내
  'work_kind',  // ★ 101: 블로그 공고면 참여 시 블로그 주소를 받아야 한다(작업 종류 — 민감정보 아님)
  'blog_fast_bonus',  // ★ 결정 512: 블로그 빠른 포스팅 추가금 구간표 — 신청 화면이 「N일 안에 포스팅하면 +N원」을 보여 준다(리뷰어에게 공개되는 약속 금액이라 민감정보 아님)
];

/** 결정 259: 품절 멈춤 서비스(끄는 스위치 ENABLED 단일 출처) — 지연 require(서비스가 db pool 을 끌어온다). */
function _optionPause() { return require('../services/campaignOptionPause.service'); }

function _pick(row, fields) {
  const out = {};
  for (const f of fields) if (row[f] !== undefined) out[f] = row[f];
  return out;
}

/**
 * 주말 미게시(104)로 막힌 카드의 **재개 시점** — { date, iso } (차단 중이 아니거나 계산 불가면 null).
 * ★★ 날짜는 정책값(다음 월요일)이 아니라 `nextOpenAt`(= 카드의 "다시 오픈"·apply 게이트와 **같은
 *   판정**)이 정한다 — 월요일이 0명 조절이면 그날은 열리지 않으므로 "월요일 재개"가 거짓이 된다.
 * ★ 계산 실패는 정책값으로 접는다(호출부에서 `|| weekend.resumesOn`) — 빈 값으로 두지 않는다.
 */
function _weekendResume(row, weekend, counts, now, schedule) {
  if (!weekend || !weekend.blocked) return null;
  try { return nextOpenAt(row, counts, now, schedule); }
  catch (e) { logger.warn('[campaign] 주말 재개일 계산 실패(무시): ' + e.message); return null; }
}

/**
 * 쉬는 날 미게시 표시(주말·공휴일 제외) — **표시 전용**. 시작일 전 공고는 덮지 않는다.
 * ★ 시작일 전 공고의 「오픈 예정」은 상태엔진이 이미 **실제로 여는 첫날**을 말한다(`nextOpenDate`).
 *   그 위에 「미게시 · 1/11 재개」를 덮으면 엔진이 말한 1/20 오픈을 어기는 날짜가 나온다.
 *   신청을 받고 막는 판정(apply 게이트의 weekendPublicationState)은 그대로다 — 여기는 화면 값만.
 * 같은 모양({ blocked, reason, message, resumesOn })을 돌려준다.
 */
function _weekendView(row, now, counts, st) {
  const weekend = weekendPublicationState(row, now, counts && counts.plans);
  if (weekend.blocked && st && st.state === 'preopen' && st.startDate && kstDateStr(now) < st.startDate) {
    return { blocked: false, reason: null, message: null, resumesOn: null };
  }
  return weekend;
}

/**
 * 총원이 **이미 확정만으로** 찬 공고가 오픈 전·진행 없는 날로 보이는가 — 「13:00 오픈 예정」·「다음 진행일」을 약속하지 않게(표시 전용 · 결정 172).
 * ★ 엔진은 이 두 경우를 총량 판정보다 먼저 돌려보낸다. 유효 홀드는 빼고 센다(풀리면 다시 열린다). 예약·영수증 남은 자리는 보지 않는다(시작 전엔 아직 안 올렸을 수 있다).
 */
function _endedWhileWaiting(row, counts, st, schedule) {
  if (!counts || !st || !(st.state === 'preopen' || st.stateReason === 'rest_day')) return false;
  const u = totalQuotaUsage(row, counts, schedule);
  return u.cap > 0 && u.used - u.activeHolds >= u.cap;
}

/**
 * 쉬는 날 미게시 공고가 **실제로 다시 열릴지** — 상세 버튼의 「재개 예정」 약속 여부(표시 전용 · 쉬는 날 미게시일 때만 부른다).
 * ★ 엔진은 시간창 밖(preopen·daily_done)·0명 조절·작업표 일정 없는 날(rest_day)에서 총량 판정(soft_full)에 닿기 전에
 *   돌려보내므로 `st.state` 만으로는 총원이 찬 공고를 못 거른다 — 같은 총량 재료(totalQuotaUsage · 엔진과 한 함수)로 다시 본다.
 *   판정 식은 엔진의 soft_full 두 갈래(총원 충족 · 표 기준 게이트)·booking_full·receipt_full 과 같다(새 판정 0).
 */
function _willResume(row, counts, st, resume, schedule) {
  if (!resume || !st || ['closed', 'soft_full'].includes(st.state)) return false;
  return !seatsExhausted(row, counts, schedule);
}

/**
 * 「오늘 마감」 선택지가 다시 열리는 날('YYYY-MM-DD') 또는 null — **표시 전용**(참여 관문·선택지 상태는 그대로).
 * ★ 선택지 몫만 차면 공고는 open 이라 reopensAt 이 없다 — 날짜·휴무 규칙은 nextOpenAt·_willResume 그대로(새 판정 0).
 * ★ 모르면 날짜를 말하지 않는다: 보관 · Q&A·예약·영수증(다음 날이 달력 그대로가 아니다) · 시작 전 · 계산 실패.
 */
function _optionReopensOn(row, counts, now, schedule) {
  try {
    if (isArchivedCampaign(row)) return null;
    if (counts && ['qnaToday', 'bookingFree', 'receiptFree'].some(k => typeof counts[k] === 'number')) return null;
    const st = computeCampaignState(row, counts || {
      activeHolds: 0, todayActiveHolds: 0, submittedAll: 0, todaySubmitted: 0, submittedBeforeToday: 0,
    }, now, schedule);
    if (st.startDate && kstDateStr(now) < st.startDate) return null;
    const next = nextOpenAt(row, counts, now, schedule);
    return _willResume(row, counts, st, next, schedule) ? next.date : null;
  } catch (e) {
    logger.warn('[campaign] 선택지 다시 여는 날 계산 실패(무시): ' + e.message);
    return null;
  }
}

/** ★ 결정 522 — 공개 응답의 블로그 가이드 보기. 블로그 공고에 읽을 수 있는 가이드가 있을 때만 `blog_guide_view` 키가 생긴다(없으면 종전 응답과 같다). */
function _blogGuidePublic(row) {
  try {
    if (!row || String(row.work_kind || '').trim() !== 'blog') return {};
    const v = blogGuideSvc.publicView(row.blog_guide);
    return v ? { blog_guide_view: v } : {};
  } catch (_) { return {}; }
}

/** 공개 뷰: 레거시/참여형 분기 + 참여형은 상태엔진 페이로드 병합 */
function _publicView(row, counts, now, schedule) {
  if (!row.participation_mode) {
    const weekend = weekendPublicationState(row, now, counts && counts.plans);
    const resume = _weekendResume(row, weekend, counts, now, null);
    return _overArchived(row, {
      ..._pick(row, PUBLIC_FIELDS_LEGACY),
      participation_mode: false,
      state: weekend.blocked ? 'weekend_unpublished' : row.status,
      stateReason: weekend.blocked ? weekend.reason : null,
      stateMessage: weekend.blocked ? weekend.message : null,
      closedKind: weekend.blocked ? (weekend.closedKind || 'weekend') : null,
      resumesOn: resume ? resume.date : weekend.resumesOn,
      resumesAt: resume ? resume.iso : null,
    });
  }
  const st = computeCampaignState(row, counts || {
    activeHolds: 0, todayActiveHolds: 0, submittedAll: 0, todaySubmitted: 0, submittedBeforeToday: 0,
  }, now, schedule);
  const weekend = _weekendView(row, now, counts, st);
  const resume = _weekendResume(row, weekend, counts, now, schedule);
  return _overArchived(row, {
    ..._pick(row, PUBLIC_FIELDS_PARTICIPATION),
    ..._blogGuidePublic(row),   // ★ 결정 522 — 블로그 가이드 공개 보기(문장 목록 · 없으면 키 없음 = 종전 모양)
    participation_mode: true,
    state: weekend.blocked ? 'weekend_unpublished' : st.state,
    todayCount: st.todayCount,
    dailyQuota: st.dailyQuota,
    opensAt: st.opensAt,
    closesAt: st.closesAt,
    cutoffAt: st.cutoffAt,
    allDay: st.allDay === true,       // 자율주문(종일 오픈) 신호
    startDate: st.startDate || null,  // 시작일(062) — 시작일 전엔 state=preopen + opensAt=시작일 이후 실제로 여는 첫날의 오픈시각
    // ★ 시트 일정 파생(063): 마감일·오늘 물량·다음 진행일. 미파생이면 전부 없음(기존 동작).
    endDate: st.endDate || null,
    scheduleSource: st.scheduleSource || null,
    stateReason: weekend.blocked ? weekend.reason : (st.stateReason || null),
    stateMessage: weekend.blocked ? weekend.message : null,
    closedKind: weekend.blocked ? (weekend.closedKind || 'weekend') : null,
    resumesOn: resume ? resume.date : weekend.resumesOn,
    // 쉬는 날 미게시 중인 공고가 **실제로 다시 열릴 때만** true(재개일을 못 구했거나 끝난 공고는 약속하지 않는다).
    // 쉬는 날이 아니면 null — 단, 총원이 이미 찬 공고의 오픈 전·진행 없는 날은 false.
    willResume: weekend.blocked ? _willResume(row, counts, st, resume, schedule)
      : (_endedWhileWaiting(row, counts, st, schedule) ? false : null),
    // 주말 미게시 카드의 "재개까지" 카운트다운 기준(ISO). 차단 중이 아니면 null.
    resumesAt: resume ? resume.iso : null,
    nextWorkDate: st.nextWorkDate || null,
    // daily_done 카드의 "다시 열릴 때까지" 카운트다운 기준(오늘의 opensAt은 이미 지난 시각)
    reopensAt: st.reopensAt || null,
    // ★ 결정 259: 공고 전체 품절 멈춤 — state 는 그대로 두고 표시만 얹는다(판정은 apply 게이트 · 같은 칸·같은 스위치).
    //   옛 화면은 이 필드를 몰라 [참여하기]를 그리지만 누르면 서버가 campaign_paused 로 거절한다.
    soldoutPaused: !!row.soldout_paused_at && _optionPause().ENABLED,
    // ★ 결정 434: 영수증리뷰 공고만 — 남은 영수증 장수(숫자 하나 · 파일 번호·작업표 위치 없음). 다른 공고는 키 없음(응답 그대로).
    ...(counts && typeof counts.receiptFree === 'number' && Number.isFinite(counts.receiptFree) ? { receiptLeft: Math.max(0, counts.receiptFree) } : {}),
  });
}

/** ★ 결정 432(M2): 보관 공고는 리뷰어 공개 뷰에서 「끝난 공고」 — 이미 있는 칸(state·stateReason·stateMessage·
 *  closedKind·resumes*)의 값만 덮는다(공개 칸 추가 0 · 결정 431). 주말 미게시·품절 멈춤보다 보관이 이긴다. */
function _overArchived(row, view) {
  const arc = reviewerArchivedState(row);
  if (arc && 'willResume' in view) view.willResume = null;   // 보관 공고는 다시 열지 않는다 — 재개를 약속하지 않는다
  return arc ? Object.assign(view, arc) : view;
}

/* 작업표 기준 오늘 채움 수를 상태엔진 입력에 붙인다. null/실패는 기존 공고 신청 집계를 그대로
 * 쓰며, 0으로 덮어 쓰지 않는다. 카드에 보이는 "오늘 모집 N/N"이 일일 마감 게이트와 같은
 * 기준을 보게 하는 유일한 접점이다. */
function _withTableTodayFilled(counts, tableTodayFilled) {
  if (tableTodayFilled == null) return counts;
  return { ...(counts || {}), tableTodayFilled: Math.max(0, Number(tableTodayFilled) || 0) };
}

function _withMappedTableTodayFilled(counts, row, filled) {
  if (!filled || !row || !row.linked_sheet_id || !row.linked_tab_name) return counts;
  const key = filled.key(row.linked_sheet_id, row.linked_tab_name);
  return filled.map.has(key) ? _withTableTodayFilled(counts, filled.map.get(key)) : counts;
}

async function _withFreshTableTodayFilled(db, row, counts, now) {
  if (!row || !row.linked_sheet_id || !row.linked_tab_name) return counts;
  try {
    const { todayFilledForTab } = require('../services/tabFilled.service');
    const { rows } = await db.query(
      `SELECT * FROM recruit_campaigns
        WHERE participation_mode = TRUE AND status = 'active'
          AND linked_sheet_id = $1 AND linked_tab_name = $2`,
      [row.linked_sheet_id, row.linked_tab_name]);
    const peers = rows.length ? rows : [row];
    // ★ 결정 571 — 넘겨받은 공고는 다시 세지 않는다(세어도 아래에서 덮어써 버려졌고, 참여 신청은 그 조회를 잠금을 쥔 채 했다).
    const others = peers.map(r => r.id).filter(peerId => !(counts && peerId === row.id));
    const peerCounts = others.length ? await fetchCampaignCounts(db, others, now) : new Map();
    if (counts) peerCounts.set(row.id, counts);
    const peerSchedules = await deriveSchedules(db, tabsOfCampaigns(peers), now);
    const tableTodayFilled = await todayFilledForTab(db, row.linked_sheet_id, row.linked_tab_name, now);
    if (tableTodayFilled == null) return counts;
    const key = `${row.linked_sheet_id}\u0000${row.linked_tab_name}`;
    const grouped = _groupedTableTodayCounts(peers, peerCounts,
      { map: new Map([[key, tableTodayFilled]]), key: (sheetId, tabName) => `${sheetId}\u0000${tabName}` },
      now, peerSchedules);
    return grouped.get(row.id) || counts;
  } catch (e) {
    logger.warn(`[campaign] 상태용 작업표 오늘 채움 집계 실패 — 공고 신청 기준 유지: ${e.message}`);
    return counts;
  }
}
router._withFreshTableTodayFilled = _withFreshTableTodayFilled;   // 시험용(결정 571)

/* 같은 탭을 공유한 재발행 공고는 표의 오늘 채움 수가 공통 분자다. 개별 공고마다 그 수를
 * 대입하면 서로의 정원을 침범해 조기 마감한다. 따라서 탭 단위로 정원·확정 신청·유효 홀드를
 * 합산해 상태엔진에 한 번만 전달한다. */
function _groupedTableTodayCounts(rows, countsMap, filled, now, schedMap) {
  const out = new Map();
  if (!filled || !filled.map || !filled.key) return out;
  const groups = new Map();
  for (const row of (rows || [])) {
    if (!row || !row.participation_mode || String(row.status || 'active') !== 'active' ||
        !row.linked_sheet_id || !row.linked_tab_name) continue;
    const key = filled.key(row.linked_sheet_id, row.linked_tab_name);
    if (!filled.map.has(key)) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  for (const [key, group] of groups) {
    let tableTodayQuota = 0, tableTodaySubmitted = 0, tableTodayActiveHolds = 0;
    for (const row of group) {
      const raw = (countsMap && countsMap.get(row.id)) || {};
      const rawState = computeCampaignState(row, raw, now, schedMap ? scheduleFor(schedMap, row) : null);
      tableTodayQuota += Number(rawState.dailyQuota) || 0;
      tableTodaySubmitted += Math.max(0, Number(raw.todaySubmitted) || 0);
      tableTodayActiveHolds += Math.max(0, Number(raw.todayActiveHolds) || 0);
    }
    for (const row of group) {
      const raw = (countsMap && countsMap.get(row.id)) || {};
      out.set(row.id, {
        ...raw,
        tableTodayFilled: Math.max(0, Number(filled.map.get(key)) || 0),
        tableTodayQuota,
        tableTodaySubmitted,
        tableTodayActiveHolds,
      });
    }
  }
  return out;
}

/** 요청의 JWT를 검증해 decoded 반환(없거나 무효면 null) */
function _decodeReq(req) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) return null;
  try { return jwt.verify(token, process.env.JWT_SECRET); } catch (_) { return null; }
}

/** 유효한 admin/master JWT 요청인지 (무인증 라우트에서 관리자에게만 전체 필드 반환할 때)
 *  ★★ `req._trustedAdminView` = **서버 코드만** 세우는 신뢰 플래그(Track B 위임이 세운다).
 *     리뷰웹시스템[3버전]의 편집 허용명단에는 `staff`(AE)도 들어갈 수 있는데, 그 사람은 공고를
 *     **수정할 수 있으면서** JWT role 이 admin/master 가 아니라 여기서 공개 화이트리스트 뷰를
 *     받는다 → 수정 모달이 work_detail·연결탭·정원·옵션을 빈 기본값으로 초기화하고,
 *     그대로 저장하면 기존 설정이 **조용히 0·빈값·options:[] 로 지워진다**(Codex 리뷰 P1).
 *     플래그는 요청(헤더·쿼리·본문)으로 만들 수 없다 — Express 는 입력을 req 에 그대로 얹지 않는다.
 *     프로토타입 오염 대비로 **자기 프로퍼티**인지까지 확인한다. */
function _isAdminReq(req) {
  if (req && Object.prototype.hasOwnProperty.call(req, '_trustedAdminView') && req._trustedAdminView === true) return true;
  const d = _decodeReq(req);
  return !!(d && ['admin', 'master'].includes(d.role));
}

/** 리뷰어앱 공고수정 스코프 토큰이 프리필로 볼 수 있는 필드만 추린 뷰(레드팀 #4 — 전체 SELECT * 노출 차단).
 *  chat_url·notes·source_work_order_id·work_detail·linked_* 등 민감/구조필드 제외. */
function _scopedEditorView(row) {
  return {
    id: row.id, title: row.title, status: row.status, participation_mode: row.participation_mode,
    delivery_type: row.delivery_type, review_fee: row.review_fee, time_range: row.time_range,
    window_start: row.window_start, window_end: row.window_end,
    daily_limit: row.daily_limit, recruit_total: row.recruit_total,
    landing_url: row.landing_url, thumbnail_url: row.thumbnail_url,
    sort_order: row.sort_order, max_slots: row.max_slots,
    // ★ 098: 이월 반영 방식(허용명단 리뷰어도 세그먼트 프리필·변경 가능 — 확정 ③)
    carry_mode: row.carry_mode || 'auto',
    // ★ 139: 배치 전략은 보류 설정과 별도다. 기존 NULL은 서버 상태엔진과 같이 next로 해석한다.
    carry_strategy: ['next', 'spread', 'extend'].includes(row.carry_strategy) ? row.carry_strategy : 'next',
    // 작업내용은 **읽기 전용 프리필**로만 포함 — 수정 모달에서 "지금 어떤 유입가이드가 걸려 있는지"를
    // 육안 확인하는 용도. 저장 경로(_scopedCampaignEdit)는 여전히 work_detail을 화이트리스트에서
    // 제외하므로 쓰기 표면은 넓어지지 않는다. 내용도 이미 홀드 보유 리뷰어에게 공개되는 값이고
    // 저장 시 sanitize된 본문이라 새로 노출되는 민감정보가 없다(구조/연결 필드는 계속 미노출).
    work_detail: row.work_detail,
  };
}

/** 리뷰어앱 공고수정(via:'reviewer_campaign') 전용 저장 핸들러.
 *  레드팀 #2/#6 방어: **안전 필드 화이트리스트만** UPDATE(linked_*·participation_mode·
 *  source_work_order_id·work_detail·chat_url·notes·deadline 등 절대 미변경 = 교차테넌트
 *  PII 오배정·participation 플립·deadline 소실 원천 차단). 참여형 공고만 대상.
 *  ★ 결정 257: 인트라넷 관리자 로그인으로 받은 토큰(iu + ia:true)만 통과 — 옛 phone8 명단 토큰은 거절. */
async function _scopedCampaignEdit(req, res) {
  const { id } = req.params;
  if (!isIntranetAdminCampaignToken(req.admin)) {
    return res.status(403).json({ ok: false, error: '공고수정 권한이 없습니다. 리뷰어 앱에서 "관리자로 공고 수정"으로 다시 로그인해 주세요.' });
  }
  const { rows: cur } = await pool.query('SELECT * FROM recruit_campaigns WHERE id = $1', [id]);
  if (!cur.length) return res.status(404).json({ ok: false, error: '캠페인을 찾을 수 없습니다.' });
  const c = cur[0];
  // 준비중 설정은 옛 화면이 본문에서 빼도 수정할 수 없다(업무 쓰기 전에 차단).
  if (campaignHasDualChannels(c)) return res.status(409).json({ ok: false, ...DUAL_CHANNEL_NOT_READY });
  // 리뷰어 홈에는 참여형 카드만 노출 → 스코프 편집도 참여형 공고만(레거시 캠페인 미접촉)
  if (!c.participation_mode) {
    return res.status(403).json({ ok: false, error: '이 공고는 리뷰어 앱에서 수정할 수 없습니다.' });
  }

  const b = req.body || {};
  // ★ 양방향 4단계-2: 연결 공고의 공유 칸(썸네일·구매시간·랜딩)은 이 화면(기준 버전을 모름)에서 바꾸지 못한다 — 같은 값이면 통과.
  const sharedBlock = await require('../services/campaignSharedSave.service').scopedEditSharedBlock({ campaignId: id, body: b });
  if (sharedBlock) return res.status(sharedBlock.status).json(sharedBlock.body);
  // ★ 5단계: 연결 공고면 리뷰비 칸은 이 저장이 쓰지 않는다(위에서 바뀐 값은 막혔다 — 같은 값을 다시 쓰다 그 사이 바뀐 리뷰비를 되돌리지 않게).
  const feeShared = await require('../services/campaignSharedSave.service').bidirLinkActive(id);
  // ★ 7단계-②(검토 2026-10-21): 연결 오더가 있으면 총모집·일건수도 이 저장이 쓰지 않는다(위에서 바뀐 값은 막혔다 — 처음 읽은 값을 다시 쓰다
  //   그 사이 공유 저장이 바꾼 인원을 되돌리지 않게). 스위치와 상관없이(인원은 공유 칸).
  const countsShared = await require('../services/campaignSharedSave.service').bidirOrderLinked(id);
  const keep = (v, curV) => (v === undefined || v === null || v === '') ? curV : v;
  const numOr = (v, curV) => (v === undefined || v === null || v === '') ? curV : (Number(v) || 0);
  const title = (b.title !== undefined && String(b.title).trim() !== '') ? String(b.title).trim() : c.title;
  const status = ['draft', 'active', 'closed'].includes(b.status) ? b.status : c.status;
  const delivery_type = b.delivery_type !== undefined ? b.delivery_type : c.delivery_type;
  const time_range = b.time_range !== undefined ? b.time_range : c.time_range;
  const thumbnail_url = b.thumbnail_url !== undefined ? b.thumbnail_url : c.thumbnail_url;
  const landing_url = b.landing_url !== undefined ? b.landing_url : c.landing_url;
  // auto_order=true(시간 표기에 자유/자율) → 구매시간 명시적 비움(자율주문). 아니면 빈값=현재값 유지.
  const autoOrder = b.auto_order === true;
  const window_start = autoOrder ? null : keep(b.window_start, c.window_start);
  const window_end = autoOrder ? null : keep(b.window_end, c.window_end);
  const review_fee = numOr(b.review_fee, c.review_fee);
  const daily_limit = numOr(b.daily_limit, c.daily_limit);
  // ★ 095: 차수 원장이 있는 공고의 총모집은 차수 합계가 진실원본 — 스코프 편집(로드값 재전송)이
  //   차수 추가분을 낡은 값으로 되돌리지 않게 항상 현재값 유지(fail-soft: 판정 실패 = 기존 동작).
  let recruit_total = numOr(b.recruit_total, c.recruit_total);
  try {
    const { roundsLockRecruitTotal } = require('../services/campaignPlan.service');
    if (await roundsLockRecruitTotal(id)) recruit_total = c.recruit_total;
  } catch (_) { /* 기존 동작 */ }
  // 7단계-④: 연결 오더가 있으면 총모집은 이 저장이 쓰지 않는다(화면 값은 열린 줄 합계라 마감 줄 인원이 빠져 있다 — 하한 검사에도 쓰지 않는다)
  if (countsShared) recruit_total = c.recruit_total;
  const sort_order = numOr(b.sort_order, c.sort_order);
  const max_slots = numOr(b.max_slots, c.max_slots);
  // ★ 098(확정 ③): 이월 반영 방식은 허용명단 리뷰어도 변경 가능 — 이미 일건수(daily_limit)를
  //   수정할 수 있는 신원이라 같은 급. 알 수 없는 값·미전송 = 유지. 반영(carryApply)은 여전히
  //   adminOrMaster 전용 API 라 스코프 토큰이 보류분을 열 수는 없다.
  const carry_mode = ['auto', 'hold'].includes(b.carry_mode) ? b.carry_mode : (c.carry_mode || 'auto');
  const carry_strategy = ['next', 'spread', 'extend'].includes(b.carry_strategy)
    ? b.carry_strategy : (['next', 'spread', 'extend'].includes(c.carry_strategy) ? c.carry_strategy : 'next');

  // 참여형 활성화 게이트 재적용(linked_*는 현재값 — 편집 불가라 우회 불가)
  if (status === 'active') {
    const errs = _participationActivationErrors({ ...c, window_start, window_end, daily_limit });
    if (errs.length) return res.status(400).json({ ok: false, error: '참여형 활성화 불가: ' + errs.join(', ') });
  }
  /* ★ 7단계 🔴4(2026-10-20): 총모집을 바꾸면 관리자 공고 창과 같은 검사 — 이미 참여·구매한 인원과 작업표에 채워진 줄보다 적게 못 줄인다.
     종전에는 검사 없이 써서 정원이 참여 인원 아래로 내려가거나 작업오더·작업표 줄이 옛 인원으로 남았다. */
  const rtChanged = (Number(recruit_total) || 0) !== (Number(c.recruit_total) || 0);
  if (rtChanged) await assertCampaignRecruitTotal({ campaignId: id, recruitTotal: Number(recruit_total) || 0 });

  const { rows } = await pool.query(
    `UPDATE recruit_campaigns SET
       title=$2, status=$3, delivery_type=$4, review_fee=CASE WHEN $17::boolean THEN review_fee ELSE $5 END, time_range=$6,
       thumbnail_url=$7, landing_url=$8, window_start=$9, window_end=$10,
       daily_limit=CASE WHEN $18::boolean THEN daily_limit ELSE $11 END, recruit_total=CASE WHEN $18::boolean THEN recruit_total ELSE $12 END, sort_order=$13, max_slots=$14,
       carry_mode=$15, carry_strategy=$16,
       published_at = CASE WHEN $3 = 'active' AND status IS DISTINCT FROM 'active' THEN NOW() ELSE published_at END,   -- 173: 스코프 편집으로 게시 전환해도 게시 시각을 남긴다(코덱스 리뷰)
       updated_at=NOW()
     WHERE id=$1 RETURNING *`,
    [id, title, status, delivery_type, review_fee, time_range,
     thumbnail_url, landing_url, window_start || null, window_end || null,
     daily_limit, recruit_total, sort_order, max_slots, carry_mode, carry_strategy, feeShared, countsShared]
  );
  // ★ 095(Codex P1): 잠금 검사와 UPDATE 사이 "첫 차수 추가" 경합 자가치유(PUT 본 라우트와 동일)
  try {
    const { repairRecruitTotalFromRounds } = require('../services/campaignPlan.service');
    const fixed = await repairRecruitTotalFromRounds(id);
    if (fixed !== null) rows[0].recruit_total = fixed;
  } catch (_) { /* fail-soft */ }
  // ★ 7단계 🔴4: 총모집이 바뀌었으면 관리자 공고 창과 같은 한 곳(syncCampaignRecruitTotal)으로 작업오더·작업표 줄을 맞춘다.
  let quotaSync = null;
  if (rtChanged && rows[0]) {
    try { quotaSync = await syncCampaignRecruitTotal({ campaignId: id, recruitTotal: rows[0].recruit_total }); }
    catch (e) { logger.error('[campaign/scoped-edit] 작업오더 정원 동기화 실패: ' + e.message); throw e; }
  }
  // ★ 결정 182 — 일건수·이월 방식이 바뀌면 연결 작업표 빈 줄 날짜도 따라간다(절대 throw 없음).
  if (rows[0] && rows[0].participation_mode) {
    await require('../services/campaignPlan.service').relayCampaignWorktable(id, { by: 'reviewer-scoped-edit' });
  }
  return res.json({ ok: true, data: rows[0], ...(quotaSync ? { quotaSync } : {}) });
}

// 오픈 러시 방어: 무인증 참여 엔드포인트 rate limit (신청 가부의 SoT는 서버 재검사)
//   키 = phone8(있으면) — 공유 NAT/프록시에서도 개인별 버킷. 없으면 req.ip(app.js trust proxy 1홉 전제).
//   ※ express-rate-limit 7.5.1엔 ipKeyGenerator export가 없다(심판 실측) — req.ip 직접 사용.
function _p8Key(req) {
  // 인증 미들웨어가 먼저 실행되는 조회 경로는 서명 세션의 명의로 버킷을 나눈다.
  // phone8 쿼리를 제거한 뒤 IP로 폴백하면 공유망 이용자 12명이 서로를 막게 된다.
  const src = (req.reviewer && req.reviewer.loginPhone8)
    || (req.body && (req.body.phone8 || req.body.phone)) || (req.query && req.query.phone8) || '';
  const p8 = String(src).replace(/\D/g, '').slice(-8);
  return p8.length === 8 ? 'p8:' + p8 : 'ip:' + (req.ip || 'unknown');
}
const applyLimiter = rateLimit({
  windowMs: 60 * 1000, max: 12, standardHeaders: true, legacyHeaders: false, keyGenerator: _p8Key,
  message: { ok: false, error: '요청이 너무 많습니다. 잠시 후 다시 시도하세요.', reason: 'rate_limited' },
});
const detailLimiter = rateLimit({
  windowMs: 60 * 1000, max: 40, standardHeaders: true, legacyHeaders: false, keyGenerator: _p8Key,
  message: { ok: false, error: '요청이 너무 많습니다. 잠시 후 다시 시도하세요.', reason: 'rate_limited' },
});

/**
 * 작업오더의 작업시트탭 → 공고 연결 탭 자동 보정.
 *
 * 작업시트탭URL은 AE 제출 **필수**라 오더에는 항상 값이 있는데, 발행 폼에서 탭을 못 고르면
 * (접수 전 발행·드롭다운 미로딩 등) 공고가 "시트 탭 미연결"로 남아 **게시 자체가 막힌다.**
 * 그래서 저장 시점에 서버가 한 번 더 채운다 — 프론트 프리필이 놓쳐도 복구되는 안전망.
 *
 * ★ **비어 있을 때만** 채운다(관리자가 고른 탭을 절대 덮지 않는다).
 * ★ 해석 순서: 접수 때 확정된 `linked_tab_*` → 없으면 `work_sheet_url`의 sheetId·gid로
 *   `tab_configs`에서 탭명을 역조회(미접수 오더 구제). 어느 쪽도 못 찾으면 그대로 둔다.
 *
 * @returns {{sheetId, tabName, tabGid}|null}
 */
async function _linkedTabFromWorkOrder(workOrderId) {
  const id = String(workOrderId || '').trim();
  if (!id) return null;
  try {
    const { rows } = await pool.query(
      `SELECT linked_tab_sheet_id, linked_tab_name, linked_tab_gid, work_sheet_url, skip_weekends
         FROM work_orders WHERE id = $1 LIMIT 1`, [id]
    );
    const o = rows[0];
    if (!o) return null;
    if (o.linked_tab_sheet_id && o.linked_tab_name) {
      return {
        sheetId: o.linked_tab_sheet_id,
        tabName: o.linked_tab_name,
        tabGid: String(o.linked_tab_gid || ''),
        skipWeekends: o.skip_weekends === true,
      };
    }
    // 미접수 오더 폴백 — URL에서 시트ID·gid를 뽑아 등록된 탭에서 이름을 찾는다
    const url = String(o.work_sheet_url || '');
    const sm = /\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/.exec(url);
    const gm = /[#?&]gid=(\d+)/.exec(url);
    if (!sm || !gm) return null;
    const { rows: tc } = await pool.query(
      `SELECT tab_name FROM tab_configs WHERE sheet_id = $1 AND tab_gid = $2 LIMIT 1`, [sm[1], gm[1]]
    );
    if (!tc.length) return null;   // 아직 등록 안 된 탭 — 접수하면 해결된다
    return { sheetId: sm[1], tabName: tc[0].tab_name, tabGid: gm[1], skipWeekends: o.skip_weekends === true };
  } catch (e) {
    logger.warn(`[campaign] 작업오더 연결탭 조회 실패(무시): ${e.message}`);
    return null;   // fail-soft — 보정 실패가 공고 저장을 막지 않는다
  }
}

/** 참여형 활성화 게이트(레드 #6·#10): gid·일일건수 필수. 시간창은
 *  "양쪽 설정(start<end)" 또는 "양쪽 미설정(자율주문=종일 오픈)"만 허용 — 한쪽만/역전은 차단. */
function _participationActivationErrors(c) {
  const errs = [];
  // 결정 341 출시: 준비 상태(recruitment)가 닫혀 있을 때만 동시진행 활성화를 막는다(코드 상수 · 되돌리기 = 출시 커밋 revert).
  if (campaignHasDualChannels(c) && !require('../services/dualChannelRuntime.service').isDualChannelReady('recruitment')) errs.push(DUAL_CHANNEL_NOT_READY.error);
  // 시트 없이도 모집공고를 저장·발행할 수 있다. 다만 연결 정보를 일부만 입력하면
  // 이후 어느 탭에 동기화해야 할지 모호해지므로, 입력을 시작한 경우에는 세 값 모두를 요구한다.
  const hasAnyLink = !!(c.linked_sheet_id || c.linked_tab_name || c.linked_tab_gid);
  if (hasAnyLink && (!c.linked_sheet_id || !c.linked_tab_name || !c.linked_tab_gid)) {
    errs.push('연결 시트/탭 정보를 모두 입력해주세요');
  }
  const allDay = !c.window_start && !c.window_end; // 자율주문(종일 오픈)
  if (!allDay) {
    const s = timeStrToMinutes(c.window_start);
    const e = timeStrToMinutes(c.window_end);
    if (s === null || e === null || e <= s) errs.push('구매시간창은 시작<종료로 설정하거나, 자율주문이면 양쪽 모두 비워두세요');
  }
  if (!(Number(c.daily_limit) >= 1)) errs.push('일일진행건수(daily_limit ≥ 1) 필수');
  return errs;
}

// GET /api/campaign/list 5초 서버 캐시(rows+counts만 캐시, 상태는 매 요청 신선한 시각으로 재계산)
let _listCache = { at: 0, rows: null, countsMap: null, feeMap: null, filledMap: null };
const LIST_CACHE_MS = 5000;
/* ★ 결정 571 — 5초가 지나면 **한 번만** 다시 읽고 나머지는 그 결과를 기다린다. 실패는 기다린 요청에만 가고 남기지 않는다.
   origin = 마지막으로 비운 캐시 객체. 읽는 동안 캐시를 비우면(저장 직후) 객체가 바뀐다 → 뒤 요청은 옛 읽기에 올라타지 않고, 옛 결과는 저장하지 않는다.
   ★ 멈춘 읽기가 뒤 사람을 다 붙잡지 않게: 시작한 지 3초가 넘도록 안 끝난 읽기에는 올라타지 않고 새로 읽는다(3초에 한 번까지). */
const LIST_JOIN_MS = 3000;
let _listRefill = null;   // { origin, at, promise } — 가장 늦게 시작한 읽기
function _joinListRefill(origin, load) {
  if (_listRefill && _listRefill.origin === origin && Date.now() - _listRefill.at <= LIST_JOIN_MS) return _listRefill.promise;
  const flight = { origin, at: Date.now() };
  flight.promise = load().finally(() => { if (_listRefill === flight) _listRefill = null; });
  _listRefill = flight;
  return flight.promise;
}

// ═══════════════════════════════════════════════════════════
// 테이블 자동 생성 (마이그레이션 실패 시 안전장치)
// ═══════════════════════════════════════════════════════════
let _tableChecked = false;
async function _ensureTables() {
  // The verification preview intentionally connects with a database role that
  // can only SELECT. Do not let a GET request attempt schema DDL there.
  if (process.env.READ_ONLY_MODE === 'true') return;
  if (_tableChecked) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS recruit_campaigns (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        channel TEXT DEFAULT '',
        channel_custom TEXT DEFAULT '',
        manager TEXT DEFAULT '',
        time_range TEXT DEFAULT '',
        delivery_type TEXT DEFAULT '',
        review_fee INTEGER DEFAULT 0,
        badges JSONB DEFAULT '[]'::jsonb,
        notes TEXT DEFAULT '',
        chat_url TEXT DEFAULT '',
        status TEXT DEFAULT 'draft',
        sort_order INTEGER DEFAULT 0,
        max_slots INTEGER DEFAULT 0,
        current_slots INTEGER DEFAULT 0,
        deadline TIMESTAMPTZ,
        description TEXT DEFAULT '',
        linked_sheet_id TEXT DEFAULT '',
        linked_tab_name TEXT DEFAULT '',
        linked_tab_gid TEXT DEFAULT '',
        cash_receipt_required BOOLEAN NOT NULL DEFAULT FALSE,
        created_by TEXT DEFAULT '',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS campaign_applications (
        id SERIAL PRIMARY KEY,
        campaign_id TEXT NOT NULL REFERENCES recruit_campaigns(id) ON DELETE CASCADE,
        applicant_name TEXT NOT NULL,
        applicant_phone TEXT DEFAULT '',
        applicant_inad TEXT DEFAULT '',
        status TEXT DEFAULT 'confirmed',
        sheet_row_added BOOLEAN DEFAULT FALSE,
        applied_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(campaign_id, applicant_name, applicant_phone)
      )
    `);
    _tableChecked = true;
  } catch (e) {
    // 이미 존재하는 경우 무시
    if (e.message.includes('already exists')) {
      _tableChecked = true;
    } else {
      logger.error('[campaign] 테이블 생성 실패:', e.message);
    }
  }
}

// ═══════════════════════════════════════════════════════════
// 공개 API (로그인 불필요)
// ═══════════════════════════════════════════════════════════

// GET /api/campaign/list — 공개 캠페인 목록 (active 우선, closed 하단)
//   ★ M1 보안: 공개 화이트리스트만 반환(SELECT * 금지). 참여형은 상태엔진 페이로드 포함.
//   오픈 러시 방어: rows/counts 5초 캐시 — 상태·serverNow는 매 요청 신선하게 재계산.
router.get('/list', async (req, res, next) => {
  try {
    await _ensureTables();
    const now = new Date();
    let { rows, countsMap, optionsMap, feeMap, crMap, filledMap } = _listCache;
    if (!rows || now.getTime() - _listCache.at > LIST_CACHE_MS) {
      const origin = _listCache.origin || _listCache;
      ({ rows, countsMap, optionsMap, feeMap, crMap, filledMap } = await _joinListRefill(origin, async () => {
        const q = await pool.query(`
          SELECT id, title, channel, channel_custom, manager, time_range,
                 delivery_type, review_fee, delivery_review_fee_mix, badges, notes, chat_url,
                 status, sort_order, max_slots, current_slots, deadline,
                 description, linked_sheet_id, linked_tab_name, linked_tab_gid, created_at,
                 participation_mode, thumbnail_url, daily_limit, recruit_total,
                 window_start, window_end, close_buffer_min, hold_ttl_min, start_date,
                 multi_account_mode, sub_hold_ttl_min, is_popular,
                 blog_fast_bonus,  -- ★ 결정 512: 블로그 빠른 포스팅 추가금 구간표(신청 화면 안내 — 공개 칸)
                 blog_guide,       -- ★ 결정 522: 블로그 가이드 칸(공고 상세 안내 — 공개 보기 blog_guide_view 로만 나간다 · 원본 칸은 공개 칸 목록에 없다)
                 one_day_open_date,  -- ★ 결정 531: 하루짜리가 그날 도중 늘어도 닫지 않는 판정 재료(공개 칸 아님 — 빠지면 카드만 「주말 미게시」)
                 carry_mode, carry_strategy, skip_weekends, cash_receipt_required,  -- ★ 098/139: 상태엔진 입력. 빠지면 목록·apply 정원이 갈린다.
                 soldout_paused_at,  -- ★ 결정 259: 공고 전체 품절 멈춤(카드 표시 — apply 게이트와 같은 칸)
                 work_kind  -- ★ 결정 321: 공개 목록 종류 탭(리뷰/블로그/Q&A)·Q&A 배지 재료 — 공개 칸 목록(PUBLIC_FIELDS_*)엔 있었는데 SELECT 에 빠져 늘 리뷰로 접혔다
                             --   정원, apply(SELECT *)는 보류 정원을 봐서 "카드는 열렸는데 참여 거부"
          FROM recruit_campaigns
          WHERE status IN ('active', 'closed')
            -- ★ 130: 보관(폐기)한 공고 제외. 모집이 끝난 공고가 리뷰어 목록에 영구히 남던 것을
            --   여기 한 줄이 덮는다(085 reviewer_hidden 과 같은 자리 = 리뷰어 노출의 유일한 출처).
            AND archived_at IS NULL
            -- ★ 085: 리뷰어 미노출(비공개/테스트) 공고 제외. 이 API 가 리뷰어 홈 미리보기·공고 목록·
            --   인기상품 게이트 모달의 유일한 출처라 여기 한 줄이 리뷰어 노출 경로 전체를 덮는다.
            --   관리자 목록·상세·참여(apply)는 무변경 → 링크로 들어가 실제 참여·제출 테스트가 가능하다.
            AND COALESCE(reviewer_hidden, FALSE) = FALSE
            -- ★ 결정 442: 끝난(status='closed') **참여형** 공고는 보내지 않는다 — 리뷰어 홈·공유 목록은 참여형 closed 를
            --   어디서도 그리지 않고 버린다(index.html _renderRecruitPreview / recruit.html _rcRender). 「오늘만 닫힌」 공고(오늘 마감·일일 소진·
            --   가득 참·멈춤·오픈 전·주말)는 status='active' 라 여기 걸리지 않는다. 옛 방식 closed 는 공유 목록 「마감된 공고」 구역이 그려서 남긴다.
            --   공고 화면(/:id)·직원 목록(/admin/list)은 이 SQL 을 쓰지 않아 불변. participation_mode NULL = 옛 방식 취급(남김).
            AND NOT (COALESCE(participation_mode, FALSE) AND status = 'closed')
          ORDER BY
            CASE WHEN status = 'active' THEN 0 ELSE 1 END,
            created_at DESC
        `);
        const rows = q.rows;
        const partIds = rows.filter(r => r.participation_mode).map(r => r.id);
        const countsMap = await fetchCampaignCounts(pool, partIds, now);
        const optionsMap = await _fetchOptionsForCampaigns(pool, partIds, now);
        // ★ 082: 기간별 리뷰비 — 목록 캐시(5초) 안에서 1쿼리로 상각. 구간 없는 공고는 무영향.
        const feeMap = await _fetchFeeSchedulesFor(pool, rows.map(r => r.id));
        // ★ D안 ①: 현금영수증 대상 배지(연결 탭 income_type 파생) — 목록 캐시(5초)로 상각. 실패=null(필드 미동봉).
        const crMap = await _cashReceiptFlags(rows);
        // ★ 표 기준 오늘 참여(B안) — 홈 모집공고 카드가 작업보드 툴바와 같은 숫자를 쓰게 하는 재료.
        //   작업보드·관리자 목록과 **같은 함수**(사본 금지). 목록 캐시(5초) 안이라 요청마다 돌지 않는다.
        //   ★ 실패는 null → 카드가 종전(공고 기준)으로 폴백한다(0 으로 위장 금지).
        let filledMap = null;
        try {
          const { todayFilledMap, KEY: _fKey } = require('../services/tabFilled.service');
          const _fr = await todayFilledMap(pool, rows
            .filter(r => r.participation_mode && r.linked_sheet_id && r.linked_tab_name)
            .map(r => ({ sheetId: r.linked_sheet_id, tabName: r.linked_tab_name })), now);
          if (_fr.ok) filledMap = { map: _fr.map, key: _fKey };
        } catch (e) {
          logger.warn(`[campaign] list 표 기준 집계 실패 — 종전(공고 기준) 표기로 폴백: ${e.message}`);
        }
        // 그 사이 비우지 않았고, 담긴 것이 나보다 먼저 시작한 읽기의 것일 때만 담는다(늦게 끝난 옛 읽기가 새 결과를 덮지 않는다).
        if (_listCache === origin || (_listCache.origin === origin && _listCache.at < now.getTime())) {
          _listCache = { at: now.getTime(), rows, countsMap, optionsMap, feeMap, crMap, origin, filledMap };
        }
        return { rows, countsMap, optionsMap, feeMap, crMap, filledMap };
      }));
    }
    // ★ 시트 일정 파생(063) — 자체 1분 캐시라 목록 캐시 밖에서 호출해도 저비용. 실패=null(폴백).
    const schedMap = await deriveSchedules(pool, tabsOfCampaigns(rows), now);
    const groupedTableCounts = _groupedTableTodayCounts(rows, countsMap, filledMap, now, schedMap);
    const data = rows.map(r => {
      const viewCounts = groupedTableCounts.get(r.id) || countsMap.get(r.id);
      const view = _publicView(r, viewCounts, now, scheduleFor(schedMap, r));
      _applyCurrentFee(view, feeMap && feeMap.get(r.id), now);   // ★ 082: 카드 리뷰비 = 오늘 구간
      if (crMap) view.cashReceiptRequired = crMap.get(r.id) === true;   // 조회 실패면 필드 자체가 없음(배지 미표시)
      // 표 기준 오늘 참여(B안) — 카드가 작업보드와 같은 숫자를 쓰기 위한 재료.
      //   ★ null/미동봉 = 셀 수 없음 → 카드가 종전(공고 기준)으로 폴백한다.
      //   ★★ **표시 여부는 화면이 정한다** — 관리자 토큰이 있을 때만 이 값을 쓰고, 일반 리뷰어에겐
      //     종전(공고 기준)을 보여준다. 참여 허용 판정이 공고 기준이라, 리뷰어 화면까지 표 기준으로
      //     바꾸면 "게이지는 찼는데 참여는 되는"(또는 그 반대) 상태가 생긴다.
      if (filledMap && r.linked_sheet_id && r.linked_tab_name) {
        const _k = filledMap.key(r.linked_sheet_id, r.linked_tab_name);
        if (filledMap.map.has(_k)) view.todayFilled = filledMap.map.get(_k);
      }
      // ★ 결정 507 — 영수증 공고는 표 세기가 「참여일자」 칸을 못 읽어 0 → 마감 판정의 오늘 참여 수를 보인다.
      {
        const _rs = receiptShownTodayFilled(viewCounts, view);
        if (_rs != null) view.todayFilled = _rs;
      }
      // 카드 옵션명+잔여(옵션 등록 참여형만). 상태는 매 요청 신선한 view 기준.
      const opts = optionsMap && optionsMap.get(r.id);
      if (r.participation_mode && opts && opts.length) {
        // ★ 살아있는 옵션이 하나도 없으면(= 관리자가 옵션 구조를 정리한 공고) 옵션 자체를 노출하지 않는다 —
        //   apply 게이트와 같은 `liveOptions` 판정이라 "카드엔 옵션 N종인데 참여는 옵션을 안 받는" 불일치가 없다.
        const _cntMap = new Map(opts.map(o => [o.row.opt_key, o.cnt]));
        if (opts[0].qnaToday) _cntMap.qnaToday = opts[0].qnaToday;   // ★ 321: 빠뜨리면 Q&A 선택지가 일반 하루 한도로 계산된다
        const optViews = computeOptionViews(opts.map(o => o.row), _cntMap, view,
          { sequential: (opts.find(o => o.sequential) || {}).sequential || false });   // ★ 결정 228: 일정표를 그대로
        if (liveOptions(optViews).length) {
          view.options = optViews.map(_publicOptionView);
          _applySequentialDisplay(view, optViews);   // ★ 결정 214
        }
      }
      return view;
    });
    // 결정 354 — 카드 썸네일 빠른 길 서명(t, 가산). 예산 안에 끝난 것만 · 없으면 필드 없음(화면은 종전 주소)
    const thumbs = await _listThumbs(data);
    res.json({ ok: true, data, serverNow: now.toISOString(), ...(thumbs ? { thumbs } : {}) });
  } catch (err) {
    next(err);
  }
});

// GET /api/campaign/popular-status?phone8= — 인기상품 참여 가능 여부(무인증 phone8 스코프, 064)
//   apply의 popular_locked 게이트와 **동일 계산**(명의 기준): 최근 1일(24시간) 안에 제출완료한
//   일반 참여권을 인기 소비(제출확정 + 유효홀드)와 시간순 1:1 매칭한다.
//   ★ 라우트 등록 순서: GET '/:id' 보다 앞이어야 함 — 뒤에 두면 '/:id'가 'popular-status'를 id로 삼킨다.
router.get('/popular-status', applyLimiter, async (req, res, next) => {
  try {
    const p8 = String(req.query.phone8 || '').replace(/\D/g, '').slice(-8);
    if (p8.length !== 8) return res.status(400).json({ ok: false, error: 'phone8이 필요합니다.' });
    let state;
    try {
      state = await loadPopularCreditState(pool, p8);
    } catch (e) {
      // apply 게이트와 같은 폴백 — 바로 구매(결정 238) 조회 실패 시 종전 계산.
      logger.warn('[campaign/popular-status] 바로 구매 포함 계산 실패(종전 계산으로): ' + e.message);
      state = await loadPopularCreditState(pool, p8, { includeDirectPurchases: false });
    }
    res.json({ ok: true, ...state });
  } catch (err) {
    next(err);
  }
});

// GET /api/campaign/my-repurchase-status?ids=id1,id2,… — 재참여(재구매) 기간 안내(리뷰어 세션 스코프)
//   화면(카드 목록)의 "N일 후 재참여 가능"/"지금 재참여 가능" 썸네일 안내가 이 응답으로 채워진다.
//   판정 단일 출처 = utils/repurchaseGuard(apply 게이트와 같은 기준 — 카드는 열려 있는데 참여는
//   거부되는 불일치를 만들지 않는다). ★ 참여 이력이 아예 없는 공고는 응답 맵에 없다(=평소 카드).
//   ★ 라우트 등록 순서: GET '/:id' 보다 앞이어야 함 — 뒤에 두면 '/:id'가 이 경로를 id로 삼킨다.
// GET /api/campaign/order-form-gate?sheetId=&tabName= — 구매양식을 "참여하기" 없이 열 때 인기 공고 참여권 확인(결정 243).
//   사용자 확정 2026-10-14 "1.나" — 링크는 막지 않고, 양식을 열 때 참여권이 없으면 먼저 알려 준다(사기 전에 걸러지게).
//   판정은 참여 버튼과 같은 단일 출처(popularCredit · 결정 238 바로 구매 포함). 본계정 로그인 = 소유 증명된 모든 명의 중 하나라도
//   참여권이 있으면 통과 / 타계정 로그인 = 그 명의만. ★ 막지 않는다 — 화면이 [그래도 제출하기] 를 준다(결제 뒤 기록이 사라지지 않게).
//   ★ 실패·모름은 gate:false(fail-open) — 우리 쪽 오류로 리뷰어를 막지 않는다. 바로 구매는 결정 242 위반 표시가 뒤에서 잡는다.
//   ★ 라우트 등록 순서: GET '/:id' 보다 앞이어야 한다.
router.get('/order-form-gate', reviewerSessionMiddleware, applyLimiter, async (req, res, next) => {
  let of = {};   // 결정 252: 정원 찬 상품 재료 — 참여권 조회가 실패해도 버리지 않는다(Codex PR #1641)
  try {
    const sheetId = String(req.query.sheetId || '').trim();
    const tabName = String(req.query.tabName || '').trim();
    const gid = String(req.query.gid || '').trim();
    if (!sheetId || (!tabName && !gid)) return res.json({ ok: true, gate: false });
    // 탭 이름이 바뀐 뒤에도 옛 링크(gid 보존)가 같은 공고를 찾게 — 이름 또는 gid(빈 값 안전) 매칭(Codex PR #1629)
    const ofs = require('../services/orderFormOptionFull.service');
    const camp = await ofs.findFormCampaign(pool, { sheetId, tabName, gid });
    // ★ 결정 252: 정원 찬 상품 재료(인기 여부와 무관 — 일반 공고에서도 싣는다 · 제출 거절과 같은 함수). 없으면 필드를 싣지 않는다(옛 화면 무영향).
    const optionFull = ofs.publicView(camp ? await ofs.loadFormOptionFull(pool, camp, { sheetId, tabName }) : null);
    of = optionFull ? { optionFull } : {};
    if (!camp || camp.is_popular !== true) return res.json({ ok: true, gate: false, ...of });
    const { rows: rRows } = await pool.query('SELECT phone8 FROM reviewers WHERE id = $1 LIMIT 1', [req.reviewer.ownerReviewerId]);
    const ownerP8 = String((rRows[0] && rRows[0].phone8) || '').replace(/\D/g, '').slice(-8);
    let phones;
    if (req.reviewer.loginKind === 'sub') {
      phones = [String(req.reviewer.loginPhone8 || '').replace(/\D/g, '').slice(-8)];
    } else {
      const { loadVerifiedOwnerPhones } = require('../services/directPurchaseParticipation.service');
      phones = await loadVerifiedOwnerPhones(pool, { ownerPhone8: ownerP8, ownerReviewerId: req.reviewer.ownerReviewerId });
    }
    phones = phones.filter(p => /^\d{8}$/.test(p));
    // 남은 참여권 수(명의 합) — 화면이 주문 카드 수와 비교한다(카드 1건 = 참여권 1장 · Codex PR #1629).
    let credits = 0;
    for (const p8 of phones) {
      const st = await loadPopularCreditState(pool, p8);
      if (canUsePopularCredit(st)) credits += Math.max(0, Number(st.credits) || 0);
    }
    res.json({ ok: true, popular: true, gate: credits <= 0, credits, campaignId: camp.id, title: String(camp.title || ''), ...of });
  } catch (err) {
    logger.warn('[campaign/order-form-gate] 판정 실패(열어 둠): ' + err.message);
    res.json({ ok: true, gate: false, unknown: true, ...of });
  }
});

router.get('/my-repurchase-status', reviewerSessionMiddleware, applyLimiter, async (req, res, next) => {
  try {
    const ids = String(req.query.ids || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 100);
    if (!ids.length) return res.json({ ok: true, status: {} });
    const result = await _repurchaseStatusForSession(req, ids);
    if (result.error) return res.status(401).json(result.error);
    res.json({ ok: true, status: result.status });
  } catch (err) {
    next(err);
  }
});

/**
 * 로그인한 리뷰어의 명의별 참여 가능 상태 — `/my-repurchase-status` 와 함께 신청 고르기 목록(lockedAccounts · 결정 548)의 단일 출처.
 * @returns {Promise<{status: object} | {error: object}>} error = 401 응답 본문
 */
async function _repurchaseStatusForSession(req, ids) {
    // 전화번호 파라미터를 신원으로 믿지 않는다. 서명된 세션의 소유자 ID에서 본·타계정을 읽는다.
    const { rows } = await pool.query(
      'SELECT name, phone8, sub_accounts FROM reviewers WHERE id = $1 LIMIT 1',
      [req.reviewer.ownerReviewerId]
    );
    if (rows.length !== 1) return { error: { ok: false, code: 'REVIEWER_AUTH_INVALID', error: '리뷰어 정보를 찾을 수 없습니다.' } };
    const p8 = String(rows[0].phone8 || '').replace(/\D/g, '').slice(-8);
    if (p8.length !== 8) return { error: { ok: false, code: 'REVIEWER_AUTH_INVALID', error: '리뷰어 정보를 확인할 수 없습니다.' } };
    let subs = rows[0].sub_accounts;
    if (typeof subs === 'string') { try { subs = JSON.parse(subs); } catch (_) { subs = []; } }
    if (!Array.isArray(subs)) subs = [];
    const seen = new Set([p8]);
    const allAccounts = [{ phone8: p8, type: 'self', displayName: String(rows[0].name || '본계정') }];
    for (const sub of subs) {
      const subP8 = String((sub && sub.phone) || '').replace(/\D/g, '').slice(-8);
      const displayName = String((sub && sub.name) || '').trim();
      if (subP8.length !== 8 || !displayName || seen.has(subP8)) continue;
      seen.add(subP8);
      allAccounts.push({ phone8: subP8, type: 'sub', displayName });
    }
    // 본계정 로그인은 등록된 전체 명의를, 타계정 로그인은 그 로그인 명의만 후보로 구성한다.
    // 1인 1회 공고도 어느 명의로든 참여할 수 있으므로 같은 후보를 본다(2026-10-05, 결정 204).
    // 소유자 UUID/phone8로 증명되지 않은 타명의 이력은 조회하지 않고 unknown으로 표시한다.
    const loginP8 = String(req.reviewer.loginPhone8 || '').replace(/\D/g, '').slice(-8);
    // 같은 전화번호·다른 이름인 레거시 타계정은 seen 중복제거 때문에 self 행 하나로 접힌다.
    // sub 타입만 찾으면 이런 로그인은 상태가 통째로 비므로, 실제 로그인 phone8의 대표 행을 쓴다.
    const loginAccount = allAccounts.find(a => a.phone8 === loginP8);
    const loginScoped = req.reviewer.loginKind === 'sub';
    const historyAccounts = loginScoped
      ? (loginAccount ? [{ ...loginAccount,
          displayName: String(req.reviewer.loginName || loginAccount.displayName || '') }] : [])
      : allAccounts;
    if (!historyAccounts.length) return { status: {} };
    const { rows: campaignModes } = await pool.query(
      'SELECT id, multi_account_mode, repurchase_days FROM recruit_campaigns WHERE id = ANY($1::text[])', [ids]
    );
    const settingsByCampaign = new Map(campaignModes.map(row => [String(row.id), {
      multiAccountMode: row.multi_account_mode === true,
      repurchaseDays: repurchaseDays(row.repurchase_days),
    }]));
    const { checkRepurchaseStatusForAccounts } = require('../utils/repurchaseGuard');
    const map = await checkRepurchaseStatusForAccounts(pool, {
      campaignIds: ids, phone8List: historyAccounts.map(a => a.phone8), ownerPhone8: p8,
      ownerReviewerId: req.reviewer.ownerReviewerId,
    });
    const status = {};
    for (const cid of ids) {
      const setting = settingsByCampaign.get(cid);
      // 전역 킬스위치 또는 공고별 0일이면 apply 가드와 똑같이 안내 기능도 완전히 끈다.
      if (!setting || setting.repurchaseDays <= 0) continue;
      // 타계정으로 로그인한 세션에는 현재 로그인 명의만 사용 가능하다. profile/secure가 소유자의
      // 전체 명의를 돌려주는 기존 계약 때문에 화면에 형제 명의가 남더라도, 응답에서 login_only로
      // 명시해 누락 상태가 '참여 가능'으로 오인되지 않게 한다.
      const scopedAccounts = loginScoped
        ? allAccounts.map(a => a.phone8 === loginP8
          ? { ...a, displayName: String(req.reviewer.loginName || a.displayName || '') }
          : a)
        : historyAccounts;
      // ★ 2026-10-05: 1인 1회 공고도 어느 명의로든 참여할 수 있어 전 명의를 본다(종전엔 로그인 명의만).
      let states = scopedAccounts.map(a => ({
        ...a,
        ...(loginScoped && a.phone8 !== loginP8
          ? { status: 'login_only' }
          : (map.get(a.phone8)?.get(cid) || { status: a.type === 'self' ? 'ready' : 'unknown' })),
      }));
      // ★ 1인 1회 — 한 명의가 재참여 대기면 그 사람의 다른 명의도 같은 날까지 잠긴다(apply 게이트와 같은 판정).
      if (!setting.multiAccountMode) {
        const lockedOne = states.find(a => a.status === 'locked');
        if (lockedOne) {
          // unknown(신원 미확인 타명의)도 잠근다 — apply 게이트가 어차피 거절하므로 버튼만 열어두지 않는다.
          //   잠금 근거는 같은 소유자의 다른 명의라 타인 이력 누설이 아니다.
          states = states.map(a => (a.status === 'ready' || a.status === 'unknown')
            ? { ...a, status: 'locked', availableFrom: lockedOne.availableFrom, days: lockedOne.days, onePerPerson: true }
            : a);
        }
      }
      // unknown은 참여 이력 유무와 무관한 동일 응답이라 타번호의 최근 참여 여부를 누설하지 않는다.
      if (loginScoped || states.some(a => a.status === 'unknown' || map.get(a.phone8)?.has(cid))) {
        status[cid] = {
          accounts: states,
          readyAccounts: states.filter(a => a.status === 'ready').map(a => a.phone8),
        };
      }
    }
    return { status };
}

// 관리자 정적 경로는 반드시 '/:id'보다 앞에 둔다. 그렇지 않으면 Express가 'admin'을
// id로 해석해 목록·감사 API가 캠페인 상세 핸들러로 빠질 수 있다.
router.get('/admin/list', authMiddleware, adminOrMasterMiddleware, _adminCampaignList);

// GET /api/campaign/admin/popular-credit-audit — 인기상품 참여권 운영 집계(PII 미반환)
router.get('/admin/popular-credit-audit', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const evaluatedAt = new Date();
    // ★ 결정 241 — 리뷰어 판정(결정 238)과 같은 셈: 바로 구매도 일반/인기 참여로 센다.
    const matches = await loadPopularCreditMatches(pool, null, { evaluatedAt, includeDirectPurchases: true });
    const data = {
      total_popular_uses: matches.popularEvents.length,
      submitted_uses: matches.popularEvents.filter((event) => event.status === 'submitted').length,
      active_holds: matches.popularEvents.filter((event) => event.status === 'applied').length,
      pending_uses: matches.popularEvents.filter((event) => event.status === 'blog_pending').length,
      reconstructed_compliant: matches.matchedPopularIds.size,
      // ★ 결정 548 — 함께 신청의 「짝 일반 제출 전」 인기 자리는 아직 정상 상태라 확인 대상이 아니다.
      needs_review: matches.popularEvents.length - matches.matchedPopularIds.size - matches.pendingPairPopularIds.size,
    };
    res.json({ ok: true, data, scope: 'rolling_1_day_snapshot_based_current_state',
      note: '최근 1일 안의 일반 제출완료와 현재 유효 인기 사용건을 같은 FIFO 규칙으로 재구성한 집계입니다.',
      calculatedAt: evaluatedAt.toISOString() });
  } catch (err) { next(err); }
});

/** ★ 결정 389 — 공고 한 건의 「원본 오더 삭제됨」 값(`{ deletedAt }` · 없으면 null).
 *  sod = trackB.sourceOrderDeletedMap() 결과(홈 작업 목록과 같은 맵 — 사본 금지). ok:false(조회 실패) = null = 표시 없음.
 *  ★★ 부르는 곳 = 관리자 목록(_adminCampaignList)과 상세의 관리자 갈래뿐. 공개·리뷰어·업체 응답에 싣지 않는다(완화 금지). */
function _sourceOrderDeletedFor(sod, row) {
  if (!sod || sod.ok !== true || !row) return null;
  try {
    return require('../services/trackB.service').sourceOrderDeletedForTab(sod.map, row.linked_sheet_id, row.linked_tab_name, row.linked_tab_gid);
  } catch (_) { return null; }
}
// GET /api/campaign/:id — 캠페인 상세
//   ★ M1 보안: SELECT * 무인증 반환 제거. admin/master JWT면 전체(관리자 수정 모달 호환),
//     그 외에는 공개 화이트리스트(레거시/참여형 분기)만.
/**
 * ★★ 결정 438(영수증리뷰 6a · Q4 ①+②) — 참여가 확정된 **뒤**(COMMIT 뒤) 남은 영수증이 0 이면 담당자 알림 한 건을 연다.
 *   ★ **이미 쥔 연결(client)로** 두 줄만 읽고 쓴다 — 두 번째 연결을 빌리지 않는다(DB_POOL_MAX=1 에서도 끝남 · 연결을 쥔 채 다른 연결을 기다리지 않는 가드와 같은 규율).
 *   ★ **실패는 삼킨다**(경고만 · fail-open 부가 신호) — 알림 쓰기 실패가 이미 확정된 참여를 되돌리거나 응답을 바꾸면 안 된다. 신청 트랜잭션 **안**에서는 쓰지 않는다(그 안의 실패는 참여를 되돌린다).
 *   남은 수 = freeCountsForTab 단일 출처. 열린 알림 하나는 부분 유일 색인이 지킨다 → 같은 공고가 다시 0이 돼도 한 건 · 동시에 마지막 두 장이 나가도 한 건.
 */
async function _receiptOutAfterApply(client, camp, campaignId) {
  try {
    const left = await receiptPoolSvc.freeCountsForTab(client, camp.linked_sheet_id, camp.linked_tab_name);
    if (left && left.free === 0) await require('../services/campaignOptionPause.service').openReceiptOutAlert(campaignId, { pool: client });
  } catch (e) {
    logger.warn(`[campaign/apply] 영수증 다 나감 알림 실패(무시 — 참여는 이미 확정): ${(e && e.message) || e}`);
  }
}

async function getCampaignDetail(req, res, next) {
  try {
    const { id } = req.params;
    const _d = _decodeReq(req);
    // ★ 결정 571 — 공개 보기만 공유 읽기를 탄다. 관리자·공고수정 토큰은 늘 풀에서 바로 읽는다(방금 저장한 값).
    const db = ((_d && _d.via === 'reviewer_campaign') || _isAdminReq(req)) ? pool : publicRead;
    const { rows } = await db.query('SELECT * FROM recruit_campaigns WHERE id = $1', [id]);
    if (rows.length === 0) return res.status(404).json({ ok: false, error: '캠페인을 찾을 수 없습니다.' });
    if (_d && _d.via === 'reviewer_campaign') {
      // 리뷰어앱 공고수정 스코프 토큰 = 프리필 필요 필드만(민감/구조필드 미노출, 레드팀 #4)
      return res.json({ ok: true, data: _scopedEditorView(rows[0]) });
    }
    const isAdminDetail = _isAdminReq(req);
    if (isAdminDetail) {
      // 이 뒤의 옵션·구간·작업보드 추가 조회가 실패해도, 이미 검증된 관리자 상세 요청이라는
      // 사실을 오류 미들웨어에 전달한다. HTTP 입력으로 만들 수 없는 서버 전용 own-property다.
      Object.defineProperty(req, '_trustedCampaignAdminError', { value: true, enumerable: false });
      // 관리자: 전체 행 + 편집용 원본 옵션 목록(프리필) + 리뷰비 구간(082)
      const options = await _loadOptionsRaw(pool, id);
      const feeSchedules = await _loadFeeSchedules(pool, id);
      // 표시명은 탭 설정에만 저장한다. 공고 행에 중복 저장하면 실제 상품명과 역할이 섞인다.
      let workboardDisplayName = '';
      if (rows[0].linked_sheet_id && rows[0].linked_tab_name) {
        try {
          const { rows: tabRows } = await pool.query(
            `SELECT COALESCE(workboard_display_name, '') AS name
               FROM tab_configs WHERE sheet_id=$1 AND tab_name=$2 LIMIT 1`,
            [rows[0].linked_sheet_id, rows[0].linked_tab_name]
          );
          workboardDisplayName = String((tabRows[0] && tabRows[0].name) || '');
        } catch (e) {
          logger.warn(`[campaign] 작업보드 표시명 조회 실패 camp=${id}: ${e.message}`);
        }
      }
      /* ★★ 혼합 조합 프리필 보완(2026-08-21) — `review_type_mix`(106)는 2026-08-20 에 생긴
         컬럼이고 **백필이 없다**. 그 전에 발행된 혼합 공고는 조합이 통째로 빈 배열이라
         수정 화면이 전부 0 으로 열리고, 혼합 저장 검증(두 유형 이상)에 막혀 손댈 수가 없다.
         → **연결 작업오더에 조합이 실려 있으면 그 값을 프리필 재료로 함께 내려준다.**
         ★ 저장값(`review_type_mix`)은 **덮지 않는다** — 별도 필드로 주고 화면이 "작업오더에서
           불러왔다"고 말한 뒤 사람이 저장할 때 반영된다(조용한 자동 적용 금지).
         ★ 공고에 이미 조합이 있으면 조회하지 않는다(공고가 언제나 이긴다).
         ★ fail-soft — 못 읽어도 수정 모달은 그대로 열린다. */
       let orderReviewTypeMix = null;
       let orderInflowType = null;
       // 7번: 발행 뒤 수정된 안내성 값은 공고 저장값이 비어 있을 때만 화면에 제안한다.
       // work_detail에 섞어 넣지 않는다. 저장 전에는 여전히 작업오더가 근거이고, 사람이
       // 확인해 저장한 뒤에만 공고의 값이 된다.
       let orderCampaignContent = null;
      /* ★ 연결 작업오더의 **시작일** — 대조 전용(저장값을 덮지 않는다).
         발행은 스냅샷이라 발행 뒤 오더 시작일이 바뀌어도 공고는 따라가지 않는데,
         그 사실을 확인할 창구가 어디에도 없었다(2026-08-21 신고: 오더 8/19 · 공고 8/12).
         ★ 시작일은 **저장값이 항상 있어** 유입방식·혼합 조합처럼 blank-only 폴백이 성립하지
           않는다 → 값을 바꾸지 않고 화면이 "다르다"고 말하기만 한다. */
      let orderStartDate = null;
      /* ★★ 차수 원장(095)이 있으면 **총모집 전송값을 서버가 무시한다**(`roundsLockRecruitTotal`).
         종전에는 그 사실을 저장한 **뒤**에야(`recruitTotalLocked` → 잠깐 뜨는 안내) 알 수 있어
         "총인원을 200 으로 고쳐 저장했는데 다시 열면 비어 있다"가 원인 불명으로 보였다
         (2026-08-21 신고). → 수정 모달이 **열 때부터** 그 사실을 말하고 칸을 잠그도록 재료를 준다.
         ★ 조회 실패·095 미적용 = **null(모름)** — 화면이 "잠금 없음"으로 꾸미지 않는다. */
      let roundsLock = null;
      /* ★ 결정 414 — 예약 공고 수정 창의 보기 전용 예약 안내(결정 409 카드). 재료 = 아래 **같은 한 번의 연결 오더 조회**(사본 조회 금지)를
         bookingCalendar.bookingSpecForScreen(작업오더 목록 프리필과 같은 함수)으로 바꾼 것. 예약 공고가 아니거나 못 읽으면 칸 없음 →
         화면은 「불러오지 못했습니다」라고 말한다(빈 카드로 꾸미지 않음). */
      let bookingSpec;
      /* ★ 결정 438 — 영수증 공고 수정 창의 보기 전용 매장 안내(결정 434 「수정으로 열면 불러오지 못했다」 해소). 재료 = 같은 한 번의 연결 오더 조회(조회 순증 0) →
         receiptPool.receiptSpecForScreen(작업오더 목록 프리필과 같은 함수 · 영수증 **파일 번호 없음** — 장수만). 영수증 공고가 아니거나 못 읽으면 칸 없음(화면은 「불러오지 못했습니다」). */
      let receiptSpec;
      let orderInfo = null;   // 연결 리뷰오더 안내(보기 전용) — 없음·조회 실패 = null(화면은 「연결된 리뷰오더 없음」)
      try {
        const { rows: _rr } = await pool.query(
          `SELECT COUNT(*)::int AS n, COALESCE(SUM(slot_count), 0)::int AS total
             FROM campaign_rounds WHERE campaign_id = $1`, [id]);
        const _n = Number(_rr[0] && _rr[0].n) || 0;
        roundsLock = { locked: _n > 0, count: _n, total: Number(_rr[0] && _rr[0].total) || 0 };
      } catch (_) { /* 095 미적용·조회 실패 = 모름(null) */ }
      try {
        const cur = normalizeReviewTypeMix(rows[0].review_type_mix);
        const needMix = normalizeReviewType(rows[0].review_type) === 'mixed' && !(cur.mix || []).length;
        /* ★★ 유입방식은 리뷰어 화면(work-detail)이 **이미** 작업오더로 폴백하는데(_lookupInflowType)
           수정 모달만 저장값(work_detail.inflowType)만 봤다 → 값이 없으면 무조건 '링크유입'으로
           열리고, 그대로 저장하면 그 link 가 굳어 **리뷰어 화면의 폴백을 이긴다**
           (가이드유입 공고에 [상품 페이지 열기]가 노출 = 유입가이드 무력화). 모달도 같은 값을 보게 한다. */
        const needInflow = !_savedInflowType(rows[0].work_detail);
        // ★ 조회는 **한 번** — 모든 값을 같은 오더에서 가져온다(같은 근거·쿼리 순증 0).
        //   시작일은 늘 필요해 조건 없이 조회한다(모달 열 때 1회 — 목록이 아니다).
        const { linkedWorkOrderForCampaign } = require('../services/linkedRecruitQuota.service');
        const wo = await linkedWorkOrderForCampaign(rows[0], [
          'review_type_mix', 'inflow_type', 'start_date',
          'product_url', 'review_guide', 'special_notes', 'inflow_guide', 'guide_images',
          // 공고 창 시안 3차(결정 275): 「리뷰오더 고유 항목」 보기 전용 · 연결 표시줄 재료(읽기만)
          'id', 'title', 'manager_name', 'work_manager', 'product_distribution_mode', 'source_review_order_id', 'bidir_state',
          'product_options_json',   // 결정 277: 상품 메인 주소를 아직 모르는 줄(198 이전)의 카드에 오더 쪽 주소를 보여 준다(보기만)
          'work_kind', 'workboard_schema_version', 'recruit_count', 'pay_amount',   // 결정 414: 예약 안내 재료(bookingSpecFromWorkOrder 가 읽는 칸)
        ]);
        if (wo && wo.id) {
          orderInfo = {
            workOrderId: String(wo.id), title: String(wo.title || ''), sourceReviewOrderId: String(wo.source_review_order_id || ''),
            manager: String(wo.manager_name || wo.work_manager || ''), distribution: String(wo.product_distribution_mode || ''),
            linked: String(wo.bidir_state || '') === 'on', syncedAt: null,
            productUrls: (() => {   // 상품 이름 → 오더의 상품 메인 주소(못 읽으면 빈 목록)
              const out = {};
              try {
                const arr = JSON.parse(wo.product_options_json || '[]');
                if (Array.isArray(arr)) for (const p of arr) {
                  const n = String((p && p.name) || '').replace(/\|/g, '').trim();
                  const u = String((p && (p.url || p.product_url)) || '').trim();
                  if (n && u && !out[n]) out[n] = u;
                }
              } catch (_) { /* 모름 = 빈 목록 */ }
              return out;
            })(),
          };
        }
        if (needMix) {
          const woMix = normalizeReviewTypeMix(wo && wo.review_type_mix);
          if ((woMix.mix || []).length) orderReviewTypeMix = woMix.mix;
        }
        if (needInflow) {
          const v = String((wo && wo.inflow_type) || '');
          if (v === 'guide' || v === 'link') orderInflowType = v;
        }
        /* ★ 화면이 `(c.start_date||'').slice(0,10)` 로 읽는 것과 **같은 변환**을 쓴다 —
           양쪽을 다른 방식으로 자르면 같은 날짜가 다르게 보인다. */
        if (wo && wo.start_date) {
          const iso = new Date(wo.start_date).toISOString().slice(0, 10);
          if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) orderStartDate = iso;
        }
        if (wo) {
          orderCampaignContent = {
            productUrl: String(wo.product_url || ''),
            reviewGuide: String(wo.review_guide || ''),
            specialNotes: String(wo.special_notes || ''),
            inflowGuide: String(wo.inflow_guide || ''),
            guideImages: wo.guide_images || null,
            inflowType: String(wo.inflow_type || ''),
          };
        }
        // 결정 414 — 예약 공고만 · 못 읽으면 칸 없음(위 값들은 그대로 실린다)
        if (wo && isBookingKind(rows[0].work_kind)) {
          try { bookingSpec = require('../utils/bookingCalendar').bookingSpecForScreen(wo); }
          catch (e) { logger.warn(`[campaign/detail] 예약 안내 변환 실패(카드는 못 읽었다고 표시) camp=${id}: ${e.message}`); }
        }
        if (wo && require('../utils/workKind').isReceiptKind(wo.work_kind)) {
          try { receiptSpec = require('../utils/receiptPool').receiptSpecForScreen(wo); }
          catch (e) { logger.warn(`[campaign/detail] 영수증 안내 변환 실패(카드는 못 읽었다고 표시) camp=${id}: ${e.message}`); }
          /* ★★ 결정 459 — 영수증 사진 칸 재료(파일 번호 없음): items = [{no, taken}](빠진 영수증 제외) · admin_edit = 붙이기·빼기 열림 판정(서버가 정한다 — 화면은 판정 사본을 갖지 않는다).
             items 조회 실패 = 칸 없음(화면은 「확인 못 함」 · 반영 잠금) · 판정 실패 = 닫힘(fail-closed). 영수증 공고만(다른 종류 응답 바이트 불변). */
          if (receiptSpec) {
            try {
              const rps = require('../services/receiptPool.service'), rcp = require('../utils/receiptPool');
              const items = await rps.receiptItemsForWorkOrder(pool, wo.id);
              let gate = { ok: false, code: 'receipt_admin_edit_off', reason: 'switch_unknown', error: rcp.RECEIPT_ADMIN_MESSAGES.switch_off };
              try {
                const sw = await require('../utils/bidirSwitch').readBidirSwitch(pool);
                const full = (await pool.query('SELECT * FROM work_orders WHERE id = $1', [wo.id])).rows[0];
                gate = rcp.receiptAdminEditGate({ wo: full, sw, accepted: !!(items && items.length), role: req.admin && req.admin.role });
              } catch (e) { logger.warn(`[campaign/detail] 영수증 붙이기·빼기 열림 판정 실패(닫힘) camp=${id}: ${e.message}`); }
              receiptSpec = { ...receiptSpec, ...(items ? { items } : {}), admin_edit: gate.ok ? { ok: true } : { ok: false, reason: gate.reason, message: gate.error } };
              /* ★ 결정 485(Q6) — 참여 일정은 이 창에서 **보기만**: 일정(receiptSpecForScreen 이 이미 실음)에 서버 한국 오늘 + 오늘·지난 날 참여 수를 더한다(읽기 전용 달력 재료).
                 참여 수를 못 읽으면 칸을 싣지 않는다(화면은 건수만 보인다 — 모른다를 0 으로 꾸미지 않음). 고치는 입구는 이 응답 어디에도 없다. */
              try {
                const woFull = (await pool.query('SELECT id, product_options_json FROM work_orders WHERE id = $1', [wo.id])).rows[0];
                const ss = woFull ? await rps.scheduleSnapshotForWorkOrder(pool, woFull) : null;
                /* ★ 결정 538 — 모자란 건수 이어받기 칸(schedule_carry·schedule_total·schedule_left)도 같은 스냅숏이 계산한 값 그대로 싣는다(여기서 다시 계산하지 않는다 — 사본 0). 못 읽으면·꺼져 있으면 칸 없음. */
                if (ss && ss.schedule && ss.schedule.length && ss.schedule_taken) receiptSpec = { ...receiptSpec, schedule_today: ss.schedule_today, schedule_taken: ss.schedule_taken,
                  ...(ss.schedule_carry ? { schedule_carry: ss.schedule_carry, schedule_total: ss.schedule_total, schedule_left: ss.schedule_left } : {}) };
              } catch (e) { logger.warn(`[campaign/detail] 영수증 일정 참여 수 읽기 실패(건수만 보임) camp=${id}: ${e.message}`); }
            } catch (e) { logger.warn(`[campaign/detail] 영수증 사진 칸 재료 실패(칸 없음) camp=${id}: ${e.message}`); }
          }
        }
      } catch (e) {
        logger.warn(`[campaign] 작업오더 프리필(혼합 조합·유입방식·시작일·안내값) 실패 camp=${id}: ${e.message}`);
      }
      /* ★ 양방향 4단계-2: 연결 공고면 창을 연 시점의 공유 버전을 함께 준다 — 저장 때 그대로 돌려보내야(bidir_base_sync_version)
         창을 연 뒤 인트라넷이 고친 칸을 옛 화면 값으로 덮지 않는다. 연결 판정 실패 = 없음(종전 화면 그대로). */
      let bidir = null;
      try {
        const link = await require('../services/campaignSharedSave.service').findBidirLink(pool, id);
        if (link) bidir = { linked: true, sync_version: Number(link.wo.sync_version) || 0, work_order_id: link.wo.id };
      } catch (e) { logger.warn(`[campaign/detail] 양방향 연결 확인 실패(없음으로): ${e.message}`); }
      /* ★ 결정 514 — 보관된 동시진행 공고: 글만 고칠 수 있고, 연결 오더가 맞으면 글이 오더·인트라넷에도 간다. 창은 이 표시로 안내 줄을 고르고
         연결이면 sync_version 을 저장 때 돌려보낸다(창을 연 뒤 인트라넷이 고친 글을 덮지 않게). 판정 실패 = 없음(종전 화면). */
      let archivedGuide = null;
      if (!bidir) {
        try { archivedGuide = await require('../services/archivedDualGuide.service').describeForEditor(pool, rows[0]); }
        catch (e) { logger.warn(`[campaign/detail] 보관 동시진행 공고 판정 실패(없음으로) camp=${id}: ${e.message}`); }
      }
      // 「마지막 맞춤」 시각 — 공유 저장 기록의 마지막(연결 공고만 · 조회 실패 = 표시 안 함)
      if (orderInfo && bidir && orderInfo.workOrderId === String(bidir.work_order_id)) {
        try {
          const { rows: _sn } = await pool.query('SELECT MAX(created_at) AS at FROM work_order_shared_snapshots WHERE work_order_id = $1', [orderInfo.workOrderId]);
          orderInfo.syncedAt = _sn[0] && _sn[0].at ? new Date(_sn[0].at).toISOString() : null;
        } catch (_) { /* 표시만 생략 */ }
      }
      /* ★ 결정 389: 「원본 오더 삭제됨」 — 홈 작업 목록과 같은 판정(sourceOrderDeletedMap · 결정 254)을 공고의 연결 작업 좌표로 찾는다.
         ★★ 이 관리자 갈래 안에서만 싣는다 — 같은 함수가 로그인 없는 리뷰어 공고 상세(`router.get('/:id')`)도 그린다(레드 4 · 완화 금지).
         값은 { deletedAt } 하나 — 지운 직원 이름은 싣지 않는다. 조회 실패 = 칸 없음(화면은 표시 없이 그대로 열린다). */
      let sourceOrderDeleted = null;
      try { sourceOrderDeleted = _sourceOrderDeletedFor(await require('../services/trackB.service').sourceOrderDeletedMap(), rows[0]); }
      catch (e) { logger.warn(`[campaign/detail] 원본 오더 삭제됨 확인 실패(표시 없이 계속) camp=${id}: ${e.message}`); }
      return res.json({
        ok: true,
        data: { ...rows[0], repurchase_days: repurchaseDays(rows[0].repurchase_days), workboard_display_name: workboardDisplayName },
        options, feeSchedules, orderReviewTypeMix, orderInflowType, orderStartDate, orderCampaignContent, roundsLock,
        unitInflow: 1,   // ★ 결정 333 2단계 — 연결 공고 저장에서 카드 유입방식을 리뷰오더로 옮긴다(화면이 카드 선택을 보일지 이 표시로 정한다)
        ...(bidir ? { bidir } : {}),
        ...(archivedGuide ? { archivedGuide } : {}),
        ...(orderInfo ? { orderInfo } : {}),
        ...(sourceOrderDeleted ? { sourceOrderDeleted } : {}),
        ...(bookingSpec ? { bookingSpec } : {}),
        ...(receiptSpec ? { receiptSpec } : {}),
      });
    }
    const now = new Date();
    const row = rows[0];
    const countsMap = row.participation_mode ? await fetchCampaignCounts(db, [id], now) : null;
    const schedMap = row.participation_mode ? await deriveSchedules(db, tabsOfCampaigns([row]), now) : null;
    const detailCounts = row.participation_mode
      ? await _withFreshTableTodayFilled(db, row, countsMap && countsMap.get(id), now)
      : null;
    const view = _publicView(row, detailCounts, now, schedMap && scheduleFor(schedMap, row));
    if (row.participation_mode) view.holdChain = require('../services/campaignHoldChain.service').chainEligibleCampaign(row);   // ★ 결정 356
    _applyCurrentFee(view, await _loadFeeSchedules(db, id), now);   // ★ 082: 오늘 구간 리뷰비
    // ★ D안 ①: 참여 전 상세에도 현금영수증 대상 여부(불리언만 — 상세 안내는 참여 후 work-detail)
    const _crm = await _cashReceiptFlags([row], db);
    if (_crm) view.cashReceiptRequired = _crm.get(id) === true;
    if (row.participation_mode) {
      // 옵션명+잔여만 공개(금액 등 상세는 참여 후 work-detail에서)
      // ★ 목록과 같은 규칙 — 살아있는 옵션 0이면 옵션 구조 미노출(옵션 없는 공고로 보인다).
      const opts = await _loadOptionViews(db, id, view, now);
      if (liveOptions(opts).length) {
        view.options = opts.map(_publicOptionView);
        _applySequentialDisplay(view, opts);   // ★ 결정 214
        // ★ 늘 싣는다(날짜 없으면 null) — 화면은 「키 없음」을 옛 서버로 읽는다.
        view.optionReopensOn = _optionReopensOn(row, detailCounts, now, schedMap && scheduleFor(schedMap, row));
      }
      // ★ 결정 289 ③-나: 개수별 남은 자리(금액 없이 — 결정 041). 보기 전용 — 실패해도 공고는 연다
      //   (참여 때 서버가 같은 잠금 안에서 다시 판정하고, 개수가 필요하면 그 응답으로 개수 창을 띄운다).
      try {
        const tv = await campaignQtyTiers.viewsForCampaign(db, id, (view.options || []).map(o => o.optKey));
        if (tv) {
          for (const o of view.options || []) { const v = tv.byOpt[o.optKey]; if (v && v.length) o.qtyTiers = v.map(_publicTierView); }
          if (!view.options && tv.campaign && tv.campaign.length) view.qtyTiers = tv.campaign.map(_publicTierView);
        }
      } catch (e) { logger.warn(`[campaign/detail] 구매수량 단계 보기 실패(참여 때 다시 판정) camp=${id}: ${e.message}`); }
      /* ★ 결정 409 — 네이버예약리뷰: 매장 안내(작업오더 계약 단일 출처) + 날짜별 남은 자리(내일부터 고를 수 있음).
           예약 탭이 아니면 키 없음(종전 응답 그대로). 조회 실패 = 키 없음 — 화면은 예약 공고인데 이 값이 없으면 참여를 막는다(fail-closed). */
      try {
        const bk = await bookingSlots.bookingPublicView(db, row, now);
        if (bk) view.booking = bk;
      } catch (e) { logger.warn(`[campaign/detail] 예약 안내 조회 실패(참여 화면이 막는다) camp=${id}: ${e.message}`); }
      /* ★ 결정 434 — 영수증리뷰: 매장 이름·주소·리뷰 기한 + 남은 영수증(참여 전). 네이버 플레이스 주소·영수증 사진은 참여 후에만(041).
           영수증 탭이 아니면 키 없음. 조회 실패 = 키 없음 — 화면은 영수증 공고인데 이 값이 없으면 참여를 막는다(fail-closed). */
      try {
        const rc = await receiptPoolSvc.receiptPublicView(db, row);
        if (rc) view.receipt = rc;
      } catch (e) { logger.warn(`[campaign/detail] 영수증리뷰 안내 조회 실패(참여 화면이 막는다) camp=${id}: ${e.message}`); }
      /* ★ 결정 548 — 함께 신청 가능 여부(불리언만). 스위치·인기·열림·자격이 모두 맞을 때만 키를 싣는다. 판정 실패 = 키 없음. */
      try {
        if (campaignPair.pairEnabledFor(id) && row.is_popular === true && view.state === 'open'
            && !(await campaignPair.judgeCampaign(db, row, { now, ttlMin: campaignPair.pairTtlMin(row) }))) {
          view.pairAvailable = true;
        }
      } catch (e) { logger.warn(`[campaign/detail] 함께 신청 판정 실패(안내 생략) camp=${id}: ${e.message}`); }
    }
    res.json({ ok: true, data: view, serverNow: now.toISOString() });
  } catch (err) {
    next(err);
  }
}

// 관리자 수정 모달은 /admin 네임스페이스를 사용한다. 기존 상세 핸들러를
// 재사용해 공개 뷰로 축약되지 않으면서도 Track B와 동일한 프리필 응답을 유지한다.
router.get('/admin/:id', authMiddleware, adminOrMasterMiddleware, getCampaignDetail);

/* ★★★ 결정 459 — 관리자 공고 수정 창의 영수증 사진 칸(붙이기·빼기·보기). 새 판정·실행은 만들지 않는다 — 반영은 order.routes 의 핸들러를 **이름으로** 부른다(결정 444 실행부 하나).
   · POST /admin/:id/receipts      — [영수증 반영]. 본문 { append:[{file_id}], remove:[영수증 번호], base_sync_version, op_id }. admin·master 만(staff 불가 · 사진 올리기는 기존 비공개 통로가 직원도 허용).
   · GET  /admin/:id/receipt-image?no=N — 썸네일. **번호(pool_seq)로 가리킨다 — 파일 번호가 주소·응답에 나오지 않는다**. 공개 주소 금지(결정 420): 헤더 인증 + private, no-store.
     그 공고의 연결 오더 영수증 묶음 안의 번호만(목록 밖·빠진 영수증 = 404 · 조회 실패 = 503 · 드라이브 읽기 0). */
router.post('/admin/:id/receipts', authMiddleware, adminOrMasterMiddleware, (req, res, next) => {
  const h = require('./order.routes').handlers && require('./order.routes').handlers.orderAdminReceiptEdit;
  if (typeof h !== 'function') return res.status(503).json({ ok: false, code: 'receipt_admin_unavailable', error: '영수증 반영 기능을 쓸 수 없어요. 잠시 뒤 다시 시도해 주세요.' });
  return h(req, res, next);
});
_handlers.adminReceiptEdit = lastRouteHandler(router);   // Track B 프록시가 이 이름으로 부른다(결정 270 · 459)
router.get('/admin/:id/receipt-image', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const no = /^\d{1,6}$/.test(String(req.query.no || '')) ? Number(req.query.no) : 0;
    if (!no) return res.status(400).json({ ok: false, error: '영수증 번호가 필요해요.' });
    const campaignId = String(req.params.id || '').trim();
    const m = await require('../services/linkedRecruitQuota.service').linkedWorkOrdersForCampaigns(pool, [campaignId], ['id', 'work_kind']);
    const wo = m.get(campaignId);
    if (!wo || !require('../utils/workKind').isReceiptKind(wo.work_kind)) return res.status(404).send('not found');
    let fileId = null;
    try {
      const { rows } = await pool.query(`SELECT file_id FROM receipt_pool WHERE work_order_id = $1 AND pool_seq = $2 AND status = 'open' LIMIT 1`, [String(wo.id), no]);
      fileId = rows[0] ? String(rows[0].file_id) : null;
    } catch (e) {
      logger.warn(`[campaign/receipt-image] 영수증 번호 조회 실패 — 내주지 않음(fail-closed): ${e.message}`);
      return res.status(503).json({ ok: false, error: '잠시 뒤 다시 시도해 주세요.' });
    }
    if (!fileId) return res.status(404).send('not found');
    return require('../services/receiptPool.service').sendReceiptImage(res, fileId);
  } catch (err) { next(err); }
});
_handlers.adminReceiptImage = lastRouteHandler(router);   // Track B 프록시가 이 이름으로 부른다(결정 270 · 459)

/* ═══ 결정 548 — 함께 신청(인기상품 + 일반상품) ═══
   ★ 라우트 등록 순서: '/pair/options' 는 GET '/:id' 앞, '/pair/apply' 는 POST '/:id/apply' 앞(뒤에 두면 'pair' 를 id 로 삼킨다).
   ★ 판정은 services/campaignPair.service 하나 · 신청 문은 _applyParticipation 을 두 번(문 사본 0). */
const _PAIR_MSG = {
  off: '지금은 함께 신청을 받지 않아요.',
  not_popular: '인기 상품 공고가 아니에요.',
  not_open: '지금은 신청할 수 없는 공고예요.',
  closing: '마감이 가까워 함께 신청할 수 없어요.',
  unsupported: '함께 신청할 수 없는 공고예요.',
};

const _minLeft = (...values) => {
  const known = values.filter(v => v !== null && v !== undefined);
  return known.length ? Math.max(0, Math.min(...known)) : null;
};

/** 공고 오늘 남은 자리 — 카드와 같은 재료(오늘 정원·총원). 무제한이면 null. */
function _pairLeft(row, counts, view, schedule) {
  const usage = totalQuotaUsage(row, counts, schedule);
  return _minLeft(view.dailyQuota > 0 ? view.dailyQuota - view.todayCount : null, usage.cap > 0 ? usage.cap - usage.used : null);
}

/** 고르기 목록 재료 — 상태·리뷰비·선택지·남은 자리를 `/list` 와 같은 함수로 만든다(새 판정 0). */
async function _pairViews(rows, now) {
  const ids = rows.map(r => r.id);
  const countsMap = await fetchCampaignCounts(pool, ids, now);
  const optionsMap = await _fetchOptionsForCampaigns(pool, ids, now);
  const feeMap = await _fetchFeeSchedulesFor(pool, ids);
  let filledMap = null;
  try {
    const { todayFilledMap, KEY: _fKey } = require('../services/tabFilled.service');
    const _fr = await todayFilledMap(pool, rows
      .filter(r => r.linked_sheet_id && r.linked_tab_name)
      .map(r => ({ sheetId: r.linked_sheet_id, tabName: r.linked_tab_name })), now);
    if (_fr.ok) filledMap = { map: _fr.map, key: _fKey };
  } catch (e) {
    logger.warn(`[campaign/pair] 표 기준 집계 실패 — 공고 기준으로: ${e.message}`);
  }
  const schedMap = await deriveSchedules(pool, tabsOfCampaigns(rows), now);
  const grouped = _groupedTableTodayCounts(rows, countsMap, filledMap, now, schedMap);
  return new Map(rows.map(r => {
    const counts = grouped.get(r.id) || countsMap.get(r.id);
    const schedule = scheduleFor(schedMap, r);
    const view = _publicView(r, counts, now, schedule);
    _applyCurrentFee(view, feeMap && feeMap.get(r.id), now);
    let optViews = [];
    let live = [];
    const opts = optionsMap && optionsMap.get(r.id);
    if (opts && opts.length) {
      const cntMap = new Map(opts.map(o => [o.row.opt_key, o.cnt]));
      if (opts[0].qnaToday) cntMap.qnaToday = opts[0].qnaToday;
      optViews = computeOptionViews(opts.map(o => o.row), cntMap, view,
        { sequential: (opts.find(o => o.sequential) || {}).sequential || false });
      live = liveOptions(optViews);
      if (live.length) _applySequentialDisplay(view, optViews);
    }
    return [r.id, { row: r, view, hasOptions: live.length > 0, selectable: live.filter(v => v.selectable), left: _pairLeft(r, counts, view, schedule) }];
  }));
}

/** 지금 고를 수 있는가 — 상태 open + (선택지 공고면) 고를 수 있는 선택지 1개 이상. */
const _pairOpen = (info) => !!info && info.view.state === 'open' && (!info.hasOptions || info.selectable.length > 0);

function _pairCard(info) {
  const { row, view, selectable, left } = info;
  const amounts = campaignPair.amountsOf(row, selectable);
  return {
    id: row.id,
    name: view.title,
    channel: (view.channel === '직접입력' ? view.channel_custom : view.channel) || '',
    ...amounts,
    options: amounts.options.map((o, i) => ({ ...o, left: _minLeft(selectable[i].todayRemaining, left) })),
    left,
  };
}

router.get('/pair/options', reviewerSessionMiddleware, detailLimiter, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const popularId = String(req.query.popularId || '').trim();
    const no = (reason) => res.json({ ok: true, available: false, reason });
    if (!campaignPair.pairEnabledFor(popularId)) return no('off');
    const now = new Date();
    const { rows: found } = await pool.query('SELECT * FROM recruit_campaigns WHERE id = $1', [popularId]);
    const popular = found[0];
    if (!popular) return no('not_open');
    if (popular.is_popular !== true) return no('not_popular');
    const ttlMin = campaignPair.pairTtlMin(popular);
    const popularReason = await campaignPair.judgeCampaign(pool, popular, { now, ttlMin });
    if (popularReason) return no(popularReason);

    const { rows } = await pool.query(
      `SELECT * FROM recruit_campaigns
        WHERE participation_mode IS TRUE AND status = 'active' AND archived_at IS NULL
        ORDER BY created_at DESC`);
    const views = await _pairViews(rows, now);
    const popularInfo = views.get(popular.id);
    if (!_pairOpen(popularInfo)) return no('not_open');

    const items = [];
    for (const row of rows) {
      const info = views.get(row.id);
      if (campaignPair.pairRuleReason(popular, row) || !_pairOpen(info)) continue;
      if (await campaignPair.judgeCampaign(pool, row, { now, ttlMin })) continue;
      const card = _pairCard(info);
      items.push({
        id: card.id, name: card.name, channel: card.channel,
        ...(info.view.thumbnail_url ? { thumb: info.view.thumbnail_url } : {}),
        reviewFee: Number(info.view.review_fee) || 0,
        amount: card.amount, amountMin: card.amountMin, amountMax: card.amountMax,
        options: card.options, left: card.left, lockedAccounts: [],
      });
    }
    // 지금 참여할 수 없는 명의 — 카드 안내와 같은 판정. 조회 실패는 빈 배열(신청 때 서버가 다시 본다).
    if (items.length) {
      try {
        const result = await _repurchaseStatusForSession(req, items.map(x => x.id));
        for (const item of items) {
          const accounts = (result.status && result.status[item.id] && result.status[item.id].accounts) || [];
          item.lockedAccounts = accounts.filter(a => a.status !== 'ready' && a.status !== 'unknown').map(a => a.phone8);
        }
      } catch (e) {
        logger.warn(`[campaign/pair] 명의별 참여 가능 조회 실패(빈 목록): ${e.message}`);
      }
    }
    const p = _pairCard(popularInfo);
    return res.json({ ok: true, available: true, ttlMin,
      popular: { id: p.id, name: p.name, channel: p.channel, amount: p.amount, options: p.options, left: p.left },
      items });
  } catch (err) {
    next(err);
  }
});

/* 두 번의 신청을 한 트랜잭션으로 묶는 연결 — BEGIN/COMMIT/ROLLBACK(그 글자 그대로)과 release 만 삼킨다.
   SAVEPOINT·ROLLBACK TO SAVEPOINT 는 그대로 지나간다. */
function _pairTxClient(client) {
  const skip = { rows: [], rowCount: 0 };
  return {
    query: (sql, params) => (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK' ? Promise.resolve(skip) : client.query(sql, params)),
    release() {},
  };
}

/** `_applyParticipation` 을 바깥 트랜잭션 안에서 한 번 돌리고 응답을 받아 온다(오류는 던진다). */
async function _applyInPairTx(req, body, camp, inj) {
  const out = { statusCode: 200, body: null };
  const res = {
    status(code) { out.statusCode = code; return res; },
    json(payload) { out.body = payload; return res; },
  };
  let failure = null;
  await _applyParticipation({ body, headers: req.headers, reviewer: req.reviewer }, res, (e) => { failure = e; }, camp, inj);
  if (failure) throw failure;
  out.ok = out.statusCode === 200 && !!(out.body && out.body.ok);
  return out;
}

router.post('/pair/apply', reviewerSessionMiddleware, applyLimiter, async (req, res, next) => {
  try {
    const input = req.body || {};
    const popularId = String(input.popularId || '').trim();
    const normalId = String(input.normalId || '').trim();
    const name = String(input.name || '').trim();
    const phone = String(input.phone || '').trim();
    if (!popularId || !normalId) return res.status(400).json({ ok: false, error: '함께 신청할 상품을 골라 주세요.' });
    if (!name) return res.status(400).json({ ok: false, error: '이름을 입력해주세요.' });
    if (!phone) return res.status(400).json({ ok: false, error: '연락처를 입력해주세요.' });

    // `/:id/apply` 앞부분과 같은 확인(정지 · 존재 · 보관 · 참여형)
    if (await assertReviewerActive(req, res, { phone8: phone })) return;
    const { rows: preRows } = await pool.query('SELECT * FROM recruit_campaigns WHERE id = ANY($1::text[])', [[popularId, normalId]]);
    for (const [side, cid] of [['normal', normalId], ['popular', popularId]]) {
      const c = preRows.find(r => r.id === cid);
      if (!c) return res.status(404).json({ ok: false, side, error: '캠페인을 찾을 수 없습니다.' });
      if (isArchivedCampaign(c)) return res.status(403).json({ ok: false, side, reason: 'archived', error: '모집이 종료된 공고입니다.' });
      if (!c.participation_mode) return res.status(410).json({ ok: false, side, code: 'legacy_apply_removed', error: '이 공고는 더 이상 이 방식으로 신청받지 않아요. 담당자에게 문의해 주세요.' });
    }

    // 신원 — 로그인한 소유자 본인의 신청만. 타계정 로그인은 그 명의만(`/my-repurchase-status` 의 loginScoped 규칙).
    const digits = v => String(v || '').replace(/\D/g, '').slice(-8);
    const p8 = digits(phone);
    const subName = String(input.subName || '').trim();
    const subPhone = String(input.subPhone || '').trim();
    const isSubApply = !!(subName || subPhone);
    const holdP8 = isSubApply ? digits(subPhone) : p8;
    const { rows: ownerRows } = await pool.query('SELECT phone8 FROM reviewers WHERE id = $1 LIMIT 1', [req.reviewer.ownerReviewerId]);
    const ownerP8 = ownerRows.length ? digits(ownerRows[0].phone8) : '';
    const scopedOk = req.reviewer.loginKind !== 'sub'
      || (holdP8 === digits(req.reviewer.loginPhone8)
        && (!isSubApply || normName(subName) === normName(req.reviewer.loginName)));
    if (ownerP8.length !== 8 || ownerP8 !== p8 || !scopedOk) {
      return res.status(403).json({ ok: false, reason: 'identity_mismatch', error: req.reviewer.loginKind === 'sub'
        ? '타계정으로 로그인한 상태예요. 본계정으로 로그인하면 함께 신청할 수 있어요.'
        : '로그인한 계정으로만 함께 신청할 수 있어요.' });
    }

    const bodyFor = optionKey => ({
      name: input.name, phone: input.phone,
      ...(isSubApply ? { subName, subPhone } : {}),
      ...(optionKey ? { optionKey } : {}),
    });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const deny = async (status, payload) => { await client.query('ROLLBACK'); return res.status(status).json(payload); };
      /* ★★ 잠금 순서(완화 금지) — 두 공고 행(id 순) → owner → phone → 두 작업표(문자열 순). 문장·키는 단건 신청과 글자까지 같다.
           단건 신청은 공고 행 1개 → owner → phone → 작업표 1개다. 함께 신청은 owner 를 잡기 **전에** 공고 행을 모두 잡으므로
           「owner 를 쥐고 공고 행을 기다리는」 쪽이 생기지 않고, 여러 개를 잡는 것(공고 행·작업표)은 모두가 같은 정렬 순서라
           순환 대기가 만들어지지 않는다. */
      const { rows: locked } = await client.query(
        'SELECT * FROM recruit_campaigns WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE', [[popularId, normalId]]);
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('camp_hold_owner:' || $1::text))`, [p8]);
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('camp_hold_phone:' || $1::text))`, [holdP8]);
      const tabs = locked.filter(c => c.linked_sheet_id && c.linked_tab_name)
        .map(c => [String(c.linked_sheet_id), String(c.linked_tab_name)])
        .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
      for (const [sheetId, tabName] of tabs) {
        await client.query(
          `SELECT pg_advisory_xact_lock(hashtext('camp_tab_daily:' || $1::text), hashtext($2::text))`,
          [sheetId, tabName]);
      }

      // 잠근 행으로 스위치 · 짝 규칙 · 자격을 다시 본다(상태·정원·인당 문은 아래 신청 두 번이 본다).
      const popular = locked.find(c => c.id === popularId);
      const normal = locked.find(c => c.id === normalId);
      if (!popular || !normal) return await deny(404, { ok: false, side: popular ? 'normal' : 'popular', error: '캠페인을 찾을 수 없습니다.' });
      const refuse = (side, reason) => deny(409, { ok: false, side, reason, error: _PAIR_MSG[reason] });
      if (!campaignPair.pairEnabledFor(popularId)) return await refuse('popular', 'off');
      const rule = campaignPair.pairRuleReason(popular, normal);
      if (rule) return await refuse(rule.side, rule.reason);
      const now = new Date();
      const ttlMin = campaignPair.pairTtlMin(popular);
      for (const [side, camp] of [['normal', normal], ['popular', popular]]) {
        const reason = await campaignPair.judgeCampaign(client, camp, { now, ttlMin });
        if (reason) return await refuse(side, reason);
      }

      const expiresAt = new Date(now.getTime() + ttlMin * 60000);
      const inj = { client: _pairTxClient(client), expiresAt, pairNormalAppId: null };
      const nOut = await _applyInPairTx(req, bodyFor(input.optionKey), normal, inj);
      if (!nOut.ok) return await deny(nOut.statusCode, { ...nOut.body, side: 'normal' });
      const pOut = await _applyInPairTx(req, bodyFor(input.popularOptionKey), popular,
        { ...inj, pairNormalAppId: nOut.body.applicationId });
      if (!pOut.ok) return await deny(pOut.statusCode, { ...pOut.body, side: 'popular' });
      // 짝 표시 — INSERT 칸 목록은 고정(회귀가드)이라 뒤이은 UPDATE 로, 같은 트랜잭션 안에서 새긴다.
      await client.query(`UPDATE campaign_applications SET pair_application_id = $2 WHERE id = $1`,
        [pOut.body.applicationId, nOut.body.applicationId]);
      await client.query('COMMIT');
      logger.info(`[campaign/pair] 함께 신청 normal=${normalId} app=${nOut.body.applicationId} popular=${popularId} app=${pOut.body.applicationId}`);
      return res.json({
        ok: true, serverNow: new Date().toISOString(), expiresAt: expiresAt.toISOString(),
        normal: { ...nOut.body, campaignId: normalId },
        popular: { ...pOut.body, campaignId: popularId },
      });
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

router.get('/:id', getCampaignDetail);

// GET /api/campaign/:id/applications — 참여 카운트 (공개)
//   ★ M1 보안: 신청자 실명 명단 무인증 반환 제거 — count만 반환(프론트 소비처 없음 확인).
//     전체 명단은 관리자 전용 GET /admin/:id/applications 사용.
router.get('/:id/applications', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { rows } = await pool.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'confirmed') AS legacy_count,
              COUNT(*) FILTER (WHERE status = 'submitted'
                               OR (status = 'applied' AND expires_at > NOW())) AS participation_count
         FROM campaign_applications
        WHERE campaign_id = $1`,
      [id]
    );
    const r = rows[0] || {};
    const count = (Number(r.legacy_count) || 0) + (Number(r.participation_count) || 0);
    res.json({ ok: true, data: [], count });
  } catch (err) {
    next(err);
  }
});

// GET /api/campaign/:id/my-active-holds — 모바일 웹뷰/새 브라우저 컨텍스트의 홀드 복구.
// 로컬 저장값을 신원으로 믿지 않고 서명된 리뷰어 세션의 소유자·로그인 명의로만 반환한다.
router.get('/:id/my-active-holds', reviewerSessionMiddleware, detailLimiter, async (req, res, next) => {
  try {
    const result = await recoverActiveHolds(pool, { campaignId: req.params.id, session: req.reviewer });
    res.set('Cache-Control', 'no-store');
    res.set('Pragma', 'no-cache');
    if (!result.authorized) {
      return res.status(401).json({ ok: false, code: 'REVIEWER_AUTH_INVALID', error: '리뷰어 정보를 다시 확인해주세요.' });
    }
    return res.json({ ok: true, holds: result.holds });
  } catch (err) {
    next(err);
  }
});

// GET /api/campaign/:id/work-detail — 작업내용 (신청 게이트 뒤, PRD §03-E)
//   유효 홀드(시각 기준) 또는 제출확정 이력 + holdToken 일치 시에만 반환.
//   만료 403 — 유예 없음(당일 재신청 불가 정책과 함께 만료 화면에서 운영자 문의 안내).
router.get('/:id/work-detail', detailLimiter, async (req, res, next) => {
  try {
    const { id } = req.params;
    const p8 = String(req.query.phone8 || '').replace(/\D/g, '').slice(-8);
    const token = String(req.query.holdToken || '').trim();
    if (p8.length !== 8 || !token) {
      return res.status(400).json({ ok: false, error: 'phone8(8자리)과 holdToken이 필요합니다.' });
    }

    // ★ 결정 571 — 공고 수준 읽기(공고·일정·카운트·선택지·매장 안내·현금영수증)만 공유 읽기. 신청·열쇠·구매 날짜·주문 줄은 풀에서 바로.
    const { rows: camps } = await publicRead.query('SELECT * FROM recruit_campaigns WHERE id = $1', [id]);
    if (camps.length === 0) return res.status(404).json({ ok: false, error: '캠페인을 찾을 수 없습니다.' });
    const camp = camps[0];
    if (!camp.participation_mode) return res.status(404).json({ ok: false, error: '작업내용이 없는 공고입니다.' });

    // holdToken은 신청 시 발급된 1회성 열쇠 — phone8만 아는 제3자의 열람 차단(정확 일치)
    const { rows: apps } = await pool.query(
      `SELECT id, status, expires_at, applied_at, submitted_at, option_key, owner_phone8, decided_by,
              pair_application_id,
              to_char(purchase_date, 'YYYY-MM-DD') AS purchase_date, reject_reason, decided_at
         FROM campaign_applications
        WHERE campaign_id = $1 AND phone8 = $2 AND hold_token = $3 AND hold_token <> ''
        ORDER BY applied_at DESC
        LIMIT 1`,
      [id, p8, token]
    );
    if (apps.length === 0) {
      return res.status(403).json({ ok: false, error: '참여 내역이 없습니다.', reason: 'no_hold' });
    }
    const app = apps[0];
    /* ★ 127 블로그 승인제 — 대기/반려는 '만료'가 아니다. 별도 reason 으로 구분해 돌려준다.
       구버전 화면은 모르는 reason 을 재시도 경로로 처리해 홀드 토큰을 지우지 않는다(안전).
       신형 campaign.html 은 이 응답으로 대기/반려 화면을 그리고 30초 폴링으로 승인을 감지한다. */
    if (app.status === 'blog_pending') {
      return res.status(403).json({
        ok: false, reason: 'pending_approval',
        appliedAt: app.applied_at, serverNow: new Date().toISOString(),
        error: '신청이 접수되었어요. 관리자가 블로그를 확인하고 승인하면 구매를 진행할 수 있어요.',
      });
    }
    if (app.status === 'blog_rejected') {
      return res.status(403).json({
        ok: false, reason: 'apply_rejected',
        rejectReason: app.reject_reason || '', decidedAt: app.decided_at,
        error: '신청이 반려되었어요.' + (app.reject_reason ? ' 사유: ' + app.reject_reason : ''),
      });
    }
    /* ★★ 결정 509 — 직원이 승인을 취소한 건은 「만료」가 아니다(리뷰어가 이유를 알아야 한다). 구분 = 취소 + 사유 + 결정자(리뷰어가 스스로 취소한 건엔 없다).
       구버전 화면은 모르는 reason 을 재시도 경로로 처리해 토큰을 지우지 않는다(안전). */
    if (app.status === 'cancelled' && app.decided_by && String(app.reject_reason || '').trim()) {
      return res.status(403).json({
        ok: false, reason: 'approval_cancelled', cancelReason: app.reject_reason, decidedAt: app.decided_at,
        error: '승인이 취소되었어요. 사유: ' + app.reject_reason,
      });
    }
    const now = new Date();
    const validHold = app.status === 'applied' && app.expires_at && new Date(app.expires_at) > now;
    const isSubmitted = app.status === 'submitted';
    // ★ 결정 400(사용자 확정 2026-11-23 「가」): 공고 화면 만료 안내(#vExpired)와 같은 말 —
    //   이미 샀으면 [다시 참여하기]로 새 구매양식을 열어 낸다 · 자리가 없을 때만 운영자 문의.
    const expiredBody = pair => ({
      ok: false, reason: 'expired',
      error: '참여가 만료되었어요. 이미 구매하셨다면 [다시 참여하기]로 새 구매양식을 열어 제출하세요. 자리가 없으면 운영자에게 문의해주세요.',
      ...(pair ? { pair } : {}),
    });
    /* ★ 결정 548 — 함께 신청 정보. 일반 쪽·만료 안내의 조회 실패는 키를 뺀다(fail-open).
         잠금 판정(아래)은 따로 읽고 실패하면 열지 않는다(fail-closed). */
    const pairSafe = async () => {
      try { return await campaignPair.pairViewForApplication(pool, app, now); }
      catch (e) { logger.warn(`[campaign/work-detail] 함께 신청 정보 생략 camp=${id}: ${e.message}`); return null; }
    };
    if (!validHold && !isSubmitted) {
      return res.status(403).json(expiredBody(await pairSafe()));
    }
    /* ★★ 결정 509 — 배정일 전: 작업 정보(상품 금액·구매 링크·구매양식·옵션)를 **읽지도 싣지도 않고** 날짜만 돌려준다.
       유효 홀드(applied · 기한 안)에만 — 제출 확정 건은 배정일이 미래여도 완료 화면을 가리지 않는다. 판정 = utils/blogPurchaseDate 한 곳(KST 날짜).
       구버전 화면은 모르는 reason 을 재시도 경로로 처리해 토큰을 지우지 않는다(안전). */
    if (validHold && blogPurchaseDate.isPurchaseWait(app.purchase_date, now)) {
      return res.status(403).json({
        ok: false, reason: 'purchase_wait', purchaseDate: app.purchase_date, serverNow: now.toISOString(),
        error: blogPurchaseDate.waitError(app.purchase_date),
      });
    }

    /* ★★ 결정 548(완화 금지) — 함께 신청의 인기 자리는 짝 일반 신청이 **제출(submitted)** 되기 전에는 작업 정보를
         읽지도 싣지도 않는다. 일반 상태를 못 읽으면 열지 않는다(pairViewForApplication 이 던진다 → next(err)). */
    let pair = null;
    if (app.pair_application_id != null && validHold) {
      pair = await campaignPair.pairViewForApplication(pool, app, now);
      if (!pair || pair.normal.status !== 'submitted') {
        if (pair && pair.normal.status === 'applied') {
          return res.status(403).json({
            ok: false, reason: 'pair_locked', normalId: pair.normal.campaignId,
            expiresAt: app.expires_at, serverNow: now.toISOString(),
            error: '일반상품 구매양식을 먼저 제출해 주세요.',
          });
        }
        return res.status(403).json(expiredBody(pair));
      }
    } else {
      pair = await pairSafe();
    }

    // 유입방식: 모집공고에서 명시한 값(work_detail)이 진실원본이다.
    // 연결 작업오더 값은 과거 공고(work_detail 미기록)만 위한 폴백이다.
    const workDetail = sanitizeWorkDetail(camp.work_detail);
    const inflowType = (workDetail && workDetail.inflowType) || (await _lookupInflowType(camp.id, camp.source_work_order_id, publicRead)) || '';

    // 상품옵션(참여 후 공개): 옵션 목록(금액 포함) + 내가 고른 옵션 + 변경 가능 여부
    let options = [], selectedOption = null;
    {
      const _sm = await deriveSchedules(publicRead, tabsOfCampaigns([camp]), now);
      const st = computeCampaignState(camp, (await fetchCampaignCounts(publicRead, [id], now)).get(id), now, scheduleFor(_sm, camp));
      options = await _loadOptionViews(publicRead, id, st, now);
      if (app.option_key) selectedOption = options.find(o => o.optKey === app.option_key) || { optKey: app.option_key, status: 'open' };
      options = _optionListForReviewer(options);   // ★ 고른 뒤에 덜어낸다(selectedOption 은 원본 유지)
    }
    // ★ 결정 214: 순차진행 공고는 참여 전 제목·사진이 "지금 모집 중" 상품으로 바뀐다 → 참여한 사람에게는
    //   **내가 고른 상품**의 제목·사진으로 고정해 준다(나중에 다음 상품이 열려도 바뀌지 않게). 순차 아님 = null(종전).
    // ★ Codex P2: 순차 판정은 **공고 기준**(선택지 중 하나라도 sequential) — 내가 고른 선택지를 관리자가 닫으면
    //   그 선택지 뷰에는 sequential 표시가 없어 지금 모집 상품 제목으로 잘못 남는다.
    const joinedView = (selectedOption && options.some(o => o && o.sequential))
      ? joinedDisplay({ title: camp.title, thumbnailUrl: camp.thumbnail_url }, options, selectedOption)
      : null;
    // 옵션 변경은 유효 홀드(미제출) + 옵션 2개 이상 + **실제로 옮겨 갈 수 있는 선택지가 있을 때만**(결정 212 · Codex P2 —
    //   순차진행이면 나머지가 전부 대기라 시트를 열어도 고를 것이 없다). 판정 = change-option 과 같은 _optionChangeViews.
    //   ★ 조회 실패 = 종전 규칙(옵션 2개 이상) — 버튼이 보여도 서버가 다시 판정하므로 안전한 쪽이다.
    // ★ 결정 321: Q&A 신청이면 묶인 자리(날짜·공개 여부·문의 문구)와 제출 기한을 싣는다. 조회 실패 = null(카드 없이 종전 화면).
    let qnaSlot = null;
    try {
      const slot = await qnaSlots.slotForApplication(pool, app.id);
      if (slot) {
        qnaSlot = qnaSlots.publicSlotView(slot, app.expires_at);
        // 제출(줄 기록)까지 끝난 신청 — 캡처까지 냈는지와 캡처를 올릴 줄 번호(다시 올리기용 · 본인 줄만)
        if (isSubmitted) {
          // 캡처 제출 = 작업표 줄(진실원본) 또는 색인 — 색인은 재생성 때 지워질 수 있어 줄을 함께 본다(자리 풀기 스윕과 같은 기준)
          const { rows: ri } = await pool.query(
            `SELECT (COALESCE((SELECT cp.is_submitted FROM campaign_participants cp
                                WHERE cp.sheet_id = $1 AND cp.tab_name = $2 AND cp.seq = $3 AND cp.deleted_at IS NULL LIMIT 1), FALSE)
                     OR EXISTS (SELECT 1 FROM review_index ri
                                 WHERE ri.sheet_id = $1 AND ri.tab_name = $2 AND ri.row_index = $3 AND ri.is_submitted = TRUE)) AS done`,
            [slot.sheet_id, slot.tab_name, Number(slot.seq)]);
          qnaSlot.captureDone = !!(ri[0] && ri[0].done === true);
          qnaSlot.rowIndex = Number(slot.seq);
        }
      }
    } catch (e) {
      logger.warn(`[campaign/work-detail] Q&A 자리 조회 실패 camp=${id}: ${e.message}`);
    }
    // ★ 결정 409: 예약 신청이면 고른 날·리뷰 마감일·매장 안내·예약내역/리뷰 캡처 진행을 싣는다. 조회 실패 = null(화면은 다시 불러온다).
    let bookingSlot = null;
    try {
      const slot = await bookingSlots.slotForApplication(pool, app.id);
      if (slot) {
        bookingSlot = bookingSlots.publicSlotView(slot, app.expires_at, now);   // ★ 결정 422 — 리뷰 마감 안내도 같은 서버 시각으로
        bookingSlot.place = _storeLinkForInflow(await bookingSlots.placeInfoForTab(publicRead, slot.sheet_id, slot.tab_name), 'bookingUrl', inflowType);
        bookingSlot.reservationDone = !!isSubmitted;
        bookingSlot.reservationNo = isSubmitted ? String(slot.booking_reservation_no || '') : '';
        bookingSlot.reviewDone = false;
        if (isSubmitted) {
          // 리뷰 캡처 제출 = 작업표 줄(진실원본) 또는 색인 — Q&A 캡처 판정과 같은 기준
          const { rows: ri } = await pool.query(
            `SELECT (COALESCE((SELECT cp.is_submitted FROM campaign_participants cp
                                WHERE cp.sheet_id = $1 AND cp.tab_name = $2 AND cp.seq = $3 AND cp.deleted_at IS NULL LIMIT 1), FALSE)
                     OR EXISTS (SELECT 1 FROM review_index ri
                                 WHERE ri.sheet_id = $1 AND ri.tab_name = $2 AND ri.row_index = $3 AND ri.is_submitted = TRUE)) AS done`,
            [slot.sheet_id, slot.tab_name, Number(slot.seq)]);
          bookingSlot.reviewDone = !!(ri[0] && ri[0].done === true);
        }
      }
    } catch (e) {
      bookingSlot = null;
      logger.warn(`[campaign/work-detail] 예약 자리 조회 실패 camp=${id}: ${e.message}`);
    }
    /* ★ 결정 434: 영수증리뷰 신청이면 배정된 영수증 번호·참여일·리뷰 마감 안내·매장 안내(플레이스 주소 포함 — 참여 후 공개)·리뷰 진행.
         영수증 사진 자체는 싣지 않는다(파일 번호 0) — 화면은 본인 확인 통로(POST /api/submit/receipt/image)로 받는다.
         조회 실패 = null(화면은 다시 불러온다 — 리뷰를 안 낸 사람이 「완료」를 보지 않게). */
    let receiptSeat = null;
    try {
      const rp = await receiptPoolSvc.poolForApplication(pool, app.id);
      if (rp) {
        const place = await receiptPoolSvc.placeInfoForTab(publicRead, rp.sheet_id, rp.tab_name);
        receiptSeat = receiptPoolSvc.reviewerSeatView(rp, _storeLinkForInflow(place, 'placeUrl', inflowType), now);
        receiptSeat.joined = !!isSubmitted;   // 참여 확정(작업표 줄 기록)까지 끝났나 — 끝나야 영수증을 보여 준다
        receiptSeat.reviewDone = false;
        if (isSubmitted && rp.seq != null) {
          const { rows: ri } = await pool.query(
            `SELECT (COALESCE((SELECT cp.is_submitted FROM campaign_participants cp
                                WHERE cp.sheet_id = $1 AND cp.tab_name = $2 AND cp.seq = $3 AND cp.deleted_at IS NULL LIMIT 1), FALSE)
                     OR EXISTS (SELECT 1 FROM review_index ri
                                 WHERE ri.sheet_id = $1 AND ri.tab_name = $2 AND ri.row_index = $3 AND ri.is_submitted = TRUE)) AS done`,
            [rp.sheet_id, rp.tab_name, Number(rp.seq)]);
          receiptSeat.reviewDone = !!(ri[0] && ri[0].done === true);
        }
        /* ★ 결정 533 — [다른 영수증으로 바꾸기] 안내(가산 칸 · 옛 화면은 모르고 지나감): { used, canSwap, limit }. 리뷰 냄 = 영수증 줄 「리뷰 냄」 또는 작업표 리뷰 완료. 조회 실패 = 칸 없음(버튼을 안 그린다 · 서버가 다시 판정). */
        const _sv = await require('../services/receiptSwap.service').reviewerSwapView(pool, { applicationId: app.id, joined: !!isSubmitted, reviewed: !!rp.reviewed_at || receiptSeat.reviewDone === true });
        if (_sv) receiptSeat.swap = _sv;
        // ★ 결정 540 — [참여 취소]가 이유를 묻는 창의 재료(목록·글자 = 서버 한 벌). 영수증을 받은 뒤 · 리뷰 전에만. 칸이 없으면 화면은 종전 확인 창.
        if (isSubmitted && !rp.reviewed_at && receiptSeat.reviewDone !== true) receiptSeat.cancel = { reasons: require('../services/reviewerOrderCancel.service').RECEIPT_CANCEL_REASONS };
      }
    } catch (e) {
      receiptSeat = null;
      logger.warn(`[campaign/work-detail] 영수증 배정 조회 실패 camp=${id}: ${e.message}`);
    }
    /* ★ 결정 492 — 리뷰 링크 제출: 스위치가 켜져 있고(+환경변수) 영수증/예약 참여가 확정된 뒤에만 칸이 생긴다(없으면 구버전 화면과 같다 = 사진 길).
         같은 참여건의 자동 반려 횟수도 서버가 실어 준다(새로고침해도 사진 길이 닫히지 않게). 실패 = 칸 없음(fail-open). */
    let reviewLink = null;
    if (isSubmitted && (receiptSeat || bookingSlot)) {
      try { reviewLink = await require('../services/reviewLinkCapture.service').detailView(pool, { applicationId: app.id, kind: receiptSeat ? 'receipt' : 'booking' }); }
      catch (_) { reviewLink = null; }
    }
    let canChangeOption = validHold && options.length >= 2 && !qnaSlot && !bookingSlot && !receiptSeat;   // Q&A·예약은 상품 변경 없음(change-option 이 다시 막는다)
    if (canChangeOption) {
      try {
        const { views } = await _optionChangeViews(pool, id, app, now);
        canChangeOption = views.some(v => v.optKey !== app.option_key && v.status === 'open');
      } catch (e) {
        logger.warn(`[campaign/work-detail] 옵션 변경 가능 판정 실패(종전 규칙): ${e.message}`);
      }
    }
    // ★ 결정 289 ③-나: 내 구매수량·금액(참여 후 공개 — 결정 041) + 같은 범위의 개수별 자리(내 참여는 빼고 = 바꾸기 판정과 같은 셈).
    //   위 참여 SELECT 는 손대지 않고 따로 읽는다. 실패 = 개수 정보 없이 종전 화면(바꾸기 판정은 서버가 다시 한다).
    let qty = null;
    try {
      const { rows: q } = await pool.query('SELECT purchase_qty, qty_tier_amount FROM campaign_applications WHERE id = $1', [app.id]);
      const tv = await campaignQtyTiers.viewsForCampaign(pool, id, app.option_key ? [app.option_key] : [], { excludeAppId: app.id });
      const mine = tv ? (app.option_key ? tv.byOpt[app.option_key] : tv.campaign) : null;
      const cur = q[0] && q[0].purchase_qty != null ? Number(q[0].purchase_qty) : null;
      if (cur != null || (mine && mine.length)) {
        const tiers = (mine || []).map(v => ({ ..._publicTierView(v), payAmount: v.payAmount }));
        qty = { purchaseQty: cur, amount: q[0] && q[0].qty_tier_amount != null ? Number(q[0].qty_tier_amount) : null, tiers,
          canChange: !!validHold && tiers.some(v => v.qty !== cur && v.status === 'open') };
      }
    } catch (e) {
      logger.warn(`[campaign/work-detail] 구매수량 조회 실패(개수 표시 생략) camp=${id}: ${e.message}`);
    }
    // 동시진행 구매양식 재열기 — 위에서 phone8+holdToken 으로 확인한 **이 신청**의 현행 사진 참조만.
    //   준비 닫힘·조회 실패 = 필드 생략(화면은 사진 보관을 거부하고 다시 확인을 요구한다). 일반 공고는 키 자체가 없다.
    let dualPurchaseDraft = null;
    if (workDetail && workDetail.dualChannelProduct) {
      try {
        dualPurchaseDraft = await require('../services/dualPurchaseProjection.service')
          .reviewerPurchaseDraft(pool, { campaignId: camp.id, applicationId: app.id });
      } catch (e) {
        logger.warn(`[campaign/work-detail] 동시진행 재열기 상태 조회 실패(생략) camp=${id}: ${e.message}`);
      }
    }

    // ★ 결정 356: 같은 소유자의 이 공고 살아 있는 홀드들(차례·마감) — 화면이 10초 확인마다 탭 시간을 맞춘다. 토큰·이름·번호 없음.
    //   조회 실패는 생략(fail-open: 화면은 종전 동작). validHold(유예 없음 · 결정 351)는 위에서 그대로.
    let chain;
    if (camp.multi_account_mode === true) {   // 차례 줄은 타계정 허용 공고에만 생긴다(1인1회·종전 공고 응답은 키까지 그대로)
      try {
        chain = await require('../services/campaignHoldChain.service')
          .ownerChainView(pool, { campaignId: id, ownerP8: app.owner_phone8 || p8, now });
      } catch (e) { chain = undefined; logger.warn(`[campaign/work-detail] 차례 정보 생략: ${e.message}`); }
    }
    const cashReceipt = await _cashReceiptInfo(camp, publicRead);
    res.json({
      ok: true,
      serverNow: now.toISOString(),
      application: {
        id: app.id,
        status: app.status,
        appliedAt: app.applied_at,
        expiresAt: app.expires_at,
        submittedAt: app.submitted_at,
        optionKey: app.option_key || null,
      },
      chain,
      options,               // [{ optKey, payAmount, remaining, todayRemaining, status, selectable, ... }]
      selectedOption,        // 내가 참여한 옵션(잠금표시·구매양식 고정용)
      canChangeOption,
      qnaSlot,               // ★ 결정 321: { date, visibility:'public'|'private', questionText, deadline } | null(Q&A 아님)
      bookingSlot,           // ★ 결정 409: { date, reviewDeadline, deadline, place, reservationDone, reservationNo, reviewDone } | null(예약 아님)
      receiptSeat,           // ★ 결정 434: { receiptNo, joinedDate, reviewDeadline(State/Notice), place, joined, reviewDone } | null(영수증리뷰 아님)
      ...(reviewLink ? { reviewLink } : {}),   // ★ 결정 492: { on, rejects, photoAfter, kind, limitSec } — 없으면 링크 칸 없음(사진 길)
      qty,                   // ★ 결정 289 ③-나: { purchaseQty, amount, tiers:[{qty,status,remaining,buyMethod,payAmount}], canChange } | null(단계 없음)
      joinedDisplay: joinedView,   // ★ 결정 214: { title, thumbnailUrl } | null
      workDetail,                                                // HTML은 응답 직전 방어적 재정화
      inflowType,                                                 // 'guide' | 'link' | '' — 랜딩 버튼 게이트
      cashReceipt,                                                // 현영 탭만 {required, businessNo, guideImageUrl} — 아니면 null
      requiredDeliveryMemo: _requiredMemoView(camp),              // ★ 결정 386: 필수 배송메세지('' = 없음) — 작업가이드 안내 카드
      guideThumbs: await _guideThumbs(workDetail, selectedOption, cashReceipt),   // 결정 354 — 가이드 사진 빠른 길 서명(m, 가산)
      // 카톡 팀채팅방 URL은 제출확정 후에만 반환(화면 숨김을 API에서도 강제 — DevTools 우회 차단)
      chatUrl: isSubmitted ? (camp.chat_url || '') : '',
      landingUrl: camp.landing_url || '',
      form: {                                                     // 인라인 구매양식(iframe) 진입 파라미터
        sheetId: camp.linked_sheet_id || '',
        gid: camp.linked_tab_gid || '',
        tabName: camp.linked_tab_name || '',
        displayName: camp.title || '',
      },
      ...(dualPurchaseDraft ? { dualPurchaseDraft } : {}),
      ...(pair ? { pair } : {}),   // ★ 결정 548: 함께 신청 { role, normal, popular, stage, expiresAt, creditUntil } | 짝 없으면 키 없음
    });
  } catch (err) {
    next(err);
  }
});

/* ★★ 결정 434 사용자 확정(2026-11-28 ①) — 영수증리뷰: 영수증을 받은 뒤(참여 확정 = submitted)라도 **리뷰를 내기 전이면** 리뷰어가 스스로 취소한다.
   새 창구를 만들지 않는다 — 리뷰어 [참여 취소](이 라우트)가 받고, 실행은 리뷰어 주문취소와 **같은 실행부**
   (`reviewerOrderCancel.cancelOrderByReviewer` → `trackB.hideWorkdeskRow` = 담당자 [줄 삭제]: 주문 무효 + 신청 취소 + 작업표 줄 제거 +
   같은 영수증으로 보충 줄 + 묶음 seq 옮기기 — 한 트랜잭션)를 탄다. 영수증 표에 「반납」을 쓰지 않는다(신청 표 + receiptTakenSql 단일 출처).
   ★ 열쇠 = phone8 + 홀드 토큰(종전) **+ 리뷰어 세션 소유자 = 참여 소유자**(주문까지 지우므로 내 영수증 통로와 같은 본인 확인 · 모르면 거절).
   ★ 리뷰 낸 뒤 = 409 review_submitted(영수증 줄 reviewed_at 먼저 · 실행부가 잠근 줄에서 작업표·리뷰 색인·reviewed_at 을 다시 본다).
   @returns {Promise<boolean>} 응답을 보냈으면 true(영수증 확정 참여가 아니면 false — 호출부가 종전 404). */
async function _receiptSelfCancel(req, res, { id, p8, token }) {
  const { rows } = await pool.query(
    `SELECT ca.id, ca.owner_reviewer_id, ca.order_submission_id, ca.applicant_name
       FROM campaign_applications ca
      WHERE ca.campaign_id = $1 AND ca.phone8 = $2 AND ca.hold_token = $3 AND ca.hold_token <> ''
        AND ca.status = 'submitted' AND ca.receipt_pool_id IS NOT NULL
      ORDER BY ca.id DESC LIMIT 1`, [id, p8, token]);
  if (!rows.length) return false;
  const app = rows[0];
  if (!isWorkKindReady('receipt')) { res.status(409).json(workKindNotReadyBody('receipt')); return true; }   // 1단계 안전핀(두 겹)
  let session = null;
  try { session = require('../services/reviewerSession.service').verifyReviewerSession(req.headers['x-reviewer-token']); } catch (_) { session = null; }
  if (!session || !session.ownerReviewerId) {
    res.status(401).json({ ok: false, code: 'REVIEWER_AUTH_REQUIRED', error: '리뷰어 로그인을 다시 확인해주세요.' });
    return true;
  }
  if (!app.owner_reviewer_id || String(app.owner_reviewer_id) !== String(session.ownerReviewerId)) {
    res.status(403).json({ ok: false, code: 'RECEIPT_CANCEL_FORBIDDEN', error: '본인 참여만 취소할 수 있어요.' });
    return true;
  }
  const roc = require('../services/reviewerOrderCancel.service');
  // ★ 결정 540 — 취소 이유(화면은 고르게 한다). 옛 화면은 이유를 안 보낸다 → 종전처럼 취소만 한다. 모르는 이유는 거절(아무것도 안 바뀜).
  const reasonKey = String((req.body && req.body.reasonKey) || '');
  if (reasonKey && !roc.receiptCancelReasonOk(reasonKey)) {
    res.status(400).json({ ok: false, code: 'reason_not_allowed', error: '취소하는 이유를 다시 골라 주세요.' });
    return true;
  }
  const seat = await receiptPoolSvc.poolForApplication(pool, app.id);
  if (!seat || seat.seq == null) {
    res.status(409).json({ ok: false, code: 'no_row', reason: 'no_row', error: roc.CANCEL_BLOCK_REASONS.no_row });
    return true;
  }
  if (seat.reviewed_at) {
    res.status(409).json({ ok: false, code: 'review_submitted', reason: 'review_submitted', error: roc.CANCEL_BLOCK_REASONS.review_submitted });
    return true;
  }
  const out = await roc.cancelOrderByReviewer({
    sheetId: seat.sheet_id, tabName: seat.tab_name, rowIndex: seat.seq, phone8: p8,
    reviewerName: String(app.applicant_name || '').trim().slice(0, 60),
    kind: 'receipt', expectedOrderSubmissionId: app.order_submission_id, reasonKey,
  });
  if (!out || !out.ok) {
    const code = (out && out.code) || 'cancel_failed';
    res.status(409).json({ ok: false, code, reason: code,
      error: code === 'no_order' ? '참여 기록을 작업표에 맞추는 중이에요. 잠시 후 다시 눌러 주세요.' : ((out && out.error) || '취소하지 못했어요. 잠시 후 다시 시도해 주세요.') });
    return true;
  }
  logger.info(`[campaign/cancel] 영수증리뷰 참여 취소(리뷰 전) camp=${id} app=${app.id} 영수증=${seat.pool_seq}번 phone8=***${p8.slice(-4)}`);
  res.json({ ok: true, message: out.problemMarked ? '참여를 취소했어요. 알려 주신 영수증은 다른 분께 나가지 않아요.'
    : roc.isReceiptProblemReason(reasonKey) ? '참여를 취소했어요. 알려 주신 내용은 담당자에게 전했어요.' : '참여를 취소했어요. 받은 영수증은 다른 분께 넘어갔어요.' });
  return true;
}

// POST /api/campaign/:id/cancel — 본인 홀드 취소 (phone8+holdToken 이중 열쇠)
//   ★ 결정 400(L7): 취소는 같은 날 다시 참여를 막지 않는다 — 참여 신청 판정(_applyParticipation)은 같은 명의의
//   제출 완료(submitted) 이력만 보고(재참여 기간), 취소(cancelled)·만료 줄은 읽지 않는다. 응답 문구·화면 확인 창이 같은 말.
//   (옛 기획 §03-C 「취소하면 당일 재신청 불가」는 migration 113 이후 실제 규칙이 아니다.)
router.post('/:id/cancel', applyLimiter, async (req, res, next) => {
  try {
    const { id } = req.params;
    const p8 = String(req.body.phone8 || '').replace(/\D/g, '').slice(-8);
    const token = String(req.body.holdToken || '').trim();
    if (p8.length !== 8 || !token) {
      return res.status(400).json({ ok: false, error: 'phone8(8자리)과 holdToken이 필요합니다.' });
    }
    const client = await pool.connect();
    /* ★ 결정 434(PR #1897 리뷰 ③) — 빌린 연결은 정확히 한 번 반납한다(releaseOnce). 영수증 취소(_receiptSelfCancel)는 자기 연결
         (pool.query · 실행부 트랜잭션)을 따로 쓰므로, 넘어가기 **전에** 이 연결을 먼저 반납한다 — 쥔 채 기다리면 연결 1개(DB_POOL_MAX=1)에서
         교착(시간초과)이고, 평소 크기에서도 취소가 몰리면 연결이 마른다. */
    let released = false;
    const releaseOnce = () => { if (!released) { released = true; client.release(); } };
    try {
      await client.query('BEGIN');
      // ★ 결정 356: 차례 줄 행(turn_starts_at 은 INSERT 때 정해져 바뀌지 않는다)이면 캠페인 행을 먼저 잠근다 —
      //   apply·확정·수동확정과 같은 순서(캠페인 행 → 신청 행) = 교착 없음(RED-09). 종전 행은 종전 그대로(잠금 없음).
      const { rows: chained } = await client.query(
        `SELECT 1 FROM campaign_applications
          WHERE campaign_id = $1 AND phone8 = $2 AND hold_token = $3 AND hold_token <> ''
            AND status = 'applied' AND turn_starts_at IS NOT NULL LIMIT 1`, [id, p8, token]);
      if (chained.length) await client.query('SELECT id FROM recruit_campaigns WHERE id = $1 FOR UPDATE', [id]);
      // status 조건부 UPDATE — 제출확정·스윕과의 경합에서도 원자적(이미 submitted면 0행)
      //   ★ 127: 블로그 승인 대기(blog_pending)도 리뷰어가 직접 취소할 수 있다(자리 미점유 상태라 무해).
      const { rows } = await client.query(
        `UPDATE campaign_applications
            SET status = 'cancelled'
          WHERE campaign_id = $1 AND phone8 = $2 AND hold_token = $3 AND hold_token <> ''
            AND status IN ('applied', 'blog_pending')
          RETURNING id`,
        [id, p8, token]
      );
      if (rows.length === 0) {
        await client.query('ROLLBACK');
        releaseOnce();   // ★ PR #1897 리뷰 ③ — 영수증 취소로 넘어가기 전에 반납(아래 _receiptSelfCancel 은 자기 연결을 쓴다)
        // ★ 결정 434(2026-11-28 ①) — 영수증을 받은(확정된) 영수증리뷰 참여는 리뷰 전이면 같은 버튼으로 취소한다(위 _receiptSelfCancel).
        if (await _receiptSelfCancel(req, res, { id, p8, token })) return;
        return res.status(404).json({ ok: false, error: '취소할 수 있는 참여가 없습니다.' });
      }
      if (chained.length) {   // 진행 중이었으면 다음 명의 시작 · 대기 중이었으면 뒤 명의만 앞으로(자기 SAVEPOINT — 실패해도 취소는 그대로)
        await require('../services/campaignHoldChain.service').pullChainEarlierSafe(client,
          { campaignId: id, endedIds: rows.map(r => r.id), cause: 'cancel', actor: 'reviewer' });
      }
      // ★ 결정 548 — 일반 신청을 취소하면 짝 인기 자리도 푼다(자기 SAVEPOINT — 실패해도 취소는 그대로).
      const pairIds = await campaignPair.releasePairedPopular(client, rows.map(r => r.id), { cause: 'cancel' });
      await client.query('COMMIT');
      logger.info(`[campaign/cancel] camp=${id} app=${rows[0].id} phone8=***${p8.slice(-4)}`);
      res.json({ ok: true, message: '참여가 취소되었어요. 구매양식을 제출하지 않았다면 오늘 다시 참여할 수 있어요.',
        ...(pairIds.length ? { pairReleased: true } : {}) });
    } catch (e) {
      if (!released) { try { await client.query('ROLLBACK'); } catch (_) { /* noop */ } }   // 반납한 연결에는 쓰지 않는다
      throw e;
    } finally {
      releaseOnce();
    }
  } catch (err) {
    next(err);
  }
});

// POST /api/campaign/:id/change-option — 구매(제출) 전 옵션 변경 (phone8+holdToken 이중 열쇠, 061)
//   ★ 잠금 계층 = apply와 동일(recruit_campaigns 행 FOR UPDATE → 신청 행) → 소진 경합/교착 없음.
//   ★ 만료시각(expires_at)은 연장하지 않음(자리 갈아타기 악용 방지, PRD §07). 새 옵션 자리 확보 실패 시 기존 유지.
router.post('/:id/change-option', applyLimiter, async (req, res, next) => {
  const { id } = req.params;
  const p8 = String(req.body.phone8 || '').replace(/\D/g, '').slice(-8);
  const token = String(req.body.holdToken || '').trim();
  let newKey = _normOptKey(req.body.optionKey);
  // ★ 결정 289 — 구매수량만 바꿀 수도 있다(옵션 없는 공고 포함). 숫자가 오면 개수 변경 요청.
  const wantQty = req.body.purchaseQty === undefined || req.body.purchaseQty === null || req.body.purchaseQty === ''
    ? null : Math.max(0, Math.floor(Number(req.body.purchaseQty) || 0));
  if (p8.length !== 8 || !token) return res.status(400).json({ ok: false, error: 'phone8(8자리)과 holdToken이 필요합니다.' });
  if (!newKey && wantQty === null) return res.status(400).json({ ok: false, error: '변경할 옵션을 선택해주세요.' });

  const client = await pool.connect().catch((e) => { next(e); }); if (!client) return;
  try {
    await client.query('BEGIN');
    const { rows: cRows } = await client.query('SELECT * FROM recruit_campaigns WHERE id = $1 FOR UPDATE', [id]);
    if (!cRows.length || !cRows[0].participation_mode) { await client.query('ROLLBACK'); return res.status(404).json({ ok: false, error: '캠페인을 찾을 수 없습니다.' }); }
    const camp = cRows[0];
    const now = new Date();

    // 내 유효 홀드(applied·미만료) 확인 — 제출완료면 변경 불가(관리자 정정 대상)
    const { rows: apps } = await client.query(
      `SELECT id, status, expires_at, option_key, applied_at FROM campaign_applications
        WHERE campaign_id=$1 AND phone8=$2 AND hold_token=$3 AND hold_token<>'' ORDER BY applied_at DESC LIMIT 1 FOR UPDATE`,
      [id, p8, token]);
    if (!apps.length) { await client.query('ROLLBACK'); return res.status(404).json({ ok: false, error: '참여 내역이 없습니다.' }); }
    const app = apps[0];
    if (app.status !== 'applied' || !app.expires_at || new Date(app.expires_at) <= now) {
      await client.query('ROLLBACK');
      return res.status(409).json({ ok: false, reason: 'not_changeable', error: '지금은 옵션을 변경할 수 없어요(제출 완료 또는 만료).' });
    }
    // ★ 결정 548 — 잠긴 짝 인기 자리는 선택지 변경 응답으로도 작업 재료를 주지 않는다(위 SELECT 칸 목록은 회귀가드 고정 — 따로 읽는다).
    { const { rows: q } = await client.query(
        `SELECT p.pair_application_id, n.status AS normal_status FROM campaign_applications p
           LEFT JOIN campaign_applications n ON n.id = p.pair_application_id WHERE p.id = $1`, [app.id]);
      if (q[0] && q[0].pair_application_id != null && q[0].normal_status !== 'submitted') {
        await client.query('ROLLBACK');
        return res.status(403).json({ ok: false, reason: 'pair_locked', error: '일반상품 구매양식을 먼저 제출해 주세요.' });
      } }
    // ★ 결정 321: Q&A 신청은 상품의 그날 자리 하나에 묶여 있다 — 상품을 바꾸려면 취소 후 다시 신청한다(자리 갈아타기 없음).
    { const { rows: q } = await client.query('SELECT qna_slot_id, booking_slot_id FROM campaign_applications WHERE id=$1', [app.id]);
      if (q[0] && q[0].qna_slot_id != null) {
        await client.query('ROLLBACK');
        return res.status(409).json({ ok: false, reason: 'qna_option_locked', error: 'Q&A 참여는 상품을 바꿀 수 없어요. 취소 후 다시 신청해주세요.' });
      }
      // ★ 결정 409: 예약 신청은 고른 날의 자리에 묶여 있다 — 매장 하나라 바꿀 상품도 없다(날짜를 바꾸려면 취소 후 다시 신청).
      if (q[0] && q[0].booking_slot_id != null) {
        await client.query('ROLLBACK');
        return res.status(409).json({ ok: false, reason: 'booking_option_locked', error: '예약 참여는 바꿀 수 없어요. 날짜를 바꾸려면 취소 후 다시 신청해주세요.' });
      } }
    // ★ 결정 434: 영수증리뷰 참여는 영수증 한 장에 묶여 있다 — 매장 하나라 바꿀 상품이 없다(위 SELECT 칸 목록은 회귀가드 고정 — 따로 읽는다).
    { const { rows: q } = await client.query('SELECT receipt_pool_id FROM campaign_applications WHERE id=$1', [app.id]);
      if (q[0] && q[0].receipt_pool_id != null) {
        await client.query('ROLLBACK');
        return res.status(409).json({ ok: false, reason: 'receipt_option_locked', error: '영수증리뷰 참여는 바꿀 수 없어요.' });
      } }
    // ★ 결정 289 — 지금 고른 개수(위 SELECT 칸 목록은 회귀가드가 고정 — 같은 tx·이미 잠근 행이라 따로 읽는다)
    { const { rows: q } = await client.query('SELECT purchase_qty FROM campaign_applications WHERE id=$1', [app.id]); app.purchase_qty = q[0] ? q[0].purchase_qty : null; }
    if (!newKey) newKey = app.option_key || null;   // 개수만 바꾸는 요청 — 옵션은 그대로
    const optionChanging = newKey !== (app.option_key || null);
    if (!optionChanging && (wantQty === null || wantQty === (app.purchase_qty == null ? null : Number(app.purchase_qty)))) {
      await client.query('COMMIT'); return res.json({ ok: true, optionKey: newKey, purchaseQty: app.purchase_qty == null ? null : Number(app.purchase_qty), unchanged: true });
    }
    let ov = null;
    if (optionChanging) {

    // 새 옵션: 활성 + 잔여/오늘 확인 (전환 대상은 자기 홀드를 포함하지 않음 = 기존 옵션에 계수돼 있음 → 순증 판정 정확)
    // ★ 결정 212: 순차진행 판정은 선택지 **전체 순서**가 있어야 하고, 내 홀드는 원래 선택지에서 뺀 상태로 본다
    //   (내 홀드가 앞 선택지 마지막 자리를 채운 채 판정하면 뒤가 열린 것처럼 보인다 — Codex P1). 단일 출처 _optionChangeViews.
    const { rows: allOptRows, views: changeViews } = await _optionChangeViews(client, id, app, now);
    const target = allOptRows.find(o => o.opt_key === newKey);
    if (!target || target.status !== 'active') {
      await client.query('ROLLBACK');
      return res.status(400).json({ ok: false, reason: 'option_invalid', error: '선택한 옵션을 찾을 수 없어요.' });
    }
    ov = changeViews.find(v => v.optKey === newKey);   // 변경은 캠페인 open 무관(이미 참여중)
    if (ov.status !== 'open') {
      await client.query('ROLLBACK');
      if (ov.status === 'waiting') {
        return res.status(409).json({ ok: false, reason: 'option_waiting', option: _publicOptionView(ov), error: _waitingMsg(ov) });
      }
      if (ov.status === 'paused') {   // ★ 결정 229: 품절 일시 멈춤 — 마감과 다른 말(담당자가 다시 열 수 있다)
        return res.status(409).json({ ok: false, reason: 'option_paused', option: _publicOptionView(ov), error: '지금은 품절로 잠시 멈춘 상품이에요. 다른 상품을 선택해주세요.' });
      }
      const reason = ov.status === 'soldout' ? 'option_soldout' : (ov.status === 'today_done' ? 'option_today_done' : 'option_closed');
      return res.status(409).json({ ok: false, reason, option: _publicOptionView(ov), error: '선택한 옵션은 마감되었어요. 다른 옵션을 선택해주세요.' });
    }

    }   // optionChanging

    /* ★★ 결정 289 — 바뀐 선택지(또는 같은 선택지의 다른 개수)의 구매수량 단계 자리. 내 기록은 빼고 본다.
       개수를 안 보냈으면 지금 개수를 유지해 본다(새 옵션에 그 단계가 없으면 tier_required — 화면이 다시 고르게 한다). */
    const tierVerdict = await campaignQtyTiers.judge(client, id, newKey, wantQty !== null ? wantQty : app.purchase_qty, { excludeAppId: app.id });
    if (tierVerdict && !tierVerdict.ok) {
      await client.query('ROLLBACK');
      return res.status(tierVerdict.status).json({ ok: false, reason: tierVerdict.reason, error: tierVerdict.error, qtyTiers: tierVerdict.views.map(_publicTierView) });
    }

    if (optionChanging) {
    // 원자 전환: 여전히 내 유효 홀드일 때만(경합 시 0행 → 기존 유지)
    const upd = await client.query(
      `UPDATE campaign_applications SET option_key=$4
        WHERE id=$1 AND campaign_id=$2 AND hold_token=$3 AND status='applied' AND expires_at > NOW()
        RETURNING id`,
      [app.id, id, token, newKey]);
    if (!upd.rows.length) { await client.query('ROLLBACK'); return res.status(409).json({ ok: false, reason: 'not_changeable', error: '옵션 변경에 실패했어요. 다시 시도해주세요.' }); }
    }
    // ★ 결정 289 — 개수·금액은 별도 조건부 UPDATE(위 옵션 전환 문장은 회귀가드가 글자 그대로 고정 — 만료 미연장)
    const nextQty = tierVerdict ? tierVerdict.qty : null, nextAmt = tierVerdict ? tierVerdict.amount : null;
    if (optionChanging || nextQty !== (app.purchase_qty == null ? null : Number(app.purchase_qty))) {
      const tu = await client.query(
        `UPDATE campaign_applications SET purchase_qty=$4, qty_tier_amount=$5
          WHERE id=$1 AND campaign_id=$2 AND hold_token=$3 AND status='applied' AND expires_at > NOW()
          RETURNING id`,
        [app.id, id, token, nextQty, nextAmt]);
      if (!tu.rows.length) { await client.query('ROLLBACK'); return res.status(409).json({ ok: false, reason: 'not_changeable', error: '구매수량 변경에 실패했어요. 다시 시도해주세요.' }); }
    }
    await client.query('COMMIT');
    logger.info(`[campaign/change-option] camp=${id} app=${app.id} ${app.option_key || '∅'}→${newKey || '∅'} qty=${app.purchase_qty || '∅'}→${nextQty || '∅'} phone8=***${p8.slice(-4)}`);
    return res.json({ ok: true, optionKey: newKey, previousOptionKey: app.option_key || null, option: ov,
      purchaseQty: nextQty, qtyTierAmount: nextAmt, qtyTiers: tierVerdict ? tierVerdict.views.map(_publicTierView) : [] });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    return next(err);
  } finally {
    client.release();
  }
});

// 참여형(홀드) 신청 — 원자 검사+홀드 생성 (레드-블루-심판 최종 구조)
//   잠금 계층(고정): ① recruit_campaigns 행 FOR UPDATE → ② owner advisory(xact) → ③ 명의 phone8 advisory(xact) → ④ INSERT.
//   주문확정(confirmHoldInTx)·수동확정도 ①을 먼저 잡으므로 write-skew(레드 #3)와 교착이 동시에 제거된다.
//   클래스 순서(캠페인 행 < owner < 명의)가 전역 고정 + tx당 클래스별 1락 = 순환 대기 불가.
// ★ 타계정 추가참여(063, PRD §09): subName/subPhone 존재 = 타계정 명의 참여. 홀드는 계속 "명의 phone8"로
//   키잉(uq_campaign_apps_active_hold 무변경 = §02 명의당 1건), 소유자 귀속은 owner_phone8 신설 컬럼.
/** ★ 결정 289 — 리뷰어에게 보내는 단계 보기. 금액은 참여 후 공개(결정 041 원칙) → 참여 전 응답에는 싣지 않는다. */
function _publicTierView(v) {
  return { qty: v.qty, status: v.status, remaining: v.remaining, buyMethod: v.buyMethod };
}

/** ★ 결정 409 — 예약 날짜 거절 문구(서버 판정 단일 출처 · 화면 _APPLY_REASON_TEXT 와 같은 뜻). */
/* ★ 결정 434 — 영수증리뷰 참여 거절 문구(모두 409 · 영수증 미점유). */
const _RECEIPT_APPLY_MSG = {
  receipt_sold_out: '영수증이 모두 나갔어요 — 이 공고는 마감됐어요.',
  receipt_place_unknown: '매장 정보를 불러오지 못했어요. 잠시 후 다시 시도해 주세요.',
  // ★ 결정 485 — 참여 일정(그날 참여 한도). 키 = 상태 엔진의 stateReason(사용자 확정 2026-12-14)
  rest_day: '오늘은 참여일이 아니에요. 다음 참여일에 다시 와 주세요.',
  receipt_day_full: '오늘 받을 수 있는 참여가 모두 찼어요 — 금일 완료예요. 다음 참여일에 다시 와 주세요.',
  schedule_ended: '참여 일정이 모두 끝났어요.',
  receipt_schedule_unknown: '참여 일정을 확인하지 못했어요. 잠시 후 다시 시도해 주세요.',
};
/** ★ 영수증 신청 거절 사유·문구 한 곳(결정 434 · 485) — 영수증이 아니면 호출하지 않는다. 열려 있으면 null.
 *  · soft_full + receipt_schedule_unknown(결정 485): 일정을 못 읽음 = 닫힘 — 「영수증이 다 나간 것」과 문구가 다르다
 *  · soft_full 그 밖: 영수증 다 나감 = 「마감」(결정 434) · 일정 상태(rest_day·receipt_day_full·schedule_ended): 서버 상태 사유 그대로 */
function _receiptApplyRefusal(st) {
  if (st.state === 'soft_full') return st.stateReason === 'receipt_schedule_unknown'
    ? { reason: 'receipt_schedule_unknown', error: _RECEIPT_APPLY_MSG.receipt_schedule_unknown }
    : { reason: 'receipt_sold_out', error: _RECEIPT_APPLY_MSG.receipt_sold_out };
  return _RECEIPT_APPLY_MSG[st.stateReason] ? { reason: st.state, error: _RECEIPT_APPLY_MSG[st.stateReason] } : null;
}
const _BOOKING_DATE_MSG = {
  booking_date_required: '방문할 날짜를 먼저 골라 주세요.',
  booking_date_invalid: '날짜를 읽지 못했어요. 새로고침 후 다시 골라 주세요.',
  booking_date_closed: '오늘·지난 날짜는 고를 수 없어요. 내일 이후 날짜를 골라 주세요.',
  booking_date_full: '그 날짜는 자리가 모두 찼어요. 다른 날짜를 골라 주세요.',
};

/* ★ 결정 548 — inj = { client, expiresAt, pairNormalAppId } 는 함께 신청(/pair/apply)만 넘긴다.
     client = 바깥 트랜잭션을 감싼 연결(BEGIN/COMMIT/ROLLBACK·release 를 삼킴) · expiresAt = 두 건 공통 마감 ·
     pairNormalAppId = 이 건이 그 일반 신청의 짝 인기 자리(참여권 문을 건너뛰고 뒤이은 UPDATE 로 짝을 새긴다).
     inj 가 없으면 `/:id/apply` 동작·질의 순서·응답은 종전과 같다. 문(gate) 사본을 만들지 않는다(완화 금지). */
async function _applyParticipation(req, res, next, campPre, inj) {
  const id = campPre.id;
  const name = String(req.body.name || '').trim().slice(0, 100);
  const rawPhone = String(req.body.phone || '').trim().slice(0, 40);
  const p8 = rawPhone.replace(/\D/g, '').slice(-8);          // = 로그인 소유자 p8 (기존 의미 유지)
  if (!name) return res.status(400).json({ ok: false, error: '이름을 입력해주세요.' });
  if (p8.length !== 8) return res.status(400).json({ ok: false, error: '연락처를 정확히 입력해주세요.' });

  // ★ 타계정 참여 요청 신호(063): 서버가 소유자의 sub_accounts로 명의를 재검증(임의 명의 위조 차단)
  const subName = String(req.body.subName || '').trim().slice(0, 100);
  const subPhoneRaw = String(req.body.subPhone || '').trim().slice(0, 40);
  const isSubApply = !!(subName || subPhoneRaw);
  const subP8 = subPhoneRaw.replace(/\D/g, '').slice(-8);

  // ★★ 블로그체험단(101): 블로그 공고는 **블로그 주소가 참여의 조건**이다 — 그 값이 있어야
  //   담당자가 누구를 뽑았는지·어디에 글이 올라올지 알 수 있다. 리뷰체험단은 이 칸 자체가 없다.
  //   ★ 잠금(pool.connect) **앞**에서 막는다 = 자리 미점유(내정보 게이트와 같은 규율) + 커넥션 무점유.
  //   ★ 판정은 `workKindContext`(공고 > 탭, 60초 캐시) 단일 출처 — 규칙 사본 0.
  //   ★ **판정 실패·리뷰체험단은 종전 동작 그대로**(모르면 요구하지 않는다 — 멀쩡한 참여를 막는 쪽이 더 나쁘다).
  let blogUrlIns = null;
  let blogApply = false;   // ★ 127: 이 신청이 블로그체험단인가(승인제 분기의 근거)
  let qnaApply = false;    // ★ 결정 321 3단계: Q&A체험단 — 신청 때 그날 자리 하나를 묶는다
  let bookingApply = false;   // ★ 결정 409: 네이버예약리뷰 — 신청 때 리뷰어가 고른 날의 자리 하나를 묶는다
  let bookingDate = null;
  let receiptApply = false;   // ★ 결정 434: 영수증리뷰 — 참여하는 순간 안 쓴 영수증 한 장을 묶는다(날짜 고르기 없음)
  {
    let _kind = null;
    try {
      _kind = resolveWorkKind({
        campaignKind: campPre.work_kind,
        // ★ recruit_campaigns 는 linked_sheet_id 다(work_orders 의 linked_tab_sheet_id 아님 — 종전엔 늘 undefined 라 탭 값을 못 봤다)
        tabKind: await tabWorkKind({ sheetId: campPre.linked_sheet_id, tabName: campPre.linked_tab_name, ...(inj ? { client: inj.client } : {}) }),
      });
    } catch (_) { _kind = null; }
    /* ★★ 결정 404 안전벨트 — 아직 준비 안 된 종류(네이버예약리뷰) 공고에는 신청을 받지 않는다(잠금·자리 잡기 **전**).
       1단계엔 그런 공고가 생길 수 없지만(저장 입구가 거절), 생기면 상품 리뷰 홀드·구매양식으로 흘러가는 것을 막는다.
       판정 실패(null)는 종전 동작 그대로. */
    if (!isWorkKindReady(_kind)) {
      return res.status(409).json({ ok: false, reason: 'work_kind_not_ready',
        error: '이 공고는 아직 참여를 받을 준비가 안 됐어요. 운영자에게 문의해주세요.' });
    }
    /* ★ 결정 409: 예약 공고 — 고른 날짜 형식·오늘 이후(기본 내일부터)를 잠금 **앞**에서 본다(자리 미점유).
         그 날 자리가 남았는지는 잠금 안에서 자리 묶기가 다시 본다(fail-closed). */
    if (isBookingKind(_kind)) {
      bookingApply = true;
      const chk = bookingSlots.checkBookingDate(req.body.bookingDate, new Date());
      if (!chk.ok) {
        return res.status(409).json({ ok: false, reason: chk.reason, error: _BOOKING_DATE_MSG[chk.reason] || '방문할 날짜를 다시 골라 주세요.' });
      }
      bookingDate = chk.date;
    }
    if (isReceiptKind(_kind)) receiptApply = true;
    if (isQnaKind(_kind)) {
      qnaApply = true;
      // ★ 23:50(KST) 부터 새 신청을 받지 않는다 — 자정에 그날 자리가 끝나 10분 안에 못 쓰고 풀리는 자리를 만들지 않는다(확정 7).
      if (qnaSlots.qnaApplyClosed(new Date())) {
        return res.status(409).json({ ok: false, reason: 'qna_day_closing',
          error: '오늘 Q&A 신청은 마감됐어요(밤 11시 50분). 내일 다시 참여해주세요.' });
      }
    }
    if (isBlogKind(_kind)) {
      blogApply = true;
      const raw = String(req.body.blogUrl || '').trim().slice(0, 500);
      if (!isPostUrl(raw)) {
        return res.status(403).json({
          ok: false, reason: 'blog_url_required',
          error: `블로그 주소를 입력해주세요 (${BLOG_URL_HINT})`,
        });
      }
      blogUrlIns = raw;
    }
  }

  /* ★★ 결정 571 — 공고별 줄은 연결을 빌리기 **전**에 선다(완화 금지). 기다리는 신청이 연결을 쥐면 정원이 큰 공고가 열릴 때
       풀이 바닥난다. 함께 신청(inj)은 이미 바깥 연결이 있어 서지 않는다. 초과 모집을 막는 것은 여전히 아래 행 잠금이다. */
  let turn = null;
  if (!inj) {
    turn = await applyQueue.enter(id, res);
    if (!turn.ok) {
      if (turn.gone) return;   // 손님이 떠났다 — 자리를 잡지 않는다
      // reason 을 싣지 않는다 — 화면(campaign.html _campTempFail)이 「잠시 후 다시」로 보인다.
      return res.status(503).json({ ok: false, code: 'apply_busy', error: '지금 신청이 몰려 순서를 기다리다 시간이 지났어요. 잠시 후 다시 눌러 주세요.' });
    }
  }

  // ★ 연결 실패도 답이 나가야 한다 — `/:id/apply` 는 이 함수를 await 없이 돌려줘 여기서 던지면 아무도 받지 않는다(Express 4).
  //   retryLater = 공통 오류 처리기가 503·reason 없음으로 답한다(화면이 「잠시 후 다시」+ 잡힌 자리 확인).
  const client = inj ? inj.client : await pool.connect().catch((e) => { turn.release(); e.status = 503; e.retryLater = true; next(e); });
  if (!client) return;
  try {
    // ★ 연결을 얻는 데도 10초까지 걸린다 — 그 사이 떠난 손님 앞으로는 자리를 잡지 않는다(연결·차례는 아래 finally 가 돌려준다).
    if (!inj && applyQueue.gone(res)) return;
    await client.query('BEGIN');
    // ① 캠페인 행 잠금 — 이 캠페인의 모든 신청/확정 쓰기 직렬화(READ COMMITTED write-skew 원천 차단)
    const { rows: cRows } = await client.query('SELECT * FROM recruit_campaigns WHERE id = $1 FOR UPDATE', [id]);
    if (!cRows.length) { await client.query('ROLLBACK'); return res.status(404).json({ ok: false, error: '캠페인을 찾을 수 없습니다.' }); }
    const camp = cRows[0];
    const now = new Date();
    /* ★ 결정 321: Q&A 여부는 잠금 앞(60초 캐시)에서 정했다 — 잠근 공고 행으로 한 번 더 맞춰 본다.
         갈리면(그 사이 공고·탭 종류가 바뀜) 어느 쪽으로도 진행하지 않는다(fail-closed) — Q&A 탭에 구매 홀드가,
         구매 탭에 Q&A 자리 묶기가 들어가지 않게.
         ★ 결정 571 — 잠금을 쥔 채 **풀을 부르지 않는다**(풀이 바닥나면 잠금을 기다리는 신청들이 연결을 쥐고 있어 서로 막힌다).
           캐시가 살아 있으면 문장 0, 끝났으면 이 연결로 SAVEPOINT 안에서 읽는다(실패 = 모름 · tx 는 산다). */
    {
      let _lockedKind = null;
      try {
        _lockedKind = resolveWorkKind({
          campaignKind: camp.work_kind,
          tabKind: await tabWorkKindInTx({ sheetId: camp.linked_sheet_id, tabName: camp.linked_tab_name, client }),
        });
      } catch (_) { _lockedKind = null; }
      if (_lockedKind && (isQnaKind(_lockedKind) !== qnaApply || isBookingKind(_lockedKind) !== bookingApply || isReceiptKind(_lockedKind) !== receiptApply)) {
        await client.query('ROLLBACK');
        return res.status(409).json({ ok: false, reason: 'kind_changed', error: '공고 정보가 방금 바뀌었어요. 새로고침 후 다시 참여해주세요.' });
      }
    }

    // ★ 타계정 게이트 1(063): 명의 형식 + 같은번호 배제(phone8=시스템 신원키 보호)
    //   ★★ 2026-10-05 사용자 확정 — 공고 설정은 두 가지뿐이다: 「1인 1회」(multi_account_mode=false)
    //     / 「타계정 허용」(true). 종전 「타계정 금지」는 없어졌다 — 1인 1회 공고도 **타계정 이름으로
    //     참여할 수 있고**, 대신 그 사람(소유자) 기준으로 한 번만 참여한다(아래 '1인 1회 게이트').
    //     계기: 같은 번호 타계정 이름으로 참여는 통과시키고 구매양식 제출에서 막아 자리가 날아갔다(박윤미 건).
    const onePerPerson = camp.multi_account_mode !== true;
    if (isSubApply) {
      if (subP8.length !== 8 || !subName) {
        await client.query('ROLLBACK');
        return res.status(400).json({ ok: false, reason: 'sub_invalid', error: '타계정 이름과 전화번호를 확인해주세요.' });
      }
      if (subP8 === p8) {
        await client.query('ROLLBACK');
        return res.status(409).json({ ok: false, reason: 'sub_shares_owner_phone', error: '본계정과 같은 번호의 타계정은 별도 참여할 수 없어요.' });
      }
    }

    // 명의 신원(홀드 키) = 타계정이면 서브 p8, 아니면 본인 p8 — 이후 모든 명의-키 게이트가 이 값 사용
    const holdP8 = isSubApply ? subP8 : p8;

    // ② owner advisory(xact) — 소유자 합산 상한(§09-2 동시 10건)의 write-skew 차단.
    //   교차 캠페인 동시 apply도 소유자 단위로 직렬화(캠페인 행 락은 캠페인별이라 이 락이 필요).
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('camp_hold_owner:' || $1::text))`, [p8]);
    // ③ 명의 phone8 advisory(xact) — 교차 캠페인 명의 홀드 상한의 동시성(항상 owner 락 뒤 = 교착 불가)
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('camp_hold_phone:' || $1::text))`, [holdP8]);

    // 잠금 후 신선 재집계 → 상태 게이트(open만 통과; READ COMMITTED 문장별 새 스냅샷이 선행 커밋 반영)
    // 같은 작업표에 재발행 공고가 여럿이면 공통 정원을 보므로, 공고별 행 락만으로는 교차 신청이
    // 동시에 통과할 수 있다. 탭 키 xact 락으로 표 기준 일일 정원 판정을 하나로 직렬화한다.
    if (camp.linked_sheet_id && camp.linked_tab_name) {
      await client.query(
        // 두 int 키 advisory lock: 작업표 ID에는 네임스페이스를 붙이고, 탭명은 별도 키로 둔다.
        // PostgreSQL text에는 NUL(0x00)을 넣을 수 없으므로 문자열 구분자로 E'\\000'을 쓰면 안 된다.
        `SELECT pg_advisory_xact_lock(hashtext('camp_tab_daily:' || $1::text), hashtext($2::text))`,
        [camp.linked_sheet_id, camp.linked_tab_name]);
    }
    const countsMap = await fetchCampaignCounts(client, [id], now);
    const stateCounts = await _withFreshTableTodayFilled(client, camp, countsMap.get(id), now);
    /* ★ 결정 485(PR #1956 리뷰 ①) — 영수증 공고인데 남은 영수증 조회가 실패했으면(재료 null) 참여 일정(그날 한도)도 상태 엔진에 못 간다 →
         일반 정원으로 떨어져 한도를 넘겨 영수증을 내주게 된다. 잠금 안 신선 재집계가 알 수 없으면 닫는다(fail-closed · 영수증 한 장 점유 0 · 다시 시도하면 열린다). */
    if (receiptApply && countsMap.get(id) && countsMap.get(id).receiptUnknown) {
      await client.query('ROLLBACK');
      return res.status(409).json({ ok: false, reason: 'receipt_schedule_unknown', error: _RECEIPT_APPLY_MSG.receipt_schedule_unknown });
    }
    const weekend = weekendPublicationState(camp, now, countsMap.get(id) && countsMap.get(id).plans);
    if (weekend.blocked) {
      await client.query('ROLLBACK');
      return res.status(403).json({
        ok: false,
        reason: weekend.reason,
        closedKind: weekend.closedKind || 'weekend',
        resumesOn: weekend.resumesOn,
        error: weekend.message,
      });
    }
    // ★ 카드 표시와 동일한 일정을 참여 게이트에도 적용(불일치 = 오픈처럼 보이는데 참여 거부 / 그 반대).
    //   1분 캐시라 보통 추가 쿼리 없음. 잠금 커넥션(client)으로 읽어 커넥션 고갈 교착을 피한다.
    const schedMap = await deriveSchedules(client, tabsOfCampaigns([camp]), now);
    const activeSchedule = scheduleFor(schedMap, camp);
    const totalUsage = totalQuotaUsage(camp, stateCounts, activeSchedule);
    // 주문 원장 게이트가 켜진 연결 공고는 총량을 확인하지 못한 상태에서 새 자리를 내주지 않는다.
    // 읽기·기존 주문 확정은 계속 가능하고, 신규 참여만 잠시 재시도를 요청한다.
    if (!totalUsage.known) {
      await client.query('ROLLBACK');
      return res.status(503).json({
        ok: false,
        reason: 'quota_unknown',
        error: '총 모집 완료 여부를 확인하지 못했습니다. 잠시 후 다시 시도해주세요.',
      });
    }
    const st = computeCampaignState(camp, stateCounts, now, activeSchedule);
    if (st.state !== 'open') {
      await client.query('ROLLBACK');
      const rr = receiptApply && _receiptApplyRefusal(st); if (rr) return res.status(409).json({ ok: false, reason: rr.reason, state: st, error: rr.error });   // 영수증 거절 사유·문구 = _receiptApplyRefusal 하나
      return res.status(409).json({ ok: false, reason: st.state, state: st, error: '지금은 신청할 수 없습니다.' });
    }
    // ★★ 결정 259: 공고 전체 품절 멈춤 — 상태 엔진은 그대로 두고(하루 인원·앞날 예상 불변) **새 신청만** 여기서 막는다.
    //   상품별 멈춤(option_paused)과 같은 자리·같은 규율. 끄는 스위치(CAMPAIGN_OPTION_PAUSE=0)면 열림(fail-open — 184 와 같다).
    if (camp.soldout_paused_at && _optionPause().ENABLED) {
      await client.query('ROLLBACK');
      return res.status(409).json({ ok: false, reason: 'campaign_paused', error: '지금은 품절로 잠시 멈춘 공고예요. 다시 열리면 참여할 수 있어요.' });
    }

    // ★ 상품옵션 게이트(061): 옵션이 "등록된" 캠페인이면 선택 필수(전부 마감이어도 option_key=NULL 우회 금지, 리뷰 #3).
    //   옵션 미등록 캠페인만 현행 경로(NULL). 캠페인 행 FOR UPDATE 안이라 옵션 카운트도 직렬화 — 소진 경합 없음.
    let chosenOpt = null;
    {
      const { rows: allOpts } = await client.query(
        `SELECT opt_key, pay_amount, recruit_total, daily_limit, status, paused_at
           FROM campaign_options WHERE campaign_id = $1 ORDER BY (status='closed'), sort_order, id`, [id]);
      // ★★ 옵션 공고 판정은 **살아있는 옵션 기준**(`liveOptions` 단일 출처, 2026-08-07 우레온 건).
      //   종전엔 closed 포함 `allOpts.length` 로 판정해, 관리자가 잘못 생긴 옵션을 정리(마감)하면
      //   그 코드로 **공고가 영구 잠겼다**(참여자 있는 옵션은 삭제 대신 closed 보존이라 되돌릴 방법이 없었다).
      //   closed 만 남은 공고 = 옵션 구조가 정리된 공고 → 옵션 없이 참여(chosenOpt=null).
      //   ★ soldout·today_done 은 activeOpts 에 그대로 남아 아래 게이트가 종전대로 차단한다(완화 아님).
      const activeOpts = liveOptions(allOpts);
      if (activeOpts.length) {
        const wantKey = _normOptKey(req.body.optionKey);
        if (!wantKey) {
          await client.query('ROLLBACK');
          return res.status(400).json({ ok: false, reason: 'option_required', error: '참여할 옵션을 선택해주세요.', options: activeOpts.map(o => o.opt_key) });
        }
        chosenOpt = activeOpts.find(o => o.opt_key === wantKey) || null;
        if (!chosenOpt) {
          await client.query('ROLLBACK');
          return res.status(400).json({ ok: false, reason: 'option_invalid', error: '선택한 옵션을 찾을 수 없어요. 새로고침 후 다시 선택해주세요.' });
        }
        const optCounts = await fetchOptionCounts(client, id, now);
        // ★ 결정 212: 순차진행이면 앞 선택지가 찰 때까지 뒤 선택지는 waiting(목록 뷰 단일 출처로 계산).
        const sequential = sequentialFor(await fetchSequentialCampaignIds(client, [id]), id);   // ★ 결정 228
        const ov = computeOptionViews(allOpts, optCounts, st, { sequential }).find(v => v.optKey === chosenOpt.opt_key);
        if (ov.status !== 'open') {
          await client.query('ROLLBACK');
          if (ov.status === 'waiting') {
            return res.status(409).json({ ok: false, reason: 'option_waiting', option: _publicOptionView(ov), error: _waitingMsg(ov) });
          }
          if (ov.status === 'paused') {   // ★ 결정 229: 품절 일시 멈춤 — 마감과 다른 말(담당자가 다시 열 수 있다)
            return res.status(409).json({ ok: false, reason: 'option_paused', option: _publicOptionView(ov), error: '지금은 품절로 잠시 멈춘 상품이에요. 다른 상품을 선택해주세요.' });
          }
          const reason = ov.status === 'soldout' ? 'option_soldout' : (ov.status === 'today_done' ? 'option_today_done' : 'option_closed');
          return res.status(409).json({ ok: false, reason, option: _publicOptionView(ov), error: '선택한 옵션은 마감되었어요. 다른 옵션을 선택해주세요.' });
        }
      }
    }

    /* ★★ 결정 289 — 인당 구매수량 단계 게이트. 고른 선택지에 단계 표가 있으면 개수(purchaseQty)를 받아 그 단계 자리를 본다.
       같은 캠페인 행 잠금 안이라 마지막 한 자리를 두 사람이 동시에 잡지 못한다. 단계 없는 공고는 조회 1번 뒤 그대로 통과.
       ★ SAVEPOINT 로 감싸지 않는다 — 옵션 게이트와 같이 실패하면 막힌다(표 존재는 필수 스키마 검사가 보장). */
    let qtyTierPick = null;
    if (!blogApply && !qnaApply && !bookingApply && !receiptApply) {   // Q&A 는 구매가 없다(321) — 개수 단계도 없다 · 예약리뷰도 개수 단계 없음(409)
      const verdict = await campaignQtyTiers.judge(client, id, chosenOpt ? chosenOpt.opt_key : null, req.body.purchaseQty);
      if (verdict && !verdict.ok) {
        await client.query('ROLLBACK');
        return res.status(verdict.status).json({ ok: false, reason: verdict.reason, error: verdict.error, qtyTiers: verdict.views.map(_publicTierView) });
      }
      if (verdict) qtyTierPick = verdict;
    }

    // 등록 리뷰어만(레드 #12) — 조회 대상은 항상 "소유자"(로그인 p8). ★ 063: sub_accounts 동봉(명의 검증용)
    const reg = await client.query(
      `SELECT id, name, phone, phone8, address, bank_name, bank_account, account_holder, sub_accounts
         FROM reviewers WHERE phone8 = $1 LIMIT 1`, [p8]);
    if (!reg.rows.length) {
      await client.query('ROLLBACK');
      return res.status(403).json({ ok: false, reason: 'not_registered', error: '리뷰어 등록 후 참여할 수 있어요.' });
    }

    // ★ 공고별 참여 리뷰어 게이트(091) — 홀드 생성 전 차단 = 자리 미점유·당일 참여권 무손실.
    //   판정 단일 출처 = utils/reviewerGate(공고별 allow > block > 전역 옵트인). 키는 소유자(로그인) p8 —
    //   타계정 명의 차단은 후속(문서화된 한계). 기존 홀드·확정 건은 건드리지 않는다(사용자 확정 Q1).
    //   ★★ SAVEPOINT 격리(082 규율): 테이블 부재·조회 실패가 tx 를 abort 시켜 참여를 죽이면 안 된다.
    //   fail-open — 막는 기능의 오류로 정상 참여가 막히는 쪽이 못 막는 것보다 나쁘다(신원게이트와 같은 규율).
    if (require('../utils/reviewerGate').gateEnabled()) {
      let gateDecision = null;
      try {
        await client.query('SAVEPOINT rg_gate');
        const { checkApplyGate } = require('../services/reviewerGate.service');
        gateDecision = await checkApplyGate(client, id, p8);
        await client.query('RELEASE SAVEPOINT rg_gate');
      } catch (e) {
        try { await client.query('ROLLBACK TO SAVEPOINT rg_gate'); } catch (_e) { /* noop */ }
        logger.warn('[reviewerGate] apply 판정 실패(fail-open): ' + e.message);
      }
      if (gateDecision && gateDecision.blocked) {
        await client.query('ROLLBACK');
        // gate:'closed' = 마감 위장(프론트가 실제 마감 화면과 동일 렌더) / 'policy' = 사유 고지
        return res.status(403).json({ ok: false, reason: 'reviewer_blocked', gate: gateDecision.gate, error: gateDecision.message });
      }
    }

    /* ★★ 결정 523 — 차단한 계좌를 쓰는 사람(이름·번호를 바꿔 다시 가입한 경우)은 「마감」으로 거절한다. 홀드 생성 전 = 자리 미점유.
         차단 사실을 말하지 않는다(다른 계좌를 쓰라고 알려 주는 셈). 판정 실패는 통과(fail-open · SAVEPOINT 격리) — 새는 건은 입금 보류가 잡는다. */
    {
      let acctBlocked = false;
      try {
        await client.query('SAVEPOINT acct_block');
        acctBlocked = await require('../services/accountBlock.service').applyBlocked(client, { campaignId: id, reviewer: reg.rows[0] });
        await client.query('RELEASE SAVEPOINT acct_block');
      } catch (e) {
        acctBlocked = false;
        try { await client.query('ROLLBACK TO SAVEPOINT acct_block'); } catch (_e) { /* noop */ }
        logger.warn('[accountBlock] apply 판정 실패(fail-open): ' + e.message);
      }
      if (acctBlocked) {
        await client.query('ROLLBACK');
        return res.status(403).json({ ok: false, reason: 'reviewer_blocked', gate: 'closed', error: require('../utils/reviewerGate').GATE_MESSAGES.closed });
      }
    }

    // ★ M2 변경①: 내정보 완비 게이트를 "참여 시점"으로 전진 — 구매양식 신원게이트(#272)가 제출 순간
    //   차단하면 리뷰어는 이미 결제 후 15분 홀드 안에서 막힌다(돈 쓴 뒤 좌절 + 당일 재참여 불가).
    //   여기서 미리 막으면 홀드 미생성 = 자리 미점유 = 당일 참여권 무손실. 제출 단계 검사는 안전망으로 유지.
    //   ★ 063: 판정 기준은 항상 "소유자"(타계정 프로필은 제출측 SUB 자동보강이 담당, §02 신원확인 재사용)
    {
      // ★ 조각 5(결정 181): 주소는 참여 뒤 구매양식에서 캡처 주소로 받는다 — 여기서는 요구하지 않는다.
      const { participationProfileMissing } = require('../services/identity.service');
      const missing = participationProfileMissing(reg.rows[0]);
      if (missing.length) {
        await client.query('ROLLBACK');
        return res.status(403).json({
          ok: false, reason: 'profile_missing', missing,
          error: `내 정보를 먼저 등록해주세요: ${missing.join(', ')} — 참여 후 제한시간 안에 제출까지 끝나야 해서, 미리 등록이 필요해요.`,
        });
      }
    }

    // ★ 타계정 게이트 2(063): 명의가 소유자의 sub_accounts에 정확일치(이름+phone8)해야 함 — 서버 검증
    let subEntry = null;
    if (isSubApply) {
      const { findSubAccount } = require('../services/identity.service');
      const hit = findSubAccount(reg.rows[0].sub_accounts, subName, subP8);
      if (!hit) {
        await client.query('ROLLBACK');
        return res.status(403).json({ ok: false, reason: 'sub_not_registered',
          error: '등록된 타계정이 아니에요. 내정보 > 타계정에서 먼저 등록해주세요.' });
      }
      subEntry = hit.sub;

      // ★★ 방어 D1(사칭 차단): sub_accounts 는 "소유 증명"이 아니다 — 무인증
      //   POST /api/reviewer/profile{action:'saveSubAccounts'} 가 phone8 만 알면 배열을 통째로 덮어쓴다
      //   (번호 소유 증명 없음). 그래서 다른 소유자의 본계정·타계정·코드 신원에 등록된 번호는
      //   현재 소유자의 타명의로 못 쓴다. 충돌한 정상 사용자는 고객센터에서 귀속을 정리해야 한다.
      // 다른 소유자의 직접 등록 본계정/관리자 검증 코드 신원과 겹치면 막는다. 자유 편집 가능한
      // 다른 소유자의 sub_accounts까지 권위로 인정하면 번호를 먼저 적어 넣는 것만으로 정상 사용자를
      // 영구 차단할 수 있으므로 충돌 근거에 넣지 않는다. 개인정보 경계라 운영 스위치로 우회하지 않는다.
      const { rows: regHit } = await client.query(
        `SELECT 1
           FROM reviewers other
          WHERE other.id <> $2::uuid
            AND (
              other.phone8 = $1
              OR EXISTS (
                SELECT 1 FROM reviewer_identities ri
                 WHERE ri.owner_reviewer_id = other.id
                   AND ri.current_phone8 = $1
                   AND ri.status = 'active'
              )
            )
          LIMIT 1`, [subP8, reg.rows[0].id]);
      if (regHit.length) {
        logger.warn(`[campaign/apply] 타소유자 등록번호 명의 차단 camp=${id} owner=***${p8.slice(-4)} ` +
          `명의=***${subP8.slice(-4)}`);
        await client.query('ROLLBACK');
        return res.status(409).json({ ok: false, reason: 'sub_is_registered_reviewer',
          error: '이 번호는 다른 계정에 이미 등록되어 있어요. 본인 번호가 맞다면 고객센터로 알려주세요.' });
      }
    }

    // 코드 기반 새 쓰기는 전체 충돌정리와 bootstrap이 끝난 뒤 환경변수로만 활성화한다.
    // 활성 상태에서 코드 신원을 못 찾으면 phone8만으로 조용히 기록하지 않는다. 그렇게 하면
    // "소유자 표시에는 합산되지만 실제 참여자 제한은 불명확"한 반쪽 데이터를 만들게 된다.
    let codeIdentity = null;
    {
      const identitySvc = require('../services/reviewerIdentity.service');
      if (identitySvc.isWriteEnabled()) {
        codeIdentity = await identitySvc.resolveParticipantIdentity({
          client, ownerReviewerId: reg.rows[0].id, participantPhone8: holdP8,
        });
        if (!codeIdentity) {
          await client.query('ROLLBACK');
          return res.status(409).json({ ok: false, reason: 'participant_identity_not_ready',
            error: '참여자 코드가 아직 준비되지 않았습니다. 관리자에게 코드 등록 상태를 확인해주세요.' });
        }
      }
    }

    const dayStartIso = kstDayStartUtc(now).toISOString();

    // 이력 선검사(23505 대신 명확한 사유, 심판 J8) — "참여하기" 홀드는 당일 제한을 소진하지 않는다.
    // 구매양식이 정상 제출되어 status='submitted'가 된 건만 참여 완료로 본다.
    //   신규 사유: blocked_by_other_owner(=남이 이 번호를 명의로 선점 = 사칭/오등록 신호),
    //             same_phone_other_name(=같은번호 다른명의 A안이 phone8 키잉으로 접힌 경우의 원인 설명).
    const blk = await client.query(
      `SELECT owner_phone8, submitted_at
         FROM campaign_applications
        WHERE campaign_id = $1 AND phone8 = $2 AND status = 'submitted'
          AND (order_submission_id IS NULL OR EXISTS (
            SELECT 1 FROM order_submissions linked_os
             WHERE linked_os.id = campaign_applications.order_submission_id
               AND linked_os.deleted_at IS NULL
          ))
        ORDER BY submitted_at DESC NULLS LAST
        LIMIT 1`,
      [id, holdP8]);
    let sameCampaignSubmittedAt = null;
    if (blk.rows.length) {
      const b0 = blk.rows[0];
      const blockedByOther = !!b0.owner_phone8 && String(b0.owner_phone8) !== p8;
      if (blockedByOther) {
        await client.query('ROLLBACK');
        logger.warn(`[campaign/apply] 타소유자 선점 차단 camp=${id} 명의=***${holdP8.slice(-4)} ` +
          `선점owner=***${String(b0.owner_phone8).slice(-4)} 요청owner=***${p8.slice(-4)} status=${b0.status}`);
        return res.status(409).json({ ok: false, reason: 'blocked_by_other_owner',
          error: '이 번호는 다른 계정에서 이미 참여 신청했어요. 본인 번호가 맞다면 고객센터로 알려주세요.' });
      }
      // 같은 공고의 제출완료도 영구 차단하지 않는다. 아래 공고별 기간 판정의 폴백 시각으로 사용해
      // 제한 없음(0일)과 기간 경과 후 재참여가 실제 신청 경로에서도 그대로 동작하게 한다.
      sameCampaignSubmittedAt = b0.submitted_at;
    }

    // ★★ 1인 1회 게이트(2026-10-05) — 1인 1회 공고는 소유자 기준으로 **다른 명의**의 참여도 센다.
    //   같은 명의 재참여는 위·아래의 종전 규칙(재참여 기간)을 그대로 따르고, 여기서는 다른 명의만 본다.
    //   진행 중(유효 홀드·블로그 승인 대기) = 막음 / 제출완료 = 같은 명의와 똑같이 재참여 기간으로 판정.
    //   ★ 소유자 = 로그인 번호 OR 소유자 UUID — 관리자가 로그인 번호를 바꾼 뒤에도 옛 번호로 남은 참여를 센다.
    //   ★ 조회 실패는 fail-open(막는 기능의 오류로 정상 참여를 막지 않는다 — 재참여 기간과 같은 규율).
    if (onePerPerson) {
      try {
        await client.query('SAVEPOINT one_per_person');
        const { rows: other } = await client.query(
          `SELECT phone8, status, submitted_at
             FROM campaign_applications
            WHERE campaign_id = $1 AND phone8 <> $3
              AND (COALESCE(owner_phone8, phone8) = $2 OR owner_reviewer_id = $4::uuid)
              AND ((status = 'applied' AND expires_at > NOW())
                OR status = 'blog_pending'
                OR (status = 'submitted' AND (order_submission_id IS NULL OR EXISTS (
                      SELECT 1 FROM order_submissions os1
                       WHERE os1.id = campaign_applications.order_submission_id AND os1.deleted_at IS NULL))))
            ORDER BY (status <> 'submitted') DESC, submitted_at DESC NULLS LAST
            LIMIT 1`, [id, p8, holdP8, reg.rows[0].id]);
        // ★ 바로 구매도 센다(결정 238) — 공고 참여 없이 구매양식 링크로 낸 주문은 위 참여 표에 없다.
        //   리뷰어 카드(my-repurchase-status)와 같은 단일 출처(checkRepurchaseStatusForAccounts)로
        //   소유 증명된 다른 명의(본계정 + 코드 신원)의 이 작업 주문 이력을 재참여 기간으로 판정한다.
        //   이 조회만 실패하면 종전 판정(위 참여 표)은 그대로 살린다 — 안쪽 SAVEPOINT 로 따로 접는다.
        let directLocked = null;
        if (!other.length || other[0].status === 'submitted') {
          try {
            await client.query('SAVEPOINT one_per_person_direct');
            const { loadVerifiedOwnerPhones } = require('../services/directPurchaseParticipation.service');
            const { checkRepurchaseStatusForAccounts } = require('../utils/repurchaseGuard');
            const otherPhones = (await loadVerifiedOwnerPhones(client, {
              ownerPhone8: p8, ownerReviewerId: reg.rows[0].id,
            })).filter(x => x !== holdP8);
            if (otherPhones.length) {
              const st = await checkRepurchaseStatusForAccounts(client, {
                campaignIds: [id], phone8List: otherPhones, ownerPhone8: p8, ownerReviewerId: reg.rows[0].id,
              });
              for (const byCampaign of st.values()) {
                const s0 = byCampaign.get(String(id));
                if (s0 && s0.status === 'locked'
                  && (!directLocked || s0.availableFrom > directLocked.availableFrom)) directLocked = s0;
              }
            }
            await client.query('RELEASE SAVEPOINT one_per_person_direct');
          } catch (e) {
            directLocked = null;
            try { await client.query('ROLLBACK TO SAVEPOINT one_per_person_direct'); } catch (_e) { /* noop */ }
            logger.warn('[campaign/apply] 1인 1회 바로 구매 판정 실패(fail-open): ' + e.message);
          }
        }
        await client.query('RELEASE SAVEPOINT one_per_person');
        if (directLocked) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            ok: false, reason: 'one_per_person', availableFrom: directLocked.availableFrom,
            error: '이 공고는 1인 1회예요 — 다른 명의로 이미 참여했어요.',
          });
        }
        if (other.length) {
          const o = other[0];
          let blocked = o.status !== 'submitted';
          let availableFrom = null;
          if (!blocked && (qnaApply || bookingApply || receiptApply)) {
            blocked = true;   // ★ 결정 321(확정 3): Q&A 는 재구매 기간이 없다 — 다른 명의로 제출했으면 이 공고는 끝(같은 명의 규칙과 같다) · 예약리뷰도 같다(409)
          } else if (!blocked) {
            const { repurchaseWindowFromSubmittedAt } = require('../utils/repurchaseGuard');
            const rw = repurchaseWindowFromSubmittedAt(o.submitted_at, camp.repurchase_days, now.getTime());
            blocked = !!rw.blocked;
            availableFrom = rw.availableFrom || null;
          }
          if (blocked) {
            await client.query('ROLLBACK');
            return res.status(409).json({
              ok: false, reason: 'one_per_person', availableFrom,
              error: o.status === 'submitted'
                ? '이 공고는 1인 1회예요 — 다른 명의로 이미 참여했어요.'
                : '이 공고는 1인 1회예요 — 다른 명의로 이미 참여 중이에요.',
            });
          }
        }
      } catch (e) {
        try { await client.query('ROLLBACK TO SAVEPOINT one_per_person'); } catch (_e) { /* noop */ }
        logger.warn('[campaign/apply] 1인 1회 판정 실패(fail-open): ' + e.message);
      }
    }

    // ★ 재참여(재구매) 기간 제한 — "같은 작업(탭)" 기준(사용자 확정 2026-08-24).
    //   공고가 재발행(차수)돼도 작업 전체를 확인하고, 주문 원장이 아직 없는 레거시/비연결 공고는
    //   위에서 읽은 같은 공고 제출시각으로 폴백한다. 단일 기간 계산 = utils/repurchaseGuard.
    //   ★ 하드 차단·예외 없음(리뷰어 셀프 참여는 관리자 확인 창구가 없다 — 관리자 대신등록만 예외 허용).
    //   조회 실패는 fail-open(막는 기능의 오류로 정상 참여를 막지 않는다 — 신원게이트와 같은 규율).
    // ★ 결정 321(확정 3): Q&A 는 구매가 없어 재구매 기간을 보지 않는다 — 대신 같은 공고 같은 명의는 한 번만(제출완료 = 영구 차단).
    // ★ 결정 409: 예약리뷰도 같다 — 매장 방문 한 번(재구매 기간 대신 같은 공고 같은 명의 한 번).
    // ★ 결정 455 — 아래 거절의 `own: true` = 이 명의(본인) 자신의 확정 참여다(다른 명의 거절과 구별). 화면은 영수증·예약에서 이 신호로 「내 참여」를 되찾는다. 덧붙임 필드 — 옛 화면은 무시.
    if ((qnaApply || bookingApply || receiptApply) && sameCampaignSubmittedAt) {   // ★ 결정 434: 영수증리뷰도 같다 — 영수증 한 장 = 한 번
      await client.query('ROLLBACK');
      return res.status(409).json({ ok: false, reason: 'one_per_person', own: true,
        error: bookingApply ? '이 예약 공고에는 이미 참여했어요.' : receiptApply ? '이 영수증리뷰 공고에는 이미 참여했어요.' : '이 Q&A 공고에는 이미 참여했어요.' });
    }

    /* ★★ 결정 530 — 「타 공고 참여자 투입금지설정」을 참여하는 순간에도 본다. 저장해 둔 명단(위 rg_gate)은 오더 저장·공고 생성 때만
         만들어져, 두 지점을 함께 모집하면 그 뒤에 들어온 사람을 못 막았다(2026-12-17 14명 중복). 타계정도 같은 사람으로 본다(사용자 확정).
       ★ 사람 단위 잠금(camp_hold_owner) 안 — 두 공고를 동시에 눌러도 하나만 · 본인 확정 참여 안내(own) 뒤 — 이미 참여한 사람은 종전 안내.
       ★ 안내 = 위 게이트와 같은 「마감」 · 판정 실패는 통과(fail-open · SAVEPOINT 격리). */
    if (require('../utils/reviewerGate').gateEnabled()) {
      let excluded = false;
      try {
        await client.query('SAVEPOINT order_excl_live');
        excluded = await require('../services/orderExclusion.service').blockedByLiveParticipation(client, {
          campaignId: id, ownerPhone8: p8, holdPhone8: holdP8, ownerReviewerId: reg.rows[0].id,
        });
        await client.query('RELEASE SAVEPOINT order_excl_live');
      } catch (e) {
        excluded = false;
        try { await client.query('ROLLBACK TO SAVEPOINT order_excl_live'); } catch (_e) { /* noop */ }
        logger.warn('[orderExclusion] 참여 순간 확인 실패(fail-open): ' + e.message);
      }
      if (excluded) {
        await client.query('ROLLBACK');
        logger.info(`[orderExclusion] 다른 공고 참여자 차단 camp=${id} phone8=***${holdP8.slice(-4)}`);
        return res.status(403).json({ ok: false, reason: 'reviewer_blocked', gate: 'closed', error: require('../utils/reviewerGate').GATE_MESSAGES.closed });
      }
    }

    if (!qnaApply && !bookingApply && !receiptApply) try {
      const { checkRepurchaseWindow, repurchaseWindowFromSubmittedAt } = require('../utils/repurchaseGuard');
      let rw = repurchaseWindowFromSubmittedAt(sameCampaignSubmittedAt, camp.repurchase_days, now.getTime());
      if (camp.linked_sheet_id && camp.linked_tab_name) {
        const workRw = await checkRepurchaseWindow(client, {
          sheetId: camp.linked_sheet_id, tabName: camp.linked_tab_name, campaignId: id, phone8: holdP8,
          days: camp.repurchase_days,
        });
        if (workRw.blocked) rw = workRw;
      }
      if (rw.blocked) {
        await client.query('ROLLBACK');
        const dateStr = rw.availableFrom.toLocaleDateString('ko-KR', {
          timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', weekday: 'short',
        });
        return res.status(409).json({
          ok: false, reason: 'repurchase_window', days: rw.days, availableFrom: rw.availableFrom,
          error: `이 작업은 최근 ${rw.days}일 안에 이미 참여한 이력이 있어요 — ${dateStr} 이후 다시 참여할 수 있어요.`,
        });
      }
    } catch (e) {
      logger.warn('[campaign/apply] 재참여 기간 판정 실패(fail-open): ' + e.message);
    }

    // 만료 스윕은 정리 작업이지만, 부분 유니크 인덱스는 `status='applied'` 행을 즉시
    // 중복으로 본다. 스윕의 다음 실행 전(최대 1분)에 재참여하면 화면/카운트는 이미
    // 재참여 가능인데 INSERT만 duplicate_hold로 막히는 간극이 생긴다. 같은 grace 경계를
    // 적용 요청 안에서도 사용해 해당 명의의 실제 만료 홀드를 먼저 expired로 전이한다.
    // 캠페인 행 + 명의 advisory lock을 이미 확보했으므로 이 전이와 새 홀드 생성은 직렬화된다.
    const { HOLD_GRACE_SEC } = require('../services/campaignHold.service');
    await client.query(
      `UPDATE campaign_applications
          SET status = 'expired'
        WHERE campaign_id = $1 AND phone8 = $2
          AND status = 'applied'
          AND expires_at <= NOW() - make_interval(secs => $3)`,
      [id, holdP8, HOLD_GRACE_SEC]
    );

    // 명의별 전역 상한: 활성홀드 2건 + 당일 구매양식 제출완료 총량.
    const caps = await client.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'applied' AND expires_at > NOW()) AS active_holds,
              COUNT(*) FILTER (WHERE status = 'submitted' AND submitted_at >= $2) AS today_submitted
         FROM campaign_applications WHERE phone8 = $1`,
      [holdP8, dayStartIso]);
    if (Number(caps.rows[0].active_holds) >= (parseInt(process.env.CAMPAIGN_HOLD_CAP || '2', 10) || 2)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ ok: false, reason: 'hold_cap', error: '동시에 참여 가능한 캠페인은 2개까지예요.' });
    }
    // ★ 바로 구매(결정 238)도 그 명의의 오늘 참여로 센다. 조회 실패는 fail-open(종전 계산 그대로).
    let todayDirect = 0;
    try {
      await client.query('SAVEPOINT direct_daily');
      const { countDirectPurchasesSince } = require('../services/directPurchaseParticipation.service');
      todayDirect = await countDirectPurchasesSince(client, { phone8: holdP8, sinceIso: dayStartIso });
      await client.query('RELEASE SAVEPOINT direct_daily');
    } catch (e) {
      try { await client.query('ROLLBACK TO SAVEPOINT direct_daily'); } catch (_e) { /* noop */ }
      logger.warn('[campaign/apply] 바로 구매 하루 상한 집계 실패(fail-open): ' + e.message);
    }
    if (Number(caps.rows[0].today_submitted) + todayDirect >= (parseInt(process.env.CAMPAIGN_DAILY_APPLY_CAP || '10', 10) || 10)) {
      await client.query('ROLLBACK');
      return res.status(429).json({ ok: false, reason: 'daily_apply_cap', error: '오늘 구매양식 제출까지 완료한 참여 횟수를 넘었어요.' });
    }

    // ★ 소유자 합산 동시홀드 상한(063, §09-2 동시 10건): COALESCE 귀속 — 레거시 NULL 행은 자기 phone8로 귀속
    const ownerCap = parseInt(process.env.CAMPAIGN_OWNER_HOLD_CAP || '10', 10) || 10;
    const own = await client.query(
      `SELECT COUNT(*) AS n FROM campaign_applications
        WHERE COALESCE(owner_phone8, phone8) = $1 AND status = 'applied' AND expires_at > NOW()`, [p8]);
    if (Number(own.rows[0].n) >= ownerCap) {
      await client.query('ROLLBACK');
      return res.status(409).json({ ok: false, reason: 'owner_hold_cap',
        error: `본인+타계정 합산 동시 ${ownerCap}건까지만 자리를 잡을 수 있어요.` });
    }

    // ★ 캠페인별 타계정 하루한도(063, §09-5): 유효홀드부터 수량을 예약한다.
    //   제출완료만 세면 한도 1이어도 여러 타계정 자리를 먼저 잡은 뒤 일괄 제출할 수 있다.
    // 타계정 하루 한도는 「타계정 허용」 공고의 설정이다(1인 1회 공고는 한 사람 한 번이라 의미 없음).
    if (isSubApply && !onePerPerson && Number(camp.multi_daily_limit) > 0) {
      const { countCampaignSubDailyUsage } = require('../services/campaignSubAccountLimit.service');
      let used = await countCampaignSubDailyUsage(client, {
        campaignId: id, ownerPhone8: p8, dayStartIso,
      });
      // ★ 바로 구매(결정 238)도 센다 — 소유 증명된 다른 명의의 오늘 이 공고 작업표 주문. 조회 실패는 fail-open.
      try {
        await client.query('SAVEPOINT direct_sub_daily');
        const { countCampaignSubDirectPurchasesSince } = require('../services/directPurchaseParticipation.service');
        used += await countCampaignSubDirectPurchasesSince(client, {
          campaignId: id, ownerPhone8: p8, ownerReviewerId: reg.rows[0].id, sinceIso: dayStartIso,
        });
        await client.query('RELEASE SAVEPOINT direct_sub_daily');
      } catch (e) {
        try { await client.query('ROLLBACK TO SAVEPOINT direct_sub_daily'); } catch (_e) { /* noop */ }
        logger.warn('[campaign/apply] 바로 구매 타계정 한도 집계 실패(fail-open): ' + e.message);
      }
      if (used >= Number(camp.multi_daily_limit)) {
        await client.query('ROLLBACK');
        return res.status(409).json({ ok: false, reason: 'sub_daily_limit',
          error: `이 공고의 타계정 참여 한도는 하루 ${camp.multi_daily_limit}계정입니다.` });
      }
    }

    // ★ 인기상품 참여권: 동일 명의가 최근 1일(24시간) 안에 제출완료한 일반 모집 1건당
    //   인기상품 1건을 허용한다. 기간을 벗어난 미사용 참여권은 별도 이관 없이 즉시 만료된다.
    //   기존 선행우선순위 데이터는 삭제하지 않고 무시해 롤백 가능성을 보존한다.
    // ★ 결정 548 — 함께 신청의 인기 자리는 같은 트랜잭션에서 만든 일반 자리가 참여권을 대신한다(짝 제출 전에는 작업 내용 잠금).
    if (camp.is_popular === true && !(inj && inj.pairNormalAppId)) {
      // 바로 구매(결정 238)까지 센 참여권. 그 조회가 실패하면 종전 계산(참여 표만)으로 접는다.
      let creditState;
      try {
        await client.query('SAVEPOINT popular_direct');
        creditState = await loadPopularCreditState(client, holdP8);
        await client.query('RELEASE SAVEPOINT popular_direct');
      } catch (e) {
        try { await client.query('ROLLBACK TO SAVEPOINT popular_direct'); } catch (_e) { /* noop */ }
        logger.warn('[campaign/apply] 바로 구매 포함 인기 참여권 계산 실패(종전 계산으로): ' + e.message);
        creditState = await loadPopularCreditState(client, holdP8, { includeDirectPurchases: false });
      }
      if (!canUsePopularCredit(creditState)) {
        await client.query('ROLLBACK');
        return res.status(403).json({ ok: false, reason: 'popular_locked', normalDone: creditState.normalDone, popularUsed: creditState.popularUsed,
          validityDays: creditState.validityDays,
          error: '인기 상품은 최근 1일(24시간) 안에 일반 모집 구매양식을 제출완료한 참여권이 있어야 참여할 수 있어요. (일반 1건 = 인기 1건)' });
      }
    }

    /* ★★ 결정 340 — 작업표 자리 관문(사용자 확정 A안 2026-11-06). 무시트 작업표에 이 신청이 나중에 들어갈 빈 줄이 없으면
         리뷰어가 사기 **전에** 막는다(빈 줄 − 진행 중 홀드 − 줄 기다리는 주문 ≤ 0). 문구·사유는 총원 충족과 같은 idiom(soft_full).
         ★ 다른 관문을 다 지난 뒤(홀드 INSERT 바로 앞) — 본인 홀드는 서비스가 빼고 세므로 「이미 참여 중」 이어 열기는 그대로다.
         ★ 블로그(승인제 — 자리 미점유)·Q&A(날짜 자리 묶기 · qna_no_slot)는 종전. 작업표(무시트+활성 작업보드) 없으면 종전.
         ★ fail-open — 조회 실패는 SAVEPOINT 로 접고 종전대로 받는다(모든 신청이 막히면 안 된다).
         작업표 잠금(camp_tab_daily) 안이라 마지막 한 자리를 두 사람이 동시에 받지 못한다. */
    if (!blogApply && !qnaApply && !bookingApply && !receiptApply && camp.linked_sheet_id && camp.linked_tab_name) {   // 예약리뷰 = 자리 묶기가 대신한다(409) · 영수증리뷰 = 영수증 배정이 대신한다(434)
      const roomSvc = require('../services/worktableApplyRoom.service');
      let room = null;
      if (roomSvc.enabled()) {
        try {
          await client.query('SAVEPOINT wt_room');
          room = await roomSvc.worktableRoomForApply(client, {
            sheetId: camp.linked_sheet_id, tabName: camp.linked_tab_name, campaignId: id, phone8: holdP8 });
          await client.query('RELEASE SAVEPOINT wt_room');
        } catch (e) {
          room = null;
          try { await client.query('ROLLBACK TO SAVEPOINT wt_room'); } catch (_e) { /* noop */ }
          logger.warn('[campaign/apply] 작업표 자리 확인 실패(fail-open · 종전대로 받음): ' + e.message);
        }
      }
      if (roomSvc.isFull(room)) {
        await client.query('ROLLBACK');
        logger.info(`[campaign/apply] 작업표 빈 줄 없음 — 신청 거절 camp=${id} open=${room.openSlots} holds=${room.holds} waiting=${room.waitingOrders}`);
        return res.status(409).json({ ok: false, reason: 'soft_full', state: { ...st, state: 'soft_full', stateReason: 'worktable_full' },
          error: '지금은 신청할 수 없습니다.' });
      }
    }

    // 홀드 생성: expires_at = min(now+TTL, 오늘 window_end) — state=open이므로 closesAt는 유효·미래.
    // ★ 자율주문(시간창 미설정)은 closesAt이 null → TTL만 적용. ★ 063 §09-2: 타계정 건 TTL = sub_hold_ttl_min(기본 10분)
    // ★ 결정 356(R1): 본계정 기본 20분 — 서버 폴백 단일 출처 = holdChain.MAIN_HOLD_TTL_DEFAULT_MIN(migration 218 DEFAULT 와 같은 값)
    const holdChain = require('../services/campaignHoldChain.service');
    const ttlMin = isSubApply ? (Number(camp.sub_hold_ttl_min) || 15) : (Number(camp.hold_ttl_min) || holdChain.MAIN_HOLD_TTL_DEFAULT_MIN);
    const ttlMs = ttlMin * 60000;
    const closesAt = kstTodayAt(camp.window_end, now);
    // ★ 결정 321(확정 7): Q&A 제출 기한 = 신청 후 1시간과 그날 자정 중 빠른 쪽(공고 TTL 대신).
    const _baseExp = qnaApply ? qnaSlots.qnaHoldExpiry(now).getTime() : now.getTime() + ttlMs;
    let expiresAt = new Date(closesAt ? Math.min(_baseExp, closesAt.getTime()) : _baseExp);
    /* ★★ 결정 356(R2·R5): 새 화면이 sequential:true 를 보낼 때만 차례 줄에 선다(옛 화면 = 종전 동시 시간 · RED-05).
         Q&A·블로그·동시진행·1인1회 제외. 차례 시작 = 이 소유자의 이 공고 살아 있는 홀드 최대 마감(없으면 지금).
         그 시작이 오늘 cutoffAt(= 마감 − close_buffer_min, 상태 엔진이 이미 계산한 st.cutoffAt) 이상이면 **이 명의만** 거절(자리 미점유).
         계획 조회 실패는 종전 동시 시간으로(fail-open = 오늘과 같은 동작) — 참여를 막지 않는다. */
    let chainPlan = null;
    if (req.body.sequential === true && !qnaApply && !bookingApply && !receiptApply && !blogApply && holdChain.chainEligibleCampaign(camp)) {
      try {
        await client.query('SAVEPOINT chain_plan');
        chainPlan = await holdChain.planChainLink(client, {
          campaignId: id, ownerP8: p8, ttlMin, now, closesAt: st.closesAt, cutoffAt: st.cutoffAt });
        await client.query('RELEASE SAVEPOINT chain_plan');
      } catch (e) {
        try { await client.query('ROLLBACK TO SAVEPOINT chain_plan'); } catch (_) { /* noop */ }
        chainPlan = null;
        logger.warn(`[campaign/apply] 차례 계획 실패(동시 시간으로 진행): ${e.code || ''} ${e.message}`);
      }
      if (chainPlan && chainPlan.refuse) {
        await client.query('ROLLBACK');
        logger.info(`[campaign/apply] chain_after_close camp=${id} phone8=***${holdP8.slice(-4)} turn=${chainPlan.turnStartsAt.toISOString()}`);
        return res.status(409).json({ ok: false, reason: 'chain_after_close',
          turnStartsAt: chainPlan.turnStartsAt.toISOString(), closesAt: st.closesAt, cutoffAt: st.cutoffAt,
          error: '오늘 마감 전에 이 명의 차례가 안 와요. 앞 명의를 먼저 제출하면 다시 참여할 수 있어요.' });
      }
      if (chainPlan) expiresAt = chainPlan.expiresAt;
    }
    if (inj && inj.expiresAt) expiresAt = inj.expiresAt;   // ★ 결정 548 — 두 건 같은 마감(차례 시간 없음)
    /* ★★ 결정 321(확정 1): Q&A 신청은 그 상품의 오늘 빈 자리 하나를 묶는다(그날 앞 자리부터 — 공개 자리가 먼저 찬다).
         작업표 잠금(camp_tab_daily) 안이라 같은 자리에 둘이 묶이지 않는다(뒤에는 부분 유일 색인 211 이 받친다).
         못 고르면 막는다(fail-closed) — 자리 없는 신청은 제출할 줄이 없다. */
    let qnaBind = null;
    if (qnaApply) {
      qnaBind = (camp.linked_sheet_id && camp.linked_tab_name)
        ? await qnaSlots.bindSlotForApply(client, {
          sheetId: camp.linked_sheet_id, tabName: camp.linked_tab_name,
          optKey: chosenOpt ? chosenOpt.opt_key : null, now })
        : null;
      if (!qnaBind) {
        await client.query('ROLLBACK');
        return res.status(409).json({ ok: false, reason: 'qna_no_slot', error: '오늘 이 상품의 Q&A 자리가 모두 찼어요.' });
      }
    }
    /* ★★ 결정 409: 예약 신청은 리뷰어가 고른 날의 빈 자리 하나를 묶는다(그날 순번 앞부터).
         작업표 잠금(camp_tab_daily) 안이라 같은 자리에 둘이 묶이지 않는다(뒤에는 부분 유일 색인 228 이 받친다).
         못 고르면 막는다(fail-closed) — 자리 없는 예약 신청은 예약내역을 적을 줄이 없다. */
    let bookingBind = null;
    if (bookingApply) {
      const b = await bookingSlots.bindSlotForApply(client, {
        sheetId: camp.linked_sheet_id, tabName: camp.linked_tab_name, date: bookingDate, now });
      if (!b || !b.ok) {
        await client.query('ROLLBACK');
        const reason = (b && b.reason) || 'booking_date_full';
        return res.status(409).json({ ok: false, reason, error: _BOOKING_DATE_MSG[reason] || _BOOKING_DATE_MSG.booking_date_full });
      }
      bookingBind = b;
    }
    const holdToken = crypto.randomBytes(24).toString('base64url');
    // 명의 표기값은 서버 권위(등록된 sub_accounts 값 우선 — 요청 오타로 홀드/신원판별 표기가 갈라지는 것 방지)
    const insName = isSubApply ? String((subEntry && subEntry.name) || subName).trim() : name;
    const insPhone = isSubApply ? String((subEntry && subEntry.phone) || subPhoneRaw) : rawPhone;
    // ★ 082: 참여 시점 리뷰비를 이 건에 새긴다 = **리뷰어가 화면에서 본 금액**(사용자 확정: 기준일 = 참여일).
    //   이후 관리자가 구간표를 어떻게 고쳐도 이 건의 표기는 안 바뀐다.
    //   ★ 캠페인 행을 이미 잠근 안이라 저장 중간 상태를 볼 수 없다. 조회 실패는 null(=날짜 기준 폴백) — 참여를 막지 않는다.
    //   ★★ SAVEPOINT 필수: 트랜잭션 안에서는 **실패한 쿼리 하나가 tx 전체를 abort** 시킨다
    //      (구간 테이블이 아직 없는 배포 창 등) → 스냅샷 조회 실패가 참여 INSERT 를 통째로
    //      죽이는 것을 격리한다. 주문원장의 홀드확정 SAVEPOINT 와 같은 규율.
    let feeSnapshot = null;
    // 구간표는 단일 숫자지만 혼합 배송은 행별로 금액이 다르다. 신청 시점의 유형별
    // 설정 자체를 함께 보관해 이후 공고를 수정해도 이미 신청한 건의 금액이 변하지 않게 한다.
    const deliveryFeeSnapshotState = normalizeDeliveryReviewFeeMix(camp.delivery_review_fee_mix);
    const deliveryFeeMixSnapshot = !deliveryFeeSnapshotState.error
      && Array.isArray(deliveryFeeSnapshotState.mix)
      && deliveryFeeSnapshotState.mix.length === DELIVERY_MIX_KEYS.size
      ? JSON.stringify(deliveryFeeSnapshotState.mix)
      : null;
    try {
      await client.query('SAVEPOINT fee_snap');
      const sched = await _loadFeeSchedules(client, id);
      if (sched.length) feeSnapshot = currentReviewFee(sched, camp.review_fee, now);
      await client.query('RELEASE SAVEPOINT fee_snap');
    } catch (_) {
      feeSnapshot = null;
      try { await client.query('ROLLBACK TO SAVEPOINT fee_snap'); } catch (_e) { /* noop */ }
    }
    /* ★★ 127 블로그 승인제(사용자 확정 2026-08-19): 블로그 공고의 신청은 홀드가 아니라
         **승인 대기(blog_pending)** 로 들어간다 — TTL 없음(expires_at NULL)·정원 미점유.
         관리자가 [승인]하면 그때 status='applied' + 구매기한(기본 24h)이 찍혀 기존 홀드
         파이프라인을 그대로 탄다. 킬스위치 BLOG_APPROVAL_FLOW=0 = 신규 신청만 종전
         즉시-홀드 경로(이미 대기 중인 신청은 승인 API 로 소화 — 되돌려도 고아 없음). */
    const blogApproval = blogApply && String(process.env.BLOG_APPROVAL_FLOW || '1') !== '0';
    const insStatus = blogApproval ? 'blog_pending' : 'applied';
    const insExpires = blogApproval ? null : expiresAt.toISOString();
    const ins = await client.query(
      `INSERT INTO campaign_applications
         (campaign_id, applicant_name, applicant_phone, phone8, owner_phone8, status, expires_at, hold_token, option_key, review_fee_snapshot, blog_url, is_popular_snapshot)
       VALUES ($1,$2,$3,$4,$5,$12,$6,$7,$8,$9,$10,$11)
       RETURNING id, status, expires_at, option_key`,
      [id, insName, insPhone, holdP8, p8, insExpires, holdToken, chosenOpt ? chosenOpt.opt_key : null, feeSnapshot, blogUrlIns, camp.is_popular === true, insStatus]);
    if (chainPlan && ins.rows[0].status === 'applied') {   // ★ 결정 356 — INSERT 칸 목록 고정(회귀가드) · 뒤이은 UPDATE 관용구
      await client.query(`UPDATE campaign_applications SET turn_starts_at = $2, chain_ttl_min = $3 WHERE id = $1`,
        [ins.rows[0].id, chainPlan.turnStartsAt.toISOString(), chainPlan.ttlMin]);
    }
    if (qnaBind) {   // ★ 결정 321 — INSERT 칸 목록은 고정(회귀가드) · 뒤이은 UPDATE 관용구로 묶은 자리를 새긴다
      await client.query(`UPDATE campaign_applications SET qna_slot_id = $2 WHERE id = $1`, [ins.rows[0].id, qnaBind.slot.id]);
    }
    if (bookingBind) {   // ★ 결정 409 — INSERT 칸 목록은 고정(회귀가드) · 뒤이은 UPDATE 관용구로 묶은 자리를 새긴다
      await client.query(`UPDATE campaign_applications SET booking_slot_id = $2 WHERE id = $1`, [ins.rows[0].id, bookingBind.slot.id]);
    }
    if (qtyTierPick) {   // ★ 결정 289 — INSERT 칸 목록은 고정(회귀가드) · 뒤이은 UPDATE 관용구로 고른 개수·금액을 새긴다
      await client.query(
        `UPDATE campaign_applications SET purchase_qty = $2, qty_tier_amount = $3 WHERE id = $1`,
        [ins.rows[0].id, qtyTierPick.qty, qtyTierPick.amount]);
    }
    if (deliveryFeeMixSnapshot) {
      await client.query(
        `UPDATE campaign_applications
            SET delivery_review_fee_mix_snapshot = $2::jsonb
          WHERE id = $1`,
        [ins.rows[0].id, deliveryFeeMixSnapshot]
      );
    }
    /* ★★ 결정 512 — 블로그 신청이 만들어질 때 **그 순간의 구간표를 이 신청에 박제**한다(블로거가 신청 화면에서 본 표 — 결정 010/082 「스냅샷이 이긴다」).
         공고 구간표를 나중에 고쳐도 지난 신청은 옛 표로 입금된다. 구간표가 없으면(빈 표) 아무것도 쓰지 않는다 = NULL = 추가금 없음.
         INSERT 칸 목록은 고정(회귀가드) · 뒤이은 UPDATE 관용구(같은 트랜잭션 · 승인 대기 행 생성과 원자적). 블로그 신청에서만. */
    if (blogApply) {
      const _bfbSnap = blogFastBonusSvc.snapshotTiers(camp.blog_fast_bonus);
      if (_bfbSnap) {
        await client.query(
          `UPDATE campaign_applications SET blog_fast_bonus_snapshot = $2::jsonb WHERE id = $1`,
          [ins.rows[0].id, JSON.stringify(_bfbSnap)]);
      }
    }
    if (codeIdentity) {
      await client.query(
        `UPDATE campaign_applications
            SET owner_reviewer_id = $2, participant_identity_id = $3
          WHERE id = $1`,
        [ins.rows[0].id, codeIdentity.ownerReviewerId, codeIdentity.id]
      );
    }
    // ★★ 결정 221(신원 기준 재정립 1단계) — 참여하는 순간 "누구의 어느 명의 카드"인지 새긴다. 이후 구매양식은 이름·번호로
    //   다시 추측하지 않고 이 번호를 따라간다(인소민 건: 본인과 똑같은 타계정 칸 때문에 추측이 실패해 막혔다).
    //   ★ 기록만 한다 — 어떤 실패도 참여를 막지 않는다(SAVEPOINT 격리, 082 규율). 모르면 NULL(읽는 쪽은 종전 방식).
    //   ★ 근거 = 요청에 실린 **서명된 리뷰어 세션**의 소유자가 이 참여의 본계정(reg)과 같을 때만(레드팀 1·3).
    //     번호만 믿으면 타계정 세션·번호 겹침(다른 소유자 타계정 76건)에서 남의 카드가 붙는다. 세션 없으면 기록하지 않는다.
    //   ★ owner_reviewer_id 는 이미 내역·입금이 정답으로 읽는 칸이다 — 159 백필과 같은 "번호가 이 소유자에게만 속함"
    //     (다른 소유자 본인·타계정·번호 변경 이력·코드 별칭 어디에도 없음)일 때만 쓰고, 이미 있으면 덮지 않는다.
    //   ★ 잠금 대기 1초 상한 — 카드 맞추기와 겹치면 기다리지 않고 기록만 건너뛴다(레드팀 7).
    let _prevLockTimeout = null;
    try {
      await client.query('SAVEPOINT card_bind');
      _prevLockTimeout = (await client.query("SELECT current_setting('lock_timeout') AS v")).rows[0].v;
      let sessionOwner = null;
      try {
        const tok = req.headers['x-reviewer-token'];
        if (tok) sessionOwner = require('../services/reviewerSession.service').verifyReviewerSession(tok).ownerReviewerId || null;
      } catch (_) { sessionOwner = null; }
      if (sessionOwner && String(sessionOwner) === String(reg.rows[0].id)) {
        await client.query("SET LOCAL lock_timeout = '1s'");
        const _cardsSvc = require('../services/reviewerIdentityCards.service');
        let cardId = await _cardsSvc.findParticipationCard(
          client, reg.rows[0].id, { isSub: isSubApply, name: insName, phone: insPhone });
        // ★ 결정 223 — 카드를 못 찾으면(가입 직후 카드 맞추기가 늦거나 실패) 이 자리에서 그 사람 카드를 한 번 맞추고
        //   다시 찾는다(Codex P2). syncCardsAfterWrite 는 자체 SAVEPOINT 로 격리되고 throw 하지 않는다.
        if (!cardId) {
          const _s = await _cardsSvc.syncCardsAfterWrite(client, reg.rows[0].id, { source: 'apply' });
          if (_s && _s.ok && (_s.inserted || _s.updated || _s.reactivated)) {
            cardId = await _cardsSvc.findParticipationCard(
              client, reg.rows[0].id, { isSub: isSubApply, name: insName, phone: insPhone });
          }
        }
        const own = await client.query(
          `SELECT NOT EXISTS (SELECT 1 FROM reviewers o WHERE o.phone8 = $2 AND o.id <> $1::uuid)
              AND NOT EXISTS (
                SELECT 1 FROM reviewers o
                  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(o.sub_accounts) = 'array'
                                                              THEN o.sub_accounts ELSE '[]'::jsonb END) sub
                 WHERE o.id <> $1::uuid
                   AND RIGHT(regexp_replace(COALESCE(sub->>'phone', ''), '[^0-9]', '', 'g'), 8) = $2)
              AND NOT EXISTS (SELECT 1 FROM reviewer_phone_changes c WHERE c.old_phone8 = $2 AND c.reviewer_id <> $1::uuid)
              AND NOT EXISTS (SELECT 1 FROM reviewer_identity_aliases a JOIN reviewer_identities i ON i.id = a.identity_id
                               WHERE a.phone8 = $2 AND i.owner_reviewer_id <> $1::uuid) AS unique_owner`,
          [reg.rows[0].id, p8]);
        const uniqueOwner = !!(own.rows[0] && own.rows[0].unique_owner);
        await client.query(
          `UPDATE campaign_applications
              SET owner_reviewer_id = CASE WHEN $4 THEN COALESCE(owner_reviewer_id, $2::uuid) ELSE owner_reviewer_id END,
                  participant_card_id = $3::uuid
            WHERE id = $1 AND (owner_reviewer_id IS NULL OR owner_reviewer_id = $2::uuid)`,
          [ins.rows[0].id, reg.rows[0].id, cardId, uniqueOwner]);
      }
      // lock_timeout 은 트랜잭션 범위 — RELEASE 전에(SAVEPOINT 안) 원래 값으로 되돌린다(Codex P1 · 원장과 같은 규율).
      await client.query("SELECT set_config('lock_timeout', $1, true)", [_prevLockTimeout]);
      await client.query('RELEASE SAVEPOINT card_bind');
    } catch (bindErr) {
      try { await client.query('ROLLBACK TO SAVEPOINT card_bind'); } catch (_) { /* noop */ }
      logger.warn(`[campaign/apply] 명의 카드 기록 실패(참여는 계속): ${bindErr.code || ''} ${bindErr.message}`);
    }
    /* ★★ 결정 434: 영수증리뷰 — 안 쓴 영수증 한 장을 이 신청에 묶고 참여일·리뷰마감일(참여일 + 오더의 N일 · KST)을 새긴다.
         모든 게이트 뒤 · 작업표 잠금(camp_tab_daily) 안 · 같은 트랜잭션(INSERT·명의 카드 기록 뒤 COMMIT 앞 — 신청 행 번호가 있어야 묶는다).
         고른 장은 FOR UPDATE SKIP LOCKED + 부분 유일 색인 232 — 마지막 한 장을 둘이 노려도 하나만 받는다.
         못 묶으면 신청 INSERT 까지 통째로 되돌린다(fail-closed — 영수증 없는 참여는 할 일이 없다). */
    let receiptBind = null;
    if (receiptApply) {
      const rb = await receiptPoolSvc.bindReceiptForApply(client, {
        sheetId: camp.linked_sheet_id, tabName: camp.linked_tab_name, applicationId: ins.rows[0].id, now });
      if (!rb || !rb.ok) {
        await client.query('ROLLBACK');
        const reason = (rb && rb.reason) || 'receipt_sold_out';
        return res.status(409).json({ ok: false, reason, error: _RECEIPT_APPLY_MSG[reason] || _RECEIPT_APPLY_MSG.receipt_sold_out });
      }
      receiptBind = rb;
    }
    await client.query('COMMIT');
    if (receiptBind) await _receiptOutAfterApply(client, camp, id);   // ★ 결정 438 — 영수증이 다 나갔으면 담당자 알림: COMMIT 뒤 · 쥔 연결로 · 실패는 삼킴(경고만)
    logger.info(`[campaign/apply] 홀드 생성 camp=${id} app=${ins.rows[0].id} phone8=***${holdP8.slice(-4)}` +
      (isSubApply ? ` sub(owner=***${p8.slice(-4)})` : '') + (chosenOpt ? ' opt=' + chosenOpt.opt_key : ''));
    return res.json({
      ok: true, applicationId: ins.rows[0].id, holdToken,
      // ★ 127: pending=true = 승인 대기(구매 불가) — 프론트가 "승인 대기 중" 화면으로 분기
      pending: ins.rows[0].status === 'blog_pending',
      status: ins.rows[0].status,
      phone8: holdP8,   // ★ 계약(레드 #4): 응답 phone8 = "명의" p8 — 프론트 h.phone8 → work-detail/cancel/change-option/embed holdPhone8 전 경로 무수정 정합
      ownerPhone8: p8,  // 소유자(요청자 자신 — 유출 아님). 2단계 명의 배지·복원용
      participant: { type: isSubApply ? 'sub' : 'self', name: insName },
      expiresAt: ins.rows[0].expires_at, serverNow: now.toISOString(),
      optionKey: ins.rows[0].option_key || null,
      qnaSlot: qnaBind ? qnaSlots.publicSlotView(qnaBind.slot, ins.rows[0].expires_at) : undefined,
      bookingSlot: bookingBind ? bookingSlots.publicSlotView(bookingBind.slot, ins.rows[0].expires_at) : undefined,   // ★ 결정 409
      // ★ 결정 434: 배정된 영수증 번호·참여일·리뷰마감일만(파일 번호·작업표 위치 없음) — 화면은 곧바로 참여 확정(/api/submit/receipt)을 부른다
      receiptSeat: receiptBind ? { receiptNo: receiptBind.pool.pool_seq, joinedDate: receiptBind.dates.joinedDate, reviewDeadline: receiptBind.dates.reviewDeadline } : undefined,
      // ★ 결정 356: 차례 줄에 섰을 때만 — 없으면(종전·구서버) 화면은 종전 동작. expiresAt 은 위 값 그대로(= 진짜 마감).
      chain: chainPlan ? { sequential: true, state: chainPlan.turnStartsAt.getTime() > now.getTime() ? 'waiting' : 'running',
        startsAt: chainPlan.turnStartsAt.toISOString(), expiresAt: chainPlan.expiresAt.toISOString() } : undefined,
    });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    // ★ 결정 321: Q&A 자리 이중 묶기 백스톱(uq_campaign_apps_qna_slot) — "이미 참여 중"이 아니라 자리가 찬 것이다
    if (err.code === '23505' && err.constraint === 'uq_campaign_apps_qna_slot') {
      return res.status(409).json({ ok: false, reason: 'qna_no_slot', error: '방금 그 자리가 찼어요. 다시 참여해주세요.' });
    }
    // ★ 결정 409: 예약 자리 이중 묶기 백스톱(uq_campaign_apps_booking_slot) — 「이미 참여 중」이 아니라 그날 자리가 찬 것이다
    if (err.code === '23505' && err.constraint === 'uq_campaign_apps_booking_slot') {
      return res.status(409).json({ ok: false, reason: 'booking_date_full', error: _BOOKING_DATE_MSG.booking_date_full });
    }
    if (err.code === '23505') return res.status(409).json({ ok: false, reason: 'duplicate_hold', error: '이미 참여 중인 캠페인입니다.' }); // uq_campaign_apps_active_hold 백스톱
    return next(err);
  } finally {
    // 결정 571 — 응답·거절·예외 어떤 끝이든 차례를 넘긴다(연결 반납이 던져도).
    try { client.release(); } finally { if (turn) turn.release(); }
  }
}

// POST /api/campaign/:id/apply — 참여 신청
router.post('/:id/apply', applyLimiter, async (req, res, next) => {
  try {
    const { id } = req.params;
    const { name, phone } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ ok: false, error: '이름을 입력해주세요.' });
    }
    if (!phone || !phone.trim()) {
      return res.status(400).json({ ok: false, error: '연락처를 입력해주세요.' });
    }

    const trimPhone = phone.trim();

    // ★ 결정 450 — 정지(·탈퇴) 리뷰어는 새 참여·홀드·타계정 참여를 받지 않는다(로그인표가 아직 유효해도). 한 도우미 · 조회 오류는 통과(fail-open).
    if (await assertReviewerActive(req, res, { phone8: trimPhone })) return;

    // 1. 캠페인 존재 + 상태 확인
    const { rows: campRows } = await pool.query(
      'SELECT * FROM recruit_campaigns WHERE id = $1',
      [id]
    );
    if (campRows.length === 0) {
      return res.status(404).json({ ok: false, error: '캠페인을 찾을 수 없습니다.' });
    }
    const camp = campRows[0];

    /* ★★ 130: 보관된 공고는 참여를 받지 않는다. 목록에는 안 보이는데 링크로는 참여되는
       상태를 만들지 않는다(085 리뷰어 숨김이 "링크를 알면 참여 가능"인 것과 의도적으로 다르다
       — 저쪽은 테스트용 비공개, 이쪽은 끝난 공고다). 레거시·참여형 분기보다 앞에 둔다. */
    /* ★ 결정 432: 판정은 isArchivedCampaign 하나 — 공고 화면(_publicView)도 같은 함수로 「끝난 공고」를 보인다. */
    if (isArchivedCampaign(camp)) {
      return res.status(403).json({ ok: false, reason: 'archived', error: '모집이 종료된 공고입니다.' });
    }

    /* ★★ 결정 470(사용자 확정 2026-12-04): 「옛 방식 공고 신청」(로그인 없이 이름·번호만으로 자리를 잡던 길)을 걷었다.
       옛 방식 = 참여형이 아닌 공고(participation_mode 가 false·NULL). 이 문은 **쓰기 전에** 410 으로 닫는다 —
       자리 증가·자동 마감·글자 비교 중복 기록·시트 행 추가가 모두 없다(운영 옛 방식 공고 0건이라 막히는 사람은 없다).
       참여형 공고는 아래 한 줄로 종전 그대로 `_applyParticipation`(홀드 경로)에 들어간다 — 쉬는 날 판정도 그쪽(날짜별 계획 095)이 한다.
       (보관 공고는 위에서 403 archived 가 먼저 — 옛 방식도 같은 말.) */
    if (!camp.participation_mode) {
      return res.status(410).json({
        ok: false,
        code: 'legacy_apply_removed',
        error: '이 공고는 더 이상 이 방식으로 신청받지 않아요. 담당자에게 문의해 주세요.',
      });
    }

    return _applyParticipation(req, res, next, camp);
  } catch (err) {
    next(err);
  }
});

// ═══════════════════════════════════════════════════════════
// 관리자 API (인증 필요)
// ═══════════════════════════════════════════════════════════

// GET /api/campaign/admin/list — 관리자 전체 목록 (draft 포함)
/**
 * 관리자 카드에만 필요한 운영 집계 — **지각 접수(late) 건수**.
 *   late_order_id = 홀드 만료/취소 뒤에 주문이 도착한 건. 리뷰어는 이미 결제했는데 자리가 없는 상태라
 *   수동확정(POST /admin/:id/confirm)이 유일한 구제 경로다 → 카드의 빨간 원이 이 수를 가리킨다.
 *   수동확정되면 status가 'submitted'로 바뀌므로 아래 필터에서 자동으로 빠진다(처리 즉시 원 소멸).
 *   ※ 만료·취소 자체는 세지 않는다 — 신청만 하고 구매하지 않은 건이라 자리가 이미 반환돼 할 일이 없다.
 *     매일 숫자가 떠 있으면 정작 급한 지각 건이 묻히므로 의도적으로 제외한다.
 */
/** 127: 공고별 승인 대기(blog_pending) 건수 — 카드 관제 버튼 배지 재료(지각 배지와 같은 규율:
 *  "반드시 눌러야 하는" 신호. blog 에서 그 신호는 승인 대기다). 실패는 호출부 fail-soft. */
async function _fetchBlogPendingCounts(pool, campaignIds) {
  const out = new Map();
  const ids = (campaignIds || []).filter(Boolean);
  if (!ids.length) return out;
  const { rows } = await pool.query(
    `SELECT campaign_id, COUNT(*) AS n
       FROM campaign_applications
      WHERE campaign_id = ANY($1) AND status = 'blog_pending'
      GROUP BY campaign_id`,
    [ids]
  );
  for (const r of rows) out.set(r.campaign_id, Number(r.n) || 0);
  return out;
}

async function _fetchLateCounts(pool, campaignIds) {
  const out = new Map();
  const ids = (campaignIds || []).filter(Boolean);
  if (!ids.length) return out;
  const { rows } = await pool.query(
    `SELECT campaign_id, COUNT(*) AS late
       FROM campaign_applications
      WHERE campaign_id = ANY($1)
        AND late_order_id IS NOT NULL
        AND status IN ('expired', 'cancelled')
        AND dismissed_at IS NULL
      GROUP BY campaign_id`,
    [ids]
  );
  for (const r of rows) out.set(r.campaign_id, Number(r.late) || 0);
  return out;
}

/**
 * 관리자 목록. 원본 행 전체 + **리뷰어 목록과 동일한 상태 계산**을 함께 내려준다.
 *   관리자 카드가 리뷰어 카드와 같은 컴포넌트로 그려지므로 같은 입력(state/dailyQuota/todayCount/
 *   opensAt/cutoffAt…)이 필요하다. 두 화면이 다른 계산을 쓰면 "카드는 모집중인데 참여는 거부" 같은
 *   불일치가 생기므로 계산 경로를 하나로 묶는다.
 *   ops = 관리자 전용 운영 수치(진행중 홀드·오늘 제출·누적 확정·지각) — 리뷰어 응답엔 없다.
 */
async function _adminCampaignList(req, res, next) {
  try {
    await _ensureTables();
    const now = new Date();
    /* ★ 130: 기본 목록은 **보관하지 않은 공고만**. `?archived=1` 이면 보관함(보관분만).
       거르는 곳이 두 갈래인 이유 = 보관함을 보여줄 화면이 필요하기 때문(서버가 통째로
       거르면 보관함이 영원히 빈다 — 088 마감 보관함과 같은 규율). */
    const _archivedView = String(req.query.archived || '') === '1';
    const { rows } = await pool.query(`
      SELECT * FROM recruit_campaigns
      WHERE archived_at IS ${_archivedView ? 'NOT NULL' : 'NULL'}
      ORDER BY
        ${_archivedView ? 'archived_at DESC,' : ''}
        CASE WHEN status = 'active' THEN 0 WHEN status = 'draft' THEN 1 ELSE 2 END,
        created_at DESC
    `);
    /* 보관함으로 넘어간 건수 — 목록에서 빠진 공고가 몇 건인지 화면이 말해야 한다
       (조용히 사라지면 "공고가 없어졌다"가 된다). 실패는 null = 표시 안 함. */
    let _archivedCount = null;
    try {
      const { rows: ac } = await pool.query('SELECT COUNT(*) AS n FROM recruit_campaigns WHERE archived_at IS NOT NULL');
      _archivedCount = Number(ac[0] && ac[0].n) || 0;
    } catch (e) { logger.warn(`[campaign] admin/list 보관 건수 조회 실패(표기 생략): ${e.message}`); }
    const partIds = rows.filter(r => r.participation_mode).map(r => r.id);
    // 실패해도 목록 자체는 떠야 한다(관리 기능 마비 방지) — 집계만 비우고 진행.
    // carrySumMap: null = 반영 합계 모름(조회 실패) → 잔량도 null(부풀린 칩 금지 — 코드리뷰 M3)
    let countsMap = new Map(), schedMap = null, lateMap = new Map(), roundsMap = new Map(), carrySumMap = null, blogPendingMap = new Map();
    try {
      const { fetchRoundsSummary, fetchCarryAppliedSums } = require('../services/campaignPlan.service');
      [countsMap, schedMap, lateMap, roundsMap, carrySumMap, blogPendingMap] = await Promise.all([
        fetchCampaignCounts(pool, partIds, now),
        deriveSchedules(pool, tabsOfCampaigns(rows), now),
        _fetchLateCounts(pool, partIds),
        fetchRoundsSummary(pool, partIds),   // 095: 카드 차수 칩 재료(자체 fail-soft = 빈 Map)
        fetchCarryAppliedSums(pool, partIds), // 098: 이월 반영 누적(보류 잔량 차감분, 자체 fail-soft)
        _fetchBlogPendingCounts(pool, partIds), // 127: 카드 관제 버튼 승인 대기 배지 재료
      ]);
    } catch (e) {
      logger.warn(`[campaign] admin/list 집계 실패 — 목록만 반환: ${e.message}`);
    }
    // ★ 표 기준 참여현황(사용자 확정 2026-08-10, B안) — 카드 게이지의 오늘 숫자.
    //   작업보드 툴바와 **같은 함수**를 쓴다(사본을 두면 "카드는 27, 툴바는 8"이 다시 생긴다).
    //   ★ 실패는 null 로 남긴다 — 0 으로 접으면 "오늘 아무도 안 들어왔다"는 거짓 신호가 된다.
    let _filled = null;
    try {
      const { todayFilledMap, KEY: _fKey } = require('../services/tabFilled.service');
      const _fr = await todayFilledMap(pool, rows
        .filter(r => r.participation_mode && r.linked_sheet_id && r.linked_tab_name)
        .map(r => ({ sheetId: r.linked_sheet_id, tabName: r.linked_tab_name })), now);
      if (_fr.ok) _filled = { map: _fr.map, key: _fKey };
    } catch (e) {
      logger.warn(`[campaign] admin/list 표 기준 집계 실패 — 종전(공고 기준) 표기로 폴백: ${e.message}`);
    }
    const _groupedTableCounts = _groupedTableTodayCounts(rows, countsMap, _filled, now, schedMap);
    /* ★ 130: 보관 **제안** 재료 — 연결 작업표의 모든 줄이 채워졌는가(사용자 확정 조건).
       자동 보관은 하지 않는다. 화면이 배지로 제안하고 실행은 사람이 누른다.
       ★ null = 판정 실패 → 제안 없음(0/0 을 "다 찼다"로 읽지 않는다). */
    let _archiveSuggest = null;
    try {
      const { archiveSuggestions } = require('../services/campaignArchive.service');
      _archiveSuggest = await archiveSuggestions(pool, rows);
    } catch (e) { logger.warn(`[campaign] admin/list 보관 제안 실패(제안 없이 계속): ${e.message}`); }

    const { isCarryHold, heldCarry, kstTodayStr } = require('../services/campaignState.service');
    const _todayStr = kstTodayStr(now);
    const displayTotals = new Map();
    await Promise.all(rows.filter(r => Number(r.recruit_total) <= 0).map(async r => {
      try { displayTotals.set(r.id, await displayRecruitTotalForCampaign(r)); }
      catch (e) { logger.warn(`[campaign] admin/list 작업오더 모집인원 표시 대체 실패 camp=${r.id}: ${e.message}`); }
    }));
    /* ★★ 유입방식 폴백 재료 — 카드 칩이 리뷰어 화면(work-detail)과 **같은 값**을 보게 한다.
       종전엔 카드만 저장값(work_detail.inflowType)만 봐서, 값이 없는 옛 공고가 카드에서는
       '링크유입'인데 리뷰어 화면에서는 가이드유입으로 갈렸다.
       ★ **배치 1회**(N+1 금지) · 저장값이 없는 공고만 대상 · 실패 = 미부착 = 종전 동작(fail-soft).
       ★ `work_detail` 을 고쳐 내려보내지 않는다 — 별도 필드로만 준다(저장 시 굳지 않게). */
    const inflowFallback = new Map();
    try {
      const need = rows.filter(r => !_savedInflowType(r.work_detail)).map(r => r.id);
      if (need.length) {
        const { linkedWorkOrdersForCampaigns } = require('../services/linkedRecruitQuota.service');
        const m = await linkedWorkOrdersForCampaigns(pool, need, ['inflow_type']);
        for (const [cid, wo] of m) {
          const v = String((wo && wo.inflow_type) || '');
          if (v === 'guide' || v === 'link') inflowFallback.set(cid, v);
        }
      }
    } catch (e) {
      logger.warn(`[campaign] admin/list 유입방식 폴백 실패(칩 없이 계속): ${e.message}`);
    }
    // ★ 결정 333 — 상품마다 유입방식이 섞인 공고(관리자 카드 칩 「가이드+링크유입」 재료). 판정은 줄의 실제 유입방식(줄 값 → 없으면 공고 전체 값).
    //   실패하면 섞임 표시 없이 종전 칩(공고 전체 값) — 조회 한 번(N+1 금지).
    const inflowMixed = new Set();
    const inflowUnits = new Map();   // 공고 id → Map(상품 이름 → 실제 유입방식)
    try {
      const ids = rows.map(r => r.id);
      if (ids.length) {
        const { rows: ur } = await pool.query(
          `SELECT campaign_id, COALESCE(inflow_type,'') AS inflow_type, COALESCE(NULLIF(product_name,''), opt_key) AS unit_name
             FROM campaign_options
            WHERE campaign_id = ANY($1) AND COALESCE(status,'active') NOT IN ('closed','deleted')
            ORDER BY campaign_id, sort_order, id`, [ids]);
        const wdType = new Map(rows.map(r => [r.id, _savedInflowType(r.work_detail) || inflowFallback.get(r.id) || '']));
        const kinds = new Map();
        for (const x of ur) {
          const eff = effectiveInflow(x.inflow_type, wdType.get(x.campaign_id));
          if (!eff) continue;
          if (!kinds.has(x.campaign_id)) kinds.set(x.campaign_id, new Set());
          kinds.get(x.campaign_id).add(eff);
          // 상품마다 한 줄(카드에 마우스를 올리면 보인다 · 사용자 확정 2026-11-04 「1」) — 같은 상품의 줄은 첫 줄 값
          if (!inflowUnits.has(x.campaign_id)) inflowUnits.set(x.campaign_id, new Map());
          const um = inflowUnits.get(x.campaign_id);
          const nm = String(x.unit_name || '').trim();
          if (nm && !um.has(nm)) um.set(nm, eff);
        }
        for (const [cid, set] of kinds) if (set.size > 1) inflowMixed.add(cid);
      }
    } catch (e) {
      logger.warn(`[campaign] admin/list 상품별 유입방식 조회 실패(섞임 표시 없이 계속): ${e.message}`);
    }
    // ★ 결정 240 — 공고별 바로 구매 수(관리자 카드·홈 숫자 재료). 참여 게이트 집계와 분리된 조회 · 실패는 null(종전 max 셈으로 접힘).
    let _directMap = null;
    try {
      const _pIds = rows.filter(r => r.participation_mode).map(r => r.id);
      if (_pIds.length) _directMap = await require('../services/campaignState.service').loadDirectOrderCounts(pool, _pIds, now);
    } catch (e) { logger.warn(`[campaign] admin/list 바로 구매 집계 실패(종전 셈): ${e.message}`); }
    /* ★ 결정 525 — 공고 카드 「확정 전 N장」(포토사진 · 한 번에 묶어 읽는다 · 0 이면 키 없음 = 종전 응답 · 실패 = 표시만 빠진다) */
    const _photoUnc = await require('../services/photoBundle.service').unconfirmedByTabs(pool, rows.map(r => ({ sheetId: r.linked_sheet_id, tabName: r.linked_tab_name })));
    const data = rows.map(r => {
      const displayTotal = displayTotals.get(r.id) || { total: Number(r.recruit_total) || 0, source: 'campaign' };
      const _sug = _archiveSuggest ? (_archiveSuggest.get(r.id) || null) : null;
      // ★ 148: 마이그레이션 전 기존 공고(NULL)는 운영 중이던 env 기본값을 그대로 상속한다.
      //   편집 화면에는 그 유효값을 내려 저장 시 운영 정책이 갑자기 14일로 바뀌지 않게 한다.
      const effectiveRepurchaseDays = repurchaseDays(r.repurchase_days);
      // archiveSuggest: {total, filled, full} — full=true 일 때만 화면이 [📦 보관 제안] 배지를 그린다.
      const _oif = inflowFallback.get(r.id) || null;
      if (!r.participation_mode) return { ...r, repurchase_days: effectiveRepurchaseDays, display_recruit_total: displayTotal.total, display_recruit_total_source: displayTotal.source, archiveSuggest: _sug, orderInflowType: _oif };
      const cnt = countsMap.get(r.id) || {
        activeHolds: 0, todayActiveHolds: 0, submittedAll: 0, todaySubmitted: 0, submittedBeforeToday: 0,
      };
      const stateCnt = _groupedTableCounts.get(r.id) || cnt;
      const _sch = schedMap ? scheduleFor(schedMap, r) : null;
      const st = computeCampaignState(r, stateCnt, now, _sch);
      /* ★ 주말 미게시(104)는 관리자 카드에도 그대로 보여준다 — 종전에는 공개 목록에만 적용돼
         토요일 관리자 카드가 "오늘 모집 0/30 · 모집중"으로 보였다(리뷰어는 신청 불가인데).
         카드 렌더러의 weekend 분기(_zeroQuotaNote·footer)가 이미 이 값을 기다리고 있었다. */
      /* ★ 날짜별 계획(095)을 함께 넘긴다 — 빠지면 사람이 인원을 넣어 연 주말·공휴일도 관리자 카드엔
         "미게시"로 보여 신청 관문(계획을 보는 쪽)과 갈린다(2026-09-23 공휴일 정리). */
      const _weekend = _weekendView(r, now, stateCnt, st);
      const _resume = _weekendResume(r, _weekend, stateCnt, now, _sch);
      return {
        ...r,
        repurchase_days: effectiveRepurchaseDays,
        archiveSuggest: _sug,
        // 카드 유입방식 칩 폴백(표시 전용) — 저장값이 없을 때만 채워진다.
        orderInflowType: _oif,
        // 카드 표기 전용 값. recruit_total 원본은 참여 제한/기존 정책을 위해 그대로 둔다.
        display_recruit_total: displayTotal.total,
        display_recruit_total_source: displayTotal.source,
        state: _weekend.blocked ? 'weekend_unpublished' : st.state,
        stateReason: _weekend.blocked ? _weekend.reason : (st.stateReason || null),
        stateMessage: _weekend.blocked ? _weekend.message : null,
        closedKind: _weekend.blocked ? (_weekend.closedKind || 'weekend') : null,
        resumesOn: _resume ? _resume.date : _weekend.resumesOn,
        resumesAt: _resume ? _resume.iso : null,
        // 쉬는 날 미게시 공고가 실제로 다시 열릴 때만 true — 공개 뷰와 같은 판정(끝났거나 총원이 찬 공고 카드가 재개 날짜를 말하지 않게).
        // 쉬는 날이 아니면 null — 단, 총원이 이미 찬 공고(보관 제외)의 오픈 전·진행 없는 날은 false.
        willResume: _weekend.blocked ? (isArchivedCampaign(r) ? false : _willResume(r, stateCnt, st, _resume, _sch))
          : (!isArchivedCampaign(r) && _endedWhileWaiting(r, stateCnt, st, _sch) ? false : null),
        // 표(주문 원장) 기준 총량(2단계) — null = 집계 불가/연결 없음(카드는 표 기준 문구를 그리지 않는다)
        tableQuota: st.tableQuota || null,
        todayCount: st.todayCount, dailyQuota: st.dailyQuota,
        // 표 기준 오늘 참여 인원(B안) — null = 셀 수 없음(연결 탭 없음·조회 실패).
        //   화면은 이 값이 있으면 이것을 쓰고, 없으면 종전 todayCount 로 폴백하며 그 사실을 말한다.
        todayFilled: receiptShownTodayFilled(stateCnt, st) != null ? receiptShownTodayFilled(stateCnt, st)   // ★ 결정 507 — 영수증 공고 = 판정의 오늘 참여 수
          : (_filled && r.linked_sheet_id && r.linked_tab_name)
          ? (_filled.map.has(_filled.key(r.linked_sheet_id, r.linked_tab_name))
            ? _filled.map.get(_filled.key(r.linked_sheet_id, r.linked_tab_name)) : null)
          : null,
        carryAdded: st.carryAdded || 0,   // 066: 전일 미달분 이월로 오늘 더 열린 수(관리자 표시용)
        // 095: 오늘 명시 조절값(카드 "조절" 칩) + 차수 요약(카드 "1차 200/200 · 2차 12/100" 칩)
        todayPlanned: st.todayPlanned != null ? st.todayPlanned : null,
        planAdjusted: st.planAdjusted === true,
        // 그날의 "평소 인원"(시트 공고 = 시트 행 수 / 그 외 = 일건수) — 카드 툴팁이 daily_limit 을
        // 기본이라고 말하면 시트 일정 공고에서 거짓말이 된다(코드리뷰 #5).
        todayBaseline: st.todayBaseline != null ? st.todayBaseline : null,
        rounds: roundsMap.get(r.id) || null,
        // 098: 이월 보류 — 카드 ⏸ 칩 재료. carryHeld null = 계산 불가(칩 미표시 — 0으로 위장 금지).
        //   반영 합계를 모르면(carrySumMap null) 잔량도 모름 — 이미 반영한 인원까지 다시 세면
        //   부풀린 칩이 원클릭 이중 반영을 유도한다(코드리뷰 M3).
        carryMode: isCarryHold(r) ? 'hold' : 'auto',
        //   ★ 시트 일정 공고는 heldCarry 가 null 을 돌려준다(보류 미적용 — 효과 없는 칩 금지).
        carryHeld: carrySumMap === null ? null : heldCarry(r, cnt, _todayStr, carrySumMap.get(r.id) || 0, _sch),
        opensAt: st.opensAt, closesAt: st.closesAt, cutoffAt: st.cutoffAt,
        allDay: st.allDay === true,
        startDate: st.startDate || null,
        endDate: st.endDate || null,
        nextWorkDate: st.nextWorkDate || null,
        reopensAt: st.reopensAt || null,
        ops: {
          holdNow: cnt.activeHolds,
          todayHold: cnt.todayActiveHolds,
          todaySubmitted: cnt.todaySubmitted,
          totalConfirmed: cnt.submittedAll,
          // ★ 결정 240 — 바로 구매까지 넣은 확정 수(정원 엔진 셈 · 날짜 = 구매양식 제출 시각 KST).
          //   directCountable=false(공유 작업표·연결 없음·조회 실패) 면 공고 참여만 — 화면이 그 사실을 말한다.
          //   위 두 칸(공고 참여만)은 구버전 화면 호환·진단용으로 그대로 둔다.
          ...(() => {
            const c = require('../services/quotaFloor.service').confirmedWithDirect(cnt, _directMap ? _directMap.get(r.id) : null);
            const dmr = _directMap ? _directMap.get(r.id) : null;
            return { todayConfirmedAll: c.today, totalConfirmedAll: c.total, directCountable: c.attributable, directShared: c.sharedTab,
              // 결정 242: 규칙 위반 표시가 붙은 바로 구매 수(카드 주황 배지) — 공유 작업표는 귀속할 수 없어 0.
              //   조회 실패는 null(모름) — 카드가 깨끗하게 보이지 않게 "?" 로 그린다(Codex PR #1628).
              ruleViolations: !c.attributable ? 0 : (dmr ? (Number(dmr.flagged) || 0) : null) };
          })(),
          late: lateMap.get(r.id) || 0,
          blogPending: blogPendingMap.get(r.id) || 0,   // 127: 승인 대기(블로그) — 카드 관제 배지
        },
      };
    });
    if (_photoUnc.size) for (const d of data) { const n = _photoUnc.get(`${d.linked_sheet_id}|${d.linked_tab_name}`); if (n > 0) d.photoUnconfirmed = n; }   // 결정 525 — 카드 「확정 전 N장」(0 이면 키 없음)
    for (const d of data) if (d && inflowMixed.has(d.id)) {
      d.inflowMixed = true;
      d.inflowUnits = [...(inflowUnits.get(d.id) || new Map())].map(([name, type]) => ({ name, type }));
    }   // 결정 333 — 가산 필드(없으면 종전 칩)
    /* ★ 결정 389: 「원본 오더 삭제됨」 — 홈 작업 목록과 같은 맵을 **한 번** 불러 공고마다 연결 작업 좌표로 찾는다(N+1 없음).
       값은 { deletedAt } 하나(지운 직원 이름 없음) · 조회 실패 = 칸 없음(목록은 그대로). 이 목록은 관리자·내부 직원 전용 경로다. */
    try {
      const _sod = await require('../services/trackB.service').sourceOrderDeletedMap();
      for (const d of data) { const v = _sourceOrderDeletedFor(_sod, d); if (v) d.sourceOrderDeleted = v; }
    } catch (e) { logger.warn(`[campaign] admin/list 원본 오더 삭제됨 확인 실패(표시 없이 계속): ${e.message}`); }
    res.json({ ok: true, data, serverNow: now.toISOString(), archivedView: _archivedView, archivedCount: _archivedCount });
  } catch (err) {
    next(err);
  }
}

/* POST /api/campaign/admin/:id/archive {archived:true|false} — 보관/보관 해제 (130)
   ★ 게이트는 adminOrMaster(정원·총량 변경과 같은 급 — 남의 업체 공고를 치울 수 있다).
   ★ 스코프 토큰(via:'reviewer_campaign')은 PUT /api/campaign/admin/:id 끝앵커로만 허용되므로
     이 POST 에 도달 불가(노출 권한 상승 차단 — flags 와 같은 규율). */
router.post('/admin/:id/archive', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { id } = req.params;
    const want = (req.body || {}).archived;
    if (typeof want !== 'boolean') {
      return res.status(400).json({ ok: false, error: 'archived(true|false)를 명시하세요.' });
    }
    const svc = require('../services/campaignArchive.service');
    const by = (req.admin && req.admin.name) || null;
    const out = want ? await svc.archiveCampaign(pool, id, by) : await svc.unarchiveCampaign(pool, id);
    // ★ /list 5초 캐시 즉시 무효화 — 보관하자마자 리뷰어 목록에서 빠지게(flags 와 같은 처리).
    if (out.ok) _listCache = { at: 0, rows: null, countsMap: null, feeMap: null };
    if (!out.ok) {
      // 검증 실패는 400대로 — errorHandler 500 마스킹이면 담당자가 무엇을 고칠지 모른다.
      return res.status(out.code === 'not_found' ? 404 : 409).json(out);
    }
    res.json(out);
  } catch (err) {
    if (err && err.code === '42703') {
      logger.error(`[campaign] archived_at 컬럼 없음(migration 130 미적용): ${err.message}`);
      return res.status(503).json({ ok: false, code: 'not_ready', error: '보관 기능이 아직 준비되지 않았습니다(migration 130 미적용) — 관리자에게 알려주세요.' });
    }
    next(err);
  }
});
_handlers.adminArchive = lastRouteHandler(router); // Track B 프록시가 이 이름으로 부른다(결정 270)

// POST /api/campaign/admin/:id/flags {popular} — 인기상품 ON/OFF.
//   과거 별표 우선노출 데이터(pinned_at)는 보존하되 더 이상 정렬·UI·API에서 사용하지 않는다.
//   ★ 스코프 토큰(via:'reviewer_campaign')은 authMiddleware가 PUT /api/campaign/admin/:id 끝앵커로만
//     허용하므로 이 POST에는 도달 불가(약한 신원의 노출순서·게이트 조작 차단).
router.post('/admin/:id/flags', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { id } = req.params;
    const b = req.body || {};
    if (b.popular === undefined) {
      return res.status(400).json({ ok: false, error: 'popular 값이 필요합니다.' });
    }
    const client = await pool.connect();
    let rows;
    try {
      await client.query('BEGIN');
      ({ rows } = await client.query(
        `UPDATE recruit_campaigns SET
           is_popular = $2::boolean,
           updated_at = NOW()
         WHERE id = $1
         RETURNING id, is_popular`,
        [id, b.popular === true]));
      if (!rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ ok: false, error: '캠페인을 찾을 수 없습니다.' }); }

      await client.query('COMMIT');
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
      throw e;
    } finally { client.release(); }
    // ★ /list 5초 캐시 즉시 무효화 — 토글 직후 인기 배지·참여 게이트 안내가 즉시 바뀌게.
    _listCache = { at: 0, rows: null, countsMap: null, feeMap: null };
    res.json({ ok: true, isPopular: rows[0].is_popular });
  } catch (err) {
    next(err);
  }
});
_handlers.adminFlags = lastRouteHandler(router); // Track B 프록시가 이 이름으로 부른다(결정 270)

/* ★★ 결정 260 — 공고별 필수 배송메세지. 거대한 INSERT/UPDATE 자리표에 끼우지 않고 저장 직후 이 칸만 따로 쓴다
   (다른 작업이 같은 자리표를 바꿔도 번호가 어긋나지 않게). undefined = 유지(이 칸이 없는 화면·리뷰어앱 편집).
   ★ 실패는 숨기지 않는다 — 이 칸이 안 저장되면 "00 확인"이 조용히 꺼진다. 응답 경고로 화면에 알린다. */
async function _saveRequiredDeliveryMemo(id, value, row) {
  if (value === undefined || value === null) return null;
  const v = require('../services/requiredDeliveryMemo.service').normalizeRequired(value);
  try {
    await pool.query('UPDATE recruit_campaigns SET required_delivery_memo = $2 WHERE id = $1', [id, v]);
    if (row) row.required_delivery_memo = v;
    return null;
  } catch (e) {
    logger.warn(`[campaign] 필수 배송메세지 저장 실패(${id}): ${e.message}`);
    return '필수 배송메세지 저장 실패: ' + e.message;
  }
}

/* ★★ 결제금액 규칙(2026-12-07) — 공고별 「배송비 조건」「사전 협의 쿠폰」. 필수 배송메세지(결정 260)와 같은 방식: 거대한 INSERT/UPDATE 자리표에 끼우지 않고
   저장 직후 이 칸들만 따로 쓴다. undefined = 유지(이 칸이 없는 화면·리뷰어앱 편집) · 조건을 보냈을 때만 금액을 다룬다(유료가 아니면 '').
   정규화는 capturePayment 단일 출처(모르는 값 = 미설정). ★ 실패는 숨기지 않는다 — 안 저장되면 판독이 기본 규칙으로 돈다(응답 경고). */
async function _saveShippingCoupon(id, body, row, db = pool) {
  const b = body || {};
  const has = k => b[k] !== undefined && b[k] !== null;
  if (!has('shipping_fee_type') && !has('agreed_coupon')) return null;
  const st = require('../services/capturePayment.service').normalizeSettings(b);
  const sets = []; const params = [id];
  const add = v => { params.push(v); return `$${params.length}`; };
  if (has('shipping_fee_type')) {
    sets.push(`shipping_fee_type = ${add(st.shippingType)}`);
    sets.push(`shipping_fee = ${add(st.shippingFee == null ? '' : String(st.shippingFee))}`);
  }
  if (has('agreed_coupon')) sets.push(`agreed_coupon = ${add(st.agreedCoupon)}`);
  try {
    await db.query(`UPDATE recruit_campaigns SET ${sets.join(', ')} WHERE id = $1`, params);
    if (row) { if (has('shipping_fee_type')) { row.shipping_fee_type = st.shippingType; row.shipping_fee = st.shippingFee == null ? '' : String(st.shippingFee); } if (has('agreed_coupon')) row.agreed_coupon = st.agreedCoupon; }
    return null;
  } catch (e) {
    logger.warn(`[campaign] 배송비 조건·협의 쿠폰 저장 실패(${id}): ${e.message}`);
    return '배송비 조건·사전 협의 쿠폰 저장 실패: ' + e.message;
  }
}

/* ★★ 결정 383 — 공고별 「분류 후보」(옵션 없는 「택1」 공고: `피치, 레몬, 스트로베리`). 리뷰웹 전용 칸(인트라넷 공유 칸 아님) —
   거대한 INSERT/UPDATE 자리표에 끼우지 않고 저장 직후 이 칸만 따로 쓴다(결정 260 과 같은 이유). undefined = 유지(이 칸이 없는 화면).
   후보가 둘 이상이고 분류할 수 있는 공고면 연결 작업표에 「분류」 칸(추가 열)을 미리 만든다 — **옵션 저장 뒤에** 불러야 옵션 수를 바로 본다.
   ★ 실패는 숨기지 않는다(응답 경고) · 칸 만들기 실패는 경고만(첫 제출 때 다시 만든다). */
async function _saveClassifyCandidates(id, value, row) {
  if (value === undefined || value === null) return null;
  const v = require('../utils/productCaptureMatch').formatClassifyCandidates(String(value).slice(0, 1000));
  try {
    await pool.query('UPDATE recruit_campaigns SET classify_candidates = $2 WHERE id = $1', [id, v]);
    if (row) row.classify_candidates = v;
  } catch (e) {
    logger.warn(`[campaign] 분류 후보 저장 실패(${id}): ${e.message}`);
    return '분류 후보 저장 실패: ' + e.message;
  }
  if (!v) return null;
  try { await require('../services/captureClassify.service').ensureClassifyColumnForCampaign(id, { by: '공고 저장' }); }
  catch (e) { logger.warn(`[campaign] 「분류」 칸 보장 실패(${id} — 첫 제출 때 다시 만든다): ${e.message}`); }
  return null;
}

// POST /api/campaign/admin/create — 캠페인 생성
router.post('/admin/create', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const isDualCreate = campaignHasDualChannels(req.body);
    const dualSettings = require('../services/dualChannelSettings.service');
    if (isDualCreate) {
      if (!require('../services/dualChannelRuntime.service').isDualChannelReady('settings')) return res.status(409).json({ ok: false, ...DUAL_CHANNEL_NOT_READY });
      try { req.body = dualSettings.normalizeCampaignSettings(req.body); }
      catch (e) { return res.status(409).json({ ok: false, code: e.code || 'invalid_dual_channel', error: e.message }); }
    }
    const {
      title, channel, channel_custom, manager, time_range,
      delivery_type, review_fee, badges, notes, chat_url,
      status, sort_order, max_slots, deadline, description,
      linked_sheet_id, linked_tab_name, linked_tab_gid, linked_tab_mode,
      // ★ M2 변경②: 참여형 발행 필드
      participation_mode, thumbnail_url, landing_url, daily_limit, recruit_total,
      window_start, window_end, close_buffer_min, hold_ttl_min, work_detail, source_work_order_id,
      start_date, // ★ 062: 시작일(YYYY-MM-DD) — 시작일 전 게시 시 오픈예정 카운트다운
      multi_account_mode, multi_daily_limit, sub_hold_ttl_min, // ★ 063: 타계정 추가참여(§09-1·5·2)
      repurchase_days, // ★ 148: 공고별 재참여 제한(0=제한 없음, 1~365일)
      options, // ★ 061: 상품옵션 목록(참여형)
      fee_schedules, // ★ 082: 기간별 리뷰비 구간(배열 전달 시에만 저장, 미전달=변경 없음)
      reviewer_hidden, // ★ 085: 리뷰어 미노출(비공개/테스트 공고) — 목록에서만 숨김, 참여는 정상
      transfer_bank, transfer_memo, // ★ 086: 입금 이체은행(kbank|hana, 빈 값=자동)·받는분 통장표시
      review_type, review_type_mix, // 혼합 시 유형별 수량을 함께 저장(합계=총인원)
      carry_mode, // ★ 098: 이월 반영 방식 — 발행 시 세그먼트 선택이 조용히 'auto'로 떨어지지 않게(코드리뷰 M1)
      carry_strategy, // ★ 139: next|spread|extend — 공고 설정의 실제 이월 배치 규칙
      work_kind, // ★ 099: 체험단 종류(review|blog) — 빈 값=리뷰체험단(기존 동작). 블로그면 리뷰타입 미사용
      cash_receipt_required, // 모집공고 직접 설정 — 무시트 공고도 구매 안내·배지에 반영
      required_delivery_memo, // ★ 결정 260: 필수 배송메세지(''=확인 안 함) — 아래 _saveRequiredDeliveryMemo 가 따로 저장
      min_blog_grade, // ★ 결정 508: 블로그 공고 최소 등급(''=기준 없음 · 미전송=유지) — 아래 saveMinBlogGrade 가 저장 직후 따로 저장(블로그 공고만)
      blog_fast_bonus, // ★ 결정 512: 블로그 빠른 포스팅 추가금 구간표(미전송=유지 · []=비움) — 아래 saveBlogFastBonus 가 저장 직후 따로 저장(블로그 공고만 · 틀린 값은 쓰기 전 400)
      blog_guide, // ★ 결정 522: 블로그 가이드 칸(미전송=유지 · 빈 값=가이드 없음) — 아래 saveBlogGuide 가 저장 직후 따로 저장(블로그 공고만 · 틀린 값은 쓰기 전 400)
      shipping_fee_type, shipping_fee, agreed_coupon, // ★ 결제금액 규칙(2026-12-07): 배송비 조건·금액·사전 협의 쿠폰 — 아래 _saveShippingCoupon 이 따로 저장
      classify_candidates, // ★ 결정 383: 분류 후보(''=사용 안 함) — 아래 _saveClassifyCandidates 가 따로 저장
      workboard_display_name, // 탭 단위 표시 별칭(실제 상품명·주문/참여 이력은 무접촉)
      // ★ 135: 회수·혼합 부속정보. 배송유형이 그 기본형일 때만 저장하고, 아니면 비운다
      //   (작업오더 접수의 _deliveryMixJson·_recallFields 와 같은 규율 — 유형을 바꾸면
      //    옛 조합이 남아 작업표가 유령 배분을 돈다).
      delivery_type_mix, delivery_review_fee_mix, recall_courier, recall_product,
    } = req.body;

    const requestedSkipWeekends = req.body.skip_weekends === true;
    // ★ 결정 512 — 빠른 포스팅 추가금 구간표가 틀렸으면 **쓰기 전에** 거절한다(조용히 비우거나 고쳐 저장하지 않는다)
    const _bfbCheck = blogFastBonusSvc.parseRequest(blog_fast_bonus);
    if (!_bfbCheck.ok) return res.status(_bfbCheck.status).json({ ok: false, reason: _bfbCheck.reason, error: _bfbCheck.error });
    // ★ 결정 522 — 블로그 가이드 칸이 틀렸으면 쓰기 전에 거절한다(조용히 비우거나 고쳐 저장하지 않는다 · 사유는 utils/blogGuide 한 곳)
    const _bgdCheck = blogGuideSvc.parseRequest(blog_guide);
    if (!_bgdCheck.ok) return res.status(400).json({ ok: false, reason: 'blog_guide_invalid', error: _bgdCheck.error });
    if (!title || !title.trim()) {
      return res.status(400).json({ ok: false, error: '공고 제목을 입력해주세요.' });
    }
    // ★★ 결정 404(완화 금지) — 아직 준비 안 된 체험단 종류(네이버예약리뷰)로는 공고를 만들지 않는다(쓰기 전 거절 — 상품 리뷰 공고가 되지 않게).
    if (!isWorkKindReady(work_kind)) return res.status(409).json(workKindNotReadyBody(work_kind));
    // ★★ 결정 438(사용자 확정 Q8 ①) — 영수증리뷰 공고에는 현금영수증 칸·안내를 켜지 않는다(쓰기 전 거절 · 판정 = receiptPool.service.cashReceiptBlocked 하나).
    if (cash_receipt_required === true && await receiptPoolSvc.cashReceiptBlocked(pool, { workKind: work_kind, sheetId: linked_sheet_id, tabName: linked_tab_name })) {
      return res.status(409).json({ ok: false, code: receiptPoolSvc.CASH_RECEIPT_BLOCK.code, error: receiptPoolSvc.CASH_RECEIPT_BLOCK.message });
    }
    // ★★ 결정 505(완화 금지) — 옛 방식(참여형 아님) 공고는 새로 만들지 않는다(쓰기 전 거절). 결정 470 이 옛 방식 공고의 신청을 410 으로 걷은 뒤
    //   옛 방식 공고는 아무도 신청 못 하는 막다른 길이다. 화면(workdesk 발행 창)은 신규를 항상 participation_mode:true 로 보낸다 —
    //   빠뜨리거나 false 로 오는 직접 호출은 "참여형으로 바꿔 저장"하지 않고 거절한다(조용히 바꾸면 보낸 사람이 모른다). 판정은 저장과 같은 `=== true`.
    if (participation_mode !== true) {
      return res.status(400).json({ ok: false, code: 'legacy_create_removed', error: '이제 참여형 공고만 만들 수 있어요. 참여형으로 다시 만들어 주세요.' });
    }
    if (start_date && !/^\d{4}-\d{2}-\d{2}$/.test(String(start_date))) {
      return res.status(400).json({ ok: false, error: '시작일 형식이 올바르지 않습니다. (YYYY-MM-DD)' });
    }
    const repurchaseDaysState = _normalizeRepurchaseDays(repurchase_days, 14);
    if (repurchaseDaysState.error) return res.status(400).json({ ok: false, error: repurchaseDaysState.error });
    const normalizedReviewType = normalizeReviewType(review_type);
    const reviewMixState = normalizeReviewTypeMix(review_type_mix);
    const reviewMixError = validateReviewTypeMix(normalizedReviewType, reviewMixState, recruit_total, { requireWhenMixed: true });
    if (reviewMixError) return res.status(400).json({ ok: false, error: reviewMixError });
    // ★ 135: 배송 부속정보 — 리뷰 혼합과 같은 모양(합계 = 총 건수).
    const deliveryBase = deliveryBaseType(delivery_type);
    const deliveryMixState = normalizeDeliveryTypeMix(delivery_type_mix);
    const deliveryMixError = validateDeliveryTypeMix(deliveryBase, deliveryMixState, recruit_total, { requireWhenMixed: true });
    if (deliveryMixError) return res.status(400).json({ ok: false, error: deliveryMixError });
    // ★ 기본형이 아니면 비운다 — "혼합으로 저장했다가 실배송으로 바꾼" 공고에 옛 조합이 남으면
    //   작업표 열 보장이 있지도 않은 배분을 돌린다(order.routes 와 같은 규율).
    const storeDeliveryMix = deliveryBase === '혼합' ? (deliveryMixState.mix || []) : [];
    const deliveryFeeMixState = normalizeDeliveryReviewFeeMix(delivery_review_fee_mix);
    // 구 화면/기존 API는 단일 review_fee만 보낸다. 새 혼합 설정을 보냈을 때만 두 값을
    // 완성형으로 요구해, 배포 직후 기존 공고 생성·수정 경로를 막지 않는다.
    const deliveryFeeMixError = validateDeliveryReviewFeeMix(deliveryBase, deliveryFeeMixState, {
      requireWhenMixed: delivery_review_fee_mix !== undefined,
    });
    if (deliveryFeeMixError) return res.status(400).json({ ok: false, error: deliveryFeeMixError });
    const storeDeliveryReviewFeeMix = deliveryBase === '혼합' ? (deliveryFeeMixState.mix || []) : [];
    const storeRecallCourier = deliveryBase === '회수' ? String(recall_courier || '').trim() : '';
    const storeRecallProduct = deliveryBase === '회수' ? String(recall_product || '').trim() : '';
    const normOpts = _normalizeOptionsInput(options);
    const optionThumbError = _optionThumbError(normOpts);
    if (optionThumbError) return res.status(400).json({ ok: false, error: optionThumbError });
    if (normalizedReviewType !== 'mixed' && normOpts) normOpts.forEach(option => { option.reviewTypeMix = []; });
    const optionReviewMixError = validateOptionReviewTypeMix(normalizedReviewType, normOpts);
    if (optionReviewMixError) return res.status(400).json({ ok: false, error: optionReviewMixError });
    const inflowGuideError = _validateActiveUnitInflowGuides(_savedInflowType(work_detail), normOpts);
    if (inflowGuideError) return res.status(400).json({ ok: false, error: inflowGuideError });
    const normalizedBadges = normalizeRecruitBadges(badges, {
      cashReceiptRequired: cash_receipt_required === true,
      channel: channel || '',
      reviewType: normalizedReviewType || '',
      reviewTypeMix: reviewMixState.mix || [],
    });

    // ★ 연결 탭 자동 보정 — 폼에서 못 골랐어도 작업오더의 작업시트탭으로 채운다(빈 값일 때만).
    //   게이트 판정 **전에** 채워야 "탭 미연결"로 게시가 막히는 것을 실제로 막을 수 있다.
    const intentionallyUnlinked = linked_tab_mode === 'unlinked';
    let lSheet = intentionallyUnlinked ? '' : linked_sheet_id;
    let lTab = intentionallyUnlinked ? '' : linked_tab_name;
    let lGid = intentionallyUnlinked ? '' : linked_tab_gid;
    const sourceWorkOrder = await _linkedTabFromWorkOrder(source_work_order_id);
    if (!intentionallyUnlinked && (!lSheet || !lTab)) {
      const wo = sourceWorkOrder;
      if (wo) {
        lSheet = lSheet || wo.sheetId; lTab = lTab || wo.tabName; lGid = lGid || wo.tabGid;
        logger.info(`[campaign] 연결탭 자동 보정(생성): wo=${source_work_order_id} → ${wo.tabName}`);
      }
    }
    /* ★ 결정 247 — 이체은행 「업체입금」 쓰기 규칙(advertiserPayout.guardTransferBankWrite 단일 출처).
         새 공고는 그 작업의 **가장 최근 공고**가 되어 이체은행 판정을 넘겨받는다 — 그래서 "지금 그 작업의 실제 값"과 비교한다:
         ① 업체입금으로 켜기 = 고를 수 있는 작업만 ② 지금 업체입금인 작업에 다른 은행(기본 자동 포함)으로 새 공고 = 화면 확인 표시가
         없으면 **업체입금을 이어받는다**(조용히 꺼지면 업체가 보낸 미기록 줄이 우리 입금 목록으로 돌아온다 · Codex 리뷰). */
    let _createTransferBank = transfer_bank;
    let _createBankKept = null;
    if (transfer_bank !== undefined && lSheet && lTab) {
      const pay = require('../services/payment.service');
      const curCamp = await pay.campaignForTab(lSheet, lTab).catch(() => null);
      const { rows: curTab } = await pool.query(
        'SELECT transfer_bank FROM tab_configs WHERE sheet_id = $1 AND tab_name = $2 LIMIT 1', [lSheet, lTab]);
      const curEff = _effGoodsAdvCode(pay, curCamp && curCamp.transferBank, curTab[0] && curTab[0].transfer_bank);
      const g = await require('../services/advertiserPayout.service').guardTransferBankWrite({
        current: curEff, incoming: _normTransferBank(transfer_bank) || '', ack: req.body.transfer_bank_disable_ack, sheetId: lSheet, tabName: lTab,
        slot: 'campaign_new' });   // 새 공고 = 그 작업의 가장 최근 공고 → 실제 입금 방식으로 판정(Codex PR #1699)
      if (g.action === 'reject') return res.status(400).json({ ok: false, code: 'ADVERTISER_PAYOUT_NOT_ALLOWED', error: g.message });
      if (g.action === 'keep') { _createTransferBank = curEff; _createBankKept = g; }   // 결정 292 — 제품비 업체도 그대로 이어받는다
    } else if (_isGoodsAdvBank(transfer_bank)) {
      const g = await _advertiserPayoutGate(lSheet, lTab);   // 연결 작업이 없으면 no_tab
      if (!g.ok) return res.status(400).json({ ok: false, code: 'ADVERTISER_PAYOUT_NOT_ALLOWED', error: g.message });
    }
    const effectiveSkipWeekends = sourceWorkOrder
      ? sourceWorkOrder.skipWeekends
      : requestedSkipWeekends;
    const hasWorkboardDisplayName = Object.prototype.hasOwnProperty.call(req.body, 'workboard_display_name');
    const workboardDisplayName = _normalizeWorkboardDisplayName(workboard_display_name);
    if (hasWorkboardDisplayName && workboardDisplayName.length > 100) {
      return res.status(400).json({ ok: false, error: '작업보드 표시명은 100자 이하로 입력해주세요.' });
    }
    if (hasWorkboardDisplayName && (!lSheet || !lTab)) {
      return res.status(400).json({ ok: false, error: '작업보드 표시명은 연결된 작업보드에서만 설정할 수 있습니다.' });
    }

    /* ★ 127: 블로그 공고의 일건수 정규화 — 블로그는 '그날 정원' 개념이 없다(구매일 미정·승인제).
       일건수가 비면 총모집(무제한이면 9999)으로 채워 활성화 게이트·상태엔진(daily_done 판정)이
       블로그 모집을 조용히 막지 않게 한다. **상태엔진은 무수정**(가장 위험한 경로 무접촉) —
       daily=총원이면 일일 마감이 총원 마감보다 먼저 올 수 없어 리뷰 규칙 위에서 안전하다. */
    let effDailyLimit = Number(daily_limit) || 0;
    if (isBlogKind(workKindForStore(work_kind)) && effDailyLimit <= 0) {
      effDailyLimit = (Number(recruit_total) || 0) > 0 ? Number(recruit_total) : 9999;
    }

    // 참여형을 active로 "생성"하는 것도 활성화 게이트 통과 필요(status 라우트 우회 방지)
    if (participation_mode && (status === 'active')) {
      const errs = _participationActivationErrors({
        linked_sheet_id: lSheet, linked_tab_name: lTab, linked_tab_gid: lGid, window_start, window_end, daily_limit: effDailyLimit,
      });
      if (errs.length) return res.status(400).json({ ok: false, error: '참여형 활성화 불가: ' + errs.join(', ') });
    }

    /* ★ 결정 246: 작업오더 하나에 살아 있는 모집공고는 하나 — 두 담당자가 같은 오더 화면을
       열어 둔 채 1분 사이에 둘 다 [공고 만들기]를 눌러 같은 작업표를 가리키는 공고가 두 장
       생겼다(2026-10-13 실사례: 하나는 게시, 하나는 임시저장 — 숫자는 같은 작업표라 똑같이 보임).
       화면의 버튼 숨김(linked_campaign_id)은 열어 둔 옛 화면을 못 막으므로 서버가 막는다.
       ★ 같은 오더 생성끼리 직렬화(advisory xact lock) — 확인과 저장 사이에 다른 생성이 끼지 못하게.
       ★ 보관(archived)된 공고는 세지 않는다 — 다시 모집할 길을 막지 않는다(막다른 길 방지).
         대신 보관 해제가 같은 키로 같은 검사를 한다(campaignArchive.unarchiveCampaign — 우회 경로 차단).
       ★ 짝짓기는 역방향(work_orders.linked_campaign_id)까지 — linkedRecruitQuota 단일 출처(Codex PR #1632).
       ★ 오더 없이 만드는 공고(source_work_order_id 빈 값)는 종전 그대로 — 검사·잠금 없음. */
    const _srcWoId = String(source_work_order_id || '').trim();
    if (_srcWoId) {   // 결정 529: 돌려보낸 오더의 자동 삭제와 겹치지 않게 먼저 잡는다
      const returned = require('../services/returnedOrderCleanup.service');
      if (!await returned.claimReturnedOrder(_srcWoId)) return res.status(409).json(returned.AUTO_DELETED_BODY);
    }
    const _campaignId = _genCampaignId();
    const lifecycle = require('../services/dualChannelLifecycle.service');
    const dualScope = isDualCreate && _srcWoId ? await lifecycle.discoverDualScope(pool, [{ workOrderId: _srcWoId }]) : null;
    const _insClient = (_srcWoId || isDualCreate) ? await pool.connect() : null;
    let dualLink = null;
    let rows;
    let _qtyTierRows = [];   // ★ 결정 289 — 같은 트랜잭션에서 공고와 함께 저장
    try {
      if (_insClient) {
        await _insClient.query('BEGIN');
        if (isDualCreate) {
          // A new campaign is not discoverable yet. Reserve its ID with the
          // discovered source scope, all sorted before L1 or row locks.
          for (const id of [...new Set([_campaignId, ...(dualScope?.campaignIds || [])])].sort()) await _insClient.query(`SELECT pg_advisory_xact_lock(hashtext('dual_channel_lifecycle'), hashtext($1))`, [id]);
          if (dualScope) await lifecycle.assertDualProvenanceUnchanged(_insClient, dualScope);
        }
        const _lrq = require('../services/linkedRecruitQuota.service');
        await _lrq.lockWorkOrderCampaigns(_insClient, [_srcWoId]);
        const _dup = await _lrq.liveCampaignForWorkOrders(_insClient, [_srcWoId]);
        const dupRows = _dup ? [_dup] : [];
        if (dupRows.length) {
          await _insClient.query('ROLLBACK');
          return res.status(409).json({
            ok: false, code: 'WORK_ORDER_CAMPAIGN_EXISTS', campaignId: dupRows[0].id,
            error: `이 작업오더로 만든 모집공고가 이미 있습니다 — 「${dupRows[0].title || dupRows[0].id}」. 새로 만들지 말고 그 공고를 열어 수정해 주세요.`,
          });
        }
        /* ★★ 결정 289 — 오더의 인당 구매수량 단계를 공고로 복사할 줄을 **INSERT 전에** 만든다.
           짝지을 수 없으면 공고를 만들지 않는다(400) — 단계 없이 게시되면 리뷰어가 모두 1개씩 사고 아무도 모른다.
           ★ 원본은 서버가 오더에서 직접 읽는다(화면이 넘긴 값을 믿지 않는다 — 오더 단계는 접수 뒤 잠겨 있다, 결정 250).
           ★ 블로그 체험단·스위치 꺼짐은 복사하지 않는다(종전 동작). Q&A 체험단은 구매가 없어 단계 자체가 없다. */
        if (campaignQtyTiers.copiesFor(work_kind)) {   // ★ 결정 392 — 복사 조건 단일 출처(R1 반영·보관 해제 비교와 같은 판정)
          const { rows: woRows } = await _insClient.query('SELECT product_options_json FROM work_orders WHERE id = $1', [_srcWoId]);
          try {
            _qtyTierRows = campaignQtyTiers.planTierCopy(woRows[0] && woRows[0].product_options_json, normOpts);
          } catch (tierErr) {
            if (!(tierErr instanceof campaignQtyTiers.QtyTierError)) throw tierErr;
            await _insClient.query('ROLLBACK');
            return res.status(400).json({ ok: false, code: tierErr.code, error: tierErr.message });
          }
        }
      }
    /* ★ 결정 279: 시작일을 비웠거나 오더 희망 시작일을 그대로 받았으면 'pending'(첫 참여일로 맞출 대상) · 사람이 고른 날이면 'manual'.
       오더 날짜는 글자로 읽는다(DATE → Date 변환은 서버 시간대에 따라 하루가 밀린다). 못 읽으면 'manual'(자동으로 바꾸지 않는 쪽). */
    let _startDateBasis = start_date ? 'manual' : 'pending';
    if (start_date && _srcWoId) {
      try {
        // 잠금 tx 밖(pool)에서 읽는다 — 이 조회가 실패해도 공고 저장 tx 를 죽이지 않게
        const { rows: _wsd } = await pool.query(`SELECT to_char(start_date, 'YYYY-MM-DD') AS d FROM work_orders WHERE id = $1`, [_srcWoId]);
        if (_wsd[0] && _wsd[0].d === String(start_date).slice(0, 10)) _startDateBasis = 'pending';
      } catch (_) { /* 모름 = manual */ }
    }
    ({ rows } = await (_insClient || pool).query(
      `INSERT INTO recruit_campaigns
       (id, title, channel, channel_custom, manager, time_range, delivery_type,
        review_fee, badges, notes, chat_url, status, sort_order,
        max_slots, deadline, description, linked_sheet_id, linked_tab_name, linked_tab_gid,
        created_by,
        participation_mode, thumbnail_url, landing_url, daily_limit, recruit_total,
        window_start, window_end, close_buffer_min, hold_ttl_min, work_detail, source_work_order_id,
        start_date, multi_account_mode, multi_daily_limit, sub_hold_ttl_min, reviewer_hidden,
        transfer_bank, transfer_memo, review_type, review_type_mix, carry_mode, carry_strategy, work_kind, skip_weekends, cash_receipt_required,
        delivery_type_mix, delivery_review_fee_mix, recall_courier, recall_product, repurchase_days, start_date_basis)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,
               $21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43,$44,
               $45,$46,$47,$48,$49,$50,$51)
       RETURNING *`,
      [
        _campaignId,
        title.trim(),
        channel || '',
        channel_custom || '',
        manager || '',
        time_range || '',
        delivery_type || '',
        review_fee || 0,
        JSON.stringify(normalizedBadges),
        notes || '',
        chat_url || '',
        status || 'draft',
        sort_order || 0,
        max_slots || 0,
        deadline || null,
        description || '',
        lSheet || '',
        lTab || '',
        lGid || '',
        req.admin?.name || '',
        participation_mode === true,
        thumbnail_url || '',
        landing_url || '',
        effDailyLimit,
        Number(recruit_total) || 0,
        window_start || null,
        window_end || null,
        Number.isFinite(Number(close_buffer_min)) && close_buffer_min !== null && close_buffer_min !== undefined && close_buffer_min !== '' ? Number(close_buffer_min) : 10,
        Number.isFinite(Number(hold_ttl_min)) && hold_ttl_min !== null && hold_ttl_min !== undefined && hold_ttl_min !== '' ? Number(hold_ttl_min) : require('../services/campaignHoldChain.service').MAIN_HOLD_TTL_DEFAULT_MIN,
        _prepWorkDetail(work_detail) ?? null,
        _srcWoId,   // ★ 결정 246: 잠그고 확인한 바로 그 값(앞뒤 공백 정규화)을 저장 — 원문을 저장하면 다음 확인이 못 찾는다
        start_date || null,
        multi_account_mode === true,                            // ★ 063 §09-1: 기본 [불가]
        Math.max(0, Number(multi_daily_limit) || 0),            // ★ 063 §09-5: 0=무제한
        (sub_hold_ttl_min === undefined || sub_hold_ttl_min === null || sub_hold_ttl_min === '')
          ? 15 : Math.max(1, Number(sub_hold_ttl_min) || 15),   // ★ 063 §09-2: 타계정 15분(133, ≥1 클램프 — 0=즉시만료 footgun 차단)
        reviewer_hidden === true,                               // ★ 085: 기본 FALSE(공개) — 명시로만 숨김
        _normTransferBank(_createTransferBank),                 // ★ 086: 빈 값=NULL(작업오더 물건비에서 자동 판정) · 247 업체입금 이어받기
        (transfer_memo === undefined || transfer_memo === null) ? null : String(transfer_memo).trim(), // ★ 086
        normalizedReviewType,                                   // ★ 087: 판정 불가·미전송=NULL(기존 동작)
        JSON.stringify(normalizedReviewType === 'mixed' ? (reviewMixState.mix || []) : []),
        carry_mode === 'hold' ? 'hold' : 'auto',                // ★ 098: auto/hold 만 — 그 외 전부 기본 auto(현행)
        ['next', 'spread', 'extend'].includes(carry_strategy) ? carry_strategy : 'next', // ★ 139: 구 UI 미전송=기존 next
        workKindForStore(work_kind),                            // ★ 099: 체험단 종류. 미전송=''(=리뷰)로 저장 — 기존 동작 불변
        effectiveSkipWeekends,
        cash_receipt_required === true,
        JSON.stringify(storeDeliveryMix),                       // ★ 135: 혼합이 아니면 [] (유형 전환 시 옛 조합 잔류 차단)
        JSON.stringify(storeDeliveryReviewFeeMix),              // ★ 152: 실배송·빈박스별 리뷰비(수량은 delivery_type_mix 단일 원장)
        storeRecallCourier,                                     // ★ 135: 회수가 아니면 '' — NOT NULL 컬럼이라 null 금지
        storeRecallProduct,
        repurchaseDaysState.value,
        _startDateBasis,                                        // ★ 결정 279: pending(안 정함 → 첫 참여일로 맞춤) · manual(사람이 고름)
      ]
    ));
      if (_insClient && _qtyTierRows.length) await campaignQtyTiers.insertTiers(_insClient, rows[0].id, _qtyTierRows);   // ★ 결정 289
      if (isDualCreate) {
        const memo = require('../services/requiredDeliveryMemo.service').normalizeRequired(required_delivery_memo);
        await _insClient.query('UPDATE recruit_campaigns SET required_delivery_memo=$2 WHERE id=$1', [rows[0].id, memo]);
        rows[0].required_delivery_memo = memo;
        await _saveShippingCoupon(rows[0].id, { shipping_fee_type, shipping_fee, agreed_coupon }, rows[0], _insClient);   // 결제금액 규칙(동시진행 공고도 같은 설정)
        await _saveFeeSchedules(rows[0].id, normalizeFeeSchedules(fee_schedules), _insClient);
        if (rows[0].status === 'active') await _insClient.query('UPDATE recruit_campaigns SET published_at=NOW() WHERE id=$1', [rows[0].id]);
        // Read-only discovery after INSERT validates the campaign just reserved
        // above; it does NOT acquire a new upper lock beneath L1.
        const createdScope = await lifecycle.discoverDualScope(_insClient, [{ campaignId: rows[0].id }]);
        dualLink = await dualSettings.finishCampaignCreateInTx(_insClient, rows[0], req.admin?.name || '', createdScope);
      }
      if (_insClient) await _insClient.query('COMMIT');
    } catch (insErr) {
      if (_insClient) await _insClient.query('ROLLBACK').catch(() => {});
      throw insErr;
    } finally {
      if (_insClient) _insClient.release();
    }
    if (isDualCreate) {
      if (dualLink?.quota?.worktable) await require('../services/linkedRecruitQuota.service').rebuildWorktableProjection(dualLink.quota.worktable, 'dual-campaign-create');
      if (dualLink?.afterCommit) {
        await require('../services/sharedPatch.service').finishSharedPatchAfterCommit(dualLink.afterCommit);
        delete dualLink.afterCommit;
      }
      // Existing optional work remains after the single durable business commit.
      let blacklistWarning = null;
      try { await require('../services/reviewerGate.service').blockBlacklistOnCampaign(rows[0].id, req.admin?.name || ''); }
      catch (e) { blacklistWarning = '블랙리스트 자동 차단 실패 — 공고에서 다시 확인해 주세요'; logger.warn('[campaign/create] ' + e.message); }
      const exclusionWarning = await _applyOrderExclusionOnCreate(rows[0].id, source_work_order_id);   // 결정 500 — 인트라넷 오더의 「타 공고 참여자 투입금지설정」
      if (hasWorkboardDisplayName) rows[0].workboard_display_name = await _saveWorkboardDisplayName({ sheetId: lSheet, tabName: lTab, displayName: workboardDisplayName });
      require('../services/cashReceiptContext.service').invalidateCashReceiptContext(rows[0].linked_sheet_id, rows[0].linked_tab_name);
      // ★ 결정 508 — 연결(dual) 공고도 최소 블로그 등급을 쓴다(공유 칸이 아니라 공고 전용 칸 — 커밋 뒤 따로 · 블로그 공고만 · 실패는 경고)
      const minBlogGradeWarning = await blogGradeSvc.saveMinBlogGrade(pool, rows[0].id, min_blog_grade, rows[0]);
      const blogFastBonusWarning = await blogFastBonusSvc.saveBlogFastBonus(pool, rows[0].id, blog_fast_bonus, rows[0]);   // ★ 결정 512
      const blogGuideWarning = await blogGuideSvc.saveBlogGuide(pool, rows[0].id, blog_guide, rows[0]);   // ★ 결정 522
      return res.json({ ok: true, data: rows[0], options: [], feeSchedules: await _loadFeeSchedules(pool, rows[0].id), bidirLink: dualLink, ...(blacklistWarning ? { blacklistWarning } : {}), ...(exclusionWarning ? { exclusionWarning } : {}), ...(minBlogGradeWarning ? { minBlogGradeWarning } : {}), ...(blogFastBonusWarning ? { blogFastBonusWarning } : {}), ...(blogGuideWarning ? { blogGuideWarning } : {}) });
    }
    require('../services/cashReceiptContext.service')
      .invalidateCashReceiptContext(rows[0].linked_sheet_id, rows[0].linked_tab_name);
    // ★ 061: 상품옵션 저장(제공 시). 원자 저장(캠페인 락) — 실패 시 응답에 경고 표면화(조용한 정원 오염 방지, 레드 #7).
    let optionsWarning = null;
    const requiredMemoWarning = (await _saveRequiredDeliveryMemo(rows[0].id, required_delivery_memo, rows[0]))   // ★ 결정 260
      || (await _saveShippingCoupon(rows[0].id, { shipping_fee_type, shipping_fee, agreed_coupon }, rows[0]));   // 결제금액 규칙(2026-12-07)
    const minBlogGradeWarning = await blogGradeSvc.saveMinBlogGrade(pool, rows[0].id, min_blog_grade, rows[0]);   // ★ 결정 508 — 블로그 공고 최소 등급(저장 직후 따로)
    const blogFastBonusWarning = await blogFastBonusSvc.saveBlogFastBonus(pool, rows[0].id, blog_fast_bonus, rows[0]);   // ★ 결정 512 — 블로그 빠른 포스팅 추가금(저장 직후 따로)
    const blogGuideWarning = await blogGuideSvc.saveBlogGuide(pool, rows[0].id, blog_guide, rows[0]);   // ★ 결정 522 — 블로그 가이드(저장 직후 따로)
    /* ★★ 결정 050 개정(사용자 확정 2026-11-05 「b」): 새 공고에도 블랙리스트 전원을 「참여 불가」로 넣는다(「모두 차단」을 누르지 않아도).
       fail-soft — 실패해도 공고는 만들어진다(종전처럼 팝업 「모두 차단」으로 넣을 수 있다) · 응답·로그에 남긴다. */
    let blacklistWarning = null;
    try { await require('../services/reviewerGate.service').blockBlacklistOnCampaign(rows[0].id, req.admin?.name || ''); }
    catch (e) { blacklistWarning = '블랙리스트 자동 차단 실패 — 공고의 [타 공고 참여자 투입금지설정]에서 「모두 차단」을 눌러 주세요'; logger.warn('[campaign/create] 블랙리스트 자동 차단 실패: ' + e.message); }
    const exclusionWarning = await _applyOrderExclusionOnCreate(rows[0].id, source_work_order_id);   // 결정 500 — 인트라넷 오더의 「타 공고 참여자 투입금지설정」
    // 172: 처음부터 게시(모집중)로 만든 공고는 지금을 게시 시각으로 남긴다 — 실패해도 공고 생성은 유지(fail-soft)
    if (rows[0].status === 'active') { try { await pool.query(`UPDATE recruit_campaigns SET published_at = NOW() WHERE id = $1 AND published_at IS NULL`, [rows[0].id]); } catch (e) { logger.warn('[campaign/create] 게시 시각 기록 실패: ' + e.message); } }
    if (normOpts) { try { await _saveCampaignOptions(rows[0].id, normOpts); } catch (e) { optionsWarning = '옵션 저장 실패: ' + e.message; logger.warn('[campaign/create] ' + optionsWarning); } }
    if (hasWorkboardDisplayName) {
      rows[0].workboard_display_name = await _saveWorkboardDisplayName({ sheetId: lSheet, tabName: lTab, displayName: workboardDisplayName });
    }
    if (normOpts) await _ensureLinkedWorktableOptionColumn(rows[0].id, 'create');   // 옵션 2종+ → 연결 작업표에 옵션 칸 보장(fail-soft)
    if (normOpts) await _ensureLinkedWorktableProductColumn(rows[0].id, 'create');  // ★ 138: 상품 2종+ → 「상품」 칸 보장·소급(fail-soft)
    await _ensureLinkedWorktableDeliveryColumns(rows[0].id, 'create');   // ★ 135: 회수·혼합 → 연결 작업표에 부속 열 보장(fail-soft)
    const classifyWarning = await _saveClassifyCandidates(rows[0].id, classify_candidates, rows[0]);   // ★ 결정 383(옵션 저장 뒤)
    // 작업오더와 모집공고는 별도 값이 아니라 같은 목표 인원이다. 생성 시에도 서버가
    // 역방향 링크와 작업오더 정원을 함께 저장해, 프론트 후속 호출 실패로 드리프트하지 않게 한다.
    let quotaSync = null;
    try { quotaSync = await syncCampaignRecruitTotal({ campaignId: rows[0].id, recruitTotal: rows[0].recruit_total }); }
    catch (e) { logger.error('[campaign/create] 작업오더 정원 동기화 실패: ' + e.message); throw e; }
    // ★ 082: 기간별 리뷰비 구간 저장(제공 시). 실패해도 공고 생성은 유지하고 경고만 표면화한다 —
    //   조용히 삼키면 "저장했는데 구간이 없다"가 되고, throw 하면 멀쩡한 공고 발행이 통째로 막힌다.
    const normFees = normalizeFeeSchedules(fee_schedules);
    let feeWarning = null;
    if (normFees) { try { await _saveFeeSchedules(rows[0].id, normFees); } catch (e) { feeWarning = '리뷰비 구간 저장 실패: ' + e.message; logger.warn('[campaign/create] ' + feeWarning); } }
    /* ★★ 결정 182(2026-09-26 — D3-a 뒤집기): 날짜별 인원은 **규칙**(일건수·주말·이월·총량)이 정하고
       작업표가 따라간다. 그래서 작업표의 날짜별 줄 수를 계획으로 **옮겨 적지 않는다**(옮겨 적으면
       그날은 일건수·이월·주말 변경이 반영되지 않는다 — 완화 금지). 대신
       ① 인트라넷 오더의 휴무일만 그날 0명으로 저장하고 ② 작업표 빈 줄 날짜를 규칙에 맞춘다.
       ★ fail-soft — 실패해도 공고 발행은 성공(사유는 planPrefill 로 응답에 싣는다). */
    /* ★ 양방향 4단계-3(결정 275 · 사용자 확정 D1): 인트라넷 오더로 만든 새 공고는 옵션까지 저장된 뒤 바로 연결을 판정한다 —
       값이 같으면 'on'(이후 양쪽 수정이 서로 맞춰짐), 다르면 'diverged'(직원이 쪽을 고를 때까지 종전 동작).
       스위치(in2rw)가 off 면 하지 않는다(전부 꺼짐 = 오늘 동작). fail-soft — 실패해도 공고 발행은 성공. */
    /* ★★ 결정 313(사용자 확정 2026-10-30 「1.가」): 다르면(발행 창에서 상품 이름·구매시간 등을 고쳤다) 오더를 **공고 값으로** 맞추고 연결한다 —
       담당자 팝업 [공고대로 맞추기] 와 같은 판정·같은 저장 길(reconcileOnPublish). 스위치 publish_reconcile 이 on 일 때만.
       못 맞추면 아무것도 바꾸지 않고 diverged 그대로 + 이유(autoReason)를 실어 발행 창이 그 자리에서 알린다. */
    let bidirLink = null;
    if (_srcWoId) {
      try {
        const bsw = await require('../utils/bidirSwitch').readBidirSwitch(pool);
        if (bsw.in2rw !== 'off') {
          const lk = await require('../services/sharedPatch.service').linkSharedOrder({ workOrderId: _srcWoId, actor: req.admin?.name || '공고 발행' });
          bidirLink = { state: lk.body.state || '', code: lk.body.code || '' };
          if (bidirLink.state === 'diverged' && bsw.publish_reconcile === 'on') {
            let ar;
            try { ar = await require('../services/sharedReconcile.service').reconcileOnPublish({ workOrderId: _srcWoId, campaignId: rows[0].id, actor: req.admin?.name || '공고 발행' }); }
            catch (e) { ar = { ok: false, code: 'reconcile_error', reason: '맞추는 중 오류가 났습니다', labels: [] }; logger.warn(`[campaign/create] 발행 자동 맞추기 실패(공고는 발행됨): ${e.message}`); }
            bidirLink = ar.ok ? { state: 'on', code: '', autoReconciled: true, labels: ar.labels }
              : { state: 'diverged', code: ar.code || '', autoReconciled: false, autoReason: ar.reason || '', labels: ar.labels || [] };
            logger.info(`[campaign/create] ${rows[0].id} 발행 자동 맞추기 ${ar.ok ? '완료' : '못 함(' + (ar.code || '') + ')'}: ${(ar.labels || []).join(', ')}`);
          }
        }
      } catch (e) { logger.warn(`[campaign/create] 양방향 연결 판정 실패(공고는 발행됨): ${e.message}`); }
    }
    let planPrefill = null;
    if (participation_mode === true && lSheet && lTab) {
      try {
        const isSl = await require('../utils/sheetlessScope').isSheetless(pool, lSheet, lTab);
        if (isSl) {
          const cp = require('../services/campaignPlan.service');
          const by = req.admin?.name || 'admin';
          planPrefill = await cp.saveOrderHolidayZeros(rows[0], by);
          planPrefill.relay = await cp.relayCampaignWorktable(rows[0].id, { by });
        }
      } catch (e) {
        planPrefill = { ok: false, reason: 'exception', message: e.message };
        logger.warn('[campaign/create] 달력 프리필 실패(공고는 발행됨): ' + e.message);
      }
    }
    /* ★ 결정 369 2단계 — 이체은행 [자동] + 리뷰오더 물건비 업체입금이면 입금 방식을 자동 저장(기존 창구 · 고를 수 없으면 업체 연결 뒤 다시) */
    if (lSheet && lTab) { try { require('../services/advertiserPayoutAuto.service').kickAutoPayout({ sheetId: lSheet, tabName: lTab }); } catch (_) {} }
    res.json({ ok: true, optionThumbnails: true /* ★ 결정 214: 상품 사진 저장을 아는 서버(배포 시차 판별) */,
      advertiserPayoutBank: true /* ★ 결정 247: 이체은행 업체입금을 아는 서버(배포 시차 판별) */,
      splitPayoutBank: true /* ★ 결정 292: 이체은행 제품비 업체(split)를 아는 서버(배포 시차 판별) */,
      ...(_createBankKept ? { transferBankKept: _createBankKept.kept || 'advertiser', transferBankNotice: _createBankKept.notice } : {}),
      data: rows[0], options: await _loadOptionsRaw(pool, rows[0].id),
      feeSchedules: await _loadFeeSchedules(pool, rows[0].id),
      ...(optionsWarning ? { optionsWarning } : {}), ...(feeWarning ? { feeWarning } : {}),
      ...(requiredMemoWarning ? { requiredMemoWarning } : {}),   // ★ 결정 260
      ...(minBlogGradeWarning ? { minBlogGradeWarning } : {}),   // ★ 결정 508
      ...(blogFastBonusWarning ? { blogFastBonusWarning } : {}),   // ★ 결정 512
      ...(blogGuideWarning ? { blogGuideWarning } : {}),   // ★ 결정 522
      ...(classifyWarning ? { classifyWarning } : {}),   // ★ 결정 383
      ...(blacklistWarning ? { blacklistWarning } : {}),   // ★ 결정 050 개정
      ...(exclusionWarning ? { exclusionWarning } : {}),   // ★ 결정 500
      ...(quotaSync ? { quotaSync } : {}),
      ...(bidirLink ? { bidirLink } : {}),
      ...(planPrefill ? { planPrefill } : {}) });
  } catch (err) {
    next(err);
  }
});
_handlers.adminCreate = lastRouteHandler(router); // Track B 프록시가 이 이름으로 부른다(결정 270)

// PUT /api/campaign/admin/:id — 캠페인 수정
router.put('/admin/:id', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    if (campaignHasDualChannels(req.body) && !require('../services/dualChannelRuntime.service').isDualChannelReady('settings')) return res.status(409).json({ ok: false, ...DUAL_CHANNEL_NOT_READY });
    // ★ 리뷰어앱 공고수정 스코프 토큰은 전용 화이트리스트 핸들러로 격리(레드팀 #2/#3/#6)
    //   ★ 옵션(정원·금액) 편집도 이 조기 반환으로 차단됨 — _scopedCampaignEdit는 options를 읽지 않는다
    //     (레드 #4 검토: 약한 신원 리뷰어앱 토큰이 옵션 정원/지급액을 변조하는 파괴표면 차단).
    if (req.admin && req.admin.via === 'reviewer_campaign') {
      return await _scopedCampaignEdit(req, res);
    }
    const { id } = req.params;
    const {
      title, channel, channel_custom, manager, time_range,
      delivery_type, review_fee, badges, notes, chat_url,
      status, sort_order, max_slots, deadline, description,
      linked_sheet_id, linked_tab_name, linked_tab_gid, linked_tab_mode,
      // ★ M2 변경②: 참여형 발행 필드(전부 optional — 미전달 시 기존값 유지)
      participation_mode, thumbnail_url, landing_url, daily_limit, recruit_total,
      window_start, window_end, close_buffer_min, hold_ttl_min, work_detail, source_work_order_id,
      start_date, // ★ 062: undefined/null=유지, ''=시작일 제거, 'YYYY-MM-DD'=설정
      // ★ 063: 타계정 추가참여(전부 optional — 미전달 시 COALESCE로 기존값 유지).
      //   ※ 아래 UPDATE의 $33~$35가 이 이름들을 참조하므로 구조분해 누락 = 수정 저장 전면 ReferenceError(500).
      multi_account_mode, multi_daily_limit, sub_hold_ttl_min,
      repurchase_days, // ★ 148: undefined/null=유지, 0=제한 없음, 1~365일
      options, // ★ 061: 상품옵션 목록(배열 전달 시에만 교체, 미전달=변경 없음)
      fee_schedules, // ★ 082: 기간별 리뷰비 구간(배열 전달 시에만 교체, 미전달=변경 없음)
      reviewer_hidden, // ★ 085: 리뷰어 미노출(비공개/테스트) — undefined=유지, true/false=명시 변경
      transfer_bank, transfer_memo, // ★ 086: undefined=유지 / ''=자동으로 되돌림
      review_type, review_type_mix, // undefined=유지 / mixed면 유형별 수량을 함께 갱신
      work_kind,   // ★ 099: undefined=유지 / ''=해제
      carry_mode, // ★ 098: 이월 반영 방식 'auto'|'hold' — undefined=유지
      carry_strategy, // ★ 139: 이월 배치 전략 next|spread|extend — undefined=유지
      cash_receipt_required, // undefined=유지 / true·false=모집공고 직접 설정
      required_delivery_memo, // ★ 결정 260: undefined=유지 / ''=확인 안 함 — 아래 _saveRequiredDeliveryMemo 가 따로 저장
      min_blog_grade, // ★ 결정 508: undefined=유지 / ''=기준 없음 — 아래 saveMinBlogGrade 가 저장 직후 따로 저장(블로그 공고만 · 연결 공고도)
      blog_fast_bonus, // ★ 결정 512: undefined=유지 / []=비움 — 아래 saveBlogFastBonus 가 저장 직후 따로 저장(블로그 공고만 · 연결 공고도 · 공유 칸 아님)
      blog_guide, // ★ 결정 522: undefined=유지 / 빈 값=가이드 없음 — 아래 saveBlogGuide 가 저장 직후 따로 저장(블로그 공고만 · 연결 공고도 · 공유 칸 아님)
      shipping_fee_type, shipping_fee, agreed_coupon, // ★ 결제금액 규칙(2026-12-07): undefined=유지 / ''=미설정 — 아래 _saveShippingCoupon 이 따로 저장
      classify_candidates, // ★ 결정 383: undefined=유지 / ''=사용 안 함 — 아래 _saveClassifyCandidates 가 따로 저장
      workboard_display_name, // undefined=유지 / ''=표시명 해제(실제 상품명으로 폴백)
      skip_weekends, // undefined=유지 / true·false=주말 게시 직접 설정
      // ★ 135: 회수·혼합 부속정보 — undefined=유지(부속 칸 없는 화면이 저장해도 안 지워진다).
      delivery_type_mix, delivery_review_fee_mix, recall_courier, recall_product,
    } = req.body;

    // ★★ 결정 404(완화 금지) — 공고 종류를 아직 준비 안 된 종류(네이버예약리뷰)로 바꾸지 않는다(보냈을 때만 · 쓰기 전 거절).
    if (work_kind !== undefined && work_kind !== null && !isWorkKindReady(work_kind)) return res.status(409).json(workKindNotReadyBody(work_kind));
    // ★ 결정 512 — 빠른 포스팅 추가금 구간표가 틀렸으면 쓰기 전에 거절한다(미전송 = 유지)
    const _bfbCheck = blogFastBonusSvc.parseRequest(blog_fast_bonus);
    if (!_bfbCheck.ok) return res.status(_bfbCheck.status).json({ ok: false, reason: _bfbCheck.reason, error: _bfbCheck.error });
    // ★ 결정 522 — 블로그 가이드 칸이 틀렸으면 쓰기 전에 거절한다(조용히 비우거나 고쳐 저장하지 않는다 · 사유는 utils/blogGuide 한 곳)
    const _bgdCheck = blogGuideSvc.parseRequest(blog_guide);
    if (!_bgdCheck.ok) return res.status(400).json({ ok: false, reason: 'blog_guide_invalid', error: _bgdCheck.error });
    // ★★ 결정 505(완화 금지) — 지금 참여형인 공고를 옛 방식으로 되돌리지 않는다(쓰기 전 거절). 아래 UPDATE 는 `participation_mode = COALESCE($20, …)` 이고
    //   $20 은 `=== true` 라서 true 가 아닌 값(false·"false"·0·"true" 글자…)은 전부 「옛 방식으로 바꿔라」다. undefined·null = 지금 값 유지(그대로 통과 —
    //   옛 방식 공고 수정·화면의 보존 저장 preserveLegacyCampaign). 이미 옛 방식인 공고·없는 공고는 걸지 않는다(바뀌는 것 없음 · 404 는 종전 흐름).
    if (participation_mode !== undefined && participation_mode !== null && participation_mode !== true) {
      const { rows: _pmCur } = await pool.query('SELECT participation_mode FROM recruit_campaigns WHERE id = $1', [id]);
      if (_pmCur[0] && _pmCur[0].participation_mode === true) {
        return res.status(400).json({ ok: false, code: 'legacy_demote_blocked', error: '참여형 공고는 옛 방식으로 되돌릴 수 없어요. 이 공고는 참여형으로 그대로 두세요.' });
      }
    }
    // ★★ 결정 438(Q8 ①) — 수정으로도 영수증리뷰 공고에 현금영수증을 켜지 않는다(켜는 값을 보냈을 때만 · 공고의 종류·연결 탭은 저장된 값 기준 · 쓰기 전 거절).
    if (cash_receipt_required === true) {
      const { rows: _crb } = await pool.query('SELECT work_kind, linked_sheet_id, linked_tab_name FROM recruit_campaigns WHERE id = $1', [id]);
      if (_crb[0] && await receiptPoolSvc.cashReceiptBlocked(pool, { workKind: work_kind != null ? work_kind : _crb[0].work_kind, sheetId: _crb[0].linked_sheet_id, tabName: _crb[0].linked_tab_name })) {
        return res.status(409).json({ ok: false, code: receiptPoolSvc.CASH_RECEIPT_BLOCK.code, error: receiptPoolSvc.CASH_RECEIPT_BLOCK.message });
      }
    }
    if (start_date && !/^\d{4}-\d{2}-\d{2}$/.test(String(start_date))) {
      return res.status(400).json({ ok: false, error: '시작일 형식이 올바르지 않습니다. (YYYY-MM-DD)' });
    }
    /* ★ 결정 279: 화면이 창을 열 때 본 시작일(start_date_seen)과 같은 값을 보내면 = 사람이 고치지 않았다 → 보내지 않은 것으로 친다.
       창을 열어 둔 사이 새벽 맞춤(첫 참여일)이 시작일을 바꿨어도 옛 화면 값으로 되돌리지 않고, 「사람이 정함」으로 바꾸지도 않는다.
       start_date_seen 을 모르는 옛 화면은 종전 그대로(보낸 값 = 설정). */
    const _startDateEff = (req.body.start_date_seen !== undefined && start_date !== undefined && start_date !== null
      && String(start_date || '') === String(req.body.start_date_seen || '')) ? undefined : start_date;
    const repurchaseDaysState = _normalizeRepurchaseDays(repurchase_days, null);
    if (repurchaseDaysState.error) return res.status(400).json({ ok: false, error: repurchaseDaysState.error });

    // ★ 062: 시간창 유효값 — ''=비움(자율주문 전환), null/undefined=유지, 'HH:MM'=설정.
    //   auto_order=true(카드 인라인 편집기)는 강제 비움 — 종전엔 스코프 라우트만 해석해
    //   관리자 토큰의 인라인 자율주문 전환이 조용히 무시되던 갭 봉합.
    const _wsEff = (req.body.auto_order === true) ? '' : window_start;
    const _weEff = (req.body.auto_order === true) ? '' : window_end;

    // 혼합 구성은 총인원과 함께 원자적으로 검증한다. 클라이언트가 오래되었거나 우회 호출돼도
    // '포토 10 + 텍스트 3 / 총 15명' 같은 불일치 공고가 저장되지 않는다.
    let reviewMixForStore = null;
    let reviewMixCurrent = null;
    let effectiveReviewTypeForOptions = null;
    let normOpts = _normalizeOptionsInput(options);
    const optionThumbError = _optionThumbError(normOpts);
    if (optionThumbError) return res.status(400).json({ ok: false, error: optionThumbError });
    if (review_type !== undefined || review_type_mix !== undefined || recruit_total !== undefined) {
      const { rows: currentReviewRows } = await pool.query(
        'SELECT review_type, review_type_mix, recruit_total FROM recruit_campaigns WHERE id = $1', [id]
      );
      const currentReview = currentReviewRows[0];
      if (!currentReview) return res.status(404).json({ ok: false, error: '캠페인을 찾을 수 없습니다.' });
      const effectiveReviewType = review_type === undefined || review_type === null
        ? (normalizeReviewType(currentReview.review_type) || '')
        : (normalizeReviewType(review_type) || '');
      effectiveReviewTypeForOptions = effectiveReviewType;
      const reviewMixState = normalizeReviewTypeMix(
        review_type_mix === undefined ? currentReview.review_type_mix : review_type_mix
      );
      const effectiveRecruitTotal = (recruit_total === undefined || recruit_total === null || recruit_total === '')
        ? currentReview.recruit_total
        : recruit_total;
      const reviewMixError = validateReviewTypeMix(effectiveReviewType, reviewMixState, effectiveRecruitTotal, {
        requireWhenMixed: review_type !== undefined || recruit_total !== undefined,
      });
      if (reviewMixError) return res.status(400).json({ ok: false, error: reviewMixError });
      // 타입을 단일/미지정으로 바꾸면 남아 있던 혼합 조합을 함께 지운다.
      if (effectiveReviewType !== 'mixed') reviewMixForStore = [];
      else if (reviewMixState.provided) reviewMixForStore = reviewMixState.mix;
      reviewMixCurrent = { reviewType: effectiveReviewType, reviewTypeMix: reviewMixState.mix || [] };
    }

    /* ★ 135: 배송 부속정보 — 리뷰 혼합과 **같은 모양**(현재값 병합 → 검증 → 기본형 아니면 비움).
       null 을 넣으면 아래 CASE 센티널이 "유지"로 읽는다(미전송 = 변경 없음). */
    let deliveryMixForStore = null;
    let deliveryReviewFeeMixForStore = null;
    let recallCourierForStore = null;
    let recallProductForStore = null;
    if (delivery_type !== undefined || delivery_type_mix !== undefined || delivery_review_fee_mix !== undefined
        || recall_courier !== undefined || recall_product !== undefined || recruit_total !== undefined) {
      const { rows: curDvRows } = await pool.query(
        `SELECT delivery_type, delivery_type_mix, delivery_review_fee_mix, recall_courier, recall_product, recruit_total
           FROM recruit_campaigns WHERE id = $1`, [id]
      );
      const curDv = curDvRows[0];
      if (!curDv) return res.status(404).json({ ok: false, error: '캠페인을 찾을 수 없습니다.' });
      const effDeliveryBase = deliveryBaseType(
        (delivery_type === undefined || delivery_type === null) ? curDv.delivery_type : delivery_type
      );
      const dvMixState = normalizeDeliveryTypeMix(
        delivery_type_mix === undefined ? curDv.delivery_type_mix : delivery_type_mix
      );
      const effTotal = (recruit_total === undefined || recruit_total === null || recruit_total === '')
        ? curDv.recruit_total
        : recruit_total;
      const dvMixError = validateDeliveryTypeMix(effDeliveryBase, dvMixState, effTotal, {
        requireWhenMixed: delivery_type !== undefined || recruit_total !== undefined,
      });
      if (dvMixError) return res.status(400).json({ ok: false, error: dvMixError });
      // ★ 기본형을 벗어나면 남아 있던 부속정보를 함께 지운다(리뷰 혼합과 같은 규율).
      if (effDeliveryBase !== '혼합') deliveryMixForStore = [];
      else if (dvMixState.provided) deliveryMixForStore = dvMixState.mix;
      const dvFeeMixState = normalizeDeliveryReviewFeeMix(
        delivery_review_fee_mix === undefined ? curDv.delivery_review_fee_mix : delivery_review_fee_mix
      );
      const dvFeeMixError = validateDeliveryReviewFeeMix(effDeliveryBase, dvFeeMixState, {
        requireWhenMixed: delivery_review_fee_mix !== undefined,
      });
      if (dvFeeMixError) return res.status(400).json({ ok: false, error: dvFeeMixError });
      if (effDeliveryBase !== '혼합') deliveryReviewFeeMixForStore = [];
      else if (dvFeeMixState.provided) deliveryReviewFeeMixForStore = dvFeeMixState.mix;
      if (effDeliveryBase !== '회수') { recallCourierForStore = ''; recallProductForStore = ''; }
      else {
        if (recall_courier !== undefined) recallCourierForStore = String(recall_courier || '').trim();
        if (recall_product !== undefined) recallProductForStore = String(recall_product || '').trim();
      }
    }

    if (normOpts) {
      if (effectiveReviewTypeForOptions === null) {
        const { rows: currentOptionReviewRows } = await pool.query(
          'SELECT review_type FROM recruit_campaigns WHERE id = $1', [id]
        );
        if (!currentOptionReviewRows[0]) return res.status(404).json({ ok: false, error: '캠페인을 찾을 수 없습니다.' });
        effectiveReviewTypeForOptions = normalizeReviewType(currentOptionReviewRows[0].review_type) || '';
      }
      if (effectiveReviewTypeForOptions !== 'mixed') normOpts.forEach(option => { option.reviewTypeMix = []; });
      const optionReviewMixError = validateOptionReviewTypeMix(effectiveReviewTypeForOptions, normOpts);
      if (optionReviewMixError) return res.status(400).json({ ok: false, error: optionReviewMixError });
      const requestedInflowType = _savedInflowType(work_detail);
      if (requestedInflowType) {
        // 레거시 공통 가이드는 새 입력으로는 고칠 수 없지만, 제목·일정 같은 무관한 수정에서
        // 선택지 가이드 누락으로 막히면 안 된다. 저장 직전의 보존 병합과 같은 원본을 여기서도
        // 먼저 읽어 검증의 호환 분기로 쓴다.
        const { rows: legacyGuideRows } = await pool.query(
          'SELECT work_detail FROM recruit_campaigns WHERE id = $1', [id]
        );
        const legacyGuideDetail = sanitizeWorkDetail(legacyGuideRows[0]?.work_detail) || {};
        const hasLegacySharedGuide = String(legacyGuideDetail.inflowGuideHtml || '').trim().length > 0;
        // ★ 결정 333 — 유입방식을 안 보낸 줄(옛 공고 창)은 저장된 줄 값으로 판정한다(링크 상품에 가이드를 요구하지 않게)
        const { rows: storedInflowRows } = await pool.query(
          `SELECT opt_key, COALESCE(inflow_type,'') AS inflow_type FROM campaign_options WHERE campaign_id = $1`, [id]);
        const storedInflow = new Map(storedInflowRows.map(r => [r.opt_key, r.inflow_type]));
        const inflowGuideError = hasLegacySharedGuide
          ? ''
          : _validateActiveUnitInflowGuides(requestedInflowType, normOpts, storedInflow);
        if (inflowGuideError) return res.status(400).json({ ok: false, error: inflowGuideError });
      }
    }

    // 자동 배지는 어떤 저장 경로에서도 같은 조건으로 계산한다. 그래서 오래된 화면이나 API 직접 호출이
    // 현영건·로켓와우·리뷰타입 배지를 수동으로 남기거나 지울 수 없다.
    let badgesForStore = null;
    if (badges !== undefined || channel !== undefined || review_type !== undefined || review_type_mix !== undefined || cash_receipt_required !== undefined) {
      const { rows: badgeRows } = await pool.query(
        'SELECT badges, channel, review_type, review_type_mix, cash_receipt_required FROM recruit_campaigns WHERE id = $1', [id]
      );
      const currentBadge = badgeRows[0];
      if (!currentBadge) return res.status(404).json({ ok: false, error: '캠페인을 찾을 수 없습니다.' });
      const effectiveReviewType = reviewMixCurrent?.reviewType
        ?? (review_type === undefined || review_type === null
          ? (normalizeReviewType(currentBadge.review_type) || '')
          : (normalizeReviewType(review_type) || ''));
      const effectiveReviewMix = reviewMixForStore
        ?? (reviewMixCurrent?.reviewTypeMix || normalizeReviewTypeMix(currentBadge.review_type_mix).mix || []);
      badgesForStore = normalizeRecruitBadges(badges === undefined ? currentBadge.badges : badges, {
        cashReceiptRequired: cash_receipt_required === undefined || cash_receipt_required === null
          ? currentBadge.cash_receipt_required === true : cash_receipt_required === true,
        channel: channel === undefined || channel === null ? currentBadge.channel : channel,
        reviewType: effectiveReviewType,
        reviewTypeMix: effectiveReviewMix,
      });
    }

    // ★ 연결 탭 자동 보정(수정) — 이미 저장된 공고가 "시트 탭 미연결"이면 작업오더 값으로 채운다.
    //   공고를 열어 저장하기만 하면 복구되는 경로(관리자가 탭을 직접 고르면 그 값이 우선).
    //   ★ 비어 있을 때만 — 본문에 값이 있거나 DB에 이미 연결돼 있으면 건드리지 않는다.
    const intentionallyUnlinked = linked_tab_mode === 'unlinked';
    let lSheet = intentionallyUnlinked ? '' : linked_sheet_id;
    let lTab = intentionallyUnlinked ? '' : linked_tab_name;
    let lGid = intentionallyUnlinked ? '' : linked_tab_gid;
    if (!intentionallyUnlinked && (!lSheet || !lTab)) {
      try {
        const { rows: cur0 } = await pool.query(
          'SELECT linked_sheet_id, linked_tab_name, linked_tab_gid, source_work_order_id FROM recruit_campaigns WHERE id = $1',
          [id]
        );
        const c0 = cur0[0];
        if (c0 && !c0.linked_sheet_id && !c0.linked_tab_name) {
          // 정방향 링크가 없으면 역방향(work_orders.linked_campaign_id)으로도 찾는다 —
          // 옛 경로로 만든 공고는 source_work_order_id 가 비어 있을 수 있다.
          let woId = c0.source_work_order_id || '';   // ★ 결정 246: 본문 값은 쓰지 않는다(수정은 오더 연결을 바꾸지 않음)
          if (!woId) {
            const { rows: back } = await pool.query(
              `SELECT id FROM work_orders
                WHERE linked_campaign_id = $1 AND deleted_at IS NULL
                ORDER BY created_at ASC LIMIT 1`, [id]
            );
            woId = back[0]?.id || '';
          }
          const wo = await _linkedTabFromWorkOrder(woId);
          if (wo) {
            lSheet = lSheet || wo.sheetId; lTab = lTab || wo.tabName; lGid = lGid || wo.tabGid;
            logger.info(`[campaign] 연결탭 자동 보정(수정): camp=${id} → ${wo.tabName}`);
          }
        }
      } catch (e) {
        logger.warn(`[campaign] 연결탭 보정 조회 실패(무시): ${e.message}`);
      }
    }
    const hasWorkboardDisplayName = Object.prototype.hasOwnProperty.call(req.body, 'workboard_display_name');
    const workboardDisplayName = _normalizeWorkboardDisplayName(workboard_display_name);
    if (hasWorkboardDisplayName && workboardDisplayName.length > 100) {
      return res.status(400).json({ ok: false, error: '작업보드 표시명은 100자 이하로 입력해주세요.' });
    }
    if (hasWorkboardDisplayName) {
      const { rows: displayScopeRows } = await pool.query(
        'SELECT linked_sheet_id, linked_tab_name FROM recruit_campaigns WHERE id=$1', [id]
      );
      const displayScope = displayScopeRows[0] || {};
      const displaySheet = intentionallyUnlinked ? '' : (lSheet || displayScope.linked_sheet_id || '');
      const displayTab = intentionallyUnlinked ? '' : (lTab || displayScope.linked_tab_name || '');
      if (!displaySheet || !displayTab) {
        return res.status(400).json({ ok: false, error: '작업보드 표시명은 연결된 작업보드에서만 설정할 수 있습니다.' });
      }
    }

    /* ★ 결정 247 — 이체은행 「업체입금」 쓰기 규칙(advertiserPayout.guardTransferBankWrite 단일 출처).
         ① 업체입금으로 켜기 = 고를 수 있는 작업만 — **연결 작업을 바꿀 때도 다시** 본다(Codex 리뷰)
         ② 업체입금 끄기 = 화면이 확인을 받은 표시(transfer_bank_disable_ack)가 있을 때만. 없으면(업체입금을 모르는 옛 화면) 유지. */
    let _updTransferBank = transfer_bank;
    let _updBankKept = null;
    let _dualUpdate = false;
    {
      const { rows: tbRows } = await pool.query(
        'SELECT transfer_bank, linked_sheet_id, linked_tab_name, channel, channel_custom, work_detail FROM recruit_campaigns WHERE id = $1', [id]);
      const tb0 = tbRows[0] || {};
      // 본문 미전송·설정 삭제·일반 공고 active 전환도 현재 저장본 기준으로 막는다.
      _dualUpdate = campaignHasDualChannels(tb0);
      if (_dualUpdate && !require('../services/dualChannelRuntime.service').isDualChannelReady('settings')) return res.status(409).json({ ok: false, ...DUAL_CHANNEL_NOT_READY });
      if (!_dualUpdate && campaignHasDualChannels(req.body)) return res.status(409).json({ ok: false, code: 'new_dual_work_required', error: '동시진행은 새 전용 공고로 만들어 주세요.' });
      const effSheet = intentionallyUnlinked ? '' : (lSheet || tb0.linked_sheet_id || '');
      const effTab = intentionallyUnlinked ? '' : (lTab || tb0.linked_tab_name || '');
      const tabChanged = effSheet !== String(tb0.linked_sheet_id || '') || effTab !== String(tb0.linked_tab_name || '');
      // 이 공고가 그 작업의 이체은행을 정하는 공고(가장 최근)라면 **작업의 실제 값**(공고 → 탭)과 비교한다 —
      // 공고는 자동인데 탭이 업체입금인 작업에서 이 공고에 은행을 넣으면 그것도 업체입금을 끄는 저장이다.
      let curEff = tb0.transfer_bank;
      if (tb0.linked_sheet_id && tb0.linked_tab_name) {
        const pay = require('../services/payment.service');
        const latest = await pay.campaignForTab(tb0.linked_sheet_id, tb0.linked_tab_name).catch(() => null);
        if (latest && String(latest.id) === String(id)) {
          const { rows: tr } = await pool.query(
            'SELECT transfer_bank FROM tab_configs WHERE sheet_id = $1 AND tab_name = $2 LIMIT 1', [tb0.linked_sheet_id, tb0.linked_tab_name]);
          const eff = _effGoodsAdvCode(pay, tb0.transfer_bank, tr[0] && tr[0].transfer_bank);
          if (eff) curEff = eff;
        }
      }
      const curAdv = _isGoodsAdvBank(curEff);
      // 바꾸지 않는 저장이어도 업체입금(제품비 업체 포함) 공고의 연결 작업이 바뀌면 그 작업이 고를 수 있는 작업인지 본다
      const incoming = (transfer_bank === undefined || transfer_bank === null)
        ? (curAdv && tabChanged ? _normTransferBank(curEff) : undefined)
        : (_normTransferBank(transfer_bank) || '');
      const g = await require('../services/advertiserPayout.service').guardTransferBankWrite({
        current: curEff, incoming, ack: req.body.transfer_bank_disable_ack, sheetId: effSheet, tabName: effTab, recheck: tabChanged,
        slot: tabChanged ? 'campaign_new' : 'campaign', campaignId: id });   // 실제 입금 방식(공고 → 탭)으로 판정(Codex PR #1699)
      if (g.action === 'reject') return res.status(400).json({ ok: false, code: 'ADVERTISER_PAYOUT_NOT_ALLOWED', error: g.message });
      if (g.action === 'keep') { _updTransferBank = undefined; _updBankKept = g; }
    }

    // ★ 참여형 활성화 게이트(심판 J7): COALESCE 편집으로 status='active' 우회 방지.
    //   이 라우트가 바꿀 수 있는 게이트 입력(연결탭·시간창·일일건수)을 본문값으로 병합해 판정.
    if (status === 'active') {
      const { rows: cur } = await pool.query('SELECT * FROM recruit_campaigns WHERE id = $1', [id]);
      if (cur.length && (cur[0].participation_mode || participation_mode === true)) {
        const pick = (v, curV) => (v === undefined || v === null) ? curV : v;
        const eff = {
          ...cur[0],
          linked_sheet_id: intentionallyUnlinked ? '' : pick(lSheet, cur[0].linked_sheet_id),
          linked_tab_name: intentionallyUnlinked ? '' : pick(lTab, cur[0].linked_tab_name),
          linked_tab_gid: intentionallyUnlinked ? '' : pick(lGid, cur[0].linked_tab_gid),
          window_start: pick(_wsEff, cur[0].window_start),
          window_end: pick(_weEff, cur[0].window_end),
          daily_limit: pick(daily_limit, cur[0].daily_limit),
        };
        const errs = _participationActivationErrors(eff);
        if (errs.length) return res.status(400).json({ ok: false, error: '참여형 활성화 불가: ' + errs.join(', ') });
      }
    }

    if (_dualUpdate) {
      try {
        const out = await require('../services/dualChannelSettings.service').saveCampaignSettings({ db: pool, campaignId: id,
          body: { ...req.body, start_date: _startDateEff, window_start: _wsEff, window_end: _weEff, transfer_bank: _updTransferBank === undefined ? undefined : _normTransferBank(_updTransferBank),
            ...(badgesForStore == null ? {} : { badges: badgesForStore }),
            ...(reviewMixForStore == null ? {} : { review_type_mix: reviewMixForStore }) }, actor: req.admin?.name || '' });
        if (out.status === 200 && hasWorkboardDisplayName) out.body.data.workboard_display_name = await _saveWorkboardDisplayName({ sheetId: lSheet, tabName: lTab, displayName: workboardDisplayName });
        if (out.status === 200) require('../services/cashReceiptContext.service').invalidateCashReceiptContext(out.body.data.linked_sheet_id, out.body.data.linked_tab_name);
        return res.status(out.status).json(out.body);
      } catch (e) {
        if (e.response) return res.status(e.response.status).json(e.response.body);
        if (e.code === 'dual_channel_not_ready' || e.code === 'invalid_dual_channel') return res.status(409).json({ ok: false, code: e.code, error: e.message });
        throw e;
      }
    }

    /* 신규 편집기는 공통 유입가이드 필드를 더 보내지 않는다. work_detail은 통째 저장되므로
       기존 공고를 제목 등 다른 값만 고쳐 저장할 때 레거시 공통 안내가 지워지지 않게 병합한다. */
    let effectiveWorkDetail = work_detail;
    if (work_detail && typeof work_detail === 'object'
      && !Object.prototype.hasOwnProperty.call(work_detail, 'inflowGuideHtml')) {
      const { rows: legacyWorkDetailRows } = await pool.query(
        'SELECT work_detail FROM recruit_campaigns WHERE id = $1', [id]
      );
      const legacyWorkDetail = sanitizeWorkDetail(legacyWorkDetailRows[0]?.work_detail) || {};
      effectiveWorkDetail = { ...work_detail, inflowGuideHtml: legacyWorkDetail.inflowGuideHtml || '' };
    }
    const wdPrepared = _prepWorkDetail(effectiveWorkDetail); // undefined=유지, null=비움, 문자열=교체

    // ★ 095: 차수 원장이 있는 공고의 총모집(recruit_total)은 차수 합계가 진실원본 —
    //   수정 모달 재전송(진행상품 표 파생 hidden 값)이 차수 추가분을 조용히 되돌리지 않게
    //   여기서 무시한다(null = COALESCE 유지). 총량 변경은 [📅 인원조절]의 차수 추가/제거로만.
    //   fail-soft: 테이블 부재·조회 실패 = 잠금 없음(기존 동작).
    let _rtEff = recruit_total;
    let _rtLocked = false;   // 응답에 실어 화면이 "무시했다"를 말하게(조용한 누락 금지 — 코드리뷰 M2)
    try {
      const { roundsLockRecruitTotal } = require('../services/campaignPlan.service');
      if (await roundsLockRecruitTotal(id)) {
        _rtLocked = recruit_total !== undefined && recruit_total !== null && recruit_total !== '';
        _rtEff = null;
      }
    } catch (_) { /* 기존 동작 */ }

    /* 총인원을 줄일 때는 실제 작업보드에 이미 채워진 행도 함께 검사한다.
       이 검사를 UPDATE 앞에 두어, 저장은 실패했는데 공고 정원만 낮아지는 반쪽 상태를 막는다.

       ★★ 검사·동기화는 **총정원이 이번 저장에서 실제로 달라졌을 때만** 한다(2026-08-24 사용자 확정).
         종전에는 전송만 되면(수정 모달은 진행상품 표 파생 hidden 값을 늘 재전송한다) 같은
         값이어도 검사가 돌아, 채워진 줄이 정원보다 많은 **초과 상태 공고**에서는 제목·리뷰비만
         고쳐도 저장이 실패로 보였다(본섭 실측 13개 작업). 게다가 그 throw 는 UPDATE·옵션·리뷰비가
         모두 커밋된 **뒤**라 "저장은 됐는데 실패로 보고"였다. 초과는 감추지 않고 표시하는 것이
         확정 정책이므로(41/40), 그 상태를 "저장 불가"로 대접하지 않는다.
       ★ **줄이려는 조작은 종전대로 막는다** — 값이 달라질 때만 게이트를 건너뛰지 않는다.
       ★ 이전 값을 못 읽으면(조회 실패·행 없음) **검사하는 쪽으로 접는다**(fail-closed). */
    // ★ 7단계-④(검토 2026-10-21): 공고 창 총모집은 열린 줄만 더한 값이다 — 리뷰오더와 연결된 공고는 마감 줄 인원(이미 참여한 수)까지가
    //   공고·오더 총모집이라, 비교·하한 검사 전에 더한다(안 더하면 마감이 생긴 공고는 제목만 고쳐도 하한 검사에 걸리고, 스위치가 꺼져 있으면 총모집이 버전 없이 줄어든다).
    const _linkedTotals = await require('../services/campaignSharedSave.service').bidirOrderLinked(id);
    if (_linkedTotals && _rtEff !== undefined && _rtEff !== null && _rtEff !== '') {
      _rtEff = (Number(_rtEff) || 0) + await require('../services/campaignSharedSave.service').closedRecruitSum(pool, id);
    }
    let _rtPrev = null;
    let _statusPrev = null;   // 2026-10-06: 총 건수 증량 시 "가득 차서 자동 마감"만 다시 열기 위해 직전 상태도 읽는다
    try {
      const { rows: prevRt } = await pool.query('SELECT recruit_total, status FROM recruit_campaigns WHERE id = $1', [id]);
      if (prevRt.length) { _rtPrev = Number(prevRt[0].recruit_total) || 0; _statusPrev = prevRt[0].status; }
    } catch (_) { _rtPrev = null; }
    const _rtSent = _rtEff !== undefined && _rtEff !== null && _rtEff !== '';
    const _rtChanged = _rtSent && (_rtPrev === null || (Number(_rtEff) || 0) !== _rtPrev);
    // ★ 7단계-④(재검토 2026-10-21): 연결 공고 + 연결 저장 켜짐이면 이 앞 단 하한·작업표 검사를 건너뛴다 — 공유 저장이 마감 반영(지운 줄의 참여 수 되살림) 뒤
    //   같은 트랜잭션에서 하한·작업표를 다시 본다(`_projectQuantityInTx`). 여기서 화면 값으로 보면 참여자 있는 옵션을 지우는 저장이 막힌다(남은 자리 < 지우는 옵션 참여 수).
    const _sharedTotals = _linkedTotals && (await require('../utils/bidirSwitch').readBidirSwitch(pool)).campaign_edit === 'on';
    if (_rtChanged && !_sharedTotals) {
      await assertCampaignRecruitTotal({ campaignId: id, recruitTotal: Number(_rtEff) || 0 });
    }

    /* ★★ 양방향 4단계-2(결정 275) — 연결 공고의 공유 글 칸은 작업오더 공유 저장으로 먼저 보낸다(`campaignSharedSave`).
       그 뒤 아래 UPDATE 는 그 칸을 쓰지 않는다(`_bx`) — 창을 연 뒤 인트라넷이 고친 칸을 옛 화면 값으로 되돌리지 않게.
       스위치(campaign_edit)가 꺼져 있거나 연결 공고가 아니면 `_bx=false` = 종전 저장 그대로.
       ★ 모든 검증이 끝난 뒤 여기서 부른다 — 공유 저장은 따로 커밋되므로, 앞선 검증 실패로 반쪽 저장이 남지 않게. */
    // ★ 7단계-④(사전 점검 2026-10-21): 연결 공고의 구조(옵션 더하기·지우기·이름·마감, 상품 방식, 배송 방식, 리뷰타입 종류, 체험단 종류)는
    //   공고만 바뀌고 오더·인트라넷에는 안 갔다(조용한 갈라짐). 스위치와 상관없이 여기서 막는다 — 모든 쓰기보다 앞.
    // ★ Q&A체험단(결정 321) — 주말 제외는 날짜별 자리표를 정한 값이다. 공고에서 바꾸면 이미 깔린 주말 자리가 안 열린다 → 모든 쓰기보다 앞에서 막는다.
    if (typeof skip_weekends === 'boolean') {
      const { rows: wkc } = await pool.query('SELECT skip_weekends FROM recruit_campaigns WHERE id = $1', [id]);
      if (wkc.length && wkc[0].skip_weekends !== skip_weekends && await require('../services/qnaSlots.service').isQnaCampaign(id)) {
        return res.status(409).json({ ok: false, code: 'qna_calendar_locked', error: 'Q&A 작업은 접수 뒤 주말 제외를 바꿀 수 없습니다 — 날짜별 자리표가 이 값으로 깔렸습니다.' });
      }
    }
    const structBlock = await require('../services/campaignSharedSave.service').structureBlocked({
      campaignId: id, normOpts, body: req.body,
      store: {
        work_kind, delivery_type, delivery_type_mix: deliveryMixForStore,
        recall_courier: recallCourierForStore, recall_product: recallProductForStore,
        review_type: (review_type === undefined || review_type === null) ? null : (normalizeReviewType(review_type) || ''),
        review_type_mix: reviewMixForStore,
      },
    });
    if (structBlock) return res.status(structBlock.status).json(structBlock.body);
    // ★ 7단계-②(검토 2026-10-21): 스위치가 꺼져 있어도 연결 오더의 인원은 공유 칸 — 종전 저장으로 쓰면 오더 총모집이 버전·전송 없이 바뀐다
    const countsPaused = await require('../services/campaignSharedSave.service').countsBlockedWhileSwitchOff({ campaignId: id, body: req.body });
    if (countsPaused) return res.status(countsPaused.status).json(countsPaused.body);
    const bidirEdit = await require('../services/campaignSharedSave.service')
      .applyCampaignSharedSave({ campaignId: id, body: req.body, actor: req.admin?.name || '' });
    if (bidirEdit.response) return res.status(bidirEdit.response.status).json(bidirEdit.response.body);
    const _bx = bidirEdit.active === true;
    req._bidirShared = bidirEdit.shared || null;   // 이 뒤가 실패해도 공유 저장 결과(덮인 값)를 응답에 싣는다
    // 참여형 공고의 시간창은 구매시간 글자에서 나온다(공유 저장이 계산). 글자를 안 고쳤고 화면 시각이 그 글자와 맞으며
    // 그 사이 글자도 안 바뀌었으면(windowsWritable) 종전처럼 화면 시각을 쓴다 — 시각이 비어 있던 공고가 저장으로 바로잡힌다.
    const _bxWin = _bx && bidirEdit.participation && !bidirEdit.windowsWritable;
    const _bxLanding = _bx && bidirEdit.landingShared; // 랜딩은 링크유입일 때만 공유 칸
    /* ★ 7단계-③(검토 2026-10-21): 연결 공고의 주말 제외는 공유 저장이 쓴다. 다만 오더·공고가 이미 갈라진 공고에서 사람이 공고 값을
       오더 값으로 되돌리면 공유 저장은 쓸 것이 없다(오더는 그대로) — 그때만 공고 칸을 오더 값으로 맞춘다. 오더와 다른 값은 절대 쓰지 않는다. */
    let _bxWeekendAlign = null;
    if (_bx && typeof skip_weekends === 'boolean') {
      const { rows: wk } = await pool.query('SELECT skip_weekends FROM work_orders WHERE id = $1', [bidirEdit.link.wo.id]);
      _bxWeekendAlign = wk.length && (wk[0].skip_weekends === true || wk[0].skip_weekends === false) ? wk[0].skip_weekends : null;
    }
    /* ★ 7단계-④ ④(검토 2026-10-21): 리뷰타입도 주말과 같은 장치 — 이 기능 전에는 연결 공고 리뷰타입을 공고 창이 직접 써서 오더·공고가 갈라져 있을 수 있다.
       사람이 공고 값을 오더 값으로 되돌리면 공유 저장은 쓸 것이 없다 — 그때만 공고 리뷰타입·혼합 수량을 오더 값(발행 프리필)으로 맞춘다. 오더와 다른 값은 쓰지 않는다. */
    let _bxReviewTypeAlign = null, _bxReviewMixAlign = null;
    if (_bx && review_type !== undefined && review_type !== null) {
      const { rows: rt } = await pool.query('SELECT * FROM work_orders WHERE id = $1', [bidirEdit.link.wo.id]);
      if (rt.length) {
        const orderKey = normalizeReviewType(rt[0].review_type) || '';
        if ((normalizeReviewType(review_type) || '') === orderKey) {
          const sp = require('../services/sharedPatch.service');
          _bxReviewTypeAlign = orderKey;
          const pm = orderKey === 'mixed' ? sp._prefillOf(sp.readSharedState(rt[0])).review_type_mix : [];
          _bxReviewMixAlign = Array.isArray(pm) ? pm : [];
        }
      }
    }
    /* ★ 7단계-④ ⑤: 배송도 같은 장치 — 연결 공고의 배송은 공유 저장이 쓴다. 오더·공고가 갈라진 공고에서 공고 값을 오더 값으로 되돌릴 때만 공고 칸을 맞춘다. */
    let _bxDeliveryAlign = null;
    if (_bx && delivery_type !== undefined && delivery_type !== null) {
      const { rows: dv } = await pool.query('SELECT delivery_type FROM work_orders WHERE id = $1', [bidirEdit.link.wo.id]);
      const { deliveryBaseType } = require('../utils/deliveryType');
      const ob = dv.length ? deliveryBaseType(dv[0].delivery_type) : '';
      if (ob && deliveryBaseType(delivery_type) === ob) _bxDeliveryAlign = ob;
    }
    if (_bx && normOpts) {
      await require('../services/campaignSharedSave.service')
        .protectOptionLeaves({ normOpts, link: bidirEdit.link, baseVersion: req.body && req.body.bidir_base_sync_version });
    }

    if (source_work_order_id) {   // 결정 529: 다른 오더로 잇는 저장도 같다
      const returned = require('../services/returnedOrderCleanup.service');
      if (!await returned.claimReturnedOrder(source_work_order_id)) return res.status(409).json(returned.AUTO_DELETED_BODY);
    }
    const { rows } = await pool.query(
      `UPDATE recruit_campaigns SET
        title = COALESCE($2, title),
        channel = COALESCE($3, channel),
        channel_custom = COALESCE($4, channel_custom),
        manager = COALESCE($5, manager),
        time_range = COALESCE($6, time_range),
        delivery_type = COALESCE($7, delivery_type),
        review_fee = COALESCE($8, review_fee),
        badges = COALESCE($9, badges),
        notes = COALESCE($10, notes),
        chat_url = COALESCE($11, chat_url),
        status = COALESCE($12, status),
        published_at = CASE WHEN (COALESCE($12, status) = 'active' AND status IS DISTINCT FROM 'active')
                             OR (COALESCE($20, participation_mode) = TRUE AND participation_mode IS DISTINCT FROM TRUE)   -- 참여형으로 바꾼 날 = 그날부터 참여 가능(코덱스 리뷰)
                            THEN NOW() ELSE published_at END,
        sort_order = COALESCE($13, sort_order),
        max_slots = COALESCE($14, max_slots),
        deadline = $15,
        description = COALESCE($16, description),
        linked_sheet_id = CASE WHEN $45::boolean THEN '' ELSE COALESCE($17, linked_sheet_id) END,
        linked_tab_name = CASE WHEN $45::boolean THEN '' ELSE COALESCE($18, linked_tab_name) END,
        linked_tab_gid = CASE WHEN $45::boolean THEN '' ELSE COALESCE($19, linked_tab_gid) END,
        participation_mode = COALESCE($20, participation_mode),
        thumbnail_url = COALESCE($21, thumbnail_url),
        landing_url = COALESCE($22, landing_url),
        daily_limit = COALESCE($23, daily_limit),
        recruit_total = COALESCE($24, recruit_total),
        -- ★ 4단계-2: 연결 공고에서 화면 시각을 쓸 때($53 = 판정 때 본 구매시간 글자)는 그 사이 글자가 바뀌지 않았을 때만(문장 단위 원자).
        window_start = CASE WHEN $25::text IS NULL THEN window_start
                            WHEN $53::text IS NOT NULL AND COALESCE(time_range, '') <> $53::text THEN window_start
                            WHEN $25::text = '' THEN NULL
                            ELSE $25::time END,
        window_end = CASE WHEN $26::text IS NULL THEN window_end
                          WHEN $53::text IS NOT NULL AND COALESCE(time_range, '') <> $53::text THEN window_end
                          WHEN $26::text = '' THEN NULL
                          ELSE $26::time END,
        close_buffer_min = COALESCE($27, close_buffer_min),
        hold_ttl_min = COALESCE($28, hold_ttl_min),
        -- ★ 양방향 4단계-2: 연결 공고($52)면 공유 하위 칸(리뷰가이드·특이사항·두 사진·유입방식)은 지금 DB 값을 되살린다(오른쪽이 이긴다).
        --   ★ 5단계: 상품 금액(payAmount)은 공유 저장의 투영이 쓴다 — 화면은 보내지 않으므로 DB 값 유지. 상품 안내 글(productLines)은
        --     창을 연 뒤 리뷰오더에서 금액이 바뀐 경우($54)에만 DB 값 유지(옛 화면 금액으로 되돌리지 않게).
        --   ★ 연결 공고에서 화면이 work_detail 을 null(비움)로 보내도 공유 하위 칸까지 지우지 않는다(그때는 통째 유지).
        work_detail = CASE WHEN $29::boolean THEN
                        (CASE WHEN $52::boolean AND $30::jsonb IS NULL THEN work_detail
                              WHEN $52::boolean
                              THEN $30::jsonb || COALESCE((SELECT jsonb_object_agg(k, work_detail->k)
                                                             FROM unnest(ARRAY['reviewGuide','specialNotes','reviewGuideImages','specialNotesImages','inflowType','inflowGuideHtml','payAmount','dualChannelProduct']
                                                                         || CASE WHEN $54::boolean THEN ARRAY['productLines'] ELSE ARRAY[]::text[] END) AS k
                                                            WHERE work_detail ? k), '{}'::jsonb)
                              ELSE $30::jsonb END)
                      ELSE work_detail END,
        source_work_order_id = COALESCE($31, source_work_order_id),
        start_date = CASE WHEN $32::text IS NULL THEN start_date
                          WHEN $32::text = '' THEN NULL
                          ELSE $32::date END,
        -- ★ 결정 279: 사람이 시작일을 바꾸면 'manual'(자동 맞춤 대상에서 빠짐) · 지우면 첫 참여일로 다시 맞출 대상('pending')
        --   이 칸 이전 공고(NULL)를 지우기만 한 경우는 그대로 둔다(사용자 확정 1.가 — 기존 공고는 자동으로 바꾸지 않는다).
        start_date_basis = CASE WHEN $32::text IS NULL THEN start_date_basis
                                WHEN $32::text = '' THEN (CASE WHEN start_date IS NULL OR start_date_basis IS NULL THEN start_date_basis ELSE 'pending' END)
                                WHEN start_date IS DISTINCT FROM $32::date THEN 'manual'
                                ELSE start_date_basis END,
        multi_account_mode = COALESCE($33, multi_account_mode),
        multi_daily_limit = COALESCE($34, multi_daily_limit),
        sub_hold_ttl_min = COALESCE($35, sub_hold_ttl_min),
        reviewer_hidden = COALESCE($36, reviewer_hidden),   -- ★ 085: 미전달=유지(옵션표와 같은 원칙)
        -- ★ 086: 이체 설정. null=유지 / ''=자동(작업오더 물건비 판정) 로 되돌리기.
        --   시작일(start_date)과 같은 CASE 센티널 방식 — '지우기'와 '미전달'을 구분해야 한다.
        transfer_bank = CASE WHEN $37::text IS NULL THEN transfer_bank
                             WHEN $37::text = '' THEN NULL ELSE $37::text END,
        transfer_memo = CASE WHEN $38::text IS NULL THEN transfer_memo
                             WHEN $38::text = '' THEN NULL ELSE $38::text END,
        -- ★ 087: 리뷰타입. null=유지 / ''=미지정으로 되돌리기 — 위 CASE 센티널과 같은 방식.
        --   ★ 리뷰타입 UI 가 없는 화면(리뷰어앱 인라인 수정 등)은 아예 전송하지 않으므로
        --     '미전달=유지'가 곧 "옛 화면이 저장해도 값이 안 지워진다"의 보장이다(옵션표와 같은 원칙).
        review_type = CASE WHEN $39::text IS NULL THEN review_type
                           WHEN $39::text = '' THEN NULL ELSE $39::text END,
        review_type_mix = CASE WHEN $40::jsonb IS NULL THEN review_type_mix ELSE $40::jsonb END,
        carry_mode = COALESCE($41, carry_mode),
        carry_strategy = COALESCE($49, carry_strategy),
        -- ★ 099: 체험단 종류. null=유지 / ''=미지정으로 해제 — 리뷰타입과 같은 CASE 센티널.
        --   ★ 체험단 종류 UI 가 없는 화면(리뷰어앱 인라인 수정 등)이 저장해도 설정이 안 풀린다.
        work_kind = CASE WHEN $42::text IS NULL THEN work_kind ELSE $42::text END,
        skip_weekends = CASE WHEN $43::boolean IS NULL THEN skip_weekends ELSE $43::boolean END,
        cash_receipt_required = COALESCE($44::boolean, cash_receipt_required),
        -- ★ 135: 회수·혼합 부속정보. null=유지 — 부속 칸이 없는 화면(리뷰어앱 인라인 수정 등)이
        --   저장해도 값이 조용히 지워지지 않는다(리뷰 혼합·옵션표와 같은 원칙).
        --   NOT NULL 컬럼이라 '지움'은 빈 배열·빈 문자열로 표현한다.
        delivery_type_mix = CASE WHEN $46::jsonb IS NULL THEN delivery_type_mix ELSE $46::jsonb END,
        recall_courier = CASE WHEN $47::text IS NULL THEN recall_courier ELSE $47::text END,
        recall_product = CASE WHEN $48::text IS NULL THEN recall_product ELSE $48::text END,
        repurchase_days = COALESCE($50::integer, repurchase_days),
        delivery_review_fee_mix = CASE WHEN $51::jsonb IS NULL THEN delivery_review_fee_mix ELSE $51::jsonb END,
        updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        id,
        title, _bx ? null : channel, _bx ? null : channel_custom, manager, _bx ? null : time_range,   // ★ 4단계-2: 연결 공고면 공유 칸은 위 공유 저장이 쓴다
        _bx ? _bxDeliveryAlign : delivery_type, _bx ? null : (review_fee || 0),   // 7단계-④ ⑤: 연결 공고의 배송은 공유 저장이(오더 값으로 되돌릴 때만 맞추기)   // ★ 5단계: 연결 공고의 리뷰비는 위 공유 저장이 쓴다(지난 참여 금액 고정과 함께)
        badgesForStore === null ? null : JSON.stringify(badgesForStore),
        notes, chat_url, status, sort_order || 0,
        max_slots || 0, deadline || null, description,
        lSheet, lTab, lGid,   // ★ 자동 보정값(빈 값이면 COALESCE로 기존값 유지 — 종전과 동일)
        (participation_mode === undefined || participation_mode === null) ? null : participation_mode === true,
        _bx ? null : (thumbnail_url ?? null),
        _bxLanding ? null : (landing_url ?? null),
        // ★ 7단계-②: 연결 공고의 일 진행 건수·총모집은 위 공유 저장이 쓴다(오더·작업표 줄과 함께)
        (_bx || daily_limit === undefined || daily_limit === null || daily_limit === '') ? null : Number(daily_limit) || 0,
        (_bx || _linkedTotals || _rtEff === undefined || _rtEff === null || _rtEff === '') ? null : Number(_rtEff) || 0,   // 연결 오더가 있으면 총모집은 공유 저장만(스위치 꺼짐 = 바뀐 값은 위에서 409)
        // ★ 062: ''=시간창 비움(자율주문 전환), null/undefined=유지 — 구 COALESCE는 비움 불가였음
        (_bxWin || _wsEff === undefined || _wsEff === null) ? null : String(_wsEff),
        (_bxWin || _weEff === undefined || _weEff === null) ? null : String(_weEff),
        (close_buffer_min === undefined || close_buffer_min === null || close_buffer_min === '') ? null : Number(close_buffer_min),
        (hold_ttl_min === undefined || hold_ttl_min === null || hold_ttl_min === '') ? null : Number(hold_ttl_min),
        wdPrepared !== undefined,          // $29: work_detail 교체 여부(undefined=유지)
        wdPrepared === undefined ? null : wdPrepared, // $30: 새 값(null=비움)
        null,   // $31 ★ 결정 246: 수정은 작업오더 연결(source_work_order_id)을 바꾸지 않는다(null=유지) — 바꿔 끼우면
                //    잠금·중복 확인 없이 같은 오더에 살아 있는 공고가 둘이 된다(Codex PR #1632). 화면도 수정 때 보내지 않는다.
        (_startDateEff === undefined || _startDateEff === null) ? null : String(_startDateEff), // $32: null=유지, ''=제거, 날짜=설정 · 결정 279 본 값과 같으면 유지
        (multi_account_mode === undefined || multi_account_mode === null) ? null : multi_account_mode === true, // $33 ★ 063: null=유지
        (multi_daily_limit === undefined || multi_daily_limit === null || multi_daily_limit === '') ? null : Math.max(0, Number(multi_daily_limit) || 0), // $34
        (sub_hold_ttl_min === undefined || sub_hold_ttl_min === null || sub_hold_ttl_min === '') ? null : Math.max(1, Number(sub_hold_ttl_min) || 15), // $35
        (reviewer_hidden === undefined || reviewer_hidden === null) ? null : reviewer_hidden === true, // $36 ★ 085: null=유지
        (_updTransferBank === undefined || _updTransferBank === null) ? null : (_normTransferBank(_updTransferBank) || ''), // $37 ★ 086 · 247 업체입금 유지 규칙
        (transfer_memo === undefined || transfer_memo === null) ? null : String(transfer_memo).trim(),            // $38 ★ 086
        // $39 ★ 087: undefined/null=유지. ''=미지정으로 해제. 판정 불가값도 ''(=해제) —
        //   모르는 문자열을 그대로 저장하면 화면·검수가 각자 다르게 해석한다.
        _bx ? _bxReviewTypeAlign : ((review_type === undefined || review_type === null) ? null : (normalizeReviewType(review_type) || '')),   // 7단계-④ ④ 연결 공고는 공유 저장이 쓴다(오더 값으로 되돌릴 때만 맞추기)
        // $40: undefined=유지, []=혼합 해제, 배열=검증된 유형별 수량.
        _bx ? (_bxReviewMixAlign === null ? null : JSON.stringify(_bxReviewMixAlign)) : (reviewMixForStore === null ? null : JSON.stringify(reviewMixForStore)),   // 7단계-②: 연결 공고의 혼합 수량은 공유 저장이(리뷰타입 맞추기 때만 오더 값)
        // $41 ★ 098: 이월 반영 방식 — undefined/null/알 수 없는 값 = 유지(COALESCE), 'auto'|'hold'만 설정.
        //   세그먼트 UI 없는 화면은 아예 전송하지 않으므로 옛 화면 저장이 설정을 되돌리지 않는다.
        ['auto', 'hold'].includes(carry_mode) ? carry_mode : null,
        // $42 ★ 099: undefined/null=유지. ''=미지정으로 해제. 파정 불가값도 ''(=해제)로 접지 않고
        //   workKindForStore 가 review 로 정규화한다(모르는 문자열이 blog 로 승격되는 일 없음).
        (work_kind === undefined || work_kind === null) ? null : workKindForStore(work_kind),
        (skip_weekends === undefined || skip_weekends === null) ? null
          : (!_bx ? skip_weekends === true : (_bxWeekendAlign === (skip_weekends === true) ? _bxWeekendAlign : null)),   // 7단계-③: 연결 공고는 오더 값과 같을 때만(맞추기)
        (cash_receipt_required === undefined || cash_receipt_required === null) ? null : cash_receipt_required === true,
        intentionallyUnlinked,                                   // $45
        // $46~$48 ★ 135: null=유지 / []·''=해제(기본형을 벗어나면 위에서 그렇게 정해진다).
        deliveryMixForStore === null ? null : JSON.stringify(deliveryMixForStore),
        recallCourierForStore,
        recallProductForStore,
        // $49 ★ 139: 세그먼트가 없는 옛 화면은 미전송=유지. 알 수 없는 값도 유지해
        // 잘못된 API 호출이 기존 공고 전략을 next로 되돌리지 않게 한다.
        ['next', 'spread', 'extend'].includes(carry_strategy) ? carry_strategy : null,
        repurchaseDaysState.value,                                // $50 ★ 148: null=유지, 0=제한 없음
        deliveryReviewFeeMixForStore === null ? null : JSON.stringify(deliveryReviewFeeMixForStore), // $51 ★ 152
        _bx,                                                       // $52 ★ 4단계-2: work_detail 공유 하위 칸은 DB 값 유지
        (_bx && bidirEdit.windowsWritable) ? String(bidirEdit.windowsBaseText || '') : null,   // $53 ★ 4단계-2: 시각을 쓸 조건 글자
        _bx && bidirEdit.keepProductLines === true,                // $54 ★ 5단계: 상품 안내 글은 지금 DB 값 유지
      ]
    );

    if (rows.length === 0) {
      return res.status(404).json({ ok: false, error: '캠페인을 찾을 수 없습니다.' });
    }
    require('../services/cashReceiptContext.service')
      .invalidateCashReceiptContext(rows[0].linked_sheet_id, rows[0].linked_tab_name);
    // ★ 061: 상품옵션 교체(배열 전달 시에만). 원자 저장(캠페인 락), 참여자 있는 옵션은 삭제 대신 closed(기록 보호).
    let optionsWarning = null;
    /* ★ 결정 287: 연결 공고(_bx)의 필수 배송메세지는 양방향 공유 칸 — 위 공유 저장이 한 트랜잭션 안에서 오더에 쓰고
       공고 칸에도 반영했다(projectToCampaignInTx). 여기서 다시 쓰지 않는다 — 트랜잭션 밖에서 오더 값을 읽어 다시 쓰면,
       그 사이 인트라넷 수정이 끼었을 때 옛 값으로 공고만 되돌려 오더와 어긋난다(Codex P2, PR #1687).
       연결 안 된 공고·칸이 없는 화면(미전송 = undefined)은 종전대로. */
    const _rdmStore = _bx ? undefined : required_delivery_memo;
    // 결제금액 규칙(2026-12-07) 배송비 조건·사전 협의 쿠폰도 같은 규율 — 연결 공고(_bx)는 위 공유 저장이 한 트랜잭션 안에서 오더·공고에 이미 썼다(여기서 다시 쓰지 않는다).
    const _scBody = _bx ? {} : { shipping_fee_type, shipping_fee, agreed_coupon };
    const requiredMemoWarning = (await _saveRequiredDeliveryMemo(id, _rdmStore, rows[0]))   // ★ 결정 260
      || (await _saveShippingCoupon(id, _scBody, rows[0]));
    // ★ 결정 508 — 최소 블로그 등급은 오더와 공유하는 칸이 아니다 → 연결 공고(_bx)도 여기서 쓴다(_rdmStore 처럼 끄지 않는다)
    const minBlogGradeWarning = await blogGradeSvc.saveMinBlogGrade(pool, id, min_blog_grade, rows[0]);
    const blogFastBonusWarning = await blogFastBonusSvc.saveBlogFastBonus(pool, id, blog_fast_bonus, rows[0]);   // ★ 결정 512 — 연결 공고도 여기서 쓴다(공유 칸 아님)
    const blogGuideWarning = await blogGuideSvc.saveBlogGuide(pool, id, blog_guide, rows[0]);   // ★ 결정 522 — 연결 공고도 여기서 쓴다(공유 칸 아님)
    if (normOpts) { try { await _saveCampaignOptions(id, normOpts, { linked: _bx }); } catch (e) { optionsWarning = '옵션 저장 실패: ' + e.message; logger.warn('[campaign/update] ' + optionsWarning); } }
    if (hasWorkboardDisplayName) {
      rows[0].workboard_display_name = await _saveWorkboardDisplayName({
        sheetId: rows[0].linked_sheet_id, tabName: rows[0].linked_tab_name, displayName: workboardDisplayName,
      });
    }
    if (normOpts) await _ensureLinkedWorktableOptionColumn(id, 'update');   // 옵션 2종+ → 연결 작업표에 옵션 칸 보장(fail-soft)
    if (normOpts) await _ensureLinkedWorktableProductColumn(id, 'update');  // ★ 138: 상품 2종+ → 「상품」 칸 보장·소급(fail-soft)
    await _ensureLinkedWorktableDeliveryColumns(id, 'update');   // ★ 135: 회수·혼합 → 연결 작업표에 부속 열 보장(fail-soft)
    const classifyWarning = await _saveClassifyCandidates(id, classify_candidates, rows[0]);   // ★ 결정 383(옵션 저장 뒤)
    // ★ 082: 기간별 리뷰비 구간 교체(배열 전달 시에만 — 미전달=기존 구간 유지).
    //   구간표 UI 가 없는 화면(리뷰어앱 인라인 편집 등)이 저장해도 구간이 사라지지 않는다.
    // ★ 5단계: 연결 공고는 기간표를 다시 쓰지 않는다 — 화면 값이 지금과 같을 때만 여기까지 온다(공유 저장이 다르면 409).
    //   다시 쓰면 그 사이 리뷰오더가 리뷰비를 바꿔 생긴 "오늘부터 새 금액" 구간이 옛 화면 목록으로 지워진다.
    const normFees = _bx ? null : normalizeFeeSchedules(fee_schedules);
    let feeWarning = null;
    if (normFees) { try { await _saveFeeSchedules(id, normFees); } catch (e) { feeWarning = '리뷰비 구간 저장 실패: ' + e.message; logger.warn('[campaign/update] ' + feeWarning); } }
    // ★ 095(Codex P1): 잠금 검사(pool)와 UPDATE 사이에 "첫 차수 추가"가 끼면 낡은 총모집이
    //   차수 합계를 덮을 수 있다 — 총모집을 실제로 썼다면 사후 자가치유(차수 있으면 합계로 복원).
    if (_rtEff !== undefined && _rtEff !== null && _rtEff !== '') {
      try {
        const { repairRecruitTotalFromRounds } = require('../services/campaignPlan.service');
        const fixed = await repairRecruitTotalFromRounds(id);
        if (fixed !== null) { rows[0].recruit_total = fixed; _rtLocked = true; }
      } catch (_) { /* fail-soft */ }
    }
    /* ★★ 2026-10-06: 총 건수를 늘려 저장했고, 이 공고가 "가득 차서 자동 마감"된 상태였다면 모집을 다시 연다.
         조건 = 직전 closed(이번 요청이 마감으로 바꾼 게 아님) + 직전 총 건수만큼 확정 + 새 총 건수 > 확정 수.
         수동 마감(가득 차기 전)은 풀지 않는다. 요청이 status 를 마감이 아닌 값으로 명시했으면 그 값이 이긴다.
         ★ 절대 throw 없음(저장은 이미 끝났다). 응답 reopened:true 로 화면이 사실을 말한다. */
    let _reopened = false;
    if (_statusPrev === 'closed' && rows[0].status === 'closed' && _rtPrev !== null && _rtPrev > 0
        && (Number(rows[0].recruit_total) || 0) > _rtPrev) {
      try {
        _reopened = await require('../services/campaignHold.service')
          .maybeReopenAfterQuotaIncrease(pool, id, _rtPrev);
        if (_reopened) {
          rows[0].status = 'active';
          _listCache = { at: 0, rows: null, countsMap: null, feeMap: null };
        }
      } catch (_) { /* fail-soft */ }
    }
    // 차수 합계 보정까지 끝난 최종 정원을 연결 작업오더에도 즉시 반영한다.
    // 이 호출이 공고 수정 → 작업오더 동기화의 단일 진입점이다.
    let quotaSync = null;
    // ★ 정원이 안 바뀐 저장에서는 작업보드 슬롯 맞추기를 건너뛴다(위 게이트와 같은 판정).
    //   역방향 링크 백필은 그대로 수행된다. 차수 보정이 값을 바꿨을 수 있으므로 최종값으로 비교한다.
    const _rtSkipWorktable = _rtPrev !== null && (Number(rows[0].recruit_total) || 0) === _rtPrev;
    /* ★ 7단계 🔴1: 연결 공고(_bx)는 총모집·작업표 줄을 위 공유 저장이 이미 맞췄다(버전·스냅숏·인트라넷 전송 포함) —
       여기서 또 쓰면 버전 없이 오더 총모집을 덮는다. 연결 아닌 공고는 종전대로. */
    if (!_bx) try { quotaSync = await syncCampaignRecruitTotal({ campaignId: id, recruitTotal: rows[0].recruit_total, skipWorktable: _rtSkipWorktable }); }
    catch (e) { logger.error('[campaign/update] 작업오더 정원 동기화 실패: ' + e.message); throw e; }
    /* ★ 결정 182 — 일건수·주말·시작일·총 인원·이월 방식이 바뀌면 날짜별 인원이 바뀐다 → 연결 무시트
       작업표의 빈 줄 날짜를 따라 맞춘다. 이미 맞으면 아무것도 안 바뀐다. ★ 절대 throw 없음(저장은 끝났다). */
    const worktableRelay = rows[0].participation_mode
      ? await require('../services/campaignPlan.service').relayCampaignWorktable(id, { by: req.admin?.name || 'admin' })
      : null;
    /* ★ 결정 369 2단계 — 이체은행 [자동] + 리뷰오더 물건비 업체입금이면 입금 방식을 자동 저장(기존 창구) */
    if (rows[0].linked_sheet_id && rows[0].linked_tab_name) {
      try { require('../services/advertiserPayoutAuto.service').kickAutoPayout({ sheetId: rows[0].linked_sheet_id, tabName: rows[0].linked_tab_name }); } catch (_) {}
    }
    res.json({ ok: true, optionThumbnails: true /* ★ 결정 214: 상품 사진 저장을 아는 서버(배포 시차 판별) */,
      advertiserPayoutBank: true /* ★ 결정 247: 이체은행 업체입금을 아는 서버(배포 시차 판별) */,
      splitPayoutBank: true /* ★ 결정 292: 이체은행 제품비 업체(split)를 아는 서버(배포 시차 판별) */,
      ...(_updBankKept ? { transferBankKept: _updBankKept.kept || 'advertiser', transferBankNotice: _updBankKept.notice } : {}),
      data: rows[0], options: await _loadOptionsRaw(pool, id),
      ...(worktableRelay ? { worktableRelay } : {}),
      feeSchedules: await _loadFeeSchedules(pool, id),
      ...(optionsWarning ? { optionsWarning } : {}), ...(feeWarning ? { feeWarning } : {}),
      ...(requiredMemoWarning ? { requiredMemoWarning } : {}),   // ★ 결정 260
      ...(minBlogGradeWarning ? { minBlogGradeWarning } : {}),   // ★ 결정 508
      ...(blogFastBonusWarning ? { blogFastBonusWarning } : {}),   // ★ 결정 512
      ...(blogGuideWarning ? { blogGuideWarning } : {}),   // ★ 결정 522
      ...(classifyWarning ? { classifyWarning } : {}),   // ★ 결정 383
      ...(quotaSync ? { quotaSync } : {}),
      // ★ 095: 차수 공고라 총모집 전송값을 무시했음을 화면에 알린다(진행상품 표 hidden 재전송 케이스)
      ...(_rtLocked ? { recruitTotalLocked: true } : {}),
      ...(_reopened ? { reopened: true } : {}),
      // ★ 4단계-2: 공유 저장 결과(바뀐 칸·덮인 리뷰오더 값) — 화면이 "나중에 저장한 값" 알림을 그린다
      ...(bidirEdit.shared ? { shared: bidirEdit.shared } : {}) });
  } catch (err) {
    /* ★ 양방향 4단계-2: 공유 칸은 이미 따로 커밋됐는데 그 뒤가 실패한 경우 — 덮인 값 안내가 사라지지 않게 결과를 함께 싣는다.
       (다시 저장해도 이미 같은 값이라 공유 저장이 아무 일도 안 해서, 여기서 놓치면 영영 안 보인다 — 검토 2026-10-20) */
    if (req._bidirShared) {
      logger.warn(`[campaign/update] 공유 칸 저장 뒤 나머지 저장 실패: ${err && err.message}`);
      return res.status(500).json({ ok: false, error: `${(err && err.message) || '저장 실패'} — 단, 리뷰오더와 맞춰지는 칸은 이미 저장됐습니다. 나머지를 확인해 다시 저장해 주세요.`, shared: req._bidirShared });
    }
    next(err);
  }
});
_handlers.adminUpdate = lastRouteHandler(router); // Track B 프록시가 이 이름으로 부른다(결정 270)

// DELETE /api/campaign/admin/:id — 캠페인 삭제
router.delete('/admin/:id', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { id } = req.params;
    /* ★★ 130: 참여 이력이 있는 공고는 삭제하지 않는다 — 보관으로 안내한다.
       이 DELETE 는 FK CASCADE 로 campaign_applications(참여 이력) · campaign_options ·
       campaign_fee_schedules(참여 시점 리뷰비 스냅샷) · campaign_rounds ·
       campaign_daily_plans · campaign_reviewer_gates 를 **함께 지우고**,
       payment_batch_items.campaign_id 는 SET NULL 로 입금 회차의 공고 연결까지 끊는다.
       → 리뷰어의 리뷰 내역·누적 금액·정산 근거가 조용히 사라진다.
       삭제는 **발행 직후 오발행분**(참여 0건)에만 남긴다. force 우회는 두지 않는다. */
    let _apps = null;
    try {
      const { rows: ac } = await pool.query(
        'SELECT COUNT(*) AS n FROM campaign_applications WHERE campaign_id = $1', [id]);
      _apps = Number(ac[0] && ac[0].n) || 0;
    } catch (e) {
      // ★ 세지 못하면 지우지 않는다(fail-closed — 모르는 채로 파괴하지 않는다).
      logger.warn(`[campaign] 삭제 전 참여 이력 조회 실패 — 삭제 보류 camp=${id}: ${e.message}`);
      return res.status(503).json({ ok: false, code: 'unknown_history',
        error: '참여 이력을 확인하지 못해 삭제를 보류했습니다. 잠시 후 다시 시도하거나 [보관]을 이용하세요.' });
    }
    /* ★ 결정 239 — 바로 구매(공고 참여 없이 이 공고 작업표에 낸 주문)도 참여 이력이다. 정원 엔진 셈(시작일 이후·공유 작업표 제외).
       세지 못하면 지우지 않는다(위와 같은 fail-closed). */
    if (_apps === 0) {
      // 체크아웃한 커넥션으로 센다 — pool 경로의 주문 수 캐시(최대 10초)를 거치지 않게(파괴적 작업은 최신 값으로, Codex PR #1625).
      let fc = null;
      try {
        fc = await pool.connect();
        const f = await require('../services/quotaFloor.service').campaignUsedFloor(fc, id);
        if (!f.known) throw new Error('연결 작업표 주문 조회 실패');
        if (f.direct > 0) {
          return res.status(409).json({ ok: false, code: 'has_applications', count: f.direct,
            error: `바로 구매 ${f.direct}건이 있어 삭제할 수 없습니다 — 대신 [📦 보관]으로 목록에서 내리세요(데이터는 그대로 남고 언제든 되돌릴 수 있습니다).` });
        }
      } catch (e) {
        logger.warn(`[campaign] 삭제 전 바로 구매 조회 실패 — 삭제 보류 camp=${id}: ${e.message}`);
        return res.status(503).json({ ok: false, code: 'unknown_history',
          error: '참여 이력을 확인하지 못해 삭제를 보류했습니다. 잠시 후 다시 시도하거나 [보관]을 이용하세요.' });
      } finally {
        if (fc) fc.release();
      }
    }
    if (_apps > 0) {
      return res.status(409).json({ ok: false, code: 'has_applications', count: _apps,
        error: `참여 이력이 ${_apps}건 있어 삭제할 수 없습니다 — 대신 [📦 보관]으로 목록에서 내리세요(데이터는 그대로 남고 언제든 되돌릴 수 있습니다).` });
    }
    const result = await pool.query('DELETE FROM recruit_campaigns WHERE id = $1', [id]);
    if (result.rowCount === 0) {
      return res.status(404).json({ ok: false, error: '캠페인을 찾을 수 없습니다.' });
    }
    res.json({ ok: true, message: '삭제되었습니다.' });
  } catch (err) {
    next(err);
  }
});
_handlers.adminDelete = lastRouteHandler(router); // Track B 프록시가 이 이름으로 부른다(결정 270)

// PUT /api/campaign/admin/:id/status — 상태 변경 (active/closed/draft)
router.put('/admin/:id/status', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    if (!['draft', 'active', 'closed'].includes(status)) {
      return res.status(400).json({ ok: false, error: '유효하지 않은 상태입니다.' });
    }
    // ★ 참여형 활성화 게이트(레드 #6·#10): gid·시간창·일일건수 없이 발행되면
    //   상태엔진이 closed(window_invalid)로만 보여 "발행했는데 안 보임" 무신호 장애가 된다 → 선차단.
    if (status === 'active') {
      const { rows: cur } = await pool.query('SELECT * FROM recruit_campaigns WHERE id = $1', [id]);
      if (!cur.length) return res.status(404).json({ ok: false, error: '캠페인을 찾을 수 없습니다.' });
      if (campaignHasDualChannels(cur[0]) && !require('../services/dualChannelRuntime.service').isDualChannelReady('recruitment')) return res.status(409).json({ ok: false, ...DUAL_CHANNEL_NOT_READY });
      if (cur[0].participation_mode) {
        const errs = _participationActivationErrors(cur[0]);
        if (errs.length) return res.status(400).json({ ok: false, error: '참여형 활성화 불가: ' + errs.join(', ') });
      }
    }
    const { rows } = await pool.query(
      `UPDATE recruit_campaigns SET status = $2,
         published_at = CASE WHEN $2 = 'active' AND status IS DISTINCT FROM 'active' THEN NOW() ELSE published_at END,  -- 172 게시 시각
         updated_at = NOW() WHERE id = $1 RETURNING *`,
      [id, status]
    );
    if (rows.length === 0) {
      return res.status(404).json({ ok: false, error: '캠페인을 찾을 수 없습니다.' });
    }
    res.json({ ok: true, data: rows[0] });
  } catch (err) {
    next(err);
  }
});
_handlers.adminStatus = lastRouteHandler(router); // Track B 프록시가 이 이름으로 부른다(결정 270)

// GET /api/campaign/admin/:id/applications — 관리자: 참여자 전체 목록
router.get('/admin/:id/applications', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { id } = req.params;
    const evaluatedAt = new Date();
    // ★ M3 리뷰 #11: hold_token(열람·취소 열쇠)은 관제에 불필요 — 브라우저로 내리지 않음(컬럼 화이트리스트)
    const { rows } = await pool.query(
      `SELECT ca.id, ca.campaign_id, ca.applicant_name, ca.applicant_phone, ca.applicant_inad,
              ca.status, ca.sheet_row_added, ca.applied_at, ca.phone8, ca.expires_at, ca.submitted_at,
              ca.order_submission_id, ca.late_order_id, ca.option_key, ca.owner_phone8, ca.dismissed_at,
              ca.dismissed_by, ca.blog_url, ca.reject_reason, ca.decided_at, ca.decided_by, ca.turn_starts_at,
              to_char(ca.purchase_date, 'YYYY-MM-DD') AS purchase_date,   -- ★ 결정 509 — 승인 때 정한 구매 날짜(날짜 없는 승인 = NULL)
              COALESCE(linked_order.submitted_at, history_order.submitted_at) AS order_submitted_at,
              COALESCE(linked_order.source, history_order.source) AS order_source,
              (COALESCE(linked_order.campaign_was_late, history_order.campaign_was_late, FALSE)
                OR (ca.order_submission_id IS NULL AND ca.late_order_id IS NOT NULL)) AS order_was_late
       FROM campaign_applications ca
       /* 현재 링크를 우선하고, 주문 취소로 신청 쪽 링크가 비워진 뒤에는 주문 원장의 불변 FK로
          마지막 제출을 복구한다. 로그 화면이 신청 상태에서 제출시각·출처를 추측하지 않게 한다. */
       LEFT JOIN order_submissions linked_order
         /* 만료/취소 건을 외부모집으로 다시 제출하면 과거 late_order_id가 남을 수 있다.
            이때도 현재 확정 주문(order_submission_id)이 화면의 출처·시각 기준이다. */
         ON linked_order.id = COALESCE(ca.order_submission_id, ca.late_order_id)
       LEFT JOIN LATERAL (
         SELECT os.submitted_at, os.source, os.campaign_was_late
           FROM order_submissions os
          WHERE linked_order.id IS NULL
            /* submitted인데 현재 주문 링크가 없으면 새 주문 없는 구매확인 수동확정이다.
               취소된 과거 주문을 현재 제출처럼 복구하지 않는다. */
            AND ca.status IS DISTINCT FROM 'submitted'
            AND os.campaign_application_id = ca.id
          ORDER BY os.submitted_at DESC, os.id DESC
          LIMIT 1
       ) history_order ON TRUE
       WHERE ca.campaign_id = $1
       ORDER BY ca.applied_at ASC`,
      [id]
    );
    const purposeMatches = await loadPopularCreditMatches(pool,
      [...new Set(rows.map((row) => String(row.phone8 || '')).filter(Boolean))], { evaluatedAt, includeDirectPurchases: true });
    const { loadPopularPurposeDetails } = require('../services/popularPurposeDetail.service');
    const purposeDetails = await loadPopularPurposeDetails(pool, purposeMatches, rows.map(r => String(r.id)), {
      onError: err => logger.warn('[campaign/admin/applications] 인기 목적 상세 조회 실패: ' + err.message),
    });
    /* 주문 표시는 작업 로그와 같은 서버 판정값을 쓴다. 초과시간을 브라우저에서 다시 계산하면
       시간대/반올림 차이로 두 화면이 갈릴 수 있어 초 단위 정수까지 여기서 확정한다. */
    const controlRows = rows.map(r => {
      const submittedMs = r.order_submitted_at ? new Date(r.order_submitted_at).getTime() : NaN;
      const expiresMs = r.expires_at ? new Date(r.expires_at).getTime() : NaN;
      const isLate = r.order_was_late === true;
      const orderOverdueSeconds = isLate && Number.isFinite(submittedMs) && Number.isFinite(expiresMs)
        ? Math.max(0, Math.floor((submittedMs - expiresMs) / 1000)) : null;
      return {
        ...r,
        popular_purpose: purposeMatches.matchedNormalIds.has(String(r.id)),
        popular_purpose_detail: purposeDetails.get(String(r.id)) || null,
        order_submission_type: isLate ? 'late' : (r.order_source === 'admin_external' ? 'external' : 'standard'),
        order_overdue_seconds: orderOverdueSeconds,
      };
    });
    // 🧩 옵션별 현황(061 3단계 관제): 옵션 뷰(정원·잔여·상태) + 금액 포함(관리자 전용)
    let options = [];
    try {
      const { rows: camps } = await pool.query('SELECT * FROM recruit_campaigns WHERE id = $1', [id]);
      if (camps.length && camps[0].participation_mode) {
        const now = new Date();
        const _sm = await deriveSchedules(pool, tabsOfCampaigns([camps[0]]), now);
        const st = computeCampaignState(camps[0], (await fetchCampaignCounts(pool, [id], now)).get(id), now, scheduleFor(_sm, camps[0]));
        options = await _loadOptionViews(pool, id, st, now);
      }
    } catch (optErr) { logger.warn('[campaign/admin/applications] 옵션 집계 실패: ' + optErr.message); }

    // 📋 시트 대조(관제 진단) — "시트엔 100행인데 확정은 99" 같은 누락을 그 자리에서 보이게.
    //   ★ 읽기 전용·fail-soft. 상태 계산·참여 흐름에 일절 영향 없음(관제 창에서만 호출).
    let sheetInfo = null;
    try {
      const { rows: cs } = await pool.query(
        `SELECT linked_sheet_id, linked_tab_name, linked_tab_gid FROM recruit_campaigns WHERE id = $1`, [id]
      );
      const c0 = cs[0];
      if (c0 && c0.linked_sheet_id && c0.linked_tab_name) {
        // 로스터 = 인덱스에 잡힌 행(이름이 있는 행). 시트의 실제 참여자 자리 수와 같다.
        const { rows: ri } = await pool.query(
          `SELECT COUNT(*)::int AS n FROM review_index WHERE sheet_id = $1 AND tab_name = $2`,
          [c0.linked_sheet_id, c0.linked_tab_name]
        );
        const confirmed = rows.filter(r => r.status === 'submitted').length;
        const rosterRows = Number(ri[0]?.n) || 0;
        /* ★ 차이가 있을 때만 "어느 행이 확정에 없는지"를 찾는다(평상시 쿼리 0).
           ★★ 대조는 **세 키를 모두** 본다 — 종전처럼 명의 phone8 정확일치 하나만 보면
              정상 확정이 무더기로 "미확정"으로 뜬다(실측 2026-08-19 위프 800건: 196건 중
              17건이 이 사유였고, 같은 건들이 반대편에서는 "확정인데 줄이 없음"으로 또 세어졌다).
              ㉮ 명의 `phone8`
              ㉯ 소유자 `owner_phone8` — 타계정 참여에서 **작업표 연락처 칸에 소유자 번호**가
                 적히는 정상 케이스(홀드 명의와 구매양식 연락처는 원래 다를 수 있다)
              ㉰ ★ **주문 링크** — 그 줄의 `order_submission_id` 가 확정 홀드의 것과 같으면 확정이다.
                 연락처 오타(끝 4자리 1글자 차이)·수취인 번호 기입은 번호로는 **영원히** 못 짝지어지는데,
                 주문 id 는 이름·연락처·줄 번호가 바뀌어도 불변이다(리뷰어 홈 dedup 과 같은 규율).
           ★★ 남은 미확정을 **한 덩어리로 보여주지 않는다**: 홀드 이력이 아예 없는 줄은
              "공고를 거치지 않은 제출"이라 **만료·취소 목록에 애초에 없다** — 종전 화면은 그것까지
              "[수동확정]하세요"로 안내해, 담당자가 찾을 수 없는 건을 찾게 만들었다(위프 800건에서
              196건 중 163건이 그랬다). `hasHold`/`hasOrder` 로 갈라 세고 목록도 조치 대상을 먼저 낸다.
           ★ 판정은 여전히 **관측 전용**이다 — 여기서 무엇이 나오든 캠페인 상태·정원을 바꾸지 않는다. */
        let unmatched = [];
        let unmatchedCounts = null;
        if (rosterRows > confirmed) {
          const { rows: um } = await pool.query(
            `WITH sub AS (
                SELECT phone8, owner_phone8, order_submission_id
                  FROM campaign_applications
                 WHERE campaign_id = $3 AND status = 'submitted'
              ), un AS (
                SELECT ri.row_index AS row, ri.reviewer_name AS name, ri.phone8,
                       EXISTS (
                         SELECT 1 FROM campaign_applications ca
                          WHERE ca.campaign_id = $3 AND COALESCE(ri.phone8, '') <> ''
                            AND (ca.phone8 = ri.phone8 OR ca.owner_phone8 = ri.phone8)
                       ) AS has_hold,
                       EXISTS (
                         SELECT 1 FROM order_submissions os
                          WHERE os.sheet_id = $1 AND os.tab_name = $2
                            AND COALESCE(ri.phone8, '') <> ''
                            AND right(regexp_replace(COALESCE(os.phone, ''), '\\D', '', 'g'), 8) = ri.phone8
                       ) AS has_order
                  FROM review_index ri
                 WHERE ri.sheet_id = $1 AND ri.tab_name = $2
                   AND NOT EXISTS (SELECT 1 FROM sub s WHERE s.phone8 <> '' AND s.phone8 = ri.phone8)
                   AND NOT EXISTS (SELECT 1 FROM sub s WHERE COALESCE(s.owner_phone8, '') <> '' AND s.owner_phone8 = ri.phone8)
                   AND NOT EXISTS (
                         SELECT 1 FROM campaign_participants cp
                           JOIN sub s ON s.order_submission_id = cp.order_submission_id
                          WHERE cp.sheet_id = $1 AND cp.tab_name = $2
                            AND cp.seq = ri.row_index AND cp.deleted_at IS NULL
                       )
              )
              SELECT un.*,
                     count(*) OVER ()::int AS total_cnt,
                     (count(*) FILTER (WHERE has_hold) OVER ())::int AS hold_cnt,
                     (count(*) FILTER (WHERE NOT has_hold AND has_order) OVER ())::int AS order_only_cnt
                FROM un
               ORDER BY has_hold DESC, has_order ASC, row
               LIMIT 30`,
            [c0.linked_sheet_id, c0.linked_tab_name, id]
          );
          unmatched = um.map(r => ({
            row: r.row, name: r.name || '',
            phone4: String(r.phone8 || '').replace(/\D/g, '').slice(-4),
            noPhone: !String(r.phone8 || '').trim(),
            hasHold: r.has_hold === true,
            hasOrder: r.has_order === true,
          }));
          const total = um.length ? Number(um[0].total_cnt) || 0 : 0;
          const hold = um.length ? Number(um[0].hold_cnt) || 0 : 0;
          const orderOnly = um.length ? Number(um[0].order_only_cnt) || 0 : 0;
          // ★ 세 칸의 합 ≡ total (화면이 나머지를 스스로 빼서 계산하지 않게 한다)
          unmatchedCounts = { total, hold, orderOnly, neither: Math.max(0, total - hold - orderOnly) };
        }
        /* ★ 어휘 재료 — 이 작업이 무시트(작업표)인지 시트 기반인지. 화면은 **이 값으로만**
           "시트/작업표" 어휘를 가른다(ID 모양(`wt_`)으로 추측하지 않는다 — 이관된 작업은
           진짜 시트 ID 를 그대로 쓰면서 무시트가 된다).
           ★ 판정 단일 출처 = `sheetlessScope.isSheetless`(이름 → gid 폴백). 그 함수는 조회
             실패를 false 로 접으므로 **모르면 종전(시트) 어휘**가 된다 — 표시 계층이라
             그 방향이 안전하다(무시트 작업에 "시트"라고 적는 쪽이, 시트 작업에 "작업표"라고
             적어 담당자가 시트를 안 보게 되는 쪽보다 덜 위험하다). */
        let sheetless = false;
        try {
          sheetless = await require('../utils/sheetlessScope')
            .isSheetless(pool, c0.linked_sheet_id, c0.linked_tab_name);
        } catch (slErr) { sheetless = false; }
        sheetInfo = {
          tabName: c0.linked_tab_name,
          sheetless,
          rosterRows,
          confirmed,
          diff: rosterRows > 0 ? rosterRows - confirmed : null,
          unmatched,
          unmatchedCounts,
          schedule: await describeTabDates(pool, c0.linked_sheet_id, c0.linked_tab_gid, new Date()),
        };
      }
    } catch (siErr) { logger.warn('[campaign/admin/applications] 시트 대조 실패: ' + siErr.message); }

    // ★ 결정 240 — 관제 화면의 "오늘·누적" 과 상품별 표에 바로 구매(공고 참여 없이 낸 주문)를 함께 싣는다.
    //   셈은 정원 엔진·하한과 같다(quotaFloor). 실패는 null — 화면은 종전(공고 참여만)으로 그리고 그 사실을 말한다.
    let directSummary = null;
    try {
      const qf = require('../services/quotaFloor.service');
      const _dm = await require('../services/campaignState.service').loadDirectOrderCounts(pool, [id]);
      const c = qf.confirmedWithDirect((await fetchCampaignCounts(pool, [id])).get(id) || {}, _dm && _dm.get(id));
      // byOption=null = 상품별 조회 실패(모름) — 화면은 상품표를 공고 참여만으로 그리고 그 사실을 말한다.
      const stats = c.attributable ? await qf.optionDirectOrderStats(pool, id) : new Map();
      let byOpt = null;
      if (stats) { byOpt = {}; for (const [k, v] of stats) byOpt[k] = v; }
      // ★ 결정 241 — 바로 구매한 사람 목록(같은 셈 · 한 구매 = 한 줄). 공유 작업표·실패는 null(화면이 "나눌 수 없음/확인 못 함").
      const rowsDirect = c.attributable ? await require('../services/campaignState.service').listDirectOrders(pool, id) : null;
      // 바로 구매 줄의 "인기상품목적" 표시 — 작업보드와 같은 공유 매처('os:'+주문 id). 실패는 표시 없음(종전).
      if (Array.isArray(rowsDirect) && rowsDirect.length) {
        try {
          const dm = await loadPopularCreditMatches(pool,
            [...new Set(rowsDirect.map(r => r.phone8).filter(p => /^\d{8}$/.test(p)))], { evaluatedAt, includeDirectPurchases: true });
          for (const r of rowsDirect) r.popularPurpose = dm.matchedNormalIds.has('os:' + r.orderId);
          // 상세 실패는 기존 매칭/목록을 지우지 않는다. 공개 API에는 이 서비스를 연결하지 않는다.
          const directDetails = await loadPopularPurposeDetails(pool, dm, rowsDirect.map(r => 'os:' + r.orderId), {
            onError: err => logger.warn('[campaign/admin/applications] 바로 구매 인기 목적 상세 조회 실패: ' + err.message),
          });
          for (const r of rowsDirect) r.popularPurposeDetail = directDetails.get('os:' + r.orderId) || null;
        } catch (e) { logger.warn(`[campaign/applications] 바로 구매 인기 목적 판정 실패 camp=${id}: ${e.message}`); }
      }
      if (Array.isArray(rowsDirect)) for (const r of rowsDirect) delete r.phone8;   // 전체 번호는 내리지 않는다
      directSummary = {
        countable: c.attributable, shared: c.sharedTab,
        todayConfirmed: c.today, totalConfirmed: c.total,
        todayDirect: c.directToday, totalDirect: c.direct,
        byOption: byOpt,
        rows: rowsDirect,
      };
    } catch (e) {
      logger.warn(`[campaign/applications] 바로 구매 요약 실패(공고 참여만 표시) camp=${id}: ${e.message}`);
    }
    /* ★ 결정 508 — 블로그 승인 큐 재료: 신청마다 블로그 아이디 + 그 아이디의 최신 블덱스 등급 기록, 공고의 최소 등급.
       읽기 전용 · fail-soft(표·칸이 없거나 조회가 실패해도 큐는 그대로 뜬다 — 등급 없음 = 「등급 미확인」으로 보인다). */
    let minBlogGrade = '';
    try { await blogGradeSvc.annotateBlogGrades(pool, controlRows); minBlogGrade = await blogGradeSvc.loadMinBlogGrade(pool, id); }
    catch (e) { logger.warn(`[campaign/admin/applications] 블로그 등급 주석 실패(등급 없이 표시) camp=${id}: ${e.message}`); }
    res.json({ ok: true, data: controlRows, count: controlRows.length, options, sheetInfo, directSummary, minBlogGrade });
  } catch (err) {
    next(err);
  }
});
_handlers.adminApplications = lastRouteHandler(router); // Track B 프록시가 이 이름으로 부른다(결정 270)

/* GET /api/campaign/admin/:id/activity-log — 모집공고에서 연결 작업보드의 로그를 그대로 읽는다.
   ★ 신규 로그 저장소·별도 집계 0: 작업보드가 쓰는 tabActivityLog 서비스가 단일 출처다.
   공고 id로 연결 탭을 서버에서 다시 찾아 화면이 다른 sheet/tab을 끼워 넣지 못하게 한다. */
router.get('/admin/:id/activity-log', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT rc.linked_sheet_id, rc.linked_tab_name, rc.linked_tab_gid,
              COALESCE(tc.workboard_id, rc.workboard_id) AS workboard_id
         FROM recruit_campaigns rc
         LEFT JOIN tab_configs tc
           ON tc.sheet_id=rc.linked_sheet_id AND tc.tab_name=rc.linked_tab_name
        WHERE rc.id = $1 LIMIT 1`, [req.params.id]
    );
    if (!rows.length) return res.status(404).json({ ok: false, error: '캠페인을 찾을 수 없습니다.' });
    const camp = rows[0];
    const { tabActivityLog, LOG_KINDS } = require('../services/tabActivityLog.service');
    /* 연결 전 공고도 빈 기록으로 꾸미지 않고 화면이 이유를 말할 수 있게 명시한다. */
    if (!camp.linked_sheet_id || !camp.linked_tab_name) {
      return res.json({
        ok: true, unlinked: true, items: [], failed: [],
        kinds: LOG_KINDS.filter(k => k.key !== 'inspect'),
        hasMore: false, nextBefore: null, truncated: false,
      });
    }
    const out = await tabActivityLog({
      sheetId: camp.linked_sheet_id,
      tabName: camp.linked_tab_name,
      gid: camp.linked_tab_gid || '',
      workboardId: camp.workboard_id || null,
      kind: req.query.kind,
      limit: req.query.limit,
      before: req.query.before,
      pool,
    });
    /* 검수는 과거 로그가 아니라 작업보드의 현재 조치 화면이다. 모집공고에서는 시간 이력만
       공유하고, 기존 구매확인·취소확정 조치는 별도 [참여 관리]에 보존한다. */
    res.json({ ...out, kinds: (out.kinds || []).filter(k => k.key !== 'inspect') });
  } catch (err) { next(err); }
});
_handlers.adminActivityLog = lastRouteHandler(router); // Track B 프록시가 이 이름으로 부른다(결정 270)

// GET /api/campaign/admin/:id/preview — 관리자: 리뷰어 참여 화면 미리보기 (읽기 전용)
//   ★ 격리 원칙: 무인증 리뷰어 경로 `GET /:id/work-detail` 은 **일절 미변경**. 관리자 전용 별도 라우트로
//     같은 shape을 합성해 돌려준다(리뷰어 게이트에 관리자 분기를 심지 않음 = 폭발반경 0).
//   ★ 부작용 0: campaign_applications INSERT/UPDATE 없음 — 홀드·정원·일일한도 카운터 무오염.
//     application 은 화면 렌더용 **가짜 객체**(id:'preview')이며 DB에 존재하지 않는다.
//   ★ 마감(closed)·오픈전 공고도 열람 가능(관리자가 진행 화면을 확인하는 것이 목적).
//   ★ 접근 제어: authMiddleware + adminOrMaster. 리뷰어앱 스코프 토큰(via:'reviewer_campaign')은
//     PUT /api/campaign/admin/:id 끝앵커로만 허용되므로 이 경로(GET + /preview 하위)엔 도달 불가.
router.get('/admin/:id/preview', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { id } = req.params;
    const { rows: camps } = await pool.query('SELECT * FROM recruit_campaigns WHERE id = $1', [id]);
    if (camps.length === 0) return res.status(404).json({ ok: false, error: '캠페인을 찾을 수 없습니다.' });
    const camp = camps[0];
    if (!camp.participation_mode) {
      return res.status(400).json({ ok: false, error: '참여형 공고가 아닙니다. (리뷰어 참여 화면이 없는 공고)' });
    }

    const now = new Date();
    const st = computeCampaignState(camp, (await fetchCampaignCounts(pool, [id], now)).get(id), now);
    const optionsRaw = await _loadOptionViews(pool, id, st, now);
    // 미리보기용 대표 옵션 — 선택 가능한 첫 옵션(없으면 첫 옵션). 실제 선택이 아니라 화면 예시.
    const sample = optionsRaw.find(o => o.selectable) || optionsRaw[0] || null;
    const options = _optionListForReviewer(optionsRaw);   // ★ 실제 리뷰어 응답과 같은 모양(미리보기 ≠ 실화면 금지)
    /**
     * ★★ 미리보기 전용 재료 — 선택지별 유입가이드 맵(optKey → {html, images}).
     *
     * 위 `options` 는 실제 리뷰어 응답과 같은 모양이라 선택지별 가이드가 **덜어져 있다**
     * (고르지도 않은 선택지의 안내 HTML·사진을 리뷰어에게 통째로 보내지 않는 규칙).
     * 그런데 미리보기 화면은 옵션을 고를 때 그 목록에서 선택지를 다시 찾으므로,
     * 재료가 없으면 **고르는 순간 가이드가 사라진다**(2026-08-25 실측 — 미리보기는 항상
     * 옵션을 고르고 들어가는 흐름이라 선택지 전 건이 "등록된 유입가이드가 없어요"로 보였다).
     *
     * ★ 목록의 모양은 그대로 두고(계약 불변) 재료만 따로 싣는다.
     * ★ 이 경로는 adminOrMaster 게이트 뒤 — 관리자는 그 값을 편집하는 주체다.
     * ★ 리뷰어 경로(`/work-detail`)는 무접촉: 거기는 서버가 고른 selectedOption 이 원본이라 정상이다.
     */
    const optionGuides = {};
    for (const o of optionsRaw) {
      if (!o || !o.optKey) continue;
      optionGuides[o.optKey] = {
        inflowGuideHtml: o.inflowGuideHtml || '',
        inflowGuideImages: Array.isArray(o.inflowGuideImages) ? o.inflowGuideImages : [],
      };
    }
    const workDetail = sanitizeWorkDetail(camp.work_detail);
    // 미리보기에도 모집공고 직접 설정을 우선 적용한다.
    const inflowType = (workDetail && workDetail.inflowType) || (await _lookupInflowType(camp.id, camp.source_work_order_id)) || '';
    const ttlMin = Number(camp.hold_ttl_min) || require('../services/campaignHoldChain.service').MAIN_HOLD_TTL_DEFAULT_MIN;

    const cashReceipt = await _cashReceiptInfo(camp);
    res.json({
      ok: true,
      preview: true,                        // 프론트 배너·가드의 단일 신호
      serverNow: now.toISOString(),
      state: st.state,                      // 실제 캠페인 상태(마감/오픈전 등 — 배너에 표기)
      application: {                        // ★ 가짜(미저장) — 화면 렌더 전용
        id: 'preview',
        status: 'applied',
        appliedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + ttlMin * 60000).toISOString(),
        submittedAt: null,
        optionKey: sample ? sample.optKey : null,
      },
      options,
      selectedOption: sample,
      optionGuides,                         // 미리보기에서 고른 선택지의 유입가이드 재료(가산 필드)
      canChangeOption: false,               // 미리보기에서는 옵션 변경 불가(서버 상태 무변경)
      workDetail,
      inflowType,
      cashReceipt,                          // 미리보기 = 실제 화면(현영 안내 카드 포함)
      requiredDeliveryMemo: _requiredMemoView(camp),   // ★ 결정 386: 미리보기 = 실제 화면(필수 배송메세지 카드 포함)
      guideThumbs: await _guideThumbs(workDetail, sample, optionGuides, cashReceipt),   // 결정 354(가산)
      chatUrl: camp.chat_url || '',         // 관리자는 원래 카톡 URL을 설정·조회하는 주체
      landingUrl: camp.landing_url || '',
      form: {
        sheetId: camp.linked_sheet_id || '',
        gid: camp.linked_tab_gid || '',
        tabName: camp.linked_tab_name || '',
        displayName: camp.title || '',
      },
    });
  } catch (err) {
    next(err);
  }
});
_handlers.adminPreview = lastRouteHandler(router); // Track B 프록시가 이 이름으로 부른다(결정 270)

// POST /api/campaign/admin/:id/confirm {applicationId} — 만료+기구매(late) 구제의 유일 경로 (admin/master)
//   유예 정책 제거에 따라, 만료 후 도착한 제출(late_order_id)은 이 수동확정으로만 자리 확정된다.
//   잠금 계층 apply·주문확정과 동일: 캠페인 행 FOR UPDATE → 신청 행 FOR UPDATE. 동일 phone8 applied 선-취소(레드 #7).
/**
 * ★★ 이미 갈라진 선택지 합치기 (2026-10-02 사용자 확정 — 이름 바꾸기 기능 이전에 생긴 분리 정리용)
 * 이름만 바꿨는데 "옛 이름 = 마감 + 새 이름 = 새 선택지"로 갈라진 공고에서, 옛 선택지의 참여 기록을
 * 새 선택지로 옮기고 옛 선택지 행을 지운다 → 새 선택지가 정원을 이어서 센다·마감 줄이 사라진다.
 * ★ 미리보기 기본(confirm !== true 면 쓰기 0) · 캠페인 행 FOR UPDATE · 전부 아니면 전무.
 * ★ fail-closed: 옛 선택지가 마감(closed)이 아니거나 / 새 선택지가 없거나 / 둘이 같으면 거부.
 * ★ 주문 기록(order_submissions.selected_opt_key)·작업표 옵션 칸은 옛 이름 그대로 둔다(사용자 확정 (나)).
 */
router.post('/admin/:id/options/merge', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  const id = String(req.params.id || '');
  const pairs = (Array.isArray(req.body && req.body.pairs) ? req.body.pairs : [])
    .map(p => ({ from: _normOptKey(p && p.from), to: _normOptKey(p && p.to) }))
    .filter(p => p.from && p.to);
  const confirm = req.body && req.body.confirm === true;
  if (!pairs.length) return res.status(400).json({ ok: false, error: 'pairs(from,to) 필수' });
  if (pairs.length > 50) return res.status(400).json({ ok: false, error: '한 번에 50쌍까지' });
  // ★ 7단계-④: 리뷰오더와 연결된 공고는 옵션 구성을 공고에서만 바꾸지 않는다(오더·인트라넷과 갈라진다). 판정 실패 = 연결로 본다.
  if (await require('../services/campaignSharedSave.service').bidirOrderLinked(id)) {
    return res.status(409).json({ ok: false, code: 'structure_linked_pending',
      error: '리뷰오더와 연결된 공고라 여기서 옵션을 합칠 수 없습니다. 인트라넷 리뷰오더와 함께 맞추는 기능을 준비하고 있습니다.' });
  }
  const client = await pool.connect().catch((e) => { next(e); }); if (!client) return;
  try {
    await client.query('BEGIN');
    const { rows: lock } = await client.query('SELECT id FROM recruit_campaigns WHERE id=$1 FOR UPDATE', [id]);
    if (!lock.length) { await client.query('ROLLBACK'); return res.status(404).json({ ok: false, error: '공고를 찾을 수 없습니다.' }); }
    // ★ 결정 289 — 구매수량 단계가 있는 공고는 합치지 않는다(옮겨 간 옵션에 그 개수 단계가 없으면 참여 기록이 단계를 잃는다)
    const { rows: tierRows } = await client.query('SELECT 1 FROM campaign_qty_tiers WHERE campaign_id=$1 LIMIT 1', [id]);
    if (tierRows.length) { await client.query('ROLLBACK'); return res.status(409).json({ ok: false, code: 'qty_tiers_present', error: '구매수량 단계가 있는 공고는 선택지를 합칠 수 없습니다.' }); }
    const { rows: opts } = await client.query('SELECT opt_key, status FROM campaign_options WHERE campaign_id=$1', [id]);
    const byKey = new Map(opts.map(o => [o.opt_key, o]));
    const froms = new Set();
    const result = [];
    for (const p of pairs) {
      const f = byKey.get(p.from), t = byKey.get(p.to);
      let reason = '';
      if (p.from === p.to) reason = '같은 이름';
      else if (!f) reason = '옛 선택지 없음';
      else if (f.status !== 'closed') reason = '옛 선택지가 마감 상태가 아님';
      else if (!t) reason = '새 선택지 없음';
      else if (froms.has(p.from)) reason = '중복 요청';
      else if (pairs.some(q => q.from === p.to)) reason = '새 선택지가 다른 합치기의 옛 선택지';
      if (reason) { await client.query('ROLLBACK'); return res.status(409).json({ ok: false, error: `${p.from} → ${p.to}: ${reason}`, pair: p }); }
      froms.add(p.from);
      const { rows: cnt } = await client.query(
        'SELECT status, COUNT(*)::int AS n FROM campaign_applications WHERE campaign_id=$1 AND option_key=$2 GROUP BY status', [id, p.from]);
      result.push({ from: p.from, to: p.to, applications: cnt.reduce((m, r) => (m[r.status] = r.n, m), {}) });
      if (confirm) {
        await client.query('UPDATE campaign_applications SET option_key=$3 WHERE campaign_id=$1 AND option_key=$2', [id, p.from, p.to]);
        await client.query('DELETE FROM campaign_options WHERE campaign_id=$1 AND opt_key=$2', [id, p.from]);
      }
    }
    if (confirm) {
      // ★ 결정 573: 합친 옵션을 산 사람의 기록·사진 묶음 범위도 새 이름으로(합치기 전 열쇠 목록 `opts` 기준 · 실패하면 합치기 전체 되돌림)
      await require('../services/photoBundle.service').carryOptionRenameInTx(client, id, opts.map(o => o.opt_key), pairs);
      await require('../services/campaignOptionPause.service').closeStaleForCampaign(client, id);   // ★ 결정 229: 합쳐 없앤 상품의 신고·알림 정리
      await client.query('COMMIT');
      _listCache = { at: 0, rows: null, countsMap: null, feeMap: null };
      logger.info('[campaign/options/merge] ' + id + ' ' + result.map(r => r.from + ' → ' + r.to).join(', ') + ' by ' + ((req.admin && req.admin.name) || '?'));
    } else {
      await client.query('ROLLBACK');
    }
    return res.json({ ok: true, dryRun: !confirm, merged: result });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    return next(e);
  } finally {
    client.release();
  }
});
_handlers.adminOptionMerge = lastRouteHandler(router); // Track B 프록시가 이 이름으로 부른다(결정 270)

router.post('/admin/:id/confirm', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  const { id } = req.params;
  const appId = parseInt(req.body.applicationId, 10);
  if (!appId) return res.status(400).json({ ok: false, error: 'applicationId 필수' });
  const client = await pool.connect().catch((e) => { next(e); }); if (!client) return;
  try {
    await client.query('BEGIN');
    const { rows: cRows } = await client.query('SELECT * FROM recruit_campaigns WHERE id = $1 FOR UPDATE', [id]);
    if (!cRows.length) { await client.query('ROLLBACK'); return res.status(404).json({ ok: false, error: '캠페인을 찾을 수 없습니다.' }); }
    if (!cRows[0].participation_mode) { await client.query('ROLLBACK'); return res.status(400).json({ ok: false, error: '참여형 공고가 아닙니다.' }); }
    const { rows: t } = await client.query(
      `SELECT * FROM campaign_applications WHERE id = $1 AND campaign_id = $2 FOR UPDATE`, [appId, id]);
    if (!t.length) { await client.query('ROLLBACK'); return res.status(404).json({ ok: false, error: '신청을 찾을 수 없습니다.' }); }
    const a = t[0];
    if (a.status === 'submitted') { await client.query('ROLLBACK'); return res.json({ ok: true, already: true }); } // 멱등
    if (!['applied', 'expired', 'cancelled'].includes(a.status)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ ok: false, error: `'${a.status}' 상태는 확정 대상이 아닙니다(레거시 오확정 방지).` });
    }
    // 지각 주문은 과거 제출시각으로 소급 확정된다. 그 사이 같은 작업에 새 제출이 생겼다면
    // 대상 주문 자체를 제외하고 양쪽 제출시각의 간격을 검사해 기간 제한 우회를 막는다.
    const targetOrderId = a.late_order_id || a.order_submission_id || null;
    const { rows: targetTimeRows } = await client.query(
      `SELECT COALESCE(
         (SELECT submitted_at FROM order_submissions WHERE id = $1::uuid),
         $2::timestamptz, NOW()
       ) AS submitted_at`,
      [targetOrderId, a.applied_at]
    );
    const { checkRepurchaseConflictAt } = require('../utils/repurchaseGuard');
    const conflict = await checkRepurchaseConflictAt(client, {
      sheetId: cRows[0].linked_sheet_id, tabName: cRows[0].linked_tab_name,
      campaignId: id, phone8: a.phone8, days: cRows[0].repurchase_days,
      targetSubmittedAt: targetTimeRows[0].submitted_at,
      excludeApplicationId: appId, excludeOrderSubmissionId: targetOrderId,
    });
    if (conflict.blocked) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        ok: false, reason: 'repurchase_window', days: conflict.days,
        conflictingSubmittedAt: conflict.conflictingSubmittedAt,
        error: `이 주문의 제출시각 전후 ${conflict.days}일 안에 같은 작업 참여가 있어 확정할 수 없습니다.`,
      });
    }
    // 같은 (campaign, phone8)의 진행 중 홀드만 정리한다. 기간을 지킨 재참여는 과거 submitted 행과
    // 함께 존재할 수 있으므로, 늦게 도착한 구매양식의 수동확정도 과거 확정을 이유로 영구 차단하지 않는다.
    const preCancel = await client.query(
      `UPDATE campaign_applications SET status = 'cancelled'
        WHERE campaign_id = $1 AND phone8 = $2 AND id <> $3 AND status = 'applied' RETURNING id`, [id, a.phone8, appId]);
    // ★ 결정 548 — 먼저 정리한 일반 홀드의 짝 인기 자리도 푼다(자기 SAVEPOINT · 실패해도 확정 유지).
    await campaignPair.releasePairedPopular(client, preCancel.rows.map(r => r.id), { cause: 'admin_confirm' });
    // 레드 #8②: submitted_at 소급 — late 주문의 제출시각(order_submissions.submitted_at = 생성시각; created_at 컬럼 없음, 심판 J5)
    //   → 없으면 applied_at → NOW(). 과거시각 소급 = 오늘 쿼터 미소비("일 시작 고정" 약속 보존).
    await client.query(
      `UPDATE campaign_applications ca
          SET status = 'submitted',
              dismissed_at = NULL, dismissed_by = NULL,
              submitted_at = COALESCE(
                (SELECT os.submitted_at FROM order_submissions os WHERE os.id = ca.late_order_id),
                ca.applied_at, NOW()),
              order_submission_id = COALESCE(ca.order_submission_id, ca.late_order_id)
        WHERE ca.id = $1`, [appId]);
    const { maybePersistClosed } = require('../services/campaignHold.service');
    await maybePersistClosed(client, id); // 레드 #8③: 수동 경로도 closed 영속 복제
    if (cRows[0].multi_account_mode === true) {   // ★ 결정 356(R4): 확정·선-취소된 명의가 차례 줄에 있었으면 뒤 명의를 앞으로(자기 SAVEPOINT · 실패해도 확정 유지)
      await require('../services/campaignHoldChain.service').pullChainEarlierSafe(client, {
        campaignId: id, endedIds: [appId, ...preCancel.rows.map(r => r.id)], cause: 'admin_confirm', actor: req.admin && req.admin.name });
    }
    await client.query('COMMIT');
    logger.info(`[campaign/confirm] 수동확정 camp=${id} app=${appId} by=${req.admin && req.admin.name}`);
    res.json({ ok: true });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    if (err.code === '23505') return res.status(409).json({ ok: false, error: '동일 리뷰어의 활성 참여와 충돌 — 새로고침 후 재시도하세요.' });
    next(err);
  } finally {
    client.release();
  }
});
_handlers.adminConfirm = lastRouteHandler(router); // Track B 프록시가 이 이름으로 부른다(결정 270)

/* ═══ 127 블로그 승인제 — 승인/반려 (사용자 확정 2026-08-19) ═══
   승인 = blog_pending → 'applied' + expires_at=NOW()+구매기한(기본 24h = BLOG_PURCHASE_TTL_MIN)
     → 그 뒤로는 **기존 홀드 파이프라인 그대로**(카운트·스윕(만료→expired)·확정·late 구제·work-detail).
   반려 = blog_pending → 'blog_rejected' + 사유(필수 — 리뷰어 화면에 그대로 표시) → 즉시 재신청 가능.
   ★ 승인 시점에 정원 재검사(사용자 확정 ① "승인한 사람만 센다" — 대기는 미점유이므로 승인이 소비 시점).
     잠금 계층 = confirm 과 동일(캠페인 행 FOR UPDATE → 신청 행 FOR UPDATE).
   ★ 알림(사용자 확정 ④ 둘 다): 공고 페이지 상태 표시(work-detail reason) + 1:1 문의 자동 메시지
     (csBridge.postAdminNotice — COMMIT 뒤 fail-soft, 통지 실패가 승인/반려를 되돌리지 않는다). */
const BLOG_PURCHASE_TTL_MIN = () => {
  const v = parseInt(process.env.BLOG_PURCHASE_TTL_MIN || '1440', 10);
  return (Number.isFinite(v) && v > 0) ? v : 1440;
};

/** ★ 결정 522 — 승인 안내(1:1 문의함) 끝에 붙일 블로그 가이드 요약. 가이드가 없거나 못 읽으면 빈 글자(= 종전 안내 그대로). 문구 = utils/blogGuide.noticeTextKo 한 곳. */
function _blogGuideNoticeSuffix(camp) {
  try {
    const g = require('../utils/blogGuide');
    const st = g.readStoredGuide(camp && camp.blog_guide);
    const t = st.state === 'ok' ? g.noticeTextKo(st.guide) : '';
    return t ? '\n\n' + t : '';
  } catch (_) { return ''; }
}

async function _notifyBlogDecision(camp, app, text, by) {
  // 1:1 문의 자동 메시지 — 스레드 키는 연결 탭(sheetId||tabName). 무시트 공고도 가상 시트ID 로 성립.
  // ★ 절대 throw 하지 않는다(csBridge 규율). 연결 탭 없는 공고는 통지 생략(스레드 키가 없다).
  try {
    /* ★★ 결정 509 — 공고 행(recruit_campaigns)의 연결 칸 이름은 **linked_sheet_id** 다. 종전 `linked_tab_sheet_id` 는 work_orders 의 칸 이름이라
       공고 행에는 없어서(M6 부터) 이 함수가 늘 일찍 돌아가 **승인·반려 1:1 안내가 한 번도 안 나갔다**(스텁 시험이 없는 칸을 지어 줘서 가려졌다).
       옛 이름은 스텁 호환으로만 남긴다. */
    const sheetId = camp.linked_sheet_id || camp.linked_tab_sheet_id;
    if (!sheetId || !camp.linked_tab_name) return;
    await require('../services/csBridge.service').postAdminNotice({
      sheetId, tabName: camp.linked_tab_name,
      // ★ PR #1998 리뷰(같은 뿌리) — 1:1 방은 로그인 본계정 번호로(타계정 명의로 신청한 건은 owner_phone8). 명의 번호 방은 리뷰어 문의함에 안 보인다.
      reviewerName: app.applicant_name, phone8: app.owner_phone8 || app.phone8, message: text, by,
    });
  } catch (e) { logger.warn(`[campaign/blog-decide] 1:1 통지 실패(무해): ${e.message}`); }
}

// POST /api/campaign/admin/:id/blog-approve {applicationId}
router.post('/admin/:id/blog-approve', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  const { id } = req.params;
  const appId = parseInt(req.body.applicationId, 10);
  if (!appId) return res.status(400).json({ ok: false, error: 'applicationId 필수' });
  /* ★★ 결정 509 — 승인할 때 정하는 구매 날짜(배정일). 필드가 **아예 없거나 비어 있을 때만** 종전 24시간(배포 스큐 안전).
       날짜를 보냈는데 틀렸으면(형식·달력·과거·30일 초과) 24시간으로 접지 않고 거절한다(연결도 열기 전 · 쓰기 0). */
  const pd = blogPurchaseDate.parsePurchaseDate(req.body && req.body.purchaseDate, new Date());
  if (!pd.ok) return res.status(pd.status).json({ ok: false, reason: pd.reason, error: pd.error });
  const purchaseDate = pd.none ? null : pd.date;
  const client = await pool.connect().catch((e) => { next(e); }); if (!client) return;
  try {
    await client.query('BEGIN');
    const { rows: cRows } = await client.query('SELECT * FROM recruit_campaigns WHERE id = $1 FOR UPDATE', [id]);
    if (!cRows.length) { await client.query('ROLLBACK'); return res.status(404).json({ ok: false, error: '캠페인을 찾을 수 없습니다.' }); }
    const camp = cRows[0];
    const { rows: t } = await client.query(
      `SELECT *, to_char(purchase_date, 'YYYY-MM-DD') AS purchase_date_txt FROM campaign_applications WHERE id = $1 AND campaign_id = $2 FOR UPDATE`, [appId, id]);
    if (!t.length) { await client.query('ROLLBACK'); return res.status(404).json({ ok: false, error: '신청을 찾을 수 없습니다.' }); }
    const a = t[0];
    if (a.status === 'applied') { await client.query('ROLLBACK'); return res.json({ ok: true, already: true, expiresAt: a.expires_at, purchaseDate: a.purchase_date_txt || null }); } // 멱등(더블클릭) — 날짜는 바뀌지 않는다(날짜 변경은 따로)
    if (a.status !== 'blog_pending') {
      await client.query('ROLLBACK');
      return res.status(409).json({ ok: false, reason: 'not_pending', status: a.status,
        error: `'${a.status}' 상태는 승인 대상이 아닙니다(승인 대기 건만 승인할 수 있어요).` });
    }
    /* ★ 정원 재검사 — 승인이 정원 소비 시점(사용자 확정 ①). 총원 0 = 무제한.
       사용량 = 제출확정 + 유효홀드(승인분 포함) — fetchCampaignCounts 와 같은 판정 시각 기준. */
    const total = Number(camp.recruit_total) || 0;
    if (total > 0) {
      const { rows: u } = await client.query(
        `SELECT COUNT(*) FILTER (WHERE status='submitted') AS sub,
                COUNT(*) FILTER (WHERE status='applied' AND expires_at > NOW()) AS holds
           FROM campaign_applications WHERE campaign_id = $1`, [id]);
      let used = (Number(u[0].sub) || 0) + (Number(u[0].holds) || 0);
      // ★ 결정 239 — 바로 구매도 쓴 자리다(정원 엔진 셈). 조회 실패는 종전(공고 참여만) — 승인은 담당자 확인 단계.
      try { used = Math.max(used, (await require('../services/quotaFloor.service').campaignUsedFloor(client, id)).total); }
      catch (e) { logger.warn(`[campaign/blog-approve] 바로 구매 집계 실패(공고 참여만) camp=${id}: ${e.message}`); }
      if (used >= total) {
        await client.query('ROLLBACK');
        return res.status(409).json({ ok: false, reason: 'capacity_full', used, total,
          error: `정원이 가득 찼어요(확정+진행 ${used} / 총 ${total}). 총모집을 늘리거나 다른 신청을 정리한 뒤 승인하세요.` });
      }
    }
    /* ★ 옵션 정원 재검사 — 신청이 고른 옵션이 이미 소진됐으면 승인 불가(자리 없는 승인 금지). */
    if (a.option_key) {
      const { rows: opt } = await client.query(
        `SELECT recruit_total FROM campaign_options WHERE campaign_id = $1 AND opt_key = $2 LIMIT 1`, [id, a.option_key]);
      const optTotal = opt.length ? (Number(opt[0].recruit_total) || 0) : 0;
      if (optTotal > 0) {
        const { rows: ou } = await client.query(
          `SELECT COUNT(*) FILTER (WHERE status='submitted') AS sub,
                  COUNT(*) FILTER (WHERE status='applied' AND expires_at > NOW()) AS holds
             FROM campaign_applications WHERE campaign_id = $1 AND option_key = $2`, [id, a.option_key]);
        let optUsed = (Number(ou[0].sub) || 0) + (Number(ou[0].holds) || 0);
        try { optUsed += (await require('../services/quotaFloor.service').optionDirectOrders(client, id)).get(a.option_key) || 0; }
        catch (e) { logger.warn(`[campaign/blog-approve] 상품 바로 구매 집계 실패(공고 참여만) camp=${id}: ${e.message}`); }
        if (optUsed >= optTotal) {
          await client.query('ROLLBACK');
          return res.status(409).json({ ok: false, reason: 'option_full', optionKey: a.option_key,
            error: `선택한 옵션(${a.option_key})의 정원이 가득 찼어요(${optUsed}/${optTotal}).` });
        }
      }
    }
    const ttlMin = BLOG_PURCHASE_TTL_MIN();
    const decidedBy = String((req.admin && req.admin.name) || 'admin').slice(0, 100);
    let up;
    if (purchaseDate) {
      // ★ 결정 509 — 날짜가 있으면 기한 = 배정일 KST 23:59:59, 배정일 칸도 같이. status 는 종전처럼 'applied'(새 상태 없음) — 홀드 소비처·스윕·확정은 expires_at 시각 기준 그대로.
      ({ rows: up } = await client.query(
        `UPDATE campaign_applications
            SET status = 'applied',
                expires_at = $2::timestamptz,
                purchase_date = $4::date,
                decided_at = NOW(), decided_by = $3, reject_reason = NULL
          WHERE id = $1 AND status = 'blog_pending'
          RETURNING expires_at, to_char(purchase_date, 'YYYY-MM-DD') AS purchase_date`,
        [appId, blogPurchaseDate.purchaseDeadline(purchaseDate).toISOString(), decidedBy, purchaseDate]));
    } else {
      ({ rows: up } = await client.query(
        `UPDATE campaign_applications
            SET status = 'applied',
                expires_at = NOW() + make_interval(mins => $2),
                decided_at = NOW(), decided_by = $3, reject_reason = NULL
          WHERE id = $1 AND status = 'blog_pending'
          RETURNING expires_at`, [appId, ttlMin, decidedBy]));
    }
    if (!up.length) { await client.query('ROLLBACK'); return res.status(409).json({ ok: false, error: '상태가 바뀌었어요. 새로고침 후 다시 시도하세요.' }); }
    await client.query('COMMIT');
    logger.info(`[campaign/blog-approve] camp=${id} app=${appId} ${purchaseDate ? 'date=' + purchaseDate : 'ttl=' + ttlMin + 'm'} by=${req.admin && req.admin.name}`);
    const hours = Math.round(ttlMin / 60);
    await _notifyBlogDecision(camp, a,
      (purchaseDate
        ? blogPurchaseDate.approvedNotice(purchaseDate)
        : `블로그체험단 참여가 승인되었어요! 🎉\n공고 페이지에서 ${hours}시간 안에 구매를 진행하고 구매양식을 제출해주세요. 기한이 지나면 자리가 자동 취소됩니다.`)
        + _blogGuideNoticeSuffix(camp),   // ★ 결정 522 — 가이드 칸이 있으면 승인 안내 끝에 요약을 붙인다(없으면 종전 문장 그대로)
      (req.admin && req.admin.name) || 'admin');
    // purchaseDate: 날짜 승인이면 DB 가 확정한 값 · 날짜 없는 승인이면 null(화면이 「서버가 날짜를 받았나」를 확인하는 재료 — 옛 서버는 이 키 자체가 없다)
    res.json({ ok: true, expiresAt: up[0].expires_at, purchaseDate: up[0].purchase_date || null });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    if (err.code === '23505') return res.status(409).json({ ok: false, error: '같은 명의의 활성 참여와 충돌 — 새로고침 후 재시도하세요.' });
    next(err);
  } finally {
    client.release();
  }
});
_handlers.adminBlogApprove = lastRouteHandler(router); // Track B 프록시가 이 이름으로 부른다(결정 270)

// POST /api/campaign/admin/:id/blog-reject {applicationId, reason}
router.post('/admin/:id/blog-reject', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  const { id } = req.params;
  const appId = parseInt(req.body.applicationId, 10);
  const reason = String(req.body.reason || '').trim().slice(0, 500);
  if (!appId) return res.status(400).json({ ok: false, error: 'applicationId 필수' });
  // ★ 사유 필수 — 리뷰어 화면·1:1 문의에 그대로 전달된다(사유 없는 반려는 리뷰어가 고칠 방법을 모른다).
  if (!reason) return res.status(400).json({ ok: false, error: '반려 사유를 입력해주세요(리뷰어에게 그대로 전달됩니다).' });
  const client = await pool.connect().catch((e) => { next(e); }); if (!client) return;
  try {
    await client.query('BEGIN');
    const { rows: cRows } = await client.query('SELECT * FROM recruit_campaigns WHERE id = $1 FOR UPDATE', [id]);
    if (!cRows.length) { await client.query('ROLLBACK'); return res.status(404).json({ ok: false, error: '캠페인을 찾을 수 없습니다.' }); }
    const camp = cRows[0];
    const { rows: t } = await client.query(
      `SELECT * FROM campaign_applications WHERE id = $1 AND campaign_id = $2 FOR UPDATE`, [appId, id]);
    if (!t.length) { await client.query('ROLLBACK'); return res.status(404).json({ ok: false, error: '신청을 찾을 수 없습니다.' }); }
    const a = t[0];
    if (a.status === 'blog_rejected') { await client.query('ROLLBACK'); return res.json({ ok: true, already: true }); } // 멱등
    if (a.status !== 'blog_pending') {
      await client.query('ROLLBACK');
      return res.status(409).json({ ok: false, reason: 'not_pending', status: a.status,
        error: `'${a.status}' 상태는 반려 대상이 아닙니다(승인 대기 건만 반려할 수 있어요).` });
    }
    await client.query(
      `UPDATE campaign_applications
          SET status = 'blog_rejected', reject_reason = $2, decided_at = NOW(), decided_by = $3
        WHERE id = $1 AND status = 'blog_pending'`,
      [appId, reason, String((req.admin && req.admin.name) || 'admin').slice(0, 100)]);
    await client.query('COMMIT');
    logger.info(`[campaign/blog-reject] camp=${id} app=${appId} by=${req.admin && req.admin.name}`);
    await _notifyBlogDecision(camp, a,
      `블로그체험단 참여 신청이 반려되었어요.\n사유: ${reason}\n블로그 주소를 확인한 뒤 공고 페이지에서 바로 다시 신청할 수 있어요.`,
      (req.admin && req.admin.name) || 'admin');
    res.json({ ok: true });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    next(err);
  } finally {
    client.release();
  }
});
_handlers.adminBlogReject = lastRouteHandler(router); // Track B 프록시가 이 이름으로 부른다(결정 270)

/* ═══ 결정 509 — 승인 뒤 창구: 구매 날짜 변경 · 승인 취소 (사용자 확정 2026-12-18) ═══
   · 게이트 = 승인과 같다(원본 adminOrMaster · 워크데스크는 trackb 위임 campaignEditorMiddleware — AE 막다른 길 금지).
   · 잠금 순서 = 승인·반려·확정과 같다(공고 행 → 신청 행). UPDATE 는 「미제출 applied」 조건부 — 구매양식 제출 확정과 경합하면 0행 → 409.
   · 안내(1:1)는 COMMIT 뒤 fail-soft(_notifyBlogDecision) — 안내 실패가 변경·취소를 되돌리지 않는다.
   · 승인 취소 = 기존 리뷰어 취소(`/:id/cancel`)와 **같은 status 'cancelled'**(새 상태 없음) → 자리·정원은 시각 기준 홀드 판정이라 바로 반환된다.
     사유는 승인 반려가 쓰는 reject_reason·decided_* 칸에 쓴다. dismissed_at 은 찍지 않는다(취소 뒤 몰래 산 주문이 관제에서 가려지지 않게 — 기존 취소와 같은 결과). */
// POST /api/campaign/admin/:id/blog-purchase-date {applicationId, purchaseDate}
router.post('/admin/:id/blog-purchase-date', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  const { id } = req.params;
  const appId = parseInt(req.body && req.body.applicationId, 10);
  if (!appId) return res.status(400).json({ ok: false, error: 'applicationId 필수' });
  const pd = blogPurchaseDate.parsePurchaseDate(req.body && req.body.purchaseDate, new Date());
  if (!pd.ok) return res.status(pd.status).json({ ok: false, reason: pd.reason, error: pd.error });
  if (pd.none) return res.status(400).json({ ok: false, reason: 'purchase_date_required', error: '바꿀 구매 날짜를 골라 주세요.' });
  const client = await pool.connect().catch((e) => { next(e); }); if (!client) return;
  try {
    await client.query('BEGIN');
    const { rows: cRows } = await client.query('SELECT * FROM recruit_campaigns WHERE id = $1 FOR UPDATE', [id]);
    if (!cRows.length) { await client.query('ROLLBACK'); return res.status(404).json({ ok: false, error: '캠페인을 찾을 수 없습니다.' }); }
    const camp = cRows[0];
    const { rows: t } = await client.query(
      `SELECT *, to_char(purchase_date, 'YYYY-MM-DD') AS purchase_date_txt FROM campaign_applications WHERE id = $1 AND campaign_id = $2 FOR UPDATE`, [appId, id]);
    if (!t.length) { await client.query('ROLLBACK'); return res.status(404).json({ ok: false, error: '신청을 찾을 수 없습니다.' }); }
    const a = t[0];
    if (a.status === 'submitted' || a.order_submission_id) {
      await client.query('ROLLBACK');
      return res.status(409).json({ ok: false, reason: 'form_submitted', error: '이미 구매양식을 낸 건은 구매 날짜를 바꿀 수 없어요.' });
    }
    if (a.status !== 'applied' || !a.decided_at) {
      await client.query('ROLLBACK');
      return res.status(409).json({ ok: false, reason: 'not_approved', status: a.status, error: '승인된 건만 구매 날짜를 바꿀 수 있어요.' });
    }
    if (!a.purchase_date_txt) {
      await client.query('ROLLBACK');
      return res.status(409).json({ ok: false, reason: 'no_purchase_date', error: '날짜 없이(24시간) 승인된 건은 날짜를 바꿀 수 없어요. 승인을 취소하고 다시 승인해 주세요.' });
    }
    if (a.expires_at && new Date(a.expires_at).getTime() <= Date.now()) {
      await client.query('ROLLBACK');
      return res.status(409).json({ ok: false, reason: 'expired', error: '구매 기한이 이미 지난 건이에요. 다시 신청을 받아 승인해 주세요.' });
    }
    if (a.purchase_date_txt === pd.date) {   // 같은 날짜 = 변경 없음(쓰기 0 · 안내 0)
      await client.query('ROLLBACK');
      return res.json({ ok: true, unchanged: true, purchaseDate: pd.date, expiresAt: a.expires_at });
    }
    const { rows: up } = await client.query(
      `UPDATE campaign_applications
          SET purchase_date = $2::date, expires_at = $3::timestamptz
        WHERE id = $1 AND status = 'applied' AND order_submission_id IS NULL
          AND purchase_date IS NOT NULL AND expires_at > NOW()
        RETURNING expires_at, to_char(purchase_date, 'YYYY-MM-DD') AS purchase_date`,
      [appId, pd.date, blogPurchaseDate.purchaseDeadline(pd.date).toISOString()]);
    if (!up.length) { await client.query('ROLLBACK'); return res.status(409).json({ ok: false, reason: 'state_changed', error: '상태가 바뀌었어요. 새로고침 후 다시 시도하세요.' }); }
    await client.query('COMMIT');
    logger.info(`[campaign/blog-purchase-date] camp=${id} app=${appId} ${a.purchase_date_txt} → ${pd.date} by=${req.admin && req.admin.name}`);
    await _notifyBlogDecision(camp, a, blogPurchaseDate.dateChangedNotice(pd.date), (req.admin && req.admin.name) || 'admin');
    res.json({ ok: true, purchaseDate: up[0].purchase_date, expiresAt: up[0].expires_at });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    next(err);
  } finally {
    client.release();
  }
});
_handlers.adminBlogPurchaseDate = lastRouteHandler(router); // Track B 프록시가 이 이름으로 부른다(결정 270 · 509)

// POST /api/campaign/admin/:id/blog-approval-cancel {applicationId, reason}
router.post('/admin/:id/blog-approval-cancel', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  const { id } = req.params;
  const appId = parseInt(req.body && req.body.applicationId, 10);
  const reason = String((req.body && req.body.reason) || '').trim().slice(0, 500);
  if (!appId) return res.status(400).json({ ok: false, error: 'applicationId 필수' });
  // ★ 사유 필수 — 리뷰어 화면·1:1 문의에 그대로 전달된다(반려와 같은 규칙)
  if (!reason) return res.status(400).json({ ok: false, error: '취소 사유를 입력해주세요(리뷰어에게 그대로 전달됩니다).' });
  const client = await pool.connect().catch((e) => { next(e); }); if (!client) return;
  try {
    await client.query('BEGIN');
    const { rows: cRows } = await client.query('SELECT * FROM recruit_campaigns WHERE id = $1 FOR UPDATE', [id]);
    if (!cRows.length) { await client.query('ROLLBACK'); return res.status(404).json({ ok: false, error: '캠페인을 찾을 수 없습니다.' }); }
    const camp = cRows[0];
    const { rows: t } = await client.query(
      `SELECT *, to_char(purchase_date, 'YYYY-MM-DD') AS purchase_date_txt FROM campaign_applications WHERE id = $1 AND campaign_id = $2 FOR UPDATE`, [appId, id]);
    if (!t.length) { await client.query('ROLLBACK'); return res.status(404).json({ ok: false, error: '신청을 찾을 수 없습니다.' }); }
    const a = t[0];
    if (a.status === 'cancelled' && a.decided_at) { await client.query('ROLLBACK'); return res.json({ ok: true, already: true }); } // 멱등(더블클릭)
    if (a.status === 'submitted' || a.order_submission_id) {
      await client.query('ROLLBACK');
      return res.status(409).json({ ok: false, reason: 'form_submitted', error: '이미 구매양식을 낸 건은 승인을 취소할 수 없어요. 관제의 기존 경로(주문취소)로 처리해 주세요.' });
    }
    if (a.status !== 'applied' || !a.decided_at) {
      await client.query('ROLLBACK');
      return res.status(409).json({ ok: false, reason: 'not_approved', status: a.status, error: '승인된 건만 승인 취소를 할 수 있어요(승인 대기 건은 [반려]로 처리하세요).' });
    }
    const { rows: up } = await client.query(
      `UPDATE campaign_applications
          SET status = 'cancelled', reject_reason = $2, decided_at = NOW(), decided_by = $3
        WHERE id = $1 AND status = 'applied' AND order_submission_id IS NULL
        RETURNING id`,
      [appId, reason, String((req.admin && req.admin.name) || 'admin').slice(0, 100)]);
    if (!up.length) { await client.query('ROLLBACK'); return res.status(409).json({ ok: false, reason: 'state_changed', error: '상태가 바뀌었어요. 새로고침 후 다시 시도하세요.' }); }
    if (a.turn_starts_at) {   // 차례 줄 명의였으면 리뷰어 취소와 같이 뒤 명의를 앞으로(자기 SAVEPOINT — 실패해도 취소는 그대로)
      await require('../services/campaignHoldChain.service').pullChainEarlierSafe(client,
        { campaignId: id, endedIds: [appId], cause: 'cancel', actor: 'admin' });
    }
    await client.query('COMMIT');
    logger.info(`[campaign/blog-approval-cancel] camp=${id} app=${appId} by=${req.admin && req.admin.name}`);
    await _notifyBlogDecision(camp, a, blogPurchaseDate.cancelledNotice(reason), (req.admin && req.admin.name) || 'admin');
    res.json({ ok: true });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    next(err);
  } finally {
    client.release();
  }
});
_handlers.adminBlogApprovalCancel = lastRouteHandler(router); // Track B 프록시가 이 이름으로 부른다(결정 270 · 509)

/* POST /api/campaign/admin/:id/blog-grade {applicationId, grade} — ★ 결정 508 승인 큐의 「블덱스 등급 기록」.
   직원이 블덱스 화면(자체 지수)을 보고 고른 등급 한 줄을 장부(reviewer_blog_grades)에 쌓는다. 승인·반려와 무관(상태 불변).
   · 게이트 = 승인과 같다(원본 adminOrMaster · 워크데스크는 trackb 위임 campaignEditorMiddleware — AE 막다른 길 금지).
   · 블로그 아이디는 **본문이 아니라 그 신청의 blog_url 에서 서버가 뽑는다**(요청 본문 불신). 못 뽑으면 400 no_blog_id(쓰기 0).
   · 등급은 블덱스 15단계 중 하나만(그 밖 400). 외부 사이트는 부르지 않는다. */
router.post('/admin/:id/blog-grade', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const out = await blogGradeSvc.recordBlogGrade(pool, {
      campaignId: req.params.id,
      applicationId: req.body && req.body.applicationId,
      grade: req.body && req.body.grade,
      checkedBy: (req.admin && req.admin.name) || 'admin',
    });
    if (!out.ok) return res.status(out.status).json({ ok: false, ...(out.reason ? { reason: out.reason } : {}), error: out.error });
    logger.info(`[campaign/blog-grade] camp=${req.params.id} app=${req.body.applicationId} blog=${out.blog_id} grade=${out.grade} by=${out.checked_by}`);
    res.json({ ok: true, blog_id: out.blog_id, grade: out.grade, grade_rank: out.grade_rank, checked_at: out.checked_at, checked_by: out.checked_by });
  } catch (err) { next(err); }
});
_handlers.adminBlogGrade = lastRouteHandler(router); // Track B 프록시가 이 이름으로 부른다(결정 270 · 508)

// POST /api/campaign/admin/:id/dismiss {applicationId} — 취소확정(미참여) (admin/master)
//   만료·취소된 참여를 관리자가 "미참여로 취소 확정" → dismissed_at 기록.
//   이후 관제 수동확정 버튼·지각(late) 빨간 배지·만료 집계에서 제외돼 "다시 알림이 뜨지 않는다".
//   ★ 이미 자리를 반환한 종료 상태(expired/cancelled)에만 붙는 마커라 quota/유효홀드 불변.
//     order_submissions·시트는 건드리지 않는다(주문 취소는 별도 [주문취소] 경로).
//   잠금 계층은 confirm과 동일: 캠페인 행 FOR UPDATE → 신청 행 FOR UPDATE(동일행 confirm↔dismiss 직렬화).
router.post('/admin/:id/dismiss', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  const { id } = req.params;
  const appId = parseInt(req.body.applicationId, 10);
  if (!appId) return res.status(400).json({ ok: false, error: 'applicationId 필수' });
  const client = await pool.connect().catch((e) => { next(e); }); if (!client) return;
  try {
    await client.query('BEGIN');
    const { rows: cRows } = await client.query('SELECT id, participation_mode FROM recruit_campaigns WHERE id = $1 FOR UPDATE', [id]);
    if (!cRows.length) { await client.query('ROLLBACK'); return res.status(404).json({ ok: false, error: '캠페인을 찾을 수 없습니다.' }); }
    if (!cRows[0].participation_mode) { await client.query('ROLLBACK'); return res.status(400).json({ ok: false, error: '참여형 공고가 아닙니다.' }); }
    const { rows: t } = await client.query(
      `SELECT id, status, dismissed_at FROM campaign_applications WHERE id = $1 AND campaign_id = $2 FOR UPDATE`, [appId, id]);
    if (!t.length) { await client.query('ROLLBACK'); return res.status(404).json({ ok: false, error: '신청을 찾을 수 없습니다.' }); }
    const a = t[0];
    if (a.dismissed_at) { await client.query('ROLLBACK'); return res.json({ ok: true, already: true }); } // 멱등
    if (a.status === 'submitted') {
      await client.query('ROLLBACK');
      return res.status(400).json({ ok: false, error: '이미 제출확정된 참여입니다(취소는 [주문취소]로 처리하세요).' });
    }
    if (!['expired', 'cancelled'].includes(a.status)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ ok: false, error: `'${a.status}' 상태는 취소확정 대상이 아닙니다(만료·취소 건만).` });
    }
    // status='cancelled'로 통일 + dismissed_at 기록. quota/유효홀드 불변(종료 상태 마커).
    await client.query(
      `UPDATE campaign_applications SET status = 'cancelled', dismissed_at = NOW(), dismissed_by = 'admin'
        WHERE id = $1`, [appId]);
    await client.query('COMMIT');
    logger.info(`[campaign/dismiss] 취소확정 camp=${id} app=${appId} by=${req.admin && req.admin.name}`);
    res.json({ ok: true });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    next(err);
  } finally {
    client.release();
  }
});
_handlers.adminDismiss = lastRouteHandler(router); // Track B 프록시가 이 이름으로 부른다(결정 270)

// ═══════════════════════════════════════════════════════════
// 내부: 시트 행 자동 추가
// ═══════════════════════════════════════════════════════════

/**
 * 캠페인 참여 시 연결된 시트 탭에 행 추가
 * 헤더를 읽어서 매핑 후 appendSheet 사용
 */
async function _addApplicationToSheet(campaign, applicant) {
  const { linked_sheet_id, linked_tab_name, linked_tab_gid } = campaign;
  if (!linked_sheet_id || !linked_tab_name) return;

  /* 이관된 작업(무시트)은 시트에 쓰지 않고 작업표에 넣는다 — 그 시트는 아무도 읽지 않으므로
     여기서 append 하면 참여자가 명단에서 통째로 사라진다. 실패는 throw 로 드러난다
     (호출부가 catch 해 sheet_row_added 를 안 세우고 로그를 남긴다). */
  const _sl = await require('../services/sheetlessApplicant.service')
    .addApplicantRow({ sheetId: linked_sheet_id, tabName: linked_tab_name, applicant });
  if (_sl && _sl.handled) return;

  const opts = linked_tab_gid ? { gid: linked_tab_gid } : {};
  const escapedTab = linked_tab_name.replace(/'/g, "''");

  // 상위 50행 읽어서 헤더 탐색
  const allRows = await readSheet(linked_sheet_id, `'${escapedTab}'!A1:ZZ50`, opts);
  if (!allRows || allRows.length === 0) {
    throw new Error('시트 데이터를 읽을 수 없습니다.');
  }

  // 헤더 행 감지 — 키워드 표도 utils/applicantColumns 단일 출처(사본을 두면 두 경로가 다른 줄을 헤더로 본다).
  const { isApplicantHeaderRow } = require('../utils/applicantColumns');
  let headerRow = null;
  let headerRowIdx = -1;
  for (let i = 0; i < Math.min(allRows.length, 50); i++) {
    const cells = (allRows[i] || []).map(c => String(c || '').trim());
    if (isApplicantHeaderRow(cells)) { headerRow = cells; headerRowIdx = i; break; }
  }

  if (!headerRow) {
    throw new Error('시트에서 헤더 행을 감지할 수 없습니다.');
  }

  // 헤더 매핑: 이름/연락처/인애드명 컬럼 찾기
  // 열 판정은 utils/applicantColumns 단일 출처 — 무시트 경로와 **같은 별칭·같은 매칭**이라야
  // "시트 작업은 연락처가 들어가는데 이관된 작업은 빈칸"처럼 갈리지 않는다.
  const _ac = require('../utils/applicantColumns').resolveApplicantColumns(headerRow);
  const nameColIdx = _ac.name;
  const phoneColIdx = _ac.phone;
  const inadColIdx = _ac.inad;
  const numColIdx = _ac.num;

  if (nameColIdx < 0) {
    throw new Error('시트에서 이름 컬럼을 찾을 수 없습니다.');
  }

  // 현재 데이터 행 수 파악 (번호 자동 부여용)
  const dataRows = allRows.slice(headerRowIdx + 1);
  const nextNum = dataRows.length + 1;

  // 새 행 구성 (헤더 길이만큼 빈 셀로 채운 후 매핑)
  const newRow = new Array(headerRow.length).fill('');
  
  if (numColIdx >= 0) newRow[numColIdx] = nextNum;
  newRow[nameColIdx] = applicant.name;
  if (phoneColIdx >= 0 && applicant.phone) newRow[phoneColIdx] = applicant.phone;
  if (inadColIdx >= 0 && applicant.inad) newRow[inadColIdx] = applicant.inad;

  // appendSheet로 행 추가
  await appendSheet(
    linked_sheet_id,
    `'${escapedTab}'!A1`,
    [newRow],
    opts
  );

  logger.info(`[campaign/sheet] 행 추가 완료: ${linked_tab_name} - ${applicant.name} (행 ${headerRowIdx + 1 + nextNum})`);
}

// 공고 목록 5초 캐시 비우기 — 다른 기능이 정원을 바꾼 직후 화면이 옛 숫자를 다시 그리지 않게(어제 부족 인원 팝업 — 코덱스 리뷰)
router.invalidateListCache = function () { _listCache = { at: 0, rows: null, countsMap: null, feeMap: null }; };

_handlers.adminList = _adminCampaignList;
_handlers.detail = getCampaignDetail;
// ★ 이름을 빼거나 바꾸면 trackB 가 기동 시 바로 실패한다(fail-closed) — 옛 공개 경로를 지워도 Track B 는 그대로다.
router.handlers = Object.freeze(_handlers);


/** 결정 500 — 공고를 만든 직후, 원본 오더(source_work_order_id)의 「타 공고 참여자 투입금지설정」을 이 공고의 참여 불가에 맞춘다.
 *  fail-soft(공고는 만들어진다) — 실패하면 경고 문구를 돌려줘 화면이 알리고, 공고의 [타 공고 참여자 투입금지설정] 창 [오더 기준으로 다시 맞추기]로 다시 할 수 있다. */
async function _applyOrderExclusionOnCreate(campaignId, sourceWorkOrderId) {
  try {
    const out = await require('../services/orderExclusion.service').reconcileNewCampaign(campaignId, sourceWorkOrderId);
    if (out && out.unresolved && out.unresolved.length) {
      logger.info(`[campaign/create] 투입금지 오더 ${out.unresolved.length}건은 아직 공고가 없어 차단할 참여자가 없습니다`);
    }
    return null;
  } catch (e) {
    logger.warn('[campaign/create] 오더 투입금지 자동 설정 실패: ' + e.message);
    return '이전 오더 참여자 투입금지를 자동으로 걸지 못했습니다 — 공고의 [타 공고 참여자 투입금지설정] 창에서 [오더 기준으로 다시 맞추기]를 눌러 주세요';
  }
}

module.exports = router;
