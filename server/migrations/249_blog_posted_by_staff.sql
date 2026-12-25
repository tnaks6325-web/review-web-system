-- 249: 블로그체험단 — 직원 대행 포스팅 표지 (결정 512 · 248 의 후속)
--   order_submissions.blog_posted_by_staff — 직원이 블로거 대신 포스팅을 냈고(작업보드 [📎 리뷰 대신 제출] · 직원 토큰 제출) 그 순간 받았어요 기록이 없었다는 사실의 박제
--                                           (TRUE 만 쓴다 · NULL = 아님). 이 줄은 받았어요 단계를 건너뛴 것이라 빠른 포스팅 추가금 0원 · 입금은 막지 않는다(사용자 확정 2026-12-21).
-- 248 과 나눈 이유: 러너는 _migrations 에 기록된 파일 이름을 건너뛴다 — 이미 적용된 248 에 칸을 덧붙이면 그 DB 에는 칸이 안 생겨 REQUIRED_SCHEMA 가 부팅을 거부한다.
-- 더하기만 · IF NOT EXISTS · 백필 0 · 두 번 돌려도 안전.
ALTER TABLE order_submissions
  ADD COLUMN IF NOT EXISTS blog_posted_by_staff BOOLEAN;
