-- 263: 중복입금 회수 요청 (결정 550)
--
-- 같은 상품값이 리뷰어에게 두 번 나갔을 때 돌려받을 돈의 기록. **가산 전용** — 기존 표·칸을 건드리지 않는다.
-- ★ 입금 판정·지급 대상·장부는 이 표를 읽지 않는다. 작업을 삭제해도 지우지 않는다(workTabDelete 「보존」).
-- ★ 되돌리기 = 코드 되돌림(표는 남겨도 무해). 표까지 없애려면 사람이 확인하고 따로:
--     DROP TABLE IF EXISTS payment_refund_requests;   -- 돌려받을 돈의 기록이 함께 사라진다

CREATE TABLE IF NOT EXISTS payment_refund_requests (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token                 TEXT NOT NULL UNIQUE,                 -- 로그인 없는 안내 링크의 열쇠
  status                TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('ready','sent','returned','cancelled')),

  participant_id        UUID NOT NULL,                        -- FK 없음(작업표 줄이 지워져도 기록은 남는다)
  sheet_id              TEXT,
  tab_name              TEXT,
  row_index             INTEGER,

  reviewer_name         TEXT,
  work_label            TEXT,
  transfer_memo         TEXT,                                 -- 통장에 찍힌 이름
  bank_name             TEXT,
  account_tail          TEXT,                                 -- 끝 4자리만 · 두 번째(중복) 입금 계좌(모르면 처음 입금 계좌)
  first_account_tail    TEXT,                                 -- 처음 입금 계좌 끝 4자리
  second_account_tail   TEXT,                                 -- 중복 입금 계좌 끝 4자리(받는 분 기록이 없으면 비움)
  first_bank_name       TEXT,

  first_key             TEXT,
  first_paid_at         TIMESTAMPTZ NOT NULL,
  first_amount          INTEGER,
  second_key            TEXT,
  second_paid_at        TIMESTAMPTZ NOT NULL,
  second_amount         INTEGER,
  amount                INTEGER NOT NULL CHECK (amount > 0),  -- 항상 second_amount

  recipient_check       TEXT CHECK (recipient_check IN ('bank','staff')),
  recipient_checked_by  TEXT,
  recipient_checked_at  TIMESTAMPTZ,

  created_by            TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_by               TEXT,
  sent_at               TIMESTAMPTZ,
  returned_by           TEXT,
  returned_at           TIMESTAMPTZ,
  returned_bank_key     TEXT,
  reopened_by           TEXT,                                 -- 「돌려받음」을 되돌린 사람
  reopened_at           TIMESTAMPTZ,
  cancelled_by          TEXT,
  cancelled_at          TIMESTAMPTZ,
  cancel_reason         TEXT
);

-- 같은 이체를 두 번 돌려 달라고 하지 않는다(취소한 요청은 제외).
CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_refund_second_key
  ON payment_refund_requests (second_key) WHERE status <> 'cancelled';
-- 통장 입금 한 줄은 요청 하나에만.
CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_refund_returned_bank_key
  ON payment_refund_requests (returned_bank_key) WHERE returned_bank_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payment_refund_participant ON payment_refund_requests (participant_id);
CREATE INDEX IF NOT EXISTS idx_payment_refund_status ON payment_refund_requests (status, created_at DESC);

-- 돌려받을 회사 계좌의 변경 기록 — 리뷰어에게 보이는 계좌라 누가·언제 바꿨는지 남긴다. 전체 계좌번호는 남기지 않는다.
CREATE TABLE IF NOT EXISTS payment_refund_account_changes (
  id         BIGSERIAL PRIMARY KEY,
  bank       TEXT,
  from_tail  TEXT NOT NULL DEFAULT '',
  to_tail    TEXT NOT NULL DEFAULT '',
  changed_by TEXT NOT NULL DEFAULT '',
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
