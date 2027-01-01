/**
 * campaignEndedCardsLast.test.js — 「모집 종료」로 그리는 카드는 리뷰어 목록 맨 아래.
 *
 * 서버가 「다시 열지 않는다」(willResume=false)고 해 카드가 「모집 종료」로 그려지는 공고(오픈 전 · 진행 없는 날 · 쉬는 날 미게시)는
 * 정렬에서도 끝난 공고다. 화면의 리본과 순서가 같은 말을 해야 한다. Q&A 라도 끝난 공고는 앞으로 끌어올리지 않는다.
 * ★ 공용 카드 모듈(campaign-cards.js) 전체를 실행해 window.CampCards 로만 본다.
 * 실행: node tests/campaignEndedCardsLast.test.js
 */
'use strict';
process.env.CAMPAIGN_TABLE_QUOTA = 'on';   // require 시점에 읽는다
delete process.env.RECEIPT_CARRY;
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://127.0.0.1:1/none';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'campaign-ended-cards-last-secret';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');

let failed = 0, n = 0;
function ok(msg, cond, got) {
  n++;
  if (cond) { console.log(`  ✓ ${msg}`); return; }
  failed++; console.log(`  ✗ ${msg}${got === undefined ? '' : ' — 실제 ' + JSON.stringify(got)}`);
}
const same = (msg, got, want) => ok(msg, JSON.stringify(got) === JSON.stringify(want), got);

const el = () => ({ style: {}, appendChild() {}, setAttribute() {} });
const sb = { window: { addEventListener() {} }, console, setTimeout, API_BASE_URL: '',
  document: { head: el(), body: el(), createElement: el, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} } };
vm.createContext(sb);
vm.runInContext(read('../frontend/js/campaign-cards.js'), sb);
const CC = sb.window.CampCards;
CC.setServerNow('2027-01-07T05:00:00.000Z');

const ids = l => Array.from(l, c => c.id);
const listed = l => ids(CC.qnaFirst(CC.sortByAvailability(l)));   // 두 목록 화면이 부르는 순서 그대로
const gridIds = l => Array.from(CC.gridHtml(l).matchAll(/data-camp-id="([^"]*)"/g), m => m[1]);
const hasEndRibbon = c => /pt-ribbon closedr">모집 종료</.test(CC.cardHtml(c));

const card = (id, o) => ({ id, title: id, participation_mode: true, status: 'active', daily_limit: 5, recruit_total: 100, ...o });
const AT = { opensAt: '2027-01-08T04:00:00.000Z', reopensAt: '2027-01-08T04:00:00.000Z', resumesAt: '2027-01-11T04:00:00.000Z' };
const PRE = (id, w, o) => card(id, { state: 'preopen', stateReason: null, willResume: w, opensAt: AT.opensAt, ...o });
const REST = (id, w, o) => card(id, { state: 'daily_done', stateReason: 'rest_day', willResume: w, opensAt: AT.opensAt, nextWorkDate: '2027-01-08', ...o });
const WKND = (id, w, o) => card(id, { state: 'weekend_unpublished', stateReason: 'weekend_unpublished', willResume: w, resumesOn: '2027-01-11', resumesAt: AT.resumesAt, ...o });
const OPEN = (id, o) => card(id, { state: 'open', stateReason: null, willResume: null, cutoffAt: '2027-01-07T09:00:00.000Z', ...o });
const DONE = (id, o) => card(id, { state: 'daily_done', stateReason: null, willResume: null, reopensAt: AT.reopensAt, ...o });
const FULL = (id, o) => card(id, { state: 'soft_full', stateReason: null, willResume: null, ...o });
const CLOSED = (id, o) => card(id, { state: 'closed', stateReason: null, willResume: null, ...o });

const MIXED = [PRE('full-morning', false), REST('full-restday', false), WKND('weekend-ended', false), PRE('preopen', null),
  OPEN('open'), DONE('today-done'), WKND('weekend-resumes', true), FULL('soft_full')];
const MIXED_WANT = ['open', 'preopen', 'soft_full', 'today-done', 'weekend-resumes', 'full-morning', 'full-restday', 'weekend-ended'];

console.log('\n[1] 끝난 공고는 맨 아래');
for (const id of ['full-morning', 'full-restday', 'weekend-ended']) {
  const c = MIXED.find(x => x.id === id);
  ok(`${id} — 리뷰어 카드는 「모집 종료」 리본`, hasEndRibbon(c));
  ok(`${id} — reviewerNow 'closed'`, CC.reviewerNow(c) === 'closed', CC.reviewerNow(c));
}
same('섞인 목록의 순서', listed(MIXED), MIXED_WANT);

console.log('\n[2] 별표·최신 끝난 공고가 앞에 와도 맨 아래 · 묶음 안 순서 유지');
{
  const L = [WKND('end-star', false, { is_starred: true, created_at: '2027-01-07T00:00:00Z' }), OPEN('open-1'), PRE('end-pre', false), DONE('done-1'),
    PRE('pre-1', null), CLOSED('end-closed'), OPEN('open-2'), REST('end-rest', false), DONE('done-2'), FULL('full-1')];
  same('등급별 · 들어온 순서 그대로', listed(L),
    ['open-1', 'open-2', 'pre-1', 'full-1', 'done-1', 'done-2', 'end-star', 'end-pre', 'end-closed', 'end-rest']);
}

console.log('\n[3] 옛 서버(값 null · 키 없음) = 종전 순서');
{
  const OLD_WANT = ['open', 'full-morning', 'preopen', 'soft_full', 'full-restday', 'weekend-ended', 'today-done', 'weekend-resumes'];
  const nulls = MIXED.map(c => ({ ...c, willResume: null }));
  const missing = MIXED.map(c => { const x = { ...c }; delete x.willResume; return x; });
  same('willResume null', listed(nulls), OLD_WANT);
  same('willResume 키 없음', listed(missing), OLD_WANT);
  ok('willResume null · 키 없음 — 「모집 종료」 리본 없음', !nulls.concat(missing).some(hasEndRibbon));
}

console.log('\n[4] Q&A — 끝난 것은 아래, 살아 있는 것은 종전대로 맨 앞');
{
  const Q = { work_kind: 'qna' };
  same('끝난 Q&A 는 제자리(맨 아래) · 진행 중·오늘 마감 Q&A 는 맨 앞',
    listed([PRE('qna-ended', false, Q), OPEN('open-r'), PRE('end-r', false), DONE('done-r'), OPEN('qna-open', Q), DONE('qna-done', Q)]),
    ['qna-open', 'qna-done', 'open-r', 'done-r', 'qna-ended', 'end-r']);
  same('서버가 closed 라 한 Q&A 도 앞으로 끌어올리지 않는다',
    listed([CLOSED('qna-closed', Q), OPEN('open-r'), DONE('done-r')]), ['open-r', 'done-r', 'qna-closed']);
  same('오늘 마감 Q&A(willResume null)는 진행 중 리뷰 공고보다 앞(종전)',
    listed([OPEN('open-r'), DONE('qna-done', Q)]), ['qna-done', 'open-r']);
}

console.log('\n[5] 리본과 순서가 같은 말');
{
  const L = MIXED.concat([CLOSED('closed'), PRE('qna-ended', false, { work_kind: 'qna' }), REST('rest-old', null), OPEN('qna-open', { work_kind: 'qna' })]);
  for (const [name, order] of [['목록 화면 순서', listed(L)], ['gridHtml', gridIds(L)]]) {
    const flags = order.map(id => hasEndRibbon(L.find(c => c.id === id)));
    const first = flags.indexOf(true);
    ok(`${name} — 「모집 종료」 카드 뒤에는 「모집 종료」만`, order.length === L.length && first >= 0 && flags.slice(first).every(Boolean),
      order.map((id, i) => flags[i] ? id + '(종료)' : id));
  }
}

console.log('\n[6] 관리자 미리보기 「모집중 가정」 · 다른 사유의 false 는 닫지 않는다');
{
  const sim = OPEN('sim', { willResume: false, stateReason: '' });
  ok("state open + willResume false → reviewerNow 'join'", CC.reviewerNow(sim) === 'join', CC.reviewerNow(sim));
  same('등급은 맨 위 그대로', listed([PRE('preopen', null), DONE('done'), sim]), ['sim', 'preopen', 'done']);
  const other = DONE('done-false', { willResume: false });
  ok('daily_done(사유 없음) + willResume false → 종전 daily_done', CC.reviewerNow(other) === 'daily_done' && !hasEndRibbon(other), CC.reviewerNow(other));
}

/* 진짜 _publicView (campaignFullShowsEnded.test.js 와 같은 방식) */
const state = require('../src/services/campaignState.service');
const { weekendPublicationState } = require('../src/services/campaignWeekend.service');
const route = read('src/routes/campaign.routes.js');
const grab = (a, b) => { const x = route.indexOf(a), y = route.indexOf(b, x); return x < 0 || y < 0 ? '' : route.slice(x, y); };
const ctx = { ...state, kstDateStr: require('../src/utils/campaignFee').kstDateStr,
  weekendPublicationState, logger: console, _optionPause: () => ({ ENABLED: true }), blogGuideSvc: { publicView: () => null } };
vm.createContext(ctx);
vm.runInContext(grab('const PUBLIC_FIELDS_LEGACY', '/** 결정 259: 품절 멈춤 서비스')
  + grab('function _pick(', '/* 작업표 기준 오늘 채움 수를') + ';this.pv = _publicView', ctx);

// 2027-01-07 목 · 01-09 토 (한국 시각)
const THU09 = '2027-01-07T00:00:00.000Z';
const THU14 = '2027-01-07T05:00:00.000Z';
const SAT09 = '2027-01-09T00:00:00.000Z';
const BASE = { title: 'T', window_start: '13:00', window_end: '18:00', daily_limit: 5, recruit_total: 100,
  start_date: '2027-01-04', skip_weekends: true, status: 'active', participation_mode: true };
const Z = { activeHolds: 0, todayActiveHolds: 0, submittedAll: 0, todaySubmitted: 0, submittedBeforeToday: 0 };
const sub = k => ({ submittedAll: k, submittedBeforeToday: k });
const run = (id, now, cnt) => ({ ...ctx.pv({ ...BASE, id }, { ...Z, ...cnt }, new Date(now), null), id });

console.log('\n[7] 진짜 공개 뷰');
{
  const morning = run('real-morning', THU09, sub(100));
  const restDay = run('real-restday', THU14, { ...sub(100), plans: { '2027-01-07': 0 } });
  const weekend = run('real-weekend', SAT09, sub(100));
  const pre = run('real-pre', THU09, sub(99));
  const open = run('real-open', THU14, sub(99));
  ok('아침 · 총원 참 = preopen + willResume false', morning.state === 'preopen' && morning.willResume === false, [morning.state, morning.willResume]);
  ok('진행 없는 날 · 총원 참 = rest_day + willResume false', restDay.stateReason === 'rest_day' && restDay.willResume === false, [restDay.stateReason, restDay.willResume]);
  ok('쉬는 날 · 총원 참 = weekend_unpublished + willResume false', weekend.stateReason === 'weekend_unpublished' && weekend.willResume === false, [weekend.stateReason, weekend.willResume]);
  for (const v of [morning, restDay, weekend]) {
    ok(`${v.id} — 「모집 종료」 리본 + reviewerNow 'closed'`, hasEndRibbon(v) && CC.reviewerNow(v) === 'closed', [hasEndRibbon(v), CC.reviewerNow(v)]);
  }
  same('순서: 진행 중 → 오픈 전 → 끝난 것(들어온 순서)', listed([morning, restDay, weekend, pre, open]),
    ['real-open', 'real-pre', 'real-morning', 'real-restday', 'real-weekend']);
}

console.log('\n[8] gridHtml 도 끝난 공고가 맨 아래');
same('gridHtml 카드 순서', gridIds(MIXED), MIXED_WANT);

console.log('\n[9] 영수증이 모두 나간 「마감」 카드는 오늘 마감과 같은 등급');
{
  const RC = { work_kind: 'receipt' };
  const rcFull = FULL('receipt-full', { ...RC, stateReason: 'receipt_full' });
  const rcNoReason = FULL('receipt-no-reason', RC);
  const rcUnknown = FULL('receipt-unknown', { ...RC, stateReason: 'receipt_schedule_unknown' });
  const booking = FULL('booking-full', { work_kind: 'booking', stateReason: 'booking_full' });
  const plain = FULL('soft_full');

  const L = [rcFull, PRE('preopen', null), plain, OPEN('open'), DONE('today-done'), PRE('ended', false)];
  const WANT = ['open', 'preopen', 'soft_full', 'receipt-full', 'today-done', 'ended'];
  same('목록 화면 순서', listed(L), WANT);
  same('gridHtml 순서', gridIds(L), WANT);
  same('같은 등급(2) 안에서는 들어온 순서 — 오늘 마감이 먼저면 그대로 앞',
    listed([DONE('today-done'), rcFull, plain]), ['soft_full', 'today-done', 'receipt-full']);

  ok("receipt_full → reviewerNow 'receipt_full'", CC.reviewerNow(rcFull) === 'receipt_full', CC.reviewerNow(rcFull));
  ok("영수증 soft_full(사유 없음)도 reviewerNow 'receipt_full'", CC.reviewerNow(rcNoReason) === 'receipt_full', CC.reviewerNow(rcNoReason));

  ok("receipt_schedule_unknown → reviewerNow 'soft_full'", CC.reviewerNow(rcUnknown) === 'soft_full', CC.reviewerNow(rcUnknown));
  ok("booking_full → reviewerNow 'soft_full'", CC.reviewerNow(booking) === 'soft_full', CC.reviewerNow(booking));
  same('일정 확인 중 · 예약 자리 없음은 오늘 마감보다 위', listed([DONE('today-done'), rcUnknown, booking]),
    ['receipt-unknown', 'booking-full', 'today-done']);

  const back = { ...rcFull, state: 'open', stateReason: null, cutoffAt: '2027-01-07T09:00:00.000Z' };
  ok("영수증이 돌아오면 reviewerNow 'join'", CC.reviewerNow(back) === 'join', CC.reviewerNow(back));
  same('영수증이 돌아오면 맨 위', listed([PRE('preopen', null), DONE('today-done'), plain, back]),
    ['receipt-full', 'preopen', 'soft_full', 'today-done']);

  for (const [c, soldOut] of [[rcFull, true], [rcNoReason, true], [plain, false], [rcUnknown, false], [booking, false]]) {
    const html = CC.cardHtml(c);
    const button = html.includes('>마감</button>');
    ok(`${c.id} — 「마감」 버튼 = reviewerNow 'receipt_full'`, button === (CC.reviewerNow(c) === 'receipt_full'), [button, CC.reviewerNow(c)]);
    ok(`${c.id} — 「마감」 버튼·「영수증이 모두 나갔어요」 ${soldOut ? '있음' : '없음'}`,
      button === soldOut && html.includes('영수증이 모두 나갔어요') === soldOut, [button, html.includes('영수증이 모두 나갔어요')]);
  }

  const real = (id, receiptFree) => ({ ...ctx.pv({ ...BASE, id, work_kind: 'receipt', window_start: null, window_end: null },
    { ...Z, receiptFree }, new Date(THU14), null), id });
  const soldOut = real('real-receipt-full', 0);
  const left = real('real-receipt-left', 3);
  ok('진짜 공개 뷰 · 남은 영수증 0 = receipt_full', soldOut.work_kind === 'receipt' && soldOut.state === 'soft_full' && soldOut.stateReason === 'receipt_full',
    [soldOut.work_kind, soldOut.state, soldOut.stateReason]);
  ok("진짜 공개 뷰 · 남은 영수증 0 → reviewerNow 'receipt_full'", CC.reviewerNow(soldOut) === 'receipt_full', CC.reviewerNow(soldOut));
  ok("진짜 공개 뷰 · 남은 영수증 3 = open + 'join'", left.state === 'open' && CC.reviewerNow(left) === 'join', [left.state, CC.reviewerNow(left)]);
}

console.log(failed ? `\ncampaignEndedCardsLast: FAILED (${failed}/${n})` : `\ncampaignEndedCardsLast: passed (${n})`);
process.exit(failed ? 1 : 0);
