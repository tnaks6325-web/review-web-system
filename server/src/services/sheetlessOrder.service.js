/**
 * sheetlessOrder.service.js — 무시트 주문 "즉시 완결" (탈 구글시트 W2)
 *
 * ═══════════════════════════════════════════════════════════════════════
 * ★★ 하는 일 = **구매양식 제출을 시트가 아니라 작업표에 기록한다**
 *
 *   시트 경로 : 원장 INSERT → 행 배정 → `order_append` 큐 → (몇 초~분) → 구글시트 기록 → written
 *   무시트    : 원장 INSERT → 행 배정 → **작업표에 바로 기록 + 장부 재생성** → written (같은 요청 안)
 *
 *   그래서 "즉시 완결" — 큐·재시도·사후검증(시트 대조)이 통째로 필요 없어진다.
 *   최종점검 문서가 지적한 "시트 없음 종결 상태 부재 → reconcile 헛돌기 + 알림 도배"의 해소다.
 *
 * ★★ **`mirror_status` 값은 그대로 `'written'`**(새 상태를 만들지 않는다). 이유:
 *   'written' 은 이미 **종결 상태**이고 소비처가 여럿(reconcile 제외 · 배치 스케줄러 제외 ·
 *   미반영 알림 제외 · Track B 금액 집계 · 교체요청 자동해결)이다. 새 값을 만들면 그 목록을
 *   전부 훑어야 하고 **한 곳만 놓쳐도 무시트 주문이 조용히 "미완결"로 취급**된다.
 *   대신 **시트를 실제로 읽어 대조하는 경로**(written 사후검증)에서만 무시트 탭을 제외한다.
 *
 * ★★ 매핑 사본 0 — 어느 칸에 무엇을 쓸지는 `mapOrderToSheetRow`(orderLedger 단일 출처)가 정한다.
 *   여기서 키워드 규칙을 다시 만들면 "시트 작업과 무시트 작업이 서로 다른 칸에 쓰는" 사고가 난다.
 *
 * ★★ 옵션 칸 blank-only 유지 — 시트 경로의 `filterOptionWritesBlankOnly` 와 **같은 규율**로
 *   작업표의 기존 옵션 값(관리자 작업지시 '텍스트'·'포토리뷰')을 덮지 않는다.
 *   판정 열은 `optionWriteColumns`(매퍼 파생) — `optionColIndexes`(헤더에 '옵션' 포함)를 쓰면
 *   `옵션금액`(=결제금액)·`비고(옵션확인)` 을 오분류해 금액·비고가 조용히 사라진다.
 *
 * ★ 구글 API 호출 0(회귀가드가 고정). 쓰기 표면 = `campaign_participants` + 장부 3권 + 주문 원장.
 * ═══════════════════════════════════════════════════════════════════════
 */
'use strict';

const { logger } = require('../utils/logger');
const { tableOrderNumSql } = require('../utils/tableOrderNum');
// ★ 빈 줄 판정 단일 출처 — 결정 324 사전 확인(workboardNoSlot)도 같은 함수를 쓴다(사본 금지).
const { openSlotRowSql } = require('../utils/worktableOpenSlot');
const pool = require('../db/pool');

let _pool = null;
function getPool() { return _pool || pool; }
function __setPoolForTest(p) { _pool = p; }

/** 연락처 → 뒤 8자리(검색·행배정 신원키와 같은 규칙) */
function _phone8(v) {
  const d = String(v || '').replace(/\D/g, '');
  return d.length >= 8 ? d.slice(-8) : '';
}
// 중복 판정 키 정규화 — SQL 쪽 regexp_replace(…, '[^0-9]', '', 'g') 와 **같은 규칙**이어야 한다.
//   ★ SQL 은 JS 템플릿 문자열 안이라 `'\D'` 를 쓰면 백슬래시가 사라져 'D'(글자 D만 지움)가 된다 — 숫자만 남기기는 `'[^0-9]'` 로 쓴다(2026-11-04).
function _digits(v) { return String(v == null ? '' : v).replace(/\D/g, ''); }

/*
 * 작업표 정원을 넘겨 줄을 만들 수 있는 경우.
 *
 * 외부모집 수동제출은 이미 외부에서 구매가 확정된 건을 사후 기록하는 흐름이라, 준비된
 * 슬롯이 모두 찬 경우에도 실제 주문 행 하나를 남길 필요가 있다. 여기에 더해 최근 48시간 내
 * `workboard_apply` 큐 자체가 누락돼 복구기가 다시 넣은 일반 구매 주문과, 서버가 홀드를
 * `submitted`로 확정한 참여형 구매도 이미 결제가 끝난 원장이다. 이 경우에만 복구 표식 또는
 * 캠페인 확정 상태 + 원장 상태·작업보드 연결·수취인·연락처·주문번호를 모두 확인해 초과 행을
 * 허용한다. 단순 재시도나 호출자 플래그 하나만으로는 열리지 않는다.
 */
async function _canAppendConfirmedOverflowOrder(client, orderSubmissionId, {
  allowMissingQueueRecoveryOverflow = false, allowConfirmedCampaignOverflow = false, workboardId = null,
} = {}) {
  const { rows } = await client.query(
    `SELECT source,
            NULLIF(btrim(COALESCE(recipient, '')), '') AS recipient,
            regexp_replace(COALESCE(phone, ''), '\\D', '', 'g') AS phone_digits,
            NULLIF(btrim(COALESCE(order_num, '')), '') AS order_num,
            mirror_status, submitted_at, workboard_id,
            EXISTS (
              SELECT 1 FROM campaign_applications ca
               WHERE ca.status = 'submitted'
                 AND (ca.order_submission_id = order_submissions.id
                   OR ca.late_order_id = order_submissions.id
                   OR ca.id = order_submissions.campaign_application_id)
            ) AS campaign_confirmed
       FROM order_submissions
      WHERE id = $1::uuid AND deleted_at IS NULL
      FOR KEY SHARE`, [orderSubmissionId]);
  const order = rows[0];
  const identified = !!(order && order.recipient && String(order.phone_digits || '').length >= 8);
  if (!identified) return false;
  if (order.source === 'admin_external') return true; // 기존 외부모집 수동제출 규칙 보존
  const trustedRecovery = allowMissingQueueRecoveryOverflow === true;
  const confirmedCampaign = allowConfirmedCampaignOverflow === true && order.campaign_confirmed === true;
  if ((!trustedRecovery && !confirmedCampaign) || order.source !== 'order_submit' || !order.order_num || !workboardId) return false;
  const mirrorStatus = String(order.mirror_status || '');
  // 무시트 직접 제출은 원장을 먼저 안전 저장하면서 written으로 선표시한 뒤 작업보드에 쓴다.
  // 서버가 확인한 참여형 확정 건에 한해서만 그 초기 상태를 허용하고, 일반 written 재시도는 막는다.
  const initialConfirmedWrite = confirmedCampaign && mirrorStatus === 'written';
  if (!initialConfirmedWrite && !['pending', 'pending_no_row', 'failed', 'queued'].includes(mirrorStatus)) return false;
  if (!order.workboard_id || String(order.workboard_id) !== String(workboardId)) return false;
  const submittedAt = new Date(order.submitted_at).getTime();
  return Number.isFinite(submittedAt)
    && submittedAt <= Date.now() + 5 * 60 * 1000
    && submittedAt > Date.now() - 48 * 60 * 60 * 1000;
}

/**
 * 주문 값 → 작업표 행에 병합할 `row_json` 조각.
 *
 * @param {string[]} headers          장부(=작업표) 열 이름
 * @param {object}   orderData        구매양식 값
 * @param {object}   currentRowJson   그 줄의 현재 값(옵션 blank-only 판정 재료)
 * @returns {{patch:object, optionSuppressed:Array<{header,want,cur}>}}
 *   patch = 덮어쓸 {헤더명: 값}. 매퍼가 `null` 을 준 칸(관리자 보호열 등)은 들어가지 않는다.
 */
function buildRowPatch(headers, orderData, currentRowJson = {}, opts = {}) {
  // ★ opts.productOverwrite — **방금 고른 빈 줄**에 미리 적힌 상품은 작업표가 배정한 계획값이지
  //   담당자 지시가 아니므로 실제로 고른 상품으로 덮는다(2026-10-01 친구사이·고양이사료 등 221줄 사고).
  //   이미 주문이 붙어 있던 줄의 재기록에는 넘기지 않는다 → 그때는 종전 blank-only 그대로.
  const productOverwrite = !!(opts && opts.productOverwrite);
  const { mapOrderToSheetRow, optionWriteColumns, productWriteColumns } = require('./orderLedger.service');
  const mapped = mapOrderToSheetRow(headers || [], orderData || {});
  const optCols = new Set(optionWriteColumns(headers || []));
  /* ★ 138 선택 상품 칸 — 판정은 매퍼 파생 단일 출처(`productWriteColumns`). 옵션 칸과 **같은
     blank-only 규율**을 건다: 관리자가 적어 둔 상품명을 리뷰어 제출이 덮으면 안 된다. */
  const prodCols = new Set(productWriteColumns(headers || []));
  const blankOnly = process.env.ORDER_OPTION_BLANK_ONLY !== '0';

  const patch = {};
  const optionSuppressed = [];
  const productSuppressed = [];
  let optionWritten = false;
  let productWritten = false;
  (headers || []).forEach((h, i) => {
    const val = mapped[i];
    if (val === null || val === undefined) return;          // 매퍼가 "쓰지 않음"이라 한 칸
    const name = String(h == null ? '' : h);
    if (!name) return;
    // ★ 이미 같은 값이 적혀 있으면 보존(blank-only) 신호가 아니다 — 쓴 것과 같다(v2 빈 줄은 상품·옵션이 미리 적혀 있다)
    if (optCols.has(i) && blankOnly) {
      const cur = String((currentRowJson || {})[name] == null ? '' : (currentRowJson || {})[name]).trim();
      if (cur && cur === String(val).trim()) { optionWritten = true; return; }
      if (cur) { optionSuppressed.push({ header: name, want: String(val), cur }); return; }
    }
    if (prodCols.has(i) && blankOnly && !productOverwrite) {
      const cur = String((currentRowJson || {})[name] == null ? '' : (currentRowJson || {})[name]).trim();
      if (cur && cur === String(val).trim()) { productWritten = true; return; }
      if (cur) { productSuppressed.push({ header: name, want: String(val), cur }); return; }
    }
    if (optCols.has(i) && String(val).trim()) optionWritten = true;
    if (prodCols.has(i) && String(val).trim()) productWritten = true;
    patch[name] = String(val);
  });

  /* ★★ 조용한 누락 차단 (2026-08-20) — 리뷰어가 고른 옵션이 있는데 **기입할 칸이 없는** 경우.
     매퍼는 '옵션' 헤더가 없으면 그 값을 `null` 로 떨어뜨리고, 종전에는 경고도 로그도 없이
     사라졌다(8/20 「선물세트 3종 빈박스」 — 원장에는 3종 선택이 남았는데 표에는 흔적 0).
     ★ 보존(blank-only)으로 안 쓴 것과는 **다른 신호**다 — 그쪽은 값이 이미 있는 정상 동작이고,
       이쪽은 **칸 자체가 없다**(사람이 칸을 만들어야 풀린다). */
  const wantOpt = String((orderData || {}).selectedOptKey || '').trim();
  const optionUnmapped = (wantOpt && !optionWritten && !optionSuppressed.length) ? wantOpt : '';

  /* ★★ 138 — 상품도 **같은 조용한 누락 차단**을 건다. 복합유형 작업(137)에서 리뷰어가 고른
     "옵션 없는 상품"은 옵션 칸에 쓰지 않으므로(8/3 규율), 「상품」 칸이 없으면 그 선택이
     표에서 통째로 사라진다 — 2026-08-25 「업소용 간장」이 정확히 그 상태였고 **경고조차 없었다**.
     ★ 보존(blank-only)으로 안 쓴 것과는 **다른 신호**다(그쪽은 값이 이미 있는 정상 동작). */
  const wantProd = String((orderData || {}).selectedProduct || '').trim();
  const productUnmapped = (wantProd && !productWritten && !productSuppressed.length) ? wantProd : '';

  return { patch, optionSuppressed, optionUnmapped, productSuppressed, productUnmapped };
}

/**
 * 리뷰어가 고른 상품(공고 표기)을 작업표가 쓰는 상품 표기 중 하나로 짝짓는다(2026-10-01).
 * 공고 표기("6.웜 블렌드 티셔츠 아이보리 - 결제금액 94,200원…")와 작업표 표기("웜 블렌드 티셔츠 아이보리")가
 * 다를 수 있어(#1349 의 우려) **정확일치 → 포함 관계가 하나로 정해질 때만** 짝을 짓는다.
 * 애매하면 '' (추측 금지 — 종전처럼 상품을 보지 않고 줄을 고른다).
 */
function resolveProductLabel(picked, labels) {
  const norm = v => String(v == null ? '' : v).replace(/\s+/g, '').toLowerCase();
  const p = norm(picked);
  const uniq = [...new Set((labels || []).map(l => String(l == null ? '' : l).trim()).filter(Boolean))];
  if (!p || !uniq.length) return '';
  const exact = uniq.filter(l => norm(l) === p);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return '';
  const inPick = uniq.filter(l => p.includes(norm(l)));
  if (inPick.length === 1) return inPick[0];
  if (inPick.length > 1) {
    // 가장 긴 표기가 나머지를 모두 품으면 그것("블랙"과 "웜 블렌드 티셔츠 블랙" → 뒤의 것)
    const sorted = inPick.slice().sort((a, b) => norm(b).length - norm(a).length);
    if (norm(sorted[0]).length > norm(sorted[1]).length && sorted.every(x => norm(sorted[0]).includes(norm(x)))) return sorted[0];
    return '';
  }
  const inLabel = uniq.filter(l => norm(l).includes(p));
  return inLabel.length === 1 ? inLabel[0] : '';
}

/** 구매양식 링크 화면의 「구매한 상품」 선택지 상한 — 이보다 많으면 고르는 화면이 성립하지 않는다. */
const PRODUCT_CHOICE_CAP = 30;

/**
 * 구매양식 링크로 들어온 리뷰어가 고를 **상품 선택지**(2026-10-02, 사용자 확정 B안).
 *
 * 구매양식 링크(단축 링크·직접 주소) 화면에는 상품을 고르는 곳이 없어, 상품이 여럿인 작업에서
 * 표에 미리 적힌 상품이 그대로 남았다(고양이사료 51건 중 37건이 실제 산 상품과 달랐다).
 *
 * 선택지 = ① 그 작업에 연결된 **살아 있는 모집공고의 상품명**(공고 순서)이 2종 이상이면 그것만,
 *   아니면 ① ∪ ② **작업표 「상품」 칸의 값**(줄 순서).
 *   ①이 기준인 이유: 공고에서 새로 연 상품은 아직 작업표에 줄이 없고(실측: 친구사이 HIA-1450HM),
 *   공고에서 마감한 옛 모델은 작업표에만 남아 있다.
 * ★ 무시트 작업만 — 시트 기반 탭은 「상품」 칸을 시스템이 쓰지 않는다.
 * ★ 2종 미만이면 [] — 고를 것이 없다(화면은 종전 그대로).
 * ★ 조회 실패도 [] (fail-open — 선택지를 못 그려도 접수는 종전대로 된다).
 */
async function listProductChoices(db, sheetId, tabName) {
  if (!sheetId || !tabName) return [];
  try {
    const { isSheetless } = require('../utils/sheetlessScope');
    if (!(await isSheetless(db, sheetId, tabName))) return [];
    const { PRODUCT_HEADER } = require('./orderLedger.service');
    const { rows: camp } = await db.query(
      `SELECT btrim(COALESCE(NULLIF(o.product_name, ''), o.opt_key)) AS l,
              MIN(COALESCE(o.sort_order, 0)) AS so, MIN(o.created_at) AS c
         FROM recruit_campaigns rc
         JOIN campaign_options o ON o.campaign_id = rc.id AND COALESCE(o.status, 'active') <> 'closed'
         LEFT JOIN tab_configs tc ON tc.sheet_id = $1 AND tc.tab_name = $2
        WHERE rc.linked_sheet_id = $1
          AND (rc.linked_tab_name = $2 OR (COALESCE(tc.tab_gid, '') <> '' AND rc.linked_tab_gid = tc.tab_gid))
          AND rc.archived_at IS NULL
          AND COALESCE(btrim(COALESCE(NULLIF(o.product_name, ''), o.opt_key)), '') <> ''
        GROUP BY 1 ORDER BY 2, 3`, [sheetId, tabName]);
    const { rows: wt } = await db.query(
      `SELECT btrim(row_json->>$3) AS l, MIN(seq) AS s
         FROM campaign_participants
        WHERE sheet_id = $1 AND tab_name = $2 AND deleted_at IS NULL AND active = TRUE
          AND COALESCE(btrim(row_json->>$3), '') <> ''
        GROUP BY 1 ORDER BY 2`, [sheetId, tabName, PRODUCT_HEADER]);
    const norm = v => String(v || '').replace(/\s+/g, '').toLowerCase();
    const seen = new Set();
    const out = [];
    // ★ 공고에 살아 있는 상품이 2종 이상이면 그것만 — 공고에서 마감한 옛 모델(작업표에만 남은 값)을
    //   새 리뷰어에게 내밀지 않는다(실측: 친구사이 HA-HD1500→HD1590 교체). 공고가 1종 이하이면
    //   (공고 하나가 여러 상품을 함께 모집) 작업표 값으로 채운다.
    const source = camp.length >= 2 ? camp : [...camp, ...wt];
    for (const r of source) {
      const k = norm(r.l);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(r.l);
      if (out.length >= PRODUCT_CHOICE_CAP) break;
    }
    return out.length >= 2 ? out : [];
  } catch (err) {
    logger.warn(`[sheetlessOrder] 상품 선택지 조회 실패(무시 — 화면은 종전대로): ${err.message}`);
    return [];
  }
}

/** 빈 줄 후보를 한 번에 읽는 상한 — 한 작업표의 빈 줄이 이보다 많아도 앞에서부터 고르면 충분하다. */
const PICK_CANDIDATE_CAP = 3000;

const _normLabel = v => String(v == null ? '' : v).trim().toLowerCase();

/**
 * v2 작업표 빈 줄의 배정 표식(「상품 · 1차옵션[ · 2차옵션]」 — productOptions.selectionKey)이
 * 이 주문의 옵션 키(공고 옵션 이름 = 1차옵션, 2단이면 「1차 + 2차」 — derivedLabel)와 **같은 선택**인가.
 * ★ 표식 모양·옵션 표기는 productOptions 단일 출처(parseSelectionKey·derivedLabel) — 여기서 다시 만들지 않는다.
 * ★ productName 이 있으면 상품도 같아야 한다(대소문자·앞뒤 공백 무시).
 */
function _stagedLabelMatches(label, key, productName = '') {
  if (!key) return false;
  const { parseSelectionKey, derivedLabel } = require('./productOptions.service');
  const sel = parseSelectionKey(label);
  if (!sel) return false;
  if (_normLabel(derivedLabel(sel.option1Value, sel.option2Value)) !== _normLabel(key)) return false;
  return !productName || _normLabel(sel.productName) === _normLabel(productName);
}

/**
 * 「상품 · 옵션」 빈 줄(option_text 에 ' · ' 가 든 줄) 가운데 이 주문 옵션(key · 그 옵션의 공고 상품 이름)과 같은 선택인 줄 — 순수 함수.
 *   상품 이름까지 맞는 줄 → 없으면 작업표의 「상품 · 옵션」 표식이 **상품 하나뿐**일 때만 옵션만으로 짝짓는다(공고에서 상품 표기만 고친 경우).
 * ★ 주문 줄 고르기(_stagedSlotCandidates)와 작업보드 옵션 줄 다시 나누기(worktableOptionSlots · 결정 394)가 **이 함수 하나**를 쓴다(짝 규칙 사본 금지).
 * @param rows [{option_text, …}] — 같은 작업표의 「상품 · 옵션」 빈 줄들
 */
function stagedSlotRows(rows, key, productName = '') {
  const list = (rows || []).filter(r => r && String(r.option_text == null ? '' : r.option_text).includes(' · '));
  if (!key || !list.length) return [];
  const exact = productName ? list.filter(r => _stagedLabelMatches(r.option_text, key, productName)) : [];
  if (exact.length) return exact;
  const { parseSelectionKey } = require('./productOptions.service');
  const products = new Set(list.map(r => parseSelectionKey(r.option_text)).filter(Boolean).map(s => _normLabel(s.productName)));
  return products.size === 1 ? list.filter(r => _stagedLabelMatches(r.option_text, key)) : [];
}

/**
 * ★★ v2 작업표(상품 1개 + 옵션 여러 개) — 주문 옵션 키와 **같은 선택의 「상품 · 옵션」 빈 줄** 후보 (2026-10-26 로컬 전과정 실테스트에서 발견).
 *   v2 접수는 빈 줄에 `selectionKey`(「에코 미니 가습기 300ml · 화이트」)를 적고, 공고 옵션 이름은 「화이트」라
 *   `option_text = 옵션 키` 조건에 영영 안 걸렸다 → 빈 줄 10개를 두고 주문마다 **정원 밖 새 줄**이 붙었다.
 * ★ 상품 이름 = 그 주문이 참여한 공고 옵션의 product_name. 그 이름과 맞는 줄이 없을 때는 이 작업표의
 *   「상품 · 옵션」 표식이 **상품 하나뿐**일 때만 옵션만으로 짝짓는다(공고에서 상품 표기만 고친 경우).
 * ★ 조회 실패 = 빈 후보 = 종전 동작(아래 옵션 이름 바꿔 쓰기 → 정원 밖) · 킬스위치 `WORKTABLE_STAGED_OPTION_MATCH=0`.
 */
async function _stagedSlotCandidates(client, { sheetId, tabName, workboardId, key, orderSubmissionId }) {
  if (!key || process.env.WORKTABLE_STAGED_OPTION_MATCH === '0') return [];
  await client.query('SAVEPOINT slot_pick_staged');
  try {
    const { rows } = await client.query(
      `SELECT cp.id, cp.seq, cp.option_text, cp.row_json FROM campaign_participants cp
        WHERE ${openSlotRowSql('cp', { sheet: '$1', tab: '$2', workboard: '$3' })}
          AND cp.option_text LIKE '% · %'
        ORDER BY cp.seq LIMIT ${PICK_CANDIDATE_CAP}`, [sheetId, tabName, workboardId]);
    let productName = '';
    if (rows.length) {
      const { rows: po } = await client.query(
        `SELECT co.product_name
           FROM order_submissions os
           JOIN campaign_applications ca ON ca.id = os.campaign_application_id
           JOIN campaign_options co ON co.campaign_id = ca.campaign_id
          WHERE os.id = $1::uuid AND co.opt_key = $2 AND COALESCE(co.unit_kind, 'option') <> 'product'
          LIMIT 1`, [orderSubmissionId, key]);
      productName = String((po[0] && po[0].product_name) || '').trim();
    }
    await client.query('RELEASE SAVEPOINT slot_pick_staged');
    return stagedSlotRows(rows, key, productName);
  } catch (e) {
    try { await client.query('ROLLBACK TO SAVEPOINT slot_pick_staged'); } catch (_) {}
    logger.warn(`[sheetlessOrder] 「상품 · 옵션」 빈 줄 조회 실패(종전대로 진행): ${e.message}`);
    return [];
  }
}

/**
 * 구매 한 건이 쓸 **빈 줄**을 고른다(탭 잠금 안에서 부른다 — 결정 182, 2026-09-26).
 *
 * 순서 ① 옵션: 고른 옵션이 적힌 줄 → 옵션 칸이 빈 줄
 *      ② 날짜: **오늘 날짜 줄 → 날짜가 없거나 지난 줄 → 앞날 줄(가까운 날부터)**
 *      ③ 줄 번호(seq)
 * ★ 날짜 칸·연도 해석은 기존 단일 출처(`findDateColumnIndex` + `parseDateColumn` · 오늘 연·월 앵커).
 * ★★ 그래도 없으면 **옵션 이름 바꿔 쓰기** — 그 공고의 다른 옵션 이름이 적힌 빈 줄을 쓴다(마감된 옵션
 *   줄부터). 종전에는 옵션 A 줄이 동나면 정원 밖 줄을 새로 붙이고 옵션 B 빈 줄은 영영 남았다.
 *   ★ 그 공고의 옵션(상품 단위 제외) 이름이 적힌 줄만 대상 — 모르는 이름은 건드리지 않는다.
 *   ★ 킬스위치 `WORKTABLE_OPTION_RELABEL=0` = 종전 동작(바꿔 쓰지 않음).
 * @returns {Promise<{rows:Array, relabelFrom:string}>} rows 는 잠근 줄 0~1개
 */
/**
 * 상품 단위 선택(옵션 키 없음)에서 그 줄에 적을 상품 표기 — 작업표 상품 표기가 2종 이상일 때만(1종이면 둘 다 '').
 * `_pickOpenSlot` 과 사전등록 블로거 줄(결정 328)이 같이 쓴다(판정 사본 금지).
 * ★ 짝을 못 지어도 미리 적힌 **다른** 상품을 남기지 않는다 — 표기가 달라도 정확한 값이 틀린 값보다 낫다.
 */
async function _productWriteFor(client, { sheetId, tabName, workboardId, productPick, labels = [] }) {
  const own = [...new Set((labels || []).filter(Boolean))];
  let allLabels = own;
  try {
    const { rows: lr } = await client.query(
      `SELECT DISTINCT btrim(option_text) AS l FROM campaign_participants
        WHERE sheet_id = $1 AND tab_name = $2 AND deleted_at IS NULL AND active = TRUE
          AND ($3::uuid IS NULL OR workboard_id = $3) AND COALESCE(btrim(option_text), '') <> ''`,
      [sheetId, tabName, workboardId]);
    allLabels = [...new Set([...own, ...lr.map(x => x.l)])];
  } catch (_) { /* 후보 표기만으로 판정 */ }
  /* ★★ 결정 346(R2) — 작업표 상품 표기가 1종뿐이어도(상품 계획이 상품 칸에만 있어 배정 표식이 비어 있는 표 등),
       연결 공고가 상품 2종 이상이고 산 상품이 그 표기와 짝지어지지 않으면 **다른 상품**이다 → 산 상품으로 적는다.
       종전엔 1종으로 보고 덮지 않아, 고등어 줄에 옥돔 주문이 들어가도 「고등어」가 남았다.
     ★ 공고가 1종·없음·조회 실패 = 종전 그대로(상품 1개 공고는 표기가 달라도 같은 상품 — 결정 252).
     ★ SAVEPOINT 격리 · throw 없음. 끄는 스위치 `WORKTABLE_SLOT_PRODUCT_GUARD=0`. */
  if (allLabels.length === 1 && productPick && !resolveProductLabel(productPick, allLabels)
      && process.env.WORKTABLE_SLOT_PRODUCT_GUARD !== '0') {
    let campLabels = [];
    await client.query('SAVEPOINT slot_pick_camp_products');
    try {
      const { rows: cp } = await client.query(
        `SELECT DISTINCT btrim(COALESCE(NULLIF(o.product_name, ''), o.opt_key)) AS l
           FROM recruit_campaigns rc
           JOIN campaign_options o ON o.campaign_id = rc.id
           LEFT JOIN tab_configs tc ON tc.sheet_id = $1 AND tc.tab_name = $2
          WHERE rc.linked_sheet_id = $1
            AND (rc.linked_tab_name = $2 OR (COALESCE(tc.tab_gid, '') <> '' AND rc.linked_tab_gid = tc.tab_gid))
            AND rc.archived_at IS NULL
            AND COALESCE(btrim(COALESCE(NULLIF(o.product_name, ''), o.opt_key)), '') <> ''`, [sheetId, tabName]);
      await client.query('RELEASE SAVEPOINT slot_pick_camp_products');
      const norm = v => String(v || '').replace(/\s+/g, '').toLowerCase();
      campLabels = [...new Map(cp.map(x => [norm(x.l), x.l])).values()];
    } catch (e) {
      try { await client.query('ROLLBACK TO SAVEPOINT slot_pick_camp_products'); } catch (_) {}
      logger.warn(`[sheetlessOrder] 공고 상품 조회 실패(종전대로 — 상품 1종 표로 본다): ${e.message}`);
      campLabels = [];
    }
    if (campLabels.length >= 2) return { productKey: '', productWrite: productPick };
  }
  if (allLabels.length < 2) return { productKey: '', productWrite: '' };
  const productKey = resolveProductLabel(productPick, allLabels);
  return { productKey, productWrite: productKey || productPick };
}

async function _pickOpenSlot(client, { sheetId, tabName, workboardId, scheduledOptionKey, orderSubmissionId, headers, where, productPick = '', strictProduct = false }) {
  const key = String(scheduledOptionKey || '');
  const productGuard = process.env.WORKTABLE_SLOT_PRODUCT_GUARD !== '0';
  const { findDateColumnIndex } = require('./campaignSchedule.service');
  const { parseDateColumn } = require('../utils/koreanDate');
  const { kstTodayStr } = require('./campaignState.service');
  const today = kstTodayStr();
  const dateIdx = findDateColumnIndex(headers || []);
  const dateHeader = dateIdx >= 0 ? headers[dateIdx] : null;
  const ym = String(today).match(/^(\d{4})-(\d{2})/);
  const anchor = ym ? { y: Number(ym[1]), m: Number(ym[2]) } : undefined;

  const rank = (rows, optTierOf) => {
    const dates = dateHeader
      ? parseDateColumn(rows.map(r => String(((r.row_json || {})[dateHeader]) || '')), { fallbackAnchor: anchor })
      : rows.map(() => null);
    return rows.map((r, i) => {
      const d = dates[i] || '';
      const dateTier = d === today ? 0 : (!d || d < today) ? 1 : 2;
      return { r, opt: optTierOf(r), dateTier, d: dateTier === 2 ? d : '', seq: Number(r.seq) || 0 };
    }).sort((a, b) => (a.opt - b.opt) || (a.dateTier - b.dateTier)
      || (a.d < b.d ? -1 : a.d > b.d ? 1 : 0) || (a.seq - b.seq));
  };
  const lockFirst = async (ranked) => {
    for (const x of ranked.slice(0, 20)) {
      const { rows } = await client.query(
        `SELECT cp.id, cp.seq, cp.option_text, cp.row_json FROM campaign_participants cp
          WHERE cp.id = $1 AND cp.deleted_at IS NULL AND cp.active = TRUE
            AND cp.order_submission_id IS NULL
          FOR UPDATE SKIP LOCKED`, [x.r.id]);
      if (rows.length) return rows;
    }
    return [];
  };

  const { rows: cands } = await client.query(
    `SELECT cp.id, cp.seq, cp.option_text, cp.row_json FROM campaign_participants cp
     ${where}
     ORDER BY cp.seq LIMIT ${PICK_CANDIDATE_CAP}`, [sheetId, tabName, workboardId, key, orderSubmissionId]);
  if (cands.length) {
    /* ★★ 결정 227(2026-10-12 제주도아) — 상품 단위 선택이면 **담당자가 빈 줄 상품 칸에 손으로 적은 값**(물리행 앵커 편집)도
         그 줄의 상품 계획으로 본다. 종전에는 배정 표식(option_text)만 봐서, 손 글씨가 「옥돔」인 빈 줄에 고등어 주문이
         들어가면 화면에는 손 글씨(옥돔)가 그대로 보였다(위드프렌즈 10/1 사고와 같은 모양).
       ★ 계획 = 배정 표식 → 손 글씨 → 줄의 상품 칸 순. 손 글씨 조회 실패 = 종전 판정(SAVEPOINT 격리 · throw 없음).
       ★ 옵션 키가 있는 선택(1·2차 옵션)은 종전 그대로(이 갈래 무접촉). */
    const overlayById = new Map();
    let productHeader = '';
    if (!key && (productPick || productGuard)) {
      try { productHeader = require('./orderLedger.service').PRODUCT_HEADER; } catch (_) { productHeader = ''; }
    }
    if (!key && productPick) {
      if (productHeader && process.env.WORKTABLE_SLOT_OVERLAY_PLAN !== '0') {
        await client.query('SAVEPOINT slot_pick_overlay');
        try {
          const { rows: ov } = await client.query(
            `SELECT DISTINCT ON (anchor_value) anchor_value, value_text
               FROM participant_edits
              WHERE sheet_id = $1 AND tab_name = $2 AND anchor_type = 'manual' AND field = $3
                AND kind = 'text' AND reverted_at IS NULL AND anchor_value = ANY($4::text[])
              ORDER BY anchor_value, created_at DESC, id DESC`,
            [sheetId, tabName, 'col:' + productHeader, cands.map(r => String(r.id))]);
          await client.query('RELEASE SAVEPOINT slot_pick_overlay');
          // ★ 빈 값도 담는다(Codex P2) — 담당자가 미리 적힌 상품을 **일부러 지운** 것도 지시다. 빼면 지운 상품으로 판정된다.
          for (const o of ov) overlayById.set(String(o.anchor_value), String(o.value_text == null ? '' : o.value_text).trim());
        } catch (e) {
          try { await client.query('ROLLBACK TO SAVEPOINT slot_pick_overlay'); } catch (_) {}
          logger.warn(`[sheetlessOrder] 빈 줄 손 글씨 상품 조회 실패(배정 표식만 본다): ${e.message}`);
        }
      }
    }
    // 고른 줄의 손 글씨(없으면 null · 빈 값 = 담당자가 비워 둠) — 쓰기 단계가 다시 확인한다
    const _rowOverlayOf = rows => (rows.length && overlayById.has(String(rows[0].id))) ? overlayById.get(String(rows[0].id)) : null;
    const planOf = r => {
      const ot = String(r.option_text == null ? '' : r.option_text).trim();
      if (ot || key || !productPick) return ot;
      if (overlayById.has(String(r.id))) return overlayById.get(String(r.id));   // 빈 값 = 담당자가 비워 둠
      return productHeader ? String(((r.row_json || {})[productHeader]) == null ? '' : (r.row_json || {})[productHeader]).trim() : '';
    };
    const optTier = r => {
      const ot = planOf(r);
      if (key) return ot === key ? 0 : 1;
      if (ot) return productGuard && !productPick ? 2 : 1;
      /* ★ 결정 346(R1) — 상품을 고르지 않은 주문은 **상품 칸까지 비어 있는 빈 줄**을 먼저 쓴다(상품이 미리 적힌 줄은 그다음 ·
           표식이 있는 줄은 종전대로 마지막). 종전엔 다른 상품이 미리 적힌 오늘 줄을 가져가 그 상품 이름이 남았다. */
      if (productGuard && !productPick && productHeader
          && String(((r.row_json || {})[productHeader]) == null ? '' : (r.row_json || {})[productHeader]).trim()) return 1;
      return 0;
    };
    /* ★★ 상품 단위 선택(옵션 키 없음) — 그 상품으로 미리 정해진 빈 줄을 먼저 쓴다(2026-10-01).
         종전에는 상품을 보지 않고 아무 빈 줄을 써서, 그 줄에 미리 적힌 다른 상품이 그대로 남았다.
       ★ 상품 표기가 2종 이상일 때만(상품이 하나뿐인 작업은 종전 그대로).
       ★ 그 상품 줄이 동났으면 **같은 리뷰옵션(포토/텍스트) 줄**을 먼저 쓴다 — 작업표는 상품별로
         리뷰옵션을 따로 배정할 수 있어, 아무 줄이나 쓰면 그 줄의 리뷰옵션 계획이 어긋난다. */
    let productKey = '';
    let productWrite = '';   // 처음 채우는 줄에 적을 값 — 짝지은 작업표 표기, 못 지으면 고른 상품 원문(상품 2종 이상일 때만)
    if (!key && productPick) {
      ({ productKey, productWrite } = await _productWriteFor(client, {
        sheetId, tabName, workboardId, productPick, labels: cands.map(planOf) }));
    }
    /* ★★ 결정 346 — 새 줄을 붙일 수 있는 주문(strictProduct: 정원 밖 허용 판정 `_canAppendConfirmedOverflowOrder` 단일 출처)은
         **다른 상품으로 계획된 빈 줄을 절대 가져가지 않는다** — 그 상품 줄 → 상품 미지정 빈 줄만 후보, 없으면 0줄(→ 호출부가 끝에 새 줄).
       ★ 새 줄을 못 붙이는 주문(큐 등)은 종전대로 다른 상품 줄을 마지막 순위로 쓴다(결정 227 · 줄을 늘리지 않는다 — 결정 324·252)
         — 그때는 아래 productWrite 로 그 줄의 상품 이름을 산 상품으로 덮는다. */
    const strict = !!strictProduct && !key && !!productPick && productGuard && !!(productKey || productWrite);
    const pickFrom = strict ? cands.filter(r => { const p = planOf(r); return !p || (!!productKey && p === productKey); }) : cands;
    const _planFrom = rows => (rows.length ? String(planOf(rows[0]) || '') : '');
    if (productKey) {
      const { isReviewOptionHeader } = require('../utils/reviewType');
      const rvHeader = (headers || []).find(h => isReviewOptionHeader(h));
      let wantRv = '';
      if (rvHeader) {
        const counts = new Map();
        const tally = (rj) => { const v = String(((rj || {})[rvHeader]) == null ? '' : (rj || {})[rvHeader]).trim(); if (v) counts.set(v, (counts.get(v) || 0) + 1); };
        cands.filter(r => planOf(r) === productKey).forEach(r => tally(r.row_json));
        if (!counts.size) {
          try {
            const { rows: fr } = await client.query(
              `SELECT row_json FROM campaign_participants
                WHERE sheet_id = $1 AND tab_name = $2 AND deleted_at IS NULL AND active = TRUE
                  AND btrim(COALESCE(option_text, '')) = $3 LIMIT 500`, [sheetId, tabName, productKey]);
            fr.forEach(r => tally(r.row_json));
          } catch (_) { /* 리뷰옵션 선호 없이 */ }
        }
        wantRv = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
      }
      const prodTier = r => {
        const ot = planOf(r);
        if (ot === productKey) return 0;
        const rv = rvHeader ? String(((r.row_json || {})[rvHeader]) == null ? '' : (r.row_json || {})[rvHeader]).trim() : '';
        const sameRv = !wantRv || rv === wantRv;
        // ★ 결정 227: 리뷰옵션까지 다르면 **계획이 없는 빈 줄**(3)을 **다른 상품 자리**(4)보다 먼저 —
        //   종전엔 둘이 같은 순위라 날짜가 앞선 다른 상품 자리(예: 손 글씨 「옥돔」)를 가져갔다.
        return ot ? (sameRv ? 2 : 4) : (sameRv ? 1 : 3);
      };
      const rows = await lockFirst(rank(pickFrom, prodTier));
      return { rows, relabelFrom: '', productKey, productWrite, rowOverlay: _rowOverlayOf(rows), planFrom: _planFrom(rows), strict };
    }
    const rows = await lockFirst(rank(pickFrom, optTier));
    return { rows, relabelFrom: '', productKey: '', productWrite, rowOverlay: _rowOverlayOf(rows), planFrom: _planFrom(rows), strict };
  }

  // ── v2 「상품 · 옵션」 빈 줄: 같은 선택이면 그 줄을 쓴다(옵션 이름 바꿔 쓰기보다 먼저 — 같은 선택의 계획 자리다) ──
  const staged = await _stagedSlotCandidates(client, { sheetId, tabName, workboardId, key, orderSubmissionId });
  if (staged.length) {
    const rows = await lockFirst(rank(staged, () => 0));
    if (rows.length) return { rows, relabelFrom: '', stagedFrom: String(rows[0].option_text || '').trim() };
  }

  if (!key || process.env.WORKTABLE_OPTION_RELABEL === '0') return { rows: [], relabelFrom: '' };
  // ── 옵션 이름 바꿔 쓰기: 그 공고의 다른 옵션 이름이 적힌 빈 줄 ──
  let opts = [];
  try {
    ({ rows: opts } = await client.query(
      `SELECT co.opt_key, COALESCE(co.status, 'active') AS status
         FROM order_submissions os
         JOIN campaign_applications ca ON ca.id = os.campaign_application_id
         JOIN campaign_options co ON co.campaign_id = ca.campaign_id
        WHERE os.id = $1::uuid AND COALESCE(co.unit_kind, 'option') <> 'product'`, [orderSubmissionId]));
  } catch (e) {
    logger.warn(`[sheetlessOrder] 옵션 바꿔 쓰기 후보 조회 실패(바꿔 쓰지 않음): ${e.message}`);
    return { rows: [], relabelFrom: '' };
  }
  const closedBy = new Map();
  for (const o of opts) {
    const k = String(o.opt_key || '').trim();
    if (k && k !== key) closedBy.set(k, String(o.status) === 'closed');
  }
  if (!closedBy.size) return { rows: [], relabelFrom: '' };
  const { rows: others } = await client.query(
    `SELECT cp.id, cp.seq, cp.option_text, cp.row_json FROM campaign_participants cp
      WHERE ${openSlotRowSql('cp', { sheet: '$1', tab: '$2', workboard: '$3' })}
        AND btrim(COALESCE(cp.option_text, '')) = ANY($4::text[])
      ORDER BY cp.seq LIMIT ${PICK_CANDIDATE_CAP}`, [sheetId, tabName, workboardId, [...closedBy.keys()]]);
  if (!others.length) return { rows: [], relabelFrom: '' };
  // 마감된 옵션의 줄부터(더는 그 옵션으로 올 구매가 없다)
  const rows = await lockFirst(rank(others, r => (closedBy.get(String(r.option_text).trim()) ? 0 : 1)));
  return { rows, relabelFrom: rows.length ? String(rows[0].option_text || '').trim() : '' };
}

/**
 * 무시트 탭의 주문을 작업표에 기록하고 장부를 다시 만든다.
 *
 * @param {object} o
 * @param {string} o.sheetId · o.tabName · [o.tabGid]
 * @param {number} o.sheetRow            배정된 행 번호(= `campaign_participants.seq`)
 * @param {object} o.orderData
 * @param {string} o.orderSubmissionId
 * @param {string} [o.loginPhone8] · [o.loginName]
 * @param {boolean} [o.recovered]        복구 재기록(비고 표기용 — 시트 경로와 같은 의미)
 * @param {boolean} [o.allowMissingQueueRecoveryOverflow] 큐 자체가 누락된 복구 주문만 초과 행 허용
 * @param {boolean} [o.allowConfirmedCampaignOverflow] 서버가 확정한 참여형 구매만 초과 행 허용
 * @returns {Promise<{ok:boolean, written?:boolean, reason?:string, ledger?:object}>}
 */
async function writeOrderToWorktable({
  sheetId, tabName, tabGid = '', sheetRow, orderData = {},
  orderSubmissionId, workboardId = null, loginPhone8 = '', loginName = '', recovered = false,
  allowMissingQueueRecoveryOverflow = false, allowConfirmedCampaignOverflow = false,
  requireEmptyOrSame = false, lockedScope = null,
} = {}, suppliedClient = null) {
  if (!sheetId || !tabName || !orderSubmissionId) return { ok: false, reason: 'bad_request' };
  const db = suppliedClient || getPool();
  const marker=(await db.query("SELECT to_jsonb(os)->>'purchase_bundle_version' AS bundle_version FROM order_submissions os WHERE id=$1",[orderSubmissionId])).rows[0];
  const dual=marker?.bundle_version==='1';
  if(dual)requireEmptyOrSame=true;
  const lifecycle=dual?require('./dualChannelLifecycle.service'):null;
  const scope=dual?(suppliedClient?lockedScope:await lifecycle.discoverDualScope(db,[{orderSubmissionId}])):null;
  if(dual&&suppliedClient&&!scope)throw new Error('Server locked dual scope required');

  // 새 통폐합 경로에서는 작업보드 ID가 진짜 대상이다. 전달된 예전 키는 그 작업보드에
  // 연결된 호환키로 다시 확정하고, 불일치·보관 보드는 쓰지 않는다.
  if (workboardId) {
    const { rows: boardTargets } = await db.query(
      `SELECT tc.sheet_id, tc.tab_name, COALESCE(tc.tab_gid, '') AS tab_gid
         FROM workboards w
         JOIN tab_configs tc ON tc.workboard_id = w.id
        WHERE w.id = $1 AND w.state = 'active' LIMIT 1`, [workboardId]
    );
    if (!boardTargets.length) return { ok: false, reason: 'workboard_not_active' };
    if (boardTargets[0].sheet_id !== sheetId || boardTargets[0].tab_name !== tabName) {
      return { ok: false, reason: 'workboard_target_mismatch' };
    }
    sheetId = boardTargets[0].sheet_id;
    tabName = boardTargets[0].tab_name;
    tabGid = boardTargets[0].tab_gid || tabGid;
  }

  const ledgerSvc = require('./orderLedger.service');
  const { loadRawTabContext, markOrderWritten } = ledgerSvc;

  // ── 열 구성 = 장부(raw_sheet_tabs)에서. 시트 경로와 **같은 로더**를 쓴다(사본 0). ──
  let ctx = null;
  try { ctx = await loadRawTabContext(sheetId, tabGid, tabName, suppliedClient || undefined); } catch (_) { ctx = null; }
  let headers = (ctx && ctx.headers) || [];
  // 과거 작업보드는 RAW 탭 메타가 비어 있을 수 있다. 이미 준비된 작업보드
  // 슬롯의 row_json 열 이름을 같은 DB 원본으로 사용해 복구를 막지 않는다.
  if (!headers.length) {
    try {
      const { rows: stored } = await db.query(
        `SELECT row_json FROM campaign_participants
          WHERE sheet_id = $1 AND tab_name = $2 AND deleted_at IS NULL
            AND row_json IS NOT NULL
          ORDER BY seq LIMIT 1`, [sheetId, tabName]);
      headers = Object.keys((stored[0] && stored[0].row_json) || {}).filter(Boolean);
    } catch (_) { headers = []; }
  }
  if (!headers.length) {
    // ★ 열을 모르면 아무 칸에도 쓸 수 없다 — 조용히 "완결" 처리하지 않는다(주문은 원장에 살아 있고
    //   화면·복구 경로가 미반영으로 본다).
    return { ok: false, reason: 'no_headers' };
  }
  const gid = String((ctx && ctx.tabGid) || tabGid || '');

  const requestedSeq = sheetRow == null ? null : parseInt(sheetRow, 10);
  if (sheetRow != null && (!Number.isInteger(requestedSeq) || requestedSeq < 1)) return { ok: false, reason: 'bad_row' };
  // 예정된 옵션 행은 모집공고에서 선택한 옵션만 채울 수 있다.
  // 큐 작업표는 트랜잭션 안에서 최신 원장값으로 교체될 수 있으므로, 옵션 키도 반드시
  // 그 교체 뒤에 다시 계산한다. 상품명은 작업표 표시 문구와 모집공고 문구가 다를 수 있으므로
  // 빈 슬롯 선택 조건으로 절대 사용하지 않는다. 선택 상품은 아래 buildRowPatch가 `상품` 열에
  // 별도로 기록한다.
  let selectedOptKey = '';
  let scheduledOptionKey = '';
  // 다른 옵션 이름이 적힌 빈 줄을 옵션을 바꿔 쓸 때, 그 줄에 적혀 있던 옛 옵션 이름(없으면 '')
  let relabelFrom = '';
  // v2 「상품 · 옵션」 빈 줄을 같은 선택으로 골랐을 때 그 줄의 원래 표식(없으면 '')
  let stagedFrom = '';
  // 방금 빈 줄을 새로 골랐는지 · 그 줄에 맞춘 상품 표기(2026-10-01)
  let freshClaim = false;
  let claimedProductKey = '';
  let claimedRowOverlay = null;   // 결정 227 — 고른 빈 줄에 담당자가 손으로 적어 둔 상품(null = 없음 · '' = 비워 둠)
  let claimedPlanFrom = '';       // 결정 346 — 고른 빈 줄의 원래 상품 계획(덮을 때 옵션 칸의 옛 상품 이름을 찾는다)
  let strictAppendProduct = '';   // 결정 346 — 엄격 규칙으로 끝에 새 줄을 붙일 때 적을 상품 표기
  let overflowAllowed = null;     // 결정 346 — 정원 밖 허용 판정(한 번만 묻는다 · null = 아직 안 물음)
  let strictProduct = false;

  // ── 작업표 줄에 병합 ────────────────────────────────────────────────
  //   ★ 행 잠금(FOR UPDATE) — 같은 줄에 동시에 두 건이 들어오는 경우는 claim 이 막지만,
  //     재기록(reconcile)·관리자 편집과의 경합까지 직렬화한다.
  const client = suppliedClient || await db.connect();
  let optionSuppressed = [];
  let optionUnmapped = '';
  let productSuppressed = [];
  let productUnmapped = '';
  // ★★ `seq` 는 try 밖에서 선언한다 — 아래 catch·완결 표시·신원 링크·로그가 전부 이 값을 쓴다.
  //   try 안에서 `let` 으로 선언하면 블록 스코프라 커밋 뒤 `markOrderWritten(…, seq)` 부터
  //   ReferenceError 가 나고, 마지막 logger.info 에서 함수 밖으로 던져진다. 그러면 행은 이미
  //   기록됐는데 호출부가 예외를 잡아 주문을 'failed' 로 강등하고 리뷰어 화면엔 제출 실패로 보여
  //   **재제출 → 새 주문 → 작업보드 중복 줄**이 된다(2026-08-19 실사고).
  let seq = requestedSeq;
  try {
    if (!suppliedClient) await client.query('BEGIN');
    if(dual){
      if(!suppliedClient)await lifecycle.lockDualScopeInTx(client,scope);
      await lifecycle.assertDualProvenanceUnchanged(client,scope);
      const discovered=await lifecycle.discoverDualScope(client,[{orderSubmissionId}]);
      if(discovered.campaignIds.some(id=>!scope.campaignIds.includes(id)))throw new Error('Dual scope does not cover order');
    }
    /* ★ 탭 단위 직렬화 — 빈 슬롯 선점과 줄 이어붙이기(MAX(seq)+1)가 겹쳐도 두 건이 같은
       번호를 집지 않는다. 트랜잭션 스코프라 누수 불가이고, 장부 재생성 락은 커밋 뒤
       별도 트랜잭션에서 잡히므로 중첩(=교착) 이 생기지 않는다. */
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',
      [`sheetless_worktable:${sheetId}:${tabName}`]);
    /* 모집정원/날짜계획의 과거 생성 경로가 작업보드 연결값 없이 만든 행을 먼저 보정한다.
       ★ 활성 작업보드 + 정확한 탭 + 아직 미연결인 행만 대상이다. 다른 작업보드 행은
         건드리지 않으며, 탭 잠금 안에서 실행돼 새 제출/복구가 같은 빈자리를 함께 먹지 않는다. */
    if (workboardId) {
      const affinity = await require('./workboardSlotAffinity.service')
        .bindUnassignedRowsToActiveWorkboard(client, {
          sheetId, tabName, expectedWorkboardId: workboardId,
        });
      if (!affinity.workboardId || String(affinity.workboardId) !== String(workboardId)) {
        if (!suppliedClient) await client.query('ROLLBACK');
        return { ok: false, reason: 'workboard_target_mismatch' };
      }
    }
    // 새 큐 경로에서는 직원 수정과 늦은 반영이 경합해도 최신 원장값이 이긴다. 기존 무시트
    // 즉시 반영은 호출 직전에 만든 orderData를 그대로 써서, 전환 전 동작과 쿼리 수를 보존한다.
    if (workboardId || dual) {
      const { rows: freshOrders } = await client.query(
        `SELECT * FROM order_submissions WHERE id = $1 AND deleted_at IS NULL FOR SHARE`,
        [orderSubmissionId]
      );
      if (!freshOrders.length || freshOrders[0].mirror_status === 'canceled') {
        if (!suppliedClient) await client.query('ROLLBACK');
        return { ok: true, written: false, reason: 'deleted_or_canceled' };
      }
      orderData = dual
        ? require('./dualPurchaseProjection.service').bundleWorkboardProjection(await require('./dualPurchaseProjection.service').loadCommittedOrderForProjection(client,orderSubmissionId))
        : ledgerSvc._osRowToOrderData(freshOrders[0]);
      if(dual){
        const priorRows=(await client.query('SELECT seq,sheet_id,tab_name FROM campaign_participants WHERE order_submission_id=$1 AND deleted_at IS NULL FOR UPDATE',[orderSubmissionId])).rows;
        if(priorRows.length>1)throw new Error('Dual order has multiple worktable rows');
        if(priorRows.some(r=>r.sheet_id!==sheetId||r.tab_name!==tabName))throw new Error('Dual worktable target changed');
        if(priorRows.length)seq=Number(priorRows[0].seq);
      }
    }
    selectedOptKey = String(orderData.selectedOptKey || '').trim();
    scheduledOptionKey = selectedOptKey;
    let cur;
    if (seq != null) {
      ({ rows: cur } = await client.query(
        `SELECT id, seq, option_text, order_submission_id, row_json FROM campaign_participants
          WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3 AND deleted_at IS NULL
            AND ($4::uuid IS NULL OR workboard_id = $4)
          FOR UPDATE`, [sheetId, tabName, seq, workboardId]));
      /* ★ 결정 321: 줄 번호를 지정해 쓰는 쪽(Q&A 자리 줄)은 그 줄이 비었거나 이 주문의 줄일 때만 쓴다 —
           줄 잠금 안에서 본다(바깥 확인과 잠금 사이에 다른 주문이 끼어도 남의 줄을 덮어쓰지 않는다). */
      if (requireEmptyOrSame && cur.length && cur[0].order_submission_id
          && String(cur[0].order_submission_id) !== String(orderSubmissionId)) {
        if (!suppliedClient) await client.query('ROLLBACK');
        logger.warn(`[sheetlessOrder] 지정 줄이 다른 주문의 줄 — 쓰지 않음 tab=${tabName} seq=${seq} os=${orderSubmissionId}`);
        return { ok: false, reason: 'row_taken' };
      }
    } else {
      // 재시도는 이미 연결된 행을 먼저 잠근다. 없을 때만 준비된 빈 슬롯을 선점한다.
      ({ rows: cur } = await client.query(
        `SELECT id, seq, option_text, row_json FROM campaign_participants
          WHERE sheet_id = $1 AND tab_name = $2 AND deleted_at IS NULL
            AND order_submission_id = $3::uuid
            AND ($4::uuid IS NULL OR workboard_id = $4)
          FOR UPDATE`, [sheetId, tabName, orderSubmissionId, workboardId]));
      // ★★ 빈 슬롯을 새로 먹기 전에 "같은 구매가 이미 이 표에 있는가" 를 본다.
      //   무시트 경로는 시트 시절의 `sheet_row_claims`(=(sheet,tab,dedup_key) 유니크)를 건너뛰고
      //   `campaign_participants.order_submission_id` 도 유니크가 아니라, **주문원장 행이 하나 더 생기면
      //   작업보드 줄도 하나 더 생긴다**(2026-08-19 중복 사고). 여기서 그 마지막 수렴점을 만든다.
      //   ★ 판정 키 = 주문번호(숫자만) + 연락처(숫자만). 주문번호가 없으면(비번호 쿠팡 등) 판정하지
      //     않고 종전대로 진행한다 — 모르면 막지 않는다(fail-open).
      if (!cur.length && _digits(orderData.orderNum).length >= 6) {
        let { rows: dup } = await client.query(
          `SELECT cp.seq, cp.order_submission_id
             FROM campaign_participants cp
             JOIN order_submissions os2 ON os2.id = cp.order_submission_id
            WHERE cp.sheet_id = $1 AND cp.tab_name = $2 AND cp.deleted_at IS NULL
              AND cp.order_submission_id <> $3::uuid
              AND os2.deleted_at IS NULL
              AND regexp_replace(COALESCE(os2.order_num, ''), '[^0-9]', '', 'g') = $4
              AND regexp_replace(COALESCE(os2.phone, ''), '[^0-9]', '', 'g') = $5
            ORDER BY cp.seq
            LIMIT 1`,
          [sheetId, tabName, orderSubmissionId,
           _digits(orderData.orderNum), _digits(orderData.phone)]);
        /* ★★ 2차 방어 — **링크를 타지 않고 표에 적힌 주문번호로도** 본다 (2026-08-19 실사고).
             위 1차 방어는 `cp.order_submission_id → os2` 조인으로 판정한다. 그래서 그 **링크가
             오염되면**(다른 주문을 가리키면) 이미 반영된 줄을 보지 못하고 새 빈 슬롯을 먹는다 —
             10분 복구 크론이 매 주기 한 줄씩, 「8/3(쿠팡)위프_블랙 탈취제」 권정현 한 사람에게만
             11줄을 만들었다(16:40~18:20). 링크 오염 하나가 줄 오삭제와 줄 중복 생성 두 방향으로
             동시에 사고를 냈다.
             ★ 판정 값은 **담당자가 표에서 눈으로 보는 주문번호** — 중복 정리(`dedupeRows`)와
               **같은 SQL 조각**(`tableOrderNumSql`)을 쓴다. 두 기능이 다른 규칙으로 "표 주문번호"를
               뽑으면 한쪽은 지우고 다른 쪽은 또 만드는 상태가 된다.
             ★ **명의(phone8)까지 같을 때만** 중복으로 본다 — 표 주문번호만으로는 담당자가 옆 줄에
               같은 번호를 적어 둔 경우까지 막아 정상 주문이 표에 못 들어간다(모르면 막지 않는다).
             ★ 연락처를 8자리로 못 만들면 이 검사를 건너뛴다(fail-open). */
        if (!dup.length && String(_digits(orderData.phone)).length >= 8) {
          const { rows: dupRow } = await client.query(
            `SELECT cp.seq, cp.order_submission_id
               FROM campaign_participants cp
              WHERE cp.sheet_id = $1 AND cp.tab_name = $2 AND cp.deleted_at IS NULL
                AND (cp.order_submission_id IS NULL OR cp.order_submission_id <> $3::uuid)
                AND ${tableOrderNumSql('cp')} = $4
                AND cp.phone8 = $5
              ORDER BY cp.seq
              LIMIT 1`,
            [sheetId, tabName, orderSubmissionId,
             _digits(orderData.orderNum), String(_digits(orderData.phone)).slice(-8)]);
          if (dupRow.length) dup = dupRow;
        }
        if (dup.length) {
          // 이미 반영된 구매다. 새 줄을 만들지 않고 그 줄을 가리켜 돌려준다.
          //   ★ 기존 줄의 `order_submission_id` 는 **바꾸지 않는다** — 링크를 빼앗으면 원래 주문이
          //     "미반영"으로 되살아나 복구 잡이 다시 줄을 만든다(막으려던 사고의 재현).
          if (!suppliedClient) await client.query('ROLLBACK');
          /* ★ 표 주문번호로 찾은 줄은 **링크가 비어 있을 수 있다**(담당자 수기 입력 줄).
               그때 `String(null)` 은 문자열 "null" 이 되어 로그·응답이 거짓을 말한다. */
          const dupOf = dup[0].order_submission_id ? String(dup[0].order_submission_id) : null;
          logger.warn(`[sheetlessOrder] 같은 구매가 이미 반영됨 tab=${tabName} seq=${dup[0].seq} ` +
            `os=${orderSubmissionId} 기존os=${dupOf || '(링크 없음 — 표 주문번호로 확인)'} — 새 줄을 만들지 않는다`);
          return { ok: true, written: false, reason: 'duplicate_row',
                   seq: Number(dup[0].seq), duplicateOf: dupOf };
        }
      }
      /* ★★ Q&A체험단(결정 321) — 줄 = 날짜별 자리. 자리는 신청 때 정해지고 주문은 **그 줄 번호로만** 들어온다.
         번호 없이 온 주문이 아무 빈 줄(다른 날·공개 자리)을 먹거나 맨 뒤에 줄을 덧붙이지 않게 여기서 멈춘다. */
      if (!cur.length && await require('./qnaSlots.service').isQnaTab(client, sheetId, tabName)) {
        if (!suppliedClient) await client.query('ROLLBACK');
        logger.warn(`[sheetlessOrder] Q&A 탭 — 자리 번호 없는 주문은 줄에 넣지 않음 tab=${tabName} os=${orderSubmissionId}`);
        return { ok: false, reason: 'qna_slot_required' };
      }
      /* ★★ 네이버예약리뷰(결정 407) — 같은 규율: 줄 = 업체가 정한 날짜 자리. 번호 없이 온 주문이 다른 날 자리를 먹거나
         맨 뒤에 날짜 없는 줄을 덧붙이지 않게 멈춘다(3단계 예약 제출은 신청 때 묶인 자리의 줄 번호로 들어온다). */
      if (!cur.length && await require('./bookingSlots.service').isBookingTab(client, sheetId, tabName)) {
        if (!suppliedClient) await client.query('ROLLBACK');
        logger.warn(`[sheetlessOrder] 예약리뷰 탭 — 자리 번호 없는 주문은 줄에 넣지 않음 tab=${tabName} os=${orderSubmissionId}`);
        return { ok: false, reason: 'booking_slot_required' };
      }
      /* ★★ 영수증리뷰(결정 420) — 같은 규율: 줄 = 영수증 한 장 자리. 번호 없이 온 주문이 남의 영수증 자리를 먹거나
         맨 뒤에 영수증 없는 줄을 덧붙이지 않게 멈춘다(3단계 참여는 배정된 영수증 자리의 줄 번호로 들어온다). */
      if (!cur.length && await require('./receiptPool.service').isReceiptPoolTab(client, sheetId, tabName)) {
        if (!suppliedClient) await client.query('ROLLBACK');
        logger.warn(`[sheetlessOrder] 영수증리뷰 탭 — 자리 번호 없는 주문은 줄에 넣지 않음 tab=${tabName} os=${orderSubmissionId}`);
        return { ok: false, reason: 'receipt_pool_required' };
      }
      /* ★★ 결정 328 — 블로그 작업에 **미리 등록된 블로거**(같은 연락처 · 주문 아직 없음)면 그 사람 줄을 쓴다.
         운영 기본(큐 반영) 경로는 줄 번호 없이 이 함수로 오므로 여기서 본다 — 안 보면 주문은 빈 줄로 가고
         블로그 주소가 적힌 본인 줄은 주문 없이 남는다(한 사람 두 줄). 블로그가 아닌 작업은 판정 함수가 null.
         ★ SAVEPOINT 로 감싼다 — 판정 쿼리가 실패해도 이 주문 기록 트랜잭션을 망가뜨리지 않고 종전 빈 줄 고르기로 간다.
         ★ 옵션이 정해진 줄과 주문 옵션이 다르면 그 줄을 쓰지 않는다(아래 옵션 불일치 거절로 주문이 멈추지 않게). */
      // ★ 큐 누락 복구는 로그인 번호 없이 다시 온다(Codex P2) — 그때는 원장에 남은 주문 연락처로 본다.
      const prePhone8 = _digits(loginPhone8).length >= 8 ? _digits(loginPhone8) : _digits(orderData.phone);
      if (!cur.length && prePhone8.length >= 8) {
        await client.query('SAVEPOINT blog_prereg');
        let pre = [];
        try {
          const preSeq = await require('./blogRegister.service').preRegisteredSeq(client, {
            sheetId, tabName, phone8: prePhone8, workboardId, lock: true });
          if (preSeq) {
            ({ rows: pre } = await client.query(
              `SELECT id, seq, option_text, row_json FROM campaign_participants
                WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3 AND deleted_at IS NULL AND order_submission_id IS NULL`,
              [sheetId, tabName, preSeq]));
          }
          await client.query('RELEASE SAVEPOINT blog_prereg');
        } catch (preErr) {
          await client.query('ROLLBACK TO SAVEPOINT blog_prereg');
          pre = [];
          logger.warn(`[sheetlessOrder] 사전등록 블로거 줄 판정 실패 — 빈 줄 고르기로 tab=${tabName}: ${preErr.message}`);
        }
        const preOpt = pre[0] && String(pre[0].option_text || '').trim();
        if (pre.length && (!scheduledOptionKey || !preOpt || preOpt === scheduledOptionKey
            || (process.env.WORKTABLE_STAGED_OPTION_MATCH !== '0' && _stagedLabelMatches(preOpt, scheduledOptionKey)))) {
          cur = pre;
          logger.info(`[sheetlessOrder] 사전등록 블로거 줄 사용 tab=${tabName} seq=${pre[0].seq} os=${orderSubmissionId}`);
          /* ★ 상품이 여러 개인 작업(Codex P2) — 등록은 상품을 고르지 않고 빈 줄에 앉혔으므로 그 줄에 미리 적힌 상품은 계획일 뿐이다.
               빈 줄을 새로 고른 것과 똑같이 **산 상품으로 맞춘다**(안 하면 「빈 칸만 채움」 규칙에 막혀 계획 상품이 남는다). */
          const prePick = scheduledOptionKey ? '' : String(orderData.selectedProduct || '').trim();
          if (prePick) {
            let productHeader = '';
            try { productHeader = require('./orderLedger.service').PRODUCT_HEADER; } catch (_) { productHeader = ''; }
            const plan = String(pre[0].option_text || '').trim()
              || (productHeader ? String(((pre[0].row_json || {})[productHeader]) == null ? '' : pre[0].row_json[productHeader]).trim() : '');
            const pw = await _productWriteFor(client, { sheetId, tabName, workboardId, productPick: prePick, labels: [plan] });
            if (pw.productWrite) { freshClaim = true; claimedProductKey = pw.productWrite; }
          }
        }
      }
      if (!cur.length) {
        /* ★★ 결정 346 — 상품이 정해진 주문이 **새 줄을 붙일 수 있는 주문**(정원 밖 허용 판정 단일 출처 + 무시트 탭)이면
             다른 상품으로 계획된 빈 줄을 가져가지 않는다(엄격 규칙). 판정은 아래 이어붙이기와 같은 함수·같은 탭 조건 —
             붙일 수 없는데 엄격하게 고르면 막다른 길(no_open_slot)이 되므로 둘 다 참일 때만. 결과는 아래에서 다시 쓴다. */
        const pickProduct = scheduledOptionKey ? '' : String(orderData.selectedProduct || '').trim();
        if (pickProduct && process.env.WORKTABLE_SLOT_PRODUCT_GUARD !== '0') {
          overflowAllowed = await _canAppendConfirmedOverflowOrder(client, orderSubmissionId, {
            allowMissingQueueRecoveryOverflow, allowConfirmedCampaignOverflow, workboardId,
          });
          if (overflowAllowed) {
            const { rows: stc } = await client.query(
              `SELECT COALESCE(sheetless, FALSE) AS sheetless FROM tab_configs
                WHERE sheet_id = $1 AND tab_name = $2 LIMIT 1`, [sheetId, tabName]);
            strictProduct = !!(stc.length && stc[0].sheetless);
          }
        }
        /* ★★ 빈 줄 고르기(2026-09-26 · 결정 182) — 옵션 일치 → **오늘 날짜 줄 → 날짜 없는·지난 줄 →
           앞날 줄(가까운 날부터)** 순. 종전에는 번호(seq) 순이라 오늘 산 사람이 앞날 줄을 먹고, 그 줄의
           날짜를 오늘로 바꿔 써서 날짜별 줄 수가 주문마다 틀어졌다. 판정은 `_pickOpenSlot` 한 곳.
           ★ 탭 잠금(pg_advisory_xact_lock) 안이라 후보를 읽고 JS 로 고른 뒤 잠가도 두 주문이 같은 줄을 집지 않는다. */
        const picked = await _pickOpenSlot(client, {
          sheetId, tabName, workboardId, scheduledOptionKey, orderSubmissionId, headers,
          productPick: scheduledOptionKey ? '' : String(orderData.selectedProduct || '').trim(),
          strictProduct,
          where: `
            WHERE ${openSlotRowSql('cp', { sheet: '$1', tab: '$2', workboard: '$3' })}
              AND (
                ($4 <> '' AND (NULLIF(btrim(COALESCE(cp.option_text, '')), '') IS NULL OR cp.option_text = $4))
                OR
                ($4 = '' AND (
                  NULLIF(btrim(COALESCE(cp.option_text, '')), '') IS NULL
                  OR NOT EXISTS (
                    SELECT 1
                      FROM order_submissions scope_os
                      JOIN campaign_applications scope_ca ON scope_ca.id = scope_os.campaign_application_id
                      JOIN campaign_options scope_co ON scope_co.campaign_id = scope_ca.campaign_id
                     WHERE scope_os.id = $5::uuid
                       AND COALESCE(scope_co.unit_kind, 'option') <> 'product'
                       AND scope_co.opt_key = cp.option_text
                  )
                ))
              )`,
        });
        cur = picked.rows;
        freshClaim = cur.length > 0;
        claimedProductKey = picked.productWrite || '';
        claimedRowOverlay = picked.rowOverlay == null ? null : String(picked.rowOverlay);
        claimedPlanFrom = picked.planFrom || '';
        strictAppendProduct = picked.strict ? (picked.productWrite || '') : '';
        relabelFrom = picked.relabelFrom;
        stagedFrom = picked.stagedFrom || '';
      }
      if (!cur.length) {
        /* ★★ 일반 주문은 준비된 정원 안의 빈 슬롯만 쓴다. 예외는 외부모집 수동 확정 주문,
           최근 48시간 내 큐 누락 복구 주문, 서버가 확정한 참여형 구매뿐이며 원장 필드와
           캠페인 상태를 같은 트랜잭션에서 다시 확인한다. */
        const confirmedOverflow = overflowAllowed != null ? overflowAllowed : await _canAppendConfirmedOverflowOrder(client, orderSubmissionId, {
          allowMissingQueueRecoveryOverflow, allowConfirmedCampaignOverflow, workboardId,
        });
        if (!confirmedOverflow) {
          if (!suppliedClient) await client.query('ROLLBACK');
          logger.warn(`[sheetlessOrder] 빈 슬롯 없음 — 일반 주문은 작업표를 늘리지 않음 tab=${tabName} os=${orderSubmissionId}`);
          return { ok: false, reason: 'no_open_slot' };
        }
        /* ★ 허용된 확정 주문만: 주문 데이터를 곧바로 채울 행을 하나 추가한다.
           append와 UPDATE는 같은 트랜잭션이므로 중간 실패 시 ROLLBACK되어 빈 행이 남지 않는다.
           ★ fail-closed — 무시트로 등록된 탭에서만 이어붙인다. */
        const { rows: tc } = await client.query(
          `SELECT COALESCE(sheetless, FALSE) AS sheetless FROM tab_configs
            WHERE sheet_id = $1 AND tab_name = $2 LIMIT 1`, [sheetId, tabName]);
        if (!tc.length || !tc[0].sheetless) {
          if (!suppliedClient) await client.query('ROLLBACK');
          return { ok: false, reason: 'no_open_slot' };
        }
        const appended = await require('./participants.service').appendSlot(client, {
          // ★ minSeq 2 — 빈 표의 1번 줄은 열 이름 줄이다(결정 098). 1번에 넣으면 장부가 그 줄을 건너뛰어 리뷰를 못 낸다.
          sheetId, tabName, tabGid: gid || null, workboardId, by: 'sheetless-order-append', minSeq: 2,
        });
        if (!appended) { if (!suppliedClient) await client.query('ROLLBACK'); return { ok: false, reason: 'append_failed' }; }
        logger.warn(`[sheetlessOrder] 확정된 초과 주문을 정원 밖에 기록 tab=${tabName} seq=${appended.seq} os=${orderSubmissionId}`);
        cur = [appended];
        // ★ 결정 346 — 엄격 규칙으로 붙인 새 줄: 상품 칸·배정 표식을 산 상품(작업표 표기)으로 적는다.
        if (strictAppendProduct) { freshClaim = true; claimedProductKey = strictAppendProduct; claimedRowOverlay = null; claimedPlanFrom = ''; }
      }
      seq = Number(cur[0].seq);
    }

    // ★ v2 「상품 · 옵션」 표식은 같은 선택이면 일치로 본다(고른 줄이든 미리 정해진 줄이든 — 옵션 표기만 다르다)
    if (!relabelFrom && cur[0] && scheduledOptionKey && cur[0].option_text && String(cur[0].option_text) !== scheduledOptionKey
        && !(process.env.WORKTABLE_STAGED_OPTION_MATCH !== '0' && _stagedLabelMatches(cur[0].option_text, scheduledOptionKey))) {
      if (!suppliedClient) await client.query('ROLLBACK');
      return { ok: false, reason: 'scheduled_option_mismatch' };
    }
    if (stagedFrom) {
      logger.info(`[sheetlessOrder] 「상품 · 옵션」 빈 줄 사용 tab=${tabName} seq=${cur[0].seq} ${stagedFrom} ← ${scheduledOptionKey} os=${orderSubmissionId}`);
    }
    let currentRowJson = (cur[0] && cur[0].row_json && typeof cur[0].row_json === 'object') ? cur[0].row_json : {};
    if (relabelFrom) {
      /* ★ 옵션 이름 바꿔 쓰기 — 그 줄의 옵션 칸 중 **옛 옵션 이름과 정확히 같은 칸만** 비운다.
         시스템이 배분해 적어 둔 값이라 바꿔도 되고, 관리자 작업지시(예: 포토리뷰)처럼 다른 값이
         적힌 칸은 그대로 둔다(옵션 칸 blank-only 규율 — 결정 018). */
      const { optionWriteColumns } = require('./orderLedger.service');
      const cleared = { ...currentRowJson };
      for (const i of optionWriteColumns(headers)) {
        const h = headers[i];
        if (h && String(cleared[h] == null ? '' : cleared[h]).trim() === relabelFrom) cleared[h] = '';
      }
      currentRowJson = cleared;
      logger.info(`[sheetlessOrder] 빈 줄 옵션 바꿔 쓰기 tab=${tabName} seq=${cur[0].seq} ${relabelFrom} → ${scheduledOptionKey} os=${orderSubmissionId}`);
    }
    /* ★ 처음 채우는 빈 줄 + 상품 단위 선택(상품 표기 2종 이상으로 짝지어진 경우)일 때만 상품 칸을
         실제 선택으로 덮는다. 값은 작업표 표기(claimedProductKey) — 표기를 섞지 않는다. */
    const productOverwrite = freshClaim && !!claimedProductKey;
    /* ★ 결정 346 — 다른 상품으로 계획된 빈 줄을 쓴 경우, 옵션 칸에 **옛 상품 이름과 정확히 같은 값**이 적혀 있으면 산 상품으로 바꾼다
         (옵션 이름 바꿔 쓰기와 같은 규율 — 시스템이 배분한 값만, 다른 작업지시가 적힌 칸은 그대로 · 결정 018). */
    if (productOverwrite && claimedPlanFrom && claimedPlanFrom !== claimedProductKey
        && process.env.WORKTABLE_SLOT_PRODUCT_GUARD !== '0') {
      const { optionWriteColumns } = require('./orderLedger.service');
      const relabeled = { ...currentRowJson };
      for (const i of optionWriteColumns(headers)) {
        const h = headers[i];
        if (h && String(relabeled[h] == null ? '' : relabeled[h]).trim() === claimedPlanFrom) relabeled[h] = claimedProductKey;
      }
      currentRowJson = relabeled;
      logger.info(`[sheetlessOrder] 다른 상품 빈 줄 상품 이름 바꿔 쓰기 tab=${tabName} seq=${cur[0] && cur[0].seq} ${claimedPlanFrom} → ${claimedProductKey} os=${orderSubmissionId}`);
    }
    const patchOrderData = productOverwrite ? { ...orderData, selectedProduct: claimedProductKey } : orderData;
    const built = buildRowPatch(headers, patchOrderData, currentRowJson, { productOverwrite });
    optionSuppressed = built.optionSuppressed;
    optionUnmapped = built.optionUnmapped || '';
    productSuppressed = built.productSuppressed || [];
    productUnmapped = built.productUnmapped || '';
    const merged = { ...currentRowJson, ...built.patch };

    const reviewerName = String(loginName || orderData.orderer || orderData.recipient || '').slice(0, 200);
    const recipientName = String(orderData.recipient || '').slice(0, 200);
    const p8 = _phone8(orderData.phone) || String(loginPhone8 || '').replace(/\D/g, '').slice(-8);
    // ★ 옵션은 리뷰어가 고른 값만 원장에 — 시트값 역주입 금지(C′ 규율). 빈 값이면 기존 값 보존.
    // ★ 상품 단위 + 처음 채우는 줄이면 배정 표식(option_text)도 실제 상품으로 맞춘다(다음 빈 줄 고르기가 이 표식을 본다).
    const optText = selectedOptKey || (productOverwrite ? claimedProductKey : '');

    if (cur.length) {
      const persisted = await client.query(
        `UPDATE campaign_participants
            SET row_json = $4::jsonb,
                reviewer_name  = COALESCE(NULLIF($5,''), reviewer_name),
                recipient_name = COALESCE(NULLIF($6,''), recipient_name),
                phone8         = COALESCE(NULLIF($7,''), phone8),
                option_text    = COALESCE(NULLIF($8,''), option_text),
                order_submission_id = $9::uuid,
                workboard_id = COALESCE($10::uuid, workboard_id),
                updated_by = 'sheetless-order', updated_at = NOW()
          WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3`,
        [sheetId, tabName, seq, JSON.stringify(merged), reviewerName, recipientName, p8, optText, orderSubmissionId, workboardId]);
      // UPDATE 대상이 사라졌다면 "완결"로 진행하면 안 된다. 이 함수의 성공은 실제 작업표 행과
      // 주문 원장이 연결됐다는 뜻이어야 한다.
      if (persisted.rowCount !== 1) {
        if (!suppliedClient) await client.query('ROLLBACK');
        return { ok: false, reason: 'workboard_row_not_linked', message: '선점한 작업표 행을 갱신하지 못했습니다.' };
      }
      /* ★★ 결정 227 — 처음 채운 빈 줄에 담당자가 손으로 적어 둔 상품이 **실제로 산 상품과 다르면** 그 손 글씨를 내린다.
           화면은 손 글씨를 줄 값보다 먼저 보여 주므로, 남겨 두면 고등어를 산 사람이 「옥돔」으로 보인다(업체 화면 포함).
         ★ 지우지 않는다 — 기록은 남기고 '취소됨'(reverted_by='system:order-fill')으로만 둔다(편집 이력에서 보인다).
         ★ 상품 단위 + 상품 2종 이상으로 짝지은 경우(productOverwrite)만. 같은 상품(표기만 다름)이면 그대로 둔다.
         ★ SAVEPOINT 격리 + throw 없음 — 이것 때문에 주문 기록이 실패하면 안 된다. */
      if (productOverwrite && claimedRowOverlay !== null && cur[0] && cur[0].id) {
        const n = v => String(v || '').replace(/\s+/g, '').toLowerCase();
        const sameAsBought = v => !!String(v || '').trim() && (n(v) === n(claimedProductKey)
          || n(resolveProductLabel(v, [claimedProductKey])) === n(claimedProductKey));
        await client.query('SAVEPOINT slot_overlay_retire');
        try {
          const { PRODUCT_HEADER } = require('./orderLedger.service');
          /* ★ 줄을 잠근 지금 **다시 읽는다**(Codex P2) — 고를 때 본 손 글씨가 그사이 바뀌었을 수 있다.
               지금 보이는 값(가장 최근 편집)이 산 상품과 같으면 그대로 두고, 다르면 **지금 읽은 편집만** 내린다
               (id 로 고정 — 이 사이에 담당자가 새로 고친 값은 건드리지 않는다). */
          const { rows: act } = await client.query(
            `SELECT id::text AS id, value_text FROM participant_edits
              WHERE sheet_id = $1 AND tab_name = $2 AND anchor_type = 'manual' AND anchor_value = $3
                AND field = $4 AND reverted_at IS NULL
              ORDER BY created_at DESC, participant_edits.id DESC`,
            [sheetId, tabName, String(cur[0].id), 'col:' + PRODUCT_HEADER]);
          let retired = 0;
          if (act.length && !sameAsBought(act[0].value_text)) {
            const r = await client.query(
              `UPDATE participant_edits SET reverted_at = NOW(), reverted_by = 'system:order-fill'
                WHERE id::text = ANY($1::text[]) AND reverted_at IS NULL`, [act.map(x => x.id)]);
            retired = r.rowCount;
          }
          await client.query('RELEASE SAVEPOINT slot_overlay_retire');
          if (retired) logger.info(`[sheetlessOrder] 빈 줄 손 글씨 상품 내림 tab=${tabName} seq=${seq} ${act[0].value_text || '(비워 둠)'} → ${claimedProductKey} n=${retired} os=${orderSubmissionId}`);
        } catch (e) {
          try { await client.query('ROLLBACK TO SAVEPOINT slot_overlay_retire'); } catch (_) {}
          logger.warn(`[sheetlessOrder] 빈 줄 손 글씨 상품 내림 실패(주문 기록은 계속): ${e.message}`);
        }
      }
    } else {
      // 행 번호가 명시됐어도 없는 번호에 일반 주문 행을 만들면, 오래된 행배정 값 하나가
      // 모집 인원을 넘는 빈 슬롯을 재생성한다. 위와 같은 확정 초과 주문만 예외로 허용한다.
      if (requestedSeq == null) {
        if (!suppliedClient) await client.query('ROLLBACK');
        return { ok: false, reason: 'no_open_slot' };
      }
      const confirmedOverflow = await _canAppendConfirmedOverflowOrder(client, orderSubmissionId, {
        allowMissingQueueRecoveryOverflow, allowConfirmedCampaignOverflow, workboardId,
      });
      if (!confirmedOverflow) {
        if (!suppliedClient) await client.query('ROLLBACK');
        logger.warn(`[sheetlessOrder] 없는 지정 행 거부 — 일반 주문은 작업표를 늘리지 않음 tab=${tabName} seq=${requestedSeq} os=${orderSubmissionId}`);
        return { ok: false, reason: 'no_open_slot' };
      }
      // 확정 초과 주문만: 표 끝을 넘어 배정된 그 자리에 완성 행을 만든다.
      //   ★ source='worktable' — `importTabFromIndex` 상태 CASE 가 인정하는 값(신규 값 금지).
      const inserted = await client.query(
        `INSERT INTO campaign_participants
           (sheet_id, tab_gid, tab_name, seq, reviewer_name, recipient_name, phone8,
            option_text, order_submission_id, row_json, workboard_id, source, updated_by, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::uuid,$10::jsonb,$11::uuid,'worktable','sheetless-order',NOW())
         ON CONFLICT (sheet_id, tab_name, seq) DO NOTHING
         RETURNING id`,
        [sheetId, gid || null, tabName, seq, reviewerName, recipientName, p8,
         optText || null, orderSubmissionId, JSON.stringify(merged), workboardId]);
      // 지정 행이 다른 행과 충돌해 INSERT가 0건이면, 종전에는 이후 단계가 그대로 진행되어
      // "큐 done + 작업표 미기록"이 될 수 있었다. 이 경우는 재시도 가능한 실패다.
      if (inserted.rowCount !== 1) {
        if (!suppliedClient) await client.query('ROLLBACK');
        return { ok: false, reason: 'workboard_row_not_linked', message: '지정 작업표 행이 이미 점유되어 주문을 연결하지 못했습니다.' };
      }
    }
    // SQL 성공 여부가 아니라, 이 주문이 목표 작업표 행에 실제 연결됐는지를 완료 조건으로 삼는다.
    // workboardId가 있는 통폐합 큐는 다른 작업보드의 동명 탭 행을 성공으로 오인하지 않는다.
    const { rows: linkedRows } = await client.query(
      `SELECT id FROM campaign_participants
        WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3
          AND order_submission_id = $4::uuid AND deleted_at IS NULL
          AND ($5::uuid IS NULL OR workboard_id = $5)
        FOR SHARE`,
      [sheetId, tabName, seq, orderSubmissionId, workboardId]
    );
    if (linkedRows.length !== 1) {
      if (!suppliedClient) await client.query('ROLLBACK');
      return { ok: false, reason: 'workboard_row_not_linked', message: '작업표 행과 주문 원장 연결을 검증하지 못했습니다.' };
    }
    // 주문원장에 이미 확정된 코드 신원을 작업표 참여행에도 그대로 전파한다. 여기서 이름/번호로
    // 다시 찾지 않으므로, 제출 후 프로필이 바뀌어도 이 행의 실제 참여자 귀속은 고정된다.
    await client.query(
      `UPDATE campaign_participants cp
          SET owner_reviewer_id = os.owner_reviewer_id,
              participant_identity_id = COALESCE(cp.participant_identity_id,os.participant_identity_id), updated_at=NOW()
         FROM order_submissions os
        WHERE cp.sheet_id = $1 AND cp.tab_name = $2 AND cp.seq = $3
          AND os.id = $4::uuid
          AND cp.order_submission_id=os.id AND cp.active=TRUE AND cp.deleted_at IS NULL
          AND os.owner_reviewer_id IS NOT NULL
          AND (cp.owner_reviewer_id IS NULL OR cp.owner_reviewer_id=os.owner_reviewer_id)`,
      [sheetId, tabName, seq, orderSubmissionId]
    );
    /* ── 번호·담당자 자동 채움 + 구매일자 기준 재번호 ────────────────────────────
       ★ 이어붙인 줄은 `row_json` 이 비어 있어 `번호`·`담당자` 가 영구 빈칸으로 남았다
         (매퍼가 그 두 칸을 쓰지 않는다). 여기서 그 탭 전체를 구매일자 순으로 다시 매긴다.
       ★★ **DB `seq` 는 건드리지 않는다** — 표시 번호(`row_json`)만 바뀐다.
       ★★ SAVEPOINT 격리 + 절대 throw 없음 — 번호 때문에 주문 기록을 잃지 않는다. */
    await require('./rowNumbering.service')
      .renumberTabInTx(client, { sheetId, tabName, by: 'auto-order' });

    if (!suppliedClient) await client.query('COMMIT');
  } catch (err) {
    try { if (!suppliedClient) await client.query('ROLLBACK'); } catch (_) {}
    if(suppliedClient)throw err;
    logger.error(`[sheetlessOrder] 작업표 기록 실패 tab=${tabName} seq=${seq}: ${err.message}`);
    return { ok: false, reason: 'write_failed', message: err.message };
  } finally {
    if (!suppliedClient) client.release();
  }

  // InTx callers own the transaction and run projections only after their COMMIT.
  if(suppliedClient)return {ok:true,seq,postCommit:{sheetId,tabName,orderSubmissionId,seq,by:'sheetless-order'}};

  // ── 장부 3권 재생성 — 이래야 리뷰어 검색·리뷰내역·홈 통계가 즉시 따라온다 ──
  let ledger = null;
  try {
    ledger = await require('./sheetlessLedger.service').rebuildLedgers({ sheetId, tabName, by: 'sheetless-order' });
  } catch (err) {
    // ★ 여기 실패는 "표엔 있는데 검색은 안 되는" 상태 → 주문을 완결로 찍지 않는다(다음 재시도가 메운다).
    logger.error(`[sheetlessOrder] 장부 재생성 실패 tab=${tabName}: ${err.message}`);
    return { ok: false, reason: 'ledger_failed', message: err.message };
  }

  // ── 주문 완결 + 신원 링크 ───────────────────────────────────────────
  //   ★ 신원 기록은 **기록 성공 후에만**(시트 경로와 같은 규율 — 낙관적 선기입이 교차노출을 만들었다).
  //   ★ `last_sheet_write_sig` 는 남기지 않는다 → 시트 역동기화 탐지가 이 주문을 건드리지 않는다.
  try {
    await markOrderWritten(orderSubmissionId, seq);
  } catch (err) {
    logger.warn(`[sheetlessOrder] 완결 표시 실패(기록은 완료): ${err.message}`);
  }
  try {
    const { recordParticipationLink } = require('./participation.service');
    const { rows: identityRows } = await db.query(
      `SELECT owner_reviewer_id AS "ownerReviewerId", participant_identity_id AS "participantIdentityId"
         FROM order_submissions WHERE id = $1`, [orderSubmissionId]
    );
    const codeIdentity = identityRows[0] || {};
    await recordParticipationLink({
      sheetId, tabName, rowIndex: seq, phone8: loginPhone8,
      phone: orderData.phone, name: loginName || orderData.orderer, source: 'sheetless_order',
      ownerReviewerId: codeIdentity.ownerReviewerId, participantIdentityId: codeIdentity.participantIdentityId });
    await ledgerSvc.recordReviewIdentity({
      sheetId, tabName, tabGid: gid, rowIndex: seq, phone8: loginPhone8,
      phone: orderData.phone, name: loginName || orderData.orderer, recipient: orderData.recipient });
  } catch (err) {
    logger.warn(`[sheetlessOrder] 신원 링크 기록 실패(무시): ${err.message}`);
  }

  if (optionSuppressed.length) {
    logger.warn(`[sheetlessOrder] 옵션 칸 보존(blank-only) tab=${tabName} seq=${seq} ` +
      optionSuppressed.map(s => `${s.header}: "${s.cur}" 유지`).join(' · '));
  }

  /* ★ 기입할 옵션 칸이 아예 없으면 **소리 내어 알린다** — 조용히 사라지지 않게(2026-08-20).
     조치는 [⋯] → [🧩 옵션 열](칸 생성 + 소급 기입). 관측 실패가 완결을 막지 않는다. */
  if (optionUnmapped) {
    logger.warn(`[sheetlessOrder] ⚠️ 옵션 기입 칸 없음 — 리뷰어가 고른 옵션이 표에 안 들어감 ` +
      `tab=${tabName} seq=${seq} 선택="${optionUnmapped}" os=${orderSubmissionId}`);
    try {
      require('./errorLog.service').logAbnormal({
        flow: 'order_mirror', step: 'option_column_missing', severity: 'warn',
        error: new Error(`option column missing: "${optionUnmapped}"`),
        context: { sheetId, tabName, tabGid: gid, sheetRow: seq, orderSubmissionId },
      });
    } catch (_) { /* 관측 실패가 쓰기를 막지 않는다 */ }
  }

  if (productSuppressed.length) {
    logger.warn(`[sheetlessOrder] 상품 칸 보존(blank-only) tab=${tabName} seq=${seq} ` +
      productSuppressed.map(s => `${s.header}: "${s.cur}" 유지`).join(' · '));
  }

  /* ★ 138 — 「상품」 칸이 없어 **리뷰어가 고른 상품이 표에서 사라지는** 경우. 옵션 칸과 같은 규율:
     조용히 넘기지 않는다. 조치는 공고 저장(연결 작업표에 상품 칸 보장). */
  if (productUnmapped) {
    logger.warn(`[sheetlessOrder] ⚠️ 상품 기입 칸 없음 — 리뷰어가 고른 상품이 표에 안 들어감 ` +
      `tab=${tabName} seq=${seq} 선택="${productUnmapped}" os=${orderSubmissionId}`);
    try {
      require('./errorLog.service').logAbnormal({
        flow: 'order_mirror', step: 'product_column_missing', severity: 'warn',
        error: new Error(`product column missing: "${productUnmapped}"`),
        context: { sheetId, tabName, tabGid: gid, sheetRow: seq, orderSubmissionId },
      });
    } catch (_) { /* 관측 실패가 쓰기를 막지 않는다 */ }
  }

  logger.info(`[sheetlessOrder] 즉시 완결 tab=${tabName} seq=${seq} os=${orderSubmissionId}${recovered ? ' (복구)' : ''}`);
  return { ok: true, written: true, seq, ledger, optionSuppressed, optionUnmapped, productSuppressed, productUnmapped };
}

/**
 * 과거 첫 탈시트 배포 구간의 주문은 order_submissions에만 있고 작업보드 행이 없을 수 있다.
 * 이 복구는 그런 주문만 골라 이미 준비된 빈 작업보드 슬롯에 연결한다.
 * 외부 시트/GAS 호출은 전혀 하지 않으며, 각 행은 writeOrderToWorktable의 잠금으로 선점된다.
 */
/**
 * 전환 중 누락된 공고→작업보드 연결을, 사람이 입력한 제목이 아닌 이미 저장된
 * work-order 식별자로만 되살린다. 후보가 불명확하면 연결하지 않아 복구도 보류한다.
 */
async function reconcileCampaignWorktableLinks() {
  const db = getPool();
  const { rows } = await db.query(
    `WITH candidates AS (
       SELECT rc.id, wo.linked_tab_sheet_id, wo.linked_tab_name, wo.linked_tab_gid
         FROM recruit_campaigns rc
         JOIN work_orders wo
           ON (rc.source_work_order_id = wo.id OR wo.linked_campaign_id = rc.id)
        WHERE COALESCE(rc.linked_sheet_id, '') = ''
          AND COALESCE(rc.linked_tab_name, '') = ''
          AND wo.deleted_at IS NULL
          AND COALESCE(wo.linked_tab_sheet_id, '') <> ''
          AND COALESCE(wo.linked_tab_name, '') <> ''
          AND EXISTS (
            SELECT 1 FROM tab_configs tc
             WHERE tc.sheet_id = wo.linked_tab_sheet_id
               AND tc.tab_name = wo.linked_tab_name
               AND COALESCE(tc.sheetless, FALSE) = TRUE
          )
     )
     UPDATE recruit_campaigns rc
        SET linked_sheet_id = c.linked_tab_sheet_id,
            linked_tab_name = c.linked_tab_name,
            linked_tab_gid = COALESCE(c.linked_tab_gid, ''),
            updated_at = NOW()
       FROM candidates c
      WHERE rc.id = c.id
      RETURNING rc.id, rc.linked_sheet_id, rc.linked_tab_name, rc.linked_tab_gid`
  );
  return { linked: rows.length, items: rows };
}

/**
 * @param {number}  [o.limit=100]
 * @param {number|null} [o.sinceHours=null]  최근 N시간 내 제출분만(주기 잡용 폭발반경 제한).
 *   ★ null = 전체(사람이 부르는 수동 복구). 주기 잡은 반드시 창을 준다 — 옛 고아 주문까지
 *     자동으로 줄을 이어붙이면 8/18 중복 사고와 같은 대량 append 가 무인으로 일어난다.
 * @param {string[]|null} [o.orderSubmissionIds=null] 지정 주문만 복구. []는 0건이다.
 * @param {boolean} [o.dryRun=false] 대상만 조회하고 쓰지 않는다.
 */
async function recoverUnwrittenSheetlessOrders({
  limit = 100,
  sinceHours = null,
  by = 'sheetless-order-recovery',
  orderSubmissionIds = null,
  dryRun = false,
} = {}) {
  const db = getPool();
  const lim = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 1000);
  const win = (sinceHours == null) ? null : Math.min(Math.max(parseInt(sinceHours, 10) || 0, 1), 24 * 30);
  const ids = Array.isArray(orderSubmissionIds)
    ? orderSubmissionIds.map(id => String(id).trim()).slice(0, 100)
    : null;
  // 미리보기는 링크 보정 UPDATE까지 포함해 쓰기가 전혀 없어야 한다.
  // 지정 복구도 실행 중 새 후보를 만들어 미리보기보다 범위가 넓어지면 안 된다.
  const links = (dryRun || ids !== null) ? { linked: 0 } : await reconcileCampaignWorktableLinks();
  const { rows } = await db.query(
    `SELECT os.id, os.submitted_at, os.orderer, os.recipient, os.user_id, os.phone, os.address,
            os.bank, os.account, os.depositor, os.price, os.date_str, os.order_num,
            os.memo, os.selected_opt_key, os.selected_product,
            ca.phone8 AS login_phone8, ca.owner_phone8, r.name AS login_name,
            rc.linked_sheet_id, rc.linked_tab_name, rc.linked_tab_gid,
            tc.workboard_id
       FROM order_submissions os
       JOIN campaign_applications ca
         ON (os.campaign_application_id = ca.id
             OR ca.order_submission_id = os.id
             OR ca.late_order_id = os.id)
       JOIN recruit_campaigns rc ON rc.id = ca.campaign_id
       LEFT JOIN tab_configs tc
         ON tc.sheet_id = rc.linked_sheet_id AND tc.tab_name = rc.linked_tab_name
        AND COALESCE(tc.sheetless, FALSE) = TRUE
       LEFT JOIN workboards w ON w.id = tc.workboard_id AND w.state = 'active'
       LEFT JOIN reviewers r ON r.phone8 = COALESCE(ca.owner_phone8, ca.phone8)
      WHERE os.deleted_at IS NULL
        AND COALESCE(rc.linked_sheet_id, '') <> ''
        AND COALESCE(rc.linked_tab_name, '') <> ''
        AND tc.workboard_id IS NOT NULL AND w.id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM campaign_participants cp
           WHERE cp.order_submission_id = os.id AND cp.deleted_at IS NULL
        )
        AND ($2::int IS NULL OR os.submitted_at > NOW() - ($2 || ' hours')::interval)
        AND ($3::uuid[] IS NULL OR os.id = ANY($3::uuid[]))
     UNION ALL
     /* ★ 결정 213: 작업보드 외부모집 수동제출(공고 없이 탭 단위) — 신청 기록이 없고, 무시트면 원장이 줄을 먼저 잡지
        않아(sheet_row 없음) 일반 복구(시트 행 기준)에도 위 갈래(신청 기준)에도 걸리지 않는다. 그 탭 좌표로 다시 쓴다. */
     SELECT os.id, os.submitted_at, os.orderer, os.recipient, os.user_id, os.phone, os.address,
            os.bank, os.account, os.depositor, os.price, os.date_str, os.order_num,
            os.memo, os.selected_opt_key, os.selected_product,
            RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8) AS login_phone8,
            NULL AS owner_phone8, os.recipient AS login_name,
            os.sheet_id AS linked_sheet_id, os.tab_name AS linked_tab_name, COALESCE(os.tab_gid, os.gid) AS linked_tab_gid,
            tc.workboard_id
       FROM order_submissions os
       JOIN tab_configs tc
         ON tc.sheet_id = os.sheet_id AND tc.tab_name = os.tab_name
        AND COALESCE(tc.sheetless, FALSE) = TRUE
       JOIN workboards w ON w.id = tc.workboard_id AND w.state = 'active'
      WHERE os.deleted_at IS NULL
        AND os.source = 'admin_external'
        AND os.campaign_application_id IS NULL
        AND os.sheet_row IS NULL
        AND NOT EXISTS (SELECT 1 FROM campaign_applications ca2 WHERE ca2.order_submission_id = os.id OR ca2.late_order_id = os.id)
        AND NOT EXISTS (
          SELECT 1 FROM campaign_participants cp
           WHERE cp.order_submission_id = os.id AND cp.deleted_at IS NULL
        )
        AND ($2::int IS NULL OR os.submitted_at > NOW() - ($2 || ' hours')::interval)
        AND ($3::uuid[] IS NULL OR os.id = ANY($3::uuid[]))
      ORDER BY submitted_at ASC
      LIMIT $1`, [lim, win, ids]);

  const result = {
    linked: links.linked,
    scanned: rows.length,
    sinceHours: win,
    dryRun: !!dryRun,
    written: 0,
    failed: 0,
    noOpenSlot: 0,
    items: [],
  };
  if (dryRun) {
    result.items = rows.map(row => ({
      orderSubmissionId: row.id,
      name: row.orderer || row.recipient || '',
      submittedAt: row.submitted_at || null,
    }));
    return result;
  }
  for (const row of rows) {
    let out;
    try {
      await db.query(
        `UPDATE order_submissions SET workboard_id=$2::uuid, sheet_error=NULL, updated_at=NOW()
          WHERE id=$1::uuid AND workboard_id IS NULL`,
        [row.id, row.workboard_id]
      );
      out = await writeOrderToWorktable({
        sheetId: row.linked_sheet_id, tabName: row.linked_tab_name, tabGid: row.linked_tab_gid || '',
        orderSubmissionId: row.id, workboardId: row.workboard_id,
        loginPhone8: row.login_phone8 || row.owner_phone8 || '', loginName: row.login_name || row.orderer || '',
        recovered: true, allowConfirmedCampaignOverflow: true,
        orderData: {
          orderer: row.orderer, recipient: row.recipient, userId: row.user_id, phone: row.phone,
          address: row.address, bank: row.bank, account: row.account, depositor: row.depositor,
          price: row.price, dateStr: row.date_str, orderNum: row.order_num, memo: row.memo,
          selectedOptKey: row.selected_opt_key,
          selectedProduct: row.selected_product,   // ★ 138 — 복구 재기록도 같은 상품값
        },
      });
      if (out.ok) {
        if (out.reason === 'duplicate_row') {
          await require('./orderLedger.service').markOrderWritten(row.id, out.seq || null);
        }
        result.written++;
      }
      else {
        result.failed++;
        if (out.reason === 'no_open_slot') result.noOpenSlot++;
        await require('./orderLedger.service').markOrderMirrorFailed(row.id, out.message || out.reason);
      }
    } catch (err) {
      out = { ok: false, reason: 'exception', message: err.message };
      result.failed++;
      await require('./orderLedger.service').markOrderMirrorFailed(row.id, err);
    }
    result.items.push({
      orderSubmissionId: row.id,
      name: row.orderer || row.recipient || '',
      ok: !!out.ok,
      reason: out.reason || null,
      seq: out.seq || null,
    });
  }
  logger.info(`[sheetlessOrder] 과거 작업보드 복구 by=${by} scanned=${result.scanned} written=${result.written} failed=${result.failed}`);
  return result;
}

/**
 * 작업보드 줄은 **이미 있는데** 원장만 미완결(`failed` 등)로 굳은 주문의 완결 표시를 정정한다.
 *
 * ═══════════════════════════════════════════════════════════════════════
 * ★★ 왜 필요한가 — `writeOrderToWorktable` 이 줄을 **커밋한 뒤** 장부 재생성(`ledger_failed`)이나
 *   예외로 빠지면 호출부가 그 주문을 `failed` 로 강등한다. 화면(작업보드·리뷰어 리뷰 내역)에는
 *   이미 보이는데 원장만 미완결이라 ① `order_unmirrored` 비정상로그가 계속 쌓이고
 *   ② 미반영 집계가 부풀어 **다음 진짜 사고를 가린다**. `campaign:*` 좌표는 큐 리컨실에서
 *   제외돼(orderLedger `NOT LIKE 'campaign:%'`) 스스로 풀릴 길이 없다.
 *
 * ★★ 판정 근거는 딱 하나 — **`campaign_participants.order_submission_id` 링크**.
 *   그 링크는 `writeOrderToWorktable` 이 **기록 성공 후에만** 남긴다(낙관적 선기입 금지 규율).
 *   즉 링크가 있다 = 그 주문이 실제로 그 줄에 반영됐다. 복구 잡이 "이미 반영됨"을 판정하는
 *   근거와 **같은 것**을 쓴다(사본 0).
 * ★ 소프트삭제된 줄(`deleted_at`)은 근거가 아니다 — [줄 정리]로 내린 줄이면 그 주문은
 *   반영된 게 아니다(그대로 미완결로 남겨 복구 잡이 다시 줄을 만들게 둔다).
 * ★★ 상태 화이트리스트(완화 금지) — `failed`·`pending`·`pending_no_row` 만.
 *   `canceled`(취소된 주문을 되살리면 안 됨) · `queued`(인플라이트) · `stuck_manual`(사람이
 *   수동 입력해야 하는 표시) · `conflict` 는 건드리지 않는다.
 * ★ 완결 표시는 `markOrderWritten` **단일 출처**로 한다(UPDATE 사본을 두면 `sheet_error`·
 *   `sheet_written_at` 처리가 갈린다).
 * ★ dryRun 기본 — 세어 보고 나서 사람이 실행한다.
 * ═══════════════════════════════════════════════════════════════════════
 *
 * @returns {Promise<{scanned:number, repaired:number, dryRun:boolean, byStatus:object, items:Array}>}
 */
const REPAIRABLE_MIRROR_STATUSES = ['failed', 'pending', 'pending_no_row'];

async function repairWrittenMarkForBoardRows({ limit = 500, dryRun = true, by = 'mirror-repair', orderSubmissionIds = null } = {}) {
  const db = getPool();
  const lim = Math.min(Math.max(parseInt(limit, 10) || 500, 1), 2000);
  // null = 필터 미지정(기존 전체 복구), [] = 명시적으로 선택한 주문 없음(0건)이다.
  const ids = Array.isArray(orderSubmissionIds)
    ? [...new Set(orderSubmissionIds.map(v => String(v || '').trim()).filter(Boolean))]
    : null;
  const { rows } = await db.query(
    `SELECT os.id, os.mirror_status, os.tab_name,
            (SELECT MIN(cp.seq) FROM campaign_participants cp
              WHERE cp.order_submission_id = os.id
                AND cp.deleted_at IS NULL AND cp.active = TRUE
                AND (os.workboard_id IS NULL OR cp.workboard_id = os.workboard_id)) AS seq
       FROM order_submissions os
      WHERE os.deleted_at IS NULL
        -- 무시트 참여형 좌표 + 옛 시트 좌표로 남았지만 작업보드에 연결된 주문(2026-10-24 실측 20건 — #1297 재작성)
        AND (os.sheet_id LIKE 'campaign:%' OR os.workboard_id IS NOT NULL)
        AND os.mirror_status = ANY($1::text[])
        AND EXISTS (SELECT 1 FROM campaign_participants cp
                     WHERE cp.order_submission_id = os.id
                       AND cp.deleted_at IS NULL AND cp.active = TRUE
                       AND (os.workboard_id IS NULL OR cp.workboard_id = os.workboard_id))
        AND ($3::uuid[] IS NULL OR os.id = ANY($3::uuid[]))
      ORDER BY os.submitted_at ASC
      LIMIT $2`, [REPAIRABLE_MIRROR_STATUSES, lim, ids]);

  const byStatus = {};
  rows.forEach(r => { byStatus[r.mirror_status] = (byStatus[r.mirror_status] || 0) + 1; });
  const result = { scanned: rows.length, repaired: 0, dryRun: !!dryRun, byStatus, items: [] };
  if (dryRun) {
    result.items = rows.slice(0, 50).map(r => ({ orderSubmissionId: r.id, from: r.mirror_status, seq: r.seq }));
    return result;
  }

  const { markOrderWritten } = require('./orderLedger.service');
  for (const r of rows) {
    try {
      await markOrderWritten(r.id, r.seq);
      result.repaired++;
      result.items.push({ orderSubmissionId: r.id, from: r.mirror_status, seq: r.seq, ok: true });
    } catch (err) {
      logger.warn(`[sheetlessOrder] 완결 표시 정정 실패 os=${r.id}: ${err.message}`);
      result.items.push({ orderSubmissionId: r.id, from: r.mirror_status, ok: false, error: err.message });
    }
  }
  /* 원인이 사라진 리뷰어 비정상로그(`order_unmirrored`)는 그 함수가 스스로 정리한다 — 사본 0. */
  try { await require('./reviewerEventLog.service').autoResolveHealed(); } catch (_) { /* fail-soft */ }
  logger.info(`[sheetlessOrder] 완결 표시 정정 by=${by} scanned=${result.scanned} repaired=${result.repaired}`);
  return result;
}

// No BEGIN/COMMIT/whole ROLLBACK or second pool client. Caller must hold lifecycle scope.
async function writeOrderToWorktableInTx(client,args={}){
  if(!client||typeof client.query!=='function')throw new TypeError('Transaction client required');
  const result=await writeOrderToWorktable(args,client);
  if(!result.ok){const e=new Error(result.message||result.reason);e.code=result.reason;throw e;}
  return result;
}
module.exports = {
  writeOrderToWorktableInTx,
  writeOrderToWorktable,
  repairWrittenMarkForBoardRows,
  REPAIRABLE_MIRROR_STATUSES,
  reconcileCampaignWorktableLinks,
  recoverUnwrittenSheetlessOrders,
  buildRowPatch,
  resolveProductLabel,
  listProductChoices,
  stagedLabelMatches: _stagedLabelMatches,   // 결정 392 — 빈 줄 「상품 · 옵션」 표시 ↔ 옵션 짝(R1 옵션 인원 검사가 같은 규칙을 쓴다)
  stagedSlotRows,                            // 결정 394 — 「상품 · 옵션」 빈 줄 후보 거르기(주문 줄 고르기와 작업보드 옵션 줄 다시 나누기가 같은 함수)
  __canAppendConfirmedOverflowOrderForTest: _canAppendConfirmedOverflowOrder,
  __pickOpenSlotForTest: _pickOpenSlot,
  __setPoolForTest,
};
