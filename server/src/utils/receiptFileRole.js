'use strict';
/**
 * receiptFileRole.js — 작업보드가 「이 파일은 영수증」이라 부르는 판정의 **단일 출처** (결정 574).
 *
 * 작업보드 사진(`trackB.reviewImagesForTab`)과 리뷰 삭제(`reviewCaptureDelete.service`)가 같이 쓴다:
 * 보드가 영수증 자리에 보여 주는 파일은 지우지 않고, 리뷰로 보여 주는 파일은 지운다. 사본을 두면 영수증이 리뷰와 함께 지워진다.
 */

/** 판정에 쓰는 검수 증거 칸 — 별칭 `ri` = review_inspections(LEFT JOIN). 두 조회가 같은 칸을 읽는다. */
const RECEIPT_EVIDENCE_COLUMNS = `(COALESCE(ri.checks, '{}'::jsonb) ? 'receiptValidation'
                 OR ri.checks->'format'->>'kind' = 'receipt') AS receipt_evidence,
               (COALESCE(ri.checks, '{}'::jsonb) ? 'receiptValidation') AS receipt_validation,
               COALESCE(ri.checks->'format'->>'kind', '') AS inspection_kind,
               COALESCE(ri.status, '') AS inspection_status, COALESCE(ri.resolution, '') AS resolution`;

/** 위 칸을 읽은 조회 줄 → 증거. */
function receiptEvidenceOf(row) {
  return {
    receiptEvidence: row.receipt_evidence === true,
    receiptValidation: row.receipt_validation === true,
    inspectionKind: row.inspection_kind,
    inspectionStatus: row.inspection_status,
    resolution: row.resolution,
  };
}

/**
 * @param {string|null} slotKey        원장의 칸(없으면 'review')
 * @param {object}      evidence       `receiptEvidenceOf` 결과(원장에 없는 파일은 빈 객체)
 * @param {string}      receiptSlotKey 그 작업의 현금영수증 칸 키(칸이 없으면 'receipt')
 */
function isReceiptFile(slotKey, evidence = {}, receiptSlotKey = 'receipt') {
  const slot = String(slotKey || 'review');
  // 리뷰 슬롯의 AI 오판을 담당자가 정상으로 확정했다면 format.kind='receipt' 흔적만으로
  // 영수증 취급하지 않는다. 영수증 전용 receiptValidation 증거와 실제 영수증 슬롯은 그대로 우선한다.
  const approvedReview = slot === 'review'
    && evidence.inspectionStatus === 'resolved' && evidence.resolution === 'ok'
    && evidence.receiptValidation !== true;
  // 현재 탭 설정은 나중에 바뀐 수 있다. 제출 파일에 남은 검수 증거를 같이 보지
  // 않으면 과거 slot2 영수증이 일반 이미지로 외부 응답에 노출될 수 있다.
  return evidence.receiptValidation === true
    || (!approvedReview && (evidence.receiptEvidence === true || String(evidence.inspectionKind || '') === 'receipt'))
    || slot === receiptSlotKey || slot === 'receipt' || slot === 'cash_receipt';
}

module.exports = { RECEIPT_EVIDENCE_COLUMNS, receiptEvidenceOf, isReceiptFile };
