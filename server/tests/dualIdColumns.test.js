'use strict';
// 동시진행 작업표 아이디 열 — 주문번호·금액처럼 「네이버id」「쿠팡id」 둘로 나누고, 빈 일반 「id」 열은 만들지 않는다.
const test = require('node:test');
const assert = require('node:assert/strict');
const plan = require('../src/utils/worktablePlan');
const { mapOrderToSheetRow } = require('../src/services/orderLedger.service');
const names = (template, extra = {}) => plan.buildColumns({ template, channel: 'naver', dualChannel: true, ...extra }).map(c => c.name);
const dp = { naver: { orderNum: 'N1', userId: 'navid', paidAmount: 1 }, coupang: { orderNum: 'C1', userId: 'cpid', paidAmount: 2 } };

test('템플릿의 일반 아이디 열 자리에 「네이버id」「쿠팡id」가 대신 들어간다(빈 id 열 없음)', () => {
  const cols = names({ core: ['번호', '수취인', 'id', '연락처', '결제금액'], channels: { naver: ['네이버아이디'] } });
  assert.deepEqual(cols.slice(0, 5), ['번호', '수취인', '네이버id', '쿠팡id', '연락처']);
  assert.ok(!cols.includes('id') && !cols.includes('네이버아이디'));
  assert.equal(cols.filter(c => /id$/i.test(c)).length, 2, '아이디 열은 정확히 두 개');
  for (const h of ['네이버 주문번호', '쿠팡 주문번호', '네이버 금액', '쿠팡 금액']) assert.ok(cols.includes(h), h);
});

test('템플릿에 아이디 열이 없으면 끝에 붙고 · 상품아이디 같은 관리자 열은 건드리지 않는다', () => {
  const cols = names({ core: ['수취인', '상품아이디', '연락처'], channels: { naver: [] } });
  assert.ok(cols.includes('상품아이디'));
  assert.deepEqual(cols.slice(-2), ['네이버id', '쿠팡id']);
});

test('동시진행이 아닌 작업표는 바이트 동일(아이디 열 그대로)', () => {
  const t = { core: ['번호', '수취인', 'id', '연락처'], channels: { naver: ['네이버아이디'] } };
  assert.deepEqual(plan.buildColumns({ template: t, channel: 'naver' }).map(c => c.name), ['번호', '수취인', 'id', '연락처', '네이버아이디']);
});

test('제출값이 각 열에 들어간다 — 새 이름도 옛 이름(네이버아이디·쿠팡ID)도', () => {
  const fresh = names({ core: ['수취인', 'id'], channels: {} });
  const r1 = mapOrderToSheetRow(fresh, { dualPurchases: dp });
  assert.equal(r1[fresh.indexOf('네이버id')], 'navid');
  assert.equal(r1[fresh.indexOf('쿠팡id')], 'cpid');
  const old = ['네이버 주문번호', '쿠팡 주문번호', '네이버아이디', '쿠팡ID'];
  assert.deepEqual(mapOrderToSheetRow(old, { dualPurchases: dp }), ['N1', 'C1', 'navid', 'cpid']);
});

test('아이디가 둘 이상일 때 일반 규칙이 비워 두는 안전장치는 그대로(동시진행 전용 값 채우기가 먼저 본다)', () => {
  const h = ['수취인', 'id', '쿠팡id'];
  const r = mapOrderToSheetRow(h, { userId: 'x', recipient: '조' });
  assert.equal(r[1], null);
  assert.equal(r[2], null);
});
