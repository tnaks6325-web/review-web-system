/* ══════════════════════════════════════════════════════════════
   블로그체험단 「빠른 포스팅 추가금」 리뷰어 화면 문구 (결정 512)

   서버 `utils/blogFastBonus.js` 의 문구·날짜 계산 사본이다 — **사본을 따로 고치지 않는다**.
   회귀가드(blogFastBonusUtils.test.js)가 이 파일을 vm 으로 실행해 서버와 전 조합(구간·날짜·경계)을 글자 그대로 대조한다.
   · 날 세기: 받은 날 다음 날이 1일째 — 「3일 안」 = 받은 날 + 3일 밤 12시까지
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

  /** 「받은 다음 날부터 3일 안에 포스팅하면 +20,000원, 5일 안이면 +10,000원」 — 구간이 없으면 빈 글자 */
  function summary(tiers) {
    var ts = clean(tiers);
    if (!ts.length) return '';
    return ts.map(function (t, i) {
      return i === 0
        ? '받은 다음 날부터 ' + t.withinDays + '일 안에 포스팅하면 +' + won(t.amount) + '원'
        : t.withinDays + '일 안이면 +' + won(t.amount) + '원';
    }).join(', ');
  }

  /** 받았어요를 누른 뒤의 남은 기한 줄들 — 오늘(서버 KST) 기준 아직 안 지난 구간만. 「12월 4일(금)까지 올리면 +20,000원」 */
  function remaining(tiers, deliveredYmd, todayYmd) {
    var ts = clean(tiers), out = [];
    if (!deliveredYmd) return out;
    for (var i = 0; i < ts.length; i++) {
      var dl = addDays(deliveredYmd, ts[i].withinDays);
      if (!dl) continue;
      var left = daysBetween(todayYmd, dl);
      if (left === null || left < 0) continue;
      out.push(ko(dl) + '까지 올리면 +' + won(ts[i].amount) + '원');
    }
    return out;
  }

  root.BlogFastBonus = { addDays: addDays, daysBetween: daysBetween, ko: ko, summary: summary, remaining: remaining };
})(typeof window !== 'undefined' ? window : this);
