/* ══════════════════════════════════════════════════════════════
   sw.js — 최소 서비스워커 (안전망 전용)
   설계 원칙: 이 사이트는 main 머지 = 즉시 배포(_headers no-cache) 모델이다.
   따라서 SW는 "성능 캐시"를 하지 않는다. 역할은 다음 3가지로 한정한다.
     1) PWA 설치 가능(installable) 요건 충족
     2) 오프라인 안전망(offline.html)
     3) 아이콘 오프라인 저장본(네트워크가 끊겼을 때만 쓴다)
   navigation/JS/CSS/API/아이콘은 항상 네트워크 우선 → 코드 신선도 보장.
   매니페스트(manifest.webmanifest)는 서비스워커가 아예 붙잡지 않는다 — 브라우저가 직접 받는다.

   ★★ 결정 454 — **offline.html 을 바꾸거나 이 파일의 저장 목록을 바꾸면 아래 VERSION 을 반드시 올린다.**
      저장 보관함 이름이 VERSION 뿐이라, 올릴 때만 옛 저장본이 비워지고 새 offline.html 이 들어간다.
      (매니페스트·아이콘은 더 이상 저장하지 않으므로 바꿔도 VERSION 을 올릴 필요가 없다 — 단 설치된 앱의
       이름·시작 주소·아이콘을 바꿀 때는 `id` 칸(/search.html)을 그대로 둔다. 바꾸면 다른 앱으로 보인다.)
   ══════════════════════════════════════════════════════════════ */
const VERSION = 'iarev-pwa-v5';   // v5 = 결정 557(offline.html 그림) · v4 = 결정 541(offline.html 색)
const CACHE = `${VERSION}`;
const PRECACHE = ['/offline.html'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      // 개별 요청 실패가 install 전체를 깨지 않도록 관대하게 처리
      .then((cache) => Promise.allSettled(PRECACHE.map((u) => cache.add(u))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function isIcon(url) {
  return url.pathname.startsWith('/icons/');
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return; // 업로드 등 비-GET은 건드리지 않음

  const url = new URL(req.url);

  // 0) 다른 주소(API 서버 등)로 가는 요청은 서비스워커가 건드리지 않는다 — 브라우저가 직접 보낸다.
  //    여기서 다시 보내면 실시간 알림(EventSource) 요청에 헤더가 붙어 서버 사전 확인이 거절되고,
  //    연결이 3초마다 재시도되는 헛요청 루프가 됐다(운영 실측 2026-09-28 — decision 189).
  //    API 응답은 원래 캐시하지 않으므로(아래 3번) 동작 차이는 없다.
  if (url.origin !== self.location.origin) return;
  if ((req.headers.get('accept') || '').includes('text/event-stream')) return;

  // 0-1) 매니페스트 → 서비스워커가 건드리지 않는다(브라우저가 직접 받음 · _headers 의 no-cache 가 그대로 듣는다).
  //      종전엔 캐시 우선으로 영구 보관해 이름·시작 주소를 바꿔 배포해도 기존 방문자에게 안 닿았다(결정 454 · L2).
  if (url.pathname === '/manifest.webmanifest') return;

  // 1) 아이콘 → 네트워크 우선(매번 서버에 다시 확인 · cache:'no-cache' 라 브라우저의 1년 보관(immutable)도 건너뜀),
  //    네트워크가 끊겼을 때만 저장본. 같은 이름으로 바꿔 올려도 새 그림이 나간다(결정 454 · L2).
  if (isIcon(url)) {
    event.respondWith(
      fetch(req, { cache: 'no-cache' }).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      }).catch(() => caches.match(req))
    );
    return;
  }

  // 2) 페이지 이동(navigation) → network-first, 실패 시 오프라인 폴백
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).catch(() => caches.match(req).then((hit) => hit || caches.match('/offline.html')))
    );
    return;
  }

  // 3) 그 외(JS/CSS/API 등) → network-only, 오프라인일 때만 캐시 폴백
  //    (캐시에 적극적으로 넣지 않음 → 항상 최신 코드/응답 보장)
  event.respondWith(fetch(req).catch(() => caches.match(req)));
});
