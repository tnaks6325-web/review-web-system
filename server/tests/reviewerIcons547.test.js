/**
 * reviewerIcons547.test.js — 결정 547 회귀가드 (전역 다듬기 5묶음 · 리뷰어 화면 아이콘과 문구)
 * 실행: node tests/reviewerIcons547.test.js
 *
 * 리뷰어 화면(홈·공고·구매양식/리뷰 제출·공유 목록·보고서)의 그림 이모지 → 단색 아이콘. 글꼴은 직원 화면과 같은 'RwIcons'(결정 536·537).
 *  ① 다섯 화면이 글꼴을 미리 받고(preload · crossorigin), css/reviewer-icons.css 를 공통 틀 바로 앞에서 한 번 읽는다. 직원 화면은 읽지 않는다
 *  ② 글꼴 선언 두 벌(보통·기울임) · 굵기 100~900 · font-display:block · 주소 = 표(fonts/rw-icons.map.json)의 파일
 *  ③ unicode-range = 글꼴에 든 글자 ∩ 리뷰어 화면이 싣는 파일이 쓰는 글자
 *     - 범위에 든 글자는 전부 글꼴에 있다 · 변형 선택자(U+FE0F)·ZWJ 는 범위에 없다
 *     - 화면 코드에 새로 쓴 이모지가 글꼴에 있는데 범위에 빠져 있으면 실패 — 실패 문구가 넣을 줄을 알려 준다
 *  ④ 글꼴 변수(공통 틀): --rv-sans-text 에는 아이콘 글꼴이 없고, --rv-sans-ui = 'RwIcons' + --rv-sans-text, --rv-sans = --rv-sans-ui.
 *     틀의 「글꼴 한 벌」 규칙이 모든 요소에 var(--rv-sans) 를 건다(그래서 칸에서 변수만 바꾸면 안쪽 전부가 따라온다)
 *  ⑤ 사람이 쓴 글 칸: 규칙이 html:root 로 시작하고, 칸에서는 --rv-sans 를 --rv-sans-text 로 바꾼다.
 *     입력칸 · 1:1 문의 · 공지 · 공고 제목 · 작업내용 · 사유 · 상품 이름이 들어 있다. 이름 없는 칸에 붙인 class="rv-ptxt" 가 화면 코드에 남아 있다
 *  ⑥ 리뷰어 화면만 싣는 파일의 아이콘 이모지 뒤에 변형 선택자(U+FE0F)가 없다(아이폰 사파리가 그 글자만 색 이모지로 그린다)
 *  ⑦ 표정·담당자 표시는 글꼴에 없다 · 리뷰어 화면 코드에 표정 이모지(😊 😥 🎉)를 다시 쓰지 않는다
 *  ⑧ 문구 — 리뷰어 화면 글에 느낌표가 없다(주석 제외) · 「인기」 딱지 · 「제출 완료」 · 「참여 확정」
 * ★ 화면 코드의 이모지 글자는 그대로다(변형 선택자만 지웠다) — 이 가드는 「보이는 모양을 바꾸는 장치」와 문구를 지킨다.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const FE = path.join(ROOT, 'frontend');
const read = f => fs.readFileSync(path.join(FE, f), 'utf8');
let pass = 0;
function t(name, fn) { fn(); pass++; console.log('  ✓ ' + name); }

const MAP = JSON.parse(read('fonts/rw-icons.map.json'));
const hex = cp => cp.toString(16).toUpperCase();
const inFont = h => !!(MAP.icons[h] || (MAP.dots || {})[h]);

const PAGES = ['index.html', 'campaign.html', 'search.html', 'recruit.html', 'report.html'];
const refs = html => new Set((html.match(/(?:src|href)=["']\/?((?:js|css)\/[\w.-]+\.(?:js|css))/g) || []).map(s => s.replace(/^(?:src|href)=["']\/?/, '')));
const WD = read('workdesk.html');
const staff = refs(WD);
const rvAll = new Set();
for (const p of PAGES) for (const r of refs(read(p))) rvAll.add(r);
const LOADED = [...PAGES, ...[...rvAll].filter(f => fs.existsSync(path.join(FE, f)))];           /* 리뷰어 화면이 싣는 파일(직원과 같이 쓰는 것 포함) */
const RV_ONLY = [...PAGES, ...[...rvAll].filter(f => !staff.has(f) && fs.existsSync(path.join(FE, f)))];

const ICONS = read('css/reviewer-icons.css');
const bare = ICONS.replace(/\/\*[\s\S]*?\*\//g, '');
const FRAME = read('css/reviewer-frame.css').replace(/\/\*[\s\S]*?\*\//g, '');
const faces = [...bare.matchAll(/@font-face\{font-family:'RwIcons';([^}]*)\}/g)].map(m => m[1]);
const rangeOf = body => (/unicode-range:([^;}]*)/.exec(body) || [, ''])[1].trim().split(',').map(s => s.trim()).filter(Boolean);
const RANGE = rangeOf(faces[0] || '');
const rangeSet = new Set(RANGE.map(s => parseInt(s.replace(/^U\+/, ''), 16)));
/* 주석을 같은 길이의 빈칸으로(줄 번호 유지) */
const blank = m => m.replace(/[^\n]/g, ' ');
const stripComments = src => src.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/<!--[\s\S]*?-->/g, blank);
const codeLines = f => stripComments(read(f)).split('\n').map(line => (/^\s*(\/\/|\*)/.test(line) ? '' : line.replace(/(^|[^:'"\\])\/\/.*$/, '$1')));

t('① 다섯 화면: 글꼴 미리 받기 + reviewer-icons.css 를 공통 틀 바로 앞에서 한 번 · 직원 화면은 읽지 않는다', () => {
  const pre = '<link rel="preload" href="' + MAP.file + '" as="font" type="font/woff2" crossorigin>';
  for (const p of PAGES) {
    const s = read(p);
    assert.ok(s.includes(pre), p + ': preload 줄이 없다(또는 crossorigin 이 빠졌다 — 빠지면 글꼴을 두 번 받는다). 글꼴 판을 올렸으면 이 줄도 같이 바꾼다');
    assert.strictEqual(s.split('href="css/reviewer-icons.css').length - 1, 1, p + ': reviewer-icons.css 는 한 번만 읽는다');
    assert.ok(/<link rel="stylesheet" href="css\/reviewer-icons\.css\?v=[\w-]+"\/>\s*<link rel="stylesheet" href="css\/reviewer-frame\.css\?v=[\w-]+"\/>\s*<\/head>/.test(s), p + ': reviewer-icons.css 는 공통 틀 바로 앞');
  }
  assert.ok(!/reviewer-icons\.css/.test(WD), '직원 화면은 리뷰어 아이콘 파일을 읽지 않는다(직원 화면의 칸 목록은 css/workdesk-icons.css)');
});

t('② 글꼴 선언 두 벌(보통·기울임) · 굵기 100~900 · font-display:block · 주소 = 표의 파일', () => {
  assert.strictEqual(faces.length, 2, 'RwIcons 선언 수: ' + faces.length);
  for (const f of faces) {
    assert.ok(f.includes("src:url('../" + MAP.file + "') format('woff2')"), '글꼴 주소가 표(fonts/rw-icons.map.json)와 다르다 — 판을 올렸으면 두 줄과 다섯 화면의 preload 를 같이 바꾼다');
    assert.ok(/font-display:block/.test(f), 'font-display:block — swap 이면 색 이모지가 먼저 보였다가 아이콘으로 바뀐다');
    assert.ok(/font-weight:100 900/.test(f), '굵기 100~900 — 굵은 글자 안에서 아이콘을 억지로 굵게 만들지 않게');
  }
  assert.deepStrictEqual(faces.map(f => /font-style:(\w+)/.exec(f)[1]).sort(), ['italic', 'normal']);
  assert.deepStrictEqual(rangeOf(faces[1]), RANGE, '두 선언의 unicode-range 가 같아야 한다');
  assert.ok(fs.existsSync(path.join(FE, MAP.file)), '글꼴 파일이 없다: ' + MAP.file);
});

t('③ unicode-range = 글꼴에 든 글자 ∩ 리뷰어 화면이 싣는 파일이 쓰는 글자', () => {
  assert.ok(RANGE.length >= 40, '범위 글자 수: ' + RANGE.length);
  assert.deepStrictEqual([...rangeSet].filter(cp => !inFont(hex(cp))).map(hex), [], '범위에 있는데 글꼴에 없는 글자(화면에서 안 보인다)');
  assert.ok(!rangeSet.has(0xFE0F) && !rangeSet.has(0x200D), '변형 선택자·ZWJ 는 범위에 넣지 않는다');
  const used = new Set();
  for (const f of LOADED) for (const ch of read(f)) { const h = hex(ch.codePointAt(0)); if (inFont(h)) used.add(h); }
  const want = [...used].map(h => parseInt(h, 16)).sort((a, b) => a - b);
  const missing = want.filter(cp => !rangeSet.has(cp)).map(hex);
  assert.deepStrictEqual(missing, [], '화면 코드가 쓰는데 범위에 빠진 글자 — css/reviewer-icons.css 의 unicode-range 두 줄을 이것으로 바꾼다:\n' + want.map(cp => 'U+' + hex(cp)).join(','));
  /* 반대쪽(범위에만 남은 글자)은 막지 않는다 — 다른 작업이 이모지 하나를 지웠다고 빨개지면 안 된다. 범위를 일부러 넓히지는 말 것(결정 536). */
});

t('④ 글꼴 변수 — --rv-sans-text 에는 아이콘 글꼴이 없고 --rv-sans 는 그 앞에 아이콘 글꼴만 더한 것 · 틀이 모든 요소에 var(--rv-sans)', () => {
  const v = n => (new RegExp('\\s--' + n + ':([^;]+);').exec(FRAME) || [, ''])[1];
  assert.ok(v('rv-sans-text') && !/RwIcons/.test(v('rv-sans-text')), '--rv-sans-text 에 아이콘 글꼴이 있으면 안 된다');
  assert.strictEqual(v('rv-sans-ui'), "'RwIcons',var(--rv-sans-text)");
  assert.strictEqual(v('rv-sans'), 'var(--rv-sans-ui)');
  assert.ok(/html:root body \*:not\(\[class\*="fa-"\]\)[^{]*\{font-family:var\(--rv-sans\) !important\}/.test(FRAME), '틀의 「글꼴 한 벌」 규칙이 var(--rv-sans) 를 건다 — 이 규칙이 있어야 칸에서 변수만 바꿔도 안쪽이 따라온다');
  assert.ok(!/--rv-sans(-ui|-text)?:/.test(WD), '직원 화면은 --rv-sans 를 정의하지 않는다');
});

t('⑤ 사람이 쓴 글 칸 — html:root 로 시작 · 칸에서는 --rv-sans 를 글자 글꼴로 · 핵심 칸이 들어 있다', () => {
  const rules = [...bare.replace(/@font-face\{[^}]*\}/g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  assert.ok(rules.length >= 3, '규칙 수: ' + rules.length);
  for (const m of rules) assert.ok(m[1].trim().startsWith('html:root '), 'html:root 로 시작하지 않는 규칙: ' + m[1].trim().slice(0, 50));
  const zone = rules.filter(m => /--rv-sans:var\(--rv-sans-text\)/.test(m[2]));
  assert.ok(zone.length >= 2, '칸 규칙(입력칸 · 사람이 쓴 글 칸)');
  for (const m of rules.filter(x => !zone.includes(x))) assert.ok(/(font-family|--rv-sans):var\(--rv-sans-ui\)/.test(m[2]), '칸이 아닌 규칙은 「다시 아이콘으로」뿐이다: ' + m[1].trim().slice(0, 40));
  const sel = zone.map(m => m[1]).join(',');
  for (const need of ['input', 'textarea', 'select', '[contenteditable]', '.rv-ptxt', '#rcsThread', '.cs-room .cs-msg', '.ptitle', '#hdTitle', '.cwd-body', '.rc-notes', '.c-name', '#bcReason', '#brReason']) {
    assert.ok(sel.includes(need), '사람이 쓴 글 칸에서 빠짐: ' + need);
  }
  const idx = read('index.html');
  assert.ok(/<span class="rv-ptxt(?: [\w-]+)*"[^>]*>\$\{title \|\| '\(제목 없음\)'\}<\/span>/.test(idx), '홈 공지 제목 칸(rv-ptxt)');   /* 결정 553 — 같은 칸에 띠용 이름표(rv-ntitle)가 더 붙는다(검사 의미 불변) */
  assert.ok(/<div class="rv-ptxt(?: [\w-]+)*"[^>]*>\$\{body\}<\/div>/.test(idx), '홈 공지 본문 칸(rv-ptxt)');
  assert.ok(/<div class="rv-ptxt"[^>]*>' \+ escHtml\(rg\) \+ '<\/div>/.test(idx), '참여상품 정보 창의 리뷰 가이드 글(rv-ptxt)');
  assert.ok(/<div class="rv-ptxt"[^>]*>└ 사유: ' \+ escHtml\(r\.admin_note\)/.test(idx), '교체 요청의 직원 사유(rv-ptxt)');
  assert.ok(/<span class="rv-ptxt">' \+ escHtml\(_partInfoLabel\(it\)\) \+ '<\/span>'/.test(idx), '참여상품 정보 창의 상품 이름(rv-ptxt)');
  assert.ok(/<span class="rv-ptxt"[^>]*>' \+ vHtml \+ '<\/span>/.test(idx), '참여상품 정보 창의 값 칸(rv-ptxt)');
  assert.ok(/<div class="rv-ptxt"[^>]*>\$\{esc\(_open\.campaignLabel\)\}<\/div>/.test(read('js/reviewer-cs.js')), '1:1 문의 창 머리의 상품 이름(rv-ptxt)');
  for (const need of ['#orderFormProductName', '.hdr #title', '.ig-value>span']) assert.ok(sel.includes(need), '사람이 쓴 글 칸에서 빠짐: ' + need);
});

t('⑥ 리뷰어 화면만 싣는 파일의 아이콘 이모지 뒤에 변형 선택자(U+FE0F)가 없다', () => {
  /* 사파리(WebKit)는 FE0F 가 붙은 글자를 글꼴 순서와 상관없이 색 이모지 글꼴로 보낸다(결정 536 ⑩ 과 같은 까닭 — 리뷰어는 아이폰이 많다).
     맥에서 이모지를 넣으면 ⚠ ✏ ℹ 🖼 🛍 같은 글자에 FE0F 가 저절로 붙는다 — 그 보이지 않는 글자만 지운다(보이는 글자는 같다).
     직원 화면과 같이 쓰는 파일은 여기서 보지 않는다(그쪽 FE0F 는 직원만 보는 단추에 있다). */
  const bad = [];
  for (const f of RV_ONLY) codeLines(f).forEach((code, i) => {
    for (let k = 0; k < code.length; k++) { const cp = code.codePointAt(k); if (cp > 0xFFFF) k++;
      if (inFont(hex(cp)) && code.charCodeAt(k + 1) === 0xFE0F) bad.push(f + ':' + (i + 1) + ' ' + String.fromCodePoint(cp)); }
  });
  assert.deepStrictEqual(bad, [], '아이콘 이모지 뒤의 변형 선택자(U+FE0F)를 지운다');
});

t('⑦ 표정·담당자 표시는 글꼴에 없다 · 리뷰어 화면 코드에 표정 이모지를 다시 쓰지 않는다', () => {
  for (const ch of ['🥟', '🥭', '😊', '😥', '🎉']) assert.ok(!inFont(hex(ch.codePointAt(0))), ch + ' 는 글꼴에 넣지 않는다(사람을 가리키는 표시 · 표정 — 사람이 쓴 글에 흔하다)');
  const bad = [];
  for (const f of RV_ONLY) codeLines(f).forEach((code, i) => { const m = code.match(/[\u{1F600}-\u{1F64F}\u{1F389}\u{1F38A}\u{1F973}]/u); if (m) bad.push(f + ':' + (i + 1) + ' ' + m[0]); });
  assert.deepStrictEqual(bad, [], '화면이 쓰는 글에 표정·폭죽 이모지 — 글꼴이 그리지 못해 그 글자만 색 이모지로 남는다(체크·경고 같은 아이콘 글자를 쓴다)');
});

t('⑧ 문구 — 리뷰어 화면 글에 느낌표가 없다(주석 제외)', () => {
  const bad = [];
  for (const f of RV_ONLY.filter(x => !x.endsWith('.css'))) codeLines(f).forEach((code, i) => {
    const m = code.match(/[가-힣]\)? ?!+(?=['"`<\\\s]|$)/);   /* 문장 가운데 느낌표(「등록 완료! 자동 …」)도 잡는다 */ if (m && !/!important/.test(code.slice(m.index, m.index + 12))) bad.push(f + ':' + (i + 1) + ' ' + code.slice(Math.max(0, m.index - 14), m.index + 3).trim());
  });
  assert.deepStrictEqual(bad, [], '느낌표로 끝나는 화면 글(결정 547 — 인사말·느낌표를 걷는다)');
  assert.ok(/<span class="pt-pop">🔥 인기<\/span>/.test(read('js/campaign-cards.js')), '「인기」 딱지(직원 화면과 같이 쓰는 카드)');
  assert.ok(/<h2>제출 완료<\/h2>/.test(read('search.html')) && /<h2>참여 확정<\/h2>/.test(read('campaign.html')));
});

console.log('\nreviewerIcons547: ' + pass + ' passed');
