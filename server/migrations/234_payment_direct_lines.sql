-- 결정 455(사용자 확정 2026-12-01): 케이뱅크 대량이체 「직접 추가 줄」 — 직원이 내려받은 엑셀에 손으로 넣던 줄을 리뷰웹 회차에 정식으로 담는다.
--
-- 종류(direct_kind)
--   external_work : 리뷰웹 밖 작업(영수증·예약·블로그체험단 …) — 작업 이름(글자) + 선택으로 인트라넷 「리뷰웹 밖 작업」 선지급 줄(direct_manual_ref).
--                   작업표 줄이 없다(sheet_id·tab_name = '' · row_index = NULL · 연결 줄 없음).
--   price_diff    : 결제금액 차액 — 리뷰웹 작업의 이미 입금된 줄에 연결(그 줄의 마지막 입금 계좌로만 간다).
--   return_comp   : 반품·보상 — 위와 같은 연결.
--
-- ★★ 줄 잠금과 완전히 분리한다(완화 금지)
--   uq_payment_items_active(sheet_id, tab_name, row_index) 는 그대로 둔다. 직접 추가 줄은 row_index = NULL 이라 NULL 은 서로 같지 않게 취급돼
--   그 부분유니크에 걸리지도 풀지도 않는다 → 보통 줄을 「입금됨」으로 보이게도 「미입금」으로 보이게도 하지 않는다.
--   연결 줄 번호는 별도 칸(direct_link_row_index · 표시용 박제)과 연결 입금 항목 id(direct_link_item_id · 중복 검사 열쇠)에 둔다.
--   row_index 가 NULL 일 수 있는 경우를 아래 CHECK 가 「직접 추가 줄」 하나로만 좁힌다(보통 항목은 종전처럼 줄 번호 필수).
ALTER TABLE payment_batch_items ALTER COLUMN row_index DROP NOT NULL;
ALTER TABLE payment_batch_items
  ADD COLUMN IF NOT EXISTS direct_kind TEXT,
  ADD COLUMN IF NOT EXISTS direct_reason TEXT,
  ADD COLUMN IF NOT EXISTS direct_work_name TEXT,
  ADD COLUMN IF NOT EXISTS direct_manual_ref TEXT,
  ADD COLUMN IF NOT EXISTS direct_link_row_index INTEGER,
  ADD COLUMN IF NOT EXISTS direct_link_item_id UUID REFERENCES payment_batch_items(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS direct_duplicate_ok BOOLEAN NOT NULL DEFAULT FALSE;

DO $guards$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'payment_batch_items'::regclass AND conname = 'ck_payment_direct_shape') THEN
    ALTER TABLE payment_batch_items ADD CONSTRAINT ck_payment_direct_shape CHECK (
      -- 보통 항목: 줄 번호 필수 · 직접 추가 칸은 전부 비어 있다
      (direct_kind IS NULL AND row_index IS NOT NULL
        AND direct_reason IS NULL AND direct_work_name IS NULL AND direct_manual_ref IS NULL
        AND direct_link_row_index IS NULL AND direct_link_item_id IS NULL AND direct_duplicate_ok = FALSE)
      -- 리뷰웹 밖 작업: 작업 이름·사유 필수 · 줄 연결 없음 · 작업표 좌표 없음
      OR (direct_kind = 'external_work' AND row_index IS NULL AND direct_link_row_index IS NULL AND direct_link_item_id IS NULL
        AND btrim(COALESCE(direct_work_name, '')) <> '' AND btrim(COALESCE(direct_reason, '')) <> ''
        AND sheet_id = '' AND tab_name = '')
      -- 결제금액 차액 · 반품·보상: 사유 필수 · 작업 좌표와 연결 줄 필수 · 줄 잠금 칸(row_index)은 비어 있다
      OR (direct_kind IN ('price_diff', 'return_comp') AND row_index IS NULL AND direct_link_row_index IS NOT NULL
        AND btrim(COALESCE(direct_reason, '')) <> '' AND sheet_id <> '' AND tab_name <> ''
        AND direct_work_name IS NULL AND direct_manual_ref IS NULL)
    );
  END IF;
END
$guards$;

CREATE INDEX IF NOT EXISTS idx_payment_items_direct_link ON payment_batch_items(direct_link_item_id) WHERE direct_kind IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payment_items_direct_tab ON payment_batch_items(sheet_id, tab_name) WHERE direct_kind IS NOT NULL;
