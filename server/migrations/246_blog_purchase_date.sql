-- 246: 블로그체험단 — 승인할 때 정하는 구매 날짜(배정일) (결정 509)
--   campaign_applications.purchase_date — 직원이 승인할 때 블로거마다 정한 구매 날짜(NULL = 날짜 없는 종전 24시간 승인).
--   승인 시 expires_at = 배정일 KST 23:59:59 로 두고 status 는 종전처럼 'applied' 다(새 상태 없음 — 결정 127·138):
--   유효 홀드 소비처(정원·카드·하한·스윕·확정)는 전부 expires_at 시각 기준이라 그대로 작동한다.
--   배정일 전 구매양식 차단은 이 칸을 읽는 work-detail·제출(/api/submit/order) 두 곳이 한다(utils/blogPurchaseDate).
-- 더하기만 · IF NOT EXISTS · 백필 0 · 두 번 돌려도 안전. 되돌리기 = 코드 되돌리기(새 칸은 아무도 읽지 않으면 무해).
ALTER TABLE campaign_applications
  ADD COLUMN IF NOT EXISTS purchase_date DATE;
