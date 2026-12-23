-- 253 (결정 522) — 블로그체험단 4단계: 공고 블로그 가이드 칸 + 제출된 포스팅 자동 점검 + 직원 수정 요청·확인 완료
--   ① recruit_campaigns.blog_guide : 가이드 칸(메인·서브 키워드 · 최소 사진 수 · 최소 글자 수 · 동영상/움짤 · 구매처 링크 · 광고 표시 · 메모). NULL = 가이드 없음(점검·보류 없음 = 종전 그대로).
--      리뷰웹 전용 칸(연결(양방향) 공고 공유 칸에 넣지 않는다 — 결정 512 의 blog_fast_bonus 와 같다).
--   ② blog_post_checks : 작업표 줄(sheet_id · tab_name · row_index) 하나에 점검 결과 한 줄 + 직원 확인 상태.
--      status = pass | fail | unknown(글을 못 읽음·판정 못 함) · review_state = none | requested(수정 요청) | confirmed(확인 완료).
--      items = 판정에 쓴 값 전부(항목별 기준·측정값·결과) · facts = 읽은 글에서 뽑은 숫자·목록(본문 글은 저장하지 않는다) · guide_snapshot = 점검 때의 가이드.
--      입금 보류 판정은 payment.service.blogPayoutOf 가 이 표의 status·review_state 만 읽는다.
--   ③ blog_post_check_log : 점검·수정 요청·확인 완료 기록(덧붙이기만 — 마지막 점검만 남기지 않는다).
-- 더하기만 · IF NOT EXISTS · 두 번 돌려도 안전. 되돌리기 = 코드 되돌리기(새 칸·표는 아무도 읽지 않으면 무해 · 남은 줄은 입금 보류를 일으키지 않는다).
--   ★ push 뒤에는 이 파일에 칸을 덧붙이지 않는다(PR 환경 DB 에 첫 판이 이미 적용됨 → 새 번호 파일로).
ALTER TABLE recruit_campaigns ADD COLUMN IF NOT EXISTS blog_guide JSONB;

CREATE TABLE IF NOT EXISTS blog_post_checks (
  id              BIGSERIAL PRIMARY KEY,
  sheet_id        TEXT NOT NULL,
  tab_name        TEXT NOT NULL,
  row_index       INTEGER NOT NULL,
  campaign_id     TEXT NOT NULL DEFAULT '',
  post_url        TEXT NOT NULL DEFAULT '',          -- 제출된 포스팅 주소(블로거가 낸 그대로)
  read_url        TEXT NOT NULL DEFAULT '',          -- 실제로 읽은 주소(PostView.naver 정규화)
  status          TEXT NOT NULL DEFAULT 'unknown',   -- pass | fail | unknown
  fail_count      INTEGER NOT NULL DEFAULT 0,
  unknown_count   INTEGER NOT NULL DEFAULT 0,
  items           JSONB,                             -- [{key,label,status,expected,actual,note}]
  facts           JSONB,                             -- {title, charCount, imageCount, motionCount, videoCount, links:[…], adMarks:[…]}
  guide_snapshot  JSONB,
  read_reason     TEXT NOT NULL DEFAULT '',          -- 못 읽은 사유 코드(timeout · http_404 · not_se_post · rate_limited …)
  source          TEXT NOT NULL DEFAULT '',          -- blogger | staff_submit | staff_recheck
  checked_at      TIMESTAMPTZ,
  review_state    TEXT NOT NULL DEFAULT 'none',      -- none | requested | confirmed
  request_reason  TEXT NOT NULL DEFAULT '',
  review_by       TEXT NOT NULL DEFAULT '',
  review_at       TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_blog_post_checks_row ON blog_post_checks (sheet_id, tab_name, row_index);
CREATE INDEX IF NOT EXISTS idx_blog_post_checks_tab ON blog_post_checks (sheet_id, tab_name);

CREATE TABLE IF NOT EXISTS blog_post_check_log (
  id          BIGSERIAL PRIMARY KEY,
  sheet_id    TEXT NOT NULL,
  tab_name    TEXT NOT NULL,
  row_index   INTEGER NOT NULL,
  kind        TEXT NOT NULL,                         -- check | request_fix | confirm | resubmit
  status      TEXT NOT NULL DEFAULT '',              -- check 의 결과(pass | fail | unknown)
  detail      JSONB,
  actor       TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_blog_post_check_log_row ON blog_post_check_log (sheet_id, tab_name, row_index, created_at DESC);
