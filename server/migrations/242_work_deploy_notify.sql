-- 242: 체험단 투입 완료 알림톡 (결정 484)
--   ① 업체별 설정 — 기존 업체 설정 행(trackb_advertiser_prefs)에 칸 2개만 더한다(업체 합치기가 이미 그 행을 옮긴다).
--      기본 꺼짐 · 받을 번호 비어 있음 → 배포만으로는 아무에게도 가지 않는다.
--   ② 발송 장부 — (작업, 날짜)마다 자동 발송 한 줄(부분 유일 색인) · 시험 발송은 같은 표에 kind='test' 로 따로 남긴다(유일 색인 밖 · 탭 이름을 바꾸면 tabRename 이 이 표의 tab_name 도 함께 옮긴다).
--      한 번 시도한 줄은 다시 보내지 않는다(accepted·failed·unknown 모두).
-- 더하기만 · IF NOT EXISTS · 두 번 돌려도 안전. 되돌리기 = 코드 되돌리기(새 칸·표는 아무도 읽지 않으면 무해).
ALTER TABLE trackb_advertiser_prefs ADD COLUMN IF NOT EXISTS deploy_notify_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE trackb_advertiser_prefs ADD COLUMN IF NOT EXISTS notify_phone TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS trackb_deploy_notify_sends (
  id            BIGSERIAL PRIMARY KEY,
  kind          TEXT NOT NULL DEFAULT 'auto',        -- 'auto'(자동 점검) | 'test'(관리자 시험 발송)
  sheet_id      TEXT NOT NULL,
  tab_name      TEXT NOT NULL,
  day           DATE NOT NULL,                       -- KST 날짜(그 날의 자리가 모두 찬 날)
  advertiser_id TEXT NOT NULL DEFAULT '',
  work_kind     TEXT NOT NULL DEFAULT '',            -- 'review' | 'booking'
  state         TEXT NOT NULL DEFAULT 'pending',     -- pending | accepted | failed | unknown | skipped
  reason        TEXT NOT NULL DEFAULT '',            -- 건너뜀·실패 사유(쉬운 말 코드)
  phone_masked  TEXT NOT NULL DEFAULT '',            -- 010-****-1234 (전체 번호는 장부에 남기지 않는다)
  template_id   TEXT NOT NULL DEFAULT '',
  message_id    TEXT,
  work_title    TEXT NOT NULL DEFAULT '',
  created_by    TEXT NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- ★ 한 작업·한 날 = 자동 발송 한 줄(동시 실행·롤링 배포가 겹쳐도 한쪽만 선점한다)
CREATE UNIQUE INDEX IF NOT EXISTS uq_deploy_notify_auto_day
  ON trackb_deploy_notify_sends (sheet_id, tab_name, day) WHERE kind = 'auto';
CREATE INDEX IF NOT EXISTS idx_deploy_notify_adv
  ON trackb_deploy_notify_sends (advertiser_id, created_at DESC);
