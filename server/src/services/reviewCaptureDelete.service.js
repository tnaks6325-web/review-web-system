'use strict';
/**
 * reviewCaptureDelete.service.js — 작업보드 「잘못 낸 리뷰 삭제」 (결정 574 · 사용자 확정 2027-01-02)
 *
 * 리뷰어가 엉뚱한 리뷰를 냈을 때(쿠팡 작업에 네이버 리뷰 등) 직원이 **제출 자체를 되돌린다**.
 * 드라이브에서 사진만 지우면 작업표 칸·장부·참여 원장이 그대로라 "제출"로 남고 입금 대상에 오른다.
 *
 * ★ 사용자 확정: 이미 입금한 줄도 지울 수 있다(입금 기록은 그대로 · 다시 내도 두 번 주지 않는다) · 리뷰어에게 1:1 안내 ·
 *   권한은 사진 교체와 같다(내부 직원 전원 · 광고주 차단 — 라우트).
 * ★★ GET(미리보기)의 `block` 과 POST 의 거절은 **같은 함수**(`_evaluate`)다 — 사본 금지.
 * ★★ 쓰기 순서 계약: 참여 원장(fulfilled→pending · 증거 제거)을 **작업표 칸을 비우기 전에** 푼다. 반대면 migration 162 트리거가
 *   "종전에 완료였고 칸만 비었다"로 보고 완료를 되살린다.
 * ★★ 지운 파일은 원장에서 `trashed` + **file_hash 비움** — 같은 캡처를 맞는 작업에 다시 내면 「중복」이 되면 안 된다.
 * ★★ 지울 파일 = 작업보드가 **리뷰로 보여 주는** 파일. 보드가 영수증이라 부르는 파일(utils/receiptFileRole — 보드와 같은 판정)은
 *   지우지 않는다. 그중 리뷰 칸에 남은 것(리뷰어가 칸을 잘못 고름)은 영수증 칸으로 옮긴다 — 남겨 두면 리뷰어 화면이 「냄」으로 센다.
 * ★ 영수증 줄·사진 묶음의 「리뷰 냄」(reviewed_at)은 건드리지 않는다 — 이미 썼을 수 있는 영수증·사진이 남에게 가면 안 된다.
 * ★ 트랜잭션·잠금 틀은 `trackB.service._runWorkdeskMutation` 이 갖는다(이 파일은 COMMIT 하지 않는다).
 */
const driveService = require('./drive.service');
const { logger } = require('../utils/logger');
const { RECEIPT_EVIDENCE_COLUMNS, receiptEvidenceOf, isReceiptFile } = require('../utils/receiptFileRole');

const NOTICE_TEXT = '제출하신 리뷰가 삭제되었습니다. 리뷰를 다시 확인하신 뒤 새로 제출해 주세요.';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 결정 이전 방식의 종결·취소 표시 — 리뷰어 제출(lockTarget)이 거절하는 값과 같다(지워도 다시 낼 수 없다). */
const LEGACY_CLOSED_MARKS = ['미제출', '미작성 종결', '취소건'];
const NOT_REVIEW_SLOTS = ['order_capture', 'trashed'];   // 영수증 칸은 isReceiptFile 이 거른다

const _str = v => String(v == null ? '' : v).trim();

async function _loadRow(db, { sheetId, tabName, rowId }, { lock = false } = {}) {
  const { rows } = await db.query(
    `SELECT id, seq, reviewer_name, recipient_name, phone8, row_json, round, submit_col, submit_col2, is_submitted, is_paid,
            source, order_submission_id, identity_key, option_text
       FROM campaign_participants
      WHERE id=$1 AND sheet_id=$2 AND tab_name=$3 AND deleted_at IS NULL AND active=TRUE${lock ? ' FOR UPDATE' : ''}`,
    [rowId, sheetId, tabName]);
  return rows[0] || null;
}

async function _loadIndex(db, { sheetId, tabName }, seq, { lock = false } = {}) {
  const { rows } = await db.query(
    `SELECT is_submitted, is_submitted2, submit_col, submit_col2, round, phone8, review_file_id, review_file_at
       FROM review_index WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3${lock ? ' FOR UPDATE' : ''}`,
    [sheetId, tabName, seq]);
  return rows[0] || null;
}

/**
 * `files` = 작업보드 「리뷰 캡처」에 보이는 파일: 이 줄 원장에서 구매캡처·영수증·이미 지운 것을 뺀 것 + 원장에 없는 대표 사진.
 * `strays` = 영수증인데 리뷰 칸('review')에 남은 파일 → `receiptKey` 칸으로 옮긴다.
 *   ★ 옮겨서 입금 판정이 달라질 수 있는 것은 옮기지 않는다: 영수증 검수 증거(receiptValidation)가 있으면 영수증 칸에서 「제출」로
 *     세어져 막혀 있던 지급이 풀리고, 검수 대기(pending)면 스윕이 옮긴 칸을 보고 영수증으로 검증한다.
 */
async function _reviewFiles(db, { sheetId, tabName }, seq, index, config) {
  const { rows } = await db.query(
    `SELECT rs.file_id, rs.slot_key, COALESCE(rs.uploaded_at, rs.created_at) AS at,
            ${RECEIPT_EVIDENCE_COLUMNS}
       FROM review_submissions rs
       LEFT JOIN review_inspections ri ON ri.file_id = rs.file_id
      WHERE rs.sheet_id=$1 AND rs.tab_name=$2 AND rs.row_index=$3 AND rs.file_id IS NOT NULL AND rs.file_id <> ''
      ORDER BY COALESCE(rs.uploaded_at, rs.created_at) NULLS LAST, rs.file_id`,
    [sheetId, tabName, seq]);
  let campaignCashReceipt = false;
  try {
    campaignCashReceipt = await require('./cashReceiptContext.service')
      .cashReceiptRequiredForTab({ sheetId, tabName, client: db }) === true;
  } catch (_) { campaignCashReceipt = false; }   // 공고 설정만으로 생기는 칸의 키는 'receipt' — 아래 기본값과 같다
  const { cashReceiptSlotInfo } = require('../utils/captureSlots');
  const slot = cashReceiptSlotInfo(config && config.capture_slots, config && config.income_type, campaignCashReceipt).slot;
  const receiptKey = (slot && slot.key) || 'receipt';

  const files = [];
  const strays = [];
  for (const r of rows) {
    const raw = r.slot_key || 'review';
    if (NOT_REVIEW_SLOTS.includes(raw)) continue;
    const evidence = receiptEvidenceOf(r);
    if (!isReceiptFile(raw, evidence, receiptKey)) { files.push({ fileId: r.file_id, at: r.at || null }); continue; }
    if (raw === 'review' && receiptKey !== 'review' && !evidence.receiptValidation && evidence.inspectionStatus !== 'pending') {
      strays.push(r.file_id);
    }
  }
  const primary = index && index.review_file_id;
  if (primary && !rows.some(r => r.file_id === primary) && !isReceiptFile('review', {}, receiptKey)) {
    files.push({ fileId: primary, at: index.review_file_at || null });
  }
  return { files, strays, receiptKey };
}

/**
 * 「리뷰 제출」 칸 이름들. 첫 번째 = 대행 제출과 같은 해석(줄 → 탭 감지값). 장부·v2 연결이 다른 이름을 쓰면 함께 비운다
 * (한 칸만 비우면 재생성 때 다른 칸을 보고 다시 「제출」이 된다). 없으면 [] = 그 작업표에 제출 칸이 없다.
 */
async function _submitHeaders(db, { sheetId, tabName }, row, index, config) {
  let primary = _str(row.submit_col);
  if (!primary) {
    primary = _str(await require('./sheetlessStatus.service').statusHeaderForTab(db, { sheetId, tabName, kind: 'submit' }));
  }
  if (!primary) return [];
  const headers = [primary];
  const has = h => h && !headers.includes(h) && Object.prototype.hasOwnProperty.call(row.row_json || {}, h);
  if (has(_str(index && index.submit_col))) headers.push(_str(index.submit_col));
  // v2 작업표의 리뷰어 제출은 정해진 이름의 칸에 쓴다(연결 조회는 쓰기가 일어날 수 있어 여기서 부르지 않는다).
  if (Number(config && config.workboard_schema_version) === 2) {
    const fixed = require('./statusColumnBinding.service').STATUS_HEADERS.review_submit;
    if (has(fixed)) headers.push(fixed);
  }
  return headers;
}

/** 입금 상태 — 'pending'(이체 결과 대기) · 'paid'(나간 돈이 있다) · 'none'. */
async function _payout(db, { sheetId, tabName }, row, index) {
  const coord = [sheetId, tabName, row.seq];
  const { rows: items } = await db.query(
    `SELECT status FROM payment_batch_items
      WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3 AND status IN ('pending','paid')`, coord);
  if (items.some(i => i.status === 'pending')) return 'pending';
  if (items.length || (index && index.is_submitted2 === 'PAID') || row.is_paid === true) return 'paid';
  const { rows: records } = await db.query(
    'SELECT 1 FROM payment_records WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3 LIMIT 1', coord);
  if (records.length) return 'paid';
  let paidCol = _str(row.submit_col2) || _str(index && index.submit_col2);
  if (!paidCol) {
    paidCol = _str(await require('./sheetlessStatus.service').statusHeaderForTab(db, { sheetId, tabName, kind: 'paid' }));
  }
  return paidCol && _str((row.row_json || {})[paidCol]) ? 'paid' : 'none';
}

/**
 * 거절 판정 + 지울 대상. 미리보기와 삭제가 **같이** 쓴다(쓰기 0).
 * @returns {{files, strays, receiptKey, submitted, payout, headers, block:(string|null)}}
 */
async function _evaluate(db, coord, row, index, deps) {
  const { sheetId, tabName } = coord;
  const { rows: cfg } = await db.query(
    `SELECT is_closed, archived_rounds, capture_slots, income_type, workboard_schema_version
       FROM tab_configs WHERE sheet_id=$1 AND tab_name=$2`, [sheetId, tabName]);
  const config = cfg[0] || null;
  const { files, strays, receiptKey } = await _reviewFiles(db, coord, row.seq, index, config);
  const headers = await _submitHeaders(db, coord, row, index, config);
  const { rows: rp } = await db.query(
    `SELECT review_obligation_status AS status FROM reviewer_participations
      WHERE campaign_participant_id=$1 AND lifecycle_status='active'`, [row.id]);
  const submitted = row.is_submitted === true || !!(index && index.is_submitted === true) || rp.some(r => r.status === 'fulfilled');
  const payout = await _payout(db, coord, row, index);

  const block = await (async () => {
    // 동시진행(네이버/쿠팡 묶음) — 증빙·완료 판정이 주문 단위라 여기서 되돌리지 않는다.
    try {
      if (await deps.bundleParent(db, row)) return 'dual_not_supported';
    } catch (e) {
      if (e && (e.code === 'dual_order_required' || e.code === 'order_not_found')) return 'dual_not_supported';
      throw e;
    }
    if (!await require('../utils/sheetlessScope').isSheetless(db, sheetId, tabName)) return 'not_sheetless';
    // 블로그 — 제출이 포스팅 주소·등록 일시·추가금과 묶여 있다. 종류를 못 읽으면 거절(fail-closed).
    const kind = await deps.workKind({ sheetId, tabName, client: db });
    if (!kind || require('../utils/workKind').isBlogKind(kind)) return 'blog_not_supported';
    const { rows: closed } = await db.query(
      'SELECT 1 FROM review_closed_targets WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3', [sheetId, tabName, row.seq]);
    if (closed.length || headers.some(h => LEGACY_CLOSED_MARKS.includes(_str((row.row_json || {})[h])))) return 'closed_no_review';
    // 닫힘·보관 — 리뷰어가 다시 낼 수 없다(막다른 길).
    const rounds = _str(config && config.archived_rounds).split(',').map(s => s.trim()).filter(Boolean);
    const { rows: archived } = await db.query(
      'SELECT 1 FROM index_master_archive WHERE sheet_id=$1 AND tab_name=$2', [sheetId, tabName]);
    if (!config || config.is_closed || archived.length
        || [row.round, index && index.round].some(r => rounds.includes(_str(r)))) return 'work_closed';
    if (await require('./reviewCompletionTransaction.service').isWorkFinished(db, { sheetId, tabName })) return 'work_finished';
    if (await require('./reviewCaptureReplace.service')._pendingRequest(db, { sheetId, tabName, rowIndex: row.seq, allSlots: true })) {
      return 'pending_edit_request';
    }
    // 이체 파일은 나갔는데 결과가 안 온 줄 — 지우면 나간 돈을 「미제출」이라 기록하지 못한다.
    if (payout === 'pending') return 'payout_in_progress';
    if (!headers.length) return 'submit_column_missing';
    if (!files.length && !submitted) return 'nothing_to_delete';
    return null;
  })();
  return { files, strays, receiptKey, submitted, payout, headers, block };
}

/** 안내를 받을 리뷰어 — 타계정 줄은 줄의 번호가 아니라 **그 참여를 가진 로그인 계정**의 채팅방이어야 보인다. */
async function _recipient(db, row, index) {
  const { rows } = await db.query(
    `SELECT r.name, r.phone8 FROM reviewer_participations p JOIN reviewers r ON r.id = p.owner_reviewer_id
      WHERE p.campaign_participant_id=$1 AND p.lifecycle_status='active' AND p.ownership_status='confirmed' LIMIT 1`, [row.id]);
  const phone8 = _str((rows[0] && rows[0].phone8) || row.phone8 || (index && index.phone8));
  return { phone8, name: _str((rows[0] && rows[0].name) || row.reviewer_name) };
}

const _validTarget = ({ sheetId, tabName, rowId } = {}) => !!sheetId && !!tabName && UUID_RE.test(String(rowId || ''));
/** 삭제 요청 형식 — 화면이 본 파일 목록(expectFileIds)이 없으면 지우지 않는다. */
const validDeleteInput = input => _validTarget(input) && Array.isArray(input.expectFileIds);

/** 미리보기 — 쓰기 0. */
async function preview({ sheetId, tabName, rowId } = {}, deps) {
  if (!_validTarget({ sheetId, tabName, rowId })) return { ok: false, error: 'bad_request' };
  const { db } = deps;
  const coord = { sheetId, tabName };
  const row = await _loadRow(db, { sheetId, tabName, rowId });
  if (!row) return { ok: false, error: 'row_not_found' };
  const index = await _loadIndex(db, coord, row.seq);
  const state = await _evaluate(db, coord, row, index, deps);
  const who = await _recipient(db, row, index);
  return {
    ok: true,
    name: row.recipient_name || row.reviewer_name || '',
    files: state.files,
    submitted: state.submitted,
    payout: state.payout,
    block: state.block,
    noticeText: NOTICE_TEXT,
    canNotify: !!who.phone8,
  };
}

/**
 * 삭제 본문(트랜잭션 안 · COMMIT 하지 않는다). `ok:false` 를 돌려주면 호출부가 통째로 되돌린다.
 * 성공 = `{ ok:true, rowIndex, payout, _after }` — `_after` 는 커밋 뒤 단계의 재료(응답에 싣지 않는다).
 */
async function removeInTx(client, { sheetId, tabName, rowId, expectFileIds, by = 'admin' } = {}, deps) {
  const coord = { sheetId, tabName };
  const actor = String(by).slice(0, 80);
  const row = await _loadRow(client, { sheetId, tabName, rowId }, { lock: true });
  if (!row) return { ok: false, error: 'row_not_found' };
  /* 사진 교체(reviewCaptureReplace)와 같은 이름의 잠금. ★ 기다리지 않는다: 교체는 이 잠금을 쥔 채 장부를 고치고, 그 트리거가
     참여 줄을 잠근다 — 우리는 참여 줄을 먼저 잡았으므로 기다리면 서로 물린다(교착). 남이 쓰는 중 = 사진이 바뀌는 중. */
  const { rows: lock } = await client.query(
    'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked', [`review_file:${sheetId}|${tabName}|${row.seq}`]);
  if (!lock[0] || lock[0].locked !== true) return { ok: false, error: 'capture_changed' };
  const index = await _loadIndex(client, coord, row.seq, { lock: true });

  const state = await _evaluate(client, coord, row, index, deps);
  if (state.block) return { ok: false, error: state.block };
  const ids = state.files.map(f => f.fileId);
  const expected = new Set(expectFileIds.map(String));
  if (expected.size !== ids.length || ids.some(id => !expected.has(id))) return { ok: false, error: 'capture_changed' };

  await client.query(`SELECT set_config('app.review_actor', $1, TRUE)`, [`review-delete:${actor}`]);

  // a. 직접 입력 덧씌움 — 대행 제출과 같은 앵커 규칙 + 트리거가 읽는 물리행 앵커.
  let anchor = deps.deriveAnchor(row);
  if (anchor && anchor.type === 'identity') {
    const { rows: dup } = await client.query(
      `SELECT COUNT(*)::int AS n FROM campaign_participants
        WHERE sheet_id=$1 AND tab_name=$2 AND deleted_at IS NULL AND active=TRUE
          AND order_submission_id IS NULL AND source<>'manual' AND identity_key=$3`,
      [sheetId, tabName, anchor.value]);
    if ((dup[0] && dup[0].n || 0) > 1) anchor = null;
  }
  const anchors = [{ type: 'manual', value: String(row.id) }];
  if (anchor && !(anchor.type === 'manual' && anchor.value === String(row.id))) anchors.push(anchor);
  const fields = [...state.headers.map(h => `col:${h}`), 'is_submitted'];
  for (const a of anchors) {
    await client.query(
      `UPDATE participant_edits SET reverted_at=NOW(), reverted_by=$1
        WHERE sheet_id=$2 AND tab_name=$3 AND anchor_type=$4 AND anchor_value=$5
          AND field = ANY($6::text[]) AND reverted_at IS NULL`,
      [actor, sheetId, tabName, a.type, a.value, fields]);
  }

  // b. 참여 원장 — 반드시 c(칸 비우기)보다 먼저.
  await client.query(
    `UPDATE reviewer_participations
        SET review_obligation_status = CASE WHEN review_obligation_status='fulfilled' THEN 'pending' ELSE review_obligation_status END,
            review_evidence = review_evidence - 'web_submission' - 'value',
            record_version = record_version + 1, updated_at = now()
      WHERE campaign_participant_id=$1 AND lifecycle_status='active'`, [row.id]);

  // c. 작업표 칸·제출 표시. 입금 칸·입금 표시는 건드리지 않는다.
  await client.query(
    `UPDATE campaign_participants
        SET row_json = COALESCE(row_json, '{}'::jsonb)
              || (SELECT jsonb_object_agg(h, ''::text) FROM unnest($2::text[]) AS h),
            is_submitted = FALSE, updated_at = NOW(), updated_by = $3
      WHERE id=$1`, [row.id, state.headers, actor]);

  if (ids.length) {
    // d. 원장 — 옛 칸 이름을 남기고 trashed. file_hash 를 비워야 같은 캡처를 다시 낼 때 「중복」이 안 된다.
    await client.query(
      `UPDATE review_submissions
          SET routed_from_slot = COALESCE(routed_from_slot, slot_key), slot_key = 'trashed',
              routed_at = NOW(), routed_by = $5, completed_at = NULL, file_hash = NULL
        WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3 AND file_id = ANY($4::text[])`,
      [sheetId, tabName, row.seq, ids, `review-delete:${actor}`]);
    // e. 검수 — 닫는다. 검수 줄이 없으면 닫힌 줄을 만들어 둔다(없으면 스윕이 휴지통 사진을 검수한다).
    await client.query(
      `UPDATE review_inspections SET status='resolved', resolved_at=NOW(), resolved_by=$2, updated_at=NOW()
        WHERE file_id = ANY($1::text[]) AND status <> 'resolved'`, [ids, `review-delete:${actor}`]);
    await client.query(
      `INSERT INTO review_inspections
         (file_id, sheet_id, tab_name, row_index, reviewer_name, slot_key, status, checks, resolved_at, resolved_by, updated_at)
       SELECT f, $2, $3, $4, $5, 'trashed', 'resolved', $6::jsonb, NOW(), $7, NOW() FROM unnest($1::text[]) AS f
       ON CONFLICT (file_id) DO NOTHING`,
      [ids, sheetId, tabName, row.seq, row.reviewer_name || null,
        JSON.stringify({ deletion: { verdict: 'skip', reason: 'staff_review_delete' } }), `review-delete:${actor}`]);
  }

  // 리뷰 칸에 남은 영수증 → 영수증 칸. 휴지통이 아니다: 검수 줄·file_hash·드라이브는 그대로.
  if (state.strays.length) {
    await client.query(
      `UPDATE review_submissions
          SET routed_from_slot = COALESCE(routed_from_slot, slot_key), slot_key = $6,
              routed_at = NOW(), routed_by = $5, completed_at = NULL
        WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3 AND file_id = ANY($4::text[])`,
      [sheetId, tabName, row.seq, state.strays, `review-delete:${actor}`, state.receiptKey]);
  }

  // f. 장부·대표 사진.
  await client.query(
    `UPDATE review_index
        SET is_submitted = FALSE, review_file_id = NULL, review_file_url = NULL, review_file_name = NULL,
            review_file_at = NULL, review_file_count = 0, built_at = NOW()
      WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3`, [sheetId, tabName, row.seq]);

  // g. 되돌아갔는지 다시 읽는다 — 하나라도 「제출」이면 통째로 취소.
  const { rows: check } = await client.query(
    `SELECT (COALESCE((SELECT is_submitted FROM campaign_participants WHERE id=$1), FALSE)
             OR EXISTS (SELECT 1 FROM review_index WHERE sheet_id=$2 AND tab_name=$3 AND row_index=$4 AND is_submitted IS TRUE)
             OR EXISTS (SELECT 1 FROM reviewer_participations
                         WHERE campaign_participant_id=$1 AND lifecycle_status='active' AND review_obligation_status='fulfilled')) AS still`,
    [row.id, sheetId, tabName, row.seq]);
  if (!check[0] || check[0].still !== false) return { ok: false, error: 'state_not_reverted' };

  const who = await _recipient(client, row, index);
  return {
    ok: true, rowIndex: row.seq, payout: state.payout,
    _after: { fileIds: ids, phone8: who.phone8, recipient: who.name, reviewerName: row.reviewer_name || '' },
  };
}

/** 다른 곳이 이 파일을 가리키나(우리가 trashed 로 돌린 원장 줄은 참조가 아니다). 못 알면 true = 지우지 않는다. */
async function _stillReferenced(db, fileId) {
  try {
    const { rows } = await db.query(
      `SELECT 1 FROM review_submissions WHERE file_id=$1 AND COALESCE(slot_key,'') <> 'trashed'
       UNION ALL SELECT 1 FROM review_index WHERE review_file_id=$1
       UNION ALL SELECT 1 FROM order_submissions WHERE (capture_file_id=$1 OR capture_file_id_2=$1) AND deleted_at IS NULL
       LIMIT 1`, [fileId]);
    return rows.length > 0;
  } catch (_) { return true; }
}

/** 커밋 뒤 — 단계마다 따로 감싼다. 어느 것도 성공한 삭제를 실패로 바꾸지 않는다. */
async function afterCommit({ sheetId, tabName, by = 'admin' }, result, deps) {
  const { db } = deps;
  const { fileIds, phone8, recipient, reviewerName } = result._after;
  const step = async (name, fn) => {
    try { return await fn(); } catch (e) { logger.warn(`[review-delete] ${name} 실패(삭제는 완료) tab=${tabName} row=${result.rowIndex}: ${e.message}`); return null; }
  };
  await step('장부 재생성', () => require('./sheetlessLedger.service').rebuildLedgers({ sheetId, tabName, by: 'review-delete' }));

  let trashed = 0;
  for (const fileId of fileIds) {
    await step('휴지통 이동', async () => {
      if (await _stillReferenced(db, fileId)) return;
      const r = await driveService.trashFiles([{ id: fileId, name: '' }]);
      if (r && r.success) trashed += 1;
    });
  }

  await step('작업 기록', () => require('./reviewerEventLog.service').logReviewerEvent({
    sheetId, tabName, reviewerName,
    eventType: 'review_capture_deleted', severity: 'info', resolved: true,
    message: `제출된 리뷰를 삭제했습니다 (${String(by).slice(0, 40)})`,
    context: { rowIndex: result.rowIndex, fileIds, by: String(by).slice(0, 100), payout: result.payout, trashed },
  }));

  const sent = await step('리뷰어 안내', () => require('./csBridge.service').postInspectionReject({
    sheetId, tabName, rowIndex: result.rowIndex, reviewerName: recipient, phone8, message: NOTICE_TEXT, by,
  }));

  return {
    ok: true, rowIndex: result.rowIndex, payout: result.payout,
    trashed, kept: fileIds.length - trashed, notified: !!sent,
  };
}

module.exports = { NOTICE_TEXT, validDeleteInput, preview, removeInTx, afterCommit };
