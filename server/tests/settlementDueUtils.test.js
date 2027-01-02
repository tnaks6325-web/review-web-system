/**
 * settlementDueUtils.test.js — 광고주 입금기한 계산 규칙(결정 570) 회귀가드. 순수 함수 · DB·시계 없음.
 *
 * 고정(사용자 확정 2026-12-29 · 개정 2): 기준은 「수량 확정일」 — 1~15일 확정 = 그달 약속일(기본 말일) ·
 *   16~말일 확정 = 다음 달 약속일(기본 15일) · 주말/공휴일이면 직전 영업일 · 기한 다음 영업일까지는 「입금 확인 중」 ·
 *   직원이 직접 정한 날짜가 자동보다 우선 · 확정 가능 = 구매·리뷰가 정원의 2%(최소 1건) 안으로 찼을 때.
 *
 * 실행: node tests/settlementDueUtils.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { autoDueDate, dueState, resolveDue, isReady } = require('../src/utils/settlementDue');

let pass = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.message || e)); process.exitCode = 1; }
}

console.log('settlementDueUtils');

t('기본값: 1~15일 확정 = 그달 말일 · 16일부터 = 다음 달 15일 · 쉬는 날이면 직전 영업일', () => {
  assert.strictEqual(autoDueDate('2027-01-10'), '2027-01-29');   // 31일 일요일
  assert.strictEqual(autoDueDate('2027-01-15'), '2027-01-29');
  assert.strictEqual(autoDueDate('2027-01-16'), '2027-02-15');
  assert.strictEqual(autoDueDate('2026-12-31'), '2027-01-15');   // 해를 넘긴다
  assert.strictEqual(autoDueDate('2027-04-20'), '2027-05-14');   // 15일 토요일
  assert.strictEqual(autoDueDate('2027-12-10'), '2027-12-31');
  assert.strictEqual(autoDueDate('2027-02-01'), '2027-02-26');   // 28일 일요일
  assert.strictEqual(autoDueDate('2027-08-20'), '2027-09-13');   // 9/15 추석 · 14 연휴 → 13
  assert.strictEqual(autoDueDate('2027-01-10', {}), '2027-01-29');
});

t('업체별 약속일: 그달 며칠 · 다음 달 며칠 · 0 = 말일', () => {
  assert.strictEqual(autoDueDate('2027-01-10', { payFirst: 25 }), '2027-01-25');
  assert.strictEqual(autoDueDate('2026-12-31', { paySecond: 10 }), '2027-01-08');   // 10일 일요일
  assert.strictEqual(autoDueDate('2027-02-01', { payFirst: 20 }), '2027-02-19');    // 20일 토요일
  assert.strictEqual(autoDueDate('2027-01-20', { paySecond: 0 }), '2027-02-26');    // 다음 달 말일
  assert.strictEqual(autoDueDate('2027-01-10', { payFirst: 0, paySecond: 28 }), '2027-01-29');
  assert.strictEqual(autoDueDate('2027-01-16', { payFirst: 25, paySecond: 15 }), '2027-02-15', '16일 확정은 payFirst 를 쓰지 않는다');
  assert.strictEqual(autoDueDate('2027-01-15', { payFirst: 25, paySecond: 5 }), '2027-01-25', '15일 확정은 paySecond 를 쓰지 않는다');
});

t('약속일 범위 밖(그달 0·16~28 · 다음 달 0~28 · 정수만)은 null', () => {
  for (const payFirst of [15, 29, -1, 1, 20.5, '25', null, NaN])
    assert.strictEqual(autoDueDate('2027-01-10', { payFirst }), null, 'payFirst ' + payFirst);
  for (const paySecond of [29, -1, 1.5, '10', null, NaN])
    assert.strictEqual(autoDueDate('2027-01-20', { paySecond }), null, 'paySecond ' + paySecond);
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

t('확정 가능: 모자란 수가 정원의 2%(최소 1건) 안', () => {
  const r = (target, filled, submitted) => isReady({ target, filled, submitted });
  assert.strictEqual(r(300, 299, 299), true);
  assert.strictEqual(r(200, 200, 199), true);
  assert.strictEqual(r(100, 100, 99), true);
  assert.strictEqual(r(300, 300, 250), false);
  assert.strictEqual(r(50, 40, 27), false);
  assert.strictEqual(r(200, 0, 0), false);
  assert.strictEqual(r(100, 100, 98), true, '2% 딱 맞음');
  assert.strictEqual(r(100, 100, 97), false, '2% 넘음');
  assert.strictEqual(r(100, 97, 100), false, '구매 쪽도 같은 기준');
  assert.strictEqual(r(40, 39, 39), true, '2% 가 1건 미만이면 1건');
  assert.strictEqual(r(40, 40, 38), false);
  assert.strictEqual(r(300, 305, 305), true, '정원을 넘겨 채움');
});

t('확정 가능: 정원이 0 이거나 값을 모르면 false', () => {
  assert.strictEqual(isReady({ target: 0, filled: 0, submitted: 0 }), false);
  for (const target of [null, undefined, NaN, '300'])
    assert.strictEqual(isReady({ target, filled: 300, submitted: 300 }), false, 'target ' + target);
  for (const v of [null, undefined, NaN, '300']) {
    assert.strictEqual(isReady({ target: 300, filled: v, submitted: 300 }), false, 'filled ' + v);
    assert.strictEqual(isReady({ target: 300, filled: 300, submitted: v }), false, 'submitted ' + v);
  }
  assert.strictEqual(isReady(), false);
});

t('확정 가능: 여유분은 정원 전체를 덮지 못한다(정원 1건은 다 차야 한다)', () => {
  const r = (target, filled, submitted) => isReady({ target, filled, submitted });
  assert.strictEqual(r(1, 0, 0), false, '1/0/0');
  assert.strictEqual(r(1, 1, 0), false, '1/1/0');
  assert.strictEqual(r(1, 0, 1), false, '1/0/1');
  assert.strictEqual(r(1, 1, 1), true, '1/1/1');
  assert.strictEqual(r(2, 1, 1), true, '2/1/1');
  assert.strictEqual(r(2, 0, 0), false, '2/0/0');
  assert.strictEqual(r(200, 200, 199), true, '200/200/199');
  assert.strictEqual(r(300, 299, 299), true, '300/299/299');
  assert.strictEqual(r(50, 40, 27), false, '50/40/27');
});

t('직원 지정이 자동을 이긴다(확정일이 없어도)', () => {
  assert.deepStrictEqual(resolveDue({ override: '2027-03-03', confirmedOn: '2027-01-05', today: '2027-01-01' }),
    { dueDate: '2027-03-03', dueState: 'ok', dueSource: 'manual' });
  assert.deepStrictEqual(resolveDue({ override: '2027-01-02', today: '2027-01-01' }),
    { dueDate: '2027-01-02', dueState: 'soon', dueSource: 'manual' });
});

t('자동 = 확정일 + 업체 약속일 · 확정일이 없으면 기한 없음 · 작업 시작일은 보지 않는다', () => {
  const today = '2027-01-01';
  assert.deepStrictEqual(resolveDue({ confirmedOn: '2027-01-10', today }),
    { dueDate: '2027-01-29', dueState: 'ok', dueSource: 'auto' });
  assert.deepStrictEqual(resolveDue({ confirmedOn: '2027-01-10', payFirst: 25, paySecond: 15, today }),
    { dueDate: '2027-01-25', dueState: 'ok', dueSource: 'auto' });
  assert.strictEqual(resolveDue({ today }), null);
  assert.strictEqual(resolveDue({ confirmedOn: null, startDate: '2027-01-05', ruleFrom: '2027-01-01', today }), null);
  assert.strictEqual(resolveDue({ confirmedOn: '2027-02-30', today }), null);
});

t('공휴일 목록·DB·시계를 따로 갖지 않는다', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'utils', 'settlementDue.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.ok(/require\('\.\/krHolidays'\)/.test(src), '공휴일 단일 출처');
  assert.ok(!/['"]\d{4}-\d{2}-\d{2}['"]/.test(src), '날짜 목록 사본 금지');
  assert.ok(!/new Date\(\)|Date\.now\(|db\/pool/.test(src), '시계·DB 접근 금지');
});

console.log(`\n${process.exitCode ? '❌' : '✅'} settlementDueUtils: ${pass} 통과`);
