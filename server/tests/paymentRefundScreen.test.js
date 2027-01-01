/**
 * paymentRefundScreen.test.js — 중복입금 회수 화면 배선 고정 (결정 550 · 소스 검사)
 * 실행: node tests/paymentRefundScreen.test.js
 *
 * 화면은 서버 시험이 못 본다. 여기서는 「어디서 열리는가」와 「로그인 없는 안내 화면이 새지 않는가」만 고정한다.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const read = f => fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', f), 'utf8');
const workdesk = read('workdesk.html');
const refund = read('refund.html');
const staff = read('js/payment-refund.js');

let pass = 0;
const failures = [];
function section(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { failures.push(name); console.log('  ✗ ' + name + '\n      ' + String(e && e.message || e).split('\n')[0]); }
}
const scriptSrcs = html => [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map(m => m[1].split('?')[0]);

console.log('\n▶ 중복입금 회수 화면 배선 (결정 550)\n');

section('우클릭 메뉴는 입금 칸 + 관리자·마스터에게만 · 그 줄의 참여자로 연다', () => {
  assert.match(workdesk, /\(isPayCell&&selectedRow&&\(STATE\.role==='master'\|\|STATE\.role==='admin'\) \? row\('[^']*','중복입금 회수','_menuPaymentRefund\(\)'/);
  assert.strictEqual((workdesk.match(/'_menuPaymentRefund\(\)'/g) || []).length, 1, '메뉴 항목은 하나');
  assert.match(workdesk, /function _menuPaymentRefund\(\)\{[^\n]*openPaymentRefund\(\{participantId:String\(id\)\}\)/);
});

section('payment-refund.js 가 workdesk.html 에 실리고 두 입구를 내놓는다', () => {
  assert.ok(scriptSrcs(workdesk).includes('js/payment-refund.js'));
  assert.match(staff, /window\.openPaymentRefund=function/);
  assert.match(staff, /window\.openPaymentRefundList=function/);
});

section('refund.html — 토큰은 # 뒤에서 읽어 헤더로만 보낸다', () => {
  assert.match(refund, /location\.hash/);
  assert.doesNotMatch(refund, /location\.search|URLSearchParams/, '주소의 ? 뒤는 서버 로그에 남는다');
  assert.strictEqual((refund.match(/\bfetch\(/g) || []).length, 1, '요청은 한 곳');
  assert.match(refund, /fetch\(API_BASE_URL\+'\/api\/refund',\{headers:\{'x-refund-token':t\}/);
  assert.doesNotMatch(refund, /\/api\/refund[?\/#]|sendBeacon|XMLHttpRequest/);
});

section('refund.html — 검색 제외 · referrer 없음', () => {
  assert.match(refund, /<meta name="robots" content="noindex,nofollow">/);
  assert.match(refund, /<meta name="referrer" content="no-referrer">/);
});

section('refund.html — 직원 화면에서만 쓰는 파일을 싣지 않는다', () => {
  assert.deepStrictEqual(scriptSrcs(refund), ['api.js']);
  assert.ok(scriptSrcs(read('index.html')).includes('api.js'), 'api.js 는 리뷰어 화면도 쓰는 공용 파일');
  assert.doesNotMatch(refund, /<link\b[^>]*rel="stylesheet"/);
  assert.doesNotMatch(refund, /payment-refund\.js|workdesk/);
});

section('payment-refund.js — 시각을 치는 동안 그 칸을 다시 그리지 않는다(자판 입력이 끊긴다)', () => {
  const line = (staff.match(/else if\(t\.id==='rfdat'\)\{[^\n]*/) || [''])[0];
  assert.match(line, /S\.manual\.at===t\.value\) return;/, '같은 값이면 체크를 풀지 않는다');
  assert.match(line, /S\.sure=false;.*tailHtml\(\).*footer\(\); return; \}/, '체크를 풀고 아래쪽·버튼만 다시 그린 뒤 끝낸다');
  assert.doesNotMatch(line, /\bdraw\(/);
  assert.match(staff, /ov\.oninput=e=>\{ if\(e\.target\.id==='rfdat'\) onChange\(e\); \}/, '사파리는 칸을 벗어나야 change 를 준다');
});

console.log(`\n${failures.length ? '❌' : '✅'} paymentRefundScreen: ${pass}개 통과 · ${failures.length}개 실패\n`);
process.exit(failures.length ? 1 : 0);
