'use strict';
// 리뷰어 홈 아래에서 올라오는 창 3종 덜컹 밀림(CLS) 방지 — 결정 503(안 A, 사용자 확정 2026-12-16).
//   · 참여상품 정보  #partInfoOvl > .re-edit-sheet  — 상품 정보 응답 + 가이드 사진이 늦게 와서 창이 위로 자란다(운영 모양 재현 0.60)
//   · 구매캡처 보기  #partInfoCaptureOvl > .re-edit-sheet — 캡처 사진(가로세로 정보 없음)이 늦게 와서 창이 위로 자란다(0.57)
//   · 구매캡처 창    dialog.rpc-sheet — 창을 먼저 열고 그 다음에 목록을 다시 불러와 채운다(0.44)
// 고침: 창 **자신**(뒷배경 아님)을 내용이 다 올 때까지만 가렸다(visibility 하나 · layout-settle.js 한 벌) 한꺼번에 보인다. 최대 2.5초 · 실패도 끝남.
// 이 파일은 그 장치를 실제로 실행해 확인한다(도우미는 진짜 js/layout-settle.js · 구매캡처 창은 진짜 reviewer-purchase-capture.js 를 vm 으로 돌린다).
// 옛 코드로 돌려 보려면 SLS_FRONTEND_DIR=<옛 frontend 사본>.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const FE_DIR = process.env.SLS_FRONTEND_DIR || path.join(__dirname, '..', '..', 'frontend');
const FE = p => { try { return fs.readFileSync(path.join(FE_DIR, p), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
const HOME = FE('index.html');
const SETTLE_SRC = FE('js/layout-settle.js');
const RPC_SRC = FE('js/reviewer-purchase-capture.js');
const RPC_CSS = FE('css/reviewer-purchase-capture.css');
let passed = 0, failed = 0, skipped = 0;
const t = async (n, f) => { try { await f(); passed++; console.log('PASS ' + n); } catch (e) { failed++; console.log('FAIL ' + n + '\n     ' + String(e && e.message || e).split('\n')[0].slice(0, 240)); } };

function extractFn(src, name) {
  const i = src.search(new RegExp('(?:async\\s+)?function\\s+' + name.replace(/\$/g, '\\$') + '\\('));
  assert.ok(i >= 0, name + ' 없음');
  const start = src.lastIndexOf('\n', i) + 1;
  const mm = /\)\s*\{/.exec(src.slice(i)); let depth = 0, j = i + mm.index + mm[0].length - 1;
  for (; j < src.length; j++) { if (src[j] === '{') depth++; else if (src[j] === '}' && --depth === 0) break; }
  return src.slice(start, j + 1);
}
const has = (src, name) => new RegExp('function\\s+' + name + '\\(').test(src);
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
const flush = async () => { for (let k = 0; k < 60; k++) await Promise.resolve(); };
function deferred() { let resolve, reject; const p = new Promise((a, b) => { resolve = a; reject = b; }); return { p, resolve, reject }; }
function loadSettle(tm) {
  const doc = { head: { appendChild() {} }, createElement: () => ({ setAttribute() {} }), getElementById: () => null };
  const win = { document: doc };
  const ctx = { window: win, document: doc, setTimeout: tm.setTimeout, clearTimeout: tm.clearTimeout, Promise, console };
  vm.createContext(ctx); vm.runInContext(SETTLE_SRC, ctx);
  return win.RhSettle;
}
// 칸 하나 — 클래스·style 쓰기를 센다(가림은 클래스 하나여야 한다: 자리·display 0 변경)
function fakeNode(id) {
  const cls = new Set(); const styleWrites = [];
  const style = new Proxy({}, { set(o, k, v) { styleWrites.push([k, v]); o[k] = v; return true; }, get(o, k) { return o[k] === undefined ? '' : o[k]; } });
  return { id, dataset: {}, style, styleWrites, _cls: cls, isConnected: true,
    classList: { add: c => cls.add(c), remove: c => cls.delete(c), contains: c => cls.has(c) } };
}
function fakeImg() {
  const ls = {};
  const im = { complete: false, closest: () => null,
    addEventListener: (ev, f) => { (ls[ev] = ls[ev] || []).push(f); },
    removeEventListener: (ev, f) => { ls[ev] = (ls[ev] || []).filter(x => x !== f); },
    fire(ev) { im.complete = true; (ls[ev] || []).slice().forEach(f => f()); } };
  return im;
}
const visible = el => !el._cls.has('rh-hold');   // 사람 눈에 보이는가(창이 열려 있다는 전제) = 가림(rh-hold)이 없다

// ═══ 참여상품 정보 창 rig — 진짜 openPartInfoSheet · _partInfoLoadBrief · closePartInfo + 진짜 layout-settle.js ═══
function partRig(opts) {
  opts = opts || {};
  const tm = fakeTimers(); const RhSettle = opts.noSettle ? undefined : loadSettle(tm);
  const ovl = fakeNode('partInfoOvl'), sheet = fakeNode('partInfoSheet'), capOvl = fakeNode('partInfoCaptureOvl');
  ovl.firstElementChild = sheet; ovl.querySelector = sel => (/re-edit-sheet/.test(sel) ? sheet : null);
  const els = { partInfoOvl: ovl, partInfoCaptureOvl: capOvl };
  const body = fakeNode('partInfoBody');
  Object.defineProperty(body, 'innerHTML', { set() {   // 본문을 새로 쓰면 「불러오는 중」 칸(#partInfoDetail)이 새로 생긴다
    const d = fakeNode('partInfoDetail'); d.imgs = [];
    Object.defineProperty(d, 'innerHTML', { set(h) { d.imgs = []; const n = (String(h).match(/<img/g) || []).length; for (let i = 0; i < n; i++) d.imgs.push(opts.imgDone ? Object.assign(fakeImg(), { complete: true }) : fakeImg()); d._html = h; }, get() { return d._html || ''; } });
    d.querySelectorAll = sel => (/pi-guide-imgs/.test(sel) ? d.imgs : []);
    els.partInfoDetail = d; }, get() { return ''; } });
  els.partInfoBody = body; els.partInfoBtns = fakeNode('partInfoBtns');
  const log = [], back = {}, pending = [];
  const ctx = {
    console, Promise, URLSearchParams, AbortController, setTimeout: tm.setTimeout, clearTimeout: tm.clearTimeout,
    window: { RhSettle, RhSheetBack: { opened: (id, fn) => { back[id] = fn; }, closed: id => { delete back[id]; } } },
    API_BASE_URL: 'http://x',
    document: { getElementById: id => els[id] || null, body: { style: {} } },
    escHtml: s => String(s == null ? '' : s),
    getSavedUser: () => ({ phone8: '00000000', reviewerToken: 'tok' }), _reviewerTokenFresh: () => true, _refreshReviewerHomeSession: async u => u,
    fetch: url => { log.push(String(url)); const d = deferred(); pending.push(d); return d.p; },
    _hasPendingCashReceipt: () => false, _partInfoLabel: it => String(it.productName || 'x'), _taskLabel: () => 't', _reEditRegister: () => 'rid',
    _partInfoParticipantName: () => '이름', _partInfoGroupRowLabel: () => '줄', _partInfoCapturePhotos: () => null,
    _partInfoRenderBtns: () => {}, _partInfoEnsure: () => {}, _rhFitOvlToVisible: () => { log.push('fit'); }, _partInfoRow: () => '',
    _partInfoGuideHtml: b => (b && Array.isArray(b.reviewGuideImages) && b.reviewGuideImages.length ? '<div class="pi-guide-imgs">' + '<img src="a">'.repeat(b.reviewGuideImages.length) + '</div>' : ''),
    _rhSheetOpened: (id, fn) => { back[id] = fn; log.push('back+' + id); }, _rhSheetClosed: id => { delete back[id]; log.push('back-' + id); },
  };
  vm.createContext(ctx);
  let src = 'var _partInfoSubmitItems=[],_partInfoChatUrl="",_partInfoProductUrl="",_partInfoCaptureFileId="",_partInfoCaptureUploadedAt="",_partInfoCaptureItems=[],_partInfoBriefSeq=0,_partInfoCancelable=null,_partInfoCoord=null,_partInfoCoordLabel="",_partInfoCsCtx=null,_partInfoReEditId="",_partInfoSheetHold=null,_partInfoCaptureHold=null;\n';
  for (const n of ['_rhHoldSheet', '_rhReleaseHold', '_rhImgSettled', '_rhImgWaits', '_partInfoSettle']) if (has(HOME, n)) src += extractFn(HOME, n) + '\n';   // 옛 코드에는 없다 — ③ 은 「동작」으로 실패하게
  src += ['closePartInfo', 'openPartInfoSheet', '_partInfoLoadBrief'].map(n => extractFn(HOME, n)).join('\n') + '\nthis.open=openPartInfoSheet;this.close=closePartInfo;';
  vm.runInContext(src, ctx);
  const ITEM = (n) => ({ sheetId: 's' + n, tabName: 't', rowIndex: n, productName: 'P' + n });
  return { tm, ctx, ovl, sheet, els, log, back, pending, ITEM, RhSettle,
    openCard: n => ctx.open([ITEM(n)], { done: false }),
    answer: (i, brief) => { pending[i].resolve({ status: 200, ok: true, json: async () => ({ ok: true, brief }) }); } };
}
const BRIEF_IMGS = { productLines: '상품', reviewGuide: '글', reviewGuideImages: ['a', 'b'], cancelable: null };
const BRIEF_TEXT = { productLines: '상품', reviewGuide: '글', cancelable: null };

// ═══ 구매캡처 보기 창 rig — 진짜 _partInfoOpenCapture ═══
function capRig(opts) {
  opts = opts || {};
  const tm = fakeTimers(); const RhSettle = opts.noSettle ? undefined : loadSettle(tm);
  const ovl = fakeNode('partInfoCaptureOvl'); ovl.addEventListener = () => {};
  const sheets = [];
  Object.defineProperty(ovl, 'innerHTML', { set(h) {   // 창 내용을 새로 쓰면 창(.re-edit-sheet)과 사진이 새로 생긴다
    const s = fakeNode('capSheet' + sheets.length); s.imgs = []; const n = (String(h).match(/<img class="part-info-capture-img"/g) || []).length;
    for (let i = 0; i < n; i++) s.imgs.push(opts.imgDone ? Object.assign(fakeImg(), { complete: true }) : fakeImg());
    s.querySelectorAll = sel => (/part-info-capture-img/.test(sel) ? s.imgs : []);
    sheets.push(s); ovl.querySelectorAll = s.querySelectorAll; ovl.firstElementChild = s; ovl.querySelector = sel => (/re-edit-sheet/.test(sel) ? s : null); ovl._html = h; }, get() { return ovl._html || ''; } });
  const els = { partInfoCaptureOvl: ovl, partInfoOvl: fakeNode('partInfoOvl') };
  const ctx = {
    console, Promise, setTimeout: tm.setTimeout, clearTimeout: tm.clearTimeout,
    window: { RhSettle },
    document: { getElementById: id => els[id] || null, createElement: () => fakeNode('c'), body: { appendChild() {}, style: {} }, addEventListener() {} },
    escHtml: s => String(s == null ? '' : s), _escAttrX: s => String(s), _reEditImgUrl: id => '/api/drive/image/' + id, _rvFmtMDHM: () => '1/1 10:00',
    _partInfoBindCaptureEsc: () => {}, _partInfoCaptureTime: () => '1/1 10:00', showToast: () => {}, _partInfoCoordLabel: '라벨',
  };
  vm.createContext(ctx);
  let src = 'var _partInfoCaptureItems=[],_partInfoCaptureFileId="",_partInfoCaptureUploadedAt="",_partInfoCoordLabel="라벨",_partInfoCaptureHold=null;\n';
  for (const n of ['_rhHoldSheet', '_rhReleaseHold', '_rhImgSettled', '_rhImgWaits']) if (has(HOME, n)) src += extractFn(HOME, n) + '\n';
  src += ['_partInfoCapturePhotosHtml', '_partInfoOpenCapture', '_partInfoCloseCapture'].map(n => extractFn(HOME, n)).join('\n') + '\nthis.open=_partInfoOpenCapture;this.close=_partInfoCloseCapture;this.setCaps=function(a){_partInfoCaptureItems=a;};';
  vm.runInContext(src, ctx);
  return { tm, ctx, ovl, sheets, els, RhSettle };
}

// ═══ 구매캡처 창(dialog.rpc-sheet) rig — 진짜 reviewer-purchase-capture.js + 진짜 layout-settle.js, 가짜 DOM ═══
function fakeDom() {
  const mk = tag => {
    const n = fakeNode(tag); n.tag = tag; n.children = [];
    n.append = n.prepend = (...a) => { n.children.push(...a); }; n.remove = () => { n.removed = true; }; n.replaceChildren = () => {};
    n.setAttribute = () => {}; n.addEventListener = () => {}; n.removeEventListener = () => {}; n.querySelector = () => null; n.querySelectorAll = () => [];
    n.showModal = () => { n.opened = true; }; n.focus = () => { n.focused = (n.focused || 0) + 1; };
    return n;
  };
  return { mk };
}
function rpcRig(opts) {
  opts = opts || {};
  const tm = fakeTimers(); const RhSettle = opts.noSettle ? undefined : loadSettle(tm);
  const dom = fakeDom(); const dialogs = []; const fetches = [];
  const document = { createElement: tag => { const n = dom.mk(tag); if (tag === 'dialog') dialogs.push(n); return n; }, createElementNS: () => dom.mk('svg'), body: { append() {} } };
  const win = { RhSettle, fetch: (url, o) => { const d = deferred(); fetches.push({ url, d }); return d.p; }, addEventListener() {}, removeEventListener() {} };
  const ctx = { window: win, document, console, Promise, setTimeout: tm.setTimeout, clearTimeout: tm.clearTimeout, JSON, encodeURIComponent };
  vm.createContext(ctx); vm.runInContext(RPC_SRC, ctx);
  const P = win.ReviewerPurchaseCapture, S = win.PurchaseCaptureStaff;
  const base = { user: { id: 'a', name: '김' }, getToken: async () => 'tok', apiBase: 'http://x' };
  const answer = (i, ok) => fetches[i].d.resolve(ok === false ? { status: 500, ok: false, json: async () => ({ ok: false }) } : { status: 200, ok: true, json: async () => ({ ok: true, items: [], hasMore: false }) });
  return { tm, P, S, dialogs, fetches, base, answer, RhSettle, win };
}

(async () => {
  // ═══ ① 참여상품 정보 창 — 상품 정보 응답 + 가이드 사진이 올 때까지 창을 가린다 ═══
  await t('① 참여상품 정보: 열자마자 창(sheet)이 가려진다 — 뒷배경(#partInfoOvl)은 안 가려지고 on 이다(곧바로 어두워짐) · 응답이 오면 풀린다(글만 있는 응답)', async () => {
    const r = partRig(); r.openCard(1);
    assert.ok(r.ovl._cls.has('on'), '뒷배경 켜짐');
    assert.ok(!r.ovl._cls.has('rh-hold'), '뒷배경은 가리지 않는다(곧바로 어두워짐 유지)');
    await flush();
    assert.ok(r.sheet._cls.has('rh-hold'), '응답 전 — 창은 가려져 있어야 한다(「불러오는 중」 한 줄 → 상품·가이드로 자라며 창이 위로 밀림)');
    r.answer(0, BRIEF_TEXT); await flush();
    assert.ok(visible(r.sheet), '글만 있는 응답 = 응답이 오면 곧바로 보임');
  });

  await t('① 참여상품 정보: 응답이 와도 가이드 사진이 안 뜬 동안은 계속 가려진다 → 사진이 다 뜨면 풀린다(사진 높이가 늦게 생겨 창이 자라는 것)', async () => {
    const r = partRig(); r.openCard(1); await flush();
    r.answer(0, BRIEF_IMGS); await flush();
    const imgs = r.els.partInfoDetail.imgs; assert.strictEqual(imgs.length, 2);
    assert.ok(r.sheet._cls.has('rh-hold'), '사진이 아직 — 가림 유지');
    imgs[0].fire('load'); await flush(); assert.ok(r.sheet._cls.has('rh-hold'), '두 장 중 한 장만 뜸 — 유지');
    imgs[1].fire('load'); await flush(); assert.ok(visible(r.sheet), '다 뜨면 한꺼번에 보임');
  });

  await t('① 참여상품 정보: 사진 오류도 「끝남」(fail-open) · 이미 도착한 사진은 기다리지 않는다', async () => {
    const r = partRig(); r.openCard(1); await flush(); r.answer(0, BRIEF_IMGS); await flush();
    const imgs = r.els.partInfoDetail.imgs; imgs[0].fire('error'); imgs[1].fire('load'); await flush();
    assert.ok(visible(r.sheet), '오류 사진도 끝으로 센다');
    const r2 = partRig({ imgDone: true }); r2.openCard(1); await flush(); r2.answer(0, BRIEF_IMGS); await flush();
    assert.ok(visible(r2.sheet), '이미 도착(complete)한 사진은 기다리지 않는다');
  });

  await t('① 참여상품 정보: 응답 실패(HTTP 500 · 네트워크 끊김)도 끝 — 창이 보인다(막다른 길 0)', async () => {
    const r = partRig(); r.openCard(1); await flush();
    r.pending[0].resolve({ status: 500, ok: false, json: async () => ({ ok: false }) }); await flush();
    assert.ok(visible(r.sheet), '500 도 끝');
    const r2 = partRig(); r2.openCard(1); await flush(); r2.pending[0].reject(new Error('net')); await flush();
    assert.ok(visible(r2.sheet), '네트워크 오류도 끝');
  });

  await t('① 참여상품 정보: 응답이 영영 안 와도 2.5초에 보인다(CSS 안전장치 3초보다 짧게) · 사진만 영영 안 와도 같다', async () => {
    const r = partRig(); r.openCard(1); await flush();
    await r.tm.advance(2400); assert.ok(r.sheet._cls.has('rh-hold'), '2.4초엔 아직');
    await r.tm.advance(200); assert.ok(visible(r.sheet), '2.6초엔 보임');
    const r2 = partRig(); r2.openCard(1); await flush(); r2.answer(0, BRIEF_IMGS); await flush();
    await r2.tm.advance(2400); assert.ok(r2.sheet._cls.has('rh-hold'));
    await r2.tm.advance(200); assert.ok(visible(r2.sheet), '사진이 안 와도 2.5초');
  });

  await t('① 참여상품 정보: 정보를 못 찾는 카드(연락처·좌표 없음)는 가림이 곧바로 풀린다(종전 경로 그대로)', async () => {
    const r = partRig(); r.ctx.getSavedUser = () => ({ phone8: '', reviewerToken: '' });
    r.ctx.open([{ sheetId: 's', tabName: 't', rowIndex: 1 }], { done: false }); await flush();
    assert.ok(visible(r.sheet)); assert.strictEqual(r.pending.length, 0, '요청 0');
  });

  await t('① 참여상품 정보(낡은 응답): 카드 A 를 열고 닫고 카드 B 를 열면 — A 의 늦은 응답이 B 의 창을 풀지 않는다 · B 의 응답이 와야 풀린다', async () => {
    const r = partRig(); r.openCard(1); await flush();
    r.ctx.close(); r.openCard(2); await flush();
    assert.ok(r.sheet._cls.has('rh-hold'), 'B 열림 — 가려짐');
    r.answer(0, BRIEF_IMGS); await flush();                       // A(낡음)의 응답
    assert.ok(r.sheet._cls.has('rh-hold'), 'A 의 낡은 응답이 B 의 창을 풀면 안 된다');
    r.answer(1, BRIEF_TEXT); await flush();
    assert.ok(visible(r.sheet), 'B 의 응답이 오면 풀림');
  });

  await t('① 참여상품 정보(낡은 응답): 닫지 않고 다른 카드를 연 경우도 같다 · 낡은 쪽 가림이 새 창을 더 오래 붙잡지도 않는다', async () => {
    const r = partRig(); r.openCard(1); await flush();
    r.openCard(2); await flush();
    r.answer(1, BRIEF_TEXT); await flush();
    assert.ok(visible(r.sheet), 'B 응답이 오면 A 가 안 와도 보여야 한다(A 의 가림이 B 를 붙잡으면 안 됨)');
    r.answer(0, BRIEF_IMGS); await flush();
    assert.ok(visible(r.sheet), 'A 의 늦은 응답은 아무 영향 없음');
  });

  await t('① 참여상품 정보: 가림 중에도 뒤로가기 도우미가 등록돼 있고(on 과 같은 순간) 닫으면 창이 닫히고 가림도 정리된다', async () => {
    const r = partRig(); r.openCard(1); await flush();
    assert.ok(r.sheet._cls.has('rh-hold'));
    assert.ok(r.log.includes('back+partInfo') && typeof r.back.partInfo === 'function', '뒤로가기 도우미 등록');
    r.back.partInfo(); await flush();
    assert.ok(!r.ovl._cls.has('on'), '가림 중에도 닫힌다');
    assert.ok(!r.sheet._cls.has('rh-hold'), '닫으면 가림 정리 — 다음에 열 때 깨끗이 시작');
    assert.ok(r.log.includes('fit'), '키보드 맞춤(393) 호출 그대로');
  });

  await t('① 참여상품 정보: 요청 수·순서 불변 — 카드당 상품 정보 1건 · 새 요청 0 · 키보드 맞춤은 창을 열 때 그대로', async () => {
    const r = partRig(); r.openCard(1); await flush(); r.answer(0, BRIEF_IMGS); await flush();
    const reqs = r.log.filter(x => /^http/.test(x));
    assert.strictEqual(reqs.length, 1); assert.match(reqs[0], /\/api\/review-edit\/participation-brief\?/);
  });

  await t('① 참여상품 정보: 도우미가 없으면(옛 캐시) 가림 0 = 종전 · 던지지 않는다', async () => {
    const r = partRig({ noSettle: true }); r.openCard(1); await flush();
    assert.ok(visible(r.sheet)); r.answer(0, BRIEF_IMGS); await flush(); assert.ok(visible(r.sheet));
  });

  // ═══ ② 구매캡처 보기 창 ═══
  const CAP1 = [{ fileId: 'F1', uploadedAt: '2026-12-01T00:00:00Z', label: '참여상품' }];
  await t('② 구매캡처 보기: 사진이 뜰 때까지 창이 가려진다(뒷배경은 on) → load 로 풀린다', async () => {
    const r = capRig(); r.ctx.setCaps(CAP1); r.ctx.open(0);
    assert.ok(r.ovl._cls.has('on') && !r.ovl._cls.has('rh-hold'), '뒷배경은 곧바로');
    const s = r.sheets[r.sheets.length - 1]; assert.strictEqual(s.imgs.length, 1);
    assert.ok(s._cls.has('rh-hold'), '사진 전 — 창 가림(사진 높이가 늦게 생겨 창이 위로 자람)');
    s.imgs[0].fire('load'); await flush(); assert.ok(visible(s));
  });

  await t('② 구매캡처 보기: 사진 2장이면 둘 다 뜰 때 풀린다 · 오류도 끝 · 이미 도착한 사진은 기다리지 않는다 · 2.5초 상한', async () => {
    const r = capRig(); r.ctx.setCaps([{ fileId: 'F1', fileId2: 'F2', label: 'x' }]); r.ctx.open(0);
    const s = r.sheets[r.sheets.length - 1]; assert.strictEqual(s.imgs.length, 2);
    s.imgs[0].fire('load'); await flush(); assert.ok(s._cls.has('rh-hold'));
    s.imgs[1].fire('error'); await flush(); assert.ok(visible(s), '오류도 끝');
    const r2 = capRig({ imgDone: true }); r2.ctx.setCaps(CAP1); r2.ctx.open(0);
    assert.ok(visible(r2.sheets[r2.sheets.length - 1]), '도착한 사진 = 가림 0');
    const r3 = capRig(); r3.ctx.setCaps(CAP1); r3.ctx.open(0); const s3 = r3.sheets[r3.sheets.length - 1];
    await r3.tm.advance(2400); assert.ok(s3._cls.has('rh-hold')); await r3.tm.advance(200); assert.ok(visible(s3), '2.5초');
  });

  await t('② 구매캡처 보기: 구매캡처 선택 목록(사진 없음)은 가리지 않는다 · 닫으면 가림 정리 · 다시 열면 새 창이 자기 사진을 기다린다(낡은 창의 사진이 새 창을 풀지 않는다)', async () => {
    const r = capRig(); r.ctx.setCaps([{ fileId: 'A', label: 'a' }, { fileId: 'B', label: 'b' }]); r.ctx.open();
    assert.ok(visible(r.sheets[r.sheets.length - 1]), '선택 목록은 사진이 없다 — 가림 0');
    r.ctx.open(0); const a = r.sheets[r.sheets.length - 1]; assert.ok(a._cls.has('rh-hold'));
    r.ctx.close(); r.ctx.open(1); const b = r.sheets[r.sheets.length - 1]; assert.notStrictEqual(a, b);
    assert.ok(b._cls.has('rh-hold'), '새 창은 자기 사진을 기다린다');
    a.imgs[0].fire('load'); await flush();
    assert.ok(b._cls.has('rh-hold'), '낡은 창(A) 사진이 와도 B 는 그대로');
    b.imgs[0].fire('load'); await flush(); assert.ok(visible(b));
  });

  await t('② 구매캡처 보기: 도우미가 없으면 가림 0 · 사진이 하나도 없는 캡처 정보도 던지지 않는다', async () => {
    const r = capRig({ noSettle: true }); r.ctx.setCaps(CAP1); r.ctx.open(0);
    assert.ok(visible(r.sheets[r.sheets.length - 1]));
  });

  // ═══ ③ 구매캡처 창(dialog.rpc-sheet) ═══
  await t('③ 구매캡처 창(compact): 열자마자 창이 가려진다 → 목록 조회(load)가 끝나면 풀린다 · 요청은 종전 그대로 1건', async () => {
    const r = rpcRig(); r.P.open({ ...r.base, compact: true }); await flush();
    assert.strictEqual(r.dialogs.length, 1); const d = r.dialogs[0]; assert.ok(d.opened, 'showModal 은 종전대로 곧바로(뒷배경 어두워짐)');
    assert.ok(d._cls.has('rh-hold'), '목록 전 — 창 가림(제목만 있는 빈 창 → 목록으로 자라며 위로 밀림)');
    assert.strictEqual(r.fetches.length, 1); assert.match(r.fetches[0].url, /\/api\/reviewer\/purchase-captures$/);
    r.answer(0); await flush(); assert.ok(visible(d), '목록이 그려지면 보임');
    assert.strictEqual(r.fetches.length, 1, '요청 1건 그대로');
  });

  await t('③ 구매캡처 창(compact): 조회 실패도 끝 · 2.5초 상한 · 도우미 없음 = 가림 0', async () => {
    const r = rpcRig(); r.P.open({ ...r.base, compact: true }); await flush(); r.answer(0, false); await flush();
    assert.ok(visible(r.dialogs[0]), '실패(500)도 끝 — 오류 안내가 보인다(조회 실패를 숨기지 않음, 결정 359)');
    const r2 = rpcRig(); r2.P.open({ ...r2.base, compact: true }); await flush();
    await r2.tm.advance(2400); assert.ok(r2.dialogs[0]._cls.has('rh-hold')); await r2.tm.advance(200); assert.ok(visible(r2.dialogs[0]));
    const r3 = rpcRig({ noSettle: true }); r3.P.open({ ...r3.base, compact: true }); await flush(); assert.ok(visible(r3.dialogs[0]));
  });

  await t('③ 직원 창·옛(compact 아닌) 창은 건드리지 않는다 — PurchaseCaptureStaff.open · ReviewerPurchaseCapture.open({}) 가림 0', async () => {
    const r = rpcRig(); r.S.open({ ...r.base, requestId: '5' }); await flush();
    assert.ok(r.dialogs[0] && visible(r.dialogs[0]), '직원 창 가림 0');
    const r2 = rpcRig(); r2.P.open({ ...r2.base }); await flush();
    assert.ok(visible(r2.dialogs[0]), 'compact 아닌 리뷰어 창 가림 0');
    const r3 = rpcRig(); r3.P.mount({ ...r3.base, container: { isConnected: true, classList: { add() {}, remove() {} }, replaceChildren() {} } }); await flush();
    assert.strictEqual(r3.dialogs.length, 0, 'mount 는 창이 아니다');
  });

  await t('③ 구매캡처 창: 다시 열면(새 dialog) 새 창이 자기 조회를 기다린다 · 낡은 창의 조회 끝이 새 창을 풀지 않는다', async () => {
    const r = rpcRig(); r.P.open({ ...r.base, compact: true }); await flush();
    r.P.open({ ...r.base, compact: true }); await flush();
    assert.strictEqual(r.dialogs.length, 2); const [a, b] = r.dialogs;
    assert.ok(b._cls.has('rh-hold'), '새 창 가림');
    r.answer(0); await flush(); assert.ok(b._cls.has('rh-hold'), '낡은 창(A)의 조회가 끝나도 새 창(B)은 그대로');
    r.answer(1); await flush(); assert.ok(visible(b));
  });

  // ═══ ④ 같은 클래스(.re-edit-sheet)를 쓰는 수정요청 창은 불변 · 가림 규율(476 완화 금지) ═══
  await t('④ 수정요청 창(#reviewEditOvl · openReviewEditModal)은 가림 장치를 쓰지 않는다 — 동작 불변', () => {
    for (const n of ['openReviewEditModal', '_reEditEnsureOverlay']) {
      const src = extractFn(HOME, n);
      assert.doesNotMatch(src, /_rhHoldSheet|RhSettle|rh-hold|_rhImgWaits/, n + ' 에 가림이 섞이면 안 된다');
    }
  });

  await t('④ 가림은 창(sheet)에만 — 뒷배경(.ovl)에는 가림을 걸지 않는다 · 새 가림 장치·새 요청 0(_rhHoldSheet 는 도우미 holdUntil 한 곳으로)', () => {
    assert.ok(has(HOME, '_rhHoldSheet'), '_rhHoldSheet 있음');
    const w = extractFn(HOME, '_rhHoldSheet');
    assert.match(w, /RhSettle\.holdUntil\(/); assert.match(w, /2500/);
    assert.doesNotMatch(w, /fetch\(|XMLHttpRequest|gasGet|gasPost|\.style\b|setProperty|display/);
    for (const n of ['_rhImgSettled', '_rhImgWaits', '_partInfoSettle']) { if (!has(HOME, n)) continue; assert.doesNotMatch(extractFn(HOME, n), /fetch\(|XMLHttpRequest|gasGet|gasPost|new Image|\.src\s*=/, n + ' 는 새 요청을 만들지 않는다(이미 요청한 사진을 듣기만)'); }
    const open = extractFn(HOME, 'openPartInfoSheet');
    assert.doesNotMatch(open, /getElementById\('partInfoOvl'\)\)?\s*,?\s*\[/, '뒷배경에 가림 금지');
    assert.match(open, /_rhHoldSheet\(/);
    assert.match(extractFn(HOME, '_partInfoOpenCapture'), /_rhHoldSheet\(/);
  });

  await t('④ rpc: 가림은 compact(창)일 때만 · 도우미 holdUntil 한 곳 · 새 요청 0', () => {
    assert.match(RPC_SRC, /RhSettle\.holdUntil\(/);
    assert.doesNotMatch(RPC_SRC, /\.rh-hold/, 'rpc 모듈이 가림 CSS 를 따로 만들지 않는다');
    assert.match(RPC_SRC, /open:function\(opts\)\{[^}]*compact/s);
  });

  await t('④ rpc CSS: 가림 중에도 뒷배경(::backdrop)이 숨지 않게 하는 한 줄이 있다(창 visibility 를 물려받아 같이 숨는 것을 되돌림) · 가림 CSS 사본은 아니다', () => {
    assert.match(RPC_CSS, /\.rpc-sheet\.rh-hold::backdrop\s*\{\s*visibility:\s*visible\s*\}/);
  });

  await t('④ 새 CSS 사본 0 — index.html 은 .rh-hold 를 정의/덮어쓰지 않는다 · 도우미 불변 계약(visibility 하나 + 안전장치 3초)', () => {
    assert.doesNotMatch(HOME, /\.rh-hold\s*\{/, 'index.html 이 .rh-hold 를 따로 정의/덮어쓰면 안 됨');
    assert.doesNotMatch(RPC_CSS, /\.rh-hold\s*\{[^}]*(display|height|margin|min-height)/);
    assert.match(SETTLE_SRC, /\.rh-hold\{visibility:hidden;animation:rhHoldFailsafe 0s linear 3s forwards\}/, '도우미(안전장치 3초) 불변');
  });

  await t('④ CSS 안전장치 3초가 이 창에서도 산다 — .re-edit-sheet 의 열기 애니메이션(obIn)은 가림 중에는 적용되지 않는다(:not(.rh-hold)) · 도우미 CSS 와 덮어쓰기 충돌 없음', () => {
    const rules = [...HOME.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]*)\{([^{}]*)\}/g)].filter(m => /\.re-edit-sheet\b(?!-)/.test(m[1]) && /animation\s*:/.test(m[2])).map(m => [m[0], m[1].trim(), m[1], m[2]]);
    assert.ok(rules.length >= 1, '.re-edit-sheet 의 animation 규칙');
    for (const m of rules) assert.match(m[1], /:not\(\.rh-hold\)/, '`' + m[1] + '` — 가림 중에도 obIn 이 걸리면 도우미 안전장치(animation)를 덮어써 3초 안전장치가 죽는다');
  });

  await t('④ 배포 스큐 — rpc 모듈 ?v 가 올라갔다(옛 캐시 + 새 HTML 이어도 가림 0 = 종전, 새 모듈은 새로 받는다)', () => {
    assert.doesNotMatch(HOME, /reviewer-purchase-capture\.js\?v=20261207-reviewer-small/, '옛 ?v 그대로면 캐시된 옛 모듈이 가림 없이 돈다');
    assert.match(HOME, /reviewer-purchase-capture\.js\?v=[\w-]+/);
  });

  // ═══ ⑤ 진짜 브라우저 — 실제 캐스케이드(도우미가 먼저, 페이지 CSS 가 나중) 에서 안전장치·열기 애니메이션 ═══
  let pw = null;
  try { pw = require(process.env.PLAYWRIGHT_MODULE || 'playwright'); } catch (_) { pw = null; }
  if (!pw) { skipped++; console.log('SKIP ⑤ 진짜 브라우저 캐스케이드 — Playwright 없음(PLAYWRIGHT_MODULE 로 지정하면 실행)'); }
  else {
    await t('⑤ 진짜 브라우저(크롬·웹킷): 가림 중 .re-edit-sheet 는 안전장치 애니메이션(rhHoldFailsafe) · 풀리면 열기 애니메이션(obIn)이 새로 시작 · 수정요청 창은 obIn 그대로', async () => {
      const css = (HOME.match(/\.re-edit-sheet(?::not\(\.rh-hold\))?\s*\{[^}]*\}/g) || []).concat(HOME.match(/@keyframes obIn\{[^}]*\{[^}]*\}[^}]*\{[^}]*\}\s*\}/g) || []).join('\n');
      const keyframes = (HOME.match(/@keyframes obIn\s*\{.*\}/) || [''])[0];
      const html = '<!doctype html><html><head><meta charset="utf-8"><script>' + SETTLE_SRC + '</script><style>.ovl{position:fixed;inset:0;display:flex;align-items:flex-end}' + css + '\n' + keyframes + '</style></head><body><div class="ovl"><div class="re-edit-sheet" id="a">x</div></div><div class="ovl"><div class="re-edit-sheet" id="b">y</div></div></body></html>';
      for (const engine of ['chromium', 'webkit']) {
        const b = await pw[engine].launch({}); try {
          const page = await b.newPage(); await page.setContent(html);
          const r = await page.evaluate(async () => {
            const g = id => { const cs = getComputedStyle(document.getElementById(id)); return { an: cs.animationName, vis: cs.visibility }; };
            const out = { before: g('a'), edit: g('b') };
            let rel; const p = new Promise(r => { rel = r; });
            const h = window.RhSettle.holdUntil(document.getElementById('a'), [p], 2500);
            out.held = g('a'); out.heldEdit = g('b');
            h.release(); out.after = g('a'); return out;
          });
          assert.strictEqual(r.before.an, 'obIn', engine + ' 가림 전 obIn');
          assert.strictEqual(r.held.an, 'rhHoldFailsafe', engine + ' 가림 중에는 안전장치 애니메이션이 이겨야 한다: ' + r.held.an);
          assert.strictEqual(r.held.vis, 'hidden');
          assert.strictEqual(r.heldEdit.an, 'obIn', engine + ' 가림 없는 창(수정요청)은 obIn 그대로');
          assert.strictEqual(r.after.an, 'obIn', engine + ' 풀리면 obIn 으로 돌아가 열기 애니메이션이 새로 시작');
        } finally { await b.close(); }
      }
    });
  }

  if (pw) {
    await t('⑤ 진짜 브라우저(크롬·웹킷): 구매캡처 창 — 가림 중에도 뒷배경(::backdrop)은 보이고(곧바로 어두워짐) 창만 가려진다 · 풀리면 창이 보이고 초점이 창으로 돌아온다 · 요청 1건', async () => {
      const html = '<!doctype html><html><head><meta charset="utf-8"><script>' + SETTLE_SRC + '</script><style>' + RPC_CSS + '</style></head><body><p>홈</p><script>' + RPC_SRC + '</script></body></html>';
      for (const engine of ['chromium', 'webkit']) {
        const b = await pw[engine].launch({}); try {
          const page = await b.newPage({ viewport: { width: 390, height: 844 } }); await page.setContent(html);
          const r = await page.evaluate(async () => {
            const sleep = ms => new Promise(r => setTimeout(r, ms)); let calls = 0, done;
            window.fetch = () => { calls++; return new Promise(r => { done = () => r({ status: 200, ok: true, json: async () => ({ ok: true, items: [], hasMore: false }) }); }); };
            ReviewerPurchaseCapture.open({ user: { id: 'a' }, getToken: async () => 't', apiBase: '', compact: true });
            await sleep(80);
            const d = document.querySelector('dialog.rpc-sheet'); const out = { open: d.open };
            out.heldVis = getComputedStyle(d).visibility; out.heldBackdrop = getComputedStyle(d, '::backdrop').visibility; out.heldFocus = document.activeElement === d;
            done(); await sleep(150);
            out.vis = getComputedStyle(d).visibility; out.backdrop = getComputedStyle(d, '::backdrop').visibility; out.focus = document.activeElement === d; out.cls = d.className; out.calls = calls;
            return out;
          });
          assert.ok(r.open); assert.strictEqual(r.heldVis, 'hidden', engine + ' 가림 중 창 숨김');
          assert.strictEqual(r.heldBackdrop, 'visible', engine + ' 가림 중에도 뒷배경(::backdrop)은 보여야 한다(곧바로 어두워짐)');
          assert.strictEqual(r.vis, 'visible', engine + ' 풀리면 보임'); assert.ok(!/rh-hold/.test(r.cls));
          assert.ok(r.focus, engine + ' 풀리면 초점이 창으로(종전 dialog.focus())');
          assert.strictEqual(r.calls, 1, '요청 1건');
        } finally { await b.close(); }
      }
    });
  }

  console.log(`\n${passed} passed, ${failed} failed${skipped ? ', ' + skipped + ' skipped' : ''}`);
  process.exit(failed ? 1 : 0);
})();
