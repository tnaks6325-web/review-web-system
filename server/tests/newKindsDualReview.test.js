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
