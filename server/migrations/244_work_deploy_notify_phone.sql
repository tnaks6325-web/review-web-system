-- 244: 투입 완료 알림톡 — 작업별 받는 사람 번호 (결정 502 · 결정 484 확장)
--   ① trackb_work_notify_phones — 작업(sheet_id, tab_name)마다 받는 번호 최대 1개. 있으면 그 작업은 이 번호로만 가고(업체 기본 번호로는 안 감), 없으면 업체 기본 번호(notify_phone)로 간다.
--      업체 id 칸을 두지 않는다 — 소유는 advertiserForTab 이 그때그때 정한다(업체 합치기·작업 이관을 따라간다). 탭 이름을 바꾸면 tabRename 이 이 표도 옮기고, 작업을 지우면 workTabDelete 가 함께 지운다.
--   ② 발송 장부에 recipient_source — 그 줄이 어느 번호로 갔는지('work' 작업별 번호 | 'default' 업체 기본 번호 | ''(건너뜀·옛 줄)). 번호 자체는 종전처럼 마스킹본(phone_masked)만 남긴다.
-- 더하기만 · IF NOT EXISTS · 두 번 돌려도 안전. 되돌리기 = 코드 되돌리기(새 표·칸은 아무도 읽지 않으면 무해 · 작업별 번호는 무시되고 업체 기본 번호로 돌아간다).
CREATE TABLE IF NOT EXISTS trackb_work_notify_phones (
  sheet_id   TEXT NOT NULL,
  tab_name   TEXT NOT NULL,
  phone      TEXT NOT NULL,                       -- 숫자만(010…)
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (sheet_id, tab_name)
);
ALTER TABLE trackb_deploy_notify_sends ADD COLUMN IF NOT EXISTS recipient_source TEXT NOT NULL DEFAULT '';
