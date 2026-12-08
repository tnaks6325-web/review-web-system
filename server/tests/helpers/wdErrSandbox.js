'use strict';
/**
 * 결정 469 — 작업보드 실패 문장 한 벌(_wdErr · _wdFail · toastErr)을 vm 샌드박스 테스트에 싣는 도우미.
 * 작업보드 함수를 잘라 vm 으로 돌리는 테스트가 실패 알림 자리까지 지나가면 이 함수들이 필요하다 — 사본을 만들지 않고
 * **실제 api.js(apiFailReason) + workdesk.html(_wdReason/_wdErr/_wdFail)** 를 그대로 실어 준다.
 *   const { wdErrSandbox } = require('./helpers/wdErrSandbox');
 *   Object.assign(ctx, wdErrSandbox({ onErr: m => { msg = m; } }));   // toastErr 는 onErr 로 받는다
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const FE = path.resolve(__dirname, '..', '..', '..', 'frontend');

function cut(src, name) {
  const i = src.indexOf('function ' + name + '(');
  if (i < 0) throw new Error('wdErrSandbox: ' + name + ' 없음');
  let d = 0, j = src.indexOf('{', i);
  for (; j < src.length; j++) { if (src[j] === '{') d++; else if (src[j] === '}' && --d === 0) break; }
  return src.slice(i, j + 1);
}
function apiPart(api) {
  const a = api.indexOf('function apiFriendlyErrorMessage(');
  const b = api.indexOf('function apiFailReason(');
  return api.slice(a, api.indexOf('const API_ERROR_CODE_TEXT')) + api.slice(api.indexOf('const API_ERROR_CODE_TEXT'), b) + cut(api, 'apiFailReason') + '\n' + cut(api, 'apiFailText');   // 결정 472: 문장 조립 한 벌
}
function wdErrSandbox(opts) {
  const o = opts || {};
  const api = fs.readFileSync(path.join(FE, 'api.js'), 'utf8');
  const wd = fs.readFileSync(path.join(FE, 'workdesk.html'), 'utf8');
  const c = {};
  vm.createContext(c);
  vm.runInContext(apiPart(api) + '\n' + cut(wd, '_wdReason') + cut(wd, '_wdErr') + cut(wd, '_wdFail')
    + '\nthis.apiFailReason=apiFailReason;this._wdReason=_wdReason;this._wdErr=_wdErr;this._wdFail=_wdFail;', c);
  return {
    apiFailReason: c.apiFailReason, _wdReason: c._wdReason, _wdErr: c._wdErr, _wdFail: c._wdFail,
    toastErr: typeof o.onErr === 'function' ? o.onErr : () => {}
  };
}
module.exports = { wdErrSandbox };
