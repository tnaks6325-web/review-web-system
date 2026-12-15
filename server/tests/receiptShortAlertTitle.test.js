'use strict';
// 결정 485 — 일정 미달 알림(receipt_short)만 떠 있으면 팝업 제목이 「참여 일정 미달 알림」이어야 한다(「상품 품절 알림」은 엉뚱한 일로 읽힘).
// 다른 알림이 섞이거나 품절 알림만 있으면 종전 제목 「상품 품절 알림」 그대로.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.resolve(__dirname, '..', '..', 'frontend', 'js', 'option-alert-prompt.js'), 'utf8');
const m = /var hd = (list\.every\(function \(it\) \{ return it\.kind === 'receipt_short'; \}\) \? '참여 일정 미달 알림' : '상품 품절 알림');/.exec(src);
assert(m, '제목 결정 줄이 있어야 한다');
assert(/<h2 id="oaTitle">' \+ hd \+ '<\/h2>/.test(src), '제목 칸이 hd 를 써야 한다');
const pick = (list) => vm.runInNewContext(m[1], { list });
assert.strictEqual(pick([{ kind: 'receipt_short' }, { kind: 'receipt_short' }]), '참여 일정 미달 알림');
assert.strictEqual(pick([{ kind: 'receipt_short' }, { kind: 'receipt_out' }]), '상품 품절 알림');
assert.strictEqual(pick([{ kind: 'option_soldout' }]), '상품 품절 알림');
console.log('  ✓ 미달 알림 팝업 제목 4건');
