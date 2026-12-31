/**
 * staffPreviewPhone558.test.js — 결정 558 회귀가드 (직원 공고 창의 미리보기 = 휴대폰 틀 안의 리뷰어 화면)
 *
 * 무엇을 지키나 (A = 항상 도는 정적·vm 검사 · B = 크롬·웹킷 실측):
 *   A1 창틀 — 틀은 기본이 숨김(hidden), 작은 창에 src·srcdoc 을 적어 두지 않음, 옛 미리보기 묶음과 그 안 세 자리 유지, [전체 화면] 단추는 틀 밖
 *   A2 규칙 — 틀의 숨김 / 기다리는 중·켜진 뒤 옛 미리보기 가림. 직원 화면 파일에 --rv-* 를 정의하지 않음
 *   A3 사본 금지 — 작은 창 전용 규칙에 색 글자 0, 리뷰어 화면 모양을 베끼는 선택자 0, 스크립트 0
 *   A4 이름 — 작은 창 안 자리 이름이 리뷰어 화면과 양쪽에서 같음
 *   A5 리뷰어 화면을 따라가기 — v18 배치 · 남은 시간 글자 · [참여하기] 숨김 · 한 줄 목록. 리뷰어 화면이 바뀌면 여기서 걸린다
 *   A6 fail-open — 못 세우면 옛 미리보기 · 실패는 붙잡지 않음 · 2.5초 · 빈 문서 load 무시 · 높이는 0 에서 잼 · 알림 안에서 크기 안 바꿈
 *   B1~B3 켜진 틀의 모양 · 배율·높이 · 고치면 바로 따라 그림
 *   B4 실패 네 갈래와 다시 시도 · B5 화면 오류 0 · B6 옛/새 파일이 섞여도 옛 미리보기
 *   B7 옆 칸이 안 보이면 안 세움 · 빈 문서의 load 는 켜짐이 아님
 *   C1·C2 미리보기 카드는 눌리지 않는다(틀 안 · 옛 미리보기 — 진짜 마우스 누름) · C3 작은 창이 딴 주소로 가면 옛 미리보기 → 다시 열면 틀
 *   C4 우리 문서만 믿는다 · C5 리뷰어 화면 읽기는 15초에 끊음 · C6 원본에 남아 있어야 하는 것
 *   D1·D2 틀 안 카드는 글쇠로도 보기만(inert) · inert 가 없어도 미리보기는 살아남음
 *   D3 벗어나는 중에 크기 맞춤이 먼저 알아도 다시 그림 · D4 옆 칸 폭 감시는 하나 · D5 가이드 링크는 새 창
 *   E1·E2 같은 내용이 다시 실린 새 문서는 다시 준비해 그림(틀 안 새로고침 · 늦게 온 앞 시도의 문서) · E3 그리다 예외면 옛 미리보기
 *   E4 접는 칸 상태 유지 · E5 틀 안의 Esc 는 직원 화면으로 · E6 내린 틀은 비움 · E7 못 하는 브라우저 · 길이를 못 잰 때
 *
 * ★ 화면 코드는 복사해 두지 않고 시험할 때 원본에서 잘라 쓴다.
 * 실행: cd server && PLAYWRIGHT_MODULE=<경로> node --test tests/staffPreviewPhone558.test.js
 */
'use strict';
const nodeTest = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');

const FRONT = path.resolve(__dirname, '..', '..', 'frontend');
const rd = (f) => fs.readFileSync(path.join(FRONT, f), 'utf8');
const RECRUIT = rd('js/index-recruit.js');
const MODAL = rd('js/recruit-modal.js');
const CAMPAIGN = rd('campaign.html');
const INDEX = rd('index.html');
const CARDS = rd('js/campaign-cards.js');
const FRAMECSS = rd('css/reviewer-frame.css');

let pw = null;
try { pw = require(process.env.PLAYWRIGHT_MODULE || 'playwright'); } catch (e) { if (process.env.PLAYWRIGHT_MODULE) throw e; }
const test = (name, fn) => nodeTest(name, { skip: !pw && !name.startsWith('VM ') ? 'Playwright unavailable; set PLAYWRIGHT_MODULE' : false }, fn);

/* ── 원본에서 잘라 오기 ───────────────────────────────────────── */
function fnSrc(src, name) {
  const m = new RegExp('^(?:async )?function ' + name + '\\([^\\n]*\\n(?:[\\s\\S]*?\\n)??\\}', 'm').exec(src);
  assert.ok(m, '함수 없음: ' + name);
  return m[0];
}
function pvBlock() {
  const a = RECRUIT.indexOf('const _RFPV_W ='), last = fnSrc(RECRUIT, '_rfPvRetry');
  const b = RECRUIT.indexOf(last);
  assert.ok(a > 0 && b > a, '_rfPv 묶음을 못 찾음');
  return RECRUIT.slice(a, b + last.length);
}
const PV = pvBlock();
const RENDER_CARD = fnSrc(RECRUIT, '_renderCardPreview');
const RENDER = fnSrc(RECRUIT, '_renderPreview');
const ASIDE = (() => {
  const a = MODAL.indexOf('<aside class="rf-side">'), b = MODAL.indexOf('</aside>', a);
  assert.ok(a > 0 && b > a, '미리보기 칸(aside.rf-side)을 못 찾음');
  const s = MODAL.slice(a, b + 8);
  assert.ok(!s.includes('${'), '잘라 온 창틀에 끼워 넣기 자리가 생겼다 — 시험 페이지를 고쳐야 한다');
  return s;
})();
const PV_CSS_LINES = MODAL.split('\n').filter(l => /^#recruitModal .*(rfpv-|rf_preview_legacy|rf_preview_listcard)/.test(l)).join('\n');
/** 창 규칙 묶음(var CSS) — 주석을 걷어낸 글 */
const MODAL_CSS = (() => {
  const m = /var CSS = `([\s\S]*?)`;/.exec(MODAL);
  assert.ok(m, '창 규칙 묶음(var CSS)을 못 찾음');
  return m[1].replace(/\/\*[\s\S]*?\*\//g, '');
})();
/** 「선택자{선언}」 묶음으로 — 선택자는 괄호 밖 쉼표에서 나눈다 */
function cssRules(css) {
  const split = (sel) => { const out = []; let d = 0, cur = ''; for (const ch of sel) { if (ch === '(') d++; if (ch === ')') d--; if (ch === ',' && !d) { out.push(cur); cur = ''; } else cur += ch; } return out.concat(cur).map(s => s.trim()); };
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({
    text: m[0], sel: m[1].trim(), parts: split(m[1]),
    decls: m[2].split(';').map(s => s.trim()).filter(Boolean).map(d => { const i = d.indexOf(':'); return [d.slice(0, i).trim(), d.slice(i + 1).trim()]; }),
  }));
}
/** html 안에서 openTag 로 시작하는 div 한 덩어리 [시작, 끝) — 주석을 걷어낸 글에서 */
function divRange(html, openTag) {
  const start = html.indexOf(openTag);
  assert.ok(start >= 0, '없음: ' + openTag);
  const re = /<div\b|<\/div>/g; re.lastIndex = start;
  let depth = 0, m;
  while ((m = re.exec(html))) {
    depth += m[0] === '</div>' ? -1 : 1;
    if (!depth) return [start, re.lastIndex];
  }
  assert.fail('닫는 태그 없음: ' + openTag);
}
const constValue = (name, next) => {
  const a = RECRUIT.indexOf('const ' + name + ' ='), b = RECRUIT.indexOf(next, a);
  assert.ok(a > 0 && b > a, '상수 없음: ' + name);
  return vm.runInNewContext(RECRUIT.slice(a, b) + '\n;' + name);
};
const RFPV_CSS = constValue('_RFPV_CSS', 'const _RFPV_BODY');
const RFPV_BODY = constValue('_RFPV_BODY', 'let _rfPvBaseP');

/* ═══ A1~A4 — 정적 ═══════════════════════════════════════════════ */
test('VM A1 창틀 — 틀은 hidden · 작은 창에 src 없음 · 옛 미리보기 세 자리 유지 · [전체 화면] 단추는 틀 밖 · 틀이 옛 묶음보다 먼저', () => {
  const html = ASIDE.replace(/<!--[\s\S]*?-->/g, '');
  const phoneTag = /<div id="rf_preview_phone"[^>]*>/.exec(html);
  assert.ok(phoneTag, '휴대폰 틀 없음');
  assert.match(phoneTag[0], /class="rfpv-phone"/);
  assert.match(phoneTag[0], /\shidden(?=[\s>=])/, '틀은 기본이 숨김 — 옛 화면 코드와 섞여도 옛 미리보기가 보여야 한다');
  const [p0, p1] = divRange(html, '<div id="rf_preview_phone"');
  const phone = html.slice(p0, p1);
  assert.match(phone, /<div class="rfpv-screen"><iframe id="rf_preview_frame"/);
  const frameTag = /<iframe id="rf_preview_frame"[^>]*>/.exec(phone)[0];
  assert.match(frameTag, /\stitle="[^"]+"/);
  assert.match(frameTag, /\sscrolling="no"/);
  assert.doesNotMatch(frameTag, /\s(src|srcdoc)\s*=/, '내용은 화면 코드가 넣는다');
  const [l0, l1] = divRange(html, '<div id="rf_preview_legacy"');
  const legacy = html.slice(l0, l1);
  for (const id of ['rf_preview_listcard', 'rf_prev_ttl', 'rf_preview_card']) assert.ok(legacy.includes('id="' + id + '"'), '옛 미리보기 안에 ' + id);
  assert.ok(p1 <= l0, '틀이 옛 묶음보다 먼저 · 서로 밖');
  const full = /<button[^>]*id="rf_preview_full"[^>]*>/.exec(html);
  assert.ok(full, '[전체 화면으로 보기] 단추 없음');
  assert.ok(full.index >= l1, '단추는 틀 밖 · 옛 묶음 밖(가려지면 안 된다)');
  assert.match(full[0], /style="[^"]*display:\s*none/);
  assert.match(full[0], /class="rfpv-full"/);
});

test('VM A2 규칙 — 틀의 [hidden] · 기다리는 중/켜진 뒤 옛 미리보기 가림 · 직원 화면 파일에 --rv-* 정의 0', () => {
  const css = MODAL_CSS;
  assert.match(css, /#recruitModal \.rfpv-phone\[hidden\]\s*\{\s*display:\s*none\s*\}/);
  assert.match(css, /#recruitModal #rf_preview_section:is\(\.rfpv-wait,\s*\.rfpv-on\) #rf_preview_legacy\s*\{\s*display:\s*none\s*\}/);
  for (const [name, src] of [['recruit-modal.js', MODAL], ['index-recruit.js', RECRUIT]]) {
    assert.doesNotMatch(src, /--rv-[\w-]+\s*:/, name + ' 에 리뷰어 변수를 정의했다(결정 541·558)');
    assert.doesNotMatch(src, /setProperty\(\s*["'`]--rv-/, name);
  }
});

test('VM A3 사본 금지 — 작은 창 전용 규칙에 색 글자 0 · 틀 전용(.rfpv-)과 높이 풀기 말고는 선택자 0 · 스크립트 0', () => {
  const rules = cssRules(RFPV_CSS);
  assert.ok(rules.length >= 5);
  assert.strictEqual(rules.map(r => r.text).join(''), RFPV_CSS, '@ 묶음 같은 중첩 규칙이 생기면 이 검사를 넓혀야 한다');
  const RELEASE = new Set(['html,body', '.wrap', '#vJoined', '#vJoined .holdbar']);
  const FLOW = new Set(['min-height', 'height', 'overflow', 'max-width', 'padding-bottom', 'position']);
  const OWN = /^\.rfpv-[\w-]+(:first-child)?$/;              // 틀이 새로 만든 요소 그 자체
  const BLOCK = ['pointer-events:none!important', 'display:none!important'];   // 그 안(리뷰어 요소)까지 닿는 규칙은 막기·감추기만
  for (const { sel, parts, decls } of rules) {
    for (const [prop, val] of decls) {
      assert.doesNotMatch(val, /#[0-9a-f]{3,8}\b|\b(rgba?|hsla?)\(|\b(white|black|red|blue|green|gray|grey|silver|orange|yellow|purple|navy|teal|ivory|beige)\b/i, `색 글자: ${sel}{${prop}:${val}}`);
    }
    if (parts.every(s => s.startsWith('.rfpv-'))) {
      if (!parts.every(s => OWN.test(s))) {
        for (const [prop, val] of decls) assert.ok(BLOCK.includes(prop + ':' + val), `.rfpv- 로 시작해도 리뷰어 요소의 모양은 못 바꾼다: ${sel}{${prop}:${val}}`);
      }
      continue;
    }
    assert.ok(RELEASE.has(sel), '리뷰어 화면 모양을 덮는 선택자: ' + sel);
    for (const [prop] of decls) assert.ok(FLOW.has(prop), `${sel} 에는 높이·흐름 풀기만: ${prop}`);
  }
  assert.doesNotMatch(RFPV_BODY, /<script/i);
  const sb = { URL, location: { href: 'http://staff.test/workdesk.html' } };
  vm.createContext(sb); vm.runInContext(PV, sb);
  const doc = sb._rfPvSrcdoc('<style>x{}</style>');
  assert.doesNotMatch(doc, /<script/i);
  assert.match(doc, /<base href="http:\/\/staff\.test\/" target="_blank">/, '상대 주소는 직원 화면 자리 기준 · 링크는 새 창');
  assert.ok(doc.indexOf('<style>x{}</style>') < doc.indexOf('<style id="rfpvCss">'), '틀 전용 규칙이 리뷰어 모양 뒤');
});

test('VM A4 이름 — 작은 창 안 자리 이름이 리뷰어 화면과 양쪽에서 같다', () => {
  const need = (re, what) => assert.match(RFPV_BODY, re, '작은 창에 없음: ' + what);
  need(/<div class="rfpv-home rfpv-nc" inert><div class="rc-list rc-view-row"><div class="pcards-grid" id="rfpvRow"><\/div><\/div><\/div>/, '.rc-list.rc-view-row > .pcards-grid#rfpvRow (감싼 칸은 inert)');
  need(/<div class="sec[^"]*" inert><div id="preCard"><\/div><\/div>/, '.sec > #preCard (감싼 칸은 inert)');
  need(/<div id="vJoined"><div class="holdbar"[^>]*><span class="l">[^<]*<\/span><span class="v" id="holdCd">/, '#vJoined > .holdbar > .l + .v#holdCd');
  need(/<div class="sec"><div id="wdCards"><\/div><div class="cardbx" id="orderBox"/, '.sec > #wdCards + .cardbx#orderBox');
  need(/id="rfpvRoot"/, '#rfpvRoot');
  // 리뷰어 화면 쪽
  assert.match(CAMPAIGN, /<div class="sec"><div id="preCard">/);
  assert.match(CAMPAIGN, /<div id="vJoined"[^>]*>\s*<div class="holdbar"[^>]*><span class="l"[^>]*>[^<]*<\/span><span class="v" id="holdCd">/);
  assert.match(CAMPAIGN, /<div id="wdCards"><\/div>/);
  const box = /<div class="cardbx" id="orderBox"[^>]*>/.exec(RFPV_BODY)[0];
  assert.ok(CAMPAIGN.includes(box), '구매양식 상자 여는 태그가 리뷰어 화면과 같다: ' + box);
  const title = /id="orderBox"[^>]*>(<div class="wd-tt"[^>]*>[^<]*<\/div>)/.exec(RFPV_BODY)[1];
  assert.ok(title.includes('🧾 구매양식 — 구매를 마친 뒤 여기서 바로 제출하세요'));
  assert.ok(CAMPAIGN.includes(title), '구매양식 제목 줄이 리뷰어 화면과 같다: ' + title);
  assert.match(INDEX, /class="[^"]*\brc-list\b/);
  assert.match(INDEX, /classList\.toggle\('rc-view-row'/);
  assert.match(CARDS, /\.pcards-grid\{/);
  assert.match(CARDS, /\.rc-view-row \.pcard\{/);
});

/* ═══ A5·A6 — vm: 진짜 함수를 가짜 화면 위에서 돌린다 ═══════════════ */
function fakeEl(extra) {
  const cls = new Set(), listeners = {};
  const el = {
    hidden: false, innerHTML: '', textContent: '', value: '', checked: false,
    style: { setProperty(k, v) { this[k] = v; } },
    classList: { add: (...c) => c.forEach(x => cls.add(x)), remove: (...c) => c.forEach(x => cls.delete(x)), contains: (c) => cls.has(c), toggle() {} },
    addEventListener(t, f) { (listeners[t] = listeners[t] || []).push(f); },
    removeEventListener(t, f) { listeners[t] = (listeners[t] || []).filter(x => x !== f); },
    fire(t) { (listeners[t] || []).slice().forEach(f => f({ type: t })); },
    count: (t) => (listeners[t] || []).length,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  return Object.assign(el, extra);
}
function fakeFrameDoc(ids) {
  const els = {};
  ids.forEach(id => { els[id] = fakeEl({ id }); });
  const pbtn = fakeEl();
  return {
    els, pbtn, documentElement: fakeEl(),
    head: { added: [], appendChild(n) { this.added.push(n.id); els[n.id] = n; } },
    getElementById: (id) => els[id] || null,
    createElement: () => fakeEl(),
    querySelector: (s) => (s === '#preCard .pcard .pbtn' && els.preCard ? pbtn : null),
  };
}
const FRAME_IDS = ['rfpvRoot', 'rfpvRow', 'preCard', 'vJoined', 'holdCd', 'wdCards'];
const ourDoc = () => { const d = fakeFrameDoc(FRAME_IDS); d.els.rfpvRoot.getBoundingClientRect = () => ({ height: 500 }); return d; };
/** 틀의 상태와 지금 문서를 꽂는다. prepared = 준비를 마쳤다고 적힌 문서(_rfpvD) — 따로 안 주면 지금 문서 */
function plug(e, state, doc, prepared = doc) { Object.assign(e.frame, { _rfpv: state, contentDocument: doc, _rfpvD: prepared }); return doc; }
const GOOD_HEAD = '<style>body{}</style>\n<link rel="stylesheet" href="css/reviewer-frame.css">';
const okRes = (html) => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(html) });
const flush = () => new Promise(r => setImmediate(r));

/** fetch(n번째 호출, 옵션) 를 받아 가짜 화면 한 벌을 만든다. real = 진짜 _renderPreview 도 올린다. abort = AbortController 가 있는 브라우저. */
function runtime({ fetch = () => okRes(GOOD_HEAD), visible = true, frame = true, real = false, abort = false } = {}) {
  const env = { timers: [], rafs: [], observers: [], fetches: [], opts: [], renders: 0, renderInto: [], cardCalls: 0 };
  const staff = {};
  const sec = fakeEl({ offsetParent: visible ? {} : null });
  const host = fakeEl({ clientWidth: 309, hidden: true });
  const screen = fakeEl();
  class Observer { constructor(cb) { this.cb = cb; env.observers.push(this); } observe(t) { this.target = t; } }
  class FrameObserver extends Observer {}
  const fr = fakeEl({ srcdoc: '', parentElement: screen, contentDocument: fakeFrameDoc([]), contentWindow: { ResizeObserver: FrameObserver } });
  Object.assign(staff, { rf_preview_section: sec, rf_preview_phone: host });
  if (frame) staff.rf_preview_frame = fr;
  for (const id of ['rf_preview_listcard', 'rf_prev_ttl', 'rf_preview_card', 'rf_preview_full', 'rf_participation', 'rf_hold_ttl',
    'rf_wd_product', 'rf_wd_review', 'rf_wd_notes', 'rf_landing_url', 'rf_required_delivery_memo']) staff[id] = fakeEl({ id });
  for (const id of ['campCardsCss', 'cwd-style', 'cwd-style-v18']) staff[id] = fakeEl({ id, textContent: '/*' + id + '*/' });
  const sb = {
    URL, location: { href: 'http://staff.test/workdesk.html' },
    document: { getElementById: (id) => staff[id] || null },
    fetch: (url, opts) => { env.fetches.push(url); env.opts.push(opts); return fetch(env.fetches.length, opts); },
    DOMParser: class { parseFromString(html) { return { head: { querySelectorAll: () => html.split('\n').filter(Boolean).map(x => ({ outerHTML: x })) } }; } },
    setTimeout: (fn, ms) => { env.timers.push({ fn, ms, cleared: false }); return env.timers.length; },
    clearTimeout: (id) => { if (env.timers[id - 1]) env.timers[id - 1].cleared = true; },
    requestAnimationFrame: (fn) => env.rafs.push(fn),
    ResizeObserver: Observer,
    CampCards: { cardHtml: () => { env.cardCalls++; return '<article class="pcard">CARD</article>'; } },
    CampWorkDetail: { renderInto: (el, d, o) => env.renderInto.push({ el, d, o }) },
    DriveThumb: {},
  };
  sb.window = sb;
  if (abort) sb.AbortController = AbortController;
  vm.createContext(sb);
  vm.runInContext(PV, sb, { filename: 'index-recruit.js#_rfPv' });
  if (real) {
    vm.runInContext('var _recruitEditId = null; var openReviewerPreview = function(){};'
      + 'var _buildCardPreviewData = function(){ return {}; }; var _rfFirstUnitGuide = function(){ return null; }; var _igUrls = function(){ return []; };\n'
      + RENDER_CARD + '\n' + RENDER, sb, { filename: 'index-recruit.js#_renderPreview' });
  } else {
    sb._renderPreview = () => { env.renders++; };
  }
  Object.assign(env, {
    sb, sec, host, screen, frame: fr, staff, FrameObserver,
    runTimers: (ms) => env.timers.filter(t => !t.cleared && (ms === undefined || t.ms === ms)).forEach(t => { t.cleared = true; t.fn(); }),
    // 진짜 브라우저처럼 — 문서가 실릴 때마다 문서도 창(빌려준 이름이 사라진다)도 새것
    loadOurDoc: () => { const d = ourDoc(); fr.contentDocument = d; fr.contentWindow = { ResizeObserver: FrameObserver }; fr.fire('load'); return d; },
  });
  return env;
}
function assertLegacy(e, why) {
  assert.strictEqual(e.frame._rfpv, 'off', why);
  assert.ok(!e.sec.classList.contains('rfpv-wait') && !e.sec.classList.contains('rfpv-on'), why + ' — 옛 미리보기 가림을 풀어야 한다');
  assert.strictEqual(e.host.hidden, true, why + ' — 빈 휴대폰 틀이 남으면 안 된다');
  assert.strictEqual(e.sb._rfPvDoc(), null, why);
}

test('VM A5 리뷰어 화면의 사실 — 틀 모양 파일 링크 · 맨 위 카드의 [참여하기] 숨김 · v18 배치 · 홈은 한 줄 목록이 기본', () => {
  const head = CAMPAIGN.slice(0, CAMPAIGN.indexOf('</head>'));
  assert.match(head, /<link rel="stylesheet" href="css\/reviewer-frame\.css/);
  assert.match(fnSrc(CAMPAIGN, 'renderPre'), /querySelector\('\.pbtn'\); if\(b\) b\.style\.display='none';/);
  const at = CAMPAIGN.indexOf("CampWorkDetail.renderInto($('wdCards')");
  assert.ok(at > 0, "참여한 뒤 화면이 $('wdCards') 에 그린다");
  assert.match(CAMPAIGN.slice(at, CAMPAIGN.indexOf('});', CAMPAIGN.indexOf('{ showOption', at)) + 3), /layout: 'v18'/);
  assert.match(fnSrc(INDEX, 'applyRecruitView'), /localStorage\.getItem\('inad_recruit_view'\) \|\| 'row'/);
  assert.match(fnSrc(INDEX, 'applyRecruitView'), /classList\.toggle\('rc-view-row',\s*v !== 'card'\)/);
});

test('VM A5 틀이 켜졌을 때 — 두 자리에 같은 카드 · 맨 위 카드만 [참여하기] 숨김 · v18 · 남은 시간 글자가 리뷰어 화면 것과 같다 · 모양 3벌 복사', () => {
  const holdText = vm.runInNewContext(fnSrc(CAMPAIGN, '_holdCdText') + '\n;_holdCdText');
  const e = runtime({ real: true });
  const d = plug(e, 'on', ourDoc());
  for (const min of [5, 20, 35, 59, 60, 90, 125]) {
    e.staff.rf_hold_ttl.value = String(min);
    e.sb._renderPreview();
    assert.strictEqual(d.els.holdCd.textContent, holdText(min * 60000), min + '분');
  }
  assert.strictEqual(d.els.rfpvRow.innerHTML, '<article class="pcard">CARD</article>');
  assert.strictEqual(d.els.preCard.innerHTML, d.els.rfpvRow.innerHTML);
  assert.strictEqual(d.pbtn.style.display, 'none', '공고 맨 위 카드에는 [참여하기]가 없다');
  const last = e.renderInto[e.renderInto.length - 1];
  assert.strictEqual(last.el, d.els.wdCards);
  assert.strictEqual(last.o.layout, 'v18');
  assert.strictEqual(e.staff.rf_preview_listcard.innerHTML, '', '켜진 뒤에는 옛 자리에 안 그린다');
  assert.strictEqual(e.staff.rf_prev_ttl.textContent, '');
  assert.deepStrictEqual(d.head.added, ['campCardsCss', 'cwd-style', 'cwd-style-v18'], '직원 머리의 모양을 한 번씩만');
});

test('VM A5 옛 미리보기 — 종전 그대로(20:00 표기 · 옛 배치 · 옛 자리) · [전체 화면] 단추는 편집 중 + 참여형일 때만', () => {
  const e = runtime({ real: true, visible: false });
  e.staff.rf_hold_ttl.value = '35';
  // 그려진 가이드 링크 둘(target 없는 것 · 이미 새 탭인 것)
  const links = [{ target: '', rel: '' }, { target: '_blank', rel: 'opener' }], asked = [];
  e.staff.rf_preview_card.querySelectorAll = (s) => { asked.push(s); return links; };
  e.sb._renderPreview();
  assert.deepStrictEqual(asked, ['a[href]']);
  assert.deepStrictEqual(links, [{ target: '_blank', rel: 'noopener noreferrer' }, { target: '_blank', rel: 'opener' }], '옛 미리보기의 링크는 새 탭 · 이미 새 탭이면 그대로');
  assert.strictEqual(e.staff.rf_prev_ttl.textContent, '35:00');
  assert.strictEqual(e.staff.rf_preview_listcard.innerHTML, '<article class="pcard">CARD</article>');
  assert.strictEqual(e.renderInto[0].el, e.staff.rf_preview_card);
  assert.ok(!('layout' in e.renderInto[0].o), '옛 미리보기는 배치 옵션 없음');
  assert.strictEqual(e.staff.rf_preview_full.style.display, 'none');
  e.sb._recruitEditId = 'c1'; e.staff.rf_participation.checked = true;
  e.sb._renderPreview();
  assert.strictEqual(e.staff.rf_preview_full.style.display, '');
});

test('VM A6 틀을 건드리지 않는 경우 — 작은 창 자리가 없는 옛 창틀 · 옆 칸이 안 보일 때', () => {
  const old = runtime({ frame: false });
  assert.doesNotThrow(() => { old.sb._rfPvEnsure(); old.sb._rfPvRetry(); old.sb._rfPvFit(); });
  assert.strictEqual(old.sb._rfPvDoc(), null);
  assert.strictEqual(old.fetches.length, 0);
  const hid = runtime({ visible: false });
  hid.sb._rfPvEnsure();
  assert.strictEqual(hid.fetches.length, 0, '안 보일 때는 세우지 않는다');
  assert.ok(!hid.frame._rfpv);
  assert.strictEqual(hid.host.hidden, true);
  hid.sec.offsetParent = {};
  hid.sb._rfPvEnsure();
  assert.strictEqual(hid.frame._rfpv, 'wait', '보이게 된 뒤의 그리기가 세운다');
});

test('VM A6 읽기 실패 · 404 · 틀 모양 파일이 없는 문서 → 바로 옛 미리보기', async () => {
  const cases = {
    '읽기 실패': () => Promise.reject(new Error('net')),
    '404': () => Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve(GOOD_HEAD) }),
    '다른 문서': () => okRes('<style>body{}</style>\n<link rel="stylesheet" href="css/other.css">'),
  };
  for (const [name, fetch] of Object.entries(cases)) {
    const e = runtime({ fetch });
    e.sb._rfPvEnsure();
    assert.strictEqual(e.frame._rfpv, 'wait');
    assert.ok(e.sec.classList.contains('rfpv-wait'));
    assert.strictEqual(e.host.hidden, false);
    await flush();
    assertLegacy(e, name);
    assert.strictEqual(e.frame.srcdoc, '', name);
  }
});

test('VM A6 실패는 붙잡아 두지 않는다 — 다시 열면 다시 읽고 켜진다 · 성공한 것은 다시 읽지 않는다', async () => {
  const e = runtime({ fetch: (n) => (n === 1 ? Promise.reject(new Error('net')) : okRes(GOOD_HEAD)) });
  e.sb._rfPvEnsure(); await flush();
  assertLegacy(e, '첫 시도');
  e.sb._rfPvEnsure();
  assert.strictEqual(e.fetches.length, 1, '창을 다시 열기 전에는 모양을 바꾸지 않는다');
  e.sb._rfPvRetry(); e.sb._rfPvEnsure(); await flush();
  assert.strictEqual(e.fetches.length, 2, '다시 읽는다');
  e.loadOurDoc();
  assert.strictEqual(e.frame._rfpv, 'on');
  await e.sb._rfPvBase();
  assert.strictEqual(e.fetches.length, 2, '한 번 읽은 것은 다시 쓴다');
  e.sb._rfPvRetry();
  assert.strictEqual(e.frame._rfpv, 'on', '켜진 틀은 다시 열어도 그대로');
});

test('VM A6 2.5초 — 응답이 안 오면 옛 미리보기 · 늦은 응답·늦은 load 는 뒤집지 못한다 · 지난 시도는 새 시도에 끼어들지 않는다', async () => {
  let release;
  const slow = () => new Promise(r => { release = () => r({ ok: true, status: 200, text: () => Promise.resolve(GOOD_HEAD) }); });
  const e = runtime({ fetch: slow });
  e.sb._rfPvEnsure(); await flush();
  assert.strictEqual(e.frame._rfpv, 'wait');
  assert.deepStrictEqual(e.timers.map(t => t.ms), [2500], '기다리는 시간 2.5초');
  e.runTimers();
  assertLegacy(e, '시간 초과');
  release(); await flush();
  assertLegacy(e, '늦은 응답');
  assert.strictEqual(e.frame.srcdoc, '');
  assert.strictEqual(e.frame.count('load'), 0);

  const late = runtime();                       // 응답은 왔는데 작은 창 load 가 늦는 경우
  late.sb._rfPvEnsure(); await flush();
  assert.notStrictEqual(late.frame.srcdoc, '');
  late.runTimers();
  late.loadOurDoc();
  assertLegacy(late, '늦은 load');
  assert.strictEqual(late.renders, 0);
  assert.strictEqual(late.frame.count('load'), 0, '지난 듣기는 떼어 낸다');

  const again = runtime({ fetch: slow });       // 같은 읽기를 두 시도가 기다린다
  again.sb._rfPvEnsure(); again.runTimers(); again.sb._rfPvRetry(); again.sb._rfPvEnsure();
  release(); await flush();
  assert.strictEqual(again.frame.count('load'), 1);
  again.loadOurDoc();
  assert.strictEqual(again.frame._rfpv, 'on');
  assert.strictEqual(again.renders, 1);
});

test('VM A6 켜지는 길 — 빈 문서 load 는 흘려보냄 · 우리 문서면 켜고 이름 빌려 주고 다시 그림 · 크기 알림은 다음 그리기로 미룸', async () => {
  const e = runtime();
  e.sb._rfPvEnsure(); await flush();
  e.frame.fire('load');                                     // 빈 문서
  assert.strictEqual(e.frame._rfpv, 'wait', '#wdCards 없는 load 는 성공이 아니다');
  assert.strictEqual(e.renders, 0);
  assert.ok(!e.sec.classList.contains('rfpv-on'));
  assert.ok(e.timers.every(t => !t.cleared), '시간 초과는 살아 있어야 한다');
  e.loadOurDoc();
  assert.strictEqual(e.frame._rfpv, 'on');
  assert.ok(e.sec.classList.contains('rfpv-on') && !e.sec.classList.contains('rfpv-wait'));
  assert.strictEqual(e.host.hidden, false);
  assert.ok(e.timers.every(t => t.cleared));
  assert.strictEqual(e.renders, 1);
  for (const n of ['CampCards', 'CampWorkDetail', 'DriveThumb']) assert.strictEqual(e.frame.contentWindow[n], e.sb[n], '빌려 주기: ' + n);
  assert.strictEqual(e.observers.length, 2);
  assert.ok(e.observers.some(o => o instanceof e.FrameObserver && o.target === e.frame.contentDocument.els.rfpvRoot));
  assert.ok(e.observers.some(o => !(o instanceof e.FrameObserver) && o.target === e.host));
  for (const o of e.observers) assert.strictEqual(o.cb, e.sb._rfPvFitSoon, '알림 안에서 바로 크기를 바꾸면 「ResizeObserver loop」 오류');
  e.observers.forEach(o => o.cb([]));
  assert.strictEqual(e.screen.style.transform, undefined, '알림 안에서는 아무것도 안 바꾼다');
  assert.strictEqual(e.host.style.height, undefined);
  assert.strictEqual(e.rafs.length, 1, '두 알림이 다음 그리기 한 번으로');
  e.rafs.shift()();
  assert.strictEqual(e.frame.style.height, '500px');
  assert.strictEqual(e.screen.style.transform, 'scale(' + 309 / 390 + ')');
  assert.strictEqual(e.host.style.height, Math.ceil(500 * 309 / 390) + 'px');
});

test('VM A6 높이는 작은 창 높이를 0 으로 놓고 잰다 — 화면 높이 규칙(100vh)이 있어도 안 길어진다 · 옆 칸이 안 보이면 안 건드림', () => {
  const e = runtime();
  plug(e, 'on', fakeFrameDoc(FRAME_IDS));
  // 100vh 흉내: 내용 500 + 작은 창의 지금 높이
  e.frame.contentDocument.els.rfpvRoot.getBoundingClientRect = () => ({ height: 500 + (parseFloat(e.frame.style.height) || 0) });
  for (let i = 0; i < 5; i++) e.sb._rfPvFit();
  assert.strictEqual(e.frame.style.height, '500px');
  e.host.clientWidth = 0; e.frame.style.height = '123px';
  e.sb._rfPvFit();
  assert.strictEqual(e.frame.style.height, '123px');
});

/* ═══ C4~C6 — 작은 창이 벗어났을 때 · 읽기가 안 끝날 때 ═══════════════ */
test('VM C4 우리 문서만 믿는다 — 준비를 마친 바로 그 문서이고 #rfpvRoot·#wdCards 가 다 있어야 한다 · 아니면 틀을 내린다 · 켜진 상태가 아니면 아무것도 안 건드림', () => {
  const set = (state, doc, prepared) => {
    const e = runtime();
    plug(e, state, doc, prepared);
    e.frame.srcdoc = 'x';
    e.sec.classList.add('rfpv-wait', 'rfpv-on'); e.host.hidden = false;
    return e;
  };
  const look = (e) => [e.sec.classList.contains('rfpv-wait'), e.sec.classList.contains('rfpv-on'), e.host.hidden];
  const old = fakeFrameDoc(FRAME_IDS);
  const foreign = {
    '리뷰어 공고 화면(#wdCards 만 있다)': fakeFrameDoc(['wdCards']), '#rfpvRoot 만': fakeFrameDoc(['rfpvRoot']),
    '빈 문서': fakeFrameDoc([]), '문서를 못 읽음(딴 출처)': null,
  };
  // 넘어간 경우(준비해 둔 문서가 따로 있다)와, 준비해 둔 문서인데 자리가 없어진 경우 — 둘 다 내린다
  const cases = Object.entries(foreign).flatMap(([name, doc]) => [[name + ' · 딴 문서', doc, old]].concat(doc ? [[name + ' · 준비해 둔 문서', doc, doc]] : []));
  cases.push(['자리 이름은 다 있지만 준비하지 않은 새 문서', fakeFrameDoc(FRAME_IDS), old]);
  for (const [name, doc, prepared] of cases) {
    const e = set('on', doc, prepared);
    assert.strictEqual(e.sb._rfPvDoc(), null, name);
    assert.strictEqual(e.frame._rfpv, 'off', name);
    assert.deepStrictEqual(look(e), [false, false, true], name + ' — 옛 미리보기가 보여야 한다');
  }
  const thrown = set('on', null, old);
  Object.defineProperty(thrown.frame, 'contentDocument', { get() { throw new Error('cross-origin'); } });
  assert.strictEqual(thrown.sb._rfPvDoc(), null);
  assert.strictEqual(thrown.frame._rfpv, 'off', '읽다가 막혀도 내린다');
  const ours = fakeFrameDoc(FRAME_IDS), on = set('on', ours, ours);
  assert.strictEqual(on.sb._rfPvDoc(), ours);
  assert.strictEqual(on.frame._rfpv, 'on');
  assert.deepStrictEqual(look(on), [true, true, false], '우리 문서면 아무것도 안 바꾼다');
  assert.strictEqual(on.frame.srcdoc, 'x');
  for (const state of ['wait', 'off', '', undefined]) {
    for (const doc of [ours, fakeFrameDoc(['wdCards'])]) {
      const e = set(state, doc, ours);
      assert.strictEqual(e.sb._rfPvDoc(), null, String(state));
      assert.strictEqual(e.frame._rfpv, state);
      assert.deepStrictEqual(look(e), [true, true, false], String(state));
      assert.strictEqual(e.frame.srcdoc, 'x', String(state) + ' — 비우지 않는다');
    }
  }
});

test('VM C4 켜진 뒤의 load — 준비해 둔 그 문서면 그대로 · 자리 이름이 같은 새 문서면 다시 준비해 그림 · 딴 문서면 옛 미리보기 · 듣는 것은 하나', async () => {
  const e = runtime({ real: true });
  e.sb._renderPreview(); await flush();
  const d1 = e.loadOurDoc();
  assert.strictEqual(e.frame._rfpv, 'on');
  assert.strictEqual(e.frame.count('load'), 1, '켜진 뒤에도 load 를 듣는다');
  const drawn = e.renderInto.length, watched = e.observers.length;
  const lastDrawn = () => e.renderInto[e.renderInto.length - 1].el;

  e.frame.fire('load');                                     // ① 준비해 둔 그 문서의 load
  assert.strictEqual(e.renderInto.length, drawn, '다시 그릴 까닭이 없다');
  assert.strictEqual(e.observers.length, watched, '다시 준비하지 않는다');
  assert.strictEqual(e.frame._rfpvD, d1);
  assert.strictEqual(e.frame._rfpv, 'on');

  const d2 = e.loadOurDoc();                                // ② 자리 이름이 같은 새 문서
  assert.strictEqual(e.frame._rfpv, 'on');
  assert.strictEqual(e.frame._rfpvD, d2);
  for (const n of ['CampCards', 'CampWorkDetail', 'DriveThumb']) assert.strictEqual(e.frame.contentWindow[n], e.sb[n], '새 창에 다시 빌려 주기: ' + n);
  assert.strictEqual(e.observers.length, watched + 1);
  assert.strictEqual(e.observers[watched].target, d2.els.rfpvRoot, '새 문서의 크기 감시');
  assert.strictEqual(e.renderInto.length, drawn + 1);
  assert.strictEqual(lastDrawn(), d2.els.wdCards);
  assert.strictEqual(d2.els.rfpvRow.innerHTML, '<article class="pcard">CARD</article>');

  const away = fakeFrameDoc(['wdCards']);                   // ③ 딴 문서
  e.frame.contentDocument = away;
  e.frame.fire('load');
  assertLegacy(e, '딴 주소로 넘어감');
  assert.strictEqual(e.renderInto.length, drawn + 2, '다음 입력을 기다리지 않고 다시 그린다');
  assert.strictEqual(lastDrawn(), e.staff.rf_preview_card, '딴 문서가 아니라 옛 자리에');
  assert.strictEqual(e.staff.rf_preview_listcard.innerHTML, '<article class="pcard">CARD</article>');
  e.frame.fire('load');
  assert.strictEqual(e.renderInto.length, drawn + 2, '내린 뒤의 load 는 흘려보낸다');

  e.sb._rfPvRetry(); e.sb._renderPreview(); await flush();
  e.loadOurDoc();
  assert.strictEqual(e.frame._rfpv, 'on');
  assert.strictEqual(e.frame.count('load'), 1);
});

test('VM C5 리뷰어 화면 읽기는 15초에 끊는다 — 끊긴 읽기는 붙잡지 않음 · 끝나면 타이머를 지움 · AbortController 가 없어도 읽는다', async () => {
  const hang = (n, opts) => new Promise((_, rej) => opts.signal.addEventListener('abort', () => rej(new Error('aborted'))));
  const e = runtime({ abort: true, fetch: hang });
  const p = e.sb._rfPvBase();
  const rejected = assert.rejects(p, /aborted/);
  assert.deepStrictEqual(e.timers.map(t => t.ms), [15000], '끊는 타이머');
  assert.strictEqual(e.opts[0].credentials, 'same-origin');
  assert.strictEqual(e.opts[0].signal.aborted, false);
  assert.strictEqual(e.sb._rfPvBase(), p, '읽는 중에는 같은 읽기를 같이 기다린다');
  e.runTimers();
  assert.strictEqual(e.opts[0].signal.aborted, true, '15초가 지나면 끊는다');
  await rejected; await flush();
  e.sb._rfPvBase().catch(() => {});
  assert.strictEqual(e.fetches.length, 2, '끊긴 뒤에는 새로 읽는다');

  for (const [name, fetch] of [['성공', () => okRes(GOOD_HEAD)], ['실패', () => Promise.reject(new Error('net'))]]) {
    const done = runtime({ abort: true, fetch });
    await done.sb._rfPvBase().catch(() => {}); await flush();
    assert.deepStrictEqual(done.timers.map(t => [t.ms, t.cleared]), [[15000, true]], name + ' — 타이머를 지운다');
  }

  const old = runtime();                                    // AbortController 가 없는 브라우저
  assert.match(await old.sb._rfPvBase(), /reviewer-frame\.css/);
  assert.strictEqual(old.timers.length, 0);
  assert.ok(!old.opts[0].signal);

  // 창에서 겪는 순서: 2.5초에 옛 미리보기 → 아직 읽는 중에 다시 열면 같은 읽기 → 15초에 끊김 → 그다음 열 때 새로 읽어 켜짐
  const w = runtime({ abort: true, fetch: (n, opts) => (n === 1 ? hang(n, opts) : okRes(GOOD_HEAD)) });
  w.sb._rfPvEnsure();
  assert.deepStrictEqual(w.timers.map(t => t.ms), [2500, 15000]);
  w.runTimers(2500);
  assertLegacy(w, '2.5초');
  w.sb._rfPvRetry(); w.sb._rfPvEnsure();
  assert.strictEqual(w.fetches.length, 1);
  w.runTimers(2500); w.runTimers(15000); await flush();
  w.sb._rfPvRetry(); w.sb._rfPvEnsure(); await flush();
  w.loadOurDoc();
  assert.strictEqual(w.frame._rfpv, 'on');
  assert.strictEqual(w.fetches.length, 2);
});

test('VM C6 원본에 남아 있어야 하는 것 — 창을 열 때 다시 시도가 그리기보다 먼저 · 새 창 링크 한 줄 · 카드 누름을 막는 두 규칙', () => {
  const open = fnSrc(RECRUIT, 'openRecruitModal');
  const at = open.indexOf('_previewOpen = true;');
  assert.ok(at > 0, '창을 열 때 미리보기를 켜는 자리');
  const next = open.slice(at).replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '');
  const retry = next.indexOf('_rfPvRetry();'), draw = next.indexOf('_renderPreview();');
  assert.ok(retry > 0 && draw > retry, `다시 시도(${retry})가 첫 그리기(${draw})보다 먼저여야 한다`);

  const sb = { URL, location: { href: 'http://staff.test/workdesk.html' } };
  vm.createContext(sb); vm.runInContext(PV, sb);
  const bases = sb._rfPvSrcdoc(GOOD_HEAD).match(/<base\b[^>]*>/g) || [];
  assert.strictEqual(bases.length, 1, '<base> 는 하나');
  assert.match(bases[0], /\starget="_blank"/);

  assert.match(MODAL_CSS, /#recruitModal #rf_preview_listcard \*\s*\{\s*pointer-events:\s*none\s*!important;?\s*\}/, '옛 미리보기 카드');
  const nc = cssRules(RFPV_CSS).find(r => r.parts.includes('.rfpv-nc *'));
  assert.ok(nc, '틀 안 카드의 자식까지 막는 규칙');
  assert.ok(nc.parts.includes('.rfpv-nc'));
  assert.deepStrictEqual(nc.decls, [['pointer-events', 'none!important']]);
});

test('VM D3 크기 맞춤이 먼저 벗어남을 알면 그 자리에서 한 번 다시 그린다 — 우리 문서·켜지 않은 상태에서는 안 그린다', () => {
  for (const [name, state, ids, want] of [['딴 문서', 'on', ['wdCards'], 1], ['우리 문서', 'on', FRAME_IDS, 0], ['꺼진 틀', 'off', ['wdCards'], 0], ['세우는 중', 'wait', ['wdCards'], 0]]) {
    const e = runtime();
    if (ids === FRAME_IDS) plug(e, state, ourDoc()); else plug(e, state, fakeFrameDoc(ids), ourDoc());
    e.sb._rfPvFit();
    assert.strictEqual(e.renders, want, name);
    e.sb._rfPvFit();
    assert.strictEqual(e.renders, want, name + ' — 두 번째에는 더 안 그린다');
    assert.strictEqual(e.frame._rfpv, want ? 'off' : state, name);
  }
  // 진짜 _renderPreview 를 태워도 되돌아 부르지 않고(맴돌지 않고) 옛 자리에 지금 값을 그린다
  const real = runtime({ real: true });
  real.frame._rfpv = 'on'; real.frame.contentDocument = fakeFrameDoc(['wdCards']);
  real.staff.rf_hold_ttl.value = '35';
  real.sb._rfPvFit();
  assert.strictEqual(real.staff.rf_prev_ttl.textContent, '35:00');
  assert.strictEqual(real.staff.rf_preview_listcard.innerHTML, '<article class="pcard">CARD</article>');
  assert.strictEqual(real.cardCalls, 1, '한 번만 그린다');
});

test('VM D4 옆 칸 폭 감시는 하나 — 켜고 · 잃고 · 다시 켜기를 세 번 해도 더 만들지 않는다', async () => {
  const e = runtime();
  for (let i = 1; i <= 3; i++) {
    e.sb._rfPvRetry(); e.sb._rfPvEnsure(); await flush();
    e.loadOurDoc();
    assert.strictEqual(e.frame._rfpv, 'on', i + '번째 켜기');
    e.frame.contentDocument = fakeFrameDoc(['wdCards']);
    assert.strictEqual(e.sb._rfPvDoc(), null);
    assert.strictEqual(e.frame._rfpv, 'off', i + '번째 잃기');
  }
  const staffSide = e.observers.filter(o => !(o instanceof e.FrameObserver));
  assert.strictEqual(staffSide.length, 1, '직원 창의 감시자 수');
  assert.strictEqual(staffSide[0].target, e.host);
  assert.strictEqual(e.observers.length - staffSide.length, 3, '작은 창 안 감시는 문서마다 새로(옛 문서와 함께 사라진다)');
});

/* ═══ E — vm: 다시 실린 문서 · 그리다 난 예외 · 내린 틀 · 못 하는 브라우저 ═════ */
test('VM E2 늦게 온 앞 시도의 문서로 켜진 뒤 — 뒤이어 실린 새 문서를 다시 준비해 거기에 그린다', async () => {
  const e = runtime({ real: true });
  e.sb._renderPreview(); await flush();                     // 첫 시도가 내용을 넣음
  assert.notStrictEqual(e.frame.srcdoc, '');
  e.runTimers();
  assertLegacy(e, '첫 시도 시간 초과');
  e.sb._rfPvRetry(); e.sb._renderPreview(); await flush();  // 둘째 시도가 내용을 넣음
  assert.strictEqual(e.frame._rfpv, 'wait');
  const d1 = e.loadOurDoc();                                // 먼저 도착하는 것은 첫 문서
  assert.strictEqual(e.frame._rfpv, 'on');
  assert.strictEqual(e.frame._rfpvD, d1);
  assert.strictEqual(e.frame.count('load'), 1, '지난 시도의 듣기는 남지 않는다');
  const intoFirst = () => e.renderInto.filter(r => r.el === d1.els.wdCards).length, before = intoFirst();
  e.sb.CampCards.cardHtml = () => '<article class="pcard">TWO</article>';
  const d2 = e.loadOurDoc();                                // 이어서 둘째 문서
  assert.strictEqual(e.frame._rfpvD, d2);
  for (const n of ['CampCards', 'CampWorkDetail', 'DriveThumb']) assert.strictEqual(e.frame.contentWindow[n], e.sb[n], '빌려 주기: ' + n);
  assert.ok(e.observers.some(o => o instanceof e.FrameObserver && o.target === d2.els.rfpvRoot));
  assert.strictEqual(d2.els.rfpvRow.innerHTML, '<article class="pcard">TWO</article>');
  assert.strictEqual(d2.els.preCard.innerHTML, '<article class="pcard">TWO</article>');
  assert.strictEqual(e.renderInto[e.renderInto.length - 1].el, d2.els.wdCards);
  assert.strictEqual(d1.els.rfpvRow.innerHTML, '<article class="pcard">CARD</article>', '버린 문서에는 더 안 그린다');
  assert.strictEqual(intoFirst(), before);
});

/** el 이 when 에 맞으면 작업내용 그리기가 예외를 낸다. 돌려주는 함수를 부르면 낫는다 */
function boom(e, when) {
  const orig = e.sb.CampWorkDetail.renderInto;
  e.sb.CampWorkDetail.renderInto = (el, d, o) => { if (when(el)) throw new Error('boom'); orig(el, d, o); };
  return () => { e.sb.CampWorkDetail.renderInto = orig; };
}
const onFrame = () => {
  const e = runtime({ real: true }), d = plug(e, 'on', ourDoc());
  e.sec.classList.add('rfpv-on'); e.host.hidden = false; e.frame.srcdoc = 'x';
  return { e, d };
};

test('VM E3 켜진 틀에 그리다 예외 — 던지지 않고 틀을 내린 뒤 옛 미리보기에 한 번 더 그린다', () => {
  const { e, d } = onFrame();
  boom(e, el => el === d.els.wdCards);
  assert.doesNotThrow(() => e.sb._renderPreview());
  assertLegacy(e, '그리다 예외');
  assert.strictEqual(e.frame.srcdoc, '');
  assert.strictEqual(e.staff.rf_preview_listcard.innerHTML, '<article class="pcard">CARD</article>');
  assert.strictEqual(e.renderInto[e.renderInto.length - 1].el, e.staff.rf_preview_card);
  assert.strictEqual(e.sb._renderPreview._in, false);
});

test('VM E3 켜지 않은 상태의 예외는 그대로 던진다 · 두 번째 예외도 던진다 · 어느 쪽이든 다음 호출은 처음부터', () => {
  for (const state of ['', 'off', 'wait']) {
    const e = runtime({ real: true, visible: false });
    e.frame._rfpv = state; e.frame.srcdoc = 'x';
    let n = 0; const heal = boom(e, () => ++n);
    assert.throws(() => e.sb._renderPreview(), /boom/, '상태 ' + state);
    assert.strictEqual(n, 1, state + ' — 다시 그리지 않는다');
    assert.strictEqual(e.frame._rfpv, state);
    assert.strictEqual(e.frame.srcdoc, 'x', state + ' — 틀을 건드리지 않는다');
    assert.strictEqual(e.sb._renderPreview._in, false, state);
    heal(); e.sb._renderPreview();
    assert.strictEqual(e.renderInto.length, 1);
  }
  const { e } = onFrame();
  let n = 0; const heal = boom(e, () => ++n);               // 옛 자리에 다시 그릴 때도 예외
  assert.throws(() => e.sb._renderPreview(), /boom/);
  assert.strictEqual(n, 2, '한 번만 더 해 본다');
  assert.strictEqual(e.frame._rfpv, 'off');
  assert.strictEqual(e.sb._renderPreview._in, false);
  heal(); e.sb._renderPreview();
  assert.strictEqual(e.renderInto.length, 1);
});

test('VM E6 내린 틀은 비운다 — 넘어간 화면이 가려진 채 돌지 않게 · 비우기가 막혀도 옛 미리보기는 나온다', () => {
  const lost = () => { const e = runtime(); plug(e, 'on', fakeFrameDoc(['wdCards']), ourDoc()); e.host.hidden = false; e.sec.classList.add('rfpv-on'); return e; };
  const e = lost();
  e.frame.srcdoc = '<p>x</p>';
  assert.strictEqual(e.sb._rfPvDoc(), null);
  assert.strictEqual(e.frame.srcdoc, '');
  assert.strictEqual(e.frame._rfpvD, null);
  const stuck = lost();
  Object.defineProperty(stuck.frame, 'srcdoc', { get: () => 'x', set() { throw new Error('no'); } });
  assert.doesNotThrow(() => stuck.sb._rfPvDoc());
  assertLegacy(stuck, '비우기 실패');
});

test('VM E7 틀을 못 하는 브라우저(fetch · DOMParser · srcdoc 가 없음) — 읽지 않고 옛 미리보기', () => {
  const lacks = { fetch: (e) => { e.sb.fetch = undefined; }, DOMParser: (e) => { e.sb.DOMParser = undefined; }, srcdoc: (e) => { delete e.frame.srcdoc; } };
  for (const [name, cut] of Object.entries(lacks)) {
    const e = runtime();
    cut(e);
    assert.doesNotThrow(() => e.sb._rfPvEnsure(), name);
    assertLegacy(e, name + ' 없음');
    assert.strictEqual(e.fetches.length, 0, name);
    assert.strictEqual(e.timers.length, 0, name);
  }
});

test('VM E7 길이를 못 잰 때(0) — 작은 창 높이를 지난번 값으로 되돌리고 배율·틀 높이는 그대로', () => {
  const e = runtime(), d = plug(e, 'on', fakeFrameDoc(FRAME_IDS));
  let h = 0;
  d.els.rfpvRoot.getBoundingClientRect = () => ({ height: h });
  e.frame.style.height = '7px';
  e.sb._rfPvFit();
  assert.strictEqual(e.frame.style.height, '0px', '한 번도 못 쟀으면 0');
  h = 500; e.sb._rfPvFit();
  const sizes = () => [e.frame.style.height, e.screen.style.transform, e.screen.style.height, e.host.style.height];
  const fitted = sizes();
  assert.strictEqual(fitted[0], '500px');
  h = 0; e.host.clientWidth = 200; e.sb._rfPvFit();
  assert.deepStrictEqual(sizes(), fitted);
});

/* ═══ B — 브라우저: 진짜 campaign.html · css · js 를 http 로 ═══════════ */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAIAQMAAAD+wSzIAAAABlBMVEX/AAD///9BHTQRAAAAD0lEQVQI12P4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');
const INPUTS = ['rf_title', 'rf_hold_ttl', 'rf_wd_product', 'rf_wd_review', 'rf_wd_notes', 'rf_landing_url', 'rf_required_delivery_memo'];
const VALUES = { rf_title: '[가짜] 유기농 수건 세트', rf_hold_ttl: '20', rf_wd_product: '가짜 수건 세트\n2장 · 12,000원', rf_wd_review: '사진 2장 이상', rf_wd_notes: '포장 그대로', rf_landing_url: 'https://shop.example/p/1' };
const STUBS = `var API_BASE_URL = ''; var _recruitEditId = 'fake1'; var openReviewerPreview = function(){};
var _rfFirstUnitGuide = function(){ return null; }; var _igUrls = function(){ return []; };
function _buildCardPreviewData(){
  var t = Date.now(), iso = function(h){ return new Date(t + h * 3600e3).toISOString(); };
  return { id: 'fake1', title: document.getElementById('rf_title').value, participation_mode: true, status: 'active', state: 'open',
    channel: '네이버', delivery_type: '실배송', is_popular: true, review_fee: 3000, thumbnail_url: location.origin + '/thumb.png',
    opensAt: iso(-3), closesAt: iso(5), cutoffAt: iso(3), dailyQuota: 10, todayCount: 3 };
}
`;
function harness({ old, noRun, hidden }) {
  let aside = ASIDE;
  if (old) {   // 옛 창틀: 휴대폰 틀도, 옛 묶음이라는 껍데기도 없이 옛 세 자리만
    aside = aside.replace(/<div id="rf_preview_phone"[\s\S]*?<\/iframe><\/div><\/div>/, '')
      .replace('<div id="rf_preview_legacy">', '').replace('</div><!-- /rf_preview_legacy -->', '');
    assert.ok(!/id="rf_preview_(phone|frame|legacy)"/.test(aside.replace(/<!--[\s\S]*?-->/g, '')));
  }
  const inputs = INPUTS.map(id => `<textarea id="${id}" hidden>${VALUES[id] || ''}</textarea>`).join('')
    + '<input type="checkbox" id="rf_participation" checked hidden>';
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><style>body{margin:0}.rf-side{display:block;width:309px}
${PV_CSS_LINES}</style>${hidden ? '<style id="hideSide">.rf-side{display:none!important}</style>' : ''}</head><body><div id="recruitModal">${aside}</div>${inputs}
<script src="js/drive-thumb.js"></script><script src="js/campaign-cards.js"></script><script src="js/campaign-workdetail.js"></script>
${noRun ? '' : '<script src="slices.js"></script><script>window.__t0 = performance.now(); _renderPreview();</script>'}</body></html>`;
}
async function startSite() {
  const st = { hits: [] };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'); const p = u.pathname;
    st.hits.push(p);
    const send = (code, body, type) => { res.statusCode = code; if (type) res.setHeader('Content-Type', type); res.end(body); };
    if (p === '/h.html') return send(200, harness({ old: u.searchParams.has('old'), noRun: u.searchParams.has('norun'), hidden: u.searchParams.has('hidden') }), 'text/html; charset=utf-8');
    if (p === '/slices.js') return send(200, [STUBS, PV, RENDER_CARD, RENDER].join('\n'), 'text/javascript; charset=utf-8');
    if (p === '/thumb.png') return send(200, PNG, 'image/png');
    if (p === '/favicon.ico') return send(204, '');
    const file = path.join(FRONT, path.normalize(p));
    let body; try { body = fs.readFileSync(file); } catch (_) { return send(404, ''); }
    const ext = path.extname(file);
    send(200, body, ext === '.html' ? 'text/html; charset=utf-8' : ext === '.css' ? 'text/css' : ext === '.js' ? 'text/javascript' : 'application/octet-stream');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  st.base = 'http://127.0.0.1:' + server.address().port;
  st.close = () => new Promise(r => { server.closeAllConnections && server.closeAllConnections(); server.close(r); });
  return st;
}

const engines = ['chromium', 'webkit'];   // Playwright 가 없어도 시험 이름은 등록해 「건너뜀」으로 드러낸다
const browsers = {};
let site = null;
nodeTest.before(async () => {
  if (!pw) return;
  site = await startSite();
  // 클라우드 환경은 설치된 Chromium 이 Playwright 가 기대하는 빌드와 달라 PW_CHROMIUM 을 쓴다(AGENTS.md 「브라우저 자동화」)
  // 하나씩 띄운다 — 동시에 띄우면 한쪽이 실패할 때 늦게 뜬 다른 브라우저를 아무도 안 닫아 시험이 끝나지 않는다
  for (const e of engines) browsers[e] = await pw[e].launch({ executablePath: (e === 'chromium' && process.env.PW_CHROMIUM) || pw[e].executablePath() });
});
nodeTest.after(async () => {
  await Promise.all(engines.map(e => browsers[e] && browsers[e].close()));
  if (site) await site.close();
});

/** 새 화면 한 장. before(page) 는 열기 전에(경로 가로채기 등). fn(page, errors) */
async function scene(engine, fn, { query = '', before } = {}) {
  const ctx = await browsers[engine].newContext({ viewport: { width: 1280, height: 2400 } });
  try {
    // 리뷰어 머리의 바깥 CDN 모양은 빈 답으로 바로 — 느린 CDN 이 2.5초를 넘겨 시험이 흔들리지 않게
    await ctx.route(u => u.hostname !== '127.0.0.1', route => route.fulfill({ status: 200, body: '', contentType: route.request().resourceType() === 'stylesheet' ? 'text/css' : 'application/octet-stream' }));
    const page = await ctx.newPage();
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', e => errors.push('pageerror: ' + e.message));
    page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
    if (before) await before(page);
    await page.goto(site.base + '/h.html' + query);
    await fn(page, errors);
  } finally { await ctx.close(); }
}
// 틀은 2.5초면 켜짐·꺼짐을 스스로 정한다 — 그보다 조금 넉넉한 한도 하나. 틀이 못 서는 고장에서 시험마다 15초씩 붙잡지 않는다
const FRAME_CAP = 6000;
async function stateIs(page, want) {   // 'on' 을 기다리는데 'off' 로 떨어지면 바로 실패
  const got = await page.waitForFunction(w => { const s = document.getElementById('rf_preview_frame')._rfpv; return (s === w || (w === 'on' && s === 'off')) && s; }, want, { timeout: FRAME_CAP });
  assert.strictEqual(await got.jsonValue(), want, '휴대폰 틀 상태');
}
const frames2 = (page) => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 60)))));
async function settled(page) {
  await page.waitForFunction(() => { const d = document.getElementById('rf_preview_frame').contentDocument; return !!d && d.images.length > 0 && Array.from(d.images).every(i => i.complete); }, null, { timeout: FRAME_CAP });
  await frames2(page);
}
async function turnedOn(page) { await stateIs(page, 'on'); await settled(page); }
/** 틀 안에서 새로고침 — 새 문서가 준비돼 다 그려질 때까지.
 *  화면이 조용해진 뒤에 누른다: 새 문서의 load 전에 다시 그리기·길이 맞춤이 끼면 화면은 옛 미리보기로 내려간다(알려 둔 동작 — 여기서는 안 본다) */
async function reloadFrame(page) {
  await settled(page);
  await page.evaluate(() => { const f = document.getElementById('rf_preview_frame'); window.__old = f.contentDocument; f.contentWindow.location.reload(); });
  await page.waitForFunction(() => {
    const f = document.getElementById('rf_preview_frame'), d = f.contentDocument;
    return f._rfpv === 'off' || (!!d && d !== window.__old && f._rfpvD === d && !!d.querySelector('#wdCards > *'));
  }, null, { timeout: FRAME_CAP });
  await turnedOn(page);
}
const shown = (page) => page.evaluate(() => {
  const vis = (id) => { const e = document.getElementById(id); return !!e && e.getClientRects().length > 0; };
  return { phone: vis('rf_preview_phone'), legacy: vis('rf_preview_legacy'), state: document.getElementById('rf_preview_frame')._rfpv };
});
/** 작은 창이 지금 어디에 있나 — 그대로면 STILL */
const frameAt = (page) => page.evaluate(() => { const f = document.getElementById('rf_preview_frame'); return [f.contentWindow.location.href, !!f.contentDocument.getElementById('rfpvRoot'), f._rfpv]; });
const STILL = ['about:srcdoc', true, 'on'];
/** 작은 창 안 n번째 요소의 화면 좌표(틀 자리 + 요소 자리 × 배율). 안 그려졌으면 null */
const framePoint = (page, sel, n = 0) => page.evaluate(([s, i]) => {
  const f = document.getElementById('rf_preview_frame'), el = f.contentDocument.querySelectorAll(s)[i];
  if (!el || !el.getClientRects().length) return null;
  const b = f.getBoundingClientRect(), k = b.width / f.offsetWidth, r = el.getBoundingClientRect();
  return { x: b.left + (r.left + r.width / 2) * k, y: b.top + (r.top + r.height / 2) * k };
}, [sel, n]);
/** 새 창이 열려야 하는 동작 — 열린 창은 닫는다 */
async function opensNewPage(page, act, what) {
  const popup = page.context().waitForEvent('page', { timeout: 5000 });
  await act();
  const p = await popup.catch(() => assert.fail(what + ' — 새 창이 안 열렸다'));
  await p.close();
}
/** 틀 앞 입력칸에서 Tab 으로 틀 뒤 입력칸까지 — 지나간 자리. 사파리는 Option+Tab 이라야 링크·단추에도 선다 */
async function tabWalk(page, engine) {
  await page.evaluate(() => {
    for (const [id, where] of [['before', 'beforebegin'], ['after', 'afterend']]) {
      if (document.getElementById(id)) continue;
      const i = document.createElement('input'); i.id = id; document.getElementById('recruitModal').insertAdjacentElement(where, i);
    }
  });
  await page.focus('#before');
  const seen = [];
  for (let i = 0; i < 25 && seen[seen.length - 1] !== 'after'; i++) {
    await page.keyboard.press(engine === 'webkit' ? 'Alt+Tab' : 'Tab');
    seen.push(await page.evaluate(() => {
      const a = document.activeElement;
      if (a.id !== 'rf_preview_frame') return a.id || a.tagName;
      const x = a.contentDocument.activeElement;
      return x.closest('.rfpv-nc') ? 'card' : x === a.contentDocument.body ? 'frame' : 'frame:' + x.tagName;
    }));
  }
  return seen;
}
/* 선택지별 가이드의 「target 없는 링크」를 진짜 길로 만든다: 오더 평문(_woPlainGuideToHtml) → 선택지 행 → _rfFirstUnitGuide·_ugCompose → 공용 렌더러.
   가짜로 두는 것은 행의 DOM 과 편집기 쪽 이름(_ugDocSync·_ugSig·_rfGroupUnit·_rfRowProductName)뿐이다. */
const GUIDE_LINK = 'https://example.test/x';
const GUIDE_TEXT = '검색해서 ' + GUIDE_LINK + ' 로 들어가세요\nhttps://example.test/api/order/guide-image/abcdefghijklmnopqrstuvwx';
const GUIDE_SRC = () => [fnSrc(rd('js/work-order-detail.js'), '_woPlainGuideToHtml'), fnSrc(RECRUIT, '_ugCompose'), fnSrc(RECRUIT, '_rfFirstUnitGuide'),
  "function _ugDocSync(){} function _ugSig(){ return 's1'; } function _rfGroupUnit(){ return 'option'; } function _rfRowProductName(){ return '가짜 수건'; }"].join('\n');
const addGuide = (page) => page.evaluate(([src, text]) => {
  (0, eval)(src);
  window._igState = { u0: [] };
  const box = document.createElement('div'); box.id = 'rf_opt_rows'; box.hidden = true;
  box.innerHTML = '<div class="rf-opt-row" data-ig="u0" data-ug-sig="s1"><input class="rf-opt-name" value="기본"></div>';
  document.body.appendChild(box);
  const raw = _woPlainGuideToHtml(text);
  box.firstChild.dataset.ugRaw = raw;
  _renderPreview();
  return raw;
}, [GUIDE_SRC(), GUIDE_TEXT]);

for (const engine of engines) {
  test(`${engine} B1 켜진 틀 — 휴대폰만 보이고 안은 폭 390 리뷰어 모양 · 카드 두 자리 · v18 · 관리자 단추·[참여하기] 숨김 · 스크립트 0`, async () => {
    await scene(engine, async (page, errors) => {
      await turnedOn(page);
      assert.deepStrictEqual(await shown(page), { phone: true, legacy: false, state: 'on' });
      const hex = /--rv-paper:\s*#([0-9a-f]{6})/i.exec(FRAMECSS)[1];
      const paper = `rgb(${[0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;
      const r = await page.evaluate(() => {
        const f = document.getElementById('rf_preview_frame'), d = f.contentDocument, w = f.contentWindow;
        const q = (s) => d.querySelector(s), disp = (el) => el && w.getComputedStyle(el).display;
        const link = q('head link[href*="reviewer-frame.css"]');
        const probes = ['peditchip', 'pmochip', 'pt-pop-toggle'].map(c => { const b = d.createElement('button'); b.className = c; q('#rfpvRow .pcard').appendChild(b); const v = disp(b); b.remove(); return v; });
        return {
          width: w.innerWidth, bg: w.getComputedStyle(d.body).backgroundColor,
          titles: [q('#rfpvRow .pcard .ptitle'), q('#preCard .pcard .ptitle')].map(x => x && x.textContent.trim()),
          pbtn: [disp(q('#preCard .pbtn')), disp(q('#rfpvRow .pbtn'))],
          names: ['.rc-list.rc-view-row > .pcards-grid#rfpvRow', '.sec > #preCard', '#vJoined > .holdbar > .l + .v#holdCd', '#vJoined > .sec > #wdCards + .cardbx#orderBox'].filter(s => !q(s)),
          v18: q('#wdCards').classList.contains('cwd-v18'), hold: q('#holdCd').textContent,
          lib: ['campCardsCss', 'cwd-style', 'cwd-style-v18'].map(id => { const s = d.getElementById(id); return !!(link && s && s.parentNode === d.head && (link.compareDocumentPosition(s) & 4)); }),
          tail: Array.from(d.head.children).slice(-3).map(n => n.id).sort(),
          scripts: d.querySelectorAll('script').length, probes,
          lent: ['CampCards', 'CampWorkDetail', 'DriveThumb'].filter(n => w[n] !== window[n] || !w[n]),
          full: document.getElementById('rf_preview_full').getClientRects().length > 0,
        };
      });
      assert.strictEqual(r.width, 390);
      assert.strictEqual(r.bg, paper, '종이색 바탕 = 리뷰어 틀');
      assert.deepStrictEqual(r.titles, [VALUES.rf_title, VALUES.rf_title]);
      assert.strictEqual(r.pbtn[0], 'none', '공고 맨 위 카드의 [참여하기]는 숨김');
      assert.ok(r.pbtn[1] && r.pbtn[1] !== 'none', '홈 목록 줄의 단추는 그대로: ' + r.pbtn[1]);
      assert.deepStrictEqual(r.names, [], '자리 구조');
      assert.ok(r.v18, '참여한 뒤 화면은 v18 배치');
      assert.strictEqual(r.hold, '20 : 00');
      assert.deepStrictEqual(r.lib, [true, true, true], '카드·작업내용 모양이 틀 모양 파일 뒤에');
      assert.deepStrictEqual(r.tail, ['campCardsCss', 'cwd-style', 'cwd-style-v18'], '머리 맨 끝에 붙는다(리뷰어 화면에서 붙는 자리)');
      assert.strictEqual(r.scripts, 0);
      assert.deepStrictEqual(r.probes, ['none', 'none', 'none'], '관리자 단추는 리뷰어에게 없다');
      assert.deepStrictEqual(r.lent, []);
      assert.ok(r.full, '[전체 화면으로 보기]는 틀이 켜져도 보인다');
      assert.deepStrictEqual(errors, []);
    });
  });

  test(`${engine} B2 배율·높이 — 칸 폭에 맞춰 줄이고 구역 이름은 11px 로 · 여러 번 맞춰도 안 길어진다`, async (t) => {
    await scene(engine, async (page, errors) => {
      await turnedOn(page);
      const m = await page.evaluate(() => {
        const host = document.getElementById('rf_preview_phone'), f = document.getElementById('rf_preview_frame'), d = f.contentDocument;
        const k = host.clientWidth / 390;
        return {
          k, scale: new DOMMatrix(getComputedStyle(f.parentElement).transform).a,
          hostH: host.clientHeight, rootH: d.getElementById('rfpvRoot').getBoundingClientRect().height,
          note: parseFloat(f.contentWindow.getComputedStyle(d.querySelector('.rfpv-note')).fontSize),
        };
      });
      assert.ok(m.k > 0.5 && m.k < 1, '옆 칸에서는 줄여 보인다: ' + m.k);
      assert.ok(Math.abs(m.scale - m.k) <= 0.005, JSON.stringify(m));
      assert.ok(Math.abs(m.hostH - m.rootH * m.k) <= 2, '틀 높이 = 내용 × 배율 ' + JSON.stringify(m));
      assert.ok(Math.abs(m.note * m.k - 11) <= 0.3, '구역 이름이 화면에서 11px: ' + m.note * m.k);
      const g = await page.evaluate(() => {
        const f = document.getElementById('rf_preview_frame'), d = f.contentDocument;
        const five = () => { const h = []; for (let i = 0; i < 5; i++) { _rfPvFit(); h.push(f.offsetHeight); } return h; };
        _rfPvFit();
        const base = f.offsetHeight, plain = five();
        // 리뷰어 화면에 「화면 높이만큼 차지」 규칙이 새로 생겨도(작은 창 규칙이 못 푼 것) 길어지면 안 된다
        const st = d.createElement('style'); st.textContent = '.sec{min-height:100vh}'; d.head.appendChild(st);
        const vh = five();
        // 대조: 0 으로 놓는 줄을 뺀 판은 실제로 길어진다(위 검사가 헛것이 아니라는 확인)
        const bad = (0, eval)('(' + _rfPvFit.toString().replace('frame.style.height = "0px";', '') + ')');
        bad(); const b1 = f.offsetHeight; bad(); const b2 = f.offsetHeight;
        st.remove(); _rfPvFit();
        const p0 = f.offsetHeight; bad(); bad(); bad(); const p3 = f.offsetHeight; _rfPvFit();
        return { base, plain, vh, b1, b2, p0, p3 };
      });
      for (const h of g.plain.concat(g.vh)) assert.ok(Math.abs(h - g.base) <= 1, '맞출 때마다 길어진다: ' + JSON.stringify(g));
      assert.ok(g.b2 > g.b1 + 100, '대조판이 길어지지 않으면 이 검사는 그 줄을 지키지 못한다: ' + JSON.stringify(g));
      t.diagnostic(`지금 리뷰어 모양만으로는(0 줄 뺀 판) ${g.p0}px → 세 번 뒤 ${g.p3}px`);
      // 크기 알림 「안에서」는 아직 안 바뀌어야 한다 — 화면 코드보다 늦게 만든 감시자는 같은 알림 차례에서 그 뒤에 불린다
      const n = await page.evaluate(() => new Promise(done => {
        const host = document.getElementById('rf_preview_phone'), screen = document.querySelector('.rfpv-screen');
        const scale = () => new DOMMatrix(getComputedStyle(screen).transform).a;
        let first = true, before = 0;
        const ro = new ResizeObserver(() => {
          if (first) { first = false; requestAnimationFrame(() => setTimeout(() => { before = scale(); document.querySelector('.rf-side').style.width = '260px'; })); return; }
          ro.disconnect(); done({ before, during: scale() });
        });
        ro.observe(host);
      }));
      assert.ok(Math.abs(n.during - n.before) < 0.001, '알림 안에서 바로 크기를 바꾼다: ' + JSON.stringify(n));
      // 그다음 그리기에서는 새 폭에 맞는다(위 「안 바뀜」이 감시자가 죽어서가 아니라는 확인)
      await page.waitForFunction((old) => {
        const a = new DOMMatrix(getComputedStyle(document.querySelector('.rfpv-screen')).transform).a;
        return a < old - 0.05 && Math.abs(a - document.getElementById('rf_preview_phone').clientWidth / 390) < 0.005;
      }, n.before, { timeout: 5000 });
      assert.deepStrictEqual(errors, []);
    });
  });

  test(`${engine} B3 따라 그리기 — 제목·대기 시간·특이사항을 고치면 같은 작은 창 안이 바뀌고 길이도 따라온다`, async () => {
    await scene(engine, async (page, errors) => {
      await turnedOn(page);
      const before = await page.evaluate(() => { window.__doc = document.getElementById('rf_preview_frame').contentDocument; return document.getElementById('rf_preview_phone').clientHeight; });
      await page.evaluate(() => {
        document.getElementById('rf_title').value = '[가짜] 바뀐 제목';
        document.getElementById('rf_hold_ttl').value = '35';
        document.getElementById('rf_wd_notes').value = Array.from({ length: 14 }, (_, i) => `바뀐 특이사항 ${i + 1}번째 줄`).join('\n');
        _renderPreview();
      });
      await settled(page);
      const r = await page.evaluate(() => {
        const d = document.getElementById('rf_preview_frame').contentDocument;
        return {
          same: d === window.__doc, titles: ['#rfpvRow', '#preCard'].map(s => d.querySelector(s + ' .ptitle').textContent.trim()),
          hold: d.getElementById('holdCd').textContent, notes: d.getElementById('wdCards').textContent.includes('바뀐 특이사항 14번째 줄'),
          hostH: document.getElementById('rf_preview_phone').clientHeight,
        };
      });
      assert.ok(r.same, '다시 읽어들이지 않는다');
      assert.deepStrictEqual(r.titles, ['[가짜] 바뀐 제목', '[가짜] 바뀐 제목']);
      assert.strictEqual(r.hold, '35 : 00');
      assert.ok(r.notes);
      assert.ok(r.hostH > before + 50, `틀이 길어진다 ${before} → ${r.hostH}`);
      assert.deepStrictEqual(errors, []);
    });
  });

  test(`${engine} B4 못 세우면 옛 미리보기 — 읽기 실패 · 404 · 다른 문서 → 다시 열면 틀`, async () => {
    const ways = {
      '읽기 실패': (route) => route.abort(),
      '404': (route) => route.fulfill({ status: 404, body: '' }),
      '다른 문서': (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<!doctype html><html><head><style>body{}</style></head><body></body></html>' }),
    };
    for (const [name, handler] of Object.entries(ways)) {
      await scene(engine, async (page) => {
        await stateIs(page, 'off');
        assert.deepStrictEqual(await shown(page), { phone: false, legacy: true, state: 'off' }, name);
        assert.strictEqual(await page.evaluate(() => document.querySelectorAll('#rf_preview_listcard .pcard').length), 1, name + ' — 옛 미리보기가 그려져 있다');
        assert.strictEqual(await page.evaluate(() => document.getElementById('rf_prev_ttl').textContent), '20:00', name);
        await page.unroute('**/campaign.html');
        await page.evaluate(() => { _rfPvRetry(); _renderPreview(); });
        await turnedOn(page);
        assert.deepStrictEqual(await shown(page), { phone: true, legacy: false, state: 'on' }, name + ' 뒤 다시 열기');
      }, { before: (page) => page.route('**/campaign.html', handler) });
    }
  });

  test(`${engine} B6 옛/새 파일이 섞여도 옛 미리보기 — 옛 창틀 + 새 화면 코드 · 새 창틀 + 틀을 모르는 화면 코드`, async () => {
    const from = site.hits.length;
    await scene(engine, async (page, errors) => {
      await page.evaluate(() => { document.getElementById('rf_hold_ttl').value = '35'; _renderPreview(); });
      const r = await page.evaluate(() => ({
        list: document.querySelectorAll('#rf_preview_listcard .pcard').length, card: document.querySelectorAll('#rf_preview_card .cwd-box').length,
        v18: !!document.querySelector('.cwd-v18'), ttl: document.getElementById('rf_prev_ttl').textContent,
      }));
      assert.strictEqual(r.list, 1);
      assert.ok(r.card > 0);
      assert.ok(!r.v18, '옛 미리보기는 종전 배치');
      assert.strictEqual(r.ttl, '35:00');
      assert.deepStrictEqual(errors, []);
    }, { query: '?old=1' });
    assert.ok(!site.hits.slice(from).includes('/campaign.html'), '틀 자리가 없으면 리뷰어 화면을 읽지 않는다');
    await scene(engine, async (page) => {
      assert.deepStrictEqual(await page.evaluate(() => ['rf_preview_phone', 'rf_preview_legacy'].map(id => document.getElementById(id).getClientRects().length > 0)), [false, true]);
    }, { query: '?norun=1' });
  });

  test(`${engine} B5 화면 오류 0 — 켜기 · 다시 그리기 · 옆 칸 폭 바꾸기 · 숨겼다 보이기 · 카드 사진의 onload 가 작은 창에서 실제로 돈다`, async () => {
    await scene(engine, async (page, errors) => {
      await turnedOn(page);
      await page.evaluate(() => { const c = window.CampCards, orig = c._thumbOk; window.__ok = 0; c._thumbOk = function (img) { window.__ok++; return orig.call(this, img); }; document.getElementById('rf_title').value = '[가짜] 다시'; _renderPreview(); });
      await settled(page);
      await page.waitForFunction(() => window.__ok > 0, null, { timeout: 5000 });
      for (const w of ['260px', '420px', '309px']) {
        await page.evaluate((x) => { document.querySelector('.rf-side').style.width = x; }, w);
        await page.waitForFunction(() => { const h = document.getElementById('rf_preview_phone'), s = document.querySelector('.rfpv-screen'); return Math.abs(new DOMMatrix(getComputedStyle(s).transform).a - Math.min(1, h.clientWidth / 390)) < 0.005; });
        await frames2(page);
      }
      await page.evaluate(() => { document.querySelector('.rf-side').style.display = 'none'; _renderPreview(); });
      await frames2(page);
      await page.evaluate(() => { document.querySelector('.rf-side').style.display = ''; });
      await frames2(page);
      // 옆 칸이 화면보다 길 때 — 마우스를 휴대폰 틀 위에 두고 굴려도 옆 칸이 넘어간다(틀이 넘김을 삼키면 아래를 못 본다)
      const room = await page.evaluate(() => {
        const a = document.getElementById('rf_preview_area');   // 창틀의 flex:1 이 높이 지정을 덮으므로 flex 를 끈다
        a.style.flex = 'none'; a.style.height = '400px'; a.style.overflowY = 'auto'; a.scrollTop = 0;
        return a.scrollHeight - a.clientHeight;
      });
      assert.ok(room > 100, '넘길 거리가 있어야 이 검사가 뜻이 있다: ' + room);
      const box = await page.locator('#rf_preview_area').boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + 200);
      assert.strictEqual(await page.evaluate(([x, y]) => document.elementFromPoint(x, y).id, [box.x + box.width / 2, box.y + 200]), 'rf_preview_frame', '마우스가 휴대폰 틀 위에 있다');
      await page.mouse.wheel(0, 300);
      await page.waitForFunction(() => document.getElementById('rf_preview_area').scrollTop > 0, null, { timeout: 5000 });
      assert.deepStrictEqual(errors, []);
      // 대조: 작은 창 안에서 난 오류는 실제로 이 수집기에 잡힌다(위 「0건」이 헛것이 아니라는 확인)
      await page.evaluate(() => { const d = document.getElementById('rf_preview_frame').contentDocument; const i = d.createElement('img'); i.setAttribute('onerror', '__no_such_name__()'); i.src = '/no-such.png'; d.body.appendChild(i); });
      const t0 = Date.now();
      while (!errors.some(e => e.includes('__no_such_name__')) && Date.now() - t0 < 5000) await page.waitForTimeout(50);
      assert.ok(errors.some(e => e.includes('__no_such_name__')), '작은 창의 오류를 못 잡는다: ' + JSON.stringify(errors));
    });
  });

  test(`${engine} B7 옆 칸이 안 보이면 세우지 않는다 · 보이게 되면 세우고, 먼저 온 빈 문서의 load 는 켜짐이 아니다`, async () => {
    let reads = 0;
    await scene(engine, async (page, errors) => {
      await page.waitForFunction(() => window.__t0 > 0);
      await page.waitForTimeout(150);
      assert.strictEqual(await page.evaluate(() => document.getElementById('rf_preview_frame')._rfpv || ''), '');
      assert.strictEqual(reads, 0, '안 보일 때는 리뷰어 화면을 읽지 않는다');
      await page.evaluate(() => {
        const f = document.getElementById('rf_preview_frame'); window.__early = null;
        // 내용을 넣은 직후(아직 빈 문서)에 load 를 한 번 흘려 본다 — 브라우저에 따라 늦게 오는 빈 문서의 load 흉내
        new MutationObserver((_, o) => {
          o.disconnect();
          const blank = !f.contentDocument.getElementById('wdCards');
          f.dispatchEvent(new Event('load'));
          window.__early = { blank, state: f._rfpv };
        }).observe(f, { attributes: true, attributeFilter: ['srcdoc'] });
        document.getElementById('hideSide').remove();
        _renderPreview();
      });
      await page.waitForFunction(() => window.__early);
      assert.deepStrictEqual(await page.evaluate(() => window.__early), { blank: true, state: 'wait' });
      await turnedOn(page);
      assert.strictEqual(reads, 1);
      assert.deepStrictEqual(errors, []);
    }, { query: '?hidden=1', before: (page) => page.on('request', r => { if (/\/campaign\.html/.test(r.url())) reads++; }) });
  });

  test(`${engine} C1 틀 안의 카드는 눌리지 않는다 — 위쪽 표시·사진·제목을 진짜 마우스로 눌러도 그대로`, async () => {
    await scene(engine, async (page) => {
      await turnedOn(page);
      const url = page.url();
      const found = await page.evaluate(() => {
        const f = document.getElementById('rf_preview_frame'), d = f.contentDocument, w = f.contentWindow;
        window.__hits = [];
        d.addEventListener('click', e => window.__hits.push({ x: e.clientX, y: e.clientY, card: !!e.target.closest('.pcard') }), true);
        const box = f.getBoundingClientRect(), k = box.width / f.offsetWidth;
        const targets = [], tops = [];
        for (const where of ['#rfpvRow', '#preCard']) {
          const marks = Array.from(d.querySelectorAll(where + ' .pcard .pt-top > *')).filter(el => el.getClientRects().length);
          tops.push({ where, n: marks.length, pe: marks.map(el => w.getComputedStyle(el).pointerEvents) });
          const all = marks.concat(['.pthumb', '.ptitle'].map(s => d.querySelector(where + ' .pcard ' + s)));
          for (const el of all) {
            const r = el && el.getBoundingClientRect();
            if (!r || !r.width || !r.height) { targets.push({ name: where + ' 안 보임' }); continue; }
            targets.push({ name: where + ' .' + el.className, r: { l: r.left, t: r.top, r: r.right, b: r.bottom }, x: box.left + (r.left + r.width / 2) * k, y: box.top + (r.top + r.height / 2) * k });
          }
        }
        return { tops, targets };
      });
      for (const t of found.tops) {
        assert.ok(t.n >= 1, t.where + ' — 위쪽 표시가 있어야 이 검사가 뜻이 있다');
        assert.deepStrictEqual(t.pe, t.pe.map(() => 'none'), t.where + ' — 위쪽 표시가 눌린다');
      }
      for (const [i, t] of found.targets.entries()) {
        assert.ok(t.r && t.y < 2400, '누를 자리가 화면 안: ' + t.name);
        await page.mouse.click(t.x, t.y);
        await page.waitForTimeout(300);
        assert.strictEqual(page.url(), url, t.name + ' — 직원 화면이 넘어갔다');
        const s = await page.evaluate(() => {
          const f = document.getElementById('rf_preview_frame');
          return { href: f.contentWindow.location.href, root: !!f.contentDocument.getElementById('rfpvRoot'), state: f._rfpv, hits: window.__hits };
        });
        assert.deepStrictEqual([s.href, s.root, s.state], ['about:srcdoc', true, 'on'], t.name + ' — 작은 창이 넘어갔다');
        assert.strictEqual(s.hits.length, i + 1, t.name + ' — 누름이 작은 창에 닿지 않았다(좌표 확인)');
        const h = s.hits[i];
        assert.ok(h.x >= t.r.l - 1 && h.x <= t.r.r + 1 && h.y >= t.r.t - 1 && h.y <= t.r.b + 1, t.name + ' — 누른 자리가 어긋났다 ' + JSON.stringify([h, t.r]));
        assert.ok(!h.card, t.name + ' — 누름이 카드에 걸렸다');
      }
      assert.strictEqual(page.context().pages().length, 1, '새 창도 안 뜬다');
    });
  });

  test(`${engine} C2 옛 미리보기의 카드도 눌리지 않는다 — 위쪽 표시·사진·제목을 눌러도 직원 화면 그대로`, async () => {
    await scene(engine, async (page) => {
      await stateIs(page, 'off');
      await frames2(page);
      const url = page.url();
      const found = await page.evaluate(() => {
        window.__marker = 1; window.__hits = [];
        document.addEventListener('click', e => window.__hits.push(!!e.target.closest('.pcard')), true);
        const marks = Array.from(document.querySelectorAll('#rf_preview_listcard .pcard .pt-top > *')).filter(el => el.getClientRects().length);
        const all = marks.concat(['.pthumb', '.ptitle'].map(s => document.querySelector('#rf_preview_listcard .pcard ' + s)));
        return {
          n: marks.length, pe: marks.map(el => getComputedStyle(el).pointerEvents),
          targets: all.map(el => { const r = el.getBoundingClientRect(); return { name: el.className, w: r.width, x: r.left + r.width / 2, y: r.top + r.height / 2 }; }),
        };
      });
      assert.ok(found.n >= 1, '위쪽 표시가 있어야 이 검사가 뜻이 있다');
      assert.deepStrictEqual(found.pe, found.pe.map(() => 'none'), '위쪽 표시가 눌린다');
      for (const [i, t] of found.targets.entries()) {
        assert.ok(t.w > 0 && t.y < 2400, '누를 자리가 화면 안: ' + t.name);
        await page.mouse.click(t.x, t.y);
        await page.waitForTimeout(300);
        assert.strictEqual(page.url(), url, t.name + ' — 직원 화면이 넘어갔다');
        const s = await page.evaluate(() => ({ marker: window.__marker, hits: window.__hits }));
        assert.strictEqual(s.marker, 1, t.name);
        assert.strictEqual(s.hits.length, i + 1, t.name + ' — 누름이 안 닿았다');
        assert.strictEqual(s.hits[i], false, t.name + ' — 누름이 카드에 걸렸다');
      }
      assert.strictEqual(page.context().pages().length, 1);
    }, { before: (page) => page.route('**/campaign.html', route => route.abort()) });
  });

  test(`${engine} C3 그래도 작은 창이 딴 주소로 가면 — 바로 옛 미리보기에 지금 내용 · 다시 열면 틀`, async () => {
    await scene(engine, async (page) => {
      await turnedOn(page);
      const url = page.url(), title = '[가짜] 벗어나기 전에 고친 제목';
      const legacyTitle = () => page.evaluate(() => { const t = document.querySelector('#rf_preview_listcard .ptitle'); return t ? t.textContent.trim() : ''; });
      await page.evaluate((v) => { document.getElementById('rf_title').value = v; _renderPreview(); }, title);
      assert.notStrictEqual(await legacyTitle(), title, '틀이 켜진 동안에는 옛 자리에 안 그린다');
      await page.evaluate(() => {
        const f = document.getElementById('rf_preview_frame'); window.__went = [];
        // 잡는 단계(capture)로 들어 화면 코드가 틀을 비우기 전에 어디에 갔는지 적는다
        f.addEventListener('load', () => window.__went.push(f.contentWindow.location.pathname), true);
        f.contentWindow.location.href = 'campaign.html?id=preview';
      });
      await page.waitForFunction(() => document.getElementById('rf_preview_frame')._rfpv === 'off', null, { timeout: 8000 });
      const s = await page.evaluate(() => ({
        path: window.__went[0],
        cls: ['rfpv-wait', 'rfpv-on'].filter(c => document.getElementById('rf_preview_section').classList.contains(c)),
      }));
      assert.strictEqual(s.path, '/campaign.html', '정말 리뷰어 화면으로 갔다');
      assert.deepStrictEqual(s.cls, []);
      assert.deepStrictEqual(await shown(page), { phone: false, legacy: true, state: 'off' });
      assert.strictEqual(await legacyTitle(), title, '다시 그렸다');
      // E6 넘어간 화면은 비운다
      await page.waitForFunction(() => { const f = document.getElementById('rf_preview_frame'), d = f.contentDocument; return f.contentWindow.location.href === 'about:srcdoc' && !!d && !!d.body && !d.body.childElementCount; }, null, { timeout: FRAME_CAP });
      assert.strictEqual(await page.evaluate(() => document.getElementById('rf_preview_frame')._rfpvD), null);
      await page.evaluate(() => { _rfPvRetry(); _renderPreview(); });
      await turnedOn(page);
      assert.deepStrictEqual(await shown(page), { phone: true, legacy: false, state: 'on' });
      assert.strictEqual(await page.evaluate(() => { const r = document.getElementById('rf_preview_frame').contentDocument.getElementById('rfpvRoot'); return r && r.querySelector('#rfpvRow .ptitle').textContent.trim(); }), title);
      assert.strictEqual(page.url(), url);
    });
  });

  test(`${engine} D1 틀 안의 카드 두 자리는 글쇠로도 보기만 — 초점이 안 가고 Enter·Space 가 아무것도 안 열고 Tab 도 안 선다`, async () => {
    await scene(engine, async (page) => {
      await turnedOn(page);
      const url = page.url(); let opened = 0;
      page.context().on('page', () => { opened++; });
      for (const where of ['#rfpvRow', '#preCard']) {
        const sel = where + ' :is(a[href], button)';
        const n = await page.evaluate((s) => document.getElementById('rf_preview_frame').contentDocument.querySelectorAll(s).length, sel);
        assert.ok(n >= 1, where + ' — 링크·단추가 있어야 이 검사가 뜻이 있다');
        for (let i = 0; i < n; i++) {
          const r = await page.evaluate(([s, k]) => {
            const f = document.getElementById('rf_preview_frame'), d = f.contentDocument, el = d.querySelectorAll(s)[k];
            f.focus(); el.focus();
            return { got: d.activeElement === el, what: el.tagName + ' ' + el.textContent.trim().slice(0, 20) };
          }, [sel, i]);
          const what = `${where} 안 ${r.what}`;
          assert.strictEqual(r.got, false, what + ' — 초점이 들어간다');
          await page.keyboard.press('Enter'); await page.keyboard.press('Space');
          await page.waitForTimeout(250);
          assert.strictEqual(page.url(), url, what + ' — 직원 화면이 넘어갔다');
          assert.deepStrictEqual(await frameAt(page), STILL, what + ' — 작은 창이 넘어갔다');
          assert.strictEqual(opened, 0, what + ' — 새 창이 열렸다');
        }
      }
      const seen = await tabWalk(page, engine);
      assert.ok(!seen.includes('card'), 'Tab 이 카드 안에 선다: ' + seen);
      assert.ok(seen.some(s => s.startsWith('frame:')) && seen.includes('after'), 'Tab 이 카드를 지나 아래까지 가지 않았다(검사가 헛돌았다): ' + seen);
    });
  });

  test(`${engine} D2 대조: inert 를 떼도 — 마우스는 규칙이 막고, 제목 링크 Enter 는 새 창(틀은 그대로) · Tab 만 카드에 선다`, async () => {
    await scene(engine, async (page) => {
      await turnedOn(page);
      const url = page.url();
      assert.strictEqual(await page.evaluate(() => { const all = document.getElementById('rf_preview_frame').contentDocument.querySelectorAll('.rfpv-nc[inert]'); all.forEach(e => e.removeAttribute('inert')); return all.length; }), 2, '떼어 낼 inert 두 곳');
      for (const where of ['#rfpvRow', '#preCard']) {
        const sel = where + ' .pcard .pt-top > *';
        const n = await page.evaluate((s) => document.getElementById('rf_preview_frame').contentDocument.querySelectorAll(s).length, sel);
        assert.ok(n >= 1, where + ' 위쪽 표시');
        for (let i = 0; i < n; i++) {
          const at = await framePoint(page, sel, i);
          assert.ok(at, sel + ' 이 안 그려졌다');
          await page.mouse.click(at.x, at.y);
          await page.waitForTimeout(250);
          assert.strictEqual(page.url(), url);
          assert.deepStrictEqual(await frameAt(page), STILL, where + ' — inert 없이는 마우스가 뚫린다');
          assert.strictEqual(page.context().pages().length, 1);
        }
      }
      assert.ok((await tabWalk(page, engine)).includes('card'), 'inert 가 없으면 Tab 이 카드에 서야 D1 의 Tab 검사가 뜻이 있다');
      for (const where of ['#rfpvRow', '#preCard']) {
        assert.ok(await page.evaluate((w) => { const f = document.getElementById('rf_preview_frame'), d = f.contentDocument, a = d.querySelector(w + ' .ptitle a'); f.focus(); a.focus(); return d.activeElement === a; }, where), where + ' 제목 링크에 초점');
        await opensNewPage(page, () => page.keyboard.press('Enter'), where + ' 제목 링크 Enter');
        assert.strictEqual(page.url(), url);
        assert.deepStrictEqual(await frameAt(page), STILL, where + ' — 링크가 작은 창을 넘겼다');
      }
    });
  });

  test(`${engine} D3 벗어나는 도중에 옆 칸 폭이 바뀌면 — load 전에 크기 맞춤이 알아채고 옛 미리보기에 지금 내용`, async () => {
    let release; const held = new Promise(r => { release = r; });
    const title = '[가짜] 그리기 전에 고친 제목';
    try {
      await scene(engine, async (page) => {
        await turnedOn(page);
        const legacyTitle = () => page.evaluate(() => { const t = document.querySelector('#rf_preview_listcard .ptitle'); return t ? t.textContent.trim() : ''; });
        await page.evaluate((v) => {
          document.getElementById('rf_title').value = v;   // 일부러 다시 그리지 않는다
          const f = document.getElementById('rf_preview_frame'); window.__loaded = [];
          f.addEventListener('load', () => window.__loaded.push(f.contentWindow.location.pathname), true);
          f.contentWindow.location.href = 'campaign.html?id=slow';
        }, title);
        await page.waitForFunction(() => { const d = document.getElementById('rf_preview_frame').contentDocument; return !!d && !!d.getElementById('slow') && d.readyState !== 'complete'; });
        assert.notStrictEqual(await legacyTitle(), title);
        await page.evaluate(() => { document.querySelector('.rf-side').style.width = '260px'; });
        await page.waitForFunction((v) => { const t = document.querySelector('#rf_preview_listcard .ptitle'); return !!t && t.textContent.trim() === v; }, title, { timeout: 5000 });
        assert.ok(!(await page.evaluate(() => window.__loaded)).includes('/campaign.html'), '넘어간 화면의 load 전이어야 크기 맞춤이 먼저 안 것이다');
        assert.deepStrictEqual(await shown(page), { phone: false, legacy: true, state: 'off' });
        release();
        await page.waitForFunction(() => document.getElementById('rf_preview_frame').contentDocument.readyState === 'complete');
        assert.strictEqual(await legacyTitle(), title);
        assert.deepStrictEqual(await shown(page), { phone: false, legacy: true, state: 'off' });
      }, { before: async (page) => {
        await page.route(/campaign\.html\?id=slow/, route => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><body><p id="slow">x</p><img src="/slow.png">' }));
        await page.route('**/slow.png', async (route) => { await held; await route.fulfill({ status: 404, body: '' }).catch(() => {}); });
      } });
    } finally { release(); }
  });

  test(`${engine} D4 옆 칸 폭 감시는 하나 — 다시 켜기를 세 번 해도 그대로이고, 폭을 바꾸면 여전히 맞춘다`, async () => {
    await scene(engine, async (page) => {
      await turnedOn(page);
      for (let i = 0; i < 3; i++) {
        await page.evaluate(() => { _rfPvLost(document.getElementById('rf_preview_frame')); _rfPvRetry(); _renderPreview(); });
        await turnedOn(page);
      }
      assert.strictEqual(await page.evaluate(() => window.__hostWatch), 1);
      await page.evaluate(() => { document.querySelector('.rf-side').style.width = '260px'; });
      await page.waitForFunction(() => { const h = document.getElementById('rf_preview_phone'); return h.clientWidth < 280 && Math.abs(new DOMMatrix(getComputedStyle(document.querySelector('.rfpv-screen')).transform).a - h.clientWidth / 390) < 0.005; }, null, { timeout: 5000 });
    }, { before: (page) => page.addInitScript(() => {
      const RO = window.ResizeObserver; window.__hostWatch = 0;
      window.ResizeObserver = class extends RO { observe(t, o) { if (t && t.id === 'rf_preview_phone') window.__hostWatch++; return super.observe(t, o); } };
    }) });
  });

  test(`${engine} D5 가이드 안 target 없는 링크 — 옛 미리보기에서도 틀에서도 새 창 · 직원 화면은 그대로`, async () => {
    const stub = (page) => page.route('https://example.test/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><p id="away">away</p>' }));
    const sel = `a[href="${GUIDE_LINK}"]`;
    await scene(engine, async (page) => {
      await stateIs(page, 'off');
      const url = page.url();
      const raw = await addGuide(page);
      assert.ok(raw.includes(`<a href="${GUIDE_LINK}">`), '오더 평문에서 target 없는 링크가 만들어진다: ' + raw);
      const links = await page.evaluate(() => Array.from(document.querySelectorAll('#rf_preview_card a[href]')).map(a => [a.getAttribute('href'), a.target, a.rel]));
      assert.ok(links.some(l => l[0] === GUIDE_LINK), '가이드 링크가 옛 미리보기에 그려졌다: ' + JSON.stringify(links));
      for (const [href, target, rel] of links) assert.ok(target === '_blank' && /\bnoopener\b/.test(rel), `${href} target=${target} rel=${rel}`);
      const link = page.locator('#rf_preview_card ' + sel);
      await opensNewPage(page, () => link.click(), '옛 미리보기의 가이드 링크');
      await page.waitForTimeout(250);
      assert.strictEqual(page.url(), url);
      // 대조: target 을 비우면 직원 화면이 그 주소로 간다(위 검사가 실패할 수 있다는 확인)
      await page.evaluate((s) => { document.querySelector('#rf_preview_card ' + s).target = ''; }, sel);
      await link.click();
      await page.waitForURL(GUIDE_LINK, { timeout: 5000 });
    }, { before: async (page) => { await stub(page); await page.route('**/campaign.html', route => route.abort()); } });
    await scene(engine, async (page) => {
      await turnedOn(page);
      const url = page.url();
      await addGuide(page);
      await page.evaluate(() => { document.getElementById('rf_preview_frame').contentDocument.querySelectorAll('#wdCards details').forEach(x => { x.open = true; }); _rfPvFit(); });
      await frames2(page);
      assert.strictEqual(await page.evaluate((s) => document.getElementById('rf_preview_frame').contentDocument.querySelector('#wdCards ' + s).target, sel), '', '틀 안 링크는 손대지 않는다 — <base> 가 새 창으로 연다');
      const at = await framePoint(page, '#wdCards ' + sel);
      assert.ok(at, '틀 안에 가이드 링크가 보인다');
      await opensNewPage(page, () => page.mouse.click(at.x, at.y), '틀 안 가이드 링크');
      assert.strictEqual(page.url(), url);
      assert.deepStrictEqual(await frameAt(page), STILL);
    }, { before: stub });
  });

  test(`${engine} E1 틀 안에서 새로고침 — 새 문서를 다시 준비해 그린다 · 고치면 따라오고 늦게 바뀐 길이도 맞춘다`, async () => {
    await scene(engine, async (page, errors) => {
      await turnedOn(page);
      await reloadFrame(page);
      assert.deepStrictEqual(await shown(page), { phone: true, legacy: false, state: 'on' });
      const r = await page.evaluate(() => {
        const f = document.getElementById('rf_preview_frame'), d = f.contentDocument, w = f.contentWindow;
        return {
          cards: ['#rfpvRow .pcard', '#preCard .pcard'].map(s => d.querySelectorAll(s).length), boxes: d.getElementById('wdCards').childElementCount > 0,
          lent: ['CampCards', 'CampWorkDetail', 'DriveThumb'].filter(n => w[n] !== window[n] || !w[n]), prepared: d === f._rfpvD,
        };
      });
      assert.deepStrictEqual(r, { cards: [1, 1], boxes: true, lent: [], prepared: true });
      const title = '[가짜] 새로고침 뒤 제목';
      await page.evaluate((v) => { document.getElementById('rf_title').value = v; _renderPreview(); }, title);
      assert.deepStrictEqual(await page.evaluate(() => ['#rfpvRow', '#preCard'].map(s => document.getElementById('rf_preview_frame').contentDocument.querySelector(s + ' .ptitle').textContent.trim())), [title, title]);
      await settled(page);
      // 화면 코드를 부르지 않고 틀 안 길이만 늘린다 — 새 문서에 다시 붙인 안쪽 감시만이 알 수 있다
      const h0 = await page.evaluate(() => { const f = document.getElementById('rf_preview_frame'), h = f.offsetHeight, x = f.contentDocument.createElement('div'); x.style.height = '400px'; f.contentDocument.getElementById('rfpvRoot').appendChild(x); return h; });
      await page.waitForFunction((h) => document.getElementById('rf_preview_frame').offsetHeight >= h + 390, h0, { timeout: 5000 });
      assert.deepStrictEqual(errors, []);
    });
  });

  test(`${engine} E3 틀에 그리다 예외 — 빈 틀을 남기지 않고 옛 미리보기에 지금 내용 · 다시 열면 틀`, async () => {
    await scene(engine, async (page, errors) => {
      await turnedOn(page);
      await page.evaluate(() => {
        const orig = CampWorkDetail.renderInto;
        CampWorkDetail.renderInto = function (el) { if (el.ownerDocument !== document) { CampWorkDetail.renderInto = orig; throw new Error('boom'); } return orig.apply(this, arguments); };
        document.getElementById('rf_title').value = '[가짜] 예외 때 제목';
        document.getElementById('rf_wd_notes').value = '예외 때 특이사항';
        _renderPreview();
      });
      assert.deepStrictEqual(await shown(page), { phone: false, legacy: true, state: 'off' });
      assert.deepStrictEqual(await page.evaluate(() => [document.querySelector('#rf_preview_listcard .ptitle').textContent.trim(), document.getElementById('rf_preview_card').textContent.includes('예외 때 특이사항'), _renderPreview._in]), ['[가짜] 예외 때 제목', true, false]);
      assert.deepStrictEqual(errors, []);
      await page.evaluate(() => { _rfPvRetry(); _renderPreview(); });
      await turnedOn(page);
      assert.deepStrictEqual(await shown(page), { phone: true, legacy: false, state: 'on' });
    });
  });

  test(`${engine} E4 접는 칸 — 펼치거나 접어 둔 대로 다시 그려도 남고, 새로 실린 문서는 처음 모양`, async () => {
    await scene(engine, async (page) => {
      await turnedOn(page);
      const folds = () => page.evaluate(() => Array.from(document.getElementById('rf_preview_frame').contentDocument.querySelectorAll('#wdCards details > summary .cwd-fold-title')).map(x => [x.textContent, x.closest('details').open]));
      const initial = await folds();
      assert.ok(initial.some(f => f[0].includes('리뷰 가이드') && !f[1]) && initial.some(f => f[0].includes('특이사항') && f[1]), '접힌 칸과 펼친 칸이 다 있어야 한다: ' + JSON.stringify(initial));
      for (let i = 0; i < initial.length; i++) {
        const at = await framePoint(page, '#wdCards details > summary', i);
        assert.ok(at, i + '번째 칸 머리');
        await page.mouse.click(at.x, at.y);
        // 다음 칸의 자리가 밀리므로 틀 길이가 맞춰진 뒤에 누른다
        await page.waitForFunction(([k, open]) => {
          const f = document.getElementById('rf_preview_frame'), d = f.contentDocument;
          return d.querySelectorAll('#wdCards details > summary .cwd-fold-title')[k].closest('details').open === open && Math.abs(f.offsetHeight - Math.ceil(d.getElementById('rfpvRoot').getBoundingClientRect().height)) <= 1;
        }, [i, !initial[i][1]], { timeout: 5000 });
      }
      const flipped = initial.map(([t, open]) => [t, !open]);
      assert.deepStrictEqual(await folds(), flipped);
      // 펼쳐 둔 바로 그 칸의 글(리뷰 가이드)을 고쳐도, 접어 둔 칸의 글(특이사항)을 고쳐도 그대로
      for (const id of ['rf_wd_review', 'rf_wd_notes', 'rf_wd_product', 'rf_title']) {
        const word = '고친 ' + id;
        await page.evaluate(([i, v]) => { document.getElementById(i).value = v; _renderPreview(); }, [id, word]);
        assert.ok(await page.evaluate((v) => document.getElementById('rf_preview_frame').contentDocument.getElementById('rfpvRoot').textContent.includes(v), word), id + ' — 다시 그려졌다');
        assert.deepStrictEqual(await folds(), flipped, id + ' 를 고친 뒤');
      }
      await reloadFrame(page);
      assert.deepStrictEqual(await folds(), initial);
    });
  });

  test(`${engine} E5 틀 안을 누른 뒤의 Esc — 직원 화면에 한 번 · 막았거나 조합 중인 Esc 와 다른 글쇠는 안 넘긴다`, async () => {
    await scene(engine, async (page) => {
      await turnedOn(page);
      await page.evaluate(() => { window.__keys = []; document.addEventListener('keydown', e => window.__keys.push([e.key, e.bubbles, e.cancelable]), true); });
      const clickInside = async () => {
        const at = await framePoint(page, '.rfpv-note');
        await page.mouse.click(at.x, at.y);
        assert.strictEqual(await page.evaluate(() => document.activeElement.id), 'rf_preview_frame', '초점이 작은 창에 있다');
      };
      const keys = () => page.evaluate(() => window.__keys);
      const ESC = ['Escape', true, true];
      await clickInside();
      await page.keyboard.press('a');
      await page.keyboard.press('Escape');
      assert.deepStrictEqual(await keys(), [ESC]);
      await page.evaluate(() => {
        const d = document.getElementById('rf_preview_frame').contentDocument;
        window.__stopped = 0; window.__stop = (e) => { window.__stopped++; e.preventDefault(); };
        d.addEventListener('keydown', window.__stop, true);
      });
      await page.keyboard.press('Escape');
      assert.strictEqual(await page.evaluate(() => window.__stopped), 1, '막는 듣기가 그 누름을 받았다');
      await page.evaluate(() => {
        const f = document.getElementById('rf_preview_frame'), d = f.contentDocument;
        d.removeEventListener('keydown', window.__stop, true);
        d.body.dispatchEvent(new f.contentWindow.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: true }));
      });
      await page.keyboard.press('Escape');   // 앞의 둘이 넘어갔다면 셋 이상이 된다
      assert.deepStrictEqual(await keys(), [ESC, ESC]);
      await reloadFrame(page);
      await clickInside();
      await page.keyboard.press('Escape');
      assert.deepStrictEqual(await keys(), [ESC, ESC, ESC], '새 문서에서도 한 번');
    });
  });
}

test('chromium·webkit B4 느린 연결 — 기다리는 동안 빈 틀, 2.5초에 옛 미리보기 · 늦은 응답은 무시 · 다시 열면 틀', async () => {
  await Promise.all(engines.map(async (engine) => {
    let delivered = false, deliver;
    const late = new Promise(r => { deliver = r; });
    await scene(engine, async (page) => {
      assert.deepStrictEqual(await shown(page), { phone: true, legacy: false, state: 'wait' }, engine + ' 기다리는 중');
      await stateIs(page, 'off');
      const ms = await page.evaluate(() => performance.now() - window.__t0);
      assert.ok(!delivered, engine + ' 응답이 오기 전에 옛 미리보기');
      assert.ok(ms >= 2400, engine + ' 2.5초는 기다린다: ' + ms);
      assert.deepStrictEqual(await shown(page), { phone: false, legacy: true, state: 'off' }, engine);
      await late;
      await page.waitForTimeout(400);
      assert.deepStrictEqual(await shown(page), { phone: false, legacy: true, state: 'off' }, engine + ' 보는 중에 모양을 바꾸지 않는다');
      await page.unroute('**/campaign.html');
      await page.evaluate(() => { _rfPvRetry(); _renderPreview(); });
      await turnedOn(page);
    }, {
      before: (page) => page.route('**/campaign.html', async (route) => {
        await new Promise(r => setTimeout(r, 4500));
        delivered = true;
        await route.continue().catch(() => {});
        deliver();
      }),
    });
  }));
});
