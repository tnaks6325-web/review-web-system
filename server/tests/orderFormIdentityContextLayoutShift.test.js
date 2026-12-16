'use strict';
// 구매양식(공고 → search.html?embed=1) 「받는 사람·배송지」 칸 덜컹 밀림(CLS) — 주소 칸(.of-input-status-wrap)이 밀리던 것. 결정 491(번호는 docs/decisions 참조).
//   원인: 참여 명의 응답(POST /api/reviewer/order-identity-context)이 오면 「저장된 배송정보」·「지난 주문에서 가져오기」·주소 칩·「내정보에서 선택」 줄이
//         수취인 아래·주소 칸 위에 한꺼번에 끼어든다. 그런데 이 응답은 폼 본문 가림(결정 476 _ofSettleHold)의 기다림 목록에 없어,
//         다른 안내 응답보다 늦게 오면 가림이 풀린 뒤 끼어들어 주소 칸 아래 전체를 밀었다(가짜 서버 재현: 응답 +1.5초 → 틀 안 CLS 0.49).
//   방법: 그 응답의 약속을 기존 가림 목록(_ofSettle)에 한 개 더한다 — layout-settle.js(최대 2.5초 · 실패도 끝남 · 도우미 없으면 가림 0) 그대로.
//   ★ 최종 화면·요청 수·칸 배치 불변.
// 옛 코드로 돌려 보려면 OFICLS_FRONTEND_DIR=<옛 frontend 사본>.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const FE_DIR = process.env.OFICLS_FRONTEND_DIR || path.join(__dirname, '..', '..', 'frontend');
const FE = p => { try { return fs.readFileSync(path.join(FE_DIR, p), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
const SEARCH_JS = FE('js/search-app.js');
const SEARCH_HTML = FE('search.html');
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
function fakeTimers() {   // 시간을 손으로 흘린다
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
const flush = async () => { for (let k = 0; k < 40; k++) await Promise.resolve(); };
function deferred() { let resolve, reject; const p = new Promise((a, b) => { resolve = a; reject = b; }); return { p, resolve, reject }; }
// 가짜 칸 — 클래스만 만질 수 있다(style 을 건드리면 던진다 = 「자리·높이를 바꾸지 않는다」 확인)
function fakeMain() {
  const cls = new Set();
  return { classList: { add: c => cls.add(c), remove: c => cls.delete(c), contains: c => cls.has(c) }, _cls: cls,
    get style() { throw new Error('style 을 건드렸다 — 가림은 클래스(visibility) 하나여야 한다'); } };
}

// 구매양식 가림 쪽 실제 코드(_ofSettleHold + 새 헬퍼)를 진짜 layout-settle.js 와 함께 vm 에서 실행한다.
function loadScene(opts) {
  opts = opts || {};
  const tm = fakeTimers();
  const doc = {
    head: { appendChild() {} },
    createElement: () => ({ set textContent(v) { this._t = v; }, get textContent() { return this._t; }, setAttribute() {} }),
    getElementById: () => null,
  };
  const main = fakeMain();
  doc.querySelector = s => (s === '#screenOrderForm > main.screen-body' || s === '#screenOrderForm main.screen-body' ? main : null);
  const toasts = []; const loads = { n: 0 };
  const ctxDef = deferred();
  const win = { document: doc };
  const sandbox = { window: win, document: doc, setTimeout: tm.setTimeout, clearTimeout: tm.clearTimeout, Promise, console,
    showToast: (m, k) => toasts.push([m, k]),
    _rvFail: (a, e, fb) => fb,
    _loadOrderIdentityContext: () => { loads.n++; return opts.syncThrow ? (() => { throw new Error('sync'); })() : ctxDef.p; } };
  vm.createContext(sandbox);
  vm.runInContext(SETTLE_SRC, sandbox);
  const hasHelper = SEARCH_JS.includes('function _ofLoadIdentityContext(');
  vm.runInContext(extractFn(SEARCH_JS, '_ofSettleHold') + '\n' + (hasHelper ? extractFn(SEARCH_JS, '_ofLoadIdentityContext') : '') + '\nthis._f={hold:_ofSettleHold,ctx:typeof _ofLoadIdentityContext==="function"?_ofLoadIdentityContext:null};', sandbox);
  return { f: sandbox._f, main, tm, toasts, loads, ctxDef };
}

(async () => {
  // ═══ ① 배선 — 참여 명의 응답의 약속이 폼 본문 가림 목록에 들어간다 ═══
  await t('① 헬퍼 _ofLoadIdentityContext 가 있다(참여 명의 응답을 부르고, 실패해도 던지지 않는 약속을 돌려준다)', () => {
    assert.ok(/function _ofLoadIdentityContext\(/.test(SEARCH_JS), '헬퍼가 없다 — 참여 명의 응답이 가림 목록 밖에 있다');
  });

  await t('① initOrderFormMode: 참여 명의 응답의 약속을 _ofSettle 에 모아 _ofSettleHold 에 넘긴다', () => {
    const body = extractFn(SEARCH_JS, 'initOrderFormMode');
    assert.match(body, /_ofSettleHold\(\s*_ofSettle\s*\)/);
    assert.ok(/_ofSettle\w*\.push\(\s*_ofLoadIdentityContext\(\s*\)\s*\)/.test(body), '참여 명의 응답의 약속을 _ofSettle 에 모으지 않는다');
  });

  await t('① 가림에 넣는 것은 「미리보기가 아니고 공고 문맥이 있을 때」 부르던 그 자리 그대로(조건 불변)', () => {
    const body = extractFn(SEARCH_JS, 'initOrderFormMode');
    assert.ok(/if\s*\(!_PREVIEW_MODE\)\s*\{\s*if\s*\(_EMBED_CTX\)\s*\{(?:\s|\/\/[^\n]*)*_ofSettle\w*\.push\(\s*_ofLoadIdentityContext\(\s*\)\s*\)/.test(body),
      '!_PREVIEW_MODE → _EMBED_CTX 안에서 부르던 자리가 바뀌었다');
  });

  await t('① 요청 수 불변 — 참여 명의 응답은 폼 진입에서 한 번만 부른다(헬퍼 한 곳 · 직접 호출 없음)', () => {
    const body = extractFn(SEARCH_JS, 'initOrderFormMode');
    assert.strictEqual(body.split('_loadOrderIdentityContext(').length - 1, 0, 'initOrderFormMode 가 직접 부르면 헬퍼와 합쳐 두 번이 될 수 있다');
    const helper = extractFn(SEARCH_JS, '_ofLoadIdentityContext');
    assert.strictEqual(helper.split('_loadOrderIdentityContext(').length - 1, 1, '헬퍼는 한 번만 부른다');
    assert.ok(!/fetch\(|_ofPostJson\(|XMLHttpRequest/.test(helper), '헬퍼가 새 요청을 만든다');
  });

  await t('① 기존 가림 목록 4종은 그대로 모인다(제공정보·상품 고르기·옵션·내정보 안내) — 단일 가림 한 벌', () => {
    const body = extractFn(SEARCH_JS, 'initOrderFormMode');
    for (const fn of ['_loadProviderInfo', '_ofpLoad', '_loadReviewerOptionData', '_precheckProfileGateOnEntry'])
      assert.ok(new RegExp('_ofSettle\\w*\\.push\\([^;]*' + fn).test(body), fn + ' 약속을 모은다');
    assert.strictEqual((body.match(/_ofSettleHold\(/g) || []).length, 1, '가림은 한 번만 건다');
    assert.strictEqual((body.match(/const\s+_ofSettle\w*\s*=\s*\[\]/g) || []).length, 1);
  });

  // ═══ ② 실제 실행 — 가림이 참여 명의 응답까지 이어진다 ═══
  await t('② 다른 안내가 다 끝나도 참여 명의 응답이 안 왔으면 폼 본문은 아직 가려져 있다', async () => {
    const s = loadScene(); const other = deferred();
    assert.ok(s.f.ctx, '헬퍼 없음');
    s.f.hold([other.p, s.f.ctx()]);
    assert.ok(s.main._cls.has('rh-hold'), '걸자마자 가림');
    other.resolve(); await flush();
    assert.ok(s.main._cls.has('rh-hold'), '다른 안내만 끝났을 때(응답 대기 중) 풀리면 응답이 뒤늦게 끼어들어 주소 칸을 민다');
    s.ctxDef.resolve({ ok: true }); await flush();
    assert.ok(!s.main._cls.has('rh-hold'), '응답이 오면 보임');
  });

  await t('② 참여 명의 응답이 먼저 와도 다른 안내가 끝날 때까지 가림 — 종전 동작 그대로', async () => {
    const s = loadScene(); const other = deferred();
    assert.ok(s.f.ctx, '헬퍼 없음');
    s.f.hold([other.p, s.f.ctx()]);
    s.ctxDef.resolve({ ok: true }); await flush();
    assert.ok(s.main._cls.has('rh-hold'));
    other.resolve(); await flush();
    assert.ok(!s.main._cls.has('rh-hold'));
  });

  await t('② 응답이 실패해도(토스트 한 번 · 종전 문구) 가림은 풀린다 — 폼이 영영 안 보이는 막다른 길 없음', async () => {
    const s = loadScene();
    assert.ok(s.f.ctx, '헬퍼 없음');
    const p = s.f.ctx(); s.f.hold([p]);
    s.ctxDef.reject(new Error('boom')); await flush();
    assert.ok(!s.main._cls.has('rh-hold'));
    assert.strictEqual(s.toasts.length, 1, '실패 토스트는 종전처럼 한 번');
    assert.strictEqual(s.toasts[0][0], '참여 명의를 확인하지 못했습니다.');
    assert.strictEqual(s.toasts[0][1], 'error');
    await p;   // 헬퍼의 약속 자체도 던지지 않는다
  });

  await t('② 응답이 영영 안 와도 제한 시간(2.5초)에 보인다 — 늘리지 않는다(결정 476 완화 금지)', async () => {
    const s = loadScene();
    assert.ok(s.f.ctx, '헬퍼 없음');
    s.f.hold([s.f.ctx()]);
    await s.tm.advance(2400); assert.ok(s.main._cls.has('rh-hold'), '2.4초엔 아직');
    await s.tm.advance(200); assert.ok(!s.main._cls.has('rh-hold'), '2.6초엔 보임(CSS 안전장치 3초보다 먼저)');
  });

  await t('② 가림은 클래스 하나뿐 — 칸의 style(높이·여백 등 자리)을 건드리지 않는다(최종 화면 불변)', async () => {
    const s = loadScene(); assert.ok(s.f.ctx, '헬퍼 없음');
    s.f.hold([s.f.ctx()]); s.ctxDef.resolve(); await flush();   // fakeMain 이 style 접근을 던진다
    assert.ok(!s.main._cls.has('rh-hold'));
  });

  await t('② 도우미(layout-settle.js)가 없으면 가림 0 — 종전 그대로(옛 캐시)', () => {
    const src = extractFn(SEARCH_JS, '_ofSettleHold');
    const calls = []; const main = fakeMain();
    const c = { window: {}, document: { querySelector: () => main } };
    vm.createContext(c); vm.runInContext(src + '; this.f=_ofSettleHold;', c);
    c.f([Promise.resolve()]);
    assert.strictEqual(main._cls.size, 0); assert.strictEqual(calls.length, 0);
  });

  // ═══ ③ 최종 화면·배포 ═══
  await t('③ 칸 배치·칸 아이디는 그대로 — _EMBED_FORM_LAYOUT 을 올리지 않았다(결정 350: 배치가 바뀔 때만 올림)', () => {
    const m = /_EMBED_FORM_LAYOUT\s*=\s*(\d+)/.exec(SEARCH_JS);
    assert.ok(m, '_EMBED_FORM_LAYOUT 정의 없음');
    assert.strictEqual(Number(m[1]), 2, '이 변경은 칸 배치를 바꾸지 않는다');
  });

  await t('③ search.html 이 search-app.js 의 새 꼬리표(?v=…-ctxhold)를 실어 옛 캐시가 남지 않게 한다 · 도우미는 먼저 싣는다', () => {
    assert.ok(/js\/search-app\.js\?v=20261209-rverr-mask2-cls-sdlabel-ctxhold/.test(SEARCH_HTML), 'search-app.js ?v 를 올리지 않았다');
    const a = SEARCH_HTML.search(/<script src="js\/layout-settle\.js\?v=\d{8}-[a-z0-9-]+"><\/script>/);
    const b = SEARCH_HTML.indexOf('<script src="js/search-app.js');
    assert.ok(a > 0 && a < b, '도우미가 search-app.js 보다 먼저여야 한다');
  });

  console.log('\n' + passed + ' 통과 / ' + failed + ' 실패');
  if (failed) process.exit(1);
})().catch(e => { console.error(e); process.exit(1); });
