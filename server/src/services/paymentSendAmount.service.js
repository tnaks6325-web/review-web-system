/**
 * paymentSendAmount.service.js — 「케이뱅크로 보낼 돈」 계산 단일 출처 (결정 446)
 *
 *   보낼 돈(send_amount) = 대량이체 금액(total_amount) − 지난번 보내지 못해 케이뱅크에 남아 있는 돈(resend_amount) + 직접 더한 금액(extra_amount)
 *
 * ★★ 이 파일이 정의의 전부다 — 대량이체 목록 · 직접 더한 금액 저장(PATCH) · 인트라넷 페이백 장부 피드가 모두 여기서 읽는다.
 *    화면(workdesk.html `_pmSendEstimate`)은 대량이체를 만들기 **전** 확인창용 추정만 하고, 만든 뒤의 숫자는 이 계산이 돌려준 값이다.
 *    인트라넷은 이 숫자를 읽기만 한다(다시 계산하지 않는다).
 * ★ 금액은 대량이체를 만들 때 박제된 값(payment_batch_items 의 product_price·review_fee·amount, payment_batches.total_amount) 그대로다.
 *    금액 조정 승인(payment_amount_mismatch_reconciliations)으로 바뀐 실제 이체금액은 쓰지 않는다 — 내려받은 파일에 담긴 값이 박제값이기 때문이다.
 * ★ resend_amount = 이 대량이체(케이뱅크일 때만)의 항목 중, **더 이른 대량이체**(케이뱅크)에서 같은 줄(sheet_id·tab_name·row_index)이
 *    status='failed' 였던 항목의 amount 합. 항목마다 한 번만 센다(같은 줄이 여러 번 실패했어도). 읽을 때 계산한다(옛 대량이체도 맞다 · 채워 넣기 없음).
 *    실패한 돈은 이미 케이뱅크에 돌아와 있거나 나간 적이 없으므로 다시 담긴 줄만큼은 새로 채우지 않는다.
 * ★ 하나은행 대량이체(현금 제품값 구매)는 케이뱅크 보낼 돈이 아니다 — resend 는 항상 0 이고 직접 더한 금액은 저장되지 않는다.
 */
'use strict';

const pool = require('../db/pool');

const EXTRA_MAX = 1000000000;   // 직접 더한 금액 상한(원) — 10억

const _n = v => (v == null || v === '' ? 0 : Number(v));

/** 한 대량이체의 계산 재료(DB 행) → 숫자 묶음. 순수 함수 — 정의가 이 한 줄(sendAmount)에 있다. */
function composeSend(r) {
  const totalAmount = _n(r.total_amount);
  const resendAmount = _n(r.resend_amount);
  const extraAmount = _n(r.manual_extra_amount);
  return {
    totalAmount,
    productTotal: _n(r.product_total),
    feeTotal: _n(r.fee_total),
    resendAmount,
    extraAmount,
    sendAmount: totalAmount - resendAmount + extraAmount,
    extraBy: r.manual_extra_by || '',
    extraAt: r.manual_extra_at || null,
  };
}

/** 인트라넷 피드용 — 같은 숫자를 snake_case 정수 6개로. */
function feedSendFields(send) {
  return {
    total_amount: send.totalAmount,
    product_total: send.productTotal,
    fee_total: send.feeTotal,
    resend_amount: send.resendAmount,
    extra_amount: send.extraAmount,
    send_amount: send.sendAmount,
  };
}

/** 직접 더한 금액 입력 검사 — 0 이상 10억 이하 정수(원)만. 숫자로 읽히는 문자열은 받되 소수·음수·콤마·공백은 거부한다. */
function parseExtraAmount(v) {
  let n;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string' && /^\d{1,10}$/.test(v)) n = Number(v);
  else return { ok: false };
  if (!Number.isInteger(n) || n < 0 || n > EXTRA_MAX) return { ok: false };
  return { ok: true, amount: n };
}

/** 대량이체별 보낼 돈 재료 — `batchIds` 가 없으면 전체. 반환 Map(batchId → composeSend 결과). */
async function loadSendBreakdowns(db = pool, batchIds = null) {
  const ids = Array.isArray(batchIds) ? batchIds.map(String) : null;
  const { rows } = await db.query(
    `WITH failed_first AS (
       -- 케이뱅크 대량이체에서 실패한 적 있는 줄 → 가장 이른 실패 대량이체의 만든 시각
       SELECT f.sheet_id, f.tab_name, f.row_index, MIN(fb.created_at) AS first_failed_at
         FROM payment_batch_items f
         JOIN payment_batches fb ON fb.id = f.batch_id
        WHERE fb.bank = 'kbank' AND f.status = 'failed'
        GROUP BY f.sheet_id, f.tab_name, f.row_index)
     SELECT b.id, b.bank, b.total_amount, b.manual_extra_amount, b.manual_extra_by, b.manual_extra_at,
            COALESCE(SUM(i.product_price), 0) AS product_total,
            COALESCE(SUM(i.review_fee), 0)    AS fee_total,
            COALESCE(SUM(i.amount) FILTER (WHERE b.bank = 'kbank' AND ff.first_failed_at < b.created_at), 0) AS resend_amount
       FROM payment_batches b
       LEFT JOIN payment_batch_items i ON i.batch_id = b.id
       LEFT JOIN failed_first ff
         ON ff.sheet_id = i.sheet_id AND ff.tab_name = i.tab_name AND ff.row_index = i.row_index
      WHERE ($1::uuid[] IS NULL OR b.id = ANY($1::uuid[]))
      GROUP BY b.id`,
    [ids]);
  const out = new Map();
  for (const r of rows) out.set(String(r.id), { bank: r.bank, send: composeSend(r) });
  return out;
}

module.exports = { EXTRA_MAX, composeSend, feedSendFields, parseExtraAmount, loadSendBreakdowns };
