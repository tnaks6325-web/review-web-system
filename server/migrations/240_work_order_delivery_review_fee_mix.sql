-- 240 · 작업오더에 혼합 배송 유형별 리뷰비(실배송·빈박스) 칸 추가
--
-- 배경: 모집공고(152)에는 혼합 배송의 실배송·빈박스 리뷰비를 따로 정하는 칸이 있는데, 인트라넷에서 넘어오는
--   작업오더에는 "기본리뷰비" 한 칸뿐이라 혼합 오더를 접수하면 공고 폼이 빈 금액으로 열렸다(2026-12-14 신고:
--   실배송·빈박스 혼합 건에서 리뷰비 구분 안 됨). 이 칸은 접수 때 받아 발행 프리필로 공고 폼에 채우는 재료다.
--
-- ★ 컬럼 추가만 · 백필 0 · CHECK 0 = 배포 즉시 동작 불변(기본값 '[]' = 안 보냄).
-- ★ 양방향 공유 칸이 아니다 — 공고가 만들어진 뒤의 정본은 recruit_campaigns.delivery_review_fee_mix(152) 하나.
ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS delivery_review_fee_mix JSONB NOT NULL DEFAULT '[]'::jsonb;
