const pool = require('../db/pool');
const reviewObligation = require('./reviewObligation.service');
const { logger } = require('../utils/logger');
const { effectiveCaptureSlots, cashReceiptSlotInfo, withBlogSlots } = require('../utils/captureSlots');
const { reviewTypesForTabs } = require('./reviewTypeContext.service');
const { workKindsForTabs } = require('./workKindContext.service');
const { campaignTitlesForTabs } = require('./campaignTitleContext.service');
const { cashReceiptRequirementsForRows } = require('./cashReceiptContext.service');
const { cashReceiptSubmissionStates, cashReceiptSubmissionRowKey } = require('./paymentReceiptGate.service');
const imageEdge = require('./imageEdge.service');
const { resolveReviewType } = require('../utils/reviewType');
const { fallbackKey: photoFallbackKey } = require('./photoBundle.service');
/** 결정 511 — 사진 분배 첨부기한 초과로 텍스트 자율리뷰가 된 줄 키 집합(읽기 실패·스위치 꺼짐 = 빈 집합 = 종전). */
async function _textFallbackKeys(rows) {
  try { return await require('./photoBundle.service').textFallbackKeys(pool, rows); } catch (_) { return new Set(); }
}

/* 결정 354 남은 화면 — 「내 제출 현황」 작은 사진의 빠른 길 서명(t). 이미 이 응답이 내주는 번호에만 붙인다
   (보고 페이지 withThumbs 와 같은 방식 · 무인증 서명 입구를 새로 열지 않는다). 열쇠 없으면 null → 화면은 종전 길. */
function _thumbT(fid) { return fid ? imageEdge.signImage(fid, 't') : null; }

// 참여자 신원도 소유자와 같은 우선순위로 고른다. 상위 행의 소유자 UUID와 충돌하는
// 주문·신청·과거 링크의 identity는 데이터 보강에 사용하지 않는다.
function _participantIdentityByOwnerSql({ cp = null, os = null, ca = null, pl = null } = {}) {
  const aliases = [cp, os, ca, pl].filter(Boolean);
  const owner = `COALESCE(${aliases.map(a => `${a}.owner_reviewer_id`).join(', ')})`;
  return `COALESCE(${aliases.map(a =>
    `CASE WHEN ${a}.owner_reviewer_id IS NULL OR ${a}.owner_reviewer_id = ${owner} ` +
    `THEN ${a}.participant_identity_id END`).join(', ')})`;
}

/** 검수에서 거절·보류된 영수증은 파일이 남아 있어도 리뷰어에게는 다시 제출할 슬롯이다. */
async function _removeUnpayableReceiptSlots(items) {
  const source = Array.isArray(items) ? items : [];
  if (!source.length) return;
  let states = null;
  try {
    states = await cashReceiptSubmissionStates(pool, source);
  } catch (e) {
    // 판정 조회 실패 때 raw 파일 존재만으로 제출완료를 꾸미면 재제출 입구가 사라진다.
    logger.warn('[Search] 현금영수증 지급상태 조회 실패(재제출 가능으로 표시): ' + e.message);
  }
  for (const item of source) {
    const receipt = cashReceiptSlotInfo(item.captureSlots, item.incomeType).slot;
    if (!receipt) continue;
    const state = states && states.get(cashReceiptSubmissionRowKey(
      item.sheetId, item.tabName, item.rowIndex));
    if (state && state.submitted) {
      // 예전 슬롯 key로 올린 파일이라도 영수증 전용 검증을 통과했다면
      // 현재 설정 key를 제출 완료로 내려 재제출을 요구하지 않는다.
      if (!(item.submittedSlots || []).includes(receipt.key)) {
        item.submittedSlots = [...(item.submittedSlots || []), receipt.key];
      }
    } else {
      item.submittedSlots = (item.submittedSlots || []).filter(key => key !== receipt.key);
    }
  }
}

/**
 * 동시진행(네이버+쿠팡) 행 — 작업표 좌표의 부모 주문 snapshot 으로 슬롯을 다시 정한다.
 *   행 판정 = dualChannelReview.bundleTargetsForRows, 슬롯 = captureSlots.snapshotCaptureSlots,
 *   제출 슬롯 = evaluateBundleReviewCompletion 의 현행 완료 증빙(업로드·검수·지급과 같은 해석기 · 사본 규칙 없음).
 *   일반 행은 건드리지 않는다(키·값 불변). 동시진행 행에서 슬롯/완료를 모르면 그 필드를 **뺀다** —
 *   화면이 단일 리뷰 슬롯이나 "아무것도 안 냄"으로 오인하지 않고 새로고침을 요구한다.
 *   ★ 행 판정 조회 자체가 실패하면 동시진행 여부를 알 수 없어 종전 응답 그대로다(경고만) —
 *     이 경우 일반 업로드 경로가 부모 주문을 다시 판정해 거부해야 한다(쓰기 쪽 기본 닫힘).
 */
async function _attachDualPurchaseProjection(items) {
  const rows = (Array.isArray(items) ? items : []).filter(r => r && r.sheetId && r.tabName && r.rowIndex != null);
  if (!rows.length) return;
  const review = require('./dualChannelReview.service');
  let targets;
  try {
    targets = await review.bundleTargetsForRows(pool, rows.map(r => ({ sheetId: r.sheetId, tabName: r.tabName, rowIndex: r.rowIndex })));
  } catch (e) {
    logger.warn('[Search] 동시진행 행 판정 실패(종전 응답 유지): ' + e.message);
    return;
  }
  if (!targets || !targets.size) return;
  for (const item of rows) {
    const target = targets.get([item.sheetId, item.tabName, Number(item.rowIndex)].join('\u0000'));
    if (!target) continue;
    const parent = target.parent || {};
    item.purchaseConditionSnapshot = parent.purchase_condition_snapshot ?? null;
    item.orderSubmissionId = target.orderSubmissionId;
    item.purchaseBundleRevision = parent.purchase_bundle_revision ?? null;
    delete item.captureSlots;
    delete item.submittedSlots;
    try {
      const state = await review.evaluateBundleReviewCompletion(pool, { orderSubmissionId: target.orderSubmissionId });
      const slots = Array.isArray(state.slots) ? state.slots : null;
      if (!slots) continue;
      const done = new Set(state.current.map(r => r.slot_key));
      const revisions = state.revisions || {};
      if (!slots.every(s => Number.isSafeInteger(revisions[s.key]))) continue;
      // 화면은 이 revision 을 리뷰 사진 업로드의 expectedRevision 으로 그대로 보낸다.
      item.captureSlots = slots.map(s => ({ ...s, evidenceRevision: revisions[s.key] }));
      item.submittedSlots = slots.filter(s => done.has(s.key)).map(s => s.key);
    } catch (e) {
      logger.warn('[Search] 동시진행 슬롯 판정 실패(슬롯 생략 · 새로고침 요구): ' + e.message);
    }
  }
}

/**
 * ★ 결정 422 — 네이버예약리뷰 리뷰 마감 안내(리뷰어 홈 리뷰 내역 · 리뷰 제출 페이지가 같은 결과를 그린다).
 *   리뷰를 아직 내지 않은 예약 줄에만 자리표의 리뷰마감일 · 상태 · 안내 글자(「오늘 마감」/「내일 마감」)를 싣는다.
 *   판정·글자·오늘(서버 KST) = bookingSlots.reviewerDeadlineView 하나 · 보여 주기만(제출은 막지 않는다).
 *   예약 줄이 없으면 조회 0 · 조회 실패 = 안내 없이 종전 결과(표시만이라 결과를 막지 않는다).
 */
async function _attachBookingReviewDeadline(items) {
  const targets = (items || []).filter(it => it && it.workKind === 'booking' && !it.isSubmitted && it.rowIndex != null);
  if (!targets.length) return;
  const bks = require('./bookingSlots.service');
  const map = await bks.reviewDeadlinesForRows(pool, targets.map(it => ({ sheetId: it.sheetId, tabName: it.tabName, rowIndex: it.rowIndex })));
  if (!map) return;
  const now = new Date();
  for (const it of targets) {
    const d = map.get(String(it.sheetId) + '||' + String(it.tabName) + '||' + Number(it.rowIndex));
    if (d) Object.assign(it, bks.reviewerDeadlineView(d, now));
  }
}

/**
 * ★ 결정 512 → 521 — 블로그체험단 빠른 포스팅 추가금 안내 재료(리뷰어 홈 리뷰 제출 창이 그린다 · 「받았어요」는 없어졌다).
 *   리뷰를 아직 내지 않은 **블로그 줄 중 구간표가 있는 줄**에만 `blogFastBonus`(구간표 · 구매 날짜 · 오늘(서버 KST) · (옛 화면 호환) 받은 날)를 싣는다 —
 *   그 밖은 키를 아예 싣지 않는다(= 종전 화면). 조회 0(블로그 줄 없음) · 조회 실패 = 안내 없이 종전 결과(서버가 포스팅 제출 때 최종 방어).
 */
/** ★ 결정 522 — 직원이 [수정 요청]한 블로그 줄은 블로거 화면에서 제출 대기로 본다(SQL 조각 한 곳 = blogPostCheck.submittedExceptFixSql). */
function _blogFixAware(expr) { return require('./blogPostCheck.service').submittedExceptFixSql(expr); }

/**
 * ★ 결정 522 — 블로거 리뷰 제출 창의 가이드 체크리스트 + 수정 요청 표시 재료.
 *   블로그 줄(아직 제출 전 또는 수정 요청 중)에만 싣는다 — `blogGuide`(공고 가이드 문장 목록·메모) · `blogFix`(수정 요청 사유·시각). 그 밖은 키가 없다(= 종전 화면).
 *   조회 실패 = 키 없음(제출 창은 종전대로 뜬다 · 가이드는 안내일 뿐 제출을 막지 않는다).
 */
async function _attachBlogGuide(items) {
  const targets = (items || []).filter(it => it && it.workKind === 'blog' && !it.isSubmitted && it.rowIndex != null);
  if (!targets.length) return;
  try {
    const guides = await require('./blogGuide.service').guideViewsForRows(pool, targets);
    const fixes = await require('./blogPostCheck.service').fixRequestsForRows(pool, targets);
    const bc = require('./blogPostCheck.service');
    for (const it of targets) {
      const k = bc.rowKey(it.sheetId, it.tabName, it.rowIndex);
      const g = guides.get(k); if (g) it.blogGuide = g;
      const f = fixes.get(k); if (f) it.blogFix = f;
    }
  } catch (e) { logger.warn(`[Search] 블로그 가이드 안내 재료 조회 실패(화면은 종전대로): ${e.message}`); }
}

/**
 * ★ 결정 516 후속 — 제출완료 카드에 「받은 사진 미사용 반려 중」을 알린다(리뷰어 본인 줄 · `photoHold: true` 하나만 싣는다).
 * 판정 = 입금 보류와 같은 단일 출처 `photoUseCheck.holdKeys` (사본 SQL 0). 읽기 실패 = 표시 없음(종전 카드) — 돈은 입금 쪽 holdKeys 가 따로 막고 있다(표시만 빠진다).
 * 제출 안 한 줄·좌표 없는 줄은 묻지 않는다(조회 0).
 */
async function _attachPhotoHold(items) {
  const targets = (items || []).filter(it => it && it.isSubmitted === true && it.sheetId && it.tabName && it.rowIndex != null);
  if (!targets.length) return;
  try {
    const puc = require('./photoUseCheck.service');
    const held = await puc.holdKeys(pool, targets.map(it => ({ sheetId: it.sheetId, tabName: it.tabName, rowIndex: it.rowIndex })));
    if (!held.size) return;
    for (const it of targets) if (held.has(puc.rowKey(it.sheetId, it.tabName, it.rowIndex))) it.photoHold = true;
  } catch (e) { logger.warn(`[Search] 받은 사진 반려 표시 조회 실패(카드는 종전대로): ${String(e && e.message).slice(0, 120)}`); }
}

async function _attachBlogFastBonus(items) {
  const targets = (items || []).filter(it => it && it.workKind === 'blog' && !it.isSubmitted && !it.blogFix && it.rowIndex != null);
  if (!targets.length) return;
  const bd = require('./blogDelivery.service');
  const map = await bd.infoForRows(pool, targets);
  if (!map || !map.size) return;
  const today = require('../utils/blogPurchaseDate').kstToday(new Date());
  for (const it of targets) {
    const v = map.get(bd.rowKey(it.sheetId, it.tabName, it.rowIndex));
    if (v) it.blogFastBonus = { tiers: v.tiers, purchaseYmd: v.purchaseYmd, deliveredAt: v.deliveredAt, deliveredYmd: v.deliveredYmd, today };   // 새 화면은 purchaseYmd 만 읽는다 · deliveredAt/Ymd 는 구버전 화면 호환(결정 521)
  }
}

/**
 * rowJson (JSON 문자열 또는 객체) → row 객체로 파싱
 * DB에 TEXT로 저장된 JSON 문자열을 안전하게 파싱
 */
function _parseRowJson(rowJson) {
  if (!rowJson) return {};
  if (typeof rowJson === 'object') return rowJson;
  try {
    return JSON.parse(rowJson);
  } catch (_) {
    return {};
  }
}

// 입금 컬럼 키워드 (admin.routes.js 대시보드 집계와 동일 판정)
const PAYMENT_COL_KEYWORDS = ['입금', '페이백', '입금완료', '입금확인', '입금여부'];

// 3회 알림 후 최종기한까지 미작성으로 종결된 행은 리뷰 제출대기에서 다시 열지 않는다.
// is_submitted를 거짓 완료값으로 바꾸지 않고 별도 종결 원장을 확인한다.
const OPEN_REVIEW_COND = `NOT EXISTS (
  SELECT 1 FROM review_closed_targets rrs
   WHERE rrs.sheet_id = ri.sheet_id AND rrs.tab_name = ri.tab_name
     AND rrs.row_index = ri.row_index AND rrs.review_status = 'closed_no_review'
)`;

// 마감된 작업(trackb_tab_finished)의 미제출 행은 "리뷰를 써야 하는 작업"으로 보이지 않게 뺀다.
// 제출 완료 행은 이력이라 남긴다. 판정은 reviewObligation.finishedTabSql 단일 출처(이름 + gid 폴백).
// 조회 실패는 종전 동작(fail-open) — 리뷰어 목록이 통째로 비는 것보다 낫다.
async function _dropFinishedPending(results) {
  const pending = results.filter(r => r && !r.isSubmitted && r.sheetId && r.tabName);
  if (!pending.length) return results;
  try {
    const keys = [...new Map(pending.map(r => [`${r.sheetId}\t${r.tabName}\t${r.gid || ''}`,
      { s: String(r.sheetId), t: String(r.tabName), g: String(r.gid || '') }])).values()];
    const { rows } = await pool.query(
      `SELECT k.s, k.t, k.g FROM unnest($1::text[], $2::text[], $3::text[]) AS k(s, t, g)
        WHERE ${reviewObligation.finishedTabSql('k.s', 'k.t', "NULLIF(k.g,'')")}`,
      [keys.map(k => k.s), keys.map(k => k.t), keys.map(k => k.g)]);
    if (!rows.length) return results;
    const fin = new Set(rows.map(r => `${r.s}\t${r.t}\t${r.g}`));
    return results.filter(r => !(r && !r.isSubmitted && fin.has(`${r.sheetId}\t${r.tabName}\t${r.gid || ''}`)));
  } catch (e) {
    logger.warn('[Search] 마감 작업 필터 실패(무시 — 종전 목록 유지): ' + e.message);
    return results;
  }
}

/**
 * 입금 완료 여부 — is_submitted2='PAID'(입금칸 감지+값 존재) 우선,
 * 미감지 탭은 row_json의 입금 키워드 컬럼에 값이 있으면 완료로 간주(대시보드 폴백과 동일)
 */
function _isPaid(isSubmitted2, rowObj) {
  if (isSubmitted2 === 'PAID') return true;
  if (!rowObj || typeof rowObj !== 'object') return false;
  for (const key of Object.keys(rowObj)) {
    const lk = key.toLowerCase();
    if (PAYMENT_COL_KEYWORDS.some(kw => lk.includes(kw.toLowerCase()))) {
      const val = String(rowObj[key] || '').trim();
      if (val.length > 0) return true;
    }
  }
  return false;
}

/**
 * ★ 리뷰어 프로필에서 본인 + 타계정의 phone8 목록을 가져온다
 * 반환: ['29979075', '62900585', ...] (본인 포함)
 */
async function _getReviewerPhoneList(phone8) {
  if (!phone8 || phone8.length !== 8) return [phone8].filter(Boolean);
  
  try {
    const { rows } = await pool.query(
      `SELECT phone8, sub_accounts AS "subAccounts" FROM reviewers WHERE phone8 = $1 LIMIT 1`,
      [phone8]
    );
    if (rows.length === 0) return [phone8];
    
    const phoneList = [phone8]; // 본인
    
    // 타계정 phone8 추출
    let subs = rows[0].subAccounts;
    if (typeof subs === 'string') {
      try { subs = JSON.parse(subs); } catch(_) { subs = []; }
    }
    if (Array.isArray(subs)) {
      subs.forEach(sub => {
        const subPhone = (sub.phone || sub.전화번호 || '').replace(/[^0-9]/g, '');
        if (subPhone.length >= 8) {
          const sp8 = subPhone.slice(-8);
          if (!phoneList.includes(sp8)) phoneList.push(sp8);
        }
      });
    }
    
    return phoneList;
  } catch(e) {
    logger.warn('[Search] 프로필 phone8 목록 조회 실패:', e.message);
    return [phone8];
  }
}

// ── order_submissions 병합(A안): 방금 제출한 구매양식 주문을 '반영중'으로 즉시 노출 ──
//   · 추가만·읽기만(기존 3분기/폴백 SQL 무변경). best-effort(실패해도 리뷰내역 정상).
//   · 강한 신원키(phone8) 매칭에서만 병합 → includeSubmitted && p8.length===8 게이트에서만 호출.
//   · dedup: 이미 색인(written→review_index) 반영된 행(sheetId||tabName||sheet_row) 제외.
//   · 상태매핑: pending/queued/pending_no_row→'반영중'(processing), written→'반영완료'(reflected),
//     failed/stuck_manual→'확인필요'(attention), canceled*/conflict/soft-delete(deleted_at)→병합 제외.
//   ★ written(=시트 반영 완료)은 sheet_written_at 최근 2시간 것만 노출 — 색인 리빌드(~5분) 지연을
//     커버하되, 탭 리네임/행이동으로 positional dedup(tab_name·행번호)이 실패한 오래된 written이
//     '반영완료'로 영원히 남지 않게 상한(리뷰어는 그 뒤 review_index 정상 카드로 자기 참여를 본다).
//   ★ WHERE의 deleted_at/mirror_status 리터럴은 migration 051 부분 인덱스 predicate와
//     "문자 그대로 동일"해야 planner가 부분 인덱스를 선택한다(파라미터 배열이면 매칭 실패).
const _ORDER_MERGE_LIMIT = 40;
const _ORDER_MERGE_DAYS = 14;
const _ORDER_ATTENTION_STATUSES = new Set(['failed', 'stuck_manual']);
// 확인필요 상태를 리뷰어 화면에 노출할지(기본 미노출). 킬스위치: REVIEW_ORDER_ATTENTION_VISIBLE=1
const _ORDER_ATTENTION_VISIBLE = process.env.REVIEW_ORDER_ATTENTION_VISIBLE === '1';

async function _mergeOrderSubmissions(results, phoneList, ownerReviewerId = null, participantIdentityId = null, restrictParticipant = false) {
  if (!Array.isArray(results) || !Array.isArray(phoneList) || phoneList.length === 0) return results;
  try {
    const seenOwnerCondition = ownerReviewerId
      ? `((cp.owner_reviewer_id = $2 OR (cp.owner_reviewer_id IS NULL AND ri.phone8 = ANY($1)))
          AND (NOT $4::boolean OR (
            cp.participant_identity_id = $3
            OR (cp.participant_identity_id IS NULL AND cp.phone8 = ANY($1))
          )))`
      : `ri.phone8 = ANY($1)`;
    const orderOwnerCondition = ownerReviewerId
      ? `(os.owner_reviewer_id = $3
          OR (os.owner_reviewer_id IS NULL AND (
            ca.owner_reviewer_id = $3
            OR (ca.owner_reviewer_id IS NULL AND ca.owner_phone8 = ANY($1) AND NOT EXISTS (
              SELECT 1 FROM reviewer_phone_changes rpc
               WHERE rpc.old_phone8 = ca.owner_phone8 AND rpc.reviewer_id <> $3
            ) AND NOT EXISTS (
              SELECT 1
                FROM reviewer_identity_aliases ria
                JOIN reviewer_identities rii ON rii.id = ria.identity_id
               WHERE ria.phone8 = ca.owner_phone8
                 AND rii.owner_reviewer_id <> $3
            ))
            OR (ca.owner_reviewer_id IS NULL AND COALESCE(ca.owner_phone8, '') = ''
                AND RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8) = ANY($1))
          )))
          AND (NOT $5::boolean OR (
            ${_participantIdentityByOwnerSql({ os: 'os', ca: 'ca' })} = $4
            OR (${_participantIdentityByOwnerSql({ os: 'os', ca: 'ca' })} IS NULL
                AND COALESCE(ca.phone8, RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8)) = ANY($1))
          ))`
      : `RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8) = ANY($1)`;
    // dedup 기준 = phoneList 전체의 written 색인행(결과 필터/아카이브로 빠진 행까지 포함).
    // idx_review_phone8(migration 001)로 인덱스 스캔 — 신규 seq scan 아님.
    const { rows: seenRows } = await pool.query(
      `SELECT sheet_id AS "sheetId", tab_name AS "tabName", row_index AS "rowIndex"
         FROM review_index
        WHERE phone8 = ANY($1) AND row_index IS NOT NULL`,
      [phoneList]
    );
    const seen = new Set(seenRows.map(r => `${r.sheetId}||${r.tabName}||${r.rowIndex}`));
    for (const item of results) {
      if (item && item.rowIndex != null) seen.add(`${item.sheetId}||${item.tabName}||${item.rowIndex}`);
    }

    /* ★★ 참여형(무시트) 주문은 위치키로 짝지을 수 없다 — 원장 좌표가 `campaign:<공고ID>`라
       작업표(review_index) 좌표와 **영원히** 일치하지 않는다(submit.routes `_resolveCampaignOrderScope`).
       그래서 **주문 id**(`campaign_participants.order_submission_id`)로 짝짓는다. 이 키는 제목·탭명·
       행번호가 바뀌어도 변하지 않아, 공고 제목을 고쳤다고 한 참여가 두 장으로 쪼개지지 않는다.
       ★ `review_index` 와 조인해 "이 리뷰어에게 실제로 보이는 행"만 seen 으로 인정한다 —
         위 위치키 dedup 과 같은 보장(안 그러면 화면에서 사라지는 참여가 생긴다).
       ★ fail-soft: 이 조회가 실패해도 병합 자체는 계속된다(중복 노출 > 참여 실종). */
    let seenOsid = new Set();
    try {
      const { rows: osidRows } = await pool.query(
        `SELECT DISTINCT cp.order_submission_id AS "osid"
           FROM campaign_participants cp
           JOIN review_index ri
             ON ri.sheet_id = cp.sheet_id AND ri.tab_name = cp.tab_name AND ri.row_index = cp.seq
          WHERE cp.order_submission_id IS NOT NULL
            AND cp.deleted_at IS NULL
             AND ${seenOwnerCondition}`,
         ownerReviewerId ? [phoneList, ownerReviewerId, participantIdentityId, restrictParticipant === true] : [phoneList]
      );
      seenOsid = new Set(osidRows.map(r => String(r.osid)));
    } catch (e) {
      logger.warn('[Search] 주문 id dedup 조회 실패(위치키만 사용): ' + e.message);
    }

    // ★ mirror_status 리터럴 IN-list는 migration 051 부분 인덱스 predicate와 동일(파라미터 배열 금지).
    const { rows: orderRows } = await pool.query(
      `SELECT os.id, os.sheet_id AS "sheetId", os.tab_name AS "tabName",
              os.tab_gid AS "gid", os.sheet_row AS "sheetRow",
              os.mirror_status AS "mirrorStatus", os.recipient AS "recipientName",
              COALESCE(NULLIF(rc.title, ''), NULLIF(wt.display_name, ''),
                       NULLIF(wt.tab_name, ''), tc.display_name) AS "displayNameTC",
              COALESCE(rc.title, tc.campaign_name) AS "campaignName",
              tc.manager, tc.review_type AS "reviewType",
              tc.delivery_type AS "deliveryType", tc.income_type AS "incomeType",
              tc.is_closed AS "isClosed"
         FROM order_submissions os
         LEFT JOIN tab_configs tc
           ON tc.sheet_id = os.sheet_id AND tc.tab_name = os.tab_name
         LEFT JOIN campaign_applications ca
           ON ca.id = os.campaign_application_id
         LEFT JOIN recruit_campaigns rc
           ON rc.id = ca.campaign_id
         /* ★ 공고에 연결된 작업표 탭 — 공고가 없을 때의 이름 폴백.
            카드 이름은 **지금 적용된 공고 제목**이 먼저다(사용자 확정) — 색인행 카드도
            campaignTitleContext 로 같은 제목을 쓰므로 두 이름으로 갈리지 않는다.
            (중복 자체는 주문 id dedup 이 막는다 — 이름이 달라도 카드가 늘지 않는다.) */
         LEFT JOIN tab_configs wt
           ON wt.sheet_id = rc.linked_sheet_id AND wt.tab_name = rc.linked_tab_name
        WHERE ${orderOwnerCondition}
          AND os.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM review_closed_targets closed WHERE closed.order_submission_id=os.id)
          -- 마감된 작업의 주문은 "써야 할 리뷰"로 붙이지 않는다. 참여형 주문(campaign:<id>)은
          -- 원장 좌표가 가상이라 연결 공고의 작업표 좌표로 판정한다(decision 187).
          AND NOT ${reviewObligation.finishedTabSql('os.sheet_id', 'os.tab_name', "NULLIF(os.tab_gid,'')")}
          AND NOT EXISTS (SELECT 1 FROM recruit_campaigns frc
                WHERE frc.id = COALESCE(ca.campaign_id, NULLIF(substring(os.sheet_id from '^campaign:(.+)$'), ''))
                  AND ${reviewObligation.finishedTabSql('frc.linked_sheet_id', 'frc.linked_tab_name', "NULLIF(frc.linked_tab_gid,'')")})
          AND os.mirror_status IN ('pending', 'queued', 'pending_no_row', 'written', 'failed', 'stuck_manual')
          AND os.submitted_at > now() - ($2 || ' days')::interval
          AND (os.mirror_status <> 'written' OR os.sheet_written_at > now() - interval '2 hours')
          AND NOT (
            os.sheet_id LIKE 'campaign:%'
            AND os.mirror_status IN ('failed', 'stuck_manual')
            AND EXISTS (
              SELECT 1
                FROM review_index ri
               WHERE ri.phone8 = RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8)
                 /* ★ 제목 문자열은 언제든 바뀐다 — 바뀌는 순간 이 dedup 이 통째로 풀려
                    정리됐던 카드가 되살아난다. 연결 작업표 **좌표**로도 짝지어 준다(가산적). */
                 AND (ri.tab_name = rc.title
                      OR (NULLIF(rc.linked_tab_name, '') IS NOT NULL
                          AND ri.sheet_id = rc.linked_sheet_id
                          AND ri.tab_name = rc.linked_tab_name))
                 AND COALESCE(NULLIF(ri.row_json->>'주문번호', ''), '') <> ''
            )
          )
        ORDER BY os.submitted_at DESC
        LIMIT ${_ORDER_MERGE_LIMIT}`,
      ownerReviewerId
        ? [phoneList, String(_ORDER_MERGE_DAYS), ownerReviewerId, participantIdentityId, restrictParticipant === true]
        : [phoneList, String(_ORDER_MERGE_DAYS)]
    );

    for (const o of orderRows) {
      // ★ 주문 id 로 이미 작업표 행이 있으면 중복 — 위치키보다 **먼저** 본다(참여형은 위치키가 못 맞는다)
      if (o.id != null && seenOsid.has(String(o.id))) continue;
      // 이미 시트반영→색인 대표행이 있으면 중복 제거(재배정으로 sheet_row NULL이면 스킵 안 함 → 다음 빌드까지 노출)
      if (o.sheetRow != null && seen.has(`${o.sheetId}||${o.tabName}||${o.sheetRow}`)) continue;
      // written=시트반영완료(반영완료), failed/stuck_manual=확인필요, 그 외(pending/queued/pending_no_row)=반영중
      const orderStage = _ORDER_ATTENTION_STATUSES.has(o.mirrorStatus) ? 'attention'
        : (o.mirrorStatus === 'written' ? 'reflected' : 'processing');
      // ★★ 확인필요(attention = failed/stuck_manual)는 리뷰어에게 노출하지 않는다(사용자 확정 2026-08-19).
      //   시트 기록에 실패해 담당자가 손봐야 하는 내부 상태라, 리뷰어가 보면 "내 참여가 잘못됐나"로 읽혀
      //   C/S 문의만 늘고 리뷰어가 할 수 있는 조치는 없다. 주문 원장·복구(reconcile)·관리자 알림은 그대로다.
      //   되돌리기 = env REVIEW_ORDER_ATTENTION_VISIBLE=1.
      if (orderStage === 'attention' && !_ORDER_ATTENTION_VISIBLE) continue;
      // 색인행 item shape와 정합(displayName=사람이름 자리=recipient, displayNameTC=탭표시명).
      // PII 최소: row:{}, submitCol:null, order_num 미노출. rowIndex:null → goToSubmit 대상 아님.
      results.push({
        displayName: o.recipientName || '', idxName: o.recipientName || '',
        recipientName: o.recipientName || '', campaignName: o.campaignName || '',
        tabName: o.tabName, sheetId: o.sheetId, gid: o.gid,
        rowIndex: null, isSubmitted: false, submitVal: '',
        productName: null, productUrl: null, startDate: null, endDate: null, round: null,
        manager: o.manager, timeRange: null, reviewType: o.reviewType, taekhap: null,
        isClosed: o.isClosed || false, deliveryType: o.deliveryType, isBulk: null,
        incomeType: o.incomeType, displayNameTC: o.displayNameTC, ncMode: null,
        folderUrl: null, captureFolderUrl: null, captureSlots: null, submittedSlots: [],
        row: {}, submitCol: null, reviewFileAt: null, isPaid: false, score: 0.5,
        // 리뷰 내역 금액은 주문원장 집계의 order||<id> 키로 연결한다.
        // sheet_row가 없는 무시트 주문도 카드별 결제금액을 보여주기 위한 식별자다.
        orderSubmissionId: o.id,
        isOrderPending: true, orderMirrorStatus: o.mirrorStatus,
        orderStage,
      });
    }
  } catch (e) {
    logger.warn('[Search] order_submissions 병합 실패(무시): ' + e.message);
  }
  return results;
}

// 로그인 홈 전용 보강. 현재 참여행이 있으면 그 행의 owner UUID가 최우선이고, UUID가 없는
// 과거 행만 주문/신청의 소유자 링크와 기존 phone8 범위를 차례로 사용한다.
async function _loadOwnerReviewRows(selectFields, ownerReviewerId, phoneList, includeSubmitted, participantIdentityId = null, restrictParticipant = false) {
  if (!ownerReviewerId || !Array.isArray(phoneList) || !phoneList.length) return [];
  const submittedState = _blogFixAware(reviewObligation.submittedSql('COALESCE(cp.is_submitted, ri.is_submitted)'));   // 결정 522 — 직원 수정 요청 줄은 블로거에게 제출 대기로
  const { rows } = await pool.query(
    `WITH owner_candidate_coordinates AS MATERIALIZED (
       -- A superset only: the complete ownership/alias checks below still decide
       -- visibility. Do not run those checks against every unrelated index row.
       SELECT p.sheet_id,p.tab_name,p.seq AS row_index
         FROM campaign_participants p
        WHERE p.owner_reviewer_id=$1 OR p.phone8=ANY($2)
       UNION
       SELECT p.sheet_id,p.tab_name,p.seq
         FROM campaign_participants p JOIN order_submissions o ON o.id=p.order_submission_id
        WHERE o.owner_reviewer_id=$1
           OR o.campaign_application_id IN (
             SELECT a.id FROM campaign_applications a WHERE a.owner_reviewer_id=$1 OR a.owner_phone8=ANY($2))
           OR o.id IN (
             SELECT a.order_submission_id FROM campaign_applications a
              WHERE a.owner_reviewer_id=$1 OR a.owner_phone8=ANY($2))
       UNION
       SELECT l.sheet_id,l.tab_name,l.row_index FROM participation_links l
        WHERE l.owner_reviewer_id=$1 OR l.phone8=ANY($2)
       UNION
       SELECT i.sheet_id,i.tab_name,i.row_index FROM review_index i WHERE i.phone8=ANY($2)
     )
     SELECT ${selectFields}, 1.0::float AS score
       FROM review_index ri
       JOIN owner_candidate_coordinates candidate
         ON candidate.sheet_id=ri.sheet_id AND candidate.tab_name=ri.tab_name AND candidate.row_index=ri.row_index
       LEFT JOIN tab_configs tc ON ri.sheet_id = tc.sheet_id AND ri.tab_name = tc.tab_name
       LEFT JOIN campaign_participants cp
         ON cp.sheet_id = ri.sheet_id AND cp.tab_name = ri.tab_name
        AND cp.seq = ri.row_index AND cp.deleted_at IS NULL AND cp.active = TRUE
       LEFT JOIN order_submissions os ON os.id = cp.order_submission_id AND os.deleted_at IS NULL
       LEFT JOIN LATERAL (
         SELECT app.owner_reviewer_id, app.owner_phone8, app.participant_identity_id
           FROM campaign_applications app
          WHERE app.id = os.campaign_application_id OR app.order_submission_id = os.id
          ORDER BY (app.id = os.campaign_application_id) DESC, app.applied_at DESC NULLS LAST
          LIMIT 1
       ) ca ON TRUE
       LEFT JOIN participation_links pl
         ON pl.sheet_id = ri.sheet_id AND pl.tab_name = ri.tab_name AND pl.row_index = ri.row_index
       WHERE tc.sheet_id IS NOT NULL
        AND ($3::boolean OR ${submittedState} = FALSE)
        AND ${OPEN_REVIEW_COND}
        AND (
          (cp.id IS NOT NULL AND (
            cp.owner_reviewer_id = $1
            OR (cp.owner_reviewer_id IS NULL AND (
              os.owner_reviewer_id = $1
              OR (os.owner_reviewer_id IS NULL AND (
                ca.owner_reviewer_id = $1
                OR (ca.owner_reviewer_id IS NULL AND ca.owner_phone8 = ANY($2) AND NOT EXISTS (
                  SELECT 1 FROM reviewer_phone_changes rpc
                   WHERE rpc.old_phone8 = ca.owner_phone8 AND rpc.reviewer_id <> $1
                ) AND NOT EXISTS (
                  SELECT 1
                    FROM reviewer_identity_aliases ria
                    JOIN reviewer_identities rii ON rii.id = ria.identity_id
                   WHERE ria.phone8 = ca.owner_phone8
                     AND rii.owner_reviewer_id <> $1
                ))
                OR (
                  ca.owner_reviewer_id IS NULL AND COALESCE(ca.owner_phone8, '') = ''
                  AND (pl.owner_reviewer_id = $1
                       OR (pl.owner_reviewer_id IS NULL AND pl.phone8 = ANY($2)
                           AND NOT EXISTS (
                             SELECT 1 FROM reviewer_phone_changes rpc
                              WHERE rpc.old_phone8 = pl.phone8 AND rpc.reviewer_id <> $1
                           )
                           AND NOT EXISTS (
                             SELECT 1
                               FROM reviewer_identity_aliases ria
                               JOIN reviewer_identities rii ON rii.id = ria.identity_id
                              WHERE ria.phone8 = pl.phone8
                                AND rii.owner_reviewer_id <> $1
                           )))
                  AND NOT EXISTS (
                    SELECT 1 FROM reviewers current_owner
                     WHERE current_owner.id <> $1
                       AND (
                         current_owner.phone8 = cp.phone8
                         OR EXISTS (
                           SELECT 1 FROM jsonb_array_elements(
                             CASE WHEN jsonb_typeof(current_owner.sub_accounts) = 'array'
                                  THEN current_owner.sub_accounts ELSE '[]'::jsonb END
                           ) sub
                            WHERE RIGHT(regexp_replace(COALESCE(sub->>'phone', ''), '[^0-9]', '', 'g'), 8) = cp.phone8
                         )
                       )
                  )
                )
                OR (ca.owner_reviewer_id IS NULL
                    AND COALESCE(ca.owner_phone8, '') = '' AND cp.phone8 = ANY($2))
              ))
            ))
          ))
          OR (cp.id IS NULL AND (
            pl.owner_reviewer_id = $1
            OR (pl.owner_reviewer_id IS NULL AND (
              (ri.phone8 = ANY($2)
               AND NOT EXISTS (
                 SELECT 1 FROM reviewer_phone_changes rpc
                  WHERE rpc.old_phone8 = ri.phone8 AND rpc.reviewer_id <> $1
               )
               AND NOT EXISTS (
                 SELECT 1
                   FROM reviewer_identity_aliases ria
                   JOIN reviewer_identities rii ON rii.id = ria.identity_id
                  WHERE ria.phone8 = ri.phone8 AND rii.owner_reviewer_id <> $1
               ))
              OR (ri.phone8 IS NULL AND pl.phone8 = ANY($2)
                  AND NOT EXISTS (
                    SELECT 1 FROM reviewer_phone_changes rpc
                     WHERE rpc.old_phone8 = pl.phone8 AND rpc.reviewer_id <> $1
                  )
                  AND NOT EXISTS (
                    SELECT 1
                      FROM reviewer_identity_aliases ria
                      JOIN reviewer_identities rii ON rii.id = ria.identity_id
                     WHERE ria.phone8 = pl.phone8 AND rii.owner_reviewer_id <> $1
                  ))
            ))
          ))
        )
        AND (NOT $5::boolean OR (
          ${_participantIdentityByOwnerSql({ cp: 'cp', os: 'os', ca: 'ca', pl: 'pl' })} = $4
          OR (
            ${_participantIdentityByOwnerSql({ cp: 'cp', os: 'os', ca: 'ca', pl: 'pl' })} IS NULL
            AND COALESCE(cp.phone8, ca.owner_phone8, pl.phone8, ri.phone8) = ANY($2)
          )
        ))
      ORDER BY ${submittedState} ASC, ri.start_date DESC NULLS LAST
      LIMIT 400`,
    [ownerReviewerId, phoneList, includeSubmitted === true, participantIdentityId, restrictParticipant === true]
  );
  return rows;
}

/**
 * Phase 7: pg_trgm 기반 검색 최적화
 * 
 * 전략:
 * 1) 정확 매칭 (ILIKE) — pg_trgm GIN 인덱스가 가속 (기존 풀스캔 → 인덱스 스캔)
 * 2) 유사도 검색 (similarity) — 오타/유사 이름도 검색 가능
 * 3) 부분인덱스 (is_submitted=FALSE) — 활성 건만 빠르게 검색
 * 
 * 한글 특성:
 *  - pg_trgm은 한글을 3-gram으로 분해 (예: "홍길동" → "홍길", "길동")
 *  - ILIKE '%홍길동%' → GIN 인덱스 자동 활용 (기존 B-tree로는 불가)
 *  - similarity() 임계값은 한글 짧은 이름 특성상 0.1~0.2로 낮춤
 */

// 한글 유사도 임계값 (짧은 이름 2~4글자 특성 반영)
const SIMILARITY_THRESHOLD = 0.15;

/**
 * 이름/전화번호로 리뷰 인덱스 검색
 * GAS: handleSearchAll(query, phone8)
 * 기본: isSubmitted=false 행만 반환 (제출 완료 제외)
 * opts.includeSubmitted: true면 제출 완료 행도 함께 반환 (리뷰어 홈 제출대기/제출완료 탭용).
 *   - ★ 보안 가드: 무인증 엔드포인트이므로 제출완료 행은 phone8 정확 일치
 *     (본인+타계정 연락처 또는 participation_links 확정 신원)로 매칭된 행만 포함한다.
 *     이름 단독/이름+전화근접(약한 키) 매칭에는 절대 제출 이력을 열지 않는다
 *     (이름만 아는 임의 호출자가 타인의 누적 제출 이력·row_json PII를 긁는 것 차단).
 *   - 미제출 우선 정렬(is_submitted ASC)로 LIMIT에 걸려도 대기 건이 잘리지 않는다.
 *   - 제출완료 행은 row(행 전체 JSON)를 비워 반환한다(데이터 최소화 — 완료 탭 표시에 불필요).
 */
async function searchByName(query, phone8, opts = {}) {
  const q = (query || '').trim().replace(/\s/g, '');
  const p8 = (phone8 || '').replace(/[^0-9]/g, '');
  // 제출완료 포함은 phone8(8자리)이 있을 때만 유효 — 이름 단독 분기에서는 무시
  const includeSubmitted = !!(opts && opts.includeSubmitted) && p8.length === 8;
  // 작업보드 참여자 행이 제출 상태의 진실원본이다. 참여자 원본이 없는 과거 이력만
  // review_index 값을 보조로 사용해 기존 완료 내역을 보존한다.
  const submittedState = opts.ownerHistory ? `(p.review_obligation_status='fulfilled' AND NOT ${require('./blogPostCheck.service').fixRequestedSql('p')})` : _blogFixAware(reviewObligation.submittedSql('COALESCE(cp.is_submitted, ri.is_submitted)'));   // 결정 522 — 직원 수정 요청 줄은 블로거에게 제출 대기로(내역 조회는 그대로)
  const orderPrefix = includeSubmitted ? `${submittedState} ASC, ` : '';
  // 완료 이력이 합산되므로 LIMIT 상향(대기 건은 정렬 프리픽스로 보호됨)
  const limit = includeSubmitted ? 400 : 200;

  if (!q && p8.length !== 8) {
    return { error: '2글자 이상 입력하세요.', results: [] };
  }

  const params = [];
  let paramIdx = 1;
  let mergePhoneList = null;   // includeSubmitted 강한키(phone8) 분기에서만 order 병합용
  const strictPhoneList = opts && opts.strictPhoneScope && Array.isArray(opts.ownerPhone8s)
    ? [...new Set(opts.ownerPhone8s.map(v => String(v || '').replace(/[^0-9]/g, '').slice(-8)).filter(v => v.length === 8))]
    : null;

  const SELECT_FIELDS = `
    ri.reviewer_name     AS "idxName",
    ri.recipient_name    AS "recipientName",
    ri.campaign_name     AS "campaignName",
    ri.tab_name          AS "tabName",
    ri.sheet_id          AS "sheetId",
    ri.tab_gid           AS "gid",
    ri.row_index         AS "rowIndex",
    ${submittedState}    AS "isSubmitted",
    ri.product_name      AS "productName",
    ri.product_url       AS "productUrl",
    ri.start_date        AS "startDate",
    ri.end_date          AS "endDate",
    ri.round,
    ri.row_json          AS "rowJson",
    ri.submit_col        AS "submitCol",
    ri.is_submitted2     AS "isSubmitted2",
    ri.review_file_at    AS "reviewFileAt",
    ri.review_file_id    AS "reviewFileId",
    tc.manager,
    tc.time_range        AS "timeRange",
    tc.review_type       AS "reviewType",
    tc.taekhap,
    tc.is_closed         AS "isClosed",
    tc.delivery_type     AS "deliveryType",
    tc.is_bulk           AS "isBulk",
    tc.income_type       AS "incomeType",
    tc.campaign_name     AS "tcCampaignName",
    tc.display_name      AS "displayName",
    tc.nc_mode           AS "ncMode",
    tc.folder_url        AS "folderUrl",
    tc.capture_folder_url AS "captureFolderUrl",
    tc.capture_slots     AS "captureSlots",
    tc.income_type       AS "incomeType",
    tc.archived_rounds   AS "archivedRounds"
  `;

  let sql;

  if (q && p8.length === 8) {
    // ── 이름 + phone8 하이브리드 검색 ──
    // ★ P0: phone8(본인+타계정)이 일치하면 이름 불일치여도 "내 참여"로 통과시킨다.
    //   (인애드명≠실명, 성 누락 "재관"↔"송재관", 수취인 플레이스홀더 등 이름칸이 지저분해도
    //    전화번호가 맞으면 본인 건이므로 누락하지 않음. 이름은 점수 가산용으로만 사용)
    // ★ P5: participation_links(제출 시점 확정 신원)도 단독 통과 키로 사용.
    //   기존 동작(이름 일치 + 전화 근접/NULL)도 그대로 유지(하위 호환).
    const phoneList = strictPhoneList && strictPhoneList.length ? strictPhoneList : await _getReviewerPhoneList(p8);
    mergePhoneList = phoneList;

    const nameParam = paramIdx++;
    const phoneListParam = paramIdx++;       // 본인+타계정 phone8 배열
    const phonePrefixParam = paramIdx++;     // 앞4자리 (오인식 구제)
    const phoneSuffixParam = paramIdx++;     // 뒤4자리 (오인식 구제)

    // ★ 제출완료 행은 강한 신원키(phone8/확정신원) 일치 시에만 포함 — 약한 키(이름+근접)는 대기 건만
    const submittedCond = includeSubmitted
      ? `(${submittedState} = FALSE OR ri.phone8 = ANY($${phoneListParam}) OR (ri.phone8 IS NULL AND pl.phone8 = ANY($${phoneListParam})))`
      : `${submittedState} = FALSE`;

    sql = `
      SELECT ${SELECT_FIELDS},
             CASE
               WHEN ri.phone8 = ANY($${phoneListParam}) OR (ri.phone8 IS NULL AND pl.phone8 = ANY($${phoneListParam})) THEN 1.0
               WHEN (REPLACE(ri.reviewer_name, ' ', '') = $${nameParam}
                     OR REPLACE(ri.recipient_name, ' ', '') = $${nameParam})
                    AND ri.phone8 IS NOT NULL AND (
                      SUBSTRING(ri.phone8, 1, 4) = $${phonePrefixParam}
                      OR SUBSTRING(ri.phone8, 5, 4) = $${phoneSuffixParam}
                    ) THEN 0.8
               WHEN (REPLACE(ri.reviewer_name, ' ', '') = $${nameParam}
                     OR REPLACE(ri.recipient_name, ' ', '') = $${nameParam}) THEN 0.6
               ELSE 0.5
             END::float AS score
      FROM review_index ri
      LEFT JOIN tab_configs tc ON ri.sheet_id = tc.sheet_id AND ri.tab_name = tc.tab_name
      LEFT JOIN campaign_participants cp ON cp.sheet_id = ri.sheet_id AND cp.tab_name = ri.tab_name
        AND cp.seq = ri.row_index AND cp.deleted_at IS NULL AND cp.active = TRUE
      LEFT JOIN participation_links pl
        ON pl.sheet_id = ri.sheet_id AND pl.tab_name = ri.tab_name AND pl.row_index = ri.row_index
      WHERE ${submittedCond}
        AND ${OPEN_REVIEW_COND}
        AND tc.sheet_id IS NOT NULL
        AND (
          ri.phone8 = ANY($${phoneListParam})                              -- P0: 연락처 phone8 단독 통과
          OR (ri.phone8 IS NULL AND pl.phone8 = ANY($${phoneListParam}))   -- P5: 시트에 연락처 없을 때만 확정 신원 통과(시트 현재값 우선 = 재배정된 행의 stale pl 교차노출 차단)
          OR (
            (REPLACE(ri.reviewer_name, ' ', '') = $${nameParam}
             OR REPLACE(ri.recipient_name, ' ', '') = $${nameParam})
            AND (
              ri.phone8 IS NULL
              OR SUBSTRING(ri.phone8, 1, 4) = $${phonePrefixParam}
              OR SUBSTRING(ri.phone8, 5, 4) = $${phoneSuffixParam}
            )
          )
        )
      ORDER BY ${orderPrefix}score DESC, ri.start_date DESC NULLS LAST
      LIMIT ${limit}
    `;
    params.push(q, phoneList, p8.substring(0, 4), p8.substring(4, 8));

  } else if (p8.length === 8) {
    // ── phone8 단독 검색 (이름 미입력) ──
    // ★ P0/P5: 본인+타계정 phone8 또는 확정 신원(participation_links)으로 매칭
    const phoneList = strictPhoneList && strictPhoneList.length ? strictPhoneList : await _getReviewerPhoneList(p8);
    mergePhoneList = phoneList;
    const phoneListParam = paramIdx++;
    // 이 분기는 매칭 자체가 강한 신원키(phone8/확정신원)뿐 → 제출완료 포함 시 필터만 해제
    const submittedCond = includeSubmitted ? 'TRUE' : `${submittedState} = FALSE`;
    sql = `
      SELECT ${SELECT_FIELDS}
      FROM review_index ri
      LEFT JOIN tab_configs tc ON ri.sheet_id = tc.sheet_id AND ri.tab_name = tc.tab_name
      LEFT JOIN campaign_participants cp ON cp.sheet_id = ri.sheet_id AND cp.tab_name = ri.tab_name
        AND cp.seq = ri.row_index AND cp.deleted_at IS NULL AND cp.active = TRUE
      LEFT JOIN participation_links pl
        ON pl.sheet_id = ri.sheet_id AND pl.tab_name = ri.tab_name AND pl.row_index = ri.row_index
      WHERE ${submittedCond}
        AND ${OPEN_REVIEW_COND}
        AND tc.sheet_id IS NOT NULL
        AND (ri.phone8 = ANY($${phoneListParam}) OR (ri.phone8 IS NULL AND pl.phone8 = ANY($${phoneListParam})))
      ORDER BY ${orderPrefix}ri.start_date DESC NULLS LAST
      LIMIT ${limit}
    `;
    params.push(phoneList);

  } else {
    // ── 이름만 검색 (정확 일치) ──
    // reviewer_name이 검색어와 정확히 일치하는 경우만 반환
    // 공백 제거 후 비교: "김 수 만" == "김수만"
    // ★ reviewer_name OR recipient_name 매칭 (수취인 검색 지원)
    // ★ 이름 단독 분기는 includeSubmitted 무시(항상 대기 건만) — 무인증 이름 조회로
    //   타인의 제출 이력이 노출되는 것을 차단
    const nameParam = paramIdx++;
    sql = `
      SELECT ${SELECT_FIELDS},
             1.0::float AS score
      FROM review_index ri
      LEFT JOIN tab_configs tc ON ri.sheet_id = tc.sheet_id AND ri.tab_name = tc.tab_name
      LEFT JOIN campaign_participants cp ON cp.sheet_id = ri.sheet_id AND cp.tab_name = ri.tab_name
        AND cp.seq = ri.row_index AND cp.deleted_at IS NULL AND cp.active = TRUE
      WHERE ${submittedState} = FALSE
        AND ${OPEN_REVIEW_COND}
        AND tc.sheet_id IS NOT NULL
        AND (REPLACE(ri.reviewer_name, ' ', '') = $${nameParam}
             OR REPLACE(ri.recipient_name, ' ', '') = $${nameParam})
      ORDER BY ri.start_date DESC NULLS LAST
      LIMIT 200
    `;
    params.push(q);
  }

  const startMs = Date.now();

  try {
    let rows;
    let historyPage = null;
    if (opts.ownerHistory) {
      historyPage = await require('./reviewerHistory.service').loadPage(SELECT_FIELDS, opts);
      rows = historyPage.rows;
    } else if (opts.ownerReviewerId) {
      const ownerRows = await _loadOwnerReviewRows(
        SELECT_FIELDS,
        opts.ownerReviewerId,
        Array.isArray(opts.ownerPhone8s) && opts.ownerPhone8s.length ? opts.ownerPhone8s : [p8],
        includeSubmitted,
        opts.participantIdentityId || null,
        opts.restrictParticipant === true
      );
      const byCoordinate = new Map();
      // ownerScope는 로그인 홈 전용이다. 이름/근접번호 공개검색 결과를 섞지 않고 소유권이
      // 확인된 행만 반환해 동명이인·재사용 번호의 참여내역이 넘어오지 않게 한다.
      for (const row of ownerRows) {
        const key = `${row.sheetId}||${row.tabName}||${row.rowIndex}`;
        if (!byCoordinate.has(key)) byCoordinate.set(key, row);
      }
      rows = [...byCoordinate.values()];
    } else {
      // 유사도 임계값 설정 (세션 단위). 로그인 ownerScope는 이름 유사도 검색을 실행하지 않는다.
      if (q) {
        await pool.query(`SELECT set_limit(${SIMILARITY_THRESHOLD})`);
      }
      const searched = await pool.query(sql, params);
      rows = searched.rows;
    }
    const queryMs = Date.now() - startMs;

    // 느린 쿼리 경고 (500ms 초과)
    if (queryMs > 500) {
      logger.warn(`[Search] 느린 검색: query="${q}" phone8="${p8}" → ${rows.length}건 ${queryMs}ms`);
    }

    // 인덱스 메타 정보 가져오기
    const metaResult = opts.ownerReviewerId ? { rows: [{}] } : await pool.query(
      'SELECT COUNT(*) AS count, MAX(built_at) AS built_at FROM review_index'
    );
    const meta = metaResult.rows[0] || {};

    // ★ 아카이브된 차수 필터링: archived_rounds에 해당 행의 round가 포함되면 제외
    const filteredRows = rows.filter(row => {
      if (!row.archivedRounds || !row.round) return true;
      const archivedSet = new Set(row.archivedRounds.split(',').map(s => s.trim()).filter(Boolean));
      return !archivedSet.has(row.round);
    });

    /* ★ 087 2차: 이 결과에 걸린 탭들의 리뷰타입을 **한 번에** 읽는다(탭당 60초 캐시).
       슬롯 파생이 리뷰타입을 봐야 하는데 행마다 조회하면 검색 한 번에 왕복이 폭증한다.
       fail-soft — 조회 실패는 null 이라 슬롯이 종전대로 나온다. */
    let _rtMap = new Map();
    try {
      _rtMap = await reviewTypesForTabs(
        filteredRows.map(r => ({ sheetId: r.sheetId, tabName: r.tabName })));
    } catch (_) { _rtMap = new Map(); }
    /* ★ 결정 511 — 포토사진 분배: 첨부기한이 지나 「텍스트 자율리뷰」로 전환된 줄은 그 줄의 리뷰 종류가 text(판정은 resolveReviewType 한 곳 · 읽기 실패 = 전환 안 함). */
    const _fbKeys = await _textFallbackKeys(filteredRows);
    const _rowRt = (row) => _fbKeys.has(photoFallbackKey(row))
      ? resolveReviewType({ campaignType: _rtMap.get(`${row.sheetId} ${row.tabName}`) || null, photoFallback: true })
      : (_rtMap.get(`${row.sheetId} ${row.tabName}`) || null);

    /* ★ 체험단 종류(099) — 블로그 작업은 결과물이 포스팅URL 이라 제출 화면이 달라진다.
       리뷰타입과 **같은 배치·같은 fail-soft**(조회 실패 = null = 종전 화면). */
    let _wkMap = new Map();
    try {
      _wkMap = await workKindsForTabs(
        filteredRows.map(r => ({ sheetId: r.sheetId, tabName: r.tabName })));
    } catch (_) { _wkMap = new Map(); }

    /* ★★ 카드에 보이는 작업 이름 = **지금 적용된 공고 제목**(2026-08-19 사용자 확정).
       `tab_configs.display_name` 은 접수 시점 값으로 고정(업서트가 blank-only)이라 관리자가
       제목을 고쳐도 화면만 옛 이름으로 남아 "다른 작업"으로 읽힌다.
       ★ 리뷰타입·체험단 종류와 **같은 배치·같은 fail-soft**(조회 실패 = 종전 이름). */
    let _ctMap = new Map();
    try {
      _ctMap = await campaignTitlesForTabs(
        filteredRows.map(r => ({ sheetId: r.sheetId, tabName: r.tabName })));
    } catch (_) { _ctMap = new Map(); }

    /* 모집공고의 현금영수증 직접 설정 — 안내 카드에만 쓰던 값을 제출 슬롯에도 연결한다. */
    let _crMap = new Map();
    try {
      _crMap = await cashReceiptRequirementsForRows(
        filteredRows.map(r => ({ sheetId: r.sheetId, tabName: r.tabName, rowIndex: r.rowIndex })));
    } catch (_) { _crMap = new Map(); }

    // GAS 호환 결과 변환
    let results = filteredRows.map(row => {
      const rowObj = _parseRowJson(row.rowJson);
      return {
      displayName: (row.idxName || '').split('/')[0],
      participationId: row.participationId || null,
      reviewObligationStatus: row.reviewObligationStatus || null,
      recordVersion: row.recordVersion || null,
      idxName:     row.idxName,
      recipientName: row.recipientName || '',
      campaignName: row.tcCampaignName || row.campaignName || '',
      tabName:     row.tabName,
      sheetId:     row.sheetId,
      gid:         row.gid,
      rowIndex:    row.rowIndex,
      isSubmitted: row.isSubmitted,
      submitVal:   '',
      productName: row.productName,
      productUrl:  row.productUrl,
      startDate:   row.startDate,
      endDate:     row.endDate,
      round:       row.round,
      manager:     row.manager,
      timeRange:   row.timeRange,
      reviewType:  row.reviewType,
      taekhap:     row.taekhap,
      isClosed:    row.isClosed  || false,
      deliveryType: row.deliveryType,
      isBulk:      row.isBulk,
      incomeType:  row.incomeType,
      // 공고 제목이 있으면 그것이 이름 — 없으면(미연결·조회 실패) 종전 탭 표시명
      displayNameTC: _ctMap.get(`${row.sheetId} ${row.tabName}`) || row.displayName,
      ncMode:      row.ncMode,
      folderUrl:   row.folderUrl,
      captureFolderUrl: row.captureFolderUrl,
      // 현영 탭은 capture_slots 설정이 없어도 리뷰+현금영수증 2슬롯이 자동 적용된다(공용 유틸)
      // ★ 087 2차: 구매확정 + 현영이면 리뷰 자리가 구매확정으로 치환된다(단독은 종전 단일 화면).
      captureSlots: (() => {
        const eff = effectiveCaptureSlots(
          row.captureSlots,
          row.incomeType,
          _rowRt(row),
          _crMap.get(cashReceiptSubmissionRowKey(row.sheetId, row.tabName, row.rowIndex)) === true);
        // ★ 결정 512 — 블로그 줄은 「구매평 캡처」 필수 칸이 붙는다(리뷰를 아직 안 낸 줄만 — 이미 낸 옛 줄의 완료 화면은 종전 그대로). 블로그가 아니면 eff 그대로.
        return row.isSubmitted ? eff : withBlogSlots(eff, _wkMap.get(`${row.sheetId} ${row.tabName}`) || null);
      })(),
      reviewType:  _rowRt(row),   // 리뷰어 안내문용
      workKind:    _wkMap.get(`${row.sheetId} ${row.tabName}`) || null,   // 'blog' = 포스팅URL 제출
      submittedSlots: [],   // 아래에서 다중 슬롯 행에 한해 채움
      // ★ 제출완료 행은 행 전체 JSON을 반환하지 않는다(데이터 최소화 — 완료 탭 표시에 불필요)
      row:         row.isSubmitted ? {} : rowObj,
      submitCol:   row.isSubmitted ? null : row.submitCol,
      reviewFileAt: row.reviewFileAt || null, // 대표 리뷰 이미지 연결 시각 (제출완료 탭 표시용)
      // ★ 제출 화면 "내 제출 현황"의 썸네일용 — 파일ID만(무인증 프록시 /api/drive/image/<id> 로 표시).
      //   그 행의 대표 이미지라 **그 리뷰어 본인 것**이고, 이미 완료 카드가 보여주는 정보와 같은 범위다.
      reviewFileId: row.reviewFileId || null,
      reviewThumb: _thumbT(row.reviewFileId),   // 결정 354 — 위 썸네일의 빠른 길 서명(t) · 없으면 null
      isPaid:      _isPaid(row.isSubmitted2, rowObj), // 입금완료 배지용 (row 비우기 전 판정)
      score:       row.score, // 유사도 점수 (1.0=정확매칭, <1.0=유사매칭)
      };
    });

    // ── 다중 캡처 슬롯 행: 이미 제출된 슬롯(submittedSlots) 일괄 조회 ──
    //   captureSlots가 있는 행이 하나라도 있을 때만 1회 배치 쿼리 (단일 슬롯 검색은 비용 0)
    const multiSlotItems = results.filter(r => r.captureSlots);
    if (multiSlotItems.length > 0) {
      try {
        const keyOf = (sheetId, tabName, rowIndex) => `${sheetId}${tabName}${rowIndex}`;
        const sheetIds = [...new Set(multiSlotItems.map(r => r.sheetId))];
        const tabNames = [...new Set(multiSlotItems.map(r => r.tabName))];
        const rowIdxs  = [...new Set(multiSlotItems.map(r => r.rowIndex))];
        // 지운 사진(trashed)은 낸 칸이 아니다 — 리뷰어 홈이 이 목록의 개수로 진행률을 센다.
        const { rows: subRows } = await pool.query(
          `SELECT sheet_id, tab_name, row_index, slot_key
             FROM review_submissions
            WHERE sheet_id = ANY($1) AND tab_name = ANY($2) AND row_index = ANY($3)
              AND COALESCE(slot_key, '') <> 'trashed'`,
          [sheetIds, tabNames, rowIdxs]
        );
        const coverMap = new Map();
        for (const sr of subRows) {
          const k = keyOf(sr.sheet_id, sr.tab_name, sr.row_index);
          if (!coverMap.has(k)) coverMap.set(k, new Set());
          coverMap.get(k).add(sr.slot_key);
        }
        for (const item of multiSlotItems) {
          const covered = coverMap.get(keyOf(item.sheetId, item.tabName, item.rowIndex));
          item.submittedSlots = covered ? [...covered] : [];
        }
      } catch (slotErr) {
        logger.warn('[Search] submittedSlots 조회 실패 (무시): ' + slotErr.message);
      }
      await _removeUnpayableReceiptSlots(multiSlotItems);
    }
    await _attachDualPurchaseProjection(results);   // 동시진행 행만 — 탭 슬롯 판정 뒤에 덮어쓴다
    await _attachBookingReviewDeadline(results);    // 결정 422 — 네이버예약리뷰 미제출 줄만(그 밖은 조회 0)
    await _attachBlogGuide(results);                // 결정 522 — 블로그 가이드 체크리스트 · 수정 요청 표시(블로그 줄만 · 그 밖은 조회 0)
    await _attachBlogFastBonus(results);            // 결정 512 — 블로그 구간표가 있는 미제출 줄만(그 밖은 조회 0 · 키 없음)
    await _attachPhotoHold(results);                // 결정 516 후속 — 제출완료 줄의 받은 사진 반려 표시(반려 중일 때만 photoHold:true · 읽기 실패 = 표시 없음)

    // ── order_submissions 병합(append·best-effort) — 색인행 뒤에 붙어 results[0..n-1] 불변 ──
    if (includeSubmitted && mergePhoneList && !opts.ownerHistory) {
      await _mergeOrderSubmissions(
        results,
        Array.isArray(opts.ownerPhone8s) && opts.ownerPhone8s.length ? opts.ownerPhone8s : mergePhoneList,
        opts.ownerReviewerId || null,
        opts.participantIdentityId || null,
        opts.restrictParticipant === true
      );
    }

    results = await _dropFinishedPending(results);
    return {
      results,
      total: results.length,
      fromIndex: true,
      wasExpired: false,
      indexBuiltAt: meta.built_at || null,
      indexCount: parseInt(meta.count) || 0,
      searchMs: queryMs,  // Phase 7: 검색 소요시간 반환
      ...(historyPage ? { counts: historyPage.counts, nextCursor: historyPage.nextCursor, hasMore: historyPage.hasMore, scopeVersion:historyPage.scopeVersion, mode: 'owner_id' } : {}),
    };
  } catch (err) {
    if (opts.ownerHistory) throw err;
    // pg_trgm 미설치 시 fallback: 기존 ILIKE 검색
    if (err.message.includes('function similarity') || err.message.includes('operator does not exist: %')) {
      logger.warn('[Search] pg_trgm 미설치 — ILIKE fallback 사용');
      return searchByNameFallback(q, p8, SELECT_FIELDS, includeSubmitted);
    }
    throw new Error('검색 쿼리 오류: ' + err.message);
  }
}

/**
 * pg_trgm 미설치 시 fallback (기존 ILIKE 방식)
 */
async function searchByNameFallback(q, p8, SELECT_FIELDS, includeSubmitted) {
  let sql;
  const params = [];
  let paramIdx = 1;
  const submittedState = _blogFixAware('COALESCE(cp.is_submitted, ri.is_submitted)');   // 결정 522
  // ★ 보안 가드(본검색과 동일): 제출완료 행은 phone8 정확 일치 매칭에만 포함,
  //   이름 매칭(ILIKE 부분일치 포함)에는 절대 열지 않는다
  const orderPrefix = includeSubmitted ? `${submittedState} ASC, ` : '';
  const limit = includeSubmitted ? 400 : 200;

  if (q && p8.length === 8) {
    // ★ P0/P5: phone8(연락처) 또는 확정 신원(pl) 일치 시 이름 불일치여도 통과
    const nameParam = paramIdx++;
    const phoneParam = paramIdx++;
    const submittedCond = includeSubmitted
      ? `(${submittedState} = FALSE OR ri.phone8 = $${phoneParam} OR (ri.phone8 IS NULL AND pl.phone8 = $${phoneParam}))`
      : `${submittedState} = FALSE`;
    sql = `
      SELECT ${SELECT_FIELDS}
      FROM review_index ri
      LEFT JOIN tab_configs tc ON ri.sheet_id = tc.sheet_id AND ri.tab_name = tc.tab_name
      LEFT JOIN campaign_participants cp ON cp.sheet_id = ri.sheet_id AND cp.tab_name = ri.tab_name
        AND cp.seq = ri.row_index AND cp.deleted_at IS NULL AND cp.active = TRUE
      LEFT JOIN participation_links pl
        ON pl.sheet_id = ri.sheet_id AND pl.tab_name = ri.tab_name AND pl.row_index = ri.row_index
      WHERE ${submittedCond}
        AND ${OPEN_REVIEW_COND}
        AND tc.sheet_id IS NOT NULL
        AND (
          ri.phone8 = $${phoneParam}
          OR (ri.phone8 IS NULL AND pl.phone8 = $${phoneParam})
          OR ri.reviewer_name ILIKE $${nameParam}
          OR ri.recipient_name ILIKE $${nameParam}
        )
      ORDER BY ${orderPrefix}ri.start_date DESC NULLS LAST
      LIMIT ${limit}
    `;
    params.push(`%${q}%`, p8);
  } else if (p8.length === 8) {
    const phoneParam = paramIdx++;
    const submittedCond = includeSubmitted ? 'TRUE' : `${submittedState} = FALSE`;
    sql = `
      SELECT ${SELECT_FIELDS}
      FROM review_index ri
      LEFT JOIN tab_configs tc ON ri.sheet_id = tc.sheet_id AND ri.tab_name = tc.tab_name
      LEFT JOIN campaign_participants cp ON cp.sheet_id = ri.sheet_id AND cp.tab_name = ri.tab_name
        AND cp.seq = ri.row_index AND cp.deleted_at IS NULL AND cp.active = TRUE
      LEFT JOIN participation_links pl
        ON pl.sheet_id = ri.sheet_id AND pl.tab_name = ri.tab_name AND pl.row_index = ri.row_index
      WHERE ${submittedCond}
        AND ${OPEN_REVIEW_COND}
        AND tc.sheet_id IS NOT NULL
        AND (ri.phone8 = $${phoneParam} OR (ri.phone8 IS NULL AND pl.phone8 = $${phoneParam}))
      ORDER BY ${orderPrefix}ri.start_date DESC NULLS LAST
      LIMIT ${limit}
    `;
    params.push(p8);
  } else {
    // ★ 이름 단독 분기는 includeSubmitted 무시(항상 대기 건만)
    const nameParam = paramIdx++;
    sql = `
      SELECT ${SELECT_FIELDS}
      FROM review_index ri
      LEFT JOIN tab_configs tc ON ri.sheet_id = tc.sheet_id AND ri.tab_name = tc.tab_name
      LEFT JOIN campaign_participants cp ON cp.sheet_id = ri.sheet_id AND cp.tab_name = ri.tab_name
        AND cp.seq = ri.row_index AND cp.deleted_at IS NULL AND cp.active = TRUE
      WHERE ${submittedState} = FALSE
        AND ${OPEN_REVIEW_COND}
        AND tc.sheet_id IS NOT NULL
        AND (ri.reviewer_name ILIKE $${nameParam}
             OR ri.recipient_name ILIKE $${nameParam})
      ORDER BY ri.start_date DESC NULLS LAST
      LIMIT 200
    `;
    params.push(`%${q}%`);
  }

  const startMs = Date.now();
  const { rows } = await pool.query(sql, params);
  const queryMs = Date.now() - startMs;

  const metaResult = await pool.query(
    'SELECT COUNT(*) AS count, MAX(built_at) AS built_at FROM review_index'
  );
  const meta = metaResult.rows[0] || {};

  // ★ 아카이브된 차수 필터링
  const filteredRows = rows.filter(row => {
    if (!row.archivedRounds || !row.round) return true;
    const archivedSet = new Set(row.archivedRounds.split(',').map(s => s.trim()).filter(Boolean));
    return !archivedSet.has(row.round);
  });

  // ★ 본검색과 같은 이름을 쓴다(사본 금지 — 폴백 경로만 옛 이름이면 화면이 갈린다)
  let _ctMap = new Map();
  try {
    _ctMap = await campaignTitlesForTabs(
      filteredRows.map(r => ({ sheetId: r.sheetId, tabName: r.tabName })));
  } catch (_) { _ctMap = new Map(); }

  // pg_trgm 대체 검색도 본검색과 같은 서버 기준으로 슬롯을 파생한다. 이 값이 빠지면
  // 공고에서만 현금영수증을 켠 작업은 첨부 칸이 보이지 않는데 지급 게이트는 닫히는 교착이 난다.
  let _rtMap = new Map();
  try {
    _rtMap = await reviewTypesForTabs(
      filteredRows.map(r => ({ sheetId: r.sheetId, tabName: r.tabName })));
  } catch (_) { _rtMap = new Map(); }
    /* ★ 결정 511 — 포토사진 분배: 첨부기한이 지나 「텍스트 자율리뷰」로 전환된 줄은 그 줄의 리뷰 종류가 text(판정은 resolveReviewType 한 곳 · 읽기 실패 = 전환 안 함). */
    const _fbKeys = await _textFallbackKeys(filteredRows);
    const _rowRt = (row) => _fbKeys.has(photoFallbackKey(row))
      ? resolveReviewType({ campaignType: _rtMap.get(`${row.sheetId} ${row.tabName}`) || null, photoFallback: true })
      : (_rtMap.get(`${row.sheetId} ${row.tabName}`) || null);
  let _crMap = new Map();
  try {
    _crMap = await cashReceiptRequirementsForRows(
      filteredRows.map(r => ({ sheetId: r.sheetId, tabName: r.tabName, rowIndex: r.rowIndex })));
  } catch (_) { _crMap = new Map(); }

  let results = filteredRows.map(row => {
    const rowObj = _parseRowJson(row.rowJson);
    return {
    displayName: (row.idxName || '').split('/')[0],
    idxName:     row.idxName,
    recipientName: row.recipientName || '',
    campaignName: row.tcCampaignName || row.campaignName || '',
    tabName:     row.tabName,
    sheetId:     row.sheetId,
    gid:         row.gid,
    rowIndex:    row.rowIndex,
    isSubmitted: row.isSubmitted,
    productName: row.productName,
    productUrl:  row.productUrl,
    startDate:   row.startDate,
    endDate:     row.endDate,
    round:       row.round,
    displayNameTC: _ctMap.get(`${row.sheetId} ${row.tabName}`) || row.displayName,
    folderUrl:   row.folderUrl,
    captureFolderUrl: row.captureFolderUrl,
    incomeType:  row.incomeType,
    captureSlots: effectiveCaptureSlots(
      row.captureSlots,
      row.incomeType,
      _rowRt(row),
      _crMap.get(cashReceiptSubmissionRowKey(row.sheetId, row.tabName, row.rowIndex)) === true),
    reviewType:  _rowRt(row),
    submittedSlots: [],
    // ★ 제출완료 행은 행 전체 JSON 미반환 (본검색과 동일한 데이터 최소화)
    row:         row.isSubmitted ? {} : rowObj,
    submitCol:   row.isSubmitted ? null : row.submitCol,
    reviewFileAt: row.reviewFileAt || null,
    reviewFileId: row.reviewFileId || null,
    reviewThumb: _thumbT(row.reviewFileId),
    isPaid:      _isPaid(row.isSubmitted2, rowObj),
    };
  });

  // 대체 검색으로 재진입해도 이미 낸 리뷰와 현금영수증을 다시 요구하지 않는다.
  const multiSlotItems = results.filter(r => r.captureSlots);
  if (multiSlotItems.length > 0) {
    try {
      const keyOf = (sheetId, tabName, rowIndex) => `${sheetId}\u0000${tabName}\u0000${rowIndex}`;
      const { rows: subRows } = await pool.query(
        `SELECT sheet_id, tab_name, row_index, slot_key
           FROM review_submissions
          WHERE sheet_id = ANY($1) AND tab_name = ANY($2) AND row_index = ANY($3)
            AND COALESCE(slot_key, '') <> 'trashed'`,
        [
          [...new Set(multiSlotItems.map(r => r.sheetId))],
          [...new Set(multiSlotItems.map(r => r.tabName))],
          [...new Set(multiSlotItems.map(r => r.rowIndex))],
        ]
      );
      const coverMap = new Map();
      for (const sr of subRows) {
        const key = keyOf(sr.sheet_id, sr.tab_name, sr.row_index);
        if (!coverMap.has(key)) coverMap.set(key, new Set());
        coverMap.get(key).add(sr.slot_key);
      }
      for (const item of multiSlotItems) {
        const covered = coverMap.get(keyOf(item.sheetId, item.tabName, item.rowIndex));
        item.submittedSlots = covered ? [...covered] : [];
      }
    } catch (slotErr) {
      logger.warn('[Search] fallback submittedSlots 조회 실패 (무시): ' + slotErr.message);
    }
    await _removeUnpayableReceiptSlots(multiSlotItems);
  }
  await _attachDualPurchaseProjection(results);
  await _attachPhotoHold(results);   // 결정 516 후속 — 본검색과 같은 표시

  // ── order_submissions 병합(폴백 경로도 누락 없이) — 폴백은 phoneList 미계산이므로 [p8] ──
  if (includeSubmitted && p8 && p8.length === 8) {
    await _mergeOrderSubmissions(results, [p8]);
  }

  results = await _dropFinishedPending(results);
  return {
    results,
    total: results.length,
    fromIndex: true,
    wasExpired: false,
    indexBuiltAt: meta.built_at || null,
    indexCount: parseInt(meta.count) || 0,
    searchMs: queryMs,
    fallback: true,  // pg_trgm 미설치 상태 표시
  };
}

/**
 * 디버그용 전체 검색 (isSubmitted 포함)
 * GAS: handleSearchAllDebug
 */
async function searchByNameDebug(query) {
  const q = (query || '').trim().replace(/\s/g, '');
  if (!q) return { error: '검색어를 입력하세요.', results: [] };

  const startMs = Date.now();

  try {
    // pg_trgm 유사도 검색 시도
    await pool.query(`SELECT set_limit(${SIMILARITY_THRESHOLD})`);

    const { rows } = await pool.query(`
      SELECT
        ri.reviewer_name AS "idxName", ri.tab_name AS "tabName",
        ri.sheet_id AS "sheetId", ri.row_index AS "rowIndex",
        ri.is_submitted AS "isSubmitted", ri.campaign_name AS "campaignName",
        similarity(ri.reviewer_name, $1)::float AS score
      FROM review_index ri
      WHERE (ri.reviewer_name ILIKE $2 OR ri.recipient_name ILIKE $2) OR ri.reviewer_name % $1
      ORDER BY score DESC, ri.built_at DESC NULLS LAST
      LIMIT 500
    `, [q, `%${q}%`]);

    return { results: rows, total: rows.length, debug: true, searchMs: Date.now() - startMs };
  } catch (err) {
    // pg_trgm fallback
    const { rows } = await pool.query(`
      SELECT
        ri.reviewer_name AS "idxName", ri.tab_name AS "tabName",
        ri.sheet_id AS "sheetId", ri.row_index AS "rowIndex",
        ri.is_submitted AS "isSubmitted", ri.campaign_name AS "campaignName"
      FROM review_index ri
      WHERE (ri.reviewer_name ILIKE $1 OR ri.recipient_name ILIKE $1)
      ORDER BY ri.built_at DESC NULLS LAST
      LIMIT 500
    `, [`%${q}%`]);

    return { results: rows, total: rows.length, debug: true, searchMs: Date.now() - startMs, fallback: true };
  }
}

module.exports = { searchByName, searchByNameDebug, _getReviewerPhoneList, PAYMENT_COL_KEYWORDS, _dropFinishedPending, _attachPhotoHold };
