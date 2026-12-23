'use strict';
/**
 * 계약만 잇기 — 인트라넷이 「이 리뷰오더는 이 계약」이라고 알려 주면 작업오더의 계약 칸과 정산 연결을 함께 채운다 (결정 524).
 *
 * ★ 왜 따로 있나: 원본 수정(PUT /intake/source/:id)으로 계약을 붙이면 오더 **전체 내용**이 같이 와서,
 *   그 사이 모집인원 하나만 달라져도 통째로 거절된다(2026-12-23 실측: 후속 매칭 10건 중 5건 실패). 여기는 계약 칸만 받는다.
 * ★★ 불변식(완화 금지):
 *   ① 작업 내용·모집인원·원본 번호(source_revision)·공유 버전(sync_version)은 건드리지 않는다.
 *   ② 이미 **다른** 계약이 붙은 오더·작업은 바꾸지 않는다(409) — 여기는 빈칸을 채우는 길이지 계약을 바꾸는 길이 아니다.
 *      예외 하나(결정 526): 인트라넷이 「그 계약은 삭제됐다」며 replacesSalesId 로 **지금 붙은 바로 그 계약**을 짚어 준 경우만 새 계약으로 바꾼다.
 *      짚은 계약과 지금 붙은 계약이 다르면 409. 사람이 이은 정산 연결은 이때도 덮지 않는다(settlementAutoLink 규칙 5).
 *   ③ 작업오더와 정산 연결은 **한 트랜잭션** — 한쪽만 이어진 채 성공이라고 답하지 않는다.
 *   ④ 정산 연결 규칙은 settlementAutoLink.service 하나를 부른다(사본 금지).
 */
const { ensureSettlementLinkForWorkOrder } = require('./settlementAutoLink.service');

const _s = v => String(v == null ? '' : v).trim();

class LinkStop extends Error {
  constructor(status, code, message, extra) { super(message); this.status = status; this.code = code; this.extra = extra || {}; }
}

/**
 * @returns {Promise<{ status:number, body:object, order?:object }>} 업무상 거절은 던지지 않고 status·body 로, DB 오류만 던진다.
 */
async function linkContractToSourceOrder(pool, args = {}) {
  const sourceId = _s(args.sourceReviewOrderId), salesId = _s(args.salesId);
  if (!sourceId || !salesId) return { status: 400, body: { ok: false, code: 'bad_request', error: '리뷰오더와 계약이 필요합니다.' } };
  const replaces = _s(args.replacesSalesId) === salesId ? '' : _s(args.replacesSalesId);
  const quoteId = _s(args.quoteId), contractNumber = _s(args.contractNumber), adv = args.advertiser || {};
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: found } = await client.query('SELECT id FROM work_orders WHERE source_review_order_id = $1 LIMIT 1', [sourceId]);
    if (!found.length) throw new LinkStop(404, 'not_found', '리뷰웹에서 작업오더를 찾을 수 없습니다.');
    // 원본 수정 쪽 연결 보장과 같은 잠금 — 두 길이 겹쳐도 줄을 선다. 잠근 뒤에 최신 행을 읽는다.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`settlement_link:${found[0].id}`]);
    const { rows } = await client.query('SELECT * FROM work_orders WHERE id = $1 FOR UPDATE', [found[0].id]);
    const cur = rows[0];
    if (!cur || cur.deleted_at) throw new LinkStop(404, 'deleted', '리뷰웹에서 삭제된 작업오더입니다.');
    const replacing = !!replaces && _s(cur.sales_id) === replaces;
    if (_s(cur.sales_id) && _s(cur.sales_id) !== salesId && !replacing) {
      throw new LinkStop(409, 'order_has_contract', `리뷰웹에서 이미 다른 계약(${_s(cur.contract_number) || '번호 없음'})이 붙은 작업입니다.`);
    }
    const { rows: saved } = await client.query(
      `UPDATE work_orders SET
         sales_id = $2,
         quote_id = CASE WHEN $9::boolean OR COALESCE(quote_id,'') = '' THEN $3 ELSE quote_id END,
         contract_number = CASE WHEN $9::boolean OR COALESCE(contract_number,'') = '' THEN $4 ELSE contract_number END,
         intranet_advertiser_id = CASE WHEN COALESCE(intranet_advertiser_id,'') = '' THEN $5 ELSE intranet_advertiser_id END,
         intranet_advertiser_name = CASE WHEN COALESCE(intranet_advertiser_name,'') = '' THEN $6 ELSE intranet_advertiser_name END,
         intranet_advertiser_contact = CASE WHEN COALESCE(intranet_advertiser_contact,'') = '' THEN $7 ELSE intranet_advertiser_contact END,
         intranet_advertiser_business_number = CASE WHEN COALESCE(intranet_advertiser_business_number,'') = '' THEN $8 ELSE intranet_advertiser_business_number END,
         updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [cur.id, salesId, quoteId, contractNumber, _s(adv.id), _s(adv.name), _s(adv.contact), _s(adv.businessNumber), replacing]);
    const link = await ensureSettlementLinkForWorkOrder(client, {
      // ★ 요청값이 아니라 **저장된** 값 — 오더에 원래 있던 견적·계약번호가 정산 연결에서만 비지 않게
      sheetId: cur.linked_tab_sheet_id, tabName: cur.linked_tab_name, salesId, quoteId: saved[0].quote_id, contractNumber: saved[0].contract_number,
      prevSalesId: replaces, reason: 'contract_link',
    });
    if (link === 'kept_existing') throw new LinkStop(409, 'tab_has_contract', '리뷰웹 작업보드에 이미 다른 계약이 이어져 있습니다. 작업보드의 [계약 매칭]에서 확인해 주세요.');
    if (link === 'failed') throw new LinkStop(502, 'link_failed', '리뷰웹에서 계약을 잇지 못했습니다. 잠시 뒤 다시 눌러 주세요.');
    await client.query('COMMIT');
    // link = linked | already | relinked | null(아직 접수 전 — 작업보드가 없다. 접수될 때 이 계약으로 이어진다)
    return { status: 200, order: saved[0], body: { ok: true, work_order_id: cur.id, settlement_link: link || 'pending', already: _s(cur.sales_id) === salesId } };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e instanceof LinkStop) return { status: e.status, body: { ok: false, code: e.code, error: e.message, ...e.extra } };
    throw e;
  } finally {
    client.release();
  }
}

module.exports = { linkContractToSourceOrder };
