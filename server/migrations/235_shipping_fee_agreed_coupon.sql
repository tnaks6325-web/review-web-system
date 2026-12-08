-- 235: 작업(공고·작업오더)의 「배송비 조건」「사전 협의 쿠폰」 — 구매캡처 결제금액 규칙의 작업 설정 칸 (사용자 확정 2026-12-07).
--
-- 결제금액 = 상품금액 + 배송비(포인트·적립금은 안 뺌) · 쿠폰·즉시할인은 「사전 협의 쿠폰 = 있음」일 때만 뺀다.
--   shipping_fee_type  ''=미설정(≠무료) · 'free'=무료 · 'paid'=유료
--   shipping_fee       '' 또는 숫자 글자 — 유료일 때만 뜻이 있다(선택 입력). TEXT 인 이유: 양방향 공유 칸(필수 배송메세지 196/192 와 같은 모양)의
--                      동적 쓰기가 빈 값을 같은 모양으로 쓰고, 정수 칸에 '' 를 넣는 오류가 어디서도 나지 않게.
--   agreed_coupon      ''=미설정(없음과 같은 동작) · 'none'=없음 · 'has'=있음
--   work_orders(인트라넷 리뷰오더가 접수) ↔ recruit_campaigns(구매양식 판독이 읽는 곳) 양방향 공유 칸.
-- ★ 가산 전용 · 러너가 매 기동 시 전 파일을 재실행하므로 멱등이어야 한다. 기존 작업은 전부 '' (= 무변화 · 기본 규칙).
-- 롤백: 6칸을 DROP COLUMN(코드가 먼저 되돌아가 있어야 한다).

ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS shipping_fee_type TEXT NOT NULL DEFAULT '';
ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS shipping_fee TEXT NOT NULL DEFAULT '';
ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS agreed_coupon TEXT NOT NULL DEFAULT '';
ALTER TABLE recruit_campaigns ADD COLUMN IF NOT EXISTS shipping_fee_type TEXT NOT NULL DEFAULT '';
ALTER TABLE recruit_campaigns ADD COLUMN IF NOT EXISTS shipping_fee TEXT NOT NULL DEFAULT '';
ALTER TABLE recruit_campaigns ADD COLUMN IF NOT EXISTS agreed_coupon TEXT NOT NULL DEFAULT '';
