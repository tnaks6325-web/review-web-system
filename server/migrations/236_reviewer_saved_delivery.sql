-- 236: 저장된 배송정보 — 기존 「본계정 추가 배송지」 표(186)를 확장한다 (결정 474 · 사용자 확정 2026-12-08).
--
-- 리뷰어가 구매양식 안에서 「받는 분 · 연락처 · 주소」 한 묶음을 명의당 최대 5개 저장·고치기·지우기 한다.
--   새 표를 만들지 않는다 — 옛 97행(전원 1개 · source='fold')이 그대로 목록에 보이도록 같은 표를 쓴다(사본 금지).
-- ★ 추가만 한다(완화 금지) — 기존 칸 삭제·타입 변경·기존 행 갱신 없음. 새 칸은 기본값이 있어 옛 행은 그대로(phone='' · scope_key='self').
--   · phone     — 연락처(숫자만). 옛 정리 줄은 연락처가 없어 ''.
--   · scope_key — 어느 명의의 줄인가: 'self'(본계정 — 옛 줄 전부) | 'card:<명의 카드 번호>'(타계정). 다른 명의 주소를 섞지 않는다(결정 181 ④).
--   · updated_at — 마지막으로 손댄 시각(목록 정렬). 옛 줄은 NULL(created_at 으로 정렬).
-- ★ 옛 UNIQUE 색인 (owner, address_key, recipient) 은 그대로 둔다 — 옛 정리(fold)의 ON CONFLICT 가 이 색인에 기댄다(옛 서버와 함께 떠 있어도 안전).
-- ★ source 허용값에 'user'(리뷰어가 직접 저장)를 더한다. 명의 확인이 읽는 줄은 source='fold' 뿐이다(승인 증명 불변).
-- ★ 러너가 매 기동 시 전 파일을 재실행하므로 멱등이어야 한다.

ALTER TABLE reviewer_delivery_addresses ADD COLUMN IF NOT EXISTS phone      TEXT NOT NULL DEFAULT '';
ALTER TABLE reviewer_delivery_addresses ADD COLUMN IF NOT EXISTS scope_key  TEXT NOT NULL DEFAULT 'self';
ALTER TABLE reviewer_delivery_addresses ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
-- ★ 명의 확인 근거(source='fold' 줄)는 리뷰어의 저장 목록 조작(고치기·지우기)으로 흔들리면 안 된다 — 줄을 바꾸거나 지우면 승인 증명(profileHash)이 달라져
--   이미 받은 승인이 IDENTITY_APPROVAL_STALE 로 거절된다(Codex P2). 그래서 fold 줄은 고치지도 지우지도 않고:
--   · hidden_at  — 리뷰어가 목록에서 지운(또는 다른 값으로 고쳐서 대체한) fold 줄. 목록·5개 세기에서만 빠지고 명의 확인은 그대로 읽는다.
--   · prior_scope_key — 정리(fold)가 리뷰어의 사용자 줄을 명의 확인 근거(fold)로 승격하면서 옮기기 전 범위('self' | 'card:<id>'). 되돌리기가 이 값으로 사용자 줄로 되돌린다(NULL = 승격 아님).
ALTER TABLE reviewer_delivery_addresses ADD COLUMN IF NOT EXISTS hidden_at TIMESTAMPTZ;
ALTER TABLE reviewer_delivery_addresses ADD COLUMN IF NOT EXISTS prior_scope_key TEXT;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint
              WHERE conname = 'reviewer_delivery_addresses_source_check'
                AND conrelid = 'reviewer_delivery_addresses'::regclass
                AND pg_get_constraintdef(oid) NOT LIKE '%user%') THEN
    ALTER TABLE reviewer_delivery_addresses DROP CONSTRAINT reviewer_delivery_addresses_source_check;
    ALTER TABLE reviewer_delivery_addresses
      ADD CONSTRAINT reviewer_delivery_addresses_source_check CHECK (source IN ('fold', 'user'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_reviewer_delivery_addresses_owner_scope
  ON reviewer_delivery_addresses (owner_reviewer_id, scope_key);
