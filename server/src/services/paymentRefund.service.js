'use strict';
/**
 * 중복입금 회수 요청 (결정 550 · migration 263)
 *
 * 같은 상품값이 리뷰어에게 두 번 나갔을 때, 직원이 두 이체를 골라 요청을 만들고 리뷰어는 링크로 보고 돌려준다.
 *
 * ★★ 완화 금지
 *   ① 받는 분을 확인하지 못한 이체(통장 기록·직접 적기)는 직원 확인 없이 요청(링크)을 만들지 않는다.
 *   ② 통장 기록만으로 「돌려받음」을 자동으로 적지 않는다 — 사람이 확인한다.
 *   ③ 로그인 없는 공개 응답은 publicView 가 고른 값만 낸다(전화·전체 계좌·내부 id·직원 이름 금지).
 *   ④ 입금·지급 표(payment_batch_items · payment_records · campaign_participants · participant_edits ·
 *      payment_bank_rows …)는 **읽기만** 한다.
 *
 * 참여자 줄 ↔ 대량이체 항목 연결은 payment.service 의 지급 대상 질의와 같다:
 *   (cp.sheet_id, cp.tab_name, cp.seq) = (pi.sheet_id, pi.tab_name, pi.row_index) · cp.deleted_at IS NULL AND cp.active
 */
const crypto = require('crypto');
const pool = require('../db/pool');
const { loadSheetAoa } = require('../utils/spreadsheetLoad');
const { parseResultAoa, digitsOnly } = require('../utils/paymentResultParse');

const KST_MS = 9 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const SAME_TRANSFER_MS = 2 * 60 * 1000;     // 같은 금액이 이 안이면 같은 이체로 본다
const MANUAL_MAX_AGE_MS = 90 * DAY_MS;
const FILE_CACHE_MAX = 200;
const STATUSES = ['ready', 'sent', 'returned', 'cancelled'];
const LIVE_WAITING = ['ready', 'sent'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;
const COMPANY_KEYS = { bank: 'company_refund_bank', account: 'company_refund_account', holder: 'company_refund_holder' };

class RefundError extends Error {
  constructor(code, message, status = 400) { super(message); this.name = 'RefundError'; this.code = code; this.status = status; }
}
const fail = (code, message, status) => { throw new RefundError(code, message, status); };

const _ms = v => (v == null ? null : new Date(v).getTime());
const _iso = v => (v == null ? null : new Date(v).toISOString());
const _kstDay = ms => Math.floor((ms + KST_MS) / DAY_MS);
const DIGITS_SQL = col => `regexp_replace(COALESCE(${col},''), '[^0-9]', '', 'g')`;

/* ── 참여자 줄 ─────────────────────────────────────────────── */
async function _participant({ participantId, sheetId, tabName, rowIndex }) {
  let cond, params;
  if (participantId) {
    if (!UUID_RE.test(String(participantId))) fail('invalid_input', '어느 줄인지 알 수 없습니다.');
    cond = 'cp.id = $1'; params = [String(participantId)];
  } else {
    const row = Number(rowIndex);
    if (!sheetId || !tabName || !Number.isInteger(row) || row < 0 || row > 2147483647) fail('invalid_input', '어느 줄인지 알 수 없습니다.');
    cond = 'cp.sheet_id = $1 AND cp.tab_name = $2 AND cp.seq = $3'; params = [String(sheetId), String(tabName), row];
  }
  const { rows } = await pool.query(
    `SELECT cp.id, cp.sheet_id AS "sheetId", cp.tab_name AS "tabName", cp.seq AS "rowIndex",
            COALESCE(NULLIF(btrim(cp.reviewer_name),''), NULLIF(btrim(cp.recipient_name),''), '') AS name,
            COALESCE(NULLIF(btrim(tc.display_name),''), cp.tab_name) AS "workLabel"
       FROM campaign_participants cp
       LEFT JOIN tab_configs tc ON tc.sheet_id = cp.sheet_id AND tc.tab_name = cp.tab_name
      WHERE ${cond} AND cp.deleted_at IS NULL AND cp.active = TRUE
      LIMIT 1`, params);
  if (!rows.length) fail('not_found', '작업표에서 그 줄을 찾지 못했습니다.', 404);
  return rows[0];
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
 * 기준 계좌 — 이 줄의 항목에 박제된 계좌(지급됨 → 대기 순). 없으면 지급 대상 질의가 쓰는 계좌.
 * 실패·취소 항목의 계좌는 쓰지 않는다(틀려서 실패한 계좌일 수 있다).
 */
async function _baseAccount(p, items) {
  const accounts = new Map();   // 계좌숫자 → { bankName, memo }
  const prices = new Set();
  let src = items.filter(i => i.status === 'paid' && i.acct);
  if (!src.length) src = items.filter(i => i.status === 'pending' && i.acct);
  for (const i of src) if (!accounts.has(i.acct)) accounts.set(i.acct, { bankName: i.bankName || '', memo: i.memo || '' });
  for (const i of items) if (Number(i.productPrice) > 0) prices.add(Number(i.productPrice));
  if (!accounts.size) {
    // 업체 화면 계좌 전용 모드 — 계좌 판정 사본을 만들지 않고 지급 대상 질의를 그대로 탄다.
    const { listPaymentTargets } = require('./payment.service');
    const { items: targets } = await listPaymentTargets({ sheetId: p.sheetId, tabName: p.tabName,
      accountsForAllRows: true, includeFinished: true, includeAdvertiserPaid: true });
    const found = (targets || []).filter(t => Number(t.rowIndex) === Number(p.rowIndex));
    if (found.length === 1) {
      const acct = digitsOnly(found[0].bankAccount);
      if (acct) accounts.set(acct, { bankName: found[0].bankName || '', memo: found[0].transferMemo || '' });
      if (Number(found[0].productPrice) > 0) prices.add(Number(found[0].productPrice));
    }
  }
  return { accounts, prices };
}

/* ── 결과 파일 ─────────────────────────────────────────────── */
const _fileCache = new Map();   // sha → { bad } | { rows:[{acct,amount,at,seq}] } — 성공 줄의 네 값만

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
        .map(r => ({ acct: r.accountDigits, amount: r.amount, at: Date.parse(r.transferredAtIso), seq: r.seq }))
        .filter(r => Number.isFinite(r.at)) };
    }
  } catch (_) { /* 깨진 파일 하나가 나머지를 막지 않는다 — unreadableFiles 로 알린다 */ }
  if (_fileCache.size < FILE_CACHE_MAX) _fileCache.set(sha, out);
  return out;
}

/**
 * 기준 계좌로 성공한 이체들. 같은 결과를 두 번 내려받으면 파일 지문이 달라지므로 (계좌·금액·시각)으로 합친다 —
 * 이체 수 = **한 파일 안**에서 가장 많이 나온 횟수. 대표 키는 가장 먼저 올린 파일 것(나중 업로드가 키를 바꾸지 않는다).
 */
async function _fileTransfers(accounts) {
  if (!accounts.size) return { transfers: [], unreadable: 0 };
  const { rows: uploads } = await pool.query(
    `SELECT id, batch_id AS "batchId", COALESCE(file_sha256, encode(sha256(file_blob), 'hex')) AS sha
       FROM payment_result_uploads
      WHERE file_blob IS NOT NULL AND file_format IS DISTINCT FROM 'bank'
      ORDER BY uploaded_at, id`);
  const files = new Map();
  for (const u of uploads) {
    if (!files.has(u.sha)) files.set(u.sha, { id: u.id, batchIds: new Set() });
    if (u.batchId) files.get(u.sha).batchIds.add(String(u.batchId));
  }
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
      if (list.length <= k) list.push({ key: `file:${sha}:${r.seq}`, acct: r.acct, amount: r.amount, at: r.at, batchIds: new Set() });
      for (const b of file.batchIds) list[k].batchIds.add(b);
      byIdentity.set(identity, list);
    }
  }
  return { transfers: [...byIdentity.values()].flat().sort((a, b) => a.at - b.at), unreadable };
}

/* ── 다른 줄의 지급 ────────────────────────────────────────── */
const ITEM_SELECT = `
  SELECT i.id, i.batch_id AS "batchId", i.sheet_id AS "sheetId", i.tab_name AS "tabName", i.row_index AS "rowIndex",
         ${DIGITS_SQL('i.bank_account')} AS acct, i.amount, i.paid_at AS "paidAt", i.status, i.result_status AS "resultStatus",
         COALESCE(NULLIF(btrim(i.direct_work_name),''), NULLIF(btrim(tc.display_name),''), i.tab_name) AS label
    FROM payment_batch_items i
    LEFT JOIN tab_configs tc ON tc.sheet_id = i.sheet_id AND tc.tab_name = i.tab_name`;

/**
 * 파일 이체와 지급 항목을 **하나씩** 짝짓는다.
 *  ① 지급됨 항목: 같은 계좌·금액, 2분 이내(통장으로 확정한 항목은 시각이 통장 시각이라 같은 날까지). 가까운 것부터, 같으면 이 줄 우선.
 *  ② 남은 이체: 그 파일의 대량이체에 담긴 **다른 줄의 아직 지급 처리 안 된 항목** — 결과를 반영 전이어도 그 사람 몫이다.
 */
async function _claimTransfers(p, accounts, transfers) {
  if (!accounts.size) return { paid: [] };
  const { rows: paid } = await pool.query(
    `${ITEM_SELECT} WHERE i.status = 'paid' AND i.paid_at IS NOT NULL AND ${DIGITS_SQL('i.bank_account')} = ANY($1::text[])`,
    [[...accounts.keys()]]);
  const pairs = [];
  for (const item of paid) {
    const at = _ms(item.paidAt);
    const bankTimed = /^통장 확인/.test(item.resultStatus || '');
    for (const t of transfers) {
      if (t.acct !== item.acct || t.amount !== Number(item.amount)) continue;
      const diff = Math.abs(t.at - at);
      if (diff > SAME_TRANSFER_MS && !(bankTimed && _kstDay(t.at) === _kstDay(at))) continue;
      pairs.push({ diff, other: _isRow(item, p) ? 0 : 1, item, t });
    }
  }
  pairs.sort((a, b) => a.diff - b.diff || a.other - b.other || a.t.at - b.t.at || String(a.item.id).localeCompare(String(b.item.id)));
  for (const { item, t } of pairs) if (!t.claim && !item.used) { t.claim = item; item.used = true; }

  const batchIds = [...new Set(transfers.filter(t => !t.claim).flatMap(t => [...t.batchIds]))];
  if (batchIds.length) {
    const { rows: rest } = await pool.query(
      `${ITEM_SELECT} WHERE i.status <> 'paid' AND i.batch_id = ANY($1::uuid[]) AND ${DIGITS_SQL('i.bank_account')} = ANY($2::text[])
        ORDER BY i.created_at, i.id`, [batchIds, [...accounts.keys()]]);
    for (const t of transfers) {
      if (t.claim) continue;
      const item = rest.find(i => !i.used && !_isRow(i, p) && i.acct === t.acct && Number(i.amount) === t.amount && t.batchIds.has(String(i.batchId)));
      if (item) { t.claim = item; item.used = true; }
    }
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
async function _find(who) {
  const p = await _participant(who);
  const items = await _rowItems(p);
  const { accounts, prices } = await _baseAccount(p, items);
  const { transfers, unreadable } = await _fileTransfers(accounts);
  const { paid } = await _claimTransfers(p, accounts, transfers);

  const candidates = transfers.map(t => ({
    key: t.key, at: t.at, amount: t.amount, source: 'file', account: 'match', acct: t.acct,
    usedBy: t.claim && !_isRow(t.claim, p) ? t.claim.label : null,
  }));
  const own = paid.filter(i => !i.used && _isRow(i, p));
  for (const i of own) {
    candidates.push({ key: `item:${i.id}`, at: _ms(i.paidAt), amount: Number(i.amount), source: 'item', account: 'match', acct: i.acct, usedBy: null });
  }

  /* ★ 이 줄의 금액 = 상품값 ∪ 이 줄 항목 ∪ 다른 줄 몫이 아닌 파일·항목 이체. 통장은 이 금액만 찾고 목록도 이 금액만 낸다.
     다른 작업 몫의 금액까지 넣으면 금액만 같은 남의 이체가 「고를 수 있음」으로 섞인다(결정 550). */
  const lineAmounts = new Set([...prices, ...items.map(i => Number(i.amount)), ...candidates.filter(c => !c.usedBy).map(c => c.amount)]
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
      if (row) { row.taken = false; row.usedBy = i.label; }
    }
    for (const r of bankRows) {
      if (!r.taken) shown.push({ key: r.key, at: r.at, amount: r.amount, source: 'bank', account: 'unknown', acct: null, usedBy: r.usedBy || null });
    }
  }
  shown.sort((a, b) => a.at - b.at || a.key.localeCompare(b.key));

  const primary = accounts.size ? [...accounts.keys()][0] : '';
  const info = (primary && accounts.get(primary)) || { bankName: '', memo: '' };
  const person = { participantId: p.id, name: p.name, workLabel: p.workLabel, rowNo: p.rowIndex,
    bankName: info.bankName, accountTail: primary.slice(-4), transferMemo: info.memo };
  await _markRequested(p, person, shown);
  return { p, person, accounts, candidates: shown, hiddenCount, unreadable };   // 만들기도 화면에 낸 후보로만 판단한다
}

/** 살아 있는 회수 요청의 「중복 입금」으로 이미 쓴 이체를 표시한다(키 모양이 달라도 같은 이체면). */
async function _markRequested(p, person, candidates) {
  if (!candidates.length) return;
  const tails = [...new Set(candidates.map(c => (c.acct || '').slice(-4)).concat(person.accountTail).filter(Boolean))];
  const { rows } = await pool.query(
    `SELECT second_key AS key, second_paid_at AS at, second_amount AS amount, account_tail AS tail,
            reviewer_name AS name, participant_id AS "participantId"
       FROM payment_refund_requests
      WHERE status <> 'cancelled' AND (second_key = ANY($1::text[]) OR participant_id = $2 OR account_tail = ANY($3::text[]))`,
    [candidates.map(c => c.key), p.id, tails]);
  const rest = [];
  for (const r of rows) {
    const exact = candidates.find(c => c.key === r.key && !c.inRequest);
    if (exact) exact.inRequest = true; else rest.push(r);
  }
  for (const r of rest) {
    const at = _ms(r.at);
    const hit = candidates
      .filter(c => !c.inRequest && c.amount === Number(r.amount) && Math.abs(c.at - at) <= SAME_TRANSFER_MS)
      .filter(c => r.participantId === p.id || (r.name === person.name && r.tail === ((c.acct || '').slice(-4) || person.accountTail)))
      .sort((a, b) => Math.abs(a.at - at) - Math.abs(b.at - at))[0];
    if (hit) hit.inRequest = true;
  }
}

const _selectable = c => !c.usedBy && !c.inRequest;
const _reason = c => (c.usedBy ? `다른 지급에 나간 이체입니다(${c.usedBy})` : c.inRequest ? '이미 회수 요청에 쓴 이체입니다' : null);
const _outCandidate = c => ({ key: c.key, at: _iso(c.at), amount: c.amount, source: c.source, account: c.account,
  usedBy: c.usedBy, selectable: _selectable(c), reason: _reason(c) });

async function lookupTransfers(who = {}) {
  const found = await _find(who);
  const company = await getCompanyAccount();
  const { rows: existing } = await pool.query(
    `SELECT * FROM payment_refund_requests WHERE participant_id = $1 ORDER BY created_at DESC, id`, [found.p.id]);
  const { rows: sync } = await pool.query(`SELECT MIN(last_synced_at) AS at FROM payment_bank_sync WHERE last_ok`);
  const transfers = found.candidates.map(_outCandidate);
  const open = transfers.filter(t => t.selectable);
  const suggested = open.length === 2 && open[0].account === 'match' && open[0].at < open[1].at && open[0].amount === open[1].amount
    ? { firstKey: open[0].key, secondKey: open[1].key } : null;
  return { person: found.person, transfers, suggested, hiddenCount: found.hiddenCount, unreadableFiles: found.unreadable,
    bankSyncedAt: _iso(sync[0] && sync[0].at), existing: existing.map(r => _shape(r, company)) };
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
  if (second && second.inRequest) fail('already_requested', '이 이체는 이미 회수 요청을 만들었습니다.', 409);
  _refuseUnusable(first);
  if (first.account !== 'match') fail('first_not_matched', '처음 입금은 이 계좌로 나간 것이 확인된 이체여야 합니다.', 409);

  if (second) {
    _refuseUnusable(second);
    if (second.at <= first.at) fail('order_invalid', '중복 입금이 처음 입금보다 나중이어야 합니다.');
    if (second.amount !== first.amount) fail('amount_mismatch', '두 이체의 금액이 같아야 합니다.');
  } else {
    const at = _manualAt(manual.at);
    const amount = Number(manual.amount);
    if (at == null || !Number.isInteger(amount) || amount <= 0) fail('manual_invalid', '직접 적은 날짜·시각과 금액을 확인해 주세요.');
    if (at > Date.now()) fail('manual_future', '아직 오지 않은 시각입니다.');
    if (at < Date.now() - MANUAL_MAX_AGE_MS) fail('manual_too_old', '90일이 지난 이체는 직접 적을 수 없습니다.');
    if (at <= first.at) fail('manual_before_first', '중복 입금이 처음 입금보다 나중이어야 합니다.');
    if (amount !== first.amount) fail('manual_amount_mismatch', '금액이 처음 입금과 같아야 합니다.');
    // 목록에 있는 이체를 직접 적기로 우회하지 못하게 한다.
    const listed = found.candidates.find(c => c.amount === amount && Math.abs(c.at - at) <= SAME_TRANSFER_MS);
    if (listed) {
      if (listed.inRequest) fail('already_requested', '이 이체는 이미 회수 요청을 만들었습니다.', 409);
      _refuseUnusable(listed);
      fail('manual_in_list', '그 시각의 이체가 목록에 있습니다. 목록에서 골라 주세요.', 409);
    }
    second = { key: `manual:${found.p.id}:${manual.at}:${amount}`, at, amount, account: 'unknown' };
  }

  const byStaff = second.account !== 'match';
  if (byStaff && recipientConfirmed !== true) {
    fail('recipient_unconfirmed', '이 이체는 받는 분이 기록에 없습니다. 은행 앱에서 확인한 뒤 체크해 주세요.', 409);
  }

  const { p, person, accounts } = found;
  const info = accounts.get(first.acct) || { bankName: person.bankName, memo: person.transferMemo };
  const tail = String(first.acct || '').slice(-4);
  const client = await pool.connect();
  let row;
  try {
    await client.query('BEGIN');
    // 잠금 순서는 늘 참여자 → 계좌·금액(서로 기다려 멈추지 않게).
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`payment_refund:p:${p.id}`]);
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`payment_refund:t:${tail}:${second.amount}`]);
    // 같은 이체가 파일 키·통장 키·직접 적기처럼 다른 모양으로 다시 들어오는 것을 막는다.
    const { rows: dup } = await client.query(
      `SELECT 1 FROM payment_refund_requests
        WHERE status <> 'cancelled'
          AND (second_key = $1 OR (second_amount = $2
               AND second_paid_at BETWEEN $3::timestamptz - INTERVAL '2 minutes' AND $3::timestamptz + INTERVAL '2 minutes'
               AND (participant_id = $4 OR (account_tail = $5 AND reviewer_name = $6))))
        LIMIT 1`, [second.key, second.amount, _iso(second.at), p.id, tail, person.name]);
    if (dup.length) fail('already_requested', '이 이체는 이미 회수 요청을 만들었습니다.', 409);
    ({ rows: [row] } = await client.query(
      `INSERT INTO payment_refund_requests
         (token, participant_id, sheet_id, tab_name, row_index, reviewer_name, work_label, transfer_memo, bank_name, account_tail,
          first_key, first_paid_at, first_amount, second_key, second_paid_at, second_amount, amount,
          recipient_check, recipient_checked_by, recipient_checked_at, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::int,$16::int,$17::text,$18,
               CASE WHEN $17::text = 'staff' THEN NOW() END, $19)
       RETURNING *`,
      [crypto.randomBytes(24).toString('base64url'), p.id, p.sheetId, p.tabName, p.rowIndex, person.name, p.workLabel,
        info.memo, info.bankName, tail, first.key, _iso(first.at), first.amount, second.key, _iso(second.at), second.amount,
        byStaff ? 'staff' : 'bank', byStaff ? (by || '') : null, by || '']));
    await client.query('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* 이미 끊긴 연결 */ }
    if (e && e.code === '23505') fail('already_requested', '이 이체는 이미 회수 요청을 만들었습니다.', 409);
    throw e;
  } finally {
    client.release();
  }
  return { request: _shape(row, company) };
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
  if (request.accountTail) received.push(`받으신 계좌: ${[request.bankName, '끝자리', request.accountTail].filter(Boolean).join(' ')}`);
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

function _shape(row, company) {
  const request = {
    id: row.id, status: row.status, name: row.reviewer_name || '', workLabel: row.work_label || '', rowNo: row.row_index,
    bankName: row.bank_name || '', accountTail: row.account_tail || '', transferMemo: row.transfer_memo || '',
    first: { at: _iso(row.first_paid_at), amount: row.first_amount },
    second: { at: _iso(row.second_paid_at), amount: row.second_amount },
    amount: row.amount,
    recipientCheck: row.recipient_check, recipientCheckedBy: row.recipient_checked_by, recipientCheckedAt: _iso(row.recipient_checked_at),
    link: _linkOf(row.token),
    createdBy: row.created_by, createdAt: _iso(row.created_at),
    sentBy: row.sent_by, sentAt: _iso(row.sent_at),
    returnedBy: row.returned_by, returnedAt: _iso(row.returned_at),
    cancelledBy: row.cancelled_by, cancelledAt: _iso(row.cancelled_at), cancelReason: row.cancel_reason,
  };
  request.message = buildMessage(request, company, request.link);
  return request;
}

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
  return { request: _shape(rows[0], await getCompanyAccount()) };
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

const reopen = ({ id } = {}) => _move(id, ['returned'], `status = 'sent', returned_by = NULL, returned_at = NULL, returned_bank_key = NULL`);

/* ── 조회 ──────────────────────────────────────────────────── */
async function _returnCandidates(row) {
  if (!LIVE_WAITING.includes(row.status)) return [];
  const { rows } = await pool.query(
    `SELECT b.bank, b.tid, b.traded_at AS at, b.amount FROM payment_bank_rows b
      WHERE b.kind IN ('other_in','refund_in') AND b.amount = $1 AND b.traded_at > $2
        AND NOT EXISTS (SELECT 1 FROM payment_refund_requests r WHERE r.returned_bank_key = 'bank:' || b.bank || ':' || b.tid)
      ORDER BY b.traded_at DESC, b.tid LIMIT 10`, [row.amount, _iso(row.second_paid_at)]);
  return rows.map(r => ({ key: `bank:${r.bank}:${r.tid}`, at: _iso(r.at), amount: Number(r.amount), bank: r.bank }));
}

async function getRequest(id) {
  const row = await _load(id);
  return { request: _shape(row, await getCompanyAccount()), returnCandidates: await _returnCandidates(row) };
}

async function list({ status, limit } = {}) {
  const want = String(status || '');
  if (want && !STATUSES.includes(want)) fail('invalid_input', '알 수 없는 상태입니다.');
  const max = Math.min(Math.max(parseInt(limit, 10) || 200, 1), 200);
  const { rows } = await pool.query(
    `SELECT * FROM payment_refund_requests WHERE ($1::text = '' OR status = $1) ORDER BY created_at DESC, id LIMIT $2`, [want, max]);
  const { rows: [sum] } = await pool.query(
    `SELECT COUNT(*)::int AS count, COALESCE(SUM(amount), 0)::bigint AS amount
       FROM payment_refund_requests WHERE status = ANY($1::text[])`, [LIVE_WAITING]);
  const company = await getCompanyAccount();
  return { items: rows.map(r => _shape(r, company)), summary: { waitingCount: Number(sum.count), waitingAmount: Number(sum.amount) } };
}

/* ── 회사 계좌 ─────────────────────────────────────────────── */
async function getCompanyAccount() {
  const { rows } = await pool.query(`SELECT key, value FROM app_settings WHERE key = ANY($1::text[])`, [Object.values(COMPANY_KEYS)]);
  const map = new Map(rows.map(r => [r.key, String(r.value || '')]));
  return { bank: map.get(COMPANY_KEYS.bank) || '', account: map.get(COMPANY_KEYS.account) || '', holder: map.get(COMPANY_KEYS.holder) || '' };
}

async function saveCompanyAccount({ bank, account, holder, confirm } = {}) {
  if (confirm !== true) fail('confirm_required', '계좌를 확인한 뒤 저장해 주세요.');
  const b = String(bank || '').trim();
  const h = String(holder || '').trim();
  const a = String(account || '').replace(/[\s-]/g, '');
  if (!b || b.length > 40 || !h || h.length > 40 || !/^\d{10,16}$/.test(a)) {
    fail('invalid_account', '은행 이름, 계좌번호(숫자 10~16자리), 예금주를 확인해 주세요.');
  }
  await pool.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1,$2,NOW()), ($3,$4,NOW()), ($5,$6,NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [COMPANY_KEYS.bank, b, COMPANY_KEYS.account, a, COMPANY_KEYS.holder, h]);
  console.log(`[payment-refund] 회사 반환 계좌 저장 · 끝 ${a.slice(-4)}`);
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
  const out = {
    state, name: row.reviewer_name || '', workLabel: row.work_label || '', bankName: row.bank_name || '',
    accountTail: row.account_tail || '', transferMemo: row.transfer_memo || '',
    first: { at: _iso(row.first_paid_at), amount: row.first_amount },
    second: { at: _iso(row.second_paid_at), amount: row.second_amount },
    amount: row.amount, returnedAt: state === 'returned' ? _iso(row.returned_at) : null,
  };
  if (state === 'open') out.company = await getCompanyAccount();
  return out;
}

module.exports = {
  RefundError, lookupTransfers, createRequest, markSent, markReturned, cancel, reopen, getRequest, list,
  getCompanyAccount, saveCompanyAccount, publicView, buildMessage,
};
