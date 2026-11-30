/* 리뷰어 홈 — 휴대폰 뒤로가기로 열린 창 닫기 (결정 372)
 *
 * 창(시트·팝업)이 열릴 때 같은 주소로 히스토리 한 칸을 쌓는다(결정 078 과 같은 방식 — 주소는 그대로).
 * 뒤로가기(popstate)가 오면 맨 위 창 하나만 닫고 홈에 남는다.
 * 창을 제 단추로 닫으면 쌓아 둔 칸을 조용히 되돌린다 → 그다음 뒤로가기 한 번에 페이지를 떠난다(두 번 누르기 없음).
 *  · 같은 창을 다시 열면(내용만 바꿈) 칸을 더 쌓지 않는다.
 *  · 닫자마자 다른 창을 열면(경고 → 참여상품 정보, 참여상품 정보 → 1:1 대화) 칸을 되돌리지 않고 새 창이 이어 쓴다.
 *  · 창을 연 채 다른 화면으로 가는 단추는 leave(url) — 창 칸을 그 주소로 바꿔(location.replace) 돌아왔을 때 헛 칸이 남지 않는다.
 *  · 창을 연 채 새로고침하거나 「앞으로」로 닫힌 창 칸에 돌아오면 칸만 남는다(창은 없음). 그 칸에서 뒤로가기가
 *    아무것도 닫지 못하면 한 번 더 뒤로 가서 「한 번 눌러 떠나기」를 지킨다. 첫 창을 열 때의 깊이를 기준으로 센다.
 *  · 하단 탭 전환은 쌓지 않는다.
 * history API 가 없거나 막히면 아무 일도 하지 않는다(창은 단추로 종전처럼 닫힌다).
 * back(fallback, from) — 화면을 떠나 들어온 칸으로 되돌아가기(결정 434 · 판단은 결정 413 규칙 5 와 같음).
 */
(function (w) {
  'use strict';
  if (!w || w.RhSheetBack) return;
  var KEY = 'rhSheetDepth';
  var stack = [];       // 열린 창 [{ id, close }] — 맨 뒤가 맨 위
  var base = 0;         // 첫 창을 열 때의 칸 깊이(새로고침 뒤 남은 칸 위에서도 셈이 맞게)
  var owed = 0;         // 단추로 닫혀 되돌려야 할 칸 수
  var timer = null;
  var leaving = false;
  var selfNav = false;  // 되돌리기(go(-n))가 일으킨 popstate 는 사람의 뒤로가기가 아니다
  var lastDepth = 0;

  function depthOf(state) {
    var d = state && state[KEY];
    return typeof d === 'number' && d > 0 ? d : 0;
  }
  function curDepth() {
    try { return depthOf(w.history.state); } catch (_) { return 0; }
  }
  function stamp(push) {
    var st = {}; st[KEY] = base + stack.length;
    lastDepth = st[KEY];
    try {
      if (push) w.history.pushState(st, '', w.location.href);
      else w.history.replaceState(st, '', w.location.href);
    } catch (_) {}
  }
  function indexOf(id) {
    for (var i = 0; i < stack.length; i++) if (stack[i].id === id) return i;
    return -1;
  }
  function flush() {
    timer = null;
    var n = owed; owed = 0;
    if (!n || leaving) return;
    selfNav = true;
    try { w.history.go(-n); } catch (_) { selfNav = false; }
  }

  function opened(id, close) {
    if (!id || indexOf(id) >= 0) return;          // 이미 열린 창 = 칸 그대로
    if (!stack.length && !owed) base = curDepth();
    stack.push({ id: id, close: close });
    if (owed > 0) { owed--; stamp(false); return; } // 방금 닫힌 창의 칸을 이어 쓴다
    stamp(true);
  }

  function closed(id) {
    var i = indexOf(id);
    if (i < 0) return;                             // 뒤로가기로 이미 빠졌거나 등록된 적 없음 → 두 번 되돌리지 않는다
    stack.splice(i, 1);
    owed++;
    if (!timer) timer = w.setTimeout(flush, 0);
  }

  function leave(url) {
    var onSheetEntry = (stack.length > 0 || owed > 0) && curDepth() > base;
    if (timer) { try { w.clearTimeout(timer); } catch (_) {} timer = null; }
    owed = 0; stack = []; leaving = true;
    // ★ 결정 403 후속(PR #1867 리뷰) — 이 화면으로 [뒤로] 돌아올 칸의 깊이로 맞춘다: 창 칸을 바꿔 끼우면(replace)
    //   그 아래 칸(base)으로, 새 칸으로 떠나면(assign) 지금 칸으로 돌아온다. 안 맞추면 되살아난 화면의
    //   popstate 를 「창 없는 헛 칸」으로 보고 한 번 더 뒤로 가서 이 화면을 건너뛰었다.
    lastDepth = onSheetEntry ? base : curDepth();
    try {
      if (onSheetEntry) w.location.replace(url);
      else w.location.assign(url);
    } catch (_) { w.location.href = url; }
  }

  // ★ 결정 434(모집안내 점검 M1) — 이 화면을 떠나 「들어온 칸」으로 되돌아가기. 판단은 결정 413 규칙 5(리뷰 제출 화면
  //   search-app.js _rvLeaveHome)와 같다: 앞 화면(document.referrer)이 같은 출처이고 from(경로 정규식 · 없으면 같은 출처 전부)에
  //   맞고 기록이 충분하면 history.go(-(1 + 창 칸 수)) — 그 화면이 보던 자리(스크롤)·저장된 화면 그대로 돌아오고 새 칸 0.
  //   되돌아가지 못하고 4초 넘게 이 문서에 남으면 fallback 을 replace. 그 밖(바로 연 링크·새 탭·다른 사이트·다른 화면·기록 없음) =
  //   location.replace(fallback) — 새 칸을 쌓지 않는다(그다음 [뒤로]가 방금 나온 화면으로 되돌아가지 않게).
  //   반환: 'back' | 'replace'. 공고 화면 위쪽 ← 가 쓴다.
  var backTimer = null;
  function back(fallback, from) {
    var url = fallback || '/';
    var same = false;
    try {
      var ref = w.document && w.document.referrer;
      if (ref) {
        var r = new URL(ref, w.location.href);
        same = r.origin === w.location.origin && (!from || from.test(r.pathname));
      }
    } catch (_) { same = false; }
    var steps = 1 + curDepth();
    if (timer) { try { w.clearTimeout(timer); } catch (_) {} timer = null; }
    owed = 0; stack = []; leaving = true;
    try {
      if (same && w.history && w.history.length > steps) {
        w.history.go(-steps);
        if (backTimer) { try { w.clearTimeout(backTimer); } catch (_) {} }
        backTimer = w.setTimeout(function () { backTimer = null; try { w.location.replace(url); } catch (_) {} }, 4000);
        return 'back';
      }
    } catch (_) {}
    try { w.location.replace(url); } catch (_) { try { w.location.href = url; } catch (__) {} }
    return 'replace';
  }

  lastDepth = curDepth();
  w.addEventListener('popstate', function (e) {
    var d = depthOf(e && e.state);
    if (selfNav) { selfNav = false; lastDepth = d; return; }
    var target = d - base;
    if (target < 0) target = 0;
    // 닫을 창을 먼저 떼어 낸 뒤 닫는다 — 닫히면서 곧바로 여는 다음 창(미제출 경고 → 계정 안내)은
    // opened() 로 새 칸을 받아 남는다(PR #1826 코드 리뷰: 반복이 새 창까지 같이 닫던 문제).
    var toClose = stack.length > target ? stack.splice(target) : [];
    var closedAny = toClose.length > 0;
    for (var i = toClose.length - 1; i >= 0; i--) {
      var top = toClose[i];
      try { if (top && typeof top.close === 'function') top.close(); } catch (_) {}
    }
    var wasted = !closedAny && !stack.length && !owed && !leaving && d < lastDepth;
    lastDepth = d;
    // 창 없는 헛 칸에서 누른 뒤로가기 — 화면이 그대로면 한 번 더 뒤로(사람 입장에선 한 번 눌러 떠나기).
    if (wasted) { try { w.history.back(); } catch (_) {} }
  });
  // 다른 화면으로 넘어가는 중에는 되돌리기를 부르지 않는다(이동이 취소되지 않게).
  w.addEventListener('pagehide', function () {
    leaving = true;
    // back() 의 「못 떠나면 홈」 예약은 이 문서가 실제로 떠나면 거둔다(저장된 화면으로 되살아나도 홈으로 튕기지 않게).
    if (backTimer) { try { w.clearTimeout(backTimer); } catch (_) {} backTimer = null; }
  });
  w.addEventListener('pageshow', function (e) {
    leaving = false;
    // 저장된 화면 복원(bfcache)으로 돌아오면 셈을 지금 칸 기준으로 다시 맞춘다(창은 떠날 때 이미 비웠다).
    if (e && e.persisted) { stack = []; owed = 0; lastDepth = curDepth(); }
  });

  // depth() = 지금 칸이 이 문서의 첫 칸보다 몇 칸 위인지(창 칸 수) — 읽기만 한다(결정 413: 리뷰 제출 화면이
  //   떠날 때 창 칸까지 한 번에 건너 들어온 칸으로 되돌아가려고 쓴다). 홈·공고 화면은 쓰지 않는다.
  w.RhSheetBack = { opened: opened, closed: closed, leave: leave, depth: curDepth, back: back };
})(typeof window !== 'undefined' ? window : this);
