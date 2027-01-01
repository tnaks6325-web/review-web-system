-- 260: 모집공고를 만들기 전에 오더에서 늘린 하루짜리도 정한 날에 연다 (결정 531 보강 3).
--
-- 258·259 는 공고 행이 있을 때만 「원래 하루짜리였다」를 남긴다. 오더 단계에서 총 인원을 늘린 뒤 공고를 만들면 흔적이 없어
-- 여러 날 작업으로 보고 주말·공휴일 시작일에 닫혔다(접수 작업표 날짜도 다음 영업일로 깔렸다).
-- ① 오더(work_orders)에도 같은 표시를 남긴다 — 규칙은 259 와 같다(시작 전에 하루 인원을 줄이면 여러 날로 나눈 것 → 남기지 않음).
-- ② 공고가 만들어질 때 오더의 표시(또는 오더가 지금 하루짜리)를 넘겨받는다. 공고의 하루 인원이 오더보다 적으면 나눈 것 → 넘겨받지 않음.
-- ★ 가산 전용 · 멱등. 기존 오더·공고 값은 바꾸지 않는다. 읽는 곳 = utils/oneDayWork.orderOpenDate(접수 작업표).
-- 롤백: 코드가 먼저 되돌아간 뒤 DROP TRIGGER work_orders_one_day_open ON work_orders; DROP FUNCTION trg_work_orders_one_day_open();
--       DROP TRIGGER recruit_campaigns_one_day_open_ins ON recruit_campaigns; DROP FUNCTION trg_recruit_campaigns_one_day_open_ins();
--       ALTER TABLE work_orders DROP COLUMN one_day_open_date;
ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS one_day_open_date DATE;

CREATE OR REPLACE FUNCTION trg_work_orders_one_day_open() RETURNS trigger AS $fn$
DECLARE
  today DATE := (NOW() AT TIME ZONE 'Asia/Seoul')::date;
  was_one_day BOOLEAN;
  is_one_day BOOLEAN;
BEGIN
  IF OLD.start_date >= today AND NEW.start_date >= today THEN
    was_one_day := COALESCE(OLD.recruit_count > 0 AND OLD.daily_count > 0 AND OLD.recruit_count <= OLD.daily_count, FALSE)
                   OR COALESCE(OLD.one_day_open_date = OLD.start_date, FALSE);
    is_one_day := COALESCE(NEW.recruit_count > 0 AND NEW.daily_count > 0 AND NEW.recruit_count <= NEW.daily_count, FALSE);
    IF was_one_day AND NOT is_one_day THEN
      IF NEW.start_date > today AND COALESCE(NEW.daily_count, 0) < COALESCE(OLD.daily_count, 0) THEN
        NEW.one_day_open_date := NULL;
      ELSE
        NEW.one_day_open_date := NEW.start_date;
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS work_orders_one_day_open ON work_orders;
CREATE TRIGGER work_orders_one_day_open
  BEFORE UPDATE OF recruit_count, daily_count, start_date ON work_orders
  FOR EACH ROW EXECUTE FUNCTION trg_work_orders_one_day_open();

CREATE OR REPLACE FUNCTION trg_recruit_campaigns_one_day_open_ins() RETURNS trigger AS $fn$
DECLARE
  today DATE := (NOW() AT TIME ZONE 'Asia/Seoul')::date;
BEGIN
  IF NEW.one_day_open_date IS NULL AND NEW.start_date >= today AND COALESCE(NEW.source_work_order_id, '') <> ''
     AND NOT COALESCE(NEW.recruit_total > 0 AND NEW.daily_limit > 0 AND NEW.recruit_total <= NEW.daily_limit, FALSE)
     AND EXISTS (
       SELECT 1 FROM work_orders w
        WHERE w.id = NEW.source_work_order_id AND w.start_date >= today
          AND w.daily_count > 0 AND NEW.daily_limit >= w.daily_count
          AND ((w.recruit_count > 0 AND w.recruit_count <= w.daily_count) OR w.one_day_open_date = w.start_date)
     ) THEN
    NEW.one_day_open_date := NEW.start_date;
  END IF;
  RETURN NEW;
END
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS recruit_campaigns_one_day_open_ins ON recruit_campaigns;
CREATE TRIGGER recruit_campaigns_one_day_open_ins
  BEFORE INSERT ON recruit_campaigns
  FOR EACH ROW EXECUTE FUNCTION trg_recruit_campaigns_one_day_open_ins();
