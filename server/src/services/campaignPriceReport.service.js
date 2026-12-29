/**
 * campaignPriceReport.service.js — 리뷰어 가격 신고 + 관리자 전원 팝업 + 금액 수정 이력 (결정 266 · 사용자 확정 2026-10-20)
 *
 * 사용자 확정:
 *   ① 신고 통로 = 취소 사유 "화면과 가격이 달라요"(리뷰어 화면 무접촉 — 새 버튼 없음).
 *   ② **다른 리뷰어 2명**이 신고하면 관리자 전원(마스터·관리자·AE)에게 팝업 — 1명은 작업조건 카드에 "신고 1명"만.
 *   ③ 금액은 **리뷰웹 모집공고에서만** 고친다(인트라넷 리뷰오더 무접촉) · 처리 결과(고침/그대로/보류)를 이력으로 남긴다.
 *      ★ 결정 280(2026-10-23 「가」): 단 리뷰오더와 양방향으로 맞춰지는 공고는 리뷰오더 금액까지 같은 길(공유 저장)로 바꾼다 — `_editLinkedPrice`.
 *
 * ★ 자동으로 아무것도 바꾸지 않는다 — 품절과 달리 "얼마가 맞는지"는 사람만 안다. 신고 2명 = 알림만.
 * ★ 품절(campaignOptionPause)과 표·통로를 나눈다 — 품절 멈춤/다시 열기는 상품의 열린 품절 알림을 전부 닫는다.
 *   같은 표면 품절 처리 한 번에 가격 알림이 조용히 닫힌다. 상품 판정(_resolveOrderTarget)만 품절 것을 그대로 쓴다(사본 0).
 * ★★ 금액 쓰기 규칙은 인트라넷 → 공고 금액 전파(campaignPayAmountSync · 결정 161)와 같다(완화 금지 규율 그대로):
 *   ㉮ 상품을 나눈 공고 → campaign_options.pay_amount(그 상품 한 칸)
 *   ㉯ 나누지 않은 공고 → work_detail.payAmount + productLines 글자 안 「결제금액 N원」(리뷰어 화면은 글자를 먼저 읽는다)
 *      ★ 글자 안 금액이 2종 이상이면 고치지 않는다(fail-closed) — 어느 글자를 바꿀지 근거가 없다 → 모집공고 수정으로 안내.
 *   ★ 1건당 금액만 다룬다 — 합계(work_orders.pay_amount)는 읽지도 쓰지도 않는다.
 * ★ 이미 참여한 사람의 결제금액(order_submissions.price)·리뷰비 스냅샷·입금 금액은 건드리지 않는다.
 * ★ 잠금 순서 = 공고 행 → 상품 행(품절과 같다) · 신고 처리는 취소 커밋 **뒤** 후처리(실패해도 취소는 유효).
 * ★ 알려진 한계: 인트라넷에서 그 리뷰오더의 상품 정보를 고치면 금액 전파(결정 161)가 리뷰웹에서 고친 금액을 덮는다(사용자 확정 — 리뷰웹에서만 고친다).
 *
 * ★★ 결정 549(사용자 확정 2026-12-30): 쿠팡은 공고와 500원 이상 다른 **접수된 구매**도 센다(source='change' · 취소 아님).
 *   · 같은 결제금액의 다른 리뷰어 2명 → 알림. 서로 다른 금액 두 명(개인 쿠폰)은 2명이 아니다. 🚩 신고는 그때 결제금액을 남겨 그 금액하고만 합치고,
 *     금액 없는 직접 신고는 어느 금액과도 합친다. 종전 신고(source='')끼리는 금액과 무관하게 종전대로 2명이면 알림.
 *   · 알림이 열리면 리뷰오더 등록자(AE)에게 인트라넷 처리메모 한 번(`_notifyAe` · 커밋 뒤 · 기다리지 않는다 · `PRICE_ALERT_AE_NOTICE=0` 끔).
 */
'use strict';

const pool = require('../db/pool');
const { logger } = require('../utils/logger');

const ALERT_REPORTERS = 2;           // 사용자 확정 2번 (나) — 다른 리뷰어 2명부터 팝업
const MAX_AMOUNT = 10000000;         // 1건당 1천만원 미만 — 합계를 잘못 넣는 실수(9,324만원 사고)를 막는 상한
const HISTORY_LIMIT = 5;
const BAD_AMOUNT = '금액은 1원부터 9,999,999원 사이의 숫자로 적어 주세요(1건당 금액).';
const AMOUNT_CHANGED = '그사이 공고 금액이 바뀌었어요. 금액을 다시 확인해 주세요.';
const GONE = '상품이 마감됐거나 사라졌어요. 새로고침 후 다시 확인해주세요.';
const _validAmount = n => Number.isInteger(n) && n > 0 && n < MAX_AMOUNT;
/** 본 금액과 지금 금액이 다르다(결정 551) — reason 으로 화면 코드를 가른다. */
const _changed = () => ({ ok: false, code: 409, reason: 'amount_changed', error: AMOUNT_CHANGED });
/** 여기서 고칠 수 없는 이유(_currentPrice 의 why) — 알림 처리와 게시 전 확인이 같은 문장을 쓴다. */
const _notEditable = why => ({ ok: false, code: 409, error: why === 'has_options'
  ? '그사이 상품이 나뉜 공고예요. 모집공고 수정에서 상품별 금액을 고쳐 주세요.'
  : '공고 글에 금액이 여러 개라 여기서 고칠 수 없어요. 모집공고 수정에서 고쳐 주세요.' });
// 끄는 스위치 — 신고 세기·알림을 끈다(이미 고친 금액은 그대로). 금액 고치기는 열린 알림이 없으면 일어나지 않는다.
const ENABLED = process.env.CAMPAIGN_PRICE_REPORT !== '0';

function _emit(payload) {
  try {
    const { broadcast } = require('../utils/sse');
    // ★ 리뷰어·광고주에게는 가지 않는다 — 품절 알림과 같은 대상(관리자 대시보드·리뷰웹시스템 연결)만.
    //   이름·번호·상품명 없이 "알림이 바뀌었다"만 싣는다 — 내용은 화면이 권한 검사를 거쳐 다시 받는다.
    broadcast('price_alert', { message: '가격 신고 알림', ...payload }, (c) => {
      const role = c && c.meta && c.meta.role;
      return role === 'admin' || role === 'workdesk';
    });
  } catch (e) { logger.warn(`[price-report] 실시간 알림 실패(무시): ${(e && e.message) || e}`); }
}

function _sync() { return require('./campaignPayAmountSync.service'); }

function _parseWd(v) {
  let wd = v;
  if (typeof wd === 'string') { try { wd = JSON.parse(wd); } catch (_) { wd = null; } }
  return wd && typeof wd === 'object' && !Array.isArray(wd) ? wd : null;
}

/** 공고 전체(상품을 나누지 않은 공고)의 지금 금액 — work_detail 글자 우선. */
function _wholePrice(wd) {
  if (!wd) return { amount: null, editable: false, why: 'no_work_detail' };
  const amounts = _sync().distinctAmountsInText(wd.productLines);
  if (amounts.length > 1) return { amount: null, editable: false, why: 'multiple_amounts', amounts };
  const amount = amounts.length ? amounts[0] : (Number(wd.payAmount) > 0 ? Number(wd.payAmount) : null);
  return { amount, editable: true };
}

/**
 * 지금 공고 금액(1건당)과 팝업에서 고칠 수 있는지.
 * @returns {{amount:number|null, editable:boolean, why?:string, gone?:boolean}}
 */
async function _currentPrice(db, campaignId, optKey) {
  const { rows: camp } = await db.query(
    `SELECT work_detail, archived_at,
            EXISTS (SELECT 1 FROM campaign_options lo WHERE lo.campaign_id = rc.id AND COALESCE(lo.status,'active') <> 'closed') AS has_live
       FROM recruit_campaigns rc WHERE rc.id = $1`, [campaignId]);
  if (!camp.length || camp[0].archived_at) return { amount: null, editable: false, gone: true };
  const wd = _parseWd(camp[0].work_detail);
  if (optKey === '') {
    // ★ 그사이 상품이 생긴 공고는 리뷰어가 상품별 금액을 본다 — 공고 전체 금액을 고쳐도 화면이 안 바뀐다(막다른 길) → 공고 수정으로.
    if (camp[0].has_live) return { amount: null, editable: false, why: 'has_options' };
    return _wholePrice(wd);
  }
  const { rows: opt } = await db.query(
    `SELECT pay_amount, status FROM campaign_options WHERE campaign_id = $1 AND opt_key = $2`, [campaignId, optKey]);
  if (!opt.length || String(opt[0].status || 'active') === 'closed') return { amount: null, editable: false, gone: true };
  const own = Number(opt[0].pay_amount) || 0;
  // 상품 금액 0 = 공고 공통 금액을 쓴다(061) — 지금 리뷰어가 보는 값은 공고 글의 금액이다. 고치면 이 상품에 금액을 적는다.
  return { amount: own > 0 ? own : _wholePrice(wd).amount, editable: true };
}

/** 열린 알림을 만들거나 신고 수를 올린다(같은 상품엔 하나). seenAmount 를 모르면 있던 값을 NULL 로 덮지 않는다. */
async function _upsertAlert(db, campaignId, optKey, reportCount, seenAmount = null) {
  const { rows } = await db.query(
    `INSERT INTO campaign_price_alerts (campaign_id, opt_key, report_count, seen_amount)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (campaign_id, opt_key) WHERE resolved_at IS NULL
     DO UPDATE SET report_count = GREATEST(campaign_price_alerts.report_count, EXCLUDED.report_count),
                   seen_amount = COALESCE(EXCLUDED.seen_amount, campaign_price_alerts.seen_amount), updated_at = NOW()
     RETURNING id`, [campaignId, optKey, reportCount, seenAmount]);
  return rows[0] || null;
}

/** 「지금 금액과 같다」로 볼 차이 — 판정(capturePriceCheck)과 같은 기준. */
const _near = (a, b) => Math.abs(Number(a) - Number(b)) < require('./capturePriceCheck.service').COUPANG_CHANGE_WON;

/**
 * 사람 묶음. 첫 묶음 = 종전 신고(source='') 전원(금액 무관 — 종전에 열리던 알림은 그대로 열린다).
 * 금액 X 묶음 = 결제금액이 X 인 신고(source 무관) + 금액을 모르는 종전 신고. 다른 금액을 아는 신고는 X 에 넣지 않는다.
 */
function _groups(rows) {
  const direct = rows.filter(r => r.source !== 'change');
  const unnamed = direct.filter(r => r.paid_amount == null).map(r => r.who);
  const byAmount = new Map();
  for (const r of rows) {
    if (r.paid_amount == null) continue;
    const amount = Number(r.paid_amount);
    const g = byAmount.get(amount) || { amount, who: new Set(unnamed), latest: 0 };
    g.who.add(r.who);
    g.latest = Math.max(g.latest, Number(r.id));
    byAmount.set(amount, g);
  }
  return [{ amount: null, who: new Set(direct.map(r => r.who)), latest: 0 }, ...byAmount.values()];
}

/**
 * 쌓인 신고를 묶음으로 읽는다(세기와 AE 메모 인원이 같은 규칙을 쓴다).
 * 같은 리뷰어(번호 끝 8자리)는 한 명 · 번호를 모르는 신고는 주문마다 한 명(모르는 것을 같은 사람으로 접지 않는다).
 */
async function _countedGroups(db, key, current) {
  let { rows } = await db.query(
    `SELECT id, source, paid_amount, COALESCE(NULLIF(reporter, ''), 'order:' || order_submission_id) AS who
       FROM campaign_price_reports
      WHERE campaign_id = $1 AND opt_key = $2 AND cleared_at IS NULL`, key);
  if (rows.some(r => r.source === 'change')) {
    // 모집공고 수정으로 금액을 맞춘 뒤 남은 옛 변동 신고는 더는 「다른 금액」의 근거가 아니다
    const c = await current();
    if (c.amount != null) rows = rows.filter(r => r.source !== 'change' || !_near(c.amount, r.paid_amount));
  }
  return _groups(rows);
}

/** 직원이 가장 최근에 「그대로 두기」로 답한 금액인가(공고 금액이 그때 그대로일 때만) — 구매마다 다시 묻지 않는다. */
async function _keptSameAmount(db, campaignId, optKey, paid, current) {
  if (current == null) return false;
  const { rows } = await db.query(
    `SELECT resolution, seen_amount, old_amount FROM campaign_price_alerts
      WHERE campaign_id = $1 AND opt_key = $2 AND resolution IN ('edited','kept','deferred')
      ORDER BY resolved_at DESC, id DESC LIMIT 1`, [campaignId, optKey]);
  const last = rows[0];
  return !!last && last.resolution === 'kept' && Number(last.seen_amount) === paid && Number(last.old_amount) === Number(current);
}

/**
 * 리뷰어 가격 신고(취소 사유 price · 캡처 금액 🚩) — 커밋된 취소·접수의 후처리. 예외를 던지지 않는다.
 * @param {{expected:number, paid:number}} [p.change] 결정 549 — 있으면 「가격 변동」 구매(그때의 기준·결제 금액). 없으면 종전 신고.
 * @param {{expected:number, paid:number}} [p.flagged] 결정 549 — 🚩 로 접수한 종전 신고의 금액. 이상한 값은 NULL 로 남기고 신고는 받는다.
 * @returns {{ok:boolean, action:'reported'|'alerted'|'duplicate'|'unknown_option'|'no_campaign'|'already_current'|'kept_amount'|'gone'|'invalid_change'|'disabled'|'error', reporters?:number}}
 */
async function recordPriceReport({ orderSubmissionId, phone8 = '', change = null, flagged = null, pool: dbPool } = {}) {
  if (!ENABLED || !orderSubmissionId) return { ok: false, action: 'disabled' };
  const amount = v => (Number.isInteger(v) && v > 0 && v < MAX_AMOUNT ? v : null);
  const chg = change ? { expected: amount(change.expected), paid: amount(change.paid) } : null;
  // 금액이 없는 변동 신고를 종전 신고로 둔갑시키지 않는다
  if (chg && (!chg.expected || !chg.paid)) return { ok: false, action: 'invalid_change' };
  const noted = chg || { expected: amount(flagged && flagged.expected), paid: amount(flagged && flagged.paid) };
  const db = dbPool || pool;
  let client;
  try {
    // 상품 판정 = 품절 신고와 같은 함수(신청 기록 → 주문의 옛 이름 → 하나뿐이면 그것 → 모르면 짐작하지 않는다)
    const tgt = await require('./campaignOptionPause.service')._resolveOrderTarget(db, orderSubmissionId);
    if (!tgt) return { ok: false, action: 'no_campaign' };
    if (tgt.optKey === null) {
      logger.warn(`[price-report] 가격 신고 상품 판정 불가(세지 않음) order=${orderSubmissionId} camp=${tgt.campaignId}`);
      return { ok: false, action: 'unknown_option' };
    }
    client = await db.connect();
    await client.query('BEGIN');
    // ★ 공고 행 먼저 잠근다 — 같은 상품에 신고 두 건이 동시에 와도 알림은 하나다.
    const { rows: camp } = await client.query('SELECT id FROM recruit_campaigns WHERE id = $1 FOR UPDATE', [tgt.campaignId]);
    if (!camp.length) { await client.query('ROLLBACK'); return { ok: false, action: 'no_campaign' }; }
    const key = [tgt.campaignId, tgt.optKey];
    let cur = null;
    const current = async () => cur || (cur = await _currentPrice(client, ...key));
    if (chg) {
      // ★ 결정 549 — 건너뛰기(행도 남기지 않는다): 마감·보관 · 이미 그 금액으로 고친 공고(옛 금액으로 신청해 둔 사람) · 「그대로 두기」로 답한 금액
      const c = await current();
      const skip = c.gone ? 'gone'
        : c.amount != null && _near(c.amount, chg.paid) ? 'already_current'
        : await _keptSameAmount(client, ...key, chg.paid, c.amount) ? 'kept_amount' : '';
      if (skip) { await client.query('ROLLBACK'); return { ok: true, action: skip }; }
    }
    const before = await _countedGroups(client, key, current);
    const values = [...key, String(orderSubmissionId), String(phone8 || '').slice(-8)];
    const ins = await client.query(
      `INSERT INTO campaign_price_reports (campaign_id, opt_key, order_submission_id, reporter, source, expected_amount, paid_amount)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (order_submission_id) DO NOTHING RETURNING id`,
      [...values, chg ? 'change' : '', noted.expected, noted.paid]);
    if (!ins.rows.length) {
      // 변동으로 세어 둔 주문을 리뷰어가 나중에 가격 사유로 취소 = 직접 신고(종전 신고의 동작을 잃지 않는다). 금액 기록은 남긴다.
      const up = chg ? { rows: [] } : await client.query(
        `UPDATE campaign_price_reports
            SET campaign_id = $1, opt_key = $2, reporter = COALESCE(NULLIF($4, ''), reporter), source = '', cleared_at = NULL, created_at = NOW()
          WHERE order_submission_id = $3 AND source = 'change' RETURNING id`, values);
      if (!up.rows.length) { await client.query('ROLLBACK'); return { ok: true, action: 'duplicate' }; }
    }
    const after = await _countedGroups(client, key, current);
    const reporters = Math.max(...after.map(g => g.who.size));
    let alert = null;
    if (reporters >= ALERT_REPORTERS) {
      // ★ 코드리뷰 P2: [결정 보류]로 닫은 뒤에는 **새 리뷰어**가 신고해야 다시 띄운다 — 이미 센 사람이 또 취소해도
      //   "한 명이 더 신고하면 다시 뜬다"는 약속과 달리 같은 2명으로 다시 뜨면 안 된다. 열린 알림이 있으면 수만 맞춘다.
      //   결정 549: 「새」 = 2명 이상인 묶음에 이전의 어느 묶음에도 함께 들어 있지 않던 사람이 생겼다(다른 금액 한 명으로는 안 뜬다).
      const { rows: openA } = await client.query(
        `SELECT 1 FROM campaign_price_alerts WHERE campaign_id = $1 AND opt_key = $2 AND resolved_at IS NULL`, key);
      const fresh = after.some(g => g.who.size >= ALERT_REPORTERS && !before.some(b => [...g.who].every(w => b.who.has(w))));
      if (openA.length || fresh) {
        // 2명 이상인 결제금액 묶음 중 가장 큰 것(동률 = 가장 최근) · 없으면 모름(NULL)
        const top = after.filter(g => g.amount != null && g.who.size >= ALERT_REPORTERS).sort((a, b) => b.who.size - a.who.size || b.latest - a.latest)[0];
        alert = await _upsertAlert(client, ...key, reporters, top ? top.amount : null);
      }
    }
    await client.query('COMMIT');
    logger.info(`[price-report] 가격 신고${chg ? '(변동)' : ''} camp=${tgt.campaignId} opt=${tgt.optKey || '-'} 신고자=${reporters}${alert ? ` → 알림 ${alert.id}` : ''}`);
    if (alert) {
      _emit({ alertId: alert.id, kind: 'report', campaignId: tgt.campaignId });
      _queueAeNotice(alert.id, db);   // ★ 기다리지 않는다 — 웹훅이 느려도 취소·접수 응답을 붙잡지 않는다
    }
    return { ok: true, action: alert ? 'alerted' : 'reported', reporters };
  } catch (e) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) { /* noop */ } }
    logger.warn(`[price-report] 가격 신고 처리 실패(취소는 유효): ${(e && e.message) || e}`);
    return { ok: false, action: 'error' };
  } finally {
    if (client) client.release();
  }
}

const _aePending = new Set();
function _queueAeNotice(alertId, db) {
  const p = _notifyAe(alertId, db).finally(() => _aePending.delete(p));
  _aePending.add(p);
}
/** 시험용 — 보내는 중인 AE 메모가 끝날 때까지. */
async function _flushAeNotices() { while (_aePending.size) await Promise.all([..._aePending]); }

/**
 * 결정 549 — 열린 가격 알림을 리뷰오더 등록자(AE)에게 인트라넷 처리메모로 알린다. 알림 하나에 한 번 · 예외를 던지지 않는다.
 *   오더 없음·삭제됨·등록자 빈 값 = 보내지 않는다. 개인정보(이름·전화·주문번호) 0.
 *   보내기 전에 ae_notified_at 을 먼저 차지하고(동시 신고 = 한 번), 전달 실패면 되돌려 다음 신고 때 다시 시도한다.
 *   [결정 보류] 뒤 같은 금액으로 다시 열린 알림은 다시 보내지 않는다(차지하지 않으므로 그 알림의 금액이 달라지면 보낸다).
 */
async function _notifyAe(alertId, db = pool) {
  if (String(process.env.PRICE_ALERT_AE_NOTICE || '').trim() === '0') return false;
  let claimed = false, delivered = false;
  try {
    const { rows } = await db.query(
      `SELECT a.campaign_id, a.opt_key, a.seen_amount, a.report_count, rc.title AS campaign_title,
              w.id, w.title, w.created_by, w.status
         FROM campaign_price_alerts a
         JOIN recruit_campaigns rc ON rc.id = a.campaign_id
         JOIN work_orders w ON w.id = rc.source_work_order_id
        WHERE a.id = $1 AND a.resolved_at IS NULL AND a.ae_notified_at IS NULL
          AND w.deleted_at IS NULL AND TRIM(COALESCE(w.created_by, '')) <> ''`, [alertId]);
    const a = rows[0];
    if (!a) return false;
    const cid = String(a.campaign_id), optKey = String(a.opt_key || '');
    const seen = Number(a.seen_amount) || 0;
    const cur = await _currentPrice(db, cid, optKey);
    if (cur.gone || (seen && cur.amount != null && _near(cur.amount, seen))) return false;   // 마감 · 그사이 금액을 고쳤다
    const { rows: prior } = await db.query(
      `SELECT resolution, seen_amount, ae_notified_at FROM campaign_price_alerts
        WHERE campaign_id = $1 AND opt_key = $2 AND id < $3 ORDER BY id DESC LIMIT 50`, [cid, optKey, alertId]);
    for (const p of prior) {
      if (p.resolution !== 'deferred') break;
      if (!p.ae_notified_at) continue;
      if ((Number(p.seen_amount) || 0) === seen) return false;
      break;
    }
    let label = a.campaign_title;
    if (optKey) {
      const { rows: o } = await db.query(
        `SELECT product_name, unit_kind FROM campaign_options WHERE campaign_id = $1 AND opt_key = $2`, [cid, optKey]);
      label = _sync().optionLineHead({ optKey, productName: o[0] && o[0].product_name, unitKind: o[0] && o[0].unit_kind });
    }
    let was = cur.amount == null ? 0 : Number(cur.amount);
    if (!was && seen) {
      const { rows: r } = await db.query(
        `SELECT expected_amount FROM campaign_price_reports
          WHERE campaign_id = $1 AND opt_key = $2 AND paid_amount = $3 ORDER BY id DESC LIMIT 1`, [cid, optKey, seen]);
      was = Number(r[0] && r[0].expected_amount) || 0;
    }
    const won = n => Number(n).toLocaleString('ko-KR');
    const clean = String(label || '').replace(/\s+/g, ' ').trim();
    const name = clean ? `"${clean}" ` : '';
    // 「실제 결제 N원」의 인원 = 보내는 시점의 그 금액 묶음(report_count 는 다른 금액을 낸 사람까지 센다). 2명이 안 되면 금액을 말하지 않는다.
    const group = seen ? (await _countedGroups(db, [cid, optKey], async () => cur)).find(g => g.amount === seen) : null;
    const same = group ? group.who.size : 0;
    const count = Number(a.report_count) || ALERT_REPORTERS;
    const memo = same >= ALERT_REPORTERS
      ? `[가격 변동] ${name}실제 결제금액이 공고와 달라요. ${was ? `공고 ${won(was)}원 → ` : ''}실제 결제 ${won(seen)}원 (리뷰어 ${same}명). 스토어 가격을 확인해 주세요.`
      : `[가격 신고] ${name}리뷰어 ${count}명이 공고 금액과 스토어 가격이 다르다고 알렸어요.${was ? ` 지금 공고 금액 ${won(was)}원.` : ''} 스토어 가격을 확인해 주세요.`;

    const claim = await db.query(
      `UPDATE campaign_price_alerts SET ae_notified_at = NOW() WHERE id = $1 AND ae_notified_at IS NULL RETURNING id`, [alertId]);
    if (!claim.rows.length) return false;
    claimed = true;
    const intranet = require('./intranetMemo.service');
    const by = '리뷰웹 자동알림', at = new Date().toISOString();
    const out = await intranet.pushIntranetMemo({ id: a.id, title: a.title, created_by: a.created_by, status: a.status }, memo, by, at);
    delivered = !!out.delivered;
    await intranet.appendMemoLog(db, a.id, { memo, by, at, delivered, error: out.deliverError, kind: 'price_alert' });
    if (!delivered) logger.warn(`[price-report] AE 가격 알림 전달 실패(다음 신고 때 다시) alert=${alertId}: ${out.deliverError}`);
    return delivered;
  } catch (e) {
    logger.warn(`[price-report] AE 가격 알림 처리 실패(신고는 유효) alert=${alertId}: ${(e && e.message) || e}`);
    return false;
  } finally {
    if (claimed && !delivered) {
      try { await db.query(`UPDATE campaign_price_alerts SET ae_notified_at = NULL WHERE id = $1`, [alertId]); }
      catch (e) { logger.warn(`[price-report] AE 알림 표시 되돌리기 실패 alert=${alertId}: ${(e && e.message) || e}`); }
    }
  }
}

/**
 * 읽기 전용 일괄 상세. 신고 행을 기준으로 주문을 정확히 연결한다.
 * 신청 명의는 같은 주문에 연결되고 신고자의 끝 8자리가 맞는 것만, 주문 명의도 같은 검증 후 사용.
 * LATERAL 1건 + EXISTS로 신청/로그 중복이 신고 행을 늘리지 않게 한다.
 * 현재 기록은 당시 신고 통로를 확정하지 못한다(두 근거가 있으면 둘 다 표시).
 * 실패는 null — 신고 0건으로 꾸미지 않는다. 개인정보는 이 직원용 응답에만 가산한다.
 */
async function _reportersForCampaigns(db, campaignIds) {
  if (!campaignIds.length) return [];
  try {
    const { rows } = await db.query(
      `SELECT r.id, r.campaign_id, r.opt_key, r.order_submission_id AS order_id, r.created_at,
              COALESCE(app.applicant_name, CASE WHEN ident.matches THEN os.orderer END) AS reporter_name,
              COALESCE(app.applicant_phone, CASE WHEN ident.matches THEN ident.phone END) AS reporter_phone,
              os.capture_flags, r.expected_amount, r.paid_amount,
              EXISTS (SELECT 1 FROM reviewer_event_logs ev
                       WHERE ev.order_submission_id::text = r.order_submission_id
                         AND ev.event_type = 'order_canceled_by_reviewer'
                         AND ev.context->>'reasonKey' = 'price') AS price_cancel
         FROM campaign_price_reports r
         LEFT JOIN order_submissions os ON os.id::text = r.order_submission_id
         LEFT JOIN LATERAL (
           SELECT regexp_replace(COALESCE(os.phone,''), '[^0-9]', '', 'g') AS phone,
                  r.reporter ~ '^[0-9]{8}$'
                  AND length(regexp_replace(COALESCE(os.phone,''), '[^0-9]', '', 'g')) BETWEEN 10 AND 15
                  AND right(regexp_replace(COALESCE(os.phone,''), '[^0-9]', '', 'g'),8) = r.reporter AS matches
         ) ident ON TRUE
         LEFT JOIN LATERAL (
           SELECT ca.applicant_name,
                  regexp_replace(ca.applicant_phone, '[^0-9]', '', 'g') AS applicant_phone
             FROM campaign_applications ca
            WHERE os.id IS NOT NULL AND ca.campaign_id = r.campaign_id
              AND (ca.id = os.campaign_application_id OR ca.order_submission_id = os.id)
              AND r.reporter ~ '^[0-9]{8}$'
              AND length(regexp_replace(COALESCE(ca.applicant_phone,''), '[^0-9]', '', 'g')) BETWEEN 10 AND 15
              AND right(regexp_replace(COALESCE(ca.applicant_phone,''), '[^0-9]', '', 'g'),8) = r.reporter
            ORDER BY (ca.id = os.campaign_application_id) DESC NULLS LAST, ca.applied_at DESC NULLS LAST, ca.id DESC
            LIMIT 1
         ) app ON TRUE
        WHERE r.campaign_id = ANY($1::text[]) AND r.cleared_at IS NULL
          AND (EXISTS (SELECT 1 FROM campaign_options co WHERE co.campaign_id = r.campaign_id AND co.opt_key = r.opt_key AND COALESCE(co.status,'active') <> 'closed')
               OR (r.opt_key = '' AND NOT EXISTS (SELECT 1 FROM campaign_options lo WHERE lo.campaign_id = r.campaign_id AND COALESCE(lo.status,'active') <> 'closed')))
        ORDER BY r.created_at DESC, r.id DESC`, [[...new Set(campaignIds.map(String))]]);
    return rows.map(r => {
      const capture = _parseWd(r.capture_flags);
      const flags = capture && Array.isArray(capture.flags) ? capture.flags : [];
      const price = flags.find(f => f && (f.code === 'price_diff' || f.code === 'price_over'));
      const sources = [];
      if (price) sources.push('capture_price_check');
      const changed = !price && r.paid_amount != null;   // 결정 549 — 🚩 근거는 없고 변동 금액 기록이 있다
      if (changed) sources.push('price_change');
      if (r.price_cancel) sources.push('reviewer_price_cancel');
      const amount = v => v != null && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : null;
      return {
        reportId: String(r.id), campaignId: String(r.campaign_id), optKey: r.opt_key,
        orderSubmissionId: String(r.order_id), name: r.reporter_name || null, phone: r.reporter_phone || null,
        reportedAt: r.created_at, sources, routeConfirmed: false,
        evidenceLevel: sources.length ? 'record_evidence' : 'unknown',
        reason: sources.length ? [price ? '금액 차이 검사 기록' : '', changed ? '구매 금액이 공고와 다름' : '', r.price_cancel ? '직접 가격 신고(가격 사유 취소) 기록' : ''].filter(Boolean).join(' · ') : '신고 경로 확인 안 됨',
        expectedAmount: price ? amount(price.expected) : changed ? amount(r.expected_amount) : null,
        paidAmount: price ? amount(price.paid) : changed ? amount(r.paid_amount) : null,
      };
    });
  } catch (_) {
    // 오류 전문에 개인정보가 실릴 수 있어 고정 문구만 남긴다.
    logger.warn('[price-report] 신고자 상세를 불러오지 못함');
    return null;
  }
}

/**
 * 열린 알림 목록(관리자 전원 공용). 공고·상품이 사라졌거나 마감·보관된 알림은 정리한다.
 * @returns {{ok:true, items:Array}}
 */
async function listOpenAlerts({ pool: dbPool } = {}) {
  if (!ENABLED) return { ok: true, items: [], disabled: true };
  const db = dbPool || pool;
  const { rows } = await db.query(
    `SELECT a.id, a.campaign_id, a.opt_key, a.report_count, a.created_at, a.updated_at,
            rc.title, rc.thumbnail_url, rc.manager, rc.linked_tab_name, co.thumbnail_url AS opt_thumb
       FROM campaign_price_alerts a
       LEFT JOIN recruit_campaigns rc ON rc.id = a.campaign_id
       LEFT JOIN campaign_options co ON co.campaign_id = a.campaign_id AND co.opt_key = a.opt_key AND a.opt_key <> ''
      WHERE a.resolved_at IS NULL
      ORDER BY a.created_at DESC
      LIMIT 50`);
  const gone = [];
  const items = [];
  for (const r of rows) {
    const cur = r.title ? await _currentPrice(db, r.campaign_id, r.opt_key) : { gone: true };
    if (cur.gone) { gone.push(r.id); continue; }
    items.push({
      id: Number(r.id), campaignId: String(r.campaign_id), optKey: r.opt_key, hasOptions: r.opt_key !== '',
      reportCount: Number(r.report_count) || 0, createdAt: r.created_at, updatedAt: r.updated_at,
      title: r.title || '', thumbnailUrl: r.opt_thumb || r.thumbnail_url || '', manager: r.manager || '',
      tabName: r.linked_tab_name || '',
      currentAmount: cur.amount == null ? null : Number(cur.amount),
      editable: !!cur.editable, notEditableWhy: cur.editable ? '' : (cur.why || ''),
    });
  }
  if (gone.length) _closeGone(db, gone).catch(() => {});
  const reporters = await _reportersForCampaigns(db, items.map(it => it.campaignId));
  for (const it of items) it.reporters = reporters === null ? null : reporters.filter(r => r.campaignId === it.campaignId && r.optKey === it.optKey);
  return { ok: true, items };
}

/**
 * 공고·상품이 사라졌거나 마감·보관된 알림을 닫고 **그 상품의 쌓인 신고도 정리**한다(코드리뷰 P2) —
 * 신고만 남으면 카드에 계속 "신고 N명"이 보이고, 같은 이름으로 다시 열었을 때 옛 신고까지 센다.
 */
async function _closeGone(db, ids) {
  const { rows } = await db.query(
    `UPDATE campaign_price_alerts SET resolved_at = NOW(), resolved_by = 'system', resolution = 'gone', updated_at = NOW()
      WHERE id = ANY($1::bigint[]) AND resolved_at IS NULL RETURNING campaign_id, opt_key`, [ids]);
  for (const r of rows) {
    await db.query(`UPDATE campaign_price_reports SET cleared_at = NOW() WHERE campaign_id = $1 AND opt_key = $2 AND cleared_at IS NULL`, [r.campaign_id, r.opt_key]);
  }
}

/** 금액 쓰기 — 호출자가 공고 행을 잠근 트랜잭션 안에서 부른다(잠금 순서: 공고 → 상품). */
async function _writePriceInTx(client, cid, optKey, amount) {
  if (optKey !== '') {
    const r = await client.query(
      `UPDATE campaign_options SET pay_amount = $3, updated_at = NOW()
        WHERE campaign_id = $1 AND opt_key = $2 AND COALESCE(status,'active') <> 'closed' RETURNING id, product_name, unit_kind`, [cid, optKey, amount]);
    if (!r.rows.length) return { ok: false, code: 409, error: GONE };
    // ★ 실측(2026-10-21): 리뷰어 공고 화면은 선택 상품 금액과 함께 안내 글(상품별 「결제금액 N원」 줄)도 보여 준다 —
    //   그 상품 줄도 같이 고친다(안 고치면 한 화면에 8,500원·9,190원이 같이 뜬다). 규칙은 인트라넷 금액 전파와 같은 함수.
    const { rows: wr } = await client.query('SELECT work_detail FROM recruit_campaigns WHERE id = $1', [cid]);
    const wdo = _parseWd(wr[0] && wr[0].work_detail);
    if (wdo) {
      const before = String(wdo.productLines == null ? '' : wdo.productLines);
      const after = _sync().replaceOptionAmountInProductLines(before, { optKey, productName: r.rows[0].product_name, unitKind: r.rows[0].unit_kind }, amount);
      if (after !== before) {
        await client.query('UPDATE recruit_campaigns SET work_detail = $2::jsonb, updated_at = NOW() WHERE id = $1',
          [cid, JSON.stringify(Object.assign({}, wdo, { productLines: after }))]);
      }
    }
    return { ok: true };
  }
  const { rows } = await client.query('SELECT work_detail FROM recruit_campaigns WHERE id = $1', [cid]);
  const wd = _parseWd(rows[0] && rows[0].work_detail);
  if (!wd) return { ok: false, code: 409, error: '공고 내용을 읽지 못했어요. 모집공고 수정에서 고쳐 주세요.' };
  const lines = String(wd.productLines == null ? '' : wd.productLines);
  const inText = _sync().distinctAmountsInText(lines);
  if (inText.length > 1) return { ok: false, code: 409, error: '공고 글에 금액이 여러 개라 여기서 고칠 수 없어요. 모집공고 수정에서 고쳐 주세요.' };
  const nextWd = Object.assign({}, wd, {
    payAmount: amount,
    productLines: inText.length === 1 ? _sync().replaceAmountInProductLines(lines, amount) : lines,
  });
  await client.query('UPDATE recruit_campaigns SET work_detail = $2::jsonb, updated_at = NOW() WHERE id = $1', [cid, JSON.stringify(nextWd)]);
  return { ok: true };
}

/** 리뷰오더 금액까지 바뀌는 공고면 그 연결(양방향 스위치 campaign_edit on + findBidirLink) · 아니면 null. */
async function _priceLink(db, cid) {
  const { readBidirSwitch } = require('../utils/bidirSwitch');
  if ((await readBidirSwitch(db)).campaign_edit !== 'on') return null;
  const { findBidirLink } = require('./campaignSharedSave.service');
  return findBidirLink(db, cid);
}

/**
 * ★ 결정 280(사용자 확정 2026-10-23 「가」): 리뷰오더와 양방향으로 맞춰지는 공고면 [금액 고치기]를 공고 창 금액 수정과 **같은 길**로 보낸다 —
 *   리뷰오더(작업오더) 상품 금액을 공유 저장으로 바꾸고, 공고 금액은 그 투영이 따라 바꾼다(공고만 바꾸면 두 곳이 갈라지고,
 *   다음 리뷰오더 수정 때 금액 전파가 옛 금액으로 되돌린다).
 *   연결 공고가 아니거나 · 스위치(campaign_edit)가 꺼졌거나 · 알림이 이미 처리됐거나 · 그대로 고칠 수 없는 경우(마감·같은 금액·금액 여럿)는
 *   null — 종전 경로(아래 트랜잭션)가 같은 판정·같은 안내로 처리한다.
 * ★ 공유 저장은 자기 트랜잭션·잠금 순서(오더 단위 잠금 → 오더 → 공고)를 쓴다 — 알림 트랜잭션 **밖에서 먼저** 부른다(안에서 부르면 잠금이 거꾸로 걸린다).
 *   같은 알림·같은 금액은 opId 로 한 번만 쓴다(두 사람이 동시에 눌러도 오더 버전이 두 번 오르지 않는다).
 * 결정 551(게시 전 확인): `seen` 을 주면 지금 금액이 그 값일 때만 쓰고, 그사이 리뷰오더가 바뀌었으면 덮지 않는다.
 *   `target`({campaignId, optKey}) = 알림 번호 없이 부르는 길. 알림 길(둘 다 없음)의 동작·문구·opId 는 그대로다.
 * @returns {Promise<null | {response:object} | {applied:true, oldAmount:number|null, workOrderId:string, version:number}>}
 */
async function _editLinkedPrice({ db, aid, amount, who, seen, target }) {
  let a = target && { campaign_id: target.campaignId, opt_key: target.optKey };
  if (!a) {
    const { rows } = await db.query(`SELECT campaign_id, opt_key, resolved_at FROM campaign_price_alerts WHERE id = $1`, [aid]);
    a = rows[0];
    if (!a || a.resolved_at) return null;
  }
  const cid = String(a.campaign_id);
  const optKey = String(a.opt_key || '');
  const link = await _priceLink(db, cid);
  if (!link) return null;
  const cur = await _currentPrice(db, cid, optKey);
  if (cur.gone || !cur.editable || (cur.amount != null && Number(cur.amount) === amount)) return null;
  // ★ 순서가 중요하다 — 기준 버전(link)을 먼저 읽고 금액을 읽는다. 그 뒤의 저장은 버전 충돌(block)로 걸린다.
  if (seen !== undefined && cur.amount !== seen) return { response: _changed() };
  const { rows: campOptions } = await db.query('SELECT * FROM campaign_options WHERE campaign_id = $1', [cid]);
  let body;
  const base = Number(link.wo.sync_version) || 0;
  const { rows: snap } = await db.query('SELECT state FROM work_order_shared_snapshots WHERE work_order_id = $1 AND sync_version = $2', [link.wo.id, base]);
  const fail = (code, error) => ({ response: { ok: false, code, error } });
  if (!snap.length) return fail(409, '리뷰오더와 맞춰지는 공고인데 기준 정보를 찾지 못했어요. 모집공고 수정에서 금액을 고쳐 주세요.');
  if (optKey !== '') {
    const live = campOptions.filter(r => String(r.status || '') !== 'deleted');
    if (!live.some(r => String(r.opt_key || '') === optKey)) return null;
    /* ★★ 옵션표는 **줄 전부**를 보낸다 — 계획은 안 보낸 줄을 "지웠다"로 읽는다(시험 실측 2026-10-23: 한 줄만 보냈더니 다른 옵션이 오더에서 지워졌다).
       인원·일건수는 기준(오더) 값 그대로 보내 "안 고침"으로 읽히게 하고, 상태(열림·마감)는 공고 값 그대로(구조 변경 0). 그 줄의 금액만 바꾼다. */
    const { projectOrderToCampaign } = require('../utils/orderToCampaignProjection');
    const baseRows = new Map(projectOrderToCampaign(snap[0].state).options.map(r => [r.key, r]));
    body = { options: live.map(r => {
      const key = String(r.unit_kind || '') === 'product' ? `${r.opt_key}|` : `${r.product_name}|${r.opt_key}`;
      const br = baseRows.get(key);
      return {
        optKey: r.opt_key, unitKind: r.unit_kind, productName: r.product_name,
        status: String(r.status || 'active') === 'closed' ? 'closed' : 'active',
        recruitTotal: br ? br.recruit_total : r.recruit_total, dailyLimit: br ? br.daily_limit : r.daily_limit,
        payAmount: String(r.opt_key || '') === optKey ? amount : (br ? br.pay_amount : r.pay_amount),
      };
    }) };
  } else {
    const lines = String(link.camp.work_detail.productLines == null ? '' : link.camp.work_detail.productLines);
    body = { work_detail: { productLines: _sync().replaceAmountInProductLines(lines, amount) } };
  }
  const { planCampaignMoneyEdit } = require('../utils/campaignSharedEdit');
  const plan = planCampaignMoneyEdit({ baseState: snap[0].state, camp: link.camp, body, campOptions });
  if (plan.unmappable.length) {
    return fail(409, '리뷰오더와 맞춰지는 공고라 여기서는 이 금액을 고칠 수 없어요(' + [...new Set(plan.unmappable.map(u => u.label))].join(', ') + '). 모집공고 수정이나 리뷰오더에서 고쳐 주세요.');
  }
  if (!Object.keys(plan.mine).length) return null;   // 리뷰오더는 이미 그 금액 — 공고만 맞추면 된다(종전 경로)
  // ★ fail-closed — 이 길은 금액 한 칸만 바꾼다. 계획에 금액 말고 다른 변경(구조·인원·주소…)이 끼면 쓰지 않는다(공고가 오더와 이미 갈라진 경우 등).
  const extra = Object.keys(plan.mine).filter(k => k !== 'product_options_json');
  if (extra.length || plan.changed.some(c => !/^결제금액/.test(String(c)))) {
    logger.warn(`[price-report] 연결 공고 금액 고치기 — 금액 말고 다른 변경이 섞여 멈춤 alert=${aid || '-'} camp=${cid} mine=${Object.keys(plan.mine).join(',')} changed=${plan.changed.join(',')}`);
    return fail(409, '리뷰오더와 공고의 다른 칸이 서로 달라 여기서는 금액만 고칠 수 없어요. 「오더·공고 다름」에서 먼저 맞추거나 모집공고 수정에서 고쳐 주세요.');
  }
  // 결정 551: 본 금액이 있는 길은 그사이 저장을 덮지 않는다. 알림이 없는 길의 opId 에는 기준 버전을 넣는다
  //   (같은 금액으로 되돌아갔다가 다시 고칠 때 옛 저장 번호로 "이미 했다" 처리되지 않게).
  const guard = seen === undefined ? {} : { conflictPolicy: 'block' };
  if (target) Object.assign(guard, { actor: `게시 전 가격 확인(${who || '관리자'})`, opId: `publish_price_${cid}_${optKey}_${amount}_v${base}` });
  const { applySharedPatch } = require('./sharedPatch.service');
  const out = await applySharedPatch({
    workOrderId: link.wo.id, mine: plan.mine, baseVersion: base, origin: 'campaign', conflictPolicy: 'last_writer',
    actor: `가격 신고 처리(${who || '관리자'})`, opId: `price_alert_${aid}_${amount}`,
    ...guard,
  });
  // 같은 저장이 이미 들어갔거나(두 번 누름) 그사이 다른 값이 저장됐다 = 본 금액이 낡았다
  if (seen !== undefined && out.body && (out.body.idempotent || out.body.code === 'field_conflict')) return { response: _changed() };
  if (out.status !== 200) return fail(out.status, (out.body && out.body.error) || '리뷰오더 금액을 바꾸지 못했어요. 모집공고 수정에서 고쳐 주세요.');
  logger.info(`[price-report] 연결 공고 금액 → 리뷰오더 공유 저장 alert=${aid || '-'} camp=${cid} opt=${optKey || '-'} ${cur.amount}→${amount} v=${out.body && out.body.sync_version}`);
  return { applied: true, oldAmount: cur.amount == null ? null : Number(cur.amount), workOrderId: link.wo.id, version: Number(out.body && out.body.sync_version) || 0 };
}

/**
 * 공유 저장은 끝났는데(applied) 잠근 공고의 금액이 넣은 금액과 다르다 — 그사이 더 새 저장이 있었는가(PR 2042 리뷰).
 * 리뷰오더 버전이 내 저장 그대로면 공고만 안 따라온 것(공고를 맞춘다) · 올랐으면 남의 새 값(덮으면 공고와 리뷰오더가 갈라진다).
 */
async function _newerShared(client, linked) {
  const { rows } = await client.query('SELECT sync_version FROM work_orders WHERE id = $1', [linked.workOrderId]);
  return !rows.length || Number(rows[0].sync_version) !== linked.version;
}

async function _clearReports(client, cid, optKey) {
  await client.query(
    `UPDATE campaign_price_reports SET cleared_at = NOW() WHERE campaign_id = $1 AND opt_key = $2 AND cleared_at IS NULL`, [cid, optKey]);
}

/** 공고 활동 기록 — 실패가 금액 수정을 되돌리지 않게 SAVEPOINT 로 격리(호출자 트랜잭션 안). */
async function _logPriceEdit(client, cid, who, detail) {
  await client.query('SAVEPOINT price_edit_log');
  try {
    await client.query(
      `INSERT INTO campaign_plan_events (campaign_id, actor, action, detail) VALUES ($1, $2, $3, $4::jsonb)`,
      [cid, who, 'price_edited', JSON.stringify(detail)]);
    await client.query('RELEASE SAVEPOINT price_edit_log');
  } catch (e) {
    await client.query('ROLLBACK TO SAVEPOINT price_edit_log');
    logger.warn(`[price-report] 기록 실패(금액 수정은 유효): ${(e && e.message) || e}`);
  }
}

/**
 * 결정 551 — 게시 전 가격 확인의 [금액 고치고 게시]. 알림 번호 없이 상품 하나의 1건당 금액을 고친다.
 * 지금 금액이 사람이 본 금액(seenAmount)일 때만 쓴다. 연결 공고는 리뷰오더까지(_editLinkedPrice).
 * 열린 가격 알림이 있으면 resolveAlert(edit) 로 처리해 팝업도 같이 닫는다. 신고 스위치가 꺼져 있어도 금액은 고친다.
 * @returns {{ok:true, oldAmount, newAmount, linked:boolean} | {ok:false, code:number, error:string, reason?:'amount_changed'}}
 */
async function editCampaignPrice({ campaignId, optKey = '', amount, seenAmount, by = '', pool: dbPool } = {}) {
  const db = dbPool || pool;
  const cid = String(campaignId || '');
  const key = String(optKey || '');
  const who = String(by || '').slice(0, 100);
  const next = Number(amount);
  if (!_validAmount(next)) return { ok: false, code: 400, error: BAD_AMOUNT };
  // 사람이 본 화면 기준으로 먼저 거른다 — 어느 것에 걸려도 쓰기 0
  const before = await _currentPrice(db, cid, key);
  if (before.gone) return { ok: false, code: 409, error: GONE };
  if (!before.editable) return _notEditable(before.why);
  if (before.amount !== seenAmount) return _changed();
  if (before.amount === next) return { ok: false, code: 400, error: '지금 금액과 같아요. 금액이 맞으면 [가격 같음, 게시]를 눌러 주세요.' };
  const linkedCampaign = !!(await _priceLink(db, cid));

  if (ENABLED) {
    const { rows } = await db.query(
      `SELECT id FROM campaign_price_alerts WHERE campaign_id = $1 AND opt_key = $2 AND resolved_at IS NULL`, [cid, key]);
    if (rows.length) {
      const out = await resolveAlert({ id: rows[0].id, action: 'edit', amount: next, by: who, seenAmount, pool: db });
      if (!out.ok) return out;
      // 그사이 다른 사람이 알림을 처리했으면 아래 길에서 지금 금액을 다시 보고 판단한다
      if (!out.already) return { ok: true, oldAmount: out.oldAmount, newAmount: next, linked: linkedCampaign };
    }
  }

  // ★ 연결 공고의 공유 저장은 트랜잭션 밖에서 먼저(잠금 순서 — _editLinkedPrice 주석)
  const linked = await _editLinkedPrice({ db, amount: next, who, seen: seenAmount, target: { campaignId: cid, optKey: key } });
  if (linked && linked.response) return linked.response;
  const applied = !!(linked && linked.applied);
  const client = await db.connect();
  let closed = [], oldAmount;
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM recruit_campaigns WHERE id = $1 FOR UPDATE', [cid]);
    const cur = await _currentPrice(client, cid, key);
    const stop = cur.gone ? { ok: false, code: 409, error: GONE }
      : !cur.editable ? _notEditable(cur.why)
      : !applied && cur.amount !== seenAmount ? _changed() : null;
    if (stop) { await client.query('ROLLBACK'); return stop; }
    // 공유 저장이 이미 공고까지 맞췄으면 다시 쓰지 않는다
    if (!applied || cur.amount !== next) {
      if (applied && await _newerShared(client, linked)) { await client.query('ROLLBACK'); return _changed(); }
      const w = await _writePriceInTx(client, cid, key, next);
      if (!w.ok) { await client.query('ROLLBACK'); return w; }
    }
    oldAmount = applied ? linked.oldAmount : cur.amount;
    // 신고 스위치가 꺼져 있거나 그사이 열린 알림이 남아 있으면 같이 닫는다
    ({ rows: closed } = await client.query(
      `UPDATE campaign_price_alerts SET resolved_at = NOW(), resolved_by = $3, resolution = 'edited', old_amount = $4, new_amount = $5, updated_at = NOW()
        WHERE campaign_id = $1 AND opt_key = $2 AND resolved_at IS NULL RETURNING id`, [cid, key, who, oldAmount, next]));
    await _clearReports(client, cid, key);
    await _logPriceEdit(client, cid, who, { optKey: key, from: oldAmount, to: next, via: 'publish_check' });
    await client.query('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    throw e;
  } finally {
    client.release();
  }
  for (const a of closed) _emit({ alertId: Number(a.id), kind: 'resolved', campaignId: cid });
  logger.info(`[price-report] 게시 전 확인 금액 수정 camp=${cid} opt=${key || '-'} ${oldAmount}→${next} by=${who}`);
  return { ok: true, oldAmount, newAmount: next, linked: linkedCampaign };
}

/**
 * 알림 처리. action:
 *   edit  — [금액 고치기] 공고 금액을 amount 로 바꾸고 신고 정리 · 이력 'edited'(전 → 후)
 *   keep  — [금액 맞음 — 그대로 두기] 신고 정리 · 이력 'kept'
 *   defer — [결정 보류] 알림만 닫는다 · **신고는 남긴다**(다음 신고 1건이면 다시 뜬다) · 이력 'deferred'
 * ★ 공고 행을 잠근 뒤 알림을 다시 읽는다 — 두 사람이 동시에 누르면 늦은 쪽은 "이미 처리됨 · 처리한 사람".
 * seenAmount(결정 551) — 주면 지금 금액이 그 값일 때만 고친다. 안 주면 종전 그대로.
 */
async function resolveAlert({ id, action, amount, by = '', seenAmount, pool: dbPool } = {}) {
  const db = dbPool || pool;
  const aid = Number(id);
  if (!Number.isInteger(aid) || aid <= 0) return { ok: false, code: 400, error: '잘못된 요청입니다.' };
  if (!['edit', 'keep', 'defer'].includes(action)) return { ok: false, code: 400, error: '잘못된 요청입니다.' };
  let next = null;
  if (action === 'edit') {
    // ★ 코드리뷰 P2: 끄는 스위치가 꺼져 있으면 금액을 바꾸지 않는다(남아 있던 팝업·직접 호출 포함). 그대로/보류는 받는다(알림 정리).
    if (!ENABLED) return { ok: false, code: 400, error: '지금은 가격 신고 기능이 꺼져 있어요. 금액은 모집공고 수정에서 고쳐 주세요.' };
    next = Number(amount);
    if (!_validAmount(next)) return { ok: false, code: 400, error: BAD_AMOUNT };
  }
  const who = String(by || '').slice(0, 100);
  const { rows: pre } = await db.query(`SELECT campaign_id FROM campaign_price_alerts WHERE id = $1`, [aid]);
  if (!pre.length) return { ok: false, code: 404, error: '알림을 찾을 수 없어요.' };
  // ★ 결정 280: 연결 공고면 리뷰오더까지 같은 길로(알림 트랜잭션 밖에서 먼저 — 잠금 순서)
  const linked = action !== 'edit' ? null
    : seenAmount === undefined ? await _editLinkedPrice({ db, aid, amount: next, who })
    : await _editLinkedPrice({ db, aid, amount: next, who, seen: seenAmount });
  if (linked && linked.response) return linked.response;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM recruit_campaigns WHERE id = $1 FOR UPDATE', [pre[0].campaign_id]);
    const { rows } = await client.query(
      `SELECT id, campaign_id, opt_key, resolved_at, resolved_by, resolution FROM campaign_price_alerts WHERE id = $1 FOR UPDATE`, [aid]);
    const a = rows[0];
    if (!a) { await client.query('ROLLBACK'); return { ok: false, code: 404, error: '알림을 찾을 수 없어요.' }; }
    if (a.resolved_at) { await client.query('ROLLBACK'); return { ok: true, already: true, resolvedBy: a.resolved_by || '', resolution: a.resolution || '' }; }
    const cid = String(a.campaign_id);
    const cur = await _currentPrice(client, cid, a.opt_key);
    if (cur.gone) {
      await _closeGone(client, [aid]);
      await client.query('COMMIT');
      _emit({ alertId: aid, kind: 'resolved', campaignId: cid });
      return { ok: false, code: 409, error: '공고나 상품이 마감·보관돼 알림을 닫았어요.' };
    }
    if (action === 'edit') {
      if (!cur.editable) {
        await client.query('ROLLBACK');
        return _notEditable(cur.why);
      }
      if (seenAmount !== undefined && !(linked && linked.applied) && cur.amount !== seenAmount) {
        await client.query('ROLLBACK');
        return _changed();
      }
      if (linked && linked.applied) {
        // 리뷰오더 공유 저장이 공고 금액도 바꿨다(투영). 혹시 공고가 안 따라왔으면(투영 생략) 공고만 맞춘다 — 오더는 이미 그 금액이다.
        if (cur.amount == null || Number(cur.amount) !== next) {
          if (await _newerShared(client, linked)) { await client.query('ROLLBACK'); return _changed(); }
          const w = await _writePriceInTx(client, cid, a.opt_key, next);
          if (!w.ok) { await client.query('ROLLBACK'); return w; }
        }
        cur.amount = linked.oldAmount;   // 이력의 "전" 금액 = 공유 저장 전 금액
      } else {
        if (cur.amount != null && Number(cur.amount) === next) {
          await client.query('ROLLBACK');
          return { ok: false, code: 400, error: '지금 금액과 같아요. 금액이 맞으면 [금액 맞음 — 그대로 두기]를 눌러 주세요.' };
        }
        const w = await _writePriceInTx(client, cid, a.opt_key, next);
        if (!w.ok) { await client.query('ROLLBACK'); return w; }
      }
    }
    const resolution = action === 'edit' ? 'edited' : (action === 'keep' ? 'kept' : 'deferred');
    await client.query(
      `UPDATE campaign_price_alerts SET resolved_at = NOW(), resolved_by = $2, resolution = $3, old_amount = $4, new_amount = $5, updated_at = NOW()
        WHERE id = $1`, [aid, who, resolution, cur.amount == null ? null : Number(cur.amount), next]);
    // 고쳤거나 맞다고 판단했다 → 쌓인 신고를 정리한다(다음 가격 신고는 처음부터 센다)
    if (action !== 'defer') await _clearReports(client, cid, a.opt_key);
    if (action === 'edit') await _logPriceEdit(client, cid, who, { optKey: a.opt_key, from: cur.amount, to: next, via: 'price_report' });
    await client.query('COMMIT');
    _emit({ alertId: aid, kind: 'resolved', campaignId: cid });
    logger.info(`[price-report] 알림 처리 id=${aid} ${resolution} camp=${cid} opt=${a.opt_key || '-'} ${cur.amount}→${next == null ? '-' : next} by=${who}`);
    return { ok: true, resolution, oldAmount: cur.amount, newAmount: next };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    throw e;
  } finally {
    client.release();
  }
}

/**
 * 작업조건 카드용 — 상품별 쌓인 가격 신고 수 + 최근 처리 이력 + 별도 신고자 상세.
 * 기본 조회 실패 = null, 상세만 실패 = reporters:null(화면에서 실패 안내). open/history 기존 계약 불변.
 * @returns {{open:Array<{optKey,reports}>, history:Array<{optKey,resolution,oldAmount,newAmount,by,at}>, reporters:Array|null}|null}
 */
async function priceReportsForCampaign(db, campaignId) {
  if (!campaignId) return null;
  try {
    const q = db || pool;
    // ★ 살아 있는 상품(또는 상품이 없을 때 공고 전체)의 신고만 — 마감·삭제된 상품의 남은 신고를 카드에 띄우지 않는다
    const { rows: open } = await q.query(
      `SELECT r.opt_key, COUNT(DISTINCT COALESCE(NULLIF(r.reporter, ''), 'order:' || r.order_submission_id)) AS who
         FROM campaign_price_reports r
        WHERE r.campaign_id = $1 AND r.cleared_at IS NULL
          AND (EXISTS (SELECT 1 FROM campaign_options co WHERE co.campaign_id = r.campaign_id AND co.opt_key = r.opt_key AND COALESCE(co.status,'active') <> 'closed')
               OR (r.opt_key = '' AND NOT EXISTS (SELECT 1 FROM campaign_options lo WHERE lo.campaign_id = r.campaign_id AND COALESCE(lo.status,'active') <> 'closed')))
        GROUP BY r.opt_key ORDER BY r.opt_key`, [campaignId]);
    const { rows: hist } = await q.query(
      `SELECT opt_key, resolution, old_amount, new_amount, resolved_by, resolved_at
         FROM campaign_price_alerts
        WHERE campaign_id = $1 AND resolved_at IS NOT NULL AND resolution IN ('edited','kept','deferred')
        ORDER BY resolved_at DESC LIMIT ${HISTORY_LIMIT}`, [campaignId]);
    return {
      reporters: await _reportersForCampaigns(q, [campaignId]),
      open: open.map(r => ({ optKey: r.opt_key, reports: Number(r.who) || 0 })).filter(r => r.reports > 0),
      history: hist.map(r => ({
        optKey: r.opt_key, resolution: r.resolution,
        oldAmount: r.old_amount == null ? null : Number(r.old_amount), newAmount: r.new_amount == null ? null : Number(r.new_amount),
        by: r.resolved_by || '', at: r.resolved_at,
      })),
    };
  } catch (e) {
    logger.warn(`[price-report] 가격 신고 이력 조회 실패(카드 줄 생략): ${(e && e.message) || e}`);
    return null;
  }
}

module.exports = {
  ALERT_REPORTERS,
  MAX_AMOUNT,
  ENABLED,
  recordPriceReport,
  listOpenAlerts,
  resolveAlert,
  editCampaignPrice,
  priceReportsForCampaign,
  AMOUNT_CHANGED,
  _currentPrice,
  _priceLink,
  _notifyAe,
  _flushAeNotices,
};
