/**
 * receiptSchedule.js — 영수증리뷰 **참여 일정**(결정 485 · 사용자 확정 2026-12-14) 순수 함수(DB 없음).
 *
 * 계약(인트라넷 → 리뷰웹 · 접수·원본 수정 공통 · `product_options_json[0].receipt` 안):
 *   receipt.schedule = [{ "date": "YYYY-MM-DD", "count": <1..999 정수> }, …]   (날짜 오름차순 · 중복 없음 · 한국시간 날짜)
 *   - 키 없음 / 빈 배열 = 일정 없음 = 종전 동작(남은 영수증이 있으면 날짜 무관 — 결정 418 Q2 · 옛 인트라넷 호환 · fail-open 호환).
 *   - 원본 수정에서 키가 **없으면** 「모름」 = 기존 일정 유지(지우지 않는다) · 빈 배열 = 「지움」(그래도 지난 날이 있으면 잠금).
 * 의미(사용자 확정):
 *   Q1 건수 = 그날 참여 한도. 일정에 없는 날은 참여를 받지 않고, 차면 그날은 「금일 완료」(일반 리뷰 일건수와 같은 뜻).
 *   Q2 일정 우선 — 합계와 영수증 장수는 독립(영수증이 떨어지면 일정이 남아도 막힘 — 종전 receipt_out).
 *   Q3 못 채운 건수는 담당자에게 미달 알림 + (결정 538 · 사용자 확정 2026-12-28 — 종전 Q3 의 「이월하지 않는다」를 갱신) 마지막 일정일 다음 날부터 매일 자동으로 이어받는다(`carryPlan`).
 *   Q5 접수 뒤 수정: 내일 이후 자유 · 오늘은 이미 참여한 수 이상으로만(늘리기·오늘 새로 추가는 허용) · 지난 날 고정.
 *   Q7 오늘부터 · 주말·공휴일 제한 없음 · 건수 1~999.
 * ★ 이 파일은 일정의 **모양 검증 · 변경 판정 · 날짜 계산** 단일 출처다 — 상태 엔진·수정 입구·공유 상태 응답·알림이 모두 이것을 부른다(사본 금지).
 * ★ 「오늘」은 호출부가 서버 한국시간으로 넘긴다(이 파일은 시계를 읽지 않는다).
 * ★ 이어받기(결정 538): 모자란 건수는 **저장하지 않고 매번 계산**한다 — 오더 계약의 `receipt.schedule` 은 절대 고쳐 쓰지 않는다(마이그레이션 0).
 *   상태 엔진(campaignState)·공유 응답(receiptPool.scheduleSnapshotForWorkOrder)·미달 알림 문구가 모두 `carryPlan` 한 곳을 부른다(사본 금지).
 */
'use strict';

const SCHEDULE_MIN_COUNT = 1;
const SCHEDULE_MAX_COUNT = 999;
const SCHEDULE_MAX_DAYS = 1000;   // 안전 상한(큰 오타로 서버가 멈추지 않게) — 사용자가 정한 값이 아니다(보고)
/** 결정 538 — 이 날짜 **앞**의 일정일에 못 채운 건수는 이어받지 않는다(직원이 이미 손으로 더했다 · 사용자 확정 2026-12-28). 시험이 과거로 돌릴 수 있게 exports 의 값을 읽는다. */
const CARRY_SINCE = '2026-12-28';
/** 결정 538 — 오늘부터 앞으로 미리 세는 이어받는 날 수의 안전 상한(무한 반복 방지 · 지난 날은 세지 않는다 — 모집 마감이 아니다). 건수가 최대 999 · 하루 최소 1건이라 현실에서는 닿지 않는다 — 사용자가 정한 값이 아니다(보고). */
const CARRY_MAX_DAYS = 400;
const _DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 'YYYY-MM-DD' 가 실제 달력 날인가. */
function isYmd(v) {
  if (typeof v !== 'string' || !_DATE_RE.test(v)) return false;
  const d = new Date(v + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** 'YYYY-MM-DD' → 'M/D(요일)' (표시용 · UTC 달력 계산이라 시간대와 무관). 못 읽으면 원문. */
function ymdLabel(v) {
  if (!isYmd(v)) return String(v == null ? '' : v);
  const d = new Date(v + 'T00:00:00Z');
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}(${'일월화수목금토'[d.getUTCDay()]})`;
}

const SCHEDULE_MESSAGES = Object.freeze({
  shape: '참여 일정(schedule)은 [{ date, count }] 목록이어야 합니다.',
  too_many: `참여 일정은 ${SCHEDULE_MAX_DAYS}일까지 넣을 수 있습니다.`,
  item: '참여 일정의 각 줄은 { date, count } 모양이어야 합니다.',
  date: '참여 일정의 날짜가 올바르지 않습니다 — YYYY-MM-DD 로 적어 주세요.',
  count: `참여 일정의 건수는 ${SCHEDULE_MIN_COUNT}~${SCHEDULE_MAX_COUNT} 사이 정수여야 합니다.`,
  duplicate: '참여 일정에 같은 날짜가 두 번 있습니다.',
  unsorted: '참여 일정은 날짜가 이른 순서로 보내야 합니다.',
});

/**
 * 일정 모양 검증 + 정규화.
 * @param {*} raw  receipt.schedule 값(undefined = 키 없음)
 * @returns {{ present: boolean, list: Array<{date:string,count:number}>, blockers: Array<{code:string,message:string}> }}
 *   present = 키가 있었나(빈 배열도 present) · 오류가 있으면 list 는 빈 배열(믿지 않는다) + blockers.
 */
function normalizeSchedule(raw) {
  if (raw === undefined) return { present: false, list: [], blockers: [] };
  const bad = (code) => ({ present: true, list: [], blockers: [{ code: `receipt_schedule_${code}`, message: SCHEDULE_MESSAGES[code] }] });
  if (!Array.isArray(raw)) return bad('shape');
  if (raw.length > SCHEDULE_MAX_DAYS) return bad('too_many');
  const list = [];
  let prev = '';
  for (const it of raw) {
    if (!it || typeof it !== 'object' || Array.isArray(it)) return bad('item');
    if (!isYmd(it.date)) return bad('date');
    if (typeof it.count !== 'number' || !Number.isInteger(it.count) || it.count < SCHEDULE_MIN_COUNT || it.count > SCHEDULE_MAX_COUNT) return bad('count');
    if (prev && it.date === prev) return bad('duplicate');
    if (prev && it.date < prev) return bad('unsorted');
    prev = it.date;
    list.push({ date: it.date, count: it.count });
  }
  return { present: true, list, blockers: [] };
}

/** 정규화된 목록 → { 날짜: 건수 } */
function scheduleMap(list) {
  const m = {};
  for (const x of (list || [])) m[x.date] = x.count;
  return m;
}

/** 일정의 총 건수 합(표시용). */
function scheduleTotal(list) { return (list || []).reduce((a, x) => a + (Number(x.count) || 0), 0); }

/** 오늘 이후(오늘 제외)의 첫 일정일. 없으면 null. */
function nextScheduledDate(list, today) {
  for (const x of (list || [])) if (x.date > today) return x.date;
  return null;
}

/** 마지막 일정일. 없으면 null. */
function lastScheduledDate(list) { return list && list.length ? list[list.length - 1].date : null; }

const LOCK_MESSAGES = Object.freeze({
  past_date: '지난 날은 고칠 수 없어요 — 이미 지난 일정은 그대로 남아요',
  below_taken: (taken) => `이미 ${taken}건이 참여했어요 — ${taken}건 아래로는 줄일 수 없어요`,
  unreadable: '오늘 참여한 수를 확인하지 못해 일정을 바꾸지 않았어요 — 잠시 뒤 다시 저장해 주세요',
});

/**
 * ★ 접수 뒤 일정 변경 판정(사용자 확정 Q5) — 이전 일정 → 새 일정. **판정 단일 출처**(인트라넷은 화면에서 미리 막을 뿐, 최종 문은 이것).
 *   · 같은 날·같은 건수 = 그대로(지난 날이어도 막지 않는다 — 안 바뀐 것을 거절하지 않는다).
 *   · 지난 날(오늘보다 앞)의 추가·삭제·건수 변경 = `past_date`.
 *   · 오늘의 변경 = 새 건수가 **이미 참여한 수 이상**이어야 한다(늘리기·오늘 새로 추가·참여 0 인 오늘 빼기는 허용) → 아니면 `below_taken`.
 *   · 내일 이후 = 자유.
 *   · 오늘 참여 수를 모르면(takenToday == null) 오늘 칸이 바뀔 때 `unreadable`(fail-closed) — 오늘 칸이 안 바뀌면 영향 없음.
 * @param {Array} cur  이전 일정(정규화된 목록)
 * @param {Array} next 새 일정(정규화된 목록)
 * @param {{ today: string, takenToday: number|null|undefined, takenByDate?: object }} ctx
 * @returns {{ ok: true } | { ok: false, reason: 'past_date'|'below_taken'|'unreadable', date: string, taken: number|null, count: number, error: string }}
 */
function scheduleChangeDecision(cur, next, ctx = {}) {
  const today = String(ctx.today || '');
  const a = scheduleMap(cur), z = scheduleMap(next);
  const dates = [...new Set([...Object.keys(a), ...Object.keys(z)])].sort();
  for (const d of dates) {
    const c0 = a[d] || 0, c1 = z[d] || 0;
    if (c0 === c1) continue;
    if (d < today) {
      return { ok: false, reason: 'past_date', date: d, taken: null, count: c1, error: LOCK_MESSAGES.past_date };
    }
    if (d === today) {
      const taken = ctx.takenByDate && ctx.takenByDate[d] != null ? Number(ctx.takenByDate[d])
        : (ctx.takenToday == null ? null : Number(ctx.takenToday));
      if (taken == null || !Number.isFinite(taken)) return { ok: false, reason: 'unreadable', date: d, taken: null, count: c1, error: LOCK_MESSAGES.unreadable };
      if (c1 < taken) return { ok: false, reason: 'below_taken', date: d, taken, count: c1, error: LOCK_MESSAGES.below_taken(taken) };
    }
  }
  return { ok: true };
}

/** 409 본문(계약): { ok:false, code:'receipt_schedule_locked', reason, date, taken, error } */
function scheduleLockBody(lock, extra = {}) {
  return { ok: false, code: 'receipt_schedule_locked', reason: lock.reason, date: lock.date, taken: lock.taken, error: lock.error, ...extra };
}

/** 상품 원본(JSON 글·배열)에서 살아 있는 상품 하나의 receipt 객체를 찾는다(못 찾으면 null). */
function _receiptObject(productOptionsJson) {
  try {
    const arr = typeof productOptionsJson === 'string' ? JSON.parse(productOptionsJson || '[]') : productOptionsJson;
    if (!Array.isArray(arr)) return null;
    const live = arr.filter(p => p && typeof p === 'object' && !Array.isArray(p) && !p.closed);
    if (live.length !== 1) return null;
    const r = live[0].receipt;
    return r && typeof r === 'object' && !Array.isArray(r) ? r : null;
  } catch (_) { return null; }
}

/** 상품 원본에서 일정 키를 그대로 읽는다 — { found:boolean(receipt 객체가 있나), raw: undefined|any } */
function readScheduleRaw(productOptionsJson) {
  const r = _receiptObject(productOptionsJson);
  return r ? { found: true, raw: r.schedule } : { found: false, raw: undefined };
}

/** 두 상품 원본의 일정이 (정규화한 값 기준으로) 다른가. 한쪽이라도 못 읽거나 모양이 틀리면 true(다르다고 본다 — 판정이 따로 막는다). */
function scheduleKeyDiffers(aJson, bJson) {
  const canon = (j) => {
    const r = readScheduleRaw(j);
    if (!r.found || r.raw === undefined) return 'none';
    const n = normalizeSchedule(r.raw);
    return n.blockers.length ? 'bad:' + JSON.stringify(r.raw) : JSON.stringify(n.list);
  };
  const a = canon(aJson), b = canon(bJson);
  // 키 없음 ↔ 빈 배열은 같은 뜻(일정 없음)
  const norm = x => (x === 'none' ? '[]' : x);
  return norm(a) !== norm(b);
}

/**
 * ★ 원본 수정의 「모름 = 유지」 규칙 — 새 상품 원본에 일정 키가 없거나, 일정을 모르는 옛 창이 보낸 것이면 **기존 일정을 그대로 옮겨 넣은** 새 원본(글)을 돌려준다.
 *   · applyIncoming = true  → 받은 그대로(키가 있으면 그 값 · 없으면 기존 유지)
 *   · applyIncoming = false → 옛 창(새 창 표시 없음)이 일정 키를 보냈어도 무시하고 기존 일정을 쓴다(낡은 사본이 일정을 되돌리는 것 방지)
 * 영수증 오더가 아니거나 못 읽으면 받은 그대로.
 * @returns {{ json: any, kept: boolean }}  kept = 기존 일정으로 바꿔 넣었나
 */
function carryScheduleForward(currentJson, nextJson, { applyIncoming = true } = {}) {
  try {
    const cur = _receiptObject(currentJson);
    const nxtArr = typeof nextJson === 'string' ? JSON.parse(nextJson || '[]') : JSON.parse(JSON.stringify(nextJson));
    if (!Array.isArray(nxtArr)) return { json: nextJson, kept: false };
    const idx = nxtArr.findIndex(p => p && typeof p === 'object' && !Array.isArray(p) && !p.closed);
    if (idx < 0 || !nxtArr[idx].receipt || typeof nxtArr[idx].receipt !== 'object' || Array.isArray(nxtArr[idx].receipt)) return { json: nextJson, kept: false };
    const hasKey = Object.prototype.hasOwnProperty.call(nxtArr[idx].receipt, 'schedule');
    if (hasKey && applyIncoming) return { json: nextJson, kept: false };
    const curHas = !!(cur && Object.prototype.hasOwnProperty.call(cur, 'schedule'));
    if (!hasKey && !curHas) return { json: nextJson, kept: false };
    const receipt = { ...nxtArr[idx].receipt };
    if (curHas) receipt.schedule = cur.schedule; else delete receipt.schedule;
    nxtArr[idx] = { ...nxtArr[idx], receipt };
    return { json: typeof nextJson === 'string' ? JSON.stringify(nxtArr) : nxtArr, kept: true };
  } catch (_) { return { json: nextJson, kept: false }; }
}

/* ═══ ★★ 결정 538 — 모자란 건수 이어받기(사용자 확정 2026-12-28) ═══
   ① 총 건수 = 달력(일정)에 넣은 건수 합계(영수증 장수 아님) ② 이어받는 날 = 마지막 일정일 다음 날부터 매일(주말·공휴일 포함) 총 건수가 찰 때까지
   ③ 하루 받는 수 = 원래 일정에서 가장 많았던 하루까지 · 남으면 그다음 날 ④ 참여만 하고 리뷰를 안 낸 사람도 채운 것(참여 수 = scheduleTakenByDate 단일 출처)
   ⑤ CARRY_SINCE 앞 일정일의 미달은 이어받지 않는다 — 그 날들은 **실제 참여 수가 곧 계획**이다 ⑥ 영수증이 떨어지면 종전처럼 막힘(상태 엔진이 먼저 본다)
   ⑦ 저장하지 않고 매번 계산 — 취소로 참여가 줄면 다시 계산되어 열린다 ⑧ 끄는 스위치 RECEIPT_CARRY=0 → 완전히 종전. */

/** 끄는 스위치(RECEIPT_CARRY=0). 기본 켜짐. */
function carryEnabled() { return String(process.env.RECEIPT_CARRY == null ? '' : process.env.RECEIPT_CARRY).trim() !== '0'; }

function _addDays(ymd, n) { const d = new Date(ymd + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function _sinceOf(opts) {
  if (opts && Object.prototype.hasOwnProperty.call(opts, 'since')) return opts.since ? String(opts.since) : '';   // null·'' = 시작일 없음(모든 날이 이어받는 대상)
  return module.exports.CARRY_SINCE || '';
}

/**
 * ★ 이어받기 계산(순수 · DB 없음 · 시계 없음) — **단일 출처**.
 * @param {Array<{date:string,count:number}>} list  정규화된 원래 일정(날짜 오름차순)
 * @param {Object<string,number>} takenByDate       {날짜: 참여 수} — 오늘 이하 모든 날(일정 밖 날 포함 · scheduleTakenByDate)
 * @param {string} today                            서버 한국 오늘 'YYYY-MM-DD'
 * @param {{since?:string|null, maxDays?:number}} [opts]  since 기본 = CARRY_SINCE · null = 시작일 없음
 * @returns {{ total:number, got:number, left:number, cap:number, last:string|null, effectiveLast:string|null,
 *             days:Array<{date:string,count:number,taken:number,state:'past'|'today'|'plan'}> }}
 *   total = (since 앞 일정일의 실제 참여 합) + (since 이후 일정 건수 합) · got = 오늘까지 모든 참여 합(일정 밖 포함 — 초과 모집이 없게) · left = max(0, total − got)
 *   days = 이어받는 날들(마지막 일정일 다음 날부터 연속) — 지난 날은 실제 참여 수, **오늘과 앞날은 다 찬다고 보고 예상**(실제로 덜 차면 다음 계산에서 늘어난다)
 *   effectiveLast = 이어받는 마지막 날(없으면 원래 마지막 일정일)
 */
function carryPlan(list, takenByDate, today, opts) {
  const L = Array.isArray(list) ? list : [];
  const tk = takenByDate && typeof takenByDate === 'object' && !Array.isArray(takenByDate) ? takenByDate : {};
  const since = _sinceOf(opts);
  const maxDays = opts && Number.isInteger(opts.maxDays) && opts.maxDays > 0 ? opts.maxDays : CARRY_MAX_DAYS;
  const takenAt = (d) => (isYmd(d) && d <= today ? Math.max(0, Number(tk[d]) || 0) : 0);
  const listed = {};
  let cap = 0;
  for (const x of L) { listed[x.date] = Number(x.count) || 0; cap = Math.max(cap, listed[x.date]); }
  const last = L.length ? L[L.length - 1].date : null;
  let got = 0;
  for (const d of Object.keys(tk)) got += takenAt(d);
  let total = 0, need = 0, ahead = 0;
  for (const x of L) total += x.date < since ? takenAt(x.date) : (Number(x.count) || 0);   // since 앞 일정일 = 실제 참여 수가 곧 계획 · 이후 = 일정 건수
  const out = { total, got, left: Math.max(0, total - got), cap, last, effectiveLast: last, days: [] };
  if (!last || !isYmd(today)) return out;
  // 오늘 앞(그리고 마지막 일정일까지)의 참여는 이미 일어난 일 — 일정 날이든 쉬는 날이든 채운 것으로 센다
  let before = 0;
  for (const d of Object.keys(tk)) if (isYmd(d) && d < today && d <= last) before += takenAt(d);
  // 오늘 이후의 일정 날은 다 찬다고 본다(since 앞이면 실제 참여 수) · 오늘이 일정 밖 쉬는 날(≤ 마지막 날)이면 그날 실제 참여
  for (const x of L) if (x.date >= today) ahead += x.date < since ? takenAt(x.date) : (Number(x.count) || 0);
  if (today <= last && listed[today] === undefined) ahead += takenAt(today);
  need = total - before - ahead;
  let d = last;
  for (let upcoming = 0; need > 0;) {   // 지난 날은 오늘에서 저절로 끝난다 — 상한은 오늘·앞날에만 센다(지난 날이 상한을 다 써 모집이 끝나 버리지 않게)
    d = _addDays(d, 1);
    if (d >= today && ++upcoming > maxDays) break;
    const q = Math.min(cap, need), t = takenAt(d);
    if (d < today) { out.days.push({ date: d, count: q, taken: t, state: 'past' }); need -= t; }
    else { out.days.push({ date: d, count: q, taken: t, state: d === today ? 'today' : 'plan' }); need -= Math.max(q, t); }
  }
  if (out.days.length) out.effectiveLast = out.days[out.days.length - 1].date;
  return out;
}

/**
 * 호출부용 안전한 이어받기 계산 — **null = 이어받기 없는 종전 일정**(스위치 끔 · 참여 수를 못 읽음 · 계산 오류).
 * 참여 수가 객체가 아니면 「모른다」이지 「0」이 아니다 → null(0 으로 꾸미지 않는다). 예외는 던지지 않는다(참여·상태 판정을 망가뜨리지 않는다).
 */
function carryPlanSafe(list, takenByDate, today, opts) {
  try {
    if (!carryEnabled()) return null;
    if (!takenByDate || typeof takenByDate !== 'object' || Array.isArray(takenByDate)) return null;
    const p = module.exports.carryPlan(list, takenByDate, today, opts);
    return p && Array.isArray(p.days) ? p : null;
  } catch (_) { return null; }
}

/** 오늘 이후 첫 참여일 — 원래 일정일 → 없으면 이어받는 날. 없으면 null(결정 538). */
function nextOpenDay(list, plan, today) {
  const nw = nextScheduledDate(list, today);
  if (nw) return nw;
  const c = plan && Array.isArray(plan.days) ? plan.days.find(x => x.date > today) : null;
  return c ? c.date : null;
}

/** 미달 알림에 「이어서 모집」 문구를 쓰는가 — 켜져 있고 그 날짜가 CARRY_SINCE 이상. */
function shortfallCarries(date) { return carryEnabled() && isYmd(date) && date >= (module.exports.CARRY_SINCE || ''); }

/** 미달 알림 문구(서버가 만든다 — 관리자 팝업·홈 카드가 같은 글을 그린다).
 *  endDate = 그 오더의 마지막 일정일(종료일) — 이어받기가 켜져 있고 date 가 CARRY_SINCE 이상이면 「종료일 다음 날부터 자동으로 이어서 모집」 문구, 그 밖은 종전 문구. */
function shortfallNotice({ title = '', manager = '', date = '', short = 0, count = 0, endDate = '' } = {}) {
  const taken = Math.max(0, Number(count) - Number(short));
  const head = `${manager ? `담당 ${manager} · ` : ''}그날 ${count}건 중 ${taken}건이 참여했어요.`;
  const body = shortfallCarries(date) && isYmd(endDate)
    ? `${head} 못 채운 ${short}건은 종료일 다음 날인 ${ymdLabel(_addDays(endDate, 1))}부터 자동으로 이어서 모집해요. 일정을 따로 고치지 않으셔도 돼요.`
    : `${head} 못 채운 ${short}건은 다음 날로 넘어가지 않아요. 더 받으려면 인트라넷 리뷰오더 → 원본 수정에서 내일 이후 일정에 날짜를 더하거나 건수를 늘려 주세요.`;
  return { title: `🧾 ${ymdLabel(date)} ${short}건 미달 — ${title || '공고'}`, body };
}

module.exports = {
  SCHEDULE_MIN_COUNT, SCHEDULE_MAX_COUNT, SCHEDULE_MAX_DAYS, SCHEDULE_MESSAGES, LOCK_MESSAGES, CARRY_SINCE, CARRY_MAX_DAYS,
  isYmd, ymdLabel, normalizeSchedule, scheduleMap, scheduleTotal, nextScheduledDate, lastScheduledDate,
  scheduleChangeDecision, scheduleLockBody, readScheduleRaw, scheduleKeyDiffers, carryScheduleForward, shortfallNotice,
  carryEnabled, carryPlan, carryPlanSafe, nextOpenDay, shortfallCarries,   // 결정 538 — 이어받기
};
