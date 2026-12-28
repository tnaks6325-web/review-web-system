'use strict';
/**
 * 작업오더 → 정산 계약 연결(trackb_settlement_links) 「보장」 — 결정 489.
 *
 * ★★ 단일 출처. 접수(order.routes accept 8b)와 intake 수정(후속 계약 매칭)이 **이 함수 하나**를 부른다.
 *    사본을 세우면 두 경로의 규율이 갈린다(예전엔 접수만 연결을 만들고, 수정 경로는 안 만들어 사람이 손으로 메웠다).
 *
 * 규칙(우선순위대로):
 *   1. salesId 없음                                   → null (아무것도 안 함)
 *   2. 그 탭에 활성 연결 없음                          → INSERT(linked_by='자동(작업오더)')   → 'linked'
 *   3. 활성 연결의 sales_id == salesId                 → 빈 quote_id·contract_number 만 채움   → 'already'
 *   4. 활성 연결이 「자동(작업오더)」이고 sales_id == prevSalesId
 *      (= 이 오더가 예전에 붙인 자동 연결)              → 소프트삭제 후 새 계약 INSERT           → 'relinked'
 *   5. 그 밖(사람이 만든 연결 · 남의 계약)               → 안 덮음 + 경고 로그                    → 'kept_existing'
 *   실패(DB 오류 등)                                   → 'failed' (절대 throw 하지 않는다 — fail-soft)
 *
 * ★★ 불변식(완화 금지):
 *   ① 사람이 만든 연결(linked_by ≠ AUTO_LINK_BY)은 **절대 덮지 않는다**(규칙 3 의 빈칸 채우기는 덮기가 아니다 — 값이 있는 칸은 그대로).
 *   ② 연결 실패가 접수·수정 저장을 실패시키지 않는다(호출부는 결과 문자열만 받는다).
 *   ③ 탭당 활성 연결 1개 — 소프트삭제 → INSERT 를 **한 트랜잭션**으로(trackB.linkSettlement 와 같은 순서).
 *   ④ 계약을 추측하지 않는다 — 호출부가 준 salesId 만 쓴다.
 *
 * @param db   pg Pool(자체 트랜잭션) 또는 이미 BEGIN 된 client(SAVEPOINT 로 격리 — 실패해도 바깥 트랜잭션을 망가뜨리지 않는다)
 * @returns {Promise<null|'linked'|'already'|'relinked'|'kept_existing'|'failed'>}
 */
const { logger } = require('../utils/logger');

const AUTO_LINK_BY = '자동(작업오더)';   // workTabDelete.service 의 SETTLEMENT_AUTO_BY 와 같은 표기(시험이 같음을 고정)

const _s = v => String(v == null ? '' : v).trim();

function _insertLink(q, { sheetId, tabName, salesId, quoteId, contractNumber }) {
  return q.query(
    `INSERT INTO trackb_settlement_links (sheet_id, tab_name, sales_id, quote_id, contract_number, linked_by)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [sheetId, tabName, salesId, quoteId || null, contractNumber || '', AUTO_LINK_BY]);
}

async function _decide(q, a) {
  const { rows: exist } = await q.query(
    `SELECT id, sales_id, quote_id, contract_number, linked_by FROM trackb_settlement_links
      WHERE sheet_id=$1 AND tab_name=$2 AND deleted_at IS NULL LIMIT 1`, [a.sheetId, a.tabName]);

  if (!exist.length) {                                                  // 규칙 2
    await _insertLink(q, a);
    return 'linked';
  }
  const cur = exist[0];
  if (_s(cur.sales_id) === a.salesId) {                                 // 규칙 3
    const fillQuote = !_s(cur.quote_id) && a.quoteId;
    const fillNumber = !_s(cur.contract_number) && a.contractNumber;
    if (fillQuote || fillNumber) {
      // 값이 있는 칸은 그대로 — 빈 칸만 채운다(WHERE 로 한 번 더 잠근다: 그 사이 사람이 값을 넣었으면 건드리지 않음).
      await q.query(
        `UPDATE trackb_settlement_links SET
           quote_id = CASE WHEN COALESCE(quote_id,'')='' THEN $2 ELSE quote_id END,
           contract_number = CASE WHEN COALESCE(contract_number,'')='' THEN $3 ELSE contract_number END
         WHERE id=$1 AND deleted_at IS NULL`,
        [cur.id, fillQuote ? a.quoteId : null, fillNumber ? a.contractNumber : '']);
    }
    return 'already';
  }
  if (cur.linked_by === AUTO_LINK_BY && a.prevSalesId && _s(cur.sales_id) === a.prevSalesId) {   // 규칙 4
    // 조건을 UPDATE 에 다시 건다 — 읽은 뒤 사람이 바꿨으면 0행 → 덮지 않는다.
    const { rowCount } = await q.query(
      `UPDATE trackb_settlement_links SET deleted_at=NOW()
        WHERE id=$1 AND deleted_at IS NULL AND linked_by=$2 AND sales_id=$3`,
      [cur.id, AUTO_LINK_BY, a.prevSalesId]);
    if (rowCount) {
      await _insertLink(q, a);
      return 'relinked';
    }
  }
  return 'kept_existing';                                               // 규칙 5
}

async function ensureSettlementLinkForWorkOrder(db, args = {}) {
  // ★ 시트 id·탭 이름은 **그대로**(다듬지 않는다) — 연결 표의 키이고, 구글 시트 탭 이름은 앞뒤 공백이 있을 수 있다. 다듬으면 다른 탭이 된다(접수의 종전 INSERT 도 원문 그대로).
  const raw = v => String(v == null ? '' : v);
  const a = {
    sheetId: raw(args.sheetId), tabName: raw(args.tabName), salesId: _s(args.salesId),
    quoteId: _s(args.quoteId), contractNumber: _s(args.contractNumber), prevSalesId: _s(args.prevSalesId),
  };
  if (!a.salesId) return null;                                          // 규칙 1
  const tag = `${a.sheetId}/${a.tabName}`;
  const why = args.reason || 'work_order';
  if (!a.sheetId.trim() || !a.tabName.trim()) return null;                            // 접수 전(탭 없음) — 접수 때 규칙 2 로 붙는다

  // ★ 진짜 pg 의 빌린 연결(PoolClient)에도 connect 가 있다 — connect 만 보면 이미 열린 거래를 풀로 착각해 「Client has already been connected」로 늘 실패한다.
  //   release 가 있으면 빌린 연결이다(풀에는 없다).
  const own = typeof db.connect === 'function' && typeof db.release !== 'function';
  let q = db, client = null, sp = false;
  try {
    if (own) {
      client = await db.connect();
      q = client;
      await client.query('BEGIN');
    } else {
      await db.query('SAVEPOINT settlement_auto_link');
      sp = true;
    }
    let status;
    try {
      status = await _decide(q, a);
    } catch (e) {
      // 같은 탭에 동시에 연결이 들어오면 유니크 인덱스가 막는다 — 한 번만 다시 판정(이긴 쪽이 만든 행을 읽는다).
      if (!(e && e.code === '23505')) throw e;
      if (own) { await client.query('ROLLBACK'); await client.query('BEGIN'); }
      else { await db.query('ROLLBACK TO SAVEPOINT settlement_auto_link'); }
      status = await _decide(q, a);
    }
    if (own) await client.query('COMMIT');
    else if (sp) await db.query('RELEASE SAVEPOINT settlement_auto_link');

    if (status === 'linked') logger.info(`[settlement-auto-link] 연결(${why}): ${tag} → ${a.contractNumber || a.salesId}`);
    else if (status === 'relinked') logger.info(`[settlement-auto-link] 계약 변경 따라감(${why}): ${tag} ${a.prevSalesId} → ${a.contractNumber || a.salesId}`);
    else if (status === 'kept_existing') logger.warn(`[settlement-auto-link] 다른 연결이 이미 있어 안 바꿈(${why}): ${tag} (오더 계약 ${a.contractNumber || a.salesId})`);
    return status;
  } catch (e) {
    try {
      if (own && client) await client.query('ROLLBACK');
      else if (sp) await db.query('ROLLBACK TO SAVEPOINT settlement_auto_link');
    } catch (_) { /* 이미 끊긴 연결 */ }
    logger.warn(`[settlement-auto-link] 연결 실패(저장은 완료 · ${why}): ${tag} — ${e && e.message}`);
    return 'failed';
  } finally {
    if (client && typeof client.release === 'function') client.release();
  }
}

// 결정 539 — 작업 기준 계약 잇기(workContractLink.service)가 「바꿔 잇기」에서 같은 INSERT 를 쓰도록 내보낸다(INSERT 사본 금지 · 이 파일의 INSERT 는 여전히 한 곳).
module.exports = { ensureSettlementLinkForWorkOrder, AUTO_LINK_BY, insertAutoSettlementLink: _insertLink };
