-- ═══════════════════════════════════════════════════════════
-- 251: 제출 열 키워드 「리뷰」 시드 — 블로그체험단 3단계 시범 운영 결함 X-1 (결정 517)
--
-- 새 DB(테섭·PR 미리보기·새 설치)에서는 migration 006 이 제출 키워드를 6개만 시드해서
-- 블로그 작업표의 「리뷰」 열을 리뷰제출 열로 못 알아봤다 → 블로그 포스팅 제출이 503(REVIEW_BOARD_WRITE_FAILED)로 영영 실패.
-- 코드 기본값(indexBuilder DEFAULT_SUBMIT_KEYWORDS)은 「리뷰」를 갖고 있지만 DB 에 행이 하나라도 있으면 DB 가 이긴다.
-- 운영 DB 에는 이미 「리뷰」가 있다(읽기 전용 확인 2026-12-21: submit 키워드 7개) → 이 파일은 거기선 아무 일도 하지 않는다.
--
--  · 유일키 = UNIQUE(category, keyword)(migration 006) → ON CONFLICT DO NOTHING: 이미 있으면(꺼 둔 행 포함) 건드리지 않는다.
--  · 데이터 시드뿐(표·칸 추가 없음) → REQUIRED_SCHEMA 에 등록하지 않는다(표·칸 존재 검사 장치).
--  · 다른 행·칸을 바꾸지 않는다(UPDATE/DELETE 0).
-- ═══════════════════════════════════════════════════════════
INSERT INTO index_keywords (category, keyword) VALUES
  ('submit', '리뷰')
ON CONFLICT (category, keyword) DO NOTHING;
