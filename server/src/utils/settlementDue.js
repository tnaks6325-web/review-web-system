'use strict';

/**
 * 광고주 입금기한 — 계산 규칙의 단일 출처(결정 548). DB·시계를 보지 않는다(인자로만).
 *
 * 규칙(사용자 확정 2026-12-29 · 견적서(계약) 단위 전액 입금)
 *  - 1~15일 시작 = 그달 말일 · 16일~말일 시작 = 다음 달 15일. 그날이 쉬는 날이면 직전 영업일.
 *  - 기한 다음 영업일까지는 「입금 확인 중」, 그 뒤가 「지남」.
 *  - 직원이 정한 날짜가 있으면 그것이 이긴다. 자동 계산은 적용 시작일(ruleFrom) 이후에 시작한 계약에만.
 *  - 날짜는 전부 'YYYY-MM-DD' 문자열(UTC 산술). 틀린 날짜는 null — 지어내지 않는다.
 *  - 공휴일은 krHolidays 만(목록 사본 금지).
 */
const { isHoliday } = require('./krHolidays');

const DAY_MS = 86400000;
const SOON_DAYS = 7;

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

/** 작업 시작일 → 규칙상 입금기한. */
function autoDueDate(startDate) {
  const start = _ms(startDate);
  if (Number.isNaN(start)) return null;
  const d = new Date(start);
  const y = d.getUTCFullYear(), month = d.getUTCMonth();   // month = 0부터
  // Date.UTC(y, month+1, 0) = 이번 달 말일 · Date.UTC(y, month+1, 15) = 다음 달 15일(12월이면 해가 넘어간다)
  const raw = Date.UTC(y, month + 1, d.getUTCDate() <= 15 ? 0 : 15);
  return _iso(_businessDayFrom(raw, -1));
}

/** 'ok' | 'soon'(7일 안) | 'checking'(기한 뒤 다음 영업일까지) | 'over' | null */
function dueState(dueDate, today) {
  const due = _ms(dueDate), now = _ms(today);
  if (Number.isNaN(due) || Number.isNaN(now)) return null;
  if (now <= due) return (due - now) / DAY_MS <= SOON_DAYS ? 'soon' : 'ok';
  return now <= _businessDayFrom(due + DAY_MS, 1) ? 'checking' : 'over';
}

/** 직원 지정 > 자동(적용 시작일 이후 시작분) > 없음. → {dueDate, dueState, dueSource} | null */
function resolveDue({ override = null, startDate = null, ruleFrom = null, today } = {}) {
  let dueDate = null, dueSource = null;
  if (isYmd(override)) { dueDate = override; dueSource = 'manual'; }
  else if (isYmd(ruleFrom) && isYmd(startDate) && startDate >= ruleFrom) { dueDate = autoDueDate(startDate); dueSource = 'auto'; }
  return dueDate ? { dueDate, dueState: dueState(dueDate, today), dueSource } : null;
}

module.exports = { isYmd, autoDueDate, dueState, resolveDue };
