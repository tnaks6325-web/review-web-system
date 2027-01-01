/**
 * reviewerPalette541.test.js — 결정 541 회귀가드
 * 실행: node tests/reviewerPalette541.test.js
 *
 * 리뷰어 화면(홈·공고·구매양식·리뷰 제출·공유 목록·보고서) 색과 글꼴 토대 — 전역 다듬기 4묶음
 *  ① 화면 토큰(:root 의 --p · --bg · --t1 …)은 한 표의 값과 같다 — 화면 파일마다 따로 적혀 있어도 값은 하나
 *  ② 리뷰어 화면만 싣는 파일에 옛 파랑·보라·청록(색상 183~276° · 채도 0.45 이상)이 다시 들어오지 않는다
 *     - 남겨도 되는 것: 짙은 파랑 #1f4fa3(링크·상태 글자 — 사용자 선택 「다1」) · 어두운 바탕 위 밝은 글자 · 주석
 *  ③ 직원 화면과 같이 쓰는 파일은 var(--rv-…, 원래값) 으로만 바뀐다 — 변수는 리뷰어 화면 틀(css/reviewer-frame.css)만 정의하고
 *     직원 화면(workdesk.html)은 그 파일도 변수도 읽지 않는다(직원 화면 불변)
 *  ④ 틀 파일은 리뷰어 화면 다섯 개가 맨 뒤(</head> 바로 앞)에 읽고, 모든 규칙이 html:root 로 시작한다
 *  ⑤ 주소창 색(theme-color) = 설치 앱 윗줄 색(manifest) = 화면 바탕(--bg) · offline.html 을 바꿨으므로 sw.js VERSION 은 v4 이상(결정 454)
 *  ⑥ 글꼴 한 벌 — 구글 글꼴 줄 없음 · Pretendard 는 버전 고정(1.3.9 — 결정 441)
 *  ⑦ 리뷰어 화면만 싣는 파일에 굵기 800·900 선언이 없다
 *  ⑧ 못 누르는 단추는 못 누르게 보인다(:disabled 규칙이 단추 색 규칙을 이긴다) · 공고 카드 글자 크기를 틀에서 키우지 않는다
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const FE = path.resolve(__dirname, '..', '..', 'frontend');
const read = f => fs.readFileSync(path.join(FE, f), 'utf8');
let pass = 0;
function t(name, fn) { fn(); pass++; console.log('  ✓ ' + name); }

const PAGES = ['index.html', 'campaign.html', 'search.html', 'recruit.html', 'report.html'];
const refs = html => new Set((html.match(/(?:src|href)=["']\/?((?:js|css)\/[\w.-]+\.(?:js|css))/g) || []).map(s => s.replace(/^(?:src|href)=["']\/?/, '')));
const staff = refs(read('workdesk.html'));
const rvAll = new Set();
for (const p of PAGES) for (const r of refs(read(p))) rvAll.add(r);
const RV_ONLY = [...PAGES, 'offline.html', ...[...rvAll].filter(f => !staff.has(f) && fs.existsSync(path.join(FE, f)))];
const SHARED = [...rvAll].filter(f => staff.has(f));

/* 색 값의 한 표 */
const KNOWN_LEFT = 0;   /* ② 에서 남겨도 되는 수 — 0 을 지킨다 */
const TOKENS = {};
for (const [names, v] of [
  ['--p --toss-blue', '#1f1b16'], ['--p-dark --p-d --toss-blue-deep', '#1f4fa3'], ['--p-light --p-l --toss-blue-light', '#ece7dc'], ['--p-m', '#cfc6b4'],
  ['--ok --toss-mint', '#1a7f37'], ['--warn', '#9a5b00'], ['--err', '#c9302c'],
  ['--t1 --toss-ink', '#1f1b16'], ['--t2 --toss-sub', '#5e554a'], ['--t3 --t4 --toss-mute', '#6a6156'],
  ['--bg', '#f4f1ea'], ['--card', '#fffdf8'], ['--border --bd', 'rgba(31,27,22,.12)'], ['--toss-fill', '#ece7dc'], ['--toss-fill-2', '#f4f1ea'],
]) for (const n of names.split(' ')) TOKENS[n] = v;

const hsl = (r, g, b) => { r /= 255; g /= 255; b /= 255; const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn; if (d < 0.012) return [null, 0, l]; const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn); const h = mx === r ? ((g - b) / d + (g < b ? 6 : 0)) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; return [h * 60, s, l]; };
const cool = (r, g, b) => { const [h, s, l] = hsl(r, g, b); return h !== null && h >= 183 && h <= 276 && s >= 0.45 && l >= 0.15; };
const stripComments = s => s.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' ')).replace(/<!--[\s\S]*?-->/g, m => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:"'\\])\/\/[^\n]*/g, (m, a) => a + m.slice(a.length).replace(/[^\n]/g, ' '));

t('리뷰어 화면만 싣는 파일 · 같이 쓰는 파일 목록', () => {
  assert.ok(RV_ONLY.includes('css/search.css') && RV_ONLY.includes('js/search-app.js') && RV_ONLY.includes('css/toss-theme.css') && RV_ONLY.includes('css/reviewer-frame.css'), RV_ONLY.join(','));
  assert.ok(SHARED.includes('js/campaign-cards.js') && !RV_ONLY.includes('js/campaign-cards.js'), '공고 카드 모듈은 직원 화면과 같이 쓴다');
});

t('① 화면 토큰은 한 표의 값과 같다(:root 마다)', () => {
  let seen = 0;
  for (const f of ['index.html', 'campaign.html', 'recruit.html', 'report.html', 'css/search.css', 'css/toss-theme.css']) {
    const s = read(f); const blocks = s.match(/:root\s*\{[^}]*\}/g) || [];
    assert.ok(blocks.length >= 1, f + ' :root 없음');
    for (const b of blocks) for (const m of b.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;}]+)/g)) {
      if (!(m[1] in TOKENS)) continue; seen++;
      assert.strictEqual(m[2].trim().toLowerCase(), TOKENS[m[1]], f + ' ' + m[1] + ' = ' + m[2].trim());
    }
  }
  assert.ok(seen >= 60, '확인한 토큰 수: ' + seen);
});

t('② 리뷰어 전용 파일에 옛 파랑·보라·청록 없음(짙은 파랑 #1f4fa3 · 어두운 바탕 위 밝은 글자 제외)', () => {
  /* 남겨 둔 자리(이유가 있는 것만 — 늘릴 때는 결정 541 「알고 남긴 것」에 적는다) */
  const ALLOW = [/#1f4fa3/i, /31,\s*79,\s*163/];
  const bad = [];
  for (const f of RV_ONLY) {
    const s = stripComments(read(f)); const lines = s.split('\n');
    lines.forEach((ln, i) => {
      for (const m of ln.matchAll(/#([0-9a-fA-F]{6})(?![0-9a-zA-Z_-])|rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/g)) {
        const rgb = m[1] ? [parseInt(m[1].slice(0, 2), 16), parseInt(m[1].slice(2, 4), 16), parseInt(m[1].slice(4, 6), 16)] : [+m[2], +m[3], +m[4]];
        if (!cool(...rgb)) continue;
        if (ALLOW.some(rx => rx.test(m[0]))) continue;
        if (/\[style\*="[^"\]]*$/.test(ln.slice(0, m.index))) continue;   // 옛 값을 찾아 덮는 선택자([style*="…"]) 안의 글자
        if (hsl(...rgb)[2] >= 0.7 && /color\s*:\s*$|color:\s*['"]?\s*$|stroke|fill/.test(ln.slice(Math.max(0, m.index - 40), m.index)) && !/background/.test(ln.slice(Math.max(0, m.index - 14), m.index))) continue;   // 어두운 띠 위 밝은 글자
        bad.push(f + ':' + (i + 1) + ' ' + m[0]);
      }
    });
  }
  assert.ok(bad.length <= KNOWN_LEFT, '옛 파랑 계열 ' + bad.length + '곳(허용 ' + KNOWN_LEFT + '): ' + bad.slice(0, +process.env.SHOW || 12).join(' | '));
});

t('③ 같이 쓰는 파일은 var(--rv-…, 원래값) 으로만 — 변수 정의는 틀 파일 한 곳, 직원 화면은 읽지 않는다', () => {
  const FR = read('css/reviewer-frame.css');
  const used = new Set();
  for (const f of SHARED) for (const m of read(f).matchAll(/var\((--rv-[a-z-]+)\s*,/g)) used.add(m[1]);
  assert.ok(used.size >= 5, '쓰는 변수: ' + [...used].join(','));
  for (const v of used) assert.ok(new RegExp(v.replace(/-/g, '\\-') + '\\s*:').test(FR), '틀 파일에 정의 없음: ' + v);
  for (const f of SHARED) assert.ok(!/var\(--rv-[a-z-]+\s*\)/.test(read(f)), f + ': 원래값(폴백) 없는 --rv- 변수');
  const WD = read('workdesk.html');
  assert.ok(!/reviewer-frame\.css/.test(WD), '직원 화면이 리뷰어 틀을 읽는다');
  for (const f of ['workdesk.html', ...[...staff].filter(x => !rvAll.has(x) && fs.existsSync(path.join(FE, x)))]) assert.ok(!/--rv-[a-z-]+\s*:/.test(read(f)), f + ': --rv- 변수를 정의한다(직원 화면이 바뀐다)');
});

t('④ 틀 파일 — 리뷰어 화면 다섯 개가 맨 뒤에 읽고, 규칙은 모두 html:root 로 시작한다', () => {
  for (const p of PAGES) {
    const s = read(p);
    assert.ok(/<link rel="stylesheet" href="css\/reviewer-frame\.css\?v=[\w-]+"\/>\s*<\/head>/.test(s), p + ': 틀 파일이 </head> 바로 앞이 아니다');
  }
  const css = read('css/reviewer-frame.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/@import/.test(css), '틀 파일은 다른 파일을 불러오지 않는다');
  const sels = [...css.matchAll(/(^|\})\s*([^{}]+)\{/g)].map(m => m[2].trim()).filter(Boolean);
  assert.ok(sels.length >= 100, '규칙 수: ' + sels.length);
  for (const sel of sels) for (const one of sel.split(/,(?![^(]*\))/)) assert.ok(/^\s*(html:root|:where\(html:root\))/.test(one), 'html:root 로 시작하지 않는 선택자: ' + one.trim().slice(0, 60));
});

t('⑤ 주소창 색 = 설치 앱 윗줄 색 = 화면 바탕 · sw.js VERSION v4 이상', () => {
  for (const p of ['index.html', 'campaign.html', 'search.html', 'recruit.html', 'offline.html']) assert.ok(/<meta name="theme-color" content="#f4f1ea"\/>/.test(read(p)), p + ' theme-color');
  const mf = JSON.parse(read('manifest.webmanifest'));
  assert.strictEqual(mf.theme_color, '#f4f1ea'); assert.strictEqual(mf.background_color, '#f4f1ea');
  assert.strictEqual(mf.id, '/search.html', '설치 앱 id 는 그대로(결정 454)');
  const v = /const VERSION = 'iarev-pwa-v(\d+)'/.exec(read('sw.js'));
  assert.ok(v && +v[1] >= 4, 'sw.js VERSION');
  assert.ok(!/#3182f6/i.test(read('offline.html')));
});

t('⑥ 글꼴 한 벌 — 구글 글꼴 줄 없음 · Pretendard 1.3.9 고정', () => {
  for (const p of [...PAGES, 'offline.html']) assert.ok(!/fonts\.googleapis\.com/.test(read(p)), p + ': 구글 글꼴 줄');
  for (const p of ['campaign.html', 'report.html']) assert.ok(/pretendard@1\.3\.9\/dist\/web\/variable\/pretendardvariable-dynamic-subset\.min\.css/.test(read(p)), p + ': Pretendard 고정 판');
  assert.ok(/pretendard@1\.3\.9\//.test(read('css/toss-theme.css')) && !/pretendard@latest/.test(read('css/toss-theme.css')));
  assert.ok(/--rv-sans-text:'Pretendard Variable','Pretendard'/.test(read('css/reviewer-frame.css')));   /* 결정 547 — 글자 글꼴은 --rv-sans-text, --rv-sans 는 그 앞에 아이콘 글꼴만 더한 것(글자 글꼴 한 벌은 그대로) */
});

t('⑦ 리뷰어 전용 파일에 굵기 800·900 선언 없음', () => {
  const bad = [];
  for (const f of RV_ONLY) { const n = (stripComments(read(f)).replace(/\[style\*="[^"\]]*"\]/g, '').match(/font-weight\s*:\s*(?:800|900)\b/g) || []).length; /* 옛 값을 찾아 덮는 선택자 안의 글자는 뺀다 */ if (n) bad.push(f + ' ' + n); }
  assert.deepStrictEqual(bad, []);
});

t('⑧ 못 누르는 단추는 못 누르게 보인다 — 틀의 단추 색(!important)보다 센 :disabled 규칙이 있고, 카드 글자 크기는 키우지 않는다', () => {
  const css = read('css/reviewer-frame.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(/html:root \.login-btn:disabled:not\(#_u\)\{background:var\(--p-m\) !important/.test(css), '로그인 「확인 중」');
  assert.ok(/html:root \.part-info-btn:disabled:not\(#_u\)\{background:var\(--bg\) !important;color:#a39a8c !important/.test(css), '참여상품 정보 창');
  assert.ok(/html:root :is\(\.btn,#joinBtn\):disabled:not\(#_u\)\{background:var\(--u-fill\) !important;color:var\(--t3\) !important\}/.test(css), '공고 화면 단추');
  const last = sel => css.lastIndexOf(sel);
  assert.ok(last(':disabled:not(#_u)') > last('html:root .part-info-btn.submit{'), ':disabled 규칙은 단추 색 규칙 뒤에 온다');
  const ptitle = /html:root \.ptitle,html:root \.ptitle a\{([^}]*)\}/.exec(css), pbtn = /html:root \.pbtn\{([^}]*)\}/.exec(css);
  assert.ok(ptitle && !/font-size|line-height/.test(ptitle[1]), '카드 제목 글자 크기·줄 높이를 틀에서 키우지 않는다(두 칸 목록이 길어진다)');
  assert.ok(pbtn && !/font-size/.test(pbtn[1]), '카드 단추 글자 크기를 틀에서 키우지 않는다');
});

console.log('\nreviewerPalette541: ' + pass + ' passed');
