const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');
const { isTrustedLoginToken } = require('./auth.middleware');

// ── 전역 제한 = "사람별 통" + "인터넷 주소별 상한" 두 겹 (decision 188, 2026-09-28) ──
// ★ 종전엔 인터넷 주소(IP) 하나당 분당 120 한 통이었다. 사무실은 직원 전원이 한 주소를 쓰고,
//   통신사는 서로 모르는 리뷰어 여럿에게 한 주소를 주므로(공유 IP), 남의 요청 때문에 내 편집·조회가
//   "요청이 너무 많습니다"로 막혔다(실측: 사무실 IP 43초 54건 중 19건 거절, 작업보드 편집 거부).
// ★ 사람을 알아볼 수 있으면 그 사람 통으로 센다:
//   ① 서버가 서명을 검증한 직원·광고주 토큰(Authorization) → 사람별 (직원 화면은 요청이 많아 넉넉히)
//   ② 서버가 서명을 검증한 리뷰어 로그인(X-Reviewer-Token 또는 Bearer) → 리뷰어별
//   ③ 요청에 적힌 연락처 뒤8자리(phone8) → "주소+번호"별 (검증 안 된 값이라 아래 ④ 상한이 함께 막는다)
//   ④ 그 외 → 주소별(종전과 같다)
// ★★ 검증 안 된 신원(③④)은 인터넷 주소별 상한을 한 번 더 받는다 — 번호를 바꿔 가며 통을 늘리는
//   무차별 요청을 막기 위해서다(완화 금지). 서명 검증된 직원·리뷰어는 이 상한에서 뺀다
//   (그들을 주소로 묶으면 원래 문제가 되살아난다).
const RL_WINDOW_MS = 60 * 1000;
const RL_STAFF_MAX = Number(process.env.RL_STAFF_MAX) || 300;       // 직원·광고주 1명당
const RL_REVIEWER_MAX = Number(process.env.RL_REVIEWER_MAX) || 180; // 리뷰어 1명당
const RL_ANON_MAX = Number(process.env.RL_ANON_MAX) || 120;         // 주소별(종전 값)
const RL_IP_CEILING = Number(process.env.RL_IP_CEILING) || 600;     // 검증 안 된 요청의 주소별 상한
const RL_MESSAGE = { error: '요청이 너무 많습니다. 잠시 후 다시 시도하세요.' };

function _rlSkip(req) {
  // ★ app.use('/api/', …) 마운트 내부에선 req.path가 마운트 경로가 벗겨진 값('/index/…')이라
  //   '/api/…' 프리픽스 비교는 절대 매치되지 않았다(심판 실측 — 기존 skip은 dead code).
  //   baseUrl+path로 전체 경로를 복원해 판정: ① /api/index/* (원 주석 의도 복원),
  //   ② 참여형 목록 폴링(GET /api/campaign/list — 5초 서버캐시·무PII·화이트리스트라 저비용).
  const p = (req.baseUrl || '') + (req.path || '');
  return p.startsWith('/api/index/')
      || (req.method === 'GET' && p === '/api/campaign/list');
}

// ★★ 실제 사용자 주소 — Railway 는 앞단 프록시를 여러 겹 거쳐 req.ip 가 프록시 주소(152.233.x)로
//   모인다(운영 로그 실측 2026-09-28: 모든 요청이 소수의 프록시 주소로 기록). 그래서 종전 "주소별
//   120" 은 사실상 **전 사용자 공용 통**이었다. Railway 는 사용자 주소를 X-Real-IP 로 준다(공식 문서).
//   형식이 주소가 아니면 req.ip 로 접는다. 끄는 스위치 RL_TRUST_X_REAL_IP=0.
function clientIp(req) {
  if (process.env.RL_TRUST_X_REAL_IP !== '0') {
    const v = String(req.headers['x-real-ip'] || '').split(',')[0].trim();
    if (/^[0-9a-fA-F:.]{3,45}$/.test(v)) return v;
  }
  return req.ip;
}

function _verify(token) {
  if (!token || !process.env.JWT_SECRET) return null;
  try { return jwt.verify(String(token), process.env.JWT_SECRET); } catch (_) { return null; }
}

/** 요청의 신원을 한 번만 판정해 req 에 기억한다. { kind, key, verified } */
function rateIdentity(req) {
  if (req._rlIdentity) return req._rlIdentity;
  let id = null;
  const auth = req.headers['authorization'] || '';
  const bearer = /^Bearer\s+(.+)$/i.exec(auth);
  const bearerPayload = bearer ? _verify(bearer[1]) : null;
  const reviewerPayload = _verify(req.headers['x-reviewer-token'])
    || (bearerPayload && bearerPayload.scope === 'reviewer_session' ? bearerPayload : null);
  // ★ 직원 통·주소 상한 면제는 **로그인 토큰만**(결정 201 · Codex P2) — 서명만 맞는 비로그인 토큰
  //   (추출 증명·리뷰어 홈 교환권·공고수정 토큰)은 아래 리뷰어/번호/주소 통으로 떨어진다.
  if (bearerPayload && isTrustedLoginToken(bearerPayload)) {
    // 서명된 고유 ID를 이름보다 먼저 쓴다 — 브랜드·광고주 이름은 겹칠 수 있다(같은 이름 = 같은 통 금지).
    const pl = bearerPayload;
    const who = pl.brand_id != null ? `b${pl.brand_id}`
      : pl.advertiser_id != null ? `a${pl.advertiser_id}:${pl.via || ''}:${pl.name || ''}`
      : (pl.id || pl.iu || pl.name || pl.username || '');
    if (who) id = { kind: 'staff', key: `s:${pl.role || ''}:${who}`, verified: true };
  }
  if (!id && reviewerPayload && reviewerPayload.scope === 'reviewer_session' && reviewerPayload.ownerReviewerId) {
    id = { kind: 'reviewer', key: `r:${reviewerPayload.ownerReviewerId}`, verified: true };
  }
  if (!id) {
    const raw = (req.query && req.query.phone8) || (req.body && typeof req.body === 'object' && req.body.phone8) || '';
    const p8 = String(raw || '').replace(/\D/g, '').slice(-8);
    id = p8.length === 8
      ? { kind: 'phone', key: `p:${clientIp(req)}:${p8}`, verified: false }
      : { kind: 'anon', key: `i:${clientIp(req)}`, verified: false };
  }
  req._rlIdentity = id;
  return id;
}

const identityLimiter = rateLimit({
  windowMs: RL_WINDOW_MS,
  max: (req) => {
    const k = rateIdentity(req).kind;
    return k === 'staff' ? RL_STAFF_MAX : (k === 'reviewer' || k === 'phone') ? RL_REVIEWER_MAX : RL_ANON_MAX;
  },
  keyGenerator: (req) => rateIdentity(req).key,
  message: RL_MESSAGE,
  standardHeaders: true,
  legacyHeaders: false,
  skip: _rlSkip,
});

const ipCeilingLimiter = rateLimit({
  windowMs: RL_WINDOW_MS,
  max: RL_IP_CEILING,
  keyGenerator: (req) => `ipc:${clientIp(req)}`,
  message: RL_MESSAGE,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => _rlSkip(req) || rateIdentity(req).verified,
});

/** 전역 제한 — 주소별 상한을 먼저 보고, 통과하면 사람별 통을 본다. */
function rateLimiter(req, res, next) {
  ipCeilingLimiter(req, res, (err) => {
    if (err) return next(err);
    identityLimiter(req, res, next);
  });
}

// ── 리뷰어 등록 제한 = "주소+번호" 통 + 넉넉한 주소 상한 (결정 448 L3 · 전역 제한 결정 188 과 같은 구조) ──
// ★ 종전엔 인터넷 주소 하나당 분당 10 한 통이었다 — 통신사 공유 주소에서 가입이 몰리면(모집 홍보 직후) 11명째부터
//   남이 「등록 요청이 너무 많습니다」로 막혔다. 같은 사람의 연타(가입 두 번 누르기)는 같은 번호라 「주소+번호」 통에 모이고,
//   서로 다른 사람은 서로의 통을 쓰지 않는다. 번호를 바꿔 가며 통을 늘리는 대량 가입은 주소 상한이 막는다(완화 금지).
const RL_REGISTER_PAIR_MAX = Number(process.env.RL_REGISTER_PAIR_MAX) || 10;       // 한 사람(주소+번호) 분당
const RL_REGISTER_IP_CEILING = Number(process.env.RL_REGISTER_IP_CEILING) || 60;   // 한 주소 분당(종전 10 의 6배)
const REGISTER_LIMIT_BODY = { ok: false, error: '등록 요청이 너무 많아요. 1분 뒤 다시 시도해 주세요.' };
function _registerPhone8(req) {
  const raw = req.body && typeof req.body === 'object' ? req.body.phone : '';
  const d = String(raw || '').replace(/\D/g, '');
  return d.length >= 8 ? d.slice(-8) : '';
}
const _registerIpCeiling = rateLimit({
  keyGenerator: (req) => `rgc:${clientIp(req)}`,   // 실제 사용자 주소(프록시 주소 공용 통 방지)
  windowMs: 60 * 1000,
  max: RL_REGISTER_IP_CEILING,
  message: REGISTER_LIMIT_BODY,
  standardHeaders: true,
  legacyHeaders: false,
});
const _registerPairBucket = rateLimit({
  keyGenerator: (req) => `rgp:${clientIp(req)}:${_registerPhone8(req) || 'none'}`,
  windowMs: 60 * 1000,
  max: RL_REGISTER_PAIR_MAX,
  message: REGISTER_LIMIT_BODY,
  standardHeaders: true,
  legacyHeaders: false,
});
function registerLimiter(req, res, next) {
  _registerIpCeiling(req, res, (err) => (err ? next(err) : _registerPairBucket(req, res, next)));
}

// ── 리뷰어 로그인 시도 제한 — 「빗나간 시도」만 센다 (결정 448 S1 ㉉ · 사용자 확정 2026-12-01) ──
// ★ 무엇을 막나: 번호를 바꿔 가며 찍어 보는 대량 시도(로그인 `/verify` · 같은 길인 공개 조회 `/lookup`).
//   전역 제한은 주소당 분당 600까지 통과시켰다(결정 188 — 공유 주소 보호를 위해 넉넉히 둔 값).
// ★ 어떻게 세나: 서버는 틀린 이름·번호도 HTTP 200(ok:false)로 답하므로, 서비스가 「이름·번호가 안 맞은」 결과에만
//   res.locals.loginMiss 를 달고 여기서 센다. 성공 로그인·입력 검사 거절·정지/탈퇴 안내·서버 오류는 세지 않는다(요청 뒤 되돌림).
//   → 통신사 공유 주소에서 평소 로그인하는 다른 리뷰어를 막지 않는다(결정 188 의 성질 유지).
// ★ 두 통: ① 주소별 실패 합계 30 / 10분(번호 돌려막기 차단) ② 주소+번호 실패 10 / 10분(한 번호 집중 시도).
//   번호만으로 센 통은 일부러 두지 않는다 — 번호를 아는 남이 그 사람의 로그인을 막는 길이 된다.
// ★ 완화 금지 · fail-open: 저장소·열쇠 계산이 오류를 내면 제한 없이 통과한다(로그인이 제한기 고장으로 막히면 안 된다).
const RL_LOGIN_WINDOW_MS = Number(process.env.RL_LOGIN_FAIL_WINDOW_MS) || 10 * 60 * 1000;
const RL_LOGIN_FAIL_IP_MAX = Number(process.env.RL_LOGIN_FAIL_IP_MAX) || 30;
const RL_LOGIN_FAIL_PAIR_MAX = Number(process.env.RL_LOGIN_FAIL_PAIR_MAX) || 10;
const LOGIN_LIMIT_MESSAGE = '로그인 시도가 너무 많아요. 10분 뒤 다시 시도해 주세요.';
const LOGIN_LIMITS = {
  ipFailMax: RL_LOGIN_FAIL_IP_MAX, pairFailMax: RL_LOGIN_FAIL_PAIR_MAX, windowMs: RL_LOGIN_WINDOW_MS,
  registerPairMax: RL_REGISTER_PAIR_MAX, registerIpCeiling: RL_REGISTER_IP_CEILING,
};
function _loginPhone8(req) {
  const raw = (req.query && req.query.phone8) || '';
  const d = String(raw).replace(/\D/g, '');
  return d.length === 8 ? d : '';
}
const _loginWasNotMiss = (req, res) => !(res.locals && res.locals.loginMiss);
/** 제한기가 오류를 내면 건너뛴다(fail-open). 막을 때는 제한기가 직접 429 를 보내고 next 를 부르지 않는다. */
function _failOpen(limiter) {
  return (req, res, next) => {
    let done = false;
    const go = (err) => {
      if (done) return; done = true;
      if (err) console.error('[loginGuard] 제한기 오류 — 제한 없이 통과:', err && err.message);
      next();
    };
    try { limiter(req, res, go); } catch (e) { go(e); }
  };
}
function createLoginAttemptGuard({ ipStore, pairStore } = {}) {
  const common = {
    windowMs: RL_LOGIN_WINDOW_MS,
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,           // 아래 requestWasSuccessful 이 true(= 빗나가지 않음)면 요청 뒤 되돌린다
    requestWasSuccessful: _loginWasNotMiss,
    passOnStoreError: true,
    handler: (req, res) => res.status(429).json({ ok: false, code: 'LOGIN_RATE_LIMITED', error: LOGIN_LIMIT_MESSAGE }),
  };
  const ip = rateLimit({
    ...common, ...(ipStore ? { store: ipStore } : {}),
    max: RL_LOGIN_FAIL_IP_MAX,
    keyGenerator: (req) => `lf:${clientIp(req)}`,
  });
  const pair = rateLimit({
    ...common, ...(pairStore ? { store: pairStore } : {}),
    max: RL_LOGIN_FAIL_PAIR_MAX,
    keyGenerator: (req) => `lfp:${clientIp(req)}:${_loginPhone8(req)}`,
    skip: (req) => !_loginPhone8(req),      // 8자리가 아니면 입력 검사에서 끝난다 — 통을 만들지 않는다
  });
  const a = _failOpen(ip), b = _failOpen(pair);
  return function loginAttemptGuard(req, res, next) { a(req, res, () => b(req, res, next)); };
}
const loginAttemptGuard = createLoginAttemptGuard();

// ── 인트라넷 SSO 로그인(무인증 자격 프록시) 전용 — 리뷰서버가 인트라넷 대상
//    크리덴셜 스터핑 오라클/프록시가 되는 것 방지(전역 120/분 대비 강한 10/분).
const intranetLoginLimiter = rateLimit({
  keyGenerator: (req) => clientIp(req),   // 실제 사용자 주소(프록시 주소 공용 통 방지)
  windowMs: 60 * 1000,
  max: 10,
  message: { success: false, error: '로그인 시도가 너무 많습니다. 잠시 후 다시 시도하세요.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// ── 이미지 API 전용 rate limiter (Gemini/Drive 비용 보호) ──
// 관리자 로그인 시 skip, 비로그인은 분당 10회 제한
const imageApiLimiter = rateLimit({
  keyGenerator: (req) => clientIp(req),   // 실제 사용자 주소(프록시 주소 공용 통 방지)
  windowMs: 60 * 1000,  // 1분
  max: 10,              // 분당 10회 (비로그인 사용자)
  message: { ok: false, error: '이미지 분석 요청이 너무 많습니다. 잠시 후 다시 시도하세요.' },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => {
    // JWT 토큰이 있고 유효하면 rate limit 건너뛰기
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return false;
    try {
      // 로그인 세션 토큰만 면제 — 무인증으로 받는 추출 증명·리뷰어 세션으로 제한을 풀지 못하게(결정 201).
      return isTrustedLoginToken(jwt.verify(token, process.env.JWT_SECRET)); // 인증된 관리자 → 제한 없음
    } catch (_) {
      return false; // 토큰 무효 → 제한 적용
    }
  },
});

// ── 구매 캡처 업로드 전용 ──────────────────────────────────────────────────────
// ★★ AI 분석(image-extract)과 **버킷을 나눈다**: 둘이 같은 통(분당 10)을 쓰면 카드 5장짜리
//   다건 제출이 "추출 5 + 업로드 5 = 정확히 10"이라 재시도 한 번에 429 로 밀리고,
//   그때 **유실되는 것은 정산 증빙(구매 캡처)** 이다. 업로드는 AI 콜이 아니라 Drive 저장이라
//   비용 성격도 다르다. 무제한이 아니라 통만 분리한다(남용 방어 유지).
const imageUploadLimiter = rateLimit({
  keyGenerator: (req) => clientIp(req),   // 실제 사용자 주소(프록시 주소 공용 통 방지)
  windowMs: 60 * 1000,  // 1분
  max: 30,              // 분당 30회 (비로그인 리뷰어 — 다건 제출 + 재시도 여유)
  message: { ok: false, error: '이미지 업로드 요청이 너무 많습니다. 잠시 후 다시 시도하세요.' },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return false;
    try { return isTrustedLoginToken(jwt.verify(token, process.env.JWT_SECRET)); } catch (_) { return false; }
  },
});

// ── 리뷰 캡처 1차 필터(review-precheck) · 리뷰 캡처 업로드(review-upload) 전용 (결정 406) ─────────
// ★★ 종전엔 둘 다 imageApiLimiter(인터넷 주소별 분당 10 한 통)였다. 사진을 한 장씩 4장 넣으면 1차 필터만
//   1+2+3+4 = 10번이라 [제출하기]의 업로드가 429 로 막혔고, 통신사 공유 주소의 **다른 리뷰어**도 같이 막혔다
//   (점검 2026-11-24 H2). 구매 캡처가 #1012 에서 겪고 imageUploadLimiter 로 통을 나눈 것과 같은 사고다.
// ★ 고침 = 통을 나누고, 서버가 서명을 검증한 리뷰어 세션이면 **리뷰어별**로 센다(결정 188 과 같은 규칙):
//   ① 1차 필터 = `rp:` 통(분당 10 — 종전 값) · ② 업로드 = `ru:` 통(분당 30 — imageUploadLimiter 와 같은 값)
//   ③ 열쇠 = 검증된 리뷰어 세션(verifyReviewerSession — issuer·audience·scope 까지) → 리뷰어 번호 / 그 외 → 주소
//      (★ phone8 등 요청 본문의 값은 쓰지 않는다 — 위조 가능한 값으로 통을 늘리지 못하게)
// ★★ 남용 방어는 줄이지 않는다(완화 금지): 검증 안 된 요청은 종전처럼 주소별 10(1차 필터 = AI 콜)이고,
//   검증된 리뷰어 요청도 주소별 상한 `RL_REVIEW_IMAGE_IP_CEILING`(분당 120, 두 길 합산)을 함께 받는다 —
//   리뷰어 세션은 비밀번호 없이(이름+번호) 발급되므로(결정 201) 세션을 여럿 만들어 AI 콜을 늘리는 것을 이 상한이 막는다.
//   로그인 직원 토큰만 면제(isTrustedLoginToken — 종전 imageApiLimiter 와 같은 함수).
const { verifyReviewerSession } = require('../services/reviewerSession.service');
const RL_REVIEW_PRECHECK_MAX = Number(process.env.RL_REVIEW_PRECHECK_MAX) || 10;
const RL_REVIEW_UPLOAD_MAX = Number(process.env.RL_REVIEW_UPLOAD_MAX) || 30;
const RL_REVIEW_IMAGE_IP_CEILING = Number(process.env.RL_REVIEW_IMAGE_IP_CEILING) || 120;
function _trustedLoginSkip(req) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) return false;
  try { return isTrustedLoginToken(jwt.verify(token, process.env.JWT_SECRET)); } catch (_) { return false; }
}
/** 리뷰 사진 두 길의 신원 — 검증된 리뷰어 세션이면 { verified:true, key:'r:<번호>' }, 아니면 주소. 요청당 한 번. */
function reviewImageIdentity(req) {
  if (req._rlReviewImageId) return req._rlReviewImageId;
  let id = null;
  const t = req.headers['x-reviewer-token'];
  if (t && process.env.JWT_SECRET) {
    try {
      const p = verifyReviewerSession(t);
      if (p && p.ownerReviewerId) id = { verified: true, key: `r:${p.ownerReviewerId}` };
    } catch (_) { id = null; }   // 위조·만료 토큰 = 신원 없음(주소로 센다)
  }
  if (!id) id = { verified: false, key: `i:${clientIp(req)}` };
  req._rlReviewImageId = id;
  return id;
}
const reviewImageIpCeiling = rateLimit({
  keyGenerator: (req) => `rc:${clientIp(req)}`,
  windowMs: 60 * 1000,
  max: RL_REVIEW_IMAGE_IP_CEILING,
  message: { ok: false, error: '사진 확인 요청이 잠시 많았어요. 1분 뒤 다시 눌러 주세요.' },
  standardHeaders: true,
  legacyHeaders: false,
  // 검증 안 된 요청은 아래 통 자체가 주소별이라 여기서 또 세지 않는다.
  skip: (req) => _trustedLoginSkip(req) || !reviewImageIdentity(req).verified,
});
const _reviewPrecheckBucket = rateLimit({
  keyGenerator: (req) => `rp:${reviewImageIdentity(req).key}`,
  windowMs: 60 * 1000,
  max: RL_REVIEW_PRECHECK_MAX,
  message: { ok: false, error: '사진 확인 요청이 잠시 많았어요. 1분 뒤 다시 눌러 주세요.' },
  standardHeaders: true,
  legacyHeaders: false,
  skip: _trustedLoginSkip,
});
const _reviewUploadBucket = rateLimit({
  keyGenerator: (req) => `ru:${reviewImageIdentity(req).key}`,
  windowMs: 60 * 1000,
  max: RL_REVIEW_UPLOAD_MAX,
  message: { ok: false, error: '사진 올리기 요청이 잠시 많았어요. 1분 뒤 [제출하기]를 다시 눌러 주세요.' },
  standardHeaders: true,
  legacyHeaders: false,
  skip: _trustedLoginSkip,
});
function _chain(first, second) {
  return (req, res, next) => first(req, res, (err) => (err ? next(err) : second(req, res, next)));
}
/** 리뷰 캡처 1차 필터 — 주소 상한(검증 리뷰어만) → 리뷰어별/주소별 분당 10. */
const reviewPrecheckLimiter = _chain(reviewImageIpCeiling, _reviewPrecheckBucket);
/** 리뷰 캡처 업로드 — 주소 상한(검증 리뷰어만) → 리뷰어별/주소별 분당 30. 1차 필터와 통이 다르다. */
const reviewUploadLimiter = _chain(reviewImageIpCeiling, _reviewUploadBucket);

// ── 광고주 접속 링크 교환(무인증 공개 경로) 전용 — 토큰 브루트포스 완화. IP당 분당 30회. ──
const advertiserLinkLimiter = rateLimit({
  keyGenerator: (req) => clientIp(req),   // 실제 사용자 주소(프록시 주소 공용 통 방지)
  windowMs: 60 * 1000,
  max: 30,
  message: { success: false, error: '요청이 너무 잦습니다. 잠시 후 다시 시도하세요.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// ── 리뷰어 공고수정 토큰 발급(무인증 공개 경로) 전용 — 허용명단 phone8 브루트포스 완화.
//    발급 자체가 verifyReviewer(이름+phone8) + active 명단 이중 게이트지만, 오라클/스터핑 억제. ──
const campaignTokenLimiter = rateLimit({
  keyGenerator: (req) => clientIp(req),   // 실제 사용자 주소(프록시 주소 공용 통 방지)
  windowMs: 60 * 1000,
  max: 20,
  message: { ok: false, error: '요청이 너무 잦습니다. 잠시 후 다시 시도하세요.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// ── 공고 상품 카드 「쇼핑몰에서 가져오기」 AI 판독(결정 277) — 로그인 직원 전용이라 imageApiLimiter(로그인 면제)는 소용없다.
//    한 번에 최대 4만 자를 Gemini 로 보내므로 **사람별** 분당 12회(직원이 한 상품씩 누르는 속도로는 닿지 않는다). ──
const _staffKey = (req) => String((req.admin && (req.admin.id ?? req.admin.username ?? req.admin.name)) ?? '').trim();
const productPageLimiter = rateLimit({
  keyGenerator: (req) => (_staffKey(req) ? 'u:' + _staffKey(req) : 'ip:' + clientIp(req)),   // 사람별(로그인 직원) · 없으면 실제 주소
  windowMs: 60 * 1000,
  max: 12,
  message: { ok: false, error: '가져오기를 너무 자주 눌렀습니다. 1분 뒤 다시 시도해 주세요.' },
  standardHeaders: true,
  legacyHeaders: false,
});

module.exports = { rateLimiter, rateIdentity, clientIp, identityLimiter, ipCeilingLimiter, registerLimiter, loginAttemptGuard, createLoginAttemptGuard, LOGIN_LIMITS, LOGIN_LIMIT_MESSAGE, imageApiLimiter, imageUploadLimiter, reviewPrecheckLimiter, reviewUploadLimiter, reviewImageIdentity, intranetLoginLimiter, advertiserLinkLimiter, campaignTokenLimiter, productPageLimiter };
