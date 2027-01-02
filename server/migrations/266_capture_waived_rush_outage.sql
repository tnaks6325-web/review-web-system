-- 266: 우리 장애로 구매캡처를 잃은 주문은 리뷰어에게 다시 받지 않는다 (결정 575 · 사용자 확정 2027-01-02)
--   2027-01-02 07:00(KST) 오픈 몰림(결정 571) 때 주문은 접수됐는데 캡처 업로드가 서버에 닿지 않았다. 사진은 서버 어디에도 없다.
--   대상 = 그 공고의 직접 제출 주문 중 07:00 이상 08:30 미만(KST)에 접수됐고 캡처가 지금도 빈 것. 다른 주문은 건드리지 않는다.
--   하는 일 = capture_flags 에 captureWaived 키 하나를 더한다(기존 flags·booking 키는 그대로). 다른 칸은 쓰지 않는다.
--   ★ 두 번 돌려도 안전(이미 표시한 줄은 지나간다). 잠금 대기 상한은 부팅 러너(server/index.js)가 건다.
--   스키마 변경 0(칸은 209) → REQUIRED_SCHEMA 등록 없음. 되돌리기 = 결정 575 「롤백」.
UPDATE order_submissions
   SET capture_flags = COALESCE(capture_flags, '{}'::jsonb) || jsonb_build_object('captureWaived', jsonb_build_object(
         'reason', 'rush_outage',
         'decision', 575,
         'at', to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))
 WHERE tab_name = 'campaign:camp_c0bae94a6291'
   AND source = 'order_submit'
   AND deleted_at IS NULL
   AND capture_file_id IS NULL
   AND capture_uploaded_at IS NULL
   AND purchase_bundle_version IS NULL
   AND submitted_at >= TIMESTAMPTZ '2027-01-01T22:00:00Z'
   AND submitted_at <  TIMESTAMPTZ '2027-01-01T23:30:00Z'
   AND (capture_flags -> 'captureWaived') IS NULL;
