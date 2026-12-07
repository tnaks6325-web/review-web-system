/**
 * pwaUpdateNoticeContent.test.js — 결정 454 보강(2026-12-04): 「새 버전이 있어요」 알림을 화면 **내용** 비교로
 *
 * 사고: 알림은 화면 HTML 의 ETag/Last-Modified 를 비교했는데, 운영(Cloudflare Pages)은 HTML 에 둘 다 안 준다
 *       (`curl -sI https://review-web-system.pages.dev/` → HTTP/2 200 뿐) → 일반 배포에서 알림이 영영 안 떴다.
 * 고침: 표식 머리글이 없으면 같은 화면을 `cache:'no-store'` GET 해서, 처음 열린 화면의 DOM(= 앱이 안 바꾸는 속성·직접 쓴
 *       스크립트/스타일 글자)에 **없는** 항목(`<script src>`·`<link href>` 의 `?v=` 포함 주소, 직접 쓴 스크립트·스타일 글자 해시)이
 *       새로 받은 화면에 하나라도 있으면 알림. ETag 가 있으면 그 길이 1순위(HEAD).
 * 방법: 실제 pwa.js 를 vm 의 가짜 window/document/fetch 에 로드해 **실행**한다(문자열 대조만으로 끝내지 않는다).
 * 실행: node --test tests/pwaUpdateNoticeContent.test.js
 */
'use strict';
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FRONT = path.resolve(__dirname, '..', '..', 'frontend');
const PWA = fs.readFileSync(path.join(FRONT, 'js/pwa.js'), 'utf8');
const flush = () => new Promise((r) => setImmediate(r));
async function settle() { for (let i = 0; i < 8; i++) await flush(); }
const GAP = 11 * 60 * 1000;

/* ── 화면 모형: 같은 모형으로 「처음 열린 DOM」과 「서버가 주는 HTML 글자」를 둘 다 만든다 ── */
const page = (o = {}) => Object.assign({
  scripts: ['js/api.js?v=A1', 'js/pwa.js?v=P1'],      // <script src>
  links: ['css/app.css?v=C1'],                          // <link href>
  inline: ['var boot = 1;'],                            // 직접 쓴 <script>
  styles: ['body{margin:0}'],                           // 직접 쓴 <style>
}, o);
function htmlOf(p) {
  return '<!doctype html><html><head><meta charset="utf-8">' +
    p.links.map((h) => '<link rel="stylesheet" href="' + h + '">').join('') +
    p.styles.map((s) => '<style>' + s + '</style>').join('') +
    '</head><body><div id="app"></div>' +
    p.scripts.map((s) => '<script src="' + s + '"></script>').join('') +
    p.inline.map((s) => '<script>' + s + '</script>').join('') +
    '</body></html>';
}
function elsOf(p) {
  const el = (tagName, attrs, textContent) => ({ tagName, textContent: textContent || '', getAttribute: (k) => (k in attrs ? attrs[k] : null), hasAttribute: (k) => k in attrs });
  return [].concat(
    p.links.map((h) => el('LINK', { rel: 'stylesheet', href: h })),
    p.styles.map((s) => el('STYLE', {}, s)),
    p.scripts.map((s) => el('SCRIPT', { src: s })),
    p.inline.map((s) => el('SCRIPT', {}, s)));
}

// 진짜 브라우저의 DOMParser 흉내(htmlOf 가 만든 글자만 읽는다 — 진짜 DOMParser 는 Playwright 실측으로 따로 확인)
class FakeDOMParser {
  parseFromString(text) {
    const els = [];
    const re = /<(link)\b[^>]*href="([^"]*)"[^>]*>|<style>([\s\S]*?)<\/style>|<script(?: src="([^"]*)")?>([\s\S]*?)<\/script>/g;
    let m;
    while ((m = re.exec(text))) {
      const [, isLink, href, css, src, js] = m;      // 반복마다 새 값으로 붙잡는다(바깥 변수를 닫으면 마지막 값만 남는다)
      if (isLink) els.push({ tagName: 'LINK', textContent: '', getAttribute: (k) => (k === 'href' ? href : null) });
      else if (css !== undefined) els.push({ tagName: 'STYLE', textContent: css, getAttribute: () => null });
      else els.push({ tagName: 'SCRIPT', textContent: js, getAttribute: (k) => (k === 'src' ? (src === undefined ? null : src) : null) });
    }
    return { querySelectorAll: () => els };
  }
}
function run({ top = true, initial = page(), server, etag = null, readyState = 'complete', fetchImpl, parser = FakeDOMParser, noQuery = false } = {}) {
  const handlers = {}; const dhandlers = {}; const swHandlers = {};
  const calls = { fetch: [], reload: 0 };
  let now = 1_000_000;
  const intervals = [];
  const mk = (tag) => {
    const e = { tag, id: '', style: { cssText: '' }, children: [], attrs: {}, textContent: '', parentNode: null, handlers: {},
      setAttribute(k, v) { this.attrs[k] = v; }, appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
      addEventListener(ev, f) { this.handlers[ev] = f; }, remove() { if (this.parentNode) { this.parentNode.children = this.parentNode.children.filter((x) => x !== this); this.parentNode = null; } },
      getBoundingClientRect() { return { height: 0 }; } };
    return e;
  };
  const body = mk('body');
  const live = { els: elsOf(initial) };            // 앱이 나중에 DOM 에 더하는 것도 여기 넣을 수 있다
  const doc = { readyState, visibilityState: 'visible', body, head: mk('head'),
    createElement: mk,
    getElementById: (id) => { const f = (n) => { for (const c of n.children) { if (c.id === id) return c; const r = f(c); if (r) return r; } return null; }; return f(body); },
    querySelector: () => null,
    querySelectorAll: noQuery ? undefined : (sel) => (/script|link|style/.test(sel) ? live.els.slice() : []),
    addEventListener: (e, f) => { dhandlers[e] = f; } };
  const win = { addEventListener: (e, f) => { handlers[e] = f; }, matchMedia: () => ({ matches: true }), document: doc };
  const nav = { userAgent: 'Mozilla/5.0 (iPhone)', standalone: true,
    serviceWorker: { controller: {}, register: () => Promise.resolve(), addEventListener: (e, f) => { swHandlers[e] = f; }, getRegistration: () => Promise.resolve({ update: () => Promise.resolve() }) } };
  const loc = { pathname: '/campaign', href: 'https://x.pages.dev/campaign?id=7', search: '?id=7', reload: () => { calls.reload++; } };
  win.location = loc; win.navigator = nav; win.top = top ? win : {};
  const state = { server: server || initial, etag };
  const defaultFetch = async (url, init) => {
    calls.fetch.push({ url, init: init || {} });
    const method = (init && init.method) || 'GET';
    const headers = { get: (k) => (k.toLowerCase() === 'etag' ? state.etag : null) };
    if (method === 'HEAD') return { ok: true, status: 200, headers };
    return { ok: true, status: 200, headers, text: async () => htmlOf(state.server) };
  };
  const sb = { window: win, document: doc, navigator: nav, location: loc, fetch: fetchImpl ? (u, i) => { calls.fetch.push({ url: u, init: i || {} }); return fetchImpl(u, i); } : defaultFetch, console,
    setTimeout: (f) => { f(); return 1; }, setInterval: (f, ms) => { intervals.push({ f, ms }); return 1; }, clearTimeout() {}, Promise, Date: { now: () => now }, DOMParser: parser };
  vm.createContext(sb);
  vm.runInContext(PWA, sb, { filename: 'pwa.js' });
  const gets = () => calls.fetch.filter((c) => !c.init.method || c.init.method === 'GET');
  const heads = () => calls.fetch.filter((c) => c.init.method === 'HEAD');
  const back = async (ms = GAP) => { now += ms; dhandlers.visibilitychange && dhandlers.visibilitychange(); await settle(); };
  return { calls, gets, heads, live, state, doc, dhandlers, intervals, advance: (ms) => { now += ms; }, back, notice: () => doc.getElementById('iarev-update'),
    fire: () => { if (dhandlers.DOMContentLoaded) dhandlers.DOMContentLoaded(); if (handlers.load) handlers.load(); } };
}
const walk = (n, out = []) => { out.push(n); n.children.forEach((c) => walk(c, out)); return out; };

/* ═══ 새 배포가 있으면 알린다 (운영 = ETag 없음) ═══ */
test('U1 ETag 가 없어도: 화면이 쓰는 ?v= 가 바뀌었으면 돌아왔을 때 알림 — 같은 화면을 no-store GET 한 번 · 스스로 새로고침 0', async () => {
  const p = run({ server: page({ scripts: ['js/api.js?v=A2', 'js/pwa.js?v=P1'] }) }); await settle();
  assert.strictEqual(p.notice(), null, '열자마자 알림이 떴다');
  await p.back();
  const n = p.notice(); assert.ok(n, '새 버전 안내가 없다(운영에서 못 뜨던 그 사고)');
  assert.strictEqual(p.gets().length, 1, '내용 확인은 GET 한 번');
  assert.strictEqual(p.gets()[0].url, '/campaign', '쿼리(?id=7) 없이 이 화면 주소만');
  assert.strictEqual(p.gets()[0].init.cache, 'no-store');
  assert.strictEqual(p.calls.reload, 0, '스스로 새로고침했다');
  const all = walk(n);
  assert.match(all.map((e) => e.textContent).join('|'), /새 버전이 있어요/);
  assert.match(n.style.cssText, /z-index:\s*300\b/);
  const go = all.find((e) => /새로고침/.test(e.textContent) && e.handlers.click);
  assert.ok(go); go.handlers.click(); assert.strictEqual(p.calls.reload, 1);
});
test('U2 ?v= 는 그대로인데 화면 안에 직접 쓴 스크립트 글자만 바뀐 배포도 알린다(최근 커밋의 약 절반이 이런 배포)', async () => {
  const p = run({ server: page({ inline: ['var boot = 2;'] }) }); await settle();
  await p.back();
  assert.ok(p.notice(), '직접 쓴 스크립트만 바뀐 배포를 놓쳤다');
});
test('U3 직접 쓴 스타일 글자만 바뀐 배포도 · 새 <link> 가 생긴 배포도 알린다', async () => {
  const a = run({ server: page({ styles: ['body{margin:1px}'] }) }); await settle(); await a.back();
  assert.ok(a.notice(), '스타일만 바뀐 배포를 놓쳤다');
  const b = run({ server: page({ links: ['css/app.css?v=C1', 'css/new.css?v=N1'] }) }); await settle(); await b.back();
  assert.ok(b.notice(), '새 자산 링크를 놓쳤다');
});
test('U4 같은 배포면 조용하다 · 10분 안에는 다시 묻지 않는다', async () => {
  const p = run(); await settle();
  await p.back();
  assert.strictEqual(p.notice(), null, '같은 화면인데 알림이 떴다');
  assert.strictEqual(p.gets().length, 1);
  await p.back(60 * 1000);
  assert.strictEqual(p.gets().length, 1, '1분 만에 또 받았다(헛요청)');
});
test('U5 앱이 나중에 화면에 더한 스크립트·스타일은 오탐 재료가 아니다(기준에 더 있는 것은 무시)', async () => {
  const p = run(); await settle();
  p.live.els.push({ tagName: 'SCRIPT', textContent: 'window.__ext=1', getAttribute: () => null, hasAttribute: () => false });
  p.live.els.push({ tagName: 'STYLE', textContent: '.x{color:red}', getAttribute: () => null, hasAttribute: () => false });
  p.live.els.push({ tagName: 'SCRIPT', textContent: '', getAttribute: (k) => (k === 'src' ? 'https://ext/inject.js' : null), hasAttribute: (k) => k === 'src' });
  await p.back();
  assert.strictEqual(p.notice(), null, '앱·확장이 더한 요소 때문에 알림이 떴다');
});
test('U6 서버 글자 안의 줄바꿈 방식(CRLF)이 달라도 같은 글자로 본다', async () => {
  const p = run({ initial: page({ inline: ['a();\nb();'] }), server: page({ inline: ['a();\r\nb();'] }) }); await settle();
  await p.back();
  assert.strictEqual(p.notice(), null);
});

/* ═══ 조용해야 하는 곳 ═══ */
test('U7 확인이 실패하면(네트워크 오류·4xx/5xx·본문 못 읽음·우리 화면이 아닌 응답) 조용하다', async () => {
  const mkRes = (extra) => Object.assign({ ok: true, status: 200, headers: { get: () => null }, text: async () => htmlOf(page()) }, extra);
  const cases = {
    reject: () => Promise.reject(new TypeError('Failed to fetch')),
    notOk: (u, i) => Promise.resolve(i && i.method === 'HEAD' ? mkRes({}) : mkRes({ ok: false, status: 503, text: async () => '<html>err</html>' })),
    textThrows: (u, i) => Promise.resolve(i && i.method === 'HEAD' ? mkRes({}) : mkRes({ text: async () => { throw new Error('boom'); } })),
    notOurPage: (u, i) => Promise.resolve(i && i.method === 'HEAD' ? mkRes({}) : mkRes({ text: async () => '<html><body><form action="/login">공용 와이파이 로그인</form><script>var x=1</script></body></html>' })),
    empty: (u, i) => Promise.resolve(i && i.method === 'HEAD' ? mkRes({}) : mkRes({ text: async () => '' })),
    noResponse: () => Promise.resolve(undefined),
  };
  for (const [name, impl] of Object.entries(cases)) {
    const p = run({ fetchImpl: impl }); await settle(); await p.back();
    assert.strictEqual(p.notice(), null, name + ': 확인 실패를 새 버전으로 오해했다');
  }
});
test('U8 구매양식 틀(iframe) 안에서는 아무것도 받지 않는다 · 앞에 없을 때(hidden)도 안 받는다', async () => {
  const framed = run({ top: false, server: page({ inline: ['changed'] }) }); await settle(); await framed.back();
  assert.strictEqual(framed.calls.fetch.length, 0, '틀 안에서 서버를 불렀다');
  assert.strictEqual(framed.notice(), null);
  const p = run({ server: page({ inline: ['changed'] }) }); await settle();
  p.doc.visibilityState = 'hidden'; await p.back();
  assert.strictEqual(p.gets().length, 0, '뒤에 있는데 받았다');
  assert.strictEqual(p.notice(), null);
});
test('U9 화면 목록을 읽을 수 없는 환경(옛 브라우저)이면 내용 비교는 조용히 하지 않는다', async () => {
  const q = run({ server: page({ inline: ['changed'] }), noQuery: true }); await settle(); await q.back();
  assert.strictEqual(q.notice(), null);
  assert.strictEqual(q.gets().length, 0, '기준이 없는데 받았다(헛요청)');
  const d = run({ server: page({ inline: ['changed'] }), parser: null }); await settle(); await d.back();
  assert.strictEqual(d.notice(), null, 'DOMParser 가 없는데 알림');
  assert.strictEqual(d.gets().length, 0, 'DOMParser 가 없는데 받았다(헛요청)');
});

/* ═══ 닫기 · 주기 · ETag 우선 ═══ */
test('U10 [나중에]는 같은 배포로는 다시 안 뜨고, 그 뒤 또 새 배포면 다시 뜬다', async () => {
  const p = run({ server: page({ scripts: ['js/api.js?v=A2', 'js/pwa.js?v=P1'] }) }); await settle(); await p.back();
  const n = p.notice(); assert.ok(n);
  walk(n).find((e) => /나중에/.test(e.textContent) && e.handlers.click).handlers.click();
  assert.strictEqual(p.notice(), null);
  await p.back(); assert.strictEqual(p.notice(), null, '같은 배포로 또 떴다');
  p.state.server = page({ scripts: ['js/api.js?v=A3', 'js/pwa.js?v=P1'] });
  await p.back(); assert.ok(p.notice(), '그 뒤 새 배포인데 안 떴다');
});
test('U11 켜 둔 채로는 30분마다 확인한다(앞에 있을 때만)', async () => {
  const p = run({ server: page({ inline: ['changed'] }) }); await settle();
  const tick = p.intervals.find((i) => i.ms === 30 * 60 * 1000);
  assert.ok(tick, '30분 간격 확인이 없다');
  p.advance(31 * 60 * 1000); tick.f(); await settle();
  assert.ok(p.notice(), '30분 확인에서 못 알아챘다');
});
test('U12 표식(ETag)이 있으면 그 길이 1순위 — 같으면 내용을 받지 않고, 달라지면 받지 않고 알린다', async () => {
  const same = run({ etag: 'W/"1"', server: page({ inline: ['changed'] }) }); await settle(); await same.back();
  assert.strictEqual(same.gets().length, 0, 'ETag 가 있는데 내용을 받았다');
  assert.strictEqual(same.notice(), null, '표식이 같은데 알림이 떴다');
  const diff = run({ etag: 'W/"1"' }); await settle(); diff.state.etag = 'W/"2"'; await diff.back();
  assert.ok(diff.notice(), '표식이 바뀌었는데 알림이 없다');
  assert.strictEqual(diff.gets().length, 0);
  const none = run({ server: page({ inline: ['changed'] }) }); await settle(); await none.back();
  assert.strictEqual(none.heads().length, 1, '표식이 없는 호스트에서 확인마다 HEAD 를 또 보낸다(시작 때 한 번이면 충분)');
});
test('U13 화면이 아직 열리는 중이면 기준은 다 열린 뒤(DOMContentLoaded)에 잡는다', async () => {
  const p = run({ readyState: 'loading', server: page() });
  assert.ok(p.dhandlers.DOMContentLoaded, 'DOMContentLoaded 를 기다리지 않는다');
  p.doc.readyState = 'interactive';
  p.dhandlers.DOMContentLoaded(); if (p.dhandlers.load) p.dhandlers.load();
  await settle(); await p.back();
  assert.strictEqual(p.notice(), null);
});

/* ═══ 격리 ═══ */
test('U14 내용 비교도 pwa.js 맨 끝의 같은 따로 구분된 묶음 안에 있다 — 자동 새로고침 타이머 없음', () => {
  const i = PWA.indexOf('결정 454 — 새 배포 알림');
  assert.ok(i > 0);
  const tail = PWA.slice(PWA.lastIndexOf('/*', i));
  assert.match(tail, /cache:\s*'no-store'/);
  assert.ok(!/location\.reload\(\)\s*;?\s*\}\s*,\s*\d/.test(tail), '타이머로 자동 새로고침');
  assert.ok(/\}\)\(\);\s*$/.test(PWA), '파일 끝이 별도 IIFE 가 아니다');
  assert.ok(!/\bimport\(|XMLHttpRequest/.test(tail));
});
test('U15 pwa.js 를 싣는 4화면은 같은 새 ?v= — 옛 값(20261202-app-polish)이 남지 않는다', () => {
  const vs = new Set();
  for (const f of ['index', 'campaign', 'recruit', 'search']) {
    const m = /<script src="js\/pwa\.js\?v=([^"]+)"><\/script>/.exec(fs.readFileSync(path.join(FRONT, f + '.html'), 'utf8'));
    assert.ok(m, f + ' 에 pwa.js 가 없다'); vs.add(m[1]);
  }
  assert.strictEqual(vs.size, 1, '화면마다 ?v= 가 다르다: ' + [...vs]);
  assert.notStrictEqual([...vs][0], '20261202-app-polish', '?v= 를 안 올렸다(옛 pwa.js 가 캐시에서 나간다)');
});
