'use strict';
/**
 * 중복입금 회수 요청 (결정 550 · migration 263)
 *
 * 같은 상품값이 리뷰어에게 두 번 나갔을 때, 직원이 두 이체를 골라 요청을 만들고 리뷰어는 링크로 보고 돌려준다.
 *
 * ★★ 완화 금지
 *   ① 직원 확인 없는 요청(링크)은 없다 — 기록이 깨끗해도. 기록만으로는 중복을 확정할 수 없다(recipientConfirmed === true).
 *      아래 「직원 확인 필요」·쌍의 이유는 무엇을 조심해 볼지 알려 주는 안내다.
 *   ② 통장 기록만으로 「돌려받음」을 자동으로 적지 않는다 — 사람이 확인한다.
 *   ③ 로그인 없는 공개 응답은 publicView 가 고른 값만 낸다(전화·전체 계좌·내부 id·직원 이름 금지).
 *   ④ 입금·지급 표(payment_batch_items · payment_records · campaign_participants · participant_edits ·
 *      payment_bank_rows …)는 **읽기만** 한다.
 *
 * 참여자 줄 ↔ 대량이체 항목 연결은 payment.service 의 지급 대상 질의와 같다:
 *   (cp.sheet_id, cp.tab_name, cp.seq) = (pi.sheet_id, pi.tab_name, pi.row_index) · cp.deleted_at IS NULL AND cp.active
 *
 * 이체의 주인 판정(후보마다):
 *   잠금(고를 수 없음)   다른 줄의 지급·대기 항목 · 다른 줄로 간 미확인 승인·수동 대조 · 살아 있는 회수 요청
 *   직원 확인 필요       recipient(받는 분 기록 없음) · external(리뷰웹 밖 작업 표시) · other_failed(다른 줄의 실패·취소 항목)
 *                        account_differs(이 줄의 다른 입금과 계좌가 다름) · memo(통장 표시가 다름) · no_file(파일 짝 없는 지급 기록)
 *                        sibling_failed·sibling_unpaid(같은 작업의 다른 줄에 다시 보낸 돈일 수 있음)
 */
const crypto = require('crypto');
const pool = require('../db/pool');
const { loadSheetAoa } = require('../utils/spreadsheetLoad');
const { parseResultAoa, digitsOnly } = require('../utils/paymentResultParse');
const { normalizeMemo } = require('../utils/bankCodes');
const paymentProof = require('./paymentProof.service');
const refundFacts = require('../utils/paymentRefundHidden');

const KST_MS = 9 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const SAME_TRANSFER_MS = 2 * 60 * 1000;     // 같은 금액이 이 안이면 같은 이체로 본다(둘 다 결과 파일 줄일 때는 줄 키로 가린다)
const MANUAL_MAX_AGE_MS = 90 * DAY_MS;
const FILE_CACHE_MAX = 200;
const RETURN_ROWS_MAX = 20;
const ALWAYS_CONFIRM_TEXT = '같은 상품값이 이 분에게 두 번 나갔고, 처음 이체가 되돌아오지 않았는지 은행 앱에서 확인해 주세요.';
const STATUSES = ['ready', 'sent', 'returned', 'cancelled'];
const LIVE_WAITING = ['ready', 'sent'];
const FINISHED = ['returned', 'cancelled'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;
const COMPANY_KEYS = { bank: 'company_refund_bank', account: 'company_refund_account', holder: 'company_refund_holder' };

class RefundError extends Error {
  constructor(code, message, status = 400) { super(message); this.name = 'RefundError'; this.code = code; this.status = status; }
}
const fail = (code, message, status) => { throw new RefundError(code, message, status); };
/** 이미 만든 요청 — 같은 참여자 것일 때만 그 id 를 알려 준다(화면이 그 요청을 열 수 있게). */
function _already(requestId) {
  const e = new RefundError('already_requested', '이 이체는 이미 회수 요청을 만들었습니다.', 409);
  if (requestId) e.requestId = requestId;
  throw e;
}

const _ms = v => (v == null ? null : new Date(v).getTime());
const _iso = v => (v == null ? null : new Date(v).toISOString());
const _kstDay = ms => Math.floor((ms + KST_MS) / DAY_MS);
const _memoKey = v => normalizeMemo(v).replace(/\s+/g, '');
const DIGITS_SQL = col => `regexp_replace(COALESCE(${col},''), '[^0-9]', '', 'g')`;
const SHA_SQL = `COALESCE(u.file_sha256, encode(sha256(u.file_blob), 'hex'))`;
const LABEL_SQL = tabCol => `COALESCE(NULLIF(btrim(tc.display_name),''), ${tabCol})`;

/* ── 참여자 줄 ─────────────────────────────────────────────── */
const NAME_SQL = `COALESCE(NULLIF(btrim(cp.reviewer_name),''), NULLIF(btrim(cp.recipient_name),''), '')`;

async function _participant({ participantId, sheetId, tabName, rowIndex }) {
  let cond, params;
  if (participantId) {
    if (!UUID_RE.test(String(participantId))) fail('invalid_input', '어느 줄인지 알 수 없습니다.');
    cond = 'cp.id = $1'; params = [String(participantId)];
  } else {
    const row = Number(rowIndex);
    if (!sheetId || !tabName || rowIndex == null || rowIndex === '' || !Number.isInteger(row) || row < 0 || row > 2147483647) {
      fail('invalid_input', '어느 줄인지 알 수 없습니다.');
    }
    cond = 'cp.sheet_id = $1 AND cp.tab_name = $2 AND cp.seq = $3'; params = [String(sheetId), String(tabName), row];
  }
  const { rows } = await pool.query(
    `SELECT cp.id, cp.sheet_id AS "sheetId", cp.tab_name AS "tabName", cp.seq AS "rowIndex",
            ${NAME_SQL} AS name, ${LABEL_SQL('cp.tab_name')} AS "workLabel"
       FROM campaign_participants cp
       LEFT JOIN tab_configs tc ON tc.sheet_id = cp.sheet_id AND tc.tab_name = cp.tab_name
      WHERE ${cond} AND cp.deleted_at IS NULL AND cp.active = TRUE
      LIMIT 1`, params);
  if (!rows.length) fail('not_found', '작업표에서 그 줄을 찾지 못했습니다.', 404);
  return rows[0];
}

/** 줄을 모를 때 — 그 작업의 같은 이름 줄. 하나면 그 줄, 여럿이면 고를 목록. */
async function _byName({ sheetId, tabName, name }) {
  const who = String(name == null ? '' : name).trim();
  if (!sheetId || !tabName || !who) fail('invalid_input', '어느 줄인지 알 수 없습니다.');
  const { rows } = await pool.query(
    `SELECT cp.id, cp.seq, cp.sheet_id AS "sheetId", cp.tab_name AS "tabName", cp.row_json AS "rowJson",
            ${NAME_SQL} AS name, os.order_num AS "orderNum",
            (SELECT MAX(pi.paid_at) FROM payment_batch_items pi
              WHERE pi.sheet_id = cp.sheet_id AND pi.tab_name = cp.tab_name AND pi.row_index = cp.seq AND pi.status = 'paid') AS "paidAt"
       FROM campaign_participants cp
       LEFT JOIN order_submissions os ON os.id = cp.order_submission_id
      WHERE cp.sheet_id = $1 AND cp.tab_name = $2 AND cp.deleted_at IS NULL AND cp.active = TRUE AND ${NAME_SQL} = $3
      ORDER BY cp.seq`, [String(sheetId), String(tabName), who]);
  if (!rows.length) fail('not_found', '작업표에서 그 이름의 줄을 찾지 못했습니다.', 404);
  if (rows.length === 1) return { participantId: rows[0].id };
  const rowNo = await _rowNumbers(rows);
  return { choices: rows.map(r => {
    const cell = Object.entries(r.rowJson || {}).find(([k]) => String(k).replace(/\s/g, '').includes('주문번호'));
    const order = String(r.orderNum || (cell && cell[1]) || '').replace(/[^0-9A-Za-z]/g, '');
    return { participantId: r.id, rowNo: rowNo(r.sheetId, r.tabName, r.seq), name: r.name, orderTail: order.slice(-4), paidAt: _iso(r.paidAt) };
  }) };
}

/**
 * 화면 줄 번호(작업표 「번호」 칸) — 작업보드와 같은 함수·오버레이 규칙(trackB.service). seq 는 안쪽 순번이라 내지 않는다.
 * 돌려주는 함수는 (sheetId, tabName, seq) → 번호 | null. 못 구하면 null(지어내지 않는다).
 */
async function _rowNumbers(rows) {
  const tabs = new Map();
  for (const r of rows) if (r && r.sheetId && r.tabName) tabs.set(`${r.sheetId}\t${r.tabName}`, [r.sheetId, r.tabName]);
  const numbers = new Map();
  if (tabs.size) {
    const { boardNumbersForTab } = require('./trackB.service');
    for (const [key, [sheetId, tabName]] of tabs) {
      try {
        for (const [seq, no] of await boardNumbersForTab(sheetId, tabName)) numbers.set(`${key}\t${seq}`, no);
      } catch (e) { console.warn(`[payment-refund] 줄 번호 조회 실패: ${e.message}`); }
    }
  }
  return (sheetId, tabName, seq) => {
    const no = numbers.get(`${sheetId}\t${tabName}\t${Number(seq)}`);
    return !no ? null : /^\d+$/.test(no) ? Number(no) : no;
  };
}

const _isRow = (it, p) => it.sheetId === p.sheetId && it.tabName === p.tabName && it.rowIndex != null && Number(it.rowIndex) === Number(p.rowIndex);

/** 이 줄의 대량이체 항목(최근 것부터). */
async function _rowItems(p) {
  const { rows } = await pool.query(
    `SELECT id, status, bank_name AS "bankName", ${DIGITS_SQL('bank_account')} AS acct, transfer_memo AS memo,
            product_price AS "productPrice", amount, paid_at AS "paidAt"
       FROM payment_batch_items
      WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3
      ORDER BY COALESCE(paid_at, created_at) DESC, id`, [p.sheetId, p.tabName, p.rowIndex]);
  return rows;
}

/**
 * 찾을 계좌 — 이 줄의 항목에 박제된 계좌(지급됨 → 대기 순), 없으면 지급 대상 질의가 쓰는 계좌.
 * 여기에 이 줄의 실패 항목 계좌를 더한다(실패 뒤 다른 계좌로 다시 보낸 중복). 파일의 **성공** 줄만 후보라 틀린 계좌가 섞여도 안전하다.
 * 맨 앞 계좌가 기준이고, 다른 계좌의 이체는 account_differs 로 직원 확인을 받는다.
 */
async function _baseAccount(p, items) {
  const accounts = new Map();   // 계좌숫자 → { bankName, memo }
  const prices = new Set();
  const memos = new Set();
  const add = (acct, bankName, memo) => { if (acct && !accounts.has(acct)) accounts.set(acct, { bankName: bankName || '', memo: memo || '' }); };
  let src = items.filter(i => i.status === 'paid' && i.acct);
  if (!src.length) src = items.filter(i => i.status === 'pending' && i.acct);
  for (const i of src) add(i.acct, i.bankName, i.memo);
  for (const i of items) {
    if (Number(i.productPrice) > 0) prices.add(Number(i.productPrice));
    if (_memoKey(i.memo)) memos.add(_memoKey(i.memo));
  }
  if (!accounts.size) {
    // 업체 화면 계좌 전용 모드 — 계좌 판정 사본을 만들지 않고 지급 대상 질의를 그대로 탄다.
    const { listPaymentTargets } = require('./payment.service');
    const { items: targets } = await listPaymentTargets({ sheetId: p.sheetId, tabName: p.tabName,
      accountsForAllRows: true, includeFinished: true, includeAdvertiserPaid: true });
    const found = (targets || []).filter(t => Number(t.rowIndex) === Number(p.rowIndex));
    if (found.length === 1) {
      add(digitsOnly(found[0].bankAccount), found[0].bankName, found[0].transferMemo);
      if (Number(found[0].productPrice) > 0) prices.add(Number(found[0].productPrice));
      if (_memoKey(found[0].transferMemo)) memos.add(_memoKey(found[0].transferMemo));
    }
  }
  for (const i of items) if (i.status === 'failed') add(i.acct, i.bankName, i.memo);
  return { accounts, prices, memos };
}

/* ── 결과 파일 ─────────────────────────────────────────────── */
const _fileCache = new Map();   // sha → { bad } | { rows:[{acct,amount,at,seq,memo}] } — 성공 줄의 다섯 값만

async function _parsedFile(sha, uploadId) {
  const hit = _fileCache.get(sha);
  if (hit) return hit;
  let out = { bad: true };
  const { rows } = await pool.query(`SELECT file_blob, file_name FROM payment_result_uploads WHERE id = $1`, [uploadId]);
  try {
    const loaded = loadSheetAoa(Buffer.from(rows[0].file_blob), rows[0].file_name || '');
    const parsed = loaded.ok ? parseResultAoa(loaded.aoa) : loaded;
    if (parsed.ok) {
      out = { rows: parsed.rows.filter(r => r.success && r.transferredAtIso)
        .map(r => ({ acct: r.accountDigits, amount: r.amount, at: Date.parse(r.transferredAtIso), seq: r.seq, memo: r.memo || '' }))
        .filter(r => Number.isFinite(r.at)) };
    }
  } catch (_) { /* 깨진 파일 하나가 나머지를 막지 않는다 — unreadableFiles 로 알린다 */ }
  if (_fileCache.size < FILE_CACHE_MAX) _fileCache.set(sha, out);
  return out;
}

/** 내용(지문)이 같은 파일은 하나로. 먼저 올린 것부터. */
async function _files() {
  const { rows: uploads } = await pool.query(
    `SELECT u.id, u.batch_id AS "batchId", ${SHA_SQL} AS sha
       FROM payment_result_uploads u
      WHERE u.file_blob IS NOT NULL AND u.file_format IS DISTINCT FROM 'bank'
      ORDER BY u.uploaded_at, u.id`);
  const files = new Map();
  for (const u of uploads) {
    if (!files.has(u.sha)) files.set(u.sha, { id: u.id, batchIds: new Set() });
    if (u.batchId) files.get(u.sha).batchIds.add(String(u.batchId));
  }
  return files;
}

/**
 * 찾을 계좌로 성공한 이체들. 같은 결과를 두 번 내려받으면 파일 지문이 달라지므로 (계좌·금액·시각)으로 합친다 —
 * 이체 수 = **한 파일 안**에서 가장 많이 나온 횟수. 대표 키는 가장 먼저 올린 파일 것(나중 업로드가 키를 바꾸지 않는다).
 * refs = 이 이체가 실린 모든 (지문:줄) — 승인·대조·밖 작업 표시를 어느 파일 줄에 남겼든 찾아낸다.
 */
async function _fileTransfers(files, accounts) {
  if (!accounts.size) return { transfers: [], unreadable: 0 };
  const byIdentity = new Map();
  let unreadable = 0;
  for (const [sha, file] of files) {
    const parsed = await _parsedFile(sha, file.id);
    if (parsed.bad) { unreadable++; continue; }
    const seen = new Map();
    for (const r of parsed.rows) {
      if (!accounts.has(r.acct)) continue;
      const identity = `${r.acct}|${r.amount}|${r.at}`;
      const k = seen.get(identity) || 0;
      seen.set(identity, k + 1);
      const list = byIdentity.get(identity) || [];
      if (list.length <= k) list.push({ key: `file:${sha}:${r.seq}`, acct: r.acct, amount: r.amount, at: r.at, memo: r.memo, batchIds: new Set(), refs: new Set() });
      list[k].refs.add(`${sha}:${r.seq}`);
      for (const b of file.batchIds) list[k].batchIds.add(b);
      byIdentity.set(identity, list);
    }
  }
  return { transfers: [...byIdentity.values()].flat().sort((a, b) => a.at - b.at), unreadable };
}

/* ── 다른 기록이 말하는 이체의 주인 ─────────────────────────── */
/** 미확인 승인·수동 대조(→ 작업 줄)와 리뷰웹 밖 작업 표시(→ 작업명). 모두 「지문:줄」로 잇는다. 읽기만. */
async function _ownerRecords(db = pool) {
  const { rows: reviews } = await db.query(
    `SELECT ${SHA_SQL} AS sha, r.result_seq AS seq, r.sheet_id AS "sheetId", r.tab_name AS "tabName",
            r.participant_row_index AS "rowIndex", ${LABEL_SQL('r.tab_name')} AS label
       FROM unconfirmed_transfer_reviews r
       JOIN payment_result_uploads u ON u.id = r.upload_id
       LEFT JOIN tab_configs tc ON tc.sheet_id = r.sheet_id AND tc.tab_name = r.tab_name`);
  const { rows: matched } = await db.query(
    `SELECT ${SHA_SQL} AS sha, m.result_seq AS seq, i.id AS "itemId", i.sheet_id AS "sheetId", i.tab_name AS "tabName",
            i.row_index AS "rowIndex", ${LABEL_SQL('i.tab_name')} AS label
       FROM (SELECT upload_id, result_seq, batch_item_id FROM payment_account_mismatch_reconciliations
             UNION ALL
             SELECT upload_id, result_seq, batch_item_id FROM payment_amount_mismatch_reconciliations) m
       JOIN payment_result_uploads u ON u.id = m.upload_id
       JOIN payment_batch_items i ON i.id = m.batch_item_id
       LEFT JOIN tab_configs tc ON tc.sheet_id = i.sheet_id AND tc.tab_name = i.tab_name`);
  const { rows: external } = await db.query(`SELECT file_sha256 AS sha, result_seq AS seq, work_name AS "workName" FROM external_work_transfers`);
  const ref = r => `${String(r.sha).toLowerCase()}:${Number(r.seq)}`;
  return {
    rows: new Map([...reviews, ...matched].map(r => [ref(r), r])),
    external: new Map(external.map(r => [ref(r), r.workName])),
  };
}

/** 이 줄로 승인·대조한 이체는 계좌가 달라도 찾는다(계좌 불일치 수동 대조가 그렇다). */
async function _addOwnAccounts(p, records, files, accounts) {
  for (const [key, record] of records.rows) {
    if (!_isRow(record, p)) continue;
    const cut = key.lastIndexOf(':');
    const sha = key.slice(0, cut), seq = Number(key.slice(cut + 1));
    const file = files.get(sha);
    if (!file) continue;
    const parsed = await _parsedFile(sha, file.id);
    const row = !parsed.bad && parsed.rows.find(r => r.seq === seq);
    if (row && !accounts.has(row.acct)) accounts.set(row.acct, { bankName: '', memo: '' });
  }
}

/* ── 다른 줄의 지급 ────────────────────────────────────────── */
const ITEM_SELECT = `
  SELECT i.id, i.batch_id AS "batchId", i.sheet_id AS "sheetId", i.tab_name AS "tabName", i.row_index AS "rowIndex",
         ${DIGITS_SQL('i.bank_account')} AS acct, i.amount, i.paid_at AS "paidAt", i.status, i.result_status AS "resultStatus",
         i.transfer_memo AS memo, COALESCE(NULLIF(btrim(i.direct_work_name),''), ${LABEL_SQL('i.tab_name')}) AS label
    FROM payment_batch_items i
    LEFT JOIN tab_configs tc ON tc.sheet_id = i.sheet_id AND tc.tab_name = i.tab_name`;

/** 승인·대조 기록이 어느 줄인지 말해 주는가(수동 대조는 항목이 곧 주인이다). */
const _namesRow = record => !!record.itemId || record.rowIndex != null;

/**
 * 파일 이체와 그 주인을 **하나씩** 짝짓는다.
 *  ⓪ 승인·수동 대조 기록: 그 파일 줄의 주인이 정해져 있다. 「리뷰웹 밖 작업」 표시는 잠그지 않고 적어만 둔다.
 *     승인 기록에 줄 번호가 비어 있으면 주인을 알 수 없다 — 잠그지 않고 직원 확인(owner_unknown).
 *  ① 지급됨 항목: 같은 계좌·금액, 2분 이내(통장으로 확정한 항목은 시각이 통장 시각이라 같은 날까지). 통장 표시가 같은 것 → 가까운 것 → 이 줄 우선.
 *  ② 남은 이체: 그 파일의 대량이체에 담긴 **다른 줄의 대기 항목**(잠금) → **다른 줄의 실패·취소 항목**(직원 확인).
 *     통장 표시가 이 줄 것인데 항목 표시는 다른 것이면 그 항목의 돈이 아니다.
 */
async function _claimTransfers(p, accounts, transfers, records, rowMemos) {
  if (!accounts.size) return { paid: [] };
  const usedItems = new Set();
  for (const t of transfers) {
    t.memoKey = _memoKey(t.memo);
    const known = [...t.refs].map(r => records.rows.get(r)).filter(Boolean);
    const record = known.find(_namesRow);
    if (record) {
      t.claim = record;
      if (record.itemId) usedItems.add(String(record.itemId));
    } else if (known.length) t.unknownOwner = known[0];
    const marked = [...t.refs].map(r => records.external.get(r)).find(x => x != null);
    if (marked != null && !record) t.markedAs = marked;
  }

  const { rows: paid } = await pool.query(
    `${ITEM_SELECT} WHERE i.status = 'paid' AND i.paid_at IS NOT NULL AND ${DIGITS_SQL('i.bank_account')} = ANY($1::text[])`,
    [[...accounts.keys()]]);
  for (const item of paid) if (usedItems.has(String(item.id))) item.used = true;
  const pairs = [];
  for (const item of paid) {
    const at = _ms(item.paidAt);
    const bankTimed = /^통장 확인/.test(item.resultStatus || '');
    for (const t of transfers) {
      if (t.acct !== item.acct || t.amount !== Number(item.amount)) continue;
      const diff = Math.abs(t.at - at);
      if (diff > SAME_TRANSFER_MS && !(bankTimed && _kstDay(t.at) === _kstDay(at))) continue;
      pairs.push({ memo: _memoKey(item.memo) === t.memoKey ? 0 : 1, diff, other: _isRow(item, p) ? 0 : 1, item, t });
    }
  }
  pairs.sort((a, b) => a.memo - b.memo || a.diff - b.diff || a.other - b.other || a.t.at - b.t.at || String(a.item.id).localeCompare(String(b.item.id)));
  for (const { item, t } of pairs) if (!t.claim && !item.used) { t.claim = item; item.used = true; }

  const batchIds = [...new Set(transfers.filter(t => !t.claim).flatMap(t => [...t.batchIds]))];
  if (batchIds.length) {
    const { rows: rest } = await pool.query(
      `${ITEM_SELECT} WHERE i.status <> 'paid' AND i.batch_id = ANY($1::uuid[]) AND ${DIGITS_SQL('i.bank_account')} = ANY($2::text[])
        ORDER BY i.created_at, i.id`, [batchIds, [...accounts.keys()]]);
    const others = rest.filter(i => !_isRow(i, p) && !usedItems.has(String(i.id)));
    const fits = (i, t) => !i.used && i.acct === t.acct && Number(i.amount) === t.amount && t.batchIds.has(String(i.batchId))
      && !(rowMemos.has(t.memoKey) && _memoKey(i.memo) && _memoKey(i.memo) !== t.memoKey);
    const take = (statuses, apply) => {
      for (const sameMemo of [true, false]) {
        for (const t of transfers) {
          if (t.claim || t.otherFailed) continue;
          const item = others.find(i => statuses.includes(i.status) && fits(i, t) && (!sameMemo || _memoKey(i.memo) === t.memoKey));
          if (item) { apply(t, item); item.used = true; }
        }
      }
    };
    take(['pending'], (t, item) => { t.claim = item; });
    take(['failed', 'cancelled'], (t, item) => { t.otherFailed = item; });
  }
  return { paid };
}

/** 아는 이체 하나가 통장 줄 하나를 가져간다(같은 금액 · 2분 이내 · 가까운 것부터). */
function _takeBankRow(bankRows, amount, at) {
  let best = null;
  for (const r of bankRows) {
    if (r.taken || r.amount !== amount) continue;
    const diff = Math.abs(r.at - at);
    if (diff <= SAME_TRANSFER_MS && (!best || diff < best.diff)) best = { r, diff };
  }
  if (best) best.r.taken = true;
  return best && best.r;
}

/* ── 이체 찾기 ─────────────────────────────────────────────── */
/** 결과 파일 이체 하나 → 후보. */
function _fileCandidate(t, p, primary, rowMemos) {
  const locked = t.claim && !_isRow(t.claim, p) ? t.claim : null;
  const own = !!t.claim && !locked;
  const memoDiffers = rowMemos.size > 0 && !rowMemos.has(t.memoKey);
  const unknown = !locked ? t.unknownOwner || null : null;
  let confirmReason = null;
  if (!locked) {
    if (unknown) confirmReason = 'owner_unknown';
    else if (!own && t.markedAs != null) confirmReason = 'external';
    else if (!own && t.otherFailed) confirmReason = 'other_failed';
    else if (t.acct !== primary) confirmReason = 'account_differs';
    else if (!own && memoDiffers) confirmReason = 'memo';
  }
  return {
    key: t.key, keys: [...t.refs].map(r => `file:${r}`), at: t.at, amount: t.amount, source: 'file', account: 'match', acct: t.acct, memo: t.memo,
    usedBy: locked ? locked.label : null, usedRow: locked, markedAs: !locked && !own && t.markedAs != null ? t.markedAs : null,
    confirmReason, otherRow: !locked && !own ? t.otherFailed || null : null,
    own, unclaimed: !t.claim, unknownLabel: unknown ? unknown.label : null,
    /* 이 줄의 금액을 넓혀도 되는 이체인가 — 다른 작업 몫일 수 있는 것은 금액을 늘리지 않는다. */
    widens: !locked && (own || (!unknown && !t.otherFailed && (t.markedAs != null ? rowMemos.has(t.memoKey) : !memoDiffers))),
  };
}

/**
 * 주인이 정해지지 않은 파일 이체는 같은 작업의 **다른 줄**에 다시 보낸 돈일 수 있다(직원 확인 · 회차·계좌가 달라도).
 *   sibling_failed  지급·대기 항목 없이 같은 금액의 실패만 남은 줄
 *   sibling_unpaid  이름이 같은 줄에 지급·대기 항목이 없음(항목이 아예 없거나 취소뿐이어도 · 이름이 빈 줄은 비교하지 않는다)
 * ★ 삭제·비활성 줄은 보지 않는다.
 */
async function _markSiblings(p, candidates) {
  const loose = candidates.filter(c => c.unclaimed);
  if (!loose.length) return;
  const { rows: sameName } = p.name ? await pool.query(
    `SELECT cp.seq AS "rowIndex" FROM campaign_participants cp
      WHERE cp.sheet_id = $1 AND cp.tab_name = $2 AND cp.seq <> $3 AND cp.deleted_at IS NULL AND cp.active = TRUE
        AND ${NAME_SQL} = $4
        AND NOT EXISTS (SELECT 1 FROM payment_batch_items o
                         WHERE o.sheet_id = cp.sheet_id AND o.tab_name = cp.tab_name AND o.row_index = cp.seq
                           AND o.status IN ('paid','pending'))
      ORDER BY cp.seq`, [p.sheetId, p.tabName, p.rowIndex, p.name]) : { rows: [] };
  const where = r => ({ sheetId: p.sheetId, tabName: p.tabName, rowIndex: r.rowIndex });
  const { rows } = await pool.query(
    `SELECT DISTINCT i.row_index AS "rowIndex", i.amount, ${NAME_SQL} AS name
       FROM payment_batch_items i
       JOIN campaign_participants cp ON cp.sheet_id = i.sheet_id AND cp.tab_name = i.tab_name AND cp.seq = i.row_index
        AND cp.deleted_at IS NULL AND cp.active = TRUE
      WHERE i.sheet_id = $1 AND i.tab_name = $2 AND i.row_index <> $3 AND i.status = 'failed' AND i.amount = ANY($4::int[])
        AND NOT EXISTS (SELECT 1 FROM payment_batch_items o
                         WHERE o.sheet_id = i.sheet_id AND o.tab_name = i.tab_name AND o.row_index = i.row_index
                           AND o.status IN ('paid','pending'))
      ORDER BY i.row_index`, [p.sheetId, p.tabName, p.rowIndex, [...new Set(loose.map(c => c.amount))]]);
  for (const c of loose) {
    // 이름이 같은 줄 먼저.
    const failed = rows.filter(r => Number(r.amount) === c.amount)
      .sort((a, b) => (a.name === p.name ? 0 : 1) - (b.name === p.name ? 0 : 1) || a.rowIndex - b.rowIndex);
    const unpaid = sameName.filter(r => !failed.some(f => f.rowIndex === r.rowIndex));
    if (!failed.length && !unpaid.length) continue;
    c.siblings = failed.map(where);
    c.unpaid = unpaid.map(where);
    if ([null, 'account_differs', 'memo'].includes(c.confirmReason)) c.confirmReason = failed.length ? 'sibling_failed' : 'sibling_unpaid';
  }
}

async function _find(who) {
  const p = await _participant(who);
  const items = await _rowItems(p);
  const { accounts, prices, memos } = await _baseAccount(p, items);
  const primary = accounts.size ? [...accounts.keys()][0] : '';
  const records = await _ownerRecords();
  const files = await _files();
  await _addOwnAccounts(p, records, files, accounts);
  const { transfers, unreadable } = await _fileTransfers(files, accounts);
  const { paid } = await _claimTransfers(p, accounts, transfers, records, memos);
  const mainAccount = primary || (accounts.size ? [...accounts.keys()][0] : '');

  const candidates = transfers.map(t => _fileCandidate(t, p, mainAccount, memos));
  const own = paid.filter(i => !i.used && _isRow(i, p));
  for (const i of own) {
    candidates.push({ key: `item:${i.id}`, at: _ms(i.paidAt), amount: Number(i.amount), source: 'item', account: 'match', acct: i.acct, memo: i.memo || '',
      usedBy: null, confirmReason: i.acct !== mainAccount ? 'account_differs' : 'no_file', widens: true });
  }

  /* ★ 이 줄의 금액 = 상품값 ∪ 이 줄 항목 ∪ 이 줄의 것으로 볼 만한 파일·항목 이체. 통장은 이 금액만 찾고 목록도 이 금액만 낸다.
     다른 작업 몫의 금액까지 넣으면 금액만 같은 남의 이체가 「고를 수 있음」으로 섞인다(결정 550). */
  const lineAmounts = new Set([...prices, ...items.map(i => Number(i.amount)), ...candidates.filter(c => c.widens).map(c => c.amount)]
    .filter(a => Number.isInteger(a) && a > 0));
  const shown = candidates.filter(c => lineAmounts.has(c.amount));   // 잠긴 줄도 같은 금액이면 남긴다(왜 못 고르는지)
  const hiddenCount = candidates.length - shown.length;
  if (lineAmounts.size) {
    const { rows } = await pool.query(
      `SELECT bank, tid, traded_at AS "tradedAt", amount FROM payment_bank_rows
        WHERE kind = 'other_out' AND amount = ANY($1::int[])
        ORDER BY traded_at DESC, tid LIMIT 200`, [[...lineAmounts]]);
    const bankRows = rows.map(r => ({ key: `bank:${r.bank}:${r.tid}`, at: _ms(r.tradedAt), amount: Number(r.amount) }));
    for (const c of candidates) _takeBankRow(bankRows, c.amount, c.at);
    for (const i of paid) {
      if (i.used || _isRow(i, p)) continue;
      const row = _takeBankRow(bankRows.filter(r => !r.usedBy), Number(i.amount), _ms(i.paidAt));
      if (row) { row.taken = false; row.usedBy = i.label; row.usedRow = i; }
    }
    for (const r of bankRows) {
      if (!r.taken) {
        shown.push({ key: r.key, at: r.at, amount: r.amount, source: 'bank', account: 'unknown', acct: null, memo: '',
          usedBy: r.usedBy || null, usedRow: r.usedRow || null, confirmReason: r.usedBy ? null : 'recipient' });
      }
    }
  }
  shown.sort((a, b) => a.at - b.at || a.key.localeCompare(b.key));
  await _markSiblings(p, shown);

  const info = (mainAccount && accounts.get(mainAccount)) || { bankName: '', memo: '' };
  const rowNo = await _rowNumbers([p, ...shown.flatMap(c => [c.usedRow, c.otherRow]).filter(Boolean)]);
  for (const c of shown) {
    c.usedByRowNo = c.usedRow ? rowNo(c.usedRow.sheetId, c.usedRow.tabName, c.usedRow.rowIndex) : null;
    c.otherRowNo = c.otherRow ? rowNo(c.otherRow.sheetId, c.otherRow.tabName, c.otherRow.rowIndex) : null;
    for (const s of [...(c.siblings || []), ...(c.unpaid || [])]) s.rowNo = rowNo(s.sheetId, s.tabName, s.rowIndex);
  }
  const person = { participantId: p.id, name: p.name, workLabel: p.workLabel, rowNo: rowNo(p.sheetId, p.tabName, p.rowIndex),
    bankName: info.bankName, accountTail: mainAccount.slice(-4), transferMemo: info.memo };
  await _markRequested(p, person, shown);
  return { p, person, accounts, candidates: shown, lineAmounts: [...lineAmounts], hiddenCount, unreadable };   // 만들기도 화면에 낸 후보로만 판단한다
}

/**
 * 살아 있는 회수 요청의 「중복 입금」으로 이미 쓴 이체를 표시한다(키 모양이 달라도 같은 이체면).
 * ★ 요청도 후보도 결과 파일 줄이면 줄 키로만 가린다 — 몇 초 간격의 두 줄은 서로 다른 이체다.
 */
async function _markRequested(p, person, candidates) {
  if (!candidates.length) return;
  const tails = [...new Set(candidates.map(c => (c.acct || '').slice(-4)).concat(person.accountTail).filter(Boolean))];
  const { rows } = await pool.query(
    `SELECT id, second_key AS key, second_paid_at AS at, second_amount AS amount, account_tail AS tail,
            reviewer_name AS name, participant_id AS "participantId"
       FROM payment_refund_requests
      WHERE status <> 'cancelled' AND (second_key = ANY($1::text[]) OR participant_id = $2 OR account_tail = ANY($3::text[]))`,
    [candidates.flatMap(c => c.keys || [c.key]), p.id, tails]);
  const mark = (c, r) => { c.inRequest = true; if (r.participantId === p.id) c.requestId = r.id; };
  const rest = [];
  for (const r of rows) {
    const exact = candidates.find(c => (c.keys || [c.key]).includes(r.key) && !c.inRequest);
    if (exact) mark(exact, r); else rest.push(r);
  }
  for (const r of rest) {
    const at = _ms(r.at);
    const fileRequest = String(r.key || '').startsWith('file:');
    const hit = candidates
      .filter(c => !c.inRequest && !(fileRequest && c.source === 'file') && c.amount === Number(r.amount) && Math.abs(c.at - at) <= SAME_TRANSFER_MS)
      .filter(c => r.participantId === p.id || (r.name === person.name && r.tail === ((c.acct || '').slice(-4) || person.accountTail)))
      .sort((a, b) => Math.abs(a.at - at) - Math.abs(b.at - at))[0];
    if (hit) mark(hit, r);
  }
}

const _selectable = c => !c.usedBy && !c.inRequest;
const _reason = c => (c.usedBy ? `다른 지급에 나간 이체입니다(${c.usedBy})` : c.inRequest ? '이미 회수 요청에 쓴 이체입니다' : null);
function _confirmText(c) {
  switch (c.confirmReason) {
    case 'recipient': return '받는 분이 기록에 없는 이체입니다. 은행 앱에서 받는 분을 확인해 주세요.';
    case 'external': return `「리뷰웹 밖 작업」으로 표시한 이체입니다(${c.markedAs}). 이 줄의 입금이 맞는지 확인해 주세요.`;
    case 'other_failed': return `다른 작업(${c.otherRow.label}${c.otherRowNo == null ? '' : ` ${c.otherRowNo}번`})에서 실패·취소로 남은 항목과 같은 이체입니다. 이 줄의 입금이 맞는지 확인해 주세요.`;
    case 'owner_unknown': return `다른 작업(${c.unknownLabel})의 처리 기록에 줄 번호가 없는 이체입니다. 이 줄의 입금이 맞는지 확인해 주세요.`;
    case 'sibling_failed': return `같은 작업에 같은 금액이 실패로만 남은 줄이 있습니다(${_siblingWhere(c.siblings, ' 줄')}). 그 줄에 다시 보낸 돈이 아닌지 확인해 주세요.`
      + (c.unpaid && c.unpaid.length ? ` ${_unpaidText(c.unpaid)}` : '');
    case 'sibling_unpaid': return _unpaidText(c.unpaid);
    case 'account_differs': return `받은 계좌가 이 줄의 다른 입금과 다릅니다(끝자리 ${String(c.acct || '').slice(-4)}). 같은 분 계좌인지 확인해 주세요.`;
    case 'memo': return `통장에 찍힌 이름이 이 줄과 다릅니다(${c.memo || '없음'}). 다른 작업의 돈이 아닌지 확인해 주세요.`;
    case 'no_file': return '결과 파일에서 짝을 찾지 못한 지급 기록입니다. 실제로 나간 이체인지 은행 앱에서 확인해 주세요.';
    default: return null;
  }
}
const _needsConfirm = c => _selectable(c) && !!c.confirmReason;

/** 화면 번호를 최대 3개, 나머지는 「외 N줄」. 번호를 모르면 지어내지 않고 줄 수만. */
function _siblingWhere(siblings, tail = '') {
  const known = siblings.map(s => s.rowNo).filter(no => no != null).slice(0, 3);
  if (!known.length) return `${siblings.length}줄`;
  const list = known.map(no => `${no}번`).join(', ');
  return siblings.length > known.length ? `${list} 외 ${siblings.length - known.length}줄` : `${list}${tail}`;
}
const _unpaidText = unpaid => `같은 분의 다른 줄(${_siblingWhere(unpaid)})에 입금 기록이 없습니다. 그 줄의 돈이 아닌지 확인해 주세요.`;

/**
 * 두 이체를 **함께** 봐야 아는 이유. lookup 의 추천과 만들기가 같이 쓴다(단일 판정).
 *  · maybe_bounced: 두 이체 사이에 같은 금액이 회사 통장에 들어왔다 — 처음 것이 되돌아와 다시 보낸 것일 수 있다.
 *  · memo_pair: 두 이체의 통장 표시가 서로 다르다. 둘 다 결과 파일 줄이면 빈칸도 값이다(「없음」).
 *    그 밖에는 한쪽 표시를 모르면(통장·직접 적기) 따지지 않는다(이미 recipient).
 * @param returns _returnRows 모양(그 금액의 입금)
 */
function _pairConcerns(first, second, returns) {
  const out = [];
  const back = returns.find(r => r.amount === second.amount && Date.parse(r.at) > first.at && Date.parse(r.at) < second.at);
  if (back) {
    out.push({ confirmReason: 'maybe_bounced',
      confirmText: `두 이체 사이(${_whenKo(back.at)})에 같은 금액이 회사 통장에 들어온 기록이 있습니다. 처음 이체가 되돌아와 다시 보낸 것이 아닌지 확인해 주세요.` });
  }
  const a = _memoKey(first.memo), b = _memoKey(second.memo);
  const bothFile = first.source === 'file' && second.source === 'file';
  if ((bothFile || (a && b)) && a !== b) {
    out.push({ confirmReason: 'memo_pair',
      confirmText: `두 이체의 통장에 찍힌 이름이 서로 다릅니다(${a ? first.memo : '없음'} / ${b ? second.memo : '없음'}). 다른 작업의 돈이 아닌지 확인해 주세요.` });
  }
  return out;
}

/** 통장 입금 기록이 시작된 시각 — 은행이 여럿이면 늦게 시작한 쪽(그 전에는 「돌려받은 기록 없음」이 뜻이 없다). */
async function _bankInFrom() {
  const { rows: [row] } = await pool.query(
    `SELECT MAX(t.first_at) AS at FROM (SELECT MIN(traded_at) AS first_at FROM payment_bank_rows
                                         WHERE kind IN ('other_in','refund_in') GROUP BY bank) t`);
  return _iso(row && row.at);
}

/**
 * 통장을 어디까지 받았나 — 가장 뒤처진 은행의 마지막 **성공** 시각. 받기에 실패한 은행은 last_synced_at 이 시도 시각이라,
 * 그 은행 줄을 마지막으로 받은 시각(collected_at)을 쓴다. 그것도 없으면 모른다(null) — 다른 은행 시각으로 덮지 않는다.
 */
async function _bankSyncedAt() {
  const { rows: [row] } = await pool.query(
    `SELECT CASE WHEN COUNT(*) = COUNT(t.at) THEN MIN(t.at) END AS at
       FROM (SELECT CASE WHEN s.last_ok THEN s.last_synced_at
                         ELSE (SELECT MAX(r.collected_at) FROM payment_bank_rows r WHERE r.bank = s.bank) END AS at
               FROM payment_bank_sync s) t`);
  return _iso(row && row.at);
}

const _outCandidate = accounts => c => ({
  key: c.key, at: _iso(c.at), amount: c.amount, source: c.source, account: c.account,
  accountTail: String(c.acct || '').slice(-4), bankName: (c.acct && accounts.get(c.acct) && accounts.get(c.acct).bankName) || '', memo: c.memo || '',
  usedBy: c.usedBy, usedByRowNo: c.usedByRowNo, markedAs: c.markedAs || null,
  selectable: _selectable(c), reason: _reason(c),
  needsConfirm: _needsConfirm(c), confirmReason: _needsConfirm(c) ? c.confirmReason : null, confirmText: _needsConfirm(c) ? _confirmText(c) : null,
});

async function lookupTransfers(who = {}) {
  let target = who;
  if (!who.participantId && (who.rowIndex == null || who.rowIndex === '') && who.name != null) {
    target = await _byName(who);
    if (target.choices) return { choices: target.choices };
  }
  const found = await _find(target);
  const company = await getCompanyAccount();
  const { rows: existing } = await pool.query(
    `SELECT * FROM payment_refund_requests WHERE participant_id = $1 ORDER BY created_at DESC, id`, [found.p.id]);
  const transfers = found.candidates.map(_outCandidate(found.accounts));
  // 기록으로 확실한(확인이 필요 없는) 이체가 같은 금액으로 정확히 둘일 때만 골라 준다. 받는 분을 모르는 이체는 골라 주지 않는다.
  const clean = transfers.filter(t => t.selectable && !t.needsConfirm && t.account === 'match');
  let suggested = null;
  if (clean.length === 2 && clean[0].amount === clean[1].amount) {
    const [first, second] = clean.map(t => found.candidates.find(c => c.key === t.key));
    const between = await _returnRows([second.amount], first.at, { before: second.at, limit: 1 });
    if (!_pairConcerns(first, second, between).length) suggested = { firstKey: first.key, secondKey: second.key };
  }
  // 이미 돌려받았을 수 있는 입금 — 화면이 고른 금액·처음 이체 시각으로 거른다.
  const returnRows = found.candidates.length
    ? await _returnRows(found.lineAmounts, found.candidates[0].at, { limit: RETURN_ROWS_MAX }) : [];
  return { person: found.person, transfers, suggested, returnRows, bankInFrom: await _bankInFrom(), hiddenCount: found.hiddenCount,
    unreadableFiles: found.unreadable, bankSyncedAt: await _bankSyncedAt(), existing: await _shapeAll(existing, company) };
}

/* ── 만들기 ────────────────────────────────────────────────── */
function _manualAt(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(value || ''));
  if (!m) return null;
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) - KST_MS;
  // 2월 30일 같은 값은 되돌려 보면 달라진다.
  return new Date(ms + KST_MS).toISOString().slice(0, 16) === value ? ms : null;
}

function _refuseUnusable(c) {
  if (!_selectable(c)) fail('transfer_in_use', _reason(c), 409);
}

/** 찾은 뒤 저장 전에 그 파일 줄의 승인·수동 대조·밖 작업 기록이 생겼는지 지문 잠금 안에서 다시 본다. */
async function _refuseClaimedSince(client, p, second, refs) {
  const now = await _ownerRecords(client);
  const known = refs.map(r => now.rows.get(r)).filter(Boolean);
  const record = known.find(_namesRow);
  if (record && !_isRow(record, p)) fail('transfer_in_use', `다른 지급에 나간 이체입니다(${record.label})`, 409);
  const unseen = !record && known.length && second.unknownLabel == null;                    // 줄 번호 없는 새 승인
  const marked = !record && !second.own && second.markedAs == null && refs.some(r => now.external.get(r) != null);
  if (unseen || marked) fail('transfer_in_use', '그 사이에 이 이체의 처리 기록이 생겼습니다. 다시 불러와 주세요.', 409);
}

async function createRequest({ participantId, firstKey, secondKey, manual, recipientConfirmed, by } = {}) {
  const hasSecond = typeof secondKey === 'string' && !!secondKey;
  const hasManual = !!manual && typeof manual === 'object';
  if (!participantId || typeof firstKey !== 'string' || !firstKey || hasSecond === hasManual) {
    fail('invalid_input', '처음 입금과 중복 입금을 골라 주세요.');
  }
  if (hasSecond && secondKey === firstKey) fail('same_transfer', '서로 다른 이체를 골라 주세요.');
  const company = await getCompanyAccount();
  if (!company.bank || !company.account || !company.holder) {
    fail('company_account_missing', '돌려받을 회사 계좌를 먼저 저장해 주세요.', 409);
  }

  // 화면이 보낸 값은 믿지 않고 서버가 다시 찾는다.
  const found = await _find({ participantId });
  const byKey = key => found.candidates.find(c => c.key === key)
    || fail('transfer_not_found', '고른 이체를 지금은 찾을 수 없습니다. 다시 불러와 주세요.', 409);
  const first = byKey(firstKey);
  let second = hasSecond ? byKey(secondKey) : null;
  if (second && second.inRequest) _already(second.requestId);
  _refuseUnusable(first);
  if (first.account !== 'match') fail('first_not_matched', '처음 입금은 이 계좌로 나간 것이 확인된 이체여야 합니다.', 409);

  if (second) {
    _refuseUnusable(second);
    // 결과 파일의 두 줄은 같은 초에 나갔어도 두 번의 이체다.
    const bothFile = first.source === 'file' && second.source === 'file';
    if (bothFile ? second.at < first.at : second.at <= first.at) fail('order_invalid', '중복 입금이 처음 입금보다 나중이어야 합니다.');
    if (second.amount !== first.amount) fail('amount_mismatch', '두 이체의 금액이 같아야 합니다.');
  } else {
    const at = _manualAt(manual.at);
    const amount = Number(manual.amount);
    if (at == null || !Number.isInteger(amount) || amount <= 0) fail('manual_invalid', '직접 적은 날짜·시각과 금액을 확인해 주세요.');
    if (at > Date.now()) fail('manual_future', '아직 오지 않은 시각입니다.');
    if (at < Date.now() - MANUAL_MAX_AGE_MS) fail('manual_too_old', '90일이 지난 이체는 직접 적을 수 없습니다.');
    if (at <= first.at) fail('manual_before_first', '중복 입금이 처음 입금보다 나중이어야 합니다.');
    if (amount !== first.amount) fail('manual_amount_mismatch', '금액이 처음 입금과 같아야 합니다.');
    // 목록에 있는 이체를 직접 적기로 우회하지 못하게 한다(고른 처음 이체 자신은 「중복」이 아니라 뺀다).
    const listed = found.candidates.find(c => c !== first && c.amount === amount && Math.abs(c.at - at) <= SAME_TRANSFER_MS);
    if (listed) {
      if (listed.inRequest) _already(listed.requestId);
      _refuseUnusable(listed);
      fail('manual_in_list', '그 시각의 이체가 목록에 있습니다. 목록에서 골라 주세요.', 409);
    }
    second = { key: `manual:${found.p.id}:${manual.at}:${amount}`, at, amount, account: 'unknown', acct: null, confirmReason: 'recipient' };
  }

  // 쌍의 이유를 먼저(화면이 놓치기 쉽다), 그다음 중복 입금·처음 입금 하나씩의 이유.
  const between = await _returnRows([second.amount], first.at, { before: second.at, limit: 1 });
  const reasons = [..._pairConcerns(first, second, between),
    ...[second, first].filter(c => c.confirmReason).map(c => ({ confirmReason: c.confirmReason, confirmText: _confirmText(c) }))];
  if (second.acct && second.acct !== first.acct && !reasons.some(r => r.confirmReason === 'account_differs')) {
    reasons.push({ confirmReason: 'account_differs', confirmText: _confirmText({ confirmReason: 'account_differs', acct: second.acct }) });
  }
  const byStaff = reasons.length > 0;   // 'staff' = 조심해 볼 이유가 있었다 · 'bank' = 기록상 깨끗했다
  // ★ 직원 확인 없는 요청은 없다 — 기록이 깨끗해도(결정 550 완화 금지 ①).
  if (recipientConfirmed !== true) {
    const why = byStaff ? [...new Set(reasons.map(r => r.confirmText))].join(' ') : ALWAYS_CONFIRM_TEXT;
    const e = new RefundError('recipient_unconfirmed', `${why} 확인했으면 체크해 주세요.`, 409);
    Object.assign(e, { confirmReason: byStaff ? reasons[0].confirmReason : 'always', confirmText: why });
    throw e;
  }

  const { p, person, accounts } = found;
  const firstInfo = accounts.get(first.acct) || { bankName: person.bankName, memo: person.transferMemo };
  const firstTail = String(first.acct || '').slice(-4);
  const secondTail = second.acct ? second.acct.slice(-4) : null;
  const tail = secondTail || firstTail;   // 받는 분 기록이 없으면 처음 입금 계좌
  const bankName = secondTail ? (accounts.get(second.acct) || firstInfo).bankName : firstInfo.bankName;
  const secondKeys = second.keys || [second.key];
  const client = await pool.connect();
  let row;
  try {
    await client.query('BEGIN');
    /* 잠금 순서는 늘 결과 파일 지문 → 참여자 → 계좌·금액(서로 기다려 멈추지 않게).
       지문 잠금은 승인·결과 반영·밖 작업 표시와 같은 것이다. 그쪽은 지문 하나를 잡고 회차 행을 잠그며,
       우리는 회차 행을 잠그지 않고 payment_refund:* 열쇠는 여기만 쓴다 — 서로 물고 기다릴 고리가 없다. */
    const fileRefs = second.source === 'file' ? second.keys.map(k => k.slice('file:'.length)) : [];
    for (const sha of [...new Set(fileRefs.map(ref => ref.split(':')[0]))].sort()) await paymentProof.lockFileProof(client, sha);
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`payment_refund:p:${p.id}`]);
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`payment_refund:t:${tail}:${second.amount}`]);
    if (fileRefs.length) await _refuseClaimedSince(client, p, second, fileRefs);
    // 같은 이체가 파일 키·통장 키·직접 적기처럼 다른 모양으로 다시 들어오는 것을 막는다(파일 줄끼리는 키로만).
    const { rows: dup } = await client.query(
      `SELECT id, participant_id AS "participantId" FROM payment_refund_requests
        WHERE status <> 'cancelled'
          AND (second_key = ANY($1::text[])
               OR (NOT ($7::boolean AND COALESCE(second_key, '') LIKE 'file:%') AND second_amount = $2
                   AND second_paid_at BETWEEN $3::timestamptz - INTERVAL '2 minutes' AND $3::timestamptz + INTERVAL '2 minutes'
                   AND (participant_id = $4 OR (account_tail = $5 AND reviewer_name = $6))))
        ORDER BY (participant_id = $4) DESC LIMIT 1`,
      [secondKeys, second.amount, _iso(second.at), p.id, tail, person.name, second.source === 'file']);
    if (dup.length) _already(dup[0].participantId === p.id ? dup[0].id : null);
    ({ rows: [row] } = await client.query(
      `INSERT INTO payment_refund_requests
         (token, participant_id, sheet_id, tab_name, row_index, reviewer_name, work_label, transfer_memo, bank_name, account_tail,
          first_key, first_paid_at, first_amount, second_key, second_paid_at, second_amount, amount,
          recipient_check, recipient_checked_by, recipient_checked_at, created_by,
          first_account_tail, second_account_tail, first_bank_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::int,$16::int,$17::text,$18,
               NOW(), $19, $20, $21, $22)
       RETURNING *`,
      [crypto.randomBytes(24).toString('base64url'), p.id, p.sheetId, p.tabName, p.rowIndex, person.name, p.workLabel,
        firstInfo.memo || person.transferMemo, bankName, tail, first.key, _iso(first.at), first.amount, second.key, _iso(second.at), second.amount,
        byStaff ? 'staff' : 'bank', by || '', by || '', firstTail, secondTail, firstInfo.bankName]));
    await client.query('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* 이미 끊긴 연결 */ }
    if (e && e.code === '23505') {
      const { rows: taken } = await pool.query(
        `SELECT id FROM payment_refund_requests WHERE status <> 'cancelled' AND second_key = $1 AND participant_id = $2`, [second.key, p.id]);
      _already(taken[0] && taken[0].id);
    }
    throw e;
  } finally {
    client.release();
  }
  return { request: await _shapeOne(row, company) };
}

/* ── 응답 모양 · 문구 ──────────────────────────────────────── */
function _linkOf(token) {
  const base = String(process.env.FRONTEND_URL || 'https://review-web-system.pages.dev').replace(/\/+$/, '');
  return `${base}/refund#t=${token}`;   // # 뒤는 서버·프록시 로그에 남지 않는다
}

const _won = n => String(Number(n) || 0).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
function _whenKo(value) {
  const d = new Date(new Date(value).getTime() + KST_MS);   // 서버 시간대에 기대지 않는다
  const h = d.getUTCHours();
  return `${d.getUTCFullYear()}년 ${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일(${'일월화수목금토'[d.getUTCDay()]}) `
    + `${h < 12 ? '오전' : '오후'} ${h % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

/** 카톡 문구(순수 함수). */
function buildMessage(request, company, link) {
  const c = company || {};
  const lines = [
    `${request.name}님, 인애드컴퍼니입니다.`,
    `${request.workLabel} 상품값이 두 번 입금되어 연락드렸습니다.`,
    '',
    `처음 입금 ${_won(request.first.amount)}원`,
    _whenKo(request.first.at),
    '',
    `중복 입금 ${_won(request.second.amount)}원`,
    _whenKo(request.second.at),
    '',
  ];
  const received = [];
  const account = (bankName, tail) => [bankName, '끝자리', tail].filter(Boolean).join(' ');
  const a = request.first.accountTail, b = request.second.accountTail;
  if (a && b && a !== b) {
    received.push('받으신 계좌', `처음 입금: ${account(request.first.bankName, a)}`, `중복 입금: ${account(request.second.bankName, b)}`);
  } else if (request.accountTail) received.push(`받으신 계좌: ${account(request.bankName, request.accountTail)}`);
  if (request.transferMemo) received.push(`통장에 찍힌 이름: ${request.transferMemo}`);
  if (received.length) lines.push(...received, '');
  lines.push(`두 번째로 입금된 ${_won(request.amount)}원을 돌려주시면 됩니다.`, '아래 링크에서 바로 보내실 수 있습니다.', link, '');
  if (c.account) {
    lines.push('직접 보내실 계좌', [c.bank, c.account].filter(Boolean).join(' '));
    if (c.holder) lines.push(`예금주 ${c.holder}`);
    lines.push('');
  }
  lines.push('번거롭게 해드려 죄송합니다.');
  return lines.join('\n');
}

/** 저장한 두 이체 — 끝자리를 각각. 중복 입금의 받는 분 기록이 없으면 그쪽 끝자리·은행은 비운다. */
const _pairOf = row => ({
  first: { at: _iso(row.first_paid_at), amount: row.first_amount, accountTail: row.first_account_tail || '', bankName: row.first_bank_name || '' },
  second: { at: _iso(row.second_paid_at), amount: row.second_amount, accountTail: row.second_account_tail || '',
    bankName: row.second_account_tail ? row.bank_name || '' : '' },
});

function _shape(row, company, rowNo, conflict) {
  const request = {
    id: row.id, status: row.status, name: row.reviewer_name || '', workLabel: row.work_label || '', rowNo, conflict,
    bankName: row.bank_name || '', accountTail: row.account_tail || '', transferMemo: row.transfer_memo || '',
    ..._pairOf(row),
    amount: row.amount,
    recipientCheck: row.recipient_check, recipientCheckedBy: row.recipient_checked_by, recipientCheckedAt: _iso(row.recipient_checked_at),
    link: _linkOf(row.token),
    createdBy: row.created_by, createdAt: _iso(row.created_at),
    sentBy: row.sent_by, sentAt: _iso(row.sent_at),
    returnedBy: row.returned_by, returnedAt: _iso(row.returned_at),
    reopenedBy: row.reopened_by, reopenedAt: _iso(row.reopened_at),
    cancelledBy: row.cancelled_by, cancelledAt: _iso(row.cancelled_at), cancelReason: row.cancel_reason,
  };
  request.message = buildMessage(request, company, request.link);
  return request;
}

/** conflict = 그 「중복 입금」이 지금 다른 줄의 지급 근거(조회할 때마다 계산 · 저장하지 않는다). */
async function _shapeAll(rows, company, { numbers = true } = {}) {
  const rowNo = numbers ? await _rowNumbers(rows.map(r => ({ sheetId: r.sheet_id, tabName: r.tab_name }))) : () => null;
  const conflicts = await refundFacts.conflictRequestIds(rows.map(r => r.id), pool);
  return rows.map(r => _shape(r, company, rowNo(r.sheet_id, r.tab_name, r.row_index), conflicts.has(r.id)));
}
const _shapeOne = async (row, company) => (await _shapeAll([row], company))[0];

/* ── 상태 ──────────────────────────────────────────────────── */
async function _load(id) {
  if (!UUID_RE.test(String(id || ''))) fail('not_found', '회수 요청을 찾지 못했습니다.', 404);
  const { rows } = await pool.query(`SELECT * FROM payment_refund_requests WHERE id = $1`, [String(id)]);
  if (!rows.length) fail('not_found', '회수 요청을 찾지 못했습니다.', 404);
  return rows[0];
}
const _changed = () => fail('state_changed', '그 사이에 상태가 바뀌었습니다. 다시 불러와 주세요.', 409);

/** 조건부 UPDATE — 읽은 뒤 누가 바꿨으면 0줄 → state_changed. */
async function _move(id, from, set, params = []) {
  await _load(id);
  const { rows } = await pool.query(
    `UPDATE payment_refund_requests SET ${set} WHERE id = $1 AND status = ANY($2::text[]) RETURNING *`,
    [String(id), from, ...params]);
  if (!rows.length) _changed();
  return { request: await _shapeOne(rows[0], await getCompanyAccount()) };
}

const markSent = ({ id, by } = {}) => _move(id, ['ready'], `status = 'sent', sent_by = $3, sent_at = NOW()`, [by || '']);

async function markReturned({ id, bankKey, by } = {}) {
  const current = await _load(id);
  if (!LIVE_WAITING.includes(current.status)) _changed();
  let key = null;
  if (bankKey != null && bankKey !== '') {
    const m = /^bank:([^:]+):(.+)$/.exec(String(bankKey));
    const { rows } = m ? await pool.query(
      `SELECT 1 FROM payment_bank_rows
        WHERE bank = $1 AND tid = $2 AND kind IN ('other_in','refund_in') AND amount = $3 AND traded_at > $4`,
      [m[1], m[2], current.amount, _iso(current.second_paid_at)]) : { rows: [] };
    if (!rows.length) fail('return_row_invalid', '그 입금은 이 요청의 반환으로 볼 수 없습니다(금액·시각·종류를 확인해 주세요).', 409);
    key = String(bankKey);
  }
  try {
    return await _move(id, LIVE_WAITING, `status = 'returned', returned_by = $3, returned_at = NOW(), returned_bank_key = $4`, [by || '', key]);
  } catch (e) {
    if (e && e.code === '23505') fail('bank_key_used', '그 입금은 다른 회수 요청에 이미 썼습니다.', 409);
    throw e;
  }
}

async function cancel({ id, reason, by } = {}) {
  const why = String(reason == null ? '' : reason).trim().slice(0, 500);
  if (!why) fail('reason_required', '취소하는 이유를 적어 주세요.');
  return _move(id, LIVE_WAITING, `status = 'cancelled', cancelled_by = $3, cancelled_at = NOW(), cancel_reason = $4`, [by || '', why]);
}

const reopen = ({ id, by } = {}) => _move(id, ['returned'],
  `status = 'sent', returned_by = NULL, returned_at = NULL, returned_bank_key = NULL, reopened_by = $3, reopened_at = NOW()`, [by || '']);

/* ── 조회 ──────────────────────────────────────────────────── */
/** 그 금액들이 after 뒤(before 앞)에 들어온 통장 입금(다른 요청의 반환으로 이미 쓴 것 제외) — 최신부터. */
async function _returnRows(amounts, after, { before = null, limit }) {
  const { rows } = await pool.query(
    `SELECT b.bank, b.tid, b.traded_at AS at, b.amount FROM payment_bank_rows b
      WHERE b.kind IN ('other_in','refund_in') AND b.amount = ANY($1::int[]) AND b.traded_at > $2
        AND ($3::timestamptz IS NULL OR b.traded_at < $3::timestamptz)
        AND NOT EXISTS (SELECT 1 FROM payment_refund_requests r WHERE r.returned_bank_key = 'bank:' || b.bank || ':' || b.tid)
      ORDER BY b.traded_at DESC, b.tid LIMIT $4`, [amounts, _iso(after), _iso(before), limit]);
  return rows.map(r => ({ key: `bank:${r.bank}:${r.tid}`, at: _iso(r.at), amount: Number(r.amount), bank: r.bank }));
}

async function getRequest(id) {
  const row = await _load(id);
  const returnCandidates = LIVE_WAITING.includes(row.status) ? await _returnRows([row.amount], row.second_paid_at, { limit: 10 }) : [];
  return { request: await _shapeOne(row, await getCompanyAccount()), returnCandidates };
}

/** 아직 못 돌려받은 것은 모두 먼저, 그다음 끝난 것을 최신순으로(limit 은 끝난 것에만). */
async function list({ status, limit } = {}) {
  const want = String(status || '');
  if (want && !STATUSES.includes(want)) fail('invalid_input', '알 수 없는 상태입니다.');
  const max = Math.min(Math.max(parseInt(limit, 10) || 200, 1), 200);
  const pick = group => (want ? group.filter(s => s === want) : group);
  const { rows: waiting } = await pool.query(
    `SELECT * FROM payment_refund_requests WHERE status = ANY($1::text[]) ORDER BY created_at DESC, id`, [pick(LIVE_WAITING)]);
  const { rows: done } = await pool.query(
    `SELECT * FROM payment_refund_requests WHERE status = ANY($1::text[]) ORDER BY created_at DESC, id LIMIT $2`, [pick(FINISHED), max]);
  const { rows: [sum] } = await pool.query(
    `SELECT COUNT(*)::int AS count, COALESCE(SUM(amount), 0)::bigint AS amount
       FROM payment_refund_requests WHERE status = ANY($1::text[])`, [LIVE_WAITING]);
  const company = await getCompanyAccount();
  // 목록은 줄 번호를 계산하지 않는다(작업마다 작업표를 다시 읽어야 한다). 한 건 조회·이체 찾기에서는 낸다.
  return { items: await _shapeAll([...waiting, ...done], company, { numbers: false }), summary: { waitingCount: Number(sum.count), waitingAmount: Number(sum.amount) } };
}

/* ── 회사 계좌 ─────────────────────────────────────────────── */
async function getCompanyAccount() {
  const { rows } = await pool.query(`SELECT key, value FROM app_settings WHERE key = ANY($1::text[])`, [Object.values(COMPANY_KEYS)]);
  const map = new Map(rows.map(r => [r.key, String(r.value || '')]));
  return { bank: map.get(COMPANY_KEYS.bank) || '', account: map.get(COMPANY_KEYS.account) || '', holder: map.get(COMPANY_KEYS.holder) || '' };
}

/** 직원 화면용 — 계좌 + 이미 보낸 링크 수(계좌를 바꾸면 그 링크의 계좌도 바뀐다) + 마지막 변경. */
async function getCompanyAccountInfo() {
  const account = await getCompanyAccount();
  const { rows: [sent] } = await pool.query(`SELECT COUNT(*)::int AS count FROM payment_refund_requests WHERE status = 'sent'`);
  const { rows: [last] } = await pool.query(
    `SELECT changed_by AS by, changed_at AS at, from_tail AS "fromTail", to_tail AS "toTail"
       FROM payment_refund_account_changes ORDER BY id DESC LIMIT 1`);
  return { account, sentCount: Number(sent.count), lastChange: last ? { by: last.by, at: _iso(last.at), fromTail: last.fromTail, toTail: last.toTail } : null };
}

async function saveCompanyAccount({ bank, account, holder, confirm, by } = {}) {
  if (confirm !== true) fail('confirm_required', '계좌를 확인한 뒤 저장해 주세요.');
  const b = String(bank || '').trim();
  const h = String(holder || '').trim();
  const a = String(account || '').replace(/[\s-]/g, '');
  if (!b || b.length > 40 || !h || h.length > 40 || !/^\d{10,16}$/.test(a)) {
    fail('invalid_account', '은행 이름, 계좌번호(숫자 10~16자리), 예금주를 확인해 주세요.');
  }
  const client = await pool.connect();
  let from = '';
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['payment_refund:company']);
    const { rows: [old] } = await client.query(`SELECT value FROM app_settings WHERE key = $1`, [COMPANY_KEYS.account]);
    from = String((old && old.value) || '').slice(-4);
    await client.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1,$2,NOW()), ($3,$4,NOW()), ($5,$6,NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [COMPANY_KEYS.bank, b, COMPANY_KEYS.account, a, COMPANY_KEYS.holder, h]);
    await client.query(
      `INSERT INTO payment_refund_account_changes (bank, from_tail, to_tail, changed_by) VALUES ($1,$2,$3,$4)`,
      [b, from, a.slice(-4), by || '']);
    await client.query('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* 이미 끊긴 연결 */ }
    throw e;
  } finally {
    client.release();
  }
  console.log(`[payment-refund] 회사 반환 계좌 저장 · 끝 ${from || '없음'} → ${a.slice(-4)} · by ${by || ''}`);
  return { account: { bank: b, account: a, holder: h } };
}

/* ── 로그인 없는 공개 조회 ─────────────────────────────────── */
/** 없으면 null. ★ 여기서 고른 값만 밖으로 나간다(완화 금지). */
async function publicView(token) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
  const { rows } = await pool.query(`SELECT * FROM payment_refund_requests WHERE token = $1`, [token]);
  const row = rows[0];
  if (!row) return null;
  if (row.status === 'cancelled') return { state: 'closed' };
  const state = row.status === 'returned' ? 'returned' : 'open';
  // 그 이체가 다른 줄의 정상 지급이 됐으면 돈을 보내게 두지 않는다(조회가 실패하면 오류 — 계좌를 내지 않는다).
  if (state === 'open' && (await refundFacts.conflictRequestIds([row.id], pool)).has(row.id)) return { state: 'closed' };
  const out = {
    state, name: row.reviewer_name || '', workLabel: row.work_label || '', bankName: row.bank_name || '',
    accountTail: row.account_tail || '', transferMemo: row.transfer_memo || '',
    ..._pairOf(row),
    amount: row.amount, returnedAt: state === 'returned' ? _iso(row.returned_at) : null,
  };
  if (state === 'open') out.company = await getCompanyAccount();
  return out;
}

module.exports = {
  RefundError, lookupTransfers, createRequest, markSent, markReturned, cancel, reopen, getRequest, list,
  getCompanyAccount, getCompanyAccountInfo, saveCompanyAccount, publicView, buildMessage,
};
