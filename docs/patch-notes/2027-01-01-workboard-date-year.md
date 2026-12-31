# 2027-01-01 작업보드 날짜의 해 — 연도 없는 날짜는 요일로 먼저 정한다 (결정 563)

> 이 문서는 변경 내용 기록이다. 운영 반영 여부는 여기에 적지 않았다.

## 적용 대상
- 작업표의 연도 없는 구매일자를 읽는 서버 기능: 번호 정리 · 구매가 쓰는 빈 줄 고르기 · 빈 줄 날짜 맞추기 · 작업 조건의 일정 · 발주 알림 완료 판정 · 오늘 채워진 줄 수 · 줄 삭제 보충.
- 직원 화면: 작업보드 날짜 달력이 처음 여는 해.
- 스키마·마이그레이션·저장값 변경 없음. 리뷰비·상품비 계산(`campaignFee`)은 바꾸지 않았다.

## 변경
- `server/src/utils/koreanDate.js`: `parseDateColumn` 이 칸의 요일이 맞는 해를 먼저 보고, 6개월 추론과 갈리면 같은 달의 서로 다른 날 수로 정한다(한 날에 반복된 줄은 1).
- `frontend/workdesk.html` `_wdDpParse`: 달력이 요일이 맞는 해(없으면 오늘과 가장 가까운 해)로 연다.
- `server/src/services/sheetlessDailyPlan.service.js`: 설명 주석만 갱신(동작 변경 없음).
- 새 가드 `server/tests/koreanDateWeekdayYear.test.js` · `server/tests/wdDpParseYear.test.js`.
- 기존 시험 3개: 틀린 요일 자료 2곳(`sheetlessDailyPlan` · `workdeskRowDeleteOrderCancel`)을 실제 요일로, `worktableRelayProjection` 의 "먼 날" 을 12개월 뒤로 옮기고 "7개월쯤 뒤는 적는다" 검사를 추가.

## 검증
내 컴퓨터 · 가짜 자료(운영 API·DB 접속 0). 운영 읽기 전용 측정 수치는 결정 563 의 「측정」(작업 지시자가 잰 값 · 구현 작업에서 다시 재지는 않음). 진짜 PostgreSQL 이 있어야 하는 절(`PGTEST_URL`)은 건너뛰었다.

## 남은 한계
결정 563 의 「알려진 한계」. 가장 큰 것: 6개월 넘게 앞선 날이 그 해 그 달의 하루뿐이고 같은 달에 지난해 줄이 있으면 지난해로 읽히며, 그 작업에 남는 빈 줄이 있으면 날짜 맞추기가 돌 때마다 두 빈 줄 사이를 오간다(6개월 안으로 들어오면 끝).

## 롤백
커밋을 되돌린다(revert). 저장값 변경이 없어 되돌릴 자료는 없다.
