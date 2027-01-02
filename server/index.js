require('dotenv').config();
const app = require('./src/app');
const { startCronJobs } = require('./src/jobs/cron');
const { logger } = require('./src/utils/logger');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const readOnlyPreview = process.env.READ_ONLY_MODE === 'true';

// ── 마이그레이션 안전장치(방어 D2·D7) ──
// D2: 종전 에러 "메시지" 부분일치(duplicate/already exists)는 23505(duplicate key = 데이터 마이그레이션 실패)까지
//     '적용됨'으로 영구 기록해 재시도를 영구 소실시킨다 → 중복 "객체" PG 에러코드로만 판정하고,
//     그 외 실패는 미기록(= 다음 부팅 재시도) + 아래 프리플라이트가 부팅 가부를 결정한다.
// D7: 오픈 러시 중 재배포 시 ALTER(ACCESS EXCLUSIVE)가 락 큐 선두에 서면 recruit_campaigns 를 읽는
//     모든 요청(list·apply·확정)이 동시 정지한다 → 세션 lock_timeout 으로 "기다리지 않고 포기 후 재시도".
const DUP_OBJECT_CODES = new Set(['42701', '42P07', '42710', '42P06', '42723']); // column/table/object/schema/function
const MIG_LOCK_TIMEOUT = process.env.MIGRATION_LOCK_TIMEOUT || '5s';
const MIG_STMT_TIMEOUT = process.env.MIGRATION_STATEMENT_TIMEOUT || '120s';
const MIG_LOCK_RETRIES = 3;

// 실행 코드가 요구하는 컬럼(없으면 사용자 대면 500). 마이그레이션이 실패해도 listen 하면
// /health 는 통과하고 해당 기능만 42703 으로 죽어 "무신호 전면장애"가 된다.
const REQUIRED_SCHEMA = [
  // 262 — 쿠팡 가격 변동(결정 549 · 없으면 가격 신고 기록·신고자 목록이 42703 으로 죽는다)
  ['campaign_price_reports', 'source'], ['campaign_price_reports', 'expected_amount'], ['campaign_price_reports', 'paid_amount'],
  ['campaign_price_alerts', 'seen_amount'], ['campaign_price_alerts', 'ae_notified_at'],
  // 264 — 광고주 입금기한(결정 570 · 없으면 입금기한 창 읽기·저장이 42703/42P01 로 죽고, 정산 화면은 기한만 빠진다)
  ['trackb_advertiser_prefs', 'due_mode'], ['trackb_advertiser_prefs', 'due_pay_first'], ['trackb_advertiser_prefs', 'due_pay_second'],
  ['trackb_settlement_due', 'confirmed_on'], ['trackb_settlement_due', 'due_date'],
  // 240 — 체험단 투입 완료 알림톡 업체 설정(결정 484 · 없으면 설정 저장·자동 점검이 42703 으로 죽는다)
  ['trackb_advertiser_prefs', 'deploy_notify_enabled'], ['trackb_advertiser_prefs', 'notify_phone'],
  ['trackb_deploy_notify_sends', 'recipient_source'],   // 244 — 작업별 받는 번호(결정 502 · 없으면 자동 점검 장부 선점이 42703 으로 죽어 아무것도 안 간다)
  // 222 — 작업보드 문자·알림톡 다시 보내기 중복 발송 방지(결정 364 · 없으면 키 경로가 종전 경로로 접혀 중복 방지만 빠진다)
  ...['client_send_id', 'client_send_fp', 'send_state', 'send_state_at'].map(c => ['manual_message_sends', c]),
  ['cs_messages', 'client_msg_id'],               // 221 — 1:1문의 다시 보내기 중복 방지(결정 361 · 없으면 키 경로가 종전 경로로 접혀 중복 방지만 빠진다)
  // 219/220 — append-only supplements and independent photo checks (all persisted columns).
  ...['id', 'order_submission_id', 'channel', 'file_id', 'byte_sha256', 'mime_type',
    'request_key', 'check_request_id', 'request_payload_hash', 'created_by',
    'created_at'].map(c => ['purchase_capture_supplements', c]),
  ...['id', 'order_submission_id', 'channel', 'evidence_hash', 'status', 'note',
    'cs_message_id', 'created_at', 'updated_at'].map(c => ['purchase_capture_check_requests', c]),
  ...['id', 'request_id', 'status', 'note', 'actor', 'cs_message_id',
    'created_at'].map(c => ['purchase_capture_check_history', c]),
  // 215 — dual purchase bundle, evidence lineage and payout identity.
  ...['purchase_bundle_version', 'purchase_bundle_application_id', 'purchase_bundle_hash',
    'purchase_condition_snapshot', 'purchase_identity_result', 'purchase_identity_review',
    'purchase_bundle_revision'].map(c => ['order_submissions', c]),
  ...['order_submission_id', 'purchase_channel', 'evidence_role', 'evidence_revision',
    'byte_sha256', 'condition_snapshot_hash', 'superseded_at'].map(c => ['review_submissions', c]),
  ...['order_submission_id', 'eligibility_fingerprint'].map(c => ['payment_batch_items', c]),
  ...['order_submission_id', 'channel', 'order_num', 'user_id', 'recipient', 'phone',
    'address', 'paid_amount', 'identity_result'].map(c => ['order_purchase_channels', c]),
  ...['id', 'application_id', 'order_submission_id', 'channel', 'role', 'revision', 'file_id',
    'byte_sha256', 'extraction_json', 'extraction_proof_hash', 'final_input_hash',
    'condition_snapshot_hash', 'status', 'superseded_at', 'created_by',
    'created_at'].map(c => ['purchase_capture_artifacts', c]),
  ['payment_batch_items', 'is_qna'],               // 212 — Q&A 입금 항목 표시(없으면 회차 담기 INSERT 실패)
  ['payment_batch_items', 'zero_price_purchase'],  // 224 — 0원 구매 · 리뷰비만 표시(결정 376 · 없으면 회차 담기 INSERT 실패)
  ...['direct_kind', 'direct_link_item_id'].map(c => ['payment_batch_items', c]),   // 234 — 직접 추가 줄(결정 455 · 없으면 결과 반영 UPDATE 가 통째로 42703)
  ['campaign_applications', 'turn_starts_at'],   // 217 — 차례 타이머(결정 356): 참여 후속 UPDATE·취소 잠금 판정·작업조회·당기기(없으면 /apply 42703)
  ['campaign_applications', 'chain_ttl_min'],    // 217
  ['campaign_applications', 'qna_slot_id'],      // 211 — Q&A 신청 ↔ 날짜별 자리(없으면 Q&A 신청·인기 참여권 집계 실패)
  ['campaign_applications', 'booking_slot_id'],  // 228 — 네이버예약리뷰 신청 ↔ 고른 날 자리(결정 409 · 없으면 구매양식 홀드 조회·참여 상세가 42703)
  ['campaign_applications', 'booking_reservation_no'],   // 228 — 예약번호(같은 공고 중복 거절 · 결정 409)
  ['campaign_applications', 'receipt_pool_id'],  // 232 — 영수증리뷰 신청 ↔ 배정된 영수증(결정 434 · 없으면 구매양식 홀드 조회·참여 상세가 42703)
  ['receipt_pool', 'review_deadline'],           // 232 — 배정된 참여의 리뷰마감일(결정 434 · 마감 안내·작업보드 「마감 지남」)
  ['receipt_pool', 'reviewed_at'],               // 232 — 리뷰 낸 영수증(결정 434 · 취소돼도 다시 배정하지 않는 근거)
  ['receipt_pool', 'problem_at'],                // 257 — 문제 영수증 표시(결정 533 · 없으면 배정이 문제 영수증을 다시 내준다 — 조회가 42703 으로 죽어 참여가 멈춘다)
  ['receipt_pool', 'problem_reason'],            // 257 — 문제 이유(인식 안 됨·이미 씀·다른 매장)
  ['receipt_pool', 'problem_by'],                // 257 — 누가 표시했나
  ['shared_sync_outbox', 'view_scope'],             // 206 — 담당자 단독 송신과 전체 공유 송신의 durable scope(없으면 공유 저장·송신 실패)
  ['campaign_participants', 'review_participation_id'],
  ['workdesk_review_resolutions', 'review_participation_id'],
  ['reviewer_participations', 'review_obligation_status'],
  ['reviewer_history_rollouts', 'coverage_epoch'],
  ['reviewer_history_control', 'coverage_epoch'],
  ['workdesk_review_resolutions', 'resolution'],
  ['review_closed_targets', 'resolution_id'],
  ['work_orders', 'bidir_reconcile_skip_at'],       // 200 — 오더·공고 맞추기 목록 SELECT·따로 두기 UPDATE(없으면 맞추기 화면·담당자 팝업 42703 · 결정 284)
  ['recruit_campaigns', 'start_date_basis'],      // 199 — 공고 생성 INSERT·수정 UPDATE·새벽 첫 참여일 맞춤(없으면 공고 발행·수정 전면 42703 · 결정 279)
  ['campaign_options', 'product_url'],             // 198 — 상품 메인 주소(공고 창 저장 INSERT·편집 프리필 SELECT · 결정 277)
  ['campaign_options', 'inflow_type'],             // 213 — 선택지 줄마다 유입방식(공고 창 저장·리뷰어 작업 안내 SELECT · 결정 333)
  ['campaign_options', 'sole_until'],              // 197 — 상품별 바로 구매 셈이 SELECT(없으면 셈 조회가 통째 실패 = 상품 정원 "모름")
  ['campaign_applications', 'purchase_qty'],      // 202 — 참여 게이트 UPDATE·단계 셈·주문 전파(결정 289 · 없으면 단계 공고 참여가 죽는다)
  ['campaign_applications', 'qty_tier_amount'],   // 202
  ['order_submissions', 'purchase_qty'],          // 202 — 홀드 확정 UPDATE 가 쓴다(없으면 주문 확정 문장이 통째로 실패)
  ['order_submissions', 'qty_tier_amount'],       // 202
  ['order_submissions', 'delivery_memo'],          // 188 — 캡처 배송메세지(주문 저장 INSERT·구매캡처 교체·작업보드 명단이 읽고 쓴다)
  ['order_submissions', 'delivery_memo_check'],    // 192 — 필수 배송메세지 확인 결과(주문 저장 INSERT·작업보드 명단 🚩)
  ['order_submissions', 'capture_flags'],          // 209 — 캡처 확인 🚩(결제금액·상품·개수 차이 · 주문 저장 INSERT·작업보드 명단)
  ['recruit_campaigns', 'required_delivery_memo'],  // 192 — 공고별 필수 배송메세지(구매양식 제출 게이트·공고 설정 창)
  ['recruit_campaigns', 'shipping_fee_type'],       // 235 — 배송비 조건(구매캡처 결제금액 규칙 · 판독이 매 호출 읽는다)
  ['recruit_campaigns', 'shipping_fee'],
  ['recruit_campaigns', 'agreed_coupon'],
  ['recruit_campaigns', 'classify_candidates'],     // 225 — 공고별 분류 후보(결정 383 · 공고 창 저장·작업보드 「분류」 칸·제출 뒤 자동 분류)
  ['recruit_campaigns', 'min_blog_grade'],          // 245 — 블로그 공고 최소 등급(결정 508 · 공고 저장 직후 별도 UPDATE·참여 관리 큐가 읽는다 — 없으면 미달 표시가 조용히 꺼진다)
  ['campaign_applications', 'purchase_date'],     // 246 — 블로그 승인 구매 날짜(결정 509 · 배정일 전 구매양식 차단이 읽는다 — 칸이 없으면 게이트가 조용히 풀리므로 부팅에서 막는다)
  ['recruit_campaigns', 'blog_fast_bonus'],       // 248 — 블로그 빠른 포스팅 추가금 구간표(결정 512 · 공고 저장·리뷰어 안내가 읽는다)
  ['campaign_applications', 'blog_fast_bonus_snapshot'], // 248 — 신청 때 박제한 구간표(없으면 신청 UPDATE 가 42703 — 참여 전면 실패 방지로 부팅에서 막는다)
  ['order_submissions', 'blog_fast_bonus_snapshot'],     // 248 — 주문으로 이관된 구간표(입금 계산이 읽는다 — 칸이 없으면 추가금이 조용히 0원이 되므로 부팅에서 막는다)
  ['campaign_applications', 'pair_application_id'],      // 261 — 함께 신청 짝(결정 548 · 참여권 계산·작업 내용 잠금·취소 연쇄가 읽는다 — 없으면 참여권 판정이 42703)
  ['order_submissions', 'blog_delivered_at'],     // 248 — 「받았어요」 서버 시각(입금 계산 · 포스팅 게이트가 읽는다)
  ['order_submissions', 'blog_posted_at'],        // 248 — 포스팅을 낸 서버 시각(입금 계산이 읽는다)
  ['order_submissions', 'blog_posted_by_staff'],  // 249 — 직원 대행 포스팅 박제(기록용 — 결정 521 로 판정에서는 빠졌다 · 칸이 없으면 대행 제출 UPDATE 가 42703 이므로 부팅에서 막는다)
  ['account_blocks', 'account_digits'],            // 254 — 계좌 차단(결정 523 · 입금 대상 계산이 읽는다 — 표가 없으면 입금관리가 통째로 안 열리므로 부팅에서 막는다)
  ['account_block_allows', 'reviewer_id'],         // 254
  ['account_block_decisions', 'target_key'],       // 254
  ['blog_notice_log', 'dedupe_key'],               // 252 — 블로거 안내 장부(결정 521 · 중복 방지 유일 키 — 표가 없으면 안내 점검이 매번 오류 · 있다고 착각하고 중복 발송하지 않도록 부팅에서 막는다)
  ['recruit_campaigns', 'blog_guide'],            // 253 — 블로그 공고 가이드 칸(결정 522 · 공고 저장 직후 별도 UPDATE·리뷰어 안내·점검이 읽는다 — 없으면 점검 기준이 조용히 사라지므로 부팅에서 막는다)
  ['blog_post_checks', 'review_state'],           // 253 — 제출된 포스팅 점검 결과·직원 확인 상태(결정 522 · 입금 보류가 읽는다 — 표가 없으면 확인 전 입금이 새므로 부팅에서 막는다)
  ['order_submissions', 'rule_flags'],              // 187 — 바로 구매 규칙 위반 표시(작업보드·공고 카드·참여 관리 읽기)
  ['reviewers', 'kakao_id'],                       // 170 — 리뷰어 가입 INSERT·내정보 저장(없으면 가입 전면 42703)
  ['reviewers', 'shopping_id'],                    // 147 — 명의별 공통 쇼핑 아이디(본인)
  ['reviewer_identities', 'shopping_id'],          // 147 — 코드 명의별 공통 쇼핑 아이디
  ['campaign_applications', 'owner_phone8'],       // 063 — apply INSERT·my-status·관제
  ['recruit_campaigns', 'multi_account_mode'],     // 063 — 공개 /list 명시 SELECT
  ['recruit_campaigns', 'shortage_prompt_off_at'], // 173 — 부족 인원 팝업 후보 조회·기간 늘리기(없으면 팝업이 조용히 빈다)
  ['recruit_campaigns', 'shortage_prompt_off_by'],  // 173
  ['recruit_campaigns', 'published_at'],           // 174 — 게시 토글·공고 수정 UPDATE(없으면 게시 전환 전면 42703)
  ['recruit_campaigns', 'quota_rules_changed_at'], // 175 — 없으면 어제 정원을 지금 설정으로 잘못 다시 계산한다(부족 인원 팝업)
  ['recruit_campaigns', 'multi_daily_limit'],      // 063 — apply 게이트·공고 저장
  ['recruit_campaigns', 'sub_hold_ttl_min'],       // 063 — 공개 /list 명시 SELECT
  ['campaign_applications', 'review_fee_snapshot'],// 082 — apply INSERT(없으면 참여 전면 42703)·리뷰어 참여내역
  ['order_submissions', 'review_fee_snapshot'],    // 082 — 홀드확정 전파·review-earnings(없으면 금액이 조용히 0원)
  ['order_submissions', 'repurchase_work_key'],    // 144 — 재참여 가드(없으면 fail-open으로 제한이 조용히 풀림)
  ['order_submissions', 'campaign_was_late'],      // 149 — 취소 뒤에도 지각 주문 작업 로그 이력 보존
  ['order_submissions', 'participant_identity_key_hash'], // 158 — 검증된 참여 명의에 묶인 주문정보 추천·제출 원장 기록
  ['campaign_applications', 'participant_card_id'], // 182 — 구매양식 명의 고르기가 이 칸을 SELECT(결정 221 · 없으면 구매양식 전면 42703). 주문 칸은 읽는 곳이 없어 제외
  ['recruit_campaigns', 'photo_wait_days'],        // 247 · 결정 511 — 포토사진 첨부기한 저장(없으면 공고 설정 저장이 조용히 안 먹힌다)
  ['recruit_campaigns', 'repurchase_days'],        // 148 — 공고별 재참여 기간 저장·apply/카드 판정
  ['trackb_advertiser_links', 'login_required'],   // 083 — 광고주 링크 로그인 게이트·업체관리 링크/계정 카드
  ['recruit_campaigns', 'reviewer_hidden'],        // 085 — 공개 /list WHERE 절(없으면 리뷰어 공고목록 전면 42703)
  ['recruit_campaigns', 'transfer_bank'],         // 086 — 공고 create/update INSERT·SET 목록(없으면 공고 발행·수정 전면 42703)
  ['recruit_campaigns', 'transfer_memo'],         // 086 — 위와 같은 문장에 들어가므로 함께 막아야 한다
  ['recruit_campaigns', 'review_type'],           // 087 — 공고 create/update INSERT·SET 목록(없으면 공고 발행·수정 전면 42703)
  ['work_orders', 'sales_id'],                    // 088 — _insertWorkOrder INSERT 목록(없으면 인트라넷 오더 접수 전면 42703)
  ['work_orders', 'thumbnail_url'],               // 163 — _insertWorkOrder INSERT 목록(같은 문장이라 없으면 접수가 통째로 죽는다)
  ['work_orders', 'guide_images'],                // 090 — _insertWorkOrder INSERT 목록(없으면 인트라넷 오더 접수 전면 42703)
  ['work_orders', 'source_review_order_id'],      // 102 — 원본 오더 식별자(중복 수신 방지)
  ['work_orders', 'delivery_type_mix'],           // 135 — _insertWorkOrder INSERT 목록(없으면 인트라넷 오더 접수 전면 42703)
  ['work_orders', 'delivery_review_fee_mix'],     // 240 — _insertWorkOrder INSERT 목록(같은 문장이라 없으면 오더 접수가 통째로 죽는다)
  ['recruit_campaigns', 'delivery_type_mix'],     // 135 — 공고 create/update INSERT·SET 목록(없으면 공고 발행·수정 전면 42703)
  ['recruit_campaigns', 'delivery_review_fee_mix'], // 152 — 혼합 배송별 리뷰비(입금 대상 산정)
  ['campaign_applications', 'delivery_review_fee_mix_snapshot'], // 153 — 신청 시점 유형별 리뷰비
  ['order_submissions', 'delivery_review_fee_mix_snapshot'], // 153 — 입금·리뷰내역 행별 스냅샷
  ['recruit_campaigns', 'one_day_open_date'],     // 258 — 공개 목록·순차진행 일정표 SELECT 가 읽는다(없으면 리뷰어 공고 목록이 통째로 42703 · 결정 531)
  ['work_orders', 'returned_at'],                 // 256 — 반려·보완요청 상태 변경 UPDATE 가 쓴다(없으면 돌려보내기가 통째로 42703 · 결정 529)
  ['work_orders', 'returned_source_revision'],    // 256
  ['work_orders', 'returned_sync_version'],       // 256
  ['work_orders', 'source_revision'],             // 102 — 원본 수정 버전
  ['work_orders', 'workboard_schema_version'],    // 135 — 작업표 열 규격(원본 생성 시점 고정)
  ['work_orders', 'work_series_id'],              // 136 — 같은 작업의 차수 계열(원본 수신·작업표 생성)
  ['work_orders', 'work_round'],                  // 136 — 차수 표기(원본 수신·작업표 생성)
  ['tab_configs', 'workboard_schema_version'],    // 137 — 탭별 V2 상태열 바인딩의 규격 고정
  ['order_submissions', 'capture_file_id_2'],     // 201 — 구매캡처 두 번째 장(업로드·미리보기·정리가 읽는다)
  ['order_submissions', 'capture2_uploaded_at'],  // 201 — 두 번째 장 연결 시각
  ['work_orders', 'intake_idempotency_key'],      // 102 — 네트워크 재시도 키
  ['work_orders', 'intranet_advertiser_id'],      // 102 — 원본 광고주 식별자
  ['work_orders', 'intranet_advertiser_name'],    // 102 — 원본 광고주명 스냅샷
  ['work_orders', 'intranet_advertiser_contact'], // 102 — 원본 광고주 연락처 스냅샷
  ['work_orders', 'intranet_advertiser_business_number'], // 102 — 원본 사업자번호 스냅샷
  ['advertisers', 'intranet_advertiser_id'],     // 103 — 인트라넷 광고주 원본 키
  ['portal_works', 'work_order_id'],             // 103 — 포털 작업의 원 작업오더 키
  ['work_orders', 'advertiser_id'],              // 103 — 접수된 리뷰웹 광고주 연결
  ['review_inspections', 'resolution'],           // 092 — 리뷰검수 목록 SELECT·확인 UPDATE(없으면 리뷰검수 탭 전면 42703)
  ['tab_configs', 'inspect_product_aliases'],     // 092 — 기대값 조회·별칭 학습(조회는 fail-soft지만 대조가 조용히 죽는다)
  ['review_inspections', 'product_resolution'],   // 148 — 상품명 축 사람 판정(건 전체 resolution 과 분리)
  ['review_inspections', 'product_resolution_note'], // 148 — 판정 근거 메모
  ['review_inspections', 'product_resolved_at'],  // 148 — 상품명 판정 시각
  ['review_inspections', 'product_resolved_by'],  // 148 — 상품명 판정자
  ['review_inspections', 'product_cluster_key'],  // 148 — 동일 OCR 군집 소급 종결
  ['tab_configs', 'inspect_product_rules'],       // 148 — 작업 한정 상품명 exact 학습 규칙
  ['tab_configs', 'review_fee'],                  // 128 — 입금관리 보류 보완의 작업 단위 리뷰비(없으면 탭 메타가 fail-soft 로 조용히 죽어 이체은행·통장표시까지 함께 미설정으로 보인다)
  ['tab_configs', 'workboard_display_name'],      // 145 — 작업조건·내부/업체 작업보드의 표시 전용 상품명
  ['tab_configs', 'sheetless'],                   // 096 — 크론 단속·장부 생성기·접수 업서트(없으면 무시트 경로 전면 42703)
  ['work_orders', 'skip_weekends'],               // 097 — _insertWorkOrder INSERT 목록(없으면 인트라넷 오더 접수 전면 42703)
  ['work_orders', 'holidays'],                    // 097 — 위와 같은 문장에 들어가므로 함께 막아야 한다
  ['work_orders', 'tab_deleted_at'],              // 134 — 작업 삭제 시 UPDATE 목록(없으면 홈 작업목록 [작업 삭제]가 전면 42703)
  ['work_orders', 'review_type_mix'],             // 107 — 인트라넷 혼합 리뷰 수량의 원장 보존·모집공고 프리필
  ['recruit_campaigns', 'skip_weekends'],         // 104 — public weekend publication guard
  ['recruit_campaigns', 'cash_receipt_required'], // 105 — 모집공고 현금영수증 직접 설정·공개 안내
  ['recruit_campaigns', 'review_type_mix'],       // 106 — 혼합 리뷰 유형별 모집 수량(발행 전 합계 검증)
  ['campaign_options', 'review_type_mix'],        // 109 — 옵션별 혼합 리뷰 수량(옵션 정원별 검증)
  // 134 — 복합 작업(옵션 있는 상품 + 없는 상품)의 선택 단위·선택지별 유입가이드.
  //   넷 다 옵션 저장 INSERT 한 문장에 들어가므로 하나라도 없으면 **공고 발행·수정의 옵션 저장이 전면 42703**.
  ['campaign_options', 'product_name'],
  ['campaign_options', 'unit_kind'],
  ['campaign_options', 'inflow_guide_html'],
  ['campaign_options', 'inflow_guide_images'],
  ['campaign_options', 'thumbnail_url'],          // 181 — 선택지별 사진(순차진행 공고의 지금 모집 상품 사진, 결정 214)
  ['campaign_options', 'paused_at'],              // 184 — 상품 품절 일시 멈춤(결정 229) — 참여 게이트·공개 목록 SELECT
  ['campaign_options', 'paused_reason'],
  ['campaign_options', 'paused_by'],
  ['recruit_campaigns', 'carry_mode'],            // 098 — 공고 create/update INSERT·SET + 공개 /list 명시 SELECT(없으면 발행·수정·목록 42703)
  ['recruit_campaigns', 'carry_strategy'],        // 139 — 이월 배치 전략(next/spread/extend)·공개 /list 상태엔진 입력
  // 130 — 보관(폐기). 공개 /list·관리자 /admin/list 의 WHERE 절에 들어가므로 컬럼이 없으면
  //   **리뷰어 공고목록·관리자 모집공고 탭이 전면 42703**(무신호 장애) — 085 와 같은 규율.
  ['recruit_campaigns', 'archived_at'],
  // 099 — 체험단 종류(리뷰/블로그) 축. 셋 다 INSERT·SET 목록에 들어가므로 하나라도 없으면
  //   ① 인트라넷 오더 접수 ② 작업오더 접수(tab_configs 업서트) ③ 공고 발행·수정이 전면 42703.
  ['work_orders', 'work_kind'],
  ['tab_configs', 'work_kind'],
  ['recruit_campaigns', 'work_kind'],
  // 101 — 블로그URL(블로그 주소). 둘 다 INSERT 목록에 들어가므로 하나라도 없으면
  //   ① 블로그 공고 참여(apply) ② 구매양식 제출(주문 원장 INSERT)이 전면 42703.
  ['campaign_applications', 'blog_url'],
  ['order_submissions', 'blog_url'],
  ['payment_batch_items', 'result_status'],       // 100 — 이체결과 반영 UPDATE SET 목록(없으면 반영이 통째로 42703)
  ['payment_batches', 'applied_at'],              // 100 — 위와 같은 트랜잭션에 들어가므로 함께 막아야 한다
  ['payment_batches', 'board_recorded_count'],    // 110 actual workboard write outcome
  ['payment_batches', 'board_queued_count'],      // 110 queued writes are not records yet
  ['payment_result_uploads', 'file_blob'],
  ['campaign_popular_prerequisites', 'priority'], // 115 인기공고 선행참여 우선순위
  // 126 — 만료 자동 취소확정 마커. 스윕 UPDATE·되살리기 판정이 이 컬럼을 읽으므로
  //   없으면 매분 스윕이 42703 으로 죽어 **만료 마킹까지 함께 멈춘다**.
  ['campaign_applications', 'dismissed_by'],
  // 127 — 블로그 승인제. reject_reason·decided_at 은 work-detail SELECT 에도 들어가므로
  //   없으면 **모든 참여형 공고의 work-detail 이 전면 42703**(리뷰어 작업가이드 전멸).
  ['campaign_applications', 'decided_at'],
  ['campaign_applications', 'decided_by'],
  ['campaign_applications', 'reject_reason'],
  // 138 — 리뷰어가 고른 **상품**(복합유형 작업). 주문 원장 INSERT 목록에 들어가므로
  //   없으면 **구매양식 제출이 전면 42703**(101 blog_url 과 같은 자리).
  ['order_submissions', 'selected_product'],
  // 139~140 — 작업보드 통폐합. 이 열이 없는데 서버가 뜨면 구매양식 제출 중 새 경로가 42703으로 실패한다.
  ['tab_configs', 'workboard_id'],
  ['work_orders', 'workboard_id'],
  ['recruit_campaigns', 'workboard_id'],
  ['order_submissions', 'workboard_id'],
  ['campaign_participants', 'workboard_id'],
  // 185 — 같은 번호 타계정 정리(결정 226). 없으면 담당자 「판단 내역」이 42703 으로 안 열리고 리뷰어 저장 경로가 정리 칸을 못 거른다.
  ['reviewer_identity_decisions', 'snapshot'],
  ['reviewer_identity_decisions', 'notice_dismissed_at'],
  // 186 — 본계정 추가 배송지. 정리(fold)가 이 표에 주소를 남기지 못하면 정리 자체가 되돌려진다 — 표 없이 서버가 뜨지 않게.
  ['reviewer_delivery_addresses', 'address_key'],
  // 236 — 저장된 배송정보(결정 475). 없으면 구매양식 저장 목록이 42703 으로 비어 보인다 — 칸 없이 서버가 뜨지 않게.
  ['reviewer_delivery_addresses', 'phone'],
  ['reviewer_delivery_addresses', 'scope_key'],
  // 237 — 명의 확인 근거 줄 숨김·승격 기록(결정 475 · Codex P2). 없으면 저장 목록·정리(fold)가 42703.
  ['reviewer_delivery_addresses', 'hidden_at'],
  ['reviewer_delivery_addresses', 'prior_scope_key'],
  ['reviewer_delivery_addresses', 'label'],          // migration 238 — 저장된 배송정보 별명(결정 480)
  // 193 — 공고 전체 품절 멈춤(결정 259). 작업조건 카드·품절 알림·멈추기가 이 칸을 명시 SELECT/UPDATE 한다(없으면 42703).
  ['recruit_campaigns', 'soldout_paused_at'],
  ['recruit_campaigns', 'soldout_paused_by'],
  ['recruit_campaigns', 'soldout_paused_reason'],
  // 196 — 양방향 동기화(결정 275 · 3단계): 원본 수정 분기·관리자 수정 분기·/intake/source/:id/shared 가 읽는다
  ['work_orders', 'bidir_state'],
  ['work_orders', 'sync_version'],
  ['work_orders', 'intranet_acked_version'],
  ['work_orders', 'purchase_channel_custom'],
  ['work_orders', 'required_delivery_memo'],
  // 235 — 배송비 조건·사전 협의 쿠폰(오더 접수 INSERT·원본 수정 UPDATE 가 쓴다 — 없으면 접수가 전면 42703, 결정 163 교훈)
  ['work_orders', 'shipping_fee_type'],
  ['work_orders', 'shipping_fee'],
  ['work_orders', 'agreed_coupon'],
];

// V2 상태 표시는 열 이름 추측을 하지 않고, 생성 시점의 위치를 이 표에 고정한다.
// 이 표 자체가 없으면 새 V2 탭에서 리뷰·입금 상태를 안전하게 처리할 수 없으므로
// 컬럼 프리플라이트와 함께 부팅을 막는다.
const REQUIRED_TABLES = [
  'order_purchase_channels',                      // 215 — two purchases under one parent
  'purchase_capture_artifacts',                   // 215 — staged/current/historical evidence
  'qna_slots',                                    // 210 — Q&A 날짜별 자리표(결정 321 · 없으면 무시트 탭 자동 정리·행 삭제가 깨진다)
  'booking_slots',                                // 227 — 네이버예약리뷰 날짜별 자리표(결정 407 · 없으면 조회 실패 = 모든 탭을 예약 탭으로 보고 자동 정리를 쉰다)
  'receipt_pool',                                 // 230 — 영수증리뷰 영수증 묶음(결정 420 · 없으면 조회 실패 = 모든 탭을 영수증 탭으로 보고 자동 정리를 쉰다)
  'receipt_review_files',                         // 230 — 비공개 영수증 사진 목록(결정 420 · 사진 통로 거절 목록 — 없으면 사진 판정 조회가 실패해 fail-open 이 된다)
  'receipt_swap_log',                             // 257 — 영수증 바꾸기 기록(결정 533 · 리뷰어 바꾸기 1번 제한의 근거 — 없으면 바꾸기가 죽는다)
  'payment_bank_rows',                            // 203 — 입금 통장 자동 대조(결정 293 · 없으면 입금관리 통장 확인이 죽는다)
  'payment_bank_sync',                            // 203 — 통장 받아 온 기록(같은 결정)
  'ops_checks',                                   // 205 — 오늘 확인할 것(결정 302)
  'campaign_qty_tiers',                           // 202 — 참여 게이트·이름 바꾸기 tx·합치기가 읽는다(결정 289 · 없으면 참여·공고 저장이 죽는다)
  'campaign_option_soldout_reports',              // 184 — 리뷰어 품절 신고(상품 이름 바꾸기 tx 가 함께 고친다 — 없으면 공고 저장이 죽는다)
  'campaign_option_alerts',                       // 184 — 관리자 전원 품절 알림
  'campaign_price_reports',                       // 194 — 리뷰어 가격 신고(상품 이름 바꾸기 tx 가 함께 고친다 — 없으면 공고 저장이 죽는다)
  'campaign_price_alerts',                        // 194 — 관리자 전원 가격 신고 알림·처리 이력
  'review_reminder_states',
  'review_reminder_deliveries',
  'reviewer_identity_match_audits',                // 147 — 캡처/수동 명의확인 비식별 감사기록
  'tab_status_column_bindings',                   // 137 — 리뷰/입금일 상태열 위치 바인딩
  'purchase_submission_sessions',                // 146 — 구매양식 제출 세션·주문ID 기반 캡처 연결
  'trackb_workdesk_advertiser_order',             // 143 — 작업보드 업체목록 개인별 배치
  'workboards',
  'workboard_consolidation_controls',
  'workboard_consolidation_backups',
  'workboard_consolidation_backup_records',
  'workboard_consolidation_link_events',
  'workboard_consolidation_targets',
  'work_order_shared_snapshots',                  // 196 — 양방향 공유 저장의 3방향 기준(없으면 연결된 오더 저장이 409/500)
  'shared_sync_outbox',                           // 196 — 리뷰웹발 공유 저장의 인트라넷 전송 대기열
  'campaign_option_price_history',                // 196 — 옵션 결제금액 이력(5단계 · 잘못구매 판정은 신청 시각 금액 — 쓰기·읽기 모두 실패해도 지금 금액으로 접힌다)
  'purchase_capture_supplements',                  // 219 — append-only uploaded evidence
  'purchase_capture_check_requests',               // 220 — independent photo check requests
  'purchase_capture_check_history',                // 220 — staff decisions, cascades with request
  'guide_image_files',                            // 216 — guide-image 허용 목록(결정 352 · 없으면 가이드·공고·C/S 사진 판정이 전부 fail-open)
  'trackb_work_notify_phones',                     // 244 — 작업별 알림톡 받는 번호(결정 502 · 없으면 작업별 번호 조회가 죽는다 → 호출부가 기본 번호로 접지 않고 보내지 않는다)
  'trackb_deploy_notify_sends',                   // 240 — 투입 완료 알림톡 발송 장부(결정 484 · 없으면 자동 점검이 장부를 못 남겨 보내지 않는다)
];

async function _runOneMigration(pool, sql) {
  const client = await pool.connect();
  let broken = false;
  try {
    // set_config = 파라미터 바인딩 가능(SET 은 불가) → 문자열 보간 주입면 제거.
    // is_local=false(세션 단위)라 파일 내부의 명시 BEGIN(025·045)에서도 유효하다.
    await client.query(`SELECT set_config('lock_timeout', $1, false)`, [MIG_LOCK_TIMEOUT]);
    await client.query(`SELECT set_config('statement_timeout', $1, false)`, [MIG_STMT_TIMEOUT]);
    await client.query(sql);
  } catch (err) {
    broken = true;                                   // 파일 내부 BEGIN 이 열린 채 실패했을 수 있음
    throw err;
  } finally {
    if (broken) {
      try { await client.query('ROLLBACK'); } catch (_) { /* 이미 정리됨 */ }
      client.release(true);                          // 오염 의심 커넥션은 풀에 되돌리지 않고 폐기
    } else {
      try { await client.query('RESET ALL'); client.release(); }
      catch (_) { client.release(true); }
    }
  }
}

/** 필수 스키마 프리플라이트 — 누락이면 부팅 거부.
 *  ★ 거부가 안전한 이유: Railway 는 새 배포가 기동 실패하면 직전 배포를 유지한다. 구버전 코드는
 *    이 컬럼들을 참조하지 않으므로 라이브는 정상 동작을 계속한다(진짜 fail-closed).
 *  ★ "확인 불가"(DB 일시장애)와 "없음"은 구분 — 조회 자체가 실패하면 부팅을 막지 않는다(크래시루프 방지). */
async function assertSchemaReady() {
  const pool = require('./src/db/pool');
  let rows;
  let tableRows;
  try {
    const tuples = REQUIRED_SCHEMA.map((_, i) => `($${i * 2 + 1},$${i * 2 + 2})`).join(',');
    ({ rows } = await pool.query(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND (table_name, column_name) IN (${tuples})`,
      REQUIRED_SCHEMA.flat()));
    ({ rows: tableRows } = await pool.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
      [REQUIRED_TABLES]
    ));
  } catch (err) {
    logger.warn(`[migrate] 스키마 프리플라이트 조회 실패(부팅 계속): ${err.message}`);
    return;
  }
  const have = new Set(rows.map(r => `${r.table_name}.${r.column_name}`));
  const haveTables = new Set(tableRows.map(r => r.table_name));
  const missing = [
    ...REQUIRED_SCHEMA.map(([t, c]) => `${t}.${c}`).filter(k => !have.has(k)),
    ...REQUIRED_TABLES.filter(t => !haveTables.has(t)).map(t => `table:${t}`),
  ];
  if (!missing.length) return;
  logger.error(`[migrate] ❌ 필수 스키마 누락 → 부팅 거부: ${missing.join(', ')}`);
  logger.error('[migrate]    조치: 마이그레이션 로그 확인 후 재배포 / 긴급 우회: ALLOW_SCHEMA_DRIFT=1');
  if (process.env.ALLOW_SCHEMA_DRIFT === '1') {
    logger.warn('[migrate] ⚠️ ALLOW_SCHEMA_DRIFT=1 — 누락을 무시하고 계속(해당 기능은 500 발생)');
    return;
  }
  process.exit(1);
}

// ── 서버 시작 전 자동 마이그레이션 (이력 추적) ──
async function runMigrations() {
  const pool = require('./src/db/pool');
  const migrationsDir = path.resolve(__dirname, 'migrations');
  if (!fs.existsSync(migrationsDir)) return;

  // 마이그레이션 이력 테이블 생성 (최초 1회)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS _migrations (
      id SERIAL PRIMARY KEY,
      filename TEXT UNIQUE NOT NULL,
      applied_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  // 이미 적용된 마이그레이션 조회
  const { rows: applied } = await pool.query('SELECT filename FROM _migrations');
  const appliedSet = new Set(applied.map(r => r.filename));

  const files = fs.readdirSync(migrationsDir)
    .filter(f => f.endsWith('.sql'))
    .sort();

  let newCount = 0;
  for (const file of files) {
    if (appliedSet.has(file)) {
      continue; // 이미 적용됨 → 건너뛰기
    }

    const filePath = path.join(migrationsDir, file);
    const sql = fs.readFileSync(filePath, 'utf8');

    let applied = false;
    for (let attempt = 1; attempt <= MIG_LOCK_RETRIES && !applied; attempt++) {
      try {
        await _runOneMigration(pool, sql);
        await pool.query('INSERT INTO _migrations (filename) VALUES ($1) ON CONFLICT DO NOTHING', [file]);
        logger.info(`[migrate] ✅ ${file} 적용 완료`);
        newCount++; applied = true;
      } catch (err) {
        if (DUP_OBJECT_CODES.has(err.code)) {
          // 이미 존재하는 "객체" — IF NOT EXISTS 누락 패턴. 적용 완료로 기록.
          await pool.query('INSERT INTO _migrations (filename) VALUES ($1) ON CONFLICT DO NOTHING', [file]);
          logger.info(`[migrate] ⏭ ${file} (이미 적용됨, code=${err.code})`);
          applied = true;
        } else if (['55P03', '57014', '40P01'].includes(err.code)) { // lock_not_available / statement_timeout / deadlock_detected
          logger.warn(`[migrate] ⏳ ${file} DB 락 충돌(${err.code}, ${attempt}/${MIG_LOCK_RETRIES}) — 미기록, 재시도`);
          await new Promise(r => setTimeout(r, 2000 * attempt));
        } else {
          // ★ 미기록 = 다음 부팅 재시도. 부팅 가부는 assertSchemaReady 가 결정한다.
          logger.error(`[migrate] ❌ ${file}: [${err.code || 'ERR'}] ${err.message}`);
          break;
        }
      }
    }
  }

  if (newCount > 0) {
    logger.info(`[migrate] 🎉 ${newCount}개 마이그레이션 새로 적용 (총 ${files.length}개)`);
  } else {
    logger.info(`[migrate] 모든 마이그레이션 적용 완료 (${files.length}개)`);
  }
}

// ── 서버 시작 ──
(async () => {
  if (!readOnlyPreview) {
    try {
      await runMigrations();
  } catch (err) {
    logger.warn(`[migrate] 마이그레이션 오류 (프리플라이트가 부팅 가부 판정): ${err.message}`);
  }
    await assertSchemaReady();   // ★ 필수 컬럼 누락이면 여기서 종료 — listen 하지 않는다(무신호 500 방지)
  } else {
    logger.info('[read-only-preview] migration and schema preflight skipped');
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    // ★ 서버 타임아웃 설정 — 이미지 업로드 등 대용량 요청 대응 (3분)
    server.timeout = 180000;           // 요청 처리 최대 180초
    server.keepAliveTimeout = 65000;   // keep-alive 65초 (ALB 기본 60초보다 길게)
    server.headersTimeout = 70000;     // 헤더 수신 타임아웃

    logger.info(`✅ 리뷰웹시스템 API 서버 시작: http://0.0.0.0:${PORT}`);
    logger.info(`   환경: ${process.env.NODE_ENV || 'development'}`);
    logger.info(`   DB: ${process.env.DATABASE_URL ? '연결됨' : '❌ DATABASE_URL 미설정'}`);
    logger.info(`   Google: ${process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL ? '설정됨' : '⚠️ 미설정'}`);

    // 스케줄러 시작 (GAS 트리거 대체)
    if (process.env.NODE_ENV === 'production' && !readOnlyPreview) {
      startCronJobs();
      logger.info('✅ 스케줄러 시작됨');
    } else {
      logger.info('⏭ 개발 환경 — 기존 CRON 스케줄러 비활성화 (수동 빌드 사용)');
    }

    // AI 판별 예시사진 미리 받기(결정 565) — 뒤에서, 실패해도 서버는 그대로
    if (process.env.NODE_ENV !== 'test') {
      require('./src/services/reviewInspect.service').warmSampleCache()
        .catch(err => logger.warn(`[reviewInspect] 예시이미지 미리 받기 실패(무시): ${err.message}`));
    }

    // (스마트 빌드 스케줄러(5분 시트 변경감지)와 제출열 핫픽스 1회성 강제 전체 재빌드(submitcol_fix_20260804_rebuilt)는
    //  2026-10-22 제거 — 결정 273. 무시트 작업의 색인은 작업표에서 바로 만든다(sheetlessLedger). 운영은 이미 SMART_BUILD_DISABLED=1.)

    // (블로그체험단 M3 바를참스킨 0804 1회 동기화 부팅 잡 — 완료 가드 확인만 반복하던 것, 2026-09-30 제거 · 결정 186 78번)
  });

  // ── Graceful Shutdown (Railway / Docker 대응) ──
  function gracefulShutdown(signal) {
    logger.info(`${signal} 수신 — 서버 종료 시작...`);
    // ★ 빌드 잠금 해제 (재배포 시 좀비 잠금 방지)
    const { releaseBuildLock } = require('./src/services/indexBuilder.service');
    releaseBuildLock()
      .then(() => logger.info('✅ 빌드 잠금 해제 완료'))
      .catch(err => logger.warn(`⚠️ 빌드 잠금 해제 실패 (무시): ${err.message}`));

    server.close(() => {
      logger.info('✅ HTTP 서버 종료 완료');
      const pool = require('./src/db/pool');
      pool.end().then(() => {
        logger.info('✅ DB 풀 종료 완료');
        process.exit(0);
      }).catch(() => {
        process.exit(0);
      });
    });
    // 10초 후 강제 종료
    setTimeout(() => {
      logger.warn('⚠️ 강제 종료 (타임아웃)');
      process.exit(1);
    }, 10000);
  }

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT',  () => gracefulShutdown('SIGINT'));
})();

// 예상치 못한 에러 로깅
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled Rejection:', reason);
});
process.on('uncaughtException', (err) => {
  logger.error('Uncaught Exception:', err);
  process.exit(1);
});
