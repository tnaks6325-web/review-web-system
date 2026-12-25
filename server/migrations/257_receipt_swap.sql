-- 257: 영수증리뷰 [다른 영수증으로 바꾸기] — 문제 영수증 표시(receipt_pool 칸 3개) + 바꾸기 기록(receipt_swap_log) — 결정 531 (사용자 확정 2026-12-25).
--
-- 배경: 네이버에서 「인식할 수 없는 영수증」 · 「이미 쓴 영수증」 · 「다른 지점으로 바뀜」이 나오면 종전에는 「취소 후 재참여」뿐이었고,
--   취소한 영수증이 번호순으로 다음 사람에게 다시 갔다(운영: 한 영수증이 4명에게 5번). 이제 리뷰어·직원이 [다른 영수증으로 바꾸기]를 누르면
--   지금 영수증을 「문제 영수증」으로 표시하고 안 쓴 영수증 한 장을 받는다 — 문제 영수증은 다시 배정되지 않는다.
--
-- ① receipt_pool.problem_at / problem_reason / problem_by = 문제 영수증 표시(이유 코드 · 누가 · 언제).
--    ★ status 는 건드리지 않는다('open' 그대로) — status='cancelled' 로 만들면 「모집 인원 = 취소 아닌 영수증 수」(결정 444 불변식)과
--      인트라넷 목록이 틀어진다. 문제 영수증도 모집 수(total)에는 그대로 든다. 배정(pickReceiptInTx)·남은 영수증 수에서만 빠진다.
--    ★ receiptTakenSql(= 「간 영수증」 · 빼기 판정)은 의미를 바꾸지 않는다 — 문제 영수증은 「간」 영수증이 아니라서 인트라넷이 그대로 뺄 수 있다.
--    이유 코드: unreadable(인식 안 됨) · used(이미 쓴 영수증) · other_store(다른 매장) · staff_other(직원 판단 — 직원 전용).
-- ② receipt_swap_log = 추가만 하는 기록. 리뷰어는 같은 공고에서 한 사람당 1번만 바꿀 수 있어 그 횟수의 근거이기도 하다(actor_kind='reviewer' 줄 수).
--    action = 'swap'(바꾸기) · 'unuse'(직원 쓰지 않기) · 'restore'(직원 다시 쓰기).
-- ★ 가산 전용 · CHECK/FK 없음(082·137 규율) · 러너가 매 기동 시 재실행하므로 멱등.
-- 롤백: DROP TABLE receipt_swap_log; ALTER TABLE receipt_pool DROP COLUMN problem_at, DROP COLUMN problem_reason, DROP COLUMN problem_by;
--   (코드가 먼저 되돌아가 있어야 한다 — 옛 코드는 이 칸을 몰라 문제 영수증을 다시 배정한다. 되돌리기 전에 문제 영수증이 있으면 직원이 확인한다)

ALTER TABLE receipt_pool ADD COLUMN IF NOT EXISTS problem_at     TIMESTAMPTZ;
ALTER TABLE receipt_pool ADD COLUMN IF NOT EXISTS problem_reason TEXT;
ALTER TABLE receipt_pool ADD COLUMN IF NOT EXISTS problem_by     TEXT;

CREATE TABLE IF NOT EXISTS receipt_swap_log (
  id             BIGSERIAL PRIMARY KEY,
  work_order_id  TEXT,
  sheet_id       TEXT NOT NULL,
  tab_name       TEXT NOT NULL,
  action         TEXT NOT NULL,
  application_id BIGINT,
  from_pool_id   BIGINT,
  to_pool_id     BIGINT,
  reason         TEXT,
  actor_kind     TEXT NOT NULL,
  actor          TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_receipt_swap_log_app ON receipt_swap_log (application_id) WHERE application_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_receipt_swap_log_tab ON receipt_swap_log (sheet_id, tab_name);

COMMENT ON COLUMN receipt_pool.problem_at IS '영수증리뷰(결정 531) — 문제 영수증으로 표시된 때. 있으면 배정·남은 영수증 수에서 빠진다(status 는 open 그대로).';
