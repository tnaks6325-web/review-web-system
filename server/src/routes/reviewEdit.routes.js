// ═══════════════════════════════════════════════════════════
// 리뷰 이미지 수정요청 (리뷰어 → 관리자 승인 → [리뷰] 폴더 파일 교체)
//
// 흐름:
//   1) 리뷰어(무인증, phone8 강한-키 게이트)가 제출완료 내역에서 제출 이미지를 확인
//   2) 잘못 올린 파일을 교체 요청 → 새 파일은 최상위 [리뷰수정대기] 폴더에 "스테이징"만 됨
//      (모든 탭 [리뷰] 폴더 밖 + 비리뷰형식 파일명 = 관리자 리뷰정리 도구가 승인 전 승격/링크 못 함;
//       review_index / review_submissions 도 그대로 = 실제 리뷰 파일 미변경)
//   3) 관리자(adminOrMaster)가 승인하면 그 때 비로소 파일 교체:
//        새 파일을 [리뷰](또는 슬롯) 폴더로 이동 → DB 포인터 스왑 → 구 파일 [리뷰교체보관]으로 이동(보관)
//      반려하면 스테이징 새 파일을 휴지통 이동.
//
// 보안: /my-files·/request·/my-requests·/cancel 은 무인증이므로 phone8 정확일치
//       (본인+타계정 연락처 또는 participation_links 확정신원)로 소유 검증된 행에만 개방한다.
//       search.service 의 제출완료 강한-키 술어와 동일 규율(이름 단독 매칭은 절대 미개방).
// ═══════════════════════════════════════════════════════════
const express = require('express');
const crypto = require('crypto');
const router = express.Router();
// Track B(trackB.routes.js)가 경로 문자열 대신 이름으로 부르는 핸들러 모음 — 맨 아래 router.handlers 로 내보낸다(결정 270).
const { lastRouteHandler } = require('../utils/routeHandlers');
const _handlers = {};
const pool = require('../db/pool');
const { logger } = require('../utils/logger');
const { slotLabel: slotLabelOf, isCashReceiptSlot } = require('../utils/captureSlots');
const driveService = require('../services/drive.service');
const fileRouteService = require('../services/fileRoute.service');
const imageEdge = require('../services/imageEdge.service');
/* 결정 354 남은 화면 — 수정요청 창이 그리는 작은 사진의 빠른 길 서명(t). 이 응답이 이미 내주는 번호(소유 확인을
   통과한 행의 제출 이미지)에만 붙인다 · 열쇠 없으면 필드 없음(화면은 종전 길) · 원본 대조·교체는 종전 통로. */
function _withT(o) {
  const t = o && o.fileId ? imageEdge.signImage(o.fileId, 't') : null;
  return t ? Object.assign(o, { t }) : o;
}
const { _getReviewerPhoneList } = require('../services/search.service');
const { reviewerSessionMiddleware } = require('../services/reviewerSession.service');
const { authMiddleware } = require('../middleware/auth.middleware');
const { imageApiLimiter } = require('../middleware/rateLimit.middleware');
const sse = require('../utils/sse');
const csBridge = require('../services/csBridge.service');
const { reviewTypeForTab } = require('../services/reviewTypeContext.service');
const { recipientNameForRow } = require('../services/captureOwnerName.service');
const { isDualBundleSql, listCurrentDualCaptures } = require('../utils/dualCaptureComplete');

// ── 공통 헬퍼 ──

function _p8(v) {
  return String(v || '').replace(/[^0-9]/g, '');
}

/** 사유 정화: HTML 태그 제거 + 길이 제한(텍스트로만 취급) */
function _sanitizeReason(v) {
  return String(v || '').replace(/<[^>]*>/g, '').trim().slice(0, 500);
}

/** 서명된 리뷰어 세션의 소유자·타계정 전화번호 범위. 요청 query의 phone8은 권한 근거로 쓰지 않는다. */
async function _sessionPhoneList(session) {
  const ownerId = String(session && session.ownerReviewerId || '');
  if (!ownerId) return [];
  const { rows } = await pool.query('SELECT phone8, sub_accounts FROM reviewers WHERE id = $1 LIMIT 1', [ownerId]);
  if (rows.length !== 1) return [];
  const out = new Set();
  // ★ 타계정 번호는 '010-2705-9518'(11자리)로 저장돼 있다 — 뒤 8자리로 맞춰야 review_index.phone8 과 같아진다.
  //   그대로 길이 8만 받으면 타계정이 통째로 빠져 그 참여 건의 상품정보·리뷰가이드·취소가 403 이 된다.
  const add = value => { const p = _p8(value).slice(-8); if (p.length === 8) out.add(p); };
  add(rows[0].phone8);
  for (const sub of (Array.isArray(rows[0].sub_accounts) ? rows[0].sub_accounts : [])) add(sub && sub.phone);
  try {
    const identities = await pool.query(
      `SELECT current_phone8 FROM reviewer_identities
        WHERE owner_reviewer_id = $1 AND status <> 'separated'`, [ownerId]);
    for (const identity of identities.rows) add(identity.current_phone8);
  } catch (e) {
    if (!e || e.code !== '42P01') throw e;
  }
  return [...out];
}

/**
 * 행 소유권 검증 (강한-키 전용): review_index.phone8 또는 participation_links.phone8 이
 * 요청자 phone8 목록(본인+타계정)과 정확 일치하는 행만 소유로 인정.
 * ★ pl(확정신원)은 review_index.phone8 이 공란일 때만 신원키로 인정한다(시트 현재값 우선).
 *   재배정된 행(로스터 행 주인이 바뀐 경우)의 stale pl 로 타인 리뷰 이미지를 열람·교체요청하는
 *   무인증 교차노출을 차단한다(search.service 의 P5 게이트와 동일 규율).
 */
async function _verifyRowOwnership(phoneList, sheetId, tabName, rowIndex) {
  const { rows } = await pool.query(
    `SELECT 1
       FROM review_index ri
       LEFT JOIN participation_links pl
         ON pl.sheet_id = ri.sheet_id AND pl.tab_name = ri.tab_name AND pl.row_index = ri.row_index
      WHERE ri.sheet_id = $1 AND ri.tab_name = $2 AND ri.row_index = $3
        AND (ri.phone8 = ANY($4) OR (ri.phone8 IS NULL AND pl.phone8 = ANY($4)))
      LIMIT 1`,
    [sheetId, tabName, rowIndex, phoneList]
  );
  return rows.length > 0;
}

/**
 * 탭의 [리뷰] 폴더 + (슬롯 서브폴더) + [수정대기] 스테이징 폴더 확보.
 *   review-upload 와 동일 규칙: 기본 'review' 슬롯은 [리뷰] 바로 아래, 그 외는 라벨 서브폴더.
 * @returns {{ reviewFolderId, targetFolderId, stagingFolderId, campaignLabel }}
 */
async function _resolveFolders(sheetId, tabName, slot, { withStaging = true } = {}) {
  const rootFolderId = process.env.AI_REVIEW_FOLDER_ID || process.env.DRIVE_ROOT_FOLDER_ID;
  if (!rootFolderId) throw new Error('AI_REVIEW_FOLDER_ID 미설정');

  const { rows: tc } = await pool.query(
    'SELECT folder_url, campaign_name, display_name, capture_slots, income_type FROM tab_configs WHERE sheet_id = $1 AND tab_name = $2 LIMIT 1',
    [sheetId, tabName]
  );
  const cfg = tc[0] || {};

  let reviewFolderId = cfg.folder_url ? driveService.extractFolderIdFromUrl(cfg.folder_url) : null;
  if (!reviewFolderId) {
    /* ★ 무시트 작업(D2-a)은 업체명 — review-upload 와 **같은 이름**이어야 한다.
       갈리면 같은 탭의 캡처가 서로 다른 폴더 두 곳에 생긴다. */
    let sheetTitle = cfg.campaign_name || tabName;
    try {
      const t = await require('../services/folderTitle.service').resolveSheetlessFolderTitle(sheetId, tabName);
      if (t) sheetTitle = t;
    } catch (_) { /* 판정 실패 = 기존 값 */ }
    const r = await driveService.ensureReviewFolderPath(rootFolderId, sheetTitle, tabName);
    reviewFolderId = r.id;
    // 새로 만든 리뷰 폴더면 tab_configs 에 URL 저장(다음 업로드/조회 재사용)
    try {
      await pool.query(
        'UPDATE tab_configs SET folder_url = $1, updated_at = NOW() WHERE sheet_id = $2 AND tab_name = $3 AND (folder_url IS NULL OR folder_url = $4)',
        [r.url, sheetId, tabName, '']
      );
    } catch (_) {}
  }
  if (!reviewFolderId) throw new Error('리뷰 폴더를 확보하지 못했습니다.');

  // 대상 폴더(구 파일이 사는 곳): 기본 슬롯은 [리뷰], 현금영수증은 비공개 구매캡처 경로,
  // 그 외는 [리뷰] 아래 슬롯 라벨 서브폴더.
  let targetFolderId = reviewFolderId;
  let isReceipt = false;
  if (slot && slot !== 'review') {
    // 라벨 판정은 공용 유틸 — 현영 자동 슬롯도 같은 폴더명을 쓰게(업로드 경로와 일치해야 파일이 흩어지지 않음)
    const rt = await reviewTypeForTab({ sheetId, tabName }).catch(() => null);
    const cr = await require('../services/cashReceiptContext.service')
      .cashReceiptRequiredForTab({ sheetId, tabName }).catch(() => null);
    const label = slotLabelOf(cfg.capture_slots, cfg.income_type, slot, rt, cr === true);
    if (isCashReceiptSlot(cfg.capture_slots, cfg.income_type, slot, rt, cr === true)) {
      isReceipt = true;
      targetFolderId = await fileRouteService.resolveTargetFolder({
        target: 'receipt', sheetId, tabName, reviewBaseFolderId: reviewFolderId, receiptLabel: label,
      });
      // 현금영수증은 업체 공개 가능성이 있는 [리뷰] 폴더로 절대 폴백하지 않는다.
      if (!targetFolderId) throw new Error('비공개 현금영수증 폴더를 확보하지 못했습니다.');
    } else {
      const sf = await driveService.getOrCreateSubFolder(reviewFolderId, label);
      targetFolderId = sf.id;
    }
  }

  // 스테이징: 최상위 [리뷰수정대기] — 모든 탭 [리뷰] 폴더 "밖"에 격리한다.
  //   ★ folder-audit(탭별 [리뷰] 재귀 스캔)는 [리뷰] 밖이라 승인 전 파일을 안 셈.
  //   ★ relocate-orphan-reviews(전역 키워드 검색)는 리뷰형식 파일명만 대상 → 스테이징
  //     파일명을 비리뷰형식(수정대기_*)으로 두어 승인 전 [리뷰]로 승격/링크되는 것을 막는다.
  //   ★ 승인(withStaging:false)은 스테이징 폴더가 필요 없다 — Drive 검색 1회를 아낀다(캐시가 식었을 때).
  //   ★★ 현금영수증은 링크 공개인 최상위 아래에 두지 않는다 — 그 (비공개) 영수증 폴더 안 [리뷰수정대기] 에 둔다
  //     (결정 433 · 완화 금지). 승인은 같은 영수증 폴더로 옮기고, 반려는 휴지통 — 어느 쪽도 공개 트리를 지나지 않는다.
  const rootFolderIdForStaging = isReceipt ? targetFolderId : rootFolderId;
  const staging = withStaging ? await driveService.getOrCreateSubFolder(rootFolderIdForStaging, '[리뷰수정대기]') : null;

  const campaignLabel = cfg.display_name || cfg.campaign_name || tabName;
  return { reviewFolderId, targetFolderId, stagingFolderId: staging ? staging.id : null, campaignLabel, isReceipt };
}

/**
 * 교체된 구 파일 "보관 전용" 폴더 확보 — 최상위 [리뷰교체보관].
 *   휴지통 폐기가 아니라 원본 보존이 목적. 모든 탭 [리뷰] 폴더 밖이라 report/폴더점검이 안 셈.
 */
async function _resolveArchiveFolder() {
  const rootFolderId = process.env.AI_REVIEW_FOLDER_ID || process.env.DRIVE_ROOT_FOLDER_ID;
  if (!rootFolderId) throw new Error('AI_REVIEW_FOLDER_ID 미설정');
  const f = await driveService.getOrCreateSubFolder(rootFolderId, '[리뷰교체보관]');
  return f.id;
}

/**
 * 보관 파일명 규칙: 교체전_{yyyyMMdd_HHmmss}_{리뷰어}_{캠페인/탭}_행{행번호}.{확장자}
 *   - "교체전_" 표식(비리뷰형식이라 리뷰정리 도구가 승격 안 함)
 *   - 승인(교체) 시각(KST)로 정렬 가능 + 리뷰어/캠페인/행으로 역추적 가능
 */
function _archiveName(r, origName) {
  const ext = (String(origName || '').match(/\.([A-Za-z0-9]+)$/) || [, 'jpg'])[1];
  const clean = (s) => String(s || '').replace(/[\/\\:*?"<>|]/g, '_').replace(/\s+/g, '').slice(0, 24);
  const kst = new Date(Date.now() + 9 * 3600 * 1000);
  const ts = kst.toISOString().replace(/[-:T]/g, '').slice(0, 15).replace(/^(\d{8})(\d{6}).*/, '$1_$2');
  return `교체전_${ts}_${clean(r.reviewer_name || '익명')}_${clean(r.campaign_label || r.tab_name)}_행${r.row_index || 0}.${ext}`;
}

// ═══════════════════════════════════════════════════════════
// 리뷰어 측 (서명 세션 + 세션 소유 phone8 강한-키 게이트)
// ═══════════════════════════════════════════════════════════

// GET /api/review-edit/my-files?phone8&sheetId&tabName&rowIndex
//   그 행의 소유(강한-키)가 확인되면 제출 이미지 목록(썸네일용 fileId 포함) + 대기중 요청을 반환.
router.get('/my-files', reviewerSessionMiddleware, async (req, res) => {
  try {
    const p8 = _p8(req.query.phone8);
    const sheetId = req.query.sheetId;
    const tabName = req.query.tabName;
    const rowIndex = parseInt(req.query.rowIndex, 10);
    if (p8.length !== 8 || !sheetId || !tabName || !Number.isInteger(rowIndex)) {
      return res.status(400).json({ ok: false, error: '잘못된 요청입니다.' });
    }

    const phoneList = await _sessionPhoneList(req.reviewer);
    if (!phoneList.includes(p8)) {
      return res.status(403).json({ ok: false, error: '로그인한 리뷰어의 제출 내역만 조회할 수 있습니다.' });
    }
    if (!(await _verifyRowOwnership(phoneList, sheetId, tabName, rowIndex))) {
      return res.status(403).json({ ok: false, error: '본인 제출 내역만 조회할 수 있습니다.' });
    }

    const { rows: files } = await pool.query(
      `SELECT file_id, file_name, file_url, slot_key, uploaded_at
         FROM review_submissions
        WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3
          AND file_id IS NOT NULL AND file_id <> ''
          AND COALESCE(slot_key, '') <> 'trashed'
        ORDER BY slot_key, uploaded_at ASC NULLS LAST`,
      [sheetId, tabName, rowIndex]
    );

    // 슬롯 라벨
    const { rows: tc } = await pool.query(
      'SELECT capture_slots, income_type FROM tab_configs WHERE sheet_id = $1 AND tab_name = $2 LIMIT 1',
      [sheetId, tabName]
    );
    // ★ 087 2차: 라벨도 리뷰타입을 봐야 '구매확정' 자리가 '리뷰'로 표시되지 않는다
    const _rt = await reviewTypeForTab({ sheetId, tabName }).catch(() => null);
    const _cr = await require('../services/cashReceiptContext.service')
      .cashReceiptRequiredForTab({ sheetId, tabName }).catch(() => null);
    const slotLabel = (k) => slotLabelOf(tc[0]?.capture_slots, tc[0]?.income_type, k, _rt, _cr === true);

    // 이 행의 대기중 요청(슬롯/파일별 UI 잠금용)
    const { rows: pending } = await pool.query(
      `SELECT id, slot_key, old_file_id, created_at
         FROM review_edit_requests
        WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3 AND status = 'pending'`,
      [sheetId, tabName, rowIndex]
    );

    res.json({
      ok: true,
      files: files.map(f => _withT({
        fileId: f.file_id,
        fileName: f.file_name || '',
        slotKey: f.slot_key || 'review',
        slotLabel: slotLabel(f.slot_key || 'review'),
        uploadedAt: f.uploaded_at,
      })),
      pending: pending.map(p => ({ id: p.id, slotKey: p.slot_key, oldFileId: p.old_file_id, createdAt: p.created_at })),
    });
  } catch (err) {
    logger.error(`[review-edit] my-files 실패: ${err.message}`);
    res.status(500).json({ ok: false, error: '조회 중 오류가 발생했습니다.' });
  }
});

// ── 리뷰가이드 [머리말] 고르기 = 발행 프리필 서버 사본 `_woPickSections`(결정 282) 단일 출처.
//    ★ 결정 384 — 여기 있던 옛 사본(_pickReviewGuide)은 282 때 갱신이 빠져, 대괄호가 하나라도 있으면
//      사람이 쓴 「[키워드] …」까지 통째로 버렸다(공고 화면엔 보이는데 참여상품 정보 팝업만 빈칸). 사본을 다시 만들지 않는다.
const { _woPickSections } = require('../utils/woCampaignPrefill.generated');
// 리뷰가이드 첨부 사진 — 공고 화면 렌더러(campaign-workdetail.js imageListHtml)가 받는 우리 사진 통로 형식만.
//   호스트는 화면이 신뢰 베이스로 다시 만든다. 이미 공고 카드에 공개되는 값이라 새로 드러나는 정보는 없다.
const _GUIDE_IMAGE_RE = /\/api\/order\/guide-image\/([-\w]{20,})$/;
function _guideImageList(list) {
  if (!Array.isArray(list)) return [];
  const out = []; const seen = new Set();
  for (const v of list) {
    const m = typeof v === 'string' ? v.match(_GUIDE_IMAGE_RE) : null;
    if (!m || seen.has(m[1])) continue;
    seen.add(m[1]); out.push(v);
    if (out.length >= 20) break;
  }
  return out;
}

// GET /api/review-edit/participation-brief?phone8&sheetId&tabName&gid&rowIndex
//   리뷰 내역 카드 → "참여상품 정보" 시트용. 행 소유권(강한-키) 통과 시에만 그 행의 연결 공고
//   brief(제목·카톡URL·상품URL·상품정보·리뷰가이드·본인 구매캡처)를 반환. 카톡 URL과 구매캡처는
//   이름 단독 약한-키론 절대 안 나간다
//   (참여형 chat_url 게이트와 동일 사상 — my-files 소유권 술어 재사용).
router.get('/participation-brief', reviewerSessionMiddleware, async (req, res) => {
  try {
    const p8 = _p8(req.query.phone8);
    const sheetId = req.query.sheetId;
    const tabName = req.query.tabName;
    const rowIndex = parseInt(req.query.rowIndex, 10);
    if (p8.length !== 8 || !sheetId || !tabName || !Number.isInteger(rowIndex)) {
      return res.status(400).json({ ok: false, error: '잘못된 요청입니다.' });
    }

    let phoneList = await _sessionPhoneList(req.reviewer);
    if (req.reviewer && req.reviewer.loginKind === 'sub') {
      const loginPhone8 = _p8(req.reviewer.loginPhone8).slice(-8);
      phoneList = phoneList.filter(phone => phone === loginPhone8);
    }
    if (!phoneList.includes(p8)) {
      return res.status(403).json({ ok: false, error: '로그인한 리뷰어의 참여 내역만 조회할 수 있습니다.' });
    }
    if (!(await _verifyRowOwnership(phoneList, sheetId, tabName, rowIndex))) {
      return res.status(403).json({ ok: false, error: '본인 참여 내역만 조회할 수 있습니다.' });
    }

    // ★ gid는 클라이언트를 신뢰하지 않고 소유권 검증된 (sheetId, tabName)로 서버가 재도출.
    //   클라이언트 gid를 쓰면 같은 시트의 형제 캠페인 gid를 넘겨 그 공고의 chat_url/product_url을
    //   열람하는 교차 캠페인 유출이 가능하므로(소유권은 tabName으로만 검증됨) tab_configs에서 도출한다.
    let ownGid = '';
    try {
      const { rows: tc } = await pool.query(
        'SELECT tab_gid FROM tab_configs WHERE sheet_id = $1 AND tab_name = $2 LIMIT 1',
        [sheetId, tabName]
      );
      ownGid = (tc[0] && tc[0].tab_gid) || '';
    } catch (_) { /* gid 도출 실패 → 탭명 매칭만(fail-soft) */ }

    // ★ D: 이 행의 **작업 옵션(리뷰 형태)** — 관리자가 로스터에 미리 적어둔 '텍스트'·'포토리뷰' 같은
    //   작업지시다. 지금까지 관리자만 보고 리뷰어는 자기 행의 지시를 확인할 방법이 없었다.
    //   ★ 판정은 전용 `리뷰옵션` 헤더 + `optionWriteColumns`(상품 옵션 매퍼 파생) —
    //     '옵션금액'(=결제금액 칸)·'비고(옵션확인)'을 오분류하면 금액·메모가 새어 나간다.
    //   ★ row_json 은 헤더명→값 맵(columnResolver)이라 키 순서 = 헤더 순서. 읽기 전용·fail-soft.
    let workOptions = [];
    try {
      const { rows: ri } = await pool.query(
        `SELECT row_json FROM review_index
          WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3 LIMIT 1`,
        [sheetId, tabName, rowIndex]
      );
      const rj = ri[0] && ri[0].row_json;
      if (rj && typeof rj === 'object') {
        const { optionWriteColumns } = require('../services/orderLedger.service');
        const { isReviewOptionHeader } = require('../utils/reviewType');
        const headers = Object.keys(rj);
        const optionHeaders = headers.filter(isReviewOptionHeader)
          .concat(optionWriteColumns(headers).map(i => headers[i]));
        workOptions = [...new Set(optionHeaders)]
          .map(label => ({ label, value: String(rj[label] == null ? '' : rj[label]).trim() }))
          .filter(o => o.label && o.value);
      }
    } catch (_) { /* 표시용 — 실패해도 나머지 brief 는 그대로 나간다 */ }

    // 이 행(시트/탭)에 연결된 공고 — 서버도출 gid 우선 → 탭명 폴백
    const { rows: camps } = await pool.query(
      `SELECT id, title, chat_url, landing_url, source_work_order_id, work_detail
         FROM recruit_campaigns
        WHERE linked_sheet_id = $1
          AND (($2 <> '' AND linked_tab_gid = $2) OR linked_tab_name = $3)
        ORDER BY ($2 <> '' AND linked_tab_gid = $2) DESC, created_at DESC
        LIMIT 1`,
      [sheetId, ownGid, tabName]
    );
    /* ★ M2: 이 행의 **입금 결과**(리뷰비 이체). 리뷰어가 "언제 · 어떤 이름으로" 들어왔는지를
       확인할 곳이 지금까지 없었다(입금완료 배지뿐).
       ★★ 리뷰어에게 나가는 값이라 **계좌번호·관리자 실명·은행 응답 원문은 싣지 않는다** —
         통장표시(입금명)는 리뷰어 통장에 실제로 찍히는 이름이라 노출해도 되는 값이다.
       ★ 실패 건은 사유를 자세히 적지 않고 "계좌 정보를 확인해 주세요"로 통일(사용자 확정 ⑤).
       ★ 읽기 전용·fail-soft — 실패해도 나머지 brief 는 그대로 나간다. */
    let payment = null;
    try {
      const { rows: pay } = await pool.query(
        `SELECT status, paid_at, amount, transfer_memo
           FROM payment_batch_items
          WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3
            AND status IN ('paid','failed')
            -- 결정 292 — 리뷰비만 보낸 항목(제품비 업체 작업)은 페이백이 아니다: 1천원만 받았는데 "페이백 완료"로 보이면 안 되고,
            -- 업체가 적은 제품비 입금일(아래 작업보드 입금 칸)을 가리지도 않게 뺀다.
            AND NOT ${require('../services/payment.service').feeOnlyItemSql()}
          ORDER BY (status = 'paid') DESC, created_at DESC
          LIMIT 1`,
        [sheetId, tabName, rowIndex]
      );
      if (pay.length) {
        payment = pay[0].status === 'paid'
          ? { status: 'paid', paidAt: pay[0].paid_at, amount: Number(pay[0].amount || 0), memo: pay[0].transfer_memo || '' }
          : { status: 'failed' };
      }
    } catch (_) { /* 표시용 — fail-soft */ }

    /* ★ 관리자가 작업보드에서 **수동으로 확정한 입금일**(우클릭 [💰 입금수정]) — 이체 회차를 타지
       않은 건(외부 이체·통장 직접 송금)은 `payment_batch_items` 가 없어 리뷰어 화면에 날짜가 한 번도
       뜨지 않았다(배지만). 작업보드 입금 칸이 그 건의 유일한 근거이므로 그 값을 페이백 날짜로 쓴다.
       ★★ 근거의 우선순위는 **이체 원장이 먼저**다 — 자동 반영이 있으면 그 값이 이긴다(위에서 이미 잡힘).
       ★ 관리자가 칸을 비우면 여기도 자동으로 사라진다(같은 칸 하나만 본다 = 사본 0).
       ★ 읽기 전용·fail-soft. */
    if (!payment) {
      try {
        const { rows: dep } = await pool.query(
          `SELECT btrim(COALESCE(cp.row_json ->> ri.submit_col2, '')) AS "depositCell"
             FROM review_index ri
             JOIN campaign_participants cp
               ON cp.sheet_id = ri.sheet_id AND cp.tab_name = ri.tab_name AND cp.seq = ri.row_index
              AND cp.deleted_at IS NULL
            WHERE ri.sheet_id = $1 AND ri.tab_name = $2 AND ri.row_index = $3
              AND COALESCE(ri.submit_col2, '') <> ''
            LIMIT 1`,
          [sheetId, tabName, rowIndex]
        );
        const cell = (dep[0] && dep[0].depositCell) || '';
        if (cell) payment = { status: 'paid', paidDate: cell };
      } catch (_) { /* 표시용 — fail-soft */ }
    }

    /* ★ 본인이 제출한 구매 캡처 — 위의 강한 행 소유권 검증을 통과한 뒤, 현재 작업표 줄이
       직접 가리키는 주문 원장만 읽는다. 좌표가 같다는 이유로 과거 주문을 추측해 붙이면
       재사용된 줄에서 다른 리뷰어의 캡처가 노출될 수 있으므로 `order_submission_id` 없는
       레거시 줄은 fail-closed(버튼 비활성)한다. 파일 ID는 기존 이미지 프록시에서만 사용한다.
       ★ 결정 371 — 네이버·쿠팡 동시진행 묶음 주문은 사진을 구매처별 표에 두고 옛 칸을 채우지 않는다(결정 338/355).
         같은 소유권 조건을 통과한 **같은 주문 줄**이 묶음이면 그 주문의 지금 사진을 구매처 이름과 함께 내려준다.
         보통 주문은 종전 응답 그대로({fileId,fileId2,uploadedAt}). */
    let purchaseCapture = null;
    try {
      const { rows: caps } = await pool.query(
        `SELECT os.capture_file_id, os.capture_uploaded_at, os.submitted_at, os.capture_file_id_2,
                os.id AS order_submission_id, ${isDualBundleSql('os')} AS is_dual_bundle
           FROM campaign_participants cp
           JOIN order_submissions os
             ON os.id = cp.order_submission_id
            AND os.deleted_at IS NULL
            AND os.sheet_row = cp.seq
          WHERE cp.sheet_id = $1 AND cp.tab_name = $2 AND cp.seq = $3
            AND cp.deleted_at IS NULL
            AND (COALESCE(os.capture_file_id, '') <> '' OR ${isDualBundleSql('os')})
            AND (
              (COALESCE(cp.owner_reviewer_id, os.owner_reviewer_id) = $4
               AND (cp.owner_reviewer_id IS NULL OR cp.owner_reviewer_id = $4)
               AND (os.owner_reviewer_id IS NULL OR os.owner_reviewer_id = $4))
              OR (
                cp.owner_reviewer_id IS NULL AND os.owner_reviewer_id IS NULL
                AND COALESCE(cp.phone8, '') = ANY($5)
                AND RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8) = ANY($5)
              )
            )
            AND (NOT $6::boolean OR (
              COALESCE(cp.phone8, RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8)) = ANY($5)
              AND RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8) = ANY($5)
            ))
          LIMIT 1`,
        [sheetId, tabName, rowIndex, String(req.reviewer.ownerReviewerId), phoneList, req.reviewer.loginKind === 'sub']
      );
      if (caps.length && caps[0].is_dual_bundle) {
        const photos = await listCurrentDualCaptures(pool, caps[0].order_submission_id);
        if (photos.length) {
          purchaseCapture = {
            // 옛 화면(배포 순서)도 두 장을 보게 첫 두 장을 종전 두 칸에 싣는다. 새 화면은 photos(구매처 이름)를 쓴다.
            fileId: photos[0].fileId,
            fileId2: photos[1] ? photos[1].fileId : '',
            uploadedAt: photos[0].createdAt || caps[0].submitted_at || null,
            photos: photos.map(p => ({ fileId: p.fileId, label: p.label })),
          };
        }
      } else if (caps.length) {
        purchaseCapture = {
          fileId: String(caps[0].capture_file_id || ''),
          // 결정 288 — 구매캡처 두 번째 장(없으면 ''). 같은 소유권 검증을 통과한 같은 주문의 칸이다.
          fileId2: String(caps[0].capture_file_id_2 || ''),
          uploadedAt: caps[0].capture_uploaded_at || caps[0].submitted_at || null,
        };
      }
    } catch (_) { /* 표시용 — fail-closed */ }

    /* ★ 주문취소 가능 여부 — **판정 단일 출처**(`assessReviewerCancel`)를 화면 게이트와
       실제 실행이 함께 쓴다. 버튼을 그릴지 말지를 화면이 스스로 정하면 "보이는데 거부"가 된다.
       ★ 읽기 전용·fail-soft — 실패하면 필드를 싣지 않고(=화면은 버튼 미표시) 나머지 brief 는 그대로. */
    let cancelable = null;
    try {
      const roc = require('../services/reviewerOrderCancel.service');
      const g = await roc.assessReviewerCancel(pool, { sheetId, tabName, rowIndex });
      cancelable = { ok: g.cancelable, reason: g.reason, message: g.message, reasons: roc.CANCEL_REASONS };
      /* ★ 결정 438(Q7 ①) — 영수증리뷰 줄: 「품절」 사유를 빼고 영수증용 문구를 싣는다(판정 = 영수증 탭 · 조회 실패 = 영수증 탭). 옛 화면은 copy 를 몰라 종전 문구로 그린다. */
      if (await require('../services/receiptPool.service').isReceiptPoolTab(pool, sheetId, tabName)) {
        cancelable = { ...cancelable, reasons: roc.RECEIPT_CANCEL_REASONS, copy: roc.RECEIPT_CANCEL_COPY };
      } else if (await require('../services/bookingSlots.service').isBookingTab(pool, sheetId, tabName)) {
        /* ★ 결정 457(M4) — 예약리뷰 줄도 같다: 「품절」·「가격」 사유를 빼고 예약용 문구를 싣는다(판정 = 예약 탭 · 조회 실패 = 예약 탭). */
        cancelable = { ...cancelable, reasons: roc.BOOKING_CANCEL_REASONS, copy: roc.BOOKING_CANCEL_COPY };
      }
    } catch (_) { /* 표시용 — fail-soft */ }

    // 공고 미연결 탭(카톡 없음 → 프론트는 제출 버튼만). ★ D: 그래도 작업 옵션은 알려준다
    //   — 리뷰 형태는 공고가 아니라 **그 행**에 적힌 지시라 공고 유무와 무관하다.
    //   ★ 입금 결과도 공고와 무관하므로 같은 규율로 함께 내려준다.
    if (!camps.length) {
      const only = {};
      if (workOptions.length) only.workOptions = workOptions;
      if (payment) only.payment = payment;
      if (purchaseCapture) only.purchaseCapture = purchaseCapture;
      if (cancelable) only.cancelable = cancelable;
      return res.json({ ok: true, brief: Object.keys(only).length ? only : null });
    }
    const c = camps[0];

    // 상품 URL: 연결 작업오더 product_url → 공고 landing_url 폴백 (읽기만 · fail-soft)
    let productUrl = '';
    try {
      const { rows: wo } = await pool.query(
        `SELECT product_url FROM work_orders
          WHERE (linked_campaign_id = $1 AND $1 <> '') OR (id = $2 AND $2 <> '')
          ORDER BY (linked_campaign_id = $1) DESC, updated_at DESC LIMIT 1`,
        [c.id, c.source_work_order_id || '']
      );
      productUrl = (wo[0] && wo[0].product_url) || '';
    } catch (_) { /* fail-soft */ }
    if (!productUrl) productUrl = c.landing_url || '';

    let productLines = '', reviewGuide = '', reviewGuideImages = [];
    try {
      const wd = typeof c.work_detail === 'string' ? JSON.parse(c.work_detail) : (c.work_detail || {});
      productLines = String((wd && wd.productLines) || '').trim();
      reviewGuide = _woPickSections(String((wd && wd.reviewGuide) || ''), ['리뷰등록 가이드', '리뷰가이드', '리뷰 가이드']);
      reviewGuideImages = _guideImageList(wd && wd.reviewGuideImages);
    } catch (_) { /* work_detail 없음/파싱 실패 무시 */ }

    res.json({
      ok: true,
      brief: {
        campaignId: c.id,
        campaignTitle: c.title || '',
        chatUrl: c.chat_url || '',
        productUrl,
        productLines,
        reviewGuide,
        reviewGuideImages,    // ★ 결정 384: 리뷰가이드 첨부 사진(우리 사진 통로 주소만) — 옛 화면은 무시한다
        workOptions,          // ★ D: [{label:'리뷰옵션', value:'텍스트'}] — 그 행의 작업지시
        payment,              // ★ M2: {status:'paid', paidAt, amount, memo} | {status:'paid', paidDate} (관리자 수동 확정) | {status:'failed'} | null
        purchaseCapture,      // ★ 강한 행 소유권 + 현재 order_submission_id 로 확인된 {fileId, uploadedAt} | null
        cancelable,           // ★ 주문취소 게이트 {ok, reason, message, reasons[]} — 실패 시 null
      },
    });
  } catch (err) {
    logger.error(`[review-edit] participation-brief 실패: ${err.message}`);
    res.status(500).json({ ok: false, error: '조회 중 오류가 발생했습니다.' });
  }
});

/* ═══ POST /api/review-edit/order-cancel — 리뷰어 주문취소 (사용자 확정 2026-08-23) ═══
   body: { phone8, sheetId, tabName, rowIndex, reasonKey, reasonEtc? }
   ★★ 신규 인증 표면 0 — 이 파일의 강한-키 소유권(`_verifyRowOwnership`)을 그대로 쓴다.
   ★★ 주문 번호는 **서버가 좌표로 다시 찾는다**(요청 본문 불신) — 낡은 화면·조작 요청이
      남의 주문을 지목할 수 없다.
   ★ 실행부는 작업보드 [행 삭제]와 같은 함수(사본 0) — 보충 슬롯·장부 재생성이 함께 온다. */
router.post('/order-cancel', imageApiLimiter, async (req, res) => {
  try {
    const b = req.body || {};
    const p8 = _p8(b.phone8);
    const sheetId = String(b.sheetId || '');
    const tabName = String(b.tabName || '');
    const rowIndex = parseInt(b.rowIndex, 10);
    if (p8.length !== 8 || !sheetId || !tabName || !Number.isInteger(rowIndex)) {
      return res.status(400).json({ ok: false, error: '잘못된 요청입니다.' });
    }
    const phoneList = await _getReviewerPhoneList(p8);
    if (!(await _verifyRowOwnership(phoneList, sheetId, tabName, rowIndex))) {
      return res.status(403).json({ ok: false, error: '본인 참여 내역만 취소할 수 있습니다.' });
    }
    const roc = require('../services/reviewerOrderCancel.service');
    // ★ 사유는 **필수**(선택지 밖 값은 거부) — 왜 취소가 느는지 모르면 손을 쓸 수 없다.
    if (!roc.cancelReasonLabel(b.reasonKey)) {
      return res.status(400).json({ ok: false, code: 'reason_required', error: '취소 사유를 선택해주세요.' });
    }
    /* ★ 결정 438(Q7 ①) — 영수증리뷰 줄은 「품절」 사유를 **서버도** 받지 않는다(화면만 숨기지 않는다) · 취소는 영수증용 실행(kind:'receipt' — 품절·가격 신고로 세지 않음 · 영수증용 문구). */
    const _receiptRow = await require('../services/receiptPool.service').isReceiptPoolTab(pool, sheetId, tabName);
    if (_receiptRow && !roc.receiptCancelReasonOk(b.reasonKey)) {
      return res.status(400).json({ ok: false, code: 'reason_not_allowed', error: '영수증리뷰 참여에는 이 취소 사유를 쓸 수 없어요. 다른 사유를 선택해주세요.' });
    }
    // ★ 결정 540 — 「영수증 문제」 사유는 영수증 줄에서만 받는다.
    if (!_receiptRow && roc.isReceiptProblemReason(b.reasonKey)) {
      return res.status(400).json({ ok: false, code: 'reason_not_allowed', error: '이 참여에는 이 취소 사유를 쓸 수 없어요. 다른 사유를 선택해주세요.' });
    }
    /* ★ 결정 457(M4) — 예약리뷰 줄도 「품절」·「가격」 사유를 **서버가** 받지 않는다(2명이 「품절」을 고르면 그 예약 공고 전체가 자동으로 멈춘다 — 결정 229·259). 영수증이 아니면 예약 탭인지 본다. */
    const _bookingRow = !_receiptRow && await require('../services/bookingSlots.service').isBookingTab(pool, sheetId, tabName);
    if (_bookingRow && !roc.BOOKING_CANCEL_REASONS.some(r => r.key === String(b.reasonKey))) {
      return res.status(400).json({ ok: false, code: 'reason_not_allowed', error: '예약리뷰 참여에는 이 취소 사유를 쓸 수 없어요. 다른 사유를 선택해주세요.' });
    }
    const out = await roc.cancelOrderByReviewer({
      sheetId, tabName, rowIndex, phone8: p8,
      reviewerName: String(b.name || '').trim().slice(0, 60),
      reasonKey: b.reasonKey, reasonEtc: b.reasonEtc,
      ...(_receiptRow ? { kind: 'receipt' } : _bookingRow ? { kind: 'booking' } : {}),
    });
    if (!out.ok) return res.status(409).json(out);
    res.json(out);
  } catch (err) {
    logger.error(`[review-edit] order-cancel 실패: ${err.message}`);
    res.status(500).json({ ok: false, error: '취소 처리 중 오류가 발생했습니다.' });
  }
});

// POST /api/review-edit/request
//   body: { phone8, sheetId, tabName, gid, rowIndex, oldFileId, reason, file:{data,mimeType,name} }
//   새 파일을 [수정대기]에 스테이징만 하고 요청 원장(pending)에 기록. 실제 교체는 관리자 승인 시.
router.post('/request', imageApiLimiter, async (req, res) => {
  try {
    const p8 = _p8(req.body.phone8);
    const { sheetId, tabName, gid, oldFileId, file } = req.body;
    const rowIndex = parseInt(req.body.rowIndex, 10);
    const reason = _sanitizeReason(req.body.reason);

    if (p8.length !== 8 || !sheetId || !tabName || !Number.isInteger(rowIndex) || !oldFileId || !file || !file.data) {
      return res.json({ ok: false, error: '필수 항목이 누락되었습니다.' });
    }

    const phoneList = await _getReviewerPhoneList(p8);
    if (!(await _verifyRowOwnership(phoneList, sheetId, tabName, rowIndex))) {
      return res.status(403).json({ ok: false, error: '본인 제출 내역만 수정 요청할 수 있습니다.' });
    }

    // 교체 대상(구 파일)이 실제로 그 행에 속하는지 검증 + 슬롯/이름/URL 확보
    //   지운 사진(trashed)은 대상이 아니다 — 받아 주면 승인 때 새 사진이 휴지통 자리에 들어가 말없이 사라진다(결정 574).
    const { rows: oldRows } = await pool.query(
      `SELECT file_id, file_name, file_url, slot_key, reviewer_name
         FROM review_submissions
        WHERE file_id = $1 AND sheet_id = $2 AND tab_name = $3 AND row_index = $4
          AND COALESCE(slot_key, '') <> 'trashed'
        LIMIT 1`,
      [oldFileId, sheetId, tabName, rowIndex]
    );
    if (!oldRows[0]) {
      return res.json({ ok: false, error: '교체 대상 파일을 찾을 수 없습니다.' });
    }
    const slot = oldRows[0].slot_key || 'review';
    const reviewerName = oldRows[0].reviewer_name || '';

    // (행,슬롯)당 대기중 요청 1건 사전 체크(친절 메시지) — 최종 보장은 부분 유니크 인덱스
    const { rows: dup } = await pool.query(
      `SELECT id FROM review_edit_requests
        WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3 AND slot_key = $4 AND status = 'pending'
        LIMIT 1`,
      [sheetId, tabName, rowIndex, slot]
    );
    if (dup[0]) {
      return res.json({ ok: false, error: '이미 처리 대기 중인 수정요청이 있습니다. 관리자 확인을 기다려 주세요.', duplicated: true });
    }

    // 폴더 확보 + 새 파일 스테이징 업로드
    //   ★ 스테이징 파일명은 "비리뷰형식"(수정대기_*) — 승인 전에는 리뷰형식 파일명 재배치
    //     도구(relocate-orphan-reviews)의 reviewPattern에 걸리지 않게. 승인 시 정식명으로 rename.
    const { targetFolderId, stagingFolderId, campaignLabel, isReceipt } = await _resolveFolders(sheetId, tabName, slot);
    const newName = '수정대기_' + crypto.randomBytes(6).toString('hex') + '.jpg';
    // ★★ 현금영수증 교체 사진은 공개 링크를 만들지 않는다(결정 433 · 완화 금지) — 관리자 화면은 서버 사진 통로로 본다.
    const uploaded = await driveService.uploadFileBase64(
      file.data, newName, file.mimeType || 'image/jpeg', stagingFolderId, isReceipt ? { shareAnyone: false } : {}
    );
    const newUrl = uploaded.webViewLink || `https://drive.google.com/file/d/${uploaded.id}/view`;

    // 원장 기록 (부분 유니크 충돌 시 = 경쟁 패배 → 스테이징 파일 회수)
    const { rows: ins } = await pool.query(
      `INSERT INTO review_edit_requests
         (sheet_id, tab_name, tab_gid, row_index, slot_key, reviewer_name, phone8, campaign_label,
          old_file_id, old_file_url, old_file_name,
          new_file_id, new_file_url, new_file_name, new_parent_id, target_folder_id, reason, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'pending')
       ON CONFLICT (sheet_id, tab_name, row_index, slot_key) WHERE status = 'pending' DO NOTHING
       RETURNING id`,
      [sheetId, tabName, gid || null, rowIndex, slot, reviewerName || null, p8, campaignLabel,
       oldFileId, oldRows[0].file_url || null, oldRows[0].file_name || null,
       uploaded.id, newUrl, uploaded.name || newName, stagingFolderId, targetFolderId, reason || null]
    );
    if (!ins[0]) {
      try { await driveService.trashFiles([{ id: uploaded.id, name: newName }]); } catch (_) {}
      return res.json({ ok: false, error: '이미 처리 대기 중인 수정요청이 있습니다.', duplicated: true });
    }

    // 관리자 실시간 알림
    try {
      sse.broadcast('review_edit_request', {
        message: `리뷰 수정요청: ${campaignLabel} — ${reviewerName || '리뷰어'}`,
        requestId: ins[0].id,
        action: 'new',
      });
    } catch (_) {}

    // C/S 문의창구에 카드로 남긴다 — 관리자가 한 곳(문의)만 봐도 놓치지 않게(사용자 확정).
    //   ★ fail-soft: 실패해도 요청 접수는 이미 끝났다(csBridge 가 throw 하지 않는다).
    await csBridge.postReviewEditRequest({
      id: ins[0].id, phone8: p8, reviewer_name: reviewerName, campaign_label: campaignLabel,
      sheet_id: sheetId, tab_name: tabName, row_index: rowIndex, slot_key: slot,
      old_file_id: oldFileId, new_file_id: uploaded.id, reason: reason || '',
    });

    res.json({ ok: true, requestId: ins[0].id });
  } catch (err) {
    logger.error(`[review-edit] request 실패: ${err.message}`);
    res.json({ ok: false, error: err.message || '수정요청 처리 중 오류가 발생했습니다.' });
  }
});

// GET /api/review-edit/my-requests?phone8
//   리뷰어 본인(본인+타계정) 요청 내역 + 상태/처리메모.
router.get('/my-requests', async (req, res) => {
  try {
    const p8 = _p8(req.query.phone8);
    if (p8.length !== 8) return res.status(400).json({ ok: false, error: '잘못된 요청입니다.' });
    const phoneList = await _getReviewerPhoneList(p8);
    const { rows } = await pool.query(
      `SELECT id, campaign_label, tab_name, slot_key, old_file_name, new_file_name,
              status, admin_note, created_at, resolved_at
         FROM review_edit_requests
        WHERE phone8 = ANY($1)
        ORDER BY created_at DESC
        LIMIT 50`,
      [phoneList]
    );
    res.json({ ok: true, requests: rows });
  } catch (err) {
    logger.error(`[review-edit] my-requests 실패: ${err.message}`);
    res.status(500).json({ ok: false, error: '조회 중 오류가 발생했습니다.' });
  }
});

// POST /api/review-edit/cancel  body: { phone8, requestId }
//   리뷰어 본인이 대기중 요청을 스스로 취소 → 스테이징 파일 회수.
router.post('/cancel', async (req, res, next) => {
  const { requestId } = req.body;
  const p8 = _p8(req.body.phone8);
  if (p8.length !== 8 || !requestId) return res.status(400).json({ ok: false, error: '잘못된 요청입니다.' });

  const client = await pool.connect().catch((e) => { next(e); }); if (!client) return;
  try {
    const phoneList = await _getReviewerPhoneList(p8);
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT * FROM review_edit_requests WHERE id = $1 AND phone8 = ANY($2) FOR UPDATE`,
      [requestId, phoneList]
    );
    const r = rows[0];
    if (!r) { await client.query('ROLLBACK'); return res.status(403).json({ ok: false, error: '본인 요청만 취소할 수 있습니다.' }); }
    if (r.status !== 'pending') { await client.query('ROLLBACK'); return res.json({ ok: false, error: `이미 처리된 요청입니다 (${r.status}).`, status: r.status }); }

    await client.query(
      `UPDATE review_edit_requests SET status = 'cancelled', updated_at = NOW() WHERE id = $1`,
      [requestId]
    );
    await client.query('COMMIT');

    // 스테이징 파일 회수(커밋 후, 비치명적)
    try { if (r.new_file_id) await driveService.trashFiles([{ id: r.new_file_id, name: r.new_file_name || '' }]); } catch (_) {}
    try { sse.broadcast('review_edit_request', { message: '리뷰 수정요청 취소', requestId, action: 'cancelled' }); } catch (_) {}

    // C/S 카드도 내린다 — 안 그러면 관리자 화면에 [승인]/[반려] 가 살아 있는 좀비 카드가 남고,
    //   재요청 시 같은 행에 "처리 대기" 카드가 두 장 보인다(부분 유니크는 pending 만 막는다).
    await csBridge.markReviewEditCancelled(r);

    res.json({ ok: true });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    logger.error(`[review-edit] cancel 실패: ${err.message}`);
    res.json({ ok: false, error: err.message });
  } finally {
    client.release();
  }
});

// ═══════════════════════════════════════════════════════════
// 관리자 측 (authMiddleware + adminOrMaster)
// ═══════════════════════════════════════════════════════════

// GET /api/review-edit/list?status=pending
// (GET /api/review-edit/list 공개 경로는 삭제 — Track B 프록시가 이 핸들러를 이름으로 부른다 · 결정 270)
_handlers.reviewEditList = async (req, res) => {
  try {
    const status = ['pending', 'approved', 'rejected', 'cancelled'].includes(req.query.status)
      ? req.query.status : 'pending';
    const { rows } = await pool.query(
      `SELECT id, sheet_id, tab_name, tab_gid, row_index, slot_key, reviewer_name, phone8,
              campaign_label, old_file_id, old_file_name, new_file_id, new_file_name,
              reason, status, admin_note, created_at, resolved_at, resolved_by
         FROM review_edit_requests
        WHERE status = $1
        ORDER BY created_at DESC
        LIMIT 200`,
      [status]
    );
    const { rows: cnt } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM review_edit_requests WHERE status = 'pending'`
    );
    res.json({ ok: true, requests: rows, pendingCount: cnt[0]?.n || 0 });
  } catch (err) {
    logger.error(`[review-edit] list 실패: ${err.message}`);
    res.status(500).json({ ok: false, error: err.message });
  }
};

/**
 * 승인된 요청의 구 파일: 휴지통이 아니라 [리뷰교체보관] 폴더로 이동 + 규칙 파일명(보관 목적).
 * ★ **응답을 보낸 뒤** 돈다(2026-10-19 — 승인 대기를 줄이려고 요청 안에서 뺐다). 커밋 뒤의 비치명적 단계라
 *   종전에도 실패를 무시했다 — 실패하면 구 파일이 [리뷰] 폴더에 남는다(링크는 이미 새 파일로 바뀌었다 → 고아 캡처 정리 A 대상).
 * ★ 절대 throw 하지 않는다(응답 뒤라 잡아 줄 곳이 없다 — 처리되지 않은 rejection 은 프로세스를 흔든다).
 */
function _archiveOldFileAfterReply(committed, receiptFolderId = null) {
  if (!committed || !committed.old_file_id) return;
  setImmediate(async () => {
    try {
      /* ★★ 현금영수증의 구 파일은 링크 공개인 최상위 [리뷰교체보관] 으로 보내지 않는다 —
         그 영수증 폴더 안 [교체보관] 에 두고, 직접 걸린 공개 권한도 걷는다(결정 433 · 완화 금지). */
      if (receiptFolderId) {
        const box = await driveService.getOrCreateSubFolder(receiptFolderId, '[교체보관]');
        const om = await driveService.getFileParents(committed.old_file_id);
        const op = Array.isArray(om.parents) ? om.parents : [];
        if (!op.includes(box.id)) await driveService.moveFile(committed.old_file_id, box.id, op.join(',') || undefined);
        const rm = await driveService.removePublicLinks(committed.old_file_id);
        if (rm.failed) logger.warn(`[review-edit] 교체된 영수증 공개 권한 제거 실패: ${committed.old_file_id}`);
        try { await driveService.renameFile(committed.old_file_id, _archiveName(committed, committed.old_file_name)); }
        catch (e) { logger.warn(`[review-edit] 보관 영수증 rename 실패(무시): ${e.message}`); }
        return;
      }
      const archiveId = await _resolveArchiveFolder();
      const oldMeta = await driveService.getFileParents(committed.old_file_id);
      const oldParents = Array.isArray(oldMeta.parents) ? oldMeta.parents : [];
      const archName = _archiveName(committed, committed.old_file_name);
      if (!oldParents.includes(archiveId)) {
        try {
          await driveService.moveAndRenameFile(committed.old_file_id, archiveId, oldParents.join(',') || undefined, archName);
          return;
        } catch (e) {
          logger.warn(`[review-edit] 보관 이동+이름 한 번에 실패(2단계로 재시도): ${e.message}`);
        }
        await driveService.moveFile(committed.old_file_id, archiveId, oldParents.join(',') || undefined);
      }
      try { await driveService.renameFile(committed.old_file_id, archName); }
      catch (e) { logger.warn(`[review-edit] 보관 파일 rename 실패(무시): ${e.message}`); }
    } catch (e) {
      logger.warn(`[review-edit] 구 파일 보관 이동 실패(무시): ${e.message}`);
    }
  });
}

// POST /api/review-edit/approve  body: { id, note? }
//   ★ Drive 연산(비트랜잭셔널)은 트랜잭션 "밖"에서 먼저(멱등) 수행하고, 짧은 트랜잭션에서만
//     FOR UPDATE 재검증 + DB 포인터 스왑 + 상태확정 → 커밋 → 구 파일 [리뷰교체보관] 이동(커밋 후·비치명적).
//   → Drive 왕복 동안 커넥션/행 락을 잡지 않는다(스타베이션 방지). 이동/이름변경은 재시도 안전.
// (POST /api/review-edit/approve 공개 경로는 삭제 — Track B 프록시가 이 핸들러를 이름으로 부른다 · 결정 270)
_handlers.reviewEditApprove = async (req, res) => {
  const { id, note } = req.body;
  if (!id) return res.json({ ok: false, error: 'id가 필요합니다.' });

  // 단계별 소요(ms) — 승인 대기가 어디서 생기는지 운영 기록으로 보려고(2026-10-20 실측). 응답 직전 한 줄만 남긴다.
  const _tStart = Date.now();
  let _tPrev = _tStart;
  const _steps = [];
  const _lap = (k) => { const n = Date.now(); _steps.push(`${k}=${n - _tPrev}`); _tPrev = n; };

  try {
    // 0) 사전 로드(락 없음) — Drive 이동을 트랜잭션 밖에서 하기 위한 정보 확보
    const { rows: pre } = await pool.query('SELECT * FROM review_edit_requests WHERE id = $1', [id]);
    const r0 = pre[0];
    if (!r0) return res.json({ ok: false, error: '요청을 찾을 수 없습니다.' });
    if (r0.status !== 'pending') return res.json({ ok: false, error: `이미 처리된 요청입니다 (${r0.status}).`, status: r0.status });
    if (!r0.new_file_id) return res.json({ ok: false, error: '스테이징된 새 파일이 없습니다.' });
    _lap('load');

    // 1) 대상 폴더 확보(트랜잭션 밖) — 요청 이후 폴더가 이동/재생성됐어도 현재 [리뷰]로 배치
    // 요청 당시 저장된 폴더를 신뢰하지 않고 현재 슬롯 역할로 다시 계산한다.
    // 배포 전에 생성된 영수증 교체요청의 공개 [리뷰] 하위 target_folder_id도 여기서 교정된다.
    const _fold = await _resolveFolders(
      r0.sheet_id, r0.tab_name, r0.slot_key || 'review', { withStaging: false }
    );
    const targetFolderId = _fold.targetFolderId;
    const _isReceiptSlot = _fold.isReceipt === true;
    _lap('folders');

    // 2) 새 파일을 대상 폴더로 이동(멱등: 이미 대상이면 skip) + 정식 리뷰 파일명으로 rename
    //    (스테이징 중엔 비리뷰형식 이름이었으므로 승인 시점에 정식명으로 되돌린다)
    const meta = await driveService.getFileParents(r0.new_file_id);
    if (meta && meta.trashed) return res.json({ ok: false, error: '스테이징 파일이 삭제되어 승인할 수 없습니다.' });
    const parents = Array.isArray(meta && meta.parents) ? meta.parents : [];
    _lap('parents');
    /* ★ 정식명의 이름도 업로드와 **같은 해석**(그 행의 수취인)을 쓴다 — 여기만 참여자 이름으로 두면
       "처음 제출은 수취인인데 한 번 교체하면 주문자로 바뀌는" 드리프트가 생긴다.
       못 찾으면 종전대로 요청에 적힌 이름으로 접는다(파일명 때문에 승인이 막히면 안 된다). */
    const _finalOwner =
      (await recipientNameForRow({ db: pool, sheetId: r0.sheet_id, tabName: r0.tab_name, rowIndex: r0.row_index }))
      || r0.reviewer_name || '익명';
    const finalName = driveService.generateReviewFileName(_finalOwner, 1, 'image/jpeg');
    _lap('name');
    /* ★ 이동 + 정식명 변경을 **Drive 왕복 1회**로(2026-10-19 실측 승인 1건 5.7~9.1초 — 순차 Drive 왕복이 지배).
       한 번에 실패하면 종전 2단계로 폴백한다: 이동 실패 = 승인 실패(종전과 같다) · 이름 변경 실패 = 무시(종전과 같다). */
    if (!parents.includes(targetFolderId)) {
      try {
        await driveService.moveAndRenameFile(r0.new_file_id, targetFolderId, parents[0] || r0.new_parent_id, finalName);
      } catch (e) {
        logger.warn(`[review-edit] 이동+이름 변경 한 번에 실패(2단계로 재시도): ${e.message}`);
        await driveService.moveFile(r0.new_file_id, targetFolderId, parents[0] || r0.new_parent_id);
        try { await driveService.renameFile(r0.new_file_id, finalName); }
        catch (e2) { logger.warn(`[review-edit] 새 파일 rename 실패(무시): ${e2.message}`); }
      }
    } else {
      try { await driveService.renameFile(r0.new_file_id, finalName); }
      catch (e) { logger.warn(`[review-edit] 새 파일 rename 실패(무시): ${e.message}`); }
    }
    // ★★ 배포 전에 접수된 영수증 교체 사진은 공개 권한을 달고 있다 — 영수증 폴더로 옮긴 뒤 걷는다(결정 433 · 실패는 기록만).
    if (_isReceiptSlot) {
      try {
        const rm = await driveService.removePublicLinks(r0.new_file_id);
        if (rm.failed) logger.warn(`[review-edit] 교체 영수증 공개 권한 제거 실패: ${r0.new_file_id}`);
      } catch (_) {}
      _lap('private');
    }
    const finalUrl = r0.new_file_url || `https://drive.google.com/file/d/${r0.new_file_id}/view`;
    _lap('move');

    // 3) 짧은 트랜잭션: FOR UPDATE 재검증(이중승인 차단) + DB 포인터 스왑 + 상태확정
    const client = await pool.connect();
    let committed = null;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query('SELECT * FROM review_edit_requests WHERE id = $1 FOR UPDATE', [id]);
      const r = rows[0];
      if (!r || r.status !== 'pending') {
        await client.query('ROLLBACK');
        return res.json({ ok: false, error: '이미 처리된 요청입니다.', status: r && r.status });
      }
      // review_submissions: 구 파일 레코드를 새 파일로 (원 제출시각 uploaded_at 보존 = 제출일 유지)
      await client.query(
        `UPDATE review_submissions
            SET file_id = $1, file_url = $2, file_name = $3, file_hash = NULL
          WHERE file_id = $4 AND sheet_id = $5 AND tab_name = $6 AND row_index = $7 AND COALESCE(slot_key, '') <> 'trashed'`,
        [r.new_file_id, finalUrl, finalName, r.old_file_id, r.sheet_id, r.tab_name, r.row_index]
      );
      // 새 파일 ID에는 기존 검수 판정을 승계하지 않는다. pending 원장을 먼저 만들어 두면
      // 즉시 재검수가 실패해도 30일 업로드 시각 제한과 무관하게 다음 스윕이 다시 처리한다.
      await client.query(
        `INSERT INTO review_inspections
           (file_id, sheet_id, tab_name, row_index, reviewer_name, slot_key, status, checks, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,'pending',$7::jsonb,NOW())
         ON CONFLICT (file_id) DO NOTHING`,
        [r.new_file_id, r.sheet_id, r.tab_name, r.row_index, r.reviewer_name || null,
         r.slot_key || 'review', JSON.stringify({ replacement: { verdict: 'skip', reason: 'approved_file_replacement' } })]
      );
      // review_index: 대표이미지가 구 파일과 일치할 때만 교체 (원 연결시각 review_file_at 보존)
      await client.query(
        `UPDATE review_index
            SET review_file_id = $1, review_file_url = $2, review_file_name = $3
          WHERE sheet_id = $4 AND tab_name = $5 AND row_index = $6 AND review_file_id = $7`,
        [r.new_file_id, finalUrl, finalName, r.sheet_id, r.tab_name, r.row_index, r.old_file_id]
      );
      // 요청 확정 (새 파일 최종명/URL 스냅샷 갱신)
      await client.query(
        `UPDATE review_edit_requests
            SET status = 'approved', resolved_by = $1, resolved_at = NOW(), updated_at = NOW(),
                new_file_name = $2, new_file_url = $3, admin_note = COALESCE($4, admin_note)
          WHERE id = $5`,
        [req.admin?.name || '', finalName, finalUrl, note ? _sanitizeReason(note) : null, id]
      );
      await client.query('COMMIT');
      committed = r;
      // 결정 516 — 승인된 이미지 교체도 새 제출: 받은 사진 사용을 다시 확인한다(응답 뒤 백그라운드 · 실패해도 승인은 그대로).
      try { require('../services/photoUseCheck.service').kick({ sheetId: r.sheet_id, tabName: r.tab_name, rowIndex: r.row_index }); } catch (_) { /* 스윕이 이어서 본다 */ }
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw e;
    } finally {
      client.release();
    }
    _lap('db');

    // 4) 구 파일 [리뷰교체보관] 이동은 **응답을 보낸 뒤**에 한다(아래 _archiveOldFileAfterReply) — 비치명적 단계라
    //    승인 결과와 무관하고, Drive 왕복 2~3회가 승인 대기 시간을 늘리던 자리다(2026-10-19 실측).

    // 현금영수증 교체본은 입금 조건에 직접 영향을 주므로 승인 요청 안에서 바로 재검수한다.
    // 실패 시 위 pending 원장이 남아 다음 스윕 또는 내부 정상 승인으로 처리할 수 있다.
    try {
      const { rows: tc } = await pool.query(
        'SELECT capture_slots, income_type FROM tab_configs WHERE sheet_id = $1 AND tab_name = $2 LIMIT 1',
        [committed.sheet_id, committed.tab_name]
      );
      const rt = await reviewTypeForTab({ sheetId: committed.sheet_id, tabName: committed.tab_name }).catch(() => null);
      const cr = await require('../services/cashReceiptContext.service')
        .cashReceiptRequiredForTab({ sheetId: committed.sheet_id, tabName: committed.tab_name }).catch(() => null);
      if (isCashReceiptSlot(tc[0]?.capture_slots, tc[0]?.income_type,
        committed.slot_key || 'review', rt, cr === true)) {
        const f = await driveService.downloadFile(committed.new_file_id);
        if (!f || !f.buffer) throw new Error('교체 영수증 파일을 받지 못했습니다');
        const b64 = f.buffer.toString('base64');
        const inspect = require('../services/reviewInspect.service');
        const inspection = await inspect.inspectSubmission({
          base64: b64, mimeType: f.mimeType || 'image/jpeg', fileId: committed.new_file_id,
          fileHash: crypto.createHash('sha256').update(f.buffer).digest('hex'),
          sheetId: committed.sheet_id, tabName: committed.tab_name, rowIndex: committed.row_index,
          reviewerName: committed.reviewer_name, slotKey: committed.slot_key || 'review', slotRole: 'receipt',
        });
        if (inspection?.persisted !== true) {
          logger.warn('[review-edit] 교체 영수증 즉시 재검수 저장 실패(pending 유지)');
        }
        await inspect.saveFileHash({
          fileId: committed.new_file_id,
          fileHash: crypto.createHash('sha256').update(f.buffer).digest('hex'),
        });
      }
    } catch (e) {
      logger.warn(`[review-edit] 교체 영수증 즉시 재검수 실패(pending 유지): ${e.message}`);
    }
    _lap('receipt');

    // 5) 관리자 위젯 실시간 갱신
    try { sse.broadcast('review_edit_request', { message: '리뷰 수정요청 승인 완료', requestId: id, action: 'approved' }); } catch (_) {}

    // 6) 리뷰어 채팅에 자동 통지 + C/S 카드 상태 갱신 — 관리자가 따로 타이핑하지 않게.
    //    ★ 여기(서비스 호출)라서 **어느 화면에서 눌렀든** 똑같이 간다(기존 관리자페이지 포함).
    //    ★ 커넥션을 반납한 뒤에 부른다(csBridge 는 같은 풀에서 새 커넥션을 얻는다).
    await csBridge.postReviewEditDecision(committed, 'approved', note ? _sanitizeReason(note) : '', req.admin?.name || '관리자');
    _lap('notify');
    logger.info(`[review-edit] approve 단계별 ms: ${_steps.join(' ')} 합계=${Date.now() - _tStart}`);

    res.json({ ok: true });
    _archiveOldFileAfterReply(committed, _isReceiptSlot ? targetFolderId : null);
  } catch (err) {
    logger.error(`[review-edit] approve 실패: ${err.message}`);
    res.json({ ok: false, error: err.message || '승인 처리 중 오류가 발생했습니다.' });
  }
};

// POST /api/review-edit/reject  body: { id, note? }
//   ★ note(반려 사유) **필수**(사용자 확정) — 이 사유가 그대로 리뷰어 채팅에 자동 전송되므로,
//     비워 두면 리뷰어는 "반려됐다"만 알고 무엇을 고쳐야 하는지 모른 채 다시 요청하게 된다.
// (POST /api/review-edit/reject 공개 경로는 삭제 — Track B 프록시가 이 핸들러를 이름으로 부른다 · 결정 270)
_handlers.reviewEditReject = async (req, res, next) => {
  const { id, note } = req.body;
  if (!id) return res.json({ ok: false, error: 'id가 필요합니다.' });
  const rejectNote = _sanitizeReason(note || '');
  if (!rejectNote.trim()) return res.json({ ok: false, error: '반려 사유를 입력해 주세요. (리뷰어에게 그대로 전달됩니다)' });

  let committed = null;
  const client = await pool.connect().catch((e) => { next(e); }); if (!client) return;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`SELECT * FROM review_edit_requests WHERE id = $1 FOR UPDATE`, [id]);
    const r = rows[0];
    if (!r) { await client.query('ROLLBACK'); return res.json({ ok: false, error: '요청을 찾을 수 없습니다.' }); }
    if (r.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.json({ ok: false, error: `이미 처리된 요청입니다 (${r.status}).`, status: r.status });
    }

    await client.query(
      `UPDATE review_edit_requests
          SET status = 'rejected', resolved_by = $1, resolved_at = NOW(), updated_at = NOW(),
              admin_note = $2
        WHERE id = $3`,
      [req.admin?.name || '', rejectNote, id]
    );
    await client.query('COMMIT');
    committed = r;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    logger.error(`[review-edit] reject 실패: ${err.message}`);
    return res.json({ ok: false, error: err.message });
  } finally {
    client.release();
  }

  // ★★ 커밋·커넥션 반납 **뒤에** 후처리한다.
  //   ① csBridge 는 같은 풀에서 커넥션을 새로 얻는다 — 쥔 채로 부르면 동시 반려가 풀 크기만큼
  //      겹칠 때 서로를 기다리는 자기교착이 된다(승인 경로와 같은 규율).
  //   ② 이미 커밋된 뒤이므로 여기서 실패해도 ROLLBACK 하지 않는다 — "반려됐는데 실패 표시" 금지.
  try {
    try { if (committed.new_file_id) await driveService.trashFiles([{ id: committed.new_file_id, name: committed.new_file_name || '' }]); } catch (_) {}
    try { sse.broadcast('review_edit_request', { message: '리뷰 수정요청 반려', requestId: id, action: 'rejected' }); } catch (_) {}
    await csBridge.postReviewEditDecision(committed, 'rejected', rejectNote, req.admin?.name || '관리자');
  } catch (e) {
    logger.warn(`[review-edit] reject 후처리 실패(무시): ${e.message}`);
  }
  res.json({ ok: true });
};

// ★ 이름을 빼거나 바꾸면 trackB 가 기동 시 바로 실패한다(fail-closed) — 옛 공개 경로를 지워도 Track B 는 그대로다.
router.handlers = Object.freeze(_handlers);

module.exports = router;
/* 작업보드 [🖼 리뷰캡처 교체](reviewCaptureReplace.service)가 **같은 폴더 판정**을 쓰도록 내보낸다
   (사본 금지 — 갈리면 직원 교체본과 리뷰어 교체요청 승인본이 다른 폴더에 쌓인다). */
module.exports._resolveFolders = _resolveFolders;
