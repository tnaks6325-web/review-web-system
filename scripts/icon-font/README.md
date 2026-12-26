# 직원 화면 아이콘 글꼴 (RwIcons) — 결정 536

화면 코드의 그림 이모지 글자(`📦`, `⚠️` …)는 **그대로 두고**, 보이는 모양만 한 가지 단색 아이콘으로 바꾸는 작은 글꼴이다.
이모지 코드포인트 → Font Awesome Free 6.4.0 Solid 글리프(직원 화면이 이미 쓰는 아이콘 세트).

| 파일 | 하는 일 |
|---|---|
| `map.json` | 원본 표. `icons`(이모지 → 아이콘 이름) · `keepColor`(일부러 넣지 않는 이모지와 까닭) · `faCodepoints`(아이콘 이름 → Font Awesome 코드) · `version` |
| `build.py` | 표대로 글꼴을 만든다 → `frontend/fonts/rw-icons.v<판>.woff2` + `frontend/fonts/rw-icons.map.json` |

## 아이콘을 더하거나 바꿀 때
1. `map.json` 의 `icons` 에 `"이모지": "font-awesome 아이콘 이름"` 을 더하고, 그 이름이 `faCodepoints` 에 없으면 코드도 더한다
   (https://cdn.jsdelivr.net/npm/@fortawesome/fontawesome-free@6.4.0/css/all.min.css 의 `.fa-이름:before{content:"\\f…"}`).
2. **`version` 을 올린다** — 글꼴은 1년 캐시(immutable)라 같은 이름으로 바꾸면 옛 글꼴이 남는다.
3. 글꼴을 다시 만든다(`build.py` 맨 위 실행법). 옛 판 파일은 지운다.
4. `frontend/workdesk.html` 의 `preload` 한 줄과 `@font-face` 두 줄의 파일 이름을 새 판으로 바꾼다.
5. `node server/tests/workdeskIcons536.test.js` — 범위(unicode-range)에 빠진 글자가 있으면 넣을 줄을 알려 준다.

## 넣지 않는 것
- **색이 뜻인 이모지**: 🔴🟢🔵🟡(급한 건수·켜짐), 🟩🟦(은행 색), ⚪⬛. 단색으로 바꾸면 뜻이 없어진다.
- **담당자·채널 표시**: 🥟(만두) 🥭(망고) 🫒 💛.
- **표정·하트·손**: 사람이 쓰는 글에 흔하다. 화면 아이콘으로 쓰지 않는다.
- **U+FE0F(변형 선택자)·ZWJ**: 글꼴의 14번 cmap 표가 `✏️` 같은 조합을 받는다. unicode-range 에는 넣지 않는다.

## 라이선스
Font Awesome Free 의 글꼴은 SIL OFL 1.1 이다. 고쳐 만든 글꼴은 「Font Awesome」 이름을 쓸 수 없어 `RwIcons` 로 바꿨고,
원 저작권 표시와 라이선스는 글꼴 파일 안(name 표)에 들어 있다.
