'use strict';

/**
 * 입금 금액이 보는 "현재 작업보드 표시값"의 단일 출처.
 *
 * 작업보드 표는 campaign_participants.row_json 위에 participant_edits를
 * 물리행(manual) -> 현재 앵커(order/manual/identity) 순서로 합성한다.
 * 입금관리도 같은 합성을 거쳐야 관리자 셀 편집이 주문 원장 금액에 가려지지 않는다.
 */
const { extractAmountNumber, isAmountCandidateHeader, EXACT_KEYS } = require('../utils/paymentAmount');

function _key(row) {
  return [String(row && row.sheetId || ''), String(row && row.tabName || ''), Number(row && row.rowIndex)].join('\t');
}

/* ★ 결정 411 — 예약리뷰 입금은 그 줄의 「예약번호」 칸(예약내역 제출의 흔적)도 작업보드 표시값으로 본다.
     금액 칸과 같은 합성(물리값 + 편집 덧씌움)을 타야 직원이 작업보드에서 적은 예약번호가 입금 판정에 보인다.
     ★ 금액 판정(extractAmountNumber·「편집됨」 표시)에는 섞지 않는다 — 금액 칸만 센다(아래 edited). */
const CARRIED_TEXT_HEADERS = new Set([require('../utils/worktablePlan').BOOKING_NUMBER_HEADER]);

function _columnEdits(value, { carry = false } = {}) {
  const out = {};
  if (!value || typeof value !== 'object') return out;
  for (const [field, cellValue] of Object.entries(value)) {
    if (!String(field).startsWith('col:')) continue;
    const header = String(field).slice(4);
    if (isAmountCandidateHeader(header) || (carry && CARRIED_TEXT_HEADERS.has(header))) out[header] = cellValue == null ? '' : cellValue;
  }
  return out;
}

function resolveDisplayedAmount({ fallbackRowJson, participantRowJson, manualEdits, anchorEdits, ambiguous = false } = {}) {
  const physical = participantRowJson && typeof participantRowJson === 'object'
    ? participantRowJson
    : (fallbackRowJson && typeof fallbackRowJson === 'object' ? fallbackRowJson : {});
  // 작업보드와 동일하게 현재 order/identity 앵커가 여러 활성 행을 가리키면
  // 현재 앵커뿐 아니라 과거 물리행(manual) 편집도 전부 숨긴다.
  const manual = ambiguous ? {} : _columnEdits(manualEdits);
  const current = ambiguous ? {} : _columnEdits(anchorEdits);
  const merged = { ...physical, ...(ambiguous ? {} : _columnEdits(manualEdits, { carry: true })), ...(ambiguous ? {} : _columnEdits(anchorEdits, { carry: true })) };
  const amount = extractAmountNumber(merged);
  const edited = Object.keys(manual).length > 0 || Object.keys(current).length > 0;
  return { amount, source: amount ? (edited ? 'workboard_edit' : 'workboard') : null, rowJson: merged };
}

/**
 * 여러 작업보드 행의 현재 표시금액을 한 번에 읽는다.
 * 반환 Map 키: sheetId\ttabName\trowIndex
 */
async function loadWorkboardAmounts(db, targetRows) {
  const targets = (Array.isArray(targetRows) ? targetRows : [])
    .filter(row => row && row.sheetId && row.tabName && Number.isInteger(Number(row.rowIndex)))
    .map(row => ({
      sheetId: String(row.sheetId), tabName: String(row.tabName), rowIndex: Number(row.rowIndex),
      fallbackRowJson: row.rowJson && typeof row.rowJson === 'object' ? row.rowJson : {},
    }));
  const out = new Map();
  for (const target of targets) out.set(_key(target), resolveDisplayedAmount({ fallbackRowJson: target.fallbackRowJson }));
  if (!targets.length) return out;

  /* 결정 562 — order_counts·identity_counts 는 **2줄 이상인 앵커만** 담는다(수천 줄짜리 개수 표를 줄마다 맞춰 보면 3초).
       그래서 개수 표에 없으면 1이다(COALESCE(.., 1)). 0일 수는 없다 — 그 앵커를 가진 줄 = 고른 줄 자신이
       살아 있고(active) 지워지지 않았으며 같은 작업에 있어서, 언제나 자기 자신 1줄은 세어진다.
       HAVING 을 떼지 말 것. 반대로 「2줄 이상」 판정(COALESCE(.., 0) > 1)은 그대로다. */
  const { rows } = await db.query(
    `WITH targets AS (
       SELECT * FROM jsonb_to_recordset($1::jsonb)
         AS x("sheetId" text, "tabName" text, "rowIndex" integer)
     ), selected AS (
       SELECT t."sheetId", t."tabName", t."rowIndex",
              cp.id, cp.row_json, cp.order_submission_id, cp.source, cp.identity_key
         FROM targets t
         LEFT JOIN LATERAL (
           SELECT cp.id, cp.row_json, cp.order_submission_id, cp.source, cp.identity_key
             FROM campaign_participants cp
            WHERE cp.sheet_id = t."sheetId" AND cp.tab_name = t."tabName" AND cp.seq = t."rowIndex"
              AND cp.deleted_at IS NULL AND cp.active = TRUE
            ORDER BY cp.updated_at DESC, cp.id DESC LIMIT 1
         ) cp ON TRUE
     ), target_works AS (
       SELECT DISTINCT "sheetId", "tabName" FROM targets
     ), order_counts AS (
       SELECT same_cp.sheet_id, same_cp.tab_name, same_cp.order_submission_id, COUNT(*) AS n
         FROM campaign_participants same_cp
         JOIN target_works w
           ON w."sheetId" = same_cp.sheet_id AND w."tabName" = same_cp.tab_name
        WHERE same_cp.deleted_at IS NULL AND same_cp.active = TRUE AND same_cp.order_submission_id IS NOT NULL
        GROUP BY same_cp.sheet_id, same_cp.tab_name, same_cp.order_submission_id
       HAVING COUNT(*) > 1
     ), identity_counts AS (
       SELECT same_cp.sheet_id, same_cp.tab_name, same_cp.identity_key, COUNT(*) AS n
         FROM campaign_participants same_cp
         JOIN target_works w
           ON w."sheetId" = same_cp.sheet_id AND w."tabName" = same_cp.tab_name
        WHERE same_cp.deleted_at IS NULL AND same_cp.active = TRUE AND NULLIF(same_cp.identity_key, '') IS NOT NULL
        GROUP BY same_cp.sheet_id, same_cp.tab_name, same_cp.identity_key
       HAVING COUNT(*) > 1
     )
     SELECT cp."sheetId", cp."tabName", cp."rowIndex",
            cp.row_json AS "participantRowJson",
            CASE
              WHEN cp.order_submission_id IS NOT NULL THEN
                COALESCE(oc.n, 0) > 1
              WHEN cp.source IS DISTINCT FROM 'manual' AND NULLIF(cp.identity_key, '') IS NOT NULL THEN
                COALESCE(ic.n, 0) > 1
              ELSE FALSE
            END AS "ambiguous",
            COALESCE((
              SELECT jsonb_object_agg(pe.field,
                       CASE WHEN pe.kind = 'bool' THEN to_jsonb(pe.value_bool) ELSE to_jsonb(pe.value_text) END)
                FROM participant_edits pe
               WHERE pe.sheet_id = cp."sheetId" AND pe.tab_name = cp."tabName"
                 AND pe.anchor_type = 'manual' AND pe.anchor_value = cp.id::text
                 AND pe.reverted_at IS NULL AND pe.field LIKE 'col:%'
            ), '{}'::jsonb) AS "manualEdits",
            COALESCE((
              SELECT jsonb_object_agg(pe.field,
                       CASE WHEN pe.kind = 'bool' THEN to_jsonb(pe.value_bool) ELSE to_jsonb(pe.value_text) END)
                FROM participant_edits pe
               WHERE pe.sheet_id = cp."sheetId" AND pe.tab_name = cp."tabName"
                 AND pe.reverted_at IS NULL AND pe.field LIKE 'col:%'
                 AND pe.anchor_type = CASE
                       WHEN cp.order_submission_id IS NOT NULL THEN 'order'
                       WHEN cp.source = 'manual' THEN 'manual'
                       WHEN NULLIF(cp.identity_key, '') IS NOT NULL THEN 'identity'
                       ELSE 'manual' END
                 AND pe.anchor_value = CASE
                       WHEN cp.order_submission_id IS NOT NULL THEN cp.order_submission_id::text
                       WHEN cp.source = 'manual' THEN cp.id::text
                       WHEN NULLIF(cp.identity_key, '') IS NOT NULL THEN cp.identity_key
                       ELSE cp.id::text END
                 AND (
                   cp.order_submission_id IS NULL
                   OR COALESCE(oc.n, 1) = 1
                 )
                 AND (
                   cp.order_submission_id IS NOT NULL OR cp.source = 'manual' OR NULLIF(cp.identity_key, '') IS NULL
                   OR COALESCE(ic.n, 1) = 1
                 )
            ), '{}'::jsonb) AS "anchorEdits"
       FROM selected cp
       LEFT JOIN order_counts oc
         ON oc.sheet_id = cp."sheetId" AND oc.tab_name = cp."tabName"
        AND oc.order_submission_id = cp.order_submission_id
       LEFT JOIN identity_counts ic
         ON ic.sheet_id = cp."sheetId" AND ic.tab_name = cp."tabName"
        AND ic.identity_key = cp.identity_key`,
    [JSON.stringify(targets.map(({ sheetId, tabName, rowIndex }) => ({ sheetId, tabName, rowIndex })))]
  );

  const fallbackByKey = new Map(targets.map(row => [_key(row), row.fallbackRowJson]));
  for (const row of rows) {
    out.set(_key(row), resolveDisplayedAmount({
      fallbackRowJson: fallbackByKey.get(_key(row)),
      participantRowJson: row.participantRowJson,
      manualEdits: row.manualEdits,
      anchorEdits: row.anchorEdits,
      ambiguous: row.ambiguous === true,
    }));
  }
  return out;
}

/** 현재 입금 후보가 속한 작업들의 제출완료 행 전체를 이상금액 비교 모집단으로 읽는다. */
async function loadWorkboardAmountPopulation(db, works) {
  const unique = [...new Map((works || []).filter(x => x && x.sheetId && x.tabName)
    .map(x => [String(x.sheetId) + '\t' + String(x.tabName), { sheetId: String(x.sheetId), tabName: String(x.tabName) }])).values()];
  if (!unique.length) return [];
  const { rows } = await db.query(
    `WITH works AS (
       SELECT * FROM jsonb_to_recordset($1::jsonb) AS x("sheetId" text, "tabName" text)
     )
     SELECT ri.sheet_id AS "sheetId", ri.tab_name AS "tabName", ri.row_index AS "rowIndex",
            (SELECT jsonb_object_agg(kv.key, kv.value)
               FROM jsonb_each_text(COALESCE(ri.row_json, '{}'::jsonb)) kv
              WHERE replace(kv.key, ' ', '') LIKE '%금액%'
                 OR replace(kv.key, ' ', '') = ANY($2)) AS "rowJson"
       FROM review_index ri
       JOIN works w ON w."sheetId" = ri.sheet_id AND w."tabName" = ri.tab_name
      WHERE ri.is_submitted = TRUE AND ri.row_index IS NOT NULL
      ORDER BY ri.sheet_id, ri.tab_name, ri.row_index
      LIMIT 10000`,
    [JSON.stringify(unique), EXACT_KEYS]
  );
  const amounts = await loadWorkboardAmounts(db, rows);
  return rows.map(row => ({
    sheetId: row.sheetId, tabName: row.tabName, rowIndex: row.rowIndex,
    productPrice: Number((amounts.get(_key(row)) || {}).amount || 0),
  })).filter(row => row.productPrice > 0);
}

module.exports = { loadWorkboardAmounts, loadWorkboardAmountPopulation, resolveDisplayedAmount, workboardAmountKey: _key };
