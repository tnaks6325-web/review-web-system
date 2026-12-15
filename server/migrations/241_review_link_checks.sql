-- 241: 리뷰 링크 자동 확인 기록 (결정 492 · 2026-12-15)
--   영수증리뷰·예약리뷰의 리뷰 제출 단계에서 리뷰어가 낸 네이버 리뷰 공유 링크를 서버가 열어 본 결과를 한 번에 한 줄씩 남긴다.
--   무엇에 쓰나: ① 같은 참여건의 자동 반려 횟수(2번이면 사진 길 열림) ② 직원 리뷰검수의 「링크 확인 필요 · 자동 반려됨 · 수동 사진 제출」 표시
--                ③ 같은 리뷰 id 를 다른 참여건이 또 낼 때 표시(재활용 방지)
-- ★ 추가만 하는 표 — 다른 표를 바꾸지 않는다. 없어도 서버는 뜬다(REQUIRED_TABLES 에 넣지 않음 · 링크 기능만 꺼짐 — 사진 길은 그대로).
-- ★ 사진은 자동 반려된 건의 캡처 한 장만 BYTEA 로 두고(직원 카드 썸네일용) 30일이 지나면 서버가 NULL 로 비운다.
--   받아들여진 건의 캡처는 기존 리뷰 캡처 업로드 길(Drive)로만 저장된다 — 여기에 두지 않는다.
-- ★ (sheet_id, tab_name) 가 있으므로 작업 삭제 때 같이 지운다(workTabDelete DELETE_TABLES).
-- ★ 되돌리기 = 코드 제거 + DROP TABLE review_link_checks (다른 곳이 이 표를 참조하지 않는다).
CREATE TABLE IF NOT EXISTS review_link_checks (
  id                BIGSERIAL PRIMARY KEY,
  application_id    INTEGER NOT NULL,                 -- campaign_applications.id (참여건) — FK 는 걸지 않는다(기록은 신청이 지워져도 남는다)
  campaign_id       TEXT NOT NULL DEFAULT '',
  owner_reviewer_id UUID,
  work_kind         TEXT NOT NULL DEFAULT '',         -- receipt | booking
  sheet_id          TEXT NOT NULL DEFAULT '',
  tab_name          TEXT NOT NULL DEFAULT '',
  row_index         INTEGER NOT NULL DEFAULT 0,
  link              TEXT NOT NULL DEFAULT '',
  final_url         TEXT NOT NULL DEFAULT '',
  review_id         TEXT NOT NULL DEFAULT '',         -- 네이버 리뷰 id(24자리 16진수) — 모르면 ''
  state             TEXT NOT NULL,                    -- ok | review(확인 필요) | reject(자동 반려) | unavailable(확인 못 함)
  reason            TEXT NOT NULL DEFAULT '',         -- store_differs · method_differs · name_variant · store_unread · method_unread · visit_unread · no_expected_place · review_reused · private · not_found · timeout · blocked · busy · error
  store_verdict     TEXT NOT NULL DEFAULT '',         -- same | variant | differs | unknown
  method_verdict    TEXT NOT NULL DEFAULT '',         -- same | differs | unknown
  read_json         JSONB NOT NULL DEFAULT '{}'::jsonb,      -- 링크에서 읽은 값(매장·방문일·인증 수단·n번째 방문·조회수 …)
  expected_json     JSONB NOT NULL DEFAULT '{}'::jsonb,      -- 공고 쪽 값(매장 이름 · 인증 수단)
  reject_no         INTEGER NOT NULL DEFAULT 0,       -- 이 참여건의 몇 번째 자동 반려인가(반려일 때만)
  capture_hash      TEXT NOT NULL DEFAULT '',
  capture_jpeg      BYTEA,                            -- 자동 반려된 건만 · 30일 뒤 비움
  preview_y         NUMERIC,                          -- 캡처 안에서 본문 글자가 시작하는 위치(0~1) — 카드 썸네일 맞춤용
  duration_ms       INTEGER NOT NULL DEFAULT 0,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_review_link_checks_app   ON review_link_checks (application_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_review_link_checks_row   ON review_link_checks (sheet_id, tab_name, row_index, id DESC);
CREATE INDEX IF NOT EXISTS idx_review_link_checks_rid   ON review_link_checks (review_id) WHERE review_id <> '';
CREATE INDEX IF NOT EXISTS idx_review_link_checks_image ON review_link_checks (created_at) WHERE capture_jpeg IS NOT NULL;
