'use strict';

/**
 * 하루짜리 작업인가 — 총 모집이 하루 인원 안에 다 들어간다(결정 531). 단일 출처.
 * ★ 둘 중 하나라도 모르면(0·빈 값) false — 하루짜리로 단정하지 않는다.
 */
function isOneDayWork(total, daily) {
  const t = Number(total) || 0, d = Number(daily) || 0;
  return t > 0 && d > 0 && t <= d;
}

module.exports = { isOneDayWork };
