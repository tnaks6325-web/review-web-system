# 허브 「광고주 요약 통로」 v1 — 리뷰웹 쪽 계약서

> 결정 542. 인트라넷 서버가 광고주 한 곳의 「리뷰웹 쪽 현황」을 읽어 가는 **읽기 전용 주소 1개**의 계약이다. 인트라넷 쪽은 이 문서와 맞춰 본다.
> 한 줄 요약: 인트라넷 광고주 번호 하나 → 작업오더 상자 건수 · 진행률 · 다가오는 날짜 · 광고주 화면(전용 링크 · 투입 완료 알림톡) 상태를 **건수 · 날짜 · 상태 낱말만**으로 돌려준다.
> 구현 = `server/src/routes/hubSummary.routes.js` · `server/src/services/hubSummary.service.js`. 시험 = `server/tests/hubSummary*.test.js`.
> 저장하지 않는다(열 때 그 자리에서 읽는다) · 새 표·칸·환경변수 없음 · 서버 쪽 캐시 30초.

## 이 통로가 약속하는 것 (어기면 반려 — 결정 542 「완화 금지」)
1. 읽기만(쓰기 SQL·`ensure…`·`touch…` 없음).
2. 이름·연락처·계좌·금액·접속 열쇠·자유 글(작업명 포함)을 SELECT 하지도 응답에 싣지도 않는다.
3. 번호로만 잇는다 — 이름·상호·사업자번호로 찾지 않고, 업체 칸(`advertisers.intranet_advertiser_id`)으로 링크를 잇지 않는다.
4. 판정은 기존 단일 출처 함수를 호출한다(사본 없음).
5. 모르는 것을 0 이나 「안 끝남」으로 꾸미지 않는다 — 실패한 갈래는 `null`(또는 빈 목록) + `skipped`. `works.unkeyed` 만은 연결 조회가 실패하면 그 칸 하나만 `null` + `contract_link`.
6. 열쇠는 머리말로만 받는다.

## 3. 요청

```
GET /api/hub/advertiser-summary?advertiser_id=<인트라넷 광고주 번호>
머리말  X-Intake-Key: <기존 ORDER_INTAKE_KEY>      (기존 requireIntakeKey 재사용)
```

- `advertiser_id`: 필수. 36자 · `[0-9A-Fa-f-]` · 하이픈 4개. 아니면 `400 {ok:false, code:'bad_advertiser_id'}`.
- **받는 인자는 `advertiser_id` 하나뿐이다.** 그 밖의 이름(예: `advertiser_ids` · `sales_ids` · `review_order_ids` · `detail` · `all` · `biz` · `since_days` · 목록에 없는 어떤 이름이든)이 하나라도 오면 `400 {ok:false, code:'unsupported_param'}` — 조용히 무시하지 않는다(부르는 쪽이 「먹혔다」고 오해하지 않게). 인증이 먼저다. 요청의 대소문자는 가리지 않는다(소문자로 바꿔 찾는다) · 저장된 번호가 소문자가 아니면 찾지 못한다(응답의 번호는 요청한 그대로).
- 열쇠 없음 · 틀림 → `401`(기존 응답 모양 그대로). 서버에 열쇠 설정이 비어 있음 → `503 {ok:false, code:'not_configured'}`(설정 누락과 틀린 열쇠를 가른다 — 기존 `_paybackLedgerAuth` 가 503 을 내는 것과 같은 뜻).
- 응답 머리말 `Cache-Control: no-store`.

## 4. 응답 (200)

```jsonc
{
  "ok": true, "schema": 1, "system": "review",
  "generated_at": "2026-12-28T07:10:12.000Z",   // 서버가 계산한 시각(ISO · UTC)
  "today_kst": "2026-12-28",                    // 「오늘 이후」 판정에 쓴 날짜(KST)
  "advertiser_id": "<요청한 번호 그대로>",
  "found": true,                                // 작업표를 지우지 않은 살아 있는 작업오더가 1건 이상(없으면 false)
  "works": {                                    // 작업오더 단위 건수. 못 세면 null + skipped 에 "works"
    "total": 6,                                 // = waiting_accept + returned + running + setup + finished
    "in_progress": 4,                           // = waiting_accept + running + setup   (화면의 「진행 중 N건」)
    "waiting_accept": 1, "running": 3, "setup": 0, "returned": 1, "finished": 1,
    "finish_candidate": 1,                      // running 안의 꼬리표(직원이 마감을 확인할 차례) — total 에 더하지 않는다
    "open_requests": 2,                         // 꼬리표: 연결 작업표들의 광고주 확인요청 미완료 합
    "unkeyed": 1                                // 끝나지 않은 오더 가운데 현재 계약이 없는 오더 수 — 현재 계약 = 작업표의 살아 있는 정산 연결 → 없으면 작업오더 칸(결정 539). 연결을 못 읽으면 null(skipped: contract_link)
  },
  "progress": { "total": 100, "submitted": 38, "unknown_tabs": 0 },// running 작업의 안 끝난 작업표 합(건수) · 숫자가 없는 작업표 수. 통째로 못 세면 null + skipped 에 "progress"
  "events": [                                   // 오늘(KST) 이후 날짜만 · 날짜 오름차순 · 최대 5
    { "date": "2026-12-30", "kind": "start",      "basis": "campaign", "count": 1 },
    { "date": "2027-01-02", "kind": "review_due", "count": 3 },
    { "date": "2027-01-05", "kind": "slot",       "count": 4 }
  ],
  "reports": [                                  // 최대 5 — 열쇠 · 주소 · 코드 · 번호는 없다
    { "kind": "advertiser_link", "status": "active",   "issued_at": "2026-11-02", "seen_at": "2026-12-26", "shared": false },
    { "kind": "deploy_notify",   "status": "accepted", "date": "2026-12-27", "count": 5 }
  ],
  "truncated": { "events": false, "reports": false },
  "skipped": []                                 // 조회에 실패한 갈래 이름: "works" · "contract_link" · "progress" · "start" · "review_due" · "slot" · "advertiser_link" · "advertiser_link_shared" · "deploy_notify"
}
```

- `found:false` 이면 `works:null · progress:null · events:[] · reports:[]` (오류가 아니다 — 리뷰웹에 이 광고주의 작업이 없다는 뜻). 작업표를 지운 오더만 남은 광고주도 같은 모양이다(어느 상자에도 세지 않는 오더만으로 「있다」고 하지 않는다).
- 날짜는 전부 `YYYY-MM-DD`(KST). 시각은 `generated_at` 하나뿐.
- 응답에 없는 것(뒤 판으로 미룸): 작업 줄 목록 · 작업명, 바로 열기 재료(`go`), 종료 예상일(`end_forecast`), 모집 마감(`recruit_deadline`), 계약 번호별 상자, 전체 「연결 안 됨」 수, 브랜드 링크.

## 5. 각 칸의 뜻과 출처

### 5-1. 대상 작업오더와 그 작업표

- 대상: `work_orders` 중 `deleted_at IS NULL` 이고 `intranet_advertiser_id = $1`(요청 번호를 소문자로 바꾼 한 가지 모양 · 캐시 열쇠도 같은 모양). 연결 작업표가 지워진 오더(`tab_deleted_at IS NOT NULL`)는 어느 상자에도 세지 않는다(그 칸의 뜻을 마이그레이션 · 코드에서 확인하고, 다르면 보고).
- 오더의 작업표(탭): **`trackb_work_order_links`(살아 있는 줄) ∪ `work_orders.linked_tab_sheet_id/linked_tab_name`** — `works()` 와 같은 우선순위 · 같은 중복 제거(같은 문장 `workOrderTabs.js` 를 쓴다 — 결정 539).
  ★ 운영 숫자(12-28, 건수만): 접수된 오더 287건 가운데 연결 표로 이어진 것은 **4건**, 직접 연결 칸으로 이어진 것이 **275건**이다. 연결 표만 보면 거의 전부 「작업표 없음」으로 잘못 센다(계획 담당이 실제로 한 번 틀렸다). 시험 자료에 **두 길 모두** 넣는다.
  운영에서는 오더 1건 = 작업표 1개이고(여러 작업표 0건), 한 작업표를 두 오더가 가리키는 경우도 0건이다. 그래도 코드는 여러 개를 견뎌야 한다(전부 끝나야 끝남).

### 5-2. `works` 상자 (조사 5-4 정의 그대로)

| 값 | 정의 |
|---|---|
| `waiting_accept` | `status ∈ {submitted, await_chatroom}` |
| `returned` | `status ∈ {rejected, revision}` |
| `running` | `status ∈ {reviewing, published}` · 작업표 ≥ 1 · 그중 **안 끝난 것**(🏁 `finishedTabsMap` 도 아니고 ⬛ `tab_configs.is_closed` 도 아님)이 ≥ 1 |
| `setup` | `status ∈ {reviewing, published}` 인데 작업표 0 |
| `finished` | `status = done`, 또는 작업표 ≥ 1 이고 전부 끝남 |
| `finish_candidate` | `running` 오더 가운데, 안 끝난 작업표 중 `finishCandidate(stats)` 가 참인 것이 ≥ 1 인 오더 수 |
| `open_requests` | 대상 오더(끝난 것 제외)의 작업표들에 대한 `openRequestCounts` 합 |
| `unkeyed` | `waiting_accept + running + setup + returned` 가운데 **현재 계약이 없는** 오더 수 — 현재 계약 = 그 오더의 작업표 가운데 하나라도 살아 있는 정산 연결(`trackb_settlement_links` · `deleted_at IS NULL` · `sales_id` 가 비지 않음)이 있거나, 없으면 작업오더 칸(`work_orders.sales_id`)이 찬 것(결정 539 · 작업 피드 `works` 와 같은 순서 — 칸만 보는 쪽으로 되돌리지 않는다). 연결을 못 읽으면 칸으로 대신하지 않고 `null` + `skipped` 에 `"contract_link"`(나머지 `works` 숫자는 그대로 · 캐시 안 함 · 경고 한 줄). 읽는 것은 연결의 시트·탭 이름과 `sales_id` 가 비었는지뿐(값 · 계약번호 · 견적 · 연결자는 고르지 않는다) |

- 상자는 겹치지 않는다. `total` 과 `in_progress` 의 합 불변식을 시험으로 고정한다.
- `progress` = `running` 오더의 **안 끝난** 작업표에 대해 `tabStatsMap` 의 총건수 · 제출 수를 더한 값. `tabStatsMap` 결과를 통째로 싣지 않는다(전 작업표 무스코프 맵이다) — 필요한 탭만 골라 숫자 둘만.
  - **`unknown_tabs`(보강 2 · 12-28 16:50)**: `tabStatsMap` 은 작업표 설정 줄(`tab_configs`)이 있는 작업표만 담는다. 설정 줄이 없어 숫자가 없는 안 끝난 작업표는 0 / 0 으로 더하지 않고 **그 수를 `unknown_tabs` 에 적는다**(실패가 아니다 — `skipped` 에 넣지 않고 캐시도 한다). `finish_candidate` 는 숫자를 아는 작업표로만 센다. `tabStatsMap` 자체가 실패(`ok:false` · 던짐)일 때만 `progress: null` + `skipped` 에 `"progress"` + `finish_candidate: null`.
  - ★ 운영 숫자(12-28 16:46): 진행 중 오더 50건 가운데 2건(진행 중인 광고주 22곳 가운데 2곳)이 이런 작업표를 갖고 있다. 이 칸이 없으면 그 2곳은 작업표 하나 때문에 진행 숫자 전체가 늘 「모름」이 된다.
- 단계 1(인트라넷에 와 있는 리뷰 작업 사본)과 규칙이 다른 한 곳: 사본은 「작업표가 정확히 하나이고 그게 마감」일 때만 끝남으로 본다. 이 통로는 「전부 끝나야 끝남」. 결정 문서에 적는다.

### 5-3. `reports` — 왜 업체 칸으로 잇지 않는가

- `advertiser_link`: **이 광고주의 작업오더 → 그 작업표 → 그 작업표를 가진 업체**(`advertiser_campaigns`, 살아 있는 줄, `tab_gid` 가 비면 시트 전체 — 기존 `ownedTabsForAdvertiser` 와 **같은 소유 규칙**, T4b 로 고정) → 그 업체의 `trackb_advertiser_links`.
  읽는 칸은 `active` · `created_at` · `last_used_at` 뿐. **`token` 은 SELECT 하지 않는다.** 업체가 여럿이면 줄도 여럿(최대 5, `seen_at` 최신 먼저).
  - `status`: `active` → `"active"`, 아니면 `"inactive"`. `issued_at` = `created_at` 의 KST 날짜. `seen_at` = `last_used_at` 의 KST 날짜(없으면 `null`).
  - **`shared`(보강 1 · 12-28 16:30)**: 그 업체가 가진 작업표(같은 소유 규칙)에 **요청한 번호가 아닌 다른 인트라넷 광고주 번호**의 살아 있는 작업오더(연결 표 ∪ 직접 연결 칸)가 하나라도 이어져 있으면 `true`, 없으면 `false`, 판정 조회가 실패하면 `null`(+ `skipped` 에 `"advertiser_link_shared"`). 전용 링크는 **업체 단위**라서, `true` 일 때 `seen_at` 은 「이 광고주가 열어 본 날」이 아니라 「여럿이 함께 쓰는 계정이 열어 본 날」이다 — 받는 쪽(인트라넷)이 그렇게 적는다. 다른 광고주의 번호 · 수는 응답에 싣지 않는다(참 · 거짓만).
  - ★ 운영 숫자(12-28 16:50 · 통로와 같은 소유 규칙 · 시트 탭 목록 `raw_sheet_tabs` 기준 · 탭 지정이 시트 전체보다 먼저): 작업오더가 있는 광고주 번호 **44곳 전부**가 이 길로 소유 업체에 닿는다(작업표 180개 · 업체 32곳 · 광고주 번호당 업체는 정확히 1곳). **한 업체에 광고주 번호 13개가 함께 걸려 있다.** 그래서 (1) 업체 칸(`advertisers.intranet_advertiser_id`)으로 잇지 않는다 — 업체 칸은 번호 하나만 담을 수 있어 나머지가 빠지고, 「이름으로 맞추지 않는다」는 현황판 규칙에도 걸린다. (2) 위 `shared` 를 싣는다 — 안 실으면 여러 광고주에 같은 「열어 본 날」이 그 광고주의 것처럼 보인다.
- `deploy_notify`: `trackb_deploy_notify_sends` 중 `kind = 'auto'` · `state = 'accepted'` 이고 **대상 오더의 작업표**(`sheet_id` + `tab_name`)에 해당하는 줄. `date` = 가장 최근 `day`, `count` = 최근 30일(KST) 안의 건수. 최근 90일 안에 없으면 줄을 만들지 않는다. `phone_masked` · `work_title` · `message_id` 는 SELECT 하지 않는다.

### 5-4. `events` — 오늘(KST) 이후 날짜만

| `kind` | 날짜 | 대상 | 비고 |
|---|---|---|---|
| `start` | 오더에 짝지어진 **살아 있는 공고**의 `recruit_campaigns.start_date`(있으면 `basis:"campaign"`), 없으면 `work_orders.start_date`(`basis:"order_hope"`) | `waiting_accept` · `running` · `setup` 오더 | 짝짓기는 기존 규칙(`liveCampaignForWorkOrders` 계열, 결정 246)을 호출한다. 희망일을 실제 시작일처럼 보이지 않게 `basis` 를 반드시 싣는다(결정 279) |
| `review_due` | `receipt_pool.review_deadline`(오더는 `work_order_id` 로 바로 이어진다) · `booking_slots.review_deadline` | 끝나지 않은 오더 | **아직 리뷰가 올라오지 않은 줄만 — 판단은 알림(`reviewReminder`)과 리뷰어 「써야 하는 작업」이 쓰는 **리뷰 의무 판정**(`canRemind`)을 불러서 쓴다 — 알림 목록 전체와 같지는 않다(9절)**: 그 자리의 색인 줄(`review_index` · 같은 시트·탭 · 줄 번호 = 자리 번호)이 `is_submitted = FALSE AND reviewObligation.unfulfilledSql`(= `canRemind`)이고 `review_closed_targets`(미작성 종결)에 없을 것. 마감일은 알림이 읽는 것과 같은 칸(같은 시트·탭·줄 번호 · 취소 아님 · `review_deadline`). `reviewed_at` · 신청 상태를 따로 조합하지 않는다. **색인에 줄이 잡힌 뒤부터 센다** — 색인 줄이 없는 자리는 세지 않는다. ★ 운영 대조(12-28 17:20 · 건수만): 영수증 줄 88건에서 옛 조합과 이 판정이 고른 줄이 같다(5건 · 마감일이 오늘 이후는 2건 · 갈리는 줄 0). |
| `slot` | `qna_slots.slot_date` · `booking_slots.slot_date` 중 `status = 'open'` | 끝나지 않은 오더 | 지금 운영에는 오늘 이후 줄이 0건이다. 표 ↔ 오더를 잇는 칸을 마이그레이션에서 확인한다 |

- 같은 `(date, kind, basis)` 는 한 줄로 합치고 `count` 에 건수(`start` 는 오더 수, 나머지는 줄 수). 정렬은 날짜 오름차순 → `start` · `slot` · `review_due` 순. 6개째부터 자르고 `truncated.events = true`.
- 날짜가 없으면 줄을 만들지 않는다. 「오늘」은 저장소의 KST 날짜 함수 하나(`kstTodayStr` 계열)로만 정한다 — UTC 로 자르지 않는다.

## 6. 부하 · 캐시
- 요청 한 번 = 작은 SELECT 여러 개 + `tabStatsMap`(이미 30초 캐시가 있다) + 작업표마다 `openRequestCounts` 한 번씩(**차례로** — 동시에 묻지 않는다). 구글·바깥 호출 0.
- 갈래가 실패하면 서버 로그에 `[hubSummary] 갈래 실패 <갈래>: …` 한 줄(응답은 그대로).
- 프로세스 안 캐시 30초, 키 = 광고주 번호(소문자) · 상한 500개(넘으면 오래된 것부터 버림) · 일부 갈래가 실패한 응답은 캐시하지 않는다.

## 7. 구현이 정한 것 (명세가 열어 둔 곳)
- 「오늘 이후」는 오늘을 **포함**한다. 오늘 = `kstTodayStr`(KST) 하나.
- `start`: 짝지어진 살아 있는 공고가 있으면 그 공고의 시작일(`basis:"campaign"`) — 공고가 있는데 시작일이 비어 있으면 줄이 없다. 공고가 없을 때만 오더 희망일(`basis:"order_hope"`).
- `review_due`: 취소 아님 · 마감일 ≥ 오늘 · 줄 번호 있음 · 색인 줄이 기존 판정(`is_submitted = FALSE AND unfulfilledSql`)을 통과 · 미작성 종결 아님. 영수증 줄 + 예약 자리를 날짜별로 센다(위 5-4).
- `slot`: `status='open'` 이고 `slot_date` ≥ 오늘 인 Q&A 자리 + 예약 자리.
- `finish_candidate` · `progress` 는 작업표 숫자를 모르면 둘 다 `null`(`skipped` 에 `"progress"`).
- `reports` 가 5줄을 넘으면 알림톡 줄을 남기고 링크 줄부터 자른다(`truncated.reports = true`).
- 응답의 `advertiser_id` 는 요청한 그대로. 찾을 때는 요청을 소문자로 바꿔 한 가지 모양으로만 찾는다(저장된 번호가 소문자가 아니면 찾지 못한다).
- 받지 않는 인자는 목록에 없는 이름까지 전부 400 `unsupported_param`(인증이 먼저) — 계획 담당 확인(12-28).
- `review_due` · `slot` 은 돌려보냄 오더도 포함한다. 열린 자리(`slot`)는 신청이 쥐고 있어도 센다. (`review_due` 는 보강 3 에서 신청 상태 조건을 삭제했다.)
- `shared` 판정은 소유 규칙을 정방향(업체 → 작업표)으로 써서 한 번의 조회로 한다 — 번호가 빈 오더 · 지워진 오더는 세지 않고, 다른 광고주의 번호 · 개수는 읽지도 싣지도 않는다.
- 접속 기록에 광고주 번호가 주소 그대로 남는다 — 개인정보 · 열쇠가 아니라 그대로 둔다(기존 피드도 같은 방식).

## 8. 부르는 쪽이 지킬 것
- **광고주 한 곳을 열 때 그 광고주 하나만** 부른다. 목록 화면에서 여러 광고주를 한꺼번에(반복 호출) 부르지 않는다.
- 이 통로는 인트라넷이 쓰는 **주문 접수 호출과 같은 요청 제한 통(주소당 분당 120번)** 을 쓴다 — 많이 부르면 접수 쪽 몫을 갉아먹는다.
- 같은 번호는 **30초 동안 같은 답**이 나온다(서버 캐시). 그 안에 다시 불러도 새 값을 기대하지 않는다. 일부 갈래가 실패한 응답은 캐시되지 않는다.

## 9. 알려진 한계
- **이름이 바뀐 작업표**: 오더에는 옛 이름 · 시트 목록에는 새 이름이면 소유 업체를 못 찾아 `advertiser_link` 줄이 없다(`skipped` 도 아니다). 운영: 작업표 180개 전부 시트 목록에 이름이 있다.
- **색인에 아직 줄이 없는 자리**는 `review_due` 에 안 센다.
- **알림 목록과 세는 범위가 다르다(통로가 더 많이 셀 수 있다)**: 통로의 `review_due` 는 「리뷰 의무가 남았나」(`canRemind` = `is_submitted = FALSE AND unfulfilledSql`)와 미작성 종결만 본다. 알림의 후보 조회(`reviewReminder.service.js`)는 여기에 ① 주문이 이어진 줄만 ② 사진 분배를 기다리는 줄 제외(결정 511) ③ 줄 삭제 표식 제외를 더 본다. 그래서 손으로 넣은 줄(주문 없음) · 사진을 기다리는 줄은 통로만 센다. 「리뷰가 아직 안 올라온 줄」이라는 뜻에는 통로 쪽이 맞다(알림의 세 조건은 「독촉을 보낼까」의 조건). ★ 운영(12-28 18:22 · 건수만): 통로가 세는 영수증 줄 5건 가운데 주문이 이어지지 않은 줄 0건 · 줄 삭제 표식이 있는 줄 0건. 예약 자리 표(`booking_slots`)는 운영에 0줄이라 예약 갈래는 운영 자료로 견준 적이 없다(문법만 확인).
- **저장된 번호가 소문자가 아니면** 찾지 못한다(운영 187건 전부 소문자 · 36자).
- **번호가 없는 작업표**(작업표 설정 줄이 없는 작업표)는 `progress` 합에 더하지 않고 `unknown_tabs` 로만 드러난다.
