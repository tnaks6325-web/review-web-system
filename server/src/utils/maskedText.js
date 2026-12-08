'use strict';
/**
 * 가림(*) 글자 판정 — 서버 단일 출처 (결정 475).
 *
 * 쇼핑몰이 이름·연락처·주소를 별표 등으로 가려 보여 주는데, 예전에는 이 판정 정규식이 서버·화면에 8곳 따로 있었고
 * 서로 달랐다(x·X·· 를 넣은 곳 / 뺀 곳). 이제 판정은 여기 한 곳이고, 화면 쪽 사본은 `frontend/js/masked-text.js`
 * 한 곳이다(두 파일이 같은 답을 내는지 `tests/maskedTextSingleSource.test.js` 가 같은 표본으로 대조한다).
 *
 * ★ 두 가지를 구분한다.
 *   · hasMask(값, 칸) = 「실제 정보가 아니다 — 막아야 한다」(제출·저장을 막는 판정).
 *       - 확실한 가림 문자  * ＊ ● ○ ◯ ◉ •  가 하나라도 있으면 가림(어느 칸이든).
 *       - 연락처는 숫자만 올 수 있으므로 x X · 도 가림.
 *       - 한글 이름에 섞인 x X · 는 가림(김x수), 영문 이름·주소의 x X · 는 **2개 이상 연달아**일 때만 가림 — 주소에 실제로 나오는 영문 건물명(예: 'BOX')·가운뎃점 구분(·)을
 *         가림으로 오판해 정상 주소를 막지 않는다(운영 읽기 집계: 주소에 x/X 만 든 주문 9건 · · 만 든 14건 · 모두 정상, 결정 475).
 *   · LOOSE_* = 옛 판정(* … · x X 전부)을 그대로 보존한 「넓은」 글자 집합. **막는 데 쓰지 않는다.**
 *       명의 확인의 「별표 자리 맞추기」(보이는 글자가 저장 명의와 같은 자리인지 보는 정렬)와 추천 목록 제외처럼
 *       「조금이라도 의심되면 건너뛴다」가 안전한 곳만 쓴다.
 */

const MASK_MESSAGE = '가려진(*) 글자를 실제 정보로 채워 주세요';
const MASKED_CODE = 'MASKED_INFO_REMAINS';

const STRICT_RE = /[*＊●○◯◉•]/;
const SOFT_RUN_RE = /[·xX]{2,}/;
const SOFT_ANY_RE = /[·xX]/;
const HANGUL_RE = /[가-힣]/;

// 옛 판정(합집합) — 정렬·건너뛰기 전용.
const LOOSE_CHAR_CLASS = '*＊●○◯◉•·xX';
const LOOSE_CHAR_RE = new RegExp('[' + LOOSE_CHAR_CLASS + ']');
const LOOSE_RUN_RE = new RegExp('[' + LOOSE_CHAR_CLASS + ']+', 'g');
const LOOSE_SQL_CLASS = '[' + LOOSE_CHAR_CLASS + ']';     // Postgres 정규식 칸 모양
const STRICT_SQL_CLASS = '[*＊●○◯◉•]';

const FIELDS = ['recipient', 'phone', 'address'];

/** keepClass(정규식 칸 안 글자들)에 든 글자와 가림 글자(넓은 집합)만 남기고 나머지를 지운다 — 별표 자리 맞추기의 정렬 비교용. */
function keepWithMask(value, keepClass) {
  return String(value == null ? '' : value).replace(new RegExp('[^' + keepClass + LOOSE_CHAR_CLASS + ']', 'g'), '');
}

/** 이 값이 가림(실제 정보가 아님)인가. field: 'recipient'(=이름) | 'phone' | 'address'. 모르는 칸은 이름·주소와 같은 규칙. */
function hasMask(value, field) {
  const text = String(value == null ? '' : value);
  if (!text) return false;
  if (STRICT_RE.test(text)) return true;
  if (field === 'phone') return SOFT_ANY_RE.test(text);
  // 이름: 한글이 섞인 이름의 x X · 는 가림(김x수 · 김·수 — 운영 이름 칸에 x/X/· 가 든 주문은 0건이라 오탐 없음). 영문 이름(Alex)은 연달아 2개일 때만.
  if (field === 'recipient' && SOFT_ANY_RE.test(text) && HANGUL_RE.test(text)) return true;
  return SOFT_RUN_RE.test(text);
}

/** {recipient, phone, address} 중 가린 칸 이름들(순서 고정). 없으면 빈 배열. */
function maskedFields(values) {
  const v = values || {};
  return FIELDS.filter((f) => hasMask(v[f], f));
}

/** 첫 번째 가린 칸 이름('' = 없음). */
function firstMaskedField(values) {
  return maskedFields(values)[0] || '';
}

/** 거절 응답 한 벌 — 문구 한 문장 + 칸 이름(화면이 그 칸으로 이동). 가린 칸이 없으면 null. */
function maskedReject(values) {
  const fields = maskedFields(values);
  if (!fields.length) return null;
  return { code: MASKED_CODE, field: fields[0], fields, error: MASK_MESSAGE };
}

module.exports = {
  MASK_MESSAGE, MASKED_CODE, STRICT_RE, SOFT_RUN_RE, LOOSE_CHAR_RE, LOOSE_RUN_RE, LOOSE_CHAR_CLASS, LOOSE_SQL_CLASS, STRICT_SQL_CLASS,
  keepWithMask, hasMask, maskedFields, firstMaskedField, maskedReject,
};
