const express = require('express');
const jwt = require('jsonwebtoken');
const router = express.Router();
const { enqueue } = require('../services/syncQueue.service');
const { logAbnormal } = require('../services/errorLog.service');
const { mutateSubAccounts, findSubIndex } = require('../services/reviewerIdentityCards.service');
const {
  createOrderLedgerEntry,
  markOrderQueued,
  markOrderMirrorFailed,
} = require('../services/orderLedger.service');
const pool = require('../db/pool');
const { logger } = require('../utils/logger');
const { emitReviewSubmit, emitOrderSubmit } = require('../utils/sse');
const { authMiddleware } = require('../middleware/auth.middleware');

// ═══════════════════════════════════════════════════════════
// 캡처 슬롯 판정은 utils/captureSlots 하나로 — 검색 응답·완료 판정·업로드 폴더가
// 같은 답을 봐야 한다(어긋나면 "슬롯 2개인데 1장에 완료" 같은 제출 파손).
// ═══════════════════════════════════════════════════════════
const { requiredSlotKeys, effectiveCaptureSlots } = require('../utils/captureSlots');
const { reviewTypeForTab } = require('../services/reviewTypeContext.service');
const purchaseSessions = require('../services/purchaseSubmissionSession.service');
const reviewerOrderIdentity = require('../services/reviewerOrderIdentity.service');
const { verifyReviewerSession } = require('../services/reviewerSession.service');
const { assertReviewerActive } = require('../services/reviewerSuspension.service');   // ★ 결정 450 — 정지 리뷰어는 제출 입구에서 즉시 막는다(한 도우미)
const blogPurchaseDate = require('../utils/blogPurchaseDate');   // ★ 결정 509 — 블로그 승인 구매 날짜(배정일 전 구매양식 차단 판정 단일 출처)

// (블로그체험단 memo 열 고르기 utils/memoColumn 은 무시트 작업표 기록 쪽이 쓴다 — 이 파일의 시트 직접 쓰기는 결정 274 로 제거.)
const { workKindForTab } = require('../services/workKindContext.service');
const { isBlogKind } = require('../utils/workKind');
const { isPostUrl, POST_URL_HINT } = require('../utils/blogPostUrl');
const blogDelivery = require('../services/blogDelivery.service');   // ★ 결정 512 — 블로그 「받았어요」·포스팅일 기록·포스팅 제출 게이트
const { BLOG_PURCHASE_SLOT } = require('../utils/captureSlots');   // ★ 결정 512 — 블로그 「구매평 캡처」 칸(필수)

// ═══════════════════════════════════════════════════════════
// 한국 실명 판별 유틸리티
// ═══════════════════════════════════════════════════════════
const KOREAN_SURNAMES = new Set([
  '김','이','박','최','정','강','조','윤','장','임','한','오','서','신','권','황','안','송','류','전',
  '홍','고','문','양','손','배','백','허','유','남','노','하','곽','성','차','주','우','구','라','민',
  '진','엄','채','원','천','방','공','탁','봉','석','선','설','마','길','연','위','표','도','사','변',
  '추','염','기','반','피','왕','금','육','옥','현','제','맹','태','소','전','탁','국','어','경',
  '복','예','편','팽','모','장','여','나','범','평','승','심','단','감','상','두','온','점','습',
  '독고','남궁','사공','황보','제갈','선우'
]);

/**
 * 한국 실명 여부 판별
 * - 순수 한글 2~4글자
 * - 첫 글자(또는 첫 2글자)가 한국 성씨
 */
function _isKoreanRealName(str) {
  if (!str || typeof str !== 'string') return false;
  const s = str.trim();
  // 순수 한글만 허용 (2~4글자)
  if (!/^[가-힣]{2,4}$/.test(s)) return false;
  // 복성 체크 (2글자 성)
  if (s.length >= 3 && KOREAN_SURNAMES.has(s.slice(0, 2))) return true;
  // 단성 체크 (1글자 성)
  if (KOREAN_SURNAMES.has(s[0])) return true;
  return false;
}

// 인애드명 컬럼 감지 키워드
const INAD_COL_KEYWORDS = ['인애드', '인애드명', '인애드제출', '카톡', '카카오', '닉네임'];

// ★ FILLED_THRESHOLD: 이 수 이상 셀이 채워진 행은 절대 덮어쓰지 않음 (데이터 보호)
const FILLED_THRESHOLD = 4;

/** 행의 채워진 셀 수를 계산 (숫자 0은 빈 값으로 취급) */
function _countFilledCells(row) {
  return (row || []).filter(cell => {
    const val = String(cell || '').trim();
    return val !== '' && val !== '0';
  }).length;
}

// (시트 헤더 읽기 getCachedHeaders·헤더 캐시 — 리뷰제출 시트 직접 쓰기 전용 — 는 2026-10-23 제거 · 결정 274)

// POST /api/submit/debug-tabs · GET /diag-tabs · GET /slot-status(시트 시절 진단 3종) 은 2026-10-04 제거 — 결정 186 93번(화면 호출 0 · 9/2 이후 호출 0).

// GET /api/submit/get-inaed-list(구매양식 인애드명단 — 옛 구글시트를 무인증으로 읽음)과 전용 헬퍼(getCachedTabData·열 키워드)는 2026-10-05 제거 — 결정 186 107번.

// ═══════════════════════════════════════════════════════════
// 슬롯 매칭 API — 구매양식 제출 시 자동 행 매칭
//
// 규칙:
//   1순위: 로그인 이름 == 인애드명 정확 일치 → 위에서부터 빈 행
//   2순위: 일치 없으면 → "실명이 아닌" 인애드명 행 중 위에서부터 빈 행 (선착순)
// ═══════════════════════════════════════════════════════════
router.post('/find-slot', async (req, res, next) => {
  try {
    // ★ 슬롯 매칭 비활성화 — 항상 append 모드 (위에서부터 순서대로 기입)
    return res.json({ ok: true, mode: 'append', reason: 'slot_matching_disabled' });
  } catch (err) {
    logger.error(`[submit/find-slot] 오류: ${err.message}`);
    next(err);
  }
});

// ═══════════════════════════════════════════════════════════
// POST /api/submit/review — 리뷰 제출
//
// Phase 3 개선:
//   1. DB 즉시 업데이트 (is_submitted = TRUE · 무시트는 작업표 칸)
//   (2~4. 시트 동시 쓰기·실패 시 review_submit 큐·헤더 캐시 — 2026-10-23 제거 · 결정 274)
// ═══════════════════════════════════════════════════════════
function _dualReviewRequiredBody() {
  return { ok: false, retryable: false, code: 'dual_review_upload_required',
    error: '네이버·쿠팡 동시진행 작업은 구매처별 리뷰 제출 화면으로 내야 해요. 화면을 새로고침해주세요.' };
}
/* ═══ POST /api/submit/blog-delivered — (옛) 블로그체험단 「받았어요」 — 결정 521 로 판정에서 빠졌다. 구버전 화면 호환용으로만 남는다(기록은 남겨도 판정에 안 쓴다 · 항상 성공) ═══
   (아래는 결정 512 시절 설명 — 지금은 게이트 없음)
   블로거가 상품을 받은 날을 서버 시각으로 한 번만 남긴다(= 빠른 포스팅 추가금의 배송 완료일). 되돌리기·고치기·날짜 입력 없음(본문 날짜는 받지 않는다).
   · 리뷰어 본인 줄만(로그인 토큰 + 소유 확인 — 포스팅 제출과 같은 문) · 정지 리뷰어·마감된 작업은 막는다
   · 구매양식이 확정되지 않은 줄(409 blog_not_purchased) · 구간표 없는 줄(409 blog_no_fast_bonus) · 이미 포스팅한 줄(409 blog_already_posted)은 쓰기 0
   · 이미 눌렀으면 같은 시각을 돌려준다(already:true · 쓰기 0)
   · 작업표 「배송완료일」 칸은 표시용 — 실패해도 이 응답을 바꾸지 않는다(판정은 주문의 blog_delivered_at 만 읽는다) */
router.post('/blog-delivered', async (req, res, next) => {
  try {
    const { sheetId, tabName, rowIndex } = req.body || {};
    if (!sheetId || !tabName || !rowIndex) return res.status(400).json({ ok: false, error: '필수 파라미터 누락 (sheetId, tabName, rowIndex)' });
    const reviewerToken = req.headers['x-reviewer-token'];
    let reviewerSession = null;
    try { reviewerSession = reviewerToken ? verifyReviewerSession(reviewerToken) : null; }
    catch (_) { return res.status(401).json({ ok: false, code: 'REVIEWER_AUTH_INVALID', error: '리뷰어 로그인을 다시 확인해주세요.' }); }
    if (!reviewerSession) return res.status(401).json({ ok: false, code: 'REVIEWER_AUTH_REQUIRED', error: '리뷰어 로그인을 다시 확인해주세요.' });
    if (await assertReviewerActive(req, res, { ownerReviewerId: reviewerSession.ownerReviewerId })) return;
    const owns = await require('../services/reviewerTargetOwnership.service').ownsReviewerTarget({ session: reviewerSession, sheetId, tabName, rowIndex });
    if (!owns) return res.status(403).json({ ok: false, code: 'REVIEW_SUBMIT_TARGET_FORBIDDEN', error: '이 줄의 받았어요를 누를 권한이 없습니다.' });
    let isBlog = false;
    try { isBlog = isBlogKind(await workKindForTab({ sheetId, tabName })); } catch (_) { isBlog = false; }
    if (!isBlog) return res.status(409).json({ ok: false, code: 'blog_not_blog', reason: 'blog_not_blog', error: '블로그체험단에서만 쓰는 버튼이에요.' });
    try {
      const _rct = require('../services/reviewCompletionTransaction.service');
      if (await _rct.isWorkFinished(pool, { sheetId, tabName })) return res.status(409).json({ ok: false, retryable: false, code: 'REVIEW_TARGET_ARCHIVED', error: _rct.FINISHED_MSG });
    } catch (_) { /* 마감 조회 실패는 막지 않는다(포스팅 제출과 같은 fail-open) */ }

    const r = await blogDelivery.markDelivered(pool, { sheetId, tabName, rowIndex });
    if (!r.ok) return res.status(r.status).json({ ok: false, retryable: false, code: r.code, reason: r.code, error: r.error });
    const deliveredYmd = require('../utils/blogFastBonus').kstYmd(r.deliveredAt);
    // 표시용 작업표 칸(배송완료일) — 처음 눌렀을 때만 쓴다. 실패는 경고만(칸이 없는 옛 작업표 포함).
    if (!r.already && deliveredYmd) {
      try {
        const w = await require('../services/sheetlessStatus.service')
          .markSheetlessDeliveredDate({ sheetId, tabName, rowIndex, date: deliveredYmd, by: 'review-delivered' });
        if (w.handled && !w.ok) logger.warn(`[submit/blog-delivered] 작업표 배송완료일 기록 실패 tab=${tabName} row=${rowIndex} reason=${w.reason}`);
      } catch (e) { logger.warn(`[submit/blog-delivered] 작업표 배송완료일 기록 예외 tab=${tabName} row=${rowIndex}: ${e.message}`); }
    }
    return res.json({ ok: true, already: r.already === true, deliveredAt: new Date(r.deliveredAt).toISOString(), deliveredYmd });
  } catch (err) { next(err); }
});

router.post('/review', async (req, res, next) => {
  try {
    const { sheetId, gid, tabName, rowIndex, submitCol, value, phone8, memo, uploadBatchId } = req.body;

    if (!sheetId || !tabName || !rowIndex) {
      return res.json({ error: '필수 파라미터 누락 (sheetId, tabName, rowIndex)' });
    }
    let reviewerSession = null;
    const reviewerToken = req.headers['x-reviewer-token'];
    if (reviewerToken) {
      try { reviewerSession = verifyReviewerSession(reviewerToken); }
      catch (_) { return res.status(401).json({ ok: false, code: 'REVIEWER_AUTH_INVALID', error: '리뷰어 로그인을 다시 확인해주세요.' }); }
    } else {
      const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
      let internal = null;
      try { internal = bearer && jwt.verify(bearer[1], process.env.JWT_SECRET); } catch (_) {}
      if (!internal || !['master', 'admin', 'staff'].includes(internal.role)
          || ['reviewer_campaign', 'intranet'].includes(internal.via)) {
        return res.status(401).json({ ok: false, code: 'REVIEWER_AUTH_REQUIRED', error: '리뷰어 로그인을 다시 확인해주세요.' });
      }
    }
    // ★ 결정 450 — 정지(·탈퇴) 리뷰어의 리뷰 제출은 로그인표가 아직 유효해도 받지 않는다(직원 JWT 대행 경로는 reviewerSession 이 없어 해당 없음).
    if (reviewerSession && await assertReviewerActive(req, res, { ownerReviewerId: reviewerSession.ownerReviewerId })) return;
    /* ★ 결정 338 — 동시진행 묶음 주문 행은 구매처·역할 메타데이터가 있는 전용 업로드 완료만 받는다.
       옛 완료(메타데이터 없음)는 고정 코드로 거부(쓰기 0). 판정 = dualChannelReview.bundleTargetForRow 단일 출처.
       조회 실패는 여기서 막지 않는다(일반 리뷰 응답 불변) — 완료 트랜잭션 안에서 같은 판정을 다시 한다. */
    try {
      if (await require('../services/dualChannelReview.service').bundleTargetForRow(pool, { sheetId, tabName, rowIndex })) {
        return res.status(409).json(_dualReviewRequiredBody());
      }
    } catch (dualErr) {
      if (dualErr && dualErr.code === 'order_target_ambiguous') return res.status(409).json(_dualReviewRequiredBody());
      logger.warn(`[submit/review] 동시진행 행 판정 실패(완료 트랜잭션에서 재확인): ${dualErr && dualErr.message}`);
    }
    if (reviewerSession) {
      const ownsTarget = await require('../services/reviewerTargetOwnership.service').ownsReviewerTarget({
        session: reviewerSession, sheetId, tabName, rowIndex,
      });
      if (!ownsTarget) {
        return res.status(403).json({ ok: false, code: 'REVIEW_SUBMIT_TARGET_FORBIDDEN', error: '이 구매양식의 리뷰를 제출할 권한이 없습니다.' });
      }
      // ★ 결정 256: 🏁 마감된 작업은 리뷰어 본인 제출을 받지 않는다(최종 방어는 lockTarget — 여기는 이른 안내).
      //   조회 실패는 fail-open(여기서 막지 않는다) — lockTarget 이 트랜잭션 안에서 다시 본다.
      try {
        const _rct = require('../services/reviewCompletionTransaction.service');
        if (await _rct.isWorkFinished(pool, { sheetId, tabName })) {
          return res.status(409).json({ ok: false, retryable: false, code: 'REVIEW_TARGET_ARCHIVED', error: _rct.FINISHED_MSG });
        }
      } catch (_) { /* fail-open */ }
    }

    /* ★★ 결정 511 — 포토사진 분배: 업체 사진이 아직 안 와서 「사진 준비 중」인 줄은 리뷰 제출을 받지 않는다(리뷰어 본인 제출만 —
       직원 대행 제출은 막다른 길이 없게 통과). 기한이 지났거나(텍스트 자율리뷰로 전환) 사진이 없는 공고·스위치 꺼짐·판정 실패 = 종전 그대로(통과). */
    if (reviewerSession) {
      const _pb = await require('../services/photoBundle.service').submitBlock(pool, { sheetId, tabName, rowIndex });
      if (_pb.blocked) return res.status(409).json({ ok: false, retryable: true, code: 'photo_waiting', error: _pb.error });
    }

    const closedReminder = await require('../services/reviewReminder.service')
      .closedStateForTarget({ sheetId, tabName, rowIndex });
    if (closedReminder) {
      return res.status(409).json({
        ok: false,
        code: 'REVIEW_CLOSED_NO_REVIEW',
        error: '최종 제출기한이 지나 미작성으로 종결된 작업입니다.',
      });
    }

    /* ★★ 결정 415 — 리뷰제출 칸에 쓰는 제출 시각은 **서버가 KST 로 정한다**(결정 248 구매일자와 같은 규율).
       화면이 보내는 `value`(리뷰어 휴대폰 시계로 만든 `M/D HH:MM`)는 칸에 쓰지 않는다 — 시계·시간대가 틀린 기기는
       다른 날짜·시각을 찍었다. 필드는 계속 받는다(옛 화면·새 화면 모두 그대로 보낸다 · 새 화면+옛 서버도 시각이 남게).
       값은 완료 트랜잭션 안에서 결정 375 의 식 한 벌(`sheetlessStatus.submitTimeValue` = SUBMIT_TIME_SQL)로 만든다 —
       같은 트랜잭션의 completed_at·updated_at 과 같은 순간이다. 부분 제출(칸을 쓰지 않음)이면 빈 값. */
    let submitValue = '';

    // ★ 체험단 종류 — memo 열 우선순위와 무시트 기록 대상이 갈린다.
    //   조회 실패·미등록 탭은 null → `isBlogKind(null)=false` = 리뷰체험단 경로(종전 동작).
    let _isBlog = false;
    try { _isBlog = isBlogKind(await workKindForTab({ sheetId, tabName })); } catch (_) { _isBlog = false; }

    /* ★★ 블로그체험단의 결과물은 포스팅URL 하나다(사용자 확정: "URL 제출 = 리뷰제출 완료").
       그 값이 곧 제출물이므로 **서버가 최종 방어**한다 — 화면만 막으면 낡은 화면·직접 호출로
       결과물 없는 제출이 완료로 찍히고, 그 행은 리뷰어에겐 "제출완료"인데 실제로는 아무것도 없다.
       ★ 리뷰체험단(기본·판정 불가 포함)은 memo 가 **종전대로 선택** — 여기서 필수화하면
         기존 제출이 전부 막힌다(무회귀 선). 판정은 `utils/blogPostUrl` 단일 출처. */
    if (_isBlog && !isPostUrl(memo)) {
      return res.json({ error: POST_URL_HINT, code: 'post_url_required' });
    }

    /* ★★ 결정 521(사용자 확정 2026-12-22) — 「받았어요」 단계가 없다: 구간표가 있어도 블로거는 언제든 포스팅을 낸다(409 blog_delivery_required 폐지).
       추가금은 입금 판정(payment.service.blogPayoutOf)이 구매 날짜 기준으로 정한다. 직원 토큰 제출(reviewerSession 없음)은 **블로그 게시물의 실제 등록 일시**(본문 `postedAt`)가 필요하다 —
       구간표가 있는 줄은 필수 · 쓰기 전에 거절(첨부는 다시 올리지 않아도 된다). 블로거 본인 제출은 서버 시각을 완료 트랜잭션에서 한 번 새긴다(본문 값은 읽지 않는다). */
    let _staffPostedAt = null;
    if (_isBlog && !reviewerSession) {
      try {
        const _rp = await blogDelivery.resolveStaffPostedAt(pool, { sheetId, tabName, rowIndex }, req.body && req.body.postedAt);
        if (!_rp.ok) return res.status(400).json({ ok: false, retryable: false, code: _rp.error, reason: _rp.error, error: _rp.message });
        _staffPostedAt = _rp.postedAt;
      } catch (gateErr) {
        logger.warn(`[submit/review] blog 포스팅 일시 확인 실패(제출 보류): ${gateErr.message}`);
        return res.status(503).json({ ok: false, retryable: true, code: 'blog_posted_check_failed', error: blogDelivery.MSG.checkFailed });
      }
    }

    /* ★★ 127(사용자 확정 2026-08-19): 블로그 결과물 = **리뷰 캡처 + 포스팅결과URL 둘 다**.
       — M4-2 의 "포스팅URL만 제출 = 완료(캡처 0장 허용)" 확정을 사용자가 뒤집었다.
       업로드(/api/image/review-upload)가 이 호출보다 먼저라 원장(review_submissions)·대표
       이미지(review_index.review_file_id)에 캡처 흔적이 있어야 한다. 화면만 막으면 낡은
       화면·직접 호출이 우회하므로 서버가 최종 방어한다.
       ★ 조회 실패는 fail-open(warn) — 검사 인프라 장애로 정상 제출을 막는 쪽이 더 나쁘다. */
    if (_isBlog) {
      try {
        const { rows: capRows } = await pool.query(
          `SELECT 1 FROM review_submissions
            WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3
              AND COALESCE(slot_key, '') <> 'trashed'
              AND COALESCE(slot_key, '') <> $4   -- 결정 512: 구매평 캡처만 올린 것은 「포스팅 캡처」로 세지 않는다
            LIMIT 1`, [sheetId, tabName, rowIndex, BLOG_PURCHASE_SLOT.key]);
        let hasCapture = capRows.length > 0;
        if (!hasCapture) {
          const { rows: fRows } = await pool.query(
            `SELECT 1 FROM review_index
              WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3
                AND COALESCE(review_file_id, '') <> '' LIMIT 1`, [sheetId, tabName, rowIndex]);
          hasCapture = fRows.length > 0;
        }
        if (!hasCapture) {
          return res.json({ error: '블로그체험단은 리뷰 캡처와 포스팅URL을 함께 제출해야 해요. 캡처를 먼저 첨부해주세요.', code: 'capture_required' });
        }
        /* ★★ 결정 512 — 구매평 캡처(필수 칸). 이미 제출 완료한 줄의 보완 제출은 다시 요구하지 않는다(옛 제출·URL 고침). 조회 결과가 비면 막지 않는다(fail-open — 위 포스팅 캡처 확인과 같다). */
        const { rows: buyRows } = await pool.query(
          `SELECT EXISTS (SELECT 1 FROM review_submissions
                           WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3 AND slot_key = $4) AS "hasBuy",
                  COALESCE((SELECT is_submitted FROM review_index
                             WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3 LIMIT 1), FALSE) AS "done"`,
          [sheetId, tabName, rowIndex, BLOG_PURCHASE_SLOT.key]);
        if (buyRows[0] && buyRows[0].hasBuy !== true && buyRows[0].done !== true) {
          return res.json({ error: '블로그체험단은 포스팅 캡처·구매평 캡처·포스팅URL을 함께 제출해야 해요. 「구매평 캡처」 칸에 구매평 화면을 첨부해주세요.', code: 'blog_purchase_review_required' });
        }
      } catch (capErr) {
        logger.warn(`[submit/review] blog 캡처 확인 실패(fail-open): ${capErr.message}`);
      }
    }
    // 127 ⑤: 포스팅제출일 = 제출 시각을 시스템이 자동 기록(KST 날짜, 사본 금지 — kstTodayStr 재사용)
    //   ★★ 사용자 확정 2026-12-22 — 직원 대행 제출이면 블로그 게시물의 실제 등록일(_staffPostedAt · 추가금 판정과 같은 값). 없으면 종전처럼 오늘.
    const _postDate = _isBlog ? require('../services/campaignState.service').kstTodayStr(_staffPostedAt instanceof Date ? _staffPostedAt : new Date()) : '';

    // ── Step 1: 완료 판정 + DB 업데이트 ──
    //   다중 캡처 슬롯 탭(예: 리뷰+현금영수증)은 "필요 슬롯 전부 제출"되어야 완료.
    //   업로드(/api/image/review-upload)가 submitReview보다 먼저 실행되어 원장
    //   (review_submissions.slot_key)이 이미 채워져 있다는 전제(프론트 보장).
    //   단일 슬롯(기존 탭, capture_slots NULL) = fast-path로 기존 동작 그대로.
    let dbUpdated = false;     // is_submitted=TRUE 로 전이/유지되었는지
    let complete = true;       // 모든 필요 슬롯 충족 여부
    let missingSlots = [];
    let completionHistoryError = null;
    let completionClient = null;
    let sheetlessSubmission = false;
    try {
      // 탭의 필요 슬롯 + 현재 행의 is_submitted 조회
      const { rows: ctxRows } = await pool.query(
        `SELECT tc.capture_slots AS capture_slots, tc.income_type AS income_type, ri.is_submitted AS is_submitted
           FROM review_index ri
           LEFT JOIN tab_configs tc
             ON tc.sheet_id = ri.sheet_id AND tc.tab_name = ri.tab_name
          WHERE ri.sheet_id = $1 AND ri.tab_name = $2 AND ri.row_index = $3
          LIMIT 1`,
        [sheetId, tabName, rowIndex]
      );
      let wasSubmitted = ctxRows[0]?.is_submitted === true;
      // ★ 087 2차: 슬롯 파생은 리뷰타입까지 봐야 한다 — 넷 중 하나만 빠지면
      //   "슬롯은 2개인데 1장에 완료"(또는 그 반대)가 되어 제출이 깨진다.
      /* ★ 결정 511 — 첨부기한이 지나 「텍스트 자율리뷰」로 전환된 줄은 완료 판정도 텍스트 기준(판정은 resolveReviewType 한 곳 · 읽기 실패 = 전환 안 함). */
      let _photoFb = false;
      try { _photoFb = await require('../services/photoBundle.service').isTextFallback(pool, { sheetId, tabName, rowIndex: Number(rowIndex) }); } catch (_) { _photoFb = false; }
      const _rt = require('../utils/reviewType').resolveReviewType({ campaignType: await reviewTypeForTab({ sheetId, tabName }), photoFallback: _photoFb });
      const _cashContext = require('../services/cashReceiptContext.service');
      const _crByRow = await _cashContext.cashReceiptRequirementsForRows([
        { sheetId, tabName, rowIndex: Number(rowIndex) },
      ]);
      let _crRequired = _crByRow.values().next().value;
      // 주문/신청 provenance가 없는 구형 행만 기존 탭 단위 판정으로 닫는다.
      if (_crRequired == null) {
        _crRequired = await _cashContext.cashReceiptRequiredForTab({ sheetId, tabName });
      }
      const required = requiredSlotKeys(ctxRows[0]?.capture_slots, ctxRows[0]?.income_type, _rt, _crRequired === true);
      const requiresReviewHistory = required.includes('review');
      // ★★ 슬롯 모드 판정은 required 개수가 아니라 **화면 슬롯(effectiveCaptureSlots)** 기준.
      //   현금영수증 슬롯이 선택(required:false)이 되면서 현영 탭도 required=['review'] 하나가 됐는데,
      //   그걸 근거로 fast-path를 타면 **영수증만 올리고 제출해도 완료**가 된다(리뷰 캡처 0장).
      //   슬롯 UI가 뜨는 탭은 원장 대조를 거쳐 "필수 슬롯 ⊆ 제출 슬롯"을 확인해야 한다.
      const _effSlots = effectiveCaptureSlots(
        ctxRows[0]?.capture_slots, ctxRows[0]?.income_type, _rt, _crRequired === true);
      const isMultiSlot = Array.isArray(_effSlots) && _effSlots.length > 1;
      let reviewIndexMarkedWithHistory = false;

      /* ★★ 블로그체험단은 슬롯 대조를 하지 않는다 — 완료 조건이 위에서 검증한 포스팅URL 이다.
         현영을 겸한 blog 탭은 화면 슬롯이 2개가 되는데(리뷰+현금영수증), 그대로 두면
         `required=['review']` 를 원장에서 못 찾아 **영영 미완료**가 된다(블로그는 리뷰 캡처가 없다).
         ★ 이 완화는 blog 탭에만 — 리뷰체험단의 "필수 슬롯 ⊆ 제출 슬롯" 대조는 그대로다. */
      if (isMultiSlot && !_isBlog) {
        // 원장에서 이 행의 제출된 distinct 슬롯 조회
        const { rows: slotRows } = await pool.query(
          `SELECT DISTINCT slot_key FROM review_submissions
            WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3`,
          [sheetId, tabName, rowIndex]
        );
        const covered = new Set(slotRows.map(r => r.slot_key));
        missingSlots = required.filter(k => !covered.has(k));
        complete = missingSlots.length === 0;
      }

      if (complete) {
        completionClient = await pool.connect();
        await completionClient.query('BEGIN');
        // ★ 결정 338 — 동시진행 묶음 행 재확인(잠금 없는 읽기 · lockTarget 의 lifecycle 선점보다 앞서도 잠금 순서 불변).
        if (await require('../services/dualChannelReview.service').bundleTargetForRow(completionClient, { sheetId, tabName, rowIndex })) {
          throw Object.assign(new Error(_dualReviewRequiredBody().error), { code: 'dual_review_upload_required' });
        }
        const lockedIndex=await require('../services/reviewCompletionTransaction.service').lockTarget(completionClient,{sheetId,tabName,rowIndex,reviewerSession});
        wasSubmitted=lockedIndex.is_submitted===true;
        if(isMultiSlot && !_isBlog) {
          const slots=await completionClient.query('SELECT DISTINCT slot_key FROM review_submissions WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3',[sheetId,tabName,rowIndex]);
          if(required.some(k=>!slots.rows.some(r=>r.slot_key===k))) throw Object.assign(new Error('첨부 구성이 변경되었습니다.'),{code:'REVIEW_TARGET_CHANGED'});
        }
        // Cell, attachment completion and both flags commit together. Uploads remain
        // staged on failure so the reviewer can retry without uploading again.
        try {
          // 결정 415: 시각은 서버 KST — 만들지 못하면 기본값('제출')으로 접지 않고 실패(결정 375 ③ · 재시도 안내).
          submitValue = await require('../services/sheetlessStatus.service').submitTimeValue(completionClient);
          if (!submitValue) throw new Error('submit_time_unavailable');
          const st = await require('../services/sheetlessStatus.service')
            .markStatusCell({ sheetId, tabName, rowIndex, kind: 'submit', value: submitValue, by: 'review-submit', client: completionClient });
          if(st.handled && !st.ok) throw new Error(st.reason||'write_failed');
          sheetlessSubmission = st.handled === true;
        } catch(e) { e.code='REVIEW_BOARD_WRITE_FAILED'; throw e; }
        // Required blog URL and completion must commit together on sheetless boards.
        // Ordinary review memos remain optional; sheet-backed tabs keep their sync path.
        if (_isBlog) {
          try {
            const mm = await require('../services/sheetlessStatus.service')
              .markSheetlessMemo({ sheetId, tabName, rowIndex, memo, blog: _isBlog, by: 'review-submit', client: completionClient });
            if ((mm.handled && !mm.ok) || (sheetlessSubmission && !mm.handled)) {
              throw new Error(mm.reason || 'required_post_url_not_saved');
            }
          } catch (e) { e.code='REVIEW_POST_URL_WRITE_FAILED'; throw e; }
        }
        // 이번 제출 요청이 실제로 업로드한 리뷰 묶음만 상태 확정보다 먼저 완료 이력으로 고정한다.
        // 이 기록이 실패하면 중복 차단 근거가 사라지므로 제출 성공으로 응답하지 않는다.
        try {
          if (!requiresReviewHistory) {
            // 구매확정·영수증 전용 작업은 리뷰 캡처 이력이 없으므로 완료 이력을 만들지 않는다.
          } else if (uploadBatchId) {
            const completedBatch = await completionClient.query(
              `WITH locked_row AS (
                 SELECT review_file_id
                   FROM review_index
                  WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3
                  FOR UPDATE
               ), current_batch AS (
                 SELECT 1
                   FROM locked_row lr
                   JOIN review_submissions s ON s.file_id = lr.review_file_id
                  WHERE s.sheet_id = $1 AND s.tab_name = $2 AND s.row_index = $3
                    AND COALESCE(s.slot_key, 'review') = 'review'
                    AND s.upload_batch_id = $4::uuid
                  LIMIT 1
               ), completed_batch AS (
                 UPDATE review_submissions s
                    SET completed_at = COALESCE(s.completed_at, NOW())
                  WHERE s.sheet_id = $1 AND s.tab_name = $2 AND s.row_index = $3
                    AND COALESCE(s.slot_key, 'review') = 'review'
                    AND s.upload_batch_id = $4::uuid
                    AND EXISTS (SELECT 1 FROM current_batch)
                  RETURNING 1
               ), marked AS (
                 UPDATE review_index ri
                    SET is_submitted = TRUE, built_at = NOW()
                  WHERE ri.sheet_id = $1 AND ri.tab_name = $2 AND ri.row_index = $3
                    AND EXISTS (SELECT 1 FROM completed_batch)
                  RETURNING 1
               )
               SELECT (SELECT COUNT(*)::int FROM completed_batch) AS completed_count,
                      (SELECT COUNT(*)::int FROM marked) AS marked_count`,
              [sheetId, tabName, rowIndex, uploadBatchId]
            );
            if (!completedBatch.rows[0]?.completed_count || !completedBatch.rows[0]?.marked_count) {
              throw new Error('현재 리뷰 캡처와 일치하는 업로드 묶음을 찾을 수 없습니다.');
            }
            reviewIndexMarkedWithHistory = true;
          } else {
            // 보완 제출에서는 리뷰 파일을 이번 요청에 다시 올리지 않는다. 현재 대표 리뷰 파일이
            // 속한 묶음을 확정한다. 새 슬롯 추가로 재오픈된 행은 이 묶음이 이미 완료 상태일 수
            // 있으므로 completed_at 여부와 무관하게 현재 대표를 인정한다. 배치 컬럼 도입 전에 올린
            // 대표 파일은 그 파일 한 건만 처리해, 이전에 교체된 낡은 파일까지 편입하지 않는다.
            const completedPendingBatch = await completionClient.query(
              `WITH locked_row AS (
                 SELECT review_file_id
                   FROM review_index
                  WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3
                  FOR UPDATE
               ), current_review AS (
                 SELECT s2.upload_batch_id, s2.file_id
                   FROM review_submissions s2
                   JOIN locked_row lr ON lr.review_file_id = s2.file_id
                  WHERE s2.sheet_id = $1 AND s2.tab_name = $2 AND s2.row_index = $3
                    AND COALESCE(s2.slot_key, 'review') = 'review'
                  LIMIT 1
               ), completed_batch AS (
                 UPDATE review_submissions s
                    SET completed_at = COALESCE(s.completed_at, NOW())
                   FROM current_review cr
                  WHERE s.sheet_id = $1 AND s.tab_name = $2 AND s.row_index = $3
                    AND COALESCE(s.slot_key, 'review') = 'review'
                    AND (
                      (cr.upload_batch_id IS NOT NULL AND s.upload_batch_id = cr.upload_batch_id)
                      OR (cr.upload_batch_id IS NULL AND s.upload_batch_id IS NULL AND s.file_id = cr.file_id)
                    )
                  RETURNING 1
               ), marked AS (
                 UPDATE review_index ri
                    SET is_submitted = TRUE, built_at = NOW()
                  WHERE ri.sheet_id = $1 AND ri.tab_name = $2 AND ri.row_index = $3
                    AND EXISTS (SELECT 1 FROM completed_batch)
                  RETURNING 1
               )
               SELECT (SELECT COUNT(*)::int FROM completed_batch) AS completed_count,
                      (SELECT COUNT(*)::int FROM marked) AS marked_count`,
              [sheetId, tabName, rowIndex]
            );
            if (!completedPendingBatch.rows[0]?.completed_count && !wasSubmitted) {
              throw new Error('리뷰 업로드 묶음 정보가 없습니다. 화면을 새로고침한 뒤 다시 제출해주세요.');
            }
            reviewIndexMarkedWithHistory = !!completedPendingBatch.rows[0]?.marked_count;
          }
        } catch (batchErr) {
          batchErr.code = 'REVIEW_COMPLETION_HISTORY_FAILED';
          throw batchErr;
        }

        // 완료 → is_submitted=TRUE (멱등). 이미 TRUE여도 안전.
        const result = reviewIndexMarkedWithHistory
          ? { rowCount: 1 }
          : await completionClient.query(
            `UPDATE review_index SET is_submitted = TRUE, built_at = NOW()
             WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3`,
            [sheetId, tabName, rowIndex]
          );
        // 제출 상태의 진실원본은 작업보드 참여자 행이다. 시트 기반 탭도 같은 상태를
        // 함께 확정해야 리뷰어 화면이 인덱스 재생성 시점에 따라 되돌아가지 않는다.
        await completionClient.query(
          `UPDATE campaign_participants SET is_submitted = TRUE, updated_at = NOW()
           WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3 AND deleted_at IS NULL`,
          [sheetId, tabName, rowIndex]
        );
        dbUpdated = result.rowCount > 0;
        if (!dbUpdated) throw Object.assign(new Error('제출 대상이 변경되었습니다.'),{code:'REVIEW_TARGET_CHANGED'});
        /* ★ 결정 512 — 포스팅한 날을 완료와 **같은 트랜잭션**에서 서버 시각으로 새긴다(처음 한 번만 · 재제출은 처음 값을 지킨다).
             작업표 포스팅제출일 칸(표시용 · 재제출 때 갱신)과 별개 — 입금 판정은 이 값만 읽는다. */
        if (_isBlog) await blogDelivery.stampPostedInTx(completionClient, { sheetId, tabName, rowIndex }, { byStaff: !reviewerSession, postedAt: _staffPostedAt });   // 결정 521 — 직원 대행이면 실제 등록 일시(없으면 서버 시각) · 블로거 본인은 서버 시각
        // Sheet-backed cells can lag behind this transaction. Bind web completion
        // to the current participation token; never infer it from old boolean flags.
        await completionClient.query(
          `UPDATE reviewer_participations p SET review_obligation_status='fulfilled',
             review_evidence=p.review_evidence||jsonb_build_object('web_submission',cp.review_participation_id),
             record_version=p.record_version+1,updated_at=now()
           FROM campaign_participants cp
           WHERE cp.sheet_id=$1 AND cp.tab_name=$2 AND cp.seq=$3 AND cp.active=TRUE AND cp.deleted_at IS NULL
             AND cp.is_submitted=TRUE AND p.campaign_participant_id=cp.id AND p.lifecycle_status='active'
             AND p.index_snapshot->>'_review_participation_id'=cp.review_participation_id::text
             AND p.review_obligation_status<>'closed_no_review'`,
          [sheetId,tabName,rowIndex]
        );
        await completionClient.query('COMMIT');
        completionClient.release(); completionClient=null;

        /* ★ 결정 434(PR #1897 리뷰 ①) — 영수증리뷰 「리뷰 냄」은 위 완료 트랜잭션 안에서 이미 새겼다(무시트 「리뷰제출」 칸 기록 실행부
             `sheetlessStatus.markStatusCell` → `receiptPool.markReceiptReviewedInTx` — 담당자 완료 길과 같은 단일 출처). 커밋 뒤 따로 쓰지 않는다. */

        // Optional review memo failure does not undo completion. Required blog URL
        // was already saved inside the transaction; never write it a second time here.
        if (!_isBlog) try {
          const mm = await require('../services/sheetlessStatus.service')
            .markSheetlessMemo({ sheetId, tabName, rowIndex, memo, blog: _isBlog, by: 'review-submit' });
          if (mm.handled && !mm.ok) {
            logger.warn(`[submit] 무시트 memo 기록 실패 tab=${tabName} row=${rowIndex} reason=${mm.reason}`);
          }
        } catch (e) {
          logger.warn(`[submit] 무시트 memo 기록 예외 tab=${tabName} row=${rowIndex}: ${e.message}`);
        }

        /* ★ 127: 포스팅제출일(blog) — 같은 규율로 작업표 칸에 자동 기록(재제출 = 최신 제출일 갱신). */
        if (_isBlog && _postDate) {
          try {
            const pd = await require('../services/sheetlessStatus.service')
              .markSheetlessPostDate({ sheetId, tabName, rowIndex, date: _postDate, by: 'review-submit' });
            if (pd.handled && !pd.ok) {
              logger.warn(`[submit] 무시트 포스팅제출일 기록 실패 tab=${tabName} row=${rowIndex} reason=${pd.reason}`);
            }
          } catch (e) {
            logger.warn(`[submit] 무시트 포스팅제출일 기록 예외 tab=${tabName} row=${rowIndex}: ${e.message}`);
          }
        }

        // index_master 카운트: FALSE→TRUE 전이일 때만 증가 (보완 제출 중복 방지)
        if (dbUpdated && !wasSubmitted) {
          try {
            await pool.query(
              `UPDATE index_master
               SET submitted_count = submitted_count + 1
               WHERE sheet_id = $1 AND tab_name = $2
                 AND submitted_count < row_count`,
              [sheetId, tabName]
            );
          } catch (_) { /* 대시보드 카운트 보조 — 실패해도 무시 */ }
        }
      } else {
        // 부분 제출 → is_submitted 유지(FALSE), 타임스탬프만 갱신해 행 재오픈 상태 유지
        await pool.query(
          `UPDATE review_index SET built_at = NOW()
           WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3`,
          [sheetId, tabName, rowIndex]
        );
        logger.info(`[submit/review] 부분 제출 — 미충족 슬롯: ${missingSlots.join(', ')} (row=${rowIndex})`);
      }
    } catch (dbErr) {
      if(completionClient) {
        try { await completionClient.query('ROLLBACK'); } catch(_) {}
        completionClient.release(); completionClient=null;
      }
      dbUpdated=false;
      completionHistoryError = dbErr;
      logger.warn(`[submit/review] DB 업데이트 실패: ${dbErr.message}`);
    }

    if (completionHistoryError) {
      const terminal=['REVIEW_CLOSED_NO_REVIEW','REVIEW_TARGET_ARCHIVED','REVIEW_TARGET_CHANGED','REVIEW_SUBMIT_TARGET_FORBIDDEN','REVIEW_LEGACY_RESOLUTION_PENDING','dual_review_upload_required'].includes(completionHistoryError.code);
      if(terminal) return res.status(completionHistoryError.code==='REVIEW_SUBMIT_TARGET_FORBIDDEN'?403:409).json({
        ok:false,retryable:false,code:completionHistoryError.code,error:completionHistoryError.message});
      return res.status(503).json({
        ok: false, retryable: true,
        code: completionHistoryError.code==='REVIEW_COMPLETION_HISTORY_FAILED' ? 'review_completion_history_failed' : (completionHistoryError.code||'REVIEW_COMPLETION_WRITE_FAILED'),
        error: completionHistoryError.code==='REVIEW_POST_URL_WRITE_FAILED'
          ? '포스팅 URL을 저장하지 못해 제출을 완료하지 않았습니다. URL을 확인한 뒤 다시 제출해 주세요. 첨부 파일은 다시 올리지 않아도 됩니다.'
          : '제출 완료를 저장하지 못했습니다. 첨부 파일을 다시 올리지 말고 제출을 다시 시도해 주세요.',
      });
    }

    // ── ★ Step 2: 즉시 응답 반환 (DB 저장 완료 = 제출 성공) ──
    // Sheets 쓰기는 백그라운드에서 처리 → 사용자 대기 제거
    emitReviewSubmit({
      tabName,
      sheetId,
      reviewer: req.body.reviewerName || '',
      rowIndex,
      dbUpdated,
      sheetsWritten: false,
    });

    res.json({
      ok: true,
      submitted: submitValue,
      complete,                  // 모든 필요 슬롯 충족 여부 (다중 슬롯 탭)
      missingSlots,              // 아직 미제출인 슬롯 key 목록
      dbUpdated,
      sheetsWritten: false,  // 시트에는 쓰지 않는다(결정 274)
      queued: true,          // 응답 모양 호환용(화면이 읽을 수 있어 그대로 둔다 — 시트 큐는 결정 274 로 없음)
    });

    // ── ★ Step 3: 응답 뒤 배경 작업 — 무시트 탭 장부 재생성만 ──
    /* ★★ 결정 274 — **어느 탭이든 구글시트에 쓰지 않는다.** 종전엔 시트 기반 탭이면 여기서 리뷰제출 칸·비고·포스팅제출일을
       시트에 직접 쓰고(writeSheet), 실패하면 review_submit 큐에 넣었다. 시트 쓰기 실행부를 지웠고 남은 시트 탭은
       작업보드가 원본이라(사용자 결정 2026-10-23) 제출 표시는 위 Step 1 의 DB 기록(review_index · 무시트는 작업표 칸)으로 끝난다.
       무시트 탭 완료 제출의 장부 재생성은 종전 그대로 둔다. */
    setImmediate(async () => {
      // ★ 결정 516 — 받은 사진을 썼는지 확인(응답은 이미 나갔다 · 타이머 뒤 백그라운드 · 대상이 아니면 아무 일도 안 한다 · 실패해도 제출은 그대로)
      try { require('../services/photoUseCheck.service').kick({ sheetId, tabName, rowIndex: Number(rowIndex) }); } catch (_) { /* 제출은 끝났다 */ }
      /* ★★ 결정 522 — 블로그 포스팅 자동 점검(응답은 이미 나갔다 · 제출은 절대 막지 않는다 · 점검이 던지거나 못 읽어도 제출은 그대로).
           블로거 본인 제출 = 'blogger' · 직원 토큰 대행 제출 = 'staff_submit'. 가이드가 없는 공고는 서비스가 아무것도 하지 않는다(점검 줄 0 = 종전 그대로). */
      try {
        if (_isBlog && complete) {
          require('../services/blogPostCheck.service').kick({
            sheetId, tabName, rowIndex: Number(rowIndex), postUrl: require('../utils/blogPostUrl').normalizePostUrl(memo),
            source: reviewerSession ? 'blogger' : 'staff_submit', by: reviewerSession ? '' : String((req.admin && req.admin.name) || 'staff'),
          });
        }
      } catch (_) { /* 제출은 끝났다 */ }
      try {
        if (complete && sheetlessSubmission) {
          try { await require('../services/sheetlessLedger.service').rebuildLedgers({sheetId,tabName,by:'review-submit'}); }
          catch(e) { logger.warn(`[submit/review:bg] 작업보드 저장 완료, 장부 재생성 지연: ${e.message}`); }
        }
      } catch (_) { /* 배경 작업 실패가 제출을 바꾸지 않는다 */ }
    });

  } catch (err) {
    next(err);
  }
});

// (GET /api/submit/debug-headers — 인증 없이 시트 한 줄을 읽던 진단) 은 2026-10-04 제거 — 화면 호출 0 · 9/2 이후 호출 0 · 개인정보가 새는 입구(결정 186 92번).

// ═══════════════════════════════════════════════════════════
// POST /api/submit/order — 구매양식 제출
//
// Phase 5 개선: 슬롯 매칭 시스템
//   1. DB 즉시 저장 (order_submissions)
//   2. 슬롯 매칭: rowNumber 있으면 writeSheet (기존 행 덮어쓰기)
//      없으면 appendSheet (기존 동작 유지)
//   3. Sheets 실패 시 → sync_queue에 등록
//   4. 중복 검사 DB 전용 (Phase 4와 동일)
// ═══════════════════════════════════════════════════════════
/** 참여형 홀드 문맥(단일 출처, 063): phone8 = 명의(b.holdPhone8) 우선 → loginPhone8(소유자) 폴백.
 *  신원게이트 owner 폴백·옵션 서버권위·orderLedger 확정 문맥이 전부 이 값을 공유한다(레드 #4 — 인라인 중복 드리프트 봉인).
 *  타계정 제출은 holdPhone8=명의 p8(campaign.html h.phone8), loginPhone8=소유자 p8 — 역할 분리 계약. */
function _campaignHoldCtx(b, loginPhone8) {
  if (!(b && b.campaignId && b.campaignApplicationId && b.holdToken)) return null;
  return {
    applicationId: parseInt(b.campaignApplicationId, 10) || 0,
    campaignId: String(b.campaignId),
    phone8: String(b.holdPhone8 || loginPhone8 || '').replace(/\D/g, '').slice(-8), // 힌트(폴백 유지)
    holdToken: String(b.holdToken).trim(),
    optionKey: undefined,   // _authoritativeHold 가 채움(옵션 서버권위 쿼리 흡수)
  };
}

/** ★ 방어 D9: 클라 holdPhone8 은 "힌트"일 뿐 — 명의는 hold_token 으로 서버가 확정한다.
 *  홀드 확정(confirmHoldInTx)·provenance 링크는 전부 ca.phone8 일치를 요구하므로, 캐시된 구버전 프론트나
 *  2단계 회귀로 holdPhone8 이 어긋나면 확정도 링크도 실패 → 스윕의 late 백필(campaign_application_id 기반)도
 *  불가 → "결제했는데 관제에 흔적 0"인 고아 주문이 된다. hold_token(추측불가 24B)+id+campaign_id 일치가 인증이다.
 *  같은 왕복에서 option_key 도 가져와 아래 옵션 서버권위 쿼리를 대체(왕복 순증 0). fail-open.
 *  ★ 결정 571 — 조회가 **DB 때문에** 실패하면 ctx.lookupFailed = true(「행 없음·불일치」와 구분). 구매양식(/order)만 이 표지를 보고
 *    503 으로 닫는다. 다른 호출부는 종전대로(verified 아님 → 각자의 403). */
async function _authoritativeHold(ctx) {
  if (!ctx || !ctx.applicationId || !ctx.holdToken) return ctx;
  try {
    const { rows } = await pool.query(
      `SELECT ca.phone8, ca.option_key, ca.owner_phone8, ca.owner_reviewer_id, ca.blog_url, ca.status,
              ca.order_submission_id, ca.late_order_id, ca.applied_at,
              to_char(ca.purchase_date, 'YYYY-MM-DD') AS purchase_date,
              ca.purchase_qty, ca.qty_tier_amount, ca.qna_slot_id, ca.booking_slot_id, ca.receipt_pool_id,
              co.unit_kind AS unit_kind,
              co.product_name AS product_name,
              (so.id IS NOT NULL) AS sub_alive,
              (lo.id IS NOT NULL) AS late_alive,
              so.mirror_status AS sub_mirror_status,
              lo.mirror_status AS late_mirror_status,
              to_jsonb(rc) AS dual_campaign_probe
         FROM campaign_applications ca
         LEFT JOIN recruit_campaigns rc ON rc.id = ca.campaign_id
         LEFT JOIN campaign_options co
                ON co.campaign_id = ca.campaign_id AND co.opt_key = ca.option_key
         LEFT JOIN order_submissions so
                ON so.id = ca.order_submission_id AND so.deleted_at IS NULL
         LEFT JOIN order_submissions lo
                ON lo.id = ca.late_order_id      AND lo.deleted_at IS NULL
        WHERE ca.id = $1 AND ca.campaign_id = $2
          AND ca.hold_token = $3 AND ca.hold_token <> '' LIMIT 1`,
      [ctx.applicationId, ctx.campaignId, ctx.holdToken]).catch((e) => { ctx.lookupFailed = true; throw e; });
    if (!rows.length) return ctx;                     // 미확인 = 기존 late 경로(오확정 없음)
    ctx.verified = true;
    // ★ 결정 338 — 동시진행(네이버+쿠팡) 공고인가. 홀드 확인과 같은 왕복(순증 0) · 판정은 utils/dualChannel 단일 출처.
    ctx.dualCampaign = !!rows[0].dual_campaign_probe
      && require('../utils/dualChannel').campaignHasDualChannels(rows[0].dual_campaign_probe);
    const srv = String(rows[0].phone8 || '').replace(/\D/g, '').slice(-8);
    const ownerPhone8 = String(rows[0].owner_phone8 || '').replace(/\D/g, '').slice(-8);
    ctx.isSub = ownerPhone8.length === 8 && srv.length === 8 && ownerPhone8 !== srv;
    // ★ 결정 450 — 이 홀드의 주인(본계정 id · 번호). 구매양식의 정지 확인은 헤더·본문 번호가 아니라 이 값도 본다(`_assertHoldOwnerActive`).
    ctx.ownerReviewerId = rows[0].owner_reviewer_id ? String(rows[0].owner_reviewer_id) : null;
    ctx.ownerPhone8 = ownerPhone8.length === 8 ? ownerPhone8 : '';
    if (srv.length === 8 && srv !== ctx.phone8) {
      logger.warn(`[submit/order] holdPhone8 보정 app=${ctx.applicationId} ` +
        `클라=${ctx.phone8 || '∅'} → 서버=***${srv.slice(-4)} (구버전 프론트/문맥 불일치 의심)`);
      ctx.phone8 = srv;
    }
    ctx.optionKey = rows[0].option_key || null;
    // ★ 결정 509 — 블로그 승인 때 정한 구매 날짜(배정일) · 홀드 상태(같은 왕복 · 순증 0). 날짜 없는 홀드(종전)는 null.
    ctx.purchaseDate = rows[0].purchase_date || null;
    ctx.holdStatus = rows[0].status || '';
    // ★ 결정 275 5단계 — 잘못구매 판정은 신청한 시각의 결제금액으로 본다(같은 왕복 · 순증 0).
    ctx.appliedAt = rows[0].applied_at || null;
    // ★ 결정 289 ③-다 — 고른 구매수량·그 단계 1인 결제금액(같은 왕복 · 순증 0). 잘못 구매 판정의 "고른 상품 금액"이 된다.
    ctx.purchaseQty = rows[0].purchase_qty == null ? null : Number(rows[0].purchase_qty);
    ctx.qtyTierAmount = rows[0].qty_tier_amount == null ? 0 : Number(rows[0].qty_tier_amount);
    // ★ 134 복합 작업: 이 선택 단위가 "옵션 없는 상품"이면 그 키는 **상품명**이지 옵션명이 아니다.
    //   같은 왕복에서 읽어 온다(순증 0). 모르면 'option'(종전 동작 — 추측 승격 금지).
    ctx.unitKind = String(rows[0].unit_kind || '') === 'product' ? 'product' : 'option';
    /* ★ 138 선택 상품 — 같은 왕복에서 읽는다(순증 0). 137 데이터 모델상 선택 단위는 언제나
       (상품, 옵션) 짝이다: unit_kind='product' 면 상품명이 곧 선택 키이고, 'option' 이면
       product_name 이 그 옵션이 속한 상품이다. 그래서 **어느 쪽이든 상품 칸에 적을 값이 있다**. */
    ctx.productName = String(rows[0].product_name || '');
    // ★ 101: 블로그 주소도 **서버가 홀드에서 읽는다**(클라 전달 금지 — 옵션 서버권위와 같은 규율).
    //   같은 왕복이라 순증 0. 이 값이 주문 원장 INSERT 와 시트 '블로그URL' 칸으로 그대로 간다.
    ctx.blogUrl = rows[0].blog_url || null;
    // ★ 결정 321: Q&A 자리에 묶인 신청인가(같은 왕복 · 순증 0). 칸은 부팅 필수 스키마(211)라 늘 있다.
    ctx.qnaSlotId = rows[0].qna_slot_id == null ? null : Number(rows[0].qna_slot_id);
    // ★ 결정 409: 예약 자리에 묶인 신청인가(같은 왕복 · 순증 0). 칸은 부팅 필수 스키마(228)라 늘 있다.
    ctx.bookingSlotId = rows[0].booking_slot_id == null ? null : Number(rows[0].booking_slot_id);
    // ★ 결정 434: 영수증이 배정된 신청인가(같은 왕복 · 순증 0). 칸은 부팅 필수 스키마(232)라 늘 있다.
    ctx.receiptPoolId = rows[0].receipt_pool_id == null ? null : Number(rows[0].receipt_pool_id);
    // ★ 멱등 판정 재료: 이 홀드로 이미 접수된 "살아있는" 주문이 있는가.
    //   status='submitted' 확정건뿐 아니라 late_order_id(지각 접수)도 포함해야 한다 —
    //   confirmHoldInTx 의 late UPDATE 는 `late_order_id IS NULL` 조건이라 2회차 재제출은
    //   링크조차 못 남기고 주문만 새로 생긴다(관제에 흔적 0인 고아 주문).
    if (rows[0].status === 'submitted' && rows[0].sub_alive) {
      ctx.doneOrderId = rows[0].order_submission_id; ctx.doneKind = 'confirmed';
      ctx.doneMirrorStatus = rows[0].sub_mirror_status || '';
    } else if (rows[0].late_alive) {
      ctx.doneOrderId = rows[0].late_order_id;       ctx.doneKind = 'late';
      ctx.doneMirrorStatus = rows[0].late_mirror_status || '';
    }
    return ctx;
  } catch (e) {
    logger.warn(`[submit/order] 홀드 서버확정 실패(클라값 유지): ${e.message}`);
    return ctx;                                       // fail-open — 라이브 핫패스 보호
  }
}

/** ★ 결정 450 「리뷰 보강」 — 구매양식은 리뷰어 열쇠 없이 **홀드 열쇠(신청번호+홀드토큰)** 만으로도 받는다(서버가 홀드로 명의를 확정하는 길).
 *  그 길이 실제로 믿고 일하는 신원 = 홀드가 가리키는 신청의 소유자 → 헤더·본문 번호와 별개로 그 소유자의 정지 여부를 같은 도우미로 본다.
 *  이미 본 신원(헤더 열쇠의 소유자 · 본문 loginPhone8)과 같으면 다시 읽지 않는다. 홀드 미확인(verified 아님)·소유자 모름·조회 오류 = 통과(fail-open).
 *  막으면 응답을 보내고 true. */
async function _assertHoldOwnerActive(req, res, holdCtx, loginPhone8) {
  if (!holdCtx || !holdCtx.verified) return false;
  let hdrOwner = null;
  try { hdrOwner = verifyReviewerSession(req.headers['x-reviewer-token']).ownerReviewerId || null; } catch (_) { hdrOwner = null; }
  if (holdCtx.ownerReviewerId) {
    if (hdrOwner && String(hdrOwner) === String(holdCtx.ownerReviewerId)) return false;
    return assertReviewerActive(req, res, { ownerReviewerId: holdCtx.ownerReviewerId });
  }
  // 소유자 id 칸이 비어 있는 옛 홀드 — 소유자 번호(없으면 명의 번호)로 본다. 타계정 신청이면 소유자 번호가 본계정이다.
  const own8 = holdCtx.ownerPhone8 || String(holdCtx.phone8 || '').replace(/\D/g, '').slice(-8);
  const login8 = String(loginPhone8 || '').replace(/\D/g, '').slice(-8);
  if (own8.length === 8 && own8 !== login8) return assertReviewerActive(req, res, { phone8: own8 });
  return false;
}

/**
 * 구매양식의 저장 범위는 클라이언트 URL이나 Google Sheet 연결값으로 정하지 않는다.
 * 참여형 공고는 서버에서 검증한 캠페인 홀드를 기준으로 DB 전용 범위를 만든다.
 * 비참여형 레거시 요청만 기존 시트 범위를 계속 사용한다.
 */
async function _resolveCampaignOrderScope({ sheetId, gid, tabName, holdCtx }) {
  if (!holdCtx || !holdCtx.applicationId || !holdCtx.campaignId || !holdCtx.holdToken || !holdCtx.verified) {
    return (sheetId && tabName) ? { sheetId, gid: gid || '', tabName, sheetless: false } : null;
  }

  // _authoritativeHold가 이미 applicationId·campaignId·holdToken 소유권을 확인했다.
  // linked_* 값은 Google Sheet 접근 정보가 아니라 기존 작업보드 행의 DB 내부 식별자다.
  // 이 조회는 DB만 읽으며, Google Sheet/GAS를 읽거나 쓰지 않는다.
  const { rows } = await pool.query(
    `SELECT rc.linked_sheet_id, rc.linked_tab_name, rc.linked_tab_gid,
            COALESCE(rc.workboard_id, tc.workboard_id) AS workboard_id
       FROM recruit_campaigns rc
       LEFT JOIN tab_configs tc
         ON tc.sheet_id=rc.linked_sheet_id AND tc.tab_name=rc.linked_tab_name
      WHERE rc.id = $1
      LIMIT 1`,
    [holdCtx.campaignId]
  );
  const campaign = rows[0] || {};
  return {
    sheetId: `campaign:${holdCtx.campaignId}`,
    gid: '',
    tabName: `campaign:${holdCtx.campaignId}`,
    sheetless: true,
    worktable: (campaign.linked_sheet_id && campaign.linked_tab_name) ? {
      sheetId: campaign.linked_sheet_id,
      tabName: campaign.linked_tab_name,
      tabGid: campaign.linked_tab_gid || '',
      workboardId: campaign.workboard_id || null,
    } : null,
  };
}

async function _issueCaptureSession(orderSubmissionId, target, source = 'order_submit') {
  try {
    return await purchaseSessions.issueForOrder({
      orderSubmissionId,
      captureSheetId: target && target.sheetId || '',
      captureTabName: target && target.tabName || '',
      source,
    });
  } catch (err) {
    logger.error(`[submit/order] 구매캡처 세션 발급 실패(주문은 저장됨): ${err.message}`);
    return null;
  }
}

/* ══════════════════════════════════════════════════════════════════════════════
   ★★ 결정 321 3단계 — Q&A체험단 제출(구매양식 대신).
   Q&A 는 구매가 없어 구매양식(주문번호·주소·결제금액)이 없다. 신청 때 묶인 자리(qna_slots)의 줄에
   ① 최소 장부 줄(order_submissions — 이름·연락처·입금 계좌·진행일자)을 만들고 홀드를 확정(confirmHoldInTx, 같은 트랜잭션)
   ② 작업표의 **그 자리 줄 번호**에 기록(writeOrderToWorktable sheetRow) 한 뒤 그 줄 위치를 돌려준다.
   화면은 이어서 기존 리뷰 캡처 업로드(/api/image/review-upload) → /api/submit/review 로 캡처를 낸다(같은 줄 · 사본 0).
   ★ 기한(신청 후 1시간·그날 자정 중 빠른 쪽 + 30초 여유)이 지났으면 아무것도 쓰지 않는다(확정 7 — 자리는 스윕이 푼다).
   ★ 멱등: 이미 확정된 신청이면 그 줄 위치를 다시 돌려준다(줄 기록이 빠졌으면 그 자리에서 다시 적는다).
   ══════════════════════════════════════════════════════════════════════════════ */
router.post('/qna', async (req, res, next) => {
  try {
    const b = req.body || {};
    if (await assertReviewerActive(req, res, { phone8: b.loginPhone8 })) return;   // ★ 결정 450
    let session = null;
    try { session = verifyReviewerSession(req.headers['x-reviewer-token']); } catch (_) { session = null; }
    if (!session || !session.ownerReviewerId) {
      return res.status(401).json({ ok: false, code: 'REVIEWER_AUTH_REQUIRED', error: '리뷰어 로그인을 다시 확인해주세요.' });
    }
    // 로그인 번호는 세션 값이 먼저다(요청 본문은 구버전 화면 대비 폴백)
    const loginPhone8 = String(session.loginPhone8 || b.loginPhone8 || '').replace(/\D/g, '').slice(-8);
    const holdCtx = await _authoritativeHold(_campaignHoldCtx(b, loginPhone8));
    if (!holdCtx || !holdCtx.verified) {
      return res.status(403).json({ ok: false, code: 'QNA_HOLD_INVALID', error: '참여 내역을 찾을 수 없어요. 새로고침 후 다시 시도해주세요.' });
    }
    const qnaSlots = require('../services/qnaSlots.service');
    const slot = await qnaSlots.slotForApplication(pool, holdCtx.applicationId);
    if (!slot) return res.status(409).json({ ok: false, code: 'QNA_NOT_BOUND', error: 'Q&A 자리가 묶인 참여가 아니에요.' });
    const scope = await _resolveCampaignOrderScope({ holdCtx });
    const wt = scope && scope.worktable;
    if (!wt || wt.sheetId !== slot.sheet_id || wt.tabName !== slot.tab_name) {
      logger.error(`[submit/qna] 공고 작업표와 자리표가 다름 app=${holdCtx.applicationId} slot=${slot.id}`);
      return res.status(409).json({ ok: false, code: 'QNA_TARGET_MISMATCH', error: '작업표를 찾지 못했어요. 담당자에게 알려주세요.' });
    }
    const target = { sheetId: wt.sheetId, tabName: wt.tabName, gid: wt.tabGid || '', rowIndex: Number(slot.seq) };

    // 신청 행(소유자·명의·기한) — 같은 hold_token 으로 _authoritativeHold 가 인증한 행
    const { rows: apps } = await pool.query(
      `SELECT ca.status, ca.expires_at, ca.applicant_name, ca.applicant_phone, ca.owner_phone8, ca.owner_reviewer_id,
              (ca.expires_at > NOW() - make_interval(secs => $2)) AS in_time
         FROM campaign_applications ca WHERE ca.id = $1`,
      [holdCtx.applicationId, require('../services/campaignHold.service').HOLD_GRACE_SEC]);
    const app = apps[0];
    if (!app) return res.status(403).json({ ok: false, code: 'QNA_HOLD_INVALID', error: '참여 내역을 찾을 수 없어요.' });
    if (app.owner_reviewer_id && String(app.owner_reviewer_id) !== String(session.ownerReviewerId)) {
      return res.status(403).json({ ok: false, code: 'QNA_HOLD_FORBIDDEN', error: '이 참여를 제출할 권한이 없어요.' });
    }

    const { writeOrderToWorktable } = require('../services/sheetlessOrder.service');
    const ensureRow = async (orderSubmissionId, orderData) => {
      const { rows: cur } = await pool.query(
        `SELECT order_submission_id FROM campaign_participants
          WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3 AND deleted_at IS NULL LIMIT 1`,
        [target.sheetId, target.tabName, target.rowIndex]);
      if (!cur.length) return { ok: false, reason: 'qna_row_missing' };
      if (cur[0].order_submission_id && String(cur[0].order_submission_id) === String(orderSubmissionId)) return { ok: true, already: true };
      if (cur[0].order_submission_id) return { ok: false, reason: 'qna_row_taken' };   // 다른 주문이 이미 앉은 줄 — 덮지 않는다
      return writeOrderToWorktable({
        sheetId: target.sheetId, tabName: target.tabName, tabGid: target.gid, workboardId: wt.workboardId || null,
        sheetRow: target.rowIndex, orderData, orderSubmissionId,
        loginPhone8, loginName: orderData.orderer,
        requireEmptyOrSame: true,   // 바깥 확인 뒤 줄 잠금 안에서 한 번 더(남의 주문 줄을 덮지 않는다)
      });
    };

    if (holdCtx.doneKind === 'confirmed') {
      // 재시도 — 줄 기록만 다시 맞춘다(원장에 있는 값 그대로)
      const { rows: os } = await pool.query('SELECT * FROM order_submissions WHERE id = $1 AND deleted_at IS NULL', [holdCtx.doneOrderId]);
      const w = os.length ? await ensureRow(holdCtx.doneOrderId, require('../services/orderLedger.service')._osRowToOrderData(os[0])) : { ok: false, reason: 'order_missing' };
      if (!w.ok) {
        logger.error(`[submit/qna] 재시도 줄 기록 실패 app=${holdCtx.applicationId} ${w.reason}`);
        return res.status(500).json({ ok: false, code: 'QNA_ROW_WRITE_FAILED', retryable: true, error: '작업표 기록에 실패했어요. 잠시 후 다시 눌러주세요.' });
      }
      return res.json({ ok: true, alreadySubmitted: true, orderSubmissionId: holdCtx.doneOrderId, target });
    }
    if (app.status !== 'applied' || !app.in_time) {
      return res.status(409).json({ ok: false, code: 'QNA_EXPIRED', error: '제출 기한이 지났어요. 자리가 다시 풀렸어요.' });
    }

    // 장부 줄 재료 — 이름·연락처 = 신청 명의(서버 기록), 입금 계좌 = 명의가 타계정이면 그 타계정 계좌(없으면 본계정)
    const { rows: rv } = await pool.query(
      `SELECT name, phone, bank_name, bank_account, account_holder, sub_accounts FROM reviewers WHERE id = $1::uuid LIMIT 1`,
      [session.ownerReviewerId]);
    const owner = rv[0] || {};
    let bank = owner.bank_name || '', account = owner.bank_account || '', depositor = owner.account_holder || '';
    if (holdCtx.isSub) {
      const hit = require('../services/identity.service').findSubAccount(owner.sub_accounts, app.applicant_name, holdCtx.phone8);
      const sub = hit && hit.sub;
      if (sub && String(sub.bankAccount || '').trim()) {
        bank = sub.bankName || ''; account = sub.bankAccount || ''; depositor = sub.accountHolder || app.applicant_name || '';
      }
    }
    // 진행일자 칸은 자리표가 적어 둔 값 그대로 다시 쓴다(잠긴 칸 — 표기를 바꾸지 않는다)
    let dateStr = slot.slot_date;
    try {
      const { QNA_DATE_HEADER } = require('../utils/worktablePlan');
      const { rows: rj } = await pool.query(
        `SELECT row_json FROM campaign_participants WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3 AND deleted_at IS NULL LIMIT 1`,
        [target.sheetId, target.tabName, target.rowIndex]);
      const v = rj[0] && rj[0].row_json && rj[0].row_json[QNA_DATE_HEADER];
      if (v != null && String(v).trim()) dateStr = String(v);
    } catch (_) { /* 자리 날짜 그대로 */ }
    const orderData = {
      orderer: String(app.applicant_name || '').trim(), recipient: String(app.applicant_name || '').trim(),
      phone: String(app.applicant_phone || '').trim(), bank, account, depositor, dateStr,
    };

    const qnaLedger = await createOrderLedgerEntry({
      sheetId: scope.sheetId, tabName: scope.tabName, gid: '',
      skipSheetMirror: true, orderData, loginPhone8, loginName: orderData.orderer, source: 'qna_submit',
      campaignHold: { ...holdCtx, expectedOptKey: holdCtx.optionKey || null, orderIdentity: { phone: orderData.phone }, skipTabBinding: true },
    });
    if (!qnaLedger || !qnaLedger.orderSubmissionId) {
      return res.status(500).json({ ok: false, code: 'QNA_LEDGER_FAILED', retryable: true, error: '제출에 실패했어요. 다시 눌러주세요.' });
    }
    if (qnaLedger.holdResult !== 'confirmed') {
      // 확인과 확정 사이에 기한이 지난 경우 — 장부 줄을 남기지 않는다(자리 없는 Q&A 주문은 갈 곳이 없다)
      await pool.query(`UPDATE order_submissions SET deleted_at = NOW(), mirror_status = 'canceled', sheet_error = 'qna_hold_not_confirmed' WHERE id = $1`, [qnaLedger.orderSubmissionId]);
      await pool.query(`UPDATE campaign_applications SET late_order_id = NULL WHERE id = $1 AND late_order_id = $2`, [holdCtx.applicationId, qnaLedger.orderSubmissionId]);
      logger.warn(`[submit/qna] 홀드 확정 안 됨(${qnaLedger.holdResult}) — 장부 줄 취소 app=${holdCtx.applicationId} os=${qnaLedger.orderSubmissionId}`);
      // 같은 신청을 두 번 눌러 먼저 온 요청이 이미 확정했으면 그 결과를 돌려준다("기한 지남"으로 겁주지 않는다)
      const { rows: done } = await pool.query(
        `SELECT ca.order_submission_id FROM campaign_applications ca
           JOIN order_submissions os ON os.id = ca.order_submission_id AND os.deleted_at IS NULL
          WHERE ca.id = $1 AND ca.status = 'submitted' LIMIT 1`, [holdCtx.applicationId]);
      if (done.length) return res.json({ ok: true, alreadySubmitted: true, orderSubmissionId: done[0].order_submission_id, target });
      return res.status(409).json({ ok: false, code: 'QNA_EXPIRED', error: '제출 기한이 지났어요. 자리가 다시 풀렸어요.' });
    }
    if (wt.workboardId) {
      await pool.query(`UPDATE order_submissions SET workboard_id = $2::uuid, updated_at = NOW() WHERE id = $1::uuid AND workboard_id IS NULL`,
        [qnaLedger.orderSubmissionId, wt.workboardId]);
    }
    let w;
    try { w = await ensureRow(qnaLedger.orderSubmissionId, orderData); } catch (e) { w = { ok: false, reason: 'exception', message: e.message }; }
    if (!w || !w.ok) {
      try { await markOrderMirrorFailed(qnaLedger.orderSubmissionId, (w && (w.message || w.reason)) || 'qna_row_write_failed'); } catch (_) { /* noop */ }
      logAbnormal({
        flow: 'qna_submit', step: 'worktable_write', severity: 'critical',
        error: new Error(`Q&A 작업표 기록 실패: ${w && w.reason}`),
        context: { campaignId: holdCtx.campaignId, applicationId: holdCtx.applicationId, orderSubmissionId: qnaLedger.orderSubmissionId, seq: target.rowIndex },
      });
      return res.status(500).json({ ok: false, code: 'QNA_ROW_WRITE_FAILED', retryable: true, error: '작업표 기록에 실패했어요. 잠시 후 다시 눌러주세요.' });
    }
    logger.info(`[submit/qna] 접수 app=${holdCtx.applicationId} os=${qnaLedger.orderSubmissionId} seq=${target.rowIndex}`);
    try { emitOrderSubmit({ sheetId: target.sheetId, tabName: target.tabName, orderer: orderData.orderer }); } catch (_) { /* noop */ }
    return res.json({ ok: true, orderSubmissionId: qnaLedger.orderSubmissionId, target });
  } catch (err) {
    next(err);
  }
});

/* ══════════════════════════════════════════════════════════════════════════════
   ★★ 결정 409 — 네이버예약리뷰 예약내역 제출(구매양식 대신 · Q&A /qna 창구와 같은 틀).
   예약리뷰는 구매양식(주문번호·주소·옵션)이 없다. 신청 때 묶인 자리(booking_slots)의 줄에
   ① 예약번호를 신청 행에 새기고(같은 공고 중복 = 부분 유일 색인 228 이 거절)
   ② 최소 장부 줄(order_submissions — 이름·연락처·입금 계좌·이용일자 · 환급형이면 결제금액)을 만들고 홀드를 확정(confirmHoldInTx)
   ③ 작업표의 **그 자리 줄 번호**에 기록(writeOrderToWorktable sheetRow) + 예약번호 칸을 적은 뒤 그 줄 위치를 돌려준다.
   화면은 이어서 예약내역 캡처를 **구매캡처 길**(uploadOrderImage · 발급한 captureSession)로 올린다(사본 0).
   방문 뒤 리뷰 캡처는 기존 리뷰 캡처 업로드 → /api/submit/review(같은 줄) — 다시 부르면(멱등) 줄 위치를 돌려준다.
   ★ 기한 = 신청 홀드 마감(구매양식과 같은 공고 홀드 시간 + 30초 여유)이 지났으면 아무것도 쓰지 않는다(자리는 만료로 풀린다).
   ★ 운영에서 열린 길 없음 — booking 이 준비 중(NOT_READY_WORK_KINDS)인 동안 이 창구는 거절한다(신청도 안전벨트가 막아 묶인 신청이 없다).
   ══════════════════════════════════════════════════════════════════════════════ */
router.post('/booking', async (req, res, next) => {
  try {
    const b = req.body || {};
    if (await assertReviewerActive(req, res, { phone8: b.loginPhone8 })) return;   // ★ 결정 450
    if (!require('../utils/workKind').isWorkKindReady('booking')) {
      return res.status(409).json({ ok: false, code: 'work_kind_not_ready', error: '이 공고는 아직 제출을 받을 준비가 안 됐어요. 운영자에게 문의해주세요.' });
    }
    let session = null;
    try { session = verifyReviewerSession(req.headers['x-reviewer-token']); } catch (_) { session = null; }
    if (!session || !session.ownerReviewerId) {
      return res.status(401).json({ ok: false, code: 'REVIEWER_AUTH_REQUIRED', error: '리뷰어 로그인을 다시 확인해주세요.' });
    }
    const loginPhone8 = String(session.loginPhone8 || b.loginPhone8 || '').replace(/\D/g, '').slice(-8);
    const holdCtx = await _authoritativeHold(_campaignHoldCtx(b, loginPhone8));
    if (!holdCtx || !holdCtx.verified) {
      return res.status(403).json({ ok: false, code: 'BOOKING_HOLD_INVALID', error: '참여 내역을 찾을 수 없어요. 새로고침 후 다시 시도해주세요.' });
    }
    const bookingSlots = require('../services/bookingSlots.service');
    const slot = await bookingSlots.slotForApplication(pool, holdCtx.applicationId);
    if (!slot) return res.status(409).json({ ok: false, code: 'BOOKING_NOT_BOUND', error: '예약 자리가 묶인 참여가 아니에요.' });
    const scope = await _resolveCampaignOrderScope({ holdCtx });
    const wt = scope && scope.worktable;
    if (!wt || wt.sheetId !== slot.sheet_id || wt.tabName !== slot.tab_name) {
      logger.error(`[submit/booking] 공고 작업표와 자리표가 다름 app=${holdCtx.applicationId} slot=${slot.id}`);
      return res.status(409).json({ ok: false, code: 'BOOKING_TARGET_MISMATCH', error: '작업표를 찾지 못했어요. 담당자에게 알려주세요.' });
    }
    const target = { sheetId: wt.sheetId, tabName: wt.tabName, gid: wt.tabGid || '', rowIndex: Number(slot.seq) };

    const { rows: apps } = await pool.query(
      `SELECT ca.status, ca.expires_at, ca.applicant_name, ca.applicant_phone, ca.owner_phone8, ca.owner_reviewer_id, ca.campaign_id,
              (ca.expires_at > NOW() - make_interval(secs => $2)) AS in_time
         FROM campaign_applications ca WHERE ca.id = $1`,
      [holdCtx.applicationId, require('../services/campaignHold.service').HOLD_GRACE_SEC]);
    const app = apps[0];
    if (!app) return res.status(403).json({ ok: false, code: 'BOOKING_HOLD_INVALID', error: '참여 내역을 찾을 수 없어요.' });
    if (app.owner_reviewer_id && String(app.owner_reviewer_id) !== String(session.ownerReviewerId)) {
      return res.status(403).json({ ok: false, code: 'BOOKING_HOLD_FORBIDDEN', error: '이 참여를 제출할 권한이 없어요.' });
    }

    const { BOOKING_NUMBER_HEADER } = require('../utils/worktablePlan');
    const { writeOrderToWorktable } = require('../services/sheetlessOrder.service');
    // 예약번호 칸 — 리뷰어 구매양식 매퍼가 덮지 않는 시스템 칸이라 그 줄(우리 주문이 앉은 줄)에만 따로 적는다
    const writeResvCell = async (orderSubmissionId, resvNo) => {
      if (!resvNo) return;
      await pool.query(
        `UPDATE campaign_participants SET row_json = jsonb_set(COALESCE(row_json, '{}'::jsonb), ARRAY[$4::text], to_jsonb($5::text), true),
                updated_by = 'booking-submit', updated_at = NOW()
          WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3 AND deleted_at IS NULL AND order_submission_id = $6::uuid`,
        [target.sheetId, target.tabName, target.rowIndex, BOOKING_NUMBER_HEADER, resvNo, orderSubmissionId]);
    };
    const ensureRow = async (orderSubmissionId, orderData, resvNo) => {
      const { rows: cur } = await pool.query(
        `SELECT order_submission_id FROM campaign_participants
          WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3 AND deleted_at IS NULL LIMIT 1`,
        [target.sheetId, target.tabName, target.rowIndex]);
      if (!cur.length) return { ok: false, reason: 'booking_row_missing' };
      if (cur[0].order_submission_id && String(cur[0].order_submission_id) !== String(orderSubmissionId)) return { ok: false, reason: 'booking_row_taken' };   // 다른 주문이 앉은 줄 — 덮지 않는다
      let w = { ok: true, already: true };
      if (!cur[0].order_submission_id) {
        w = await writeOrderToWorktable({
          sheetId: target.sheetId, tabName: target.tabName, tabGid: target.gid, workboardId: wt.workboardId || null,
          sheetRow: target.rowIndex, orderData, orderSubmissionId,
          loginPhone8, loginName: orderData.orderer,
          requireEmptyOrSame: true,   // 바깥 확인 뒤 줄 잠금 안에서 한 번 더(남의 주문 줄을 덮지 않는다)
        });
      }
      if (w && w.ok) await writeResvCell(orderSubmissionId, resvNo);
      return w;
    };
    const wantSession = b.wantCaptureSession === true || b.wantCaptureSession === 'true';

    if (holdCtx.doneKind === 'confirmed') {
      // 재시도(·방문 뒤 리뷰 캡처 단계) — 줄 기록만 다시 맞춘다(원장에 있는 값 그대로)
      const { rows: os } = await pool.query('SELECT * FROM order_submissions WHERE id = $1 AND deleted_at IS NULL', [holdCtx.doneOrderId]);
      const { rows: rv0 } = await pool.query('SELECT booking_reservation_no FROM campaign_applications WHERE id = $1', [holdCtx.applicationId]);
      const w = os.length
        ? await ensureRow(holdCtx.doneOrderId, require('../services/orderLedger.service')._osRowToOrderData(os[0]), rv0[0] && rv0[0].booking_reservation_no)
        : { ok: false, reason: 'order_missing' };
      if (!w.ok) {
        logger.error(`[submit/booking] 재시도 줄 기록 실패 app=${holdCtx.applicationId} ${w.reason}`);
        return res.status(500).json({ ok: false, code: 'BOOKING_ROW_WRITE_FAILED', retryable: true, error: '작업표 기록에 실패했어요. 잠시 후 다시 눌러주세요.' });
      }
      const captureSession = wantSession ? await _issueCaptureSession(holdCtx.doneOrderId, target, 'booking_retry') : undefined;
      return res.json({ ok: true, alreadySubmitted: true, orderSubmissionId: holdCtx.doneOrderId, target, captureSession });
    }

    // 입력 — 예약번호(필수) · 환급형이면 결제금액(필수). 쓰기 전에 모두 본다.
    const resv = bookingSlots.normalizeReservationNo(b.reservationNo);
    if (!resv.ok) {
      return res.status(400).json({ ok: false, code: resv.reason === 'booking_resv_required' ? 'BOOKING_RESV_REQUIRED' : 'BOOKING_RESV_INVALID',
        error: resv.reason === 'booking_resv_required' ? '예약번호를 적어 주세요.' : '예약번호는 숫자·영문·하이픈(-)으로 4~40자예요.' });
    }
    const place = await bookingSlots.placeInfoForTab(pool, slot.sheet_id, slot.tab_name);
    if (!place) return res.status(409).json({ ok: false, code: 'BOOKING_PLACE_UNKNOWN', error: '예약 정보를 불러오지 못했어요. 담당자에게 알려주세요.' });
    let price = null;
    if (place.payMode === 'refund') {
      const n = parseInt(String(b.payAmount == null ? '' : b.payAmount).replace(/[^\d]/g, ''), 10);
      if (!Number.isFinite(n) || n <= 0 || n > 10000000) {
        return res.status(400).json({ ok: false, code: 'BOOKING_PAY_REQUIRED', error: '결제한 금액을 숫자로 적어 주세요.' });
      }
      price = n;
    }
    if (app.status !== 'applied' || !app.in_time) {
      return res.status(409).json({ ok: false, code: 'BOOKING_EXPIRED', error: '제출 기한이 지났어요. 자리가 다시 풀렸어요.' });
    }

    // ① 예약번호를 신청 행에 새긴다 — 같은 공고의 살아 있는 다른 신청이 같은 번호면 유일 색인이 거절(쓰기 0으로 응답)
    try {
      await pool.query(`UPDATE campaign_applications SET booking_reservation_no = $2 WHERE id = $1 AND status = 'applied'`,
        [holdCtx.applicationId, resv.value]);
    } catch (e) {
      if (e && e.code === '23505' && /uq_campaign_apps_booking_resv/.test(String(e.constraint || e.message))) {
        return res.status(409).json({ ok: false, code: 'BOOKING_RESV_DUP', error: '이 예약번호는 이 공고에서 이미 제출됐어요. 예약번호를 다시 확인해 주세요.' });
      }
      throw e;
    }

    // 장부 줄 재료 — 이름·연락처 = 신청 명의(서버 기록), 입금 계좌 = 명의가 타계정이면 그 타계정 계좌(없으면 본계정)
    const { rows: rv } = await pool.query(
      `SELECT name, phone, bank_name, bank_account, account_holder, sub_accounts FROM reviewers WHERE id = $1::uuid LIMIT 1`,
      [session.ownerReviewerId]);
    const owner = rv[0] || {};
    let bank = owner.bank_name || '', account = owner.bank_account || '', depositor = owner.account_holder || '';
    if (holdCtx.isSub) {
      const hit = require('../services/identity.service').findSubAccount(owner.sub_accounts, app.applicant_name, holdCtx.phone8);
      const sub = hit && hit.sub;
      if (sub && String(sub.bankAccount || '').trim()) {
        bank = sub.bankName || ''; account = sub.bankAccount || ''; depositor = sub.accountHolder || app.applicant_name || '';
      }
    }
    // 이용일자 칸은 자리표가 적어 둔 값 그대로 다시 쓴다(잠긴 칸 — 표기를 바꾸지 않는다)
    let dateStr = slot.slot_date;
    try {
      const { BOOKING_DATE_HEADER } = require('../utils/worktablePlan');
      const { rows: rj } = await pool.query(
        `SELECT row_json FROM campaign_participants WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3 AND deleted_at IS NULL LIMIT 1`,
        [target.sheetId, target.tabName, target.rowIndex]);
      const v = rj[0] && rj[0].row_json && rj[0].row_json[BOOKING_DATE_HEADER];
      if (v != null && String(v).trim()) dateStr = String(v);
    } catch (_) { /* 자리 날짜 그대로 */ }
    const orderData = {
      orderer: String(app.applicant_name || '').trim(), recipient: String(app.applicant_name || '').trim(),
      phone: String(app.applicant_phone || '').trim(), bank, account, depositor, dateStr,
      ...(price != null ? { price: String(price) } : {}),   // 환급형만 — 결제금액 칸(무료체험형 작업표엔 칸이 없다)
    };

    const bookingLedger = await createOrderLedgerEntry({
      sheetId: scope.sheetId, tabName: scope.tabName, gid: '',
      skipSheetMirror: true, orderData, loginPhone8, loginName: orderData.orderer, source: 'booking_submit',
      campaignHold: { ...holdCtx, expectedOptKey: holdCtx.optionKey || null, orderIdentity: { phone: orderData.phone }, skipTabBinding: true },
    });
    if (!bookingLedger || !bookingLedger.orderSubmissionId) {
      return res.status(500).json({ ok: false, code: 'BOOKING_LEDGER_FAILED', retryable: true, error: '제출에 실패했어요. 다시 눌러주세요.' });
    }
    if (bookingLedger.holdResult !== 'confirmed') {
      // 확인과 확정 사이에 기한이 지난 경우 — 장부 줄을 남기지 않는다(자리 없는 예약 주문은 갈 곳이 없다)
      await pool.query(`UPDATE order_submissions SET deleted_at = NOW(), mirror_status = 'canceled', sheet_error = 'booking_hold_not_confirmed' WHERE id = $1`, [bookingLedger.orderSubmissionId]);
      await pool.query(`UPDATE campaign_applications SET late_order_id = NULL WHERE id = $1 AND late_order_id = $2`, [holdCtx.applicationId, bookingLedger.orderSubmissionId]);
      logger.warn(`[submit/booking] 홀드 확정 안 됨(${bookingLedger.holdResult}) — 장부 줄 취소 app=${holdCtx.applicationId} os=${bookingLedger.orderSubmissionId}`);
      const { rows: done } = await pool.query(
        `SELECT ca.order_submission_id FROM campaign_applications ca
           JOIN order_submissions os ON os.id = ca.order_submission_id AND os.deleted_at IS NULL
          WHERE ca.id = $1 AND ca.status = 'submitted' LIMIT 1`, [holdCtx.applicationId]);
      if (done.length) return res.json({ ok: true, alreadySubmitted: true, orderSubmissionId: done[0].order_submission_id, target });
      return res.status(409).json({ ok: false, code: 'BOOKING_EXPIRED', error: '제출 기한이 지났어요. 자리가 다시 풀렸어요.' });
    }
    if (wt.workboardId) {
      await pool.query(`UPDATE order_submissions SET workboard_id = $2::uuid, updated_at = NOW() WHERE id = $1::uuid AND workboard_id IS NULL`,
        [bookingLedger.orderSubmissionId, wt.workboardId]);
    }
    let w;
    try { w = await ensureRow(bookingLedger.orderSubmissionId, orderData, resv.value); } catch (e) { w = { ok: false, reason: 'exception', message: e.message }; }
    if (!w || !w.ok) {
      try { await markOrderMirrorFailed(bookingLedger.orderSubmissionId, (w && (w.message || w.reason)) || 'booking_row_write_failed'); } catch (_) { /* noop */ }
      logAbnormal({
        flow: 'booking_submit', step: 'worktable_write', severity: 'critical',
        error: new Error(`예약리뷰 작업표 기록 실패: ${w && w.reason}`),
        context: { campaignId: holdCtx.campaignId, applicationId: holdCtx.applicationId, orderSubmissionId: bookingLedger.orderSubmissionId, seq: target.rowIndex },
      });
      return res.status(500).json({ ok: false, code: 'BOOKING_ROW_WRITE_FAILED', retryable: true, error: '작업표 기록에 실패했어요. 잠시 후 다시 눌러주세요.' });
    }
    const captureSession = await _issueCaptureSession(bookingLedger.orderSubmissionId, target, 'booking_submit');
    logger.info(`[submit/booking] 접수 app=${holdCtx.applicationId} os=${bookingLedger.orderSubmissionId} seq=${target.rowIndex}`);
    try { emitOrderSubmit({ sheetId: target.sheetId, tabName: target.tabName, orderer: orderData.orderer }); } catch (_) { /* noop */ }
    return res.json({ ok: true, orderSubmissionId: bookingLedger.orderSubmissionId, target, captureSession });
  } catch (err) {
    next(err);
  }
});

/* ═══ ★★ 결정 434 — 영수증리뷰 참여 확정 · 내 영수증 보기 ═══
   참여(POST /api/campaign/:id/apply)가 안 쓴 영수증 한 장을 신청에 묶은 뒤, 화면이 곧바로(입력 없이) 이 창구를 부른다:
     ① 최소 장부 줄(source='receipt_join' · 이름·연락처·입금 계좌 · 참여일자) + 홀드 확정(같은 트랜잭션)
     ② **배정된 영수증 줄 번호로만** 작업표 기록(남의 줄 안 덮음) + 「리뷰마감일」 칸 — 참여일·마감일은 배정 때 영수증 줄에 새긴 값(사본 0)
   리뷰 단계도 이 창구로 줄 위치를 받는다(이미 확정 = 멱등). 리뷰어가 내는 것은 리뷰 캡처뿐이다(구매양식·영수증 캡처 없음). */
async function _receiptCtx(req, res, code) {
  const b = req.body || {};
  if (!require('../utils/workKind').isWorkKindReady('receipt')) {
    res.status(409).json({ ok: false, code: 'work_kind_not_ready', error: '이 공고는 아직 참여를 받을 준비가 안 됐어요. 운영자에게 문의해주세요.' });
    return null;
  }
  let session = null;
  try { session = verifyReviewerSession(req.headers['x-reviewer-token']); } catch (_) { session = null; }
  if (!session || !session.ownerReviewerId) {
    res.status(401).json({ ok: false, code: 'REVIEWER_AUTH_REQUIRED', error: '리뷰어 로그인을 다시 확인해주세요.' });
    return null;
  }
  const loginPhone8 = String(session.loginPhone8 || b.loginPhone8 || '').replace(/\D/g, '').slice(-8);
  const holdCtx = await _authoritativeHold(_campaignHoldCtx(b, loginPhone8));
  if (!holdCtx || !holdCtx.verified || !holdCtx.receiptPoolId) {
    res.status(403).json({ ok: false, code: code + '_HOLD_INVALID', error: '참여 내역을 찾을 수 없어요. 새로고침 후 다시 시도해주세요.' });
    return null;
  }
  const { rows: apps } = await pool.query(
    `SELECT ca.status, ca.expires_at, ca.applicant_name, ca.applicant_phone, ca.owner_phone8, ca.owner_reviewer_id, ca.campaign_id,
            (ca.expires_at > NOW() - make_interval(secs => $2)) AS in_time
       FROM campaign_applications ca WHERE ca.id = $1`,
    [holdCtx.applicationId, require('../services/campaignHold.service').HOLD_GRACE_SEC]);
  const app = apps[0];
  if (!app) { res.status(403).json({ ok: false, code: code + '_HOLD_INVALID', error: '참여 내역을 찾을 수 없어요.' }); return null; }
  // ★ 본인 확인 — 이 참여의 소유자가 아닌 세션은 거절(영수증 사진은 배정된 리뷰어 본인만 본다)
  if (!app.owner_reviewer_id || String(app.owner_reviewer_id) !== String(session.ownerReviewerId)) {
    res.status(403).json({ ok: false, code: code + '_FORBIDDEN', error: '이 참여를 볼 권한이 없어요.' });
    return null;
  }
  const receiptPool = require('../services/receiptPool.service');
  const rp = await receiptPool.poolForApplication(pool, holdCtx.applicationId);
  if (!rp || rp.seq == null || rp.status === 'cancelled') {
    res.status(409).json({ ok: false, code: code + '_NOT_BOUND', error: '영수증이 배정된 참여가 아니에요.' });
    return null;
  }
  return { b, session, loginPhone8, holdCtx, app, rp, receiptPool };
}

router.post('/receipt', async (req, res, next) => {
  try {
    if (await assertReviewerActive(req, res, { phone8: (req.body || {}).loginPhone8 })) return;   // ★ 결정 450
    const c = await _receiptCtx(req, res, 'RECEIPT');
    if (!c) return;
    const { session, loginPhone8, holdCtx, app, rp } = c;
    const scope = await _resolveCampaignOrderScope({ holdCtx });
    const wt = scope && scope.worktable;
    if (!wt || wt.sheetId !== rp.sheet_id || wt.tabName !== rp.tab_name) {
      logger.error(`[submit/receipt] 공고 작업표와 영수증 묶음이 다름 app=${holdCtx.applicationId} pool=${rp.id}`);
      return res.status(409).json({ ok: false, code: 'RECEIPT_TARGET_MISMATCH', error: '작업표를 찾지 못했어요. 담당자에게 알려주세요.' });
    }
    const target = { sheetId: wt.sheetId, tabName: wt.tabName, gid: wt.tabGid || '', rowIndex: Number(rp.seq) };
    const { RECEIPT_DEADLINE_HEADER } = require('../utils/worktablePlan');
    const { writeOrderToWorktable } = require('../services/sheetlessOrder.service');
    const dates = rp.joined_date && rp.review_deadline
      ? { joinedLabel: c.receiptPool.joinDatesFor(rp.joined_date, 0).joinedLabel,
          reviewDeadlineLabel: c.receiptPool.joinDatesFor(rp.review_deadline, 0).joinedLabel }
      : null;
    // 「리뷰마감일」 칸 — 리뷰어 구매양식 매퍼가 덮지 않는 시스템 칸이라 그 줄(우리 주문이 앉은 줄)에만 따로 적는다
    const writeDeadlineCell = async (orderSubmissionId) => {
      if (!dates) return;
      await pool.query(
        `UPDATE campaign_participants SET row_json = jsonb_set(COALESCE(row_json, '{}'::jsonb), ARRAY[$4::text], to_jsonb($5::text), true),
                updated_by = 'receipt-join', updated_at = NOW()
          WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3 AND deleted_at IS NULL AND order_submission_id = $6::uuid`,
        [target.sheetId, target.tabName, target.rowIndex, RECEIPT_DEADLINE_HEADER, dates.reviewDeadlineLabel, orderSubmissionId]);
    };
    const ensureRow = async (orderSubmissionId, orderData) => {
      const { rows: cur } = await pool.query(
        `SELECT order_submission_id FROM campaign_participants
          WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3 AND deleted_at IS NULL LIMIT 1`,
        [target.sheetId, target.tabName, target.rowIndex]);
      if (!cur.length) return { ok: false, reason: 'receipt_row_missing' };
      if (cur[0].order_submission_id && String(cur[0].order_submission_id) !== String(orderSubmissionId)) return { ok: false, reason: 'receipt_row_taken' };   // 다른 주문이 앉은 줄 — 덮지 않는다
      let w = { ok: true, already: true };
      if (!cur[0].order_submission_id) {
        w = await writeOrderToWorktable({
          sheetId: target.sheetId, tabName: target.tabName, tabGid: target.gid, workboardId: wt.workboardId || null,
          sheetRow: target.rowIndex, orderData, orderSubmissionId,
          loginPhone8, loginName: orderData.orderer,
          requireEmptyOrSame: true,   // 바깥 확인 뒤 줄 잠금 안에서 한 번 더(남의 주문 줄을 덮지 않는다)
        });
      }
      if (w && w.ok) await writeDeadlineCell(orderSubmissionId);
      return w;
    };

    if (holdCtx.doneKind === 'confirmed') {
      // 재시도(·리뷰 캡처 단계) — 줄 기록만 다시 맞춘다(원장에 있는 값 그대로)
      const { rows: os } = await pool.query('SELECT * FROM order_submissions WHERE id = $1 AND deleted_at IS NULL', [holdCtx.doneOrderId]);
      const w = os.length
        ? await ensureRow(holdCtx.doneOrderId, require('../services/orderLedger.service')._osRowToOrderData(os[0]))
        : { ok: false, reason: 'order_missing' };
      if (!w.ok) {
        logger.error(`[submit/receipt] 재시도 줄 기록 실패 app=${holdCtx.applicationId} ${w.reason}`);
        return res.status(500).json({ ok: false, code: 'RECEIPT_ROW_WRITE_FAILED', retryable: true, error: '작업표 기록에 실패했어요. 잠시 후 다시 눌러주세요.' });
      }
      return res.json({ ok: true, alreadySubmitted: true, orderSubmissionId: holdCtx.doneOrderId, target });
    }
    if (!dates) return res.status(409).json({ ok: false, code: 'RECEIPT_DATES_UNKNOWN', error: '참여 날짜를 불러오지 못했어요. 담당자에게 알려주세요.' });
    if (app.status !== 'applied' || !app.in_time) {
      return res.status(409).json({ ok: false, code: 'RECEIPT_EXPIRED', error: '참여 확인 시간이 지났어요. 영수증이 다른 분께 넘어갔을 수 있어요 — 다시 참여해 주세요.' });
    }

    // 장부 줄 재료 — 이름·연락처 = 신청 명의(서버 기록), 입금 계좌 = 명의가 타계정이면 그 타계정 계좌(없으면 본계정)
    const { rows: rv } = await pool.query(
      `SELECT name, phone, bank_name, bank_account, account_holder, sub_accounts FROM reviewers WHERE id = $1::uuid LIMIT 1`,
      [session.ownerReviewerId]);
    const owner = rv[0] || {};
    let bank = owner.bank_name || '', account = owner.bank_account || '', depositor = owner.account_holder || '';
    if (holdCtx.isSub) {
      const hit = require('../services/identity.service').findSubAccount(owner.sub_accounts, app.applicant_name, holdCtx.phone8);
      const sub = hit && hit.sub;
      if (sub && String(sub.bankAccount || '').trim()) {
        bank = sub.bankName || ''; account = sub.bankAccount || ''; depositor = sub.accountHolder || app.applicant_name || '';
      }
    }
    const orderData = {
      orderer: String(app.applicant_name || '').trim(), recipient: String(app.applicant_name || '').trim(),
      phone: String(app.applicant_phone || '').trim(), bank, account, depositor,
      dateStr: dates.joinedLabel,   // 「참여일자」 칸(이름에 「일자」 → 매퍼의 날짜 역할) = 배정 때 새긴 참여일(KST)
    };
    const receiptLedger = await createOrderLedgerEntry({
      sheetId: scope.sheetId, tabName: scope.tabName, gid: '',
      skipSheetMirror: true, orderData, loginPhone8, loginName: orderData.orderer, source: 'receipt_join',
      campaignHold: { ...holdCtx, expectedOptKey: holdCtx.optionKey || null, orderIdentity: { phone: orderData.phone }, skipTabBinding: true },
    });
    if (!receiptLedger || !receiptLedger.orderSubmissionId) {
      return res.status(500).json({ ok: false, code: 'RECEIPT_LEDGER_FAILED', retryable: true, error: '참여 확인에 실패했어요. 다시 눌러주세요.' });
    }
    if (receiptLedger.holdResult !== 'confirmed') {
      // 확인과 확정 사이에 기한이 지난 경우 — 장부 줄을 남기지 않는다(영수증 없는 참여는 갈 곳이 없다)
      await pool.query(`UPDATE order_submissions SET deleted_at = NOW(), mirror_status = 'canceled', sheet_error = 'receipt_hold_not_confirmed' WHERE id = $1`, [receiptLedger.orderSubmissionId]);
      await pool.query(`UPDATE campaign_applications SET late_order_id = NULL WHERE id = $1 AND late_order_id = $2`, [holdCtx.applicationId, receiptLedger.orderSubmissionId]);
      logger.warn(`[submit/receipt] 홀드 확정 안 됨(${receiptLedger.holdResult}) — 장부 줄 취소 app=${holdCtx.applicationId} os=${receiptLedger.orderSubmissionId}`);
      const { rows: done } = await pool.query(
        `SELECT ca.order_submission_id FROM campaign_applications ca
           JOIN order_submissions os ON os.id = ca.order_submission_id AND os.deleted_at IS NULL
          WHERE ca.id = $1 AND ca.status = 'submitted' LIMIT 1`, [holdCtx.applicationId]);
      if (done.length) return res.json({ ok: true, alreadySubmitted: true, orderSubmissionId: done[0].order_submission_id, target });
      return res.status(409).json({ ok: false, code: 'RECEIPT_EXPIRED', error: '참여 확인 시간이 지났어요. 영수증이 다른 분께 넘어갔을 수 있어요 — 다시 참여해 주세요.' });
    }
    if (wt.workboardId) {
      await pool.query(`UPDATE order_submissions SET workboard_id = $2::uuid, updated_at = NOW() WHERE id = $1::uuid AND workboard_id IS NULL`,
        [receiptLedger.orderSubmissionId, wt.workboardId]);
    }
    let w;
    try { w = await ensureRow(receiptLedger.orderSubmissionId, orderData); } catch (e) { w = { ok: false, reason: 'exception', message: e.message }; }
    if (!w || !w.ok) {
      try { await markOrderMirrorFailed(receiptLedger.orderSubmissionId, (w && (w.message || w.reason)) || 'receipt_row_write_failed'); } catch (_) { /* noop */ }
      logAbnormal({
        flow: 'receipt_join', step: 'worktable_write', severity: 'critical',
        error: new Error(`영수증리뷰 작업표 기록 실패: ${w && w.reason}`),
        context: { campaignId: holdCtx.campaignId, applicationId: holdCtx.applicationId, orderSubmissionId: receiptLedger.orderSubmissionId, seq: target.rowIndex },
      });
      return res.status(500).json({ ok: false, code: 'RECEIPT_ROW_WRITE_FAILED', retryable: true, error: '작업표 기록에 실패했어요. 잠시 후 다시 눌러주세요.' });
    }
    logger.info(`[submit/receipt] 참여 확정 app=${holdCtx.applicationId} os=${receiptLedger.orderSubmissionId} seq=${target.rowIndex} 영수증=${rp.pool_seq}번`);
    try { emitOrderSubmit({ sheetId: target.sheetId, tabName: target.tabName, orderer: orderData.orderer }); } catch (_) { /* noop */ }
    return res.json({ ok: true, orderSubmissionId: receiptLedger.orderSubmissionId, target });
  } catch (err) {
    next(err);
  }
});

/* 내 영수증 사진 — 배정된 리뷰어 본인만(리뷰어 세션 + 그 참여의 홀드 토큰 + 소유자 일치 + 참여 확정 뒤).
   ★★ 무인증 사진 통로(drive/image·guide-image)·엣지로는 절대 내주지 않는다(receipt_review_files = 거절 목록 · 결정 352·420).
   ★ 비공개 목록 밖 파일 = 404(드라이브 읽기 0) · 캐시 금지(private, no-store) · 파일 번호는 응답에 싣지 않는다. */
router.post('/receipt/image', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const c = await _receiptCtx(req, res, 'RECEIPT_IMAGE');
    if (!c) return;
    if (c.app.status !== 'submitted') {
      return res.status(409).json({ ok: false, code: 'RECEIPT_NOT_JOINED', error: '참여 확인이 끝나면 영수증이 보여요. 새로고침해 주세요.' });
    }
    if (!(await c.receiptPool.isRegisteredReceiptFile(c.rp.file_id))) return res.status(404).send('not found');
    return c.receiptPool.sendReceiptImage(res, c.rp.file_id);
  } catch (err) {
    next(err);
  }
});

/* ═══ ★★ 결정 533 — 영수증 [다른 영수증으로 바꾸기](리뷰어) ═══
   POST /api/submit/receipt/swap  { campaignId, campaignApplicationId, holdToken, holdPhone8, loginPhone8, reason }
   본인 확인 = 내 영수증 보기와 같은 통로(_receiptCtx: 리뷰어 세션 소유자 = 참여 소유자 + 홀드 열쇠 · 모르면 거절) + 정지 확인(결정 450).
   이유 = unreadable | used | other_store (자유 입력 없음) · 같은 공고에서 한 사람당 1번 · 리뷰를 낸 뒤·새 영수증이 없으면 거절(아무것도 안 바뀜).
   실행 = receiptSwap.service 한 곳(직원 작업보드와 같은 실행부) · 응답에 영수증 파일 번호 없음 · 캐시 금지. */
router.post('/receipt/swap', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    if (await assertReviewerActive(req, res, { phone8: (req.body || {}).loginPhone8 })) return;   // ★ 결정 450
    const c = await _receiptCtx(req, res, 'RECEIPT_SWAP');
    if (!c) return;
    const sw = require('../services/receiptSwap.service');
    const out = await sw.swapByReviewer({ applicationId: c.holdCtx.applicationId, ownerReviewerId: c.session.ownerReviewerId, reason: (c.b || {}).reason });
    if (!out.ok) return res.status(out.status || 409).json({ ok: false, code: 'RECEIPT_SWAP_' + String(out.code || 'busy').toUpperCase(), reason: out.code, error: out.error });
    return res.json({ ok: true, receiptNo: out.receiptNo, message: out.message });
  } catch (err) {
    next(err);
  }
});

/* ═══ ★★ 결정 511 — 포토사진 분배: 리뷰어가 받은 사진 보기·저장 ═══
   POST /api/submit/photo-bundle  { sheetId, tabName, rowIndex } → { ok, state:'off'|'assigned'|'waiting'|'expired', count?, daysLeft?, … }
   POST /api/submit/photo-image   { sheetId, tabName, rowIndex, no, thumb? } → 사진 바이트(본인 줄에 배정된 묶음의 N번째만)
   ★ 본인 확인 = 리뷰어 세션 + 정지 확인 + 줄 소유 확인(리뷰 제출과 같은 도우미). ★★ 무인증 통로(drive/image·guide-image)·엣지로는 절대 내주지 않는다
   (photo_review_files = 거절 목록 · 결정 352·420) — 파일 번호는 응답에 싣지 않고, 배정 밖 = 404(드라이브 읽기 0), 조회 실패 = 503(fail-closed), 캐시 금지.
   ★ 상태 읽기 실패는 `off`(카드 없음 · 제출 안 막음)로 접는다 — 리뷰어를 막지 않는다(fail-open). */
async function _photoCtx(req, res) {
  const b = req.body || {};
  const sheetId = String(b.sheetId || ''), tabName = String(b.tabName || ''), rowIndex = parseInt(b.rowIndex, 10);
  if (!sheetId || !tabName || !Number.isInteger(rowIndex)) { res.status(400).json({ ok: false, error: '줄 정보가 필요합니다.' }); return null; }
  let session = null;
  try { session = verifyReviewerSession(req.headers['x-reviewer-token']); } catch (_) { session = null; }
  if (!session || !session.ownerReviewerId) { res.status(401).json({ ok: false, code: 'REVIEWER_AUTH_REQUIRED', error: '리뷰어 로그인을 다시 확인해주세요.' }); return null; }
  if (await assertReviewerActive(req, res, { ownerReviewerId: session.ownerReviewerId })) return null;
  const owns = await require('../services/reviewerTargetOwnership.service').ownsReviewerTarget({ session, sheetId, tabName, rowIndex });
  if (!owns) { res.status(403).json({ ok: false, code: 'PHOTO_TARGET_FORBIDDEN', error: '이 구매양식의 사진을 볼 권한이 없습니다.' }); return null; }
  return { sheetId, tabName, rowIndex };
}
router.post('/photo-bundle', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const t = await _photoCtx(req, res); if (!t) return;
    const st = await require('../services/photoBundle.service').rowState(pool, t);
    return res.json({ ok: true, ...st });
  } catch (err) { next(err); }
});
router.post('/photo-image', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const t = await _photoCtx(req, res); if (!t) return;
    const svc = require('../services/photoBundle.service');
    let fileId = null;
    try { fileId = await svc.assignedFileId(pool, t, parseInt((req.body || {}).no, 10) || 1); }
    catch (e) { logger.warn(`[submit/photo-image] 배정 조회 실패 — 내주지 않음(fail-closed): ${e.message}`); return res.status(503).json({ ok: false, error: '잠시 뒤 다시 시도해 주세요.' }); }
    if (!fileId) return res.status(404).send('not found');   // 배정 밖 = 드라이브 읽기 0
    try { await svc.sendPhoto(res, fileId, { thumb: (req.body || {}).thumb === true, download: (req.body || {}).download === true, name: `photo-${parseInt((req.body || {}).no, 10) || 1}.jpg` }); }
    catch (e) { logger.warn(`[submit/photo-image] 사진 읽기 실패: ${e.message}`); if (!res.headersSent) res.status(502).json({ ok: false, error: '사진을 불러오지 못했어요. 잠시 뒤 다시 시도해 주세요.' }); }
  } catch (err) { next(err); }
});

/* ═══ ★★ 결정 492 — 리뷰 링크 제출(영수증리뷰·예약리뷰의 리뷰 단계) ═══
   리뷰어가 낸 네이버 리뷰 공유 링크를 서버가 열어(Cloudflare Browser Run) 그 리뷰 카드 사진 + 매장·방문일·인증 수단을 읽고 공고와 맞는지 본다.
   ★ 이 창구는 **사진을 저장하지 않는다** — 돌려받은 사진은 화면이 기존 리뷰 캡처 업로드(`_campReviewCaptureSubmit` → review-upload → submitReview)로 그대로 낸다.
   ★ 사진 길은 서버가 막지 않는다(구버전 화면 · 결정 412·440 「리뷰어를 막지 않음」) — 이 창구의 자동 반려는 **링크 길의 확실한 다름**뿐이다.
   ★ 스위치(app_settings.review_link_capture)·환경변수(REVIEW_CAPTURE_URL/TOKEN)가 없거나 꺼져 있으면 `{ok:true, enabled:false}` — 화면은 링크 칸을 그리지 않는다(= 종전).
   ★ 본인 확인·정지 확인·참여 확정 확인은 영수증/예약 제출 창구와 같은 순서(홀드 토큰 + 소유자 일치 + 참여 확정 뒤). */
async function _reviewLinkCtx(req, res) {
  const b = req.body || {};
  if (await assertReviewerActive(req, res, { phone8: b.loginPhone8 })) return null;   // ★ 결정 450
  let session = null;
  try { session = verifyReviewerSession(req.headers['x-reviewer-token']); } catch (_) { session = null; }
  if (!session || !session.ownerReviewerId) {
    res.status(401).json({ ok: false, code: 'REVIEWER_AUTH_REQUIRED', error: '리뷰어 로그인을 다시 확인해주세요.' });
    return null;
  }
  const loginPhone8 = String(session.loginPhone8 || b.loginPhone8 || '').replace(/\D/g, '').slice(-8);
  const holdCtx = await _authoritativeHold(_campaignHoldCtx(b, loginPhone8));
  if (!holdCtx || !holdCtx.verified) {
    res.status(403).json({ ok: false, code: 'REVIEW_LINK_HOLD_INVALID', error: '참여 내역을 찾을 수 없어요. 새로고침 후 다시 시도해주세요.' });
    return null;
  }
  const kind = holdCtx.receiptPoolId ? 'receipt' : (holdCtx.bookingSlotId ? 'booking' : null);
  if (!kind) { res.status(409).json({ ok: false, code: 'REVIEW_LINK_NOT_SUPPORTED', error: '리뷰 링크로 낼 수 없는 참여예요.' }); return null; }
  if (!require('../utils/workKind').isWorkKindReady(kind)) {
    res.status(409).json({ ok: false, code: 'work_kind_not_ready', error: '이 공고는 아직 제출을 받을 준비가 안 됐어요. 운영자에게 문의해주세요.' });
    return null;
  }
  const { rows: apps } = await pool.query(
    `SELECT ca.status, ca.owner_reviewer_id, ca.campaign_id FROM campaign_applications ca WHERE ca.id = $1`, [holdCtx.applicationId]);
  const app = apps[0];
  if (!app || !app.owner_reviewer_id || String(app.owner_reviewer_id) !== String(session.ownerReviewerId)) {
    res.status(403).json({ ok: false, code: 'REVIEW_LINK_FORBIDDEN', error: '이 참여를 제출할 권한이 없어요.' });
    return null;
  }
  if (app.status !== 'submitted') {
    res.status(409).json({ ok: false, code: 'REVIEW_LINK_NOT_JOINED', error: '참여 확인이 끝난 뒤에 낼 수 있어요. 새로고침해 주세요.' });
    return null;
  }
  const scope = await _resolveCampaignOrderScope({ holdCtx });
  const wt = scope && scope.worktable;
  let seq = null, sheetId = null, tabName = null;
  if (kind === 'receipt') {
    const rp = await require('../services/receiptPool.service').poolForApplication(pool, holdCtx.applicationId);
    if (rp && rp.status !== 'cancelled') { seq = rp.seq; sheetId = rp.sheet_id; tabName = rp.tab_name; }
  } else {
    const slot = await require('../services/bookingSlots.service').slotForApplication(pool, holdCtx.applicationId);
    if (slot) { seq = slot.seq; sheetId = slot.sheet_id; tabName = slot.tab_name; }
  }
  if (!wt || seq == null || wt.sheetId !== sheetId || wt.tabName !== tabName) {
    res.status(409).json({ ok: false, code: 'REVIEW_LINK_TARGET_MISMATCH', error: '작업표를 찾지 못했어요. 담당자에게 알려주세요.' });
    return null;
  }
  return { kind, session, holdCtx, app, target: { sheetId, tabName, rowIndex: Number(seq) } };
}

router.post('/review-link', async (req, res, next) => {
  try {
    const svc = require('../services/reviewLinkCapture.service');
    const sw = await svc.readSwitch(pool);
    if (!sw.on) return res.json({ ok: true, enabled: false });
    const c = await _reviewLinkCtx(req, res);
    if (!c) return;
    const expectedPlace = await svc.expectedPlaceFor(pool, c.kind, c.target.sheetId, c.target.tabName);
    const out = await svc.checkLink({
      db: pool, kind: c.kind, link: (req.body || {}).link, applicationId: c.holdCtx.applicationId, campaignId: String(c.holdCtx.campaignId || ''),
      ownerReviewerId: c.session.ownerReviewerId, target: c.target, expectedPlace,
    });
    res.set('Cache-Control', 'no-store');
    return res.json({ ok: true, enabled: true, ...out });
  } catch (err) {
    next(err);
  }
});

router.post('/order', async (req, res, next) => {
  try {
    const b = req.body;
    // ★ 결정 450 — 정지(·탈퇴) 리뷰어의 구매양식 제출은 로그인표가 아직 유효해도 받지 않는다(동시진행 묶음 포함 · 신원 게이트·원장 쓰기 앞).
    //   동시진행 묶음은 `_submitDualOrder` 가 준비 상태·로그인표를 먼저 본 뒤(준비 전 = DB 0 · 무인증 = DB 0 계약) 거기서 같은 도우미로 막는다.
    if (_isDualOrderBody(b)) return await _submitDualOrder(req, res);
    if (await assertReviewerActive(req, res, { phone8: b && b.loginPhone8 })) return;
    const { sheetId, gid, tabName, orderer, recipient, userId, phone,
            address, bank, account, depositor, price, dateStr, orderNum,
            memo, selectedOptKey, isCoupang, ncMode,
            // ★ 슬롯 매칭 파라미터 (find-slot에서 받은 값)
            slotRowNumber, slotInadName, loginPhone8, loginName } = b;

    /* ★★ 주문자 = 로그인한 리뷰어 이름 (사용자 확정 2026-08-24 · "가" 안)
       ──────────────────────────────────────────────────────────────
       리뷰웹시스템[3버전]에서는 **작업보드의 참여자 칸이 주문자 자리를 대체**한다
       (`sheetlessOrder` 가 참여자 이름을 `loginName || orderer || recipient` 로 정한다).
       그래서 구매양식에서 주문자를 한 번 더 치게 하지 않고 로그인 이름으로 채운다.

       ★ **값이 오면 그 값이 이긴다**(빈 값일 때만 채운다) — 두 경로가 이 규칙에 기댄다:
         ㉮ 인애드명단이 있는 탭 = 리뷰어가 명단에서 고른 이름(그 이름이 행 배정·옵션 잠금의
            근거다 — `buildCandidateRows` 의 인애드 열 매칭) ㉯ 타계정 다건 제출 = 카드마다
            그 명의 이름이 프리필된다. 둘 다 로그인 이름으로 덮으면 기존 동작이 깨진다.
       ★ **로그인 이름이 없으면 채우지 않는다**(레거시·관리자 경유 = 빈 값 그대로).
         ⚠ 그 경로는 애초에 주문자 필수 검증 대상이 아니다 — 아래 검증 블록 전체가
         `if (_idPhone8.length === 8)`(리뷰어 제출) 안에 있다. 이 변경 전과 동일하다
         (가상테스트 실측: loginName 없이 주문자 없이 제출해도 종전처럼 200).
       ★ 이 값 하나를 아래 전 소비처(필수검증·orderData·SSE)가 함께 쓴다 — 한 곳만 쓰면
         "검증은 통과인데 원장은 빈 주문자"로 갈린다. */
    const _orderer = String(orderer || '').trim() || String(loginName || '').trim();

    /* ★★ 결정 475 — 가림(*)이 남은 받는 분·연락처·주소는 **어느 길로 와도** 받지 않는다(서버 최종 거절 · 쓰기 0건).
         공고 참여 구매양식·구매양식 직접 링크·옛 화면·직접 호출 모두 같은 자리에서 한 문장으로 거절한다.
         명의 확인의 「별표 자리 맞추기」는 화면이 펼친 **뒤의 값**이 여기로 오므로 그대로 산다(펼친 뒤에도 별표가 남으면 여기서 거절).
         ★ 이 판정을 빼거나 신원 게이트 뒤로 옮기지 말 것 — 별표 값이 주문 장부로 들어가 중복 판정·리뷰 짝짓기·입금 키가 어긋난다. */
    { const _masked = require('../utils/maskedText').maskedReject({ recipient, phone, address });
      if (_masked) return res.status(400).json({ ok: false, code: _masked.code, field: _masked.field, fields: _masked.fields, error: _masked.error }); }

    // ═══ 신원 게이트: 내정보(사용자명/전화/주소/계좌) 완비 + 제출정보 유사도 검증 ═══
    // - loginPhone8이 있는 리뷰어 제출에만 적용 (레거시/관리자 경유 제출은 통과)
    // - identityConfirmed='true'면 NEED_CONFIRM 단계는 리뷰어가 확인한 것으로 간주(로그만 남김)
    // - ★ fail-open: 게이트 내부 오류는 주문 접수를 막지 않는다 (라이브 핫패스 보호)
    const _idPhone8 = String(loginPhone8 || '').replace(/[^0-9]/g, '').slice(-8);
    // ★ 참여형 홀드 문맥(단일 출처, 063) — 신원게이트 owner 폴백·옵션 서버권위·확정 문맥 공용(1회 계산)
    const holdCtx = await _authoritativeHold(_campaignHoldCtx(b, loginPhone8));
    if (await _assertHoldOwnerActive(req, res, holdCtx, loginPhone8)) return;   // ★ 결정 450 「리뷰 보강」 — 홀드 열쇠만 든 요청도 신청 소유자의 정지를 본다
    /* ★★ 결정 571 — 참여 확인을 DB 때문에 못 했으면 **쓰기 전에** 503(완화 금지). 그대로 진행하면 확인 안 된 문맥이라
         「유효한 참여 문맥이 없어」 400(리뷰어는 자기 자리가 사라진 줄 안다)이 나거나, 홀드 확정 없이 지각 접수로 빠진다.
         화면(search-app.js)은 ok:false 의 문장을 그대로 보이고 입력값을 둔 채 「재제출」 단추를 다시 연다. 행 없음·불일치는 종전 길. */
    if (holdCtx && holdCtx.lookupFailed) {
      return res.status(503).json({ ok: false, code: 'HOLD_CHECK_FAILED', error: '참여 확인이 잠시 안 됐어요. 입력한 내용은 그대로 두고 잠시 후 다시 눌러 주세요.' });
    }
    /* ★★ 결정 509 — 배정일 전 구매양식 차단(사용자 확정 2026-12-18): 블로그 승인 때 정한 구매 날짜 전에는 **쓰기 전에** 409.
         서버 최종 방어 — 화면(work-detail 대기 화면)을 건너뛰고 직접 부른 요청·구버전 화면·열어 둔 탭도 같은 자리에서 막힌다.
         · 유효 홀드(status='applied')만 — 이미 확정된 홀드의 재전송(멱등 통과)·만료·취소(지각 구제)는 이 게이트가 가리지 않는다.
         · 홀드 조회가 실패했거나(holdCtx.verified 아님) 날짜가 없거나 못 읽으면 막지 않는다 — 이 길은 라이브 핫패스라 기존 fail-open 계약 그대로(날짜 없는 종전 24시간 홀드 불변).
         · 판정 = utils/blogPurchaseDate.isPurchaseWait(KST 날짜) 한 곳 — work-detail 과 같은 함수. */
    if (holdCtx && holdCtx.verified && holdCtx.holdStatus === 'applied' && blogPurchaseDate.isPurchaseWait(holdCtx.purchaseDate, new Date())) {
      return res.status(409).json({ ok: false, reason: 'purchase_wait', purchaseDate: holdCtx.purchaseDate, error: blogPurchaseDate.waitError(holdCtx.purchaseDate) });
    }
    // ★ 결정 338 — 동시진행 공고는 일반(단일 구매처) 구매양식으로 받지 않는다(이미 접수된 묶음의 재전송 포함 · 쓰기 0).
    if (holdCtx && holdCtx.verified && holdCtx.dualCampaign) return _dualBundleRequired(res);
    /* ★ 결정 321: Q&A 자리에 묶인 신청은 구매양식으로 받지 않는다 — 구매가 없고, 이 길로 들어오면
         자리(qna_slots)를 모르는 일반 홀드 확정이 되어 그날 자리 줄이 아닌 새 줄이 생긴다.
         제출 창구는 POST /api/submit/qna 하나다(구버전 화면이 구매양식을 띄운 경우 막다른 길 대신 새로고침 안내). */
    if (holdCtx && holdCtx.verified && holdCtx.qnaSlotId) {
      return res.status(409).json({ ok: false, reason: 'qna_use_capture',
        error: 'Q&A 참여는 구매양식이 아니라 문의 캡처로 제출해요. 화면을 새로고침해주세요.' });
    }
    /* ★ 결정 409: 예약 자리에 묶인 신청도 구매양식으로 받지 않는다 — 이 길로 들어오면 자리(booking_slots)를 모르는
         일반 홀드 확정이 되어 고른 날 자리 줄이 아닌 아무 빈 줄에 들어간다. 제출 창구는 POST /api/submit/booking 하나다. */
    if (holdCtx && holdCtx.verified && holdCtx.bookingSlotId) {
      return res.status(409).json({ ok: false, reason: 'booking_use_reservation',
        error: '예약 참여는 구매양식이 아니라 예약내역으로 제출해요. 화면을 새로고침해주세요.' });
    }
    /* ★ 결정 434: 영수증이 배정된 신청도 구매양식으로 받지 않는다 — 이 길로 들어오면 배정된 영수증 줄이 아닌 아무 빈 줄에 들어간다.
         참여 확정 창구는 POST /api/submit/receipt 하나다(리뷰어는 리뷰 캡처만 낸다). */
    if (holdCtx && holdCtx.verified && holdCtx.receiptPoolId) {
      return res.status(409).json({ ok: false, reason: 'receipt_use_join',
        error: '영수증리뷰 참여는 구매양식을 내지 않아요. 화면을 새로고침해주세요.' });
    }
    const orderScope = await _resolveCampaignOrderScope({ sheetId, gid, tabName, holdCtx });
    if (!orderScope) {
      return res.status(400).json({ error: '유효한 참여 문맥이 없어 구매양식을 제출할 수 없습니다.' });
    }
    /* ★ 결정 338 — 공고 참여 없이 낸 구매양식(시트 좌표)이 동시진행 공고의 연결 작업표를 가리키면 받지 않는다.
       판정 = 공용 lifecycle 발견기(discoverDualScope) 단일 출처. 조회 실패는 종전 경로(fail-open · 응답 불변). */
    if (!orderScope.sheetless) {
      let dualTab = false;
      try {
        const found = await require('../services/dualChannelLifecycle.service').discoverDualScope(pool,
          [{ sheetId: String(orderScope.sheetId), tabName: String(orderScope.tabName), tabGid: String(orderScope.gid || '') }]);
        dualTab = found.campaignIds.length > 0;
      } catch (e) { logger.warn(`[submit/order] 동시진행 작업표 판정 실패(종전 경로): ${e.message}`); }
      if (dualTab) return _dualBundleRequired(res);
    }

    // ★★ 홀드 멱등 게이트(중복 원장·중복 시트행 차단) — 일괄 제출(batch) 도입의 선행 조건.
    //   이 홀드는 이미 주문을 하나 만들었다. 그대로 태우면 createOrderLedgerEntry 가
    //   order_submissions 를 새로 INSERT 하고(SAVEPOINT 격리라 홀드 확정이 실패해도 주문은 남는다)
    //   confirmHoldInTx 는 'late' 만 반환한다 → 시트 중복행 + 정원 미차감 + 관제에 흔적 없는 고아 주문.
    //   ★ ok:true 로 돌려주는 것이 핵심 — "실패"로 보이면 리뷰어가 또 누른다.
    //   ★ fail-open 유지: 위 조회가 실패하면 doneKind 가 없어 이 분기에 도달하지 않는다.
    //   ★ 레거시·비참여형·nc모드·관리자 경유 제출은 holdCtx 자체가 null 이라 무영향.
    if (holdCtx && holdCtx.doneKind) {
      logger.info(`[submit/order] 멱등 통과(이미 접수된 홀드) app=${holdCtx.applicationId} ` +
        `kind=${holdCtx.doneKind} os=${holdCtx.doneOrderId}`);
      const captureSession = await _issueCaptureSession(
        holdCtx.doneOrderId,
        orderScope.worktable || orderScope,
        'order_retry'
      );
      return res.json({
        ok: true, alreadySubmitted: true, dbSaved: true, sheetsWritten: false, queued: false,
        orderSubmissionId: holdCtx.doneOrderId, mirrorStatus: holdCtx.doneMirrorStatus || '',
        captureSession,
        campaignHold: holdCtx.doneKind,     // 'confirmed' | 'late' — 부모 화면이 거짓말하지 않게
      });
    }

    /* ★★ 결정 230 — 고른 상품 ≠ 실제 산 상품(사용자 확정 2026-10-12: 잘못 구매는 제출 불가).
       캡처에서 읽은 상품(화면이 보낸 AI 판독값)이 공고의 **다른 상품 하나**를 분명히 가리키면, 아무것도 쓰기 전에
       "잘못 구매한 것 같아요"로 실제로 산 상품을 묻는다(PRODUCT_MISMATCH).
       · 리뷰어가 **다른 상품**을 샀다고 답함(confirmedProductKey ≠ 홀드 상품) → 잘못 구매 = 제출 불가(PRODUCT_WRONG_PURCHASE) + 이상로그.
       · 리뷰어가 **고른 상품**을 샀다고 답함 → AI 가 잘못 읽은 것으로 보고 종전대로 접수 + 이상로그(warn — 담당자 확인용).
       ★ 홀드 상품은 바꾸지 않는다 — 참여 기록·원장의 상품은 언제나 참여할 때 고른 상품.
       ★ 판독값 없음·못 맞춤·조회 실패 = 종전 동작(fail-open). 옛 화면은 판독값을 보내지 않아 무변화.
       ★ 위 멱등 게이트 **뒤**에 둔다 — 이미 접수된 홀드의 재전송을 다시 묻지 않는다.
       ★ 결정 236 ④ — "고른 상품이 맞다"고 답했는데 결제금액이 다른 상품 하나의 가격이면 한 번 더 묻는다(PRODUCT_PRICE_RECHECK · 쓰기 0).
         다시 확인하고도 맞다(priceRecheckAck)면 접수 + 이상로그(capture_price_mismatch_confirmed). */
    /* ★★ 결정 319 — 캡처 확인 🚩(작업보드 내부만). 리뷰어가 「고른 상품·개수가 맞다」고 답했지만 AI 가 캡처에서 다른 상품·개수를
       분명히 읽은 주문, 결제금액이 공고 금액과 다른 주문을 접수하되 담당자가 캡처를 보게 남긴다(order_submissions.capture_flags). */
    const captureFlags = [];
    /* ★★ 결제금액 규칙(2026-12-07) — 화면이 보낸 판독 부품(productCapturePayment)을 **같은 계산(capturePayment 단일 출처)**으로 다시 돌려
       ① 캡처의 상품금액(배송비 뺀 값) = captureItemPrice → 아래 상품·개수·금액 차이 판정이 「공고 금액이 상품가만인 작업」에서 오경고를 내지 않게
       ② 작업 설정(배송비 조건)과 화면 배송비가 다르면 직원용 표시(shipping_differs)를 남긴다(막지 않는다 · 새 판정 사본 없음).
       ★ 화면이 보낸 값이라 믿는 용도가 아니다(직원용 표시 한 줄 · 오경고 방지뿐). 못 읽음·조회 실패 = 종전 판정(fail-open). */
    let captureItemPrice = '';
    let shippingDiffers = null;
    try {
      const cp = require('../services/capturePayment.service');
      if (b.productCapturePayment) {
        const loaded = await cp.loadSettings({ holdCtx, sheetId: orderScope.sheetId, tabName: orderScope.tabName });
        // 결정 554 — 공고 금액은 화면이 보낸 캡처 금액과 재계산 값이 같을 때만 태운다(옛 화면의 금액 차이 알림을 끄지 않는다).
        const notice = await cp.loadNoticeAmounts({ holdCtx, sheetId: orderScope.sheetId, tabName: orderScope.tabName });
        const stg = cp.settingsForSubmit(b, loaded, notice);
        // 판독 지문 대조(Codex 리뷰 2026-12-08) — 부품이 **지금 제출하는 캡처의 판독**에서 나온 것인지: 부품에 찍힌 판독 지문(imageHash)이
        //   명의 승인 서명의 지문과 다르면(사진을 바꿨는데 이전 사진의 부품이 남은 경우) 부품을 버린다(= 종전 판정). 어느 한쪽에 지문이 없으면 대조할 수 없어 그대로 둔다(옛 화면 호환).
        let partsStale = false;
        try {
          const pb = typeof b.productCapturePayment === 'string' ? JSON.parse(b.productCapturePayment) : b.productCapturePayment;
          const partsHash = pb && typeof pb === 'object' ? String(pb.imageHash || '') : '';
          const approvedHash = partsHash ? reviewerOrderIdentity.readApprovalImageHash(b.identityApprovalToken) : '';
          partsStale = !!(partsHash && approvedHash && partsHash !== approvedHash);
        } catch (_) { partsStale = false; }
        if (partsStale) logger.warn('[submit/order] 결제금액 부품의 판독 지문이 제출 캡처와 달라 버립니다(종전 판정)');
        const rc = partsStale ? null : cp.recomputeFromBody(b, stg);
        if (rc) {
          captureItemPrice = rc.itemAmount || '';
          if (rc.flags.includes('shipping_differs')) shippingDiffers = { setting: cp.settingLabel(stg), screen: rc.shippingScreen == null ? 0 : rc.shippingScreen, paid: rc.price };
        }
      }
    } catch (e) { logger.warn(`[submit/order] 결제금액 부품 재계산 실패(무시 — 종전 판정): ${(e && e.message) || e}`); }
    if (shippingDiffers) captureFlags.push(require('../services/capturePayment.service').shippingDiffersFlag(shippingDiffers));
    if (holdCtx && holdCtx.verified && holdCtx.optionKey) {
      const pv = require('../services/productMismatchVerify.service');
      const captureText = [b.productCaptureName, b.productCaptureOption]
        .map(v => String(v == null ? '' : v).slice(0, 300).trim()).filter(Boolean).join(' ');
      const captureOption = String(b.productCaptureOption == null ? '' : b.productCaptureOption).slice(0, 300).trim();
      const decision = await pv.decideAtSubmit({ holdCtx, captureText, captureOption, capturePrice: b.productCapturePrice, captureItemPrice, confirmedKey: b.confirmedProductKey,
        priceAck: b.priceRecheckAck === true || b.priceRecheckAck === 'true' });
      if (decision.action === 'prompt') {
        return res.json({
          ok: false, code: 'PRODUCT_MISMATCH', basis: decision.basis, paid: decision.paid || 0, chosen: decision.chosen, captured: decision.captured,
          error: decision.basis === 'price'
            ? `캡처의 결제금액 ${Number(decision.paid).toLocaleString('ko-KR')}원이 참여할 때 고른 「${decision.chosen.label}」가 아니라 「${decision.captured.label}」 가격과 같아요. 실제로 산 상품을 골라 주세요.`
            : `참여할 때 고른 상품은 「${decision.chosen.label}」인데 캡처에는 「${decision.captured.label}」로 보여요. 실제로 산 상품을 골라 주세요.`,
        });
      }
      if (decision.action === 'recheck') {
        // 옛 화면(이 코드를 모름)은 이 문구를 실패 알림으로 보여 주고 제출을 멈춘다 — 새로고침하면 다시 묻는 창이 뜬다.
        return res.json({
          ok: false, code: 'PRODUCT_PRICE_RECHECK', paid: decision.paid, chosen: decision.chosen, captured: decision.captured,
          error: decision.error + ' (화면을 새로고침한 뒤 다시 제출해 주세요)',
        });
      }
      if (decision.action === 'wrong' || decision.action === 'keep') {
        const _priceKeep = decision.action === 'keep' && !!decision.priceOther;
        logAbnormal({
          flow: 'order_submit',
          step: decision.action === 'wrong' ? 'wrong_product_purchase' : (_priceKeep ? 'capture_price_mismatch_confirmed' : 'capture_product_differs_confirmed'),
          category: 'validation', source: 'server', severity: 'warn',
          // 같은 상품 쌍이라도 신청마다 따로 남긴다(지문은 숫자를 지우므로 신청 번호를 key 로 — Codex 리뷰)
          fingerprintKey: decision.action === 'wrong' ? '' : 'app-' + holdCtx.applicationId,
          error: new Error(decision.action === 'wrong'
            ? `잘못 구매로 제출 막음 — 고른 상품 「${decision.chosen.label}」 · 산 상품 「${decision.bought.label}」`
            : _priceKeep
              ? `결제금액 ${Number(decision.paid || 0).toLocaleString('ko-KR')}원이 다른 상품 가격인데 리뷰어가 다시 확인하고도 고른 상품이 맞다고 함 — 고른 「${holdCtx.optionKey}」 · 금액이 같은 「${decision.priceOther}」${decision.capturedKey ? ` · 캡처 「${decision.capturedKey}」` : ''} · 신청 #${holdCtx.applicationId}`
              : `캡처는 다른 상품으로 읽혔으나 리뷰어가 고른 상품이 맞다고 확인 — 고른 「${holdCtx.optionKey}」 · 캡처 「${decision.capturedKey || '?'}」 · 신청 #${holdCtx.applicationId}`),
          context: { campaignId: holdCtx.campaignId, applicationId: holdCtx.applicationId, sheetId, tabName,
                     loginPhone8: _idPhone8 ? '***' + _idPhone8.slice(-4) : '' },
        });
        if (decision.action === 'wrong') {
          return res.json({ ok: false, code: 'PRODUCT_WRONG_PURCHASE', chosen: decision.chosen, bought: decision.bought, error: decision.error });
        }
        // 결정 319 — AI 가 다른 상품을 읽었거나(글자) 결제금액이 다른 상품 가격인데 리뷰어가 「맞다」고 한 주문 = 🚩 상품 확인 필요.
        const _otherSeen = decision.capturedKey || decision.priceOther || '';
        if (_otherSeen) captureFlags.push({ code: 'product_differs', chosen: String(holdCtx.optionKey), captured: String(_otherSeen), paid: Number(decision.paid) || 0 });
      }
    }

    /* ★★ 결정 289 ③-다(사용자 확정 2026-10-26 「가」) — 고른 개수와 다른 개수를 샀는가. 상품 판정을 통과한 뒤에만 본다(쓰기 0).
       결제금액이 고른 개수의 단계 금액이 아니라 **같은 상품의 다른 개수 하나**의 금액과 정확히 같으면 묻는다(PRODUCT_QTY_MISMATCH).
       · "고른 개수를 샀어요"(confirmedPurchaseQty = 고른 개수) → 접수 + 이상로그(capture_qty_mismatch_confirmed — 담당자 확인용).
       · "다른 개수를 샀어요" → 상품 잘못 구매와 같게 제출 불가(PRODUCT_WRONG_PURCHASE) + 이상로그(wrong_qty_purchase).
       ★ 단계 없음·금액 모름·판정 실패 = 종전대로 접수(fail-open). 스위치 CAMPAIGN_PRODUCT_VERIFY=0 · CAMPAIGN_QTY_TIERS=0 이면 보지 않는다. */
    if (holdCtx && holdCtx.verified && holdCtx.purchaseQty != null && holdCtx.qtyTierAmount) {
      const pv = require('../services/productMismatchVerify.service');
      const qd = await pv.decideQtyAtSubmit({ holdCtx, capturePrice: b.productCapturePrice, confirmedQty: b.confirmedPurchaseQty, captureItemPrice });
      if (qd.action === 'prompt') {
        // 옛 화면(이 코드를 모름)은 이 문구를 실패 알림으로 보여 주고 제출을 멈춘다 — 새로고침하면 묻는 창이 뜬다.
        return res.json({
          ok: false, code: 'PRODUCT_QTY_MISMATCH', paid: qd.paid, chosen: qd.chosen, captured: qd.captured,
          error: `참여할 때 ${qd.chosen.label}를 고르셨는데, 결제금액 ${Number(qd.paid).toLocaleString('ko-KR')}원은 ${qd.captured.label} 결제금액이에요. 실제로 산 개수를 골라 주세요. (화면을 새로고침한 뒤 다시 제출해 주세요)`,
        });
      }
      if (qd.action === 'wrong' || qd.action === 'keep') {
        logAbnormal({
          flow: 'order_submit',
          step: qd.action === 'wrong' ? 'wrong_qty_purchase' : 'capture_qty_mismatch_confirmed',
          category: 'validation', source: 'server', severity: 'warn',
          fingerprintKey: qd.action === 'wrong' ? '' : 'app-' + holdCtx.applicationId,
          error: new Error(qd.action === 'wrong'
            ? `고른 개수와 다르게 구매해 제출 막음 — 고른 ${qd.chosen.label} · 산 ${qd.bought.label}${holdCtx.optionKey ? ` · 상품 「${holdCtx.optionKey}」` : ''}`
            : `결제금액 ${Number(qd.paid || 0).toLocaleString('ko-KR')}원이 ${qd.captured.label} 금액인데 리뷰어가 고른 ${qd.chosen.label}가 맞다고 함${holdCtx.optionKey ? ` — 상품 「${holdCtx.optionKey}」` : ''} · 신청 #${holdCtx.applicationId}`),
          context: { campaignId: holdCtx.campaignId, applicationId: holdCtx.applicationId, sheetId, tabName,
                     loginPhone8: _idPhone8 ? '***' + _idPhone8.slice(-4) : '' },
        });
        if (qd.action === 'wrong') {
          return res.json({ ok: false, code: 'PRODUCT_WRONG_PURCHASE', chosen: qd.chosen, bought: qd.bought, error: qd.error });
        }
        // 결정 319 — 결제금액이 다른 개수의 금액인데 리뷰어가 고른 개수가 맞다고 한 주문 = 🚩 개수 확인 필요.
        captureFlags.push({ code: 'qty_differs', chosen: qd.chosen.label, captured: qd.captured.label, paid: Number(qd.paid) || 0 });
      }
    }

    /* ★★ 2026-10-02 B안 — 구매양식 링크로 들어온 리뷰어가 고른 **상품**.
         홀드가 있으면 홀드 값이 이긴다(서버 권위 · 종전 그대로). 홀드가 없을 때만 화면 값을 받되,
         **그 작업의 상품 선택지에 있는 값만** 받는다(resolveProductLabel 정확·포함 일치 — 지어낸 값 차단).
         ★ 못 맞추거나 조회가 실패하면 '' = 종전 동작(상품을 모른 채 접수) — 제출을 막지 않는다
           (구버전 화면·배포 순서 차이에서 접수가 끊기면 안 된다. 고르기 강제는 화면이 한다). */
    let formPickedProduct = '';
    let formCaptureProduct = '';
    let formChoices = null;   // 결정 252: 아래 정원 판정이 같은 선택지를 다시 읽지 않게
    if (!(holdCtx && holdCtx.productName) && (b.selectedProduct || b.productCaptureName)) {
      try {
        const so = require('../services/sheetlessOrder.service');
        const choices = await so.listProductChoices(pool, orderScope.sheetId, orderScope.tabName);
        formChoices = choices;
        if (choices.length) {
          formPickedProduct = so.resolveProductLabel(String(b.selectedProduct || '').slice(0, 300), choices);
          formCaptureProduct = so.resolveProductLabel(String(b.productCaptureName || '').slice(0, 300), choices);
        }
      } catch (pickErr) {
        logger.warn(`[submit/order] 상품 선택 확인 실패 — 종전대로 접수: ${pickErr.message}`);
      }
    }
    /* ★★ 결정 252 — 정원이 찬 상품은 구매양식(공고 참여 없이 바로 낸 구매)으로 받지 않는다(사용자 확정 2026-10-15
         "모집이 끝났다면 수용하지 않게 · 이미 샀다면 그대로 제출하지 못하도록" — 결정 242·243 의 "막지 않음"을 이 경우만 뒤집는다).
       ★ **아무것도 쓰기 전에** 판정한다 — 신원 확인(타계정 정보 보강·관찰 기록)보다 앞(코드리뷰). 원장·작업표·캡처 세션 0.
         판정은 양식 안내와 같은 함수(orderFormOptionFull.submitBlock — 참여 버튼과 같은 셈 · 본인 자리·같은 구매 제외 · 1.5초 넘기면 받음).
       ★ 홀드 문맥이 있는 제출(공고 참여)·네이버+쿠팡 모드는 대상 아님. 상품을 정할 수 없거나 조회 실패면 받는다(작업보드 ⚠ 가 잡는다).
       ★ 막힌 시도는 담당자 확인 기록(reviewer_event_logs · order_option_full_blocked)에 남긴다 — 이미 결제한 사람의 문의를 찾을 수 있게(같은 연락처·주문번호는 10분에 한 번). */
    if (!holdCtx && !ncMode) {
      const ofs = require('../services/orderFormOptionFull.service');
      const blocked = await ofs.submitBlock(pool, { sheetId: orderScope.sheetId, tabName: orderScope.tabName, gid: orderScope.gid || gid || '',
        picked: formPickedProduct, choices: formChoices, phones: [loginPhone8, phone], orderNum });
      if (blocked) {
        logger.warn(`[submit/order] 정원 찬 상품 접수 거절 camp=${blocked.campaignId} 상품=${blocked.name} p8=${String(loginPhone8 || '').slice(-4)}`);
        const _blkP8 = String(loginPhone8 || phone || '').replace(/[^0-9]/g, '').slice(-8);
        pool.query(`SELECT 1 FROM reviewer_event_logs WHERE event_type = 'order_option_full_blocked' AND phone8 = $1
                     AND COALESCE(context->>'orderNum','') = $2 AND occurred_at > NOW() - INTERVAL '10 minutes' LIMIT 1`,
          [_blkP8, String(orderNum || '').slice(0, 60)])
          .then(({ rows }) => rows.length ? null : require('../services/reviewerEventLog.service').logReviewerEvent({
          sheetId: orderScope.sheetId, tabName: orderScope.tabName,
          reviewerName: String(loginName || recipient || ''), phone8: _blkP8,
          eventType: 'order_option_full_blocked', severity: 'warn',
          message: `『${orderScope.tabName}』에 ${String(loginName || recipient || '리뷰어')} 리뷰어가 정원이 찬 상품(${blocked.name})으로 구매양식을 내려다 접수가 막혔습니다.`,
          context: { product: blocked.name, campaignId: blocked.campaignId, orderNum: String(orderNum || '').slice(0, 60), price: String(price || '').slice(0, 30) },
        }))
          .catch(e => logger.warn(`[submit/order] 접수 거절 기록 실패(무시): ${e.message}`));
        return res.json({ ok: false, code: 'OPTION_FULL', product: blocked.name, campaignId: blocked.campaignId, error: ofs.BLOCK_MESSAGE });
      }
    }

    const _newIdentityGate = reviewerOrderIdentity.isEnabled() && !!(holdCtx && holdCtx.verified);
    let verifiedIdentityBinding = null;
    let firstCaptureImageHash = '';   // 결정 300 — 첫 장 지문(명의 승인 서명) · 두 번째 장이 같은 사진이면 직원 확인 요청을 열지 않는다
    if (_newIdentityGate) {
      try {
        const reviewerToken = req.headers['x-reviewer-token'];
        if (!reviewerToken) {
          return res.status(401).json({ ok: false, code: 'REVIEWER_AUTH_REQUIRED', error: '리뷰어 로그인이 만료되었습니다. 다시 로그인해주세요.' });
        }
        const reviewerSession = verifyReviewerSession(reviewerToken);
        const _reqFields = [
          [_orderer, '주문자'], [userId, '아이디'], [recipient, '수취인'], [phone, '연락처'],
          [address, '배송주소'], [bank, '은행'], [account, '계좌'], [depositor, '예금주'], [price, '결제금액'],
        ];
        const _emptyFields = _reqFields.filter(([v]) => !String(v || '').trim()).map(([, label]) => label);
        if (_emptyFields.length) {
          return res.status(400).json({ ok: false, code: 'FIELDS_REQUIRED', error: `필수 항목이 비어 있습니다: ${_emptyFields.join(', ')}` });
        }
        const verifiedIdentity = await reviewerOrderIdentity.verifyApprovalForSubmission({
          ...b,
          campaignApplicationId: holdCtx.applicationId,
          campaignId: holdCtx.campaignId,
          holdToken: holdCtx.holdToken,
          recipient, phone, address,
        }, reviewerSession);
        firstCaptureImageHash = String((verifiedIdentity.approval && verifiedIdentity.approval.imageHash) || '');
        verifiedIdentityBinding = {
          ownerReviewerId: verifiedIdentity.context.owner.id,
          participantIdentityId: verifiedIdentity.context.selected.participantIdentityId || null,
          participantIdentityKeyHash: verifiedIdentity.approval.selectedIdentityHash,
          // 결정 221 — 게이트가 확정한 명의의 카드 번호. 못 골랐으면 칸 자체를 싣지 않는다 →
          //   원장이 신청행 카드(두 소유자 같을 때)를 쓴다. null 을 실으면 이미 아는 카드가 버려진다(Codex P2).
          ...(verifiedIdentity.context.selected.cardId ? { participantCardId: verifiedIdentity.context.selected.cardId } : {}),
        };
      } catch (gateErr) {
        if (gateErr instanceof reviewerOrderIdentity.ReviewerOrderIdentityError) {
          return res.status(gateErr.status || 400).json({ ok: false, code: gateErr.code, error: gateErr.message });
        }
        if (gateErr && ['JsonWebTokenError', 'TokenExpiredError', 'NotBeforeError'].includes(gateErr.name)) {
          return res.status(401).json({ ok: false, code: 'REVIEWER_AUTH_INVALID', error: '리뷰어 로그인이 만료되었거나 유효하지 않습니다.' });
        }
        logger.error(`[order-identity] 새 명의 게이트 오류(차단): ${gateErr.message}`);
        return res.status(503).json({ ok: false, code: 'IDENTITY_GATE_UNAVAILABLE', error: '명의 확인을 완료할 수 없습니다. 잠시 후 다시 시도하거나 수동 확인해주세요.' });
      }
    } else if (_idPhone8.length === 8) {
      try {
        const { participationProfileMissing, resolveOrderIdentity } = require('../services/identity.service');
        let { rows: _rvRows } = await pool.query(
          `SELECT id, name, phone, phone8, address, bank_name, bank_account, account_holder, sub_accounts
           FROM reviewers WHERE phone8 = $1 LIMIT 1`, [_idPhone8]
        );
        // ★ 타계정(063): 로그인 p8로 reviewers 행이 없으면(독립번호 타계정의 서브 로그인 세션 — verifyReviewer
        //   sub 매칭) 홀드의 owner_phone8로 "소유자" 행을 역조회해 게이트를 계속 수행 — 조용한 게이트 스킵 봉합.
        //   소유권 검증(campaign+명의 phone8+hold_token 정확일치) 통과 홀드에만. fail-open 원칙 유지(try 내부).
        if (!_rvRows.length && holdCtx) {
          const owner = await pool.query(
            `SELECT r.id, r.name, r.phone, r.phone8, r.address, r.bank_name, r.bank_account, r.account_holder, r.sub_accounts
               FROM campaign_applications ca JOIN reviewers r ON r.phone8 = ca.owner_phone8
              WHERE ca.id = $1 AND ca.campaign_id = $2 AND ca.phone8 = $3
                AND ca.hold_token = $4 AND ca.hold_token <> '' AND ca.owner_phone8 IS NOT NULL
              LIMIT 1`,
            [holdCtx.applicationId, holdCtx.campaignId, holdCtx.phone8, holdCtx.holdToken]);
          _rvRows = owner.rows; // 소유자 프로필 기준 → 타계정 명의는 SUB 판별·자동보강 경로 그대로
        }
        if (_rvRows.length > 0) {
          const _rv = _rvRows[0];
          if (typeof _rv.sub_accounts === 'string') {
            try { _rv.sub_accounts = JSON.parse(_rv.sub_accounts); } catch (_) { _rv.sub_accounts = []; }
          }
          if (!Array.isArray(_rv.sub_accounts)) _rv.sub_accounts = [];

          const _missing = participationProfileMissing(_rv);   // 주소는 주문 칸 필수값으로 받는다(결정 181)
          if (_missing.length > 0) {
            return res.json({
              ok: false, code: 'PROFILE_INCOMPLETE', profileMissing: _missing,
              error: `내정보 미등록 항목이 있어 제출할 수 없습니다: ${_missing.join(', ')}. 리뷰어 홈 > 내정보에서 등록해주세요.`,
            });
          }

          // ★ 서버측 필수필드 검증 (주문번호·비고 제외 전 필드 — 리뷰어 제출에만 적용, 프론트 우회 차단)
          const _reqFields = [
            [_orderer, '주문자'], [userId, '아이디'], [recipient, '수취인'], [phone, '연락처'],
            [address, '배송주소'], [bank, '은행'], [account, '계좌'], [depositor, '예금주'], [price, '결제금액'],
          ];
          const _emptyFields = _reqFields.filter(([v]) => !String(v || '').trim()).map(([, l]) => l);
          if (_emptyFields.length > 0) {
            return res.json({
              ok: false, code: 'FIELDS_REQUIRED',
              error: `필수 항목이 비어 있습니다: ${_emptyFields.join(', ')} (주문번호·비고 외 전 항목 필수)`,
            });
          }

          // ★ mode:'submit' = Gemini 미사용(핫패스 지연/비결정성 차단 — Gemini는 precheck 전용),
          //   uncertain은 통과·mismatch만 차단. identityConfirmed면 주소/계좌 상세대조 생략(분류만).
          // 결정 226 — 본계정 추가 배송지(합친 타계정 주소)도 등록 주소로 대조한다. 조회 실패는 빈 목록(종전 동작).
          _rv.deliveryAddresses = await require('../services/reviewerIdentityFold.service').loadDeliveryAddresses(pool, _rv.id);
          const _verdict = await resolveOrderIdentity(_rv, {
            recipient, phone, address, bank, account, depositor,
            extractedRecipient: b.extractedRecipient || '',
            extractedPhone: b.extractedPhone || '',
            extractedAddress: b.extractedAddress || '',
          }, { mode: 'submit', skipDetailChecks: String(b.identityConfirmed) === 'true' });

          if (_verdict.status === 'NEED_SUB_REGISTER') {
            // 결정 224 — 관찰: 제출 관문이 타계정 등록을 요구한 횟수(기다리지 않음·실패 무시)
            try { require('../services/identityRules.service').recordEvent({ source: 'order_submit', ownerId: _rv.id, code: 'order_need_sub_register' }); } catch (_) { /* noop */ }
            return res.json({
              ok: false, code: 'NEED_SUB_REGISTER',
              identity: _verdict.identity, reasons: _verdict.reasons,
              error: '내 정보와 다른 정보가 감지되었습니다. 타계정으로 등록 후 제출해주세요.',
            });
          }
          if (_verdict.status === 'NEED_CONFIRM') {
            return res.json({
              ok: false, code: 'NEED_CONFIRM',
              identity: _verdict.identity, reasons: _verdict.reasons,
              error: '등록된 내정보와 달라 보이는 항목이 있습니다: ' + _verdict.reasons.join(' / '),
            });
          }
          // 리뷰어가 경고 확인 후 제출(identityConfirmed) — 통과시키되 이상로그로 관리자 가시성 확보
          if (String(b.identityConfirmed) === 'true') {
            logAbnormal({
              flow: 'order_submit', step: 'identity_confirm_override', category: 'validation', source: 'server', severity: 'warn',
              error: new Error('신원 유사도 경고 확인 후 제출 (리뷰어 확인 완료)'),
              context: { sheetId, tabName, loginPhone8: _idPhone8, recipient: recipient || '' },
            });
          }
          // SUB 매칭 시 타계정의 빈 주소/계좌 자동 보강 (best-effort)
          if (_verdict.status === 'SUB' && _verdict.subIndex >= 0 && _rv.id) {
            try {
              // ★ 조각 2-2(결정 177): 잠금 → 다시 읽기 → **이름+번호로 대상 재지목** → 빈 칸만 채움 → id 로 저장.
              //   종전: 잠금 없이 읽은 배열을 통째로 phone8 로 덮어써 동시 저장(내정보)이 사라지고,
              //   그 사이 목록이 바뀌면 칸 순번이 남을 가리켰다.
              const _target = _rv.sub_accounts[_verdict.subIndex] || {};
              const _mainAcctDigits = String(_rv.bank_account || '').replace(/[^0-9]/g, '');
              const _orderAcctDigits = String(account || '').replace(/[^0-9]/g, '');
              const _res = await mutateSubAccounts(_rv.id, (subs) => {
                const i = findSubIndex(subs, _target.name, _target.phone);
                if (i < 0) return null; // 그 사이 사라졌거나 같은 명의가 둘 — 추측해서 쓰지 않는다
                const sub = subs[i];
                let dirty = false;
                if (!String(sub.address || '').trim() && (b.extractedAddress || address)) {
                  sub.address = String(b.extractedAddress || address).trim(); dirty = true;
                }
                // 계좌 보강은 "본인 공통계좌와 다른 계좌"일 때만 (본인 계좌로 입금받는 흐름을
                // 타계정 전용계좌로 오기록하지 않도록)
                if (!String(sub.bankAccount || '').trim() && _orderAcctDigits && _orderAcctDigits !== _mainAcctDigits) {
                  sub.bankName = sub.bankName || bank || '';
                  sub.bankAccount = account;
                  sub.accountHolder = sub.accountHolder || depositor || '';
                  dirty = true;
                }
                return dirty ? subs : null;
              }, { source: 'order_enrich' });
              if (_res.changed) {
                logger.info(`[order-identity] 타계정 자동보강: ${_idPhone8} ${_target.name || ''}`);
                // 결정 224 — 관찰: 구매양식이 타계정 빈칸을 스스로 채운 횟수
                try { require('../services/identityRules.service').recordEvent({ source: 'order_submit', ownerId: _rv.id, code: 'order_enrich_sub', subIndex: _verdict.subIndex }); } catch (_) { /* noop */ }
              }
            } catch (enrichErr) {
              logger.warn(`[order-identity] 타계정 자동보강 실패(무시): ${enrichErr.message}`);
            }
          }
        }
      } catch (gateErr) {
        // fail-open: 게이트 오류는 접수를 막지 않는다
        logger.warn(`[order-identity] 신원 게이트 오류(통과 처리): ${gateErr.message}`);
      }
    }

    // ★ 참여형 옵션 서버권위(061, PRD §05): 홀드에 저장된 option_key를 selectedOptKey로 강제.
    //   화면 값 조작·낡은 표시로 다른 옵션이 기록되는 것을 차단(행배정·시트기입·dedup 모두 이 값 기준).
    //   fail-open: 조회 실패/미참여/옵션없는 홀드는 클라이언트 값 유지(라이브 핫패스 무영향).
    //   ※ 잔여 TOCTOU(레드 #1): 이 읽기는 확정 락 밖이라, 제출 처리 중 다른 탭이 change-option으로 옵션을
    //     바꾸면 시트=옛옵션·DB홀드=새옵션 불일치가 이론상 가능. 2단계 UI 계약으로 봉합 = 옵션변경은
    //     부모(campaign.html)에서만 가능하고 변경 시 구매양식 iframe을 재로드해 인플라이트 제출을 파기한다
    //     (같은 페이지라 동시 진행 불가). change-option UI 미연동인 1단계에서는 도달 불가.
    //   ※ 값 자체는 위 _authoritativeHold(hold_token 기준 1회 조회)가 이미 읽어 왔다 — 왕복 순증 0.
    let effectiveOptKey = selectedOptKey;
    if (holdCtx && holdCtx.optionKey) effectiveOptKey = holdCtx.optionKey;

    // ★★ 134 복합 작업 — 시트 옵션 칸에 쓸 값과 홀드 대조값을 구분한다.
    //   옵션 없는 상품(unit_kind='product')의 선택 단위 키는 **상품명**이라, 그대로 시트 '옵션' 칸에
    //   쓰면 8/3 "상품명이 리뷰옵션 칸을 덮은" 사고가 그대로 재현된다. 그래서 시트로 나가는 값만 비운다.
    //   ★ 빈 값 = "안 고름" 과 같은 경로 = orderLedger 의 existingOptionKeyAt 가 배정 행의 기존
    //     옵션값을 되쓴다(칸을 지우지 않는다 — 7/31 규율).
    //   ★ 홀드 대조(expectedOptKey)는 **원래 단위 키 그대로** 넘긴다 — 비우면 정상 건마다 옵션
    //     드리프트 warn 이 떠 관제 신호가 늑대소년이 된다.
    const sheetOptKey = (holdCtx && holdCtx.unitKind === 'product') ? '' : effectiveOptKey;

    // ★ 101: 블로그 주소는 **홀드에서 읽은 서버값만** 싣는다(요청 본문 미신뢰 — 옵션과 같은 규율).
    //   홀드가 없거나(레거시·관리자 경유) 리뷰체험단이면 undefined = 시트 '블로그URL' 칸 무접촉.
    /* ★★ 구매일자가 빈 채로 오면 서버가 오늘(KST)을 채운다 — 관리자 수기 주문과 **같은 함수**(manualOrder.todayKstDateStr).
       빈 문자열은 매퍼가 "그 칸을 지우는 쓰기"로 내보내(결정 017 — 공유 매퍼는 고치지 않는다) 작업표에 미리 적힌
       구매일자를 지우고, 날짜별 계획 물량 계산까지 틀어진다(2026-10-08 E2E 실측). 리뷰어 화면은 항상 오늘 날짜를 보내므로
       정상 제출은 무변화 — 화면을 거치지 않은 제출·옛 화면만 구제한다.
       ★★ 결정 248: 구매일자는 **항상 서버의 오늘(KST)** 이다 — 화면이 보낸 값은 쓰지 않는다. 화면 값은 리뷰어
       휴대폰 시계로 만든 것이라, 시계가 늦거나 시간대가 다르면 자정 직후 제출이 **전날**로 적힌다(2026-10-14 실측:
       0시 14분 제출이 10/13 으로 기록 → 공고 카드 "표 9 / 10" 인데 오늘 모집 완료). 하루 정원·작업표 오늘 채움은
       서버 KST 날짜로 세므로, 구매일자도 같은 시계를 써야 둘이 갈리지 않는다. 다르면 로그만 남긴다. */
    const effectiveDateStr = require('../services/manualOrder.service').todayKstDateStr();
    const _clientDateStr = String(dateStr == null ? '' : dateStr).trim();
    if (_clientDateStr && _clientDateStr.replace(/\s+/g, '') !== effectiveDateStr.replace(/\s+/g, '')) {
      logger.warn(`[submit/order] 화면 구매일자(${_clientDateStr})가 서버 오늘(${effectiveDateStr})과 달라 서버 날짜로 기록 — 리뷰어 기기 시계 확인`);
    }
    const orderData = { orderer: _orderer, recipient, userId, phone, address, bank, account, depositor, price, dateStr: effectiveDateStr, orderNum, memo,
                        selectedOptKey: sheetOptKey, blogUrl: (holdCtx && holdCtx.blogUrl) || '',
                        /* ★ 138 — 리뷰어가 고른 **상품**은 옵션과 별개의 칸(「상품」)에 적는다.
                           옵션 칸을 비우는 위 규율은 그대로 두고, 사라지던 값을 여기로 흘려보낸다. */
                        selectedProduct: (holdCtx && holdCtx.productName) || formPickedProduct || '',
                        /* 결정 245 — 캡처에서 AI 가 읽은 배송메세지. 서버 서명에서만 꺼내고, 서명의 주문번호가 이 제출의 주문번호와 같을 때만(없거나 틀리면 '' · 제출은 막지 않는다). */
                        /* 결정 288 — 첫 장에 배송메세지가 없으면(잘림) 두 번째 장에서 읽은 서명을 쓴다. 규칙은 같다(주문번호 일치 · 실패해도 제출은 막지 않음). */
                        deliveryMemo: reviewerOrderIdentity.readDeliveryMemoProof(b.deliveryMemoToken, orderNum)
                          || reviewerOrderIdentity.readDeliveryMemoProof(b.deliveryMemoToken2, orderNum) };
    /* ★★ 결정 260 — 공고의 「필수 배송메세지」(예: 00)가 캡처 배송메세지에 없으면 접수하지 않는다(사용자 확정 2026-10-19).
       판정 대상은 **위에서 정한 orderData.deliveryMemo 하나**(서명에서만 꺼낸 값 = 원장에 남는 값) — 화면 값을 따로 믿지 않는다.
       ★ 리뷰어가 두 번 막힌 뒤 「직원 확인 요청」으로 다시 보내면(deliveryMemoStaffReview) 받되 'staff_review' 로 남긴다(작업보드 🚩).
       ★ 결정 300 — 단, 두 번째 사진을 서버가 받은 서명(capture2Token · 이 주문번호)이 있을 때만. 없으면 막고 두 번째 사진을 요구한다.
       ★ 아무것도 쓰기 전에 둔다. 공고 조회 실패(null) = 막지 않는다(fail-open + warn) · 필수 글자 없는 공고 = 종전 그대로. */
    {
      const rdm = require('../services/requiredDeliveryMemo.service');
      const rdmRequired = await rdm.requiredForSubmission({ holdCtx, sheetId: orderScope.sheetId, tabName: orderScope.tabName });
      /* 결정 288 — 두 장 모두 배송메세지가 읽혔는데 첫 장(잘린 화면)에는 필수 글자가 없고 둘째 장에만 있으면 둘째 장 값을 판정·원장에 쓴다.
         두 값 모두 서명(주문번호 일치)에서만 꺼낸 값이라 화면 값을 믿는 것은 아니다. */
      if (rdmRequired && !rdm.memoSatisfies(orderData.deliveryMemo, rdmRequired)) {
        const memo2 = reviewerOrderIdentity.readDeliveryMemoProof(b.deliveryMemoToken2, orderNum);
        if (memo2 && rdm.memoSatisfies(memo2, rdmRequired)) orderData.deliveryMemo = memo2;
      }
      const rdmDecision = rdm.decide({
        required: rdmRequired, memo: orderData.deliveryMemo,
        staffReviewRequested: b.deliveryMemoStaffReview === true || b.deliveryMemoStaffReview === 'true',
        // 결정 300 — 직원 확인 요청은 두 번째 사진을 서버가 받은 서명(이 주문번호)이 있을 때만.
        secondCaptureProven: reviewerOrderIdentity.readSecondCaptureProof(b.capture2Token, orderNum, { firstImageHash: firstCaptureImageHash }),
      });
      if (rdmDecision.action === 'block') {
        logger.info(`[submit/order] 필수 배송메세지 「${rdmDecision.required}」 미확인으로 접수 안 함 — ${orderScope.tabName} (읽힌 메세지 ${rdmDecision.readMemo ? '있음' : '없음'})`);
        return res.json({ ok: false, code: 'DELIVERY_MEMO_REQUIRED', required: rdmDecision.required,
          readMemo: rdmDecision.readMemo, needSecondCapture: rdmDecision.needSecondCapture === true, error: rdmDecision.error });
      }
      if (rdmDecision.action === 'ok') orderData.deliveryMemoCheck = 'ok';
      if (rdmDecision.action === 'staff_review') {
        orderData.deliveryMemoCheck = 'staff_review';
        logAbnormal({
          flow: 'order_submit', step: 'delivery_memo_staff_review', category: 'validation', source: 'server', severity: 'warn',
          fingerprintKey: 'os-' + String(orderNum || '').slice(0, 60),
          error: new Error(`필수 배송메세지 「${rdmDecision.required}」 미확인 — 리뷰어가 직원 확인 요청으로 제출(작업보드 🚩 확인 필요)`),
          context: { sheetId: orderScope.sheetId, tabName: orderScope.tabName, campaignId: holdCtx && holdCtx.campaignId,
                     loginPhone8: _idPhone8 ? '***' + _idPhone8.slice(-4) : '' },
        });
      }
    }
    /* ★★ 결정 319 — 구매캡처 결제금액 ≠ 공고 결제금액(사용자 확정 2026-11-02). 아무것도 쓰기 전 · 필수 배송메세지 게이트 뒤.
       · 쿠팡: 30% 넘게 비싸면 막는다(CAPTURE_PRICE_OVER). 같은 주문번호로 두 번째부터 「직원 확인 요청」(capturePriceStaffReview) → 접수 + 🚩.
       · 쿠팡 밖: 1,000원 넘게 다르면 한 번 알린다(CAPTURE_PRICE_DIFF · 쓰기 0) → 「그대로 제출」(capturePriceAck) → 접수 + 🚩.
       · 결정 236 의 「결제금액으로 다시 묻기」를 이미 확인하고 온 제출(priceRecheckAck)은 같은 금액을 또 묻지 않는다(🚩 는 남긴다).
       ★ 검증된 홀드(공고 참여)만 · 공고 금액·구매처를 모르거나 조회 실패 = 종전대로 접수(fail-open). 판정은 capturePriceCheck 단일 출처. */
    {
      const cpc = require('../services/capturePriceCheck.service');
      const _ack = b.capturePriceAck === true || b.capturePriceAck === 'true' || b.priceRecheckAck === true || b.priceRecheckAck === 'true';
      const pd = await cpc.decideAtSubmit({ holdCtx, capturePrice: b.productCapturePrice, typedPrice: price, captureItemPrice,
        staffReview: b.capturePriceStaffReview === true || b.capturePriceStaffReview === 'true', ack: _ack });
      if (pd.action === 'block' || pd.action === 'warn') {
        logger.info(`[submit/order] 결제금액 ${pd.action === 'block' ? '초과로 접수 안 함' : '불일치 확인 요청'} — 공고 ${pd.expected} · 결제 ${pd.paid}(${pd.paidSource}) · ${orderScope.tabName}`);
        // 옛 화면(이 코드를 모름)은 이 문구를 실패 알림으로 보여 주고 제출을 멈춘다 — 새로고침하면 새 화면이 묻는다.
        return res.json({ ok: false, code: pd.action === 'block' ? 'CAPTURE_PRICE_OVER' : 'CAPTURE_PRICE_DIFF',
          expected: pd.expected, paid: pd.paid, error: pd.error + ' (화면을 새로고침한 뒤 다시 제출해 주세요)' });
      }
      if (pd.action === 'flag') {
        captureFlags.push({ code: pd.code, expected: pd.expected, paid: pd.paid });
        logAbnormal({
          flow: 'order_submit', step: pd.code === 'price_over' ? 'capture_price_over_staff_review' : 'capture_price_diff_confirmed',
          category: 'validation', source: 'server', severity: 'warn',
          fingerprintKey: 'app-' + (holdCtx && holdCtx.applicationId),
          error: new Error(`결제금액 ${pd.paid.toLocaleString('ko-KR')}원 ≠ 공고 ${pd.expected.toLocaleString('ko-KR')}원 — `
            + (pd.code === 'price_over' ? '쿠팡 30% 초과 · 리뷰어가 직원 확인 요청으로 제출' : '리뷰어가 확인하고 그대로 제출')
            + ` (작업보드 🚩) · 신청 #${holdCtx && holdCtx.applicationId}`),
          context: { campaignId: holdCtx && holdCtx.campaignId, applicationId: holdCtx && holdCtx.applicationId, sheetId, tabName,
                     loginPhone8: _idPhone8 ? '***' + _idPhone8.slice(-4) : '' },
        });
      }
    }
    if (captureFlags.length) orderData.captureFlags = captureFlags;
    // 통폐합 pilot/enabled에서 workboard_id가 연결된 작업만 큐 반영으로 전환한다.
    // 실패·미이관·legacy는 기존 무시트 즉시 반영을 그대로 탄다.
    let queuedWorkboardApply = false;
    try {
      const target = await require('../services/workboardQueueApply.service')
        .resolveQueuedWorkboardTarget({ sheetId: orderScope.sheetId, tabName: orderScope.tabName });
      queuedWorkboardApply = !!target.enabled;
    } catch (targetErr) {
      logger.warn(`[submit/order] workboard_apply 대상 판정 실패 — 기존 경로 유지: ${targetErr.message}`);
    }
    /*
     * `orderScope.sheetless`는 참여형 공고의 서버 소유 범위만 표시한다. 반면 일반 구매양식은
     * 기존 호환 범위를 그대로 받아 false일 수 있어도, 대상 탭 자체는 이미 무시트·통폐합
     * workboard_apply 대상일 수 있다. 둘을 섞으면 원장은 시트 행을 선점하고(legacy),
     * 실제 반영은 큐 방식으로 판단한 뒤 큐 등록 분기를 건너뛰는 고아 pending 주문이 생긴다.
     *
     * 따라서 승인된 큐 대상 여부가 반영 방식을 최종 결정한다. 큐 대상이면 원장도 시트
     * 미러를 건너뛰며, 아래에서 반드시 workboard_apply를 enqueue한다.
     */
    const skipSheetMirrorForWrite = !!orderScope.sheetless || queuedWorkboardApply;
    /* ★★ 결정 328 — 블로그 작업에 **미리 등록된 블로거**(직원이 직접 넣은 사람)면 그 사람 줄로 보낸다.
       줄 번호 없이 오면 원장이 맨 위 빈 줄을 잡아, 블로그 주소가 적힌 본인 줄은 주문 없이 남고 한 사람이 두 줄이 됐다.
       ★ 홀드(공고 신청) 주문·큐 반영·이미 줄 번호를 가진 요청은 종전 그대로. 판정 실패 = null(종전 경로). */
    let ledgerSlotRow = slotRowNumber || null;
    if (!ledgerSlotRow && !holdCtx && !queuedWorkboardApply && _idPhone8.length === 8) {
      ledgerSlotRow = await require('../services/blogRegister.service')
        .preRegisteredSeq(pool, { sheetId: orderScope.sheetId, tabName: orderScope.tabName, phone8: _idPhone8 });
      if (ledgerSlotRow) logger.info(`[submit/order] 사전등록 블로거 줄로 배정 tab=${orderScope.tabName} seq=${ledgerSlotRow}`);
    }
    const ledger = await createOrderLedgerEntry({
      sheetId: orderScope.sheetId,
      tabName: orderScope.tabName,
      gid: orderScope.gid,
      skipSheetMirror: skipSheetMirrorForWrite,
      deferSheetlessApply: queuedWorkboardApply,
      orderData,
      slotRowNumber: ledgerSlotRow,
      loginPhone8: loginPhone8 || '',
      loginName: loginName || '',
      // ★ 참여형 캠페인 홀드 확정 문맥(전부 optional — 비참여 제출 무영향).
      //   확정은 orderLedger 단일 트랜잭션 안에서 소유권 3중검증(applied·phone8·연결탭) 통과 시에만.
      //   ★ 063: expectedOptKey = 시트에 실제 기입되는 옵션 → 확정 시점 홀드 옵션과 다르면 warn(관제 대조 신호).
      //   ★ 방어 D3: orderIdentity = 시트에 실제 기입되는 연락처(정산 귀속 기준) → 명의 드리프트 경고 입력.
      campaignHold: holdCtx ? { ...holdCtx, expectedOptKey: effectiveOptKey, orderIdentity: { phone },
        identityBinding: verifiedIdentityBinding, skipTabBinding: orderScope.sheetless } : undefined,
      // ★ 동일 캠페인에서 오늘 같은 모든 구매양식 값으로 이미 제출했으면 원장 INSERT 전에 차단.
      // orderLedger 트랜잭션의 advisory lock으로 동시 더블클릭도 한 건만 통과시킨다.
      // crossDay: 실제로 시트 claim을 건너뛴 모든 경로는 날짜를 넘는 같은 구매도 막는다.
      // workboard_apply 대상도 원장 단계에서 claim을 만들지 않으므로 sheetless와 같은 보호가 필요하다.
      sameDayDuplicateGuard: { sheetId: orderScope.sheetId, tabName: orderScope.tabName, campaignId: holdCtx && holdCtx.campaignId, orderData, crossDay: skipSheetMirrorForWrite },
    });

    if (ledger && ledger.duplicateOrderSubmissionId) {
      return res.status(409).json({
        ok: false,
        code: 'DUPLICATE_SAME_DAY',
        error: '오늘 동일한 구매양식이 이미 제출되었습니다. 내용을 확인해 주세요.',
      });
    }

    // ★ 신원 기록(recordParticipationLink/recordReviewIdentity)은 여기서 하지 않는다.
    //   제출 시점의 ledger.sheetRow는 RAW 미러 스냅샷 기반 "빈 행" 추정치라,
    //   미러 stale·로스터 선기입 탭에서는 '다른 리뷰어의 행'을 가리킬 수 있다.
    //   가드 전에 그 행에 phone8을 찍으면(=리뷰어 교차노출 버그) review_index/participation_links가 오염된다.
    //   → 신원 기록은 큐 워커(syncQueue order_append)에서 "다중컬럼 가드 통과 + 실제 시트쓰기 성공 후,
    //     실제로 쓴 행에만" 수행한다(거기서만 신뢰 가능한 시트행↔phone8 링크가 확정됨).

    // ★★ 무시트 탭(탈 구글시트 W2)은 **큐를 타지 않는다** — 작업표에 바로 기록하고 장부를
    //   다시 만들어 같은 요청 안에서 완결시킨다. 큐를 태우면 존재하지 않는(또는 이관하며
    //   버린) 구글 시트에 쓰려다 실패하고, reconcile 이 영원히 재시도한다.
    //   ★ 판정은 `sheetlessScope` 단일 출처. 조회 실패는 false(fail-open = 종전 경로) —
    //     최종 방어는 큐 실행부(syncQueue)가 쓰기 직전 다시 확인하는 백스톱이다.
    // 참여형 무시트 주문은 `campaign:*` 원장 키와 별도로, 공고에 연결된 DB 작업보드의
    // 빈 슬롯 하나를 즉시 선점한다. sheetRow가 없는 것은 정상이며 서비스가 원자적으로 배정한다.
    let sheetlessDone = null;
    let queued = false;
    let captureTarget = orderScope.worktable || orderScope;
    // 큐 대상 판정은 참여형 여부보다 우선한다. 이 분기가 orderScope.sheetless 안에 있으면
    // 일반 구매양식에서 "큐도 직접기록도 하지 않는" 상태가 다시 생긴다.
    if (queuedWorkboardApply) {
      try {
        await enqueue('workboard_apply', {
          sheetId: orderScope.sheetId, tabName: orderScope.tabName, gid: orderScope.gid || '',
          orderSubmissionId: ledger.orderSubmissionId, loginPhone8: loginPhone8 || '', loginName: loginName || '',
        });
        await markOrderQueued(ledger.orderSubmissionId);
        queued = true;
        sheetlessDone = { ok: true, queued: true };
      } catch (queueErr) {
        sheetlessDone = { ok: false, reason: 'queue_enqueue_failed', message: queueErr.message };
      }
    } else if (orderScope.sheetless) {
      try {
        /* ★★ 공고에 작업보드가 아직 없으면 **그 자리에서 만들어 연결**한다(사람이 시트탭을
           고르는 절차 없음 — 탈 구글시트). 종전에는 여기서 `no_worktable_mapping` 으로 주문을
           failed 로 강등하고 critical 로그를 남겼는데, 그 주문은 `campaign:*` 키라 큐 복구가
           해석하지 못해 2분마다 스킵만 반복됐다(반복 이상현상의 실체).
           ★ 이미 연결된 공고는 손대지 않는다(멱등) · 실패해도 예외를 던지지 않는다. */
        let wt = orderScope.worktable;
        if (!wt && holdCtx && holdCtx.campaignId) {
          try {
            const ens = await require('../services/campaignWorktable.service')
              .ensureCampaignWorktable({ campaignId: holdCtx.campaignId, by: 'order-submit' });
            if (ens && ens.ok) wt = { sheetId: ens.sheetId, tabName: ens.tabName, tabGid: ens.tabGid || '',
              workboardId: ens.workboardId || null };
          } catch (ensErr) {
            logger.warn(`[submit/order] 공고 작업보드 확보 실패: ${ensErr.message}`);
          }
        }
        if (wt && wt.workboardId) {
          await pool.query(
            `UPDATE order_submissions SET workboard_id=$2::uuid, updated_at=NOW()
              WHERE id=$1::uuid AND workboard_id IS NULL`,
            [ledger.orderSubmissionId, wt.workboardId]
          );
        }
        sheetlessDone = wt
          ? await require('../services/sheetlessOrder.service').writeOrderToWorktable({
              sheetId: wt.sheetId, tabName: wt.tabName, tabGid: wt.tabGid,
              workboardId: wt.workboardId || null,
              orderData, orderSubmissionId: ledger.orderSubmissionId,
              loginPhone8: loginPhone8 || '', loginName: loginName || '',
              allowConfirmedCampaignOverflow: true,
            })
          : { ok: false, reason: 'no_worktable_mapping' };
        if (wt) captureTarget = wt;
      } catch (slErr) {
        sheetlessDone = { ok: false, reason: 'exception', message: slErr.message };
      }
    }
    // 큐 등록 실패와 직접 기록 실패는 모두 원장에 실패 상태를 남긴다. 여기서 공통 처리하지
    // 않으면 "큐 등록을 시도했지만 실패"한 주문이 pending으로 남아 자동복구 대상에서도
    // 혼동될 수 있다.
    if (sheetlessDone && !sheetlessDone.ok) {
      try {
        await markOrderMirrorFailed(ledger.orderSubmissionId, sheetlessDone.message || sheetlessDone.reason);
      } catch (statusErr) {
        logger.error(`[submit/order] 작업표 실패상태 저장 실패(원장 저장은 완료): ${statusErr.message}`);
      }
      logger.error(`[submit/order] 작업보드 반영 실패(주문은 저장됨): ${sheetlessDone.reason} ${sheetlessDone.message || ''}`);
      logAbnormal({
        flow: 'order_submit', step: queuedWorkboardApply ? 'workboard_apply_enqueue' : 'sheetless_worktable_write', severity: 'critical',
        error: new Error(`작업보드 반영 실패: ${sheetlessDone.reason}`),
        context: { campaignId: holdCtx && holdCtx.campaignId, orderSubmissionId: ledger.orderSubmissionId },
      });
    }
    if (ledger.sheetRow && !queuedWorkboardApply) {
      let isSl = false;
      try {
        isSl = await require('../utils/sheetlessScope').isSheetless(require('../db/pool'), sheetId, tabName);
      } catch (_) { isSl = false; }
      if (isSl) {
        try {
          sheetlessDone = await require('../services/sheetlessOrder.service').writeOrderToWorktable({
            sheetId, tabName, tabGid: ledger.tabGid || gid || '',
            sheetRow: ledger.sheetRow, orderData,
            orderSubmissionId: ledger.orderSubmissionId,
            loginPhone8: loginPhone8 || '', loginName: loginName || '',
          });
        } catch (slErr) {
          sheetlessDone = { ok: false, reason: 'exception', message: slErr.message };
        }
        if (!sheetlessDone.ok) {
          // ★ 원장에는 행 배정값이 있어도, 무시트 작업표 기록 자체가 실패하면
          // pending으로 방치하면 안 된다. 실패 원인을 남겨야 복구 작업과 화면이
          // "제출됨 + 작업표 미반영"을 명확히 구분할 수 있다.
          // 상태 저장도 같은 DB 장애로 실패할 수 있다. 원장은 이미 커밋됐으므로,
          // 그 2차 실패가 구매양식 전체의 실패 응답으로 바뀌어 재제출을 유도하면 안 된다.
          try {
            await markOrderMirrorFailed(ledger.orderSubmissionId, sheetlessDone.message || sheetlessDone.reason);
          } catch (statusErr) {
            logger.error(`[submit/order] 무시트 실패상태 저장 실패(원장 저장은 완료): ${statusErr.message}`);
          }
          logger.error(`[submit/order] 무시트 기록 실패(주문은 저장됨): ${sheetlessDone.reason} ${sheetlessDone.message || ''}`);
          logAbnormal({
            flow: 'order_submit', step: 'sheetless_write', severity: 'critical',
            error: new Error(`무시트 작업표 기록 실패: ${sheetlessDone.reason}`),
            context: { sheetId, tabName, orderSubmissionId: ledger.orderSubmissionId },
          });
        }
      }
    }

    if (ledger.sheetRow && !sheetlessDone && !queuedWorkboardApply) {
      /* ★★ 결정 274 — 시트 기반 탭(무시트 아님 · 작업보드 큐 대상 아님)의 주문은 **시트에 쓰지 않는다**.
         종전엔 여기서 order_append 를 넣어 큐가 구글시트에 적었다. 시트 쓰기 실행부를 지웠으므로 넣어도 영영 대기한다
         (운영은 이미 ORDER_BATCH_AUTO=0 이라 그렇게 쌓이고 있었다). 주문 원장은 저장됐다 — 조용히 대기시키지 않고
         실패 상태 + 위급 로그로 남겨 담당자가 작업보드에서 처리하게 한다(리뷰어 응답은 종전과 같다). */
      const reason = 'sheet_tab_retired: 시트 기반 작업이라 작업보드에 자동 기록되지 않음(결정 274) — 담당자 확인 필요';
      try { await markOrderMirrorFailed(ledger.orderSubmissionId, reason); }
      catch (statusErr) { logger.error(`[submit/order] 시트 탭 실패상태 저장 실패(원장 저장은 완료): ${statusErr.message}`); }
      logger.error(`[submit/order] 시트 기반 탭 주문 — 시트 기록 종료로 자동 반영 안 됨 sheet=${sheetId} tab=${tabName} os=${ledger.orderSubmissionId}`);
      logAbnormal({
        flow: 'order_submit', step: 'sheet_tab_retired', severity: 'critical',
        error: new Error('시트 기반 작업 주문 — 시트 기록 종료(결정 274)'),
        context: { sheetId, tabName, orderSubmissionId: ledger.orderSubmissionId, sheetRow: ledger.sheetRow },
      });
    } else if (!ledger.sheetRow && !skipSheetMirrorForWrite) {
      logger.warn(`[submit/order] RAW 행 배정 실패: sheet=${sheetId}, tab=${tabName}, orderSubmissionId=${ledger.orderSubmissionId}`);
      logAbnormal({
        flow: 'order_submit', step: 'row_claim', severity: 'warn',
        error: new Error('RAW 미러 기반 행 배정 실패'),
        context: { sheetId, tabName, orderSubmissionId: ledger.orderSubmissionId },
      });
    }

    const captureSession = await _issueCaptureSession(ledger.orderSubmissionId, captureTarget, 'order_submit');
    /* 결정 319 — 결제금액이 공고와 달라 🚩 로 받은 주문은 그 공고의 「가격 신고」(결정 266)에 센다(다른 리뷰어 2명 = 관리자 팝업).
       응답을 기다리게 하지 않는다 · 실패해도 접수는 유효(recordPriceReport 는 예외를 던지지 않고 주문당 한 번만 센다). */
    if (captureFlags.some(f => f.code === 'price_over' || f.code === 'price_diff')) {
      const _osid = ledger.orderSubmissionId, _p8 = (holdCtx && holdCtx.phone8) || _idPhone8 || '';
      // 결정 549 — 그때 결제금액도 남긴다(같은 금액을 낸 사람끼리 세기 위해)
      const _pf = captureFlags.find(f => f.code === 'price_over' || f.code === 'price_diff');
      setImmediate(() => {
        require('../services/campaignPriceReport.service').recordPriceReport({ orderSubmissionId: _osid, phone8: _p8, flagged: { expected: _pf.expected, paid: _pf.paid } })
          .catch(e => logger.warn(`[submit/order] 결제금액 차이 가격 신고 실패(무시): ${e.message}`));
      });
    } else if (!captureFlags.some(f => f.code === 'product_differs' || f.code === 'qty_differs')) {
      /* 결정 549 — 쿠팡 500원 이상 가격 변동은 🚩·안내 없이 그대로 접수하고 직원 인지용으로만 센다(응답 뒤 · 실패해도 접수 유효).
         다른 상품·개수를 산 것으로 보이는 주문은 가격 변동의 근거가 아니다. */
      const _osid = ledger.orderSubmissionId, _p8 = (holdCtx && holdCtx.phone8) || _idPhone8 || '';
      const _chk = { holdCtx, capturePrice: b.productCapturePrice, typedPrice: price, captureItemPrice };
      setImmediate(() => {
        require('../services/capturePriceCheck.service').detectPriceChange(_chk)
          .then(change => change && require('../services/campaignPriceReport.service').recordPriceReport({ orderSubmissionId: _osid, phone8: _p8, change }))
          .catch(e => logger.warn(`[submit/order] 가격 변동 신고 실패(무시): ${e.message}`));
      });
    }
    // ★ 2026-10-02 B안 — 리뷰어가 캡처와 **다른 상품**을 골랐으면 막지 않고 접수하되(판독이 틀릴 수 있다)
    //   리뷰어 비정상로그에 남겨 담당자가 확인하게 한다. 둘 다 그 작업 선택지로 짝지어진 경우만(모르면 침묵).
    //   ★ 응답을 기다리게 하지 않는다 · 실패해도 접수에 영향 없음.
    if (formPickedProduct && formCaptureProduct && formPickedProduct !== formCaptureProduct) {
      require('../services/reviewerEventLog.service').logReviewerEvent({
        sheetId: orderScope.sheetId, tabName: orderScope.tabName,
        reviewerName: String(loginName || recipient || ''), phone8: String(loginPhone8 || ''),
        eventType: 'product_capture_mismatch', severity: 'warn',
        message: `『${orderScope.tabName}』에 ${String(loginName || recipient || '리뷰어')} 리뷰어가 구매캡처와 다른 상품을 골라 제출했습니다.`,
        context: { picked: formPickedProduct, capture: formCaptureProduct, row: ledger.sheetRow || null },
        orderSubmissionId: ledger.orderSubmissionId,
      }).catch(e => logger.warn(`[submit/order] 상품 불일치 로그 실패(무시): ${e.message}`));
    }
    /* ★ 결정 237 — 상품을 고르지 않은 주문(홀드 없음·화면 선택 없음)은 제출 때 읽은 캡처 상품 글자로 한 상품이 확실할 때만 채운다.
       응답 뒤에 돈다(접수 지연 0) · 실패·애매 = 아무것도 안 함. 판정·대상 확인은 captureProductFill 단일 출처. */
    let _judgeAfterCapFill = false;
    if (!(holdCtx && (holdCtx.productName || holdCtx.optionKey)) && !formPickedProduct && (b.productCaptureName || b.productCaptureOption)) {
      _judgeAfterCapFill = true;
      const _cap = { orderSubmissionId: ledger.orderSubmissionId, sheetId: orderScope.sheetId, tabName: orderScope.tabName,
        captureName: b.productCaptureName, captureOption: b.productCaptureOption, by: '제출 시' };
      setImmediate(() => {
        require('../services/captureProductFill.service').fillFromSubmitCapture(_cap)
          .then(r => { if (r && r.written) logger.info(`[submit/order] 제출 캡처로 상품 채움 os=${_cap.orderSubmissionId} → ${r.optKey}`); })
          .catch(e => logger.warn(`[submit/order] 제출 캡처 상품 채움 실패(무시): ${e.message}`))
          // ★ 결정 252: 규칙 판정(정원 넘친 상품 구매)은 캡처로 상품이 정해진 **뒤에** — 먼저 돌면 상품을 몰라 "위반 없음"으로 굳는다(코드리뷰)
          .finally(() => require('../services/directPurchaseRules.service').judgeLater(_cap.orderSubmissionId, 'submit'));
      });
    }
    /* ★ 결정 242 — 공고 참여 없이 바로 낸 구매는 응답 뒤에 공고 참여 규칙 위반을 판정해 표시만 남긴다(막지 않음 · 실패 = 표시 없음).
       저장된 모든 주문을 넘긴다 — 홀드 확정이 실패해 공고 참여에 묶이지 못한 주문도 바로 구매다(Codex PR #1628).
       공고 참여로 확정된 주문은 서비스가 campaign_application_id 로 거른다. */
    if (!_judgeAfterCapFill) require('../services/directPurchaseRules.service').judgeLater(ledger.orderSubmissionId, 'submit');
    /* ★ 결정 383 — 옵션 없는 「택1」 공고(공고 창 「분류 후보」를 적은 공고)는 제출 때 이미 읽은 캡처 옵션 글자로
       후보 하나가 확실할 때만 작업보드 「분류」 칸(추가 열)에 적는다. AI 추가 호출 0 · 빈 칸에만 · 응답 뒤 · 실패 = 미분류(접수와 무관).
       공고 = 검증된 홀드의 공고 → 없으면 작업표에 연결된 후보 있는 공고 하나(captureClassify 단일 출처). */
    if (b.productCaptureName || b.productCaptureOption) {
      const _cls = { orderSubmissionId: ledger.orderSubmissionId,
        campaignId: (holdCtx && holdCtx.verified && holdCtx.campaignId) || null,
        sheetId: orderScope.sheetId, tabName: orderScope.tabName,
        captureName: b.productCaptureName, captureOption: b.productCaptureOption, by: '제출 시' };
      setImmediate(() => {
        Promise.resolve()
          .then(() => require('../services/captureClassify.service').classifyFromSubmitCapture(_cls))
          .then(r => { if (r && r.written) logger.info(`[submit/order] 제출 캡처로 분류 os=${_cls.orderSubmissionId} → ${r.value}`); })
          .catch(e => logger.warn(`[submit/order] 제출 캡처 분류 실패(무시 — 미분류로 둔다): ${e.message}`));
      });
    }
    res.json({
      ok: true,
      dbSaved: true,
      sheetsWritten: false,
      queued,
      usedSlot: !!slotRowNumber,
      slotRowNumber: slotRowNumber ? parseInt(slotRowNumber) : null,
      sheetRow: ledger.sheetRow,
      orderSubmissionId: ledger.orderSubmissionId,
      captureSession,
      // 무시트는 DB 작업보드 기록까지 성공한 경우에만 완결이다.
      mirrorStatus: queuedWorkboardApply ? (queued ? 'queued' : 'failed')
        : orderScope.sheetless ? (sheetlessDone && sheetlessDone.ok ? 'written' : 'failed')
        : (sheetlessDone && sheetlessDone.ok) ? 'written'
        : queued ? 'queued' : (ledger.sheetRow ? 'failed' : 'pending_no_row'),
      campaignHold: ledger.holdResult || null, // 'confirmed'|'late'|'tab_mismatch'|'error'|null — 확정 외에는 "구매는 접수됨, 운영자 확인 중" 안내
    });

    // 참여형 구매는 요청 주소에 작업 좌표가 없고 서버가 위에서 실제 작업표를 확정한다.
    // 알림도 요청의 빈 값이 아니라 캡처/기록에 사용한 최종 작업표를 써야 열린 작업보드가 갱신된다.
    const liveWorktable = captureTarget || orderScope;
    emitOrderSubmit({
      tabName: liveWorktable.tabName, sheetId: liveWorktable.sheetId,
      workboardId: liveWorktable.workboardId || null,
      orderer: _orderer || '', recipient: recipient || '',
      dbSaved: true, sheetsWritten: false, queued, usedSlot: !!slotRowNumber,
      sheetRow: ledger.sheetRow,
    });

    // ★ 근실시간화: 큐 등록 성공 시에만 비차단 즉시 펌프(30초 cron을 기다리지 않음).
    //   res.json·emitOrderSubmit·markOrderQueued 모두 끝난 뒤라 R1(written→queued 역행) 안전.
    //   order_append만 kick(메타전제 자동충족, R8). 실패해도 30초 cron이 백스톱이라 throw 안 함.
    if (queued) {
      try {
        // (상시 배치 스케줄러 kickOrderBatch 는 2026-10-22 제거 — 결정 273. 작업보드 반영·시트 큐 모두 단건 펌프가 맡는다.)
        require('../jobs/queuePump').kickQueuePump();
      } catch (e) { logger.warn(`[submit/order] kick 실패(무시, cron 백스톱): ${e.message}`); }
    }

  } catch (err) {
    next(err);
  }
});

/* ══════════════════════════════════════════════════════════════════════════════
   ★★ 결정 338 — 네이버+쿠팡 동시진행 최종 구매 제출(두 구매처를 한 명령으로).
   화면 본문 = {campaignApplicationId,campaignHoldToken,bundleApprovalToken,purchases:{naver,coupang},bank,account,depositor}.
   · 준비 상태(assertDualChannelReady)가 닫혀 있으면 DB 조회 0 으로 409(기본 닫힘 — 본문·헤더·환경변수로 열지 않는다).
   · 리뷰어 = x-reviewer-token 검증 결과만. 본문 owner·campaignId·purchaseBundle·sheetId 는 서비스에 넘기지 않는다(허용 키만 복사).
   · 공고는 신청 행에서 SQL 로 도출, 작업표는 공고의 연결 작업표(서버 매핑). 증빙 검증은 서비스(prepareBundle)가 다시 한다.
   · 같은 서명 재시도 = 같은 부모 주문(멱등). 일반 구매 세션(부모 사진 칸) 발급 없음.
   ══════════════════════════════════════════════════════════════════════════════ */
const DUAL_ORDER_KEYS = Object.freeze(['campaignApplicationId', 'campaignHoldToken', 'bundleApprovalToken', 'purchases', 'bank', 'account', 'depositor']);
function _isDualOrderBody(b) {
  return !!b && typeof b === 'object' && !Array.isArray(b)
    && (Object.prototype.hasOwnProperty.call(b, 'bundleApprovalToken') || Object.prototype.hasOwnProperty.call(b, 'purchases'));
}
function _dualBundleRequired(res) {
  return res.status(409).json({ ok: false, code: 'dual_channel_bundle_required',
    error: '네이버·쿠팡 동시진행 작업은 두 구매처를 함께 제출해야 해요. 화면을 새로고침해주세요.' });
}
async function _submitDualOrder(req, res) {
  const { sendDualChannelHttpFailure } = require('./dualChannelHttp.routes');
  try {
    require('../services/dualChannelRuntime.service').assertDualChannelReady('purchase');
    const reviewerToken = req.headers['x-reviewer-token'];
    if (!reviewerToken) {
      return res.status(401).json({ ok: false, code: 'REVIEWER_AUTH_REQUIRED', error: '리뷰어 로그인이 만료되었습니다. 다시 로그인해주세요.' });
    }
    let reviewerSession;
    try { reviewerSession = verifyReviewerSession(reviewerToken); } catch (_) {
      return res.status(401).json({ ok: false, code: 'REVIEWER_AUTH_INVALID', error: '리뷰어 로그인이 만료되었거나 유효하지 않습니다.' });
    }
    if (await assertReviewerActive(req, res, { ownerReviewerId: reviewerSession.ownerReviewerId })) return;   // ★ 결정 450 — 준비 상태·로그인표를 본 뒤 같은 도우미로
    const raw = req.body;
    const appRaw = raw.campaignApplicationId;
    const applicationId = typeof appRaw === 'string' && /^[1-9][0-9]{0,9}$/.test(appRaw) ? Number(appRaw) : appRaw;
    if (!Number.isSafeInteger(applicationId) || applicationId < 1 || applicationId > 2147483647
        || typeof raw.campaignHoldToken !== 'string' || !raw.campaignHoldToken.trim()
        || !raw.purchases || typeof raw.purchases !== 'object' || Array.isArray(raw.purchases)) {
      return res.status(400).json({ ok: false, code: 'dual_body_invalid', error: '구매양식 요청을 다시 확인해주세요.' });
    }
    const body = {};
    for (const key of DUAL_ORDER_KEYS) if (Object.prototype.hasOwnProperty.call(raw, key)) body[key] = raw[key];
    body.campaignApplicationId = applicationId;

    // 공고는 신청 행에서만 도출한다(본문 campaignId 무시). 소유권·명의·증빙은 서비스가 다시 본다.
    const { rows: apps } = await pool.query(
      `SELECT ca.campaign_id, to_jsonb(rc) AS campaign
         FROM campaign_applications ca
         JOIN recruit_campaigns rc ON rc.id = ca.campaign_id
        WHERE ca.id = $1 AND ca.hold_token = $2 AND ca.hold_token <> '' LIMIT 1`,
      [applicationId, body.campaignHoldToken]);
    if (!apps.length) {
      return res.status(403).json({ ok: false, code: 'DUAL_APPLICATION_INVALID', error: '참여 내역을 찾을 수 없어요. 새로고침 후 다시 시도해주세요.' });
    }
    if (!require('../utils/dualChannel').campaignHasDualChannels(apps[0].campaign)) {
      return res.status(409).json({ ok: false, code: 'dual_channel_campaign_required', error: '동시진행 작업이 아니에요. 화면을 새로고침해주세요.' });
    }
    const campaignId = String(apps[0].campaign_id);
    const command = await require('../services/dualPurchaseSubmission.service')
      .prepareBundle({ body, reviewerSession: { ...reviewerSession } });

    const scope = await _resolveCampaignOrderScope({ holdCtx: { applicationId, campaignId, holdToken: body.campaignHoldToken, verified: true } });
    let wt = scope && scope.worktable;
    if (!wt) {
      const ens = await require('../services/campaignWorktable.service').ensureCampaignWorktable({ campaignId, by: 'order-submit' });
      if (ens && ens.ok) wt = { sheetId: ens.sheetId, tabName: ens.tabName, tabGid: ens.tabGid || '', workboardId: ens.workboardId || null };
    }
    if (!wt) {
      return res.status(409).json({ ok: false, code: 'DUAL_WORKTABLE_REQUIRED', error: '작업표를 찾지 못했어요. 담당자에게 알려주세요.' });
    }
    // 홀드 확정은 공고의 연결 작업표 결속을 본다 — 원장 좌표 = 서버가 정한 그 작업표(HTTP 값 아님).
    const bundleLedger = await createOrderLedgerEntry({ purchaseBundle: command, sheetId: wt.sheetId, tabName: wt.tabName, gid: wt.tabGid || '' });
    const orderSubmissionId = bundleLedger && bundleLedger.orderSubmissionId;
    if (!orderSubmissionId) throw new Error('dual bundle ledger returned no order');

    // ── 커밋 뒤: 기존 작업표 반영 경로(큐 또는 무시트 즉시 기록). 작성기는 DB 묶음을 다시 읽는다. ──
    const loginPhone8 = String(reviewerSession.loginPhone8 || '');
    const loginName = String(reviewerSession.loginName || '');
    if (wt.workboardId) {
      try {
        await pool.query(`UPDATE order_submissions SET workboard_id=$2::uuid, updated_at=NOW()
                           WHERE id=$1::uuid AND workboard_id IS NULL`, [orderSubmissionId, wt.workboardId]);
      } catch (e) { logger.warn(`[submit/order:dual] workboard_id 연결 실패(주문은 저장됨): ${e.message}`); }
    }
    let queuedTarget = false;
    try {
      queuedTarget = !!(await require('../services/workboardQueueApply.service')
        .resolveQueuedWorkboardTarget({ sheetId: wt.sheetId, tabName: wt.tabName })).enabled;
    } catch (e) { logger.warn(`[submit/order:dual] workboard_apply 대상 판정 실패 — 즉시 기록: ${e.message}`); }
    let queued = false;
    let written = null;
    if (queuedTarget) {
      try {
        await enqueue('workboard_apply', { sheetId: wt.sheetId, tabName: wt.tabName, gid: wt.tabGid || '', orderSubmissionId, loginPhone8, loginName });
        await markOrderQueued(orderSubmissionId);
        queued = true; written = { ok: true, queued: true };
      } catch (e) { written = { ok: false, reason: 'queue_enqueue_failed', message: e.message }; }
    } else {
      try {
        written = await require('../services/sheetlessOrder.service').writeOrderToWorktable({
          sheetId: wt.sheetId, tabName: wt.tabName, tabGid: wt.tabGid || '', workboardId: wt.workboardId || null,
          orderData: {}, orderSubmissionId, loginPhone8, loginName, allowConfirmedCampaignOverflow: true,
        });
      } catch (e) { written = { ok: false, reason: 'exception', message: e.message }; }
    }
    if (!written || !written.ok) {
      try { await markOrderMirrorFailed(orderSubmissionId, (written && (written.message || written.reason)) || 'dual_worktable_write_failed'); }
      catch (e) { logger.error(`[submit/order:dual] 작업표 실패상태 저장 실패(원장 저장은 완료): ${e.message}`); }
      logAbnormal({
        flow: 'order_submit', step: queuedTarget ? 'workboard_apply_enqueue' : 'dual_worktable_write', severity: 'critical',
        error: new Error(`동시진행 작업보드 반영 실패: ${written && written.reason}`),
        context: { campaignId, applicationId, orderSubmissionId },
      });
    }
    res.json({
      ok: true, dbSaved: true, orderSubmissionId,
      campaignHold: bundleLedger.holdResult || null,
      mirrorStatus: queuedTarget ? (queued ? 'queued' : 'failed') : (written && written.ok ? 'written' : 'failed'),
      ...(bundleLedger.idempotent ? { alreadySubmitted: true } : {}),
    });
    try {
      emitOrderSubmit({ tabName: wt.tabName, sheetId: wt.sheetId, workboardId: wt.workboardId || null, orderer: loginName, recipient: '',
        dbSaved: true, sheetsWritten: false, queued, usedSlot: false, sheetRow: null });
    } catch (_) { /* noop */ }
    if (queued) {
      try { require('../jobs/queuePump').kickQueuePump(); } catch (e) { logger.warn(`[submit/order:dual] kick 실패(무시): ${e.message}`); }
    }
  } catch (err) {
    return sendDualChannelHttpFailure(res, err, 500);
  }
}

// POST /api/submit/check-files(무인증 · 폴더 파일 개수) 은 2026-10-05 제거 — 결정 186 103번(옛 리뷰제출 화면의 열 수 없는 진단 창 전용 · 9/2 이후 호출 0).

// ═══════════════════════════════════════════════════════════
// 헬퍼 함수들
// ═══════════════════════════════════════════════════════════

/** 주문 데이터를 헤더에 맞게 매핑
 *  ★ 옵션 처리: selectedOptKey가 "블랙|유선|체리축" 형태이면
 *  시트의 옵션 컬럼 순서대로 분리하여 각각 기입 (옵션1=블랙, 옵션2=유선, 옵션3=체리축)
 */
function _mapOrderToRow(headers, orderData) {
  // 옵션 키를 파이프로 분리 (ex: "블랙|유선" → ["블랙","유선"])
  const optParts = (orderData.selectedOptKey || '').split('|').map(v => v.trim());
  // 옵션 컬럼 카운터 (순서대로 할당)
  let optColCounter = 0;

  // ★ 관리자 전용 열: 절대 덮어쓰면 안 되는 키워드 목록
  const ADMIN_ONLY_KEYWORDS = ['번호', 'no', '#', '인애드', '카톡', '닉네임', '상품', '상품명'];

  return headers.map(h => {
    const key = h.toLowerCase().trim();
    // ★ 관리자 전용 열 보호: 정확히 일치하거나 특정 키워드만 포함된 열은 null 반환
    if (ADMIN_ONLY_KEYWORDS.some(kw => key === kw)) return null;
    // "인애드" 포함 열도 보호 (인애드명단, 인애드명, 인애드제출 등)
    if (key.includes('인애드')) return null;
    if (key.includes('주문자') || key.includes('orderer')) return orderData.orderer || '';
    if (key.includes('수취인') || key.includes('이름') || key.includes('recipient')) return orderData.recipient || '';
    if (key.includes('아이디') || key.includes('userid') || key.includes('id')) return orderData.userId || '';
    if (key.includes('전화') || key.includes('연락') || key.includes('phone')) return orderData.phone || '';
    if (key.includes('주소') || key.includes('address')) return orderData.address || '';
    if (key.includes('은행') || key.includes('bank')) return orderData.bank || '';
    if (key.includes('계좌') || key.includes('account')) return orderData.account || '';
    if (key.includes('예금주') || key.includes('depositor')) return orderData.depositor || '';
    if (key.includes('금액') || key.includes('price')) return orderData.price || '';
    if (key.includes('일자') || key.includes('날짜') || key.includes('date')) return orderData.dateStr || '';
    if (key.includes('주문번호') || key.includes('ordernum')) return orderData.orderNum || '';
    if (key.includes('비고') || key.includes('특이사항') || key.includes('memo')) return orderData.memo || '';
    // ★ 옵션 컬럼: selectedOptKey를 분리하여 순서대로 할당
    if (key.includes('옵션') || key.includes('option')) {
      const val = optParts[optColCounter] || '';
      optColCounter++;
      return val;
    }
    // ★ 매칭되지 않는 열은 null → 기존 값 보존
    return null;
  });
}

module.exports = router;
