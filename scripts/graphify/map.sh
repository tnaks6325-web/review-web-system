#!/bin/sh
# graphify 저장소 지도 만들기/갱신 — 사람·자동 갱신 훅·세션 시작 훅이 모두 이 스크립트를 쓴다.
#   지도가 없으면 새로 만들고(코드만·AI 미사용), 있으면 바뀐 부분만 갱신한다.
#   같은 작업용 복사본에서 동시에 돌면 앞 작업이 끝날 때까지 기다린다.
#   사용: sh scripts/graphify/map.sh        직접 실행 — 자기 차례까지 기다려 끝까지 돌린다
#         sh scripts/graphify/map.sh bg     훅용 — 이미 기다리는 것이 있으면 줄을 서지 않고 끝낸다
set -e
ROOT=$(git rev-parse --show-toplevel)
cd "$ROOT"
GFY=$(command -v graphify 2>/dev/null || echo "$HOME/.local/bin/graphify")
if [ ! -x "$GFY" ]; then
  echo "[graphify] graphify 가 설치돼 있지 않습니다: uv tool install 'graphifyy[sql]'" >&2
  exit 1
fi
# 잠금은 이 복사본 전용 git 폴더에 둔다(작업 폴더를 어지럽히지 않게). 15분 넘은 잠금은 죽은 것으로 본다.
LOCK="$(cd "$(git rev-parse --git-dir)" && pwd)/graphify-map.lock"
# 뒤에서 도는 요청(bg)의 대기 자리는 1개뿐이다. 대화가 연달아 시작되면 같은 갱신이 20개 넘게 쌓였다(2026-12-28).
#   먼저 기다리던 것이 시작하면서 최신 파일을 읽으므로, 나중 요청이 빠져도 변경은 빠짐없이 반영된다.
#   기다리는 동안 1초마다 자리를 새로 찍는다 — 2분 넘게 소식이 없으면 죽은 자리로 보고 이어받는다.
WAIT="${LOCK%.lock}.wait"; queued=0
n=0
until mkdir "$LOCK" 2>/dev/null; do
  if [ -n "$(find "$LOCK" -maxdepth 0 -mmin +15 2>/dev/null)" ]; then rmdir "$LOCK" 2>/dev/null || true; continue; fi
  if [ "${1:-}" = "bg" ] && [ $queued = 0 ]; then
    if [ -n "$(find "$WAIT" -maxdepth 0 -mmin +2 2>/dev/null)" ]; then rmdir "$WAIT" 2>/dev/null || true; fi
    mkdir "$WAIT" 2>/dev/null || { echo "[graphify] 이미 기다리는 갱신이 있어 건너뜁니다"; exit 0; }
    queued=1
    trap 'rmdir "$WAIT" 2>/dev/null' EXIT
    trap 'exit 143' INT TERM
  fi
  if [ $queued = 1 ]; then touch -c "$WAIT"; fi
  n=$((n+1)); [ $n -gt 900 ] && { echo "[graphify] 다른 갱신이 끝나지 않아 건너뜁니다" >&2; exit 0; }
  sleep 1
done
trap 'rmdir "$LOCK" 2>/dev/null' EXIT INT TERM
# 파일을 읽기 전에 자리를 비운다 — 이 뒤에 생긴 변경은 다음 요청이 새로 줄을 서서 반영한다.
if [ $queued = 1 ]; then rmdir "$WAIT" 2>/dev/null || true; fi
node scripts/graphify/extract-inline.js "$ROOT"
export PYTHONHASHSEED=0
if [ -f graphify-out/graph.json ]; then
  "$GFY" update .
else
  "$GFY" extract . --code-only
  # --no-label 필수: 없으면 묶음 이름을 지으려고 claude 를 여러 번 부르고, 그 대화마다 시작 훅이 이 스크립트를 다시 부른다.
  "$GFY" cluster-only . --no-label
fi
