'use strict';
// 인앱 브라우저 안내 띠(#iarev-inapp-banner)가 나중에 끼어들어 화면 통째를 밀던 것(CLS) — 운영 `/campaign` `html>body>div.wrap` 0.243 × 94건/7일 ·
//   홈/로그인(index.html `#viewLogin`) 0.207 × 50건/7일. 결정 528(안 2 — 띠를 처음부터).
//   원인: pwa.js(body 맨 끝)의 띠가 DOMContentLoaded 에서 body 첫 자식으로 서는데, 그 전에 이미 그려진 화면이 띠 높이(≈166px)만큼 내려갔다.
//   방법: 띠를 만드는 코드 덩어리(pwa.js 의 IARC-INAPP-BANNER 구간) 사본을 campaign.html · index.html 의 `<body>` 바로 뒤 동기 script 로 둔다
//         → 띠가 본문보다 먼저 선다(가림 0 · 일반 방문자는 판정에서 바로 끝나 변화 0). 사본은 이 시험이 pwa.js 와 글자까지 같은지 대조한다(드리프트 가드).
// 실제 pwa.js · 실제 페이지의 script 를 vm 으로 실행한다. 옛 코드로 돌리려면 CIWH_FRONTEND_DIR=<옛 frontend 사본>.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const FE_DIR = process.env.CIWH_FRONTEND_DIR || path.join(__dirname, '..', '..', 'frontend');
const FE = p => { try { return fs.readFileSync(path.join(FE_DIR, p), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
const PAGES = { 'campaign.html': FE('campaign.html'), 'index.html': FE('index.html') };
const PWA = FE('js/pwa.js');
let passed = 0, failed = 0;
const t = async (n, f) => { try { await f(); passed++; console.log('PASS ' + n); } catch (e) { failed++; console.log('FAIL ' + n + '\n     ' + String(e && e.message || e).split('\n')[0]); } };

const BEGIN = '/* ═══ IARC-INAPP-BANNER:BEGIN';
const END = '/* ═══ IARC-INAPP-BANNER:END';
function pwaBlock() {   // BEGIN 줄 다음 줄부터 END 줄 앞 줄까지
  const i = PWA.indexOf(BEGIN), j = PWA.indexOf(END);
  if (i < 0 || j < i) return '';
  const from = PWA.indexOf('\n', i) + 1, to = PWA.lastIndexOf('\n', j);
  return PWA.slice(from, to).replace(/\s+$/, '');
}
function stubScript(html) {   // <body> 바로 뒤 첫 script
  const m = /<body[^>]*>(\s*)<script id="inapp-banner-first">([\s\S]*?)<\/script>/.exec(html);
  return m ? { ws: m[1], src: m[2] } : null;
}

// ── 가짜 문서(파서 흉내): body 는 처음엔 비어 있고, 화면 본문은 script 뒤에 붙는다 ──
function fakeEl(tag) {
  const el = {
    tagName: tag, id: '', style: {}, children: [], parent: null, _l: {}, textContent: '', innerHTML: '', removed: false, _q: {},
    appendChild(c) { c.parent = this; this.children.push(c); return c; },
    insertBefore(c, ref) { c.parent = this; const i = ref ? this.children.indexOf(ref) : -1; if (i < 0) this.children.push(c); else this.children.splice(i, 0, c); return c; },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); return c; },
    get firstChild() { return this.children[0] || null; },
    addEventListener(e, f) { (this._l[e] = this._l[e] || []).push(f); },
    querySelector(sel) { if (!this._q[sel]) { const m = /\.(\w+)/.exec(sel); if (m && !new RegExp('class="' + m[1] + '"').test(this.innerHTML)) return null; this._q[sel] = fakeEl('btn'); } return this._q[sel]; },
    remove() { this.removed = true; if (this.parent) { const i = this.parent.children.indexOf(this); if (i >= 0) this.parent.children.splice(i, 1); } },
    click() { (this._l.click || []).forEach(f => f()); },
    focus() {}, select() {},
  };
  return el;
}
// opt: ua · standalone · navStandalone · frame · throwsTop · noBody · readyState
function newWorld(opt) {
  opt = opt || {};
  const log = { hrefs: [], styles: [], dcl: [], session: {} };
  const head = fakeEl('head'), body = fakeEl('body');
  const doc = {
    readyState: opt.readyState || 'loading', head, body: opt.noBody ? null : body,
    createElement(tag) { const e = fakeEl(tag); if (tag === 'style') Object.defineProperty(e, 'textContent', { set(v) { log.styles.push(v); }, get() { return log.styles[log.styles.length - 1] || ''; } }); return e; },
    getElementById(id) { const f = list => { for (const c of list) { if (c.id === id) return c; const r = f(c.children || []); if (r) return r; } return null; }; return f(body.children); },
    addEventListener(e, f) { if (e === 'DOMContentLoaded') log.dcl.push(f); },
  };
  const loc = { _h: 'https://review-web-system.pages.dev/campaign.html?id=C1&r=ABC', get href() { return this._h; }, set href(v) { log.hrefs.push(v); } };
  const win = {
    document: doc, location: loc,
    navigator: { userAgent: opt.ua || '', serviceWorker: { register() { return Promise.resolve(); } }, standalone: !!opt.navStandalone },
    matchMedia: () => ({ matches: !!opt.standalone }),
    sessionStorage: { getItem: k => log.session[k] || null, setItem: (k, v) => { log.session[k] = String(v); } },
    addEventListener() {}, setTimeout() {}, setInterval() {}, Promise, encodeURIComponent,
  };
  win.window = win; win.self = win;
  if (opt.throwsTop) Object.defineProperty(win, 'top', { get() { throw new Error('SecurityError'); } });
  else win.top = opt.frame ? { other: 1 } : win;
  const ctx = vm.createContext(win);
  return { ctx, win, doc, head, body, log, run: (src, name) => vm.runInContext(src, ctx, { filename: name || 'x.js' }), banner: () => doc.getElementById('iarev-inapp-banner') };
}
const NAVER = 'Mozilla/5.0 (Linux; Android 13; SM-S918N; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/124 Mobile Safari/537.36 NAVER(inapp; search; 2000; 12.3.1; 13)';
const INSTA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7; wv) AppleWebKit/537.36 Chrome/124 Mobile Safari/537.36 Instagram 300.0.0.29.110 Android';
const FB = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 [FBAN/FBIOS;FBAV/450.0]';
const LINE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari Line/13.0.0';
const DAUM = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/124 Mobile Safari/537.36 DaumApps/5.0';
const BAND = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/124 Mobile Safari/537.36 BAND/12.0.0';
const KAKAO = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/124 Mobile Safari/537.36 KAKAOTALK 2410000';
const CHROME = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Mobile Safari/537.36';
const SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';

(async () => {
  for (const [page, html] of Object.entries(PAGES)) {
    await t(`① ${page} 배선: <body> 바로 뒤 첫 줄이 동기 script(id=inapp-banner-first) — 본문 div·다른 script 보다 앞 · async/defer/src/type 없음 · 하나뿐`, () => {
      assert.ok(/<body[^>]*>\s*<script id="inapp-banner-first">/.test(html), '<body> 바로 뒤에 띠 script 가 없다');
      assert.strictEqual(html.split('id="inapp-banner-first"').length, 2, '띠 script 가 하나여야 한다');
      const after = /<body[^>]*>([\s\S]*)/.exec(html)[1];
      assert.ok(after.indexOf('inapp-banner-first') < after.indexOf('<div'), '본문 div 보다 앞');
      assert.strictEqual(after.indexOf('<script'), after.indexOf('<script id="inapp-banner-first">'), '다른 script 보다 앞');
    });
    await t(`② ${page} 옛 가림(inapp-wrap-hold · div.wrap 가림)은 없다 — 아무것도 가리지 않는다`, () => {
      assert.ok(!/inapp-wrap-hold/.test(html), '옛 가림 script 가 남아 있다');
    });
    await t(`③ ${page} 요청 0 — 띠 script 에 fetch·XMLHttpRequest·sendBeacon·새 script/link/img 만들기 없음`, () => {
      const s = stubScript(html); assert.ok(s, '띠 script 없음');
      assert.ok(!/\bfetch\s*\(|XMLHttpRequest|sendBeacon|createElement\s*\(\s*['"](script|link|img)/.test(s.src), '새 요청');
    });
    await t(`④ ${page} 드리프트 가드 — 띠 script 내용이 pwa.js 의 IARC-INAPP-BANNER 구간과 글자까지 같다(판정·CSS·글·단추 동작 한 출처)`, () => {
      const s = stubScript(html), b = pwaBlock();
      assert.ok(s && b, '구간을 못 읽음');
      assert.ok(b.length > 1500, 'pwa.js 구간이 너무 짧다(판정·CSS·단추가 다 들어 있어야 한다)');
      assert.strictEqual(s.src.trim(), b.trim(), '띠 script 가 pwa.js 구간과 다르다');
    });
    for (const [name, ua] of [['네이버앱', NAVER], ['인스타', INSTA], ['페이스북', FB], ['라인', LINE], ['다음', DAUM], ['밴드', BAND]]) {
      await t(`⑤ ${page} · ${name}: script 가 도는 순간(본문 파싱 전) 띠가 body 맨 앞에 서 있다 — DOMContentLoaded 를 기다리지 않는다`, () => {
        const w = newWorld({ ua }), s = stubScript(html);
        assert.ok(s, '띠 script 없음');
        w.run(s.src, 'stub');
        const b = w.banner(); assert.ok(b, '띠가 안 섰다');
        assert.strictEqual(w.body.children[0], b, '띠가 body 첫 자식이 아니다');
        assert.strictEqual(w.log.dcl.length, 0, 'DOMContentLoaded 를 기다린다');
        assert.strictEqual(w.log.styles.length, 1);
        w.body.appendChild(fakeEl('page-content'));                       // 이후 파싱되는 화면 본문 = 띠 뒤
        assert.strictEqual(w.body.children[0], b);
      });
    }
  }
  for (const [name, o] of [['일반 크롬', { ua: CHROME }], ['사파리', { ua: SAFARI }], ['카카오톡(외부 이동)', { ua: KAKAO }], ['설치 앱(display-mode)', { ua: NAVER, standalone: true }],
    ['설치 앱(navigator.standalone)', { ua: INSTA, navStandalone: true }], ['틀 안', { ua: NAVER, frame: true }], ['교차 출처 틀(top 읽기 예외)', { ua: NAVER, throwsTop: true }]]) {
    await t(`⑥ ${name}: 띠 script 는 아무것도 안 만든다(CSS·띠·이동 0) · 던지지 않는다`, () => {
      for (const html of Object.values(PAGES)) {
        const w = newWorld(o), s = stubScript(html); assert.ok(s, '띠 script 없음');
        w.run(s.src, 'stub');
        assert.strictEqual(w.banner(), null); assert.strictEqual(w.log.styles.length, 0); assert.strictEqual(w.body.children.length, 0); assert.deepStrictEqual(w.log.hrefs, []);
      }
    });
  }
  await t('⑦ 띠 script 가 먼저 돌고 pwa.js 가 나중에 돌아도 띠·CSS 는 하나 · 닫은 띠는 다시 안 뜬다', () => {
    for (const html of Object.values(PAGES)) {
      const s = stubScript(html); assert.ok(s, '띠 script 없음');
      const w = newWorld({ ua: NAVER });
      w.run(s.src, 'stub');
      const b = w.banner();
      w.body.appendChild(fakeEl('page-content'));
      w.doc.readyState = 'interactive';
      w.run(PWA, 'pwa.js');
      assert.strictEqual(w.body.children.filter(c => c.id === 'iarev-inapp-banner').length, 1, '띠가 둘');
      assert.strictEqual(w.log.styles.length, 1, 'CSS 가 둘');
      b.querySelector('.x').click();
      assert.ok(b.removed && !w.banner(), '× 로 닫히지 않는다');
      w.run(PWA, 'pwa.js again');
      assert.strictEqual(w.banner(), null, '닫은 띠가 다시 떴다');
      assert.deepStrictEqual(w.log.hrefs, []);
    }
  });
  await t('⑧ 안드로이드 인앱은 [브라우저로 열기](intent 이동)가 있고 아이폰은 없다 · 띠 문구·닫기 ×·링크 복사 · CSS(흐름 안·안전 영역)는 종전 그대로', () => {
    const s = stubScript(PAGES['campaign.html']); assert.ok(s, '띠 script 없음');
    const a = newWorld({ ua: NAVER }); a.run(s.src); const ab = a.banner();
    assert.ok(/기본 브라우저에서 열어주세요/.test(ab.innerHTML) && /aria-label="닫기"/.test(ab.innerHTML) && /링크 복사/.test(ab.innerHTML));
    assert.ok(/class="open"/.test(ab.innerHTML), '안드로이드는 열기 단추');
    ab.querySelector('.open').click();
    assert.deepStrictEqual(a.log.hrefs, ['intent://review-web-system.pages.dev/campaign.html?id=C1&r=ABC#Intent;scheme=https;package=com.android.chrome;end']);
    const i = newWorld({ ua: FB }); i.run(s.src);
    assert.ok(!/class="open"/.test(i.banner().innerHTML), '아이폰엔 열기 단추 없음');
    const css = a.log.styles[0];
    assert.ok(/#iarev-inapp-banner\{position:relative;/.test(css) && !/position:\s*fixed/.test(css) && /env\(safe-area-inset-top\)/.test(css), '띠 CSS 종전 그대로');
  });
  await t('⑨ 카카오톡: 띠 script 는 이동하지 않고, pwa.js 가 종전대로 1회만 외부 이동(주소 통째 · 가드 키) · 띠 없음', () => {
    const s = stubScript(PAGES['campaign.html']); assert.ok(s, '띠 script 없음');
    const w = newWorld({ ua: KAKAO }); w.run(s.src); assert.deepStrictEqual(w.log.hrefs, []);
    w.run(PWA, 'pwa.js');
    assert.deepStrictEqual(w.log.hrefs, ['kakaotalk://web/openExternal?url=' + encodeURIComponent('https://review-web-system.pages.dev/campaign.html?id=C1&r=ABC')]);
    assert.strictEqual(w.log.session.iarev_kakao_escaped, '1'); assert.strictEqual(w.banner(), null);
    w.run(PWA, 'pwa.js 2');
    assert.strictEqual(w.log.hrefs.length, 1, '두 번째는 가드로 안 한다');
  });
  await t('⑩ 띠 script 가 없는 화면(search·recruit — pwa.js 만 싣는 곳)은 pwa.js 만으로 띠가 선다(body 가 있으면 바로 · 없으면 DOMContentLoaded)', () => {
    const a = newWorld({ ua: INSTA }); a.run(PWA, 'pwa.js'); assert.ok(a.banner(), 'pwa.js 만으로 안 섰다'); assert.strictEqual(a.body.children[0], a.banner());
    const b = newWorld({ ua: INSTA, noBody: true }); b.run(PWA, 'pwa.js'); assert.ok(b.log.dcl.length >= 1, 'body 가 없으면 DOMContentLoaded 를 기다려야 한다');
  });
  await t('⑪ pwa.js 를 싣는 4화면은 같은 ?v= — 이번 변경으로 올렸다(옛 20261204-update-content 가 남지 않는다)', () => {
    const vs = new Set();
    for (const f of ['campaign.html', 'index.html', 'search.html', 'recruit.html']) {
      const m = /<script src="js\/pwa\.js(\?v=[^"]+)"><\/script>/.exec(FE(f)); assert.ok(m, f + ' 에 pwa.js 가 없다'); vs.add(m[1]);
    }
    assert.strictEqual(vs.size, 1, '화면마다 ?v= 가 다르다: ' + [...vs]);
    assert.notStrictEqual([...vs][0], '?v=20261204-update-content', '?v= 를 안 올렸다(옛 pwa.js 가 캐시에서 나간다)');
  });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
