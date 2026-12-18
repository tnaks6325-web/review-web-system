# ★★ 옛 방식(참여형 아님) 공고 **만들기**와 참여형 → 옛 방식 **되돌리기**를 서버에서 막기 — `POST /api/campaign/admin/create` 는 `participation_mode` 가 명시적 `true` 가 아니면 쓰기 전에 400 `legacy_create_removed` · `PUT /api/campaign/admin/:id` 는 참여형 공고에 `true` 가 아닌 값이 오면 쓰기 전에 400 `legacy_demote_blocked` (사용자 확정 2026-12-18 · 스키마 변경 0 · 화면 변경 0)

## 무슨 일이었나 (결정 470 이 남긴 열린 질문)
- 결정 470 이 옛 방식(`participation_mode` 가 false·NULL) 공고의 신청 입구를 410 으로 걷은 뒤, **옛 방식 공고는 아무도 신청할 수 없는 막다른 길**이 됐다(카드는 꺼진 「담당자에게 문의해 주세요」).
- 그런데 서버 생성 입구는 `participation_mode` 를 안 보내면 `false` 로 저장했고(`participation_mode === true` 가 아니면 false), 수정 입구는 `participation_mode = COALESCE($20, participation_mode)` 라 `false` 를 보내면 **참여형 공고를 옛 방식으로 강등**했다. 직원 화면은 둘 다 안 한다 — 관리자 API 를 직접 부르거나 옛 화면 코드가 잘못 보내면 막다른 공고가 생긴다. 사용자 확정 2026-12-18: 서버에서 막는다(운영 읽기 전용 확인: `recruit_campaigns` 229행 중 옛 방식 0 → 막아도 영향받는 데이터 없음).

## 결정 · 한 일
- **서버만** (`server/src/routes/campaign.routes.js`) — 스키마·마이그레이션·화면 변경 0.
  - **만들기** `POST /admin/create`: 제목 빈칸(400)·종류 준비 안 됨(409)·현금영수증(409) 관문 **뒤**, 시작일 검사·DB 읽기·`BEGIN`·`INSERT` **앞**에서 `participation_mode !== true` 이면 거절 — 400 `{ ok:false, code:'legacy_create_removed', error:'이제 참여형 공고만 만들 수 있어요. 참여형으로 다시 만들어 주세요.' }`.
    - **거절**을 택했다(참여형으로 조용히 바꿔 만들지 않는다). 이유: 쓰는 곳 전수에서 이 필드를 빠뜨리고 만드는 정당한 호출처가 **없었다**(아래). 조용히 true 로 만들면 보낸 쪽이 모르고, 저장은 `=== true` 만 참여형으로 쳤으므로 `"true"`(글자)·`1` 같은 값도 지금까지는 옛 방식으로 저장됐다 → 판정을 저장과 똑같이 `=== true` 하나로 둔다.
  - **되돌리기** `PUT /admin/:id`: `participation_mode` 가 **보내졌고**(undefined·null 아님) **true 가 아니면**, 그 공고의 지금 값을 읽어(SELECT) **지금 참여형(`true`)일 때만** 쓰기 전에 400 `{ ok:false, code:'legacy_demote_blocked', error:'참여형 공고는 옛 방식으로 되돌릴 수 없어요. 이 공고는 참여형으로 그대로 두세요.' }`. 
    - `undefined`·`null` = 지금 값 유지(그대로 통과) — 화면의 보존 저장(`preserveLegacyCampaign`: 옛 방식 공고를 고칠 때 필드를 안 보냄)·B1 가드(참여형 UI 없는 화면은 미전송)가 계속 산다.
    - 이미 옛 방식인 공고·없는 공고(종전 404)는 걸지 않는다(바뀌는 것이 없다). 옛 방식 → 참여형(`true`)으로 올리는 길(화면 「참여형으로 전환」)은 열어 둔다.
  - 워크데스크 `POST /api/trackb/campaigns/create`·`PUT /api/trackb/campaigns/:id` 는 같은 처리기를 이름으로 부른다(`_handler(_campRoutes,'adminCreate'|'adminUpdate')`) → 문 하나가 둘 다 덮는다.

## 소비처 전수 (grep + 실행)
- `recruit_campaigns` 에 `participation_mode` 를 **쓰는** SQL 은 서버에 둘뿐 — `campaign.routes.js` 의 `INSERT INTO recruit_campaigns`(1곳)와 `UPDATE … participation_mode = COALESCE($20, …)`(1곳). 다른 서비스의 `UPDATE recruit_campaigns SET` 은 이 칸을 대입하지 않는다(회귀가드 C1 이 찾는다). 발행 복사·작업오더 발행·인트라넷 접수는 전부 위 create 처리기를 거친다(별도 INSERT 0).
- 화면: 신규 공고는 항상 `participation_mode:true`(`recruit-modal.js` 숨은 체크박스 `checked` · `index-recruit.js` 새 공고 열 때 `_partEl.checked = true` · 저장 시 `if (!preserveLegacyCampaign) payload.participation_mode = isPart`). **새 공고에 `false` 를 보내는 길은 없다** — 옛 방식 공고 수정은 필드 미전송, 편집 로드 실패는 미전송, `rfLegacyConvert` 는 true.
- `server/scripts/lib/dual-channel-draft-store.cjs` 의 `INSERT INTO recruit_campaigns` 는 **메모리 PGlite 로컬 미리보기 전용**(`dual-channel-local-preview.cjs` — 운영 DB·라우트·pool 미사용)이라 이 결정 밖. 운영 서버 경로가 아니다.
- 이 처리기들을 호출하는 기존 테스트 24개 파일(`admin/create` 를 읽거나 부르는 곳)은 변경 전·후 하나씩 실행했다 — 변경 전 24/24 통과, 변경 뒤 `workOrderSingleCampaign` 1개만 실패: 시험용 공고(`base`)가 `participation_mode` 를 빠뜨려 새 문에 걸림 → `participation_mode: true` 를 넣음(시험 주제 = 오더 하나에 공고 하나 · 의미 불변) → 47 통과. 나머지 23 + `legacyApplyRemoved` 통과. CI 전체(1032파일)에서 하나 더: `dualChannelCampaignAtomic` 은 처리기를 이름(`handlers.adminCreate`)으로 불러 grep 에 안 걸렸다 — 시험용 본문이 발행 프리필(`_woCampaignPrefill`, 화면 폼 키 `participation`)을 그대로 보내 `participation_mode` 가 없었다 → `participation_mode:true` 추가(주제 = 두 채널 공고 원자 저장 · 의미 불변) 6/6. 실제 화면은 공고 창이 `participation_mode` 로 바꿔 보낸다.

## 회귀가드
- 신규 `server/tests/legacyCreateRemoved.test.js`(26건): 실제 라우터 처리기 + 가짜 DB(읽기만 대답 · 쓰기·연결 기록). 만들기(안 보냄·false·null·`"true"`·1 → 400 + 쓰기 0 / true → INSERT 까지 / 제목 빈칸은 종전 문구) · 되돌리기(false·`"false"`·0·빈 글자·`"true"` 글자 → 400 + 쓰기 0 / 안 보냄·null·true 통과 · 옛 방식 공고 수정·true 로 올리기 열림 · 없는 공고 404 그대로) · 소스(쓰기 SQL 두 곳뿐 · 문이 `BEGIN`·INSERT·UPDATE 앞 · 화면이 신규에 true).
  - **수정 전(origin/main) 26건 중 12건 실패**(만들기 5·되돌리기 5·문 위치 2) → 수정 뒤 26/26.

## 배포 스큐
- 새 서버 + 옛(캐시) 프론트: 옛 화면도 신규를 항상 true 로 보낸다 → 불변. 옛 프론트가 옛 방식 공고를 고칠 땐 필드를 안 보낸다 → 불변.
- 새 프론트 + 옛 서버: 서버가 문을 몰라도 화면은 true 만 보낸다 → 불변.
- 운영 옛 방식 공고 0건 → 어느 쪽도 실제 사람이 겪지 않는다.

## 완화 금지
- ★★ **옛 방식(참여형 아님) 공고를 서버에서 새로 만들 수 있게 되돌리지 않는다** — `POST /admin/create` 의 `participation_mode !== true` 거절(`legacy_create_removed`)을 지우거나 「안 보내면 false 로 저장」으로 돌리지 않는다. 결정 470 이후 옛 방식 공고는 신청을 받을 수 없는 막다른 길이다. (「참여형으로 조용히 바꿔 만들기」로 넓히는 것도 사용자에게 먼저 묻는다.)
- ★★ **참여형 공고를 `PUT /admin/:id` 로 옛 방식으로 되돌리지 못하게 한 문(`legacy_demote_blocked`)을 지우지 않는다** — 문 판정은 저장 SQL 과 같은 `=== true`(true 가 아닌 값 = 옛 방식으로 저장)이고, `undefined`·`null`(=유지)은 통과시켜야 옛 방식 공고의 보존 저장·B1 가드가 산다.

## 하지 않은 것 / 확인 못 한 것
- 화면 변경 0(신규는 이미 항상 참여형). `participation_mode` 칸·`recruit_campaigns` 의 옛 방식 판정(`COALESCE(participation_mode,FALSE)`·`!row.participation_mode` 갈래 등)·옛 방식 공고의 목록·수정 길은 지우지 않았다(기존 옛 방식 행 0건이지만 후속 정리 거리).
- 운영 API·DB 는 부르지 않았다(읽기 전용 229행 중 옛 방식 0 확인은 사용자 쪽 선행 점검).
