'use strict';
// 공고 화면(campaign.html) 맨 위 인앱 안내 띠가 나중에 끼어들어 화면 통째(div.wrap)를 밀던 것(CLS) — 운영 `html>body>div.wrap` 0.243 × 94건/7일.
//   원인: pwa.js(body 맨 끝 동기 script)의 인앱 안내 띠가 DOMContentLoaded 에서 body 첫 자식으로 서는데, 그 전에 공고 화면이 이미 그려져 있다.
//   방법: 띠가 설 사람(pwa.js 와 같은 판정)만 div.wrap 을 DOMContentLoaded 직후 한 틱까지(최대 2.5초) 자리 그대로(visibility) 가렸다가 보인다
//         — 같은 DOMContentLoaded 안에서 띠가 먼저 서므로 그 사이 그림이 없다. 일반 브라우저 = 가림 0.
// 진짜 js/layout-settle.js 와 campaign.html 의 앞 인라인 script 를 vm 으로 실제 실행해 확인한다.
// 옛 코드로 돌리려면 CIWH_FRONTEND_DIR=<옛 frontend 사본>.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const FE_DIR = process.env.CIWH_FRONTEND_DIR || path.join(__dirname, '..', '..', 'frontend');
const FE = p => { try { return fs.readFileSync(path.join(FE_DIR, p), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
const CAMP = FE('campaign.html');
const SETTLE_SRC = FE('js/layout-settle.js');
const PWA = FE('js/pwa.js');
let passed = 0, failed = 0;
const t = async (n, f) => { try { await f(); passed++; console.log('PASS ' + n); } catch (e) { failed++; console.log('FAIL ' + n + '\n     ' + String(e && e.message || e).split('\n')[0]); } };

function holdScript() {
  const m = /<script id="inapp-wrap-hold">([\s\S]*?)<\/script>/.exec(CAMP);
  return m ? m[1] : '';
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
// 가짜 칸 — 클래스만 만질 수 있다(style 을 건드리면 던진다 = 「자리·높이를 바꾸지 않는다」)
function fakeWrap() {
  const cls = new Set(); const log = [];
  return { classList: { add: c => { cls.add(c); log.push('+' + c); }, remove: c => { cls.delete(c); log.push('-' + c); }, contains: c => cls.has(c) }, _cls: cls, log,
    get style() { throw new Error('style 을 건드렸다 — 가림은 클래스(visibility) 하나여야 한다'); } };
}
// opt: ua · standalone(matchMedia) · navStandalone · notTop · readyState · noHelper · matchMediaThrows · noWrap
function run(opt) {
  opt = opt || {};
  const tm = fakeTimers(), wrap = fakeWrap(), dclListeners = [], events = [];
  const win = {};
  win.window = win; win.top = opt.notTop ? {} : win;
  win.navigator = { userAgent: opt.ua || '', standalone: !!opt.navStandalone };
  win.matchMedia = opt.matchMediaThrows ? () => { throw new Error('mm'); } : () => ({ matches: !!opt.standalone });
  const doc = { readyState: opt.readyState || 'loading', head: { appendChild() {} }, createElement: () => ({ setAttribute() {} }), getElementById: () => null,
    querySelector: s => (opt.noWrap ? null : (/div\.wrap|\.wrap/.test(s) ? wrap : null)),
    addEventListener: (e, f) => { if (e === 'DOMContentLoaded') dclListeners.push(f); } };
  win.document = doc;
  const ctx = Object.assign(win, { setTimeout: tm.setTimeout, clearTimeout: tm.clearTimeout, Promise, console, navigator: win.navigator, document: doc });
  vm.createContext(ctx);
  if (!opt.noHelper) vm.runInContext(SETTLE_SRC, ctx);
  const src = holdScript();
  let err = null;
  if (src) { try { vm.runInContext(src, ctx); } catch (e) { err = e; } }
  // pwa.js 가 나중에(body 맨 끝) 자기 DOMContentLoaded 듣는 이를 등록한다 — 띠가 서는 순간 = 이 듣는 이가 도는 순간
  const ours = dclListeners.length;
  dclListeners.push(() => { events.push('banner'); wrap.log.push('banner'); });
  return { wrap, tm, err, src, ours, fireDCL: () => { for (const f of dclListeners.slice()) f(); events.push('dclDone'); doc.readyState = 'interactive'; }, events };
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
  await t('① 배선: div.wrap 바로 안쪽에 앞 인라인 script(id=inapp-wrap-hold) · 도우미(layout-settle.js)는 head 에서 먼저 불러온다', () => {
    const iw = CAMP.indexOf('<div class="wrap">'), is = CAMP.indexOf('<script id="inapp-wrap-hold">'), ih = CAMP.indexOf('js/layout-settle.js');
    assert.ok(iw > 0 && ih > 0 && ih < iw, '도우미 script 가 wrap 보다 앞');
    assert.ok(is > iw, 'script 가 wrap 열린 뒤');
    assert.ok(is < CAMP.indexOf('<div class="hd">'), '머리글(.hd)보다 앞 — 첫 그림 전에 가림이 걸린다');
  });
  await t('② 요청 0 — 앞 script 에 fetch·XMLHttpRequest·sendBeacon·새 script/link 만들기 없음', () => {
    const s = holdScript(); assert.ok(s, 'script 없음');
    assert.ok(!/\bfetch\s*\(|XMLHttpRequest|sendBeacon|createElement\s*\(\s*['"](script|link|img)/.test(s), '새 요청');
  });
  for (const [name, ua] of [['네이버앱', NAVER], ['인스타', INSTA], ['페이스북', FB], ['라인', LINE], ['다음', DAUM], ['밴드', BAND]]) {
    await t('③ ' + name + ' 인앱: wrap 을 가렸다가 DOMContentLoaded 에서 띠가 선 **다음** 한 틱 뒤에 보인다', async () => {
      const r = run({ ua }); assert.ok(!r.err, r.err && r.err.message);
      assert.ok(r.wrap._cls.has('rh-hold'), '가림이 걸려야 한다');
      r.fireDCL();
      assert.ok(r.wrap._cls.has('rh-hold'), 'DOMContentLoaded 안에서는 아직 가림(띠가 선 뒤 한 틱 더)');
      assert.deepStrictEqual(r.events, ['banner', 'dclDone']);
      await r.tm.advance(1);
      assert.ok(!r.wrap._cls.has('rh-hold'), '한 틱 뒤 풀림');
      assert.deepStrictEqual(r.wrap.log, ['+rh-hold', 'banner', '-rh-hold']);
    });
  }
  for (const [name, o] of [['일반 크롬', { ua: CHROME }], ['사파리', { ua: SAFARI }], ['카카오톡(외부로 이동 — 띠 없음)', { ua: KAKAO }],
    ['설치 앱(display-mode standalone)', { ua: NAVER, standalone: true }], ['설치 앱(navigator.standalone)', { ua: INSTA, navStandalone: true }],
    ['틀 안(top 아님)', { ua: NAVER, notTop: true }], ['이미 파싱 끝(readyState)', { ua: NAVER, readyState: 'interactive' }],
    ['도우미 없음(옛 캐시)', { ua: NAVER, noHelper: true }], ['wrap 없음', { ua: NAVER, noWrap: true }]]) {
    await t('④ ' + name + ': 가림 0 · 던지지 않음', () => {
      const r = run(o); assert.ok(r.src, 'script 없음'); assert.ok(!r.err, r.err && r.err.message);
      assert.ok(!r.wrap._cls.has('rh-hold') && r.wrap.log.length === 0, '가림이 걸리면 안 된다');
    });
  }
  await t('⑤ 판정 도중 예외(matchMedia 가 던짐) = 가림 0 · 던지지 않음(fail-open)', () => {
    const r = run({ ua: NAVER, matchMediaThrows: true }); assert.ok(r.src); assert.ok(!r.err);
    assert.ok(!r.wrap._cls.has('rh-hold'));
  });
  await t('⑥ DOMContentLoaded 가 안 와도 2.5초에 풀린다(제한) · 그 전엔 가림 유지', async () => {
    const r = run({ ua: INSTA }); assert.ok(r.wrap._cls.has('rh-hold'));
    await r.tm.advance(2400); assert.ok(r.wrap._cls.has('rh-hold'), '2.4초엔 아직');
    await r.tm.advance(200); assert.ok(!r.wrap._cls.has('rh-hold'), '2.5초 뒤 풀림');
  });
  await t('⑦ 가림은 클래스 하나(rh-hold) — style 접근 0 · 듣는 이는 DOMContentLoaded 1개(pwa.js 보다 앞에 등록)', () => {
    const r = run({ ua: NAVER }); assert.ok(!r.err, r.err && r.err.message);
    assert.strictEqual(r.ours, 1, 'DOMContentLoaded 듣는 이 1개');
  });
  await t('⑧ 드리프트 가드 — 인앱 판정 정규식이 pwa.js 와 글자까지 같다(사본 1곳)', () => {
    const lits = s => (s.match(/\/(?:\\.|[^\/\n\\])+\/[gi]*/g) || []);
    const pwaBlock = (/var isOtherInApp =([\s\S]*?);\n/.exec(PWA) || [])[1] || '';
    const mine = holdScript();
    const a = lits(pwaBlock).filter(x => /i$/.test(x)), b = lits(mine).filter(x => /\/i$/.test(x) && !/standalone/.test(x));
    assert.ok(a.length >= 6, 'pwa.js 판정 정규식을 못 읽음');
    for (const x of a) assert.ok(b.includes(x), '앞 script 에 pwa.js 정규식이 없음: ' + x);
    assert.ok(/KAKAOTALK/i.test(mine) && (/var isKakao = \/KAKAOTALK\/i\.test\(ua\)/.test(PWA)), '카카오 판정 동일');
    assert.ok(/display-mode: standalone/.test(mine) && /navigator\.standalone === true/.test(mine), '설치 앱 판정 동일');
  });
  await t('⑨ pwa.js 무변경 보증 — 띠는 여전히 DOMContentLoaded 에서 body 첫 자식으로 선다(앞 script 의 가정)', () => {
    assert.ok(/document\.addEventListener\('DOMContentLoaded', showBanner\)/.test(PWA));
    assert.ok(/document\.body\.insertBefore\(box, document\.body\.firstChild\)/.test(PWA));
  });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
