/**
 * 결정 499 — 리뷰어 홈 하단 탭 반응(INP): 사람이 누른 탭은 「강조·제목 먼저 → 내용 바꾸기(switchTab)는 다음 일감」.
 * 운영(Cloudflare Web Analytics 7일, 2026-12-16): 가장 느린 상호작용 = 하단 탭(288~456ms, 표시 지연 81%).
 * 지키는 것:
 *   ① 하단 탭 4개(홈·리뷰내역·1:1문의·내정보)는 onBottomTabTap 을 부른다(가이드 버튼은 그대로 openOnboard)
 *   ② onBottomTabTap: 강조(.on)·앱바 제목은 그 자리에서 · switchTab 은 그 자리에서 부르지 않는다 → rAF 다음 일감에서 정확히 한 번
 *   ③ 빠르게 연달아 누르면 마지막 것만 · 그 사이 프로그램이 switchTab 을 부르면 기다리던 누름은 취소(되돌림 없음)
 *   ④ 프로그램이 부르는 switchTab 은 종전처럼 동기 — 제목·강조도 그 안에서 칠한다(_rhPaintTabChrome 단일 출처)
 *   ⑤ 키 정규화는 _rhTabKey 한 곳(recruit·all→home, status·info→my)
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const HOME = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'index.html'), 'utf8');
function fnSrc(src, name) {
  const i = src.indexOf('function ' + name + '(');
  if (i < 0) throw new Error('함수 없음: ' + name);
  let j = src.indexOf('{', i), d = 0;
  for (let k = j; k < src.length; k++) { const c = src[k]; if (c === '{') d++; else if (c === '}') { d--; if (d === 0) return src.slice(i, k + 1) + '\n'; } }
  throw new Error('끝 없음: ' + name);
}

let passed = 0, failed = 0;
const t = (n, f) => { try { f(); passed++; console.log('PASS ' + n); } catch (e) { failed++; console.log('FAIL ' + n + '\n     ' + String(e && e.message || e).split('\n')[0].slice(0, 240)); } };

function mkCtx() {
  const btns = ['tab-home', 'tab-review', 'tab-cs', 'tab-my'].map(c => ({ c, cls: new Set(c === 'tab-home' ? ['on'] : []) }));
  for (const b of btns) b.classList = { add: x => b.cls.add(x), remove: x => b.cls.delete(x), contains: x => b.cls.has(x) };
  const title = { textContent: '홈' };
  const rafQ = [], toQ = [], calls = [];
  const ctx = {
    document: {
      getElementById: id => id === 'greetingText' ? title : null,
      querySelectorAll: s => s === '.tabbar button' ? btns : [],
      querySelector: s => btns.find(b => '.' + b.c === s) || null,
    },
    requestAnimationFrame: f => { rafQ.push(f); return rafQ.length; },
    setTimeout: (f) => { toQ.push(f); return toQ.length; },
    calls,
  };
  vm.createContext(ctx);
  let src = '';
  src += fnSrc(HOME, '_rhTabKey') + fnSrc(HOME, '_rhPaintTabChrome');
  const m = HOME.match(/let _rhTabTapSeq\s*=\s*0;/);
  src += (m ? m[0] : 'let _rhTabTapSeq = 0;') + '\n' + fnSrc(HOME, 'onBottomTabTap');
  // switchTab 대역: 진짜 switchTab 이 하는 「순번 올림 + 칠하기」만 흉내(아래 ④ 에서 진짜 switchTab 본문을 따로 검사)
  src += "function switchTab(tab){ _rhTabTapSeq++; calls.push(tab); _rhPaintTabChrome(_rhTabKey(tab)); }\n";
  src += 'this.tap = onBottomTabTap; this.sw = switchTab; this.key = _rhTabKey;';
  vm.runInContext(src, ctx);
  const flush = () => { while (rafQ.length || toQ.length) { while (rafQ.length) rafQ.shift()(); while (toQ.length) toQ.shift()(); } };
  return { ctx, btns, title, calls, flush, on: () => btns.filter(b => b.cls.has('on')).map(b => b.c) };
}

console.log('\n① 하단 탭 4개 = onBottomTabTap');
t('홈·리뷰내역·1:1문의·내정보 버튼이 onBottomTabTap(...) 을 부른다', () => {
  const bar = HOME.slice(HOME.indexOf('<div class="tabbar">'), HOME.indexOf('</div>', HOME.indexOf('<div class="tabbar">')));
  for (const [cls, key] of [['tab-home', 'home'], ['tab-review', 'review'], ['tab-cs', 'cs'], ['tab-my', 'my']]) {
    assert.ok(new RegExp('class="' + cls + '[^"]*"[^>]*onclick="onBottomTabTap\\(\'' + key + '\'\\)"').test(bar), cls);
  }
  assert.ok(/onclick="openOnboard\(\)"/.test(bar), '가이드 버튼은 그대로');
  assert.ok(!/onclick="switchTab\(/.test(bar), '탭바 안에 직접 switchTab 호출이 남지 않는다');
});

console.log('\n② 강조·제목 먼저, 내용은 다음 일감');
t('누른 순간: 강조·제목은 바뀌고 switchTab 은 아직 안 불림 → 다음 일감에서 정확히 한 번', () => {
  const h = mkCtx();
  h.ctx.tap('review');
  assert.deepStrictEqual(h.on(), ['tab-review']);
  assert.strictEqual(h.title.textContent, '리뷰내역');
  assert.deepStrictEqual(h.calls, [], '누른 그 자리에서 내용 바꾸기(switchTab)를 하지 않는다');
  h.flush();
  assert.deepStrictEqual(h.calls, ['review']);
});
t('requestAnimationFrame 이 없어도 setTimeout 으로 결국 바뀐다(막다른 길 0)', () => {
  const h = mkCtx(); h.ctx.requestAnimationFrame = undefined;
  vm.runInContext('requestAnimationFrame = undefined;', h.ctx);
  h.ctx.tap('my'); assert.deepStrictEqual(h.calls, []); h.flush(); assert.deepStrictEqual(h.calls, ['my']);
});

console.log('\n③ 연타·프로그램 전환');
t('연달아 누르면 마지막 탭만 실행', () => {
  const h = mkCtx(); h.ctx.tap('review'); h.ctx.tap('my'); h.ctx.tap('cs');
  assert.deepStrictEqual(h.on(), ['tab-cs']); h.flush(); assert.deepStrictEqual(h.calls, ['cs']);
});
t('누른 뒤 실행 전에 프로그램이 switchTab 을 부르면 기다리던 누름은 버려진다', () => {
  const h = mkCtx(); h.ctx.tap('review'); h.ctx.sw('home'); h.flush();
  assert.deepStrictEqual(h.calls, ['home']); assert.deepStrictEqual(h.on(), ['tab-home']);
});

console.log('\n④ 진짜 switchTab — 동기 · 칠하기 단일 출처 · 순번');
t('switchTab 본문: _rhTabTapSeq++ · _rhTabKey(tab) · _rhPaintTabChrome(key) — 제목·강조 코드 사본 없음', () => {
  const s = fnSrc(HOME, 'switchTab');
  assert.ok(/_rhTabTapSeq\+\+/.test(s)); assert.ok(/const key = _rhTabKey\(tab\)/.test(s)); assert.ok(/_rhPaintTabChrome\(key\)/.test(s));
  assert.ok(!/greetingText/.test(s), '제목 쓰기는 _rhPaintTabChrome 한 곳');
  assert.ok(!/\.tabbar button/.test(s), '강조 쓰기는 _rhPaintTabChrome 한 곳');
  assert.ok(!/requestAnimationFrame|setTimeout\(/.test(s.split('\n').slice(0, 12).join('\n')), 'switchTab 앞머리는 동기');
});

console.log('\n⑤ 키 정규화');
t('_rhTabKey: review·cs 그대로 · my/info/status→my · 나머지(recruit·all·home)→home', () => {
  const h = mkCtx();
  assert.deepStrictEqual(['review', 'cs', 'my', 'info', 'status', 'recruit', 'all', 'home', 'x'].map(h.ctx.key),
    ['review', 'cs', 'my', 'my', 'my', 'home', 'home', 'home', 'home']);
});

console.log(`\n${failed ? '❌' : '✅'} homeTabTapYield: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
