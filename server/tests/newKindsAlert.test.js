'use strict';
/* 결정 457 (남은화면 점검 A · L5) — 영수증·예약 카드의 오류 안내 칸(#rcErr · #bkErr)을 화면 읽기 프로그램에 알린다.
 *  종전: 입력·제출 실패가 칸에 글자로만 나타나 화면 읽기 프로그램 사용자는 아무 소리도 못 들었다(동시진행 구매양식 쪽 오류 칸은 role="alert").
 *  이제: 두 칸에 role="alert" — 칸에 글자가 들어가고 보이게 되면 읽어 준다. 보이는 모양·글자·나타나는 때는 그대로.
 * 실행: cd server && nice -n 10 node --require ./scripts/test-bootstrap.js --test tests/newKindsAlert.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
const BASE = require('child_process').execFileSync('git', ['show', 'e308763c:frontend/campaign.html'], { cwd: ROOT, encoding: 'utf8' });
const NOW = fs.readFileSync(path.join(ROOT, 'frontend/campaign.html'), 'utf8');
const script = (h) => (h.match(/<script>([\s\S]*?)<\/script>/) || [])[1] || '';
function braceEnd(src, k) {
  let depth = 0;
  for (; k < src.length; k++) {
    const c = src[k];
    if (c === "'" || c === '"' || c === '`') { const q = c; for (k++; k < src.length && src[k] !== q; k++) if (src[k] === '\\') k++; continue; }
    if (c === '/' && src[k + 1] === '/') { k = src.indexOf('\n', k); continue; }
    if (c === '/' && src[k + 1] === '*') { k = src.indexOf('*/', k) + 1; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (!depth) return k; }
  }
  throw new Error('중괄호 불균형');
}
const fn = (src, name) => { let i = src.indexOf('\nfunction ' + name + '('); if (i < 0) return ''; i += 1; return src.slice(i, braceEnd(src, src.indexOf('{', src.indexOf(')', i))) + 1) + '\n'; };
const el = (id) => ({ id, value: '', innerHTML: '', textContent: '', style: {}, dataset: {}, disabled: false, classList: { toggle() {}, add() {}, remove() {} }, closest: () => null });
function render(src, which, detail, camp) {
  const els = {}; const g = { $: (id) => (els[id] || (els[id] = el(id))), _escAttr: String, _qnaDateLabel: String, _bkShort: String, _qnaHm: String, startHoldCountdown() {}, clearInterval() {}, _holdTick: 0, PREVIEW: false,
    _camp: camp, _detail: detail, _rcLoadImage() {}, onReceiptJoin() {}, CAMP_ID: 'c', sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} }, _rcReviewB64: '', _bkResvB64: '', _bkReviewB64: '' };
  vm.createContext(g);
  vm.runInContext(['_bkErr', '_rcErr', which].map((n) => fn(src, n)).join('\n'), g);
  g[which](detail, null);
  return { els, g };
}
const bk = (status) => ({ application: { id: 1, status, expiresAt: 'x' }, bookingSlot: { date: '2026-12-10', place: { placeName: '식당', payMode: 'refund' }, deadline: 'x', reviewDeadline: '2026-12-20' } });
const rc = (joined) => ({ application: { id: 1, status: joined ? 'submitted' : 'applied' }, receiptSeat: { joined, receiptNo: 1, place: { placeName: '카페' }, reviewDeadline: '2026-12-20' } });

test('L5: 예약 카드(예약내역·리뷰 단계 모두)의 오류 칸 #bkErr 에 role="alert" · 처음엔 숨김 그대로', () => {
  for (const status of ['applied', 'submitted']) {
    const { els } = render(NOW, 'renderBookingCard', bk(status), { work_kind: 'booking' });
    assert.match(els.bookingBody.innerHTML, /<div class="qna-err" id="bkErr" role="alert" style="display:none"><\/div>/, status);
  }
});
test('L5: 영수증 카드(참여 확인·리뷰 단계 모두)의 오류 칸 #rcErr 에 role="alert"', () => {
  for (const joined of [false, true]) {
    const { els } = render(NOW, 'renderReceiptCard', rc(joined), { work_kind: 'receipt' });
    assert.match(els.receiptBody.innerHTML, /<div class="qna-err" id="rcErr" role="alert" style="display:none"><\/div>/, String(joined));
  }
});
test('L5: 글자를 넣고 보이게 하는 동작은 종전 그대로(_bkErr · _rcErr) — 바탕과 함수 본문 같음', () => {
  for (const n of ['_bkErr', '_rcErr']) assert.equal(fn(script(NOW), n), fn(script(BASE), n), n);
});
test('L5: 그 밖의 카드 모양은 role 한 칸 말고 바탕과 같다(글자·순서 불변)', () => {
  const strip = (h) => h.replace(/ role="alert"/g, '');
  for (const [which, detail, camp, key] of [['renderBookingCard', bk('applied'), { work_kind: 'booking' }, 'bookingBody'], ['renderBookingCard', bk('submitted'), { work_kind: 'booking' }, 'bookingBody'], ['renderReceiptCard', rc(true), { work_kind: 'receipt' }, 'receiptBody']]) {
    const a = render(script(NOW), which, detail, camp).els[key].innerHTML, b = render(script(BASE), which, detail, camp).els[key].innerHTML;
    // 456 이 입력칸 oninput·placeholder 를 바꿨다 — 이 시험은 오류 칸 한 줄만 본다
    const tail = (h) => h.slice(h.lastIndexOf('<div class="qna-err"'));
    assert.equal(strip(tail(a)), tail(b), which);
  }
});
