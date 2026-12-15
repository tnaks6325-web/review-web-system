'use strict';
// 리뷰어 홈(index.html) 광고 배너(#reviewerHomeBanner) 덜컹 밀림(CLS) 방지 — 결정 493.
// 운영 Cloudflare Web Analytics: CLS 밀린 칸 `#reviewerHomeBanner` 0.139 × 8건/24시간(결정 476 이 모집공고 칸을 가린 뒤에도).
// 원인: 476 은 `#sectionRecruit` 만 가렸다 — 배너 칸 자신은 아무것도 안 기다려서, 배너 응답이 소식·공지 응답보다 먼저 오면
//       배너가 소식 「불러오는 중」 한 줄 아래에 보이다가, 소식이 공지 카드로 길어지며 배너를 아래로 민다(+234px · 0.067).
// 고침: 배너 칸도 소식 응답이 정리될 때까지만 가렸다 보인다(layout-settle.js 한 벌 · visibility 하나 · fail-open). 최종 화면·요청 수·순서 불변.
// 이 파일은 그 장치를 실제로 실행해 확인한다(도우미는 진짜 js/layout-settle.js 를 vm 으로 돌린다).
// 옛 코드로 돌려 보려면 BHLS_FRONTEND_DIR=<옛 frontend 사본>.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const FE_DIR = process.env.BHLS_FRONTEND_DIR || path.join(__dirname, '..', '..', 'frontend');
const FE = p => { try { return fs.readFileSync(path.join(FE_DIR, p), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
const HOME = FE('index.html');
const SETTLE_SRC = FE('js/layout-settle.js');
let passed = 0, failed = 0;
const t = async (n, f) => { try { await f(); passed++; console.log('PASS ' + n); } catch (e) { failed++; console.log('FAIL ' + n + '\n     ' + String(e && e.message || e).split('\n')[0].slice(0, 220)); } };

function extractFn(src, name) {
  const i = src.indexOf('function ' + name + '(');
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
const flush = async () => { for (let k = 0; k < 40; k++) await Promise.resolve(); };
function deferred() { let resolve, reject; const p = new Promise((a, b) => { resolve = a; reject = b; }); return { p, resolve, reject }; }
// 칸 하나 — style 에 무엇을 쓰는지 센다(가림은 클래스 하나여야 한다: 자리·display 0 변경)
function fakeEl(id, initialDisplay) {
  const cls = new Set(); const styleWrites = [];
  const style = new Proxy({ display: initialDisplay || '' }, { set(o, k, v) { styleWrites.push([k, v]); o[k] = v; return true; } });
  return { id, dataset: {}, innerHTML: '', style, styleWrites, _cls: cls,
    classList: { add: c => cls.add(c), remove: c => cls.delete(c), contains: c => cls.has(c) } };
}
// 사람 눈에 보이는가 = display 가 none 이 아니고 · 가림(rh-hold)이 없다
const visible = el => el.style.display !== 'none' && !el._cls.has('rh-hold');

function loadSettle(tm) {
  const doc = { head: { appendChild() {} }, createElement: () => ({ setAttribute() {} }), getElementById: () => null };
  const win = { document: doc };
  const ctx = { window: win, document: doc, setTimeout: tm.setTimeout, clearTimeout: tm.clearTimeout, Promise, console };
  vm.createContext(ctx); vm.runInContext(SETTLE_SRC, ctx);
  return win.RhSettle;
}

(async () => {
  // ═══ ① _rhHoldBanner — 배너 칸을 약속이 정리될 때까지만 가린다 ═══
  await t('① _rhHoldBanner: 배너 칸(#reviewerHomeBanner)에 도우미 holdUntil 을 건다 · 제한 시간은 CSS 안전장치(3초) 안', () => {
    const src = extractFn(HOME, '_rhHoldBanner');
    const calls = []; const banner = { id: 'reviewerHomeBanner' };
    const ctx = { window: { RhSettle: { holdUntil: (...a) => calls.push(a) } }, document: { getElementById: id => (id === 'reviewerHomeBanner' ? banner : null) } };
    vm.createContext(ctx); vm.runInContext(src + '; this.f = _rhHoldBanner;', ctx);
    const p1 = Promise.resolve();
    ctx.f([p1]);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0][0], banner);
    assert.deepStrictEqual(calls[0][1], [p1]);
    assert.ok(calls[0][2] > 0 && calls[0][2] <= 3000, '제한 시간: ' + calls[0][2]);
  });

  await t('① _rhHoldBanner: 도우미가 없거나 터지거나 칸이 없어도 던지지 않는다(fail-open — 홈은 종전대로)', () => {
    const src = extractFn(HOME, '_rhHoldBanner'); const p = Promise.resolve();
    for (const ctx of [
      { window: {}, document: { getElementById: () => ({}) } },
      { window: { RhSettle: { holdUntil() { throw new Error('boom'); } } }, document: { getElementById: () => ({}) } },
      { window: { RhSettle: { holdUntil() { throw new Error('호출되면 안 됨'); } } }, document: { getElementById: () => null } },
    ]) { vm.createContext(ctx); vm.runInContext(src + '; this.f = _rhHoldBanner;', ctx); ctx.f([p]); }
  });

  // ═══ ② showHome 배선 — 소식 약속을 배너 칸에도 건다 · 모집공고 가림은 종전 그대로 · 요청 수 불변 ═══
  await t('② showHome 이 소식 약속(noticesP)을 배너 칸 가림에 넘긴다 · 모집공고 가림(소식+배너)은 그대로', () => {
    const body = extractFn(HOME, 'showHome');
    assert.match(body, /const\s+noticesP\s*=\s*loadReviewerNoticesHome\(\)/);
    assert.match(body, /const\s+bannerP\s*=\s*loadReviewerHomeBanner\(\)/);
    assert.match(body, /_rhHoldBanner\(\s*\[\s*noticesP\s*\]\s*\)/, '배너 칸도 소식을 기다린다');
    assert.match(body, /_rhHoldRecruit\(\s*\[\s*noticesP\s*,\s*bannerP\s*\]\s*\)/, '모집공고 칸 가림(476)은 그대로');
    assert.strictEqual((body.match(/loadReviewerNoticesHome\(/g) || []).length, 1, '소식 요청 한 번');
    assert.strictEqual((body.match(/loadReviewerHomeBanner\(/g) || []).length, 1, '배너 요청 한 번');
    assert.strictEqual((body.match(/_rhHoldBanner\(/g) || []).length, 1);
    assert.ok(body.indexOf('const noticesP') < body.indexOf('_rhHoldBanner('), '소식 약속이 만들어진 뒤에 건다');
  });

  await t('② 새 요청 0 — _rhHoldBanner 는 fetch·XHR 를 부르지 않는다 · style 을 직접 만지지 않는다', () => {
    const src = extractFn(HOME, '_rhHoldBanner');
    assert.doesNotMatch(src, /fetch\(|XMLHttpRequest|gasGet|gasPost/);
    assert.doesNotMatch(src, /\.style\b|style\.|setProperty/);
  });

  // ═══ ③ 진짜 도우미 + 진짜 showHome / loadReviewerHomeBanner 로 「응답 순서」를 흉내 — 배너가 보이는 순간의 상태를 본다 ═══
  function homeRig() {
    const tm = fakeTimers(); const RhSettle = loadSettle(tm);
    const banner = fakeEl('reviewerHomeBanner', 'none'), recruit = fakeEl('sectionRecruit'), news = fakeEl('sectionNews');
    const notices = deferred(), bannerResp = deferred();
    const els = { reviewerHomeBanner: banner, sectionRecruit: recruit, sectionNews: news, viewLogin: fakeEl('viewLogin'), viewHome: fakeEl('viewHome'), greetingText: fakeEl('g'), greetingSub: fakeEl('gs'), loginBarName: fakeEl('n') };
    const log = [];
    const ctx = {
      console, Promise, setTimeout: tm.setTimeout, clearTimeout: tm.clearTimeout,
      window: { RhSettle, ReviewerCS: null }, API_BASE_URL: 'http://x', HOME_SESSION_KEY: 'k', USER_KEY: 'u',
      localStorage: { getItem: () => '1' },
      document: { getElementById: id => els[id] || null },
      escHtml: s => String(s),
      _currentTab: 'all',
      fetch: url => { log.push('fetch:' + url); if (/home-banner/.test(url)) return bannerResp.p.then(v => ({ json: async () => v })); throw new Error('모르는 요청 ' + url); },
      syncSearchSession() {}, maybeFetchCampEditToken() {}, loadInlineProfile() {}, loadReviewList() {},
      loadOverdueReviewWarning: () => Promise.resolve(), loadIdentityFoldNotice: () => Promise.resolve(), _ifnShowIfReady() {},
      loadReviewerNoticesHome: () => { log.push('notices'); return notices.p; },
      _restoreReviewerHomeView() {}, openOnboard() {},
    };
    vm.createContext(ctx);
    vm.runInContext('var _currentTab = "all";' + extractFn(HOME, '_rhHoldRecruit') + (HOME.includes('function _rhHoldBanner(') ? extractFn(HOME, '_rhHoldBanner') : '') +   // 옛 코드에서도 ③ 은 「동작」으로 실패하게(함수 없음으로 실패하지 않게)
       extractFn(HOME, '_rhSyncHomeOnly') + extractFn(HOME, 'loadReviewerHomeBanner') + extractFn(HOME, 'showHome') + ';this.showHome = showHome;', ctx);
    return { tm, ctx, banner, recruit, notices, bannerResp, log };
  }
  const BANNER_JSON = { banner: { imageUrl: 'https://img.example/a.png', clickUrl: 'https://ad.example/' } };

  await t('③ 배너 응답이 소식보다 먼저 와도 — 배너는 소식이 자리 잡을 때까지 안 보인다(밀림 원인) · 소식이 오면 보인다', async () => {
    const r = homeRig();
    r.ctx.showHome({ name: '김', phone8: '00000000' });
    r.bannerResp.resolve(BANNER_JSON); await flush();
    assert.strictEqual(r.banner.dataset.hasBanner, '1', '배너 응답은 처리됨');
    assert.notStrictEqual(r.banner.style.display, 'none', '배너 칸 자리는 열림(자리·높이 그대로)');
    assert.ok(!visible(r.banner), '소식이 아직 「불러오는 중」인데 배너가 보이면 소식이 길어질 때 배너가 밀린다');
    assert.ok(r.recruit._cls.has('rh-hold'), '모집공고 칸 가림은 그대로');
    r.notices.resolve(); await flush();
    assert.ok(visible(r.banner), '소식이 정리되면 배너가 보인다');
    assert.ok(!r.recruit._cls.has('rh-hold'), '모집공고도 풀림');
  });

  await t('③ 소식이 먼저 오고 배너가 나중이어도 종전과 같다 — 배너는 오는 즉시 보이고 모집공고는 배너까지 가려졌다 풀린다', async () => {
    const r = homeRig();
    r.ctx.showHome({ name: '김', phone8: '00000000' });
    r.notices.resolve(); await flush();
    assert.ok(!r.banner._cls.has('rh-hold'), '소식이 정리되면 배너 가림 풀림(배너가 아직 없어도)');
    assert.ok(r.recruit._cls.has('rh-hold'), '배너가 아직이면 모집공고는 가려짐');
    r.bannerResp.resolve(BANNER_JSON); await flush();
    assert.ok(visible(r.banner)); assert.ok(!r.recruit._cls.has('rh-hold'));
  });

  await t('③ 소식이 실패해도(약속이 던지지 않고 끝남) 배너 가림이 풀린다(fail-open)', async () => {
    const r = homeRig();
    r.ctx.showHome({ name: '김', phone8: '00000000' });
    r.bannerResp.resolve(BANNER_JSON); await flush();
    assert.ok(!visible(r.banner));
    r.notices.reject(new Error('net')); await flush();
    assert.ok(visible(r.banner), '실패도 끝남');
  });

  await t('③ 소식이 영영 안 와도 2.5초에 배너가 보인다(제한 시간 · CSS 안전장치 3초보다 짧게)', async () => {
    const r = homeRig();
    r.ctx.showHome({ name: '김', phone8: '00000000' });
    r.bannerResp.resolve(BANNER_JSON); await flush();
    await r.tm.advance(2400); assert.ok(!visible(r.banner), '2.4초엔 아직');
    await r.tm.advance(200); assert.ok(visible(r.banner), '2.6초엔 보임');
  });

  await t('③ 배너가 없는 응답이면 배너 칸은 끝까지 안 보이고(종전) 가림만 풀린다 · 최종 화면 불변: 가림은 클래스 하나(style 쓰기 = 종전 loadReviewerHomeBanner 의 것뿐)', async () => {
    const r = homeRig();
    r.ctx.showHome({ name: '김', phone8: '00000000' });
    r.bannerResp.resolve({ banner: null }); r.notices.resolve(); await flush();
    assert.strictEqual(r.banner.style.display, 'none'); assert.ok(!r.banner._cls.has('rh-hold'));
    // 가림 장치가 style 에 쓴 것: 종전 코드(loadReviewerHomeBanner)가 쓰던 display 뿐 — visibility·height·margin 등 0
    const keys = new Set(r.banner.styleWrites.map(w => w[0]));
    assert.deepStrictEqual([...keys], ['display'], '쓴 style 속성: ' + [...keys]);
  });

  await t('③ 요청 수 불변 — 홈 진입 한 번에 소식 1 · 배너 1 (가림이 요청을 더하지 않는다)', async () => {
    const r = homeRig();
    r.ctx.showHome({ name: '김', phone8: '00000000' });
    r.bannerResp.resolve(BANNER_JSON); r.notices.resolve(); await flush();
    assert.strictEqual(r.log.filter(x => x === 'notices').length, 1);
    assert.strictEqual(r.log.filter(x => /home-banner/.test(x)).length, 1);
    assert.strictEqual(r.log.length, 2, '그 밖의 요청 0: ' + r.log.join(' | '));
  });

  await t('③ 도우미가 없으면(옛 캐시) 가림 0 = 종전 — 배너는 오는 즉시 보인다', async () => {
    const r = homeRig(); r.ctx.window.RhSettle = undefined;
    r.ctx.showHome({ name: '김', phone8: '00000000' });
    r.bannerResp.resolve(BANNER_JSON); await flush();
    assert.ok(visible(r.banner)); assert.ok(!r.banner._cls.has('rh-hold'));
  });

  await t('③ 홈 탭이 아닐 때(372)는 배너 가림과 무관하게 계속 숨김 — display 판정(_rhSyncHomeOnly)은 그대로', async () => {
    const r = homeRig(); r.ctx._currentTab = 'my'; vm.runInContext('_currentTab = "my";', r.ctx);
    r.ctx.showHome({ name: '김', phone8: '00000000' });
    r.bannerResp.resolve(BANNER_JSON); r.notices.resolve(); await flush();
    assert.strictEqual(r.banner.style.display, 'none');
  });

  // ═══ ④ 가림 규율(476 완화 금지) — 새 CSS·새 도우미 없음 ═══
  await t('④ 새 CSS 0 — `.rh-hold` 규칙은 도우미 한 곳(layout-settle.js)뿐이고 index.html 은 덮어쓰지 않는다 · 도우미 불변 계약(visibility 하나)', () => {
    assert.doesNotMatch(HOME, /\.rh-hold\s*\{/, 'index.html 이 .rh-hold 를 따로 정의/덮어쓰면 안 됨');
    assert.doesNotMatch(HOME, /#reviewerHomeBanner\s*\{[^}]*visibility/, '배너 가림을 CSS 로 따로 만들지 않는다');
    assert.match(SETTLE_SRC, /\.rh-hold\{visibility:hidden;/);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
