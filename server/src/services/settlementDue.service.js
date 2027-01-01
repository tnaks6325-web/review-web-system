'use strict';

/**
 * 광고주 화면 입금기한 — 읽기 재료·판정과 「입금기한 창」 읽기/저장(결정 570 · migration 264).
 *
 * ★ 네 읽기 경로(업체관리 · 광고주 화면 · 작업보드 정산 칸 · 직원 홈)는 dueForContracts 하나를 탄다 — 같은 계약에 같은 날짜.
 *   날짜 규칙은 utils/settlementDue, 「누가 볼 수 있나」(모드 목록)는 호출부가 정해 넘긴다.
 * ★ 단위 = 계약(sales_id). 기준 = 직원이 넣은 수량 확정일(작업 시작일은 판정에 쓰지 않는다).
 *   날짜는 저장하지 않고 읽을 때 업체 약속일로 계산한다 — 약속일을 바꾸면 이미 확정한 계약도 함께 바뀐다.
 * ★ 읽기 경로는 {dueDate, dueState, dueSource} 만 돌려준다 — 확정일·확정 가능 여부·확정한 사람·설정값은 창(내부인)에만.
 * ★ 읽기 경로의 조회 실패 = 기한만 빠진다(fail-soft). 창 읽기·저장은 실패를 그대로 올린다(빈 값으로 보고 덮어쓰지 않게).
 * ★ trackB.service 는 함수 안에서 부른다(그쪽이 이 파일을 먼저 부른다 — 순환 참조).
 */
const { logger } = require('../utils/logger');
const { kstToday } = require('../utils/blogPurchaseDate');
const { isYmd, isPayFirst, isPaySecond, autoDueDate, resolveDue, isReady } = require('../utils/settlementDue');

const MODES = ['off', 'staff', 'on'];
const INTERNAL_MODES = ['staff', 'on'];
const ADVERTISER_MODES = ['on'];
const MAX_CHANGES = 200;
const CHANGE_KEYS = { confirmedOn: '확정일', dueDate: '입금일' };
const NO_PREF = { mode: 'off', payFirst: 0, paySecond: 15 };

let _pool;
function getPool() { if (!_pool) _pool = require('../db/pool'); return _pool; }
function __setPoolForTest(p) { _pool = p || null; }
const _trackB = () => require('./trackB.service');
const _tabKey = (sheetId, tabName) => sheetId + '\t' + tabName;

/* 기한을 말할 수 있는 계약인가 — 다 냄 · 계약 조회 실패 · 총비용 모름이면 말하지 않는다(모르는 것을 「지남」이라 하지 않는다).
   견적 조회에 실패하면 총비용은 계약금액 폴백이거나 옛 견적이다 — 그 사이 견적이 낮아졌으면 다 낸 계약이 「지남」이 된다. */
function _totalKnown(row) { return !row.quoteLookupFailed && Number(row.totalCost) > 0; }
function _fullyPaid(row) { return Number(row.totalCost) > 0 && Number(row.paidAmount || 0) >= Number(row.totalCost); }
/* 계약 조회가 실패해 옛 값을 쓰는 중(salesLookupFailed)이면 그 사이 입금됐을 수 있어 기한을 말하지 않는다. */
function _payable(row) { return !!row.salesId && !row.proxyDown && !row.salesLookupFailed && _totalKnown(row) && !_fullyPaid(row); }

async function _prefsBy(db, advertiserIds) {
  const { rows } = await db.query(
    `SELECT advertiser_id AS "advertiserId", due_mode AS mode, due_pay_first AS "payFirst", due_pay_second AS "paySecond"
       FROM trackb_advertiser_prefs WHERE advertiser_id = ANY($1::text[])`, [advertiserIds]);
  return new Map(rows.map(r => [r.advertiserId, r]));
}

/** 계약 → 직원이 넣은 것 {confirmedOn, override}. 아무것도 없는 계약은 Map 에 없다. */
async function _dueRows(db, salesIds) {
  if (!salesIds.length) return new Map();
  const { rows } = await db.query(
    `SELECT sales_id AS "salesId", confirmed_on::text AS "confirmedOn", due_date::text AS override
       FROM trackb_settlement_due WHERE sales_id = ANY($1::text[])`, [salesIds]);
  return new Map(rows.map(r => [r.salesId, r]));
}

/**
 * 읽기 경로 단일 출처. rows = [{salesId, advertiserId(소유 업체), totalCost, paidAmount, proxyDown, salesLookupFailed, quote, quoteLookupFailed}].
 * → 같은 길이의 배열: {dueDate, dueState, dueSource} | null. 업체·계약 수와 관계없이 질의는 최대 2번.
 * modes = 이 화면에 기한을 보여 줄 업체 설정 값. 빈 배열이면 아무것도 묻지 않는다.
 */
async function dueForContracts(db, rows, { modes = INTERNAL_MODES, today = kstToday() } = {}) {
  const none = rows.map(() => null);
  try {
    const live = rows.filter(r => r.advertiserId && _payable(r));
    if (!modes.length || !live.length) return none;
    const prefs = await _prefsBy(db, [...new Set(live.map(r => String(r.advertiserId)))]);
    const prefOf = (r) => prefs.get(String(r.advertiserId)) || NO_PREF;
    const shown = new Set(live.filter(r => modes.includes(prefOf(r).mode)));
    if (!shown.size) return none;
    const stored = await _dueRows(db, [...new Set([...shown].map(r => r.salesId))]);
    return rows.map(r => {
      if (!shown.has(r)) return null;
      const { override, confirmedOn } = stored.get(r.salesId) || {};
      const { payFirst, paySecond } = prefOf(r);
      return resolveDue({ override, confirmedOn, payFirst, paySecond, today });
    });
  } catch (e) {
    logger.warn(`[settlementDue] 입금기한 조회 실패 — 기한만 빼고 보여줍니다: ${e.message}`);
    return none;
  }
}

/* ── 「업체관리 › 입금기한」 창 ─────────────────────────────── */

const _canChangeMode = (role) => role === 'master' || role === 'admin';
const _fail = (code, error) => ({ ok: false, code, error });
// 빈 값은 뒤로
const _cmp = (a, b) => (a === b ? 0 : !a ? 1 : !b ? -1 : a < b ? -1 : 1);
const _start = (tab) => (tab.woStartDate ? String(tab.woStartDate).slice(0, 10) : null);
const _label = (tab) => tab.displayName || tab.tabName;
// 여러 작업의 수 합계 — 하나라도 모르면 모른다
const _sum = (list, key) => (list.every(r => r[key] != null) ? list.reduce((n, r) => n + r[key], 0) : null);
// 확정할 만한데 확정 전 → 확정 전 → 확정됨
const _group = (item) => (item.confirmedOn ? 2 : item.ready ? 0 : 1);

/** 계약 → 그 계약을 쓰는 작업 수(업체를 가리지 않는다). */
async function _linkCounts(db, salesIds) {
  if (!salesIds.length) return new Map();
  const { rows } = await db.query(
    `SELECT sales_id AS "salesId", COUNT(*)::int AS n FROM trackb_settlement_links
      WHERE deleted_at IS NULL AND sales_id = ANY($1::text[]) GROUP BY sales_id`, [salesIds]);
  return new Map(rows.map(r => [r.salesId, r.n]));
}

async function getAdvertiserDue({ advertiserId, role, tabs = null } = {}) {
  if (!advertiserId) return _fail(400, '업체를 골라 주세요.');
  const db = getPool();
  const pref = (await _prefsBy(db, [advertiserId])).get(advertiserId) || NO_PREF;
  const linked = await _trackB().linkedSettlementRows({ advertiserId, tabs, withInvoices: false });
  // 계약당 한 줄 — 이 업체 작업 중 시작일이 가장 이른 작업이 대표(첫 번째).
  const bySales = new Map();
  for (const row of linked.slice().sort((a, b) => _cmp(_start(a.tab), _start(b.tab)) || _label(a.tab).localeCompare(_label(b.tab), 'ko'))) {
    if (!bySales.has(row.salesId)) bySales.set(row.salesId, []);
    bySales.get(row.salesId).push(row);
  }
  const salesIds = [...bySales.keys()];
  const stored = await _dueRows(db, salesIds);
  const links = await _linkCounts(db, salesIds);
  const today = kstToday();
  const items = [];
  let proxyDownCount = 0;
  for (const [salesId, works] of bySales) {
    const row = works[0];
    if (row.proxyDown) { proxyDownCount++; continue; }
    const known = _totalKnown(row);
    if (known && _fullyPaid(row)) continue;
    const { override = null, confirmedOn = null } = stored.get(salesId) || {};
    const now = resolveDue({ override, confirmedOn, payFirst: pref.payFirst, paySecond: pref.paySecond, today });
    const shared = links.get(salesId) || works.length;
    items.push({
      sheetId: row.tab.sheetId, tabName: row.tab.tabName, displayName: row.tab.displayName || '', startDate: _start(row.tab),
      target: _sum(works, 'target'), filled: _sum(works, 'filled'), submitted: _sum(works, 'submitted'),
      // 작업마다 각각 확정할 만해야 한다(합계로 메우지 않는다). 이 업체 밖 작업도 쓰는 계약은 여기서 알 수 없어 false.
      ready: shared <= works.length && works.every(isReady),
      confirmedOn,
      totalCost: known ? row.totalCost : null,
      rest: known ? Math.max(row.totalCost - Number(row.paidAmount || 0), 0) : null,
      // 총비용을 모르거나 계약 조회가 실패한(옛 값) 계약은 상태(여유·지남)를 말하지 않는다. 직원이 저장한 것은 사라진 것처럼 보이지 않게 날짜는 싣는다.
      dueDate: now ? now.dueDate : null, dueState: now && known && !row.salesLookupFailed ? now.dueState : null, dueSource: now ? now.dueSource : null,
      autoDate: autoDueDate(confirmedOn, pref),
      sharedTabCount: shared,
    });
  }
  items.sort((a, b) => _group(a) - _group(b)
    || (_group(a) === 2 ? _cmp(a.dueDate, b.dueDate) : 0)
    || _cmp(a.startDate, b.startDate) || _label(a).localeCompare(_label(b), 'ko'));
  return { ok: true, mode: pref.mode, payFirst: pref.payFirst, paySecond: pref.paySecond, canChangeMode: _canChangeMode(role), items, proxyDownCount };
}

/* 한 계약의 확정일·지정일 저장. patch 에 있는 키만 바꾼다(null = 지우기). 둘 다 비게 되면 행을 지운다. */
async function _saveDueRow(client, salesId, patch, who) {
  const hasConfirm = patch.confirmedOn !== undefined, hasDue = patch.dueDate !== undefined;
  const confirmedOn = patch.confirmedOn || null, dueDate = patch.dueDate || null;
  // 「지우면 둘 다 비는가」를 보고 지우는 사이에 다른 저장이 끼지 않게.
  await client.query('SELECT 1 FROM trackb_settlement_due WHERE sales_id = $1 FOR UPDATE', [salesId]);
  if (confirmedOn || dueDate) {
    await client.query(
      `INSERT INTO trackb_settlement_due AS t (sales_id, confirmed_on, confirmed_by, due_date, set_by, set_at)
       VALUES ($1, $2::date, $3, $4::date, $5, NOW())
       ON CONFLICT (sales_id) DO UPDATE SET
         confirmed_on = CASE WHEN $6::boolean THEN $2::date ELSE t.confirmed_on END,
         confirmed_by = CASE WHEN $6::boolean THEN $3 ELSE t.confirmed_by END,
         due_date = CASE WHEN $7::boolean THEN $4::date ELSE t.due_date END,
         set_by = CASE WHEN $7::boolean THEN $5 ELSE t.set_by END,
         set_at = CASE WHEN $7::boolean THEN NOW() ELSE t.set_at END`,
      [salesId, confirmedOn, confirmedOn ? who : '', dueDate, dueDate ? who : '', hasConfirm, hasDue]);
    return;
  }
  // 여기부터는 지우기만.
  await client.query(
    `DELETE FROM trackb_settlement_due
      WHERE sales_id = $1 AND ($2::boolean OR confirmed_on IS NULL) AND ($3::boolean OR due_date IS NULL)`,
    [salesId, hasConfirm, hasDue]);
  await client.query(
    `UPDATE trackb_settlement_due SET
       confirmed_on = CASE WHEN $2::boolean THEN NULL ELSE confirmed_on END,
       confirmed_by = CASE WHEN $2::boolean THEN '' ELSE confirmed_by END,
       due_date = CASE WHEN $3::boolean THEN NULL ELSE due_date END,
       set_by = CASE WHEN $3::boolean THEN '' ELSE set_by END,
       set_at = CASE WHEN $3::boolean THEN NOW() ELSE set_at END
     WHERE sales_id = $1`,
    [salesId, hasConfirm, hasDue]);
}

async function saveAdvertiserDue({ advertiserId, role, mode, payFirst, paySecond, changes, by = '' } = {}) {
  if (!advertiserId || typeof advertiserId !== 'string') return _fail(400, '업체를 골라 주세요.');
  const setMode = mode !== undefined, setFirst = payFirst !== undefined, setSecond = paySecond !== undefined;
  const setPref = setMode || setFirst || setSecond;
  if (setPref && !_canChangeMode(role)) return _fail(403, '보여주는 방식과 입금일 설정은 관리자만 바꿀 수 있습니다.');
  if (setMode && !MODES.includes(mode)) return _fail(400, '보여주는 방식을 다시 골라 주세요.');
  if (setFirst && !isPayFirst(payFirst)) return _fail(400, '15일 청구분의 입금일을 다시 골라 주세요.');
  if (setSecond && !isPaySecond(paySecond)) return _fail(400, '말일 청구분의 입금일을 다시 골라 주세요.');
  const list = changes === undefined || changes === null ? [] : changes;
  if (!Array.isArray(list)) return _fail(400, '바꿀 내용을 읽지 못했습니다. 화면을 새로고침해 주세요.');
  if (list.length > MAX_CHANGES) return _fail(400, `한 번에 ${MAX_CHANGES}건까지만 저장할 수 있습니다.`);
  const today = kstToday();
  for (const c of list) {
    if (!c || typeof c.sheetId !== 'string' || !c.sheetId || typeof c.tabName !== 'string' || !c.tabName)
      return _fail(400, '어느 작업인지 알 수 없는 줄이 있습니다. 화면을 새로고침해 주세요.');
    const sent = Object.keys(CHANGE_KEYS).filter(k => c[k] !== undefined);
    if (!sent.length) return _fail(400, `「${c.tabName}」에서 무엇을 바꿀지 알 수 없습니다. 화면을 새로고침해 주세요.`);
    for (const k of sent) if (c[k] !== null && !isYmd(c[k])) return _fail(400, `「${c.tabName}」의 ${CHANGE_KEYS[k]}을 다시 골라 주세요.`);
    if (c.confirmedOn && c.confirmedOn > today) return _fail(400, `「${c.tabName}」의 확정일은 오늘보다 뒤로 넣을 수 없습니다.`);
  }

  // 모든 줄을 먼저 확인한다 — 하나라도 어긋나면 아무것도 저장하지 않는다.
  let tabs = null;
  const bySales = new Map();   // salesId → {confirmedOn?, dueDate?} (보낸 키만)
  if (list.length) {
    tabs = (await _trackB().ownedTabsForAdvertiser({ advertiserId })).rows;
    const salesOf = new Map(tabs.filter(t => t.salesId).map(t => [_tabKey(t.sheetId, t.tabName), t.salesId]));
    for (const c of list) {
      const salesId = salesOf.get(_tabKey(c.sheetId, c.tabName));
      if (!salesId) return _fail(400, `「${c.tabName}」은(는) 이 업체의 계약이 연결된 작업이 아닙니다. 화면을 새로고침해 주세요.`);
      const patch = bySales.get(salesId) || {};
      for (const k of Object.keys(CHANGE_KEYS)) {
        if (c[k] === undefined) continue;
        if (patch[k] !== undefined && patch[k] !== c[k])
          return _fail(400, `「${c.tabName}」은(는) 같은 계약을 쓰는 다른 작업과 ${CHANGE_KEYS[k]}이 다릅니다. 계약 하나에는 하나만 넣을 수 있습니다.`);
        patch[k] = c[k];
      }
      bySales.set(salesId, patch);
    }
  }

  if (setPref || bySales.size) {
    const who = String(by || '').slice(0, 100);
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      if (setPref) {
        await client.query(
          `INSERT INTO trackb_advertiser_prefs (advertiser_id, due_mode, due_pay_first, due_pay_second, updated_by, updated_at)
           VALUES ($1, COALESCE($2::text, 'off'), COALESCE($3::smallint, 0), COALESCE($4::smallint, 15), $5, NOW())
           ON CONFLICT (advertiser_id) DO UPDATE SET
             due_mode = COALESCE($2::text, trackb_advertiser_prefs.due_mode),
             due_pay_first = COALESCE($3::smallint, trackb_advertiser_prefs.due_pay_first),
             due_pay_second = COALESCE($4::smallint, trackb_advertiser_prefs.due_pay_second),
             updated_by = $5, updated_at = NOW()`,
          [advertiserId, setMode ? mode : null, setFirst ? payFirst : null, setSecond ? paySecond : null, who]);
      }
      // 잠금 순서를 고정한다(두 저장이 서로 기다리지 않게).
      for (const salesId of [...bySales.keys()].sort()) await _saveDueRow(client, salesId, bySales.get(salesId), who);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { client.release(); }
    _trackB().clearHomeSettlementCache();
    logger.info(`[settlementDue] 저장: 업체 ${advertiserId} · 설정 ${setPref ? 'O' : 'X'} · 계약 ${bySales.size}건 by ${who}`);
  }
  return getAdvertiserDue({ advertiserId, role, tabs });
}

module.exports = {
  INTERNAL_MODES, ADVERTISER_MODES,
  dueForContracts, getAdvertiserDue, saveAdvertiserDue,
  __setPoolForTest,
};
