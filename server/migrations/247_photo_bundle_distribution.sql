-- 247: 일반 리뷰작업 포토사진 자동 분배 1단계 — 업체가 준 사진을 「같은 배경 묶음」으로 묶어 리뷰어에게 하나씩 나눠 준다 (결정 511 · 2026-12-21).
--
-- ★ 가산 전용 · CHECK/FK 없음(082·137 규율) · 매 기동 재실행해도 멱등. 기동 필수 표(REQUIRED_TABLES)에는 넣지 않는다(결정 492 와 같은 선택 —
--   마이그레이션이 늦어도 서버는 뜨고 기능만 꺼진다 = 종전 동작). 필수 칸은 recruit_campaigns.photo_wait_days 하나뿐(REQUIRED_SCHEMA).
-- ★ 영수증 표(receipt_pool·receipt_review_files)와 섞지 않는다(결정 420) — 이 표들이 있어도 일반 작업표는 영수증 탭으로 읽히지 않는다.
--
-- ① recruit_campaigns 칸 3개 — 공고 설정(㉡)
--    photo_use        「업체제공 이미지 사용」 켜짐/꺼짐(기본 꺼짐 · 사진을 처음 올리면 서버가 자동으로 켠다)
--    photo_wait_days  「업체제공 이미지 첨부기한」 — 리뷰 차례부터 N일 — 선택지 3·5·7일만(기본 3 · 서버가 이 밖의 값은 거절). 기한이 지나면 그 줄은 「텍스트 자율리뷰」로 자동 전환
--    photo_enabled_at 켜진 시각(켜기 전에 이미 차례가 된 줄은 이 시각부터 기다림을 센다)
-- ② photo_review_files  비공개 사진 목록(파일 번호 기본키) — ★★ 결정 352 사진 통로의 거절 목록(imageAllowlist.PRIVATE_SOURCES)에 들어간다.
--    작업을 지워도 남긴다(영수증 목록 receipt_review_files 와 같은 이유 — 공개 통로 거절을 계속 지킨다).
-- ③ photo_items     작업(시트·탭)에 올라온 사진 한 장 = 한 줄. bundle_id NULL = 묶음 못 정한 사진(리뷰어에게 안 나간다)
-- ④ photo_bundles   묶음. status = proposed(AI 제안·확정 전) | confirmed(직원 확정 — 나눠 줄 수 있음)
-- ⑤ photo_batches   AI 묶기 작업 한 번(백그라운드) — status = running | done | failed
-- ⑥ photo_row_states 작업표 줄이 「리뷰 차례」가 되어 기다리기 시작한 순간의 기록 — 그 시각의 첨부기한을 복사해 둔다
--                   (직원이 나중에 날수를 바꿔도 이미 기다리는 사람은 처음 값 유지)
-- ⑦ photo_assignments 줄 ↔ 묶음 배정. 살아 있는 배정 = released_at IS NULL · 부분 유일 색인이 「묶음 하나는 한 사람」·「줄 하나는 묶음 하나」를 지킨다.
--                   2단계(자동 반려)가 「어떤 묶음을 줬는지」 읽는 자리이기도 하다.
-- 롤백: DROP TABLE photo_assignments, photo_row_states, photo_batches, photo_items, photo_bundles, photo_review_files;
--       ALTER TABLE recruit_campaigns DROP COLUMN photo_use, DROP COLUMN photo_wait_days, DROP COLUMN photo_enabled_at;
--   (코드가 먼저 되돌아가 있어야 한다 — 표가 없으면 사진 판정 조회가 실패해 종전 동작(기다림·잠금 0)이 된다)

ALTER TABLE recruit_campaigns ADD COLUMN IF NOT EXISTS photo_use BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE recruit_campaigns ADD COLUMN IF NOT EXISTS photo_wait_days INTEGER NOT NULL DEFAULT 3;
ALTER TABLE recruit_campaigns ADD COLUMN IF NOT EXISTS photo_enabled_at TIMESTAMPTZ;
-- ★ 이 파일은 배포마다 다시 돈다(migrate.js) — 이미 2 로 만들어진 칸(미리보기 서버)도 기본값을 3 으로 맞추고, 아직 한 번도 안 켠 공고(= 직원이 값을 고른 적 없음)의 옛 기본값 2 만 3 으로 옮긴다. 켜진 적 있는 공고의 값은 건드리지 않는다.
ALTER TABLE recruit_campaigns ALTER COLUMN photo_wait_days SET DEFAULT 3;
UPDATE recruit_campaigns SET photo_wait_days = 3 WHERE photo_wait_days = 2 AND photo_use = FALSE AND photo_enabled_at IS NULL;

CREATE TABLE IF NOT EXISTS photo_review_files (
  file_id     TEXT PRIMARY KEY,
  source      TEXT,
  mime_type   TEXT,
  created_by  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS photo_bundles (
  id            BIGSERIAL PRIMARY KEY,
  sheet_id      TEXT NOT NULL,
  tab_name      TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'proposed',
  source        TEXT NOT NULL DEFAULT 'ai',
  ai_conf       REAL,
  confirmed_by  TEXT,
  confirmed_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_photo_bundles_tab ON photo_bundles (sheet_id, tab_name, status);

CREATE TABLE IF NOT EXISTS photo_items (
  id          BIGSERIAL PRIMARY KEY,
  file_id     TEXT NOT NULL,
  sheet_id    TEXT NOT NULL,
  tab_name    TEXT NOT NULL,
  bundle_id   BIGINT,
  low_conf    BOOLEAN NOT NULL DEFAULT FALSE,
  created_by  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at  TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_photo_items_file ON photo_items (file_id);
CREATE INDEX IF NOT EXISTS idx_photo_items_tab ON photo_items (sheet_id, tab_name) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_photo_items_bundle ON photo_items (bundle_id) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS photo_batches (
  id           BIGSERIAL PRIMARY KEY,
  sheet_id     TEXT NOT NULL,
  tab_name     TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'running',
  photo_count  INTEGER NOT NULL DEFAULT 0,
  group_count  INTEGER NOT NULL DEFAULT 0,
  error_code   TEXT,
  started_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_photo_batches_tab ON photo_batches (sheet_id, tab_name, id DESC);

CREATE TABLE IF NOT EXISTS photo_row_states (
  sheet_id     TEXT NOT NULL,
  tab_name     TEXT NOT NULL,
  row_index    INTEGER NOT NULL,
  eligible_at  TIMESTAMPTZ NOT NULL,
  wait_days    INTEGER NOT NULL,
  deadline_at  TIMESTAMPTZ NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (sheet_id, tab_name, row_index)
);

CREATE TABLE IF NOT EXISTS photo_assignments (
  id                   BIGSERIAL PRIMARY KEY,
  bundle_id            BIGINT NOT NULL,
  sheet_id             TEXT NOT NULL,
  tab_name             TEXT NOT NULL,
  row_index            INTEGER NOT NULL,
  order_submission_id  TEXT,
  assigned_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at          TIMESTAMPTZ,
  released_at          TIMESTAMPTZ,
  release_reason       TEXT
);
-- ★ 같은 묶음이 두 사람에게 가지 않게 하는 마지막 방어(잠금이 뚫려도 DB 가 거절한다)
CREATE UNIQUE INDEX IF NOT EXISTS uq_photo_assign_bundle ON photo_assignments (bundle_id) WHERE released_at IS NULL;
-- 줄 좌표는 맨 끝 줄을 지우면 다른 주문이 다시 쓸 수 있다 — 「한 줄에 한 배정」은 주문 단위(그 주문의 배정만 센다). 옛 주문의 제출 끝난 배정(묶음 사용 기록)은 그대로 남는다.
-- (이 PR 의 테스트 서버 DB 에는 옛 정의 `uq_photo_assign_row`(주문 번호 없는 키)가 이미 만들어졌을 수 있다 — 새 이름으로 바꿔 만들고 옛것은 지운다. 운영에는 247 이 아직 오르지 않았다.)
DROP INDEX IF EXISTS uq_photo_assign_row;
CREATE UNIQUE INDEX IF NOT EXISTS uq_photo_assign_row_order ON photo_assignments (sheet_id, tab_name, row_index, COALESCE(order_submission_id, '')) WHERE released_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_photo_assign_tab ON photo_assignments (sheet_id, tab_name);
