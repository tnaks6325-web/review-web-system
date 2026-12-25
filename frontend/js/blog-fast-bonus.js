/* ══════════════════════════════════════════════════════════════
   블로그체험단 「빠른 포스팅 추가금」 리뷰어 화면 문구 (결정 512 → 521: 「받았어요」 없음 · 구매 날짜 기준)

   서버 `utils/blogFastBonus.js` 의 문구·날짜 계산 사본이다 — **사본을 따로 고치지 않는다**.
   회귀가드(blogFastBonusUtils.test.js)가 이 파일을 vm 으로 실행해 서버와 전 조합(구간·날짜·경계)을 글자 그대로 대조한다.
   · 날 세기: 구매 날짜 다음 날이 1일째 — 「3일 안」 = 구매 날짜 + 3일 밤 12시까지
   · 모든 날짜는 'YYYY-MM-DD'(KST) 글자로만 다룬다(JS Date 의 지역 시간대 getter 를 쓰지 않는다)
   ══════════════════════════════════════════════════════════════ */
(function (root) {
  'use strict';
  var DAY_MS = 86400000;
  var DOW = '일월화수목금토';

  function dayMs(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s == null ? '' : s));
    if (!m) return NaN;
    var y = +m[1], mo = +m[2], d = +m[3];
    var t = Date.UTC(y, mo - 1, d), c = new Date(t);
    if (c.getUTCFullYear() !== y || c.getUTCMonth() !== mo - 1 || c.getUTCDate() !== d) return NaN;
    return t;
  }
  function pad(n) { return String(n).padStart(2, '0'); }
  function addDays(ymd, n) {
    var t = dayMs(ymd);
    if (!isFinite(t)) return null;
    var d = new Date(t + n * DAY_MS);
    return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
  }
  function daysBetween(a, b) {
    var ta = dayMs(a), tb = dayMs(b);
    if (!isFinite(ta) || !isFinite(tb)) return null;
    return Math.round((tb - ta) / DAY_MS);
  }
  /** 「12월 4일(금)」 — 못 읽으면 빈 글자 */
  function ko(ymd) {
    var t = dayMs(ymd);
    if (!isFinite(t)) return '';
    var d = new Date(t);
    return (d.getUTCMonth() + 1) + '월 ' + d.getUTCDate() + '일(' + DOW[d.getUTCDay()] + ')';
  }
  function won(n) { return Number(n).toLocaleString('ko-KR'); }

  /** 화면이 받은 구간표를 쓸 수 있는 모양으로만 거른다(서버가 이미 규칙을 지킨 값을 준다 — 못 읽으면 빈 목록 = 안내 없음) */
  function clean(tiers) {
    if (!Array.isArray(tiers)) return [];
    var out = [];
    for (var i = 0; i < tiers.length; i++) {
      var t = tiers[i];
      if (!t || !Number.isInteger(t.withinDays) || !Number.isInteger(t.amount) || t.withinDays < 1 || t.amount < 0) return [];
      out.push({ withinDays: t.withinDays, amount: t.amount });
    }
    return out;
  }

  /** 「구매 다음 날부터 3일 안에 포스팅하면 +20,000원, 5일 안이면 +10,000원」 — 구간이 없으면 빈 글자 */
  function summary(tiers) {
    var ts = clean(tiers);
    if (!ts.length) return '';
    return ts.map(function (t, i) {
      return i === 0
        ? '구매 다음 날부터 ' + t.withinDays + '일 안에 포스팅하면 +' + won(t.amount) + '원'
        : t.withinDays + '일 안이면 +' + won(t.amount) + '원';
    }).join(', ');
  }

  /** 구매 날짜 기준 남은 기한 줄들 — 오늘(서버 KST) 기준 아직 안 지난 구간만. 「12월 4일(금)까지 올리면 +20,000원」 */
  function remaining(tiers, purchaseYmd, todayYmd) {
    var ts = clean(tiers), out = [];
    if (!purchaseYmd) return out;
    for (var i = 0; i < ts.length; i++) {
      var dl = addDays(purchaseYmd, ts[i].withinDays);
      if (!dl) continue;
      var left = daysBetween(todayYmd, dl);
      if (left === null || left < 0) continue;
      out.push(ko(dl) + '까지 올리면 +' + won(ts[i].amount) + '원');
    }
    return out;
  }

  /* ── 「+α」 표시 (사용자 확정 2026-12-21 ④) ─────────────────────────────────────────────
     블로거에게 원고료(리뷰비) 금액이 보이는 곳에서, **빠른 포스팅 추가금 조건(구간표)이 있는 공고에만** 금액 옆에 강조색으로 붙인다.
     · 표시일 뿐이다 — 합계 숫자는 바꾸지 않고, 약속 금액(구간표의 숫자)은 적지 않는다(구매 날짜·포스팅 날에 따라 달라지므로 「+α」).
     · 색 = 리뷰어 화면에 이미 쓰는 주황 글자색(#B45309 — 「리뷰 미제출」 같은 표지) · 흰 바탕/옅은 초록(리뷰비 배지)/옅은 주황 위에서 대비 4.5:1 이상.
     · 구간표를 못 읽으면(옛 서버·깨진 값) 그리지 않는다(hasTiers=false). */
  var ALPHA_COLOR = '#B45309';
  var ALPHA_COLOR_ON_BADGE = '#92400E';   // 옅은 초록 리뷰비 배지(.fee.rev) 위에서는 한 단계 진한 같은 계열 — #B45309 는 거기서 대비 4.43 이라 4.5 에 모자란다
  function hasTiers(v) {
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch (_) { return false; } }
    return clean(v).length > 0;
  }
  function ensureAlphaCss() {
    try {
      if (typeof document === 'undefined' || !document || !document.head || document.getElementById('bfbAlphaCss')) return;
      var s = document.createElement('style');
      s.id = 'bfbAlphaCss';
      s.textContent = '.bfb-alpha{color:' + ALPHA_COLOR + ';font-weight:800;margin-left:3px;white-space:nowrap}.fee.rev .bfb-alpha{color:' + ALPHA_COLOR_ON_BADGE + '}';
      document.head.appendChild(s);
    } catch (_) { /* 스타일을 못 심어도 글자(+α)는 그대로 읽힌다 */ }
  }
  function alphaHtml() {
    ensureAlphaCss();
    return '<span class="bfb-alpha" title="이 공고는 빠른 포스팅 추가금이 더 붙을 수 있어요">+α</span>';
  }

  root.BlogFastBonus = { addDays: addDays, daysBetween: daysBetween, ko: ko, summary: summary, remaining: remaining, hasTiers: hasTiers, alphaHtml: alphaHtml, ALPHA_COLOR: ALPHA_COLOR, ALPHA_COLOR_ON_BADGE: ALPHA_COLOR_ON_BADGE };
})(typeof window !== 'undefined' ? window : this);
