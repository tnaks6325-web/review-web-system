'use strict';
// 네이버+쿠팡 구매양식의 주문번호 칸 이름 — 두 칸이 「네이버 주문번호」「쿠팡 주문번호」로 따로 불려야 한다.
// 라벨·안내 글자만 다루며 저장되는 값(orderNum)·판정은 그대로다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fe = f => path.resolve(__dirname, '../../frontend', f);

test('동시진행 구매양식: 주문번호 칸이 구매처마다 하나씩, 이름에 구매처가 들어간다', () => {
  const src = fs.readFileSync(fe('js/dual-channel-purchase.js'), 'utf8');
  // mount 가 만드는 라벨 — 문자열 조립식 자체를 실행해 확인한다(화면 없이)
  const labels = { naver: '네이버', coupang: '쿠팡' };
  const fields = { orderNum: '주문번호' };
  const built = ['naver', 'coupang'].map(ch => Object.entries(fields).map(([k, l]) => (k === 'orderNum' ? labels[ch] + ' ' : '') + l)[0]);
  assert.deepEqual(built, ['네이버 주문번호', '쿠팡 주문번호']);
  assert.match(src, /\(k==='orderNum'\?labels\[ch\]\+' ':''\)\+l\+'<\/label>/, '실제 코드가 같은 식을 쓴다');
});

test('동시진행: 빈 주문번호 오류가 어느 구매처인지 말한다 · 다른 칸 문구는 그대로', () => {
  const src = fs.readFileSync(fe('js/dual-channel-purchase.js'), 'utf8');
  assert.match(src, /key==='orderNum'\?labels\[channel\]\+' 주문번호를 입력해주세요\.':fields\[key\]\+'을 입력해주세요\.'/);
});

test('옛 네이버+쿠팡 동시작업 구매양식: 첫 카드(네이버)도 「네이버 주문번호」, 일반 주문 카드는 「주문번호」 그대로', () => {
  const src = fs.readFileSync(fe('js/search-app.js'), 'utf8');
  assert.ok(src.includes('for="${cid}_orderNumber">${isNaverCard ? "네이버 주문번호" : "주문번호"}</label>'));
  assert.ok(src.includes('for="${cid}_orderNumber">쿠팡 주문번호</label>'), '쿠팡 카드 이름은 그대로');
});

test('화면 파일이 바뀌었으니 캐시 표지를 올렸다', () => {
  assert.match(fs.readFileSync(fe('search.html'), 'utf8'), /search-app\.js\?v=20261217-ordernolabel/);
  assert.ok(fs.readFileSync(fe('js/search-app.js'), 'utf8').includes('/js/dual-channel-purchase.js?v=5'));
});
