#!/usr/bin/env node
/**
 * 회귀가드 — 블로그체험단 승인 때 구매 날짜 · 날짜 변경 · 승인 취소 (직원 화면 + 리뷰어 화면 · vm 실행 · 결정 509)
 * 실행: node tests/blogPurchaseDateFront.test.js
 *
 *  §1 관제 승인 큐: 날짜 입력(prompt 금지 · 인라인) · 그날 이미 N명 · 확인창 문구(날짜 기준) · 응답 purchaseDate 불일치 경고
 *  §2 승인된 줄: 날짜 변경 · 승인 취소(인라인 · 사유 필수) · 보이는 조건 = 서버가 받는 조건
 *  §3 리뷰어 화면(campaign.html): 배정일 전 대기 화면 · 승인 취소 화면 · 모르는 reason 은 토큰 보존(기존)
 *  §4 배선 — 구역 표지 · 자산 ?v= · 옛 24시간 문구 제거
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FRONT = path.join(__dirname, '..', '..', 'frontend');
const readF = (p) => fs.readFileSync(path.join(FRONT, p), 'utf8');
const IR = readF('js/index-recruit.js');
const CAMP = readF('campaign.html');
const WD = readF('workdesk.html');
const SCRIPT = (CAMP.match(/<script>([\s\S]*?)<\/script>/) || [])[1] || '';

let passed = 0;
function ok(name, cond, extra) { assert(cond, name + (extra ? ' — ' + extra : '')); passed++; console.log('  ✓ ' + name); }
const J = (x) => JSON.parse(JSON.stringify(x));
const settle = () => new Promise(r => setTimeout(r, 5));

/* ── 직원 화면 구역 ── */
const START = IR.indexOf('/* ═══ 📋 결정 508');
const END = IR.indexOf('/** 🧩 관제 옵션별 현황표(061 3단계)');
ok('직원 화면: 승인 큐 구역(508 시작 ~ 옵션별 현황표 앞)', START > 0 && END > START);
const REGION = IR.slice(START, END);
ok('직원 화면: 결정 509 구역 표지가 그 안에 있다', REGION.indexOf('/* ═══ 📅 결정 509') > 0);

// 시계 고정: 2026-12-18(금) 낮 12시 KST
const NOW_MS = new Date('2026-12-18T03:00:00Z').getTime();
function makeWorld(over) {
  const w = { toasts: [], confirms: [], confirmAnswer: true, els: {}, fetches: [], reloads: [], fetchReply: { ok: true, status: 200, body: { ok: true } }, prompts: 0 };
  class FakeDate extends Date { constructor(...a) { if (a.length === 0) super(NOW_MS); else super(...a); } static now() { return NOW_MS; } }
  const sb = Object.assign({
    console,
    location: { origin: 'https://rw.example', pathname: '/workdesk' },
    window: { open: () => null, _recruitCardRows: {}, _recruitCardTitles: {} },
    document: { getElementById: (id) => w.els[id] || null },
    confirm: (m) => { w.confirms.push(String(m)); return w.confirmAnswer; },
    prompt: () => { w.prompts++; return null; },
    showToast: (m, t) => { w.toasts.push({ m: String(m), t }); },
    _getAuthHeaders: () => ({ Authorization: 'Bearer t' }),
    _campApi: (p) => 'https://api.example/api/trackb/campaigns' + p,
    _irFail: (p, e) => p + ' — ' + (e && e.message || e),
    _loadCampControl: async (id) => { w.reloads.push(id); },
    loadRecruitList: () => { w.reloads.push('list'); },
    API_BASE_URL: '',
    navigator: { clipboard: { writeText: async () => {} } },
    fetch: async (url, opt) => {
      w.fetches.push({ url, method: opt && opt.method, body: opt && opt.body ? JSON.parse(opt.body) : null });
      const rep = typeof w.fetchReply === 'function' ? w.fetchReply(url, opt) : w.fetchReply;
      return { ok: rep.ok, status: rep.status, json: async () => rep.body };
    },
    setTimeout, Promise, JSON, Math, Number, String, Date: FakeDate, Array, Object, encodeURIComponent, decodeURIComponent, RegExp, isNaN,
  }, over || {});
  sb.window.isSecureContext = true;
  vm.createContext(sb);
  vm.runInContext(REGION, sb);
  w.sb = sb; w.run = (code) => vm.runInContext(code, sb);
  return w;
}
const el = (value) => ({ value: value || '', textContent: '', innerHTML: '', style: { display: 'none' }, disabled: false });

const ROWS = [
  { id: 11, status: 'blog_pending', applicant_name: '김블로', phone8: '11112222', applied_at: '2026-12-18T01:00:00Z', blog_url: 'https://blog.naver.com/Hong_Gil/1', blog_id: 'hong_gil', blog_grade: '준최3', blog_grade_checked_at: '2026-12-17T08:30:00Z', blog_grade_checked_by: '이만수' },
  { id: 12, status: 'blog_pending', applicant_name: '이등급', phone8: '33334444', applied_at: '2026-12-18T02:00:00Z', blog_url: 'https://blog.naver.com/high_one', blog_id: 'high_one', blog_grade: '최적1', blog_grade_checked_at: '2026-12-17T08:30:00Z', blog_grade_checked_by: '이만수' },
  // 승인된 줄 — 그날(12/20) 이미 배정된 사람들: 유효 홀드 2 + 제출 확정 1 + 취소 1 + 기한 지난 1 + 다른 날 1
  { id: 21, status: 'applied', decided_at: '2026-12-17T05:00:00Z', applicant_name: '배정갑', phone8: '90000001', applied_at: '2026-12-17T01:00:00Z', expires_at: '2026-12-20T14:59:59Z', purchase_date: '2026-12-20', order_submission_id: null },
  { id: 22, status: 'applied', decided_at: '2026-12-17T05:00:00Z', applicant_name: '배정을', phone8: '90000002', applied_at: '2026-12-17T02:00:00Z', expires_at: '2026-12-20T14:59:59Z', purchase_date: '2026-12-20', order_submission_id: null },
  { id: 23, status: 'submitted', decided_at: '2026-12-17T05:00:00Z', applicant_name: '배정병', phone8: '90000003', applied_at: '2026-12-17T03:00:00Z', expires_at: '2026-12-20T14:59:59Z', purchase_date: '2026-12-20', order_submission_id: 'os-1' },
  { id: 24, status: 'cancelled', applicant_name: '취소정', phone8: '90000004', applied_at: '2026-12-17T04:00:00Z', expires_at: '2026-12-20T14:59:59Z', purchase_date: '2026-12-20', order_submission_id: null },
  { id: 25, status: 'applied', decided_at: '2026-12-17T05:00:00Z', applicant_name: '지난무', phone8: '90000005', applied_at: '2026-12-10T04:00:00Z', expires_at: '2026-12-11T14:59:59Z', purchase_date: '2026-12-20', order_submission_id: null },
  { id: 26, status: 'applied', decided_at: '2026-12-17T05:00:00Z', applicant_name: '다른날', phone8: '90000006', applied_at: '2026-12-17T04:00:00Z', expires_at: '2026-12-21T14:59:59Z', purchase_date: '2026-12-21', order_submission_id: null },
];

(async () => {
console.log('\n§1 승인 큐 — 날짜 입력');
{
  const w = makeWorld();
  const html = w.run('_campBlogQueue(' + JSON.stringify(J(ROWS)) + ', "camp1", "준최4")');
  const rowHtml = (name) => { const a = html.indexOf(name); const s = html.lastIndexOf('<div id="bqRow_', a); const e = html.indexOf('<div id="bqRow_', a); return html.slice(s, e < 0 ? undefined : e); };
  const r0 = rowHtml('김블로');
  ok('승인 대기 줄마다 날짜 입력칸(type=date · 오늘~30일 범위)', /<input type="date" id="bqDate_0"[^>]*min="2026-12-18"[^>]*max="2027-01-17"/.test(r0), r0.slice(0, 200));
  ok('날짜 칸 옆에 「그날 이미 N명」 자리가 있다(#bqDateInfo_0)', /id="bqDateInfo_0"/.test(r0));
  ok('날짜 입력은 인라인이다 — prompt 를 쓰지 않는다', !/prompt\(/.test(REGION));
  ok('안내 문구: 날짜 기준(옛 「24시간 안에」 문구가 없다)', /구매 날짜/.test(html) && /밤 12시까지/.test(html) && !/24시간 안에/.test(html));
  ok('날짜 칸이 비어 있으면 입력칸 값도 비어 있다(기본값을 자동으로 넣어 실수로 승인하지 않는다)', !/id="bqDate_0"[^>]*value=/.test(r0));
  ok('여러 줄이어도 날짜 칸 id 가 줄마다 다르다', /id="bqDate_1"/.test(html) && !/id="bqDate_2"/.test(html));
  ok('승인된 줄(applied)은 승인 대기 큐에 들어오지 않는다', (html.match(/id="bqRow_\d+"/g) || []).length === 2);
}

console.log('\n§1b 그날 이미 N명');
{
  const w = makeWorld();
  w.run('_campBlogQueue(' + JSON.stringify(J(ROWS)) + ', "camp1", "준최4")');
  ok('12/20: 유효 홀드 2 + 제출 확정 1 = 3명(취소·기한 지난·다른 날 제외)', w.run('_bpdCountOn(_bqAll, "2026-12-20", ' + NOW_MS + ')') === 3);
  ok('12/21: 1명 · 12/22: 0명', w.run('_bpdCountOn(_bqAll, "2026-12-21", ' + NOW_MS + ')') === 1 && w.run('_bpdCountOn(_bqAll, "2026-12-22", ' + NOW_MS + ')') === 0);
  w.els.bqDate_0 = el('2026-12-20'); w.els.bqDateInfo_0 = el('');
  w.run('campBlogDateInput(0)');
  ok('날짜를 고르면 「그날 이미 3명」이 보인다', /그날 이미 3명/.test(w.els.bqDateInfo_0.textContent) && /12월 20일\(일\)/.test(w.els.bqDateInfo_0.textContent), w.els.bqDateInfo_0.textContent);
  w.els.bqDate_0.value = '2026-12-22'; w.run('campBlogDateInput(0)');
  ok('아무도 없는 날은 「그날은 아직 아무도 없어요」', /그날은 아직 아무도 없어요/.test(w.els.bqDateInfo_0.textContent));
  w.els.bqDate_0.value = '2026-12-01'; w.run('campBlogDateInput(0)');
  ok('지난 날짜를 고르면 그 자리에서 이유가 보인다(서버에 보내지 않고도)', /오늘/.test(w.els.bqDateInfo_0.textContent));
  w.els.bqDate_0.value = ''; w.run('campBlogDateInput(0)');
  ok('비우면 안내도 비운다', w.els.bqDateInfo_0.textContent === '');
}

console.log('\n§1c 승인 클릭');
{
  const mk = (min) => { const w = makeWorld(); w.run('_campBlogQueue(' + JSON.stringify(J(ROWS)) + ', "camp1", ' + JSON.stringify(min) + ')'); w.els.bqDate_0 = el(''); w.els.bqDate_1 = el(''); w.els.bqDateInfo_0 = el(''); w.els.bqDateInfo_1 = el(''); return w; };
  let w = mk('준최4');
  w.run('campBlogApprove(0)'); await settle();
  ok('★ 날짜를 안 정하면 승인되지 않는다 — 「구매 날짜를 정해 주세요」 · 확인창 0 · 호출 0', w.toasts.some(t => /구매 날짜를 정해 주세요/.test(t.m) && t.t === 'warning') && w.confirms.length === 0 && w.fetches.length === 0, JSON.stringify(w.toasts));
  w.els.bqDate_0.value = '2026-12-01'; w.toasts.length = 0;
  w.run('campBlogApprove(0)'); await settle();
  ok('지난 날짜 승인 시도: 안내 + 호출 0', w.toasts.length === 1 && /오늘/.test(w.toasts[0].m) && w.fetches.length === 0 && w.confirms.length === 0);
  w.els.bqDate_0.value = '2027-03-01'; w.toasts.length = 0;
  w.run('campBlogApprove(0)'); await settle();
  ok('30일 넘는 날짜 승인 시도: 안내 + 호출 0', w.toasts.length === 1 && /30일/.test(w.toasts[0].m) && w.fetches.length === 0);

  w = mk('준최4'); w.els.bqDate_0.value = '2026-12-20';
  w.fetchReply = { ok: true, status: 200, body: { ok: true, purchaseDate: '2026-12-20', expiresAt: '2026-12-20T14:59:59.000Z' } };
  w.run('campBlogApprove(0)'); await settle();
  ok('★ 미달 승인: 「최소 등급(준최4)에 못 미칩니다. 그래도 승인할까요?」 + 구매 날짜 · 그날 이미 3명', w.confirms.length === 1 && /최소 등급\(준최4\)에 못 미칩니다\. 그래도 승인할까요\?/.test(w.confirms[0]) && /김블로/.test(w.confirms[0]) && /준최3/.test(w.confirms[0]) && /구매 날짜 12월 20일\(일\)/.test(w.confirms[0]) && /그날 밤 12시까지/.test(w.confirms[0]) && /그날 이미 3명/.test(w.confirms[0]), w.confirms[0]);
  ok('확인하면 승인 호출 — 본문에 purchaseDate', w.fetches.length === 1 && /\/camp1\/blog-approve$/.test(w.fetches[0].url) && w.fetches[0].body.applicationId === 11 && w.fetches[0].body.purchaseDate === '2026-12-20', JSON.stringify(w.fetches));
  ok('성공: 승인 알림(날짜 포함) + 관제·카드 새로고침 · 경고 없음', w.toasts.some(t => /승인했습니다/.test(t.m) && /12월 20일\(일\)/.test(t.m) && t.t === 'success') && !w.toasts.some(t => t.t === 'warning') && w.reloads.includes('camp1') && w.reloads.includes('list'), JSON.stringify(w.toasts));

  w = mk('준최4'); w.els.bqDate_1.value = '2026-12-22'; w.fetchReply = { ok: true, status: 200, body: { ok: true, purchaseDate: '2026-12-22' } };
  w.run('campBlogApprove(1)'); await settle();
  ok('기준 이상 승인 = 미달 문구 없는 확인창 + 날짜 문구 · 그날 0명이면 인원 줄 없음', w.confirms.length === 1 && !/못 미칩니다/.test(w.confirms[0]) && /구매 날짜 12월 22일\(화\)/.test(w.confirms[0]) && !/그날 이미/.test(w.confirms[0]) && w.fetches.length === 1);
  w = mk('준최4'); w.els.bqDate_1.value = '2026-12-22'; w.confirmAnswer = false;
  w.run('campBlogApprove(1)'); await settle();
  ok('확인창에서 취소하면 호출 0', w.fetches.length === 0);

  w = mk('준최4'); w.els.bqDate_1.value = '2026-12-22'; w.fetchReply = { ok: true, status: 200, body: { ok: true } };   // 옛 서버: 날짜를 모르고 24시간 승인 → 응답에 purchaseDate 없음
  w.run('campBlogApprove(1)'); await settle();
  ok('★ 응답에 purchaseDate 가 없으면(옛 서버가 날짜를 무시) 경고 — 24시간 방식으로 승인됐음을 말한다', w.toasts.some(t => t.t === 'warning' && /구매 날짜/.test(t.m) && /24시간/.test(t.m)) && !w.toasts.some(t => /승인했습니다 —/.test(t.m) && t.t === 'success'), JSON.stringify(w.toasts));
  ok('경고여도 화면은 새로고침(실제 상태를 보인다)', w.reloads.includes('camp1'));
  w = mk('준최4'); w.els.bqDate_1.value = '2026-12-22'; w.fetchReply = { ok: true, status: 200, body: { ok: true, purchaseDate: '2026-12-23' } };
  w.run('campBlogApprove(1)'); await settle();
  ok('★ 응답 purchaseDate 가 보낸 날짜와 다르면 경고(다른 날짜로 승인됐다고 알림)', w.toasts.some(t => t.t === 'warning' && /12월 23일\(수\)/.test(t.m) && /12월 22일\(화\)/.test(t.m)), JSON.stringify(w.toasts));
  w = mk('준최4'); w.els.bqDate_1.value = '2026-12-22'; w.fetchReply = { ok: false, status: 409, body: { ok: false, reason: 'capacity_full', error: '정원이 가득 찼어요' } };
  w.run('campBlogApprove(1)'); await settle();
  ok('서버 거절은 그 문구 그대로 오류로(성공 알림 없음)', w.toasts.some(t => t.t === 'error' && /정원이 가득/.test(t.m)) && !w.toasts.some(t => t.t === 'success'));
}

console.log('\n§2 승인된 줄 — 날짜 변경 · 승인 취소');
{
  const w = makeWorld();
  w.run('_campBlogQueue(' + JSON.stringify(J(ROWS)) + ', "camp1", "준최4")');
  const act = (id) => w.run('_bpdRowActions(' + JSON.stringify(J(ROWS.find(r => r.id === id))) + ', ' + NOW_MS + ')');
  const chip = (id) => w.run('_bpdChip(' + JSON.stringify(J(ROWS.find(r => r.id === id))) + ', ' + NOW_MS + ')');
  ok('날짜 있는 미제출 승인 건: [날짜 변경] + [승인 취소]', /campBlogPdOpen\(21\)/.test(act(21)) && /campBlogCancelOpen\(21\)/.test(act(21)) && /날짜 변경/.test(act(21)) && /승인 취소/.test(act(21)));
  ok('제출 확정 건은 둘 다 없다(서버가 거절하는 줄에 버튼을 보이지 않는다)', act(23) === '');
  ok('취소된 건·기한 지난 건도 없다', act(24) === '' && act(25) === '');
  const dateless = { id: 31, status: 'applied', decided_at: '2026-12-17T05:00:00Z', expires_at: '2026-12-19T03:00:00Z', purchase_date: null, order_submission_id: null };
  const a = w.run('_bpdRowActions(' + JSON.stringify(dateless) + ', ' + NOW_MS + ')');
  ok('날짜 없는(24시간) 승인 건: [승인 취소]만(날짜 변경은 서버가 받지 않는다)', /campBlogCancelOpen\(31\)/.test(a) && !/campBlogPdOpen/.test(a));
  const undecided = { id: 51, status: 'applied', expires_at: '2026-12-19T03:00:00Z', purchase_date: null, order_submission_id: null };   // 승인한 적 없는 홀드(리뷰 공고 등 — decided_at 없음)
  ok('승인한 적 없는 홀드(리뷰 공고 등)에는 버튼이 없다(서버가 not_approved 로 거절하는 줄)', w.run('_bpdRowActions(' + JSON.stringify(undecided) + ', ' + NOW_MS + ')') === '');
  const withOrder = Object.assign({}, ROWS[2], { id: 41, order_submission_id: 'os-9' });
  ok('구매양식 접수 흔적이 있는 건은 버튼 없음', w.run('_bpdRowActions(' + JSON.stringify(withOrder) + ', ' + NOW_MS + ')') === '');
  ok('줄 칩: 배정일 전 = 「구매 12/20(일)」 · 날짜 없으면 칩 없음', /12\/20\(일\)/.test(chip(21)) && /구매/.test(chip(21)) && w.run('_bpdChip(' + JSON.stringify(dateless) + ', ' + NOW_MS + ')') === '');
  ok('인라인 상자: 날짜 변경(날짜칸·그날 N명 자리·확정/닫기) · 승인 취소(사유 칸·확정/닫기) — prompt 없음', /id="bpdBox_21"/.test(act(21)) && /id="bpdDate_21"/.test(act(21)) && /id="bpdInfo_21"/.test(act(21)) && /id="bpdCancelBox_21"/.test(act(21)) && /<textarea id="bpdReason_21"/.test(act(21)) && /campBlogDateChange\(21\)/.test(act(21)) && /campBlogApprovalCancel\(21\)/.test(act(21)));
  ok('버튼 onclick 에는 숫자 번호만(이름·주소 보간 없음)', !/onclick="[^"]*[가-힣a-z]+\('/.test(act(21)) && /onclick="campBlogPdOpen\(21\)"/.test(act(21)));

  // 날짜 변경 클릭
  w.els.bpdBox_21 = el(''); w.els.bpdDate_21 = el(''); w.els.bpdInfo_21 = el('');
  w.run('campBlogPdOpen(21)');
  ok('[날짜 변경] 누르면 상자가 열린다(다시 누르면 닫힌다)', w.els.bpdBox_21.style.display === '' && (w.run('campBlogPdOpen(21)'), w.els.bpdBox_21.style.display === 'none'));
  w.run('campBlogDateChange(21)'); await settle();
  ok('날짜 비었으면 호출 0 + 안내', w.fetches.length === 0 && w.toasts.some(t => /날짜/.test(t.m)));
  w.els.bpdDate_21.value = '2026-12-01'; w.toasts.length = 0; w.run('campBlogDateChange(21)'); await settle();
  ok('지난 날짜는 호출 0', w.fetches.length === 0 && w.toasts.length === 1);
  w.els.bpdDate_21.value = '2026-12-22';
  w.fetchReply = { ok: true, status: 200, body: { ok: true, purchaseDate: '2026-12-22', expiresAt: '2026-12-22T14:59:59.000Z' } };
  w.toasts.length = 0; w.run('campBlogDateChange(21)'); await settle();
  ok('★ 날짜 변경 호출: blog-purchase-date · {applicationId, purchaseDate} · 확인창 없음', w.fetches.length === 1 && /\/camp1\/blog-purchase-date$/.test(w.fetches[0].url) && w.fetches[0].body.applicationId === 21 && w.fetches[0].body.purchaseDate === '2026-12-22' && w.confirms.length === 0, JSON.stringify(w.fetches));
  ok('성공 알림(새 날짜) + 새로고침', w.toasts.some(t => t.t === 'success' && /12월 22일\(화\)/.test(t.m)) && w.reloads.includes('camp1'));
  w.fetches.length = 0; w.toasts.length = 0; w.fetchReply = { ok: true, status: 200, body: { ok: true } };   // 옛 서버 — 날짜 응답 없음
  w.run('campBlogDateChange(21)'); await settle();
  ok('날짜 변경 응답에 날짜가 없으면 경고', w.toasts.some(t => t.t === 'warning'));
  w.fetches.length = 0; w.toasts.length = 0; w.fetchReply = { ok: false, status: 409, body: { ok: false, reason: 'form_submitted', error: '이미 구매양식을 냈어요' } };
  w.run('campBlogDateChange(21)'); await settle();
  ok('서버 거절(이미 제출)은 그 문구 그대로', w.toasts.some(t => t.t === 'error' && /이미 구매양식을 냈어요/.test(t.m)));

  // 승인 취소 클릭
  w.els.bpdCancelBox_21 = el(''); w.els.bpdReason_21 = el('');
  w.fetches.length = 0; w.toasts.length = 0;
  w.run('campBlogApprovalCancel(21)'); await settle();
  ok('★ 사유 없으면 호출 0 + 「사유를 입력」', w.fetches.length === 0 && w.toasts.some(t => /사유/.test(t.m)));
  w.els.bpdReason_21.value = '  블로그 주소가 바뀌었어요  ';
  w.fetchReply = { ok: true, status: 200, body: { ok: true } }; w.toasts.length = 0;
  w.run('campBlogApprovalCancel(21)'); await settle();
  ok('★ 승인 취소 호출: blog-approval-cancel · {applicationId, reason(앞뒤 공백 제거)} · prompt 0', w.fetches.length === 1 && /\/camp1\/blog-approval-cancel$/.test(w.fetches[0].url) && w.fetches[0].body.applicationId === 21 && w.fetches[0].body.reason === '블로그 주소가 바뀌었어요' && w.prompts === 0, JSON.stringify(w.fetches));
  ok('성공 알림 + 새로고침', w.toasts.some(t => t.t === 'success' && /취소/.test(t.m)) && w.reloads.includes('camp1'));
  w.fetches.length = 0; w.toasts.length = 0; w.fetchReply = { ok: false, status: 409, body: { ok: false, error: '이미 구매양식을 냈어요' } };
  w.run('campBlogApprovalCancel(21)'); await settle();
  ok('서버 거절은 그 문구 그대로 오류', w.toasts.some(t => t.t === 'error' && /이미 구매양식을 냈어요/.test(t.m)));
}

console.log('\n§3 리뷰어 화면(campaign.html)');
{
  const grab = (src, name) => {
    let i = src.indexOf('function ' + name + '(');
    assert(i >= 0, '함수 없음: ' + name);
    if (src.slice(i - 6, i) === 'async ') i -= 6;
    let depth = 0, k = src.indexOf('{', src.indexOf(')', i));
    for (; k < src.length; k++) {
      const c = src[k];
      if (c === "'" || c === '"' || c === '`') { const q = c; for (k++; k < src.length && src[k] !== q; k++) if (src[k] === '\\') k++; continue; }
      if (c === '/' && src[k + 1] === '/') { k = src.indexOf('\n', k); continue; }
      if (c === '/' && src[k + 1] === '*') { k = src.indexOf('*/', k) + 1; continue; }
      if (c === '{') depth++;
      else if (c === '}') { depth--; if (!depth) return src.slice(i, k + 1); }
    }
    throw new Error('중괄호 불균형: ' + name);
  };
  ok('리뷰어 화면: 결정 509 표지 · 두 새 화면(#vBlogWait · #vBlogCancelled)', /결정 509/.test(CAMP) && /<div id="vBlogWait"/.test(CAMP) && /<div id="vBlogCancelled"/.test(CAMP));
  ok('show() 목록에 두 새 화면이 들어 있다(안 들어가면 화면이 안 숨겨진다)', /\['vLoading','vPre','vMissing','vJoined','vExpired','vDone','vBlogPending','vBlogRejected','vBlogWait','vBlogCancelled','vReconnect'\]/.test(CAMP));
  const els = {};
  const $ = (id) => els[id] || (els[id] = { style: { display: 'none' }, textContent: '', innerHTML: '' });
  const rec = { shown: [], cleared: [], released: 0, temp: 0, intervals: [], cleared_hold: 0, rendered: [] };
  const mkSb = (reply) => {
    const sb = {
      console, $, document: { getElementById: $ }, Date, JSON, Math, Number, String, Array, Object, Promise,
      clearInterval: (x) => { rec.cleared.push(x); }, clearTimeout: () => {}, setInterval: (fn, ms) => { rec.intervals.push(ms); return 77; },
      setTimeout: () => 0, toast: () => {},
      CAMP_ID: 'camp1', API_BASE_URL: '', _blogUrl: '', _pollTimer: 1, _holdTick: 2, _bpTimer: 3, _enterSeq: 0, _detailRetryTimer: null,
      getHold: () => ({ phone8: '11112222', holdToken: 'tok-1' }),
      clearHold: () => { rec.cleared_hold++; },
      renderPre: () => { rec.rendered.push('pre'); },
      renderBlogPending: () => { rec.rendered.push('pending'); }, renderBlogRejected: () => { rec.rendered.push('rejected'); },
      releaseExpiredHold: async () => { rec.released++; },
      _tabsOn: () => false, _detailTempFail: () => { rec.temp++; }, _campTempFail: () => false, _campErrText: (e) => String(e),
      _campFetch: async () => reply, _applyChainView: () => false, _isDoneDetail: () => false, _renderJoinedView: () => { rec.rendered.push('joined'); },
      isQnaCampaign: () => false, isReceiptCampaign: () => false, isBookingCampaign: () => false, _camp: null, _detail: null, _detailRetry: 0, _qnaSlotRetry: 0,
      show: (v) => { rec.shown.push(v); },
    };
    vm.createContext(sb);
    vm.runInContext('var _camp = null;', sb);
    ['_bpdKo', 'renderBlogPurchaseWait', 'renderBlogApprovalCancelled', 'enterJoined'].forEach(n => vm.runInContext(grab(SCRIPT, n), sb));
    return sb;
  };
  const reset = () => { rec.shown.length = 0; rec.cleared.length = 0; rec.released = 0; rec.temp = 0; rec.intervals.length = 0; rec.cleared_hold = 0; rec.rendered.length = 0; Object.keys(els).forEach(k => delete els[k]); };

  reset();
  let sb = mkSb({ ok: false, status: 403, j: { ok: false, reason: 'purchase_wait', purchaseDate: '2026-12-20', serverNow: '2026-12-18T03:00:00Z', error: '12월 20일(일)에 구매해 주세요. 그날 밤 12시까지 구매양식을 내야 합니다.' } });
  await vm.runInContext('enterJoined()', sb);
  ok('★ purchase_wait: 대기 화면(vBlogWait)을 보인다 · 만료 처리 0 · 토큰 안 지움 · 일시 장애 취급 0', rec.shown.includes('vBlogWait') && rec.released === 0 && rec.cleared_hold === 0 && rec.temp === 0, JSON.stringify(rec));
  ok('대기 화면에 날짜 글자: 「12월 20일(일)」 · 「구매해 주세요」 · 「밤 12시까지」', /12월 20일\(일\)/.test($('bwDateKo').textContent) && /구매해 주세요/.test(CAMP.slice(CAMP.indexOf('id="vBlogWait"'), CAMP.indexOf('id="vBlogCancelled"'))) && /밤 12시까지/.test(CAMP.slice(CAMP.indexOf('id="vBlogWait"'), CAMP.indexOf('id="vBlogCancelled"'))));
  ok('1분마다 다시 확인(배정일이 되면 저절로 열린다)', rec.intervals.includes(60000));
  ok('기존 타이머(10초 확인·남은 시간)를 멈춘다', rec.cleared.includes(1) && rec.cleared.includes(2));

  reset();
  sb = mkSb({ ok: false, status: 403, j: { ok: false, reason: 'approval_cancelled', cancelReason: '블로그 주소가 바뀌었어요', error: '승인이 취소되었어요.' } });
  await vm.runInContext('enterJoined()', sb);
  ok('★ approval_cancelled: 취소 화면 + 사유 · 토큰 안 지움(새로고침해도 같은 화면) · 만료 처리 0', rec.shown.includes('vBlogCancelled') && $('bcReason').textContent === '블로그 주소가 바뀌었어요' && rec.released === 0 && rec.cleared_hold === 0);
  reset();
  sb = mkSb({ ok: false, status: 403, j: { ok: false, reason: 'approval_cancelled', cancelReason: '', error: '' } });
  await vm.runInContext('enterJoined()', sb);
  ok('사유가 비어 있으면 안내 문구로(빈 칸을 그리지 않는다)', $('bcReason').textContent.length > 0 && !/undefined/.test($('bcReason').textContent));

  reset();
  sb = mkSb({ ok: false, status: 403, j: { ok: false, reason: 'something_new_from_future', error: '모르는 이유' } });
  await vm.runInContext('enterJoined()', sb);
  ok('★ 모르는 reason 은 종전대로 일시 장애 경로(토큰 보존 · 만료 처리 0 · 새 화면 안 보임)', rec.temp === 1 && rec.released === 0 && rec.cleared_hold === 0 && !rec.shown.includes('vBlogWait') && !rec.shown.includes('vBlogCancelled'));
  reset();
  sb = mkSb({ ok: false, status: 403, j: { ok: false, reason: 'expired' } });
  await vm.runInContext('enterJoined()', sb);
  ok('expired 는 종전대로 만료 처리', rec.released === 1);
  reset();
  sb = mkSb({ ok: false, status: 403, j: { ok: false, reason: 'pending_approval' } });
  await vm.runInContext('enterJoined()', sb);
  ok('pending_approval 은 종전대로 승인 대기 화면', rec.rendered.includes('pending'));

  // 날짜 글자 사본 = 서버(utils 테스트가 전 조합 대조) — 여기서는 대기 화면이 그 함수를 쓰는지만
  ok('대기 화면은 날짜 글자를 _bpdKo 한 곳에서 만든다(사본 금지)', /_bpdKo\(/.test(grab(SCRIPT, 'renderBlogPurchaseWait')));

  // 10초 확인(pollOnce)·일시 장애(_detailTempFail)도 새 화면을 안다
  const poll = grab(SCRIPT, 'pollOnce');
  ok('10초 확인(pollOnce): 구매 중 날짜가 바뀌어 대기가 되거나(purchase_wait) 승인이 취소돼도(approval_cancelled) 그 화면으로 보낸다', /purchase_wait/.test(poll) && /approval_cancelled/.test(poll) && /renderBlogPurchaseWait/.test(poll) && /renderBlogApprovalCancelled/.test(poll));
  const tmp = grab(SCRIPT, '_detailTempFail');
  ok('일시 장애 때도 대기 화면은 그대로 두고 다시 확인한다(승인 대기 화면과 같은 규칙)', /vBlogWait/.test(tmp));
  const waitTxt = CAMP.slice(CAMP.indexOf('id="vBlogWait"'), CAMP.indexOf('id="vBlogCancelled"'));
  ok('대기 화면 버튼: [참여 취소] · [홈으로](막다른 길 없음)', /onCancel\(\)/.test(waitTxt) && /location\.href='\/'/.test(waitTxt));
  const canTxt = CAMP.slice(CAMP.indexOf('id="vBlogCancelled"'), CAMP.indexOf('<!-- 만료 -->'));
  ok('취소 화면 버튼: [다시 신청하기] · [홈으로](막다른 길 없음)', /retryBlogApply\(\)/.test(canTxt) && /location\.href='\/'/.test(canTxt));
}

console.log('\n§4 배선');
{
  ok('승인 호출이 날짜를 보낸다(purchaseDate)', /body: JSON\.stringify\(\{ applicationId: r\.id, purchaseDate/.test(REGION));
  ok('관제 줄(_loadCampControl)이 칩·버튼을 그린다', /_bpdChip\(r, now\)/.test(IR) && /_bpdRowActions\(r, now\)/.test(IR));
  ok('승인 큐 구역은 새 함수들을 한 구역에 둔다(옵션별 현황표 앞)', ['_bpdTodayKst', '_bpdKo', '_bpdCheck', '_bpdCountOn', '_bpdChip', '_bpdRowActions', 'campBlogDateInput', 'campBlogPdOpen', 'campBlogDateChange', 'campBlogCancelOpen', 'campBlogApprovalCancel'].every(n => REGION.includes('function ' + n + '(') || REGION.includes('async function ' + n + '(')));
  ok('옛 「24시간」 문구가 승인 확인창·큐 안내·공고 모달 안내에서 사라졌다(날짜 기준)', !/24시간 안에/.test(IR));
  ok('공고 모달 블로그 안내가 날짜 기준 문구(구매 날짜를 정해 승인)', /구매 날짜를 정/.test(IR.slice(IR.indexOf('블로그체험단 공고</b>입니다'), IR.indexOf('블로그체험단 공고</b>입니다') + 400)));
  ok('workdesk.html: index-recruit.js 새 ?v= 태그', /index-recruit\.js\?v=(?:20261218-purchasedate|20261221-blogfast|20261223-blogguide|20261228-help|20261230-pubprice)/.test(WD));
  // 실기(안드로이드·아이폰)에서 끊을 곳 없는 긴 주소가 든 사유가 카드 밖으로 넘쳐 화면 폭이 402→479px 로 늘었다 — 반려(brReason)도 같은 결함
  const CAMP = readF('campaign.html');
  ['brReason', 'bcReason'].forEach(id => {
    const m = CAMP.match(new RegExp('<div id="' + id + '" style="([^"]*)"'));
    ok(id + ': 긴 주소도 카드 안에서 줄바꿈(overflow-wrap:anywhere)', !!m && /overflow-wrap:anywhere/.test(m[1]));
  });
}

console.log(`\n${passed} passed`);
process.exit(0);
})().catch(e => { console.error('\n❌', e && e.stack || e); process.exit(1); });
