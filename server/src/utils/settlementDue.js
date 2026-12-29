'use strict';

/**
 * 광고주 입금기한 — 계산 규칙의 단일 출처(결정 548). DB·시계를 보지 않는다(인자로만).
 *
 * 규칙(사용자 확정 2026-12-29 · 견적서(계약) 단위 전액 입금)
 *  - 기준 = 수량 확정일(작업 시작일이 아니다). 청구는 월 2회(15일·말일).
 *    1~15일 확정 = 그달 payFirst일 · 16일~말일 확정 = 다음 달 paySecond일. 0 = 말일. 그날이 쉬는 날이면 직전 영업일.
 *  - payFirst(기본 0 = 말일 · 0 또는 16~28) · paySecond(기본 15 · 0~28)는 업체별 설정. 범위 밖이면 null.
 *  - 기한 다음 영업일까지는 「입금 확인 중」, 그 뒤가 「지남」.
 *  - 직원이 정한 날짜가 있으면 그것이 이긴다. 확정일도 지정일도 없으면 기한이 없다.
 *  - 날짜는 전부 'YYYY-MM-DD' 문자열(UTC 산술). 틀린 날짜는 null — 지어내지 않는다.
 *  - 공휴일은 krHolidays 만(목록 사본 금지).
 */
const { isHoliday } = require('./krHolidays');

const DAY_MS = 86400000;
const SOON_DAYS = 7;
const READY_SLACK = 0.02;   // 확정 가능: 모자란 수가 정원의 2%(최소 1건) 안

/** 'YYYY-MM-DD' → UTC 자정 ms. 형식 밖·달력에 없는 날은 NaN. */
function _ms(value) {
  const m = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  if (!m) return NaN;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  return new Date(t).toISOString().slice(0, 10) === value ? t : NaN;
}
const _iso = (ms) => new Date(ms).toISOString().slice(0, 10);
function _isBusinessDay(ms) {
  const dow = new Date(ms).getUTCDay();
  return dow !== 0 && dow !== 6 && !isHoliday(_iso(ms));
}
/** from 부터 step(±1일) 방향으로 처음 만나는 영업일(from 포함). */
function _businessDayFrom(from, step) {
  let t = from;
  while (!_isBusinessDay(t)) t += step * DAY_MS;
  return t;
}

/** 실재하는 'YYYY-MM-DD' 인가 */
function isYmd(value) { return !Number.isNaN(_ms(value)); }

/** 15일 청구분을 그달 며칠에 — 0(말일) 또는 16~28 */
function isPayFirst(v) { return Number.isInteger(v) && (v === 0 || (v >= 16 && v <= 28)); }
/** 말일 청구분을 다음 달 며칠에 — 0(말일)~28 */
function isPaySecond(v) { return Number.isInteger(v) && v >= 0 && v <= 28; }

/** 수량 확정일 + 업체 약속일 → 규칙상 입금기한. */
function autoDueDate(confirmedOn, { payFirst = 0, paySecond = 15 } = {}) {
  const confirmed = _ms(confirmedOn);
  if (Number.isNaN(confirmed) || !isPayFirst(payFirst) || !isPaySecond(paySecond)) return null;
  const d = new Date(confirmed);
  const firstHalf = d.getUTCDate() <= 15;
  const y = d.getUTCFullYear(), month = d.getUTCMonth() + (firstHalf ? 0 : 1);   // month = 0부터 · 12면 해가 넘어간다
  const day = firstHalf ? payFirst : paySecond;
  const raw = day === 0 ? Date.UTC(y, month + 1, 0) : Date.UTC(y, month, day);   // (month+1, 0일) = 그 달 말일
  return _iso(_businessDayFrom(raw, -1));
}

/** 'ok' | 'soon'(7일 안) | 'checking'(기한 뒤 다음 영업일까지) | 'over' | null */
function dueState(dueDate, today) {
  const due = _ms(dueDate), now = _ms(today);
  if (Number.isNaN(due) || Number.isNaN(now)) return null;
  if (now <= due) return (due - now) / DAY_MS <= SOON_DAYS ? 'soon' : 'ok';
  return now <= _businessDayFrom(due + DAY_MS, 1) ? 'checking' : 'over';
}

/** 직원 지정 > 확정일 자동 > 없음. → {dueDate, dueState, dueSource} | null */
function resolveDue({ override = null, confirmedOn = null, payFirst, paySecond, today } = {}) {
  let dueDate = null, dueSource = null;
  if (isYmd(override)) { dueDate = override; dueSource = 'manual'; }
  else { dueDate = autoDueDate(confirmedOn, { payFirst, paySecond }); dueSource = 'auto'; }
  return dueDate ? { dueDate, dueState: dueState(dueDate, today), dueSource } : null;
}

/**
 * 수량을 확정할 만한가(안내일 뿐 — 확정은 직원이 한다). 구매(filled)·리뷰 제출(submitted)이 각각
 * 정원에서 2%(최소 1건) 안으로 찼으면 true. 여유분은 정원 전체를 덮지 못한다(최대 정원-1 — 정원 1건은 다 차야 한다).
 * 값이 없거나 모르면 false.
 */
function isReady({ target, filled, submitted } = {}) {
  if (![target, filled, submitted].every(Number.isFinite) || target <= 0) return false;
  const slack = Math.min(Math.max(1, Math.floor(target * READY_SLACK)), target - 1);
  return target - filled <= slack && target - submitted <= slack;
}

module.exports = { isYmd, isPayFirst, isPaySecond, autoDueDate, dueState, resolveDue, isReady };
