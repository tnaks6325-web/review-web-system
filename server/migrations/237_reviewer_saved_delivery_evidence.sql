-- 237: 저장된 배송정보 — 명의 확인 근거 줄 숨김·승격 기록 칸 (결정 475 · Codex P2 반영 2026-12-08).
--
-- 236 을 고치지 않고 따로 둔 이유: 러너는 _migrations 에 기록된 파일 이름을 건너뛴다. 236 의 첫 판이 이미 적용된 DB(PR 시험 환경)에서는
--   236 에 덧붙인 칸이 영영 생기지 않아 필수 스키마 검사가 부팅을 거부했다(2026-12-08 PR #1943 시험 환경 실측).
-- ★ 추가만 한다 — 기존 칸·행 변경 없음. 기본값 NULL 이라 옛 행은 그대로(숨김 아님 · 승격 아님).

-- ★ 명의 확인 근거(source='fold' 줄)는 리뷰어의 저장 목록 조작(고치기·지우기)으로 흔들리면 안 된다 — 줄을 바꾸거나 지우면 승인 증명(profileHash)이 달라져
--   이미 받은 승인이 IDENTITY_APPROVAL_STALE 로 거절된다(Codex P2). 그래서 fold 줄은 고치지도 지우지도 않고:
--   · hidden_at  — 리뷰어가 목록에서 지운(또는 다른 값으로 고쳐서 대체한) fold 줄. 목록·5개 세기에서만 빠지고 명의 확인은 그대로 읽는다.
--   · prior_scope_key — 정리(fold)가 리뷰어의 사용자 줄을 명의 확인 근거(fold)로 승격하면서 옮기기 전 범위('self' | 'card:<id>'). 되돌리기가 이 값으로 사용자 줄로 되돌린다(NULL = 승격 아님).
ALTER TABLE reviewer_delivery_addresses ADD COLUMN IF NOT EXISTS hidden_at TIMESTAMPTZ;
ALTER TABLE reviewer_delivery_addresses ADD COLUMN IF NOT EXISTS prior_scope_key TEXT;
