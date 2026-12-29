'use strict';

/**
 * 광고주 화면 입금기한 — 읽기 재료·판정과 「입금기한 창」 읽기/저장(결정 548 · migration 261).
 *
 * ★ 네 읽기 경로(업체관리 · 광고주 화면 · 작업보드 정산 칸 · 직원 홈)는 dueForContracts 하나를 탄다 — 같은 계약에 같은 날짜.
 *   날짜 규칙은 utils/settlementDue, 「누가 볼 수 있나」(모드 목록)는 호출부가 정해 넘긴다.
 * ★ 단위 = 계약(sales_id). 시작일 = 그 계약을 쓰는 **모든** 작업의 발주 시작일 중 가장 이른 날(작업명에서 추측하지 않는다).
 * ★ 읽기 경로의 조회 실패 = 기한만 빠진다(fail-soft). 창 읽기·저장은 실패를 그대로 올린다(빈 값으로 보고 덮어쓰지 않게).
 * ★ trackB.service 는 함수 안에서 부른다(그쪽이 이 파일을 먼저 부른다 — 순환 참조).
 */
const { logger } = require('../utils/logger');
const { kstToday } = require('../utils/blogPurchaseDate');
const { isYmd, resolveDue } = require('../utils/settlementDue');

const MODES = ['off', 'staff', 'on'];
const INTERNAL_MODES = ['staff', 'on'];
const ADVERTISER_MODES = ['on'];
const MAX_CHANGES = 200;
const NO_PREF = { mode: 'off', ruleFrom: null };

let _pool;
function getPool() { if (!_pool) _pool = require('../db/pool'); return _pool; }
function __setPoolForTest(p) { _pool = p || null; }
const _trackB = () => require('./trackB.service');
const _tabKey = (sheetId, tabName) => sheetId + '\t' + tabName;

/* 기한을 말할 수 있는 계약인가 — 다 냄 · 계약 조회 실패 · 총비용 모름이면 말하지 않는다(모르는 것을 「지남」이라 하지 않는다).
   견적 조회에 실패하면 총비용은 계약금액 폴백이라 실제 총비용을 모르는 것이다. */
function _totalKnown(row) { return !(row.quoteLookupFailed && !row.quote) && Number(row.totalCost) > 0; }
function _fullyPaid(row) { return Number(row.totalCost) > 0 && Number(row.paidAmount || 0) >= Number(row.totalCost); }
function _payable(row) { return !!row.salesId && !row.proxyDown && _totalKnown(row) && !_fullyPaid(row); }

async function _prefsBy(db, advertiserIds) {
  const { rows } = await db.query(
    `SELECT advertiser_id AS "advertiserId", due_mode AS mode, due_rule_from::text AS "ruleFrom"
       FROM trackb_advertiser_prefs WHERE advertiser_id = ANY($1::text[])`, [advertiserIds]);
  return new Map(rows.map(r => [r.advertiserId, r]));
}

/** 계약 → {startDate, override, tabs(이 계약을 쓰는 작업 수)}. 시작일 출처는 업체 화면의 woStartDate 와 같은 조각. */
async function _contractFacts(db, salesIds) {
  const facts = new Map(salesIds.map(id => [id, { startDate: null, override: null, tabs: 0 }]));
  if (!salesIds.length) return facts;
  const { rows: starts } = await db.query(
    `SELECT t.sales_id AS "salesId", MIN(wo.start_date)::text AS "startDate", COUNT(*)::int AS tabs
       FROM (SELECT sales_id, sheet_id, tab_name FROM trackb_settlement_links
              WHERE deleted_at IS NULL AND sales_id = ANY($1::text[])) t
       ${_trackB().TAB_WORK_ORDER_LATERAL}
      GROUP BY t.sales_id`, [salesIds]);
  for (const r of starts) Object.assign(facts.get(r.salesId), { startDate: r.startDate, tabs: r.tabs });
  const { rows: fixed } = await db.query(
    `SELECT sales_id AS "salesId", due_date::text AS "dueDate" FROM trackb_settlement_due WHERE sales_id = ANY($1::text[])`, [salesIds]);
  for (const r of fixed) facts.get(r.salesId).override = r.dueDate;
  return facts;
}

/**
 * 읽기 경로 단일 출처. rows = [{salesId, advertiserId(소유 업체), totalCost, paidAmount, proxyDown, quote, quoteLookupFailed}].
 * → 같은 길이의 배열: {dueDate, dueState, dueSource} | null. 업체·계약 수와 관계없이 질의는 최대 3번.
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
    const facts = await _contractFacts(db, [...new Set([...shown].map(r => r.salesId))]);
    return rows.map(r => {
      if (!shown.has(r)) return null;
      const { override, startDate } = facts.get(r.salesId);
      return resolveDue({ override, startDate, ruleFrom: prefOf(r).ruleFrom, today });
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

async function getAdvertiserDue({ advertiserId, role, tabs = null } = {}) {
  if (!advertiserId) return _fail(400, '업체를 골라 주세요.');
  const db = getPool();
  const pref = (await _prefsBy(db, [advertiserId])).get(advertiserId) || NO_PREF;
  const linked = await _trackB().linkedSettlementRows({ advertiserId, tabs, withInvoices: false });
  // 계약당 한 줄 — 이 업체 작업 중 시작일이 가장 이른 작업이 대표.
  const bySales = new Map();
  for (const row of linked.slice().sort((a, b) => _cmp(_start(a.tab), _start(b.tab)) || _label(a.tab).localeCompare(_label(b.tab), 'ko'))) {
    if (!bySales.has(row.salesId)) bySales.set(row.salesId, row);
  }
  const facts = await _contractFacts(db, [...bySales.keys()]);
  const today = kstToday();
  const items = [];
  let proxyDownCount = 0;
  for (const row of bySales.values()) {
    if (row.proxyDown) { proxyDownCount++; continue; }
    const known = _totalKnown(row);
    if (known && _fullyPaid(row)) continue;
    const { override, startDate, tabs: shared } = facts.get(row.salesId);
    const auto = known ? resolveDue({ startDate, ruleFrom: pref.ruleFrom, today }) : null;
    // 총비용을 모르는 계약은 상태(여유·지남)를 말하지 않는다. 직원이 저장한 날짜는 사라진 것처럼 보이지 않게 그대로 싣는다.
    const now = known ? resolveDue({ override, startDate, ruleFrom: pref.ruleFrom, today })
      : (override ? { dueDate: override, dueState: null, dueSource: 'manual' } : null);
    items.push({
      sheetId: row.tab.sheetId, tabName: row.tab.tabName, displayName: row.tab.displayName || '', startDate,
      totalCost: known ? row.totalCost : null,
      rest: known ? Math.max(row.totalCost - Number(row.paidAmount || 0), 0) : null,
      dueDate: now ? now.dueDate : null, dueState: now ? now.dueState : null, dueSource: now ? now.dueSource : null,
      autoDate: auto ? auto.dueDate : null,
      sharedTabCount: shared || 1,
    });
  }
  items.sort((a, b) => _cmp(a.dueDate, b.dueDate) || _cmp(a.startDate, b.startDate) || _label(a).localeCompare(_label(b), 'ko'));
  return { ok: true, mode: pref.mode, ruleFrom: pref.ruleFrom, canChangeMode: _canChangeMode(role), items, proxyDownCount };
}

async function saveAdvertiserDue({ advertiserId, role, mode, ruleFrom, changes, by = '' } = {}) {
  if (!advertiserId || typeof advertiserId !== 'string') return _fail(400, '업체를 골라 주세요.');
  const setMode = mode !== undefined, setRule = ruleFrom !== undefined;
  if ((setMode || setRule) && !_canChangeMode(role)) return _fail(403, '보여주는 방식과 적용 시작일은 관리자만 바꿀 수 있습니다.');
  if (setMode && !MODES.includes(mode)) return _fail(400, '보여주는 방식을 다시 골라 주세요.');
  const rule = setRule && ruleFrom !== '' ? ruleFrom : null;
  if (rule !== null && !isYmd(rule)) return _fail(400, '적용 시작일을 다시 골라 주세요.');
  const list = changes === undefined || changes === null ? [] : changes;
  if (!Array.isArray(list)) return _fail(400, '바꿀 내용을 읽지 못했습니다. 화면을 새로고침해 주세요.');
  if (list.length > MAX_CHANGES) return _fail(400, `한 번에 ${MAX_CHANGES}건까지만 저장할 수 있습니다.`);
  for (const c of list) {
    if (!c || typeof c.sheetId !== 'string' || !c.sheetId || typeof c.tabName !== 'string' || !c.tabName)
      return _fail(400, '어느 작업인지 알 수 없는 줄이 있습니다. 화면을 새로고침해 주세요.');
    if (c.dueDate !== null && !isYmd(c.dueDate)) return _fail(400, `「${c.tabName}」의 날짜를 다시 골라 주세요.`);
  }

  // 모든 줄을 먼저 확인한다 — 하나라도 어긋나면 아무것도 저장하지 않는다.
  let tabs = null;
  const bySales = new Map();   // salesId → dueDate | null
  if (list.length) {
    tabs = (await _trackB().ownedTabsForAdvertiser({ advertiserId })).rows;
    const salesOf = new Map(tabs.filter(t => t.salesId).map(t => [_tabKey(t.sheetId, t.tabName), t.salesId]));
    for (const c of list) {
      const salesId = salesOf.get(_tabKey(c.sheetId, c.tabName));
      if (!salesId) return _fail(400, `「${c.tabName}」은(는) 이 업체의 계약이 연결된 작업이 아닙니다. 화면을 새로고침해 주세요.`);
      if (bySales.has(salesId) && bySales.get(salesId) !== c.dueDate)
        return _fail(400, `「${c.tabName}」은(는) 같은 계약을 쓰는 다른 작업과 날짜가 다릅니다. 계약 하나에는 날짜 하나만 넣을 수 있습니다.`);
      bySales.set(salesId, c.dueDate);
    }
  }

  if (setMode || setRule || bySales.size) {
    const who = String(by || '').slice(0, 100);
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      if (setMode || setRule) {
        await client.query(
          `INSERT INTO trackb_advertiser_prefs (advertiser_id, due_mode, due_rule_from, updated_by, updated_at)
           VALUES ($1, COALESCE($2::text, 'off'), $3::date, $4, NOW())
           ON CONFLICT (advertiser_id) DO UPDATE SET
             due_mode = COALESCE($2::text, trackb_advertiser_prefs.due_mode),
             due_rule_from = CASE WHEN $5::boolean THEN $3::date ELSE trackb_advertiser_prefs.due_rule_from END,
             updated_by = $4, updated_at = NOW()`,
          [advertiserId, setMode ? mode : null, rule, who, setRule]);
      }
      for (const [salesId, dueDate] of bySales) {
        if (dueDate === null) await client.query('DELETE FROM trackb_settlement_due WHERE sales_id = $1', [salesId]);
        else await client.query(
          `INSERT INTO trackb_settlement_due (sales_id, due_date, set_by, set_at) VALUES ($1, $2::date, $3, NOW())
           ON CONFLICT (sales_id) DO UPDATE SET due_date = $2::date, set_by = $3, set_at = NOW()`,
          [salesId, dueDate, who]);
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { client.release(); }
    _trackB().clearHomeSettlementCache();
    logger.info(`[settlementDue] 저장: 업체 ${advertiserId} · 설정 ${setMode || setRule ? 'O' : 'X'} · 날짜 ${bySales.size}건 by ${who}`);
  }
  return getAdvertiserDue({ advertiserId, role, tabs });
}

module.exports = {
  INTERNAL_MODES, ADVERTISER_MODES,
  dueForContracts, getAdvertiserDue, saveAdvertiserDue,
  __setPoolForTest,
};
