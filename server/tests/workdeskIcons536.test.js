/**
 * workdeskIcons536.test.js — 결정 536 회귀가드
 * 실행: node tests/workdeskIcons536.test.js
 *
 * 직원 화면(리뷰웹시스템[3버전])의 그림 이모지 → 단색 아이콘(아이콘 글꼴 'RwIcons')
 *  ① 글꼴 파일이 있고, 표(fonts/rw-icons.map.json)에 적힌 sha256·판 번호와 같다(글꼴만 바꾸고 표를 안 바꾸는 사고 방지)
 *  ② workdesk.html 이 그 파일을 미리 받고(preload), 굵기 100~900 · 보통/기울임 두 벌로 선언한다
 *  ③ unicode-range = 글꼴에 든 글자 ∩ 직원 화면이 싣는 파일이 쓰는 글자
 *     - 범위에 든 글자는 전부 글꼴에 있다(없으면 그 글자가 안 보인다)
 *     - 화면 코드에 새로 쓴 이모지가 글꼴에 있는데 범위에 빠져 있으면 실패(그 글자만 색 이모지로 남는다) — 실패 문구가 넣을 줄을 알려 준다
 *     - 변형 선택자(U+FE0F)·ZWJ 는 범위에 넣지 않는다(사람이 쓴 이모지 조합까지 건드린다)
 *  ④ 색이 뜻인 이모지(빨강·초록·파랑 점, 은행 색 네모)는 단색 아이콘으로 넣지 않는다 — 색을 지닌 납작한 점·네모(표의 dots)로만 넣고(결정 537),
 *     그 색은 workdesk.html :root 의 토큰 값과 같다. 담당자 표시(🥟🥭)는 글꼴에 넣지 않는다
 *  ⑤ 글꼴 변수: --sans·--mono 는 아이콘 글꼴로 시작하고, --sans-text·--mono-text 에는 없다
 *  ⑥ 사람이 쓴 글 칸(css/workdesk-icons.css): 공통 틀 뒤에 읽고, 모든 규칙이 html:root 로 시작하고,
 *     입력칸·작업표·1:1 문의·협업 댓글·공지 본문이 들어 있다. 글꼴을 새로 정의하지 않는다
 *  ⑦ 작업표 칸 폭 계산용 글꼴(_GRID_HEAD_FONT)에는 아이콘 글꼴이 없다(작업표는 아이콘 글꼴을 쓰지 않는 칸)
 *  ⑧ /fonts/* 는 길게 캐시하고(immutable), 그래서 파일 이름에 판 번호가 있다
 *  ⑨ 글꼴을 만드는 표(scripts/icon-font/map.json)와 배포된 표가 같은 판·같은 내용이다
 *  ⑩ 직원 화면만 싣는 파일의 아이콘 이모지 뒤에 변형 선택자(U+FE0F)가 없다(사파리가 그 글자만 색 이모지로 그린다)
 * ★ 화면 코드의 이모지 글자는 그대로다(변형 선택자 16곳만 지웠다) — 이 가드는 「보이는 모양을 바꾸는 장치」만 지킨다.
 */
'use strict';
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const FE = path.join(ROOT, 'frontend');
const read = f => fs.readFileSync(path.join(FE, f), 'utf8');
let pass = 0;
function t(name, fn) { fn(); pass++; console.log('  ✓ ' + name); }

const WD = read('workdesk.html');
const MAP = JSON.parse(read('fonts/rw-icons.map.json'));
const hex = cp => cp.toString(16).toUpperCase();
const DOTS = MAP.dots || {};
const inFont = h => !!(MAP.icons[h] || DOTS[h]);   // 단색 아이콘 + 색 점(결정 537)

/* 직원 화면이 싣는 파일 = workdesk.html + 그것이 읽는 js·css(리뷰어 화면과 같이 쓰는 파일 포함 — 그 글자도 직원 화면에 그려진다) */
const refs = html => new Set((html.match(/(?:src|href)="\/?((?:js|css)\/[\w.-]+\.(?:js|css))/g) || []).map(s => s.replace(/^(?:src|href)="\/?/, '')));
const LOADED = ['workdesk.html', ...[...refs(WD)].filter(f => fs.existsSync(path.join(FE, f)))];

const faces = [...WD.matchAll(/@font-face\{font-family:'RwIcons';([^}]*)\}/g)].map(m => m[1]);
const rangeOf = body => (/unicode-range:([^;}]*)/.exec(body) || [, ''])[1].trim().split(',').map(s => s.trim()).filter(Boolean);
const RANGE = rangeOf(faces[0] || '');
const rangeSet = new Set(RANGE.map(s => parseInt(s.replace(/^U\+/, ''), 16)));

t('① 글꼴 파일 = 표에 적힌 파일·sha256·판 번호', () => {
  assert.ok(/^fonts\/rw-icons\.v\d+\.woff2$/.test(MAP.file), '파일 이름에 판 번호: ' + MAP.file);
  assert.strictEqual(MAP.file, 'fonts/rw-icons.v' + MAP.version + '.woff2');
  const buf = fs.readFileSync(path.join(FE, MAP.file));
  assert.strictEqual(buf.slice(0, 4).toString('latin1'), 'wOF2', 'woff2 파일이 아니다');
  assert.strictEqual(crypto.createHash('sha256').update(buf).digest('hex'), MAP.sha256, '글꼴을 다시 만들었으면 표(rw-icons.map.json)도 같이 올린다 — scripts/icon-font/build.py 가 둘을 함께 쓴다');
  assert.ok(Object.keys(MAP.icons).length >= 80, '글꼴에 든 글자 수: ' + Object.keys(MAP.icons).length);
});

t('② 미리 받기 + 글꼴 선언 두 벌(보통·기울임) · 굵기 100~900 · font-display:block', () => {
  const pre = new RegExp('<link rel="preload" href="' + MAP.file.replace(/\./g, '\\.') + '" as="font" type="font/woff2" crossorigin>');
  assert.ok(pre.test(WD), 'preload 줄이 없다(또는 crossorigin 이 빠졌다 — 빠지면 글꼴을 두 번 받는다)');
  assert.ok(WD.indexOf('rel="preload"') < WD.indexOf('<style>'), 'preload 는 본문 스타일보다 앞');
  assert.strictEqual(faces.length, 2, 'RwIcons 선언 수: ' + faces.length);
  for (const f of faces) {
    assert.ok(f.includes("src:url('" + MAP.file + "') format('woff2')"), '글꼴 주소가 표와 다르다');
    assert.ok(/font-display:block/.test(f), 'font-display:block — swap 이면 색 이모지가 먼저 보였다가 아이콘으로 바뀐다');
    assert.ok(/font-weight:100 900/.test(f), '굵기 100~900 — 굵은 글자 안에서 아이콘을 억지로 굵게 만들지 않게');
  }
  assert.deepStrictEqual(faces.map(f => /font-style:(\w+)/.exec(f)[1]).sort(), ['italic', 'normal']);
  assert.deepStrictEqual(rangeOf(faces[1]), RANGE, '두 선언의 unicode-range 가 같아야 한다');
});

t('③ unicode-range = 글꼴에 든 글자 ∩ 직원 화면이 싣는 파일이 쓰는 글자', () => {
  assert.ok(RANGE.length >= 60, '범위 글자 수: ' + RANGE.length);
  const notInFont = [...rangeSet].filter(cp => !inFont(hex(cp))).map(hex);
  assert.deepStrictEqual(notInFont, [], '범위에 있는데 글꼴에 없는 글자(화면에서 안 보인다)');
  assert.ok(!rangeSet.has(0xFE0F) && !rangeSet.has(0x200D), '변형 선택자·ZWJ 는 범위에 넣지 않는다');
  const used = new Set();
  for (const f of LOADED) for (const ch of read(f)) { const h = hex(ch.codePointAt(0)); if (inFont(h)) used.add(h); }
  const want = [...used].map(h => parseInt(h, 16)).sort((a, b) => a - b);
  const missing = want.filter(cp => !rangeSet.has(cp)).map(hex);
  assert.deepStrictEqual(missing, [], '화면 코드가 쓰는데 범위에 빠진 글자 — workdesk.html 의 unicode-range 두 줄을 이것으로 바꾼다:\n' + want.map(cp => 'U+' + hex(cp)).join(','));
  /* 반대쪽(화면 코드에서 마지막 한 곳이 지워져 범위에만 남은 글자)은 막지 않는다 — 다른 작업이 이모지 하나를 지웠다고 이 검사가 빨개지면 안 된다.
     범위를 일부러 넓히지는 말 것(사람이 이름·제목에 쓴 이모지가 더 많이 아이콘으로 바뀐다 — 결정 536). */
});

t('④ 색이 뜻인 이모지는 색을 지닌 점으로만(단색 아이콘 금지) · 담당자 표시는 글꼴에 없다', () => {
  /* 결정 536 은 색 점을 글꼴에 넣지 않았다(단색으로 바꾸면 뜻이 없어진다). 결정 537 은 **색을 지닌 채** 납작한 점·네모로 넣는다
     — 글꼴 안의 색 표(COLR/CPAL)가 색을 그린다. 지키는 뜻은 같다: 색이 뜻인 글자는 색을 잃지 않는다. */
  const root = WD.slice(WD.indexOf(':root{'), WD.indexOf('}', WD.indexOf(':root{')));
  const token = n => (new RegExp('(?:^|[;{\\s])' + n + ':(#[0-9a-fA-F]{6})').exec(root) || [, ''])[1].toLowerCase();
  for (const ch of ['🔴', '🟢', '🔵', '🟡', '🟩', '🟦', '⚪', '⬛']) {
    const h = hex(ch.codePointAt(0)), d = DOTS[h];
    assert.ok(!MAP.icons[h], ch + ' 는 단색 아이콘으로 넣지 않는다 — 색을 가리키는 표시다');
    assert.ok(d, ch + ' 는 색 점 표(dots)에 있어야 한다');
    assert.ok(['dot', 'ring', 'square'].includes(d.shape), ch + ' 모양: ' + d.shape);
    assert.ok(/^#[0-9a-f]{6}$/.test(d.hex), ch + ' 색: ' + d.hex);
    if (d.color.startsWith('--')) assert.strictEqual(d.hex, token(d.color), ch + ' 의 색이 화면 토큰 ' + d.color + ' 과 다르다 — 토큰을 바꿨으면 글꼴을 다시 만들고 판을 올린다(scripts/icon-font/build.py)');
  }
  for (const h of Object.keys(DOTS)) assert.ok(!MAP.icons[h], h + ' 가 icons 와 dots 양쪽에 있다');
  for (const ch of ['🥟', '🥭']) {
    const h = hex(ch.codePointAt(0));
    assert.ok(!inFont(h), ch + ' 는 글꼴에 넣지 않는다 — 사람을 가리키는 표시다');
    assert.ok(MAP.keepColor[ch], ch + ' 를 그대로 두는 까닭이 표(keepColor)에 적혀 있어야 한다');
  }
});

t('⑤ 글꼴 변수 — --sans·--mono 는 아이콘 글꼴로 시작, --sans-text·--mono-text 에는 없다', () => {
  const v = n => (new RegExp('\\s--' + n + ':([^;]+);').exec(WD) || [, ''])[1];
  assert.ok(/^'RwIcons',var\(--sans-text\)$/.test(v('sans-ui')), '--sans-ui: ' + v('sans-ui'));
  assert.strictEqual(v('sans'), 'var(--sans-ui)');
  assert.ok(/^'RwIcons',var\(--mono-text\)$/.test(v('mono')), '--mono: ' + v('mono'));
  assert.ok(v('sans-text') && !/RwIcons/.test(v('sans-text')), '--sans-text 에 아이콘 글꼴이 있으면 안 된다');
  assert.ok(v('mono-text') && !/RwIcons/.test(v('mono-text')), '--mono-text 에 아이콘 글꼴이 있으면 안 된다');
  assert.ok(/body\{[^}]*font-family:var\(--sans\)/.test(WD), '본문 글꼴은 --sans');
});

const ICONS_CSS = read('css/workdesk-icons.css');
const bare = ICONS_CSS.replace(/\/\*[\s\S]*?\*\//g, '');
t('⑥ 사람이 쓴 글 칸 — 공통 틀 뒤에 읽고, html:root 로 시작하고, 입력칸·작업표·문의·댓글·공지가 들어 있다', () => {
  const head = WD.slice(0, WD.indexOf('</head>'));
  const iIcons = head.indexOf('href="css/workdesk-icons.css'), iFrame = head.indexOf('href="css/workdesk-frame.css');
  assert.ok(iIcons > 0 && iIcons > iFrame, 'workdesk-icons.css 는 workdesk-frame.css 뒤에 읽는다');
  assert.strictEqual(WD.split('href="css/workdesk-icons.css').length - 1, 1, '한 번만 읽는다');
  const rules = [...bare.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  assert.ok(rules.length >= 3);
  for (const m of rules) assert.ok(m[1].trim().startsWith('html:root '), 'html:root 로 시작하지 않는 규칙: ' + m[1].trim().slice(0, 50));
  assert.ok(!/@font-face|RwIcons/.test(bare), '이 파일은 글꼴을 정의하지 않는다(단일 출처 = workdesk.html)');
  const zone = rules.filter(m => /--sans:var\(--sans-text\)/.test(m[2]));
  assert.ok(zone.length >= 2, '칸 규칙(입력칸 · 사람이 쓴 글 칸)');
  for (const m of zone) {
    assert.ok(/--mono:var\(--mono-text\)/.test(m[2]), '--mono 도 함께 바꾼다');
    assert.ok(/font-family:var\(--sans-text\) !important/.test(m[2]), '칸 자체의 글꼴도 바꾼다(안쪽이 inherit 로 물려받는다)');
  }
  const sel = zone.map(m => m[1]).join(',');
  for (const need of ['input', 'textarea', 'select', '[contenteditable]', 'table.sheetgrid', '#csConvThread', '.cs-room-row', '.wdcsmini-messages', '.thbody', '#snList', '#rvNoticeList', '.ptitle', '.qdoc']) {
    assert.ok(sel.includes(need), '사람이 쓴 글 칸에서 빠짐: ' + need);
  }
  assert.ok(!/:not\(\.linkrow input\)/.test(bare), '입력칸을 칸 묶음(.linkrow input)으로 빼지 않는다 — 같은 묶음의 다른 입력칸이 아이콘 글꼴을 물려받는다(#advLinkUrl 처럼 그 칸만 뺀다)');
  for (const m of rules.filter(x => !zone.includes(x))) assert.ok(/font-family:var\(--sans-ui\)/.test(m[2]), '칸이 아닌 규칙은 「다시 아이콘으로」뿐이다: ' + m[1].trim().slice(0, 40));
});

t('⑦ 작업표 칸 폭 계산용 글꼴에는 아이콘 글꼴이 없다', () => {
  const c = /const _GRID_HEAD_FONT='([^']+)'/.exec(WD);
  assert.ok(c, '_GRID_HEAD_FONT 를 찾지 못했다');
  assert.ok(!/RwIcons/.test(c[1]), '작업표는 아이콘 글꼴을 쓰지 않는 칸이다 — 폭 계산 글꼴에도 넣지 않는다');
});

t('⑧ /fonts/* 는 길게 캐시한다(파일 이름에 판 번호)', () => {
  assert.ok(/\/fonts\/\*\s*\n\s*Cache-Control:\s*public, max-age=31536000, immutable/.test(read('_headers')));
});

t('⑨ 글꼴을 만드는 표(scripts/icon-font/map.json)와 배포된 표가 같다', () => {
  const SRC = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'icon-font', 'map.json'), 'utf8'));
  assert.strictEqual(SRC.version, MAP.version, '판 번호');
  const a = {}; for (const [ch, nm] of Object.entries(SRC.icons)) a[hex(ch.codePointAt(0))] = nm;
  assert.deepStrictEqual(a, MAP.icons, '표를 고쳤으면 글꼴을 다시 만든다(scripts/icon-font/build.py) — 그리고 판을 올린다');
  assert.deepStrictEqual(SRC.keepColor, MAP.keepColor);
  const d = {}; for (const [ch, v] of Object.entries(SRC.dots || {})) d[hex(ch.codePointAt(0))] = { shape: v.shape, color: v.color };
  const md = {}; for (const [h, v] of Object.entries(DOTS)) md[h] = { shape: v.shape, color: v.color };
  assert.deepStrictEqual(d, md, '색 점 표를 고쳤으면 글꼴을 다시 만든다 — 그리고 판을 올린다');
});

t('⑩ 직원 화면만 싣는 파일의 아이콘 이모지 뒤에 변형 선택자(U+FE0F)가 없다 — 있으면 사파리가 그 글자만 색 이모지로 그린다', () => {
  /* 사파리(WebKit)는 FE0F 가 붙은 글자를 글꼴 순서와 상관없이 색 이모지 글꼴로 보낸다(크롬은 글꼴의 14번 표로 받는다 — 실측).
     맥에서 이모지를 입력하면 ⚠ ✏ ⚙ ℹ 🖼 🏷 같은 글자에 FE0F 가 저절로 붙는다 — 붙어 있으면 그 보이지 않는 글자만 지운다(보이는 글자는 같다).
     리뷰어 화면과 같이 쓰는 파일은 여기서 보지 않는다(그 화면에는 아이콘 글꼴이 없어 FE0F 가 있어야 색 이모지로 보인다). */
  const pages = fs.readdirSync(FE).filter(f => f.endsWith('.html'));
  const others = new Set(); for (const p of pages) if (p !== 'workdesk.html') for (const r of refs(read(p))) others.add(r);
  const staffOnly = LOADED.filter(f => f === 'workdesk.html' || !others.has(f));
  const strip = src => src.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' ')).replace(/<!--[\s\S]*?-->/g, m => m.replace(/[^\n]/g, ' '));
  const bad = [];
  for (const f of staffOnly) strip(read(f)).split('\n').forEach((line, i) => {
    if (/^\s*(\/\/|\*)/.test(line)) return;
    const code = line.replace(/(^|[^:'"\\])\/\/.*$/, '$1');
    for (const m of code.matchAll(/(.)\uFE0F/gu)) if (inFont(hex(m[1].codePointAt(0)))) bad.push(f + ':' + (i + 1) + ' ' + m[1]);
  });
  assert.deepStrictEqual(bad, [], '아이콘 이모지 뒤의 변형 선택자(U+FE0F)를 지운다');
});

console.log('\nworkdeskIcons536: ' + pass + ' passed');
