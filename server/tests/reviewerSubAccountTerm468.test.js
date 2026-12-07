/**
 * reviewerSubAccountTerm468.test.js — 결정 468 회귀가드
 * 실행: node tests/reviewerSubAccountTerm468.test.js
 *
 * 리뷰어 화면 「명의 / 타계정」 섞임 정리(사용자 선택 2026-12-07 「2」): **남의 이름을 뜻하는 것이 확실한 4곳만** 「타계정」으로.
 * 본인 포함 뜻의 「명의」(「누구 명의로 참여할까요?」·「한 명의는 1건만」·「다른 명의로 이미 참여」)는 그대로 둔다 —
 * 그 자리를 타계정으로 바꾸면 본계정을 고를 수 없는 문장이 된다.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const FE = path.resolve(__dirname, '..', '..', 'frontend');
const IX = fs.readFileSync(path.join(FE, 'index.html'), 'utf8');
const CP = fs.readFileSync(path.join(FE, 'campaign.html'), 'utf8');
let pass = 0;
function t(name, fn) { fn(); pass++; console.log('  ✓ ' + name); }

t('타계정 뜻 4곳 — 「타계정」', () => {
  assert.ok(IX.includes('타계정을 추가한 뒤 공고로 돌아가면 그 타계정으로 바로 참여할 수 있어요.'));
  assert.ok(CP.includes('<p>타계정의 이름과 전화번호를 먼저 등록하면,<br/>그 타계정으로 이 공고에 추가 참여할 수 있어요.</p>'));
  assert.ok(CP.includes('일부 타계정은 확인하지 못했어요'));
  assert.ok(CP.includes("'개도 참여권이 없어요"));
  for (const old of ['그 명의로 바로 참여', '타계정(다른 명의)', '일부 타계정 명의는', "'개 명의도 참여권"]) {
    assert.ok(!IX.includes(old) && !CP.includes(old), '옛 문구 ' + old);
  }
});
t('본인 포함 뜻의 「명의」는 그대로', () => {
  assert.ok(CP.includes('누구 명의로 참여할까요?'));
  assert.ok(CP.includes('이 공고는 1인 1회예요 — 다른 명의로 이미 참여 중이에요'));
});
console.log(`\nreviewerSubAccountTerm468: ${pass} passed`);
