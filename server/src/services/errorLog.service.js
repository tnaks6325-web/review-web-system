/**
 * 이상로그(비정상 이벤트) 서비스
 * ------------------------------------------------------------------
 * 목적: 정상 로그가 아닌 "비정상(에러/이상징후)"만 영구 저장하고,
 *       관리자가 근본원인을 바로 인지하도록 자연어(한국어) 문장으로 풀이한다.
 *
 *   예) "구매양식제출 이미지 업로드에서 로딩시간 초과(타임아웃) 에러가
 *        외부 API(구글 등)에서 발생했습니다"
 *
 * 설계 원칙:
 *   - ★ 완전 fail-safe: 로깅 실패가 절대 요청 흐름을 깨지 않는다(전체 try/catch).
 *   - 기존 Winston logger / Sentry captureException 파이프라인을 그대로 병행.
 *   - 같은 유형 에러는 fingerprint 로 묶어 occurrence_count 만 증가(중복 폭주 방지).
 *
 * 사용: logAbnormal({ flow, step, category, source, severity, error, context })
 *       — 반환값(Promise)은 무시(await 불필요, fire-and-forget) 해도 안전.
 */
const crypto = require('crypto');
const pool = require('../db/pool');
const { logger } = require('../utils/logger');
const { captureException } = require('../utils/sentry');

const ENABLED = process.env.ERRORLOG_ENABLED !== 'false'; // 기본 ON
const AI_ENRICH = process.env.ERRORLOG_AI_ENRICH === 'true'; // 기본 OFF — 미분류 건만 Gemini 보강

// ── 한국어 사전 (자연어 문장 합성용) ──
// flow: 어떤 기능/플로우에서
const FLOW_LABELS = {
  order_submit:  '구매양식제출',
  review_submit: '리뷰제출',
  image_upload:  '이미지 업로드',
  image_extract: 'AI 이미지분석',
  sheet_write:   '시트 기록',
  sync_queue:    '동기화 큐',
  index_build:   '인덱스 빌드',
  reviewer:      '리뷰어 등록',
  admin:         '관리자 작업',
  campaign:      '캠페인 관리',
  drive:         'Drive 연동',
  db:            'DB',
  cron:          '스케줄러 작업',
  client:        '웹 화면',
  unknown:       '시스템',
};

// step: 어떤 단계에서 (없으면 생략)
const STEP_LABELS = {
  image_upload:  '이미지 업로드',
  drive_upload:  'Drive 업로드',
  gemini_call:   'AI 분석 호출',
  sheet_write:   '시트 쓰기',
  enqueue:       '큐 등록',
  process_queue: '큐 처리',
  db_insert:     'DB 저장',
  db_query:      'DB 조회',
  folder_create: '폴더 생성',
  auth:          '인증',
  // 결정 230·236 — 고른 상품 ≠ 산 상품(담당자 확인용)
  wrong_product_purchase:             '잘못 구매(고른 상품과 다른 상품) — 제출 막음',
  capture_product_differs_confirmed:  '캡처는 다른 상품 — 리뷰어가 고른 상품이 맞다고 확인',
  capture_price_mismatch_confirmed:   '결제금액이 다른 상품 가격 — 리뷰어가 다시 확인하고도 맞다고 함',
  wrong_qty_purchase:                 '잘못 구매(고른 개수와 다른 개수) — 제출 막음',
  capture_qty_mismatch_confirmed:     '결제금액이 다른 개수 금액 — 리뷰어가 고른 개수가 맞다고 함',
  manual_product_mismatch_confirmed:  '수동 입력 상품 확인 경고 — 담당자가 확인하고 접수',
  // 결정 325 — 막지 않는 경고(업체 화면 총건수가 빌 수 있음)
  zero_recruit_count:                 '리뷰오더 총모집 0 으로 접수 — 총건수가 빌 수 있어 리뷰오더 총모집 확인 필요',
  // 결정 326 — CORS 차단(허용 안 된 주소의 요청). 정상 차단은 경고, 운영 화면 주소가 막힌 것은 치명.
  cors_blocked:                       '허용 목록 밖 주소의 요청 차단(정상 차단 · CORS)',
  cors_own_origin_blocked:            '운영 화면 주소의 요청이 막힘(허용 주소 설정 누락 의심 · CORS)',
  // 결정 572 — 느린 서버 자리 감시
  server_slow:                        '서버 속도 감시(평소보다 느림 · 다시 배포 필요)',
  server_db_blocked:                  '서버 속도 감시(데이터베이스 통신 안 됨)',
};

// category: 무엇이(어떤 종류의) 에러가
const CATEGORY_PHRASES = {
  timeout:      '로딩시간 초과(타임아웃) 에러가',
  quota:        'API 호출한도 초과(quota) 에러가',
  network:      '네트워크 연결 오류가',
  auth:         '인증 오류가',
  permission:   '접근 권한 오류가',
  validation:   '입력값 검증 오류가',
  db:           '데이터베이스 오류가',
  external_api: '외부 API 오류가',
  not_found:    '대상을 찾지 못하는 오류가',
  unknown:      '알 수 없는 오류가',
};

// source: 어디서 발생했는지
const SOURCE_PHRASES = {
  server:       '서버에서 발생했습니다',
  external_api: '외부 API(구글 등)에서 발생했습니다',
  db:           '데이터베이스에서 발생했습니다',
  client:       '사용자 브라우저에서 발생했습니다',
};

/**
 * 자연어(한국어) 설명 문장 합성
 * "구매양식제출 이미지 업로드에서 로딩시간 초과(타임아웃) 에러가 외부 API(구글 등)에서 발생했습니다"
 */
function composeKo({ flowKo, stepKo, category, source }) {
  const cat = CATEGORY_PHRASES[category] || CATEGORY_PHRASES.unknown;
  const src = SOURCE_PHRASES[source] || SOURCE_PHRASES.server;
  const where = stepKo ? `${flowKo} ${stepKo}에서` : `${flowKo}에서`;
  return `${where} ${cat} ${src}`;
}

/**
 * 에러 객체에서 종류(category) 자동 분류
 * (gemini.service.js 의 transient 판별 패턴과 일관)
 */
function classify(error) {
  const msg = (error && (error.message || String(error))) || '';
  const code = (error && (error.code || error.name)) || '';
  const status = (error && (error.status || error.statusCode)) || 0;
  const hay = `${msg} ${code} ${status}`;

  if (/ETIMEDOUT|timed?\s?out|timeout|타임아웃|deadline|로딩시간|ESOCKETTIMEDOUT/i.test(hay)) return 'timeout';
  // quota: 'exhaust' 단독은 'pool exhausted'(DB) 등과 충돌하므로 RESOURCE_EXHAUSTED 형태로만 매칭
  if (/429|quota|rate.?limit|RESOURCE_EXHAUSTED|호출한도|한도\s?초과/i.test(hay)) return 'quota';
  if (status === 401 || /unauthor|invalid token|토큰|인증\s?(실패|만료)|SessionExpired/i.test(hay)) return 'auth';
  if (status === 403 || /forbidden|permission|권한|CORS/i.test(hay)) return 'permission';
  if (status === 404 || /not.?found|찾을 수 없|존재하지 않/i.test(hay)) return 'not_found';
  // ECONNABORTED/aborted: 연결 중단(클라이언트 끊김 등). timeout 메시지는 위에서 먼저 잡힘.
  if (/ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|EHOSTUNREACH|socket hang|request aborted|aborted|fetch failed|network|네트워크/i.test(hay)) return 'network';
  // Postgres SQLSTATE (23xxx 무결성, 08xxx 연결, 57xxx 운영, 53xxx 자원) 또는 pg 키워드
  if (/^(08|23|53|57)/.test(String(code)) || /\bpool\b|relation .* does not exist|duplicate key|deadlock|postgres|database|데이터베이스/i.test(hay)) return 'db';
  if (/googleapis|google api|drive|sheets|gemini|외부 ?api/i.test(hay)) return 'external_api';
  if (/invalid|required|필수|유효하지|검증|올바르지/i.test(hay)) return 'validation';
  return 'unknown';
}

/**
 * 발생 위치(source) 추론
 */
function inferSource(category, flow, step) {
  if (category === 'db') return 'db';
  if (flow === 'client') return 'client';
  if (category === 'quota' || category === 'external_api') return 'external_api';
  const ext = ['drive_upload', 'gemini_call', 'sheet_write'];
  if (ext.includes(step) || ['image_upload', 'image_extract', 'sheet_write', 'drive'].includes(flow)) return 'external_api';
  return 'server';
}

/**
 * 중복 그룹핑 fingerprint (메시지 내 숫자/ID 정규화 후 해시)
 */
function fingerprint({ flow, step, category, source, message_raw, key }) {
  const norm = String(message_raw || '').replace(/\d+/g, '#').slice(0, 160);
  // key(선택) — 숫자를 지우지 않고 그대로 넣는다. 사람마다 따로 남겨야 하는 확인 기록용(결정 236 · Codex 리뷰).
  //   ★ key 가 없으면 종전과 같은 입력 = 기존 활성 기록의 지문이 바뀌지 않는다.
  const parts = [flow, step, category, source, norm];
  if (key != null && String(key) !== '') parts.push('k:' + String(key).slice(0, 80));
  return crypto.createHash('sha1')
    .update(parts.join('|'))
    .digest('hex')
    .slice(0, 16);
}

/**
 * AI 자연어 보강 (best-effort) — 미분류 건의 message_ko 를 Gemini 한 문장으로 교체.
 * 지연 require 로 순환참조 회피. 실패 시 아무것도 안 함(템플릿 문장 유지).
 */
async function _enrichWithAI(rowId, { flow, step, message_raw, error_code }) {
  try {
    const { explainErrorKo } = require('./gemini.service');
    const sentence = await explainErrorKo({ flow, step, message: message_raw, code: error_code });
    if (!sentence) return;
    // 보강 사이에 해결됐을 수 있으므로 미해결 행에만 반영
    await pool.query(
      `UPDATE error_logs SET message_ko = $1 WHERE id = $2 AND status <> 'resolved'`,
      [sentence, rowId]
    );
    logger.info(`[이상로그] AI 보강 적용 #${rowId}: ${sentence}`);
  } catch (_) { /* noop — 템플릿 문장 유지 */ }
}

// ── 최근 일자별 횟수(결정 326 · 스키마 변경 0) ──
// occurrence_count 는 같은 오류 묶음이 처음 생긴 뒤 계속 더해진 누적이다. 점검자가 "이번 주 몇 번?"을 알 수 있게
// 기존 context JSON 안에 최근 DAILY_KEEP_DAYS 일의 일자별(KST) 횟수를 작게 유지한다.
const DAILY_KEY = '_daily';
const DAILY_FROM_KEY = '_dailyFrom';
const DAILY_KEEP_DAYS = 14;
const RECENT_WINDOW_DAYS = 7;
const KST_TODAY_SQL = `to_char(NOW() AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD')`;
const KST_MS = 9 * 3600 * 1000;
const DAY_MS = 86400 * 1000;

/**
 * 한 행의 "최근 7일(오늘 포함 KST 7일) 횟수".
 *   recent_7d_count    — 숫자, 또는 모르면 null(집계 시작 전 기록만 있고 최근에 났던 행)
 *   recent_7d_complete — true 면 정확한 값, false 면 집계 시작(recent_counts_since) 이후 분만 센 "최소" 값
 *   recent_counts_since — 일자별 집계를 시작한 시각(없으면 null)
 * ★ 모르는 것을 0 으로 꾸미지 않는다 — 마지막 발생이 7일 창보다 전일 때만 집계 없이도 0(확실)이다.
 */
function recentCounts(row, now = Date.now()) {
  const out = { recent_7d_count: null, recent_7d_complete: false, recent_counts_since: null };
  if (!row) return out;
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const kstMidnight = Math.floor((nowMs + KST_MS) / DAY_MS) * DAY_MS - KST_MS; // 오늘 0시(KST)의 UTC ms
  const windowStart = kstMidnight - (RECENT_WINDOW_DAYS - 1) * DAY_MS;
  const ctx = row.context && typeof row.context === 'object' ? row.context : {};
  const fromMs = typeof ctx[DAILY_FROM_KEY] === 'string' ? Date.parse(ctx[DAILY_FROM_KEY]) : NaN;
  if (Number.isFinite(fromMs)) out.recent_counts_since = new Date(fromMs).toISOString();
  const lastMs = row.last_seen_at ? new Date(row.last_seen_at).getTime() : NaN;
  if (Number.isFinite(lastMs) && lastMs < windowStart) {
    out.recent_7d_count = 0; out.recent_7d_complete = true; return out;
  }
  if (!Number.isFinite(fromMs)) return out; // 집계 전 기록만 있다 — 모름
  const daily = ctx[DAILY_KEY] && typeof ctx[DAILY_KEY] === 'object' ? ctx[DAILY_KEY] : {};
  let sum = 0;
  for (let i = 0; i < RECENT_WINDOW_DAYS; i++) {
    const key = new Date(kstMidnight - i * DAY_MS + KST_MS).toISOString().slice(0, 10);
    const v = Number(daily[key]);
    if (Number.isFinite(v) && v > 0) sum += v;
  }
  out.recent_7d_count = sum;
  const firstMs = row.first_seen_at ? new Date(row.first_seen_at).getTime() : NaN;
  // 집계가 창 시작 전에 이미 켜져 있었거나, 이 묶음이 집계 시작 뒤에 처음 생겼으면 빠진 발생이 없다.
  // ★ 유예(-1초) 금지: 첫 INSERT 는 first_seen_at 과 _dailyFrom 을 같은 NOW() 로 쓴다 — 옛 서버가 직전에 만든 행을 '완전'으로 오판한다(Codex P2 #1751).
  out.recent_7d_complete = fromMs <= windowStart || (Number.isFinite(firstMs) && firstMs >= fromMs);
  return out;
}

/**
 * 비정상 이벤트 1건 기록 (fail-safe, fire-and-forget 가능)
 *
 * @param {object}  p
 * @param {string}  p.flow      기능/플로우 키 (예: 'order_submit')
 * @param {string} [p.step]     단계 키 (예: 'image_upload')
 * @param {string} [p.category] 미지정 시 error 로부터 자동분류
 * @param {string} [p.source]   미지정 시 category/flow/step 으로 추론
 * @param {string} [p.severity] 'warn'|'error'|'critical' (기본 'error')
 * @param {Error|string} p.error 원본 에러
 * @param {object} [p.context]  { path, method, ip, userAgent, userId, requestId, extra... }
 */
async function logAbnormal(p = {}) {
  try {
    if (!ENABLED) return;

    const error = p.error || {};
    const flow = p.flow || 'unknown';
    const step = p.step || '';
    // ★ 표의 CHECK(026: category·source 허용값 = 아래 두 사전의 키)를 벗어난 값은 버리지 말고 추론값으로 바꿔 저장한다.
    //   (2026-10-12 실측: source:'validation' 한 곳이 CHECK 위반으로 7월부터 매번 기록 실패 — 무신호)
    //   own-property 로만 판정 — 'constructor'·'__proto__' 같은 상속 키를 허용값으로 착각하지 않게.
    const _own = (o, k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(o, k);
    const category = _own(CATEGORY_PHRASES, p.category) ? p.category : classify(error);
    const source = _own(SOURCE_PHRASES, p.source) ? p.source : inferSource(category, flow, step);
    const severity = ['warn', 'error', 'critical'].includes(p.severity) ? p.severity : 'error';

    const flowKo = FLOW_LABELS[flow] || FLOW_LABELS.unknown;
    const stepKo = STEP_LABELS[step] || '';
    const message_ko = composeKo({ flowKo, stepKo, category, source });

    const message_raw = (error && (error.message || String(error))) || '';
    const error_code = String((error && (error.code || error.name || error.status || error.statusCode)) || '');
    const stack = (error && error.stack ? String(error.stack) : '').split('\n').slice(0, 6).join('\n');
    const context = p.context && typeof p.context === 'object' ? { ...p.context } : {};
    // 일자별 횟수 칸은 이 서비스만 쓴다(호출부 값이 섞이면 집계가 틀어진다 · 결정 326)
    delete context[DAILY_KEY]; delete context[DAILY_FROM_KEY];
    const fp = fingerprint({ flow, step, category, source, message_raw, key: p.fingerprintKey });

    // ── 기존 파이프라인 병행 (제거하지 않음) ──
    // p.report === false = 예상된 정상 차단(결정 326 · CORS 외부 주소) — DB 기록만 남기고 Sentry·error 로그로 올리지 않는다
    const report = p.report !== false;
    (report ? logger.error : logger.warn).call(logger, `[이상로그] ${message_ko} | ${flow}/${step || '-'} | ${message_raw}`);
    if (report && error instanceof Error) {
      try { captureException(error, { flow, step, category, source, ...context }); } catch (_) { /* noop */ }
    }

    // ── dedup UPSERT (활성 동일 fingerprint 는 카운트만 증가) ──
    // 활성행 = status IN (new|investigating|ignored). resolved 과거행과는 충돌하지 않으므로
    // 같은 signature 가 해결 후 다시 들어오면 새 'new' 행이 생성된다(=프로토콜 4장 "재오픈").
    // 'ignored' 활성행에 다시 들어오면 카운트만 올라가고 ignored 상태가 유지된다(억제 유지).
    // ※ message_ko 는 DO UPDATE 에서 제외 — 같은 fingerprint 면 템플릿 문장은 동일하므로
    //   불필요하고, AI 보강(아래)으로 다듬은 문장이 재발 때마다 덮어쓰이는 것을 방지.
    const { rows: upserted } = await pool.query(
      `INSERT INTO error_logs
         (severity, flow, flow_ko, step, step_ko, category, source,
          message_ko, message_raw, error_code, stack, context, fingerprint)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,
               $12::jsonb || jsonb_build_object(
                 '${DAILY_KEY}', jsonb_build_object(${KST_TODAY_SQL}, 1),
                 '${DAILY_FROM_KEY}', to_jsonb(NOW())),
               $13)
       ON CONFLICT (fingerprint) WHERE status <> 'resolved'
       DO UPDATE SET
         occurrence_count = error_logs.occurrence_count + 1,
         last_seen_at     = NOW(),
         message_raw      = EXCLUDED.message_raw,
         error_code       = EXCLUDED.error_code,
         stack            = EXCLUDED.stack,
         -- ★ 최근 일자별 횟수(결정 326): 누적(occurrence_count)만으로는 "6월부터 506회"가 "이번 주 506회"로 읽힌다.
         --   context._daily = { 'YYYY-MM-DD'(KST): 횟수 } 최근 ${DAILY_KEEP_DAYS}일만 유지 · _dailyFrom = 집계 시작 시각(처음 값 유지).
         context          = EXCLUDED.context || jsonb_build_object(
           '${DAILY_KEY}', (
             SELECT COALESCE(jsonb_object_agg(d.k, d.v), '{}'::jsonb) FROM (
               SELECT e.key AS k, e.value AS v
                 FROM jsonb_each(CASE WHEN jsonb_typeof(error_logs.context->'${DAILY_KEY}') = 'object'
                                      THEN error_logs.context->'${DAILY_KEY}' ELSE '{}'::jsonb END) e
                WHERE e.key ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
                  AND jsonb_typeof(e.value) = 'number'
                  AND e.key >  to_char((NOW() AT TIME ZONE 'Asia/Seoul') - interval '${DAILY_KEEP_DAYS} days', 'YYYY-MM-DD')
                  AND e.key <> ${KST_TODAY_SQL}
               UNION ALL
               SELECT ${KST_TODAY_SQL},
                      to_jsonb(COALESCE(CASE WHEN jsonb_typeof(error_logs.context->'${DAILY_KEY}'->${KST_TODAY_SQL}) = 'number'
                                             THEN (error_logs.context->'${DAILY_KEY}'->>${KST_TODAY_SQL})::numeric END, 0)::int + 1)
             ) d),
           '${DAILY_FROM_KEY}', COALESCE(
             CASE WHEN jsonb_typeof(error_logs.context->'${DAILY_FROM_KEY}') = 'string' THEN error_logs.context->'${DAILY_FROM_KEY}' END,
             to_jsonb(NOW()))),
         severity         = CASE
           WHEN error_logs.severity = 'critical' OR EXCLUDED.severity = 'critical' THEN 'critical'
           WHEN error_logs.severity = 'error'    OR EXCLUDED.severity = 'error'    THEN 'error'
           ELSE 'warn'
         END
       RETURNING id, occurrence_count`,
      [severity, flow, flowKo, step, stepKo, category, source,
       message_ko, message_raw, error_code, stack, JSON.stringify(context), fp]
    );

    // ── 선택: AI 자연어 보강 (ERRORLOG_AI_ENRICH=true, 미분류 건 최초 1회만) ──
    // 템플릿 문장은 이미 저장됨 → 보강은 best-effort 비동기, 실패해도 템플릿 유지.
    if (AI_ENRICH && category === 'unknown' && upserted[0] && upserted[0].occurrence_count === 1) {
      _enrichWithAI(upserted[0].id, { flow, step, message_raw, error_code });
    }
  } catch (logErr) {
    // ★ 로깅 실패는 절대 호출부로 전파하지 않는다.
    try { logger.warn(`[이상로그] 기록 실패(무시): ${logErr.message}`); } catch (_) { /* noop */ }
  }
}

module.exports = {
  logAbnormal,
  // 재사용/테스트용 내부 함수·사전 노출
  classify,
  inferSource,
  composeKo,
  fingerprint,
  recentCounts,
  FLOW_LABELS,
  STEP_LABELS,
  CATEGORY_PHRASES,
  SOURCE_PHRASES,
};
