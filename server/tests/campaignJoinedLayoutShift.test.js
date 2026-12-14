'use strict';
// 공고 화면(campaign.html) 참여한 뒤 화면 덜컹 밀림(CLS) 방지 — 구매양식 칸(#orderBox)이 가이드 사진 도착 때 통째로 밀리던 것.
//   원인: 작업 카드(#wdCards)의 가이드 사진 <img> 는 크기 정보가 없어, 늦게 도착하면 카드가 수백 px 늘어나 아래 칸을 민다.
//   방법: 사진이 다 뜰 때까지(최대 2.5초) 참여 후 칸(#vJoined .sec)을 자리 그대로(visibility) 가렸다가 함께 보인다 — js/layout-settle.js 재사용.
// 장치를 vm 으로 실제 실행해 확인한다(가림 · 풀림 · 오류 · 사진 사다리 재시도 · 시간 초과 · 도우미 없음 · 요청 0 · 최종 화면 불변).
// 옛 코드로 돌려 보려면 CJLS_FRONTEND_DIR=<옛 frontend 사본>.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const FE_DIR = process.env.CJLS_FRONTEND_DIR || path.join(__dirname, '..', '..', 'frontend');
const FE = p => { try { return fs.readFileSync(path.join(FE_DIR, p), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
const CAMP = FE('campaign.html');
const SETTLE_SRC = FE('js/layout-settle.js');
let passed = 0, failed = 0;
const t = async (n, f) => { try { await f(); passed++; console.log('PASS ' + n); } catch (e) { failed++; console.log('FAIL ' + n + '\n     ' + String(e && e.message || e).split('\n')[0]); } };

function extractFn(src, name) {
  const i = src.indexOf('function ' + name + '(');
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
    pending: () => q.size,
  };
}
// 가짜 칸 — 클래스만 만질 수 있다(style 을 건드리면 던진다 = 「자리·높이를 바꾸지 않는다」 확인)
function fakeEl() {
  const cls = new Set();
  return { classList: { add: c => cls.add(c), remove: c => cls.delete(c), contains: c => cls.has(c) }, _cls: cls,
    get style() { throw new Error('style 을 건드렸다 — 가림은 클래스(visibility) 하나여야 한다'); } };
}
// 가짜 사진 — complete · load/error 이벤트 · 접힌 줄 안인지(closest)
function fakeImg(o) {
  o = o || {}; const L = { load: [], error: [] };
  const img = { complete: !!o.complete, _closed: !!o.closed,
    addEventListener: (e, f) => { (L[e] = L[e] || []).push(f); }, removeEventListener: (e, f) => { L[e] = (L[e] || []).filter(x => x !== f); },
    closest: s => (/details/.test(String(s)) && o.closed) ? {} : null,
    fire: e => (L[e] || []).slice().forEach(f => f()), listeners: () => L.load.length + L.error.length };
  return img;
}
function loadScene(opt) {
  opt = opt || {};
  const tm = fakeTimers();
  const sec = fakeEl(), imgs = opt.imgs || [];
  const els = { wdCards: { querySelectorAll: s => (s === 'img' ? imgs : []) }, vJoined: { querySelector: s => (s === '.sec' ? sec : null) } };
  const win = {}; const doc = { head: { appendChild() {} }, createElement: () => ({ setAttribute() {} }), getElementById: () => null };
  const ctx = { window: win, document: doc, setTimeout: tm.setTimeout, clearTimeout: tm.clearTimeout, Promise, console, $: id => els[id] || null };
  vm.createContext(ctx);
  if (!opt.noHelper) { win.document = doc; vm.runInContext(SETTLE_SRC, ctx); }
  let fnSrc = '';
  try { fnSrc = ['_imgSettled', '_holdJoinedForPhotos'].map(n => extractFn(CAMP, n)).join('\n'); } catch (e) { return { missing: e.message }; }
  vm.runInContext(fnSrc, ctx);
  return { ctx, tm, sec, imgs, run: () => vm.runInContext('_holdJoinedForPhotos()', ctx), src: fnSrc };
}

(async () => {
  // ═══ ① 배선 ═══
  await t('① campaign.html 이 layout-settle.js 를 불러온다(index·search 와 같은 한 벌)', () => {
    assert.ok(/<script src="js\/layout-settle\.js\?v=[^"]+"><\/script>/.test(CAMP), '도우미 script 태그');
    assert.ok(/window\.RhSettle|RhSettle\.holdUntil/.test(SETTLE_SRC), '도우미 본체 존재');
  });
  await t('① 도우미 script 는 이 화면의 본문 script 보다 먼저 온다', () => {
    const a = CAMP.indexOf('js/layout-settle.js'), b = CAMP.indexOf('function _renderJoinedView(');
    assert.ok(a > 0 && b > 0 && a < b);
  });
  await t('① _renderJoinedView 가 작업 카드를 그린 뒤 · 화면을 보이기(show vJoined) 전에 _holdJoinedForPhotos 를 부른다', () => {
    const body = extractFn(CAMP, '_renderJoinedView');
    const r = body.indexOf("CampWorkDetail.renderInto($('wdCards')"), h = body.indexOf('_holdJoinedForPhotos('), s = body.indexOf("show('vJoined')");
    assert.ok(r >= 0 && h >= 0 && s >= 0, '세 자리 모두 있어야');
    assert.ok(r < h && h < s, '카드 그림 → 가림 → 보임 순서');
    assert.strictEqual(body.split('_holdJoinedForPhotos(').length - 1, 1, '호출은 한 번');
  });
  await t('① 호출은 try/catch 안 — 가림 장치가 던져도 화면은 그대로 열린다(fail-open)', () => {
    const body = extractFn(CAMP, '_renderJoinedView');
    assert.ok(/try\s*\{\s*_holdJoinedForPhotos\(\)\s*;?\s*\}\s*catch/.test(body));
  });
  await t('① 요청 수 불변 — 가림 장치와 _renderJoinedView 에 새 요청(fetch·XHR·_campFetch·Image 객체)이 없다', () => {
    const s = loadScene({});
    assert.ok(!s.missing, s.missing);
    const all = s.src + extractFn(CAMP, '_renderJoinedView');
    assert.ok(!/\bfetch\(|_campFetch\(|XMLHttpRequest|new Image\(|sendBeacon/.test(all), '요청 없음');
  });

  // ═══ ② 가림 동작 ═══
  await t('② 안 뜬 사진이 있으면 칸(.sec)을 가리고, 다 뜨면 보인다', async () => {
    const a = fakeImg(), b = fakeImg(); const s = loadScene({ imgs: [a, b] }); assert.ok(!s.missing, s.missing);
    s.run(); assert.ok(s.sec._cls.has('rh-hold'), '가림');
    a.complete = true; a.fire('load'); await s.tm.advance(1); assert.ok(s.sec._cls.has('rh-hold'), '하나만 뜸 → 아직');
    b.complete = true; b.fire('load'); await s.tm.advance(1); assert.ok(!s.sec._cls.has('rh-hold'), '다 뜸 → 보임');
  });
  await t('② 사진이 없으면 가리지 않는다(경로 불변)', async () => {
    const s = loadScene({ imgs: [] }); assert.ok(!s.missing, s.missing);
    s.run(); assert.ok(!s.sec._cls.has('rh-hold')); assert.strictEqual(s.tm.pending(), 0, '타이머도 없다');
  });
  await t('② 이미 도착한 사진(complete)뿐이면 가리지 않는다 — 다시 그리기·캐시는 종전 그대로', async () => {
    const s = loadScene({ imgs: [fakeImg({ complete: true }), fakeImg({ complete: true })] }); assert.ok(!s.missing, s.missing);
    s.run(); assert.ok(!s.sec._cls.has('rh-hold')); assert.strictEqual(s.tm.pending(), 0);
  });
  await t('② 접힌 줄 안 사진은 기다리지 않는다(안 보이니 밀지도 않는다)', async () => {
    const s = loadScene({ imgs: [fakeImg({ closed: true }), fakeImg({ closed: true })] }); assert.ok(!s.missing, s.missing);
    s.run(); assert.ok(!s.sec._cls.has('rh-hold'));
    const a = fakeImg(), c = fakeImg({ closed: true }); const s2 = loadScene({ imgs: [a, c] });
    s2.run(); assert.ok(s2.sec._cls.has('rh-hold'));
    a.complete = true; a.fire('load'); await s2.tm.advance(1); assert.ok(!s2.sec._cls.has('rh-hold'), '펼친 줄 사진만 뜨면 보임(접힌 줄 사진은 안 기다림)');
  });
  await t('② 사진 불러오기가 끝내 실패해도(오류로 끝) 보인다 — 실패가 칸을 영영 가리지 않는다', async () => {
    const a = fakeImg(); const s = loadScene({ imgs: [a] }); assert.ok(!s.missing, s.missing);
    s.run(); a.complete = true; a.fire('error'); await s.tm.advance(1);
    assert.ok(!s.sec._cls.has('rh-hold'));
  });
  await t('② 오류 뒤 다른 주소로 다시 받기 시작하면(drive-thumb 사다리: complete=false) 계속 기다린다 — 첫 오류를 끝으로 세지 않는다', async () => {
    const a = fakeImg(); const s = loadScene({ imgs: [a] }); assert.ok(!s.missing, s.missing);
    s.run(); a.complete = false; a.fire('error'); await s.tm.advance(1);
    assert.ok(s.sec._cls.has('rh-hold'), '다시 받는 중 → 아직 가림');
    a.complete = true; a.fire('load'); await s.tm.advance(1);
    assert.ok(!s.sec._cls.has('rh-hold'), '다시 받은 사진이 뜨면 보임');
  });
  await t('② 사진이 영영 안 와도 2.5초 뒤 보인다(제한 시간)', async () => {
    const s = loadScene({ imgs: [fakeImg()] }); assert.ok(!s.missing, s.missing);
    s.run(); await s.tm.advance(2400); assert.ok(s.sec._cls.has('rh-hold'), '2.4초엔 아직');
    await s.tm.advance(200); assert.ok(!s.sec._cls.has('rh-hold'), '2.6초엔 보임');
  });
  await t('② 제한 시간은 CSS 안전장치(3초)보다 짧다 · 정리 뒤 사진 귀 기울이기·타이머가 남지 않는다', async () => {
    const a = fakeImg(); const s = loadScene({ imgs: [a] }); assert.ok(!s.missing, s.missing);
    s.run(); a.complete = true; a.fire('load'); await s.tm.advance(1);
    assert.strictEqual(a.listeners(), 0, '사진에 남은 듣기 0');
    assert.strictEqual(s.tm.pending(), 0, '남은 타이머 0');
    assert.ok(/rhHoldFailsafe 0s linear 3s/.test(SETTLE_SRC), 'CSS 3초 안전장치 그대로');
  });
  await t('② 다시 그리기(명의 탭·10초 확인)가 겹쳐도 마지막 것이 끝나야 보인다', async () => {
    const a = fakeImg(), b = fakeImg(); const s = loadScene({ imgs: [a] }); assert.ok(!s.missing, s.missing);
    s.run(); s.imgs.splice(0, 1, b); s.run();
    a.complete = true; a.fire('load'); await s.tm.advance(1); assert.ok(s.sec._cls.has('rh-hold'), '둘째가 아직');
    b.complete = true; b.fire('load'); await s.tm.advance(1); assert.ok(!s.sec._cls.has('rh-hold'));
  });
  await t('② 도우미(RhSettle)가 없으면(옛 캐시) 던지지 않고 가리지도 않는다 = 종전 그대로', async () => {
    const s = loadScene({ imgs: [fakeImg()], noHelper: true }); assert.ok(!s.missing, s.missing);
    s.run(); assert.ok(!s.sec._cls.has('rh-hold'));
  });
  await t('② 칸 찾기가 실패해도(없는 칸) 던지지 않는다', async () => {
    const s = loadScene({ imgs: [fakeImg()] }); assert.ok(!s.missing, s.missing);
    s.ctx.$ = () => null; assert.doesNotThrow(() => vm.runInContext('_holdJoinedForPhotos()', s.ctx));
  });

  // ═══ ③ 최종 화면 불변 ═══
  await t('③ 가림은 클래스 하나 — 칸의 style(높이·여백·display)을 건드리지 않는다(가짜 칸이 style 접근에 던진다)', async () => {
    const a = fakeImg(); const s = loadScene({ imgs: [a] }); assert.ok(!s.missing, s.missing);
    assert.doesNotThrow(() => s.run()); a.complete = true; a.fire('load'); await s.tm.advance(1);
    assert.ok(!/\.style\./.test(s.src), '함수 본문에 style 쓰기 없음');
  });
  await t('③ campaign.html 이 .rh-hold 를 자리 바꾸는 규칙(display·height·min-height·margin·padding)으로 덮어쓰지 않는다', () => {
    const rules = CAMP.match(/[^{}]*\.rh-hold[^{}]*\{[^}]*\}/g) || [];
    assert.strictEqual(rules.filter(r => /display|height|margin|padding|position/.test(r)).length, 0, rules.join('\n'));
    assert.ok(/visibility:\s*hidden/.test(SETTLE_SRC) && !/\.rh-hold\{[^}]*(display|height|margin|padding)/.test(SETTLE_SRC), '도우미의 .rh-hold 는 visibility 뿐');
  });

  console.log('\n' + passed + ' 통과 / ' + failed + ' 실패');
  if (failed) process.exit(1);
})().catch(e => { console.error(e); process.exit(1); });
