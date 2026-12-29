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

module.exports = { hiddenResultSeqs };
