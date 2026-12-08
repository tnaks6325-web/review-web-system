/* 화면 덜컹 밀림(CLS) 방지 도우미 — 결정 473.
   「나중에 도착한 칸이 위에 끼어들어, 이미 보이던 칸을 아래로 밀어내는」 것을 막는다.
   방법: 아래 칸을 자리는 그대로 둔 채(visibility:hidden — 높이·여백·배치 0 변경) 위 칸의 응답이 정리될 때까지만 가렸다가 보인다.
        가려져 있는 동안 자리가 바뀌는 것은 사람 눈에도, 브라우저의 밀림 계산에도 잡히지 않는다.
   ★ 최종 화면(다 도착한 뒤의 모양)은 바꾸지 않는다 — 가리는 것은 visibility 하나뿐.
   ★ fail-open — 응답이 실패해도, 아예 안 와도(제한 시간), 이 스크립트가 못 돌아도(CSS 안전장치 3초) 칸은 보인다.
   사용: RhSettle.holdUntil(칸, [약속, …], 제한ms)  — 약속은 성공이든 실패든 「끝났다」로 센다. */
(function (g) {
  'use strict';
  var DEFAULT_MAX = 2500;   // CSS 안전장치(3초)보다 짧게 — JS 가 먼저 정상 해제
  try {
    var d = g.document;
    if (d && d.createElement && d.head && !(d.getElementById && d.getElementById('rhSettleCss'))) {
      var st = d.createElement('style');
      st.setAttribute('id', 'rhSettleCss');
      st.textContent = '@keyframes rhHoldFailsafe{to{visibility:visible}}'
        + '.rh-hold{visibility:hidden;animation:rhHoldFailsafe 0s linear 3s forwards}'
        + '.rh-hold .rh-keep{visibility:visible}';   // 가려진 칸 안에서도 「불러오는 중」 줄처럼 계속 보여야 하는 것(자리·모양은 그대로)
      d.head.appendChild(st);
    }
  } catch (_) { /* 스타일을 못 넣으면 가리지도 않는다 — 아래 holdUntil 은 클래스만 붙이므로 눈에 영향 없음 */ }

  function holdUntil(el, promises, maxMs) {
    if (!el || !el.classList) return null;
    var list = [];
    try { list = Array.prototype.slice.call(promises || []); } catch (_) { list = []; }
    list = list.filter(function (p) { return p && typeof p.then === 'function'; });
    if (!list.length) return null;
    el.classList.add('rh-hold');
    el.__rhHolds = (el.__rhHolds || 0) + 1;
    var finished = false, timer = null;
    function finish() {
      if (finished) return;
      finished = true;
      if (timer) { try { clearTimeout(timer); } catch (_) {} timer = null; }
      el.__rhHolds = Math.max(0, (el.__rhHolds || 1) - 1);
      if (!el.__rhHolds) { try { el.classList.remove('rh-hold'); } catch (_) {} }
    }
    var ms = Number(maxMs);
    timer = setTimeout(finish, ms > 0 ? ms : DEFAULT_MAX);
    var settled = list.map(function (p) { return p.then(function () {}, function () {}); });
    Promise.all(settled).then(finish, finish);
    return { release: finish };
  }

  g.RhSettle = { holdUntil: holdUntil };
})(window);
