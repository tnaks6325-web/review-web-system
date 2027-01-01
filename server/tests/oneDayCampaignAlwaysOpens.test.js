/**
 * oneDayCampaignAlwaysOpens.test.js — 하루짜리 작업은 주말 제외여도 정한 날짜·시간에 열린다 (결정 531).
 *
 * 사고(2026-12-25 성탄절 골드박스): 총 300 · 하루 300 · 시작 12/25 · 07:00~09:00 · 「주말 제외」 공고가
 *   「공휴일 미게시 · 12/28(월) 재개」로 닫혔고, 작업표 300줄도 등록 때부터 12/28 에 깔려 있었다.
 *
 * 고정하는 것
 *   ① 하루짜리(총 모집 ≤ 하루 인원)의 **시작일 하루만** 쉬는 날 판정에서 뺀다 — 여러 날 작업·시작일 뒤 주말은 종전 그대로(결정 172)
 *   ② 시작일 전 카드·당일 상태·예상 인원·이월·순차진행이 같은 판정을 탄다
 *   ③ 작업표 구매 날짜도 그날에 깔린다 · 오더 휴무일로 직접 적은 날은 존중
 *   ④ 조절 창이 그날을 휴무로 그리거나 「0명으로 확정」을 권하지 않는다(날짜는 서버가 준 값)
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const read = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
let failed = 0, n = 0;
const ok = (msg, cond, got) => { n++; if (cond) return console.log(`  ✓ ${msg}`); failed++; console.log(`  ✗ ${msg}`, got === undefined ? '' : JSON.stringify(got)); };

const wk = require('../src/services/campaignWeekend.service');
const cs = require('../src/services/campaignState.service');
const wp = require('../src/utils/worktablePlan');

const kst = s => new Date(`${s}+09:00`);
const GOLD = o => ({ id: 'c1', status: 'active', participation_mode: true, recruit_total: 300, daily_limit: 300, start_date: '2026-12-25',
  window_start: '07:00:00', window_end: '09:00:00', close_buffer_min: 10, skip_weekends: true, carry_mode: 'auto', ...o });
const CNT = o => ({ todaySubmitted: 0, submittedBeforeToday: 0, submittedAll: 0, activeHolds: 0, plans: null, ...o });

console.log('\n[1] 판정');
ok('★★ 하루짜리 — 시작일이 공휴일(12/25)이어도 닫지 않는다', wk.closedKindOn(GOLD(), '2026-12-25') === null, wk.closedKindOn(GOLD(), '2026-12-25'));
ok('★★ 하루짜리 — 시작일이 토·일이어도 닫지 않는다', ['2026-12-26', '2026-12-27'].every(d => !wk.isWeekendClosedOn(GOLD({ start_date: d }), d)));
ok('총 모집이 하루 인원보다 적어도 하루짜리다', !wk.isWeekendClosedOn(GOLD({ recruit_total: 200 }), '2026-12-25'));
ok('DB 의 날짜 값(Date)도 읽는다', !wk.isWeekendClosedOn(GOLD({ start_date: new Date('2026-12-25T00:00:00Z') }), '2026-12-25'));
ok('★★ 시작일이 아닌 주말·공휴일은 종전대로 닫는다', wk.closedKindOn(GOLD(), '2026-12-26') === 'weekend' && wk.closedKindOn(GOLD({ start_date: '2026-12-24' }), '2026-12-25') === 'holiday');
ok('★★ 여러 날 작업은 시작일이 공휴일이어도 종전대로 닫는다', wk.closedKindOn(GOLD({ daily_limit: 100 }), '2026-12-25') === 'holiday');
ok('★ 인원·시작일을 모르면 하루짜리로 단정하지 않는다', [{ daily_limit: 0 }, { recruit_total: 0 }, { daily_limit: null }, { start_date: null }].every(o => wk.closedKindOn(GOLD(o), '2026-12-25') === 'holiday'));
ok('주말 포함 공고는 그대로', wk.oneDayOpenDate && wk.closedKindOn(GOLD({ skip_weekends: false }), '2026-12-26') === null);

console.log('\n[2] 모집 화면·신청 관문이 보는 상태');
{
  const at = (t, o, c) => ({ w: wk.weekendPublicationState(GOLD(o), kst(t), (c && c.plans) || null), s: cs.computeCampaignState(GOLD(o), CNT(c), kst(t), null) });
  const early = at('2026-12-25T00:12:00'), open = at('2026-12-25T07:00:30'), late = at('2026-12-25T09:30:00');
  ok('★★ 당일 0시 12분 — 「공휴일 미게시」가 아니라 오픈 전', !early.w.blocked && early.s.state === 'preopen', [early.w, early.s.state]);
  ok('★★ 여는 시각 = 12/25 07:00', early.s.opensAt && new Date(early.s.opensAt).getTime() === kst('2026-12-25T07:00:00').getTime(), early.s.opensAt);
  ok('★★ 07:00 에 300명으로 열린다', !open.w.blocked && open.s.state === 'open' && Number(open.s.dailyQuota) === 300, [open.w, open.s.state, open.s.dailyQuota]);
  ok('신청 시간이 끝나면 종전대로 닫힌다', late.s.state !== 'open', late.s.state);
  const before = at('2026-12-24T12:00:00');
  ok('전날 — 12/25 07:00 오픈으로 보인다', before.s.state === 'preopen' && new Date(before.s.opensAt).getTime() === kst('2026-12-25T07:00:00').getTime(), before.s.opensAt);
  const zero = at('2026-12-25T07:30:00', {}, { plans: { '2026-12-25': 0 } });
  ok('★ 사람이 그날을 0명으로 정했으면 열리지 않는다', zero.s.state !== 'open', zero.s.state);
  const next = at('2026-12-26T07:30:00');
  ok('★ 다 못 채운 다음 날(토)은 종전대로 닫힌다', next.w.blocked && next.w.resumesOn === '2026-12-28', next.w);
  const many = at('2026-12-25T07:30:00', { daily_limit: 100 });
  ok('★★ 여러 날 작업의 「공휴일 미게시 · 12/28(월) 재개」는 그대로', many.w.blocked && /공휴일\(성탄절\) 미게시 · 12\/28\(월\) 재개/.test(many.w.message), many.w);
}

console.log('\n[3] 예상 인원 · 이월');
{
  const pj = cs.projectDailyQuotas(GOLD(), CNT(), { now: kst('2026-12-17T12:00:00'), maxDays: 60 });
  ok('★★ 예상 인원 — 12/25 에 300명, 끝나는 날도 12/25(작업표 날짜 맞추기의 재료)', pj && pj.endDate === '2026-12-25' && pj.days[0].quota === 300 && pj.days[0].closed === false, pj && pj.days.slice(0, 4));
  const short = cs.pendingCarry(GOLD(), CNT({ submittedAll: 100, submittedBeforeToday: 100, carry: { startDate: '2026-12-01', submittedSince: 100 } }), '2026-12-28', { startDate: '2026-12-01', submittedSince: 100 });
  ok('12/25 에 200명을 못 채우면 미달 200명으로 남는다', short === 200, short);
}

console.log('\n[4] 작업표 구매 날짜');
{
  const dd = o => wp.distributeDates({ total: 300, daily: 300, startDate: '2026-12-25', skipWeekends: true, ...o }).days.map(d => d.date + ':' + d.count).join();
  ok('★★ 하루짜리 300줄이 12/25 에 깔린다(종전 12/28)', dd() === '2026-12-25:300', dd());
  ok('토요일 시작도 그날', dd({ startDate: '2026-12-26' }) === '2026-12-26:300');
  ok('★★ 여러 날 작업은 종전대로 공휴일·주말을 건너뛴다', dd({ daily: 100 }) === '2026-12-28:100,2026-12-29:100,2026-12-30:100', dd({ daily: 100 }));
  ok('★ 오더 휴무일로 직접 적은 날은 존중한다', dd({ holidays: ['2026-12-25'] }) === '2026-12-28:300', dd({ holidays: ['2026-12-25'] }));
  const caps = new Map([['A', 100], ['B', 200]]), rowOptions = [...Array(100).fill('A'), ...Array(200).fill('B')];
  const ar = d => wp.arrangeByOptionDaily({ rowOptions, caps, daily: d, startDate: '2026-12-25', skipWeekends: true });
  ok('★ 상품이 둘 이상인 하루짜리도 12/25', ar(300).days.map(d => d.date + ':' + d.count).join() === '2026-12-25:300', ar(300).days);
  ok('상품이 둘 이상인 여러 날 작업은 종전대로', ar(150).days[0].date === '2026-12-28', ar(150).days);
  const wo = o => ({ id: 'w', title: 't', recruit_count: 300, daily_count: 300, start_date: '2026-12-25', skip_weekends: true, purchase_channel: '쿠팡', product_options_json: '[]', ...o });
  const plan = o => wp.buildWorktablePlan({ workOrder: wo(o), template: { columns: ['번호', '구매일자', '주문자', '리뷰캡처', '비고'].map(name => ({ name })) } });
  ok('★★ 오더 접수로 만드는 작업표도 12/25', plan().dates.map(d => d.date).join() === '2026-12-25', plan().dates);
  ok('★ 주말 여부를 안 정한 오더(기본 = 제외)도 같다', plan({ skip_weekends: null }).dates.map(d => d.date).join() === '2026-12-25');
}

console.log('\n[5] 배선');
{
  const st = read('src/services/campaignState.service.js');
  const seq = st.slice(st.indexOf('async function _loadSequentialSchedules('), st.indexOf('async function loadSequentialSchedule('));
  ok('★ 순차진행 일정표도 총 모집을 읽어 같은 판정을 탄다', /AS start_date, skip_weekends, daily_limit, recruit_total/.test(seq));
  ok('★ 조절 창에 날짜를 서버가 준다(화면 재판정 0)', /oneDayOpenDate: oneDayOpenDate\(camp\)/.test(read('src/services/campaignPlan.service.js'))
    && !/recruitTotal\) ?<= ?.*defaultDaily/.test(read('../frontend/js/campaign-daily-plan.js')));
}

(async () => {
  console.log('\n[6] 조절 창');
  const el = () => ({ style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, appendChild() {}, setAttribute() {}, removeAttribute() {}, addEventListener() {},
    getBoundingClientRect: () => ({}), querySelector: () => null, querySelectorAll: () => [], insertAdjacentHTML() {}, remove() {}, contains: () => true, innerHTML: '', textContent: '' });
  const BODY = el();
  const win = { location: { hostname: 'x' }, addEventListener() {}, confirm: () => true, sessionStorage: { getItem: () => null, setItem() {} }, localStorage: { getItem: () => null } };
  const doc = { head: el(), body: el(), createElement: () => el(), getElementById: id => (id === 'cdpBody' ? BODY : el()), querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
  let ov = null;
  const sb = { window: win, document: doc, console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, sessionStorage: win.sessionStorage, localStorage: win.localStorage,
    fetch: async () => ({ ok: true, json: async () => Object.assign({ ok: true }, ov) }) };
  sb.globalThis = sb; win.document = doc; vm.createContext(sb);
  vm.runInContext(read('../frontend/js/campaign-daily-plan.js'), sb, { filename: 'campaign-daily-plan.js' });
  const OV = o => ({ campaignId: 'c1', title: 'T', status: 'active', defaultDaily: 300, recruitTotal: 300, skipWeekends: true, startDate: '2026-12-25', today: '2026-12-25', planEnabled: true,
    carryMode: 'auto', carryHeld: null, carryAppliedSum: 0, carryPending: 0, todaySubmitted: 0, todayNaturalQuota: 300, scheduleDriven: false, scheduleDates: null, worktableLinked: true,
    worktableDates: [{ date: '2026-12-25', slots: 300, filled: 0 }], plans: [], byDateSubmitted: {}, todayUsed: 0, submittedAll: 0, rounds: [], roundsTotal: 0, roundsDrift: false, events: [], ...o });
  ov = OV({ oneDayOpenDate: '2026-12-25' }); await sb.window.CampaignDailyPlan.open('c1');
  ok('★★ 「공휴일 1일을 0명으로 확정하세요」를 권하지 않는다', !/0명으로 확정하세요/.test(BODY.innerHTML));
  ok('★★ 그날을 휴무가 아니라 「모집 오픈」으로 그린다', /12\/25[\s\S]{0,400}?모집 오픈/.test(BODY.innerHTML) && !/>휴무</.test(BODY.innerHTML));
  ov = OV(); await sb.window.CampaignDailyPlan.open('c1');
  ok('★ 옛 서버(날짜를 안 줌)면 종전 화면 그대로', /공휴일 1일<\/b>을 0명으로 확정하세요/.test(BODY.innerHTML));

  if (failed) { console.log(`\noneDayCampaignAlwaysOpens: FAILED (${failed}/${n})`); process.exit(1); }
  console.log(`\noneDayCampaignAlwaysOpens: ${n} passed`);
})().catch(e => { console.error(e); process.exit(1); });
