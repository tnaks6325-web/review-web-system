-- 238: 저장된 배송정보 별명 칸 (결정 480 · 사용자 확정 2026-12-09).
--
-- 리뷰어가 저장된 배송정보 줄마다 구분용 별명(예: 「세희1대구」 · 10자까지 · 비워 둬도 됨)을 붙인다.
-- ★ 추가만 한다(완화 금지) — 기존 칸·행 변경 없음. 기본값 '' 라 옛 행은 그대로(별명 없음 = 지금 모양).
-- ★ 별명은 화면 표시용이다 — 명의 확인 근거(loadDeliveryAddresses → profileHash)는 이 칸을 읽지 않는다(승인 증명 불변).
-- ★ 옛 서버의 INSERT(정리 fold · 저장 목록)는 이 칸을 몰라도 기본값으로 통과한다.
ALTER TABLE reviewer_delivery_addresses ADD COLUMN IF NOT EXISTS label TEXT NOT NULL DEFAULT '';
