'use strict';
/**
 * 결정 498 — 리뷰어 홈 늦음 안내 도우미(`_rhSlowStart` · `_rhSlowStop` · `_rhSlowLatest` · `_rhBustTake` · `_rhLoadingInner` …)를
 * 화면 함수를 잘라 돌리는 vm 테스트에 싣는다. 사본 없이 **실물**(index.html 의 `var _RH_SLOW_MS` 부터 `_rhFetchJson` 앞까지)을 잘라 준다.
 *   const { rhSlowSrc } = require('./helpers/rhSlowSandbox');
 *   vm.runInContext(rhSlowSrc() + fnSrc(HTML, 'loadRecruitPreview'), ctx);
 * 샌드박스에 setTimeout·clearTimeout 이 없으면 아무것도 안 하는 것으로 채운다(6초 늦음 글은 그 테스트의 관심 밖).
 */
const fs = require('fs');
const path = require('path');
const IX = path.resolve(__dirname, '..', '..', '..', 'frontend', 'index.html');

function rhSlowSrc() {
  const s = fs.readFileSync(IX, 'utf8');
  const a = s.indexOf('var _RH_SLOW_MS');
  const b = s.indexOf('async function _rhFetchJson(');
  if (a < 0 || b < a) throw new Error('rhSlowSandbox: 도우미 자리를 못 찾음');
  return "if (typeof setTimeout === 'undefined') this.setTimeout = function () { return 0; };\n"
    + "if (typeof clearTimeout === 'undefined') this.clearTimeout = function () {};\n"
    // 가짜 document 에 querySelectorAll 이 없으면 빈 목록 — 늦음 글을 칠할 줄이 없는 것과 같다
    + "if (typeof document !== 'undefined' && document && typeof document.querySelectorAll !== 'function') document.querySelectorAll = function () { return []; };\n"
    + s.slice(a, b) + '\n';
}
module.exports = { rhSlowSrc };
