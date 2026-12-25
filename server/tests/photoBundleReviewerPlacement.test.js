/**
 * photoBundleReviewerPlacement.test.js — 리뷰어 「받은 사진」 카드 자리 회귀가드 (결정 511)
 * 실행: node tests/photoBundleReviewerPlacement.test.js — 외부 호출 0 (파일 읽기)
 * 지키는 것: 카드 자리(#photoDistHost)가 시안(㉢)처럼 「② 리뷰 캡처 제출」 단계 안, 「리뷰 캡처 올리기」 카드 바로 위에 있다.
 *   (옛 자리 = 머리글 아래·진행 막대 위 — 가로 전체 폭으로 떠서 가운데 내용 카드와 폭·정렬이 어긋났고, 사진을 내는 단계가 아닌 곳이었다)
 * ★ 카드 자신이 .pane-card 모양이라, 2단계 안에 들어가면 search-app.js 의 「2단계 첫 .pane-card 찾기」가 카드를 잘못 집는다 → 직계 자식만 찾아야 한다.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
let pass = 0;
const t = (name, cond) => { assert(cond, name); pass++; console.log('  ✓ ' + name); };
const FE = path.join(__dirname, '..', '..', 'frontend');
const R = p => fs.readFileSync(path.join(FE, p), 'utf8');
const SEARCH = R('search.html'), SAPP = R('js/search-app.js'), PD = R('js/photo-dist-reviewer.js');

console.log('\n▶ 포토사진 분배 — 리뷰어 카드 자리\n');
const iStep2 = SEARCH.indexOf('<div id="step2" class="step-pane">');
const iHost = SEARCH.indexOf('id="photoDistHost"');
const iStepbar = SEARCH.indexOf('<div class="stepbar">');
const iPane2 = SEARCH.indexOf('<div class="pane-card">', iStep2);
t('자리(#photoDistHost)는 한 개뿐', (SEARCH.match(/id="photoDistHost"/g) || []).length === 1);
t('★ 자리가 「② 리뷰 캡처 제출」 단계(#step2) 안에 있다 — 진행 막대 위 가로 전체 폭이 아니다', iStep2 > 0 && iHost > iStep2 && iStepbar > 0 && iHost > iStepbar);
t('★ 자리가 「리뷰 캡처 올리기」 카드(2단계 첫 .pane-card) 바로 위에 있다', iPane2 > iHost && iHost > iStep2 && SEARCH.slice(iHost, iPane2).indexOf('<div id="step') < 0);
const hostTag = SEARCH.slice(SEARCH.lastIndexOf('<', iHost), SEARCH.indexOf('>', iHost) + 1);
t('★ 자리에 가로 안쪽 여백을 따로 주지 않는다(단계 카드와 같은 폭 — 여백은 화면 본문이 이미 갖는다)', !/padding\s*:\s*0\s+\d+px/.test(hostTag) && !/padding-(left|right)/.test(hostTag));
t('★ 2단계 카드 찾기는 직계 자식 .pane-card 만(자리 안 카드를 잘못 집지 않음)', /step2Pane\.querySelector\((['"])\:scope > \.pane-card\1\)/.test(SAPP) && !/step2Pane\.querySelector\((['"])\.pane-card\1\)/.test(SAPP));
t('카드 모양은 기존 .pane-card 그대로(새 모양 없음)', /class=\\"pane-card pdcard\\"/.test(PD) || /class="pane-card pdcard"/.test(PD));
t('search-app.js 자산 버전이 바뀌어 옛 캐시가 쓰이지 않는다', !/search-app\.js\?v=20261209-rverr-mask2-cls-sdlabel-ctxhold-srchfail-ordernolabel"/.test(SEARCH));

console.log(`\n✅ photoBundleReviewerPlacement — ${pass} 케이스 통과`);
