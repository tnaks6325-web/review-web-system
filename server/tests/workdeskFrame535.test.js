/**
 * workdeskFrame535.test.js — 결정 535 회귀가드
 * 실행: node tests/workdeskFrame535.test.js
 *
 * 직원 화면(리뷰웹시스템[3버전]) 공통 틀
 *  ① 가장 작은 글자 11px — 직원 화면만 싣는 파일에 11px 미만 font-size 가 다시 들어오지 않는다
 *  ② 굵기 네 단계(400·500·600·700) — 800·900·bolder 가 다시 들어오지 않는다
 *  ③ 영문 대문자 강제(text-transform:uppercase) 없음
 *  ④ 글자 3단계(--ink·--muted·--faint)는 흰 카드·회색 바탕 위에서 대비 4.5 이상
 *  ⑤ 공통 틀 파일(css/workdesk-frame.css)은 본문 스타일·account-block 뒤에 읽고, 모든 규칙이 html:root 로 시작한다
 *     (본문 규칙보다 한 단계 무겁게 덮는 것이 이 파일의 작동 방식 — 접두어가 빠지면 조용히 진다)
 *  ⑥ 틀 파일은 색·글꼴 변수를 다시 정의하지 않는다(변수의 단일 출처 = workdesk.html :root, 파랑은 결정 463)
 *  ⑦ 작업보드 표 머리 글꼴: 폭 계산용 상수(_GRID_HEAD_FONT)와 실제 CSS 가 같은 크기·굵기
 *     (어긋나면 머리 글자가 계산된 칸보다 넓어져 잘린다)
 *  ⑧ 윗줄 메뉴: 한 줄 고정(flex-wrap:nowrap)은 1440px 이상에서만 — 좁은 PC 에서 메뉴가 이름·로그아웃 위로 겹치지 않게
 * ★ 문서 틀(.qdoc — 견적서 미리보기)은 범위 밖. 리뷰어 화면과 같이 쓰는 파일도 범위 밖(그쪽은 따로 다룬다).
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const FE = path.resolve(__dirname, '..', '..', 'frontend');
const read = f => fs.readFileSync(path.join(FE, f), 'utf8');
let pass = 0;
function t(name, fn) { fn(); pass++; console.log('  ✓ ' + name); }

/* 직원 화면만 싣는 파일 = workdesk.html 이 읽고, 다른 화면(.html)은 읽지 않는 js·css. 새 파일이 생기면 저절로 들어온다. */
const pages = fs.readdirSync(FE).filter(f => f.endsWith('.html'));
const refs = html => new Set((html.match(/(?:src|href)="\/?((?:js|css)\/[\w.-]+\.(?:js|css))/g) || []).map(s => s.replace(/^(?:src|href)="\/?/, '')));
const mine = refs(read('workdesk.html'));
const others = new Set();
for (const p of pages) if (p !== 'workdesk.html') for (const r of refs(read(p))) others.add(r);
const STAFF_ONLY = ['workdesk.html', ...[...mine].filter(f => !others.has(f) && f !== 'css/workdesk-frame.css' && fs.existsSync(path.join(FE, f)))];

/* 문서 틀 줄은 건너뛴다 */
const lines = f => read(f).split('\n').map((s, i) => [i + 1, s]).filter(([, s]) => !/\.qdoc\b/.test(s));
function hits(re) {
  const out = [];
  for (const f of STAFF_ONLY) for (const [n, s] of lines(f)) { re.lastIndex = 0; let m; while ((m = re.exec(s))) out.push(f + ':' + n + ' ' + m[0]); }
  return out;
}

t('직원 화면 전용 파일 목록이 비지 않았다(workdesk.html + 전용 js·css)', () => {
  assert.ok(STAFF_ONLY.length >= 20, '전용 파일 수: ' + STAFF_ONLY.length);
  assert.ok(STAFF_ONLY.includes('js/recruit-modal.js') && STAFF_ONLY.includes('css/payment-c-style.css'));
  assert.ok(!STAFF_ONLY.includes('js/campaign-cards.js'), '리뷰어 화면과 같이 쓰는 파일은 범위 밖');
});

t('① 11px 미만 글자 없음(px · rem · font 축약형)', () => {
  const small = hits(/font-size\s*:\s*(\d*\.?\d+)px/g).filter(h => { const v = parseFloat(/:\s*(\d*\.?\d+)px/.exec(h.split(' ').slice(1).join(' '))[1]); return v > 0.5 && v < 11; });
  assert.deepStrictEqual(small.slice(0, 8), [], '11px 미만 글자 ' + small.length + '곳');
  const rem = hits(/font-size\s*:\s*(\d*\.?\d+)rem/g).filter(h => { const v = parseFloat(/:\s*(\d*\.?\d+)rem/.exec(h.split(' ').slice(1).join(' '))[1]) * 16; return v > 0.5 && v < 11; });
  assert.deepStrictEqual(rem.slice(0, 8), [], '11px 미만 글자(rem) ' + rem.length + '곳');
  const short = hits(/(?:^|[;{\s"'])font\s*:\s*(?:(?:bold|\d{3})\s+)?(\d*\.?\d+)px/g).filter(h => { const v = parseFloat(/(\d*\.?\d+)px/.exec(h.split(' ').slice(1).join(' '))[1]); return v > 0.5 && v < 11; });
  assert.deepStrictEqual(short.slice(0, 8), [], 'font 축약형의 11px 미만 ' + short.length + '곳');
});

t('② 굵기 800·900·bolder 없음(굵기는 400·500·600·700 네 단계)', () => {
  const heavy = hits(/font-weight\s*:\s*(?:[89]\d\d|7[5-9]\d|bolder)\b/g);
  assert.deepStrictEqual(heavy.slice(0, 8), [], '과한 굵기 ' + heavy.length + '곳');
  const short = hits(/(?:^|[;{\s"'])font\s*:\s*(?:[89]\d\d|7[5-9]\d)\s+[\d.]+px/g);
  assert.deepStrictEqual(short.slice(0, 8), [], 'font 축약형의 과한 굵기 ' + short.length + '곳');
});

t('③ 영문 대문자 강제 없음', () => {
  assert.deepStrictEqual(hits(/text-transform\s*:\s*uppercase/g).slice(0, 8), []);
});

const WD = read('workdesk.html');
const rootBlock = (/:root\{([\s\S]*?)\n  \}/.exec(WD) || [])[1] || '';
const tok = name => { const m = new RegExp('--' + name + ':\\s*([^;]+);').exec(rootBlock); return m ? m[1].trim() : null; };
function lum(hex) { const h = hex.replace('#', ''); const c = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255).map(v => v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; }
const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };

t('④ 글자 3단계는 카드(흰색)·바탕(회색) 위에서 대비 4.5 이상', () => {
  const card = tok('card'), paper = tok('paper');
  assert.ok(/^#[0-9a-f]{6}$/i.test(card) && /^#[0-9a-f]{6}$/i.test(paper), ':root 의 --card·--paper 를 읽지 못했다');
  for (const k of ['ink', 'muted', 'faint']) {
    const v = tok(k); assert.ok(/^#[0-9a-f]{6}$/i.test(v || ''), '--' + k + ' 값: ' + v);
    assert.ok(ratio(v, card) >= 4.5, '--' + k + ' ' + v + ' / 카드 ' + ratio(v, card).toFixed(2));
    assert.ok(ratio(v, paper) >= 4.5, '--' + k + ' ' + v + ' / 바탕 ' + ratio(v, paper).toFixed(2));
  }
});

t('④ :root 에 --t1·--p 를 정의하지 않는다(설정 모듈이 --t1 유무로 호스트 테마를 판정 — 있으면 [저장] 단추 바탕이 투명해진다)', () => {
  assert.strictEqual(tok('t1'), null); assert.strictEqual(tok('p'), null);
  const AS = read('js/admin-settings.js');
  assert.ok(/getPropertyValue\('--t1'\)/.test(AS) && /if \(!_hostHasTheme\(\)\) el\.classList\.add\('as-standalone'\)/.test(AS), '설정 모듈의 호스트 테마 판정 방식이 바뀌었다 — 이 검사를 그 방식에 맞춰 다시 볼 것');
});

const FRAME = read('css/workdesk-frame.css');
t('⑤ 공통 틀 파일은 본문 스타일·account-block 뒤, </head> 앞에서 읽는다', () => {
  const head = WD.slice(0, WD.indexOf('</head>'));
  const iFrame = head.indexOf('css/workdesk-frame.css'), iAcct = head.indexOf('css/account-block.css'), iStyleEnd = head.lastIndexOf('</style>');
  assert.ok(iFrame > 0, 'workdesk.html 이 css/workdesk-frame.css 를 읽지 않는다');
  assert.ok(iFrame > iAcct && iFrame > iStyleEnd, '읽는 순서: 본문 스타일 → account-block → 공통 틀');
  assert.strictEqual(WD.split('css/workdesk-frame.css').length - 1, 1, '한 번만 읽는다');
});

/* 주석을 걷고 규칙 선택자를 모은다(@media 안쪽 포함) */
const bare = FRAME.replace(/\/\*[\s\S]*?\*\//g, '');
const selectors = [];
(function walk(css) {
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf('{', i); if (open < 0) break;
    const head = css.slice(i, open).trim();
    let depth = 1, j = open + 1; while (j < css.length && depth) { if (css[j] === '{') depth++; else if (css[j] === '}') depth--; j++; }
    const body = css.slice(open + 1, j - 1);
    if (head.startsWith('@media')) walk(body); else if (head && !head.startsWith('@')) selectors.push(head);
    i = j;
  }
})(bare);

t('⑤ 공통 틀의 모든 규칙은 html:root 로 시작한다(본문 규칙을 덮는 무게)', () => {
  assert.ok(selectors.length > 100, '규칙 수: ' + selectors.length);
  const bad = [];
  for (const s of selectors) for (const part of s.split(/,(?![^(]*\))/)) { const p = part.trim(); if (!p.startsWith('html:root') && !p.startsWith(':where(')) bad.push(p); }
  assert.deepStrictEqual(bad.slice(0, 5), []);
});

t('⑥ 공통 틀은 색·글꼴 변수를 다시 정의하지 않는다(단일 출처 = workdesk.html :root · 파랑은 결정 463)', () => {
  const redefs = bare.match(/(?:^|[{;\s])--[\w-]+\s*:/g) || [];
  assert.deepStrictEqual(redefs, [], '틀 파일 안의 변수 정의: ' + redefs.join(' '));
  assert.ok(!/font-family\s*:(?!\s*inherit)/.test(bare), '글꼴은 본문의 --sans 를 물려받는다');
});

t('⑦ 작업보드 표 머리: 폭 계산용 글꼴 상수와 CSS 가 같은 크기·굵기', () => {
  const c = /const _GRID_HEAD_FONT='(\d{3}) ([\d.]+)px /.exec(WD); assert.ok(c, '_GRID_HEAD_FONT 를 찾지 못했다');
  const rule = /table\.sheetgrid thead th\{([^}]*)\}/.exec(WD); assert.ok(rule, 'table.sheetgrid thead th 규칙을 찾지 못했다');
  const w = /font-weight:(\d{3})/.exec(rule[1]), s = /font-size:([\d.]+)px/.exec(rule[1]);
  assert.ok(w && s, '표 머리 규칙에 굵기·크기가 없다');
  assert.strictEqual(c[1] + ' ' + c[2], w[1] + ' ' + s[1], '상수 ' + c[1] + ' ' + c[2] + 'px ≠ CSS ' + w[1] + ' ' + s[1] + 'px');
});

t('⑧ 윗줄 한 줄 고정은 1440px 이상에서만', () => {
  const noWrap = [...bare.matchAll(/@media\(([^)]*)\)\{((?:[^{}]|\{[^{}]*\})*)\}/g)].filter(m => /\.top\{[^}]*flex-wrap:nowrap/.test(m[2]));
  assert.strictEqual(noWrap.length, 1, 'flex-wrap:nowrap 을 거는 묶음 수');
  assert.strictEqual(noWrap[0][1].replace(/\s/g, ''), 'min-width:1440px');
  assert.ok(!/html:root \.top\{[^}]*flex-wrap:nowrap/.test(bare.replace(/@media\([^)]*\)\{(?:[^{}]|\{[^{}]*\})*\}/g, '')), '묶음 밖에서 한 줄 고정을 걸지 않는다');
  /* 화면 폭 상한(결정 070)은 .top 의 좌우 여백으로 걸려 있다 — 틀 파일이 좌우 여백을 덮으면 상한이 풀린다 */
  assert.ok(!/html:root \.top\{[^}]*padding(?:-left|-right|-inline)?\s*:\s*\d/.test(bare), '.top 의 좌우 여백을 덮지 않는다');
});

t('⑨ small 의 11px 바닥은 무게 0(:where)·!important 없이 — 크기를 직접 정한 small(큰 숫자 옆 단위)을 키우지 않는다', () => {
  const rules = [...bare.matchAll(/([^{}]*)\{([^{}]*)\}/g)].filter(m => /(^|[\s,>])small\s*$/.test(m[1].trim()) && /font-size/.test(m[2]) && !/\./.test(m[1].replace(/html:root/g, '')));
  assert.ok(rules.length >= 1, 'small 바닥 규칙을 찾지 못했다');
  for (const m of rules) { assert.ok(/^:where\(html:root\)\s+small$/.test(m[1].trim()), '무게 0 이 아닌 small 규칙: ' + m[1].trim()); assert.ok(!/!important/.test(m[2]), 'small 바닥에 !important 금지'); }
});

t('⑩ 휴대폰(720px 이하) 묶음이 있다 — PC 기준으로 키운 글자·여백을 휴대폰에서는 종전 높이에 맞춘다', () => {
  const phone = [...bare.matchAll(/@media\(max-width:720px\)\{((?:[^{}]|\{[^{}]*\})*)\}/g)].map(m => m[1]).join('\n');
  for (const need of ['.hm-hero{padding:', '#hmwrap{padding-top:12px}', '.mh h1', '.ovnote', '.gridbar .btn']) assert.ok(phone.includes(need), '휴대폰 묶음에 없음: ' + need);
});

console.log('\nworkdeskFrame535: ' + pass + ' passed');
