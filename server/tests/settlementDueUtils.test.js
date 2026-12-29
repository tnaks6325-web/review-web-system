/**
 * settlementDueUtils.test.js — 광고주 입금기한 계산 규칙(결정 548) 회귀가드. 순수 함수 · DB·시계 없음.
 *
 * 고정(사용자 확정 2026-12-29): 1~15일 시작 = 그달 말일 · 16~말일 시작 = 다음 달 15일 · 주말/공휴일이면 직전 영업일 ·
 *   기한 다음 영업일까지는 「입금 확인 중」 · 직원이 고친 날짜가 자동보다 우선.
 *
 * 실행: node tests/settlementDueUtils.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { autoDueDate, dueState, resolveDue } = require('../src/utils/settlementDue');

let pass = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.message || e)); process.exitCode = 1; }
}

console.log('settlementDueUtils');

t('1~15일 시작 = 그달 말일 · 16일부터 = 다음 달 15일 · 쉬는 날이면 직전 영업일', () => {
  assert.strictEqual(autoDueDate('2027-01-05'), '2027-01-29');   // 31일 일요일
  assert.strictEqual(autoDueDate('2027-01-16'), '2027-02-15');
  assert.strictEqual(autoDueDate('2027-01-20'), '2027-02-15');
  assert.strictEqual(autoDueDate('2026-12-20'), '2027-01-15');   // 해를 넘긴다
  assert.strictEqual(autoDueDate('2027-04-20'), '2027-05-14');   // 15일 토요일
  assert.strictEqual(autoDueDate('2027-12-10'), '2027-12-31');
});

t('경계: 15일과 16일 · 2월 말일 · 공휴일이 이어지면 더 앞으로', () => {
  assert.strictEqual(autoDueDate('2027-01-15'), '2027-01-29');
  assert.strictEqual(autoDueDate('2027-02-01'), '2027-02-26');   // 28일 일요일
  assert.strictEqual(autoDueDate('2026-09-01'), '2026-09-30');
  assert.strictEqual(autoDueDate('2027-08-20'), '2027-09-13');   // 9/15 추석 · 14 연휴 → 13
  assert.strictEqual(autoDueDate('2027-01-23'), '2027-02-15');
});

t('형식 밖·없는 날짜는 null(지어내지 않는다)', () => {
  for (const bad of ['2027-02-30', '2027-13-01', '2027-1-5', '20270105', '', null, undefined, '2027-01-05T00:00:00Z', 20270105])
    assert.strictEqual(autoDueDate(bad), null, String(bad));
});

t('상태: 여유 → 7일 안 → 다음 영업일까지 확인 중 → 지남', () => {
  const at = (today) => dueState('2027-01-15', today);
  assert.strictEqual(at('2027-01-07'), 'ok');
  assert.strictEqual(at('2027-01-08'), 'soon');
  assert.strictEqual(at('2027-01-15'), 'soon');
  assert.strictEqual(at('2027-01-16'), 'checking');
  assert.strictEqual(at('2027-01-17'), 'checking');
  assert.strictEqual(at('2027-01-18'), 'checking');   // 다음 영업일(월) 포함
  assert.strictEqual(at('2027-01-19'), 'over');
});

t('상태: 날짜가 틀리면 null', () => {
  assert.strictEqual(dueState('2027-02-30', '2027-01-01'), null);
  assert.strictEqual(dueState('2027-01-15', ''), null);
  assert.strictEqual(dueState(null, '2027-01-01'), null);
});

t('직원 지정이 자동을 이긴다(시작일·적용 시작일이 없어도)', () => {
  assert.deepStrictEqual(resolveDue({ override: '2027-03-03', startDate: '2027-01-05', ruleFrom: '2027-01-01', today: '2027-01-01' }),
    { dueDate: '2027-03-03', dueState: 'ok', dueSource: 'manual' });
  assert.deepStrictEqual(resolveDue({ override: '2027-01-02', startDate: null, ruleFrom: null, today: '2027-01-01' }),
    { dueDate: '2027-01-02', dueState: 'soon', dueSource: 'manual' });
});

t('자동은 적용 시작일 이후에 시작한 계약에만', () => {
  const base = { override: null, today: '2027-01-01' };
  assert.deepStrictEqual(resolveDue({ ...base, startDate: '2027-01-05', ruleFrom: '2027-01-05' }),
    { dueDate: '2027-01-29', dueState: 'ok', dueSource: 'auto' });
  assert.strictEqual(resolveDue({ ...base, startDate: '2027-01-04', ruleFrom: '2027-01-05' }), null);
  assert.strictEqual(resolveDue({ ...base, startDate: '2027-01-05', ruleFrom: null }), null);
  assert.strictEqual(resolveDue({ ...base, startDate: null, ruleFrom: '2027-01-01' }), null);
  assert.strictEqual(resolveDue({ ...base, startDate: '2027-02-30', ruleFrom: '2027-01-01' }), null);
});

t('공휴일 목록·DB·시계를 따로 갖지 않는다', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'utils', 'settlementDue.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.ok(/require\('\.\/krHolidays'\)/.test(src), '공휴일 단일 출처');
  assert.ok(!/['"]\d{4}-\d{2}-\d{2}['"]/.test(src), '날짜 목록 사본 금지');
  assert.ok(!/new Date\(\)|Date\.now\(|db\/pool/.test(src), '시계·DB 접근 금지');
});

console.log(`\n${process.exitCode ? '❌' : '✅'} settlementDueUtils: ${pass} 통과`);
