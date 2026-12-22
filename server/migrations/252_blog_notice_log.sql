-- 252: 블로그체험단 블로거 안내 자동화 장부 (결정 521)
--   구매일 당일 9시 · 구매 기한 만료 · 추가금 기한 전날 · 입금 완료 — 1:1 문의함 + 카카오 알림톡.
--   한 줄 = 「한 사람 · 한 종류 · 한 차수」 한 번. dedupe_key 가 유일해서 재시도·서버 두 대·크론 겹침에도 한 번만 선점된다.
--   (공급자를 부르기 **전에** 줄을 먼저 만든다 — 한 번 시도한 줄은 다시 만들 수 없다.)
-- 더하기만 · IF NOT EXISTS · 두 번 돌려도 안전. 되돌리기 = 코드 되돌리기(새 표는 아무도 읽지 않으면 무해).
--   sheet_id/tab_name 칸을 만들지 않는다(작업 삭제 분류 가드 대상 아님) — 신청이 지워지면 줄도 함께 지워진다(CASCADE).
CREATE TABLE IF NOT EXISTS blog_notice_log (
  id              BIGSERIAL PRIMARY KEY,
  dedupe_key      TEXT NOT NULL,                       -- purchase_day:<신청> | expired:<신청> | tier_eve:<신청>:<차수> | paid:<입금 항목>
  kind            TEXT NOT NULL,                       -- purchase_day | expired | tier_eve | paid
  campaign_id     TEXT NOT NULL DEFAULT '',
  application_id  INTEGER REFERENCES campaign_applications(id) ON DELETE CASCADE,
  tier_no         INTEGER NOT NULL DEFAULT 0,          -- tier_eve 의 차수(1~3)
  payment_item_id UUID,                                -- paid 의 입금 회차 항목
  recipient_masked TEXT NOT NULL DEFAULT '',           -- 010-****-1234 (전체 번호는 장부에 남기지 않는다)
  inbox_state     TEXT NOT NULL DEFAULT 'pending',     -- pending | sent | failed | skipped
  inbox_reason    TEXT NOT NULL DEFAULT '',
  inbox_attempts  INTEGER NOT NULL DEFAULT 0,
  alim_state      TEXT NOT NULL DEFAULT 'none',        -- none | skipped | pending | accepted | failed | unknown
  alim_reason     TEXT NOT NULL DEFAULT '',            -- 건너뜀·실패 사유(쉬운 말 코드: switch_off · no_template · test_or_hidden · no_phone · daily_cap …)
  alim_attempts   INTEGER NOT NULL DEFAULT 0,
  alim_message_id TEXT,
  template_id     TEXT NOT NULL DEFAULT '',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_blog_notice_dedupe ON blog_notice_log (dedupe_key);
CREATE INDEX IF NOT EXISTS idx_blog_notice_app ON blog_notice_log (application_id);
CREATE INDEX IF NOT EXISTS idx_blog_notice_created ON blog_notice_log (created_at DESC);
