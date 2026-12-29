'use strict';
/** 결정 551 — 게시할 때 쿠팡 가격 확인 창(화면). 실제 파일을 vm 에서 실행한다(정적 문자열 검사 아님). */
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert');
const FE = path.join(__dirname, '..', '..', 'frontend');
const SRC = fs.readFileSync(path.join(FE, 'js/publish-price-check.js'), 'utf8');
const IR = fs.readFileSync(path.join(FE, 'js/index-recruit.js'), 'utf8');
const WD = fs.readFileSync(path.join(FE, 'workdesk.html'), 'utf8');
const tick = async () => { for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r)); };
const fn = (src, name) => { const a = src.indexOf('async function ' + name + '('); assert.ok(a >= 0, name); return src.slice(a, src.indexOf('\n}\n', a) + 2); };

function world(replies) {
  const calls = [], els = {}, opened = [];
  const mk = () => { const h = {}; return { h, style: {}, innerHTML: '', addEventListener: (t, f) => { h[t] = f; }, querySelector: () => null, remove() { delete els[this.id]; }, focus() {} }; };
  const document = { createElement: mk, getElementById: id => els[id] || null, head: { appendChild: e => { els[e.id] = e; } }, body: { appendChild: e => { els[e.id] = e; } } };
  const window = {};
  const ctx = vm.createContext({ window, document, setTimeout, clearTimeout, AbortController, console,
    _campApi: p => '/api/trackb/campaigns' + p, _getAuthHeaders: () => ({ Authorization: 'Bearer x' }), openRecruitModal: id => opened.push(id),
    fetch: async (url, o) => { calls.push([o.method, url, o.body ? JSON.parse(o.body) : null]); const r = replies.shift(); if (r instanceof Error) throw r; return { json: async () => { if (r === 'html') throw new Error('not json'); return r; } }; } });
  vm.runInContext(SRC, ctx);
  const ov = () => els.ppcOv;
  return { P: window.PublishPriceCheck, ctx, calls, opened, html: () => (ov() ? ov().innerHTML : ''),
    click: async a => { ov().h.click({ target: { closest: () => ({ disabled: false, getAttribute: () => a }) } }); await tick(); },
    type: v => { const t = { id: 'ppcIn', value: v }; ov().h.input({ target: t }); return t.value; } };
}
const item = (o) => Object.assign({ optKey: '', label: '', url: 'https://www.coupang.com/vp/products/1', currentAmount: 18620, editable: true, recent: { amount: 20900, people: 9, date: '12/29' } }, o);
const need = (items, o) => Object.assign({ ok: true, needed: true, why: '', title: '바디워시', thumbnailUrl: '', linked: true, items }, o);
const tests = []; const t = (n, f) => tests.push([n, f]);

t('묻지 않는 공고(쿠팡 아님·오늘 확인함)는 창 없이 게시', async () => {
  for (const why of ['not_coupang', 'checked_today', 'disabled']) { const w = world([{ ok: true, needed: false, why, items: [] }]); assert.deepStrictEqual({ ...(await w.P.beforePublish('c')) }, { go: true, note: '' }); assert.strictEqual(w.html(), ''); }
});
t('★ 조회 실패·옛 서버 = 게시를 막지 않고 「따로 확인」 표시', async () => {
  for (const r of [new Error('net'), 'html', { ok: false, error: 'x' }, { error: 'not found' }]) { const w = world([r]); assert.deepStrictEqual({ ...(await w.P.beforePublish('c')) }, { go: true, note: 'unchecked' }); }
});
t('가격 같음 = 본 금액을 기록하고 게시 · 취소 = 게시 안 함', async () => {
  let w = world([need([item()]), { ok: true }]), p = w.P.beforePublish('c'); await tick();
  assert.match(w.html(), /18,620원[\s\S]*20,900원[\s\S]*2,280원 비쌌어요/); await w.click('same');
  assert.strictEqual((await p).go, true); assert.deepStrictEqual(w.calls[1][2], { action: 'same', seen: [{ optKey: '', amount: 18620 }] });
  w = world([need([item()])]); p = w.P.beforePublish('c'); await tick(); await w.click('x'); assert.strictEqual((await p).go, false); assert.strictEqual(w.calls.length, 1);
});
t('금액 고치기 — 빈칸·같은 금액은 보내지 않고, 고친 금액은 본 금액과 함께 보낸다', async () => {
  const w = world([need([item()]), { ok: true, newAmount: 20900 }]), p = w.P.beforePublish('c'); await tick(); await w.click('edit');
  await w.click('fix'); assert.match(w.html(), /숫자로 적어/); w.type('18620'); await w.click('fix'); assert.match(w.html(), /공고 금액과 같아요/); assert.strictEqual(w.calls.length, 1);
  assert.strictEqual(w.type('20900원'), '20,900'); await w.click('fix');
  assert.deepStrictEqual({ ...(await p) }, { go: true, note: '20,900원' }); assert.deepStrictEqual(w.calls[1][2], { action: 'edit', optKey: '', amount: 20900, seenAmount: 18620 });
});
t('★ 금액 고치기가 실패하면 게시하지 않고 창 안에 이유를 남긴다', async () => {
  const w = world([need([item()]), { ok: false, error: '리뷰오더와 서로 달라요' }]); let done = false; w.P.beforePublish('c').then(() => { done = true; }); await tick();
  await w.click('edit'); w.type('20900'); await w.click('fix'); assert.match(w.html(), /리뷰오더와 서로 달라요/); assert.strictEqual(done, false);
});
t('★ 그사이 금액이 바뀌면 새 금액으로 다시 묻는다', async () => {
  const w = world([need([item()]), { ok: false, code: 'amount_changed', error: '그사이 바뀜' }, need([item({ currentAmount: 19500 })]), { ok: true }]), p = w.P.beforePublish('c'); await tick();
  await w.click('same'); assert.match(w.html(), /19,500원/); assert.match(w.html(), /그사이 바뀜/); await w.click('same'); assert.strictEqual((await p).go, true); assert.strictEqual(w.calls[3][2].seen[0].amount, 19500);
});
t('상품이 여럿이거나 여기서 못 고치는 금액 = 모집공고 수정 창으로', async () => {
  for (const items of [[item({ optKey: 'A' }), item({ optKey: 'B' })], [item({ editable: false })]]) { const w = world([need(items)]), p = w.P.beforePublish('c'); await tick(); await w.click('edit'); assert.strictEqual((await p).go, false); assert.deepStrictEqual(w.opened, ['c']); }
});
t('두 번 눌러도 창·조회 하나', async () => { const w = world([need([item()])]); w.P.beforePublish('c'); assert.strictEqual((await w.P.beforePublish('c')).go, false); await tick(); assert.strictEqual(w.calls.length, 1); });
t('서버 글자는 이스케이프 · 주소는 http(s)만', async () => {
  const w = world([need([item({ url: 'javascript:alert(1)' })], { title: '<img src=x onerror=1>' })]); w.P.beforePublish('c'); await tick(); assert.ok(!/<img src=x/.test(w.html())); assert.ok(!/javascript:/.test(w.html()));
});

const pay = (o) => Object.assign({ status: 'active', participation_mode: true, channel: '쿠팡', title: '바디워시', landing_url: '', options: [], work_detail: { productLines: '바디워시 - 결제금액 18,620원' } }, o);
t('공고 창 저장 — 게시로 바뀔 때만 묻는다', async () => {
  for (const [p, was] of [[pay({ status: 'draft' }), false], [pay(), true], [pay({ channel: '네이버' }), false], [pay({ channel: '네이버+쿠팡' }), false], [pay({ participation_mode: false }), false], [pay({ work_detail: {} }), false]]) {
    const w = world([need([item()])]); assert.strictEqual((await w.P.beforeSave('c', p, was)).go, true); assert.strictEqual(w.html(), '');
  }
  const w = world([{ ok: true, needed: false, why: 'checked_today', items: [item()] }]); assert.strictEqual((await w.P.beforeSave('c', pay(), false)).go, true); assert.strictEqual(w.html(), '');
});
t('★ 공고 창 저장 — 창에 적힌 금액으로 묻고, 저장이 끝난 뒤에만 기록한다', async () => {
  const w = world([need([item({ currentAmount: 1 })]), { ok: true }]), p = w.P.beforeSave('c', pay(), false); await tick();
  assert.match(w.html(), /18,620원[\s\S]*20,900원/); assert.match(w.html(), /쿠팡에서 보기/, '창에 주소가 없으면 서버가 아는 주소'); await w.click('same');
  const r = await p; assert.strictEqual(r.go, true); assert.strictEqual(w.calls.length, 1, '저장 전 기록 0'); r.record('c'); await tick(); assert.deepStrictEqual(w.calls[1][2].seen, [{ optKey: '', amount: 18620 }]);
});
t('공고 창 저장 — 가격이 달라요 = 저장 멈춤(금액 칸으로) · 새 공고는 서버 조회 없이도 묻는다', async () => {
  const w = world([]), p = w.P.beforeSave('', pay({ options: [{ optKey: 'A', productName: '크림', payAmount: 9900, status: 'active' }, { optKey: 'B', payAmount: 5000, status: 'closed' }] }), false); await tick();
  assert.match(w.html(), /9,900원/); assert.ok(!/5,000원/.test(w.html())); assert.strictEqual(w.calls.length, 0); await w.click('edit'); const r = await p; assert.strictEqual(r.go, false); assert.strictEqual(r.fix, true);
});

function toggle(pc, status) {
  const sent = [], toasts = []; let reload = 0;
  const ctx = vm.createContext({ window: { PublishPriceCheck: pc }, _campApi: p => p, _getAuthHeaders: () => ({}), _irFail: (p, e) => p + ' — ' + e.message, showToast: m => toasts.push(m), loadRecruitList: () => { reload++; }, console,
    fetch: async (u, o) => { sent.push(JSON.parse(o.body).status); return status; } });
  vm.runInContext(fn(IR, 'toggleRecruitPublish'), ctx); return { run: (on, el) => ctx.toggleRecruitPublish('c', on, el || null), sent, toasts, reload: () => reload };
}
const OK = { ok: true, json: async () => ({ ok: true }) };
t('카드 스위치 — 취소면 상태를 보내지 않는다 · 끌 때는 묻지 않는다', async () => {
  let asked = 0; const a = toggle({ beforePublish: async () => { asked++; return { go: false, note: '' }; } }, OK); await a.run(true); assert.deepStrictEqual(a.sent, []); await a.run(false); assert.deepStrictEqual(a.sent, ['draft']); assert.strictEqual(asked, 1);
});
t('★ 카드 스위치 — 가격 조회를 기다리는 동안 스위치를 잠근다(켜자마자 끄면 뒤늦게 다시 켜지지 않게) · 취소하면 풀린다', async () => {
  let answer; const a = toggle({ beforePublish: () => new Promise(r => { answer = r; }) }, OK), el = { checked: true, disabled: false };
  const first = a.run(true, el); assert.strictEqual(el.disabled, true); await a.run(false, el); assert.deepStrictEqual(a.sent, [], '기다리는 동안 누른 것은 보내지 않는다');
  answer({ go: true, note: '' }); await first; assert.deepStrictEqual(a.sent, ['active']);
  const b = toggle({ beforePublish: async () => ({ go: false, note: '' }) }, OK), e2 = { checked: true, disabled: false }; await b.run(true, e2);
  assert.deepStrictEqual([e2.checked, e2.disabled], [false, false]); await b.run(false, e2); assert.deepStrictEqual(b.sent, ['draft'], '취소 뒤에는 다시 누를 수 있다');
});
t('카드 스위치 — 안내 문구(고침·확인 못 함·모듈 없음)', async () => {
  for (const [pc, re] of [[{ beforePublish: async () => ({ go: true, note: '20,900원' }) }, /20,900원으로 고치고 게시/], [{ beforePublish: async () => ({ go: true, note: 'unchecked' }) }, /따로 확인해 주세요/], [undefined, /^공고를 게시했습니다\.$/]]) { const a = toggle(pc, OK); await a.run(true); assert.deepStrictEqual(a.sent, ['active']); assert.match(a.toasts[0], re); }
});
t('★ 게시 실패(200 + error 포함)는 성공으로 말하지 않는다 · 금액만 고쳐졌으면 그렇게 말하고 목록을 다시 그린다', async () => {
  const a = toggle({ beforePublish: async () => ({ go: true, note: '20,900원' }) }, { ok: true, json: async () => ({ error: '일건수 없음' }) }); await a.run(true); assert.match(a.toasts[0], /고쳤지만 게시하지 못했습니다 — 일건수 없음/); assert.strictEqual(a.reload(), 1);
});
t('작업보드가 모듈을 index-recruit 보다 먼저 싣는다 · 저장 경로가 기록은 저장 뒤에 한다', async () => {
  const a = WD.indexOf('js/publish-price-check.js?v='), b = WD.indexOf('js/index-recruit.js?v='); assert.ok(a > 0 && b > a);
  const s = fn(IR, 'saveRecruitPostImpl'), ask = s.indexOf('PublishPriceCheck.beforeSave('), rec = s.indexOf('_priceCheck.record('), save = s.indexOf('const newCampId'); assert.ok(ask > 0 && save > ask && rec > save);
});

t('★ 휴대폰 키보드 — 창을 보이는 영역에 맞추고, 내려가면 원래 모양으로', async () => {
  const w = world([need([item()])]), box = { style: {} }, on = {}; w.ctx.window.innerHeight = 714;
  const vv = w.ctx.window.visualViewport = { height: 714, offsetTop: 0, addEventListener: (k, f) => { on[k] = f; } }; vm.runInContext(SRC, w.ctx);
  w.ctx.window.PublishPriceCheck.beforePublish('c'); await tick(); const ov = w.ctx.document.getElementById('ppcOv'); ov.querySelector = q => (q === '.wbl-dlg' ? box : null);
  vv.height = 410; vv.offsetTop = 180; on.scroll(); assert.deepStrictEqual([ov.style.top, ov.style.height, ov.style.bottom, box.style.maxHeight], ['180px', '410px', 'auto', '410px']);
  vv.height = 714; vv.offsetTop = 0; on.resize(); assert.deepStrictEqual([ov.style.top, ov.style.height, ov.style.bottom, box.style.maxHeight], ['', '', '', '']);
});

(async () => { let bad = 0; for (const [n, f] of tests) { try { await f(); console.log('  ok ' + n); } catch (e) { bad++; console.error('  NG ' + n + '\n' + e.stack); } } console.log(`publishPriceCheckFront: ${tests.length - bad}/${tests.length}`); process.exit(bad ? 1 : 0); })();
