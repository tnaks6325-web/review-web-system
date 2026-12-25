'use strict';
/**
 * accountBlock.service.js — 계좌 차단 (결정 523 · 사용자 확정 2026-12-23)
 *
 * 이름·전화번호를 바꿔 다시 가입한 사람을 **계좌번호**로 막는다.
 *   ① 막는 계좌 = 직원이 고른 계좌만(블랙리스트 등록자의 계좌를 자동으로 넣지 않는다)
 *   ② 참여 신청 = 「마감」으로 거절(차단 사실을 말하지 않는다 · 판정 실패는 통과 = fail-open)
 *   ③ 구매 제출 = 접수는 받고 **입금만 보류**(판정 실패는 던진다 = 돈은 fail-closed)
 *   ④ 차단 전에 접수된 주문은 보류하지 않는다
 *   ⑤ 예전에 그 계좌로 구매양식만 낸 사람도 「그 계좌를 쓰는 사람」이다
 * 비교는 숫자만(은행 이름은 사람마다 표기가 달라 쓰지 않는다).
 */
const { logger } = require('../utils/logger');
const { normalizeAccount } = require('../utils/bankCodes');

const _pool = () => require('../db/pool');
const DIGITS = col => `regexp_replace(COALESCE(${col}, ''), '[^0-9]', '', 'g')`;
const SUBS = r => `jsonb_array_elements(CASE WHEN jsonb_typeof(${r}.sub_accounts) = 'array' THEN ${r}.sub_accounts ELSE '[]'::jsonb END)`;
const PHONE8 = col => `right(${DIGITS(col)}, 8)`;
const MIN_LEN = 10, MAX_LEN = 16;      // 운영 등록 계좌는 10~15자리 — 짧은 오입력('1')을 막으면 엉뚱한 사람이 한꺼번에 걸린다
const LOOKUP_MAX = 10;
const ORDER_SEARCH_MIN = 6;            // 주문 계좌 부분일치는 6자리부터(주문은 건수가 많아 4자리면 무관한 사람이 섞인다)
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class AccountBlockError extends Error { constructor(m) { super(m); this.name = 'AccountBlockError'; } }

/* ── 그 계좌를 쓰는 사람 (본계정 · 타계정 · 구매양식) ───────────────────────── */
async function usersOf(db, accounts) {
  const out = new Map((accounts || []).map(a => [a, []]));
  if (!out.size) return out;
  const { rows } = await (db || _pool()).query(
    `/* account_block_users */
     WITH hit AS (
       SELECT r.id AS rid, ${DIGITS('r.bank_account')} AS acct, 'self' AS kind, NULL::text AS label, 0 AS n
         FROM reviewers r WHERE ${DIGITS('r.bank_account')} = ANY($1::text[])
       UNION ALL
       SELECT r.id, ${DIGITS("s.v->>'bankAccount'")}, 'sub', s.v->>'name', 0
         FROM reviewers r, LATERAL ${SUBS('r')} AS s(v) WHERE ${DIGITS("s.v->>'bankAccount'")} = ANY($1::text[])
       UNION ALL
       SELECT COALESCE(os.owner_reviewer_id, p.id), ${DIGITS('os.account')}, 'order', NULL, COUNT(*)::int
         FROM order_submissions os
         LEFT JOIN LATERAL (SELECT r.id FROM reviewers r WHERE os.owner_reviewer_id IS NULL AND r.phone8 = ${PHONE8('os.phone')} LIMIT 1) p ON TRUE
        WHERE os.deleted_at IS NULL AND ${DIGITS('os.account')} = ANY($1::text[])
          AND COALESCE(os.owner_reviewer_id, p.id) IS NOT NULL
        GROUP BY 1, 2
     )
     SELECT h.acct, h.kind, h.label, h.n, r.id::text AS id, r.name, r.phone, r.bank_name, r.registered_at,
            (SELECT MAX(o.submitted_at) FROM order_submissions o WHERE o.owner_reviewer_id = r.id AND o.deleted_at IS NULL) AS last_at,
            EXISTS (SELECT 1 FROM blacklist b WHERE ${PHONE8('b.phone')} = r.phone8) AS black
       FROM hit h JOIN reviewers r ON r.id = h.rid
      ORDER BY r.registered_at, r.id`, [[...out.keys()]]);
  for (const x of rows) {
    const list = out.get(x.acct); if (!list) continue;
    let u = list.find(v => v.id === x.id);
    if (!u) {
      u = { id: x.id, name: x.name || '', phone: x.phone || '', registeredAt: x.registered_at, lastAt: x.last_at, black: x.black === true, where: [] };
      list.push(u);
    }
    u.where.push(x.kind === 'self' ? '본계정' : x.kind === 'sub' ? `타계정 ${x.label || ''}`.trim() : `구매양식 ${x.n}건`);
  }
  return out;
}

async function _bankNames(db, accounts) {
  const out = new Map();
  if (!accounts.length) return out;
  const { rows } = await db.query(
    `/* account_block_banks */
     SELECT acct, bank FROM (
       SELECT ${DIGITS('bank_account')} AS acct, bank_name AS bank, 1 AS o FROM reviewers WHERE ${DIGITS('bank_account')} = ANY($1::text[])
       UNION ALL SELECT ${DIGITS("s.v->>'bankAccount'")}, s.v->>'bankName', 2 FROM reviewers r, LATERAL ${SUBS('r')} AS s(v) WHERE ${DIGITS("s.v->>'bankAccount'")} = ANY($1::text[])
       UNION ALL SELECT ${DIGITS('account')}, bank, 3 FROM order_submissions WHERE deleted_at IS NULL AND ${DIGITS('account')} = ANY($1::text[])
     ) x WHERE COALESCE(btrim(bank), '') <> '' ORDER BY o`, [accounts]);
  for (const r of rows) if (!out.has(r.acct)) out.set(r.acct, String(r.bank).trim());
  return out;
}

async function _activeBlocks(db, accounts) {
  const { rows } = await db.query(
    `/* account_blocks_active */
     SELECT b.id::text AS id, b.account_digits, b.bank_name, b.reason, b.created_by, b.created_at,
            COALESCE((SELECT array_agg(a.reviewer_id::text) FROM account_block_allows a WHERE a.block_id = b.id), '{}') AS allow
       FROM account_blocks b
      WHERE b.released_at IS NULL AND ($1::text[] IS NULL OR b.account_digits = ANY($1::text[]))
      ORDER BY b.created_at DESC`, [accounts || null]);
  return rows;
}
const _blockView = b => b ? { id: b.id, reason: b.reason, by: b.created_by, at: b.created_at, allow: b.allow || [] } : null;

async function _views(db, accounts) {
  const blocks = new Map((await _activeBlocks(db, accounts)).map(b => [b.account_digits, b]));
  const [users, banks, holds] = [await usersOf(db, accounts), await _bankNames(db, accounts), blocks.size ? await listHolds(db) : []];
  return accounts.map(a => {
    const b = blocks.get(a) || null;
    return { account: a, bank: (b && b.bank_name) || banks.get(a) || '', users: users.get(a) || [], block: _blockView(b),
      held: b ? holds.filter(h => h.blockId === b.id && h.payer !== 'advertiser').length : 0 };
  });
}

/* ── 조회 ─────────────────────────────────────────────────────────────── */
async function list(db = _pool()) {
  return _views(db, (await _activeBlocks(db, null)).map(b => b.account_digits));
}
async function one(account, db = _pool()) {
  const a = normalizeAccount(account);
  if (!a) throw new AccountBlockError('계좌번호를 확인해 주세요.');
  return (await _views(db, [a]))[0];
}
/** 등록리뷰어DB 검색어 → 관련 계좌. 숫자 = 계좌·전화 부분일치(4자리부터) · 글자 = 이름. 많으면 개수만 돌려준다. */
async function lookup(q, db = _pool()) {
  const term = String(q || '').trim();
  const d = /[^\d\s-]/.test(term) ? '' : normalizeAccount(term);
  if (d ? d.length < 4 : term.replace(/[\d\s-]/g, '').length < 1 || term.length < 2) return { items: [], total: 0 };
  const like = '%' + (d || term.replace(/[\\%_]/g, '\\$&')) + '%';
  const { rows } = d
    ? await db.query(
      `/* account_block_lookup */
       SELECT acct FROM (
         SELECT ${DIGITS('bank_account')} AS acct FROM reviewers WHERE ${DIGITS('bank_account')} LIKE $1 OR ${DIGITS('phone')} LIKE $1
         UNION SELECT ${DIGITS("s.v->>'bankAccount'")} FROM reviewers r, LATERAL ${SUBS('r')} AS s(v)
          WHERE ${DIGITS("s.v->>'bankAccount'")} LIKE $1 OR ${DIGITS('r.phone')} LIKE $1
         UNION SELECT ${DIGITS('account')} FROM order_submissions WHERE $2::bool AND deleted_at IS NULL AND ${DIGITS('account')} LIKE $1
       ) x WHERE length(acct) BETWEEN ${MIN_LEN} AND ${MAX_LEN} ORDER BY acct`, [like, d.length >= ORDER_SEARCH_MIN])
    : await db.query(
      `/* account_block_lookup */
       SELECT DISTINCT acct FROM (
         SELECT ${DIGITS('a.v')} AS acct
           FROM reviewers r,
                LATERAL (SELECT r.bank_account AS v UNION ALL SELECT s.v->>'bankAccount' FROM ${SUBS('r')} AS s(v)) a
          WHERE r.name ILIKE $1 OR EXISTS (SELECT 1 FROM ${SUBS('r')} AS t(v) WHERE COALESCE(t.v->>'name', '') ILIKE $1)
       ) x WHERE length(acct) BETWEEN ${MIN_LEN} AND ${MAX_LEN} ORDER BY acct`, [like]);
  const accts = rows.map(r => r.acct);
  return { items: accts.length > LOOKUP_MAX ? [] : await _views(db, accts), total: accts.length };
}
/** 목록 행 표시용 — 차단된 계좌만 돌려준다. */
async function blockedAmong(accounts, db = _pool()) {
  const a = [...new Set((accounts || []).map(normalizeAccount).filter(Boolean))];
  return new Set(a.length ? (await _activeBlocks(db, a)).map(b => b.account_digits) : []);
}

/* ── 등록 · 해제 · 한 건 결정 ─────────────────────────────────────────────── */
async function _tx(fn) {
  const c = await _pool().connect();
  try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
  catch (e) { try { await c.query('ROLLBACK'); } catch (_) { /* noop */ } throw e; }
  finally { c.release(); }
}
async function save({ account, reason, allow, by }) {
  const a = normalizeAccount(account), why = String(reason || '').trim().slice(0, 200), who = String(by || '').slice(0, 100);
  if (a.length < MIN_LEN || a.length > MAX_LEN) throw new AccountBlockError('계좌번호를 확인해 주세요.');
  if (!why) throw new AccountBlockError('차단 사유를 적어 주세요.');
  await _tx(async c => {
    await c.query(`SELECT pg_advisory_xact_lock(hashtext('account_blocks'), hashtext($1))`, [a]);
    const users = (await usersOf(c, [a])).get(a);
    const ids = [...new Set((Array.isArray(allow) ? allow : []).map(String))].filter(x => UUID.test(x) && users.some(u => u.id === x));
    const cur = (await _activeBlocks(c, [a]))[0];
    let id;
    if (cur) {
      id = cur.id;
      await c.query('UPDATE account_blocks SET reason = $2, updated_by = $3, updated_at = NOW() WHERE id = $1', [id, why, who]);
      await c.query('DELETE FROM account_block_allows WHERE block_id = $1 AND NOT (reviewer_id::text = ANY($2::text[]))', [id, ids]);
    } else {
      const bank = (await _bankNames(c, [a])).get(a) || '';
      id = (await c.query(`INSERT INTO account_blocks (account_digits, bank_name, reason, created_by) VALUES ($1, $2, $3, $4) RETURNING id::text AS id`, [a, bank, why, who])).rows[0].id;
    }
    if (ids.length) await c.query(
      `INSERT INTO account_block_allows (block_id, reviewer_id, created_by) SELECT $1, x::uuid, $3 FROM unnest($2::text[]) x ON CONFLICT DO NOTHING`, [id, ids, who]);
  });
  return one(a);
}
async function release({ account, by }) {
  const a = normalizeAccount(account);
  return _tx(async c => {
    await c.query(`SELECT pg_advisory_xact_lock(hashtext('account_blocks'), hashtext($1))`, [a]);
    const cur = (await _activeBlocks(c, [a]))[0];
    if (!cur) return { released: 0 };
    const held = (await listHolds(c)).filter(h => h.blockId === cur.id && h.payer !== 'advertiser').length;
    await c.query('UPDATE account_blocks SET released_at = NOW(), released_by = $2 WHERE id = $1', [cur.id, String(by || '').slice(0, 100)]);
    return { released: held };
  });
}
async function decide({ blockId, targetKey, decision, by }, db = _pool()) {
  const m = /^([op]):(.+)$/.exec(String(targetKey || ''));
  if (!/^\d+$/.test(String(blockId || '')) || !m || !UUID.test(m[2]) || !['allow', 'keep'].includes(decision)) throw new AccountBlockError('요청을 확인해 주세요.');
  const { rowCount } = await db.query(
    `INSERT INTO account_block_decisions (block_id, target_key, decision, decided_by)
     SELECT b.id, $2, $3, $4 FROM account_blocks b
      WHERE b.id = $1 AND b.released_at IS NULL
        AND EXISTS (SELECT 1 FROM ${m[1] === 'o' ? 'order_submissions' : 'campaign_participants'} t WHERE t.id = $5::uuid AND t.deleted_at IS NULL)
     ON CONFLICT (block_id, target_key) DO UPDATE SET decision = EXCLUDED.decision, decided_by = EXCLUDED.decided_by, decided_at = NOW()`,
    [String(blockId), `${m[1]}:${m[2]}`, decision, String(by || '').slice(0, 100), m[2]]);
  if (!rowCount) throw new AccountBlockError('이미 해제된 차단이거나 삭제된 주문입니다. 새로고침해 주세요.');
}

/* ── 참여 신청 판정 ───────────────────────────────────────────────────────
   그 사람이 쓰는 계좌(본계정·타계정·예전 구매양식) 중 하나라도 차단이고, 허용한 사람이 아니면 true.
   ★ 직원이 그 공고에 직접 허용한 사람(campaign_reviewer_gates allow)은 덮지 않는다. */
async function applyBlocked(db, { campaignId, reviewer }) {
  const { rows } = await db.query(
    `/* account_block_apply */
     SELECT 1 FROM account_blocks b
      WHERE b.released_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM account_block_allows a WHERE a.block_id = b.id AND a.reviewer_id = $1::uuid)
        AND NOT EXISTS (SELECT 1 FROM campaign_reviewer_gates g WHERE g.campaign_id = $3 AND g.phone8 = $2 AND g.mode = 'allow' AND g.released_at IS NULL)
        AND (EXISTS (SELECT 1 FROM reviewers r WHERE r.id = $1::uuid AND (${DIGITS('r.bank_account')} = b.account_digits
                       OR EXISTS (SELECT 1 FROM ${SUBS('r')} AS s(v) WHERE ${DIGITS("s.v->>'bankAccount'")} = b.account_digits)))
          OR EXISTS (SELECT 1 FROM order_submissions os WHERE os.deleted_at IS NULL AND ${DIGITS('os.account')} = b.account_digits
                       AND (os.owner_reviewer_id = $1::uuid OR (os.owner_reviewer_id IS NULL AND ${PHONE8('os.phone')} = $2))))
      LIMIT 1`, [reviewer.id, reviewer.phone8, campaignId]);
  return rows.length > 0;
}

/* ── 입금 보류 판정 (단일 출처) ─────────────────────────────────────────────
   rows = [{ sheetId, tabName, rowIndex, bankAccount(실제로 보낼 계좌), ownerReviewerId? }]
   → Map(rowKey → { blockId, targetKey, reason, by, at, submittedAt, decision, decidedBy, decidedAt }) · 보류할 줄만
   ★ 읽기 실패는 던진다(입금 목록이 안 뜬다 = fail-closed). 차단 계좌가 없으면 조회 1번으로 끝난다. */
const rowKey = (s, t, r) => `${s}\u0000${t}\u0000${Number(r)}`;
const _held = (block, { submittedAt, ownerId, decision }) =>
  !(submittedAt && new Date(submittedAt).getTime() < new Date(block.created_at).getTime())
  && !(ownerId && (block.allow || []).includes(String(ownerId))) && decision !== 'allow';
async function holdMap(db, rows) {
  const out = new Map();
  const want = (rows || []).map(r => ({ ...r, acct: normalizeAccount(r.bankAccount) })).filter(r => r.acct && Number.isFinite(Number(r.rowIndex)));
  if (!want.length) return out;
  const q = db || _pool();
  const blocks = new Map((await _activeBlocks(q, [...new Set(want.map(r => r.acct))])).map(b => [b.account_digits, b]));
  const cand = want.filter(r => blocks.has(r.acct));
  if (!cand.length) return out;
  const { rows: src } = await q.query(
    `/* account_block_rows */
     SELECT t.s, t.t, t.r, COALESCE('o:' || os.id::text, 'p:' || cp.id::text) AS key,
            COALESCE(os.submitted_at, cp.first_seen_at) AS submitted_at, COALESCE(os.owner_reviewer_id, cp.owner_reviewer_id)::text AS owner_id
       FROM unnest($1::text[], $2::text[], $3::int[]) AS t(s, t, r)
       JOIN campaign_participants cp ON cp.sheet_id = t.s AND cp.tab_name = t.t AND cp.seq = t.r AND cp.deleted_at IS NULL AND cp.active = TRUE
       LEFT JOIN order_submissions os ON os.id = cp.order_submission_id AND os.deleted_at IS NULL`,
    [cand.map(r => r.sheetId), cand.map(r => r.tabName), cand.map(r => Number(r.rowIndex))]);
  const byRow = new Map(src.map(x => [rowKey(x.s, x.t, x.r), x]));
  const { rows: dec } = await q.query(
    `/* account_block_decisions */ SELECT block_id::text AS block_id, target_key, decision, decided_by, decided_at
       FROM account_block_decisions WHERE target_key = ANY($1::text[])`, [src.map(x => x.key)]);
  for (const r of cand) {
    const k = rowKey(r.sheetId, r.tabName, r.rowIndex), b = blocks.get(r.acct), x = byRow.get(k) || {};
    const d = dec.find(v => v.block_id === b.id && v.target_key === x.key) || {};
    if (!_held(b, { submittedAt: x.submitted_at, ownerId: x.owner_id || r.ownerReviewerId, decision: d.decision })) continue;
    out.set(k, { blockId: b.id, targetKey: x.key || null, reason: b.reason, by: b.created_by, at: b.created_at,
      submittedAt: x.submitted_at || null, decision: d.decision || null, decidedBy: d.decided_by || '', decidedAt: d.decided_at || null });
  }
  return out;
}

/* ── 홈 알림 재료 — 차단 뒤에 그 계좌로 들어온 구매양식(아직 입금 허용 안 한 것) ───────────────── */
async function listHolds(db = _pool()) {
  const { rows } = await db.query(
    `/* account_block_holds */
     SELECT b.id::text AS block_id, b.reason, b.created_by, b.created_at,
            os.id::text AS order_id, os.recipient, os.orderer, os.phone, os.account, os.bank, os.depositor, os.price, os.submitted_at,
            COALESCE(cp.sheet_id, rc.linked_sheet_id, os.sheet_id) AS sheet_id, COALESCE(cp.tab_name, rc.linked_tab_name, os.tab_name) AS tab_name,
            r.name AS owner_name, r.phone AS owner_phone, d.decision, d.decided_by, d.decided_at
       FROM account_blocks b
       JOIN order_submissions os ON os.deleted_at IS NULL AND ${DIGITS('os.account')} = b.account_digits AND os.submitted_at >= b.created_at
       LEFT JOIN LATERAL (SELECT p.sheet_id, p.tab_name, p.owner_reviewer_id FROM campaign_participants p
                           WHERE p.order_submission_id = os.id AND p.deleted_at IS NULL AND p.active = TRUE LIMIT 1) cp ON TRUE
       LEFT JOIN recruit_campaigns rc ON os.sheet_id = 'campaign:' || rc.id::text
       LEFT JOIN reviewers r ON r.id = COALESCE(os.owner_reviewer_id, cp.owner_reviewer_id)
       LEFT JOIN account_block_decisions d ON d.block_id = b.id AND d.target_key = 'o:' || os.id::text
      WHERE b.released_at IS NULL AND COALESCE(d.decision, '') <> 'allow'
        AND NOT EXISTS (SELECT 1 FROM account_block_allows a WHERE a.block_id = b.id AND a.reviewer_id = r.id)
      ORDER BY os.submitted_at DESC`);   // 개수를 자르지 않는다 — 잘린 옛 알림은 다시 볼 길이 없고 보류 건수도 틀린다(차단 뒤 접수분만이라 많지 않다)
  if (!rows.length) return [];
  const sheets = [...new Set(rows.map(r => r.sheet_id))], tabs = [...new Set(rows.map(r => r.tab_name))];
  let meta = { campMap: {}, tabMap: {} }, paid = new Set();
  try {   // 이름·담당자·입금 주체는 표시용 — 못 읽어도 알림은 뜬다(보류 판정과 무관)
    const pay = require('./payment.service');
    meta = await pay.loadWorkPayoutMeta(db, sheets, tabs);
    const adv = await pay._classifyAdvertiserPayout(rows.map(r => r.sheet_id + '||' + r.tab_name), meta.campMap, meta.tabMap);
    if (adv) paid = adv.paid;
  } catch (e) { logger.warn('[accountBlock] 알림 작업 정보 조회 실패(표시만 생략): ' + e.message); }
  return rows.map(r => {
    const key = r.sheet_id + '||' + r.tab_name, tab = meta.tabMap[key] || {};
    return { blockId: r.block_id, targetKey: 'o:' + r.order_id, name: r.owner_name || r.recipient || r.orderer || '', phone: r.owner_phone || r.phone || '',
      work: tab.label || r.tab_name || '', manager: tab.manager || '', bank: r.bank || '', account: normalizeAccount(r.account), holder: r.depositor || '',
      price: Number(String(r.price || '').replace(/[^0-9]/g, '')) || 0, submittedAt: r.submitted_at, payer: paid.has(key) ? 'advertiser' : 'ours',
      reason: r.reason, by: r.created_by, at: r.created_at, decision: r.decision || null, decidedBy: r.decided_by || '', decidedAt: r.decided_at || null };
  });
}

module.exports = { AccountBlockError, usersOf, list, one, lookup, blockedAmong, save, release, decide, applyBlocked, holdMap, rowKey, listHolds, ORDER_SEARCH_MIN };
