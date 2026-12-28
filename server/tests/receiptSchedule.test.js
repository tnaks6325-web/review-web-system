/**
 * receiptSchedule.test.js — 영수증리뷰 **참여 일정(receipt.schedule · 그날 참여 한도)** 회귀가드 (결정 485 · 사용자 확정 2026-12-14)
 * 실행: node tests/receiptSchedule.test.js
 *
 * 위험:
 *  ① 일정이 있는데 일정 밖 날에 참여가 받아진다 / 한도를 넘겨 받아진다(경합으로 6번째가 들어감).
 *  ② 일정이 없는(옛 인트라넷) 영수증 공고의 종전 동작이 바뀐다(날짜 무관 · 남은 영수증이 있으면 상시 열림).
 *  ③ 결정 434 가 막던 사고 재현 — 참여일자 칸·시트 일정·날짜별 계획·작업표 오늘 채움이 영수증 판정에 섞여 「오픈 예정」·「오늘 마감」으로 오판.
 *  ④ 일정을 못 읽는데(모양 오류·조회 실패) 열린다(fail-open).
 *  ⑤ 영수증이 떨어졌는데 일정이 남았다고 열린다(Q2 — 영수증 우선).
 *  ⑥ 접수 뒤 수정: 지난 날 변경·오늘 참여 수 아래로 줄이기가 통과하거나, 내일 이후가 막힌다 / 새 창 표시 없는 옛 창이 일정을 지운다 / 리뷰웹 다른 입구가 일정을 고친다.
 *  ⑦ 미달 알림이 그날이 끝나기 전에 뜨거나, 같은 날 두 번 뜬다.
 * ★ 상태 엔진은 순수 함수로, 신청 처리기·수정 판정은 PGlite(저장소 migrations 그대로)에서 실제로 돌린다. 가짜 이름·가짜 매장·가짜 파일 번호.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let pass = 0;
const t = (name, cond) => { assert(cond, name); pass++; console.log('  ✓ ' + name); };
const S = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const SERVER = path.join(__dirname, '..');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-receipt-schedule-secret';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';
/* ★ 결정 538(모자란 건수 이어받기) — 이 시험은 **이어받기 없는 종전 일정**(485)의 회귀가드다: 실제 시계(D(-1) 등)에 묶여 있어, 이어받기가 켜진 채로 돌리면
   시계가 2026-12-29 이후일 때 「마지막 일정일이 지남 = 일정 끝」 같은 종전 기대가 이어받기로 바뀐다(날짜가 CARRY_SINCE 이후가 되므로). 그래서 스위치를 꺼서
   종전 동작을 고정한다(= RECEIPT_CARRY=0 이 「완전히 종전」이라는 약속의 시험). 기대값·검사는 하나도 바꾸지 않았다. 이어받기 켜진 동작은 receiptCarry.test.js 가 맡는다. */
process.env.RECEIPT_CARRY = '0';

const DAY = 86400000;
const kstYmd = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
const NOW = Date.now();
const D = n => kstYmd(NOW + n * DAY);   // D(0) = 오늘(KST) · D(-1) = 어제 · D(1) = 내일
const T0 = D(0);

const RS = require('../src/utils/receiptSchedule');
const rcp = require('../src/utils/receiptPool');

/* ── A) 순수 함수: 모양 검증 · 변경 판정 · 모름=유지 ─────────────────── */
console.log('\n▶ A) 일정 모양 검증(normalizeSchedule)');
{
  const ok = RS.normalizeSchedule([{ date: '2026-12-14', count: 5 }, { date: '2026-12-16', count: 999 }]);
  t('올바른 일정 = 목록 그대로 · 막힘 0', ok.present && ok.list.length === 2 && ok.blockers.length === 0 && ok.list[1].count === 999);
  t('키 없음(undefined) = present false(= 모름 · 종전 동작)', RS.normalizeSchedule(undefined).present === false);
  t('빈 배열 = present true · 목록 0(= 지움 · 일정 없음)', RS.normalizeSchedule([]).present === true && RS.normalizeSchedule([]).list.length === 0);
  const codes = v => RS.normalizeSchedule(v).blockers.map(b => b.code)[0];
  t('목록이 아님 = receipt_schedule_shape', codes({}) === 'receipt_schedule_shape' && codes('x') === 'receipt_schedule_shape' && codes(null) === 'receipt_schedule_shape');
  t('줄이 객체가 아님 = receipt_schedule_item', codes([1]) === 'receipt_schedule_item' && codes([null]) === 'receipt_schedule_item');
  t('날짜 모양·달력 오류 = receipt_schedule_date', codes([{ date: '2026-02-30', count: 1 }]) === 'receipt_schedule_date' && codes([{ date: '12/14', count: 1 }]) === 'receipt_schedule_date' && codes([{ count: 1 }]) === 'receipt_schedule_date');
  t('건수 0·1000·소수·글자 = receipt_schedule_count(1~999 정수만)', [0, 1000, 1.5, '5', -1, null].every(c => codes([{ date: '2026-12-14', count: c }]) === 'receipt_schedule_count'));
  t('같은 날 두 번 = receipt_schedule_duplicate', codes([{ date: '2026-12-14', count: 1 }, { date: '2026-12-14', count: 2 }]) === 'receipt_schedule_duplicate');
  t('날짜가 이른 순이 아님 = receipt_schedule_unsorted', codes([{ date: '2026-12-16', count: 1 }, { date: '2026-12-14', count: 2 }]) === 'receipt_schedule_unsorted');
  t('오류가 있으면 목록을 믿지 않는다(빈 목록 + 막힘)', RS.normalizeSchedule([{ date: 'x', count: 1 }]).list.length === 0);
  t('날짜 표기 M/D(요일)', RS.ymdLabel('2026-12-14') === '12/14(월)' && RS.ymdLabel('2026-12-16') === '12/16(수)');
}

console.log('\n▶ A2) 접수 뒤 변경 판정(scheduleChangeDecision · 사용자 확정 Q5)');
{
  const cur = [{ date: D(-2), count: 5 }, { date: D(0), count: 5 }, { date: D(2), count: 5 }];
  const ctx = { today: T0, takenToday: 3 };
  const dec = (next, c = ctx) => RS.scheduleChangeDecision(cur, next, c);
  t('아무것도 안 바꿈 = 통과(지난 날이 그대로여도 막지 않는다)', dec(cur).ok === true);
  t('내일 이후 = 추가·삭제·변경 자유', dec([cur[0], cur[1], { date: D(2), count: 1 }, { date: D(3), count: 9 }]).ok && dec([cur[0], cur[1]]).ok);
  t('★ 오늘 늘리기 허용', dec([cur[0], { date: T0, count: 8 }, cur[2]]).ok);
  t('★ 오늘 이미 참여한 수 이상으로 줄이기 허용(3 → 3)', dec([cur[0], { date: T0, count: 3 }, cur[2]]).ok);
  const below = dec([cur[0], { date: T0, count: 2 }, cur[2]]);
  t('★★ 오늘 이미 참여한 수 아래로 줄이기 = below_taken · 날짜·참여 수 · 사람 문장', !below.ok && below.reason === 'below_taken' && below.date === T0 && below.taken === 3
    && below.error === '이미 3건이 참여했어요 — 3건 아래로는 줄일 수 없어요');
  t('오늘을 일정에서 빼기: 참여 3 이면 막힘 / 참여 0 이면 허용', dec([cur[0], cur[2]]).reason === 'below_taken' && dec([cur[0], cur[2]], { today: T0, takenToday: 0 }).ok);
  t('오늘 새로 추가(일정에 없던 오늘) 허용', RS.scheduleChangeDecision([{ date: D(2), count: 5 }], [{ date: T0, count: 2 }, { date: D(2), count: 5 }], { today: T0, takenToday: 0 }).ok);
  const past = dec([{ date: D(-2), count: 4 }, cur[1], cur[2]]);
  t('★★ 지난 날 건수 변경 = past_date · 사람 문장', !past.ok && past.reason === 'past_date' && past.date === D(-2) && past.error === '지난 날은 고칠 수 없어요 — 이미 지난 일정은 그대로 남아요');
  t('지난 날 삭제·추가 = past_date', dec([cur[1], cur[2]]).reason === 'past_date' && RS.scheduleChangeDecision(cur, [{ date: D(-1), count: 1 }, ...cur], ctx).reason === 'past_date');
  t('★ 일정을 통째로 비우기도 지난 날이 있으면 막힘(지난 날 고정)', dec([]).reason === 'past_date');
  t('★ fail-closed: 오늘 참여 수를 모르는데 오늘 칸이 바뀜 = unreadable / 오늘 칸이 안 바뀌면 영향 없음',
    dec([cur[0], { date: T0, count: 9 }, cur[2]], { today: T0, takenToday: null }).reason === 'unreadable' && dec([cur[0], cur[1], { date: D(2), count: 9 }], { today: T0, takenToday: null }).ok);
  const body = RS.scheduleLockBody(below);
  t('★ 409 본문 계약 { ok:false, code:receipt_schedule_locked, reason, date, taken, error }', body.ok === false && body.code === 'receipt_schedule_locked' && body.reason === 'below_taken' && body.date === T0 && body.taken === 3 && typeof body.error === 'string');
}

console.log('\n▶ A3) 「모름 = 유지」(carryScheduleForward · 원본 수정)');
{
  const mk = (receipt) => JSON.stringify([{ name: '가짜식당', url: 'x', base: { count: 1 }, options: [], receipt }]);
  const base = { review_deadline_days: 3, receipts: [{ file_id: 'a'.repeat(24) }], schedule: [{ date: '2026-12-20', count: 2 }] };
  const noKey = { review_deadline_days: 3, receipts: [{ file_id: 'a'.repeat(24) }] };
  const out1 = RS.carryScheduleForward(mk(base), mk(noKey), { applyIncoming: true });
  t('★ 키가 없으면 기존 일정을 그대로 옮겨 넣는다(지우지 않는다)', out1.kept && JSON.parse(out1.json)[0].receipt.schedule[0].date === '2026-12-20');
  const out2 = RS.carryScheduleForward(mk(base), mk({ ...noKey, schedule: [] }), { applyIncoming: true });
  t('★ 빈 배열 = 지움(받은 그대로 — 지울 때의 잠금은 별도 판정)', !out2.kept && JSON.parse(out2.json)[0].receipt.schedule.length === 0);
  const out3 = RS.carryScheduleForward(mk(base), mk({ ...noKey, schedule: [{ date: '2026-12-22', count: 9 }] }), { applyIncoming: false });
  t('★ 새 창 표시가 없는 옛 창이 보낸 일정은 무시하고 기존 일정 보존', out3.kept && JSON.parse(out3.json)[0].receipt.schedule[0].date === '2026-12-20');
  const out4 = RS.carryScheduleForward(mk(noKey), mk(noKey), { applyIncoming: false });
  t('기존에도 일정이 없으면 건드리지 않는다(바이트 불변)', !out4.kept && out4.json === mk(noKey));
  const out5 = RS.carryScheduleForward(JSON.stringify([{ name: 'x', options: [] }]), JSON.stringify([{ name: 'x', options: [] }]), { applyIncoming: false });
  t('영수증 오더가 아니면 받은 그대로', !out5.kept);
}

console.log('\n▶ A4) 영수증 계약(receiptReviewSpecFromWorkOrder)이 일정을 읽는다');
{
  const FID = n => `fake_receipt_${String(n).padStart(4, '0')}_abcdefghijk`;
  const woOf = (schedule, extra = {}) => ({ work_kind: 'receipt', workboard_schema_version: 2, recruit_count: 3, pay_amount: 0,
    product_options_json: JSON.stringify([{ name: '가짜식당', url: 'https://map.naver.com/p/entry/place/1', option_schema_version: 2, product_mode: 'none', options: [],
      base: { pay: 0, count: 3, daily: 0, review_type_mix: [] }, receipt: { review_deadline_days: 3, receipts: [1, 2, 3].map(n => ({ file_id: FID(n) })), ...(schedule === undefined ? {} : { schedule }), ...extra } }]) });
  const a = rcp.receiptReviewSpecFromWorkOrder(woOf([{ date: D(1), count: 2 }]));
  t('★ 일정 있음: 막힘 0 · spec.schedule = 정규화 목록', a.blockers.length === 0 && a.spec.schedule.length === 1 && a.spec.schedule[0].count === 2);
  const b = rcp.receiptReviewSpecFromWorkOrder(woOf(undefined));
  t('★ 일정 키 없음: 종전 그대로(막힘 0 · schedule 빈 목록)', b.blockers.length === 0 && Array.isArray(b.spec.schedule) && b.spec.schedule.length === 0);
  const c = rcp.receiptReviewSpecFromWorkOrder(woOf([{ date: D(1), count: 0 }]));
  t('★ 일정 모양 오류 = 계약 막힘(receipt_schedule_count) — 조용히 고쳐 깔지 않는다', c.blockers.some(x => x.code === 'receipt_schedule_count'));
  t('발행 폼 보기 전용 카드(receiptSpecForScreen)에는 일정이 있을 때만 키가 생긴다(없으면 응답 불변)', 'schedule' in rcp.receiptSpecForScreen(woOf([{ date: D(1), count: 2 }])) && !('schedule' in rcp.receiptSpecForScreen(woOf(undefined))));
  // 결정 438 접수 뒤 잠금: 일정이 바뀌면 기본 입구(옛 수정·관리자 수정)는 receipt_shape — 리뷰웹 다른 길로 일정을 고칠 수 없다(Q6)
  const cur = woOf([{ date: D(1), count: 2 }]), nxt = woOf([{ date: D(1), count: 3 }]);
  const d0 = rcp.receiptAppendDecision(cur, nxt);
  t('★★ [Q6] 일정을 고칠 수 없는 입구(옵트인 없음)에서 일정이 바뀌면 receipt_shape 잠금', d0.locked.includes('receipt_shape') && d0.append.length === 0);
  const d1 = rcp.receiptAppendDecision(cur, cur);
  t('같은 일정 재전송은 통과(글 칸만 고치는 저장)', d1.locked.length === 0 && d1.invalid.length === 0);
  const d2 = rcp.receiptAppendDecision(cur, nxt, { schedule: { today: T0, takenToday: 0 } });
  t('★ 일정을 고칠 수 있는 입구(옵트인)에서는 내일 이후 변경 통과 · 그 밖은 그대로 잠금', d2.locked.length === 0 && d2.scheduleLock === null);
  const d3 = rcp.receiptAppendDecision(woOf([{ date: D(-1), count: 2 }]), woOf([{ date: D(-1), count: 3 }]), { schedule: { today: T0, takenToday: 0 } });
  t('★ 옵트인 입구에서도 지난 날 변경 = locked schedule + scheduleLock(past_date)', d3.locked.includes('schedule') && d3.scheduleLock && d3.scheduleLock.reason === 'past_date');
  const d4 = rcp.receiptAppendDecision(cur, woOf([{ date: D(1), count: 3 }], { place_address: 'x', 모르는키: 1 }), { schedule: { today: T0, takenToday: 0 } });
  t('옵트인이어도 일정 밖 모르는 키는 여전히 receipt_shape(넓히지 않는다)', d4.locked.includes('receipt_shape'));
  t('잠금 표에 「참여 일정」 이름표', /참여 일정/.test(rcp.RECEIPT_LOCK_LABELS.schedule));
}

/* ── B) 상태 엔진(순수) ───────────────────────────────────────────── */
console.log('\n▶ B) 상태 엔진 — 그날 참여 한도');
const st = require('../src/services/campaignState.service');
const C = { participation_mode: true, status: 'active', daily_limit: 2, recruit_total: 10, start_date: null, window_start: null, window_end: null, close_buffer_min: 10 };
const base = { activeHolds: 0, todayActiveHolds: 0, submittedAll: 0, todaySubmitted: 0, submittedBeforeToday: 0, receiptFree: 6 };
const nowD = new Date(NOW);
const sc = (list, taken = 0, extra = {}) => ({ ...base, receiptSchedule: { list, today: T0, takenToday: taken, takenByDate: { [T0]: taken } }, ...extra });
{
  const s1 = st.computeCampaignState(C, sc([{ date: T0, count: 5 }], 2), nowD);
  t('★ 오늘이 일정에 있고 한도가 남음 = open · 오늘 정원 = min(5, 쓴 2 + 남은 영수증 6) = 5 · 오늘 쓴 수 2', s1.state === 'open' && s1.dailyQuota === 5 && s1.todayCount === 2);
  const s2 = st.computeCampaignState(C, sc([{ date: T0, count: 5 }], 5), nowD);
  t('★★ 한도가 참 = 금일 완료(daily_done · receipt_day_full) · 다음 일정이 없으면 다시 열리는 시각 없음', s2.state === 'daily_done' && s2.stateReason === 'receipt_day_full' && s2.reopensAt === null && s2.nextWorkDate === null);
  const s2b = st.computeCampaignState(C, sc([{ date: T0, count: 5 }, { date: D(3), count: 2 }], 5), nowD);
  t('★ 한도가 찼고 다음 일정일이 있으면 그날로 다시 열림(내일이 아닐 수 있다)', s2b.state === 'daily_done' && s2b.nextWorkDate === D(3) && /^\d{4}-\d{2}-\d{2}T/.test(s2b.reopensAt || '') && kstYmd(Date.parse(s2b.reopensAt)) === D(3));
  const s3 = st.computeCampaignState(C, sc([{ date: D(2), count: 5 }], 0), nowD);
  t('★★ 오늘이 일정에 없음 = 오늘은 참여일 아님(daily_done · rest_day) + 다음 참여일', s3.state === 'daily_done' && s3.stateReason === 'rest_day' && s3.nextWorkDate === D(2) && !!s3.reopensAt);
  const s4 = st.computeCampaignState(C, sc([{ date: D(-3), count: 5 }, { date: D(-1), count: 5 }], 0), nowD);
  t('★ 마지막 일정일이 지남 = closed · schedule_ended(영속하지 않는 기존 「모집 종료」 관용) · 끝난 날 싣기', s4.state === 'closed' && s4.stateReason === 'schedule_ended' && s4.endDate === D(-1));
  const s5 = st.computeCampaignState(C, sc([{ date: T0, count: 5 }], 0, { receiptFree: 0 }), nowD);
  t('★★ [Q2] 영수증이 0 이면 일정이 남아도 막힘(종전 receipt_full · soft_full)', s5.state === 'soft_full' && s5.stateReason === 'receipt_full');
  const s5b = st.computeCampaignState(C, sc([{ date: T0, count: 5 }], 3, { receiptFree: 1 }), nowD);
  t('[Q2] 한도 5 · 오늘 3 · 영수증 1 → 정원 = min(5, 3+1) = 4 (영수증 장수와 일정은 독립)', s5b.state === 'open' && s5b.dailyQuota === 4);
  const s6 = st.computeCampaignState(C, { ...base, receiptSchedule: { unknown: true } }, nowD);
  t('★★ [fail-closed] 일정을 못 읽음(unknown) = 닫힘(soft_full · receipt_schedule_unknown) — 열려 있지 않다', s6.state === 'soft_full' && s6.stateReason === 'receipt_schedule_unknown');
  const s7 = st.computeCampaignState(C, base, nowD);
  t('★★ [Q4 호환] 일정 없음(receiptSchedule 없음) = 종전 그대로(날짜 무관 open · 정원 = 쓴 수 + 남은 영수증)', s7.state === 'open' && s7.dailyQuota === 6);
  const usable = { ok: true, dates: [D(5), D(6)], byDate: { [D(5)]: 3, [D(6)]: 3 }, firstDate: D(5), lastDate: D(6), totalSlots: 6, source: 'sheet' };
  const s8 = st.computeCampaignState(C, sc([{ date: T0, count: 5 }], 0), nowD, usable);
  t('★★★ [434] 시트 일정(참여일자 칸 파생 · 첫 날 5일 뒤)이 있어도 영수증 일정이 우선 — 「오픈 예정」으로 막지 않는다', s8.state === 'open' && s8.dailyQuota === 5);
  const s9 = st.computeCampaignState(C, sc([{ date: T0, count: 5 }], 0, { plans: { [T0]: 0 }, tableTodayFilled: 9, tableTodayQuota: 1 }), nowD, usable);
  t('★★★ [434] 날짜별 계획(0명 휴무)·작업표 오늘 채움이 있어도 영수증 일정만 본다', s9.state === 'open' && s9.dailyQuota === 5);
  const s10 = st.computeCampaignState(C, sc([{ date: T0, count: 5 }], 5, { activeHolds: 0, submittedAll: 5, todaySubmitted: 0 }), nowD);
  t('오늘 쓴 수는 영수증 표 참여일 기준(신청 시각 집계가 달라도 한도 판정은 영수증 표)', s10.state === 'daily_done' && s10.todayCount === 5);
  const nonReceipt = st.computeCampaignState(C, { ...base, receiptFree: undefined, receiptSchedule: { list: [{ date: D(5), count: 1 }], takenToday: 0 } }, nowD);
  t('★ 영수증 재료(receiptFree)가 없는 공고는 일정 재료가 와도 읽지 않는다(일반 리뷰 불변)', nonReceipt.state === 'open' && nonReceipt.dailyQuota === 2);
}

/* ── C) 정적 계약 ─────────────────────────────────────────────────── */
console.log('\n▶ C) 정적 계약(깔때기 순서 · 단일 출처)');
{
  const cs = S('src/services/campaignState.service.js');
  t('일정 재료는 영수증 재료 다음 맨 뒤에서 한 줄(_attachReceiptSchedule)로 싣는다(066 순서 계약)', /loadFreeByCampaign\(pool, ids\)[\s\S]{0,700}_attachReceiptSchedule\(pool, out, ids, now\)[\s\S]{0,900}return out;/.test(cs));   // ← 리뷰① 로 조회 실패 갈래(receiptUnknown 표지)가 사이에 들어와 {0,200}→{0,900}(검사 의미 불변: 영수증 재료 다음·return 앞 맨 뒤)
  t('★★ [리뷰①] 남은 영수증 조회 실패는 표지(receiptUnknown)로 싣고, 신청 처리기의 영수증 갈래가 잠금 안에서 닫는다(fail-closed)', /\} else \{[\s\S]{0,900}o\.receiptUnknown = true;[\s\S]{0,100}return out;/.test(cs) && /receiptApply && countsMap\.get\(id\) && countsMap\.get\(id\)\.receiptUnknown[\s\S]{0,200}ROLLBACK[\s\S]{0,200}receipt_schedule_unknown/.test(S('src/routes/campaign.routes.js')));
  t('일정이 있을 때 시트 일정(schedule)을 버린다(참여일자 칸 파생 일정이 끼지 않게)', /if \(rsc\) schedule = null;/.test(cs));
  t('「참여일자」·시트 일정·계획·오늘 채움을 영수증 판정에 다시 넣지 않았다(434 비움 4줄 그대로)', /if \(isReceipt\) \{\s*counts = \{ \.\.\.counts, plans: null, tableTodayFilled: undefined, tableTodayQuota: undefined,\s*tableTodaySubmitted: undefined, tableTodayActiveHolds: undefined \};/.test(cs));
  const rps = S('src/services/receiptPool.service.js');
  t('그날 참여 수도 receiptTakenSql 하나(사본 판정 없음)', /scheduleTakenByDate[\s\S]{0,900}\$\{receiptTakenSql\('p', '\$3'\)\}/.test(rps));
}


/* ── D) PGlite — 실제 신청 처리기 · 일정 재료 · 수정 판정 ──────────────── */
const TAB = '12월 가짜식당 영수증일정';
const WO = 'wo_receipt_sched';
const CAMP = 'camp_receipt_sched';
const OPT = '가짜식당 일정점';
const FID = n => `fake_receipt_${String(n).padStart(4, '0')}_abcdefghijk`;
const TEMPLATE = { core: ['번호', '구매일자', '주문번호', '수취인', 'id', '연락처', '주소', '은행', '계좌번호', '예금주', '결제금액', '리뷰', '입금', '비고'] };
async function openDb() {
  const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
  const db = new PGlite();
  const dir = path.join(SERVER, 'migrations');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    try { await db.exec(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { /* PGlite 에 없는 확장을 쓰는 몇 파일 — 이 시험의 표와 무관 */ }
  }
  return db;
}
function poolOf(db) {
  const query = async (sql, params) => {
    const r = await db.query(sql, params || []);
    return { rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length };
  };
  return { query, connect: async () => ({ query, release() {} }), on() {}, end: async () => {} };
}
function fakeRes() {
  const res = { statusCode: 200, body: null, headers: {}, sent: null };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.send = b => { res.sent = b; return res; };
  res.set = (k, v) => { res.headers[k] = v; return res; };
  res.setHeader = res.set;
  return res;
}
function handlerOf(router, method, p) {
  const layer = router.stack.find(l => l.route && l.route.path === p && l.route.methods[method]);
  return layer && layer.route.stack[layer.route.stack.length - 1].handle;
}

(async () => {
  console.log('\n▶ D) 실제 신청 처리기 · 일정 재료 · 수정 판정 (PGlite)');
  const db = await openDb();
  const pool = poolOf(db);
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  const q = (s, p) => pool.query(s, p);
  const rp = require('../src/services/receiptPool.service');
  const drive = require('../src/services/drive.service');
  drive.downloadFile = async (id) => ({ buffer: Buffer.from('IMG:' + id), mimeType: 'image/jpeg', name: id });
  await q(`INSERT INTO app_settings (key, value) VALUES ('worktable_template', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(TEMPLATE)]);

  const receipts = [1, 2, 3, 4, 5].map(n => ({ file_id: FID(n) }));
  const placeOf = (schedule, extra = {}) => ({ name: OPT, url: 'https://map.naver.com/p/entry/place/0000000', option_schema_version: 2, product_mode: 'none',
    base: { pay: 0, count: 5, daily: 0, review_type_mix: [] }, options: [],
    receipt: { review_deadline_days: 3, place_address: '서울 가짜구 가짜로 1', receipts, ...(schedule === undefined ? {} : { schedule }), ...extra } });
  const setSchedule = async (schedule, extra) => q('UPDATE work_orders SET product_options_json = $2 WHERE id = $1', [WO, JSON.stringify([placeOf(schedule, extra)])]);
  const woRow = { id: WO, title: TAB, work_kind: 'receipt', workboard_schema_version: 2, recruit_count: 5, review_fee: 5000, pay_amount: 0, start_date: null,
    product_options_json: JSON.stringify([placeOf([{ date: T0, count: 2 }, { date: D(2), count: 3 }])]) };
  await q(`INSERT INTO work_orders (id, title, work_kind, workboard_schema_version, recruit_count, review_fee, pay_amount, product_options_json, status)
           VALUES ($1, $2, 'receipt', 2, 5, 5000, 0, $3, 'published')`, [WO, TAB, woRow.product_options_json]);
  for (const r of receipts) await rp.registerReceiptUpload(r.file_id, { source: 'upload:intranet', mimeType: 'image/jpeg' });
  const acc = require('../src/services/sheetlessAccept.service');
  const made = await acc.createSheetlessWorktable({ workOrder: woRow, tabName: TAB, by: 'test' });
  t('준비: 일정이 있는 영수증 오더도 접수(계약 막힘 0) · 영수증 5장 묶음', !made.blockers || (made.ok !== false));
  const sheetId = made.sheetId;
  await q(`INSERT INTO tab_configs (sheet_id, tab_name, tab_gid, work_kind, sheetless, workboard_schema_version) VALUES ($1, $2, $3, 'receipt', TRUE, 2)`, [sheetId, TAB, made.gid]);
  await made.persist();
  await q(`INSERT INTO recruit_campaigns (id, title, status, participation_mode, linked_sheet_id, linked_tab_name, linked_tab_gid, work_kind,
             recruit_total, daily_limit, hold_ttl_min, multi_account_mode, review_fee)
           VALUES ($1, $2, 'active', TRUE, $3, $4, $5, 'receipt', 5, 5, 20, FALSE, 5000)`, [CAMP, OPT, sheetId, TAB, made.gid]);
  await q(`INSERT INTO campaign_options (campaign_id, opt_key, product_name, unit_kind, pay_amount, recruit_total, daily_limit, status, sort_order)
           VALUES ($1, $2, $2, 'product', 0, 5, 0, 'active', 0)`, [CAMP, OPT]);
  t('준비: 영수증 묶음 5장', (await rp.poolForTab(pool, sheetId, TAB)).length === 5);

  /* 일정 재료 */
  const sm0 = await rp.loadScheduleByCampaign(pool, [CAMP], new Date(NOW));
  const v0 = sm0.get(CAMP);
  t('★ 일정 재료: 일정 2일 · 오늘 한도 2 · 오늘 참여 0 · 오늘(KST) 기준', v0 && v0.list.length === 2 && v0.today === T0 && v0.takenToday === 0);
  await setSchedule(undefined);
  t('★ 일정 키 없음 = 재료 null(종전 동작)', (await rp.loadScheduleByCampaign(pool, [CAMP], new Date(NOW))).get(CAMP) === null);
  await setSchedule([]);
  t('★ 빈 일정 = 재료 null(종전 동작)', (await rp.loadScheduleByCampaign(pool, [CAMP], new Date(NOW))).get(CAMP) === null);
  await setSchedule([{ date: T0, count: 0 }]);
  t('★★ 모양이 틀린 일정 = unknown(닫힘 — 한도를 모르는 채 열지 않는다)', (await rp.loadScheduleByCampaign(pool, [CAMP], new Date(NOW))).get(CAMP).unknown === true);
  t('★★ 조회 실패 = null(호출부가 영수증 공고 전부를 닫는다)', (await rp.loadScheduleByCampaign({ query: async () => { throw new Error('x'); } }, [CAMP], new Date(NOW))) === null);
  await setSchedule([{ date: T0, count: 2 }, { date: D(2), count: 3 }]);

  /* 실제 신청 처리기 */
  const wk = require('../src/utils/workKind');
  t('배포 그대로: 영수증 준비 완료(안전핀 없음)', wk.isWorkKindReady('receipt') === true);
  const campaignRoutes = require('../src/routes/campaign.routes');
  const apply = handlerOf(campaignRoutes, 'post', '/:id/apply');
  const call = async (h, { body = {}, params = {}, query = {}, headers = {} } = {}) => {
    const res = fakeRes(); let err = null;
    await h({ body, params, query, headers, ip: '127.0.0.1', get: () => '' }, res, e => { err = e; });
    if (err) throw err;
    return res;
  };
  const people = [['가짜하나', '01011112222'], ['가짜둘', '01033334444'], ['가짜셋', '01055556666'], ['가짜넷', '01077778888']];
  for (const [n, ph] of people) {
    await q(`INSERT INTO reviewers (name, phone, bank_name, bank_account, account_holder, address) VALUES ($1, $2, '가짜은행', $3, $1, '서울 가짜구')`, [n, ph, '000-' + ph.slice(-4)]);
  }
  const rs = require('../src/services/reviewerSession.service');
  const who = async (i) => {
    const [n, ph] = people[i]; const p8 = ph.slice(-8);
    const id = (await q('SELECT id FROM reviewers WHERE phone8 = $1', [p8])).rows[0].id;
    return { name: n, phone: ph, p8, id, H: { 'x-reviewer-token': rs.issueReviewerSession({ ownerReviewerId: id, loginName: n, loginPhone8: p8 }) } };
  };
  const A = await who(0), B = await who(1), Cc = await who(2), Dd = await who(3);
  const doApply = async (p) => call(apply, { params: { id: CAMP }, body: { name: p.name, phone: p.phone, optionKey: OPT }, headers: p.H });
  const stateNow = async () => {
    const m = await st.fetchCampaignCounts(pool, [CAMP], new Date());
    return st.computeCampaignState({ participation_mode: true, status: 'active', daily_limit: 5, recruit_total: 5, start_date: null, window_start: null, window_end: null, close_buffer_min: 10 }, m.get(CAMP), new Date());
  };
  const left = async () => (await rp.freeCountsForTab(pool, sheetId, TAB)).free;

  const s0 = await stateNow();
  t('★ 깔때기(fetchCampaignCounts)를 거친 상태: 오늘 한도 2 → open · 정원 2', s0.state === 'open' && s0.dailyQuota === 2 && s0.todayCount === 0);
  const rA = await doApply(A), rB = await doApply(B);
  t('★★★ 한도 2 에 두 명 참여 → 둘 다 받는다 · 영수증 2장 사용', rA.statusCode === 200 && rA.body.ok && rB.statusCode === 200 && rB.body.ok && await left() === 3);
  const joinedA = (await q('SELECT joined_date::text AS j FROM receipt_pool WHERE id = (SELECT receipt_pool_id FROM campaign_applications WHERE id = $1)', [rA.body.applicationId])).rows[0].j;
  t('참여일 = 오늘(KST) — 그날 참여 수의 재료', joinedA === T0);
  const rC = await doApply(Cc);
  t('★★★ 세 번째 = 거절(409 · daily_done · 금일 완료 문구) · 영수증은 3장 그대로(점유 0)', rC.statusCode === 409 && rC.body.reason === 'daily_done' && /금일 완료/.test(rC.body.error) && await left() === 3);
  const s1 = await stateNow();
  t('★ 상태 = 금일 완료(receipt_day_full) · 다음 참여일 = 모레 · 오늘 쓴 수 2', s1.state === 'daily_done' && s1.stateReason === 'receipt_day_full' && s1.nextWorkDate === D(2) && s1.todayCount === 2);
  // 리뷰 전 취소 = 그날 칸도 돌아온다(영수증이 돌아오는 것과 같은 방식 — 새 쓰기 0)
  await q(`UPDATE campaign_applications SET status = 'cancelled' WHERE id = $1`, [rA.body.applicationId]);
  const s2 = await stateNow();
  t('★ 리뷰 전 취소 → 오늘 칸이 돌아와 다시 open(참여 수 1)', s2.state === 'open' && s2.todayCount === 1);
  const rC2 = await doApply(Cc);
  t('돌아온 칸에 다시 참여 가능 → 다시 금일 완료', rC2.statusCode === 200 && (await stateNow()).state === 'daily_done');

  // 오늘이 일정에 없는 날
  await setSchedule([{ date: D(2), count: 3 }]);
  const rD = await doApply(Dd);
  t('★★★ 오늘이 일정에 없음 → 거절(409 · daily_done · 「오늘은 참여일이 아니에요」) · 영수증 점유 0', rD.statusCode === 409 && rD.body.reason === 'daily_done' && /참여일이 아니에요/.test(rD.body.error) && await left() === 3);
  const s3 = await stateNow();
  t('★ 상태 = 오늘은 참여일 아님(rest_day) · 다음 참여일 표시', s3.state === 'daily_done' && s3.stateReason === 'rest_day' && s3.nextWorkDate === D(2));
  // 일정이 모두 지남
  await setSchedule([{ date: D(-3), count: 3 }, { date: D(-1), count: 2 }]);
  const rD2 = await doApply(Dd);
  const s4 = await stateNow();
  t('★ 마지막 일정일이 지남 → 일정 끝(closed · schedule_ended) · 참여 거절 · 영수증은 남아 있다', s4.state === 'closed' && s4.stateReason === 'schedule_ended' && rD2.statusCode === 409 && /일정이 모두 끝났어요/.test(rD2.body.error) && await left() === 3);
  // 일정을 못 읽음
  await setSchedule([{ date: T0, count: 'x' }]);
  const rD3 = await doApply(Dd);
  t('★★★ 모양이 틀린 일정 → 닫힘(409 receipt_schedule_unknown) · 영수증 점유 0(열려 있지 않다)', rD3.statusCode === 409 && rD3.body.reason === 'receipt_schedule_unknown' && await left() === 3 && (await stateNow()).stateReason === 'receipt_schedule_unknown');
  // 일정 없음 = 종전 동작
  await setSchedule(undefined);
  const rD4 = await doApply(Dd);
  t('★★★ [Q4 호환] 일정 없음 → 종전 동작(날짜 무관 · 남은 영수증이 있으면 참여)', rD4.statusCode === 200 && rD4.body.ok && await left() === 2);
  await q(`UPDATE campaign_applications SET status = 'cancelled' WHERE campaign_id = $1 AND status IN ('applied','submitted')`, [CAMP]);
  await q(`UPDATE receipt_pool SET joined_date = NULL, review_deadline = NULL WHERE sheet_id = $1 AND tab_name = $2`, [sheetId, TAB]);
  t('정리: 영수증 5장 모두 다시 남음', await left() === 5);

  // 영수증이 먼저 떨어짐(Q2)
  await setSchedule([{ date: T0, count: 9 }]);
  await q(`UPDATE receipt_pool SET reviewed_at = NOW() WHERE sheet_id = $1 AND tab_name = $2`, [sheetId, TAB]);
  const rD5 = await doApply(Dd);
  const s5 = await stateNow();
  t('★★ [Q2] 한도 9 가 남아도 영수증이 0 이면 막힘(종전 「영수증이 모두 나갔어요」 · receipt_sold_out)', rD5.statusCode === 409 && rD5.body.reason === 'receipt_sold_out' && s5.state === 'soft_full' && s5.stateReason === 'receipt_full');
  await q(`UPDATE receipt_pool SET reviewed_at = NULL, joined_date = NULL WHERE sheet_id = $1 AND tab_name = $2`, [sheetId, TAB]);

  /* ── E) 일정 미달 알림(사용자 확정 Q3) ─────────────────────────── */
  console.log('\n▶ E) 미달 알림 — 그날이 끝난 뒤 한 번만 · 이월 없음');
  const ops = require('../src/services/campaignOptionPause.service');
  await q(`UPDATE campaign_applications SET status = 'cancelled' WHERE campaign_id = $1 AND status IN ('applied','submitted')`, [CAMP]);
  await q(`UPDATE receipt_pool SET joined_date = NULL, review_deadline = NULL, reviewed_at = NULL WHERE sheet_id = $1 AND tab_name = $2`, [sheetId, TAB]);
  await q(`UPDATE recruit_campaigns SET created_at = NOW() - interval '30 days' WHERE id = $1`, [CAMP]);
  const poolIds = (await q('SELECT id FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2 ORDER BY pool_seq', [sheetId, TAB])).rows.map(r => r.id);
  let tk = 0;
  const takeOn = async (idx, day) => {
    tk++;
    await q(`INSERT INTO campaign_applications (campaign_id, applicant_name, applicant_phone, phone8, owner_phone8, status, expires_at, hold_token, receipt_pool_id, submitted_at)
             VALUES ($1, '가짜시험', $2, $3, $3, 'submitted', NOW(), $4, $5, NOW())`, [CAMP, '0107777' + String(tk).padStart(4, '0'), '7777' + String(tk).padStart(4, '0'), 'sk' + tk, poolIds[idx]]);
    await q('UPDATE receipt_pool SET joined_date = $2::date WHERE id = $1', [poolIds[idx], day]);
  };
  // D(-3) 한도 5 중 2건 참여 → 3건 미달 · D(-1) 한도 1 중 1건 → 미달 없음 · 오늘 한도 3 중 1건(아직 안 끝난 날) · 모레 한도 2
  await setSchedule([{ date: D(-3), count: 5 }, { date: D(-1), count: 1 }, { date: T0, count: 3 }, { date: D(2), count: 2 }]);
  await takeOn(0, D(-3)); await takeOn(1, D(-3)); await takeOn(2, D(-1)); await takeOn(3, T0);
  const o1 = await ops.sweepReceiptShortfalls({ pool, now: new Date(NOW) });
  t('★ 지난 날 중 미달인 날만 알림 1건(D-3: 5건 중 2건 참여 → 3건 미달) · 가득 찬 날·오늘·미래는 없음', o1.ok && o1.opened === 1);
  const list1 = (await ops.listOpenAlerts({ pool })).items.filter(x => x.kind === 'receipt_short');
  t('★ 알림 문장(서버 notice): 「M/D(요일) N건 미달 — 공고명」 · 이월 없음 안내', list1.length === 1 && list1[0].notice.title === `🧾 ${RS.ymdLabel(D(-3))} 3건 미달 — ${OPT}` && /다음 날로 넘어가지 않아요/.test(list1[0].notice.body) && /5건 중 2건/.test(list1[0].notice.body), list1[0] && list1[0].notice);
  // ★ PR #1956 리뷰 ② — 미달 알림이 뜬 뒤 공고 옵션 저장(closeStaleForCampaign)이 「활성 옵션과 안 맞는 알림」으로 보고 지우면 확인 없이 사라지고 다시 안 생긴다
  {
    const cl = await pool.connect();
    await ops.closeStaleForCampaign(cl, CAMP);
    const stillOpen = (await ops.listOpenAlerts({ pool })).items.filter(x => x.kind === 'receipt_short');
    const gone = (await q(`SELECT COUNT(*)::int AS n FROM campaign_option_alerts WHERE campaign_id = $1 AND kind = 'receipt_short' AND resolution = 'gone'`, [CAMP])).rows[0].n;
    t('★★★ [리뷰②] 공고 옵션 저장(closeStaleForCampaign)이 미달 알림을 지우지 않는다 — 확인 전엔 그대로 열려 있다', stillOpen.length === 1 && gone === 0);
    const o1b = await ops.sweepReceiptShortfalls({ pool, now: new Date(NOW) });
    t('★★ 옵션 저장 뒤에도 같은 날 알림을 다시 만들지 않는다(한 번만)', o1b.opened === 0 && (await ops.listOpenAlerts({ pool })).items.filter(x => x.kind === 'receipt_short').length === 1);
    // 같은 부류 점검 — 공고 전체 알림(receipt_out · opt_key '')도 안 지운다 · 사라진 상품의 일반 알림은 종전대로 닫는다
    await q(`INSERT INTO campaign_option_alerts (campaign_id, opt_key, kind, report_count) VALUES ($1, '', 'receipt_out', 0), ($1, '없어진상품', 'soldout_report', 1)`, [CAMP]);
    await ops.closeStaleForCampaign(cl, CAMP);
    const open2 = (await q(`SELECT kind FROM campaign_option_alerts WHERE campaign_id = $1 AND resolved_at IS NULL ORDER BY kind`, [CAMP])).rows.map(r => r.kind);
    t('[같은 부류] 공고 전체 알림(receipt_out)은 그대로 · 사라진 상품의 옛 알림은 종전대로 닫힘', open2.includes('receipt_out') && open2.includes('receipt_short') && !open2.includes('soldout_report'));
    await q(`DELETE FROM campaign_option_alerts WHERE campaign_id = $1 AND kind = 'receipt_out'`, [CAMP]);
    if (cl.release) cl.release();
  }
  const o2 = await ops.sweepReceiptShortfalls({ pool, now: new Date(NOW) });
  t('★★ 같은 날 판정을 다시 돌려도 새로 열지 않는다(한 번만)', o2.ok && o2.opened === 0 && (await ops.listOpenAlerts({ pool })).items.filter(x => x.kind === 'receipt_short').length === 1);
  const ack = await ops.resolveAlert({ id: list1[0].id, action: 'ack', pool, by: '가짜관리자' });
  t('[확인했어요] = 닫힘', ack.ok === true && (await ops.listOpenAlerts({ pool })).items.filter(x => x.kind === 'receipt_short').length === 0);
  const o3 = await ops.sweepReceiptShortfalls({ pool, now: new Date(NOW) });
  t('★★ 확인으로 닫은 알림을 다음 판정이 다시 만들지 않는다(날짜마다 한 번만)', o3.opened === 0 && (await ops.listOpenAlerts({ pool })).items.filter(x => x.kind === 'receipt_short').length === 0);
  // 하루가 지나면(내일 자정 이후 최초 판정) 어제(오늘)의 미달이 열린다 — 오늘 한도 3 중 1건
  const o4 = await ops.sweepReceiptShortfalls({ pool, now: new Date(NOW + DAY) });
  const list4 = (await ops.listOpenAlerts({ pool })).items.filter(x => x.kind === 'receipt_short');
  t('★ 그날이 끝난 뒤(다음 날 첫 판정) 비로소 열린다 — 오늘 3건 중 1건 참여 → 2건 미달', o4.opened === 1 && list4.length === 1 && list4[0].notice.title === `🧾 ${RS.ymdLabel(T0)} 2건 미달 — ${OPT}`, list4[0] && list4[0].notice);
  await ops.resolveAlert({ id: list4[0].id, action: 'ack', pool, by: '가짜관리자' });
  // 공고가 열리기 전 날은 세지 않는다
  await q(`DELETE FROM campaign_option_alerts WHERE campaign_id = $1`, [CAMP]);
  await q(`UPDATE recruit_campaigns SET created_at = $2::date + interval '9 hours' WHERE id = $1`, [CAMP, D(-2)]);
  const o5 = await ops.sweepReceiptShortfalls({ pool, now: new Date(NOW) });
  t('★ 공고가 만들어지기 전 날(D-3)은 채울 방법이 없었으므로 알림 없음', o5.opened === 0);
  // 보관된 공고 · 일정 없는 오더는 알림 없음
  await q(`UPDATE recruit_campaigns SET created_at = NOW() - interval '30 days', archived_at = NOW() WHERE id = $1`, [CAMP]);
  t('보관된 공고는 알림 없음', (await ops.sweepReceiptShortfalls({ pool, now: new Date(NOW) })).opened === 0);
  await q(`UPDATE recruit_campaigns SET archived_at = NULL WHERE id = $1`, [CAMP]);
  await setSchedule(undefined);
  t('★ [Q4 호환] 일정 없는 영수증 오더는 알림 없음(종전 동작)', (await ops.sweepReceiptShortfalls({ pool, now: new Date(NOW) })).opened === 0);
  await setSchedule([{ date: D(-3), count: 5 }]);
  const failPool = { query: async (sql, p) => { if (/FROM recruit_campaigns rc/.test(sql)) throw new Error('x'); return pool.query(sql, p); }, connect: pool.connect };
  const o6 = await ops.sweepReceiptShortfalls({ pool: failPool, now: new Date(NOW) });
  t('★ 판정 실패는 삼킨다(ok:false · 던지지 않음 — 참여·상태 판정과 무관)', o6.ok === false && o6.opened === 0);
  t('정적: 새벽 판정 · 매시간 따라잡기 · 시작 1분 뒤(끄기 RECEIPT_SCHEDULE_ALERT_CRON=0)', /RECEIPT_SCHEDULE_ALERT_CRON !== '0'[\s\S]{0,1200}'3 0 \* \* \*'[\s\S]{0,300}'17 \* \* \* \*'/.test(S('src/jobs/cron.js')));

  /* ── F) PR #1956 리뷰 ① — 남은 영수증 조회가 실패해도 하루 한도를 넘겨 받지 않는다 ─────────── */
  console.log('\n▶ F) 남은 영수증 조회 실패 + 하루 한도 — fail-closed');
  await q(`UPDATE campaign_applications SET status = 'cancelled' WHERE campaign_id = $1 AND status IN ('applied','submitted')`, [CAMP]);
  await q(`UPDATE receipt_pool SET joined_date = NULL, review_deadline = NULL, reviewed_at = NULL WHERE sheet_id = $1 AND tab_name = $2`, [sheetId, TAB]);
  await q(`DELETE FROM campaign_option_alerts WHERE campaign_id = $1`, [CAMP]);
  await setSchedule([{ date: T0, count: 2 }]);
  const fA = await doApply(A), fB = await doApply(B);
  t('준비: 한도 2 에 두 명 참여', fA.statusCode === 200 && fB.statusCode === 200 && await left() === 3);
  const realFree = rp.loadFreeByCampaign;
  rp.loadFreeByCampaign = async () => null;   // 남은 영수증 조회 실패(= null) — 일정 재료도 같이 못 실린다
  let fC;
  try { fC = await doApply(Cc); } finally { rp.loadFreeByCampaign = realFree; }
  t('★★★ [리뷰①] 남은 영수증 조회가 실패해도 세 번째(한도 2 초과)는 받지 않는다(409) · 영수증 점유 0', fC.statusCode === 409 && !(fC.body && fC.body.ok) && await left() === 3);
  const fCnt = (await q(`SELECT COUNT(*)::int AS n FROM campaign_applications WHERE campaign_id = $1 AND status IN ('applied','submitted')`, [CAMP])).rows[0].n;
  t('살아 있는 신청은 둘뿐(세 번째가 새로 생기지 않음)', fCnt === 2);
  const fC2 = await doApply(Cc);
  t('조회가 돌아오면 같은 한도 판정(daily_done)으로 거절 — 종전 동작 그대로', fC2.statusCode === 409 && fC2.body.reason === 'daily_done');
  // 다른 종류·일정 없음은 불변: 일정 없는 영수증 공고도 조회 실패 중에는 닫힘(영수증 한 장을 무심코 쓰지 않는다)이지만 조회가 돌아오면 종전대로 참여
  await setSchedule(undefined);
  const fC3 = await doApply(Cc);
  t('일정 없음(Q4 호환) · 조회 정상 → 종전대로 참여', fC3.statusCode === 200 && fC3.body.ok);
  await q(`UPDATE campaign_applications SET status = 'cancelled' WHERE campaign_id = $1 AND status IN ('applied','submitted')`, [CAMP]);
  await q(`UPDATE receipt_pool SET joined_date = NULL, review_deadline = NULL, reviewed_at = NULL WHERE sheet_id = $1 AND tab_name = $2`, [sheetId, TAB]);
  global.__sched = { pool, q, rp, sheetId, TAB, CAMP, WO, setSchedule, call, doApply, A, B, Cc, Dd, stateNow, left };
  console.log(`\n✅ 영수증 참여 일정 A~F ${pass}건 통과`);
})().catch(e => { console.error('\n❌ 실패:', e && e.stack || e); process.exit(1); });
