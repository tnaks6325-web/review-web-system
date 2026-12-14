'use strict';

// 2026-12-14 신고 — 공고 폼의 「유형별 리뷰비」는 별표(필수)인데 두 칸을 비운 채 저장돼 실배송·빈박스가 전부 한 칸 리뷰비로 나갔다.
// 원인: 두 칸이 비면 payload 에 이 칸을 아예 안 실어(= 서버가 "구 화면" 으로 읽어 검사를 건너뜀). 폼 함수를 **글자 그대로 잘라 실제 실행**해 고정한다.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '../../frontend/js/index-recruit.js'), 'utf8').replace(/\r\n/g, '\n');
const a = src.indexOf('function _rfDeliveryDetailPayload() {');
const b = src.indexOf('\nwindow.rfToggleCashReceipt', a);
assert.ok(a > 0 && b > a, '함수 블록을 찾지 못했다');
const code = src.slice(a, b);

const run = (values, rows = { mix: true, fee: true, recall: true }) => {
  const el = id => (id in values ? { value: values[id] } : null);
  const doc = { getElementById: id => {
    if (id === 'rf_delivery_mix_row') return rows.mix ? {} : null;
    if (id === 'rf_delivery_fee_row') return rows.fee ? {} : null;
    if (id === 'rf_recall_row') return rows.recall ? {} : null;
    return el(id);
  } };
  const ctx = vm.createContext({ document: doc, Number, Math, String });
  vm.runInContext(code + '\nthis.fn = _rfDeliveryDetailPayload;', ctx);
  return JSON.parse(JSON.stringify(ctx.fn()));   // 다른 실행 영역의 객체 → 보통 객체(deepStrictEqual 의 프로토타입 비교 회피)
};

const MIXED = { rf_delivery_type: '혼합', rf_delivery_real_count: '5', rf_delivery_empty_count: '5' };

// ★ 혼합 + 두 칸 비움 → 비어 있어도 보낸다(서버가 거절하게) — 빈 칸을 0원으로 바꾸지 않는다
let p = run({ ...MIXED, rf_delivery_real_review_fee: '', rf_delivery_empty_review_fee: '' });
assert.deepStrictEqual(p.delivery_review_fee_mix, [{ type: 'real', reviewFee: '' }, { type: 'empty', reviewFee: '' }]);

// 한 칸만 → 빈 값 그대로(0원 변환 금지)
p = run({ ...MIXED, rf_delivery_real_review_fee: '0', rf_delivery_empty_review_fee: '' });
assert.deepStrictEqual(p.delivery_review_fee_mix, [{ type: 'real', reviewFee: '0' }, { type: 'empty', reviewFee: '' }]);

// 0원 · 1,000원 정상
p = run({ ...MIXED, rf_delivery_real_review_fee: '0', rf_delivery_empty_review_fee: '1000' });
assert.deepStrictEqual(p.delivery_review_fee_mix, [{ type: 'real', reviewFee: '0' }, { type: 'empty', reviewFee: '1000' }]);

// 혼합이 아닌데 값이 남아 있으면 비우라고 빈 배열 · 값도 없으면 안 보냄(종전)
p = run({ rf_delivery_type: '빈박스', rf_delivery_real_review_fee: '0', rf_delivery_empty_review_fee: '1000' });
assert.deepStrictEqual(p.delivery_review_fee_mix, []);
p = run({ rf_delivery_type: '실배송', rf_delivery_real_review_fee: '', rf_delivery_empty_review_fee: '' });
assert.ok(!('delivery_review_fee_mix' in p), '혼합이 아니고 값도 없으면 종전 그대로 안 보낸다');

// 유형별 입력 칸이 없는 화면 = 미전송(서버 유지)
p = run({ ...MIXED }, { mix: true, fee: false, recall: true });
assert.ok(!('delivery_review_fee_mix' in p), '칸 없는 화면은 안 보낸다');
p = run({ ...MIXED }, { mix: false, fee: false, recall: false });
assert.deepStrictEqual(p, {}, '부속 칸이 하나도 없는 화면 = 빈 객체(서버 유지)');

console.log('✅ campaignFormFeeMixSend: 전부 통과');
