-- 262: 쿠팡 가격 변동 알림 (결정 549 · 사용자 확정 2026-12-30).
--   campaign_price_reports: source 'change' = 접수된 구매의 결제금액이 공고와 500원 이상 다름(그때의 기준·결제 금액) · '' = 종전 신고.
--   campaign_price_alerts : seen_amount = 알림이 본 결제금액(모르면 NULL) · ae_notified_at = 오더 등록자(AE)에게 처리메모를 보낸 때.
-- ★ 가산 전용 · 멱등. 옛 행은 '' / NULL 그대로 — 이미 열린 알림은 다음 신고가 올 때만 AE 메모 대상(일괄 발송 없음).
-- 롤백: 코드만 되돌려도 남은 칸은 무해하다(칸은 남겨 둔다).
ALTER TABLE campaign_price_reports ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT '';
ALTER TABLE campaign_price_reports ADD COLUMN IF NOT EXISTS expected_amount INT NULL;
ALTER TABLE campaign_price_reports ADD COLUMN IF NOT EXISTS paid_amount INT NULL;
ALTER TABLE campaign_price_alerts ADD COLUMN IF NOT EXISTS seen_amount INT NULL;
ALTER TABLE campaign_price_alerts ADD COLUMN IF NOT EXISTS ae_notified_at TIMESTAMPTZ NULL;
