# 472. 작업보드 안 다른 직원 화면 실패 안내도 한 벌 — 설정·모집계획·모집공고·문의·수동제출 등 9개 모듈 약 100곳 · 문장 조립 `apiFailText` 한 벌 · 던진 코드·HTTP 번호도 쉬운 말 · 실패 alert·모집계획 알림도 작업보드 오류 창/알림 (UI/UX 점검 2번 2-나 · 2026-12-09)

## 배경
결정 469(2-가)가 작업보드 본문의 실패 안내를 한 벌로 바꿨지만, 작업보드가 **싣는 모듈**은 범위 밖이었다(469 「범위 밖」). 직원은 같은 화면 안에서 여전히
- 「저장 실패: Failed to fetch」「불러오지 못했습니다: HTTP 500」처럼 **영어·숫자 원문**을 봤고(2-가 이후 오류 창 안에서도 원문)
- 공고 인기 설정·작업오더 상세 저장·참여가능 리뷰어 검색·수동제출 실패는 **브라우저 기본 경고창**,
- 모집인원 조절 창은 자기 전용 **아래쪽 검은 알림**(2.6초)으로 실패를 알렸다(469의 「모든 알림은 화면 한가운데」 밖).

대상 모듈(작업보드만 싣는다 · `campaign-cards` 만 리뷰어 화면 3곳도 싣는다):
`admin-settings` 36 · `campaign-daily-plan` 24 · `index-recruit` 21 · `cs-inquiry` 10 · `manual-order` 7 · `campaign-cards` 7 · `workdesk-cs-mini` 4 · `campaign-reviewer-gate` 3 · `work-order-detail` 2.

## 결정
1. **문장 조립 한 벌 = `api.js` `apiFailText(앞말, src, 대신이유)`** — 「앞말 — 쉬운 이유 (원래 코드)」. 작업보드 `_wdFail` 은 이것을 부른다(사본 없음). 모듈은 각자 이름의 얇은 도우미(`_asFail` `_cdpFail` `_irFail` `_csFail` `_moFail` `_rgFail` `_mcFail` `_wodFail` `_ccFail`)로 부르고, **`apiFailText` 가 없으면(옛 화면·검사 샌드박스) 원문을 같은 모양 「앞말 — 원문」으로** — 배포 스큐에서 문장이 사라지지 않는다.
2. **`apiFailReason` 보강**(469 의 한 벌을 넓힘)
   - 모듈은 `throw new Error(j.error)` 로 코드를 **message 에 실어** 던진다 → message 가 코드 모양이면 같은 코드 표로.
   - 「HTTP 500」처럼 **번호만** 온 것: 번호의 뜻은 정해져 있으므로 쉬운 말(401 로그인 끊김 · 403 권한 없음 · 404 못 찾음 · 413 너무 큼 · 429 너무 잦음 · 5xx 서버 일시 문제) + 번호는 작게. 그 밖의 번호는 지어내지 않고 번호만.
   - 모듈이 서버 이유가 없을 때 던지는 **대신 말**(「저장 실패」「업로드 실패」 — `/^[가-힣\s]{0,12}실패$/`)은 앞말과 겹치므로 이유로 쓰지 않는다(「배너 저장 실패 — 저장 실패」 방지).
3. **보여 주는 길**
   - `showToast(m, true|'error')` 를 쓰는 모듈(설정·모집공고·문의·미니 문의)은 469 가 이미 작업보드 `W.showToast` → 오류 창으로 보낸다(문장만 바꿈).
   - 실패를 알리던 **alert**(수동제출 4 · 참여가능 리뷰어 2 · 작업오더 상세 2 · 공고 카드 2)는 각 모듈 `_xxErr(m)` → `window.toastErr`(없으면 종전 alert). 실패가 아닌 안내 alert(「변경된 내용이 없습니다」 등)는 그대로.
   - **모집인원 조절 창**: 자기 알림 `toast()` 는 작업보드 알림 한 벌(`window.toast` — 화면 한가운데 · 나중 것 하나만 · 열린 창 위)로 넘기고, 실패(글로 적힌 「…실패/못했습니다」 포함 · 469 ⑤와 같은 기준)는 `_cdpErr` → 오류 창. 추가 모집 「담당자가 정합니다」 안내만 검은 알림.
   - 화면 안 상자(빈 목록·창 안 빨간 줄·결과 줄)도 같은 문장(`escHtml(_xxFail(…))`).
4. **캐시 꼬리표** `?v=20261209-failtext` — `admin-settings` `campaign-daily-plan` `index-recruit` `manual-order` `work-order-detail`(작업보드) · `campaign-cards`(작업보드·공고·홈·모집 화면). 꼬리표 없이 싣던 `cs-inquiry` `campaign-reviewer-gate` `workdesk-cs-mini` 는 종전대로(새 api.js + 옛 모듈 = 옛 문장, 옛 api.js + 새 모듈 = 도우미 폴백 → 어느 쪽도 깨지지 않음).

## 손대지 않은 것
- 서버 응답(코드는 다른 화면·테스트가 분기에 쓴다 — 469 와 같음).
- 수동제출 확인 창(`confirm`)에 서버 한국어 문장을 붙이는 자리(실패가 아니라 「그래도 접수할까요」 질문).
- 리뷰어 화면(2-다) · `search-app.js` `_dualReviewFailure`(결정 457 · 리뷰어 전용) — 2-다에서 `apiFailReason` 과 겹치는 HTTP 번호 문장을 맞출지 본다.

## 검증
- 회귀가드 `server/tests/workdeskModuleFriendlyErrors472.test.js` 5건(origin/main RED) — ① 9개 모듈 원문 노출 0(알림·alert·상자·대신 말 「알 수 없는 오류」) ② `apiFailText` vm(던진 코드·HTTP 401/404/500·통신·한국어·겹침·모르는 코드) + `_wdFail` 이 한 벌을 부름 ③ 모듈 도우미 9개 vm(한 벌 있으면 그것 · 없으면 종전 문장) ④ 모집계획 알림·실패 · 실패 alert 0 ⑤ 꼬리표.
- 기존 가드 꼬리표 목록에 새 꼬리표만 더함(검사 의미 불변): `campaignSequentialDays` · `qnaSlotMoveUi` · `recruitThumbnailPaste` · `requiredDeliveryMemo` · `workdeskCloseRule462`. 문장 고정 가드는 새 모양도 허용(의미 불변): `recruitSaveFeedback` H27 · `recruitSaveSilentFailure` · `manualOrderFlowFixes` 347-② · `qnaSlotMoveUi` V4 · `csStaffSendIdempotency`(「전송 오류」→「전송 실패」). 함수를 잘라 돌리는 가드는 실물 도우미를 함께 싣는다: `dualChannelEditor`(`_irFail`) · `reviewEditApproveSpeed`(`_csFail`) · `csStaffSendIdempotency`(`_csFail`·`_mcFail`) · `wdErrSandbox`(`apiFailText`). `workdeskOrdersCampaigns` 의 「모듈이 정의하지 않은 `_wo*` 참조 0」 가드에 맞게 `_wodFail`/`_wodErr` 는 줄 첫머리에 정의.
- 가짜 서버 크롬 1440 전/후(`수정9/harness/cap470.js`): ① 설정 닉네임 저장 중 끊김 「저장 실패: Failed to fetch」 → 「저장 실패 / 인터넷 연결이 불안정해요…」 ② 모집인원 조절 창 열기 500 「불러오지 못했습니다: HTTP 500」 → 「불러오지 못했습니다 — 서버에 일시적인 문제가 있어요… (HTTP 500)」 ③ 공고 인기 설정 실패 브라우저 경고창 → 오류 창.
