-- 258: 하루짜리 공고가 「그날」 도중에 하루짜리가 아니게 되어도 그날은 계속 연다 (결정 531 보강).
--
-- 하루짜리(총 모집 ≤ 하루 인원)는 주말 제외여도 시작일에 연다(531). 그런데 그날 추가 모집으로 총 모집이 하루 인원을
-- 넘으면(또는 하루 인원을 줄이면) 하루짜리가 아니게 되어 그 순간 「주말 미게시」로 닫히고 작업표 빈 줄도 다음 영업일로 밀렸다.
-- ★ 총 모집·하루 인원을 쓰는 길이 여럿(차수·공고 저장·오더 공유 저장·정원 동기화)이라 트리거 하나로 남긴다(175 와 같은 방식).
-- ★ 시작일 당일에 바뀐 것만 남긴다 — 그 전에 여러 날 작업으로 바꾼 공고는 종전대로 주말·공휴일에 쉰다(결정 172).
-- ★ 가산 전용 · 멱등. 기존 공고는 채우지 않는다. 읽는 곳 = campaignWeekend.oneDayOpenDate 하나(시작일과 같을 때만 쓴다).
-- 롤백: 코드가 먼저 되돌아간 뒤 DROP TRIGGER recruit_campaigns_one_day_open ON recruit_campaigns;
--       DROP FUNCTION trg_recruit_campaigns_one_day_open(); ALTER TABLE recruit_campaigns DROP COLUMN one_day_open_date;
ALTER TABLE recruit_campaigns ADD COLUMN IF NOT EXISTS one_day_open_date DATE;

CREATE OR REPLACE FUNCTION trg_recruit_campaigns_one_day_open() RETURNS trigger AS $fn$
BEGIN
  -- 하루짜리 = utils/oneDayWork.isOneDayWork 와 같은 뜻(둘 다 0보다 크고 총 모집 ≤ 하루 인원)
  IF OLD.recruit_total > 0 AND OLD.daily_limit > 0 AND OLD.recruit_total <= OLD.daily_limit
     AND NOT COALESCE(NEW.recruit_total > 0 AND NEW.daily_limit > 0 AND NEW.recruit_total <= NEW.daily_limit, FALSE)
     AND NEW.start_date = OLD.start_date
     AND NEW.start_date = (NOW() AT TIME ZONE 'Asia/Seoul')::date THEN
    NEW.one_day_open_date := NEW.start_date;
  END IF;
  RETURN NEW;
END
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS recruit_campaigns_one_day_open ON recruit_campaigns;
CREATE TRIGGER recruit_campaigns_one_day_open
  BEFORE UPDATE ON recruit_campaigns
  FOR EACH ROW EXECUTE FUNCTION trg_recruit_campaigns_one_day_open();
