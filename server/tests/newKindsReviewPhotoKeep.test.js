'use strict';
/* 결정 456 리뷰 보강 (PR #1917 코드리뷰 P2) — 카드를 다시 그려도 고르다 만 리뷰 캡처를 지우지 않는다.
 *
 *  예약 공고의 리뷰 단계에서 [예약내역 사진 다시 올리기]가 성공하면 enterJoined → renderBookingCard 가 카드 전체를 다시 그리며
 *  `_bkReviewB64 = ''` 로 지우고 파일 칸·미리보기를 새것으로 바꿨다. 같은 때 `_bkDraftClear()` 가 「사진을 넣었다」 표시(photo)도 지웠다.
 *  → 리뷰 캡처를 먼저 골라 둔 사람의 사진이 말없이 사라졌다(제출을 누르면 「리뷰 캡처를 먼저 선택해 주세요」).
 *  → ① 같은 신청의 리뷰 단계를 다시 그릴 때는 고른 리뷰 캡처(바이트·미리보기)를 그대로 둔다(예약 카드 · 영수증 카드 같은 규칙)
 *    ② 다시 올리기 성공은 「실패 표시」만 거두고 「사진을 넣었다」 표시는 남긴다.
 *  다른 신청(명의 바꿈)·다른 단계는 종전처럼 비운다 — 남의 사진이 다른 명의 제출에 따라가지 않는다.
 *
 * 화면 함수의 실제 본문을 vm 에서 돌린다(가짜 DOM — 카드를 다시 그리면 안의 칸이 새것이 된다 · 가짜 저장소 · 가짜 fetch).
 * 실행: cd server && nice -n 10 node --require ./scripts/test-bootstrap.js --test tests/newKindsReviewPhotoKeep.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
const SRC = ((fs.readFileSync(path.join(ROOT, 'frontend/campaign.html'), 'utf8').match(/<script>([\s\S]*?)<\/script>/) || [])[1]) || '';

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
function fn(src, name) {
  let i = src.indexOf('\nfunction ' + name + '(');
  if (i < 0) i = src.indexOf('\nasync function ' + name + '(');
  if (i < 0) throw new Error('함수 없음: ' + name);
  i += 1;
  return src.slice(i, braceEnd(src, src.indexOf('{', src.indexOf(')', i))) + 1) + '\n';
}
const DRAFT = ['_bkDraftKey', '_bkDraftApp', '_bkDraftRead', '_bkDraftSave', '_bkDraftClear', '_bkDraftFor', '_bkDraftInput', '_bkDraftNoteHtml'];
const NAMES = ['_bkErr', '_rcErr', 'onBookingFile', 'onReceiptFile', 'renderBookingCard', 'renderReceiptCard', 'onBookingResvRetry', '_bkSubmitCall', '_bkShort', ...DRAFT];

/** 카드를 다시 그리면(bookingBody/receiptBody.innerHTML = …) 그 안의 칸이 전부 새것이 된다 — 실제 브라우저와 같은 성질 */
function world({ appId = 77 } = {}) {
  const els = {}; const sess = { m: {} };
  const store = { getItem: (k) => (k in sess.m ? sess.m[k] : null), setItem: (k, v) => { sess.m[k] = String(v); }, removeItem: (k) => { delete sess.m[k]; } };
  const log = { toasts: [], entered: 0, ups: [] };
  const mk = (id) => {
    const e = { id, value: '', textContent: '', disabled: false, style: {}, dataset: {}, className: '', _html: '',
      classList: { toggle() {}, add() {}, remove() {}, contains: () => false }, closest: () => null, setAttribute() {}, scrollIntoView() {} };
    if (id === 'bookingBody' || id === 'receiptBody') {
      Object.defineProperty(e, 'innerHTML', { get: () => e._html, set: (v) => {
        e._html = String(v);
        for (const k of Object.keys(els)) if (!['bookingBody', 'receiptBody', 'bookingBox', 'receiptBox', 'holdLabel', 'holdCd', 'joinedFootNote', 'bookingTitle', 'receiptTitle', 'joinedCancelBtn'].includes(k)) delete els[k];
      } });
    } else { e.innerHTML = ''; }
    return e;
  };
  const g = {
    console, Date, JSON, Math, Number, String, Object, Array, Promise, parseInt, isFinite, Set, Map, setTimeout, clearTimeout, clearInterval,
    CAMP_ID: 'camp1', PREVIEW: false, sessionStorage: store, _holdTick: 0,
    $: (id) => (els[id] || (els[id] = mk(id))),
    _escAttr: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    _qnaDateLabel: (s) => String(s || ''), _qnaHm: (s) => String(s || ''), startHoldCountdown() {}, toast: (m) => log.toasts.push(String(m)),
    getHold: () => ({ holdToken: 'tok', phone8: '12345678', name: '김예시' }), getSession: () => ({ phone8: '12345678', name: '김예시', reviewerToken: 'rt' }),
    needLogin() {}, _campTempFail: () => false, _campServerErr: (s) => new Error('서버 ' + s), _campErrText: (e, fb) => (e && /[가-힣]/.test(e.message)) ? e.message : fb,
    _detail: { application: { id: appId, status: 'submitted' } },
    API_BASE_URL: 'https://api.invalid', _getAuthHeaders: () => ({}), _rcLoadImage() {}, _rcSwapHtml: () => '', 
    _bkDate: '', _bkResvB64: '', _bkReviewB64: '', _rcReviewB64: '',
    _camp: { work_kind: 'booking' },
    _campShrinkImage: async (f) => ({ b64: 'B64:' + f.name, url: 'blob:' + f.name }),
    _campFetch: async () => ({ ok: true, j: { ok: true, orderSubmissionId: 'o1', target: { tabName: 't', sheetId: 's' }, captureSession: { id: 'c', token: 't' } } }),
    gasPostUpload: async (body) => { log.ups.push(body); return { ok: true }; },
  };
  vm.createContext(g);
  vm.runInContext(NAMES.map((n) => fn(SRC, n)).join('\n'), g);
  const w = { g, els, log, sess, run: (c) => vm.runInContext(c, g) };
  g.enterJoined = async () => { log.entered++; g.renderBookingCard(bookingDetail(appId), null); };   // 실제 enterJoined 는 상세를 다시 받아 카드를 다시 그린다
  return w;
}
const bookingDetail = (appId = 77) => ({
  application: { id: appId, status: 'submitted', expiresAt: '2026-12-02T12:00:00Z' },
  bookingSlot: { date: '2026-12-10', place: { placeName: '가짜식당', payMode: 'refund' }, reviewDeadline: '2026-12-20', reservationNo: '9988' },
});
const receiptDetail = (appId = 77) => ({
  application: { id: appId, status: 'submitted' },
  receiptSeat: { joined: true, receiptNo: 3, place: { placeName: '가짜식당' }, reviewDeadline: '2026-12-20' },
});
const file = (name) => ({ files: [{ name }] });

test('P2-b: 예약 — 예약내역 사진 다시 올리기가 성공해도 먼저 골라 둔 리뷰 캡처(바이트·미리보기·넣었다 표시)가 남는다', async () => {
  const w = world();
  // 사진 저장 실패 표시가 있는 리뷰 단계 카드
  w.g._bkDraftSave({ stage: 'review', capFail: true });
  w.g.renderBookingCard(bookingDetail(), null);
  assert.match(w.els.bookingBody.innerHTML, /id="bkCapFail"/);
  // 리뷰 캡처와 (바꿀) 예약내역 사진을 둘 다 고른다
  await w.g.onBookingFile(file('review.jpg'), 'review');
  await w.g.onBookingFile(file('resv.jpg'), 'resv');
  assert.equal(w.run('_bkReviewB64'), 'B64:review.jpg');
  assert.match(w.g.$('bkReviewFileTxt').innerHTML, /blob:review\.jpg/);
  // 다시 올리기 → 성공(→ 카드 다시 그림)
  await w.g.onBookingResvRetry();
  assert.equal(w.log.entered, 1, '다시 올리기가 성공하지 않음');
  assert.equal(w.log.ups.length, 1);
  assert.equal(w.run('_bkReviewB64'), 'B64:review.jpg', '리뷰 캡처가 말없이 지워짐');
  assert.match(w.g.$('bkReviewFileTxt').innerHTML, /blob:review\.jpg/, '리뷰 캡처 미리보기가 새 칸으로 바뀌어 사라짐');
  const d = JSON.parse(w.sess.m['camp_bkdraft_camp1'] || 'null');
  assert.ok(d && d.photo === true, '「사진을 넣었다」 표시가 지워짐: ' + JSON.stringify(d));
  assert.ok(!d.capFail, '다시 올리기가 성공했는데 실패 표시가 남음');
  assert.ok(!/id="bkCapFail"/.test(w.els.bookingBody.innerHTML), '실패 안내가 안 거둬짐');
  assert.ok(!/id="bkPhotoNote"/.test(w.els.bookingBody.innerHTML), '사진이 있는데 「다시 넣어 주세요」 안내가 뜸');
  // 예약내역 사진(방금 올린 것)은 다시 쓰이지 않게 비운다
  assert.equal(w.run('_bkResvB64'), '');
});

test('P2-b: 리뷰 캡처를 안 골랐으면 종전처럼 — 다시 올리기 성공 뒤 초안은 비고 새 카드', async () => {
  const w = world();
  w.g._bkDraftSave({ stage: 'review', capFail: true });
  w.g.renderBookingCard(bookingDetail(), null);
  await w.g.onBookingFile(file('resv.jpg'), 'resv');
  await w.g.onBookingResvRetry();
  assert.equal(w.run('_bkReviewB64'), '');
  assert.equal(w.sess.m['camp_bkdraft_camp1'], undefined, '넣은 사진이 없는데 초안이 남음');
  assert.equal(w.g.$('bkReviewFileTxt').innerHTML, '');
});

test('P2-b(형제): 예약 — 같은 신청의 리뷰 단계를 다시 그려도(재연결·새로고침 요청 등) 고른 리뷰 캡처가 남는다', async () => {
  const w = world();
  w.g.renderBookingCard(bookingDetail(), null);
  await w.g.onBookingFile(file('review.jpg'), 'review');
  w.g.renderBookingCard(bookingDetail(), null);
  assert.equal(w.run('_bkReviewB64'), 'B64:review.jpg');
  assert.match(w.g.$('bkReviewFileTxt').innerHTML, /blob:review\.jpg/);
  w.g.renderBookingCard(bookingDetail(), null);   // 두 번째 다시 그리기도
  assert.equal(w.run('_bkReviewB64'), 'B64:review.jpg');
});

test('P2-b(형제): 영수증 — 같은 신청의 카드를 다시 그려도 고른 리뷰 캡처가 남는다 · 「다시 넣어 주세요」 안내는 뜨지 않는다', async () => {
  const w = world();
  w.g._camp = { work_kind: 'receipt' };
  w.g.renderReceiptCard(receiptDetail(), null);
  await w.g.onReceiptFile(file('rv.jpg'));
  assert.equal(w.run('_rcReviewB64'), 'B64:rv.jpg');
  assert.ok(JSON.parse(w.sess.m['camp_bkdraft_camp1']).photo);
  w.g.renderReceiptCard(receiptDetail(), null);
  assert.equal(w.run('_rcReviewB64'), 'B64:rv.jpg', '영수증 리뷰 캡처가 다시 그릴 때 지워짐');
  assert.match(w.g.$('rcReviewFileTxt').innerHTML, /blob:rv\.jpg/);
  assert.ok(!/id="rcPhotoNote"/.test(w.els.receiptBody.innerHTML));
});

test('P2-b(불변): 다른 신청(명의를 바꿈)·다른 단계로 다시 그리면 종전처럼 비운다 — 남의 사진이 따라가지 않는다', async () => {
  const w = world();
  w.g.renderBookingCard(bookingDetail(77), null);
  await w.g.onBookingFile(file('review.jpg'), 'review');
  w.g._detail = { application: { id: 88, status: 'submitted' } };
  w.g.renderBookingCard(bookingDetail(88), null);
  assert.equal(w.run('_bkReviewB64'), '', '다른 신청 카드에 앞 명의의 리뷰 캡처가 따라옴');
  assert.equal(w.g.$('bkReviewFileTxt').innerHTML, '');
  // 영수증도
  const r = world(); r.g._camp = { work_kind: 'receipt' };
  r.g.renderReceiptCard(receiptDetail(77), null);
  await r.g.onReceiptFile(file('rv.jpg'));
  r.g._detail = { application: { id: 99, status: 'submitted' } };
  r.g.renderReceiptCard(receiptDetail(99), null);
  assert.equal(r.run('_rcReviewB64'), '');
  // 예약내역 단계(제출 전) 카드는 예약내역 사진을 다시 그릴 때 비운다(종전)
  const s = world();
  s.g._detail = { application: { id: 77, status: 'applied' } };
  s.g.renderBookingCard({ application: { id: 77, status: 'applied', expiresAt: '2026-12-02T12:00:00Z' }, bookingSlot: bookingDetail().bookingSlot }, null);
  await s.g.onBookingFile(file('resv.jpg'), 'resv');
  s.g.renderBookingCard({ application: { id: 77, status: 'applied', expiresAt: '2026-12-02T12:00:00Z' }, bookingSlot: bookingDetail().bookingSlot }, null);
  assert.equal(s.run('_bkResvB64'), '');
});
