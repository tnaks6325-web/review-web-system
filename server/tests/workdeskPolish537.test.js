/**
 * workdeskPolish537.test.js — 결정 537 회귀가드
 * 실행: node tests/workdeskPolish537.test.js
 *
 * 직원 화면(리뷰웹시스템[3버전]) 화면별 잔손질 — 전역 다듬기 3묶음
 *  ① 홈 머리는 인사말이 아니라 화면 이름과 날짜다(「○○님, 오늘도 좋은 하루 되세요」 없음)
 *  ② 화면이 그리는 문구가 느낌표로 끝나지 않는다(직원 화면만 싣는 파일의 마크업 글자)
 *  ③ 흐린 글자 없음 — 직원 화면만 싣는 파일의 글자색 선언(color:#… · color:var(--t3,#…))은 흰 바탕 대비 4.5 이상
 *     - 건너뛰는 곳: 입력칸 안내 글(::placeholder) · 못 누르는 상태(:disabled·.dis·.off) · 정산 단추(.tp3* — 승인된 디자인, 가드 workdeskSettlementThreeButtons)
 *       · 문서 틀(.qdoc) · 사진 크게 보기(어두운 바탕) · 아이콘(<i …>) · 어두운 바탕이 같이 선언된 묶음
 *     - 아주 옅은 색(대비 1.9 미만)은 구분선·꺼진 표시·어두운 바탕 위 글자라 보지 않는다
 *  ④ 설정 모듈이 스스로 붙이는 색 묶음(.as-standalone)의 흐린 글자 두 단계(--t3·--t4)도 대비 4.5 이상
 *  ⑤ 모집공고 카드 덧쓰기(css/workdesk-frame.css 6-2)는 직원 목록(.pc-admin)에만 닿는다 — 리뷰어가 보는 카드 미리보기는 그대로
 *  ⑥ 입력칸의 안내 글(placeholder)은 화면이 쓴 글이라 아이콘 글꼴을 쓴다(고정폭 입력칸 두 개 제외)
 *  ⑦ 색을 변수·식으로 넣어 ③ 이 못 보는 두 곳 — 로그 분류 칩 글자색 · 캡처 교체 창 빈 칸의 「없음」
 * ★ 색 점(🔴🟢🔵…)을 색을 지닌 납작한 점으로 그리는 장치는 가드 workdeskIcons536 ④·⑨ 가 지킨다.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const FE = path.resolve(__dirname, '..', '..', 'frontend');
const read = f => fs.readFileSync(path.join(FE, f), 'utf8');
let pass = 0;
function t(name, fn) { fn(); pass++; console.log('  ✓ ' + name); }

/* 직원 화면만 싣는 파일 = workdesk.html 이 읽고, 다른 화면(.html)은 읽지 않는 js·css (가드 workdeskFrame535 와 같은 식) */
const pages = fs.readdirSync(FE).filter(f => f.endsWith('.html'));
const refs = html => new Set((html.match(/(?:src|href)="\/?((?:js|css)\/[\w.-]+\.(?:js|css))/g) || []).map(s => s.replace(/^(?:src|href)="\/?/, '')));
const mine = refs(read('workdesk.html'));
const others = new Set();
for (const p of pages) if (p !== 'workdesk.html') for (const r of refs(read(p))) others.add(r);
const STAFF_ONLY = ['workdesk.html', ...[...mine].filter(f => !others.has(f) && fs.existsSync(path.join(FE, f)))];
const WD = read('workdesk.html');

t('직원 화면 전용 파일 목록', () => {
  assert.ok(STAFF_ONLY.length >= 20, '전용 파일 수: ' + STAFF_ONLY.length);
  assert.ok(STAFF_ONLY.includes('js/admin-settings.js') && STAFF_ONLY.includes('js/cs-inquiry.js') && STAFF_ONLY.includes('js/recruit-modal.js'));
  assert.ok(!STAFF_ONLY.includes('js/campaign-cards.js'), '리뷰어 화면과 같이 쓰는 파일은 범위 밖');
});

t('① 홈 머리 = 화면 이름 + 날짜(인사말 없음)', () => {
  assert.ok(!/좋은 하루 되세요/.test(WD), '인사말 제목을 되살리지 않는다');
  assert.ok(!/오늘의 현황을 요약했어요/.test(WD));
  assert.ok(/<div class="hm-hi">오늘 현황<\/div>/.test(WD), '홈 머리 제목');
  assert.ok(/<div class="hm-sub">\$\{dstr\} 기준<\/div>/.test(WD), '홈 머리 날짜 줄');
});

t('② 화면 문구가 느낌표로 끝나지 않는다', () => {
  const bad = [];
  for (const f of STAFF_ONLY) {
    read(f).split('\n').forEach((s, i) => {
      if (/^\s*(\/\/|\/\*|\*|<!--)/.test(s)) return;                        // 주석 줄
      for (const m of s.matchAll(/>[^<>{}]*[가-힣)]!+\s*(?=<)/g)) bad.push(f + ':' + (i + 1) + ' ' + m[0].slice(0, 40));
    });
  }
  assert.deepStrictEqual(bad.slice(0, 8), [], '느낌표로 끝나는 화면 문구 ' + bad.length + '곳');
});

/* ── 색 계산 ── */
const norm = h => { h = h.toLowerCase(); return h.length === 4 ? '#' + [...h.slice(1)].map(c => c + c).join('') : h; };
const rgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
const lum = h => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; const [r, g, b] = rgb(h); return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
const crWhite = h => 1.05 / (lum(h) + 0.05);
function hsl(h) {
  const [r, g, b] = rgb(h).map(v => v / 255); const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
  if (mx === mn) return [0, 0, l];
  const d = mx - mn, s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  const hh = mx === r ? (((g - b) / d) % 6 + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [hh * 60, s, l];
}
/* 「읽히는 색으로 바꿔야 하는 글자색」인가 — 회색(채도 0.3 이하) 또는 빨강·주황·파랑·초록, 대비 1.9 이상 4.5 미만 */
function faint(h) {
  const c = crWhite(h); if (c >= 4.5 || c < 1.9) return false;
  const [hue, s] = hsl(h); if (s <= 0.30) return true;
  return hue < 55 || hue >= 340 || (hue >= 90 && hue < 250);
}
const SKIP_CTX = /placeholder|:disabled|\[disabled|\.dis\b|\.off\b|\.tp3|tp3doc|tp3sub|\.qdoc|\.qd[a-z]|print|\.doc-|\.ivd|::selection|kbd|Lightbox|iglb|INLINE <i\b/i;
function context(s, i) {
  const lo = Math.max(0, i - 1500), seg = s.slice(lo, i);
  const b = seg.lastIndexOf('{');
  const st = Math.max(seg.lastIndexOf('style="'), seg.lastIndexOf("style='"), seg.lastIndexOf('style=\\"'), seg.lastIndexOf('cssText'));
  const e = s.indexOf('}', i);
  if (st > b) { const tag = seg.lastIndexOf('<', st); const q = Math.min(...[s.indexOf('"', i), s.indexOf("'", i)].filter(x => x > 0), i + 200); return ['INLINE ' + seg.slice(tag >= 0 ? tag : Math.max(0, st - 80), st).replace(/\n/g, ' ').slice(-110), seg.slice(st) + s.slice(i, q)]; }
  if (b < 0) return ['?', ''];
  const pre = seg.slice(0, b);
  const cut = Math.max(pre.lastIndexOf('}'), pre.lastIndexOf(';'), pre.lastIndexOf("'"), pre.lastIndexOf('"'), pre.lastIndexOf('`'), pre.lastIndexOf('>'));
  return [pre.slice(cut + 1).trim().replace(/\n/g, ' ').slice(-110), seg.slice(b) + s.slice(i, e > 0 ? e : i + 200)];
}

t('③ 흐린 글자 없음 — 글자색 선언은 흰 바탕 대비 4.5 이상', () => {
  const bad = [];
  const PAT = /(?<![-\w])color\s*:\s*(?:var\(\s*--(?:t2|t3|t4|ok|err)\s*,\s*)?(#[0-9a-fA-F]{6}|#[0-9a-fA-F]{3})\b/g;
  for (const f of STAFF_ONLY) {
    const s = read(f);
    for (const m of s.matchAll(PAT)) {
      const h = norm(m[1]); if (!faint(h)) continue;
      const [ctx, body] = context(s, m.index);
      if (SKIP_CTX.test(ctx)) continue;
      const bg = /background(?:-color)?\s*:\s*(#[0-9a-fA-F]{3,6})\b/.exec(body);
      if (bg && lum(norm(bg[1])) < 0.35) continue;                         // 어두운 바탕 위 글자
      bad.push(f + ':' + (s.slice(0, m.index).split('\n').length) + ' ' + h + ' (대비 ' + crWhite(h).toFixed(1) + ') ' + ctx.slice(0, 50));
    }
  }
  assert.deepStrictEqual(bad.slice(0, 10), [], '흐린 글자색 ' + bad.length + '곳 — 회색은 var(--faint)(#6a6a6f), 상태색은 --bad·--warn·--accent-deep·--safe 값을 쓴다');
});

t('④ 설정 모듈의 색 묶음(.as-standalone) — 흐린 글자 두 단계도 대비 4.5 이상', () => {
  const m = /\.as-standalone\{[^}]*?--t3:(#[0-9a-fA-F]{6});--t4:(#[0-9a-fA-F]{6})/.exec(read('js/admin-settings.js'));
  assert.ok(m, '.as-standalone 의 --t3·--t4 를 찾지 못했다');
  assert.ok(crWhite(norm(m[1])) >= 4.5, '--t3 대비: ' + crWhite(norm(m[1])).toFixed(2));
  assert.ok(crWhite(norm(m[2])) >= 4.5, '--t4 대비: ' + crWhite(norm(m[2])).toFixed(2));
});

t('⑤ 모집공고 카드 덧쓰기는 직원 목록(.pc-admin)에만 닿는다', () => {
  const css = read('css/workdesk-frame.css');
  const a = css.indexOf('/* ── 6-2.'), b = css.indexOf('/* ── 7.');
  assert.ok(a > 0 && b > a, '6-2 묶음을 찾지 못했다');
  const bare = css.slice(a, b).replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...bare.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  assert.ok(rules.length >= 4);
  for (const m of rules) for (const sel of m[1].split(/,(?![^(]*\))/)) {
    assert.ok(/^html:root \.pc-admin \.pcard\b/.test(sel.trim()) || /^html:root \.pcmenu \./.test(sel.trim()), '직원 목록 밖에 닿는 규칙: ' + sel.trim().slice(0, 60));
  }
  assert.ok(!/rf_preview/.test(bare), '리뷰어가 보는 카드 미리보기는 덧쓰지 않는다');
  assert.ok(/\.pt-ribbon:is\(\.draftr,\.closedr\)\{background:var\(--faint\)\}/.test(bare), '「임시저장」·「모집 종료」 리본의 바탕색(없으면 흰 글자가 안 보인다)');
});

t('⑥ 입력칸의 안내 글은 아이콘 글꼴을 쓴다(사람이 친 글자만 그대로)', () => {
  const css = read('css/workdesk-icons.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(/html:root :is\(input,textarea\):not\(#advLinkUrl\):not\(\.mo-in\.raw\)::placeholder\{font-family:var\(--sans-ui\)\}/.test(css));
});

t('⑦ 색을 변수·식으로 넣는 곳(③ 이 못 보는 곳) — 로그 분류 칩 · 캡처 교체 창의 빈 칸', () => {
  // 분류 칩: 옅은 분류색 바탕 위에 같은 분류색 글자(대비 1.9~2.4)였다 → 분류색을 어둡게 섞은 글자
  assert.ok(/class="catchip" style="background:\$\{cc\}22;color:color-mix\(in srgb,\$\{cc\} 55%,#000\)"/.test(WD), '로그 분류 칩 글자색');
  // 빈 칸의 「없음」: 번호 딱지의 모양(어두운 바탕 · 왼쪽 위 고정)을 물려받아 번호 밑에 깔려 안 보였다
  assert.ok(/<span style="position:static;background:none;padding:0;font-size:11px;color:var\(--faint\)">없음<\/span>/.test(WD), '캡처 교체 창 빈 칸의 「없음」');
});

console.log('\nworkdeskPolish537: ' + pass + ' passed');
