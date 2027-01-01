# 아이콘 글꼴 (RwIcons) — 직원 화면(결정 536 · 537) · 리뷰어 화면(결정 547)

화면 코드의 그림 이모지 글자(`📦`, `⚠️` …)는 **그대로 두고**, 보이는 모양만 한 가지 단색 아이콘으로 바꾸는 작은 글꼴이다.
이모지 코드포인트 → Font Awesome Free 6.4.0 Solid 글리프(직원 화면이 이미 쓰는 아이콘 세트).
색이 뜻인 이모지(빨강·파랑·초록 점, 은행 색 네모)는 단색 아이콘이 아니라 **색을 지닌 납작한 점·고리·네모**로 넣는다(결정 537 — 글꼴 안의 색 표 COLR/CPAL).

| 파일 | 하는 일 |
|---|---|
| `map.json` | 원본 표. `icons`(이모지 → 아이콘 이름) · `dots`(색 점: 이모지 → 모양·색·까닭) · `keepColor`(일부러 넣지 않는 이모지와 까닭) · `faCodepoints`(아이콘 이름 → Font Awesome 코드) · `version` |
| `build.py` | 표대로 글꼴을 만든다 → `frontend/fonts/rw-icons.v<판>.woff2` + `frontend/fonts/rw-icons.map.json` |

## 아이콘을 더하거나 바꿀 때
1. `map.json` 의 `icons` 에 `"이모지": "font-awesome 아이콘 이름"` 을 더하고, 그 이름이 `faCodepoints` 에 없으면 코드도 더한다
   (https://cdn.jsdelivr.net/npm/@fortawesome/fontawesome-free@6.4.0/css/all.min.css 의 `.fa-이름:before{content:"\\f…"}`).
2. **`version` 을 올린다** — 글꼴은 1년 캐시(immutable)라 같은 이름으로 바꾸면 옛 글꼴이 남는다.
3. 글꼴을 다시 만든다(`build.py` 맨 위 실행법). 옛 판 파일은 지운다.
4. `frontend/workdesk.html` 의 `preload` 한 줄과 `@font-face` 두 줄의 파일 이름을 새 판으로 바꾼다.
   **리뷰어 화면도 같은 글꼴을 쓴다(결정 547)** — 다섯 화면(`index`·`campaign`·`search`·`recruit`·`report.html`)의 `preload` 한 줄씩과 `frontend/css/reviewer-icons.css` 의 `@font-face` 두 줄도 같이 바꾼다.
5. `node server/tests/workdeskIcons536.test.js` — 범위(unicode-range)에 빠진 글자가 있으면 넣을 줄을 알려 준다.
   리뷰어 화면 쪽은 `node server/tests/reviewerIcons547.test.js`(범위는 `css/reviewer-icons.css` 에 있다).

## 색 점을 더하거나 바꿀 때 (`dots`)
- `"이모지": {"shape": "dot" | "ring" | "square" | "fa:아이콘 이름", "color": "--토큰 이름" | "#rrggbb", "why": "까닭"}`.
  - `dot` 점 · `ring` 빈 동그라미 · `square` 모서리 둥근 네모 · `fa:heart` 처럼 쓰면 그 아이콘 모양에 색을 입힌다(💛).
  - 색은 되도록 `workdesk.html :root` 의 토큰 이름으로 적는다(`--bad`·`--accent`·`--safe`·`--ink`). 만들 때 그 값을 읽어 글꼴에 굽는다.
- ★ **토큰 색을 바꿨으면 글꼴을 다시 만들고 판을 올린다** — 글꼴 속 색은 저절로 따라가지 않는다. 가드 ④ 가 어긋남을 잡는다.
- 폭은 0.82em(아이콘은 1em). 색 표를 못 읽는 브라우저에서는 그 자리 글자색의 단색 점으로 보인다.
- `icons` 와 `dots` 에 같은 글자를 함께 넣지 않는다(색이 뜻인 글자를 단색 아이콘으로 만들지 않는다).

## 넣지 않는 것
- **담당자 표시**: 🥟(만두) 🥭(망고) — 사람을 가리킨다.
- **표정·하트·손**: 사람이 쓰는 글에 흔하다. 화면 아이콘으로 쓰지 않는다.
  화면이 쓰는 두 개만 예외 — 💛(채널 「카카오메이커스」 · 노란 하트 모양 그대로 납작하게), 🙋(업무가이드 항목 · 손 아이콘).
- **U+FE0F(변형 선택자)·ZWJ**: 글꼴의 14번 cmap 표가 `✏️` 같은 조합을 받는다. unicode-range 에는 넣지 않는다.

## 라이선스
Font Awesome Free 의 글꼴은 SIL OFL 1.1 이다. 고쳐 만든 글꼴은 「Font Awesome」 이름을 쓸 수 없어 `RwIcons` 로 바꿨고,
원 저작권 표시와 라이선스는 글꼴 파일 안(name 표)에 들어 있다.
