'use strict';
/**
 * worktableOptionDailyDates.test.js — 작업표 날짜별 상품 줄 수 = 상품별 일건수 (결정 458 · 2026-12-04 제주도아)
 *
 * 사고: 순살백옥돔(왕특 18명·일3 / 특대 10명·일2 / 대왕 18명·일3 · 하루 8)의 작업표가 상품을 줄마다
 *   한 번씩 돌려 적은 뒤 하루 8줄씩 끊어, 12/2 줄이 왕특3·특대3·대왕2 가 됐다. 대왕 세 번째 구매자는 12/3
 *   대왕 줄을 가져가 날짜를 12/2 로 바꿨고, 12/2 특대왕 줄 하나가 빈 채 남아 "하루 8건인데 9명"으로 보였다.
 * 지키는 것: 상품마다 일건수가 다 있으면 그날 줄의 상품 구성 = 일건수(남은 수 한도) · 총 줄 수 불변 ·
 *   일건수가 하나라도 없으면/순차 배분/한 상품이면 종전과 바이트 동일.
 */
const assert = require('assert');
const P = require('../src/utils/worktablePlan');

const TPL = { columns: [{ name: '번호', role: 'seq' }, { name: '구매일자', role: 'dateStr' }, { name: '참여자' }] };
const opt = (value, count, daily) => ({ option_1: { name: '옵션', value }, label: value, pay: 1000, count, daily, review_type_mix: [] });
const woOf = (opts, extra = {}) => ({
  workboard_schema_version: 2, recruit_count: opts.reduce((a, o) => a + o.count, 0), daily_count: 8,
  start_date: '2026-12-02', skip_weekends: true, product_url: 'https://smartstore.naver.com/x/products/1',
  product_options_json: JSON.stringify([{ name: '순살백옥돔', url: '', option_schema_version: 2, product_mode: 'opt',
    base: { pay: 0, count: 0, daily: 0 }, options: opts }]),
  ...extra,
});
const byDay = (plan) => {
  const m = new Map();
  for (const r of plan.rows) {
    const k = r.date || 'none';
    if (!m.has(k)) m.set(k, {});
    const o = String(r.optionKey || '').split('').length ? (r.selection && r.selection.option1Value) || r.optionKey : '';
    m.get(k)[o] = (m.get(k)[o] || 0) + 1;
  }
  return m;
};

let pass = 0;
const t = (name, fn) => { fn(); pass++; console.log('  ✓ ' + name); };

const JEJU = [opt('왕특대왕(500g) 2팩', 18, 3), opt('특대왕(400g) 2팩', 10, 2), opt('대왕(300g) 2팩', 18, 3)];

t('제주도아 순살백옥돔 — 날마다 왕특3·특대2·대왕3, 마지막 날 왕특3·대왕3, 총 46줄', () => {
  const plan = P.buildWorktablePlan({ workOrder: woOf(JEJU), template: TPL });
  assert.strictEqual(plan.rows.length, 46);
  const d = byDay(plan);
  const want = { '2026-12-02': [3, 2, 3], '2026-12-03': [3, 2, 3], '2026-12-04': [3, 2, 3], '2026-12-07': [3, 2, 3],
    '2026-12-08': [3, 2, 3], '2026-12-09': [3, 0, 3] };
  assert.deepStrictEqual([...d.keys()], Object.keys(want));
  for (const [day, [a, b, c]] of Object.entries(want)) {
    const g = d.get(day);
    assert.deepStrictEqual([g['왕특대왕(500g) 2팩'] || 0, g['특대왕(400g) 2팩'] || 0, g['대왕(300g) 2팩'] || 0], [a, b, c], day);
  }
  assert.strictEqual(plan.dates.reduce((n, x) => n + x.count, 0), 46);
  assert.deepStrictEqual(plan.dates.map(x => x.count), [8, 8, 8, 8, 8, 6]);
});

t('날짜 안에서도 상품이 번갈아 깔린다(왕특·특대·대왕·왕특·특대·대왕·왕특·대왕)', () => {
  const plan = P.buildWorktablePlan({ workOrder: woOf(JEJU), template: TPL });
  const first = plan.rows.filter(r => r.date === '2026-12-02').map(r => r.selection.option1Value.slice(0, 3));
  assert.deepStrictEqual(first, ['왕특대', '특대왕', '대왕(', '왕특대', '특대왕', '대왕(', '왕특대', '대왕(']);
});

t('일건수 합이 하루 건수보다 크면 하루 건수에서 끊는다(총 줄 수 불변)', () => {
  const plan = P.buildWorktablePlan({ workOrder: woOf([opt('A', 10, 5), opt('B', 10, 5)], { daily_count: 4 }), template: TPL });
  assert.strictEqual(plan.rows.length, 20);
  assert.ok(plan.dates.every(x => x.count <= 4));
  for (const [, g] of byDay(plan)) assert.ok((g.A || 0) <= 5 && (g.B || 0) <= 5);
});

t('일건수 합이 하루 건수보다 작으면 그날은 일건수 합까지만(상품 일건수 초과 줄 없음)', () => {
  const plan = P.buildWorktablePlan({ workOrder: woOf([opt('A', 6, 1), opt('B', 6, 2)], { daily_count: 8 }), template: TPL });
  assert.strictEqual(plan.rows.length, 12);
  for (const [, g] of byDay(plan)) assert.ok((g.A || 0) <= 1 && (g.B || 0) <= 2);
});

const legacy = (wo) => {
  const a = P.buildWorktablePlan({ workOrder: wo, template: TPL });
  // 종전 계산 = 순환 배분 + 하루 건수로 끊기
  const sel = P.stagedSelectionsFromWorkOrder(wo);
  const { rowOptions } = P.distributeOptions({ total: a.rows.length, options: sel.map(s => ({ key: s.selectionKey, count: s.count })), includeSingle: true,
    distributionMode: wo.product_distribution_mode });
  const { rowDates } = P.distributeDates({ total: a.rows.length, daily: wo.daily_count, startDate: wo.start_date, skipWeekends: true });
  assert.deepStrictEqual(a.rows.map(r => [r.date, r.optionKey]), rowDates.map((d, i) => [d && d.date, rowOptions[i]]));
};
t('순환 위치가 날짜를 넘어 이어진다(일건수 1·1, 하루 1 = 종전과 같은 검정·흰색·검정…)', () => legacy(woOf([opt('검정', 3, 1), opt('흰색', 2, 1)], { daily_count: 1 })));
t('일건수 합이 하루 건수보다 크고 상품 수가 고르지 않아도 모든 줄에 날짜가 있다(리뷰 P2)', () => {
  const plan = P.buildWorktablePlan({ workOrder: woOf([opt('A', 10, 2), opt('B', 5, 2)], { daily_count: 3 }), template: TPL });
  assert.strictEqual(plan.rows.length, 15);
  assert.ok(plan.rows.every(r => r.date), 'null date: ' + plan.rows.filter(r => !r.date).length);
  for (const [, g] of byDay(plan)) assert.ok((g.A || 0) <= 2 && (g.B || 0) <= 2);
});
t('v1 — 두 상품이 같은 옵션 이름을 쓰면 일건수도 합친다(합친 줄 수와 같은 규칙 · 리뷰 P2)', () => {
  const v1 = (label, count, daily) => ({ label, count, daily, pay: 1000 });
  const wo = { recruit_count: 6, daily_count: 3, start_date: '2026-12-02', skip_weekends: true, product_url: 'https://smartstore.naver.com/x/products/1',
    product_options_json: JSON.stringify([{ name: 'P1', options: [v1('A', 2, 1), v1('B', 2, 1)] }, { name: 'P2', options: [v1('A', 2, 1)] }]) };
  const plan = P.buildWorktablePlan({ workOrder: wo, template: TPL });
  assert.strictEqual(plan.rows.length, 6);
  assert.deepStrictEqual(plan.dates.map(x => x.count), [3, 3]);   // A 2·B 1 씩 이틀
  const caps = P.optionDailyCapsFromWorkOrder(wo, false);
  assert.strictEqual(caps.get('a'), 2);
});
t('v1 — 같은 이름 중 하나라도 일건수가 없으면 종전 배분', () => {
  const v1 = (label, count, daily) => ({ label, count, daily, pay: 1000 });
  const wo = { recruit_count: 6, daily_count: 3, start_date: '2026-12-02', skip_weekends: true, product_url: 'https://smartstore.naver.com/x/products/1',
    product_options_json: JSON.stringify([{ name: 'P1', options: [v1('A', 2, 1), v1('B', 2, 1)] }, { name: 'P2', options: [v1('A', 2, 0)] }]) };
  assert.ok(!P.optionDailyCapsFromWorkOrder(wo, false).has('a'));
});
t('일건수가 하나라도 없으면 종전 그대로', () => legacy(woOf([opt('A', 10, 3), opt('B', 10, 0)])));
t('일건수가 모두 같아도 결과가 종전과 같다(3·3·3 하루 9)', () => {
  const wo = woOf([opt('A', 9, 3), opt('B', 9, 3), opt('C', 9, 3)], { daily_count: 9 });
  legacy(wo);
});
t('순차 배분(sequential)은 종전 그대로', () => legacy(woOf(JEJU, { product_distribution_mode: 'sequential' })));
t('상품 하나면 종전 그대로', () => legacy(woOf([opt('A', 20, 3)], { daily_count: 3 })));

console.log(`worktableOptionDailyDates: ${pass} passed`);
