-- 255: 포토사진 분배 3단계 — 인트라넷 입구 · 묶음 버전 번호 · 같은 사진 두 번 막기 (결정 525 · 2026-12-23).
--
-- ★ 가산 전용 · CHECK/FK 없음 · 매 기동 재실행해도 멱등 · 기동 필수 표(REQUIRED_TABLES/SCHEMA)에는 넣지 않는다(247 과 같은 선택 — 늦어도 서버는 뜨고 기능만 꺼진다).
-- ① photo_items.content_sha256  사진 내용 지문(sha256 hex 64자). 같은 작업(시트·탭)에 같은 지문의 살아 있는 사진은 하나만(부분 유일 색인).
--    지문이 없는 옛 줄(NULL)·지워진 줄(deleted_at)은 색인 밖 — 지운 사진은 다시 올릴 수 있다.
-- ② photo_tab_versions  (시트·탭) 단위 묶음 버전 번호. 묶음이 바뀔 때마다(옮기기·합치기·확정·확정 취소·사진 지우기·AI 묶기 결과) +1.
--    인트라넷·직원 창이 같은 번호로 「늦은 쪽 거절(409)」을 한다. 행이 없으면 버전 0.
-- 롤백: DROP TABLE photo_tab_versions; DROP INDEX uq_photo_items_sha; ALTER TABLE photo_items DROP COLUMN content_sha256;
--       (코드가 먼저 되돌아가 있어야 한다 — 새 코드는 이 칸을 읽는다)

ALTER TABLE photo_items ADD COLUMN IF NOT EXISTS content_sha256 TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_photo_items_sha ON photo_items (sheet_id, tab_name, content_sha256)
  WHERE deleted_at IS NULL AND content_sha256 IS NOT NULL;

CREATE TABLE IF NOT EXISTS photo_tab_versions (
  sheet_id    TEXT NOT NULL,
  tab_name    TEXT NOT NULL,
  version     BIGINT NOT NULL DEFAULT 0,
  updated_by  TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (sheet_id, tab_name)
);
