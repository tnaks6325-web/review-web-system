-- 259: 하루짜리 공고를 시작 전에 미리 늘려도 정한 날에 연다 (결정 531 보강 2 · 258 의 함수만 바꾼다).
--
-- 258 은 시작일 **당일에** 늘린 것만 남겨서, 전날까지 늘린 하루짜리(총 300 → 400 · 하루 300)는 여러 날 작업으로 보고 주말·공휴일에 닫았다.
-- 이제 시작일이 아직 지나지 않았으면 남긴다. 시작일을 옮기면 옮긴 날로 따라간다.
-- ★ 시작 전에 **하루 인원을 줄인** 것은 추가 모집이 아니라 여러 날로 나눈 것 → 남기지 않고, 남아 있던 것도 지운다(결정 172).
--   시작일 당일에 줄인 것은 258 그대로 그날을 계속 연다(진행 중에 닫히지 않게).
-- ★ 시작일이 지난 공고는 건드리지 않는다 — 끝난 하루짜리를 여러 날 공고로 다시 쓸 때 옮긴 시작일이 열리지 않게.
-- ★ 멱등. 기존 공고 값은 바꾸지 않는다. 롤백 = 258 의 함수를 다시 실행.
CREATE OR REPLACE FUNCTION trg_recruit_campaigns_one_day_open() RETURNS trigger AS $fn$
DECLARE
  today DATE := (NOW() AT TIME ZONE 'Asia/Seoul')::date;
  was_one_day BOOLEAN;
  is_one_day BOOLEAN;
BEGIN
  IF OLD.start_date >= today AND NEW.start_date >= today THEN
    -- 하루짜리 = utils/oneDayWork.isOneDayWork 와 같은 뜻(둘 다 0보다 크고 총 모집 ≤ 하루 인원)
    was_one_day := COALESCE(OLD.recruit_total > 0 AND OLD.daily_limit > 0 AND OLD.recruit_total <= OLD.daily_limit, FALSE)
                   OR COALESCE(OLD.one_day_open_date = OLD.start_date, FALSE);
    is_one_day := COALESCE(NEW.recruit_total > 0 AND NEW.daily_limit > 0 AND NEW.recruit_total <= NEW.daily_limit, FALSE);
    IF was_one_day AND NOT is_one_day THEN
      IF NEW.start_date > today AND COALESCE(NEW.daily_limit, 0) < COALESCE(OLD.daily_limit, 0) THEN
        NEW.one_day_open_date := NULL;
      ELSE
        NEW.one_day_open_date := NEW.start_date;
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END
$fn$ LANGUAGE plpgsql;
