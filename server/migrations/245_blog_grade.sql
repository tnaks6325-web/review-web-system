-- 245: 블로그체험단 — 블덱스 등급 기록 + 공고별 최소 등급 (결정 508)
--   ① recruit_campaigns.min_blog_grade — 이 공고가 받는 블로그 최소 등급('' = 기준 없음).
--      블덱스 15단계(일반 < 준최1~7 < 최적1~3 < 최적1+~4+) 중 하나만 서버가 저장한다(utils/blogGrade).
--      공개 /list·PUBLIC_FIELDS_* 에는 싣지 않는다(직원 화면 전용).
--   ② reviewer_blog_grades — 직원이 블덱스에서 읽어 적은 블로그 등급 기록(쌓기만 하는 장부 · 최신 한 줄이 현재 등급).
--      키 = 블로그 아이디(소문자). 같은 사람이 다른 공고에 다시 와도 같은 아이디면 지난 기록을 그대로 본다.
--      외부 사이트(블덱스·슈퍼멤버스)를 서버가 부르지 않는다 — 사람이 보고 적은 값뿐.
--      reviewer_id·campaign_id·application_id 는 참고용 연결(FK 없음 — 리뷰어·공고·신청이 지워져도 기록은 남는다).
--      작업(sheet_id/tab_name)·업체(advertiser_id) 소속이 아니라서 작업 삭제·업체 합치기 분류 대상이 아니다.
-- 더하기만 · IF NOT EXISTS · 백필 0 · 두 번 돌려도 안전. 되돌리기 = 코드 되돌리기(새 칸·표는 아무도 읽지 않으면 무해).
ALTER TABLE recruit_campaigns
  ADD COLUMN IF NOT EXISTS min_blog_grade TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS reviewer_blog_grades (
  id             BIGSERIAL PRIMARY KEY,
  blog_id        TEXT NOT NULL,                      -- 네이버 블로그 아이디(소문자)
  grade          TEXT NOT NULL,                      -- 블덱스 15단계 중 하나
  grade_rank     INT NOT NULL,                       -- 0(일반) ~ 14(최적4+) — 정렬·비교용
  source         TEXT NOT NULL DEFAULT 'blogdex',
  reviewer_id    UUID NULL,                          -- 찾을 수 있을 때만(reviewers.id)
  campaign_id    TEXT NULL,                          -- recruit_campaigns.id 와 같은 타입
  application_id INTEGER NULL,                       -- campaign_applications.id 와 같은 타입
  checked_by     TEXT,
  checked_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_reviewer_blog_grades_blog
  ON reviewer_blog_grades (lower(blog_id), checked_at DESC);
