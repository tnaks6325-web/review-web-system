/**
 * reviewerGateImportGuard.test.js — 「다른 공고 참여자 불러오기」 회귀가드 (결정 498)
 * 실행: node tests/reviewerGateImportGuard.test.js
 *
 * 고정하는 것(DB 없이 도는 부분 — 실 PG 동작은 reviewerGateImportPg.test.js):
 *  A. 라우터 — 두 경로 모두 GET 이고 authMiddleware→internalMiddleware→핸들러 체인(쓰기 메서드 없음)
 *  B. 서비스 — 불러오기 함수는 읽기 전용(INSERT/UPDATE/DELETE 문장 없음) · 한 사람당 한 행 · 만료·취소 제외 조건 · 번호 가림
 *  C. 프론트 — 불러오기는 서버에 쓰지 않고(_post 없음) 차단을 [선택 적용]용 스테이징에만 올린다 ·
 *             허용 예외·이미 차단·직접 바꾼 사람은 덮지 않는다 · 모든 실패는 화면 문장으로 말한다
 *  D. 버전 표지 — workdesk.html 이 새 모듈을 ?v= 로 불러온다(옛 캐시로 버튼이 안 보이는 일 방지)
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
let passed = 0;
function ok(name, cond, extra) { assert(cond, name + (extra !== undefined ? ' → ' + JSON.stringify(extra) : '')); passed++; console.log('  ✓ ' + name); }
const fnBody = (src, re) => { const m = re.exec(src); assert(m, '함수를 찾지 못함: ' + re); let i = src.indexOf('{', m.index + m[0].length - 1), d = 0, j = i; for (; j < src.length; j++) { if (src[j] === '{') d++; else if (src[j] === '}' && --d === 0) break; } return src.slice(i, j + 1); };

console.log('\n[A] 라우터');
const trackB = require('../src/routes/trackB.routes');
const layers = trackB.stack.filter(l => l.route);
for (const p of ['/campaigns/:id/reviewer-gate/import-sources', '/campaigns/:id/reviewer-gate/import/:sourceId']) {
  const same = layers.filter(l => l.route.path === p);
  ok(`${p} = GET 한 개뿐(쓰기 메서드 없음)`, same.length === 1 && Object.keys(same[0].route.methods).join() === 'get', same.map(l => l.route.methods));
  ok(`${p} 미들웨어 체인 3단(auth→internal→핸들러)`, same[0].route.stack.length >= 3, same[0].route.stack.length);
}
const routes = read('src/routes/trackB.routes.js');
ok('두 경로가 authMiddleware, internalMiddleware 를 태운다', (routes.match(/router\.get\('\/campaigns\/:id\/reviewer-gate\/import[^\n]*authMiddleware, internalMiddleware/g) || []).length === 2);

console.log('\n[B] 서비스');
const svcSrc = read('src/services/reviewerGate.service.js');
const part = svcSrc.slice(svcSrc.indexOf('const IMPORT_SOURCE_LIMIT'), svcSrc.indexOf('\nmodule.exports'));
ok('불러오기 구역에 쓰기 SQL 이 없다', !/\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i.test(part.replace(/\/\*[\s\S]*?\*\//g, '')));
ok('만료 홀드·취소는 세지 않는다(applied 는 만료 전만)', /ca\.status IN \('submitted','confirmed'\)/.test(part) && /ca\.status = 'applied' AND \(ca\.expires_at IS NULL OR ca\.expires_at > NOW\(\)\)/.test(part) && !/'cancelled'|'expired'/.test(part.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')));
ok('취소된 수동제출 주문(deleted_at)은 뺀다', /os\.deleted_at IS NULL/.test(part));
ok('응답에 전체 번호를 싣지 않는다(뒤 4자리 가림)', /phoneMasked: '\*\*\*-' \+ String\(r\.p8\)\.slice\(-4\)/.test(part) && !/phone:\s*r\./.test(part));
ok('한 번에 최대 MAX_CHANGES 명(적용 한도와 같다)', /slice\(0, MAX_CHANGES\)/.test(part));
const svc = require('../src/services/reviewerGate.service');
ok('내보내기: listImportSources · listImportParticipants', typeof svc.listImportSources === 'function' && typeof svc.listImportParticipants === 'function');

console.log('\n[C] 프론트');
const js = read('../frontend/js/campaign-reviewer-gate.js');
const load = fnBody(js, /async function _srcLoad\s*\(\)\s*\{/);
ok('_srcLoad 는 서버에 쓰지 않는다(_post 없음)', !/_post\(/.test(load));
ok('_srcLoad 는 차단을 S.staged 에만 올린다(저장은 [선택 적용] 한 길)', /S\.staged\[r\.phone8\] = \{[^}]*mode: 'block'/.test(load));
ok('이미 정해진 사람(허용 예외·차단·직접 바꾼 사람)은 덮지 않는다', /var cur = S\.staged\[r\.phone8\] \? S\.staged\[r\.phone8\]\.mode : \(\(it\.gate && it\.gate\.mode\) \|\| r\.gateMode \|\| ''\);\s*if \(cur\) \{ kept\+\+; return; \}/.test(load));
ok('_srcLoad 실패는 문장으로 말한다(_rgFail) · busy 해제(무한 로딩 없음)', /_rgFail\('참여자를 불러오지 못했습니다'/.test(load) && /o\.busy = false;\s*render\(\);/.test(js.slice(js.indexOf('async function _srcLoad'))));
const tog = fnBody(js, /async function _srcToggle\s*\(\)\s*\{/);
ok('_srcToggle 실패도 문장 · busy 해제', /_rgFail\('공고 목록을 불러오지 못했습니다'/.test(tog) && /src\.busy = false/.test(tog));
ok('공개 함수 3개가 window.ReviewerGate 에 있다', /_srcToggle: _srcToggle, _srcPick: _srcPick, _srcLoad: _srcLoad/.test(js));
ok('공고 제목은 이스케이프해서 넣는다(외부 문자열 XSS 규율)', /_esc\(c\.title \|\| c\.id\)/.test(js) && /_srcPick\(' \+ i \+ '\)/.test(js) && /_esc\(o\.sel \? o\.selTitle : o\.q\)/.test(js));   // 결정 519: 공고 id 를 화면에 싣지 않고 순번만 넘긴다(검사 의미 강화)
ok('열 때마다 불러오기 상태를 초기화한다', /S\.src = _newSrc\(\);[\s\S]{0,160}?document\.getElementById\('rgTitle'\)/.test(js)
  && /function _newSrc\(\) \{\s*return \{ open: false, list: null, sel: '', selTitle: '', msg: '', busy: false,\s*q: '', found: null/.test(js));

ok('창을 열 때마다 세션 번호가 바뀌고(S.seq++), 늦게 온 옛 응답은 버린다 — 불러오기·공고 목록·검색 세 곳', /S\.campId = campId; S\.seq\+\+;/.test(js)
  && (load.match(/seq !== S\.seq\) return/g) || []).length === 2 && (tog.match(/seq !== S\.seq\) return/g) || []).length === 2
  && /var seq = S\.seq;\s*try \{\s*var j = await _get\(EP \+ encodeURIComponent\(S\.campId\) \+ '\/reviewer-gate\/search/.test(js));
ok('저장 한도(MAX_APPLY=200): 불러오기가 합계를 넘기지 않고 · [선택 적용]은 넘으면 저장하지 않고 변경을 남긴다',
  /var MAX_APPLY = 200;/.test(js) && /_stagedCount\(\) >= MAX_APPLY\) \{ over\+\+; return; \}/.test(load)
  && /changes\.length > MAX_APPLY\) \{[^}]*_rgErr\([^}]*return;\s*\}/.test(fnBody(js, /async function _apply\s*\(\)\s*\{/)));
ok('서버 저장 경로는 한도 밖을 조용히 자르지 않고 400 으로 거절한다', /reqChanges\.length > MAX_CHANGES\) \{\s*return res\.status\(400\)\.json\(\{ ok: false, error:/.test(routes));

console.log('\n[D] 버전 표지');
ok('workdesk.html 이 새 모듈을 ?v= 로 불러온다', /js\/campaign-reviewer-gate\.js\?v=(20261216-gate(import|name)|20261222-gatesearch)/.test(read('../frontend/workdesk.html')));

console.log(`\nreviewerGateImportGuard: ${passed}개 통과`);
