'use strict';
/**
 * 미확인 이체 목록에서 뺄 결과 줄 — 살아 있는(취소하지 않은) 회수 요청의 「중복 입금」(결정 550).
 *
 * ★ 읽기만 한다. 요청을 취소하면 다음 조회부터 다시 보인다.
 * ★ 요청 하나는 결과 파일 하나에서 **한 줄만** 뺀다: 같은 파일 줄 키면 그 줄, 아니면 계좌 끝자리·금액·2분 이내의 가장 가까운 줄.
 * ★ 표가 없으면(마이그레이션 263 전) 아무것도 빼지 않는다. 트랜잭션 안에서도 쓰므로 조회 실패를 내지 않게 to_regclass 로 먼저 본다.
 */
const { parseTransferAt } = require('./paymentResultParse');

const SAME_TRANSFER_MS = 2 * 60 * 1000;

/**
 * @param {Array<{id:string, sha:string, rows:Array<{seq, accountTail, amount, transferredAt}>}>} uploads
 * @returns {Promise<Map<string, Set<number>>>} 업로드 id → 뺄 줄 번호
 */
async function hiddenResultSeqs(uploads, db) {
  const out = new Map();
  const targets = (uploads || []).filter(u => u && u.id && Array.isArray(u.rows) && u.rows.length);
  if (!targets.length) return out;
  const { rows: [table] } = await db.query(`SELECT to_regclass('payment_refund_requests') IS NOT NULL AS ok`);
  if (!table || !table.ok) return out;
  const { rows: requests } = await db.query(
    `SELECT second_key AS key, second_paid_at AS at, second_amount AS amount, account_tail AS tail
       FROM payment_refund_requests WHERE status <> 'cancelled' ORDER BY created_at, id`);
  if (!requests.length) return out;

  for (const upload of targets) {
    const hidden = new Set();
    const prefix = `file:${String(upload.sha || '').toLowerCase()}:`;
    const rest = [];
    for (const r of requests) {
      if (upload.sha && String(r.key || '').startsWith(prefix)) hidden.add(Number(r.key.slice(prefix.length)));
      else rest.push(r);
    }
    for (const r of rest) {
      const at = new Date(r.at).getTime();
      let best = null;
      for (const row of upload.rows) {
        if (hidden.has(Number(row.seq)) || Number(row.amount) !== Number(r.amount) || String(row.accountTail || '') !== String(r.tail || '')) continue;
        const parsed = parseTransferAt(row.transferredAt || '');
        if (!parsed) continue;
        const diff = Math.abs(Date.parse(parsed.iso) - at);
        if (diff <= SAME_TRANSFER_MS && (!best || diff < best.diff)) best = { seq: Number(row.seq), diff };
      }
      if (best) hidden.add(best.seq);
    }
    if (hidden.size) out.set(upload.id, hidden);
  }
  return out;
}

/* ── 회수 요청 중인 이체가 다른 줄의 지급 근거가 됐는가 ─────────
 * 결과 파일 반영은 막지 않으므로, 반영 응답(refundRequestedPaid)과 요청 조회(conflict)가 이 조건 하나를 같이 쓴다.
 * r = 회수 요청, i = 대량이체 항목. 요청의 줄이 아닌 줄의 지급 항목이 「중복 입금」과 같은 이체이면 참.
 *  · 파일 줄 키: 이체 시각이 정확히 같다. 그 키의 파일이 담긴 대량이체라면 줄 번호까지 같아야 한다(같은 파일의 다른 줄은 다른 이체).
 *  · 통장·직접 적기 키: 2분 이내(목록에서 빼는 규칙과 같다).
 *  · 모든 키: 통장 확인 항목은 시각이 통장 시각이라 같은 한국 날짜면 같은 이체(_claimTransfers 와 같은 규칙).
 *    ★ 요청 뒤(1분 전 이후)에 적힌 확정만 — 그전 확정은 만들 때 하나씩 짝지어 가렸다. 다 잡으면 같은 날 여러 줄 받은 사람의 링크가
 *    처음부터 닫힌다. 1분은 만드는 동안 확정이 끼어드는 틈.
 */
const PAID_ELSEWHERE_ON = `
  i.status = 'paid' AND i.amount = r.second_amount
  AND right(regexp_replace(COALESCE(i.bank_account,''), '[^0-9]', '', 'g'), 4) = r.account_tail
  AND (i.sheet_id, i.tab_name, i.row_index) IS DISTINCT FROM (r.sheet_id, r.tab_name, r.row_index)
  AND (CASE WHEN r.second_key LIKE 'file:%'
        THEN i.paid_at = r.second_paid_at
             AND (i.result_seq::text = split_part(r.second_key, ':', 3)
                  OR NOT EXISTS (SELECT 1 FROM payment_result_uploads u
                                  WHERE u.batch_id = i.batch_id AND u.file_sha256 = split_part(r.second_key, ':', 2)))
        ELSE i.paid_at BETWEEN r.second_paid_at - INTERVAL '2 minutes' AND r.second_paid_at + INTERVAL '2 minutes'
      END
    OR (i.result_status LIKE '통장 확인%'
        AND (i.paid_at AT TIME ZONE 'Asia/Seoul')::date = (r.second_paid_at AT TIME ZONE 'Asia/Seoul')::date
        AND EXISTS (SELECT 1 FROM payment_result_uploads b
                     WHERE b.batch_id = i.batch_id AND b.file_format = 'bank' AND b.applied
                       AND b.applied_at >= r.created_at - INTERVAL '1 minute')))`;

/** 요청 id 가운데 지금 「중복 입금」이 다른 줄의 지급 근거인 것. */
async function conflictRequestIds(ids, db) {
  if (!ids.length) return new Set();
  const { rows } = await db.query(
    `SELECT r.id FROM payment_refund_requests r
      WHERE r.id = ANY($1::uuid[]) AND r.status <> 'cancelled'
        AND EXISTS (SELECT 1 FROM payment_batch_items i WHERE ${PAID_ELSEWHERE_ON})`, [ids]);
  return new Set(rows.map(r => r.id));
}

/** 방금 반영한 줄(대량이체·줄 번호) 가운데 회수 요청 중인 이체 → [{seq, amount, requestId}]. 표가 없으면 []. */
async function refundRequestedPaid(batchId, seqs, db) {
  if (!seqs.length) return [];
  const { rows: [table] } = await db.query(`SELECT to_regclass('payment_refund_requests') IS NOT NULL AS ok`);
  if (!table || !table.ok) return [];
  const { rows } = await db.query(
    `SELECT i.result_seq AS seq, i.amount, r.id AS "requestId"
       FROM payment_batch_items i JOIN payment_refund_requests r ON ${PAID_ELSEWHERE_ON}
      WHERE r.status <> 'cancelled' AND i.batch_id = $1 AND i.result_seq = ANY($2::int[])
      ORDER BY i.result_seq, r.created_at, r.id`, [batchId, seqs]);
  return rows.map(r => ({ seq: Number(r.seq), amount: Number(r.amount), requestId: r.requestId }));
}

module.exports = { hiddenResultSeqs, conflictRequestIds, refundRequestedPaid };
