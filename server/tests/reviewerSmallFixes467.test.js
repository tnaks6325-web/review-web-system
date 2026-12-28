/**
 * reviewerSmallFixes467.test.js — 결정 467 회귀가드
 * 실행: node tests/reviewerSmallFixes467.test.js
 *
 * 리뷰어 화면 작은 문제(UI/UX 점검 R-03·R-05·R-06·R-07·R-08)
 *  ① 아주 좁은 폰(≤360) 리뷰 내역 카드 — 상품명 두 줄까지(낱말 단위) · 날짜·이름 줄 두 줄 · 묶음 줄 이름/제출일 한 줄 가득
 *     (360 초과 폭은 종전 한 줄 말줄임 — 카드 높이 불변)
 *  ② [내역 더 보기] 는 앱 단추(rv-more) · 리뷰 내역 실패의 [다시 불러오기] 3곳은 홈 공고 실패와 같은 파란 단추(cs-go)
 *  ③ 공고 카드(2열 격자) ≤360 — 오른쪽 위 배지가 두 줄로 접혀도 가운데 「지금 참여 가능」·카운트다운을 덮지 않게 오버레이 글을 아래쪽으로
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const FE = path.resolve(__dirname, '..', '..', 'frontend');
const IX = fs.readFileSync(path.join(FE, 'index.html'), 'utf8');
const CC = fs.readFileSync(path.join(FE, 'js', 'campaign-cards.js'), 'utf8');
let pass = 0;
function t(name, fn) { fn(); pass++; console.log('  ✓ ' + name); }

t('① ≤360 리뷰 내역 카드 — 상품명 두 줄 · 메타 두 줄 · 묶음 줄 가득', () => {
  const m = /@media \(max-width:360px\) \{ \.c-name \{([^}]*)\}([\s\S]*?)\} \}/.exec(IX);
  assert.ok(m, '≤360 묶음');
  assert.ok(/-webkit-line-clamp:2/.test(m[1]) && /word-break:keep-all/.test(m[1]) && /white-space:normal/.test(m[1]), '상품명 두 줄·낱말 단위');
  assert.ok(/\.c-meta \{ white-space:normal;[^}]*-webkit-line-clamp:2/.test(m[2]), '날짜·이름 두 줄');
  // 묶음 줄 덮어쓰기는 기본 규칙(.result-group-item-label { flex:1; … nowrap })보다 **뒤**에 있어야 이긴다(같은 우선순위 — 리뷰 지적)
  const baseAt = IX.indexOf('    .result-group-item-label { flex:1;');
  const narrow = /@media \(max-width:360px\) \{ \.result-group-item \{ flex-wrap:wrap; \} \.result-group-item-label \{ flex:1 1 100%; white-space:normal; \} \}/.exec(IX);
  assert.ok(baseAt > 0 && narrow && narrow.index > baseAt, '묶음 줄 ≤360 규칙이 기본 규칙 뒤');
  assert.ok(/\.c-name \{ font-size:\.83rem; font-weight:(?:600|700); color:var\(--t1\); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;/.test(IX), '360 초과는 종전 한 줄');
});
t('② [내역 더 보기]·[다시 불러오기] — 기본 회색 단추 없음', () => {
  assert.ok(/const more=document\.createElement\('button'\);more\.type='button';more\.className='rv-more';more\.textContent='내역 더 보기';/.test(IX));
  assert.ok(/\.rv-more \{ display:block; width:100%;/.test(IX));
  assert.strictEqual((IX.match(/<button type="button" class="cs-go" onclick="loadReviewList\(getSavedUser\(\),\{force:true\}\)">다시 불러오기/g) || []).length, 2);
  assert.ok(/retry\.type='button';retry\.className='cs-go';retry\.textContent='다시 불러오기';/.test(IX));
  assert.ok(!/<button onclick="loadReviewList\(getSavedUser\(\),\{force:true\}\)">/.test(IX), '클래스 없는 다시 불러오기 0');
});
t('③ 공고 카드 ≤360 — 오버레이 글을 아래쪽으로(배지와 겹침 방지)', () => {
  assert.ok(/@media\(max-width:360px\)\{\.pcards-grid \.pcard \.pt-ovl\.now\{justify-content:flex-end;padding-bottom:10px\}\}/.test(CC));
  assert.ok(/\.pcard \.pt-ovl\{position:absolute;inset:0;z-index:4;display:flex;flex-direction:column;align-items:center;justify-content:center;/.test(CC), '넓은 폭은 종전 가운데');
});
t('④ 리뷰어 화면 용어 — 구매캡처 · 리뷰내역 · 1:1문의 · 내정보 (주석 밖 화면 문구에 옛 표기 0)', () => {
  const FILES = ['index.html', 'search.html', 'campaign.html', 'recruit.html', 'api.js', 'js/search-app.js', 'js/campaign-cards.js',
    'js/campaign-workdetail.js', 'js/reviewer-purchase-capture.js', 'js/reviewer-cs.js', 'js/reviewer-history-loader.js', 'js/dual-channel-purchase.js'];
  const OLD = /구매사진|구매 캡처|구매캡쳐|리뷰 내역|1:1 문의|내 정보|② 리뷰 제출|>리뷰 제출하기</g;
  // 주석만 걷어낸다 — 「image/*」 같은 문자열 속 /* 를 주석 시작으로 오인하면 그 뒤 화면 문구가 통째로 검사에서 빠진다(실제로 밟았다)
  const stripJs = (s) => s.replace(/(^|[\s;{}(),])\/\*[\s\S]*?\*\//g, '$1').replace(/(^|[\s;{}(),])\/\/[^\n]*/g, '$1');
  const left = [];
  for (const f of FILES) {
    let src = fs.readFileSync(path.join(FE, f), 'utf8');
    if (f.endsWith('.html')) {
      src = src.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<style\b[^>]*>[\s\S]*?<\/style>/g, ' ')
        .replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script>)/g, (m, a, b, c) => a + stripJs(b) + c);
    } else src = stripJs(src);
    const hits = src.match(OLD) || [];
    if (hits.length) left.push(f + ':' + hits.join(','));
  }
  assert.deepStrictEqual(left, [], '옛 표기가 남은 화면 문구');
  // 서버가 화면 이름표로 내려주는 단일 구매처 이름
  const SV = fs.readFileSync(path.join(FE, '..', 'server', 'src', 'services', 'purchaseCaptureSelfService.service.js'), 'utf8');
  assert.ok(/single:'구매캡처'/.test(SV) && !/구매사진/.test(SV));
});
console.log(`\nreviewerSmallFixes467: ${pass} passed`);
