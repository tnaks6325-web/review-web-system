/* 가림(*) 글자 판정 — 화면 단일 출처 (결정 473).
 *  서버 쪽 한 벌 = server/src/utils/maskedText.js. 두 파일이 같은 답을 내는지 tests/maskedTextSingleSource.test.js 가 대조한다.
 *  ★ 이 판정은 「제출·저장을 막는」 용도다. 옛 사본들(x·X·· 를 넣은 것 / 뺀 것)을 이 파일 하나로 모았다.
 *    - 확실한 가림 문자 * ＊ ● ○ ◯ ◉ • 가 하나라도 있으면 가림(어느 칸이든).
 *    - 연락처는 x X · 도 가림. 한글 이름의 x X · 는 가림(김x수), 영문 이름·주소의 x X · 는 2개 이상 연달아일 때만(영문 건물명·가운뎃점 오탐 방지). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MaskedText = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var MESSAGE = '가려진(*) 글자를 실제 정보로 채워 주세요';
  var STRICT_RE = /[*＊●○◯◉•]/;
  var SOFT_RUN_RE = /[·xX]{2,}/;
  var SOFT_ANY_RE = /[·xX]/;
  var HANGUL_RE = /[가-힣]/;
  var FIELDS = ['recipient', 'phone', 'address'];
  /** field: 'recipient'(이름) | 'phone' | 'address' */
  function hasMask(value, field) {
    var text = String(value == null ? '' : value);
    if (!text) return false;
    if (STRICT_RE.test(text)) return true;
    if (field === 'phone') return SOFT_ANY_RE.test(text);
    if (field === 'recipient' && SOFT_ANY_RE.test(text) && HANGUL_RE.test(text)) return true;   // 한글 이름에 섞인 x X · = 가림(김x수)
    return SOFT_RUN_RE.test(text);
  }
  function maskedFields(values) {
    var v = values || {};
    return FIELDS.filter(function (f) { return hasMask(v[f], f); });
  }
  return { MESSAGE: MESSAGE, hasMask: hasMask, maskedFields: maskedFields, firstMaskedField: function (v) { return maskedFields(v)[0] || ''; } };
});
