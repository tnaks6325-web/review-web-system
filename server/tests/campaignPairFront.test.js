'use strict';
/* 결정 548 — 인기상품 + 일반상품 함께 신청(공고 화면). js/campaign-pair.js 를 실제로 실행해 확인한다. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const FE = path.join(__dirname, '..', '..', 'frontend');
const SRC = fs.readFileSync(path.join(FE, 'js', 'campaign-pair.js'), 'utf8');
const HTML = fs.readFileSync(path.join(FE, 'campaign.html'), 'utf8');

function boot(o = {}) {
  const els = {}, store = {}, calls = { reload: [], confirm: [] };
  const mk = id => ({ id, style: {}, textContent: '', innerHTML: '', disabled: false, dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, remove() { delete els[id]; }, querySelector: () => mk(id + '>'), querySelectorAll: () => [], setAttribute() {}, appendChild() {}, before() {}, after() {}, insertBefore() {} });
  const el = id => els[id] || (els[id] = mk(id));
  const loc = { replace: u => calls.reload.push(['replace', u]) };
  Object.defineProperty(loc, 'href', { set: u => calls.reload.push(['href', u]), get: () => '' });
  const ctx = { console, setInterval: () => 1, clearInterval() {}, setTimeout, Date, JSON, Math, Number, String, Object, encodeURIComponent, isFinite,
    document: { getElementById: el, createElement: () => mk('new'), body: { appendChild() {} } }, location: loc,
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } },
    PREVIEW: !!o.preview, CAMP_ID: o.campId || 'pop', API_BASE_URL: '', _camp: o.camp || null,
    CampCards: { serverNow: () => o.now || 1e12, _fmtHM: () => '14:20' },
    getSession: () => (o.login ? { name: '김예시', phone8: '00000000' } : null), _popLockable: () => !!o.lockable, holdTtlText: () => '20분',
    _escAttr: v => String(v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])), _allHolds: () => o.holds || {}, _expiredCanRejoin: () => (o.can === undefined ? true : o.can), loadPopCredit: async () => {} };
  ctx.window = ctx; vm.createContext(ctx); vm.runInContext(SRC, ctx);
  return { P: ctx.CampPair, ctx, el, store, calls };
}
const pop = (x = {}) => ({ id: 'pop', is_popular: true, pairAvailable: true, ...x });
const PAIR = (role, stage, N = 'applied', PP = 'applied', x = {}) => ({ pair: { role, stage, normal: { campaignId: 'nor', name: '섬유탈취제 500ml', amount: 10000, status: N }, popular: { campaignId: 'pop', name: '올리브오일 500ml 2병', amount: 24900, status: PP }, expiresAt: new Date(1e12 + 6e5).toISOString(), creditUntil: null, ...x } });

test('서버가 켜지 않으면(값 없음·꺼짐) 참여 전 화면은 종전 그대로', async () => {
  for (const camp of [pop({ pairAvailable: undefined }), pop({ pairAvailable: false }), pop({ is_popular: false }), null]) {
    const { P, el } = boot({ camp, login: true, lockable: true });
    const box = { innerHTML: '종전' };
    assert.equal(P.notice(box), false); assert.equal(box.innerHTML, '종전');
    assert.equal(P.preButton(el('joinBtn')), false); assert.equal(el('joinBtn').textContent, '');
    assert.equal(await P.join(), false);
  }
});
test('참여권이 있거나 모르는 사람·미리보기에는 함께 신청을 권하지 않는다', () => {
  assert.equal(boot({ camp: pop(), login: true, lockable: false }).P.preButton({ disabled: false }), false);
  assert.equal(boot({ camp: pop(), login: true, lockable: true, preview: true }).P.preButton({ disabled: false }), false);
  for (const o of [{ login: true, lockable: true }, { login: false }]) { const jb = { disabled: false }; assert.equal(boot({ camp: pop(), ...o }).P.preButton(jb), true); assert.equal(jb.textContent, '일반상품과 함께 신청하기'); }
});
test('마감 등으로 잠긴 단추의 글자는 덮지 않는다', () => {
  const jb = { disabled: true, textContent: '오늘 마감' };
  boot({ camp: pop(), login: true, lockable: true }).P.preButton(jb);
  assert.deepEqual(jb, { disabled: true, textContent: '오늘 마감' });
});
test('1번 제출 전에 2번 공고를 열면 1번으로 보낸다 · 다른 거절은 건드리지 않는다', () => {
  const { P, calls } = boot();
  assert.equal(P.locked({ reason: 'pair_locked', normalId: 'n 1' }), true);
  assert.deepEqual(calls.reload, [['replace', 'campaign.html?id=n%201']]);
  for (const j of [{ reason: 'expired' }, { reason: 'pair_locked' }, null]) assert.equal(P.locked(j), false);
});
test('짝이 아닌 참여는 취소·만료·다시 참여 문구를 바꾸지 않는다', () => {
  const { P, el } = boot();
  P.see({ ok: true }); assert.equal(P.cancelText(), ''); assert.equal(P.cancelled({ phone8: '1' }), false);
  P.expired(); assert.equal(el('expiredWhy').textContent, ''); assert.equal(P.rejoin(), false);
});
test('취소 문구 — 1번 전에는 둘 다, 1번 뒤에는 인기만', () => {
  const { P } = boot();
  P.see(PAIR('normal', 'normal')); assert.match(P.cancelText(), /두 상품 참여를 모두 취소할까요/);
  P.see(PAIR('popular', 'popular', 'submitted')); assert.match(P.cancelText(), /올리브오일 참여만 취소할까요/); assert.match(P.cancelText(), /섬유탈취제 참여는 그대로 확정/);
});
test('만료 — 1번을 못 냈으면 둘 다, 냈으면 인기 자리만 취소됐다고 말한다', () => {
  const a = boot({ campId: 'nor' }); a.store.camp_holds_pop = JSON.stringify({ 1: {} });
  a.P.see(PAIR('normal', 'both_ended', 'expired', 'expired'), '1'); a.P.expired();
  assert.match(a.el('expiredWhy').textContent, /두 상품 참여가 모두 취소/); assert.equal(a.store.camp_holds_pop, undefined);
  a.P.rejoin(); assert.deepEqual(a.calls.reload, [['href', 'campaign.html?id=pop']]);
  const b = boot(); b.P.see(PAIR('popular', 'popular_ended', 'submitted', 'expired'), '1'); b.P.expired();
  assert.match(b.el('expiredWhy').textContent, /올리브오일 자리만 취소.*섬유탈취제 참여는 그대로 확정/);
});
test('인기 공고가 이미 마감이면 만료 뒤 다시 참여하라고 하지 않는다', () => {
  const { P, el } = boot({ can: false }); P.see(PAIR('popular', 'popular_ended', 'submitted', 'expired'), '1'); P.expired();
  assert.equal(P.rejoin(), false); assert.match(el('expiredWhy').textContent, /올리브오일 자리만 취소/); assert.equal(el('expiredLead').textContent, '');
});
test('취소 뒤 두 공고의 자리 기억을 모두 지우고 인기 공고로 간다', () => {
  const { P, store, calls } = boot({ campId: 'nor' }); store.camp_holds_pop = '{"1":{}}'; store.camp_holds_nor = '{"1":{},"2":{}}'; store.camp_pair_nor = '{}';
  P.see(PAIR('normal', 'normal'), '1'); assert.equal(P.cancelled({ phone8: '1' }), true);
  assert.deepEqual(store, { camp_holds_nor: '{"2":{}}' }); assert.deepEqual(calls.reload, [['href', 'campaign.html?id=pop']]);
});
test('글자 도우미 — 이름 줄이기·조사·금액 모름', () => {
  const t = boot().P._t;
  assert.equal(t.short('올리브오일 500ml 2병'), '올리브오일'); assert.equal(t.short('3M 테이프'), '3M 테이프'); assert.equal(t.short('500ml'), '500ml'); assert.ok(t.short('가'.repeat(40)).length <= 16);
  assert.equal(t.josa('오일', '을', '를'), '오일을'); assert.equal(t.josa('향수', '을', '를'), '향수를'); assert.equal(t.josa('ABC', '을', '를'), 'ABC을(를)');
  assert.equal(t.amountOf({ options: [], amount: null }), null); assert.equal(t.amountOf({ options: [{ key: 'a', amount: 0 }] }, 'a'), null); assert.equal(t.rangeText({ options: [], amount: null }), '');
});
test('공고 화면 연결 — 파일이 없어도(옛 캐시) 멈추지 않게 모든 호출이 있는지 확인하고 부른다', () => {
  const lines = HTML.split('\n').filter(l => /CampPair\./.test(l));
  assert.ok(lines.length >= 15, '연결 줄 ' + lines.length);
  for (const l of lines) assert.match(l, /typeof CampPair !== 'undefined'/, l.trim().slice(0, 120));
  assert.match(HTML, /js\/campaign-pair\.js\?v=/); assert.match(HTML, /css\/campaign-pair\.css\?v=/);
});
