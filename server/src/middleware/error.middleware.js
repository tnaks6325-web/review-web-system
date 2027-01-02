const { logger } = require('../utils/logger');
const { captureException, isSentryEnabled } = require('../utils/sentry');
const { logAbnormal } = require('../services/errorLog.service');
const { corsBlockKind, isCorsBlocked } = require('./cors.middleware');

/**
 * 요청 경로 → 비정상 로그 flow/step 매핑
 * (미처리 라우트 에러가 어떤 기능에서 났는지 자연어 설명에 반영)
 */
const PATH_FLOW_MAP = [
  [/^\/api\/submit\/order/,        { flow: 'order_submit',  step: '' }],
  [/^\/api\/submit\/review/,       { flow: 'review_submit', step: '' }],
  [/^\/api\/image\/image-upload/,  { flow: 'order_submit',  step: 'image_upload' }],
  [/^\/api\/image\/image-extract/, { flow: 'image_extract', step: 'gemini_call' }],
  [/^\/api\/reviewer/,             { flow: 'reviewer',      step: '' }],
  [/^\/api\/admin/,                { flow: 'admin',         step: '' }],
  [/^\/api\/campaign/,             { flow: 'campaign',      step: '' }],
  [/^\/api\/drive/,                { flow: 'drive',         step: '' }],
  [/^\/api\/(index|search)/,       { flow: 'index_build',   step: '' }],
];

function flowFromPath(p) {
  for (const [re, v] of PATH_FLOW_MAP) {
    if (re.test(p || '')) return v;
  }
  return { flow: 'unknown', step: '' };
}

/**
 * Express 글로벌 에러 핸들러
 * GAS corsOutput({ error: err.message }) 패턴 대체
 *
 * GAS 호환성: 가능한 한 HTTP 200 + error 필드로 반환
 * (프론트가 res.error 로 에러 감지하므로)
 *
 * Phase 6: Sentry captureException 통합
 */
function errorHandler(err, req, res, next) {
  // ★ 정상 차단(CORS: 허용 안 된 주소의 요청)은 서버 오류가 아니다(결정 326).
  //   종전엔 응답은 403 인데 기록은 statusCode 500 · severity 'error' 로 남아 "서버 오류 347회"처럼 보였다.
  const corsKind = isCorsBlocked(err)
    ? corsBlockKind(err.corsOrigin || (req.headers && req.headers.origin) || String(err.message).replace(/^CORS 차단:\s*/, ''))
    : null;
  // ── 구조화 로깅 ──
  const errorContext = {
    message: err.message,
    stack: err.stack,
    path: req.path,
    method: req.method,
    query: Object.keys(req.query || {}).length ? req.query : undefined,
    ip: req.ip,
    userAgent: (req.headers['user-agent'] || '').substring(0, 120),
    statusCode: corsKind ? 403 : (err.status || err.statusCode || 500),
  };

  if (corsKind && corsKind !== 'own') logger.warn(errorContext);
  else logger.error(errorContext);

  // ── Sentry 에러 전송 ── (정상 차단은 보내지 않는다 — 운영 화면 주소가 막힌 경우만)
  if (!corsKind || corsKind === 'own') captureException(err, {
    path: req.path,
    method: req.method,
    query: req.query,
    ip: req.ip,
    statusCode: errorContext.statusCode,
  });

  // ── 비정상 로그(이상로그) 영구 기록 — fire-and-forget, 절대 throw 안 함 ──
  //   개발자 PC·브라우저 확장 주소의 CORS 차단은 남기지 않는다(소음) · 그 밖의 차단은 경고 ·
  //   ★ 운영 화면 주소가 막힌 것(허용 설정 누락)은 치명으로 남긴다 — 진짜 이상 신호는 지우지 않는다.
  const { flow, step } = flowFromPath(req.path);
  if (corsKind !== 'local') logAbnormal({
    flow,
    step: corsKind === 'own' ? 'cors_own_origin_blocked' : corsKind ? 'cors_blocked' : step,
    ...(corsKind ? { category: 'permission', source: 'server' } : {}),
    severity: corsKind === 'own' ? 'critical' : corsKind ? 'warn' : (errorContext.statusCode >= 500 ? 'error' : 'warn'),
    ...(corsKind && corsKind !== 'own' ? { report: false } : {}),   // 정상 차단은 Sentry 로 보내지 않는다(logAbnormal 간접 전송 포함 · Codex P2 #1751)
    error: err,
    context: {
      path: req.path,
      method: req.method,
      ip: req.ip,
      userAgent: errorContext.userAgent,
      statusCode: errorContext.statusCode,
      userId: (req.admin && req.admin.name) || undefined,
    },
  });

  // CORS 오류
  if (corsKind || (err.message && err.message.includes('CORS 차단'))) {
    return res.status(403).json({ error: 'CORS 정책 위반' });
  }

  // 인증 오류
  if (err.status === 401) {
    return res.status(401).json({ error: err.message });
  }

  // 작업오더 접수는 인트라넷이 HTTP 상태로 전송 실패를 재시도한다. 이 표식은
  // intake 경로에서만 부여되며, 위의 공통 관측 처리를 거친 뒤 안전한 계약으로 응답한다.
  if (err.intakeHttp500) {
    return res.status(500).json({
      ok: false,
      code: 'order_intake_failed',
      error: '작업오더 접수 중 오류가 발생했습니다.',
    });
  }
  // 「지금은 못 했으니 다시」(결정 571) — 아무것도 쓰기 전에 실패한 요청에만 라우트가 표시를 단다.
  //   200 으로 접으면 화면이 「거절」로 읽는다. reason 을 싣지 않아야 「잠시 후 다시」로 보인다.
  if (err.retryLater) {
    return res.status(503).json({ ok: false, code: 'apply_unavailable', error: '지금 접속이 몰려 처리하지 못했어요. 잠시 후 다시 눌러 주세요.' });
  }

  /* ★★ 본문 크기 초과(413) — GAS 호환 200 으로 접지 않는다.
     이건 "기다리면 풀리는 실패"가 아니라 **더 줄여 보내야 풀리는 실패**라, 클라이언트가
     429(분당 상한)와 구분할 수 있어야 재시도 전략이 갈린다(구매 캡처 업로드 경로).
     본문에 `error` 는 그대로 실어 기존 소비처(res.error 검사) 계약은 유지한다. */
  if (err.status === 413 || err.statusCode === 413 || err.type === 'entity.too.large') {
    return res.status(413).json({ ok: false, error: '전송 용량이 초과되었습니다. 이미지 크기를 줄여 다시 시도해주세요.' });
  }


  // 기본: GAS 호환 에러 응답 (HTTP 200, error 필드)
  // ★ 관리자 API는 디버깅을 위해 실제 에러 메시지 포함. 캠페인 API에는 리뷰어 공개
  // 참여 경로도 있으므로, 인증된 관리자 요청일 때만 원문을 준다.
  // /api/trackb/manual-order/ = 관리자 전용 대리제출 도구 — 실패 원인이 곧 조치 안내라 마스킹하면 못 쓴다
  //   (옛 입구 /api/manual-order/* 는 결정 186 54번에서 제거 — 이 도구는 3버전 프록시로만 쓴다)
  const hasTrustedCampaignAdminError = !!(req && Object.prototype.hasOwnProperty.call(req, '_trustedCampaignAdminError') && req._trustedCampaignAdminError === true);
  const isCampaignAdminRequest = !!(req.path && req.path.startsWith('/api/campaign/') && (req.admin || hasTrustedCampaignAdminError));
  const isPublicCampaignApply = !!(req.path && /^\/api\/campaign\/[^/]+\/apply$/.test(req.path) && !req.admin);
  const isAdminApi = req.path && (req.path.startsWith('/api/admin/') || isCampaignAdminRequest
    || req.path.startsWith('/api/order/')
    || req.path.startsWith('/api/trackb/manual-order/'));
  res.status(200).json({
    error: (process.env.NODE_ENV === 'production' && !isAdminApi)
      ? (isPublicCampaignApply ? '참여 처리 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.' : '서버 오류가 발생했습니다.')
      : err.message,
  });
}

module.exports = { errorHandler };
