/**
 * 리뷰검수 오류유형 판정 — **단일 출처**.
 *
 * ★★ 이 파일이 "무엇이 어떤 유형인가"를 혼자 소유한다. 종전에는 판정이 화면
 *   (`workdesk.html` `_riIssueTypes`) 한 곳에만 있었고, 그래서 **유형별 건수는
 *   불러온 200건(목록 LIMIT)만 셀 수 있었다** — 3,334건짜리 화면에서 칩이
 *   "전체 유형 200"으로 뜨는 것이 그 증상이다. 전체 집계를 서버에서 하려면
 *   DB 안에서도 같은 판정이 필요한데, 그 규칙을 SQL 에 따로 적으면 사본이 되어
 *   **"칩 건수 ≠ 카드 문장"** 으로 갈린다(이 저장소의 반복된 사고).
 *   → 규칙표(`ISSUE_RULES`) 하나에서 **JS 판정과 SQL 집계 조각을 함께 파생**한다.
 *
 * ★ 화면의 `_riIssueTypes` 는 카드 필터(로드된 행)용으로 남아 있고, 회귀가드가
 *   두 구현을 같은 픽스처로 실행해 **결과 동일**함을 고정한다(workManager 사본 규율).
 *
 * ★ 완화 금지: 여기서 유형을 넓히거나 좁히면 카드에 적히는 근거 문장(`_riReasons`)과
 *   갈린다. 규칙을 바꿀 때는 화면 판정·근거 문장을 함께 바꾼다.
 */

/** 유형 키 순서 = 화면 칩 순서(RI_TYPES)와 같아야 한다 — 회귀가드가 고정. */
const ISSUE_RULES = [
  {
    key: 'cancel',
    /* ★★ 주문취소 — 리뷰어가 그 작업을 취소한 신호(2026-08-23 신고).
         `format_fail` 과 **겹쳐서** 세어진다(둘 다 fail) — 의도한 것이다: 담당자에게
         "리뷰 화면이 아님"보다 "취소됨"이 먼저 읽혀야 하고, 칩은 원래 중복 계수다
         (화면 안내문이 그 사실을 말한다). 화면 주 이슈 판정도 이 축을 먼저 본다.
       ★ verdict 를 보지 않는다 — 취소 화면은 어느 작업에서도 정상 제출이 아니므로
         판정이 무엇이든 담당자가 봐야 한다. */
    js: (c) => !!(c.format && (c.format.got || c.format.kind) === 'order_cancel'),
    sql: (a) => `COALESCE(${a}->'format'->>'got', ${a}->'format'->>'kind') = 'order_cancel'`,
  },
  {
    key: 'receipt_validation',
    // 영수증 슬롯의 지급 증빙 판정 실패·판정불가. 내부 정상 확인 전까지 입금이 보류된다.
    js: (c) => !!(c.receiptValidation
      && (c.receiptValidation.verdict === 'warn' || c.receiptValidation.verdict === 'fail')),
    sql: (a) => `${a}->'receiptValidation'->>'verdict' IN ('warn','fail')`,
  },
  {
    key: 'receipt',
    // 영수증으로 확정된 파일은 "리뷰화면 아님" 오류가 아니라 별도 취합 대상으로 센다.
    js: (c) => !!(c.format && c.format.verdict === 'fail'
      && (c.format.got || c.format.kind) === 'receipt'),
    sql: (a) => `${a}->'format'->>'verdict' = 'fail'
                 AND COALESCE(${a}->'format'->>'got', ${a}->'format'->>'kind') = 'receipt'`,
  },
  {
    key: 'format_fail',
    // 현금영수증은 별도 취합 유형으로 분리한다.
    js: (c) => !!(c.format && c.format.verdict === 'fail'
      && (c.format.got || c.format.kind) !== 'receipt'),
    sql: (a) => `${a}->'format'->>'verdict' = 'fail'
                 AND COALESCE(${a}->'format'->>'got', ${a}->'format'->>'kind', '') <> 'receipt'`,
  },
  {
    key: 'channel',
    // 채널 다름 — 기대 채널이 있을 때의 format warn 만(기대값이 없으면 판정 근거가 없다)
    js: (c) => !!(c.format && c.format.verdict === 'warn' && c.format.expectedChannel),
    sql: (a) => `${a}->'format'->>'verdict' = 'warn'
                 AND COALESCE(${a}->'format'->>'expectedChannel', '') <> ''`,
  },
  {
    key: 'product',
    // 기계 불일치는 warn, 사람이 같은 exact 쌍을 미통과로 학습한 뒤의 재발은 fail.
    js: (c) => !!(c.product && (c.product.verdict === 'warn' || c.product.verdict === 'fail')),
    sql: (a) => `${a}->'product'->>'verdict' IN ('warn','fail')`,
  },
  {
    key: 'duplicate',
    // 같은 파일 — fail(같은 작업 재사용·타인 도용)과 warn(한 화면에 여러 리뷰) 둘 다
    js: (c) => !!(c.duplicate && (c.duplicate.verdict === 'fail' || c.duplicate.verdict === 'warn')),
    sql: (a) => `${a}->'duplicate'->>'verdict' IN ('fail','warn')`,
  },
  {
    key: 'similarity',
    js: (c) => !!(c.similarity && c.similarity.verdict === 'warn'),
    sql: (a) => `${a}->'similarity'->>'verdict' = 'warn'`,
  },
  {
    key: 'author',
    js: (c) => !!(c.author && c.author.verdict === 'warn'),
    sql: (a) => `${a}->'author'->>'verdict' = 'warn'`,
  },
  {
    key: 'place',
    /* 결정 412 — 네이버예약리뷰 리뷰 캡처: 네이버 플레이스 방문자 리뷰가 아님(확신) · 다른 매장 리뷰(warn).
       못 읽음(evidence unknown)은 유형으로 세지 않는다 — 검수 상태 「판정 불가」가 말한다. */
    js: (c) => !!(c.place && c.place.verdict === 'warn'),
    sql: (a) => `${a}->'place'->>'verdict' = 'warn'`,
  },
  {
    /* 결정 492 — 리뷰 링크 제출. checks.link 는 `reviewLinkCapture.evidenceForRow`(링크 확인 기록)가 만든다 — 기록이 없으면 키 자체가 없다.
       link_review = 링크는 받았지만 애매해 직원이 볼 것(지점명 표기 차이·일부 못 읽음·같은 리뷰 재사용) · link_photo = 링크 확인이 안 돼 사진으로 낸 건 ·
       link_reject = 시스템이 자동 반려한 건(제출이 없어 검수 줄이 아니라 링크 기록에서 목록에 끼워진다 — SQL 은 0 이 정상, 개수는 라우트가 더한다). */
    key: 'link_review',
    js: (c) => !!(c.link && c.link.verdict === 'warn' && c.link.kind === 'review'),
    sql: (a) => `${a}->'link'->>'verdict' = 'warn' AND ${a}->'link'->>'kind' = 'review'`,
  },
  {
    key: 'link_reject',
    js: (c) => !!(c.link && c.link.kind === 'auto_reject'),
    sql: (a) => `${a}->'link'->>'kind' = 'auto_reject'`,
  },
  {
    key: 'link_photo',
    js: (c) => !!(c.link && c.link.verdict === 'warn' && c.link.kind === 'photo'),
    sql: (a) => `${a}->'link'->>'verdict' = 'warn' AND ${a}->'link'->>'kind' = 'photo'`,
  },
  {
    /* 결정 516 — 포토사진 분배 2단계. checks.photoUse 는 `photoUseCheck.listCards` 가 만든다(리뷰 파일 검수 줄이 아니라 줄 단위 확인 기록에서 끼운 카드).
       photo_reject = 받은 사진을 쓰지 않아 자동 반려(또는 직원 반려)된 건 · photo_review = AI 두 번이 엇갈려 직원 판단이 필요한 건. SQL 은 0 이 정상(개수는 라우트가 더한다). */
    key: 'photo_reject',
    js: (c) => !!(c.photoUse && c.photoUse.state === 'rejected'),
    sql: (a) => `${a}->'photoUse'->>'state' = 'rejected'`,
  },
  {
    key: 'photo_review',
    js: (c) => !!(c.photoUse && c.photoUse.state === 'review'),
    sql: (a) => `${a}->'photoUse'->>'state' = 'review'`,
  },
];

const ISSUE_KEYS = ISSUE_RULES.map(r => r.key);

/** 한 건이 여러 유형이면 전부 반환(칩은 중복 계수 — 화면 안내문이 그 사실을 말한다). */
function issueTypesOf(row) {
  const c = (row && (row.checks || row)) || {};
  const out = [];
  for (const r of ISSUE_RULES) if (r.js(c)) out.push(r.key);
  return out;
}

/**
 * 유형별 `COUNT(*) FILTER (...)` 목록 — SELECT 안에 그대로 끼워 넣는다.
 * @param {string} col checks 컬럼 표현식(예: 'i.checks')
 */
function issueTypeCountSql(col = 'checks') {
  if (!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(String(col))) {
    throw new Error('invalid checks column');            // 문자열 조립 — 주입 차단
  }
  return ISSUE_RULES
    .map(r => `COUNT(*) FILTER (WHERE ${r.sql(col)})::int AS ${r.key}`)
    .join(',\n           ');
}

/** 사람이 재판정하기 전의 상품명 기계 경고. 군집 조회·소급 대상이 같은 식을 공유한다. */
function productMachineWarningSql(col = 'checks') {
  if (!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(String(col))) {
    throw new Error('invalid checks column');
  }
  return `COALESCE(${col}->'product'->>'machineVerdict', ${col}->'product'->>'verdict') = 'warn'`;
}

/** 영수증 역할 증거 — 신규 전용 판정과 구형 format 판정을 함께 본다. */
function receiptRoleEvidenceSql(col = 'checks') {
  if (!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(String(col))) {
    throw new Error('invalid checks column');
  }
  return `(COALESCE(${col}, '{}'::jsonb) ? 'receiptValidation'
           OR COALESCE(${col}->'format'->>'got', ${col}->'format'->>'kind', '') = 'receipt')`;
}

module.exports = {
  ISSUE_RULES, ISSUE_KEYS, issueTypesOf, issueTypeCountSql, productMachineWarningSql,
  receiptRoleEvidenceSql,
};
