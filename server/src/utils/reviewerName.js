'use strict';
// ★ 결정 448 L4 — 리뷰어 이름 비교·저장의 단일 출처.
//   같은 「홍길동」이어도 컴퓨터 안의 글자 조합이 다를 수 있다(메모·파일 이름에서 복사한 자음·모음 분리형 NFD).
//   겉보기가 같은데 로그인이 「같은 이름을 넣으세요」만 되풀이하던 문제 — 이름은 언제나 NFC(완성형)로 비교·저장한다.
//   가운데 띄어쓰기는 건드리지 않는다(「홍 길동」은 가입된 이름 안내로 풀리는 종전 흐름 유지).
function normalizeReviewerName(value) {
  return String(value == null ? '' : value).normalize('NFC').trim();
}
/** 예전에 NFD 로 저장된 이름을 찾을 때 쓰는 분리형(저장·비교에는 쓰지 않는다). */
function legacyDecomposedName(value) {
  return normalizeReviewerName(value).normalize('NFD');
}
module.exports = { normalizeReviewerName, legacyDecomposedName };
