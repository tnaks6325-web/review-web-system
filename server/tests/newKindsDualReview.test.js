'use strict';
/* 결정 456(L4) · 457(M3) — 동시진행 리뷰 제출 화면(search-app.js 의 실제 함수를 vm 에서).
 *
 *  L4 (456) 둘 중 한 칸만 올라가면 완료 창이 큰 글씨 「제출 완료!」 아래 「쿠팡 리뷰 을(를) 보완 제출하면 완료됩니다」로 나온다
 *     → 머리글은 「일부만 제출됐어요」(주황 느낌표) · 본문은 「아직 쿠팡 리뷰가 안 올라갔어요」(이/가를 칸 이름에 맞춤).
 *     ★ 일반(구매) 리뷰의 캡처 칸 부분 제출은 같은 갈래라 바이트까지 그대로 둔다(바탕 e308763c 와 같은 입력으로 비교).
 *  M3 (457) 동시진행 리뷰의 오류 문구 — 아래 457 구획.
 * 실행: cd server && nice -n 10 node --require ./scripts/test-bootstrap.js --test tests/newKindsDualReview.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '../..');
const BASE_SHA = 'e308763c';
const searchSource = () => fs.readFileSync(path.join(ROOT, 'frontend/js/search-app.js'), 'utf8');
const baseSource = () => require('child_process').execFileSync('git', ['show', `${BASE_SHA}:frontend/js/search-app.js`], { cwd: ROOT, encoding: 'utf8' });

function topLevelFunctions(source, names) {
  return names.map((name) => {
    let start = source.indexOf('\nasync function ' + name + '('); if (start === -1) start = source.indexOf('\nfunction ' + name + '(');
    assert.notEqual(start, -1, name + ' missing');
    return source.slice(start + 1, source.indexOf('\n}', start) + 2);
  }).join('\n');
}
const dualReviewHelperNames = (s) => [...s.matchAll(/^(?:async )?function (_dualReview\w*)\(/gm)].map((m) => m[1]);
const reviewPhotoHelperNames = (s) => [...s.matchAll(/^(?:async )?function (_reviewPhoto\w*)\(/gm)].map((m) => m[1]);
const rvHelperNames = (s) => [...s.matchAll(/^(?:async )?function (_rv[A-Z]\w*|_ofFriendlyErr)\(/gm)].map((m) => m[1]);

function fakeEl(id) {
  const el = { id, textContent: '', className: '', innerHTML: '', disabled: false, value: id === 'csMemo' ? '메모' : '', style: {}, classList: { toggle() {}, add() {}, remove() {} },
    addEventListener() {}, appendChild() {}, remove() {}, querySelector: () => null };
  return el;
}
async function runReviewSlots(source, { item, slots, filesBySlot, trigger = null, fetchImpl, uploadImpl, postImpl, friendly = false, modal = false }) {
  const calls = { fetch: [], upload: [], post: [], toast: [], notice: [] };
  const nodes = {};
  const el = (id) => nodes[id] || (nodes[id] = fakeEl(id));
  if (modal) {   // 완료 창 머리글·아이콘을 볼 수 있는 가짜 창
    const h2 = fakeEl('h2'), circle = fakeEl('circle'), icon = fakeEl('icon'); circle.querySelector = (q) => (q === 'i' ? icon : null);
    const box = fakeEl('box');
    const m = el('successModal'); m.querySelector = (q) => (q === 'h2' ? h2 : q === '.success-circle' ? circle : q === '.modal-box' ? box : null);
    nodes.__h2 = h2; nodes.__circle = circle; nodes.__icon = icon;
  }
  const g = { console: { log() {}, warn() {}, error() {} }, Date, Set, Map, Array, Object, Number, String, JSON, Error, Promise, setTimeout, clearTimeout, AbortController,
    S: { captureSlots: slots, filesBySlot, slotSubmitTrigger: trigger, receiptStepMode: false, step: 2 },
    APP_CONFIG: { MAX_FILE_SIZE: 10 * 1024 * 1024, ALLOWED_MIME: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'] },
    API_BASE_URL: 'https://api.invalid', _getAuthHeaders: () => ({ 'X-Reviewer-Token': 'reviewer-jwt' }),
    fetch: async (url, init) => { const body = JSON.parse(init.body); calls.fetch.push({ url, method: init.method, headers: init.headers, body }); return fetchImpl(url, body); },
    gasPostUpload: async (p) => { calls.upload.push(JSON.stringify(p)); return uploadImpl ? uploadImpl(p) : { ok: true, uploadBatchId: 'batch-1', files: p.files.map((f, i) => ({ fileId: 'legacy-' + i })) }; },
    gasPost: async (p) => { calls.post.push(JSON.stringify(p)); return postImpl ? postImpl(p) : { ok: true, complete: true, missingSlots: [] }; },
    showToast: (m) => calls.toast.push(String(m)), showLoading() {}, hideLoading() {}, show() {}, goStep() {}, _updateReceiptStepActions() {}, _clearSearchCache() {},
    escHtml: String, extractProductOption: () => ({ options: [{ value: '옵션A' }] }), _csIsReceiptSlot: (s) => (s && s.role ? s.role === 'receipt' : s && s.key === 'receipt'),
    _isBlogItem: () => false, _isPostUrl: () => false, _BLOG_POST_URL_HINT: '', _preHasBlock: () => false, _preBlockedMessage: () => '', _preAwaitChecks: async () => true,
    _csShowVerdict() {}, _showDuplicateBlockModal() {}, _csClearRouteNotice() {}, _csShowRouteNotice() {}, _csClearVerdict() {}, document: { getElementById: el } };
  if (friendly) g.apiFriendlyErrorMessage = friendly;
  const names = ['_submitReviewSlots', ...dualReviewHelperNames(source), ...reviewPhotoHelperNames(source), ...rvHelperNames(source)];
  vm.runInNewContext(topLevelFunctions(source, [...new Set(names)]) + '\nthis.__run=_submitReviewSlots;', g);
  if (typeof g._rvFailNoticeShow === 'function') g._rvFailNoticeShow = (btn, title, lines, tail) => { calls.notice.push([title, ...(lines || []), tail || ''].join(' ')); return null; };
  await g.__run(item);
  return { calls, nodes };
}
const dualSlots = () => [{ key: 'review', label: '네이버 리뷰', channel: 'naver', role: 'review', evidenceRevision: 0 }, { key: 'slot2', label: '쿠팡 리뷰', channel: 'coupang', role: 'review', evidenceRevision: 2 },
  { key: 'receipt', label: '네이버 현금영수증', channel: 'naver', role: 'receipt', required: false, evidenceRevision: 0 }];
const dualItem = () => ({ sheetId: 'sheet', tabName: 'tab', gid: '0', rowIndex: 7, recipientName: '시험명', submitCol: '리뷰제출', campaignName: '공고', row: {}, purchaseConditionSnapshot: { channels: {} }, orderSubmissionId: 'parent-1', purchaseBundleRevision: 1, submittedSlots: [] });
function stagingServer(overrides = {}) {
  let n = 0;
  return async (url, body) => {
    const key = url.split('/').pop();
    if (overrides[key]) return overrides[key](body);
    if (url.endsWith('/review-stage')) { const slot = dualSlots().find((s) => s.key === body.slotKey); return { ok: true, json: async () => ({ ok: true, fileId: 'f' + (++n), uploadToken: 'tok-' + n, slotKey: slot.key, channel: slot.channel, role: slot.role, revision: body.expectedRevision + 1 }) }; }
    return { ok: true, json: async () => ({ ok: true, complete: true, reasons: [], submittedSlots: ['review', 'slot2'] }) };
  };
}
const partialServer = () => stagingServer({ 'review-complete': () => ({ ok: true, json: async () => ({ ok: true, complete: false, reasons: ['missing_coupang_review'], submittedSlots: ['review'] }) }) });

/* ═════════ L4 (456) ═════════ */
test('L4: 동시진행 부분 제출 — 머리글 「일부만 제출됐어요」 · 본문 「아직 쿠팡 리뷰가 안 올라갔어요」(이/가) · 「을(를)」·「제출 완료」 없음', async () => {
  const r = await runReviewSlots(searchSource(), { item: dualItem(), slots: dualSlots(), filesBySlot: { review: [{ b64: 'QUFB', type: 'image/png', size: 3 }] }, fetchImpl: partialServer(), modal: true });
  const html = r.nodes.successMessage.innerHTML;
  assert.match(html, /아직 쿠팡 리뷰가 안 올라갔어요/); assert.match(html, /리뷰 내역에서 이 건을 다시 열어/);
  assert.doesNotMatch(html, /을\(를\)|보완 제출하면 완료됩니다|일부 캡처가 제출되었습니다/);
  assert.match(html, /네이버 리뷰 ✓/);
  assert.equal(r.nodes.__h2.textContent, '일부만 제출됐어요'); assert.equal(r.nodes.__icon.className, 'fas fa-exclamation');
});
test('L4: 받침 있는 칸 이름은 「이」 · 여러 칸은 마지막 칸에 맞춘다', async () => {
  const slots = dualSlots(); slots[1].label = '쿠팡 리뷰 사진';
  const r = await runReviewSlots(searchSource(), { item: dualItem(), slots, filesBySlot: { review: [{ b64: 'QUFB', type: 'image/png', size: 3 }] }, fetchImpl: partialServer() });
  assert.match(r.nodes.successMessage.innerHTML, /아직 쿠팡 리뷰 사진이 안 올라갔어요/);
  const s2 = dualSlots(); s2[0].label = '네이버 리뷰'; s2[1].label = '쿠팡 리뷰';
  const both = await runReviewSlots(searchSource(), { item: dualItem(), slots: s2, filesBySlot: { receipt: [{ b64: 'QUFB', type: 'image/png', size: 3 }] }, fetchImpl: stagingServer({ 'review-complete': () => ({ ok: true, json: async () => ({ ok: true, complete: false, reasons: [], submittedSlots: [] }) }) }) });
  assert.match(both.nodes.successMessage.innerHTML, /아직 네이버 리뷰, 쿠팡 리뷰가 안 올라갔어요/);
});
test('L4: 두 칸 모두 올라간 완료는 종전 그대로(머리글 「제출 완료!」 · 문구 바이트 같음)', async () => {
  const args = (src) => runReviewSlots(src, { item: dualItem(), slots: dualSlots(), filesBySlot: { review: [{ b64: 'QUFB', type: 'image/png', size: 3 }], slot2: [{ b64: 'QkJC', type: 'image/png', size: 3 }] }, fetchImpl: stagingServer(), modal: true });
  const a = await args(searchSource()), b = await args(baseSource());
  assert.equal(a.nodes.successMessage.innerHTML, b.nodes.successMessage.innerHTML);
  assert.notEqual(a.nodes.__h2.textContent, '일부만 제출됐어요');
});
test('L4: 일반(구매) 리뷰의 캡처 칸 부분 제출은 바탕과 바이트까지 같다 — 문구도 머리글도 안 바뀐다', async () => {
  const item = () => ({ ...dualItem(), purchaseConditionSnapshot: undefined, orderSubmissionId: undefined, purchaseBundleRevision: undefined });
  const slots = () => [{ key: 'review', label: '리뷰' }, { key: 'slot2', label: '추가 캡처' }, { key: 'receipt', label: '현금영수증', required: false }];
  const run = (src) => runReviewSlots(src, { item: item(), slots: slots(), filesBySlot: { review: [{ b64: 'QUFB', type: 'image/png', size: 3 }] }, fetchImpl: stagingServer(), postImpl: () => ({ ok: true, complete: false, missingSlots: ['slot2'] }), modal: true });
  const a = await run(searchSource()), b = await run(baseSource());
  assert.equal(a.nodes.successMessage.innerHTML, b.nodes.successMessage.innerHTML);
  assert.match(a.nodes.successMessage.innerHTML, /추가 캡처 을\(를\) 보완 제출하면 완료됩니다/, '대조: 일반은 종전 문구');
  assert.equal(a.nodes.__h2.textContent, b.nodes.__h2.textContent);
  assert.deepEqual(a.calls.upload.map((p) => p.replace(/"value":"[^"]*"/, '')), b.calls.upload.map((p) => p.replace(/"value":"[^"]*"/, '')));
});

/* ═════════ M3 (457) — 동시진행 오류를 공용 쉬운 문구 한 길로 ═════════
 *  종전: 413·502·503·JSON 아님 → 「동시진행 리뷰 제출이 아직 준비 중입니다. 새로고침해주세요」(거짓 · 새로고침하면 넣은 사진이 지워진다) ·
 *        서버의 영문 코드(duplicate_evidence · review_revision_changed · order_cancelled …)는 전부 「잠시 후 다시 눌러 주세요」(다시 눌러도 같은 거절).
 *  이제: 상태 코드는 공용 문구(_rvFailReason — 413·429·5xx·끊김)를 타고, 영문 코드는 한국어 표 한 벌 · 다시 눌러도 안 되는 거절은 「다시 눌러」를 붙이지 않는다 ·
 *        「준비 중」은 정말 준비 중일 때(경로 없음 404 · dual_channel_not_ready)만 · 「새로고침」을 권하지 않는다. */
const failStage = (status, body, over = {}) => stagingServer({ 'review-stage': () => ({ ok: false, status, json: body === undefined ? (async () => { throw new Error('html'); }) : (async () => body), ...over }) });
const oneFile = () => ({ review: [{ b64: 'QUFB', type: 'image/png', size: 3 }] });   // 칸마다 새 사진 객체(이미 올라간 사진은 다시 안 올린다 — 재료를 돌려쓰면 시험이 서로 새어 든다)
const seeNotice = async (server, source = searchSource()) => {
  const r = await runReviewSlots(source, { item: dualItem(), slots: dualSlots(), filesBySlot: oneFile(), fetchImpl: server });
  return { text: [...r.calls.toast, ...r.calls.notice].join(' | '), r };
};
test('M3: 413·429·502·503·JSON 아님 — 공용 쉬운 문구(사진 용량·1분 뒤·서버 일시 문제) · 「준비 중」·「새로고침」 없음', async () => {
  const cases = [[413, undefined, /사진 용량이 너무 커서/], [429, { ok: false }, /1분 뒤/], [502, undefined, /서버에 일시적인 문제/], [503, undefined, /서버에 일시적인 문제/], [500, { ok: false, code: 'dual_review_failed', error: '리뷰 사진을 처리하지 못했습니다. 잠시 후 다시 시도해주세요.' }, /서버에 일시적인 문제/], [200, undefined, /서버에 일시적인 문제/]];
  for (const [status, body, re] of cases) {
    const { text } = await seeNotice(failStage(status, body));
    assert.match(text, re, `status ${status}: ${text}`);
    assert.doesNotMatch(text, /준비 중|새로고침/, `status ${status} 가 거짓 안내를 함: ${text}`);
  }
});
test('M3: 경로 없음(404)·dual_channel_not_ready 만 「준비 중」 — 그래도 새로고침은 권하지 않는다', async () => {
  for (const server of [failStage(404, undefined), failStage(409, { ok: false, code: 'dual_channel_not_ready', error: 'dual_channel_not_ready' })]) {
    const { text } = await seeNotice(server);
    assert.match(text, /준비 중/); assert.doesNotMatch(text, /새로고침|dual_channel/);
  }
});
test('M3: 영문 코드 표 — 한국어 · 영문 코드 노출 0 · 「새로고침」 0 · 다시 눌러도 안 되는 거절엔 「다시 눌러」 꼬리 없음', async () => {
  const closedCodes = { review_revision_changed: /화면의 정보가 오래됐어요/, review_scope_changed_retry: /화면의 정보가 오래됐어요/, review_file_changed: /화면의 정보가 오래됐어요/,
    review_upload_proof_invalid: /화면의 정보가 오래됐어요/, order_target_changed: /화면의 정보가 오래됐어요/, order_cancelled: /취소된 주문/,
    review_owner_changed: /담당자에게 문의/, dual_slot_invalid: /담당자에게 문의/, dual_order_required: /담당자에게 문의/, order_target_ambiguous: /담당자에게 문의/,
    review_scope_incomplete: /담당자에게 문의/, review_folder_missing: /담당자에게 문의/, dual_body_invalid: /담당자에게 문의/, staff_actor_required: /담당자에게 문의/, reviewer_auth_required: /다시 로그인/ };
  for (const [code, re] of Object.entries(closedCodes)) {
    const { text } = await seeNotice(failStage(409, { ok: false, code, error: code }));
    assert.match(text, re, code + ': ' + text);
    assert.doesNotMatch(text, /[a-z]+_[a-z_]+/, code + ' 영문 코드가 화면에 나옴: ' + text);
    assert.doesNotMatch(text, /새로고침|다시 눌러|잠시 후 다시/, code + ' 에 다시 누르라는 말: ' + text);
    assert.doesNotMatch(text, /그대로 있어요/, code + ': 다시 누르라는 꼬리');
  }
  // 사진을 바꾸면 되는 거절은 방법을 말하고, 사진·비고가 그대로라는 꼬리를 붙인다
  let t = (await seeNotice(failStage(409, { ok: false, code: 'duplicate_evidence', error: 'duplicate_evidence' }))).text;
  assert.match(t, /이미 낸 사진과 같아요\. 다른 사진으로 바꾼 뒤 다시 제출해 주세요/); assert.match(t, /넣은 사진과 비고는 그대로 있어요/); assert.doesNotMatch(t, /duplicate_evidence|새로고침/);
  t = (await seeNotice(failStage(409, { ok: false, code: 'review_image_invalid', error: 'review_image_invalid' }))).text;
  assert.match(t, /사진을 읽을 수 없어요/);
  // 모르는 영문 코드의 4xx = 다시 눌러도 안 되는 거절 / 한국어 서버 문장은 그대로(다시 누를 수 있음)
  t = (await seeNotice(failStage(409, { ok: false, code: 'some_new_code', error: 'some_new_code' }))).text;
  assert.match(t, /이 건은 지금 이 화면에서 제출할 수 없어요\. 담당자에게 문의/); assert.doesNotMatch(t, /some_new_code|다시 눌러/);
  t = (await seeNotice(failStage(400, { ok: false, code: 'dual_review_failed', error: '리뷰 사진을 다시 확인해주세요.' }))).text;
  assert.match(t, /리뷰 사진을 다시 확인해주세요\./);
  t = (await seeNotice(failStage(403, { ok: false, code: 'REVIEWER_SUSPENDED', error: '이용이 제한된 계정입니다. 문의는 담당자에게 해 주세요.' }))).text;
  assert.match(t, /이용이 제한된 계정입니다/); assert.doesNotMatch(t, /다시 눌러/);
});
test('M3: 완료 확인(review-complete) 단계의 거절도 같은 표 · 끊김은 인터넷 문구', async () => {
  const completeFail = (status, body) => stagingServer({ 'review-complete': () => ({ ok: false, status, json: async () => body }) });
  let t = (await seeNotice(completeFail(409, { ok: false, code: 'order_cancelled', error: 'order_cancelled' }))).text;
  assert.match(t, /취소된 주문/); assert.doesNotMatch(t, /order_cancelled|새로고침|다시 눌러/);
  t = (await seeNotice(completeFail(502, { ok: false }))).text; assert.match(t, /서버에 일시적인 문제/);
  const dropped = async (url) => { if (url.endsWith('/review-stage')) throw new TypeError('Failed to fetch'); return { ok: true, json: async () => ({}) }; };
  t = (await seeNotice(dropped)).text; assert.match(t, /인터넷 연결이 불안정해요/); assert.doesNotMatch(t, /준비 중|새로고침/);
});
test('M3: 서버가 준 칸·번호가 어긋났다는 안내·완료 확인 없음 안내도 새로고침을 권하지 않는다', async () => {
  const badStage = stagingServer({ 'review-stage': () => ({ ok: true, json: async () => ({ ok: true, fileId: 'f', uploadToken: 't', slotKey: 'review', channel: 'naver', role: 'review', revision: 99 }) }) });
  let t = (await seeNotice(badStage)).text;
  assert.match(t, /화면의 정보가 오래됐어요/); assert.doesNotMatch(t, /새로고침|다시 눌러/);
  const noComplete = stagingServer({ 'review-complete': () => ({ ok: true, json: async () => ({ ok: true }) }) });
  t = (await seeNotice(noComplete)).text;
  assert.match(t, /제출이 끝났는지 확인하지 못했어요/); assert.doesNotMatch(t, /새로고침/);
  const noSlots = await runReviewSlots(searchSource(), { item: dualItem(), slots: dualSlots().map((s) => ({ ...s, evidenceRevision: -1 })), filesBySlot: oneFile(), fetchImpl: stagingServer() });
  assert.doesNotMatch(noSlots.calls.toast.join(' '), /새로고침/); assert.match(noSlots.calls.toast.join(' '), /다시 열어/);
  assert.equal(noSlots.calls.fetch.length, 0, '그래도 아무것도 보내지 않는다');
});
test('M3: 일반(구매) 리뷰의 캡처 칸 제출 요청·안내는 바탕과 같다 — 동시진행 서버 길을 타지 않는다', async () => {
  const item = () => ({ ...dualItem(), purchaseConditionSnapshot: undefined, orderSubmissionId: undefined, purchaseBundleRevision: undefined });
  const slots = () => [{ key: 'review', label: '리뷰' }, { key: 'slot2', label: '추가 캡처' }, { key: 'receipt', label: '현금영수증', required: false }];
  const files = () => ({ review: [{ b64: 'QUFB', type: 'image/png', size: 3 }], slot2: [{ b64: 'Q0ND', type: '', size: 3 }] });
  for (const upload of [undefined, () => ({ ok: false, error: '사진이 바뀌었습니다. 새로고침해주세요.', _httpStatus: 409 }), () => ({ ok: false, error: 'x', _httpStatus: 413 })]) {
    const run = (src) => runReviewSlots(src, { item: item(), slots: slots(), filesBySlot: files(), fetchImpl: stagingServer(), uploadImpl: upload });
    const a = await run(searchSource()), b = await run(baseSource());
    assert.equal(a.calls.fetch.length, 0);
    assert.deepEqual(a.calls.toast, b.calls.toast); assert.deepEqual(a.calls.notice, b.calls.notice);
    assert.deepEqual(a.calls.upload.map((p) => p.replace(/"value":"[^"]*"/, '')), b.calls.upload.map((p) => p.replace(/"value":"[^"]*"/, '')));
  }
});
