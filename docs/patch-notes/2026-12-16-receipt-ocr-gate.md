# 2026-12-16 영수증 사진 글자 인식 사전 검수 (결정 501 · 마이그레이션 0)

- **적용 대상**: 본섭(main) · 영수증 사진 올리기 입구 `POST /api/order/receipt-review-image`(인트라넷 리뷰오더 · 리뷰웹 관리자 공고 수정 창 · 작업보드 프록시 공통) · 짝 PR = inadd-webapp 인트라넷 화면(`claude/receipt-ocr-gate`)
- **변경**
  - 사진을 드라이브에 올리기 전에 AI(기존 Gemini 모델)가 같은 사진을 **두 번 독립으로** 읽어 「네이버 글자 인식이 읽을 수 있나」를 본다. 두 번 모두 눕거나 거꾸로 · 두 번 모두 못 읽음 · 핵심 값(상호·번호·일시·승인번호·금액)이 둘 이상 서로 다름 · 짧은 변 200px 미만이면 **422 `receipt_unreadable` + 사람 문장**으로 막는다(드라이브·비공개 목록에 쓰기 전).
  - AI 장애·시간 초과(15초)·응답 깨짐·열쇠 없음 = 막지 않고 올린 뒤 「확인 못 함」 표시.
  - 리뷰웹 관리자 창: 거절 사진을 사진별 이유와 함께 「올리지 못한 사진」 목록에 보이고 영수증에는 넣지 않는다.
- **운영 스위치 기본 켜짐**: 끄기 `INSERT INTO app_settings (key,value) VALUES ('receipt_ocr_gate','{"mode":"off"}') ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`(10초 안에 반영) · 비상 = Railway `RECEIPT_OCR_GATE_OFF=1`. 꺼짐 = 종전과 동일(응답에 `ocr` 칸도 없음).
- **마이그레이션**: 없음. 새 환경변수 필수 아님(선택: `RECEIPT_OCR_DEADLINE_MS` · `RECEIPT_OCR_CONCURRENCY`).
- **배포 순서**: 리뷰웹(이 PR)과 인트라넷 PR 은 어느 쪽이 먼저여도 된다 — 새 서버 + 옛 인트라넷은 거절 문장이 [다시 올리기] 버튼 툴팁에만 보이고(올라간 사진은 종전대로), 옛 서버 + 새 인트라넷은 종전 오류 처리 그대로. 둘 다 올라가야 사진별 이유가 화면에 보인다.
- **배포 뒤 확인**: Railway 로그에 `[receiptOcr] 거절 reason=… WxH 해시` 줄의 크기 표기가 `size?` 가 아닌지(= 서버 사진 도구가 실제로 쓰이는지) · 처음 며칠 거절 건수와 직원 문의로 거짓 차단 확인.
- **롤백(즉시)**: 스위치 끄기(위) 또는 `RECEIPT_OCR_GATE_OFF=1` → 재배포 없이 종전 동작. 코드 롤백은 머지 커밋 `git revert -m 1 <SHA>`(표·칸 변경 없음).
- **검증**: 단위·입구 통합 `receiptOcrGate.test.js` · 관리자 창 `receiptOcrGateUi.test.js` · 실제 Gemini 평가 44장(정상 18/18 통과 · 막아야 14/14 거절 · 거짓 차단 0 — 같은 세트로 맞춘 수치라 낙관적) · 로컬 실제 Postgres + 진짜 브라우저 E2E(가짜 AI·드라이브).
