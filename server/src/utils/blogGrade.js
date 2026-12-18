/**
 * blogGrade.js — 블덱스(blogdex.space) 블로그 등급 15단계의 **단일 출처** (결정 508).
 *
 * 블덱스 공식 순서(오른쪽으로 갈수록 좋은 블로그):
 *   일반 < 준최1 ~ 준최7 < 최적1 ~ 최적3 < 최적1+ ~ 최적4+
 * ★ 화면(frontend/js/index-recruit.js)에 같은 순서의 사본이 있다 — 회귀가드(blogGradeUtils.test.js)가 글자 그대로 대조한다.
 * ★ 이 값은 사람이 블덱스 화면의 「자체 지수」를 보고 적는다. 서버가 블덱스·슈퍼멤버스를 호출해 채우지 않는다.
 */
const GRADES = Object.freeze([
  '일반',
  '준최1', '준최2', '준최3', '준최4', '준최5', '준최6', '준최7',
  '최적1', '최적2', '최적3',
  '최적1+', '최적2+', '최적3+', '최적4+',
]);

/** 입력 표기 정리 — 앞뒤·가운데 공백 제거 + 전각 플러스(＋) → '+'. 문자열이 아니면 ''. */
function _clean(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/＋/g, '+').replace(/\s+/g, '');
}

/** 0(일반) ~ 14(최적4+). 모르는 값은 -1. */
function gradeRank(grade) {
  const g = _clean(grade);
  return g ? GRADES.indexOf(g) : -1;
}

/** 15단계 중 하나면 그 표기(정규형), 아니면 null. 저장 API 는 null 을 400 으로 거절한다. */
function normalizeGrade(raw) {
  const g = _clean(raw);
  return gradeRank(g) >= 0 ? g : null;
}

/** 공고의 최소 등급 입력: 빈 값 → ''(기준 없음) · 15단계 → 그 값 · 나머지(문자열이 아님 포함) → null. */
function normalizeMinGrade(raw) {
  if (raw === '' || (typeof raw === 'string' && raw.trim() === '')) return '';
  return normalizeGrade(raw);
}

/**
 * 기록된 등급이 공고 최소 등급보다 **낮은가**.
 * ★ 기록이 없거나(미확인) 모르는 값이거나 기준이 없으면 false — 「등급 미확인」은 막지 않는다.
 */
function isBelow(grade, min) {
  const a = gradeRank(grade);
  const b = gradeRank(min);
  if (a < 0 || b < 0) return false;
  return a < b;
}

module.exports = { GRADES, gradeRank, normalizeGrade, normalizeMinGrade, isBelow };
