'use strict';

/**
 * 블로그체험단 2단계 — 「받았어요」(배송 완료일) · 포스팅일 기록 · 포스팅 제출 게이트 (결정 512 · migration 248).
 *
 * 저장 위치(전부 `order_submissions`, 줄 ↔ 주문 연결은 입금관리·계좌 조회와 같은 하드 링크):
 *   campaign_participants(sheet_id, tab_name, seq) → order_submission_id → order_submissions(id, sheet_row = seq)
 *   · blog_fast_bonus_snapshot — 신청 때 박제 → 구매양식 확정 때 이관된 구간표(없음/[] = 추가금 없음)
 *   · blog_delivered_at        — 「받았어요」를 누른 서버 시각(한 번만 · 되돌림/수정 없음 · 본문 날짜는 받지 않는다)
 *   · blog_posted_at           — 포스팅(리뷰 제출)이 완료된 서버 시각(완료 트랜잭션 안에서 처음 한 번만)
 *   · blog_posted_by_staff      — 직원이 대신 포스팅을 냈고 그 순간 받았어요 기록이 없었다는 박제(TRUE 만 씀 · 포스팅 시각과 같은 문장에서)
 *
 * 게이트(포스팅 제출): **구간표가 있는 신청(스냅샷 비지 않음·못 읽음 포함)은 블로거 본인이 받았어요 전에 포스팅을 낼 수 없다**(서버 409 · 쓰기 0).
 *   구간표가 없는 신청·옛 줄·주문 연결이 없는 줄은 종전 그대로(받았어요 불요) — 보너스가 없는데 새 단계를 강요하지 않는다.
 *   ★ 직원이 블로거 대신 포스팅을 내면(작업보드 [📎 리뷰 대신 제출] · 직원 토큰 제출) 받았어요 단계를 **건너뛴다**(사용자 확정 2026-12-21) —
 *     `blog_posted_by_staff` 를 박제하고 그 줄은 추가금 0원 · 입금은 막지 않는다(판정 = payment.service.blogPayoutOf 한 곳).
 */

const { logger } = require('../utils/logger');
const { readStoredTiers, kstYmd } = require('../utils/blogFastBonus');

const MSG = {
  deliveryRequired: '먼저 [받았어요]를 눌러 주세요. 상품을 받은 날을 남긴 뒤에 포스팅을 제출할 수 있어요.',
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
            os.blog_delivered_at AS "deliveredAt", os.blog_posted_at AS "postedAt", os.blog_posted_by_staff AS "postedByStaff"
       FROM campaign_participants cp
       JOIN order_submissions os
         ON os.id = cp.order_submission_id AND os.deleted_at IS NULL AND os.sheet_row = cp.seq
      WHERE cp.sheet_id = $1 AND cp.tab_name = $2 AND cp.seq = $3
        AND cp.active = TRUE AND cp.deleted_at IS NULL`,
    [sheetId, tabName, Number(rowIndex)]);
  if (!rows.length) return { found: false };
  if (rows.length > 1) return { found: true, ambiguous: true };
  const r = rows[0];
  return { found: true, orderId: r.orderId, snapshot: readStoredTiers(r.snap), deliveredAt: r.deliveredAt || null, postedAt: r.postedAt || null, postedByStaff: r.postedByStaff === true };
}

/** 포스팅 제출 게이트 판정 — { block:false } | { block:true, status, code, error } . 조회 실패는 던진다(호출부가 막는 쪽으로 접는다). */
async function postingGate(db, target, { byStaff = false } = {}) {
  const o = await loadRowOrder(db, target);
  if (!o.found) return { block: false };                              // 주문 연결 없음 = 구간표를 알 길 없음 = 종전 그대로
  if (o.ambiguous) return { block: true, status: 409, code: 'blog_order_ambiguous', error: MSG.ambiguous };
  if (o.snapshot.state === 'none') return { block: false };           // 구간표 없음 = 종전 그대로
  if (o.deliveredAt) return { block: false };
  /* ★★ 사용자 확정(2026-12-21): 직원이 블로거 대신 포스팅을 내는 길은 받았어요 단계를 **건너뛴다**(409 로 막지 않는다).
       그 줄은 stampPostedInTx 가 「대행 + 받았어요 없음」을 박제하고, 입금 판정(blogPayoutOf)이 추가금 0원 · 보류 없음으로 본다.
       블로거 본인 제출은 종전 그대로 받았어요가 필수다 — 다만 이미 대행으로 포스팅이 들어간 줄의 보완 제출은 막지 않는다(받았어요는 이미 못 누른다). */
  if (byStaff || o.postedByStaff === true) return { block: false };
  return { block: true, status: 409, code: 'blog_delivery_required', error: MSG.deliveryRequired };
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

/**
 * 포스팅 완료 트랜잭션 안에서 포스팅 시각을 **처음 한 번만** 새긴다(재제출은 처음 값을 지킨다). 연결 주문이 없으면 0행(그 줄은 구간표를 알 길도 없다).
 * byStaff(직원이 블로거 대신 냈다)이고 **이 문장이 처음 포스팅을 새기는 순간 받았어요 기록이 없으면** 그 사실을 `blog_posted_by_staff = TRUE` 로 함께 박제한다
 * (같은 문장 · 같은 트랜잭션 — 입금 판정은 NOW() 도 화면 값도 아닌 이 저장값만 읽는다). 받았어요를 이미 눌렀거나 포스팅이 이미 있으면 표지를 세우지 않는다(종전 계산).
 */
async function stampPostedInTx(client, { sheetId, tabName, rowIndex }, { byStaff = false } = {}) {
  const r = await client.query(
    `/* blog_stamp_posted */
     UPDATE order_submissions os SET
            blog_posted_by_staff = CASE WHEN os.blog_posted_at IS NULL AND os.blog_delivered_at IS NULL AND $4::boolean THEN TRUE ELSE os.blog_posted_by_staff END,
            blog_posted_at = COALESCE(os.blog_posted_at, NOW())
       FROM campaign_participants cp
      WHERE cp.sheet_id = $1 AND cp.tab_name = $2 AND cp.seq = $3
        AND cp.active = TRUE AND cp.deleted_at IS NULL
        AND os.id = cp.order_submission_id AND os.deleted_at IS NULL AND os.sheet_row = cp.seq`,
    [sheetId, tabName, Number(rowIndex), byStaff === true]);
  return r.rowCount || 0;
}

/**
 * 직원 화면(작업보드 [📎 리뷰 대신 제출] 사전 확인)용 한 줄 — 이 줄을 지금 대신 제출하면 **빠른 포스팅 추가금 없이** 나간다는 사실.
 * 구간표가 있고(읽을 수 있고) · 블로거가 받았어요를 안 눌렀고 · 아직 포스팅 전일 때만 `{ blogNoBonus: true }`, 그 밖은 `{}`(응답 모양 불변).
 * 읽기 전용 · 조회 실패는 던진다(호출부가 `{}` 로 접는다 — 안내가 빠질 뿐 서버 판정(stamp)은 영향 없음).
 */
async function staffPostingNote(db, target) {
  const o = await loadRowOrder(db, target);
  if (!o.found || o.ambiguous) return {};
  if (o.snapshot.state !== 'ok') return {};
  if (o.deliveredAt || o.postedAt) return {};
  return { blogNoBonus: true };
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
 * 리뷰어 화면 「+α」 표시 재료 — 이 줄(작업표 줄)의 주문에 **읽을 수 있는 구간표가 박제돼 있는가**만 본다(불리언 · 금액·구간표를 돌려주지 않는다).
 * @param {Array<{sheetId:string, tabName:string, rowIndex:number|string}>} rows
 * @returns {Promise<Set<string>>} 키 = `시트||탭||줄` (「받을 예정 금액」 항목 키와 같다). 조회 실패·없음 = 빈 집합(= 옛 서버와 같은 모양 · +α 안 그림).
 */
async function tierFlagKeysForRows(db, rows) {
  const out = new Set();
  if (!rows || !rows.length) return out;
  try {
    const { rows: found } = await db.query(
      `/* blog_tier_flags */
       SELECT t.sheet_id AS "sheetId", t.tab_name AS "tabName", t.row_index AS "rowIndex", os.blog_fast_bonus_snapshot AS "snap"
         FROM unnest($1::text[], $2::text[], $3::int[]) AS t(sheet_id, tab_name, row_index)
         JOIN campaign_participants cp
           ON cp.sheet_id = t.sheet_id AND cp.tab_name = t.tab_name AND cp.seq = t.row_index
          AND cp.active = TRUE AND cp.deleted_at IS NULL
         JOIN order_submissions os
           ON os.id = cp.order_submission_id AND os.deleted_at IS NULL AND os.sheet_row = cp.seq
        WHERE os.blog_fast_bonus_snapshot IS NOT NULL`,
      [rows.map(r => r.sheetId), rows.map(r => r.tabName), rows.map(r => Number(r.rowIndex))]);
    for (const f of found) if (readStoredTiers(f.snap).state === 'ok') out.add([f.sheetId, f.tabName, f.rowIndex].join('||'));
  } catch (e) {
    logger.warn(`[blogDelivery] +α 표시 재료 조회 실패(표시만 빠짐): ${e.code || ''} ${e.message}`);
    return new Set();
  }
  return out;
}
/** 위와 같은 표시 재료를 **주문 id** 로 — 작업표 줄에 안 붙은 주문 원장 줄(order||id)용. 실패·없음 = 빈 집합. */
async function tierFlagOrderIds(db, ids) {
  const out = new Set();
  const list = (ids || []).filter(Boolean);
  if (!list.length) return out;
  try {
    const { rows } = await db.query(
      `/* blog_tier_flags_by_order */
       SELECT id, blog_fast_bonus_snapshot AS "snap" FROM order_submissions
        WHERE id = ANY($1::uuid[]) AND blog_fast_bonus_snapshot IS NOT NULL`, [list]);
    for (const r of rows) if (readStoredTiers(r.snap).state === 'ok') out.add(r.id);
  } catch (e) {
    logger.warn(`[blogDelivery] +α 표시 재료(주문) 조회 실패(표시만 빠짐): ${e.code || ''} ${e.message}`);
    return new Set();
  }
  return out;
}
/**
 * ★ 결정 517(블로그 3단계 H-1) — 입금이 끝난 줄의 **실제 입금 기록**(입금 회차 항목 `payment_batch_items` 중 status='paid' · 줄당 최대 1개 — 부분유니크).
 * 블로거 「리뷰내역 › 제출완료」 카드·누적 금액이 이 값을 그린다(추가금이 섞인 실제 입금액 = 은행 파일 줄과 같은 값). 화면에서 다시 계산하지 않는다.
 * 호출부가 **입금 완료 + 구간표가 있는 블로그 줄**만 넘긴다(일반 리뷰 줄은 조회 0 · 숫자 불변).
 * @returns {Promise<Map<string,{productPrice:number, reviewFee:number, amount:number}>>} 키 = `시트||탭||줄`. 조회 실패·없음 = 빈 맵(= 옛 숫자 그대로).
 */
async function paidAmountsForRows(db, rows) {
  const out = new Map();
  if (!rows || !rows.length) return out;
  try {
    const { rows: found } = await db.query(
      `/* blog_paid_amounts */
       SELECT t.sheet_id AS "sheetId", t.tab_name AS "tabName", t.row_index AS "rowIndex",
              i.product_price AS "productPrice", i.review_fee AS "reviewFee", i.amount AS "amount"
         FROM unnest($1::text[], $2::text[], $3::int[]) AS t(sheet_id, tab_name, row_index)
         JOIN payment_batch_items i
           ON i.sheet_id = t.sheet_id AND i.tab_name = t.tab_name AND i.row_index = t.row_index AND i.status = 'paid'`,
      [rows.map(r => r.sheetId), rows.map(r => r.tabName), rows.map(r => Number(r.rowIndex))]);
    for (const f of found) {
      const v = paidView(f, 0);
      if (v) out.set([f.sheetId, f.tabName, f.rowIndex].join('||'), { productPrice: v.productPrice, reviewFee: v.reviewFee, amount: v.amount });
    }
  } catch (e) {
    logger.warn(`[blogDelivery] 입금 기록 조회 실패(화면은 옛 숫자): ${e.code || ''} ${e.message}`);
    return new Map();
  }
  return out;
}
/**
 * 입금 기록 → 화면에 실을 모양. 추가금(`bonus`) = 기록의 리뷰비 − 그 줄의 기본 원고료(양수일 때만 키) — 서버에서 한 번 계산해 화면은 그리기만 한다.
 * 숫자가 아닌 기록은 null(= 옛 숫자 그대로).
 */
function paidView(rec, baseReviewFee) {
  if (!rec) return null;
  const pp = Number(rec.productPrice), rf = Number(rec.reviewFee), am = Number(rec.amount);
  if (![pp, rf, am].every(Number.isFinite)) return null;
  const bonus = rf - (Number(baseReviewFee) || 0);
  return { productPrice: pp, reviewFee: rf, amount: am, ...(bonus > 0 ? { bonus } : {}) };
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
              os.blog_fast_bonus_snapshot AS "snap", os.blog_delivered_at AS "deliveredAt", os.blog_posted_at AS "postedAt",
              os.blog_posted_by_staff AS "postedByStaff"
         FROM unnest($1::text[], $2::text[], $3::int[]) AS t(sheet_id, tab_name, row_index)
         JOIN campaign_participants cp
           ON cp.sheet_id = t.sheet_id AND cp.tab_name = t.tab_name AND cp.seq = t.row_index
          AND cp.active = TRUE AND cp.deleted_at IS NULL
         JOIN order_submissions os
           ON os.id = cp.order_submission_id AND os.deleted_at IS NULL AND os.sheet_row = cp.seq`,
      [rows.map(r => r.sheetId), rows.map(r => r.tabName), rows.map(r => Number(r.rowIndex))]);
    for (const f of found) {
      const k = rowKey(f.sheetId, f.tabName, f.rowIndex);
      if (out.has(k)) { out.set(k, { snap: null, deliveredAt: null, postedAt: null, postedByStaff: false, ambiguous: true }); continue; }   // 한 줄에 주문이 둘 이상 = 모호
      out.set(k, { snap: f.snap, deliveredAt: f.deliveredAt || null, postedAt: f.postedAt || null, postedByStaff: f.postedByStaff === true, ambiguous: false });
    }
    return out;
  } catch (e) {
    logger.warn(`[blogDelivery] 입금 재료 조회 실패(블로그 줄 보류): ${e.code || ''} ${e.message}`);
    return null;
  }
}

const rowKey = (sheetId, tabName, rowIndex) => [sheetId, tabName, Number(rowIndex)].join('\u0000');

module.exports = { MSG, loadRowOrder, postingGate, markDelivered, stampPostedInTx, staffPostingNote, tierFlagKeysForRows, tierFlagOrderIds, infoForRows, payoutInputsForRows, paidAmountsForRows, paidView, rowKey };
