/**
 * campaignNoFalseReopen.test.js — 다시 여는 날이 없으면 「다시 오픈」을 말하지 않는다 (결정 172 추기 4).
 *
 * `reopensAt`(화면의 「다시 오픈」·카운트다운 재료 · 표시 전용)이 오지 않을 날을 약속하던 세 갈래:
 *   ① 총원이 이미 찼는데 모집 시간이 끝난 뒤 = 「내일」
 *   ② 영수증 참여 일정 = 다음 일정일이 아니라 다음 달력일
 *   ③ 순차진행 일정표(결정 228) = 상품이 있는 다음 날이 아니라 다음 달력일
 * ★ 상태(state·stateReason)·여는 시각(opensAt)·오늘 정원(dailyQuota)은 그대로다(기대값을 글자로 고정).
 * 실행: node tests/campaignNoFalseReopen.test.js
 */
'use strict';
// 표 기준 게이트는 require 시점에 읽는다 — 이 프로세스는 on 으로 고정(observe 는 아래 자식 프로세스)
process.env.CAMPAIGN_TABLE_QUOTA = 'on';
delete process.env.RECEIPT_CARRY;
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');

let failed = 0, n = 0;
function ok(msg, cond, got) {
  n++;
  if (cond) { console.log(`  ✓ ${msg}`); return; }
  failed++; console.log(`  ✗ ${msg}${got === undefined ? '' : ' — 실제 ' + JSON.stringify(got)}`);
}

const S = require('../src/services/campaignState.service');
const { closedKindOn } = require('../src/services/campaignWeekend.service');
const { buildSequentialSchedule } = require('../src/utils/sequentialSchedule');

const BASE = { id: 'c1', window_start: '13:00', window_end: '18:00', daily_limit: 5, recruit_total: 100,
  start_date: '2027-01-04', skip_weekends: true, status: 'active', participation_mode: true };
const Z = { activeHolds: 0, todayActiveHolds: 0, submittedAll: 0, todaySubmitted: 0, submittedBeforeToday: 0 };
// 2027-01-07 목 · 01-08 금 (한국 시각)
const THU19 = '2027-01-07T10:00:00.000Z';
const FRI14 = '2027-01-08T05:00:00.000Z';
const FRI19 = '2027-01-08T10:00:00.000Z';
const at13 = d => `${d}T04:00:00.000Z`;   // 그날 13:00 KST

const run = (c, cnt, now, sch) => S.computeCampaignState({ ...BASE, ...c }, { ...Z, ...cnt }, new Date(now), sch || null);
/** 상태 4칸(state·stateReason·opensAt·dailyQuota)은 고정 기대값, reopensAt 은 null 이면 정말 null 이어야 한다. */
function want(msg, st, { state = 'daily_done', reason = null, opens, quota, reopens }) {
  const got = [st.state, st.stateReason || null, st.opensAt, st.dailyQuota];
  ok(`${msg} — 상태·사유·여는 시각·정원 그대로`, JSON.stringify(got) === JSON.stringify([state, reason, opens, quota]), got);
  ok(`${msg} → reopensAt ${reopens}`, st.reopensAt === reopens, st.reopensAt === undefined ? 'undefined' : st.reopensAt);
}

const sheet = list => ({ ok: true, dates: list.map(d => ({ date: d, slots: 5 })), byDate: Object.fromEntries(list.map(d => [d, 5])),
  firstDate: list[0], lastDate: list[list.length - 1], totalSlots: list.length * 5 });
const SHEET = sheet(['2027-01-07', '2027-01-08']);

console.log('\n[1] 작업표 일정');
// 어제 몫 5 는 채웠다 — 이월이 있으면 직원 카드의 「+N 이월」 말풍선에 원래 「내일」 글자가 있어 [6] 과 섞인다
const c1Last = run({}, { submittedAll: 5, submittedBeforeToday: 5 }, FRI19, SHEET);
want('[1] 마지막 날 19:00', c1Last, { opens: at13('2027-01-08'), quota: 5, reopens: null });
want('[1] 마지막 전날 19:00', run({}, {}, THU19, SHEET), { opens: at13('2027-01-07'), quota: 5, reopens: at13('2027-01-08') });

console.log('\n[2] 자리가 남지 않음');
const FULL = { submittedAll: 100, submittedBeforeToday: 100 };
const c2Full = run({}, FULL, THU19);
want('[2] 총원 100/100 · 목 19:00', c2Full, { opens: at13('2027-01-07'), quota: 0, reopens: null });
want('[2] 99/100', run({}, { submittedAll: 99, submittedBeforeToday: 99 }, THU19), { opens: at13('2027-01-07'), quota: 1, reopens: at13('2027-01-08') });
want('[2] 유효 홀드까지 더해 100', run({}, { submittedAll: 99, submittedBeforeToday: 99, activeHolds: 1 }, THU19), { opens: at13('2027-01-07'), quota: 1, reopens: null });
const LINKED = { linked: { ok: true, orders: 100, ordersAll: 100, sharedTab: false } };
want('[2] 표 기준 게이트 on + 주문 100', run({}, LINKED, THU19), { opens: at13('2027-01-07'), quota: 5, reopens: null });
{
  const probe = `
    const S = require(${JSON.stringify(path.join(root, 'src/services/campaignState.service.js'))});
    const st = S.computeCampaignState(${JSON.stringify(BASE)}, ${JSON.stringify({ ...Z, ...LINKED })}, new Date(${JSON.stringify(THU19)}));
    process.stdout.write(JSON.stringify([S.TABLE_QUOTA_MODE, st.state, st.reopensAt]));`;
  const got = JSON.parse(execFileSync(process.execPath, ['-e', probe], { env: { ...process.env, CAMPAIGN_TABLE_QUOTA: 'observe' }, encoding: 'utf8' }));
  ok('[2] 표 기준 observe = 종전 그대로(다음 날)', JSON.stringify(got) === JSON.stringify(['observe', 'daily_done', at13('2027-01-08')]), got);
}

console.log('\n[3] 영수증 참여 일정');
const list = ds => ds.map(d => ({ date: d, count: 5 }));
const rc = (ds, extra = {}, free = 50) => ({ receiptFree: free, receiptSchedule: { list: list(ds), takenToday: 0, ...extra } });
const TWO = ['2027-01-07', '2027-01-08'];
want('[3] 마지막 일정일 19:00', run({}, rc(TWO), FRI19), { opens: at13('2027-01-08'), quota: 5, reopens: null });
want('[3] 마지막 일정일 · 다 채움(이어받을 것 없음)', run({}, rc(TWO, { takenByDate: { '2027-01-07': 5, '2027-01-08': 5 } }), FRI19),
  { opens: at13('2027-01-08'), quota: 5, reopens: null });
want('[3] 마지막 일정일 · 앞날 미달(결정 538 이어받기) → 다음 날', run({}, rc(TWO, { takenByDate: { '2027-01-07': 3 } }), FRI19),
  { opens: at13('2027-01-08'), quota: 5, reopens: at13('2027-01-09') });
want('[3] 다음 일정일이 01-13', run({}, rc(['2027-01-08', '2027-01-13']), FRI19), { opens: at13('2027-01-08'), quota: 5, reopens: at13('2027-01-13') });
want('[3] 남은 영수증 0', run({}, rc(['2027-01-08', '2027-01-13'], {}, 0), FRI19), { opens: at13('2027-01-08'), quota: 0, reopens: null });
want('[3] 일정을 못 읽음', run({}, { receiptFree: 50, receiptSchedule: { unknown: true } }, FRI19), { opens: at13('2027-01-08'), quota: 50, reopens: null });
want('[3] 일정 없는 영수증 공고 = 종전(월요일)', run({}, { receiptFree: 50 }, FRI19), { opens: at13('2027-01-08'), quota: 50, reopens: at13('2027-01-11') });

console.log('\n[4] 순차진행 일정표');
{
  const camp = { start_date: '2027-01-07' };
  const rows = (closed = []) => [['A', 5], ['B', 10], ['C', 5]].map(([k, total]) => ({ opt_key: k, recruit_total: total, daily_limit: 5, status: closed.includes(k) ? 'closed' : 'active' }));
  const schedule = buildSequentialSchedule({ startDate: '2027-01-07', options: [{ optKey: 'A', recruitTotal: 5, dailyLimit: 5 }, { optKey: 'B', recruitTotal: 10, dailyLimit: 5 }, { optKey: 'C', recruitTotal: 5, dailyLimit: 5 }],
    isClosedDay: d => !!closedKindOn(BASE, d, null) });
  ok('[4] 일정표 = 목 A · 금 B · 월 B · 화 C', schedule.days.map(d => d.date.slice(5) + d.optKey).join(' ') === '01-07A 01-08B 01-11B 01-12C', schedule.days);
  const seq = (sold, now, { closed = [], today = {} } = {}) => {
    const t = new Date(Date.parse(now) + 9 * 3600000).toISOString().slice(0, 10);
    const counts = new Map(Object.entries(sold).map(([k, v]) => [k, { submitted: v, todaySubmitted: today[k] || 0 }]));
    const caps = S.optionCapsFromViews(S.computeOptionViews(rows(closed), counts, null, { sequential: schedule, today: t }));
    const all = Object.values(sold).reduce((a, v) => a + v, 0);
    const td = Object.values(today).reduce((a, v) => a + v, 0);
    return run(camp, { submittedAll: all, todaySubmitted: td, submittedBeforeToday: all - td, optionCaps: caps }, now);
  };
  want('[4] 마지막 날(화) 19:00', seq({ A: 5, B: 10 }, '2027-01-12T10:00:00.000Z'), { opens: at13('2027-01-12'), quota: 5, reopens: null });
  want('[4] 가운데 날(금) 19:00 → 월', seq({ A: 5 }, FRI19), { opens: at13('2027-01-08'), quota: 5, reopens: at13('2027-01-11') });
  want('[4] 모집 중 오늘 상품이 참(금 14:00) → 월', seq({ A: 5, B: 5 }, FRI14, { today: { B: 5 } }), { opens: at13('2027-01-08'), quota: 5, reopens: at13('2027-01-11') });
  want('[4] 다음 날 상품(B)이 다 팔림 → 화(C)', seq({ A: 5, B: 10 }, FRI19), { opens: at13('2027-01-08'), quota: 0, reopens: at13('2027-01-12') });
  want('[4] 남은 날이 마감 상품뿐', seq({ A: 5, B: 5 }, '2027-01-11T10:00:00.000Z', { closed: ['C'] }), { opens: at13('2027-01-11'), quota: 5, reopens: null });
  want('[4] 남은 날이 다 팔린 상품뿐', seq({ A: 5, B: 5, C: 5 }, '2027-01-11T10:00:00.000Z'), { opens: at13('2027-01-11'), quota: 5, reopens: null });
}

console.log('\n[5] 일반 공고 = 종전');
want('[5] 주말 제외 · 금 19:00 → 월', run({}, {}, FRI19), { opens: at13('2027-01-08'), quota: 5, reopens: at13('2027-01-11') });
want('[5] 주말 포함 · 금 19:00 → 토', run({ skip_weekends: false }, {}, FRI19), { opens: at13('2027-01-08'), quota: 5, reopens: at13('2027-01-09') });

console.log('\n[6] 화면(진짜 상태엔진 결과 → 진짜 그리기 코드)');
{
  const el = () => ({ style: {}, appendChild() {}, setAttribute() {} });
  const world = nowIso => {
    const sb = { window: { addEventListener() {} }, console, setTimeout, API_BASE_URL: '',
      document: { head: el(), body: el(), createElement: el, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} } };
    vm.createContext(sb); vm.runInContext(read('../frontend/js/campaign-cards.js'), sb);
    sb.window.CampCards.setServerNow(nowIso); return sb.window.CampCards;
  };
  const html = read('../frontend/campaign.html');
  const i = html.indexOf("const jb = $('joinBtn');"), j = html.indexOf('// 🧾 결정 485', i);
  const foot = (c, nowIso) => { const els = {}; vm.runInNewContext(`(() => { ${html.slice(i, j)} })()`, { $: id => (els[id] = els[id] || {}), c, CampCards: world(nowIso) }); return els.preFootNote.textContent; };
  const view = (c, st) => ({ ...BASE, title: 'T', ...c, ...st, reopensAt: st.reopensAt || null });   // 공개 뷰와 같은 모양
  const cards = (c, nowIso) => [['리뷰어', undefined], ['직원', { admin: true }]].map(([who, o]) => [who, world(nowIso).cardHtml(c, o)]);
  const silent = (label, c, nowIso) => {
    ok(`[6] ${label} — 상세 아래 글이 비어 있다`, foot(c, nowIso) === '', foot(c, nowIso));
    for (const [who, h] of cards(c, nowIso)) {
      ok(`[6] ${label} — ${who} 카드: 「오늘 마감」만(내일·다시 오픈·카운트다운·빈 안내 줄 없음)`,
        /오늘 마감/.test(h) && !/내일/.test(h) && !/다시 오픈/.test(h) && !/data-camp-countdown/.test(h) && !/<div class="pnote"><\/div>/.test(h));
    }
  };
  silent('작업표 마지막 날', view({}, c1Last), FRI19);
  silent('총원 충족', view({}, c2Full), THU19);
  {
    const c = view({ window_start: null, window_end: null }, run({ window_start: null, window_end: null }, FULL, THU19));
    const h = world(THU19).cardHtml({ ...c, state: 'daily_done' }, { admin: true });
    ok('[6] 종일 공고 · reopensAt null — 직원 카드에 「내일」 없음', c.reopensAt === null && !/내일/.test(h), [c.state, c.reopensAt]);
  }
  const old = view({}, c1Last); delete old.reopensAt;   // 옛 서버 = 값 자체가 없음
  ok('[6] 옛 서버 — 상세는 종전 「내일 13:00 다시 오픈돼요」', foot(old, FRI19) === '내일 13:00 다시 오픈돼요', foot(old, FRI19));
  ok('[6] 옛 서버 — 리뷰어 카드는 종전 「내일 13:00 오픈」', /<div class="pnote">내일 13:00 오픈<\/div>/.test(world(FRI19).cardHtml(old)));
  const real = view({}, run({}, {}, FRI19));
  ok('[6] 다시 여는 날이 있으면 날짜를 말한다(상세)', foot(real, FRI19) === '1/11(월) 13:00 다시 오픈돼요', foot(real, FRI19));
  for (const [who, h] of cards(real, FRI19)) {
    ok(`[6] 다시 여는 날이 있으면 날짜를 말한다(${who} 카드)`, /data-camp-countdown="2027-01-11T04:00:00.000Z"/.test(h) && /1\/11\(월\) 13:00 다시 오픈/.test(h));
  }
}

console.log('\n[7] _willResume 은 종전과 같은 답');
{
  const route = read('src/routes/campaign.routes.js');
  const x = route.indexOf('function _willResume('), y = route.indexOf('* 「오늘 마감」 선택지', x);
  const ctx = { ...S };
  vm.createContext(ctx);
  vm.runInContext(route.slice(x, route.lastIndexOf('/**', y)) + ';this.fn = _willResume', ctx);
  const R = { date: '2027-01-11' }, OPEN = { state: 'open' };
  const cases = [
    ['재개일 없음', {}, OPEN, null, false],
    ['닫힌 공고', {}, { state: 'closed' }, R, false],
    ['soft_full', {}, { state: 'soft_full' }, R, false],
    ['99/100', { submittedAll: 99 }, OPEN, R, true],
    ['100/100', { submittedAll: 100 }, OPEN, R, false],
    ['홀드 포함 100', { submittedAll: 99, activeHolds: 1 }, OPEN, R, false],
    ['표 기준 주문 100', LINKED, OPEN, R, false],
    ['예약 남은 자리 0', { bookingFree: 0 }, OPEN, R, false],
    ['예약 남은 자리 1', { bookingFree: 1 }, OPEN, R, true],
    ['남은 영수증 0', { receiptFree: 0 }, OPEN, R, false],
    ['남은 영수증 1', { receiptFree: 1 }, OPEN, R, true],
  ];
  for (const [label, cnt, st, resume, exp] of cases) {
    const got = ctx.fn(BASE, { ...Z, ...cnt }, st, resume, null);
    ok(`[7] ${label} → ${exp}`, got === exp, got);
  }
  ok('[7] 재료 없음(counts null) → true', ctx.fn(BASE, null, OPEN, R, null) === true);
  ok('[7] 자리 판정은 seatsExhausted 한 곳(라우트에 사본 없음)', typeof S.seatsExhausted === 'function'
    && /seatsExhausted\(row, counts, schedule\)/.test(route.slice(x, y)) && !/bookingFree|receiptFree|totalQuotaUsage/.test(route.slice(x, route.lastIndexOf('/**', y))));
}

console.log(failed ? `\ncampaignNoFalseReopen: FAILED (${failed}/${n})` : `\ncampaignNoFalseReopen: passed (${n})`);
process.exit(failed ? 1 : 0);
