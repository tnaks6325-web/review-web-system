-- 250 (결정 516) — 포토사진 분배 2단계: 받은 사진을 리뷰에 썼는지 확인한 결과(자동 반려 · 확인 필요 · 입금 보류)
--   배정(photo_assignments) 하나에 기록 한 줄. 사진 내용·AI 답 글은 담지 않는다(판정 요약 숫자·코드만).
--   hold = 자동 반려(또는 직원 반려)로 리뷰비 입금을 막는 중. 입금 판정의 단일 출처는 payment.service 가 이 칸만 읽는다.
--   fingerprint = 판정한 때의 리뷰 캡처 묶음 지문(마지막 제출 기준 — 늦게 온 판정은 지문이 달라 버린다).
-- 롤백(코드만 되돌리면 이 표는 쓰이지 않는다 — 남은 hold 행은 입금 보류를 일으키지 않는다):
--   DROP TABLE IF EXISTS photo_use_checks;
CREATE TABLE IF NOT EXISTS photo_use_checks (
  id               BIGSERIAL PRIMARY KEY,
  assignment_id    BIGINT NOT NULL,
  sheet_id         TEXT NOT NULL,
  tab_name         TEXT NOT NULL,
  row_index        INTEGER NOT NULL,
  fingerprint      TEXT NOT NULL DEFAULT '',
  status           TEXT NOT NULL DEFAULT 'pending',   -- pending | pass | rejected | review | unknown | restored
  hold             BOOLEAN NOT NULL DEFAULT FALSE,
  verdict1         JSONB,
  verdict2         JSONB,
  attempts         INTEGER NOT NULL DEFAULT 0,        -- attempt_fp 에 대한 시도 횟수(AI 장애 재시도 상한)
  attempt_fp       TEXT,
  last_error       TEXT,
  decided_at       TIMESTAMPTZ,
  resolved_by      TEXT,
  resolved_at      TIMESTAMPTZ,
  resolution       TEXT,                              -- staff_ok | staff_reject | restored
  notified_at      TIMESTAMPTZ,
  notify_error     TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_photo_use_checks_asg ON photo_use_checks (assignment_id);
CREATE INDEX IF NOT EXISTS idx_photo_use_checks_row ON photo_use_checks (sheet_id, tab_name, row_index);
CREATE INDEX IF NOT EXISTS idx_photo_use_checks_hold ON photo_use_checks (sheet_id, tab_name) WHERE hold;
