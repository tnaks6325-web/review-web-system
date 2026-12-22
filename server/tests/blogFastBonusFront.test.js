/**
 * blogFastBonusFront.test.js — 블로그체험단 2단계(결정 512) 화면 배선 가드
 * 실행: node tests/blogFastBonusFront.test.js
 *
 *  §1 직원 공고 모달 — 구간 입력 행 · 블로그 공고에서만 보임 · 원고료 라벨 · 저장 payload(블로그만·입력 칸 있을 때만) · 틀린 값은 네트워크 전에 막힘
 *  §2 입금관리 — 보류 사유 문구 4종 · 구성 표기(원고료 + 추가금) · 회차 만들기가 화면이 본 추가금(blogBonus)을 보냄 · 작업 단위 리뷰비에는 추가금을 안 섞음
 *  §3 리뷰어 화면(vm 실행) — 받았어요 전/확인/후 세 상태 문구 · 받았어요 전 제출 차단 · 서버 사유로 버튼 복귀(토큰 유지) · 구간 없으면 칸 없음
 *  §4 자산 — 새 스크립트 로드 순서 · ?v= 태그
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FRONT = path.join(__dirname, '..', '..', 'frontend');
const readF = p => fs.readFileSync(path.join(FRONT, p), 'utf8');
const IR = readF('js/index-recruit.js'), MODAL = readF('js/recruit-modal.js'), WD = readF('workdesk.html'), SA = readF('js/search-app.js'), CAMP = readF('campaign.html'), SEARCH = readF('search.html');
let passed = 0;
function ok(name, cond, extra) { assert(cond, name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); passed++; console.log('  ✓ ' + name); }

(async () => {
console.log('\n§1 직원 공고 모달');
ok('모달 마크업: 구간 입력 줄 영역 · 단계 추가 버튼 · 오류 칸 · 기본은 숨김(블로그 공고에서만 보임)',
  /id="rf_blog_fast_bonus_row" style="display:none"/.test(MODAL) && /id="rf_bfb_rows"/.test(MODAL) && /onclick="rfBfbAdd\(\)"/.test(MODAL) && /id="rf_bfb_err" class="rf-bfb-err" role="alert"/.test(MODAL));
ok('★ 리뷰비 칸 이름표에 id 가 있다(블로그 공고에서 「원고료」로 바뀐다 · 기본 문구는 「리뷰비」 그대로)', /id="rf_review_fee_label" for="rf_review_fee">리뷰비</.test(MODAL) && /id="rf_review_fee"/.test(MODAL));
ok('종류 전환: 블로그면 구간 줄 표시 + 라벨 「원고료」 · 아니면 숨김 + 「리뷰비」', /rf_blog_fast_bonus_row[\s\S]{0,200}isBlog \? "" : "none"/.test(IR) && /_fl\.textContent = isBlog \? "원고료" : "리뷰비"/.test(IR));
ok('새 공고를 열 때 지난 공고의 구간이 남지 않는다(rfBfbFill([]))', /rfBfbFill\(\[\]\);\s*\/\/ ★ 결정 512/.test(IR));
ok('수정 열기: 서버가 준 구간표를 채운다', /rfBfbFill\(Array\.isArray\(c\.blog_fast_bonus\) \? c\.blog_fast_bonus : \[\]\)/.test(IR));
ok('★ 저장: 블로그 공고에서만 검증·전송 · 틀린 값은 네트워크 전에 막는다', /rf_work_kind"\)\?\.value === "blog"[\s\S]{0,200}rfBfbRead\(\);\s*if \(!_bfr\.ok\) \{ _rfSaveBlocked\(_bfr\.error\); return; \}/.test(IR));
ok('★ payload: 입력 칸이 있는 화면에서만 blog_fast_bonus 를 싣는다(미전송 = 서버 유지)', /if \(Array\.isArray\(_bfbTiers\)\) payload\.blog_fast_bonus = _bfbTiers;/.test(IR));
ok('★ 저장 확인: 서버가 이 칸을 모르거나 저장값이 보낸 값과 다르면 「저장되지 않았습니다」로 알린다(배포 시차 · 약속과 다른 금액 방지)', /saved\.blogFastBonusWarning \|\| _sentBfb !== _gotBfb[\s\S]{0,160}빠른 포스팅 추가금이 저장되지 않았습니다/.test(IR));
ok('모집 안내문에 구간표가 있으면 한 줄 더(없으면 줄 없음)', /const _bfn = _rfBfbNoticeLine\(c\.blog_fast_bonus\);\s*if \(_bfn\) L\.push\(_bfn\);/.test(IR));
ok('입력 줄 문구(블로거 말): 「받은 다음 날부터 N일 안에 포스팅하면 +N원」', /받은 다음 날부터<\/span>/.test(IR) && /일 안에 포스팅하면 \+<\/span>/.test(IR));

console.log('\n§2 입금관리');
for (const k of ['blog_delivered_missing', 'blog_posted_missing', 'blog_dates_inverted', 'blog_bonus_unknown']) {
  ok(`보류 사유 문구가 있다: ${k}`, new RegExp(`${k}:'[^']+'`).test(WD));
}
ok('★ 서버가 낼 수 있는 블로그 사유 4종 = 화면 문구 4종(빠진 사유 없음)', (() => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/utils/blogFastBonus.js'), 'utf8') + fs.readFileSync(path.join(__dirname, '..', 'src/services/payment.service.js'), 'utf8');
  const names = new Set((src.match(/blog_(?:delivered_missing|posted_missing|dates_inverted|bonus_unknown)/g) || []));
  return names.size === 4 && [...names].every(n => new RegExp(n + ":'").test(WD));
})());
ok('★ 구성 표기: 상품비+원고료(+추가금 칩) — 합친 리뷰비에서 추가금을 빼서 보인다(합계는 변하지 않음)', /\+\$\{_pmNum\(\(it\.reviewFee\|\|0\)-\(it\.feeBonus\|\|0\)\)\}\$\{typeof _pmBonusHtml==='function'\?_pmBonusHtml\(it\):''\}<\/td>/.test(WD));
ok('★ 제품비 업체(split) 표기도 같은 구성', /리뷰비 \$\{_pmNum\(\(it\.reviewFee\|\|0\)-\(it\.feeBonus\|\|0\)\)\}\$\{typeof _pmBonusHtml==='function'\?_pmBonusHtml\(it\):''\}/.test(WD));
ok('★ 회차 만들기: 화면이 본 추가금(blogBonus)을 보낸다 · 추가금이 있는 줄에만', /\.\.\.\(Number\(it\.feeBonus\)>0\?\{blogBonus:Number\(it\.feeBonus\)\}:\{\}\)/.test(WD));
ok('작업 단위 리뷰비 안내(작업 요약)에는 한 줄의 추가금을 섞지 않는다', /fee:\(typeof it\.reviewFee==='number'\?it\.reviewFee-\(Number\(it\.feeBonus\)\|\|0\):null\)/.test(WD));
{
  const m = WD.match(/function _pmBonusHtml\(it\)\{[\s\S]*?\n\}/);
  ok('구성 표기 함수를 찾았다', !!m);
  const sb = { _pmNum: n => Number(n).toLocaleString('ko-KR') }; vm.createContext(sb); vm.runInContext(m[0], sb);
  ok('추가금이 없으면 빈 글자(종전 표기 그대로)', sb._pmBonusHtml({}) === '' && sb._pmBonusHtml({ feeBonus: 0 }) === '');
  const h = sb._pmBonusHtml({ feeBonus: 20000, feeBonusDays: 3 });
  ok('추가금이 있으면 「+20,000 빠른 포스팅 3일」 칩', /^\+20,000<span class="pmauto"[^>]*>빠른 포스팅 3일<\/span>$/.test(h), h);
}

console.log('\n§3 리뷰어 화면(vm)');
{
  const from = SA.indexOf('function _bfbItem(item)'), to = SA.indexOf('function _renderMultiImageSlots(items)');
  ok('받았어요 구역을 찾았다', from > 0 && to > from);
  const toasts = [], posts = [];
  const sb = { window: {}, console, document: { getElementById: () => null }, escHtml: s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])),
    showToast: (m, t) => toasts.push([m, t]), _ofPostJson: async (p, b) => { posts.push([p, b]); return sb._reply; }, _reply: null };
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(FRONT, 'js/blog-fast-bonus.js'), 'utf8'), sb);
  vm.runInContext(SA.slice(from, to), sb);
  const TIERS = [{ withinDays: 3, amount: 20000 }, { withinDays: 5, amount: 10000 }];
  const mk = (bf, over = {}) => ({ workKind: 'blog', isSubmitted: false, sheetId: 'S', tabName: 'T', rowIndex: 7, blogFastBonus: bf, ...over });
  const html = it => vm.runInContext('_bfbBoxHtml', sb)(it);
  const isItem = it => vm.runInContext('_bfbItem', sb)(it);
  ok('구간표가 없으면 칸이 없다(종전 화면)', !isItem(mk(undefined)) && !isItem(mk({ tiers: [] })) && !isItem(mk({ tiers: TIERS }, { workKind: 'review' })) && !isItem(mk({ tiers: TIERS }, { isSubmitted: true })));
  ok('구간표가 있는 미제출 블로그 줄은 칸이 있다', isItem(mk({ tiers: TIERS })));
  const before = html(mk({ tiers: TIERS, today: '2026-12-01' }));
  ok('★ 받기 전: 구간 안내 문장 + [받았어요] 버튼 + 「누르기 전에는 포스팅을 제출할 수 없어요」', before.includes('받은 다음 날부터 3일 안에 포스팅하면 +20,000원, 5일 안이면 +10,000원') && before.includes('id="bfbBtn"') && before.includes('누르기 전에는 포스팅을 제출할 수 없어요'));
  const ask = html(mk({ tiers: TIERS, today: '2026-12-01', confirming: true }));
  ok('★ 누르면 한 번 더 묻는다(고칠 수 없다는 말 + 오늘 날짜) · [네, 받았어요] [아직이에요]', ask.includes('정말 상품을 받으셨나요?') && ask.includes('12월 1일(화)') && ask.includes('나중에 고칠 수 없어요') && ask.includes('id="bfbYes"') && ask.includes('id="bfbNo"'));
  const after = html(mk({ tiers: TIERS, today: '2026-12-02', deliveredYmd: '2026-12-01' }));
  ok('★ 받은 뒤: 받은 날 + 남은 기한 줄(12월 4일(금)까지 올리면 +20,000원) · 버튼 없음', after.includes('12월 1일(화)에 상품을 받았다고 남겼어요') && after.includes('12월 4일(금)까지 올리면 +20,000원') && after.includes('12월 6일(일)까지 올리면 +10,000원') && !after.includes('id="bfbBtn"') && !after.includes('id="bfbYes"'));
  const late = html(mk({ tiers: TIERS, today: '2026-12-20', deliveredYmd: '2026-12-01' }));
  ok('★ 기한이 다 지났으면 정직하게 말한다(원고료는 그대로 받는다)', late.includes('추가금 기한이 지났어요') && late.includes('원고료는 그대로 받아요') && !late.includes('까지 올리면'));
  ok('화면은 서버가 준 오늘(today)만 쓴다(휴대폰 시계 Date 를 판정에 쓰지 않는다)', !/new Date\(|Date\.now/.test(SA.slice(from, to)));
  // 서버 사유로 버튼 복귀: 제출 함수 안에서 blog_delivery_required 를 받으면 박스를 다시 그린다
  ok('★ 서버가 blog_delivery_required 로 돌려보내면 버튼으로 복귀(올린 첨부·로그인 토큰은 건드리지 않는다)', /result\.code === "blog_delivery_required" && typeof _bfbItem === "function" && _bfbItem\(item\)\)[\s\S]{0,260}_bfbRefresh\(item\);/.test(SA) && !/blog_delivery_required[\s\S]{0,300}(sessionStorage\.removeItem|_clearReviewerSession|reviewerToken\s*=\s*null)/.test(SA));
  ok('★ 받았어요 전 제출 버튼은 서버 호출 전에 안내하고 멈춘다', /_bfbItem\(item\) && !item\.blogFastBonus\.deliveredYmd\) \{\s*showToast\("먼저 \[받았어요\]를 눌러 주세요/.test(SA));
  ok('★ 받았어요 요청 본문에 날짜를 싣지 않는다(sheetId·tabName·rowIndex 뿐 — 서버가 시각을 찍는다)', /_ofPostJson\("\/api\/submit\/blog-delivered", \{ sheetId: item\.sheetId, tabName: item\.tabName, rowIndex: item\.rowIndex \}, 20000\)/.test(SA));
  // 누름 동작
  const it1 = mk({ tiers: TIERS, today: '2026-12-01', confirming: true }); sb.window._bfbItemRef = it1; sb._reply = { data: { ok: true, deliveredAt: '2026-12-01T01:00:00.000Z', deliveredYmd: '2026-12-01' }, error: '' };
  await vm.runInContext('_bfbPress', sb)();
  ok('누름 성공: 받은 날이 화면 상태에 들어가고 확인 단계가 닫힌다 + 요청 1건', it1.blogFastBonus.deliveredYmd === '2026-12-01' && it1.blogFastBonus.confirming === false && posts.length === 1 && posts[0][0] === '/api/submit/blog-delivered' && Object.keys(posts[0][1]).sort().join() === 'rowIndex,sheetId,tabName');
  const it2 = mk({ tiers: TIERS, today: '2026-12-01', confirming: true }); sb.window._bfbItemRef = it2; sb._reply = { data: { ok: false, error: '구매양식 제출이 끝난 뒤에 눌러 주세요.' }, error: '' };
  await vm.runInContext('_bfbPress', sb)();
  ok('★ 누름 거절: 받은 날은 남지 않고(deliveredYmd 없음) 확인 단계만 닫힌다', !it2.blogFastBonus.deliveredYmd && it2.blogFastBonus.confirming === false);
}
ok('★ 여러 건 묶음 제출에서 블로그 미제출 건이 끼면 막는다(구매평 캡처 칸은 한 건씩)', /블로그체험단은 구매평 캡처가 있어서 한 건씩 제출해 주세요/.test(SA));
ok('구매평 캡처 칸이 있는 블로그 줄은 칸 화면(_renderCaptureSlots)을 탄다', /S\.captureSlots = \(items\.length === 1 && cs0 && cs0\.length > 1\) \? cs0 : null;/.test(SA));

console.log('\n§4 자산');
ok('search.html: 모듈이 search-app 보다 먼저 로드된다 · 새 ?v=', SEARCH.indexOf('js/blog-fast-bonus.js?v=20261221-blogfast') > 0 && SEARCH.indexOf('js/blog-fast-bonus.js') < SEARCH.indexOf('js/search-app.js') && /search-app\.js\?v=[^"]*-blogfast(?:-blogpilot)?"/.test(SEARCH));
ok('campaign.html: 모듈 로드 + 신청 화면 안내 한 줄(구간표 있을 때만)', /js\/blog-fast-bonus\.js\?v=20261221-blogfast/.test(CAMP) && /isBlogCampaign\(\) && window\.BlogFastBonus/.test(CAMP) && /빠른 포스팅 추가금 — /.test(CAMP));
ok('workdesk.html: 바뀐 두 자산의 ?v= 가 새 태그', /js\/recruit-modal\.js\?v=20261221-blogfast/.test(WD) && /js\/index-recruit\.js\?v=20261221-blogfast/.test(WD));
ok('새 모듈은 외부 리소스·전역 오염 없음(window.BlogFastBonus 하나)', !/https?:\/\//.test(readF('js/blog-fast-bonus.js')) && (readF('js/blog-fast-bonus.js').match(/root\.[A-Za-z]+\s*=/g) || []).length === 1);
console.log(`\n✅ blogFastBonusFront — 통과 ${passed}`);
})().catch(e => { console.error('\n❌', e && e.stack || e); process.exit(1); });
