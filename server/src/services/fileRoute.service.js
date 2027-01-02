/**
 * fileRoute.service.js — 제출 이미지 자동 분류·이동(파일 라우팅) 실행부.
 *
 * 판정 규칙은 utils/captureRoute.js(전이표·모드) 단일 출처 — 여기는 실행만 한다:
 *   대상 폴더 해석 → 중복 검사(SHA-256) → Drive 이동/휴지통 → 원장(slot_key·이동이력) 갱신
 *   → 대표 이미지 재계산 → 관리자 알림. 배선: diag.routes /review-upload(실시간) ·
 *   trackB.routes /file-route/sweep(소급 정리) · /reviewer-logs/route-revert(되돌리기).
 *
 * ★★ 반려·삭제의 유일한 근거 = findSlotDuplicate 의 SHA-256 정확 일치.
 *    AI 판정만으로 파일을 지우거나 제출을 거절하는 코드는 이 파일에 없다(완화 금지).
 * ★★ 삭제는 휴지통(trashFiles)만 — 영구삭제 API 를 쓰지 않는다(30일 복구창).
 * ★ 전부 fail-soft: 라우팅의 어떤 실패도 업로드·제출을 죽이지 않는다(호출부 try/catch 이중).
 */
const { logger } = require('../utils/logger');
const { routeMode, rejectEnabled, routeSlotLabel } = require('../utils/captureRoute');

const dualRouteDb=new (require('node:async_hooks').AsyncLocalStorage)();
let _pool;
function _db() {
  if(dualRouteDb.getStore())return dualRouteDb.getStore();
  if (!_pool) _pool = require('../db/pool');
  return _pool;
}
function __setPoolForTest(p) { _pool = p || null; }


async function withRouteMutation(input,core,{duplicate=false}={}){
 if(!input.fileId)return core(input,{dual:false});
 const db=_db();const review=require('./dualChannelReview.service');const fileIds=[input.fileId];
 if(duplicate){const row=(await db.query('SELECT checks FROM review_inspections WHERE file_id=$1',[input.fileId])).rows[0];if(row?.checks?.duplicate?.matchFileId)fileIds.push(row.checks.duplicate.matchFileId);}
 return review.withReviewFilesMutation({db,fileIds,run:(client,ctx)=>ctx.dual?dualRouteDb.run(client,()=>core(input,ctx)):core(input,{dual:false})});
}
async function routeDualFile(input,ctx,undo=false){
 const review=require('./dualChannelReview.service');const sub=ctx.submissions.find(r=>r.file_id===input.fileId);
 if(!sub?.order_submission_id||sub.superseded_at)return {ok:false,error:'current_evidence_required'};
 const {parent}=await review.loadBundle(_db(),sub.order_submission_id,{lock:true});
 const slots=require('../utils/captureSlots').snapshotCaptureSlots(parent.purchase_condition_snapshot);
 let key=undo?sub.routed_from_slot:String(input.target||'');
 if(!undo && ['review','receipt'].includes(key))key=slots.find(s=>s.channel===sub.purchase_channel&&s.role===key)?.key;
 const slot=slots.find(s=>s.key===key);if(!slot)return {ok:false,error:'dual_slot_required'};
 if(sub.slot_key===slot.key)return {ok:false,error:'already_in_slot'};
 const svc=require('./drive.service');
 const cfg=(await _db().query('SELECT folder_url FROM tab_configs WHERE sheet_id=$1 AND tab_name=$2',[sub.sheet_id,sub.tab_name])).rows[0];
 const root=svc.extractFolderIdFromUrl(cfg?.folder_url||'');if(!root)return {ok:false,error:'review_folder_missing'};
 const folder=await svc.getOrCreateSubFolder(root,slot.label);const targetFolder=folder.id||folder;
 const parents=await svc.getFileParents(sub.file_id);const oldParent=parents.parents?.[0]||null;
 if(oldParent!==targetFolder)await svc.moveFile(sub.file_id,targetFolder,oldParent);
 const {rows}=await _db().query('SELECT COALESCE(max(evidence_revision),0)::int AS revision FROM review_submissions WHERE order_submission_id=$1 AND purchase_channel=$2 AND evidence_role=$3',[parent.id,slot.channel,slot.role]);
 const revision=Number(rows[0].revision)+1;
 await _db().query(`UPDATE review_submissions SET routed_from_slot=COALESCE(routed_from_slot,slot_key),slot_key=$2,purchase_channel=$3,evidence_role=$4,evidence_revision=$5,routed_at=NOW(),routed_by=$6 WHERE file_id=$1`,[sub.file_id,slot.key,slot.channel,slot.role,revision,input.by||'staff']);
 await _db().query(`UPDATE review_inspections SET slot_key=$2,status='pending',resolution=NULL,resolved_at=NULL,resolved_by=NULL,checks=$3,updated_at=NOW() WHERE file_id=$1`,[sub.file_id,slot.key,JSON.stringify(slot.role==='receipt'?{receiptValidation:{verdict:'warn',reason:'receipt_route'}}:{replacement:{verdict:'skip',reason:'staff_route'}})]);
 return {ok:true,from:sub.slot_key,to:slot.key};
}

/* ── 중복 판정 (반려의 유일한 근거) ─────────────────────────────────────
 * "같은 행·같은 리뷰어의 **대상 슬롯**에 같은 SHA-256 지문의 **다른 파일**이 이미 있음"
 * = 한 파일을 두 칸에 넣은 것. ★ 2차 검수 findDuplicate(다른 사람·다른 자리 대조)와
 * 스코프가 정반대라 재사용하지 않는다 — 합치면 정상 재제출이 반려된다.
 * 판정 불가(해시·행 없음·쿼리 실패)는 전부 null = 중복 아님(fail-open).
 */
async function findSlotDuplicate({ sheetId, tabName, rowIndex, reviewerName, toSlot, fileHash, fileId } = {}) {
  if (!fileHash || rowIndex == null || rowIndex === '') return null;
  try {
    const { rows } = await _db().query(
      `SELECT file_id, file_name, uploaded_at FROM review_submissions
        WHERE file_hash = $1 AND slot_key = $2
          AND sheet_id = $3 AND tab_name = $4
          AND COALESCE(row_index, -1) = COALESCE($5::int, -1)
          AND COALESCE(reviewer_name, '') = COALESCE($6, '')
          AND file_id <> COALESCE($7, '')
        ORDER BY uploaded_at ASC NULLS LAST
        LIMIT 1`,
      [fileHash, toSlot, sheetId, tabName, rowIndex ?? null, reviewerName || '', fileId || null]
    );
    return rows[0] || null;
  } catch (e) {
    logger.warn(`[fileRoute] 중복 대조 실패(중복 아님 처리): ${e.message}`);
    return null;
  }
}

/* ── 폴더 해석 ─────────────────────────────────────────────────────── */

/** 시트 제목(캡처 폴더 자동 생성용) — review-upload 의 규칙과 동일(campaign_name → 시트 메타). */
async function _sheetTitleFor(sheetId, tabName) {
  try {
    const { rows } = await _db().query(
      `SELECT DISTINCT campaign_name FROM tab_configs
        WHERE sheet_id = $1 AND campaign_name IS NOT NULL AND campaign_name <> '' LIMIT 1`, [sheetId]);
    if (rows[0]?.campaign_name) return rows[0].campaign_name;
  } catch (_) {}
  try {
    const { getSpreadsheetMeta } = require('./sheets.service');
    const meta = await getSpreadsheetMeta(sheetId);
    if (meta && meta._spreadsheetTitle) return meta._spreadsheetTitle;
  } catch (_) {}
  return tabName;
}

/** 영수증 폴더로 옮긴 파일의 직접 공개 권한 제거 — 던지지 않는다(결정 433). */
async function _dropPublicLinks(driveService, fileId) {
  try {
    const rm = await driveService.removePublicLinks(fileId);
    if (rm && rm.failed) logger.warn(`[fileRoute] 영수증 폴더로 옮긴 파일 공개 권한 제거 실패: ${fileId}`);
  } catch (_) {}
}

/**
 * 이동 대상 폴더 ID.
 * @param {object} p { target: 'review'|'receipt'|'capture', sheetId, tabName,
 *                    reviewBaseFolderId(그 탭 [리뷰] 폴더 — review 대상에 필수),
 *                    receiptLabel(현금영수증 서브폴더명) }
 * @returns {string|null} 확보 실패 = null(이동하지 않음 — fail-closed)
 */
async function resolveTargetFolder({ target, sheetId, tabName, reviewBaseFolderId, receiptLabel } = {}) {
  const driveService = require('./drive.service');
  try {
    if (target === 'review') return reviewBaseFolderId || null;
    if (target === 'receipt') {
      if (!receiptLabel) return null;
      // 업체 화면에 URL이 내려가는 [리뷰]·[구매캡처] 아래에는 영수증을 두지 않는다.
      const rootFolderId = process.env.AI_REVIEW_FOLDER_ID || process.env.DRIVE_ROOT_FOLDER_ID;
      const f = await driveService.ensureReceiptFolderPath(rootFolderId, sheetId, tabName, receiptLabel);
      return f && f.id ? f.id : null;
    }
    if (target === 'capture') {
      // ① 연결된 캡처폴더 URL 우선
      try {
        const { rows } = await _db().query(
          'SELECT capture_folder_url FROM tab_configs WHERE sheet_id = $1 AND tab_name = $2 LIMIT 1',
          [sheetId, tabName]);
        const id = rows[0]?.capture_folder_url
          ? driveService.extractFolderIdFromUrl(rows[0].capture_folder_url) : null;
        if (id) return id;
      } catch (_) {}
      // ② 자동 생성(시트제목 → 탭명 → [구매캡처]) — image-upload 와 같은 idempotent 경로
      const rootFolderId = process.env.AI_REVIEW_FOLDER_ID || process.env.DRIVE_ROOT_FOLDER_ID;
      if (!rootFolderId) return null;
      const sheetTitle = await _sheetTitleFor(sheetId, tabName);
      const r = await driveService.ensureCaptureFolderPath(rootFolderId, sheetTitle, tabName);
      if (r && r.url) {
        try {
          await _db().query(
            'UPDATE tab_configs SET capture_folder_url = $1, updated_at = NOW() WHERE sheet_id = $2 AND tab_name = $3',
            [r.url, sheetId, tabName]);
        } catch (_) {}
      }
      return r && r.id ? r.id : null;
    }
  } catch (e) {
    logger.warn(`[fileRoute] 대상 폴더 확보 실패(이동 안 함): ${e.message}`);
  }
  return null;
}

/* ── 원장·대표 이미지 정합 ─────────────────────────────────────────── */

/** 업로드 직후 라우팅된 파일의 이동 이력 기록(INSERT 는 이미 최종 슬롯으로 됐다는 전제).
 *  091 미적용이면 warn 만 남기고 넘어간다(핫패스 보호). */
// 동시진행 주문의 파일 이동·되돌리기·자동분류 기록·중복 제거는 1차 운영에서 막는다(utils/dualPhase1).
const _phase1=()=>require('../utils/dualPhase1').phase1ManualResult();
async function markRouted(input={}){return withRouteMutation(input,(input,ctx)=>ctx.dual?_phase1():markRoutedCore(input,ctx));}
async function markRoutedCore({ fileId, fromSlot, by = 'auto:upload' } = {}) {
  try {
    await _db().query(
      `UPDATE review_submissions
          SET routed_from_slot = $2, routed_at = NOW(), routed_by = $3
        WHERE file_id = $1 AND COALESCE(slot_key, '') <> 'trashed'`, [fileId, fromSlot, by]);   // 삭제 이력을 덮지 않는다(결정 574)
  } catch (e) {
    logger.warn(`[fileRoute] 이동 이력 기록 실패(무시 — migration 091 확인): ${e.message}`);
  }
}

/**
 * 대표 리뷰 이미지(review_index.review_file_*, A-1) 재계산 — 라우팅으로 review 슬롯
 * 구성이 바뀐 행에서만 호출한다. 남은 review 슬롯 파일 중 최신을 대표로, 없으면 비움
 * (영수증이 대표 이미지로 남아 업체 뷰어에 나가는 것 방지).
 */
async function recomputePrimary({ sheetId, tabName, rowIndex, db } = {}) {
  if (!sheetId || !tabName || rowIndex == null) return { ok: false, error: 'target_required' };
  const q = db || _db();
  const review=require('./dualChannelReview.service');const target=await review.bundleTargetForRow(q,{sheetId,tabName,rowIndex});
  if(target){await review.recomputeBundleReviewStateInTx(q,target.orderSubmissionId);return {ok:true};}
  try {
    const { rows } = await q.query(
      `SELECT file_id, file_url, file_name, uploaded_at FROM review_submissions
        WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3 AND slot_key = 'review'
        ORDER BY uploaded_at DESC NULLS LAST`,
      [sheetId, tabName, rowIndex]);
    if (rows.length) {
      const p = rows[0];
      const updated = await q.query(
        `UPDATE review_index
            SET review_file_id = $1, review_file_url = $2, review_file_name = $3,
                review_file_count = $4, review_file_at = COALESCE($5, review_file_at)
          WHERE sheet_id = $6 AND tab_name = $7 AND row_index = $8`,
        [p.file_id, p.file_url, p.file_name, rows.length, p.uploaded_at, sheetId, tabName, rowIndex]);
      if (!updated.rowCount) throw new Error('review_index 대상 행을 찾을 수 없습니다.');
    } else {
      const updated = await q.query(
        `UPDATE review_index
            SET review_file_id = NULL, review_file_url = NULL, review_file_name = NULL,
                review_file_count = 0
          WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3`,
        [sheetId, tabName, rowIndex]);
      if (!updated.rowCount) throw new Error('review_index 대상 행을 찾을 수 없습니다.');
    }
    return { ok: true };
  } catch (e) {
    logger.warn(`[fileRoute] 대표 이미지 재계산 실패: ${e.message}`);
    return { ok: false, error: e.message };
  }
}

/* ── 알림(전부 best-effort) ────────────────────────────────────────── */
async function logRouteEvent({ eventType, severity = 'warn', resolved = false,
                               sheetId, tabName, reviewerName, message, context } = {}) {
  try {
    const { logReviewerEvent } = require('./reviewerEventLog.service');
    await logReviewerEvent({ eventType, severity, resolved, sheetId, tabName, reviewerName, message, context });
  } catch (e) {
    logger.warn(`[fileRoute] 알림 기록 실패(무시): ${e.message}`);
  }
}

/* ── 되돌리기 ─────────────────────────────────────────────────────── */

/** 탭 설정 + 리뷰타입 + [리뷰] 폴더 ID + 현금영수증 슬롯 키/라벨. */
async function _tabRouteCtx(sheetId, tabName) {
  const driveService = require('./drive.service');
  const { rows } = await _db().query(
    'SELECT folder_url, capture_slots, income_type FROM tab_configs WHERE sheet_id = $1 AND tab_name = $2 LIMIT 1',
    [sheetId, tabName]);
  const cfg = rows[0] || {};
  let reviewType = null;
  try { reviewType = await require('./reviewTypeContext.service').reviewTypeForTab({ sheetId, tabName }); } catch (_) {}
  let campaignCashReceipt = false;
  try {
    campaignCashReceipt = (await require('./cashReceiptContext.service')
      .cashReceiptRequiredForTab({ sheetId, tabName })) === true;
  } catch (_) {}
  const reviewBaseFolderId = cfg.folder_url ? driveService.extractFolderIdFromUrl(cfg.folder_url) : null;
  let receiptLabel = null;
  let receiptKey = null;
  try {
    const info = require('../utils/captureSlots')
      .cashReceiptSlotInfo(cfg.capture_slots, cfg.income_type, campaignCashReceipt, reviewType);
    receiptLabel = info.slot && info.slot.label;
    receiptKey = info.slot && info.slot.key;
  } catch (_) {}
  return {
    cfg, reviewType, campaignCashReceipt, reviewBaseFolderId,
    receiptLabel: receiptLabel || '현금영수증',
    receiptKey: receiptKey || 'receipt',
  };
}

/**
 * 자동 이동 되돌리기 — 파일을 원래 슬롯 폴더로 옮기고 원장 slot_key 를 원복한다.
 * 근거는 routed_from_slot 이력뿐(이력 없는 파일은 되돌릴 수 없다 = 오호출 안전).
 */
async function revertRoute(input={}){return withRouteMutation(input,(input,ctx)=>ctx.dual?_phase1():revertRouteCore(input));}
async function revertRouteCore({ fileId, by = 'revert' } = {}) {
  if (!fileId) return { ok: false, error: 'fileId가 필요합니다.' };
  const driveService = require('./drive.service');
  const { rows } = await _db().query(
    `SELECT sheet_id, tab_name, row_index, reviewer_name, slot_key, routed_from_slot
       FROM review_submissions WHERE file_id = $1 LIMIT 1`, [fileId]);
  const sub = rows[0];
  if (!sub) return { ok: false, error: '원장에 없는 파일입니다.' };
  if (!sub.routed_from_slot) return { ok: false, error: '자동 이동 이력이 없는 파일입니다.' };

  const ctx = await _tabRouteCtx(sub.sheet_id, sub.tab_name);
  const { isCashReceiptSlot } = require('../utils/captureSlots');
  const backTarget = isCashReceiptSlot(
    ctx.cfg.capture_slots,
    ctx.cfg.income_type,
    sub.routed_from_slot,
    ctx.reviewType,
    ctx.campaignCashReceipt,
  ) ? 'receipt' : 'review';
  const toFolderId = await resolveTargetFolder({
    target: backTarget, sheetId: sub.sheet_id, tabName: sub.tab_name,
    reviewBaseFolderId: ctx.reviewBaseFolderId, receiptLabel: ctx.receiptLabel,
  });
  if (!toFolderId) return { ok: false, error: '원래 폴더를 찾지 못했습니다(탭의 [리뷰] 폴더 연결을 확인하세요).' };

  // 현재 부모를 실제로 조회해 이동(멱등 — 이미 대상에 있으면 이동 생략)
  const cur = await driveService.getFileParents(fileId);
  if (cur.trashed) return { ok: false, error: '파일이 휴지통에 있습니다. Drive에서 먼저 복구해주세요.' };
  const parent = (cur.parents || [])[0] || null;
  if (parent !== toFolderId) await driveService.moveFile(fileId, toFolderId, parent);
  // ★★ 영수증 폴더로 돌아가는 파일은 리뷰 칸에 있던 동안 걸린 공개 권한을 걷는다(결정 433 · 실패는 기록만).
  if (backTarget === 'receipt') await _dropPublicLinks(driveService, fileId);

  if (backTarget === 'receipt') {
    const pendingChecks = JSON.stringify({
      receiptValidation: { verdict: 'warn', status: 'retry_pending', reason: 'receipt_route_revert' },
    });
    await _db().query(
      `WITH restored AS (
         UPDATE review_submissions
            SET slot_key = routed_from_slot, routed_from_slot = NULL, routed_at = NULL, routed_by = NULL
          WHERE file_id = $1
          RETURNING file_id, sheet_id, tab_name, row_index, reviewer_name, slot_key
       )
       INSERT INTO review_inspections
         (file_id, sheet_id, tab_name, row_index, reviewer_name, slot_key, status, checks,
          inspected_at, updated_at)
       SELECT file_id, sheet_id, tab_name, row_index, reviewer_name, slot_key,
              'pending', $2::jsonb, NOW(), NOW()
         FROM restored
       ON CONFLICT (file_id) DO UPDATE
         SET sheet_id = EXCLUDED.sheet_id, tab_name = EXCLUDED.tab_name,
             row_index = EXCLUDED.row_index, reviewer_name = EXCLUDED.reviewer_name,
             slot_key = EXCLUDED.slot_key, status = 'pending', checks = EXCLUDED.checks,
             resolution = NULL, resolved_at = NULL, resolved_by = NULL,
             attempts = 0, inspected_at = NOW(), updated_at = NOW()`,
      [fileId, pendingChecks]
    );
  } else {
    await _db().query(
      `WITH restored AS (
         UPDATE review_submissions
            SET slot_key = routed_from_slot, routed_from_slot = NULL, routed_at = NULL, routed_by = NULL
          WHERE file_id = $1
          RETURNING file_id, slot_key
       )
       UPDATE review_inspections i
          SET slot_key = restored.slot_key,
              checks = COALESCE(i.checks, '{}'::jsonb) - 'receiptValidation',
              status = 'pending', resolution = NULL, resolved_at = NULL, resolved_by = NULL,
              attempts = 0, updated_at = NOW()
         FROM restored
        WHERE i.file_id = restored.file_id`, [fileId]);
  }
  await recomputePrimary({ sheetId: sub.sheet_id, tabName: sub.tab_name, rowIndex: sub.row_index });
  let reinspection = null;
  if (backTarget === 'receipt') {
    try { reinspection = await require('./reviewInspect.service').reinspectReceiptFile({ fileId }); }
    catch (_) { reinspection = { ok: false, pending: true, error: '영수증 재검수를 대기열에 남겼습니다.' }; }
  }
  // 이 파일로 열린 자동 이동 알림은 원인이 사라졌으니 함께 닫는다
  try {
    await _db().query(
      `UPDATE reviewer_event_logs SET resolved_at = NOW(), resolved_by = $2
        WHERE event_type = 'capture_routed' AND resolved_at IS NULL AND context->>'fileId' = $1`,
      [fileId, by]);
  } catch (_) {}
  await logRouteEvent({
    eventType: 'capture_route_reverted', severity: 'info', resolved: true,
    sheetId: sub.sheet_id, tabName: sub.tab_name, reviewerName: sub.reviewer_name,
    message: `자동 이동을 되돌렸습니다 — ${routeSlotLabel(sub.slot_key)} → ${routeSlotLabel(sub.routed_from_slot)} (${by})`,
    context: { fileId, from: sub.slot_key, to: sub.routed_from_slot, row: String(sub.row_index ?? '') },
  });
  return { ok: true, fileId, restoredSlot: sub.routed_from_slot,
    ...(backTarget === 'receipt' ? { reinspection } : {}) };
}

/** 리뷰웹시스템[3버전] 로그의 capture_routed 알림 1건에서 되돌리기. */
async function revertRouteFromEvent({ id, by = 'revert' } = {}) {
  if (!id) return { ok: false, error: 'id가 필요합니다.' };
  const { rows } = await _db().query(
    `SELECT id, event_type, context FROM reviewer_event_logs WHERE id = $1 LIMIT 1`, [id]);
  const ev = rows[0];
  if (!ev || ev.event_type !== 'capture_routed') return { ok: false, error: '자동 이동 알림이 아닙니다.' };
  const fileId = ev.context && ev.context.fileId;
  if (!fileId) return { ok: false, error: '알림에 파일 정보가 없습니다.' };
  const out = await revertRoute({ fileId, by });
  if (out.ok) {
    try {
      await _db().query(
        `UPDATE reviewer_event_logs SET resolved_at = NOW(), resolved_by = $2
          WHERE id = $1 AND resolved_at IS NULL`, [id, by]);
    } catch (_) {}
  }
  return out;
}

async function _recordRouteMove({ fileId, targetSlot, routedBy, receipt = false, requireUnrouted = false } = {}) {
  if (!receipt) {
    return _db().query(
      `WITH moved AS (
         UPDATE review_submissions
            SET routed_from_slot = COALESCE(routed_from_slot, slot_key), slot_key = $2,
                routed_at = NOW(), routed_by = $3
          WHERE file_id = $1${requireUnrouted ? ' AND routed_from_slot IS NULL' : ''}
          RETURNING file_id, slot_key
       )
       UPDATE review_inspections i
          SET slot_key = moved.slot_key,
              checks = COALESCE(i.checks, '{}'::jsonb) - 'receiptValidation',
              status = 'pending', resolution = NULL, resolved_at = NULL, resolved_by = NULL,
              attempts = 0, updated_at = NOW()
         FROM moved
        WHERE i.file_id = moved.file_id`,
      [fileId, targetSlot, routedBy]
    );
  }
  // 영수증 칸 이동과 기존 일반 검수 무효화는 한 SQL 문으로 묶는다. 둘 사이에 입금 요청이
  // 끼어도 예전 resolution='ok'가 새 영수증 제출의 승인으로 재사용될 수 없다.
  const pendingChecks = JSON.stringify({
    receiptValidation: { verdict: 'warn', status: 'retry_pending', reason: 'receipt_route' },
  });
  return _db().query(
    `WITH moved AS (
       UPDATE review_submissions
          SET routed_from_slot = COALESCE(routed_from_slot, slot_key), slot_key = $2,
              routed_at = NOW(), routed_by = $3
        WHERE file_id = $1${requireUnrouted ? ' AND routed_from_slot IS NULL' : ''}
        RETURNING file_id, sheet_id, tab_name, row_index, reviewer_name, slot_key
     )
     INSERT INTO review_inspections
       (file_id, sheet_id, tab_name, row_index, reviewer_name, slot_key, status, checks,
        inspected_at, updated_at)
     SELECT file_id, sheet_id, tab_name, row_index, reviewer_name, slot_key,
            'pending', $4::jsonb, NOW(), NOW()
       FROM moved
     ON CONFLICT (file_id) DO UPDATE
       SET sheet_id = EXCLUDED.sheet_id, tab_name = EXCLUDED.tab_name,
           row_index = EXCLUDED.row_index, reviewer_name = EXCLUDED.reviewer_name,
           slot_key = EXCLUDED.slot_key, status = 'pending', checks = EXCLUDED.checks,
           resolution = NULL, resolved_at = NULL, resolved_by = NULL,
           attempts = 0, inspected_at = NOW(), updated_at = NOW()`,
    [fileId, targetSlot, routedBy, pendingChecks]
  );
}

/* (소급 정리 스윕 sweepTab — 8/5 이후 실시간 자동 분류로 대체, 9월 0 → 2026-09-29 제거 · 결정 186 67번) */

/* ── 수동 분류(이동) — 검수 화면에서 사람이 대상 칸을 직접 고른다 ──────────
 * 자동 이동과 **같은 실행부**(폴더 해석·이동·원장·대표 이미지·로그)를 타므로 결과 상태가
 * 동일하고, 기존 [↩ 원위치](revertRoute)로 똑같이 되돌릴 수 있다(이동 규칙 사본 0).
 * ★ 사람이 판단하므로 AI 확신도 게이트·예시 등록 게이트는 적용하지 않는다(그 게이트들은
 *   자동 이동의 오판 방어 장치다). AUTO_FILE_ROUTE 모드와도 무관하게 동작한다(off/dry
 *   여도 사람 이동은 가능해야 백로그를 치운다).
 * ★ 대상 칸에 같은 지문 파일이 이미 있으면 **휴지통이 아니라 거부** — 자동과 달리 사람이
 *   보고 정리한다(수동 경로에서의 파일 삭제는 두지 않는다).
 */
const MANUAL_ROUTE_TARGETS = { review: 'review', receipt: 'receipt', order_capture: 'capture' };

async function manualRoute(input={}){return withRouteMutation(input,(input,ctx)=>ctx.dual?_phase1():manualRouteCore(input));}
async function manualRouteCore({ fileId, target, by = '' } = {}) {
  if (!fileId) return { ok: false, error: 'fileId가 필요합니다.' };
  const t = String(target || '');
  if (!MANUAL_ROUTE_TARGETS[t]) return { ok: false, error: '알 수 없는 이동 대상입니다.' };
  const driveService = require('./drive.service');

  let sub;
  try {
    const { rows } = await _db().query(
      `SELECT file_id, file_name, sheet_id, tab_name, row_index, reviewer_name, slot_key, file_hash
         FROM review_submissions WHERE file_id = $1 LIMIT 1`, [fileId]);
    sub = rows[0];
  } catch (e) { return { ok: false, error: `원장 조회 실패: ${e.message}` }; }
  if (!sub) return { ok: false, error: '원장에 없는 파일이라 이동할 수 없습니다.' };
  const ctx = await _tabRouteCtx(sub.sheet_id, sub.tab_name);
  // UI/API target='receipt'는 폴더 종류이다. 원장에는 캠페인에 설정된 실제 슬롯 키
  // (e.g. slot2)를 써야 중복 판정과 입금 자격 검사가 같은 제출물을 본다.
  const targetSlot = t === 'receipt' ? ctx.receiptKey : t;
  const targetLabel = t === 'receipt' ? ctx.receiptLabel : routeSlotLabel(targetSlot);
  if (sub.slot_key === targetSlot) return { ok: false, error: '이미 그 칸에 있는 파일입니다.' };
  if ((t === 'review' || t === 'receipt') && !ctx.reviewBaseFolderId) {
    return { ok: false, error: '이 탭에 [리뷰] 폴더가 연결돼 있지 않아 이동할 수 없습니다.' };
  }
  const dup = await findSlotDuplicate({
    sheetId: sub.sheet_id, tabName: sub.tab_name, rowIndex: sub.row_index,
    reviewerName: sub.reviewer_name, toSlot: targetSlot, fileHash: sub.file_hash, fileId,
  });
  if (dup) return { ok: false, error: '대상 칸에 같은 파일이 이미 있습니다 — 이동 대신 기존 파일을 확인해 주세요.' };

  const toFolderId = await resolveTargetFolder({
    target: MANUAL_ROUTE_TARGETS[t], sheetId: sub.sheet_id, tabName: sub.tab_name,
    reviewBaseFolderId: ctx.reviewBaseFolderId, receiptLabel: ctx.receiptLabel,
  });
  if (!toFolderId) return { ok: false, error: '대상 폴더를 확보하지 못했습니다.' };

  try {
    const cur = await driveService.getFileParents(fileId);
    const parent = (cur.parents || [])[0] || null;
    if (parent !== toFolderId) await driveService.moveFile(fileId, toFolderId, parent);
  } catch (e) { return { ok: false, error: `Drive 이동 실패: ${e.message}` }; }
  // ★★ 영수증 칸으로 옮긴 파일은 리뷰 칸에서 걸린 공개 권한을 걷는다(결정 433 · 실패는 기록만).
  if (MANUAL_ROUTE_TARGETS[t] === 'receipt') await _dropPublicLinks(driveService, fileId);

  // ★ routed_from_slot 은 COALESCE — 자동 이동 뒤 사람이 다시 옮겨도 **최초 출처**를 보존해
  //   되돌리기가 항상 원래 칸으로 간다.
  await _recordRouteMove({
    fileId, targetSlot, routedBy: 'manual:' + (by || 'admin'), receipt: t === 'receipt',
  });
  await recomputePrimary({ sheetId: sub.sheet_id, tabName: sub.tab_name, rowIndex: sub.row_index });
  await logRouteEvent({
    eventType: 'capture_routed', severity: 'warn', resolved: true,   // 사람이 한 행동 — 알림으로 쌓지 않는다
    sheetId: sub.sheet_id, tabName: sub.tab_name, reviewerName: sub.reviewer_name,
    message: `${sub.reviewer_name || '리뷰어'}님의 ${sub.row_index != null ? sub.row_index + '행 ' : ''}` +
      `${routeSlotLabel(sub.slot_key)} 캡처를 ${by || '관리자'}님이 ${targetLabel} 폴더로 수동 분류했습니다.`,
    context: { fileId, from: sub.slot_key, to: targetSlot, row: String(sub.row_index ?? ''), manual: true },
  });
  return { ok: true, from: sub.slot_key, to: targetSlot, sheetId: sub.sheet_id, tabName: sub.tab_name, rowIndex: sub.row_index };
}

/**
 * 중복파일 수동 제거 — 검수의 duplicate fail 근거가 있는 파일만, **나중 제출본을 휴지통**으로
 * 보내고 이전 제출본을 보존한다(자동 중복 반려와 같은 결말 — 사람이 확인 후 실행하는 판만 다르다).
 * ★ 근거(matchFileId) 없는 파일은 거부 — 제거 버튼이 안 보이는 유형을 API 직접 호출로 지우는 것 차단.
 * ★ 휴지통(trashFiles)만 — 영구삭제 API 금지(30일 복구창). 수동 경로에도 예외 없다.
 */
async function dedupManual(input={}){return withRouteMutation(input,(input,ctx)=>ctx.dual?_phase1():dedupManualCore(input,ctx),{duplicate:true});}
async function dedupManualCore({ fileId, by = '' } = {}) {
  if (!fileId) return { ok: false, error: 'fileId가 필요합니다.' };
  const driveService = require('./drive.service');
  let sub, insp;
  try {
    const r1 = await _db().query(
      `SELECT file_id, file_name, sheet_id, tab_name, row_index, reviewer_name, slot_key
         FROM review_submissions WHERE file_id = $1 LIMIT 1`, [fileId]);
    sub = r1.rows[0];
    const r2 = await _db().query(
      'SELECT checks FROM review_inspections WHERE file_id = $1 LIMIT 1', [fileId]);
    insp = r2.rows[0];
  } catch (e) { return { ok: false, error: `조회 실패: ${e.message}` }; }
  if (!sub) return { ok: false, error: '원장에 없는 파일이라 제거할 수 없습니다.' };
  if (sub.slot_key === 'trashed') return { ok: false, error: '이미 제거된 파일입니다.' };
  const dup = insp && insp.checks && insp.checks.duplicate;
  // ★ 근거는 **같은 지문의 기존 제출이 실제로 있는가**(matchFileId) 하나다 — 심각도(fail/warn)는
  //   "한 캡처에 여러 리뷰" 완화로 갈릴 수 있으므로 게이트로 쓰지 않는다(사람이 보고 누르는 버튼).
  //   근거 없는 파일은 여전히 거부(버튼 없는 유형의 API 직접 호출 차단).
  if (!dup || !['fail', 'warn'].includes(dup.verdict) || !dup.matchFileId) {
    return { ok: false, error: '중복 근거(같은 지문의 기존 제출)가 없는 파일이라 제거할 수 없습니다.' };
  }
  try {
    await driveService.trashFiles([{ id: fileId, name: sub.file_name || fileId }]);
  } catch (e) { return { ok: false, error: `휴지통 이동 실패: ${e.message}` }; }
  await _db().query(
    `UPDATE review_submissions
        SET routed_from_slot = COALESCE(routed_from_slot, slot_key), slot_key = 'trashed',
            routed_at = NOW(), routed_by = $2
      WHERE file_id = $1`, [fileId, 'dedup:' + (by || 'admin')]);
  await recomputePrimary({ sheetId: sub.sheet_id, tabName: sub.tab_name, rowIndex: sub.row_index });
  await logRouteEvent({
    eventType: 'capture_dup_rejected', severity: 'warn', resolved: true,   // 사람이 한 행동 — 알림으로 쌓지 않는다
    sheetId: sub.sheet_id, tabName: sub.tab_name, reviewerName: sub.reviewer_name,
    message: `${sub.reviewer_name || '리뷰어'}님의 ${sub.row_index != null ? sub.row_index + '행 ' : ''}` +
      `${routeSlotLabel(sub.slot_key)} 캡처(중복 제출)를 ${by || '관리자'}님이 휴지통으로 제거했습니다(이전 제출본 보존 · 30일 복구 가능).`,
    context: { fileId, matchFileId: dup.matchFileId, from: sub.slot_key, manual: true },
  });
  return { ok: true, matchFileId: dup.matchFileId };
}

/**
 * 자동분류 정확도 관측 — 사람의 수동 분류(routed_by='manual:*')를 정답으로 놓고,
 * AI 관측 계획(capture_route_plan — dry 모드가 기록)과 대조한다.
 * match(AI도 같은 판단) / miss(AI는 못 잡음) / differ(AI가 다르게 판단).
 * ★ 읽기 전용·저장 없음 — auto 전환·임계값 조정의 판단 재료일 뿐 자동으로 아무것도 바꾸지 않는다.
 */
async function routeAccuracyStats({ days = 30 } = {}) {
  const d = Math.max(1, Math.min(Number(days) || 30, 90));
  try {
    const { rows } = await _db().query(
      `SELECT s.file_id, s.slot_key AS manual_to,
              (SELECT e.context->>'to' FROM reviewer_event_logs e
                WHERE e.event_type = 'capture_route_plan' AND e.context->>'fileId' = s.file_id
                ORDER BY e.created_at DESC LIMIT 1) AS plan_to
         FROM review_submissions s
        WHERE s.routed_by LIKE 'manual:%'
          AND s.routed_at > NOW() - ($1 || ' days')::interval`,
      [d]);
    let match = 0, miss = 0, differ = 0;
    for (const r of rows) {
      if (!r.plan_to) miss++;
      else if (r.plan_to === r.manual_to) match++;
      else differ++;
    }
    return { ok: true, days: d, total: rows.length, match, miss, differ };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

module.exports = {
  findSlotDuplicate, resolveTargetFolder, markRouted, recomputePrimary,
  logRouteEvent, revertRoute, revertRouteFromEvent,
  manualRoute, dedupManual, routeAccuracyStats,
  routeMode, rejectEnabled,
  __setPoolForTest,
};
