'use strict';

/**
 * blogNotice.service.js — 블로그체험단 블로거 안내 자동화 (결정 521 · migration 252)
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 보내는 4종 (1:1 문의함 + 카카오 알림톡 · 같은 사람·같은 종류·같은 차수는 평생 한 번)
 *   ① purchase_day — 구매 날짜 당일 09:00 이후 「오늘 구매하는 날」 (구매양식을 아직 안 낸 승인 건 · 그날 21시까지만)
 *   ② expired      — 구매 기한이 지나 참여가 취소(만료)된 건 (09:00~21:00 사이 첫 점검 · 만료 뒤 3일까지)
 *   ③ tier_eve     — 각 차수 기한 **전날** 10:00 이후 「내일까지 올려서 제출하면 +N원」 (이미 포스팅 제출한 건·금액 0원 차수·기한 지난 차수는 안 보냄)
 *   ④ paid         — 입금 완료(은행 결과 반영 뒤 paid) 금액 구성 포함 (09:00~21:00 사이 첫 점검 · 7일까지)
 * ★ 21시~다음 날 9시(KST)에는 보내지 않는다 — 대기하다 다음 날 9시 첫 점검에서 나간다(그 사이 의미가 지난 ①·③은 버린다).
 * ★ 중복 방지: 공급자를 부르기 **전에** 장부(blog_notice_log)에 dedupe_key 줄을 먼저 만든다(유일 색인) — 서버 두 대·크론 겹침·재시도에도 한 번.
 *   실패는 줄에 남기고 같은 줄을 **채널별로 최대 3번**까지만 다시 시도한다(30분 간격 · 확실한 실패만 — 시간 초과처럼 받았는지 모르는 것은 다시 보내지 않는다).
 * ★ 알림톡은 가장 바깥 하드 스위치 BLOG_NOTICE_ALIMTALK_ENABLED=1 + 종류별 템플릿 번호가 있어야 나간다. 하나라도 없으면 알림톡만 건너뛰고(사유를 장부에 남김) **1:1 은 그대로 나간다**(fail-soft).
 *   BLOG_NOTICE_TEMPLATE_PURCHASE_DAY · _EXPIRED · _TIER_EVE · _PAID · 일일 상한 BLOG_NOTICE_ALIMTALK_DAILY_CAP(기본 200).
 * ★ 전체 중지 = BLOG_NOTICE_ENABLED=0. 운영이 아닌 환경(RAILWAY_ENVIRONMENT_NAME 이 production 이 아님 = PR·테스트 서버)에서는 아무것도 하지 않는다(DB·공급자 0).
 * ★ 알림톡 제외: 테스트 리뷰어(번호 010-0000-…)·리뷰어 숨김(reviewer_hidden) 공고는 실제 발송 0 — 1:1 만(직원 눈에만 보이는 내부 기록).
 * ★ 받는 번호 = 신청서의 블로거 본인 번호(applicant_phone) → 없거나 틀리면 리뷰어 프로필(reviewers.phone) → 둘 다 안 되면 알림톡 건너뜀(no_phone).
 * ★ 판정에 쓰는 날짜·금액은 전부 단일 출처: 구매 날짜 = utils/blogFastBonus.purchaseYmdOf · 기한/전날 = eveYmd/deadlineYmd · 추가금 = payment.service.blogPayoutOf(같은 저장값).
 * ═══════════════════════════════════════════════════════════════════════
 */

const { logger } = require('../utils/logger');
const bf = require('../utils/blogFastBonus');
const bpd = require('../utils/blogPurchaseDate');

let _pool = null;
function getPool() { return _pool || require('../db/pool'); }
function __setPoolForTest(p) { _pool = p || null; }
let _provider = null;
function getProvider() { return _provider || require('./solapi.service'); }
function __setProviderForTest(p) { _provider = p || null; }
let _cs = null;
function getCs() { return _cs || require('./csBridge.service'); }
function __setCsForTest(c) { _cs = c || null; }

const KST_MS = 9 * 3600 * 1000;
const SEND_UNTIL_HOUR = 21;                         // 21:00 KST 부터 다음 날 9시까지는 보내지 않는다
const FROM_HOUR = Object.freeze({ purchase_day: 9, expired: 9, tier_eve: 10, paid: 9 });
const MAX_ATTEMPTS = 3;
const RETRY_GAP_MIN = 30;
const EXPIRED_LOOKBACK_DAYS = 3;
const PAID_LOOKBACK_DAYS = 7;
const CYCLE_LIMIT = 200;   // 한 번에 읽는 후보 수(페이지) — 넘치면 다음 페이지로 넘어간다(PR #1998 리뷰: 같은 앞쪽 200명만 반복 금지)
const MAX_PAGES = 50;      // 한 번의 점검에서 종류별 최대 페이지(= 10,000명) — 무한 반복 방지
/** 페이지 크기 — 기본 200 · 시험용 BLOG_NOTICE_PAGE_SIZE(1~500). */
function pageSize() {
  const n = Number.parseInt(String(process.env.BLOG_NOTICE_PAGE_SIZE || ''), 10);
  return Number.isInteger(n) && n >= 1 && n <= 500 ? n : CYCLE_LIMIT;
}
/** 열쇠(cursor) 기준으로 페이지를 넘기며 모든 후보를 handle 에 넘긴다. fetchPage(after, limit) 는 cursor 오름차순 rows. */
async function _eachPage(kind, fetchPage, handle) {
  const limit = pageSize();
  let after = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const rows = await fetchPage(after, limit);
    for (const r of rows) await handle(r);
    if (rows.length < limit) return;
    after = rows[rows.length - 1].cursor;
  }
  logger.warn(`[blog-notice] ${kind} 후보가 ${MAX_PAGES}페이지를 넘었다 — 나머지는 다음 점검에서`);
}
const VAR_MAX = 40;
const KINDS = Object.freeze(['purchase_day', 'expired', 'tier_eve', 'paid']);
const TEMPLATE_ENV = Object.freeze({
  purchase_day: 'BLOG_NOTICE_TEMPLATE_PURCHASE_DAY',
  expired: 'BLOG_NOTICE_TEMPLATE_EXPIRED',
  tier_eve: 'BLOG_NOTICE_TEMPLATE_TIER_EVE',
  paid: 'BLOG_NOTICE_TEMPLATE_PAID',
});
const SENDER = '리뷰웹 자동안내';

/* ── 스위치 · 환경 ─────────────────────────────────────────────────── */
/** 운영(또는 로컬)만 — PR·테스트 서버(RAILWAY_ENVIRONMENT_NAME 이 production 이 아님)는 운영 설정을 상속해도 실행하지 않는다. */
function runtimeAllowed(env = process.env) {
  const n = String(env.RAILWAY_ENVIRONMENT_NAME || '').trim();
  return !n || n === 'production';
}
function enabled(env = process.env) { return String(env.BLOG_NOTICE_ENABLED == null ? '1' : env.BLOG_NOTICE_ENABLED).trim() !== '0' && runtimeAllowed(env); }
function alimEnabled(env = process.env) { return String(env.BLOG_NOTICE_ALIMTALK_ENABLED || '').trim() === '1'; }
function templateOf(kind, env = process.env) { return String(env[TEMPLATE_ENV[kind]] || '').trim(); }
function dailyCap(env = process.env) {
  const n = Number.parseInt(String(env.BLOG_NOTICE_ALIMTALK_DAILY_CAP == null ? '' : env.BLOG_NOTICE_ALIMTALK_DAILY_CAP), 10);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, 10000) : 200;
}

/* ── 시각 ──────────────────────────────────────────────────────────── */
function kstHour(now) { return new Date(now.getTime() + KST_MS).getUTCHours(); }
/** 이 종류를 지금 보낼 수 있는 시간인가(KST 종류별 시작 시각 ~ 21시 전). */
function inSendWindow(kind, now) { const h = kstHour(now); return h >= FROM_HOUR[kind] && h < SEND_UNTIL_HOUR; }

/* ── 받는 번호 ─────────────────────────────────────────────────────── */
function normalizePhone(raw) {
  let d = String(raw == null ? '' : raw).replace(/[^0-9+]/g, '');
  if (d.startsWith('+82')) d = '0' + d.slice(3);
  else if (d.startsWith('82') && d.length >= 11) d = '0' + d.slice(2);
  d = d.replace(/[^0-9]/g, '');
  return /^01[016789]\d{7,8}$/.test(d) ? d : null;
}
function maskPhone(raw) {
  const d = String(raw || '').replace(/[^0-9]/g, '');
  return d.length < 9 ? '' : d.slice(0, 3) + '-****-' + d.slice(-4);
}
/** 자동화 테스트 리뷰어 번호(010-0000-xxxx · 개통되지 않는 번호) — 실제 발송 제외. */
function isTestPhone(d) { return /^0100000\d{4}$/.test(String(d || '')); }

async function resolvePhone(db, row) {
  /* ★ PR #1998 리뷰 — 타계정(명의)으로 신청한 건(owner_phone8 ≠ phone8)은 로그인 본계정의 등록 번호로 보낸다(명의 가족 번호 아님). */
  const idP8 = String(row.phone8 || '').replace(/\D/g, '').slice(-8);
  const ownerP8 = String(row.owner_phone8 || '').replace(/\D/g, '').slice(-8);
  const isSub = ownerP8.length === 8 && ownerP8 !== idP8;
  const own = isSub ? null : normalizePhone(row.phone);
  if (own) return own;
  try {
    const p8 = String(row.owner_phone8 || row.phone8 || '').replace(/\D/g, '').slice(-8);
    if (p8.length !== 8) return null;
    const { rows } = await db.query(`SELECT phone FROM reviewers WHERE phone8 = $1 ORDER BY registered_at DESC LIMIT 1`, [p8]);
    return rows.length ? normalizePhone(rows[0].phone) : null;
  } catch (_) { return null; }
}

/* ── 문구 (순수) ───────────────────────────────────────────────────── */
const won = (n) => Number(n).toLocaleString('ko-KR');
const clip = (s, n) => { const t = String(s || '').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
/** 한글 이름 뒤 「님」 앞은 받침과 무관 — 그대로 붙인다. */
function inboxText(kind, v) {
  const t = `「${clip(v.title, 60)}」`;
  if (kind === 'purchase_day') return `오늘(${v.purchaseKo})은 블로그체험단 ${t} 구매하는 날입니다. 오늘 밤 12시까지 상품을 구매하고 리뷰웹에서 구매양식을 제출해 주세요. 기한이 지나면 참여가 자동 취소됩니다.`;
  if (kind === 'expired') return `블로그체험단 ${t}은 구매 날짜(${v.purchaseKo})까지 구매양식이 제출되지 않아 참여가 취소되었습니다. 궁금한 점은 이 문의로 남겨 주세요.`;
  if (kind === 'tier_eve') return `블로그체험단 ${t} 포스팅을 내일(${v.deadlineKo})까지 올리고 리뷰웹에 제출하면 빠른 포스팅 추가금 ${won(v.bonus)}원을 더 드립니다.`;
  const parts = [`상품비 ${won(v.product)}원`, `리뷰비 ${won(v.fee)}원`];
  if (v.bonus > 0) parts.push(`추가금 ${won(v.bonus)}원`);
  return `블로그체험단 ${t} ${won(v.amount)}원(${parts.join(' + ')})을 보냈습니다.`;
}
/** 알림톡 템플릿 변수 — 이름은 보고서 표와 같다. */
function alimVars(kind, v) {
  const base = { '#{이름}': clip(v.name, VAR_MAX) || '블로거', '#{공고명}': clip(v.title, VAR_MAX) };
  if (kind === 'purchase_day' || kind === 'expired') return { ...base, '#{구매일}': v.purchaseKo };
  if (kind === 'tier_eve') return { ...base, '#{기한일}': v.deadlineKo, '#{추가금}': won(v.bonus) };
  return { ...base, '#{입금액}': won(v.amount), '#{상품비}': won(v.product), '#{리뷰비}': won(v.fee), '#{추가금}': won(v.bonus || 0) };
}
function keyOf(kind, { appId, tierNo, itemId }) {
  if (kind === 'tier_eve') return `tier_eve:${appId}:${tierNo}`;
  if (kind === 'paid') return `paid:${itemId}`;
  return `${kind}:${appId}`;
}

/* ── 장부 ──────────────────────────────────────────────────────────── */
/** 줄을 먼저 만든다(선점). 이미 있으면 null. */
async function _claim(db, { key, kind, campaignId, appId, tierNo = 0, itemId = null, phone }) {
  const { rows } = await db.query(
    `INSERT INTO blog_notice_log (dedupe_key, kind, campaign_id, application_id, tier_no, payment_item_id, recipient_masked)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
    [key, kind, campaignId || '', appId || null, tierNo, itemId, maskPhone(phone)]);
  return rows.length ? rows[0].id : null;
}
async function _existing(db, key) {
  const { rows } = await db.query(
    `SELECT id, inbox_state, inbox_attempts, alim_state, alim_attempts,
            (updated_at < NOW() - make_interval(mins => $2)) AS cooled
       FROM blog_notice_log WHERE dedupe_key = $1`, [key, RETRY_GAP_MIN]);
  return rows[0] || null;
}

async function _sendInbox(db, id, ctx) {
  // 이 채널을 이번에 맡을 줄만 선점(pending/failed → pending · 한 문장 CAS)
  const { rows } = await db.query(
    `UPDATE blog_notice_log SET inbox_state='pending', inbox_attempts = inbox_attempts + 1, updated_at = NOW()
      WHERE id = $1 AND inbox_state IN ('pending','failed') AND inbox_attempts < $2 RETURNING id`, [id, MAX_ATTEMPTS]);
  if (!rows.length) return 'claimed_elsewhere';
  let state = 'failed', reason = '';
  try {
    if (!ctx.sheetId || !ctx.tabName) { state = 'skipped'; reason = 'no_linked_tab'; }
    else if (!ctx.phone8) { state = 'skipped'; reason = 'no_phone8'; }
    else {
      const r = await getCs().postAdminNotice({
        sheetId: ctx.sheetId, tabName: ctx.tabName, reviewerName: ctx.name, phone8: ctx.phone8, message: ctx.text, by: SENDER,
        clientMsgId: ('blognotice-' + ctx.key.replace(/[^A-Za-z0-9_-]/g, '-')).slice(0, 100).padEnd(16, '-'),
      });
      if (r) state = 'sent'; else reason = 'cs_post_failed';
    }
  } catch (e) { reason = 'cs_exception'; logger.warn(`[blog-notice] 1:1 전송 예외(${ctx.key}): ${e.message}`); }
  await db.query(`UPDATE blog_notice_log SET inbox_state=$2, inbox_reason=$3, updated_at=NOW() WHERE id=$1`, [id, state, reason]).catch(e => logger.error(`[blog-notice] 1:1 결과 기록 실패(${id}): ${e.message}`));
  return state;
}

async function _alimSentToday(db) {
  // updated_at 은 DB 시계(NOW())로 새겨지므로 같은 시계로 센다(쿨다운과 같은 기준)
  const { rows } = await db.query(
    `SELECT count(*)::int AS n FROM blog_notice_log
      WHERE alim_state IN ('pending','accepted','unknown') AND updated_at > NOW() - interval '24 hours'`);
  return rows[0] ? rows[0].n : 0;
}

async function _sendAlim(db, id, ctx, now) {
  const skip = async (reason) => { await db.query(`UPDATE blog_notice_log SET alim_state='skipped', alim_reason=$2, updated_at=NOW() WHERE id=$1 AND alim_state IN ('none','skipped')`, [id, reason]); return 'skipped'; };
  const templateId = templateOf(ctx.kind);
  if (!alimEnabled()) return skip('switch_off');
  if (!templateId) return skip('no_template');
  if (ctx.hidden) return skip('test_or_hidden');
  if (!ctx.phone) return skip('no_phone');
  if (isTestPhone(ctx.phone)) return skip('test_or_hidden');
  if ((await _alimSentToday(db)) >= dailyCap()) return skip('daily_cap');
  const { rows } = await db.query(
    `UPDATE blog_notice_log SET alim_state='pending', alim_reason='', alim_attempts = alim_attempts + 1, template_id=$2, updated_at=NOW()
      WHERE id = $1 AND alim_state IN ('none','skipped','failed') AND alim_attempts < $3 RETURNING id`, [id, templateId, MAX_ATTEMPTS]);
  if (!rows.length) return 'claimed_elsewhere';
  let state = 'unknown', reason = '', messageId = null;
  try {
    const r = await getProvider().sendTemplateAlimTalk({ to: ctx.phone, templateId, variables: alimVars(ctx.kind, ctx.vars), customFields: { kind: 'blog_notice_' + ctx.kind, logId: String(id) } });
    messageId = r.messageId || null;
    if (r.accepted) state = 'accepted'; else { state = 'failed'; reason = String(r.reason || r.statusCode || 'rejected').slice(0, 80); }
  } catch (e) {
    // 응답을 받은(err.status) 거절 · 요청 전 오류는 확실한 실패(다시 시도 가능) — 시간 초과·끊김은 받았는지 모른다(다시 보내지 않는다).
    const sure = !!(e && (e.status || e.code === 'SOLAPI_NOT_CONFIGURED' || e.code === 'SOLAPI_TEMPLATE_REQUIRED' || e.code === 'SOLAPI_PHONE_REQUIRED'));
    state = sure ? 'failed' : 'unknown'; reason = String((e && (e.code || e.message)) || 'error').slice(0, 80);
    logger.warn(`[blog-notice] 알림톡 ${state}(${ctx.key}): ${reason}`);
  }
  await db.query(`UPDATE blog_notice_log SET alim_state=$2, alim_reason=$3, alim_message_id=$4, updated_at=NOW() WHERE id=$1`, [id, state, reason, messageId])
    .catch(e => logger.error(`[blog-notice] 알림톡 결과 기록 실패(${id} — pending 으로 남아 다시 보내지 않음): ${e.message}`));
  return state;
}

/** 한 건 처리 — 새 줄이면 두 채널 모두, 이미 있는 줄이면 「확실히 실패한 채널」만(쿨다운·상한 안에서). 던지지 않는다. */
async function _process(db, kind, c, now, stat) {
  try {
    const existing = await _existing(db, c.key);
    let id;
    if (!existing) {
      id = await _claim(db, { key: c.key, kind, campaignId: c.campaignId, appId: c.appId, tierNo: c.tierNo || 0, itemId: c.itemId || null, phone: c.phone });
      if (!id) return;                                       // 그 사이 다른 실행이 선점
      stat.claimed++;
    } else {
      const inboxRetry = existing.inbox_state === 'failed' && existing.inbox_attempts < MAX_ATTEMPTS;
      const alimRetry = existing.alim_state === 'failed' && existing.alim_attempts < MAX_ATTEMPTS;
      if (!(existing.cooled && (inboxRetry || alimRetry))) return;
      id = existing.id; stat.retried++;
    }
    const st = (existing || {});
    if (!existing || st.inbox_state === 'failed') {          // 멈춘 pending 은 다시 보내지 않는다(받았는지 모른다)
      const r = await _sendInbox(db, id, c);
      if (r === 'sent') stat.inbox++; else if (r === 'failed') stat.inboxFailed++;
    }
    if (!existing || st.alim_state === 'failed' || st.alim_state === 'none') {
      const r = await _sendAlim(db, id, c, now);
      if (r === 'accepted') stat.alim++; else if (r === 'skipped') stat.alimSkipped++; else if (r === 'failed') stat.alimFailed++; else if (r === 'unknown') stat.alimUnknown++;
    }
  } catch (e) {
    logger.error(`[blog-notice] 처리 오류(${c.key} — 다음 점검에서): ${e.message}`);
    stat.errors++;
  }
}

/* ── 후보 읽기 ─────────────────────────────────────────────────────── */
const _APP_COLS = `ca.id AS cursor, ca.id AS app_id, ca.campaign_id, ca.applicant_name AS name, ca.applicant_phone AS phone, ca.phone8, ca.owner_phone8,
       c.title, c.linked_sheet_id AS sheet_id, c.linked_tab_name AS tab_name, COALESCE(c.reviewer_hidden, FALSE) AS hidden, COALESCE(c.work_kind,'') AS work_kind`;

/** 공고 종류 최종 판정 — 공고 칸이 비어 있으면 탭 종류(utils/workKind.resolveWorkKind 단일 출처). 블로그만 통과. */
async function _isBlog(row) {
  const wk = String(row.work_kind || '').trim();
  if (wk) return wk === 'blog';
  try {
    const { resolveWorkKind } = require('../utils/workKind');
    const tabKind = row.sheet_id && row.tab_name ? await require('./workKindContext.service').workKindForTab({ sheetId: row.sheet_id, tabName: row.tab_name }) : null;
    return resolveWorkKind({ campaignKind: '', tabKind }) === 'blog';
  } catch (_) { return false; }
}

function _ctx(kind, key, row, phone, vars, extra = {}) {
  return {
    kind, key, appId: row.app_id || null, campaignId: row.campaign_id || '', sheetId: row.sheet_id, tabName: row.tab_name,
    // ★ PR #1998 리뷰 — 1:1 방은 로그인 본계정(owner_phone8) 번호로. 명의 번호로 만들면 리뷰어 문의함(로그인 phone8 로만 조회)에 안 보인다.
    name: row.name, phone8: String(row.owner_phone8 || row.phone8 || '').replace(/\D/g, '').slice(-8), phone, hidden: row.hidden === true,
    vars, text: inboxText(kind, vars), ...extra,
  };
}

async function _purchaseDay(db, now, stat) {
  const today = bpd.kstToday(now);
  await _eachPage('purchase_day', async (after, limit) => (await db.query(
    `SELECT ${_APP_COLS}, to_char(ca.purchase_date,'YYYY-MM-DD') AS purchase_ymd
       FROM campaign_applications ca JOIN recruit_campaigns c ON c.id = ca.campaign_id
      WHERE ca.status = 'applied' AND ca.order_submission_id IS NULL AND ca.purchase_date = $1::date
        AND COALESCE(c.work_kind,'') IN ('blog','')
        AND ($3::int IS NULL OR ca.id > $3::int)
      ORDER BY ca.id LIMIT $2`, [today, limit, after])).rows, async (r) => {
    if (!(await _isBlog(r))) return;
    const phone = await resolvePhone(db, r);
    const vars = { name: r.name, title: r.title, purchaseKo: bpd.formatPurchaseDateKo(r.purchase_ymd) };
    await _process(db, 'purchase_day', _ctx('purchase_day', keyOf('purchase_day', { appId: r.app_id }), r, phone, vars), now, stat);
  });
}

async function _expired(db, now, stat) {
  await _eachPage('expired', async (after, limit) => (await db.query(
    `SELECT ${_APP_COLS},
            COALESCE(to_char(ca.purchase_date,'YYYY-MM-DD'), to_char(ca.expires_at AT TIME ZONE 'Asia/Seoul','YYYY-MM-DD')) AS purchase_ymd
       FROM campaign_applications ca JOIN recruit_campaigns c ON c.id = ca.campaign_id
      WHERE ca.status = 'expired' AND ca.order_submission_id IS NULL AND ca.late_order_id IS NULL
        AND ca.expires_at IS NOT NULL AND ca.expires_at <= $1::timestamptz AND ca.expires_at > $1::timestamptz - make_interval(days => $2)
        AND COALESCE(c.work_kind,'') IN ('blog','')
        AND ($4::int IS NULL OR ca.id > $4::int)
      ORDER BY ca.id LIMIT $3`, [now.toISOString(), EXPIRED_LOOKBACK_DAYS, limit, after])).rows, async (r) => {
    if (!(await _isBlog(r))) return;
    const phone = await resolvePhone(db, r);
    const vars = { name: r.name, title: r.title, purchaseKo: bpd.formatPurchaseDateKo(r.purchase_ymd) };
    await _process(db, 'expired', _ctx('expired', keyOf('expired', { appId: r.app_id }), r, phone, vars), now, stat);
  });
}

async function _tierEve(db, now, stat) {
  const today = bpd.kstToday(now);
  await _eachPage('tier_eve', async (after, limit) => (await db.query(
    `SELECT ${_APP_COLS}, ca.blog_fast_bonus_snapshot AS snap, to_char(ca.purchase_date,'YYYY-MM-DD') AS assigned_ymd,
            os.submitted_at, os.blog_posted_at
       FROM campaign_applications ca JOIN recruit_campaigns c ON c.id = ca.campaign_id
       LEFT JOIN order_submissions os ON os.id = ca.order_submission_id AND os.deleted_at IS NULL
      WHERE ca.status IN ('applied','submitted') AND ca.blog_fast_bonus_snapshot IS NOT NULL
        AND (ca.status <> 'applied' OR ca.expires_at IS NULL OR ca.expires_at > $2::timestamptz)
        AND (ca.status = 'applied' OR os.id IS NOT NULL)
        AND os.blog_posted_at IS NULL
        AND COALESCE(ca.purchase_date, (os.submitted_at AT TIME ZONE 'Asia/Seoul')::date) BETWEEN ($1::date - 31) AND $1::date
        AND COALESCE(c.work_kind,'') IN ('blog','')
        AND ($4::int IS NULL OR ca.id > $4::int)
      ORDER BY ca.id LIMIT $3`, [today, now.toISOString(), limit, after])).rows, async (r) => {
    const stored = bf.readStoredTiers(r.snap);
    if (stored.state !== 'ok') return;
    const pur = bf.purchaseYmdOf({ assignedYmd: r.assigned_ymd, submittedAt: r.submitted_at });
    if (!pur.ymd) return;
    const todays = stored.tiers.map((t, i) => ({ t, no: i + 1 })).filter(x => x.t.amount > 0 && bf.eveYmd(pur.ymd, x.t.withinDays) === today);
    if (!todays.length) return;
    if (!(await _isBlog(r))) return;
    const phone = await resolvePhone(db, r);
    // 같은 날 기한 전날이 겹치는 차수는 없다(일수가 증가) — 그래도 차수마다 별도 줄
    for (const { t, no } of todays) {
      const vars = { name: r.name, title: r.title, bonus: t.amount, deadlineKo: bpd.formatPurchaseDateKo(bf.deadlineYmd(pur.ymd, t.withinDays)) };
      await _process(db, 'tier_eve', _ctx('tier_eve', keyOf('tier_eve', { appId: r.app_id, tierNo: no }), r, phone, vars, { tierNo: no }), now, stat);
    }
  });
}

async function _paid(db, now, stat) {
  const seen = new Set();
  /* ★ PR #1998 리뷰 — 공고는 입금 기록에 적힌 공고(payment_batch_items.campaign_id)로 묶는다. 한 작업표를 블로그 공고 여럿이 같이 쓰면
       탭으로 묶을 때 남의 공고 제목·숨김 여부가 붙는다. 공고 기록이 없는 옛 항목만: ① 그 줄 주문의 신청이 가리키는 공고(같은 탭)
       ② 그 탭의 블로그 공고가 하나뿐일 때 그 공고 — 둘 다 아니면 어느 공고인지 모르므로 보내지 않는다(JOIN 탈락). */
  await _eachPage('paid', async (after, limit) => (await db.query(
    `SELECT DISTINCT ON (i.id) i.id AS cursor, i.id AS item_id, i.sheet_id, i.tab_name, i.row_index, i.reviewer_name, i.phone8 AS item_phone8,
            i.product_price, i.review_fee, i.amount,
            ca.id AS app_id, c.id AS campaign_id, c.title, COALESCE(c.reviewer_hidden, FALSE) AS hidden, COALESCE(c.work_kind,'') AS work_kind,
            ca.applicant_name AS app_name, ca.applicant_phone AS phone, ca.phone8 AS app_phone8, ca.owner_phone8
       FROM payment_batch_items i
       LEFT JOIN campaign_participants cp ON cp.sheet_id = i.sheet_id AND cp.tab_name = i.tab_name AND cp.seq = i.row_index AND cp.active = TRUE AND cp.deleted_at IS NULL
       JOIN recruit_campaigns c ON COALESCE(c.work_kind,'') = 'blog' AND c.id = COALESCE(
              NULLIF(i.campaign_id, ''),
              (SELECT ca2.campaign_id FROM campaign_applications ca2 JOIN recruit_campaigns c2 ON c2.id = ca2.campaign_id
                 WHERE cp.order_submission_id IS NOT NULL AND ca2.order_submission_id = cp.order_submission_id
                   AND c2.linked_sheet_id = i.sheet_id AND c2.linked_tab_name = i.tab_name
                 ORDER BY ca2.id DESC LIMIT 1),
              (SELECT MIN(c3.id) FROM recruit_campaigns c3
                 WHERE c3.linked_sheet_id = i.sheet_id AND c3.linked_tab_name = i.tab_name AND COALESCE(c3.work_kind,'') = 'blog'
                HAVING COUNT(*) = 1))
       LEFT JOIN campaign_applications ca ON ca.order_submission_id = cp.order_submission_id AND ca.campaign_id = c.id
      WHERE i.status = 'paid' AND i.row_index IS NOT NULL
        AND COALESCE(i.paid_at, i.created_at) <= $1::timestamptz AND COALESCE(i.paid_at, i.created_at) > $1::timestamptz - make_interval(days => $2)
        AND ($4::uuid IS NULL OR i.id > $4::uuid)
      ORDER BY i.id, ca.id DESC LIMIT $3`, [now.toISOString(), PAID_LOOKBACK_DAYS, limit, after])).rows, async (r) => {
    if (seen.has(r.item_id)) return; seen.add(r.item_id);
    // 금액 구성 — 추가금은 입금 계산과 같은 판정(blogPayoutOf · 저장값)으로 다시 구한다. 입금 기록 리뷰비에서 빼면 원고료.
    let bonus = 0;
    try {
      const inputs = await require('./blogDelivery.service').payoutInputsForRows(db, [{ sheetId: r.sheet_id, tabName: r.tab_name, rowIndex: r.row_index }]);
      const input = inputs && inputs.get(require('./blogDelivery.service').rowKey(r.sheet_id, r.tab_name, r.row_index));
      const b = input ? require('./payment.service').blogPayoutOf({ isBlog: true, input }) : null;
      if (b && b.bonus > 0 && Number(r.review_fee) >= b.bonus) bonus = b.bonus;
    } catch (_) { bonus = 0; }
    const fee = Number(r.review_fee) - bonus;
    const phone = await resolvePhone(db, { phone: r.phone, phone8: r.app_phone8 || r.item_phone8, owner_phone8: r.owner_phone8 });
    const row = { app_id: r.app_id, campaign_id: r.campaign_id, name: r.app_name || r.reviewer_name, phone8: r.app_phone8 || r.item_phone8, owner_phone8: r.owner_phone8,
      sheet_id: r.sheet_id, tab_name: r.tab_name, hidden: r.hidden, work_kind: r.work_kind };
    const vars = { name: row.name, title: r.title, amount: Number(r.amount), product: Number(r.product_price), fee, bonus };
    await _process(db, 'paid', _ctx('paid', keyOf('paid', { itemId: r.item_id }), row, phone, vars, { itemId: r.item_id }), now, stat);
  });
}

/**
 * 한 번 훑는다(크론이 10분마다). 꺼짐·운영 아님 = 즉시 반환(DB·공급자 0). 종류별로 보낼 수 있는 시간대가 아니면 그 종류는 건너뛴다.
 * @param {{now?:Date, db?:object}} o
 */
async function runSweep({ now = new Date(), db = getPool() } = {}) {
  if (!enabled()) return { skipped: runtimeAllowed() ? 'disabled' : 'not_production' };
  const stat = { claimed: 0, retried: 0, inbox: 0, inboxFailed: 0, alim: 0, alimSkipped: 0, alimFailed: 0, alimUnknown: 0, errors: 0, kinds: [] };
  const jobs = { purchase_day: _purchaseDay, expired: _expired, tier_eve: _tierEve, paid: _paid };
  for (const kind of KINDS) {
    if (!inSendWindow(kind, now)) continue;
    stat.kinds.push(kind);
    try { await jobs[kind](db, now, stat); }
    catch (e) { logger.error(`[blog-notice] ${kind} 점검 오류(남은 종류는 계속): ${e.message}`); stat.errors++; }
  }
  return stat;
}

module.exports = {
  runSweep, enabled, alimEnabled, runtimeAllowed, templateOf, inSendWindow, isTestPhone, normalizePhone, maskPhone,
  inboxText, alimVars, keyOf, KINDS, TEMPLATE_ENV, FROM_HOUR, SEND_UNTIL_HOUR, MAX_ATTEMPTS, SENDER,
  __setPoolForTest, __setProviderForTest, __setCsForTest,
};
