-- 256: 반려·보완요청으로 돌려보낸 시각과 그때의 원본 번호 (결정 529 · 7일 자동 삭제).
--
-- ★ 가산 전용 · 멱등. 옛 줄은 채우지 않는다 — returned_at 이 없으면 자동 삭제 대상이 아니다(추측해서 지우지 않는다).
-- 상태 변경 UPDATE(orderAdminStatus)가 이 칸에 쓰므로 기동 필수 칸(REQUIRED_SCHEMA)이다.
-- 롤백: 코드가 먼저 되돌아간 뒤 ALTER TABLE work_orders DROP COLUMN returned_at, DROP COLUMN returned_source_revision, DROP COLUMN returned_sync_version;
ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS returned_at TIMESTAMPTZ;
ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS returned_source_revision INTEGER;
ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS returned_sync_version BIGINT;
