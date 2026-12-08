'use strict';
/**
 * 결정 473 — 리뷰어 화면 실패 문장 도우미(`_rvFail` · `_rvErrAlert`)를 vm 샌드박스 테스트에 싣는다.
 * 화면 함수를 잘라 돌리는 테스트가 실패 갈래까지 지나가면 이 이름이 필요하다 — 사본을 만들지 않고 **실물**(search-app.js · index.html)을 잘라 준다.
 *   const { rvFailSrc } = require('./helpers/rvFailSandbox');
 *   vm.runInContext(rvFailSrc(), ctx);
 * 샌드박스에 apiFailText 가 없으면 도우미는 「앞말 — 원문」(옛 api.js 갈래)으로 답한다.
 */
const fs = require('fs');
const path = require('path');
const FE = path.resolve(__dirname, '..', '..', '..', 'frontend');

function cut(src, name) {
  const i = src.indexOf('function ' + name + '(');
  if (i < 0) throw new Error('rvFailSandbox: ' + name + ' 없음');
  let d = 0, j = src.indexOf('{', i);
  for (; j < src.length; j++) { if (src[j] === '{') d++; else if (src[j] === '}' && --d === 0) break; }
  return src.slice(i, j + 1);
}
function rvFailSrc() {
  const sa = fs.readFileSync(path.join(FE, 'js', 'search-app.js'), 'utf8');
  const ix = fs.readFileSync(path.join(FE, 'index.html'), 'utf8');
  return cut(sa, '_rvFail') + '\n' + cut(ix, '_rvErrAlert') + '\n';
}
module.exports = { rvFailSrc };
