/**
 * campaignState.service.js — 리뷰어 직접참여 캠페인 상태엔진 (PRD §03·§06-B)
 *
 * 원칙:
 *  - 상태는 저장하지 않고 매 요청 시 계산(드리프트·크론 누락 없음). 단 closed(종착)만은
 *    제출확정 트랜잭션이 recruit_campaigns.status='closed'로 영속화한다(비단조 플립 방지).
 *  - 유효 홀드 판정은 항상 시각 기준: status='applied' AND expires_at > now().
 *    만료 스윕(cron)은 정리용일 뿐 — 크론이 죽어도 카운터가 오염되지 않는다.
 *  - dailyQuota는 KST 일 시작 시점에 고정: min(daily_limit, recruit_total - 전일까지 누적확정).
 *    오늘 확정분이 분자·분모 양쪽에서 차감되는 이중차감을 막는다(recruit_total<=0 = 무제한 → daily_limit).
 *  - participation_mode=false(레거시 공고)는 이 엔진을 타지 않는다(현행 status+max_slots 로직 유지).
 */

// 주말 미게시(104) 판정은 게시 차단과 같은 함수를 쓴다(사본 금지 — 카드 표기 ≡ apply 게이트).
const { isWeekendClosedOn, closedKindOn } = require('./campaignWeekend.service');
// ★ 결정 228: 순차진행 = 날짜별 상품 일정표(단일 출처 — 참여·하루 몫·앞날 예상·작업표·관리자 화면이 같은 표를 본다).
const { buildSequentialSchedule, nextDateFor: _seqNextDateFor } = require('../utils/sequentialSchedule');
const { unitInflowType } = require('../utils/unitInflow');   // ★ 결정 333 — 선택지마다 유입방식

const KST_OFFSET_MS = 9 * 3600 * 1000; // Asia/Seoul 고정 +9 (DST 없음)

/** 'HH:MM' | 'HH:MM:SS' → 자정 기준 분. 잘못된 값은 null */
function timeStrToMinutes(t) {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(t || '').trim());
  if (!m) return null;
  const hh = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  if (hh === 24 && mm === 0) return 1440; // PG TIME '24:00:00' 허용(자정 종료 창) — 무신호 closed 위장 방지(레드 #10)
  if (hh > 23 || mm > 59) return null;
  return hh * 60 + mm;
}

/** now의 KST 기준 자정(일 시작)을 UTC Date로 */
function kstDayStartUtc(now = new Date()) {
  const k = new Date(now.getTime() + KST_OFFSET_MS);
  return new Date(Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), k.getUTCDate()) - KST_OFFSET_MS);
}

/** now의 KST 기준 "자정 이후 경과 분" */
function kstMinutesOfDay(now = new Date()) {
  const k = new Date(now.getTime() + KST_OFFSET_MS);
  return k.getUTCHours() * 60 + k.getUTCMinutes();
}

/** 오늘(KST) 특정 TIME 문자열 시각 → UTC Date (없으면 null) */
function kstTodayAt(timeStr, now = new Date()) {
  const mins = timeStrToMinutes(timeStr);
  if (mins === null) return null;
  return new Date(kstDayStartUtc(now).getTime() + mins * 60 * 1000);
}

/**
 * 특정 KST 날짜('YYYY-MM-DD')의 오픈 시각 → UTC ISO. 시간창 없으면(자율주문) 그날 KST 자정.
 * daily_done 카드의 "다시 열릴 때까지" 카운트다운 기준값을 만드는 데 쓴다.
 */
function kstDateAtIso(isoDate, minutesOfDay) {
  if (!isoDate) return null;
  const base = Date.parse(isoDate + 'T00:00:00+09:00');
  if (Number.isNaN(base)) return null;
  return new Date(base + (minutesOfDay || 0) * 60000).toISOString();
}

/** DATE 값(문자열 'YYYY-MM-DD' 또는 pg Date 객체) → 'YYYY-MM-DD' 문자열. 무효/없음은 null */
function dateOnlyStr(v) {
  if (!v) return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(v).trim());
  return m ? m[1] : null;
}

/** now의 KST 날짜 문자열 'YYYY-MM-DD' */
function kstTodayStr(now = new Date()) {
  return new Date(now.getTime() + KST_OFFSET_MS).toISOString().slice(0, 10);
}

/** 시트 일정에서 오늘까지(포함) 누적 계획 건수 — 미달분 이월의 분모 */
function plannedThrough(schedule, isoDate) {
  let sum = 0;
  for (const { date, slots } of schedule.dates) {
    if (date <= isoDate) sum += slots;
    else break;                       // dates는 오름차순 정렬 계약
  }
  return sum;
}

/** isoDate 다음의 첫 진행일(없으면 null) — 휴무일 안내용 */
function nextWorkDate(schedule, isoDate) {
  for (const { date } of schedule.dates) if (date > isoDate) return date;
  return null;
}

/** 'YYYY-MM-DD' + n일 → 'YYYY-MM-DD'. 형식 밖이면 null.
 *  ★ Date 산술이 아니라 UTC 자정으로만 다룬다(서버 TZ 무관 — koreanDate 규율). */
function addIsoDays(isoDate, n) {
  const base = Date.parse(String(isoDate || '') + 'T00:00:00Z');
  if (Number.isNaN(base)) return null;
  return new Date(base + n * 86400000).toISOString().slice(0, 10);
}

/** 그날의 오픈 시각(자정 기준 분) — 자율주문은 0(KST 자정), 시간창이 있으면 window_start.
 *  ★★ "다시 열리는 시각"을 만드는 자리가 셋(금일마감·휴무일·주말 재개)이라 **한 곳**에서 정한다.
 *    사본을 두면 자율주문 공고에서 한쪽만 9시로 찍히는 식으로 조용히 갈린다. */
function openMinutesFor(c) {
  const allDay = !c || (!c.window_start && !c.window_end);
  return allDay ? 0 : (timeStrToMinutes(c.window_start) || 0);
}

// "다시 오픈" 후보를 훑는 최대 일수. 60일 안에 못 찾으면 종전 동작(첫 후보)으로 접는다.
const NEXT_OPEN_SCAN_DAYS = 60;

/**
 * fromDateStr **다음**으로 실제로 열리는 날('YYYY-MM-DD') — 카드의 "다시 오픈" 표기 기준.
 *
 * 건너뛰는 날 2종(둘 다 **이미 존재하는 판정**을 그대로 쓴다 — 사본 0):
 *   ① 주말 미게시(104) — `isWeekendClosedOn`(campaignWeekend.service). apply 게이트가 막는 날과
 *      **같은 판정**이라 "카드는 토요일 오픈이라 했는데 토요일엔 막히는" 상태가 생길 수 없다.
 *   ② 그날 명시 조절이 **0명**(095) — `planOverrideFor`. 0 = "그날은 안 연다"가 095 의 뜻이고,
 *      아래 휴무일·일정종료 판정(`!(ovToday > 0)`)이 이미 같은 의미로 쓰고 있다.
 *
 * ★ 시트 일정(063)이 있으면 후보는 그 진행일만 훑는다(종전 nextWorkDate 계약 유지).
 * ★★ 못 찾으면 **null 이 아니라 첫 후보(=종전 동작)** 로 접는다 — 카운트다운이 사라지면 카드가
 *   아무 말도 못 하게 된다(모르는 것을 감추기보다 종전 표기를 유지한다).
 */
function nextOpenDate(c, fromDateStr, sch, plans) {
  const first = sch ? nextWorkDate(sch, fromDateStr) : addIsoDays(fromDateStr, 1);
  if (!first) return null;
  let d = first;
  for (let i = 0; i < NEXT_OPEN_SCAN_DAYS && d; i++) {
    const closed = isWeekendClosedOn(c, d, plans) || planOverrideFor(plans, d) === 0;
    if (!closed) return d;
    d = sch ? nextWorkDate(sch, d) : addIsoDays(d, 1);
  }
  return first;   // 스캔 안에서 못 찾음 = 종전 동작 유지(빈 값으로 두지 않는다)
}

/**
 * 다음 오픈 순간 — { date:'YYYY-MM-DD', iso:UTC ISO } (계산 불가면 null).
 * 상태엔진 밖(카드 투영 = 주말 미게시 재개 표기)에서도 **같은 판정**을 쓰게 하는 창구.
 */
function nextOpenAt(c, counts, now = new Date(), schedule = null) {
  if (!c) return null;
  const sch = isUsableSchedule(schedule) ? schedule : null;
  const plans = (PLAN_ENABLED && counts && counts.plans) || null;
  const date = nextOpenDate(c, kstTodayStr(now), sch, plans);
  if (!date) return null;
  return { date, iso: kstDateAtIso(date, openMinutesFor(c)) };
}

/** 시트 일정으로 볼 수 있는 값인지(날짜 2종 이상 + 정렬된 dates 보유) */
function isUsableSchedule(s) {
  return !!(s && s.ok && Array.isArray(s.dates) && s.dates.length >= 2 && s.byDate);
}

// ── 일 모집한도 미달분 이월(066) ──
// 어제 5명 부족하면 오늘 한도를 그만큼 올리고, 다 채우면 내일 원래 한도로 돌아온다
// (관리자가 손으로 20↔25를 오가던 작업의 자동화).
const CARRY_ENABLED = process.env.CAMPAIGN_DAILY_CARRY !== '0';
// ── 날짜별 모집 계획(095) ──
// 관리자가 특정 날짜의 모집 인원을 조절하면(campaign_daily_plans) 그 값이 그날의 계획이 된다.
// 계획 행이 없는 캠페인/날짜 = 기본 일건수(daily_limit) — 옵트인이라 기존 동작 100% 불변.
// 킬스위치: CAMPAIGN_DAILY_PLAN=0 이면 계획표 전체 무시(전건 기존 동작 즉시 복귀).
const PLAN_ENABLED = process.env.CAMPAIGN_DAILY_PLAN !== '0';

// ── 표(주문 원장) 기준 총량 게이트(2단계) ──
// 'off' | 'observe' | 'on'(기본). off = 집계 쿼리 0(완전 킬스위치 · 되돌리기 = env 만).
// observe = counts.linked 만 싣고 게이트 무변경 — 긴급 진단 때만 명시적으로 사용한다.
// on = soft_full 게이트 반영(stateReason:'table_over_total' · 비영속 — maybePersistClosed 무접촉).
// ★★ 게이트 재료는 campaign_participants(작업표 줄)가 아니라 order_submissions(주문 원장) —
//   선기입 이름만 줄(참여 소각)·링크 오염·투영 지연이 정원 계산에 못 들어오게 하는 구조적 선택.
//   표시(카드 누적)는 작업표 줄(archiveSuggest.filled)이 맡는다 — 두 재료의 용도가 다르다.
// ── 발주(작업오더) 정원 폴백 ─────────────────────────────────────────────────
// ★★ 공고의 총인원·일건수가 **미설정(0)** 이면 연결된 작업오더의 총건수·일건수를
//   **실제 정원으로 적용**한다(사용자 확정 2026-08-21 — "단순 표시가 아니라 실제 적용").
//   종전에는 recruit_total=0 = "무제한"이라 100건짜리 작업이 무제한으로 열려 있었고,
//   같은 화면에서 참여자 게이지만 발주 총건수(/100)를 봐 **한 화면에 두 숫자**가 있었다.
// ★ 공고에 값이 있으면 언제나 공고가 이긴다(폴백은 0/미설정일 때만) — 판정 규칙 자체는
//   `linkedRecruitQuota.displayRecruitTotal` 한 곳이고 여기서는 그것을 그대로 태운다(사본 0).
// ★★ 비영속 — `maybePersistClosed` 는 DB 의 `rc.recruit_total > 0` 을 그대로 보므로 이 폴백으로
//   status='closed' 가 굳는 일이 구조적으로 없다. 발주 건수가 바뀌거나 공고에 총인원을 넣으면
//   그 순간 다시 반영된다(표 기준 게이트와 같은 규율).
// ★ 킬스위치 `CAMPAIGN_ORDER_QUOTA=0` = 재료 미부착 = 전건 종전 동작 즉시 복귀.
const ORDER_QUOTA_ENABLED = process.env.CAMPAIGN_ORDER_QUOTA !== '0';

// ── 확정 인원 기준(결정 184 · 사용자 확정 2026-09-27 「A — 신청·주문 중 큰 값」) ──
// 'max'(기본) = 어제까지 확정·이월/보류 기준선 이후 확정을 **구간마다 신청·주문 중 큰 값**으로 센다.
//   공고를 거치지 않은 실구매(대신 제출·외부 모집·늦은 구매)도 남은 자리·이월·예상 종료일·작업표 날짜에 들어간다.
//   ★ 오늘 확정(todaySubmitted)은 합치지 않는다 — 신청 게이트는 이미 작업표 오늘 채움(tableTodayFilled)으로
//     공고 밖 참여를 세고, 탭 공유 공고의 오늘 합산(_groupedTableTodayCounts)이 공고마다 합친 값을 **다시 더해**
//     같은 주문을 두 번 센다(레드팀 R1) · 주문만 저장되고 홀드가 남은 건이 오늘 두 번 세진다(Y1).
// 'applications' = 종전(신청 기록만) — 되돌리기 = env 만.
const COUNT_BASIS = String(process.env.CAMPAIGN_COUNT_BASIS || 'max').toLowerCase() === 'applications' ? 'applications' : 'max';

/**
 * fetchCampaignCounts 깔때기 안에서 — 연결 작업표의 주문 원장 구간 수와 신청 구간 수를 **구간마다 큰 값**으로 합친다.
 * ★ 합치는 것: submittedBeforeToday · carry.submittedSince · hold.submittedSince. (todaySubmitted 는 합치지 않는다 — 위 스위치 주석)
 * ★ 표(주문 원장) 기준 게이트가 켜졌을 때(`CAMPAIGN_TABLE_QUOTA=on`)만 — observe 에서 합치면 총원 마감(soft_full)은
 *   신청 기준인데 하루 인원만 0 으로 잘려 매일 "내일 다시 오픈"으로 영구히 잠긴다(레드팀 Y4 · 031 "on 은 사람이 결정").
 * ★★ submittedAll 은 합치지 않는다 — soft_full(총원 마감)의 `usedAll` 재료이고, 주문 기준 마감은 이미
 *   `table_over_total`(비영속) 경로가 맡는다. 합치면 031 의 두 경로 분리가 무너진다(완화 금지).
 * ★ 공유 작업표(한 탭에 공고 둘 이상)·탭 없음·조회 실패·구간 수 없음(구버전 캐시) = 합치지 않는다(종전 · 정원을 좁히지 않는다).
 * ★ 원래 신청 수는 `applications` 에 보존한다(진단·표시용).
 */
function _mergeCountBasis(o) {
  if (COUNT_BASIS !== 'max' || TABLE_QUOTA_MODE !== 'on' || !o) return;
  const L = o.linked;
  if (!L || !L.ok || L.noTab || L.sharedTab || !Number.isFinite(L.ordersBefore)) return;
  o.applications = {
    submittedBeforeToday: o.submittedBeforeToday,
    carrySince: o.carry ? o.carry.submittedSince : null, holdSince: o.hold ? o.hold.submittedSince : null,
  };
  o.submittedBeforeToday = Math.max(Number(o.submittedBeforeToday) || 0, L.ordersBefore);
  // ★ 오늘 주문은 **남은 자리·앞날 예상 전용** 재료로 따로 싣는다(Codex 리뷰) — todaySubmitted(오늘 판정 재료)에는 섞지 않는다.
  //   없으면 "총 100 · 어제까지 90 · 오늘 공고 밖 10" 에서 남은 자리를 10 으로 말하고 작업표에 날짜 줄을 더 깐다.
  o.todayOrders = Math.max(0, Number(L.ordersToday) || 0);
  if (o.carry) o.carry = { ...o.carry, submittedSince: Math.max(Number(o.carry.submittedSince) || 0, Number(L.ordersSinceCarry) || 0) };
  if (o.hold) o.hold = { ...o.hold, submittedSince: Math.max(Number(o.hold.submittedSince) || 0, Number(L.ordersSinceHold) || 0) };
  o.countBasis = 'max';
}

/**
 * 그 공고에 실제로 적용되는 정원 — 공고 값 우선, 0(미설정)이면 연결 발주 값.
 * ★★ 정원을 읽는 모든 자리(상태엔진·이월·총량 clamp·표시)가 **이 함수 하나**를 쓴다.
 *   사본을 두면 "카드는 100인데 참여는 무제한"처럼 화면과 게이트가 갈린다(counts 깔때기 규율).
 * @returns {{recruitTotal:number, dailyLimit:number, totalSource:string, dailySource:string}}
 */
function effectiveQuota(c, counts) {
  const { displayRecruitTotal } = require('./linkedRecruitQuota.service');
  const oq = (ORDER_QUOTA_ENABLED && counts && counts.orderQuota) || null;
  const t = displayRecruitTotal(c && c.recruit_total, oq && oq.recruitCount);
  const d = displayRecruitTotal(c && c.daily_limit, oq && oq.dailyCount);
  return {
    recruitTotal: t.total, dailyLimit: d.total,
    totalSource: t.source, dailySource: d.source,
  };
}

const TABLE_QUOTA_MODE = (() => {
  const v = String(process.env.CAMPAIGN_TABLE_QUOTA || 'on').toLowerCase();
  if (['0', 'false', 'off'].includes(v)) return 'off';
  if (['observe', 'dry', 'shadow'].includes(v)) return 'observe';
  return 'on';
})();

/**
 * 총 모집 소비량의 단일 판정.
 *
 * - 기본 신청 원장: submitted + 유효 홀드
 * - 주문 원장 게이트(on): max(submitted, 연결 주문) + 유효 홀드
 * - 공유 탭: 탭 주문을 공고별로 귀속할 수 없으므로 신청 원장만 사용
 * - 연결 탭이 있는데 주문 원장 조회가 실패하면 known=false. 읽기 화면은 계속 표시할 수 있지만
 *   신규 참여·계획 증원 같은 정원 증가 쓰기는 호출부가 fail-closed 한다.
 */
function totalQuotaUsage(c, counts, schedule = null) {
  const cnt = counts || {};
  const sch = isUsableSchedule(schedule) ? schedule : null;
  const cap = sch ? (Number(sch.totalSlots) || 0) : effectiveQuota(c, cnt).recruitTotal;
  const submitted = Math.max(0, Number(cnt.submittedAll) || 0);
  const activeHolds = Math.max(0, Number(cnt.activeHolds) || 0);
  const applicationUsed = submitted + activeHolds;
  const expectsLinked = !!(c && c.linked_sheet_id && c.linked_tab_name);
  const linked = cnt.linked;
  const linkedKnown = !!(linked && linked.ok && !linked.noTab);
  const sharedTab = linkedKnown && !!linked.sharedTab;
  const orders = linkedKnown ? Math.max(0, Number(linked.orders) || 0) : null;
  const tableUsed = linkedKnown && !sharedTab
    ? Math.max(submitted, orders) + activeHolds
    : applicationUsed;
  const enforced = TABLE_QUOTA_MODE === 'on';
  const known = !enforced || !expectsLinked || linkedKnown;
  const used = enforced ? tableUsed : applicationUsed;
  return {
    mode: TABLE_QUOTA_MODE,
    cap,
    submitted,
    activeHolds,
    applicationUsed,
    orders,
    sharedTab,
    known,
    used,
    tableUsed,
    source: enforced && linkedKnown && !sharedTab ? 'order_ledger' : 'applications',
    full: cap > 0 && used >= cap,
    wouldClose: cap > 0 && linkedKnown && !sharedTab && tableUsed >= cap,
  };
}

/** 남은 자리가 없는가(총원·표 기준 · 예약 · 영수증) — 「다시 오픈」을 약속할 수 있는지의 한 판정(reopensAt · `_willResume`).
 *  usage = 이미 센 totalQuotaUsage 가 있으면 넘긴다. */
function seatsExhausted(c, counts, schedule = null, usage = totalQuotaUsage(c, counts, schedule)) {
  if (usage.cap > 0 && (usage.applicationUsed >= usage.cap || (usage.mode === 'on' && usage.wouldClose))) return true;
  if (counts && typeof counts.bookingFree === 'number' && counts.bookingFree <= 0) return true;
  if (counts && typeof counts.receiptFree === 'number' && counts.receiptFree <= 0) return true;
  return false;
}

/** 결정 228 — 일정표에서 오늘 **다음**으로 팔 상품이 있는 날(없으면 null).
 *  sequentialUsed 에는 마감 아닌 상품만 실린다(optionCapsFromViews) — 빠진 상품 = 마감, 정원이 찬 상품의 날도 건너뛴다. */
function _nextSequentialDay(caps, todayStr) {
  const used = caps.sequentialUsed || {};
  const day = caps.sequentialSchedule.days.find(x => {
    const u = used[x.optKey];
    return x.date > todayStr && !!u && (Number(u.used) || 0) < (Number(u.recruitTotal) || 0);
  });
  return day ? day.date : null;
}

/** 결정 379 — 이 정원 재료가 Q&A 공고(오늘 자리 수가 숫자로 실림)인가 = 날짜별 계획을 판정에 쓰지 않는 공고.
 *  ★ computeCampaignState 의 isQna 와 같은 재료(counts.qnaToday) — 단일 출처. */
function qnaIgnoresPlans(counts) {
  return !!counts && typeof counts.qnaToday === 'number' && Number.isFinite(counts.qnaToday);
}

/** 결정 409 — 이 정원 재료가 네이버예약리뷰 공고(고를 수 있는 남은 자리 합이 숫자로 실림)인가.
 *  ★ computeCampaignState 의 isBooking 과 같은 재료(counts.bookingFree) — 단일 출처.
 *  예약 공고는 날짜별 계획·시트 일정(이용일자 칸)·작업표 오늘 채움을 정원 판정에 쓰지 않는다 —
 *  리뷰어는 방문일 **전에** 신청하고, 날짜별 인원은 자리표(booking_slots)가 정한다. */
function bookingIgnoresPlans(counts) {
  return !!counts && typeof counts.bookingFree === 'number' && Number.isFinite(counts.bookingFree);
}

/** 결정 434 — 이 정원 재료가 영수증리뷰 공고(남은 영수증 수가 숫자로 실림)인가. ★ computeCampaignState 의 isReceipt 와 같은 재료.
 *  영수증 공고는 날짜별 계획·시트 일정(작업표 「참여일자」 칸)·작업표 오늘 채움을 정원 판정에 쓰지 않는다 —
 *  모집 정원 = 영수증 장수, 남은 자리 = 아직 아무에게도 안 간 영수증(receiptPool.receiptTakenSql 단일 출처). */
function receiptIgnoresPlans(counts) {
  return !!counts && typeof counts.receiptFree === 'number' && Number.isFinite(counts.receiptFree);
}

/** 결정 507 — 화면 「오늘 모집」의 표 기준 숫자(카드 todayFilled · 작업보드 툴바 sheetFilled)를 영수증 공고에선 무엇으로 보이나.
 *  표 세기(tabFilled — review_index.start_date)는 영수증 작업표의 날짜 칸 「참여일자」를 날짜로 읽지 않아 늘 0 이다.
 *  영수증 공고는 마감 판정이 쓰는 오늘 참여 수(computeCampaignState 의 todayCount)를 그대로 보여 준다(판정 사본 0).
 *  @returns {number|null} 영수증 공고면 그 수, 아니면 null(= 종전 표 기준 그대로 · 남은 영수증 조회 실패도 null) */
function receiptShownTodayFilled(counts, st) {
  if (!receiptIgnoresPlans(counts) || !st) return null;
  const n = Number(st.todayCount);
  return Number.isFinite(n) ? Math.max(0, n) : null;
}

/** 결정 485 — 영수증 참여 일정이 판정에 쓰이는가(computeCampaignState 의 rscOk 와 같은 판정 · 사본 0). */
function receiptScheduleUsable(rsc) {
  return !!(rsc && !rsc.unknown && Array.isArray(rsc.list) && rsc.list.length);
}

/** 결정 507 — 이 영수증 공고의 todayCount 가 **오더(영수증 묶음) 전체**의 오늘 참여 수인가.
 *  일정이 쓰이면 todayCount = 일정 takenToday(오더 단위 · 같은 묶음의 공고들이 같은 값을 받는다) → 여러 공고를 더하면 겹쳐 센다.
 *  일정이 없으면 todayCount = 그 공고의 신청 수라 더해야 맞다. */
function receiptTodayIsPoolTotal(counts) {
  return receiptIgnoresPlans(counts) && receiptScheduleUsable(counts.receiptSchedule);
}

/** 그날의 명시 조절값(없으면 null) — dailyQuota 와 computeCampaignState 표시 재료가
 *  **같은 판정**을 쓴다(사본을 두면 정원과 표시가 갈린다). 킬스위치도 여기서 함께 판정. */
function planOverrideFor(plans, dateStr) {
  if (!PLAN_ENABLED || !plans || !dateStr || plans[dateStr] == null) return null;
  return Math.max(0, Number(plans[dateStr]) || 0);
}

/**
 * 시트 일정(063) 경로의 **조절 증감분 누적** — 오늘까지의 조절일들이 시트 계획과 얼마나 달랐는지의 합.
 * ★★ 이 항이 없으면 095 의 핵심 불변식이 깨진다(코드리뷰가 잡은 실측 회귀): `plannedThrough` 는
 *   시트 값 그대로 누적되는데 확정만 적으니, "오늘은 5명만"으로 줄인 15명이 **다음 날 자동 이월**
 *   되어(시트 20 → 35) 축소가 통째로 무력화된다. 반대로 늘린 날은 다음 날에서 그만큼 빼앗는다.
 *   일건수 경로의 `planned += ov − dl`(dailyQuota)과 같은 항을 **시트 계획을 기준선으로** 계산한 것.
 * ★ 미래 조절(d > 오늘)은 오늘 정원에 영향을 주지 않는다(일건수 경로와 같은 규칙).
 */
function planDeltaThrough(sch, plans, todayStr) {
  if (!PLAN_ENABLED || !sch || !plans || !todayStr) return 0;
  let delta = 0;
  for (const d of Object.keys(plans)) {
    if (d > todayStr) continue;
    const ov = planOverrideFor(plans, d);
    if (ov === null) continue;
    delta += ov - (Number(sch.byDate && sch.byDate[d]) || 0);
  }
  return delta;
}
// ── 이월 보류(098) ──
// carry_mode='hold' 공고는 자동 이월 가산을 멈추고(기본 일건수 + 날짜별 계획만),
// 미달분은 "보류 잔량"으로 표시되어 관리자가 골라 반영한다(반영 = 날짜별 계획에 얹기).
// 킬스위치 CAMPAIGN_CARRY_HOLD=0 = 전건 자동(현행)으로 즉시 복귀.
const CARRY_HOLD_ENABLED = process.env.CAMPAIGN_CARRY_HOLD !== '0';
/** 이 공고가 이월 보류인가 — dailyQuota 게이트·잔량 계산·카드 칩이 같은 판정을 쓴다(사본 금지). */
function isCarryHold(c) {
  return CARRY_HOLD_ENABLED && String((c && c.carry_mode) || 'auto') === 'hold';
}
// ★ 139: 이월 "보류"와 "배치"는 다른 개념이다. 기존 공고의 NULL/알 수 없는 값은
// 현행 next로 접어 배포만으로 이미 운영 중인 공고의 정원이 바뀌지 않게 한다.
const CARRY_STRATEGIES = new Set(['next', 'spread', 'extend']);
function carryStrategy(c) {
  const value = String((c && c.carry_strategy) || 'next');
  return CARRY_STRATEGIES.has(value) ? value : 'next';
}
// ★ 상한 — 이월이 아무리 쌓여도 하루 한도의 이 배수를 넘지 않는다.
//   상한이 없으면 오래 미달한 캠페인이 어느 날 갑자기 수십 건을 한꺼번에 열어
//   시트 기입·검수 인력이 감당 못 하는 버스트가 난다.
const CARRY_CAP_MULT = Math.max(1, Number(process.env.CAMPAIGN_DAILY_CARRY_CAP || 2));

/**
 * [from, to] 구간(양끝 포함)에서 **계획이 없고 공고가 닫는 날**(주말·공휴일)의 수.
 * ★★ 이월 계산의 "원래 받기로 한 인원" 누적에서 이 날들의 기본 일건수를 뺀다(사용자 확정
 *   2026-09-23 — 주말·공휴일 몫이 다음 진행일로 몰리지 않게). 판정은 isWeekendClosedOn 하나
 *   (신청 관문·카드와 같은 판정 — 사본 금지). 계획이 있는 날은 plans 루프가 이미 반영한다.
 * ★ 주말 포함 공고(skip_weekends≠true)는 0 — 종전 동작 그대로.
 */
function _closedDaysWithoutPlan(c, from, to, plans) {
  if (!c || c.skip_weekends !== true || !from || !to || from > to) return 0;
  let n = 0, d = from, guard = 0;
  while (d && d <= to && guard++ < 1500) {
    if (!(plans && plans[d] != null) && isWeekendClosedOn(c, d, plans)) n++;
    d = addIsoDays(d, 1);
  }
  return n;
}

/** 'YYYY-MM-DD' 두 개의 날짜 차이(일). b - a */
function _dayDiff(a, b) {
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
}

/**
 * 그날 **원래 받기로 한 인원** — 명시 계획이 있으면 그 값, 없으면 쉬는 날 0 · 진행일 기본 일건수.
 * ★ 이월 누적(dailyQuota·pendingCarry)이 쓰는 규칙과 같은 판정이다(계획 우선 → isWeekendClosedOn).
 */
function _plannedOn(c, d, plans, dl) {
  if (plans && plans[d] != null) return Math.max(0, Number(plans[d]) || 0);
  if (isWeekendClosedOn(c, d, plans)) return 0;
  return dl;
}

/**
 * 원래 계획대로 받았다면 총 모집인원을 다 채우는 날(원래 종료일)까지, [fromDate ~ 그날] 중
 * **실제로 받는 날(원래 인원 ≥ 1)** 의 수. 「남은 날에 나눠 담기」의 나눌 날 수다.
 * ★★ 종전 식(`총원 ÷ 일건수 − 지난 달력일수`)은 쉬는 날(주말·공휴일)을 진행일로 세어 나눌 날을
 *   적게 잡았다(= 하루 몫이 커졌다) — 2026-09-26 오류 전수조사.
 * ★ 원래 종료일이 이미 지났으면 1(오늘 하루에 담는다 — 상한은 호출부가 건다). 판정 불가도 1.
 */
function _remainingOpenDays(c, startDate, fromDate, rt, dl, plans) {
  if (!startDate || !fromDate || rt <= 0 || dl <= 0) return 1;
  let cum = 0, d = startDate, open = 0, guard = 0;
  while (d && guard++ < 1500) {
    const p = _plannedOn(c, d, plans, dl);
    cum += p;
    if (d >= fromDate && p > 0) open++;
    if (cum >= rt) break;
    d = addIsoDays(d, 1);
  }
  return Math.max(1, open);
}

/**
 * dailyQuota — KST 일 시작 시점 고정 (§03-D). submittedBeforeToday = 전일까지의 누적확정
 *
 * carry = { startDate, today, submittedSince } 가 주어지면 미달분 이월을 적용한다.
 *   기준일 = max(캠페인 시작일, 이월 기준선)  ← 기준선은 066이 배포 시각에 고정(소급 방지)
 *   그날 정원 = daily_limit × 경과일수 − 기준일 이후 누적확정
 *
 * ★★ 두 가지 불변식(완화 금지):
 *   ① **절대 줄어들지 않는다** — 계산값이 daily_limit 미만이어도 daily_limit을 쓴다.
 *      이월은 "더 열어주는" 기능이지 한도를 조이는 기능이 아니다(기존 대비 축소 = 회귀).
 *   ② **총 모집인원은 그대로** — 마지막 clamp(rt - submittedBeforeToday)가 유지되므로
 *      이월이 총원을 넘겨 모집하는 일은 구조적으로 불가능하다.
 */
function dailyQuota(c, submittedBeforeToday, carry, planCtx, eff, optCap = null) {
  // ★ 정원은 effectiveQuota 단일 출처 — 미전달(구 호출부)이면 공고 값 그대로(종전 동작).
  const dl = eff ? Number(eff.dailyLimit) || 0 : Number(c.daily_limit) || 0;
  const rt = eff ? Number(eff.recruitTotal) || 0 : Number(c.recruit_total) || 0;
  const before = Number(submittedBeforeToday) || 0;

  // ── 날짜별 계획(095): planCtx = { today, plans:{'YYYY-MM-DD': n} } ──
  // ★★ 명시 조절일 = 그 값이 그날의 전부. "오늘은 20명만"의 의미는 이월분을 포함한 총 오픈이
  //    20이라는 것이므로, 조절일에는 자연 이월을 얹지도(축소 무력화) 빼지도(추가 축소) 않는다.
  //    전일까지의 자연 미달분은 사라지지 않고 다음 "조절 없는 날"의 plannedThrough 계산에 남는다.
  const plans = (PLAN_ENABLED && planCtx && planCtx.plans) || null;
  const todayStr = (planCtx && planCtx.today) || (carry && carry.today) || null;
  const ov = planOverrideFor(plans, todayStr);

  let q;
  if (ov !== null) {
    q = ov;
  } else {
    q = dl;
    // ★ 098: 보류 공고는 자동 이월을 얹지 않는다 — 미달분은 보류 잔량(heldCarry)으로 쌓이고
    //   관리자가 날짜별 계획으로 골라 반영한다. 총량 clamp 는 그대로라 물량 소실은 없다.
    const strategy = carryStrategy(c);
    // extend는 일건수만 열어 미달분을 뒤 날짜로 자연스럽게 넘긴다. 총량 clamp가
    // 남은 인원을 계속 보장하므로 물량은 소실되지 않는다. 명시 계획일은 위 ov 분기에서
    // 이미 우선하므로 수동 조절을 덮지 않는다.
    if (!isCarryHold(c) && strategy !== 'extend' && CARRY_ENABLED && carry && carry.startDate && carry.today && dl > 0) {
      const sd = dateOnlyStr(c.start_date);
      const anchor = (sd && sd > carry.startDate) ? sd : carry.startDate;   // 늦게 시작한 캠페인은 자기 시작일부터
      const days = _dayDiff(anchor, carry.today) + 1;                        // 오늘 포함 경과일수
      if (days > 1) {
        // 계획 누적 = 기본 일건수 × 경과일수 + (조절된 날들의 증감분). 계획 없으면 종전 식 그대로.
        // ★ 조절 = 계획 변경이므로, 축소한 날의 미달분은 여기서 애초에 "계획"에 안 잡힌다
        //   (사례 1: 40→20 조절 후 20명 참여 = 미달 0 → 다음날 40 그대로).
        let planned = dl * days;
        if (plans) {
          for (const d of Object.keys(plans)) {
            if (d >= anchor && d <= carry.today) planned += Math.max(0, Number(plans[d]) || 0) - dl;
          }
        }
        // 쉬는 날(주말·공휴일)은 원래 받지 않는 날이라 계획 누적에서 뺀다 — 미달로 세면 다음 진행일로 몰린다.
        planned -= dl * _closedDaysWithoutPlan(c, anchor, carry.today, plans);
        const done = Number(carry.submittedSince) || 0;
        const raw = planned - done;           // 오늘 받을 인원(이월 포함, 상한 적용 전)
        q = Math.min(raw, dl * CARRY_CAP_MULT);
        // spread는 원래 종료일까지 남은 **진행일**(쉬는 날 제외)에 현재 미달분을 고르게 나눈다.
        // ★ 나누는 양은 상한 적용 **전** 미달분이다 — 상한을 먼저 걸면 큰 미달분이 두 배 몫으로
        //   잘린 뒤에 나눠져 하루 몫이 실제보다 작게 나온다. 상한은 나눈 뒤 다시 건다.
        // 총원이 없는 공고는 끝점을 알 수 없으므로 현행 next로 안전하게 유지한다.
        if (strategy === 'spread' && rt > 0 && raw > dl) {
          const remainingDays = _remainingOpenDays(c, sd || anchor, carry.today, rt, dl, plans);
          q = Math.min(dl + Math.ceil((raw - dl) / remainingDays), dl * CARRY_CAP_MULT);
        }
        if (q < dl) q = dl;   // ★ 불변식 ① — 이월은 그날 계획(기본 일건수)을 줄이지 않는다
      }
    }
  }

  // ★ 결정 210: 선택지마다 그날 받을 수 있는 수의 합을 넘지 않는다(명시 조절일 포함 — 선택지가 못 받는 자리는
  //   열어도 아무도 못 들어온다). null = 상한 없음(종전).
  if (optCap !== null && optCap !== undefined && Number.isFinite(Number(optCap))) q = Math.min(q, Math.max(0, Number(optCap)));
  if (rt <= 0) return Math.max(0, q); // 무제한 캠페인 가드(영구 daily_done 방지)
  return Math.max(0, Math.min(q, rt - before));   // ★ 불변식 ② — 총원 초과 불가
}

/**
 * ★★ 결정 432(모집안내 점검 M2) — 보관(archived_at · migration 130)된 공고는 **리뷰어에게 끝난 공고**다.
 *   판정 = `isArchivedCampaign` 하나 — 참여 관문(POST /:id/apply 403 archived)과 리뷰어 공개 상세(`_publicView`)가
 *   **같은 함수**를 본다. 종전엔 관문만 보관을 봐서, 링크로 연 공고 화면은 「지금 구매 가능 · 참여하기」인데
 *   누르면 「모집이 종료된 공고입니다」 → 다시 받아도 'open' → [참여하기]가 되살아나는 반복이었다.
 * ★★ `computeCampaignState`(상태엔진)에는 넣지 않는다(완화 금지) — 보관은 노출 축이지 상태 축이 아니다(결정 048).
 *   상태엔진은 직원 목록·보관함 카드·작업보드·외부모집 수동제출·부족 알림 등 17곳이 부르고, 보관 공고로도
 *   「오더·공고 맞추기」(결정 312)·담당자 변경(결정 395)이 돌아간다 — 거기서 'closed' 로 바뀌면 직원 화면이 갈린다.
 *   리뷰어 응답만 덮는다(state 'closed' · stateReason 'archived' · 쉬운 말 한 줄). 공개 칸은 늘지 않는다(결정 431).
 */
const ARCHIVED_STATE_MESSAGE = '모집이 끝난 공고예요';
function isArchivedCampaign(c) { return !!(c && c.archived_at); }
/** 리뷰어 공개 뷰에 덮을 「끝난 공고」 값 — 보관 아님 = null(덮지 않는다). */
function reviewerArchivedState(c) {
  if (!isArchivedCampaign(c)) return null;
  return { state: 'closed', stateReason: 'archived', stateMessage: ARCHIVED_STATE_MESSAGE,
    closedKind: null, resumesOn: null, resumesAt: null };
}

/**
 * 상태 판정 (순수 함수 — DB 없이 테스트 가능)
 * @param c      recruit_campaigns 행 (participation_mode, status, window_start, window_end,
 *               close_buffer_min, hold_ttl_min, daily_limit, recruit_total)
 * @param counts { activeHolds, todayActiveHolds, submittedAll, todaySubmitted, submittedBeforeToday,
 *                 tableTodayFilled?, tableTodayQuota?, tableTodaySubmitted?, tableTodayActiveHolds? }
 *               (유효 홀드 = applied AND expires_at>now 로 이미 집계된 값)
 * @param now    Date
 * @returns { state, todayCount, dailyQuota, serverNow, opensAt, closesAt, cutoffAt }
 *   state: 'legacy' | 'closed' | 'preopen' | 'open' | 'cutoff' | 'daily_done' | 'soft_full'
 */
function computeCampaignState(c, counts, now = new Date(), schedule = null) {
  const base = { serverNow: now.toISOString() };
  if (!c || !c.participation_mode) return { ...base, state: 'legacy' };
  /* ★★ 결정 379(사용자 확정 2026-11-17) — Q&A 공고(오늘 자리 수가 실린 공고)는 날짜별 계획(0명 휴무 포함)을 판정에 쓰지 않는다.
       하루 기준 = 그날 자리 수 하나(자리 0 = 그날 안 열림). 계획 저장값은 지우지 않고 무시만 한다(데이터 변경 0).
       판정 = qnaIgnoresPlans 하나(fetchCampaignCounts 도 같은 함수로 계획을 비운다 — 주말 게시·다음 오픈일 등 다른 소비처도 같은 값을 본다). */
  if (qnaIgnoresPlans(counts) && counts.plans) counts = { ...counts, plans: null };
  /* ★★ 결정 409 — 네이버예약리뷰 공고는 「고를 수 있는 날(내일부터)의 남은 자리 합」 하나로 연다/닫는다.
       작업표 「이용일자」 칸이 시트 일정처럼 읽히면 첫 방문일까지 「오픈 예정」이 되고(리뷰어는 방문 전에 신청한다),
       이용일 = 오늘인 줄이 「오늘 채움」으로 세져 오늘 마감이 된다 — 그래서 그 재료를 비운다(데이터 변경 0 · 판정만). */
  const isBooking = bookingIgnoresPlans(counts);
  const isReceipt = !isBooking && receiptIgnoresPlans(counts);   // ★ 결정 434 — 영수증 공고도 같은 이유로 그 재료를 비운다(참여일자 칸 = 시트 일정처럼 읽힌다)
  if (isReceipt) {
    counts = { ...counts, plans: null, tableTodayFilled: undefined, tableTodayQuota: undefined,
      tableTodaySubmitted: undefined, tableTodayActiveHolds: undefined };
  }
  /* ★★ 결정 485(사용자 확정 2026-12-14) — 영수증 공고의 **참여 일정(receipt.schedule)**: 그날 참여 한도. 결정 434 의 「날짜 재료를 판정에 넣지 말 것」은 그대로다 —
       여기서 읽는 것은 오더 계약의 일정 하나뿐이고(참여일자 칸·작업표·날짜별 계획·오늘 채움은 위에서 비운 그대로 · 시트 일정도 아래에서 비운다),
       그날 참여 수는 영수증 표 참여일 + 살아 있는 신청(receiptTakenSql)이다. 일정이 없으면(receiptSchedule 없음) 종전 분기 그대로. */
  const rsc = isReceipt && counts.receiptSchedule ? counts.receiptSchedule : null;
  const rscOk = receiptScheduleUsable(rsc);
  if (rsc) schedule = null;
  if (isBooking) {
    counts = { ...counts, plans: null, tableTodayFilled: undefined, tableTodayQuota: undefined,
      tableTodaySubmitted: undefined, tableTodayActiveHolds: undefined };
    schedule = null;
  }

  // ★ 시트 일정(구매일자 컬럼 파생)이 있으면 시작일·마감일·정원의 진실원천이 된다.
  //   정원 = "오늘까지 누적 계획 − 전일까지 확정" → 못 채운 물량이 다음 진행일로 이월된다.
  //   일정이 없으면(못 읽으면) 기존 발행폼 값(daily_limit·recruit_total·start_date)으로 동작.
  const sch = isUsableSchedule(schedule) ? schedule : null;
  const todayStr = kstTodayStr(now);
  const submittedBefore = Number(counts.submittedBeforeToday) || 0;
  /* ★★ 적용 정원(공고 우선 · 0이면 발주) — 아래 총량 clamp·이월·soft_full·표시 재료가 전부
     이 값을 본다. 시트 일정(063) 경로는 시트가 총량의 진실원본이라 무접촉이다. */
  const eff = effectiveQuota(c, counts);

  // 시트 일정이 있으면 그 일정이 이월까지 계산한다(063). 없으면 daily_limit 경로가 이월(066)
  // + 날짜별 계획 조절(095 — counts.plans). ★ 2026-08-07부터 **시트 일정 캠페인에도 적용**된다
  //   (조절한 날짜만 — 아래 ovToday 주석 참조).
  // 오늘이 명시 조절일인지 — 판정은 dailyQuota 와 같은 planOverrideFor 하나(사본 금지: 정원과
  //   표시가 갈리면 "카드는 20인데 참여는 40" 이 된다).
  // ★★ 시트 일정 캠페인도 포함한다(사용자 확정 2026-08-07): **조절한 날짜만** 리뷰웹이 이기고
  //   조절하지 않은 날은 종전대로 시트가 정한다 — 진실원본이 통째로 넘어오지 않아, 시트를 계속
  //   고쳐 쓰는 운영과 공존한다. 조절을 해제하면 그 날은 즉시 시트 값으로 복귀한다.
  const ovToday = planOverrideFor(counts.plans || null, todayStr);
  const campaignQuota = sch
    ? (ovToday !== null
        // 명시 조절일 = 그 값이 그날의 전부(095 규율 — 이월을 얹지도 빼지도 않는다).
        //   ★ 총량 clamp 는 유지: 시트 총건수를 넘겨 열 수는 없다(095 불변식 ②).
        ? Math.max(0, Math.min(ovToday, (Number(sch.totalSlots) || 0) - submittedBefore))
        // ★★ 조절 증감분(planDeltaThrough)을 계획 누적에 반영해야 "오늘은 5명만"의 축소분이
        //   다음 날 자동 이월되지 않는다(095 불변식 — 없으면 시트 20인 다음 날이 35로 열린다).
        : Math.max(0, Math.min(plannedThrough(sch, todayStr) + planDeltaThrough(sch, counts.plans || null, todayStr),
            sch.totalSlots) - submittedBefore))
    : (_seqDayRoom(counts.optionCaps) !== null
        /* ★★ 결정 228: 순차진행 일정표 공고 = 오늘 상품의 그날 몫이 곧 오늘 정원(공고 하루 인원·이월은 쓰지 않는다 —
             못 채운 건은 넘기지 않고 정규 일정 끝에 담당자가 정한다). 0명 조절일·줄여 받는 날은 일정표가 이미 반영했다.
             총량 clamp 는 유지(총원을 넘겨 열지 않는다). */
        ? Math.max(0, Math.min(_seqDayRoom(counts.optionCaps) + (Number(counts.optionCaps.sequentialOthersToday) || 0),
            eff.recruitTotal > 0 ? eff.recruitTotal - submittedBefore : Infinity))
        : dailyQuota(c, submittedBefore, counts.carry && { ...counts.carry, today: todayStr },
            { today: todayStr, plans: counts.plans || null }, eff, optionDayCapacity(counts.optionCaps)));
  // 동일 탭을 공유한 재발행 공고는 표의 채움 수가 탭 전체 수다. 호출부가 탭 전체 정원·신청·홀드를
  // 함께 전달하면 각 공고에 같은 표 수를 개별 정원으로 적용하지 않고 공유 정원으로 판정한다.
  /* ★★ Q&A체험단(결정 321 · 3단계) — 오늘 정원 = 자리표의 오늘 자리 수(`qnaSlots.loadTodayByCampaign`). 시트 일정·이월·하루 인원보다 먼저.
       못 채운 자리는 넘기지 않는다(확정 — 일정 끝 「추가 모집」). 작업표 진행일자 칸이 시트 일정처럼 읽혀도 이 값이 이긴다. */
  const isQna = typeof counts.qnaToday === 'number' && Number.isFinite(counts.qnaToday);
  const tableTodayQuota = Number(counts.tableTodayQuota);
  const quota0 = Number.isFinite(tableTodayQuota) ? Math.max(0, tableTodayQuota) : (isQna ? Math.max(0, counts.qnaToday) : campaignQuota);
  const ownTodaySubmitted = Math.max(0, Number(counts.todaySubmitted) || 0);
  const ownTodayActiveHolds = Math.max(0, Number(counts.todayActiveHolds) || 0);
  const groupedTodaySubmitted = Number(counts.tableTodaySubmitted);
  const groupedTodayActiveHolds = Number(counts.tableTodayActiveHolds);
  const todaySubmitted = Number.isFinite(groupedTodaySubmitted)
    ? Math.max(0, groupedTodaySubmitted)
    : ownTodaySubmitted;
  const todayActiveHolds = Number.isFinite(groupedTodayActiveHolds)
    ? Math.max(0, groupedTodayActiveHolds)
    : ownTodayActiveHolds;
  /*
   * 관리자 카드의 "오늘 모집 N/N"과 실제 일일 마감 게이트는 반드시 같은 작업표 기준을 쓴다.
   * tableTodayFilled 는 연결 작업표에서 오늘 구매일자로 채워진 줄 수이며, 수기입력·외부모집·지각
   * 참여처럼 campaign_applications 를 거치지 않은 정상 작업도 포함한다. 값이 없는 호출부는 기존
   * 공고 신청 집계를 유지하고, 둘 다 있으면 누락 투영 때문에 공고 신청 수가 더 큰 경우도 보존한다.
   * 표에는 확정 행만 있으므로, 아직 표에 쓰이지 않은 유효 홀드는 별도로 더한다.
   */
  const tableTodayFilled = Number(counts.tableTodayFilled);
  const confirmedTodayCount = Number.isFinite(tableTodayFilled)
    ? Math.max(todaySubmitted, Math.max(0, tableTodayFilled))
    : todaySubmitted;
  // ★ 결정 485 — 일정이 있는 영수증 공고의 「오늘 참여 수」 = 영수증 표 참여일이 오늘이고 지금 살아 있는 영수증 수(신청 시각·작업표가 아니라 참여 순간 새긴 값)
  const todayCount = rscOk ? Math.max(0, Number(rsc.takenToday) || 0) : confirmedTodayCount + todayActiveHolds;
  /* ★★ 결정 538(사용자 확정 2026-12-28) — 모자란 건수 이어받기: 마지막 일정일 다음 날부터 매일 총 건수가 찰 때까지 열린다(하루 받는 수 = 원래 일정의 하루 최대까지).
       계산은 utils/receiptSchedule.carryPlan 한 곳(순수 · 저장 0 — 매번 계산). null = 이어받기 없는 종전 일정(스위치 RECEIPT_CARRY=0 · 날짜별 참여 수 칸이 없음 · 계산 오류).
       영수증이 떨어지면 막히는 우선순위(receipt_full)는 아래 판정 순서 그대로다. */
  const carry = rscOk ? require('../utils/receiptSchedule').carryPlanSafe(rsc.list, rsc.takenByDate, todayStr) : null;
  const carryToday = carry ? carry.days.find(x => x.date === todayStr) : null;
  const rscCap = rscOk ? ((Number(require('../utils/receiptSchedule').scheduleMap(rsc.list)[todayStr]) || 0) || (carryToday ? carryToday.count : 0)) : 0;   // 오늘 일정 건수(없는 날 0) · 일정에 없어도 오늘이 이어받는 날이면 그날 건수
  /* ★ 결정 409 — 예약 공고의 「오늘 정원」 = 오늘 쓴 수 + 고를 수 있는 남은 자리(남은 자리가 있으면 열림 · 0이면 아래에서 soft_full).
       하루 인원·이월·시트 일정 정원은 쓰지 않는다(날짜별 인원은 자리표가 정한다). */
  const quota = isBooking ? todayCount + Math.max(0, counts.bookingFree)
    : isReceipt ? (rscOk ? Math.min(rscCap, todayCount + Math.max(0, counts.receiptFree)) : todayCount + Math.max(0, counts.receiptFree))   // ★ 결정 434 — 오늘 쓴 수 + 남은 영수증(하루 인원·이월 없음) · 결정 485 — 일정이 있으면 그날 한도로 더 줄인다
    : quota0;
  const opensAt = kstTodayAt(c.window_start, now);
  const closesAt = kstTodayAt(c.window_end, now);
  const bufferMin = Number(c.close_buffer_min ?? 10) || 0;
  const _winCutoff = closesAt ? new Date(closesAt.getTime() - bufferMin * 60 * 1000) : null;
  // ★ Q&A — 23:50 부터 새 신청을 받지 않는다(신청 후 1시간·그날 자정 중 빠른 쪽이 제출 기한 · 확정 7).
  const _qnaCut = isQna ? require('./qnaSlots.service').qnaApplyCutoffAt(now) : null;
  const cutoffAt = _qnaCut && (!_winCutoff || _qnaCut < _winCutoff) ? _qnaCut : _winCutoff;
  const payload = {
    ...base,
    todayCount,
    dailyQuota: quota,
    // 이월로 오늘 얼마나 더 열렸는지(관리자 표시용) — 0이면 평소와 같음.
    // 이 값이 없으면 "일건수를 20으로 설정했는데 25로 보인다"가 버그로 오해된다.
    // ★ 095: 명시 조절일은 이월이 아니라 "계획 자체"라 carryAdded=0 — 대신 todayPlanned로 말한다
    //   (조절 50을 "+10 이월"로 표기하면 관리자가 이월 사고로 오해).
    // ★ 기준선은 그 공고의 "평소 그날 인원" — 시트 일정 공고는 **시트의 그날 행 수**이지
    //   daily_limit 이 아니다(둘은 아무 관계가 없어 근거 없는 "+15 이월" 칩이 뜬다).
    carryAdded: (isQna || isBooking || isReceipt || ovToday !== null || _seqDayRoom(counts.optionCaps) !== null) ? 0   // 결정 409: 예약 공고도 이월 없음   // ★ 결정 228: 일정표 공고엔 이월이 없다(Q&A 도 — 321)
      : Math.max(0, quota - (sch ? (Number(sch.byDate[todayStr]) || 0) : eff.dailyLimit)),
    todayPlanned: ovToday,                 // 오늘의 명시 조절값(없으면 null)
    planAdjusted: ovToday !== null,        // 카드 "조절됨" 표시 재료(관리자 전용 소비)
    // 카드가 "기본 N" 을 시트 기준으로 말할 수 있게 그날 시트 계획을 함께 싣는다(시트 공고만).
    todayBaseline: sch ? (Number(sch.byDate[todayStr]) || 0) : eff.dailyLimit,
    /* 화면이 "왜 이 숫자인지" 말할 수 있게 적용 정원과 그 출처를 함께 싣는다(조용한 변경 금지). */
    effectiveTotal: eff.recruitTotal,
    effectiveDaily: eff.dailyLimit,
    quotaSource: { total: eff.totalSource, daily: eff.dailySource },
    opensAt: opensAt ? opensAt.toISOString() : null,
    closesAt: closesAt ? closesAt.toISOString() : null,
    cutoffAt: cutoffAt ? cutoffAt.toISOString() : null,
  };

  // ★★ 표(주문 원장) 기준 소비량(2단계) — payload 에 먼저 싣는다: closed·preopen·daily_done 로
  //   반환되는 카드에도 관측 칩이 떠야 observe 가 관측 구실을 한다. 게이트 판정(wouldClose)은
  //   아래 soft_full 지점에서만 상태를 바꾼다.
  // ★ rt 공식은 여기서 한 번만 계산해 아래 soft_full 판정과 공유한다(판정 사본 0).
  const totalUsage = totalQuotaUsage(c, counts, sch);
  const rtTotal = totalUsage.cap;
  {
    const L = counts.linked;
    if (L && L.ok && !L.noTab) {
      payload.tableQuota = {
        mode: TABLE_QUOTA_MODE, orders: L.orders, ordersAll: L.ordersAll, sharedTab: !!L.sharedTab,
        // ★ sharedTab(한 탭에 살아있는 참여형 공고 2개↑)은 게이트 비활성 — 같은 주문을 두 공고
        //   rt 에 각각 얹으면 이중 차단(귀속 배분은 범위 밖, 관제가 사실을 말한다).
        wouldClose: totalUsage.wouldClose,
      };
    }
  }

  if (c.status !== 'active') return { ...payload, state: 'closed' }; // closed는 영속값(제출확정 도달 시 저장)

  const startMin = timeStrToMinutes(c.window_start);
  const endMin = timeStrToMinutes(c.window_end);
  // ★ 자율주문(종일 오픈): 시간창 양쪽 모두 "명시적 미설정"이면 시간 게이트 없이 운영
  //   (preopen·cutoff·시간 daily_done 없음 — 일일한도·총모집·closed 게이트는 동일 작동).
  //   한쪽만 설정/역전은 여전히 설정 오류로 차단(무신호 장애 방지).
  const allDay = !c.window_start && !c.window_end;
  payload.allDay = allDay;
  if (!allDay && (startMin === null || endMin === null || endMin <= startMin)) {
    // 시간창 오설정/역전(활성화 게이트가 막지만 SQL 직생성 방어) — 참여 불가 + 원인 신호(관리자 식별용)
    return { ...payload, state: 'closed', stateReason: 'window_invalid' };
  }

  // ★ 시작일(start_date, migration 062): KST 오늘이 시작일 전이면 날짜 preopen(D-day 카운트다운).
  //   opensAt = 시작일부터 실제로 여는 첫날의 오픈 시각(시간창 있으면 그날 window_start, 자율주문은 그날 KST 자정).
  //   NULL·과거·오늘 시작일은 이 분기를 타지 않음(기존 동작 불변).
  // 시작일: 시트 일정이 있으면 그 최소 날짜가 우선(관리자 입력 start_date는 폴백)
  const sd = sch ? sch.firstDate : dateOnlyStr(c.start_date);
  payload.startDate = sd;
  if (sch) {
    payload.scheduleSource = sch.source || 'sheet';
    payload.endDate = sch.lastDate;
    payload.totalSlots = sch.totalSlots;
    payload.todaySlots = sch.byDate[todayStr] || 0;
  }
  if (sd && todayStr < sd) {
    // ★ 시작일이 쉬는 날(주말·공휴일 제외 · 0명 조절)이면 실제로 여는 첫날을 말한다 — 전날 「토요일 오픈 예정」이라 하고 당일 「월요일 재개」로 뒤집히지 않게(판정 = nextOpenDate 하나).
    const openDay = nextOpenDate(c, addIsoDays(sd, -1), sch, counts.plans || null) || sd;
    return { ...payload, state: 'preopen', opensAt: kstDateAtIso(openDay, allDay ? 0 : startMin) };
  }
  // 마감일 경과 = 종료. ★ status에 영속하지 않는다 — 시트에 날짜가 추가되면 자동 재개.
  // ★★ 오늘 명시 조절값(1명 이상)이 있으면 그것이 우선한다 — 사람이 그날 인원을 정했는데
  //   화면이 조용히 무시하면 "저장했는데 안 열린다"(조용한 no-op)가 된다. 0명 조절은 '안 연다'는
  //   뜻이므로 그대로 종료 표기를 유지한다.
  if (sch && todayStr > sch.lastDate && !(ovToday > 0)) {
    return { ...payload, state: 'closed', stateReason: 'schedule_ended' };
  }

  // ★ daily_done 카드의 "다시 열릴 때까지" 카운트다운 기준.
  //   기존 `opensAt`은 **오늘의** window_start(=이미 지난 시각)이고 자율주문은 아예 null이라
  //   그대로 쓰면 카운트다운이 0에 붙는다 → 다음 오픈 시각을 별도 필드로 준다.
  //   다음 오픈일 = nextOpenDate(실제로 열리는 첫날). 시각 = window_start(자율주문은 자정).
  //   ★★ 2026-08-21: 주말 미게시(104)·0명 조절(095) 인 날은 건너뛴다 — 종전에는 무조건 "내일"이라
  //     주말 제외 공고가 금요일 마감 시 "(토) 다시 오픈"이라 말하고 정작 토요일엔 "월요일 재개"로
  //     문구가 뒤집혔다(사용자 신고). 판정은 nextOpenDate 하나(= apply 게이트와 같은 근거).
  //   ★ 다시 여는 날이 없으면 null(결정 172 추기 4) — 자리 없음 · 영수증 일정·순차진행 일정표는 그 일정의 다음 날만 말한다.
  const _reopenDay = () => {
    if (seatsExhausted(c, counts, sch, totalUsage)) return null;
    if (rsc && rsc.unknown) return null;
    if (rscOk) return require('../utils/receiptSchedule').nextOpenDay(rsc.list, carry, todayStr);
    if (counts.optionCaps && counts.optionCaps.sequentialSchedule) return _nextSequentialDay(counts.optionCaps, todayStr);
    return nextOpenDate(c, todayStr, sch, counts.plans || null);
  };
  const _reopenIso = () => kstDateAtIso(_reopenDay(), openMinutesFor(c));

  // 명시적으로 0명을 저장한 날은 "오늘 정원을 다 채움"이 아니라 관리자가 정한 휴무다.
  // 시트 일정이 없는 공고도 같은 의미로 처리해야, 0명 계획 구간이 `daily_done`으로
  // 떨어지며 "오늘 모집 완료"라고 잘못 보이는 일이 없다. 다음 실제 진행일은
  // nextOpenDate 하나로 구해 카드·참여 게이트·재오픈 안내가 모두 같은 날짜를 본다.
  if (ovToday === 0) {
    const nw = nextOpenDate(c, todayStr, sch, counts.plans || null);
    const openIso = kstDateAtIso(nw, openMinutesFor(c));
    return {
      ...payload, state: 'daily_done', stateReason: 'rest_day', nextWorkDate: nw,
      opensAt: openIso || payload.opensAt,
      reopensAt: openIso || null,
    };
  }

  const t = kstMinutesOfDay(now);
  if (!allDay && t < startMin) return { ...payload, state: 'preopen' };
  if (!allDay && t >= endMin) return { ...payload, state: 'daily_done', reopensAt: _reopenIso() };

  // 휴무일(시트에 그 날짜 행이 0개) = 그날은 열지 않음. 못 채운 물량은 사라지지 않고
  // 다음 진행일 정원에 합산된다(plannedThrough가 휴무일엔 증가하지 않기 때문).
  // ★ 위 종료 판정과 같은 규율 — 오늘 명시 조절값(1명 이상)이 있으면 휴무일이어도 연다
  //   ("오늘은 진행일이 아니지만 10명만 더 받자"가 [📅 인원]의 정상 사용례).
  if (sch && !sch.byDate[todayStr] && !(ovToday > 0)) {
    // ★ 다음 진행일도 주말 미게시·0명 조절을 건너뛴다(카드 "다음 진행일" 표기 = 실제 열리는 날).
    const nw = nextOpenDate(c, todayStr, sch, counts.plans || null);
    // 다음 진행일까지 카운트다운을 줄 수 있게 opensAt을 그날 오픈 시각으로 —
    // 주말 하루 공백이든, 종료 후 새 블록이 붙은 긴 공백이든 같은 표기로 "다시 열림"이 보인다.
    const openIso = kstDateAtIso(nw, openMinutesFor(c));
    return {
      ...payload, state: 'daily_done', stateReason: 'rest_day', nextWorkDate: nw,
      opensAt: openIso || payload.opensAt,
      reopensAt: openIso || null,
    };
  }

  // ★★ 총 모집 충족을 **일일 마감보다 먼저** 본다(순서 고정).
  //   반대로 두면 총원이 차는 순간 dailyQuota가 0이 되어 `todayCount(0) >= quota(0)`이
  //   먼저 참이 되고, 다 모집한 캠페인이 매일 daily_done("내일 다시 오픈")으로 보인다.
  //   apply 게이트는 soft_full·daily_done 둘 다 차단이라 **참여 동작은 이 순서와 무관**하다
  //   (바뀌는 것은 관리자·리뷰어에게 보이는 상태 문구뿐).
  //   ★ soft_full 에는 reopensAt 을 싣지 않는다 — 총원이 찼으니 "다시 열림"이 아니다.
  const rt = rtTotal;   // (payload 부착 지점에서 한 번만 계산 — 표 기준 게이트와 같은 값)
  const usedAll = (Number(counts.submittedAll) || 0) + (Number(counts.activeHolds) || 0);
  if (rt > 0 && usedAll >= rt) return { ...payload, state: 'soft_full' }; // 총원 충족 — 신청 차단

  // ★★ 표(주문 원장) 기준 총량 게이트(2단계) — 공고를 안 거친 실구매(외부모집 수동제출·수기 원장
  //   기록·지각 구매)가 총량을 소비했으면 신규 신청을 닫는다. observe 는 payload 만 싣고 통과.
  //   ★ 영속하지 않는다(maybePersistClosed 무접촉) — 주문 취소·앵커 정정 시 자동 재오픈.
  //   ★ soft_full 규율 그대로 reopensAt 없음. noTab·null(모름)은 종전 판정(정원을 좁히지 않는다).
  if (TABLE_QUOTA_MODE === 'on' && payload.tableQuota && payload.tableQuota.wouldClose) {
    return { ...payload, state: 'soft_full', stateReason: 'table_over_total' };
  }

  /* ★ 결정 409 — 예약 공고는 고를 수 있는 남은 자리가 없으면 「자리 없음」(soft_full) — 「내일 다시 오픈」이 아니다.
       홀드가 만료·취소되면 자리가 다시 나 저절로 열린다(영속하지 않음). */
  if (isBooking && !(counts.bookingFree > 0)) return { ...payload, state: 'soft_full', stateReason: 'booking_full' };
  /* ★ 결정 434 — 영수증 공고는 남은 영수증이 없으면 「마감」(soft_full · 「내일 다시 오픈」 아님). 리뷰 전 취소·만료로 영수증이 돌아오면 저절로 열린다. */
  if (isReceipt && !(counts.receiptFree > 0)) return { ...payload, state: 'soft_full', stateReason: 'receipt_full' };   // ★ 결정 485 Q2 — 일정이 남아 있어도 영수증이 떨어지면 막힘(종전 그대로 · 영수증 우선)
  if (rsc) {
    const RS = require('../utils/receiptSchedule');
    // 일정이 있다고 했는데 못 읽음(모양 오류·오더 못 찾음·조회 실패) = 닫힘(fail-closed) — 한도를 모르는 채 열어 두지 않는다. 영속하지 않으므로 읽히면 저절로 열린다.
    if (rsc.unknown) return { ...payload, state: 'soft_full', stateReason: 'receipt_schedule_unknown' };
    if (rscOk) {
      const lastDay = carry ? carry.effectiveLast : RS.lastScheduledDate(rsc.list);   // ★ 결정 538 — 이어받는 날이 있으면 그 마지막 날이 끝나는 날
      payload.endDate = lastDay;
      payload.todaySlots = rscCap;
      // 마지막 일정일이 지났다 = 일정 끝(기존 「모집 종료」 관용 · 영속하지 않음 — 담당자가 일정에 날을 더하면 다시 열린다)
      if (todayStr > lastDay) return { ...payload, state: 'closed', stateReason: 'schedule_ended' };
      // 오늘이 일정에 없다 = 오늘은 참여일이 아니다(기존 「휴무일 · 다음 오픈」 관용 — 다음 참여일을 싣는다)
      if (!rscCap) {
        const nw = RS.nextOpenDay(rsc.list, carry, todayStr);   // ★ 결정 538 — 다음 일정일, 없으면 이어받는 첫 날
        const openIso = kstDateAtIso(nw, openMinutesFor(c));
        return { ...payload, state: 'daily_done', stateReason: 'rest_day', nextWorkDate: nw,
          opensAt: openIso || payload.opensAt, reopensAt: openIso || null };
      }
    }
  }

  // 금일완료(홀드 만료 반환 시 open 복귀)
  if (rscOk && todayCount >= quota) {   // ★ 결정 485 — 그날 한도가 찼다: 다음 오픈 = 다음 **일정일**(내일이 아닐 수 있다 · 없으면 일정 끝)
    const nw = require('../utils/receiptSchedule').nextOpenDay(rsc.list, carry, todayStr);   // ★ 결정 538 — 다음 일정일, 없으면 이어받는 다음 날
    const openIso = nw ? kstDateAtIso(nw, openMinutesFor(c)) : null;
    return { ...payload, state: 'daily_done', stateReason: 'receipt_day_full', nextWorkDate: nw, reopensAt: openIso };
  }
  if (todayCount >= quota) return { ...payload, state: 'daily_done', reopensAt: _reopenIso() };

  if (!allDay && t >= endMin - bufferMin) return { ...payload, state: 'cutoff' }; // 신규 신청만 차단
  if (_qnaCut && now >= _qnaCut) return { ...payload, state: 'cutoff', stateReason: 'qna_day_closing' };   // 321: 23:50 이후 새 신청 없음

  return { ...payload, state: 'open' };
}

/** state → apply 409 사유 코드 (open만 신청 가능) */
const APPLY_BLOCK_REASON = {
  legacy: 'legacy',
  closed: 'closed',
  preopen: 'preopen',
  daily_done: 'daily_done',
  soft_full: 'soft_full',
  cutoff: 'cutoff',
};

/**
 * 캠페인 N개의 카운트 일괄 집계 (1쿼리).
 * 유효 홀드 = status='applied' AND expires_at > NOW() (시각 기준 — 스윕 미실행에도 정확).
 * 레거시 'confirmed'/'cancelled'/'expired'는 어떤 카운트에도 포함되지 않는다.
 */
async function fetchCampaignCounts(pool, campaignIds, now = new Date()) {
  const out = new Map();
  const ids = (campaignIds || []).filter(Boolean);
  const carryStart = await _carryStartDate(pool);   // 이월 기준선(066) — 실패 시 null=이월 미적용
  const holdStart = await _holdStartDate(pool);     // 보류 잔량 기준선(098) — 실패 시 null=잔량 계산 불가
  const blank = () => ({
    activeHolds: 0, todayActiveHolds: 0, submittedAll: 0, todaySubmitted: 0, submittedBeforeToday: 0,
    carry: carryStart ? { startDate: carryStart, submittedSince: 0 } : null,
    hold: holdStart ? { startDate: holdStart, submittedSince: 0 } : null,
    plans: null,
    linked: null,
    orderQuota: null,
  });
  for (const id of ids) out.set(id, blank());
  if (!ids.length) return out;
  const dayStart = kstDayStartUtc(now).toISOString();
  // 기준선 00:00 KST — 이 시각 이후 ~ 오늘 이전의 확정만 이월 계산에 쓴다.
  //   ★ 캠페인은 자기 시작일 전에 확정이 있을 수 없으므로, 전역 기준선 하나로 세도
  //     max(시작일, 기준선) 기준으로 센 것과 같은 값이 나온다(쿼리 1개 유지).
  const carryFromUtc = carryStart ? new Date(Date.parse(carryStart + 'T00:00:00+09:00')).toISOString() : dayStart;
  const holdFromUtc = holdStart ? new Date(Date.parse(holdStart + 'T00:00:00+09:00')).toISOString() : dayStart;
  const { rows } = await pool.query(
    `SELECT campaign_id,
            COUNT(*) FILTER (WHERE status='applied'   AND expires_at > NOW())                              AS active_holds,
            COUNT(*) FILTER (WHERE status='applied'   AND expires_at > NOW() AND applied_at >= $2)         AS today_active_holds,
            COUNT(*) FILTER (WHERE status='submitted')                                                     AS submitted_all,
            COUNT(*) FILTER (WHERE status='submitted' AND submitted_at >= $2)                              AS today_submitted,
            COUNT(*) FILTER (WHERE status='submitted' AND (submitted_at < $2 OR submitted_at IS NULL))     AS submitted_before_today,
            COUNT(*) FILTER (WHERE status='submitted' AND submitted_at >= $3 AND submitted_at < $2)        AS submitted_since_carry,
            COUNT(*) FILTER (WHERE status='submitted' AND submitted_at >= $4 AND submitted_at < $2)        AS submitted_since_hold
       FROM campaign_applications
      WHERE campaign_id = ANY($1)
      GROUP BY campaign_id`,
    [ids, dayStart, carryFromUtc, holdFromUtc]
  );
  for (const r of rows) {
    out.set(r.campaign_id, {
      activeHolds: Number(r.active_holds) || 0,
      todayActiveHolds: Number(r.today_active_holds) || 0,
      submittedAll: Number(r.submitted_all) || 0,
      todaySubmitted: Number(r.today_submitted) || 0,
      submittedBeforeToday: Number(r.submitted_before_today) || 0,
      carry: carryStart
        ? { startDate: carryStart, submittedSince: Number(r.submitted_since_carry) || 0 }
        : null,
      hold: holdStart
        ? { startDate: holdStart, submittedSince: Number(r.submitted_since_hold) || 0 }
        : null,
      plans: null,
    });
  }
  await _attachCountExtras(pool, ids, out, now, { dayStart, carryFrom: carryFromUtc, holdFrom: holdFromUtc });
  return out;
}

/**
 * ★ 결정 571 — 부가 재료를 트랜잭션 연결(잠금 안)로 읽을 때는 SAVEPOINT **하나**로 묶는다.
 *   로더마다 SAVEPOINT·조회·RELEASE 를 따로 보내면 잠금을 쥔 채 왕복이 3배가 되고, 그동안 같은 공고의 신청이 모두 기다린다.
 *   하나라도 실패하면 묶음을 통째로 되돌리고 **종전 방식(로더마다 SAVEPOINT)으로 다시** 읽는다 → 깨진 표가 있어도 빠지는 재료는 종전과 같다.
 *   풀로 읽을 때는 종전 그대로. 여기서 부르는 로더는 **읽기만** 해야 한다(두 번 실행될 수 있다).
 */
async function _attachCountExtras(db, ids, out, now, win) {
  if (typeof db.release === 'function' && await _loadCountExtrasGrouped(db, ids, out, now, win)) return;
  await _loadCountExtras(db, ids, out, now, win);
}

const _SAVEPOINT_SQL = /^\s*(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)\s/i;

async function _loadCountExtrasGrouped(client, ids, out, now, win) {
  try { await client.query('SAVEPOINT cs_counts_group'); } catch (_) { return false; }   // 트랜잭션 밖 = 종전 길
  let broken = null;
  const group = {
    release() {},   // 로더가 「빌린 연결」로 계속 보게 한다(풀 전용 캐시를 쓰지 않는다)
    query: async (sql, params) => {
      if (_SAVEPOINT_SQL.test(String(sql))) return { rows: [], rowCount: 0 };   // 로더의 개별 SAVEPOINT 는 묶음 하나가 대신한다
      if (broken) throw broken;
      try { return await client.query(sql, params); } catch (e) { broken = e; throw e; }
    },
  };
  const draft = new Map([...out].map(([id, o]) => [id, { ...o }]));   // 실패하면 버린다(_mergeCountBasis 가 항목을 고친다)
  try { await _loadCountExtras(group, ids, draft, now, win, () => !!broken); }
  catch (e) { broken = broken || e; }
  if (broken) {
    await client.query('ROLLBACK TO SAVEPOINT cs_counts_group');
    await client.query('RELEASE SAVEPOINT cs_counts_group');
    return false;
  }
  await client.query('RELEASE SAVEPOINT cs_counts_group');
  for (const [id, o] of draft) out.set(id, o);
  return true;
}

/** 카운트 부가 재료(계획·원장·발주 정원·선택지 상한·자리) — 하나가 실패하면 그 재료만 빠진다(각 로더가 null). stop = 묶음이 이미 깨짐(곧 다시 읽는다). */
async function _loadCountExtras(pool, ids, out, now, win, stop = () => false) {
  // 날짜별 계획(095) — 실패 시 null=계획 미적용(기존 동작). 이 단일 깔때기에 실어야
  // 목록/상세/apply 게이트가 전부 같은 계획을 본다(화면마다 다른 정원 = "카드는 열렸는데 참여 거부").
  // ★ 카운트 쿼리 뒤에 둔다 — 쿼리 순서를 보는 기존 회귀가드(066)의 계약을 흔들지 않는다.
  const planMaps = await _loadPlanMaps(pool, ids);
  if (planMaps) {
    for (const id of ids) {
      const o = out.get(id);
      if (o) o.plans = planMaps.get(id) || null;
    }
  }
  if (stop()) return;
  // ★ 표(주문 원장) 기준 소비량(2단계) — **반드시 이 깔때기에 싣는다**(목록/상세/apply/외부접수가
  //   같은 정원을 본다 — 별도 인자로 흩으면 "카드는 열렸는데 참여 거부"). 시그니처 무변경 =
  //   소비처 4파일(campaign.routes·trackB·manualOrder·campaignPlan) 호출부 변경 0.
  //   ★ planMaps 뒤에 둔다 — 쿼리 순서를 보는 기존 회귀가드(066 q[0]/q[1])의 계약을 흔들지 않는다.
  const linkedMap = await _loadLinkedOrderCounts(pool, ids, now, win);
  if (linkedMap) {
    for (const id of ids) {
      const o = out.get(id);
      if (o) { o.linked = linkedMap.get(id) || null; _mergeCountBasis(o); }
    }
  }
  if (stop()) return;
  /* ★ 발주 정원 폴백 재료(2026-08-21) — **이 깔때기에 싣는다**: 목록·상세·apply 게이트·카드가
     같은 정원을 봐야 한다(별도 인자로 흩으면 "카드는 100인데 참여는 무제한"). 시그니처 무변경.
     ★ 쿼리 순서 계약(066 가드 q[0]/q[1])을 흔들지 않게 **맨 뒤**에 둔다. */
  const orderMap = await _loadOrderQuota(pool, ids, now);
  if (orderMap) {
    for (const id of ids) {
      const o = out.get(id);
      if (o) o.orderQuota = orderMap.get(id) || null;
    }
  }
  if (stop()) return;
  /* ★ 결정 210: 선택지별 하루 몫 상한 재료 — 이 깔때기에 싣는다(목록·상세·참여 게이트·앞날 예상·작업표 날짜가
     같은 상한을 본다). 쿼리 순서 계약(066 q[0]/q[1])을 흔들지 않게 맨 뒤. 실패 = 미부착 = 상한 없음(종전). */
  const capMap = await _loadOptionDayCaps(pool, ids, now);
  if (capMap) {
    for (const id of ids) {
      const o = out.get(id);
      if (o) o.optionCaps = capMap.get(id) || null;
    }
  }
  if (stop()) return;
  /* ★ 결정 321 3단계: Q&A 공고의 오늘 자리 수 — 이 깔때기에 싣는다(목록·상세·참여 게이트가 같은 정원을 본다).
     쿼리 순서 계약(066 q[0]/q[1])을 흔들지 않게 맨 뒤. 실패 = 미부착 = 종전 정원(참여는 자리 묶기가 다시 막는다). */
  const qnaMap = await require('./qnaSlots.service').loadTodayByCampaign(pool, ids, now);
  if (qnaMap) {
    for (const id of ids) {
      const o = out.get(id);
      const q = qnaMap.get(String(id));
      if (o && q) {
        o.qnaToday = q.total;
        if (qnaIgnoresPlans(o)) o.plans = null;   // ★ 결정 379 — Q&A 는 날짜별 계획을 쓰지 않는다(이 깔때기를 읽는 모든 곳이 같은 값)
      }
    }
  }
  if (stop()) return;
  /* ★ 결정 409: 네이버예약리뷰 공고의 고를 수 있는 남은 자리 합 — 이 깔때기에 싣는다(목록·상세·참여 게이트가 같은 정원을 본다).
     쿼리 순서 계약(066 q[0]/q[1])을 흔들지 않게 맨 뒤(Q&A 다음). 실패 = 미부착 = 종전 정원(참여는 자리 묶기가 다시 막는다). */
  const bookingMap = await require('./bookingSlots.service').loadFreeByCampaign(pool, ids, now);
  if (bookingMap) {
    for (const id of ids) {
      const o = out.get(id);
      const b = bookingMap.get(String(id));
      if (o && b) {
        o.bookingFree = b.free;
        if (bookingIgnoresPlans(o)) o.plans = null;   // 예약 공고는 날짜별 계획을 쓰지 않는다(이 깔때기를 읽는 모든 곳이 같은 값)
      }
    }
  }
  if (stop()) return;
  /* ★ 결정 485(PR #1956 리뷰 ①) — 이 조회가 **실패**(null · 「영수증 없음」과 다르다)하면 일정(참여 한도)도 같이 못 실린다. 영수증 공고인지 여기서는 알 수 없으니(재료가 receiptFree 하나)
     표시는 종전 그대로 두고 `receiptUnknown` 표지만 싣는다 — 신청 처리기가 영수증 공고일 때 그 표지를 보고 잠금 안에서 닫는다(fail-closed). 영수증이 아닌 공고의 상태·동작은 불변. */
  /* ★ 결정 434: 영수증리뷰 공고의 남은 영수증 — 이 깔때기에 싣는다(목록 카드·상세·참여 게이트가 같은 수를 본다).
     쿼리 순서 계약(066)을 흔들지 않게 맨 뒤(예약 다음). 실패 = 미부착 = 종전 정원(참여는 영수증 배정이 다시 막는다). */
  const receiptMap = await require('./receiptPool.service').loadFreeByCampaign(pool, ids);
  if (receiptMap) {
    for (const id of ids) {
      const o = out.get(id);
      const r = receiptMap.get(String(id));
      if (o && r) {
        o.receiptFree = r.free;
        if (receiptIgnoresPlans(o)) o.plans = null;
      }
    }
    await _attachReceiptSchedule(pool, out, ids, now);   // ★ 결정 485 — 영수증 다음 맨 뒤(066 순서 계약): 일정이 있는 영수증 공고의 그날 한도·참여 수
  } else { for (const id of ids) { const o = out.get(id); if (o) o.receiptUnknown = true; } }   // 485 리뷰① 조회 실패 표지(위 주석)
  return out;
}

/** ★ 결정 485 — 영수증 재료가 실린 공고에만 참여 일정을 붙인다. 일정 없음 = 키를 만들지 않는다(종전 분기 그대로) · 조회 실패 = 전부 unknown(닫힘). */
async function _attachReceiptSchedule(pool, out, ids, now) {
  const rcIds = ids.filter(id => { const o = out.get(id); return o && receiptIgnoresPlans(o); });
  if (!rcIds.length) return;
  const m = await require('./receiptPool.service').loadScheduleByCampaign(pool, rcIds, now);
  for (const id of rcIds) {
    const o = out.get(id);
    const v = m === null ? { unknown: true } : (m.has(String(id)) ? m.get(String(id)) : { unknown: true });
    if (v) o.receiptSchedule = v;
  }
}

/**
 * 연결 작업오더의 총건수·일건수 일괄 로드 → Map(campaignId → {recruitCount, dailyCount}).
 *
 * ★★ 짝짓기 규칙은 `linkedRecruitQuota.displayRecruitTotalForCampaign` 과 **글자 그대로 같다** —
 *   역방향 링크(`work_orders.linked_campaign_id`) 우선 → 정방향(`recruit_campaigns.source_work_order_id`),
 *   같으면 최근 수정 오더. 규칙이 두 벌이면 [📅 인원] 모달과 정원 게이트가 서로 다른 발주를 본다.
 * ★ 소프트삭제된 오더는 근거가 아니다.
 * ★★ fail-soft **null** — 조회 실패 = 재료 미부착 = 종전 동작(무제한). 모른다고 정원을 좁히지 않는다.
 * ★★ apply/change-option 은 잠금 tx 의 client 로 이 깔때기를 부른다 — tx 안에서는 실패한 쿼리
 *   하나가 tx 전체를 abort(25P02) 시키므로 SAVEPOINT 로 격리한다(082 규율).
 */
const _oqCache = new Map();
const OQ_CACHE_MS = 10 * 1000;
async function _loadOrderQuota(db, ids, now = new Date()) {
  if (!ORDER_QUOTA_ENABLED || !ids || !ids.length || !db || typeof db.query !== 'function') return null;
  const inClient = typeof db.release === 'function';   // 체크아웃된 클라이언트 = 잠금 tx 가능성
  if (!inClient && ids.every(id => { const c = _oqCache.get(id); return c && now.getTime() - c.at < OQ_CACHE_MS; })) {
    return new Map(ids.map(id => [id, _oqCache.get(id).val]));
  }
  let sp = false;
  if (inClient) {
    try { await db.query('SAVEPOINT cs_order_quota'); sp = true; } catch (_) { /* tx 밖 클라이언트 */ }
  }
  try {
    /* ★★ 짝짓기 SQL 사본을 두지 않는다 — 공유 조각(linkedRecruitQuota) 한 곳을 태운다.
       규칙이 두 벌이면 [📅 인원] 모달·유입방식 보정과 **다른 작업오더**를 볼 수 있다. */
    const { linkedWorkOrdersForCampaigns } = require('./linkedRecruitQuota.service');
    const rows = await linkedWorkOrdersForCampaigns(db, ids, ['recruit_count', 'daily_count']);
    if (sp) await db.query('RELEASE SAVEPOINT cs_order_quota').catch(() => {});
    const map = new Map();
    for (const [cid, r] of rows) {
      map.set(cid, {
        recruitCount: Math.max(0, Number(r.recruit_count) || 0),
        dailyCount: Math.max(0, Number(r.daily_count) || 0),
      });
    }
    if (!inClient) for (const id of ids) _oqCache.set(id, { at: now.getTime(), val: map.get(id) || null });
    return map;
  } catch (e) {
    if (sp) await db.query('ROLLBACK TO SAVEPOINT cs_order_quota').catch(() => {});
    /* ★ 이 모듈은 logger 를 import 하지 않는다(순수함수 위주) — 지연 require 로 가져오되
       로깅 실패가 정원 판정을 죽이지 않게 통째로 감싼다. */
    try { require('../utils/logger').logger.warn(`[campaignState] 발주 정원 조회 실패(폴백 미적용): ${e.message}`); } catch (_) {}
    return null;   // ★ 모르면 종전 동작 — 정원을 좁히지 않는다
  }
}

/**
 * 보류 잔량(098) — 누적 미달(보류 기준선 이후 ~ 어제) − 이미 반영한 합(appliedSum, 이력 원장).
 * 재료는 dailyQuota 와 같은 counts(hold 창·plans) — 계산이 갈리면 "칩은 5인데 반영하니 3"이 된다.
 * ★ null = "계산 불가"(보류 아님·기준선 모름·일건수 0) — 화면은 0으로 꾸미지 않고 칩을 숨기거나
 *   "조회 실패"를 말한다. 잔량은 표시·반영 참고값일 뿐, 정원 자체는 dailyQuota(계획표)가 정한다.
 */
/**
 * 이월(미달) 인원 — 기준선 이후 ~ **어제까지**의 계획 누적 − 실제 확정.
 * `win` = 세는 창: `counts.carry`(066 자동 이월 기준선) 또는 `counts.hold`(098 보류 기준선).
 * ★ 재료는 dailyQuota 와 같은 counts(plans 포함) — 계산이 갈리면 화면과 정원이 어긋난다.
 * ★ null = 계산 불가(기준선 모름 · 일건수 0 · 시트 일정) — 화면은 0 으로 꾸미지 않는다.
 */
/** 남은 자리 = 총 인원(effectiveQuota) − 확정(오늘 포함). 총 인원 없음(무제한) = null(자르지 않는다). */
function _remainingSeats(c, counts) {
  const rt = effectiveQuota(c, counts).recruitTotal;
  if (!(rt > 0)) return null;
  const cnt = counts || {};
  const done = Math.max(Number(cnt.submittedAll) || 0,
    (Number(cnt.submittedBeforeToday) || 0) + Math.max(Number(cnt.todaySubmitted) || 0, Number(cnt.todayOrders) || 0));
  return Math.max(0, rt - done);
}
function _capSeats(n, c, counts) {
  const left = _remainingSeats(c, counts);
  return left === null ? n : Math.min(n, left);
}

function pendingCarry(c, counts, todayStr, win, schedule = null) {
  const raw = _pendingShortfall(c, counts, todayStr, win, schedule);
  return raw === null ? null : _capSeats(raw, c, counts);
}
/* 자르기 전 부족분(일건수 × 날수 − 확정). ★ 밖에서 직접 쓰지 말 것 — pendingCarry/heldCarry 가 남은 자리로 자른다. */
function _pendingShortfall(c, counts, todayStr, win, schedule = null) {
  // ★★ 시트 일정 캠페인(063)은 정원을 시트 계획(plannedThrough)이 정하므로 자동 이월 자체가
  //   없다 = 이월 개념이 없다. 숫자를 돌려주면 화면에 **효과 없는** 이월 표시가 떠 막다른 길이 된다.
  if (isUsableSchedule(schedule)) return null;
  // ★ 이월 계산의 기준 일건수도 적용 정원(공고 우선 · 0이면 발주) — dailyQuota 와 갈리면
  //   "칩은 5인데 반영하니 3"이 된다.
  const dl = effectiveQuota(c, counts).dailyLimit;
  if (!win || !win.startDate || !todayStr || dl <= 0) return null;
  const sd = dateOnlyStr(c.start_date);
  const anchor = (sd && sd > win.startDate) ? sd : win.startDate;
  const daysBefore = _dayDiff(anchor, todayStr);   // 오늘 제외 경과일수(소급 없음 — 기준선)
  if (daysBefore <= 0) return 0;
  // 어제까지의 계획 누적 = 기본 일건수 × 일수 + 조절 증감분(095 계획표 — dailyQuota 와 같은 재료)
  let planned = dl * daysBefore;
  const plans = (PLAN_ENABLED && counts.plans) || null;
  if (plans) {
    for (const d of Object.keys(plans)) {
      if (d >= anchor && d < todayStr) planned += Math.max(0, Number(plans[d]) || 0) - dl;
    }
  }
  // dailyQuota 와 같은 규칙 — 계획 없는 쉬는 날(주말·공휴일)은 원래 받기로 한 인원이 아니다.
  planned -= dl * _closedDaysWithoutPlan(c, anchor, addIsoDays(todayStr, -1), plans);
  /* ★★ 결정 183 — 이 값은 **총 인원을 모른다**("받았어야 할 인원" = 일건수 × 지난 날수는 총원을 넘어서도 쌓인다:
     일건수 100 · 총 100 · 4일 → 366). 남은 자리 자르기는 pendingCarry·heldCarry 가 **마지막에** 한다 —
     보류는 반영분을 **뺀 뒤** 잘라야 한다(먼저 자르고 빼면 채워지지 않은 과거 반영분 때문에 빈자리를 0 으로 말한다 · Codex 리뷰). */
  return Math.max(0, planned - (Number(win.submittedSince) || 0));
}

/**
 * 보류 잔량(098) — 이월(pendingCarry, 보류 창) − 이미 반영한 합(appliedSum, 이력 원장).
 * ★ 보류 공고가 아니면 null(잔량 개념 없음). 나머지 규율은 pendingCarry 와 같다.
 */
function heldCarry(c, counts, todayStr, appliedSum = 0, schedule = null) {
  if (!isCarryHold(c)) return null;
  const base = _pendingShortfall(c, counts, todayStr, counts && counts.hold, schedule);
  if (base === null) return null;
  // ★ 반영분을 먼저 빼고 **그다음** 남은 자리로 자른다(결정 183 · 순서 뒤집기 금지)
  return _capSeats(Math.max(0, base - Math.max(0, Number(appliedSum) || 0)), c, counts);
}

/**
 * 날짜별 **예상** 모집 인원 — 오늘부터 앞으로 매일 몇 명이 열리는가(2026-09-26 사용자 확정:
 * "일건수·주말·이월 규칙이 날짜별 인원을 정하고 작업표가 따라간다").
 *
 * ★★ 새 규칙을 만들지 않는다 — 날마다 **dailyQuota(실제 정원 판정)를 그대로** 불러, 앞날은 "그날
 *   정원만큼 채워진다"고 가정하며 한 날씩 나아간다. 그래서 이월 방식(다음날에 더하기·남은 날에
 *   나눠 담기·종료일 뒤에 붙이기)·하루 상한·사람이 정한 날·총량 clamp 가 실제 정원과 **같은 식**으로
 *   반영된다(화면·작업표가 따로 계산하면 "표는 30인데 실제는 45"로 갈린다).
 * ★ 오늘은 computeCampaignState 의 값(=실제 오늘 정원)을 쓴다. 쉬는 날(주말·공휴일)·0명 조절일은 0.
 * ★ 시트 일정 공고(063)·레거시 공고는 대상이 아니다 → null(모르는 것을 지어내지 않는다).
 * @returns {null | { today, from, days:[{date, quota, planned, closed}], endDate, remaining, truncated }}
 *   planned = 그날의 명시 계획값(없으면 null) · remaining = 총량 − 어제까지 확정(무제한이면 null)
 */
function projectDailyQuotas(c, counts, opts = {}) {
  if (!c || !c.participation_mode) return null;
  if (isUsableSchedule(opts.schedule)) return null;
  const now = opts.now || new Date();
  const maxDays = Math.max(1, Math.min(400, Number(opts.maxDays) || 180));
  const cnt = counts || {};
  const eff = effectiveQuota(c, cnt);
  const dl = eff.dailyLimit, rt = eff.recruitTotal;
  const plans = (PLAN_ENABLED && cnt.plans) || null;
  const todayStr = kstTodayStr(now);
  const sd = dateOnlyStr(c.start_date);
  const from = (sd && sd > todayStr) ? sd : todayStr;
  const closedOn = d => isWeekendClosedOn(c, d, plans) || planOverrideFor(plans, d) === 0;

  /* ★★ 결정 228 — 순차진행 일정표 공고는 일정표가 곧 앞날 예상이다(오늘 = 실제 정원, 앞날 = 그날 상품의 몫을 그 상품
       남은 정원으로 자름). 못 채운 건을 넘기지 않으므로 일정표 끝에서 멈춘다(정규 일정 뒤는 담당자 결정 — 추가 모집이면
       일정표에 이어 붙는다). 날마다 상품(optKey)을 함께 실어 작업표 날짜 맞추기가 상품까지 맞춘다. */
  const seqCaps = (cnt.optionCaps && cnt.optionCaps.sequentialSchedule) ? cnt.optionCaps : null;
  if (seqCaps) {
    const sch = seqCaps.sequentialSchedule;
    const used = {};
    for (const [k, u] of Object.entries(seqCaps.sequentialUsed || {})) used[k] = { ...u };
    const days = [];
    let endDate = null, truncated = false, before2 = Number(cnt.submittedBeforeToday) || 0;
    const last = sch.end;
    let d2 = todayStr;
    while (last && d2 <= last) {
      if (days.length >= maxDays) { truncated = true; break; }
      if (rt > 0 && before2 >= rt) break;
      const x = sch.byDate.get(d2) || null;
      const closed = d2 < from || !x;
      let quota = 0;
      if (!closed) {
        const u = used[x.optKey];
        if (d2 === todayStr) {
          const st = computeCampaignState(c, cnt, now, null);
          quota = Math.max(0, Number(st.dailyQuota) || 0);
          // ★ Codex P2: 오늘 정원엔 다른 상품 오늘 주문이 얹혀 있다 — 오늘 상품 사용량엔 그 상품 몫만 더한다
          const own = Math.max(0, quota - (Number(seqCaps.sequentialOthersToday) || 0));
          if (u) u.used = Math.max(u.used, (u.used - (Number(u.todayUsed) || 0)) + own);
        } else {
          // ★ Codex P2: 살아 있는 상품 사용량에 없는 상품 = 마감 상품의 날 → 0(그날은 팔 상품이 없다 — 작업표 줄도 깔지 않는다)
          quota = u ? Math.max(0, Math.min(x.amount, (Number(u.recruitTotal) || 0) - (Number(u.used) || 0))) : 0;
          if (u) u.used += quota;
        }
        if (rt > 0) quota = Math.min(quota, Math.max(0, rt - before2));
      }
      if (d2 >= from) {
        days.push({ date: d2, quota, planned: planOverrideFor(plans, d2), closed, optKey: x ? x.optKey : null });
        if (quota > 0) endDate = d2;
      }
      before2 += quota;
      d2 = addIsoDays(d2, 1);
    }
    return { today: todayStr, from, days, endDate: rt > 0 ? endDate : null, remaining: rt > 0 ? Math.max(0, rt - (Number(cnt.submittedBeforeToday) || 0)) : null,
      truncated, sequential: { regularEnd: sch.regularEnd, end: sch.end } };
  }

  let before = Number(cnt.submittedBeforeToday) || 0;
  let carrySince = cnt.carry ? (Number(cnt.carry.submittedSince) || 0) : 0;
  /* ★ 결정 210: 선택지별 하루 몫 상한을 날마다 따라간다 — 선택지 사용량을 복사해 두고, 그날 채워진 인원을
     선택지에 나눠 얹는다(오늘은 실제 들어온 수 먼저, 나머지·앞날은 선택지 순서대로 그날 받을 수 있는 만큼).
     ★ 나눠 얹기는 예상일 뿐이다(실제로 누가 어느 선택지를 고를지는 모른다) — 상한 합이 하루 몫보다 클 때만 갈린다. */
  const sim = Array.isArray(cnt.optionCaps) && cnt.optionCaps.length ? cnt.optionCaps.map(o => ({ ...o })) : null;
  const spreadFill = (n, firstTake) => {
    if (!sim) return;
    let left = Math.max(0, Number(n) || 0);
    const room = sim.map(o => _optionDayRoom(o));
    const take = sim.map((o, i) => Math.min(room[i], firstTake ? Math.max(0, Number(o.todayUsed) || 0) : 0));
    for (let i = 0; i < sim.length; i++) left -= take[i];
    for (let i = 0; i < sim.length && left > 0; i++) {
      const more = Math.min(left, Math.max(0, room[i] - take[i]));
      take[i] += more; left -= more;
    }
    for (let i = 0; i < sim.length; i++) sim[i].usedBefore = (Number(sim[i].usedBefore) || 0) + take[i];
  };
  const remaining = rt > 0 ? Math.max(0, rt - before) : null;
  const days = [];
  let endDate = null, truncated = false;
  let d = todayStr;
  for (let i = 0; i < maxDays + 400; i++) {
    if (rt > 0 && before >= rt) break;
    if (days.length >= maxDays) { truncated = true; break; }
    let quota = 0, fill = 0;
    const closed = d < from ? true : closedOn(d);
    if (d === todayStr) {
      const st = computeCampaignState(c, cnt, now, null);
      quota = closed ? 0 : Math.max(0, Number(st.dailyQuota) || 0);
      // 오늘 이미 들어온 사람 = 판정 수(신청+홀드) · 오늘 주문(공고 밖 포함 — 결정 184) 중 큰 값
      fill = Math.max(quota, Number(st.todayCount) || 0, Number(cnt.todayOrders) || 0);
      spreadFill(fill, true);
    } else if (!closed) {
      quota = dailyQuota(c, before,
        cnt.carry ? { ...cnt.carry, today: d, submittedSince: carrySince } : null,
        { today: d, plans }, eff, sim ? optionDayCapacity(sim) : null);
      fill = quota;
      spreadFill(fill, false);
    }
    if (d >= from) {
      days.push({ date: d, quota, planned: planOverrideFor(plans, d), closed });
      if (quota > 0) endDate = d;
    }
    before += fill;
    carrySince += fill;
    // ★ 결정 210: 선택지가 전부 정원에 닿으면 더 받을 날이 없다 — 빈 날만 180일 이어 붙이지 않는다.
    if (sim && optionDayCapacity(sim) === 0 && d >= from) break;
    // 일건수도 계획도 없는 공고는 영원히 0 이다 — 빈 날만 이어 붙이지 않는다.
    if (!(dl > 0) && !plans) break;
    d = addIsoDays(d, 1);
  }
  return { today: todayStr, from, days, endDate: rt > 0 ? endDate : null, remaining, truncated };
}

/**
 * 날짜별 모집 계획 일괄 로드(095) → Map(campaignId → { 'YYYY-MM-DD': planned_count }).
 * ★ fail-open: 테이블 부재(42P01)·조회 실패 = null(계획 미적용 = 기존 동작) — 막는 기능의
 *   오류가 목록/참여를 죽이면 안 된다. 42P01은 5분 네거티브 캐시(마이그레이션 전 배포 로그 도배 방지).
 * ★★ apply/change-option은 잠금 트랜잭션의 client로 이 함수를 부른다 — tx 안에서는 실패한 쿼리
 *   하나가 tx 전체를 abort(25P02)시키므로(082 실증) SAVEPOINT로 격리한다. 커넥션이 pool이면
 *   (release 함수 없음) SAVEPOINT 없이 plain 쿼리(pool은 문장마다 다른 커넥션이라 SAVEPOINT 무의미).
 */
let _planTableMissingAt = 0;
const _PLAN_MISSING_TTL_MS = 5 * 60 * 1000;
async function _loadPlanMaps(db, ids) {
  if (!PLAN_ENABLED || !ids || !ids.length || !db || typeof db.query !== 'function') return null;
  if (Date.now() - _planTableMissingAt < _PLAN_MISSING_TTL_MS) return null;
  const inClient = typeof db.release === 'function';   // 체크아웃된 클라이언트 = 잠금 tx 가능성
  let sp = false;
  if (inClient) {
    try { await db.query('SAVEPOINT cdp_plans'); sp = true; } catch (_) { /* tx 밖 클라이언트 */ }
  }
  try {
    const { rows } = await db.query(
      `SELECT campaign_id, to_char(plan_date, 'YYYY-MM-DD') AS d, planned_count
         FROM campaign_daily_plans
        WHERE campaign_id = ANY($1)`,
      [ids]
    );
    if (sp) { try { await db.query('RELEASE SAVEPOINT cdp_plans'); } catch (_) {} }
    const m = new Map();
    for (const r of rows) {
      let o = m.get(r.campaign_id);
      if (!o) { o = {}; m.set(r.campaign_id, o); }
      o[r.d] = Math.max(0, Number(r.planned_count) || 0);
    }
    return m;
  } catch (e) {
    if (sp) { try { await db.query('ROLLBACK TO SAVEPOINT cdp_plans'); } catch (_) {} }
    if (e && e.code === '42P01') _planTableMissingAt = Date.now();
    return null;
  }
}
function __resetPlanCacheForTest() { _planTableMissingAt = 0; }

/**
 * 연결 탭의 "실구매 소비량"(주문 원장 기준) 일괄 로드 (2단계 표 기준 게이트 재료)
 *   → Map(campaignId → {ok:true, orders, ordersAll, sharedTab} | {ok:true, noTab:true}) | null
 * ★ 재료는 order_submissions 뿐 — 작업표 줄(campaign_participants)·order_submission_id 링크를
 *   읽지 않는다(선기입 이름만 줄·링크 오염·투영 지연 면역). 시트 API 호출 0.
 * ★ 앵커 = start_date(KST 자정) ?? created_at — 재사용 탭의 과거 블록 주문 배제.
 *   (`NULL::text || '…' = NULL` → COALESCE 가 created_at 으로 폴백한다.)
 * ★ fail 방향: off·조회 실패 = null = counts.linked 미부착 = 기존 동작 100%.
 *   "없다"(noTab = 연결 탭 없음)와 "모른다"(null)를 구분해 화면이 다르게 말한다.
 * ★★ 잠금 tx(client)에서는 SAVEPOINT 격리 — 실패 쿼리 하나가 apply tx 를 25P02 로 죽이면
 *   참여 INSERT 가 전멸한다(_loadPlanMaps 와 같은 자리·같은 이유·같은 판정식).
 * ★ 캐시는 pool 경로 전용 + 성공 결과만 담는다(client 게이트는 항상 신선 조회 = 잠금 안 최신 판정).
 */
let _ctqCache = new Map();               // campaignId → {at, val}
const CTQ_CACHE_MS = 10 * 1000;
const CTQ_CACHE_MAX = 800;               // 무한 성장 방지(넘으면 통째 비움 — LRU 불필요한 규모)
/* ★★ 주문 원장 "구매 1건" 판정 (2026-09-30 모기위키 499/500 사고 — 결정 193).
 *   ① 같은 구매가 두 기록으로 남는 경우가 있다: 리뷰어가 앱(공고)으로 낸 주문을 담당자가 외부모집
 *      수동제출로 **같은 주문번호**로 다시 등록 → 기록 2건·표 줄 1개. `DISTINCT os.id` 로 세면
 *      총원 마감(`table_over_total`)이 표보다 먼저 닫힌다(실측: 표 498 · 기록 500 → 마감).
 *      → 주문번호가 6자리 이상(dedup_key 'num:')이면 **주문번호 + 연락처 끝 8자리**를 한 구매로 본다.
 *      ★ 연락처까지 묶는다 — 주문번호만 보면 서로 다른 두 사람이 같은 번호를 적은 줄(실측 1쌍)을
 *        한 명으로 접어 정원이 과소집계된다(초과 모집 방향). 약한 번호는 종전대로 기록 id 로 센다.
 *   ② 취소(soft delete)된 기록이라도 **살아 있는 작업표 줄이 그 기록을 가리키면** 센다 — 8/19 정리
 *      작업(migration 120)이 "표에는 들어갔는데 상태만 실패"인 기록을 닫아, 실제 참여자(리뷰 제출·입금
 *      완료)가 원장에서 빠져 있다(전체 14줄). 빼면 ①과 합쳐 정원이 과소집계된다.
 *      ★ [행 삭제]·중복 정리처럼 줄까지 내린 취소는 줄이 없으므로 종전대로 빠진다(자동 재오픈 규율 유지 — 031). */
const ORDER_PURCHASE_KEY_SQL = `CASE WHEN os.dedup_key LIKE 'num:%'
             THEN os.dedup_key || '|' || RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8)
             ELSE 'id:' || os.id::text END`;
// ★ 줄은 **이 공고의 연결 작업표** 줄이어야 한다 — 다른 작업표에 남은 옛 링크가 취소 기록을 되살리지 않게(Codex 리뷰).
const ORDER_COUNTED_SQL = `(os.deleted_at IS NULL OR EXISTS (
             SELECT 1 FROM campaign_participants cpx
              WHERE cpx.order_submission_id = os.id AND cpx.deleted_at IS NULL AND cpx.active
                AND cpx.sheet_id = rc.linked_sheet_id
                AND (cpx.tab_name = rc.linked_tab_name
                     OR (NULLIF(rc.linked_tab_gid,'') IS NOT NULL
                         AND NULLIF(cpx.tab_gid,'') = NULLIF(rc.linked_tab_gid,'')))))`;

async function _loadLinkedOrderCounts(db, ids, now = new Date(), win = null) {
  // win = { dayStart, carryFrom, holdFrom } (ISO) — 주문을 신청 집계와 **같은 시간 구간**으로 나눠 센다(결정 184).
  const dayStart = (win && win.dayStart) || kstDayStartUtc(now).toISOString();
  const carryFrom = (win && win.carryFrom) || dayStart;
  const holdFrom = (win && win.holdFrom) || dayStart;
  if (TABLE_QUOTA_MODE === 'off' || !ids || !ids.length || !db || typeof db.query !== 'function') return null;
  const inClient = typeof db.release === 'function';   // 체크아웃된 클라이언트 = 잠금 tx 가능성
  // ★ 캐시는 같은 구간(오늘 0시·이월 기준선)으로 센 값만 쓴다 — 자정을 넘긴 10초 사이 어제 기준 값을 쓰지 않게.
  const winKey = dayStart + '|' + carryFrom + '|' + holdFrom;
  if (!inClient && ids.every(id => { const c = _ctqCache.get(id); return c && c.win === winKey && now.getTime() - c.at < CTQ_CACHE_MS; })) {
    return new Map(ids.map(id => [id, _ctqCache.get(id).val]));
  }
  let sp = false;
  if (inClient) {
    try { await db.query('SAVEPOINT ctq_orders'); sp = true; } catch (_) { /* tx 밖 클라이언트 */ }
  }
  try {
    // ★★ 주문 좌표는 두 계열이다(프로덕션 실측 2026-08-20): 공고 경유(홀드 확정) 주문은
    //   `campaign:<공고ID>` 좌표(submit.routes._resolveCampaignOrderScope), 공고 미경유
    //   (외부모집 수동제출·직접 제출·시트 시절)는 연결 탭 좌표. 탭 좌표만 보면 공고 경유분이
    //   통째로 빠져(확정 67인데 orders 0) 관측·게이트가 과소해진다 → **합집합**으로 센다.
    //   `DISTINCT os.id` 라 과거 시트 시절(공고 경유도 탭 좌표) 겹침도 이중계수가 없다.
    // ★ 앵커(start_date 절단)는 **탭 좌표에만** 건다 — campaign: 좌표는 그 공고 귀속이 자명해
    //   재사용 탭의 과거 블록 문제가 없고, 잘라내면 공고 경유 확정이 과소집계된다.
    const { rows } = await db.query(`
      SELECT rc.id,
             COUNT(DISTINCT ${ORDER_PURCHASE_KEY_SQL}) FILTER (
               WHERE os.sheet_id = 'campaign:' || rc.id
                  OR os.submitted_at >= COALESCE((rc.start_date::text || 'T00:00:00+09:00')::timestamptz, rc.created_at)
             )::int AS orders,
             COUNT(DISTINCT ${ORDER_PURCHASE_KEY_SQL})::int AS orders_all,
             COUNT(DISTINCT ${ORDER_PURCHASE_KEY_SQL}) FILTER (
               WHERE (os.sheet_id = 'campaign:' || rc.id
                  OR os.submitted_at >= COALESCE((rc.start_date::text || 'T00:00:00+09:00')::timestamptz, rc.created_at))
                 AND (os.submitted_at < $2 OR os.submitted_at IS NULL)
             )::int AS orders_before,
             COUNT(DISTINCT ${ORDER_PURCHASE_KEY_SQL}) FILTER (
               WHERE (os.sheet_id = 'campaign:' || rc.id
                  OR os.submitted_at >= COALESCE((rc.start_date::text || 'T00:00:00+09:00')::timestamptz, rc.created_at))
                 AND os.submitted_at >= $2
             )::int AS orders_today,
             COUNT(DISTINCT ${ORDER_PURCHASE_KEY_SQL}) FILTER (
               WHERE (os.sheet_id = 'campaign:' || rc.id
                  OR os.submitted_at >= COALESCE((rc.start_date::text || 'T00:00:00+09:00')::timestamptz, rc.created_at))
                 AND os.submitted_at >= $3 AND os.submitted_at < $2
             )::int AS orders_since_carry,
             COUNT(DISTINCT ${ORDER_PURCHASE_KEY_SQL}) FILTER (
               WHERE (os.sheet_id = 'campaign:' || rc.id
                  OR os.submitted_at >= COALESCE((rc.start_date::text || 'T00:00:00+09:00')::timestamptz, rc.created_at))
                 AND os.submitted_at >= $4 AND os.submitted_at < $2
             )::int AS orders_since_hold,
             shared.n::int AS live_campaigns
        FROM recruit_campaigns rc
        JOIN LATERAL (
          SELECT COUNT(*) AS n FROM recruit_campaigns rc2
           WHERE rc2.participation_mode AND rc2.status = 'active' AND rc2.archived_at IS NULL
             AND rc2.linked_sheet_id = rc.linked_sheet_id
             AND (rc2.linked_tab_name = rc.linked_tab_name
                  OR (NULLIF(rc.linked_tab_gid,'') IS NOT NULL
                      AND NULLIF(rc2.linked_tab_gid,'') = NULLIF(rc.linked_tab_gid,'')))
        ) shared ON TRUE
        LEFT JOIN order_submissions os
          ON ${ORDER_COUNTED_SQL}
         AND (
              (os.sheet_id = 'campaign:' || rc.id AND os.tab_name = 'campaign:' || rc.id)
           OR (os.sheet_id = rc.linked_sheet_id
               AND (os.tab_name = rc.linked_tab_name
                    OR (NULLIF(rc.linked_tab_gid,'') IS NOT NULL
                        AND NULLIF(os.tab_gid,'') = NULLIF(rc.linked_tab_gid,''))))
         )
       WHERE rc.id = ANY($1) AND rc.participation_mode
         AND NULLIF(rc.linked_sheet_id,'') IS NOT NULL AND NULLIF(rc.linked_tab_name,'') IS NOT NULL
       GROUP BY rc.id, shared.n`, [ids, dayStart, carryFrom, holdFrom]);
    if (sp) { try { await db.query('RELEASE SAVEPOINT ctq_orders'); } catch (_) {} }
    const m = new Map();
    for (const r of rows) {
      if (!r || r.id == null) continue;   // 범용 스텁 폴백 행 방어(id 없는 행은 재료가 아니다)
      m.set(r.id, { ok: true, orders: Number(r.orders) || 0, ordersAll: Number(r.orders_all) || 0,
                    ordersBefore: Number(r.orders_before) || 0, ordersToday: Number(r.orders_today) || 0,
                    ordersSinceCarry: Number(r.orders_since_carry) || 0, ordersSinceHold: Number(r.orders_since_hold) || 0,
                    sharedTab: Number(r.live_campaigns) > 1 });
    }
    for (const id of ids) if (!m.has(id)) m.set(id, { ok: true, noTab: true });
    if (!inClient) {
      if (_ctqCache.size > CTQ_CACHE_MAX) _ctqCache = new Map();
      for (const [id, val] of m) _ctqCache.set(id, { at: now.getTime(), win: winKey, val });
    }
    return m;
  } catch (e) {
    if (sp) { try { await db.query('ROLLBACK TO SAVEPOINT ctq_orders'); } catch (_) {} }
    return null;   // 모른다 = 미부착 = 게이트·표시 전부 종전 동작(모른다고 정원을 좁히지 않는다)
  }
}
function __resetTableQuotaCacheForTest() { _ctqCache = new Map(); }

/**
 * 이월 기준선(app_settings.campaign_carry_start, 066) — 프로세스 캐시.
 * ★ 조회 실패·미설정은 **null = 이월 미적용**(종전 동작). 알 수 없을 때 이월을 켜면
 *   기준을 모르는 채로 한도를 늘리게 되므로, 모르면 안 늘리는 쪽이 안전하다.
 */
let _blCache = { at: 0, carry: null, hold: null };
const CARRY_CACHE_MS = 5 * 60 * 1000;
/** 기준선 2종(이월 066 · 보류 잔량 098)을 **한 쿼리**로 읽는다 — 따로 읽으면 fetchCampaignCounts 의
 *  쿼리 순서가 밀려 "카운트 쿼리는 두 번째"라는 기존 회귀가드 계약(066)이 깨진다. */
async function _baselines(pool) {
  if (!pool || typeof pool.query !== 'function') return { carry: null, hold: null };
  if (Date.now() - _blCache.at < CARRY_CACHE_MS) return _blCache;
  const next = { at: Date.now(), carry: null, hold: null };
  try {
    const { rows } = await pool.query(
      `SELECT key, value FROM app_settings WHERE key IN ('campaign_carry_start', 'campaign_carry_hold_start')`);
    for (const r of rows) {
      const v = /^(\d{4}-\d{2}-\d{2})/.exec(String(r.value || ''));
      if (!v) continue;
      if (r.key === 'campaign_carry_start') next.carry = v[1];
      else if (r.key === 'campaign_carry_hold_start') next.hold = v[1];
    }
  } catch (_) { /* 실패 = 둘 다 null(이월 미적용·잔량 계산 불가 — 모르면 안 늘리고 안 지어낸다) */ }
  _blCache = next;
  return _blCache;
}
async function _carryStartDate(pool) {
  if (!CARRY_ENABLED) return null;
  return (await _baselines(pool)).carry;
}
async function _holdStartDate(pool) {
  if (!CARRY_HOLD_ENABLED) return null;
  return (await _baselines(pool)).hold;
}
function __resetCarryCacheForTest() { _blCache = { at: 0, carry: null, hold: null }; }
function __resetHoldCacheForTest() { _blCache = { at: 0, carry: null, hold: null }; }

// ═══════════════════════════════════════════════════════════
// 상품옵션(campaign_options) — 옵션별 자리 계산 (061, PRD v1.1 §07)
//   ★ 동시성: apply/change-option/confirm 은 모두 recruit_campaigns 행 FOR UPDATE 안에서
//     옵션 카운트를 재집계하므로(캠페인 단위 직렬화), 옵션별 계산은 write-skew 없이 정확하다.
//   유효 홀드 = status='applied' AND expires_at>now (시각 기준 — 스윕 미실행 무해, 캠페인 카운트와 동일 계약).
// ═══════════════════════════════════════════════════════════

// ── 상품(선택지)별 하루 몫 상한 · 공고 밖 주문 계수 (결정 210 · 사용자 확정 2026-10-08) ──
// ① 공고 전체 하루 몫은 "선택지마다 그날 받을 수 있는 수의 합"을 넘지 않는다 — 넘으면 일정·작업표가
//    22/22/6 처럼 실제(22/18/10)와 다르게 깔리고 카드가 "오늘 4자리"인데 고를 선택지가 없다(누쓰쓰 50건 실측).
// ② 공고를 거치지 않은 주문(작업보드 외부모집 수동제출 · 구매양식 바로 제출)도 그 줄의 상품/옵션 표기로
//    선택지에 귀속해 센다 — 빼면 선택지가 정원을 넘겨 6/5 가 된다(같은 실측). 공고 전체 수는 184 부터 이미 센다.
// 킬스위치(env): CAMPAIGN_OPTION_DAY_CAP=0 → ① 끔 · CAMPAIGN_OPTION_EXTERNAL_ORDERS=0 → ② 끔(즉시 종전).
const OPTION_DAY_CAP_ENABLED = process.env.CAMPAIGN_OPTION_DAY_CAP !== '0';
const OPTION_EXTERNAL_ENABLED = process.env.CAMPAIGN_OPTION_EXTERNAL_ORDERS !== '0';
// ★ 결정 252: 상품 1개 공고의 바로 구매는 표기와 무관하게 그 상품으로 센다. 끄면(=0) 종전(이름이 맞을 때만).
const OPTION_SINGLE_FALLBACK_ENABLED = process.env.CAMPAIGN_OPTION_SINGLE_FALLBACK !== '0';
// ★ 결정 212: 인트라넷 투입방식 '순차진행' 오더의 공고는 선택지를 순서대로 연다. 끄면(=0) 즉시 종전(전부 동시에 열림).
const SEQUENTIAL_OPTIONS_ENABLED = process.env.CAMPAIGN_SEQUENTIAL_OPTIONS !== '0';
// ★ 결정 228: 순차진행 = 날짜별 상품 일정표(상품마다 정원÷하루 건수 일 · 하루 한 상품). 끄면(=0) 결정 212(앞 상품이 차면 다음) 규칙.
const SEQUENTIAL_DAYS_ENABLED = process.env.CAMPAIGN_SEQUENTIAL_DAYS !== '0';

function _normOptLabel(s) { return String(s || '').replace(/\s+/g, '').toLowerCase(); }

/**
 * 공고 밖 주문 1건 → 선택지 opt_key (모르면 null). 순수 함수.
 * 단서 순서: 주문에 적힌 옵션 → 주문에 적힌 상품 → 작업표 줄의 옵션 칸 → 작업표 줄의 상품 칸.
 * ★ 주문 자체의 값(사람이 실제로 고른 것)이 줄에 미리 적힌 계획 표기보다 앞선다 — 줄 표기는 미리 깔아 둔
 *   계획이라, 다른 상품 줄에 들어간 주문을 그 줄 이름으로 세면 엉뚱한 상품이 찬다(결정 213 e2e 실측).
 * ★★ **하나로 딱 맞을 때만** 귀속한다(정확 일치 → 없으면 4글자 이상 포함 관계). 둘 이상이 맞거나 아무것도
 *   안 맞으면 그 단서는 버린다 — 잘못 귀속하면 멀쩡한 선택지가 마감된다(모르면 세지 않는다 = 종전).
 * ★ 마감(closed) 선택지도 후보에 넣는다 — 빼면 마감된 선택지의 주문이 이름이 비슷한 다른 선택지로 붙는다.
 * ★ 결정 275 ⑤-2 — 옵션 없이 상품 하나로 돌던 공고에 상품을 더하면, 원래 상품 줄에 그 시각(sole_until)이 적힌다.
 *   그 전에 들어온 주문(submittedAt)은 상품이 하나뿐이던 때 산 것이라 표기와 무관하게 그 상품이다(결정 252 규칙을 그 시각까지 잇는다).
 *   사람이 작업보드에서 고친 상품 칸(editedProduct)이 있으면 그것이 먼저다(결정 232).
 * @param options campaign_options 행 [{opt_key, product_name, sole_until?}]
 * @param order { selectedOptKey, optionText, selectedProduct, rowProduct, editedProduct?, submittedAt? }
 */
function matchOrderOption(options, order) {
  const all = (options || []).filter(o => o && typeof o.opt_key === 'string' && o.opt_key);
  if (!all.length || !order) return null;
  const sole = OPTION_SINGLE_FALLBACK_ENABLED ? _soleProductBefore(all, order.submittedAt) : null;
  if (sole && !_normOptLabel(order.editedProduct)) return sole;
  // ★ 결정 232: 사람이 작업보드에서 고친 「상품」 칸(편집 기록 — row_json 에는 안 남는다)이 맨 앞이다.
  //   빼면 담당자가 상품을 적어 줘도 상품별 숫자가 그대로다(간장 38건 실측). 캡처 판독 채우기도 같은 기록을 남긴다.
  for (const raw of [order.editedProduct, order.selectedOptKey, order.selectedProduct, order.optionText, order.rowProduct]) {
    const c = _normOptLabel(raw);
    if (!c) continue;
    const exact = all.filter(o => c === _normOptLabel(o.opt_key) || (o.product_name && c === _normOptLabel(o.product_name)));
    if (exact.length === 1) return exact[0].opt_key;
    if (exact.length > 1 || c.length < 4) continue;
    const part = all.filter(o => {
      const k = _normOptLabel(o.opt_key), p = _normOptLabel(o.product_name);
      return k.includes(c) || (p && (p.includes(c) || (p.length >= 4 && c.includes(p))));
    });
    if (part.length === 1) return part[0].opt_key;
  }
  // ★★ 결정 252 — 상품이 하나뿐인 공고(마감 상품 포함 전체 1개)는 이름 표기가 달라도·비어 있어도 그 상품이다.
  //   그 공고 범위의 바로 구매는 공고 전체 수에 이미 들어간다 → 상품 셈도 같아야 한다. 표기가 달라(「…1개, 200ml」 vs
  //   「쿠팡 … 쿠팡상품번호…」) 세지 못하면 상품이 실제보다 비어 보여 정원을 넘겨 받는다(블랑카우 크림 운영 실측: 200 중 15명 누락).
  //   ★ 결정 210 「대충 비슷하면 귀속 금지」의 예외가 아니다 — 잘못 마감시킬 다른 상품이 없다. 2개 이상이면 종전 그대로.
  if (OPTION_SINGLE_FALLBACK_ENABLED && all.length === 1) return all[0].opt_key;
  if (sole) return sole;   // 사람이 고친 상품 칸이 어느 상품과도 안 맞으면 — 그때 상품은 하나뿐이었다
  return null;
}

/** 주문 시각이 원래 상품 줄의 sole_until 보다 앞이면 그 줄(딱 하나일 때만) · 시각을 모르면 null(종전). */
function _soleProductBefore(all, submittedAt) {
  if (submittedAt == null || submittedAt === '') return null;
  const t = submittedAt instanceof Date ? submittedAt.getTime() : Date.parse(String(submittedAt));
  if (!Number.isFinite(t)) return null;
  const hit = all.filter(o => {
    if (o.sole_until == null || o.sole_until === '') return false;
    const u = o.sole_until instanceof Date ? o.sole_until.getTime() : Date.parse(String(o.sole_until));
    return Number.isFinite(u) && t < u;
  });
  return hit.length === 1 ? hit[0].opt_key : null;
}

/**
 * 공고 밖 주문(신청 기록 없는 주문)을 선택지별로 센다 → Map(campaignId → Map(optKey → {n, today})).
 * 범위·중복 규칙은 `_loadLinkedOrderCounts`(결정 031·184)와 같다: 공고 좌표 ∪ 연결 탭 좌표(시작일 이후),
 * 같은 구매(주문번호+연락처)는 한 번, 취소됐어도 살아 있는 작업표 줄이 가리키면 센다.
 * ★ 공유 탭(활성 공고 둘 이상)의 탭 좌표 주문은 어느 공고 것인지 몰라 세지 않는다(184 규율).
 * ★ 늦은 구매로 신청이 확정(submitted)된 주문은 신청 쪽에서 이미 센다 → 제외(이중계수 방지).
 * ★★ fail-soft null(= 종전: 세지 않음). 잠금 tx 안에서는 SAVEPOINT 로 격리(082 — 실패 쿼리가 tx 를 죽이지 않게).
 */
/* 바로 구매 범위(결정 240) — loadDirectOrderCounts·listDirectOrders 가 같은 FROM/WHERE 를 쓴다($1 = 공고 id 배열). */
const DIRECT_ORDER_SCOPE_SQL = `
        FROM recruit_campaigns rc
        JOIN order_submissions os
          ON ${ORDER_COUNTED_SQL}
         AND os.campaign_application_id IS NULL
         AND (
              (os.sheet_id = 'campaign:' || rc.id AND os.tab_name = 'campaign:' || rc.id)
           OR (os.sheet_id = rc.linked_sheet_id
               AND (os.tab_name = rc.linked_tab_name
                    OR (NULLIF(rc.linked_tab_gid,'') IS NOT NULL
                        AND NULLIF(os.tab_gid,'') = NULLIF(rc.linked_tab_gid,'')))
               AND os.submitted_at >= COALESCE((rc.start_date::text || 'T00:00:00+09:00')::timestamptz, rc.created_at))
         )
       WHERE rc.id = ANY($1) AND rc.participation_mode
         AND NOT EXISTS (SELECT 1 FROM campaign_applications la
                          WHERE la.late_order_id = os.id AND la.status = 'submitted')
         AND NOT (os.dedup_key LIKE 'num:%' AND EXISTS (
               SELECT 1 FROM order_submissions ao
                 JOIN campaign_applications ca2 ON ca2.id = ao.campaign_application_id
                WHERE ca2.campaign_id = rc.id AND ca2.status = 'submitted' AND ao.deleted_at IS NULL
                  AND ao.dedup_key = os.dedup_key
                  AND RIGHT(regexp_replace(COALESCE(ao.phone, ''), '[^0-9]', '', 'g'), 8)
                    = RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8)))
`;

/**
 * ★ 결정 240(Codex PR #1626) — 공고별 **바로 구매만**(공고 참여 연결 없음 · 지각 확정에 묶인 주문 아님 · 공고 참여 주문과 같은 구매의 수동 중복 아님) 수.
 *   관리자 화면 숫자·하한(quotaFloor.confirmedWithDirect)만 쓴다 — 참여 게이트의 `_loadLinkedOrderCounts` 는 건드리지 않는다(핫패스 무접촉).
 *   범위는 그 로더와 같다: campaign: 좌표 + 연결 작업표(공고 시작일 이후) · 구매 키 중복 제거 · 취소는 살아 있는 작업표 줄이 가리킬 때만.
 *   공유 작업표는 탭 좌표를 귀속하지 않는다(호출부가 sharedTab 이면 쓰지 않음). 실패는 null(모름).
 * @returns {Promise<Map<string,{n:number,today:number}>|null>}
 */
async function loadDirectOrderCounts(db, ids, now = new Date()) {
  if (TABLE_QUOTA_MODE === 'off' || !ids || !ids.length || !db || typeof db.query !== 'function') return null;
  const inClient = typeof db.release === 'function';
  let sp = false;
  if (inClient) { try { await db.query('SAVEPOINT direct_orders'); sp = true; } catch (_) { /* tx 밖 클라이언트 */ } }
  try {
    const dayStart = kstDayStartUtc(now).toISOString();
    const { rows } = await db.query(`
      SELECT rc.id,
             COUNT(DISTINCT ${ORDER_PURCHASE_KEY_SQL})::int AS n,
             COUNT(DISTINCT ${ORDER_PURCHASE_KEY_SQL}) FILTER (WHERE os.submitted_at >= $2)::int AS today
        ${DIRECT_ORDER_SCOPE_SQL}
       GROUP BY rc.id`, [ids, dayStart]);
    // 결정 242: 규칙 위반 표시가 붙은 바로 구매 수(공고 카드 배지) — 목록(listDirectOrders)과 **같은 대표 줄**(구매 키별 가장 이른 기록)과
    //   **이 공고 기준 판정**만 센다(Codex PR #1628: 중복 기록·작업표 재사용 공고에서 카드와 목록이 갈리지 않게).
    const { rows: fRows } = await db.query(`
      SELECT x.id, COUNT(*) FILTER (WHERE x.rf->>'campaignId' = x.id
                                     AND jsonb_array_length(COALESCE(x.rf->'flags', '[]'::jsonb)) > 0)::int AS flagged
        FROM (SELECT DISTINCT ON (rc.id, ${ORDER_PURCHASE_KEY_SQL}) rc.id, os.rule_flags AS rf
                ${DIRECT_ORDER_SCOPE_SQL}
               ORDER BY rc.id, ${ORDER_PURCHASE_KEY_SQL}, os.submitted_at) x
       GROUP BY x.id`, [ids]);
    if (sp) { try { await db.query('RELEASE SAVEPOINT direct_orders'); } catch (_) {} }
    const flaggedBy = new Map((fRows || []).map(r => [r.id, Number(r.flagged) || 0]));
    const m = new Map(ids.map(id => [id, { n: 0, today: 0, flagged: flaggedBy.get(id) || 0 }]));
    for (const r of rows || []) if (r && r.id != null) m.set(r.id, { n: Number(r.n) || 0, today: Number(r.today) || 0, flagged: flaggedBy.get(r.id) || 0 });
    return m;
  } catch (e) {
    if (sp) { try { await db.query('ROLLBACK TO SAVEPOINT direct_orders'); } catch (_) {} }
    return null;
  }
}

/**
 * ★ 결정 241 — 한 공고의 바로 구매 목록(참여 관리 화면 "바로 구매" 묶음). loadDirectOrderCounts 와 같은 범위·같은 구매 키(한 구매 = 한 줄).
 * 실패는 null. 연락처는 끝 4자리만 내린다.
 */
function _ruleLabel(code) {
  const { RULE_LABELS } = require('./directPurchaseRules.service');
  return RULE_LABELS[code] || (code ? String(code) : '');
}

async function listDirectOrders(db, campaignId, { limit = 500 } = {}) {
  if (TABLE_QUOTA_MODE === 'off' || !campaignId || !db || typeof db.query !== 'function') return null;
  try {
    const { rows } = await db.query(`
      SELECT * FROM (
        SELECT DISTINCT ON (${ORDER_PURCHASE_KEY_SQL})
               os.id, COALESCE(NULLIF(BTRIM(os.orderer), ''), NULLIF(BTRIM(os.recipient), ''), cp.reviewer_name) AS name,
               RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 4) AS phone4,
               RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8) AS phone8,
               os.submitted_at, os.source, os.rule_flags,
               -- 상품 = 담당자가 고친 상품 > 고른 상품 > 작업표 줄 상품(운영 바로 구매의 80% 는 주문 칸이 비어 작업표에만 있다)
               COALESCE(NULLIF(pe.value_text, ''), NULLIF(os.selected_product, ''), NULLIF(os.selected_opt_key, ''),
                        NULLIF(cp.option_text, ''), NULLIF(cp.row_json->>'상품', ''), NULLIF(cp.product_name, '')) AS product,
               cp.seq AS row_seq
        ${DIRECT_ORDER_SCOPE_SQL.replace('WHERE rc.id = ANY($1)', `LEFT JOIN LATERAL (
            SELECT cpo.reviewer_name, cpo.option_text, cpo.row_json, cpo.product_name, cpo.seq, cpo.sheet_id, cpo.tab_name
              FROM campaign_participants cpo
             WHERE cpo.order_submission_id = os.id AND cpo.deleted_at IS NULL AND cpo.active
               -- 이 공고의 연결 작업표 줄만 — 다른 작업표에 남은 같은 주문 링크의 이름·상품을 보이지 않게(Codex PR #1627)
               AND cpo.sheet_id = rc.linked_sheet_id
               AND (cpo.tab_name = rc.linked_tab_name
                    OR (NULLIF(rc.linked_tab_gid,'') IS NOT NULL AND NULLIF(cpo.tab_gid,'') = NULLIF(rc.linked_tab_gid,'')))
             ORDER BY cpo.seq LIMIT 1
          ) cp ON TRUE
          LEFT JOIN LATERAL (
            SELECT pe0.value_text FROM participant_edits pe0
             WHERE pe0.sheet_id = cp.sheet_id AND pe0.tab_name = cp.tab_name
               AND pe0.anchor_type = 'order' AND pe0.anchor_value = os.id::text
               AND pe0.field = 'col:상품' AND pe0.reverted_at IS NULL
             ORDER BY pe0.created_at DESC, pe0.id DESC LIMIT 1
          ) pe ON TRUE
       WHERE rc.id = ANY($1)`)}
        ORDER BY ${ORDER_PURCHASE_KEY_SQL}, os.submitted_at
      ) x ORDER BY x.submitted_at DESC NULLS LAST LIMIT $2`, [[campaignId], Math.max(1, Math.min(2000, Number(limit) || 500))]);
    return rows.map(r => ({
      orderId: String(r.id), name: String(r.name || ''), phone4: String(r.phone4 || ''),
      submittedAt: r.submitted_at, product: String(r.product || ''), rowSeq: r.row_seq == null ? null : Number(r.row_seq),
      // 담당자 손을 거친 주문(외부모집 수동제출 admin_external · 진단 수동추가 manual)은 수동, 나머지는 구매양식 링크(Codex PR #1627)
      source: (r.source === 'admin_external' || r.source === 'manual') ? 'manual' : 'link',
      phone8: String(r.phone8 || ''),   // ★ 서버 안에서만(인기 참여용 표시 계산) — 라우트가 응답 전에 지운다
      // 결정 242: 규칙 위반 표시(사람이 읽는 이름). null = 판정 전·판정 실패(모름) — 화면은 아무것도 그리지 않는다.
      //   이 공고 기준으로 판정한 것만(작업표 재사용 공고의 다른 공고 판정은 보이지 않게).
      ruleFlags: (r.rule_flags && r.rule_flags.campaignId === campaignId && Array.isArray(r.rule_flags.flags))
        ? r.rule_flags.flags.map(f => _ruleLabel(f && f.code)).filter(Boolean) : null,
    }));
  } catch (_) { return null; }
}

// ★ 결정 244 — 공고 참여 주문과 같은 구매(주문번호+연락처)를 담당자가 수동으로 또 넣은 바로 구매는 **항상** 빼고 센다.
//   공고 단위 집계(_loadLinkedOrderCounts)는 구매 키 DISTINCT 로 이미 한 번만 세는데, 상품 단위만 공고 참여(submitted) + 외부 주문을
//   더해 같은 구매를 두 번 셌다 → 상품이 실제보다 일찍 마감될 수 있었다(운영 실측 2026-10-14: 해당 상품 1개 · 보관 공고).
//   결정 239 에서 하한(quotaFloor)만 켰던 것을 참여 게이트·화면까지 넓힌다(단일 셈). opts.excludeApplicationDuplicates === false 로만 끈다(진단용).
//   opts.collectOrders(배열)를 주면 센 주문을 한 줄씩 담는다 {campaignId, orderId, key, submittedAt} — 결정 252 넘친 구매 표시가
//   "이 주문이 어느 상품 자리로 세어졌나"를 같은 셈에서 꺼내 쓴다(대표 줄만 · 같은 구매 중복·공고 참여 중복은 담기지 않는다).
/** 바로 구매를 상품에 세는가(결정 210 스위치 · 표 셈 모드) — 꺼져 있으면 _loadExternalOptionOrders 는 null(= 모름이 아니라 "세지 않음"). */
function externalOptionCountEnabled() { return OPTION_EXTERNAL_ENABLED && TABLE_QUOTA_MODE !== 'off'; }

async function _loadExternalOptionOrders(db, ids, now = new Date(), opts = null) {
  const excludeAppDup = !(opts && opts.excludeApplicationDuplicates === false);
  const collect = (opts && Array.isArray(opts.collectOrders)) ? opts.collectOrders : null;
  if (!OPTION_EXTERNAL_ENABLED || TABLE_QUOTA_MODE === 'off' || !ids || !ids.length || !db || typeof db.query !== 'function') return null;
  const inClient = typeof db.release === 'function';
  let sp = false;
  if (inClient) {
    try { await db.query('SAVEPOINT opt_ext_orders'); sp = true; } catch (_) { /* tx 밖 클라이언트 */ }
  }
  try {
    const dayStart = kstDayStartUtc(now).toISOString();
    const { rows: optRows } = await db.query(
      `SELECT campaign_id, opt_key, product_name, sole_until FROM campaign_options WHERE campaign_id = ANY($1)`, [ids]);
    const optsBy = new Map();
    for (const r of optRows || []) {
      if (!r || typeof r.opt_key !== 'string' || !r.opt_key || r.campaign_id == null) continue;
      if (!optsBy.has(r.campaign_id)) optsBy.set(r.campaign_id, []);
      optsBy.get(r.campaign_id).push(r);
    }
    const out = new Map();
    const withOpts = ids.filter(id => optsBy.has(id));
    if (withOpts.length) {
      const { rows } = await db.query(`
        SELECT DISTINCT ON (rc.id, ${ORDER_PURCHASE_KEY_SQL})
               rc.id AS campaign_id, os.id AS order_id, os.submitted_at, os.selected_opt_key, os.selected_product,
               cp.option_text, cp.row_json->>'상품' AS row_product, pe.value_text AS edited_product,
               (os.submitted_at >= $2) AS is_today
          FROM recruit_campaigns rc
          JOIN LATERAL (
            SELECT COUNT(*) AS n FROM recruit_campaigns rc2
             WHERE rc2.participation_mode AND rc2.status = 'active' AND rc2.archived_at IS NULL
               AND rc2.linked_sheet_id = rc.linked_sheet_id
               AND (rc2.linked_tab_name = rc.linked_tab_name
                    OR (NULLIF(rc.linked_tab_gid,'') IS NOT NULL
                        AND NULLIF(rc2.linked_tab_gid,'') = NULLIF(rc.linked_tab_gid,'')))
          ) shared ON TRUE
          JOIN order_submissions os
            ON ${ORDER_COUNTED_SQL}
           AND os.campaign_application_id IS NULL
           AND (
                (os.sheet_id = 'campaign:' || rc.id AND os.tab_name = 'campaign:' || rc.id)
             OR (shared.n <= 1
                 AND NULLIF(rc.linked_sheet_id,'') IS NOT NULL
                 AND os.sheet_id = rc.linked_sheet_id
                 AND (os.tab_name = rc.linked_tab_name
                      OR (NULLIF(rc.linked_tab_gid,'') IS NOT NULL
                          AND NULLIF(os.tab_gid,'') = NULLIF(rc.linked_tab_gid,'')))
                 AND os.submitted_at >= COALESCE((rc.start_date::text || 'T00:00:00+09:00')::timestamptz, rc.created_at))
           )
          LEFT JOIN LATERAL (
            SELECT cpo.option_text, cpo.row_json, cpo.sheet_id, cpo.tab_name FROM campaign_participants cpo
             WHERE cpo.order_submission_id = os.id AND cpo.deleted_at IS NULL AND cpo.active
             ORDER BY cpo.seq LIMIT 1
          ) cp ON TRUE
          LEFT JOIN LATERAL (
            SELECT pe0.value_text FROM participant_edits pe0
             WHERE pe0.sheet_id = cp.sheet_id AND pe0.tab_name = cp.tab_name
               AND pe0.anchor_type = 'order' AND pe0.anchor_value = os.id::text
               AND pe0.field = 'col:상품' AND pe0.reverted_at IS NULL
             ORDER BY pe0.created_at DESC, pe0.id DESC LIMIT 1
          ) pe ON TRUE
         WHERE rc.id = ANY($1) AND rc.participation_mode
           AND NOT EXISTS (SELECT 1 FROM campaign_applications la
                            WHERE la.late_order_id = os.id AND la.status = 'submitted')
           AND NOT ($3::boolean AND os.dedup_key LIKE 'num:%' AND EXISTS (
                 SELECT 1 FROM order_submissions ao
                   JOIN campaign_applications ca2 ON ca2.id = ao.campaign_application_id
                  WHERE ca2.campaign_id = rc.id AND ca2.status = 'submitted' AND ao.deleted_at IS NULL
                    -- 그 공고 참여가 실제로 상품에 세어질 때만 뺀다 — 상품 없이 확정된 참여(option_key NULL)는 상품 셈에 없으므로
                    -- 수동 줄의 상품 귀속이 유일한 상품 셈이다(Codex PR #1630)
                    AND ca2.option_key IS NOT NULL
                    AND ao.dedup_key = os.dedup_key
                    AND RIGHT(regexp_replace(COALESCE(ao.phone, ''), '[^0-9]', '', 'g'), 8)
                      = RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8)))
         ORDER BY rc.id, ${ORDER_PURCHASE_KEY_SQL}, os.submitted_at`, [withOpts, dayStart, excludeAppDup]);
      for (const r of rows || []) {
        if (!r || !optsBy.has(r.campaign_id)) continue;
        const key = matchOrderOption(optsBy.get(r.campaign_id), {
          selectedOptKey: r.selected_opt_key, optionText: r.option_text,
          selectedProduct: r.selected_product, rowProduct: r.row_product, editedProduct: r.edited_product, submittedAt: r.submitted_at,
        });
        if (!key) continue;
        if (collect) collect.push({ campaignId: r.campaign_id, orderId: String(r.order_id), key, submittedAt: r.submitted_at });
        if (!out.has(r.campaign_id)) out.set(r.campaign_id, new Map());
        const m = out.get(r.campaign_id);
        const cur = m.get(key) || { n: 0, today: 0 };
        cur.n += 1;
        if (r.is_today === true || r.is_today === 't') cur.today += 1;
        m.set(key, cur);
      }
    }
    if (sp) { try { await db.query('RELEASE SAVEPOINT opt_ext_orders'); } catch (_) {} }
    return out;
  } catch (_) {
    if (sp) { try { await db.query('ROLLBACK TO SAVEPOINT opt_ext_orders'); } catch (_) {} }
    return null;
  }
}

/**
 * 여러 공고의 선택지별 카운트 일괄 집계 → Map(campaignId → Map(optKey → cnt)).
 * cnt = { activeHolds, todayActiveHolds, submitted, todaySubmitted [, externalOrders, todayExternalOrders] }
 * ★★ 선택지 카운트의 **단일 출처** — 참여 게이트(fetchOptionCounts)·공개 목록·공고 하루 몫 상한이 모두 이것을 쓴다.
 */
async function fetchOptionCountsBatch(db, campaignIds, now = new Date(), opts = null) {
  const out = new Map();
  const ids = (campaignIds || []).filter(Boolean);
  if (!ids.length) return out;
  const dayStart = kstDayStartUtc(now).toISOString();
  const { rows } = await db.query(
    `SELECT campaign_id, option_key,
            COUNT(*) FILTER (WHERE status='applied'   AND expires_at > NOW())                      AS active_holds,
            COUNT(*) FILTER (WHERE status='applied'   AND expires_at > NOW() AND applied_at >= $2)  AS today_active_holds,
            COUNT(*) FILTER (WHERE status='submitted')                                              AS submitted,
            COUNT(*) FILTER (WHERE status='submitted' AND submitted_at >= $2)                       AS today_submitted
       FROM campaign_applications
      WHERE campaign_id = ANY($1) AND option_key IS NOT NULL
      GROUP BY campaign_id, option_key`,
    [ids, dayStart]
  );
  for (const r of rows || []) {
    if (!r || r.option_key == null) continue;
    const cid = r.campaign_id != null ? r.campaign_id : (ids.length === 1 ? ids[0] : null);
    if (cid == null) continue;
    if (!out.has(cid)) out.set(cid, new Map());
    out.get(cid).set(r.option_key, {
      activeHolds: Number(r.active_holds) || 0,
      todayActiveHolds: Number(r.today_active_holds) || 0,
      submitted: Number(r.submitted) || 0,
      todaySubmitted: Number(r.today_submitted) || 0,
    });
  }
  const ext = await _loadExternalOptionOrders(db, ids, now, opts);
  if (ext) {
    for (const [cid, m] of ext) {
      if (!out.has(cid)) out.set(cid, new Map());
      const om = out.get(cid);
      for (const [key, v] of m) {
        const cur = om.get(key) || { activeHolds: 0, todayActiveHolds: 0, submitted: 0, todaySubmitted: 0 };
        om.set(key, { ...cur, externalOrders: v.n, todayExternalOrders: v.today });
      }
    }
  }
  /* ★ 결정 321 3단계: Q&A 공고는 선택지마다 오늘 자리 수를 싣는다(Map 에 붙는 속성 — 선택지 목록 뷰가 하루 몫으로 쓴다).
     조회 실패 = 미부착 = 종전 하루 몫. */
  const qnaMap = await require('./qnaSlots.service').loadTodayByCampaign(db, ids, now);
  if (qnaMap) {
    for (const cid of ids) {
      const q = qnaMap.get(String(cid));
      if (!q) continue;
      if (!out.has(cid)) out.set(cid, new Map());
      out.get(cid).qnaToday = q.byOpt;
    }
  }
  return out;
}

/**
 * 한 캠페인의 옵션별 카운트 → Map optKey → cnt (fetchOptionCountsBatch 의 공고 1개 판).
 */
async function fetchOptionCounts(db, campaignId, now = new Date(), opts = null) {
  if (!campaignId) return new Map();
  return (await fetchOptionCountsBatch(db, [campaignId], now, opts)).get(campaignId) || new Map();
}

/**
 * 공고 하루 몫 상한 재료 일괄 로드 → Map(campaignId → [{key, recruitTotal, dailyLimit, usedBefore, todayUsed}]).
 * 살아 있는(마감 아닌) 선택지만 싣는다 — 선택지가 없거나 전부 마감이면 싣지 않는다(liveOptions 규율: 옵션 없는 공고).
 * ★★ fail-soft null = 상한 미적용(종전). 잠금 tx 안이면 SAVEPOINT 격리.
 */
async function _loadOptionDayCaps(db, ids, now = new Date()) {
  // ★ 결정 228(레드팀 P2-7): 상품별 하루 몫 상한 스위치를 꺼도 **순차진행 일정표 공고**는 재료를 싣는다(아래에서 그 공고만 남긴다) —
  //   안 실으면 상품 선택만 일정표를 따르고 공고 정원·앞날 예상·작업표는 옛 경로를 타 숫자가 갈린다.
  if (!ids || !ids.length || !db || typeof db.query !== 'function') return null;
  const inClient = typeof db.release === 'function';
  let sp = false;
  if (inClient) {
    try { await db.query('SAVEPOINT opt_day_caps'); sp = true; } catch (_) { /* tx 밖 클라이언트 */ }
  }
  try {
    const { rows: optRows } = await db.query(
      `SELECT campaign_id, opt_key, recruit_total, daily_limit, status
         FROM campaign_options WHERE campaign_id = ANY($1) ORDER BY campaign_id, sort_order, id`, [ids]);
    const live = new Map();
    for (const r of optRows || []) {
      if (!r || typeof r.opt_key !== 'string' || !r.opt_key || r.campaign_id == null) continue;
      if (String(r.status || 'active') === 'closed') continue;
      if (!live.has(r.campaign_id)) live.set(r.campaign_id, []);
      live.get(r.campaign_id).push(r);
    }
    const out = new Map();
    if (live.size) {
      const counts = await fetchOptionCountsBatch(db, [...live.keys()], now);
      /* ★ 결정 212: 순차진행 공고는 선택지 일건수를 쓰지 않는다(하루 몫 = 공고 일건수를 앞 선택지부터 채움)
         → optionCapsFromViews 가 그 선택지의 하루 몫을 "남은 정원 전부"로 둔다(상한은 Σ 남은 정원 — 유한 유지). */
      const seqIds = await fetchSequentialCampaignIds(db, [...live.keys()]);
      for (const [cid, opts] of live) {
        if (!OPTION_DAY_CAP_ENABLED && !(seqIds.plans && seqIds.plans.get(String(cid)))) continue;   // 꺼져 있으면 일정표 공고만
        const cm = counts.get(cid) || new Map();
        out.set(cid, optionCapsFromViews(computeOptionViews(opts, cm, null, { sequential: sequentialFor(seqIds, cid), today: kstTodayStr(now) })));
      }
    }
    if (sp) { try { await db.query('RELEASE SAVEPOINT opt_day_caps'); } catch (_) {} }
    return out;
  } catch (_) {
    if (sp) { try { await db.query('ROLLBACK TO SAVEPOINT opt_day_caps'); } catch (_) {} }
    return null;
  }
}

/**
 * 목록 뷰 → 하루 몫 상한 재료. 순수 함수.
 * ★ 결정 212(Codex P1): 순차진행 선택지는 일건수를 쓰지 않지만 **정원 상한은 유지**한다 —
 *   일건수 자리에 정원을 넣어 그날 몫 = 남은 정원 전부(Σ 남은 정원). 0 으로 두면 optionDayCapacity 가
 *   null(상한 없음)이 되어, 관리자가 선택지를 닫아 정원 합이 공고 총원보다 작아졌을 때 고를 선택지가 없는데
 *   공고가 열리고 앞날 예상·작업표 날짜가 생긴다.
 */
function optionCapsFromViews(views) {
  /* ★★ 결정 228: 일정표 공고 = 오늘 상품 하나만 상한 재료가 되고, 공고 하루 몫은 그 상품의 그날 몫(`sequentialDayRoom`).
       오늘 상품이 없으면(쉬는 날·일정 밖) 0. 앞날 예상이 같은 일정표를 쓰도록 일정표·상품 사용량을 함께 싣는다. */
  if (views && views.sequentialSchedule) {
    const live = (views || []).filter(v => v && v.status !== 'closed');
    const cur = live.find(v => v.sequenceCurrent);
    const caps = cur ? [{ key: cur.optKey, recruitTotal: cur.recruitTotal, dailyLimit: cur.dailyLimit,
      usedBefore: Math.max(0, cur.used - cur.todayUsed), todayUsed: cur.todayUsed }] : [];
    caps.sequentialDayRoom = cur ? _optionDayRoom(caps[0]) : 0;
    // ★ 레드팀 P2-4: 오늘 들어온 **다른 상품** 주문(지각 제출·수기·외부)은 오늘 상품 자리를 깎지 않는다 — 공고 오늘 정원에 그만큼 얹는다
    caps.sequentialOthersToday = live.filter(v => v !== cur).reduce((a, v) => a + Math.max(0, Number(v.todayUsed) || 0), 0);
    caps.sequentialSchedule = views.sequentialSchedule;
    caps.sequentialUsed = Object.fromEntries(live.map(v => [v.optKey, { used: v.used, todayUsed: v.todayUsed, recruitTotal: v.recruitTotal }]));
    return caps;
  }
  return (views || []).filter(v => v && v.status !== 'closed').map(v => ({
    key: v.optKey, recruitTotal: v.recruitTotal,
    dailyLimit: v.sequential ? v.recruitTotal : v.dailyLimit,
    usedBefore: Math.max(0, v.used - v.todayUsed), todayUsed: v.todayUsed,
  }));
}

/**
 * 옵션 변경 판정용 카운트 — 신청자 자신의 유효 홀드를 **원래 선택지에서 뺀** 사본. 순수 함수.
 * ★ 결정 212(Codex P1): 내 홀드가 앞 선택지의 마지막 자리를 채운 상태로 순서를 판정하면 뒤 선택지가 열린 것처럼
 *   보여 변경이 허용되고, 변경 뒤에는 앞 선택지가 다시 비어 순서가 깨진다.
 */
function withoutOwnHold(countsMap, optionKey, appliedToday) {
  const out = new Map(countsMap instanceof Map ? countsMap : []);
  if (!optionKey || !out.has(optionKey)) return out;
  const c = { ...out.get(optionKey) };
  c.activeHolds = Math.max(0, (Number(c.activeHolds) || 0) - 1);
  if (appliedToday) c.todayActiveHolds = Math.max(0, (Number(c.todayActiveHolds) || 0) - 1);
  out.set(optionKey, c);
  return out;
}

/**
 * ★★ 결정 227 — 공고 총원과 **상품별 남은 자리 합**이 어긋났는지(관리자 경고 재료). 순수 함수.
 *
 * 왜 필요한가(2026-10-12 위드프렌즈 50건): 수정 배포 전 1번 상품이 정원 5를 넘겨 6명 팔렸고, 그 1명이 공고 총원 50을
 * 먼저 차지해 마지막 날 HD2200 이 10명이 아니라 9명에서 닫혔다. 작업표·하루 몫 상한은 상품별로 10을 말하고 공고는 9에서
 * 멈춰, 담당자는 이유를 모른 채 총원을 손으로 늘렸다.
 * - gap > 0 : 상품별로는 자리가 더 남았는데 총원이 먼저 찬다(어느 상품이 정원을 넘겼거나 총원이 상품 정원 합보다 작다).
 * - gap < 0 : 총원까지 자리가 남았는데 상품별로 받을 수 있는 자리가 모자란다(선택지를 닫았거나 정원 합이 총원보다 작다).
 * ★ 모르면 말하지 않는다(null) — 총량 사용량을 모름(known=false)·총원 0·정원 무제한 선택지가 섞임·선택지 없음.
 * ★ 판정 재료는 단일 출처 그대로: 총량 = `totalQuotaUsage`, 선택지 사용량·남은 자리 = `computeOptionViews`(공고 밖 주문 포함 — 210).
 * @param {object} usage   totalQuotaUsage 결과
 * @param {Array}  views   computeOptionViews 결과
 * @returns {null|{cap:number, used:number, totalRemaining:number, optionRemaining:number, gap:number,
 *                 over:Array<{optKey:string, used:number, recruitTotal:number, overBy:number}>}}
 */
function optionTotalBalance(usage, views) {
  if (!usage || usage.known === false) return null;
  const cap = Number(usage.cap) || 0;
  const list = (Array.isArray(views) ? views : []).filter(Boolean);
  if (!(cap > 0) || !list.length) return null;
  const live = list.filter(v => v.status !== 'closed');
  if (live.some(v => !(Number(v.recruitTotal) > 0))) return null;
  const used = Math.max(0, Number(usage.used) || 0);
  const totalRemaining = Math.max(0, cap - used);
  const optionRemaining = live.reduce((a, v) => a + Math.max(0, (Number(v.recruitTotal) || 0) - (Number(v.used) || 0)), 0);
  const over = list
    .filter(v => Number(v.recruitTotal) > 0 && (Number(v.used) || 0) > Number(v.recruitTotal))
    .map(v => ({ optKey: v.optKey, used: Number(v.used) || 0, recruitTotal: Number(v.recruitTotal),
      overBy: (Number(v.used) || 0) - Number(v.recruitTotal) }));
  const gap = optionRemaining - totalRemaining;
  if (gap === 0 && !over.length) return null;
  return { cap, used, totalRemaining, optionRemaining, gap, over };
}

/** 선택지 하나가 그날 받을 수 있는 수 = min(일건수, 남은 정원). 정원 무제한이면 일건수. */
/** 결정 229 끄는 스위치 — 0 이면 품절 멈춤을 무시한다(= 전부 열림 · fail-open). 신고·알림 쪽(campaignOptionPause)과 같은 환경변수. */
const OPTION_PAUSE_ENABLED = process.env.CAMPAIGN_OPTION_PAUSE !== '0';

function _optionDayRoom(o) {
  const dl = Number(o.dailyLimit) || 0;
  const rt = Number(o.recruitTotal) || 0;
  return rt > 0 ? Math.min(dl, Math.max(0, rt - (Number(o.usedBefore) || 0))) : dl;
}

/**
 * 공고 하루 몫 상한 = 선택지마다 그날 받을 수 있는 수의 합. 순수 함수.
 * null = 상한 없음(재료 없음 · 선택지 없음 · 하루 제한 없는 선택지가 하나라도 있음 — 모르면 자르지 않는다).
 */
/** 결정 228 일정표 공고의 오늘 몫(없으면 null = 일정표 공고 아님). */
function _seqDayRoom(caps) {
  return (caps && Number.isFinite(caps.sequentialDayRoom)) ? Math.max(0, caps.sequentialDayRoom) : null;
}

function optionDayCapacity(caps) {
  if (_seqDayRoom(caps) !== null) return _seqDayRoom(caps);   // ★ 결정 228
  if (!OPTION_DAY_CAP_ENABLED || !Array.isArray(caps) || !caps.length) return null;
  let sum = 0;
  for (const o of caps) {
    if (!o || !(Number(o.dailyLimit) > 0)) return null;
    sum += _optionDayRoom(o);
  }
  return sum;
}

/**
 * 옵션 1개의 표시/판정 뷰 (순수 함수 — DB 없이 테스트 가능).
 * @param opt   campaign_options 행 { opt_key, pay_amount, recruit_total, daily_limit, status }
 * @param cnt   fetchOptionCounts 의 해당 옵션 값(없으면 0으로 처리)
 * @param campState computeCampaignState 결과(캠페인 게이트 반영 — 옵션이 열려도 캠페인이 닫히면 못 뽑음)
 * @returns { optKey, payAmount, recruitTotal, dailyLimit,
 *            used, remaining(null=무제한), todayUsed, todayRemaining(null=제한없음),
 *            status: 'open'|'soldout'|'today_done'|'closed'|'paused'(결정 229 품절 일시 멈춤), selectable, paused? }
 */
function computeOptionView(opt, cnt, campState, viewOpts = null) {
  const c = cnt || { activeHolds: 0, todayActiveHolds: 0, submitted: 0, todaySubmitted: 0 };
  const recruitTotal = Math.max(0, Number(opt.recruit_total) || 0);
  // ★ 결정 212: 순차진행이면 선택지 일건수를 쓰지 않는다(computeOptionViews 만 이 값을 넘긴다).
  const dailyLimit = (viewOpts && viewOpts.ignoreDailyLimit) ? 0 : Math.max(0, Number(opt.daily_limit) || 0);
  // ★ 결정 210: 공고 밖 주문(외부모집 수동제출·바로 제출)도 그 선택지 자리를 쓴 것이다.
  const used = (Number(c.submitted) || 0) + (Number(c.activeHolds) || 0) + (Number(c.externalOrders) || 0);
  const todayUsed = (Number(c.todaySubmitted) || 0) + (Number(c.todayActiveHolds) || 0) + (Number(c.todayExternalOrders) || 0);
  const remaining = recruitTotal > 0 ? Math.max(0, recruitTotal - used) : null;       // null=무제한
  // ★★ 오늘 남은 자리는 **남은 정원보다 클 수 없다** (사용자 확정 2026-10-02 — 정원 5·일건수 3 이면
  //   첫날 3 → 둘째 날은 잔량 2). 참여 차단은 원래 정원 소진(soldout)이 먼저 막았지만, 화면은
  //   "2자리 남음 · 오늘 3자리"로 실제보다 많이 말했다. 정원 무제한(null)이면 일건수 그대로.
  const qnaSlots = (viewOpts && Number.isFinite(viewOpts.qnaTodaySlots)) ? Math.max(0, viewOpts.qnaTodaySlots) : null;   // ★ 321
  const todayByDaily = qnaSlots !== null ? Math.max(0, qnaSlots - todayUsed)
    : (dailyLimit > 0 ? Math.max(0, dailyLimit - todayUsed) : null);  // null=옵션 일일제한 없음
  const todayRemaining = (todayByDaily !== null && remaining !== null) ? Math.min(todayByDaily, remaining) : todayByDaily;

  let status;
  if (String(opt.status || 'active') === 'closed') status = 'closed';          // 수동 마감
  else if (remaining !== null && remaining <= 0) status = 'soldout';           // 정원 소진
  else if (todayRemaining !== null && todayRemaining <= 0) status = 'today_done'; // 오늘 소진(내일 재개)
  else status = 'open';
  /* ★★ 결정 229: 품절 일시 멈춤 — 상태(status)와 따로 둔 칸(paused_at). 마감·정원 소진이 아니면 '멈춤'이 이긴다(고를 수 없음).
       ★ 'closed' 로 접지 않는다 — liveOptions(상품을 고르는 공고인가)는 멈춘 상품도 살아 있는 것으로 봐야 한다
         (전부 멈췄을 때 상품 없이 참여되는 구멍). 조회에 칸이 없으면(하루 몫 재료 등) 종전 그대로 = 인원·예상 무접촉. */
  const paused = OPTION_PAUSE_ENABLED && !!opt.paused_at && status !== 'closed';
  if (paused && (status === 'open' || status === 'today_done')) status = 'paused';

  // 실제 선택 가능 = 옵션 open AND 캠페인 상태가 신청 가능(open) — 캠페인이 닫히면 옵션도 못 뽑음
  const campOpen = !campState || campState.state === 'open';
  return {
    optKey: opt.opt_key,
    // 참여 후 작업가이드에서 선택한 상품의 링크를 열 수 있도록 옵션 URL도 보존한다.
    optionUrl: String(opt.option_url || ''),
    // ★ 134 복합 작업: 이 선택 단위가 속한 상품명과 종류('option'|'product').
    //   목록 SELECT 에 컬럼이 없으면(구버전 조회) 종전 값으로 접는다 — 추측 승격 금지.
    productName: String(opt.product_name || ''),
    unitKind: String(opt.unit_kind || '') === 'product' ? 'product' : 'option',
    // ★ 선택지별 유입가이드. 공개 뷰(_publicOptionView)는 이 두 필드를 싣지 않는다 —
    //   가이드 공개는 홀드 게이트(work-detail) 뒤에서만.
    inflowGuideHtml: String(opt.inflow_guide_html || ''),
    inflowGuideImages: Array.isArray(opt.inflow_guide_images) ? opt.inflow_guide_images : [],
    // ★ 결정 333 — 이 선택지의 유입방식('guide'|'link'|'' = 공고 전체 값을 따름). SELECT 에 칸이 없으면 '' = 종전 동작.
    inflowType: unitInflowType(opt.inflow_type),
    payAmount: Math.max(0, Number(opt.pay_amount) || 0),
    // ★ 결정 214: 선택지별 사진(빈 값 = 공고 대표 사진). SELECT 에 칸이 없으면 '' — 종전 동작.
    thumbnailUrl: String(opt.thumbnail_url || ''),
    recruitTotal, dailyLimit: qnaSlots !== null ? qnaSlots : dailyLimit,
    used, remaining, todayUsed, todayRemaining,
    externalUsed: Math.max(0, Number(c.externalOrders) || 0),   // 그중 공고 밖 주문 수(관리자 표시용)
    status,
    selectable: status === 'open' && campOpen,
    ...(paused ? { paused: true } : {}),
  };
}

/**
 * ★★ 결정 212 — 선택지 목록 뷰의 **단일 출처**(참여·옵션 변경·공개 목록·상세·관리자·하루 몫 상한이 모두 이것을 쓴다).
 *
 * 순차진행(`sequential`)이면 살아있는 선택지를 **저장 순서(sort_order)대로** 하나씩 연다:
 *   - 맨 앞에서부터 처음으로 자리가 남은 선택지 = 지금 모집 중(`sequenceCurrent`)
 *   - 그 뒤의 선택지 = `waiting`(고를 수 없음). 이미 정원이 찬(soldout) 뒤 선택지는 그대로 soldout.
 *   - 선택지 일건수는 쓰지 않는다 — 하루 몫은 공고 일건수를 앞 선택지부터 채운다(사용자 확정 2026-10-08 권장안 가).
 * ★ 순서를 걸 수 없는 공고는 종전 그대로(전부 동시에 열림):
 *   살아있는 선택지 2개 미만 · 정원 무제한(0) 선택지가 하나라도 있음(앞이 무제한이면 뒤가 영원히 안 열린다).
 * ★ 앞 선택지 홀드가 만료돼 자리가 다시 나면 그 선택지가 다시 "지금 모집 중"이 되고 뒤는 새 신청자에게 다시 잠긴다.
 *   이미 뒤 선택지에 참여한 사람은 영향 없다(이 판정은 새로 고를 때만 쓰인다).
 * @param rows      campaign_options 행 배열 — **closed 를 맨 뒤로, 나머지는 sort_order 순**으로 정렬돼 있어야 한다
 * @param countsMap Map optKey → cnt (fetchOptionCounts)
 * @param campState computeCampaignState 결과 또는 null
 * @param o.sequential 연결 작업오더 투입방식이 순차진행인가(fetchSequentialCampaignIds)
 */
function computeOptionViews(rows, countsMap, campState, { sequential = false, today = null } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const cm = countsMap instanceof Map ? countsMap : new Map();
  const live = liveOptions(list);
  /* ★ 결정 214 E2E 실측: 관리자가 선택지를 닫아 **살아있는 선택지가 1개만** 남아도 순차진행 공고다 —
     종전(살아있는 2개 이상 조건)은 이때 순차 표시를 통째로 꺼, 리뷰어 제목이 저장 제목(이미 닫힌 상품)으로 돌아가고
     참여자 화면 제목이 비었다. 잠글 뒤 선택지는 없지만 "지금 모집 중" 표시와 일건수 미사용은 그대로 유지한다.
     (선택지 행이 1개뿐인 공고 = 처음부터 단일 상품 = 종전 그대로.) */
  const seq = !!sequential && SEQUENTIAL_OPTIONS_ENABLED && live.length >= 1
    /* ★ 결정 228: 일정표가 오면 살아 있는 상품이 하나뿐이어도(앞 상품을 마감했거나 마감 행이 빠진 목록) 일정표를 따른다 —
         종전 조건(행 2개 이상)이면 하루 몫 재료(마감 행 제외 목록)에서 일정표가 꺼져 공고 정원이 공고 하루 인원으로 돌아간다. */
    && ((sequential && typeof sequential === 'object' && SEQUENTIAL_DAYS_ENABLED)
      || (list.length >= 2 && live.every(r => Math.max(0, Number(r.recruit_total) || 0) > 0)));
  // ★ 결정 321: Q&A 공고는 선택지 하루 몫 = 그 상품의 오늘 자리 수(없으면 0 — 오늘 자리가 없는 상품은 고를 수 없다)
  const qnaToday = cm.qnaToday instanceof Map ? cm.qnaToday : null;
  const views = list.map(r => computeOptionView(r, cm.get(r.opt_key), campState,
    qnaToday ? { qnaTodaySlots: qnaToday.get(r.opt_key) || 0 } : (seq ? { ignoreDailyLimit: true } : null)));
  if (qnaToday) return views;   // Q&A 는 순차진행 규칙을 쓰지 않는다(상품마다 동시에 · 321)
  if (!seq) return views;
  /* ★★ 결정 228 — 날짜별 상품 일정표(`sequential` 이 일정표 객체로 오면). 오늘 상품만 그 상품의 그날 몫으로 열고,
       나머지는 대기(다음으로 열리는 날 `opensOn` — 없으면 null = 정규 일정 뒤 추가 모집 결정 대기).
       일정표를 못 만든 공고(시작일·하루 건수 없음 · 조회 실패 · 끄는 스위치)는 아래 종전(212) 규칙. */
  const schedule = (sequential && typeof sequential === 'object' && SEQUENTIAL_DAYS_ENABLED) ? sequential : null;
  if (schedule) {
    const t = today || kstTodayStr(new Date());
    const day = (schedule.byDate && schedule.byDate.get(t)) || null;
    const campOpen = !campState || campState.state === 'open';
    for (const v of views) {
      if (v.status === 'closed') continue;
      v.sequential = true;
      v.seqDays = true;
      if (day && v.optKey === day.optKey) {
        const amt = Math.max(0, Number(day.amount) || 0);
        const byDaily = Math.max(0, amt - (Number(v.todayUsed) || 0));
        v.dailyLimit = amt;
        v.todayRemaining = v.remaining !== null ? Math.min(byDaily, v.remaining) : byDaily;
        v.status = (v.remaining !== null && v.remaining <= 0) ? 'soldout' : (v.paused ? 'paused' : (v.todayRemaining <= 0 ? 'today_done' : 'open'));
        v.selectable = v.status === 'open' && campOpen;   // ★ 결정 229: 오늘 상품이 멈춰 있으면 오늘은 받지 않는다(날짜는 그대로 차지)
        if (v.status !== 'soldout') v.sequenceCurrent = true;
        // 오늘 몫을 다 받았으면 화면이 "언제 다시 열리는지"를 말할 수 있게 — 이 상품의 다음 날(없으면 null)
        const tm = new Date(Date.parse(t + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
        v.opensOn = _seqNextDateFor(schedule, v.optKey, tm);
      } else if (v.status !== 'soldout') {
        v.status = 'waiting';
        v.selectable = false;
        v.opensOn = _seqNextDateFor(schedule, v.optKey, t);
      }
    }
    // ★ 레드팀 P2-10: 오늘 열 상품이 없는 날(주말·쉬는 날·오늘 몫 소진 전 정원 마감 등)에는 **다음으로 열릴 상품**을 표시용으로 표시한다
    //   (제목·사진이 첫 상품으로 돌아가지 않게). 고르기·하루 몫에는 쓰지 않는다(sequenceCurrent 아님).
    if (!views.some(v => v.sequenceCurrent)) {
      const nx = views.filter(v => v.status === 'waiting' && v.opensOn).sort((a, b) => (a.opensOn < b.opensOn ? -1 : 1))[0];
      if (nx) nx.sequenceNext = true;
    }
    views.sequentialSchedule = schedule;
    return views;
  }
  let current = false;
  for (const v of views) {
    if (v.status === 'closed') continue;
    v.sequential = true;
    if (!current) {
      if (v.status !== 'soldout') { v.sequenceCurrent = true; current = true; }
      continue;
    }
    if (v.status !== 'soldout') { v.status = 'waiting'; v.selectable = false; }
  }
  return views;
}

/**
 * 순차진행 공고 일괄 판정 → Set(campaignId). 근거 = 연결 작업오더의 투입방식(`product_distribution_mode`).
 * ★ 짝짓기는 linkedRecruitQuota 공유 조각 한 곳(사본 금지) — 정원 폴백·유입방식과 같은 작업오더를 본다.
 * ★★ fail-open: 조회 실패 = 빈 Set = 종전(전부 동시에 열림). 막는 기능의 오류로 참여가 막히면 안 된다.
 *    잠금 tx 안이면 SAVEPOINT 격리(082 규율 — 실패 쿼리가 참여 tx 를 abort 시키지 않게).
 */
async function fetchSequentialCampaignIds(db, campaignIds) {
  const out = new Set();
  const ids = (Array.isArray(campaignIds) ? campaignIds : []).filter(Boolean).map(String);
  if (!SEQUENTIAL_OPTIONS_ENABLED || !ids.length || !db || typeof db.query !== 'function') return out;
  const inClient = typeof db.release === 'function';
  let sp = false;
  if (inClient) {
    try { await db.query('SAVEPOINT seq_options'); sp = true; } catch (_) { /* tx 밖 클라이언트 */ }
  }
  try {
    const { linkedWorkOrdersForCampaigns } = require('./linkedRecruitQuota.service');
    const m = await linkedWorkOrdersForCampaigns(db, ids, ['product_distribution_mode']);
    if (sp) await db.query('RELEASE SAVEPOINT seq_options').catch(() => {});
    for (const [cid, r] of m) {
      if (String((r && r.product_distribution_mode) || '').trim().toLowerCase() === 'sequential') out.add(String(cid));
    }
    // ★ 결정 228: 날짜별 상품 일정표를 함께 싣는다(`sequentialFor` 로 꺼내 computeOptionViews 에 넘긴다). 실패 = 빈 Map = 212 규칙.
    out.plans = (SEQUENTIAL_DAYS_ENABLED && out.size) ? await _loadSequentialSchedules(db, [...out]) : new Map();
    return out;
  } catch (e) {
    if (sp) await db.query('ROLLBACK TO SAVEPOINT seq_options').catch(() => {});
    try { require('../utils/logger').logger.warn(`[campaignState] 순차진행 판정 조회 실패(종전 동작): ${e.message}`); } catch (_) {}
    // ★ Codex P2: 실패를 "순차진행 없음"과 구분할 수 있게 표시한다(fail-closed 가 필요한 곳 — 어제 부족 팝업 — 이 본다)
    const failed = new Set(); failed.failed = true; failed.plans = new Map();
    return failed;
  }
}

/**
 * ★★ 결정 228 — 순차진행 공고의 날짜별 상품 일정표 일괄 로드 → Map(campaignId(String) → schedule | null).
 * 재료 = 공고(시작일·주말 제외) · 살아 있는 상품(순서·정원·하루 건수) · 날짜별 계획(0 = 쉬는 날 · 줄여 받기) ·
 *   추가 모집 결정(`campaign_plan_events.action='sequential_extra'`). 쉬는 날 판정은 `closedKindOn` 단일 출처.
 * ★★ fail-open: 조회 실패 = 빈 Map = 212 규칙(앞 상품이 차면 다음). 잠금 tx 안이면 SAVEPOINT 격리(082).
 */
async function _loadSequentialSchedules(db, ids, { planPatch = null } = {}) {
  const out = new Map();
  if (!ids || !ids.length || !db || typeof db.query !== 'function') return out;
  const inClient = typeof db.release === 'function';
  let sp = false;
  if (inClient) {
    try { await db.query('SAVEPOINT seq_days'); sp = true; } catch (_) { /* tx 밖 클라이언트 */ }
  }
  try {
    const { rows: camps } = await db.query(
      `SELECT id, to_char(start_date, 'YYYY-MM-DD') AS start_date, skip_weekends, daily_limit, recruit_total, to_char(one_day_open_date, 'YYYY-MM-DD') AS one_day_open_date
         FROM recruit_campaigns WHERE id::text = ANY($1::text[])`, [ids]);
    const { rows: opts } = await db.query(
      `SELECT campaign_id, opt_key, recruit_total, daily_limit, status
         FROM campaign_options WHERE campaign_id::text = ANY($1::text[])
        ORDER BY campaign_id, sort_order, id`, [ids]);
    const { rows: ev } = await db.query(
      `SELECT campaign_id, action, detail FROM campaign_plan_events
        WHERE campaign_id::text = ANY($1::text[]) AND action = ANY($2::text[])
        ORDER BY created_at, id`, [ids, ['sequential_extra', 'sequential_frozen']]);
    const plans = (await _loadPlanMaps(db, camps.map(c => c.id))) || new Map();
    // ★ 레드팀 P2-9: 저장점은 **모든 조회·계산이 끝난 뒤** 해제한다 — 해제 뒤 오류에서 없는 저장점으로 되돌리면 tx 전체가 25P02 로 죽는다.
    for (const c of camps) {
      const id = String(c.id);
      /* ★ 마감 상품도 순서에는 남긴다(closed) — 고정 뒤 이어 가기의 기준. 앞으로 까는 데에는 빠진다.
         ★ 레드팀 P0-3: 상품 하루 건수가 비면 **공고 하루 인원**을 그 상품의 하루 건수로 쓴다(조용히 212 로 떨어지지 않게).
           둘 다 비면 일정표를 만들 수 없다 → 212(경고 로그). */
      const all = opts.filter(o => String(o.campaign_id) === id)
        .map(o => ({ optKey: o.opt_key, recruitTotal: Number(o.recruit_total) || 0,
          dailyLimit: (Number(o.daily_limit) || 0) > 0 ? Number(o.daily_limit) : (Number(c.daily_limit) || 0),
          closed: String(o.status || 'active') === 'closed' }));
      let pm = plans.get(c.id) || plans.get(id) || null;
      if (typeof planPatch === 'function') pm = planPatch(pm ? { ...pm } : {});   // 저장 검사용 — 저장하려는 계획을 얹어 본다
      const mine = ev.filter(e => String(e.campaign_id) === id);
      const extras = mine.filter(e => e.action === 'sequential_extra').map(e => (e && e.detail) || {});
      const frozen = mine.filter(e => e.action === 'sequential_frozen').map(e => (e && e.detail) || {});
      const sch = buildSequentialSchedule({
        startDate: c.start_date, options: all, plans: pm, extras, frozen,
        isClosedDay: d => !!closedKindOn(c, d, pm),
      });
      if (!sch && all.some(o => !o.closed)) {
        try { require('../utils/logger').logger.warn(`[campaignState] 순차진행 일정표를 만들 수 없음(시작일·하루 건수 확인) camp=${id} — 212 규칙`); } catch (_) {}
      }
      out.set(id, sch);
    }
    if (sp) { try { await db.query('RELEASE SAVEPOINT seq_days'); } catch (_) {} }
    return out;
  } catch (e) {
    if (sp) { try { await db.query('ROLLBACK TO SAVEPOINT seq_days'); } catch (_) {} }
    try { require('../utils/logger').logger.warn(`[campaignState] 순차진행 일정표 조회 실패(212 규칙): ${e.message}`); } catch (_) {}
    return new Map();
  }
}

/**
 * ★ 결정 228 — 한 공고의 일정표(순차진행이 아니거나 못 만들면 null). [📅 인원] 저장 검사가 **저장하려는 계획을 얹은**
 *   일정표를 볼 때 쓴다(planPatch). 단일 출처 = _loadSequentialSchedules(같은 SQL·같은 쉬는 날 판정).
 */
async function loadSequentialSchedule(db, campaignId, { planPatch = null } = {}) {
  const ids = await fetchSequentialCampaignIds(db, [campaignId]);
  if (!ids.has(String(campaignId))) return null;
  if (!SEQUENTIAL_DAYS_ENABLED) return null;
  return (await _loadSequentialSchedules(db, [String(campaignId)], { planPatch })).get(String(campaignId)) || null;
}

/** fetchSequentialCampaignIds 결과에서 그 공고의 computeOptionViews `sequential` 값을 꺼낸다 — 일정표 | true | false. */
function sequentialFor(seqIds, campaignId) {
  const id = String(campaignId == null ? '' : campaignId);
  if (!seqIds || typeof seqIds.has !== 'function' || !seqIds.has(id)) return false;
  return (seqIds.plans && seqIds.plans.get(id)) || true;
}

/**
 * ★★ "이 공고는 옵션 공고인가" 판정의 **단일 출처** — 살아있는(마감 아닌) 옵션만 센다.
 *
 *  왜 필요한가(2026-08-07 우레온 건): 참여자가 붙은 옵션은 삭제 대신 `closed` 로 보존되는데
 *  (참여 기록 보호 — 올바른 규칙), 종전 apply 게이트는 **closed 포함 전체 행 수**로 옵션 공고를
 *  판정해 "관리자가 잘못 생긴 옵션을 정리(마감)하면 공고가 영구 잠기는" 상태를 만들었다.
 *  옵션 구조를 정리한 공고는 **옵션 없는 공고**로 봐야 한다.
 *
 *  ★ 완화 금지: `soldout`(active 인데 자리 소진)·`today_done` 은 **살아있는 옵션**으로 남긴다 —
 *    "전부 마감이어도 옵션 없이 우회 참여 금지" 원칙의 '마감'은 자리 소진(soldout)이고,
 *    여기서 여는 것은 **관리자가 옵션 구조 자체를 정리한 경우**뿐이다.
 *
 *  @param rows `campaign_options` 원본 행 배열 **또는** `computeOptionView` 결과 배열
 *              (둘 다 `status` 를 갖고, `'closed'` 는 오직 DB status='closed' 에서만 나온다)
 */
function liveOptions(rows) {
  return (rows || []).filter(o => o && String(o.status || 'active') !== 'closed');
}

module.exports = {
  computeCampaignState,
  isArchivedCampaign,      // 결정 432 — 보관 = 리뷰어에게 끝난 공고(참여 관문·공개 상세 같은 판정)
  reviewerArchivedState,   // 결정 432
  ARCHIVED_STATE_MESSAGE,
  ORDER_COUNTED_SQL,   // 결정 279 — 첫 참여일 맞춤이 같은 "센 주문" 규칙을 쓴다(사본 금지)
  fetchCampaignCounts,
  fetchOptionCounts,
  fetchOptionCountsBatch,
  matchOrderOption,
  optionDayCapacity,
  computeOptionView,
  computeOptionViews,
  fetchSequentialCampaignIds,
  sequentialFor,
  loadSequentialSchedule,
  optionCapsFromViews,
  optionTotalBalance,
  withoutOwnHold,
  liveOptions,
  dailyQuota,
  effectiveQuota,
  totalQuotaUsage,
  seatsExhausted,   // 남은 자리 없음 — reopensAt 과 라우트 `_willResume` 이 같은 판정
  timeStrToMinutes,
  kstDayStartUtc,
  kstMinutesOfDay,
  kstTodayAt,
  kstTodayStr,
  dateOnlyStr,
  plannedThrough,
  nextWorkDate,
  nextOpenDate,
  nextOpenAt,
  openMinutesFor,
  addIsoDays,
  isUsableSchedule,
  APPLY_BLOCK_REASON,
  KST_OFFSET_MS,
  CARRY_CAP_MULT,
  carryStrategy,
  isCarryHold,
  pendingCarry,
  heldCarry,
  projectDailyQuotas,
  planOverrideFor,
  qnaIgnoresPlans,   // 결정 379 — Q&A 공고는 날짜별 계획을 판정에 쓰지 않는다
  bookingIgnoresPlans,   // 결정 409 — 예약 공고는 남은 자리 합 하나로 연다/닫는다
  receiptIgnoresPlans,   // 결정 434 — 영수증 공고는 남은 영수증 수 하나로 연다/닫는다
  receiptShownTodayFilled,   // 결정 507 — 영수증 공고의 「오늘 모집」 표시 숫자 = 판정의 오늘 참여 수
  receiptTodayIsPoolTotal,   // 결정 507 — 그 수가 오더 전체 값(일정 사용)이라 여러 공고에서 더하면 안 되는가
  __resetCarryCacheForTest,
  __resetPlanCacheForTest,
  TABLE_QUOTA_MODE,
  loadDirectOrderCounts,
  listDirectOrders,
  loadExternalOptionOrders: _loadExternalOptionOrders,
  externalOptionCountEnabled,
  COUNT_BASIS,
  _mergeCountBasis,
  __resetTableQuotaCacheForTest,
  __resetHoldCacheForTest,
};
