-- 242: 인트라넷 리뷰오더의 「타 공고 참여자 투입금지설정」 — 이 오더로 만든 공고에 투입하지 않을 이전 오더 목록 (결정 500)
--
-- ★ 값 = 인트라넷 리뷰오더 id(work_orders.source_review_order_id)의 JSON 배열. 인트라넷 오더가 정본이고 리뷰웹은 한 방향으로 받기만 한다
--   (양방향 공유 칸이 아님 — 공유 저장은 공유 칸만 읽으므로 거기 넣으면 접수된 오더의 수정이 조용히 버려진다).
-- ★ 추가만 한다(칸 하나). 기본 '[]' = 종전 동작. 지우거나 바꾸는 문장 없음 · 안 보낸 옛 인트라넷은 이 칸을 건드리지 않는다.
ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS exclude_source_orders JSONB NOT NULL DEFAULT '[]'::jsonb;
