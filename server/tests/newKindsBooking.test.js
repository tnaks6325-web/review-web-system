'use strict';
/* 결정 456 (남은화면 점검 A · M1 · M2 · M5 · L6 · L7) — 예약·영수증 리뷰어 화면의 문구·입력 지키기·실패 남기기.
 *
 *  M1 제한시간 만료 화면이 예약·영수증에도 「구매양식을 제출하지 않아…」「이미 구매하셨나요?」라고 말한다.
 *  M2 예약번호·결제금액·사진을 넣다가 새로고침(앱 갔다 오면 탭이 다시 불러짐)하면 전부 사라진다 — 글자는 이 탭 초안으로 지키고, 사진은 보관하지 않고(결정 427) 다시 넣으라고 알린다.
 *  M5 예약내역 사진 저장이 실패해도 안내가 3초 토스트뿐 · 다음 화면에 흔적이 없다 → 카드 안에 남는 빨간 안내 + 다시 올리기.
 *  L6 결제금액이 숫자만 남겨 「1.5만」→15 로 읽힌다 → 만원·천원·원·쉼표를 읽고, 못 읽으면 보내지 않고 안내.
 *  L7 리뷰 캡처 업로드가 끊기면 카드 안내 + 전역 토스트, 같은 말이 두 번 → quiet.
 *
 * 화면 함수의 실제 본문을 vm 에서 돌린다(가짜 DOM · 가짜 저장소 · 가짜 fetch). 일반 공고는 바탕(e308763c)과 같은 입력으로 비교한다.
 * 실행: cd server && nice -n 10 node --require ./scripts/test-bootstrap.js --test tests/newKindsBooking.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
const BASE_SHA = 'e308763c';
const NOW = fs.readFileSync(path.join(ROOT, 'frontend/campaign.html'), 'utf8');
const BASE = require('child_process').execFileSync('git', ['show', `${BASE_SHA}:frontend/campaign.html`], { cwd: ROOT, encoding: 'utf8' });
const script = (html) => (html.match(/<script>([\s\S]*?)<\/script>/) || [])[1] || '';
const S_NOW = script(NOW), S_BASE = script(BASE);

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
  if (i < 0) return '';
  i += 1;
  return src.slice(i, braceEnd(src, src.indexOf('{', src.indexOf(')', i))) + 1) + '\n';
}
function el(id) {
  return { id, value: '', innerHTML: '', textContent: '', disabled: false, style: {}, dataset: {}, className: '',
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false }, closest: () => null, setAttribute() {}, scrollIntoView() {} };
}
function mkStore(m = {}) {
  return { m, getItem: (k) => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = String(v); }, removeItem: (k) => { delete m[k]; } };
}
/** 공고 화면 함수 몇 개를 가짜 환경에서 — names 는 실제 본문을 올린다 */
function world(src, names, extra = {}) {
  const els = {};
  const log = { toasts: [], uploads: [], calls: [], entered: 0, done: 0, released: 0 };
  const sess = mkStore();
  const g = Object.assign({
    console, Date, JSON, Math, Number, String, Object, Array, Promise, parseInt, isFinite, Set, Map, setTimeout, clearTimeout, clearInterval,
    CAMP_ID: 'camp1', PREVIEW: false, sessionStorage: sess, els, log,
    $: (id) => (els[id] || (els[id] = el(id))),
    _escAttr: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    _qnaDateLabel: (s) => String(s || ''), _bkShort: (s) => String(s || ''), _qnaHm: (s) => String(s || ''),
    startHoldCountdown() {}, _holdTick: 0, toast: (m) => log.toasts.push(String(m)),
    getHold: () => ({ holdToken: 'tok', phone8: '12345678', name: '김예시' }), getSession: () => ({ phone8: '12345678', name: '김예시', reviewerToken: 'rt' }),
    needLogin() {}, enterJoined: async () => { log.entered++; }, renderDone: () => { log.done++; }, releaseExpiredHold: async () => { log.released++; },
    _campTempFail: () => false, _campServerErr: (s) => new Error('서버 ' + s), _campErrText: (e, fb) => (e && /[가-힣]/.test(e.message)) ? e.message : fb,
    _detail: { application: { id: 77, status: 'applied', expiresAt: '2026-12-02T12:00:00Z' } },
    _bkDate: '', _bkResvB64: '', _bkReviewB64: '', _rcReviewB64: '',
  }, extra);
  if (!('_camp' in extra)) g._camp = { work_kind: 'booking' };
  vm.createContext(g);
  vm.runInContext(names.map((n) => fn(src, n)).join('\n') + '\n', g);
  return { g, els, log, sess, run: (code) => vm.runInContext(code, g) };
}
const bookingDetail = (status, over = {}) => ({
  application: { id: 77, status, expiresAt: '2026-12-02T12:00:00Z' },
  bookingSlot: Object.assign({ date: '2026-12-10', place: { placeName: '가짜식당', payMode: 'refund', bookingUrl: 'https://m.booking.naver.com/x' }, deadline: '2026-12-02T12:00:00Z', reviewDeadline: '2026-12-20', reservationNo: status === 'submitted' ? '9988' : '' }, over),
});
const DRAFT = ['_bkDraftKey', '_bkDraftApp', '_bkDraftRead', '_bkDraftSave', '_bkDraftClear', '_bkDraftFor', '_bkDraftInput', '_bkDraftNoteHtml'];

/* ═════════ M1 만료 화면 ═════════ */
const guideWorld = (src, camp) => {
  const w = world(src, ['_expiredCanRejoin', '_renderExpiredGuide'], { _camp: camp, _gateMask: null });
  ['expiredRejoinBtn', 'expiredLead', 'expiredBoughtText', 'expiredWhy', 'expiredBoughtBox'].forEach((id) => w.g.$(id));
  w.run('_renderExpiredGuide()');
  const e = w.els;
  return { why: e.expiredWhy.textContent, lead: e.expiredLead.textContent, bought: e.expiredBoughtText.textContent, boxHidden: e.expiredBoughtBox.style.display === 'none', btn: e.expiredRejoinBtn.style.display };
};
test('M1: 예약 만료 화면 — 구매양식·「이미 구매하셨나요?」 대신 예약내역·자리 말 · 구매 카드는 숨김', () => {
  for (const state of ['open', undefined]) {
    const r = guideWorld(S_NOW, { work_kind: 'booking', state });
    assert.match(r.why, /예약내역을 제출하지 않아 자리가 다른 분께 넘어갔어요/);
    assert.ok(!/구매양식|구매하셨나요/.test([r.why, r.lead, r.bought].join(' ')), '구매 문구가 남음: ' + JSON.stringify(r));
    assert.match(r.lead, /다시 참여/); assert.equal(r.boxHidden, true); assert.notEqual(r.btn, 'none');
  }
  const closed = guideWorld(S_NOW, { work_kind: 'booking', state: 'closed' });
  assert.equal(closed.btn, 'none'); assert.match(closed.lead, /운영자에게 문의/); assert.equal(closed.boxHidden, true);
});
test('M1: 영수증 만료 화면 — 영수증 확인 말 · 구매 문구 없음', () => {
  const r = guideWorld(S_NOW, { work_kind: 'receipt', state: 'open' });
  assert.match(r.why, /영수증 확인을 끝내지 못해 참여가 취소됐어요/);
  assert.ok(!/구매양식|구매하셨나요/.test([r.why, r.lead, r.bought].join(' ')));
  assert.equal(r.boxHidden, true);
});
test('M1: 일반 공고의 만료 안내는 바탕과 같은 입력에서 같은 글자 · 묶음을 숨기지 않는다', () => {
  for (const kind of ['', 'review', 'blog', 'qna']) {
    for (const camp of [{ state: 'open' }, { state: 'closed' }, { state: 'open', soldoutPaused: true }, null]) {
      const c = camp && Object.assign({ work_kind: kind }, camp);
      const a = guideWorld(S_NOW, c), b = guideWorld(S_BASE, c);
      assert.deepEqual(a.lead, b.lead); assert.deepEqual(a.bought, b.bought); assert.equal(a.btn, b.btn);
      assert.equal(a.boxHidden, false, '일반 공고에서 구매 카드가 숨겨짐');
      assert.equal(a.why, '', '일반 공고에서 첫 문장을 건드림(정적 HTML 그대로여야 한다)');
    }
  }
});
test('M1: 정적 HTML — 첫 문장·구매 카드에 이름표가 있고 종전 글자는 그대로', () => {
  assert.match(NOW, /<span id="expiredWhy">시간 안에 구매양식이 제출되지 않아 참여가 자동 취소되었어요\.<\/span>/);
  assert.match(NOW, /id="expiredBoughtBox"[^>]*>\s*<div class="e">🛍️<\/div><div class="m">이미 구매하셨나요\?<\/div>/);
});

/* ═════════ L6 결제금액 ═════════ */
test('L6: 결제금액 — 숫자·쉼표·원·만원·천원을 읽고 못 읽으면 보내지 않는다', () => {
  const w = world(S_NOW, ['_bkParsePay']);
  const p = (s) => w.g._bkParsePay(s);
  const ok = { '15000': 15000, '15,000': 15000, '15,000원': 15000, ' 15000 원 ': 15000, '1.5만': 15000, '1.5만원': 15000, '3만': 30000, '3만원': 30000,
    '2만5천원': 25000, '2만 5천': 25000, '5천원': 5000, '1만2천': 12000, '1.55만': 15500, '10000000': 10000000, '０': undefined };
  for (const [k, v] of Object.entries(ok)) {
    if (v === undefined) continue;
    const r = p(k); assert.equal(r.ok, true, k + ' → ' + JSON.stringify(r)); assert.equal(r.value, v, k);
  }
  for (const bad of ['', '   ', '0', '0원', 'abc', '-5000', '12.5', '15000원짜리', '1만 반', '1.5.5만', '만', '10000001', '2천만원']) {
    const r = p(bad); assert.equal(r.ok, false, bad + ' 가 통과함: ' + JSON.stringify(r)); assert.ok(r.msg && /[가-힣]/.test(r.msg), '안내 문구 없음: ' + bad);
  }
  assert.match(p('abc').msg, /숫자로 적어 주세요/); assert.match(p('abc').msg, /1\.5만원|15000/);
  assert.match(p('').msg, /결제한 금액을 숫자로 적어 주세요/);
});
test('L6: 예약내역 제출은 해석한 숫자만 보낸다 · 못 읽으면 요청 0 · 안내 칸에 문구', async () => {
  const sent = [];
  const mk = (payText) => {
    const w = world(S_NOW, ['_bkErr', '_bkParsePay', 'onBookingResvSubmit', '_bkSubmitCall', ...DRAFT], {
      _bkResvB64: 'AAAA', gasPostUpload: async () => ({ ok: true }), API_BASE_URL: 'https://api.invalid', _getAuthHeaders: () => ({}),
      _campFetch: async (url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, j: { ok: true, orderSubmissionId: 'o1', target: { tabName: 't', sheetId: 's' }, captureSession: { id: 'c', token: 't' } } }; } });
    w.g.$('bkResvNo').value = '1234-5678'; w.g.$('bkPay').value = payText; w.g.$('bkResvBtn');
    return w;
  };
  let w = mk('1.5만원'); await w.g.onBookingResvSubmit();
  assert.equal(sent.length, 1); assert.equal(sent[0].payAmount, '15000'); assert.equal(sent[0].reservationNo, '1234-5678');
  sent.length = 0; w = mk('1.5.5만'); await w.g.onBookingResvSubmit();
  assert.equal(sent.length, 0, '못 읽는 금액인데 서버로 감');
  assert.match(w.els.bkErr.textContent, /숫자로 적어 주세요/); assert.equal(w.els.bkResvBtn.disabled, false);
});

/* ═════════ L7 업로드 안내 한 번 ═════════ */
test('L7: 공고 화면의 리뷰 캡처 업로드는 quiet(전역 토스트 끔) — 카드 안 안내 한 번뿐 · 서버 응답은 그대로 던진다', async () => {
  const calls = [];
  const w = world(S_NOW, ['_campReviewCaptureSubmit'], {
    gasPostUpload: async (body, ms, opts) => { calls.push({ body, ms, opts }); return { ok: false, networkError: true, error: '업로드가 중단되었습니다. 네트워크 연결을 확인하세요.', _transport: true }; },
    gasPost: async () => ({ success: true }) });
  await assert.rejects(w.g._campReviewCaptureSubmit({ sheetId: 's', tabName: 't', rowIndex: 3 }, '김예시', 'AAAA'), /업로드가 중단되었습니다/);
  assert.equal(calls.length, 1); assert.equal(JSON.stringify(calls[0].opts), '{"quiet":true}');
  assert.equal(calls[0].body.action, 'uploadReviewImage'); assert.equal(calls[0].ms, 180000);
});

/* ═════════ M2 초안 ═════════ */
test('M2: 예약번호·결제금액은 입력할 때마다 이 탭 초안에 — 사진 바이트는 어디에도 안 넣는다(결정 427)', () => {
  const w = world(S_NOW, DRAFT, { _bkResvB64: 'QUFBQUFBQUFB-사진바이트' });
  w.g.$('bkResvNo').value = '1234-5678'; w.g.$('bkPay').value = '1.5만원';
  w.g._bkDraftInput();
  const raw = w.sess.m['camp_bkdraft_camp1'];
  const d = JSON.parse(raw);
  assert.deepEqual([d.v, d.app, d.stage, d.no, d.pay], [1, 77, 'resv', '1234-5678', '1.5만원']);
  assert.ok(!/QUFB|사진바이트/.test(raw), '사진 바이트가 저장소에 들어감');
  assert.ok(Object.keys(d).every((k) => ['v', 'at', 'app', 'stage', 'no', 'pay', 'photo', 'capFail'].includes(k)), '예상 밖 칸: ' + Object.keys(d));
});
test('M2: 새로고침 뒤 예약 카드 — 글자는 되살리고 사진 안내 한 줄(사진을 넣었던 경우만) · 일반 입력은 비어 있다', () => {
  const mk = (draft) => {
    const w = world(S_NOW, ['renderBookingCard', '_bkErr', ...DRAFT]);
    if (draft) w.sess.m['camp_bkdraft_camp1'] = JSON.stringify(draft);
    w.g.renderBookingCard(bookingDetail('applied'), null);
    return w;
  };
  // 글자만
  let w = mk({ v: 1, at: Date.now(), app: 77, stage: 'resv', no: '1234-5678', pay: '15,000원' });
  assert.equal(w.els.bkResvNo.value, '1234-5678'); assert.equal(w.els.bkPay.value, '15,000원');
  assert.ok(!/새로고침해서 넣은 사진/.test(w.els.bookingBody.innerHTML), '사진을 안 넣었는데 안내가 뜸');
  // 사진도 넣었었다
  w = mk({ v: 1, at: Date.now(), app: 77, stage: 'resv', no: '1234', pay: '', photo: true });
  assert.match(w.els.bookingBody.innerHTML, /id="bkPhotoNote"[^>]*role="status"[^>]*>새로고침해서 넣은 사진이 지워졌어요\. 예약내역 캡처를 다시 넣어 주세요\./);
  // 입력칸에 초안을 부르는 속성
  assert.match(w.els.bookingBody.innerHTML, /id="bkResvNo"[^>]*oninput="_bkDraftInput\(\)"/); assert.match(w.els.bookingBody.innerHTML, /id="bkPay"[^>]*oninput="_bkDraftInput\(\)"/);
  // 초안 없음 = 종전(빈 칸 · 안내 없음)
  w = mk(null);
  assert.equal(w.g.$('bkResvNo').value, ''); assert.ok(!/bkPhotoNote/.test(w.els.bookingBody.innerHTML));
  // 못 믿는 초안: 다른 신청 · 3시간 지남 · 단계 다름 · 깨진 값
  for (const bad of [{ v: 1, at: Date.now(), app: 99, stage: 'resv', no: 'x' }, { v: 1, at: Date.now() - 4 * 3600 * 1000, app: 77, stage: 'resv', no: 'x' },
    { v: 1, at: Date.now(), app: 77, stage: 'review', no: 'x' }, { v: 2, at: Date.now(), app: 77, stage: 'resv', no: 'x' }]) {
    w = mk(bad); assert.equal(w.g.$('bkResvNo').value, '', JSON.stringify(bad));
  }
  w = world(S_NOW, ['renderBookingCard', '_bkErr', ...DRAFT]); w.sess.m['camp_bkdraft_camp1'] = '{깨짐';
  assert.doesNotThrow(() => w.g.renderBookingCard(bookingDetail('applied'), null));
});
test('M2: 리뷰 단계의 사진 안내 · 저장소가 막혀도 던지지 않는다 · 사진을 고르면 안내가 사라진다', async () => {
  const w = world(S_NOW, ['renderBookingCard', '_bkErr', 'onBookingFile', ...DRAFT], { _campShrinkImage: async () => ({ b64: 'AAAA', url: 'blob:x' }) });
  w.sess.m['camp_bkdraft_camp1'] = JSON.stringify({ v: 1, at: Date.now(), app: 77, stage: 'review', photo: true });
  w.g.renderBookingCard(bookingDetail('submitted'), null);
  assert.match(w.els.bookingBody.innerHTML, /새로고침해서 넣은 사진이 지워졌어요\. 리뷰 캡처를 다시 넣어 주세요\./);
  w.g.$('bkPhotoNote'); await w.g.onBookingFile({ files: [{}] }, 'review');
  assert.equal(w.els.bkPhotoNote.style.display, 'none');
  assert.equal(JSON.parse(w.sess.m['camp_bkdraft_camp1']).photo, true, '넣은 사진 표시는 남는다(다음 새로고침에도 안내)');
  // 저장소가 던져도 입력은 막히지 않는다
  const bad = world(S_NOW, DRAFT, { sessionStorage: { getItem() { throw new Error('막힘'); }, setItem() { throw new Error('막힘'); }, removeItem() { throw new Error('막힘'); } } });
  bad.g.$('bkResvNo').value = '1';
  assert.doesNotThrow(() => { bad.g._bkDraftInput(); bad.g._bkDraftClear(); bad.g._bkDraftFor('resv'); });
});
test('M2: 영수증 리뷰 단계 — 사진을 넣었다가 새로고침하면 같은 안내', async () => {
  const w = world(S_NOW, ['renderReceiptCard', '_rcErr', 'onReceiptFile', ...DRAFT], {
    _camp: { work_kind: 'receipt' }, _rcLoadImage() {}, onReceiptJoin() {}, _rcImgUrl: '', _rcImgSeq: 0, _campShrinkImage: async () => ({ b64: 'AAAA', url: 'blob:x' }),
    _detail: { application: { id: 77, status: 'submitted' } } });
  const det = { application: { id: 77, status: 'submitted' }, receiptSeat: { joined: true, receiptNo: 3, place: { placeName: '가짜카페' }, reviewDeadline: '2026-12-20' } };
  w.sess.m['camp_bkdraft_camp1'] = JSON.stringify({ v: 1, at: Date.now(), app: 77, stage: 'review', photo: true });
  w.g.renderReceiptCard(det, null);
  assert.match(w.els.receiptBody.innerHTML, /id="rcPhotoNote"[^>]*role="status"[^>]*>새로고침해서 넣은 사진이 지워졌어요\. 리뷰 캡처를 다시 넣어 주세요\./);
  const w2 = world(S_NOW, ['renderReceiptCard', '_rcErr', 'onReceiptFile', ...DRAFT], { _camp: { work_kind: 'receipt' }, _rcLoadImage() {}, onReceiptJoin() {}, _rcImgUrl: '', _rcImgSeq: 0, _campShrinkImage: async () => ({ b64: 'AAAA', url: 'blob:x' }) });
  w2.g.renderReceiptCard(det, null);
  assert.ok(!/rcPhotoNote/.test(w2.els.receiptBody.innerHTML), '초안이 없는데 안내가 뜸');
  await w2.g.onReceiptFile({ files: [{}] });
  assert.equal(JSON.parse(w2.sess.m['camp_bkdraft_camp1']).photo, true);
});
test('M2: 제출이 끝나면(예약내역 접수 · 완료) 초안을 지운다', async () => {
  const w = world(S_NOW, ['renderDone', ...DRAFT], { _camp: { work_kind: 'booking' } });
  const dr = fn(S_NOW, 'renderDone');
  assert.match(dr, /_bkDraftClear/, 'renderDone 이 초안을 안 지운다');
  assert.match(fn(S_NOW, 'onBookingResvSubmit'), /_bkDraftClear\(\)/);
  assert.ok(w);
});

/* ═════════ M5 예약내역 사진 저장 실패 ═════════ */
const resvWorld = (uploadImpl, over = {}) => {
  const ups = [];
  const w = world(S_NOW, ['_bkErr', '_bkParsePay', 'onBookingResvSubmit', 'onBookingResvRetry', '_bkSubmitCall', 'renderBookingCard', 'onBookingFile', ...DRAFT], Object.assign({
    _bkResvB64: 'AAAA', API_BASE_URL: 'https://api.invalid', _getAuthHeaders: () => ({}),
    gasPostUpload: async (body, ms, opts) => { ups.push({ body, opts }); return uploadImpl(ups.length); },
    _campFetch: async () => ({ ok: true, j: { ok: true, orderSubmissionId: 'o1', target: { tabName: 't', sheetId: 's' }, captureSession: { id: 'c', token: 't' } } }),
    _campShrinkImage: async () => ({ b64: 'BBBB', url: 'blob:x' }) }, over));
  w.g.$('bkResvNo').value = '1234-5678'; w.g.$('bkPay').value = '15000';
  return Object.assign(w, { ups });
};
test('M5: 예약내역 사진 저장이 실패하면 — 3초 토스트가 아니라 다음 화면(리뷰 단계)에 남는 빨간 안내 + 다시 올리기 · 업로드는 quiet', async () => {
  const w = resvWorld(() => ({ ok: false, error: '업로드가 중단되었습니다. 네트워크 연결을 확인하세요.', _transport: true }));
  await w.g.onBookingResvSubmit();
  assert.equal(JSON.stringify(w.ups[0].opts), '{"quiet":true}');
  assert.ok(!w.log.toasts.some((t) => /사진 저장은 실패/.test(t)), '3초 토스트로만 알림');
  assert.equal(w.log.entered, 1, '리뷰 단계로 넘어감');
  assert.equal(JSON.parse(w.sess.m['camp_bkdraft_camp1']).capFail, true, '실패 표시가 남지 않음');
  assert.equal(JSON.parse(w.sess.m['camp_bkdraft_camp1']).no, undefined, '접수된 뒤엔 글자 초안을 지운다');
  // 다음 화면(리뷰 단계)에 남는 안내
  w.g.renderBookingCard(bookingDetail('submitted'), null);
  const html = w.els.bookingBody.innerHTML;
  assert.match(html, /id="bkCapFail"[^>]*role="alert"/);
  assert.match(html, /예약내역은 접수됐어요\. 그런데 예약내역 사진은 아직 저장되지 않았어요/);
  assert.match(html, /onclick="onBookingResvRetry\(\)"[^>]*>예약내역 사진 다시 올리기|id="bkResvRetryBtn"/);
  assert.match(html, /bkResvFileTxt/);
});
test('M5: 세션을 못 받은 경우도 실패로 남긴다 · 다시 올리기 성공하면 안내가 지워지고 실패하면 카드 안에서 다시 말한다(토스트 아님)', async () => {
  let w = resvWorld(() => ({ ok: true }), { _campFetch: async () => ({ ok: true, j: { ok: true, orderSubmissionId: 'o1', target: { tabName: 't', sheetId: 's' } } }) });
  await w.g.onBookingResvSubmit();
  assert.equal(JSON.parse(w.sess.m['camp_bkdraft_camp1']).capFail, true, '세션이 없는데 성공으로 접힘');
  assert.equal(w.ups.length, 0);
  // 다시 올리기 — 실패
  w = resvWorld((n) => (n === 1 ? { ok: false, error: '업로드가 중단되었습니다. 네트워크 연결을 확인하세요.', _transport: true } : { ok: true }));
  await w.g.onBookingResvSubmit();
  w.g.renderBookingCard(bookingDetail('submitted'), null);
  w.run('_bkResvB64 = ""'); await w.g.onBookingResvRetry();
  assert.match(w.els.bkCapFailMsg.textContent, /사진을 먼저 선택/);
  w.run('_bkResvB64 = "CCCC"');
  const failing = w.ups.length;
  w.g.gasPostUpload = async (b, ms, o) => { w.ups.push({ body: b, opts: o }); return { ok: false, error: '업로드 시간이 초과되었습니다. 이미지 크기를 줄이거나 네트워크를 확인하세요.', timeout: true, _transport: true }; };
  await w.g.onBookingResvRetry();
  assert.equal(w.ups.length, failing + 1); assert.equal(JSON.stringify(w.ups[w.ups.length - 1].opts), '{"quiet":true}');
  assert.ok(!w.log.toasts.some((t) => /업로드/.test(t)), '토스트로 알림');
  assert.match(w.els.bkCapFailMsg.textContent, /업로드 시간이 초과/);
  assert.equal(JSON.parse(w.sess.m['camp_bkdraft_camp1']).capFail, true);
  // 다시 올리기 — 성공
  w.g.gasPostUpload = async (b, ms, o) => { w.ups.push({ body: b, opts: o }); return { ok: true }; };
  await w.g.onBookingResvRetry();
  assert.notEqual((JSON.parse(w.sess.m['camp_bkdraft_camp1'] || '{}')).capFail, true, '성공했는데 실패 표시가 남음');
  assert.ok(w.log.entered >= 2);
  const last = w.ups[w.ups.length - 1].body;
  assert.equal(last.action, 'uploadOrderImage'); assert.equal(last.captureIndex, 1); assert.equal(last.orderSubmissionId, 'o1');
});
test('M5: 사진 저장이 잘 되면 안내·실패 표시 없음(종전 길)', async () => {
  const w = resvWorld(() => ({ ok: true }));
  await w.g.onBookingResvSubmit();
  assert.equal(w.sess.m['camp_bkdraft_camp1'], undefined, '성공했는데 초안이 남음');
  w.g.renderBookingCard(bookingDetail('submitted'), null);
  assert.ok(!/bkCapFail/.test(w.els.bookingBody.innerHTML));
  assert.equal(w.log.toasts.length, 0);
});
