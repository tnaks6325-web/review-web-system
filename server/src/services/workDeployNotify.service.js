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
 * ★★ 받는 사람(결정 502 · migration 244) — 한 곳 `resolveRecipient`(자동 점검과 화면 목록이 같은 함수):
 *   업체 스위치 꺼짐 → 아무 작업도 안 감 / 켜짐 + 그 작업에 작업별 번호 → **그 번호로만**(업체 기본 번호로는 안 감) / 켜짐 + 작업별 번호 없음 → 업체 기본 번호 / 둘 다 없음 → 건너뜀(no_phone).
 *   켜짐 + 기본 번호 비어 있음 + 작업별 번호만 있는 업체도 허용한다(작업별 번호가 있는 작업만 간다).
 * ★★ 번호를 넣는 사람(결정 520) = **광고주만**(광고주 화면 `/api/trackb/my-deploy-notify*`). 우리 직원은 가려진 번호를 읽기만 한다 · 시험 발송만 직원이 한다. 판정은 여전히 `resolveRecipient` 하나.
 * ★★ 버튼 주소 변수 `#{업체접속코드}` = `<열쇠>&work=<작업 좌표>` — 결정 419 의 `_advWorkLinkUrl`(workdesk.html)과 같은 형식. 템플릿 버튼 주소는 `/workdesk#a=#{업체접속코드}` 로 고정이라 변수 안에 `&work=` 를 싣는다.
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
/** 알림톡 버튼 변수 값 — `<열쇠>&k=<결정 419 단축 코드>`.
 *  ★★ 솔라피는 버튼 URL 값을 **100자까지만** 받는다(2026-12-18 운영 시험 발송 실측 거절: 「버튼 URL 값은 최대 100자까지 사용 가능합니다」).
 *     처음 쓰던 `&work=<작업 좌표 JSON>` 은 작업 이름이 들어가 100자를 넘었다 → 결정 419 단축 코드(12자)로 바꾼다.
 *     받은 화면(workdesk boot)은 `[#&]k=` 를 먼저 서버에서 되찾아 `#a=…&work=…` 로 바꾼 뒤 기존 교환·작업 열기를 그대로 탄다(권한 새로 만들지 않음).
 *  ★ 코드를 못 얻거나 그래도 100자를 넘으면 **열쇠만** 보낸다(업체 화면은 열린다 · 그 작업만 직접 안 열림 · 경고 로그) — 발송 자체를 막지 않는다. */
const BUTTON_URL_PREFIX = 'https://review-web-system.pages.dev/workdesk#a=';   // 승인 템플릿 버튼 주소(고정)
const BUTTON_URL_MAX = 100;
async function workLinkValue(token, sheetId, tabName) {
  const base = encodeURIComponent(String(token || ''));
  if (!base || !sheetId || !tabName) return base;
  try {
    const { code } = await require('./advertiserWorkLink.service').ensureWorkLink({ token: String(token), sheetId, tabName, by: 'deploy-notify' });
    const v = base + '&k=' + code;
    if (BUTTON_URL_PREFIX.length + v.length <= BUTTON_URL_MAX) return v;
    logger.warn(`[work-deploy-notify] 버튼 주소가 ${BUTTON_URL_PREFIX.length + v.length}자(상한 ${BUTTON_URL_MAX}) — 열쇠만 보냄(작업 직접 열기 생략)`);
  } catch (e) {
    logger.warn(`[work-deploy-notify] 작업 단축 코드를 못 얻어 열쇠만 보냄(작업 직접 열기 생략): ${e.message}`);
  }
  return base;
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

/** 저장 — 켬은 「기본 번호」 또는 「이 업체 작업의 작업별 번호」 가 하나라도 있어야 한다(둘 다 없으면 켜도 아무 데도 안 간다). 틀린 번호는 거절. 정산 노출 칸은 건드리지 않는다. */
async function saveSettings({ advertiserId, enabled, phone, by = '' } = {}, db = getPool()) {
  const id = String(advertiserId || '').trim();
  if (!id) return { ok: false, code: 'advertiser_required', error: '업체를 알 수 없습니다.' };
  const raw = String(phone == null ? '' : phone).trim();
  const norm = raw ? normalizePhone(raw) : '';
  if (raw && !norm) return { ok: false, code: 'bad_phone', error: '휴대폰 번호 형식이 올바르지 않습니다. 010으로 시작하는 번호를 넣어 주세요.' };
  const on = enabled === true;
  const { rows: adv } = await db.query('SELECT 1 FROM advertisers WHERE id=$1', [id]);
  if (!adv.length) return { ok: false, code: 'advertiser_not_found', error: '업체를 찾을 수 없습니다.' };
  if (on && !norm) {
    const works = await _openWorks(db, { advertiserId: id });
    let any = false;
    for (const w of works) { if (await getWorkPhone(db, w.sheetId, w.tabName)) { any = true; break; } }
    if (!any) return { ok: false, code: 'phone_required', error: '알림톡을 켜려면 기본 번호나 작업별 번호를 먼저 하나 이상 넣어 주세요.' };
  }
  await db.query(
    `INSERT INTO trackb_advertiser_prefs (advertiser_id, deploy_notify_enabled, notify_phone, updated_by, updated_at)
     VALUES ($1,$2,$3,$4,NOW())
     ON CONFLICT (advertiser_id) DO UPDATE
       SET deploy_notify_enabled=$2, notify_phone=$3, updated_by=$4, updated_at=NOW()`,
    [id, on, norm || '', String(by || '').slice(0, 100)]);
  return { ok: true, enabled: on, phone: norm || '' };
}

/* ── 작업별 받는 번호 (결정 502 · migration 244) ─────────────────────── */
/** 그 작업의 작업별 번호(숫자만). 없으면 ''. 줄이 있는데 번호가 깨졌으면 null(= 모름 → 호출부가 보내지 않는다). 조회 오류는 던진다(fail-closed). */
async function getWorkPhone(db, sheetId, tabName) {
  const { rows } = await db.query(`SELECT phone FROM trackb_work_notify_phones WHERE sheet_id=$1 AND tab_name=$2`, [sheetId, tabName]);
  if (!rows.length) return '';
  return normalizePhone(rows[0].phone) || null;
}

/**
 * ★ 받는 사람 한 곳 — 자동 점검(_sendOne)과 화면 목록(listWorks)이 같은 함수를 부른다.
 * @returns {{enabled:boolean, phone:string, source:''|'work'|'default', reason:''|'disabled'|'no_phone'}}
 */
async function resolveRecipient(db, { advertiserId, sheetId, tabName, settings } = {}) {
  const st = settings || await getSettings(advertiserId, db);
  const wp = await getWorkPhone(db, sheetId, tabName);
  if (!st.enabled) return { enabled: false, phone: '', source: '', reason: 'disabled' };
  if (wp === null) return { enabled: true, phone: '', source: '', reason: 'no_phone' };      // 깨진 작업별 번호 — 기본 번호로 몰래 접지 않는다
  if (wp) return { enabled: true, phone: wp, source: 'work', reason: '' };
  const dp = normalizePhone(st.phone);
  if (dp) return { enabled: true, phone: dp, source: 'default', reason: '' };
  return { enabled: true, phone: '', source: '', reason: 'no_phone' };
}

/** 작업별 번호 저장/삭제(빈 번호 = 삭제 → 기본 번호로 돌아간다). 그 업체의 작업인지 advertiserForTab 으로 확인한다. */
async function setWorkPhone({ advertiserId, sheetId, tabName, phone, by = '', onlyIfAbsent = false } = {}, db = getPool()) {
  const adv = String(advertiserId || '').trim(), sh = String(sheetId || '').trim(), tab = String(tabName || '').trim();
  if (!adv || !sh || !tab) return { ok: false, code: 'work_required', error: '업체와 작업을 골라 주세요.' };
  const raw = String(phone == null ? '' : phone).trim();
  const norm = raw ? normalizePhone(raw) : '';
  if (raw && !norm) return { ok: false, code: 'bad_phone', error: '휴대폰 번호 형식이 올바르지 않습니다. 010으로 시작하는 번호를 넣어 주세요.' };
  const owner = await require('./trackB.service').advertiserForTab({ sheetId: sh, tabName: tab });
  if (!owner || String(owner.id) !== adv) return { ok: false, code: 'not_owned', error: '이 업체의 작업이 아닙니다.' };
  if (!norm) {
    await db.query(`DELETE FROM trackb_work_notify_phones WHERE sheet_id=$1 AND tab_name=$2`, [sh, tab]);
    return { ok: true, phone: '' };
  }
  // onlyIfAbsent(브랜드 링크 채우기) — 쓰는 순간에 「아직 없을 때만」 넣는다. 읽고 나서 쓰는 사이 다른 세션이 넣은 번호를 덮지 않는다(결정 520 · 리뷰 지적 P2).
  const r = await db.query(
    `INSERT INTO trackb_work_notify_phones (sheet_id, tab_name, phone, updated_by, updated_at) VALUES ($1,$2,$3,$4,NOW())
     ON CONFLICT (sheet_id, tab_name) ${onlyIfAbsent ? 'DO NOTHING' : 'DO UPDATE SET phone=$3, updated_by=$4, updated_at=NOW()'}`,
    [sh, tab, norm, String(by || '').slice(0, 100)]);
  return { ok: true, phone: norm, inserted: (r && r.rowCount) > 0 };
}

/** 이 업체의 열린 작업 목록 + 각 작업의 작업별 번호와 「실제로 가는 곳」(화면용 · resolveRecipient 와 같은 판정). 반환 번호는 숫자 원문 — 내보내기 전에 호출부가 가린다(staffView · advertiserView).
 *  `filter` = 호출부가 주는 스코프 게이트(async (w)=>bool) — 광고주 세션은 `_ensureThreadScope` 와 같은 판정을 여기에 꽂는다(브랜드 링크 = 배정된 작업만). */
async function listWorks(advertiserId, db = getPool(), { filter = null } = {}) {
  const id = String(advertiserId || '').trim();
  const st = await getSettings(id, db);
  const trackB = require('./trackB.service');
  const out = [];
  for (const w of await _openWorks(db, { advertiserId: id })) {
    const owner = await trackB.advertiserForTab({ sheetId: w.sheetId, tabName: w.tabName });
    if (!owner || String(owner.id) !== id) continue;
    if (filter && !(await filter(w))) continue;
    const wp = await getWorkPhone(db, w.sheetId, w.tabName);
    const eff = await resolveRecipient(db, { advertiserId: id, sheetId: w.sheetId, tabName: w.tabName, settings: st });
    out.push({ sheetId: w.sheetId, tabName: w.tabName, title: w.title, phone: wp || '', effective: { source: eff.source, phone: eff.phone, reason: eff.reason } });
  }
  return out;
}

/* ── 광고주가 직접 넣는 받는 번호 (결정 520) ─────────────────────────────
 * ★★ 받는 번호는 **광고주(업체)만** 넣고 바꾼다 — 우리 직원(관리자·마스터 포함)은 읽기 전용(가려진 번호)이다.
 *    쓰는 길은 이 아래 advertiser* 함수 뿐이고, 라우트는 `/api/trackb/my-deploy-notify*`(광고주 토큰 · 업체는 토큰에서만).
 * ★★ 「번호 입력 창」 조건 = 번호가 없을 때만. 끄기는 번호를 지우지 않으므로 창을 다시 띄우지 않는다.
 *    업체 접속(링크·계정) = 기본 번호가 없으면 / 브랜드 링크 = 보이는 열린 작업 중 받는 번호(작업별·기본)가 없는 작업이 있으면. */
const BAD_PHONE = '휴대폰 번호 형식이 올바르지 않습니다. 010으로 시작하는 번호를 넣어 주세요.';
function _maskedEff(e) { return { source: e.source || '', reason: e.reason || '', phoneMasked: maskPhone(e.phone) }; }

/** 광고주 화면용 한 덩어리. brand=true(브랜드 링크)는 회사 기본 번호·스위치를 못 만지므로 번호 원문을 주지 않는다(가린 번호만). */
async function advertiserView({ advertiserId, brand = false, filter = null } = {}, db = getPool()) {
  const id = String(advertiserId || '').trim();
  const st = await getSettings(id, db);
  const works = await listWorks(id, db, { filter });
  const hasDefault = !!normalizePhone(st.phone);
  const needsGate = brand ? works.some(w => !w.phone && !hasDefault) : !hasDefault;
  return {
    brand: !!brand, enabled: !!st.enabled, hasDefault, needsGate,
    phone: brand ? '' : (normalizePhone(st.phone) || ''), phoneMasked: maskPhone(st.phone),
    canEditDefault: !brand, canToggle: !brand,
    works: works.map(w => ({ sheetId: w.sheetId, tabName: w.tabName, title: w.title, phone: brand ? '' : w.phone, phoneMasked: maskPhone(w.phone), hasOwn: !!w.phone, effective: _maskedEff(w.effective) })),
  };
}

/** 기본 번호 저장(업체 접속 전용). 번호 필수 · 처음 넣는 것이면 자동으로 켠다(이미 번호가 있었으면 켜짐/꺼짐은 그대로). 한 문장 UPSERT = 원자적. */
async function advertiserSetDefault({ advertiserId, phone, by = '' } = {}, db = getPool()) {
  const id = String(advertiserId || '').trim();
  if (!id) return { ok: false, code: 'advertiser_required', error: '업체를 알 수 없습니다.' };
  const norm = normalizePhone(phone);
  if (!norm) return { ok: false, code: 'bad_phone', error: BAD_PHONE };
  const { rows: adv } = await db.query('SELECT 1 FROM advertisers WHERE id=$1', [id]);
  if (!adv.length) return { ok: false, code: 'advertiser_not_found', error: '업체를 찾을 수 없습니다.' };
  await db.query(
    `INSERT INTO trackb_advertiser_prefs (advertiser_id, deploy_notify_enabled, notify_phone, updated_by, updated_at)
     VALUES ($1,TRUE,$2,$3,NOW())
     ON CONFLICT (advertiser_id) DO UPDATE
       SET deploy_notify_enabled = CASE WHEN COALESCE(trackb_advertiser_prefs.notify_phone,'') = '' THEN TRUE ELSE trackb_advertiser_prefs.deploy_notify_enabled END,
           notify_phone=$2, updated_by=$3, updated_at=NOW()`,
    [id, norm, String(by || '').slice(0, 100)]);
  logger.info(`[work-deploy-notify] 광고주 기본 번호 저장 업체=${id} 번호=${maskPhone(norm)} by=${by}`);
  return { ok: true };
}

/** 켜기/끄기(업체 접속 전용). 끄기는 번호를 건드리지 않는다. 켜기는 기본 번호가 있어야 한다(없으면 켜도 아무 데도 안 간다). 번호 칸은 읽어 다시 쓰지 않는다(동시 저장 덮어쓰기 방지). */
async function advertiserSetEnabled({ advertiserId, enabled, by = '' } = {}, db = getPool()) {
  const id = String(advertiserId || '').trim();
  if (!id) return { ok: false, code: 'advertiser_required', error: '업체를 알 수 없습니다.' };
  const on = enabled === true;
  const r = await db.query(
    `UPDATE trackb_advertiser_prefs SET deploy_notify_enabled=$2, updated_by=$3, updated_at=NOW()
      WHERE advertiser_id=$1 AND ($2::boolean = FALSE OR COALESCE(notify_phone,'') <> '')`,
    [id, on, String(by || '').slice(0, 100)]);
  if (on && !(r.rowCount > 0)) return { ok: false, code: 'phone_required', error: '알림을 켜려면 받을 번호를 먼저 넣어 주세요.' };
  logger.info(`[work-deploy-notify] 광고주 알림 ${on ? '켬' : '끔'} 업체=${id} by=${by}`);
  return { ok: true, enabled: on };
}

/** 작업별 번호 저장/삭제(스코프 확인은 호출부가 한 뒤 부른다 · 소유는 setWorkPhone 이 다시 확인). */
async function advertiserSetWorkPhone({ advertiserId, sheetId, tabName, phone, by = '' } = {}, db = getPool()) {
  const r = await setWorkPhone({ advertiserId, sheetId, tabName, phone, by }, db);
  if (r.ok) logger.info(`[work-deploy-notify] 광고주 작업별 번호 ${r.phone ? '저장 ' + maskPhone(r.phone) : '삭제'} 업체=${advertiserId} by=${by}`);
  return r;
}

/** 브랜드 링크 입력 창: 이 세션이 보는 열린 작업 중 받는 번호(작업별·기본 모두)가 없는 작업에만 같은 번호를 작업별 번호로 넣는다. 이미 번호가 있는 작업은 건드리지 않는다. */
async function advertiserFillMissing({ advertiserId, phone, by = '', filter = null } = {}, db = getPool()) {
  const norm = normalizePhone(phone);
  if (!norm) return { ok: false, code: 'bad_phone', error: BAD_PHONE };
  const st = await getSettings(advertiserId, db);
  if (normalizePhone(st.phone)) return { ok: true, filled: 0 };      // 회사 기본 번호가 있으면 채울 작업이 없다
  let filled = 0;
  for (const w of await listWorks(advertiserId, db, { filter })) {
    if (w.phone) continue;
    const r = await setWorkPhone({ advertiserId, sheetId: w.sheetId, tabName: w.tabName, phone: norm, by, onlyIfAbsent: true }, db);
    if (r.ok && r.inserted) filled++;
  }
  logger.info(`[work-deploy-notify] 브랜드 링크 작업별 번호 채움 ${filled}건 업체=${advertiserId} 번호=${maskPhone(norm)} by=${by}`);
  return { ok: true, filled };
}

/** 우리 직원(관리자·마스터) 화면용 — 읽기 전용 · 번호는 전부 가려서(010-****-5678). 원문 번호는 이 응답에 없다. */
async function staffView(advertiserId, db = getPool()) {
  const id = String(advertiserId || '').trim();
  const st = await getSettings(id, db);
  const works = await listWorks(id, db);
  const hasDefault = !!normalizePhone(st.phone);
  return {
    settings: { enabled: !!st.enabled, hasPhone: hasDefault, phoneMasked: maskPhone(st.phone), updatedBy: st.updatedBy, updatedAt: st.updatedAt },
    works: works.map(w => ({ sheetId: w.sheetId, tabName: w.tabName, title: w.title, hasOwn: !!w.phone, phoneMasked: maskPhone(w.phone), effective: _maskedEff(w.effective) })),
  };
}

/** 닫히지 않은 업체 소유 작업 후보 — 자동 점검(켜진 업체만)과 화면 목록(한 업체)이 같은 조인을 쓴다. 소유는 호출부가 advertiserForTab 으로 다시 확인한다. */
async function _openWorks(db, { advertiserId = null, onlyEnabled = false } = {}) {
  const { rows } = await db.query(
    `SELECT DISTINCT ac.advertiser_id AS "advertiserId", tc.sheet_id AS "sheetId", tc.tab_name AS "tabName",
            COALESCE(NULLIF(btrim(tc.workboard_display_name),''), NULLIF(btrim(tc.display_name),''), tc.tab_name) AS title
       FROM advertiser_campaigns ac
       LEFT JOIN trackb_advertiser_prefs p ON p.advertiser_id = ac.advertiser_id
       JOIN raw_sheet_tabs r ON r.sheet_id = ac.sheet_id AND (ac.tab_gid IS NULL OR r.tab_gid = ac.tab_gid)
       JOIN tab_configs tc ON tc.sheet_id = r.sheet_id AND tc.tab_name = r.tab_name
      WHERE ac.deleted_at IS NULL AND COALESCE(tc.is_closed, FALSE) = FALSE
        AND ($1::text IS NULL OR ac.advertiser_id = $1)
        AND ($2::boolean = FALSE OR p.deploy_notify_enabled = TRUE)
      ORDER BY 1, 2, 3`, [advertiserId, onlyEnabled]);
  return rows;
}

async function recentSends(advertiserId, limit = 10, db = getPool()) {
  const { rows } = await db.query(
    `SELECT id, kind, to_char(day,'YYYY-MM-DD') AS day, work_title AS "workTitle", state, reason,
            phone_masked AS "phoneMasked", recipient_source AS "recipientSource", created_at AS "createdAt"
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
async function _variables({ title, day, token, sheetId, tabName }) {
  return { '#{작업명}': _clip(title, VAR_MAX), '#{오늘날짜}': _fmtDay(day), '#{업체접속코드}': await workLinkValue(token, sheetId, tabName) };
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
    const cands = await _openWorks(db, { onlyEnabled: true });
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
    // ★ 받는 사람 = resolveRecipient 한 곳(자동). 시험 발송은 담당자가 적은 번호로 간다(스위치·작업별 번호와 무관).
    const rcp = kind === 'test' ? { enabled: true, phone: normalizePhone(toPhone), source: '', reason: '' }
      : await resolveRecipient(db, { advertiserId, sheetId, tabName });
    const phone = rcp.phone, source = rcp.source;
    const token = await _activeToken(db, advertiserId);
    const title = await _workTitle(db, sheetId, tabName);
    const blocked = (kind === 'auto' && !rcp.enabled) ? 'disabled' : !phone ? 'no_phone' : !token ? 'no_token' : '';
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
        `INSERT INTO trackb_deploy_notify_sends (kind, sheet_id, tab_name, day, advertiser_id, work_kind, state, reason, phone_masked, template_id, work_title, created_by, recipient_source)
         VALUES ('auto',$1,$2,$3::date,$4,$5,'pending','',$6,$7,$8,$9,$10)
         ON CONFLICT (sheet_id, tab_name, day) WHERE kind = 'auto'
         DO UPDATE SET state='pending', reason='', phone_masked=$6, template_id=$7, work_title=$8, advertiser_id=$4, work_kind=$5, recipient_source=$10, updated_at=NOW()
           WHERE trackb_deploy_notify_sends.state='skipped'
         RETURNING id`,
        [sheetId, tabName, day, advertiserId, workKind || '', maskPhone(phone), templateId, title, by || '', source])
      : await _claimTest(db, { sheetId, tabName, day, advertiserId, workKind, phone, templateId, title, by });
    if (ins.tooSoon) return { state: null, reason: 'too_soon' };
    if (!ins.rows.length) return { state: null, reason: 'already_handled' };
    const id = ins.rows[0].id;
    const res = await _callProvider({
      phone, templateId, vars: await _variables({ title, day, token, sheetId, tabName }),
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
  normalizePhone, maskPhone, judgeTabDay, getSettings, saveSettings, resolveRecipient, setWorkPhone, listWorks,
  advertiserView, advertiserSetDefault, advertiserSetEnabled, advertiserSetWorkPhone, advertiserFillMissing, staffView, getWorkPhone, workLinkValue, recentSends, runSweep, sendTest,
  __setPoolForTest, __setProviderForTest,
  _variables, _fmtDay, PENDING_STALE_MIN,
};
