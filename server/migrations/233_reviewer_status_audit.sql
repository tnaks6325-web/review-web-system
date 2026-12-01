-- 233: 리뷰어 「정지」 기록 칸 (결정 450 · 2026-12-01)
--   직원이 리뷰어 DB 에서 「정지」/「정지 해제」를 누르면 누가·언제·왜·그 전 값이 무엇이었는지 남긴다.
--   정지 자체는 기존 reviewers.status 값 '정지'(결정 448 이 이미 로그인을 막는 그 값)로 표현한다 — 새 상태 칸·새 표 없음.
-- ★ 추가만 한다(완화 금지) — 기존 칸 삭제·타입 변경·기존 행 갱신 없음. 새 칸은 모두 NULL 허용 · 기본값 없음(기존 행은 그대로 NULL).
-- ★ 막는 길(참여·구매양식·리뷰 제출 입구)은 기존 status 칸만 읽는다 — 이 칸들은 정지 설정 입구와 목록 표시만 쓴다.
--   그래서 REQUIRED_SCHEMA(부팅 거부 목록)에는 넣지 않는다: 이 칸이 없어도 서버는 뜨고, 정지 설정만 「준비 전」으로 답한다.
-- ★ 되돌리기 = 코드 되돌림(칸은 남겨도 무해). 필요하면 ALTER TABLE reviewers DROP COLUMN … 은 사람이 따로 판단한다.
ALTER TABLE reviewers ADD COLUMN IF NOT EXISTS status_prev       TEXT;          -- 정지 직전 status(해제하면 그대로 복원 — inactive 의 뜻을 지우지 않는다)
ALTER TABLE reviewers ADD COLUMN IF NOT EXISTS status_reason     TEXT;          -- 정지 사유(직원이 입력)
ALTER TABLE reviewers ADD COLUMN IF NOT EXISTS status_changed_by TEXT;          -- 마지막으로 정지/해제한 담당자 이름
ALTER TABLE reviewers ADD COLUMN IF NOT EXISTS status_changed_at TIMESTAMPTZ;   -- 그 시각
