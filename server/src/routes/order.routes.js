const express = require('express');
const router = express.Router();
// Track B(trackB.routes.js)가 경로 문자열 대신 이름으로 부르는 핸들러 모음 — 맨 아래 router.handlers 로 내보낸다(결정 270).
const { lastRouteHandler } = require('../utils/routeHandlers');
const _handlers = {};
const crypto = require('crypto');
const {
  SourceContractError,
  normalizeReviewOrderSourceContract,
  sourceWorkLineageMatches,
} = require('../services/reviewOrderSourceContract.service');
const {
  LEGACY_WORKBOARD_SCHEMA_VERSION,
  WorkboardSchemaError,
  assertSupportedWorkboardSchemaVersion,
  isAutomatedWorkboardEnabled,
} = require('../services/workboardSchema.service');
const {
  ProductOptionsError,
  normalizeProductOptionsJson,
  rawHasQtyTiers,
} = require('../services/productOptions.service');
const { rawHasDualChannels } = require('../utils/dualChannel');
const dualRuntime = require('../services/dualChannelRuntime.service');
const dualSettings = require('../services/dualChannelSettings.service');
// 서버가 검증한 결과만 보관한다. HTTP 본문의 같은 이름 필드는 신뢰하지 않는다.
const normalizedProductOptions = new WeakMap();
function _normalizeRequestProductOptions(body, options = {}) {
  const result = normalizeProductOptionsJson(body.product_options_json, { ...options, allowDualChannels: dualRuntime.isDualChannelReady('settings') });
  if (rawHasDualChannels(result.json)) {
    try { dualSettings.normalizeSettings(result.json, body); }
    catch (err) { const wrapped = new ProductOptionsError(err.message); wrapped.code = err.code || wrapped.code; throw wrapped; }
  }
  return result;
}
function _prepareDualEditProductOptions(current, body) {
  if (!rawHasDualChannels(current.product_options_json) && !rawHasDualChannels(body.product_options_json)) return;
  try {
    if (!rawHasDualChannels(current.product_options_json)) {
      dualRuntime.assertDualChannelReady('settings');
      const err = new Error('동시진행은 새 전용 작업으로 만들어 주세요.'); err.code = 'new_dual_work_required'; throw err;
    }
    const raw = body.product_options_json === undefined ? current.product_options_json : body.product_options_json;
    const normalized = dualSettings.preserveSettings(current.product_options_json, raw, { ...current, ...body });
    if (body.product_options_json !== undefined) {
      body.product_options_json = normalized.json;
      normalizedProductOptions.set(body, normalized.json);
    }
  } catch (err) { const wrapped = new ProductOptionsError(err.message); wrapped.code = err.code || wrapped.code; throw wrapped; }
}
const jwt = require('jsonwebtoken');
const pool = require('../db/pool');
const { authMiddleware, adminOrMasterMiddleware, isTrustedLoginToken } = require('../middleware/auth.middleware');
const drive = require('../services/drive.service');
const imageAllowlist = require('../services/imageAllowlist.service');
const { getSpreadsheetMeta } = require('../services/sheets.service');
const { buildOneSheet } = require('../services/indexBuilder.service');
const { mirrorOneSheet } = require('../services/rawMirror.service');
const sse = require('../utils/sse');
const { logger } = require('../utils/logger');
const { fetchThumbFromUrl } = require('../utils/thumbFetch');
const { mapWorkManager, pickWorkManager, isUndecidedWorkManager, isExactUndecidedWorkManager } = require('../utils/workManager');
const { LEGACY_DELIVERY_VALUES, normalizeReviewType } = require('../utils/reviewType');
const { normalizeReviewTypeMix } = require('../utils/reviewTypeMix');
const { deliveryBaseType, parseDeliveryType, canonicalDeliveryValue, isCourierProxyDelivery } = require('../utils/deliveryType');
const { normalizeDeliveryTypeMix } = require('../utils/deliveryTypeMix');
const { normalizeDeliveryReviewFeeMix, validateDeliveryReviewFeeMix } = require('../utils/deliveryReviewFee');
const orderExclusion = require('../services/orderExclusion.service');   // 500 — 타 공고 참여자 투입금지설정
const startDayChoice = require('../services/startDayChoice.service');   // 531 보강 4 — 쉬는 날인 시작일에도 모집할지
const { workKindForStore, isWorkKindReady, workKindNotReadyBody } = require('../utils/workKind');   // 099 — 체험단 종류(리뷰/블로그) · 결정 404 아직 준비 안 된 종류 거절
// 양방향 동기화(결정 275) — 칸 목록·스위치·공유 저장 단일 출처
const { SHARED_FIELDS } = require('../utils/sharedFields');
const { readBidirSwitch } = require('../utils/bidirSwitch');
const { applySharedPatch } = require('../services/sharedPatch.service');
const { assertWorkOrderQuota, syncWorkOrderRecruitTotal } = require('../services/linkedRecruitQuota.service');
const { projectIntranetAdvertiser, ensureTabOwnership, ADVERTISER_NAME_CONFLICT } = require('../services/advertiserProjection.service');
const { ensureSettlementLinkForWorkOrder } = require('../services/settlementAutoLink.service');
const paybackLedgerFeed = require('../services/paybackLedgerFeed.service');

// ═══════════════════════════════════════════════════════════
// 작업 오더(work_orders) — AE 제출 → 관리자 인박스 → 상태머신
// ═══════════════════════════════════════════════════════════

function _genOrderId() {
  return 'wo_' + crypto.randomBytes(6).toString('hex');
}

// 열쇠 비교는 공용 util 한 곳(결정 525 — 포토 인트라넷 입구와 같은 함수 · 동작 불변)
const _intakeKeyMatches = require('../utils/intakeKey').intakeKeyMatches;

// 상태 전이 단일 소스 (서버에서만 검증)
const ORDER_TRANSITIONS = {
  submitted:      ['reviewing', 'rejected', 'revision'],
  reviewing:      ['rejected', 'revision'],
  // 과거에 저장된 채팅방대기 오더는 보완·반려 또는 접수완료로만 정리한다.
  // 신규 오더를 이 상태로 보내는 경로는 제공하지 않는다.
  await_chatroom: ['reviewing', 'rejected', 'revision'],
  published:      ['done'],            // MVP: done 으로만 진행 (역행 없음)
  done:           [],                   // 종착
  rejected:       ['reviewing'],        // 반려 후 재검토
  revision:       ['submitted', 'reviewing'], // AE 보완 후 재제출
};

// 인트라넷 intake 수정 가능 필드 (status/created_by/processed_by/admin_memo 등 내부 상태는 제외)
// updated_by / updated_by_name 은 감사용으로 별도 처리(컨텐츠 수정으로 카운트하지 않음).
const INTAKE_EDITABLE_FIELDS = [
  'title', 'start_date', 'manager_name', 'product_option', 'product_options_json',
  'pay_amount', 'review_fee', 'daily_count', 'daily_count_text', 'product_distribution_mode', 'purchase_channel', 'purchase_time',
  'inflow_keyword', 'inflow_type', 'inflow_guide',
  'delivery_type', 'courier_proxy',
  'delivery_type_mix', 'recall_courier', 'recall_product',   // 135 — 회수·혼합 부속정보(가산적: 미전송이면 문장 파싱 폴백)
  'delivery_review_fee_mix',   // 240 — 혼합 배송 유형별 리뷰비(접수·공고 프리필용 · 미전송이면 건드리지 않는다)
  'review_type', 'review_type_mix', 'recruit_count',
  'review_guide', 'special_notes', 'product_url', 'work_sheet_url', 'goods_cost_type',
  'work_manager',   // 작업담당(박세희/박은비/랜덤) — 065
  'sales_id', 'contract_number', 'quote_id',   // 인트라넷 계약건 — 088
  'guide_images',   // 첨부 이미지 URL 배열(JSON) — 090 · 칸=칸 매핑 2단계
  'thumbnail_url',  // 모집공고 썸네일 — 163(표·정원과 무관해 접수 뒤에도 고칠 수 있다)
  // ★ 097(탈 구글시트 W2-b): 진행 일정 신호 — 시트 구매일자를 손으로 적던 규칙을 오더가 말해준다.
  //   미전송(구버전 인트라넷) = NULL = 종전 동작(계획 계산 기본값 + 미리보기에서 지정).
  'skip_weekends', 'holidays',
  // ★ 099: 체험단 종류(리뷰/블로그). 미전송·빈 값 = 리뷰체험단(기존 동작).
  'work_kind',
];
const INTAKE_INT_FIELDS = new Set(['pay_amount', 'review_fee', 'daily_count', 'recruit_count']);

// ── 테이블 자동 생성 (마이그레이션 실패 시 안전장치) ──
let _tableChecked = false;
async function _ensureTables() {
  if (_tableChecked) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS work_orders (
        id              TEXT PRIMARY KEY,
        title           TEXT NOT NULL,
        start_date      DATE,
        product_option  TEXT DEFAULT '',
        pay_amount      INTEGER DEFAULT 0,
        review_fee      INTEGER DEFAULT 0,
        daily_count     INTEGER DEFAULT 0,
        product_distribution_mode TEXT NOT NULL DEFAULT 'balanced',
        purchase_time   TEXT DEFAULT '',
        inflow_keyword  TEXT DEFAULT '',
        inflow_type     TEXT DEFAULT '',
        inflow_guide    TEXT DEFAULT '',
        daily_count_text     TEXT DEFAULT '',
        product_options_json TEXT DEFAULT '',
        delivery_type   TEXT DEFAULT '',
        courier_proxy   BOOLEAN DEFAULT FALSE,
        review_type     TEXT DEFAULT '',
        review_type_mix JSONB NOT NULL DEFAULT '[]'::jsonb,
        recruit_count   INTEGER DEFAULT 0,
        review_guide    TEXT DEFAULT '',
        special_notes   TEXT DEFAULT '',
        product_url     TEXT DEFAULT '',
        work_sheet_url  TEXT DEFAULT '',
        goods_cost_type TEXT DEFAULT '',
        chat_room_url   TEXT DEFAULT '',
        status          TEXT NOT NULL DEFAULT 'submitted'
                        CHECK (status IN ('submitted','reviewing','await_chatroom','published','done','rejected','revision')),
        created_by      TEXT NOT NULL DEFAULT '',
        admin_memo      TEXT DEFAULT '',
        memo_log        TEXT DEFAULT '',
        processed_by    TEXT DEFAULT '',
        linked_campaign_id TEXT DEFAULT '',
        created_at      TIMESTAMPTZ DEFAULT NOW(),
        updated_at      TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    // 기존 테이블에 신규 컬럼 보강 (유입방식/유입가이드/일일건수 범위/옵션 JSON)
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS inflow_type          TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS inflow_guide         TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS daily_count_text     TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS product_distribution_mode TEXT NOT NULL DEFAULT 'balanced'`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS product_options_json TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS review_fee INTEGER DEFAULT 0`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS review_type_mix JSONB NOT NULL DEFAULT '[]'::jsonb`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS memo_log             TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS deleted_at           TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS deleted_by           TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS deleted_by_name      TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS manager_name         TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS updated_by           TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS updated_by_name      TEXT DEFAULT ''`);
    // 033: 접수 시 등록된 캠페인 탭 연결(역추적·멱등)
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS linked_tab_sheet_id  TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS linked_tab_name      TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS linked_tab_gid       TEXT DEFAULT ''`);
    // 065: 작업담당(박세희/박은비/랜덤) — 리뷰웹 담당자(만두/망고) 자동 선택의 원천
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS work_manager         TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS purchase_channel      TEXT DEFAULT ''`);
    // 099: 체험단 종류(리뷰/블로그) — 빈 값 = 리뷰체험단(기존 동작). 마이그레이션 안전망.
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS work_kind            TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS source_review_order_id TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS source_revision        INTEGER DEFAULT 0`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS workboard_schema_version SMALLINT NOT NULL DEFAULT 1 CHECK (workboard_schema_version IN (1, 2))`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS work_series_id TEXT NOT NULL DEFAULT ''`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS work_round INTEGER NOT NULL DEFAULT 1 CHECK (work_round >= 1)`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS intake_idempotency_key TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS intranet_advertiser_id TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS intranet_advertiser_name TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS intranet_advertiser_contact TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS intranet_advertiser_business_number TEXT DEFAULT ''`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_work_orders_source_review_order
      ON work_orders(source_review_order_id) WHERE source_review_order_id <> ''`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_work_orders_intake_idempotency_key
      ON work_orders(intake_idempotency_key) WHERE intake_idempotency_key <> ''`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_work_orders_intranet_advertiser_id
      ON work_orders(intranet_advertiser_id) WHERE intranet_advertiser_id <> ''`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_work_orders_status     ON work_orders(status)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_work_orders_created_by ON work_orders(created_by)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_work_orders_created_at ON work_orders(created_at DESC)`);
    _tableChecked = true;
  } catch (e) {
    if (e.message.includes('already exists')) {
      _tableChecked = true;
    } else {
      logger.error('[order] 테이블 생성 실패:', e.message);
    }
  }
}

// 빈 문자열/undefined → null (DATE 캐스팅 에러 방지)
function _dateOrNull(v) {
  return (v && String(v).trim()) ? v : null;
}

// INTEGER 컬럼용: 숫자/숫자문자열 → 정수, 파싱 실패 시 0 ("20" → 20, "3~7" → 3, "" → 0)
function _intOrZero(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : 0;
}

// 상품·옵션 행 순서: 새 기본값은 균등 순환, 명시한 순차 진행만 sequential로 보관한다.
function _productDistributionMode(v) {
  return String(v == null ? '' : v).trim().toLowerCase() === 'sequential' ? 'sequential' : 'balanced';
}

// guide_images(090 · 칸=칸 매핑 2단계): 첨부 이미지 URL 배열 → 정규화된 JSON 문자열.
// 배열/JSON 문자열 어느 쪽이 와도 받아주되, http(s) URL 만 · 최대 8장 · 항목 600자 컷 —
// <img src>로 그대로 나가는 값이라 자유 문자열을 저장하지 않는다. 실패·빈 값은 ''(종전 동작).
function _guideImagesJson(v) {
  try {
    const parsed = (typeof v === 'string' && v.trim()) ? JSON.parse(v) : v;
    const clean = arr => (Array.isArray(arr) ? arr : [])
      .filter(u => typeof u === 'string' && /^https?:\/\//i.test(u.trim()))
      .map(u => u.trim().slice(0, 600))
      .slice(0, 8);
    // Legacy array = inflow images. New object keeps each guide section independent.
    if (Array.isArray(parsed)) { const urls = clean(parsed); return urls.length ? JSON.stringify(urls) : ''; }
    if (!parsed || typeof parsed !== 'object') return '';
    const grouped = Object.fromEntries(['inflow', 'review', 'notes'].map(k => [k, clean(parsed[k])]).filter(([, urls]) => urls.length));
    return Object.keys(grouped).length ? JSON.stringify(grouped) : '';
  } catch (_) { return ''; }
}

/* ★ 097: "안 보냄"(NULL) 과 "끔"(false) 을 구분한다 — 구버전 인트라넷이 값을 안 실어 보낼 때
   `false` 로 접으면 **주말 제외가 조용히 꺼져** 토·일에도 구매일이 잡힌다. */
function _boolOrNull(v) {
  if (v === true || v === 'true') return true;
  if (v === false || v === 'false') return false;
  return null;
}

// 혼합 리뷰 수량은 작업오더 원장에서도 구조화해 보존한다. 단일 타입이면 빈 배열로 정리해
// 이전 혼합 공고의 잔여 구성이 다음 공고로 번지는 일을 막는다.
function _reviewTypeMixJson(raw, reviewType) {
  if (normalizeReviewType(reviewType) !== 'mixed') return '[]';
  const state = normalizeReviewTypeMix(raw);
  return JSON.stringify(state.error ? [] : (state.mix || []));
}

function _isTrue(v) {
  return v === true || /^(true|t|y|yes|1|예)$/i.test(String(v == null ? '' : v));
}

function _isCourierProxyDeliveryType(v) {
  return isCourierProxyDelivery(v);   // 판정 단일 출처 = utils/deliveryType (사본 금지)
}

// 배송유형이 택배발송대행이면 courier_proxy는 파생값이다. 이전의 별도 boolean을
// 받은 경우에도 한 가지 배송유형으로 정규화해 작업표·모집공고가 엇갈리지 않게 한다.
function _canonicalDeliveryType(deliveryType, courierProxy) {
  const raw = String(deliveryType == null ? '' : deliveryType).trim();
  if (_isCourierProxyDeliveryType(raw) || _isTrue(courierProxy)) return '택배발송대행';
  /* ★★ 회수·혼합은 **부속정보가 붙은 문장**으로 온다 — 기본형만 남기면 회수택배사·혼합 건수가
     그 자리에서 증발한다. canonicalDeliveryValue 는 부속이 있으면 원문을 보존하고,
     맨 토큰만 표준형으로 접는다(빈택배→빈박스·회수건→회수). 판정 불가값은 원문 통과(종전 계약). */
  return canonicalDeliveryValue(raw);
}

/* ── 회수·혼합 부속정보 파생 ────────────────────────────────────────────
   ★ 우선순위 = 인트라넷 구조화 필드 → **문장 파싱 폴백**(구조화 전송 이전 오더 구제).
   ★ 배송유형이 그 종류가 아니면 빈 값으로 정리한다 — 이전 오더의 잔여 구성이 다음 오더로
     번지지 않게(_reviewTypeMixJson 의 '단일 타입이면 빈 배열' 규율과 같다). */
function _deliveryMixJson(b, deliveryType) {
  if (deliveryBaseType(deliveryType) !== '혼합') return '[]';
  const st = normalizeDeliveryTypeMix(b && b.delivery_type_mix);
  if (st.provided && !st.error && Array.isArray(st.mix) && st.mix.length) return JSON.stringify(st.mix);
  const fb = normalizeDeliveryTypeMix(parseDeliveryType(deliveryType).mix ?? undefined);
  return JSON.stringify((!fb.error && fb.mix) || []);
}

function _recallFields(b, deliveryType) {
  if (deliveryBaseType(deliveryType) !== '회수') return { courier: '', product: '' };
  const parsed = parseDeliveryType(deliveryType);
  const pick = (v, fb) => String(v == null || v === '' ? (fb || '') : v).trim().slice(0, 120);
  return {
    courier: pick(b && b.recall_courier, parsed.recall && parsed.recall.courier),
    product: pick(b && b.recall_product, parsed.recall && parsed.recall.product),
  };
}

/* ── 혼합 배송 유형별 리뷰비(240) ───────────────────────────────────────
   ★★ 이 칸은 **접수 때 한 번 받아 공고 폼에 미리 채우는 재료**다. 공고가 만들어진 뒤의 정본은 공고(`recruit_campaigns.delivery_review_fee_mix`)이고,
     입금관리는 공고·참여 시점 스냅숏만 읽는다. 그래서 양방향 공유 칸(`sharedFields`)에 넣지 않는다 —
     넣으면 인트라넷에서 금액을 고치는 순간 진행 중인 공고 금액이 바뀌어 이미 참여한 분의 입금액 고정 문제를 새로 만든다
     (유형별 리뷰비 공고는 한 칸 리뷰비 변경도 이미 거절한다: `campaignFeeChange.feeChangeBlockReason`).
   ★ 판정·정규화는 `utils/deliveryReviewFee` 단일 출처(사본 0). 혼합이 아니면 빈 배열 — 옛 값이 다음 오더로 번지지 않게. */
function _deliveryFeeMixState(b) {
  return normalizeDeliveryReviewFeeMix(b ? b.delivery_review_fee_mix : undefined);
}
/** 보냈는데 쓸 수 없는 값(혼합인데 두 금액이 안 맞음 등)이면 사람이 읽는 문구, 아니면 null. 미전송은 통과(옛 인트라넷). */
function _deliveryFeeMixError(b, deliveryType) {
  const base = deliveryBaseType(deliveryType);
  if (base !== '혼합') return null;
  const st = _deliveryFeeMixState(b);
  if (!st.provided) return null;
  return validateDeliveryReviewFeeMix(base, st, { requireWhenMixed: true });
}
/** 새 오더 저장값(JSON 글자). 혼합이 아니거나 안 보냈으면 '[]'. */
function _deliveryFeeMixJson(b, deliveryType) {
  if (deliveryBaseType(deliveryType) !== '혼합') return '[]';
  const st = _deliveryFeeMixState(b);
  return JSON.stringify(st.provided && !st.error && st.mix ? st.mix : []);
}
/** 수정 저장값 — null = 유지(혼합인데 안 보냈다). 혼합이 아니면 '[]' 로 비운다. */
function _deliveryFeeMixParam(b, deliveryType) {
  if (deliveryBaseType(deliveryType) !== '혼합') return '[]';
  const st = _deliveryFeeMixState(b);
  return st.provided && !st.error && st.mix ? JSON.stringify(st.mix) : null;
}

function _courierProxyFromDelivery(deliveryType, courierProxy) {
  return _isCourierProxyDeliveryType(deliveryType) || _isTrue(courierProxy);
}

/* ★ 휴무일 = 'YYYY-MM-DD' 배열(JSON). 형식이 맞는 값만 받는다 — 잘못된 값 하나로 날짜 분배가
   통째로 깨지는 것보다 그 날짜만 무시하는 쪽이 낫다(worktablePlan 의 holidays 규율과 같다). */
function _holidaysJson(v) {
  try {
    const arr = Array.isArray(v) ? v : ((typeof v === 'string' && v.trim()) ? JSON.parse(v) : []);
    if (!Array.isArray(arr)) return null;
    const clean = [...new Set(arr
      .map(d => String(d == null ? '' : d).trim())
      .filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort().slice(0, 120);
    return clean.length ? JSON.stringify(clean) : null;
  } catch (_) { return null; }
}

/**
 * 요청 본문에서 **상품 구성 원문**을 읽는 단일 출처.
 *
 * ★★ 전체 저장(`_insertWorkOrder`)과 부분 수정(`_intakeSourceRevisionHandler`)이 **이 함수 하나**를 쓴다 —
 *    한쪽만 폴백을 가지면 "같은 본문인데 경로마다 다른 값으로 비교되는" 자리가 생긴다.
 *    `normalizedProductOptions`는 두 경로 모두 핸들러 앞단에서 채우는 서버 전용 **정규화 결과**이고,
 *    나머지 두 갈래는 리뷰웹 내부 호출부(정규화를 거치지 않는 자리)를 위한 폴백이다.
 * ★ 값이 없으면 `''`(빈 원문) — `undefined`(모름)와 구분된다. 빈 원문끼리는 정상적으로 "같다"로 비교된다.
 */
/**
 * ★★ 영수증리뷰 모집 인원 = 영수증 장수(결정 420 사용자 확정 Q2 · 2026-11-25) — 저장 입구 4곳(새 오더 · 원본 수정 · 옛 수정 경로 ·
 *   관리자 수정)이 **저장·잠금 비교 전에** 부른다. 판정 = `receiptPool.receiptRecruitFollow` 단일 출처.
 *   상품 원본을 보냈으면 그 원본으로, 총모집만 보냈으면 저장된 원본(cur)의 장수로 맞춘다. 영수증 오더가 아니거나 맞출 근거가
 *   없으면(영수증 없음 등) 아무것도 바꾸지 않는다(계약 판정이 막는다 · fail-closed). 요청한 수와 달랐으면 서버 기록에만 남긴다.
 */
function _followReceiptRecruit(b, cur = null) {
  if (!b) return;
  const kind = b.work_kind !== undefined ? b.work_kind : (cur ? cur.work_kind : undefined);
  const sent = b.product_options_json !== undefined;
  if (!sent && (b.recruit_count === undefined || !cur)) return;
  const r = require('../utils/receiptPool').receiptRecruitFollow(kind, sent ? _requestOptionsJson(b) : cur.product_options_json);
  if (!r.applied) return;
  if (sent) {
    if (normalizedProductOptions.has(b)) normalizedProductOptions.set(b, r.json);
    b.product_options_json = r.json;
  }
  if (String(b.recruit_count) !== String(r.count) || String(r.requested.baseCount) !== String(r.count)) {
    logger.info(`[order] 영수증리뷰 모집 인원 = 영수증 장수 ${r.count} (요청 총모집 ${b.recruit_count === undefined ? '-' : b.recruit_count} · 상품 인원 ${r.requested.baseCount == null ? '-' : r.requested.baseCount}) wo=${(cur && cur.id) || '(새 오더)'}`);
  }
  b.recruit_count = r.count;
}

function _requestOptionsJson(b) {
  const o = b || {};
  if (normalizedProductOptions.has(o)) return normalizedProductOptions.get(o);
  if (typeof o.product_options_json === 'string') return o.product_options_json;
  return o.product_options_json ? JSON.stringify(o.product_options_json) : '';
}

// 작업 오더 INSERT 공통 (intake/submit 공유, created_by 만 호출부에서 주입)
async function _insertWorkOrder(b, createdBy, sourceContract) {
  const source = sourceContract || {
    sourceReviewOrderId: '', sourceRevision: 0, workboardSchemaVersion: LEGACY_WORKBOARD_SCHEMA_VERSION, idempotencyKey: '', intranetAdvertiserId: '',
    intranetAdvertiserName: '', intranetAdvertiserContact: '', intranetAdvertiserBusinessNumber: '', workSeriesId: '', workRound: 1,
  };
  const optionsJson = _requestOptionsJson(b);
  const deliveryType = _canonicalDeliveryType(b.delivery_type, b.courier_proxy);
  const courierProxy = _courierProxyFromDelivery(deliveryType, b.courier_proxy);
  const { rows } = await pool.query(
    `INSERT INTO work_orders
      (id, title, start_date, product_option, product_options_json, pay_amount, review_fee, daily_count, daily_count_text, product_distribution_mode,
       purchase_channel, purchase_time, inflow_keyword, inflow_type, inflow_guide, guide_images, delivery_type, courier_proxy,
       review_type, review_type_mix, recruit_count, review_guide, special_notes,
       product_url, work_sheet_url, goods_cost_type, manager_name, work_manager,
       sales_id, contract_number, quote_id, skip_weekends, holidays,
       source_review_order_id, source_revision, workboard_schema_version, intake_idempotency_key, intranet_advertiser_id,
       intranet_advertiser_name, intranet_advertiser_contact, intranet_advertiser_business_number,
       status, created_by, work_kind, delivery_type_mix, recall_courier, recall_product,
       work_series_id, work_round, thumbnail_url, required_delivery_memo,
       shipping_fee_type, shipping_fee, agreed_coupon, delivery_review_fee_mix)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,'submitted',$42,$43,$44,$45,$46,$47,$48,$49,$50,$51,$52,$53,$54)
     RETURNING *`,
    [
      _genOrderId(),
      String(b.title).trim(),
      _dateOrNull(b.start_date),
      b.product_option || '',
      optionsJson,
      b.pay_amount || 0,
      _intOrZero(b.review_fee),
      b.daily_count || 0,
      b.daily_count_text || '',
      _productDistributionMode(b.product_distribution_mode),
      String(b.purchase_channel || '').trim(),
      b.purchase_time || '',
      b.inflow_keyword || '',
      b.inflow_type || '',
      b.inflow_guide || '',
      _guideImagesJson(b.guide_images),   // 첨부 이미지 URL 배열(090) — 미전송·구버전 인트라넷은 ''
      deliveryType,
      courierProxy,
      b.review_type || '',
      _reviewTypeMixJson(b.review_type_mix, b.review_type),
      b.recruit_count || 0,
      b.review_guide || '',
      b.special_notes || '',
      b.product_url || '',
      // ★ 선택 항목이라 **생략될 수 있다** — `|| ''` 폴백이 없으면 String(undefined)='undefined' 가
      //   그대로 저장되어 ① 목록에 시트가 붙은 것처럼 보이고 ② 접수는 "유효한 URL이 아닙니다"로
      //   막혀 시트 미첨부 안내 흐름을 타지 못한다(필수 해제와 함께 반드시 필요).
      String(b.work_sheet_url || '').trim(),
      b.goods_cost_type || '',
      b.manager_name || '',
      pickWorkManager(b),   // 작업담당(박세희/박은비/랜덤) — 표준키 work_manager + 별칭·본문 폴백
      // 인트라넷 계약건(088) — 접수 시 정산 계약을 자동 연결하는 재료. 빈 값이면 종전 동작(사람이 매칭).
      String(b.sales_id || '').trim(),
      String(b.contract_number || '').trim(),
      String(b.quote_id || '').trim(),
      // ★ 097(W2-b): 진행 일정 신호. **미전송 = NULL = 종전 동작**(계획 계산 기본값 + 미리보기 지정) —
      //   `false` 와 "안 보냄"을 구분해야 구버전 인트라넷이 주말 제외를 조용히 끄지 않는다.
      _boolOrNull(b.skip_weekends),
      _holidaysJson(b.holidays),
      source.sourceReviewOrderId,
      source.sourceRevision,
      source.workboardSchemaVersion,
      source.idempotencyKey,
      source.intranetAdvertiserId,
      source.intranetAdvertiserName,
      source.intranetAdvertiserContact,
      source.intranetAdvertiserBusinessNumber,
      createdBy,
      // ★ 099: 체험단 종류. **미전송은 빈 값으로 둔다**(`'review'` 로 굳히지 않는다) —
      //   "한 번도 정하지 않음"과 "리뷰로 정함"이 구분돼야 접수의 blank-only 전파가 성립한다.
      //   판정에서는 어차피 빈 값 = 리뷰라 동작은 같고 원장만 정직해진다.
      workKindForStore(b.work_kind),
      // ★ 135: 회수·혼합 부속정보. 배송유형이 그 종류가 아니면 빈 값 — 잔여 구성이 다음 오더로 번지지 않게.
      _deliveryMixJson(b, deliveryType),
      _recallFields(b, deliveryType).courier,
      _recallFields(b, deliveryType).product,
      source.workSeriesId,
      source.workRound,
      // ★ 163: 모집공고 썸네일. 우리 프록시 절대 URL만 통과 — 형식 밖·미전송은 빈 값(종전 동작).
      _thumbnailUrl(b.thumbnail_url),
      // ★ 결정 287: 필수 배송메세지(결정 260 · 196 칸) — 발행 프리필이 공고 칸으로 옮긴다. 미전송 = 빈 값(확인 안 함).
      _requiredMemo(b.required_delivery_memo),
      // ★ 구매캡처 결제금액 규칙(2026-12-07): 배송비 조건·금액·사전 협의 쿠폰 — 발행 프리필이 공고 칸으로 옮긴다. 미전송 = 빈 값(미설정 · 기본 규칙).
      _shipCouponForStore(b).shipping_fee_type ?? '',
      _shipCouponForStore(b).shipping_fee ?? '',
      _shipCouponForStore(b).agreed_coupon ?? '',
      _deliveryFeeMixJson(b, deliveryType),   // $54 ★ 240: 혼합 유형별 리뷰비(미전송·혼합 아님 = '[]')
    ]
  );
  return rows[0];
}

// 신규/재제출 작업오더 SSE 알림 (관리자 대시보드 실시간) — best-effort.
// 페이로드는 최소 필드만(리뷰가이드/유입가이드 등 본문 미포함 — 상세는 프론트가 admin API로 조회).
function _emitWorkOrderNew(row, extra) {
  try {
    sse.emitWorkOrderNew({
      id: row.id,
      title: row.title,
      created_by: row.created_by,
      recruit_count: row.recruit_count,
      start_date: row.start_date,
      created_at: row.created_at,
      ...(extra || {}),
    });
  } catch (e) {
    logger.warn(`[order] work_order_new SSE 알림 실패: ${e.message}`);
  }
}

// ═══════════════════════════════════════════════════════════
// 외부(인트라넷) 작업오더 제출 — 공유 시크릿 인증 (JWT 불필요)
// 인트라넷(inadd-system)에서 직접 POST. created_by 는 페이로드의 requester_name.
// 필요 env: ORDER_INTAKE_KEY
// ═══════════════════════════════════════════════════════════
// 인트라넷 광고주 → 업체/포털 작업 원본 연결은 서비스 한 곳(advertiserProjection.service)이 맡는다.
//   동일 이름 충돌 시의 "사람 확인 후 연결" 규칙까지 그 안에 있다(사본 금지).


/* ── 타 공고 참여자 투입금지설정(500) ─────────────────────────────────────
   ★ 인트라넷 오더가 고른 「이전 오더」 목록(`exclude_source_orders`)을 **접수·수정 어느 쪽이든** 받아 저장하고, 그 오더로 만든 공고가 있으면 바로 맞춘다.
   ★ 양방향 공유 칸이 아니다 — 공유 저장은 공유 칸만 읽으므로 거기 넣으면 접수된 오더의 수정이 **200 ok 인데 조용히 버려진다**(135·240 와 같은 사고).
     그래서 기존 저장 본체(접수·원본 수정 · 갈래가 많다)는 건드리지 않고, **성공 응답 직전**에 이 칸만 따로 저장한다 — 어느 갈래로 저장됐든 같은 길.
   ★ 안 보낸 옛 인트라넷 = 아무것도 안 한다(fail-open · 저장된 선택 유지). 깨진 모양 = 400. 접수된 오더도 바꿀 수 있다(사용자 확정).
   ★ 저장·맞추기가 실패하면 500 으로 돌려 인트라넷이 다시 보내게 한다(오더 저장은 유지 · 재전송은 멱등 통과 후 이 래퍼가 다시 돈다 — 조용히 접지 않는다). */
function _withExcludeSourceOrders(handler) {
  return (req, res, next) => _startDayChoice(req, res, () => {   // 531 보강 4 — 접수·원본 수정 두 문이 같이 지난다
    const b = req.body || {};
    const own = String((req.params && req.params.sourceReviewOrderId) || b.source_review_order_id || '').trim();
    const ex = orderExclusion.normalizeExcludeSourceOrders(b.exclude_source_orders, own);
    if (ex.error) return res.status(400).json({ ok: false, code: 'exclude_source_orders_invalid', error: ex.error });
    if (!ex.provided) return handler(req, res, next);
    const origJson = res.json.bind(res);
    res.json = async function (body) {
      try {
        const id = body && body.ok && body.data && body.data.id;
        if (id && res.statusCode >= 200 && res.statusCode < 300) {
          // 저장 + 맞추기를 한 트랜잭션으로 · 원본 번호 순서 지킴(더 새 수정이 이미 반영됐으면 덮어쓰지 않는다) · 빈 선택도 항상 맞춘다
          const out = await orderExclusion.persistSelection(id, ex.ids, b.source_revision);
          if (out.applied) body = { ...body, exclusion: { added: out.added, released: out.released, campaigns: out.campaigns, unresolved: out.unresolved } };
        }
      } catch (e) {
        /* 오더 저장은 이미 끝났다. 그래도 성공(200)으로 접으면 인트라넷은 「전송 완료」로 보고 이 선택은 영영 반영되지 않는다 → 500 으로 돌려
           인트라넷이 같은 번호로 다시 보내게 한다(같은 원본 번호 재전송은 이미 처리된 저장으로 멱등 통과 → 이 래퍼가 다시 돈다 = 스스로 낫는다). */
        logger.warn('[order/exclusion] 타 공고 참여자 투입금지설정 저장·맞추기 실패: ' + e.message);
        res.status(500);
        body = { ok: false, code: 'exclusion_apply_failed', error: '타 공고 참여자 투입금지설정을 리뷰웹에 반영하지 못했습니다 — 다시 전송해 주세요.' };
      }
      return origJson(body);
    };
    return handler(req, res, next);
  });
}

/* ── 쉬는 날인 시작일에도 모집할지(531 보강 4) ──
   ★ 위 래퍼 안에서 먼저 돈다. 같은 규율: 저장 본체는 건드리지 않고 **성공 응답 직전**에 이 답만 적는다 · 안 보낸 옛 인트라넷 = 아무것도 안 한다 · 깨진 값 = 저장 전 400.
   ★ 못 적으면 500 — 성공으로 접으면 인트라넷은 「전송 완료」로 보고 그날 모집이 조용히 닫힌다. 같은 번호 재전송은 멱등 통과라 이 자리가 다시 돈다. */
function _startDayChoice(req, res, next) {
  const b = req.body || {};
  const choice = startDayChoice.normalizeStartDayChoice(b.start_day_choice);
  if (choice.error) return res.status(400).json({ ok: false, code: 'start_day_choice_invalid', error: choice.error });
  if (!choice.provided) return next();
  const origJson = res.json.bind(res);
  res.json = async function (body) {
    try {
      const id = body && body.ok && body.data && body.data.id;
      if (id && res.statusCode >= 200 && res.statusCode < 300) await startDayChoice.persistStartDayChoice(id, choice, b.source_revision);
    } catch (e) {
      logger.warn('[order/start-day] 시작일 모집 여부 저장 실패: ' + e.message);
      res.status(500);
      body = { ok: false, code: 'start_day_choice_failed', error: '시작일 모집 여부를 리뷰웹에 반영하지 못했습니다 — 다시 전송해 주세요.' };
    }
    return origJson(body);
  };
  return next();
}

/** 그날이 쉬는 날인가 — 인트라넷이 오더를 보내기 전에 묻는다. ★ 판정 = closedKindOn 한 곳(인트라넷의 공휴일 표는 날짜가 다르다). */
router.get('/intake/start-day', (req, res) => {
  if (!_paybackLedgerAuth(req, res)) return;   // X-Intake-Key 헤더 검사 — 같은 파일의 한 함수
  const date = String((req.query && req.query.date) || '');
  if (startDayChoice.normalizeStartDayChoice('open:' + date).error) return res.status(400).json({ ok: false, error: '날짜를 읽을 수 없습니다.' });
  const rest = require('../services/campaignWeekend.service').closedKindOn({ skip_weekends: true }, date);
  return res.json({ ok: true, data: { date, rest, name: rest === 'holiday' ? require('../utils/krHolidays').holidayName(date) : '' } });
});

router.post('/intake', _withExcludeSourceOrders(async (req, res, next) => {
  try {
    await _ensureTables();
    const b = req.body || {};
    const expected = process.env.ORDER_INTAKE_KEY;
    if (!expected) {
      return res.status(503).json({ ok: false, error: 'intake 키가 서버에 설정되지 않았습니다. (ORDER_INTAKE_KEY)' });
    }
    const key = b.intakeKey || req.headers['x-intake-key'];
    if (!_intakeKeyMatches(key, expected)) {
      return res.status(401).json({ ok: false, error: '인증에 실패했습니다.' });
    }
    if (!b.title || !String(b.title).trim()) {
      return res.status(400).json({ ok: false, error: '작업명을 입력해주세요.' });
    }
    /* ★★ 결정 404(완화 금지) — 아직 리뷰웹이 끝까지 진행하지 못하는 체험단 종류(네이버예약리뷰)는 **읽기·쓰기 전에** 거절한다.
       받아 두면 날짜 자리표·리뷰어 화면·검수·입금이 없는 채로 상품 리뷰 작업(구매양식·상품 리뷰 검수)이 깔린다.
       인트라넷은 이 409 를 실패로 보여 주고(자동 재전송 없음) 같은 번호로 다시 보낼 수 있다. */
    if (!isWorkKindReady(b.work_kind)) return res.status(409).json(workKindNotReadyBody(b.work_kind));
    // ★ work_sheet_url 은 선택 항목 (작업표 생성 도입에 따라 제출 필수 해제).
    //   시트 없이 제출된 오더는 접수 시점에 시트 URL을 채우거나 작업표를 생성해야 접수된다(accept 게이트 유지).
    const requester = (b.requester_name || b.created_by || '').toString().trim() || '인트라넷';
    let sourceContract;
    try {
      sourceContract = normalizeReviewOrderSourceContract(b);
    } catch (err) {
      if (err instanceof SourceContractError) {
        return res.status(400).json({ ok: false, error: err.message });
      }
      throw err;
    }
    // ★ 출처 계약 없는 옛 접수도 새 상품 설정은 정규화를 거친다.
    //   동시진행은 아직 기본 닫힘 — 일반 오더처럼 축소 저장하지 않는다.
    //   새 설정이 없으면 지금처럼 원문 그대로(동작 불변).
    if (!sourceContract && (rawHasQtyTiers(b.product_options_json) || rawHasDualChannels(b.product_options_json))) {
      try {
        normalizedProductOptions.set(b, _normalizeRequestProductOptions(b).json);
      } catch (err) {
        if (err instanceof ProductOptionsError) {
          return res.status(400).json({ ok: false, code: err.code, error: err.message });
        }
        throw err;
      }
    }
    if (sourceContract) {
      try {
        normalizedProductOptions.set(b, _normalizeRequestProductOptions(b, {
          requireStructured: sourceContract.workboardSchemaVersion === 2,
        }).json);
      } catch (err) {
        if (err instanceof ProductOptionsError) {
          return res.status(400).json({ ok: false, code: err.code, error: err.message });
        }
        throw err;
      }
      try {
        assertSupportedWorkboardSchemaVersion(sourceContract.workboardSchemaVersion);
      } catch (err) {
        if (err instanceof WorkboardSchemaError) {
          return res.status(409).json({ ok: false, code: err.code, error: err.message });
        }
        throw err;
      }
    }

    // ★★ 결정 420 Q2 — 영수증리뷰: 모집 인원·상품 인원 = 붙인 영수증 장수(저장 전 · 영수증 오더가 아니면 그대로).
    _followReceiptRecruit(b);
    {   // ★ 결정 485 — 참여 일정(receipt.schedule) 모양이 틀리면 저장 전에 거절한다(영수증 오더만 · 일정 키가 없으면 종전 그대로)
      const bad = _receiptScheduleShapeError(b.work_kind, b.product_options_json !== undefined ? _requestOptionsJson(b) : '');
      if (bad) return res.status(400).json({ ok: false, code: bad.code, error: bad.message });
    }

    // A matching retry returns the original work order. A different key or
    // version for the same source is intentionally not treated as a new order.
    if (sourceContract) {
      const { rows: existingRows } = await pool.query(
        `SELECT * FROM work_orders
           WHERE source_review_order_id = $1 OR intake_idempotency_key = $2
           LIMIT 1`,
        [sourceContract.sourceReviewOrderId, sourceContract.idempotencyKey]
      );
      if (existingRows.length) {
        const existing = existingRows[0];
        const sameAttempt = existing.source_review_order_id === sourceContract.sourceReviewOrderId
          && Number(existing.source_revision || 0) === sourceContract.sourceRevision
          && existing.intake_idempotency_key === sourceContract.idempotencyKey;
        if (sameAttempt) {
          return res.json({ ok: true, data: existing, idempotent: true });
        }
        return res.status(409).json({
          ok: false,
          /* ★ 1단계(2026-10-20): 같은 원본·같은 번호인데 키(=내용 해시)가 다르다 = 그 번호는 **다른 내용으로 이미 반영됐다**
             (인트라넷이 응답을 못 받아 실패로 알고 내용을 고쳐 다시 보낸 경우). 인트라넷은 이 code 를 보고 번호 +1 로
             최신 내용을 다시 보낸다 — 멱등 성공으로 접으면 그 수정이 조용히 사라진다(완화 금지). */
          code: existing.source_review_order_id === sourceContract.sourceReviewOrderId
            && Number(existing.source_revision || 0) === sourceContract.sourceRevision
            ? 'revision_already_applied' : 'source_exists',
          error: '동일 원본 오더가 이미 수신되었습니다. 원본 수정은 수정 동기화로 처리해야 합니다.',
          work_order_id: existing.id,
          source_revision: existing.source_revision,
        });
      }
    }

    // 기존 원본의 재시도는 위에서 idempotent로 반환한다. 이 지점은 새 작업만 막아
    // 긴급 복귀 때 이미 만든 v2 작업의 원본 이력까지 끊지 않는다.
    if (sourceContract && sourceContract.workboardSchemaVersion === 2 && !isAutomatedWorkboardEnabled()) {
      return res.status(409).json({
        ok: false,
        code: 'workboard_v2_disabled',
        error: '새 작업표 자동 규격은 현재 보류 중입니다. 기존 규격으로 다시 전송해 주세요.',
      });
    }

    {
      // ★ 240 — 혼합인데 유형별 리뷰비가 깨져 오면 접수하지 않는다(조용히 '[]' 로 접어 0원이 되지 않게). 안 보낸 옛 인트라넷은 통과.
      const feeMixError = _deliveryFeeMixError(b, _canonicalDeliveryType(b.delivery_type, b.courier_proxy));
      if (feeMixError) return res.status(400).json({ ok: false, code: 'delivery_fee_mix_invalid', error: feeMixError });
    }

    let data;
    try {
      data = await _insertWorkOrder(b, requester, sourceContract);
    } catch (err) {
      // Unique indexes close the race between the pre-check and INSERT.
      if (sourceContract && err && err.code === '23505') {
        const { rows } = await pool.query(
          `SELECT * FROM work_orders
             WHERE source_review_order_id = $1 OR intake_idempotency_key = $2
             LIMIT 1`,
          [sourceContract.sourceReviewOrderId, sourceContract.idempotencyKey]
        );
        const existing = rows[0];
        if (existing
          && existing.source_review_order_id === sourceContract.sourceReviewOrderId
          && Number(existing.source_revision || 0) === sourceContract.sourceRevision
          && existing.intake_idempotency_key === sourceContract.idempotencyKey) {
          return res.json({ ok: true, data: existing, idempotent: true });
        }
      }
      throw err;
    }
    _emitWorkOrderNew(data);
    // ★ 결정 325: 총모집 0 은 막지 않고(인트라넷 원본 번호가 어긋나면 안 된다) 이상로그 경고만 — 기다리지 않는다(fail-safe).
    void require('../services/zeroRecruitWarning.service').warnZeroRecruit(data, { stage: 'intake', by: requester });
    res.json({ ok: true, data });
    /* ★★ 결정 395(사용자 확정 2026-11-23) — 작업담당 「랜덤」(정확 일치 · 「이미정」 같은 이름 제외)으로 들어온 새 오더는
       리뷰웹이 진행 중 작업이 적은 쪽(만두·망고)으로 자동 배정한다. **접수 저장이 끝난 뒤** 기존 공유 저장 경로로 따로 돈다 —
       위 응답은 종전 그대로이고, 배정이 실패해도 접수는 성공이다(미지정으로 남는다). 빈 값·박세희·박은비·기타는 건드리지 않는다. */
    if (sourceContract && isExactUndecidedWorkManager(data && data.work_manager)) {
      require('../services/autoWorkManager.service').scheduleAutoAssign(data.id, { reason: 'intake' });
    }
  } catch (err) {
    // 인트라넷은 HTTP 실패를 기준으로 재시도를 판정한다. 다만 next(err)로 넘겨
    // Sentry·최근 오류·이상 로그의 공통 관측 경로는 반드시 유지한다.
    err.intakeHttp500 = true;
    next(err);
  }
}));

// ── 계약 후속 매칭(인트라넷) 판정 ────────────────────────────────────────────
// 인트라넷의 "계약 후속 매칭"은 접수가 끝난 뒤에 온다(공고가 이미 붙은 오더가 대부분).
// 그래서 원본 수정 잠금(공고·광고주 확정)을 그대로 적용하면 계약을 영영 못 붙인다.
// 대신 "작업 내용이 하나도 안 바뀐 요청"인지 값으로 확인해, 그때만 계약·광고주 칸을 갱신한다.
// ★ 아래 목록은 원본 수정 UPDATE 의 컨텐츠 칸과 1:1 이어야 한다 — 어긋나면 실제로 바뀐 내용을
//   "계약만 바뀐 요청"으로 오판해 잠금이 뚫린다.
function _sourceContentNextValues(b, derived) {
  return {
    title: String(b.title || '').trim(),
    start_date: _dateOrNull(b.start_date),
    product_option: b.product_option || '',
    product_options_json: derived.optionsJson,
    pay_amount: _intOrZero(b.pay_amount),
    review_fee: _intOrZero(b.review_fee),
    daily_count: _intOrZero(b.daily_count),
    daily_count_text: b.daily_count_text || '',
    product_distribution_mode: _productDistributionMode(b.product_distribution_mode),
    purchase_channel: String(b.purchase_channel || '').trim(),
    purchase_time: b.purchase_time || '',
    inflow_keyword: b.inflow_keyword || '',
    inflow_type: b.inflow_type || '',
    inflow_guide: b.inflow_guide || '',
    guide_images: _guideImagesJson(b.guide_images),
    /* ★ 163 썸네일 — **보냈을 때만** 비교에 넣는다(135 부속정보와 같은 규율):
       이 칸을 모르는 구버전 인트라넷 payload 가 "빈 값으로 바뀌었다" 로 읽히면
       계약 후속 매칭이 새로 막힌다. */
    ...(b.thumbnail_url === undefined ? {} : { thumbnail_url: _thumbnailUrl(b.thumbnail_url) }),
    /* ★ 결정 287 필수 배송메세지 — 썸네일과 같은 규율(보냈을 때만 비교 · 이 칸을 모르는 인트라넷 창이 지우지 않게). */
    ...(b.required_delivery_memo === undefined ? {} : { required_delivery_memo: _requiredMemo(b.required_delivery_memo) }),
    /* ★ 결제금액 규칙(2026-12-07) 배송비 조건·금액·사전 협의 쿠폰 — 필수 배송메세지와 같은 규율(보냈을 때만 비교 · 이 칸을 모르는 인트라넷이 지우지 않게). */
    ...(() => { const s = _shipCouponForStore(b); const o = {}; for (const k of ['shipping_fee_type', 'shipping_fee', 'agreed_coupon']) if (s[k] !== null) o[k] = s[k]; return o; })(),
    delivery_type: derived.deliveryType,
    courier_proxy: derived.courierProxy,
    review_type: b.review_type || '',
    review_type_mix: _reviewTypeMixJson(b.review_type_mix, b.review_type),
    recruit_count: _intOrZero(b.recruit_count),
    review_guide: b.review_guide || '',
    special_notes: b.special_notes || '',
    product_url: b.product_url || '',
    work_sheet_url: String(b.work_sheet_url || '').trim(),
    goods_cost_type: b.goods_cost_type || '',
    manager_name: b.manager_name || '',
    work_manager: pickWorkManager(b),
    skip_weekends: _boolOrNull(b.skip_weekends),
    holidays: _holidaysJson(b.holidays),
    work_kind: workKindForStore(b.work_kind),
    // ★★ 회수·혼합 부속정보(135)는 **요청이 실제로 보냈을 때만** 비교 대상에 넣는다.
    //   이 칸을 보내지 않던 시절의 오더가 문장 파싱 폴백 때문에 "바뀐 것"으로 읽혀
    //   계약 후속 매칭이 새로 막히는 일을 만들지 않는다(2026-08-20 실장애와 같은 자리).
    //   ★ 빠뜨리면 그 칸만 고친 요청이 "바뀐 게 없다"로 읽혀 **저장했다고 답하면서 값을 버린다**.
    ...(b.delivery_type_mix === undefined ? {} : { delivery_type_mix: _deliveryMixJson(b, derived.deliveryType) }),
    ...(b.recall_courier === undefined ? {} : { recall_courier: _recallFields(b, derived.deliveryType).courier }),
    ...(b.recall_product === undefined ? {} : { recall_product: _recallFields(b, derived.deliveryType).product }),
    // ★ 240 혼합 유형별 리뷰비 — 보냈을 때만 비교한다(이 칸을 모르는 옛 인트라넷 payload 가 "바뀐 것" 으로 읽히지 않게 · 135 와 같은 규율).
    ...(b.delivery_review_fee_mix === undefined ? {} : { delivery_review_fee_mix: _deliveryFeeMixJson(b, derived.deliveryType) }),
  };
}

// ★★ 접수된 뒤에도 원본에서 고칠 수 있는 칸 (사용자 확정 2026-08-25).
//   종전에는 접수(광고주 확정)·게시가 끝나면 **내용 수정이 전부** 409 로 막혀, 가이드 오타
//   하나를 고치려 해도 인트라넷에는 저장되고 리뷰웹에는 안 붙는 어긋남만 쌓였다.
//   ★ 여기 있는 칸은 접수 이후 **아무 계산에도 쓰이지 않는다** — 작업명은 접수 때 탭·공고
//     이름을 만들고 끝, 담당AE 는 접수 때 업무포털로 넘어가고 끝, 나머지는 표시·발행
//     프리필 전용이다. 작업표 열·줄·날짜, 정원, 금액, 시트/공고 연결은 하나도 안 바뀐다.
//   ★★ 넓히지 말 것 — 정원(recruit_count·daily_count)·일정(start_date·skip_weekends·
//     holidays)·열 구성(purchase_channel·review_type·delivery_type·courier_proxy·
//     work_kind·product_options_json)·금액·work_sheet_url 은 이미 깔린 작업표와 어긋난다.
//     그쪽은 리뷰웹시스템 작업보드에서 고친다.
//   ★ 값 계산은 _sourceContentNextValues 하나에서 나온다(사본 0) — 여기서 따로 계산하면
//     "부분 수정으로 저장한 값 ≠ 전체 수정으로 저장한 값" 이 된다.
//   ★ `pay_amount`(= **결제합계**)는 상품 구성의 1건당 금액과 **함께 바뀌는 짝**이라 같이 연다
//     (인트라넷이 1건당을 고치면 합계를 다시 계산해 보낸다). 작업표·정원·주문에는 쓰이지 않고
//     작업보드·업체 화면의 **잔여집행** 표시가 이 값을 쓴다.
const SOURCE_EDIT_AFTER_ACCEPT = ['title', 'manager_name', 'product_url', 'inflow_keyword',
  'inflow_guide', 'guide_images', 'review_guide', 'special_notes', 'pay_amount',
  //   ★ 163 썸네일 — 작업표 열·줄·정원·금액 어디에도 쓰이지 않는다(공고 카드 그림 하나).
  'thumbnail_url',
  /* ★ 결제금액 규칙(2026-12-07) 배송비 조건·금액·사전 협의 쿠폰 — 작업표 열·줄·정원·금액 어디에도 쓰이지 않는다(판독·구매양식 안내용 설정일 뿐 · 접수 뒤에도 고칠 수 있다). */
  'shipping_fee_type', 'shipping_fee', 'agreed_coupon',
  /* ★★ 유입방식·구매시간대(사용자 확정 2026-09-22) — 둘 다 **작업표와 무관**하다(작업표를 만드는
     `utils/worktablePlan` 에 유입·구매시간 참조가 한 건도 없다). 열·줄·날짜 배치를 바꾸지 않으므로
     접수 뒤에도 고칠 수 있다. 대신 **공고까지 전파**해야 리뷰어 화면이 따라온다(아래 전파 호출). */
  'inflow_type', 'purchase_time',
  /* ★ 결정 287 필수 배송메세지 — 구매양식 제출 검사(결정 260)의 기준 글자일 뿐 작업표 열·줄·정원·금액과 무관하다. */
  'required_delivery_memo'];

// ★★ 상품 구성(product_options_json) 안에서 접수 뒤에도 고칠 수 있는 키 (2026-09-21 실측).
//   ★ 왜 칸 전체가 아니라 키 단위인가: 인트라넷은 **상품 주소와 선택지별 유입가이드**를 이 한
//     덩어리에 담아 보낸다(유입방식이 '유입가이드'면 유입 안내가 다른 칸으로는 아예 안 온다 —
//     inadd-webapp `reviewOrderBuildInflowGuide` 가 그때 undefined 를 돌려준다).
//     그래서 칸을 통째로 잠그면 위 허용 목록이 약속한 **'상품 주소·유입 가이드·첨부 사진'을
//     실제로는 한 번도 못 고친다** — 안내가 지킬 수 없는 약속이 된다(핸들러를 그대로 돌려 재현).
//   ★★ 넓히지 말 것 — 상품명·옵션값·금액(pay)·인원(count)·일건수(daily)·리뷰 조합은
//     **작업표의 칸과 줄에 그대로 박히는 값**이라 이미 깔린 표와 어긋난다(사용자 확정 2026-09-21).
/**
 * ★★ 모집공고 썸네일 URL 정규화(163) — **우리 프록시 절대 URL만** 통과시킨다.
 *   리뷰어 화면의 `<img src>` 로 그대로 나가므로 임의 주소를 저장하면 남의 서버를 부르게 되고,
 *   Drive 원본 주소는 교차 오리진에서 깨진다(관리자 썸네일이 "절대 프록시 URL" 을 쓰는 것과 같은 규율).
 *   ★ 형식 밖이면 **빈 값**(틀린 값보다 빈 값) — 빈 값이면 공고 전파도 하지 않는다.
 */
/** 결정 287 — 필수 배송메세지 저장 규칙(공백 하나로·30자) 단일 출처. */
function _requiredMemo(v) { return require('../services/requiredDeliveryMemo.service').normalizeRequired(v); }

/** 구매캡처 결제금액 규칙(2026-12-07) — 배송비 조건·금액·사전 협의 쿠폰 저장 값. 정규화 단일 출처 = capturePayment.
 *  보내지 않은 칸 = null(= 유지 · 접수 INSERT 는 ''). 금액은 조건을 함께 보냈을 때만 다룬다(유료가 아니면 ''). 모르는 값 = 미설정('' — 무료로 꾸미지 않는다). */
function _shipCouponForStore(b) {
  const bb = b || {};
  const typeSent = bb.shipping_fee_type !== undefined && bb.shipping_fee_type !== null;
  const couponSent = bb.agreed_coupon !== undefined && bb.agreed_coupon !== null;
  const st = require('../services/capturePayment.service').normalizeSettings({
    shipping_fee_type: bb.shipping_fee_type, shipping_fee: bb.shipping_fee, agreed_coupon: bb.agreed_coupon });
  return {
    shipping_fee_type: typeSent ? st.shippingType : null,
    shipping_fee: typeSent ? (st.shippingFee == null ? '' : String(st.shippingFee)) : null,
    agreed_coupon: couponSent ? st.agreedCoupon : null,
  };
}

function _thumbnailUrl(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) return '';
  if (!/\/api\/order\/guide-image\/[-\w]{10,}$/.test(s)) return '';
  return s.slice(0, 500);
}

//   ★★ `pay`(1건당 결제금액)는 **모집공고까지 전파되는 조건으로** 열렸다(사용자 확정 2026-09-21):
//     리뷰어가 보는 금액은 공고에 있어, 오더만 고치면 "통과했는데 화면은 옛 금액" 이 된다.
//     전파는 `campaignPayAmountSync.service` 가 하고 **근거가 없으면 안 고치고 사유를 보고**한다.
//   ★★ `inflow_type`(상품별 유입방식 · 결정 333)도 열었다(사용자 확정 2026-11-04 「가」) — 오더 전체 유입방식(164)과 같은 이유로
//     **작업표와 무관**하다(`utils/worktablePlan` 에 유입 참조 0건 — 164 회귀가드가 고정). 대신 공고까지 전파한다(`syncCampaignInflow`).
const PRODUCT_OPTION_EDITABLE_KEYS = new Set(['url', 'guide', 'pay', 'inflow_type']);
// 조건부 허용 칸 — "잠긴 부분이 그대로일 때만" 통과한다(전부 허용도, 전부 잠금도 아니다).
const SOURCE_PARTIAL_JSON_COLUMN = 'product_options_json';

/**
 * ★★★ **파생 요약 칸** — 사람이 읽는 한 줄 요약이라 잠그지 않고 **따라오게** 둔다(실사고 2026-09-22).
 *
 * `product_option` 은 인트라넷이 상품 구성에서 **자동으로 만들어 보내는 문장**이다:
 *   `[상품/옵션/금액] 1. <상품명> (<주소>) - 결제금액 55,200원 / 5명 …`
 * 여기에는 **접수 뒤에도 고칠 수 있는 값**(상품 주소 `url`·1건당 금액 `pay`·`pay_amount`)이 그대로 박힌다.
 *
 * ★★★ 그래서 이 칸을 잠가 두면 두 가지가 동시에 터진다(실제로 터졌다 — 티피링크 Tapo C113 오더):
 *   ① 161(결제금액 수정)로 금액을 고치면 숫자 칸만 갱신되고 **이 문장은 옛 금액으로 남는다**
 *      → 작업보드 카드·리뷰검수 상품명 대조·광고주 화면이 전부 **옛 금액**을 보여준다.
 *   ② 그 다음부터 인트라넷이 보내는 문장(새 금액)과 저장된 문장(옛 금액)이 달라
 *      **무엇을 고치든 항상 409** 가 된다 — 그 오더는 원본에서 영영 수정 불가가 된다.
 *
 * ★★ 이것이 "칸을 하나 더 여는 것"이 **아닌** 이유: 요약의 재료는 전부 **따로따로 잠겨 있다**.
 *    상품명·옵션값·인원(`count`)·일건수(`daily`)는 `product_options_json` 의 잠긴 키로,
 *    모집인원은 `recruit_count` 로 각각 막힌다. 그 중 하나라도 바뀌면 **요약과 무관하게** 409다.
 *    요약만 따로 바꿔 넣어 잠긴 값을 우회할 길은 없다.
 * ★★ 그래서 `SOURCE_EDIT_AFTER_ACCEPT`(= 인트라넷 화면이 "여기는 고칠 수 있다"고 표시하는 목록)에는
 *    **넣지 않는다** — 사람이 직접 고치는 칸이 아니라 따라오는 값이다.
 */
const SOURCE_DERIVED_SUMMARY_COLUMNS = new Set(['product_option']);

// 사람이 읽는 칸 이름 — 409 문구가 "무엇을 못 고쳤는지"를 말한다(코드명 노출 금지).
const SOURCE_FIELD_LABELS = {
  title: '작업명', start_date: '시작일', product_option: '상품·옵션',
  product_options_json: '상품 구성(상품명·금액·인원·옵션)', pay_amount: '결제금액', review_fee: '리뷰비',
  daily_count: '일 모집인원', daily_count_text: '일 모집인원 표기', product_distribution_mode: '투입방식', purchase_channel: '구매채널',
  purchase_time: '구매시간대', inflow_keyword: '유입 검색어', inflow_type: '유입방식',
  inflow_guide: '유입 가이드', guide_images: '첨부 이미지', delivery_type: '배송유형',
  courier_proxy: '택배대행', review_type: '리뷰타입', review_type_mix: '리뷰 조합',
  recruit_count: '총 모집인원', review_guide: '리뷰 가이드', special_notes: '특이사항',
  product_url: '상품 주소', work_sheet_url: '작업시트', goods_cost_type: '물건비',
  manager_name: '담당AE', work_manager: '작업담당', skip_weekends: '주말 제외',
  delivery_type_mix: '실배송·빈박스 건수', recall_courier: '회수 택배사', recall_product: '회수 상품명칭',
  delivery_review_fee_mix: '실배송·빈박스 유형별 리뷰비',
  holidays: '휴무일', work_kind: '체험단 종류', thumbnail_url: '공고 썸네일', required_delivery_memo: '필수 배송메세지',
  shipping_fee_type: '배송비 조건', shipping_fee: '배송비 금액', agreed_coupon: '사전 협의 쿠폰',
};
const _sourceFieldLabel = column => SOURCE_FIELD_LABELS[column] || column;

const _SOURCE_JSON_COLUMNS = new Set(['product_options_json', 'guide_images', 'review_type_mix', 'delivery_type_mix', 'delivery_review_fee_mix', 'holidays']);

// 표기 차이(키 순서·공백·NULL/빈문자·DATE 객체)로 "바뀌었다"고 오판하지 않게 값을 맞춘다.
function _sourceCanonicalJson(value) {
  let parsed = value;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return '';
    try { parsed = JSON.parse(text); } catch (_) { return text; }
  }
  if (parsed === null || parsed === undefined) return '';
  const sort = v => (Array.isArray(v) ? v.map(sort)
    : (v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sort(v[k])])) : v));
  try { return JSON.stringify(sort(parsed)); } catch (_) { return String(value); }
}

function _sourceCompareValue(column, value) {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) {
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
  }
  if (_SOURCE_JSON_COLUMNS.has(column)) return _sourceCanonicalJson(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value).trim();
}

// 실제로 달라진 컨텐츠 칸만 돌려준다. 빈 배열 = 계약·광고주 칸만 바뀐 요청.
function _sourceContentChanges(current, b, derived) {
  const next = _sourceContentNextValues(b, derived);
  return Object.keys(next).filter(column =>
    _sourceCompareValue(column, next[column]) !== _sourceCompareValue(column, current[column]));
}

// ── 상품 구성의 "잠긴 부분만" 비교 ──────────────────────────────────────────
/** 허용 키(url·guide)를 걷어낸 모양 — 이것이 같으면 상품 구성은 **안 바뀐 것**이다.
 *  ★ 비교 규칙은 `_sourceCanonicalJson`(키 순서·표기 차이 흡수) 그대로 쓴다(사본 0).
 *  ★ 못 읽는 값(빈 값·JSON 아님)은 **null** — 호출부가 잠금 쪽으로 접는다(fail-closed). */
function _productOptionsLockedShape(value) {
  let parsed = value;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    try { parsed = JSON.parse(text); } catch (_) { return null; }
  }
  if (!Array.isArray(parsed)) return null;
  /* ★ 결정 414 — 예약 설정(booking) 안의 안내용 칸(매장 주소)은 접수 뒤에도 고친다(bookingCalendar.BOOKING_EDITABLE_AFTER_ACCEPT_KEYS 단일 출처).
     `booking` 키가 있는 오더(예약리뷰)에만 닿는다 — 다른 오더의 잠긴 모양은 그대로. */
  const bookingOpen = new Set(require('../utils/bookingCalendar').BOOKING_EDITABLE_AFTER_ACCEPT_KEYS);
  /* ★ 결정 438 — 영수증 설정(receipt) 안의 안내용 칸(매장 주소)도 같다(RECEIPT_EDITABLE_AFTER_ACCEPT_KEYS 단일 출처 · `receipt` 키가 있는 오더에만 닿는다). */
  const receiptOpen = new Set(require('../utils/receiptPool').RECEIPT_EDITABLE_AFTER_ACCEPT_KEYS);
  const strip = (node, parentKey) => {
    if (Array.isArray(node)) return node.map(x => strip(x, parentKey));
    if (node && typeof node === 'object') {
      return Object.fromEntries(Object.entries(node)
        .filter(([key]) => !PRODUCT_OPTION_EDITABLE_KEYS.has(key) && !(parentKey === 'booking' && bookingOpen.has(key)) && !(parentKey === 'receipt' && receiptOpen.has(key)))
        .map(([key, v]) => [key, strip(v, key)]));
    }
    return node;
  };
  return _sourceCanonicalJson(strip(parsed));
}

/** 상품 구성에서 **잠긴 부분이 실제로 달라졌나**(= 막아야 하나).
 *  ★ 한쪽이라도 못 읽으면 true = 잠금. 모르는 채로 표에 박히는 값을 통과시키지 않는다. */
function _productOptionsLockedChanged(currentValue, nextValue) {
  const current = _productOptionsLockedShape(currentValue);
  const next = _productOptionsLockedShape(nextValue);
  if (current === null || next === null) return true;
  return current !== next;
}

/** 접수 뒤 작업표 칸 잠금 — 작업표의 줄·칸·날짜를 정한 칸 중 실제로 값이 바뀐 것(같은 값 재전송은 통과). */
function _acceptedWorktableLockedFields(cur, b, optionsJson) {
  const { FIELD_BY_KEY, canon } = require('../utils/sharedFields');
  const same = (k, a, z) => (FIELD_BY_KEY.has(k) ? canon(k, a) === canon(k, z)
    : JSON.stringify(a == null ? '' : (a instanceof Date ? a.toISOString().slice(0, 10) : a)) === JSON.stringify(z == null ? '' : z));
  const WORKTABLE_KEYS = ['recruit_count', 'daily_count', 'daily_count_text', 'skip_weekends', 'holidays', 'review_type', 'review_type_mix',
    'delivery_type', 'courier_proxy', 'delivery_type_mix', 'recall_courier', 'recall_product', 'work_kind', 'product_distribution_mode', 'start_date'];
  const locked = WORKTABLE_KEYS.filter(k => b[k] !== undefined && !same(k, cur[k], b[k]));
  if (optionsJson !== undefined && _productOptionsLockedChanged(cur.product_options_json, optionsJson)) locked.push('product_options_json');
  return locked;
}

/**
 * ★★ Q&A 접수 뒤 잠금 칸 — **자리표를 정한 값만**(총 건수·하루 건수·시작일·주말 제외·제외일·종류·상품 구성).
 *   리뷰타입·배송유형 등은 Q&A 자리표와 무관해 잠그지 않는다(같은 값을 표기만 다르게 보내도 막히던 오판 방지).
 *   ★ 비교는 자리표 계획이 읽는 모양 그대로 — 주말 제외는 「끔」만 구분(빈 값 = 제외, `buildWorktablePlan` 과 같다),
 *     제외일은 `normalizeHolidayList`(정렬·중복 제거 — 계획과 단일 출처), 나머지는 공용 정규화(`sharedFields.canon`).
 */
function _qnaLockedFields(cur, b, optionsJson) {
  const { canon } = require('../utils/sharedFields');
  const { normalizeHolidayList } = require('../utils/worktablePlan');
  const skipOff = v => canon('skip_weekends', v) === '0';
  const SAME = {
    recruit_count: (a, z) => canon('recruit_count', a) === canon('recruit_count', z),
    daily_count: (a, z) => canon('daily_count', a) === canon('daily_count', z),
    start_date: (a, z) => canon('start_date', a) === canon('start_date', z),
    skip_weekends: (a, z) => skipOff(a) === skipOff(z),
    holidays: (a, z) => normalizeHolidayList(a).join(',') === normalizeHolidayList(z).join(','),
    work_kind: (a, z) => canon('work_kind', a) === canon('work_kind', z),
  };
  const locked = Object.keys(SAME).filter(k => b[k] !== undefined && !SAME[k](cur[k], b[k]));
  if (optionsJson !== undefined && _productOptionsLockedChanged(cur.product_options_json, optionsJson)) locked.push('product_options_json');
  return locked;
}

/**
 * ★★ 네이버예약리뷰(결정 414 · 완화 금지) — 접수로 날짜별 자리표(booking_slots)가 깔린 오더인가.
 *   Q&A `_qnaCalendarLocked` 와 같은 규율: 작업표가 연결됐으면(접수됨) 자리표 저장이 실패했어도 잠근다(재접수가 같은 값으로 다시 깔 수 있게).
 *   ★ 예약 오더가 아니면 항상 false(= 종전 동작). 조회 실패 = 잠금(fail-closed · 표 없음 42P01 만 false).
 */
async function _bookingCalendarLocked(order) {
  const o = order || {};
  if (require('../utils/workKind').normalizeWorkKind(o.work_kind) !== 'booking' || !o.id) return false;
  if (o.linked_tab_name) return true;
  try {
    const { rows } = await pool.query('SELECT 1 FROM booking_slots WHERE work_order_id = $1 LIMIT 1', [o.id]);
    return rows.length > 0;
  } catch (e) {
    if (e && e.code === '42P01') return false;
    logger.warn(`[order] 예약 자리표 조회 실패 — 접수 뒤 수정을 잠금(fail-closed): ${e.message}`);
    return true;
  }
}

/**
 * ★★ 예약 오더 접수 뒤 잠금 칸(결정 414) — 판정 = `bookingCalendar.bookingLockedChanges` 단일 출처 + Q&A 와 같은 맨 위 칸(총 건수·하루 건수·시작일·주말 제외·제외일·종류).
 *   열림: 매장 주소 · 네이버 예약 링크 · 1인 결제금액 · 결제합계 · 리뷰비·글 칸(가이드·특이사항 등). 단 고친 결과가 계약을 깨면(무료체험형에 금액 등) 막는다.
 * @returns {{ fields: string[], booking: string[], invalid: string[] }} 셋 다 비면 통과
 */
function _bookingLockedFields(cur, b, optionsJson) {
  const fields = _qnaLockedFields(cur, b, undefined);   // 맨 위 칸 비교는 Q&A 와 같은 함수(상품 구성은 아래 계약 비교가 본다)
  const next = { ...cur };
  for (const k of ['recruit_count', 'pay_amount', 'work_kind']) if (b[k] !== undefined) next[k] = b[k];
  if (optionsJson !== undefined) next.product_options_json = optionsJson;
  const r = require('../utils/bookingCalendar').bookingLockedChanges(cur, next);
  return { fields, booking: r.locked, invalid: r.invalid };
}
function _bookingLockBody(cur, lk) {
  const { bookingLockMessage } = require('../utils/bookingCalendar');
  const blocked = [...new Set([...lk.fields, ...((lk.booking.length || lk.invalid.length) ? ['product_options_json'] : [])])];
  return { ok: false, code: 'booking_calendar_locked', blocked_fields: blocked, booking_locked: lk.booking, booking_invalid: lk.invalid,
    work_order_id: cur.id,
    error: bookingLockMessage({ locked: lk.booking, invalid: lk.invalid, topLabels: lk.fields.map(_sourceFieldLabel) }) };
}
const _bookingLockHit = lk => !!(lk && (lk.fields.length || lk.booking.length || lk.invalid.length));

/**
 * ★★ 영수증리뷰(결정 438 · 완화 금지) — 접수로 영수증 묶음(receipt_pool)·작업표 줄이 깔린 오더인가. `_bookingCalendarLocked` 의 짝.
 *   작업표가 연결됐으면(접수됨) 묶음 저장이 실패했어도 잠근다. 영수증 오더가 아니면 항상 false(종전 동작).
 *   조회 실패 = 잠금(fail-closed · 표 없음 42P01 만 false — 그때는 영수증 묶음이 있을 수 없다).
 */
async function _receiptPoolLocked(order) {
  const o = order || {};
  if (require('../utils/workKind').normalizeWorkKind(o.work_kind) !== 'receipt' || !o.id) return false;
  if (o.linked_tab_name) return true;
  try {
    const { rows } = await pool.query('SELECT 1 FROM receipt_pool WHERE work_order_id = $1 LIMIT 1', [o.id]);
    return rows.length > 0;
  } catch (e) {
    if (e && e.code === '42P01') return false;
    logger.warn(`[order] 영수증 묶음 조회 실패 — 접수 뒤 수정을 잠금(fail-closed): ${e.message}`);
    return true;
  }
}
/**
 * ★★ 영수증 오더 접수 뒤 잠금 칸(결정 438) — 판정 = `receiptPool.receiptAppendDecision` 단일 출처 + Q&A·예약과 같은 맨 위 칸(하루 건수·시작일·주말 제외·제외일·종류).
 *   총 모집인원은 영수증 장수가 정한다(저장 입구 `_followReceiptRecruit` 가 장수로 맞춘 뒤 값) → 맨 위 칸 비교에서는 뺀다(`total` 은 덧붙이기 판정이 본다).
 *   열림: 매장 주소 · 플레이스 링크 · 리뷰비 · 글 칸. 단 고친 결과가 계약을 깨면 막는다(invalid).
 *   append/remove = 영수증을 더 붙이거나(뒤에) 아직 안 간 것을 빼는 저장 — 6a 는 **실행하지 않는다**(`_receiptAppendStep` 이 6b 가 끼울 자리).
 * @returns {{ fields: string[], receipt: string[], invalid: string[], append: object[], remove: object[] }}
 */
function _receiptLockedFields(cur, b, optionsJson, opts) {
  const fields = _qnaLockedFields(cur, b, undefined).filter(k => k !== 'recruit_count');
  const next = { ...cur };
  for (const k of ['recruit_count', 'pay_amount', 'work_kind']) if (b[k] !== undefined) next[k] = b[k];
  if (optionsJson !== undefined) next.product_options_json = optionsJson;
  const r = require('../utils/receiptPool').receiptAppendDecision(cur, next, opts);
  return { fields, receipt: r.locked, invalid: r.invalid, append: r.append, remove: r.remove, scheduleLock: r.scheduleLock || null, from: r.fromTotal, to: r.toTotal, candidates: opts && Array.isArray(opts.unassignedFileIds) ? opts.unassignedFileIds : null };
}
/* ═══ ★★ 결정 485 — 영수증 참여 일정(receipt.schedule) 수정 입구 ═══
   일정을 고칠 수 있는 입구는 **인트라넷 원본 수정(PUT /intake/source) 하나**다(사용자 확정 Q6 — 리뷰웹 옛 수정·관리자 수정·영수증 붙이기는 일정이 바뀌면 receipt_shape 잠금).
   판정 = `receiptSchedule.scheduleChangeDecision`(단일 출처 · `receiptAppendDecision` 이 옵트인으로 부른다) · 오늘·지난 날 참여 수는 **잠근 뒤 다시 읽는다**(아래 훅 / 공유 저장). */
function _kstTodayYmd(now = new Date()) { return new Date(now.getTime() + 9 * 3600000).toISOString().slice(0, 10); }
/** 새 일정 모양 검사(새 오더·원본 수정 입구) — 영수증 오더가 아니거나 일정 키가 없으면 null. 틀리면 { code, message }. */
function _receiptScheduleShapeError(workKind, optionsJson) {
  if (!require('../utils/workKind').isReceiptKind(workKind) || !optionsJson) return null;
  const RS = require('../utils/receiptSchedule');
  const raw = RS.readScheduleRaw(optionsJson);
  if (!raw.found || raw.raw === undefined) return null;
  const n = RS.normalizeSchedule(raw.raw);
  return n.blockers[0] || null;
}
/** 일정 수정 판정 재료(잠그기 전 미리 읽기 — 빠른 거절용). 일정이 안 바뀌면 DB 를 읽지 않는다. 못 읽으면 takenToday null(오늘 칸 변경만 잠금 — fail-closed). */
async function _scheduleEditOpts(current, optionsJson) {
  const today = _kstTodayYmd();
  if (!require('../utils/receiptSchedule').scheduleKeyDiffers(current.product_options_json, optionsJson)) return { today, takenToday: 0, takenByDate: {} };
  try {
    const m = await require('../services/receiptPool.service').scheduleTakenByDate(pool, [current.id], today);
    const t = m.get(String(current.id)) || {};
    return { today, takenToday: Number(t[today]) || 0, takenByDate: t };
  } catch (e) {
    logger.warn(`[order/receipt-schedule] 오늘 참여 수 미리 읽기 실패(오늘 칸 변경은 잠금) wo=${current.id}: ${e.message}`);
    return { today, takenToday: null, takenByDate: null };
  }
}
/** 일정 변경 저장의 **잠근 뒤** 재확인 훅(`_sourceUpdateWithManagerRepair` 의 beforeUpdate — L1 → 오더 행 뒤). 던지면 통째로 ROLLBACK(쓰기 0 · 원본 번호 그대로). */
function _scheduleBeforeUpdate(nextOptionsJson) {
  return async (client, locked) => {
    const RS = require('../utils/receiptSchedule');
    const curList = RS.normalizeSchedule(RS.readScheduleRaw(locked.product_options_json).raw).list;
    const nextList = RS.normalizeSchedule(RS.readScheduleRaw(nextOptionsJson).raw).list;
    let lt;
    try { lt = await require('../services/receiptPool.service').lockedScheduleTakenInTx(client, { workOrderId: locked.id }); }
    catch (e) {
      logger.warn(`[order/receipt-schedule] 잠근 뒤 참여 수 읽기 실패(통째로 거절) wo=${locked.id}: ${e.message}`);
      throw Object.assign(new Error('receipt_schedule_unreadable'), { scheduleLock: { reason: 'unreadable', date: _kstTodayYmd(), taken: null, error: RS.LOCK_MESSAGES.unreadable } });
    }
    const d = RS.scheduleChangeDecision(curList, nextList, { today: lt.today, takenToday: Number(lt.takenByDate[lt.today]) || 0, takenByDate: lt.takenByDate });
    if (!d.ok) throw Object.assign(new Error('receipt_schedule_locked'), { scheduleLock: d });
  };
}
/** 훅 둘을 차례로(앞이 던지면 뒤는 안 돈다). 하나도 없으면 null(종전 바이트 그대로). */
function _chainBefore(...fns) {
  const list = fns.filter(Boolean);
  if (!list.length) return null;
  return async (client, locked) => { for (const f of list) await f(client, locked); };
}
function _receiptLockBody(cur, lk, { pending = false } = {}) {
  const { receiptLockMessage } = require('../utils/receiptPool');
  const hitShape = !!(lk.receipt.length || lk.invalid.length || pending);
  const blocked = [...new Set([...lk.fields, ...(hitShape ? ['product_options_json'] : [])])];
  return { ok: false, code: 'receipt_source_locked', blocked_fields: blocked, receipt_locked: lk.receipt, receipt_invalid: lk.invalid,
    ...(pending ? { receipt_append_pending: true } : {}),
    work_order_id: cur.id,
    error: receiptLockMessage({ locked: lk.receipt, invalid: lk.invalid, topLabels: lk.fields.map(_sourceFieldLabel), pending }) };
}
const _receiptLockHit = lk => !!(lk && (lk.fields.length || lk.receipt.length || lk.invalid.length));
const _receiptHasChange = lk => !!(lk && ((lk.append && lk.append.length) || (lk.remove && lk.remove.length)));
/**
 * ★★★ 결정 444(6b) — 영수증을 뒤에 덧붙이거나(append) 아직 안 간 영수증을 빼는(remove) 저장의 **실행 준비** — 원본 수정(`PUT /intake/source/:id`)만 부른다.
 *   쓰기는 여기서 하지 않는다 — 돌려주는 `run.beforeUpdate` 를 `_sourceUpdateWithManagerRepair` 가 **같은 트랜잭션 안(오더 행 잠금 뒤 · 오더 UPDATE 앞)** 에서 부른다:
 *   줄·묶음·삭제·공고 총원·오더 UPDATE 중 하나라도 실패하면 전부 되돌아가고 원본 번호는 그대로다(인트라넷이 같은 번호로 다시 보낼 수 있다 · 번호 +1 규칙 불변).
 *   훅 안에서는 오더 행을 잠근 뒤 **다시 읽은 값**으로 판정 재료가 그대로인지 보고(`receipt_source_changed`), 빼는 영수증은 줄을 잠근 뒤 다시 읽어 간 것이 하나라도 있으면 통째로 거절한다.
 *   옛 수정·관리자 수정·공유 저장·양방향 연결 오더(apply)는 이번 단계에서 실행하지 않는다(pending 409 · 쓰기 0 — 인트라넷은 원본 수정만 쓴다).
 * @returns {Promise<{ respond: {status:number, body:object} } | { run: object }>}
 */
const RECEIPT_RUN_COLUMNS = Object.freeze(new Set(['product_options_json', 'recruit_count']));
/** 상품 구성에서 영수증 목록·장수(상품 인원)만 새 값으로 바꾼 옛 값 — 이것이 새 값과 「잠긴 모양」까지 같으면 영수증 말고는 바뀐 것이 없다. */
function _withNewReceipts(currentJson, nextJson) {
  try {
    const cur = JSON.parse(typeof currentJson === 'string' ? currentJson : JSON.stringify(currentJson));
    const nxt = JSON.parse(typeof nextJson === 'string' ? nextJson : JSON.stringify(nextJson));
    const ci = cur.findIndex(p => p && typeof p === 'object' && !p.closed), ni = nxt.findIndex(p => p && typeof p === 'object' && !p.closed);
    if (ci < 0 || ni < 0) return null;
    const _recv = { ...(cur[ci].receipt || {}), receipts: nxt[ni].receipt.receipts };
    // ★ 결정 485 — 일정은 영수증 말고 「잠긴 칸」 비교에서 뺀다(일정 변경은 일정 판정이 따로 본다 — 붙이기·빼기와 같은 저장에 섞여도 영수증 목록만 맞춘 비교가 되게)
    if (Object.prototype.hasOwnProperty.call(nxt[ni].receipt, 'schedule')) _recv.schedule = nxt[ni].receipt.schedule; else delete _recv.schedule;
    cur[ci] = { ...cur[ci], receipt: _recv, base: { ...(cur[ci].base || {}), count: nxt[ni].base && nxt[ni].base.count } };
    return JSON.stringify(cur);
  } catch (_) { return null; }
}
async function _receiptAppendStep({ current, b, optionsJson, lk }) {
  const rps = require('../services/receiptPool.service');
  const { RECEIPT_EDIT_MESSAGES: M } = require('../utils/receiptPool');
  const refuse = (code, error, extra = {}) => ({ respond: { status: 409, body: { ok: false, code, work_order_id: current.id, error, ...extra } } });
  const pending = () => ({ respond: { status: 409, body: _receiptLockBody(current, lk, { pending: true }) } });
  /* ① 양방향 연결 오더(apply) — 공유 저장(sharedPatch)이 자기 트랜잭션·스냅숏·발송함을 가진다. 6b-2(결정 444): 실행부(`apply`)는 **아래 한 함수** 하나이고,
        공유 저장은 같은 트랜잭션 안에서 그것을 부르기만 한다(`run.bidir` 표시 — 사본 0 · 연결 오더 판정은 원본 수정 길 한 곳). 스위치가 off·observe·비상이면 종전 길의 훅이 같은 함수를 부른다. */
  const _bidirLinked = current.bidir_state === 'on';   // (원본 수정 처리기의 「양방향 분기」 글자 순서 가드와 겹치지 않게 변수로 둔다)
  const _bidirApply = _bidirLinked && (await readBidirSwitch(pool)).in2rw === 'apply';
  // ② 작업담당을 같이 바꾸는 저장은 따로 — 담당 변경은 별도 길(`_intakeSourceManager`)이 한다
  if (_hasExplicitWorkManager(b) && !!_canonicalOriginalWorkManager(pickWorkManager(b))
      && _canonicalOriginalWorkManager(pickWorkManager(b)) !== _canonicalOriginalWorkManager(current.work_manager)) {
    return refuse('receipt_source_locked', M.with_manager, { blocked_fields: ['work_manager'] });
  }
  // ③ 영수증 말고 상품 구성의 다른 잠긴 칸이 같이 바뀌었으면 막는다(잠긴 모양 비교 유지 — 예전 일반 잠금과 같은 기준)
  const aligned = _withNewReceipts(current.product_options_json, optionsJson);
  if (aligned == null || _productOptionsLockedChanged(aligned, optionsJson)) {
    return { respond: { status: 409, body: _receiptLockBody(current, { ...lk, receipt: [...new Set([...lk.receipt, 'receipt_shape'])] }) } };
  }
  // ④ 덧붙이는 영수증의 작업표 줄 내용 = 접수가 줄을 만드는 계획 함수(처음부터 그 장수로 접수한 줄과 같게) — 트랜잭션 **밖**에서 미리(연결을 쥔 채 두 번째 연결을 부르지 않는다)
  let planRows = null;
  if (lk.append.length) {
    let made = null;
    try {
      made = await require('../services/sheetlessAccept.service').createSheetlessWorktable({
        workOrder: { ...current, product_options_json: optionsJson, recruit_count: _intOrZero(b.recruit_count), work_kind: 'receipt' }, tabName: current.linked_tab_name || '', by: 'receipt-edit' });
    } catch (e) { logger.warn(`[order/receipt] 덧붙이는 영수증 줄 계획 실패: ${e.message}`); }
    if (!made || !made.ok || !Array.isArray(made.receiptPoolSlots) || made.rows.length !== made.receiptPoolSlots.length) return refuse('receipt_pool_failed', M.plan_failed);
    planRows = new Map(made.receiptPoolSlots.map((s, i) => [String(s.fileId), { rowJson: made.rows[i].rowJson, optionText: made.rows[i].optionText, startDate: made.rows[i].startDate }]));
  }
  const expectedTotal = _intOrZero(b.recruit_count);
  const currentRevision = Number(current.source_revision || 0);
  const state = { run: null, sync: null };
  /* ★★★ 실행부 — **이 한 함수**가 줄·묶음·삭제·공고 총원을 쓴다(종전 길의 훅과 공유 저장이 같이 부른다 · 사본 0). 호출부가 오더 행을 이미 잠갔다.
     total = 이 저장이 정한 총 모집(영수증 장수 — 종전 길은 입구가 장수로 맞춘 값 · 공유 저장은 합친 다음 상태의 값). 영수증 수가 단일 출처 — 어긋나면 실행부가 던진다(전부 ROLLBACK). */
  const apply = async (client, locked, total = expectedTotal, writtenOptions = optionsJson) => {
    state.run = await rps.applyReceiptEditInTx(client, { workOrderId: locked.id, append: lk.append, removeFileIds: lk.remove.map(x => x.fileId), planRows, expectedTotal: total, by: 'intake-source' });
    try {
      state.sync = await require('../services/linkedRecruitQuota.service').syncWorkOrderRecruitTotalInTx(client, { workOrderId: locked.id, recruitTotal: total, lockedScope: null });
    } catch (e) {
      // ★ 결정 488 — 「인원을 나눌 모집 중 상품이 없다」는 실제 원인을 말한다(종전엔 이것까지 「작업표 줄 수가 영수증 장수와 안 맞는다」로 뭉갰다). 코드는 receipt_ 접두 유지(인트라넷이 접두로 읽는다).
      if (e && e.code === 'recruit_quota_no_active_option') throw new rps.ReceiptEditError('receipt_no_active_product', M.no_active_product, 409, { quota: e.code });
      if (e && /^recruit_quota_/.test(String(e.code || ''))) throw new rps.ReceiptEditError('receipt_table_mismatch', M.table_mismatch, 409, { quota: e.code });
      throw e;
    }
    // 마지막 문(PR #1908 리뷰) — 오더에 쓰려는 영수증 목록이 방금 맞춘 묶음과 같은 영수증들인가(다르면 전부 ROLLBACK · 요청한 변경이 조용히 사라지는 반쪽 저장 금지)
    await rps.assertListMatchesPool(client, locked.id, writtenOptions);
  };
  const beforeUpdate = async (client, locked) => {
    if (Number(locked.source_revision || 0) !== currentRevision) throw Object.assign(new Error('receipt_revision_race'), { receiptRace: true });
    // 오더 행을 잠근 뒤 다시 읽은 값이 판정 때와 같은가 — 다르면 다른 수정이 끼어든 것(통째로 거절)
    if (_sourceCanonicalJson(locked.product_options_json) !== _sourceCanonicalJson(current.product_options_json) || String(locked.recruit_count) !== String(current.recruit_count)) {
      throw new rps.ReceiptEditError('receipt_source_changed', M.source_changed);
    }
    await apply(client, locked);
  };
  const toIds = list => list.map(x => String(x.fileId));
  const afterUpdate = (client, saved) => rps.assertListMatchesPool(client, saved.id, saved.product_options_json);
  return { run: { beforeUpdate, afterUpdate, apply, bidir: _bidirApply, columns: RECEIPT_RUN_COLUMNS, state, from: lk.from, to: lk.to, appended: lk.append.length, removed: lk.remove.length,
    appendIds: toIds(lk.append), removeIds: toIds(lk.remove), candidates: lk.candidates } };
}
/** 훅이 던진 실패를 응답으로 — 원본 번호 경합 / 영수증 실행 거절. 그 밖은 null(호출부가 종전대로 던진다). */
async function _receiptEditFail(e, res, sourceReviewOrderId, source) {
  if (e && e.receiptRace) return await _sourceRevisionRaceResponse(res, sourceReviewOrderId, source);
  if (e && e.receiptEdit) return res.status(e.status || 409).json({ ok: false, code: e.code, error: e.message, ...(e.extra || {}) });
  if (e && e.scheduleLock) return res.status(409).json(require('../utils/receiptSchedule').scheduleLockBody(e.scheduleLock, e.workOrderId ? { work_order_id: e.workOrderId } : {}));   // ★ 결정 485 — 잠근 뒤 재확인이 일정 변경을 거절
  return null;
}
/** 커밋 뒤 — 작업표 장부 다시 만들기(실패는 경고만 · 덧붙이기·빼기는 이미 확정) + 응답에 싣는 사람이 읽는 안내(파일 번호 없음). */
async function _receiptRunAfterCommit(run) {
  if (!run || !run.state || !run.state.run) return {};
  try { await require('../services/sheetlessLedger.service').rebuildLedgers({ sheetId: run.state.run.sheetId, tabName: run.state.run.tabName, by: 'receipt-edit' }); }
  catch (e) { logger.warn(`[order/receipt] 덧붙이기·빼기 뒤 장부 다시 만들기 실패(반영은 끝남): ${e.message}`); }
  const info = { from: run.from, to: run.to, appended: run.appended, removed: run.removed };
  return { receipt_append: info, notice: require('../utils/receiptPool').receiptEditNotice(info) };
}

/**
 * ★★ 접수된 오더의 체험단 종류가 바뀌는 요청인가(2026-11-03).
 *   접수가 종류대로 작업표 열(블로그 3열·리뷰옵션)·자리표(Q&A)를 이미 깔았고 작업 종류(`tab_configs.work_kind`)는
 *   빈 값일 때만 채워져 다시 바뀌지 않는다. 종전 잠금(isSourceEditLocked)은 공고·광고주 연결 뒤에만 걸려,
 *   **접수만 되고 광고주·공고가 없는 오더**는 종류가 그대로 저장돼 오더와 작업표의 종류가 갈라질 수 있었다.
 *   ★ 삭제된 오더는 대상이 아니다(다른 잠금이 막는다). 보내지 않은 종류 = 리뷰(전체 갱신이 그렇게 쓴다).
 */
function _acceptedWorkKindChanged(order, nextKindRaw) {
  const o = order || {};
  if (!o.linked_tab_name || o.deleted_at) return false;
  const { normalizeWorkKind } = require('../utils/workKind');
  return normalizeWorkKind(nextKindRaw) !== normalizeWorkKind(o.work_kind);
}
const ACCEPTED_KIND_CHANGE_ERROR = '이미 접수돼 작업표가 만들어진 오더라 체험단 종류를 바꿀 수 없습니다 — 원래 종류로 되돌려 저장해 주세요.';

/**
 * ★★ 결정 332 — 접수된 오더의 체험단 종류 바꾸기(리뷰↔블로그 · 사용자 확정 2026-11-03).
 *   작업표가 그 종류로 이미 깔려 있어 「바꾸기」는 곧 **접수 되돌리기**다 — 손대지 않은 빈 작업(결정 254 판정 그대로)이면
 *   작업표·임시저장 공고를 지우고 오더를 「접수 대기」로 돌린 뒤, 바뀐 종류로 저장한다(리뷰웹에서 다시 접수).
 *   ★ 리뷰↔블로그만. Q&A 는 날짜별 자리표가 있어 대상이 아니다(종전 잠금 그대로).
 *   ★ 게시·완료·삭제된 오더는 대상이 아니다(공고가 리뷰어에게 보였다).
 */
const KIND_CHANGE_KINDS = new Set(['review', 'blog']);
const KIND_CHANGE_STATUSES = new Set(['reviewing', 'revision', 'rejected', 'await_chatroom']);
function _kindChangeShape(order) {
  const o = order || {};
  const { normalizeWorkKind } = require('../utils/workKind');
  const from = normalizeWorkKind(o.work_kind);
  const ok = !!o.linked_tab_name && !!o.linked_tab_sheet_id && !o.deleted_at
    && KIND_CHANGE_STATUSES.has(String(o.status || '')) && KIND_CHANGE_KINDS.has(from);
  return { ok, from };
}
const KIND_CHANGE_REASON_TEXT = {
  filled_rows: '작업표에 이미 사람이 들어와 있습니다',
  live_campaign: '공고가 이미 게시됐습니다',
  campaign_used: '공고에 신청·참여 기록이 있습니다',
  ambiguous_campaign: '이 작업에 연결된 공고가 여러 개입니다',
  live_work_order: '다른 오더가 같은 작업에 연결돼 있습니다',
  payment: '입금·정산 기록이 있습니다',
  trackb_settlement_links: '정산 연결이 있습니다',
  campaign_elsewhere: '연결된 공고가 다른 작업을 가리킵니다',
  not_registered: '작업표를 찾지 못했습니다',
  sheet_based: '구글시트로 만든 작업이라 여기서 지울 수 없습니다',
  status: '게시·완료된 오더입니다',
  check_failed: '확인 중 오류가 났습니다 — 잠시 뒤 다시 시도해 주세요',
};
function _kindChangeReasonText(reasons) {
  const list = (Array.isArray(reasons) ? reasons : []).map(r => KIND_CHANGE_REASON_TEXT[r] || '이미 진행된 기록이 있습니다');
  return [...new Set(list)].join(' · ');
}
/** 이 오더의 공고가 이 작업 바깥을 가리키는가 — 지우는 작업과 다른 곳에 묶인 공고는 손대지 않는다(fail-closed). */
async function _kindChangeCampaignElsewhere(q, order) {
  const { rows } = await q(
    `SELECT 1 FROM recruit_campaigns
      WHERE (id = NULLIF($1,'') OR NULLIF(source_work_order_id,'') = $2)
        AND NOT (${require('../services/workTabDelete.service').CAMPAIGN_TAB_SCOPE('', '$3', '$4')})
      LIMIT 1`,
    [String(order.linked_campaign_id || ''), String(order.id), String(order.linked_tab_sheet_id || ''), String(order.linked_tab_name || '')]);
  return rows.length > 0;
}
/** 읽기 전용 판정 — 수정 창이 리뷰↔블로그 탭을 열지 정한다. 조회 실패 = 못 바꿈(fail-closed). */
async function kindChangeVerdict(order) {
  const shape = _kindChangeShape(order);
  if (!order || !order.linked_tab_name) return { allowed: false, accepted: false, from: shape.from, reasons: [] };
  if (!shape.ok) return { allowed: false, accepted: true, from: shape.from, reasons: ['status'] };
  try {
    const q = (t, p) => pool.query(t, p);
    const reasons = await require('../services/workTabDelete.service').kindChangeReasons(q, {
      sheetId: order.linked_tab_sheet_id, tabName: order.linked_tab_name, selfOrderId: order.id });
    if (await _kindChangeCampaignElsewhere(q, order)) reasons.push('campaign_elsewhere');
    return { allowed: reasons.length === 0, accepted: true, from: shape.from, reasons: [...new Set(reasons)] };
  } catch (e) {
    logger.warn(`[order/kind-change] ${order.id} 판정 실패(바꿀 수 없음으로 접음): ${e.message}`);
    return { allowed: false, accepted: true, from: shape.from, reasons: ['check_failed'] };
  }
}

/**
 * ★★ Q&A체험단(결정 321 · 사용자 확정 2026-11-03) — 접수로 날짜별 자리표가 만들어진 오더인가.
 *   이런 오더는 **공고를 발행하기 전이라도** 건수·상품·하루 건수·공개 문구·시작일을 바꾸지 않는다
 *   (자리표·작업표 줄이 이미 그 값으로 깔렸다). 늘리려면 일정 끝 「추가 모집」으로 한다.
 *   ★ 리뷰·블로그 오더는 자리표가 없어 항상 false(= 종전 동작). 조회 실패 = 잠금(fail-closed — 어긋남보다 거절이 싸다).
 */
async function _qnaCalendarLocked(order) {
  const o = order || {};
  if (require('../utils/workKind').normalizeWorkKind(o.work_kind) !== 'qna' || !o.id) return false;
  // ★ 작업표가 연결됐으면(접수됨) 자리표 저장이 실패했어도 잠근다 — 재접수가 같은 값으로 자리표를 다시 깔 수 있어야 한다.
  if (o.linked_tab_name) return true;
  try {
    const { rows } = await pool.query('SELECT 1 FROM qna_slots WHERE work_order_id = $1 LIMIT 1', [o.id]);
    return rows.length > 0;
  } catch (e) {
    if (e && e.code === '42P01') return false;
    logger.warn(`[order] Q&A 자리표 조회 실패 — 접수 뒤 수정을 잠금(fail-closed): ${e.message}`);
    return true;
  }
}

/**
 * ★★ 이 작업오더가 "원본에서 내용을 못 고치는" 상태인가 — **판정 단일 출처**.
 *   접수(광고주 확정)·공고 연결·게시·완료·삭제 중 하나라도 걸리면 잠긴다.
 *   ★ 인트라넷 화면이 이 판정을 **따라 만들지 않는다** — 목록·상세 응답이 결과를 그대로 싣고
 *     화면은 그리기만 한다(규칙이 두 벌이면 "회색인데 저장되는" / "멀쩡한데 막히는" 이 생긴다).
 *   ★ 재료 중 `advertiser_id`·`deleted_at` 은 종전 목록 SELECT 에 없었다 — 그래서 인트라넷은
 *     저장해 보고 409 를 받아야 알 수 있었다(2026-09-21 신고).
 */
function isSourceEditLocked(order) {
  const o = order || {};
  return Boolean(o.deleted_at || o.status === 'done' || o.status === 'published'
    || o.linked_campaign_id || o.advertiser_id);
}

/**
 * 접수된 오더에서 **지금 고칠 수 있는 칸 목록**(화면이 나머지를 잠그는 재료).
 * ★ 잠기지 않았으면 `null` — "전부 가능" 과 "목록에 있는 것만 가능" 을 화면이 구분한다.
 * ★ 상품 구성(`product_options_json`)은 **키 단위로 일부만** 열려 있어 별도로 실어 보낸다.
 */
function sourceEditableFields(order) {
  if (!isSourceEditLocked(order)) return null;
  return {
    fields: SOURCE_EDIT_AFTER_ACCEPT.slice(),
    productOptionKeys: [...PRODUCT_OPTION_EDITABLE_KEYS],
  };
}

/** 접수된 오더에서 이 칸을 고칠 수 있나.
 *  ★★ **차단 판정(blockedChanges)과 저장 대상 선정(editable)이 같은 이 함수를 쓴다** —
 *    갈리면 "막히지도 않는데 저장도 안 되는" 조용한 무동작이 된다(저장했다고 답하면서 값을 버림). */
function _sourceEditAllowedAfterAccept(column, current, nextOptionsJson) {
  if (SOURCE_EDIT_AFTER_ACCEPT.includes(column)) return true;
  if (SOURCE_DERIVED_SUMMARY_COLUMNS.has(column)) return true;
  if (column === SOURCE_PARTIAL_JSON_COLUMN) {
    return !_productOptionsLockedChanged(current[SOURCE_PARTIAL_JSON_COLUMN], nextOptionsJson);
  }
  return false;
}

// Intranet review-order revisions use a source identity rather than the
// work-order id.  This deliberately updates only source-owned values: the
// receiving team keeps control of status, assignee, notes, sheet/tab links,
// and the advertiser/portal projection once it has been accepted.
/** ★ 1단계(2026-10-20) — 원본 수정 UPDATE 가 0행 = 읽은 뒤 그 사이 다른 요청이 먼저 처리했다(같은 번호 동시 전송 등).
 *  같은 시도(번호·키 같음)면 멱등 성공, 아니면 409 — 0행을 성공으로 접으면 저장 안 된 수정이 "전송됨" 이 된다. */
async function _sourceRevisionRaceResponse(res, sourceReviewOrderId, source) {
  const { rows } = await pool.query(
    'SELECT * FROM work_orders WHERE source_review_order_id = $1 LIMIT 1', [sourceReviewOrderId]);
  const cur = rows[0];
  if (cur && Number(cur.source_revision || 0) === source.sourceRevision
      && cur.intake_idempotency_key === source.idempotencyKey) {
    return res.json({ ok: true, data: cur, idempotent: true });
  }
  return res.status(409).json({
    ok: false,
    code: cur && Number(cur.source_revision || 0) === source.sourceRevision ? 'revision_already_applied' : 'revision_race',
    error: '같은 오더의 다른 수정이 먼저 처리됐습니다. 다시 시도해 주세요.',
    work_order_id: cur ? cur.id : null,
    source_revision: cur ? Number(cur.source_revision || 0) : null,
  });
}

/**
 * ★★ 결정 489 — 인트라넷 원본 수정이 오더의 계약(sales_id·quote_id·contract_number)을 바꿨으면 **정산 연결도 따라가게** 한다.
 *   「계약 후속 매칭」(부분 수정) · 전체 저장 · 양방향 저장 **세 저장 길 모두** 이 함수 하나를 부른다(사본 금지) —
 *   한 길만 부르면 나머지 길로 붙인 계약은 연결이 안 생겨 사람이 손으로 메우게 된다.
 * ★ 저장 **뒤에** 부른다 · fail-soft(절대 throw 없음 — 저장은 이미 끝났다) · 결과 코드를 응답 `settlement_link` 에 싣는다(가산).
 * ★ 값은 저장 직후의 **DB 행**에서 읽는다(양방향 저장은 겹친 칸을 「나중 저장」으로 합치므로 요청 값이 그대로 저장됐다고 가정하지 않는다).
 * ★ 계약이 안 바뀐 저장(안내 문구만 고침 등)은 건드리지 않는다 — 사람이 고친 연결을 매 저장마다 경고 로그로 흔들지 않는다.
 * @param prev  저장 **전** 오더 행(current) · @returns 'linked'|'already'|'relinked'|'kept_existing'|'failed'|null(할 일 없음)
 */
async function _settlementLinkAfterSourceEdit(prev, reason) {
  let client = null;
  try {
    /* ★ 같은 오더의 연결 보장은 **줄을 선다**(오더별 트랜잭션 잠금) — 잠금을 잡은 **뒤에** 저장된 행을 읽는다.
       잠금 없이 읽으면 겹친 두 수정(A→B 와 B→C)에서 먼저 읽은 쪽이 늦게 써서 옛 계약(B)으로 되돌려 놓을 수 있다.
       잠금 뒤에는 항상 「그 시점 DB 의 최신 계약」을 보므로 마지막 저장의 계약으로 수렴한다. */
    client = await pool.connect();
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`settlement_link:${prev.id}`]);
    const { rows } = await client.query(
      `SELECT sales_id, quote_id, contract_number, linked_tab_sheet_id, linked_tab_name FROM work_orders WHERE id = $1`, [prev.id]);
    const now = rows[0];
    const t = v => String(v == null ? '' : v).trim();
    let out = null;
    if (now && (t(prev.sales_id) !== t(now.sales_id) || t(prev.quote_id) !== t(now.quote_id) || t(prev.contract_number) !== t(now.contract_number))) {
      out = await ensureSettlementLinkForWorkOrder(client, {   // client = 이미 열린 트랜잭션 → 서비스가 SAVEPOINT 로 격리(실패해도 여기는 계속)
        sheetId: now.linked_tab_sheet_id, tabName: now.linked_tab_name,
        salesId: now.sales_id, quoteId: now.quote_id, contractNumber: now.contract_number,
        prevSalesId: prev.sales_id, reason,
      });
    }
    await client.query('COMMIT');
    return out;
  } catch (e) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) { /* 이미 끊김 */ } }
    logger.warn(`[order/source] 정산 연결 보장 실패(저장은 완료): ${e.message}`);
    return 'failed';
  } finally {
    if (client) client.release();
  }
}

/* ── 양방향 원본 수정(결정 275 · 3단계) ───────────────────────────────────────────────── */
/** 인트라넷 본문 → 공유 상태(저장 형태). 값 계산은 종전 원본 수정과 같은 `_sourceContentNextValues`(사본 0). */
function _sourceSharedMine(b, derived, source) {
  const v = _sourceContentNextValues(b, derived);
  const mine = {};
  for (const f of SHARED_FIELDS) if (Object.prototype.hasOwnProperty.call(v, f.key)) mine[f.key] = v[f.key];
  mine.product_options_json = v.product_options_json;
  mine.product_option = v.product_option;
  // Source preflight already aligned the product before restoring channels.
  // Preserve decision 285's summary rule as well: never accept IN names in RW.
  if (rawHasDualChannels(derived.optionsJson) && require('../services/sharedPatch.service').alignIntranetNames(
      { product_options_json: derived.optionsJson }, { product_options_json: b.product_options_json }, _bidirNameMap(b.bidir)).aligned) delete mine.product_option;
  mine.sales_id = String(b.sales_id || '').trim();
  mine.quote_id = String(b.quote_id || '').trim();
  mine.contract_number = String(b.contract_number || '').trim();
  mine.intranet_advertiser_id = source.intranetAdvertiserId;
  if (b.purchase_channel_custom !== undefined) mine.purchase_channel_custom = _isTrue(b.purchase_channel_custom);
  if (b.required_delivery_memo !== undefined) mine.required_delivery_memo = String(b.required_delivery_memo || '').trim();
  { const s = _shipCouponForStore(b); for (const k of ['shipping_fee_type', 'shipping_fee', 'agreed_coupon']) if (s[k] !== null) mine[k] = s[k]; }   // 결제금액 규칙(2026-12-07) — 보냈을 때만
  // ★ 5단계 — 금액은 **보냈을 때만**(blank-only): 빈 칸을 0원으로 읽으면 리뷰비 칸을 비운 저장 한 번에 리뷰비가 0원이 되고
  //   지난 참여 금액 고정까지 돈다. 결제합계도 안 보냈으면 리뷰웹이 차이로 계산한다.
  const blank = v => v === undefined || v === null || String(v).trim() === '';
  if (blank(b.review_fee)) delete mine.review_fee;
  if (blank(b.pay_amount)) delete mine.pay_amount;
  // 상품 구성을 안 보낸 저장(인트라넷이 리뷰웹 상품 구성과 짝을 못 지어 금액 칸을 잠근 경우) = 상품 구성은 그대로.
  //   빈 글자로 읽으면 "상품을 전부 지웠다" 로 판정된다.
  if (b.product_options_json === undefined || b.product_options_json === null) { delete mine.product_options_json; delete mine.product_option; }
  return mine;
}

/** 같은 트랜잭션 안에서 원본 번호 규칙(결정 262)을 그대로 검사한다 — 잠근 행 기준. */
function _sourceRevisionPreHook(source) {
  return async (client, wo) => {
    const cur = Number(wo.source_revision || 0);
    if (cur === source.sourceRevision && wo.intake_idempotency_key === source.idempotencyKey) {
      return { status: 200, body: { ok: true, data: wo, idempotent: true } };
    }
    if (source.sourceRevision <= cur) {
      return { status: 409, body: { ok: false,
        code: source.sourceRevision === cur ? 'revision_already_applied' : 'revision_stale',
        error: '이미 처리된 원본 버전입니다. 최신 원본을 다시 확인해 주세요.', work_order_id: wo.id, source_revision: cur } };
    }
    if (source.sourceRevision !== cur + 1) {
      return { status: 409, body: { ok: false, code: 'revision_gap',
        error: '원본 리뷰오더 버전이 순서대로 전달되지 않았습니다.', work_order_id: wo.id, source_revision: cur } };
    }
    return null;
  };
}

function _canonicalOriginalWorkManager(raw) {
  const value = String(raw == null ? '' : raw).trim();
  const mapped = mapWorkManager(value);
  if (mapped === '기타') return '기타';   // 결정 374 — 만두·망고 둘 다 아닌 작업(인트라넷 작업담당 「기타」)
  if (mapped === '만두') return '박세희';
  if (mapped === '망고') return '박은비';
  if (isUndecidedWorkManager(value)) return '랜덤';
  return '';
}

function _hasExplicitWorkManager(body = {}) {
  return ['work_manager', 'worker', 'work_staff', '작업담당'].some(k => Object.prototype.hasOwnProperty.call(body, k))
    || /작업\s*담당\s*[:：]/.test([body.special_notes, body.review_guide, body.product_option].filter(Boolean).join('\n'));
}

function _sourceManagerCapability(body = {}) {
  const bid = body.bidir && typeof body.bidir === 'object' && !Array.isArray(body.bidir) ? body.bidir : null;
  return !!(bid && (bid.manager === 1 || bid.manager === true || bid.manager === '1'));
}

// Manager-only routing must account for the contract fields intentionally omitted by
// _sourceContentChanges (that helper serves the accepted-order content lock).
function _sourceManagerOtherChanges(current, b, derived, source) {
  const changes = _sourceContentChanges(current, b, derived).filter(column => column !== 'work_manager');
  const contract = {
    sales_id: String(b.sales_id || '').trim(),
    contract_number: String(b.contract_number || '').trim(),
    quote_id: String(b.quote_id || '').trim(),
    intranet_advertiser_id: source.intranetAdvertiserId,
  };
  return changes.concat(Object.keys(contract).filter(column =>
    _sourceCompareValue(column, contract[column]) !== _sourceCompareValue(column, current[column])));
}

async function _intakeSourceManager(res, { b, source, current, optionsJson, deliveryType, courierProxy, requester }) {
  const bid = b.bidir;
  const manager = _canonicalOriginalWorkManager(pickWorkManager(b));
  if (!manager) return res.status(400).json({ ok: false, code: 'manager_value_invalid', error: '작업담당은 박세희·박은비·랜덤·기타 중에서 골라 주세요.' });
  const contentChanges = _sourceManagerOtherChanges(current, b, { optionsJson, deliveryType, courierProxy }, source);
  if (contentChanges.length) return res.status(400).json({ ok: false, code: 'split_save', fields: contentChanges,
    error: '양방향 동기화가 꺼진 동안에는 작업담당과 다른 변경을 함께 저장할 수 없습니다. 다른 내용부터 따로 저장한 뒤 다시 시도해 주세요.' });
  const rawBase = bid.base_sync_version !== undefined ? bid.base_sync_version : b.manager_base_version;
  const baseVersion = Number(rawBase);
  const out = await applySharedPatch({
    workOrderId: current.id,
    mine: { work_manager: manager },
    baseVersion,
    origin: 'intranet_manager',
    managerOnly: true,
    actor: requester || '인트라넷',
    preHook: _sourceRevisionPreHook(source),
    extraSets: {
      source_revision: source.sourceRevision,
      intake_idempotency_key: source.idempotencyKey,
      intranet_advertiser_name: source.intranetAdvertiserName,
      intranet_advertiser_contact: source.intranetAdvertiserContact,
      intranet_advertiser_business_number: source.intranetAdvertiserBusinessNumber,
    },
  });
  if (out.status === 200 && out.body && out.body.ok && !out.body.idempotent && out.body.data) {
    _emitWorkOrderNew(out.body.data, { event: 'source_manager_edit', source_revision: source.sourceRevision });
  }
  if (out.status === 200 && out.body && !out.body.data) out.body.data = current;
  // Acknowledge only the manager value proven by the locked save (including exact retries).
  // Never acknowledge the full shared snapshot for this partial source edit.
  if (out.status === 200 && out.body?.ok && out.body.data
      && _canonicalOriginalWorkManager(out.body.data.work_manager) === manager) {
    out.body.manager_ack_version = Number(out.body.data.sync_version || 0);
  }
  const sent = res.status(out.status).json(out.body);
  _scheduleAutoManagerAfterSource(out, current, b);
  return sent;
}

/** 결정 395 — 원본 수정이 작업담당을 「정해진 값 → 랜덤」으로 바꿨으면 커밋 뒤 자동 배정을 건다(응답은 이미 나갔다 ·
 *  이미 랜덤·빈 값이던 오더의 다른 수정은 소급하지 않는다 · 같은 요청 재전송(멱등)은 다시 걸지 않는다).
 *  ★ 요청 **원문**도 정확한 랜덤이어야 한다(PR #1859 리뷰 P2) — 저장 정규화(_canonicalOriginalWorkManager)는 부분 일치라
 *    사람 이름 「이미정」도 랜덤으로 접는다. 접힌 저장값만 보면 사람 이름을 자동 배정으로 덮는다. */
function _scheduleAutoManagerAfterSource(out, current, b) {
  try {
    const auto = require('../services/autoWorkManager.service');
    if (out && out.status === 200 && out.body && out.body.ok && !out.body.idempotent && out.body.data
        && current && out.body.data.id === current.id
        && _hasExplicitWorkManager(b || {}) && isExactUndecidedWorkManager(pickWorkManager(b || {}))
        && auto.changedToUndecided(current.work_manager, out.body.data.work_manager)) {
      auto.scheduleAutoAssign(current.id, { reason: 'source_revision' });
    }
  } catch (e) {
    logger.warn(`[order/auto-manager] ${current && current.id} 자동 배정 예약 실패(원본 수정은 유지): ${e.message}`);
  }
}

/** 구 인트라넷 전체 저장이 담당자까지 보냈지만 그 칸은 읽기 전용이었던 경우,
 * 원본 버전 갱신과 현재 담당자 재전송을 한 DB 트랜잭션으로 묶는다. */
async function _sourceUpdateWithManagerRepair(sql, params, { current, managerValue, beforeUpdate = null, afterUpdate = null }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL lock_timeout = '5s'`);
    await client.query(`SET LOCAL statement_timeout = '10s'`);
    await require('../services/linkedRecruitQuota.service').lockWorkOrderCampaigns(client, [current.id]);
    const { rows: locked } = await client.query('SELECT * FROM work_orders WHERE id = $1 FOR UPDATE', [current.id]);
    // ★ 결정 444(6b) — 영수증 덧붙이기·빼기: 오더 행 잠금 뒤 · UPDATE 앞 · 같은 트랜잭션. 던지면 아래 catch 가 통째로 되돌린다. 기본값(null)이면 종전 바이트 그대로.
    if (beforeUpdate && locked[0]) await beforeUpdate(client, locked[0]);
    const repair = locked[0] && managerValue !== undefined
      && _canonicalOriginalWorkManager(managerValue) !== _canonicalOriginalWorkManager(locked[0].work_manager);
    // Both the write and recovery decision use the locked latest record, never the route pre-read.
    const repairSql = repair ? sql.replace(/updated_at\s*=\s*NOW\(\)/i,
      `sync_version = GREATEST(sync_version + 1, (EXTRACT(EPOCH FROM clock_timestamp()) * 1000000)::bigint), updated_at = NOW()`) : sql;
    const result = await client.query(repairSql, params);
    const saved = result.rows && result.rows[0];
    if (!saved) { await client.query('ROLLBACK'); return { rows: [] }; }
    // ★ 결정 444(PR #1908 리뷰) — 영수증 실행: **실제로 쓰인 행**의 영수증 목록이 방금 맞춘 묶음과 같은지 COMMIT 앞에서 마지막으로 본다(다르면 ROLLBACK · 반쪽 저장 금지)
    if (afterUpdate) await afterUpdate(client, saved);
    if (!repair) { await client.query('COMMIT'); return result; }
    await client.query(
      `INSERT INTO work_order_shared_snapshots (work_order_id, sync_version, origin, op_id, state, actor)
       VALUES ($1, $2, 'rw_manager_repair', '', $3::jsonb, '인트라넷 이전 화면')`,
      [saved.id, Number(saved.sync_version), JSON.stringify(require('../services/sharedPatch.service').readSharedState(saved))]);
    await client.query(
      `INSERT INTO shared_sync_outbox (work_order_id, sync_version, view_scope)
       VALUES ($1, $2, 'manager')`, [saved.id, Number(saved.sync_version)]);
    await client.query('COMMIT');
    return { rows: [saved] };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* 원 오류 보존 */ }
    throw err;
  } finally { client.release(); }
}

/** 결정 285 — 인트라넷 수정 창이 보낸 상품 이름 짝 `bidir.rw_names`({인트라넷 이름: 리뷰웹 이름}). 모양이 틀리면 없음(종전 판정). */
function _bidirNameMap(bid) {
  const m = bid && bid.rw_names;
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  const out = {};
  let n = 0;
  for (const [k, v] of Object.entries(m)) {
    if (n >= 200) break;
    const key = String(k || '').trim(), val = typeof v === 'string' ? v.trim() : '';
    if (key && val && key.length <= 300 && val.length <= 300) { out[key] = val; n += 1; }
  }
  return n ? out : null;
}

async function _intakeSourceBidir(res, { b, source, current, optionsJson, deliveryType, courierProxy, requester, receiptRun = null }) {
  const bid = (b.bidir && typeof b.bidir === 'object' && !Array.isArray(b.bidir)) ? b.bidir : null;
  // ★ 기준 버전이 없으면 저장하지 않는다 — 기준 없이 쓰면 그 사이 리뷰웹에서 고친 값을 조용히 덮는다.
  //   구버전 인트라넷(bidir 블록 없음)은 마지막으로 받아 간 버전(intranet_acked_version)을 기준으로 쓴다.
  const baseVersion = Number(bid && bid.base_sync_version) || Number(b.manager_base_version) || Number(current.intranet_acked_version) || 0;
  if (!baseVersion) {
    return res.status(409).json({ ok: false, code: 'edit_base_required', work_order_id: current.id,
      error: '리뷰웹과 연결된 오더입니다. 수정 창을 닫고 다시 열어 주세요.' });
  }
  /* ★★ 240 — 혼합 유형별 리뷰비는 **양방향 공유 칸이 아니다**(공고가 만들어진 뒤 정본은 공고 · 위 `_deliveryFeeMixJson` 주석).
     공유 저장은 공유 칸만 읽으므로 이 칸이 바뀐 저장을 그냥 흘리면 **200 ok 인데 값이 버려진다**(135 부속정보와 같은 사고) →
     값이 실제로 달라졌으면 409 로 "공고에서 고쳐 달라" 고 말한다. 같은 값 재전송·안 보낸 옛 창은 통과(fail-open). */
  if (b.delivery_review_fee_mix !== undefined && deliveryBaseType(deliveryType) === '혼합'   // 혼합이 아니게 바뀐 저장은 옛 값이 남아도 쓰는 곳이 없다(공고·입금은 혼합일 때만 읽는다)
      && _sourceCompareValue('delivery_review_fee_mix', _deliveryFeeMixJson(b, deliveryType))
         !== _sourceCompareValue('delivery_review_fee_mix', current.delivery_review_fee_mix)) {
    return res.status(409).json({ ok: false, code: 'delivery_fee_mix_locked', work_order_id: current.id,
      error: '리뷰웹과 연결된 오더라 실배송·빈박스 유형별 리뷰비는 여기서 바꿀 수 없습니다. 리뷰웹시스템 모집공고에서 고쳐 주세요.' });
  }
  const m = _sourceSharedMine(b, { optionsJson, deliveryType, courierProxy }, source);
  // 담당자 capability 가 있는 새 창만 공유 저장 본체에 담당자를 포함한다.
  // 이전 창의 전체 저장은 담당자 원장을 보존하고 아래 repair flag 로 같은 트랜잭션에서 좁게 되돌려 보낸다.
  if (_sourceManagerCapability(b) && _hasExplicitWorkManager(b) && _canonicalOriginalWorkManager(m.work_manager)) m.work_manager = _canonicalOriginalWorkManager(m.work_manager);
  else delete m.work_manager; // 빈 값은 지정 해제가 아니라 변경 없음 — 해제는 명시적인 '랜덤'만.
  // 인트라넷 수정 창이 리뷰웹 상품 구성과 짝을 못 지어 금액 칸을 잠갔다(`bidir.skip_products`) — 그 저장의 상품 구성·합계·요약은 받지 않는다.
  //   인트라넷 사본은 옛 금액일 수 있어 그대로 받으면 리뷰웹 금액이 되돌아간다(검토 2026-10-20).
  /* ★★ 결정 392(Q7-d·e · 완화 금지) — 단, **조용히 버리지 않는다**: 창이 상품 칸을 고쳤다고 알리면(bidir.products_edited) 409,
     표시가 없는 옛 창이라도 보낸 단계가 리뷰웹 단계와 다르면 409. 상품 칸을 안 고친 저장만 종전대로 상품 구성을 무시하고 나머지를 받는다. */
  if (bid && (bid.skip_products === 1 || bid.skip_products === true)) {
    if (bid.products_edited === 1 || bid.products_edited === true || bid.products_edited === '1') {
      return res.status(409).json({ ok: false, code: 'products_unmatched_edit', work_order_id: current.id,
        error: '이 수정 창은 리뷰웹 상품 구성과 짝을 못 지어 상품 칸 수정을 보낼 수 없습니다. 상품 칸은 그대로 두고 저장하면 나머지는 전달됩니다.' });
    }
    if (m.product_options_json !== undefined) {
      const { qtyTiersPrint } = require('../services/productOptions.service');
      // 읽지 못하는 글자(옛 글자형·깨짐)는 단계를 담을 수 없다 = 「단계 없음」으로 본다 — 깨진 데이터 오더의 종전 저장(상품 구성 무시 200)을 새로 막지 않는다
      const sent = qtyTiersPrint(m.product_options_json) || '[]', now = qtyTiersPrint(current.product_options_json) || '[]';
      if (sent !== now) {
        return res.status(409).json({ ok: false, code: 'quantity_tiers_unmatched_window', work_order_id: current.id,
          error: '리뷰웹 상품과 짝을 못 지은 창이라 구매수량 단계를 바꿀 수 없습니다. 단계를 원래대로 두고 저장하면 나머지 수정은 전달됩니다.' });
      }
    }
    delete m.product_options_json; delete m.product_option; delete m.pay_amount;
  }
  const out = await applySharedPatch({
    workOrderId: current.id,
    mine: m,
    baseVersion,
    origin: 'intranet',
    opId: bid && bid.op_id ? String(bid.op_id).slice(0, 120) : '',
    actor: requester || '인트라넷',
    forceMine: bid && Array.isArray(bid.force_mine) ? bid.force_mine.map(String).slice(0, 200) : [],
    nameMap: _bidirNameMap(bid),   // 결정 285 — 상품 이름은 시스템마다 따로
    conflictPolicy: 'last_writer',   // 겹친 칸 = 나중에 저장한 값 + 덮인 값 알림(사용자 확정 2026-10-20)
    // ★ 5단계: 금액(리뷰비·상품 금액)은 금액을 아는 인트라넷(수신·수정 창이 금액을 받는 판)만 쓴다 — 옛 인트라넷은 옛 사본 금액을 늘 다시 보낸다.
    moneyCapable: !!(bid && (bid.money === 1 || bid.money === true || bid.money === '1')),
    // ★ 6단계: 선택지 가이드도 같은 장치 — 가이드를 받는 인트라넷만(옛 인트라넷은 옛 사본 가이드를 다시 보낸다)
    guideCapable: !!(bid && (bid.guide === 1 || bid.guide === true || bid.guide === '1')),
    // ★ 7단계-②: 인원·일건수도 같은 장치 — 인원을 받는 인트라넷만(옛 인트라넷은 잠긴 인원 칸의 옛 사본 값을 다시 보낸다)
    countsCapable: !!(bid && (bid.counts === 1 || bid.counts === true || bid.counts === '1')),
    // ★ 7단계-③: 주말 제외도 같은 장치 — 주말을 받는 인트라넷만(옛 인트라넷은 잠긴 주말 칸의 옛 사본 값을 다시 보낸다)
    weekendsCapable: !!(bid && (bid.weekends === 1 || bid.weekends === true || bid.weekends === '1')),
    // ★ 7단계-④: 상품·옵션 더하기·지우기는 그것을 아는 인트라넷 창만(옛 창은 그 버튼이 잠겨 있다 — 보내면 종전처럼 409)
    structureCapable: !!(bid && (bid.structure === 1 || bid.structure === true || bid.structure === '1')),
    // ★ 7단계-④ ③: 이름 바꾸기도 그것을 아는 창만(원래 이름 prev_name/prev_label 을 싣는 창)
    renameCapable: !!(bid && (bid.rename === 1 || bid.rename === true || bid.rename === '1')),
    // ★ 7단계-④ ④: 리뷰타입(한 종류 ↔ 섞어 쓰기 · 섞는 종류)도 그것을 아는 창만
    reviewTypeCapable: !!(bid && (bid.reviewtype === 1 || bid.reviewtype === true || bid.reviewtype === '1')),
    // ★ 7단계-④ ⑤: 배송 한 종류 바꾸기도 그것을 아는 창만(옛 창은 잠긴 배송 칸의 옛 사본 값을 다시 보낸다 — 받지 않는다)
    deliveryCapable: !!(bid && (bid.delivery === 1 || bid.delivery === true || bid.delivery === '1')),
    // ★ 7단계-④ ⑤-3: 옵션 있음↔없음도 그것을 아는 창만(옛 창은 방식 칸이 잠겨 있다 — 보내면 종전처럼 409)
    modeCapable: !!(bid && (bid.mode === 1 || bid.mode === true || bid.mode === '1')),
    // ★ 결정 392(R1): 구매수량 단계 고치기도 그것을 아는 창만(리뷰웹 판정 칸 qty_tiers_edit 를 받은 창 — 옛 창은 단계를 저장본으로 고정해 보낸다 · 보내면 종전 409)
    tiersCapable: !!(bid && (bid.tiers === 1 || bid.tiers === true || bid.tiers === '1')),
    // ★ 결정 485: 영수증 참여 일정도 그것을 아는 창만(옛 창은 낡은 사본의 일정을 다시 보낸다 — 위에서 이미 기존 일정으로 바꿔 넣었다 · 일정이 바뀌면 이 표시가 있어야 고친다)
    scheduleCapable: !!(bid && (bid.receipt_schedule === 1 || bid.receipt_schedule === true || bid.receipt_schedule === '1')),
    managerRepairValue: !_sourceManagerCapability(b) && _hasExplicitWorkManager(b) ? pickWorkManager(b) : undefined,
    preHook: _sourceRevisionPreHook(source),
    receiptRun: receiptRun && receiptRun.bidir ? receiptRun : null,   // ★ 결정 444(6b-2) — 영수증 덧붙이기·빼기는 같은 실행부를 공유 저장 트랜잭션 안에서 부른다
    extraSets: {
      source_revision: source.sourceRevision,
      intake_idempotency_key: source.idempotencyKey,
      intranet_advertiser_name: source.intranetAdvertiserName,
      intranet_advertiser_contact: source.intranetAdvertiserContact,
      intranet_advertiser_business_number: source.intranetAdvertiserBusinessNumber,
    },
  });
  if (out.status === 200 && out.body && out.body.ok && !out.body.idempotent && out.body.data) {
    _emitWorkOrderNew(out.body.data, { event: 'source_bidir_edit', source_revision: source.sourceRevision });
  }
  if (out.status === 200 && out.body && !out.body.data) out.body.data = current;   // 인트라넷은 응답의 작업오더 ID 를 읽는다
  if (out.status === 200 && out.body && out.body.ok && receiptRun && receiptRun.bidir) Object.assign(out.body, await _receiptRunAfterCommit(receiptRun));   // 커밋 뒤 장부 다시 만들기 + 안내(실행 안 했으면 {})
  if (out.status === 200 && out.body && out.body.ok && !out.body.idempotent) {   // ★ 결정 489 — 계약이 바뀐 저장이면 정산 연결도(결과는 응답에 가산)
    const settlementLink = await _settlementLinkAfterSourceEdit(current, 'source_bidir');
    if (settlementLink) out.body.settlement_link = settlementLink;
  }
  const sent = res.status(out.status).json(out.body);
  _scheduleAutoManagerAfterSource(out, current, b);   // 결정 395 — 공유 저장이 작업담당을 랜덤으로 바꾼 경우만
  return sent;
}

/** 관찰 모드 — 판정만 하고 기록한다(쓰기 0). 실패해도 종전 경로를 막지 않는다. */
async function _observeSourceBidir({ b, current, optionsJson, deliveryType, courierProxy }) {
  try {
    const bid = (b.bidir && typeof b.bidir === 'object') ? b.bidir : null;
    const baseVersion = Number(bid && bid.base_sync_version) || Number(current.intranet_acked_version) || Number(current.sync_version) || 0;
    const { rows } = await pool.query('SELECT state FROM work_order_shared_snapshots WHERE work_order_id = $1 AND sync_version = $2', [current.id, baseVersion]);
    if (!rows.length) { logger.info(`[bidir/observe] ${current.id} 기준 스냅숏 없음(버전 ${baseVersion})`); return; }
    const { planSharedPatch } = require('../utils/sharedPatchPlan');
    const svc = require('../services/sharedPatch.service');
    // 결정 285 — 실제 저장(applySharedPatch)과 같이 인트라넷 이름을 리뷰웹 이름으로 되돌린 뒤 판정한다
    const mine = svc.alignIntranetNames(rows[0].state, _sourceSharedMine(b, { optionsJson, deliveryType, courierProxy }, normalizeReviewOrderSourceContract(b)), _bidirNameMap(bid)).mine;
    const plan = planSharedPatch({ base: rows[0].state, mine, theirs: svc.readSharedState(current), origin: 'intranet' });
    logger.info(`[bidir/observe] ${current.id} 쓰기 ${plan.writes.length} · 충돌 ${plan.conflicts.length} · ${[...plan.writes, ...plan.conflicts].map(x => x.path).join(', ').slice(0, 300)}`);
  } catch (e) {
    logger.warn(`[bidir/observe] ${current.id} 판정 실패(종전 경로 계속): ${e.message}`);
  }
}

async function _intakeSourceRevisionHandler(req, res, next) {
  try {
    await _ensureTables();
    const b = req.body || {};
    const expected = process.env.ORDER_INTAKE_KEY;
    if (!expected) {
      return res.status(503).json({ ok: false, error: 'intake key is not configured (ORDER_INTAKE_KEY).' });
    }
    const key = b.intakeKey || req.headers['x-intake-key'];
    if (!_intakeKeyMatches(key, expected)) {
      return res.status(401).json({ ok: false, error: 'Unauthorized.' });
    }
    if (!b.title || !String(b.title).trim()) {
      return res.status(400).json({ ok: false, error: '작업명은 비워둘 수 없습니다.' });
    }
    // ★★ 결정 404 — 새 오더와 같은 문(아직 준비 안 된 종류로 바꾸기). 결정 332 종류 바꾸기(작업표 삭제)보다 **앞**이라 아무것도 지우지 않는다.
    if (!isWorkKindReady(b.work_kind)) return res.status(409).json(workKindNotReadyBody(b.work_kind));

    let source;
    try {
      source = normalizeReviewOrderSourceContract(b);
    } catch (err) {
      if (err instanceof SourceContractError) {
        return res.status(400).json({ ok: false, error: err.message });
      }
      throw err;
    }
    const sourceReviewOrderId = String(req.params.sourceReviewOrderId || '').trim();
    if (!source || source.sourceReviewOrderId !== sourceReviewOrderId) {
      return res.status(400).json({ ok: false, error: '원본 리뷰오더 ID가 요청 경로와 일치해야 합니다.' });
    }
    try {
      normalizedProductOptions.set(b, _normalizeRequestProductOptions(b, {
        requireStructured: source.workboardSchemaVersion === 2,
      }).json);
    } catch (err) {
      if (err instanceof ProductOptionsError) {
        return res.status(400).json({ ok: false, code: err.code, error: err.message });
      }
      throw err;
    }
    // ★★ 결정 420 Q2 — 영수증리뷰: 모집 인원·상품 인원 = 붙인 영수증 장수(옵션 읽기·잠금 비교 전).
    _followReceiptRecruit(b);
    {   // ★ 결정 485 — 참여 일정(receipt.schedule) 모양이 틀리면 저장 전에 거절한다(영수증 오더만 · 일정 키가 없으면 종전 그대로)
      const bad = _receiptScheduleShapeError(b.work_kind, b.product_options_json !== undefined ? _requestOptionsJson(b) : '');
      if (bad) return res.status(400).json({ ok: false, code: bad.code, error: bad.message });
    }
    try {
      assertSupportedWorkboardSchemaVersion(source.workboardSchemaVersion);
    } catch (err) {
      if (err instanceof WorkboardSchemaError) {
        return res.status(409).json({ ok: false, code: err.code, error: err.message });
      }
      throw err;
    }

    const { rows: currentRows } = await pool.query(
      `SELECT * FROM work_orders WHERE source_review_order_id = $1 LIMIT 1`,
      [sourceReviewOrderId]
    );
    let current = currentRows[0];
    if (!current) {
      return res.status(404).json({ ok: false, error: '수정할 원본 작업오더를 찾을 수 없습니다.' });
    }
    let optionsJson = _requestOptionsJson(b);
    // 결정 285: identify the RW product BEFORE either omitted per-product
    // field is restored; IN's independent display name is not a deletion.
    if (rawHasDualChannels(current.product_options_json) && optionsJson) {
      optionsJson = require('../services/sharedPatch.service').alignIntranetNames(
        { product_options_json: current.product_options_json },
        { product_options_json: optionsJson }, _bidirNameMap(b.bidir)).mine.product_options_json;
    }
    // ★ 결정 333 — 상품별 유입방식을 모르는 옛 인트라넷 창은 그 키를 빼고 보낸다 → 저장된 값을 그대로 둔다(공유 저장·종전 경로 둘 다 이 값을 쓴다).
    if (optionsJson && !require('../utils/unitInflow').inflowCapable(b)) {
      optionsJson = require('../utils/unitInflow').keepUnitInflowTypes(current.product_options_json, optionsJson);
    }
    try {
      const edit = { ...b, product_options_json: optionsJson };
      _prepareDualEditProductOptions(current, edit);
      optionsJson = edit.product_options_json;
    } catch (err) {
      if (err instanceof ProductOptionsError) return res.status(400).json({ ok: false, code: err.code, error: err.message });
      throw err;
    }
    /* ★★ 결정 485 — 「모름 = 유지」: 일정 키가 없는 저장(일정을 모르는 옛 인트라넷)은 기존 일정을 지우지 않는다.
       연결(bidir) 오더는 **새 창 표시(`bidir.receipt_schedule`)가 있는 창의 일정만** 받는다 — 표시 없는 옛 창이 낡은 사본의 일정을 보내도 무시하고 기존 일정을 보존한다.
       빈 배열 = 「지움」(그래도 지난 날이 있으면 아래 판정이 잠근다). */
    if (optionsJson && require('../utils/workKind').isReceiptKind(current.work_kind)) {
      const _sb = (b.bidir && typeof b.bidir === 'object' && !Array.isArray(b.bidir)) ? b.bidir : null;
      const _scheduleMark = !!(_sb && (_sb.receipt_schedule === 1 || _sb.receipt_schedule === true || _sb.receipt_schedule === '1'));
      const carried = require('../utils/receiptSchedule').carryScheduleForward(current.product_options_json, optionsJson, { applyIncoming: _scheduleMark || current.bidir_state !== 'on' });
      if (carried.kept) { optionsJson = carried.json; logger.info(`[order/receipt-schedule] ${current.id} 일정 키 없음/옛 창 — 기존 일정 유지`); }
    }
    const deliveryType = _canonicalDeliveryType(b.delivery_type, b.courier_proxy);
    const courierProxy = _courierProxyFromDelivery(deliveryType, b.courier_proxy);
    {
      // ★ 240 — 접수와 같은 문(혼합인데 유형별 리뷰비가 깨져 왔으면 저장하지 않는다 · 안 보낸 옛 인트라넷은 통과).
      const feeMixError = _deliveryFeeMixError(b, deliveryType);
      if (feeMixError) return res.status(400).json({ ok: false, code: 'delivery_fee_mix_invalid', error: feeMixError });
    }

    if (Number(current.workboard_schema_version || LEGACY_WORKBOARD_SCHEMA_VERSION) !== source.workboardSchemaVersion) {
      return res.status(409).json({ ok: false, code: 'workboard_schema_immutable', error: '작업표 규격은 원본 작업오더 생성 후 변경할 수 없습니다.', work_order_id: current.id });
    }
    if (!sourceWorkLineageMatches(current, source)) {
      return res.status(409).json({ ok: false, code: 'work_round_immutable', error: '기존 작업오더의 작업 계열과 차수는 수정할 수 없습니다. 차수 추가를 사용하세요.', work_order_id: current.id });
    }
    /* ★★ 결정 332 — 접수된 리뷰↔블로그 오더의 종류 바꾸기 = 손대지 않은 빈 작업이면 접수 되돌리기.
       작업표·임시저장 공고 삭제 + 오더를 「접수 대기」로 되돌리기를 **한 트랜잭션**으로 하고(오더 되돌리기는 번호가 그대로일 때만),
       성공하면 오더를 다시 읽어 아래 종전 전체 저장으로 바뀐 종류를 쓴다. 걸리는 게 있으면 아무것도 지우지 않고 409.
       ★ 번호가 정확히 +1 인 요청만 — 낡은·중복 요청이 작업표를 지우면 안 된다(아래 번호 검사보다 먼저 오므로 여기서 본다). */
    {
      const { normalizeWorkKind } = require('../utils/workKind');
      const shape = _kindChangeShape(current);
      const nextKind = normalizeWorkKind(b.work_kind);
      if (shape.ok && nextKind !== shape.from && KIND_CHANGE_KINDS.has(nextKind)
          && source.sourceRevision === Number(current.source_revision || 0) + 1) {
        /* ★ 양방향 연결 오더(Codex PR #1758): 창을 연 뒤 리뷰웹에서 공유 칸(가이드 등)을 고쳤으면 그 버전이 앞서 있다.
             아래에서 연결을 끊고 전체 저장으로 가면 공유 저장의 3방향 병합을 건너뛰어 리뷰웹 수정을 창의 옛 값으로 덮는다 —
             기준 버전이 지금과 다르면 아무것도 지우지 않고 창을 다시 열게 한다(fail-closed). */
        if (current.bidir_state === 'on' && (await readBidirSwitch(pool)).in2rw === 'apply') {
          const base = b.bidir && typeof b.bidir === 'object' ? b.bidir.base_sync_version : undefined;
          if (base === undefined || base === null || String(base).trim() === '' || Number(base) !== Number(current.sync_version || 0)) {
            return res.status(409).json({ ok: false, code: 'kind_change_stale', blocked_fields: ['work_kind'], work_order_id: current.id,
              sync_version: Number(current.sync_version || 0),
              error: '수정 창을 연 뒤 리뷰웹에서 이 오더 내용이 바뀌었습니다 — 아무것도 지우지 않았습니다. 창을 닫고 다시 열어 종류를 바꿔 주세요.' });
          }
        }
        const verdict = await kindChangeVerdict(current);
        if (!verdict.allowed) {
          return res.status(409).json({ ok: false, code: 'kind_change_blocked', blocked_fields: ['work_kind'], reasons: verdict.reasons,
            work_order_id: current.id,
            error: `이 오더는 체험단 종류를 바꿀 수 없습니다 — ${_kindChangeReasonText(verdict.reasons)}. 원래 종류로 되돌려 저장해 주세요.` });
        }
        const by = `kind-change:${String(b.requester_name || b.created_by || 'intranet').trim()}`;
        const revisionAtRead = Number(current.source_revision || 0);
        const out = await require('../services/workTabDelete.service').deleteTask({
          sheetId: current.linked_tab_sheet_id, tabName: current.linked_tab_name, confirm: true,
          onlyIfUntouched: true, notifyIntranet: false, by, pool,
          untouched: { selfOrderId: current.id, allowDraftCampaign: true },
          beforeCommit: async (client) => {
            const r = await client.query(
              `UPDATE work_orders SET status = 'submitted', linked_campaign_id = '', bidir_state = 'off', advertiser_id = '',
                      tab_deleted_at = NULL, tab_deleted_by = NULL, tab_deleted_tab = NULL, updated_at = NOW()
                WHERE id = $1 AND COALESCE(source_revision, 0) = $2 AND deleted_at IS NULL`,
              [current.id, revisionAtRead]);
            return r.rowCount === 1 ? { ok: true } : { ok: false, code: 'revision_moved' };
          },
        });
        if (!out || !out.ok) {
          const reasons = (out && out.reasons) || ['check_failed'];
          return res.status(409).json({ ok: false, code: 'kind_change_blocked', blocked_fields: ['work_kind'], reasons,
            work_order_id: current.id,
            error: `체험단 종류를 바꾸지 못했습니다 — ${_kindChangeReasonText(reasons)}. 아무것도 지우지 않았습니다.` });
        }
        try {
          await require('../services/intranetMemo.service').appendMemoLog(pool, current.id, {
            memo: `[종류 변경] ${shape.from === 'blog' ? '블로그' : '리뷰'} → ${nextKind === 'blog' ? '블로그' : '리뷰'} — 빈 작업표 "${current.linked_tab_name}"`
              + `${out.campaignsDeleted ? '·임시저장 공고' : ''}를 지우고 접수 대기로 되돌렸습니다. 다시 접수해 주세요.`,
            by, at: new Date().toISOString(), delivered: false, error: 'intranet_origin', kind: 'kind_changed' });
        } catch (_) { /* fail-soft — 되돌리기는 이미 끝났다 */ }
        const { rows: reread } = await pool.query(`SELECT * FROM work_orders WHERE id = $1`, [current.id]);
        current = reread[0] || current;
        logger.info(`[order/kind-change] ${current.id} ${shape.from}→${nextKind} — 작업 "${out.tabName}" 삭제·접수 대기로 되돌림`);
      }
    }

    /* ★★ Q&A체험단(결정 321) — 자리표가 깔린 오더는 발행 전이라도 작업표 칸(건수·상품·하루 건수·공개 문구·시작일)을 원본에서 바꾸지 않는다.
       종전 잠금(isSourceEditLocked)은 공고 연결·광고주 연결 뒤에만 걸려, 접수만 된 Q&A 오더는 건수가 바뀌어도 자리표와 어긋난 채 저장됐다. */
    if (await _qnaCalendarLocked(current)) {
      const locked = _qnaLockedFields(current, b, optionsJson);
      if (locked.length) {
        return res.status(409).json({ ok: false, code: 'qna_calendar_locked', blocked_fields: locked, work_order_id: current.id,
          error: 'Q&A 작업은 접수 뒤 건수·상품·하루 건수·공개 문구·시작일을 바꿀 수 없습니다 — 일정이 끝날 때 「추가 모집」으로 늘려 주세요.' });
      }
    }
    /* ★★ 네이버예약리뷰(결정 414 · 완화 금지) — 날짜별 자리표가 깔린 오더는 발행 전이라도 날짜·날짜별 인원·총 모집·진행 방식·리뷰 마감·매장 이름을
       원본에서 바꾸지 않는다(Q&A 와 같은 자리 · 양방향 연결 오더도 공유 저장보다 **먼저** 여기서 멈춘다 — 쓰기 0).
       매장 주소·예약 링크·1인 결제금액·글 칸은 통과(고친 결과가 계약을 지킬 때만). */
    if (await _bookingCalendarLocked(current)) {
      const lk = _bookingLockedFields(current, b, optionsJson);
      if (_bookingLockHit(lk)) return res.status(409).json(_bookingLockBody(current, lk));
    }
    /* ★★ 영수증리뷰(결정 438 · 완화 금지) — 영수증 묶음·작업표 줄이 깔린 오더는 매장 이름·리뷰 마감·이미 붙인 영수증·매장 구성을 원본에서 바꾸지 않는다
       (예약 잠금 바로 뒤 · 종류 바꾸기·작업담당·양방향 분기보다 **앞** — 연결 오더도 여기서 멈추고 원본 번호가 오르지 않는다 · 쓰기 0). */
    let receiptRun = null;   // ★ 결정 444(6b) — 영수증 덧붙이기·빼기 실행 준비(쓰기는 아래 원본 수정 트랜잭션 안에서)
    let scheduleRun = null;  // ★ 결정 485 — 참여 일정을 바꾸는 저장의 「잠근 뒤 재확인」 훅(종전 길 전용 · 연결 오더는 공유 저장이 같은 판정을 한다)
    if (await _receiptPoolLocked(current)) {
      const _sched = await _scheduleEditOpts(current, optionsJson);   // 일정이 안 바뀌면 DB 를 읽지 않는다
      let lk = _receiptLockedFields(current, b, optionsJson, { schedule: _sched });
      // 빼기 후보 = 「아직 아무에게도 안 간 영수증」 목록(후보일 뿐 — 실행부가 잠근 뒤 다시 읽는다). 조회 실패(null) = 빼기 잠금(fail-closed).
      if (lk.receipt.includes('receipts_removed') && !lk.fields.length) {
        lk = _receiptLockedFields(current, b, optionsJson, { unassignedFileIds: await require('../services/receiptPool.service').unassignedFileIds(pool, current.id), schedule: _sched });
      }
      /* ★★ 결정 485(사용자 확정 Q5) — 일정 변경이 잠겼으면 **전용 409**(code receipt_schedule_locked · reason · date · taken · 사람 문장 · 쓰기 0 · 원본 번호 그대로).
         다른 잠금(매장 이름·마감 일수 등)이 같이 걸렸으면 종전 잠금 문장이 먼저다(일정 사유는 그것을 되돌린 뒤 다시 저장하면 나온다). */
      if (lk.scheduleLock && !lk.fields.length && !lk.invalid.length && lk.receipt.every(k => k === 'schedule') && !_receiptHasChange(lk)) {
        return res.status(409).json(require('../utils/receiptSchedule').scheduleLockBody(lk.scheduleLock, { work_order_id: current.id }));
      }
      if (!_receiptLockHit(lk) && require('../utils/receiptSchedule').scheduleKeyDiffers(current.product_options_json, optionsJson)) {
        scheduleRun = { beforeUpdate: _scheduleBeforeUpdate(optionsJson), columns: new Set(['product_options_json']) };
      }
      /* ★★ 결정 459(A-4-3 · 스위치 receipt_admin_edit 가 켜진 동안만) — 영수증 목록이 요청에 실리는 저장인데 새 창 표시(bidir.receipts)가 없으면 거절한다.
         옛 창은 리뷰웹이 바꾼 영수증 목록을 따라오지 못한 사본으로 열려, 그대로 받으면 「관리자가 붙인 영수증을 조용히 뺀다」. 글 칸만 고친 저장·스위치 off 는 영향 0. */
      if (lk.append.length || lk.remove.length || lk.receipt.includes('receipts_removed')) {
        const _rb = (b.bidir && typeof b.bidir === 'object' && !Array.isArray(b.bidir)) ? b.bidir : null;
        const _rbOk = !!(_rb && (_rb.receipts === 1 || _rb.receipts === true || _rb.receipts === '1'));
        if (!_rbOk && (await readBidirSwitch(pool)).receipt_admin_edit === 'on') {
          return res.status(409).json({ ok: false, code: 'receipt_window_outdated', work_order_id: current.id, error: require('../utils/receiptPool').RECEIPT_ADMIN_MESSAGES.window_outdated });
        }
      }
      /* ★★ 결정 459(스위치 on · 새 창 표시가 있는 창만) — 창을 연 뒤 영수증 목록이 바뀌었으면(관리자가 붙이거나 뺌) 이 저장은 옛 목록을 들고 온 것이다.
         종전엔 이 갈래가 「총 모집인원 … 되돌려 저장」(receipt_source_locked)으로 나와 사용자가 엉뚱한 칸을 되돌리려 했다 — 원인을 그대로 알린다(설계서 H1).
         창이 연 기준 버전의 영수증 목록(공유 상태 스냅숏)과 지금 목록이 다르면 쓰기 전에 거절한다(쓰기 0 · 잠금 판정보다 먼저). 기준 버전이 같거나 스냅숏이 없으면 건너뛴다(뒤의 기존 판정이 맡는다). */
      {
        const _sb = (b.bidir && typeof b.bidir === 'object' && !Array.isArray(b.bidir)) ? b.bidir : null;
        const _sbOk = !!(_sb && (_sb.receipts === 1 || _sb.receipts === true || _sb.receipts === '1'));
        const _sbv = _sb ? Number(_sb.base_sync_version) : 0;
        if (_sbOk && _sbv > 0 && _sbv !== Number(current.sync_version || 0) && (await readBidirSwitch(pool)).receipt_admin_edit === 'on') {
          const { rows: _sbr } = await pool.query('SELECT state FROM work_order_shared_snapshots WHERE work_order_id = $1 AND sync_version = $2', [current.id, _sbv]);
          const _rcp = require('../utils/receiptPool');
          if (_sbr.length && _rcp.receiptListKey(_sbr[0].state && _sbr[0].state.product_options_json) !== _rcp.receiptListKey(current.product_options_json)) {
            return res.status(409).json({ ok: false, code: 'receipt_list_stale', work_order_id: current.id, error: _rcp.RECEIPT_ADMIN_MESSAGES.stale });
          }
        }
      }
      if (_receiptLockHit(lk)) return res.status(409).json(_receiptLockBody(current, lk));
      if (_receiptHasChange(lk)) {
        const step = await _receiptAppendStep({ current, b, optionsJson, lk });
        if (step.respond) return res.status(step.respond.status).json(step.respond.body);
        receiptRun = step.run;
      }
    }

    // ★★ 접수된 오더의 종류 변경은 어떤 경로로도 통과시키지 않는다(작업표가 그 종류로 이미 깔렸다).
    //   양방향 연결 오더는 아래 공유 저장이 같은 요청을 `structure_new_order` 로 막아 왔다 — 그 응답은 그대로 둔다.
    if (current.bidir_state !== 'on' && _acceptedWorkKindChanged(current, b.work_kind)) {
      return res.status(409).json({ ok: false, code: 'accepted_kind_locked', blocked_fields: ['work_kind'],
        work_order_id: current.id, error: ACCEPTED_KIND_CHANGE_ERROR });
    }

    if (_sourceManagerCapability(b)) {
      if (_hasExplicitWorkManager(b) && String(pickWorkManager(b) || '').trim() && !_canonicalOriginalWorkManager(pickWorkManager(b))) {
        return res.status(400).json({ ok: false, code: 'manager_value_invalid', error: '작업담당은 박세희·박은비·랜덤·기타 중에서 골라 주세요.' });
      }
      const sw = await readBidirSwitch(pool);
      const managerChanged = _hasExplicitWorkManager(b)
        && !!_canonicalOriginalWorkManager(pickWorkManager(b))
        && _canonicalOriginalWorkManager(pickWorkManager(b)) !== _canonicalOriginalWorkManager(current.work_manager);
      if (current.bidir_state === 'on' && sw.in2rw === 'apply') {
        return await _intakeSourceBidir(res, { b, source, current, optionsJson, deliveryType, courierProxy, receiptRun,
          requester: String(b.requester_name || b.created_by || '').trim() });
      }
      const managerOnlyRetry = _hasExplicitWorkManager(b) && !!_canonicalOriginalWorkManager(pickWorkManager(b))
        && _sourceManagerOtherChanges(current, b, { optionsJson, deliveryType, courierProxy }, source).length === 0;
      if (managerChanged || managerOnlyRetry) {
        return await _intakeSourceManager(res, { b, source, current, optionsJson, deliveryType, courierProxy,
          requester: String(b.requester_name || b.created_by || '').trim() });
      }
    }

    /* ★★ 양방향(결정 275 · 3단계) — 연결된 오더(`bidir_state='on'`)는 공유 저장 단일 출처로 간다.
       스위치(`app_settings.bidir_sync.in2rw`)가 apply 일 때만. off·비상 스위치면 종전 경로 그대로(오늘 동작),
       observe 면 판정만 기록하고 종전 경로로 계속 간다. 연결 안 된 오더는 언제나 종전 경로. */
    if (current.bidir_state === 'on') {
      const sw = await readBidirSwitch(pool);
      if (sw.in2rw === 'apply') {
        return await _intakeSourceBidir(res, { b, source, current, optionsJson, deliveryType, courierProxy, receiptRun, requester: String(b.requester_name || b.created_by || '').trim() });
      }
      if (sw.in2rw === 'observe') await _observeSourceBidir({ b, current, optionsJson, deliveryType, courierProxy });
    }

    // 접수·게시 기준이 확정된 오더는 원본에서 내용을 바꾸지 못한다.
    // 단 계약 후속 매칭(작업 내용은 그대로 · 계약/광고주 칸만 채움)은 예외다 —
    // 그 매칭은 접수가 끝난 뒤에 오는 것이 정상이라, 여기서 막으면 계약을 붙일 길이 없다.
    const sourceEditLocked = isSourceEditLocked(current);
    // 삭제된 작업오더에는 예외를 두지 않는다 — 없는 오더에 계약을 붙일 이유가 없다.
    const contractMatchAllowed = sourceEditLocked && !current.deleted_at;
    const contentChanges = (contractMatchAllowed
      ? _sourceContentChanges(current, b, { optionsJson, deliveryType, courierProxy })
      : []).filter(column => column !== 'work_manager'); // 표시만 하던 구버전 전체 저장의 담당자 값은 보존한다.
    // 접수 뒤에도 고칠 수 있는 칸(안내 문구·사진·이름)만 바뀐 요청이면 그 칸만 갱신한다.
    // 계약 후속 매칭(바뀐 내용 0)도 같은 경로다 — 잠긴 칸에는 어느 쪽도 손대지 못한다.
    // ★ 결정 444 — 영수증 덧붙이기·빼기가 판정을 통과했으면(receiptRun) 영수증 목록(상품 구성)·모집 인원은 이 저장이 바꾸는 칸이다(그 밖 잠긴 칸은 위 단계가 이미 막았다).
    const _rcCols = receiptRun ? receiptRun.columns : (scheduleRun ? scheduleRun.columns : null);   // 결정 485 — 일정만 바꾸는 저장도 상품 구성 칸을 쓴다(잠근 뒤 재확인 훅이 지킨다)
    const blockedChanges = contentChanges.filter(column =>
      !_sourceEditAllowedAfterAccept(column, current, optionsJson) && !(_rcCols && _rcCols.has(column)));
    const partialEdit = contractMatchAllowed && blockedChanges.length === 0;
    if (sourceEditLocked && !partialEdit) {
      const names = blockedChanges.map(_sourceFieldLabel);
      return res.status(409).json({
        ok: false,
        error: names.length
          ? `이미 접수된 작업오더라 이 칸은 원본에서 바꿀 수 없습니다: ${names.join(', ')}`
            + ' — 리뷰웹시스템 작업보드에서 고쳐주세요.'
            /* ★ 고칠 수 있는 칸을 **손으로 적지 않는다** — 허용 목록에서 파생한다.
               손으로 적어 두면 칸을 더 열어도 안내만 옛 목록으로 남아 "바꿀 수 있는데
               못 바꾼다고 적힌" 문장이 된다(164 에서 실제로 어긋났다). */
            + ` (${SOURCE_EDIT_AFTER_ACCEPT.map(_sourceFieldLabel).join('·')}은 여기서 바꿀 수 있습니다)`
          : '이미 접수·게시 기준이 확정된 작업오더는 원본 리뷰오더에서 변경할 수 없습니다.',
        work_order_id: current.id,
        changed_fields: contentChanges,
        blocked_fields: blockedChanges,
      });
    }

    const currentRevision = Number(current.source_revision || 0);
    const sameAttempt = currentRevision === source.sourceRevision
      && current.intake_idempotency_key === source.idempotencyKey;
    if (sameAttempt) {
      return res.json({ ok: true, data: current, idempotent: true });
    }
    if (source.sourceRevision <= currentRevision) {
      return res.status(409).json({
        ok: false,
        /* ★ 1단계(2026-10-20): 같은 번호인데 키(=내용)가 다르면 그 번호는 이미 다른 내용으로 반영됐다 →
           인트라넷이 번호 +1 로 최신 내용을 다시 보낸다(조용한 유실 방지 · 완화 금지). 더 옛 번호는 그냥 낡은 요청. */
        code: source.sourceRevision === currentRevision ? 'revision_already_applied' : 'revision_stale',
        error: '이미 처리된 원본 버전입니다. 최신 원본을 다시 확인해 주세요.',
        work_order_id: current.id,
        source_revision: currentRevision,
      });
    }
    if (source.sourceRevision !== currentRevision + 1) {
      return res.status(409).json({
        ok: false,
        code: 'revision_gap',
        error: '원본 리뷰오더 버전이 순서대로 전달되지 않았습니다.',
        work_order_id: current.id,
        source_revision: currentRevision,
      });
    }

    // 접수된 오더의 부분 수정 — 계약·광고주 칸 + 허용된 안내 칸만 갱신한다.
    // ★ 잠긴 칸은 이 SET 목록에 아예 없다(코드 실수로도 못 쓴다).
    // ★ 작업 내용·인원이 그대로라 정원 검증과 작업표 동기화는 건드리지 않는다
    //   (접수팀이 잡아둔 상태를 그대로 보존).
    if (partialEdit) {
      const nextValues = _sourceContentNextValues(b, { optionsJson, deliveryType, courierProxy });
      // ★ 실제로 달라진 칸만 쓴다 — 바뀐 것이 없으면(계약 후속 매칭) 내용 칸은 SET 에
      //   아예 안 들어가 종전 동작과 한 글자도 다르지 않다.
      //   칸 이름은 우리 화이트리스트를 거친 리터럴뿐이라 문자열 조립이 안전하다(주입 없음).
      const editable = contentChanges
        .filter(column => (_sourceEditAllowedAfterAccept(column, current, optionsJson) || (_rcCols && _rcCols.has(column))) && /^[a-z_]+$/.test(column));
      const params = [current.id];
      const sets = editable.map(column => {
        params.push(nextValues[column]);
        return `${column} = $${params.length}`;
      });
      const add = value => { params.push(value); return `$${params.length}`; };
      const sql = `UPDATE work_orders SET
           ${sets.map(part => `${part},`).join('\n           ')}
           sales_id = ${add(String(b.sales_id || '').trim())},
           contract_number = ${add(String(b.contract_number || '').trim())},
           quote_id = ${add(String(b.quote_id || '').trim())},
           source_revision = ${add(source.sourceRevision)},
           intake_idempotency_key = ${add(source.idempotencyKey)},
           intranet_advertiser_id = ${add(source.intranetAdvertiserId)},
           intranet_advertiser_name = ${add(source.intranetAdvertiserName)},
           intranet_advertiser_contact = ${add(source.intranetAdvertiserContact)},
           intranet_advertiser_business_number = ${add(source.intranetAdvertiserBusinessNumber)},
           updated_at = NOW()
         WHERE id = $1 AND source_review_order_id = ${add(sourceReviewOrderId)}
           AND COALESCE(source_revision, 0) = ${add(currentRevision)}
         RETURNING *`;
      const managerValue = _hasExplicitWorkManager(b) ? pickWorkManager(b) : undefined;
      let matched;
      try {
        ({ rows: matched } = await _sourceUpdateWithManagerRepair(sql, params, { current, managerValue, beforeUpdate: _chainBefore(scheduleRun && scheduleRun.beforeUpdate, receiptRun && receiptRun.beforeUpdate), afterUpdate: receiptRun ? receiptRun.afterUpdate : null }));
      } catch (e) { const failed = await _receiptEditFail(e, res, sourceReviewOrderId, source); if (failed) return failed; throw e; }
      let linked = matched[0];
      // ★ 1단계: 읽은 뒤 그 사이 다른 요청이 번호를 올렸다 — 0행을 성공으로 접지 않는다(완화 금지).
      if (!linked) return await _sourceRevisionRaceResponse(res, sourceReviewOrderId, source);
      /* ★★ 결제금액이 바뀌었으면 연결 모집공고까지 반영한다(사용자 확정 2026-09-21).
         리뷰어가 보는 금액은 공고에 있어, 여기서 멈추면 "저장됐는데 화면은 옛 금액" 이 된다.
         ★ **절대 throw 하지 않는다** — 전파 실패가 이미 끝난 원본 저장을 되돌리면 안 된다.
         ★ 근거가 없으면(옵션 짝 못 지음·금액 여러 종) 안 고치고 사유만 싣는다(fail-closed) —
           틀린 금액이 리뷰어 화면에 뜨는 것은 안 바뀌는 것보다 나쁘다. */
      let campaignPaySync;
      if (contentChanges.includes(SOURCE_PARTIAL_JSON_COLUMN) || contentChanges.includes('pay_amount')) {
        try {
          const { syncCampaignPayAmount } = require('../services/campaignPayAmountSync.service');
          campaignPaySync = await syncCampaignPayAmount({
            workOrderId: current.id, productOptionsJson: optionsJson, by: 'intake-source',
          });
        } catch (syncErr) {
          logger.warn(`[order/source] 공고 금액 전파 실패(원본 수정은 유지): ${syncErr.message}`);
          campaignPaySync = { applied: false, reason: 'error', error: syncErr.message };
        }
      }
      /* ★ 썸네일이 바뀌었으면 공고 그림도 함께 바꾼다(163) — 금액 전파와 같은 규율
         (절대 throw 없음 · 빈 값이면 아무것도 안 한다 · 결과를 응답에 싣는다). */
      let campaignThumbSync;
      if (contentChanges.includes('thumbnail_url')) {
        try {
          const { syncCampaignThumbnail } = require('../services/campaignPayAmountSync.service');
          campaignThumbSync = await syncCampaignThumbnail({
            workOrderId: current.id, thumbnailUrl: nextValues.thumbnail_url, by: 'intake-source',
          });
        } catch (thumbErr) {
          logger.warn(`[order/source] 공고 썸네일 전파 실패(원본 수정은 유지): ${thumbErr.message}`);
          campaignThumbSync = { applied: false, reason: 'error', error: thumbErr.message };
        }
      }
      /* ★★ 유입방식·유입가이드가 바뀌었으면 공고까지 반영한다(사용자 확정 2026-09-22).
         리뷰어 화면은 **공고에 저장된 유입방식을 작업오더 폴백보다 먼저** 보므로 여기서 멈추면
         "인트라넷은 가이드유입인데 리뷰어에게는 상품 페이지 버튼" 이 된다.
         ★ 가이드가 빈 채로 가이드유입이 되면 되돌린다(서비스가 전파 뒤 상태로 검사) — 사유는 응답에. */
      let campaignInflowSync;
      const _inflowTouched = ['inflow_type', 'inflow_guide', 'guide_images', SOURCE_PARTIAL_JSON_COLUMN]
        .some(c => contentChanges.includes(c));
      if (_inflowTouched) {
        try {
          const { syncCampaignInflow } = require('../services/campaignPayAmountSync.service');
          const _guideTouched = contentChanges.includes('inflow_guide') || contentChanges.includes('guide_images');
          campaignInflowSync = await syncCampaignInflow({
            workOrderId: current.id,
            inflowType: contentChanges.includes('inflow_type') ? nextValues.inflow_type : undefined,
            commonGuide: _guideTouched
              ? { text: nextValues.inflow_guide != null ? nextValues.inflow_guide : current.inflow_guide,
                  images: nextValues.guide_images != null ? nextValues.guide_images : current.guide_images }
              : undefined,
            productOptionsJson: contentChanges.includes(SOURCE_PARTIAL_JSON_COLUMN) ? optionsJson : undefined,
            by: 'intake-source',
          });
        } catch (inflowErr) {
          logger.warn(`[order/source] 공고 유입 전파 실패(원본 수정은 유지): ${inflowErr.message}`);
          campaignInflowSync = { applied: false, reason: 'error', error: inflowErr.message };
        }
      }
      /* ★ 구매시간대가 바뀌었으면 이미 발행된 공고의 참여 가능 시간창도 함께 바꾼다.
         ★ 해석 못 하는 문장이면 아무것도 바꾸지 않는다(추측해서 멀쩡한 공고를 닫지 않는다). */
      let campaignTimeSync;
      if (contentChanges.includes('purchase_time')) {
        try {
          const { syncCampaignPurchaseWindow } = require('../services/campaignPayAmountSync.service');
          campaignTimeSync = await syncCampaignPurchaseWindow({
            workOrderId: current.id, purchaseTime: nextValues.purchase_time, by: 'intake-source',
          });
        } catch (timeErr) {
          logger.warn(`[order/source] 공고 시간창 전파 실패(원본 수정은 유지): ${timeErr.message}`);
          campaignTimeSync = { applied: false, reason: 'error', error: timeErr.message };
        }
      }
      /* ★★ 전파 결과를 **사람이 읽는 한 줄**로 함께 보낸다 — 인트라넷이 그걸 그대로 보여준다.
         종전에는 결과 객체만 실어 보냈고 인트라넷이 버려서, 공고에 못 넣었는데도 화면은
         "저장됐습니다" 만 말했다(막다른 길). 문구는 리뷰웹이 정한다(사유 사본 금지). */
      {
        const { campaignSyncNotice } = require('../services/campaignPayAmountSync.service');
        const _n = (kind, out) => { if (out) { const m = campaignSyncNotice(kind, out); if (m) out.notice = m; } };
        _n('pay', campaignPaySync); _n('thumb', campaignThumbSync);
        _n('inflow', campaignInflowSync); _n('time', campaignTimeSync);
      }
      const contractOnly = contentChanges.length === 0;
      const receiptExtra = await _receiptRunAfterCommit(receiptRun);   // ★ 결정 444 — 커밋 뒤 장부 다시 만들기 + 안내(없으면 {})
      const settlementLink = await _settlementLinkAfterSourceEdit(current, 'source_partial');   // ★ 결정 489 — 후속 계약 매칭이 정산 연결까지
      _emitWorkOrderNew(linked, {
        event: contractOnly ? 'source_contract_match' : 'source_partial_edit',
        source_revision: source.sourceRevision,
      });
      return res.json({
        ok: true, data: linked,
        ...receiptExtra,
        contract_only: contractOnly,
        edited_fields: contentChanges,
        ...(settlementLink ? { settlement_link: settlementLink } : {}),
        ...(campaignPaySync ? { campaign_pay_sync: campaignPaySync } : {}),
        ...(campaignThumbSync ? { campaign_thumb_sync: campaignThumbSync } : {}),
        ...(campaignInflowSync ? { campaign_inflow_sync: campaignInflowSync } : {}),
        ...(campaignTimeSync ? { campaign_time_sync: campaignTimeSync } : {}),
      });
    }

    // 원본 리뷰오더의 목표 인원이 바뀌면 연결된 공고도 같은 값으로 저장한다.
    // 실제 UPDATE 전에 하한을 검증해, 이미 참여한 인원보다 낮춘 값으로 반쪽만 남지 않게 한다.
    // ★ 결정 444 — 영수증 덧붙이기·빼기는 같은 검사를 훅 안(같은 트랜잭션)에서 한다(여기서 하면 새 장수를 줄 수와 비교해 막는다).
    if (!receiptRun) await assertWorkOrderQuota({ workOrderId: current.id, recruitTotal: _intOrZero(b.recruit_count) });
    const managerValue = _hasExplicitWorkManager(b) ? pickWorkManager(b) : undefined;
    let rows;
    try { ({ rows } = await _sourceUpdateWithManagerRepair(
      `UPDATE work_orders SET
         title = $2, start_date = $3, product_option = $4, product_options_json = $5,
         pay_amount = $6, daily_count = $7, daily_count_text = $8, purchase_channel = $9, purchase_time = $10,
         inflow_keyword = $11, inflow_type = $12, inflow_guide = $13, guide_images = $14,
         delivery_type = $15, courier_proxy = $16, review_type = $17, review_type_mix = $18, recruit_count = $19,
         review_guide = $20, special_notes = $21, product_url = $22, work_sheet_url = $23,
         goods_cost_type = $24, manager_name = $25, sales_id = $26,
         contract_number = $27, quote_id = $28, skip_weekends = $29, holidays = $30,
         work_kind = $31, source_revision = $32, intake_idempotency_key = $33,
         intranet_advertiser_id = $34, intranet_advertiser_name = $35,
         intranet_advertiser_contact = $36, intranet_advertiser_business_number = $37, review_fee = $38,
         delivery_type_mix = $40, recall_courier = $41, recall_product = $42, product_distribution_mode = $43,
         thumbnail_url = $44,
         required_delivery_memo = COALESCE($46, required_delivery_memo),   -- 결정 287: 미전송 = 유지
         shipping_fee_type = COALESCE($47, shipping_fee_type), shipping_fee = COALESCE($48, shipping_fee),
         agreed_coupon = COALESCE($49, agreed_coupon),                    -- 결제금액 규칙: 미전송 = 유지
         delivery_review_fee_mix = COALESCE($50::jsonb, delivery_review_fee_mix),   -- 240: 미전송(혼합) = 유지 · 혼합 아님 = 비움
         updated_at = NOW()
       WHERE id = $1 AND source_review_order_id = $39 AND COALESCE(source_revision, 0) = $45
       RETURNING *`,
      [
        current.id,
        String(b.title).trim(), _dateOrNull(b.start_date), b.product_option || '', optionsJson,
        _intOrZero(b.pay_amount), _intOrZero(b.daily_count), b.daily_count_text || '', String(b.purchase_channel || '').trim(), b.purchase_time || '',
        b.inflow_keyword || '', b.inflow_type || '', b.inflow_guide || '', _guideImagesJson(b.guide_images),
        deliveryType, courierProxy, b.review_type || '', _reviewTypeMixJson(b.review_type_mix, b.review_type),
        _intOrZero(b.recruit_count), b.review_guide || '', b.special_notes || '', b.product_url || '',
        String(b.work_sheet_url || '').trim(), b.goods_cost_type || '', b.manager_name || '',
        String(b.sales_id || '').trim(), String(b.contract_number || '').trim(),
        String(b.quote_id || '').trim(), _boolOrNull(b.skip_weekends), _holidaysJson(b.holidays),
        workKindForStore(b.work_kind), source.sourceRevision, source.idempotencyKey,
        source.intranetAdvertiserId, source.intranetAdvertiserName, source.intranetAdvertiserContact,
        source.intranetAdvertiserBusinessNumber, _intOrZero(b.review_fee), sourceReviewOrderId,
        _deliveryMixJson(b, deliveryType), _recallFields(b, deliveryType).courier, _recallFields(b, deliveryType).product,
        _productDistributionMode(b.product_distribution_mode),
        _thumbnailUrl(b.thumbnail_url),
        currentRevision,                                   // $45 ★ 1단계: 읽은 번호 그대로일 때만 쓴다
        b.required_delivery_memo === undefined ? null : _requiredMemo(b.required_delivery_memo),   // $46 결정 287
        _shipCouponForStore(b).shipping_fee_type, _shipCouponForStore(b).shipping_fee, _shipCouponForStore(b).agreed_coupon,   // $47~$49 결제금액 규칙
        _deliveryFeeMixParam(b, deliveryType),             // $50 ★ 240
      ], { current, managerValue, beforeUpdate: _chainBefore(scheduleRun && scheduleRun.beforeUpdate, receiptRun && receiptRun.beforeUpdate), afterUpdate: receiptRun ? receiptRun.afterUpdate : null })); }
    catch (e) { const failed = await _receiptEditFail(e, res, sourceReviewOrderId, source); if (failed) return failed; throw e; }
    let updated = rows[0];
    if (!updated) return await _sourceRevisionRaceResponse(res, sourceReviewOrderId, source);
    if (!receiptRun) await syncWorkOrderRecruitTotal({ workOrderId: updated.id, recruitTotal: updated.recruit_count });
    const receiptExtra = await _receiptRunAfterCommit(receiptRun);
    const settlementLink = await _settlementLinkAfterSourceEdit(current, 'source_full');   // ★ 결정 489 — 접수 뒤(탭 있음)인데 잠기지 않은 오더의 계약 변경도
    _emitWorkOrderNew(updated, { event: 'source_revision', source_revision: source.sourceRevision });
    res.json({ ok: true, data: updated, ...receiptExtra, ...(settlementLink ? { settlement_link: settlementLink } : {}) });
  } catch (err) {
    next(err);
  }
}

router.put('/intake/source/:sourceReviewOrderId', _withExcludeSourceOrders(_intakeSourceRevisionHandler));

// ═══════════════════════════════════════════════════════════
// 계약만 잇기(결정 524) — 인트라넷 계약관리 「계약 연결」이 부른다. 키: X-Intake-Key 헤더만.
// POST /api/order/intake/source/:sourceReviewOrderId/contract-link  { sales_id, quote_id, contract_number, intranet_advertiser_* }
// ★ 작업 내용은 받지도 바꾸지도 않는다. 규칙은 contractLink.service 한 곳.
// ═══════════════════════════════════════════════════════════
router.post('/intake/source/:sourceReviewOrderId/contract-link', async (req, res, next) => {
  try {
    await _ensureTables();
    const expected = process.env.ORDER_INTAKE_KEY;
    if (!expected) return res.status(503).json({ ok: false, error: 'intake key is not configured (ORDER_INTAKE_KEY).' });
    if (!_intakeKeyMatches(req.headers['x-intake-key'], expected)) return res.status(401).json({ ok: false, error: 'Unauthorized.' });
    const b = req.body || {};
    const out = await require('../services/contractLink.service').linkContractToSourceOrder(pool, {
      sourceReviewOrderId: req.params.sourceReviewOrderId,
      salesId: b.sales_id, quoteId: b.quote_id, contractNumber: b.contract_number, replacesSalesId: b.replaces_sales_id,
      advertiser: { id: b.intranet_advertiser_id, name: b.intranet_advertiser_name, contact: b.intranet_advertiser_contact, businessNumber: b.intranet_advertiser_business_number },
    });
    if (out.order) {
      logger.info(`[order/contract-link] ${out.order.id} → 계약 ${String(b.contract_number || b.sales_id)} (${out.body.settlement_link})`);
      _emitWorkOrderNew(out.order, { event: 'source_contract_match' });
    }
    return res.status(out.status).json(out.body);
  } catch (err) { return next(err); }
});

// ═══════════════════════════════════════════════════════════
// 작업 기준 계약 잇기·끊기(결정 539) — 인트라넷이 (시트·탭) 또는 작업오더 id 로 부른다. 키: X-Intake-Key 헤더만.
// POST /api/order/intake/work-contract-link   { sheet_id, tab_name, work_order_id?, sales_id, quote_id?, contract_number?, intranet_advertiser_*?, replaces_sales_id?, by_name? }
// POST /api/order/intake/work-contract-unlink { sheet_id, tab_name, work_order_id?, sales_id, by_name? }
// ★ 위 source/:id/contract-link(결정 524·526)는 그대로다 — 이쪽은 인트라넷 오더 없이 만든 작업(옛 wo_… · 탭만 있는 작업)도 받는 길이다.
// ★ 작업 내용은 받지도 바꾸지도 않는다. 규칙은 workContractLink.service 한 곳.
// ═══════════════════════════════════════════════════════════
async function _workContractLinkRoute(req, res, next, run) {
  try {
    await _ensureTables();
    const expected = process.env.ORDER_INTAKE_KEY;
    if (!expected) return res.status(503).json({ ok: false, error: 'intake key is not configured (ORDER_INTAKE_KEY).' });
    if (!_intakeKeyMatches(req.headers['x-intake-key'], expected)) return res.status(401).json({ ok: false, error: 'Unauthorized.' });
    const b = req.body || {};
    const out = await run(pool, {
      workOrderId: b.work_order_id, sheetId: b.sheet_id, tabName: b.tab_name,
      salesId: b.sales_id, quoteId: b.quote_id, contractNumber: b.contract_number, replacesSalesId: b.replaces_sales_id, byName: b.by_name,
      advertiser: { id: b.intranet_advertiser_id, name: b.intranet_advertiser_name, contact: b.intranet_advertiser_contact, businessNumber: b.intranet_advertiser_business_number },
    });
    if (out.order) _emitWorkOrderNew(out.order, { event: 'source_contract_match' });
    return res.status(out.status).json(out.body);
  } catch (err) { return next(err); }
}
router.post('/intake/work-contract-link', (req, res, next) =>
  _workContractLinkRoute(req, res, next, (p, a) => require('../services/workContractLink.service').linkContractToWork(p, a)));
router.post('/intake/work-contract-unlink', (req, res, next) =>
  _workContractLinkRoute(req, res, next, (p, a) => require('../services/workContractLink.service').unlinkContractFromWork(p, a)));

// ═══════════════════════════════════════════════════════════
// 양방향 수정 기준(결정 275 · 3단계) — 인트라넷 수정 창이 열 때 부른다(X-Intake-Key).
// GET /api/order/intake/source/:sourceReviewOrderId/shared
//   → { bidir_state, sync_version, writable: [칸], intake_view: {칸: 현재 값}, field_owner: {칸: 주인}, capabilities: { bidir_v1, keep_names } }
// ★ 읽기만 한다. 연결 안 된 오더도 200(bidir_state 로 판단) — 인트라넷이 종전 경로로 저장한다.
// ═══════════════════════════════════════════════════════════
/** 오더의 선택지(상품 이름 · 옵션 표기)별 이미 참여·구매한 수(0 은 뺀다). 조회 실패 = [](확인창 안내만 빠진다 — 판정은 저장 때 서버가 한다). */
async function _optionUsedForOrder(wo) {
  try {
    const { liveCampaignForWorkOrders, usedByOption } = require('../services/linkedRecruitQuota.service');
    const camp = await liveCampaignForWorkOrders(pool, [wo.id]);
    if (!camp) return [];
    const used = await usedByOption(pool, camp.id);
    const { _woCampaignPrefill } = require('../utils/woCampaignPrefill.generated');
    const { optionKey } = require('../utils/sharedPatchPlan');
    const rows = _woCampaignPrefill(JSON.parse(JSON.stringify(wo))).options || [];
    let list = [];
    try { list = JSON.parse(wo.product_options_json || '[]'); } catch (_) { list = []; }
    const raw = [];
    for (const prod of Array.isArray(list) ? list : []) {
      if (!prod || typeof prod !== 'object') continue;
      const pName = String(prod.name || '').trim();
      const opts = Array.isArray(prod.options) ? prod.options : [];
      if (opts.length) opts.forEach(op => raw.push({ product: pName, option: optionKey(op) }));
      else if (pName.replace(/\|/g, '').trim()) raw.push({ product: pName, option: '' });
    }
    if (!rows.length || rows.length !== raw.length) return [];
    return rows.map((r, i) => ({ ...raw[i], used: used.get(r.unitKind === 'product' ? String(r.productName || '').trim() : String(r.optKey || '').trim()) || 0 }))
      .filter(x => x.used > 0);
  } catch (e) {
    logger.warn(`[order/shared] ${wo.id} 선택지별 참여 수 조회 실패(확인창 안내만 빠짐): ${e.message}`);
    return [];
  }
}

router.get('/intake/source/:sourceReviewOrderId/shared', async (req, res, next) => {
  try {
    await _ensureTables();
    const expected = process.env.ORDER_INTAKE_KEY;
    if (!expected) return res.status(503).json({ ok: false, error: 'intake key is not configured (ORDER_INTAKE_KEY).' });
    if (!_intakeKeyMatches(req.headers['x-intake-key'], expected)) return res.status(401).json({ ok: false, error: 'Unauthorized.' });
    const sid = String(req.params.sourceReviewOrderId || '').trim();
    const { rows } = await pool.query(
      `SELECT * FROM work_orders WHERE source_review_order_id = $1 LIMIT 1`, [sid]);
    if (!rows.length || rows[0].deleted_at) return res.status(404).json({ ok: false, error: '작업오더를 찾을 수 없습니다.' });
    const sw = await readBidirSwitch(pool);
    const { WRITABLE_BY_ORIGIN, readSharedState, STRUCTURE_FIELD, RENAME_FIELD, MODE_FIELD, structureOpenFor, structurePermanentlyLocked, deliverySwapOpen } = require('../services/sharedPatch.service');
    const active = rows[0].bidir_state === 'on' && sw.in2rw === 'apply';
    const structureOpen = active ? await structureOpenFor(pool, rows[0]) : false;
    const caps = new Set(String(req.query.caps || '').split(',').map(x => x.trim()).filter(Boolean));
    /* ★ 결정 395(사용자 확정 2026-11-23) — 보관된 모집공고에 연결된 작업도 담당자를 바꿀 수 있다(입금이 아직 남아 있을 수 있다).
       종전 보관 잠금을 뺐다 · 완료(done) 작업은 그대로 닫는다(저장 쪽 _managerEditProtection 과 같은 기준). */
    const managerCapable = caps.has('manager') && !sw.hardOff
      && !!String(rows[0].source_review_order_id || '').trim() && rows[0].status !== 'done';
    const normalWritable = active ? [...WRITABLE_BY_ORIGIN.intranet].filter(f => f !== 'work_manager'
      && ((f !== STRUCTURE_FIELD && f !== RENAME_FIELD && f !== MODE_FIELD) || structureOpen)
      && (f !== 'review_type' || !structurePermanentlyLocked(readSharedState(rows[0])))
      && (f !== 'delivery_type' || (caps.has('delivery') && deliverySwapOpen(readSharedState(rows[0])))) ) : [];
    const writable = active
      ? [...normalWritable, ...(managerCapable ? ['work_manager'] : [])]
      : (managerCapable ? ['work_manager'] : null);
    // 종류 변경 판정(결정 332 · 상한 없음 — 동작 그대로)과 R1 판정(상한 2.5초 · 넘으면 그 판정만 check_failed = 잠금)을 나란히
    const qte = require('../services/qtyTiersEdit.service');
    const [kindChange, qtyTiersEdit] = await Promise.all([
      kindChangeVerdict(rows[0]),
      caps.has('tiers') ? qte.withDeadline(qte.qtyTiersEditVerdict((t, v) => pool.query(t, v), { wo: rows[0], tiersCapable: true, active })) : Promise.resolve(null),
    ]);
    /* ★ 영수증리뷰 — 영수증별 「리뷰어에게 갔다/안 갔다」(인트라넷 원본 수정 창이 ✕ 대신 「리뷰어에게 감」을 보이게). 판정 = receiptPool.service(receiptTakenSql 한 곳).
       영수증 오더만 · 연결(bidir) 여부와 무관 · 조회 실패 = 칸 없음(모른다 — 「안 갔다」로 꾸미지 않는다). 표시는 편의일 뿐 최종 문은 저장 때 빼기 실행부 409. */
    const _isReceiptOrder = require('../utils/workKind').normalizeWorkKind(rows[0].work_kind) === 'receipt';
    const receiptStatus = _isReceiptOrder
      ? await require('../services/receiptPool.service').receiptTakenStatusForWorkOrder(pool, rows[0].id)
      : null;
    /* ★ 결정 485 — 참여 일정: 인트라넷 수정 창이 지난 날·오늘 칸을 잠금 표시하는 재료(`receipt.schedule` · `schedule_taken`(오늘·지난 날만) · `schedule_today`(서버 한국 오늘)).
       참여 수를 못 읽으면 taken·today 칸을 싣지 않는다(「모른다」를 0 으로 꾸미지 않는다 — 인트라넷은 잠금 표시 없이 서버 409 에 맡긴다). 일정이 없으면 칸 없음. */
    const receiptSchedule = _isReceiptOrder ? await require('../services/receiptPool.service').scheduleSnapshotForWorkOrder(pool, rows[0]) : null;
    res.json({
      ok: true,
      work_order_id: rows[0].id,
      bidir_state: rows[0].bidir_state,
      bidir_active: active,
      sync_version: Number(rows[0].sync_version || 0),
      // 인트라넷 수정 창은 이 목록으로 잠금을 푼다(접수 뒤 잠금 목록에 더한다 · 5단계 리뷰비 포함). 상품 구성 안의 결제금액·주소는 키 단위로 이미 열려 있다.
      // ★ 7단계-④: 상품·옵션 더하기·지우기는 공고에 옵션 줄이 있는 작업만 연다(옵션 없이 상품 하나로 도는 공고는 옵션 있음·없음 바꾸기 단계 — 열면 저장 때 막힌다)
      // ★ 7단계-④ ④: 리뷰타입은 영구 금지 작업(배송 혼합·회수·블로그·구매수량 단계)에서는 열지 않는다
      // ★ 7단계-④ ⑤-3: 옵션 있음↔없음도 구조와 같은 조건(영구 금지 작업·짝을 못 짓는 작업은 닫음)
      writable,
      /* ★★ 이 버전의 공유 값(저장 형태 그대로) — 인트라넷 수정 창은 이 값으로 연다.
         안 그러면 창이 인트라넷 사본(리뷰웹에서 고친 글 칸이 아직 안 온 값)으로 열리고, 손대지 않은 칸이
         "인트라넷이 되돌렸다" 로 읽혀 리뷰웹 수정을 조용히 덮는다(로컬 E2E 실측 2026-10-20). */
      intake_view: active ? readSharedState(rows[0]) : null,
      // ★ 7단계-④: 선택지별 이미 참여·구매한 수 — 수정 창 확인창이 "지우면 마감으로 남는다" 를 미리 말한다(지울 때 서버가 같은 수로 다시 판정한다).
      option_used: active ? await _optionUsedForOrder(rows[0]) : null,
      field_owner: Object.fromEntries(SHARED_FIELDS.map(f => [f.key, f.owner])),
      // ★ 결정 285 — keep_names: 인트라넷 이름으로 저장해도 `bidir.rw_names` 짝으로 받는다(이 표시가 없는 옛 리뷰웹에 인트라넷 이름을 보내면 지우고 더하기로 읽힌다)
      manager_edit_capable: managerCapable,
      manager_base_version: Number(rows[0].sync_version || 0),
      // ★ 결정 332 — 접수된 리뷰↔블로그 오더의 종류를 바꿀 수 있나(손대지 않은 빈 작업일 때만 · 바꾸면 접수 대기로 되돌아간다).
      //   옛 리뷰웹엔 이 칸이 없다 → 인트라넷은 「못 바꿈」(종전 잠금)으로 읽는다.
      kind_change: kindChange,
      /* ★ 결정 392(R1) — 이 오더에서 구매수량 단계를 고칠 수 있나(신청 0·채운 줄 0 … · 저장 때 같은 함수가 잠금 안에서 다시 본다).
         단계 고치기를 아는 창(caps=tiers)만 계산한다 — 옛 창은 칸 없음(null) = 인트라넷이 종전 잠금으로 읽는다. */
      qty_tiers_edit: qtyTiersEdit,
      capabilities: { bidir_v1: true, keep_names: true, manager: managerCapable, tiers: true, receipt_schedule: true },
      ...(receiptStatus ? { receipt_status: receiptStatus } : {}),
      ...(receiptSchedule ? { receipt: receiptSchedule } : {}),
    });
  } catch (err) {
    next(err);
  }
});

// ═══════════════════════════════════════════════════════════
// 외부(인트라넷) 페이백 장부 — 지급이 끝난 건을 인트라넷 재무가 끌어간다 (결정 290 · 읽기 전용)
// GET /api/order/payback-ledger/summary               → 회차 합계·지문 + 작업별 계약 연결
// GET /api/order/payback-ledger/items?batch_ids=a,b   → 그 회차들의 지급 건(금액·시각·작업 키만)
// 키: X-Intake-Key 헤더만(주소에 키를 싣지 않는다 — 접속 기록에 남는다)
// ═══════════════════════════════════════════════════════════
function _paybackLedgerAuth(req, res) {
  const expected = process.env.ORDER_INTAKE_KEY;
  if (!expected) {
    res.status(503).json({ ok: false, error: 'intake 키가 서버에 설정되지 않았습니다. (ORDER_INTAKE_KEY)' });
    return false;
  }
  if (!_intakeKeyMatches(req.headers['x-intake-key'], expected)) {
    res.status(401).json({ ok: false, error: '인증에 실패했습니다.' });
    return false;
  }
  return true;
}

router.get('/payback-ledger/summary', async (req, res, next) => {
  try {
    if (!_paybackLedgerAuth(req, res)) return;
    const [batches, tabs] = await Promise.all([paybackLedgerFeed.batchSummaries(), paybackLedgerFeed.tabLinks()]);
    // 케이뱅크 미리 보내기(결정 452) — 기존 키는 그대로, works·kbank_balance 를 더한다. 계산이 실패하면 **그 키만 싣지 않는다**(빈 목록·0 으로 꾸미지 않는다).
    // works 안의 모집 상태·상품값 계산만 실패하면 works_facts_failed: true 를 더한다(정상이면 키 없음 · 결정 555 — 인트라넷이 마지막으로 안 값을 지키게).
    let worksFactsFailed = false;
    const [worksR, balR] = await Promise.allSettled([
      paybackLedgerFeed.works(undefined, { onFactsFailed: () => { worksFactsFailed = true; } }),
      paybackLedgerFeed.kbankBalance(),
    ]);
    const extra = {};
    if (worksR.status === 'fulfilled') {
      extra.works = worksR.value;
      if (worksFactsFailed) extra.works_facts_failed = true;
    } else logger.warn(`[payback-ledger] works 계산 실패(키 생략): ${worksR.reason && worksR.reason.message}`);
    if (balR.status === 'fulfilled') extra.kbank_balance = balR.value;
    else logger.warn(`[payback-ledger] kbank_balance 계산 실패(키 생략): ${balR.reason && balR.reason.message}`);
    res.json({ ok: true, generated_at: new Date().toISOString(), batches, tabs, ...extra });
  } catch (err) {
    next(err);
  }
});

// GET /api/order/quote-pay-groups?quote_id=<인트라넷 견적 id>&sales_id=<계약 id · 선택>  (결정 486)
//   인트라넷 견적서 「상품비」 줄용 — 연결 탭 작업보드의 (상품 × 결제금액) 별 인원수. 인당 지급액 단위로 3.3% 원천징수를 계산하기 위함.
//   키: X-Intake-Key 헤더만 · 읽기 전용 · 개인정보 0(탭 이름·건수·금액·상품만).
router.get('/quote-pay-groups', async (req, res, next) => {
  try {
    if (!_paybackLedgerAuth(req, res)) return;
    const quoteId = String(req.query.quote_id || '').trim().slice(0, 200);
    const salesId = String(req.query.sales_id || '').trim().slice(0, 200);
    if (!quoteId && !salesId) return res.status(400).json({ ok: false, error: 'quote_id 가 필요합니다.' });
    res.json(await require('../services/trackB.service').quotePayGroups({ quoteId, salesId }));
  } catch (err) {
    next(err);
  }
});

router.get('/payback-ledger/items', async (req, res, next) => {
  try {
    if (!_paybackLedgerAuth(req, res)) return;
    const ids = String(req.query.batch_ids || '').split(',');
    const out = await paybackLedgerFeed.batchItems(ids);
    if (!out.ok) return res.status(400).json(out);
    res.json(out);
  } catch (err) {
    next(err);
  }
});

// ═══════════════════════════════════════════════════════════
// 외부(인트라넷) 보낸 오더 조회 — 공유 시크릿 인증 (JWT 불필요)
// GET /api/order/intake/list?requester=이름  → 보낸 오더 + 현재 상태
// 키: X-Intake-Key 헤더 또는 ?intakeKey=  (requester 생략 시 전체)
// ═══════════════════════════════════════════════════════════
router.get('/intake/list', async (req, res, next) => {
  try {
    await _ensureTables();
    const expected = process.env.ORDER_INTAKE_KEY;
    if (!expected) {
      return res.status(503).json({ ok: false, error: 'intake 키가 서버에 설정되지 않았습니다. (ORDER_INTAKE_KEY)' });
    }
    const key = req.headers['x-intake-key'] || req.query.intakeKey;
    if (!key || key !== expected) {
      return res.status(401).json({ ok: false, error: '인증에 실패했습니다.' });
    }
    const requester = (req.query.requester || '').toString().trim();
    const params = [];
    let where = 'WHERE deleted_at IS NULL';
    if (requester) {
      params.push(requester);
      where += ' AND created_by = $1';
    }
    const { rows } = await pool.query(
      `SELECT id, title, status, created_by, recruit_count, start_date,
              inflow_type, work_kind,
              -- 카드 첫 화면에서 자주 보는 짧은 값만 가산한다. 긴 안내 문구·HTML은
              -- /intake/:id 상세 조회로만 보내 목록 폴링 응답이 200건분으로 불어나지 않게 한다.
              purchase_time, delivery_type, review_type, pay_amount, daily_count,
              work_sheet_url, linked_campaign_id, chat_room_url, admin_memo,
              source_review_order_id, source_revision, intranet_advertiser_id, created_at, updated_at,
              -- 134: 연결 작업(작업표)이 삭제된 시각 — 인트라넷 "보낸 오더" 카드가 그대로 표시한다.
              tab_deleted_at, tab_deleted_tab,
              -- ★ 원본 수정 잠금 판정 재료(2026-09-21) — 이 둘이 없어서 인트라넷은 저장해 보고
              --   409 를 받아야 잠김을 알 수 있었다. 판정은 서버가 하고 아래에서 결과를 싣는다.
              advertiser_id, deleted_at
         FROM work_orders ${where}
        ORDER BY created_at DESC
        LIMIT 200`,
      params
    );
    /* ★ 화면이 "무엇을 잠글지" 를 스스로 판정하지 않게 결과를 그대로 싣는다(사본 0).
       ★ 잠기지 않은 오더는 `source_editable` 이 null — "전부 가능" 과 구분된다. */
    res.json({ ok: true, data: rows.map(row => Object.assign({}, row, {
      source_edit_locked: isSourceEditLocked(row),
      source_editable: sourceEditableFields(row),
    })) });
  } catch (err) {
    next(err);
  }
});

// ═══════════════════════════════════════════════════════════
// 결정 529 — 반려·보완요청 뒤 7일 동안 변화가 없는 오더 자동 삭제(인트라넷이 하루 한 번 부른다)
// GET  /api/order/intake/returned             돌려보낸 오더와 지울 수 있는 때 · 읽기 전용 (★ '/intake/:id' 보다 앞)
// POST /api/order/intake/:id/returned-delete  { status, idle_since } — 목록에서 본 그대로일 때만 삭제 · 아니면 409 + code
// 키: X-Intake-Key 헤더만.
// ═══════════════════════════════════════════════════════════
router.get('/intake/returned', async (req, res, next) => {
  try {
    if (!_paybackLedgerAuth(req, res)) return;
    await _ensureTables();
    res.json(await require('../services/returnedOrderCleanup.service').listReturnedOrders());
  } catch (err) { next(err); }
});
router.post('/intake/:id/returned-delete', async (req, res, next) => {
  try {
    if (!_paybackLedgerAuth(req, res)) return;
    await _ensureTables();
    const b = req.body || {};
    if (!b.status || !b.idle_since) return res.status(400).json({ ok: false, error: 'status와 idle_since가 필요합니다.' });
    const out = await require('../services/returnedOrderCleanup.service')
      .deleteReturnedOrder(String(req.params.id || '').trim(), { status: String(b.status), idleSince: String(b.idle_since) });
    res.status(out.ok ? 200 : out.code === 'not_found' ? 404 : 409).json(out);
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════════════════════
// 외부(인트라넷) 보낸 오더 상세 조회 — 공유 시크릿 인증 (JWT 불필요)
// GET /api/order/intake/:id  → 단건 전체 필드 반환 (상세 복원용)
// 키: X-Intake-Key 헤더 또는 ?intakeKey=
// ※ list 는 일부 필드만 내려주므로, 상품/리뷰/유입가이드 등 전체 상세는 이 경로로 조회.
//   삭제된(soft delete) 오더도 복원 목적상 반환하며 deleted_at 으로 상태 식별 가능.
// ※ 라우트 순서: '/intake/list' 가 위에서 먼저 매칭되므로 'list' 와 충돌 없음 (id는 wo_*).
// ═══════════════════════════════════════════════════════════
router.get('/intake/:id', async (req, res, next) => {
  try {
    await _ensureTables();
    const expected = process.env.ORDER_INTAKE_KEY;
    if (!expected) {
      return res.status(503).json({ ok: false, error: 'intake 키가 서버에 설정되지 않았습니다. (ORDER_INTAKE_KEY)' });
    }
    const key = req.headers['x-intake-key'] || req.query.intakeKey;
    if (!key || key !== expected) {
      return res.status(401).json({ ok: false, error: '인증에 실패했습니다.' });
    }
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ ok: false, error: 'id가 필요합니다.' });

    const { rows } = await pool.query('SELECT * FROM work_orders WHERE id = $1 LIMIT 1', [id]);
    if (rows.length === 0) {
      return res.status(404).json({ ok: false, error: '오더를 찾을 수 없습니다.' });
    }
    /* 상세도 같은 판정을 싣는다 — 목록과 갈리면 화면이 창을 열 때와 목록에서 다른 잠금을 본다. */
    res.json({ ok: true, data: Object.assign({}, rows[0], {
      source_edit_locked: isSourceEditLocked(rows[0]),
      source_editable: sourceEditableFields(rows[0]),
    }) });
  } catch (err) {
    next(err);
  }
});

// ═══════════════════════════════════════════════════════════
// 결정 387 — 오더 삭제 영향(남는 모집공고·작업보드) 미리보기 · 읽기 전용(쓰기 0)
// GET /api/order/intake/:id/delete-impact   (:id = 리뷰웹 작업오더 id — 삭제 경로와 같은 id)
// 키: **X-Intake-Key 헤더만** + 시간 일정 비교(_intakeKeyMatches · /shared 와 같은 모양). 주소·본문 열쇠는 받지 않는다.
// 응답: { ok:true, id, deleted, kept }  — kept 는 삭제 응답의 kept 와 같은 모양(workTabDelete.orderDeleteImpact 하나).
//   kept.known === false 면 「확인하지 못했습니다」(절대 「남는 것 없음」 아님).
// ═══════════════════════════════════════════════════════════
router.get('/intake/:id/delete-impact', async (req, res, next) => {
  try {
    await _ensureTables();
    const expected = process.env.ORDER_INTAKE_KEY;
    if (!expected) return res.status(503).json({ ok: false, error: 'intake 키가 서버에 설정되지 않았습니다. (ORDER_INTAKE_KEY)' });
    if (!_intakeKeyMatches(req.headers['x-intake-key'], expected)) return res.status(401).json({ ok: false, error: '인증에 실패했습니다.' });
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ ok: false, error: 'id가 필요합니다.' });
    const { rows } = await pool.query(`SELECT id, deleted_at FROM work_orders WHERE id = $1 LIMIT 1`, [id]);
    if (!rows.length) return res.status(404).json({ ok: false, error: '오더를 찾을 수 없습니다.' });
    const kept = await _deleteKept(id);
    res.json({ ok: true, id, deleted: !!rows[0].deleted_at, kept });
  } catch (err) {
    next(err);
  }
});

/** 결정 387 — 삭제 응답·미리보기의 kept. ★ 절대 throw 하지 않는다(삭제는 이미 끝났다) · 2.5초 상한 · 실패 = known:false. */
async function _deleteKept(id) {
  try {
    return await require('../services/workTabDelete.service').orderDeleteImpact((t, p) => pool.query(t, p), id);
  } catch (e) {
    logger.warn(`[order] ${id} 삭제 영향 확인 실패(삭제는 그대로): ${e && e.message}`);
    return { known: false, reason: 'check_failed' };
  }
}

// ═══════════════════════════════════════════════════════════
// 외부(인트라넷) 보낸 오더 삭제 — 공유 시크릿 인증 (JWT 불필요)
// DELETE /api/order/intake/:id
// 키: X-Intake-Key 헤더 또는 body.intakeKey / ?intakeKey=
// body(선택): { deleted_by, deleted_by_name }
// 권한(관리자/등록자 본인) 검증은 인트라넷 측에서 선행.
// soft delete: 행은 보존(처리 이력·memo_log 유지), deleted_at 으로 목록 제외.
// 응답: { ok:true, id[, alreadyDeleted:true], kept } — kept(결정 387) = 남는 공고·작업보드(정리는 응답 뒤라 「예정」).
//   기존 칸(ok·id·alreadyDeleted)은 그대로 — 옛 인트라넷은 ok 만 본다.
// ═══════════════════════════════════════════════════════════
router.delete('/intake/:id', async (req, res, next) => {
  try {
    await _ensureTables();
    const expected = process.env.ORDER_INTAKE_KEY;
    if (!expected) {
      return res.status(503).json({ ok: false, error: 'intake 키가 서버에 설정되지 않았습니다. (ORDER_INTAKE_KEY)' });
    }
    const b = req.body || {};
    const key = req.headers['x-intake-key'] || b.intakeKey || req.query.intakeKey;
    if (!key || key !== expected) {
      return res.status(401).json({ ok: false, error: '인증에 실패했습니다.' });
    }
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ ok: false, error: 'id가 필요합니다.' });

    const { rows: cur } = await pool.query(
      `SELECT id, deleted_at FROM work_orders WHERE id = $1 LIMIT 1`, [id]
    );
    if (cur.length === 0) {
      return res.status(404).json({ ok: false, error: '오더를 찾을 수 없습니다.' });
    }
    // 이미 삭제됨 → 멱등 처리 (재시도 안전)
    if (cur[0].deleted_at) {
      const kept = await _deleteKept(id);
      res.json({ ok: true, id, alreadyDeleted: true, kept });
      // ★ 결정 254(Codex PR #1646): 지난번 정리가 재배포·일시 오류로 못 돌았어도 다시 보낸 삭제 요청이 정리를 다시 시도한다(멱등 — 이미 지웠으면 no_tab)
      setImmediate(() => {
        require('../services/workTabDelete.service').autoCleanupDeletedOrderTab(id, { by: '인트라넷 오더 삭제(재시도)' })
          .catch(e => logger.warn(`[order] 오더 삭제 후 작업 정리 재시도 실패(무시): ${e.message}`));
      });
      return;
    }

    await pool.query(
      `UPDATE work_orders SET
         deleted_at = NOW(),
         deleted_by = $2,
         deleted_by_name = $3,
         updated_at = NOW()
       WHERE id = $1`,
      [id, (b.deleted_by || '').toString().trim(), (b.deleted_by_name || '').toString().trim()]
    );

    logger.info(`[order] 인트라넷 작업오더 삭제: ${id} (by ${b.deleted_by || '?'})`);
    const kept = await _deleteKept(id);
    res.json({ ok: true, id, kept });
    /* ★★ 결정 254 — 그 오더가 만든 작업이 손대지 않은 빈 작업이면 함께 정리한다(응답 뒤 · 절대 throw 없음).
       지우고 다시 올리면 빈 작업보드가 남아 같은 작업이 두 개로 보이던 문제(10/7 탄소매트·10/14 라자가구). 손댄 작업은 남기고 홈 목록에 "원본 오더 삭제됨". */
    const _by = `인트라넷 오더 삭제(${(b.deleted_by_name || b.deleted_by || '').toString().trim() || '?'})`;
    setImmediate(() => {
      require('../services/workTabDelete.service').autoCleanupDeletedOrderTab(id, { by: _by })
        .catch(e => logger.warn(`[order] 오더 삭제 후 작업 정리 실패(무시): ${e.message}`));
    });
  } catch (err) {
    next(err);
  }
});

// ═══════════════════════════════════════════════════════════
// 외부(인트라넷) 보낸 오더 수정 — 공유 시크릿 인증 (JWT 불필요)
// PATCH /api/order/intake/:id  (= PUT /api/order/intake/:id = POST /api/order/intake/:id/update)
// 인트라넷 "리뷰 오더"에서 기존 작업오더 수정 시 리뷰웹 인박스 원본도 함께 갱신.
// 키: X-Intake-Key 헤더 또는 body.intakeKey / ?intakeKey=  (생성 API와 동일)
// body: { ...INTAKE_EDITABLE_FIELDS, updated_by?, updated_by_name? }
//   - 전달된 필드만 부분 수정(PATCH 의미). title/work_sheet_url 은 빈값으로 지우기 금지.
//   - 응답: { ok: true, id, data: {...updatedOrder} }
//   - 없는 id → 404 / 삭제·완료 등 수정 불가 상태 → 409 / 인증 실패 → 401
// ═══════════════════════════════════════════════════════════
async function _intakeUpdateHandler(req, res, next) {
  try {
    await _ensureTables();
    const expected = process.env.ORDER_INTAKE_KEY;
    if (!expected) {
      return res.status(503).json({ ok: false, error: 'intake 키가 서버에 설정되지 않았습니다. (ORDER_INTAKE_KEY)' });
    }
    const b = req.body || {};
    const key = req.headers['x-intake-key'] || b.intakeKey || req.query.intakeKey;
    if (!key || key !== expected) {
      return res.status(401).json({ ok: false, error: '인증에 실패했습니다.' });
    }
    const id = String(req.params.id || '').trim();
    if (!id || id === 'list') return res.status(400).json({ ok: false, error: 'id가 필요합니다.' });
    // ★★ 결정 404 — 옛 수정 경로도 같은 문(보냈을 때만 — 안 보낸 칸은 그대로 둔다).
    if (b.work_kind !== undefined && !isWorkKindReady(b.work_kind)) return res.status(409).json(workKindNotReadyBody(b.work_kind));

    // 현재 상태 확인 (존재/삭제/완료 여부)
    const { rows: cur } = await pool.query(
      `SELECT id, status, deleted_at, delivery_type, courier_proxy, linked_campaign_id, bidir_state, advertiser_id,
              recruit_count, daily_count, daily_count_text, skip_weekends, holidays, review_type, review_type_mix, delivery_type_mix,
              recall_courier, recall_product, work_kind, product_distribution_mode, start_date, product_options_json, linked_tab_name, delivery_review_fee_mix
         FROM work_orders WHERE id = $1 LIMIT 1`, [id]
    );
    if (cur.length === 0) {
      return res.status(404).json({ ok: false, error: '오더를 찾을 수 없습니다.' });
    }
    if (cur[0].deleted_at) {
      return res.status(409).json({ ok: false, error: '삭제된 작업오더는 수정할 수 없습니다.' });
    }
    if (cur[0].status === 'done') {
      return res.status(409).json({ ok: false, error: '완료된 작업오더는 수정할 수 없습니다.' });
    }
    try { _prepareDualEditProductOptions(cur[0], b); }
    catch (err) {
      if (err instanceof ProductOptionsError) return res.status(400).json({ ok: false, code: err.code, error: err.message });
      throw err;
    }
    // ★★ 결정 420 Q2 — 영수증리뷰: 모집 인원·상품 인원 = 영수증 장수(잠금 비교 전 · 총모집만 보내면 저장된 영수증 장수).
    _followReceiptRecruit(b, cur[0]);

    /* ★ 양방향 4단계-3(결정 275): 양방향 연결 오더의 공유 칸은 이 옛 경로(작업오더 ID 직접 수정)로 바꾸지 않는다 —
       공유 저장(applySharedPatch)을 건너뛰면 버전·스냅숏·공고 투영·인트라넷 송신이 모두 빠진다. 지금 인트라넷은 이 경로를
       쓰지 않는다(원본 수정 /intake/source/:id 만). 공유 칸이 아닌 칸만이면 종전대로. 조건은 원본 수정 분기와 같다. */
    if (cur[0].bidir_state === 'on' && (await readBidirSwitch(pool)).in2rw === 'apply') {
      // courier_proxy 만 보내도 아래에서 배송유형·부속정보(공유 칸)를 다시 계산해 쓰고, product_option 은 상품 구성의 글 사본이다(검토 2026-10-20).
      const sharedKeys = [...SHARED_FIELDS.map(f => f.key), 'product_options_json', 'product_option', 'courier_proxy'].filter(k => b[k] !== undefined);
      if (sharedKeys.length) {
        return res.status(409).json({ ok: false, code: 'bidir_use_source', fields: sharedKeys,
          error: '리뷰오더와 맞춰지는 오더입니다. 공통 칸은 인트라넷 리뷰오더 수정으로 바꿔 주세요.' });
      }
    }
    /* ★ 7단계 🔴5(2026-10-20): 접수된 오더(작업표·공고가 이미 만들어짐)의 작업표 칸은 이 옛 경로로도 바꾸지 않는다 — 원본 수정(/intake/source)은
       접수 뒤 이 칸들을 409 로 막는데(SOURCE_EDIT_AFTER_ACCEPT) 이 경로만 잠금이 없어 작업표와 어긋날 수 있었다. 같은 값을 다시 보내는 것은 통과. */
    const _legacyOptions = b.product_options_json !== undefined ? _requestOptionsJson(b) : undefined;
    if (b.work_kind !== undefined && _acceptedWorkKindChanged(cur[0], b.work_kind)) {
      return res.status(409).json({ ok: false, code: 'accepted_kind_locked', fields: ['work_kind'], error: ACCEPTED_KIND_CHANGE_ERROR });
    }
    // ★★ 결정 414 — 예약 자리표가 깔린 오더는 이 옛 경로로도 자리표를 정한 값을 바꾸지 않는다(원본 수정과 같은 판정 · 같은 문구).
    if (await _bookingCalendarLocked(cur[0])) {
      const lk = _bookingLockedFields(cur[0], b, _legacyOptions);
      if (_bookingLockHit(lk)) { const body = _bookingLockBody(cur[0], lk); return res.status(409).json({ ...body, fields: body.blocked_fields }); }
    }
    if (await _receiptPoolLocked(cur[0])) {   // ★ 결정 438 — 영수증 오더 접수 뒤 잠금(원본 수정과 같은 판정·같은 문구)
      const lk = _receiptLockedFields(cur[0], b, _legacyOptions);
      if (_receiptLockHit(lk)) { const body = _receiptLockBody(cur[0], lk); return res.status(409).json({ ...body, fields: body.blocked_fields }); }
      if (_receiptHasChange(lk)) { const body = _receiptLockBody(cur[0], lk, { pending: true }); return res.status(409).json({ ...body, fields: body.blocked_fields }); }   // 결정 444 — 덧붙이기·빼기는 인트라넷 원본 수정만
    }
    if (isSourceEditLocked(cur[0]) || await _qnaCalendarLocked(cur[0])) {
      // 종전 잠금이 걸린 오더는 종전 비교 그대로, Q&A 자리표 잠금만 걸린 오더는 자리표 칸만 본다.
      const locked = isSourceEditLocked(cur[0])
        ? _acceptedWorktableLockedFields(cur[0], b, _legacyOptions)
        : _qnaLockedFields(cur[0], b, _legacyOptions);
      if (locked.length) {
        return res.status(409).json({ ok: false, code: 'accepted_worktable_locked', fields: locked,
          error: '이미 접수돼 작업표가 만들어진 오더라 이 칸은 여기서 바꿀 수 없습니다: ' + locked.join(', ') });
      }
    }
    // ★ 이 옛 수정 경로도 구매수량 단계·동시진행 설정은 공통 검증을 거친다.
    //   새 설정이 없으면 동작 불변(빈 단계 키의 잠금 비교 모양 보호 — 결정 167).
    if (b.product_options_json !== undefined && (rawHasQtyTiers(b.product_options_json) || rawHasDualChannels(b.product_options_json))) {
      try {
        b.product_options_json = _normalizeRequestProductOptions(b).json;
      } catch (err) {
        if (err instanceof ProductOptionsError) {
          return res.status(400).json({ ok: false, code: err.code, error: err.message });
        }
        throw err;
      }
    }

    // 배송유형은 단일 입력값이고 택배발송대행 여부는 그 파생값이다. 구형 인트라넷이
    // 둘 중 하나만 보내도 두 저장값을 같이 정규화해 작업표·모집공고와 어긋나지 않게 한다.
    if (b.delivery_type !== undefined || b.courier_proxy !== undefined) {
      const deliveryType = _canonicalDeliveryType(
        b.delivery_type !== undefined ? b.delivery_type : cur[0].delivery_type,
        b.courier_proxy
      );
      b.delivery_type = deliveryType;
      b.courier_proxy = _courierProxyFromDelivery(deliveryType, b.courier_proxy);
      /* ★★ 배송유형이 바뀌면 부속정보도 그 종류에 맞춰 다시 세운다 — 안 하면 혼합→실배송으로
         바꿔도 옛 조합이 남아 **작업표가 유령 배분을 돈다**(_reviewTypeMixJson 의 정리 규율과 같다).
         ★ 명시 전송이 없으면 문장 파싱 폴백이 채우고, 종류가 아니면 빈 값으로 정리된다. */
      b.delivery_type_mix = _deliveryMixJson(b, deliveryType);
      const _rc = _recallFields(b, deliveryType);
      b.recall_courier = _rc.courier;
      b.recall_product = _rc.product;
    }

    /* ★ 240 — 혼합 유형별 리뷰비: 깨진 값은 400 · 접수된 오더의 혼합 금액은 이 옛 경로로도 바꾸지 않는다(공고가 정본 — 공유 칸 아님) ·
       배송유형이 혼합이 아니게 바뀌면 비운다 · 안 보낸 혼합은 유지(SET 에서 뺀다). */
    if (b.delivery_review_fee_mix !== undefined || b.delivery_type !== undefined || b.courier_proxy !== undefined) {
      const effDelivery = (b.delivery_type !== undefined || b.courier_proxy !== undefined) ? b.delivery_type : cur[0].delivery_type;
      const feeErr = _deliveryFeeMixError(b, effDelivery);
      if (feeErr) return res.status(400).json({ ok: false, code: 'delivery_fee_mix_invalid', error: feeErr });
      const feeParam = _deliveryFeeMixParam(b, effDelivery);
      if (feeParam !== null && b.delivery_review_fee_mix !== undefined && isSourceEditLocked(cur[0])
          && deliveryBaseType(effDelivery) === '혼합'
          && _sourceCompareValue('delivery_review_fee_mix', feeParam) !== _sourceCompareValue('delivery_review_fee_mix', cur[0].delivery_review_fee_mix)) {
        return res.status(409).json({ ok: false, code: 'delivery_fee_mix_locked', fields: ['delivery_review_fee_mix'],
          error: '이미 접수된 오더라 실배송·빈박스 유형별 리뷰비는 여기서 바꿀 수 없습니다. 리뷰웹시스템 모집공고에서 고쳐 주세요.' });
      }
      if (feeParam === null) delete b.delivery_review_fee_mix; else b.delivery_review_fee_mix = feeParam;
    }

    // 동적 SET (전달된 수정 가능 필드만 — 부분 수정)
    const sets = [];
    const vals = [];
    let i = 1;
    let touched = 0;
    for (const f of INTAKE_EDITABLE_FIELDS) {
      if (b[f] === undefined) continue;
      // 필수 필드는 빈값으로 지우기 금지 (기존 값 보호)
      if (f === 'title' && !String(b[f]).trim()) {
        return res.status(400).json({ ok: false, error: '작업명은 비울 수 없습니다.' });
      }
      // ★ work_sheet_url 은 선택 항목이 되었으므로 빈값(=시트 미첨부로 되돌리기) 허용.
      //   접수 게이트가 URL+gid를 재검증하므로 빈값이 접수 흐름을 오염시키지 않는다.
      sets.push(`${f} = $${i++}`);
      if (f === 'start_date') vals.push(_dateOrNull(b[f]));
      else if (f === 'courier_proxy') vals.push(b[f] === true || b[f] === 'true');
      else if (f === 'review_fee') vals.push(_intOrZero(b[f]));
      else if (f === 'guide_images') vals.push(_guideImagesJson(b[f]));   // 배열 → 정규화 JSON(090)
      else if (f === 'skip_weekends') vals.push(_boolOrNull(b[f]));       // 097 — 안 보냄/끔 구분
      else if (f === 'holidays') vals.push(_holidaysJson(b[f]));          // 097 — 배열 → 정규화 JSON
      else if (f === 'product_distribution_mode') vals.push(_productDistributionMode(b[f]));
      // ★ 099: 저장 시점에 표준 key 로 정규화한다 — 인트라넷은 라벨('블로그체험단')을 보낼 수도,
      //   코드값을 보낼 수도 있는데 원장에 두 표기가 섞이면 SQL 로 거르는 곳(준비 행 판정 등)이
      //   둘 다 알아야 한다. 판정 함수는 어차피 둘 다 읽지만 **원장은 한 표기로 굳힌다**.
      else if (f === 'work_kind') vals.push(workKindForStore(b[f]));
      else if (INTAKE_INT_FIELDS.has(f)) vals.push(_intOrZero(b[f]));
      else vals.push(b[f]);
      touched++;
    }
    if (touched === 0) {
      return res.status(400).json({ ok: false, error: '수정할 항목이 없습니다.' });
    }
    if (b.recruit_count !== undefined) {
      await assertWorkOrderQuota({ workOrderId: id, recruitTotal: _intOrZero(b.recruit_count) });
    }
    // 감사 필드(누가 수정했는지) — 전달된 경우에만 기록
    if (b.updated_by !== undefined) {
      sets.push(`updated_by = $${i++}`);
      vals.push((b.updated_by || '').toString().trim());
    }
    if (b.updated_by_name !== undefined) {
      sets.push(`updated_by_name = $${i++}`);
      vals.push((b.updated_by_name || '').toString().trim());
    }
    sets.push('updated_at = NOW()');
    vals.push(id);

    const { rows } = await pool.query(
      `UPDATE work_orders SET ${sets.join(', ')} WHERE id = $${i} RETURNING *`,
      vals
    );
    const updated = rows[0];
    if (b.recruit_count !== undefined) {
      await syncWorkOrderRecruitTotal({ workOrderId: updated.id, recruitTotal: updated.recruit_count });
    }
    logger.info(`[order] 인트라넷 작업오더 수정: ${id} (by ${b.updated_by || '?'}, fields=${touched})`);

    // ★ 관리자 대시보드에 실시간 시스템알림 (SSE) — 인박스 원본이 인트라넷에서 수정됨
    const who = (b.updated_by_name || b.updated_by || '').toString().trim() || '인트라넷';
    try {
      sse.emitOrderUpdate({
        id: updated.id,
        title: updated.title,
        status: updated.status,
        updated_by: b.updated_by || '',
        updated_by_name: b.updated_by_name || '',
        message: `"${updated.title}" · 수정자 ${who} (인트라넷)`,
      });
    } catch (e) {
      logger.warn(`[order] order_update SSE 알림 실패: ${e.message}`);
    }

    res.json({ ok: true, id, data: updated });
  } catch (err) {
    next(err);
  }
}

// 인트라넷이 시도하는 후보 method/URL 을 모두 동일 핸들러로 처리 (PATCH/PUT/POST .../update)
router.route('/intake/:id').put(_intakeUpdateHandler).patch(_intakeUpdateHandler);
router.post('/intake/:id/update', _intakeUpdateHandler);

// ═══════════════════════════════════════════════════════════
// 유입가이드 이미지 — 인트라넷·리뷰웹 공용 전용 Drive 폴더에 "비공개" 저장
// 인증: X-Intake-Key(인트라넷) 또는 JWT(내부 staff/admin)
// body: { imageBase64, mimeType, fileName? }
//   → { ok, id, url, viewUrl }  (url/viewUrl = 리뷰웹 프록시 — Drive 파일은 비공개)
// 전용 폴더: env GUIDE_FOLDER_ID 우선, 없으면 AI_REVIEW_FOLDER 하위 [유입가이드] 자동
// ═══════════════════════════════════════════════════════════
function _guideImageAuthed(req) {
  const intakeKey = (req.body && req.body.intakeKey) || req.headers['x-intake-key'];
  if (process.env.ORDER_INTAKE_KEY && intakeKey === process.env.ORDER_INTAKE_KEY) return true;
  try {
    const tok = (req.headers.authorization || '').split(' ')[1];
    if (tok) return isTrustedLoginToken(jwt.verify(tok, process.env.JWT_SECRET)); // 결정 201 — 로그인 토큰만(공고수정 토큰 제외)
  } catch (_) { /* fallthrough */ }
  return false;
}
function _publicApiBase(req) {
  return (process.env.PUBLIC_API_URL || ('https://' + req.get('host'))).replace(/\/+$/, '');
}

router.post('/guide-image', async (req, res, next) => {
  try {
    const b = req.body || {};
    if (!_guideImageAuthed(req)) {
      return res.status(401).json({ ok: false, error: '인증에 실패했습니다.' });
    }
    // 썸네일 URL 수집: base64 없이 imageUrl만 오면 허용 CDN에서 서버가 직접 받아온다.
    // 쿠팡 상품 HTML은 봇차단(403)이지만 이미지 CDN(coupangcdn.com)은 미차단 —
    // 관리자가 브라우저에서 "이미지 주소 복사"한 URL을 붙여넣는 우회 경로(SSRF 가드는 thumbFetch).
    if ((!b.imageBase64 || !String(b.imageBase64).trim()) && b.imageUrl) {
      try {
        const got = await fetchThumbFromUrl(b.imageUrl);
        b.imageBase64 = got.base64;
        b.mimeType = got.mimeType;
        if (!b.fileName) b.fileName = 'campthumb_url_' + Date.now();
      } catch (e) {
        logger.warn(`[order] guide-image URL 수집 실패: ${e.message}`);
        return res.status(400).json({ ok: false, error: e.message });
      }
    }
    if (!b.imageBase64 || !String(b.imageBase64).trim()) {
      return res.status(400).json({ ok: false, error: '이미지 데이터가 없습니다.' });
    }

    // 전용 폴더 결정
    let folderId = process.env.GUIDE_FOLDER_ID;
    if (!folderId) {
      const root = process.env.AI_REVIEW_FOLDER_ID || process.env.DRIVE_ROOT_FOLDER_ID;
      if (!root) {
        return res.status(503).json({ ok: false, error: 'Drive 폴더가 설정되지 않았습니다. (GUIDE_FOLDER_ID 또는 AI_REVIEW_FOLDER_ID)' });
      }
      const folder = await drive.ensureFolderPath(root, ['[유입가이드]']);
      folderId = folder.id;
    }

    const ext = ((b.mimeType || 'image/png').split('/')[1] || 'png').split('+')[0];
    let name = (b.fileName || ('guide_' + Date.now())).toString();
    if (!/\.[a-z0-9]+$/i.test(name)) name += '.' + ext;

    // 표시(프록시/썸네일)를 위해 링크 읽기 가능으로 저장. UI에는 프록시 URL만 노출.
    const up = await drive.uploadFileBase64(b.imageBase64, name, b.mimeType || 'image/png', folderId, { shareAnyone: true });
    // 결정 352 — 주소를 돌려주기 전에 허용 목록에 등록(올린 즉시 열리게). 실패하면 올리기 실패로 알린다.
    const _intakeKey = (b.intakeKey) || req.headers['x-intake-key'];
    await imageAllowlist.registerGuideImage(up.id,
      (process.env.ORDER_INTAKE_KEY && _intakeKey === process.env.ORDER_INTAKE_KEY) ? 'upload:intranet' : 'upload:order');

    // 리뷰웹 프록시 URL — Drive 파일은 비공개, 서버가 꺼내 스트리밍
    const proxy = `${_publicApiBase(req)}/api/order/guide-image/${up.id}`;
    res.json({ ok: true, id: up.id, url: proxy, viewUrl: proxy });
  } catch (err) {
    next(err);
  }
});
_handlers.guideImageUpload = lastRouteHandler(router); // Track B 프록시가 이 이름으로 부른다(결정 270)

// GET /api/order/guide-image/:id — Drive 파일을 서버가 받아 스트리밍 (이미지 표시용)
// <img src>가 헤더 인증을 못 보내므로 토큰 없이 동작. id는 추측 불가한 Drive fileId.
// 스트리밍 실패 시(권한/네트워크) Drive thumbnail로 302 폴백.
//   ★ 결정 352 — guide_image_files 에 등록된 번호만(올린 곳 3곳이 등록 · 지난 사진은 migration 216 이 들여옴).
//     목록 밖·캡처·이체결과 = 404 + 드라이브 읽기 0. 판정 조회 실패는 fail-open 이되 사진(image/*)만.
router.get('/guide-image/:id', async (req, res) => {
  const id = String(req.params.id || '');
  if (!/^[-\w]{20,}$/.test(id)) return res.status(400).send('bad id');
  const verdict = await imageAllowlist.checkGuideImage(id);
  if (!verdict.ok) { res.set('Cache-Control', 'no-store'); return res.status(404).send('not found'); }
  try {
    const f = await drive.downloadFile(id);
    if (verdict.failOpen && !imageAllowlist.isImageMime(f.mimeType)) {
      res.set('Cache-Control', 'no-store'); return res.status(404).send('not found');
    }
    res.set('Content-Type', f.mimeType || 'application/octet-stream');
    // 크로스도메인 <img> 임베드 허용 (helmet 기본 same-origin 이면 pages.dev에서 못 박힘)
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
    res.set('Cache-Control', 'public, max-age=3600');
    return res.send(f.buffer);
  } catch (err) {
    logger.warn(`[order] guide-image 스트리밍 실패(${id}): ${err.message} → thumbnail 폴백`);
    if (req.query.debug) {
      return res.status(500).json({
        ok: false, id,
        error: err.message,
        oauth: !!(process.env.DRIVE_OAUTH_CLIENT_ID && process.env.DRIVE_OAUTH_REFRESH_TOKEN),
        sa: !!(process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || process.env.GOOGLE_PRIVATE_KEY),
        stack: String(err.stack || '').split('\n').slice(0, 4),
      });
    }
    return res.redirect(302, `https://drive.google.com/thumbnail?id=${id}&sz=w2000`);
  }
});

// ═══════════════════════════════════════════════════════════
// 영수증리뷰 영수증 사진 — 결정 418·420 (비공개 · 공개 주소 없음)
//   POST /api/order/receipt-review-image      body { imageBase64, mimeType, fileName? } → { ok, id }   (주소를 돌려주지 않는다)
//   GET  /api/order/receipt-review-image/:id  → 사진(인트라넷 AE 미리보기 · 캐시 금지)
// 인증: X-Intake-Key(인트라넷 서버) 또는 내부 담당자 로그인(master·admin·staff · Authorization 헤더만 — 주소 토큰·업체·리뷰어 불가)
// ★★ 유입가이드(guide-image)와 같은 드라이브 올리기를 쓰되 **세 가지가 다르다**(완화 금지):
//   ① 드라이브 공개 권한을 주지 않는다(shareAnyone:false — 구글 썸네일 주소로도 안 열린다)
//   ② 공개 안내 사진 목록(guide_image_files)에 적지 않고 비공개 영수증 목록(receipt_review_files)에 적는다 —
//      결정 352 거절 목록(PRIVATE_SOURCES)이라 무인증 통로(drive/image·guide-image)·엣지(354)가 이 번호를 거절한다
//   ③ 주소로 받아 오기(imageUrl)를 받지 않는다(영수증 = AE 가 올린 파일만)
// 폴더: env RECEIPT_REVIEW_FOLDER_ID 우선, 없으면 AI_REVIEW_FOLDER_ID(또는 DRIVE_ROOT_FOLDER_ID) 하위 [영수증리뷰]
// ═══════════════════════════════════════════════════════════
const RECEIPT_REVIEW_IMAGE_MIME = /^image\/(?:jpe?g|png|webp|heic|heif|gif)$/i;
function _receiptReviewImageAuth(req) {
  /* ★ 결정 459 — Track B 프록시(`POST /api/trackb/receipt-review-image`)가 로그인 확인(authMiddleware + 내부 직원 + 로그인 토큰)을 끝낸 요청에만 서버 안에서 붙이는 표시.
       워크데스크는 인트라넷 SSO 토큰(via:'intranet')으로 열려 아래 직접 판정이 늘 거절한다 — 그 사람들도 영수증 사진을 올릴 수 있게 한다(올리기만 · 오더를 바꾸지 않음).
       HTTP 입력으로 만들 수 없는 own-property 다(`_trustedAdminView` 와 같은 장치). 이 표시가 없는 직접 호출은 종전 그대로(SSO 토큰 거절). */
  if (Object.prototype.hasOwnProperty.call(req, '_trackbReceiptUploader') && req._trackbReceiptUploader === true && req.admin && ['master', 'admin', 'staff'].includes(req.admin.role)) {
    return { who: 'staff', by: String(req.admin.name || req.admin.role) };
  }
  const intakeKey = req.headers['x-intake-key'] || (req.body && typeof req.body === 'object' ? req.body.intakeKey : undefined);
  if (process.env.ORDER_INTAKE_KEY && intakeKey === process.env.ORDER_INTAKE_KEY) return { who: 'intranet', by: 'intranet' };
  try {
    const tok = (req.headers.authorization || '').split(' ')[1];
    if (!tok) return null;
    const d = jwt.verify(tok, process.env.JWT_SECRET);
    // 결정 201 — 로그인 토큰만 · 내부 담당자만(업체 role advertiser 제외) · 인트라넷 SSO 토큰은 Track B 전용 규율 그대로(제외)
    if (isTrustedLoginToken(d) && ['master', 'admin', 'staff'].includes(d.role) && d.via !== 'intranet') return { who: 'staff', by: String(d.name || d.role) };
  } catch (_) { /* fallthrough */ }
  return null;
}

router.post('/receipt-review-image', async (req, res, next) => {
  try {
    const auth = _receiptReviewImageAuth(req);
    if (!auth) return res.status(401).json({ ok: false, error: '인증에 실패했습니다.' });
    const b = req.body || {};
    const raw = typeof b.imageBase64 === 'string' ? b.imageBase64.trim() : '';
    const dataMime = (/^data:([^;,]+)[;,]/.exec(raw) || [])[1] || '';
    const mime = String(b.mimeType || dataMime || '').trim().toLowerCase();
    if (!raw || !RECEIPT_REVIEW_IMAGE_MIME.test(mime) || (dataMime && !RECEIPT_REVIEW_IMAGE_MIME.test(dataMime))) {
      return res.status(400).json({ ok: false, error: '영수증 사진(이미지 파일)만 올릴 수 있습니다.' });
    }
    /* ★★ 결정 501 — 올리기 **전에** 「네이버 글자 인식으로 읽히는 사진인가」 먼저 본다(스위치 꺼짐이면 건너뜀 = 종전).
       거절(422)이면 드라이브에도 비공개 목록에도 쓰지 않는다. 판정이 못 끝나면(AI 장애·시간 초과 등) 막지 않고 올린 뒤 `ocr.status:'unchecked'` 로 표시만 한다.
       판정 단일 출처 = receiptOcrGate.service · 인트라넷·관리자 창·작업보드 프록시가 전부 이 입구를 지난다(사본 0). */
    const ocrGate = await require('../services/receiptOcrGate.service').screen(raw, mime);
    if (ocrGate.run && ocrGate.status === 'rejected') {
      return res.status(422).json({ ok: false, code: 'receipt_unreadable', reason: ocrGate.reason, error: ocrGate.message, ocr: { status: 'rejected', reason: ocrGate.reason, message: ocrGate.message } });
    }
    let folderId = process.env.RECEIPT_REVIEW_FOLDER_ID;
    if (!folderId) {
      const root = process.env.AI_REVIEW_FOLDER_ID || process.env.DRIVE_ROOT_FOLDER_ID;
      if (!root) return res.status(503).json({ ok: false, error: 'Drive 폴더가 설정되지 않았습니다. (RECEIPT_REVIEW_FOLDER_ID 또는 AI_REVIEW_FOLDER_ID)' });
      folderId = (await drive.ensureFolderPath(root, ['[영수증리뷰]'])).id;
    }
    const ext = (mime.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
    let name = String(b.fileName || ('receipt_' + Date.now())).replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120);
    if (!/\.[a-z0-9]+$/i.test(name)) name += '.' + ext;
    /* ★ 결정 501 자동 세우기: 서버가 돌려 세운 사진이면 **돌린 바이트**를 올린다(리뷰어는 세워진 사진을 받는다). 아니면 원본 그대로. */
    const rotatedImg = ocrGate.run && ocrGate.status === 'ok' && ocrGate.image ? ocrGate.image : null;
    const upBase64 = rotatedImg ? rotatedImg.base64 : raw, upMime = rotatedImg ? rotatedImg.mime : mime;
    const up = await drive.uploadFileBase64(upBase64, name, upMime, folderId, { shareAnyone: false });
    // ★★ 주소(번호)를 돌려주기 **전에** 비공개 목록에 적는다 — 실패하면 올리기 실패(목록 밖 번호는 접수가 거절한다).
    await require('../services/receiptPool.service').registerReceiptUpload(up.id, { source: `upload:${auth.who}`, mimeType: upMime, by: auth.by });
    // 검수 결과 칸은 검수가 돈 경우에만(꺼짐 = 응답이 종전과 똑같다) — 모르는 칸을 무시하는 옛 화면은 그대로 동작한다.
    res.json({ ok: true, id: up.id, ...(ocrGate.run ? { ocr: ocrGate.status === 'unchecked' ? { status: 'unchecked', reason: ocrGate.reason, message: ocrGate.message } : { status: 'ok', ...(ocrGate.rotated ? { rotated: ocrGate.rotated } : {}) } } : {}) });
  } catch (err) {
    next(err);
  }
});
_handlers.receiptReviewImageUpload = lastRouteHandler(router);

router.get('/receipt-review-image/:id', async (req, res) => {
  if (!_receiptReviewImageAuth(req)) return res.status(401).json({ ok: false, error: '인증에 실패했습니다.' });
  const id = String(req.params.id || '');
  if (!/^[-\w]{20,200}$/.test(id)) return res.status(400).send('bad id');
  let known = false;
  try { known = await require('../services/receiptPool.service').isRegisteredReceiptFile(id); }
  catch (e) {
    logger.warn(`[order] 영수증 사진 목록 조회 실패 — 내주지 않음(fail-closed): ${e.message}`);
    res.set('Cache-Control', 'no-store');
    return res.status(503).json({ ok: false, error: '잠시 뒤 다시 시도해 주세요.' });
  }
  if (!known) { res.set('Cache-Control', 'no-store'); return res.status(404).send('not found'); }   // 목록 밖 = 드라이브 읽기 0
  return require('../services/receiptPool.service').sendReceiptImage(res, id);
});

// (AE 대시보드 staff.html 전용 POST /submit · GET /my · PUT /my/update 는 2026-09-28 제거 — 결정 186 49번.
//  AE 오더는 인트라넷 → /intake 로 들어온다.)

// ═══════════════════════════════════════════════════════════
// 관리자(admin/master) — 인박스 / 상태변경 / 필드보정
// staff 차단: adminOrMasterMiddleware
// ═══════════════════════════════════════════════════════════

// PUT /api/order/admin/status — 상태 전이 (전이 규칙 서버 검증)
// body: { id, status, admin_memo?, linked_campaign_id? }
// (PUT /api/order/admin/status 공개 경로는 삭제 — Track B 프록시가 이 핸들러를 이름으로 부른다 · 결정 270)
_handlers.orderAdminStatus = async (req, res, next) => {
  try {
    await _ensureTables();
    const b = req.body || {};
    if (!b.id || !b.status) {
      return res.status(400).json({ ok: false, error: 'id와 status가 필요합니다.' });
    }

    const { rows: cur } = await pool.query(
      `SELECT status, chat_room_url FROM work_orders WHERE id = $1 AND deleted_at IS NULL LIMIT 1`, [b.id]
    );
    if (cur.length === 0) {
      return res.status(404).json({ ok: false, error: '오더를 찾을 수 없습니다.' });
    }

    const from = cur[0].status;
    const to = b.status;
    const allowed = ORDER_TRANSITIONS[from] || [];
    if (from !== to && !allowed.includes(to)) {
      return res.status(400).json({
        ok: false,
        error: `허용되지 않는 상태 전이입니다. (${from} → ${to})`,
      });
    }

    // 상태변경은 보완·반려 전용이다. 사유 없는 상태 변경은 인트라넷에서도
    // 무엇을 고쳐야 하는지 알 수 없으므로 서버에서 막는다(클라이언트 우회 방지).
    if ((to === 'rejected' || to === 'revision') && !String(b.admin_memo || '').trim()) {
      return res.status(400).json({ ok: false, error: '반려 또는 보완요청 사유를 입력해주세요.' });
    }

    // ※ NULLIF($n,'') : 빈 문자열은 "변경 없음"으로 처리해 기존 값 유실 방지
    //    (프론트가 입력칸 값을 항상 전송하므로 COALESCE 만으로는 빈값이 기존값을 덮어씀)
    // ★ 결정 246: 연결 공고(linked_campaign_id)를 바꾸면 같은 잠금·확인(오더당 살아 있는 공고 하나) — 한 트랜잭션.
    const _lc = await pool.connect();
    let rows;
    try {
      await _lc.query('BEGIN');
      const _g = await require('../services/linkedRecruitQuota.service').guardWorkOrderLinkChange(_lc, b.id, b.linked_campaign_id);
      if (_g) { await _lc.query('ROLLBACK'); return res.status(_g.status).json(_g.body); }
    ({ rows } = await _lc.query(
      `UPDATE work_orders SET
         status = $2,
         admin_memo = COALESCE(NULLIF($3, ''), admin_memo),
         chat_room_url = COALESCE(NULLIF($4, ''), chat_room_url),
         linked_campaign_id = COALESCE(NULLIF($5, ''), linked_campaign_id),
         processed_by = $6,
         -- 결정 529: 돌려보낸 시각과 그때의 번호 — 그 뒤 직원이 보완했는지를 이 번호로 안다(7일 자동 삭제)
         returned_at = CASE WHEN $2 IN ('rejected', 'revision') THEN NOW() ELSE returned_at END,
         returned_source_revision = CASE WHEN $2 IN ('rejected', 'revision') THEN COALESCE(source_revision, 0) ELSE returned_source_revision END,
         returned_sync_version = CASE WHEN $2 IN ('rejected', 'revision') THEN COALESCE(sync_version, 0) ELSE returned_sync_version END,
         updated_at = NOW()
       WHERE id = $1 AND deleted_at IS NULL
       RETURNING *`,
      [
        b.id,
        to,
        b.admin_memo !== undefined ? b.admin_memo : null,
        b.chat_room_url !== undefined ? b.chat_room_url : null,
        b.linked_campaign_id !== undefined ? b.linked_campaign_id : null,
        req.admin?.name || '',
      ]
    ));
      await _lc.query('COMMIT');
    } catch (e) {
      await _lc.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      _lc.release();
    }
    if (!rows.length) return res.status(404).json({ ok: false, error: '오더를 찾을 수 없습니다.' });   // 그 사이 삭제됨(결정 529)
    res.json({ ok: true, data: rows[0] });
  } catch (err) {
    next(err);
  }
};

// POST /api/order/admin/accept — 접수: work_sheet_url(gid)의 그 탭을 캠페인 탭 관리에 등록 +
//   작업오더 기본정보를 탭 메타에 자동 입력 + 상태 reviewing 전이 (단일 원자 처리)
// body: { id }
// ★ 동일 탭 재접수(2차 등)는 별도 탭을 만들지 않고 기존 한 줄을 유지한다.
//   차수(1차/2차) 구분은 시트의 '차수' 컬럼 → review_index.round 집계가 담당.
// ★ 중복 방지: tab_name 을 gid가 가리키는 "실제 탭 현재 제목"으로 등록 →
//   인덱스 자동갱신(smartBuild)의 (sheet_id, tab_name) 충돌과 정렬되어 중복 줄이 생기지 않는다.
//   (smartBuild 는 manager/time_range 등 메타 컬럼을 건드리지 않으므로 작업오더 메타는 보존됨)
// (POST /api/order/admin/accept 공개 경로는 삭제 — Track B 프록시가 이 핸들러를 이름으로 부른다 · 결정 270)
_handlers.orderAdminAccept = async (req, res, next) => {
  try {
    await _ensureTables();
    const id = String((req.body || {}).id || '').trim();
    if (!id) return res.status(400).json({ ok: false, error: 'id가 필요합니다.' });

    // 1) 작업오더 로드
    const { rows: cur } = await pool.query(
      `SELECT * FROM work_orders WHERE id = $1 AND deleted_at IS NULL LIMIT 1`, [id]
    );
    if (cur.length === 0) return res.status(404).json({ ok: false, error: '오더를 찾을 수 없습니다.' });
    const o = cur[0];

    // 접수 대상 상태(접수 버튼이 노출되는 상태)가 아니고 이미 탭에 연결돼 있으면 →
    // 부수효과(탭 보강·인덱스 빌드) 없이 멱등 반환 (진행중 오더의 중복 호출/재클릭 방어).
    const ACCEPT_ELIGIBLE = ['submitted', 'revision', 'rejected'];
    if (!ACCEPT_ELIGIBLE.includes(o.status) && o.linked_tab_gid) {
      return res.json({
        ok: true, data: o, tabName: o.linked_tab_name || '',
        alreadyRegistered: true, idempotent: true, indexBuilt: true, skipped: true,
      });
    }
    // 결정 529: 돌려보낸 오더의 재접수 — 작업표를 만들기 전에 자동 삭제와 겹치지 않게 먼저 잡는다.
    if (o.status === 'revision' || o.status === 'rejected') {
      const returned = require('../services/returnedOrderCleanup.service');
      if (!await returned.claimReturnedOrder(id)) return res.status(409).json(returned.AUTO_DELETED_BODY);
    }

    // ════════════════════════════════════════════════════════════════════
    // 2) 탭 해석 — 여기서만 갈린다. 아래 5)campaigns·6)tab_configs·8)상태전이·8b)계약연결은
    //    두 경로가 **완전히 같은 코드**를 탄다(사본을 두면 무시트 작업만 메타가 비는 사고).
    //
    //  ㉮ 시트 경로(기존)   : work_sheet_url(gid) → 구글 메타 조회 → 그 탭
    //  ㉯ 무시트 경로(W2·F1): 작업표를 그 자리에서 만들고 가상 탭을 발급 (구글 호출 0)
    // ════════════════════════════════════════════════════════════════════
    //  ★★ 판정은 `sheetlessAccept.resolveAcceptMode` **단일 출처** — 지금부터 들어오는 작업은
    //     무시트가 기본이라 **work_sheet_url 이 비어 있으면 무시트로 접수**한다(사용자 확정 2026-08-10).
    //     되돌리기 = 킬스위치 `SHEETLESS_ACCEPT_DEFAULT=0`(그때는 아래 2-㉮ 의 400 안내로 떨어진다).
    const { resolveAcceptMode } = require('../services/sheetlessAccept.service');
    const acceptMode = resolveAcceptMode({ workOrder: o, body: req.body });
    const wantSheetless = acceptMode.sheetless;
    let sheetId, gid, tabName, spreadsheetTitle, tabSheetUrl;
    let gidCorrected = false;
    let sheetlessPlan = null;      // 무시트일 때만 채워짐(작업표 행·열 구성)

    if (wantSheetless) {
      const { createSheetlessWorktable, isVirtualSheetId, virtualSheetIdForOrder } =
        require('../services/sheetlessAccept.service');
      // ★ 재접수(2차 등)는 **새 작업표를 또 만들지 않는다** — 이미 연결된 가상 탭을 그대로 쓴다.
      //   (차수 구분은 시트 경로와 동일하게 '차수' 컬럼 → review_index.round 가 담당)
      const priorSheetId = String(o.linked_tab_sheet_id || '');
      // ★★ 이 오더의 가상 시트ID = 오더 id 파생(결정적). 랜덤 발급이던 종전에는 링크 기록(8단계)
      //   **전에** 실패해 빠져나가면 재시도가 매번 새 시트를 만들어 작업바에 같은 이름이 여러 줄
      //   생겼다(2026-08-19 실사고 11줄). 지금은 아래 lookup + `ON CONFLICT (sheet_id, tab_name)`
      //   업서트가 스스로 dedupe 한다.
      const ownSheetId = virtualSheetIdForOrder(o.id);
      // ★ 링크가 안 걸린 잔재(실패 후 재시도)도 흡수한다 — 그 시트에 이미 만들어 둔 탭이 있으면
      //   **그것을 그대로 쓴다**(새 이름으로 또 만들지 않는다 = "동일 탭 재접수" 규율과 같다).
      let priorOwn = null;
      try {
        const { rows: pr } = await pool.query(
          `SELECT tab_name, tab_gid FROM tab_configs WHERE sheet_id = $1 ORDER BY updated_at ASC LIMIT 1`,
          [ownSheetId]
        );
        priorOwn = pr[0] || null;
      } catch (lookupErr) {
        // 조회 실패는 접수를 막지 않는다 — 업서트 키가 결정적이라 중복 줄은 여전히 생기지 않는다.
        logger.warn(`[order/accept] 기존 무시트 탭 조회 실패(접수는 계속): ${lookupErr.message}`);
      }
      if (isVirtualSheetId(priorSheetId) && o.linked_tab_gid && o.linked_tab_name) {
        sheetId = priorSheetId; gid = String(o.linked_tab_gid); tabName = o.linked_tab_name;
        spreadsheetTitle = o.title || tabName; tabSheetUrl = '';
      } else {
        // ★ 잔재가 있으면 **그 탭 이름으로** 계획을 만든다 — sheetId·gid 는 오더 파생이라 이미 같고,
        //   작업표 줄 INSERT 는 `ON CONFLICT DO NOTHING`(멱등)이라 기존 줄은 그대로 보존된다.
        //   그래서 "탭 줄만 남고 명단은 0" 인 실패 잔재가 재시도 한 번으로 정상 상태가 된다.
        if (priorOwn && priorOwn.tab_name) {
          logger.info(`[order/accept] 무시트 재시도 — 기존 작업표 재사용 tab="${priorOwn.tab_name}" sheet=${ownSheetId}`);
        }
        const made = await createSheetlessWorktable({
          workOrder: o,
          tabName: (priorOwn && priorOwn.tab_name) || String((req.body || {}).tabName || '').trim(),
          planOptions: (req.body || {}).planOptions || {},
          by: (req.admin?.name || 'admin'),
        });
        if (!made.ok) {
          return res.status(400).json({ ok: false, error: made.error, blockers: made.blockers || [], sheetless: true });
        }
        sheetId = made.sheetId; gid = made.gid; tabName = made.tabName;
        spreadsheetTitle = made.campaignName; tabSheetUrl = '';
        sheetlessPlan = made;
      }
    } else {
    // 2-㉮) work_sheet_url 검증 (URL + gid 필수) — 시트 경로일 때만 온다.
    //   ★ 여기 URL 없음 400 은 **킬스위치(`SHEETLESS_ACCEPT_DEFAULT=0`) 또는 body.sheetless=false**
    //     일 때만 도달한다. 평시에는 URL 이 비면 위 판정이 무시트로 보내므로 막다른 길이 아니다.
    const url = (o.work_sheet_url || '').trim();
    if (!url) {
      return res.status(400).json({
        ok: false,
        error: '작업시트탭URL이 없습니다. 시트탭 주소(…/edit#gid=숫자)를 입력하거나 작업표를 생성한 뒤 접수해주세요.',
        needsSheet: true,
      });
    }
    const sheetIdMatch = url.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,})/);
    if (!sheetIdMatch) {
      return res.status(400).json({ ok: false, error: '유효한 구글 스프레드시트 URL이 아닙니다.' });
    }
    // ★ 탭 교정 재접수: URL의 gid가 시트에 없을 때(탭 삭제 후 재생성 = gid 변경 등) 프론트가
    //   아래 404 응답의 availableTabs 에서 사람이 고른 gid 를 body.gid 로 다시 보낸다.
    //   사람이 명시적으로 고른 값만 URL 보다 우선한다(자동 이름매칭 폴백은 두지 않는다 —
    //   "잘못된 탭 연결이 빈칸보다 나쁨" 규율).
    const pickGid = String((req.body || {}).gid || '').trim();
    const gidMatch = url.match(/[#?&]gid=(\d+)/);
    if (!gidMatch && !/^\d+$/.test(pickGid)) {
      return res.status(400).json({ ok: false, error: '작업시트탭URL에 gid가 없습니다. 특정 탭 주소(…/edit#gid=숫자)로 등록되어야 캠페인 탭 관리에 자동 반영됩니다.' });
    }
    sheetId = sheetIdMatch[1];
    gid = /^\d+$/.test(pickGid) ? pickGid : gidMatch[1];
    gidCorrected = /^\d+$/.test(pickGid) && (!gidMatch || gidMatch[1] !== pickGid);

    // 3) gid → 실제 탭 현재 제목 해석
    let meta;
    try {
      meta = await getSpreadsheetMeta(sheetId);
    } catch (metaErr) {
      const sa = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || '';
      return res.status(502).json({ ok: false, error: '시트 접근 권한이 없습니다. 서비스 계정을 편집자로 추가해주세요.', serviceAccount: sa });
    }
    spreadsheetTitle = meta._spreadsheetTitle || sheetId;
    const targetSheet = meta.find(s => String(s.properties.sheetId) === gid);
    if (!targetSheet) {
      // ★ 막다른 길 방지: 이 시트에 실제로 있는 탭 목록을 함께 돌려줘 프론트가
      //   "탭 골라서 접수" 교정 흐름을 열 수 있게 한다(사람이 고른 탭만 body.gid 재시도).
      const availableTabs = meta.slice(0, 200).map(s => ({
        gid: String(s.properties.sheetId),
        title: s.properties.title,
        hidden: !!s.properties.hidden,
      }));
      return res.status(404).json({
        ok: false,
        error: `gid=${gid} 에 해당하는 탭을 시트에서 찾을 수 없습니다. (탭이 삭제되었거나 URL이 잘못됨)`,
        gidNotFound: true,
        sheetId,
        urlGid: gid,
        availableTabs,
      });
    }
    tabName = targetSheet.properties.title;
    tabSheetUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/edit#gid=${gid}`;
    }   // ← 탭 해석 분기 끝(여기서부터 두 경로가 같은 코드를 탄다)

    // 멱등 표시: 같은 작업오더가 이미 같은 탭에 연결됨 (재클릭 안전 — 아래 업서트는 모두 idempotent)
    const idempotent = (String(o.linked_tab_gid || '') === gid && o.linked_tab_sheet_id === sheetId);

    // 4) 기등록 판정 — gid 우선 매칭, 매칭된 행의 "실제 tab_name"까지 받아 키 정합 유지.
    //    (같은 gid가 다른 탭명으로 등록돼 있으면 아래 rename 동기화로 현재 제목에 맞춘다)
    const { rows: existingRows } = await pool.query(
      `SELECT tab_name FROM tab_configs
         WHERE sheet_id = $1 AND (tab_gid = $2 OR tab_name = $3)
         ORDER BY (tab_gid = $2) DESC
         LIMIT 1`,
      [sheetId, gid, tabName]
    );
    const wasRegistered = existingRows.length > 0;
    const existingTabName = wasRegistered ? existingRows[0].tab_name : null;

    // 4-1) rename 동기화 — 같은 gid가 "다른 이름"으로 등록돼 있으면 현재 시트 제목으로 맞춘다.
    //   이렇게 해야 (sheet_id, tab_name) 키가 정렬되어 ① 아래 업서트가 기존 행을 갱신하고
    //   ② 인덱스 자동갱신(smartBuild)이 새 줄을 만들지 않아 "동일 탭 한 줄 수렴"이 유지된다.
    //   현재 제목으로 이미 다른 행이 있으면(희박) rename은 생략(유니크 충돌 방지)하고 그 행을 그대로 쓴다.
    if (wasRegistered && existingTabName !== tabName) {
      const { rows: clash } = await pool.query(
        `SELECT 1 FROM tab_configs WHERE sheet_id = $1 AND tab_name = $2 LIMIT 1`,
        [sheetId, tabName]
      );
      if (clash.length === 0) {
        await pool.query(
          `UPDATE tab_configs SET tab_name = $3, updated_at = NOW()
             WHERE sheet_id = $1 AND tab_name = $2`,
          [sheetId, existingTabName, tabName]
        );
      } else {
        logger.warn(`[order/accept] 탭명 동기화 충돌 — "${existingTabName}"→"${tabName}" 생략(현재 제목 행이 이미 존재)`);
      }
    }

    // 5) campaigns 등록(없으면 추가)
    await pool.query(
      `INSERT INTO campaigns (sheet_id, campaign_name, sheet_url)
       VALUES ($1, $2, $3)
       ON CONFLICT (sheet_id, campaign_name) DO UPDATE SET
         sheet_url = EXCLUDED.sheet_url, updated_at = NOW()`,
      // ★ 무시트 탭의 `sheet_url` 은 **빈 값** — 구글 URL 로 조립하면 죽은 링크가 되고,
      //   화면·감사 도구가 그것을 진짜 시트로 오인해 열려 한다(호스트 검증에도 걸린다).
      [sheetId, spreadsheetTitle, wantSheetless ? '' : `https://docs.google.com/spreadsheets/d/${sheetId}/edit`]
    );

    // 6) tab_configs 등록/갱신 — (sheet_id, 현재 탭 제목) 키로 단일 업서트.
    //   메타(manager/time_range/review_type/delivery_type/display_name/campaign_name)는
    //   "비어 있을 때만" 작업오더 값으로 채운다(COALESCE-fill):
    //     · 신규 탭 / 빈 메타로 선등록된 탭 → 작업오더 기본정보로 채움
    //     · 기존 탭(차수 추가 접수, admin이 이미 설정한 메타) → 보존(2차의 다른 값으로 덮지 않음)
    //   taekhap(BOOLEAN)은 빈 값 구분이 불가하므로 신규 INSERT 때만 반영(기존 행은 보존).
    const courierProxy = (o.courier_proxy === true || o.courier_proxy === 'true');
    await pool.query(
      `INSERT INTO tab_configs
         (sheet_id, tab_name, tab_gid, sheet_url, campaign_name, display_name,
          manager, time_range, review_type, delivery_type, taekhap, sheetless, work_kind, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$13,$14, NOW())
       ON CONFLICT (sheet_id, tab_name) DO UPDATE SET
         -- ★★ 이관(무시트)은 **되돌리지 않는다**(OR) — 시트 URL 로 재접수했다고 조용히 시트
         --   기반으로 되돌리면 크론이 옛 시트 값으로 장부를 덮어써 편집분이 사라진다(fail-closed).
         --   되돌리기는 별도 명시 경로로만.
         sheetless     = COALESCE(tab_configs.sheetless, FALSE) OR EXCLUDED.sheetless,
         tab_gid       = COALESCE(NULLIF(tab_configs.tab_gid,''),       EXCLUDED.tab_gid),
         sheet_url     = COALESCE(NULLIF(tab_configs.sheet_url,''),     EXCLUDED.sheet_url),
         campaign_name = COALESCE(NULLIF(tab_configs.campaign_name,''), EXCLUDED.campaign_name),
         display_name  = COALESCE(NULLIF(tab_configs.display_name,''),  EXCLUDED.display_name),
         manager       = COALESCE(NULLIF(tab_configs.manager,''),       EXCLUDED.manager),
         time_range    = COALESCE(NULLIF(tab_configs.time_range,''),    EXCLUDED.time_range),
         -- ★★ 리뷰타입 칸에 **배송유형**('실배송'·'빈박스')이 들어 있으면 그것은 리뷰타입이
         --   아니다 → 보존 대상에서 빼고 작업오더 값으로 교체한다. 그대로 두면 리뷰타입이
         --   영영 '미지정'이라 **구매확정 작업의 정상 제출이 검수에서 전건 불량**이 된다
         --   (2026-08-06 실사고 — 이노크아든_면마스크). 유효한 리뷰타입은 종전대로 보존.
         review_type   = CASE WHEN tab_configs.review_type = ANY($12::text[])
                              THEN EXCLUDED.review_type
                              ELSE COALESCE(NULLIF(tab_configs.review_type,''), EXCLUDED.review_type) END,
         -- ★ 잘못 들어가 있던 배송유형 값은 제 칸으로 옮긴다 — **blank-only**(접수·관리자가
         --   이미 채운 delivery_type 은 절대 덮지 않는다).
         delivery_type = COALESCE(NULLIF(tab_configs.delivery_type,''),
                                  NULLIF(CASE WHEN tab_configs.review_type = ANY($12::text[])
                                              THEN tab_configs.review_type ELSE '' END, ''),
                                  EXCLUDED.delivery_type),
         -- ★ 099 체험단 종류 — **blank-only**(관리자가 탭에서 고쳐 둔 값을 2차 접수가 덮지 않는다).
         --   빈 값 = 리뷰체험단이라 미전송 오더는 종전 동작 그대로.
         work_kind     = COALESCE(NULLIF(tab_configs.work_kind,''),      EXCLUDED.work_kind),
         updated_at    = NOW()`,
      [
        sheetId, tabName, gid, tabSheetUrl, spreadsheetTitle,
        // ★ 065: 탭 담당자는 리뷰웹 닉네임(만두/망고)이다 — 담당AE 실명(manager_name)을 넣으면
        //   탭 설정의 담당자 필터(만두/망고)와 어긋난다. 매핑 실패·랜덤은 빈 값으로 두어
        //   관리자가 직접 고르게 한다(틀린 값보다 빈 값이 낫다).
        (o.title || ''), mapWorkManager(o.work_manager), (o.purchase_time || ''),
        (o.review_type || ''), (o.delivery_type || ''), courierProxy,
        LEGACY_DELIVERY_VALUES,   // $12 — 어휘 단일 출처(utils/reviewType). 사본을 SQL 에 박지 않는다.
        wantSheetless,            // $13 — 무시트 표식(096). 시트 경로는 FALSE 라 기존 동작 불변.
        workKindForStore(o.work_kind),  // $14 — 체험단 종류(099). 빈 값 = 리뷰 = 종전 동작.
      ]
    );

    // 작업오더에서 확정된 규격을 실제 탭에도 고정한다. 재접수는 기존 탭의
    // 규격을 낮추지 않으며, v1 과거 탭은 종전 판정으로 남는다.
    if (Number(o.workboard_schema_version || 1) === 2) {
      await pool.query(
        `UPDATE tab_configs SET workboard_schema_version = 2
          WHERE sheet_id = $1 AND tab_name = $2`, [sheetId, tabName]
      );
    }

    // ════════════════════════════════════════════════════════════════════
    // 7) 장부 채우기 — 여기도 두 경로가 갈린다(재료가 다르다).
    //   ㉮ 시트   : 구글에서 읽어 만든다(buildOneSheet + RAW 미러)
    //   ㉯ 무시트 : 방금 만든 작업표에서 만든다(sheetlessLedger) — 구글 호출 0
    // ★ 순서 계약: tab_configs 에 `sheetless=TRUE` 가 **들어간 뒤**에 불러야 한다
    //   (`rebuildLedgers` 가 fail-closed 로 그 플래그를 확인한다).
    // ════════════════════════════════════════════════════════════════════
    let advertiserProjection = null;
    try {
      advertiserProjection = await projectIntranetAdvertiser(o, {
        workSheetUrl: wantSheetless ? '' : tabSheetUrl,
        by: req.admin?.name || '',
        // ★ 사람이 "같은 업체입니다"라고 확인한 경우에만 기존 업체에 원본 ID 를 백필한다.
        //   (자동 병합 금지 — 이름은 표시값이라 잘못 붙으면 남의 작업·정산·접속링크가 열린다)
        linkAdvertiserId: String((req.body || {}).linkAdvertiserId || '').trim(),
      });
    } catch (projectionErr) {
      const conflict = projectionErr && projectionErr.code === ADVERTISER_NAME_CONFLICT;
      return res.status(409).json({
        ok: false,
        error: `광고주 작업 연결을 완료하지 못했습니다: ${projectionErr.message}`,
        work_order_id: o.id,
        // ★ 막다른 길로 두지 않는다 — 무엇과 겹쳤는지(후보)를 함께 내려 화면이 확인을 받게 한다.
        ...(conflict ? { advertiserNameConflict: projectionErr.detail } : {}),
      });
    }

    let indexBuilt = true;
    let sheetlessResult = null;
    if (wantSheetless) {
      try {
        if (sheetlessPlan) {
          sheetlessResult = await sheetlessPlan.persist();
        } else {
          // 재접수(이미 만들어진 작업표) — 장부만 현재 작업표 기준으로 다시 만든다.
          const { rebuildLedgers } = require('../services/sheetlessLedger.service');
          sheetlessResult = { ledger: await rebuildLedgers({ sheetId, tabName, by: `sheetless-reaccept:${req.admin?.name || ''}` }) };
          // ★ Q&A(결정 321) — 연결까지 끝난 오더를 다시 접수할 때(반려 뒤 재접수 등) 자리표가 비어 있으면 되살린다(줄과 같을 때만). 못 살리면 던진다.
          if (require('../utils/workKind').normalizeWorkKind(o.work_kind) === 'qna') {
            const qnaRepair = await require('../services/qnaSlots.service')
              .repairCalendarIfMissing({ workOrder: o, sheetId, tabName, by: req.admin?.name || 'admin' });
            if (!qnaRepair.ok) throw new Error(`Q&A 자리표 복구 실패: ${qnaRepair.error}`);
            sheetlessResult.qnaRepair = qnaRepair;
          }
          // ★ 네이버예약리뷰(결정 407) — 같은 규율: 자리표가 비어 있으면 줄과 같을 때만 되살린다. 못 살리면 던진다.
          if (require('../utils/workKind').normalizeWorkKind(o.work_kind) === 'booking') {
            const bookingRepair = await require('../services/bookingSlots.service')
              .repairCalendarIfMissing({ workOrder: o, sheetId, tabName, by: req.admin?.name || 'admin' });
            if (!bookingRepair.ok) throw new Error(`예약 자리표 복구 실패: ${bookingRepair.error}`);
            sheetlessResult.bookingRepair = bookingRepair;
          }
          // ★ 영수증리뷰(결정 420) — 같은 규율: 영수증 묶음이 비어 있으면 줄과 같을 때만 되살린다. 못 살리면 던진다.
          if (require('../utils/workKind').isReceiptKind(o.work_kind)) {
            const receiptRepair = await require('../services/receiptPool.service')
              .repairPoolIfMissing({ workOrder: o, sheetId, tabName, by: req.admin?.name || 'admin' });
            if (!receiptRepair.ok) throw new Error(`영수증 묶음 복구 실패: ${receiptRepair.error}`);
            sheetlessResult.receiptRepair = receiptRepair;
          }
        }
      } catch (slErr) {
        /* ★★ Q&A(결정 321) — 자리표 없이 접수를 끝내면(상태 전이) [접수하기] 버튼이 사라져 다시 깔 길이 없다(막다른 길).
           상태를 바꾸기 **전에** 멈춘다 — 다시 누르면 남은 작업표 줄을 재사용해(멱등 INSERT) 같은 자리표를 깐다
           (`persistSheetlessWorktable` 이 줄과 계획이 같은지 먼저 본다). 리뷰·블로그는 종전대로(장부 미완 알림 + 접수 완료). */
        if (require('../utils/workKind').normalizeWorkKind(o.work_kind) === 'qna') {
          logger.error(`[order/accept] ${id} Q&A 자리표 저장 실패 — 접수를 끝내지 않음(다시 접수로 복구): ${slErr.message}`);
          return res.status(409).json({ ok: false, code: 'qna_calendar_failed', work_order_id: o.id,
            error: `Q&A 날짜별 자리표를 만들지 못해 접수를 끝내지 않았습니다 — [접수하기]를 다시 눌러 주세요. (${String(slErr.message || '').slice(0, 160)})` });
        }
        // ★★ 네이버예약리뷰(결정 407) — Q&A 와 같은 이유로 상태를 바꾸기 전에 멈춘다(자리표 없는 예약 작업 = 날짜 고르기가 막힌다).
        if (require('../utils/workKind').normalizeWorkKind(o.work_kind) === 'booking') {
          logger.error(`[order/accept] ${id} 예약 자리표 저장 실패 — 접수를 끝내지 않음(다시 접수로 복구): ${slErr.message}`);
          return res.status(409).json({ ok: false, code: 'booking_calendar_failed', work_order_id: o.id,
            error: `네이버예약리뷰 날짜별 자리표를 만들지 못해 접수를 끝내지 않았습니다 — [접수하기]를 다시 눌러 주세요. (${String(slErr.message || '').slice(0, 160)})` });
        }
        // ★★ 영수증리뷰(결정 420) — 같은 이유로 상태를 바꾸기 전에 멈춘다(영수증 묶음 없는 영수증 작업 = 참여해도 줄 영수증이 없다).
        //   영수증 사진이 비공개 올리기로 올라온 것이 아니면(receipt_file_unregistered) 다시 눌러도 같다 — 문구가 그 사실을 말한다.
        if (require('../utils/workKind').isReceiptKind(o.work_kind)) {
          logger.error(`[order/accept] ${id} 영수증 묶음 저장 실패 — 접수를 끝내지 않음(다시 접수로 복구): ${slErr.message}`);
          return res.status(409).json({ ok: false, code: 'receipt_pool_failed', work_order_id: o.id,
            ...(slErr && slErr.code === 'receipt_file_unregistered' ? { reason: 'receipt_file_unregistered' } : {}),
            error: slErr && slErr.code === 'receipt_file_unregistered'
              ? `영수증리뷰 영수증 묶음을 만들지 못해 접수를 끝내지 않았습니다 — ${String(slErr.message || '').slice(0, 160)}`
              : `영수증리뷰 영수증 묶음을 만들지 못해 접수를 끝내지 않았습니다 — [접수하기]를 다시 눌러 주세요. (${String(slErr.message || '').slice(0, 160)})` });
        }
        // ★ 여기 실패는 "등록은 됐는데 아무 데도 안 보이는" 상태가 된다 → 조용히 넘기지 않는다.
        indexBuilt = false;
        sheetlessResult = { error: slErr.message };
        logger.error(`[order/accept] 무시트 장부 생성 실패 (등록은 완료): ${slErr.message}`);
      }
    } else {
      // 7-㉮) 인덱스 빌드 (best-effort — 실패해도 등록·상태전이는 유지)
      try {
        await buildOneSheet(sheetId);
      } catch (buildErr) {
        indexBuilt = false;
        logger.warn(`[order/accept] 인덱스 빌드 실패 (등록은 완료): ${buildErr.message}`);
      }

      // 7b) RAW 미러 즉시 반영 (best-effort, 비차단 — 등록과 동시에 RAW 미러에 채워짐)
      //     단일 시트만 미러(전체 미러 대기 없음), throttle 경유라 쿼터 안전. 실패해도 등록은 유지.
      setImmediate(() => {
        mirrorOneSheet(sheetId).catch(mirrorErr =>
          logger.warn(`[order/accept] RAW 미러 즉시반영 실패 (등록은 완료): ${mirrorErr.message}`)
        );
      });
    }

    // 8) 상태 전이 reviewing + 링크 기록
    //   접수하기 버튼이 노출되는 상태(submitted/revision/rejected)는 reviewing 으로 전이(모두 허용 전이),
    //   그 외(이미 reviewing 이후)는 상태 유지 — 동일 탭 재접수/재클릭 안전.
    //   processed_by 는 /admin/status 와 동일하게 항상 처리자(req.admin.name)로 기록.
    const nextStatus = ACCEPT_ELIGIBLE.includes(o.status) ? 'reviewing' : o.status;
    //   ★ 탭 교정 재접수(gidCorrected)면 work_sheet_url 도 고른 탭 주소로 함께 교정한다 —
    //     안 고치면 다음 재접수·프리필(gid 우선 재매칭)이 계속 죽은 gid 를 본다.
    //     사람이 명시적으로 고른 경우에만 덮는다($7 = null 이면 기존 값 유지).
    const { rows: upd } = await pool.query(
      `UPDATE work_orders SET
         status = $2,
         linked_tab_sheet_id = $3,
         linked_tab_name = $4,
         linked_tab_gid = $5,
         processed_by = $6,
         work_sheet_url = COALESCE($7, work_sheet_url),
         -- ★ 재접수하면 "작업 삭제됨" 표시를 지운다(134) — 다시 연결됐는데 삭제 배지가
         --   남아 있으면 화면이 거짓을 말한다. 이력은 memo_log(kind:'tab_deleted')에 남는다.
         tab_deleted_at = NULL, tab_deleted_by = NULL, tab_deleted_tab = NULL,
         updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [id, nextStatus, sheetId, tabName, gid, (req.admin?.name || ''), (gidCorrected ? tabSheetUrl : null)]
    );

    let workboardMapping = null;
    if (wantSheetless) {
      try {
        workboardMapping = await require('../services/workboardConsolidation.service').ensureNewWorkTarget({
          sheetId, tabName, by: `order-accept:${req.admin?.name || ''}`,
        });
      } catch (mappingErr) {
        logger.error(`[order/accept] 새 작업보드 ID 연결 실패: ${mappingErr.message}`);
        return res.status(500).json({
          ok: false,
          error: '작업은 등록됐지만 작업보드 연결을 완료하지 못했습니다. 같은 작업을 다시 접수해 주세요.',
          detail: mappingErr.message,
          work_order_id: id,
        });
      }
    }

    // 8b) 정산 계약 자동 연결 (088) — 인트라넷 리뷰오더 등록에서 고른 계약을 그대로 이 탭에 매칭한다.
    //   ★★ 이것이 "계약 매칭을 따로 하지 않아도 되는" 이유. 리뷰웹의 계약 매칭 화면은 이 규칙 이전에
    //      들어온 과거 작업건을 메우는 용도로만 남는다.
    //   ★ 이미 링크가 있으면 **덮지 않는다** — 사람이 고쳐 놓은 매칭을 재접수 한 번으로 되돌리면 안 된다.
    //   ★ fail-soft: 실패해도 접수는 성공(계약은 나중에 화면에서 매칭할 수 있다).
    //   ★★ 규칙(없으면 만듦 · 같으면 빈칸만 채움 · 남의 연결은 안 덮음)은 서비스 한 곳 — 후속 계약 매칭(intake 수정)도 같은 함수를 쓴다(결정 489).
    //      계약 미첨부 오더는 null(종전 동작 — 자동 연결 안 함).
    //   ★★ 계약은 처음 읽은 o 가 아니라 **탭을 적은 그 UPDATE 가 돌려준 행**에서 읽는다(결정 524) — 접수하는 사이 「계약만 잇기」가 끝나면
    //      그쪽은 탭이 없어 pending, 여기는 옛 빈 계약을 봐서 둘 다 성공인데 정산 연결만 빠졌다. 같은 행 잠금을 지나므로 둘 중 하나는 반드시 상대를 본다.
    const linkedOrder = upd[0] || o;
    const settlementLinked = await ensureSettlementLinkForWorkOrder(pool, {
      sheetId, tabName, salesId: linkedOrder.sales_id, quoteId: linkedOrder.quote_id, contractNumber: linkedOrder.contract_number, reason: 'accept',
    });

    // 8c) 업체 소유 자동 지정 — 리뷰오더에서 고른 광고주(원본 연결된 업체)를 이 작업의 소유로 둔다.
    //   ★★ 없으면 광고주·계약이 다 붙어 있어도 업체관리·작업바에서 「미지정」으로 떨어진다(2026-09-23 실사고).
    //   ★ 작업(탭) 단위만 · 이미 누가 소유하면 덮지 않음 · 해제된 행 미부활 — 규율은 서비스 한 곳.
    //   ★ fail-soft: 실패해도 접수는 성공(업체관리에서 손으로 지정할 수 있다). 결과는 응답에 싣는다.
    let ownershipAssigned = null;
    const _ownAdv = (advertiserProjection && advertiserProjection.advertiserId) || (upd[0] && upd[0].advertiser_id) || '';
    if (_ownAdv) {
      ownershipAssigned = await ensureTabOwnership({
        advertiserId: _ownAdv, sheetId, tabGid: gid, by: `자동(작업오더):${req.admin?.name || ''}`,
      });
      if (ownershipAssigned.status === 'failed') {
        logger.warn(`[order/accept] 업체 소유 자동 지정 실패 (접수는 완료): ${ownershipAssigned.error}`);
      } else if (ownershipAssigned.status !== 'already') {
        logger.info(`[order/accept] 업체 소유 자동 지정: ${sheetId}/${tabName} → ${ownershipAssigned.status}`);
      }
    }

    // ★ 결정 325: 저장된 오더의 총모집이 0 이면 접수는 그대로 두고 이상로그 경고 + 응답 표시만(막지 않는다).
    const recruitCountZero = await require('../services/zeroRecruitWarning.service')
      .warnZeroRecruit(upd[0], { stage: 'accept', by: req.admin?.name || '' });

    logger.info(`[order/accept] ${id} → 탭 "${tabName}"${wantSheetless ? '(무시트)' : ''} (${wasRegistered ? '기존탭 연결' : '신규 등록'}), 캠페인=${spreadsheetTitle}, 빌드=${indexBuilt}`);

    res.json({
      ok: true,
      data: upd[0],
      tabName,
      campaignName: spreadsheetTitle,
      alreadyRegistered: wasRegistered,
      idempotent,
      indexBuilt,
      gidCorrected,       // true = 사람이 고른 탭으로 URL 의 죽은 gid 를 교정해 접수함
      settlementLinked,   // linked | already | kept_existing | failed | null(계약 미첨부 오더)
      ownershipAssigned,  // {status: assigned|already|kept_existing|kept_removed|advertiser_ended|no_gid|failed} | null(광고주 없음)
      advertiserProjection,
      workboardMapping,
      sheetless: wantSheetless || undefined,
      recruitCountZero: recruitCountZero || undefined,   // 결정 325 — 리뷰오더 총모집 0(경고만)
      // 무시트일 때만: 만든 작업표 줄 수·장부 결과(실패 사유 포함 — 조용한 누락 금지)
      worktable: wantSheetless ? {
        rows: sheetlessResult && sheetlessResult.slots ? sheetlessResult.slots.created : undefined,
        indexRows: sheetlessResult && sheetlessResult.ledger ? sheetlessResult.ledger.indexRows : undefined,
        error: sheetlessResult && sheetlessResult.error,
      } : undefined,
    });
  } catch (err) {
    next(err);
  }
};

// PUT /api/order/admin/update — 관리자 필드 보정 (선택)
// body: { id, chat_room_url?, admin_memo?, linked_campaign_id? }
router.put('/admin/update', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    await _ensureTables();
    const b = req.body || {};
    if (!b.id) return res.status(400).json({ ok: false, error: 'id가 필요합니다.' });

    // ※ NULLIF($n,'') : 빈 문자열은 "변경 없음" (기존 값 유실 방지)
    // ★ 결정 246: 연결 공고(linked_campaign_id)를 바꾸면 같은 잠금·확인(오더당 살아 있는 공고 하나) — 한 트랜잭션.
    const _lc = await pool.connect();
    let rows;
    try {
      await _lc.query('BEGIN');
      const _g = await require('../services/linkedRecruitQuota.service').guardWorkOrderLinkChange(_lc, b.id, b.linked_campaign_id);
      if (_g) { await _lc.query('ROLLBACK'); return res.status(_g.status).json(_g.body); }
    ({ rows } = await _lc.query(
      `UPDATE work_orders SET
         chat_room_url = COALESCE(NULLIF($2, ''), chat_room_url),
         admin_memo = COALESCE(NULLIF($3, ''), admin_memo),
         linked_campaign_id = COALESCE(NULLIF($4, ''), linked_campaign_id),
         updated_at = NOW()
       WHERE id = $1 AND deleted_at IS NULL
       RETURNING *`,
      [
        b.id,
        b.chat_room_url !== undefined ? b.chat_room_url : null,
        b.admin_memo !== undefined ? b.admin_memo : null,
        b.linked_campaign_id !== undefined ? b.linked_campaign_id : null,
      ]
    ));
      await _lc.query('COMMIT');
    } catch (e) {
      await _lc.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      _lc.release();
    }
    if (rows.length === 0) {
      return res.status(404).json({ ok: false, error: '오더를 찾을 수 없습니다.' });
    }
    res.json({ ok: true, data: rows[0] });
  } catch (err) {
    next(err);
  }
});
_handlers.orderAdminUpdate = lastRouteHandler(router); // Track B 프록시가 이 이름으로 부른다(결정 270)

// ═══════════════════════════════════════════════════════════
// PUT /api/order/admin/edit — 작업오더 관리자 수동 수정
//   (시안: frontend/docs/작업오더_관리자수정_와이어프레임.html · 2026-08-05 사용자 확정)
// body: { id, ...ADMIN_EDIT_FIELDS 중 바꿀 필드만 }
// · 전달된 필드만 부분 수정(PATCH). ★ 빈 값('')은 "지움"이 아니라 "변경 없음"(시안 확정 —
//   칸 비우기 사고 방지, 프론트도 바뀐 필드만 보낸다).
// · ★ 편집 불가 3종(완화 금지): 상태(status)=전용 [상태 변경] 흐름 / 계약건(sales_id·
//   contract_number·quote_id)=인트라넷 발주 확정값·정산 매칭 보호 / work_sheet_url=
//   접수·작업표 생성·gid 교정 재접수가 관리. guide_images 는 1차 제외(업로드 UI 필요).
// · 인트라넷 동기화: 값 자체는 인트라넷 "보낸 오더" 목록이 리뷰웹 원장을 실시간 조회하므로
//   자동 반영 — 여기서는 "무엇이 바뀌었나" 요약을 memo_log 에 남기고 기존 처리메모
//   webhook 으로 알림만 push 한다(수신부 무변경, fail-soft).
// ═══════════════════════════════════════════════════════════
const ADMIN_EDIT_FIELDS = [
  'title', 'start_date', 'manager_name', 'product_option', 'product_options_json',
  'pay_amount', 'review_fee', 'daily_count', 'daily_count_text', 'product_distribution_mode', 'purchase_time',
  'inflow_keyword', 'inflow_type', 'inflow_guide',
  'delivery_type', 'courier_proxy', 'delivery_type_mix', 'recall_courier', 'recall_product',
  'review_type', 'recruit_count',
  'review_guide', 'special_notes', 'product_url', 'goods_cost_type', 'work_manager',
];
const ADMIN_EDIT_LABELS = {
  title: '작업명', start_date: '시작일', manager_name: '담당AE', product_option: '상품·옵션',
  product_options_json: '상품옵션표', pay_amount: '결제금액', review_fee: '리뷰비', daily_count: '일일건수',
  daily_count_text: '일일건수(텍스트)', product_distribution_mode: '투입방식', purchase_time: '구매시간대', inflow_keyword: '유입키워드',
  inflow_type: '유입방식', inflow_guide: '유입가이드', delivery_type: '배송유형',
  courier_proxy: '택배대행', review_type: '리뷰타입', recruit_count: '총모집',
  review_guide: '리뷰가이드', special_notes: '특이사항', product_url: '상품URL',
  goods_cost_type: '물건비', work_manager: '작업담당',
};
// 긴 텍스트는 diff 원문 대신 "내용 수정"으로 요약(메모 도배 방지)
const ADMIN_EDIT_LONGTEXT = new Set(['product_option', 'product_options_json', 'inflow_guide', 'review_guide', 'special_notes']);

function _d10(v) {
  if (!v) return '';
  if (v instanceof Date) {
    const p = n => String(n).padStart(2, '0');
    return v.getFullYear() + '-' + p(v.getMonth() + 1) + '-' + p(v.getDate());
  }
  return String(v).slice(0, 10);
}

// (PUT /api/order/admin/edit 공개 경로는 삭제 — Track B 프록시가 이 핸들러를 이름으로 부른다 · 결정 270)
/**
 * ★★★ 결정 459 — 관리자 공고 수정 창의 영수증 붙이기·빼기 반영 입구: `POST /api/campaign/admin/:id/receipts`(campaign 라우트가 이 핸들러를 **이름으로** 부른다 — 사본 0).
 *   본문 { append:[{file_id}], remove:[영수증 번호(pool_seq)], base_sync_version?, op_id? } — **파일 번호는 서버가 번호로 바꾼다**(화면은 파일 번호를 모른다 · 응답에도 싣지 않는다).
 *   ★ 새 판정·새 실행·새 SQL 0 — 판정 `_receiptLockedFields`(= receiptAppendDecision) · 준비 `_receiptAppendStep` · 실행 `receiptPool.applyReceiptEditInTx`(결정 444)를
 *     `applySharedPatch`(origin rw_admin) 안에서 부른다(잠금 순서 = L1 → 작업오더 행 → 탭 → 공고 행 → 빼는 줄 → 재확인 → 쓰기 · 444 그대로).
 *   ★ `PUT /intake/source` 를 부르지 않고 `source_revision` 을 올리지 않는다(인트라넷 +1 규칙 · AGENTS 「직접 PUT 금지」).
 *   ★ 열림 = `receiptAdminEditGate`(연결 on + in2rw apply + push on + 스위치 receipt_admin_edit on) — 아니면 409 · 쓰기 0(인트라넷이 따라올 수 없는 상태에서 목록이 갈라지는 것을 막는다).
 *   ★ 응답 200 + `{error}` 함정 — 거절은 늘 4xx/5xx 로 명시한다. 응답에 파일 번호 0.
 */
_handlers.orderAdminReceiptEdit = async (req, res, next) => {
  try {
    await _ensureTables();
    const rcp = require('../utils/receiptPool');
    const rps = require('../services/receiptPool.service');
    const A = rcp.RECEIPT_ADMIN_MESSAGES;
    const fail = (status, code, error, extra = {}) => res.status(status).json({ ok: false, code, error, ...extra });
    const campaignId = String(req.params.id || '').trim();
    const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    // ① 요청 모양 — 파일 번호는 모양만 본다(올린 사진인지는 아래에서 비공개 목록으로 확인)
    if ((b.append !== undefined && !Array.isArray(b.append)) || (b.remove !== undefined && !Array.isArray(b.remove))) return fail(400, 'receipt_bad_request', A.bad_request);
    const appendIds = (b.append || []).map(x => (x && typeof x === 'object' && !Array.isArray(x) && typeof x.file_id === 'string') ? x.file_id.trim() : '');
    if (appendIds.some(id => !rcp.isReceiptFileId(id))) return fail(400, 'receipt_file_invalid', A.bad_request);
    const removeNos = (b.remove || []).map(n => (typeof n === 'number' || (typeof n === 'string' && /^\d+$/.test(n.trim()))) ? Number(n) : NaN);
    if (removeNos.some(n => !Number.isSafeInteger(n) || n < 1)) return fail(400, 'receipt_bad_request', A.bad_request);
    if (!appendIds.length && !removeNos.length) return fail(400, 'receipt_bad_request', A.bad_request);
    if (appendIds.length > 100) return fail(400, 'receipt_too_many_append', A.too_many_append);
    if (new Set(appendIds).size !== appendIds.length) return fail(409, 'receipt_file_duplicate', A.duplicate);
    const removeSet = [...new Set(removeNos)];
    // ② 공고 → 연결 작업오더(한 규칙: linkedWorkOrdersForCampaigns) · 열림 판정(단일 출처)
    const { rows: camps } = await pool.query('SELECT id FROM recruit_campaigns WHERE id = $1 AND archived_at IS NULL', [campaignId]);
    if (!camps.length) return fail(404, 'campaign_not_found', '공고를 찾을 수 없어요.');
    const linkedMap = await require('../services/linkedRecruitQuota.service').linkedWorkOrdersForCampaigns(pool, [campaignId], ['id']);
    const linkedId = linkedMap.get(campaignId) && linkedMap.get(campaignId).id;
    const { rows: woRows } = linkedId ? await pool.query('SELECT * FROM work_orders WHERE id = $1', [linkedId]) : { rows: [] };
    const current = woRows[0] || null;
    const sw = await readBidirSwitch(pool);
    const gate = rcp.receiptAdminEditGate({ wo: current, sw, accepted: current ? await _receiptPoolLocked(current) : false, role: req.admin && req.admin.role });
    if (!gate.ok) return fail(gate.status, gate.code, gate.error, { reason: gate.reason });
    if (current.deleted_at || current.status === 'done') return fail(409, 'receipt_admin_order_done', '삭제되었거나 완료된 작업이라 영수증을 바꿀 수 없어요.');
    const live = await require('../services/linkedRecruitQuota.service').liveCampaignForWorkOrders(pool, [current.id]);
    if (!live || String(live.id) !== campaignId) return fail(409, 'receipt_admin_link_required', A.campaign_not_live, { reason: 'campaign_not_live' });
    // ③ 기준 버전 — 화면이 연 뒤 다른 저장이 있었으면 거절(쓰기 0)
    if (b.base_sync_version !== undefined && b.base_sync_version !== null) {
      const bv = Number(b.base_sync_version);
      if (!Number.isSafeInteger(bv) || bv !== Number(current.sync_version || 0)) return fail(409, 'receipt_base_stale', A.stale, { sync_version: Number(current.sync_version || 0) });
    }
    // ④ 번호 → 파일(서버 안에서만) · 지금 목록 = 오더 상품 구성(판정이 비교하는 값)
    const files = await rps.receiptFilesByNo(pool, current.id);
    if (!files) return fail(503, 'receipt_read_failed', A.read_failed);
    const byNo = new Map(files.map(f => [f.no, f]));
    const toRemove = [];
    for (const no of removeSet) {
      const f = byNo.get(no);
      if (!f) return fail(409, 'receipt_no_unknown', A.unknown_no);
      if (f.status === 'open') toRemove.push(f.fileId);   // 이미 뺀(cancelled) 번호 = 재전송 — 다시 빼지 않는다(멱등)
    }
    const { spec: curSpec } = rcp.receiptReviewSpecFromWorkOrder(current);
    if (!curSpec) return fail(409, 'receipt_source_changed', rcp.RECEIPT_EDIT_MESSAGES.source_changed);
    const curList = curSpec.receipts.map(x => x.fileId);
    const curSet = new Set(curList);
    if (toRemove.some(id => !curSet.has(id))) return fail(409, 'receipt_base_stale', A.stale);
    const known = new Set(files.map(f => f.fileId));
    const appendNew = appendIds.filter(id => !curSet.has(id));   // 이미 붙은 사진 = 재전송(멱등) · 한 번 뺀 사진은 아래 실행부가 receipt_file_removed_before 로 막는다
    const items0 = () => rps.receiptItemsForWorkOrder(pool, current.id);
    if (!toRemove.length && !appendNew.length) {
      return res.json({ ok: true, noop: true, sync_version: Number(current.sync_version || 0), total: curList.length, items: await items0() });
    }
    if (appendNew.length) {
      let missing;
      try { missing = await rps.unregisteredFiles(pool, appendNew.filter(id => !known.has(id))); } catch (e) { return fail(503, 'receipt_read_failed', A.read_failed); }
      if (missing.length) return fail(409, 'receipt_file_unregistered', A.unregistered);
    }
    const newList = [...curList.filter(id => !toRemove.includes(id)), ...appendNew];
    if (!newList.length) return fail(409, 'receipt_no_files', A.no_files);
    if (newList.length > rcp.MAX_RECEIPTS) return fail(409, 'receipt_too_many', `영수증은 한 작업에 ${rcp.MAX_RECEIPTS}장까지예요.`);
    // ⑤ 새 상품 구성 = 지금 구성에서 영수증 목록·장수만 바꾼 것(다른 칸은 한 글자도 안 건드린다)
    const optionsJson = (() => {
      const arr = JSON.parse(typeof current.product_options_json === 'string' ? current.product_options_json : JSON.stringify(current.product_options_json));
      const i = arr.findIndex(p => p && typeof p === 'object' && !p.closed);
      const prev = new Map((arr[i].receipt.receipts || []).map(x => [String(x && x.file_id || ''), x]));
      arr[i] = { ...arr[i], receipt: { ...arr[i].receipt, receipts: newList.map(id => prev.get(id) || { file_id: id }) }, base: { ...(arr[i].base || {}), count: newList.length } };
      return JSON.stringify(arr);
    })();
    const nb = { recruit_count: newList.length };
    let candidates;
    if (toRemove.length) { candidates = await rps.unassignedFileIds(pool, current.id); if (candidates == null) return fail(503, 'receipt_read_failed', A.read_failed); }
    const lk = _receiptLockedFields(current, nb, optionsJson, toRemove.length ? { unassignedFileIds: candidates } : undefined);
    if (lk.receipt.includes('receipts_removed')) return fail(409, 'receipt_remove_assigned', rcp.RECEIPT_EDIT_MESSAGES.remove_assigned);
    if (_receiptLockHit(lk)) return res.status(409).json(_receiptLockBody(current, lk));
    if (!_receiptHasChange(lk)) return fail(409, 'receipt_source_changed', rcp.RECEIPT_EDIT_MESSAGES.source_changed);
    const step = await _receiptAppendStep({ current, b: nb, optionsJson, lk });
    if (step.respond) return res.status(step.respond.status).json(step.respond.body);
    const run = step.run;
    if (!run.bidir) return fail(409, 'receipt_admin_link_required', A.link_required, { reason: 'sync_off' });   // 판정 뒤 스위치가 꺼졌다 — 종전 훅 길로 쓰지 않는다(fail-closed)
    const mine = require('../services/sharedPatch.service').readSharedState(current);
    mine.product_options_json = optionsJson;
    mine.recruit_count = String(newList.length);
    const out = await applySharedPatch({
      workOrderId: current.id, mine, baseVersion: Number(current.sync_version || 0), origin: 'rw_admin',
      opId: b.op_id ? String(b.op_id).slice(0, 120) : '', actor: (req.admin && req.admin.name) || '', receiptRun: run,
    });
    if (out.status !== 200 || !out.body || !out.body.ok) return res.status(out.status || 500).json({ ...(out.body || {}), ok: false, ...(out.body && out.body.data ? { data: undefined } : {}) });
    const after = out.body.idempotent ? {} : await _receiptRunAfterCommit(run);   // 커밋 뒤 장부 다시 만들기 + 안내
    logger.info(`[order/receipt-admin] ${current.id} 영수증 +${lk.append.length} −${lk.remove.length} (${lk.from}→${lk.to}) by ${(req.admin && req.admin.name) || '?'}`);
    return res.json({ ok: true, sync_version: Number(out.body.sync_version || 0), ...(out.body.idempotent ? { idempotent: true } : {}), ...after, total: newList.length, items: await items0() });
  } catch (err) {
    if (err && err.receiptEdit) return res.status(err.status || 409).json({ ok: false, code: err.code, error: err.message });
    /* ★ 이 앱의 오류 처리기는 잡히지 않은 예외를 HTTP 200 + {error} 로 돌려준다 — 화면이 성공으로 읽지 않게 여기서 4xx/5xx 로 명시한다(아무것도 바뀌지 않았다: 전부 ROLLBACK). */
    logger.error(`[order/receipt-admin] 영수증 반영 실패(전부 되돌림): ${err && err.message}`);
    if (err && ['55P03', '40P01', '40001'].includes(String(err.code))) return res.status(409).json({ ok: false, code: 'receipt_busy_retry', error: '다른 작업과 겹쳐 아무것도 바꾸지 않았습니다 — 잠시 뒤 다시 눌러 주세요.' });
    return res.status(500).json({ ok: false, code: 'receipt_admin_failed', error: '영수증을 반영하지 못했습니다 — 아무것도 바꾸지 않았습니다. 잠시 뒤 다시 시도해 주세요.' });
  }
};

_handlers.orderAdminEdit = async (req, res, next) => {
  try {
    await _ensureTables();
    const b = req.body || {};
    const id = String(b.id || '').trim();
    if (!id) return res.status(400).json({ ok: false, error: 'id가 필요합니다.' });

    const { rows: cur } = await pool.query(`SELECT * FROM work_orders WHERE id = $1 LIMIT 1`, [id]);
    if (cur.length === 0) return res.status(404).json({ ok: false, error: '오더를 찾을 수 없습니다.' });
    const o = cur[0];
    if (o.deleted_at) return res.status(409).json({ ok: false, error: '삭제된 작업오더는 수정할 수 없습니다.' });
    if (o.status === 'done') return res.status(409).json({ ok: false, error: '완료된 작업오더는 수정할 수 없습니다.' });
    try { _prepareDualEditProductOptions(o, b); }
    catch (err) {
      if (err instanceof ProductOptionsError) return res.status(400).json({ ok: false, code: err.code, error: err.message });
      throw err;
    }
    // ★★ 결정 420 Q2 — 영수증리뷰: 모집 인원·상품 인원 = 영수증 장수(잠금 비교 전 · 총모집만 보내면 저장된 영수증 장수).
    _followReceiptRecruit(b, o);
    /* ★★ Q&A체험단(결정 321) — 자리표가 깔린 오더는 이 화면에서도 작업표 칸(건수·상품·하루 건수·공개 문구·시작일)을 바꾸지 않는다.
       같은 값 재전송은 통과(작업표 칸 잠금과 같은 비교). 리뷰·블로그 오더는 자리표가 없어 종전 그대로. */
    if (await _qnaCalendarLocked(o)) {
      const locked = _qnaLockedFields(o, b, b.product_options_json !== undefined ? _requestOptionsJson(b) : undefined);
      if (locked.length) {
        return res.status(409).json({ ok: false, code: 'qna_calendar_locked', fields: locked,
          error: 'Q&A 작업은 접수 뒤 건수·상품·하루 건수·공개 문구·시작일을 바꿀 수 없습니다 — 일정이 끝날 때 「추가 모집」으로 늘려 주세요.' });
      }
    }
    // ★★ 결정 414 — 예약 자리표가 깔린 오더는 관리자 오더 수정 창에서도 자리표를 정한 값을 바꾸지 않는다(같은 판정 · 같은 값 재전송은 통과).
    if (await _bookingCalendarLocked(o)) {
      const lk = _bookingLockedFields(o, b, b.product_options_json !== undefined ? _requestOptionsJson(b) : undefined);
      if (_bookingLockHit(lk)) { const body = _bookingLockBody(o, lk); return res.status(409).json({ ...body, fields: body.blocked_fields }); }
    }
    if (await _receiptPoolLocked(o)) {   // ★ 결정 438 — 영수증 오더 접수 뒤 잠금(원본 수정과 같은 판정·같은 문구)
      const _ro = b.product_options_json !== undefined ? _requestOptionsJson(b) : undefined;
      const lk = _receiptLockedFields(o, b, _ro);
      if (_receiptLockHit(lk)) { const body = _receiptLockBody(o, lk); return res.status(409).json({ ...body, fields: body.blocked_fields }); }
      if (_receiptHasChange(lk)) { const body = _receiptLockBody(o, lk, { pending: true }); return res.status(409).json({ ...body, fields: body.blocked_fields }); }   // 결정 444 — 덧붙이기·빼기는 인트라넷 원본 수정만
    }

    const managerCapable = b.manager_capable === 1 || b.manager_capable === true || b.manager_capable === '1';
    const hasManagerValue = Object.prototype.hasOwnProperty.call(b, 'work_manager');
    const linkedIntranetOrder = !!String(o.source_review_order_id || '').trim();
    let managerEdit = null;
    if (linkedIntranetOrder && managerCapable && hasManagerValue) {
      if (!req.admin || !['admin', 'master'].includes(req.admin.role)) {
        return res.status(403).json({ ok: false, code: 'manager_admin_required', error: '담당자 변경은 관리자만 할 수 있습니다.' });
      }
      if (String(process.env.BIDIR_HARD_OFF || '').trim() === '1') {
        return res.status(503).json({ ok: false, code: 'bidir_off', error: '양방향 동기화가 긴급 정지되어 담당자를 바꿀 수 없습니다.' });
      }
      const rawManager = String(b.work_manager == null ? '' : b.work_manager).trim();
      const canonicalManager = _canonicalOriginalWorkManager(rawManager);
      if (!canonicalManager) return res.status(400).json({ ok: false, code: 'manager_value_invalid', error: '작업담당은 박세희·박은비·랜덤·기타 중에서 골라 주세요.' });
      const baseVersion = Number(b.manager_base_version);
      const currentVersion = Number(o.sync_version || 0);
      const canonicalCurrent = _canonicalOriginalWorkManager(o.work_manager) || String(o.work_manager || '').trim();
      if ((!Number.isSafeInteger(baseVersion) || baseVersion !== currentVersion) && canonicalCurrent !== canonicalManager) {
        return res.status(409).json({ ok: false, code: 'manager_version_conflict', sync_version: currentVersion,
          error: '작업담당이 다른 저장으로 바뀌었습니다. 화면을 새로고침한 뒤 다시 선택해 주세요.' });
      }
      managerEdit = { target: canonicalManager, baseVersion };
      b.work_manager = canonicalManager;
    }

    // 동적 SET — 화이트리스트 밖 필드(status/sales_id/work_sheet_url 등)는 조용히 무시가 아니라
    // 도달 자체가 불가(목록을 순회하므로). 값이 실제로 달라진 필드만 SET + diff 기록.
    if (b.delivery_type !== undefined || b.courier_proxy !== undefined) {
      const deliveryType = _canonicalDeliveryType(
        b.delivery_type !== undefined ? b.delivery_type : o.delivery_type,
        b.courier_proxy
      );
      b.delivery_type = deliveryType;
      b.courier_proxy = _courierProxyFromDelivery(deliveryType, b.courier_proxy);
      /* ★★ 배송유형이 바뀌면 부속정보도 그 종류에 맞춰 다시 세운다 — 안 하면 혼합→실배송으로
         바꿔도 옛 조합이 남아 **작업표가 유령 배분을 돈다**(_reviewTypeMixJson 의 정리 규율과 같다).
         ★ 명시 전송이 없으면 문장 파싱 폴백이 채우고, 종류가 아니면 빈 값으로 정리된다. */
      b.delivery_type_mix = _deliveryMixJson(b, deliveryType);
      const _rc = _recallFields(b, deliveryType);
      b.recall_courier = _rc.courier;
      b.recall_product = _rc.product;
    }

    // ★ 관리자 수정도 구매수량 단계·동시진행 설정은 공통 검증을 거친다. 없으면 동작 불변.
    if (b.product_options_json !== undefined && (rawHasQtyTiers(b.product_options_json) || rawHasDualChannels(b.product_options_json))) {
      try {
        b.product_options_json = _normalizeRequestProductOptions(b).json;
      } catch (err) {
        if (err instanceof ProductOptionsError) return res.status(400).json({ ok: false, code: err.code, error: err.message });
        throw err;
      }
    }

    const sets = [], vals = [], changes = [];
    if (managerEdit && (_canonicalOriginalWorkManager(o.work_manager) || String(o.work_manager || '').trim()) !== managerEdit.target) {
      changes.push({ field: 'work_manager', from: String(o.work_manager || ''), to: managerEdit.target });
    }
    let i = 1;
    for (const f of ADMIN_EDIT_FIELDS) {
      if (b[f] === undefined) continue;
      // 연결 오더의 옛 관리자 화면은 담당자 값을 표시만 했다. capability 없는 값은 보존하고,
      // 새 capability 가 있는 값은 아래 공유 저장 본체에 포함해 나머지 칸과 원자적으로 쓴다.
      if (f === 'work_manager' && linkedIntranetOrder) continue;
      let nv, curCmp, nvCmp;
      if (f === 'courier_proxy') {
        nv = (b[f] === true || b[f] === 'true');
        curCmp = (o.courier_proxy === true || o.courier_proxy === 'true') ? '예' : '아니오';
        nvCmp = nv ? '예' : '아니오';
      } else if (f === 'start_date') {
        if (!String(b[f]).trim()) continue;              // 빈 값 = 변경 없음
        nv = _dateOrNull(b[f]);
        if (nv === null) continue;                        // 형식 오류 = 무시(지우지 않는다)
        curCmp = _d10(o.start_date); nvCmp = _d10(nv);
      } else if (INTAKE_INT_FIELDS.has(f)) {
        if (String(b[f]).trim() === '') continue;
        nv = _intOrZero(b[f]);
        curCmp = String(_intOrZero(o[f])); nvCmp = String(nv);
      } else if (f === 'product_distribution_mode') {
        nv = _productDistributionMode(b[f]);
        curCmp = _productDistributionMode(o[f]); nvCmp = nv;
      } else {
        nv = String(b[f]);
        if (!nv.trim()) continue;                         // 빈 값 = 변경 없음
        curCmp = String(o[f] == null ? '' : o[f]); nvCmp = nv;
      }
      if (String(curCmp) === String(nvCmp)) continue;     // 값 동일 = no-op(메모 도배 방지)
      sets.push(`${f} = $${i++}`);
      vals.push(nv);
      changes.push({ field: f, from: curCmp, to: nvCmp });
    }
    /* ★★ 양방향(결정 275 · 3단계) — 연결된 오더(`bidir_state='on'` · 스위치 apply)의 관리자 수정.
       ① 인트라넷 고유 칸(작업명·시작일·담당 등)은 리뷰웹에서 보기 전용 → 400(사용자 확정 D5)
       ② 양방향 글 칸은 공유 저장 단일 출처로 — 버전 조건부 쓰기 + 공고 반영 + 스냅숏이 한 트랜잭션
       ③ 둘을 한 번에 섞어 보내면 나눠 저장하게 한다(두 트랜잭션으로 갈라 반쪽만 남는 일 방지)
       스위치가 꺼져 있거나 연결 안 된 오더는 종전 그대로. */
    let bidirSaved = null;
    const sharedSwitchActive = o.bidir_state === 'on' && (await readBidirSwitch(pool)).in2rw === 'apply';
    const nonManagerChanges = changes.filter(c => c.field !== 'work_manager');
    if (managerEdit && nonManagerChanges.length && !sharedSwitchActive) {
      return res.status(400).json({ ok: false, code: 'split_save', fields: nonManagerChanges.map(c => c.field),
        error: '양방향 동기화가 꺼진 동안에는 작업담당과 다른 변경을 함께 저장할 수 없습니다. 다른 내용을 먼저 따로 저장한 뒤 다시 시도해 주세요.' });
    }
    if (sharedSwitchActive) {
      const { readSharedState } = require('../services/sharedPatch.service');
      const { ownerOf } = require('../utils/sharedFields');
      const label = c => ADMIN_EDIT_LABELS[c.field] || c.field;
      const owned = changes.filter(c => ownerOf(c.field) === 'intranet');
      if (owned.length) {
        return res.status(400).json({ ok: false, code: 'intranet_owned', fields: owned.map(c => c.field),
          error: `인트라넷 리뷰오더에서만 고칠 수 있는 칸입니다: ${owned.map(label).join(', ')} — 인트라넷에서 고쳐주세요.` });
      }
      /* ★ 7단계 🔴3(2026-10-20): 공유 칸이면 단계와 상관없이 전부 공유 저장으로 보낸다 — 종전에는 3단계 글 칸만 보내
         작업표 칸(총모집·일일건수·배송·리뷰타입·상품옵션표)만 고친 저장이 버전·스냅숏·인트라넷 전송 없이 그대로 써졌다.
         아직 열지 않은 칸은 공유 저장이 409(field_not_editable)로 막는다(조용히 쓰지 않는다).
         택배대행·일일건수(텍스트)는 배송유형·일일건수에서 나오는 값이라 연결된 오더에서는 직접 못 고친다. */
      const derivedOnly = changes.filter(c => c.field === 'courier_proxy' || c.field === 'daily_count_text');
      if (derivedOnly.length) {
        return res.status(400).json({ ok: false, code: 'derived_field', fields: derivedOnly.map(c => c.field),
          error: `${derivedOnly.map(label).join(', ')}은 배송유형·일일건수에서 정해지는 칸이라 인트라넷과 연결된 오더에서는 직접 고칠 수 없습니다.` });
      }
      const { FIELD_BY_KEY } = require('../utils/sharedFields');
      const isShared = c => FIELD_BY_KEY.has(c.field) || c.field === 'product_options_json' || c.field === 'product_option';
      const shared = changes.filter(isShared);
      if (shared.length && shared.length !== changes.length) {
        return res.status(400).json({ ok: false, code: 'split_save',
          error: `인트라넷과 함께 맞추는 칸(${shared.map(label).join(', ')})과 나머지 칸(${changes.filter(c => !shared.includes(c)).map(label).join(', ')})은 따로 저장해 주세요.` });
      }
      if (shared.length || managerEdit) {
        const mine = readSharedState(o);
        // 배열·객체 칸(리뷰타입 혼합 수량 등)은 JSON 글자로 — String() 은 "[object Object]" 로 깨진다(7단계-② 검토 2026-10-21)
        for (const c of shared) mine[c.field] = (b[c.field] !== null && typeof b[c.field] === 'object') ? JSON.stringify(b[c.field]) : String(b[c.field]);
        if (managerEdit) mine.work_manager = managerEdit.target;
        const out = await applySharedPatch({
          workOrderId: id, mine, baseVersion: managerEdit ? managerEdit.baseVersion : Number(o.sync_version || 0), origin: 'rw_admin', actor: req.admin?.name || '',
        });
        if (out.status !== 200 || !out.body.ok) return res.status(out.status).json(out.body);
        bidirSaved = out.body.data || o;
      }
    }
    if (sets.length === 0 && !managerEdit) return res.json({ ok: true, data: o, unchanged: true, changed: [] });
    if (sets.length === 0 && managerEdit && !sharedSwitchActive) {
      const out = await applySharedPatch({
        workOrderId: id, mine: { work_manager: managerEdit.target }, baseVersion: managerEdit.baseVersion,
        origin: 'rw_manager', managerOnly: true, actor: req.admin?.name || '',
      });
      return res.status(out.status).json(out.body);
    }

    // ★ 7단계-②(검토 2026-10-21): 공유 저장이 이미 하한 검사·공고 옵션 인원·작업표 줄까지 맞췄다 — 여기서 다시 돌면
    //   옵션 인원을 기존 비율로 다시 나눠(allocateOptionQuotas) 오더 옵션 인원과 공고가 갈라지고, 그 쓰기는 버전·전송이 없다.
    const recruitChange = bidirSaved ? null : changes.find(change => change.field === 'recruit_count');
    if (recruitChange) {
      await assertWorkOrderQuota({ workOrderId: id, recruitTotal: recruitChange.to });
    }

    vals.push(id);
    const { rows: upd } = bidirSaved ? { rows: [bidirSaved] } : await pool.query(
      `UPDATE work_orders SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${i} RETURNING *`,
      vals
    );
    if (recruitChange) {
      await syncWorkOrderRecruitTotal({ workOrderId: id, recruitTotal: upd[0].recruit_count });
    }

    let managerSaved = false;
    if (managerEdit && !sharedSwitchActive) {
      const out = await applySharedPatch({
        workOrderId: id, mine: { work_manager: managerEdit.target },
        // 이 요청의 처음 기준은 위에서 검사했다. 다른 칸을 먼저 저장했다면 그 새 버전을 이어 쓴다.
        baseVersion: Number(upd[0].sync_version || o.sync_version || 0),
        origin: 'rw_manager', managerOnly: true, actor: req.admin?.name || '',
      });
      if (out.status !== 200 || !out.body.ok) {
        return res.status(out.status).json({ ...out.body, partial_saved: changes.map(c => c.field) });
      }
      if (out.body.data) upd[0] = out.body.data;
      managerSaved = !out.body.noop;
    }

    // 수정 요약 → memo_log 누적 + 인트라넷 알림 push (admin_memo 는 덮지 않는다 — 처리메모 칸 보호)
    const by = req.admin?.name || '';
    const at = new Date().toISOString();
    const trunc = v => { v = String(v == null ? '' : v); return v === '' ? '(비어있음)' : (v.length > 40 ? v.slice(0, 40) + '…' : v); };
    const memoText = `📝 리뷰웹 관리자 수정 (${by || '관리자'})\n` + changes.map(c =>
      ADMIN_EDIT_LONGTEXT.has(c.field)
        ? `· ${ADMIN_EDIT_LABELS[c.field] || c.field}: 내용 수정`
        : `· ${ADMIN_EDIT_LABELS[c.field] || c.field}: ${trunc(c.from)} → ${trunc(c.to)}`
    ).join('\n');
    const { delivered, deliverError } = await _pushIntranetMemo(o, memoText, by, at);
    try {
      let log = [];
      try { const p = JSON.parse(upd[0].memo_log || '[]'); if (Array.isArray(p)) log = p; } catch (_) {}
      log.push({ memo: memoText, by, at, delivered, error: deliverError, kind: 'admin_edit' });
      if (log.length > 100) log = log.slice(-100);
      await pool.query(`UPDATE work_orders SET memo_log = $2 WHERE id = $1`, [id, JSON.stringify(log)]);
      upd[0].memo_log = JSON.stringify(log);
    } catch (logErr) {
      logger.warn(`[order/edit] memo_log 기록 실패 (수정은 완료): ${logErr.message}`);
    }

    const changedFields = [...changes.map(c => c.field), ...(managerSaved ? ['work_manager'] : [])];
    logger.info(`[order/edit] ${id} 관리자 수정 by ${by}: ${changedFields.join(', ')}`);
    res.json({ ok: true, data: upd[0], changed: changedFields, delivered, deliverError });
  } catch (err) {
    next(err);
  }
};

// ── 인트라넷 처리메모 webhook push (공용 헬퍼) ─────────────────
//   send-memo(처리메모 전송)와 admin/edit(관리자 수정 알림)이 같은 채널을 쓴다 —
//   인트라넷은 이 payload 를 review_order_memos 로 받아 "보낸 오더" 카드의
//   주황 처리메모 블록에 표시한다(수신부 무변경). fail-soft(실패해도 호출측 저장은 성공).
// 필요 env: INTRANET_MEMO_WEBHOOK_URL (인트라넷 수신 URL), INTRANET_WEBHOOK_KEY (공유 시크릿)
// ★★ 실행부는 `services/intranetMemo.service.js` 한 벌 — 처리메모 전송·관리자 수정 알림·
//    작업 삭제 알림이 같은 함수를 쓴다(사본 금지).
const _pushIntranetMemo = (o, memo, sentBy, sentAt) =>
  require('../services/intranetMemo.service').pushIntranetMemo(o, memo, sentBy, sentAt);

// ★ 이름을 빼거나 바꾸면 trackB 가 기동 시 바로 실패한다(fail-closed) — 옛 공개 경로를 지워도 Track B 는 그대로다.
router.handlers = Object.freeze(_handlers);

module.exports = router;
