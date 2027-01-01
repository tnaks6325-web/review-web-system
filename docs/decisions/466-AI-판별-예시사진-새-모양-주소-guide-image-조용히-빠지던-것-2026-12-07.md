# 466. AI 판별 예시사진이 새 모양 주소(`/api/order/guide-image/<id>`)로 저장돼 있으면 조용히 빠지던 것 — 주소 모양 판정은 사진 통로 허용 목록 한 곳, 두 모양 같은 안전 규칙 (2026-12-07 · 스키마 변경 0 · 화면 변경 0)

## 무슨 일
- 관리자 화면(설정 › AI 판별 예시 · 작업보드 리뷰검수 [🖼 판별 예시])이 예시를 올릴 때는 **`/api/order/guide-image/<id>`** 주소를 돌려받아 그대로 저장한다(`admin-settings.js` 업로드 → `POST /api/trackb/settings/guide-image` · `workdesk.html` 도 같은 곳).
- 그런데 예시를 읽는 `reviewInspect._fetchSample` 은 **옛 모양 `/api/drive/image/<id>` 만** 알아보고 아니면 `null` → `_loadSampleSlots` 가 **로그도 없이** 그 예시를 건너뛰었다(결정 116 의 "fail-open"이 **조용한 절단**이 된 것).
- 운영 실측(2026-12-07, 읽기 전용): 예시 23장 중 **16장이 guide-image 모양**(8월 5~6일 이후 올린 것 전부 + 9월 8일 구매캡처 4장) → 판별에 한 장도 못 붙고 있었다. 슬롯별(drive|guide): 리뷰 `naver_mo·naver_pc·kakao_mo·kakao_pc·kakao_feed·oy_mo·oy_pc·coupang_pc` 각 0|1, `coupang_mo` 2|1, 현금영수증 `naver` 0|1·`coupang` 2|1, 자동분류 `order_capture` 1|4·`purchase_confirm` 1|1·`purchase_confirm_pc` 1|0. (`cash_receipt_guide_*`·`reviewer_home_banner` 는 화면 표시용 — AI 예시 아님.)
- 이 23개 번호는 전부 사진 통로 허용 목록에 들어 있다(drive 7 = 설정 표 주소째 · guide 16 = `guide_image_files`, migration 216 이 `backfill:app_settings` 로 들여옴).

## 결정
1. **주소 모양 판정은 `imageAllowlist.service.proxyImageRef(url)` 한 곳** → `{kind:'drive'|'guide', id}` 또는 `null`. 사진 통로 두 곳의 허용 목록(결정 352)이 이미 있는 모듈이라 거기에 둔다. `reviewInspect` 에는 통로 주소 정규식을 두지 않는다(회귀가드가 소스를 검사).
2. **`_fetchSample` 은 두 모양 모두 같은 안전 규칙**으로 받는다 = 통로 라우트와 같은 순서: 허용 목록 판정(`checkDriveImage`/`checkGuideImage` — 목록 밖·이체결과·영수증 거절 번호면 **드라이브를 읽지 않는다**) → 내려받기 → 판정 조회가 실패했을 땐(fail-open) 내려받은 파일이 `image/*` 일 때만 쓴다. 옛 모양(drive)도 이제 같은 판정을 탄다(예전엔 거절 번호도 설정 표에 주소째 적혀 있으면 읽혔다).
3. **fail-open 유지, 조용한 절단 금지** — 못 받은 예시는 그 예시만 빠지고 판정은 계속한다. 대신 이유를 `logger.warn`(`예시이미지 건너뜀(모르는 주소 모양 | 허용 목록 밖 | 파일 비어 있음 | 조회 실패 중 비사진)`)으로 남기고, 같은 주소는 `SAMPLE_TTL`(30분) 안에 1번만 남긴다(판정마다 쏟아내지 않게).
4. 소비처는 전부 `_loadSampleSlots` → `_fetchSample` 한 줄기다(grep 전수): 리뷰(`loadSamplesFor`) · 현금영수증(`loadReceiptSamplesFor`) · 자동분류(`loadRouteSamples`) · 주문정보 추출(`loadOrderExtractionSamples` ← `diag.routes /image-extract`·`captureProductFill`) · 제출 판별 단일 조립(`submissionSamples` ← 1차 필터·업로드 검수·2차 검수·소급 스윕). 별도로 drive 주소만 보는 곳은 없다.

## 영향(실측)
- 캐시 지문(`sampleSig`)은 예시 `key` 목록(`슬롯key#주소해시`)으로 만든다 → 붙는 예시 구성이 바뀌면 지문이 바뀌어 **옛 판정 캐시가 새 예시를 모른 채 히트하지 않는다**(바뀌는 게 맞다 · 회귀가드로 고정). 배포 직후 같은 사진은 한 번 다시 판독된다.
- 실제로 붙는 장수(운영 설정 기준, 상한 반영): 주문정보 추출 **1장 유지**(상한 1 · 아래 「주문정보 추출은 1장 유지」 — 처음엔 4장으로 붙였다가 실측 뒤 되돌렸다) · 리뷰 판별(자동분류 예시 포함, 상한 6) 네이버 3→6 · 쿠팡 5→6 · 카카오 3→6 · 올리브영 3→6 · 현금영수증 예시 네이버 0→1 · 쿠팡 2→3.
- 같은 사진 30장씩 전·후 비교(2026-12-07, 구글 실제 판독 · 운영 모델 gemini-3.5-flash-lite):
  - 주문정보 추출: 요청 크기 1.26→2.43MB · 입력 토큰 3.4k→6.8k · 비용 $0.0015→$0.0026(+68%) · 응답 중앙값 1.5→2.4초. 핵심 칸(주문번호·수취인·연락처·금액) 정확도는 변화 없음(전 122 · 후 123 / 147칸 — 같은 조건 재실행의 흔들림 4/150 과 같은 수준).
  - 리뷰 판별: 기대 채널과 일치 21→24 / 28장(카카오 6→7 · 올리브영 4→6) · 경고 7→4 · 틀리게 바뀐 사진 0 · 요청 4.5→7장 · 비용 $0.0024→$0.0033 · 응답 중앙값 1.95→2.76초.
  - 한계: 사진 30장·1회 실행, '정답'은 운영 저장값·사람 처리 기록뿐(대부분 승인). 운영 시간제한 9초에 아주 가까운 느린 응답 1건(12.95초)이 있었다 — 운영은 자동 재시도가 있다.

## 주문정보 추출은 예시 1장(가장 최근 등록)으로 제한 — 사용자 결정 2026-12-07
- 위 전·후 비교에서 주문정보 추출은 예시가 1→4장으로 늘었지만 핵심 칸 정확도는 그대로(전 122 · 후 123 / 147칸, 흔들림 수준)인 반면 요청 1.26→2.43MB · 비용 +68% · 응답 중앙값 1.5→2.4초가 늘었다 → **이득 없이 비용·지연만** 늘어서 주문정보 추출만 1장으로 되돌렸다. 리뷰 판별(판별 정확도가 실제로 좋아짐)·현금영수증·자동분류 등 나머지는 이 결정 그대로.
- 구현: `reviewInspect.ORDER_EXTRACT_SAMPLE_CAP = 1` 한 상수 → `loadOrderExtractionSamples` 의 `_trimSamples(…, ORDER_EXTRACT_SAMPLE_CAP)`. 읽는 곳(`diag.routes /image-extract` · `captureProductFill.samples` → `captureClassify`)은 전부 이 한 함수라 같은 1장을 받는다(캐시 지문도 같다). 주문추출 슬롯은 `order_capture` 하나라 `_trimSamples` 가 맨 뒤(= 가장 최근 등록)를 고른다 — 운영은 drive 1 + guide 4 중 최근 guide 한 장. `_fitExtractionSamples` 의 18MB 요청 예산은 1장이라 걸릴 일이 없다.
- ★ **다시 늘리려면 같은 사진으로 전·후 비교(정확도·요청 크기·비용·응답시간)를 먼저 한다** — 장수만 늘리는 변경 금지. 회귀가드: `sampleGuideImageUrl.test.js`(5장 중 최근 1장만 붙고 자동분류는 5장 그대로) · `orderCaptureLayoutPrompt.test.js`(상수 = 1, 트림이 그 상수를 쓴다).

## 완화 금지
- ★★ `reviewInspect` 에 사진 통로 주소 정규식 사본을 다시 두지 않는다 — 새 모양이 생기면 한쪽만 놓쳐 예시가 조용히 빠진다(이번 사고). 판정은 `proxyImageRef` 한 곳.
- ★★ `_fetchSample` 에서 허용 목록 판정(거절 목록·목록 밖 = 드라이브 읽기 0)을 빼지 않는다 — 통로가 막는 번호를 예시 경로로 우회해 읽게 된다(결정 352).
- ★ 못 받은 예시를 로그 없이 건너뛰지 않는다(경고 1회/주소/TTL).
- ★ 주문정보 추출 예시를 1장보다 늘리지 않는다(전·후 비교 없이는).
- 회귀가드: `server/tests/sampleGuideImageUrl.test.js` (새 모양 붙음 · 같은 안전 규칙 · 로그 · 지문 변화 · 다섯 읽기 경로).

## 추기
- 2027-01-01 [결정 565](565-AI-판별-예시사진을-아무도-기다리지-않게-동시에-받기-옛것-먼저-서버-시작-때-미리-2027-01-01.md): 예시 저장이 바뀌었다 — TTL 지난 것은 먼저 주고 뒤에서 새로 받는다. 허용 목록이 거절하면 그때 지운다(거절 뒤 한 번은 옛것이 쓰일 수 있다).
