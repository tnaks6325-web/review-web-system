/**
 * inappBannerTopOnly.test.js — 결정 453 (남은화면 점검 B-M1)
 *
 * ★★ 사고: 인스타·네이버앱 등 인앱 브라우저에서 공고 화면(campaign.html)의 [참여하기] 뒤 구매양식 틀(iframe =
 *   search.html?embed=1)이 열리면, pwa.js 의 「기본 브라우저에서 열어주세요」 띠가 틀 안 맨 아래에 고정(position:fixed;bottom:0)돼
 *   [구매양식 제출] 버튼을 그대로 덮었다. 카카오톡 앱에서는 같은 코드가 틀 안에서 외부 브라우저 이동(kakaotalk://web/openExternal)을 시도했다.
 *   정작 바깥 공고 화면(campaign.html)은 pwa.js 를 싣지 않아 안내가 없었다.
 *
 * 고침: ① pwa.js 는 맨 위 화면(window.top === window)에서만 띠·카카오 이동을 한다(틀 안·판정 예외 = 아무것도 안 함, 서비스워커 등록은 그대로)
 *       ② 띠는 화면 맨 위 흐름 안(고정 아님) — 어떤 단추도 덮지 않는다 · 닫는 ×는 40px 이상 ③ campaign.html 도 pwa.js 를 싣는다.
 *
 * 실행: node tests/inappBannerTopOnly.test.js   (vm 으로 실제 pwa.js 를 가짜 window/document 에 로드)
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..');
const PWA = fs.readFileSync(path.join(ROOT, 'frontend/js/pwa.js'), 'utf8');
let n = 0, failed = 0;
const test = (name, fn) => {
  try { fn(); n++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.log('  ✗ ' + name + '\n      → ' + String(e.message).split('\n')[0]); }
};

const UA = {
  insta: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 300.0.0',
  naver: 'Mozilla/5.0 (Linux; Android 13; SM-S918N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36 NAVER(inapp; search; 1000; 12.0)',
  kakao: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 KAKAOTALK 10.0.0',
  safari: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
};

function fakeEl(tag) {
  const el = {
    tagName: tag, id: '', style: {}, children: [], _listeners: {}, textContent: '', innerHTML: '', removed: false,
    appendChild(c) { this.children.push(c); return c; },
    insertBefore(c, ref) { const i = ref ? this.children.indexOf(ref) : -1; if (i < 0) this.children.push(c); else this.children.splice(i, 0, c); return c; },
    prepend(c) { this.children.unshift(c); },
    get firstChild() { return this.children[0] || null; },
    addEventListener(t, f) { (this._listeners[t] = this._listeners[t] || []).push(f); },
    querySelector() { return fakeEl('stub'); },
    remove() { this.removed = true; },
  };
  return el;
}

/** frameMode: 'top' | 'frame' | 'throws'(교차 출처 틀 흉내 — window.top 읽기가 예외) */
function run(ua, frameMode, opts = {}) {
  const log = { hrefs: [], styles: [], swRegistered: 0, session: {} };
  const body = fakeEl('body');
  body.appendChild(fakeEl('existing-page-content'));       // 화면 본문이 이미 있다 — 띠가 맨 위인지 맨 아래인지 가른다
  const head = fakeEl('head');
  const document = {
    readyState: 'complete', head, body,
    createElement(tag) { const e = fakeEl(tag); if (tag === 'style') { Object.defineProperty(e, 'textContent', { set(v) { log.styles.push(v); }, get() { return log.styles[log.styles.length - 1] || ''; } }); } return e; },
    getElementById(id) { const f = (list) => { for (const c of list) { if (c.id === id) return c; const r = f(c.children || []); if (r) return r; } return null; }; return f(body.children); },
    addEventListener() {},
  };
  const location = {
    search: opts.search || '', _href: 'https://review-web-system.pages.dev/campaign.html?id=C1&r=ABC',
    get href() { return this._href; },
    set href(v) { log.hrefs.push(v); },
  };
  const win = {
    document, location,
    navigator: { userAgent: ua, serviceWorker: { register() { log.swRegistered++; return Promise.resolve(); } }, standalone: !!opts.standalone },
    matchMedia: () => ({ matches: false }),
    sessionStorage: { getItem: (k) => log.session[k] || null, setItem: (k, v) => { log.session[k] = String(v); } },
    addEventListener(t, f) { if (t === 'load') f(); },
    setTimeout() {},
  };
  win.window = win;
  win.self = win;
  if (frameMode === 'top') win.top = win;
  else if (frameMode === 'frame') win.top = { fake: 'parent window' };
  else Object.defineProperty(win, 'top', { get() { throw new Error('SecurityError: Blocked a frame from accessing a cross-origin frame.'); } });
  win.sessionStorage = win.sessionStorage; win.Promise = Promise; win.encodeURIComponent = encodeURIComponent;
  const ctx = vm.createContext(win);   // 전역 = window 그 자체(window.top 읽기 예외도 그대로 전달)
  vm.runInContext(PWA, ctx, { filename: 'pwa.js' });
  return { log, body, banner: document.getElementById('iarev-inapp-banner') };
}

console.log('inappBannerTopOnly');

/* ── 틀(iframe) 안: 띠·이동 0, 서비스워커 등록은 그대로 ── */
for (const [name, ua] of [['인스타', UA.insta], ['네이버앱', UA.naver]]) {
  test(`${name} · 틀 안 — 띠가 생기지 않는다(구매양식 [제출]을 못 덮는다) · 서비스워커 등록은 그대로`, () => {
    const r = run(ua, 'frame');
    assert.strictEqual(r.banner, null, '틀 안에 띠가 떴다');
    assert.strictEqual(r.log.styles.length, 0, '틀 안에 띠 CSS 가 들어갔다');
    assert.strictEqual(r.log.hrefs.length, 0);
    assert.strictEqual(r.log.swRegistered, 1);
  });
}
test('카카오톡 · 틀 안 — 외부 브라우저 이동을 시도하지 않는다(참여 열쇠가 든 틀 주소를 안 보낸다) · 가드 키도 안 세운다', () => {
  const r = run(UA.kakao, 'frame');
  assert.deepStrictEqual(r.log.hrefs, []);
  assert.strictEqual(r.log.session.iarev_kakao_escaped, undefined, '틀 안에서 세션 가드가 소모됐다(바깥 화면의 1회 이동을 빼앗는다)');
  assert.strictEqual(r.banner, null);
  assert.strictEqual(r.log.swRegistered, 1);
});
test('교차 출처 틀 흉내(window.top 읽기가 예외) — 틀로 접는다(fail-closed: 모르면 띠·이동 0)', () => {
  for (const ua of [UA.insta, UA.naver, UA.kakao]) {
    const r = run(ua, 'throws');
    assert.strictEqual(r.banner, null);
    assert.deepStrictEqual(r.log.hrefs, []);
  }
});

/* ── 맨 위 화면: 종전 안내 그대로, 단 띠는 맨 위 흐름 안 ── */
for (const [name, ua] of [['인스타', UA.insta], ['네이버앱', UA.naver]]) {
  test(`${name} · 맨 위 화면 — 띠가 뜬다 · 화면 맨 앞 줄에 끼워진다(맨 아래 고정이 아니다)`, () => {
    const r = run(ua, 'top');
    assert.ok(r.banner, '맨 위 화면에는 안내가 떠야 한다');
    assert.strictEqual(r.body.children[0], r.banner, '띠가 본문 맨 앞이 아니다');
    const css = r.log.styles.join('\n');
    assert.ok(!/position:\s*fixed/.test(css), '띠가 화면에 고정돼 있다 — 아래 단추를 덮는다');
    assert.ok(!/bottom:\s*0/.test(css), '띠가 맨 아래에 붙어 있다');
    assert.ok(/#iarev-inapp-banner\s*\{[^}]*position:\s*relative/.test(css) || !/#iarev-inapp-banner\s*\{[^}]*position:/.test(css), '띠는 흐름 안(relative/static)이어야 한다');
    assert.deepStrictEqual(r.log.hrefs, []);
  });
}
test('띠 문구는 종전 그대로 · 닫기 ×는 누르는 칸 40px 이상', () => {
  const r = run(UA.insta, 'top');
  const html = r.banner.innerHTML;
  assert.ok(html.includes('기본 브라우저에서 열어주세요'));
  assert.ok(html.includes('링크 복사'));
  assert.ok(html.includes('aria-label="닫기"'));
  const css = r.log.styles.join('\n');
  const x = css.match(/#iarev-inapp-banner \.x\{([^}]*)\}/);
  assert.ok(x, '× 규칙이 없다');
  const num = (re) => { const m = x[1].match(re); return m ? parseFloat(m[1]) : 0; };
  assert.ok(num(/min-width:\s*(\d+)px/) >= 40 && num(/min-height:\s*(\d+)px/) >= 40, '× 누르는 칸이 40px 보다 작다: ' + x[1]);
});
test('카카오톡 · 맨 위 화면 — 종전대로 외부 브라우저로 이동 1회(현재 주소 통째로, ?r=CODE 보존) · 띠는 없음 · 두 번째는 가드로 안 함', () => {
  const r = run(UA.kakao, 'top');
  assert.strictEqual(r.log.hrefs.length, 1);
  assert.strictEqual(r.log.hrefs[0], 'kakaotalk://web/openExternal?url=' + encodeURIComponent('https://review-web-system.pages.dev/campaign.html?id=C1&r=ABC'));
  assert.strictEqual(r.log.session.iarev_kakao_escaped, '1');
  assert.strictEqual(r.banner, null);
});
test('일반 사파리 · 맨 위 화면 — 띠·이동 없음 / 설치한 앱(standalone) — 띠·이동 없음', () => {
  assert.strictEqual(run(UA.safari, 'top').banner, null);
  assert.strictEqual(run(UA.insta, 'top', { standalone: true }).banner, null);
  assert.deepStrictEqual(run(UA.kakao, 'top', { standalone: true }).log.hrefs, []);
});

/* ── 정적: 싣는 화면 전수 ── */
test('pwa.js 를 싣는 화면은 index·recruit·search·campaign 4곳이고 모두 같은 ?v= 로 싣는다(헤더 no-cache 라도 옛 사본 방지)', () => {
  const fe = path.join(ROOT, 'frontend');
  const loads = fs.readdirSync(fe).filter((f) => f.endsWith('.html')).map((f) => [f, fs.readFileSync(path.join(fe, f), 'utf8').match(/<script src="js\/pwa\.js(\?v=[^"]+)?"><\/script>/)]).filter((x) => x[1]);
  assert.deepStrictEqual(loads.map((x) => x[0]).sort(), ['campaign.html', 'index.html', 'recruit.html', 'search.html']);
  const vs = new Set(loads.map((x) => x[1][1]));
  assert.strictEqual(vs.size, 1, '화면마다 ?v= 가 다르다: ' + [...vs]);
  assert.ok(/^\?v=\d{8}-/.test([...vs][0]), '?v= 가 없거나 날짜 모양이 아님: ' + [...vs]);   // 4화면이 같은 값이면 됨(값 자체는 배포마다 올라간다 — 결정 454 보강)
});
test('틀로 끼우는 곳 = campaign.html 의 구매양식 틀(search.html?embed=1)뿐 — pwa.js 의 맨 위 판정 한 곳이 전부 덮는다', () => {
  assert.ok(/window\.top\s*===\s*window/.test(PWA), 'pwa.js 에 맨 위 화면 판정이 없다');
  assert.ok(/try\s*\{[^}]*window\.top\s*===\s*window[^}]*\}\s*catch/.test(PWA), '교차 출처 예외 처리가 없다');
  const camp = fs.readFileSync(path.join(ROOT, 'frontend/campaign.html'), 'utf8');
  assert.ok(/<iframe id="orderFrame"/.test(camp));
});

console.log(`\n${n} passed, ${failed} failed`);
if (failed) process.exit(1);
