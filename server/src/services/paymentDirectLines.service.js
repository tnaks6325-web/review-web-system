/**
 * paymentDirectLines.service.js — 케이뱅크 대량이체 「직접 추가 줄」 (결정 453)
 *
 * 직원이 내려받은 엑셀에 손으로 넣던 줄(리뷰웹 밖 작업 · 결제금액 차액 · 반품·보상)을 회차에 정식으로 담는다.
 *
 * ★★ 이 파일이 지키는 것 (완화 금지)
 *   1. 줄 잠금과 완전히 분리 — 직접 추가 줄은 row_index = NULL 로 들어가 uq_payment_items_active 에 걸리지도 풀지도 않는다.
 *      보통 줄을 「입금됨」/「미입금」으로 보이게 하지 않고, 작업보드 입금칸·입금 원장도 쓰지 않는다(결과 반영은 paymentResult 가 가른다).
 *   2. 연결 종류(price_diff · return_comp)는 계좌를 **고를 수 없다** — 연결한 줄의 마지막 「입금 완료」 계좌(케이뱅크 회차의 paid 항목)로만 간다.
 *      계좌 칸이 요청에 실려 오면 조용히 무시하지 않고 거부한다(같은 사람에게만 돈이 간다는 약속).
 *   3. 같은 (연결 항목, 종류, 금액)이 이미 살아 있는 직접 추가 줄에 있으면 allowDuplicate 확인 없이는 담지 않는다(이중 지급 방지).
 *      검사와 삽입은 같은 트랜잭션 · 같은 advisory 잠금 아래 — 두 직원이 동시에 담아도 한 번만 통과한다.
 *   4. 케이뱅크 회차에만 담는다(하나은행은 건드리지 않는다).
 *   5. 하나라도 틀리면 **회차 전체를 만들지 않는다**(보통 줄은 건너뛰어도 직접 추가 줄은 직원이 의도해서 넣은 것 — 조용히 빠지면 손으로 넣게 된다).
 */
'use strict';

const pool = require('../db/pool');
const { resolveBank, normalizeAccount, normalizeMemo } = require('../utils/bankCodes');

const DIRECT_KINDS = Object.freeze({
  external_work: '리뷰웹 밖 작업',
  price_diff: '결제금액 차액',
  return_comp: '반품·보상',
});
const LINKED_KINDS = new Set(['price_diff', 'return_comp']);
const MAX_LINE_AMOUNT = 1000000;   // 한 줄 상한 — 자릿수 실수 방지(실측 제품비 최대 20만원대). 더 보낼 일이면 줄을 나눈다.
const MAX_LINES = 50;              // 한 번에 담는 직접 추가 줄 수 상한

class DirectLineError extends Error {
  constructor(code, message, extra = {}) { super(message); this.code = code; Object.assign(this, extra); }
}

const _str = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const _intOrNull = (v) => {
  if (v === '' || v == null) return null;
  const n = Number(v);
  return Number.isInteger(n) ? n : NaN;
};

/**
 * 요청 한 줄 → 검증된 모양(순수 함수 · 시험 대상). 모양이 틀리면 DirectLineError(index 포함).
 * 은행 이름 판정은 resolveBank 단일 출처(정확 일치 · 모르면 거부).
 */
function parseDirectLine(raw, index = 0) {
  const fail = (code, message) => new DirectLineError(code, message, { index });
  const r = raw && typeof raw === 'object' ? raw : {};
  const kind = String(r.kind || '').trim();
  if (!DIRECT_KINDS[kind]) throw fail('direct_bad_kind', '직접 추가 줄의 종류를 골라 주세요.');
  const reason = _str(r.reason, 100);
  if (!reason) throw fail('direct_no_reason', '사유를 적어 주세요(짧게).');
  const productAmount = _intOrNull(r.productAmount), feeAmount = _intOrNull(r.feeAmount);
  const product = productAmount == null ? 0 : productAmount, fee = feeAmount == null ? 0 : feeAmount;
  if (!Number.isInteger(product) || !Number.isInteger(fee) || product < 0 || fee < 0) {
    throw fail('direct_bad_amount', '금액은 0 이상의 정수(원)로 적어 주세요.');
  }
  const amount = product + fee;
  if (amount <= 0) throw fail('direct_bad_amount', '금액이 0원입니다 — 상품값이나 리뷰비를 적어 주세요.');
  if (amount > MAX_LINE_AMOUNT) throw fail('direct_amount_too_big', `한 줄은 ${MAX_LINE_AMOUNT.toLocaleString()}원까지입니다 — 자릿수를 확인하거나 줄을 나눠 주세요.`);
  const out = { index, kind, reason, productAmount: product, feeAmount: fee, amount, allowDuplicate: r.allowDuplicate === true };
  if (LINKED_KINDS.has(kind)) {
    // 받는 사람 계좌는 연결한 줄의 마지막 입금 계좌로 고정 — 직접 적은 값이 오면 거부한다(조용한 무시 금지)
    if (_str(r.bankName, 50) || _str(r.bankAccount, 50) || _str(r.accountHolder, 50)) {
      throw fail('direct_account_locked', '결제금액 차액·반품·보상은 받는 계좌를 직접 적을 수 없습니다 — 연결한 줄의 마지막 입금 계좌로만 나갑니다.');
    }
    const rowIndex = Number(r.rowIndex);
    if (!_str(r.sheetId, 300) || !_str(r.tabName, 300) || !Number.isInteger(rowIndex) || rowIndex <= 0) {
      throw fail('direct_no_link', '어느 작업의 어느 리뷰어 줄인지 골라 주세요.');
    }
    Object.assign(out, { sheetId: String(r.sheetId).trim(), tabName: String(r.tabName).trim(), rowIndex });
  } else {
    const workName = _str(r.workName, 60);
    if (!workName) throw fail('direct_no_work_name', '리뷰웹 밖 작업 이름을 적어 주세요.');
    const bankName = _str(r.bankName, 50), holder = _str(r.accountHolder, 50), account = normalizeAccount(r.bankAccount);
    if (!bankName || !account || !holder) throw fail('direct_no_account', '받는 사람의 은행·계좌번호·예금주를 모두 적어 주세요.');
    if (account.length < 8 || account.length > 16) throw fail('direct_bad_account', '계좌번호는 숫자 8~16자리로 적어 주세요.');
    const bank = resolveBank(bankName);
    if (!bank) throw fail('direct_bank_unknown', '은행 이름을 알 수 없습니다 — 정식 은행 이름(예: 국민은행, 카카오뱅크)으로 적어 주세요.');
    Object.assign(out, {
      workName, manualRef: _str(r.manualRef, 80) || null,
      bankName: bank.name, bankCode: bank.code, bankAccount: account, accountHolder: holder,
      memo: normalizeMemo(r.memo) || null,
    });
  }
  return out;
}

/** 요청 전체 검증(순수) — 줄 수 상한 포함. */
function parseDirectLines(list) {
  const arr = Array.isArray(list) ? list : [];
  if (arr.length > MAX_LINES) throw new DirectLineError('direct_too_many', `직접 추가 줄은 한 번에 ${MAX_LINES}줄까지입니다.`, { index: -1 });
  return arr.map((x, i) => parseDirectLine(x, i));
}

/** 중복 검사 열쇠(같은 열쇠 = 같은 줄로 본다). 연결 종류 = 연결 항목 id · 밖 작업 = 작업 이름 + 계좌 숫자. */
function dupKey(line, linkItem) {
  return LINKED_KINDS.has(line.kind)
    ? `${line.kind}|${linkItem.id}|${line.amount}`
    : `external_work|${String(line.workName).toLowerCase()}|${line.bankAccount}|${line.amount}`;
}

/** 연결할 「마지막 입금 완료」 항목 — 케이뱅크 회차의 보통 paid 항목만(직접 추가 줄에 다시 연결하지 않는다). */
async function loadLinkedPaidItem(db, { sheetId, tabName, rowIndex }, { lock = false } = {}) {
  const { rows } = await db.query(
    `SELECT i.* FROM payment_batch_items i JOIN payment_batches b ON b.id = i.batch_id
      WHERE i.sheet_id = $1 AND i.tab_name = $2 AND i.row_index = $3 AND i.direct_kind IS NULL AND i.status = 'paid'
        AND b.bank = 'kbank' AND b.status <> 'cancelled' AND COALESCE(b.historical_key, '') = ''
      ORDER BY i.paid_at DESC NULLS LAST, i.created_at DESC, i.id LIMIT 1${lock ? ' FOR SHARE OF i' : ''}`,
    [sheetId, tabName, rowIndex]);
  return rows[0] || null;
}

/**
 * 직접 추가 줄을 **이미 열린 트랜잭션**(회차 만들기)에 넣는다. 하나라도 거부되면 던진다 → 호출부가 ROLLBACK.
 * @returns {Array} 저장된 항목 행(payment_batch_items)
 */
async function insertDirectLines(client, batchId, lines) {
  // ★ 은행 표기 오버레이는 호출부(createBatch)가 트랜잭션을 열기 **전에** 적용한다 — 여기서 풀의 다른 연결을 또 빌리지 않는다
  const saved = [];
  const seen = new Set();
  for (const line of lines) {
    let link = null;
    if (LINKED_KINDS.has(line.kind)) {
      link = await loadLinkedPaidItem(client, line, { lock: true });
      if (!link) {
        throw new DirectLineError('direct_link_not_paid',
          '연결한 줄이 케이뱅크로 입금 완료된 줄이 아닙니다 — 이미 입금 완료된 줄에만 차액·보상을 붙일 수 있습니다.', { index: line.index });
      }
      if (!normalizeAccount(link.bank_account) || !String(link.bank_code || '').trim()) {
        throw new DirectLineError('direct_link_no_account', '연결한 줄의 입금 계좌 기록이 비어 있어 보낼 수 없습니다.', { index: line.index });
      }
    }
    const key = dupKey(line, link);
    // 같은 열쇠를 동시에 담는 두 요청을 한 줄로 세운다(트랜잭션이 끝날 때까지 유지)
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('payment_direct_line'), hashtext($1))`, [key]);
    const sameBatch = seen.has(key);
    const { rows: dup } = LINKED_KINDS.has(line.kind)
      ? await client.query(
        `SELECT id FROM payment_batch_items WHERE direct_kind = $1 AND direct_link_item_id = $2 AND amount = $3 AND status IN ('pending','paid') LIMIT 1`,
        [line.kind, link.id, line.amount])
      : await client.query(
        `SELECT id FROM payment_batch_items
          WHERE direct_kind = 'external_work' AND lower(btrim(direct_work_name)) = lower(btrim($1))
            AND regexp_replace(COALESCE(bank_account, ''), '[^0-9]', '', 'g') = $2 AND amount = $3 AND status IN ('pending','paid') LIMIT 1`,
        [line.workName, line.bankAccount, line.amount]);
    if ((dup.length || sameBatch) && line.allowDuplicate !== true) {
      throw new DirectLineError('direct_duplicate', '같은 줄이 이미 있습니다 — 그래도 추가하려면 확인이 필요합니다.', { index: line.index, needsConfirm: true });
    }
    seen.add(key);
    const isLinked = !!link;
    const { rows: [row] } = await client.query(
      `INSERT INTO payment_batch_items
         (batch_id, sheet_id, tab_name, row_index, campaign_id, reviewer_name, phone8,
          bank_name, bank_code, bank_account, account_holder, account_fingerprint, account_snapshot_fingerprint,
          product_price, review_fee, amount, transfer_memo, is_qna, zero_price_purchase,
          direct_kind, direct_reason, direct_work_name, direct_manual_ref, direct_link_row_index, direct_link_item_id, direct_duplicate_ok)
       VALUES ($1,$2,$3,NULL,$4,$5,NULL,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,FALSE,FALSE,$16,$17,$18,$19,$20,$21,$22) RETURNING *`,
      [batchId,
        isLinked ? link.sheet_id : '', isLinked ? link.tab_name : '',
        isLinked ? link.campaign_id : null,
        isLinked ? link.reviewer_name : line.accountHolder,
        isLinked ? link.bank_name : line.bankName, isLinked ? link.bank_code : line.bankCode,
        normalizeAccount(isLinked ? link.bank_account : line.bankAccount), isLinked ? link.account_holder : line.accountHolder,
        isLinked ? link.account_fingerprint : require('./payment.service').accountFingerprint(line.bankAccount),
        isLinked ? link.account_snapshot_fingerprint
          : require('./payment.service').snapshotFingerprint(line.bankName, line.bankAccount, line.accountHolder),
        line.productAmount, line.feeAmount, line.amount,
        isLinked ? link.transfer_memo : line.memo,
        line.kind, line.reason,
        isLinked ? null : line.workName, isLinked ? null : line.manualRef,
        isLinked ? link.row_index : null, isLinked ? link.id : null,
        line.allowDuplicate === true && (dup.length > 0 || sameBatch)]);
    saved.push(row);
  }
  return saved;
}

const _like = (q) => '%' + String(q || '').trim().replace(/[\\%_]/g, m => '\\' + m) + '%';

/** 연결할 수 있는 작업 검색 — 케이뱅크로 입금 완료된 줄이 있는 리뷰웹 작업(탭). */
async function searchDirectWorks({ q = '', limit = 20, db = pool } = {}) {
  const needle = String(q || '').trim();
  const { rows } = await db.query(
    `SELECT i.sheet_id AS "sheetId", i.tab_name AS "tabName", COALESCE(NULLIF(tc.display_name, ''), i.tab_name) AS label,
            COUNT(*)::int AS "paidCount", MAX(i.paid_at) AS "lastPaidAt"
       FROM payment_batch_items i
       JOIN payment_batches b ON b.id = i.batch_id
       LEFT JOIN LATERAL (SELECT c.display_name FROM tab_configs c WHERE c.sheet_id = i.sheet_id AND c.tab_name = i.tab_name LIMIT 1) tc ON TRUE
      WHERE i.status = 'paid' AND i.direct_kind IS NULL AND b.bank = 'kbank' AND b.status <> 'cancelled' AND COALESCE(b.historical_key, '') = ''
        AND ($1 = '' OR COALESCE(tc.display_name, '') ILIKE $2 OR i.tab_name ILIKE $2)
      GROUP BY i.sheet_id, i.tab_name, COALESCE(NULLIF(tc.display_name, ''), i.tab_name)
      ORDER BY MAX(i.paid_at) DESC NULLS LAST, 3
      LIMIT $3`, [needle, _like(needle), Math.min(50, Math.max(1, Number(limit) || 20))]);
  return rows.map(r => ({ ...r, lastPaidAt: r.lastPaidAt ? new Date(r.lastPaidAt).toISOString() : null }));
}

/** 그 작업에서 연결할 수 있는 리뷰어 줄 — 줄마다 마지막 입금 항목 + 이미 붙은 직접 추가 줄(중복 확인 재료). 계좌는 뒤 4자리만. */
async function listDirectRows({ sheetId, tabName, q = '', db = pool } = {}) {
  if (!String(sheetId || '').trim() || !String(tabName || '').trim()) return [];
  const { rows } = await db.query(
    `SELECT DISTINCT ON (i.row_index)
            i.id, i.row_index AS "rowIndex", i.reviewer_name AS "reviewerName", i.amount, i.product_price AS "productPrice",
            i.review_fee AS "reviewFee", i.paid_at AS "paidAt", i.bank_name AS "bankName", i.bank_account AS "bankAccount",
            COALESCE((SELECT json_agg(json_build_object('kind', d.direct_kind, 'amount', d.amount, 'status', d.status) ORDER BY d.created_at)
                        FROM payment_batch_items d
                       WHERE d.direct_link_item_id = i.id AND d.status IN ('pending', 'paid')), '[]'::json) AS "directLines"
       FROM payment_batch_items i JOIN payment_batches b ON b.id = i.batch_id
      WHERE i.sheet_id = $1 AND i.tab_name = $2 AND i.row_index IS NOT NULL AND i.direct_kind IS NULL AND i.status = 'paid'
        AND b.bank = 'kbank' AND b.status <> 'cancelled' AND COALESCE(b.historical_key, '') = ''
      ORDER BY i.row_index, i.paid_at DESC NULLS LAST, i.created_at DESC`, [String(sheetId), String(tabName)]);
  const needle = String(q || '').replace(/\s+/g, '').toLowerCase();
  return rows
    .filter(r => !needle || String(r.reviewerName || '').replace(/\s+/g, '').toLowerCase().includes(needle))
    .map(r => ({
      id: r.id, rowIndex: Number(r.rowIndex), reviewerName: r.reviewerName || '', amount: Number(r.amount || 0),
      productPrice: Number(r.productPrice || 0), reviewFee: Number(r.reviewFee || 0),
      paidAt: r.paidAt ? new Date(r.paidAt).toISOString() : null,
      bankName: r.bankName || '', accountTail: normalizeAccount(r.bankAccount).slice(-4),
      directLines: (r.directLines || []).map(d => ({ kind: d.kind, amount: Number(d.amount), status: d.status })),
    }))
    .sort((a, b) => String(b.paidAt || '').localeCompare(String(a.paidAt || '')))
    .slice(0, 200);
}

/**
 * 회차의 「실패한 줄」 — 다시 담기 재료. 보통 줄은 줄 좌표(화면이 입금 대상 목록과 맞춰 본다) · 직접 추가 줄은 다시 만들 수 있는 내용.
 * 외부 작업 줄의 계좌는 입금관리 표와 같이 직원 화면에만 간다(adminOrMaster).
 */
async function listFailedItems(batchId, { db = pool } = {}) {
  const { rows } = await db.query(
    `SELECT i.id, i.sheet_id, i.tab_name, i.row_index, i.reviewer_name, i.amount, i.product_price, i.review_fee, i.fail_reason,
            i.bank_name, i.bank_account, i.account_holder, i.transfer_memo,
            i.direct_kind, i.direct_reason, i.direct_work_name, i.direct_manual_ref, i.direct_link_row_index,
            COALESCE(NULLIF(tc.display_name, ''), i.tab_name) AS tab_label
       FROM payment_batch_items i
       LEFT JOIN LATERAL (SELECT c.display_name FROM tab_configs c WHERE c.sheet_id = i.sheet_id AND c.tab_name = i.tab_name LIMIT 1) tc ON TRUE
      WHERE i.batch_id = $1 AND i.status = 'failed' ORDER BY i.created_at, i.id`, [batchId]);
  const normal = [], direct = [];
  for (const r of rows) {
    if (!r.direct_kind) {
      normal.push({ itemId: r.id, sheetId: r.sheet_id, tabName: r.tab_name, rowIndex: Number(r.row_index), tabLabel: r.tab_label,
        reviewerName: r.reviewer_name || '', amount: Number(r.amount || 0), failReason: r.fail_reason || '' });
    } else {
      const linked = LINKED_KINDS.has(r.direct_kind);
      direct.push({
        itemId: r.id, kind: r.direct_kind, reason: r.direct_reason || '', productAmount: Number(r.product_price || 0), feeAmount: Number(r.review_fee || 0),
        amount: Number(r.amount || 0), failReason: r.fail_reason || '', reviewerName: r.reviewer_name || '',
        ...(linked
          ? { sheetId: r.sheet_id, tabName: r.tab_name, tabLabel: r.tab_label, rowIndex: Number(r.direct_link_row_index) }
          : { workName: r.direct_work_name || '', manualRef: r.direct_manual_ref || '', bankName: r.bank_name || '',
            bankAccount: normalizeAccount(r.bank_account), accountHolder: r.account_holder || '', memo: r.transfer_memo || '' }),
      });
    }
  }
  return { normal, direct };
}

/** 회차의 직접 추가 줄 요약(회차 상세·확인용) */
function directSummary(items) {
  const list = (items || []).filter(i => i && i.direct_kind);
  return { count: list.length, total: list.reduce((a, b) => a + Number(b.amount || 0), 0) };
}

module.exports = {
  DIRECT_KINDS, LINKED_KINDS, MAX_LINE_AMOUNT, MAX_LINES, DirectLineError,
  parseDirectLine, parseDirectLines, dupKey, loadLinkedPaidItem, insertDirectLines,
  searchDirectWorks, listDirectRows, listFailedItems, directSummary,
};
