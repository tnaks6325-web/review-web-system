/**
 * paybackLedgerFeed.service.js — 인트라넷 재무(페이백 장부)가 가져가는 지급 기록 (읽기 전용 · 결정 290)
 *
 * 인트라넷이 `X-Intake-Key` 로 끌어간다(order.routes `/payback-ledger/*`). 리뷰웹은 아무것도 쓰지 않는다.
 *
 * ★ 내보내는 것 = **지급이 끝난 건(payment_batch_items.status='paid')의 금액·시각·작업 키**뿐.
 *   리뷰어 이름·phone8·은행·계좌·예금주는 싣지 않는다 — 인트라넷 재무에는 필요 없고,
 *   개인정보가 새던 입구를 되살리지 않는다는 규율(결정 186 92번)과 같은 이유다.
 * ★ 금액은 회차에 박제된 값 그대로(결정 108 스냅샷) — 여기서 다시 계산하지 않는다.
 *   단, 관리자가 금액 조정을 승인한 건은 승인 기록의 실제 이체금액(EFFECTIVE_ITEMS_SQL).
 * ★ 작업 → 계약 연결은 회차와 따로 싣는다(summary.tabs). 연결은 지급 뒤에 생기거나 바뀔 수 있어서
 *   회차 지문(fingerprint)에 섞으면 인트라넷이 바뀐 연결을 다시 가져오지 못한다.
 *   판정 순서 = 탭 ↔ 계약 링크(trackb_settlement_links) > 그 탭의 작업오더(명시 링크 > 직접 연결)의 계약.
 *
 * ★ 케이뱅크 미리 보내기(결정 452) — summary 에 `works`(작업별 계획 금액·은행·마감·남은 줄)와 `kbank_balance` 를 **더한다**.
 *   인트라넷이 작업이 시작될 때 보낼 돈(계획 제품비 + 계획 리뷰비)을 장부에 올리고, 마감되면 상계한다. 여기서는 읽기만 한다.
 * ★ 인원이 바뀐 작업 감지(결정 552) — `works` 맨 뒤에 `recruit_state`·`filled_count`·`filled_product` 를 더한다. 인원·금액 판단은 인트라넷이 한다.
 */
'use strict';

const pool = require('../db/pool');
const { logger } = require('../utils/logger');
const { filledOverlaySql, anchorColsSql, FILLED_FIELDS } = require('../utils/rowNumbering');
const { extractAmountNumber, rowAmountIsExplicitZero } = require('../utils/paymentAmount');
const { loadWorkboardAmounts, workboardAmountKey } = require('./paymentWorkboardAmount.service');
const { resolveReviewFee } = require('../utils/campaignFee');
const { resolveWorkKind } = require('../utils/workKind');
const { rawHasDualChannels } = require('../utils/dualChannel');
const { isEmptyQtyTiers } = require('./productOptions.service');
const { PAYMENT_COL_KEYWORDS } = require('./search.service');
const { WORK_ORDER_TABS_SQL } = require('./workOrderTabs');

const MAX_BATCHES_PER_CALL = 20;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* 지급 건의 「실제로 나간 금액」 — 관리자가 금액 조정을 승인한 건(payment_amount_mismatch_reconciliations, migration 150)은
   회차 박제값을 덮어쓰지 않고 승인 기록에 실제 이체금액·상품값·리뷰비를 따로 남긴다. 그 건은 승인 기록 값을 쓴다(Codex PR #1691).
   회차 합계·지문·건 목록이 모두 이 한 정의를 읽는다(사본 0). */
const EFFECTIVE_ITEMS_SQL = `
  SELECT i.id, i.batch_id, i.sheet_id, i.tab_name, i.row_index, i.campaign_id, i.status, i.paid_at,
         CASE WHEN r.batch_item_id IS NULL THEN i.product_price ELSE ROUND(r.workboard_product_amount)::int END AS product_price,
         CASE WHEN r.batch_item_id IS NULL THEN i.review_fee    ELSE ROUND(r.review_fee)::int END              AS review_fee,
         CASE WHEN r.batch_item_id IS NULL THEN i.amount        ELSE ROUND(r.actual_amount)::int END           AS amount,
         (r.batch_item_id IS NOT NULL) AS adjusted,
         i.amount AS snapshot_amount,
         i.direct_kind, i.direct_work_name, i.direct_manual_ref, i.direct_link_row_index
    FROM payment_batch_items i
    LEFT JOIN payment_amount_mismatch_reconciliations r ON r.batch_item_id = i.id`;

const _num = v => (v == null ? 0 : Number(v));
const _iso = v => (v ? new Date(v).toISOString() : null);

/** 회차별 합계와 지문 — 인트라넷은 지문이 바뀐 회차의 건만 다시 가져간다. */
async function batchSummaries(db = pool) {
  const { rows } = await db.query(
    `SELECT b.id, b.seq, b.bank, b.status, b.created_at, b.applied_at,
            COUNT(i.id) FILTER (WHERE i.status = 'paid')::int                    AS paid_count,
            COALESCE(SUM(i.product_price) FILTER (WHERE i.status = 'paid'), 0)    AS product_sum,
            COALESCE(SUM(i.review_fee)    FILTER (WHERE i.status = 'paid'), 0)    AS fee_sum,
            COALESCE(SUM(i.amount)        FILTER (WHERE i.status = 'paid'), 0)    AS amount_sum,
            COUNT(i.id) FILTER (WHERE i.status = 'pending')::int                 AS pending_count,
            COALESCE(SUM(i.amount)        FILTER (WHERE i.status = 'pending'), 0) AS pending_amount,
            MIN(i.paid_at) FILTER (WHERE i.status = 'paid')                       AS first_paid_at,
            MAX(i.paid_at) FILTER (WHERE i.status = 'paid')                       AS last_paid_at,
            md5(COALESCE(string_agg(
                  i.id::text || ':' || i.product_price || ':' || i.review_fee || ':' || i.amount || ':' || COALESCE(i.paid_at::text, ''),
                  ',' ORDER BY i.id) FILTER (WHERE i.status = 'paid'), '')) AS fingerprint
       FROM payment_batches b
       LEFT JOIN (${EFFECTIVE_ITEMS_SQL}) i ON i.batch_id = b.id
      GROUP BY b.id
      ORDER BY b.created_at, b.id`);
  return rows.map(r => ({
    id: r.id,
    seq: _num(r.seq),
    bank: r.bank,
    status: r.status,
    created_at: _iso(r.created_at),
    applied_at: _iso(r.applied_at),
    paid_count: _num(r.paid_count),
    product_sum: _num(r.product_sum),
    fee_sum: _num(r.fee_sum),
    amount_sum: _num(r.amount_sum),
    pending_count: _num(r.pending_count),
    pending_amount: _num(r.pending_amount),
    first_paid_at: _iso(r.first_paid_at),
    last_paid_at: _iso(r.last_paid_at),
    fingerprint: r.fingerprint,
  }));
}

/** 지급 건이 있는 작업(탭)마다 계약·작업오더·업체 연결. */
async function tabLinks(db = pool) {
  const { rows } = await db.query(
    `WITH t AS (SELECT DISTINCT sheet_id, tab_name FROM payment_batch_items WHERE status = 'paid' AND sheet_id <> '')   -- 결정 455 — 리뷰웹 밖 작업(작업표 없음)은 작업 연결 대상이 아니다
     SELECT t.sheet_id, t.tab_name,
            COALESCE(NULLIF(tc.display_name, ''), t.tab_name) AS tab_label,
            sl.sales_id AS link_sales_id, sl.contract_number AS link_contract_number,
            wo.id AS work_order_id, wo.title AS work_title,
            wo.sales_id AS wo_sales_id, wo.contract_number AS wo_contract_number,
            wo.source_review_order_id, wo.intranet_advertiser_id, wo.intranet_advertiser_name
       FROM t
       LEFT JOIN LATERAL (
            SELECT c.display_name FROM tab_configs c
             WHERE c.sheet_id = t.sheet_id AND c.tab_name = t.tab_name LIMIT 1) tc ON TRUE
       LEFT JOIN LATERAL (
            SELECT s.sales_id, s.contract_number FROM trackb_settlement_links s
             WHERE s.sheet_id = t.sheet_id AND s.tab_name = t.tab_name AND s.deleted_at IS NULL
             ORDER BY s.created_at DESC LIMIT 1) sl ON TRUE
       LEFT JOIN LATERAL (
            /* 지운 작업오더도 마지막 수단으로 본다 — 돈은 이미 나갔고, 작업이 지워졌다고 계약이 사라지지는 않는다. */
            /* 탭 ↔ 작업오더 = 명시 Track B 링크(trackb_work_order_links) 우선 → 직접 연결(linked_tab_*) 폴백.
               작업 조건 카드(trackB 탭 목록)와 같은 우선순위다(Codex PR #1691). */
            SELECT w.id, w.title, w.sales_id, w.contract_number, w.source_review_order_id,
                   w.intranet_advertiser_id, w.intranet_advertiser_name
              FROM work_orders w
              LEFT JOIN trackb_work_order_links l
                ON l.work_order_id = w.id AND l.sheet_id = t.sheet_id AND l.tab_name = t.tab_name AND l.deleted_at IS NULL
             WHERE (w.linked_tab_sheet_id = t.sheet_id AND w.linked_tab_name = t.tab_name) OR l.id IS NOT NULL
             ORDER BY (l.id IS NOT NULL) DESC, (w.deleted_at IS NULL) DESC, (COALESCE(w.sales_id, '') <> '') DESC, w.created_at DESC
             LIMIT 1) wo ON TRUE
      ORDER BY t.sheet_id, t.tab_name`);
  return rows.map(r => {
    const linkSales = String(r.link_sales_id || '').trim();
    const woSales = String(r.wo_sales_id || '').trim();
    const salesId = linkSales || woSales || null;
    return {
      sheet_id: r.sheet_id,
      tab_name: r.tab_name,
      tab_label: r.tab_label || r.tab_name,
      sales_id: salesId,
      contract_number: (linkSales ? r.link_contract_number : r.wo_contract_number) || '',
      link_source: linkSales ? 'settlement_link' : (woSales ? 'work_order' : null),
      work_order_id: r.work_order_id || null,
      work_title: r.work_title || '',
      source_review_order_id: r.source_review_order_id || '',
      intranet_advertiser_id: r.intranet_advertiser_id || '',
      advertiser_name: r.intranet_advertiser_name || '',
    };
  });
}

/** 회차 몇 개의 지급 건. 잘못된 id 는 조용히 버리지 않고 오류로 돌려준다(가져가는 쪽이 빠진 회차를 알아야 한다). */
async function batchItems(batchIds, db = pool) {
  const ids = Array.from(new Set((batchIds || []).map(s => String(s || '').trim()).filter(Boolean)));
  if (!ids.length) return { ok: false, error: 'batch_ids 가 비었습니다.' };
  if (ids.length > MAX_BATCHES_PER_CALL) return { ok: false, error: `한 번에 회차 ${MAX_BATCHES_PER_CALL}개까지입니다.` };
  const bad = ids.filter(id => !UUID_RE.test(id));
  if (bad.length) return { ok: false, error: '회차 id 형식이 아닙니다: ' + bad.slice(0, 3).join(', ') };
  const { rows } = await db.query(
    `SELECT i.id, i.batch_id, i.sheet_id, i.tab_name, i.row_index, i.campaign_id,
            i.product_price, i.review_fee, i.amount, i.paid_at, i.adjusted, i.snapshot_amount,
            i.direct_kind, i.direct_work_name, i.direct_manual_ref, i.direct_link_row_index, pb.bank AS batch_bank
       FROM (${EFFECTIVE_ITEMS_SQL}) i
       JOIN payment_batches pb ON pb.id = i.batch_id
      WHERE i.batch_id = ANY($1::uuid[]) AND i.status = 'paid'
      ORDER BY i.batch_id, i.id`, [ids]);
  return {
    ok: true,
    items: rows.map(r => {
      const base = {
        id: r.id,
        batch_id: r.batch_id,
        sheet_id: r.sheet_id,
        tab_name: r.tab_name,
        row_index: _num(r.row_index),
        campaign_id: r.campaign_id || null,
        product_price: _num(r.product_price),
        review_fee: _num(r.review_fee),
        amount: _num(r.amount),
        paid_at: _iso(r.paid_at),
        // 금액 조정 승인 건 — amount 는 실제 이체금액, snapshot_amount 는 회차에 처음 담긴 금액
        adjusted: r.adjusted === true,
        snapshot_amount: _num(r.snapshot_amount),
      };
      if (!r.direct_kind) return base;   // 보통 항목 — 모양 그대로(키를 더하지 않는다 · 은행은 batch_id → 회차 summaries 의 bank)
      // 직접 추가 줄만 `bank`(그 회차의 은행: kbank|hana)를 같이 싣는다 — 인트라넷이 케이뱅크·하나은행 직접 줄을 가르는 용도(리뷰웹 밖 작업은 하나은행 회차에도 담긴다)
      /* ★ 결정 455 — 직접 추가 줄. 보통 항목 모양에 `direct_kind` 를 더한다(리뷰어 이름·계좌·사유 글은 싣지 않는다 — 결정 290).
           · 연결 종류(price_diff · return_comp): sheet_id·tab_name = 연결한 작업 → 그 작업의 나간 돈으로 센다 · row_index = null · link_row_index = 연결 줄(참고).
           · 리뷰웹 밖 작업(external_work): sheet_id·tab_name = null · external = { work_name, intranet_manual_ref(없으면 null) }. */
      if (r.direct_kind === 'external_work') {
        return { ...base, sheet_id: null, tab_name: null, row_index: null, direct_kind: 'external_work', bank: r.batch_bank,
          external: { work_name: r.direct_work_name || '', intranet_manual_ref: r.direct_manual_ref || null } };
      }
      return { ...base, row_index: null, direct_kind: r.direct_kind, bank: r.batch_bank, link_row_index: r.direct_link_row_index == null ? null : _num(r.direct_link_row_index) };
    }),
  };
}


/* ══ 케이뱅크 미리 보내기 피드 (결정 452) ══════════════════════════════════════════════════
 * works[] = 작업오더(시작일 ≥ WORKS_FROM)별 계획 금액·은행·마감·남은 줄. 인트라넷이 받아 「보내야 할 돈」·상계를 계산한다.
 *  · 은행 = payment.service.resolveWorkBank(입금관리와 같은 함수 · 공고 → 탭 → 물건비 자동판정) · 업체입금은 'advertiser'
 *  · planned_product = work_orders.pay_amount(= 작업 **합계** — workOrderPayAmounts.js 가 못 박은 정의). 제품비를 업체가 보내는 작업(제품비 업체)·
 *    Q&A·영수증리뷰는 우리가 제품비를 보내지 않으므로 0. 예약리뷰는 결제금액 규칙이 줄마다 달라 합계 그대로 둔다(상계가 맞춘다).
 *    ★ 상품 목록의 인원 ≠ 모집인원이면(모집만 바뀐 오더 — 합계가 옛 인원분) 연결 공고의 옵션 금액 × 옵션 인원 합으로 바꾼다(결정 559 · 아래
 *      correctPlans · 공고를 믿을 수 없으면 오더 합계 그대로). 인원이 같고 금액만 다른 것은 좇지 않는다(마감 때 정산). 저장값은 고치지 않는다.
 *  · review_fee_unit = resolveReviewFee(082 단일 출처: 구간표 → 공고 값 → 탭 값). work_orders.review_fee 는 읽지 않는다(대개 0 · 입금관리도 안 읽음).
 *    ★ 혼합 배송 리뷰비(delivery_review_fee_mix)는 줄마다 다르다 — 여기서는 기준 단가로 계획하고 마감 상계가 차이를 바로잡는다.
 *  · closed = 🏁 작업 마감(trackb_tab_finished, deleted_at IS NULL — 결정 087) 또는 옛 ⬛ 마감(tab_configs.is_closed — 결정 258).
 *    ★ 탭이 정확히 하나인 오더만 closed 가 될 수 있다 — 여러 탭 오더는 closed:false + tab_count(결정 452 · 인트라넷은 탭 하나 기준으로 상계한다).
 *  · open_count/open_amount = **아직 못 나간 돈**:
 *      ① 대량이체에 담겼지만 아직 결과가 없는 줄(payment_batch_items.status='pending' — 건수·금액 그대로)
 *      ② 리뷰를 제출했는데 입금도 대량이체도 아직인 줄(review_index.is_submitted · 입금 칸 비어 있음 · payment_records 없음 · 대량이체 pending/paid 없음 ·
 *         「리뷰 안 써서 종결」 아님) — 입금 대상 목록 조건의 **부분집합** 을 일부러 느슨하게 센다(모르면 남은 것으로 센다 → 상계가 늦어질 뿐 일찍 나가지 않는다).
 *         금액은 줄마다 계산하지 않고 (줄당 제품비 + 리뷰비 단가) × 건수 로 어림한다. 줄당 제품비 = filled_product 를 알고 filled_count > 0 이면
 *         round(filled_product ÷ filled_count), 아니면 계획 제품비 ÷ 모집인원(모집을 줄인 작업은 계획 합계가 옛 인원분일 수 있다 — 결정 555).
 *      제품비 업체(split) 작업은 입금 칸이 업체가 적은 제품비 기록이라 ② 에서 입금 칸 조건을 풀어 센다(입금관리와 같은 이유 — 결정 292).
 *    삭제된 작업오더는 계산하지 않는다(null). 계산이 실패하면 works 전체를 싣지 않는다(빈 목록으로 꾸미지 않는다).
 *  · recruit_state·filled_count·filled_product(결정 552)만 예외 — 실패해도 works 는 싣고 이 세 키만 null(아래 recruitFacts ·
 *    open_amount 의 줄당 제품비는 계획 평균으로 돌아간다). 그때만 onFactsFailed() 를 부른다 — null 만으로는 「공고 없음」과 가를 수 없다(결정 555).
 */
const WORKS_FROM = '2026-10-01';
const KBANK_BANK = 'kbank';
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const _key = (sheetId, tabName) => `${sheetId}||${tabName}`;
const _int0 = v => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n > 0 ? n : 0; };

/** 한 작업의 계획 금액 — 순수 함수(시험 대상). */
function planWork({ payAmount, recruitCount, feeUnit, noProduct }) {
  const planned_product = noProduct ? 0 : _int0(payAmount);
  const recruit_count = _int0(recruitCount);
  const review_fee_unit = _int0(feeUnit);
  const planned_fee = recruit_count * review_fee_unit;
  return { planned_product, recruit_count, review_fee_unit, planned_fee, planned_total: planned_product + planned_fee };
}

/* ══ 모집인원과 상품 목록이 어긋난 오더의 계획 제품비 (결정 559) ══
   공고 창은 모집인원만 오더에 쓰는 길이 있다(보관 공고 · 연결이 꺼졌거나 갈라진 오더) → 상품 목록·pay_amount 는 옛 인원분. */

/** 상품 목록(배열)의 모집인원 — 상품마다 옵션이 있으면 옵션 인원 합, 없으면 base.count. 배열 아님·합 0 = null(모름). 순수. */
function _listHeads(list) {
  if (!Array.isArray(list)) return null;
  const sum = list.reduce((total, p) => {
    const options = p && Array.isArray(p.options) ? p.options : [];
    return total + (options.length ? options.reduce((n, o) => n + _int0(o && o.count), 0) : _int0(p && p.base && p.base.count));
  }, 0);
  return sum || null;
}

/** 다시 계산해 볼 후보 — 인원이 어긋난 것만. 단계 상품·동시진행은 옵션 금액 × 인원으로 셀 수 없어 뺀다. */
function _headsDiffer({ r, plan, kind, noProduct }) {
  if (r.deleted || noProduct || kind === 'booking' || !(plan.recruit_count > 0)) return false;
  let list;
  try { list = JSON.parse(r.product_options_json); } catch (_) { return false; }
  const heads = _listHeads(list);
  return heads != null && heads !== plan.recruit_count
    && list.every(p => !p || isEmptyQtyTiers(p.qty_tiers)) && !rawHasDualChannels(list);
}

/** 연결 공고 옵션으로 만든 계획 제품비(순수 · rows = 그 오더의 공고×옵션 줄) → { product } · 못 믿으면 { reason }(= 오더 합계 그대로). */
function _campaignPlan(rows, recruitCount) {
  const camp = rows[0];
  if (!camp) return { reason: '공고 없음' };
  if (rows.some(x => x.campaign_id !== camp.campaign_id)) return { reason: '공고 둘 이상' };
  if (_int0(camp.recruit_total) !== recruitCount) return { reason: '공고 총 모집 다름' };
  if (camp.has_tiers) return { reason: '구매수량 단계' };
  if (rows.some(x => x.status === 'closed' && _int0(x.opt_total) > 0)) return { reason: '인원 있는 마감 옵션' };
  // 여기부터 마감 옵션은 모두 0명 — 합에 영향이 없다. 옵션 없는 공고(빈 줄 하나라 합 0)·차수를 더한 공고도 여기서 걸린다
  if (rows.reduce((n, x) => n + _int0(x.opt_total), 0) !== recruitCount) return { reason: '옵션 합 다름' };
  if (rows.some(x => _int0(x.opt_total) > 0 && !_int0(x.opt_pay))) return { reason: '금액 없는 옵션' };
  return { product: rows.reduce((sum, x) => sum + _int0(x.opt_pay) * _int0(x.opt_total), 0) };
}

/** 후보의 plan 을 바꾼다. 조회는 후보가 있을 때 1번. ★ 실패는 던진다 — 삼키면 한 번의 실패가 옛 계획을 되돌려 넣는다. */
async function correctPlans(db, plans) {
  const targets = plans.filter(_headsDiffer);
  if (!targets.length) return;
  const { LINKED_WO_ON } = require('./linkedRecruitQuota.service');   // 오더 ↔ 공고 짝짓기 단일 출처 · 보관 공고 포함
  const { rows } = await db.query(
    `/* payback_plan_options */
     SELECT w.id AS work_order_id, c.id AS campaign_id, c.recruit_total,
            EXISTS (SELECT 1 FROM campaign_qty_tiers t WHERE t.campaign_id = c.id) AS has_tiers,
            o.status, o.recruit_total AS opt_total, o.pay_amount AS opt_pay
       FROM work_orders w
       JOIN recruit_campaigns c ON ${LINKED_WO_ON}
       LEFT JOIN campaign_options o ON o.campaign_id = c.id AND COALESCE(o.status, 'active') <> 'deleted'
      WHERE w.id = ANY($1::text[])`,
    [targets.map(p => p.r.work_order_id)]);
  const left = [];   // 못 고친 후보 — 부를 때마다 한 줄(오더 id·사유만 · 제목은 싣지 않는다)
  for (const p of targets) {
    const { product, reason } = _campaignPlan(rows.filter(x => x.work_order_id === p.r.work_order_id), p.plan.recruit_count);
    if (reason) left.push(`${p.r.work_order_id}=${reason}`);
    else p.plan = planWork({ payAmount: product, recruitCount: p.plan.recruit_count, feeUnit: p.plan.review_fee_unit });
  }
  if (left.length) logger.warn(`[payback-ledger] 계획 제품비를 못 고친 오더(합계 그대로): ${left.join(', ')}`);
}

async function works(db = pool, { from = WORKS_FROM, onFactsFailed } = {}) {
  const payment = require('./payment.service');   // 지연 require — 피드 로드만으로 입금 서비스 전체를 끌어오지 않는다
  const { rows: allWos } = await db.query(
    `SELECT w.id AS work_order_id, w.title, to_char(w.start_date, 'YYYY-MM-DD') AS start_date,
            COALESCE(w.recruit_count, 0) AS recruit_count, COALESCE(w.pay_amount, 0) AS pay_amount,
            COALESCE(w.goods_cost_type, '') AS goods_cost_type, w.sales_id, w.contract_number,
            w.product_options_json, (w.deleted_at IS NOT NULL) AS deleted
       FROM work_orders w
      WHERE w.start_date >= $1::date
      ORDER BY w.start_date, w.id`, [from]);
  if (!allWos.length) return [];

  /* ★ 한 작업오더의 탭은 **여럿일 수 있다** — trackb_work_order_links 의 유일 색인은 탭당이지 오더당이 아니다(결정 452).
       그래서 연결된 탭을 **전부** 모은다. 순서 = 명시 Track B 링크(id 순) → 직접 연결(linked_tab_*) — tabLinks 와 같은 우선순위이고,
       맨 앞 탭이 화면에 보이는 주 탭(sheet_id·tab_name)이다. 같은 탭이 두 길로 잡히면 한 번만 센다. */
  const { rows: tabRows } = await db.query(WORK_ORDER_TABS_SQL, [allWos.map(r => r.work_order_id)]);   // 순서 단일 출처 = workOrderTabs.js (작업 기준 계약 잇기와 공유 · 결정 539)
  const tabsOf = new Map();
  for (const t of tabRows) {
    if (!tabsOf.has(t.work_order_id)) tabsOf.set(t.work_order_id, []);
    const list = tabsOf.get(t.work_order_id);
    if (!list.some(x => x.sheet_id === t.sheet_id && x.tab_name === t.tab_name)) list.push({ sheet_id: t.sheet_id, tab_name: t.tab_name });
  }
  // 살아 있는 오더는 연결된 탭이 있어야 싣는다 · 삭제된 오더는 탭이 없어도 싣는다(인트라넷이 목록에서 내리게)
  const wos = allWos.filter(r => r.deleted || (tabsOf.get(r.work_order_id) || []).length);
  if (!wos.length) return [];

  const allTabs = [...new Map(wos.flatMap(r => tabsOf.get(r.work_order_id) || []).map(t => [_key(t.sheet_id, t.tab_name), t])).values()];
  const sheetIds = [...new Set(allTabs.map(t => t.sheet_id))];
  const tabNames = [...new Set(allTabs.map(t => t.tab_name))];
  const meta = sheetIds.length ? await payment.loadWorkPayoutMeta(db, sheetIds, tabNames) : { campMap: {}, tabMap: {}, failed: false };
  const { campMap, tabMap } = meta;
  // 탭 설정·리뷰비 구간표 중 하나라도 못 읽었으면 계획 금액·은행을 **추측으로 만들지 않고** works 전체를 싣지 않는다(summary 라우트가 키를 뺀다)
  if (meta.failed) throw new Error('탭 설정·리뷰비 구간표 조회 실패 — 은행·리뷰비를 모르는 채로 싣지 않는다');

  /* ★ 계약(sales_id·contract_number) = 그 작업 탭의 활성 정산 연결(작업보드 「계약 매칭」 · 인트라넷에서 이은 계약)이 먼저, 없으면 작업오더 계약 칸 — tabLinks 와 같은 우선순위(결정 290 5번 · 539).
       작업오더 칸만 읽으면 작업보드에서 손으로 이은 계약이 인트라넷 작업 목록에 안 보인다. 탭이 여럿이면 주 탭부터(탭 순서 그대로) 처음 연결이 있는 탭의 것.
       연결 표를 못 읽으면 works 전체를 싣지 않는다(작업오더 칸으로 슬쩍 대신하지 않는다 — 어긋난 계약이 인트라넷 장부로 흘러간다). */
  const linkOf = new Map();
  if (sheetIds.length) {
    const { rows } = await db.query(
      `SELECT sheet_id, tab_name, sales_id, contract_number FROM trackb_settlement_links
        WHERE deleted_at IS NULL AND sheet_id = ANY($1::text[]) AND tab_name = ANY($2::text[])
        ORDER BY created_at`, [sheetIds, tabNames]);
    for (const r of rows) if (String(r.sales_id || '').trim()) linkOf.set(_key(r.sheet_id, r.tab_name), r);
  }

  // 마감 = 🏁(trackb_tab_finished) 또는 옛 ⬛(tab_configs.is_closed)
  const closedSet = new Set();
  if (sheetIds.length) {
    const { rows } = await db.query(
      `SELECT f.sheet_id, f.tab_name FROM trackb_tab_finished f
        WHERE f.deleted_at IS NULL AND f.sheet_id = ANY($1::text[]) AND f.tab_name = ANY($2::text[])
       UNION
       SELECT c.sheet_id, c.tab_name FROM tab_configs c
        WHERE COALESCE(c.is_closed, FALSE) AND c.sheet_id = ANY($1::text[]) AND c.tab_name = ANY($2::text[])`,
      [sheetIds, tabNames]);
    for (const r of rows) closedSet.add(_key(r.sheet_id, r.tab_name));
  }

  const bankOfTab = (r, k) => {
    const camp = k ? campMap[k] || null : null;
    const tab = k ? tabMap[k] || null : null;
    const wb = k ? payment.resolveWorkBank({
      campRaw: camp && camp.transferBank, tabRaw: tab && tab.transferBank,
      goodsCostType: r.goods_cost_type || (camp && camp.goodsCostType) || (tab && tab.goodsCostType),
    }) : { mode: 'ours', bank: null };
    return { camp, tab, wb };
  };
  const plans = wos.map(r => {
    const tabs = tabsOf.get(r.work_order_id) || [];
    const primary = tabs[0] || null;                      // 화면에 보이는 주 탭 · 은행·리뷰비·종류는 주 탭 기준
    const k = primary ? _key(primary.sheet_id, primary.tab_name) : null;
    const { camp, tab, wb } = bankOfTab(r, k);
    const bank = wb.mode === 'advertiser' ? 'advertiser' : (wb.bank || null);
    const kind = k ? resolveWorkKind({ campaignKind: camp && camp.workKind, tabKind: tab && tab.workKind }) : 'review';
    const noProduct = wb.mode === 'split' || kind === 'qna' || kind === 'receipt';
    const campFee = camp && camp.reviewFee != null ? camp.reviewFee : null;
    const tabFee = tab && tab.reviewFee != null ? tab.reviewFee : null;
    const feeUnit = resolveReviewFee({
      schedules: camp ? camp.schedules : [], joinDate: YMD.test(r.start_date || '') ? r.start_date : null,
      fallback: campFee != null ? campFee : (tabFee != null ? tabFee : 0),
    }).fee;
    /* ★ closed 는 **탭이 정확히 하나이고 그 탭이 마감일 때만** 참이다. 인트라넷은 한 탭의 나간 돈(review_payback_lines)으로 상계하므로,
         탭이 여러 개인 오더는 다른 탭의 나간 돈을 몰라 잘못 상계한다 → 자동 상계 대상이 되지 않게 closed:false + tab_count 를 보낸다. */
    const closed = tabs.length === 1 && closedSet.has(k);
    return { r, tabs, primary, k, tab, bank, kind, noProduct, closed,
      plan: planWork({ payAmount: r.pay_amount, recruitCount: r.recruit_count, feeUnit, noProduct }) };
  });
  await correctPlans(db, plans);   // 아래의 상품값 어림·남은 돈·planned_* 가 모두 고친 계획을 쓴다

  // 남은 줄 — 삭제된 작업오더는 계산하지 않는다. 탭마다 세고(제품비 업체 여부도 탭마다) 오더에서 합친다.
  const openTabs = new Map();
  for (const p of plans) {
    if (p.r.deleted) continue;
    for (const t of p.tabs) {
      const k = _key(t.sheet_id, t.tab_name);
      if (!openTabs.has(k)) openTabs.set(k, { ...t, split: bankOfTab(p.r, k).wb.mode === 'split' });
    }
  }
  const open = new Map();
  if (openTabs.size) {
    const list = [...openTabs.values()];
    /* ★ 「입금 원장이 있어 나간 줄」 = payment.paymentRecordLockSql — 입금 대상 목록과 **같은 한 조건**(사본 금지).
         관리자가 잘못 적은 입금일을 지워 「미입금 정정」을 남긴 줄은 원장이 남아 있어도 다시 보낼 줄이다 → 남은 줄로 센다(결정 452). */
    const { rows } = await db.query(
      `WITH k AS (SELECT * FROM unnest($1::text[], $2::text[], $3::boolean[]) AS t(sheet_id, tab_name, is_split)),
            sub AS (
              SELECT k.sheet_id, k.tab_name, COUNT(*)::int AS cnt
                FROM k JOIN review_index ri ON ri.sheet_id = k.sheet_id AND ri.tab_name = k.tab_name
               WHERE ri.is_submitted = TRUE AND ri.row_index IS NOT NULL AND COALESCE(ri.phone8, '') <> ''
                 AND NOT EXISTS (SELECT 1 FROM review_closed_targets rrs
                                  WHERE rrs.sheet_id = ri.sheet_id AND rrs.tab_name = ri.tab_name
                                    AND rrs.row_index = ri.row_index AND rrs.review_status = 'closed_no_review')
                 AND NOT EXISTS (SELECT 1 FROM payment_batch_items pi
                                  WHERE pi.sheet_id = ri.sheet_id AND pi.tab_name = ri.tab_name
                                    AND pi.row_index = ri.row_index AND pi.status IN ('pending', 'paid'))
                 AND ${payment.paymentRecordLockSql('k.is_split')}
                 AND (k.is_split OR NOT (ri.is_submitted2 = 'PAID' OR EXISTS (
                        SELECT 1 FROM jsonb_each_text(COALESCE(ri.row_json, '{}'::jsonb)) kv
                         WHERE kv.key ILIKE ANY($4::text[]) AND btrim(kv.value) <> '')))
               GROUP BY k.sheet_id, k.tab_name),
            pend AS (
              SELECT k.sheet_id, k.tab_name, COUNT(*)::int AS cnt, COALESCE(SUM(i.amount), 0)::bigint AS amt
                FROM k JOIN payment_batch_items i ON i.sheet_id = k.sheet_id AND i.tab_name = k.tab_name
               WHERE i.status = 'pending'
               GROUP BY k.sheet_id, k.tab_name)
       SELECT k.sheet_id, k.tab_name, COALESCE(sub.cnt, 0) AS sub_cnt, COALESCE(pend.cnt, 0) AS pend_cnt, COALESCE(pend.amt, 0) AS pend_amt
         FROM k LEFT JOIN sub USING (sheet_id, tab_name) LEFT JOIN pend USING (sheet_id, tab_name)`,
      [list.map(t => t.sheet_id), list.map(t => t.tab_name), list.map(t => t.split), PAYMENT_COL_KEYWORDS.map(x => '%' + x + '%')]);
    for (const r of rows) open.set(_key(r.sheet_id, r.tab_name), r);
  }

  /* 결정 552 — 세 키의 계산이 실패해도 피드는 멈추지 않는다. 못 읽은 것은 모든 작업에서 null(0 이나 「끝남」으로 꾸미지 않는다). */
  let facts = new Map();
  try {
    facts = await recruitFacts(db, plans);
  } catch (e) {
    logger.warn(`[payback-ledger] 모집 상태·채워진 줄 계산 실패(세 키 null): ${e.message}`);
    if (onFactsFailed) onFactsFailed();
  }

  return plans.map(({ r, tabs, primary, tab, plan, bank, closed }) => {
    const fact = facts.get(r.work_order_id) || { recruit_state: null, filled_count: null, filled_product: null };
    const perRow = fact.filled_product != null && fact.filled_count > 0 ? Math.round(fact.filled_product / fact.filled_count)   // 결정 555
      : plan.recruit_count > 0 ? Math.round(plan.planned_product / plan.recruit_count) : 0;
    let openCount = null, openAmount = null;
    if (!r.deleted) {
      openCount = 0; openAmount = 0;
      for (const t of tabs) {                       // 여러 탭 오더는 탭마다 센 남은 줄을 합친다
        const o = open.get(_key(t.sheet_id, t.tab_name));
        if (!o) continue;
        const sub = _num(o.sub_cnt);
        openCount += sub + _num(o.pend_cnt);
        openAmount += _num(o.pend_amt) + sub * (perRow + plan.review_fee_unit);
      }
    }
    const hit = tabs.map(t => linkOf.get(_key(t.sheet_id, t.tab_name))).find(Boolean);
    const contractOf = hit || r;
    return {
      work_order_id: r.work_order_id,
      sheet_id: primary ? primary.sheet_id : null,
      tab_name: primary ? primary.tab_name : null,
      tab_label: (tab && tab.label) || (primary && primary.tab_name) || null,
      title: r.title || '',
      start_date: r.start_date || null,
      recruit_count: plan.recruit_count,
      planned_product: plan.planned_product,
      review_fee_unit: plan.review_fee_unit,
      planned_fee: plan.planned_fee,
      planned_total: plan.planned_total,
      bank,
      closed,
      tab_count: tabs.length,
      open_count: openCount,
      open_amount: openAmount,
      deleted: r.deleted === true,
      sales_id: String(contractOf.sales_id || '').trim() || null,
      contract_number: String(contractOf.contract_number || '').trim(),
      ...fact,
    };
  });
}

/** 채워진 줄 하나의 아는 상품값 — 작업보드 표시값(명시적 0 은 0) → 연결 주문 금액. 모르면 null. */
function _filledRowPrice(shown, orderPrice) {
  if (shown && shown.amount > 0) return shown.amount;
  if (shown && rowAmountIsExplicitZero(shown.rowJson)) return 0;
  return extractAmountNumber({ '결제금액': orderPrice }) || null;
}

/* ══ 모집 상태·채워진 줄·상품값 (결정 552) ══
 * 대상 = 삭제 안 됨 · 탭이 정확히 하나. 반환 Map(work_order_id → 세 키). 대상 밖은 담지 않는다(호출부가 null 셋).
 *  · recruit_state: 그 탭의 공고 전부를 본다 — 보관 안 된 모집중이 하나라도 있으면 open · 전부 보관이면 ended ·
 *    나머지(보관 안 된 draft·closed)는 hidden(게시 스위치를 잠깐 끈 것 — 끝났다고 하지 않는다) · 공고 없음 null.
 *  · filled_count: 살아 있는 줄 중 「채워진 줄」(rowNumbering.filledOverlaySql). 줄이 하나도 없으면 null.
 *    ★ 작업보드에서 빈 준비 줄에 손으로 적은 이름·수취인·연락처는 편집 원장(participant_edits)에만 남는다. 작업보드는 그 줄을
 *      사람으로 세므로 원본 칸만 보면 보낼 돈이 모자라고, 작업을 마감할 때까지 모자란 채다(리뷰어 지급 부족 쪽).
 *  · filled_product: **끝남(ended) · 마감 아님(closed=false) · filled_count 를 앎** 이고 ⓐ 덜 참(filled_count < recruit_count · 은행 무관)
 *    또는 ⓑ 다 참·넘침이면서 케이뱅크(bank='kbank' — 인트라넷이 쓰는 것만)일 때, 그 밖은 null(결정 555).
 *    끝난 작업 전부의 줄(10,937줄)을 읽으면 피드가 약 2초 → 9~11초가 된다(운영 실측 2026-12-30 · 작업보드 표시값 조회만 6.8~7.3초 ·
 *    인트라넷은 [보냄] 때마다 20초 한도로 부른다) — **대상을 넓히지 말 것.**
 *    조건 안에서: 제품비를 안 보내는 작업 0 · 예약리뷰 null(줄마다 규칙이 다르다).
 *    금액을 모르는 줄 = ⓐ 계획 평균 · ⓑ 같은 작업의 아는 금액(0 제외) 평균 — ⓑ 의 계획 합계는 옛 인원분일 수 있다.
 *    ⓑ 에서 아는 금액(0 제외)이 하나도 없는데 모르는 줄이 있으면 null(0·계획 평균으로 채우지 않는다).
 * 작업 수와 상관없이 조회는 상태 1번 + 대상이 있을 때만 줄 1번 + 작업보드 표시값 1번. */

/* 살아 있는 줄 + 편집 앵커($1·$2 = sheet_id·tab_name 배열) — 줄 수 조회와 상품값 줄 조회가 같은 줄 정의를 쓴다.
   filledOverlaySql 이 요구하는 anchor_type·anchor_value·anchor_count 를 만든다(결정 484 호출부와 같은 모양).
   anchor_count 는 살아 있는 줄 안에서만 센다. 창 함수 정렬이 무거워지지 않게 줄의 row_json 은 싣지 않는다. */
const LIVE_ROWS_CTE = `
     k AS (SELECT * FROM unnest($1::text[], $2::text[]) AS t(sheet_id, tab_name)),
     live AS (
       SELECT p.id, p.seq, p.sheet_id, p.tab_name, ${FILLED_FIELDS.map(f => 'p.' + f.col).join(', ')},
              ${anchorColsSql('p')}
         FROM campaign_participants p
        WHERE p.deleted_at IS NULL AND p.active
          AND (p.sheet_id, p.tab_name) IN (SELECT sheet_id, tab_name FROM k)),
     cp AS (
       SELECT live.*, COUNT(*) OVER (PARTITION BY sheet_id, tab_name, anchor_type, anchor_value) AS anchor_count FROM live)`;

async function recruitFacts(db, plans) {
  const out = new Map();
  const targets = plans.filter(p => !p.r.deleted && p.tabs.length === 1);
  if (!targets.length) return out;
  const tabs = [...new Map(targets.map(p => [p.k, p.primary])).values()];
  const { rows: stateRows } = await db.query(
    `/* payback_recruit_state */
     WITH ${LIVE_ROWS_CTE},
          camp AS (
            SELECT k.sheet_id, k.tab_name,
                   bool_or(c.archived_at IS NULL AND c.status = 'active') AS is_open,
                   bool_and(c.archived_at IS NOT NULL) AS all_archived
              FROM k JOIN recruit_campaigns c ON c.linked_sheet_id = k.sheet_id AND c.linked_tab_name = k.tab_name
             GROUP BY k.sheet_id, k.tab_name),
          seat AS (
            SELECT sheet_id, tab_name, COUNT(*) FILTER (WHERE ${filledOverlaySql('cp')})::int AS filled
              FROM cp
             GROUP BY sheet_id, tab_name)
     SELECT k.sheet_id, k.tab_name, seat.filled,
            CASE WHEN camp.sheet_id IS NULL THEN NULL
                 WHEN camp.is_open THEN 'open'
                 WHEN camp.all_archived THEN 'ended'
                 ELSE 'hidden' END AS recruit_state
       FROM k
       LEFT JOIN camp ON camp.sheet_id = k.sheet_id AND camp.tab_name = k.tab_name
       LEFT JOIN seat ON seat.sheet_id = k.sheet_id AND seat.tab_name = k.tab_name`,
    [tabs.map(t => t.sheet_id), tabs.map(t => t.tab_name)]);
  const stateOf = new Map(stateRows.map(s => [_key(s.sheet_id, s.tab_name), s]));

  // 상품값 대상 = 끝남 · 마감 아님 · (덜 참 | 다 참·넘침 + 케이뱅크). 줄 금액은 그중 상품값을 우리가 보내는 것만 읽는다
  const short = p => stateOf.get(p.k).filled < p.plan.recruit_count;
  const wanted = p => {
    const s = stateOf.get(p.k);
    return s.recruit_state === 'ended' && !p.closed && s.filled != null && (short(p) || p.bank === KBANK_BANK);
  };
  const priced = targets.filter(p => wanted(p) && !p.noProduct && p.kind !== 'booking');
  const rowsOf = new Map();
  let shownMap = new Map();
  if (priced.length) {
    const { rows } = await db.query(
      `/* payback_filled_rows */
       WITH ${LIVE_ROWS_CTE}
       SELECT cp.sheet_id AS "sheetId", cp.tab_name AS "tabName", cp.seq AS "rowIndex", os.price AS "orderPrice"
         FROM cp
         LEFT JOIN order_submissions os ON os.id = cp.order_submission_id AND os.deleted_at IS NULL
        WHERE ${filledOverlaySql('cp')}`,
      [priced.map(p => p.primary.sheet_id), priced.map(p => p.primary.tab_name)]);
    shownMap = await loadWorkboardAmounts(db, rows);
    for (const row of rows) {
      const k = _key(row.sheetId, row.tabName);
      if (!rowsOf.has(k)) rowsOf.set(k, []);
      rowsOf.get(k).push(row);
    }
  }

  for (const p of targets) {
    const s = stateOf.get(p.k);
    const filled = s.filled == null ? null : _num(s.filled);
    let product = null;
    if (wanted(p)) {
      if (p.noProduct) product = 0;
      else if (p.kind !== 'booking') {
        const prices = (rowsOf.get(p.k) || []).map(row => _filledRowPrice(shownMap.get(workboardAmountKey(row)), row.orderPrice));
        let fallback = null;
        if (short(p)) fallback = Math.round(p.plan.planned_product / p.plan.recruit_count);   // 덜 참 = 모집 1명 이상
        else {
          const known = prices.filter(v => v > 0);
          if (known.length) fallback = Math.round(known.reduce((a, b) => a + b, 0) / known.length);
        }
        if (fallback != null || !prices.includes(null)) product = prices.reduce((sum, v) => sum + (v ?? fallback), 0);
      }
    }
    out.set(p.r.work_order_id, { recruit_state: s.recruit_state, filled_count: filled, filled_product: product });
  }
  return out;
}

/** 케이뱅크 통장의 가장 최근 거래 뒤 잔액(payment_bank_rows). 잔액 칸이 비어 있으면 모르는 것이므로 null. */
async function kbankBalance(db = pool) {
  const { rows } = await db.query(
    `SELECT balance, traded_at FROM payment_bank_rows WHERE bank = $1
      ORDER BY traded_at DESC, collected_at DESC, tid DESC LIMIT 1`, [KBANK_BANK]);
  const r = rows[0];
  if (!r || r.balance == null) return null;
  return { balance: _num(r.balance), at: _iso(r.traded_at) };
}

module.exports = { batchSummaries, tabLinks, batchItems, works, planWork, kbankBalance, MAX_BATCHES_PER_CALL, WORKS_FROM };
