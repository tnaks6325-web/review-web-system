#!/usr/bin/env node
/**
 * 회귀가드 — 블로그체험단 승인 큐 등급 기록 · 최소 등급 · 링크/안내문 복사 (직원 화면 · 결정 508)
 * 실행: node tests/blogGradeFront.test.js
 *
 *  §1 승인 큐 렌더(vm 실행) — 아이디 · 블덱스/슈퍼멤버스 링크 · 기록 표시 · 미달 표시와 [등급 미달로 반려] · 미확인은 막지 않음
 *  §2 클릭 동작(vm 실행) — 새 창 주소(noopener) · 슈퍼멤버스는 아이디 복사 · 미달 승인 확인창 · 미달 반려 자동 사유 · 등급 저장
 *  §3 신청 링크 · 모집 안내문(vm 실행)
 *  §4 배선 — 공고 모달 칸(살아 있는 마크업) · 저장 payload · 카드 [⋯] · 참여 관리 머리 · 자산 ?v=
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FRONT = path.join(__dirname, '..', '..', 'frontend');
const readF = (p) => fs.readFileSync(path.join(FRONT, p), 'utf8');
const IR = readF('js/index-recruit.js');
const MODAL = readF('js/recruit-modal.js');
const CARDS = readF('js/campaign-cards.js');
const WD = readF('workdesk.html');

let passed = 0;
function ok(name, cond, extra) { assert(cond, name + (extra ? ' — ' + extra : '')); passed++; console.log('  ✓ ' + name); }

/* 새 코드 구역 = 「결정 508」 시작 표지 ~ 옵션별 현황표 앞(승인 큐 기존 구역 포함) */
const START = IR.indexOf('/* ═══ 📋 결정 508');
const END = IR.indexOf('/** 🧩 관제 옵션별 현황표(061 3단계)');
ok('코드 구역 표지가 있다(결정 508 시작 ~ 옵션별 현황표 앞)', START > 0 && END > START);
const REGION = IR.slice(START, END);
const QUEUE_FROM = REGION.indexOf('/* ═══ 📝 127 블로그 승인제');
ok('승인 큐 기존 구역(127)이 그 안에 그대로 있다', QUEUE_FROM > 0);

function makeWorld(over) {
  const w = { calls: [], toasts: [], opened: [], copied: [], confirms: [], confirmAnswer: true, els: {}, fetches: [], fetchReply: { ok: true, status: 200, body: { ok: true } } };
  const sb = Object.assign({
    console,
    location: { origin: 'https://rw.example', pathname: '/workdesk' },
    window: { open: (url, target, feat) => { w.opened.push({ url, target, feat }); return null; }, _recruitCardRows: {}, _recruitCardTitles: {} },
    document: { getElementById: (id) => w.els[id] || null },
    confirm: (m) => { w.confirms.push(String(m)); return w.confirmAnswer; },
    showToast: (m, t) => { w.toasts.push({ m: String(m), t }); },
    _getAuthHeaders: () => ({ Authorization: 'Bearer t' }),
    _campApi: (p) => 'https://api.example/api/trackb/campaigns' + p,
    _irFail: (p, e) => p + ' — ' + (e && e.message || e),
    _loadCampControl: async (id) => { w.calls.push(['reload', id]); },
    loadRecruitList: () => { w.calls.push(['loadRecruitList']); },
    API_BASE_URL: '',
    navigator: { clipboard: { writeText: async (t) => { w.copied.push(t); } } },
    fetch: async (url, opt) => {
      w.fetches.push({ url, method: opt && opt.method, body: opt && opt.body ? JSON.parse(opt.body) : null });
      const rep = typeof w.fetchReply === 'function' ? w.fetchReply(url, opt) : w.fetchReply;
      return { ok: rep.ok, status: rep.status, json: async () => rep.body };
    },
    setTimeout, Promise, JSON, Math, Number, String, Date, Array, Object, encodeURIComponent, decodeURIComponent, RegExp, isNaN,
  }, over || {});
  sb.window.isSecureContext = true;
  vm.createContext(sb);
  vm.runInContext(REGION, sb);
  w.sb = sb;
  w.run = (code) => vm.runInContext(code, sb);
  return w;
}
const J = (x) => JSON.parse(JSON.stringify(x));

const ROWS = [
  { id: 11, status: 'blog_pending', applicant_name: '김블로', phone8: '11112222', applied_at: '2026-12-18T01:00:00Z', blog_url: 'https://blog.naver.com/Hong_Gil/1', blog_id: 'hong_gil', blog_grade: '준최3', blog_grade_checked_at: '2026-12-17T08:30:00Z', blog_grade_checked_by: '이만수' },
  { id: 12, status: 'blog_pending', applicant_name: '이등급', phone8: '33334444', applied_at: '2026-12-18T02:00:00Z', blog_url: 'https://blog.naver.com/high_one', blog_id: 'high_one', blog_grade: '최적1', blog_grade_checked_at: '2026-12-17T08:30:00Z', blog_grade_checked_by: '이만수' },
  { id: 13, status: 'blog_pending', applicant_name: '박미확', phone8: '55556666', applied_at: '2026-12-18T03:00:00Z', blog_url: 'https://blog.naver.com/unknown1', blog_id: 'unknown1', blog_grade: '', blog_grade_checked_at: null, blog_grade_checked_by: '' },
  { id: 14, status: 'blog_pending', applicant_name: '최단축', phone8: '77778888', applied_at: '2026-12-18T04:00:00Z', blog_url: 'https://naver.me/AbCd', blog_id: null, blog_grade: '', blog_grade_checked_at: null, blog_grade_checked_by: '' },
  { id: 15, status: 'applied', applicant_name: '이미승인', phone8: '99990000', applied_at: '2026-12-18T00:00:00Z', blog_url: 'https://blog.naver.com/done1', blog_id: 'done1', blog_grade: '', blog_grade_checked_at: null, blog_grade_checked_by: '' },
];
const clone = (x) => JSON.parse(JSON.stringify(x));

(async () => {
console.log('\n§1 승인 큐 렌더');
{
  const w = makeWorld();
  const html = w.run('_campBlogQueue(' + JSON.stringify(clone(ROWS)) + ', "camp1", "준최4")');
  ok('승인 대기(blog_pending) 4건만 줄이 된다(이미 승인된 줄은 제외)', (html.match(/id="bqRow_\d+"/g) || []).length === 4);
  const rowHtml = (name) => { const a = html.indexOf(name); const s = html.lastIndexOf('<div id="bqRow_', a); const e = html.indexOf('<div id="bqRow_', a); return html.slice(s, e < 0 ? undefined : e); };
  const low = rowHtml('김블로'), high = rowHtml('이등급'), unk = rowHtml('박미확'), noid = rowHtml('최단축');
  ok('블로그 아이디가 줄에 보인다', /hong_gil/.test(low) && /high_one/.test(high));
  ok('버튼: [블덱스에서 보기] · [슈퍼멤버스 순위] · [등급 저장]', /블덱스에서 보기/.test(low) && /슈퍼멤버스 순위/.test(low) && /등급 저장/.test(low));
  ok('등급 선택 칸이 있다(15단계 모두 + 안내 선택지)', (low.match(/<option /g) || []).length === 16 && /value="최적4\+"/.test(low) && /value="준최1"/.test(low));
  ok('기록된 등급이 선택돼 있고, 기록 등급·날짜·기록한 사람이 보인다', /<option value="준최3" selected>/.test(low) && /준최3/.test(low) && /이만수/.test(low) && /12\/17|12\. 17|12월 17일/.test(low));
  ok('★ 최소 등급(준최4)보다 낮은 기록(준최3) = 미달 표시 + [등급 미달로 반려] 버튼', /등급 미달/.test(low) && /campBlogRejectLow\(\d+\)/.test(low));
  ok('기준 이상(최적1)은 미달 표시도 미달 반려 버튼도 없다', !/등급 미달/.test(high) && !/campBlogRejectLow/.test(high));
  ok('★ 기록이 없으면 「등급 미확인」으로 보이고 미달 버튼은 없다(막지 않는다)', /등급 미확인/.test(unk) && !/campBlogRejectLow/.test(unk) && !/등급 미달/.test(unk) && /campBlogApprove\(\d+\)/.test(unk));
  ok('아이디를 못 읽은 줄: 저장칸 없이 안내 + 블덱스 조회창 링크는 남는다', /아이디를 읽지 못/.test(noid) && !/campBlogGradeSave/.test(noid) && /블덱스에서 보기/.test(noid) && /campBlogApprove/.test(noid));
  ok('줄마다 승인·반려 버튼은 종전 그대로', /campBlogApprove\(\d+\)/.test(low) && /campBlogRejectOpen\(\d+\)/.test(low));
  ok('블덱스 「자체 지수」 안내 한 줄', /자체 지수/.test(html) && /네이버 공식/.test(html));
  ok('상단에 이번 공고의 최소 등급이 보인다', /최소 등급[^<]{0,10}준최4/.test(html));
  const none = makeWorld().run('_campBlogQueue(' + JSON.stringify(clone(ROWS)) + ', "camp1", "")');
  ok('★ 최소 등급이 없으면(\'\') 낮은 기록이어도 미달 표시·미달 반려 버튼이 없다', !/등급 미달/.test(none) && !/campBlogRejectLow/.test(none));
  ok('최소 등급 인자를 안 줘도 같다(옛 호출부 호환)', !/campBlogRejectLow/.test(makeWorld().run('_campBlogQueue(' + JSON.stringify(clone(ROWS)) + ', "camp1")')));
  const hostile = [{ id: 21, status: 'blog_pending', applicant_name: '<img src=x onerror=alert(1)>', phone8: '1', applied_at: '2026-12-18T01:00:00Z', blog_url: 'https://blog.naver.com/x', blog_id: 'ab"><script>', blog_grade: '준최1', blog_grade_checked_at: '2026-12-17T08:30:00Z', blog_grade_checked_by: '<b>x</b>' }];
  const hh = makeWorld().run('_campBlogQueue(' + JSON.stringify(hostile) + ', "camp1", "준최4")');
  ok('★ 이름·아이디·기록자는 이스케이프되고 onclick 에는 인덱스만 들어간다', !/<img src=x/.test(hh) && !/<script>/.test(hh) && !/<b>x<\/b>/.test(hh) && !/onclick="[^"]*ab"/.test(hh));
  ok('빈 큐는 빈 문자열', makeWorld().run('_campBlogQueue([], "camp1", "준최4")') === '');
}

console.log('\n§2 클릭 동작');
{
  // ★ 결정 509 — 승인에는 구매 날짜가 필요하다(이 가드의 승인 클릭은 모두 날짜를 정한 상태에서 시작 — 미달 허용·미확인 허용 의미는 그대로)
  const DAY2 = new Date(Date.now() + 9 * 3600 * 1000 + 2 * 86400000).toISOString().slice(0, 10);
  const mk = (min) => { const w = makeWorld(); w.run('_campBlogQueue(' + JSON.stringify(clone(ROWS)) + ', "camp1", ' + JSON.stringify(min) + ')'); for (let k = 0; k < 4; k++) w.els['bqDate_' + k] = { value: DAY2, textContent: '', style: { display: '' } }; return w; };
  // 큐 정렬: 오래 기다린 순 → 인덱스 0=김블로(01:00) 1=이등급 2=박미확 3=최단축
  let w = mk('준최4');
  w.run('campBlogdexOpen(0)');
  eq(w.opened[0], { url: 'https://blogdex.space/blog/hong_gil', target: '_blank', feat: 'noopener' }, '[블덱스에서 보기] = 아이디 상세 주소 · 새 창 · noopener');
  w.opened.length = 0; w.run('campBlogdexOpen(3)');
  eq(w.opened[0].url, 'https://blogdex.space/lookup', '아이디 없으면 블덱스 조회 첫 화면(lookup)');
  ok('새 창은 noopener 로만 연다', w.opened.every(o => o.feat === 'noopener'));
  w.opened.length = 0; w.copied.length = 0;
  w.run('campSuperMembersOpen(0)');
  await settle();
  eq(w.opened[0], { url: 'https://www.supermembers.co.kr/rank', target: '_blank', feat: 'noopener' }, '[슈퍼멤버스 순위] = 순위 첫 화면 새 창');
  ok('슈퍼멤버스는 주소로 바로 열 수 없어 아이디를 클립보드에 복사한다', w.copied[0] === 'hong_gil');
  ok('복사했다고 알려 준다(붙여넣을 곳 안내)', w.toasts.some(t => /hong_gil/.test(t.m) && /붙여/.test(t.m)));
  w.opened.length = 0; w.copied.length = 0;
  w.run('campSuperMembersOpen(3)');
  ok('아이디가 없으면 열기만 하고 복사하지 않는다', w.opened.length === 1 && w.copied.length === 0);

  // 미달 승인 — 확인창 후 허용
  w = mk('준최4'); w.confirmAnswer = true; w.fetchReply = { ok: true, status: 200, body: { ok: true } };
  w.run('campBlogApprove(0)'); await settle();
  ok('★ 미달 승인: 「최소 등급(준최4)에 못 미칩니다. 그래도 승인할까요?」 확인창', w.confirms.length === 1 && /최소 등급\(준최4\)에 못 미칩니다\. 그래도 승인할까요\?/.test(w.confirms[0]) && /김블로/.test(w.confirms[0]) && /준최3/.test(w.confirms[0]));
  ok('확인하면 그대로 승인 API 호출(막지 않는다)', w.fetches.length === 1 && /\/camp1\/blog-approve$/.test(w.fetches[0].url) && w.fetches[0].body.applicationId === 11);
  w = mk('준최4'); w.confirmAnswer = false;
  w.run('campBlogApprove(0)'); await settle();
  ok('확인창에서 취소하면 호출 0', w.fetches.length === 0);
  w = mk('준최4');
  w.run('campBlogApprove(1)'); await settle();
  ok('기준 이상 승인 = 종전 확인창(미달 문구 없음)', w.confirms.length === 1 && !/못 미칩니다/.test(w.confirms[0]) && /구매 날짜/.test(w.confirms[0]) && w.fetches.length === 1);  // 결정 509 — 시간 문구(24시간)만 날짜 문구로 바뀜
  w = mk('준최4');
  w.run('campBlogApprove(2)'); await settle();
  ok('★ 등급 미확인 승인 = 종전 확인창 · 호출됨(막지 않는다)', w.confirms.length === 1 && !/못 미칩니다/.test(w.confirms[0]) && w.fetches.length === 1);
  w = mk('');
  w.run('campBlogApprove(0)'); await settle();
  ok('최소 등급이 없으면 낮은 기록이어도 종전 확인창', !/못 미칩니다/.test(w.confirms[0]) && w.fetches.length === 1);

  // 미달 반려
  w = mk('준최4'); w.confirmAnswer = true;
  w.run('campBlogRejectLow(0)'); await settle();
  ok('★ [등급 미달로 반려]: 확인창 1회', w.confirms.length === 1 && /김블로/.test(w.confirms[0]));
  const rj = w.fetches[0];
  ok('기존 반려 API 재사용(blog-reject · 신청 번호)', rj && /\/camp1\/blog-reject$/.test(rj.url) && rj.method === 'POST' && rj.body.applicationId === 11);
  const REASON = '블로그 등급이 이번 체험단 기준(최소 준최4)에 미치지 못해 이번에는 함께하기 어렵습니다. 다음 체험단에 다시 신청해 주세요.';
  ok('자동 반려 사유 문구 그대로', rj.body.reason === REASON, rj && rj.body.reason);
  ok('확인창에도 같은 사유가 보인다(보내기 전에 읽을 수 있다)', w.confirms[0].includes(REASON));
  ok('반려 뒤 목록을 다시 읽는다', w.calls.some(c => c[0] === 'reload'));
  w = mk('준최4'); w.confirmAnswer = false;
  w.run('campBlogRejectLow(0)'); await settle();
  ok('확인창 취소 → 호출 0', w.fetches.length === 0);
  w = mk('준최4'); w.run('campBlogRejectLow(1)'); await settle();
  ok('★ 미달이 아닌 줄에는 미달 반려가 동작하지 않는다(서버에 가지 않는다)', w.fetches.length === 0 && w.confirms.length === 0);
  w = mk('준최4'); w.run('campBlogRejectLow(2)'); await settle();
  ok('등급 미확인 줄도 미달 반려 불가(호출 0)', w.fetches.length === 0);

  // 등급 저장
  w = mk('준최4');
  w.els.bqGrade_0 = { value: '' }; w.els.bqRow_0 = { outerHTML: '' }; w.els.bqRow_1 = { outerHTML: '' };
  w.run('campBlogGradeSave(0)'); await settle();
  ok('등급을 안 골랐으면 호출 0 + 안내', w.fetches.length === 0 && w.toasts.some(t => /등급을 선택/.test(t.m)));
  w.els.bqGrade_0.value = '준최5';
  w.fetchReply = { ok: true, status: 200, body: { ok: true, blog_id: 'hong_gil', grade: '준최5', checked_at: '2026-12-18T05:03:00Z', checked_by: '이만수' } };
  w.run('campBlogGradeSave(0)'); await settle();
  const gs = w.fetches[w.fetches.length - 1];
  ok('저장 호출: POST …/camp1/blog-grade {applicationId, grade} — 아이디는 보내지 않는다(서버가 신청에서 읽는다)',
    /\/camp1\/blog-grade$/.test(gs.url) && gs.method === 'POST' && gs.body.applicationId === 11 && gs.body.grade === '준최5' && Object.keys(gs.body).sort().join() === 'applicationId,grade');
  ok('저장 성공 → 그 줄이 새 기록(준최5 · 미달 아님)으로 제자리 갱신(창 전체를 다시 읽지 않는다)',
    /준최5/.test(w.els.bqRow_0.outerHTML) && !/등급 미달/.test(w.els.bqRow_0.outerHTML) && !w.calls.some(c => c[0] === 'reload'));
  w = mk('준최4'); w.els.bqGrade_2 = { value: '준최2' }; w.els.bqRow_2 = { outerHTML: '' };
  w.fetchReply = { ok: true, status: 200, body: { ok: true, blog_id: 'unknown1', grade: '준최2', checked_at: '2026-12-18T05:03:00Z', checked_by: '이만수' } };
  w.run('campBlogGradeSave(2)'); await settle();
  ok('미확인이던 줄에 낮은 등급을 저장하면 바로 미달 표시 + 미달 반려 버튼', /등급 미달/.test(w.els.bqRow_2.outerHTML) && /campBlogRejectLow\(2\)/.test(w.els.bqRow_2.outerHTML));
  w = mk('준최4'); w.els.bqGrade_0 = { value: '준최5' }; w.fetchReply = { ok: false, status: 400, body: { ok: false, error: '등급 값이 올바르지 않습니다.' } };
  w.run('campBlogGradeSave(0)'); await settle();
  ok('저장 실패는 이유와 함께 알려 준다(조용히 삼키지 않는다)', w.toasts.some(t => t.t === 'error' && /등급 값이 올바르지/.test(t.m)));
  w = mk('준최4'); w.els.bqGrade_3 = { value: '준최5' };
  w.run('campBlogGradeSave(3)'); await settle();
  ok('아이디 없는 줄은 저장 호출 0', w.fetches.length === 0);
}

console.log('\n§3 신청 링크 · 모집 안내문');
{
  const w = makeWorld();
  eq(w.run('_campApplyLink("camp_1")'), 'https://rw.example/campaign.html?id=camp_1', '신청 링크 = origin + /campaign.html?id=<id>(리뷰어가 쓰는 공고 주소 형식)');
  eq(w.run('_campApplyLink("a b&c")'), 'https://rw.example/campaign.html?id=a%20b%26c', '아이디는 주소 안전하게 인코딩');
  w.run('campCopyApplyLink("camp_1")'); await settle();
  ok('[신청 링크 복사] = 클립보드에 그 주소 + 알림', w.copied[0] === 'https://rw.example/campaign.html?id=camp_1' && w.toasts.some(t => /신청 링크/.test(t.m)));

  const C = { id: 'camp_1', title: '비누 체험단 블로그', review_fee: 30000, recruit_total: 10, min_blog_grade: '준최4', work_kind: 'blog' };
  const txt = w.run('_campRecruitNoticeText(' + JSON.stringify(C) + ', "https://rw.example/campaign.html?id=camp_1")');
  const WANT = [
    '비누 체험단 블로그', '',
    '제공: 상품값 환급 + 원고료 30,000원',
    '모집 인원: 10명', '',
    '진행 순서',
    '1. 아래 링크에서 블로그 주소로 신청합니다.',
    '2. 선정되면 안내를 드립니다.',
    '3. 정해진 날에 제품을 구매합니다.',
    '4. 구매평과 블로그 포스팅을 올립니다.',
    '5. 상품값과 원고료를 입금해 드립니다.', '',
    '선정 기준: 블로그 등급 준최4 이상 (블덱스 기준)', '',
    '신청 링크',
    'https://rw.example/campaign.html?id=camp_1',
  ].join('\n');
  eq(txt, WANT, '안내문 전문(예시 값)');
  const noFee = w.run('_campRecruitNoticeText(' + JSON.stringify(Object.assign({}, C, { review_fee: 0 })) + ', "U")');
  ok('★ 원고료 0이면 「상품값 환급」만(원고료 줄·입금 문장에서도 뺀다)', /제공: 상품값 환급\n/.test(noFee) && !/원고료/.test(noFee) && /5\. 상품값을 입금해 드립니다\./.test(noFee));
  const noTotal = w.run('_campRecruitNoticeText(' + JSON.stringify(Object.assign({}, C, { recruit_total: 0 })) + ', "U")');
  ok('모집 인원이 0/없음(무제한)이면 그 줄을 뺀다(지어내지 않는다)', !/모집 인원/.test(noTotal));
  const noMin = w.run('_campRecruitNoticeText(' + JSON.stringify(Object.assign({}, C, { min_blog_grade: '' })) + ', "U")');
  ok('최소 등급이 없으면 선정 기준 줄을 뺀다', !/선정 기준/.test(noMin) && !/\n\n\n/.test(noMin));
  const sparse = w.run('_campRecruitNoticeText({ id: "x", title: "" , work_kind: "blog" }, "U")');
  ok('값이 거의 없어도 던지지 않고 진행 순서·링크는 나온다', /진행 순서/.test(sparse) && /신청 링크\nU$/.test(sparse));
  ok('★ 이모지·기호 장식이 없다', ![txt, noFee, noTotal, noMin].some(t => /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B50}\u{FE0F}]/u.test(t)));

  // 안내문 복사 — 목록 캐시 값 사용, 블로그가 아니면 복사 안 함
  const w2 = makeWorld(); w2.sb.window._recruitCardRows.camp_1 = C;
  w2.run('campCopyRecruitNotice("camp_1")'); await settle();
  eq(w2.copied[0], WANT, '[모집 안내문 복사] = 위 전문이 클립보드로');
  ok('복사했다고 알려 준다', w2.toasts.some(t => /모집 안내문/.test(t.m)));
  const w3 = makeWorld(); w3.sb.window._recruitCardRows.camp_2 = Object.assign({}, C, { id: 'camp_2', work_kind: '' });
  w3.run('campCopyRecruitNotice("camp_2")'); await settle();
  ok('블로그 공고가 아니면 복사하지 않고 이유를 알린다', w3.copied.length === 0 && w3.toasts.some(t => /블로그체험단 공고/.test(t.m)));
  const w4 = makeWorld(); w4.fetchReply = { ok: true, status: 200, body: { ok: true, data: Object.assign({}, C, { id: 'camp_3' }) } };
  w4.run('campCopyRecruitNotice("camp_3")'); await settle();
  ok('목록 캐시가 없으면 공고 상세를 읽어 만든다(관리자 상세 경로)', w4.fetches.length === 1 && /\/camp_3$/.test(w4.fetches[0].url) && /^비누 체험단 블로그/.test(w4.copied[0] || ''));
  const w5 = makeWorld(); w5.fetchReply = { ok: false, status: 500, body: { error: 'x' } };
  w5.run('campCopyRecruitNotice("camp_9")'); await settle();
  ok('상세를 못 읽으면 복사하지 않고 실패를 알린다(빈 안내문을 복사하지 않는다)', w5.copied.length === 0 && w5.toasts.some(t => t.t === 'error'));
  const w6 = makeWorld(); w6.sb.navigator = { clipboard: { writeText: async () => { throw new Error('denied'); } } }; w6.sb.window.isSecureContext = true;
  w6.run('campCopyApplyLink("camp_1")'); await settle();
  ok('복사 도구가 막혀도 주소를 화면에 보여 준다(직접 복사할 수 있게)', w6.toasts.some(t => t.t === 'error' && /campaign\.html\?id=camp_1/.test(t.m)));
}

console.log('\n§4 배선');
{
  // 모달 칸 — 살아 있는 마크업(보관 조각 template 밖) 에 있다
  const tplRanges = []; { const re = /<template\b[\s\S]*?<\/template>/g; let m; while ((m = re.exec(MODAL))) tplRanges.push([m.index, m.index + m[0].length]); }
  const inTpl = (i) => tplRanges.some(([a, b]) => i >= a && i < b);
  const at = MODAL.indexOf('id="rf_min_blog_grade"');
  ok('모달에 최소 블로그 등급 선택 칸이 있다', at > 0 && /<select id="rf_min_blog_grade"/.test(MODAL));
  ok('★ 그 칸은 살아 있는 마크업에 있다(보관 조각 template 안이 아니다 — 결정 047 사고)', at > 0 && !inTpl(at) && tplRanges.length > 0);
  ok('행 이름표 rf_min_blog_grade_row 도 살아 있고 처음엔 숨김(블로그일 때만 보인다)', /id="rf_min_blog_grade_row"[^>]*style="display:none"/.test(MODAL) && !inTpl(MODAL.indexOf('id="rf_min_blog_grade_row"')));
  ok('칸 이름: 「최소 블로그 등급(블덱스 기준)」 + 기준 없음 선택지', /최소 블로그 등급\(블덱스 기준\)/.test(MODAL) && /<option value="">기준 없음<\/option>/.test(MODAL));
  ok('★ 15단계 목록 사본을 마크업에 또 두지 않는다(옵션은 BLOG_GRADES 한 곳에서 채운다)', !/<option value="준최4"/.test(MODAL));
  const wk = IR.slice(IR.indexOf('function _rfApplyWorkKindUi()'), IR.indexOf('/* ═══ 📅 결정 409'));
  ok('_rfApplyWorkKindUi: 블로그일 때만 행을 보이고 옵션을 채운다', /rf_min_blog_grade_row/.test(wk) && /_rfFillBlogGradeSelect\(\)/.test(wk) && /isBlog/.test(wk.slice(wk.indexOf('rf_min_blog_grade_row') - 200)));
  // 옵션 채우기 vm
  const fill = IR.match(/function _rfFillBlogGradeSelect\(\)[\s\S]*?\n}/);
  ok('_rfFillBlogGradeSelect 가 있다', !!fill);
  const sel = { options: [{ value: '' }], length: 1, innerHTML: '', appended: [], appendChild(o) { this.appended.push(o); this.options.push(o); } };
  const sbF = { BLOG_GRADES: vm.runInNewContext(IR.match(/const BLOG_GRADES = (\[[^\]]*\]);/)[1]), document: { getElementById: (id) => id === 'rf_min_blog_grade' ? sel : null, createElement: () => ({}) } };
  vm.createContext(sbF); vm.runInContext(fill[0] + '; _rfFillBlogGradeSelect(); _rfFillBlogGradeSelect();', sbF);
  ok('옵션 채우기는 한 번만(두 번 불러도 15개 + 기준 없음 1개)', sel.appended.length === 15 && sel.appended[0].value === '일반' && sel.appended[14].value === '최적4+');

  ok('저장 payload: 블로그 공고 + 칸이 있는 화면에서만 min_blog_grade 를 싣는다(미전송 = 서버 유지)',
    /if \(payload\.work_kind === "blog"\) \{[^}]*?const _mgEl = document\.getElementById\("rf_min_blog_grade"\);\s*if \(_mgEl\) payload\.min_blog_grade = _mgEl\.value;/.test(IR));
  ok('수정 모달 프리필: c.min_blog_grade 로 칸을 채운다', /rf_min_blog_grade/.test(IR.slice(IR.indexOf('window._rfBookingSpec ='), IR.indexOf('window._rfBookingSpec =') + 2500)) && /c\.min_blog_grade/.test(IR));
  ok('새 공고 모달 초기화에서 칸을 비운다', /rf_min_blog_grade"\); if \(_mg\) _mg\.value = ""/.test(IR) || /rf_min_blog_grade[^;]{0,80}\.value = ""/.test(IR));
  ok('저장 응답 경고(minBlogGradeWarning · 배포 시차로 칸을 못 받았을 때)를 알린다', /minBlogGradeWarning/.test(IR) && /최소 블로그 등급이 저장되지 않았습니다/.test(IR));

  // 카드 [⋯] · 참여 관리 머리
  ok('카드 [⋯] 메뉴: 신청 링크 복사(참여형) · 모집 안내문 복사(블로그만)',
    /campCopyApplyLink\('\$\{id\}'\)/.test(CARDS) && /campCopyRecruitNotice\('\$\{id\}'\)/.test(CARDS) && /신청 링크 복사/.test(CARDS) && /모집 안내문 복사/.test(CARDS)
    && /const noticeBtn = \(_hasCopy && c\.work_kind === 'blog'\)/.test(CARDS));
  ok('카드 메뉴 항목은 [⋯] 안(_ACT_MORE)에 넣는다 — 주 버튼 3개 규율 유지', /_ACT_MORE\[c\.id\] = \[[^\]]*linkBtn[^\]]*\]/.test(CARDS) && /<button type="button" class="uic ctrl"/.test(CARDS));
  ok('카드 항목은 그 함수가 있는 화면에서만 그린다(typeof 게이트 — 리뷰어 화면에서 깨진 버튼 방지)', /typeof window\.campCopyApplyLink === 'function'/.test(CARDS));
  const oc = IR.slice(IR.indexOf('async function openCampControl('), IR.indexOf('/* 모집공고 로그는 작업보드와 같은'));
  ok('참여 관리 창 머리에 [신청 링크 복사] · [모집 안내문 복사] 버튼', /id="ccLinkBtn"/.test(oc) && /id="ccNoticeBtn"/.test(oc) && /campCopyApplyLink\(campId\)/.test(oc) && /campCopyRecruitNotice\(campId\)/.test(oc));
  ok('안내문 버튼은 블로그 공고일 때만 보인다', /_recruitCardRows/.test(oc) && /work_kind === "blog"/.test(oc));
  ok('목록 렌더가 공고 행을 캐시한다(_recruitCardRows — 안내문 재료)', /\(window\._recruitCardRows = window\._recruitCardRows \|\| \{\}\)\[c\.id\] = c/.test(IR));
  ok('★ 승인 큐 구역에 prompt( 없음(결정 127 규율)', !/prompt\(/.test(REGION));
  ok('★ 외부 사이트를 화면이 자동 호출하지 않는다 — blogdex/supermembers 는 새 창 열기뿐(fetch 대상 아님)', !/fetch\([^)]*(blogdex|supermembers)/i.test(REGION));
  ok('_loadCampControl 이 최소 등급을 큐에 넘긴다', /_campBlogQueue\(rows, campId, j\.minBlogGrade/.test(IR));

  // 자산 ?v=
  ok('workdesk.html: 바뀐 세 자산의 ?v= 가 새 태그(20261218-bloggrade · index-recruit 는 결정 509 의 20261218-purchasedate 가 이어받음)', ['campaign-cards', 'recruit-modal', 'index-recruit'].every(m => new RegExp('js/' + m + '\\.js\\?v=(?:20261218-bloggrade|20261218-purchasedate|20261221-blogfast|20261221-gatehelp|20261222-blogpilot|20261223-photounc|20261228-help|20261230-pubprice|20261223-blogguide|20261228-help|20261230-pubprice)').test(WD)));
}

console.log(`\n✅ blogGradeFront: ${passed}개 통과`);
})().catch(e => { console.error('\n❌ ' + (e && e.stack || e)); process.exit(1); });

function eq(a, b, name) { assert.deepStrictEqual(J(a), J(b), name + ' — ' + JSON.stringify(a)); passed++; console.log('  ✓ ' + name); }
/* 비동기 핸들러가 끝나게 이벤트 루프를 몇 바퀴 비운다 */
async function settle() { for (let i = 0; i < 25; i++) await new Promise(r => setImmediate(r)); }
