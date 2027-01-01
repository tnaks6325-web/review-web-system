/**
 * campaignReopenWeekend.test.js — 카드 "다시 오픈" 날짜가 실제로 열리는 날을 가리키는지 고정.
 *
 * 신고(2026-08-21): 주말 제외 공고가 금요일에 정원을 채우면 썸네일이 `8/22(토) 다시 오픈`이라
 *   말하고, 정작 토요일에는 apply 가 막혀 문구가 `주말 미게시 · 월요일 재개`로 뒤집혔다.
 *   원인 = `_reopenIso()` 가 시트 일정이 없으면 **무조건 내일**을 돌려줬다(주말·0명 조절 미참조).
 *
 * ★★ 이 가드가 고정하는 불변식
 *   ① "다시 오픈" 날짜는 **apply 게이트와 같은 판정**(isWeekendClosedOn)으로 주말을 건너뛴다.
 *   ② 0명 조절(095)한 날도 건너뛴다 — 그날은 열리지 않는다는 뜻이므로.
 *   ③ 못 찾으면 **첫 후보(종전 동작)** 로 접는다 — 카운트다운을 빈 값으로 두지 않는다.
 *   ④ "무조건 내일"로 되돌리는 헬퍼(kstTomorrowStr)는 되살리지 않는다.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');

let failed = 0;
function ok(msg, cond) {
  if (cond) { console.log(`  ✓ ${msg}`); return; }
  failed++; console.log(`  ✗ ${msg}`);
}

const state = require('../src/services/campaignState.service');
const { weekendPublicationState, isWeekendClosedOn } = require('../src/services/campaignWeekend.service');
const { nextOpenDate, nextOpenAt, openMinutesFor, computeCampaignState } = state;

const FRI = '2026-08-21';   // 금
const SAT = '2026-08-22';
const SUN = '2026-08-23';
const MON = '2026-08-24';

/* ── [1] 주말 판정 단일 출처 ───────────────────────────────── */
console.log('\n[1] 주말 판정 단일 출처');
{
  const src = read('src/services/campaignState.service.js');
  ok('★★ 상태엔진이 게시 차단과 같은 함수를 쓴다(isWeekendClosedOn require — 판정 사본 0)',
    /require\('\.\/campaignWeekend\.service'\)/.test(src) && /isWeekendClosedOn\(c, d, plans\)/.test(src));
  ok('★ "무조건 내일" 헬퍼(kstTomorrowStr) 부재 — 되살리면 신고 건이 그대로 재현된다',
    !/kstTomorrowStr/.test(src));
  ok('주말 판정과 게시 차단이 같은 날짜에 대해 어긋나지 않는다(토요일)',
    isWeekendClosedOn({ skip_weekends: true }, SAT) === true
    && weekendPublicationState({ skip_weekends: true }, new Date('2026-08-21T15:00:00.000Z')).blocked === true);
  ok('주말 포함 공고는 어떤 날짜도 주말로 닫지 않는다',
    [SAT, SUN, MON].every(d => isWeekendClosedOn({ skip_weekends: false }, d) === false));
  ok('★ 형식 밖 날짜는 막지 않는다(모른다고 날짜를 건너뛰지 않는다)',
    isWeekendClosedOn({ skip_weekends: true }, '') === false
    && isWeekendClosedOn({ skip_weekends: true }, '2026-08') === false);
}

/* ── [2] nextOpenDate 순수함수 ─────────────────────────────── */
console.log('\n[2] 다음 오픈일 판정');
{
  const incl = { skip_weekends: false };
  const excl = { skip_weekends: true };
  ok('주말 포함 · 금요일 → 토요일(종전 동작 불변)', nextOpenDate(incl, FRI, null, null) === SAT);
  ok('★★ 주말 제외 · 금요일 → 월요일(신고 건)', nextOpenDate(excl, FRI, null, null) === MON);
  ok('주말 제외 · 토요일 → 월요일', nextOpenDate(excl, SAT, null, null) === MON);
  ok('주말 제외 · 일요일 → 월요일', nextOpenDate(excl, SUN, null, null) === MON);
  ok('★ 0명 조절한 날은 건너뛴다(095 — 그날은 안 연다)',
    nextOpenDate(incl, FRI, null, { [SAT]: 0 }) === SUN);
  ok('★ 1명 이상 조절은 건너뛰지 않는다(완화 금지 — 사람이 정한 인원)',
    nextOpenDate(incl, FRI, null, { [SAT]: 1 }) === SAT);
  ok('주말·0명 조절이 겹쳐도 첫 열리는 날을 찾는다',
    nextOpenDate(excl, FRI, null, { [MON]: 0 }) === '2026-08-25');
  ok('★★ 앞으로 전부 막혀 있으면 첫 후보로 접는다(빈 값 금지)',
    (() => {
      const plans = {};
      for (let i = 1; i <= 90; i++) plans[state.addIsoDays(FRI, i)] = 0;
      return nextOpenDate(incl, FRI, null, plans) === SAT;
    })());
  ok('★ 시트 일정이 있으면 진행일만 훑고, 그중 주말도 건너뛴다',
    nextOpenDate(excl, FRI, { dates: [{ date: SAT, slots: 3 }, { date: MON, slots: 3 }] }, null) === MON);
  ok('시트 일정에 다음 진행일이 없으면 null(종전 nextWorkDate 계약)',
    nextOpenDate(excl, FRI, { dates: [{ date: FRI, slots: 3 }] }, null) === null);
}

/* ── [3] 오픈 시각 단일 출처 ───────────────────────────────── */
console.log('\n[3] 오픈 시각');
{
  ok('자율주문(시간창 없음) = 그날 KST 자정', openMinutesFor({}) === 0);
  ok('시간창 있으면 window_start', openMinutesFor({ window_start: '09:00', window_end: '18:00' }) === 540);
  const r = nextOpenAt({ skip_weekends: true, window_start: '09:00', window_end: '18:00' },
    { plans: null }, new Date('2026-08-21T05:00:00.000Z'), null);
  ok('★ nextOpenAt = { date, iso } — 월요일 09:00 KST',
    r && r.date === MON && r.iso === '2026-08-24T00:00:00.000Z');
}

/* ── [4] 상태엔진 실행 ─────────────────────────────────────── */
console.log('\n[4] 상태엔진 실행(금일 마감 카드)');
{
  const base = {
    id: 'c1', status: 'active', participation_mode: true,
    daily_limit: 5, recruit_total: 100, window_start: '09:00', window_end: '18:00',
  };
  const counts = { activeHolds: 0, todayActiveHolds: 0, submittedAll: 5, todaySubmitted: 5, submittedBeforeToday: 0 };
  const now = new Date('2026-08-21T05:00:00.000Z');   // 금 14:00 KST

  const incl = computeCampaignState({ ...base, skip_weekends: false }, counts, now, null);
  ok('주말 포함 공고는 종전대로 토요일 오픈을 가리킨다',
    incl.state === 'daily_done' && incl.reopensAt === '2026-08-22T00:00:00.000Z');

  const excl = computeCampaignState({ ...base, skip_weekends: true }, counts, now, null);
  ok('★★ 주말 제외 공고는 월요일 오픈을 가리킨다(신고 건 수정)',
    excl.state === 'daily_done' && excl.reopensAt === '2026-08-24T00:00:00.000Z');

  const allDay = computeCampaignState({ ...base, skip_weekends: true, window_start: null, window_end: null },
    counts, now, null);
  ok('★ 자율주문 공고도 월요일 KST 자정을 가리킨다',
    allDay.reopensAt === '2026-08-23T15:00:00.000Z');

  const planned = computeCampaignState({ ...base, skip_weekends: false }, { ...counts, plans: { [SAT]: 0 } }, now, null);
  ok('★ 내일이 0명 조절이면 그 다음 날을 가리킨다',
    planned.reopensAt === '2026-08-23T00:00:00.000Z');
}

/* ── [4-2] 시작일 전 카드 — 「오픈 예정」도 실제로 열리는 첫날 ─────────── */
console.log('\n[4-2] 시작일 전(오픈 예정)');
{
  // 총 9 · 하루 6 · 토요일 시작 = 여러 날 작업(하루짜리 예외 531 아님)
  const base = { id: 'c1', status: 'active', participation_mode: true, daily_limit: 6, recruit_total: 9,
    window_start: '13:00', window_end: '18:00', start_date: SAT, skip_weekends: true };
  const zero = { activeHolds: 0, todayActiveHolds: 0, submittedAll: 0, todaySubmitted: 0, submittedBeforeToday: 0 };
  const now = new Date('2026-08-21T05:00:00.000Z');   // 금 14:00 KST
  const at = (o, c, sch) => computeCampaignState({ ...base, ...o }, { ...zero, ...c }, now, sch || null);
  const MON13 = '2026-08-24T04:00:00.000Z', SAT13 = '2026-08-22T04:00:00.000Z';

  const r = at();
  ok('★★ 주말 제외 · 토요일 시작 → 전날(금)부터 월요일 오픈 예정', r.state === 'preopen' && r.opensAt === MON13);
  ok('★★ 전날 카드가 말한 날 = 당일 「재개」가 말하는 날',
    weekendPublicationState(base, new Date('2026-08-22T05:00:00.000Z')).resumesOn === MON);
  ok('★ startDate 는 저장된 시작일 그대로(Q&A 시작 전 판정·조절 창이 읽는다)', r.startDate === SAT);
  ok('주말 포함 → 종전대로 토요일', at({ skip_weekends: false }).opensAt === SAT13);
  ok('★★ 하루짜리(531) → 토요일 그대로', at({ recruit_total: 6 }).opensAt === SAT13);
  ok('★★ 「그날도 모집」(one_day_open_date) → 토요일 그대로', at({ one_day_open_date: SAT }).opensAt === SAT13);
  ok('★ 토요일에 인원을 따로 정했으면 토요일 그대로', at({}, { plans: { [SAT]: 3 } }).opensAt === SAT13);
  ok('시작일을 0명으로 정했으면 다음 여는 날', at({ skip_weekends: false }, { plans: { [SAT]: 0 } }).opensAt === '2026-08-23T04:00:00.000Z');
  ok('평일 시작은 그대로', at({ start_date: MON }).opensAt === MON13);
  ok('공휴일 시작(9/24 목 추석 연휴) → 연휴·주말 뒤 월요일',
    computeCampaignState({ ...base, start_date: '2026-09-24' }, zero, new Date('2026-09-23T05:00:00.000Z'), null).opensAt === '2026-09-28T04:00:00.000Z');
  ok('자율주문 → 월요일 KST 자정', at({ window_start: null, window_end: null }).opensAt === '2026-08-23T15:00:00.000Z');
  ok('시트 일정 공고 → 진행일 중 처음 여는 날',
    at({}, {}, { ok: true, dates: [{ date: SAT, slots: 3 }, { date: '2026-08-25', slots: 3 }], byDate: { [SAT]: 3, '2026-08-25': 3 },
      firstDate: SAT, lastDate: '2026-08-25', totalSlots: 6 }).opensAt === '2026-08-25T04:00:00.000Z');
}

/* ── [5] 카드 투영 배선 ────────────────────────────────────── */
console.log('\n[5] 카드 투영(라우트)');
{
  const route = read('src/routes/campaign.routes.js');
  ok('★ 주말 재개일은 apply 게이트와 같은 판정(nextOpenAt)으로 계산한다',
    /function _weekendResume/.test(route) && /nextOpenAt\(row, counts, now, schedule\)/.test(route));
  ok('공개 뷰 두 분기 모두 resumesAt 을 싣는다(레거시·참여형)',
    (route.match(/resumesAt: resume \? resume\.iso : null/g) || []).length >= 2);
  ok('★ 계산 실패는 정책값(다음 월요일)으로 접는다 — 빈 값 금지',
    (route.match(/resume \? resume\.date : weekend\.resumesOn/g) || []).length >= 2);
  ok('★★ 관리자 목록도 주말 미게시를 그대로 보여준다(종전엔 공개 목록에만 적용)',
    /state: _weekend\.blocked \? 'weekend_unpublished' : st\.state/.test(route)
    && /resumesAt: _resume \? _resume\.iso : null/.test(route));
}

/* ── [6] 카드 렌더 실행 ────────────────────────────────────── */
console.log('\n[6] 카드 렌더 실행');
{
  const el = () => ({ style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} },
    appendChild() {}, setAttribute() {}, removeAttribute() {}, addEventListener() {},
    getBoundingClientRect: () => ({}), querySelector: () => null, querySelectorAll: () => [],
    insertAdjacentHTML() {}, remove() {}, contains: () => true, innerHTML: '', textContent: '' });
  const win = { location: { hostname: 'x' }, addEventListener() {},
    sessionStorage: { getItem: () => null }, localStorage: { getItem: () => null }, confirm: () => true };
  const doc = { head: el(), body: el(), createElement: () => el(), getElementById: () => null,
    querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
  const sb = { window: win, document: doc, console: { log() {}, warn() {}, error() {} }, setTimeout,
    fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }), API_BASE_URL: '' };
  sb.globalThis = sb; win.document = doc;
  vm.createContext(sb);
  vm.runInContext(read('../frontend/js/campaign-cards.js'), sb, { filename: 'campaign-cards.js' });
  const CC = sb.window.CampCards;
  CC.setServerNow(new Date('2026-08-21T05:00:00.000Z').toISOString());

  const base = { id: 'c1', title: 'T', participation_mode: true, status: 'active',
    dailyQuota: 5, todayCount: 5 };

  const daily = CC.cardHtml({ ...base, state: 'daily_done', reopensAt: '2026-08-24T00:00:00.000Z' });
  ok('★★ 금일마감 썸네일이 서버가 준 재오픈일을 그대로 센다',
    /data-camp-countdown="2026-08-24T00:00:00.000Z"/.test(daily) && /다시 오픈/.test(daily));
  ok('★ 푸터도 "내일"을 박지 않고 실제 재오픈일을 말한다',
    /8\/24\(월\)/.test(daily) && !/내일/.test(daily));
  ok('★ 썸네일 문구에 "오픈"이 두 번 찍히지 않는다(_fmtOpenWhen 조각 사용)',
    /8\/24\(월\)(?: \d{2}:\d{2})? 다시 오픈/.test(daily) && !/오픈 다시 오픈/.test(daily));

  const wk = CC.cardHtml({ ...base, state: 'weekend_unpublished', stateReason: 'weekend_unpublished',
    stateMessage: '주말 미게시 · 월요일 재개', resumesOn: MON, resumesAt: '2026-08-24T00:00:00.000Z' });
  ok('★★ 주말 미게시 카드에도 썸네일 카운트다운이 있다(종전엔 오버레이가 통째로 사라졌다)',
    /주말 미게시/.test(wk) && /data-camp-countdown="2026-08-24T00:00:00.000Z"/.test(wk) && /8\/24\(월\) 재개/.test(wk));

  const wkNoIso = CC.cardHtml({ ...base, state: 'weekend_unpublished', stateReason: 'weekend_unpublished',
    stateMessage: '주말 미게시 · 월요일 재개', resumesOn: MON });
  ok('★ 재개 시각을 못 받으면(구버전 백엔드) 오버레이 없이 종전 문구만 — 0으로 꾸미지 않는다',
    !/data-camp-countdown/.test(wkNoIso) && /주말 미게시/.test(wkNoIso));

  const order = CC.sortByAvailability([
    { id: 'a', state: 'weekend_unpublished' }, { id: 'b', state: 'open' },
  ]).map(x => x.id).join(',');
  /* ★ 등급을 매기지 않으면 기본값 1(=곧 열림)이라 **오늘 마감 카드보다 위로** 올라온다 —
     open 과의 비교만으로는 그 회귀를 못 잡는다(변이시험 실측). 같은 등급(2)끼리는 안정 정렬. */
  const order2 = CC.sortByAvailability([
    { id: 'd', state: 'daily_done' }, { id: 'w', state: 'weekend_unpublished' },
  ]).map(x => x.id).join(',');
  ok('★ 주말 미게시 카드는 모집중 카드 위로 올라오지 않는다', order === 'b,a');
  ok('★ 오늘 마감 카드와 같은 등급 — 원래 순서를 앞지르지 않는다', order2 === 'd,w');
}

/* ── [7] 공고 상세 아래 버튼 — 쉬는 날 당일은 끝난 공고가 아니다 ───────── */
console.log('\n[7] 공고 상세 아래 버튼');
{
  const html = read('../frontend/campaign.html');
  const i = html.indexOf("const jb = $('joinBtn');"), j = html.indexOf('// 🧾 결정 485', i);
  ok('상세 화면의 버튼 문구 구간을 찾는다', i > 0 && j > i);
  const cards = { window: { addEventListener() {} }, document: { getElementById: () => null, addEventListener() {} }, console, setTimeout, API_BASE_URL: '' };
  vm.createContext(cards); vm.runInContext(read('../frontend/js/campaign-cards.js'), cards);
  const CampCards = cards.window.CampCards;
  const btn = c => {
    const els = {}; const $ = id => (els[id] = els[id] || {});
    vm.runInNewContext(`(() => { ${html.slice(i, j)} })()`, { $, c, CampCards });
    return els.joinBtn;
  };
  /* ★★ 「재개 예정」은 서버가 willResume=true 로 약속한 공고만 — 값이 없으면(옛 서버) 「모집 종료」 그대로 */
  const wk = { state: 'weekend_unpublished', stateReason: 'weekend_unpublished', resumesOn: MON };
  ok('★★ 옛 서버(willResume 없음) = 「모집 종료」 — 재개를 약속하지 않는다', btn(wk).textContent === '모집 종료');
  const b = btn({ ...wk, willResume: true });
  ok('★★ 쉬는 날 당일 + willResume = 「8/24(월) 재개 예정」(종전 「모집 종료」)', b.textContent === '8/24(월) 재개 예정');
  ok('★★ 버튼은 계속 꺼져 있다(신청은 여전히 막힘)', b.disabled === true);
  ok('재개일을 모르면 날짜를 지어내지 않는다(「모집 종료」)', btn({ ...wk, willResume: true, resumesOn: null }).textContent === '모집 종료');
  ok('willResume=false = 「모집 종료」', btn({ ...wk, willResume: false }).textContent === '모집 종료');
  ok('★ 진짜 끝난 공고·보관 공고는 「모집 종료」 그대로',
    btn({ state: 'closed' }).textContent === '모집 종료' && btn({ state: 'closed', stateReason: 'archived', resumesOn: MON }).textContent === '모집 종료');
  ok('모집중·오늘 마감은 그대로', btn({ state: 'open' }).textContent === '참여하기' && btn({ state: 'open' }).disabled === false
    && btn({ state: 'cutoff' }).textContent === '오늘 마감');

  /* ── [7-2] 진짜 _publicView → 진짜 버튼 코드 끝에서 끝까지 ───────────────
     서버 뷰가 「다시 연다」고 약속한 공고만 「재개 예정」이고, 시작 전 공고는 쉬는 날에도 「오픈 예정」을 지킨다. */
  const route = read('src/routes/campaign.routes.js');
  const grab = (a, b) => { const x = route.indexOf(a), y = route.indexOf(b, x); return x < 0 || y < 0 ? '' : route.slice(x, y); };
  const src = grab('const PUBLIC_FIELDS_LEGACY', '/** 결정 259: 품절 멈춤 서비스') + grab('function _pick(', '/* 작업표 기준 오늘 채움 수를');
  ok('[7-2] 진짜 _publicView·_weekendView 소스를 뽑는다', /function _publicView/.test(src) && /function _weekendView/.test(src));
  const ctx = { ...state, kstDateStr: require('../src/utils/campaignFee').kstDateStr,
    weekendPublicationState, logger: console, _optionPause: () => ({ ENABLED: true }),
    blogGuideSvc: { publicView: () => null } };
  vm.createContext(ctx);
  vm.runInContext(src + ';this.pv = _publicView', ctx);
  const Z = { activeHolds: 0, todayActiveHolds: 0, submittedAll: 0, todaySubmitted: 0, submittedBeforeToday: 0 };
  const mk = ds => ({ ok: true, dates: ds.map(d => ({ date: d, slots: 3 })), byDate: Object.fromEntries(ds.map(d => [d, 3])),
    firstDate: ds[0], lastDate: ds[ds.length - 1], totalSlots: ds.length * 3 });
  const row0 = { id: 'x', title: 't', participation_mode: true, status: 'active', daily_limit: 6, recruit_total: 20,
    start_date: '2026-08-17', skip_weekends: true, window_start: '13:00', window_end: '18:00', work_kind: 'review' };
  const run = (o, cnt, sch, day, utcHm) => {
    const v = ctx.pv({ ...row0, ...o }, { ...Z, ...cnt }, new Date(`${day || SAT}T${utcHm || '05:00'}:00Z`), sch || null);
    return { v, text: btn(v).textContent };
  };
  const eq = (msg, r, t) => ok(`${msg} → 「${t}」${r.text === t ? '' : ` (실제 「${r.text}」 · state=${r.v.state} · willResume=${r.v.willResume})`}`, r.text === t);
  eq('[7-2] 진행 중 공고 + 토요일', run({}), '8/24(월) 재개 예정');
  eq('[7-2] 시작일이 그 토요일(총 9명 · 일 6명)', run({ start_date: SAT, recruit_total: 9 }), '8/24(월) 재개 예정');
  eq('[7-2] 닫힌 공고(status closed)', run({ status: 'closed' }), '모집 종료');
  eq('[7-2] 총원이 찬 공고', run({}, { submittedAll: 20, submittedBeforeToday: 20 }), '모집 종료');
  eq('[7-2] 작업표 일정이 금요일에 끝난 공고', run({}, {}, mk(['2026-08-17', FRI])), '모집 종료');
  eq('[7-2] 작업표 일정의 마지막 날이 그 토요일', run({}, {}, mk(['2026-08-17', SAT])), '모집 종료');
  eq('[7-2] 보관 공고', run({ archived_at: '2026-08-20' }), '모집 종료');
  ok('[7-2] 진행 중 공고의 willResume 은 true', run({}).v.willResume === true);
  ok('[7-2] 보관 공고의 willResume 은 null', run({ archived_at: '2026-08-20' }).v.willResume === null);
  ok('[7-2] 닫힌 공고의 willResume 은 false(재개 날짜가 계산돼도 약속하지 않는다)', run({ status: 'closed' }).v.willResume === false);
  ok('[7-2] 총원이 찬 공고의 willResume 은 false', run({}, { submittedAll: 20, submittedBeforeToday: 20 }).v.willResume === false);
  ok('[7-2] 쉬는 날이 아니면 willResume 은 null', run({}, {}, null, FRI).v.willResume === null);
  /* ★★ 총원이 찬 공고는 모집 시간 밖(10시·19시)·0명 조절·작업표 일정 없는 날에도 재개를 약속하지 않는다
     (엔진은 시간창·휴무 판정에서 먼저 돌려보내 soft_full 에 닿지 않는다) */
  const FULL = { submittedAll: 20, submittedBeforeToday: 20 };
  for (const [hm, label] of [['01:00', '10:00 모집 전'], ['10:00', '19:00 모집 후']]) {
    const r = run({}, FULL, null, SAT, hm);
    eq(`[7-2] 총원 찬 공고 · 토 ${label}`, r, '모집 종료');
    ok(`[7-2] 총원 찬 공고 · 토 ${label} — willResume false`, r.v.willResume === false);
    const n = run({}, {}, null, SAT, hm);
    eq(`[7-2] 총원 안 찬 공고 · 토 ${label}`, n, '8/24(월) 재개 예정');
    ok(`[7-2] 총원 안 찬 공고 · 토 ${label} — willResume true`, n.v.willResume === true);
  }
  {
    const r = run({}, { ...FULL, plans: { [SAT]: 0 } });
    eq('[7-2] 총원 찬 공고 · 토요일 0명 조절', r, '모집 종료');
    ok('[7-2] 총원 찬 공고 · 토요일 0명 조절 — willResume false', r.v.willResume === false);
    eq('[7-2] 총원 안 찬 공고 · 토요일 0명 조절', run({}, { plans: { [SAT]: 0 } }), '8/24(월) 재개 예정');
  }
  {
    const sch = () => mk(['2026-08-20', FRI, MON]);   // 토요일이 없는 작업표(3자리 × 3일 = 총 9)
    const r = run({}, { submittedAll: 9, submittedBeforeToday: 9 }, sch());
    eq('[7-2] 작업표 일정 총 9 중 9명 찬 공고(토 일정 없음)', r, '모집 종료');
    ok('[7-2] 그 willResume false', r.v.willResume === false);
    eq('[7-2] 같은 작업표 일정에 3명만 찬 공고', run({}, { submittedAll: 3, submittedBeforeToday: 3 }, sch()), '8/24(월) 재개 예정');
  }
  for (const [d, label] of [[FRI, '금'], [SAT, '토'], [SUN, '일'], [MON, '월']]) {
    const r = run({ start_date: '2026-09-02' }, {}, null, d);
    eq(`[7-2] 시작일 9/2(수) 공고를 ${label}요일에 봄`, r, '9/2(수) 13:00 오픈 예정');
    ok(`[7-2] 그때 뷰 state 는 preopen (${label})`, r.v.state === 'preopen');
  }
  eq('[7-2] 시작일 일요일(8/23) 공고를 토요일에 봄', run({ start_date: SUN }), '8/24(월) 13:00 오픈 예정');
  ok('[7-2] 직원 목록도 같은 _weekendView 를 쓴다(소스)',
    /const _weekend = _weekendView\(r, now, stateCnt, st\);/.test(route) && /const weekend = _weekendView\(row, now, counts, st\);/.test(route));
}

/* ── [8] 남은 문구 — 오늘 마감 뒤 「내일」 · 끝난 공고 카드의 재개 날짜 ───────── */
console.log('\n[8] 남은 문구');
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
  const FRI19 = '2026-08-21T10:00:00.000Z', camp = { id: 'c1', status: 'active', participation_mode: true, daily_limit: 5, recruit_total: 100, window_start: '13:00', window_end: '18:00' };
  const cnt = { activeHolds: 0, todayActiveHolds: 0, submittedAll: 5, todaySubmitted: 5, submittedBeforeToday: 0 };
  const done = (o, nowIso) => foot(computeCampaignState({ ...camp, ...o }, cnt, new Date(nowIso), null), nowIso);
  ok('★★ 주말 제외 · 금요일 마감 → 「8/24(월) 13:00 다시 오픈돼요」(종전 「내일」)', done({ skip_weekends: true }, FRI19) === '8/24(월) 13:00 다시 오픈돼요');
  ok('★ 정말 내일 여는 공고는 「내일 13:00」 그대로', done({ skip_weekends: false }, FRI19) === '내일 13:00 다시 오픈돼요');
  ok('월말에도 「내일」을 맞게 센다', done({ skip_weekends: false }, '2026-08-31T10:00:00.000Z') === '내일 13:00 다시 오픈돼요');
  ok('자정 직전(KST 23:50)에도 한국 날짜로 센다', done({ skip_weekends: false }, '2026-08-20T14:50:00.000Z') === '내일 13:00 다시 오픈돼요');
  ok('옛 서버(reopensAt 없음)는 종전 문구', foot({ state: 'daily_done', opensAt: '2026-08-21T04:00:00.000Z' }, FRI19) === '내일 13:00 다시 오픈돼요');
  ok('자율주문(시각 없음)은 종전대로 말하지 않는다', done({ skip_weekends: true, window_start: null, window_end: null }, FRI19) === '');

  const CC = world('2026-08-22T05:00:00.000Z');
  const rest = { id: 'c1', title: 'T', participation_mode: true, status: 'active', state: 'weekend_unpublished', stateReason: 'weekend_unpublished',
    stateMessage: '주말 미게시 · 8/24(월) 재개', closedKind: 'weekend', resumesOn: MON, resumesAt: '2026-08-24T04:00:00.000Z', dailyQuota: 0, todayCount: 0, recruit_total: 20 };
  for (const [who, o] of [['리뷰어', undefined], ['직원', { admin: true }]]) {
    const no = CC.cardHtml({ ...rest, willResume: false }, o), yes = CC.cardHtml({ ...rest, willResume: true }, o), old = CC.cardHtml(rest, o);
    ok(`★★ ${who} 카드: 다시 열지 않는 공고는 재개 날짜·카운트다운이 없다`, !/재개/.test(no) && !/data-camp-countdown/.test(no) && !/미게시/.test(no));
    ok(`★★ ${who} 카드: 대신 「모집 종료」 리본`, /pt-ribbon closedr">모집 종료</.test(no));
    ok(`★ ${who} 카드: 다시 여는 공고·옛 서버(값 없음)는 종전 그대로`, /8\/24\(월\) 재개/.test(yes) && yes === old && !/모집 종료/.test(yes));
  }
  ok('직원 카드의 「오늘 모집」 칸도 재개를 말하지 않는다', /끝났거나 모집 인원을 모두 채운 공고입니다/.test(CC.cardHtml({ ...rest, willResume: false }, { admin: true })));
}

console.log(failed ? `\ncampaignReopenWeekend: FAILED (${failed})` : '\ncampaignReopenWeekend: passed');
process.exit(failed ? 1 : 0);
