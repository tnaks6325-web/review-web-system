// ═══════════════════════════════════════════════════════════════════════════
// 함께 신청(인기상품 + 일반상품) — 판정 단일 출처 (결정 548 · migration 261)
//
// 함께 신청 = campaign_applications 두 줄(일반 N · 인기 P). 짝은 인기 줄에만: P.pair_application_id = N.id.
// 둘 다 applied · 같은 만료 시각. 새 상태값은 없다(결정 138·356).
//
// ★★ 신청 게이트는 여기 없다 — 정원·인당 상한·재구매 등은 기존 `_applyParticipation` 을 두 번 태운다(사본 금지).
//    여기는 「함께 신청을 걸 수 있는 공고인가 · 짝이 되는가 · 지금 어느 단계인가 · 짝을 풀기」만 갖는다.
// ★ 스위치(CAMPAIGN_PAIR_APPLY)는 **새로 만드는 것**만 막는다 — 이미 만든 짝의 잠금·풀기·참여권 계산은 스위치와 무관하다.
// ═══════════════════════════════════════════════════════════════════════════
const { logger } = require('../utils/logger');
const { resolveWorkKind } = require('../utils/workKind');
const { campaignHasDualChannels } = require('../utils/dualChannel');
const { isArchivedCampaign, kstTodayAt } = require('./campaignState.service');
const { MAIN_HOLD_TTL_DEFAULT_MIN } = require('./campaignHoldChain.service');
const { POPULAR_CREDIT_VALIDITY_DAYS } = require('./popularCredit.service');

/** 인기 공고 id 에 함께 신청을 켰는가. 값을 부를 때마다 읽는다(재기동 없이 끄고 켠다). */
function pairEnabledFor(campaignId) {
  const raw = String(process.env.CAMPAIGN_PAIR_APPLY || '').trim();
  if (!raw || raw === '0') return false;
  const id = String(campaignId || '').trim();
  if (!id) return false;
  if (raw === 'all') return true;
  return raw.split(',').map((s) => s.trim()).includes(id);
}

/** 함께 신청의 참여권 시간(분) — 두 상품을 사는 시간이라 타계정도 인기 공고의 **본계정** 시간을 쓴다. */
function pairTtlMin(popularCamp) {
  return Number(popularCamp && popularCamp.hold_ttl_min) || MAIN_HOLD_TTL_DEFAULT_MIN;
}

const _pauseOn = () => require('./campaignOptionPause.service').ENABLED;

/**
 * 공고 행만으로 가르는 자격 — null = 통과.
 * @param ctx.kind        resolveWorkKind 결과(판정 실패 = null → 제외)
 * @param ctx.hasQtyTiers 개수 단계 유무(모름 = null → 제외)
 */
function staticBlockReason(camp, { kind, hasQtyTiers } = {}) {
  if (!camp) return 'not_open';
  if (!camp.participation_mode) return 'unsupported';
  if (camp.status !== 'active' || isArchivedCampaign(camp)) return 'not_open';
  if (camp.soldout_paused_at && _pauseOn()) return 'not_open';
  if (kind !== 'review') return 'unsupported';
  if (campaignHasDualChannels(camp)) return 'unsupported';
  if (hasQtyTiers !== false) return 'unsupported';
  return null;
}

/** 오늘 모집 창이 참여권 시간보다 적게 남았는가. 창이 이미 지났으면 상태 판정(daily_done)이 말하게 둔다. */
function closingBlockReason(camp, now, ttlMin) {
  const closesAt = camp ? kstTodayAt(camp.window_end, now) : null;
  if (!closesAt || closesAt.getTime() <= now.getTime()) return null;
  return closesAt.getTime() - now.getTime() < ttlMin * 60000 ? 'closing' : null;
}

/** 두 공고가 짝이 될 수 있는가 — null = 가능, 아니면 { side, reason }. */
function pairRuleReason(popular, normal) {
  if (!popular || popular.is_popular !== true) return { side: 'popular', reason: 'not_popular' };
  const no = { side: 'normal', reason: 'unsupported' };
  if (!normal || normal.is_popular === true) return no;
  if (String(normal.id) === String(popular.id)) return no;
  if (popular.linked_sheet_id && popular.linked_tab_name
    && popular.linked_sheet_id === normal.linked_sheet_id && popular.linked_tab_name === normal.linked_tab_name) return no;
  if (!!popular.reviewer_hidden !== !!normal.reviewer_hidden) return no;   // 숨김 테스트 공고는 진짜 공고와 섞지 않는다
  return null;
}

/** 체험단 종류 — 탭 조회가 실패하면 null(= 제외). 조회 규칙은 workKindContext 하나(실패만 엿본다). */
async function resolveKind(db, camp) {
  let failed = false;
  const probe = { query: async (...args) => { try { return await db.query(...args); } catch (e) { failed = true; throw e; } } };
  try {
    const { workKindForTab } = require('./workKindContext.service');
    const tabKind = await workKindForTab({ sheetId: camp.linked_sheet_id, tabName: camp.linked_tab_name, client: probe });
    const kind = resolveWorkKind({ campaignKind: camp.work_kind, tabKind });
    return failed && !String(camp.work_kind || '').trim() ? null : kind;
  } catch (e) {
    logger.warn('[campaignPair] 체험단 종류 판정 실패(제외): ' + e.message);
    return null;
  }
}

/** 개수 단계가 있는 공고인가 — 조회 실패는 null(= 제외). */
async function hasQtyTiers(db, campaignId) {
  try {
    const { rows } = await db.query('SELECT 1 FROM campaign_qty_tiers WHERE campaign_id = $1 LIMIT 1', [campaignId]);
    return rows.length > 0;
  } catch (e) {
    logger.warn('[campaignPair] 개수 단계 조회 실패(제외): ' + e.message);
    return null;
  }
}

/** 공고 자격(상태 판정 제외) — null 또는 사유. 상태(open)는 호출부가 상태 엔진 결과로 본다. */
async function judgeCampaign(db, camp, { now = new Date(), ttlMin } = {}) {
  if (!camp) return 'not_open';
  const reason = staticBlockReason(camp, { kind: await resolveKind(db, camp), hasQtyTiers: await hasQtyTiers(db, camp.id) });
  if (reason) return reason;
  return closingBlockReason(camp, now, ttlMin);
}

const _positive = (v) => (Number(v) > 0 ? Number(v) : null);

/** 옵션 없는 공고의 결제 금액 — 안내 글의 `결제금액 N원` 이 정확히 한 종류일 때만. */
function singleAmount(camp) {
  let wd = camp && camp.work_detail;
  if (typeof wd === 'string') { try { wd = JSON.parse(wd); } catch (_) { wd = null; } }
  const { distinctAmountsInText } = require('./campaignPayAmountSync.service');
  const found = distinctAmountsInText(wd && wd.productLines);
  return found.length === 1 ? found[0] : null;
}

/** 화면에 보일 금액. views = 살아 있는 선택지 뷰(없으면 []). 모르는 금액은 지어내지 않는다(null). */
function amountsOf(camp, views) {
  const list = Array.isArray(views) ? views : [];
  if (!list.length) {
    const amount = singleAmount(camp);
    return { amount, amountMin: amount, amountMax: amount, options: [] };
  }
  const options = list.map((v) => ({ key: v.optKey, amount: _positive(v.payAmount) }));
  const all = options.every((o) => o.amount !== null) ? options.map((o) => o.amount) : null;
  const min = all ? Math.min(...all) : null;
  const max = all ? Math.max(...all) : null;
  return { amount: all && min === max ? min : null, amountMin: min, amountMax: max, options };
}

/** 지금 시각 기준 상태 — 시간이 지난 applied 는 expired. */
function effectiveStatus(row, now = new Date()) {
  if (!row) return 'cancelled';
  if (row.status === 'applied' && row.expires_at && new Date(row.expires_at).getTime() <= now.getTime()) return 'expired';
  return row.status;
}

/** 화면 단계 — 입력은 effectiveStatus 를 거친 값. */
function stageOf(normalStatus, popularStatus) {
  if (popularStatus === 'submitted') return 'done';
  if (normalStatus === 'submitted') return popularStatus === 'applied' ? 'popular' : 'popular_ended';
  if (normalStatus === 'applied') return popularStatus === 'applied' ? 'normal' : 'single';
  return 'both_ended';
}

/**
 * 짝 인기 자리를 푼다 — 일반 자리가 구매양식 제출 전에 끝났을 때.
 * ★ 호출부 트랜잭션 안에서 SAVEPOINT 로 격리한다. **절대 던지지 않는다**(실패하면 짝은 같은 시각에 만료된다).
 */
async function releasePairedPopular(client, normalAppIds, { cause = '' } = {}) {
  const ids = (normalAppIds || []).map((n) => parseInt(n, 10)).filter(Boolean);
  if (!ids.length) return [];
  try {
    await client.query('SAVEPOINT pair_release');
    const { rows } = await client.query(
      `UPDATE campaign_applications SET status = 'cancelled'
        WHERE pair_application_id = ANY($1::int[]) AND status = 'applied'
        RETURNING id, campaign_id`, [ids]);
    await client.query('RELEASE SAVEPOINT pair_release');
    const released = rows.map((r) => r.id);
    if (released.length) logger.info(`[campaignPair] 짝 인기 자리 ${released.length}건 풀림(${cause})`);
    // ★ 결정 356 — 풀린 인기 공고에서 같은 소유자의 차례를 기다리던 명의는 앞으로 당긴다(취소와 같은 결과 · 자기 SAVEPOINT · 안 던진다).
    for (const r of rows) {
      await require('./campaignHoldChain.service').pullChainEarlierSafe(client,
        { campaignId: r.campaign_id, endedIds: [r.id], cause: 'pair_release' });
    }
    return released;
  } catch (e) {
    try { await client.query('ROLLBACK TO SAVEPOINT pair_release'); } catch (_e) { /* noop */ }
    logger.warn(`[campaignPair] 짝 풀기 실패(${cause} · 만료로 정리됨): ${e.message}`);
    return [];
  }
}

const APP_SQL = `SELECT a.id, a.campaign_id, a.status, a.expires_at, a.submitted_at, a.option_key, a.pair_application_id,
       c.title, c.work_detail
  FROM campaign_applications a JOIN recruit_campaigns c ON c.id = a.campaign_id`;

async function _side(db, row, now) {
  let amount = null;
  if (row.option_key) {
    const { rows } = await db.query('SELECT pay_amount FROM campaign_options WHERE campaign_id = $1 AND opt_key = $2', [row.campaign_id, row.option_key]);
    amount = rows.length ? _positive(rows[0].pay_amount) : null;
  } else {
    amount = singleAmount(row);
  }
  return { campaignId: row.campaign_id, name: row.title, amount, status: effectiveStatus(row, now) };
}

/**
 * 이 신청의 짝 화면 상태 — 짝이 아니거나 상대 줄이 없으면 null.
 * @param app { id, pair_application_id } — pair_application_id 가 있으면 인기 줄, 없으면 일반 줄로 본다.
 */
async function pairViewForApplication(db, app, now = new Date()) {
  const isPopular = app.pair_application_id != null;
  let selfRow = null;
  let otherRow = null;
  if (isPopular) {
    otherRow = (await db.query(`${APP_SQL} WHERE a.id = $1`, [app.pair_application_id])).rows[0] || null;
    if (!otherRow || Number(otherRow.id) !== Number(app.pair_application_id)) return null;
  } else {
    otherRow = (await db.query(`${APP_SQL} WHERE a.pair_application_id = $1 ORDER BY a.id DESC LIMIT 1`, [app.id])).rows[0] || null;
    if (!otherRow || Number(otherRow.pair_application_id) !== Number(app.id)) return null;
  }
  selfRow = (await db.query(`${APP_SQL} WHERE a.id = $1`, [app.id])).rows[0] || null;
  if (!selfRow) return null;
  const normalRow = isPopular ? otherRow : selfRow;
  const popularRow = isPopular ? selfRow : otherRow;
  const normal = await _side(db, normalRow, now);
  const popular = await _side(db, popularRow, now);
  const expires = popularRow.expires_at || normalRow.expires_at;
  return {
    role: isPopular ? 'popular' : 'normal',
    normal,
    popular,
    stage: stageOf(normal.status, popular.status),
    expiresAt: expires ? new Date(expires).toISOString() : null,
    creditUntil: normalRow.submitted_at
      ? new Date(new Date(normalRow.submitted_at).getTime() + POPULAR_CREDIT_VALIDITY_DAYS * 86400000).toISOString() : null,
  };
}

module.exports = {
  pairEnabledFor, pairTtlMin, staticBlockReason, closingBlockReason, pairRuleReason, resolveKind, hasQtyTiers,
  judgeCampaign, amountsOf, singleAmount, effectiveStatus, stageOf, releasePairedPopular, pairViewForApplication,
};
