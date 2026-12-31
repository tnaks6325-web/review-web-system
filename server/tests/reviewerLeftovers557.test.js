/**
 * 결정 557 — 리뷰어 화면에 알고 남겼던 것 정리(전역 다듬기 7묶음). 모양만 바꾸고 동작·문구·저장은 그대로다.
 *
 *  ① 「모집 종료」 딱지: 끝난 공고 카드는 통째로 흐리게(불투명도) 그려진다 → 딱지 바탕을 먹색으로 해 흐려진 뒤에도 글자가 읽힌다(대비 4.5 이상을 실제 값으로 계산).
 *  ② 공고 머리줄 제목: 두 줄까지 보인다(참여한 뒤 화면에는 제목 전체가 다른 곳에 없다) · 한 줄 고정(nowrap)으로 되돌리지 않는다.
 *  ③ 인터넷이 끊겼을 때 화면(offline.html): 색 그림 글자 없이 화면 안에 그린 그림(svg) · 바깥 파일을 읽지 않는다 · 바꿨으니 저장 이름(VERSION)을 올렸다(결정 454).
 *  ④ 상품값 반환 안내(refund.html): 머리줄은 리뷰어 화면과 같은 종이색 바탕 + 먹색 글자 + 아래 선 · 바깥 파일은 여전히 api.js 하나뿐.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const FE = path.join(__dirname, '..', '..', 'frontend');
const read = (f) => fs.readFileSync(path.join(FE, f), 'utf8');
const noComment = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/<!--[\s\S]*?-->/g, '');
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('  ✓ ' + name); };

const FRAME = noComment(read('css/reviewer-frame.css'));
const CARDS = read('js/campaign-cards.js');

const hex = (h) => { const m = /^#([0-9a-f]{6})$/i.exec(h.trim()); assert.ok(m, '6자리 색: ' + h); return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)); };
const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const mix = (top, under, o) => top.map((v, i) => v * o + under[i] * (1 - o));
const rvVar = (name) => { const m = new RegExp('--rv-' + name + ':\\s*(#[0-9a-fA-F]{6})').exec(FRAME); assert.ok(m, '--rv-' + name + ' 정의'); return m[1]; };

test('① 「모집 종료」 딱지: 바탕은 먹색 — 카드가 흐려진 뒤에도 글자 대비 4.5 이상', () => {
  const rule = /html:root \.pcard \.pt-ribbon\.closedr\{([^}]*)\}/.exec(FRAME);
  assert.ok(rule, '리뷰어 틀에 딱지 규칙이 있다');
  assert.ok(/background:var\(--rv-ink\)/.test(rule[1]), '바탕 = 먹색 변수');
  /* 끝난 카드를 흐리게 하는 값은 같이 쓰는 카드 파일에 있다 — 그 값이 바뀌면 여기 계산도 같이 바뀐다 */
  const op = /\.pcard\.is-closed\{opacity:([\d.]+)/.exec(CARDS); assert.ok(op, '끝난 카드 불투명도');
  const o = parseFloat(op[1]); assert.ok(o > 0 && o <= 1);
  const paper = hex(rvVar('paper')), ink = hex(rvVar('ink')), white = [255, 255, 255];
  const seenBg = mix(ink, paper, o), seenFg = mix(white, paper, o);
  const cr = contrast(seenFg, seenBg);
  assert.ok(cr >= 4.5, '흐려진 뒤 대비 ' + cr.toFixed(2) + ' (4.5 이상이어야 한다)');
  /* 옛 값(회색 #94A3B8)으로는 같은 계산이 2 에도 못 미친다 — 계산이 실제로 가르는지 확인 */
  assert.ok(contrast(mix(white, paper, o), mix(hex('#94A3B8'), paper, o)) < 3, '옛 회색 바탕은 이 계산에서 떨어진다');
  /* 글자색은 카드 파일의 흰색 그대로 */
  assert.ok(/\.pcard \.pt-ribbon\{[^}]*color:#fff/.test(CARDS), '딱지 글자는 흰색');
});

test('② 공고 머리줄 제목: 두 줄까지 — 한 줄 고정이 아니다', () => {
  const rules = [...FRAME.matchAll(/html:root \.hd-tt\{([^}]*)\}/g)].map((m) => m[1]).join(';');
  assert.ok(/white-space:normal/.test(rules), '줄바꿈 허용');
  assert.ok(/-webkit-line-clamp:2/.test(rules) && /display:-webkit-box/.test(rules) && /-webkit-box-orient:vertical/.test(rules), '두 줄까지');
  assert.ok(/overflow:hidden/.test(rules), '넘치는 글은 숨긴다');
  assert.ok(!/white-space:nowrap/.test(rules), '한 줄 고정으로 되돌리지 않는다');
  const CAMP = read('campaign.html');
  assert.strictEqual((CAMP.match(/class="hd-tt"/g) || []).length, 1, '머리줄 제목 칸은 하나');
});

test('③ 끊겼을 때 화면: 색 그림 글자 없음 · 화면 안 그림 · 바깥 파일 0 · 저장 이름 올림', () => {
  const OFF = read('offline.html'); const body = noComment(OFF);
  assert.ok(!/\p{Extended_Pictographic}/u.test(body.replace(/[…©®™]/g, '')), '색 그림 글자가 없다');
  const ico = /<div class="ico"[^>]*>([\s\S]*?)<\/div>/.exec(body); assert.ok(ico, '그림 칸');
  assert.ok(/<svg[^>]*aria-hidden="true"[\s\S]*<\/svg>/.test(ico[1]), '화면 안에 그린 그림(svg) · 읽어 주는 도구는 건너뛴다');
  assert.ok(/stroke="currentColor"|fill="currentColor"/.test(ico[1]), '그림 색은 글자색을 따른다');
  /* 인터넷이 없어도 떠야 한다 — 바깥 파일을 읽는 태그가 없다 */
  assert.ok(!/<link\b/i.test(body) && !/<script[^>]+src=/i.test(body) && !/<img\b/i.test(body) && !/url\(/i.test(body) && !/@import/i.test(body), '바깥 파일 0');
  const SW = read('sw.js'); const v = /const VERSION = 'iarev-pwa-v(\d+)'/.exec(SW); assert.ok(v, '저장 이름');
  assert.ok(Number(v[1]) >= 5, 'offline.html 을 바꿨으니 저장 이름을 올린다(결정 454) — 지금 v' + v[1]);
});

test('④ 상품값 반환 안내: 머리줄은 종이색 바탕 + 먹색 글자 + 아래 선 · 바깥 파일은 api.js 하나', () => {
  const RF = read('refund.html'); const css = noComment(/<style>([\s\S]*?)<\/style>/.exec(RF)[1]);
  const hdr = /\.hdr\{([^}]*)\}/.exec(css); assert.ok(hdr, '머리줄 규칙');
  assert.ok(!/background:var\(--p\)/.test(hdr[1]) && !/color:#fff/.test(hdr[1]), '먹색으로 채운 머리줄이 아니다');
  assert.ok(/background:var\(--bg\)/.test(hdr[1]), '리뷰어 화면 머리줄과 같은 바탕(종이색)');
  assert.ok(/--bg:#f4f1ea/.test(css) && /--rv-paper:#f4f1ea/.test(FRAME), '두 화면의 종이색이 같은 값');
  assert.ok(/color:var\(--t1\)/.test(hdr[1]) && /border-bottom:1px solid var\(--border\)/.test(hdr[1]), '먹색 글자 + 아래 선');
  assert.ok(/position:sticky/.test(hdr[1]) && /env\(safe-area-inset-top\)/.test(hdr[1]), '붙는 자리·안전 영역은 그대로');
  const srcs = [...RF.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]);
  assert.deepStrictEqual(srcs, ['api.js'], '바깥 파일은 api.js 하나');
  assert.ok(!/<link\b/i.test(noComment(RF)), '글꼴·모양 파일을 따로 읽지 않는다(비밀값이 든 주소의 화면)');
});

console.log('reviewerLeftovers557: ' + passed + ' passed');
