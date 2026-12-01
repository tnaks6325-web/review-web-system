-- 233: 케이뱅크 보낼 돈 — 대량이체에 「직접 더한 금액」(결정 446 · 2026-12-01).
--
-- 담당자가 내려받은 케이뱅크 대량이체 파일에 리뷰웹 기록 밖의 줄(리뷰어 추가분)을 손으로 더해 보내 오던 돈(월 약 1,100만 원)을
-- 그 대량이체에 적게 한다. 케이뱅크로 보낼 돈 = 대량이체 금액 − 지난번 보내지 못해 케이뱅크에 남아 있는 돈 + 직접 더한 금액.
--   · manual_extra_amount : 직접 더한 금액(원 · 0 이상 정수 · 기본 0). 범위 검사는 PATCH /payment/batch/:id/extra-amount 가 한다.
--   · manual_extra_by / manual_extra_at : 마지막으로 적은 사람·시각(0 으로 고친 것도 남는다).
-- ★ 가산 전용 · CHECK/FK 없음(082·137 규율) · 러너가 매 기동 시 재실행하므로 멱등 · NOT NULL DEFAULT 0 은 메타데이터만 바꾼다(재작성 없음).
-- ★ 코드가 이 칸을 읽으므로(대량이체 목록·인트라넷 피드) index.js REQUIRED_SCHEMA 에 등록한다.
-- 롤백: ALTER TABLE payment_batches DROP COLUMN manual_extra_amount, DROP COLUMN manual_extra_by, DROP COLUMN manual_extra_at;
--   (코드가 먼저 되돌아가 있어야 한다 — 칸이 없으면 기동 필수 스키마 검사가 부팅을 막는다)

ALTER TABLE payment_batches ADD COLUMN IF NOT EXISTS manual_extra_amount INTEGER NOT NULL DEFAULT 0;
ALTER TABLE payment_batches ADD COLUMN IF NOT EXISTS manual_extra_by     TEXT;
ALTER TABLE payment_batches ADD COLUMN IF NOT EXISTS manual_extra_at     TIMESTAMPTZ;
