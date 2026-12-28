/**
 * photoDistSaveSlowNet.test.js — 리뷰어 「받은 사진」 [저장]·[모두 저장] 느린 네트워크 회귀가드 (결정 545)
 * 실행: node tests/photoDistSaveSlowNet.test.js  (vm 으로 프론트 파일을 실제로 실행 · 외부 호출 0)
 *
 * 사고: 클릭 뒤에 사진을 받고(await fetchFull) 나서야 navigator.share 를 불렀다. 받기가 몇 초 걸리면 「탭 직후 허용 시간(사용자 활성화)」이
 *   지나 NotAllowedError → 「사진을 저장하지 못했어요」(아이폰 사파리·안드로이드 크롬 · 서버 응답 6.5초 실측, 2.5초는 정상).
 * 지키는 것:
 *   ① 카드가 화면에 들어오면 원본을 미리 받아 기억한다(받은 사진만 · 동시 2건 · 화면에 들어오기 전엔 0건 · 썸네일이 먼저)
 *   ② 준비된 사진이면 클릭 처리 안에서 await 없이 곧바로 navigator.share (같은 호출 스택)
 *   ③ 준비 중이면 안내 한 줄만 · 받은 결과는 기억 → 다시 누르면 다시 받지 않고 바로 공유 · 실패한 받기는 다음 클릭 때 다시
 *   ④ 사용자가 공유창을 닫으면(AbortError) 오류가 아니다 · 공유 못 하는 기기는 종전 내려받기 길 그대로
 *   ⑤ 카드가 지워지면(clear) 기억한 원본을 버린다
 * PB_SOFT=1 이면 첫 실패에서 멈추지 않고 전부 보여 준다(옛 코드에서 RED 를 건건이 확인하는 용도).
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0;
const SOFT = process.env.PB_SOFT === '1'; const failed = [];
const t = (name, cond) => { if (!cond) { failed.push(name); console.log('  ✗ ' + name); if (!SOFT) assert(cond, name); return; } pass++; console.log('  ✓ ' + name); };
const FRONT = path.join(__dirname, '..', '..', 'frontend');
const SRC = fs.readFileSync(path.join(FRONT, 'js', 'photo-dist-reviewer.js'), 'utf8');
const flush = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0)); };

function fakeEl() {
  const attrs = {};
  const el = { innerHTML: '', disabled: false, textContent: '', clicked: 0, setAttribute(k, v) { attrs[k] = String(v); }, getAttribute(k) { return k in attrs ? attrs[k] : null; },
    removeAttribute(k) { delete attrs[k]; }, hasAttribute(k) { return k in attrs; }, contains() { return true; }, querySelector() { return null; }, appendChild() {}, remove() {}, click() { el.clicked++; } };
  return el;
}

/** n장이 배정된 카드 하나를 vm 에 올린다. downloads[no] = 받기 요청들(각각 resolve/reject 를 시험이 쥔다). */
async function setup({ n = 3, canShare = true, shareImpl, fileShare = true } = {}) {
  const els = { photoDistHost: fakeEl(), btnSubmit: fakeEl(), btnToReceipt: fakeEl() };
  const log = { thumbs: [], downloads: [], order: [], toasts: [], shares: [], anchors: [] };
  const observers = [];
  class IO { constructor(cb) { this.cb = cb; this.targets = []; observers.push(this); } observe(el) { this.targets.push(el); } unobserve() {} disconnect() { this.dead = true; } }
  class FakeFile { constructor(parts, name, opts) { this.parts = parts; this.name = name; this.type = (opts && opts.type) || ''; } }
  const blobOf = type => ({ type, size: 1000 });
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (/photo-bundle/.test(url)) return { ok: true, status: 200, json: async () => ({ ok: true, state: 'assigned', count: n }), blob: async () => blobOf('application/json') };
    if (body.thumb) { log.thumbs.push(body.no); log.order.push('thumb' + body.no); return { ok: true, status: 200, blob: async () => blobOf('image/jpeg') }; }
    log.order.push('full' + body.no);
    const d = { no: body.no, settled: false }; d.p = new Promise((res, rej) => { d.ok = () => { d.settled = true; res({ ok: true, status: 200, blob: async () => blobOf('image/jpeg') }); }; d.fail = () => { d.settled = true; rej(new Error('net')); }; });
    log.downloads.push(d);
    return d.p;
  };
  const nav = {};
  if (canShare) nav.canShare = () => true;
  nav.share = (data) => { log.shares.push(data); return shareImpl ? shareImpl(data) : Promise.resolve(); };
  let clickListener = null;
  const win = {};
  const ctx = { window: win, document: { getElementById: id => els[id] || null, addEventListener(type, fn) { if (type === 'click') clickListener = fn; }, querySelector: () => null, querySelectorAll: () => [],
      createElement: () => { const a = fakeEl(); log.anchors.push(a); return a; }, body: fakeEl() },
    fetch: fetchImpl, URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} }, console, setTimeout, clearTimeout, Promise, JSON, Object, Number, String, Array, Error, Date, Math, encodeURIComponent,
    IntersectionObserver: IO, navigator: nav, File: FakeFile, showToast: (m, k) => log.toasts.push({ m, k }), _getAuthHeaders: () => ({}), API_BASE_URL: '' };
  win.window = win; Object.assign(win, ctx);
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  await ctx.window.PhotoDist.load([{ sheetId: 's', tabName: 'tab', rowIndex: 5 }]);
  await flush();
  const visible = async () => { observers.filter(o => !o.dead).forEach(o => o.cb(o.targets.map(target => ({ target, isIntersecting: true, intersectionRatio: 1 })), o)); await flush(); };
  const tap = (attr, no) => { const b = fakeEl(); b.setAttribute(attr, attr === 'data-pdall' ? '1' : String(no)); b.textContent = '저장'; clickListener({ target: { closest: () => b } }); return b; };
  const settleAll = async (pred = () => true) => { log.downloads.filter(d => !d.settled && pred(d)).forEach(d => d.ok()); await flush(); };
  return { win: ctx.window, ctx, els, log, observers, visible, tap, settleAll, PD: ctx.window.PhotoDist };
}
const tm = (s, i) => ((s.log.toasts[i] || {}).m) || '', tk = (s, i) => ((s.log.toasts[i] || {}).k) || '';
const failFirst = (s, no) => { const d = s.log.downloads.filter(x => x.no === no && !x.settled)[0]; if (d) d.fail(); };
const sentFiles = (s, i = 0) => ((s.log.shares[i] || {}).files) || [];

(async () => {
  console.log('\n▶ 받은 사진 저장 — 느린 네트워크(결정 545)\n');

  console.log('① 미리 받기');
  { const s = await setup({ n: 3 });
    t('카드가 화면에 들어오기 전에는 원본을 받지 않는다(첫 화면 로딩을 느리게 하지 않는다)', s.log.downloads.length === 0);
    await s.visible();
    t('카드가 화면에 들어오면 원본을 받기 시작한다', s.log.downloads.length > 0);
    t('원본 받기는 썸네일 요청이 나간 뒤에 시작한다', s.log.order.indexOf('thumb1') >= 0 && s.log.order.findIndex(x => /^full/.test(x)) > s.log.order.indexOf('thumb1'));
    t('같은 사진을 두 번 받지 않는다(화면 진입이 여러 번 알려져도)', (await s.visible(), new Set(s.log.downloads.map(d => d.no)).size === s.log.downloads.length));
    s.PD.clear(); }
  { const s = await setup({ n: 6 });
    await s.visible();
    t('동시에 받는 원본은 2건까지', s.log.downloads.filter(d => !d.settled).length <= 2 && s.log.downloads.length >= 1);
    await s.settleAll(); await s.settleAll(); await s.settleAll();
    t('앞 요청이 끝나면 다음 사진을 이어 받고 6장 모두 한 번씩만 받는다', s.log.downloads.length === 6 && new Set(s.log.downloads.map(d => d.no)).size === 6);
    s.PD.clear(); }
  { const s = await setup({ n: 3 });
    s.PD.clear(); await s.visible(); await s.settleAll();
    t('카드가 지워진 뒤에는(clear) 화면 진입이 와도 받지 않는다', s.log.downloads.length === 0); }

  console.log('② 준비된 사진은 클릭 처리 안에서 await 없이 곧바로 공유');
  { const s = await setup({ n: 3 });
    await s.visible(); await s.settleAll(); await s.settleAll();
    const before = s.log.downloads.length;
    const b = s.tap('data-pdsave', 1);
    t('★ [저장]: 클릭을 처리한 같은 호출 스택 안에서 navigator.share 가 불린다(그 사이 await 0)', s.log.shares.length === 1);
    t('공유에 넘기는 것은 사진 파일 한 개(photo-1.jpg)', sentFiles(s).length === 1 && sentFiles(s)[0].name === 'photo-1.jpg');
    t('클릭 때 다시 받지 않는다', s.log.downloads.length === before);
    t('안내·오류 팝업 없음', s.log.toasts.length === 0);
    await flush();
    t('공유가 끝나면 버튼이 다시 눌리고 글자가 돌아온다', b.disabled === false && b.textContent === '저장');
    s.tap('data-pdall', 0);
    t('★ [모두 저장]: 3장이 다 준비돼 있으면 같은 호출 스택 안에서 한 번에 공유(3개 파일)', s.log.shares.length === 2 && sentFiles(s, 1).length === 3);
    s.PD.clear(); }

  console.log('③ 아직 준비 중일 때');
  { const s = await setup({ n: 3 });
    await s.visible();   // 받기 요청은 나갔지만 끝나지 않음
    s.tap('data-pdsave', 1);
    await flush();
    t('★ 준비 중에 [저장]을 누르면 공유를 부르지 않고(허용 시간이 지난 뒤 부르면 실패) 안내만 보인다', s.log.shares.length === 0 && s.log.toasts.length === 1 && /준비/.test(tm(s, 0)) && tk(s, 0) !== 'error');
    t('안내는 「사진을 저장하지 못했어요」 오류 문구가 아니다', !/저장하지 못했/.test(tm(s, 0)));
    t('이미 받는 중인 사진은 다시 요청하지 않는다', new Set(s.log.downloads.map(d => d.no)).size === s.log.downloads.length);
    await s.settleAll(); await s.settleAll();
    t('★ 받기가 끝나도 저절로 공유창을 부르지 않는다(탭 허용 시간이 이미 지나 거절된다) — 다시 누를 때까지 기다린다', s.log.shares.length === 0);
    const n1 = s.log.downloads.filter(d => d.no === 1).length;
    s.tap('data-pdsave', 1);
    t('★ 받기가 끝난 뒤 다시 누르면 바로(같은 호출 스택) 공유창', s.log.shares.length === 1);
    t('★ 다시 누를 때 사진을 또 받지 않는다(첫 클릭 전 + 첫 클릭 후 합쳐 1번 번호당 한 번)', n1 === 1 && s.log.downloads.filter(d => d.no === 1).length === 1);
    s.PD.clear(); }
  { const s = await setup({ n: 3 });
    await s.visible(); await s.settleAll(); await s.settleAll();
    const s2 = await setup({ n: 3 });
    await s2.visible();
    s2.tap('data-pdall', 0); await flush();
    t('★ [모두 저장]도 준비 중이면 공유 없이 안내만', s2.log.shares.length === 0 && s2.log.toasts.length === 1 && /준비/.test(tm(s2, 0)));
    await s2.settleAll(); await s2.settleAll(); await s2.settleAll();
    s2.tap('data-pdall', 0);
    t('★ 3장이 다 오면 다시 눌렀을 때 바로 공유(3개) · 사진마다 한 번씩만 받음', s2.log.shares.length === 1 && sentFiles(s2).length === 3 && s2.log.downloads.length === 3);
    s.PD.clear(); s2.PD.clear(); }
  { // 준비 안 된 번호를 먼저 누르면 그 사진부터 받는다(앞 번호 대기열에 갇히지 않는다)
    const s = await setup({ n: 6 });
    await s.visible();
    s.tap('data-pdsave', 6); await flush();
    t('대기열 뒤쪽 사진을 먼저 눌러도 그 사진 받기가 바로 시작된다', s.log.downloads.some(d => d.no === 6));
    s.PD.clear(); }
  { // 실패한 받기는 다음 클릭 때 다시
    const s = await setup({ n: 2 });
    await s.visible();
    failFirst(s, 1); await flush();
    const tries = s.log.downloads.filter(d => d.no === 1).length;
    t('미리 받기가 실패해도 화면에 오류 팝업을 띄우지 않는다(누른 적이 없다)', s.log.toasts.length === 0);
    s.tap('data-pdsave', 1); await flush();
    t('★ 실패한 사진은 다음 클릭 때 다시 받는다 + 준비 안내', s.log.downloads.filter(d => d.no === 1).length === tries + 1 && s.log.shares.length === 0 && /준비/.test(tm(s, 0)));
    await s.settleAll(); await s.settleAll();
    s.tap('data-pdsave', 1);
    t('다시 받은 사진은 바로 공유된다', s.log.shares.length === 1);
    s.PD.clear(); }
  { // 안내를 본 사람이 기다리는 중에 받기가 실패하면 기존 오류 문구로 알린다(영영 「준비 중」에 갇히지 않게)
    const s = await setup({ n: 2 });
    await s.visible();
    s.tap('data-pdsave', 1); await flush();
    failFirst(s, 1); await flush();
    t('안내를 본 뒤 받기가 실패하면 기존 「저장하지 못했어요」 문구로 알린다', s.log.toasts.length === 2 && /저장하지 못했어요/.test(tm(s, 1)) && tk(s, 1) === 'error');
    s.PD.clear(); }

  console.log('④ 취소 · 공유 못 하는 기기');
  { const s = await setup({ n: 2, shareImpl: () => Promise.reject(Object.assign(new Error('x'), { name: 'AbortError' })) });
    await s.visible(); await s.settleAll(); await s.settleAll();
    const b = s.tap('data-pdsave', 1); await flush();
    t('★ 공유창을 닫으면(AbortError) 오류 팝업이 없다 · 버튼은 원래대로', s.log.toasts.length === 0 && b.disabled === false && b.textContent === '저장');
    s.tap('data-pdsave', 1); await flush();
    t('닫은 뒤 다시 눌러도 곧바로 공유창(사진은 기억돼 있다)', s.log.shares.length === 2);
    s.PD.clear(); }
  { const s = await setup({ n: 2, shareImpl: () => Promise.reject(Object.assign(new Error('x'), { name: 'NotAllowedError' })) });
    await s.visible(); await s.settleAll(); await s.settleAll();
    s.tap('data-pdsave', 1); await flush();
    t('공유 자체가 거절되면 기존 오류 문구', s.log.toasts.length === 1 && /저장하지 못했어요/.test(tm(s, 0)) && tk(s, 0) === 'error');
    s.PD.clear(); }
  { const s = await setup({ n: 2, canShare: false });
    await s.visible();
    s.tap('data-pdsave', 1); await flush();
    t('★ 공유로 파일을 못 보내는 기기: 안내 없이 종전처럼 받는 걸 기다렸다가 내려받는다', s.log.toasts.length === 0 && s.log.shares.length === 0 && s.log.anchors.every(a => a.clicked === 0));
    await s.settleAll(); await s.settleAll();
    t('받기가 끝나면 내려받기(a.download)가 실행된다', s.log.anchors.filter(a => a.clicked === 1 && /photo-1\.jpg/.test(a.download || '')).length === 1);
    t('이 길도 이미 받던 사진을 다시 받지 않는다', s.log.downloads.filter(d => d.no === 1).length === 1);
    s.PD.clear(); }

  console.log('⑤ 기억한 원본 정리');
  { const s = await setup({ n: 2 });
    await s.visible(); await s.settleAll(); await s.settleAll();
    s.PD.clear();
    s.tap('data-pdsave', 1); await flush();
    t('카드가 지워진 뒤 클릭은 공유를 부르지 않는다(기억한 원본을 버렸다)', s.log.shares.length === 0); }

  console.log('⑥ 소스 불변(구조 가드)');
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  t('공개 사진 주소를 쓰지 않는다(헤더 인증 fetch → Blob 만 · 결정 511)', !/drive\/image|guide-image|drive\.google|thumbnail\?id/.test(code) && /api\('\/api\/submit\/photo-image'/.test(code));
  t('저장 길의 JSON 응답 거절·share·내려받기 문자열이 남아 있다', /json\/i\.test/.test(code) && /navigator\.share\(/.test(code) && /a\.download/.test(code) && /navigator\.canShare/.test(code));

  if (failed.length) { console.log(`\n❌ photoDistSaveSlowNet — 실패 ${failed.length}건 · 통과 ${pass}`); process.exit(1); }
  console.log(`\n✅ photoDistSaveSlowNet — ${pass} 케이스 통과`);
  process.exit(0);
})().catch(e => { console.error('✗ 예외', e && e.stack || e); process.exit(1); });
