-- 261: 광고주 화면 입금기한 (결정 548)
--   ① 업체별 설정 — 기존 업체 설정 행(trackb_advertiser_prefs)에 칸 2개만 더한다(업체 합치기가 이미 그 행을 옮긴다).
--      due_mode: off(기본 · 안 보임) | staff(직원만) | on(직원 + 광고주) · due_rule_from: 이 날짜 이후 시작한 계약만 자동 계산.
--   ② 직원이 고친 기한 — 계약(sales_id) 단위(계약 1건을 작업 여럿이 나눠 쓴다). 작업·업체 칸은 두지 않는다 —
--      어느 작업·업체의 계약인지는 trackb_settlement_links 와 소유 판정이 그때그때 정한다(탭 이름 변경·작업 이관·업체 합치기를 따라간다).
-- 더하기만 · IF NOT EXISTS · 두 번 돌려도 안전. 되돌리기 = 코드 되돌리기(새 칸·표는 아무도 읽지 않으면 무해).
ALTER TABLE trackb_advertiser_prefs ADD COLUMN IF NOT EXISTS due_mode TEXT NOT NULL DEFAULT 'off' CHECK (due_mode IN ('off','staff','on'));
ALTER TABLE trackb_advertiser_prefs ADD COLUMN IF NOT EXISTS due_rule_from DATE NULL;

CREATE TABLE IF NOT EXISTS trackb_settlement_due (
  sales_id  TEXT PRIMARY KEY,                  -- 인트라넷 sales.id (계약)
  due_date  DATE NOT NULL,
  set_by    TEXT NOT NULL DEFAULT '',
  set_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
