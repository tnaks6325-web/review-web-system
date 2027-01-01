/**
 * campaignPublishPriceCheck.service.js — 쿠팡 공고를 게시할 때 공고 금액 확인 (결정 551 · 사용자 확정 2026-12-30 「1①, 2①」)
 *
 * 사용자 확정:
 *   · 카드의 [게시] 스위치 · 모집공고 창의 [모집중] 저장 때 가격 확인 창이 먼저 뜬다.
 *   · **공고마다 하루 한 번**(한국 날짜). 누가 확인했든 그날은 다시 묻지 않는다.
 *   · [가격이 달라요] → [금액 고치고 게시] = 공고와 리뷰오더 금액을 함께 고친다. 쿠팡이 아니면 묻지 않는다.
 *
 * ★ 게시(status 변경)는 여기서 하지 않는다 — 화면이 기존 상태 라우트를 이어 부른다. 서버는 게시를 막지 않는다.
 * ★ 판정·쓰기는 새로 만들지 않는다: 쿠팡 = capturePriceCheck.channelKind · 금액/고칠 수 있는지 = campaignPriceReport._currentPrice ·
 *   고치기 = campaignPriceReport.editCampaignPrice · 상품 이름 = campaignPayAmountSync.optionLineHead.
 * ★ 새 표 없음 — 확인 기록은 campaign_plan_events(action='price_checked').
 * ★ 응답에 리뷰어 이름·전화·주문번호를 싣지 않는다(최근 구매 = 금액·인원·날짜).
 * 끄는 스위치: CAMPAIGN_PUBLISH_PRICE_CHECK=0.
 */
'use strict';

const pool = require('../db/pool');
const { logger } = require('../utils/logger');
const { kstToday } = require('../utils/blogPurchaseDate');
const report = require('./campaignPriceReport.service');

const ACTION = 'price_checked';
const RECENT_DAYS = 14;
const DAY_MS = 24 * 3600 * 1000;

const _enabled = () => String(process.env.CAMPAIGN_PUBLISH_PRICE_CHECK || '').trim() !== '0';
const _out = (status, body) => ({ status, body });
const _notFound = () => _out(404, { ok: false, error: '공고를 찾을 수 없습니다.' });

async function _campaign(db, cid) {
  const { rows } = await db.query(
    `SELECT id, title, channel, channel_custom, status, participation_mode, recruit_total,
            landing_url, thumbnail_url, work_detail, archived_at
       FROM recruit_campaigns WHERE id = $1`, [cid]);
  return rows[0] || null;
}

/** 가득 차서 끝난 공고인가. 게시 스위치를 끈 공고도 status='closed' 라 상태만으로는 끝났다고 하지 않는다. */
async function _isFull(db, camp) {
  const total = Number(camp.recruit_total) || 0;
  if (total <= 0) return false;
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS n FROM campaign_applications WHERE campaign_id = $1 AND status = 'submitted'`, [camp.id]);
  return Number(rows[0].n) >= total;
}

/** 공고 자체가 확인 대상이 아닌 이유 — '' 이면 대상. */
async function _notTarget(db, camp) {
  if (require('../utils/dualChannel').campaignHasDualChannels(camp)) return 'dual';
  if (require('./capturePriceCheck.service').channelKind(camp.channel) !== 'coupang') return 'not_coupang';
  if (!camp.participation_mode) return 'not_participation';
  if (camp.archived_at || (camp.status === 'closed' && await _isFull(db, camp))) return 'ended';
  return '';
}

const _httpUrl = (...list) => list.map(v => String(v || '').trim()).find(v => /^https?:\/\//i.test(v)) || '';

/** 열린 상품마다 한 줄(나누지 않은 공고는 optKey '' 한 줄) — 지금 금액과 함께. */
async function _items(db, camp) {
  const { rows } = await db.query(
    `SELECT opt_key, product_name, unit_kind, option_url, product_url FROM campaign_options
      WHERE campaign_id = $1 AND COALESCE(status,'active') NOT IN ('closed','deleted')
      ORDER BY sort_order, id`, [camp.id]);
  const { optionLineHead } = require('./campaignPayAmountSync.service');
  const items = [];
  for (const o of rows.length ? rows : [null]) {
    const optKey = o ? String(o.opt_key) : '';
    const cur = await report._currentPrice(db, camp.id, optKey);
    items.push({
      optKey,
      label: o ? optionLineHead({ optKey, productName: o.product_name, unitKind: o.unit_kind }) : '',
      url: _httpUrl(o && o.product_url, o && o.option_url, camp.landing_url),
      currentAmount: cur.amount == null ? null : Number(cur.amount),
      editable: !!cur.editable,
      recent: null,
    });
  }
  return items;
}

/** 오늘(한국 날짜) 이미 확인한 기록. */
async function _checkedOn(db, cid, date) {
  const { rows } = await db.query(
    `SELECT actor, created_at FROM campaign_plan_events
      WHERE campaign_id = $1 AND action = $2 AND detail->>'date' = $3 ORDER BY id LIMIT 1`, [cid, ACTION, date]);
  return rows.length ? { by: rows[0].actor || '', at: rows[0].created_at } : null;
}

/** 지금 금액이 시작된 시각 — 금액 이력(옵션)과 금액 수정 기록 중 가장 늦은 것. 모르면 null(전부 본다). */
async function _priceSince(db, cid, optKey) {
  const { rows } = await db.query(
    `SELECT MAX(at) AS at FROM (
       SELECT created_at AS at FROM campaign_plan_events
        WHERE campaign_id = $1 AND action = 'price_edited' AND detail->>'optKey' = $2
       UNION ALL
       SELECT h.effective_at AS at FROM campaign_option_price_history h
         JOIN campaign_options o ON o.id = h.option_id
        WHERE h.campaign_id = $1 AND o.opt_key = $2
     ) s`, [cid, optKey]);
  return rows[0] && rows[0].at ? new Date(rows[0].at) : null;
}

/** 구매양식 금액 글자 → 원. 숫자 하나로 읽히지 않으면 null('2만원' 같은 글자를 2원으로 읽지 않는다). */
function _paid(v) {
  const m = /^\s*₩?\s*(\d{1,3}(?:,\d{3})+|\d+)\s*원?\s*$/.exec(String(v == null ? '' : v));
  const n = m ? Number(m[1].replace(/,/g, '')) : 0;
  return n > 0 && n < report.MAX_AMOUNT ? n : null;
}

/** 가장 최근 구매일 하루의 가장 많은 결제금액(동률 = 가장 늦은 구매)과 그 금액으로 산 사람 수. */
function _summarize(rows) {
  if (!rows.length) return null;
  const day = kstToday(rows.reduce((max, r) => (r.at > max ? r.at : max), rows[0].at));
  const byAmount = new Map();
  for (const r of rows) {
    if (kstToday(r.at) !== day) continue;
    const g = byAmount.get(r.amount) || { amount: r.amount, who: new Set(), latest: 0 };
    g.who.add(r.who);
    g.latest = Math.max(g.latest, r.at.getTime());
    byAmount.set(r.amount, g);
  }
  const top = [...byAmount.values()].sort((a, b) => b.who.size - a.who.size || b.latest - a.latest)[0];
  return { amount: top.amount, people: top.who.size, date: `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}` };
}

/** 상품마다 최근 14일의 구매를 요약해 items[].recent 에 채운다. */
async function _fillRecent(db, cid, items, now) {
  const since = new Date(`${kstToday(new Date(now.getTime() - (RECENT_DAYS - 1) * DAY_MS))}T00:00:00+09:00`);
  const { rows } = await db.query(
    `SELECT a.option_key, a.phone8, os.id AS order_id, os.price,
            COALESCE(os.purchase_qty, a.purchase_qty, 1) AS qty, COALESCE(os.submitted_at, a.submitted_at) AS at
       FROM campaign_applications a
       JOIN order_submissions os ON os.id = a.order_submission_id
      WHERE a.campaign_id = $1 AND a.status = 'submitted' AND os.deleted_at IS NULL
        AND COALESCE(os.submitted_at, a.submitted_at) >= $2`, [cid, since]);
  const buys = rows
    .filter(r => Number(r.qty) === 1)
    .map(r => ({ optKey: String(r.option_key || ''), who: r.phone8 || `order:${r.order_id}`, amount: _paid(r.price), at: new Date(r.at) }))
    .filter(r => r.amount != null);
  const recent = [];
  for (const it of items) {
    const from = await _priceSince(db, cid, it.optKey);
    // 상품이 하나뿐이면 상품 이름이 빈 신청도 그 상품이다
    recent.push(_summarize(buys.filter(b => (b.optKey === it.optKey || (items.length === 1 && !b.optKey)) && (!from || b.at >= from))));
  }
  items.forEach((it, i) => { it.recent = recent[i]; });
}

/** GET — 게시 전에 물어야 하는지와 창에 보일 값. 쓰기 0. */
async function getPriceCheck({ campaignId, now = new Date(), pool: dbPool } = {}) {
  const db = dbPool || pool;
  const cid = String(campaignId || '');
  const camp = await _campaign(db, cid);
  if (!camp) return _notFound();
  const base = {
    ok: true, needed: false, why: '', campaignId: cid, title: camp.title || '', thumbnailUrl: camp.thumbnail_url || '',
    linked: false, checked: null, items: [],
  };
  const why = _enabled() ? await _notTarget(db, camp) : 'disabled';
  if (why) return _out(200, { ...base, why });
  base.items = await _items(db, camp);
  base.linked = !!(await report._priceLink(db, cid));
  base.checked = await _checkedOn(db, cid, kstToday(now));
  if (base.checked) return _out(200, { ...base, why: 'checked_today' });
  if (base.items.every(i => i.currentAmount == null)) return _out(200, { ...base, why: 'no_amount' });
  try {
    await _fillRecent(db, cid, base.items, now);
  } catch (e) {
    logger.warn(`[publish-price-check] 최근 구매 조회 실패(창은 띄운다) camp=${cid}: ${(e && e.message) || e}`);
  }
  return _out(200, { ...base, needed: true });
}

/** 하루 한 줄 — 호출자가 공고 행을 잠근 트랜잭션 안에서 부른다. */
async function _recordInTx(client, cid, { date, result, items, by }) {
  if (await _checkedOn(client, cid, date)) return;
  await client.query(
    `INSERT INTO campaign_plan_events (campaign_id, actor, action, detail) VALUES ($1, $2, $3, $4::jsonb)`,
    [cid, by, ACTION, JSON.stringify({ date, result, amounts: items.map(i => ({ optKey: i.optKey, amount: i.currentAmount })) })]);
}

/** 공고 행을 잠근 트랜잭션에서 work(client) 를 돌린다. work 가 false 를 돌려주면 되돌린다. */
async function _locked(db, cid, work) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM recruit_campaigns WHERE id = $1 FOR UPDATE', [cid]);
    await client.query((await work(client)) === false ? 'ROLLBACK' : 'COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    throw e;
  } finally {
    client.release();
  }
}

const _warnRecord = (cid, e) => logger.warn(`[publish-price-check] 확인 기록 실패(다음 게시 때 한 번 더 묻는다) camp=${cid}: ${(e && e.message) || e}`);

/** 본 금액이 지금과 전부 같은가. 금액을 모르는 상품은 빠져도 된다. 없는 상품을 보냈으면 다르다. */
function _sameAsSeen(items, seen) {
  const amounts = new Map(seen.map(s => [String((s && s.optKey) || ''), !s || s.amount == null ? null : Number(s.amount)]));
  if ([...amounts.keys()].some(k => !items.some(i => i.optKey === k))) return false;
  return items.every(i => (amounts.has(i.optKey) ? amounts.get(i.optKey) === i.currentAmount : i.currentAmount == null));
}

/** POST — {action:'same', seen} | {action:'edit', optKey, amount, seenAmount}. */
async function answerPriceCheck({ campaignId, body = {}, by = '', now = new Date(), pool: dbPool } = {}) {
  const db = dbPool || pool;
  const cid = String(campaignId || '');
  const who = String(by || '').slice(0, 100);
  const { action, seen, optKey, amount, seenAmount } = body || {};
  const badRequest = _out(400, { ok: false, error: '잘못된 요청입니다.' });
  if (action === 'same') { if (!Array.isArray(seen) || !seen.length) return badRequest; }
  else if (action !== 'edit' || seenAmount === undefined) return badRequest;

  const camp = await _campaign(db, cid);
  if (!camp) return _notFound();
  if (!_enabled()) {
    return action === 'same' ? _out(200, { ok: true })
      : _out(409, { ok: false, code: 'disabled', error: '지금은 게시 전 가격 확인이 꺼져 있어요. 금액은 모집공고 수정에서 고쳐 주세요.' });
  }
  if (await _notTarget(db, camp)) {
    return _out(409, { ok: false, code: 'not_applicable', error: '가격 확인 대상이 아닌 공고예요. 새로고침 후 다시 확인해주세요.' });
  }
  const date = kstToday(now);

  if (action === 'same') {
    let changed = false, compared = false;
    try {
      await _locked(db, cid, async (client) => {
        const items = await _items(client, camp);
        changed = !_sameAsSeen(items, seen);
        compared = true;
        if (changed) return false;
        await _recordInTx(client, cid, { date, result: 'same', items, by: who });
        return true;
      });
    } catch (e) {
      if (!compared || changed) throw e;
      _warnRecord(cid, e);
    }
    return changed ? _out(409, { ok: false, code: 'amount_changed', error: report.AMOUNT_CHANGED }) : _out(200, { ok: true });
  }

  const out = await report.editCampaignPrice({
    campaignId: cid, optKey, amount, seenAmount: seenAmount === null ? null : Number(seenAmount), by: who, pool: db,
  });
  if (!out.ok) return _out(out.code || 400, { ok: false, ...(out.reason ? { code: out.reason } : {}), error: out.error });
  // 금액은 이미 고쳤다 — 기록이 실패해도 성공으로 답한다
  try {
    await _locked(db, cid, async (client) => {
      await _recordInTx(client, cid, { date, result: 'edited', items: await _items(client, camp), by: who });
    });
  } catch (e) { _warnRecord(cid, e); }
  return _out(200, { ok: true, oldAmount: out.oldAmount, newAmount: out.newAmount, linked: out.linked });
}

module.exports = { getPriceCheck, answerPriceCheck, RECENT_DAYS };
