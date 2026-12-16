# ★★ 리뷰어 홈 하단 탭 반응(INP) — 사람이 누른 탭은 「강조·제목 먼저 → 내용 바꾸기는 다음 일감」 (사용자 확정 2026-12-16 · 최종 화면 불변 · 요청 불변)

## 무슨 일이었나 (Cloudflare Web Analytics 운영 · 경로 `/` · 7일 · 2026-12-16 읽음)
- INP 좋음 95%(2,770) · 개선 필요 4%(126) · 나쁨 1%(23). P75 = 입력 지연 12ms(10%) · 처리 10ms(9%) · **표시 지연 94ms(81%)**.
- 느린 요소 상위가 전부 하단 탭바: `#viewHome>div.tabbar>button.on.tab-home` 288ms ×40 · `…tab-home>i.fa-house` 456ms ×30 · `…tab-review` 344ms ×20.
- 기기 84% 모바일(삼성 인터넷 · 모바일 사파리 · 크롬 모바일).

## 원인 (크롬 추적 · CPU 4× · 가짜 서버)
- 누름 처리 JS 는 1~7ms 뿐. 시간은 **새로 보이는 칸(`display:none`→보임)의 스타일·배치·그리기** — 홈으로 갈 때 배치 객체 2,104개 중 2,063개를 다시 만든다(배치 39~245ms · 스타일 17~70ms · 그리기 75~90ms, 사진 그리기 215회).
- 그동안 화면은 아무 반응이 없다가 한 번에 바뀐다 = 사람이 느끼는 「눌렀는데 안 눌린 것 같은」 시간.

## 무엇을 했나 (`frontend/index.html` 만)
- 하단 탭 4개(홈·리뷰내역·1:1문의·내정보)의 `onclick` 을 `switchTab(...)` → **`onBottomTabTap(...)`**. 가이드 버튼은 그대로 `openOnboard()`.
- `onBottomTabTap(tab)`: 누른 탭 강조(`.on`)·앱바 제목을 **그 자리에서** 칠하고(가벼움), 내용 바꾸기 `switchTab(tab)` 은 `requestAnimationFrame` → `setTimeout(0)` 다음 일감에서. rAF 없으면 setTimeout 만(막다른 길 0).
- 연타 = 마지막 것만(`_rhTabTapSeq`). 그 사이 **프로그램이 `switchTab` 을 부르면 기다리던 누름은 버린다**(switchTab 이 순번을 올림 — 복원·딥링크·제출 뒤 이동이 이긴다).
- 키 정규화 `_rhTabKey` · 제목/강조 칠하기 `_rhPaintTabChrome` 를 **한 곳**으로 뽑아 switchTab 과 누름이 같이 쓴다(사본 0).
- **프로그램이 부르는 `switchTab` 은 종전처럼 동기**(복원 `_restoreReviewerHomeView` · `#review` 딥링크 · 1:1문의 이동 등).

## 사람이 보는 차이 (사용자 확정 「1」)
- 누른 탭 아이콘이 먼저 켜지고, 아주 짧은 순간(0.05~0.2초) 이전 내용이 보이다가 새 내용으로 바뀐다. 다 뜬 화면·서버 요청(종류·순서·수)은 같다.

## 측정
- 크롬 CPU 4×(로컬 · 가운데 값, 리뷰 15건): 홈→리뷰 첫 번째 280→176 · 리뷰→홈 200→64 · 내정보→홈 272→64 · 문의→홈 248→64 · 리뷰→내정보 136→56 · 홈→홈 96→120(잡음 ±40 안). 60건(옛 한 번에 받기)도 같은 방향.
- 다 뜬 화면(크롬·웹킷 7장면 · 탭 왕복 포함): 1px 넘게 다른 칸 0 · 문서 높이 같음.
- 요청: 탭 10번 연속 누름의 요청 목록·순서 전·후 같음(두 기록 방식 모두).
- 고려하고 버린 것: `content-visibility:auto`(문서 높이 9,265→15,386px · 칸 993개 이동 — 최종 화면 변경) · `content-visibility:hidden` 숨김(찾기·접근성·offsetParent·가드 다수 영향) · 리뷰내역 중복 다시 그리기만 빼기(이득이 잡음 안).

## 완화 금지
- 🚫 하단 탭 4개를 다시 `switchTab(...)` 직접 호출로 되돌리지 않는다(누름 반응이 다시 내용 그리기를 기다린다).
- 🚫 `switchTab` 자체를 비동기로 바꾸지 않는다 — 복원·딥링크·제출 뒤 이동·가드가 「부르면 바로 바뀜」에 기대고 있다. 미루기는 `onBottomTabTap` 에서만.
- 🚫 제목·강조 칠하기를 switchTab 안에 다시 복사하지 않는다(`_rhPaintTabChrome` 한 곳).
- 🚫 `switchTab` 의 `_rhTabTapSeq++` 를 빼지 않는다 — 빼면 누른 뒤 프로그램 이동이 일어났을 때 늦게 도착한 누름이 화면을 되돌린다.

## 가드
- 신규 `server/tests/homeTabTapYield.test.js` 7건(옛 코드 0/7 → 7/7): 탭 4개 배선 · 강조 먼저/switchTab 은 다음 일감 · rAF 없음 대체 · 연타 마지막만 · 프로그램 전환이 이김 · switchTab 동기·칠하기 단일 출처 · 키 정규화.
- 패턴 갱신(검사 의미 불변/강화 — 「탭이 결국 switchTab 으로 간다」를 `onBottomTabTap` 본문까지 확인): `csEntryRework`(41 통과) · `reviewSubmitReturnNavigation`(7) · `reviewerHomeAnnoyances` vm 샌드박스에 `_rhTabTapSeq`·`_rhTabKey`·`_rhPaintTabChrome` 추가(18/0).
- `switchTab|tabbar|tab-home|tab-review|greetingText|_rhSyncHomeOnly` 를 읽는 가드 15파일 하나씩 전부 통과.

## 확인 못 한 것
- 실제 휴대폰의 그리기·합성 비용(탭바 `backdrop-filter` 포함) — 운영(288~456ms)이 로컬 4×(100~290ms)보다 느린 이유일 수 있다. 실기 흉내기(안드로이드 크롬·아이폰 사파리)로 「강조가 내용보다 먼저」만 확인.
- 운영 효과는 배포 뒤 Web Analytics(경로 `/` INP 디버그)로.
