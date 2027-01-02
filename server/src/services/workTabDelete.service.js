/**
 * workTabDelete.service.js — 작업(탭) 통째 삭제 (admin/master 전용, 2026-08-19 사용자 확정)
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 왜 있나
 *   접수 재시도·오발행으로 **같은 이름의 작업이 두 줄** 생기고 그중 한 줄은 아무도 쓰지 않는
 *   고아로 남았다(화면 실측: `[TEST]…` 3종 · 「웰스앤헬스 …500건」 0/500). 종전 수단은
 *   ㉮ [🏁 마감](목록에는 남고 보관함으로) ㉯ 무시트 잔재 정리(`sheetlessOrphanCleanup` — **빈
 *   가상 탭만**·연결이 하나라도 있으면 제외)뿐이라, "연결은 있는데 실체가 없는 고아"를 치울
 *   창구가 없었다.
 *
 * ★★ 이 기능은 **되돌릴 수 없다**(사용자 확정: DB 행까지 실제 삭제). 그래서 방어를 셋 둔다.
 *   ① **미리보기 필수** — 무엇이 몇 건 지워지는지 먼저 보여주고 사람이 확인해야 실행된다
 *      (`confirm !== true` 면 서버가 거부 — 낡은 화면이 실행만 부르는 경로 차단).
 *   ② **돈 기록은 기본 거부, 두 번째 확인으로만 통과**(사용자 확정 2026-08-19 — 종전의 절대 거부에서
 *      완화) — 입금 회차 항목·입금 원장·수기 입금 표기·미확인 이체 검토가 한 줄이라도 있으면
 *      기본 요청(`forcePayment` 없음)은 **쓰기 0건으로 거부**한다. 화면이 무엇이 걸렸는지 말하고
 *      **별도 체크 + 별도 버튼**을 누른 요청만 그 기록까지 함께 지운다.
 *      ★ 왜 한 단계를 남겼나: 지우면 그 리뷰어 줄이 **미입금으로 보여 다음 회차에 다시 담기고
 *      이중 송금**이 날 수 있다(129 "표에서만 빼기"가 존재하는 이유). 막지는 않되, 실수로
 *      눌리지는 않게 한다.
 *   ③ **표 분류는 전수 고정** — (sheet_id, tab_name) 을 가진 표는 전부 아래 두 목록 중
 *      하나에 있어야 한다(회귀가드가 마이그레이션을 읽어 대조). 새 표가 생겼는데 분류가 없으면
 *      테스트가 빨개진다 = "지워야 하는데 남는" 잔재도, "지우면 안 되는데 지워지는" 사고도 막는다.
 *
 * ★ 구글시트는 **읽지도 쓰지도 않는다**(사용자 확정 — 시트 탭 삭제는 이 기능의 일이 아니다).
 *   시트 기반 탭을 지워도 시트 파일은 그대로 남는다. 등록(`tab_configs`)이 사라지므로
 *   등록 게이트(`TAB_REGISTRATION_MODE=order`)에 따라 인덱스가 다시 만들어지지 않아
 *   목록에도 돌아오지 않는다.
 *
 * ★ 곁다리 정리 4종(전부 같은 트랜잭션):
 *   · 연결 작업오더는 **링크만 비운다**(삭제 아님) → 같은 오더를 **다시 접수**할 수 있다.
 *   · 연결 모집공고는 **함께 삭제**한다(사용자 확정 2026-08-19) — 작업이 사라졌는데 그 작업을
 *     가리키는 공고만 남으면 갈 곳 없는 공고가 목록에 남는다. 참여 신청·옵션·리뷰비 구간·차수·
 *     날짜별 계획·리뷰어 게이트는 FK CASCADE 로 함께 사라진다.
 *   · 업체 소유(`advertiser_campaigns`)는 **이 탭만 지정한 행**만 정리(시트 전체 소유는 남긴다).
 *   · 시트 등록행(`campaigns`)은 그 시트를 쓰는 탭이 하나도 남지 않았을 때만 정리.
 * ═══════════════════════════════════════════════════════════════════════
 */
'use strict';

const { logger } = require('../utils/logger');

/* ── (sheet_id, tab_name) 로 이 작업에 매달린 표 — 삭제 대상 ────────────────────
   ★ 순서가 계약이다: 자식(참조하는 쪽) → 부모, 등록행(`tab_configs`)이 마지막.
     `trackb_custom_column_values` 는 `trackb_custom_columns` 에 FK CASCADE 라 따라 지워진다. */
const DELETE_TABLES = [
  'participant_edits',
  'qna_slots',                    // Q&A 날짜별 자리표(210) — 작업표 줄과 함께 사라진다(줄 번호를 가리킨다)
  'booking_slots',                // 네이버예약리뷰 날짜별 자리표(227 · 결정 407) — 같은 이유
  'photo_items',                  // 247 — 작업에 올라온 사진 줄(파일 번호는 photo_review_files 에 남아 계속 거절된다)
  'photo_bundles',                // 247 — 사진 묶음
  'photo_batches',                // 247 — AI 묶기 기록
  'photo_order_options',          // 265 · 결정 573 — 옵션 이름 바꾸기 뒤 「그 주문이 산 옵션」 대응표(작업을 지우면 함께)
  'photo_tab_versions',           // 255 · 결정 525 — 묶음 버전 번호(탭 단위 · 작업을 지우면 함께)
  'photo_use_checks',              // 250 · 결정 516 — 받은 사진 사용 확인 기록(배정 하나에 한 줄 · 작업을 지우면 함께)
  'photo_row_states',             // 247 — 줄이 리뷰 차례가 되어 기다리기 시작한 기록
  'receipt_swap_log',             // 257 · 결정 533 — 영수증 바꾸기 기록(작업을 지우면 함께 — 같은 이름의 새 작업이 옛 「한 번 바꿈」 기록을 물려받지 않게)
  'receipt_pool',                 // 영수증리뷰 영수증 묶음(230 · 결정 420) — 같은 이유(비공개 사진 목록 receipt_review_files 는 남긴다 — 공개 통로 거절을 지키려고)
  'campaign_participants',
  // 247 · 결정 511 — 포토사진 분배 배정(작업표 줄을 가리킨다 · 작업을 지우면 함께. 비공개 사진 목록 photo_review_files 는 남긴다 — 공개 통로 거절을 지키려고).
  //   ★ 묶음·작업표 줄보다 **뒤**(결정 573 잠금 순서 — 범위 고르기·확정은 묶음 → 배정, 리뷰 제출 완료는 줄 → 배정). FK 는 없다.
  'photo_assignments',
  'workdesk_participant_deletions',
  'review_submissions',
  'review_inspections',
  'blog_post_checks',              // 253 · 결정 522 — 블로그 포스팅 점검 결과·직원 확인 상태(작업 줄에 매달린 기록 — 작업을 지우면 함께)
  'blog_post_check_log',           // 253 — 위 점검·수정 요청·확인 완료 기록
  'review_link_checks',            // 241 · 결정 492 — 리뷰 링크 자동 확인 기록(작업 줄에 매달린 기록 — 작업을 지우면 함께)
  'review_edit_requests',
  'review_report_links',
  'review_reminder_states',       // 발송이력은 FK CASCADE로 함께 삭제(160)
  'review_index',
  'review_index_archive',
  'index_master',
  'index_master_archive',
  'raw_sheet_rows',
  'raw_sheet_tabs',
  'order_submissions',
  'participation_links',
  'sheet_row_claims',
  'slot_locks',
  'reverse_sync_proposals',
  'parity_snapshots',
  'reviewer_event_logs',
  'tab_column_mappings',
  'tab_status_column_bindings',
  'unrecognized_tabs',
  'short_links',
  'trackb_thread_seen',
  'trackb_tab_threads',
  'trackb_tab_memos',
  'trackb_tab_closeouts',
  'trackb_tab_finished',
  'trackb_tab_daily_done',
  'trackb_settlement_links',
  'trackb_work_order_links',
  'trackb_brand_tab_map',
  'trackb_tab_brand_managers',   // 136 — 작업별 브랜드 담당자(사용자 확정 2026-08-24: 작업을 지우면 함께 지운다)
  'trackb_cell_colors',
  'trackb_custom_columns',
  'trackb_share_links',
  'trackb_advertiser_work_links',   // 229 — 업체 작업 단축 주소(결정 419: 작업을 지우면 그 작업으로 가는 주소도 지운다)
  'trackb_work_notify_phones',      // 244 — 작업별 투입 완료 알림톡 받는 번호(결정 502: 작업을 지우면 그 설정도 지운다 · 같은 이름이 되살아나도 옛 번호로 안 간다)
  'tab_configs',
];

/* ── 결정 254: 자동 정리(인트라넷 오더 삭제) 때 "사람이 손댄 작업"으로 보는 표 ─────────
   하나라도 그 작업 행이 있으면 자동으로 지우지 않는다(표시만). 모두 DELETE_TABLES 안에 있어야 한다(가드).
   ★ 구조용(계획 빈 줄·열 구성·장부·시트 미러·등록행·이벤트 로그·공유 주소)은 여기 넣지 않는다 — 접수만 해도 생긴다.
   ★ 정산 계약 연결(trackb_settlement_links)은 접수 때 자동으로 생기므로(linked_by '자동(작업오더)') 표째 넣지 않고,
     사람이 직접 연결한 행만 따로 본다(_untouchedReasons · 운영 실측 2026-10-15: 빈 작업 2건 모두 자동 연결만 있었다). */
const UNTOUCHED_BLOCK_TABLES = [
  'participant_edits', 'workdesk_participant_deletions',
  'review_submissions', 'review_inspections', 'review_edit_requests', 'review_report_links',
  'order_submissions', 'participation_links', 'reverse_sync_proposals',
  'trackb_tab_threads', 'trackb_tab_memos', 'trackb_tab_closeouts', 'trackb_tab_finished',
  'trackb_brand_tab_map', 'trackb_tab_brand_managers',
  'photo_items',   // 결정 525 — 사진을 올린 탭은 「손댄 작업」(AE 가 올린 뒤 오더를 지워도 사진 목록이 조용히 지워지지 않게 · 결정 254 표)
  'trackb_cell_colors', 'trackb_custom_columns',
];

/**
 * 결정 254 — 이 작업이 "접수만 되고 아무도 손대지 않은 빈 작업"인가. 걸리는 이유 목록(빈 배열 = 자동으로 지워도 된다).
 * ★ 판정은 fail-closed — 모르면(조회 실패) 이유로 친다(호출부 트랜잭션이 실패를 그대로 받는다).
 */
const SETTLEMENT_AUTO_BY = '자동(작업오더)';   // order.routes 접수 자동 연결과 같은 표기

/* 채워진 줄 = 공용 판정(rowNumbering.filledSql — 주문이 붙었거나 이름·수취인·연락처 중 하나라도 값) + 제출·입금 표시.
   ★ 배정만 되고 아직 주문 전인 줄(이름·연락처만 있는 줄)도 채워진 줄이다(Codex PR #1646 — 좁은 사본 금지). */
function _filledRowSql(alias) {
  const { filledSql } = require('../utils/rowNumbering');
  return `(${filledSql(alias)} OR ${alias}.is_submitted OR ${alias}.is_paid)`;
}

/* ★★ 결정 254 공고 범위 — 단일 출처(완화 금지 · RW-A0 2026-11-20).
   「그 작업보드(시트·탭)의 **모든** 공고(보관·마감·임시저장 포함) + 같은 시트에서 탭 이름이 빈(빈 글자·NULL) 공고」.
   자동 정리 판정(_untouchedReasons) · 판정 숫자(campaignUseCounts) · 실제 공고 삭제(deleteTask) · 삭제 미리보기 ·
   양채널/보충 캡처 삭제 범위 · 종류 변경 「다른 곳에 묶인 공고」(order.routes, 결정 332)가 **이 조각 하나**를 쓴다.
   ★ 좁히면(보관 공고 제외 · 빈 탭 이름 제외 · 「이 공고 하나만」) 다른 보관 공고에 신청이 있는데도 작업과 공고를 지운다(되돌릴 수 없음).
   ★ 넓히면(시트 단위) 판정은 다른 탭 공고 때문에 막고, 삭제는 남의 탭 공고까지 지운다.
   ★ 범위를 바꿔야 하면 이 함수만 고치고 `orderDeleteTabCleanupPg.test.js`(PGlite 실행 + 변이 자가검사)를 함께 고친다.
   @param alias  공고 표 별칭('' = 별칭 없음) · @param sheet/tab  자리표시자(기본 $1/$2) — 코드 상수만 받는다(형식 검사). */
function CAMPAIGN_TAB_SCOPE(alias = '', sheet = '$1', tab = '$2') {
  if (!/^(?:[A-Za-z_][A-Za-z0-9_]*)?$/.test(String(alias)) || !/^\$\d+$/.test(String(sheet)) || !/^\$\d+$/.test(String(tab))) {
    throw new Error('CAMPAIGN_TAB_SCOPE: 별칭·자리표시자 형식 오류');
  }
  const p = alias ? `${alias}.` : '';
  return `${p}linked_sheet_id=${sheet} AND COALESCE(NULLIF(${p}linked_tab_name,''), ${tab})=${tab}`;
}

/**
 * 결정 254 범위의 「누가 이 작업을 썼나」 숫자 — 판정(_untouchedReasons)의 campaign_used·filled_rows 와 **같은 범위·같은 조건**.
 * ★ 신청은 상태 무관(취소·만료 포함) · 공고 경유 주문(order_submissions.sheet_id='campaign:<공고>') · 채운 줄은 지운 줄 흔적 포함(254 와 같은 쪽 = 더 엄격).
 * ★ 판정을 대신하지 않는다 — 254 판정은 _untouchedReasons 가 그대로 한다. 이 숫자는 「신청 0」 같은 다른 판정·안내가 254 와 한 벌을 쓰게 하려는 것(사본 금지).
 * ★ 조회 실패는 호출부로 던진다(fail-closed — 「0」으로 꾸미지 않는다).
 * @param q  (text, params) => Promise<{rows}>
 * @returns {Promise<{applications:number, campaignOrders:number, filledRows:number}>}
 */
async function campaignUseCounts(q, sheetId, tabName) {
  const { rows } = await q(
    `SELECT (SELECT COUNT(*) FROM campaign_applications a JOIN recruit_campaigns rc ON rc.id = a.campaign_id
              WHERE ${CAMPAIGN_TAB_SCOPE('rc')})::int AS applications,
            (SELECT COUNT(*) FROM order_submissions o JOIN recruit_campaigns rc ON o.sheet_id = 'campaign:' || rc.id
              WHERE ${CAMPAIGN_TAB_SCOPE('rc')})::int AS campaign_orders,
            (SELECT COUNT(*) FROM campaign_participants cp WHERE cp.sheet_id=$1 AND cp.tab_name=$2 AND ${_filledRowSql('cp')})::int AS filled_rows`,
    [sheetId, tabName]);
  const r = (rows && rows[0]) || {};
  return { applications: Number(r.applications) || 0, campaignOrders: Number(r.campaign_orders) || 0, filledRows: Number(r.filled_rows) || 0 };
}

/**
 * @param {object} [opts]  체험단 종류 변경(결정 332)만 쓰는 예외 — 기본값이면 종전 판정 그대로.
 * @param {string} [opts.selfOrderId]        이 오더 자신의 연결은 「살아 있는 오더」로 치지 않는다(종류를 바꾸려는 그 오더다)
 * @param {boolean} [opts.allowDraftCampaign] 게시한 적 없는 임시저장 공고(status='draft' · published_at 없음)는 「살아 있는 공고」로 치지 않는다
 */
async function _untouchedReasons(q, sheetId, tabName, opts = {}) {
  const selfOrderId = String((opts && opts.selfOrderId) || '');
  const allowDraft = !!(opts && opts.allowDraftCampaign);
  const reasons = [];
  const { rows: tc } = await q(`SELECT COALESCE(sheetless, FALSE) AS sl FROM tab_configs WHERE sheet_id=$1 AND tab_name=$2`, [sheetId, tabName]);
  if (!tc.length) reasons.push('not_registered');
  else if (tc[0].sl !== true) reasons.push('sheet_based');
  for (const t of UNTOUCHED_BLOCK_TABLES) {
    const { rows } = await q(`SELECT EXISTS (SELECT 1 FROM ${t} WHERE sheet_id=$1 AND tab_name=$2) AS x`, [sheetId, tabName]);
    if (rows[0] && rows[0].x) reasons.push(t);
  }
  const { rows: sl } = await q(
    `SELECT EXISTS (SELECT 1 FROM trackb_settlement_links WHERE sheet_id=$1 AND tab_name=$2
                     AND COALESCE(linked_by,'') <> $3) AS x`, [sheetId, tabName, SETTLEMENT_AUTO_BY]);
  if (sl[0] && sl[0].x) reasons.push('trackb_settlement_links');
  const { rows: filled } = await q(
    `SELECT EXISTS (SELECT 1 FROM campaign_participants cp WHERE cp.sheet_id=$1 AND cp.tab_name=$2
                     AND ${_filledRowSql('cp')}) AS x`, [sheetId, tabName]);
  if (filled[0] && filled[0].x) reasons.push('filled_rows');
  // 연결 공고 — 보관 안 된 공고가 있거나, 참여 신청·공고 주문이 하나라도 있으면 지우지 않는다(deleteTask 의 공고 삭제와 같은 범위 = CAMPAIGN_TAB_SCOPE 하나)
  // 탭 이름이 비어 있는 연결 공고는 어느 작업 것인지 모른다 — 자동으로 지우지 않는다(Codex PR #1646 · 모르면 손대지 않는다)
  const { rows: amb } = await q(
    `SELECT EXISTS (SELECT 1 FROM recruit_campaigns WHERE linked_sheet_id=$1 AND COALESCE(linked_tab_name,'') = '') AS x`, [sheetId]);
  if (amb[0] && amb[0].x) reasons.push('ambiguous_campaign');
  const { rows: rc } = await q(
    /* ★ 종류 변경(결정 332 · Codex PR #1758): 「게시한 적 있나」로 본다 — 게시했다가 보관한 공고도 막는다(보관 여부 무관).
         그 밖의 정리는 종전대로 「보관 안 된 공고」. */
    `SELECT COUNT(*) FILTER (WHERE CASE WHEN $3::boolean
                                        THEN NOT (COALESCE(rc.status, '') = 'draft' AND rc.published_at IS NULL)
                                        ELSE rc.archived_at IS NULL END) AS live,
            COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM campaign_applications a WHERE a.campaign_id = rc.id)
                              OR EXISTS (SELECT 1 FROM order_submissions o WHERE o.sheet_id = 'campaign:' || rc.id)) AS used
       FROM recruit_campaigns rc
      WHERE ${CAMPAIGN_TAB_SCOPE('rc')}`, [sheetId, tabName, allowDraft]);
  if (rc[0] && Number(rc[0].live) > 0) reasons.push('live_campaign');
  if (rc[0] && Number(rc[0].used) > 0) reasons.push('campaign_used');
  // 이 작업을 가리키는 살아 있는 작업오더가 있으면(다른 오더가 이어 쓰는 중) 지우지 않는다
  const { rows: wo } = await q(
    `SELECT EXISTS (SELECT 1 FROM work_orders w WHERE w.deleted_at IS NULL AND w.linked_tab_sheet_id=$1 AND w.linked_tab_name=$2
                     AND w.id <> $3)
         OR EXISTS (SELECT 1 FROM trackb_work_order_links l JOIN work_orders w ON w.id = l.work_order_id AND w.deleted_at IS NULL
                     WHERE l.sheet_id=$1 AND l.tab_name=$2 AND l.deleted_at IS NULL AND w.id <> $3) AS x`, [sheetId, tabName, selfOrderId]);
  if (wo[0] && wo[0].x) reasons.push('live_work_order');
  return reasons;
}

/* ── 돈 기록 — 기본은 거부, `forcePayment` 두 번째 확인일 때만 함께 삭제 ────────
   ★ 삭제 순서가 계약이다: `payment_account_mismatch_reconciliations.batch_item_id` 가
     `payment_batch_items` 를 **ON DELETE RESTRICT** 로 잡고 있어(119), 그 대조 이력을 먼저
     지우지 않으면 회차 항목 삭제가 FK 로 튕긴다.
   ★ 회차(`payment_batches`) 자체는 지우지 않는다 — 한 회차가 여러 작업에 걸쳐 있다. */
const MONEY_TABLES = [
  { table: 'payment_batch_items', label: '대량이체 항목' },
  { table: 'payment_records', label: '입금 원장' },
  { table: 'manual_payment_marks', label: '수기 입금 표기' },
  { table: 'unconfirmed_transfer_reviews', label: '미확인 이체 검토' },
];

/* ── 일부러 **남기는** 표 — 작업이 지워져도 살아남아야 한다 (2026-08-24) ──────────
   ★ 왜 세 번째 분류가 필요한가: 표 분류 전수 가드(`workTabDelete.test`)는
     (sheet_id, tab_name) 을 가진 표를 전부 "지운다/돈이라 막는다" 둘 중 하나로 요구한다.
     묘비(134)는 **그 둘 다 아니다** — 작업이 사라진 뒤에도 남아야 뜻이 있는 표라서,
     삭제 목록에 넣으면 기능 자체가 죽고 돈 표로 두면 거짓말이 된다.
   ★ 여기 넣는 것은 "분류를 깜빡한 표"가 아니라 **남기기로 결정한 표**다.
     새 표를 여기 넣으려면 "작업이 사라진 뒤에도 이 줄이 왜 필요한가"를 한 줄로 적는다.
   ★ 이 목록의 표는 삭제 경로가 **건드리지 않는다**(DELETE 문을 만들지 않는다). */
const KEEP_TABLES = [
  { table: 'reviewer_participations',
    why: '검색 원장과 작업이 삭제돼도 확정 소유권과 참여별 종결 상태를 보존하는 이력 원장이다' },
  { table: 'workdesk_review_resolutions',
    why: '참여행과 작업 삭제 뒤에도 미작성 종결·주문 취소의 처리자와 사유를 확인할 감사 기록으로 보존한다' },
  { table: 'orphan_capture_tombstones',
    why: '작업이 사라진 뒤 Drive 에 남은 캡처를 찾을 유일한 좌표 — 같이 지우면 영영 못 찾는다' },
  { table: 'workboard_consolidation_link_events',
    why: '통폐합 롤백이 이번 백업에서 만든 연결만 되돌리도록 증명하는 변경 저널이라 작업 삭제 뒤에도 보존한다' },
  { table: 'workboard_consolidation_targets',
    why: '승인된 기존 작업의 통폐합 상태와 새 workboard 연결을 보존하는 전환 원장이라 레거시 탭 삭제와 함께 지우지 않는다' },
  { table: 'review_photo_relinks',
    why: '리뷰 사진을 다른 줄로 다시 이은 감사 이력(옮기기 전 줄·대표 이미지) — 작업을 지워도 누가 언제 무엇을 옮겼는지는 남긴다' },
  { table: 'manual_message_sends',
    why: '담당자가 리뷰어에게 보낸 문자·알림톡 기록 — 작업을 지워도 누가 언제 무엇을 보냈는지는 남아야 한다(요금·분쟁 확인)' },
  { table: 'trackb_deploy_notify_sends',
    why: '업체에 보낸 투입 완료 알림톡 발송 장부 — 작업을 지워도 보낸 사실·요금 기록은 남고, 같은 작업·날짜 이름이 되살아나도 다시 보내지 않는다(결정 484)' },
  { table: 'payment_refund_requests',
    why: '두 번 나간 돈을 돌려받을 기록 — 작업을 지워도 받을 돈은 남고 리뷰어가 받은 안내 링크도 계속 열려야 한다(결정 550)' },
];

let _pool = null;
/* ══════════════════════════════════════════════════════════════════════════
   구글 드라이브 폴더 (사용자 확정 2026-08-21)
   ──────────────────────────────────────────────────────────────────────────
   작업을 지울 때 그 작업의 캡처 폴더도 함께 치운다. 대상은 `tab_configs` 가 들고 있는 두 폴더 —
   리뷰(`folder_url`)·구매캡처(`capture_folder_url`). 현금영수증 등 하위 폴더와 그 안의 이미지는
   부모 폴더에 들어 있으므로 부모를 치우면 함께 간다.

   ★★ **휴지통으로 보낸다 — 영구삭제 API 는 쓰지 않는다**(레포 규율: 30일 복구창).
     화면도 "휴지통으로 이동"이라고 정확히 말한다 — 사라진 줄 알았는데 복구 가능한 편이 그 반대보다 낫다.
   ★★ **다른 탭이 같은 폴더를 가리키면 지우지 않는다**(fail-closed). 폴더는 탭별로 만들어지지만
     이름 매칭으로 붙는 경로(`ensureReviewFolderPath`)가 있어 공유가 실제로 가능하다 —
     남의 작업 캡처를 지우는 사고가 "폴더가 남는" 것보다 훨씬 크다.
   ★ Drive 는 **DB 삭제가 커밋된 뒤**에 건드린다: 게이트(확인·입금 기록)를 다 통과한 뒤에만
     외부 저장을 손대고, 실패해도 사유와 폴더 링크를 응답에 실어 사람이 손으로 치울 수 있게 한다.
   ★ 기본은 **끔** — `deleteDrive === true` 일 때만 동작한다(입금 기록 삭제와 같은 별도 확인 규율).
   ══════════════════════════════════════════════════════════════════════════ */
const DRIVE_FOLDER_KINDS = [
  { kind: 'review', column: 'folder_url', label: '리뷰 캡처 폴더' },
  { kind: 'capture', column: 'capture_folder_url', label: '구매캡처 폴더' },
];

function _drive() { return require('./drive.service'); }

/**
 * 그 탭이 가리키는 드라이브 폴더 목록(좌표만 — Drive 무접촉).
 * `sharedWith` 가 비어 있지 않으면 다른 탭도 같은 폴더를 쓴다는 뜻이라 **지우지 않는다**.
 */
async function _tabDriveFolders(q, sheetId, tabName) {
  const { rows } = await q(
    `SELECT folder_url AS review, capture_folder_url AS capture
       FROM tab_configs WHERE sheet_id=$1 AND tab_name=$2`, [sheetId, tabName]);
  if (!rows.length) return [];
  const { extractFolderIdFromUrl } = _drive();
  const out = [];
  for (const k of DRIVE_FOLDER_KINDS) {
    const url = String(rows[0][k.kind === 'review' ? 'review' : 'capture'] || '').trim();
    if (!url) continue;
    const folderId = extractFolderIdFromUrl(url) || (/^[a-zA-Z0-9_-]{10,}$/.test(url) ? url : null);
    if (!folderId) { out.push({ ...k, url, folderId: null, unreadable: true, sharedWith: [] }); continue; }
    // 같은 폴더를 가리키는 **다른** 탭이 있는가(시트가 달라도 위험은 같다).
    const { rows: sh } = await q(
      `SELECT sheet_id AS "sheetId", tab_name AS "tabName" FROM tab_configs
        WHERE NOT (sheet_id=$1 AND tab_name=$2)
          AND (COALESCE(folder_url,'') LIKE $3 OR COALESCE(capture_folder_url,'') LIKE $3)
        LIMIT 5`, [sheetId, tabName, `%${folderId}%`]);
    out.push({ ...k, url, folderId, sharedWith: sh || [] });
  }
  return out;
}

/** 미리보기용 — 폴더 이름·파일 수를 붙인다(사람이 "무엇이 사라지는지" 보고 누르게). fail-soft. */
async function _describeDriveFolders(folders) {
  const d = _drive();
  for (const f of folders) {
    if (!f.folderId) continue;
    try {
      const meta = await d.getFolderMeta(f.folderId);
      if (meta) f.name = meta.name || '';
    } catch (e) { f.metaError = e && e.message; }
    try {
      const ins = await d.inspectFolder(f.folderId);
      if (ins) { f.files = ins.fileCount; f.subfolders = (ins.subfolders || []).length; }
    } catch (e) { f.countError = e && e.message; }
  }
  return folders;
}

/**
 * 실행 — 폴더를 **휴지통으로** 보낸다. 공유 폴더·좌표 불명은 건너뛰고 사유를 남긴다.
 * ★ 절대 throw 하지 않는다 — DB 삭제는 이미 커밋됐고, 여기서 예외가 오르면 호출부가
 *   "삭제 실패"로 보고해 사람이 같은 삭제를 다시 시도한다(이미 지워진 작업에).
 */
async function _trashDriveFolders(folders, by) {
  const out = [];
  for (const f of folders) {
    const base = { kind: f.kind, label: f.label, url: f.url, folderId: f.folderId, name: f.name || '' };
    if (!f.folderId) { out.push({ ...base, ok: false, skipped: 'unreadable_url' }); continue; }
    if (f.sharedWith && f.sharedWith.length) {
      out.push({ ...base, ok: false, skipped: 'shared', sharedWith: f.sharedWith });
      continue;
    }
    try {
      const r = await _drive().trashFiles([{ id: f.folderId, name: f.name || f.label }]);
      const ok = !!(r && r.success);
      out.push({ ...base, ok, error: ok ? null : ((r && r.errors && r.errors[0] && r.errors[0].error) || '휴지통 이동 실패') });
      if (ok) logger.warn(`[workTabDelete] 드라이브 폴더 휴지통 이동(${by}): ${f.label} "${f.name || ''}" (${f.folderId})`);
    } catch (e) {
      out.push({ ...base, ok: false, error: (e && e.message) || String(e) });
    }
  }
  return out;
}

function _db() { return _pool || (_pool = require('../db/pool')); }
function __setPoolForTest(p) { _pool = p; }

// 215 children have no sheet/tab columns. Resolve scope before deleting any parent.
async function _dualDeleteScope(client, sheetId, tabName) {
  const { rows } = await client.query(`SELECT to_regclass('public.order_purchase_channels') AS channels,
    to_regclass('public.purchase_capture_artifacts') AS artifacts`);
  const state = rows[0];
  if (!state || (!state.channels && !state.artifacts)) return null;
  if (!state.channels || !state.artifacts) throw new Error('Incomplete dual purchase schema');
  const { rows: scope } = await client.query(`
    WITH campaigns AS (
      SELECT id FROM recruit_campaigns WHERE ${CAMPAIGN_TAB_SCOPE()}
    ), applications AS (
      SELECT id FROM campaign_applications WHERE campaign_id IN (SELECT id FROM campaigns)
    ), orders AS (
      SELECT id FROM order_submissions WHERE (sheet_id=$1 AND tab_name=$2)
        OR sheet_id IN (SELECT 'campaign:' || id FROM campaigns)
        OR purchase_bundle_application_id IN (SELECT id FROM applications)
    )
    SELECT ARRAY(SELECT id FROM applications) AS applications,
      ARRAY(SELECT id FROM orders) AS orders,
      EXISTS (SELECT 1 FROM order_submissions o WHERE o.id IN (SELECT id FROM orders)
        AND NOT ((o.sheet_id=$1 AND o.tab_name=$2) OR o.sheet_id IN (SELECT 'campaign:' || id FROM campaigns)))
      OR EXISTS (SELECT 1 FROM purchase_capture_artifacts a
        WHERE (a.application_id IN (SELECT id FROM applications) AND a.order_submission_id IS NOT NULL AND a.order_submission_id NOT IN (SELECT id FROM orders))
           OR (a.order_submission_id IN (SELECT id FROM orders) AND a.application_id NOT IN (SELECT id FROM applications))) AS conflicting`, [sheetId, tabName]);
  if (!scope[0] || !Array.isArray(scope[0].applications) || !Array.isArray(scope[0].orders)) throw new Error('Unknown dual purchase delete scope');
  if (scope[0].conflicting !== false) throw new Error('Conflicting dual purchase delete scope');
  return scope[0];
}

function _args(sheetId, tabName) {
  if (!sheetId || !tabName) {
    const e = new Error('sheetId, tabName 이 필요합니다.');
    e.code = 'bad_args';
    throw e;
  }
}

/** 돈 기록 집계 — 미리보기·실행이 **같은 함수**를 쓴다(사본을 두면 한쪽만 느슨해진다). */
async function _moneyRows(q, sheetId, tabName) {
  const out = [];
  for (const m of MONEY_TABLES) {
    const { rows } = await q(
      `SELECT COUNT(*)::int AS n FROM ${m.table} WHERE sheet_id=$1 AND tab_name=$2`,
      [sheetId, tabName]);
    const n = (rows && rows[0] && rows[0].n) || 0;
    if (n > 0) out.push({ table: m.table, label: m.label, count: n });
  }
  return out;
}

/**
 * 미리보기 — **쓰기 0건**. 무엇이 몇 건 지워지는지, 무엇 때문에 못 지우는지 그대로 말한다.
 */
async function previewTaskDelete({ sheetId, tabName, pool } = {}) {
  _args(sheetId, tabName);
  const db = pool || _db();
  const q = (text, params) => db.query(text, params);

  const tabRow = await q(
    `SELECT tc.sheet_id AS "sheetId", tc.tab_name AS "tabName", tc.tab_gid AS "tabGid",
            COALESCE(NULLIF(tc.display_name,''), NULLIF(tc.campaign_name,''), tc.tab_name) AS "displayName",
            COALESCE(tc.sheetless, FALSE) AS "sheetless"
       FROM tab_configs tc WHERE tc.sheet_id=$1 AND tc.tab_name=$2`, [sheetId, tabName]);

  const tables = [];
  let totalRows = 0;
  for (const t of DELETE_TABLES) {
    const { rows } = await q(`SELECT COUNT(*)::int AS n FROM ${t} WHERE sheet_id=$1 AND tab_name=$2`, [sheetId, tabName]);
    const n = (rows && rows[0] && rows[0].n) || 0;
    if (n > 0) { tables.push({ table: t, count: n }); totalRows += n; }
  }

  // 사람이 읽는 요약 — "몇 명이 참여했고 주문이 몇 건인가"가 판단의 근거다.
  const { rows: sum } = await q(
    `SELECT (SELECT COUNT(*) FROM campaign_participants
              WHERE sheet_id=$1 AND tab_name=$2 AND deleted_at IS NULL)::int AS "boardRows",
            (SELECT COUNT(*) FROM campaign_participants
              WHERE sheet_id=$1 AND tab_name=$2 AND deleted_at IS NULL AND phone8 IS NOT NULL)::int AS participants,
            (SELECT COUNT(*) FROM order_submissions
              WHERE sheet_id=$1 AND tab_name=$2 AND deleted_at IS NULL)::int AS orders,
            (SELECT COUNT(*) FROM review_submissions
              WHERE sheet_id=$1 AND tab_name=$2)::int AS "reviewFiles",
            (SELECT COUNT(*) FROM review_index
              WHERE sheet_id=$1 AND tab_name=$2)::int AS roster`,
    [sheetId, tabName]);

  const money = await _moneyRows(q, sheetId, tabName);

  const { rows: camps } = await q(
    `SELECT id, title, status, archived_at AS "archivedAt"
       FROM recruit_campaigns
      WHERE ${CAMPAIGN_TAB_SCOPE()}
      ORDER BY created_at DESC LIMIT 20`, [sheetId, tabName]);
  const { rows: wos } = await q(
    `SELECT id, title, status
       FROM work_orders
      WHERE linked_tab_sheet_id=$1 AND linked_tab_name=$2 AND deleted_at IS NULL
      ORDER BY created_at DESC LIMIT 20`, [sheetId, tabName]);

  /* 드라이브 폴더 — **좌표는 DB 에서, 이름·파일 수는 Drive 에서**(사람이 누른 미리보기에서만).
     ★ fail-soft: Drive 가 막혀도 미리보기는 떠야 한다. 대신 "몇 장인지 모른다"를 화면이 말한다. */
  let drive = { folders: [], unavailable: null };
  try {
    const folders = await _tabDriveFolders(q, sheetId, tabName);
    drive.folders = await _describeDriveFolders(folders);
  } catch (e) { drive = { folders: [], unavailable: (e && e.message) || String(e) }; }

  return {
    ok: true,
    tab: (tabRow.rows && tabRow.rows[0]) || { sheetId, tabName, tabGid: null, displayName: tabName, sheetless: null },
    registered: !!(tabRow.rows && tabRow.rows.length),
    counts: (sum && sum[0]) || {},
    tables, totalRows,
    money, blocked: money.length > 0,
    campaigns: camps || [], workOrders: wos || [],
    drive,
  };
}

/**
 * 실행 — 한 트랜잭션. 확인(`confirm===true`) 없이는 아무것도 지우지 않는다.
 */
async function deleteTask({ sheetId, tabName, confirm, forcePayment = false, deleteDrive = false, by = 'admin', pool,
  onlyIfUntouched = false, notifyIntranet = true, untouched = null, beforeCommit = null } = {}) {
  /* ★ 체험단 종류 변경(결정 332) 전용 — `untouched` = _untouchedReasons 예외(자기 오더·임시저장 공고), `beforeCommit(client)` = 같은 트랜잭션에서
       오더를 접수 대기로 되돌린다({ok:false} 면 통째로 되돌림). 둘 다 `onlyIfUntouched` 와 함께만 쓴다(사람 확인 없는 경로라 판정·결과 검증을 그대로 탄다). */
  if ((untouched || beforeCommit) && onlyIfUntouched !== true) throw new Error('deleteTask: untouched/beforeCommit 은 onlyIfUntouched 와 함께만');
  const uopt = untouched || {};
  const selfOrderId = String(uopt.selfOrderId || '');
  _args(sheetId, tabName);
  if (confirm !== true) return { ok: false, code: 'confirm_required', error: '삭제 확인이 필요합니다.' };

  const db = pool || _db();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    /* ★★ 결정 254(코드리뷰 🔴): 자동 정리는 **주문 기록·정원 맞추기와 같은 탭 잠금**을 먼저 잡는다 —
         아래 삭제 전용 잠금(정수 두 개)은 주문 쪽이 잡지 않아 "지우는 중 들어온 주문"을 막지 못한다.
         순서 = 탭 잠금 먼저(campaignPlan 규약). 잠금이 없는 쓰기(셀 편집·메모 등)는 아래 삭제 결과 검증이 잡는다. */
    if (onlyIfUntouched === true) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`sheetless_worktable:${sheetId}:${tabName}`]);
    }
    // 같은 작업을 두 사람이 동시에 지우는 것을 막는다(삭제끼리의 잠금).
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [String(sheetId), String(tabName)]);
    // Historical evidence is immutable even through the explicit payment-wipe path.
    const { rows: historical } = await client.query(
      `SELECT b.id FROM payment_batches b JOIN payment_batch_items i ON i.batch_id=b.id
        WHERE i.sheet_id=$1 AND i.tab_name=$2 AND b.historical_key LIKE 'historical-fee:%'
        LIMIT 1 FOR SHARE OF b, i`, [sheetId, tabName]);
    if (historical.length) {
      await client.query('ROLLBACK');
      return { ok: false, code: 'history_only', error: '이미 지급한 과거 리뷰비 증거가 있어 입금 기록까지 삭제할 수 없습니다. 목록에서 숨기려면 마감해 주세요.' };
    }

    /* ★★ 결정 254: 자동 정리(사람의 미리보기 없음)는 **잠근 뒤 같은 트랜잭션 안에서** "손대지 않은 빈 작업"인지 다시 본다 —
         하나라도 걸리면 쓰기 0건으로 돌려준다(주문·편집·공고 참여가 그사이 들어와도 지우지 않는다). */
    if (onlyIfUntouched === true) {
      const reasons = await _untouchedReasons((t, p) => client.query(t, p), sheetId, tabName, uopt);
      if (reasons.length) {
        await client.query('ROLLBACK');
        return { ok: false, code: 'not_untouched', reasons };
      }
    }
    // ★★ 돈 기록은 트랜잭션 안에서 다시 센다 — 미리보기 이후에 회차에 담겼을 수 있다(TOCTOU).
    const money = await _moneyRows((t, p) => client.query(t, p), sheetId, tabName);
    if (money.length && forcePayment !== true) {
      await client.query('ROLLBACK');
      return {
        ok: false, code: 'payment_locked', money,
        error: '이 작업에는 입금 기록이 걸려 있습니다. 그대로 지우면 그 리뷰어가 미입금으로 보여 다음 대량이체에 다시 담길 수 있습니다 — 확인 후 [입금 기록까지 삭제]로 진행하세요.',
      };
    }

    /* ★ gid 는 **지우기 전에** 읽어 둔다 — `tab_configs`·`raw_sheet_tabs` 를 지운 뒤에는
       업체 소유(탭 지정) 행이 어느 탭 것인지 알 방법이 사라진다.
       ★ 못 구하면(빈 gid) 소유 행은 건드리지 않는다 — 빈 값으로 매칭하면 시트 전체 소유나
         남의 탭 소유를 지운다(모르면 손대지 않는다). */
    const { rows: gidRows } = await client.query(
      `SELECT COALESCE(NULLIF(tc.tab_gid,''), NULLIF(rst.tab_gid,'')) AS gid
         FROM (SELECT $1::text AS sid, $2::text AS tname) k
         LEFT JOIN tab_configs tc ON tc.sheet_id=k.sid AND tc.tab_name=k.tname
         LEFT JOIN raw_sheet_tabs rst ON rst.sheet_id=k.sid AND rst.tab_name=k.tname`,
      [sheetId, tabName]);
    const tabGid = (gidRows && gidRows[0] && gidRows[0].gid) || '';

    /* ★ 드라이브 폴더 좌표도 **지우기 전에** 읽어 둔다 — `tab_configs` 가 사라지면 그 작업의
       폴더가 어느 것인지 알 방법이 없다(gid 와 같은 이유). Drive 호출은 커밋 뒤에 한다. */
    let driveTargets = [];
    if (deleteDrive === true) {
      try { driveTargets = await _tabDriveFolders((t, p) => client.query(t, p), sheetId, tabName); }
      catch (e) { driveTargets = []; logger.warn(`[workTabDelete] 드라이브 폴더 좌표 조회 실패: ${e && e.message}`); }
    }

    const deleted = {};
    let totalRows = 0;
    let recordedTombstones = 0;   // 고아 캡처 정리용 좌표 기록 건수(청소 편의 — 삭제 결과에 영향 없음)
    const dualScope = await _dualDeleteScope(client, sheetId, tabName);

    /* ★★ 두 번째 확인을 받은 경우에만 — 돈 기록도 함께 지운다(사용자 확정 2026-08-19).
       ★ 순서 계약: 대조 이력(119, batch_item_id 가 RESTRICT)을 **먼저** 지워야 회차 항목이 지워진다.
       ★ 회차(`payment_batches`) 자체는 남긴다 — 한 회차가 여러 작업에 걸쳐 있어 지우면 남의 작업의
         입금 기록까지 사라진다(폭발반경 차단). */
    if (money.length && forcePayment === true) {
      const rec = await client.query(
        `DELETE FROM payment_account_mismatch_reconciliations r
          WHERE r.batch_item_id IN (SELECT id FROM payment_batch_items
                                     WHERE sheet_id=$1 AND tab_name=$2)`, [sheetId, tabName]);
      if (rec.rowCount) { deleted.payment_account_mismatch_reconciliations = rec.rowCount; totalRows += rec.rowCount; }
      for (const m of MONEY_TABLES) {
        const r = await client.query(`DELETE FROM ${m.table} WHERE sheet_id=$1 AND tab_name=$2`, [sheetId, tabName]);
        if (r && r.rowCount) { deleted[m.table] = r.rowCount; totalRows += r.rowCount; }
      }
      logger.warn(`[workTabDelete] "${tabName}" (${sheetId}) — 입금 기록까지 삭제(확인: ${by}): ${money.map(x => `${x.label} ${x.count}`).join(' · ')}`);
    }

    /* ★★ 지우기 **직전에** 그 작업의 캡처 좌표를 묘비에 남긴다 (2026-08-24).
       이 함수는 `review_submissions`·`order_submissions` 를 실제 DELETE 하므로, 남기지 않으면
       Drive 파일은 남는데 그것을 가리키던 원장이 통째로 사라져 **DB 기준으로 존재를 영영
       알 수 없다**(C종류 = 탐지 불가). 좌표만 남겨 두면 고아 캡처 정리가 그 뒤로도 찾는다.
       ★ 순서가 계약 — DELETE_TABLES 루프보다 **앞**이어야 한다(뒤면 읽을 원장이 없다).
       ★ 절대 삭제를 막지 않는다(fail-soft) — 묘비는 청소 편의지 삭제의 전제가 아니다.
         다만 조용히 넘기지 않고 사유를 로그로 남긴다.
       ★★★ **SAVEPOINT 로 격리한다**(2026-08-24 Codex 리뷰 · 완화 금지) — try/catch 만으로는
         fail-soft 가 **성립하지 않는다**. 열린 트랜잭션 안에서 이 INSERT 가 실패하면
         (배포 중 134 미적용 = `relation does not exist` 가 대표 사례) PostgreSQL 이 그
         트랜잭션을 **abort 상태**로 표시해 뒤따르는 DELETE 가 전부 25P02 로 죽는다.
         잡아서 로그만 남기면 "삭제는 계속"이 아니라 **작업 삭제 전체가 롤백**된다.
         (CLAUDE.md 의 082 apply·번호 매기기와 같은 자리 — 같은 함정을 세 번째로 밟지 않는다.) */
    await client.query('SAVEPOINT orphan_tomb');
    try {
      const tomb = await client.query(
        `INSERT INTO orphan_capture_tombstones
           (file_id, file_name, sheet_id, tab_name, reviewer_name, slot_key, reason, recorded_by)
         SELECT rs.file_id, rs.file_name, rs.sheet_id, rs.tab_name, rs.reviewer_name,
                rs.slot_key, 'work_deleted', $3
           FROM review_submissions rs
          WHERE rs.sheet_id=$1 AND rs.tab_name=$2
            AND COALESCE(rs.slot_key,'') <> 'trashed' AND rs.file_id IS NOT NULL
         UNION
         SELECT os.capture_file_id, NULL, os.sheet_id, os.tab_name, os.orderer,
                'capture', 'work_deleted', $3
           FROM order_submissions os
          WHERE os.sheet_id=$1 AND os.tab_name=$2 AND os.capture_file_id IS NOT NULL
         UNION
         SELECT os.capture_file_id_2, NULL, os.sheet_id, os.tab_name, os.orderer,
                'capture', 'work_deleted', $3
           FROM order_submissions os
          WHERE os.sheet_id=$1 AND os.tab_name=$2 AND os.capture_file_id_2 IS NOT NULL   -- 결정 288: 구매캡처 2장째
         ON CONFLICT (file_id) DO NOTHING`,
        [sheetId, tabName, String(by || 'admin').slice(0, 100)]);
      if (tomb.rowCount) {
        recordedTombstones = tomb.rowCount;
        logger.info(`[workTabDelete] "${tabName}" 캡처 묘비 ${tomb.rowCount}건 기록(고아 정리용)`);
      }
      await client.query('RELEASE SAVEPOINT orphan_tomb');
    } catch (tombErr) {
      /* ★ 되돌린 뒤에야 트랜잭션이 다시 쓸 수 있는 상태가 된다 — 이 한 줄이 fail-soft 의 전부다. */
      try { await client.query('ROLLBACK TO SAVEPOINT orphan_tomb'); } catch (_) { /* 이미 죽었으면 어차피 아래서 드러난다 */ }
      logger.warn(`[workTabDelete] 캡처 묘비 기록 실패(삭제는 계속) "${tabName}": ${tombErr.message}`);
    }

    // 219 supplements cascade with their order: preserve file coordinates before any evidence deletion.
    // Legacy fixtures may predate 219; discovery/INSERT errors must abort the whole transaction.
    const { rows: supplementSchema } = await client.query(
      `SELECT to_regclass('public.purchase_capture_supplements') AS supplements`);
    if (supplementSchema[0] && supplementSchema[0].supplements) {
      const scopeSql = `(o.sheet_id=$1 AND o.tab_name=$2)
        OR o.id=ANY($3::uuid[])
        OR o.sheet_id IN (SELECT 'campaign:' || id FROM recruit_campaigns
          WHERE ${CAMPAIGN_TAB_SCOPE()})`;
      const scopeArgs = [sheetId, tabName, dualScope ? dualScope.orders : []];
      const targets = await client.query(`SELECT o.id FROM order_submissions o
        WHERE ${scopeSql} ORDER BY o.id`, scopeArgs);
      // Share capture writers' existing advisory key, not an early order-row lock:
      // tabRename writes review rows before order rows. Preserve that row-lock order.
      await require('../utils/purchaseCaptureLock').lockPurchaseCaptureOrdersInTx(client,targets.rows.map(o=>o.id));
      // A separate statement is essential: see commits made while the advisory lock waited.
      const tomb = await client.query(`INSERT INTO orphan_capture_tombstones
        (file_id,file_name,sheet_id,tab_name,reviewer_name,slot_key,reason,recorded_by)
        SELECT s.file_id,NULL,$1,$2,NULL,'capture','work_deleted',$4
        FROM purchase_capture_supplements s JOIN order_submissions o ON o.id=s.order_submission_id
        WHERE ${scopeSql}
        ON CONFLICT (file_id) DO NOTHING`, [...scopeArgs, String(by || 'admin').slice(0,100)]);
      recordedTombstones += tomb.rowCount || 0;
    }

    // Read all artifact history (including staged files) before application CASCADE.
    // Unlike legacy optional tombstones, new evidence lookup errors must abort deletion.
    if (dualScope) {
      const tomb = await client.query(`INSERT INTO orphan_capture_tombstones
        (file_id,file_name,sheet_id,tab_name,reviewer_name,slot_key,reason,recorded_by)
        SELECT file_id,NULL,$1,$2,NULL,'capture','work_deleted',$3
        FROM purchase_capture_artifacts
        WHERE application_id=ANY($4::int[]) OR order_submission_id=ANY($5::uuid[])
        ON CONFLICT (file_id) DO NOTHING`, [sheetId, tabName, String(by || 'admin').slice(0,100), dualScope.applications, dualScope.orders]);
      recordedTombstones += tomb.rowCount || 0;
      for (const [table, sql, params] of [
        ['purchase_capture_artifacts', `DELETE FROM purchase_capture_artifacts WHERE application_id=ANY($1::int[]) OR order_submission_id=ANY($2::uuid[])`, [dualScope.applications,dualScope.orders]],
        ['order_purchase_channels', `DELETE FROM order_purchase_channels WHERE order_submission_id=ANY($1::uuid[])`, [dualScope.orders]],
      ]) {
        const r = await client.query(sql, params);
        if (r.rowCount) { deleted[table]=r.rowCount; totalRows+=r.rowCount; }
        if (onlyIfUntouched === true && r.rowCount) {
          await client.query('ROLLBACK');
          return { ok:false, code:'not_untouched', reasons:[table], raced:true };
        }
      }
    }

    /* 결정 573 — 작업표 줄·사진 묶음을 지우기 **전에** 연결 공고 행(순서 = photoBundle.service 머리말). 사진 확정·옵션 이름 바꾸기가 공고 행 → 묶음이라
         끝의 공고 DELETE 에서야 잡으면 서로 기다린다. NO KEY = 참여 신청의 FK 확인은 막지 않는다(실제 삭제 잠금은 아래 ②). */
    await client.query(`SELECT id FROM recruit_campaigns WHERE ${CAMPAIGN_TAB_SCOPE()} ORDER BY id FOR NO KEY UPDATE`, [sheetId, tabName]);

    /* ★★ 결정 254(코드리뷰 🔴): 자동 정리는 **지운 결과로 다시 검증**한다 — 판정과 삭제 사이에 잠금 없는 쓰기(셀 편집·메모·스레드 등)가
         커밋됐으면 그 행이 여기서 함께 지워진다. 사람이 쓰는 표에서 한 줄이라도 지워졌거나, 지운 줄 중 채워진 줄이 있으면 통째로 되돌린다. */
    const raced = [];
    for (const t of DELETE_TABLES) {
      if (onlyIfUntouched === true && t === 'campaign_participants') {
        const r = await client.query(
          `DELETE FROM campaign_participants cp WHERE cp.sheet_id=$1 AND cp.tab_name=$2
           RETURNING ${_filledRowSql('cp')} AS f`, [sheetId, tabName]);
        if ((r.rows || []).some(x => x && x.f)) raced.push('filled_rows');
        if (r && r.rowCount) { deleted[t] = r.rowCount; totalRows += r.rowCount; }
        continue;
      }
      const r = dualScope && t === 'order_submissions'
        ? await client.query('DELETE FROM order_submissions WHERE id=ANY($1::uuid[])', [dualScope.orders])
        : await client.query(`DELETE FROM ${t} WHERE sheet_id=$1 AND tab_name=$2`, [sheetId, tabName]);
      if (r && r.rowCount) { deleted[t] = r.rowCount; totalRows += r.rowCount; }
      if (onlyIfUntouched === true && r && r.rowCount && UNTOUCHED_BLOCK_TABLES.includes(t)) raced.push(t);
    }
    if (raced.length) {
      await client.query('ROLLBACK');
      logger.warn(`[workTabDelete] 자동 정리 중 사람의 기록이 생겨 되돌림 "${tabName}": ${raced.join(',')}`);
      return { ok: false, code: 'not_untouched', reasons: raced, raced: true };
    }

    /* ① 연결 작업오더 — 링크만 비운다(오더는 남는다 → 같은 오더를 다시 접수할 수 있다).
       ★★ 종전엔 링크를 비우기만 해서 그 오더가 목록에서 **"아직 접수 안 한 오더"와 똑같이** 보였다
         (언제 무엇이 지워졌는지 아무 데도 안 남았다) → 삭제 시각·삭제자·지워진 작업 이름을 함께
         새긴다(134). 재접수하면 accept 가 이 세 칸을 비운다(화면이 거짓을 말하지 않게). */
    const wo = await client.query(
      `UPDATE work_orders SET linked_tab_sheet_id='', linked_tab_name='', linked_tab_gid='',
              tab_deleted_at=NOW(), tab_deleted_by=$3, tab_deleted_tab=$2, updated_at=NOW()
        WHERE linked_tab_sheet_id=$1 AND linked_tab_name=$2
        RETURNING id, title, status, created_by, (deleted_at IS NULL) AS live`, [sheetId, tabName, String(by || '')]);
    // ★ 결정 254: 자동 정리인데 살아 있는 오더가 그사이 이 작업에 연결됐으면 되돌린다(결과 검증) — 종류 변경은 자기 오더만 예외(결정 332)
    if (onlyIfUntouched === true && (wo.rows || []).some(x => x && x.live && String(x.id) !== selfOrderId)) {
      await client.query('ROLLBACK');
      return { ok: false, code: 'not_untouched', reasons: ['live_work_order'], raced: true };
    }

    /* ② 연결 모집공고 — **함께 삭제**한다(사용자 확정 2026-08-19, 종전 보관 처리에서 변경).
       작업이 사라졌는데 그 작업을 가리키는 공고만 남으면 갈 곳 없는 공고가 목록에 떠 있게 된다.
       ★ 참여 신청·옵션·리뷰비 구간·차수·날짜별 계획·리뷰어 게이트는 FK CASCADE 로 함께 사라진다
         (018·061·082·091·095·112·115 — 전부 CASCADE, RESTRICT 없음).
       ★ 입금 회차 항목의 `campaign_id` 는 SET NULL(086)이라 회차 자체는 영향받지 않는다. */
    const rc = await client.query(
      `DELETE FROM recruit_campaigns
        WHERE ${CAMPAIGN_TAB_SCOPE()}
        RETURNING (COALESCE(status, '') = 'draft' AND published_at IS NULL) AS draft, (archived_at IS NULL) AS live`,
      [sheetId, tabName]);
    // ★ 결정 254: 자동 정리인데 보관 안 된 공고가 그사이 생겼으면 되돌린다(결과 검증) — 종류 변경은 게시한 적 없는 임시저장만 예외(결정 332)
    //   ★ 종류 변경은 보관 여부가 아니라 게시 이력으로 본다(게시했다가 보관한 공고도 되돌림 · Codex PR #1758)
    if (onlyIfUntouched === true && (rc.rows || []).some(x => x && (uopt.allowDraftCampaign ? !x.draft : x.live))) {
      await client.query('ROLLBACK');
      return { ok: false, code: 'not_untouched', reasons: ['live_campaign'], raced: true };
    }

    // ③ 업체 소유 — 이 탭만 지정한 행만 정리(시트 전체 소유 행은 다른 탭의 근거라 남긴다).
    const ac = tabGid
      ? await client.query(
        `DELETE FROM advertiser_campaigns
          WHERE sheet_id=$1 AND COALESCE(tab_gid,'') <> '' AND tab_gid=$2`, [sheetId, tabGid])
      : { rowCount: 0 };

    // ④ 시트 등록행 — 그 시트를 쓰는 탭이 하나도 남지 않았을 때만.
    const cam = await client.query(
      `DELETE FROM campaigns c
        WHERE c.sheet_id=$1
          AND NOT EXISTS (SELECT 1 FROM tab_configs tc WHERE tc.sheet_id=$1)
          AND NOT EXISTS (SELECT 1 FROM raw_sheet_tabs r WHERE r.sheet_id=$1)
          AND NOT EXISTS (SELECT 1 FROM index_master im WHERE im.sheet_id=$1)`, [sheetId]);

    if (typeof beforeCommit === 'function') {
      const bc = await beforeCommit(client);
      if (!bc || bc.ok !== true) {
        await client.query('ROLLBACK');
        return { ok: false, code: (bc && bc.code) || 'before_commit_failed', reasons: [(bc && bc.code) || 'before_commit_failed'], raced: true };
      }
    }

    await client.query('COMMIT');
    logger.info(`[workTabDelete] "${tabName}" (${sheetId}) 삭제 by ${by} — 행 ${totalRows} · 공고 삭제 ${rc.rowCount} · 오더 링크 해제 ${wo.rowCount}`
      + (recordedTombstones ? ` · 캡처 묘비 ${recordedTombstones}건` : ''));

    /* ★ 커밋 뒤에만 외부 저장을 손댄다. 실패해도 **삭제 자체는 성공**이므로 throw 하지 않고
       결과를 실어 보낸다(화면이 폴더 링크와 사유를 보여 사람이 손으로 치울 수 있다). */
    const driveTrashed = (deleteDrive === true && driveTargets.length)
      ? await _trashDriveFolders(driveTargets, by)
      : [];

    /* ★ 인트라넷 "보낸 오더" 카드에도 알린다 — 그쪽 목록은 리뷰웹 원장을 실시간 조회하므로
       `tab_deleted_at` 은 인트라넷이 그 필드를 읽도록 고친 뒤에야 보인다. 반면 처리메모
       webhook 은 **지금 있는 채널**이라 인트라넷 배포 없이 그 자리에서 주황 메모로 뜬다.
       ★ 실행부는 `intranetMemo.service` 한 벌(사본 금지) · fail-soft(절대 throw 없음). */
    const orderNotices = await _notifyOrdersTabDeleted(wo.rows || [], tabName, by, { push: notifyIntranet !== false });

    return {
      ok: true, sheetId, tabName, deleted, totalRows, recordedTombstones, driveTrashed, orderNotices,
      paymentDeleted: (money.length && forcePayment === true) ? money : [],
      workOrdersUnlinked: wo.rowCount || 0, campaignsDeleted: rc.rowCount || 0,
      ownershipRemoved: ac.rowCount || 0, sheetRowRemoved: cam.rowCount || 0,
    };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    throw err;
  } finally { client.release(); }
}

/**
 * 삭제된 작업의 연결 작업오더에 "언제 지워졌나"를 알린다.
 * ★ memo_log 에 `kind:'tab_deleted'` 로 누적(이력 — 재접수해서 `tab_deleted_at` 이 비어도 남는다)
 *   + 기존 처리메모 webhook 으로 push(인트라넷 수신부 무변경).
 * ★ 절대 throw 없음 — 삭제는 이미 커밋됐다.
 */
async function _notifyOrdersTabDeleted(orders, tabName, by, { push = true } = {}) {
  if (!Array.isArray(orders) || !orders.length) return [];
  const { pushIntranetMemo, appendMemoLog } = require('./intranetMemo.service');
  const at = new Date().toISOString();
  const memo = `[작업 삭제] "${tabName}" 작업표가 삭제되었습니다. 이 오더의 작업 연결이 해제되었습니다 — 다시 진행하려면 재접수하세요.`;
  const out = [];
  for (const o of orders) {
    let delivered = false, deliverError = null;
    // ★ 결정 254: 인트라넷에서 이미 지운 오더에는 메모를 보내지 않는다(기록만 남긴다).
    if (push) {
      try { ({ delivered, deliverError } = await pushIntranetMemo(o, memo, by, at)); }
      catch (e) { deliverError = (e && e.message) || String(e); }
    } else deliverError = 'skipped_order_deleted';
    try { await appendMemoLog(_db(), o.id, { memo, by, at, delivered, error: deliverError, kind: 'tab_deleted' }); }
    catch (_) { /* fail-soft */ }
    out.push({ id: o.id, title: o.title, delivered, error: deliverError });
  }
  return out;
}

/* ══════════════════════════════════════════════════════════════════════════
   지워진 작업의 남은 공고 정리 (사용자 확정 2026-08-19)
   ──────────────────────────────────────────────────────────────────────────
   왜: 작업 삭제가 공고까지 지우기 **전에** 지운 작업들이 있어(그때는 보관 처리만 했다),
   가리키는 작업이 없는 공고가 목록에 남아 있다. 그 잔재를 사람이 확인하고 치우는 창구다.

   ★★ 판정은 fail-closed — "연결이 **명시돼 있는데** 그 작업이 어디에도 없다" 만 고른다.
     · 연결 시트·탭이 **둘 다 적혀 있어야** 한다 — 빈 값은 "미연결 공고"(정상 발행 전 상태)라
       대상이 아니다. 빈 값으로 매칭하면 멀쩡한 공고가 통째로 지워진다.
     · `tab_configs`(등록부) · `index_master`(장부) · `raw_sheet_tabs`(시트 미러) **셋 다 없을 때만**.
       하나라도 있으면 그 작업은 살아 있다(등록만 빠진 상태일 수 있다).
     · 탭 이름이 바뀐 경우를 대비해 **gid 로도 찾아본다**(리네임을 삭제로 오인하지 않는다).
   ★ 실행은 **id 를 받아** 그 시점에 다시 판정한다 — 낡은 화면이 보낸 id 라도 지금 살아 있는
     작업의 공고면 건너뛰고 사유를 보고한다(조용한 파괴 금지).
   ══════════════════════════════════════════════════════════════════════════ */
const ORPHAN_CAMPAIGN_WHERE = `
      COALESCE(rc.linked_sheet_id,'') <> '' AND COALESCE(rc.linked_tab_name,'') <> ''
  AND NOT EXISTS (SELECT 1 FROM tab_configs tc
                   WHERE tc.sheet_id = rc.linked_sheet_id
                     AND (tc.tab_name = rc.linked_tab_name
                          OR (COALESCE(rc.linked_tab_gid,'') <> '' AND tc.tab_gid = rc.linked_tab_gid)))
  AND NOT EXISTS (SELECT 1 FROM index_master im
                   WHERE im.sheet_id = rc.linked_sheet_id
                     AND (im.tab_name = rc.linked_tab_name
                          OR (COALESCE(rc.linked_tab_gid,'') <> '' AND im.tab_gid = rc.linked_tab_gid)))
  AND NOT EXISTS (SELECT 1 FROM raw_sheet_tabs rst
                   WHERE rst.sheet_id = rc.linked_sheet_id
                     AND (rst.tab_name = rc.linked_tab_name
                          OR (COALESCE(rc.linked_tab_gid,'') <> '' AND rst.tab_gid = rc.linked_tab_gid)))`;

/** 미리보기 — **쓰기 0건**. 무엇이 지워질지 사람이 보고 판단한다. */
async function findOrphanCampaigns({ limit = 200, pool } = {}) {
  const db = pool || _db();
  const lim = Math.min(Math.max(parseInt(limit, 10) || 200, 1), 500);
  const { rows } = await db.query(
    `SELECT rc.id, rc.title, rc.status, rc.archived_at AS "archivedAt", rc.created_at AS "createdAt",
            rc.linked_sheet_id AS "sheetId", rc.linked_tab_name AS "tabName",
            (SELECT COUNT(*) FROM campaign_applications ca WHERE ca.campaign_id = rc.id)::int AS applications
       FROM recruit_campaigns rc
      WHERE ${ORPHAN_CAMPAIGN_WHERE}
      ORDER BY rc.created_at DESC LIMIT $1`, [lim]);
  return { ok: true, items: rows || [], truncated: (rows || []).length >= lim };
}

/** 실행 — 고른 공고만, 그 시점에 다시 판정해서. 참여 신청 등은 FK CASCADE 로 함께 사라진다. */
async function deleteOrphanCampaigns({ ids, confirm, by = 'admin', pool } = {}) {
  if (confirm !== true) return { ok: false, code: 'confirm_required', error: '삭제 확인이 필요합니다.' };
  const list = (Array.isArray(ids) ? ids : []).map(x => String(x || '')).filter(Boolean).slice(0, 500);
  if (!list.length) return { ok: false, code: 'empty', error: '지울 공고를 고르지 않았습니다.' };

  const db = pool || _db();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    // ★ 지금도 고아인 것만 지운다 — 그 사이 작업이 되살아났으면 건너뛴다(낡은 화면 방어).
    const { rows } = await client.query(
      `DELETE FROM recruit_campaigns rc
        WHERE rc.id = ANY($1::text[]) AND ${ORPHAN_CAMPAIGN_WHERE}
        RETURNING rc.id, rc.title`, [list]);
    await client.query('COMMIT');
    const deleted = rows || [];
    const skipped = list.filter(id => !deleted.some(r => String(r.id) === id));
    logger.info(`[workTabDelete/orphanCampaigns] ${deleted.length}건 삭제 by ${by}${skipped.length ? ` · 건너뜀 ${skipped.length}` : ''}`);
    return { ok: true, deleted: deleted.length, items: deleted, skipped: skipped.length, skippedIds: skipped };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    throw err;
  } finally { client.release(); }
}

/* ══ 결정 387 — 오더를 지울 때 리뷰웹에 **남는 모집공고·작업보드**를 알려 준다(읽기 전용 · 쓰기 0) ══════════════
   발단(2026-11-18 세라모사이드): 첫 오더를 지웠는데 그 오더로 게시한 공고가 남아 다음 날 열렸다 — 삭제 응답이 `{ok,id}` 뿐이라
   「공고·작업보드는 남겼다」를 아무도 몰랐다. 삭제 전 미리보기(GET /intake/:id/delete-impact)와 삭제 응답 kept 가 **이 함수 하나**를 쓴다.
   ★ 실패·시간 초과 = { known:false } — 절대 「남는 것 없음」(campaigns:[])으로 접지 않는다(화면은 「확인하지 못했습니다」).
   ★ 자동 보관·삭제 없음 — 알리기만 한다(사용자 확정 2026-11-20 ⑧). */
const DELETE_IMPACT_DEADLINE_MS = 2500;

/** 남는 공고의 상태 4종(사용자 확정 Q6 ㉠ — 문구는 인트라넷이 상태별로). 보관 공고는 「남는 공고」가 아니라 여기 오지 않는다.
 *  open = 게시 중(리뷰어에게 보임) · draft = 임시저장(안 보임) · paused = 품절 멈춤(결정 229·259 공고 전체 멈춤 — 같은 스위치) · closed = 마감 */
function _keptCampaignState(c) {
  const status = String((c && c.status) || '');
  if (status === 'draft') return 'draft';
  if (status !== 'active') return 'closed';
  if (c.soldout_paused_at && require('./campaignOptionPause.service').ENABLED) return 'paused';
  return 'open';
}

/**
 * 작업보드가 오더 삭제 뒤 자동 정리(autoCleanupDeletedOrderTab → deleteTask onlyIfUntouched)로 지워질지 **예측**한다(쓰기 0).
 * ★ 실제 정리와 같은 입력·같은 판정을 그대로 부른다 — 스위치 · 직접 연결 작업만 · 결정 254 판정(_untouchedReasons, 글자 그대로) · 돈 기록(_moneyRows).
 *   판정을 여기서 다시 쓰지 않는다(사본이 생기면 「정리 예정」이라 말하고 남기거나 그 반대가 된다).
 * ★ 정리는 응답 뒤 비동기라 끝까지 「예정」이다(predicted:true) — 그 사이 주문·편집이 들어오면 실제 정리는 남긴다.
 * @param {object} wo  work_orders 행(id · linked_tab_sheet_id · linked_tab_name · deleted_at · tab_deleted_at · tab_deleted_tab)
 * @returns {{ outcome:'will_remove'|'remains'|'removed'|'absent'|'none', will_remove:boolean, reasons:string[], name:string, predicted:true }}
 */
async function predictCleanup(q, wo) {
  const out = (outcome, reasons = [], name = String(wo.linked_tab_name || '')) =>
    ({ outcome, will_remove: outcome === 'will_remove', reasons, name, predicted: true });
  if (!wo.linked_tab_sheet_id || !wo.linked_tab_name) {
    // 이미 정리됨(deleteTask 가 링크를 비우고 흔적을 남김 — 같은 삭제를 다시 보낸 경우)
    if (wo.tab_deleted_at) return out('removed', [], String(wo.tab_deleted_tab || ''));
    // Track B 링크로만 이어진 작업 — 자동 정리는 직접 연결만 본다(autoCleanupDeletedOrderTab 의 no_tab 갈래) → 남는다
    const { rows: links } = await q(
      `SELECT tab_name FROM trackb_work_order_links WHERE work_order_id=$1 AND deleted_at IS NULL ORDER BY tab_name LIMIT 1`, [wo.id]);
    if (links.length) return out('remains', ['no_direct_tab'], String(links[0].tab_name || ''));
    return out('none', [], '');
  }
  if (process.env.INTAKE_DELETE_TAB_CLEANUP === '0') return out('remains', ['cleanup_off']);   // autoCleanupDeletedOrderTab 와 같은 스위치
  // 삭제 전 미리보기는 곧 지울 자기 오더를 「살아 있는 오더」로 세지 않는다(결정 332 가 이미 쓰는 예외 · 삭제 뒤엔 deleted_at 으로 빠진다)
  const reasons = await _untouchedReasons(q, wo.linked_tab_sheet_id, wo.linked_tab_name, wo.deleted_at ? {} : { selfOrderId: wo.id });
  if (reasons.length === 1 && reasons[0] === 'not_registered') return out('absent');   // 등록된 작업이 없음(autoCleanup 「작업이 이미 없음」)
  if (reasons.length) return out('remains', reasons);
  // deleteTask 는 forcePayment 없이 돈 기록이 있으면 거부한다(payment_locked) — 과거 리뷰비 증거(history_only)도 돈 기록이라 여기 걸린다
  if ((await _moneyRows(q, wo.linked_tab_sheet_id, wo.linked_tab_name)).length) return out('remains', ['money_rows']);
  return out('will_remove');
}

async function _orderDeleteImpactInner(q, workOrderId) {
  const { rows: w } = await q(
    `SELECT id, linked_campaign_id, linked_tab_sheet_id, linked_tab_name, deleted_at, tab_deleted_at, tab_deleted_tab
       FROM work_orders WHERE id=$1`, [workOrderId]);
  if (!w.length) return { known: false, reason: 'not_found' };
  const wo = w[0];
  /* ★ 남는 공고는 **직접** 찾는다 — liveCampaignForWorkOrders(역방향 짝)는 `w.deleted_at IS NULL` 조건이라 오더를 지운 뒤엔
       오더 쪽 연결(linked_campaign_id)로만 이어진 공고를 못 본다 → 「남는 공고 없음」 오보(결정 387 · 완화 금지).
       범위 = 공고가 가리키는 오더(source_work_order_id) ∪ 오더가 가리키는 공고(linked_campaign_id) ∪ 오더 작업보드에 연결된 공고 — 보관 안 된 것만. */
  const { rows: camps } = await q(
    `SELECT rc.id, rc.title, rc.status, rc.soldout_paused_at,
            (SELECT COUNT(*) FROM campaign_applications a WHERE a.campaign_id = rc.id)::int AS applicants,
            (SELECT COUNT(*) FROM campaign_applications a WHERE a.campaign_id = rc.id AND a.status = 'submitted')::int AS submitted
       FROM recruit_campaigns rc
      WHERE rc.archived_at IS NULL
        AND (NULLIF(rc.source_work_order_id, '') = $1
             OR rc.id = NULLIF($2, '')
             OR (NULLIF($3, '') IS NOT NULL AND NULLIF($4, '') IS NOT NULL AND rc.linked_sheet_id = $3 AND rc.linked_tab_name = $4))
      ORDER BY rc.created_at ASC NULLS LAST, rc.id ASC`,
    [wo.id, String(wo.linked_campaign_id || ''), String(wo.linked_tab_sheet_id || ''), String(wo.linked_tab_name || '')]);
  // ★ 응답 칸은 허용 목록만 — 신청자·담당자·삭제자 이름 등 사람 정보는 싣지 않는다
  const campaigns = camps.map(c => ({ id: c.id, title: String(c.title || ''), state: _keptCampaignState(c),
    applicants: Number(c.applicants) || 0, submitted: Number(c.submitted) || 0 }));
  const worktable = await predictCleanup(q, wo);
  return { known: true, phase: wo.deleted_at ? 'after' : 'preview', campaigns, worktable };
}

/**
 * 결정 387 — 오더 삭제 영향(삭제 전 미리보기 · 삭제 응답 kept 둘 다). ★ 절대 throw 하지 않는다(삭제는 이미 끝났을 수 있다).
 * @param q  (text, params) => Promise<{rows}>
 * @returns {{known:true, phase:'preview'|'after', campaigns:[{id,title,state,applicants,submitted}], worktable:{…}} | {known:false, reason:'not_found'|'check_failed'|'timeout'}}
 */
async function orderDeleteImpact(q, workOrderId, { deadlineMs = DELETE_IMPACT_DEADLINE_MS } = {}) {
  let timer = null;
  const work = Promise.resolve().then(() => _orderDeleteImpactInner(q, workOrderId)).catch(e => {
    logger.warn(`[order-delete-impact] ${workOrderId} 확인 실패: ${e && e.message}`);
    return { known: false, reason: 'check_failed' };            // ★ 「남는 것 없음」으로 꾸미지 않는다(사용자 확정 ⑦)
  });
  const deadline = new Promise(resolve => {
    timer = setTimeout(() => {
      logger.warn(`[order-delete-impact] ${workOrderId} 확인 시간 초과(${deadlineMs}ms)`);
      resolve({ known: false, reason: 'timeout' });
    }, deadlineMs);
  });
  try { return await Promise.race([work, deadline]); } finally { clearTimeout(timer); }
}

/**
 * ★★ 결정 254 — 인트라넷에서 작업오더를 지웠을 때 그 오더가 만든 작업이 **손대지 않은 빈 작업**이면 함께 정리한다(사용자 확정 2026-10-15 "가").
 *   주문·편집·리뷰·메모·공고 참여 등 하나라도 있으면 지우지 않는다 — 홈 작업 목록에 "원본 오더 삭제됨"으로 보인다(tabStats 주석).
 *   ★ 절대 throw 없음(오더 삭제는 이미 끝났다) · 드라이브·구글시트 무접촉 · 인트라넷 메모 푸시 없음(기록만).
 *   ★ 끄는 스위치 INTAKE_DELETE_TAB_CLEANUP=0.
 */
async function autoCleanupDeletedOrderTab(workOrderId, { by = 'intranet-order-delete', pool } = {}) {
  if (!workOrderId || process.env.INTAKE_DELETE_TAB_CLEANUP === '0') return { ok: false, code: 'skipped' };
  const db = pool || _db();
  try {
    const { rows } = await db.query(
      `SELECT linked_tab_sheet_id AS s, linked_tab_name AS n FROM work_orders WHERE id=$1 AND deleted_at IS NOT NULL`, [workOrderId]);
    const w = rows[0];
    if (!w || !w.s || !w.n) return { ok: false, code: 'no_tab' };
    const out = await deleteTask({ sheetId: w.s, tabName: w.n, confirm: true, onlyIfUntouched: true, notifyIntranet: false, by, pool: db });
    if (out && out.ok) logger.info(`[workTabDelete] 오더 삭제로 빈 작업 정리 wo=${workOrderId} "${w.n}" 행 ${out.totalRows}`);
    else if (out && out.reasons && out.reasons.length === 1 && out.reasons[0] === 'not_registered')
      logger.info(`[workTabDelete] 오더 삭제 — 작업이 이미 없음 wo=${workOrderId} "${w.n}"`);
    else logger.info(`[workTabDelete] 오더 삭제 — 작업은 남김 wo=${workOrderId} "${w.n}" (${(out && (out.reasons || [out.code]).join(',')) || '?'})`);
    return out;
  } catch (e) {
    logger.warn(`[workTabDelete] 인트라넷 오더 삭제 후 작업 정리 실패(작업은 남김) wo=${workOrderId}: ${e && e.message}`);
    return { ok: false, code: 'error', error: e && e.message };
  }
}

// untouchedReasons = 진단용(읽기만) — 기존 작업이 자동 정리 기준에 맞는지 미리 볼 때.
/**
 * 결정 332 — 접수된 오더의 체험단 종류를 바꿔도 되는가(읽기 전용 판정). 걸리는 이유 목록(빈 배열 = 바꿔도 된다).
 * ★ 판정은 「손대지 않은 빈 작업」(결정 254)과 같다 — 예외는 자기 오더 연결·게시한 적 없는 임시저장 공고 둘뿐.
 * ★ 돈 기록이 있으면 'payment'(deleteTask 가 forcePayment 없이 거부하는 것과 같은 범위).
 * ★ 조회 실패는 호출부로 던진다(fail-closed — 호출부가 「바꿀 수 없음」으로 접는다).
 */
async function kindChangeReasons(q, { sheetId, tabName, selfOrderId }) {
  const reasons = await _untouchedReasons(q, sheetId, tabName, { selfOrderId, allowDraftCampaign: true });
  const money = await _moneyRows(q, sheetId, tabName);
  if (money.length) reasons.push('payment');
  return reasons;
}

module.exports = {
  kindChangeReasons, previewTaskDelete, deleteTask, autoCleanupDeletedOrderTab, UNTOUCHED_BLOCK_TABLES,
  orderDeleteImpact, predictCleanup, DELETE_IMPACT_DEADLINE_MS,
  CAMPAIGN_TAB_SCOPE, campaignUseCounts,
  untouchedReasons: (db, sheetId, tabName) => _untouchedReasons((t, p) => db.query(t, p), sheetId, tabName),
  DRIVE_FOLDER_KINDS, findOrphanCampaigns, deleteOrphanCampaigns, DELETE_TABLES, MONEY_TABLES, KEEP_TABLES, __setPoolForTest };
