'use strict';

/**
 * 하루짜리 작업인가 — 총 모집이 하루 인원 안에 다 들어간다(결정 531). 단일 출처.
 * ★ 둘 중 하나라도 모르면(0·빈 값) false — 하루짜리로 단정하지 않는다.
 */
function isOneDayWork(total, daily) {
  const t = Number(total) || 0, d = Number(daily) || 0;
  return t > 0 && d > 0 && t <= d;
}

/**
 * 접수 작업표가 주말·공휴일이어도 써야 하는 그날 — 오더가 하루짜리이거나, 하루짜리였다가 인원만 늘어난 오더(DB 트리거 260 이 남긴 표시).
 * ★ 하루 인원을 오더보다 줄였으면 여러 날로 나눈 것 → null. 공고 쪽 짝 = 260 의 공고 생성 트리거(같은 조건).
 * @param {object} wo  work_orders 행 { recruit_count, daily_count, one_day_open_date }
 * @param {{total, daily, startDate, orderStart}} p  실제로 까는 값(접수 미리보기 조정 반영) · 오더 시작일('YYYY-MM-DD')
 * @param {(v:any)=>string} ymd  날짜 → 'YYYY-MM-DD'
 */
function orderOpenDate(wo, { total, daily, startDate, orderStart }, ymd) {
  if (!startDate) return null;
  if (isOneDayWork(total, daily)) return startDate;
  const woDaily = Number(wo && wo.daily_count) || 0;
  if (!woDaily || (Number(daily) || 0) < woDaily) return null;
  const was = isOneDayWork(wo.recruit_count, woDaily) || (!!orderStart && ymd(wo.one_day_open_date) === orderStart);
  return was ? startDate : null;
}

module.exports = { isOneDayWork, orderOpenDate };
