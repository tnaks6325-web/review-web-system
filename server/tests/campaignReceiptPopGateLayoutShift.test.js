'use strict';
// 공고 화면(campaign.html) 두 곳의 덜컹 밀림(CLS) 방지 — ① 영수증 카드(#receiptBody 의 사진 아래 칸 · 운영 0.18~0.28) ② 인기 참여조건 시트(#popGate>.sheet · 운영 0.364 × 15건/7일).
//   ① 사진 상자는 「불러오는 중…」 한 줄이었다가 사진(최대 360px)이 오면 커져 아래 칸 전부(영수증 안내·리뷰 링크 칸·참여 취소)를 민다
//      → 사진이 그려질 때까지(최대 2.5초) 사진 상자 아래 칸만 자리 그대로(visibility) 가렸다 보인다.
//   ② 시트를 먼저 열고 본문을 「불러오는 중…」 한 줄로 두었다가 목록 응답 뒤 표로 바꿔 아래 고정 시트가 위로 자란다
//      → 시트 자신만 목록 응답이 끝날 때까지(최대 2.5초) 가렸다 보인다(뒷배경은 곧바로).
// 진짜 js/layout-settle.js 와 campaign.html 에서 뽑은 함수를 vm 으로 실제 실행한다. 옛 코드로 돌리려면 CRPG_FRONTEND_DIR=<옛 frontend 사본>.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const FE_DIR = process.env.CRPG_FRONTEND_DIR || path.join(__dirname, '..', '..', 'frontend');
const FE = p => { try { return fs.readFileSync(path.join(FE_DIR, p), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
const CAMP = FE('campaign.html');
const SETTLE_SRC = FE('js/layout-settle.js');
let passed = 0, failed = 0;
const t = async (n, f) => { try { await f(); passed++; console.log('PASS ' + n); } catch (e) { failed++; console.log('FAIL ' + n + '\n     ' + String(e && e.message || e).split('\n')[0]); } };

function extractFn(src, name) {
  let i = src.indexOf('async function ' + name + '(');
  if (i < 0) i = src.indexOf('function ' + name + '(');
  assert.ok(i >= 0, name + ' 없음');
  const start = src.lastIndexOf('\n', i) + 1;
  const mm = /\)\s*\{/.exec(src.slice(i)); let depth = 0, j = i + mm.index + mm[0].length - 1;
  for (; j < src.length; j++) { if (src[j] === '{') depth++; else if (src[j] === '}' && --depth === 0) break; }
  return src.slice(start, j + 1);
}
function fakeTimers() {
  let now = 0, seq = 0; const q = new Map();
  return {
    setTimeout: (fn, ms) => { const id = ++seq; q.set(id, { at: now + (ms || 0), fn }); return id; },
    clearTimeout: id => { q.delete(id); },
    advance: async ms => {
      const end = now + ms;
      for (;;) {
        const due = [...q.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        q.delete(due[0]); now = due[1].at; due[1].fn();
        for (let k = 0; k < 20; k++) await Promise.resolve();
      }
      now = end;
      for (let k = 0; k < 20; k++) await Promise.resolve();
    },
  };
}
const flush = async () => { for (let k = 0; k < 30; k++) await Promise.resolve(); };
// 가림 대상 칸 — 클래스만 만질 수 있다(style 을 건드리면 던진다 = 「자리·높이를 바꾸지 않는다」)
function strictEl(name) {
  const cls = new Set();
  return { name, classList: { add: c => cls.add(c), remove: c => cls.delete(c), contains: c => cls.has(c) }, _cls: cls,
    get style() { throw new Error(name + ' style 을 건드렸다 — 가림은 클래스(visibility) 하나여야 한다'); } };
}
function deferred() { let res, rej; const p = new Promise((a, b) => { res = a; rej = b; }); return { p, res, rej }; }
function makeCtx(tm, noHelper) {
  const win = {}; const doc = { head: { appendChild() {} }, createElement: () => ({ setAttribute() {} }), getElementById: () => null };
  const ctx = { window: win, document: doc, setTimeout: tm.setTimeout, clearTimeout: tm.clearTimeout, Promise, console, URL: { createObjectURL: () => 'blob:fake', revokeObjectURL() {} } };
  win.document = doc; vm.createContext(ctx);
  if (!noHelper) vm.runInContext(SETTLE_SRC, ctx);
  return ctx;
}

// ═══ ① 영수증 사진 ═══
function rcWorld(o) {
  o = o || {}; const tm = fakeTimers(); const ctx = makeCtx(tm, o.noHelper);
  const sib1 = strictEl('rc-acts'), sib2 = strictEl('qna-steps'), sib3 = strictEl('lkMount');
  sib1.nextElementSibling = sib2; sib2.nextElementSibling = sib3; sib3.nextElementSibling = null;
  const above = strictEl('내 영수증 제목');
  const img = { complete: false, L: { load: [], error: [] }, addEventListener(e, f) { this.L[e].push(f); }, removeEventListener(e, f) { this.L[e] = this.L[e].filter(x => x !== f); }, fire(e) { this.L[e].slice().forEach(f => f()); } };
  let html = '';
  const box = { nextElementSibling: sib1, get innerHTML() { return html; }, set innerHTML(v) { html = v; }, querySelector: s => (s === 'img' && /<img/.test(html) ? img : null) };
  const extra = { addSubBtn: strictEl('addSubBtn'), joinedCancelBtn: strictEl('joinedCancelBtn'), joinedFootNote: strictEl('joinedFootNote') };
  const els = Object.assign({ rcImgBox: box }, extra);
  const reqs = []; const fetches = [];
  Object.assign(ctx, { PREVIEW: !!o.preview, CAMP_ID: 'c', _detail: { application: { id: 1 } }, API_BASE_URL: 'https://api.invalid', _getAuthHeaders: () => ({}),
    getHold: () => ({ holdToken: 'h', phone8: '00000000' }), getSession: () => ({ phone8: '00000000' }),
    $: id => els[id] || null,
    _campFetch: (...a) => { reqs.push(a[0]); const d = deferred(); fetches.push(d); return d.p; } });
  const srcs = ['_imgSettled', '_holdBelowRcImage', '_rcLoadImage'].map(n => { try { return extractFn(CAMP, n); } catch (e) { return null; } });
  const missing = ['_imgSettled', '_holdBelowRcImage', '_rcLoadImage'].filter((n, i) => !srcs[i]);
  vm.runInContext('let _rcImgSeq = 0, _rcImgUrl = "";\n' + srcs.filter(Boolean).join('\n'), ctx);
  const belowAll = [sib1, sib2, sib3, extra.addSubBtn, extra.joinedCancelBtn, extra.joinedFootNote];
  return { ctx, tm, box, img, above, belowAll, reqs, fetches, missing, src: srcs.join('\n'), get html() { return html; },
    load: () => vm.runInContext('_rcLoadImage()', ctx), held: () => belowAll.map(e => e._cls.has('rh-hold')) };
}
const blobOk = { ok: true, status: 200, blob: {} };

// ═══ ② 인기 참여조건 시트 ═══
function pgWorld(o) {
  o = o || {}; const tm = fakeTimers(); const ctx = makeCtx(tm, o.noHelper);
  const sheet = strictEl('popGate sheet'), looseEl = () => ({ textContent: '', innerHTML: '', style: {} });
  const ovl = strictEl('popGate overlay'); ovl.querySelector = s => (s === '.sheet' ? sheet : null);
  const els = { popGate: ovl, popGateBody: looseEl(), popGateCount: looseEl(), popGateSubs: looseEl() };
  const fetches = [], opened = [];
  Object.assign(ctx, { $: id => els[id] || null, _sheetOpen: id => opened.push(id), _popCredit: null, API_BASE_URL: 'https://api.invalid', CAMP_ID: 'me',
    acctChoiceEnabled: () => false, _popSubCredits: null, _popSubsWithCredit: () => [], _popEsc: x => x, _escAttr: x => String(x), _bfbAlphaFor: () => '',
    _campServerErr: s => new Error('서버 ' + s), _campErrText: e => String(e && e.message || e),
    CampCards: { _fmtHM: () => '09:00' }, _campFetch: (...a) => { const d = deferred(); fetches.push(d); return d.p; } });
  ctx.window.CampCards = ctx.CampCards;
  let srcs; try { srcs = ['_holdPopGate', 'openPopGate'].map(n => { try { return extractFn(CAMP, n); } catch (e) { return null; } }); } catch (e) { srcs = [null, null]; }
  const missing = ['_holdPopGate', 'openPopGate'].filter((n, i) => !srcs[i]);
  // 옛 코드에는 _holdPopGate 가 없다 — openPopGate 만 올린다
  vm.runInContext(srcs.filter(Boolean).join('\n'), ctx);
  return { ctx, tm, sheet, ovl, els, fetches, opened, missing, src: srcs.join('\n'), open: () => vm.runInContext('openPopGate()', ctx) };
}
const listOk = { ok: true, status: 200, bad: false, j: { data: [{ id: 'a', title: '일반', participation_mode: true, state: 'open', is_popular: false }] } };

(async () => {
  // ─── ① 영수증 ───
  await t('① 배선: _holdBelowRcImage 가 있고 _rcLoadImage 가 그것을 부른다 · 부르는 곳(renderReceiptCard)은 그대로', () => {
    const w = rcWorld(); assert.deepStrictEqual(w.missing, [], '함수 없음: ' + w.missing);
    assert.ok(/_holdBelowRcImage\(_rcP\)/.test(w.src), '_rcLoadImage 가 가림을 건다');
    assert.ok(/if\(joined\) _rcLoadImage\(\);/.test(CAMP), 'renderReceiptCard 는 종전 그대로 사진을 부른다');
  });
  await t('② 사진을 기다리는 동안: 사진 상자 아래 칸 6곳(형제 3 + 추가참여·참여 취소·안내문)만 가림 — 위 칸·사진 상자는 가리지 않음', async () => {
    const w = rcWorld(); assert.deepStrictEqual(w.missing, []);
    w.load(); await flush();
    assert.deepStrictEqual(w.held(), [true, true, true, true, true, true]);
    assert.ok(!w.above._cls.has('rh-hold'), '위 칸은 가리지 않는다');
    assert.ok(!('rh-hold' in w.box) && !(w.box._cls && w.box._cls.has('rh-hold')), '사진 상자도 가리지 않는다');
  });
  await t('③ 사진이 도착해도 그려져 높이가 정해질 때(load)까지는 가림 유지 → load 뒤 풀림', async () => {
    const w = rcWorld(); assert.deepStrictEqual(w.missing, []);
    w.load(); await flush();
    w.fetches[0].res(blobOk); await flush();
    assert.ok(/<img/.test(w.html), '사진이 그려졌다');
    assert.deepStrictEqual(w.held(), [true, true, true, true, true, true], '응답만 오고 사진이 아직 안 그려졌으면 유지');
    w.img.fire('load'); await flush();
    assert.deepStrictEqual(w.held(), [false, false, false, false, false, false]);
  });
  await t('④ 사진 요청이 실패해도 풀린다(안내 문구로 바뀐 뒤) · 요청은 한 번뿐', async () => {
    const w = rcWorld(); assert.deepStrictEqual(w.missing, []);
    w.load(); await flush(); w.fetches[0].rej(new Error('net')); await flush();
    assert.ok(/불러오지 못했어요/.test(w.html));
    assert.deepStrictEqual(w.held(), [false, false, false, false, false, false]);
    assert.strictEqual(w.reqs.length, 1);
  });
  await t('⑤ 사진이 영영 안 와도 2.5초에 풀린다(제한) · 2.4초엔 아직', async () => {
    const w = rcWorld(); assert.deepStrictEqual(w.missing, []);
    w.load(); await flush();
    await w.tm.advance(2400); assert.ok(w.held().every(Boolean));
    await w.tm.advance(200); assert.ok(w.held().every(x => !x));
  });
  await t('⑥ 사진 오류(load 대신 error · 다시 받기 시작 안 함)도 끝으로 센다', async () => {
    const w = rcWorld(); assert.deepStrictEqual(w.missing, []);
    w.load(); await flush(); w.fetches[0].res(blobOk); await flush();
    w.img.complete = true; w.img.fire('error'); await w.tm.advance(1);
    assert.ok(w.held().every(x => !x));
  });
  await t('⑦ 카드가 연달아 다시 그려져 요청이 두 번 → 앞 요청이 먼저 끝나도 뒤 요청이 끝날 때까지 가림 유지(칸마다 가림 횟수)', async () => {
    const w = rcWorld(); assert.deepStrictEqual(w.missing, []);
    w.load(); w.load(); await flush();
    w.fetches[0].res(blobOk); await flush();   // 앞 요청 응답 — 이미 새 요청이 있어 그리지 않고 끝남
    assert.ok(w.held().every(Boolean), '뒤 요청이 남아 있으면 계속 가림');
    w.fetches[1].res(blobOk); await flush(); w.img.fire('load'); await flush();
    assert.ok(w.held().every(x => !x));
  });
  await t('⑧ 미리보기(관리자): 요청도 가림도 없다 · 도우미 없음(옛 캐시): 가림 0 · 사진은 그대로 그려진다', async () => {
    const p = rcWorld({ preview: true }); assert.deepStrictEqual(p.missing, []);
    await p.load(); assert.strictEqual(p.reqs.length, 0); assert.ok(p.held().every(x => !x));
    const n = rcWorld({ noHelper: true }); assert.deepStrictEqual(n.missing, []);
    n.load(); await flush(); n.fetches[0].res(blobOk); await flush(); n.img.fire('load'); await flush();
    assert.ok(/<img/.test(n.html)); assert.ok(n.held().every(x => !x));
  });
  await t('⑨ 요청 0 추가 — _rcLoadImage·_holdBelowRcImage 안의 요청 호출은 사진 요청 1곳뿐 · style 접근 0', () => {
    const w = rcWorld(); assert.deepStrictEqual(w.missing, []);
    const s = w.src; const n = (s.match(/_campFetch\(|\bfetch\(|XMLHttpRequest|sendBeacon/g) || []).length;
    assert.strictEqual(n, 1, '요청 호출 수');
    assert.ok(!/\.style\b/.test(extractFn(CAMP, '_holdBelowRcImage')), '가림 함수가 style 을 만지지 않는다');
  });
  // ─── ② 인기 시트 ───
  await t('⑩ 시트를 열면 시트 자신만 가림(뒷배경 overlay 는 안 가림) · 열기(_sheetOpen) 뒤에 건다', async () => {
    const w = pgWorld(); assert.deepStrictEqual(w.missing, []);
    w.open(); await flush();
    assert.deepStrictEqual(w.opened, ['popGate']);
    assert.ok(w.sheet._cls.has('rh-hold') && !w.ovl._cls.has('rh-hold'));
  });
  await t('⑪ 목록 응답이 오면 표를 그린 뒤 풀림 · 요청은 한 번', async () => {
    const w = pgWorld(); assert.deepStrictEqual(w.missing, []);
    w.open(); await flush(); assert.strictEqual(w.fetches.length, 1);
    w.fetches[0].res(listOk); await flush();
    assert.ok(/<table/.test(w.els.popGateBody.innerHTML)); assert.ok(!w.sheet._cls.has('rh-hold'));
  });
  await t('⑫ 일반 모집이 없어도(빈 목록 return) · 실패해도 풀린다', async () => {
    const a = pgWorld(); assert.deepStrictEqual(a.missing, []);
    a.open(); await flush(); a.fetches[0].res({ ok: true, status: 200, bad: false, j: { data: [] } }); await flush();
    assert.ok(/일반 모집이 없어요/.test(a.els.popGateBody.innerHTML)); assert.ok(!a.sheet._cls.has('rh-hold'));
    const b = pgWorld(); b.open(); await flush(); b.fetches[0].rej(new Error('net')); await flush();
    assert.ok(/불러오지 못했어요/.test(b.els.popGateBody.innerHTML)); assert.ok(!b.sheet._cls.has('rh-hold'));
  });
  await t('⑬ 목록이 영영 안 와도 2.5초에 풀린다', async () => {
    const w = pgWorld(); assert.deepStrictEqual(w.missing, []);
    w.open(); await flush(); await w.tm.advance(2400); assert.ok(w.sheet._cls.has('rh-hold'));
    await w.tm.advance(200); assert.ok(!w.sheet._cls.has('rh-hold'));
  });
  await t('⑭ 닫았다 다시 열어도(요청 2번) 앞 요청이 먼저 끝나도 뒤 요청이 끝날 때까지 가림 유지', async () => {
    const w = pgWorld(); assert.deepStrictEqual(w.missing, []);
    w.open(); w.open(); await flush();
    w.fetches[0].res(listOk); await flush(); assert.ok(w.sheet._cls.has('rh-hold'));
    w.fetches[1].res(listOk); await flush(); assert.ok(!w.sheet._cls.has('rh-hold'));
  });
  await t('⑮ 도우미 없음(옛 캐시): 가림 0 · 표는 그대로 그려진다 · hidePopGate 는 그대로', async () => {
    const w = pgWorld({ noHelper: true }); assert.deepStrictEqual(w.missing, []);
    w.open(); await flush(); w.fetches[0].res(listOk); await flush();
    assert.ok(/<table/.test(w.els.popGateBody.innerHTML)); assert.ok(!w.sheet._cls.has('rh-hold'));
    assert.ok(/function hidePopGate\(\)\{ _sheetClose\('popGate'\); \}/.test(CAMP));
  });
  await t('⑯ 시트 칸 CSS 에 animation 이 없다 — rh-hold 안전장치(3초)가 죽지 않는다', () => {
    const m = /\.sheet\{[^}]*\}/.exec(CAMP); assert.ok(m, '.sheet 규칙');
    assert.ok(!/animation/.test(m[0]), '.sheet 에 animation 이 생기면 :not(.rh-hold) 로 감싸야 한다(결정 504)');
  });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
