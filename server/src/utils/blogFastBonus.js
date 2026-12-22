'use strict';

/**
 * 블로그체험단 2단계 — 「빠른 포스팅 추가금」 구간표 · 날 세기 · 문구 순수 함수 (결정 512 · migration 248).
 *
 * 규칙(사용자 확정 2026-12-21)
 *  - 공고에 여러 단계 구간표를 둔다: [{withinDays:3, amount:20000}, {withinDays:5, amount:10000}] · 구간 밖 0 · 비어 있으면 추가금 없음.
 *  - ★ 결정 521(사용자 확정 2026-12-22) — 「받았어요」 단계가 없다. 기준일 = **구매 날짜**(승인 때 정한 날 · 없으면 구매양식 제출일 KST).
 *    포스팅한 날 = 블로거 본인 제출은 포스팅 주소를 낸 날(서버가 찍은 시각) · 직원 대행 제출은 블로그 게시물의 실제 등록 일시.
 *  - 날 세기: 구매 날짜 다음 날이 1일째 = **KST 날짜 차이(포스팅일 − 구매 날짜) ≤ withinDays**.
 *      12/1 구매 → 「3일 안」 = 12/4 23:59:59 KST 까지. 여러 구간을 채우면 **가장 큰 금액**.
 *  - 모든 날짜 계산은 +9시간 정수 연산이다(서버 시간대·JS 로컬 getter 에 기대지 않는다).
 *
 * 화면 사본(직원 화면 구간 입력 검사 · 리뷰어 화면 문구)은 회귀가드(blogFastBonusUtils)가 이 파일과 전 조합 대조한다.
 */

const { kstToday, formatPurchaseDateKo } = require('./blogPurchaseDate');

const MAX_TIERS = 3;   // 1차·2차·3차까지(사용자 확정 2026-12-21)
const MIN_DAYS = 1;
const MAX_DAYS = 30;
const MAX_AMOUNT = 200000;
const KST_MS = 9 * 3600 * 1000;
const DAY_MS = 86400000;

function _bad(reason, error) { return { ok: false, status: 400, reason, error }; }

/** 정수만(숫자 또는 숫자 글자) — 1.5·'1e3'·'-1'·공백·빈 글자는 거절 */
function _int(v) {
  if (typeof v === 'number') return Number.isInteger(v) ? v : NaN;
  if (typeof v === 'string' && /^\d{1,9}$/.test(v.trim())) return Number(v.trim());
  return NaN;
}

/**
 * 요청의 구간표를 읽는다.
 *  · undefined/null = 안 보냄(유지) → { ok:true, provided:false }
 *  · [] = 비움(추가금 없음) · 배열이 아니면 거절
 *  · 일수 1~30 정수 · 앞 단계보다 커야 한다(증가) · 금액 0~200000 정수 · 최대 3차
 * @returns {{ok:true, provided:false}|{ok:true, provided:true, tiers:Array<{withinDays:number, amount:number}>}|{ok:false, status:400, reason:string, error:string}}
 */
function normalizeBlogFastBonus(raw) {
  if (raw === undefined || raw === null) return { ok: true, provided: false };
  if (!Array.isArray(raw)) return _bad('blog_fast_bonus_invalid', '빠른 포스팅 추가금 구간표를 읽지 못했어요. 구간을 다시 입력해 주세요.');
  if (raw.length > MAX_TIERS) return _bad('blog_fast_bonus_too_many', `빠른 포스팅 추가금은 최대 ${MAX_TIERS}차까지 둘 수 있어요.`);
  const tiers = [];
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i];
    if (!r || typeof r !== 'object' || Array.isArray(r)) return _bad('blog_fast_bonus_invalid', `${i + 1}차 구간을 읽지 못했어요. 일수와 금액을 다시 입력해 주세요.`);
    const days = _int(r.withinDays);
    const amount = _int(r.amount);
    if (!Number.isInteger(days) || days < MIN_DAYS || days > MAX_DAYS) return _bad('blog_fast_bonus_days', `${i + 1}차 일수는 ${MIN_DAYS}~${MAX_DAYS} 사이의 정수로 적어 주세요.`);
    if (!Number.isInteger(amount) || amount < 0 || amount > MAX_AMOUNT) return _bad('blog_fast_bonus_amount', `${i + 1}차 금액은 0~${MAX_AMOUNT.toLocaleString('ko-KR')}원 사이의 정수로 적어 주세요.`);
    if (tiers.length && days <= tiers[tiers.length - 1].withinDays) return _bad('blog_fast_bonus_order', `${i + 1}차 일수는 앞 차보다 커야 해요(${tiers[tiers.length - 1].withinDays}일보다 큰 값).`);
    tiers.push({ withinDays: days, amount });
  }
  return { ok: true, provided: true, tiers };
}

/**
 * 저장된 구간표(공고 칸·스냅샷)를 읽는다. 입금 계산은 이 함수의 state 로 갈린다.
 *  · none    = 값 없음(NULL·[]·빈 글자) → 추가금 없음(금액 불변)
 *  · ok      = 읽었고 규칙에 맞음 → tiers
 *  · invalid = 값은 있는데 못 읽음/규칙 위반 → 호출부가 **보류**한다(0 으로 접어 먼저 내보내지 않는다)
 */
function readStoredTiers(value) {
  if (value === null || value === undefined) return { state: 'none', tiers: [] };
  let v = value;
  if (typeof v === 'string') {
    if (!v.trim()) return { state: 'none', tiers: [] };
    try { v = JSON.parse(v); } catch (_) { return { state: 'invalid', tiers: [] }; }
  }
  if (!Array.isArray(v)) return { state: 'invalid', tiers: [] };
  if (!v.length) return { state: 'none', tiers: [] };
  const r = normalizeBlogFastBonus(v);
  if (!r.ok || !r.provided) return { state: 'invalid', tiers: [] };
  return { state: 'ok', tiers: r.tiers };
}

/** 시각 → KST 날짜 'YYYY-MM-DD' (Date·ISO 글자·ms). 못 읽으면 null */
function kstYmd(ts) {
  if (ts === null || ts === undefined || ts === '') return null;
  const d = ts instanceof Date ? ts : new Date(ts);
  if (!Number.isFinite(d.getTime())) return null;
  return kstToday(d);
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

/** (b − a) 일 수. 못 읽으면 null */
function daysBetweenYmd(a, b) {
  const ta = _dayMs(a), tb = _dayMs(b);
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return null;
  return Math.round((tb - ta) / DAY_MS);
}

/** 'YYYY-MM-DD' + n일 */
function addDaysYmd(ymd, n) {
  const t = _dayMs(ymd);
  if (!Number.isFinite(t)) return null;
  const d = new Date(t + n * DAY_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

/**
 * ★ 결정 521 — 추가금 날 세기의 기준일(= 「구매 날짜」) **단일 출처**.
 *  ① 승인 때 직원이 정한 구매 날짜(campaign_applications.purchase_date) → ② 날짜 없는 24시간 승인 줄 = 구매양식 제출일 KST(리뷰 독촉 알림톡의 구매일과 같은 기준 order.submitted_at)
 *  → ③ 둘 다 모르면 null(호출부가 0원으로 접지 않고 보류한다).
 * @returns {{ymd:string|null, source:'assigned'|'submitted'|null}}
 */
function purchaseYmdOf({ assignedYmd, submittedAt } = {}) {
  const a = typeof assignedYmd === 'string' ? assignedYmd.trim() : '';
  if (a && Number.isFinite(_dayMs(a))) return { ymd: a, source: 'assigned' };
  const s = kstYmd(submittedAt);
  if (s) return { ymd: s, source: 'submitted' };
  return { ymd: null, source: null };
}

/** 일수 차이에 해당하는 구간 — 여러 구간이면 가장 큰 금액(같으면 더 작은 일수). 없으면 null */
function tierFor(tiers, days) {
  if (!Array.isArray(tiers) || !Number.isInteger(days)) return null;
  let best = null;
  for (const t of tiers) {
    if (days > t.withinDays) continue;
    if (!best || t.amount > best.amount || (t.amount === best.amount && t.withinDays < best.withinDays)) best = t;
  }
  return best;
}

/**
 * 구간표 + 구매 날짜 + 포스팅 시각 → 추가금.
 *  입력은 **저장된 값만**(NOW() 금지). 호출부(payment.service.blogPayoutOf)가 구간표 상태(none/invalid)를 먼저 가른다.
 * @param {{tiers:Array, purchaseYmd:string|null, postedAt:Date|string|null}} arg  purchaseYmd = 'YYYY-MM-DD'(구매 날짜 · KST)
 * @returns {{bonus:number, tierDays:number|null, days:number|null, issues:string[]}}
 *   issues: blog_purchase_missing(구매 날짜 없음/못 읽음) · blog_posted_missing(포스팅일 없음/못 읽음) · blog_dates_inverted(포스팅이 구매 날짜보다 앞)
 */
function evaluateBonus({ tiers, purchaseYmd, postedAt } = {}) {
  const dYmd = (typeof purchaseYmd === 'string' && Number.isFinite(_dayMs(purchaseYmd))) ? purchaseYmd : null;
  const pYmd = kstYmd(postedAt);
  const issues = [];
  if (!dYmd) issues.push('blog_purchase_missing');
  if (!pYmd) issues.push('blog_posted_missing');
  if (issues.length) return { bonus: 0, tierDays: null, days: null, issues };
  const days = daysBetweenYmd(dYmd, pYmd);
  if (days === null) return { bonus: 0, tierDays: null, days: null, issues: ['blog_purchase_missing'] };
  if (days < 0) return { bonus: 0, tierDays: null, days, issues: ['blog_dates_inverted'] };
  const t = tierFor(tiers, days);
  return { bonus: t ? t.amount : 0, tierDays: t ? t.withinDays : null, days, issues: [] };
}

/* ── 문구(리뷰어 화면 · 모집 안내문) ───────────────────────────────── */
const won = (n) => Number(n).toLocaleString('ko-KR');

/** 「받은 다음 날부터 3일 안에 포스팅하면 +20,000원, 5일 안이면 +10,000원」 — 구간이 없으면 빈 글자 */
function tierSummaryKo(tiers) {
  if (!Array.isArray(tiers) || !tiers.length) return '';
  const parts = tiers.map((t, i) => (i === 0
    ? `구매 다음 날부터 ${t.withinDays}일 안에 포스팅하면 +${won(t.amount)}원`
    : `${t.withinDays}일 안이면 +${won(t.amount)}원`));
  return parts.join(', ');
}

/** 구간별 기한 'YYYY-MM-DD'(= 구매 날짜 + withinDays · 그날 23:59:59 KST 까지) */
function deadlineYmd(purchaseYmd, withinDays) { return addDaysYmd(purchaseYmd, withinDays); }

/** 구간별 「기한 전날」 'YYYY-MM-DD' — 안내(「내일까지 올려서 제출하면 +N원」)를 보내는 날(결정 521) */
function eveYmd(purchaseYmd, withinDays) { return addDaysYmd(purchaseYmd, withinDays - 1); }

/** 구매 날짜 기준 남은 기한 줄들 — 오늘(KST) 기준 아직 안 지난 구간만. 「12월 4일(금)까지 올리면 +20,000원」 (결정 521: 구매 날짜를 알면 구매 전에도 보여 줄 수 있다) */
function remainingLinesKo(tiers, purchaseYmd, todayYmd) {
  if (!Array.isArray(tiers) || !purchaseYmd) return [];
  const out = [];
  for (const t of tiers) {
    const dl = deadlineYmd(purchaseYmd, t.withinDays);
    if (!dl) continue;
    const left = daysBetweenYmd(todayYmd, dl);
    if (left === null || left < 0) continue;
    out.push(`${formatPurchaseDateKo(dl)}까지 올리면 +${won(t.amount)}원`);
  }
  return out;
}

/** 모집 안내문(결정 508 복사 문구)에 더하는 한 줄 — 구간이 없으면 빈 글자 */
function noticeLineKo(tiers) {
  const s = tierSummaryKo(tiers);
  return s ? `빠른 포스팅 추가금: ${s} (원고료와 함께 한 번에 입금)` : '';
}

/** 입금관리 구성 표기 재료 — 「원고료 1,500 + 빠른 포스팅 20,000(3일 안)」 */
function bonusChipKo(bonus, tierDays) {
  if (!(Number(bonus) > 0)) return '';
  return tierDays ? `빠른 포스팅 +${won(bonus)}원(${tierDays}일 안)` : `빠른 포스팅 +${won(bonus)}원`;
}

module.exports = {
  MAX_TIERS, MIN_DAYS, MAX_DAYS, MAX_AMOUNT,
  normalizeBlogFastBonus, readStoredTiers, kstYmd, purchaseYmdOf, daysBetweenYmd, addDaysYmd, tierFor, evaluateBonus,
  tierSummaryKo, deadlineYmd, eveYmd, remainingLinesKo, noticeLineKo, bonusChipKo,
};
