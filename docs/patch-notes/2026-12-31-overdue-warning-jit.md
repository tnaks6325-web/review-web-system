# 2026-12-31 리뷰어 홈 경고·받을 금액 조회 — JIT 끄기 (결정 561)

## 적용 대상
- 백엔드만. 리뷰어 홈의 「리뷰 미작성 경고」·「받을 예정 금액」 조회(`boundedReviewRead` 를 타는 읽기).
- 화면·응답 형식·스키마 변경 없음.

## 변경
- `server/src/services/boundedReviewRead.service.js`: 조회 트랜잭션에 `SET LOCAL jit = off` 추가(이 트랜잭션에만 적용).
- 배경: 조회는 몇 ms 인데 JIT 컴파일이 3초 넘게 걸려 1.5초 제한에 걸렸다(2026-12-31 운영 실측: 경고 787건 중 778건 503).

## 검증
- 운영 읽기 전용 EXPLAIN ANALYZE(리뷰어 4명): 기본 3.3~3.7초(대부분 JIT) → `jit=off` 실행 1~5ms, 같은 계획·같은 결과.
- `jit=off` 로 최근 60일 구매 리뷰어 1,239명 재실행: 실패 0.
- 시험: `boundedReviewRead` · `reviewerOverdueReviewWarningPg`(PGlite)에 확인 추가, 관련 시험 통과.
- 배포 후 확인할 것: `overdue-review-warning` 의 503 비율 · `review-earnings` 의 `REVIEW_WARNING_BUSY` 건수.

## 롤백
- 변경 커밋 revert. 마이그레이션 없음.
