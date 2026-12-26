# 2026-12-26 직원 화면 그림 이모지 → 단색 아이콘 — 전역 다듬기 2묶음 (결정 536)

## 적용 대상
- 본섭(운영) 리뷰웹시스템 직원 화면 `workdesk.html`.
- 리뷰어 화면(`index.html`·`campaign.html`·`search.html` 등)은 변경 없음. 리뷰어 화면과 같이 쓰는 파일도 고치지 않았다.
- 서버·스키마·마이그레이션 변경 없음. 동작·저장·계산·문구 변경 없음.

## 변경
- 새 파일 `frontend/fonts/rw-icons.v1.woff2`(11KB) — 이모지 코드포인트에 Font Awesome Free 6.4.0 Solid 글리프를 넣은 아이콘 글꼴(`RwIcons`). 폭 1em · 크기 0.9배. 글꼴에 든 글자 표 `frontend/fonts/rw-icons.map.json`.
- 만드는 도구 `scripts/icon-font/`(`map.json` 원본 표 · `build.py` · `README.md`).
- `workdesk.html`: 글꼴 미리 받기(`preload`), `@font-face` 두 벌(보통·기울임 · 굵기 100~900 · `font-display:block` · `unicode-range` 94종), 글꼴 변수 `--sans-ui`·`--sans-text`·`--mono-text` 추가(`--sans`·`--mono` 맨 앞에 `RwIcons`).
- 새 파일 `frontend/css/workdesk-icons.css` — 사람이 쓴 글 칸(입력칸 · 작업표 · 1:1 문의 · 교체요청 사유 · 협업 댓글 · 이체 메모 · 주소 · 공지 본문 · 공고 제목 · 리뷰어 화면 미리보기 · 견적서)은 아이콘 글꼴을 쓰지 않는다. 공통 틀 뒤에 읽는다.
- `_headers`: `/fonts/*` 1년 캐시(immutable · 파일 이름에 판 번호).
- 직원 화면만 싣는 파일(`workdesk.html`·`admin-settings.js`·`index-recruit.js`·`recruit-modal.js`)에서 아이콘 이모지 뒤의 변형 선택자(U+FE0F) 16곳 제거 — 사파리가 그 글자만 색 이모지로 그리기 때문(보이는 글자는 같다).
- 주석 오타 3곳(「결정 534」 → 「결정 535」 — 공통 틀을 가리키는 줄).

## 그대로 둔 것
- 색이 뜻인 이모지(🔴 🔵 🟢 🟩 🟦 ⚪ ⬛), 담당자·채널 표시(🥟 🥭 🫒 💛), 장식(🎉 🚀 ☀).
- 브라우저가 직접 그리는 곳: 고르는 칸의 펼친 목록, 마우스를 올리면 뜨는 설명, 확인 창.

## 검증 (실제 출력)
(최종 확인 뒤 채움)

## 롤백
이 PR 머지 커밋을 `git revert -m 1`. 데이터·스키마·서버 변경이 없어 화면만 이전 모양(그림 이모지)으로 돌아간다.
글꼴 파일은 브라우저에 1년 남지만, 되돌린 화면은 그 글꼴을 부르지 않는다.
