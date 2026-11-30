/* list-scroll-keep.js — ★ 결정 434 보강: 「새로 불러온 [뒤로]」에도 목록 자리를 되돌린다 (리뷰어 홈 index.html · 공유 목록 recruit.html)
 *
 * 무슨 일: 안드로이드 크롬은 공고 화면에서 [뒤로]로 오면 저장된 화면 복원(bfcache)이 아니라 이 화면을 새로 불러온다
 *   (navigation type 'back_forward'). 목록은 받아 온 뒤에 그려서, 크롬이 기억한 자리로 돌려놓을 때는 문서가 아직 짧아
 *   리뷰어가 맨 위 가까이에 떨어졌다(실측 홈 1274→104 · 공유 목록 425→56). 아이폰 사파리는 저장된 화면 복원이라 괜찮다.
 *
 * 규칙(한 곳):
 *   - 떠날 때(pagehide)·가려질 때(visibilitychange hidden) 지금 자리 + 꼬리표(화면이 정한 「무엇을 보고 있었나」)를
 *     sessionStorage 'lsk1:' + 경로 + 주소의 ?뒤 에 적는다. 꼬리표가 비면(목록이 아닌 탭 · 아직 안 그려짐) 지운다.
 *   - 'back_forward' 로 **새로** 시작한 문서에서만 켜진다. 보통 열기·새로고침·저장된 화면 복원(이 스크립트가 다시 돌지 않는다)은 손대지 않는다.
 *   - 화면이 목록을 그린 뒤 ListScrollKeep.ready(꼬리표 함수)를 부르면 — 꼬리표가 같을 때 한 번 되돌린다.
 *     문서가 아직 짧으면 자랄 때까지(0.1초 간격) 기다리고, 1.2초 동안 안 자라면 문서 끝까지만(clamp).
 *   - 리뷰어가 먼저 손대면(터치·휠·마우스·스크롤 키) 하지 않는다 · 문서 시작부터 8초 넘으면 포기 · 한 번 끝나면 다시 안 한다.
 *   - 방문 기록·주소·서버를 건드리지 않는다(history·fetch 0 · 브라우저 자체 복원 history.scrollRestoration 도 그대로).
 *   - 무엇이든 막히면(저장소·performance 없음) 아무것도 안 한다 = 종전 동작.
 */
(function (w) {
  'use strict';
  if (!w || w.ListScrollKeep) return;
  var PREFIX = 'lsk1:';
  var GIVE_UP_MS = 8000;   // 문서 시작부터 — 이보다 늦게 그려지면 끌어가지 않는다
  var SETTLE_MS = 1200;    // 다 그렸는데 짧을 때, 이만큼 더 안 자라면 끝까지만
  var TICK_MS = 100;
  var d = w.document;
  var state = 'off';       // off | armed | done
  var why = '';
  var saved = null, tagFn = null, isReady = false, lastH = -1, lastGrowAt = 0, tickT = 0, giveT = 0;
  var USER_EVENTS = ['touchstart', 'wheel', 'mousedown', 'keydown'];
  var SCROLL_KEYS = { ArrowUp: 1, ArrowDown: 1, PageUp: 1, PageDown: 1, Home: 1, End: 1, ' ': 1, Spacebar: 1 };

  function now() { try { return w.performance.now(); } catch (_) { return 0; } }
  function key() { try { return PREFIX + w.location.pathname + (w.location.search || ''); } catch (_) { return ''; } }
  function navType() {
    try {
      var e = w.performance.getEntriesByType && w.performance.getEntriesByType('navigation')[0];
      if (e && e.type) return e.type;
    } catch (_) {}
    try { if (w.performance.navigation && w.performance.navigation.type === 2) return 'back_forward'; } catch (_) {}
    return '';
  }
  function curY() { return w.scrollY || w.pageYOffset || (d && d.documentElement && d.documentElement.scrollTop) || 0; }
  function docH() {
    var de = d && d.documentElement, b = d && d.body;
    return Math.max(de ? de.scrollHeight || 0 : 0, b ? b.scrollHeight || 0 : 0);
  }
  function maxY() {
    var de = d && d.documentElement;
    return Math.max(0, docH() - (w.innerHeight || (de && de.clientHeight) || 0));
  }
  function tagNow() { try { return tagFn ? String(tagFn() || '') : ''; } catch (_) { return ''; } }
  function onUser(e) {
    if (e && e.type === 'keydown' && !SCROLL_KEYS[e.key]) return;
    finish('user');
  }
  function listen(on) {
    for (var i = 0; i < USER_EVENTS.length; i++) {
      try {
        if (on) w.addEventListener(USER_EVENTS[i], onUser, { capture: true, passive: true });
        else w.removeEventListener(USER_EVENTS[i], onUser, true);
      } catch (_) {}
    }
  }
  function finish(r) {
    if (state !== 'armed') return;
    state = 'done'; why = r;
    listen(false);
    try { if (tickT) w.clearTimeout(tickT); if (giveT) w.clearTimeout(giveT); } catch (_) {}
    tickT = giveT = 0;
  }
  function attempt() {
    tickT = 0;
    if (state !== 'armed' || !isReady) return;
    var tg = tagNow();
    if (!tg || tg !== saved.tag) return finish('tag');
    var t = now(), h = docH(), m = maxY();
    if (h !== lastH) { lastH = h; lastGrowAt = t; }
    if (m + 1 >= saved.y) { w.scrollTo(0, saved.y); return finish('restored'); }
    if (t - lastGrowAt >= SETTLE_MS) { if (m > curY()) w.scrollTo(0, m); return finish('clamped'); }
    tickT = w.setTimeout(attempt, TICK_MS);
  }
  /** 화면이 목록을 다 그린 자리에서 부른다. fn() = 지금 보고 있는 것의 꼬리표(빈 글자 = 되돌릴 대상 아님). */
  function ready(fn) {
    if (typeof fn === 'function') tagFn = fn;
    if (state !== 'armed') return false;
    isReady = true;
    if (!tickT) attempt();
    return state === 'done' && why === 'restored';
  }
  function save() {
    var k = key();
    if (!k) return;
    try {
      var ss = w.sessionStorage;
      // 되돌리기 전에 또 떠나면 — 지금(맨 위 근처)이 아니라 받아 둔 자리를 그대로 남긴다
      if (state === 'armed' && saved) { ss.setItem(k, JSON.stringify(saved)); return; }
      var tg = tagNow();
      if (!tg) { ss.removeItem(k); return; }
      ss.setItem(k, JSON.stringify({ y: Math.round(curY()), tag: tg }));
    } catch (_) {}
  }

  try {
    if (navType() === 'back_forward') {
      var raw = w.sessionStorage.getItem(key());
      var s = raw ? JSON.parse(raw) : null;
      if (s && typeof s.y === 'number' && s.y >= 1 && s.tag) {
        saved = { y: Math.round(s.y), tag: String(s.tag) };
        state = 'armed';
        listen(true);
        giveT = w.setTimeout(function () { finish('timeout'); }, Math.max(0, GIVE_UP_MS - now()));
      }
    }
  } catch (_) { state = 'off'; }
  try { w.addEventListener('pagehide', function () { save(); finish('leave'); }); } catch (_) {}
  try { d.addEventListener('visibilitychange', function () { if (d.visibilityState === 'hidden') save(); }); } catch (_) {}

  w.ListScrollKeep = {
    ready: ready,
    save: save,
    _state: function () { return { state: state, why: why, saved: saved }; },
  };
})(typeof window !== 'undefined' ? window : this);
