/**
 * receiptCarry.test.js — 영수증리뷰 **모자란 건수 이어받기**(결정 538 · 사용자 확정 2026-12-28) 회귀가드
 * 실행: node tests/receiptCarry.test.js            (PGLITE_MODULE 필요 — server 폴더에서 require.resolve('@electric-sql/pglite'))
 *       RECEIPT_CARRY_NATIVE_PG_TEST=1 node …       (마지막 한 건 동시 신청을 실제 PostgreSQL 에서도 — 새 임시 클러스터를 만들고 끝나면 지운다)
 *
 * 규칙(사용자 확정):
 *  ① 총 건수 = 일정(receipt.schedule) 건수 합계(영수증 장수 아님) ② 이어받는 날 = 마지막 일정일 다음 날부터 매일(주말 포함) 총 건수가 찰 때까지
 *  ③ 하루 받는 수 = 원래 일정에서 가장 많았던 하루까지 ④ 참여만 하고 리뷰 안 낸 사람도 채운 것(scheduleTakenByDate 단일 출처)
 *  ⑤ CARRY_SINCE(2026-12-28) 앞 일정일의 미달은 이어받지 않는다(그 날은 실제 참여 수가 곧 계획) ⑥ 영수증이 떨어지면 종전처럼 막힘(receipt_full)
 *  ⑦ 이어받는 건수는 저장하지 않고 매번 계산 — 계약의 receipt.schedule 은 쓰지 않는다 · 마이그레이션 0 ⑧ RECEIPT_CARRY=0 이면 종전 그대로
 * 위험:
 *  - 일정 끝난 뒤인데 미달이 남았는데도 「일정 끝」으로 닫힌다 / 다 찼는데도 계속 열린다(초과 모집)
 *  - 이어받는 날에 한도를 넘겨 받는다(마지막 한 건을 둘이 동시에) / 영수증이 떨어졌는데 열린다
 *  - 참여 수를 못 읽는데 「0」으로 꾸며 이어받기 칸을 싣는다 / 계산 오류가 참여를 망가뜨린다(종전 일정으로 돌아가야 한다)
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let pass = 0;
const t = (name, cond, extra) => { assert(cond, name + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 600) : '')); pass++; console.log('  ✓ ' + name); };
const SERVER = path.join(__dirname, '..');
const S = p => fs.readFileSync(path.join(SERVER, p), 'utf8');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-receipt-carry-secret';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';
delete process.env.RECEIPT_CARRY;

const RS = require('../src/utils/receiptSchedule');
const st = require('../src/services/campaignState.service');
const rp = require('../src/services/receiptPool.service');
const Dd = n => `2026-12-${String(n).padStart(2, '0')}`;          // 12월 n일
const B = [[21, 3], [22, 7], [23, 4], [24, 3], [25, 3]].map(([d, c]) => ({ date: Dd(d), count: c }));   // 시안의 기본 일정(합 20 · 하루 최대 7)
const T = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [Dd(+k), v]));
const ext = p => p.days.map(x => `${+x.date.slice(8)}:${x.count}`).join(' ');
const NO_SINCE = { since: null };   // 시안의 5경우는 since 를 모르는 규칙 — 모든 날이 이어받는 대상

/* ── A) 순수 규칙 carryPlan ─────────────────────────────────────── */
console.log('\n▶ A) 순수 규칙 — carryPlan(list, takenByDate, today, {since})');
{
  t('상수: 시작일 CARRY_SINCE = 2026-12-28', RS.CARRY_SINCE === '2026-12-28');
  t('carryPlan 은 순수 함수로 내보낸다', typeof RS.carryPlan === 'function');
  let p = RS.carryPlan(B, T({ 21: 2, 22: 7, 23: 4, 24: 3 }), Dd(26), NO_SINCE);
  t('[시안1] 마지막 날 다음 날부터 모자란 4건 → 26일 4건 · 총 20 · 참여 16 · 남음 4 · 하루 최대 7 · 마지막 25 → 26', p.total === 20 && p.got === 16 && p.left === 4 && p.cap === 7 && p.last === Dd(25) && p.effectiveLast === Dd(26) && ext(p) === '26:4', p);
  p = RS.carryPlan(B, T({ 21: 2, 22: 7, 23: 4, 24: 3, 26: 1 }), Dd(27), NO_SINCE);
  t('[시안2·며칠째 계속 미달] 26일에 1건만 참여 → 남은 3건이 27일로 또 이어진다', p.left === 3 && ext(p) === '26:4 27:3' && p.effectiveLast === Dd(27), p);
  p = RS.carryPlan(B, T({ 21: 1, 22: 3, 23: 2, 24: 1, 25: 1 }), Dd(26), NO_SINCE);
  t('[시안3·하루 최대] 12건이 모자라도 하루는 최대 7건(원래 일정의 가장 많은 날)까지 · 남으면 그다음 날', p.left === 12 && ext(p) === '26:7 27:5', p);
  p = RS.carryPlan(B, T({ 21: 2, 22: 7, 23: 1 }), Dd(23), NO_SINCE);
  t('[시안4·진행 중] 오늘과 앞날 일정은 다 찬다고 보고 예상한다 → 23일 진행 중에도 26일 1건 예상', p.got === 10 && ext(p) === '26:1', p);
  p = RS.carryPlan(B, T({ 21: 3, 22: 7, 23: 4, 24: 3, 25: 3 }), Dd(26), NO_SINCE);
  t('[시안5·모두 채움] 다 채웠으면 이어받는 날 0 · 마지막 날 그대로', p.left === 0 && p.days.length === 0 && p.effectiveLast === Dd(25), p);
  p = RS.carryPlan(B, T({ 21: 2, 22: 7, 23: 4, 24: 3 }), Dd(26), NO_SINCE);
  t('날 한 칸은 {date,count,taken,state} · 오늘 = today · 앞날 = plan · 지난 날 = past', p.days[0].state === 'today' && p.days[0].taken === 0 && p.days[0].date === Dd(26));
  p = RS.carryPlan(B, T({ 21: 1, 22: 3, 23: 2, 24: 1, 25: 1 }), Dd(26), NO_SINCE);
  t('상태 칸: 오늘(26)은 today · 앞날(27)은 plan', p.days.map(x => x.state).join(',') === 'today,plan', p.days);
  p = RS.carryPlan(B, T({ 21: 2, 22: 7, 23: 4, 24: 3, 26: 1 }), Dd(27), NO_SINCE);
  t('상태 칸: 지난 날(26)은 past · 오늘(27)은 today · 지난 날 칸에 그날 참여 수(1)', p.days.map(x => x.state).join(',') === 'past,today' && p.days[0].taken === 1, p.days);

  // 휴그로센터 — 12/28 앞 일정은 이어받지 않는다(직원이 이미 손으로 더했다)
  const HU = [[21, 3], [22, 7], [23, 4], [24, 3], [25, 3], [28, 4]].map(([d, c]) => ({ date: Dd(d), count: c }));
  const HT = { 21: 2, 22: 7, 23: 4, 24: 3, 25: 0 };
  p = RS.carryPlan(HU, T(HT), Dd(28));
  t('★ [휴그로센터 · since 12/28] 총 = (12/28 앞 일정일의 실제 참여 16) + (12/28 이후 일정 4) = 20 · 12/28 오늘은 4건 다 찬다고 봄 → 이어받기 0', p.total === 20 && p.got === 16 && p.left === 4 && p.days.length === 0 && p.effectiveLast === Dd(28), p);
  p = RS.carryPlan(HU, T({ ...HT, 28: 2 }), Dd(29));
  t('★ 12/28 에 4건 중 2건만 참여 → 12/29 에 2건 이어받음(12/25 의 미달 3건은 이어받지 않는다)', p.total === 20 && p.got === 18 && p.left === 2 && ext(p) === '29:2' && p.effectiveLast === Dd(29), p);
  p = RS.carryPlan(HU, T({ ...HT, 28: 2, 29: 1 }), Dd(30));
  t('★ 12/29 에 1건만 → 남은 1건이 12/30 으로 · 29일 칸은 지난 날(참여 1)', ext(p) === '29:2 30:1' && p.days[0].state === 'past' && p.days[0].taken === 1 && p.left === 1, p);
  p = RS.carryPlan(HU, T({ ...HT, 28: 2, 29: 2 }), Dd(30));
  t('★ 12/29 에 2건 다 채움 → 이어받기 끝(남음 0 · 지난 날 12/29 한 칸만 남고 오늘 12/30 에는 열 날 없음 · 마지막 날 12/29)', p.left === 0 && p.days.length === 1 && p.days[0].date === Dd(29) && p.days[0].state === 'past' && p.days[0].taken === 2 && p.effectiveLast === Dd(29), p);
  p = RS.carryPlan(HU.slice(0, 5), T(HT), Dd(28));
  t('★ 일정이 모두 12/28 앞(since 앞)이면 이어받기 0 — 그 날들의 미달은 이어받지 않는다', p.total === 16 && p.left === 0 && p.days.length === 0 && p.effectiveLast === Dd(25), p);
  p = RS.carryPlan([{ date: Dd(28), count: 5 }, { date: Dd(29), count: 5 }], {}, Dd(30));
  t('[하루 최대 5] 12/28·29 에 아무도 안 와도 12/30 5건 + 12/31 5건(합 10) — 하루 한도 5', ext(p) === '30:5 31:5' && p.cap === 5 && p.left === 10, p);

  // 취소로 되돌아옴 — 저장하지 않고 매번 계산하므로 참여가 줄면 다시 열린다
  const list2 = [{ date: Dd(28), count: 3 }];
  const full = RS.carryPlan(list2, T({ 28: 3 }), Dd(29));
  const back = RS.carryPlan(list2, T({ 28: 2 }), Dd(29));
  t('★ [취소로 되돌아옴] 3건 다 참여 → 이어받기 0(일정 끝) / 한 명이 취소해 2건이 되면 다시 29일 1건이 열린다', full.left === 0 && full.days.length === 0 && ext(back) === '29:1' && back.left === 1, { full, back });

  // 일정 밖 참여 — 일정에 없는 날의 참여도 채운 것으로 세어 초과 모집이 없게
  p = RS.carryPlan(B, T({ 21: 3, 22: 7, 23: 4, 24: 3, 25: 3, 20: 2 }), Dd(26), NO_SINCE);
  t('★ [일정 밖 참여] 일정에 없는 날(12/20)의 참여 2건도 채운 것으로 세어 총 20 을 넘겼다 → 이어받기 0(초과 모집 없음)', p.got === 22 && p.left === 0 && p.days.length === 0, p);
  p = RS.carryPlan(B, T({ 21: 2, 22: 7, 23: 4, 24: 3, 20: 1 }), Dd(26), NO_SINCE);
  t('[일정 밖 참여] 모자란 4건 중 일정 밖 1건이 채워 → 이어받기 3건', ext(p) === '26:3' && p.left === 3, p);
  const hp = RS.carryPlan(HU, T({ ...HT, 28: 2, 26: 1 }), Dd(29));
  t('★ [일정 밖 참여 · since 뒤] 12/26(일정 밖)에 1건 → 총에는 안 들어가고 참여로만 세어 12/29 이어받기 1건', ext(hp) === '29:1' && hp.left === 1 && hp.got === 19, hp);

  // 오늘 이후 칸은 무시 · 안전 상한
  p = RS.carryPlan(B, { ...T({ 21: 2, 22: 7, 23: 4, 24: 3 }), [Dd(27)]: 9 }, Dd(26), NO_SINCE);
  t('오늘보다 뒤 날짜의 참여 칸은 무시(있을 수 없는 값을 믿지 않는다)', p.got === 16 && ext(p) === '26:4', p);
  p = RS.carryPlan(Array.from({ length: 10 }, (_, i) => ({ date: Dd(i + 1), count: 1 })), {}, '2027-12-31', { since: null, maxDays: 5 });
  t('★ 무한 반복 안전 상한(maxDays) — 오늘과 앞날은 상한까지만 만들고 멈춘다', p.days.filter(x => x.date >= '2027-12-31').length === 5 && p.effectiveLast === '2028-01-04', p.days.length);
  p = RS.carryPlan([{ date: Dd(28), count: 1 }], {}, '2028-02-02');
  t('★★ 안전 상한이 모집 마감이 되지 않는다 — 마지막 일정일에서 400일이 넘어도 자리가 남았으면 오늘 열린다', p.left === 1 && p.effectiveLast === '2028-02-02' && p.days[p.days.length - 1].state === 'today' && p.days[p.days.length - 1].count === 1, { left: p.left, last: p.effectiveLast });
  t('기본 안전 상한이 있다(숫자)', Number.isInteger(RS.CARRY_MAX_DAYS) && RS.CARRY_MAX_DAYS >= 30 && RS.CARRY_MAX_DAYS <= 1000);
  p = RS.carryPlan([], {}, Dd(30));
  t('일정이 비었으면 이어받을 것 없음(예외 없이)', p.total === 0 && p.left === 0 && p.days.length === 0 && p.last === null);
  t('일정 목록 입력을 고치지 않는다(순수)', (() => { const l = JSON.stringify(B), tk = T({ 21: 2 }), k = JSON.stringify(tk); RS.carryPlan(B, tk, Dd(26), NO_SINCE); return JSON.stringify(B) === l && JSON.stringify(tk) === k; })());

  // 스위치 · 안전한 호출(carryPlanSafe)
  t('스위치: 기본 켜짐', RS.carryEnabled() === true);
  process.env.RECEIPT_CARRY = '0';
  t('★ RECEIPT_CARRY=0 이면 꺼짐', RS.carryEnabled() === false && RS.carryPlanSafe(B, T({ 21: 2 }), Dd(26)) === null);
  delete process.env.RECEIPT_CARRY;
  t('carryPlanSafe: 참여 수가 객체가 아니면(읽지 못함) null — 모른다를 0 으로 꾸미지 않는다', RS.carryPlanSafe(B, undefined, Dd(26)) === null && RS.carryPlanSafe(B, null, Dd(26)) === null && RS.carryPlanSafe(B, 'x', Dd(26)) === null);
  const real = RS.carryPlan; RS.carryPlan = () => { throw new Error('boom'); };
  let threw = false, v; try { v = RS.carryPlanSafe(B, {}, Dd(26)); } catch (_) { threw = true; } finally { RS.carryPlan = real; }
  t('★ 계산이 예외를 던져도 carryPlanSafe 는 던지지 않고 null(= 이어받기 없는 종전 일정)', !threw && v === null);
}

/* ── B) 상태 엔진 ───────────────────────────────────────────────── */
console.log('\n▶ B) 상태 엔진 — 이어받는 날 열림 · 찼을 때 닫힘 · 다 차면 종료 · 영수증 우선 · 스위치 · 실패');
const C = { participation_mode: true, status: 'active', daily_limit: 2, recruit_total: 50, start_date: null, window_start: null, window_end: null, close_buffer_min: 10 };
const base = { activeHolds: 0, todayActiveHolds: 0, submittedAll: 0, todaySubmitted: 0, submittedBeforeToday: 0, receiptFree: 6 };
const at = (n) => new Date(`2026-12-${String(n).padStart(2, '0')}T03:00:00Z`);   // 한국 n일 정오
const HU = [[21, 3], [22, 7], [23, 4], [24, 3], [25, 3], [28, 4]].map(([d, c]) => ({ date: Dd(d), count: c }));
const HT = { 21: 2, 22: 7, 23: 4, 24: 3, 25: 0 };
const rsc = (list, taken, day, extra = {}) => ({ ...base, receiptSchedule: { list, today: Dd(day), takenToday: Number(taken[Dd(day)]) || 0, takenByDate: taken }, ...extra });
{
  const s1 = st.computeCampaignState(C, rsc(HU, T(HT), 28), at(28));
  t('[종전 불변] 12/28 오늘이 일정에 있고 한도 4 → open · 정원 4 · 마지막 날 12/28', s1.state === 'open' && s1.dailyQuota === 4 && s1.endDate === Dd(28), s1);
  const s2 = st.computeCampaignState(C, rsc(HU, T({ ...HT, 28: 2 }), 29), at(29));
  t('★★★ 마지막 일정일(12/28) 다음 날 12/29 에 2건 모자라면 열린다(종전은 「일정 끝」으로 닫힘) · 오늘 정원 2 · 오늘 참여 0 · 끝나는 날 12/29', s2.state === 'open' && s2.dailyQuota === 2 && s2.todayCount === 0 && s2.endDate === Dd(29) && s2.todaySlots === 2, s2);
  const s3 = st.computeCampaignState(C, rsc(HU, T({ ...HT, 28: 2, 29: 2 }), 29), at(29));
  t('★ 이어받는 날의 한도가 차면 금일 완료(daily_done · receipt_day_full) · 다음 날이 더 없으면 다시 열리는 시각 없음', s3.state === 'daily_done' && s3.stateReason === 'receipt_day_full' && s3.todayCount === 2 && s3.nextWorkDate === null && s3.reopensAt === null, s3);
  const s4 = st.computeCampaignState(C, rsc(HU, T({ ...HT, 28: 2, 29: 2 }), 30), at(30));
  t('★★ 다 채웠으면 종전대로 일정 끝(closed · schedule_ended) · 영속하지 않는 값 그대로 · 끝난 날 12/29', s4.state === 'closed' && s4.stateReason === 'schedule_ended' && s4.endDate === Dd(29), s4);
  const s5 = st.computeCampaignState(C, rsc(HU, T({ ...HT, 28: 2, 29: 1 }), 30), at(30));
  t('★ 12/29 에 1건만 참여 → 12/30 에 1건 이어서 열림 · 정원 1', s5.state === 'open' && s5.dailyQuota === 1 && s5.endDate === Dd(30), s5);
  const wk = [{ date: Dd(28), count: 5 }, { date: Dd(29), count: 5 }];
  const s6 = st.computeCampaignState(C, rsc(wk, T({ 28: 5, 29: 0 }), 30, { receiptFree: 20 }), at(30));
  t('하루 한도 5 · 12/29 에 0건 → 12/30 에 5건 열림(오늘 정원 5)', s6.state === 'open' && s6.dailyQuota === 5, s6);
  const s7 = st.computeCampaignState(C, rsc(wk, T({ 28: 0, 29: 0, 30: 5 }), 30, { receiptFree: 20 }), at(30));
  t('★ 오늘(12/30)의 한도 5 가 찼고 다음 이어받는 날(12/31)이 있으면 금일 완료 · 다음 참여일 12/31 · 그날 다시 열림', s7.state === 'daily_done' && s7.stateReason === 'receipt_day_full' && s7.nextWorkDate === Dd(31) && /^2026-12-30T15:00:00/.test(s7.reopensAt || '') , s7);
  const s8 = st.computeCampaignState(C, rsc(HU, T({ ...HT, 28: 2 }), 29, { receiptFree: 0 }), at(29));
  t('★★ [영수증 우선] 이어받는 날이어도 영수증이 0 이면 종전대로 막힘(soft_full · receipt_full)', s8.state === 'soft_full' && s8.stateReason === 'receipt_full', s8);
  const s9 = st.computeCampaignState(C, rsc(HU, T({ ...HT, 28: 2 }), 29, { receiptFree: 1 }), at(29));
  t('[영수증과 독립] 이어받는 날 한도 2 · 영수증 1 장 → 정원 = min(2, 0+1) = 1', s9.state === 'open' && s9.dailyQuota === 1, s9);
  // 끄는 스위치
  process.env.RECEIPT_CARRY = '0';
  const o1 = st.computeCampaignState(C, rsc(HU, T({ ...HT, 28: 2 }), 29), at(29));
  const o1b = st.computeCampaignState(C, rsc(wk, T({ 28: 5, 29: 0 }), 30, { receiptFree: 20 }), at(30));
  t('★★ RECEIPT_CARRY=0 → 완전히 종전: 마지막 일정일이 지나면 일정 끝(closed · schedule_ended) · 끝나는 날 = 마지막 일정일', o1.state === 'closed' && o1.stateReason === 'schedule_ended' && o1.endDate === Dd(28) && o1b.state === 'closed' && o1b.endDate === Dd(29), { o1, o1b });
  delete process.env.RECEIPT_CARRY;
  // 조회·계산 실패
  const real = RS.carryPlan; RS.carryPlan = () => { throw new Error('boom'); };
  let e1, thrown = false; try { e1 = st.computeCampaignState(C, rsc(HU, T({ ...HT, 28: 2 }), 29), at(29)); } catch (_) { thrown = true; } finally { RS.carryPlan = real; }
  t('★★ 이어받기 계산이 예외를 던지면 던지지 않고 이어받기 없는 종전 일정으로(일정 끝)', !thrown && e1.state === 'closed' && e1.stateReason === 'schedule_ended', e1);
  const u = st.computeCampaignState(C, { ...base, receiptSchedule: { unknown: true } }, at(29));
  t('★★ [fail-closed] 일정·참여 수를 못 읽음(unknown) = 닫힘(receipt_schedule_unknown) — 이어받기도 열지 않는다', u.state === 'soft_full' && u.stateReason === 'receipt_schedule_unknown', u);
  const nr = st.computeCampaignState(C, { ...base, receiptSchedule: { list: HU, today: Dd(29), takenToday: 0 } }, at(29));
  t('★ 날짜별 참여 수 칸(takenByDate)이 없으면 이어받기를 열지 않는다(모른다 ≠ 0) → 종전 일정 끝', nr.state === 'closed' && nr.stateReason === 'schedule_ended', nr);
  // 일정 안의 날은 종전 그대로(이어받기는 마지막 날 뒤에서만)
  const mid = st.computeCampaignState(C, rsc(HU, T(HT), 26), at(26));
  t('[종전 불변] 일정 중간의 쉬는 날(12/26)은 그대로 rest_day · 다음 참여일 12/28', mid.state === 'daily_done' && mid.stateReason === 'rest_day' && mid.nextWorkDate === Dd(28), mid);
  const none = st.computeCampaignState(C, base, at(29));
  t('[종전 불변] 일정 없는 영수증 오더 = 날짜 무관 open · 정원 = 쓴 수 + 남은 영수증', none.state === 'open' && none.dailyQuota === 6, none);
  const nonReceipt = st.computeCampaignState(C, { ...base, receiptFree: undefined, receiptSchedule: { list: HU, today: Dd(29), takenToday: 0, takenByDate: {} } }, at(29));
  t('[종전 불변] 영수증 재료가 없는 공고(다른 체험단)는 일정 재료가 와도 읽지 않는다', nonReceipt.state === 'open' && nonReceipt.dailyQuota === 2, nonReceipt);
  t('정적: 상태 엔진은 DB 에 쓰지 않는다(closed 영속 금지 485·434) — 이어받기 계산은 UPDATE·INSERT 를 만들지 않는다', !/UPDATE recruit_campaigns|INSERT INTO recruit_campaigns/.test(S('src/utils/receiptSchedule.js')) && /영속하지 않는다|굳/.test(S('src/services/campaignState.service.js')));
}

/* ── C) 일정 스냅숏(공유 상태 응답 · 관리자 공고 상세) ─────────────── */
console.log('\n▶ C) 응답 칸 — schedule_carry · schedule_total · schedule_left');
(async () => {
  const woOf = (list) => ({ id: 'wo_carry_snap', product_options_json: JSON.stringify([{ name: '가짜식당', receipt: { review_deadline_days: 3, receipts: [], schedule: list } }]) });
  const dbOf = (taken) => ({ query: async () => ({ rows: Object.entries(taken).map(([d, n]) => ({ wid: 'wo_carry_snap', d, n })) }) });
  {
    const s = await rp.scheduleSnapshotForWorkOrder(dbOf({ [Dd(21)]: 2, [Dd(22)]: 7, [Dd(23)]: 4, [Dd(24)]: 3, [Dd(28)]: 2 }), woOf(HU), at(29));
    t('★ 응답 칸: schedule_carry = 이어받는 날들 [{date,count,taken}] · schedule_total 20 · schedule_left 2', JSON.stringify(s.schedule_carry) === JSON.stringify([{ date: Dd(29), count: 2, taken: 0 }]) && s.schedule_total === 20 && s.schedule_left === 2, s);
    t('응답 칸: 종전 칸(schedule · schedule_today · schedule_taken)은 그대로', s.schedule.length === 6 && s.schedule_today === Dd(29) && s.schedule_taken[Dd(28)] === 2);
    const s2 = await rp.scheduleSnapshotForWorkOrder(dbOf({ [Dd(21)]: 2, [Dd(22)]: 7, [Dd(23)]: 4, [Dd(24)]: 3, [Dd(28)]: 2, [Dd(29)]: 1 }), woOf(HU), at(30));
    t('며칠째: 12/29 에 1건 → schedule_carry [{29,2,1},{30,1,0}] · left 1', JSON.stringify(s2.schedule_carry) === JSON.stringify([{ date: Dd(29), count: 2, taken: 1 }, { date: Dd(30), count: 1, taken: 0 }]) && s2.schedule_left === 1, s2);
    const s3 = await rp.scheduleSnapshotForWorkOrder(dbOf({ [Dd(21)]: 3, [Dd(22)]: 7, [Dd(23)]: 4, [Dd(24)]: 3, [Dd(25)]: 3, [Dd(28)]: 4 }), woOf(HU), at(29));
    t('다 채웠으면 schedule_carry [] · schedule_left 0 · 칸은 그대로 싣는다(총 = 12/28 앞 실제 참여 20 + 12/28 이후 일정 4 = 24)', Array.isArray(s3.schedule_carry) && s3.schedule_carry.length === 0 && s3.schedule_left === 0 && s3.schedule_total === 24, s3);
    const bad = await rp.scheduleSnapshotForWorkOrder({ query: async () => { throw new Error('x'); } }, woOf(HU), at(29));
    t('★★ 참여 수를 못 읽으면 이어받기 칸 셋과 오늘·참여 칸을 싣지 않는다(모른다를 0 으로 꾸미지 않음) — 일정만', bad && bad.schedule.length === 6 && !('schedule_carry' in bad) && !('schedule_total' in bad) && !('schedule_left' in bad) && !('schedule_taken' in bad) && !('schedule_today' in bad), bad);
    process.env.RECEIPT_CARRY = '0';
    const off = await rp.scheduleSnapshotForWorkOrder(dbOf({ [Dd(28)]: 2 }), woOf(HU), at(29));
    delete process.env.RECEIPT_CARRY;
    t('★ RECEIPT_CARRY=0 → 칸 셋 없음(응답은 종전 바이트 그대로)', !('schedule_carry' in off) && !('schedule_total' in off) && !('schedule_left' in off) && off.schedule_taken && off.schedule.length === 6, off);
    const none = await rp.scheduleSnapshotForWorkOrder(dbOf({}), { id: 'x', product_options_json: JSON.stringify([{ name: 'a', receipt: { receipts: [] } }]) }, at(29));
    t('[종전 불변] 일정 없는 오더 = null(칸 없음)', none === null);
    const ssr = S('src/routes/campaign.routes.js');
    t('정적: 관리자 공고 상세(receiptSpec)가 같은 스냅숏의 칸 셋을 싣는다(사본 계산 없음)', /schedule_carry/.test(ssr) && /schedule_total/.test(ssr) && /schedule_left/.test(ssr) && !/carryPlan\(/.test(ssr));
    const so = S('src/routes/order.routes.js');
    t('정적: 공유 상태 응답(/shared)은 같은 스냅숏을 그대로 싣는다 — 별도 계산 없음', /scheduleSnapshotForWorkOrder\(pool, rows\[0\]\)/.test(so) && !/carryPlan\(/.test(so));
  }

  /* ── D) 미달 알림 문구 ─────────────────────────────────────────── */
  console.log('\n▶ D) 미달 알림 문구(shortfallNotice)');
  {
    const n = RS.shortfallNotice({ title: '가짜식당', manager: '가짜담당', date: Dd(28), short: 3, count: 3, endDate: Dd(25) });
    t('★ 이어받기 켜짐 + 그날이 12/28 이상 → 「종료일 다음 날인 12/26(토)부터 자동으로 이어서 모집해요」', n.body === '담당 가짜담당 · 그날 3건 중 0건이 참여했어요. 못 채운 3건은 종료일 다음 날인 12/26(토)부터 자동으로 이어서 모집해요. 일정을 따로 고치지 않으셔도 돼요.', n.body);
    t('제목은 종전 그대로 「🧾 M/D(요일) N건 미달 — 공고명」', n.title === `🧾 12/28(월) 3건 미달 — 가짜식당`, n.title);
    const old1 = RS.shortfallNotice({ title: '가짜식당', manager: '', date: Dd(25), short: 3, count: 5, endDate: Dd(25) });
    t('★ 그날이 12/28 앞이면 종전 문구(다음 날로 넘어가지 않아요)', /다음 날로 넘어가지 않아요/.test(old1.body) && !/이어서 모집/.test(old1.body) && /5건 중 2건/.test(old1.body), old1.body);
    process.env.RECEIPT_CARRY = '0';
    const old2 = RS.shortfallNotice({ title: '가짜식당', manager: '', date: Dd(28), short: 3, count: 5, endDate: Dd(28) });
    delete process.env.RECEIPT_CARRY;
    t('★ RECEIPT_CARRY=0 → 종전 문구', /다음 날로 넘어가지 않아요/.test(old2.body) && !/이어서 모집/.test(old2.body), old2.body);
    const old3 = RS.shortfallNotice({ title: '가짜식당', manager: '', date: Dd(28), short: 3, count: 5 });
    t('종료일(endDate)을 모르면 종전 문구(없는 날짜를 지어내지 않는다)', /다음 날로 넘어가지 않아요/.test(old3.body), old3.body);
    t('종료일이 월 끝이어도 다음 날 계산이 맞다(12/31 → 1/1(금))', /1\/1\(금\)부터/.test(RS.shortfallNotice({ title: 'a', date: Dd(31), short: 1, count: 1, endDate: Dd(31) }).body));
  }

  /* ── E) 일정 수정 잠금 의미 불변 ───────────────────────────────── */
  console.log('\n▶ E) 일정 수정 잠금(scheduleChangeDecision) — 의미 불변');
  {
    const cur = [{ date: Dd(28), count: 3 }];
    const addToday = (count, taken) => RS.scheduleChangeDecision(cur, [...cur, { date: Dd(29), count }], { today: Dd(29), takenToday: taken, takenByDate: { [Dd(29)]: taken } });
    t('★ 이어받는 날(오늘 12/29)에 참여자 2 명 → 직원이 오늘 일정을 새로 넣을 때 3건(≥ 참여 수)은 통과', addToday(3, 2).ok === true);
    const lock = addToday(1, 2);
    t('★ 참여 수(2) 아래(1건)로 새로 넣으면 below_taken — 기존 규칙(참여 수 이상) 그대로', !lock.ok && lock.reason === 'below_taken' && lock.date === Dd(29) && lock.taken === 2, lock);
    t('참여 수를 못 읽으면 오늘 칸을 바꾸는 저장은 unreadable(fail-closed 그대로)', RS.scheduleChangeDecision(cur, [...cur, { date: Dd(29), count: 3 }], { today: Dd(29), takenToday: null }).reason === 'unreadable');
    t('지난 날 고정 그대로(12/28 건수 변경 = past_date)', RS.scheduleChangeDecision(cur, [{ date: Dd(28), count: 5 }], { today: Dd(29), takenToday: 0 }).reason === 'past_date');
  }

  /* ── F) PGlite — 실제 신청 처리기 · 알림 · 응답 ─────────────────── */
  console.log('\n▶ F) 실제 신청 처리기 · 알림 · 일정 재료 (PGlite)');
  const DAY = 86400000;
  const kstYmd = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
  const NOW = Date.now();
  const D = n => kstYmd(NOW + n * DAY);   // D(0) = 오늘(KST)
  const T0 = D(0);
  RS.CARRY_SINCE = '2000-01-01';   // 실제 시계에 묶인 시험 — 시작일 상수를 과거로(시작일 의미는 위 A·B 가 고정 날짜로 이미 확인)
  const TAB = '12월 가짜식당 이어받기';
  const WO = 'wo_receipt_carry';
  const CAMP = 'camp_receipt_carry';
  const OPT = '가짜식당 이어받기점';
  const FID = n => `fake_receipt_${String(n).padStart(4, '0')}_abcdefghijk`;
  const TEMPLATE = { core: ['번호', '구매일자', '주문번호', '수취인', 'id', '연락처', '주소', '은행', '계좌번호', '예금주', '결제금액', '리뷰', '입금', '비고'] };
  const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
  const pg = new PGlite();
  const mdir = path.join(SERVER, 'migrations');
  for (const f of fs.readdirSync(mdir).filter(n => n.endsWith('.sql')).sort()) { try { await pg.exec(fs.readFileSync(path.join(mdir, f), 'utf8')); } catch (_) { /* PGlite 에 없는 확장 */ } }
  const pgQuery = async (sql, params) => { const r = await pg.query(sql, params || []); return { rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length }; };
  let cur = { query: pgQuery, connect: async () => ({ query: pgQuery, release() {} }) };
  const pool = { query: (...a) => cur.query(...a), connect: (...a) => cur.connect(...a), on() {}, end: async () => {} };
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  const q = (s, p) => pool.query(s, p);
  const drive = require('../src/services/drive.service');
  drive.downloadFile = async (id) => ({ buffer: Buffer.from('IMG:' + id), mimeType: 'image/jpeg', name: id });
  const acc = require('../src/services/sheetlessAccept.service');
  const campaignRoutes = require('../src/routes/campaign.routes');
  const rsess = require('../src/services/reviewerSession.service');
  const ops = require('../src/services/campaignOptionPause.service');
  const fakeRes = () => { const res = { statusCode: 200, body: null, headers: {}, sent: null }; res.status = c => { res.statusCode = c; return res; }; res.json = b => { res.body = b; return res; }; res.send = b => { res.sent = b; return res; }; res.set = (k, v) => { res.headers[k] = v; return res; }; res.setHeader = res.set; return res; };
  const handlerOf = (router, method, p) => { const layer = router.stack.find(l => l.route && l.route.path === p && l.route.methods[method]); return layer && layer.route.stack[layer.route.stack.length - 1].handle; };
  const apply = handlerOf(campaignRoutes, 'post', '/:id/apply');
  const call = async (h, { body = {}, params = {}, headers = {} } = {}) => { const res = fakeRes(); let err = null; await h({ body, params, query: {}, headers, ip: '127.0.0.1', get: () => '' }, res, e => { err = e; }); if (err) throw err; return res; };
  await q(`INSERT INTO app_settings (key, value) VALUES ('worktable_template', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(TEMPLATE)]);

  let seq = 0, fileSeq = 0, pn = 0;
  /** 영수증 poolSize 장 · 일정 schedule · 이미 참여한 사람(pre = [{day, n}]) 로 새 공고 한 벌을 만든다 */
  const setup = async (poolSize, schedule, pre = []) => {
    seq++;
    const tab = `${TAB} ${seq}`, wo = `${WO}_${seq}`, camp = `${CAMP}_${seq}`, opt = `${OPT} ${seq}`;
    const receipts = Array.from({ length: poolSize }, () => ({ file_id: FID(++fileSeq) }));
    const po = JSON.stringify([{ name: opt, url: 'https://map.naver.com/p/entry/place/0000000', option_schema_version: 2, product_mode: 'none', base: { pay: 0, count: poolSize, daily: 0, review_type_mix: [] }, options: [],
      receipt: { review_deadline_days: 3, place_address: '서울 가짜구 가짜로 1', receipts, schedule } }]);
    await q(`INSERT INTO work_orders (id, title, work_kind, workboard_schema_version, recruit_count, review_fee, pay_amount, product_options_json, status) VALUES ($1, $2, 'receipt', 2, $3, 5000, 0, $4, 'published')`, [wo, tab, poolSize, po]);
    for (const r of receipts) await rp.registerReceiptUpload(r.file_id, { source: 'upload:intranet', mimeType: 'image/jpeg' });
    const made = await acc.createSheetlessWorktable({ workOrder: { id: wo, title: tab, work_kind: 'receipt', workboard_schema_version: 2, recruit_count: poolSize, review_fee: 5000, pay_amount: 0, start_date: null, product_options_json: po }, tabName: tab, by: 'test' });
    await q(`INSERT INTO tab_configs (sheet_id, tab_name, tab_gid, work_kind, sheetless, workboard_schema_version) VALUES ($1, $2, $3, 'receipt', TRUE, 2)`, [made.sheetId, tab, made.gid]);
    await made.persist();
    await q(`INSERT INTO recruit_campaigns (id, title, status, participation_mode, linked_sheet_id, linked_tab_name, linked_tab_gid, work_kind, recruit_total, daily_limit, hold_ttl_min, multi_account_mode, review_fee, created_at)
             VALUES ($1, $2, 'active', TRUE, $3, $4, $5, 'receipt', $6, $6, 20, FALSE, 5000, NOW() - interval '30 days')`, [camp, opt, made.sheetId, tab, made.gid, poolSize]);
    await q(`INSERT INTO campaign_options (campaign_id, opt_key, product_name, unit_kind, pay_amount, recruit_total, daily_limit, status, sort_order) VALUES ($1, $2, $2, 'product', 0, $3, 0, 'active', 0)`, [camp, opt, poolSize]);
    const rows = (await q('SELECT id FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2 ORDER BY pool_seq', [made.sheetId, tab])).rows;
    let k = 0;
    for (const { day, n } of pre) for (let i = 0; i < n; i++, k++) {
      await q(`INSERT INTO campaign_applications (campaign_id, applicant_name, applicant_phone, phone8, owner_phone8, status, expires_at, hold_token, receipt_pool_id, submitted_at)
               VALUES ($1, '가짜선참여', $2, $3, $3, 'submitted', NOW(), $4, $5, NOW())`, [camp, '0106666' + String(seq * 100 + k).padStart(4, '0'), '6666' + String(seq * 100 + k).padStart(4, '0'), `pre${seq}_${k}`, rows[k].id]);
      await q('UPDATE receipt_pool SET joined_date = $2::date WHERE id = $1', [rows[k].id, day]);
    }
    return { tab, wo, camp, opt, sheetId: made.sheetId, rows };
  };
  const newPerson = async () => {
    pn++;
    const name = '가짜참여' + pn, ph = '0102' + String(pn).padStart(7, '0'), p8 = ph.slice(-8);
    const id = (await q(`INSERT INTO reviewers (name, phone, bank_name, bank_account, account_holder, address) VALUES ($1, $2, '가짜은행', $3, $1, '서울 가짜구') RETURNING id`, [name, ph, '000-' + p8])).rows[0].id;
    return { name, phone: ph, H: { 'x-reviewer-token': rsess.issueReviewerSession({ ownerReviewerId: id, loginName: name, loginPhone8: p8 }) } };
  };
  const doApply = async (S, p) => call(apply, { params: { id: S.camp }, body: { name: p.name, phone: p.phone, optionKey: S.opt }, headers: p.H });
  const stateOf = async (S) => { const m = await st.fetchCampaignCounts(pool, [S.camp], new Date()); return st.computeCampaignState({ participation_mode: true, status: 'active', daily_limit: 5, recruit_total: 50, start_date: null, window_start: null, window_end: null, close_buffer_min: 10 }, m.get(S.camp), new Date()); };
  const setSch = (S, schedule) => q('UPDATE work_orders SET product_options_json = jsonb_set(product_options_json::jsonb, \'{0,receipt,schedule}\', $2::jsonb)::text WHERE id = $1', [S.wo, JSON.stringify(schedule)]);
  const freeOf = async (S) => (await rp.freeCountsForTab(pool, S.sheetId, S.tab)).free;
  const poj0 = async (S) => (await q('SELECT product_options_json AS p FROM work_orders WHERE id = $1', [S.wo])).rows[0].p;

  // 일정 [D(-2): 3건] 마지막 날이 이틀 전 · 아무도 안 옴 → 오늘(D0)이 첫 이어받는 날 · 한도 3
  const S1 = await setup(5, [{ date: D(-2), count: 3 }]);
  const before = await poj0(S1);
  const s0 = await stateOf(S1);
  t('★★★ 실제 깔때기(fetchCampaignCounts)를 거친 상태: 일정이 이틀 전에 끝났어도 모자란 3건이 오늘 열린다(open · 정원 3)', s0.state === 'open' && s0.dailyQuota === 3 && s0.endDate === T0, s0);
  const P = []; for (let i = 0; i < 5; i++) P.push(await newPerson());
  const r1 = await doApply(S1, P[0]), r2 = await doApply(S1, P[1]), r3 = await doApply(S1, P[2]);
  t('★★★ 이어받는 날에 3명이 참여 → 모두 받는다 · 영수증 3장 점유', [r1, r2, r3].every(r => r.statusCode === 200 && r.body.ok) && await freeOf(S1) === 2, [r1, r2, r3].map(r => r.statusCode));
  const r4 = await doApply(S1, P[3]);
  t('★★★ 네 번째(한도 3 초과) = 거절(409 · daily_done · 금일 완료 문구) · 영수증 점유 0 (영수증은 2장 남았는데도)', r4.statusCode === 409 && r4.body.reason === 'daily_done' && /금일 완료/.test(r4.body.error) && await freeOf(S1) === 2, r4.body);
  const s1 = await stateOf(S1);
  t('상태 = 금일 완료(receipt_day_full) · 더 이어받을 날 없음 · 오늘 쓴 수 3', s1.state === 'daily_done' && s1.stateReason === 'receipt_day_full' && s1.nextWorkDate === null && s1.todayCount === 3, s1);
  await q(`UPDATE campaign_applications SET status = 'cancelled' WHERE id = $1`, [r1.body.applicationId]);
  const s2 = await stateOf(S1);
  const r5 = await doApply(S1, P[3]);
  t('★★ [취소로 되돌아옴] 한 명이 리뷰 전에 취소 → 다시 열려(open · 참여 2) 한 명이 더 참여할 수 있다(저장 없이 매번 계산)', s2.state === 'open' && s2.todayCount === 2 && r5.statusCode === 200 && r5.body.ok, { s2, r5: r5.body });
  const r6 = await doApply(S1, P[4]);
  t('★★★ 마지막 한 건을 채운 뒤에는 다음 사람이 거절된다(순서대로 신청 — 한도 3 정확히)', r6.statusCode === 409 && r6.body.reason === 'daily_done', r6.body);
  t('★★★ [저장하지 않음] 오더 계약의 일정(receipt.schedule)은 한 글자도 안 바뀌었다 · 이어받는 건수를 저장하는 칸이 없다', (await poj0(S1)) === before);
  const snap = await rp.scheduleSnapshotForWorkOrder(pool, (await q('SELECT * FROM work_orders WHERE id = $1', [S1.wo])).rows[0], new Date());
  t('★ 진짜 DB 에서 응답 칸: schedule_total 3 · schedule_left 0(오늘 3건 참여) · schedule_carry = [어제 3건(참여 0) · 오늘 3건(참여 3)]', snap.schedule_total === 3 && snap.schedule_left === 0 && JSON.stringify(snap.schedule_carry) === JSON.stringify([{ date: D(-1), count: 3, taken: 0 }, { date: T0, count: 3, taken: 3 }]) && snap.schedule_taken[T0] === 3, snap);

  // 영수증이 떨어지면 막힘(우선순위 불변)
  const S2 = await setup(1, [{ date: D(-2), count: 3 }]);
  const a1 = await doApply(S2, await newPerson()), a2 = await doApply(S2, await newPerson());
  t('★★ [영수증 우선] 이어받는 날 한도가 3 인데 영수증이 1장뿐 → 1명만 · 다음은 「영수증이 모두 나갔어요」(receipt_sold_out)', a1.statusCode === 200 && a2.statusCode === 409 && a2.body.reason === 'receipt_sold_out' && await freeOf(S2) === 0, a2.body);

  // 일정 안의 날은 종전 그대로 · 일정 끝난 뒤 다 채우면 종전 일정 끝
  const S3 = await setup(5, [{ date: D(-2), count: 2 }], [{ day: D(-2), n: 2 }]);
  const s3 = await stateOf(S3);
  const b1 = await doApply(S3, await newPerson());
  t('★★ 일정이 끝났고 다 채웠으면 종전대로 일정 끝(closed · schedule_ended) · 참여 거절 · 영수증 점유 0', s3.state === 'closed' && s3.stateReason === 'schedule_ended' && b1.statusCode === 409 && /일정이 모두 끝났어요/.test(b1.body.error) && await freeOf(S3) === 3, { s3, b1: b1.body });
  t('★★ closed 를 DB 에 굳히지 않는다(영속 금지 485·434) — 일정 끝 상태여도 공고는 active 그대로 → 일정에 날을 더하면 저절로 다시 열린다', (await q('SELECT status FROM recruit_campaigns WHERE id = $1', [S3.camp])).rows[0].status === 'active');
  await setSch(S3, [{ date: D(-2), count: 2 }, { date: T0, count: 2 }]);
  t('일정에 오늘을 더하면(= 담당자가 인트라넷에서 일정 추가) 곧바로 열린다(저장 0 — 같은 계산)', (await stateOf(S3)).state === 'open');
  await setSch(S3, [{ date: D(-2), count: 2 }]);
  // 일정 밖 참여가 총 건수를 채운 경우
  const S4 = await setup(6, [{ date: D(-4), count: 3 }, { date: D(-2), count: 2 }], [{ day: D(-3), n: 3 }, { day: D(-2), n: 2 }]);
  const s4 = await stateOf(S4);
  t('★ [일정 밖 참여] 일정에 없는 날(D-3)의 참여 3건도 채운 것으로 세어 총 5건이 찼다 → 오늘 열지 않는다(초과 모집 없음)', s4.state === 'closed' && s4.stateReason === 'schedule_ended', s4);
  // 끄는 스위치 — 실제 신청 처리기
  const S5 = await setup(5, [{ date: D(-2), count: 3 }]);
  process.env.RECEIPT_CARRY = '0';
  const c1 = await doApply(S5, await newPerson());
  const cs = await stateOf(S5);
  delete process.env.RECEIPT_CARRY;
  t('★★ RECEIPT_CARRY=0 → 완전히 종전: 일정이 끝났으니 참여 거절(일정 끝) · 영수증 점유 0', c1.statusCode === 409 && cs.state === 'closed' && cs.stateReason === 'schedule_ended' && await freeOf(S5) === 5, { c1: c1.body, cs });
  const c2 = await doApply(S5, await newPerson());
  t('스위치를 다시 켜면(환경변수 제거) 곧바로 열린다(저장 0 이라 되돌릴 것이 없다)', c2.statusCode === 200 && c2.body.ok, c2.body);
  // 조회 실패 — 남은 영수증 조회 실패는 종전처럼 닫힘
  const S6 = await setup(5, [{ date: D(-2), count: 3 }]);
  const realFree = rp.loadFreeByCampaign; rp.loadFreeByCampaign = async () => null;
  let f1; try { f1 = await doApply(S6, await newPerson()); } finally { rp.loadFreeByCampaign = realFree; }
  t('★★ [fail-closed] 남은 영수증 조회가 실패하면 이어받는 날이어도 열지 않는다(409) · 점유 0', f1.statusCode === 409 && await freeOf(S6) === 5, f1.body);
  const realLoad = rp.loadScheduleByCampaign; rp.loadScheduleByCampaign = async () => null;
  let f2; try { f2 = await doApply(S6, await newPerson()); } finally { rp.loadScheduleByCampaign = realLoad; }
  t('★★ [fail-closed] 일정·참여 수 조회가 실패하면 닫힘(receipt_schedule_unknown) · 점유 0', f2.statusCode === 409 && f2.body.reason === 'receipt_schedule_unknown' && await freeOf(S6) === 5, f2.body);

  // 미달 알림 — 일정에 있는 날만 · 날짜마다 한 번 · 이어받는 날의 미달에는 새 알림 없음 · 새 문구
  const S7 = await setup(5, [{ date: D(-4), count: 3 }, { date: D(-2), count: 3 }], [{ day: D(-2), n: 1 }]);
  const o1 = await ops.sweepReceiptShortfalls({ pool, now: new Date(NOW) });
  const items = (await ops.listOpenAlerts({ pool })).items.filter(x => x.kind === 'receipt_short' && x.campaignId === S7.camp);
  const next = RS.ymdLabel(D(-1));
  t('★ 알림은 일정에 있는 날(D-4: 0/3 · D-2: 1/3)만 둘 · 이어받는 날(어제·오늘)의 미달은 새로 만들지 않는다', o1.ok && items.length === 2 && items.map(x => x.reportCount).sort().join() === '2,3', { o1, items: items.map(x => x.notice && x.notice.title) });
  const firstNotice = items.find(x => x.reportCount === 3).notice;
  t('★ 알림 문구: 「못 채운 3건은 종료일 다음 날인 M/D(요일)부터 자동으로 이어서 모집해요. 일정을 따로 고치지 않으셔도 돼요.」 (종료일 = 마지막 일정일)', firstNotice.body.includes(`그날 3건 중 0건이 참여했어요. 못 채운 3건은 종료일 다음 날인 ${next}부터 자동으로 이어서 모집해요. 일정을 따로 고치지 않으셔도 돼요.`) && !/넘어가지 않아요/.test(firstNotice.body), firstNotice);
  const o2 = await ops.sweepReceiptShortfalls({ pool, now: new Date(NOW) });
  t('★ 날짜마다 한 번만 — 다시 돌려도 새로 열지 않는다(기존 규칙 불변)', o2.opened === 0);
  process.env.RECEIPT_CARRY = '0';
  const offItems = (await ops.listOpenAlerts({ pool })).items.filter(x => x.kind === 'receipt_short' && x.campaignId === S7.camp);
  delete process.env.RECEIPT_CARRY;
  t('★ RECEIPT_CARRY=0 이면 같은 알림이 종전 문구로 보인다(저장은 그대로 — 글은 보일 때 서버가 만든다)', offItems.length === 2 && offItems.every(x => /다음 날로 넘어가지 않아요/.test(x.notice.body)), offItems.map(x => x.notice.body));
  t('주석·문구에 옛 「이월 없음」 설명이 서버 쪽에 남아 있지 않다(새 규칙으로 고침)', !/이월 없음/.test(S('src/utils/receiptSchedule.js')) && !/이월 없음/.test(S('src/services/campaignOptionPause.service.js').split('결정 485 — 영수증 참여 일정 **미달 알림**')[1].slice(0, 1500)));

  /* ── G) 실제 PostgreSQL — 마지막 한 건을 동시에 신청 ─────────────── */
  if (process.env.RECEIPT_CARRY_NATIVE_PG_TEST !== '1') {
    console.log('\n  ⏭ 마지막 한 건 동시 신청(실 PostgreSQL)은 RECEIPT_CARRY_NATIVE_PG_TEST=1 일 때만');
  } else {
    console.log('\n▶ G) 마지막 한 건을 동시에 신청(실제 PostgreSQL · 새 임시 클러스터)');
    const { startNativeCaptureDatabase } = require('./helpers/captureNativePgFixture');
    const F = require('./helpers/r1QtyTiersFixture');
    const cluster = await startNativeCaptureDatabase();
    let dbPool = null;
    try {
      await cluster.pool.query(`CREATE DATABASE rcarry ENCODING 'UTF8' TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C'`);
      const { Pool } = require('pg');
      dbPool = new Pool({ host: '127.0.0.1', port: cluster.port, user: 'capturetest', password: 'local-test-only', database: 'rcarry', max: 30, connectionTimeoutMillis: 8000, options: '-c statement_timeout=30000 -c lock_timeout=20000' });
      await F.applyMigrations(sql => dbPool.query(sql));
      cur = { query: (...a) => dbPool.query(...a), connect: () => dbPool.connect() };
      await q(`INSERT INTO app_settings (key, value) VALUES ('worktable_template', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(TEMPLATE)]);
      const race = async (S, n) => { const people = []; for (let i = 0; i < n; i++) people.push(await newPerson()); return Promise.all(people.map(p => doApply(S, p))); };
      const tally = (res) => ({ ok: res.filter(r => r.statusCode === 200 && r.body && r.body.ok).length, dayFull: res.filter(r => r.statusCode === 409 && r.body.reason === 'daily_done').length, other: res.filter(r => !(r.statusCode === 200 && r.body && r.body.ok) && !(r.statusCode === 409 && r.body.reason === 'daily_done')).map(r => [r.statusCode, r.body && r.body.reason]) });
      const live = async (S) => (await q(`SELECT COUNT(*)::int n FROM campaign_applications WHERE campaign_id = $1 AND status IN ('applied','submitted') AND hold_token NOT LIKE 'pre%'`, [S.camp])).rows[0].n;
      // 일정 [어제 5건] · 어제 4건 참여 → 오늘 이어받는 날 정확히 1건(마지막 한 건)
      const N1 = await setup(10, [{ date: D(-1), count: 5 }], [{ day: D(-1), n: 4 }]);
      const ns = await stateOf(N1);
      t('준비: 일정 5건 중 4건 참여 → 오늘 이어받는 날 정원 1', ns.state === 'open' && ns.dailyQuota === 1, ns);
      const r = tally(await race(N1, 2));
      t('★★★ 마지막 한 건을 두 사람이 동시에 신청 → 정확히 한 명만 · 다른 한 명은 금일 완료 · 오류 0', r.ok === 1 && r.dayFull === 1 && r.other.length === 0 && await live(N1) === 1, r);
      const N2 = await setup(10, [{ date: D(-1), count: 5 }], [{ day: D(-1), n: 4 }]);
      const r2b = tally(await race(N2, 12));
      t('★★★ 마지막 한 건에 12명이 동시에 → 정확히 1명 · 11명 금일 완료 · 점유 정확히 1', r2b.ok === 1 && r2b.dayFull === 11 && r2b.other.length === 0 && await live(N2) === 1, r2b);
      const N3 = await setup(10, [{ date: D(-1), count: 5 }], [{ day: D(-1), n: 1 }]);
      const r3b = tally(await race(N3, 8));
      t('★★★ 이어받는 날 정원 4(5건 중 1건 참여) · 동시 8명 → 정확히 4명(최대 하루 5 안에서 모자란 4)', r3b.ok === 4 && r3b.dayFull === 4 && r3b.other.length === 0 && await live(N3) === 4, r3b);
      const N4 = await setup(2, [{ date: D(-1), count: 5 }], []);
      const r4b = tally(await race(N4, 6));
      t('영수증이 2장뿐이면 정원 5 중 2명만(영수증 우선 · 오류 0)', r4b.ok === 2 && r4b.other.every(x => x[1] === 'receipt_sold_out') && await live(N4) === 2, r4b);
    } finally {
      if (dbPool) await dbPool.end().catch(() => {});
      await cluster.close().catch(() => {});
    }
  }
  console.log(`\n✅ 영수증 이어받기 ${pass}건 통과`);
})().catch(e => { console.error('\n❌ 실패:', e && e.stack || e); process.exit(1); });
