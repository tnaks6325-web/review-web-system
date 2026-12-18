'use strict';

/**
 * 블로그체험단 — 승인 때 정하는 「구매 날짜(배정일)」 순수 함수 (결정 509 · migration 246).
 *
 * 규칙(사용자 확정 2026-12-18)
 *  - 직원이 블로거마다 승인할 때 구매 날짜를 정한다. 그 날 KST 23:59:59 까지 구매양식을 내야 한다(= 홀드 기한 expires_at).
 *  - 배정일 전에는 구매양식을 막는다(work-detail 대기 reason · 제출 409). 날짜가 없는 승인은 종전 24시간(BLOG_PURCHASE_TTL_MIN).
 *  - 날짜는 오늘(KST) 이상 · 오늘부터 30일 이내. 형식·달력에 없는 날은 거절한다(날짜를 지정하려다 틀린 것을 24시간 승인으로 접지 않는다).
 *
 * 화면 사본(index-recruit.js 「결정 509」 구역 · campaign.html `_bpdKo`)은 회귀가드(blogPurchaseDateUtils)가 이 파일과 전 조합 대조한다.
 */

const PURCHASE_DATE_MAX_DAYS = 30;
const KST_MS = 9 * 3600 * 1000;
const DAY_MS = 86400000;
const DOW = '일월화수목금토';

const _pad = (n) => String(n).padStart(2, '0');

/** KST 기준 오늘 'YYYY-MM-DD' */
function kstToday(now) {
  const t = (now instanceof Date ? now : new Date()).getTime() + KST_MS;
  const d = new Date(t);
  return `${d.getUTCFullYear()}-${_pad(d.getUTCMonth() + 1)}-${_pad(d.getUTCDate())}`;
}

/** 'YYYY-MM-DD' → UTC 자정 ms (달력에 없는 날·형식 오류는 NaN) */
function _dayMs(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s == null ? '' : s));
  if (!m) return NaN;
  const y = +m[1], mo = +m[2], d = +m[3];
  const t = Date.UTC(y, mo - 1, d);
  const c = new Date(t);
  if (c.getUTCFullYear() !== y || c.getUTCMonth() !== mo - 1 || c.getUTCDate() !== d) return NaN;
  return t;
}

/**
 * 요청의 purchaseDate 를 읽는다.
 * @returns {{ok:true, none:true}|{ok:true, date:string}|{ok:false, status:400, reason:string, error:string}}
 *  none = 날짜 필드가 없거나 비어 있음 → 호출부가 종전(24시간) 또는 「필수」로 처리한다.
 */
function parsePurchaseDate(input, now) {
  if (input === undefined || input === null) return { ok: true, none: true };
  if (typeof input !== 'string') return _bad('purchase_date_invalid', '구매 날짜를 읽지 못했어요. 날짜를 다시 골라 주세요.');
  const s = input.trim();
  if (!s) return { ok: true, none: true };
  const t = _dayMs(s);
  if (!Number.isFinite(t)) return _bad('purchase_date_invalid', '구매 날짜를 읽지 못했어요. 날짜를 다시 골라 주세요.');
  const today = _dayMs(kstToday(now));
  if (t < today) return _bad('purchase_date_past', '구매 날짜는 오늘이나 앞으로의 날짜로 정해 주세요.');
  if (t > today + PURCHASE_DATE_MAX_DAYS * DAY_MS) return _bad('purchase_date_far', `구매 날짜는 오늘부터 ${PURCHASE_DATE_MAX_DAYS}일 안에서 골라 주세요.`);
  return { ok: true, date: s };
}
function _bad(reason, error) { return { ok: false, status: 400, reason, error }; }

/** 기한 = 배정일 KST 23:59:59 (= UTC 14:59:59) */
function purchaseDeadline(date) {
  const t = _dayMs(date);
  if (!Number.isFinite(t)) return null;
  return new Date(t + 24 * 3600 * 1000 - 1000 - KST_MS);
}

/** 「12월 20일(일)」 — 못 읽으면 빈 글자(지어내지 않는다) */
function formatPurchaseDateKo(date) {
  const t = _dayMs(date);
  if (!Number.isFinite(t)) return '';
  const d = new Date(t);
  return `${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일(${DOW[d.getUTCDay()]})`;
}

/** 배정일 전인가(KST 날짜 기준). 날짜가 없거나 못 읽으면 false — 모르면 막지 않는다(읽을 수 있는 날짜로만 판정). */
function isPurchaseWait(date, now) {
  const t = _dayMs(date);
  if (!Number.isFinite(t)) return false;
  return t > _dayMs(kstToday(now));
}

/* ── 문구(리뷰어에게 가는 1:1 안내 · 대기 안내) — ~습니다 / ~주세요 ── */
function approvedNotice(date) {
  return `신청이 승인되었습니다. ${formatPurchaseDateKo(date)}에 구매해 주세요. 그날 밤 12시까지 구매양식을 내야 합니다.`;
}
function dateChangedNotice(date) {
  return `구매 날짜가 ${formatPurchaseDateKo(date)}로 바뀌었습니다. 그날 밤 12시까지 구매양식을 내 주세요.`;
}
function cancelledNotice(reason) {
  return `블로그체험단 승인이 취소되었습니다.\n사유: ${reason}\n궁금한 점은 이 문의로 남겨 주세요.`;
}
/** work-detail · 제출 409 의 오류 문장(리뷰어 화면 대기 화면이 같은 말을 한다) */
function waitError(date) {
  return `${formatPurchaseDateKo(date)}에 구매해 주세요. 그날 밤 12시까지 구매양식을 내야 합니다. 그 전에는 구매양식이 열리지 않아요.`;
}

module.exports = {
  PURCHASE_DATE_MAX_DAYS, kstToday, parsePurchaseDate, purchaseDeadline, formatPurchaseDateKo, isPurchaseWait,
  approvedNotice, dateChangedNotice, cancelledNotice, waitError,
};
