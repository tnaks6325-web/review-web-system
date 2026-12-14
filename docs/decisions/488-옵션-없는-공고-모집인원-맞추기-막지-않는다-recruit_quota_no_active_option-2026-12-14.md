# ★★ 상품 구분이 없는(옵션 행 0건) 공고도 모집 인원 맞추기를 막지 않는다 — 옵션 배분 단계만 건너뛰고, 「옵션이 있어야 하는데 활성 0」은 계속 막는다 · 거절 문구는 실제 원인으로 (사용자 확정 2026-12-14 · 스키마 변경 0)

## 무슨 일이었나
- 오더(작업오더)의 총 모집 인원을 공고로 맞추는 `syncWorkOrderRecruitTotalInTx`/`assertWorkOrderQuota` 는 공고의 옵션 행을 활성 옵션들에게 나눠 주는 `allocateOptionQuotas` 를 거친다. 활성 옵션이 0개인데 목표 총원이 0보다 크면 `recruit_quota_no_active_option` 으로 거절한다(50b17bb3 · 2026-08-18 — 의도 = 「옵션이 있는데 나눌 곳이 없다」).
- 그런데 **상품 모드가 none 인 오더**(리뷰·영수증·예약·Q&A)는 공고를 발행해도 옵션 행이 **0건**이다(워크데스크 발행 창이 빈 옵션 열쇠를 버린다 · 결정 042·259 가 「옵션 없는 공고」를 정상으로 규정). 그래서 이런 공고는 정상인데도 거절됐다.
  - 영수증 붙이기·빼기(결정 444·459 실행부 · `order.routes` apply)는 이 거절을 `receipt_table_mismatch`(「작업표 줄 수가 영수증 장수와 안 맞는다」)로 뭉개 **엉뚱한 원인**을 보여 줬다.
  - 예외는 동시진행 전용(`optionlessDual`, 2026-11-06)으로 **실제 맞추기 쪽에만** 있었고, 미리 검사(`assertWorkOrderQuota`)에는 없었다 — 판정이 두 곳에서 갈라져 있었다.
- 운영 읽기 전용 집계(2026-12-14): 옵션 행 0건 연결 공고 중 진행 7·초안 29(+동시진행 1)가 「모든 상품이 명시적 none」. 연결 상태로 보면 진행 5 on·2 diverged, 초안 14 on·16 off. 공유 저장(bidir on) 길은 allocate 를 부르지 않아 안 막히고, 종전 길(off·diverged — 원본 수정 `recruit_count` 동봉·관리자 오더 수정의 총원 변경)이 막혔다. 영수증 오더는 운영에 0건. 최근 기록(error_logs 245건)에서 이 코드 흔적 0건(railway 로그는 현재 컨테이너분만 있어 30일 확인 불가).
- #1926 E2E 가 이걸 못 본 이유: 공고를 `options` 가 든 create API 로 직접 만들어 옵션 행이 생겼다(실제 발행 창 경로는 0건).

## 규칙 (고친 것)
- ★★★ **판정은 한 함수(`linkedRecruitQuota.campaignIsOptionlessInTx`)** — 미리 검사와 실제 맞추기가 같이 쓴다(사본 금지). 풀리는 조건 = **공고 옵션 행 0건 AND (동시진행 OR 연결 오더 상품이 모두 `product_mode==='none'` 이고 옵션 배열이 비었다)**. 순수 부분 = `productsAllOptionless`.
- ★★★ **풀리지 않는 것(완화 금지)** — 옵션 행이 하나라도 있으면(전부 마감이어도) 종전대로 `recruit_quota_no_active_option` · 상품 JSON 이 비었음/깨짐/모드 키 없음/`opt`/none 인데 옵션이 들어 있음/상품이 섞임 · 상품 JSON 을 읽지 못함(42703 포함) = 모두 **막힌 채(fail-closed)**. 「모드 none 이 아닌데 활성 옵션 0」을 풀지 않는다.
- 건너뛰는 것은 **옵션 배분(옵션별 정원 UPDATE)뿐**이다. 총원 하한(`recruit_quota_below_used`)·회차(`campaign_rounds`)·작업표 줄 맞추기와 영수증/예약/Q&A 의 접수 뒤 잠금(`recruit_quota_*_locked`)·`recruit_total` 갱신은 종전 그대로.
- `allocateOptionQuotas` 자체(순수 함수)는 안 바꿨다 — 일반 공고(옵션이 있는)의 배분·거절은 불변. 두 호출 지점의 문자열(`allocateOptionQuotas(await _sequentialPastAsClosed(`)도 유지(결정 228 가드).
- 거절 문구 = 「모집 중인 상품이 없어 인원을 나눌 수 없어요 — 공고의 상품 구성을 확인해 주세요.」(`NO_ACTIVE_OPTION_MESSAGE`). 영수증 붙이기·빼기 길은 이 거절을 `receipt_table_mismatch` 로 뭉개지 않고 새 코드 `receipt_no_active_product`(접두 `receipt_` 유지 — 인트라넷은 접두로 읽고 `error` 문구를 그대로 보여 준다 · 코드값 의존 없음) + 문구 `RECEIPT_EDIT_MESSAGES.no_active_product` 로 돌려준다. 그 밖 `recruit_quota_*` 는 종전대로 `receipt_table_mismatch`.

## 배포 스큐
- 서버만 바뀐다(프론트·인트라넷 무수정). 구 프론트·인트라넷 + 새 서버: 이전에 막히던 저장이 통과하고, 여전히 막히는 경우의 문구만 달라진다(코드는 `receipt_` 접두). 새 서버 + 구 서버 혼재 구간: 이전 서버는 종전대로 거절.

## 회귀가드
- `tests/optionlessRecruitQuota.test.js`(PGlite · 실제 SQL): 모드 none 옵션 0건 통과(미리 검사·실제·InTx) · 동시진행 미리 검사 통과 · **풀리면 안 되는 7종**(opt·none+옵션 모순·모드 없음·JSON 없음·깨짐·섞임·빈 배열)과 **전부 마감**·**상품 JSON 칸 없는 스키마** 거절 유지 · 하한 유지 · 옵션 있는 공고 배분 불변 · 배선(판정 호출 2곳 · 옛 사본 0 · 문구).
- `tests/dualChannelHoldsQuota.test.js:228`(상품 JSON 없는 일반 공고 = 종전 거절)은 의미 불변으로 그대로 통과한다.
