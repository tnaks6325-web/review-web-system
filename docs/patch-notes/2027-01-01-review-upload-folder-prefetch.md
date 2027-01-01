# 2027-01-01 리뷰 사진 올리기 대기 줄이기 — 옵션 폴더를 확인하는 동안 미리 찾기 (결정 566)

> 이 문서는 변경 내용 기록이다. 운영 반영 여부는 여기에 적지 않았다.

## 적용 대상
- 리뷰어의 리뷰 사진 확인(`review-precheck`)과 그 뒤의 올리기. 눈에 보이는 화면 변화·스키마·마이그레이션·새 환경변수 없음.

## 변경
- `server/src/services/drive.service.js`: 찾기 전용 `warmSubFolder()` 신설(올리기와 같은 5분 저장).
- `server/src/routes/diag.routes.js`: 사진 확인이 검증된 리뷰어의 옵션 폴더를 뒤에서 미리 찾는다(응답을 기다리게 하지 않음).
- `frontend/js/search-app.js`: 옵션 폴더 이름을 한 곳(`_optionFolderName`)으로 모으고 확인 요청에 함께 보낸다 · `search.html` `?v=…-optfolder`.
- `server/tests/reviewOptionFolderWarm.test.js` 신설 · 화면 함수를 골라 실행하는 기존 시험 6개에 새 함수 이름 추가 · `blogFastBonusFront` 의 `?v=` 패턴 갱신.
- `review-upload` 는 그대로.

## 검증
내 컴퓨터 · 가짜 자료(운영 DB·드라이브 접속 0). 새 시험 24개 통과(고치기 전 코드에서 20개 실패) · 규칙 24가지를 하나씩 빼 보면 모두 실패.
바꾼 함수·파일·주소를 언급하는 시험 파일 195개 중 194개 통과, 실패 1개(`imageBackupSubmissionPaths.cjs` — `reviewUploadLimiter is not defined`, 결정 565 기록에도 있는 실패). 전체 시험은 돌리지 않았다.

## 남은 한계
- 바꾼 뒤의 운영 시간은 **재지 않았다**(예상 약 0.5초).
- 배포 뒤 확인: 로그의 「DB folder_url 사용」→「옵션 서브폴더」 간격.

## 롤백
커밋을 되돌린다(revert).
