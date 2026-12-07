/**
 * staffPhoneFit465.test.js — 결정 465 회귀가드
 * 실행: node tests/staffPhoneFit465.test.js
 *
 * 직원 화면(리뷰웹시스템[3버전])을 휴대폰(≤720px)으로 볼 때
 *  ① C/S 문의: 방을 누르면 대화창이 목록 자리를 대신하고 [‹ 목록]으로 돌아간다
 *     (종전: 목록 360px 옆에 대화창이 2px 로 화면 밖에 그려져 읽지도 답하지도 못했다) — PC 는 종전 나란히
 *  ② 작업보드 제목 줄: 폰에서만 단추를 아래 줄로 접는다(종전 6개가 화면 오른쪽 밖) · [⋯] 메뉴가 화면 왼쪽 밖이면 왼쪽 맞춤
 *  ③ 작업보드 표: 폰 + 기본 고정이면 고정 칸 폭을 화면 45% 안으로(최소 1칸) — 사람이 고른 고정은 그대로 · PC 는 종전 「수취인까지」
 *  ④ 폰에서는 PC 전용 [사이드바 숨기기]·[전체화면] 을 숨긴다
 * ③ 은 buildGrid 의 고정 칸 계산 줄을 vm 으로 꺼내 실제로 돌린다.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const FE = path.resolve(__dirname, '..', '..', 'frontend');
const WD = fs.readFileSync(path.join(FE, 'workdesk.html'), 'utf8');
const CS = fs.readFileSync(path.join(FE, 'js', 'cs-inquiry.js'), 'utf8');
let pass = 0;
function t(name, fn) { fn(); pass++; console.log('  ✓ ' + name); }

// cs-inquiry 를 가짜 window 에 싣고 마크업(HTML 문자열)을 꺼낸다
function loadCs() {
  const win = {}; const ctx = { window: win, document: { getElementById: () => null, addEventListener() {} }, console };
  vm.createContext(ctx); vm.runInContext(CS, ctx); return win;
}

t('① C/S 폰 — 분할 틀 이름표 + 폰 묶음(목록 폭 가득 · 대화창은 열렸을 때만 · [‹ 목록])', () => {
  const html = loadCs().CsInquiry.html;
  assert.ok(html.includes('<div class="cs-split" style="display:flex;gap:12px;align-items:stretch;height:calc(100vh - 250px)'), '분할 틀(PC 인라인 그대로)');
  const m = /@media\(max-width:720px\)\{#tab-cs-inquiry\{[\s\S]*?\}\}/.exec(html); assert.ok(m, '폰 묶음');
  const r = m[0];
  for (const need of ['#tab-cs-inquiry #csRoomListWrap{width:auto !important', '#tab-cs-inquiry #csConvPane{display:none !important',
    '#tab-cs-inquiry.cs-conv-open #csRoomListWrap{display:none !important}', '#tab-cs-inquiry.cs-conv-open #csConvPane{display:flex !important',
    '#tab-cs-inquiry .cs-back{display:inline-flex}', '#tab-cs-inquiry #csCtxWrap{flex-direction:column}', '.cs-conv-body{display:contents !important}',
    '#csReplyText', 'font-size:16px !important'])
    assert.ok(r.includes(need), '폰 규칙: ' + need);
  assert.ok(/\.cs-back\{display:none;/.test(html), 'PC 에선 [‹ 목록] 숨김');
});
t('① 대화 열기·닫기가 cs-conv-open 을 붙이고 뗀다 · [‹ 목록] 은 머리줄 접기와 겹치지 않는다', () => {
  assert.ok(/const tabEl = document\.getElementById\("tab-cs-inquiry"\);\s*if \(tabEl\) tabEl\.classList\.add\("cs-conv-open"\);/.test(CS));
  assert.ok(/function csCloseConversation\(\) \{\s*_csActiveThreadId = null;\s*const tabEl = document\.getElementById\("tab-cs-inquiry"\);\s*if \(tabEl\) tabEl\.classList\.remove\("cs-conv-open"\);/.test(CS));
  assert.ok(/<button type="button" class="cs-back" onclick="event\.stopPropagation\(\);csBackToList\(\)"/.test(CS), '머리줄(접기) 클릭으로 번지지 않게');
  const win = loadCs(); assert.strictEqual(typeof win.csBackToList, 'function', '전역 공개');
});
t('② 작업보드 제목 줄 — 폰에서만 접기 · ⋯ 메뉴 왼쪽 밖 보정', () => {
  assert.ok(/@media\(max-width:720px\)\{\.mh\.mh-wb\{flex-wrap:wrap;row-gap:6px\}\.mh\.mh-wb \.mh-title\{flex:1 1 100%\}\}/.test(WD));
  assert.ok(/\.mh\.mh-wb\{flex-wrap:nowrap\}/.test(WD), 'PC 는 한 줄 유지(결정 069)');
  assert.ok(/const r=m\.getBoundingClientRect\(\); if\(r\.left<8\)\{ m\.style\.left='0'; m\.style\.right='auto'; \}/.test(WD));
});
t('③ 표 고정 칸 — 폰+기본이면 화면 45% 안, 사람이 고른 고정·PC 는 종전', () => {
  const a = WD.indexOf('  let frozenN=0; for(const c of vcols)'); const b = WD.indexOf('  const lefts=[];', a);
  assert.ok(a > 0 && b > a); const blk = WD.slice(a, b);
  const nar = /function _gridNarrow\(\)\{[^\n]*\}/.exec(WD); assert.ok(nar);
  const run = (narrow, freezeUpto, vw) => {
    const W = { 참여자: 144, 연락처: 110, 번호: 60, 구매일자: 90, 주문번호: 130, 수취인: 90, 연락처2: 110, 주소: 300 };
    const vcols = Object.keys(W).map(k => ({ key: k })); const fset = new Set(Object.keys(W).slice(0, 7));
    const ctx = { vcols, fset, STATE: { freezeUpto }, _colW: k => W[k], window: { matchMedia: () => ({ matches: narrow }) }, matchMedia: () => ({ matches: narrow }),
      document: { documentElement: { clientWidth: vw } }, innerWidth: vw, out: 0 };
    vm.createContext(ctx); vm.runInContext(nar[0] + '\n' + blk + '\nout=frozenN;', ctx); return ctx.out;
  };
  assert.strictEqual(run(false, null, 1440), 7, 'PC 기본 = 수취인까지 7칸(종전)');
  assert.strictEqual(run(true, null, 390), 1, '폰 기본 = 참여자 1칸(144 ≤ 175)');
  assert.strictEqual(run(true, null, 700), 3, '작은 태블릿 700 = 45%(315) 안 = 3칸(144+110+60=314)');
  assert.strictEqual(run(true, '수취인', 390), 7, '사람이 고른 고정은 그대로');
  assert.ok(/기본\(수취인까지\)/.test(WD) && /_gridNarrow\(\)\?'기본\(폰: 앞 칸만\)':'기본\(수취인까지\)'/.test(WD), '고정 고르기 이름도 폰에선 사실대로');
});
t('④ 폰에서 PC 전용 [사이드바 숨기기]·[전체화면] 숨김', () => {
  assert.ok(/@media\(max-width:720px\)\{#railToggle,#wideToggle\{display:none !important\}\}/.test(WD));
});
console.log(`\nstaffPhoneFit465: ${pass} passed`);
