/**
 * ═══════════════════════════════════════════════════════════
 * 리뷰웹시스템 — API 통신 모듈 (GAS → Node.js 이관용)
 * 
 * 이 파일은 기존 gasGet()/gasPost() 함수를 교체합니다.
 * 원본 함수 이름은 유지하되, 내부적으로 Node.js Express API를 호출합니다.
 * 
 * 사용법:
 *   1. 각 HTML 파일의 <script> 태그 앞에 이 파일을 삽입합니다:
 *      <script src="api.js"></script>
 *   2. 기존 gasGet({ action: "searchAll", query: "..." }) 호출은
 *      자동으로 GET /api/search?query=... 로 변환됩니다.
 *   3. 기존 gasPost({ action: "uploadReviewImage", ... }) 호출은
 *      자동으로 POST /api/image/review-upload 로 변환됩니다.
 * 
 * 핵심 원칙:
 *   - 함수 이름 변경 금지 (gasGet, gasPost 유지)
 *   - GAS 응답 키 변경 금지 (error, success, results, ok 유지)
 *   - tab_key 구분자 변경 금지 ("||" 유지)
 * ═══════════════════════════════════════════════════════════
 */

// ═══════════════════════════════════════════════════════════
// API 기본 URL 설정
// 개발: http://localhost:3000
// 프로덕션: Railway URL (예: https://review-system.up.railway.app)
// ═══════════════════════════════════════════════════════════
const API_BASE_URL = (function() {
  // 프로덕션 URL이 설정되어 있으면 사용
  if (typeof window !== 'undefined' && window.REVIEW_API_URL) {
    return window.REVIEW_API_URL;
  }
  // 현재 페이지가 localhost이면 개발 서버
  if (typeof window !== 'undefined' && window.location.hostname === 'localhost') {
    return 'http://localhost:3000';
  }
  // 테스트 프론트는 테스트 API에만 연결한다. 본서버 API를 호출하면 CORS로 차단되고
  // 테스트 데이터와 실제 운영 데이터가 섞일 수 있다.
  if (typeof window !== 'undefined' && window.location.hostname === 'test-review-wdb-web-production.up.railway.app') {
    return 'https://test-review-wdb-production.up.railway.app';
  }
  // Railway PR 테섭은 프론트·API가 같은 PR 번호로 함께 생성된다.
  // PR 프론트가 본섭 API를 보지 않도록 번호를 보존해 테스트 API로 연결한다.
  if (typeof window !== 'undefined') {
    const pr = window.location.hostname.match(/^test-review-wdb-web-review-web-system-pr-(\d+)\.up\.railway\.app$/);
    if (pr) return 'https://test-review-wdb-review-web-system-pr-' + pr[1] + '.up.railway.app';
  }
  // ★ Railway 프로덕션 URL
  return 'https://sublime-magic-production-790b.up.railway.app';
})();

// ═══════════════════════════════════════════════════════════
// GAS action 문자열 → Node.js 엔드포인트 매핑
// ═══════════════════════════════════════════════════════════
const _ACTION_MAP = {
  // 검색/인덱스 (Section 5)
  'searchAll':              { method: 'GET',  path: '/api/search' },

  // 옵션(Option) 기능
  'getReviewerOptions':{ method: 'GET', path: '/api/tab/reviewer-options' },
  'getProviderInfo':   { method: 'GET',  path: '/api/tab/provider-info' },
  'setCompanyBusinessNo':{ method: 'POST', path: '/api/tab/company-business-no' },

  // 리뷰어 관리 (Section 7)
  'registerReviewer':   { method: 'POST', path: '/api/reviewer/register' },
  'verifyReviewer':     { method: 'GET',  path: '/api/reviewer/verify' },
  'lookupPhone':        { method: 'GET',  path: '/api/reviewer/lookup' },
  'getReviewerProfile': { method: 'POST', path: '/api/reviewer/profile', remap: 'get' },
  'saveSubAccounts':    { method: 'POST', path: '/api/reviewer/profile', remap: 'saveSubAccounts' },
  'saveIncomeInfo':     { method: 'POST', path: '/api/reviewer/profile', remap: 'saveIncomeInfo' },
  'saveBankInfo':       { method: 'POST', path: '/api/reviewer/profile', remap: 'saveBankInfo' },
  'saveAddress':        { method: 'POST', path: '/api/reviewer/profile', remap: 'saveAddress' },
  'saveKakaoId':        { method: 'POST', path: '/api/reviewer/profile', remap: 'saveKakaoId' },
  'identityPrecheck':   { method: 'POST', path: '/api/reviewer/identity-precheck' },

  // 리뷰어 소식·공지
  'reviewerNotices':      { method: 'GET',  path: '/api/reviewer/notices' },        // 공개
  'reviewerNoticesAll':   { method: 'GET',  path: '/api/reviewer/notices/all' },    // 관리자
  'reviewerNoticeSave':   { method: 'POST', path: '/api/reviewer/notices/save' },   // 관리자
  'reviewerNoticeDelete': { method: 'POST', path: '/api/reviewer/notices/delete' }, // 관리자

  // 관리자 인증 (Section 8)
  'adminLogin':         { method: 'POST', path: '/api/admin/login' },
  'adminLoginV2':       { method: 'POST', path: '/api/admin/login' },
  'adminMyNickname':    { method: 'GET',  path: '/api/admin/my-nickname' },
  'adminSaveNickname':  { method: 'POST', path: '/api/admin/my-nickname' },
  
  // 영업담당자 (Staff)
  'staffLogin':         { method: 'POST', path: '/api/admin/staff-login' },

  // 단축URL / 메모 (Section 10)
  'resolveShort': { method: 'GET',  path: '/api/short/resolve' },

  // 제출 (Section 12)
  'submitReview':       { method: 'POST', path: '/api/submit/review' },
  'submitOrderForm':    { method: 'POST', path: '/api/submit/order' },
  'findSlot':           { method: 'POST', path: '/api/submit/find-slot' },

  // 블랙리스트
  'blacklist':      { method: 'POST', path: '/api/blacklist' },

  // 리뷰어 비정상 로그 (한글 자연어, migration 062 — 중요알림 카드/리뷰웹시스템[3버전] 로그 창)
  'reviewerLogsList':   { method: 'GET',  path: '/api/trackb/reviewer-logs' },
  'reviewerLogResolve': { method: 'POST', path: '/api/trackb/reviewer-logs/resolve' },
  'reviewerLogCancelOrder': { method: 'POST', path: '/api/trackb/reviewer-logs/cancel-order' },

  // 이미지 (Gemini AI + Drive)
  'extractOrderImage':   { method: 'POST', path: '/api/image/image-extract' },
  'uploadOrderImage':    { method: 'POST', path: '/api/image/image-upload' },
  'verifyAddressMatch':  { method: 'POST', path: '/api/image/verify-address' },
  'uploadReviewImage':   { method: 'POST', path: '/api/image/review-upload' },

  // 리뷰 이미지 수정요청 (리뷰어 → 관리자 승인)
  'reviewEditMyFiles':    { method: 'GET',  path: '/api/review-edit/my-files' },
  'reviewEditRequest':    { method: 'POST', path: '/api/review-edit/request' },
  'reviewEditMyRequests': { method: 'GET',  path: '/api/review-edit/my-requests' },
  'reviewEditCancel':     { method: 'POST', path: '/api/review-edit/cancel' },

  // (시트 시절 큐·빌드 도구 매핑 syncQueue*·orderMirrorStatus·orderReconcile·queueDrain·buildHistory·smartBuild*·
  //  buildIndexSmart·buildIndexByCampaign·releaseBuildLock·진단 campaignList 는 2026-10-22 제거 — 결정 273. 호출하는 화면 0.)

  // ★ 모집공고(캠페인) 시스템
  'campaignList':          { method: 'GET',  path: '/api/campaign/list' },
  'campaignAdminList':     { method: 'GET',  path: '/api/campaign/admin/list' },
  'campaignAdminCreate':   { method: 'POST', path: '/api/campaign/admin/create' },

  // ★ 작업 오더(work_orders) 시스템 — 동적 /:id 미지원이라 전부 평면경로 + body/query id
  'orderGuideImage':       { method: 'POST', path: '/api/order/guide-image' },
  'orderAdminUpdate':      { method: 'PUT',  path: '/api/order/admin/update' },
  'productPreview':        { method: 'POST', path: '/api/product/preview' },

  // ★ C/S 문의창구 — 리뷰어 (토큰 없음, phone8 기반)
  'csReviewerCampaigns':   { method: 'GET',  path: '/api/reviewer/cs/campaigns' },
  'csReviewerThreads':     { method: 'GET',  path: '/api/reviewer/cs/threads' },
  'csReviewerUnread':      { method: 'GET',  path: '/api/reviewer/cs/unread' },
  'csReviewerMessages':    { method: 'GET',  path: '/api/reviewer/cs/messages' },
  'csReviewerSend':        { method: 'POST', path: '/api/reviewer/cs/message' },
  'csReviewerUpload':      { method: 'POST', path: '/api/reviewer/cs/upload' },

  // ★ C/S 문의창구 — 관리자 (JWT + admin/master)
  'csAdminThreads':        { method: 'GET',  path: '/api/cs/threads' },
  'csAdminUnread':         { method: 'GET',  path: '/api/cs/unread-count' },
  'csAdminMessages':       { method: 'GET',  path: '/api/cs/messages' },
  'csAdminOrderContext':   { method: 'GET',  path: '/api/cs/order-context' },
  'csAdminReply':          { method: 'POST', path: '/api/cs/reply' },
  'csAdminUpload':         { method: 'POST', path: '/api/cs/upload' },
  'csAdminStatus':         { method: 'POST', path: '/api/cs/status' },
  'csAdminSaveMemo':       { method: 'POST', path: '/api/cs/memo' },

};

// ═══════════════════════════════════════════════════════════
// JWT 토큰 관리
// ═══════════════════════════════════════════════════════════
const _REVIEWER_AUTH_STORAGE_KEY = 'rapp_reviewer_auth';

/**
 * 현재 탭의 리뷰어 세션 저장소를 고른다.
 * 관리자 `홈 열기` 세션은 다른 탭의 실제 리뷰어 로그인을 덮지 않도록 sessionStorage에만 둔다.
 * 탭 세션이 하나라도 있으면(만료·손상 포함) 그것이 이 탭의 권위다. 잘못된 탭 세션을
 * localStorage의 다른 리뷰어로 폴백시키면 본계정과 타계정 소유자가 섞인다.
 */
function _getReviewerSessionStore() {
  try {
    if (sessionStorage.getItem(_REVIEWER_AUTH_STORAGE_KEY) !== null) return sessionStorage;
  } catch (_) { /* sessionStorage를 쓸 수 없는 브라우저는 일반 로그인 저장소를 사용한다 */ }
  try { return localStorage; } catch (_) { return null; }
}

/** 캠페인·구매양식·인증 헤더가 함께 쓰는 단일 리뷰어 세션 판독기. */
function _getReviewerSession() {
  try {
    const store = _getReviewerSessionStore();
    const raw = store && store.getItem(_REVIEWER_AUTH_STORAGE_KEY);
    if (!raw) return null;
    const reviewer = JSON.parse(raw);
    if (!reviewer || !reviewer.reviewerToken) return null;
    if (reviewer.expAt) {
      const expAt = Number(reviewer.expAt);
      if (!Number.isFinite(expAt) || Date.now() > expAt) return null;
    }
    return reviewer;
  } catch (_) { return null; }
}

/** 로그아웃은 현재 탭에서 실제로 선택된 저장소만 지운다. */
function _clearReviewerSession() {
  try {
    if (sessionStorage.getItem(_REVIEWER_AUTH_STORAGE_KEY) !== null) {
      // 빈 탭 값을 남겨 이 탭이 localStorage의 다른 리뷰어로 즉시 폴백하지 않게 한다.
      sessionStorage.setItem(_REVIEWER_AUTH_STORAGE_KEY, '');
      return;
    }
  } catch (_) { /* sessionStorage를 쓸 수 없으면 일반 로그인 저장소만 정리한다 */ }
  try { localStorage.removeItem(_REVIEWER_AUTH_STORAGE_KEY); } catch (_) {}
}

/** 명시적인 일반 로그인으로 전환하기 전에 탭 한정 관리자 홈 신원을 함께 끝낸다. */
function _prepareReviewerLocalSession() {
  try {
    sessionStorage.removeItem(_REVIEWER_AUTH_STORAGE_KEY);
    sessionStorage.removeItem('iad_reviewer_home_session');
  } catch (_) { /* 일반 로그인 저장은 localStorage에서 계속 진행한다 */ }
}

function _getAuthHeaders() {
  const token = sessionStorage.getItem('admin_token');
  const headers = token ? { 'Authorization': 'Bearer ' + token } : {};
  const reviewer = _getReviewerSession();
  if (reviewer) headers['X-Reviewer-Token'] = reviewer.reviewerToken;
  return headers;
}

/**
 * 라우트 경로 재기준 — 같은 화면 모듈을 다른 네임스페이스로 재사용하기 위한 최소 장치.
 *
 * 리뷰웹시스템[3버전](workdesk.html)는 인트라넷 SSO 토큰(`via:'intranet'`)을 쓰는데,
 * authMiddleware 가 그 토큰을 **`/api/trackb/*` 로만 격리**하므로 `/api/cs/*` 에는
 * 도달 자체가 불가능하다. 그래서 서버에 같은 모양의 프록시(`/api/trackb/cs/*`)를 두고
 * 프론트는 **베이스 문자열만** 갈아끼운다 — C/S 화면 코드는 한 벌 그대로다.
 *
 * ★ 전역을 설정한 페이지에서만 동작한다 — admin.html 은 설정하지 않으므로 동작 불변.
 */
function _resolveApiPath(p) {
  const base = (typeof window !== 'undefined') && window.CS_API_BASE;
  return (base && p.indexOf('/api/cs/') === 0) ? base + p.slice('/api/cs'.length) : p;
}

/**
 * 직원(관리자·AE) 1:1문의 보내기 키 — 결정 362(결정 361 의 직원 쪽).
 *
 * 쓴 글 하나마다 키(clientMsgId)를 만들어, 같은 글을 다시 보낼 때마다 같은 키를 싣는다.
 * 응답만 못 받은(시간 초과·끊김) 첫 전송이 서버에 이미 저장됐으면 서버가 같은 키를 알아보고 새로 저장하지 않는다.
 *   - 키는 「로그인 계정 + 화면이 넘긴 초안(방·글·사진 …)」이 같을 때만 다시 쓴다 — 고치면 새 키
 *     (고친 글이 「이미 저장됨」으로 조용히 버려지지 않게 · 결정 262 와 같은 원칙).
 *   - 성공이 확인되면 settle(key) 로 버린다(그다음 같은 글을 또 보내는 건 의도한 새 메시지).
 *   - 서버가 409 cs_client_msg_conflict 를 주면 settle(key) — 다음 [보내기]는 새 키(막다른 길 방지).
 * 대화창마다 하나씩 만든다: `const k = createCsStaffDraftKey(); k.keyFor([...]); k.settle(key)`.
 * 키 모양 = 서버 규칙 `^[A-Za-z0-9_-]{16,100}$`(utils/csClientMsgId) — crypto 가 없는 브라우저에서도 생긴다.
 */
function _csNewClientMsgKey() {
  try { if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID(); } catch (_) {}
  let hex = '';
  try {
    if (typeof crypto !== 'undefined' && crypto && typeof crypto.getRandomValues === 'function') {
      const a = new Uint8Array(16); crypto.getRandomValues(a);
      hex = Array.prototype.map.call(a, b => ('0' + b.toString(16)).slice(-2)).join('');
    }
  } catch (_) { hex = ''; }
  if (!hex) for (let i = 0; i < 4; i++) hex += Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0');
  return 'scs-' + Date.now().toString(36) + '-' + hex;
}
/** 로그인 계정 구분값(토큰 본문의 id·username·name) — 다른 계정으로 바뀌면 같은 글이라도 새 키. 읽지 못하면 ''. */
function _csStaffAccountFp() {
  try {
    const t = sessionStorage.getItem('admin_token') || '';
    const part = t.split('.')[1];
    if (!part) return '';
    const bin = atob(part.replace(/-/g, '+').replace(/_/g, '/'));   // base64url + UTF-8(한글 이름) — workdesk parseJwt 와 같은 방식
    const p = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0))));
    return [p.id, p.username, p.name].map(v => (v == null ? '' : String(v))).join('|');
  } catch (_) { return ''; }
}
function createCsStaffDraftKey() {
  let cur = null;   // { fp, key }
  return {
    keyFor(parts) {
      const fp = JSON.stringify([_csStaffAccountFp()].concat(parts || []));
      if (!cur || cur.fp !== fp) cur = { fp, key: _csNewClientMsgKey() };
      return cur.key;
    },
    settle(key) { if (cur && cur.key === key) cur = null; },
  };
}

// ═══════════════════════════════════════════════════════════
// gasGet — GAS doGet 대체 (GET 요청)
// 기존 호출: gasGet({ action: "searchAll", query: "홍길동" })
// 변환 후:   GET /api/search?query=홍길동
// ═══════════════════════════════════════════════════════════
async function gasGet(params, timeout) {
  const action = params.action || '';
  const route = _ACTION_MAP[action];

  if (!route) {
    console.warn('[gasGet] 매핑 없는 action:', action);
    return { error: '알 수 없는 action: ' + action };
  }

  // action 필드 제거 후 나머지 파라미터 분리
  const { action: _, ...queryParams } = params;
  const actualMethod = route.method || 'GET';
  const timeoutMs = timeout || 30000;

  let url, fetchOpts;

  if (actualMethod === 'POST' || actualMethod === 'DELETE' || actualMethod === 'PUT' || actualMethod === 'PATCH') {
    // ★ POST/DELETE/PUT/PATCH 매핑된 action은 body로 전송
    // ★ remap이 있으면 백엔드가 기대하는 action 필드를 복원 (멀티-액션 라우트용)
    if (route.remap) queryParams.action = route.remap;
    url = API_BASE_URL + _resolveApiPath(route.path);
    fetchOpts = {
      method: actualMethod,
      headers: { 'Content-Type': 'application/json', ..._getAuthHeaders() },
      body: JSON.stringify(queryParams),
    };
  } else {
    // GET 매핑은 쿼리스트링으로
    const qs = new URLSearchParams();
    Object.entries(queryParams).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') qs.set(k, v);
    });
    url = API_BASE_URL + _resolveApiPath(route.path) + (qs.toString() ? '?' + qs.toString() : '');
    fetchOpts = {
      method: 'GET',
      headers: { ..._getAuthHeaders() },
    };
  }

  let res = null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    fetchOpts.signal = controller.signal;

    res = await fetch(url, fetchOpts);
    const json = await res.json();
    return json;
  } catch (err) {
    // ★ 결정 359: 서버에 닿지 못했거나(끊김·시간 초과) 응답을 읽지 못한 실패에는 ok:false 를 함께 싣는다.
    //   `ok === false` 로만 실패를 보던 화면(1:1문의 전송·문의함·수정요청 등)이 {error} 만 받고 성공으로 접었다.
    //   가산 필드 — 기존 error 키는 그대로(res.error 검사 소비처 무변경). 문구는 리뷰어가 읽는 쉬운 한국어.
    if (err.name === 'AbortError') {
      return { ok: false, networkError: true, timeout: true, error: '요청 시간이 초과되었습니다.' };
    }
    console.error('[gasGet] 오류:', action, err.message);
    if (res) {
      return { ok: false, badResponse: true, httpStatus: res.status, error: res.status === 413
        ? '보내는 내용이 너무 커요. 사진 크기를 줄여 다시 시도해 주세요.'
        : '서버에 일시적인 문제가 있어요. 잠시 후 다시 시도해 주세요.' };
    }
    return { ok: false, networkError: true, error: '인터넷 연결이 불안정해요. 잠시 후 다시 시도해 주세요.' };
  } finally {
    clearTimeout(timer);
  }
}

// ═══════════════════════════════════════════════════════════
// gasPost — GAS doPost 대체 (POST 요청)
// 기존 호출: gasPost({ action: "uploadReviewImage", sheetId: "...", tabName: "..." })
// 변환 후:   POST /api/image/review-upload { sheetId, tabName, ... }
// ═══════════════════════════════════════════════════════════
async function gasPost(body, timeout) {
  const action = body.action || '';
  const route = _ACTION_MAP[action];

  if (!route) {
    console.warn('[gasPost] 매핑 없는 action:', action);
    return { error: '알 수 없는 action: ' + action };
  }

  // action 필드 제거 (서버에서는 라우트로 구분)
  const { action: _, ...payload } = body;

  // ★ remap이 있으면 백엔드가 기대하는 action 필드를 복원 (멀티-액션 라우트용)
  if (route.remap) {
    payload.action = route.remap;
  }

  const url = API_BASE_URL + _resolveApiPath(route.path);
  const timeoutMs = timeout || 60000;

  let res = null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ..._getAuthHeaders(),
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const json = await res.json();

    // ★ 로그인 성공 시 JWT 토큰 자동 저장
    if ((action === 'adminLoginV2' || action === 'adminLogin' || action === 'staffLogin') && json.success && json.token) {
      sessionStorage.setItem('admin_token', json.token);
    }

    return json;
  } catch (err) {
    if (err.name === 'AbortError') {
      const isUpload = action.toLowerCase().includes('upload') || action.toLowerCase().includes('image');
      const msg = isUpload
        ? '이미지 업로드 시간이 초과되었습니다. 네트워크 상태를 확인하고 이미지 수를 줄여 다시 시도해주세요.'
        : '요청 시간이 초과되었습니다.';
      return { ok: false, networkError: true, timeout: true, error: msg };
    }
    console.error('[gasPost] 오류:', action, err.message);
    // ★ 결정 359 — gasGet 과 같은 규칙(가산 ok:false · 쉬운 한국어). 응답은 왔는데 읽지 못함 = badResponse.
    if (res) {
      return { ok: false, badResponse: true, httpStatus: res.status, error: res.status === 413
        ? '보내는 내용이 너무 커요. 사진 크기를 줄여 다시 시도해 주세요.'
        : '서버에 일시적인 문제가 있어요. 잠시 후 다시 시도해 주세요.' };
    }
    return { ok: false, networkError: true, error: '인터넷 연결이 불안정해요. 잠시 후 다시 시도해 주세요.' };
  } finally {
    clearTimeout(timer);
  }
}

// ═══════════════════════════════════════════════════════════
// 업로드 진행률 UI + XHR 기반 업로드 (이미지 업로드 전용)
// ═══════════════════════════════════════════════════════════

/** 업로드 진행률 오버레이 (싱글톤) */
const _uploadProgress = {
  _el: null,
  _bar: null,
  _text: null,
  _pct: null,

  _ensure() {
    if (this._el) return;
    const overlay = document.createElement('div');
    overlay.id = '_apiUploadProgress';
    overlay.style.cssText = 'display:none;position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,.45);z-index:99999;align-items:center;justify-content:center;';
    overlay.innerHTML = `
      <div style="background:#fff;border-radius:16px;padding:28px 32px;min-width:280px;max-width:340px;text-align:center;box-shadow:0 8px 32px rgba(0,0,0,.2)">
        <div style="font-size:14px;font-weight:600;color:#334155;margin-bottom:14px" id="_upText">이미지 업로드 중...</div>
        <div style="background:#e2e8f0;border-radius:8px;height:10px;overflow:hidden;margin-bottom:8px">
          <div id="_upBar" style="height:100%;width:0%;background:linear-gradient(90deg,#6366f1,#8b5cf6);border-radius:8px;transition:width .3s ease"></div>
        </div>
        <div id="_upPct" style="font-size:12px;color:#64748b">0%</div>
        <div id="_upHint" style="font-size:11px;color:var(--rv-faint,#94a3b8);margin-top:8px">네트워크 상태에 따라 시간이 걸릴 수 있습니다</div>
        <button type="button" id="_upCancel" style="display:none;margin-top:14px;width:100%;padding:10px 14px;border-radius:10px;border:1.5px solid #d2d2d7;background:#fff;color:#1d1d1f;font-size:14px;font-weight:600;cursor:pointer">멈추고 다시 하기</button>
      </div>`;
    document.body.appendChild(overlay);
    this._el = overlay;
    this._bar = overlay.querySelector('#_upBar');
    this._text = overlay.querySelector('#_upText');
    this._pct = overlay.querySelector('#_upPct');
    this._hint = overlay.querySelector('#_upHint');
    this._cancel = overlay.querySelector('#_upCancel');
    this._cancel.onclick = () => { const f = this._onCancel; this._onCancel = null; if (typeof f === 'function') f(); };
  },

  /* ★ 결정 461 — cancel = { after: ms, onCancel: fn } 을 주면 그 시간이 지나도 끝나지 않을 때 [멈추고 다시 하기]를 보인다.
     종전엔 응답이 안 오면 「서버 처리 중… 100%」 창이 닫을 길 없이 최대 3분 떠 있었다. 안 주면 종전 그대로(버튼 없음). */
  show(label, cancel) {
    this._ensure();
    this._clearCancel();
    this._bar.style.width = '0%';
    this._pct.textContent = '0%';
    this._text.textContent = label || '이미지 업로드 중...';
    this._hint.textContent = '네트워크 상태에 따라 시간이 걸릴 수 있습니다';
    this._el.style.display = 'flex';
    if (cancel && typeof cancel.onCancel === 'function') {
      this._onCancel = cancel.onCancel;
      this._cancelTimer = setTimeout(() => {
        if (!this._el || this._el.style.display === 'none' || !this._onCancel) return;
        this._hint.textContent = '오래 걸리고 있어요. 멈춘 뒤 다시 눌러도 사진은 그대로 남아 있어요.';
        this._cancel.style.display = 'block';
      }, Math.max(0, Number(cancel.after) || 0));
    }
  },

  _clearCancel() {
    if (this._cancelTimer) { clearTimeout(this._cancelTimer); this._cancelTimer = null; }
    this._onCancel = null;
    if (this._cancel) this._cancel.style.display = 'none';
  },

  update(percent) {
    if (!this._el) return;
    const p = Math.min(100, Math.max(0, Math.round(percent)));
    this._bar.style.width = p + '%';
    this._pct.textContent = p + '%';
    if (p >= 100) this._text.textContent = '서버 처리 중...';
  },

  hide() {
    this._clearCancel();
    if (this._el) this._el.style.display = 'none';
  }
};

/** 간단한 토스트 (api.js 자체 내장 — showToast가 없는 페이지 대비) */
function _apiToast(msg, type, duration) {
  // 기존 showToast가 있으면 우선 사용
  if (typeof showToast === 'function') {
    try { showToast(msg, type === 'error' ? true : type, duration); return; } catch(_) {}
  }
  const t = document.createElement('div');
  const bg = type === 'error' ? '#dc2626' : type === 'warning' ? '#f59e0b' : '#10b981';
  t.style.cssText = `position:fixed;top:20px;left:50%;transform:translateX(-50%);background:${bg};color:#fff;padding:10px 20px;border-radius:10px;font-size:13px;font-weight:500;z-index:999999;box-shadow:0 4px 16px rgba(0,0,0,.2);max-width:90vw;text-align:center;line-height:1.4;transition:opacity .3s`;
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => { t.style.opacity = '0'; setTimeout(() => t.remove(), 400); }, duration || 4000);
}

/** XHR 기반 POST — 업로드 진행률 지원 */
function _xhrPost(url, jsonBody, timeoutMs, onProgress, onXhr) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    if (typeof onXhr === 'function') { try { onXhr(xhr); } catch (_) {} }   // 결정 461 — 부른 쪽이 [멈추고 다시 하기]로 끊을 수 있게
    xhr.open('POST', url, true);
    xhr.setRequestHeader('Content-Type', 'application/json');
    // JWT 인증 헤더
    const headers = _getAuthHeaders();
    Object.keys(headers).forEach((key) => xhr.setRequestHeader(key, headers[key]));
    xhr.timeout = timeoutMs;

    // 업로드 진행률
    if (onProgress && xhr.upload) {
      xhr.upload.onprogress = function(e) {
        if (e.lengthComputable) onProgress(e.loaded / e.total * 100);
      };
    }

    xhr.onload = function() {
      // ★ 상태코드를 **가산 필드**로 실어 준다(기존 소비처 계약 불변) — 호출부가 429(분당 상한)와
      //   413(본문 초과)을 구분해야 재시도 전략이 갈린다. 429는 창이 지나야 풀리고,
      //   413은 아무리 기다려도 안 풀려 더 줄여 보내야 한다.
      let out;
      try { out = JSON.parse(xhr.responseText); }
      catch(_) { out = { ok: false, error: '서버 응답 파싱 실패 (HTTP ' + xhr.status + ')' }; }   // ok:false = 결정 359(가산)
      if (out && typeof out === 'object') { try { out._httpStatus = xhr.status; } catch(_) {} }
      resolve(out);
    };
    xhr.onerror = function() { reject(new Error('네트워크 오류 — 인터넷 연결을 확인하세요.')); };
    xhr.ontimeout = function() { reject(new Error('timeout')); };
    xhr.onabort = function() { reject(new Error('aborted')); };

    xhr.send(JSON.stringify(jsonBody));
  });
}

/** 이미지 업로드 전용 gasPost — 진행률 표시 + 실패 안내
 *  opts.quiet = true 면 실패 토스트를 띄우지 않는다(부르는 화면이 그 실패를 직접 안내할 때 — 같은 말을 두 번 하지 않게 · 결정 410).
 *  opts.cancelAfterMs = N 이면 N ms 뒤에도 안 끝날 때 진행 창에 [멈추고 다시 하기]를 보인다(결정 461) — 누르면 요청을 끊고
 *    시간 초과와 같은 모양 + cancelled:true 로 돌려준다(부른 화면의 실패 안내·사진 유지 길을 그대로 탄다). 안 주면 종전 그대로.
 *  돌려주는 결과 모양은 quiet 와 상관없이 같다. */
async function gasPostUpload(body, timeout, opts) {
  const quiet = !!(opts && opts.quiet);
  const action = body.action || '';
  const route = _ACTION_MAP[action];
  if (!route) return { error: '알 수 없는 action: ' + action };

  const { action: _, ...payload } = body;
  if (route.remap) payload.action = route.remap;

  const url = API_BASE_URL + route.path;
  const timeoutMs = timeout || 120000; // 업로드용 기본 2분

  // 진행률 오버레이 표시
  const actionLabels = {
    uploadOrderImage: '주문 캡처 업로드 중...',
    uploadReviewImage: '리뷰 캡처 업로드 중...',
    extractOrderImage: 'AI 이미지 분석 중...',
  };
  let _xhr = null, cancelled = false;
  const cancelAfter = opts && Number(opts.cancelAfterMs) > 0 ? Number(opts.cancelAfterMs) : 0;
  _uploadProgress.show(actionLabels[action] || '업로드 중...',
    cancelAfter ? { after: cancelAfter, onCancel: () => { cancelled = true; try { _xhr && _xhr.abort(); } catch (_) {} } } : null);

  try {
    const json = await _xhrPost(url, payload, timeoutMs, (pct) => {
      _uploadProgress.update(pct);
    }, (x) => { _xhr = x; });
    _uploadProgress.hide();
    return json;
  } catch (err) {
    _uploadProgress.hide();
    if (cancelled) {
      // ★ 결정 461 — 리뷰어가 직접 멈췄다. 네트워크 탓으로 말하지 않는다(쉬운 한국어 — apiFriendlyErrorMessage 가 그대로 통과).
      if (!quiet) _apiToast('사진 올리기를 멈췄어요. 다시 눌러 주세요.', 'error', 5000);
      return { ok: false, networkError: true, cancelled: true, error: '사진 올리기를 멈췄어요. 다시 눌러 주세요.', _transport: true };
    }
    const isTimeout = err.message === 'timeout';
    const isAborted = err.message === 'aborted';
    const isNetwork = err.message.includes('네트워크');

    if (isTimeout) {
      // ★ 결정 410 — 종전 토스트 끝줄(큰 사진은 줄여서 다시 보낸다는 안내)은 지키지 않는 약속이었다(업로드 시간 초과 뒤 다시 보내는 곳 0).
      if (!quiet) _apiToast('⏱ 사진을 올리는 데 시간이 너무 오래 걸렸어요. 인터넷 연결을 확인하고 다시 시도해 주세요.', 'error', 6000);
      return { ok: false, networkError: true, timeout: true, error: '업로드 시간이 초과되었습니다. 이미지 크기를 줄이거나 네트워크를 확인하세요.', _transport: true };
    }
    if (isAborted || isNetwork) {
      if (!quiet) _apiToast('📡 업로드가 중단되었습니다 — 네트워크 연결을 확인하고 다시 시도해주세요.', 'error', 6000);
      return { ok: false, networkError: true, error: '업로드가 중단되었습니다. 네트워크 연결을 확인하세요.', _transport: true };
    }
    if (!quiet) _apiToast('❌ 업로드 실패: ' + err.message, 'error', 5000);
    // ★ _transport = 요청이 서버에 닿지 못했다(응답 없음) — 서버가 판독에 실패한 것과 화면이 구분한다(가산 필드 · 2026-10-30).
    //   ok:false·networkError 도 가산(결정 359) — `ok === false` 로 판정하는 화면이 성공으로 접지 않게.
    return { ok: false, networkError: true, error: err.message, _transport: true };
  }
}

// ═══════════════════════════════════════════════════════════
// 하위 호환성 유틸
// ═══════════════════════════════════════════════════════════

/** GAS URL이 사용되던 곳에서 API_BASE_URL로 대체 */
function getApiBaseUrl() {
  return API_BASE_URL;
}

/**
 * ★ 결정 359 — 리뷰어에게 보일 오류 문구 단일 출처.
 * 브라우저·서버가 만든 개발자 말('Failed to fetch' · 'Load failed' · '… is not valid JSON' · 'Internal Server Error')을
 * 쉬운 한국어로 바꾼다. 서버가 준 한국어 사유(업무상 거절)는 **그대로** 돌려준다(가리지 않는다).
 * 인자: Error · gasGet/gasPost 결과 객체({error, networkError, timeout}) · 문자열 모두 받는다.
 */
function apiFriendlyErrorMessage(err, fallback) {
  const NET = '인터넷 연결이 불안정해요. 잠시 후 다시 시도해 주세요.';
  const SLOW = '응답이 늦어지고 있어요. 잠시 후 다시 시도해 주세요.';
  const SERVER = '서버에 일시적인 문제가 있어요. 잠시 후 다시 시도해 주세요.';
  const e = err == null ? {} : (typeof err === 'object' ? err : { message: String(err) });
  const raw = e.message != null && e.message !== '' ? e.message : (e.error != null ? e.error : '');
  const msg = String(raw || '').trim();
  if (e.name === 'AbortError' || e.timeout === true) return SLOW;
  if (e.networkError === true && !/[가-힣]/.test(msg)) return NET;
  if (/failed to fetch|load failed|networkerror|network request failed|network connection was lost|internet connection appears to be offline/i.test(msg)) return NET;
  if (e.name === 'SyntaxError' || /is not valid json|unexpected token|unexpected end of json|json\.parse|internal server error|bad gateway|service unavailable|gateway time-?out|서버 응답 파싱 실패/i.test(msg)) return SERVER;
  if (msg && /[가-힣]/.test(msg)) return msg;
  return fallback || SERVER;
}

/**
 * ★ 결정 469(UI/UX 점검 2번) — 서버가 돌려준 **영어 코드**(`{ok:false, error:'row_not_found'}`)를 사람이 읽는 문장으로.
 * 화면이 `'저장 거부: '+r.error` 처럼 코드를 그대로 띄우던 자리(직원 작업보드 120곳)가 이 표 한 벌을 쓴다.
 * ★ 서버가 한국어 문장(error 또는 message)을 주면 그것이 우선이다 — 이 표는 코드만 올 때의 대신 말이다.
 * ★ 모르는 코드는 지어내지 않는다 — 빈 문장을 돌려주고, 부르는 쪽이 자기 문장(「저장하지 못했어요」)만 쓴다.
 */
const API_ERROR_CODE_TEXT = {
  row_not_found: '이 줄을 찾지 못했어요. 새로고침한 뒤 다시 해 주세요.',
  row_not_found_or_not_order: '이 주문 줄을 찾지 못했어요. 새로고침한 뒤 다시 해 주세요.',
  source_not_found: '원래 줄을 찾지 못했어요. 새로고침한 뒤 다시 해 주세요.',
  order_not_found: '주문을 찾지 못했어요. 새로고침한 뒤 다시 해 주세요.',
  work_order_not_found: '작업오더를 찾지 못했어요. 새로고침한 뒤 다시 해 주세요.',
  column_not_found: '이 열을 찾지 못했어요. 새로고침한 뒤 다시 해 주세요.',
  not_an_order_row: '주문이 들어온 줄이 아니에요.',
  bad_request: '보낸 내용이 올바르지 않아요. 새로고침한 뒤 다시 해 주세요.',
  bad_field: '고칠 수 없는 칸이에요.',
  field_not_editable: '이 칸은 여기서 고칠 수 없어요.',
  bad_date: '날짜 형식이 올바르지 않아요.',
  empty_value: '빈 값으로는 저장할 수 없어요.',
  invalid_color: '색 값이 올바르지 않아요.',
  too_many_cells: '한 번에 고치는 칸이 너무 많아요. 나눠서 해 주세요.',
  too_large: '파일이 너무 커요.',
  not_image: '사진 파일이 아니에요.',
  need_confirm: '확인 절차가 빠졌어요. 다시 눌러 주세요.',
  not_sheetless: '이 작업은 구글시트에서 고쳐야 해요.',
  status_column_locked: '상태 칸은 여기서 바꿀 수 없어요.',
  status_column_lookup_failed: '상태 칸을 확인하지 못했어요. 잠시 후 다시 해 주세요.',
  no_status_column: '이 작업에는 상태 칸이 없어요.',
  no_date_column: '이 작업에는 날짜 칸이 없어요.',
  lookup_failed: '확인하지 못했어요. 잠시 후 다시 해 주세요.',
  concurrent_edit_conflict: '다른 사람이 같은 곳을 동시에 고쳤어요. 새로고침한 뒤 다시 해 주세요.',
  capture_changed: '그사이 캡처가 바뀌었어요. 새로고침한 뒤 다시 해 주세요.',
  no_stable_anchor: '이 줄의 기준 정보가 없어 처리할 수 없어요.',
  no_owner: '로그인 정보를 확인하지 못했어요. 다시 로그인해 주세요.',
  not_own_entry: '내 업체의 항목이 아니라 고칠 수 없어요.',
  no_write_permission: '쓰기 권한이 없어요.',
  ambiguous_order: '같은 정보의 주문이 여러 건이라 어느 주문인지 정하지 못했어요.',
  ambiguous_identity: '같은 이름의 정보가 여러 개라 누구인지 정하지 못했어요.',
  order_mismatch: '주문 정보가 맞지 않아요.',
  order_lookup_failed: '주문을 확인하지 못했어요. 잠시 후 다시 해 주세요.',
  already_numbered: '이미 번호가 있어요.',
  already_submitted: '이미 제출됐어요.',
  already_in_slot: '이미 자리에 들어가 있어요.',
  claim_failed: '줄을 배정하지 못했어요. 잠시 후 다시 해 주세요.',
  row_assignment_failed: '줄을 배정하지 못했어요. 잠시 후 다시 해 주세요.',
  workboard_apply_pending: '작업표 반영이 아직 끝나지 않았어요. 잠시 후 다시 해 주세요.',
  work_order_target_missing: '작업오더에 모집 건수가 없어요.',
  intranet_unreachable: '인트라넷에 연결하지 못했어요. 잠시 후 다시 해 주세요.',
  intranet_error: '인트라넷 응답이 올바르지 않아요. 잠시 후 다시 해 주세요.',
  intranet_origin: '인트라넷에서 온 요청이 아니에요.',
  drive_not_configured: '사진 저장 폴더가 설정돼 있지 않아요. 관리자에게 알려 주세요.',
  cell_color_save_incomplete: '일부 칸의 색을 저장하지 못했어요. 새로고침해서 확인해 주세요.',
  receipt_pool_cell_locked: '영수증 자리 줄이라 이 칸은 고칠 수 없어요.',
  receipt_pool_date_locked: '영수증 자리 줄의 날짜는 옮길 수 없어요.',
  receipt_pool_required: '영수증 자리가 필요해요.',
  qna_slot_cell_locked: 'Q&A 자리 줄이라 이 칸은 고칠 수 없어요.',
  qna_slot_date_locked: 'Q&A 자리 줄의 날짜는 옮길 수 없어요.',
  qna_slot_required: 'Q&A 자리가 필요해요.',
  booking_slot_cell_locked: '예약 자리 줄이라 이 칸은 고칠 수 없어요.',
  booking_slot_date_locked: '예약 자리 줄의 날짜는 옮길 수 없어요.',
  booking_slot_required: '예약 자리가 필요해요.',
  dual_total_read_only: '두 구매처 합계는 직접 고칠 수 없어요.',
  dual_amount_undo_forbidden: '두 구매처 금액은 되돌릴 수 없어요.',
  dual_slot_required: '구매처를 골라 주세요.',
  dual_capture_required: '구매처별 구매캡처가 필요해요.',
  dual_reviews_incomplete: '두 구매처 리뷰가 아직 다 들어오지 않았어요.',
  not_payout_target: '입금 대상이 아니에요.',
  our_payout: '우리가 입금하는 건이라 업체 입금일은 적을 수 없어요.',
  advertiser_payout_off: '이 작업은 업체 입금 방식이 아니에요.',
  review_not_submitted: '리뷰가 아직 제출되지 않았어요.',
  no_review: '리뷰가 없어요.',
  review_history_missing: '리뷰 기록이 없어요.',
  review_folder_missing: '리뷰 폴더가 없어요.',
  review_file_not_owned: '이 리뷰의 파일이 아니에요.',
  invalid_review_files: '리뷰 파일이 올바르지 않아요.',
  closed_no_review: '리뷰 없이 마감된 건이에요.',
  pending_edit_request: '처리 중인 수정 요청이 있어요.',
  no_open_slot: '빈 자리가 없어요.',
  no_order: '주문이 없어요.',
  no_sheets: '시트가 없어요.',
  submit_column_missing: '제출 칸이 없어요.',
  current_evidence_required: '현재 증빙이 필요해요.',
  individual_purchase_amount_required: '구매처별 결제금액을 넣어 주세요.',
  order_cancel_forbidden: '이 주문은 취소할 수 없어요.',
  target_required: '대상을 골라 주세요.',
  not_ready: '아직 준비 중이에요. 잠시 후 다시 해 주세요.',
  not_attempted: '처리하지 않았어요.',
  no_response: '응답이 없어요. 잠시 후 다시 해 주세요.',
  server_error: '서버에 일시적인 문제가 있어요. 잠시 후 다시 해 주세요.',
  unexpected: '알 수 없는 문제가 생겼어요. 잠시 후 다시 해 주세요.'
};

/**
 * 결정 469 — 실패의 「이유」 한 벌. src = 서버 응답({error,message}) · 던져진 오류(Error) · 문자열.
 * 돌려주는 것: { text: 사람이 읽는 이유(없으면 ''), code: 화면에 작게 붙일 원래 코드(영어일 때만 · 없으면 '') }.
 * 순서: 서버의 한국어 문장 → 코드 표 → 통신·응답 해석 실패(결정 359 apiFriendlyErrorMessage) → 모르는 영어는 이유 없이 코드만.
 */
function apiFailReason(src) {
  const ko = (s) => typeof s === 'string' && /[가-힣]/.test(s);
  const isCode = (s) => typeof s === 'string' && /^[a-z][a-z0-9_]{1,60}$/.test(s);
  if (src == null || src === '') return { text: '', code: '' };
  if (typeof src === 'string') src = { error: src };
  if (typeof src !== 'object') return { text: '', code: '' };
  const err = src.error != null ? src.error : '';
  const msg = src.message != null ? src.message : '';
  const errStr = typeof err === 'string' ? err.trim() : '';
  if (ko(errStr)) return { text: errStr, code: '' };
  if (ko(msg)) return { text: String(msg).trim(), code: isCode(errStr) ? errStr : '' };
  if (isCode(errStr)) return { text: API_ERROR_CODE_TEXT[errStr] || '', code: errStr };
  // ★ 결정 472 — 던져진 오류에 코드가 실려 온 것(`throw new Error(j.error)` → message 'row_not_found')도 같은 표로
  if (!errStr && isCode(String(msg).trim())) { const c = String(msg).trim(); return { text: API_ERROR_CODE_TEXT[c] || '', code: c }; }
  // ★ 결정 472 — 「HTTP 500」처럼 상태 번호만 온 것: 번호의 뜻은 정해져 있으므로 쉬운 말로(번호는 작게 남긴다)
  const httpM = /^HTTP\s?(\d{3})$/i.exec(String(msg || errStr || '').trim());
  if (httpM) {
    const n = +httpM[1];
    const t = n === 401 ? '로그인이 끊겼어요. 다시 로그인한 뒤 해 주세요.'
      : n === 403 ? '이 일을 할 권한이 없어요.'
      : n === 404 ? '찾지 못했어요. 새로고침한 뒤 다시 해 주세요.'
      : n === 413 ? '보내는 내용이 너무 커요. 크기를 줄여 다시 해 주세요.'
      : n === 429 ? '요청이 너무 잦아요. 잠시 후 다시 해 주세요.'
      : n >= 500 ? '서버에 일시적인 문제가 있어요. 잠시 후 다시 시도해 주세요.' : '';
    return { text: t, code: 'HTTP ' + n };
  }
  // 던져진 오류(Failed to fetch · Unexpected token '<' · AbortError)나 영어 문장 — 결정 359 의 쉬운 말로
  const raw = String(msg || errStr || '').trim();
  if (!raw && !src.name && src.networkError !== true && src.timeout !== true) return { text: '', code: '' };
  const friendly = apiFriendlyErrorMessage(src.name || src.networkError || src.timeout ? src : { message: raw }, '\u0000');
  if (friendly && friendly !== '\u0000') return { text: friendly, code: '' };
  // 쉬운 말로 못 바꾸는 영어(「HTTP 200」 등) — 「서버 문제」라고 지어내지 않고 이유 없이 원문만 작게
  return { text: '', code: raw.slice(0, 60) };
}

/**
 * 결정 469·472·473 — 실패 문장 한 벌: 「앞말 — 이유 (원래 코드)」. 작업보드(`_wdFail`)와 그 화면이 싣는 모듈(설정·모집계획·모집공고·문의·수동제출 …)이 함께 쓴다.
 * 이유가 없으면 앞말만(모르는 영어를 「서버 문제」로 지어내지 않는다) · 앞말도 없으면 「처리하지 못했어요…」.
 */
function apiFailText(prefix, src, fallbackReason, opts) {
  const f = apiFailReason(src);
  // ★ 결정 473 — 리뷰어 화면(opts.code === false)은 원래 코드를 숨기고, 이유가 없으면 「잠시 후 다시 시도해 주세요」(결정 469 다.1)
  const hide = !!(opts && opts.code === false);
  if (hide) { f.code = ''; if (!f.text && !fallbackReason) fallbackReason = '잠시 후 다시 시도해 주세요.'; }
  const p = String(prefix || '').replace(/[\s:—\-]+$/, '');
  let why = f.text || fallbackReason || '';
  // 모듈이 서버 이유 없을 때 던지는 대신 말(「저장 실패」「업로드 실패」)은 앞말과 겹치므로 이유로 쓰지 않는다
  if (/^[가-힣\s]{0,12}실패$/.test(String(why).trim())) why = fallbackReason && fallbackReason !== why ? fallbackReason : '';
  return (p && why ? p + ' — ' + why : (p || why || '처리하지 못했어요. 잠시 후 다시 해 주세요.')) + (f.code ? ' (' + f.code + ')' : '');
}

/**
 * ★ 결정 473(UI/UX 점검 2-다) — 리뷰어 화면 실패 창 한 벌. 홈·리뷰 제출·공고·모집 화면이 모두 이것을 쓴다(사용자 확정 2026-12-09 「가1」).
 *   · 화면 한가운데 흰 창 · 부드럽게 나타나고 사라짐(움직임 줄이기면 없음) · 단추는 [확인] 하나 — 눌러야만 닫힌다(시간·바깥 누름·Esc 로 안 닫힘).
 *   · 원래 코드는 보이지 않는다(apiFailText(…, {code:false})). 「앞말 — 이유」면 앞말이 제목·이유가 설명.
 *   · 열려 있는 동안 온 오류는 줄 세워 [확인] 뒤 차례로 · **같은 문장은 한 번만**(되풀이 확인·자동 다시 불러오기가 창을 쌓지 않게).
 *   · 포커스를 억지로 옮기지 않는다(입력칸이면 그대로 — 결정 469 P1: onblur 저장 되풀이) · 열린 동안 키는 window 캡처로 받아 뒤 화면으로 새지 않는다.
 *   · opts.place(ov) — 공고 화면 틀(iframe) 안이면 그 화면이 「지금 보이는 자리」로 옮긴다(결정 399 `_ofFramePlace`).
 *   ★ 직원 작업보드는 자기 오류 창(`toastErr` — [오류 내용 복사] · 코드 표시)을 쓴다. 두 창은 보여 줄 것이 달라 따로 둔다(코드·복사 유무).
 */
const _API_ERRDLG_Q = [];
function apiErrorDialog(msg, opts) {
  try {
    const text = String(msg == null ? '' : msg).replace(/^\s*(?:❌|⚠️?)\s*/, '').trim() || '처리하지 못했어요. 잠시 후 다시 시도해 주세요.';
    const cur = document.getElementById('apiErrDlg');
    if (cur) {   // ★ 닫히는 0.2초 사이에 온 것도 줄을 선다 — 닫힘이 끝나면 차례로 연다(창·덮개 두 겹 금지 · 리뷰 지적 P2)
      if ((!cur._closing && cur._text === text) || _API_ERRDLG_Q.some((q) => q.text === text)) return;
      _API_ERRDLG_Q.push({ text, opts }); _apiErrDlgMore(); return;
    }
    _apiErrDlgOpen(text, opts);
  } catch (_) { try { alert(String(msg == null ? '' : msg)); } catch (__) {} }
}
function _apiErrDlgStyle() {
  if (document.getElementById('apiErrDlgCss')) return;
  const st = document.createElement('style'); st.id = 'apiErrDlgCss';
  st.textContent = '.apierr{position:fixed;inset:0;z-index:100500;display:flex;align-items:center;justify-content:center;padding:20px;'
    + 'background:rgba(15,23,42,.28);opacity:0;transition:opacity .2s ease;pointer-events:none;-webkit-tap-highlight-color:transparent}'
    + '.apierr.show{opacity:1;pointer-events:auto}'
    + '.apierr-card{width:min(360px,92vw);max-height:100%;box-sizing:border-box;display:flex;flex-direction:column;background:#fff;border-radius:16px;padding:24px 22px 18px;box-shadow:0 18px 48px rgba(15,23,42,.24);'
    + 'text-align:center;transform:scale(.96);transition:transform .2s ease;font-family:inherit}'
    + '.apierr-ic,.apierr-t,.apierr-more{flex:none}'
    + '.apierr.show .apierr-card{transform:scale(1)}'
    + '.apierr-ic{width:40px;height:40px;border-radius:50%;background:#fee2e2;color:#dc2626;font-weight:800;font-size:22px;line-height:40px;margin:0 auto 12px}'
    + '.apierr-t{font-size:17px;font-weight:700;color:#1d1d1f;line-height:1.4;word-break:keep-all;overflow-wrap:anywhere;white-space:pre-line}'
    + '.apierr-m{margin-top:8px;font-size:15px;color:#3a3a3c;line-height:1.5;word-break:keep-all;overflow-wrap:anywhere;white-space:pre-line;overflow-y:auto;-webkit-overflow-scrolling:touch;min-height:0;flex:0 1 auto}'
    + '.apierr-m:empty{display:none}'
    + '.apierr-more{margin-top:10px;font-size:13px;color:#6e6e73}.apierr-more:empty{display:none}'
    + '.apierr-ok{flex:none;display:block;width:100%;margin-top:18px;min-height:48px;border:0;border-radius:12px;background:var(--rv-ink,#007aff);color:#fff;font-size:16px;font-weight:700;cursor:pointer;font-family:inherit}'
    + '.apierr-ok:active{background:var(--rv-ink,#0062cc)}'
    + '@media (prefers-reduced-motion:reduce){.apierr,.apierr-card{transition:none}}';
  document.head.appendChild(st);
}
function _apiErrDlgMore() {
  const el = document.querySelector('#apiErrDlg .apierr-more');
  if (el) el.textContent = _API_ERRDLG_Q.length ? '확인을 누르면 다음 안내 ' + _API_ERRDLG_Q.length + '건이 이어서 보여요' : '';
}
function _apiErrDlgOpen(text, opts) {
  _apiErrDlgStyle();
  const i = text.indexOf(' — ');
  const title = (i > 0 ? text.slice(0, i) : text).trim();
  const body = i > 0 ? text.slice(i + 3).trim() : '';
  const ov = document.createElement('div');
  ov.id = 'apiErrDlg'; ov.className = 'apierr'; ov._text = text;
  ov.setAttribute('role', 'alertdialog'); ov.setAttribute('aria-modal', 'true');
  ov.setAttribute('aria-labelledby', 'apiErrDlgT'); ov.setAttribute('aria-describedby', 'apiErrDlgM');
  ov.innerHTML = '<div class="apierr-card"><div class="apierr-ic" aria-hidden="true">!</div><div class="apierr-t" id="apiErrDlgT"></div>'
    + '<div class="apierr-m" id="apiErrDlgM"></div><div class="apierr-more"></div><button type="button" class="apierr-ok">확인</button></div>';
  ov.querySelector('.apierr-t').textContent = title;      // 글은 textContent 로만(서버 문장을 HTML 로 읽지 않는다)
  ov.querySelector('.apierr-m').textContent = body;
  const ok = ov.querySelector('.apierr-ok');
  ok.addEventListener('mousedown', (e) => e.preventDefault());   // 눌러도 뒤 입력칸 포커스를 빼앗지 않는다
  ok.onclick = () => _apiErrDlgClose(ov);
  document.body.appendChild(ov); _apiErrDlgMore();
  if (!_apiErrDlgOpen._keys) { _apiErrDlgOpen._keys = true; window.addEventListener('keydown', _apiErrDlgKey, true); }
  try { if (opts && typeof opts.place === 'function') opts.place(ov); } catch (_) {}
  requestAnimationFrame(() => {
    ov.classList.add('show');
    try { const a = document.activeElement; if (!(a && a !== document.body && a.matches && a.matches('input,textarea,select,[contenteditable="true"]'))) ok.focus({ preventScroll: true }); } catch (_) {}
  });
}
function _apiErrDlgKey(e) {
  const ov = document.getElementById('apiErrDlg'); if (!ov || ov._closing) return;
  if (e.isComposing || e.keyCode === 229) return;
  e.stopPropagation(); if (e.stopImmediatePropagation) e.stopImmediatePropagation();
  if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') { e.preventDefault(); if (!e.repeat) _apiErrDlgClose(ov); return; }
  if (e.key === 'Tab') { e.preventDefault(); try { ov.querySelector('.apierr-ok').focus(); } catch (_) {} return; }
  if ((e.metaKey || e.ctrlKey) && /^[cC]$/.test(e.key)) return;
  e.preventDefault();
}
function _apiErrDlgClose(ov) {
  if (!ov || ov._closing) return; ov._closing = true;
  ov.classList.remove('show');
  const done = () => {
    if (ov.parentNode) ov.remove();
    const next = _API_ERRDLG_Q.shift();
    if (next) _apiErrDlgOpen(next.text, next.opts);
  };
  const reduce = (() => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (_) { return false; } })();
  if (reduce) done(); else setTimeout(done, 200);
}

/**
 * ★ 결정 446(첫 로그인 점검 M1) — 리뷰어 로그인 「전화번호 뒤 8자리」 칸의 값 정리. 홈·공고 본인 확인 창·리뷰 제출 화면이 이 한 함수를 쓴다.
 * 숫자만 남기고, **01 로 시작하는 11자리**(010 을 포함해 친 번호)면 뒤 8자리만. 그 밖은 자르지 않는다(7·9·10·12자리는 그대로 두어
 * 「8자리를 입력해 주세요」 안내가 나가게 — 엉뚱한 번호로 잘라 로그인시키지 않는다). 서버(verifyReviewer)는 정확히 8자리만 받는다.
 */
function normalizeReviewerPhone8(raw) {
  let d = String(raw == null ? '' : raw).replace(/\D/g, '');
  if (d.length === 11 && d.slice(0, 2) === '01') d = d.slice(3);
  return d;
}
/** 칸의 oninput 에서: 값이 바뀔 때만 다시 쓴다(고치지 않은 값을 다시 쓰면 커서가 끝으로 튄다). */
function reviewerPhoneInput(input) {
  if (!input) return;
  const v = normalizeReviewerPhone8(input.value);
  if (v !== input.value) input.value = v;
}

/**
 * ★ 결정 435(모집안내 점검 L5) — 옛 방식(참여형 아님) 공고 카드가 **지금 신청을 받는지** 한 곳에서 정한다.
 * 부르는 곳: 공유 목록 `recruit.html _buildCard` · 리뷰어 홈 `index.html _renderRecruitPreview` 옛 카드 갈래(두 화면이 같은 말).
 * 재료 = 서버 공개 뷰(campaign.routes `_publicView` 옛 갈래)가 싣는 `state`(주말·공휴일 미게시면 'weekend_unpublished',
 * 보관이면 'closed', 그 밖엔 status) · `stateMessage` · `closedKind` + 정원(`current_slots ≥ max_slots`, 0 = 제한 없음).
 * 순서는 신청 관문(POST /:id/apply)이 거절하는 순서와 같다: 쉬는 날 → 모집 상태(active 아님) → 정원.
 * 돌려주는 값: null = 신청 가능 / { kind:'weekend'|'closed'|'full', label } = 꺼진 버튼에 쓸 말.
 *   쉬는 날 글자 = 서버 거절 문구(stateMessage — 관문 403 의 error 와 같은 문자열 「주말 미게시 · 12/1(월) 재개」) 그대로.
 * ★ 옛 서버(state 없음)면 status·정원만 본다(종전 홈 카드와 같은 결과).
 */
function legacyRecruitBlock(c) {
  if (!c) return null;
  const status = String(c.status || '');
  const state = String(c.state || status);
  if (state === 'weekend_unpublished') {
    const lab = c.closedKind === 'holiday' ? '공휴일 미게시' : '주말 미게시';
    return { kind: 'weekend', label: String(c.stateMessage || (lab + ' · 다음 진행일 재개')) };
  }
  if ((status && status !== 'active') || (state && state !== 'active')) return { kind: 'closed', label: '모집 종료' };
  const max = Number(c.max_slots) || 0;
  if (max > 0 && (Number(c.current_slots) || 0) >= max) return { kind: 'full', label: '모집 종료' };
  return null;
}

/** 세션 정리 (로그아웃) */
function clearAdminSession() {
  sessionStorage.removeItem('admin_token');
  sessionStorage.removeItem('rapp_admin_session');
  sessionStorage.removeItem('rapp_staff_session');
}

/* GLOBAL_UNDO_SHORTCUT_START */
// Text-entry controls retain the browser's own undo stack. Outside those
// controls, Ctrl/Cmd+Z first gives the workdesk a chance to undo saved cells
// and otherwise behaves like Back.
(function initGlobalUndoShortcut() {
  function isNativeUndoTarget(target) {
    const el = target && (target.nodeType === 1 || target.tagName) ? target : target && target.parentElement;
    if (!el) return false;
    const tag = String(el.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || !!el.isContentEditable
      || !!(el.closest && el.closest('[contenteditable="true"]'));
  }

  document.addEventListener('keydown', function onGlobalUndoShortcut(event) {
    const key = String(event.key || '').toLowerCase();
    if (key !== 'z' || !(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey) return;
    if (isNativeUndoTarget(event.target)) return;

    try {
      if (typeof window.WorkdeskUndo === 'function' && window.WorkdeskUndo()) {
        event.preventDefault();
        return;
      }
    } catch (_) { /* a page-specific handler must never block browser back */ }

    event.preventDefault();
    history.back();
  });
})();
/* GLOBAL_UNDO_SHORTCUT_END */

// ═══════════════════════════════════════════════════════════
// Phase 6: 프론트엔드 에러 자동 캡처 & 서버 전송
// window.onerror, unhandledrejection → POST /api/diag/client-error
// ═══════════════════════════════════════════════════════════
(function _initErrorCapture() {
  const _errQueue = [];
  let _sending = false;
  const _MAX_QUEUE = 20;
  const _THROTTLE_MS = 2000;   // 최소 2초 간격 전송
  let _lastSentAt = 0;
  const _sentHashes = new Set(); // 중복 방지용

  function _hashErr(msg, src, line) {
    return `${msg}|${src}|${line}`;
  }

  function _enqueue(entry) {
    const h = _hashErr(entry.message, entry.source, entry.lineno);
    if (_sentHashes.has(h)) return;
    _sentHashes.add(h);
    if (_sentHashes.size > 100) _sentHashes.clear(); // 메모리 보호

    _errQueue.push(entry);
    if (_errQueue.length > _MAX_QUEUE) _errQueue.shift();
    _flush();
  }

  async function _flush() {
    if (_sending || !_errQueue.length) return;
    const now = Date.now();
    if (now - _lastSentAt < _THROTTLE_MS) {
      setTimeout(_flush, _THROTTLE_MS - (now - _lastSentAt));
      return;
    }
    _sending = true;
    _lastSentAt = now;

    const batch = _errQueue.splice(0, 5); // 최대 5개씩
    for (const entry of batch) {
      try {
        // ★ 로그인 정보를 붙여 보낸다(직원 admin_token · 리뷰어 세션) — 서버는 로그인한 사람의 오류만 받는다(결정 208).
        //   붙이지 않으면 2026-05~10 처럼 전부 401 로 버려진다. 헤더 조립 실패는 오류 보고를 막지 않는다.
        //   ★ 공고 미리보기 탭(campaign.html ?preview=1)은 관리자 토큰을 전용 칸(camp_preview_tok)에만 둔다 — 그 탭이면
        //     그 관리자 토큰만 붙이고 리뷰어 세션은 붙이지 않는다(남아 있던 다른 리뷰어 이름으로 잘못 기록되는 것 방지, Codex P2).
        let authHeaders = {};
        try {
          const pvTok = sessionStorage.getItem('camp_preview_tok');
          // 미리보기가 **실제로 켜져 있을 때만**(campaign.html _enterPreview 가 body.pv 를 붙인다) — 미리보기를 떠난 같은 탭은 리뷰어로 기록(Codex P2)
          //   ⚠ 미리보기 스크립트가 시작 직전에 멈춘 오류는 토큰 회수 전이라 기록되지 않을 수 있다(관리자 전용 드문 경우 — 결정 208 한계).
          if (pvTok && document.body && document.body.classList.contains('pv')) authHeaders = { Authorization: 'Bearer ' + pvTok };
          else authHeaders = (typeof _getAuthHeaders === 'function') ? _getAuthHeaders() : {};
        } catch (_) { authHeaders = {}; }
        await fetch(API_BASE_URL + '/api/diag/client-error', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify(entry),
        });
      } catch (_) { /* 전송 실패 무시 — 에러 리포팅이 앱을 방해하면 안 됨 */ }
    }
    _sending = false;
    if (_errQueue.length) setTimeout(_flush, _THROTTLE_MS);
  }

  // 주소의 # 뒤에는 로그인 없이 여는 링크의 비밀값이 있을 수 있다(결정 550 회수 안내) — 보고에 싣지 않는다. 사파리는 source 에 # 뒤까지 준다.
  const _noHash = v => String(v || '').replace(/(https?:\/\/[^\s#]*)#[^\s:)]*/g, '$1');

  // ── window.onerror: 동기 JS 에러 ──
  const _prevOnError = window.onerror;
  window.onerror = function(message, source, lineno, colno, error) {
    _enqueue({
      message: _noHash(message).substring(0, 500),
      source: _noHash(source).substring(0, 200),
      lineno: lineno || 0,
      colno: colno || 0,
      stack: (error && error.stack) ? _noHash(error.stack).substring(0, 800) : '',
      page: location.pathname,
      userAgent: navigator.userAgent.substring(0, 150),
      ts: new Date().toISOString(),
    });
    if (_prevOnError) return _prevOnError.apply(this, arguments);
    return false; // 기본 콘솔 출력 유지
  };

  // ── unhandledrejection: Promise 에러 ──
  window.addEventListener('unhandledrejection', function(event) {
    const reason = event.reason;
    _enqueue({
      message: '[UnhandledRejection] ' + _noHash(reason && reason.message || String(reason)).substring(0, 500),
      source: '',
      lineno: 0,
      colno: 0,
      stack: (reason && reason.stack) ? _noHash(reason.stack).substring(0, 800) : '',
      page: location.pathname,
      userAgent: navigator.userAgent.substring(0, 150),
      ts: new Date().toISOString(),
    });
  });
})();

// console에서 확인용
console.log('[api.js] 리뷰웹시스템 API 모듈 로드됨 — 서버:', API_BASE_URL);

/**
 * 전화번호 화면 표기 단일 출처 — `010-0000-0000` (사용자 확정 2026-09-30).
 * ★ 표시 전용이다. 저장값은 바꾸지 않는다(로그인·중복 확인·신원 연결이 숫자만 있는 원본으로 비교한다).
 * ★ 규칙은 workdesk.html `_fmtPhone` 과 글자 그대로 같아야 한다 — 회귀가드 tests/phoneDisplayFormat.test.js 가 대조한다.
 * ★ 모양을 맞출 수 없는 값(번호 두 개·자릿수 이상·글자)은 원본 그대로 둔다(지어내지 않는다).
 */
function fmtPhone(v){
  if(v==null) return ''; const s=String(v).trim(); if(!s) return '';
  if(/[^0-9\s\-.()+]/.test(s)) return s;                                      // 글자·마스킹(*)이 섞인 값은 원본 유지(숫자만 남기면 글자가 사라진다)
  let d=s.replace(/[^0-9]/g,''); if(!d) return s;
  if(d.length===10 && d[0]!=='0') d='0'+d;
  if(d.length===8) return '010-'+d.slice(0,4)+'-'+d.slice(4);
  if(d.length===11) return d.slice(0,3)+'-'+d.slice(3,7)+'-'+d.slice(7);
  if(d.length===10) return d.startsWith('02') ? '02-'+d.slice(2,6)+'-'+d.slice(6) : d.slice(0,3)+'-'+d.slice(3,6)+'-'+d.slice(6);
  if(d.length===9 && d.startsWith('02')) return '02-'+d.slice(2,5)+'-'+d.slice(5);
  return s;
}
