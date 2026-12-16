# 2026-12-15 리뷰 링크 제출 + 자동 캐처 (결정 492 · migration 241)

- **적용 대상**: 본섭(main) · 영수증리뷰·예약리뷰의 리뷰 제출 단계(리뷰어 화면) · 직원 리뷰검수 · 새 Cloudflare Worker(`review-capture-worker/`)
- **변경**
  - 리뷰어가 네이버 리뷰 공유 링크를 내면 서버가 Worker 로 그 리뷰 카드만 캡처 + 매장·방문일·인증 수단을 읽어 공고와 비교한다. 같으면 제출(캡처는 기존 리뷰 캡처 저장 길), 매장이 완전히 다르거나 인증 수단이 반대면 자동 반려(같은 칸에서 재제출 · 2번 반려되면 사진 길), 애매하면 반려 없이 직원 「링크 확인 필요」, 비공개·안 열림·시간 초과·Worker 장애는 반려 없이 사진 올리기 칸.
  - 직원 리뷰검수에 유형 3개(링크 확인 필요 · 자동 반려됨 · 수동 사진 제출) · 자동 반려 카드(조치 버튼 없음).
  - **운영 스위치 기본 꺼짐** — 배포만으로는 아무것도 달라지지 않는다.
- **마이그레이션**: `241_review_link_checks.sql`(새 표 하나 · 추가만 · 기동 필수 표 아님).
- **운영 반영 순서 (상위가 승인 뒤)**
  1. 이 PR 머지 → 프론트·백엔드 자동 배포 (스위치 꺼짐이라 화면 불변).
  2. 운영 Worker 배포: `cd review-capture-worker && npm ci && npx wrangler deploy --name <운영 이름>` (`wrangler.toml` 의 staging 이름은 바꾸지 않는다 · 계정 `68b8e64fc892743ecf639d310e5bb1ca` · Workers Paid 확인됨).
  3. 비밀 열쇠: 임의 생성 → `npx wrangler secret put CAPTURE_TOKEN --name <운영 이름>` (파일·채팅에 남기지 않는다).
  4. Railway(백엔드) 환경변수 `REVIEW_CAPTURE_URL`(운영 Worker 주소) · `REVIEW_CAPTURE_TOKEN`(같은 열쇠) 추가.
  5. 운영 DB 에서 스위치 켜기(사용자 승인 뒤): `INSERT INTO app_settings (key, value) VALUES ('review_link_capture', '{"mode":"on"}') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;` — 켜진 뒤 첫 몇 건을 직원 리뷰검수에서 확인.
- **롤백(즉시)**: 스위치 끄기 `UPDATE app_settings SET value='{"mode":"off"}' WHERE key='review_link_capture'` 또는 Railway `REVIEW_LINK_HARD_OFF=1` → 화면은 바로 종전 사진 칸. 코드 롤백은 머지 커밋 `git revert -m 1 <SHA>`(표 `review_link_checks` 는 남아도 무해).
- **검증**: 단위·통합 `reviewLinkCapture` · `reviewLinkRoute` · Worker `npm test` · 로컬 가짜 DB + staging Worker 로 실제 네이버 링크 E2E · 안드로이드 크롬/아이폰 사파리 실기. 자세한 수치는 PR 본문.
