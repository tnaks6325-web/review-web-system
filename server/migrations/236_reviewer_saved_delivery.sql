-- 236: 저장된 배송정보 — 기존 「본계정 추가 배송지」 표(186)를 확장한다 (결정 475 · 사용자 확정 2026-12-08).
--
-- 리뷰어가 구매양식 안에서 「받는 분 · 연락처 · 주소」 한 묶음을 명의당 최대 5개 저장·고치기·지우기 한다.
--   새 표를 만들지 않는다 — 옛 97행(전원 1개 · source='fold')이 그대로 목록에 보이도록 같은 표를 쓴다(사본 금지).
-- ★ 추가만 한다(완화 금지) — 기존 칸 삭제·타입 변경·기존 행 갱신 없음. 새 칸은 기본값이 있어 옛 행은 그대로(phone='' · scope_key='self').
--   · phone     — 연락처(숫자만). 옛 정리 줄은 연락처가 없어 ''.
--   · scope_key — 어느 명의의 줄인가: 'self'(본계정 — 옛 줄 전부) | 'card:<명의 카드 번호>'(타계정). 다른 명의 주소를 섞지 않는다(결정 181 ④).
--   · updated_at — 마지막으로 손댄 시각(목록 정렬). 옛 줄은 NULL(created_at 으로 정렬).
-- ★ 옛 UNIQUE 색인 (owner, address_key, recipient) 은 그대로 둔다 — 옛 정리(fold)의 ON CONFLICT 가 이 색인에 기댄다(옛 서버와 함께 떠 있어도 안전).
-- ★ source 허용값에 'user'(리뷰어가 직접 저장)를 더한다. 명의 확인이 읽는 줄은 source='fold' 뿐이다(승인 증명 불변).
-- ★ 러너는 _migrations 에 기록된 파일 이름을 건너뛴다(한 번만 적용) — 그래도 재시도·수동 실행 대비로 멱등하게 쓴다.
--   ★ 이미 어딘가(PR 시험 환경 포함)에 적용된 이 파일은 고치지 않는다 — 새 칸은 다음 번호 파일로(237).

ALTER TABLE reviewer_delivery_addresses ADD COLUMN IF NOT EXISTS phone      TEXT NOT NULL DEFAULT '';
ALTER TABLE reviewer_delivery_addresses ADD COLUMN IF NOT EXISTS scope_key  TEXT NOT NULL DEFAULT 'self';
ALTER TABLE reviewer_delivery_addresses ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;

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
