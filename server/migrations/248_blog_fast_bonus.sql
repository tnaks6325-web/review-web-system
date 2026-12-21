-- 248: 블로그체험단 2단계 — 원고료 + 배송 완료 기준 「빠른 포스팅 추가금」을 한 번에 입금 (결정 512)
--   recruit_campaigns.blog_fast_bonus            — 공고의 구간표 [{withinDays:3, amount:20000}, …] (빈 배열 = 추가금 없음 · 블로그 공고만 쓴다)
--   campaign_applications.blog_fast_bonus_snapshot — 신청이 만들어질 때 그 신청에 박제한 구간표(블로거가 신청 화면에서 본 표 — 결정 010/082)
--   order_submissions.blog_fast_bonus_snapshot   — 구매양식 확정 때 신청에서 COALESCE 로 이관(이미 있는 값은 안 덮는다 · campaignHold.service)
--   order_submissions.blog_delivered_at          — 블로거가 「받았어요」를 누른 서버 시각(한 번만 · 직원 입력 화면 없음)
--   order_submissions.blog_posted_at             — 포스팅(리뷰 제출)을 낸 서버 시각(완료 트랜잭션에서 처음 한 번만 · 작업표 포스팅제출일 칸과 별개)
--   (직원 대행 표지 order_submissions.blog_posted_by_staff 는 249 — PR 환경 DB 에 248 첫 판이 이미 적용돼 있어 같은 파일에 덧붙이면 칸이 안 생긴다)
-- 입금 판정은 위 저장값만 읽는다(NOW() 금지 · utils/blogFastBonus + payment.service.blogPayoutOf).
-- 더하기만 · IF NOT EXISTS · 백필 0 · 두 번 돌려도 안전. 되돌리기 = 코드 되돌리기(새 칸은 아무도 읽지 않으면 무해).
ALTER TABLE recruit_campaigns
  ADD COLUMN IF NOT EXISTS blog_fast_bonus JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE campaign_applications
  ADD COLUMN IF NOT EXISTS blog_fast_bonus_snapshot JSONB;
ALTER TABLE order_submissions
  ADD COLUMN IF NOT EXISTS blog_fast_bonus_snapshot JSONB,
  ADD COLUMN IF NOT EXISTS blog_delivered_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS blog_posted_at TIMESTAMPTZ;
