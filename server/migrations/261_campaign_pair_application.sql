-- 261: 함께 신청(인기상품 + 일반상품) 짝 (결정 548).
--
-- 함께 신청은 campaign_applications 두 줄이다(일반 N · 인기 P). 짝은 **인기 줄에만** 남긴다: P.pair_application_id = N.id.
-- 새 상태값은 만들지 않는다(둘 다 applied · 같은 만료 시각 — 살아 있는 자리를 읽는 곳은 그대로다).
-- FK 는 두지 않는다 — 짝은 안내·참여권 계산 재료이고, 신청 줄 정리(삭제)를 막지 않는다.
-- ★ 가산 전용 · 멱등. 기존 줄은 전부 NULL(= 짝 없음 — 종전 동작).
-- 롤백: 코드가 먼저 되돌아간 뒤 DROP INDEX idx_campaign_apps_pair; ALTER TABLE campaign_applications DROP COLUMN pair_application_id;
--       (짝 신청이 이미 있었으면 열을 남겨 둔다 — 지우면 참여권 계산 근거가 사라진다. 코드만 되돌려도 남은 열은 무해하다.)
ALTER TABLE campaign_applications ADD COLUMN IF NOT EXISTS pair_application_id INTEGER;

CREATE INDEX IF NOT EXISTS idx_campaign_apps_pair
  ON campaign_applications (pair_application_id) WHERE pair_application_id IS NOT NULL;
