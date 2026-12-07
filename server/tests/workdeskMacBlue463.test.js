/**
 * workdeskMacBlue463.test.js — 결정 463 회귀가드
 * 실행: node tests/workdeskMacBlue463.test.js
 *
 * 직원 화면(리뷰웹시스템[3버전])
 *  ① 이름 첫 글자 동그라미(이니셜 아바타)가 문의 목록·작업보드 미니 문의에 다시 생기지 않는다(결정 452 금지)
 *  ② 기본 파랑 변수 = 맥 파랑(채움·선택 #007aff · 글자/진한 #0066cc)
 *  ③ 직원 화면 전용 파일에 옛 파랑(토스 #3182f6 · #2563eb · #1d4ed8 등 중간 밝기 파랑)이 다시 들어오지 않는다
 *     — 허용: #007aff · #0066cc · #80bdff, 아주 진한 남색(제목 글자)·하늘색·보라·아주 옅은 바탕은 범위 밖
 *  ④ 파란 글자는 진한 쪽(color:var(--accent) 대신 var(--accent-deep)) — 흰 바탕 작은 글자 대비 4.5:1
 * ★ 리뷰어 화면과 같이 쓰는 파일(campaign-cards·campaign-workdetail·drive-thumb·cs-review-edit-card·reviewer-purchase-capture)은 범위 밖.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const FE = path.resolve(__dirname, '..', '..', 'frontend');
const read = f => fs.readFileSync(path.join(FE, f), 'utf8');
let pass = 0;
function t(name, fn) { fn(); pass++; console.log('  ✓ ' + name); }

const STAFF_ONLY = ['workdesk.html', 'js/product-reader-gate.js', 'css/payment-c-style.css', 'js/home-payment-result.js',
  'js/work-order-detail.js', 'js/cs-inquiry.js', 'js/workdesk-cs-mini.js', 'js/campaign-daily-plan.js', 'js/campaign-reviewer-gate.js',
  'js/shortage-prompt.js', 'js/sequential-end-prompt.js', 'js/option-alert-prompt.js', 'js/price-alert-prompt.js', 'js/reconcile-prompt.js',
  'js/staff-notice-prompt.js', 'js/recruit-modal.js', 'js/paste-ready.js', 'js/manual-order.js', 'js/index-recruit.js',
  'js/recruit-shop-import.js', 'js/admin-settings.js'];

function hls(h) {
  const [r, g, b] = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255);
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), L = (mx + mn) / 2, d = mx - mn;
  if (!d) return { H: 0, L, S: 0 };
  const S = L > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  let H = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { H: H / 6, L, S };
}
// 바꾼 도구(mac_blue463)와 같은 범위: 파랑 색상 · 채도 있음 · 남색(L<.36)과 아주 옅은 바탕(L>.78) 제외 · 옅은 tint 는 채도 .6 초과만
function isOldBlue(h) {
  h = h.toLowerCase();
  if (['007aff', '0066cc', '80bdff'].includes(h)) return false;
  const { H, L, S } = hls(h);
  if (!(H >= 0.58 && H <= 0.69 && S > 0.45)) return false;
  if (L < 0.36 || L > 0.78) return false;
  if (L >= 0.62) return S > 0.6;
  return true;
}

t('① 문의 목록·미니 문의에 이름 첫 글자 동그라미가 없다', () => {
  const mini = read('js/workdesk-cs-mini.js'), cs = read('js/cs-inquiry.js'), wd = read('workdesk.html');
  assert.ok(!/wdcsmini-avatar/.test(mini), '미니 문의 아바타 칸');
  assert.ok(!/\.wdcsmini-avatar\s*\{/.test(wd), '미니 문의 아바타 모양');
  for (const [nm, src] of [['미니 문의', mini], ['문의 목록', cs]]) {
    assert.ok(!/reviewerName[^;\n]{0,40}\.charAt\(0\)/.test(src), nm + ' — 이름 첫 글자를 꺼내지 않는다');
  }
  assert.ok(!/border-radius:50%[^"`]{0,200}\$\{initial\}/.test(cs), '문의 목록 동그라미');
});
t('② 기본 파랑 변수 = 맥 파랑', () => {
  const wd = read('workdesk.html');
  assert.ok(/--accent:#007aff;--accent-soft:#eaf3ff;--accent-deep:#0066cc;--accent-line:#cce4ff;/.test(wd));
});
t('③ 직원 화면 전용 파일에 옛 파랑이 없다', () => {
  const bad = [];
  for (const f of STAFF_ONLY) {
    const src = read(f);
    for (const m of src.matchAll(/#([0-9a-fA-F]{6})\b/g)) if (isOldBlue(m[1])) bad.push(f + ' #' + m[1]);
    for (const m of src.matchAll(/rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,/g)) {
      const hex = [m[1], m[2], m[3]].map(x => Number(x).toString(16).padStart(2, '0')).join('');
      if (hex !== '007aff' && isOldBlue(hex)) bad.push(f + ' rgba(' + m[1] + ',' + m[2] + ',' + m[3] + ')');
    }
  }
  assert.deepStrictEqual(bad.slice(0, 20), [], '옛 파랑 ' + bad.length + '곳');
});
t('④ 파란 글자는 진한 쪽 — color:var(--accent) 직결 없음', () => {
  for (const f of STAFF_ONLY) assert.ok(!/(?<![-\w])color\s*:\s*var\(--accent\)/.test(read(f)), f);
});
t('범위 밖 — 리뷰어 화면과 같이 쓰는 파일은 이번에 바꾸지 않는다(대상 목록에 없음)', () => {
  for (const f of ['js/campaign-cards.js', 'js/campaign-workdetail.js', 'js/drive-thumb.js', 'js/cs-review-edit-card.js', 'js/reviewer-purchase-capture.js'])
    assert.ok(!STAFF_ONLY.includes(f), f);
});
console.log(`\nworkdeskMacBlue463: ${pass} passed`);
