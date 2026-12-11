-- 239: 리뷰어 본인 이름 직접 수정 — 1회 제한 표시 칸 (사용자 확정 2026-12-09).
--
-- 오타로 가입한 리뷰어가 내정보에서 본인 이름을 한 번 고칠 수 있다.
-- name_changed_at = 고친 시각(NULL = 아직 안 고침 = 고칠 수 있음), previous_name = 고치기 전 이름(문의 대응·추적용).
-- ★ 추가만 한다(완화 금지) — 기존 행은 둘 다 NULL 이라 "아직 안 고침"으로 읽혀 지금 모양 그대로다.
-- ★ 이 칸은 서버가 한 번 쓰면 다시 쓰지 않는다(2회 이상은 1:1 문의로 담당자가 처리).
ALTER TABLE reviewers ADD COLUMN IF NOT EXISTS name_changed_at TIMESTAMPTZ;
ALTER TABLE reviewers ADD COLUMN IF NOT EXISTS previous_name TEXT;
