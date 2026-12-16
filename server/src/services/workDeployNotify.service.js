/**
 * workDeployNotify.service.js — 체험단 「투입 완료」 알림톡 (결정 484 · migration 242)
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 한 문장: 한 작업의 **오늘(KST)** 자리가 전부 찼으면(일반 리뷰 = 구매 완료 · 네이버예약리뷰 = 예약 완료)
 *   그 작업의 업체가 정해 둔 번호로 알림톡을 **하루 한 번** 보낸다.
 *
 * ★★ 판정은 이 파일 `judgeTabDay` 한 곳 — 쓰는 곳(자동 점검 · 시험 발송)이 같은 함수를 부른다. 새 판정을 만들지 않고 기존 단일 출처를 태운다:
 *   - 오늘 = `campaignState.kstTodayStr` · 날짜 칸 = `campaignSchedule.findDateColumnIndex` + `utils/koreanDate.parseDateColumn`(fallbackAnchor 필수)
 *   - 「채워진 줄」 = `utils/rowNumbering.filledOverlaySql`(편집 오버레이 포함 · 작업보드 「오늘 참여현황」과 같은 기준)
 *   - 예약 탭 = `bookingSlots.isBookingTab` · Q&A = `qnaSlots.isQnaTab` · 영수증 = `receiptPool.isReceiptPoolTab`
 *   - 탭 → 업체 = `trackB.advertiserForTab`
 * ★★ fail-closed: 모르는 것(오류·날짜 칸 없음·종류 판정 실패·업체 해석 실패)은 전부 「완료 아님」 = 보내지 않는다.
 * ★★ 보내는 순서(완화 금지): 장부 줄 선점(INSERT … ON CONFLICT · 자동 커밋 = 공급자 호출 전에 확정) → 공급자 호출 → 결과 UPDATE.
 *   한 번 시도한 줄(accepted·failed·unknown·pending)은 다시 보내지 않는다. `skipped`(번호·열쇠 없음)만 조건이 갖춰지면 같은 날 다시 선점할 수 있다.
 * ★★ 하드 스위치 `WORK_DEPLOY_NOTIFY_ENABLED === '1'` 이 아니면 공급자 호출 0 · 장부 쓰기 0.
 * ═══════════════════════════════════════════════════════════════════════
 */
'use strict';

const { logger } = require('../utils/logger');

let _pool = null;
function getPool() { return _pool || require('../db/pool'); }
function __setPoolForTest(p) { _pool = p || null; }
let _provider = null;
function getProvider() { return _provider || require('./solapi.service'); }
function __setProviderForTest(p) { _provider = p || null; }

const SWEEP_ENABLED = () => process.env.WORK_DEPLOY_NOTIFY_ENABLED === '1';
const TEMPLATE_ID = () => String(process.env.WORK_DEPLOY_TEMPLATE_ID || '').trim();
const PENDING_STALE_MIN = 10;      // 이 시간이 넘도록 pending 이면 결과 모름(unknown)으로 바꾼다(재발송 아님)
const VAR_MAX = 40;                // 작업명 변수 길이 상한(알림톡 변수 길이 제한 대비)

/* ── 번호 ───────────────────────────────────────────────────────────── */
/** 한국 휴대폰 번호만 받는다(010 등 · +82 허용). 맞으면 숫자 11(또는 10)자리, 아니면 null. */
function normalizePhone(raw) {
  let d = String(raw == null ? '' : raw).replace(/[^0-9+]/g, '');
  if (d.startsWith('+82')) d = '0' + d.slice(3);
  else if (d.startsWith('82') && d.length >= 11) d = '0' + d.slice(2);
  d = d.replace(/[^0-9]/g, '');
  return /^01[016789]\d{7,8}$/.test(d) ? d : null;
}
function maskPhone(raw) {
  const d = String(raw || '').replace(/[^0-9]/g, '');
  if (d.length < 9) return '';
  return d.slice(0, 3) + '-****-' + d.slice(-4);
}
function _fmtDay(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[1]}년 ${Number(m[2])}월 ${Number(m[3])}일` : '';
}
function _clip(s, n) { const t = String(s || '').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; }

/* ── 판정 ───────────────────────────────────────────────────────────── */
/**
 * 이 작업(탭)의 `day`(KST 오늘) 자리가 전부 찼는가.
 * @returns {Promise<{complete:boolean, kind:string|null, reason:string, total:number, done:number}>}
 *   ★ 어떤 오류도 던지지 않는다 — 던질 상황은 `{complete:false, reason:'error'}`.
 */
async function judgeTabDay(db, { sheetId, tabName, day } = {}) {
  const no = (reason, extra = {}) => ({ complete: false, kind: null, reason, total: 0, done: 0, ...extra });
  try {
    if (!sheetId || !tabName || !/^\d{4}-\d{2}-\d{2}$/.test(String(day || ''))) return no('bad_input');
    const { rows: cfg } = await db.query(
      `SELECT COALESCE(work_kind,'') AS work_kind, COALESCE(is_closed,FALSE) AS is_closed
         FROM tab_configs WHERE sheet_id=$1 AND tab_name=$2 LIMIT 2`, [sheetId, tabName]);
    if (cfg.length !== 1) return no(cfg.length ? 'tab_config_ambiguous' : 'no_tab_config');
    if (cfg[0].is_closed) return no('tab_closed');
    const kindCfg = String(cfg[0].work_kind || '').trim();

    // 종류 — Q&A·영수증은 제외(결정 4-2). 판정이 실패하면 각 함수가 「그 종류」 로 접는다(fail-closed → 제외).
    if (await require('./qnaSlots.service').isQnaTab(db, sheetId, tabName)) return no('kind_excluded', { kind: 'qna' });
    const isBooking = await require('./bookingSlots.service').isBookingTab(db, sheetId, tabName);
    if (isBooking) return await _judgeBooking(db, { sheetId, tabName, day });
    if (await require('./receiptPool.service').isReceiptPoolTab(db, sheetId, tabName)) return no('kind_excluded', { kind: 'receipt' });
    if (kindCfg !== '' && kindCfg !== 'review') return no('kind_excluded', { kind: kindCfg });   // 블로그 등
    return await _judgeReview(db, { sheetId, tabName, day });
  } catch (e) {
    logger.warn(`[work-deploy-notify] 판정 오류 — 완료 아님으로 접음(fail-closed): ${e.message}`);
    return no('error');
  }
}

async function _judgeReview(db, { sheetId, tabName, day }) {
  // ★ 「찬 줄」 = 작업보드와 같은 기준(편집 오버레이 포함) — rowNumbering.filledOverlaySql 단일 출처. 사람 칸을 작업보드에서 적어 넣은 줄도 사람이다.
  const { filledOverlaySql, anchorColsSql } = require('../utils/rowNumbering');
  const { rows } = await db.query(
    `WITH active_rows AS (
       SELECT cp.id, cp.seq, cp.sheet_id, cp.tab_name, cp.row_json, cp.order_submission_id, cp.reviewer_name, cp.recipient_name, cp.phone8,
              ${anchorColsSql('cp')}
         FROM campaign_participants cp
        WHERE cp.sheet_id=$1 AND cp.tab_name=$2 AND cp.deleted_at IS NULL AND cp.active=TRUE
     ), cp AS (
       SELECT ar.*, COUNT(*) OVER (PARTITION BY ar.anchor_type, ar.anchor_value) AS anchor_count FROM active_rows ar
     )
     SELECT cp.id, cp.seq, cp.row_json, ${filledOverlaySql('cp')} AS filled
       FROM cp ORDER BY cp.seq`, [sheetId, tabName]);
  const out = (complete, reason, total = 0, done = 0) => ({ complete, kind: 'review', reason, total, done });
  if (!rows.length) return out(false, 'no_rows');
  const { findDateColumnIndex } = require('./campaignSchedule.service');
  const { parseDateColumn } = require('../utils/koreanDate');
  const headers = [];
  for (const r of rows) for (const k of Object.keys(r.row_json || {})) if (k && !headers.includes(k)) headers.push(k);
  const di = findDateColumnIndex(headers);
  if (di < 0) return out(false, 'no_date_column');
  const dateHeader = headers[di];
  const [y, m] = day.split('-').map(Number);
  const parsed = parseDateColumn(rows.map(r => String((r.row_json || {})[dateHeader] || '')), { fallbackAnchor: { y, m } });
  let total = 0, done = 0;
  rows.forEach((r, i) => {
    if (parsed[i] !== day) return;
    total++;
    if (r.filled === true) done++;
  });
  if (total === 0) return out(false, 'no_rows_today');
  return out(done === total, done === total ? 'all_filled' : 'not_all_filled', total, done);
}

async function _judgeBooking(db, { sheetId, tabName, day }) {
  const { rows } = await db.query(
    `SELECT s.status,
            EXISTS (SELECT 1 FROM campaign_applications ca
                     WHERE ca.booking_slot_id = s.id AND ca.status = 'submitted') AS reserved
       FROM booking_slots s
      WHERE s.sheet_id=$1 AND s.tab_name=$2 AND s.slot_date=$3::date AND s.status <> 'cancelled'`,
    [sheetId, tabName, day]);
  const out = (complete, reason, total = 0, done = 0) => ({ complete, kind: 'booking', reason, total, done });
  if (!rows.length) return out(false, 'no_slots_today');
  // 모르는 자리 상태(open 이 아닌 것)가 하나라도 있으면 완료로 보지 않는다.
  const known = rows.every(r => r.status === 'open');
  const done = rows.filter(r => r.status === 'open' && r.reserved === true).length;
  if (!known) return out(false, 'slot_state_unknown', rows.length, done);
  return out(done === rows.length, done === rows.length ? 'all_reserved' : 'not_all_reserved', rows.length, done);
}

/* ── 업체 설정 ──────────────────────────────────────────────────────── */
async function getSettings(advertiserId, db = getPool()) {
  const { rows } = await db.query(
    `SELECT deploy_notify_enabled AS enabled, notify_phone AS phone, updated_by AS "updatedBy", updated_at AS "updatedAt"
       FROM trackb_advertiser_prefs WHERE advertiser_id=$1`, [String(advertiserId || '')]);
  const r = rows[0];
  return { enabled: !!(r && r.enabled), phone: (r && r.phone) || '', updatedBy: (r && r.updatedBy) || '', updatedAt: (r && r.updatedAt) || null };
}

/** 저장 — 켬 + 번호 없음/틀린 번호는 거절. 번호를 비우면 꺼진다. 정산 노출 칸은 건드리지 않는다. */
async function saveSettings({ advertiserId, enabled, phone, by = '' } = {}, db = getPool()) {
  const id = String(advertiserId || '').trim();
  if (!id) return { ok: false, code: 'advertiser_required', error: '업체를 알 수 없습니다.' };
  const raw = String(phone == null ? '' : phone).trim();
  const norm = raw ? normalizePhone(raw) : '';
  if (raw && !norm) return { ok: false, code: 'bad_phone', error: '휴대폰 번호 형식이 올바르지 않습니다. 010으로 시작하는 번호를 넣어 주세요.' };
  const on = enabled === true;
  if (on && !norm) return { ok: false, code: 'phone_required', error: '알림톡을 켜려면 받을 휴대폰 번호를 먼저 넣어 주세요.' };
  const { rows: adv } = await db.query('SELECT 1 FROM advertisers WHERE id=$1', [id]);
  if (!adv.length) return { ok: false, code: 'advertiser_not_found', error: '업체를 찾을 수 없습니다.' };
  await db.query(
    `INSERT INTO trackb_advertiser_prefs (advertiser_id, deploy_notify_enabled, notify_phone, updated_by, updated_at)
     VALUES ($1,$2,$3,$4,NOW())
     ON CONFLICT (advertiser_id) DO UPDATE
       SET deploy_notify_enabled=$2, notify_phone=$3, updated_by=$4, updated_at=NOW()`,
    [id, on, norm || '', String(by || '').slice(0, 100)]);
  return { ok: true, enabled: on, phone: norm || '' };
}

async function recentSends(advertiserId, limit = 10, db = getPool()) {
  const { rows } = await db.query(
    `SELECT id, kind, to_char(day,'YYYY-MM-DD') AS day, work_title AS "workTitle", state, reason,
            phone_masked AS "phoneMasked", created_at AS "createdAt"
       FROM trackb_deploy_notify_sends WHERE advertiser_id=$1
      ORDER BY created_at DESC, id DESC LIMIT $2`, [String(advertiserId || ''), Math.max(1, Math.min(50, Number(limit) || 10))]);
  return rows;
}

/* ── 보조 조회 ──────────────────────────────────────────────────────── */
async function _activeToken(db, advertiserId) {
  const { rows } = await db.query(
    `SELECT token FROM trackb_advertiser_links WHERE advertiser_id=$1 AND active=TRUE AND COALESCE(token,'') <> ''`, [advertiserId]);
  return rows[0] ? String(rows[0].token) : '';
}
async function _workTitle(db, sheetId, tabName) {
  const { rows } = await db.query(
    `SELECT COALESCE(NULLIF(btrim(workboard_display_name),''), NULLIF(btrim(display_name),''), tab_name) AS t
       FROM tab_configs WHERE sheet_id=$1 AND tab_name=$2 LIMIT 1`, [sheetId, tabName]);
  return String((rows[0] && rows[0].t) || tabName || '');
}
function _variables({ title, day, token }) {
  return { '#{작업명}': _clip(title, VAR_MAX), '#{오늘날짜}': _fmtDay(day), '#{업체접속코드}': token };
}

/** 공급자 호출 → 장부 상태. 던지지 않는다. */
async function _callProvider({ phone, templateId, vars, customFields }) {
  try {
    const r = await getProvider().sendTemplateAlimTalk({ to: phone, templateId, variables: vars, customFields });
    if (r && r.accepted) return { state: 'accepted', messageId: r.messageId || null, reason: '' };
    return { state: 'failed', messageId: (r && r.messageId) || null, reason: String((r && (r.reason || r.statusCode)) || 'provider_rejected').slice(0, 200) };
  } catch (err) {
    const code = String((err && (err.code || err.message)) || 'error').slice(0, 200);
    // 요청 전 실패(설정 없음) · 공급자가 응답으로 거절(HTTP 상태 있음) = 확실한 실패. 그 밖(시간 초과·끊김) = 받았는지 모름.
    const definite = !!(err && (err.status || err.code === 'SOLAPI_NOT_CONFIGURED' || err.code === 'SOLAPI_TEMPLATE_REQUIRED' || err.code === 'SOLAPI_PHONE_REQUIRED'));
    return { state: definite ? 'failed' : 'unknown', messageId: null, reason: code };
  }
}

async function _finish(db, id, res) {
  try {
    await db.query(
      `UPDATE trackb_deploy_notify_sends SET state=$2, reason=$3, message_id=$4, updated_at=NOW() WHERE id=$1`,
      [id, res.state, res.reason || '', res.messageId || null]);
  } catch (e) {
    // 이미 공급자까지 갔다 — 기록이 못 남아도 줄은 pending 으로 남아 다시 보내지 않는다(맞는 방향).
    logger.error(`[work-deploy-notify] 결과 기록 실패(줄 ${id} 은 pending 으로 남아 재발송되지 않음): ${e.message}`);
  }
}

/* ── 자동 점검 ──────────────────────────────────────────────────────── */
/**
 * 한 번 훑는다. 스위치 꺼짐 = 즉시 반환(DB·공급자 0).
 * @param {object} o  { now?: Date, db?: pool }
 */
async function runSweep({ now = new Date(), db = getPool() } = {}) {
  if (!SWEEP_ENABLED()) return { skipped: 'disabled', sent: 0 };
  const templateId = TEMPLATE_ID();
  if (!templateId) { logger.warn('[work-deploy-notify] WORK_DEPLOY_TEMPLATE_ID 없음 — 보내지 않음'); return { skipped: 'no_template', sent: 0 }; }
  const day = require('./campaignState.service').kstTodayStr(now);
  const stat = { day, checked: 0, complete: 0, sent: 0, accepted: 0, failed: 0, unknown: 0, held: 0 };
  try {
    // 오래 pending 인 줄 = 결과 모름(공급자까지 갔을 수 있다 · 다시 보내지 않는다).
    await db.query(
      `UPDATE trackb_deploy_notify_sends SET state='unknown', reason='stale_pending', updated_at=NOW()
        WHERE state='pending' AND updated_at < NOW() - make_interval(mins => $1)`, [PENDING_STALE_MIN]);

    // 후보 = 업체가 설정을 켜 둔 업체의 소유 작업(닫히지 않은 것). 소유 해석은 advertiserForTab(단일 출처)으로 다시 확인한다.
    const { rows: cands } = await db.query(
      `SELECT DISTINCT p.advertiser_id AS "advertiserId", tc.sheet_id AS "sheetId", tc.tab_name AS "tabName"
         FROM trackb_advertiser_prefs p
         JOIN advertiser_campaigns ac ON ac.advertiser_id = p.advertiser_id AND ac.deleted_at IS NULL
         JOIN raw_sheet_tabs r ON r.sheet_id = ac.sheet_id AND (ac.tab_gid IS NULL OR r.tab_gid = ac.tab_gid)
         JOIN tab_configs tc ON tc.sheet_id = r.sheet_id AND tc.tab_name = r.tab_name
        WHERE p.deploy_notify_enabled = TRUE AND COALESCE(tc.is_closed, FALSE) = FALSE
        ORDER BY 1, 2, 3`);
    const trackB = require('./trackB.service');
    for (const c of cands) {
      stat.checked++;
      const owner = await trackB.advertiserForTab({ sheetId: c.sheetId, tabName: c.tabName });
      if (!owner || String(owner.id) !== String(c.advertiserId)) continue;       // 소유가 다른 업체/모름 = 보내지 않음
      const j = await judgeTabDay(db, { sheetId: c.sheetId, tabName: c.tabName, day });
      if (!j.complete) continue;
      stat.complete++;
      const r = await _sendOne(db, { kind: 'auto', sheetId: c.sheetId, tabName: c.tabName, day, advertiserId: String(c.advertiserId), workKind: j.kind, templateId, by: 'system' });
      if (r.state === 'skipped') stat.held++;
      else if (r.state) { stat[r.state] = (stat[r.state] || 0) + 1; stat.sent++; }
    }
  } catch (e) {
    logger.error(`[work-deploy-notify] 점검 중 오류(남은 작업은 다음 점검에서): ${e.message}`);
    stat.error = e.message;
  }
  return stat;
}

/**
 * 시험 발송 선점 — (작업, 번호) 마다 한 줄씩 줄 세워(트랜잭션 + pg_advisory_xact_lock) 「60초 안 재요청 확인 + 장부 INSERT」 를 한 덩어리로 한다.
 * ★ 잠금은 서버 여러 대·동시 요청에 걸친다. COMMIT(= 장부 줄 확정) 뒤에야 잠금이 풀리고, 공급자 호출은 그 뒤에 한다(선점이 공급자보다 앞).
 * 반환: { tooSoon:true } | { rows:[{id}] }. 연결을 못 얻으면 던진다(→ 호출부가 ledger_error 로 접음 = fail-closed).
 */
async function _claimTest(db, { sheetId, tabName, day, advertiserId, workKind, phone, templateId, title, by }) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`deploy_notify_test:${sheetId}:${tabName}:${maskPhone(phone)}`]);
    const { rows: recent } = await client.query(
      `SELECT 1 FROM trackb_deploy_notify_sends WHERE kind='test' AND sheet_id=$1 AND tab_name=$2 AND phone_masked=$3
          AND created_at > NOW() - INTERVAL '60 seconds' LIMIT 1`, [sheetId, tabName, maskPhone(phone)]);
    if (recent.length) { await client.query('ROLLBACK'); return { tooSoon: true, rows: [] }; }
    const ins = await client.query(
      `INSERT INTO trackb_deploy_notify_sends (kind, sheet_id, tab_name, day, advertiser_id, work_kind, state, phone_masked, template_id, work_title, created_by)
       VALUES ('test',$1,$2,$3::date,$4,$5,'pending',$6,$7,$8,$9) RETURNING id`,
      [sheetId, tabName, day, advertiserId, workKind || '', maskPhone(phone), templateId, title, by || '']);
    await client.query('COMMIT');
    return ins;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw e;
  } finally {
    client.release();
  }
}

/** 한 작업·하루 발송(장부 선점 → 공급자 → 결과). 던지지 않는다. */
async function _sendOne(db, { kind, sheetId, tabName, day, advertiserId, workKind, templateId, by, toPhone }) {
  try {
    const st = await getSettings(advertiserId, db);
    const phone = kind === 'test' ? normalizePhone(toPhone) : normalizePhone(st.phone);
    const token = await _activeToken(db, advertiserId);
    const title = await _workTitle(db, sheetId, tabName);
    const blocked = !phone ? 'no_phone' : !token ? 'no_token' : (kind === 'auto' && !st.enabled) ? 'disabled' : '';
    if (blocked) {
      if (kind === 'auto' && blocked !== 'disabled') {
        await db.query(
          `INSERT INTO trackb_deploy_notify_sends (kind, sheet_id, tab_name, day, advertiser_id, work_kind, state, reason, template_id, work_title, created_by)
           VALUES ('auto',$1,$2,$3::date,$4,$5,'skipped',$6,$7,$8,$9)
           ON CONFLICT (sheet_id, tab_name, day) WHERE kind = 'auto'
           DO UPDATE SET reason=$6, updated_at=NOW() WHERE trackb_deploy_notify_sends.state='skipped'`,
          [sheetId, tabName, day, advertiserId, workKind || '', blocked, templateId, title, by || '']);
      }
      return { state: 'skipped', reason: blocked };
    }
    // ★ 선점 — 자동은 (작업, 날) 유일. 이미 줄이 있으면 skipped 였던 것만 다시 잡는다(그 밖의 상태 = 이미 처리됨 → 아무것도 안 함).
    const ins = kind === 'auto'
      ? await db.query(
        `INSERT INTO trackb_deploy_notify_sends (kind, sheet_id, tab_name, day, advertiser_id, work_kind, state, reason, phone_masked, template_id, work_title, created_by)
         VALUES ('auto',$1,$2,$3::date,$4,$5,'pending','',$6,$7,$8,$9)
         ON CONFLICT (sheet_id, tab_name, day) WHERE kind = 'auto'
         DO UPDATE SET state='pending', reason='', phone_masked=$6, template_id=$7, work_title=$8, advertiser_id=$4, work_kind=$5, updated_at=NOW()
           WHERE trackb_deploy_notify_sends.state='skipped'
         RETURNING id`,
        [sheetId, tabName, day, advertiserId, workKind || '', maskPhone(phone), templateId, title, by || ''])
      : await _claimTest(db, { sheetId, tabName, day, advertiserId, workKind, phone, templateId, title, by });
    if (ins.tooSoon) return { state: null, reason: 'too_soon' };
    if (!ins.rows.length) return { state: null, reason: 'already_handled' };
    const id = ins.rows[0].id;
    const res = await _callProvider({
      phone, templateId, vars: _variables({ title, day, token }),
      customFields: { kind: 'work_deploy_complete', logId: String(id) },
    });
    await _finish(db, id, res);
    return { ...res, id };
  } catch (e) {
    // 장부를 못 남기면 보내지 않는다(여기까지 왔다면 공급자 호출 전이거나 결과 기록 실패뿐).
    logger.error(`[work-deploy-notify] 발송 처리 오류: ${e.message}`);
    return { state: 'failed', reason: 'ledger_error' };
  }
}

/* ── 관리자 시험 발송 ───────────────────────────────────────────────── */
/**
 * 담당자가 적은 번호로, 고른 작업의 같은 템플릿을 한 번 보낸다. 자동 발송의 「하루 한 번」 자리를 쓰지 않는다(kind='test').
 * ★ 자동 스위치와 무관 — 단 템플릿 번호(WORK_DEPLOY_TEMPLATE_ID)가 있어야 한다. 그 업체의 접속 열쇠가 살아 있어야 한다.
 * ★ 시험이라도 같은 번호로 연타하지 못하게 같은 (작업, 번호) 60초 안 재요청은 막는다.
 */
async function sendTest({ advertiserId, sheetId, tabName, phone, by = '', now = new Date() } = {}, db = getPool()) {
  const templateId = TEMPLATE_ID();
  if (!templateId) return { ok: false, code: 'no_template', error: '알림톡 템플릿 번호(WORK_DEPLOY_TEMPLATE_ID)가 서버에 설정되지 않아 시험 발송을 할 수 없습니다.' };
  const norm = normalizePhone(phone);
  if (!norm) return { ok: false, code: 'bad_phone', error: '휴대폰 번호 형식이 올바르지 않습니다. 010으로 시작하는 번호를 넣어 주세요.' };
  const adv = String(advertiserId || '').trim();
  if (!adv || !sheetId || !tabName) return { ok: false, code: 'work_required', error: '업체와 작업을 골라 주세요.' };
  const owner = await require('./trackB.service').advertiserForTab({ sheetId, tabName });
  if (!owner || String(owner.id) !== adv) return { ok: false, code: 'not_owned', error: '이 업체의 작업이 아닙니다.' };
  if (!(await _activeToken(db, adv))) return { ok: false, code: 'no_token', error: '이 업체의 접속 링크가 없거나 폐기되어 시험 발송을 할 수 없습니다. 업체관리에서 링크를 먼저 확인해 주세요.' };
  const day = require('./campaignState.service').kstTodayStr(now);
  const r = await _sendOne(db, { kind: 'test', sheetId, tabName, day, advertiserId: adv, workKind: '', templateId, by, toPhone: norm });
  if (r.reason === 'too_soon' && !r.state) return { ok: false, code: 'too_soon', error: '방금 같은 번호로 시험 발송을 했습니다. 1분 뒤에 다시 눌러 주세요.' };
  if (r.state === 'accepted') return { ok: true, state: 'accepted' };
  if (r.state === 'unknown') return { ok: false, state: 'unknown', code: 'unknown', error: '발송 결과를 확인하지 못했습니다. 받았을 수 있으니 휴대폰을 확인한 뒤, 필요하면 잠시 후 다시 눌러 주세요.' };
  return { ok: false, state: r.state || 'failed', code: r.reason || 'failed', error: '발송에 실패했습니다. 사유: ' + (r.reason || '알 수 없음') };
}

module.exports = {
  normalizePhone, maskPhone, judgeTabDay, getSettings, saveSettings, recentSends, runSweep, sendTest,
  __setPoolForTest, __setProviderForTest,
  _variables, _fmtDay, PENDING_STALE_MIN,
};
