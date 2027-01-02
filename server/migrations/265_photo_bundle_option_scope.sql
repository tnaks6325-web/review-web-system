-- 265 · 결정 573 — 옵션이 여러 개인 공고의 포토사진 분배
-- 더하기만 · 두 번 돌려도 같다 · 필수 칸(REQUIRED_SCHEMA)에 넣지 않는다(없으면 옵션 하나 공고는 종전 동작, 여러 개 공고는 종전처럼 꺼짐)

-- 묶음이 어느 옵션의 사진인가: NULL = 안 고름 · 'all' = 전체 · 'opts' = option_keys 의 옵션(campaign_options.opt_key)
ALTER TABLE photo_bundles ADD COLUMN IF NOT EXISTS option_scope TEXT NULL;
ALTER TABLE photo_bundles ADD COLUMN IF NOT EXISTS option_keys TEXT[] NULL;

-- 옵션 이름을 바꾸거나 합친 뒤에도 「그 주문이 산 것」을 지금 이름으로 알기 위한 대응표(공고·주문당 한 줄).
-- 주문·채운 줄의 산 당시 이름은 그대로 둔다(결정 197). opt_key '' = 바꾸기 전에 이미 어느 옵션인지 몰랐던 주문.
CREATE TABLE IF NOT EXISTS photo_order_options (
  campaign_id         TEXT NOT NULL,
  order_submission_id TEXT NOT NULL,
  sheet_id            TEXT NOT NULL DEFAULT '',
  tab_name            TEXT NOT NULL DEFAULT '',
  opt_key             TEXT NOT NULL DEFAULT '',
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (campaign_id, order_submission_id)
);
CREATE INDEX IF NOT EXISTS idx_photo_order_options_tab ON photo_order_options (sheet_id, tab_name);
