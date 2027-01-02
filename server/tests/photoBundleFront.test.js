/**
 * photoBundleFront.test.js — 포토사진 분배 화면 쪽 회귀가드 (결정 511)
 * 실행: node tests/photoBundleFront.test.js — 외부 호출 0 (파일 읽기 + vm)
 * 지키는 것: ① 새 화면 조각이 제자리에 연결돼 있다 ② 사진 사용이 꺼진 작업·업체 화면은 종전 표와 같다(칸 0)
 *            ③ 서버가 모르면(옛 서버 404) 공고 설정 세 줄·카드가 숨는다 ④ 금지 디자인(↗·이니셜 아바타) 없음 ⑤ 사진은 헤더 인증 fetch(공개 주소 없음)
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
let pass = 0;
const t = (name, cond) => { assert(cond, name); pass++; console.log('  ✓ ' + name); };
const FE = path.join(__dirname, '..', '..', 'frontend');
const R = p => fs.readFileSync(path.join(FE, p), 'utf8');
const strip = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const WD = R('workdesk.html'), SEARCH = R('search.html'), SAPP = R('js/search-app.js'), RM = R('js/recruit-modal.js'), IR = R('js/index-recruit.js');
const PB = R('js/photo-bundles.js'), PD = R('js/photo-dist-reviewer.js');

console.log('\n▶ 포토사진 분배 화면\n');
console.log('1) 연결');
t('workdesk 가 직원 모듈을 index-recruit 뒤에 불러온다', /js\/index-recruit\.js\?v=[^"]+"><\/script>\s*<script src="js\/photo-bundles\.js\?v=[^"]+"><\/script>/.test(WD));
t('search.html 이 리뷰어 카드 모듈과 자리(#photoDistHost)를 가진다', /js\/photo-dist-reviewer\.js/.test(SEARCH) && /id="photoDistHost"/.test(SEARCH));
t('리뷰 제출 화면 진입(openSubmitMulti)이 카드를 부른다 — 모듈 없으면 무동작(try)', /try \{ if \(window\.PhotoDist && typeof window\.PhotoDist\.load === 'function'\) window\.PhotoDist\.load\(items\); \} catch \(_\) \{\}/.test(SAPP));
t('공고 수정 창 세 줄(ID) + 이름 「업체제공 이미지 첨부기한」(3·5·7 버튼)', ['rf_photo_rows', 'rf_photo_open', 'rf_photo_use', 'rf_photo_wait'].every(id => RM.includes('id="' + id + '"'))
  && RM.includes('업체제공 이미지 첨부기한') && !RM.includes('사진 기다리는 날수') && [3, 5, 7].every(n => RM.includes(`data-photo-wait="${n}"`)) && [0, 1, 2, 4, 6, 8].every(n => !RM.includes(`data-photo-wait="${n}"`)));
t('공고 수정 창: 처음엔 숨김(hidden) — 서버가 알려야 보인다', /<div id="rf_photo_rows" hidden style="display:none">/.test(RM));
t('공고 수정 창 열기·새 공고·저장 훅이 index-recruit 에 있다(모듈 없으면 무동작)', /PhotoBundles\.mountRow\(c, _recruitEditId\)/.test(IR) && /PhotoBundles\.resetRow\(\)/.test(IR) && /PhotoBundles\.saveSettings\(newCampId\)/.test(IR) && (IR.match(/typeof PhotoBundles !== "undefined"/g) || []).length >= 3);
t('★ 설정 저장은 공고 저장이 끝난 뒤 따로(공고 저장 문장·본문은 그대로) — 실패해도 공고 저장은 유지하고 안내만', /saveSettings\(newCampId\)[\s\S]{0,260}_changed\.unshift\("⚠ "/.test(IR));

console.log('2) 종전 동작 보존 / 옛 서버');
t('★ 옛 서버(404)·권한 없음이면 공고 설정 줄을 숨긴다(모르면 안 보임)', /err\.status === 404 \|\| err\.status === 401 \|\| err\.status === 403\)\)\s*\{\s*hideRow\(\)/.test(PB));
t('리뷰어 카드: 서버가 off·오류·옛 서버(404)면 아무것도 그리지 않고 제출 안 막는다', /if \(!r\.ok\) return;/.test(PD) && /catch \(_\) \{ \/\* 읽기 실패 = 카드 없음 · 제출 안 막음 \*\/ \}/.test(PD) && /else \{ h\.innerHTML = ''; lockButtons\(false\); \}/.test(PD));
t('다건 묶음 제출·이미 낸 줄·구매양식 반영 전 줄은 카드를 부르지 않는다', /items && items\.length === 1 \? items\[0\] : null/.test(PD) && /it\.isSubmitted \|\| it\.isOrderPending/.test(PD));
t('기다리는 동안만 제출 버튼을 잠그고, 풀릴 때 우리가 잠근 것만 푼다(data-pdlock)', /setAttribute\('data-pdlock', '1'\)/.test(PD) && /getAttribute\('data-pdlock'\) === '1'/.test(PD));

console.log('3) 작업표 칸(vm — 진짜 함수)');
const grab = name => { const i = WD.indexOf('function ' + name + '('); assert(i > 0, name); let d = 0; for (let k = WD.indexOf('{', i); ; k++) { if (WD[k] === '{') d++; else if (WD[k] === '}') { d--; if (!d) return WD.slice(i, k + 1); } } };
const ctx = { STATE: { role: 'admin' }, esc: s => String(s) };
vm.createContext(ctx);
vm.runInContext(`const _PHOTO_COL='__photo';${grab('_pbText')}${grab('_pbCls')}${grab('_pbCellHtml')}${grab('_pbInsertCol')}${grab('_pbBar')}`, ctx);
const ins = (wd, role = 'admin') => { ctx.STATE.role = role; ctx.cols = [{ key: '리뷰', kind: 'col' }, { key: '메모', kind: 'col' }]; ctx.wd = wd; return vm.runInContext('_pbInsertCol(cols,wd).map(c=>c.key)', ctx); };
t('★ 사진을 안 쓰는 작업(서버가 photoColumn 을 안 줌)은 종전 표와 같다', JSON.stringify(ins({ statusCols: { submit: '리뷰' } })) === JSON.stringify(['리뷰', '메모']));
t('사진을 쓰는 작업은 리뷰 칸 바로 뒤에 한 칸', JSON.stringify(ins({ photoColumn: { key: '__photo' }, statusCols: { submit: '리뷰' } })) === JSON.stringify(['리뷰', '__photo', '메모']));
t('★ 업체(advertiser) 화면에는 칸·칩이 없다', JSON.stringify(ins({ photoColumn: { key: '__photo' }, statusCols: { submit: '리뷰' } }, 'advertiser')) === JSON.stringify(['리뷰', '메모']) && vm.runInContext("_pbBar({photoColumn:{shortage:3,unassigned:1}})", ctx) === '');
const txt = st => { ctx.r = st ? { photoState: st } : {}; return vm.runInContext('_pbText(r)', ctx); };
t('칸 문구: 받음/사용됨/사진 준비 중 N일 남음/텍스트 리뷰로 전환, 상태 없는 줄(글리뷰 등)은 빈칸',
  txt({ state: 'assigned', bundleNo: 2 }) === '묶음 2 · 받음' && txt({ state: 'assigned', bundleNo: 2, reviewed: true }) === '묶음 2 · 사용됨' && txt({ state: 'waiting', daysLeft: 2 }) === '사진 준비 중 · 2일 남음'
  && txt({ state: 'expired' }).startsWith('텍스트 리뷰로 전환') && txt(null) === '');
ctx.STATE.role = 'admin';
t('칩: 0 이면 그리지 않는다 · 있으면 「사진 부족 N명」「텍스트 전환 N명」', vm.runInContext("_pbBar({photoColumn:{shortage:0,unassigned:0}})", ctx) === ''
  && /사진 부족 <b>6<\/b>명/.test(vm.runInContext("_pbBar({photoColumn:{shortage:6,unassigned:1}})", ctx)) && /텍스트 전환 <b>1<\/b>명/.test(vm.runInContext("_pbBar({photoColumn:{shortage:6,unassigned:1}})", ctx)));
t('칸은 읽기 전용 셀(gstatuslock) · 머리글/표시값/가운데 정렬에 연결', /c\.kind==='photo'\)\{[\s\S]{0,400}gstatuslock/.test(WD) && /if\(h===_PHOTO_COL\) return _pbText\(r\);/.test(WD) && /h===_PHOTO_COL \|\|/.test(WD) && /if\(key===_PHOTO_COL\) return/.test(WD));

console.log('4) 사진은 인증 통로로만 · 금지 디자인');
const codeOnly = strip(PB) + strip(PD);
t('★ 공개 사진 주소(/api/drive/image·guide-image·drive.google)를 쓰지 않는다 — 헤더 인증 fetch → blob', !/drive\/image|guide-image|drive\.google|thumbnail\?id/.test(codeOnly) && /headers: hdr\(false\)/.test(PB) && /URL\.createObjectURL/.test(PB) && /_getAuthHeaders/.test(PD) && /URL\.createObjectURL/.test(PD));
t('★ 금지 디자인 없음: ↗ 화살표 · 이니셜 아바타', !/↗/.test(codeOnly + RM.slice(RM.indexOf('rf_photo_rows'), RM.indexOf('rf_photo_rows') + 3000)) && !/avatar|initial/i.test(codeOnly));
t('저장: 공유창(Web Share)이 있으면 공유창, 없으면 내려받기', /navigator\.canShare/.test(PD) && /navigator\.share\(/.test(PD) && /a\.download/.test(PD));
t('올리기: 사진만(형식 거름) · 동시 3장 · 올린 뒤 묶기는 백그라운드(/group)', /image\\\/\/i\.test\(f\.type\)/.test(PB) && /Promise\.all\(\[worker\(\), worker\(\), worker\(\)\]\)/.test(PB) && /call\('POST', '\/group'/.test(PB));

/* ── 결정 525 — 확정 전 N장 · 묶음 버전 ─────────────────────────────────────────── */
console.log('5) 확정 전 N장 · 버전(결정 525)');
const CC = R('js/campaign-cards.js');
ctx.STATE.role = 'admin';
t('★ 작업보드 칩: 사진 사용이 꺼져 있어도(photoPending 만 있고 photoColumn 없음) 「확정 전 N장」이 보인다 · 칸은 안 생긴다', /확정 전 <b>7<\/b>장/.test(vm.runInContext("_pbBar({photoPending:{unconfirmed:7}})", ctx))
  && JSON.stringify(ins({ photoPending: { unconfirmed: 7 }, statusCols: { submit: '리뷰' } })) === JSON.stringify(['리뷰', '메모']));
t('칩: 0 이거나 키가 없으면 그리지 않는다 · 업체 화면에는 없다 · 사진 부족 칩과 함께 그려진다', vm.runInContext("_pbBar({photoPending:{unconfirmed:0}})", ctx) === '' && vm.runInContext("_pbBar({})", ctx) === ''
  && (ctx.STATE.role = 'advertiser', vm.runInContext("_pbBar({photoPending:{unconfirmed:3}})", ctx) === '') && (ctx.STATE.role = 'admin', /확정 전 <b>2<\/b>장/.test(vm.runInContext("_pbBar({photoPending:{unconfirmed:2},photoColumn:{shortage:4}})", ctx)) && /사진 부족 <b>4<\/b>명/.test(vm.runInContext("_pbBar({photoPending:{unconfirmed:2},photoColumn:{shortage:4}})", ctx))));
const ccGrab = (() => { const i = CC.indexOf('function _photoChip('); assert(i > 0, '_photoChip'); let d = 0; for (let k = CC.indexOf('{', i); ; k++) { if (CC[k] === '{') d++; else if (CC[k] === '}') { d--; if (!d) return CC.slice(i, k + 1); } } })();
const cctx = { _esc: s => String(s) }; vm.createContext(cctx); vm.runInContext(ccGrab, cctx);
t('★ 공고 카드: photoUnconfirmed 가 있을 때만 「확정 전 N장」 줄이 생기고 관리자 카드에만 꽂혀 있다', /확정 전 <b>5<\/b>장/.test(vm.runInContext('_photoChip({photoUnconfirmed:5})', cctx)) && vm.runInContext('_photoChip({})', cctx) === '' && vm.runInContext('_photoChip({photoUnconfirmed:0})', cctx) === ''
  && /\$\{_pauseChip\(c\)\}\s*\$\{_photoChip\(c\)\}\s*\$\{gauge\}/.test(CC) && !/_photoChip\(c\)/.test(CC.slice(0, CC.indexOf('function _adminSpec'))
    .replace(/function _photoChip[\s\S]*?\n  \}\n/, '')));
t('★ 새 표시에 금지 디자인 없음(↗ · 이니셜 아바타) — 알림 발송도 없다', !/↗/.test(ccGrab) && !/avatar|initial/i.test(ccGrab) && !/알림톡|sms|solapi/i.test(ccGrab));
t('★ 직원 묶음 창: 고치기(옮기기·지우기·합치기·확정 둘·옵션 지정(결정 573))가 서버가 준 version 을 함께 보낸다 · 없으면 보내지 않는다(옛 서버)', (PB.match(/version: ver\(\)/g) || []).length === 6 && /var ver = function \(\) \{ return W && W\.data && W\.data\.version != null \? W\.data\.version : undefined; \}/.test(PB));
t('★ 409(다른 곳에서 먼저 바뀜)이면 문구 + [새로 불러오기] 단추 · 단추는 다시 읽기만 한다', /errCode === 'version_conflict'/.test(PB) && /data-pba=\\?"reload\\?"[^;]{0,60}새로 불러오기/.test(PB) && /if \(a === 'reload'\) return refresh\(\);/.test(PB));
t('올리기만으로는 사진 사용이 켜지지 않는다는 주석으로 갱신(첫 묶음 확정 때 켜진다)', !/처음 올리면 서버가 자동으로 켠다/.test(PB) && /첫 묶음이 확정되면 서버가 자동으로 켠다/.test(PB));

console.log(`\n✅ photoBundleFront — ${pass} 케이스 통과`);
