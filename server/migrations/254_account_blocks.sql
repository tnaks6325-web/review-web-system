-- 254 (결정 523) — 계좌 차단: 직원이 고른 계좌만 막는다(블랙리스트 98명의 계좌를 자동으로 넣지 않는다).
--   비교는 언제나 계좌번호 숫자만(은행 표기 차이 무시). 해제는 행을 지우지 않고 released_at 으로 남긴다.
--   account_block_allows    = 같은 계좌를 쓰지만 계속 참여하게 할 사람(가족 등)
--   account_block_decisions = 보류된 주문 한 건에 대한 직원의 답(allow = 이번 건 입금 · keep = 계속 보류)
--     target_key = 'o:<order_submissions.id>' | 'p:<campaign_participants.id>'(주문 연결이 없는 옛 줄)
-- 롤백(코드만 되돌리면 아무도 읽지 않는다 — 보류도 함께 풀린다):
--   DROP TABLE IF EXISTS account_block_decisions, account_block_allows, account_blocks; DROP INDEX IF EXISTS idx_os_account_digits;
CREATE TABLE IF NOT EXISTS account_blocks (
  id              BIGSERIAL PRIMARY KEY,
  account_digits  TEXT NOT NULL,
  bank_name       TEXT NOT NULL DEFAULT '',
  reason          TEXT NOT NULL,
  created_by      TEXT NOT NULL DEFAULT '',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by      TEXT,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  released_by     TEXT,
  released_at     TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_account_blocks_active ON account_blocks (account_digits) WHERE released_at IS NULL;

CREATE TABLE IF NOT EXISTS account_block_allows (
  block_id     BIGINT NOT NULL REFERENCES account_blocks(id) ON DELETE CASCADE,
  reviewer_id  UUID NOT NULL REFERENCES reviewers(id) ON DELETE CASCADE,
  created_by   TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (block_id, reviewer_id)
);

CREATE TABLE IF NOT EXISTS account_block_decisions (
  block_id    BIGINT NOT NULL REFERENCES account_blocks(id) ON DELETE CASCADE,
  target_key  TEXT NOT NULL,
  decision    TEXT NOT NULL CHECK (decision IN ('allow', 'keep')),
  decided_by  TEXT NOT NULL DEFAULT '',
  decided_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (block_id, target_key)
);

CREATE INDEX IF NOT EXISTS idx_os_account_digits
  ON order_submissions ((regexp_replace(COALESCE(account, ''), '[^0-9]', '', 'g'))) WHERE deleted_at IS NULL;
