# 473. 리뷰어 화면 실패 안내 한 벌 — 실패는 가운데 창([확인] 하나 · 눌러야만 닫힘 · 영어 코드 안 보임 · `api.js apiErrorDialog`) · 문장 `apiFailText(…, {code:false})` · 모든 알림 화면 한가운데(틀 안이면 보이는 자리 한가운데) (UI/UX 점검 2번 2-다 · 사용자 확정 2026-12-09 「가1」)

## 배경
리뷰어 화면(홈 `index.html` · 리뷰 제출 `search.html`/`search-app.js` · 공고 `campaign.html` · 모집 `recruit.html`)은 알림 함수가 화면마다 따로였다.
- 홈 `showToast(msg)` 는 실패를 구분하는 값이 없어(469 「범위 밖」 — 두 번째 값 무시) 실패도 검은 글상자 3초 · 화면 **맨 위**.
- 리뷰 제출 `showToast(msg, 'error')` 는 빨간 글상자 3.5초 · 화면 **아래**. `showCenterAlert` 는 빨간 글 창이 4초 뒤 저절로 닫힘(그리고 `innerHTML` 로 그림).
- 공고 `toast(msg)` 는 실패 구분 없음 · 화면 아래.
- 「❌ 오류: Failed to fetch」「저장 중 오류: HTTP 500」처럼 **원문**을 붙이는 곳이 약 40곳.

## 결정 (사용자 확정 「가1」 — 직원 화면과 같은 가운데 창, 단 단추는 [확인] 하나)
1. **실패 창 한 벌 = `api.js` `apiErrorDialog(msg, {place})`** — 리뷰어 화면 모두가 이것을 부른다.
   - 화면 한가운데 흰 창(폭 360) · 빨간 「!」 · 「앞말 — 이유」면 앞말이 제목·이유가 설명 · 부드럽게 나타나고 사라짐(0.2초 · 움직임 줄이기면 없음) · 층 z 100500.
   - **단추는 [확인] 하나**(복사 없음) · 눌러야만 닫힘(시간·바깥 누름·Esc 로 안 닫힘) · Enter·Space = [확인].
   - 열려 있는 동안 온 실패는 줄 세워 [확인] 뒤 차례로 · **같은 문장은 한 번만**(자동 다시 불러오기·되풀이 확인이 창을 쌓지 않게).
   - 결정 469 리뷰 지적(P1·P2) 교훈 그대로: 포커스를 억지로 옮기지 않는다(입력칸이면 그대로 · 단추 mousedown 이 포커스를 빼앗지 않음) · 열린 동안 키는 window 캡처로 받아 뒤 화면으로 새지 않는다(한글 조합 중 키는 그대로).
   - ★ 닫히는 0.2초 사이에 온 실패도 줄을 선다(리뷰 지적 P2 — 종전 코드는 새 창을 바로 올려 창·덮개가 두 겹이 됐다) · 긴 문장(타계정 여러 명 거절 등)은 설명 칸 안에서 넘겨 보고 [확인]은 늘 화면 안(카드 `max-height:100%` · 세로 줄 · 설명 `overflow-y:auto`). 실측 320×568: 카드 20~548 · [확인] 아래 끝 530 · 닫히는 사이 온 오류 = 창 1개 → 닫힌 뒤 그 오류.
   - 글은 textContent 로만. `showCenterAlert` 의 HTML 조각은 그려지지 않는 `template` 안에서 글자만 뽑는다.
   - 공고 화면 틀(iframe) 안 구매양식이면 `place: _ofFramePlace`(결정 399) — 지금 보이는 자리 한가운데.
   - ★ 직원 작업보드의 `toastErr`(결정 469 — [오류 내용 복사] · 코드 표시)와는 보여 줄 것이 달라 따로 둔다. 키·포커스 규칙은 같다.
2. **문장 = `apiFailText(앞말, src, 대신이유, { code: false })`**(결정 472 한 벌에 선택값만 더함) — 원래 코드는 숨기고(469 다.1), 이유가 없으면 「잠시 후 다시 시도해 주세요.」. 화면마다 얇은 도우미 `_rvFail`(옛 api.js 면 「앞말 — 원문」).
3. **실패 갈래 연결**
   - 홈 `showToast(msg, isErr)` · 공고 `toast(msg, isErr)` 에 두 번째 값을 더하고, 글로 적힌 실패(「실패·못했·오류·거부·에러」, 성공 말 없음 — 469 ⑤와 같은 기준 · 공고는 「…수 없어요」「마감됐어요」·서버 일시 오류 문구도)를 `true` 로 넘긴다(홈 25 · 공고 18). 미리보기 안내·옵션 고르기 안내는 그대로.
   - 리뷰 제출 `showToast(msg, 'error'|true)` 는 이미 실패 표시가 있어 그 갈래만 창으로(59곳 — 「사진만 올릴 수 있어요」 같은 거절 포함). `showCenterAlert` 도 창으로.
   - 홈 구매캡처 붙이기의 실패 alert 3곳 → 창(`_rvErrAlert`). 안내·성공 alert 는 그대로.
   - 1:1 문의(`reviewer-cs.js`)는 홈 `showToast(…, true)` 를 타므로 「앞말 — 이유」 모양만 맞춤.
4. **모든 알림 화면 한가운데**(사용자 확정 2026-12-08) — 홈 `.toast` · 리뷰 제출 `#toastContainer`(search.css) · 공고 `.toast` · 모집 `.rc-toast` 를 `top:50%;left:50%;translate(-50%,-50%)` · `pointer-events:none`(가운데 글상자가 아래 단추를 막지 않게) · 층 100400.
   - 틀 안 구매양식 알림(결정 399 `_ofFrameApply` toast 갈래): 종전 「보이는 아래 끝 + 24px」 → **보이는 자리의 한가운데**(`top = (band.top + band.bottom) / 2` · `bottom:auto`). 보이는 자리 계산은 그대로 `_ofVisibleBand` 한 벌.
5. 캐시 꼬리표 `?v=20261209-rverr` — `search-app.js`(search.html) · `reviewer-cs.js`(index.html). `api.js`·`search.css`·인라인 화면은 종전처럼 꼬리표 없음(옛 api.js 면 각 화면이 종전 알림으로 — `typeof apiErrorDialog` 로 접음).

## 손대지 않은 것
- `campaign-cards.js` 의 관리자 기능 알림(리뷰어 화면에 실리지만 관리자만 씀 — 472).
- 리뷰 제출 실패 안내 줄(결정 410 `#rvSubmitFailNotice`) · 서버 응답.
- 옛 GAS 검색 경로 문구(「GAS URL…」 — 쓰지 않는 길).

## 검증
- 회귀가드 `server/tests/reviewerFriendlyErrors473.test.js` 7건(origin/main RED): ① `apiFailText` 코드 숨김 vm ② 실패 창 구조·키 vm(단추 1개·복사 없음·같은 문장 한 번·포커스·캡처) ③ 화면마다 실패 갈래 ④ 원문 노출 0 ⑤ 글로 적힌 실패가 검은 알림으로 남지 않음 ⑥ 가운데 CSS · 틀 안 가운데 ⑦ 꼬리표.
- 기존 가드 맞춤(검사 의미 불변/강화): `orderFormFrameOverlays` ④ 틀 안 알림 「아래 끝 24px」 → 「보이는 자리 한가운데 ±1px · bottom:auto」 · `reviewerCsKeyboardFit` 꼬리표.
- 화면 함수를 잘라 돌리는 가드 11개는 실물 도우미를 함께 싣는다(`tests/helpers/rvFailSandbox.js` — 사본 없음): `captureAiFailBadge` · `dualChannelReviewerUi` · `frontSubIdentityHint` · `homeAuthIdentityBind` · `orderSubmitUnstick` · `reviewerHomeProfileSubAccounts` · `reviewerIdentityAddressFill` · `reviewerOrderIdentityFrontState` · `searchAppSubAccountsStaleBase` · `subAccountAutoRegistrationFlow`. ★ 이 가드들이 알려 준 것: 도우미 이름이 없으면 실패 갈래가 ReferenceError 로 **조용히 삼켜져 안내가 0** 이 된다(`orderSubmitUnstick` ⑤) — 실패 갈래에 새 이름을 쓰면 같은 파일 안에 정의가 있는지 반드시 본다.
- 관련 가드 239개 통과(로컬).
- 가짜 자료(rw-fake many) 크롬 휴대폰 390 전/후(`수정10/harness/cap473.js`): 카카오 아이디 저장 서버 500 → 맨 위 검은 글상자 → 가운데 창(4초 뒤에도 그대로 · [확인]으로 닫힘) · 성공 알림 맨 위(가운데 y 48) → 한가운데(y 422) · 리뷰 제출 사진 아닌 파일 → 아래 빨간 글상자 → 가운데 창. 공고 틀 안 구매양식(`frame473.js`): 틀 위쪽·제출 버튼 근처 어느 쪽을 볼 때도 창이 화면 안(위 379~586 · 358~565 / 844).
