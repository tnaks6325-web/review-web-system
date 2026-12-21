'use strict';

/**
 * 블로그체험단 2단계 — 「받았어요」(배송 완료일) · 포스팅일 기록 · 포스팅 제출 게이트 (결정 512 · migration 248).
 *
 * 저장 위치(전부 `order_submissions`, 줄 ↔ 주문 연결은 입금관리·계좌 조회와 같은 하드 링크):
 *   campaign_participants(sheet_id, tab_name, seq) → order_submission_id → order_submissions(id, sheet_row = seq)
 *   · blog_fast_bonus_snapshot — 신청 때 박제 → 구매양식 확정 때 이관된 구간표(없음/[] = 추가금 없음)
 *   · blog_delivered_at        — 「받았어요」를 누른 서버 시각(한 번만 · 되돌림/수정 없음 · 본문 날짜는 받지 않는다)
 *   · blog_posted_at           — 포스팅(리뷰 제출)이 완료된 서버 시각(완료 트랜잭션 안에서 처음 한 번만)
 *
 * 게이트(포스팅 제출): **구간표가 있는 신청(스냅샷 비지 않음·못 읽음 포함)은 받았어요 전에 포스팅을 낼 수 없다**(서버 409 · 쓰기 0).
 *   구간표가 없는 신청·옛 줄·주문 연결이 없는 줄은 종전 그대로(받았어요 불요) — 보너스가 없는데 새 단계를 강요하지 않는다.
 */

const { logger } = require('../utils/logger');
const { readStoredTiers, kstYmd } = require('../utils/blogFastBonus');

const MSG = {
  deliveryRequired: '먼저 [받았어요]를 눌러 주세요. 상품을 받은 날을 남긴 뒤에 포스팅을 제출할 수 있어요.',
  deliveryRequiredStaff: '이 블로거가 아직 [받았어요]를 누르지 않았어요. 빠른 포스팅 추가금이 있는 작업이라 직원이 대신 제출하거나 대신 누를 수 없어요 — 블로거에게 [받았어요]를 눌러 달라고 안내해 주세요.',
  notPurchased: '구매양식 제출이 끝난 뒤에 눌러 주세요.',
  alreadyPosted: '이미 포스팅을 제출해서 받은 날을 바꿀 수 없어요.',
  noFastBonus: '이 공고는 빠른 포스팅 추가금이 없어서 [받았어요]를 누를 필요가 없어요.',
  ambiguous: '이 줄의 주문을 하나로 정하지 못했어요. 담당자에게 문의해 주세요.',
  checkFailed: '확인하지 못했어요. 잠시 후 다시 제출해 주세요(첨부는 다시 올리지 않아도 돼요).',
};

/** 이 작업표 줄의 주문 연결 + 추가금 재료. @returns {{found:boolean, ambiguous?:boolean, orderId?:string, snapshot?:{state:string,tiers:Array}, deliveredAt?:Date|null, postedAt?:Date|null}} */
async function loadRowOrder(db, { sheetId, tabName, rowIndex }) {
  const { rows } = await db.query(
    `/* blog_row_order */
     SELECT os.id AS "orderId", os.blog_fast_bonus_snapshot AS "snap",
            os.blog_delivered_at AS "deliveredAt", os.blog_posted_at AS "postedAt"
       FROM campaign_participants cp
       JOIN order_submissions os
         ON os.id = cp.order_submission_id AND os.deleted_at IS NULL AND os.sheet_row = cp.seq
      WHERE cp.sheet_id = $1 AND cp.tab_name = $2 AND cp.seq = $3
        AND cp.active = TRUE AND cp.deleted_at IS NULL`,
    [sheetId, tabName, Number(rowIndex)]);
  if (!rows.length) return { found: false };
  if (rows.length > 1) return { found: true, ambiguous: true };
  const r = rows[0];
  return { found: true, orderId: r.orderId, snapshot: readStoredTiers(r.snap), deliveredAt: r.deliveredAt || null, postedAt: r.postedAt || null };
}

/** 포스팅 제출 게이트 판정 — { block:false } | { block:true, status, code, error } . 조회 실패는 던진다(호출부가 막는 쪽으로 접는다). */
async function postingGate(db, target, { byStaff = false } = {}) {
  const o = await loadRowOrder(db, target);
  if (!o.found) return { block: false };                              // 주문 연결 없음 = 구간표를 알 길 없음 = 종전 그대로
  if (o.ambiguous) return { block: true, status: 409, code: 'blog_order_ambiguous', error: MSG.ambiguous };
  if (o.snapshot.state === 'none') return { block: false };           // 구간표 없음 = 종전 그대로
  if (!o.deliveredAt) return { block: true, status: 409, code: 'blog_delivery_required', error: byStaff ? MSG.deliveryRequiredStaff : MSG.deliveryRequired };
  return { block: false };
}

/**
 * 「받았어요」 — 서버 시각을 한 번만 새긴다.
 *  · 구매양식이 확정되지 않은 줄(주문 연결 없음)·구간표 없는 줄·이미 포스팅한 줄은 거절(409 · 쓰기 0)
 *  · 이미 눌렀으면 같은 시각을 돌려준다(already:true · 쓰기 0 — 되돌리기·고치기 불가)
 *  · 한 문장 UPDATE(`blog_delivered_at IS NULL AND blog_posted_at IS NULL`)라 두 번 눌러도·포스팅과 겹쳐도 첫 값/거절이 이긴다
 */
async function markDelivered(db, target) {
  const o = await loadRowOrder(db, target);
  if (!o.found) return { ok: false, status: 409, code: 'blog_not_purchased', error: MSG.notPurchased };
  if (o.ambiguous) return { ok: false, status: 409, code: 'blog_order_ambiguous', error: MSG.ambiguous };
  if (o.snapshot.state === 'none') return { ok: false, status: 409, code: 'blog_no_fast_bonus', error: MSG.noFastBonus };
  if (o.postedAt) return { ok: false, status: 409, code: 'blog_already_posted', error: MSG.alreadyPosted };
  if (o.deliveredAt) return { ok: true, already: true, deliveredAt: o.deliveredAt, orderId: o.orderId };
  const { rows } = await db.query(
    `UPDATE order_submissions SET blog_delivered_at = NOW()
      WHERE id = $1 AND deleted_at IS NULL AND blog_delivered_at IS NULL AND blog_posted_at IS NULL
      RETURNING blog_delivered_at AS "deliveredAt"`, [o.orderId]);
  if (rows.length) return { ok: true, already: false, deliveredAt: rows[0].deliveredAt, orderId: o.orderId };
  // 0행 = 그 사이 누가 먼저 눌렀거나(같은 값) 포스팅이 끝났다 — 다시 읽어 말한다
  const again = await loadRowOrder(db, target);
  if (again.found && !again.ambiguous && again.deliveredAt && !again.postedAt) return { ok: true, already: true, deliveredAt: again.deliveredAt, orderId: o.orderId };
  return { ok: false, status: 409, code: 'blog_already_posted', error: MSG.alreadyPosted };
}

/** 포스팅 완료 트랜잭션 안에서 포스팅 시각을 **처음 한 번만** 새긴다(재제출은 처음 값을 지킨다). 연결 주문이 없으면 0행(그 줄은 구간표를 알 길도 없다). */
async function stampPostedInTx(client, { sheetId, tabName, rowIndex }) {
  const r = await client.query(
    `/* blog_stamp_posted */
     UPDATE order_submissions os SET blog_posted_at = COALESCE(os.blog_posted_at, NOW())
       FROM campaign_participants cp
      WHERE cp.sheet_id = $1 AND cp.tab_name = $2 AND cp.seq = $3
        AND cp.active = TRUE AND cp.deleted_at IS NULL
        AND os.id = cp.order_submission_id AND os.deleted_at IS NULL AND os.sheet_row = cp.seq`,
    [sheetId, tabName, Number(rowIndex)]);
  return r.rowCount || 0;
}

/**
 * 리뷰어 화면(검색 응답)에 실을 안내 재료 — 블로그 줄만 · 구간표가 있는 줄만(없으면 키를 아예 싣지 않는다 = 종전 화면).
 * @param {Array<{sheetId:string, tabName:string, rowIndex:number|string}>} items
 * @returns {Promise<Map<string, {tiers:Array, deliveredAt:string|null, deliveredYmd:string|null, postedAt:string|null}>>}
 */
async function infoForRows(db, items) {
  const out = new Map();
  if (!items || !items.length) return out;
  try {
    const { rows } = await db.query(
      `/* blog_row_info */
       SELECT t.sheet_id AS "sheetId", t.tab_name AS "tabName", t.row_index AS "rowIndex",
              os.blog_fast_bonus_snapshot AS "snap", os.blog_delivered_at AS "deliveredAt", os.blog_posted_at AS "postedAt"
         FROM unnest($1::text[], $2::text[], $3::int[]) AS t(sheet_id, tab_name, row_index)
         JOIN campaign_participants cp
           ON cp.sheet_id = t.sheet_id AND cp.tab_name = t.tab_name AND cp.seq = t.row_index
          AND cp.active = TRUE AND cp.deleted_at IS NULL
         JOIN order_submissions os
           ON os.id = cp.order_submission_id AND os.deleted_at IS NULL AND os.sheet_row = cp.seq`,
      [items.map(i => i.sheetId), items.map(i => i.tabName), items.map(i => Number(i.rowIndex))]);
    const seen = new Set();
    for (const r of rows) {
      const k = [r.sheetId, r.tabName, r.rowIndex].join('\u0000');
      if (seen.has(k)) { out.delete(k); continue; }   // 한 줄에 주문이 둘 이상 = 모호 → 싣지 않는다
      seen.add(k);
      const s = readStoredTiers(r.snap);
      if (s.state !== 'ok') continue;
      out.set(k, {
        tiers: s.tiers,
        deliveredAt: r.deliveredAt ? new Date(r.deliveredAt).toISOString() : null,
        deliveredYmd: r.deliveredAt ? kstYmd(r.deliveredAt) : null,
        postedAt: r.postedAt ? new Date(r.postedAt).toISOString() : null,
      });
    }
  } catch (e) {
    logger.warn(`[blogDelivery] 안내 재료 조회 실패(화면은 종전대로): ${e.code || ''} ${e.message}`);
    return new Map();
  }
  return out;
}
/**
 * 입금 계산 재료 — 블로그 줄들의 (구간표 스냅샷 · 받았어요 시각 · 포스팅 시각). **저장된 값만**(NOW() 없음).
 * @returns {Promise<Map<string,{snap:any, deliveredAt:Date|null, postedAt:Date|null, ambiguous:boolean}>|null>}
 *   null = 조회 실패 → 호출부(payment.service)가 블로그 줄을 **보류**한다(0 으로 접어 먼저 내보내지 않는다).
 *   Map 에 키가 없는 줄 = 주문 연결이 없다(직접 추가한 블로거 등) = 구간표를 알 길이 없다 = 추가금 없음.
 */
async function payoutInputsForRows(db, rows) {
  const out = new Map();
  if (!rows || !rows.length) return out;
  try {
    const { rows: found } = await db.query(
      `/* blog_payout_inputs */
       SELECT t.sheet_id AS "sheetId", t.tab_name AS "tabName", t.row_index AS "rowIndex",
              os.blog_fast_bonus_snapshot AS "snap", os.blog_delivered_at AS "deliveredAt", os.blog_posted_at AS "postedAt"
         FROM unnest($1::text[], $2::text[], $3::int[]) AS t(sheet_id, tab_name, row_index)
         JOIN campaign_participants cp
           ON cp.sheet_id = t.sheet_id AND cp.tab_name = t.tab_name AND cp.seq = t.row_index
          AND cp.active = TRUE AND cp.deleted_at IS NULL
         JOIN order_submissions os
           ON os.id = cp.order_submission_id AND os.deleted_at IS NULL AND os.sheet_row = cp.seq`,
      [rows.map(r => r.sheetId), rows.map(r => r.tabName), rows.map(r => Number(r.rowIndex))]);
    for (const f of found) {
      const k = rowKey(f.sheetId, f.tabName, f.rowIndex);
      if (out.has(k)) { out.set(k, { snap: null, deliveredAt: null, postedAt: null, ambiguous: true }); continue; }   // 한 줄에 주문이 둘 이상 = 모호
      out.set(k, { snap: f.snap, deliveredAt: f.deliveredAt || null, postedAt: f.postedAt || null, ambiguous: false });
    }
    return out;
  } catch (e) {
    logger.warn(`[blogDelivery] 입금 재료 조회 실패(블로그 줄 보류): ${e.code || ''} ${e.message}`);
    return null;
  }
}

const rowKey = (sheetId, tabName, rowIndex) => [sheetId, tabName, Number(rowIndex)].join('\u0000');

module.exports = { MSG, loadRowOrder, postingGate, markDelivered, stampPostedInTx, infoForRows, payoutInputsForRows, rowKey };
