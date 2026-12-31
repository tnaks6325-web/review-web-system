/**
 * wdDpParseYear.test.js — 작업보드 날짜 달력(_wdDpParse)이 연도 없는 칸을 여는 해 (결정 563).
 * 화면 파일에 있는 **실제 함수**를 꺼내 고정 시계로 돌린다(사본 금지).
 * 실행: node tests/wdDpParseYear.test.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '../../frontend/workdesk.html'), 'utf8');
const from = html.indexOf('function _wdDpParse(');
const to = html.indexOf('function openWdDatePicker(', from);
assert(from >= 0 && to > from, 'workdesk.html 에서 _wdDpParse 를 찾지 못했습니다');

function parseOn(day, value) {
  const [y, m, d] = day.split('-').map(Number);
  class FakeDate extends Date {
    constructor(...a) { if (a.length === 0) super(y, m - 1, d, 12); else super(...a); }
  }
  return new Function('Date', `${html.slice(from, to)}\nreturn _wdDpParse;`)(FakeDate)(value);
}

let failed = 0, n = 0;
function t(day, value, year) {
  n++;
  const got = parseOn(day, value);
  if (got && got.y === year) console.log(`  ✓ ${day} 에 「${value}」 → ${year}년`);
  else { failed++; console.log(`  ✗ ${day} 에 「${value}」 → 기대 ${year}년 · 실제 ${got && got.y}년`); }
}

t('2027-01-01', '12 / 30 (수)', 2026);
t('2027-01-01', '12/30', 2026);
t('2027-01-01', '7 / 22 (수)', 2026);
t('2027-01-01', '2 / 28 (일)', 2027);
t('2026-12-31', '1 / 2 (토)', 2027);
t('2026-12-31', '1/2', 2027);

console.log(`\n${n - failed}/${n} 통과`);
process.exit(failed ? 1 : 0);
