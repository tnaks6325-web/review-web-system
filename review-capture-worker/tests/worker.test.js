// review-capture-worker 시험 — 입구 검사(SSRF · 열쇠 · 시한) + 가짜 브라우저로 상태 갈래(ok · private · not_found · timeout · blocked)
// 실행: cd review-capture-worker && npm test   (외부 호출 0 — 브라우저는 가짜)
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseStartUrl, navHostAllowed, reviewIdFromFinalUrl, tokenOk, clampDeadline } from '../src/guard.js';
import { captureReview } from '../src/index.js';
import vm from 'node:vm';
import { PAGE_SCRIPT } from '../src/pageScript.js';

test('시작 주소: naver.me · m.place.naver.com 의 https 만', () => {
  assert.equal(parseStartUrl('https://naver.me/GcAunNs8').ok, true);
  assert.equal(parseStartUrl('https://m.place.naver.com/my/69c3403973736e3dcf2b31e8/reviewfeed?reviewId=6b1aeaec16bfd2ef6de9ff6f').ok, true);
  for (const bad of ['http://naver.me/GcAunNs8', 'https://naver.me.evil.com/a', 'https://evil.com/?u=https://naver.me/a', 'https://example.com/', 'https://naver.com/',
    'https://blog.naver.com/a/1', 'http://169.254.169.254/latest/meta-data', 'https://localhost/', 'https://127.0.0.1/', 'https://user:pw@naver.me/a', 'https://naver.me:8443/a', 'file:///etc/passwd', 'javascript:1', '', null]) {
    assert.equal(parseStartUrl(bad).ok, false, String(bad));
  }
});
test('이동 중 문서: naver.me · *.naver.com 만(그 밖 호스트는 중단)', () => {
  for (const h of ['naver.me', 'm.place.naver.com', 'naver.com', 'nid.naver.com']) assert.equal(navHostAllowed(h), true, h);
  for (const h of ['evil.com', 'naver.com.evil.com', 'notnaver.com', 'xnaver.me', '169.254.169.254', '']) assert.equal(navHostAllowed(h), false, h);
});
test('최종 주소 재검사: m.place.naver.com reviewfeed + 리뷰 id 24자리만', () => {
  const ok = 'https://m.place.naver.com/my/69c3403973736e3dcf2b31e8/reviewfeed?reviewId=6B1AEAEC16BFD2EF6DE9FF6F';
  assert.equal(reviewIdFromFinalUrl(ok), '6b1aeaec16bfd2ef6de9ff6f');
  for (const bad of ['https://evil.com/my/aa/reviewfeed?reviewId=6b1aeaec16bfd2ef6de9ff6f', 'https://m.place.naver.com/my/aa11bb22/reviewfeed', 'https://m.place.naver.com/my/aa11bb22/reviewfeed?reviewId=zzz',
    'https://m.place.naver.com/home?reviewId=6b1aeaec16bfd2ef6de9ff6f', 'http://m.place.naver.com/my/aa11bb22/reviewfeed?reviewId=6b1aeaec16bfd2ef6de9ff6f', 'about:blank', '']) assert.equal(reviewIdFromFinalUrl(bad), null, bad);
});
test('비밀 열쇠: 같을 때만 · 비면 거부 · 길이가 달라도 거부', async () => {
  assert.equal(await tokenOk('abc', 'abc'), true);
  assert.equal(await tokenOk('abc', 'abd'), false);
  assert.equal(await tokenOk('abcd', 'abc'), false);
  assert.equal(await tokenOk('', 'abc'), false);
  assert.equal(await tokenOk('abc', ''), false);
  assert.equal(await tokenOk(undefined, undefined), false);
});
test('시한: 기본 12초 · 3~20초로 가둔다', () => {
  assert.equal(clampDeadline(undefined), 12000); assert.equal(clampDeadline('x'), 12000); assert.equal(clampDeadline(100), 3000); assert.equal(clampDeadline(99999), 20000); assert.equal(clampDeadline(8000), 8000);
});

/* ── 가짜 브라우저 ── */
function fakeLaunch({ finalUrl, watch = 'card', evalData, hangWatch = false, gotoThrows = false, screenshot = 'QUJD' }) {
  const log = { closed: 0, pages: 0, navAborts: [], evals: [] };
  const page = {
    setUserAgent: async () => {}, setExtraHTTPHeaders: async () => {}, setViewport: async () => {}, setRequestInterception: async () => {},
    on: (ev, fn) => { page._req = fn; },
    goto: async (u) => { if (gotoThrows) throw new Error('net::ERR_NAME_NOT_RESOLVED'); return { status: () => 200 }; },
    url: () => finalUrl,
    waitForFunction: async () => { if (hangWatch) await new Promise(() => {}); return { jsonValue: async () => watch }; },
    evaluate: async (src) => { log.evals.push(String(src).slice(0, 60)); if (/return extractCard\(/.test(String(src))) return evalData; if (/return cardClip\(/.test(String(src))) return { x: 0, y: 100, width: 390, height: 600, textTop: 0.6 }; if (/innerText/.test(String(src))) return ''; return 0; },
    screenshot: async () => screenshot,
  };
  return { log, launch: async () => ({ newPage: async () => { log.pages++; return page; }, close: async () => { log.closed++; } }) };
}
const FINAL = 'https://m.place.naver.com/my/69c3403973736e3dcf2b31e8/reviewfeed?reviewId=6b1aeaec16bfd2ef6de9ff6f';
const DATA = { found: true, store: '으뜸스시 군산수송점', verifyMethod: '영수증' };

test('ok: 카드를 찾으면 사진 + 읽은 값 · 브라우저는 반드시 닫는다', async () => {
  const f = fakeLaunch({ finalUrl: FINAL, evalData: DATA });
  const r = await captureReview({}, 'https://naver.me/GcAunNs8', 5000, { launch: f.launch });
  assert.equal(r.status, 'ok'); assert.equal(r.reviewId, '6b1aeaec16bfd2ef6de9ff6f'); assert.equal(r.data.store, '으뜸스시 군산수송점');
  assert.equal(r.image.mime, 'image/jpeg'); assert.equal(r.image.base64, 'QUJD'); assert.equal(r.image.textTop, 0.6); assert.equal(f.log.closed, 1);
});
test('private: 「비공개 설정된 리뷰어」 문구면 기다리지 않고 바로 끝낸다(사진·값 없음)', async () => {
  const f = fakeLaunch({ finalUrl: FINAL, watch: 'private' });
  const t0 = Date.now();
  const r = await captureReview({}, 'https://naver.me/xsZNjY17', 12000, { launch: f.launch });
  assert.equal(r.status, 'private'); assert.equal(r.image, null); assert.equal(r.data, null); assert.ok(Date.now() - t0 < 500); assert.equal(f.log.closed, 1);
});
test('blocked: 차단 징후 문구 → blocked', async () => {
  const r = await captureReview({}, 'https://naver.me/x', 5000, { launch: fakeLaunch({ finalUrl: FINAL, watch: 'blocked' }).launch });
  assert.equal(r.status, 'blocked');
});
test('not_found: 최종 주소가 리뷰 목록이 아니면 카드를 찾지 않는다 · 안 열려도 not_found', async () => {
  const f1 = fakeLaunch({ finalUrl: 'https://m.place.naver.com/home' });
  const r1 = await captureReview({}, 'https://naver.me/x', 5000, { launch: f1.launch });
  assert.equal(r1.status, 'not_found'); assert.equal(r1.image, null); assert.ok(!f1.log.evals.some(e => /extractCard|cardClip/.test(e)));
  const r2 = await captureReview({}, 'https://naver.me/x', 5000, { launch: fakeLaunch({ finalUrl: 'about:blank', gotoThrows: true }).launch });
  assert.equal(r2.status, 'not_found');
  const r3 = await captureReview({}, 'https://naver.me/x', 5000, { launch: fakeLaunch({ finalUrl: 'https://evil.example/', }).launch });
  assert.equal(r3.status, 'not_found');
});
test('not_found: 카드가 안 나타남(watch false) → 시간 안이면 not_found', async () => {
  const r = await captureReview({}, 'https://naver.me/x', 5000, { launch: fakeLaunch({ finalUrl: FINAL, watch: false }).launch });
  assert.equal(r.status, 'not_found');
});
test('timeout: 시한이 지나면 timeout · 브라우저를 닫는다', async () => {
  const f = fakeLaunch({ finalUrl: FINAL, hangWatch: true });
  const r = await captureReview({}, 'https://naver.me/x', 150, { launch: f.launch });
  assert.equal(r.status, 'timeout'); assert.equal(r.image, null); assert.equal(f.log.closed, 1);
});
test('timeout: 브라우저가 시한 뒤에야 떠도 그 브라우저를 닫는다(요금 새는 길 없음)', async () => {
  const log = { closed: 0 };
  const launch = () => new Promise(res => setTimeout(() => res({ newPage: async () => { throw new Error('should not open'); }, close: async () => { log.closed++; } }), 200));
  const r = await captureReview({}, 'https://naver.me/x', 100, { launch });
  assert.equal(r.status, 'timeout');
  await new Promise(r => setTimeout(r, 400));
  assert.equal(log.closed, 1);
});

/* ── 사진 로딩 대기(waitImages) — 실측: 카드 틀이 뜬 뒤 사진 태그가 늦게 붙고, 50px 자리표시가 먼저 오고 원본(912px)이 나중에 겹친다 · 서서히 나타나는 중에 찍으면 회색 면 ── */
function fakeCard({ imgs, photoBlock = true }) {
  const rect = (r) => ({ top: r.top, left: r.left || 0, width: r.width, height: r.height, bottom: r.top + r.height, right: (r.left || 0) + r.width });
  const mkImg = (o) => ({ complete: o.complete !== false, naturalWidth: o.nw, parentElement: { parentElement: null, __op: o.op ?? 1 }, __r: o, getBoundingClientRect: () => rect(o) });
  const card = { getBoundingClientRect: () => rect({ top: 0, width: 390, height: 1100 }), querySelectorAll: (q) => q === 'img' ? imgs().map(mkImg) : (photoBlock ? [{ getBoundingClientRect: () => rect({ top: 0, width: 390, height: 488 }), innerText: '' }] : []) };
  return card;
}
function runWait(card, ms) {
  const ctx = { document: { getElementById: () => card, documentElement: {} }, scrollY: 0, getComputedStyle: (n) => ({ opacity: String(n && n.__op != null ? n.__op : 1) }), setTimeout, Date, parseFloat, isNaN, Math, Promise };
  vm.createContext(ctx); vm.runInContext(PAGE_SCRIPT, ctx);
  return vm.runInContext('waitImages("rid", ' + ms + ')', ctx);
}
test('사진 대기: 자리표시(50px)만 있고 원본이 안 붙으면 끝내지 않는다(시간이 다 되면 남은 개수 > 0)', async () => {
  const left = await runWait(fakeCard({ imgs: () => [{ nw: 50, top: 0, width: 390, height: 488 }] }), 1500);
  assert.ok(left > 0);
});
test('사진 대기: 원본(≥200px)이 같은 자리에 불러와져 1초 안정되면 끝난다(남은 개수 0)', async () => {
  const t0 = Date.now();
  const left = await runWait(fakeCard({ imgs: () => [{ nw: 50, top: 0, width: 390, height: 488 }, { nw: 912, top: 0, width: 390, height: 488 }] }), 4000);
  assert.equal(left, 0); assert.ok(Date.now() - t0 >= 700);
});
test('사진 대기: 서서히 나타나는 중(투명도 0.3)이면 끝내지 않는다', async () => {
  const left = await runWait(fakeCard({ imgs: () => [{ nw: 50, top: 0, width: 390, height: 488 }, { nw: 912, top: 0, width: 390, height: 488, op: 0.3 }] }), 1500);
  assert.ok(left > 0);
});
test('사진 대기: 사진이 없는 리뷰(사진 자리 칸도 없음)는 1초만 지켜보고 끝난다', async () => {
  const t0 = Date.now(); const left = await runWait(fakeCard({ imgs: () => [], photoBlock: false }), 4000);
  assert.equal(left, 0); assert.ok(Date.now() - t0 < 2500);
});
