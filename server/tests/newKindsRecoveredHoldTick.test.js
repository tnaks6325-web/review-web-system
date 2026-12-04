'use strict';
/* 결정 455 리뷰 보강 (PR #1917 코드리뷰 P2) — 복구한 「확정(submitted)」 참여가 만료 확인 길(_tickTabs → _confirmHoldExpiry)로 들어가지 않는다.
 *
 *  영수증·예약 공고에서 여러 명의가 참여한 사람이 저장소를 잃고 돌아오면 서버 복구(my-active-holds)가 확정 참여도 돌려준다(결정 455).
 *  화면 복구가 `status` 를 버리면 _tickTabs 는 만료 시각이 지난 확정 참여를 「시간이 끝난 홀드」로 읽어 _confirmHoldExpiry 로 서버에 묻고,
 *  리뷰가 아직이라 `_isDoneDetail` 이 false → 성공 응답이 만료 제한을 지우고 renderAcctTabs 를 다시 불러 같은 요청이 쉬지 않고 반복된다.
 *  → ① 복구가 status 를 홀드에 남긴다 ② _tickTabs·_confirmHoldExpiry 는 확정 참여를 건너뛴다 ③ 서버가 「확정」이라 답하면(저장소에 status 가 없던 옛 홀드·Q&A 포함) 그 자리에서 표시를 남기고 한 번으로 끝낸다.
 *
 * 화면 함수의 실제 본문을 vm 에서 돌린다(가짜 저장소 · 가짜 DOM · 가짜 fetch · 외부 호출 0).
 * 실행: cd server && nice -n 10 node --require ./scripts/test-bootstrap.js --test tests/newKindsRecoveredHoldTick.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
const HTML = fs.readFileSync(path.join(ROOT, 'frontend/campaign.html'), 'utf8');
const SRC = (HTML.match(/<script>([\s\S]*?)<\/script>/) || [])[1] || '';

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
const NAMES = ['_allHolds', '_saveHolds', 'activeP8', 'setActiveP8', 'getHold', 'clearHold', 'recoverActiveHolds', '_applyChainView', '_tabList',
  'renderAcctTabs', '_tickTabs', '_confirmHoldExpiry', '_isDoneDetail', 'isQnaCampaign', 'isBookingCampaign', 'isReceiptCampaign'];

const T0 = Date.parse('2026-12-04T03:00:00Z');
const A = '11110001', B = '22220002';
const iso = (ms) => new Date(ms).toISOString();

/** kind: 'booking'|'receipt'|'qna' · serverHolds: my-active-holds 응답 · detailFor(p8): work-detail 응답 */
function world({ kind = 'receipt', serverHolds, detailFor, stored }) {
  const store = new Map();
  const ls = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  const calls = { detail: [], other: [], renders: 0, released: [], expireOther: 0, done: 0 };
  const tabEls = [];
  const box = { hidden: false, innerHTML: '', querySelector: () => null };
  const g = {
    console, Date, JSON, Math, Number, String, Object, Array, Promise, parseInt, isFinite, Set, Map, setTimeout, clearTimeout, encodeURIComponent,
    localStorage: ls, PREVIEW: false, CAMP_ID: 'camp1', API_BASE_URL: 'https://api.invalid', _camp: { work_kind: kind },
    _p8: (v) => String(v || '').replace(/\D/g, '').slice(-8), _escAttr: (s) => String(s),
    getSession: () => ({ phone8: A, name: '본인', reviewerToken: 'rt' }), _getAuthHeaders: () => ({}),
    CampCards: { serverNow: () => T0, setServerNow() {}, _fmtHM: (s) => String(s) },
    $: (id) => (id === 'acctTabs' ? box : null),
    document: { querySelectorAll: () => tabEls },
    show() {}, toast() {}, renderDone: () => { calls.done++; }, _tabDoneActive: () => false, _onTabSubmittedP8: () => { calls.done++; },
    releaseExpiredHold: async (h) => { calls.released.push(h.phone8); }, _expireOtherTab: (p8) => { calls.expireOther++; calls.released.push('other:' + p8); g.clearHold(p8); },   // 실제 함수도 그 탭 홀드를 지운다
    startHoldCountdown() {},
    _campFetch: async (url) => {
      if (/my-active-holds/.test(url)) return { ok: true, j: { ok: true, holds: serverHolds || [] } };
      const m = /phone8=(\d+)/.exec(url);
      calls.detail.push(m && m[1]);
      if (calls.detail.length > 40) throw new Error('요청이 끝없이 반복됨(시험이 40번에서 끊음)');   // 되풀이를 세기 위한 상한 — 상한에 닿으면 확인 불가로 접힌다
      return { ok: true, j: detailFor(m && m[1]) };
    },
  };
  vm.createContext(g);
  vm.runInContext('const HOLDS_KEY = "camp_holds_camp1", ACTIVE_KEY = "camp_active_camp1", HOLD_KEY = "camp_hold_camp1";\n'
    + 'const _expiryAsk = {}; let _viewDoneP8 = ""; const _submittedTabs = {}; let _holdRecoveryPromise = null; let _chainRecoverAt = 0;\n'
    + NAMES.map((n) => fn(SRC, n)).join('\n'), g);
  const origRender = g.renderAcctTabs;
  // 화면 틀에 지금 보이는 탭 시간 칸을 채운다(실제 renderAcctTabs 는 innerHTML 로 그린다 — 가짜 DOM 은 칸을 우리가 만든다)
  g.renderAcctTabs = function () { calls.renders++; tabEls.length = 0; g._tabList().forEach((t) => tabEls.push({ dataset: { tabTime: t.p8 }, textContent: '', closest: () => null })); return origRender.apply(this, arguments); };
  if (stored) { store.set('camp_holds_camp1', JSON.stringify(stored.holds)); store.set('camp_active_camp1', stored.active); }
  return { g, calls, tabEls, store, run: (c) => vm.runInContext(c, g), holds: () => JSON.parse(store.get('camp_holds_camp1') || '{}') };
}
const flush = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

const submittedDetail = (kind, over = {}) => ({
  ok: true, application: { id: 2, status: 'submitted', expiresAt: iso(T0 - 2 * 86400000) },
  ...(kind === 'booking' ? { bookingSlot: { reviewDone: false } } : kind === 'receipt' ? { receiptSeat: { joined: true, reviewDone: false } } : { qnaSlot: { captureDone: false } }),
  ...over,
});
const serverHolds = () => ([
  { applicationId: 1, holdToken: 'tkA', phone8: A, expiresAt: iso(T0 - 2 * 86400000), name: '본인', isSub: false, ownerPhone8: A, status: 'submitted' },
  { applicationId: 2, holdToken: 'tkB', phone8: B, expiresAt: iso(T0 - 2 * 86400000), name: '타계정', isSub: true, ownerPhone8: A, status: 'submitted' },
]);

for (const kind of ['receipt', 'booking']) {
  test('P2-a: ' + kind + ' — 복구한 확정 참여(리뷰 대기)는 몇 번 틱이 돌아도 만료 확인 요청 0', async () => {
    const w = world({ kind, serverHolds: serverHolds(), detailFor: () => submittedDetail(kind) });
    assert.equal(await w.g.recoverActiveHolds(), true);
    w.g.renderAcctTabs();
    for (let i = 0; i < 6; i++) { w.g._tickTabs(); await flush(); }
    assert.equal(w.calls.detail.length, 0, '확정 참여인데 만료 확인 요청이 나감: ' + w.calls.detail.length + '번(시험 상한 40)');
    assert.equal(w.holds()[B].status, 'submitted', '복구가 status 를 버림 — 확정 참여가 만료된 홀드로 읽힌다');
    assert.deepEqual(w.calls.released, [], '확정 참여가 만료 정리됨');
    // 탭 글자는 「00:00」(만료)이 아니다
    assert.ok(w.tabEls.every((e) => e.textContent !== '00:00'), '확정 참여 탭이 00:00 으로 보임');
  });
}

test('P2-a: 저장소에 status 가 없던 옛 확정 홀드도 — 서버가 「확정」이라 답하면 그 자리에서 표시를 남기고 요청은 한 번뿐(되풀이 없음)', async () => {
  const stored = { holds: {
    [A]: { applicationId: 1, holdToken: 'tkA', phone8: A, expiresAt: iso(T0 - 86400000), name: '본인', isSub: false },
    [B]: { applicationId: 2, holdToken: 'tkB', phone8: B, expiresAt: iso(T0 - 86400000), name: '타계정', isSub: true },
  }, active: A };
  const w = world({ kind: 'booking', stored, detailFor: () => submittedDetail('booking') });
  w.g.renderAcctTabs();
  for (let i = 0; i < 6; i++) { w.g._tickTabs(); await flush(); }
  assert.equal(w.calls.detail.length, 1, '되풀이 요청: ' + w.calls.detail.length + '번');
  assert.equal(w.holds()[B].status, 'submitted');
  assert.deepEqual(w.calls.released, []);
});

test('P2-a: Q&A 확정 참여(캡처 대기)도 같은 되풀이를 하지 않는다', async () => {
  const stored = { holds: {
    [A]: { applicationId: 1, holdToken: 'tkA', phone8: A, expiresAt: iso(T0 + 600000), name: '본인', isSub: false },
    [B]: { applicationId: 2, holdToken: 'tkB', phone8: B, expiresAt: iso(T0 - 1000), name: '타계정', isSub: true },
  }, active: A };
  const w = world({ kind: 'qna', stored, detailFor: () => submittedDetail('qna') });
  w.g.renderAcctTabs();
  for (let i = 0; i < 6; i++) { w.g._tickTabs(); await flush(); }
  assert.equal(w.calls.detail.length, 1, '되풀이 요청: ' + w.calls.detail.length + '번');
});

/* 종전 동작 불변 — 진짜 임시 홀드(applied)의 만료는 그대로 서버에 묻는다 */
test('P2-a(불변): 임시 홀드(applied)의 시간이 끝나면 종전처럼 서버에 한 번 묻고, 서버가 만료라 하면 그 탭만 뺀다', async () => {
  const stored = { holds: {
    [A]: { applicationId: 1, holdToken: 'tkA', phone8: A, expiresAt: iso(T0 + 600000), name: '본인', isSub: false },
    [B]: { applicationId: 2, holdToken: 'tkB', phone8: B, expiresAt: iso(T0 - 1000), name: '타계정', isSub: true, status: 'applied' },
  }, active: A };
  const w = world({ kind: 'booking', stored, detailFor: () => ({ ok: false, reason: 'expired' }) });
  w.g.renderAcctTabs();
  for (let i = 0; i < 4; i++) { w.g._tickTabs(); await flush(); }
  assert.equal(w.calls.detail.length, 1, '임시 홀드 만료 확인이 안 나가거나 되풀이됨');
  assert.deepEqual(w.calls.released, ['other:' + B]);
});
test('P2-a(불변): status 가 없는 종전 홀드(구매양식)도 시간이 끝나면 종전처럼 묻는다 · 아직 안 끝났으면 묻지 않는다', async () => {
  const stored = { holds: {
    [A]: { applicationId: 1, holdToken: 'tkA', phone8: A, expiresAt: iso(T0 + 600000), name: '본인', isSub: false },
    [B]: { applicationId: 2, holdToken: 'tkB', phone8: B, expiresAt: iso(T0 - 1000), name: '타계정', isSub: true },
  }, active: A };
  const w = world({ kind: '', stored, detailFor: () => ({ ok: false, reason: 'no_hold' }) });
  w.g.renderAcctTabs(); await flush();
  assert.equal(w.calls.detail.length, 1);
  const stored2 = { holds: { [A]: { ...stored.holds[A] }, [B]: { ...stored.holds[B], expiresAt: iso(T0 + 300000) } }, active: A };
  const w2 = world({ kind: '', stored: stored2, detailFor: () => ({ ok: false, reason: 'no_hold' }) });
  w2.g.renderAcctTabs(); await flush();
  assert.equal(w2.calls.detail.length, 0);
});
test('P2-a(불변): 복구는 임시(applied) 참여의 열쇠·만료시각을 종전처럼 저장하고 status 만 덧붙인다', async () => {
  const w = world({ kind: 'booking', serverHolds: [{ applicationId: 9, holdToken: 'tkX', phone8: A, expiresAt: iso(T0 + 900000), name: '본인', isSub: false, ownerPhone8: A, status: 'applied', startsAt: null, chainState: null }], detailFor: () => ({}) });
  assert.equal(await w.g.recoverActiveHolds(), true);
  const h = w.holds()[A];
  assert.equal(h.holdToken, 'tkX'); assert.equal(h.expiresAt, iso(T0 + 900000)); assert.equal(h.applicationId, 9); assert.equal(h.status, 'applied');
});
test('P2-a: 서버가 status 를 안 주는 옛 서버 응답이면 status 칸을 만들지 않는다(종전 홀드 모양 그대로)', async () => {
  const w = world({ kind: 'booking', serverHolds: [{ applicationId: 9, holdToken: 'tkX', phone8: A, expiresAt: iso(T0 + 900000), name: '본인', isSub: false, ownerPhone8: A }], detailFor: () => ({}) });
  await w.g.recoverActiveHolds();
  assert.ok(!('status' in w.holds()[A]) || w.holds()[A].status === '', 'status 가 이상한 값으로 채워짐: ' + JSON.stringify(w.holds()[A]));
});
