/**
 * ═══════════════════════════════════════════════════════════
 * Gemini AI Service — 구매캡쳐 이미지 분석 + 주소 비교
 *
 * 기능:
 *   1. extractOrderFromImage()  — 캡쳐 이미지 → 주문정보 추출
 *   2. verifyAddressMatch()     — 네이버/쿠팡 주소 동일인 비교
 *
 * 필요 환경변수:
 *   GEMINI_API_KEY       — 기본 API 키 (필수)
 *   GEMINI_API_KEYS      — 멀티 키 (쉼표 구분, 선택) — 라운드로빈 부하 분산
 *
 * v2.16.9 개선:
 *   - 멀티 API 키 라운드로빈 (처리량 N배 확장)
 *   - 결과 캐싱 (동일 이미지 재요청 시 0ms 응답)
 * ═══════════════════════════════════════════════════════════
 */

const { GoogleGenerativeAI } = require('@google/generative-ai');
const crypto = require('crypto');
const { logger } = require('../utils/logger');
const capturePayment = require('./capturePayment.service');

// ── 멀티 키 라운드로빈 풀 ──
const _modelPool = [];    // [{ genAI, model, keyLabel }]
let _poolIndex = 0;

// 모델/생성 설정 — 기본을 thinking 없는 빠른 모델로. 필요시 GEMINI_MODEL로 override.
// ※ gemini-2.0-flash 는 구글에서 단종(404)되어 현행 모델로 기본값 변경.
//   배포 환경에서는 GEMINI_MODEL 환경변수로 명시 지정 권장(AI Studio 모델 목록 확인).
// ★ gemini-2.5-flash 는 thinking 이 기본 ON 이라, 작은 maxOutputTokens(800) 에서는
//   추론이 출력 토큰을 다 먹어 본문 JSON 이 빈/잘린 채(MAX_TOKENS) 반환되어
//   "분석 완료인데 전 필드 추출 실패"가 발생한다. → thinkingBudget:0 으로 끄고 토큰 상향.
// ★ 결정 451 (2026-12-01): gemini-2.5-flash 는 구글에서 단종 — 2026-12-01 부터 그 이름의 요청이
//   gemini-3.5-flash-lite 로 자동으로 넘어가는데, 3.x 는 `thinkingBudget` 을 받으면 400(요청 거절)이다.
//   → 기본 모델을 3.5 Flash-Lite 로, 단종 이름(환경변수에 남은 것 포함)은 후속 모델로 바꿔 부르고,
//     생성 설정은 모델 세대에 맞춘다(3.x: thinkingLevel · temperature 없음 / 2.x: 종전 그대로).
//   실측(구매캡처 100장 · 화면 기준 정답): 다섯 칸 모두 맞음 3.5 Flash-Lite 98 · 2.5 Flash 96, 1장 1.6초 vs 3.4초.
const RETIRED_GEMINI_MODELS = Object.freeze({
  'gemini-2.5-flash': 'gemini-3.5-flash-lite',
  'gemini-2.0-flash': 'gemini-3.5-flash-lite',
});
const REQUESTED_MODEL = String(process.env.GEMINI_MODEL || '').trim() || 'gemini-3.5-flash-lite';
const MODEL_NAME = RETIRED_GEMINI_MODELS[REQUESTED_MODEL] || REQUESTED_MODEL;
function _genConfigFor(modelName) {
  const base = {
    maxOutputTokens: parseInt(process.env.GEMINI_MAX_TOKENS || '2048', 10),
    responseMimeType: 'application/json',  // JSON 강제 → 파싱 신뢰 + 응답 단축
  };
  // 3.x 이상: thinkingBudget·temperature 대신 thinkingLevel(추출·분류는 'minimal' — 구글 이전 안내 권장값)
  if (/^gemini-([3-9]|\d{2,})/.test(modelName)) return { ...base, thinkingConfig: { thinkingLevel: 'minimal' } };
  // 2.x: thinking 끔(작은 출력 한도에서 추론이 본문을 먹어 빈 JSON 이 되던 사고) · 결정적 출력
  return { temperature: 0, ...base, thinkingConfig: { thinkingBudget: 0 } };
}
const GEN_CONFIG = _genConfigFor(MODEL_NAME);
const GEMINI_TIMEOUT_MS = parseInt(process.env.GEMINI_TIMEOUT_MS || '9000', 10);

const _sleep = ms => new Promise(r => setTimeout(r, ms));
function _errorSummary(err) {
  const name = String(err && err.name || 'Error').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 80) || 'Error';
  const status = Number(err && (err.status || err.statusCode));
  return Number.isFinite(status) ? `${name}:${status}` : name;
}
function _withTimeout(promise, ms, label) {
  let t;
  const timeout = new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label} timeout ${ms}ms`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

// 라운드로빈 + 일시오류 시 키회전 재시도 + 호출 타임아웃
// genConfigOverride: 호출별 generationConfig 덮어쓰기(예: maxOutputTokens 확대)
// callOpts(선택): { timeoutMs, maxAttempts, systemInstruction } — 긴 글을 읽는 호출(상품페이지)만 쓴다. 없으면 종전 그대로.
async function _runModel(parts, label, genConfigOverride, callOpts) {
  if (!_initGemini()) throw new Error('Gemini API가 설정되지 않았습니다. GEMINI_API_KEY(S)를 확인하세요.');
  const co = callOpts || {};
  const attempts = co.maxAttempts > 0 ? co.maxAttempts : Math.max(2, Math.min(_modelPool.length, 3));
  const timeoutMs = co.timeoutMs > 0 ? co.timeoutMs : GEMINI_TIMEOUT_MS;
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    const { model, keyLabel } = _getModel();
    try {
      const req = genConfigOverride
        ? { contents: [{ role: 'user', parts: Array.isArray(parts) ? parts : [parts] }],
            generationConfig: { ...GEN_CONFIG, ...genConfigOverride },
            ...(co.systemInstruction ? { systemInstruction: { role: 'system', parts: [{ text: co.systemInstruction }] } } : {}) }
        : parts;
      const res = await _withTimeout(model.generateContent(req), timeoutMs, `[Gemini ${label}]`);
      return { text: res.response.text(), key: keyLabel };
    } catch (e) {
      lastErr = e;
      const msg = e.message || '';
      const transient = /429|quota|rate|exhaust|deadline|timeout|unavailable|50[023]|ECONN|ETIMEDOUT|fetch failed|socket hang/i.test(msg);
      logger.warn(`[Gemini] ${label} 시도 ${i + 1}/${attempts} 실패(key=${keyLabel}, 오류=${_errorSummary(e)})`);
      if (i < attempts - 1 && transient) { await _sleep(250 * (i + 1)); continue; }
      break;
    }
  }
  throw lastErr;
}

/**
 * 설정된 API 키 목록(값). ★ 키 자체는 이 파일 밖으로 내보내지 않는다 — 개수만 노출.
 * 멀티 키: GEMINI_API_KEYS (쉼표 구분) 우선, 없으면 GEMINI_API_KEY 단일.
 */
function _resolveKeys() {
  const multiKeys = process.env.GEMINI_API_KEYS;
  const singleKey = process.env.GEMINI_API_KEY;
  return multiKeys
    ? multiKeys.split(',').map(k => k.trim()).filter(Boolean)
    : (singleKey ? [singleKey] : []);
}

/**
 * 헬스체크용 설정 상태 — **키 값은 절대 반환하지 않는다**(개수·모델명만).
 * 배포 후 "GEMINI_API_KEY가 실제로 들어갔는지"를 브라우저에서 바로 확인하기 위한 신호.
 */
function getGeminiStatus() {
  const n = _resolveKeys().length;
  return {
    configured: n > 0,
    keys: n,
    source: process.env.GEMINI_API_KEYS ? 'GEMINI_API_KEYS' : (process.env.GEMINI_API_KEY ? 'GEMINI_API_KEY' : null),
    model: MODEL_NAME,
    requestedModel: REQUESTED_MODEL,       // 환경변수 값(단종 이름이면 model 과 다르다 — 결정 451)
    initialized: _modelPool.length > 0,   // 한 번이라도 실제 호출로 초기화됐는지
  };
}

function _initGemini() {
  if (_modelPool.length > 0) return true;

  const keys = _resolveKeys();

  if (keys.length === 0) {
    logger.warn('[Gemini] GEMINI_API_KEY(S) 환경변수 미설정 — AI 기능 비활성화');
    return false;
  }

  try {
    keys.forEach((key, index) => {
      const genAI = new GoogleGenerativeAI(key);
      const model = genAI.getGenerativeModel({ model: MODEL_NAME, generationConfig: GEN_CONFIG });
      _modelPool.push({ genAI, model, keyLabel: `key-${index + 1}` });
    });
    if (REQUESTED_MODEL !== MODEL_NAME) {
      logger.warn(`[Gemini] 단종 모델 ${REQUESTED_MODEL} → ${MODEL_NAME} 로 바꿔 부름 (GEMINI_MODEL 환경변수 정리 권장)`);
    }
    logger.info(`[Gemini] 초기화 완료 (${MODEL_NAME} × ${_modelPool.length}키 라운드로빈, JSON모드, timeout ${GEMINI_TIMEOUT_MS}ms)`);
    return true;
  } catch (err) {
    logger.error(`[Gemini] 초기화 실패: ${err.message}`);
    return false;
  }
}

// 라운드로빈으로 모델 선택
function _getModel() {
  const entry = _modelPool[_poolIndex % _modelPool.length];
  _poolIndex++;
  return entry;
}

// ── 결과 캐시 (인메모리, LRU 방식) ──
const _extractCache = new Map(); // key: imageHash → { result, ts }
const CACHE_TTL = 10 * 60 * 1000; // 10분
const CACHE_MAX_SIZE = 200;

function _getCacheKey(base64Data) {
  // 같은 앞부분을 가진 서로 다른 사진도 분리한다. 용도·예시 접두까지 전체를 식별한다.
  const clean = base64Data.replace(/^data:image\/[a-z]+;base64,/, '');
  return crypto.createHash('sha256').update(clean).digest('hex');
}

function _getFromCache(hash) {
  const entry = _extractCache.get(hash);
  if (!entry) return null;
  if (Date.now() - entry.ts > CACHE_TTL) {
    _extractCache.delete(hash);
    return null;
  }
  return entry.result;
}

function _putToCache(hash, result) {
  // LRU: 최대 크기 초과 시 가장 오래된 항목 삭제
  if (_extractCache.size >= CACHE_MAX_SIZE) {
    const firstKey = _extractCache.keys().next().value;
    _extractCache.delete(firstKey);
  }
  _extractCache.set(hash, { result, ts: Date.now() });
}

// ═══════════════════════════════════════════════════════════
// 1. 구매캡쳐 이미지 → 주문정보 추출
// ═══════════════════════════════════════════════════════════

const EXTRACT_PROMPT = `당신은 한국 온라인 쇼핑몰 주문 캡쳐 이미지를 분석하는 전문가입니다.

이미지에서 다음 정보를 추출해주세요. 찾을 수 없는 항목은 빈 문자열("")로 반환하세요.

반드시 아래 JSON 형식으로만 응답하세요 (다른 텍스트 없이):
{
  "orderNumber": "주문번호",
  "recipient": "수취인/받는분 이름",
  "phone": "연락처/전화번호",
  "address": "배송지 주소(도로명 주소 하나)",
  "price": "결제금액/상품금액(아래 payment 와 상관없이 항상 먼저 채운다)",
  "orderer": "주문자 이름",
  "productName": "상품명",
  "productOption": "주문한 상품의 옵션(사이즈·색상·모델 등 화면에 보이는 그대로, 없으면 빈 문자열)",
  "orderDate": "주문일자",
  "store": "쇼핑몰명 (네이버, 쿠팡, 11번가 등)",
  "deliveryMemo": "배송요청사항/배송메모 칸에 적힌 글 그대로(칸이 없거나 비어 있으면 빈 문자열)",
  "payment": {
    "itemAmount": "상품금액 합계(화면의 「상품금액」·「총 상품가격」 값. 상품이 여럿이면 합계)",
    "shippingFee": "배송비 숫자. 「무료」·「0원」이면 0. 배송비 줄이 화면에 안 보이거나 잘렸으면 빈 문자열",
    "instantDiscount": "판매가 할인·상품할인·즉시할인·판매자 할인처럼 **누구나 받는 가격 할인**으로 깎인 금액 합계(양수). 정가→판매가로 내려간 부분. 없으면 빈 문자열",
    "couponDiscount": "**쿠폰** 할인 금액 합계(양수) — 「쿠폰」·「할인쿠폰」·「쿠폰할인」 라벨(쿠폰함·장바구니 쿠폰·첫구매 쿠폰 등 구매자가 가진 쿠폰). 없으면 빈 문자열",
    "unclassifiedDiscount": "깎인 금액이 보이는데 라벨만으로 판매가 할인인지 쿠폰인지 **확실히 구분이 안 될 때만** 그 금액(양수). 구분이 되면 빈 문자열",
    "pointsUsed": "포인트·적립금·충전머니·캐시로 낸 금액 합계(양수). 없으면 빈 문자열",
    "finalPaid": "맨 마지막 최종결제금액(총 결제금액). 상품금액·배송비 줄이 따로 없고 이 금액만 보이면 itemAmount 에도 같은 금액을 넣는다. 안 보이면 빈 문자열"
  }
}

주의사항:
- 전화번호는 하이픈(-) 포함 그대로 추출 (예: 010-1234-5678)
- 금액은 숫자와 쉼표만 추출 (예: 15,900)
- 주소는 전체 주소를 한 줄로 추출. 도로명 주소와 지번 주소가 둘 다 보이면(예: 「도로명 : …」 「지 번 : …」 두 줄) address 에는 **도로명 주소 하나만**(건물 동·호 포함) 넣고 지번 주소는 넣지 않는다.
  도로명 주소가 안 보이고 지번 주소만 보이면 그 지번 주소 그대로 넣는다(도로명으로 바꾸거나 추정하지 말 것)
- 이름은 자연스러운 이름으로 추정하거나 교정하지 말고 화면에 보이는 글자를 그대로 옮길 것
- 별표(*)로 가려진 이름·전화번호·주소는 별표를 그대로 보존할 것
- 화면에 주문자 이름이 따로 없으면 수취인과 같다고 추정하지 말고 orderer를 빈 문자열로 둘 것
- 결제금액은 상품가격·할인 전 가격이 아니라 실제 "총 결제금액" 또는 "주문금액"을 우선할 것
- ★ price 는 payment 를 못 읽어도 **반드시** 옛 방식대로 채운다(실제 총 결제금액 또는 주문금액이 보이면 그 값). payment 는 그 다음에 보조로 채우는 칸이고, 못 읽겠으면 payment 의 칸만 비운다.
- payment 칸은 화면에 적힌 금액을 **그대로 옮기기만** 한다. 더하거나 빼서 계산하지 말 것(합계는 서버가 계산한다).
  화면 라벨 예: 상품금액·총 상품가격 → itemAmount / 배송비 → shippingFee /
  상품할인·즉시할인·판매가 할인·판매자 할인(네이버 「상품할인」, 쿠팡 「즉시할인」, 올리브영 「상품할인」) → instantDiscount /
  쿠폰·할인쿠폰·쿠폰할인(쿠폰함·장바구니 쿠폰·첫구매 쿠폰) → couponDiscount / 멤버십·카드 청구할인처럼 어느 쪽인지 모르겠는 할인 → unclassifiedDiscount /
  네이버페이 포인트·적립금·충전머니·쿠팡캐시 사용 → pointsUsed / 최종결제금액·총 결제금액 → finalPaid. 화면에 없는 칸은 빈 문자열
- deliveryMemo는 "배송요청사항"·"배송메모"·"배송 요청사항"·"요청사항" 라벨 옆(또는 아래)의 글을 옮길 것.
  라벨이 있으면 아이콘이 없어도 그 글을 그대로 옮긴다(쿠팡 등).
  여기에 더해, 네이버는 라벨 없이 배송지 카드의 주소·전화번호 바로 아래 줄에 메모(문서) 모양 아이콘과 함께 배송메모를 보여 준다 —
  그 아이콘 옆의 글도 배송메모다(예: 아이콘 + "00" 이면 deliveryMemo="00"). 라벨도 아이콘도 없는 배송지 카드 밖의 글은 넣지 않는다.
  "선택해주세요"·"선택 안 함"·"요청사항 없음" 같은 안내 문구나 빈칸이면 빈 문자열로 둘 것. 공동현관 비밀번호 같은 숫자도 화면 그대로 옮길 것

화면 유형별 배송정보 읽기 규칙:
- 쿠팡 모바일: 수취인/연락처/주소 라벨이 없을 수 있다. 배송정보 카드 안의 첫 번째 짧은 한글 이름,
  그 뒤의 우편번호·주소, 010 전화번호를 한 묶음으로 읽는다. 주변의 "배송요청사항"은 배송메모이며 이름이 아니다(deliveryMemo에만 넣는다).
- 쿠팡 PC: "받는사람 정보" 아래의 "받는사람", "연락처", "받는주소", "배송요청사항" 라벨과 오른쪽 값을 대응한다.
- 네이버 모바일·PC: "배송지" 아래 카드에서 이름(배송지 별칭), 전화번호, 주소가 순서대로 나온다.
  예를 들어 "박윤정(집)"은 recipient="박윤정"이며 괄호 안 "집"은 배송지 별칭이므로 이름에 포함하지 않는다.
  이 규칙은 "배송지" 카드 안에서 다음 줄이 전화번호일 때만 적용한다.
  주소·전화번호 아래에 메모(문서) 아이콘이 붙은 줄이 있으면 그 글은 배송메모다(deliveryMemo에만 넣고 주소에 붙이지 않는다).
  네이버 "주문완료" 화면은 맨 위 카드에 주문번호·이름·주소·전화번호·메모 아이콘 줄이 함께 나온다.
  이 카드에서 주문번호 줄 아래의 굵은 짧은 한글 이름(오른쪽에 [변경] 버튼, 바로 아래 줄부터 주소)이 받는 사람(recipient)이다 —
  라벨이 없고 전화번호가 주소 끝에 붙어 있어도 그 이름을 recipient로 쓴다.
- 네이버 결제금액은 "결제정보" 아래 "주문금액"의 총액을 사용한다.
- 카카오(카카오메이커스·카카오톡 쇼핑) 주문 완료 화면에 "주문번호" 라벨이 없고 "장바구니 번호"만 있으면 그 번호를 orderNumber로 쓴다.
  "주문번호"가 함께 보이면 "주문번호"를 쓴다.
- 이미지가 주문 캡쳐가 아닌 경우 모든 필드를 빈 문자열로 반환`;

// 프롬프트·화면 규칙이 달라지면 접두를 올려 옛 오인식 캐시가 새 판독을 가로막지 않게 한다.
// extract4 (결정 230): productOption 칸 추가 — 옛 캐시는 이 칸이 없어 고른 상품 확인(①)이 그 이미지에서 꺼진다.
// extract5 (결정 245): deliveryMemo(배송메세지) 칸 추가 — 옛 캐시는 이 칸이 없어 그 이미지의 배송메세지가 비어 남는다.
// extract6 (결정 300): 네이버의 라벨 없는 배송메모(주소 아래 메모 아이콘 줄) — 옛 캐시는 그 줄을 빈칸으로 들고 있다.
// extract7 (결정 451): 모델 전환(3.5 Flash-Lite) · 카카오 「장바구니 번호」 규칙 · 네이버 주문번호 자릿수 재확인 — 옛 판독을 다시 쓰지 않는다.
// extract9 = extract8 + 판매가 할인/쿠폰 나눠 읽기(instantDiscount·unclassifiedDiscount)
// extract8 (결제금액 규칙 · 2026-12-07): payment 부품 칸(상품금액·배송비·쿠폰·포인트·최종결제) 추가 · 주소는 도로명 하나 — 옛 캐시는 이 칸이 없다.
const EXTRACT_CACHE_VERSION = 'extract9';
// Gemini inline 요청 한도(20MB)에 JSON/프롬프트 여유를 남긴 실제 base64 문자 예산.
const EXTRACT_INLINE_CHAR_BUDGET = 18 * 1024 * 1024;

/* 결정 451: 주문번호 자릿수 재확인.
   실측에서 남은 판독 오류는 거의 다 긴 숫자에서 한 자리가 겹치거나 빠지는 실수였다(네이버 16자리 → 15·17자리).
   네이버 주문번호는 「20」으로 시작하는 16자리 숫자다(운영 제출값 4,646건 · 15·17자리는 90건으로 대부분 입력 실수).
   네이버 화면인데 「20」으로 시작하는 숫자가 16자리가 아니면 주문번호만 한 번 더 읽고, 16자리로 읽힌 경우에만 바꾼다.
   다시 읽기 실패·여전히 다른 자릿수면 처음 값을 그대로 둔다(fail-open — 제출을 막지 않는다). */
function _isNaverStore(store) { return /네이버|naver|스마트스토어/i.test(String(store || '')); }
function _suspiciousOrderNumber(extracted) {
  const raw = String((extracted && extracted.orderNumber) || '').trim();
  if (!raw || !_isNaverStore(extracted.store)) return false;
  const d = raw.replace(/[^0-9]/g, '');
  return /^20/.test(d) && d.length >= 14 && d.length <= 18 && d.length !== 16;
}
const ORDER_NO_RECHECK_PROMPT = `이 네이버 주문 화면 캡처에서 "주문번호" 라벨 옆(또는 아래)의 숫자만 다시 읽으세요.
숫자를 한 자리씩 세면서 옮기고, 같은 숫자가 이어질 때 개수를 특히 확인하세요(네이버 주문번호는 보통 16자리).
"상품주문번호"가 따로 있으면 "주문번호"를 쓰세요. 반드시 {"orderNumber":"숫자"} JSON 하나로만 답하세요.`;
async function _recheckOrderNumber(imagePart) {
  try {
    const { text } = await _runModel([ORDER_NO_RECHECK_PROMPT, imagePart], 'extract_orderno', null, { maxAttempts: 1 });
    const v = JSON.parse(String(text || '').replace(/```json\s*|```/g, '').trim());
    const d = String((v && v.orderNumber) || '').replace(/[^0-9]/g, '');
    return /^20\d{14}$/.test(d) ? d : '';
  } catch (_) { return ''; }
}

/* 결제금액 규칙(2026-12-07) — AI 가 읽은 부품(payment)을 정리하고, 도로명·지번이 한 줄로 붙어 오면 도로명만 남긴다.
   ★ fail-open: 어떤 정리도 실패하면 읽은 그대로 둔다(옛 단일 값 price 가 그대로 쓰인다). */
const _ROAD_JIBUN_RE = /도로명\s*(?:주소)?\s*[:：]?\s*([\s\S]*?)\s*지\s*번\s*(?:주소)?\s*[:：]?\s*[\s\S]*$/;
function _roadAddressOnly(address) {
  const raw = String(address == null ? '' : address);
  const m = _ROAD_JIBUN_RE.exec(raw);
  const road = m ? m[1].trim() : '';
  if (road) return road;
  // 한쪽 라벨만 붙어 온 경우(「지 번 : …」만 보이는 화면) — 라벨만 떼고 주소는 그대로(변환·추정 금지).
  return raw.replace(/^\s*(?:도로명|지\s*번)\s*(?:주소)?\s*[:：]\s*/, '').trim() || raw;
}
function _normalizeExtractedPayment(extracted) {
  try {
    if (!extracted || typeof extracted !== 'object') return;
    if (extracted.payment && typeof extracted.payment === 'object' && !Array.isArray(extracted.payment)) {
      const p = extracted.payment;
      extracted.payment = { itemAmount: p.itemAmount, shippingFee: p.shippingFee, instantDiscount: p.instantDiscount, couponDiscount: p.couponDiscount, unclassifiedDiscount: p.unclassifiedDiscount, pointsUsed: p.pointsUsed, finalPaid: p.finalPaid };
    } else {
      delete extracted.payment;
    }
    if (typeof extracted.address === 'string') extracted.address = _roadAddressOnly(extracted.address);
  } catch (_) { /* 정리 실패 = 읽은 그대로 */ }
}

function _fitExtractionSamples(samples, targetBase64) {
  let remaining = Math.max(0,
    EXTRACT_INLINE_CHAR_BUDGET - Buffer.byteLength(String(targetBase64 || ''), 'utf8') - (64 * 1024));
  const selected = [];
  for (const s of samples) {
    const data = String(s.data || '').replace(/^data:image\/[a-z]+;base64,/, '');
    const size = Buffer.byteLength(data, 'utf8');
    if (size > remaining) continue;
    selected.push({ ...s, data });
    remaining -= size;
  }
  if (selected.length < samples.length) {
    logger.warn(`[Gemini] 주문추출 예시 ${samples.length}장 중 ${selected.length}장만 동봉(요청 크기 예산)`);
  }
  return selected;
}

async function extractOrderFromImage(base64Data, mimeType = 'image/jpeg', opts = {}) {
  if (!_initGemini()) {
    throw new Error('Gemini API가 설정되지 않았습니다. GEMINI_API_KEY 환경변수를 확인하세요.');
  }

  const startTime = Date.now();

  /* 구매캡처 기준이미지(few-shot). 화면 배치와 글꼴을 참고시키되 예시 안의 개인정보를
     결과로 복사하지 않도록 대상 이미지와 명확히 분리한다. key에는 URL 지문이 포함되어
     예시를 추가·교체하면 기존 OCR 캐시가 자동으로 무효화된다. */
  const cleanBase64 = base64Data.replace(/^data:image\/[a-z]+;base64,/, '');
  const requestedSamples = Array.isArray(opts.samples) ? opts.samples.filter(s => s && s.data) : [];
  const samples = _fitExtractionSamples(requestedSamples, cleanBase64);
  const sampleSig = samples.length
    ? crypto.createHash('sha1').update(samples.map(s => s.key || s.label || '').join('|')).digest('hex').slice(0, 12)
    : '';

  // ── 4번: 캐시 확인 ──
  const cacheHash = _getCacheKey(EXTRACT_CACHE_VERSION + ':' + sampleSig + ':' + base64Data);
  const cached = _getFromCache(cacheHash);
  if (cached) {
    const elapsed = Date.now() - startTime;
    logger.info(`[Gemini] 캐시 HIT: ${elapsed}ms (hash=${cacheHash.slice(0, 8)})`);
    return { ...capturePayment.applyToExtracted(cached, opts.paymentSettings), elapsed, cached: true };
  }

  try {
    const imagePart = {
      inlineData: {
        data: cleanBase64,
        mimeType: mimeType || 'image/jpeg',
      },
    };

    // ── 라운드로빈 + 재시도 + 타임아웃 ──
    const parts = [EXTRACT_PROMPT];
    if (samples.length) {
      parts.push(`아래 이미지들은 구매캡처 화면의 레이아웃·글꼴 참고 예시입니다.
예시 속 이름·전화번호·주소·주문번호·금액은 절대 답에 복사하지 마세요.
예시는 필드 위치와 화면 구조를 찾는 기준으로만 사용하고, 반환값은 마지막 [판독 대상 이미지]에서만 읽으세요.`);
      for (const s of samples) {
        parts.push(`[레이아웃 예시] ${s.label || s.key || '구매캡처'}`);
        parts.push({ inlineData: {
          data: s.data,
          mimeType: s.mimeType || 'image/jpeg',
        } });
      }
      parts.push('― 여기까지는 참고 예시이며 추출 대상이 아닙니다. ―');
    }
    parts.push(`[판독 대상 이미지]
이 마지막 이미지의 글자를 확대해 한 글자씩 재확인하세요. 특히 수취인 이름은 비슷한 한글(남/낭, 혜/해 등)을 문맥으로 고치지 말고 실제 획 모양을 기준으로 두 번 확인하세요.`);
    parts.push(imagePart);
    const { text, key: usedKey } = await _runModel(parts, 'extract');

    // 빈 응답 가드: thinking 이 토큰을 다 먹거나 잘리면 text 가 빈 문자열로 온다.
    // 이 경우 ok:true 로 위장(전 필드 공란)하면 "분석 완료인데 추출 실패"가 되므로 명시적 에러.
    if (!text || !text.trim()) {
      throw new Error('AI 응답이 비어 있습니다 (출력 토큰 초과/잘림 추정). 다시 시도해주세요.');
    }

    // JSON 파싱 (마크다운 코드블록 제거)
    const jsonStr = text.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
    let extracted;
    try {
      extracted = JSON.parse(jsonStr);
    } catch (parseErr) {
      logger.warn(`[Gemini] JSON 파싱 실패 (응답길이=${text.length})`);
      // 부분 파싱 시도
      extracted = _fallbackParse(text);
    }

    // 결제금액 부품·주소 정리(캐시에는 읽은 값만 둔다 — 계산은 호출마다 · 결제금액 규칙 2026-12-07)
    _normalizeExtractedPayment(extracted);

    // 결정 451: 네이버 주문번호 자릿수가 어긋나면 주문번호만 한 번 더 읽는다(16자리로 읽힐 때만 교체 · 실패는 처음 값 유지).
    if (_suspiciousOrderNumber(extracted)) {
      const fixed = await _recheckOrderNumber(imagePart);
      logger.warn(`[Gemini] 네이버 주문번호 자릿수 이상(${String(extracted.orderNumber).replace(/[^0-9]/g, '').length}자리) → 다시 읽기 ${fixed ? '16자리로 교체' : '실패, 처음 값 유지'}`);
      if (fixed) extracted.orderNumber = fixed;
    }

    // 핵심 필드가 전부 공란이면 추출 실패로 간주 — 빈 결과를 성공/캐시로 남기지 않는다.
    const _v = k => String(extracted[k] || '').trim();
    const allBlank = !['orderNumber', 'recipient', 'phone', 'address', 'price'].some(_v);
    // ★ 결정 232: 상품만 찍힌(잘린) 캡처도 상품 판독 용도로는 쓸모가 있다 — 그 호출부만 opts.allowProductOnly 로 허용.
    //   기본(리뷰어 제출 경로)은 종전 그대로 실패. 상품만 있는 결과는 캐시에 넣지 않는다(같은 사진의 기본 호출이 성공으로 읽지 않게).
    const productOnly = allBlank && opts.allowProductOnly === true && (_v('productName') || _v('productOption'));
    /* ★ 결정 288: 구매캡처 **두 번째 장**은 화면 아래쪽(배송메세지·상품)만 찍혀 핵심 칸이 전부 비는 게 정상이다 —
       그 호출만 opts.allowSecondCapture 로 배송메세지·상품만 있는 결과를 허용한다(캐시에는 넣지 않는다 · 아래 productOnly 와 같은 규칙). */
    const secondOnly = allBlank && opts.allowSecondCapture === true && (_v('deliveryMemo') || _v('productName') || _v('productOption'));
    if (allBlank && !productOnly && !secondOnly) {
      logger.warn(`[Gemini] 추출 결과 전 필드 공란 (key=${usedKey}, 응답길이=${text.length})`);
      throw new Error('주문 정보를 인식하지 못했습니다. 주문 캡처 이미지가 맞는지 확인 후 다시 시도해주세요.');
    }

    const elapsed = Date.now() - startTime;
    logger.info(`[Gemini] 이미지 분석 완료: ${elapsed}ms, key=${usedKey}, 추출필드=${Object.values(extracted).filter(Boolean).length}`);

    const finalResult = { ok: true, ...extracted };

    // ── 4번: 결과 캐시 저장 (성공한 결과만 · 상품만 있는 결과는 제외 — 결정 232) ──
    if (!productOnly && !secondOnly) _putToCache(cacheHash, finalResult);

    return { ...capturePayment.applyToExtracted(finalResult, opts.paymentSettings), elapsed };
  } catch (err) {
    const elapsed = Date.now() - startTime;
    logger.error(`[Gemini] 이미지 분석 실패 (${elapsed}ms, 오류=${_errorSummary(err)})`);
    throw err;
  }
}

// ═══════════════════════════════════════════════════════════
// 2. 주소 동일인 비교 (NC 모드: 네이버 vs 쿠팡)
// ═══════════════════════════════════════════════════════════

const VERIFY_PROMPT = `당신은 온라인 쇼핑몰 주문 정보를 비교하는 전문가입니다.

아래 두 쇼핑몰의 주문 정보를 비교하여 **동일인의 주문인지** 판단해주세요.

[네이버 주문]
- 수취인: {naverRecipient}
- 전화번호: {naverPhone}
- 주소: {naverAddress}

[쿠팡 주문]
- 수취인: {coupangRecipient}
- 전화번호: {coupangPhone}
- 주소: {coupangAddress}

판단 기준:
1. 이름이 동일하거나 유사한가 (한 글자 차이, 닉네임 등 허용)
2. 전화번호가 동일한가 (하이픈 유무 무시, 뒷 8자리 일치 시 동일)
3. 주소가 동일한 장소인가 (표기 차이 허용: 아파트명 약칭, 층/호 표기 등)

반드시 아래 JSON 형식으로만 응답하세요:
{
  "isSamePerson": true 또는 false,
  "confidence": 0.0~1.0 사이 확신도,
  "reason": "판단 근거 한 줄 요약"
}`;

/**
 * 제출 이미지 형식 판별 — 리뷰 캡처인지 현금영수증인지(3단계 AI 검수).
 *
 * 리뷰 슬롯에 영수증을, 영수증 슬롯에 리뷰를 올리는 실수를 제출 시점에 잡는다.
 * ★ fail-open 원칙: 판별 실패·저확신은 **제출을 막지 않는다**(라이브 핫패스 보호).
 *   오탐으로 정당한 제출이 차단되는 쪽이 막으려던 사고보다 나쁘다.
 *
 * @returns {{kind:'review'|'receipt'|'purchase_confirm'|'order_capture'|'other', confidence:number,
 *            businessNo:string, amount:number, reason:string, elapsed:number, cached?:boolean}}
 */
async function classifySubmissionImage(base64Data, mimeType = 'image/jpeg', opts = {}) {
  if (!_initGemini()) throw new Error('Gemini API가 설정되지 않았습니다.');
  const startTime = Date.now();
  /* ★★ 예시이미지(few-shot) — `opts.samples = [{label, data, mimeType}]`
     "이런 화면이 정상 리뷰"의 실물을 함께 보여줘 채널 판별 정확도를 올린다.
     ★ 캐시 키에 **예시 지문을 반드시 섞는다** — 안 그러면 예시를 등록·교체해도
       옛 판정이 계속 히트해 등록이 무의미해진다.
     ★ 호출부는 **모두 같은 samples 를 넘겨야 한다** — 한쪽만 넘기면 캐시 키가 갈려
       같은 이미지에 AI 콜이 두 번 나간다(review-upload 의 verifyCapture ↔ 검수). */
  const samples = Array.isArray(opts.samples) ? opts.samples.filter(s => s && s.data) : [];
  const sampleSig = samples.length
    ? crypto.createHash('sha1').update(samples.map(s => s.key || s.label || '').join('|')).digest('hex').slice(0, 12)
    : '';

  // 같은 파일 재업로드·재시도는 캐시로 상각(extractOrderFromImage와 같은 저장소, 키에 용도 접두)
  // ★ 접두 'classify7:' (kind 에 order_cancel(주문취소) 이 추가됐다 — 옛 캐시는 새 종류를
  //   모른 채 히트하므로 접두 상향이 필수).
  //   그 이전 6 (사용자 확정 2026-08-23 — 구매확정 작업의 증빙 범위를 넓혔다:
  //   "구매확정" 글자도 적립 완료도 없는 **리뷰 작성 대기 화면**(작성기한·리뷰쓰기 유도)까지
  //   구매확정 이후 단계로 인정한다. ⚠ 그 대신 "실제로 구매확정을 눌렀는가"는 더 이상 화면으로
  //   검증되지 않는다(사용자가 대가를 알고 고른 완화 — CLAUDE.md 참조).
  //   그 이전 'classify5:' (purchase_confirm 판정 기준을 넓혔다 — "구매확정" 글자가 없어도
  //   구매확정을 눌러야만 나오는 완료 신호(네이버페이 적립 완료 안내)를 인정한다.
  //   **판정 기준을 바꾸면 접두를 반드시 올린다** — 안 올리면 같은 이미지의 옛 판정이 캐시에서
  //   그대로 히트해 프롬프트 수정이 조용히 무효가 된다).
  //   그 이전 4 (자동 분류에서 kind 에 order_capture 가 추가돼 한 번 더 올렸다 —
  //   옛 캐시는 새 종류를 모른 채 히트하므로 접두 상향이 필수. 087 2차와 같은 규율).
  //   그 이전 'classify3:' (087 2차에서 kind 에 purchase_confirm 이 추가돼 올렸다).
  //   옛 접두를 그대로 쓰면 새 종류를 모르는 판정이 히트한다. 원래 이유: 응답에 channel/reviewText 등이 추가됐다. 옛 접두를 그대로 쓰면
  //   배포 직후 옛 캐시(새 필드 없음)가 히트해 채널이 undefined 인 판정이 나간다.
  //   이 캐시는 **첨부 시점 1차 필터 → 제출 시점 2차 검수** 사이의 재사용이 핵심이라
  //   (같은 이미지 = 같은 해시) AI 콜이 사실상 늘지 않는다.
  const cacheHash = _getCacheKey('classify7:' + sampleSig + ':' + base64Data);
  const cached = _getFromCache(cacheHash);
  if (cached) return { ...cached, elapsed: Date.now() - startTime, cached: true };

  const cleanBase64 = base64Data.replace(/^data:image\/[a-z]+;base64,/, '');
  const imagePart = { inlineData: { data: cleanBase64, mimeType: mimeType || 'image/jpeg' } };
  // ★★ kind 판정 기준 3줄은 **한 글자도 바꾸지 않는다** — 이 콜은 기존 슬롯 검수
  //   (captureVerify.verifyCapture → capture_mismatch 알림)가 그대로 쓰고 있어,
  //   기준을 손대면 오래 검증된 판정이 조용히 달라진다. 아래는 **필드 추가만**.
  const prompt = `이 이미지가 무엇인지 판별해 JSON으로만 답하세요.

kind 판정 기준:
- "review": 쇼핑몰 리뷰 화면. 별점(★), 리뷰 본문, 상품평 목록, "리뷰 작성 완료" 같은 UI가 보임.
- "receipt": 현금영수증/결제 영수증. 국세청, 현금영수증, 승인번호, 사업자등록번호, 지출증빙, 거래일시 중 하나 이상이 보임.
- "purchase_confirm": 구매확정 완료 화면, 또는 구매확정 이후 단계임을 보여주는 주문 화면. 다음 중 하나라도 보이면 purchase_confirm 이다: (a) "구매확정" 문구와 함께 완료됨을 나타내는 표시(구매확정 완료, 구매확정됨, 확정일시, 구매확정 버튼이 비활성/완료 상태) (b) 적립이 이미 완료되었다는 표시 — 예: 네이버페이 주문/결제 화면(orders.pay.naver.com)의 "N원 적립되었어요" (c) 그 주문에 대한 리뷰 작성 대기 화면 — 상품과 함께 리뷰 작성기한("작성기한", "D-14")이나 "리뷰쓰기"·"리뷰 쓰고 N원 받기" 같은 리뷰 작성 유도가 보이는 마이쇼핑·주문내역 화면. 별점·리뷰 본문은 없어도 된다.
- "order_cancel": 주문이 취소된 화면. "취소완료", "주문취소", "취소 신청", "취소된 주문"처럼 그 주문이 취소되었음을 나타내는 표시가 주문 상세·주문내역 화면에 보인다. 리뷰어가 작업을 취소한 신호다.
- "order_capture": 구매캡처(주문/결제 내역) 화면. 주문번호·결제금액·배송지·주문상품 목록이 보이는 주문 상세/주문 완료/결제 내역 화면. 별점·리뷰 본문이 없고, 위 purchase_confirm 의 (a)(b)(c) 중 어느 것도 보이지 않는다(하나라도 보이면 purchase_confirm, 취소 표시가 보이면 order_cancel).
- "other": 둘 다 아님(상품 사진, 주문내역, 빈 화면 등).

channel 판정 기준 (kind가 "review"일 때만, 확실하지 않으면 빈 문자):
- "coupang": 주황색 별점 · "판매자:" 표기 · "도움 N | 랭킹 N등" · "리뷰 작성/작성한 리뷰" 탭 · 사이즈·색상·평소 사이즈·키 속성표
- "naver": 빨간 별점 옆에 숫자 · "[스마트스토어]" · "수량: N" · 우측 "수정" 버튼 · 하단 네이버 탭바(홈·카테고리·검색·마이쇼핑)
- "kakao": 헤더 "후기" · "작성 목록 / 작성 대기 목록" 탭 · 초 단위 날짜(2026-07-16 22:10:11) · "♡ 좋아요 N명"
- "oliveyoung": 하단 탭바의 "올영매장" · 회원등급 뱃지(BABY/PINK/GOLD/BLACK OLIVE) · 속성 평가표(보습력·끈적임·향) · "도움이 돼요" · "신고하기"

이미지에서 읽히는 대로 함께 채우세요(없으면 빈 값):
- productName: 화면에 보이는 상품명 (최대 200자)
- reviewText: 리뷰 본문 전문 (최대 500자)
- authorMask: 작성자 표시 이름 (예 "김**")
- signals: 위 판정의 근거가 된 화면 속 문구·요소 (최대 5개 문자열)

JSON 형식:
{"kind":"review|receipt|purchase_confirm|order_capture|order_cancel|other","confidence":0.0~1.0,"channel":"coupang|naver|kakao|oliveyoung 또는 빈문자","device":"pc|mobile 또는 빈문자","productName":"","reviewText":"","authorMask":"","signals":[],"businessNo":"사업자등록번호(없으면 빈문자)","amount":금액숫자(없으면 0),"reason":"한 문장 근거"}`;

  try {
    // 예시가 있으면 **먼저** 보여주고(라벨과 함께) 마지막에 판별 대상을 준다 —
    // 순서가 뒤섞이면 모델이 어느 것이 판별 대상인지 헷갈린다.
    const parts = [];
    if (samples.length) {
      // ★ 예시의 종류에 맞는 안내문을 준다 — 현금영수증 예시를 "정상 리뷰 화면의 예시"라고
      //   소개하면 모델이 그 화면을 review 로 몰아 판정한다(막으려던 것보다 큰 오판).
      //   ★ 리뷰 예시만 있는 경우의 문장은 **한 글자도 바꾸지 않는다**(기존 판정 보존).
      const _kinds = new Set(samples.map(s => s.kind || 'review'));
      parts.push(
        _kinds.has('receipt') && _kinds.size === 1
          ? '아래는 정상 현금영수증 화면의 예시입니다. 이 생김새를 참고해 판별하세요.'
          : _kinds.size > 1
            ? '아래는 정상 화면의 예시입니다(라벨에 종류가 적혀 있습니다). 이 생김새를 참고해 판별하세요.'
            : '아래는 정상 리뷰 화면의 예시입니다. 이 생김새를 참고해 판별하세요.');
      for (const s of samples) {
        parts.push(`[예시] ${s.label || s.key || ''}`);
        parts.push({ inlineData: { data: String(s.data).replace(/^data:image\/[a-z]+;base64,/, ''), mimeType: s.mimeType || 'image/jpeg' } });
      }
      parts.push('― 여기까지 예시입니다. 이제 아래 이미지를 판별하세요. ―');
    }
    parts.push(prompt, imagePart);
    let { text } = await _runModel(parts, 'classify');
    if (!text || !text.trim()) throw new Error('AI 응답이 비어 있습니다.');
    let p;
    try {
      p = JSON.parse(text.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim());
    } catch (parseErr) {
      // 결정 451: 3.5 Flash-Lite 가 드물게(실측 53장 중 1번) 깨진 JSON(잘못된 \u 이스케이프)을 낸다 — 한 번만 다시 묻는다.
      logger.warn(`[Gemini] classify JSON 파싱 실패 → 한 번 다시 판별 (응답길이=${text.length})`);
      ({ text } = await _runModel(parts, 'classify_retry'));
      p = JSON.parse(String(text || '').replace(/```json\s*/g, '').replace(/```\s*/g, '').trim());
    }
    const kind = ['review', 'receipt', 'purchase_confirm', 'order_capture', 'order_cancel', 'other'].includes(p.kind) ? p.kind : 'other';
    const CH = ['coupang', 'naver', 'kakao', 'oliveyoung'];
    const out = {
      kind,
      confidence: Math.max(0, Math.min(1, Number(p.confidence) || 0)),
      businessNo: String(p.businessNo || '').replace(/[^0-9]/g, ''),
      amount: Math.max(0, parseInt(String(p.amount).replace(/[^0-9]/g, ''), 10) || 0),
      reason: String(p.reason || '').slice(0, 200),
      // ── 이하 추가 필드(기존 소비처는 읽지 않으므로 동작 불변) ──
      channel: CH.includes(p.channel) ? p.channel : '',
      device: ['pc', 'mobile'].includes(p.device) ? p.device : '',
      productName: String(p.productName || '').slice(0, 200),
      reviewText: String(p.reviewText || '').slice(0, 500),
      authorMask: String(p.authorMask || '').slice(0, 60),
      signals: Array.isArray(p.signals) ? p.signals.slice(0, 5).map(s => String(s).slice(0, 80)) : [],
    };
    _putToCache(cacheHash, out);
    return { ...out, elapsed: Date.now() - startTime };
  } catch (err) {
    logger.warn(`[Gemini] classify 실패: ${err.message}`);
    throw err;
  }
}

async function verifyAddressMatch(naverInfo, coupangInfo) {
  if (!_initGemini()) {
    throw new Error('Gemini API가 설정되지 않았습니다.');
  }

  const startTime = Date.now();

  try {
    const prompt = VERIFY_PROMPT
      .replace('{naverRecipient}', naverInfo.recipient || '')
      .replace('{naverPhone}', naverInfo.phone || '')
      .replace('{naverAddress}', naverInfo.address || '')
      .replace('{coupangRecipient}', coupangInfo.recipient || '')
      .replace('{coupangPhone}', coupangInfo.phone || '')
      .replace('{coupangAddress}', coupangInfo.address || '');

    // ── 라운드로빈 + 재시도 + 타임아웃 ──
    const { text } = await _runModel(prompt, 'verify');

    const jsonStr = text.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
    let parsed;
    try {
      parsed = JSON.parse(jsonStr);
    } catch (parseErr) {
      logger.warn(`[Gemini] 주소비교 JSON 파싱 실패 (응답길이=${text.length})`);
      parsed = { isSamePerson: false, confidence: 0, reason: 'AI 응답 파싱 실패' };
    }

    const elapsed = Date.now() - startTime;
    logger.info(`[Gemini] 주소비교 완료: ${elapsed}ms, 동일인=${parsed.isSamePerson}, 확신도=${parsed.confidence}`);

    return {
      ok: true,
      isSamePerson: !!parsed.isSamePerson,
      confidence: parsed.confidence || 0,
      reason: parsed.reason || '',
      elapsed,
    };
  } catch (err) {
    const elapsed = Date.now() - startTime;
    logger.error(`[Gemini] 주소비교 실패 (${elapsed}ms, 오류=${_errorSummary(err)})`);
    throw err;
  }
}

// ═══════════════════════════════════════════════════════════
// 헬퍼: JSON 파싱 실패 시 텍스트에서 키-값 추출 시도
// ═══════════════════════════════════════════════════════════

function _fallbackParse(text) {
  const result = {
    orderNumber: '', recipient: '', phone: '', address: '',
    price: '', orderer: '', productName: '', productOption: '', orderDate: '', store: '', deliveryMemo: '',
  };

  const patterns = {
    orderNumber: /["']?orderNumber["']?\s*:\s*["']([^"']+)["']/i,
    recipient:   /["']?recipient["']?\s*:\s*["']([^"']+)["']/i,
    phone:       /["']?phone["']?\s*:\s*["']([^"']+)["']/i,
    address:     /["']?address["']?\s*:\s*["']([^"']+)["']/i,
    price:       /["']?price["']?\s*:\s*["']([^"']+)["']/i,
    orderer:     /["']?orderer["']?\s*:\s*["']([^"']+)["']/i,
    productName: /["']?productName["']?\s*:\s*["']([^"']+)["']/i,
    productOption: /["']?productOption["']?\s*:\s*["']([^"']+)["']/i,
    orderDate:   /["']?orderDate["']?\s*:\s*["']([^"']+)["']/i,
    store:       /["']?store["']?\s*:\s*["']([^"']+)["']/i,
    deliveryMemo: /["']?deliveryMemo["']?\s*:\s*["']([^"']+)["']/i,   // 결정 245
  };

  for (const [key, regex] of Object.entries(patterns)) {
    const match = text.match(regex);
    if (match) result[key] = match[1].trim();
  }

  return result;
}

// ═══════════════════════════════════════════════════════════
// 3. 이상로그 자연어 보강 — 에러를 관리자용 한 문장(한국어)으로 풀이
//    (errorLog.service 의 ERRORLOG_AI_ENRICH 토글에서 호출)
//    실패/미설정 시 null 반환 → 호출부는 템플릿 문장을 그대로 유지
// ═══════════════════════════════════════════════════════════
async function explainErrorKo({ flow, step, message, code } = {}) {
  try {
    if (!_initGemini()) return null;
    const prompt = `너는 웹 서비스 운영 담당자에게 장애 원인을 알려주는 한국어 도우미다.
아래 서버 에러를 비개발자 관리자도 이해할 수 있도록 "무엇이 / 어디서 / 왜" 가 드러나는 한 문장으로 풀이하라.
- 한국어 1문장, 80자 이내, 추측은 단정하지 말고 "~로 보입니다" 식으로.
- 기능: ${flow || '미상'} / 단계: ${step || '미상'} / 코드: ${code || '없음'}
- 원본 에러: ${String(message || '').slice(0, 400)}
반드시 JSON 으로만 답하라: {"explanation": "..."}`;

    const { text } = await _runModel([{ text: prompt }], '[ErrorExplain]');
    let obj;
    try {
      obj = JSON.parse(text);
    } catch (_) {
      const m = text && text.match(/"explanation"\s*:\s*"([^"]+)"/);
      obj = m ? { explanation: m[1] } : null;
    }
    const out = obj && typeof obj.explanation === 'string' ? obj.explanation.trim() : '';
    return out ? out.slice(0, 200) : null;
  } catch (err) {
    logger.warn(`[Gemini] 이상로그 보강 실패(무시): ${err.message}`);
    return null;
  }
}

// ═══════════════════════════════════════════════════════════
// 3-b. 슬래시양식 복원 (외부모집 구매양식 관리자 수동제출)
//   규칙 기반 보정(utils/slashForm.js)이 못 푼 줄만 여기로 온다 — 순서가 뒤섞였거나,
//   라벨이 붙었거나, 목록에 없는 은행명이거나, 구분자가 슬래시가 아닌 경우 등.
//   ★ fail-open: 미설정·오류·형식불명은 null → 호출부가 원래 오류 메시지로 되돌아간다.
//   ★ 값을 **지어내지 않는다** — 없는 칸은 빈 문자열로 두게 해서, 사람이 채우도록 남긴다.
// ═══════════════════════════════════════════════════════════
async function repairSlashFormLine(rawLine) {
  try {
    if (!_initGemini()) return null;
    const line = String(rawLine || '').trim().slice(0, 500);
    if (!line) return null;

    const prompt = `너는 한국 이커머스 리뷰 캠페인의 구매양식 한 줄을 정해진 9개 항목으로 나누는 도우미다.

항목 순서(고정): 리뷰어 / 수취인 / 아이디 / 전화번호 / 주소 / 은행 / 계좌번호 / 예금주 / 결제금액

규칙:
- 입력에는 구분자(/)가 빠졌거나, 항목 순서가 어긋났거나, 라벨이 섞여 있을 수 있다. 값의 의미로 판단해 제자리에 넣어라.
- **입력에 없는 값을 지어내지 마라.** 알 수 없는 항목은 반드시 빈 문자열 ""로 둬라.
- 값은 입력 원문 그대로 옮겨라(맞춤법·주소를 고치지 마라). 전화번호의 하이픈만 정리해도 된다.
- 리뷰어와 수취인이 같은 사람이면 둘 다 같은 이름을 넣어라. 한쪽만 있으면 나머지는 "".
- 결제금액은 숫자만(콤마·"원" 제거).

입력: ${line}

반드시 JSON 으로만 답하라:
{"reviewerName":"","recipient":"","userId":"","phone":"","address":"","bank":"","account":"","depositor":"","price":"","confident":true}
confident 는 9칸을 자신 있게 나눴으면 true, 추측이 섞였으면 false.`;

    const { text } = await _runModel([{ text: prompt }], '[SlashRepair]');
    let obj;
    try { obj = JSON.parse(text); }
    catch (_) {
      const m = text && text.match(/\{[\s\S]*\}/);
      if (!m) return null;
      try { obj = JSON.parse(m[0]); } catch (_2) { return null; }
    }
    if (!obj || typeof obj !== 'object') return null;

    // 최소 신뢰선 — 사람 이름과 전화가 없으면 쓸모가 없다(빈 값으로 접수되면 더 나쁘다)
    const s = k => String(obj[k] == null ? '' : obj[k]).trim();
    if (!s('recipient') && !s('reviewerName')) return null;
    if (!s('phone')) return null;
    return {
      reviewerName: s('reviewerName') || s('recipient'),
      recipient: s('recipient') || s('reviewerName'),
      userId: s('userId'), phone: s('phone'), address: s('address'),
      bank: s('bank'), account: s('account'), depositor: s('depositor'),
      price: s('price'),
      confident: obj.confident !== false,
    };
  } catch (err) {
    logger.warn(`[Gemini] 슬래시양식 복원 실패(무시): ${err.message}`);
    return null;
  }
}

/**
 * 문자 문안용 짧은 상품 이름 추천(작업보드 리뷰 독촉 단문 · 사용자 확정 2026-10-01).
 * ★ 원문에 없는 단어를 지어내지 않는다 · 실패·미설정은 null(호출부가 상품명 자리를 비워 둔다).
 */
async function suggestShortProductName(productName, taskName) {
  try {
    if (!_initGemini()) return null;
    const src = String(productName || '').trim().slice(0, 300);
    const task = String(taskName || '').trim().slice(0, 120);
    if (!src && !task) return null;
    const prompt = `아래는 리뷰 체험단 작업의 상품명이다. 리뷰어에게 보내는 짧은 문자에 넣을 "짧은 상품 이름"을 하나 만들어라.

규칙:
- 한글 6글자 이내(영문·숫자는 2개가 한글 1글자). 짧을수록 좋다. 띄어쓰기 없이.
- 리뷰어가 어떤 상품인지 바로 알아볼 수 있는 핵심 품목 이름(예: "유산균", "수딩선크림", "탈취제").
- 용량·개수·가격·옵션·URL·괄호 내용은 빼라. 브랜드는 짧고 그 자체가 핵심일 때만.
- **원문(상품명·작업 이름)에 없는 단어를 지어내지 마라.** 원문 단어를 줄이거나 고르는 것만 허용.
- 작업 이름은 담당자가 붙인 이름이라 "날짜)브랜드_품목 N건" 꼴이다 — 그 품목 부분이 좋은 힌트다.
- "시트", "체험단", "양식", 연도·차수처럼 상품이 아닌 말은 쓰지 마라. 상품명이 그런 말뿐이면 작업 이름에서 골라라.
- 어느 쪽에서도 상품을 알 수 없으면 name 을 빈 문자열로 둬라.

상품명: ${src || '(없음)'}
작업 이름: ${task || '(없음)'}

반드시 JSON 으로만 답하라: {"name":""}`;
    const { text } = await _runModel([{ text: prompt }], '[ShortProductName]');
    let obj;
    try { obj = JSON.parse(text); }
    catch (_) { const m = text && text.match(/\{[\s\S]*\}/); if (!m) return null; try { obj = JSON.parse(m[0]); } catch (_2) { return null; } }
    const name = obj && typeof obj.name === 'string' ? obj.name.trim() : '';
    return name || null;
  } catch (err) {
    logger.warn(`[Gemini] 짧은 상품명 추천 실패(무시): ${err.message}`);
    return null;
  }
}

// ═══════════════════════════════════════════════════════════
// 4. 오류디버깅 다중 에이전트 분석 — 레드팀/블루팀/감독관/예방가드/결정자
//    (errorDebug.service 의 "오류검증 및 분석"에서 호출)
//    ★ 실제 코드를 수정하거나 운영 작업을 재현하지 않는다(정적 분석 + 추론만).
//    실패/미설정 시 null 반환 → 호출부가 규칙기반 fallback 으로 대체.
// ═══════════════════════════════════════════════════════════
async function analyzeErrorAgents(p = {}) {
  try {
    if (!_initGemini()) return null;
    const safe = (v, n) => String(v == null ? '' : v).slice(0, n);
    const prompt = `너는 리뷰웹시스템의 "오류 디버깅 다중 에이전트"다.
아래 수집된 오류 1건을 즉시 수정하지 말고, 역할을 분리해 분석하라.
규칙:
- 실제 코드 수정이나 운영 작업(저장/삭제/발송/결제/상태변경/외부 API 실행)을 재현하지 않는다. 정적 추론만.
- mutating(쓰기) 요청이거나 보호대상(리뷰주문/결제/계정/외부API/대량작업)이면 자동 재현은 차단(blocked)으로 본다.
- 추측은 단정하지 말고 한국어로 간결히. 모든 텍스트는 한국어.

[오류 입력]
- 오류범주(category): ${safe(p.category, 40)}
- 심각도(severity): ${safe(p.severity, 20)}
- 기능/단계: ${safe(p.flow_ko, 40)} / ${safe(p.step_ko, 40)}
- 발생화면/위치(source): ${safe(p.source, 40)}
- HTTP: ${safe(p.method, 10)} ${safe(p.path, 120)} ${safe(p.statusCode, 8)}
- 한글요약(message_ko): ${safe(p.message_ko, 200)}
- 원본오류(message_raw): ${safe(p.message_raw, 400)}
- 오류코드: ${safe(p.error_code, 60)}
- 발생횟수: ${safe(p.occurrence_count, 12)}
- 쓰기요청 여부(mutating): ${p.mutating ? '예' : '아니오'}
- 보호대상 관련(protected): ${p.protected ? '예' : '아니오'}
- 자동재현 안전(repro_safe): ${p.repro_safe ? '예' : '아니오'}

반드시 아래 JSON 스키마로만 답하라(키 누락 금지):
{
  "verify": {"verdict":"likely_reproducible|not_reproduced_static|likely_resolved_by_other_change|blocked","evidence":"근거 1~2문장","next_action":"다음 처리 방향"},
  "red_team": {"conditions":"발생 조건","user_impact":"사용자 피해","data_risk":"방치 시 데이터/상태 문제","recurrence":"재발 조건"},
  "blue_team": {"input_validation":"입력검증 방어","exception_handling":"예외처리","state_guard":"상태전이 방어","idempotency":"중복실행 방지","external_api":"외부 API 실패 처리","regression_tests":"회귀 테스트"},
  "supervisor": {"overreach":"원인분석 과한지","scope":"수정범위 적정성","symptom_vs_cause":"증상만 막는지","side_effects":"정상흐름 영향","narrowest_fix":"가장 좁고 안전한 해결책"},
  "prevention_guard": {"affected_screens":"영향 화면","affected_apis":"영향 API","data_flows":"영향 데이터 흐름","external_impact":"외부 연동 영향","new_risks":"새로 생길 오류","blockers":["구현 전 차단 조건(없으면 빈 배열)"],"must_verify":["필수 검증 항목(최소 1개)"],"safe_to_implement":true},
  "decider": {"verdict":"implement|implement_after_preflight|needs_more_context|ignore","reason":"판정 근거"},
  "preflight": ["implement_after_preflight 시 사전 확인 항목(아니면 빈 배열)"],
  "go_no_go": "진행/중단 기준(implement_after_preflight 시 필수)",
  "fix_scope": "수정 범위",
  "test_plan": "테스트 계획",
  "residual_risk": "잔여 위험",
  "summary_ko": "한 줄 요약"
}`;

    const { text } = await _runModel([{ text: prompt }], '[ErrorAgents]', { maxOutputTokens: 2048 });
    let obj = null;
    try { obj = JSON.parse(text); }
    catch (_) {
      const m = text && text.match(/\{[\s\S]*\}/);
      if (m) { try { obj = JSON.parse(m[0]); } catch (_) { obj = null; } }
    }
    return obj && typeof obj === 'object' ? obj : null;
  } catch (err) {
    logger.warn(`[Gemini] 오류 에이전트 분석 실패(무시): ${err.message}`);
    return null;
  }
}

/**
 * 구조화 JSON 한 번 생성 — 응답 모양(responseSchema)을 고정해 받는다. 실패는 throw(호출부가 사람 말로 바꾼다).
 * ★ 받은 글(prompt)은 로그에 남기지 않는다 — _runModel 은 오류 요약(이름·상태)만 남긴다.
 */
async function generateStructuredJson(prompt, opts = {}) {
  const gen = { maxOutputTokens: opts.maxOutputTokens || 8192 };
  if (opts.responseSchema) gen.responseSchema = opts.responseSchema;
  const { text } = await _runModel([{ text: String(prompt || '') }], opts.label || '[StructuredJson]', gen,
    { timeoutMs: opts.timeoutMs, maxAttempts: opts.maxAttempts, systemInstruction: opts.systemInstruction });
  return text;
}

// ═══════════════════════════════════════════════════════════
// ★★ 결정 412 — 네이버예약리뷰 캡처 판독(예약내역 · 방문 리뷰)
//   새 제공자·새 모델 없음 — 위 _runModel(같은 MODEL_NAME·GEN_CONFIG·키 라운드로빈·시간 제한·재시도)과
//   같은 이미지 캐시(_extractCache)를 그대로 쓴다. 상품 리뷰 판별(classifySubmissionImage)의 kind 기준은 건드리지 않는다
//   (예약 화면 전용 프롬프트를 따로 둔다 — 그 기준 3줄은 기존 슬롯 검수가 쓰고 있다).
//   판정(맞다/다르다/모른다)은 여기서 하지 않는다 — bookingCaptureCheck.service 한 곳(읽기만 여기).
// ═══════════════════════════════════════════════════════════
const BOOKING_PROMPTS = {
  reservation: `[네이버 예약내역 판독]
이 이미지는 리뷰어가 네이버 예약(booking.naver.com · 네이버 지도/플레이스 예약)으로 매장을 예약한 뒤 올린 예약내역 캡처여야 합니다.
화면에 보이는 글자만 그대로 옮기세요. 추정하거나 고치지 말고, 보이지 않는 칸은 빈 값으로 두세요.

screen 판정:
- "naver_booking": 네이버 예약 상세/예약 완료/예약 내역 화면(예약번호·이용일시·업체명·결제정보 중 둘 이상이 보임)
- "other": 그 밖의 화면(쇼핑 주문내역, 리뷰 화면, 다른 예약 앱, 빈 화면 등)

JSON 으로만 답하세요:
{"screen":"naver_booking|other","confidence":0.0~1.0,"cancelled":true 또는 false(예약취소·취소완료 표시가 보이면 true),
 "placeName":"업체명/매장명 그대로","visitDate":"이용일(방문일) 날짜 글자 그대로 — 연도가 보이면 연도까지","visitTime":"이용 시각 그대로",
 "reservationNo":"예약번호 그대로","amount":"실제 결제금액(총 결제금액) 숫자 — 없으면 빈 값","reason":"한 문장 근거"}`,
  review: `[네이버 플레이스 방문자 리뷰 판독]
이 이미지는 리뷰어가 매장 방문 뒤 남긴 네이버 플레이스(네이버 지도) 방문자 리뷰 캡처여야 합니다.
화면에 보이는 글자만 그대로 옮기세요. 추정하거나 고치지 마세요.

screen 판정:
- "naver_place_review": 네이버 플레이스/네이버 지도의 방문자 리뷰(매장 이름, 방문 리뷰 본문 또는 키워드 리뷰, "방문일"·"N번째 방문"·"예약"·"영수증" 표시 등)
- "other_review": 매장 방문 리뷰가 아닌 다른 리뷰(쇼핑 상품 리뷰, 다른 앱의 리뷰, 블로그 글 등)
- "other": 리뷰가 아닌 화면

JSON 으로만 답하세요:
{"screen":"naver_place_review|other_review|other","confidence":0.0~1.0,"placeName":"리뷰를 남긴 매장 이름 그대로",
 "authorMask":"작성자 표시 이름 그대로","visitDate":"방문일 글자 그대로","reason":"한 문장 근거"}`,
};
// 프롬프트·화면 규칙이 달라지면 숫자를 올린다(옛 판독이 캐시에서 새 규칙을 가로막지 않게).
const BOOKING_CACHE_VERSION = 'booking1';

/**
 * 예약리뷰 캡처 판독 — `opts.purpose` = 'reservation'(예약내역, 기본) | 'review'(방문 리뷰).
 * 실패는 throw(호출부 bookingCaptureCheck 가 「모름」으로 기록한다 — 막지 않는다).
 */
async function readBookingCapture(base64Data, mimeType = 'image/jpeg', opts = {}) {
  const purpose = opts.purpose === 'review' ? 'review' : 'reservation';
  if (!_initGemini()) throw new Error('Gemini API가 설정되지 않았습니다.');
  const startTime = Date.now();
  const cacheHash = _getCacheKey(`${BOOKING_CACHE_VERSION}-${purpose}:` + base64Data);
  const cached = _getFromCache(cacheHash);
  if (cached) return { ...cached, elapsed: Date.now() - startTime, cached: true };
  const cleanBase64 = String(base64Data || '').replace(/^data:image\/[a-z]+;base64,/, '');
  const { text } = await _runModel([BOOKING_PROMPTS[purpose], { inlineData: { data: cleanBase64, mimeType: mimeType || 'image/jpeg' } }], 'booking_' + purpose);
  if (!text || !text.trim()) throw new Error('AI 응답이 비어 있습니다.');
  const p = JSON.parse(text.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim());
  const str = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  const screens = purpose === 'review' ? ['naver_place_review', 'other_review', 'other'] : ['naver_booking', 'other'];
  const out = {
    purpose,
    screen: screens.includes(p.screen) ? p.screen : 'other',
    confidence: Math.max(0, Math.min(1, Number(p.confidence) || 0)),
    placeName: str(p.placeName, 120),
    visitDate: str(p.visitDate, 60),
    reason: str(p.reason, 200),
  };
  if (purpose === 'reservation') {
    out.cancelled = p.cancelled === true;
    out.visitTime = str(p.visitTime, 40);
    out.reservationNo = str(p.reservationNo, 60);
    out.amount = Math.max(0, parseInt(String(p.amount == null ? '' : p.amount).replace(/[^\d]/g, ''), 10) || 0);
  } else {
    out.authorMask = str(p.authorMask, 60);
  }
  _putToCache(cacheHash, out);
  return { ...out, elapsed: Date.now() - startTime };
}

// ═══════════════════════════════════════════════════════════
// ★★ 결정 501 — 영수증 사진 올리기 사전 검수: 「네이버 글자 인식(OCR)으로 읽히는 사진인가」
//   새 제공자·모델 없음 — 위 _runModel(같은 MODEL_NAME·GEN_CONFIG·키 라운드로빈·시간 제한)을 그대로 쓴다.
//   ★ 캐시를 쓰지 않는다 — 같은 사진을 **독립으로 두 번** 읽어 서로 비교하는 것이 이 호출의 목적이다
//     (한 번만 물으면 흐린 사진도 지어내서 「읽힘」이라고 답한다 · 조사 2026-12-15).
//   판정(통과/거절/확인 못 함)은 여기서 하지 않는다 — receiptOcrGate.service 한 곳(읽기만 여기).
//   응답 JSON 이 깨지면 한 번 더 묻고(결정 451 #6 선례), 그래도 깨지면 던진다(호출부가 「확인 못 함」으로 통과).
// ═══════════════════════════════════════════════════════════
const RECEIPT_READ_PROMPT = `[네이버 영수증 리뷰 인증용 영수증 사진 판독]
이 이미지는 네이버 MY플레이스 영수증 인증(OCR)에 쓸 영수증 사진이어야 합니다.
화면에 실제로 읽히는 글자만 그대로 옮기세요. 추정하거나 고쳐 쓰지 말고, 안 읽히면 빈 문자열로 두세요.
orientation 은 영수증 **글자**의 방향입니다(사진이 가로로 찍혔어도 영수증 글자가 똑바로 서 있으면 upright). 먼저 영수증의 맨 위 끝(상호·가게 이름이 인쇄된 쪽)과 맨 아래 끝(합계·결제 정보 쪽)을 찾고, **맨 위 끝이 사진의 어느 가장자리에 가까운지**로 답합니다:
 upright=사진의 위쪽 가장자리 · top_right=사진의 오른쪽 가장자리(영수증이 옆으로 누워 글자 줄이 세로로 흐름) · top_left=사진의 왼쪽 가장자리(옆으로 누움) · upside_down=사진의 아래쪽 가장자리(거꾸로).
JSON 으로만 답하세요. ★ 한글을 \\uXXXX 같은 이스케이프로 쓰지 말고 읽은 글자 그대로 쓰세요(이스케이프로 쓰면 글자가 깨져 JSON 이 망가진다).
{"isReceipt":true|false,
 "orientation":"upright|top_right|top_left|upside_down",
 "storeName":"업체명","address":"업체 주소","phoneOrBizNo":"전화번호 또는 사업자등록번호",
 "payMethod":"결제 수단 정보","dateTime":"결제 일시","approvalNo":"결제 승인번호","amount":"결제 금액(숫자만)",
 "readableCount":0~7(위 7개 중 글자가 또렷이 읽힌 항목 수),
 "ocrUsable":true|false(네이버가 문자 인식으로 7개를 모두 읽을 수 있는 사진이면 true),
 "problems":["low_resolution","too_small_in_frame","rotated","blurry","cropped","faint","busy_background" 중 해당하는 것]}`;

/**
 * 영수증 사진 한 장을 **한 번** 읽는다(캐시 없음). 실패는 throw — 호출부 receiptOcrGate 가 「확인 못 함」으로 접는다(막지 않음).
 * @param {{timeoutMs?:number, maxAttempts?:number}} [opts]
 */
/** 판정에 쓰는 필수 칸(영수증인가 · 글자 방향 · 읽을 수 있나)이 있는 응답인가 — 없으면 읽기 실패(호출부가 확인 못 함으로 접는다) */
function _isReceiptReadShape(p) {
  return !!p && typeof p === 'object' && !Array.isArray(p) && typeof p.isReceipt === 'boolean' && typeof p.ocrUsable === 'boolean' && typeof p.orientation === 'string' && p.orientation.trim() !== '';
}
async function readReceiptPhoto(base64Data, mimeType = 'image/jpeg', opts = {}) {
  if (!_initGemini()) throw Object.assign(new Error('Gemini API가 설정되지 않았습니다.'), { code: 'gemini_unconfigured' });
  const cleanBase64 = String(base64Data || '').replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
  const parts = [RECEIPT_READ_PROMPT, { inlineData: { data: cleanBase64, mimeType: mimeType || 'image/jpeg' } }];
  for (let ask = 0; ask < 2; ask++) {
    const { text } = await _runModel(parts, 'receipt_ocr', undefined, { timeoutMs: opts.timeoutMs, maxAttempts: opts.maxAttempts });
    try {
      const p = JSON.parse(String(text || '').replace(/```json\s*/g, '').replace(/```\s*/g, '').trim());
      if (_isReceiptReadShape(p)) return p;   // 모양이 틀린 응답({} · 오류 모양)도 깨진 응답처럼 한 번 더 묻는다
    } catch (_) { /* 깨진 응답 — 한 번 더 묻는다 */ }
  }
  throw Object.assign(new Error('AI 응답 모양이 올바르지 않습니다.'), { code: 'bad_json' });
}

/**
 * 결정 NNN(포토사진 분배) — 업체가 보낸 사진을 「같은 배경」끼리 묶는다(한 호출에 여러 장).
 *   입력 photos = [{ base64, mime }](호출부가 이미 줄여 보낸다) → 출력 { groups:[{ photos:[번호…], confidence }], ungrouped:[번호…] }
 *   번호는 1부터(입력 순서). 번호 → 파일 번호 대응은 호출부가 한다(모델은 파일 번호를 모른다).
 *   ★ 결과는 언제나 「제안」. 못 끝내면(미설정·시간 초과·깨진 응답) throw — 호출부가 「묶음 없음(전부 미분류)」으로 접는다.
 *   ★ 확신이 없을 때는 「같은 묶음」쪽으로 기울인다 — 같은 배경이 두 사람에게 가는 것(틀린 쪼갬)이 한 사람이 여러 배경을 받는 것(틀린 합침)보다 나쁘다.
 */
const PHOTO_GROUP_PROMPT = [
  '아래는 한 상품의 업체 제공 사진들입니다. 각 사진 앞에는 [사진 N] 번호표가 있습니다.',
  '사진을 「같은 배경」끼리 묶어 주세요. 같은 배경 = 같은 장소·같은 바닥/벽/탁자/소품 배치에서 찍은 사진입니다.',
  '- 상품 각도·확대·구도가 달라도 배경(장소·바닥·벽·탁자·조명 분위기)이 같으면 같은 묶음입니다.',
  '- 상품이 같아도 배경이 다르면 다른 묶음입니다.',
  '- 배경이 거의 안 보이는 사진(상품만 크게 찍음)은 같은 장면의 다른 사진과 색·질감이 이어지면 그 묶음에, 판단이 안 되면 같은 묶음 쪽으로 기울여 주세요(같은 배경을 두 묶음으로 쪼개는 것이 가장 나쁩니다).',
  '- 모든 사진은 정확히 한 묶음에만 넣고, 혼자인 사진은 사진 1장짜리 묶음으로 두세요.',
  '- confidence 는 그 묶음이 정말 같은 배경이라는 확신(0~1).',
  '반드시 JSON 만: {"groups":[{"photos":[1,3,7],"confidence":0.9}],"ungrouped":[]}',
  'ungrouped 에는 사진이 열리지 않거나 전혀 판단할 수 없는 번호만 넣습니다.',
].join('\n');
function _normalizePhotoGroups(p, n) {
  if (!p || typeof p !== 'object' || !Array.isArray(p.groups)) return null;
  const seen = new Set();
  const groups = [];
  for (const g of p.groups) {
    const arr = Array.isArray(g) ? g : (g && Array.isArray(g.photos) ? g.photos : null);
    if (!arr) return null;
    const ids = [];
    for (const raw of arr) {
      const k = Number(raw);
      if (!Number.isInteger(k) || k < 1 || k > n || seen.has(k)) continue;   // 범위 밖·중복은 버린다(앞 묶음 우선)
      seen.add(k); ids.push(k);
    }
    if (!ids.length) continue;
    const c = Number(g && g.confidence);
    groups.push({ photos: ids.sort((a, b) => a - b), confidence: Number.isFinite(c) ? Math.max(0, Math.min(1, c)) : null });
  }
  const ungrouped = [];
  for (let k = 1; k <= n; k++) if (!seen.has(k)) ungrouped.push(k);   // 빠진 번호 = 미분류(묶음에 억지로 넣지 않는다)
  return { groups, ungrouped };
}
async function groupPhotosByBackground(photos, opts = {}) {
  if (!_initGemini()) throw Object.assign(new Error('Gemini API가 설정되지 않았습니다.'), { code: 'gemini_unconfigured' });
  const list = Array.isArray(photos) ? photos : [];
  if (list.length < 1) return { groups: [], ungrouped: [] };
  const parts = [{ text: PHOTO_GROUP_PROMPT }];   // ★ override 경로(contents)는 글 부품도 {text} 모양이어야 한다(문자열이면 400)
  list.forEach((ph, i) => {
    parts.push({ text: `[사진 ${i + 1}]` });
    parts.push({ inlineData: { data: String(ph.base64 || '').replace(/^data:image\/[a-z0-9.+-]+;base64,/i, ''), mimeType: ph.mime || 'image/jpeg' } });
  });
  const override = { maxOutputTokens: 4096 };
  // 실측(결정 511): thinkingLevel 'low' 가 'minimal' 보다 틀린 쪼갬 5.4% → 0%(틀린 합침은 1.5% → 3.9%) — 합침이 더 안전한 쪽이라 'low'
  if (/^gemini-([3-9]|\d{2,})/.test(MODEL_NAME)) override.thinkingConfig = { thinkingLevel: opts.thinkingLevel || 'low' };
  for (let ask = 0; ask < 2; ask++) {
    const { text } = await _runModel(parts, 'photo_group', override, { timeoutMs: opts.timeoutMs || 60000, maxAttempts: opts.maxAttempts || 2, systemInstruction: opts.systemInstruction });
    try {
      const p = _normalizePhotoGroups(JSON.parse(String(text || '').replace(/```json\s*/g, '').replace(/```\s*/g, '').trim()), list.length);
      if (p) return p;
    } catch (_) { /* 깨진 응답 — 한 번 더 묻는다 */ }
  }
  throw Object.assign(new Error('AI 응답 모양이 올바르지 않습니다.'), { code: 'bad_json' });
}

/* ── 결정 516 — 「받은 사진을 리뷰에 썼는가」 비교 판독 ──────────────────────────────────────────
   입력 = 리뷰 캡처 M장 + 업체에서 받은 묶음 사진 N장. 출력 = 캡처 속에서 찾은 받은 사진 번호(들)와 확신.
   판정(반려/통과/확인 필요)은 여기서 하지 않는다 — photoUseCheck.service 한 곳(읽기만 여기). 열쇠·모델·재시도·시간 제한은 위 _runModel 그대로. */
const PHOTO_USE_PROMPT = [
  '[받은 사진 사용 확인]',
  '리뷰어는 업체에서 사진 묶음을 받았고, 그 사진 중 하나 이상을 리뷰에 올려야 합니다.',
  '아래에 「받은 사진」 N장(번호 있음)과 리뷰어가 낸 「리뷰 캡처」 M장이 차례로 주어집니다.',
  '리뷰 캡처 화면 안에 리뷰어가 올린 사진이 보이면, 그 사진이 「받은 사진」 중 어느 것과 같은 사진인지 찾으세요.',
  '',
  '규칙:',
  '- 같은 사진 = 같은 장면에서 찍힌 같은 한 장입니다. 판단 기준은 상품이 아니라 사진 자체의 특징입니다: 배경(바닥·벽·천 무늬·색), 소품과 다른 물건, 손·사람의 모습, 상품이 놓인 위치와 구도.',
  '- 같은 상품이 찍혀 있다는 것만으로는 같은 사진이 아닙니다. 같은 제품을 다른 배경·다른 각도·다른 손·다른 구도로 찍은 사진은 「다른 사진」입니다. 다른 리뷰어가 같은 상품을 찍은 사진도 다른 사진입니다.',
  '- 캡처 속 사진은 작거나, 일부만 보이거나, 잘렸거나, 밝기·필터·글자가 얹혀 있거나, 여러 장이 한 칸에 겹쳐 있을 수 있습니다. 일부만 보여도 위 특징(배경·소품·구도)이 받은 사진과 맞아떨어지면 「보임」입니다.',
  '- 받은 사진 번호를 visible 에 넣으려면, 캡처 속 사진과 받은 사진이 공유하는 구체적인 특징 하나 이상을 evidence 에 적을 수 있어야 합니다. 적을 수 없으면 넣지 마세요.',
  '- certainty: 캡처 속 사진들이 모두 받은 사진과 다르다고 분명히 말할 수 있으면 visible 이 비어 있고 "high". 사진이 너무 작거나 흐리거나 가려져 판단이 어렵거나 리뷰 사진 칸이 접혀 안 보이면 "low".',
  '  (visible 이 비어 있지 않다면 certainty 는 찾은 정도에 따라 high/low).',
  '',
  'JSON 으로만 답하세요: {"visible":[받은 사진 번호들],"certainty":"high"|"low","evidence":"공유하는 특징 한 문장(없으면 빈 값)"}',
].join('\n');
function _normalizePhotoUse(p, n) {
  if (!p || typeof p !== 'object' || !Array.isArray(p.visible)) return null;
  const seen = new Set();
  for (const raw of p.visible) {
    const k = Number(raw);
    if (!(Number.isInteger(k) && k >= 1 && k <= n)) return null;   // 없는 번호 = 깨진 응답(「안 보임」으로 접지 않는다 — 다시 묻고, 그래도면 판정 못 끝냄)
    seen.add(k);
  }
  const certainty = p.certainty === 'high' ? 'high' : 'low';   // 모르는 값 = low(반려로 기울지 않는다)
  return { visible: [...seen].sort((a, b) => a - b), certainty };
}
async function comparePhotoUse(captures, photos, opts = {}) {
  if (!_initGemini()) throw Object.assign(new Error('Gemini API가 설정되지 않았습니다.'), { code: 'gemini_unconfigured' });
  const caps = Array.isArray(captures) ? captures : [];
  const list = Array.isArray(photos) ? photos : [];
  if (!caps.length || !list.length) throw Object.assign(new Error('비교할 사진이 없습니다.'), { code: 'empty_input' });
  const strip = v => String(v || '').replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
  const parts = [{ text: PHOTO_USE_PROMPT }];
  list.forEach((ph, i) => { parts.push({ text: `[받은 사진 ${i + 1}]` }); parts.push({ inlineData: { data: strip(ph.base64), mimeType: ph.mime || 'image/jpeg' } }); });
  caps.forEach((c, i) => { parts.push({ text: `[리뷰 캡처 ${i + 1}]` }); parts.push({ inlineData: { data: strip(c.base64), mimeType: c.mime || 'image/jpeg' } }); });
  const override = { maxOutputTokens: 1024 };
  if (/^gemini-([3-9]|\d{2,})/.test(MODEL_NAME)) override.thinkingConfig = { thinkingLevel: opts.thinkingLevel || 'low' };
  for (let ask = 0; ask < 2; ask++) {
    const { text } = await _runModel(parts, 'photo_use', override, { timeoutMs: opts.timeoutMs || 45000, maxAttempts: opts.maxAttempts || 2 });
    try {
      const p = _normalizePhotoUse(JSON.parse(String(text || '').replace(/```json\s*/g, '').replace(/```\s*/g, '').trim()), list.length);
      if (p) return p;
    } catch (_) { /* 깨진 응답 — 한 번 더 묻는다 */ }
  }
  throw Object.assign(new Error('AI 응답 모양이 올바르지 않습니다.'), { code: 'bad_json' });
}

module.exports = {
  generateStructuredJson,
  groupPhotosByBackground,   // 결정 511
  comparePhotoUse,           // 결정 516
  readBookingCapture,
  readReceiptPhoto,
  extractOrderFromImage,
  verifyAddressMatch,
  classifySubmissionImage,
  explainErrorKo,
  repairSlashFormLine,
  suggestShortProductName,
  analyzeErrorAgents,
  getGeminiStatus,
  _test: { _normalizePhotoGroups, PHOTO_GROUP_PROMPT, _roadAddressOnly, _normalizeExtractedPayment, EXTRACT_PROMPT, EXTRACT_CACHE_VERSION },
};
