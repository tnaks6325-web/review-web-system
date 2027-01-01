'use strict';
/**
 * 작업 기준 계약 잇기·끊기 — 인트라넷이 「이 작업은 이 계약」이라고 (시트·탭) 으로 알려 주면
 * 작업오더의 계약 칸과 작업보드의 정산 연결(trackb_settlement_links)을 한 트랜잭션으로 맞춘다 (결정 539).
 *
 * ★ 왜 따로 있나: 기존 contract-link(결정 524·526)는 인트라넷 리뷰오더 id(work_orders.source_review_order_id)로만 작업을 찾는다.
 *   리뷰웹에서 인트라넷 오더 없이 만든 작업(옛 wo_… · 탭만 있는 작업)은 그 길로는 계약을 받을 수 없어
 *   인트라넷에서 이은 계약이 작업보드에 「계약 없음」으로 보였고, 다른 계약으로 옮길 수도 없었다(사용자 확정 2026-12-28 「어디서 이어도 양쪽 똑같이」).
 * ★★ 불변식(완화 금지):
 *   ① 작업 내용·모집인원·source_revision·sync_version 은 건드리지 않는다(결정 524 와 같다).
 *   ② 이미 **다른** 계약이 붙어 있으면 바꾸지 않는다(409 has_other_contract). 바꾸려면 호출부가 replaces_sales_id 로 「지금 붙은 바로 그 계약」을 짚어야 한다.
 *      짚은 계약이 지금 붙은 계약과 다르면 409. 이 기준(현재 계약)은 작업보드 연결 > 작업오더 계약 칸 순서다(작업보드 화면과 같은 우선순위).
 *   ③ 작업오더와 정산 연결은 한 트랜잭션 — 한쪽만 이어진 채 성공이라고 답하지 않는다.
 *   ④ 바꿔 잇기의 새 연결은 「자동(작업오더)」 표기(AUTO_LINK_BY) — 사람이 만든 연결로 보지 않아 이후 자동 연결·정리가 종전대로 움직인다.
 *      (workTabDelete 의 「손 안 댄 연결」 판정이 이 표기와 정확히 같을 때만 자동으로 본다 — 표기를 바꾸지 않는다.)
 *   ⑤ 빈 칸 채우기(현재 계약 없음 · 같은 계약)는 settlementAutoLink.ensureSettlementLinkForWorkOrder 를 그대로 부른다(규칙 사본 금지).
 *   ⑥ 끊기는 현재 계약이 그 계약일 때만(409 not_current).
 */
const { ensureSettlementLinkForWorkOrder, insertAutoSettlementLink } = require('./settlementAutoLink.service');
const { WORK_ORDER_TABS_SQL } = require('./workOrderTabs');
const { logger } = require('../utils/logger');

const _s = v => String(v == null ? '' : v).trim();
const _raw = v => String(v == null ? '' : v);   // 시트 id·탭 이름은 다듬지 않는다(결정 489 — 앞뒤 공백이 있는 탭은 다듬으면 다른 탭이 된다)

class LinkStop extends Error {
  constructor(status, code, message, extra) { super(message); this.status = status; this.code = code; this.extra = extra || {}; }
}

/**
 * 작업 찾기 + 잠금 — 작업오더 id 가 있으면 그것(삭제 안 된 것), 없거나 못 찾으면 탭으로(명시 Track B 링크 → 직접 연결 순서 = 피드·작업 조건 카드와 같다).
 * 작업오더가 없어도 탭이 있으면 탭만 있는 작업으로 다룬다. 둘 다 없으면 404.
 * ★ 잠금 순서: 작업오더 → 탭 (기존 연결 보장·계약만 잇기와 같은 열쇠 `settlement_link:<작업오더>` 를 써서 겹쳐도 줄을 선다).
 */
async function _resolve(client, args) {
  const woId = _s(args.workOrderId);
  let sheetId = _raw(args.sheetId), tabName = _raw(args.tabName);
  const hasTab = !!(sheetId.trim() && tabName.trim());
  if ((sheetId.trim() || tabName.trim()) && !hasTab) throw new LinkStop(400, 'bad_request', '시트와 탭 이름은 함께 필요합니다.');
  if (!woId && !hasTab) throw new LinkStop(400, 'bad_request', '작업오더 또는 시트·탭이 필요합니다.');

  let wo = null;
  if (woId) {
    const { rows } = await client.query('SELECT id FROM work_orders WHERE id = $1 AND deleted_at IS NULL LIMIT 1', [woId]);
    if (rows.length) wo = rows[0];
  }
  if (!wo && hasTab) {
    const { rows } = await client.query(
      `SELECT w.id FROM work_orders w
         LEFT JOIN trackb_work_order_links l
           ON l.work_order_id = w.id AND l.sheet_id = $1 AND l.tab_name = $2 AND l.deleted_at IS NULL
        WHERE w.deleted_at IS NULL AND ((w.linked_tab_sheet_id = $1 AND w.linked_tab_name = $2) OR l.id IS NOT NULL)
        ORDER BY (l.id IS NOT NULL) DESC, w.created_at DESC LIMIT 1`, [sheetId, tabName]);
    if (rows.length) wo = rows[0];
  }

  if (wo) await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`settlement_link:${wo.id}`]);
  if (hasTab) await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`settlement_link_tab:${sheetId}||${tabName}`]);

  let cur = null;
  if (wo) {
    // 잠근 뒤에 최신 행을 읽는다
    const { rows } = await client.query('SELECT * FROM work_orders WHERE id = $1 FOR UPDATE', [wo.id]);
    cur = rows[0] || null;
    if (!cur || cur.deleted_at) cur = null;
  }
  if (cur) {
    const woSheet = _raw(cur.linked_tab_sheet_id), woTab = _raw(cur.linked_tab_name);
    const woHasTab = !!(woSheet.trim() && woTab.trim());
    if (hasTab) {
      // 호출부가 짚은 탭이 이 작업의 탭이 아니면 멈춘다(엉뚱한 탭에 계약을 쓰지 않는다) — 직접 연결 또는 명시 Track B 링크 둘 중 하나여야 한다
      let ok = woHasTab && woSheet === sheetId && woTab === tabName;
      if (!ok) {
        const { rows } = await client.query(
          `SELECT 1 FROM trackb_work_order_links WHERE work_order_id = $1 AND sheet_id = $2 AND tab_name = $3 AND deleted_at IS NULL LIMIT 1`,
          [cur.id, sheetId, tabName]);
        ok = rows.length > 0;
      }
      if (!ok) throw new LinkStop(409, 'tab_mismatch', '이 작업오더에 이어진 작업보드가 아닙니다. 시트·탭을 다시 확인해 주세요.');
    } else {
      // 탭을 안 알려 줬으면 이 작업의 「주 탭」 — 피드(paybackLedgerFeed.works)와 같은 순서(명시 Track B 링크 id 순 → 직접 연결)를 같은 SQL 로(workOrderTabs).
      // 그것도 없으면 접수 전 — 탭 없음(pending). (직접 연결을 먼저 보면 명시 링크가 있는 작업에서 피드와 다른 탭에 계약이 붙는다 — 결정 539 리뷰)
      const { rows } = await client.query(WORK_ORDER_TABS_SQL, [[cur.id]]);
      if (rows.length) { sheetId = _raw(rows[0].sheet_id); tabName = _raw(rows[0].tab_name); }
    }
  } else if (hasTab) {
    // 작업오더 없는 탭만 있는 작업 — 탭이 실제로 있어야 한다(없는 탭에 계약을 쓰지 않는다)
    const { rows } = await client.query(
      `SELECT 1 WHERE EXISTS (SELECT 1 FROM tab_configs WHERE sheet_id = $1 AND tab_name = $2)
           OR EXISTS (SELECT 1 FROM trackb_work_order_links WHERE sheet_id = $1 AND tab_name = $2 AND deleted_at IS NULL)
           OR EXISTS (SELECT 1 FROM trackb_settlement_links WHERE sheet_id = $1 AND tab_name = $2 AND deleted_at IS NULL)
           OR EXISTS (SELECT 1 FROM review_index WHERE sheet_id = $1 AND tab_name = $2)`, [sheetId, tabName]);
    if (!rows.length) throw new LinkStop(404, 'not_found', '리뷰웹에서 작업(작업오더 또는 작업보드)을 찾을 수 없습니다.');
  } else {
    throw new LinkStop(404, 'not_found', '리뷰웹에서 작업오더를 찾을 수 없습니다.');
  }

  const tab = (sheetId.trim() && tabName.trim()) ? { sheetId, tabName } : null;
  let link = null;
  if (tab) {
    // ★ 읽은 연결 행을 **잠근다**(FOR UPDATE) — 작업보드 쪽 쓰기(trackB.linkSettlement)는 우리 advisory 잠금을 안 잡는다.
    //   이 행을 잡고 있으면 그쪽의 「소프트삭제 → INSERT」 가 우리 커밋까지 기다리고, 우리가 허락받은(replaces) 계약이 아닌 것을 지우지 않는다.
    const { rows } = await client.query(
      `SELECT id, sales_id, quote_id, contract_number, linked_by FROM trackb_settlement_links
        WHERE sheet_id = $1 AND tab_name = $2 AND deleted_at IS NULL LIMIT 1 FOR UPDATE`, [tab.sheetId, tab.tabName]);
    link = rows[0] || null;
  }
  // 현재 계약 = 작업보드 연결 > 작업오더 계약 칸(작업보드가 보여 주는 값과 같은 순서)
  const current = _s(link && link.sales_id) || _s(cur && cur.sales_id);
  return { cur, tab, link, current };
}

/**
 * @param {object} args  { workOrderId?, sheetId, tabName, salesId, quoteId?, contractNumber?, replacesSalesId?, byName?, advertiser:{id,name,contact,businessNumber} }
 * @returns {Promise<{ status:number, body:object, order?:object }>} 업무상 거절은 던지지 않고 status·body 로, DB 오류만 던진다.
 */
async function linkContractToWork(pool, args = {}) {
  const salesId = _s(args.salesId);
  if (!salesId) return { status: 400, body: { ok: false, code: 'bad_request', error: '계약이 필요합니다.' } };
  const replaces = _s(args.replacesSalesId) === salesId ? '' : _s(args.replacesSalesId);
  const quoteId = _s(args.quoteId), contractNumber = _s(args.contractNumber), adv = args.advertiser || {};
  const client = await pool.connect();
  let resolvedTab = null;
  try {
    await client.query('BEGIN');
    const { cur, tab, link, current } = await _resolve(client, args);
    resolvedTab = tab;

    if (current && current !== salesId && current !== replaces) {
      throw new LinkStop(409, 'has_other_contract', `리뷰웹에서 이미 다른 계약(${_s(link && link.contract_number) || _s(cur && cur.contract_number) || '번호 없음'})이 붙은 작업입니다.`, { current_sales_id: current });
    }
    const replacing = !!replaces && current === replaces;
    const previous = current && current !== salesId ? current : null;

    let saved = null;
    if (cur) {
      // ★ 견적·계약번호는 계약에 딸린 값이다 — 바꿔 잇기뿐 아니라 **저장된 sales_id 가 바뀌는 모든 경우**(작업보드 연결은 이미 B 인데 작업오더 칸은 옛 A 인 어긋남 정리 포함)
      //   요청의 새 값으로 덮는다(옛 계약의 견적·번호가 새 계약 옆에 남지 않게). sales_id 가 그대로면 종전처럼 빈 칸만 채운다.
      const { rows } = await client.query(
        `UPDATE work_orders SET
           sales_id = $2,
           quote_id = CASE WHEN $9::boolean OR COALESCE(sales_id,'') <> $2 OR COALESCE(quote_id,'') = '' THEN $3 ELSE quote_id END,
           contract_number = CASE WHEN $9::boolean OR COALESCE(sales_id,'') <> $2 OR COALESCE(contract_number,'') = '' THEN $4 ELSE contract_number END,
           intranet_advertiser_id = CASE WHEN COALESCE(intranet_advertiser_id,'') = '' THEN $5 ELSE intranet_advertiser_id END,
           intranet_advertiser_name = CASE WHEN COALESCE(intranet_advertiser_name,'') = '' THEN $6 ELSE intranet_advertiser_name END,
           intranet_advertiser_contact = CASE WHEN COALESCE(intranet_advertiser_contact,'') = '' THEN $7 ELSE intranet_advertiser_contact END,
           intranet_advertiser_business_number = CASE WHEN COALESCE(intranet_advertiser_business_number,'') = '' THEN $8 ELSE intranet_advertiser_business_number END,
           updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [cur.id, salesId, quoteId, contractNumber, _s(adv.id), _s(adv.name), _s(adv.contact), _s(adv.businessNumber), replacing]);
      saved = rows[0];
    }

    let settlement = 'pending';                       // 작업오더만 있고 아직 작업보드(탭)가 없다 — 접수될 때 이 계약으로 이어진다
    if (tab) {
      // ★ 요청값이 아니라 **저장된** 값 — 작업오더에 원래 있던 견적·계약번호가 정산 연결에서만 비지 않게(탭만 있는 작업은 요청값)
      const useQuote = saved ? _s(saved.quote_id) : quoteId, useNumber = saved ? _s(saved.contract_number) : contractNumber;
      if (replacing) {
        // 바꿔 잇기 — 호출부가 「지금 붙은 바로 그 계약」을 짚었다. 작업보드 [계약 매칭]과 같은 순서(소프트삭제 → INSERT)로, 누가 이었든 옮긴다.
        // (사람이 이은 연결도 옮긴다: 인트라넷에서 사람이 계약을 옮기겠다고 짚은 것이다. 짚은 계약이 다르면 위에서 이미 409.)
        // ★ 읽은 바로 그 연결(id + sales_id)일 때만 지운다 — 읽은 뒤 다른 계약으로 바뀌었으면 0행 → 아무것도 지우지 않고 409(허락받지 않은 계약을 지우지 않는다).
        //   읽은 연결이 없으면(작업오더 칸에만 옛 계약) 지울 것이 없다 — 그 사이 다른 연결이 생겼다면 INSERT 가 유일 색인(uq_trackb_settle_link_active)에 막힌다(아래 23505 → 409).
        if (link) {
          const { rowCount } = await client.query(
            `UPDATE trackb_settlement_links SET deleted_at = NOW() WHERE id = $1 AND COALESCE(sales_id,'') = $2 AND deleted_at IS NULL`,
            [link.id, link.sales_id == null ? '' : String(link.sales_id)]);
          if (rowCount !== 1) {
            const { rows } = await client.query(
              `SELECT sales_id FROM trackb_settlement_links WHERE sheet_id = $1 AND tab_name = $2 AND deleted_at IS NULL LIMIT 1`, [tab.sheetId, tab.tabName]);
            throw new LinkStop(409, 'has_other_contract', '리뷰웹 작업보드의 계약이 그 사이 바뀌었습니다. 다시 확인해 주세요.', { current_sales_id: _s(rows[0] && rows[0].sales_id) || current });
          }
        }
        await insertAutoSettlementLink(client, { sheetId: tab.sheetId, tabName: tab.tabName, salesId, quoteId: useQuote, contractNumber: useNumber });
        settlement = 'linked';
      } else {
        const r = await ensureSettlementLinkForWorkOrder(client, {
          sheetId: tab.sheetId, tabName: tab.tabName, salesId, quoteId: useQuote, contractNumber: useNumber, prevSalesId: '', reason: 'work_contract_link',
        });
        if (r === 'kept_existing') throw new LinkStop(409, 'has_other_contract', '리뷰웹 작업보드에 이미 다른 계약이 이어져 있습니다. 작업보드의 [계약 매칭]에서 확인해 주세요.', { current_sales_id: current });
        if (r === 'failed' || !r) throw new LinkStop(502, 'link_failed', '리뷰웹에서 계약을 잇지 못했습니다. 잠시 뒤 다시 눌러 주세요.');
        settlement = 'linked';
      }
    }
    await client.query('COMMIT');
    logger.info(`[work-contract-link] ${cur ? cur.id : '(탭만)'} ${tab ? `${tab.sheetId}/${tab.tabName}` : '(탭 없음)'} → 계약 ${contractNumber || salesId}${previous ? ` (이전 ${previous})` : ''} by ${_s(args.byName) || '-'}`);
    return { status: 200, order: saved || undefined, body: { ok: true, work_order_id: cur ? cur.id : null, previous_sales_id: previous, settlement } };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e instanceof LinkStop) return { status: e.status, body: { ok: false, code: e.code, error: e.message, ...e.extra } };
    if (e && e.code === '23505') {
      // 같은 탭에 다른 쪽(작업보드)이 그 사이 활성 연결을 만들었다 — 탭당 활성 1개 유일 색인이 막았다. 반쪽 성공 없이 전부 되돌리고 409.
      let cs = '';
      try {
        if (resolvedTab) {
          const { rows } = await client.query(`SELECT sales_id FROM trackb_settlement_links WHERE sheet_id = $1 AND tab_name = $2 AND deleted_at IS NULL LIMIT 1`, [resolvedTab.sheetId, resolvedTab.tabName]);
          cs = _s(rows[0] && rows[0].sales_id);
        }
      } catch (_) { /* 최선 노력 */ }
      return { status: 409, body: { ok: false, code: 'has_other_contract', error: '리뷰웹 작업보드의 계약이 그 사이 바뀌었습니다. 다시 확인해 주세요.', ...(cs ? { current_sales_id: cs } : {}) } };
    }
    throw e;
  } finally {
    client.release();
  }
}

/**
 * 현재 계약이 그 계약일 때만 끊는다. 이미 비어 있으면 그대로 성공(멱등).
 * 작업오더 칸은 그 계약일 때만 비운다(sales_id · 딸린 contract_number · quote_id).
 * @param {object} args  { workOrderId?, sheetId, tabName, salesId, byName? }
 */
async function unlinkContractFromWork(pool, args = {}) {
  const salesId = _s(args.salesId);
  if (!salesId) return { status: 400, body: { ok: false, code: 'bad_request', error: '계약이 필요합니다.' } };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { cur, tab, link, current } = await _resolve(client, args);
    if (current && current !== salesId) {
      throw new LinkStop(409, 'not_current', '리뷰웹에 붙은 계약이 요청한 계약과 다릅니다.', { current_sales_id: current });
    }
    let settlement = 'none', saved = null;
    if (current) {
      if (link && _s(link.sales_id) === salesId) {
        await client.query('UPDATE trackb_settlement_links SET deleted_at = NOW() WHERE id = $1 AND deleted_at IS NULL', [link.id]);
        settlement = 'unlinked';
      }
      if (cur && _s(cur.sales_id) === salesId) {
        const { rows } = await client.query(
          `UPDATE work_orders SET sales_id = '', contract_number = '', quote_id = '', updated_at = NOW() WHERE id = $1 AND sales_id = $2 RETURNING *`, [cur.id, cur.sales_id]);
        saved = rows[0] || null;
        if (settlement === 'none') settlement = 'unlinked';
      }
    }
    await client.query('COMMIT');
    if (settlement === 'unlinked') logger.info(`[work-contract-unlink] ${cur ? cur.id : '(탭만)'} ${tab ? `${tab.sheetId}/${tab.tabName}` : '(탭 없음)'} ← 계약 ${salesId} by ${_s(args.byName) || '-'}`);
    return { status: 200, order: saved || undefined, body: { ok: true, work_order_id: cur ? cur.id : null, settlement } };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e instanceof LinkStop) return { status: e.status, body: { ok: false, code: e.code, error: e.message, ...e.extra } };
    throw e;
  } finally {
    client.release();
  }
}

module.exports = { linkContractToWork, unlinkContractFromWork };
