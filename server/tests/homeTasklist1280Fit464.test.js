/**
 * homeTasklist1280Fit464.test.js — 결정 464 회귀가드
 * 실행: node tests/homeTasklist1280Fit464.test.js
 *
 * 홈 「작업 목록」 표(PC)
 *  ① 작업명은 낱말 단위로 접는다 — word-break:break-all 금지(「50건」→「5/0건」, 「세라모크림」→「세라모크/림」 쪼개짐)
 *     띄어쓰기 없는 아주 긴 이름은 overflow-wrap:anywhere 로 칸 안에서만 끊는다
 *  ② 1280~1439 PC 는 칸 좌우 여백을 줄이고(4px) 작업명이 먼저 양보(최소 136px) — 맨 오른쪽 「업체 접속」이 옆으로 밀지 않아도 보인다
 *  ③ 보관함 [↩ 진행중으로 복귀] 는 그 폭에서만 두 줄 · 낱말 단위(글자 그대로 — 안내 문구가 이 이름을 부른다)
 *  ④ 1440 이상 · 휴대폰(≤720) 규칙은 건드리지 않는다(새 규칙은 721~1439 범위 안에만)
 * 실측(가짜 자료 · 크롬): 1280 진행 중 넘침 82→0 · 보관함 132→0 · 1366 보관함 46→0 · 낱말 중간 쪼개짐 11→0(띄어쓰기 없는 이름 1개 제외)
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const WD = fs.readFileSync(path.resolve(__dirname, '..', '..', 'frontend', 'workdesk.html'), 'utf8');
let pass = 0;
function t(name, fn) { fn(); pass++; console.log('  ✓ ' + name); }

const NM = /@media\(min-width:721px\)\{table\.wbl-t td \.wbl-nm\{([^}]*)\}\}/.exec(WD);
t('① 작업명 두 줄 접기 규칙이 있고 낱말 단위다', () => {
  assert.ok(NM, 'PC 작업명 규칙(@media min-width:721px · .wbl-nm)');
  const rule = NM[1];
  assert.ok(/-webkit-line-clamp:2/.test(rule) && /max-width:190px/.test(rule), '결정 421 두 줄·190px 유지');
  assert.ok(/word-break:keep-all/.test(rule), '낱말 단위');
  assert.ok(!/word-break:break-all/.test(rule), 'break-all 금지');
  assert.ok(/overflow-wrap:anywhere/.test(rule), '띄어쓰기 없는 긴 이름은 칸 안에서 끊는다');
});
const MID = /@media\(min-width:721px\) and \(max-width:1439px\)\{([\s\S]*?)\}\}/.exec(WD);
t('② 1280~1439 PC — 칸 여백 4px · 작업명 최소 136px', () => {
  assert.ok(MID, '721~1439 범위 규칙');
  assert.ok(/table\.wbl-t th,table\.wbl-t td\{padding-left:4px;padding-right:4px\}/.test(MID[1]));
  assert.ok(/table\.wbl-t td \.wbl-nm\{min-width:136px\}/.test(MID[1]));
});
t('③ 보관함 복귀 단추 — 그 폭에서만 두 줄 · 낱말 단위 · 글자 그대로', () => {
  assert.ok(/table\.wbl-t \.wbl-b\[onclick\*="doReopen\("\]\{white-space:normal;word-break:keep-all;width:70px/.test(MID[1]));
  assert.ok(/onclick="event\.stopPropagation\(\);doReopen\(\$\{i\}\)">↩ 진행중으로 복귀<\/button>/.test(WD), '복귀 단추 글자 불변');
});
t('④ 새 규칙은 721~1439 안에만 — 1440 이상·휴대폰은 종전', () => {
  const outside = WD.replace(MID[0], '');
  assert.ok(!/table\.wbl-t th,table\.wbl-t td\{padding-left:4px/.test(outside));
  assert.ok(/table\.wbl-t td\{padding:8px 9px;/.test(WD) && /table\.wbl-t th\{[^}]*padding:7px 9px/.test(WD), '기본 여백 9px 유지');
});
console.log(`\nhomeTasklist1280Fit464: ${pass} passed`);
