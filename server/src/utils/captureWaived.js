'use strict';
/**
 * 「이 주문의 구매캡처는 리뷰어에게 다시 받지 않는다」 표시 — 판정 단일 출처 (결정 575)
 *
 * 우리 쪽 장애로 주문은 접수됐는데 캡처 업로드가 서버에 닿지 않은 주문에 붙인다(migration 266).
 * 표시 = `order_submissions.capture_flags.captureWaived = {reason, decision, at}` — `flags`·`booking` 옆 형제 키.
 * 읽는 곳 = 리뷰어 홈 두 목록 · 직원 리뷰어 기록 경고의 감지와 자동 해결.
 * ★ 사진 추가(리뷰어)·캡처 교체(직원)·캡처 연결 감사는 이 표시를 보지 않는다 — 내려는 사람은 낼 수 있다.
 * ★ SQL 은 `to_jsonb(<a>)->'capture_flags'` 로 읽는다(dualCaptureComplete 와 같은 idiom).
 */
function captureWaivedSql(alias = 'os') {
  return `COALESCE(jsonb_typeof(to_jsonb(${alias})->'capture_flags'->'captureWaived') = 'object', FALSE)`;
}

/** 같은 판정의 JS 쪽 — `captureFlags` = capture_flags 칸의 값(없으면 null). */
function isCaptureWaived(captureFlags) {
  const mark = captureFlags && captureFlags.captureWaived;
  return !!mark && typeof mark === 'object' && !Array.isArray(mark);
}

module.exports = { captureWaivedSql, isCaptureWaived };
