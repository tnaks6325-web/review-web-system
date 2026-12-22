'use strict';

/**
 * 블로그체험단 — 구매 날짜 기준 「빠른 포스팅 추가금」 재료 · 포스팅일 기록 (결정 512 → 결정 521 로 「받았어요」 단계 제거 · migration 248/249).
 *
 * 저장 위치(전부 `order_submissions`, 줄 ↔ 주문 연결은 입금관리·계좌 조회와 같은 하드 링크):
 *   campaign_participants(sheet_id, tab_name, seq) → order_submission_id → order_submissions(id, sheet_row = seq)
 *   · blog_fast_bonus_snapshot — 신청 때 박제 → 구매양식 확정 때 이관된 구간표(없음/[] = 추가금 없음)
 *   · blog_posted_at           — 포스팅 시각. 블로거 본인 제출 = 완료 트랜잭션의 서버 시각(처음 한 번만) · 직원 대행 제출 = 블로그 게시물의 실제 등록 일시(직원이 읽기/입력)
 *   · blog_posted_by_staff      — 직원이 대신 낸 포스팅이라는 기록(TRUE 만 씀 · 판정에는 쓰지 않는다 — 결정 521)
 *   · blog_delivered_at         — (옛) 「받았어요」 서버 시각. 결정 521 로 판정에서 빠졌다 — 칸·데이터는 보존하고 구버전 화면 호출만 받아 준다.
 *   · 구매 날짜 = campaign_applications.purchase_date(승인 때 정한 날 · 구매양식 제출 뒤 바뀌지 않음) → 없으면 order_submissions.submitted_at 의 KST 날짜(utils/blogFastBonus.purchaseYmdOf 단일 출처)
 *
 * 게이트 없음: 구간표가 있어도 블로거는 언제든 포스팅을 낸다(「받았어요」 먼저 409 는 없어졌다). 포스팅일 ≥ 구매 날짜는 입금 판정이 확인한다(앞서면 보류).
 */

const { logger } = require('../utils/logger');
const { readStoredTiers, kstYmd, purchaseYmdOf } = require('../utils/blogFastBonus');

/** 구매 날짜 재료 — 신청서의 배정일(주문 ↔ 신청 연결은 두 방향 모두 본다) · 가장 최근 신청 하나. 승인 취소 뒤 재신청이 있어도 이 주문과 묶인 신청만. */
const PURCHASE_LATERAL = `LEFT JOIN LATERAL (
           SELECT to_char(c.purchase_date, 'YYYY-MM-DD') AS ymd FROM campaign_applications c
            WHERE (c.id = os.campaign_application_id OR c.order_submission_id = os.id) AND c.purchase_date IS NOT NULL
            ORDER BY c.id DESC LIMIT 1) pa ON TRUE`;

const MSG = {
  notPurchased: '구매양식 제출이 끝난 뒤에 눌러 주세요.',
  ambiguous: '이 줄의 주문을 하나로 정하지 못했어요. 담당자에게 문의해 주세요.',
  checkFailed: '확인하지 못했어요. 잠시 후 다시 제출해 주세요(첨부는 다시 올리지 않아도 돼요).',
};

/** 이 작업표 줄의 주문 연결 + 추가금 재료. @returns {{found:boolean, ambiguous?:boolean, orderId?:string, snapshot?:{state:string,tiers:Array}, purchase?:{ymd:string|null,source:string|null}, deliveredAt?:Date|null, postedAt?:Date|null}} */
async function loadRowOrder(db, { sheetId, tabName, rowIndex }) {
  const { rows } = await db.query(
    `/* blog_row_order */
     SELECT os.id AS "orderId", os.blog_fast_bonus_snapshot AS "snap",
            os.blog_delivered_at AS "deliveredAt", os.blog_posted_at AS "postedAt", os.blog_posted_by_staff AS "postedByStaff",
            pa.ymd AS "assignedYmd", os.submitted_at AS "submittedAt"
       FROM campaign_participants cp
       JOIN order_submissions os
         ON os.id = cp.order_submission_id AND os.deleted_at IS NULL AND os.sheet_row = cp.seq
       ${PURCHASE_LATERAL}
      WHERE cp.sheet_id = $1 AND cp.tab_name = $2 AND cp.seq = $3
        AND cp.active = TRUE AND cp.deleted_at IS NULL`,
    [sheetId, tabName, Number(rowIndex)]);
  if (!rows.length) return { found: false };
  if (rows.length > 1) return { found: true, ambiguous: true };
  const r = rows[0];
  return { found: true, orderId: r.orderId, snapshot: readStoredTiers(r.snap), purchase: purchaseYmdOf({ assignedYmd: r.assignedYmd, submittedAt: r.submittedAt }),
    deliveredAt: r.deliveredAt || null, postedAt: r.postedAt || null, postedByStaff: r.postedByStaff === true };
}

/**
 * (옛) 「받았어요」 — 결정 521 로 판정에서 빠졌다. **구버전 화면이 아직 이 길을 부를 수 있어** 무해하게 받아 준다:
 *  · 주문이 있고 아직 포스팅·기록이 없으면 서버 시각을 한 번 새긴다(데이터 보존 · 판정에는 안 쓴다)
 *  · 그 밖(주문 없음·구간표 없음·이미 포스팅)은 새기지 않고 그냥 성공으로 답한다 — 구버전 화면이 막다른 길에 서지 않게(응답 날짜 = 서버 오늘 · 저장 안 함)
 */
async function markDelivered(db, target) {
  const o = await loadRowOrder(db, target);
  if (o.found && !o.ambiguous && !o.postedAt) {
    if (o.deliveredAt) return { ok: true, already: true, deliveredAt: o.deliveredAt, orderId: o.orderId };
    const { rows } = await db.query(
      `UPDATE order_submissions SET blog_delivered_at = NOW()
        WHERE id = $1 AND deleted_at IS NULL AND blog_delivered_at IS NULL AND blog_posted_at IS NULL
        RETURNING blog_delivered_at AS "deliveredAt"`, [o.orderId]);
    if (rows.length) return { ok: true, already: false, deliveredAt: rows[0].deliveredAt, orderId: o.orderId };
  }
  return { ok: true, already: true, ignored: true, deliveredAt: new Date(), orderId: o.orderId || null };
}

/**
 * 포스팅 완료 트랜잭션 안에서 포스팅 시각을 **처음 한 번만** 새긴다(재제출은 처음 값을 지킨다). 연결 주문이 없으면 0행(그 줄은 구간표를 알 길도 없다).
 *  · 블로거 본인 제출 = 서버 시각(NOW())
 *  · ★ 결정 521 — 직원 대행 제출은 **블로그 게시물의 실제 등록 일시**(`postedAt` · 직원 화면이 읽거나 직접 입력한 값 · 호출부가 형식·미래·구매 날짜 앞을 쓰기 전에 거른다).
 *    일시를 안 낸 대행(구간표 없는 줄)은 NOW().
 * byStaff 이고 이 문장이 처음 포스팅을 새기는 순간이면 `blog_posted_by_staff = TRUE` 를 함께 새긴다(기록용 · 입금 판정은 읽지 않는다).
 */
async function stampPostedInTx(client, { sheetId, tabName, rowIndex }, { byStaff = false, postedAt = null } = {}) {
  const at = postedAt instanceof Date && Number.isFinite(postedAt.getTime()) ? postedAt.toISOString() : null;
  const r = await client.query(
    `/* blog_stamp_posted */
     UPDATE order_submissions os SET
            blog_posted_by_staff = CASE WHEN os.blog_posted_at IS NULL AND $4::boolean THEN TRUE ELSE os.blog_posted_by_staff END,
            blog_posted_at = COALESCE(os.blog_posted_at, $5::timestamptz, NOW())
       FROM campaign_participants cp
      WHERE cp.sheet_id = $1 AND cp.tab_name = $2 AND cp.seq = $3
        AND cp.active = TRUE AND cp.deleted_at IS NULL
        AND os.id = cp.order_submission_id AND os.deleted_at IS NULL AND os.sheet_row = cp.seq`,
    [sheetId, tabName, Number(rowIndex), byStaff === true, at]);
  return r.rowCount || 0;
}

/**
 * ★ 결정 521 — 직원이 대신 낸 포스팅의 **실제 등록 일시**를 쓰기 전에 거른다(수동 제출 트랜잭션 · 직원 토큰 제출 공용 단일 출처).
 *  · 구간표가 있는(또는 못 읽는) 줄 → 일시 필수(`blog_posted_at_required`) · 그 밖의 줄 → 선택(안 내면 null = 제출 시각)
 *  · 읽을 수 없는 모양 `blog_posted_at_invalid` · 지금보다 미래(5분 여유) `blog_posted_at_future` · 구매 날짜 0시(KST)보다 앞 `blog_posted_at_before_purchase`
 *  · 거절은 전부 쓰기 0 · 한국어 문장을 함께 돌려준다(화면이 그대로 보인다). 직접 입력 길은 항상 열려 있다.
 * @returns {Promise<{ok:true, postedAt:Date|null}|{ok:false, error:string, message:string}>}  조회 실패는 던진다(호출부가 막는 쪽으로 접는다).
 */
async function resolveStaffPostedAt(db, target, rawPostedAt, now = new Date()) {
  const nb = require('../utils/naverBlogPost');
  const ctx = await staffPostingContext(db, target);
  const raw = typeof rawPostedAt === 'string' ? rawPostedAt.trim() : '';
  if (!raw) {
    if (ctx.blogPostedRequired) return { ok: false, error: 'blog_posted_at_required', message: STAFF_MSG.required };
    return { ok: true, postedAt: null };
  }
  const d = nb.parseKstDateTime(raw);
  if (!d) return { ok: false, error: 'blog_posted_at_invalid', message: STAFF_MSG.invalid };
  if (d.getTime() > now.getTime() + 5 * 60000) return { ok: false, error: 'blog_posted_at_future', message: STAFF_MSG.future };
  if (ctx.blogPurchaseYmd) {
    const startMs = Date.parse(ctx.blogPurchaseYmd + 'T00:00:00+09:00');
    if (Number.isFinite(startMs) && d.getTime() < startMs) {
      const ko = require('../utils/blogPurchaseDate').formatPurchaseDateKo(ctx.blogPurchaseYmd);
      return { ok: false, error: 'blog_posted_at_before_purchase', message: STAFF_MSG.beforePurchase(ko) };
    }
  }
  return { ok: true, postedAt: d };
}
const STAFF_MSG = {
  required: '이 블로그체험단은 빠른 포스팅 추가금이 있어서 블로그 게시물의 등록 일시가 필요해요. 「일시 읽기」를 누르거나 블로그에서 본 등록 일시를 직접 입력해 주세요.',
  invalid: '등록 일시를 읽지 못했어요. 날짜와 시간을 다시 입력해 주세요.',
  future: '등록 일시가 지금보다 뒤예요. 날짜와 시간을 다시 확인해 주세요.',
  beforePurchase: (ko) => `등록 일시가 구매 날짜(${ko})보다 앞서요. 블로거가 구매 전에 올린 글이면 사용자에게 확인한 뒤 처리해 주세요.`,
};

/**
 * 직원 화면(작업보드 [📎 리뷰 대신 제출])용 — 이 블로그 줄이 **포스팅 일시가 필수인지**와 날 세기 재료.
 *  · 구간표가 있는(또는 못 읽는) 줄 → `{ blogPostedRequired:true, blogTiers:[…], blogPurchaseYmd, blogPurchaseSource }` (일시 없이 제출하면 추가금을 정할 수 없다)
 *  · 구간표가 없는 줄·주문 연결이 없는 줄 → `{ blogPostedRequired:false }` (일시는 선택 · 안 내면 제출 시각)
 * 읽기 전용 · 조회 실패는 던진다(호출부가 `{}` 로 접는다 — 안내가 빠질 뿐 서버 쓰기 전 검사는 그대로).
 */
async function staffPostingContext(db, target) {
  const o = await loadRowOrder(db, target);
  if (!o.found || o.ambiguous) return { blogPostedRequired: false };
  if (o.snapshot.state === 'none') return { blogPostedRequired: false };
  return {
    blogPostedRequired: true,
    blogTiers: o.snapshot.tiers,
    blogPurchaseYmd: o.purchase.ymd,
    blogPurchaseSource: o.purchase.source,
  };
}

/**
 * 리뷰어 화면(검색 응답)에 실을 안내 재료 — 블로그 줄만 · 구간표가 있는 줄만(없으면 키를 아예 싣지 않는다 = 종전 화면).
 * ★ 결정 521 — 날짜 기준 = 구매 날짜(`purchaseYmd`). (옛) 받았어요 값(deliveredAt·deliveredYmd)은 구버전 화면 호환용으로만 싣는다 — 판정·새 화면은 읽지 않는다.
 * @param {Array<{sheetId:string, tabName:string, rowIndex:number|string}>} items
 * @returns {Promise<Map<string, {tiers:Array, purchaseYmd:string|null, deliveredAt:string|null, deliveredYmd:string|null, postedAt:string|null}>>}
 */
async function infoForRows(db, items) {
  const out = new Map();
  if (!items || !items.length) return out;
  try {
    const { rows } = await db.query(
      `/* blog_row_info */
       SELECT t.sheet_id AS "sheetId", t.tab_name AS "tabName", t.row_index AS "rowIndex",
              os.blog_fast_bonus_snapshot AS "snap", os.blog_delivered_at AS "deliveredAt", os.blog_posted_at AS "postedAt",
              pa.ymd AS "assignedYmd", os.submitted_at AS "submittedAt"
         FROM unnest($1::text[], $2::text[], $3::int[]) AS t(sheet_id, tab_name, row_index)
         JOIN campaign_participants cp
           ON cp.sheet_id = t.sheet_id AND cp.tab_name = t.tab_name AND cp.seq = t.row_index
          AND cp.active = TRUE AND cp.deleted_at IS NULL
         JOIN order_submissions os
           ON os.id = cp.order_submission_id AND os.deleted_at IS NULL AND os.sheet_row = cp.seq
         ${PURCHASE_LATERAL}`,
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
        purchaseYmd: purchaseYmdOf({ assignedYmd: r.assignedYmd, submittedAt: r.submittedAt }).ymd,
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
 * 입금 계산 재료 — 블로그 줄들의 (구간표 스냅샷 · 구매 날짜 · 포스팅 시각). **저장된 값만**(NOW() 없음).
 * 구매 날짜 = utils/blogFastBonus.purchaseYmdOf(승인 때 정한 날 → 없으면 구매양식 제출일 KST) — 단일 출처.
 * @returns {Promise<Map<string,{snap:any, purchaseYmd:string|null, purchaseSource:string|null, postedAt:Date|null, ambiguous:boolean}>|null>}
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
              os.blog_fast_bonus_snapshot AS "snap", os.blog_posted_at AS "postedAt",
              pa.ymd AS "assignedYmd", os.submitted_at AS "submittedAt"
         FROM unnest($1::text[], $2::text[], $3::int[]) AS t(sheet_id, tab_name, row_index)
         JOIN campaign_participants cp
           ON cp.sheet_id = t.sheet_id AND cp.tab_name = t.tab_name AND cp.seq = t.row_index
          AND cp.active = TRUE AND cp.deleted_at IS NULL
         JOIN order_submissions os
           ON os.id = cp.order_submission_id AND os.deleted_at IS NULL AND os.sheet_row = cp.seq
         ${PURCHASE_LATERAL}`,
      [rows.map(r => r.sheetId), rows.map(r => r.tabName), rows.map(r => Number(r.rowIndex))]);
    for (const f of found) {
      const k = rowKey(f.sheetId, f.tabName, f.rowIndex);
      if (out.has(k)) { out.set(k, { snap: null, purchaseYmd: null, purchaseSource: null, postedAt: null, ambiguous: true }); continue; }   // 한 줄에 주문이 둘 이상 = 모호
      const p = purchaseYmdOf({ assignedYmd: f.assignedYmd, submittedAt: f.submittedAt });
      out.set(k, { snap: f.snap, purchaseYmd: p.ymd, purchaseSource: p.source, postedAt: f.postedAt || null, ambiguous: false });
    }
    return out;
  } catch (e) {
    logger.warn(`[blogDelivery] 입금 재료 조회 실패(블로그 줄 보류): ${e.code || ''} ${e.message}`);
    return null;
  }
}

const rowKey = (sheetId, tabName, rowIndex) => [sheetId, tabName, Number(rowIndex)].join('\u0000');

module.exports = { MSG, loadRowOrder, markDelivered, stampPostedInTx, staffPostingContext, resolveStaffPostedAt, STAFF_MSG, tierFlagKeysForRows, tierFlagOrderIds, infoForRows, payoutInputsForRows, paidAmountsForRows, paidView, rowKey };
