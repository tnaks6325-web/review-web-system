const express = require('express');
const router = express.Router();
// Track B(trackB.routes.js)가 경로 문자열 대신 이름으로 부르는 핸들러 모음 — 맨 아래 router.handlers 로 내보낸다(결정 270).
const { lastRouteHandler } = require('../utils/routeHandlers');
const _handlers = {};
const jwt = require('jsonwebtoken');
const { authMiddleware, adminOrMasterMiddleware } = require('../middleware/auth.middleware');
const { registerLimiter, loginAttemptGuard, imageApiLimiter, intranetLoginLimiter } = require('../middleware/rateLimit.middleware');
const { issueCampaignTokenForIntranetAdmin } = require('../services/reviewerCampaignEditor.service');
const {
  registerReviewer,
  verifyReviewer,
  lookupPhone,
  handleReviewerProfile,
  changeOwnerName,
} = require('../services/reviewer.service');
const pool = require('../db/pool');
const { isDualBundleSql, dualCaptureCompleteSql } = require('../utils/dualCaptureComplete');
const { captureWaivedSql } = require('../utils/captureWaived');
const { logger } = require('../utils/logger');
const { addClient, emitCsInquiry } = require('../utils/sse');
const { _getReviewerPhoneList, PAYMENT_COL_KEYWORDS } = require('../services/search.service');
const adminNickname = require('../services/adminNickname.service');
// ★ 082: 기간별 리뷰비 — 판정은 utils/campaignFee 가 단일 출처(화면마다 규칙을 만들면 합계가 갈라진다)
const { resolveReviewFee, sheetDateToIso, toKstDate } = require('../utils/campaignFee');
const { resolveDeliveryReviewFee } = require('../utils/deliveryReviewFee');
const { extractAmountNumber } = require('../utils/paymentAmount');
const { normalizeStoredBanner, validateBannerInput, toPublicBanner } = require('../utils/reviewerHomeBanner');
const purchaseSessions = require('../services/purchaseSubmissionSession.service');
const {
  issueReviewerSession,
  verifyReviewerSession,
  reviewerSessionMiddleware,
} = require('../services/reviewerSession.service');
const { rejectSuspendedReviewer } = require('../services/reviewerSuspension.service');   // ★ 결정 450 — 정지 리뷰어는 구매양식 명의 확인 단계도 못 연다(한 도우미)
const reviewerOrderIdentity = require('../services/reviewerOrderIdentity.service');
const { earningsCandidates } = require('../services/reviewEarningsCandidates.service');
const { boundedReviewRead } = require('../services/boundedReviewRead.service');
const { loadWorkboardAmounts, workboardAmountKey } = require('../services/paymentWorkboardAmount.service');


/**
 * ★ 결정 214: 순차진행 공고의 "참여 중" 내역은 **내가 고른 상품**의 제목·사진으로 고정한다.
 * (참여 전 화면은 지금 모집 중 상품으로 바뀌므로, 공고 저장 제목을 그대로 쓰면 다른 상품 이름이 보일 수 있다.)
 * 판정·치환 단일 출처 = utils/sequentialDisplay.joinedDisplay · 순차 판정 = campaignState.fetchSequentialCampaignIds.
 * ★ fail-soft — 조회 실패면 종전(공고 제목·사진) 그대로.
 */
async function _applyJoinedDisplay(holdRows) {
  const rows = (holdRows || []).filter(h => h && h.optionKey && h.campaignId);
  if (!rows.length) return;
  try {
    const { fetchSequentialCampaignIds } = require('../services/campaignState.service');
    const { joinedDisplay } = require('../utils/sequentialDisplay');
    const ids = [...new Set(rows.map(h => String(h.campaignId)))];
    const seq = await fetchSequentialCampaignIds(pool, ids);
    const seqIds = ids.filter(id => seq.has(id));
    if (!seqIds.length) return;
    const { rows: opts } = await pool.query(
      `SELECT campaign_id, opt_key, product_name, unit_kind, thumbnail_url
         FROM campaign_options WHERE campaign_id = ANY($1) ORDER BY campaign_id, (status='closed'), sort_order, id`, [seqIds]);
    const byCamp = new Map();
    for (const o of opts) {
      if (!byCamp.has(o.campaign_id)) byCamp.set(o.campaign_id, []);
      byCamp.get(o.campaign_id).push({ optKey: o.opt_key, productName: o.product_name || '',
        unitKind: o.unit_kind === 'product' ? 'product' : 'option', thumbnailUrl: o.thumbnail_url || '' });
    }
    for (const h of rows) {
      const views = byCamp.get(String(h.campaignId));
      if (!views) continue;
      const joined = views.find(v => v.optKey === h.optionKey);
      if (!joined) continue;
      const d = joinedDisplay({ title: h.title, thumbnailUrl: h.thumbnailUrl }, views, joined);
      h.title = d.title;
      h.thumbnailUrl = d.thumbnailUrl;
    }
  } catch (e) {
    logger.warn(`[reviewer] 순차진행 참여 내역 표시 실패(종전 표시): ${e.message}`);
  }
}

router.get('/participations', reviewerSessionMiddleware, async (req, res, next) => {
  res.set('Cache-Control','no-store');
  try {
    const session=req.reviewer;
    const history=require('../services/reviewerHistory.service');
    if (!await history.availability(session.ownerReviewerId)) {
      return res.json({ok:true,mode:'legacy',reason:'ownership_not_certified'});
    }
    const phone=String(session.loginPhone8||'').replace(/\D/g,'').slice(-8);
    if(phone.length!==8) return res.status(401).json({ok:false,code:'REVIEWER_AUTH_INVALID',error:'다시 로그인해 주세요.'});
    const sub=session.loginKind==='sub';
    const identity=sub ? await require('../services/reviewerIdentity.service').resolveParticipantIdentity({
      ownerReviewerId:session.ownerReviewerId,participantPhone8:phone}) : null;
    const result=await require('../services/search.service').searchByName('',phone,{
      ownerHistory:true,ownerReviewerId:session.ownerReviewerId,ownerPhone8s:[phone],strictPhoneScope:true,
      restrictParticipant:sub,participantIdentityId:identity&&identity.id||null,includeSubmitted:true,
      historyStatus:req.query.status||'all',historyLimit:req.query.limit,historyCursor:req.query.cursor,
    });
    res.json({ok:true,...result});
  } catch(err) {
    if(err.code==='HISTORY_CURSOR_INVALID') return res.status(409).json({ok:false,code:err.code,error:err.message});
    next(err);
  }
});

// 참여행 → 주문 → 신청 → 과거 링크의 소유자 우선순위를 participant identity에도 적용한다.
// 충돌하는 하위 레코드의 identity를 채택하면 타계정 자신의 행이 화면에서 사라질 수 있다.
function _participantIdentityByOwnerSql({ cp = null, os = null, ca = null, pl = null } = {}) {
  const aliases = [cp, os, ca, pl].filter(Boolean);
  const owner = `COALESCE(${aliases.map(a => `${a}.owner_reviewer_id`).join(', ')})`;
  return `COALESCE(${aliases.map(a =>
    `CASE WHEN ${a}.owner_reviewer_id IS NULL OR ${a}.owner_reviewer_id = ${owner} ` +
    `THEN ${a}.participant_identity_id END`).join(', ')})`;
}

function sendReviewerIdentityError(res, err, next) {
  if (err instanceof reviewerOrderIdentity.ReviewerOrderIdentityError) {
    return res.status(err.status || 400).json({ ok: false, code: err.code, error: err.message });
  }
  return next(err);
}

function sendReviewerSessionError(res, err) {
  if (!err || !['JsonWebTokenError', 'TokenExpiredError', 'NotBeforeError'].includes(err.name)) return false;
  const expired = err.name === 'TokenExpiredError';
  res.status(401).json({
    ok: false,
    code: expired ? 'REVIEWER_SESSION_EXPIRED' : 'REVIEWER_AUTH_INVALID',
    error: expired ? '로그인 시간이 만료되었습니다. 다시 로그인해주세요.' : '유효하지 않은 리뷰어 로그인입니다.',
  });
  return true;
}

function _phone8(value) {
  return String(value || '').replace(/\D/g, '').slice(-8);
}

function _reviewerTaskName(row) {
  const internal = /^(campaign:|wt_)/i;
  const candidates = [
    row && row.campaignTitle,
    row && row.targetDisplayName,
    row && row.targetCampaignName,
    row && row.indexCampaignName,
    row && row.targetTabName,
  ];
  for (const candidate of candidates) {
    const value = String(candidate || '').trim();
    if (value && !internal.test(value)) return value;
  }
  return '참여 작업';
}

async function _reviewerPhoneScopeFromSession(session) {
  const ownerReviewerId = String(session && session.ownerReviewerId || '');
  if (!ownerReviewerId) return { ownerReviewerId: '', phone8s: [] };
  if (session && session.loginKind === 'sub') {
    const loginPhone8 = _phone8(session.loginPhone8);
    const identity = loginPhone8.length === 8
      ? await require('../services/reviewerIdentity.service').resolveParticipantIdentity({
        ownerReviewerId,
        participantPhone8: loginPhone8,
      })
      : null;
    return {
      ownerReviewerId,
      phone8s: loginPhone8.length === 8 ? [loginPhone8] : [],
      participantIdentityId: identity && identity.id || null,
      restrictParticipant: true,
    };
  }
  return {
    ...await require('../services/reviewerIdentity.service').getOwnerScopeByReviewerId(ownerReviewerId),
    participantIdentityId: null,
    restrictParticipant: false,
  };
}

async function _reviewerScopeFromRequest(req, phone8, label) {
  const token = (req.headers || {})['x-reviewer-token'];
  if (token) {
    const session = verifyReviewerSession(token);
    return _reviewerPhoneScopeFromSession(session);
  }
  try {
    return await require('../services/reviewerIdentity.service').getOwnerScopeByLoginPhone8(phone8);
  } catch (scopeErr) {
    logger.warn(`[${label}] 코드 스코프 조회 실패(현재 번호만): ${scopeErr.message}`);
    return { ownerReviewerId: null, phone8s: [phone8] };
  }
}

async function bindProfileOwnerWhenEnabled(req, res, next) {
  if (!reviewerOrderIdentity.isEnabled()) return next();
  try {
    const token = req.headers['x-reviewer-token'];
    if (!token) return res.status(401).json({ ok: false, code: 'REVIEWER_AUTH_REQUIRED', error: '리뷰어 로그인이 필요합니다.' });
    const session = verifyReviewerSession(token);
    const { rows } = await pool.query('SELECT phone8 FROM reviewers WHERE id = $1 LIMIT 1', [session.ownerReviewerId]);
    if (rows.length !== 1) return res.status(401).json({ ok: false, code: 'REVIEWER_AUTH_INVALID', error: '리뷰어 정보를 찾을 수 없습니다.' });
    req.body = { ...(req.body || {}), phone8: rows[0].phone8, ownerReviewerId: session.ownerReviewerId };
    req.reviewer = session;
    next();
  } catch (err) {
    if (err && ['JsonWebTokenError', 'TokenExpiredError', 'NotBeforeError'].includes(err.name)) {
      return res.status(401).json({ ok: false, code: 'REVIEWER_AUTH_INVALID', error: '리뷰어 로그인이 만료되었거나 유효하지 않습니다.' });
    }
    next(err);
  }
}

// POST /api/reviewer/register — 리뷰어 등록 (GAS: registerReviewer)
router.post('/register', registerLimiter, async (req, res, next) => {
  try {
    // ★ 리뷰어 본인 가입은 카카오톡 아이디 필수(사용자 확정 2026-09-30). 요청 본문으로 끌 수 없게 서버가 세운다.
    const result = await registerReviewer({ ...(req.body || {}), requireKakaoId: true });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// POST /api/reviewer/campaign-token-intranet — 리뷰어 앱 "관리자로 공고 수정"(결정 257)
//   인트라넷 아이디·비밀번호 → 인트라넷 관리자(작업보드와 같은 판정)면 공고 전용·2h 스코프 토큰.
//   종전 phone8 허용명단 발급(POST /campaign-token)은 폐지 — 낡은 화면이 부르면 404 로 조용히 권한 없음 처리된다.
//   리미터 = 작업보드 인트라넷 로그인과 같은 intranetLoginLimiter(무차별 대입 차단).
router.post('/campaign-token-intranet', intranetLoginLimiter, async (req, res, next) => {
  try {
    const b = req.body || {};
    const result = await issueCampaignTokenForIntranetAdmin(b.username || b.name, b.password || b.pw);
    if (!result.ok) return res.status(result.reason === 'service_key' ? 503 : 401).json(result);
    res.json(result);
  } catch (err) {
    next(err);
  }
});
// 관리자 등록리뷰어DB에서 새 탭으로 연 리뷰어 홈의 로그인 교환.
// 교환권은 Track B의 adminOrMaster 경로에서만 발급되고 5분 뒤 만료된다.
// 브라우저 공용 localStorage 대신 새 탭의 sessionStorage에만 저장하게 해 관리자 화면을 건드리지 않는다.
router.post('/home-session', async (req, res, next) => {
  try {
    const ticket = String((req.body && req.body.ticket) || '');
    const p = jwt.verify(ticket, process.env.JWT_SECRET, { issuer: 'review-web-system' });
    if (!p || p.scope !== 'reviewer_home_admin' || !p.name || !/^\d{8}$/.test(String(p.phone8 || ''))) {
      return res.status(401).json({ ok: false, error: '유효하지 않은 리뷰어 홈 링크입니다.' });
    }
    // 관리자 홈 링크 발급과 같은 규칙: status와 무관하게 현재 등록 레코드만 재확인한다.
    const { rows } = await pool.query(
      `SELECT id, name, phone, phone8 FROM reviewers WHERE name = $1 AND phone8 = $2 LIMIT 2`,
      [String(p.name), String(p.phone8)]
    );
    if (rows.length !== 1) return res.status(401).json({ ok: false, error: '유효하지 않거나 중복된 리뷰어 홈 링크입니다.' });
    const reviewerToken = issueReviewerSession({
      ownerReviewerId: rows[0].id,
      loginName: rows[0].name,
      loginPhone8: rows[0].phone8,
      loginKind: 'self',
    });
    const { id: _id, ...user } = rows[0];
    res.json({ ok: true, user, reviewerToken });
  } catch (err) {
    if (err && ['JsonWebTokenError', 'TokenExpiredError', 'NotBeforeError'].includes(err.name)) {
      return res.status(401).json({ ok: false, error: '리뷰어 홈 링크가 만료되었거나 유효하지 않습니다.' });
    }
    next(err);
  }
});

// GET /api/reviewer/verify — 리뷰어 인증 (GAS: verifyReviewer)
//   ★ 결정 448 S1 ㉉ — loginAttemptGuard: 이름·번호가 빗나간 시도만 센다(주소별 30 · 주소+번호별 10 / 10분 → 429).
//   정지·탈퇴 리뷰어(L6 ②)는 이름·번호가 맞아도 200 + ok:false + status + 안내 문구로 거절한다(표 없음).
router.get('/verify', loginAttemptGuard, async (req, res, next) => {
  try {
    const { name, phone8 } = req.query;
    const result = await verifyReviewer(name, phone8);
    if (!result.ok) {
      const { _miss, ...publicFail } = result;
      if (_miss) res.locals.loginMiss = true;
      return res.json(publicFail);
    }
    const reviewerToken = issueReviewerSession({
      ownerReviewerId: result._ownerReviewerId,
      loginName: result.name,
      loginPhone8: result._loginPhone8,
      loginKind: result._loginKind,
    });
    const { _ownerReviewerId, _loginPhone8, _loginKind, ...publicResult } = result;
    res.json({ ...publicResult, reviewerToken });
  } catch (err) {
    // ★ 결정 446(M4) — 내부 오류 원문(DB 접속 끊김 등 영어 개발자 말)을 리뷰어 화면에 보내지 않는다. 원문은 서버 기록에만.
    console.error('[verify] Error:', err.message, err.stack);
    res.status(500).json({ ok: false, error: '잠시 후 다시 시도해 주세요.' });
  }
});

// GET /api/reviewer/lookup — 전화번호로 이름 조회 (GAS: lookupPhone)
//   ★ 결정 448 S1 ㉉ — verify 와 같은 번호 찍어 보기 길이라 같은 제한(loginAttemptGuard)을 쓴다. 화면 소비처는 0곳.
router.get('/lookup', loginAttemptGuard, async (req, res, next) => {
  try {
    const { phone8 } = req.query;
    const { _miss, ...result } = await lookupPhone(phone8);
    if (_miss) res.locals.loginMiss = true;
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// POST /api/reviewer/profile — 프로필 관리 (GAS: getReviewerProfile/saveSubAccounts/saveIncomeInfo)
// 리뷰어 본인이 phone8을 통해 접근 (인증 불필요 — phone8이 사실상 인증 토큰 역할)
router.post('/profile', bindProfileOwnerWhenEnabled, async (req, res, next) => {
  try {
    const result = await handleReviewerProfile(req.body);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// 서명된 리뷰어 세션에 귀속된 프로필. phone8 단독 조회와 달리 동명이인/중복번호를 섞지 않는다.
router.get('/profile/secure', reviewerSessionMiddleware, async (req, res, next) => {
  try {
    res.json(await reviewerOrderIdentity.getSecureProfile(req.reviewer.ownerReviewerId));
  } catch (err) { return sendReviewerIdentityError(res, err, next); }
});

// 본인 이름 직접 수정(딱 1회 · 사용자 확정 2026-12-09). 서명된 세션 필수 — phone8 만으로는 못 부른다.
// ★ 타계정으로 로그인한 세션은 본계정 이름을 못 바꾼다(타계정 이름은 기존 타계정 수정 칸에서).
router.patch('/profile/name', reviewerSessionMiddleware, rejectSuspendedReviewer, async (req, res, next) => {
  try {
    if (req.reviewer && req.reviewer.loginKind === 'sub') {
      return res.json({ ok: false, code: 'name_change_owner_only', error: '본인 계정으로 로그인했을 때만 이름을 고칠 수 있어요.' });
    }
    const result = await changeOwnerName(req.reviewer.ownerReviewerId, req.body && req.body.name);
    // ★ 로그인표 안에 옛 이름(loginName)이 들어 있다 — 그대로 두면 이후 구매 제출이 옛 이름으로 기록된다.
    //   새 이름으로 다시 발급해 돌려준다(화면이 바꿔 저장).
    if (result && result.ok) {
      result.reviewerToken = issueReviewerSession({
        ownerReviewerId: req.reviewer.ownerReviewerId,
        loginName: result.name,
        loginPhone8: req.reviewer.loginPhone8,
        loginKind: 'self',
      });
    }
    res.json(result);
  } catch (err) { next(err); }
});

// 명의별 공통 쇼핑 아이디. 구매양식의 체크박스를 선택한 경우에만 프론트가 이 경로를 호출한다.
router.patch('/profile/identities/:identityKey/shopping-id', reviewerSessionMiddleware, async (req, res, next) => {
  try {
    res.json(await reviewerOrderIdentity.saveShoppingId(
      req.reviewer.ownerReviewerId,
      decodeURIComponent(String(req.params.identityKey || '')),
      req.body && req.body.shoppingId
    ));
  } catch (err) { return sendReviewerIdentityError(res, err, next); }
});

// 참여 직전 빈 주소 한 번 받기(조각 5). 빈 칸일 때만 채운다 — 이미 있으면 저장하지 않고 filled:false.
router.patch('/profile/identities/:identityKey/address', reviewerSessionMiddleware, async (req, res, next) => {
  try {
    res.json(await reviewerOrderIdentity.saveIdentityAddress(
      req.reviewer.ownerReviewerId,
      decodeURIComponent(String(req.params.identityKey || '')),
      req.body && req.body.address
    ));
  } catch (err) { return sendReviewerIdentityError(res, err, next); }
});

// ── 저장된 배송정보(결정 475) — 로그인한 리뷰어 본인 것만(소유자 id 는 서명된 로그인표에서만 읽는다 · 다른 id 를 받는 칸이 없다) ──
//   받는 분·연락처·주소 한 묶음을 명의당 최대 5개. 값(이름·연락처·주소)은 로그에 남기지 않는다.
function sendSavedDeliveryError(res, err, next) {
  const SD = require('../services/reviewerSavedDelivery.service');
  if (err instanceof SD.SavedDeliveryError) {
    return res.status(err.status || 400).json({ ok: false, code: err.code, field: err.field || undefined, max: err.max || undefined, error: err.message });
  }
  return sendReviewerIdentityError(res, err, next);
}
router.get('/saved-delivery', reviewerSessionMiddleware, rejectSuspendedReviewer, async (req, res, next) => {
  try {
    res.json(await require('../services/reviewerSavedDelivery.service').list(req.reviewer.ownerReviewerId, String(req.query.identityKey || '')));
  } catch (err) { return sendSavedDeliveryError(res, err, next); }
});
router.post('/saved-delivery', reviewerSessionMiddleware, rejectSuspendedReviewer, async (req, res, next) => {
  try {
    const b = req.body || {};
    res.json(await require('../services/reviewerSavedDelivery.service').create(req.reviewer.ownerReviewerId, String(b.identityKey || ''), b));
  } catch (err) { return sendSavedDeliveryError(res, err, next); }
});
router.patch('/saved-delivery/:id', reviewerSessionMiddleware, rejectSuspendedReviewer, async (req, res, next) => {
  try {
    const b = req.body || {};
    res.json(await require('../services/reviewerSavedDelivery.service').update(req.reviewer.ownerReviewerId, String(b.identityKey || ''), req.params.id, b));
  } catch (err) { return sendSavedDeliveryError(res, err, next); }
});
router.delete('/saved-delivery/:id', reviewerSessionMiddleware, rejectSuspendedReviewer, async (req, res, next) => {
  try {
    res.json(await require('../services/reviewerSavedDelivery.service').remove(req.reviewer.ownerReviewerId, String(req.query.identityKey || (req.body && req.body.identityKey) || ''), req.params.id));
  } catch (err) { return sendSavedDeliveryError(res, err, next); }
});

router.post('/order-identity-context', reviewerSessionMiddleware, rejectSuspendedReviewer, async (req, res, next) => {
  try {
    res.json(await reviewerOrderIdentity.getParticipationIdentityContext(req.body || {}, req.reviewer));
  } catch (err) { return sendReviewerIdentityError(res, err, next); }
});

router.post('/order-identity-match', imageApiLimiter, reviewerSessionMiddleware, rejectSuspendedReviewer, async (req, res, next) => {
  try {
    res.json(await reviewerOrderIdentity.matchCapture(req.body || {}, req.reviewer));
  } catch (err) { return sendReviewerIdentityError(res, err, next); }
});

router.post('/order-identity-match/manual-confirm', imageApiLimiter, reviewerSessionMiddleware, rejectSuspendedReviewer, async (req, res, next) => {
  try {
    res.json(await reviewerOrderIdentity.manualConfirm(req.body || {}, req.reviewer));
  } catch (err) { return sendReviewerIdentityError(res, err, next); }
});

// ═══════════════════════════════════════════════════════════
// POST /api/reviewer/identity-precheck — 구매양식 제출 전 신원/유사도 사전검증
// Body: { phone8, orders: [{ recipient, phone, address, bank, account, depositor,
//                            extractedRecipient?, extractedPhone?, extractedAddress? }] }
// 반환: { ok, profileMissing: string[], results: [{ idx, status, subIndex, reasons, identity }] }
//   status: SELF | SUB | NEED_CONFIRM | NEED_SUB_REGISTER
// 인증 불필요 — /profile과 동일하게 phone8이 본인 스코프 키.
// ★ fail-open: 내부 오류 시 { ok:false }를 반환하고 프론트는 제출을 막지 않는다
//   (최종 게이트는 /api/submit/order 서버검증).
// ═══════════════════════════════════════════════════════════
// ★ Gemini 비용 보호: 이미지 API와 동일한 리미터 적용 (무인증 엔드포인트 DoS 방지)
router.post('/identity-precheck', imageApiLimiter, bindProfileOwnerWhenEnabled, async (req, res) => {
  try {
    const { participationProfileMissing, resolveOrderIdentity } = require('../services/identity.service');
    const p8 = String(req.body?.phone8 || '').replace(/[^0-9]/g, '').slice(-8);
    if (p8.length !== 8) return res.json({ ok: false, error: 'phone8이 필요합니다.' });

    const profileScope = req.reviewer && req.reviewer.ownerReviewerId;
    const { rows } = await pool.query(
      `SELECT id, name, phone, phone8, address, bank_name, bank_account, account_holder, sub_accounts
       FROM reviewers WHERE ${profileScope ? 'id' : 'phone8'} = $1 LIMIT 1`, [profileScope || p8]
    );
    if (rows.length === 0) return res.json({ ok: false, error: '등록된 리뷰어가 아닙니다.' });

    const reviewer = rows[0];
    // sub_accounts 방어 파싱 (문자열 스칼라 이중인코딩 호환)
    if (typeof reviewer.sub_accounts === 'string') {
      try { reviewer.sub_accounts = JSON.parse(reviewer.sub_accounts); } catch (_) { reviewer.sub_accounts = []; }
    }
    if (!Array.isArray(reviewer.sub_accounts)) reviewer.sub_accounts = [];

    const missing = participationProfileMissing(reviewer);   // 주소 제외(결정 181) — 제출 배너가 주소로 막지 않게
    if (missing.length > 0) {
      return res.json({ ok: true, profileMissing: missing, results: [] });
    }

    // 카드 최대 5장(MAX_ORDER_CARDS)과 동일 상한 — Gemini 호출 폭 제한
    const orders = Array.isArray(req.body?.orders) ? req.body.orders.slice(0, 5) : [];
    // 결정 226 — 본계정 추가 배송지도 등록 주소로 대조(제출 관문과 같은 기준). 조회 실패는 빈 목록.
    reviewer.deliveryAddresses = await require('../services/reviewerIdentityFold.service').loadDeliveryAddresses(pool, reviewer.id);
    const results = [];
    for (let i = 0; i < orders.length; i++) {
      const r = await resolveOrderIdentity(reviewer, orders[i] || {}, { mode: 'precheck' });
      results.push({ idx: i, ...r });
      // 결정 224 — 관찰: 제출 전 대조가 타계정 등록을 요구한 횟수(기다리지 않음·실패 무시)
      if (r && r.status === 'NEED_SUB_REGISTER') {
        try { require('../services/identityRules.service').recordEvent({ source: 'precheck', ownerId: reviewer.id, code: 'precheck_need_sub_register' }); } catch (_) { /* noop */ }
      }
    }
    res.json({ ok: true, profileMissing: [], results });
  } catch (err) {
    // fail-open — 프론트는 ok:false면 사전검증 생략(서버 최종게이트가 방어)
    // ★ 결정 446(M4) — 내부 오류 원문은 기록에만, 응답은 한국어 고정 문구(같은 갈래 — 리뷰어가 받는 응답에 err.message 금지)
    logger.warn(`[order-precheck] 사전검증 실패(생략으로 통과): ${err.message}`);
    res.json({ ok: false, error: '잠시 후 다시 시도해 주세요.' });
  }
});

// (GET /api/reviewer/inaed-list — 리뷰어 전원 주민번호·전화번호를 돌려주던 명단) 은 2026-10-04 제거 — 화면 호출 0 · 9/2 이후 호출 0 · 개인정보가 새는 입구(결정 186 92번).

// ═══════════════════════════════════════════════════════════
// Phase 2: 리뷰어 대시보드 API
// ═══════════════════════════════════════════════════════════

// (GET /api/reviewer/my-applications — 번호 8자리만으로 신청 이력을 주던 무인증 입구) 은 2026-10-04 제거 — 화면 호출 0 · 9/2 이후 호출 0 · 개인정보가 새는 입구(결정 186 92번).

// GET /api/reviewer/my-status?phone8=XX — 내 참여현황 (진행단계 포함)
router.get('/my-status', async (req, res, next) => {
  try {
    const { phone8 } = req.query;
    if (!phone8 || phone8.length !== 8) {
      return res.status(400).json({ ok: false, error: 'phone8 필수 (8자리)' });
    }
    const scope = await _reviewerScopeFromRequest(req, phone8, 'my-status');
    const phoneList = scope.phone8s && scope.phone8s.length ? scope.phone8s : [phone8];
    const ownerReviewerId = scope.ownerReviewerId || null;
    const participantIdentityId = scope.participantIdentityId || null;
    const restrictParticipant = scope.restrictParticipant === true;

    // review_index에서 본계정 코드 스코프의 모든 참여 내역 조회 (시트 기반)
    const { rows } = await pool.query(`
      SELECT
        ri.id,
        ri.reviewer_name AS "name",
        ri.tab_name AS "tabName",
        ri.campaign_name AS "campaignName",
        ri.sheet_id AS "sheetId",
        ri.row_index AS "rowIndex",
        ri.is_submitted AS "isSubmitted",
        ri.is_submitted2 AS "paymentStatus",
        ri.product_name AS "productName",
        ri.product_url AS "productUrl",
        ri.start_date AS "startDate",
        ri.end_date AS "endDate",
        ri.round,
        tc.display_name AS "displayName",
        tc.manager,
        tc.review_type AS "reviewType",
        tc.delivery_type AS "deliveryType",
        tc.is_closed AS "isClosed",
        (SELECT s.review_status FROM review_closed_targets s
          WHERE s.sheet_id = ri.sheet_id AND s.tab_name = ri.tab_name
            AND s.row_index = ri.row_index AND s.review_status = 'closed_no_review'
          LIMIT 1) AS "reviewReminderStatus"
      FROM review_index ri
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
      LEFT JOIN participation_links pl ON pl.sheet_id = ri.sheet_id AND pl.tab_name = ri.tab_name AND pl.row_index = ri.row_index
      LEFT JOIN reviewers ro ON ro.id = $2
      WHERE (
        (cp.id IS NOT NULL AND (
          ($2::uuid IS NULL AND cp.phone8 = ANY($1))
          OR cp.owner_reviewer_id = $2
          OR (cp.owner_reviewer_id IS NULL AND (
            os.owner_reviewer_id = $2
            OR (os.owner_reviewer_id IS NULL AND (
              ca.owner_reviewer_id = $2
              OR (ca.owner_reviewer_id IS NULL AND ca.owner_phone8 = ANY($1) AND NOT EXISTS (
                SELECT 1 FROM reviewer_phone_changes rpc
                 WHERE rpc.old_phone8 = ca.owner_phone8
                   AND ($2::uuid IS NULL OR rpc.reviewer_id <> $2)
              ) AND NOT EXISTS (
                SELECT 1
                  FROM reviewer_identity_aliases ria
                  JOIN reviewer_identities rii ON rii.id = ria.identity_id
                 WHERE ria.phone8 = ca.owner_phone8
                   AND ($2::uuid IS NULL OR rii.owner_reviewer_id <> $2)
              ))
              OR (
                ca.owner_reviewer_id IS NULL AND COALESCE(ca.owner_phone8, '') = ''
                AND (
                  pl.owner_reviewer_id = $2
                  OR (pl.owner_reviewer_id IS NULL AND pl.phone8 = ANY($1)
                    AND NOT EXISTS (
                      SELECT 1 FROM reviewer_phone_changes rpc
                       WHERE rpc.old_phone8 = pl.phone8
                         AND ($2::uuid IS NULL OR rpc.reviewer_id <> $2)
                    )
                    AND NOT EXISTS (
                      SELECT 1
                        FROM reviewer_identity_aliases ria
                        JOIN reviewer_identities rii ON rii.id = ria.identity_id
                       WHERE ria.phone8 = pl.phone8
                         AND ($2::uuid IS NULL OR rii.owner_reviewer_id <> $2)
                    )
                    AND (
                      regexp_replace(COALESCE(ri.reviewer_name, ''), '\\s', '', 'g') = regexp_replace(COALESCE(ro.name, ''), '\\s', '', 'g')
                      OR regexp_replace(COALESCE(ri.recipient_name, ''), '\\s', '', 'g') = regexp_replace(COALESCE(ro.name, ''), '\\s', '', 'g')
                      OR EXISTS (
                        SELECT 1 FROM jsonb_array_elements(
                          CASE WHEN jsonb_typeof(ro.sub_accounts) = 'array' THEN ro.sub_accounts ELSE '[]'::jsonb END
                        ) sub
                        WHERE regexp_replace(COALESCE(sub->>'name', ''), '\\s', '', 'g') IN (
                          regexp_replace(COALESCE(ri.reviewer_name, ''), '\\s', '', 'g'),
                          regexp_replace(COALESCE(ri.recipient_name, ''), '\\s', '', 'g')
                        )
                      )
                    )
                  )
                )
              )
              OR (ca.owner_reviewer_id IS NULL
                  AND COALESCE(ca.owner_phone8, '') = '' AND cp.phone8 = ANY($1))
            ))
          ))
        ))
        OR (cp.id IS NULL AND (
          pl.owner_reviewer_id = $2
          OR (pl.owner_reviewer_id IS NULL AND (
            (ri.phone8 = ANY($1)
             AND NOT EXISTS (
               SELECT 1 FROM reviewer_phone_changes rpc
                WHERE rpc.old_phone8 = ri.phone8
                  AND ($2::uuid IS NULL OR rpc.reviewer_id <> $2)
             )
             AND NOT EXISTS (
               SELECT 1
                 FROM reviewer_identity_aliases ria
                 JOIN reviewer_identities rii ON rii.id = ria.identity_id
                WHERE ria.phone8 = ri.phone8
                  AND ($2::uuid IS NULL OR rii.owner_reviewer_id <> $2)
             ))
            OR (ri.phone8 IS NULL AND pl.phone8 = ANY($1)
                AND NOT EXISTS (
                  SELECT 1 FROM reviewer_phone_changes rpc
                   WHERE rpc.old_phone8 = pl.phone8
                     AND ($2::uuid IS NULL OR rpc.reviewer_id <> $2)
                )
                AND NOT EXISTS (
                  SELECT 1
                    FROM reviewer_identity_aliases ria
                    JOIN reviewer_identities rii ON rii.id = ria.identity_id
                   WHERE ria.phone8 = pl.phone8
                     AND ($2::uuid IS NULL OR rii.owner_reviewer_id <> $2)
                ))
          ))
        ))
      )
        AND (NOT $3::boolean OR (
          ${_participantIdentityByOwnerSql({ cp: 'cp', os: 'os', ca: 'ca', pl: 'pl' })} = $4
          OR (
            ${_participantIdentityByOwnerSql({ cp: 'cp', os: 'os', ca: 'ca', pl: 'pl' })} IS NULL
            AND COALESCE(cp.phone8, ca.owner_phone8, pl.phone8, ri.phone8) = ANY($1)
          )
        ))
        -- 작업보드에서 실제 삭제된 정확한 참여 행은 리뷰어의 참여내역에도 노출하지 않는다.
        AND NOT EXISTS (
          SELECT 1 FROM workdesk_participant_deletions wd
           WHERE wd.sheet_id=ri.sheet_id AND wd.tab_name=ri.tab_name
             AND wd.seq=ri.row_index
        )
      ORDER BY ri.built_at DESC
      LIMIT 100
    `, [phoneList, ownerReviewerId, restrictParticipant, participantIdentityId]);

    // 진행단계 매핑:
    // 배정됨(review_index에 있음) → 리뷰제출(is_submitted=true) → 입금완료(is_submitted2='PAID')
    const items = rows.map(r => {
      let stage = 'assigned'; // 배정됨
      if (r.isSubmitted) stage = 'submitted'; // 리뷰 제출완료
      if (r.paymentStatus === 'PAID') stage = 'paid'; // 입금완료
      if (r.isClosed && !r.isSubmitted) stage = 'closed'; // 마감(미제출)
      if (r.reviewReminderStatus === 'closed_no_review') stage = 'closed_no_review';

      return { ...r, stage, source: 'review_index' };
    });

    // ★ DB 기반 보강: order_submissions(시트 반영 전/실패 포함)도 노출.
    //   시스템이 DB-first라 시트 미반영이어도 리뷰어가 "제출 즉시" 자기 참여를 확인할 수 있어야 함.
    //   매칭: phone8 = 주문 연락처 끝 8자리. 이미 시트반영돼 review_index가 대표하는 행(sheetRow 동일)은 중복제거.
    const seenRows = new Set(
      items.filter(i => i.rowIndex != null).map(i => `${i.sheetId}||${i.tabName}||${i.rowIndex}`)
    );
    const { rows: orderRows } = await pool.query(`
      SELECT
        os.id,
        os.recipient AS "name",
        os.tab_name AS "tabName",
        tc.campaign_name AS "campaignName",
        os.sheet_id AS "sheetId",
        os.sheet_row AS "sheetRow",
        os.order_num AS "orderNum",
        os.mirror_status AS "mirrorStatus",
        os.submitted_at AS "submittedAt",
        tc.display_name AS "displayName",
        tc.manager,
        tc.review_type AS "reviewType",
        tc.delivery_type AS "deliveryType",
        tc.is_closed AS "isClosed"
      FROM order_submissions os
      LEFT JOIN tab_configs tc ON tc.sheet_id = os.sheet_id AND tc.tab_name = os.tab_name
      LEFT JOIN LATERAL (
        SELECT app.owner_reviewer_id, app.owner_phone8, app.phone8, app.participant_identity_id
          FROM campaign_applications app
         WHERE app.id = os.campaign_application_id OR app.order_submission_id = os.id
         ORDER BY (app.id = os.campaign_application_id) DESC, app.applied_at DESC NULLS LAST
         LIMIT 1
      ) ca ON TRUE
      WHERE (os.owner_reviewer_id = $2
             OR (os.owner_reviewer_id IS NULL AND (
               ca.owner_reviewer_id = $2
               OR (ca.owner_reviewer_id IS NULL AND ca.owner_phone8 = ANY($1) AND NOT EXISTS (
                 SELECT 1 FROM reviewer_phone_changes rpc
                  WHERE rpc.old_phone8 = ca.owner_phone8
                    AND ($2::uuid IS NULL OR rpc.reviewer_id <> $2)
               ) AND NOT EXISTS (
                 SELECT 1
                   FROM reviewer_identity_aliases ria
                   JOIN reviewer_identities rii ON rii.id = ria.identity_id
                  WHERE ria.phone8 = ca.owner_phone8
                    AND ($2::uuid IS NULL OR rii.owner_reviewer_id <> $2)
               ))
               OR (ca.owner_reviewer_id IS NULL AND COALESCE(ca.owner_phone8, '') = ''
                   AND RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8) = ANY($1))
             )))
        AND (NOT $3::boolean OR (
          ${_participantIdentityByOwnerSql({ os: 'os', ca: 'ca' })} = $4
          OR (${_participantIdentityByOwnerSql({ os: 'os', ca: 'ca' })} IS NULL
              AND COALESCE(ca.phone8, RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8)) = ANY($1))
        ))
        AND os.deleted_at IS NULL
        -- 주문 원장은 감사용으로 남겨도, 실제 삭제된 작업보드 참여행의 주문은 리뷰어
        -- 참여현황에 다시 나타나면 안 된다.
        AND NOT EXISTS (
          SELECT 1 FROM workdesk_participant_deletions wd
           WHERE wd.order_submission_id=os.id
        )
      ORDER BY os.submitted_at DESC
      LIMIT 100
    `, [phoneList, ownerReviewerId, restrictParticipant, participantIdentityId]);

    for (const o of orderRows) {
      // 이미 시트에 반영돼 review_index가 대표하는 주문은 건너뜀(중복 방지)
      if (o.sheetRow != null && seenRows.has(`${o.sheetId}||${o.tabName}||${o.sheetRow}`)) continue;
      // written인데 아직 review_index 미반영=반영대기 / 그 외(pending·queued·pending_no_row·failed)=처리중
      const stage = (o.mirrorStatus === 'written') ? 'submitted_db' : 'processing';
      items.push({
        id: `os-${o.id}`,
        name: o.name,
        tabName: o.tabName,
        campaignName: o.campaignName,
        sheetId: o.sheetId,
        rowIndex: o.sheetRow,
        isSubmitted: false,
        paymentStatus: null,
        productName: null,
        productUrl: null,
        startDate: null,
        endDate: null,
        round: null,
        displayName: o.displayName,
        manager: o.manager,
        reviewType: o.reviewType,
        deliveryType: o.deliveryType,
        isClosed: o.isClosed,
        orderNum: o.orderNum,
        mirrorStatus: o.mirrorStatus,
        submittedAt: o.submittedAt,
        stage,
        source: 'order_submissions',
      });
    }

    // ★ M2: 참여형 캠페인 활성 홀드(applied)를 stage:'applied'로 병합 —
    //   신청 직후에도 참여현황에 즉시 표시(리뷰 내역의 시트 반영 지연 보완, PRD §06-C).
    //   유효 홀드 판정은 시각 기준(expires_at > NOW()) — 스윕 미실행에도 정확.
    try {
      const { rows: holdRows } = await pool.query(`
        SELECT ca.id, ca.campaign_id AS "campaignId", ca.applicant_name AS "name",
               ca.status, ca.applied_at AS "appliedAt", ca.expires_at AS "expiresAt",
               (ca.owner_phone8 IS NOT NULL AND ca.owner_phone8 <> ca.phone8) AS "isSub",
               rc.title, rc.thumbnail_url AS "thumbnailUrl", ca.option_key AS "optionKey"
          FROM campaign_applications ca
          JOIN recruit_campaigns rc ON rc.id = ca.campaign_id
         WHERE (ca.owner_reviewer_id = $2
                OR (ca.owner_reviewer_id IS NULL AND (
                  ca.phone8 = ANY($1)
                  OR (ca.owner_phone8 = ANY($1) AND NOT EXISTS (
                    SELECT 1 FROM reviewer_phone_changes rpc
                     WHERE rpc.old_phone8 = ca.owner_phone8
                       AND ($2::uuid IS NULL OR rpc.reviewer_id <> $2)
                  ) AND NOT EXISTS (
                    SELECT 1
                      FROM reviewer_identity_aliases ria
                      JOIN reviewer_identities rii ON rii.id = ria.identity_id
                     WHERE ria.phone8 = ca.owner_phone8
                       AND ($2::uuid IS NULL OR rii.owner_reviewer_id <> $2)
                  ))
                )))
           AND (NOT $3::boolean OR (
             ca.participant_identity_id = $4
             OR (ca.participant_identity_id IS NULL AND ca.phone8 = ANY($1))
           ))
           AND ((ca.status = 'applied' AND ca.expires_at > NOW())
                OR ca.status = 'blog_pending')
         ORDER BY ca.applied_at DESC
         LIMIT 20
      `, [phoneList, ownerReviewerId, restrictParticipant, participantIdentityId]);
      await _applyJoinedDisplay(holdRows);   // ★ 결정 214: 순차진행 공고는 내가 고른 상품의 제목·사진으로 고정
      for (const h of holdRows) {
        items.unshift({
          id: `hold-${h.id}`,
          name: h.name,
          tabName: null,
          campaignName: h.title,
          displayName: h.title,
          campaignId: h.campaignId,
          applicationId: h.id,
          isSub: h.isSub === true,   // ★ 063: 타계정 홀드(소유자 조회 시 병합 — 명의 이름은 name). ownerPhone8 원문 미노출(무인증 API — PII 역유출 차단)
          appliedAt: h.appliedAt,
          expiresAt: h.expiresAt,
          thumbnailUrl: h.thumbnailUrl || '',
          isSubmitted: false,
          paymentStatus: null,
          // 127: 블로그 승인 대기(blog_pending)는 별도 stage — 화면이 "승인 대기 중"으로 구분 표기
          stage: h.status === 'blog_pending' ? 'blog_pending' : 'applied',
          source: 'campaign_hold',
        });
      }
    } catch (holdErr) {
      // 홀드 병합 실패는 기존 my-status를 막지 않는다(가산적 보강)
      console.warn('[my-status] 캠페인 홀드 병합 실패:', holdErr.message);
    }

    // 통계 (processing은 DB-only 추가분 = 접수됨·처리중/반영대기)
    const stats = {
      total: items.length,
      assigned: items.filter(i => i.stage === 'assigned').length,
      submitted: items.filter(i => i.stage === 'submitted').length,
      paid: items.filter(i => i.stage === 'paid').length,
      closed: items.filter(i => i.stage === 'closed').length,
      processing: items.filter(i => i.stage === 'processing' || i.stage === 'submitted_db').length,
      applied: items.filter(i => i.stage === 'applied').length, // ★ M2: 참여형 활성 홀드(제출 대기)
    };

    res.json({ ok: true, items, stats });
  } catch (err) {
    if (sendReviewerSessionError(res, err)) return;
    next(err);
  }
});

// GET /api/reviewer/identity-fold-notice — 같은 번호 타계정을 본계정으로 합친 안내(결정 226 · 사용자 확정 2026-10-13).
//   로그인한 본계정에만 합친 타계정 이름을 돌려준다. 조회 실패는 안내 없음으로 접는다(홈 사용을 막지 않는다).
router.get('/identity-fold-notice', reviewerSessionMiddleware, async (req, res) => {
  try {
    // 본계정 로그인에만 — 다른 번호의 타계정으로 들어온 사람(가족 등)에게 본계정 쪽 안내를 보여 주거나 대신 끄게 하지 않는다.
    if (req.reviewer.loginKind !== 'self') return res.json({ ok: true, notice: null });
    res.json(await require('../services/reviewerIdentityFold.service').pendingNotice(req.reviewer.ownerReviewerId));
  } catch (err) {
    logger.warn(`[identity-fold] 안내 조회 실패(안내 없음으로): ${err.code || ''} ${err.message}`);
    res.json({ ok: true, notice: null });
  }
});
// POST /api/reviewer/identity-fold-notice/dismiss — [다시 보지 않기]. 다른 기기에서도 다시 뜨지 않게 서버에 남긴다.
router.post('/identity-fold-notice/dismiss', reviewerSessionMiddleware, async (req, res, next) => {
  try {
    if (req.reviewer.loginKind !== 'self') return res.json({ ok: true, dismissed: 0 });
    res.json(await require('../services/reviewerIdentityFold.service').dismissNotice(req.reviewer.ownerReviewerId));
  } catch (err) { next(err); }
});

// GET /api/reviewer/overdue-review-warning — 로그인 시 보여줄 가장 오래된 리뷰 미제출 1건.
// 구매양식 제출 뒤 10일이 지난 주문 중 현재 리뷰내역의 참여행과 연결된 건만 고른다(네이버예약리뷰 줄 제외 — 결정 425).
// 경고 표시 여부는 캠페인 참여 제한과 무관하며 이 API는 읽기만 수행한다.
router.get('/overdue-review-warning', reviewerSessionMiddleware, async (req, res, next) => {
  try {
    if (process.env.REVIEW_OVERDUE_WARNING_ENABLED === '0') {
      return res.status(503).json({ ok: false, code: 'REVIEW_WARNING_DEFERRED' });
    }
    const scope = await _reviewerPhoneScopeFromSession(req.reviewer);
    if (!scope.ownerReviewerId || !scope.phone8s.length) {
      return res.status(401).json({ ok: false, code: 'REVIEWER_AUTH_INVALID', error: '리뷰어 정보를 찾을 수 없습니다.' });
    }

    const { rows } = await require('../services/boundedReviewRead.service').boundedReviewRead(client => client.query(`
      WITH warning_candidate_ids AS MATERIALIZED (
        /* 후보 주문 ID 모으기 — "계정ID 또는 전화번호"를 한 조건(OR)으로 쓰면 인덱스를 못 타고 표 전체를
           읽어(주문표는 전화번호 정리식을 모든 행에 계산) 1.5초 제한에 걸렸다(운영 실측 약 50% 503).
           갈래별로 나눠 각자 인덱스를 탄다(migration 168). 결과 집합은 OR 과 같다.
           ★ 조건은 한 글자도 좁히지 않았다(삭제 여부 등은 종전처럼 아래 단계가 거른다). */
        SELECT id FROM order_submissions WHERE owner_reviewer_id = $1
        UNION
        SELECT id FROM order_submissions
         WHERE RIGHT(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 8) = ANY($2)
        UNION
        SELECT order_submission_id FROM campaign_participants WHERE owner_reviewer_id = $1
        UNION
        SELECT order_submission_id FROM campaign_participants WHERE phone8 = ANY($2)
        UNION
        SELECT cp.order_submission_id FROM reviewer_identities ri_owner
          JOIN campaign_participants cp ON cp.participant_identity_id = ri_owner.id
         WHERE ri_owner.owner_reviewer_id = $1
        UNION
        SELECT os.id FROM campaign_applications app
          JOIN order_submissions os ON os.campaign_application_id = app.id
         WHERE app.owner_reviewer_id = $1
        UNION
        SELECT os.id FROM campaign_applications app
          JOIN order_submissions os ON os.campaign_application_id = app.id
         WHERE app.owner_phone8 = ANY($2)
      ), warning_orders AS MATERIALIZED (
        SELECT os.* FROM order_submissions os
         WHERE os.id IN (SELECT id FROM warning_candidate_ids WHERE id IS NOT NULL)
           AND os.deleted_at IS NULL AND os.mirror_status = 'written'
           AND os.submitted_at <= NOW() - INTERVAL '10 days'
      ), warning_participants AS MATERIALIZED (
      -- Resolve an order's participant once, before the index/obligation joins.
      -- Otherwise the planner can repeat this lateral scan for every index row.
      SELECT os.id AS warning_order_id, cp.*
        FROM warning_orders os
        LEFT JOIN LATERAL (
          /* 한 주문 UUID에 과거 다른 리뷰어 행이 섞인 사례가 있으므로 최신 행을 임의로
             고르지 않는다. 로그인 소유자의 본계정·타계정 범위만 먼저 모으고, 그 안의
             어느 명의로든 같은 작업이 완료됐다면 주문 전체를 완료로 본다. 소유자 범위에
             서로 다른 작업행이 여러 개 남으면 잘못된 독촉보다 미노출이 안전하므로 제외한다. */
          WITH owner_rows AS (
            SELECT p.*,
                   (COALESCE(p.is_submitted, FALSE)
                    OR EXISTS (
                      SELECT 1 FROM review_index dri
                       WHERE dri.sheet_id = p.sheet_id
                         AND dri.tab_name = p.tab_name
                         AND dri.row_index = p.seq
                         AND dri.is_submitted = TRUE
                    )
                    OR EXISTS (
                      SELECT 1 FROM review_index_archive dra
                       WHERE dra.sheet_id = p.sheet_id
                         AND dra.tab_name = p.tab_name
                         AND dra.row_index = p.seq
                         AND dra.is_submitted = TRUE
                    )) AS work_submitted
              FROM campaign_participants p
             WHERE p.order_submission_id = os.id
               AND p.deleted_at IS NULL
               AND (
                 p.owner_reviewer_id = $1
                 OR (p.owner_reviewer_id IS NULL AND (
                   (p.participant_identity_id IS NOT NULL AND EXISTS (
                     SELECT 1 FROM reviewer_identities owner_identity
                      WHERE owner_identity.id = p.participant_identity_id
                        AND owner_identity.owner_reviewer_id = $1
                   ))
                   OR (p.participant_identity_id IS NULL
                       AND p.phone8 = ANY($2)
                       /* 전화번호는 재사용될 수 있다. 주문 또는 신청서에 다른 소유자가
                          명시된 경우에는 소유자 없는 과거 참여행을 현재 계정에 붙이지 않는다. */
                       AND (
                         os.owner_reviewer_id = $1
                         OR (os.owner_reviewer_id IS NULL AND NOT EXISTS (
                           SELECT 1
                             FROM campaign_applications legacy_owner_ca
                            WHERE legacy_owner_ca.id = os.campaign_application_id
                              AND legacy_owner_ca.owner_reviewer_id IS NOT NULL
                              AND legacy_owner_ca.owner_reviewer_id <> $1
                         ))
                       ))
                 ))
               )
               AND (NOT $3::boolean OR (
                 p.participant_identity_id = $4
                 OR (p.participant_identity_id IS NULL AND p.phone8 = ANY($2))
               ))
          ), owner_summary AS (
            SELECT COUNT(DISTINCT (sheet_id, tab_name, seq))::int AS owner_link_count,
                   COALESCE(BOOL_OR(work_submitted), FALSE) AS owner_work_submitted
              FROM owner_rows
          )
          SELECT p.sheet_id, p.tab_name, p.seq, p.is_submitted, p.phone8,
                 p.owner_reviewer_id, p.participant_identity_id,
                 s.owner_link_count, s.owner_work_submitted
            FROM owner_rows p CROSS JOIN owner_summary s
           ORDER BY p.work_submitted DESC, p.updated_at DESC, p.id DESC
           LIMIT 1
        ) cp ON TRUE
      )
      SELECT os.id AS "orderSubmissionId", os.submitted_at AS "submittedAt",
             FLOOR(EXTRACT(EPOCH FROM (NOW() - os.submitted_at)) / 86400)::int AS "elapsedDays",
             ri.sheet_id AS "targetSheetId", ri.tab_name AS "targetTabName", ri.row_index AS "targetRowIndex",
             rc.title AS "campaignTitle", rt.display_name AS "targetDisplayName",
             rt.campaign_name AS "targetCampaignName", ri.campaign_name AS "indexCampaignName"
        FROM warning_orders os
        LEFT JOIN warning_participants cp ON cp.warning_order_id = os.id
        JOIN review_index ri
          ON ri.sheet_id = COALESCE(cp.sheet_id, os.sheet_id)
         AND ri.tab_name = COALESCE(cp.tab_name, os.tab_name)
         AND ri.row_index = COALESCE(cp.seq, os.sheet_row)
         -- 주문 UUID 연결이 없는 레거시 행은 위치와 연락처가 모두 맞을 때만 보조 매칭한다.
         AND (cp.sheet_id IS NOT NULL
              OR ri.phone8 = RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8)
              OR (ri.phone8 IS NULL AND EXISTS (
                SELECT 1
                  FROM participation_links pl
                 WHERE pl.sheet_id = ri.sheet_id
                   AND pl.tab_name = ri.tab_name
                   AND pl.row_index = ri.row_index
                   AND pl.phone8 = RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8)
              )))
        LEFT JOIN campaign_applications ca ON ca.id = os.campaign_application_id
        LEFT JOIN recruit_campaigns rc
          ON rc.id = COALESCE(NULLIF(substring(os.sheet_id from '^campaign:(.+)$'), ''), ca.campaign_id)
        LEFT JOIN tab_configs rt ON rt.sheet_id = ri.sheet_id AND rt.tab_name = ri.tab_name
       WHERE (cp.sheet_id IS NOT NULL
              OR os.owner_reviewer_id = $1
              OR (os.owner_reviewer_id IS NULL AND (
                ca.owner_reviewer_id = $1
                OR (ca.owner_reviewer_id IS NULL AND ca.owner_phone8 = ANY($2) AND NOT EXISTS (
                  SELECT 1 FROM reviewer_phone_changes rpc
                   WHERE rpc.old_phone8 = ca.owner_phone8
                     AND rpc.reviewer_id <> $1
                ) AND NOT EXISTS (
                  SELECT 1
                    FROM reviewer_identity_aliases ria
                    JOIN reviewer_identities rii ON rii.id = ria.identity_id
                   WHERE ria.phone8 = ca.owner_phone8
                     AND rii.owner_reviewer_id <> $1
                ))
                OR (ca.owner_reviewer_id IS NULL AND COALESCE(ca.owner_phone8, '') = ''
                    AND RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8) = ANY($2))
              )))
         AND (NOT $3::boolean OR (
           ${_participantIdentityByOwnerSql({ cp: 'cp', os: 'os', ca: 'ca' })} = $4
           OR (${_participantIdentityByOwnerSql({ cp: 'cp', os: 'os', ca: 'ca' })} IS NULL
               AND COALESCE(cp.phone8, ca.phone8,
                   RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8)) = ANY($2))
         ))
         AND os.deleted_at IS NULL
         AND os.mirror_status = 'written'
         AND os.submitted_at <= NOW() - INTERVAL '10 days'
         AND NOT COALESCE(cp.owner_work_submitted, FALSE)
         AND NOT COALESCE(ri.is_submitted, FALSE)
         AND ${require('../services/reviewObligation.service').unfulfilledSql('ri')}
         /* 결정 425(사용자 확정 2026-11-25 「①」): 네이버예약리뷰 줄은 이 경고에서 뺀다 — 「제출 뒤 10일」의 제출 = 예약 직후 낸
            예약내역이라 방문도 하기 전에 「리뷰 미제출 · N일 경과」가 뜬다. 예약 줄은 결정 422 의 「내일/오늘 마감」(이용일 기준)만.
            ★ 화면이 아니라 여기서 빼는 이유: 가장 오래된 1건이 예약 줄이면 다른 종류의 진짜 경고까지 같이 사라진다(다음 건을 고른다).
            ★ 판정 = bookingTabSql 하나(자리표가 있거나 탭 종류 booking) — 확실히 예약일 때만 뺀다(종류 모름 = 종전대로 띄운다). */
         AND NOT ${require('../utils/bookingTabSql').bookingTabSql('ri.sheet_id', 'ri.tab_name')}
         /* 결정 434 사용자 확정(2026-11-28): 영수증리뷰 줄도 뺀다(425 를 영수증에도) — 리뷰 기한(참여 + N일 · 최대 30)이 10일보다 길면
            마감 전에 「N일 경과」가 뜬다. 영수증 줄은 「내일/오늘 마감」 안내 + 마감 전날 알림톡만. 판정 = utils/receiptTabSql 하나(확실히 영수증일 때만). */
         AND NOT ${require('../utils/receiptTabSql').receiptTabSql('ri.sheet_id', 'ri.tab_name')}
         AND COALESCE(cp.owner_link_count, 1) = 1
         AND NOT EXISTS (
           SELECT 1 FROM review_closed_targets rrs
            WHERE rrs.order_submission_id = os.id
              AND rrs.review_status = 'closed_no_review'
         )
         AND NOT EXISTS (
           SELECT 1 FROM workdesk_participant_deletions wd
            WHERE wd.order_submission_id = os.id
               OR (wd.sheet_id = ri.sheet_id AND wd.tab_name = ri.tab_name AND wd.seq = ri.row_index)
         )
       ORDER BY os.submitted_at ASC, os.id ASC
       LIMIT 1`,
      [scope.ownerReviewerId, scope.phone8s, scope.restrictParticipant === true, scope.participantIdentityId || null]
    ));

    if (!rows.length) return res.json({ ok: true, item: null });
    const row = rows[0];
    res.json({
      ok: true,
      item: {
        orderSubmissionId: row.orderSubmissionId,
        submittedAt: row.submittedAt,
        elapsedDays: Number(row.elapsedDays) || 10,
        displayName: _reviewerTaskName(row),
        sheetId: row.targetSheetId,
        tabName: row.targetTabName,
        rowIndex: row.targetRowIndex,
      },
    });
  } catch (err) {
    if (['REVIEW_WARNING_BUSY', '57014', '53400', '55P03'].includes(err.code)) {
      res.set('Retry-After', '10');
      return res.status(503).json({ ok: false, code: 'REVIEW_WARNING_DEFERRED' });
    }
    next(err);
  }
});

// GET /api/reviewer/review-earnings?phone8=XX — 리뷰 내역 탭 상단 합계 + 카드별 상품비/리뷰비/썸네일
//   · 상품비 = ① 입금완료된 내 줄은 실제 보낸 상품비(payment_batch_items 'paid' 1건 · 같은 줄·같은 번호 · 0 보다 클 때)
//       ② 작업보드에 보이는 결제금액(직원이 고친 값 포함 · 입금과 같은 판정 paymentWorkboardAmount · 내 줄로 확인될 때만)
//       ③ order_submissions.price(제출한 결제금액) → 명단 줄의 금액. 보낸 기록이 0원(Q&A 등)·여러 건이면 ②를 건너뛰고 ③ (결정 556)
//     리뷰비 = 연결 공고 review_fee · 썸네일 = thumbnail_url
//   · totals(받을 예정) = 참여중(미제출) 행 / doneTotals(누적) = 제출완료 중 **입금완료된 건만**
//   · 주문 행매칭(sheet_row=row_index) 실패분은 productPrice=null → 프론트 "상품비 조회안됨"
//   · phone8(본인+타계정) 스코프. 읽기 전용·best-effort(실패해도 목록은 뜸).
router.get('/review-earnings', async (req, res, next) => {
  try {
    const { phone8 } = req.query;
    if (!phone8 || phone8.length !== 8) {
      return res.status(400).json({ ok: false, error: 'phone8 필수 (8자리)' });
    }
    const scope = await _reviewerScopeFromRequest(req, phone8, 'review-earnings');
    const phoneList = scope.phone8s && scope.phone8s.length ? scope.phone8s : await _getReviewerPhoneList(phone8);
    const ownerReviewerId = scope.ownerReviewerId || null;
    const participantIdentityId = scope.participantIdentityId || null;
    const restrictParticipant = scope.restrictParticipant === true;

    // 참여중(미제출) + 제출완료 행을 한 번에.
    //   ★ 입금완료 판정은 search.service의 _isPaid와 동일 규칙을 SQL로 옮긴 것 —
    //     is_submitted2='PAID' 또는 row_json의 입금 키워드 컬럼에 값이 있으면 완료.
    //     키워드 배열을 그대로 패턴화해 판정이 갈라지지 않게 한다(row_json은 서버로 안 끌어옴 = 메모리 안전).
    const payPatterns = PAYMENT_COL_KEYWORDS.map(k => '%' + k + '%');
    const { rows: riRows } = await boundedReviewRead(client => client.query(
      `WITH ${earningsCandidates('$3', '$1')}
       SELECT ri.sheet_id AS "sheetId", ri.tab_name AS "tabName", ri.row_index AS "rowIndex",
               ${require('../services/reviewObligation.service').submittedSql('COALESCE(cp.is_submitted, ri.is_submitted)')} AS "isSubmitted", ri.start_date AS "startDate",
               ri.row_json AS "rowJson",
               (ri.is_submitted2 = 'PAID' OR EXISTS (
                  SELECT 1 FROM jsonb_each_text(COALESCE(ri.row_json, '{}'::jsonb)) kv
                  WHERE kv.key ILIKE ANY($2) AND btrim(kv.value) <> ''
               )) AS "isPaid",
               ${require('../services/reviewObligation.service').finishedTabSql('ri.sheet_id', 'ri.tab_name', 'ri.tab_gid')} AS "finished",
               /* 결정 556 — 이 번호의 작업표 줄이 화면에 보이는 명단 줄과 같은 사람이고, 내 것이라는 근거가 줄 번호(참여 링크) 말고도 있을 때만 */
               (cp.id IS NOT NULL
                 AND NULLIF(ri.phone8, '') IN (cp.phone8, RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8))
                 AND (cp.owner_reviewer_id = $3 OR os.owner_reviewer_id = $3 OR ca.owner_reviewer_id = $3
                      OR cp.phone8 = ANY($1) OR ca.owner_phone8 = ANY($1))) AS "workboardOwn",
               ri.phone8 AS "phone8"   /* 결정 556 — 입금 기록을 같은 번호의 것만 쓰기 위한 값(응답에 싣지 않는다) */
         FROM earnings_rows ri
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
         WHERE ri.row_index IS NOT NULL AND (
          (cp.id IS NOT NULL AND (
            ($3::uuid IS NULL AND cp.phone8 = ANY($1))
            OR cp.owner_reviewer_id = $3
            OR (cp.owner_reviewer_id IS NULL AND (
              os.owner_reviewer_id = $3
              OR (os.owner_reviewer_id IS NULL AND (
                ca.owner_reviewer_id = $3
                OR (ca.owner_reviewer_id IS NULL AND ca.owner_phone8 = ANY($1) AND NOT EXISTS (
                  SELECT 1 FROM reviewer_phone_changes rpc
                   WHERE rpc.old_phone8 = ca.owner_phone8
                     AND ($3::uuid IS NULL OR rpc.reviewer_id <> $3)
                ) AND NOT EXISTS (
                  SELECT 1
                    FROM reviewer_identity_aliases ria
                    JOIN reviewer_identities rii ON rii.id = ria.identity_id
                   WHERE ria.phone8 = ca.owner_phone8
                     AND ($3::uuid IS NULL OR rii.owner_reviewer_id <> $3)
                ))
                OR (
                  ca.owner_reviewer_id IS NULL AND COALESCE(ca.owner_phone8, '') = ''
                  AND (pl.owner_reviewer_id = $3 OR (pl.owner_reviewer_id IS NULL AND pl.phone8 = ANY($1)
                      AND NOT EXISTS (
                        SELECT 1 FROM reviewer_phone_changes rpc
                         WHERE rpc.old_phone8 = pl.phone8 AND rpc.reviewer_id <> $3
                      )
                      AND NOT EXISTS (
                        SELECT 1
                          FROM reviewer_identity_aliases ria
                          JOIN reviewer_identities rii ON rii.id = ria.identity_id
                         WHERE ria.phone8 = pl.phone8 AND rii.owner_reviewer_id <> $3
                      )))
                  AND NOT EXISTS (
                    SELECT 1 FROM reviewers current_owner
                     WHERE current_owner.id <> $3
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
                    AND COALESCE(ca.owner_phone8, '') = '' AND cp.phone8 = ANY($1))
              ))
            ))
          ))
          OR (cp.id IS NULL AND (
            pl.owner_reviewer_id = $3
            OR (pl.owner_reviewer_id IS NULL AND (
              (ri.phone8 = ANY($1)
               AND NOT EXISTS (
                 SELECT 1 FROM reviewer_phone_changes rpc
                  WHERE rpc.old_phone8 = ri.phone8
                    AND ($3::uuid IS NULL OR rpc.reviewer_id <> $3)
               )
               AND NOT EXISTS (
                 SELECT 1
                   FROM reviewer_identity_aliases ria
                   JOIN reviewer_identities rii ON rii.id = ria.identity_id
                  WHERE ria.phone8 = ri.phone8
                    AND ($3::uuid IS NULL OR rii.owner_reviewer_id <> $3)
               ))
              OR (ri.phone8 IS NULL AND pl.phone8 = ANY($1)
                  AND NOT EXISTS (
                    SELECT 1 FROM reviewer_phone_changes rpc
                     WHERE rpc.old_phone8 = pl.phone8
                       AND ($3::uuid IS NULL OR rpc.reviewer_id <> $3)
                  )
                  AND NOT EXISTS (
                    SELECT 1
                      FROM reviewer_identity_aliases ria
                      JOIN reviewer_identities rii ON rii.id = ria.identity_id
                     WHERE ria.phone8 = pl.phone8
                       AND ($3::uuid IS NULL OR rii.owner_reviewer_id <> $3)
                  ))
            ))
          ))
        )
        AND (NOT $4::boolean OR (
          ${_participantIdentityByOwnerSql({ cp: 'cp', os: 'os', ca: 'ca', pl: 'pl' })} = $5
          OR (
            ${_participantIdentityByOwnerSql({ cp: 'cp', os: 'os', ca: 'ca', pl: 'pl' })} IS NULL
            AND COALESCE(cp.phone8, ca.owner_phone8, pl.phone8, ri.phone8) = ANY($1)
          )
        ))
        AND NOT EXISTS (
          SELECT 1 FROM review_closed_targets rrs
           WHERE rrs.sheet_id = ri.sheet_id AND rrs.tab_name = ri.tab_name
             AND rrs.row_index = ri.row_index AND rrs.review_status = 'closed_no_review'
        )`,
      [phoneList, payPatterns, ownerReviewerId, restrictParticipant, participantIdentityId]
    ));
    const sheetIds = [...new Set(riRows.map(r => r.sheetId))];
    const tabNames = [...new Set(riRows.map(r => r.tabName))];
    // ★ 결정 512(사용자 확정 2026-12-21) — 「+α」 표시 재료: 구간표(빠른 포스팅 추가금 조건)가 박제된 줄의 **불리언**만(금액·구간표는 싣지 않는다 · 합계 계산과 무관 · 조회 실패 = 빈 집합 = 옛 서버와 같은 응답).
    const _bfbKeys = await require('../services/blogDelivery.service').tierFlagKeysForRows(pool, riRows);
    // ★ 결정 517(블로그 3단계 H-1, 사용자 확정 2026-12-22) — 입금이 끝난 블로그 건은 **실제 입금 기록**의 금액(추가금 포함)을 돌려준다(결정 512 완화 금지 10번의 「누적 금액 탭 제외」를 이 범위에서 고침).
    //   출처는 입금 회차 항목 한 곳 · 입금 완료 + 구간표 있는 블로그 줄만 조회(일반 리뷰 줄 0) · 조회 실패 = 빈 맵 = 옛 숫자.
    const _bfbPaid = await require('../services/blogDelivery.service').paidAmountsForRows(pool, riRows.filter(r => r.isPaid && r.isSubmitted && _bfbKeys.has([r.sheetId, r.tabName, r.rowIndex].join('||'))));

    // 탭별 연결 공고(리뷰비·썸네일) — 탭당 최신 1건
    const campMap = {};
    if (sheetIds.length) {
      const { rows: camps } = await pool.query(
        `SELECT DISTINCT ON (linked_sheet_id, linked_tab_name)
                id, linked_sheet_id AS "sheetId", linked_tab_name AS "tabName",
                COALESCE(review_fee, 0) AS "reviewFee", delivery_review_fee_mix AS "deliveryReviewFeeMix", thumbnail_url AS "thumbnailUrl",
                to_char(start_date,'YYYY-MM-DD') AS "campStartDate"
           FROM recruit_campaigns
          WHERE linked_sheet_id = ANY($1) AND linked_tab_name = ANY($2)
          ORDER BY linked_sheet_id, linked_tab_name, created_at DESC`,
        [sheetIds, tabNames]
      );
      for (const c of camps) campMap[c.sheetId + '||' + c.tabName] = {
        id: c.id, reviewFee: c.reviewFee || 0, deliveryReviewFeeMix: c.deliveryReviewFeeMix || [], thumbnailUrl: c.thumbnailUrl || '',
        campStartDate: c.campStartDate || null, schedules: [],
      };
      // ★ 082: 기간별 리뷰비 구간(1쿼리). 구간이 없는 공고는 종전대로 review_fee 하나만 쓴다.
      //   조회 실패는 fail-soft — 구간 없이 기존 값으로 계산된다(리뷰 내역은 계속 뜬다).
      try {
        const campIds = camps.map(c => c.id).filter(Boolean);
        if (campIds.length) {
          const { rows: fsRows } = await pool.query(
            `SELECT campaign_id AS "campaignId", to_char(effective_from,'YYYY-MM-DD') AS "effectiveFrom",
                    review_fee AS "reviewFee"
               FROM campaign_fee_schedules WHERE campaign_id = ANY($1) ORDER BY campaign_id, effective_from`,
            [campIds]);
          const byCamp = new Map();
          for (const f of fsRows) {
            if (!byCamp.has(f.campaignId)) byCamp.set(f.campaignId, []);
            byCamp.get(f.campaignId).push({ effectiveFrom: f.effectiveFrom, reviewFee: f.reviewFee });
          }
          for (const k of Object.keys(campMap)) campMap[k].schedules = byCamp.get(campMap[k].id) || [];
        }
      } catch (e) { logger.warn('[review-earnings] 리뷰비 구간 조회 실패(기존 값 사용): ' + e.message); }
    }

    // 주문 결제금액(행매칭용) — phone8 스코프, 행 배정된 미삭제 주문
    const priceMap = {};
    const orderFeeMap = {};   // ★ 082: 행별 리뷰비 근거(참여시점 스냅샷 · 주문 제출일)
    if (sheetIds.length) {
      const { rows: orders } = await boundedReviewRead(client => client.query(
        `WITH ${earningsCandidates('$3', '$1')}
         SELECT os.sheet_id AS "sheetId", os.tab_name AS "tabName", os.sheet_row AS "sheetRow", os.price,
                os.review_fee_snapshot AS "feeSnapshot", os.delivery_review_fee_mix_snapshot AS "deliveryReviewFeeMixSnapshot", os.submitted_at AS "orderedAt"
                , cp.row_json AS "rowJson"
           FROM earnings_orders os
           LEFT JOIN campaign_participants cp
             ON cp.order_submission_id = os.id AND cp.deleted_at IS NULL AND cp.active = TRUE
           LEFT JOIN LATERAL (
             SELECT app.owner_reviewer_id, app.owner_phone8, app.participant_identity_id
               FROM campaign_applications app
              WHERE app.id = os.campaign_application_id OR app.order_submission_id = os.id
              ORDER BY (app.id = os.campaign_application_id) DESC, app.applied_at DESC NULLS LAST
              LIMIT 1
           ) ca ON TRUE
           WHERE (
             (cp.id IS NOT NULL AND (
               ($3::uuid IS NULL AND cp.phone8 = ANY($1))
               OR cp.owner_reviewer_id = $3
               OR (cp.owner_reviewer_id IS NULL AND (
                 os.owner_reviewer_id = $3
                 OR (os.owner_reviewer_id IS NULL AND (
                   ca.owner_reviewer_id = $3
                   OR (ca.owner_reviewer_id IS NULL AND ca.owner_phone8 = ANY($1) AND NOT EXISTS (
                     SELECT 1 FROM reviewer_phone_changes rpc
                      WHERE rpc.old_phone8 = ca.owner_phone8
                        AND ($3::uuid IS NULL OR rpc.reviewer_id <> $3)
                   ) AND NOT EXISTS (
                     SELECT 1
                       FROM reviewer_identity_aliases ria
                       JOIN reviewer_identities rii ON rii.id = ria.identity_id
                      WHERE ria.phone8 = ca.owner_phone8
                        AND ($3::uuid IS NULL OR rii.owner_reviewer_id <> $3)
                   ))
                   OR (ca.owner_reviewer_id IS NULL AND COALESCE(ca.owner_phone8, '') = ''
                       AND RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8) = ANY($1))
                 ))
               ))
             ))
             OR (cp.id IS NULL AND (
               ($3::uuid IS NULL AND RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8) = ANY($1))
               OR os.owner_reviewer_id = $3
               OR (os.owner_reviewer_id IS NULL AND (
                 ca.owner_reviewer_id = $3
                 OR (ca.owner_reviewer_id IS NULL AND ca.owner_phone8 = ANY($1) AND NOT EXISTS (
                   SELECT 1 FROM reviewer_phone_changes rpc
                    WHERE rpc.old_phone8 = ca.owner_phone8
                      AND ($3::uuid IS NULL OR rpc.reviewer_id <> $3)
                 ) AND NOT EXISTS (
                   SELECT 1
                     FROM reviewer_identity_aliases ria
                     JOIN reviewer_identities rii ON rii.id = ria.identity_id
                    WHERE ria.phone8 = ca.owner_phone8
                      AND ($3::uuid IS NULL OR rii.owner_reviewer_id <> $3)
                 ))
                 OR (ca.owner_reviewer_id IS NULL AND COALESCE(ca.owner_phone8, '') = ''
                     AND RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8) = ANY($1))
               ))
             ))
           )
             AND (NOT $4::boolean OR (
               ${_participantIdentityByOwnerSql({ cp: 'cp', os: 'os', ca: 'ca' })} = $5
               OR (${_participantIdentityByOwnerSql({ cp: 'cp', os: 'os', ca: 'ca' })} IS NULL
                   AND COALESCE(cp.phone8, ca.owner_phone8,
                       RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8)) = ANY($1))
             ))
             AND os.deleted_at IS NULL AND os.sheet_row IS NOT NULL AND os.sheet_id = ANY($2)`,
        [phoneList, sheetIds, ownerReviewerId, restrictParticipant, participantIdentityId]
      ));
      for (const o of orders) {
        const key = o.sheetId + '||' + o.tabName + '||' + o.sheetRow;
        const n = parseInt(String(o.price || '').replace(/[^0-9]/g, ''), 10);
        const price = Number.isFinite(n) && n > 0 ? n : extractAmountNumber(o.rowJson);
        if (price > 0) priceMap[key] = price;
        // ★ 082: 그 행의 참여 근거(스냅샷·구매일) — 리뷰비 판정에 쓴다.
        orderFeeMap[key] = { snapshot: o.feeSnapshot, deliveryReviewFeeMixSnapshot: o.deliveryReviewFeeMixSnapshot, orderDate: toKstDate(o.orderedAt) };
      }
    }

    // 무시트 전환 후 주문은 review_index 행이 아직 없을 수 있다. 이 경우에도
    // 작업보드(campaign_participants)의 결제금액을 리뷰어 예상 금액에 바로 반영한다.
    // 시트 색인으로 이미 보이는 주문은 NOT EXISTS로 제외해 이중 집계를 막는다.
    const { rows: sheetlessOrders } = await boundedReviewRead(client => client.query(
      `WITH ${earningsCandidates('$2', '$1')}
       SELECT os.id, os.sheet_id AS "sheetId", os.tab_name AS "tabName",
              cp.sheet_id AS "participantSheetId", cp.tab_name AS "participantTabName", cp.seq AS "participantRowIndex",
              ${require('../services/reviewObligation.service').submittedSql('COALESCE(cp.is_submitted, FALSE)', 'cp', 'seq')} AS "isSubmitted",
              (CASE WHEN cp.id IS NOT NULL
                    THEN ${require('../services/reviewObligation.service').finishedTabSql('cp.sheet_id', 'cp.tab_name', "NULLIF(cp.tab_gid,'')")}
                    WHEN os.sheet_id NOT LIKE 'campaign:%'
                    THEN ${require('../services/reviewObligation.service').finishedTabSql('os.sheet_id', 'os.tab_name', "NULLIF(os.tab_gid,'')")}
                    ELSE ${require('../services/reviewObligation.service').finishedTabSql('rc.linked_sheet_id', 'rc.linked_tab_name', "NULLIF(rc.linked_tab_gid,'')")}
               END) AS "finished",
              COALESCE(NULLIF(substring(os.sheet_id from '^campaign:(.+)$'), ''), ca.campaign_id) AS "campaignId", os.price,
              os.review_fee_snapshot AS "feeSnapshot", os.delivery_review_fee_mix_snapshot AS "deliveryReviewFeeMixSnapshot",
              os.submitted_at AS "orderedAt", cp.row_json AS "rowJson",
              COALESCE(rc.review_fee, 0) AS "reviewFee", rc.delivery_review_fee_mix AS "deliveryReviewFeeMix",
              -- ★ 결정 214: 내가 고른 선택지에 사진이 있으면 그 사진(없으면 공고 대표 사진 — 종전)
              COALESCE(NULLIF(co.thumbnail_url, ''), rc.thumbnail_url) AS "thumbnailUrl",
              to_char(rc.start_date, 'YYYY-MM-DD') AS "campStartDate"
         FROM earnings_orders os
         LEFT JOIN campaign_participants cp
           ON cp.order_submission_id = os.id AND cp.deleted_at IS NULL AND cp.active = TRUE
         LEFT JOIN campaign_applications ca ON ca.id = os.campaign_application_id
         -- 오래된/복구된 무시트 주문은 campaign_application_id가 비어 있을 수 있다.
         -- 이때 원장 좌표 campaign:<공고ID>는 이미 검증된 작업표 연결키이므로 같은 공고로 복원한다.
         LEFT JOIN recruit_campaigns rc
           ON rc.id = COALESCE(NULLIF(substring(os.sheet_id from '^campaign:(.+)$'), ''), ca.campaign_id)
         -- ★ Codex P2: 신청 id 가 비어 있는 옛·복구 주문도 order_submission_id 로 신청을 되찾는다(다른 리뷰비 조회와 같은 규칙)
         LEFT JOIN LATERAL (
           SELECT app.option_key
             FROM campaign_applications app
            WHERE app.id = os.campaign_application_id OR app.order_submission_id = os.id
            ORDER BY (app.id = os.campaign_application_id) DESC, app.applied_at DESC NULLS LAST
            LIMIT 1
         ) app_opt ON TRUE
         LEFT JOIN campaign_options co ON co.campaign_id = rc.id AND co.opt_key = app_opt.option_key
        WHERE (
          (cp.id IS NOT NULL AND (
            ($2::uuid IS NULL AND cp.phone8 = ANY($1))
            OR cp.owner_reviewer_id = $2
            OR (cp.owner_reviewer_id IS NULL AND (
              os.owner_reviewer_id = $2
              OR (os.owner_reviewer_id IS NULL AND (
                ca.owner_reviewer_id = $2
                OR (ca.owner_reviewer_id IS NULL AND ca.owner_phone8 = ANY($1) AND NOT EXISTS (
                  SELECT 1 FROM reviewer_phone_changes rpc
                   WHERE rpc.old_phone8 = ca.owner_phone8
                     AND ($2::uuid IS NULL OR rpc.reviewer_id <> $2)
                ) AND NOT EXISTS (
                  SELECT 1
                    FROM reviewer_identity_aliases ria
                    JOIN reviewer_identities rii ON rii.id = ria.identity_id
                   WHERE ria.phone8 = ca.owner_phone8
                     AND ($2::uuid IS NULL OR rii.owner_reviewer_id <> $2)
                ))
                OR (ca.owner_reviewer_id IS NULL AND COALESCE(ca.owner_phone8, '') = ''
                    AND RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8) = ANY($1))
              ))
            ))
          ))
          OR (cp.id IS NULL AND (
            ($2::uuid IS NULL AND RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8) = ANY($1))
            OR os.owner_reviewer_id = $2
            OR (os.owner_reviewer_id IS NULL AND (
              ca.owner_reviewer_id = $2
              OR (ca.owner_reviewer_id IS NULL AND ca.owner_phone8 = ANY($1) AND NOT EXISTS (
                SELECT 1 FROM reviewer_phone_changes rpc
                 WHERE rpc.old_phone8 = ca.owner_phone8
                   AND ($2::uuid IS NULL OR rpc.reviewer_id <> $2)
              ) AND NOT EXISTS (
                SELECT 1
                  FROM reviewer_identity_aliases ria
                  JOIN reviewer_identities rii ON rii.id = ria.identity_id
                 WHERE ria.phone8 = ca.owner_phone8
                   AND ($2::uuid IS NULL OR rii.owner_reviewer_id <> $2)
              ))
              OR (ca.owner_reviewer_id IS NULL AND COALESCE(ca.owner_phone8, '') = ''
                  AND RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8) = ANY($1))
            ))
          ))
        )
          AND (NOT $3::boolean OR (
            ${_participantIdentityByOwnerSql({ cp: 'cp', os: 'os', ca: 'ca' })} = $4
            OR (${_participantIdentityByOwnerSql({ cp: 'cp', os: 'os', ca: 'ca' })} IS NULL
                AND COALESCE(cp.phone8, ca.phone8,
                    RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8)) = ANY($1))
          ))
          AND os.deleted_at IS NULL
          -- A board can be archived while tab_configs.is_closed still says false.
          -- Prefer the live participant coordinate; otherwise resolve the order's board.
          AND NOT EXISTS (
            SELECT 1 FROM index_master_archive archived
             WHERE (cp.id IS NOT NULL AND archived.sheet_id = cp.sheet_id
                    AND (archived.tab_name = cp.tab_name OR archived.tab_gid = NULLIF(cp.tab_gid, '')))
                OR (cp.id IS NULL AND os.sheet_id NOT LIKE 'campaign:%'
                    AND archived.sheet_id = os.sheet_id
                    AND (archived.tab_name = os.tab_name OR archived.tab_gid = NULLIF(os.tab_gid, '')))
                OR (cp.id IS NULL AND os.sheet_id LIKE 'campaign:%'
                    AND archived.sheet_id = rc.linked_sheet_id
                    AND (archived.tab_name = rc.linked_tab_name OR archived.tab_gid = NULLIF(rc.linked_tab_gid, '')))
          )
          AND NOT EXISTS (
            SELECT 1 FROM review_closed_targets rrs
             WHERE rrs.order_submission_id = os.id AND rrs.review_status = 'closed_no_review'
          )
          -- 신청 FK·공고 메타가 누락됐어도 campaign:<공고ID> 작업표 주문은 리뷰어에게 숨기지 않는다.
          -- 공고 메타는 리뷰비·썸네일 보강용일 뿐, 참여 이력 노출의 전제는 아니다.
          AND (rc.id IS NOT NULL OR os.sheet_id LIKE 'campaign:%')
          /* ★★ 이중 집계 방지 — 위치키만 보면 참여형(무시트) 주문은 **절대** 걸러지지 않는다:
             원장 좌표가 campaign:<공고ID>(submit.routes _resolveCampaignOrderScope)이고
             sheet_row 에는 작업표 seq 가 들어가 review_index 좌표와 계가 다르다.
             그래서 같은 참여가 명단(review_index)과 주문원장 양쪽에서 세어져
             "참여중 3건 / 49,800원"처럼 **건수와 금액이 함께 부풀었다**(2026-08-19 실측).
             → 리뷰 내역 카드 dedup 과 **같은 키**(작업표 줄 = 주문 id 링크)로도 짝짓는다. */
          AND NOT EXISTS (
            SELECT 1
              FROM review_index ri
              LEFT JOIN campaign_participants dri_cp
                ON dri_cp.sheet_id = ri.sheet_id AND dri_cp.tab_name = ri.tab_name
               AND dri_cp.seq = ri.row_index AND dri_cp.deleted_at IS NULL AND dri_cp.active = TRUE
              LEFT JOIN order_submissions dri_os
                ON dri_os.id = dri_cp.order_submission_id AND dri_os.deleted_at IS NULL
              LEFT JOIN LATERAL (
                SELECT app.owner_reviewer_id, app.owner_phone8, app.phone8, app.participant_identity_id
                  FROM campaign_applications app
                 WHERE app.id = dri_os.campaign_application_id OR app.order_submission_id = dri_os.id
                 ORDER BY (app.id = dri_os.campaign_application_id) DESC, app.applied_at DESC NULLS LAST
                 LIMIT 1
              ) dri_ca ON TRUE
              LEFT JOIN participation_links dri_pl
                ON dri_pl.sheet_id = ri.sheet_id AND dri_pl.tab_name = ri.tab_name
               AND dri_pl.row_index = ri.row_index
             WHERE ((ri.sheet_id = os.sheet_id
                     AND ri.tab_name = os.tab_name
                     AND ri.row_index = os.sheet_row)
                 OR (cp.id IS NOT NULL
                     AND ri.sheet_id = cp.sheet_id
                     AND ri.tab_name = cp.tab_name
                     AND ri.row_index = cp.seq))
               -- 좌표가 같아도 다른 소유자의 과거 행이면 현재 주문을 숨기지 않는다.
               AND (
                 (dri_cp.id IS NOT NULL AND (
                   ($2::uuid IS NULL AND dri_cp.phone8 = ANY($1))
                   OR dri_cp.owner_reviewer_id = $2
                   OR (dri_cp.owner_reviewer_id IS NULL AND (
                     dri_os.owner_reviewer_id = $2
                     OR (dri_os.owner_reviewer_id IS NULL AND (
                       dri_ca.owner_reviewer_id = $2
                       OR (dri_ca.owner_reviewer_id IS NULL AND dri_ca.owner_phone8 = ANY($1)
                           AND NOT EXISTS (
                             SELECT 1 FROM reviewer_phone_changes rpc
                              WHERE rpc.old_phone8 = dri_ca.owner_phone8
                                AND ($2::uuid IS NULL OR rpc.reviewer_id <> $2)
                           )
                           AND NOT EXISTS (
                             SELECT 1
                               FROM reviewer_identity_aliases ria
                               JOIN reviewer_identities rii ON rii.id = ria.identity_id
                              WHERE ria.phone8 = dri_ca.owner_phone8
                                AND ($2::uuid IS NULL OR rii.owner_reviewer_id <> $2)
                           ))
                     ))
                   ))
                 ))
                 OR (dri_cp.id IS NULL AND (
                   dri_pl.owner_reviewer_id = $2
                   OR (dri_pl.owner_reviewer_id IS NULL
                       AND COALESCE(dri_pl.phone8, ri.phone8) = ANY($1)
                       AND NOT EXISTS (
                         SELECT 1 FROM reviewer_phone_changes rpc
                          WHERE rpc.old_phone8 = COALESCE(dri_pl.phone8, ri.phone8)
                            AND ($2::uuid IS NULL OR rpc.reviewer_id <> $2)
                       )
                       AND NOT EXISTS (
                         SELECT 1
                           FROM reviewer_identity_aliases ria
                           JOIN reviewer_identities rii ON rii.id = ria.identity_id
                          WHERE ria.phone8 = COALESCE(dri_pl.phone8, ri.phone8)
                            AND ($2::uuid IS NULL OR rii.owner_reviewer_id <> $2)
                       ))
                 ))
               )
               AND (NOT $3::boolean OR (
                 ${_participantIdentityByOwnerSql({ cp: 'dri_cp', os: 'dri_os', ca: 'dri_ca', pl: 'dri_pl' })} = $4
                 OR (${_participantIdentityByOwnerSql({ cp: 'dri_cp', os: 'dri_os', ca: 'dri_ca', pl: 'dri_pl' })} IS NULL
                     AND COALESCE(dri_cp.phone8, dri_ca.phone8, dri_pl.phone8, ri.phone8) = ANY($1))
               ))
          )`,
      [phoneList, ownerReviewerId, restrictParticipant, participantIdentityId]
    ));

    // 결정 556 — 직원이 작업보드에서 고친 결제금액. 입금(payment.service)과 같은 판정 함수 · 같은 우선순위(작업보드 > 0, 아니면 종전 값).
    //   ★ 입금완료된 내 줄은 실제 보낸 상품비가 먼저다 — 보낸 뒤 작업보드를 고쳐도 「누적 금액」(입금완료된 금액)은 따라가지 않는다.
    //   ★ 전 줄을 한 번에 읽는다(같은 자리에서 두 조회) · 실패 = 전부 종전 금액(503 으로 올리지 않는다) · 판정 결과의 rowJson(이름·계좌·주소)은 응답에 싣지 않는다.
    let workboardAmounts = new Map();
    const sentPrices = new Map();   // 줄 → 보낸 상품비. 0 = 금액을 말할 수 없는 기록(0원·여러 건) → 종전 값
    try {
      const targets = [
        ...sheetlessOrders.map(o => ({ sheetId: o.participantSheetId, tabName: o.participantTabName, rowIndex: o.participantRowIndex, rowJson: o.rowJson })),
        ...riRows,
      ];
      const paid = [...new Map(riRows.filter(r => r.isPaid && r.workboardOwn)
        .map(r => [r.sheetId + '||' + r.tabName + '||' + r.rowIndex, r])).values()];
      const read = await boundedReviewRead(async client => {
        const amounts = await loadWorkboardAmounts(client, targets);
        if (!paid.length) return { amounts, sent: [] };
        const { rows: sent } = await client.query(
          `/* review_earnings_sent_prices */
           SELECT t.sheet_id AS "sheetId", t.tab_name AS "tabName", t.row_index AS "rowIndex", i.product_price AS "productPrice"
             FROM unnest($1::text[], $2::text[], $3::int[], $4::text[]) AS t(sheet_id, tab_name, row_index, phone8)
             JOIN payment_batch_items i
               ON i.sheet_id = t.sheet_id AND i.tab_name = t.tab_name AND i.row_index = t.row_index
              AND i.phone8 = t.phone8 AND i.status = 'paid'`,
          [paid.map(r => r.sheetId), paid.map(r => r.tabName), paid.map(r => r.rowIndex), paid.map(r => r.phone8)]);
        return { amounts, sent };
      });
      workboardAmounts = read.amounts;
      for (const s of read.sent) {
        const key = s.sheetId + '||' + s.tabName + '||' + s.rowIndex;
        sentPrices.set(key, sentPrices.has(key) ? 0 : Number(s.productPrice) || 0);
      }
    } catch (e) { logger.warn(`[review-earnings] 작업보드·입금 기록 금액 조회 실패(종전 금액 사용): ${e.code || e.name}`); }
    const workboardPriceAt = (sheetId, tabName, rowIndex) =>
      Number(workboardAmounts.get(workboardAmountKey({ sheetId, tabName, rowIndex }))?.amount) || 0;

    // 아이템별 맵 + 합계 (참여중=받을 예정 / 제출완료 중 입금완료=누적)
    const items = {};
    // review_index의 행 번호가 작업보드 순번과 달라 정확 행 매칭이 실패한 과거 건 보완용.
    // 같은 작업에 주문이 하나일 때만 카드에 대체 연결해 다건 작업의 오매칭을 막는다.
    const sheetlessFallbackCounts = new Map();
    // These rows already passed the full owner/sub-account scope above. Reuse
    // that result for legacy participants whose owner UUIDs are still empty.
    const indexedParticipationKeys = new Set(riRows.map(r => JSON.stringify([r.sheetId, r.tabName, r.rowIndex])));
    const _bfbOrderIds = await require('../services/blogDelivery.service').tierFlagOrderIds(pool, sheetlessOrders.map(o => o.id));   // 결정 512 — 「+α」 표시 재료(주문 id 집합 · 실패 = 빈 집합)
    const orderLinkedKeys = new Set();   // 결정 556 — 주문 연결로 확인되는 명단 줄
    for (const o of sheetlessOrders) {
      if (!o.participantSheetId || !indexedParticipationKeys.has(
        JSON.stringify([o.participantSheetId, o.participantTabName, o.participantRowIndex])
      )) continue;
      // A virtual campaign coordinate cannot populate the real row's maps in
      // the earlier order query. Retain its monetary evidence before deduping.
      const pk = `${o.participantSheetId}||${o.participantTabName}||${o.participantRowIndex}`;
      const parsed = parseInt(String(o.price || '').replace(/[^0-9]/g, ''), 10);
      const price = Number.isFinite(parsed) && parsed > 0 ? parsed : extractAmountNumber(o.rowJson);
      orderLinkedKeys.add(pk);
      if (!Object.prototype.hasOwnProperty.call(priceMap, pk) && price > 0) priceMap[pk] = price;
      if (!orderFeeMap[pk]) orderFeeMap[pk] = {
        snapshot: o.feeSnapshot, deliveryReviewFeeMixSnapshot: o.deliveryReviewFeeMixSnapshot,
        orderDate: toKstDate(o.orderedAt),
      };
    }
    // 여기까지의 priceMap = 종전 값. 아래 카드·합계·누적이 모두 priceMap 을 먼저 본다.
    for (const r of riRows) {
      const key = r.sheetId + '||' + r.tabName + '||' + r.rowIndex;
      const sent = r.isPaid && r.workboardOwn ? sentPrices.get(key) : undefined;   // undefined = 보낸 기록 없음
      if (sent !== undefined) {
        if (sent > 0) priceMap[key] = sent;
        continue;
      }
      const shown = r.workboardOwn || orderLinkedKeys.has(key) ? workboardPriceAt(r.sheetId, r.tabName, r.rowIndex) : 0;
      if (shown) priceMap[key] = shown;
    }
    let productTotal = 0, reviewTotal = 0, count = 0, productUnknown = 0, bonusCount = 0;
    let dProductTotal = 0, dReviewTotal = 0, dCount = 0, dProductUnknown = 0, dUnpaidCount = 0, dBonusTotal = 0;
    for (const r of riRows) {
      const tk = r.sheetId + '||' + r.tabName;
      const camp = campMap[tk] || {};
      const pk = tk + '||' + r.rowIndex;
      const price = Object.prototype.hasOwnProperty.call(priceMap, pk) ? priceMap[pk] : extractAmountNumber(r.rowJson);
      // ★★ 082: 리뷰비는 **그 건의 참여 시점** 기준 — 공고의 현재 값을 그대로 쓰면
      //   금액을 올리는 순간 과거 참여자의 카드·누적 합계까지 바뀐다(2026-08 사고).
      //   순서: 참여시점 스냅샷 → 주문 제출일 → 시트 구매일자 → 오늘 → 기존 review_fee 폴백.
      const of = orderFeeMap[pk] || {};
      const scalarFee = resolveReviewFee({
        schedules: camp.schedules,
        fallback: camp.reviewFee || 0,
        snapshot: of.snapshot,
        orderDate: of.orderDate,
        sheetDate: sheetDateToIso(r.startDate, camp.campStartDate),
      }).fee;
      const mix = of.deliveryReviewFeeMixSnapshot != null
        ? of.deliveryReviewFeeMixSnapshot
        : (of.snapshot != null ? null : camp.deliveryReviewFeeMix);
      const reviewFee = resolveDeliveryReviewFee(mix, r.rowJson && r.rowJson['배송구분'], scalarFee).fee;
      const paidRec = (r.isSubmitted && r.isPaid) ? require('../services/blogDelivery.service').paidView(_bfbPaid.get(pk), reviewFee) : null;   // 결정 517 — 입금 기록(없으면 null = 종전)
      items[pk] = {
        reviewFee,
        productPrice: price,
        thumbnailUrl: camp.thumbnailUrl || '',
        purchaseDate: of.orderDate || sheetDateToIso(r.startDate, camp.campStartDate) || null,
        ...(_bfbKeys.has(pk) ? { blogFastBonus: true } : {}),   // 결정 512 — 구간표 있는 줄에만(없으면 키 없음 · 모양 불변)
        ...(paidRec ? { paid: paidRec } : {}),                   // 결정 517 — 입금 완료 블로그 건에만(없으면 키 없음 · 모양 불변)
      };
      if (!r.isSubmitted) {
        // 마감된 작업의 미제출 행은 "받을 예정"이 아니다(리뷰 내역 대기 목록에서도 빠진다).
        if (!r.finished) {
          count++;
          if (_bfbKeys.has(pk)) bonusCount++;
          reviewTotal += reviewFee;
          if (price != null) productTotal += price; else productUnknown++;
        }
      } else if (r.isPaid) {
        dCount++;
        dReviewTotal += paidRec ? paidRec.reviewFee : reviewFee;
        if (paidRec) dProductTotal += paidRec.productPrice;
        else if (price != null) dProductTotal += price; else dProductUnknown++;
        if (paidRec && paidRec.bonus > 0) dBonusTotal += paidRec.bonus;
      } else {
        dUnpaidCount++;   // 제출완료지만 아직 입금 전 — 누적 합계에서 제외(사용자 확정 기준)
      }
    }

    for (const o of sheetlessOrders) {
      if (o.participantSheetId && indexedParticipationKeys.has(
        JSON.stringify([o.participantSheetId, o.participantTabName, o.participantRowIndex])
      )) continue;
      const parsed = parseInt(String(o.price || '').replace(/[^0-9]/g, ''), 10);
      const price = workboardPriceAt(o.participantSheetId, o.participantTabName, o.participantRowIndex)
        || (Number.isFinite(parsed) && parsed > 0 ? parsed : extractAmountNumber(o.rowJson));
      const scalarFee = resolveReviewFee({
        schedules: [],
        fallback: o.reviewFee || 0,
        snapshot: o.feeSnapshot,
        orderDate: toKstDate(o.orderedAt),
        sheetDate: o.campStartDate || null,
      }).fee;
      const mix = o.deliveryReviewFeeMixSnapshot != null
        ? o.deliveryReviewFeeMixSnapshot
        : (o.feeSnapshot != null ? null : o.deliveryReviewFeeMix);
      const reviewFee = resolveDeliveryReviewFee(mix, o.rowJson && o.rowJson['배송구분'], scalarFee).fee;
      items[`order||${o.id}`] = {
        reviewFee,
        productPrice: price > 0 ? price : null,
        thumbnailUrl: o.thumbnailUrl || '',
        purchaseDate: toKstDate(o.orderedAt) || o.campStartDate || null,
        ...(_bfbOrderIds.has(o.id) ? { blogFastBonus: true } : {}),   // 결정 512 — 박제된 구간표가 읽히는 주문에만
      };
      // Completed sheetless orders still supply their own card amount, but must
      // not become expected earnings or a pending card's fallback amount.
      // Completion alone is not proof of payment, so do not add to doneTotals.
      if (o.isSubmitted) {
        dUnpaidCount++;
        continue;
      }
      if (o.finished) continue;
      const fallbackKey = o.campaignId || `${o.sheetId || ''}||${o.tabName || ''}`;
      const existingFallback = sheetlessFallbackCounts.get(fallbackKey);
      if (existingFallback) {
        existingFallback.count++;
      } else {
        sheetlessFallbackCounts.set(fallbackKey, {
          count: 1,
          value: items[`order||${o.id}`],
        });
      }
      count++;
      if (items[`order||${o.id}`].blogFastBonus === true) bonusCount++;
      reviewTotal += reviewFee;
      if (price > 0) productTotal += price; else productUnknown++;
    }

    for (const [fallbackKey, fallback] of sheetlessFallbackCounts) {
      if (fallback.count === 1) items[fallbackKey + '||order'] = fallback.value;
    }

    // 구 시트 색인의 sheet/tab 값이 무시트 작업의 식별자와 다른 과도기 데이터 보완.
    // 같은 모집공고의 미매칭 주문이 정확히 한 건일 때만 기존 카드 행에 연결한다.
    for (const r of riRows) {
      const rowKey = `${r.sheetId}||${r.tabName}||${r.rowIndex}`;
      const current = items[rowKey];
      const campaignId = campMap[`${r.sheetId}||${r.tabName}`]?.id;
      const fallback = campaignId ? sheetlessFallbackCounts.get(campaignId) : null;
      if (current && current.productPrice == null && fallback && fallback.count === 1) {
        items[rowKey] = fallback.value;
      }
    }

    res.json({
      ok: true,
      totals: { productTotal, reviewTotal, grandTotal: productTotal + reviewTotal, count, productUnknown, ...(bonusCount > 0 ? { blogFastBonusCount: bonusCount } : {}) },
      doneTotals: {
        productTotal: dProductTotal, reviewTotal: dReviewTotal,
        grandTotal: dProductTotal + dReviewTotal,
        count: dCount, productUnknown: dProductUnknown, unpaidCount: dUnpaidCount,
        ...(dBonusTotal > 0 ? { blogBonusTotal: dBonusTotal } : {}),   // 결정 517 — 입금된 추가금 합(있을 때만 · 없으면 모양 불변)
      },
      items,
    });
  } catch (err) {
    if (sendReviewerSessionError(res, err)) return;
    logger.warn('[review-earnings] 실패: ' + err.message);
    res.set('Retry-After', '10');
    res.status(503).json({ ok: false, code: 'REVIEW_EARNINGS_DEFERRED', error: '금액 조회가 지연되고 있습니다.' });
  }
});

// (GET /api/reviewer/my-payments — 번호 8자리만으로 입금 내역(동명이인 포함)을 주던 무인증 입구) 은 2026-10-04 제거 — 화면 호출 0 · 9/2 이후 호출 0 · 개인정보가 새는 입구(결정 186 92번).

// ═══════════════════════════════════════════════════════════
// C/S 문의창구 — 리뷰어용 (토큰 없음, phone8이 사실상 인증 토큰)
// 보안: 모든 조회/전송은 항상 reviewer_phone8 = 본인 phone8 으로만 스코프.
//        admin_memo 등 관리자 전용 데이터는 절대 반환하지 않는다.
// ═══════════════════════════════════════════════════════════

function _normPhone8(v) {
  return (v || '').toString().replace(/[^0-9]/g, '');
}

// ── 문의 첨부 이미지 URL 검증 ──
//   화면에 <img src>로 나가므로 자유 문자열 금지 — 우리 서버의 guide-image 프록시 URL만 허용.
//   (외부 URL 주입·트래킹 픽셀 차단)
/** C/S 첨부 URL 화이트리스트 — 규칙은 `utils/csImageUrls` 단일 출처(사본 금지). */
const { sanitizeCsImageUrls: _sanitizeCsImageUrls } = require('../utils/csImageUrls');

// POST /api/reviewer/cs/upload — 문의 첨부 이미지 업로드(무인증, phone8 스코프)
//   body: { phone8, imageBase64, mimeType?, fileName? } → { ok, url }
//   저장은 기존 guide-image Drive 인프라 재사용 → 무인증 프록시 URL 반환(<img src> 가능).
router.post('/cs/upload', imageApiLimiter, async (req, res, next) => {
  try {
    const b = req.body || {};
    const phone8 = _normPhone8(b.phone8);
    if (phone8.length !== 8) return res.status(400).json({ ok: false, error: 'phone8 필수 (8자리)' });

    let data = String(b.imageBase64 || '');
    if (!data.trim()) return res.status(400).json({ ok: false, error: '이미지 데이터가 없습니다.' });
    // data URL로 오면 헤더 제거 + mime 추출
    let mime = (b.mimeType || '').toString();
    const m = data.match(/^data:([^;]+);base64,(.*)$/s);
    if (m) { mime = mime || m[1]; data = m[2]; }
    if (!/^image\/(png|jpe?g|gif|webp|heic|heif)$/i.test(mime || 'image/png')) {
      return res.status(400).json({ ok: false, error: '이미지 파일만 첨부할 수 있습니다.' });
    }
    // 용량 제한 8MB (base64 → 원본 약 3/4)
    if (data.length * 0.75 > 8 * 1024 * 1024) {
      return res.status(413).json({ ok: false, error: '이미지가 너무 큽니다 (8MB 이하).' });
    }

    const drive = require('../services/drive.service');
    let folderId = process.env.CS_UPLOAD_FOLDER_ID || process.env.GUIDE_FOLDER_ID;
    if (!folderId) {
      const root = process.env.AI_REVIEW_FOLDER_ID || process.env.DRIVE_ROOT_FOLDER_ID;
      if (!root) return res.status(503).json({ ok: false, error: '저장 폴더가 설정되지 않았습니다.' });
      const folder = await drive.ensureFolderPath(root, ['[문의첨부]']);
      folderId = folder.id;
    }
    const ext = ((mime || 'image/png').split('/')[1] || 'png').split('+')[0];
    let name = (b.fileName || `cs_${phone8}_${Date.now()}`).toString().replace(/[\\/:*?"<>|]/g, '_');
    if (!/\.[a-z0-9]+$/i.test(name)) name += '.' + ext;

    const up = await drive.uploadFileBase64(data, name, mime || 'image/png', folderId, { shareAnyone: true });
    // 결정 352 — 주소를 돌려주기 전에 guide-image 허용 목록에 등록(올린 즉시 열리게).
    await require('../services/imageAllowlist.service').registerGuideImage(up.id, 'upload:cs-reviewer');
    const base = (process.env.PUBLIC_API_URL || ('https://' + req.get('host'))).replace(/\/+$/, '');
    res.json({ ok: true, url: `${base}/api/order/guide-image/${up.id}` });
  } catch (err) {
    next(err);
  }
});

// GET /api/reviewer/cs/campaigns?phone8= — 문의 가능 캠페인 목록(참여 캠페인 + 일반문의)
router.get('/cs/campaigns', async (req, res, next) => {
  try {
    const phone8 = _normPhone8(req.query.phone8);
    if (phone8.length !== 8) return res.status(400).json({ ok: false, error: 'phone8 필수 (8자리)' });

    const map = new Map(); // campaignKey(sheet||tab) → { ... }

    // 진행한 "탭" 단위로 목록 구성. 리뷰어 노출 라벨은 상품명(우선) → 탭명(차선)만 사용.
    // ※ 시트제목(campaign_name)은 관리자 확인용 → 리뷰어 응답에는 절대 포함하지 않는다.
    const { rows: idx } = await pool.query(`
      SELECT ri.sheet_id AS "sheetId", ri.tab_name AS "tabName",
             COALESCE(NULLIF(ri.product_name,''), NULLIF(ri.tab_name,'')) AS "label"
      FROM review_index ri
      WHERE ri.phone8 = $1 AND COALESCE(ri.tab_name,'') <> ''
      ORDER BY ri.built_at DESC
      LIMIT 200
    `, [phone8]);
    idx.forEach(r => {
      const key = `${r.sheetId}||${r.tabName}`;
      if (map.has(key)) return;
      map.set(key, {
        campaignKey: key,
        campaignLabel: r.label || r.tabName,
        campaignSource: 'review_index',
      });
    });

    const campaigns = [...map.values()];

    // 기존 스레드 정보 병합(이미 문의한 캠페인 표시 + 미확인 수)
    const { rows: threads } = await pool.query(
      `SELECT campaign_key AS "campaignKey", id AS "threadId", status,
              reviewer_unread_count AS "reviewerUnread", last_message_at AS "lastMessageAt"
       FROM cs_threads WHERE reviewer_phone8 = $1`, [phone8]
    );
    const tmap = new Map(threads.map(t => [t.campaignKey, t]));
    campaigns.forEach(c => {
      const t = tmap.get(c.campaignKey);
      if (t) { c.threadId = t.threadId; c.status = t.status; c.reviewerUnread = t.reviewerUnread; c.lastMessageAt = t.lastMessageAt; }
    });

    // 일반 문의(탭 무관) — 항상 선택 가능
    const generalThread = tmap.get('');
    const general = {
      campaignKey: '', campaignLabel: '일반 문의', campaignSource: 'general',
      threadId: generalThread ? generalThread.threadId : undefined,
      status: generalThread ? generalThread.status : undefined,
      reviewerUnread: generalThread ? generalThread.reviewerUnread : 0,
      lastMessageAt: generalThread ? generalThread.lastMessageAt : undefined,
    };

    res.json({ ok: true, campaigns, general });
  } catch (err) {
    next(err);
  }
});

// GET /api/reviewer/cs/unread?phone8= — 내 미확인 메시지 총합(탭 뱃지용)
router.get('/cs/unread', async (req, res, next) => {
  try {
    const phone8 = _normPhone8(req.query.phone8);
    if (phone8.length !== 8) return res.status(400).json({ ok: false, error: 'phone8 필수 (8자리)' });
    const { rows } = await pool.query(
      `SELECT COALESCE(SUM(reviewer_unread_count),0)::int AS "totalUnread",
              COUNT(*) FILTER (WHERE reviewer_unread_count > 0)::int AS "unreadRooms"
       FROM cs_threads WHERE reviewer_phone8 = $1`, [phone8]
    );
    res.json({ ok: true, totalUnread: rows[0].totalUnread, unreadRooms: rows[0].unreadRooms });
  } catch (err) {
    next(err);
  }
});

// GET /api/reviewer/cs/threads?phone8= — 내 문의방 목록
router.get('/cs/threads', async (req, res, next) => {
  try {
    const phone8 = _normPhone8(req.query.phone8);
    if (phone8.length !== 8) return res.status(400).json({ ok: false, error: 'phone8 필수 (8자리)' });
    const { rows } = await pool.query(`
      SELECT id AS "threadId", campaign_key AS "campaignKey", campaign_label AS "campaignLabel",
             campaign_source AS "campaignSource", status,
             last_message_at AS "lastMessageAt", last_message_preview AS "lastMessagePreview",
             reviewer_unread_count AS "reviewerUnread"
      FROM cs_threads
      WHERE reviewer_phone8 = $1
      ORDER BY COALESCE(last_message_at, created_at) DESC
      LIMIT 100
    `, [phone8]);
    res.json({ ok: true, threads: rows });
  } catch (err) {
    next(err);
  }
});

// GET /api/reviewer/cs/messages?phone8=&threadId= (campaignKey 폴백) — 특정 대화 메시지
// 목록에서 받은 threadId를 phone8과 함께 검증해, 캐시된 campaignKey가 어긋나도
// 다른 방이나 빈 방을 열지 않는다. 새 문의 진입은 campaignKey 조회를 계속 지원한다.
router.get('/cs/messages', async (req, res, next) => {
  try {
    const phone8 = _normPhone8(req.query.phone8);
    if (phone8.length !== 8) return res.status(400).json({ ok: false, error: 'phone8 필수 (8자리)' });
    const campaignKey = (req.query.campaignKey || '').toString();
    const rawThreadId = (req.query.threadId || '').toString().trim();
    const threadId = rawThreadId || null;
    if (threadId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(threadId)) {
      return res.status(400).json({ ok: false, error: '올바른 문의방 ID가 필요합니다.' });
    }

    const { rows: tRows } = threadId
      ? await pool.query(
        `SELECT id, campaign_label AS "campaignLabel", status FROM cs_threads
         WHERE reviewer_phone8 = $1 AND id = $2 LIMIT 1`, [phone8, threadId]
      )
      : await pool.query(
        `SELECT id, campaign_label AS "campaignLabel", status FROM cs_threads
         WHERE reviewer_phone8 = $1 AND campaign_key = $2 LIMIT 1`, [phone8, campaignKey]
      );
    if (tRows.length === 0) return res.json({ ok: true, threadId: null, messages: [] });
    const thread = tRows[0];

    const { rows: messages } = await pool.query(
      `SELECT id, sender_role AS "senderRole", sender_name AS "senderName", content,
              image_urls AS "imageUrls", created_at AS "createdAt",
              msg_type AS "msgType", meta
       FROM cs_messages WHERE thread_id = $1 ORDER BY created_at ASC LIMIT 1000`, [thread.id]
    );
    await pool.query(`UPDATE cs_threads SET reviewer_unread_count = 0, updated_at = NOW() WHERE id = $1`, [thread.id]);

    // ★ 리뷰어 화면 = 닉네임 || '관리자' — 관리자 실명(로그인 계정명)은 절대 내보내지 않는다.
    //   읽는 시점 치환이라 과거에 실명으로 쌓인 답장도 함께 가려진다.
    const shown = await adminNickname.maskMessages(messages, 'reviewer');
    res.json({ ok: true, threadId: thread.id, campaignLabel: thread.campaignLabel, status: thread.status, messages: shown });
  } catch (err) {
    next(err);
  }
});

// ── 1:1문의 다시 보내기 중복 방지(결정 361 · migration 221) ──
//   대화창이 쓴 글 하나마다 키(clientMsgId)를 만들어, 같은 글을 다시 보낼 때마다 같은 키를 싣는다.
//   서버는 (문의방, 키) 로 한 번만 저장한다 — 시간 초과·끊김으로 응답만 못 받은 첫 전송이 이미
//   저장됐으면, 다시 보내기는 새로 저장·관리자 알림·웹훅·미확인 숫자 증가 없이 **저장된 메시지를 성공으로** 돌려준다.
//   ★ 키가 없거나 모양이 틀리면 종전 경로 그대로(구버전 화면 = 동작 불변).
//   ★ 키 모양 판정·내용 비교는 `utils/csClientMsgId` 단일 출처 — 직원 답장(결정 362)과 같은 규칙.
const { normalizeCsClientMsgId: _csClientMsgId, sameCsPayload: _sameCsPayload } = require('../utils/csClientMsgId');
// 스레드 upsert (xmax=0 → 신규 insert) — 종전 경로와 키 경로가 같은 문장을 쓴다(사본 금지).
const CS_THREAD_UPSERT_SQL = `
      INSERT INTO cs_threads
        (reviewer_phone8, reviewer_name, campaign_key, campaign_label, campaign_source,
         status, last_message_at, last_message_preview, admin_unread_count)
      VALUES ($1,$2,$3,$4,$5,'open',NOW(),$6,1)
      ON CONFLICT (reviewer_phone8, campaign_key) DO UPDATE SET
        reviewer_name = EXCLUDED.reviewer_name,
        campaign_label = EXCLUDED.campaign_label,
        campaign_source = EXCLUDED.campaign_source,
        status = 'open',
        last_message_at = NOW(),
        last_message_preview = EXCLUDED.last_message_preview,
        admin_unread_count = cs_threads.admin_unread_count + 1,
        updated_at = NOW()
      RETURNING id, (xmax = 0) AS "isNew"
    `;
const CS_FIND_BY_CLIENT_ID_SQL =
  `SELECT id, sender_name AS "senderName", content, image_urls AS "imageUrls", created_at AS "createdAt"
     FROM cs_messages
    WHERE thread_id = $1 AND client_msg_id = $2 AND sender_role = 'reviewer'
    LIMIT 1`;
/** 키가 있는 전송 — 한 트랜잭션 안에서 「문의방 잠금 → 같은 키 확인 → 저장」.
 *  ★ 문의방 upsert 가 그 방 줄을 잠그므로 같은 방 동시 전송은 줄을 서고, 뒤에 선 쪽은 앞쪽이 COMMIT 한
 *    메시지를 다음 문장(READ COMMITTED 새 스냅숏)에서 본다. 같은 키가 이미 있으면 ROLLBACK(미확인 +1·미리보기 갱신까지 되돌림).
 *    최후 방어선은 부분 유일 색인(uq_cs_messages_thread_client_msg) — 23505 는 저장된 쪽을 다시 읽어 같은 처리.
 *  반환: { kind:'new', threadId, isNew, row } | { kind:'dup', threadId, row } | { kind:'conflict', threadId }
 *        | null(이 칸이 아직 없는 DB — 종전 경로로 접는다: 보내기는 살리고 중복 방지만 빠진다). */
async function _csSendWithClientId({ phone8, reviewerName, campaignKey, campaignLabel, source, content, imageUrls, clientMsgId }) {
  const client = await pool.connect();
  let threadId = null;
  try {
    await client.query('BEGIN');
    const { rows: tRows } = await client.query(CS_THREAD_UPSERT_SQL, [phone8, reviewerName, campaignKey, campaignLabel, source,
      (content || `사진 ${imageUrls.length}장`).slice(0, 120)]);
    threadId = tRows[0].id;
    const isNew = tRows[0].isNew;
    const { rows: found } = await client.query(CS_FIND_BY_CLIENT_ID_SQL, [threadId, clientMsgId]);
    if (found.length) {
      await client.query('ROLLBACK');
      return _sameCsPayload(found[0], content, imageUrls)
        ? { kind: 'dup', threadId, row: found[0] }
        : { kind: 'conflict', threadId };
    }
    const { rows: mRows } = await client.query(
      `INSERT INTO cs_messages (thread_id, sender_role, sender_name, content, image_urls, client_msg_id)
       VALUES ($1, 'reviewer', $2, $3, $4::jsonb, $5) RETURNING id, created_at AS "createdAt"`,
      [threadId, reviewerName, content, JSON.stringify(imageUrls), clientMsgId]
    );
    await client.query('COMMIT');
    return { kind: 'new', threadId, isNew, row: mRows[0] };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* 이미 정리됨 */ }
    if (err && err.code === '42703') {
      logger.warn(`[cs] client_msg_id 칸 없음(migration 221 미적용) — 중복 방지 없이 종전 경로로 보냄: ${err.message}`);
      return null;
    }
    if (err && err.code === '23505' && threadId) {
      // 같은 연결로 다시 읽는다(ROLLBACK 뒤라 자동 커밋 — 연결을 하나 더 빌리지 않는다).
      const { rows: again } = await client.query(CS_FIND_BY_CLIENT_ID_SQL, [threadId, clientMsgId]);
      if (again.length) {
        return _sameCsPayload(again[0], content, imageUrls)
          ? { kind: 'dup', threadId, row: again[0] }
          : { kind: 'conflict', threadId };
      }
    }
    throw err;
  } finally {
    client.release();
  }
}

// POST /api/reviewer/cs/message — 문의 메시지 전송(스레드 upsert + 관리자 알림 + 웹훅)
// body: { phone8, name, campaignKey, campaignLabel, campaignSource, content, imageUrls?, clientMsgId? }
//   clientMsgId(결정 361): 같은 글의 다시 보내기면 이미 저장된 메시지를 { ok:true, threadId, message, duplicate:true } 로 돌려준다.
//   같은 키인데 글·사진이 다르면 409 { ok:false, code:'cs_client_msg_conflict' } — 접어서 성공으로 답하지 않는다(결정 262 와 같은 원칙).
router.post('/cs/message', async (req, res, next) => {
  try {
    const b = req.body || {};
    const phone8 = _normPhone8(b.phone8);
    if (phone8.length !== 8) return res.status(400).json({ ok: false, error: 'phone8 필수 (8자리)' });
    const content = (b.content || '').toString().trim();
    const imageUrls = _sanitizeCsImageUrls(b.imageUrls);
    // 사진만 보내는 것도 허용 — 둘 다 없을 때만 거부
    if (!content && imageUrls.length === 0) return res.status(400).json({ ok: false, error: '메시지 내용을 입력해주세요.' });
    if (content.length > 4000) return res.status(400).json({ ok: false, error: '메시지가 너무 깁니다.' });

    let source = (b.campaignSource || 'general').toString();
    if (!['recruit', 'review_index', 'general'].includes(source)) source = 'general';
    let campaignKey = (b.campaignKey || '').toString();
    let campaignLabel = (b.campaignLabel || '').toString().trim().slice(0, 200);
    if (source === 'general' || !campaignKey) { source = 'general'; campaignKey = ''; campaignLabel = campaignLabel || '일반 문의'; }
    if (!campaignLabel) campaignLabel = '문의';

    // 리뷰어 이름 확정(reviewers 우선, 없으면 body)
    const { rows: rev } = await pool.query(`SELECT name FROM reviewers WHERE phone8 = $1 LIMIT 1`, [phone8]);
    const reviewerName = (rev[0] && rev[0].name) || (b.name || '').toString().trim() || '리뷰어';

    // ★ 결정 361 — 키가 있으면 「같은 방·같은 키는 한 번만」. 다시 보내기면 저장·알림·웹훅 없이 저장된 메시지로 답한다.
    const clientMsgId = _csClientMsgId(b.clientMsgId);
    const keyed = clientMsgId
      ? await _csSendWithClientId({ phone8, reviewerName, campaignKey, campaignLabel, source, content, imageUrls, clientMsgId })
      : null;
    if (keyed && keyed.kind === 'conflict') {
      return res.status(409).json({ ok: false, code: 'cs_client_msg_conflict',
        error: '같은 메시지를 다시 보내는 중 내용이 바뀌었어요. 한 번 더 보내 주세요.' });
    }
    if (keyed && keyed.kind === 'dup') {
      const r = keyed.row;
      return res.json({ ok: true, threadId: keyed.threadId, duplicate: true, message: {
        id: r.id, threadId: keyed.threadId, senderRole: 'reviewer', senderName: r.senderName || reviewerName,
        content: r.content, imageUrls: Array.isArray(r.imageUrls) ? r.imageUrls : [], createdAt: r.createdAt,
      } });
    }

    let threadId, isNew, mRow;
    if (keyed) {
      ({ threadId, isNew, row: mRow } = keyed);
    } else {
      // 종전 경로(키 없음 · 구버전 화면 · 칸 없는 DB) — 동작 불변
      const { rows: tRows } = await pool.query(CS_THREAD_UPSERT_SQL, [phone8, reviewerName, campaignKey, campaignLabel, source,
          (content || `사진 ${imageUrls.length}장`).slice(0, 120)]);
      threadId = tRows[0].id;
      isNew = tRows[0].isNew;

      const { rows: mRows } = await pool.query(
        `INSERT INTO cs_messages (thread_id, sender_role, sender_name, content, image_urls)
         VALUES ($1, 'reviewer', $2, $3, $4::jsonb) RETURNING id, created_at AS "createdAt"`,
        [threadId, reviewerName, content, JSON.stringify(imageUrls)]
      );
      mRow = mRows[0];
    }
    const message = {
      id: mRow.id, threadId, senderRole: 'reviewer', senderName: reviewerName,
      content, imageUrls, createdAt: mRow.createdAt,
    };

    // 관리자 실시간 알림 (대시보드 뱃지/토스트/목록 갱신)
    try {
      emitCsInquiry({
        isNew, threadId, reviewerName, reviewerPhone8: phone8,
        campaignLabel, preview: content.slice(0, 120),
      });
    } catch (_) {}

    // 외부 웹훅 푸시 (카톡/슬랙 릴레이) — best-effort, 미설정 시 skip
    const hook = process.env.CS_INQUIRY_WEBHOOK_URL;
    if (hook) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 8000);
        const resp = await fetch(hook, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Review-Key': process.env.INTRANET_WEBHOOK_KEY || '' },
          body: JSON.stringify({
            event: 'cs_inquiry',
            thread_id: threadId, is_new: isNew,
            reviewer_name: reviewerName, reviewer_phone8: phone8,
            campaign_label: campaignLabel, content, at: new Date().toISOString(),
          }),
          signal: ctrl.signal,
        });
        clearTimeout(timer);
        if (!resp.ok) logger.warn(`[cs] 웹훅 HTTP ${resp.status}`);
      } catch (e) {
        logger.warn(`[cs] 문의 웹훅 실패: ${e.message}`);
      }
    }

    res.json({ ok: true, threadId, message });
  } catch (err) {
    next(err);
  }
});

// GET /api/reviewer/cs/events?phone8= — 리뷰어 SSE(관리자 답장 실시간 수신)
router.get('/cs/events', (req, res) => {
  const phone8 = _normPhone8(req.query.phone8);
  if (phone8.length !== 8) { res.status(400).json({ ok: false, error: 'phone8 필수' }); return; }
  addClient(req, res, { role: 'reviewer', phone8 });
});

// ═══════════════════════════════════════════════════════════
// 리뷰어 소식·공지 (관리자 작성 → 리뷰어 홈 상단 노출)
// ═══════════════════════════════════════════════════════════

// GET /api/reviewer/notices — 리뷰어 홈용(공개, 노출중인 것만)
router.get('/notices', async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, title, body, pinned, created_at AS "createdAt"
       FROM reviewer_notices
       WHERE active = TRUE
       ORDER BY pinned DESC, created_at DESC
       LIMIT 30`
    );
    res.json({ ok: true, notices: rows });
  } catch (err) { next(err); }
});

// GET /api/reviewer/notices/all — 관리자용(전체, 숨김 포함)
router.get('/notices/all', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, title, body, pinned, active, created_by AS "createdBy", created_at AS "createdAt"
       FROM reviewer_notices
       ORDER BY pinned DESC, created_at DESC
       LIMIT 200`
    );
    res.json({ ok: true, notices: rows });
  } catch (err) { next(err); }
});
_handlers.noticesAll = lastRouteHandler(router); // Track B 프록시가 이 이름으로 부른다(결정 270)

// POST /api/reviewer/notices/save — 관리자 작성/수정 { id?, title, body, pinned?, active? }
router.post('/notices/save', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    const title = (b.title || '').toString().trim();
    const body = (b.body || '').toString().trim();
    if (!title && !body) return res.status(400).json({ ok: false, error: '제목 또는 내용을 입력하세요.' });
    const pinned = b.pinned === true || b.pinned === 'true';
    const active = b.active === undefined ? true : (b.active === true || b.active === 'true');
    const by = req.admin?.name || '';

    if (b.id) {
      const { rows } = await pool.query(
        `UPDATE reviewer_notices
           SET title = $2, body = $3, pinned = $4, active = $5, updated_at = NOW()
         WHERE id = $1 RETURNING id`,
        [b.id, title, body, pinned, active]
      );
      if (rows.length === 0) return res.status(404).json({ ok: false, error: '공지를 찾을 수 없습니다.' });
      return res.json({ ok: true, id: rows[0].id });
    }
    const { rows } = await pool.query(
      `INSERT INTO reviewer_notices (title, body, pinned, active, created_by)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [title, body, pinned, active, by]
    );
    res.json({ ok: true, id: rows[0].id });
  } catch (err) { next(err); }
});
_handlers.noticeSave = lastRouteHandler(router); // Track B 프록시가 이 이름으로 부른다(결정 270)

// POST /api/reviewer/notices/delete — 관리자 삭제 { id }
router.post('/notices/delete', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const id = (req.body && req.body.id || '').toString();
    if (!id) return res.status(400).json({ ok: false, error: 'id가 필요합니다.' });
    await pool.query(`DELETE FROM reviewer_notices WHERE id = $1`, [id]);
    res.json({ ok: true });
  } catch (err) { next(err); }
});
_handlers.noticeDelete = lastRouteHandler(router); // Track B 프록시가 이 이름으로 부른다(결정 270)

// 리뷰어 홈 가로 배너. 공개 응답은 완성되어 활성화된 배너만 노출한다.
const REVIEWER_HOME_BANNER_KEY = 'reviewer_home_banner';
async function _loadReviewerHomeBanner() {
  const { rows } = await pool.query('SELECT value FROM app_settings WHERE key = $1 LIMIT 1', [REVIEWER_HOME_BANNER_KEY]);
  return normalizeStoredBanner(rows[0] && rows[0].value);
}

router.get('/home-banner', async (req, res, next) => {
  try { res.json({ ok: true, banner: toPublicBanner(await _loadReviewerHomeBanner()) }); }
  catch (err) { next(err); }
});

router.get('/home-banner/all', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try { res.json({ ok: true, banner: await _loadReviewerHomeBanner() }); }
  catch (err) { next(err); }
});
_handlers.homeBannerAll = lastRouteHandler(router); // Track B 프록시가 이 이름으로 부른다(결정 270)

router.post('/home-banner/save', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const checked = validateBannerInput(req.body);
    if (!checked.ok) return res.status(400).json(checked);
    await pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [REVIEWER_HOME_BANNER_KEY, JSON.stringify(checked.banner)]
    );
    res.json({ ok: true, banner: checked.banner });
  } catch (err) { next(err); }
});
_handlers.homeBannerSave = lastRouteHandler(router); // Track B 프록시가 이 이름으로 부른다(결정 270)

// ═══════════════════════════════════════════════════════════
// GET /api/reviewer/my-missing-captures?phone8=XX — 구매캡쳐가 빠진 내 주문 (무인증·phone8 스코프)
//
// 배경: 구매캡쳐 미첨부의 85%가 "리뷰어가 실제로 안 올린 것"(운영 실측). 지금은 리뷰어가
//   자기 주문에 캡처가 빠졌다는 걸 알 방법이 없어 관리자가 개별 독촉해야 한다.
//   리뷰어 홈에서 스스로 보완하게 하면 그 왕복이 사라진다.
// 노출은 my-status 와 같은 수준(phone8 = 연락처 끝 8자리 소유자만 자기 건 조회) + 필드 최소화.
//   첨부는 기존 업로드 경로를 재사용하되 조회 응답에서 발급한 세션+주문ID를 함께 검증한다.
// ═══════════════════════════════════════════════════════════
router.get('/my-missing-captures', async (req, res, next) => {
  try {
    const phone8 = String(req.query.phone8 || '').trim();
    if (phone8.length !== 8) return res.status(400).json({ ok: false, error: 'phone8 필수 (8자리)' });
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 90);

    // 캡처 연결 기능 배포 이전 주문은 링크가 없는 게 정상 → 보완 요청 대상이 아니다(과거분 독촉 방지).
    let cutoff = null;
    try {
      const { rows: cf } = await pool.query(
        `SELECT value FROM app_settings WHERE key = 'reviewer_log_capture_cutoff'`);
      cutoff = (cf[0] && cf[0].value) || null;
    } catch (_) { /* 못 읽으면 기간 조건만 적용 */ }

    /* ★★ 리뷰어에게 보이는 이름은 **사람이 읽는 작업 이름**이어야 한다(2026-08-19 신고).
       참여형(무시트) 주문의 원장 좌표는 `campaign:<공고ID>`(submit.routes `_resolveCampaignOrderScope`)라
       `tc` 조인이 비어 화면에 그 내부 키가 그대로 찍혔다.
       → 리뷰 내역 카드와 **같은 우선순위**로 이름을 정한다: 지금 적용된 공고 제목 →
         공고에 연결된 작업표 탭 이름 → 원장 좌표의 탭 설정.
       ★ `tabName`/`sheetId` 는 종전대로 내려보낸다 — 첨부 업로드의 폴더 좌표라 이름이 아니다
         (화면은 이 값을 그리지 않는다). */
    const { rows } = await pool.query(`
      SELECT os.id, os.tab_name AS "tabName", os.recipient, os.orderer,
             os.submitted_at AS "submittedAt", os.sheet_id AS "sheetId",
             COALESCE(NULLIF(rc.linked_sheet_id, ''), os.sheet_id) AS "captureSheetId",
             COALESCE(NULLIF(rc.linked_tab_name, ''), os.tab_name) AS "captureTabName",
             COALESCE(NULLIF(rc.title, ''), NULLIF(wt.display_name, ''), NULLIF(wt.tab_name, ''),
                      NULLIF(tc.display_name, ''), NULLIF(tc.campaign_name, '')) AS "displayName",
             COALESCE(NULLIF(rc.title, ''), NULLIF(tc.campaign_name, '')) AS "campaignName",
             ${isDualBundleSql('os')} AS "dualBundle"
        FROM order_submissions os
        LEFT JOIN tab_configs tc ON tc.sheet_id = os.sheet_id AND tc.tab_name = os.tab_name
        LEFT JOIN campaign_applications ca ON ca.id = os.campaign_application_id
        LEFT JOIN recruit_campaigns rc ON rc.id = ca.campaign_id
        LEFT JOIN tab_configs wt
          ON wt.sheet_id = rc.linked_sheet_id AND wt.tab_name = rc.linked_tab_name
       WHERE RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8) = $1
         AND os.deleted_at IS NULL
         AND os.capture_uploaded_at IS NULL
         /* ★★ 네이버·쿠팡 동시진행 묶음 주문은 사진을 구매처별 표에 두고 위 옛 칸을 채우지 않는다(결정 338).
            두 구매처 사진이 다 있으면 보완 대상이 아니다(결정 355 — 2026-11-09 묶음 17건 전부 오판). */
         AND NOT ${dualCaptureCompleteSql('os')}
         /* 결정 575: 우리 장애로 캡처를 잃은 주문은 다시 받지 않는다. */
         AND NOT ${captureWaivedSql('os')}
         /* 구매캡처가 빠졌더라도, 연결된 참여 작업의 리뷰가 제출완료라면 이미 끝난
            작업이다. 홈과 리뷰 내역 상단의 보완 알림에서 다시 독촉하지 않는다.
            campaign_participants.order_submission_id → 작업표 행의 불변 주문 링크로만
            확인한다. 시트/행 좌표만으로 묶으면 과거 완료 행과 새 참여가 충돌할 수 있으므로,
            링크가 없는 옛 작업은 fail-soft로 종전처럼 보완을 안내한다. 활성/보관 인덱스를
            함께 보므로 완료 탭·차수 보관 뒤에도 알림이 되살아나지 않는다. */
         AND NOT EXISTS (
           SELECT 1
             FROM (
               SELECT sheet_id, tab_name, row_index, is_submitted FROM review_index
               UNION ALL
               SELECT sheet_id, tab_name, row_index, is_submitted FROM review_index_archive
             ) ri
            WHERE ri.is_submitted = TRUE
              AND (
                EXISTS (
                  SELECT 1
                    FROM campaign_participants cp
                   WHERE cp.order_submission_id = os.id
                     AND cp.deleted_at IS NULL
                     AND cp.sheet_id = ri.sheet_id
                     AND cp.tab_name = ri.tab_name
                     AND cp.seq = ri.row_index
                )
              )
         )
         AND os.submitted_at > NOW() - ($2 || ' days')::interval
         AND ($3::timestamptz IS NULL OR os.submitted_at > $3::timestamptz)
       ORDER BY os.submitted_at DESC
       LIMIT 30`, [phone8, String(days), cutoff]);

    const items = await Promise.all(rows.map(async row => {
      /* 동시진행 묶음 주문은 옛 1장 첨부 세션을 받을 수 없다(서버가 일부러 막는다 — 결정 338).
         세션 발급을 시도하지 않고 표시만 내려 화면이 "담당자에게 문의" 로 안내한다(결정 355). */
      if (row.dualBundle) return { ...row, dualBundle: true, captureSession: null };
      try {
        const captureSession = await purchaseSessions.issueForOrder({
          orderSubmissionId: row.id,
          captureSheetId: row.captureSheetId,
          captureTabName: row.captureTabName,
          source: 'reviewer_capture_retry',
        });
        return { ...row, captureSession };
      } catch (_) {
        return { ...row, captureSession: null };
      }
    }));
    res.json({ ok: true, count: items.length, items });
  } catch (err) { next(err); }
});

// ★ 이름을 빼거나 바꾸면 trackB 가 기동 시 바로 실패한다(fail-closed) — 옛 공개 경로를 지워도 Track B 는 그대로다.
router.handlers = Object.freeze(_handlers);

module.exports = router;
