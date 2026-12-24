/* ══════════════════════════════════════════════════════════════
   pwa.js — 리뷰어 페이지 공용 모듈
   (1) 인앱브라우저 안내 띠(아래 IARC-INAPP-BANNER 구간) — 판정·CSS·글·단추 동작이 전부 이 한 구간에 있다
   (2) 서비스워커 등록 (설치 가능 PWA)
   (3) 인앱브라우저(카카오톡) → 기본 브라우저 탈출
   index.html / search.html / recruit.html / campaign.html 에서 </body> 직전 include.
   ★ 결정 453 — 인앱 안내(띠·카카오 이동)는 「맨 위 화면」에서만 한다. 구매양식 틀(iframe = campaign.html 안 search.html?embed=1)
     안에서는 띠가 양식 맨 아래에 붙어 [구매양식 제출]을 덮었고, 카카오톡은 틀 주소(참여 열쇠 holdToken 포함)로 외부 이동을 시도했다.
     띠는 화면 맨 위 흐름 안(고정 아님)이라 어떤 단추도 덮지 않는다. 판정이 예외로 끝나면(교차 출처 틀) 틀로 접는다(fail-closed).
   ★ 결정 528(안 2) — 띠를 처음부터. 이 파일은 body 맨 끝에서 도착해서, 띠가 그때 서면 이미 그려진 화면 통째가 띠 높이(≈166px)만큼 내려갔다(CLS).
     그래서 아래 구간을 campaign.html · index.html 의 <body> 바로 뒤 동기 script(id=inapp-banner-first)에 글자까지 똑같이 한 벌 더 둔다
     (본문보다 먼저 돌아 띠가 첫 그림부터 서 있다 · 인앱이 아닌 방문자는 판정에서 바로 끝나 변화 0 · 새 요청 0).
     ★ 구간을 고치면 두 화면의 사본도 같이 고친다 — server/tests/campaignInappBannerLayoutShift.test.js 가 글자 대조(드리프트 가드)한다.
     ★ 같은 화면에서 한 번만 돈다(window.__iarevInapp 에 판정을 남김) — 먼저 돈 쪽이 띠를 세우면 이 파일의 구간은 아무것도 안 한다(닫은 띠가 다시 뜨지 않는다).
   ══════════════════════════════════════════════════════════════ */
/* ═══ IARC-INAPP-BANNER:BEGIN — campaign.html · index.html 의 <script id="inapp-banner-first"> 와 글자까지 같아야 한다(시험이 대조) ═══ */
(function () {
  'use strict';
  try {
    if (window.__iarevInapp !== undefined) return;
    window.__iarevInapp = '';
    var isTop = false;
    try { isTop = (window.top === window); } catch (_) { isTop = false; }
    if (!isTop) return; // 틀(iframe) 안: 안내·외부 이동 없음 (바깥 화면이 한다)
    var ua = navigator.userAgent || '';
    var isStandalone =
      (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
      window.navigator.standalone === true;
    if (isStandalone) return; // 이미 설치된 PWA(스탠드얼론)로 실행 중이면 탈출 불필요
    if (/KAKAOTALK/i.test(ua)) { window.__iarevInapp = 'kakao'; return; } // 카카오톡: 이동은 아래 pwa.js 가 한다 — 띠는 없음
    var isAndroid = /Android/i.test(ua);
    // 카카오 외 주요 인앱 WebView (자동 탈출 스킴이 없어 안내 배너로 처리)
    var isOtherInApp =
      /Instagram/i.test(ua) ||
      /FBAN|FBAV|FB_IAB/i.test(ua) ||      // 페이스북
      /\bLine\//i.test(ua) ||              // 라인
      /NAVER\(inapp|NAVER/i.test(ua) ||    // 네이버 앱
      /DaumApps|DaumDevice/i.test(ua) ||   // 다음
      /\bBAND\//i.test(ua);                // 밴드
    if (!isOtherInApp) return;
    window.__iarevInapp = 'banner';

    var showBanner = function () {
      if (document.getElementById('iarev-inapp-banner')) return;

      // 결정 453: 화면 맨 위 흐름 안(position:relative) — 고정(fixed)·맨 아래(bottom:0) 금지(아래 단추를 덮는다)
      var css = document.createElement('style');
      css.textContent =
        '#iarev-inapp-banner{position:relative;box-sizing:border-box;width:100%;z-index:1;' +
        'background:#191F28;color:#fff;padding:calc(14px + env(safe-area-inset-top)) 18px 14px;' +
        'font-family:-apple-system,BlinkMacSystemFont,"Noto Sans KR",sans-serif;}' +
        '#iarev-inapp-banner .t{font-size:.95rem;font-weight:700;margin-bottom:4px;padding-right:44px;}' +
        '#iarev-inapp-banner .d{font-size:.82rem;color:#C2C8D2;line-height:1.5;margin-bottom:12px;}' +
        '#iarev-inapp-banner .row{display:flex;gap:8px;}' +
        '#iarev-inapp-banner button{flex:1;padding:12px;border:none;border-radius:11px;font-size:.92rem;font-weight:800;cursor:pointer;}' +
        '#iarev-inapp-banner .open{background:#3182f6;color:#fff;}' +
        '#iarev-inapp-banner .copy{background:#363C46;color:#fff;}' +
        '#iarev-inapp-banner .x{position:absolute;top:calc(4px + env(safe-area-inset-top));right:4px;background:none;border:none;color:#8A92A0;font-size:24px;line-height:1;min-width:44px;min-height:44px;width:44px;padding:0;flex:none;}';
      document.head.appendChild(css);

      var box = document.createElement('div');
      box.id = 'iarev-inapp-banner';
      box.innerHTML =
        '<button class="x" aria-label="닫기">&times;</button>' +
        '<div class="t">기본 브라우저에서 열어주세요</div>' +
        '<div class="d">원활한 이용을 위해 Chrome·Safari 등 기본 브라우저로 여는 것을 권장합니다.' +
        ' 우측 상단 메뉴(⋮ 또는 ···)에서 “다른 브라우저로 열기”를 선택하거나, 링크를 복사해 붙여넣으세요.</div>' +
        '<div class="row">' +
        (isAndroid ? '<button class="open">브라우저로 열기</button>' : '') +
        '<button class="copy">링크 복사</button>' +
        '</div>';
      document.body.insertBefore(box, document.body.firstChild); // 맨 위 흐름 안

      box.querySelector('.x').addEventListener('click', function () { box.remove(); });

      var copyBtn = box.querySelector('.copy');
      copyBtn.addEventListener('click', function () {
        var url = location.href;
        var done = function () {
          copyBtn.textContent = '복사됨 ✓';
          setTimeout(function () { copyBtn.textContent = '링크 복사'; }, 1800);
        };
        var fallbackCopy = function () {
          try {
            var ta = document.createElement('textarea');
            ta.value = url; ta.style.position = 'fixed'; ta.style.opacity = '0';
            document.body.appendChild(ta); ta.focus(); ta.select();
            document.execCommand('copy'); document.body.removeChild(ta); done();
          } catch (_) { /* noop */ }
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(url).then(done).catch(fallbackCopy);
        } else {
          fallbackCopy();
        }
      });

      var openBtn = box.querySelector('.open');
      if (openBtn) {
        openBtn.addEventListener('click', function () {
          // 안드로이드: Chrome intent 로 외부 전환 시도
          var u = location.href.replace(/^https?:\/\//, '');
          location.href = 'intent://' + u +
            '#Intent;scheme=https;package=com.android.chrome;end';
        });
      }
    };

    // body 가 이미 있으면 바로(= 첫 그림 전) · 아직 없으면(head 에서 불렸을 때) 만들어지는 대로
    if (document.body) {
      showBanner();
    } else {
      document.addEventListener('DOMContentLoaded', showBanner);
    }
  } catch (_) { /* 띠는 덤 — 실패해도 화면·서비스워커·카카오 이동에 영향 없다 */ }
})();
/* ═══ IARC-INAPP-BANNER:END ═══ */

(function () {
  'use strict';

  /* ── 1) 서비스워커 등록 ─────────────────────────────── */
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('/sw.js').catch(function () { /* noop */ });
    });
  }

  /* ── 2) 카카오톡 인앱 → 기본 브라우저로 자동 전환 — 맨 위 화면에서만 (결정 453) ─────────── */
  // 판정(맨 위 화면 · 설치 앱 아님 · 카카오)은 위 IARC-INAPP-BANNER 구간 한 곳이 하고, 결과만 읽는다(사본 없음).
  if (window.__iarevInapp !== 'kakao') return;

  /* 현재 URL 그대로 → ?r=CODE 보존 */
  var GUARD = 'iarev_kakao_escaped';
  try {
    if (!sessionStorage.getItem(GUARD)) {
      sessionStorage.setItem(GUARD, '1'); // 왕복 루프 방지: 세션당 1회만
      location.href = 'kakaotalk://web/openExternal?url=' + encodeURIComponent(location.href);
    }
  } catch (_) {
    location.href = 'kakaotalk://web/openExternal?url=' + encodeURIComponent(location.href);
  }
})();

/* ══════════════════════════════════════════════════════════════
   ★ 결정 454 — 새 배포 알림 (L4 · 보강 2026-12-04)  (위 인앱 브라우저 부분과 상관없는 따로 구분된 함수 묶음 — 파일 맨 끝)
   며칠씩 켜 둔 홈 화면 앱은 배포 뒤에도 어제의 화면 코드로 돈다. 앱이 앞으로 돌아왔을 때(visibilitychange · 10분 이상 간격 ·
   앞에 있는 동안은 30분마다) 이 화면이 처음 열 때와 달라졌으면, 또는 서비스워커가 바뀌어 넘어가면(controllerchange)
   「새 버전이 있어요 — 새로고침」 작은 안내를 띄운다.
   ★ 무엇으로 비교하나(보강): ① 이 화면 HTML 의 표식(ETag/Last-Modified)이 있으면 그것(HEAD · 1순위).
     ② ★ 운영 Cloudflare Pages 는 HTML 에 표식을 주지 않는다(실측 2026-12-04) → 표식이 없으면 같은 화면을 cache:'no-store' 로 GET 해서
       **처음 열린 화면(DOM)에 없던 항목**이 하나라도 있으면 알린다. 항목 = <script src>·<link href> 의 쓴 그대로의 주소(?v= 포함) ·
       직접 쓴 <script>·<style> 글자의 짧은 해시(FNV). 기준을 서버 글자가 아니라 DOM 에서 잡으므로 시작할 때 따로 받지 않는다.
       앱이 나중에 DOM 에 더한 것은 「기준에 더 있는 쪽」이라 무시 · 우리 pwa.js 를 싣지 않은 응답(접속 포털 등)은 무시.
   ★ 스스로 새로고침하지 않는다 — 쓰던 입력·고른 사진·제출 중인 건을 잃을 수 있다. 눌러야만 새로고침하고, [나중에]로 닫을 수 있다(같은 배포로는 다시 안 뜬다).
   ★ 표식을 못 읽거나 확인이 실패하면 아무 일도 하지 않는다(fail-silent) · 구매양식 틀(iframe) 안에서는 하지 않는다 · 서버 API 호출 0(자기 화면 정적 파일 GET 한 번 — 압축 전송 14~90KB).
   ══════════════════════════════════════════════════════════════ */
(function () {
  'use strict';
  // 이 묶음이 어떤 이유로 실패해도(옛 브라우저·대역 환경) 위 인앱 안내·서비스워커 등록에 영향이 없도록 통째로 감싼다 — 실패하면 조용히 아무것도 안 한다
  try {
  try { if (window.top !== window) return; } catch (_) { return; }
  if (typeof fetch !== 'function') return;

  var GAP_MS = 10 * 60 * 1000;        // 앞으로 돌아왔을 때 다시 확인하는 최소 간격
  var TICK_MS = 30 * 60 * 1000;       // 계속 앞에 켜 둔 앱의 확인 간격
  var sw = navigator.serviceWorker || null;
  var hadController = !!(sw && sw.controller);   // 처음 설치(제어권 최초 획득)와 구분 — 그때는 안내하지 않는다
  var base = '';                      // 이 화면을 열 때의 표식(ETag 등 · 호스트가 안 주면 빈 값 → 내용 비교)
  var baseItems = null;               // 이 화면을 열 때의 항목 목록(DOM 에서 · 내용 비교의 기준)
  var lastAt = Date.now();
  var shown = false;
  var dismissedFor = '';
  var noop = function () {};

  function stampOf(res) {
    try {
      var h = res && res.headers;
      return (h && typeof h.get === 'function' && (h.get('etag') || h.get('last-modified'))) || '';
    } catch (_) { return ''; }
  }
  function probe() {
    return Promise.resolve()
      .then(function () { return fetch(location.pathname, { method: 'HEAD', cache: 'no-store', credentials: 'same-origin' }); })
      .then(function (res) { return (res && res.ok) ? stampOf(res) : ''; })
      .catch(function () { return ''; });
  }

  // ── 화면 내용 비교(표식이 없는 호스트용) ──
  function fnv(str) {                 // 32비트 FNV-1a — 글자 길이를 함께 적어 우연히 같아질 일을 더 줄인다
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0; }
    return h.toString(36) + '.' + str.length;
  }
  function itemsOf(root) {            // 화면(DOM 또는 받은 글자를 해석한 문서)의 항목 → { 항목: 1 } · 못 읽으면 null
    try {
      var list = root.querySelectorAll('script,link,style'), out = {}, n = 0;
      for (var i = 0; i < list.length; i++) {
        var el = list[i], tag = String(el.tagName || '').toLowerCase(), v;
        if (tag === 'script') {
          v = el.getAttribute('src');
          if (v) out['s:' + v] = 1;
          else if ((v = String(el.textContent || '').replace(/\r\n?/g, '\n')).replace(/\s+/g, '')) out['i:' + fnv(v)] = 1;
        } else if (tag === 'link') {
          v = el.getAttribute('href'); if (v) out['l:' + v] = 1;
        } else if (tag === 'style') {
          v = String(el.textContent || '').replace(/\r\n?/g, '\n'); if (v.replace(/\s+/g, '')) out['c:' + fnv(v)] = 1;
        } else continue;
        n++;
      }
      return n ? out : null;
    } catch (_) { return null; }
  }
  function captureBase() { if (!baseItems) baseItems = itemsOf(document); }
  // 같은 화면(주소만 — ?id= 같은 쿼리는 HTML 이 같아 뺀다)을 새로 받아, 기준에 없던 항목이 있으면 그 목록의 지문을, 없으면 '' 를 돌려준다
  function contentProbe() {
    return Promise.resolve()
      .then(function () {
        if (!baseItems || typeof DOMParser !== 'function') return null;
        return fetch(location.pathname, { cache: 'no-store', credentials: 'same-origin' });
      })
      .then(function (res) { return (res && res.ok && typeof res.text === 'function') ? res.text() : ''; })
      .then(function (text) {
        if (!text) return '';
        var items = itemsOf(new DOMParser().parseFromString(text, 'text/html'));
        if (!items) return '';
        var ours = false, fresh = [], k;
        for (k in items) {
          if (/^s:(.*\/)?pwa\.js(\?|$)/.test(k)) ours = true;
          if (!baseItems[k]) fresh.push(k);
        }
        if (!ours || !fresh.length) return '';      // 우리 화면이 아니거나(접속 포털 등) 새로운 게 없다
        fresh.sort();
        return 'c:' + fnv(fresh.join('\n'));
      })
      .catch(function () { return ''; });
  }

  function notify(stamp) {
    if (shown || dismissedFor === stamp) return;
    if (!document.body || !document.createElement) return;
    shown = true;
    var tb = null, off = 0;
    try { tb = document.querySelector('.tabbar'); off = tb && tb.getBoundingClientRect ? Math.round(tb.getBoundingClientRect().height) : 0; } catch (_) { off = 0; }
    var bar = document.createElement('div');
    bar.id = 'iarev-update';
    bar.setAttribute('role', 'status');
    bar.setAttribute('aria-live', 'polite');
    // ★ left:50%+translate 로 가운데 맞추면 폭 계산이 화면의 절반으로 잡혀 글자가 세로로 쪼개진다(실측) → 양쪽 12px + 내용 폭 + 자동 여백
    // ★ z-index 300 = 아래 탭·위쪽 띠(60~200) 위, 아래에서 올라오는 창·확대 창(400 이상) 아래 — 창이 열리면 창의 단추를 덮지 않는다
    bar.style.cssText = 'position:fixed;left:12px;right:12px;margin:0 auto;width:fit-content;max-width:calc(100% - 24px);bottom:calc(' + (off + 12) + 'px + env(safe-area-inset-bottom));' +
      'z-index:300;display:flex;align-items:center;gap:6px;padding:4px 4px 4px 16px;' +
      'background:#191F28;color:#fff;border-radius:999px;box-shadow:0 6px 24px rgba(0,0,0,.28);' +
      'font:600 13px/1.3 -apple-system,BlinkMacSystemFont,"Noto Sans KR",sans-serif;';
    var msg = document.createElement('span');
    msg.textContent = '새 버전이 있어요';
    msg.style.cssText = 'white-space:nowrap;';
    var go = document.createElement('button');
    go.textContent = '새로고침';
    go.setAttribute('type', 'button');
    go.style.cssText = 'min-height:40px;min-width:44px;padding:0 16px;white-space:nowrap;border:0;border-radius:999px;background:#3182f6;color:#fff;font-weight:800;font-size:13px;line-height:1;font-family:inherit;cursor:pointer;';
    go.addEventListener('click', function () { try { location.reload(); } catch (_) {} });
    var later = document.createElement('button');
    later.textContent = '나중에';
    later.setAttribute('type', 'button');
    later.style.cssText = 'min-height:40px;min-width:44px;padding:0 12px;white-space:nowrap;border:0;background:transparent;color:#C2C8D2;font-weight:600;font-size:13px;line-height:1;font-family:inherit;cursor:pointer;';
    later.addEventListener('click', function () { dismissedFor = stamp; shown = false; try { bar.remove(); } catch (_) { noop(); } });
    bar.appendChild(msg); bar.appendChild(go); bar.appendChild(later);
    document.body.appendChild(bar);
  }

  function check() {
    lastAt = Date.now();
    try { if (sw && sw.getRegistration) sw.getRegistration().then(function (r) { if (r && r.update) r.update().catch(noop); }).catch(noop); } catch (_) { noop(); }
    // 표식이 있는 호스트(ETag)면 가벼운 HEAD, 없는 호스트(운영 Cloudflare Pages)면 내용 비교
    (base ? probe() : contentProbe()).then(function (s) {
      if (s && s !== base) notify(s);
    });
  }
  function onBack() {
    if (document.visibilityState && document.visibilityState !== 'visible') return;
    if (Date.now() - lastAt < GAP_MS) return;
    check();
  }

  // 기준 — 항목은 화면이 다 열렸을 때 DOM 에서(받지 않음) · 표식은 다 열린 뒤 조용히 HEAD 한 번(첫 화면 요청을 늦추지 않는다)
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', captureBase); else captureBase();
  function arm() { captureBase(); setTimeout(function () { probe().then(function (s) { if (s && !base) base = s; }); }, 2000); }
  if (document.readyState === 'complete') arm(); else window.addEventListener('load', arm);

  document.addEventListener('visibilitychange', onBack);
  setInterval(onBack, TICK_MS);
  if (sw && sw.addEventListener) sw.addEventListener('controllerchange', function () { if (hadController) notify('sw'); });
  } catch (_) { /* fail-silent */ }
})();
