/**
 * campaignFullShowsEnded.test.js — 총원이 이미 찬 공고는 오픈 전·진행 없는 날에도 「모집 종료」 (결정 172 추기 5).
 *
 * 엔진은 오픈 전(preopen)·진행 없는 날(rest_day)을 총량 판정보다 먼저 돌려보낸다. 그래서 확정만으로 총원이 찬
 * 공고가 아침엔 「13:00 오픈 예정」, 진행 없는 날엔 「다음 진행일은 …」로 보였다. 상태는 그대로 두고 willResume=false.
 * ★ 유효 홀드로만 찬 경우(풀리면 다시 열린다)·예약/영수증 남은 자리 0 은 넣지 않는다.
 * 실행: node tests/campaignFullShowsEnded.test.js
 */
'use strict';
process.env.CAMPAIGN_TABLE_QUOTA = 'on';   // require 시점에 읽는다
delete process.env.RECEIPT_CARRY;
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://u:***@127.0.0.1:1/none';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'campaign-full-shows-ended-secret';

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

const state = require('../src/services/campaignState.service');
const { weekendPublicationState } = require('../src/services/campaignWeekend.service');

/* 진짜 _publicView (campaignReopenWeekend.test.js [7-2] 와 같은 방식) */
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
const THU19 = '2027-01-07T10:00:00.000Z';
const SAT09 = '2027-01-09T00:00:00.000Z';
const BASE = { id: 'c1', title: 'T', window_start: '13:00', window_end: '18:00', daily_limit: 5, recruit_total: 100,
  start_date: '2027-01-04', skip_weekends: true, status: 'active', participation_mode: true };
const Z = { activeHolds: 0, todayActiveHolds: 0, submittedAll: 0, todaySubmitted: 0, submittedBeforeToday: 0 };
const sub = k => ({ submittedAll: k, submittedBeforeToday: k });
const run = (now, cnt, o, sch) => ctx.pv({ ...BASE, ...o }, { ...Z, ...cnt }, new Date(now), sch || null);
/** willResume 과 (주면) state·stateReason 을 함께 고정한다. */
function want(msg, v, willResume, st, reason) {
  ok(`${msg} → willResume ${willResume}`, v.willResume === willResume, v.willResume);
  if (st !== undefined) ok(`${msg} — state ${st}${reason ? ' · ' + reason : ''} 그대로`,
    v.state === st && (reason === undefined || v.stateReason === reason), [v.state, v.stateReason]);
}
const list = ds => ds.map(d => ({ date: d, slots: 5 }));
const SHEET = { ok: true, dates: list(['2027-01-06', '2027-01-08']), byDate: { '2027-01-06': 5, '2027-01-08': 5 },
  firstDate: '2027-01-06', lastDate: '2027-01-08', totalSlots: 10 };
const REST = { plans: { '2027-01-07': 0 } };
const RECEIPT_REST = { receiptFree: 50, receiptSchedule: { list: [{ date: '2027-01-08', count: 5 }], takenToday: 0 } };
const LINKED_ROW = { linked_sheet_id: 'S', linked_tab_name: 'TAB' };
const linked = shared => ({ linked: { ok: true, orders: 100, ordersAll: 100, sharedTab: shared } });

console.log('\n[A] 공개 뷰(_publicView)');
want('목 09:00 · 100/100', run(THU09, sub(100)), false, 'preopen');
want('목 09:00 · 99/100', run(THU09, sub(99)), null, 'preopen');
want('목 09:00 · 99 + 유효 홀드 1', run(THU09, { ...sub(99), activeHolds: 1 }), null, 'preopen');
{
  const v = run(THU14, { ...sub(100), ...REST });
  want('목 14:00 · 0명 날 · 100/100', v, false, 'daily_done', 'rest_day');
  ok('그때 nextWorkDate 그대로(1/8)', v.nextWorkDate === '2027-01-08', v.nextWorkDate);
  want('목 14:00 · 0명 날 · 99/100', run(THU14, { ...sub(99), ...REST }), null, 'daily_done', 'rest_day');
}
{
  const v = run(THU14, sub(10), {}, SHEET);
  want('작업표 일정 10/10 · 일정 없는 목', v, false, v.state, 'rest_day');
  want('작업표 일정 9/10 · 일정 없는 목', run(THU14, sub(9), {}, SHEET), null, v.state, 'rest_day');
}
want('표 기준 주문 100 · 목 09:00', run(THU09, linked(false), LINKED_ROW), false, 'preopen');
want('공유 탭(표 기준 제외) · 목 09:00', run(THU09, linked(true), LINKED_ROW), null, 'preopen');
want('총원 제한 없음(0)', run(THU09, sub(100), { recruit_total: 0, daily_limit: 0 }), null, 'preopen');
want('시작 전 · 참여 0', run(THU09, {}, { start_date: '2027-01-11' }), null, 'preopen');
want('영수증 공고 · 오픈 전 남은 장수 0 · 총원 안 참', run(THU09, { ...sub(50), receiptFree: 0 }, { work_kind: 'receipt' }), null, 'preopen');
want('예약 공고 · 오픈 전 남은 자리 0 · 총원 안 참', run(THU09, { ...sub(50), bookingFree: 0 }, { work_kind: 'booking' }), null, 'preopen');
// 영수증 참여일이 아닌 날이라도 총원이 차 있으면 엔진이 rest_day 보다 soft_full 을 먼저 말한다 — 그래서 여기 대상이 아니다
want('영수증 · 참여일 아님 · 100/100 · 14:00', run(THU14, { ...sub(100), ...RECEIPT_REST }, { work_kind: 'receipt' }), null, 'soft_full');
want('모집 중 · 99/100', run(THU14, sub(99)), null, 'open');
want('soft_full · 100/100', run(THU14, sub(100)), null, 'soft_full');
want('모집 시간 뒤 · 100/100', run(THU19, sub(100)), null, 'daily_done', null);
want('토요일(쉬는 날) · 100/100', run(SAT09, sub(100)), false, 'weekend_unpublished');
want('토요일(쉬는 날) · 99/100', run(SAT09, sub(99)), true, 'weekend_unpublished');
want('보관 공고 · 목 09:00 · 100/100', run(THU09, sub(100), { archived_at: '2027-01-06' }), null);
want('보관 공고 · 토 · 99/100', run(SAT09, sub(99), { archived_at: '2027-01-06' }), null);
ok('집계 없음(counts null) → willResume null', ctx.pv({ ...BASE }, null, new Date(THU09), null).willResume === null);

console.log('\n[C] 화면(진짜 공개 뷰 → 진짜 상세 버튼·카드 코드)');
{
  const el = () => ({ style: {}, appendChild() {}, setAttribute() {} });
  const world = nowIso => {
    const sb = { window: { addEventListener() {} }, console, setTimeout, API_BASE_URL: '',
      document: { head: el(), body: el(), createElement: el, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} } };
    vm.createContext(sb); vm.runInContext(read('../frontend/js/campaign-cards.js'), sb);
    sb.window.CampCards.setServerNow(nowIso); return sb.window.CampCards;
  };
  const html = read('../frontend/campaign.html');
  // 영수증 덮어쓰기 구간까지 함께 실행한다
  const i = html.indexOf("const jb = $('joinBtn');"), j = html.indexOf('// 옵션 등록 캠페인인데', i);
  ok('상세 화면의 버튼 문구 구간을 찾는다', i > 0 && j > i && /isReceiptCampaign\(\)/.test(html.slice(i, j)));
  const detail = (c, nowIso) => {
    const els = {};
    vm.runInNewContext(`(() => { ${html.slice(i, j)} })()`, { $: id => (els[id] = els[id] || {}), c, CampCards: world(nowIso),
      isReceiptCampaign: () => c.work_kind === 'receipt', PREVIEW: false, _pvForceOpen: false });
    return [els.joinBtn.textContent, els.preFootNote.textContent];
  };
  const cards = (c, nowIso) => [['리뷰어', undefined], ['직원', { admin: true }]].map(([who, o]) => [who, world(nowIso).cardHtml(c, o)]);
  const without = v => { const x = { ...v }; delete x.willResume; return x; };

  for (const [label, v, now] of [
    ['아침 · 총원 참', run(THU09, sub(100)), THU09],
    ['진행 없는 날 · 총원 참', run(THU14, { ...sub(100), ...REST }), THU14],
    ['영수증 아침 · 총원 참', run(THU09, { ...sub(100), ...RECEIPT_REST }, { work_kind: 'receipt' }), THU09],
  ]) {
    const got = detail(v, now);
    ok(`${label} — 상세 「모집 종료」 · 아래 글 없음`, got[0] === '모집 종료' && got[1] === '', got);
    for (const [who, h] of cards(v, now)) {
      ok(`${label} — ${who} 카드 「모집 종료」 리본`, /pt-ribbon closedr">모집 종료</.test(h));
      const bad = ['data-camp-countdown', '오픈까지', '오픈 예정', '다음 진행일', '오늘 마감'].filter(w => h.includes(w));
      ok(`${label} — ${who} 카드에 약속 문구·카운트다운 없음`, bad.length === 0, bad);
    }
  }
  for (const [label, v, now, btn, foot] of [
    ['아침 · 99/100', run(THU09, sub(99)), THU09, '13:00 오픈 예정', ''],
    ['진행 없는 날 · 99/100', run(THU14, { ...sub(99), ...REST }), THU14, '오늘은 진행이 없어요', '다음 진행일은 1/8(금)이에요'],
    ['영수증 참여일 아님 · 99/100', run(THU14, { ...sub(99), ...RECEIPT_REST }, { work_kind: 'receipt' }), THU14, '오늘은 참여일이 아니에요', '다음 참여일은 1/8(금)이에요'],
  ]) {
    const got = detail(v, now);
    ok(`${label} — 상세는 종전 문구`, got[0].endsWith(btn) && got[1] === foot, got);
    const old = cards(without(v), now);
    cards(v, now).forEach(([who, h], k) => ok(`${label} — ${who} 카드: 옛 서버(값 없음)와 글자까지 같다`,
      v.willResume === null && h === old[k][1] && !/모집 종료/.test(h), v.willResume));
  }
  {
    // 지금 서버가 만들지 않는 조합(영수증 rest_day + false) — 화면의 영수증 덮어쓰기가 「모집 종료」를 되돌리지 않는지만 본다
    const v = { ...run(THU14, { ...sub(99), ...RECEIPT_REST }, { work_kind: 'receipt' }), willResume: false };
    const got = detail(v, THU14);
    ok('영수증 rest_day + willResume false(합성) — 상세 「모집 종료」 · 아래 글 없음', v.stateReason === 'rest_day' && got[0] === '모집 종료' && got[1] === '', got);
  }
  {
    const v = { ...run(THU09, sub(100)), willResume: false, state: 'open', stateReason: '' };   // 관리자 미리보기 「모집중 가정」
    for (const [who, h] of cards(v, THU14)) {
      ok(`모집중 가정(state open) — ${who} 카드는 모집 종료로 덮지 않는다`, !/pt-ribbon closedr/.test(h));
    }
    ok('모집중 가정 — 리뷰어 카드에 참여하기 단추', /class="pbtn go"[^>]*>참여하기</.test(world(THU14).cardHtml(v)));
  }
}

/* [B] 직원 목록 — 진짜 라우터 + DB 스텁(campaignPublicListFields.test.js C4 방식) */
(async () => {
  console.log('\n[B] 직원 목록 /admin/list');
  const row = { ...BASE, archived_at: null, reviewer_hidden: false, created_at: '2026-12-01T00:00:00Z', work_detail: {}, badges: '[]' };
  const CAMPS = [{ ...row, id: 'c-full' }, { ...row, id: 'c-room' }, { ...row, id: 'c-arc', archived_at: '2027-01-06T00:00:00Z' }];
  const SOLD = { 'c-full': 100, 'c-room': 99, 'c-arc': 100 };
  const pool = require('../src/db/pool');
  pool.query = async sql => {
    const s = String(sql);
    if (/FROM recruit_campaigns/.test(s) && /archived_at IS NULL/.test(s) && /ORDER BY/.test(s)) return { rows: CAMPS.map(c => ({ ...c })) };
    if (/FROM campaign_applications/.test(s) && /AS active_holds/.test(s)) {
      return { rows: Object.entries(SOLD).map(([id, k]) => ({ campaign_id: id, submitted_all: k, submitted_before_today: k })) };
    }
    return { rows: [] };
  };
  const express = require('express');
  const jwt = require('jsonwebtoken');
  const app = express(); app.use(express.json());
  app.use('/api/campaign', require('../src/routes/campaign.routes'));
  const srv = await new Promise(res => { const x = app.listen(0, '127.0.0.1', () => res(x)); });
  const token = jwt.sign({ role: 'admin', name: '관리자' }, process.env.JWT_SECRET);

  const RealDate = Date;
  const FIXED = new RealDate(THU09).getTime();
  class FakeDate extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(FIXED); }
    static now() { return FIXED; }
  }
  try {
    let body;
    global.Date = FakeDate;
    try {
      const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/campaign/admin/list`, { headers: { Authorization: 'Bearer ' + token } });
      body = await r.json();
    } finally { global.Date = RealDate; }
    const by = new Map(((body && body.data) || []).map(c => [c.id, c]));
    const full = by.get('c-full') || {}, room = by.get('c-room') || {}, arc = by.get('c-arc') || {};
    ok('총원 찬 공고 · 아침 → willResume false · state preopen', full.willResume === false && full.state === 'preopen', [full.willResume, full.state]);
    ok('99/100 → willResume null', room.willResume === null && room.state === 'preopen', [room.willResume, room.state]);
    ok('보관 공고 → willResume null', arc.willResume === null, arc.willResume);
  } finally {
    srv.close();
  }
  console.log(failed ? `\ncampaignFullShowsEnded: FAILED (${failed}/${n})` : `\ncampaignFullShowsEnded: passed (${n})`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
