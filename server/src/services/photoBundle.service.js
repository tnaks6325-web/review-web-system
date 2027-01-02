/**
 * photoBundle.service.js — 일반 리뷰작업 포토사진 자동 분배 1단계 (결정 511 · migration 247).
 *
 * 흐름: 직원이 사진을 올린다(공고 진행 중에도 · 작업당 300장) → AI 가 「같은 배경」끼리 묶어 **제안**한다(백그라운드) →
 *       직원이 옮기기·합치기·나누기 뒤 **확정** → 확정된 묶음만 리뷰어에게 나간다.
 *       포토리뷰 줄의 리뷰어가 「리뷰를 쓸 차례」가 되면 남은 확정 묶음을 **하나** 받는다. 없으면 첨부기한만큼 「사진 준비 중」.
 *
 * ★★ 「리뷰를 쓸 차례」 = 코드에 이미 있는 그 상태(결정 371) — 리뷰어 홈 카드 「리뷰 미제출」:
 *      reviewer_participations.lifecycle_status='active' · review_obligation_status='pending'(reviewObligation 의 같은 표) +
 *      연결 주문이 작업표에 반영됨(mirror_status='written') + 리뷰 미제출(review_index.is_submitted=false). 새 판정을 세우지 않는다.
 *      (순차진행 `turn_starts_at` = 구매 차례와 이름만 같다 — 코드에서 `photoEligibleAt` 으로만 부른다.)
 * ★★ 배정 = 읽는 순간(리뷰어 화면 · 제출) + 묶음이 확정되는 순간 기다리던 줄에게 **기다린 순서대로**(eligible_at ↑ · 줄 번호 ↑).
 *      근거: ① 구매양식 반영(핫패스)에 쓰기를 더하지 않는다 ② 화면을 안 여는 사람에게 묶음이 묶이지 않는다 ③ 확정 순간 FIFO 가
 *      「먼저 기다린 사람이 먼저」를 지킨다(열어 보는 순서로 새치기 불가 — 읽는 순간의 배정도 같은 FIFO 를 먼저 돌린다).
 * ★★ 잠금: 탭별 어드바이저리 잠금(`photo_dist`)이 첫 잠금 → 묶음 행 `FOR UPDATE SKIP LOCKED` → 배정 INSERT. 부분 유일 색인이 마지막 방어.
 *      배분(읽기·제출)은 작업표 줄·공고 행·탭 잠금(`sheetless_worktable:`)을 잡지 않는다(읽기만) → 결정 439·444 의 순서와 얽히지 않는다.
 * ★★ 잠금 순서(결정 573 · 여기가 단일 출처 · 완화 금지): 사진 탭 잠금(`photo_dist`) → 작업표 탭 잠금(`sheetless_worktable:`) → 공고 행 → 사진 줄 →
 *      묶음 행(번호 순) → 작업표 줄 → 배정 행. SKIP LOCKED 는 기다리지 않아 제외. 탭 이름 바꾸기만 작업표 줄을 사진 줄보다 먼저 쓴다 —
 *      묶음과 작업표 줄을 함께 잡는 길은 모두 공고 행을 먼저 쥐므로 서로 엇갈리지 않는다.
 * ★★ 돌아가는 길: 줄이 사라지거나(삭제·탈락·담당 변경) 주문이 취소되거나 미작성 종결되면 배정은 **읽을 때** 정리된다(쓰기 훅 0) —
 *      단 `reviewed_at`(리뷰 제출 완료 트랜잭션 안에서 새김)이 있으면 돌리지 않는다.
 * ★★ fail 방향: 스위치 읽기 실패 · 표 없음 · 판정 오류 = **종전 동작**(기다림·잠금·표시 0 — 리뷰어를 막지 않는다).
 *      사진 보기 통로는 반대(fail-closed): 조회 실패 503 · 배정 밖 404 · 드라이브 읽기 0.
 * ★ 스위치: app_settings.photo_distribution = {"mode":"off"}(재배포 없음 · 10초 캐시) · 비상 env PHOTO_DISTRIBUTION_OFF=1. 기본 켜짐.
 *      공고에 「업체제공 이미지 사용」(photo_use)이 꺼져 있으면(기본) 종전과 완전히 같다.
 * ★ 결정 525(3단계) — photo_use 는 **첫 묶음이 확정될 때** 자동으로 켜진다(올리기만 한 상태는 리뷰어를 잠그지 않는다). 올리기 규칙은 `uploadPhoto` 한 곳(직원 입구·인트라넷 입구 공용).
 *      묶음 상태는 (시트·탭) 단위 버전 번호를 갖고, 고치는 쪽이 번호를 보내면 늦은 쪽을 409 로 거절한다(번호를 안 보내는 옛 직원 창은 종전처럼 받는다).
 * ★★ 결정 573(migration 265) — 옵션이 여러 개인 공고: 묶음마다 범위(option_scope 'all'|'opts' · option_keys)를 직원이 고른다.
 *      **리뷰어는 사지 않은 것의 사진을 절대 받지 않는다** — 'opts' 는 언제나 그 옵션 구매자에게만 · 'all' 은 누구나 · 범위 없음(NULL)은 공고의 옵션이
 *      하나 이하(**마감 포함 행 수**)일 때만. 줄의 옵션 = 대응표(photo_order_options · 이름 바꾸기·합치기가 적음) → 작업표 옵션 칸 → 주문의 선택 옵션
 *      (공백·대소문자 무시 **완전 일치만**) → 모름(「전체」만). 배분은 `planHandout` 한 곳 · 새 칸·표가 없으면 종전 동작(여러 개 공고는 종전처럼 꺼짐).
 */
'use strict';

const crypto = require('crypto');
const { logger } = require('../utils/logger');

const MAX_PHOTOS_PER_WORK = 300;
const WAIT_CHOICES = [3, 5, 7];   // ★ 업체제공 이미지 첨부기한 = 3·5·7일 세 가지만(사용자 확정 2026-12-21). 이 밖의 값은 거절 — 가까운 값으로 접지 않는다
const MAX_WAIT_DAYS = 7;
const DEFAULT_WAIT_DAYS = 3;
const SETTING_KEY = 'photo_distribution';
const SWITCH_CACHE_MS = 10 * 1000;
const CAMP_CACHE_MS = 10 * 1000;
const GROUP_CHUNK = 40;
const GROUP_STALE_MS = 6 * 60 * 1000;
const DAY_MS = 86400000;
const PHOTO_MIME = /^image\/(?:jpe?g|png|webp|heic|heif)$/i;
const INTRANET_MAX_PHOTO_BYTES = 10 * 1024 * 1024;   // 인트라넷 입구 사진 한 장 상한(디코딩 뒤 · 영수증 입구와 같은 「10MB 이하」)
const VERSION_MSG = '다른 곳에서 먼저 바뀌었어요 — 새로 불러오기';

function _pool() { return require('../db/pool'); }

/* ── 스위치 ─────────────────────────────────────────────────────────────── */
let _swCache = null;
function parseSwitch(raw) {
  let v; try { v = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (_) { return true; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return true;
  return String(v.mode || '').trim().toLowerCase() !== 'off';
}
/** @returns {Promise<boolean>} 켜짐 여부 — 읽기 실패 = 꺼짐(종전 동작 · 캐시하지 않음) */
async function distributionEnabled(db, { now = Date.now(), env = process.env } = {}) {
  if (String(env.PHOTO_DISTRIBUTION_OFF || '').trim() === '1') return false;
  if (_swCache && now - _swCache.at < SWITCH_CACHE_MS) return _swCache.on;
  try {
    const { rows } = await (db || _pool()).query('SELECT value FROM app_settings WHERE key = $1 LIMIT 1', [SETTING_KEY]);
    const on = rows.length ? parseSwitch(rows[0].value) : true;
    _swCache = { at: now, on };
    return on;
  } catch (_) { return false; }
}
function _resetCaches() { _swCache = null; _campCache.clear(); _schemaCache = null; }

/* ── 옵션 범위 (결정 573) ─────────────────────────────────────────────────── */
const SCOPE_MSG = '어느 옵션의 사진인지 먼저 골라 주세요.';
const GONE_PREFIX = '__gone__:';   // 묶음이 가리키던 옵션이 사라진 뒤 다른 옵션이 그 이름을 가져간 경우의 표식(되살아나지 않게)
const _SCHEMA_SQL = `SELECT (to_regclass('photo_order_options') IS NOT NULL AND (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'photo_bundles' AND column_name IN ('option_scope', 'option_keys')) = 2) AS ok`;
let _schemaCache = null;
/** 265 의 칸·표가 있는가 — 있으면 계속 기억, 없으면 10초만. 읽기 실패 = 없음(종전 동작). */
async function scopeSchemaReady(db) {
  if (_schemaCache && (_schemaCache.ok || Date.now() - _schemaCache.at < SWITCH_CACHE_MS)) return _schemaCache.ok;
  try {
    const { rows } = await (db || _pool()).query(_SCHEMA_SQL);
    const ok = !!(rows[0] && rows[0].ok === true);
    _schemaCache = { at: Date.now(), ok };
    return ok;
  } catch (_) { return false; }
}
const _normName = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();   // 주문 쪽(campaignState `_normOptLabel`)과 같은 비교
/** 글자 → 옵션 열쇠. 완전 일치만(부분 일치 금지) · 표기만 다른 열쇠가 둘이면 글자까지 같은 것, 그것도 없으면 모름. SQL 의 `_SQL_MATCH` 와 같은 규칙. */
function matchOptionKey(name, keys) {
  const n = _normName(name);
  if (!n) return null;
  const hit = keys.filter(k => _normName(k) === n);
  const exact = hit.filter(k => k.trim() === String(name).trim()).sort();
  if (exact.length) return exact[0];
  return hit.length === 1 ? hit[0] : null;
}
/** 줄의 옵션 — row { rec_key, option_text, selected_opt_key }. 대응표에 줄이 있으면 이름으로 되짚지 않는다. */
function resolveRowKey(row, keys) {
  if (row.rec_key !== null && row.rec_key !== undefined) return keys.includes(row.rec_key) ? row.rec_key : null;
  return matchOptionKey(row.option_text, keys) || matchOptionKey(row.selected_opt_key, keys);
}
/** 직원이 고른 범위가 쓸 수 있는가 — 'all' 또는 열쇠 중 하나라도 공고에 남아 있음(마감 포함). */
function scopeUsable(b, keys) {
  return b.option_scope === 'all' || (b.option_scope === 'opts' && (b.option_keys || []).some(k => keys.includes(k)));
}
function bundleFits(b, optKey, single) {
  if (b.option_scope === 'all') return true;
  if (b.option_scope === 'opts') return optKey != null && (b.option_keys || []).includes(optKey);
  return !b.option_scope && single;
}
/**
 * ★ 나눠 주기 계획(순수 함수 — 배분·부족·독촉 최종 게이트가 같이 쓴다).
 *   rows = 기다린 순서의 [{ rowIndex, optKey }] · bundles = 남은 확정 묶음 [{ id, option_scope, option_keys }] · optionKeys = 공고의 옵션 열쇠 전부(마감 포함).
 *   줄마다 맞는 묶음 중 **범위가 좁은 것부터**(옵션 수 적은 것 → 「전체」·범위 없음) · 같으면 번호 순.
 */
function planHandout(rows, bundles, { optionKeys = [] } = {}) {
  const single = optionKeys.length <= 1;
  const width = (b) => (b.option_scope === 'opts' ? (b.option_keys || []).filter(k => optionKeys.includes(k)).length : Number.MAX_SAFE_INTEGER);
  const free = [...bundles].sort((a, b) => (width(a) - width(b)) || (Number(a.id) - Number(b.id)));
  const used = new Set();
  const out = [];
  for (const r of rows) {
    const i = free.findIndex((b, k) => !used.has(k) && bundleFits(b, r.optKey, single));
    if (i < 0) continue;
    used.add(i);
    out.push({ rowIndex: r.rowIndex, bundleId: Number(free[i].id), row: r });
  }
  return out;
}
async function _campOptions(db, campaignId) {
  const { rows } = await db.query('SELECT opt_key, product_name, unit_kind, status FROM campaign_options WHERE campaign_id = $1 ORDER BY sort_order, id', [campaignId]);
  return rows;
}
const _scopeSig = (b) => (b.option_scope ? [b.option_scope, ...[...(b.option_keys || [])].sort()].join('\n') : '');

/* ── 트랜잭션 · 잠금 ─────────────────────────────────────────────────────── */
async function _tx(db, fn) {
  const client = await (db || _pool()).connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* 이미 끊김 */ }
    throw e;
  } finally { if (client.release) client.release(); }
}
async function _lockTab(client, sheetId, tabName) {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('photo_dist'), hashtext($1))`, [`${sheetId}:${tabName}`]);
}
/** 공고 행 잠금 — 옵션 이름 바꾸기(공고 행 FOR UPDATE)와 줄을 세운다. 묶음 잠금·번호 확인보다 **먼저** 부른다(잠금 순서 = 파일 머리말). */
async function _lockCampaign(client, campaignId) {
  await client.query('SELECT id FROM recruit_campaigns WHERE id = $1 FOR NO KEY UPDATE', [campaignId]);
}

/* ── 묶음 버전 번호 (결정 525) — 탭 잠금 안에서만 읽고 올린다 ───────────────── */
async function _readVersion(client, sheetId, tabName) {
  const { rows } = await client.query('SELECT version FROM photo_tab_versions WHERE sheet_id = $1 AND tab_name = $2 LIMIT 1', [sheetId, tabName]);
  return rows[0] ? Number(rows[0].version) : 0;
}
/** 고치려는 쪽이 보낸 번호가 지금과 다르면 409. 번호를 안 보냈으면(옛 직원 창) 종전처럼 통과 — 배포 스큐(결정 525). */
async function _checkVersion(client, camp, expected) {
  if (expected === undefined || expected === null || expected === '') return;
  const n = Number(expected);
  if (!Number.isInteger(n) || n < 0) throw _fail('bad_version', '버전 값이 올바르지 않아요.', 400);
  const cur = await _readVersion(client, camp.sheetId, camp.tabName);
  if (cur !== n) throw Object.assign(_fail('version_conflict', VERSION_MSG, 409), { currentVersion: cur });
}
/** 묶음이 바뀌었다 → +1. 표가 없으면(마이그레이션 지연) 번호만 못 올린다 — 직원 일은 막지 않는다(SAVEPOINT 로 트랜잭션을 지킨다). */
async function _bumpVersion(client, camp, by) {
  try {
    await client.query('SAVEPOINT photo_ver');
    const { rows } = await client.query(
      `INSERT INTO photo_tab_versions (sheet_id, tab_name, version, updated_by) VALUES ($1, $2, 1, $3)
       ON CONFLICT (sheet_id, tab_name) DO UPDATE SET version = photo_tab_versions.version + 1, updated_at = NOW(), updated_by = EXCLUDED.updated_by RETURNING version`,
      [camp.sheetId, camp.tabName, String(by || '').slice(0, 80)]);
    await client.query('RELEASE SAVEPOINT photo_ver');
    return Number(rows[0].version);
  } catch (e) {
    try { await client.query('ROLLBACK TO SAVEPOINT photo_ver'); await client.query('RELEASE SAVEPOINT photo_ver'); } catch (_) { /* 바깥이 정리 */ }
    logger.warn(`[photoBundle] 묶음 버전 올리기 실패(묶음 변경은 그대로): ${e.message}`);
    return null;
  }
}

/* ── 공고 ↔ 탭 ──────────────────────────────────────────────────────────── */
const _campCache = new Map();   // `${sheet}|${tab}` → { at, camp }
function _campRow(r) {
  return r ? {
    id: r.id, sheetId: r.linked_sheet_id, tabName: r.linked_tab_name, reviewType: r.review_type || '',
    workKind: r.work_kind || '', channel: r.channel || '', title: r.title || '',
    photoUse: r.photo_use === true, waitDays: Number.isInteger(Number(r.photo_wait_days)) ? Number(r.photo_wait_days) : DEFAULT_WAIT_DAYS,
    enabledAt: r.photo_enabled_at || null, optionTotal: Number(r.option_total) || 0,
    status: r.status || '', archived: !!r.archived_at,
  } : null;
}
const _CAMP_COLS = `rc.id, rc.linked_sheet_id, rc.linked_tab_name, rc.review_type, rc.work_kind, rc.channel, rc.title,
  rc.photo_use, rc.photo_wait_days, rc.photo_enabled_at, rc.status, rc.archived_at,
  (SELECT COUNT(*) FROM campaign_options co WHERE co.campaign_id = rc.id) AS option_total`;   // ★ 결정 573: 마감 옵션도 센다(마감 옵션에도 산 사람이 있다)
/** 옵션이 여러 개인 공고만 265 칸·표를 확인한다(하나 이하 공고는 조회가 늘지 않는다). */
async function _withSchema(db, camp) {
  if (camp && camp.optionTotal > 1) camp.scopeReady = await scopeSchemaReady(db);
  return camp;
}
async function campaignById(db, campaignId) {
  const { rows } = await (db || _pool()).query(`SELECT ${_CAMP_COLS} FROM recruit_campaigns rc WHERE rc.id = $1 LIMIT 1`, [String(campaignId || '')]);
  return _withSchema(db, _campRow(rows[0]));
}
/** 탭에 묶인 공고(사진 사용 켜진 것 먼저) — 10초 캐시. 조회 실패는 던진다(호출부가 종전 동작으로 접는다). */
async function campaignForTab(db, sheetId, tabName, { now = Date.now(), fresh = false } = {}) {
  const key = `${sheetId}|${tabName}`;
  const hit = _campCache.get(key);
  if (!fresh && hit && now - hit.at < CAMP_CACHE_MS) return hit.camp;
  const { rows } = await (db || _pool()).query(
    `SELECT ${_CAMP_COLS} FROM recruit_campaigns rc
      WHERE rc.linked_sheet_id = $1 AND rc.linked_tab_name = $2
      ORDER BY rc.photo_use DESC, (rc.status = 'active') DESC, rc.id LIMIT 1`, [sheetId, tabName]);
  const camp = await _withSchema(db, _campRow(rows[0]));
  if (_campCache.size > 2000) _campCache.clear();
  _campCache.set(key, { at: now, camp });
  return camp;
}
/** 대상 범위 — 일반 리뷰(work_kind ''|review) · 동시진행(네이버+쿠팡) 아님 · 작업표 연결됨. 아니면 이유 문장.
 *  ★ 옵션 여러 개(결정 573)는 직원·리뷰어 쪽에서 된다. 옵션을 고르는 화면이 없는 인트라넷 입구만 `refuseMultiOption` 으로 거절한다(265 가 아직 없으면 모두 거절 = 종전). */
function eligibility(camp, { refuseMultiOption = false } = {}) {
  if (!camp) return { ok: false, code: 'no_campaign', message: '이 공고를 찾지 못했습니다.' };
  if (!camp.sheetId || !camp.tabName) return { ok: false, code: 'not_linked', message: '작업표에 연결된 공고에서만 사진을 올릴 수 있어요.' };
  if (camp.workKind && camp.workKind !== 'review') return { ok: false, code: 'work_kind', message: '일반 리뷰 공고에서만 사진을 나눠 줄 수 있어요(영수증·예약·블로그·Q&A 공고는 해당 없음).' };
  if (/네이버\s*\+\s*쿠팡/.test(camp.channel)) return { ok: false, code: 'dual', message: '네이버·쿠팡 동시진행 공고는 아직 사진을 나눠 줄 수 없어요(첫 버전 제외).' };
  if (camp.optionTotal > 1 && (refuseMultiOption || camp.scopeReady === false)) return { ok: false, code: 'multi_option', message: '선택지(옵션)가 여러 개인 공고는 아직 사진을 나눠 줄 수 없어요(첫 버전 제외).' };
  return { ok: true };
}

/* ── 「리뷰 차례」 줄 — 단일 출처 SQL 조각 ───────────────────────────────────
   pw_* 별칭(바깥 별칭과 겹치지 않게). 줄 = (sheet_id, tab_name, row_index). */
/* ★ 「이 줄은 포토 줄인가」 = `reviewType.resolveReviewType` 와 같은 우선순위·같은 어휘·같은 순서 — ① 행의 리뷰옵션 칸 → ② 공고 → ③ 탭 설정.
   각 단계는 `normalizeReviewType` 과 같은 순서(혼합 → 구매확정 → 포토 → 별점 → 텍스트)로 읽고, 혼합·모르는 값·빈 값은 「그 단계 값 없음」으로 보고 다음 단계로 간다.
   행이 텍스트·구매확정이면 포토 공고여도 사진을 주지 않고 기다리게도 하지 않는다. (어휘표를 고치면 `photoBundleReviewFixes.test.js` 의 대조 시험이 알려준다.) */
const _RT_SQL = (expr) => `(CASE WHEN ${expr} IS NULL THEN NULL
      WHEN ${expr} ~* '혼합|믹스|mix' THEN NULL
      WHEN ${expr} ~* '구매[[:space:]]*확정|purchase_?confirm|confirm' THEN 'confirm'
      WHEN ${expr} ~* '포토|사진|photo' THEN 'photo'
      WHEN ${expr} ~* '별점|평점|star' THEN 'star'
      WHEN ${expr} ~* '텍스트|text' THEN 'text' END)`;
const _ROW_OPT_TYPE = `(SELECT pw_x.t FROM (SELECT ${_RT_SQL('pw_e.value')} AS t
    FROM jsonb_each_text(CASE WHEN jsonb_typeof(pw_ri.row_json) = 'object' THEN pw_ri.row_json ELSE '{}'::jsonb END) pw_e
    WHERE pw_e.key ~ '리뷰[[:space:]]*옵션' ORDER BY pw_e.key) pw_x WHERE pw_x.t IS NOT NULL LIMIT 1)`;
const _TAB_REVIEW_TYPE = `(SELECT pw_tc.review_type FROM tab_configs pw_tc WHERE pw_tc.sheet_id = pw_rp.sheet_id AND pw_tc.tab_name = pw_rp.tab_name LIMIT 1)`;
const _ROW_IS_PHOTO = `(COALESCE(${_ROW_OPT_TYPE}, ${_RT_SQL('pw_rc.review_type')}, (SELECT ${_RT_SQL('pw_t.v')} FROM (SELECT ${_TAB_REVIEW_TYPE} AS v) pw_t)) = 'photo')`;
const _BASE_AT = `GREATEST(COALESCE(pw_os.sheet_written_at, pw_os.submitted_at, NOW()), COALESCE(pw_rc.photo_enabled_at, pw_os.sheet_written_at, pw_os.submitted_at, NOW()))`;
/* ★ 배정은 「그 주문」에 묶인다 — 줄 좌표(시트·탭·줄)는 직원이 맨 끝 줄을 지우면 다른 주문이 다시 쓸 수 있다. osExpr(후보의 주문 번호 글자)가 있으면 그 주문의 배정만 센다. */
const _LIVE_ASSIGN = (rowExpr, sheetExpr, tabExpr, osExpr = null) => `EXISTS (SELECT 1 FROM photo_assignments pw_pa WHERE pw_pa.sheet_id = ${sheetExpr} AND pw_pa.tab_name = ${tabExpr} AND pw_pa.row_index = ${rowExpr} AND pw_pa.released_at IS NULL${osExpr ? ` AND (pw_pa.order_submission_id IS NULL OR pw_pa.order_submission_id = ${osExpr})` : ''})`;
/* 지금 그 좌표에 활성 참여가 있으면 그 주문의 배정만 내 것 — 활성 참여가 없으면(제출 뒤 취소 등) 배정 기록이 그대로 보인다. a = photo_assignments 별칭. */
const _ASG_IS_CURRENT = (a) => `NOT EXISTS (SELECT 1 FROM reviewer_participations pw_cur WHERE pw_cur.sheet_id = ${a}.sheet_id AND pw_cur.tab_name = ${a}.tab_name AND pw_cur.row_index = ${a}.row_index
      AND pw_cur.lifecycle_status = 'active' AND ${a}.order_submission_id IS NOT NULL AND pw_cur.order_submission_id::text <> ${a}.order_submission_id)`;
const _AVAILABLE_BUNDLE = (sheetExpr, tabExpr) => `EXISTS (SELECT 1 FROM photo_bundles pw_b WHERE pw_b.sheet_id = ${sheetExpr} AND pw_b.tab_name = ${tabExpr} AND pw_b.status = 'confirmed'
    AND EXISTS (SELECT 1 FROM photo_items pw_i WHERE pw_i.bundle_id = pw_b.id AND pw_i.deleted_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM photo_assignments pw_a2 WHERE pw_a2.bundle_id = pw_b.id AND pw_a2.released_at IS NULL))`;
const _TURN_FROM = `FROM reviewer_participations pw_rp
    JOIN order_submissions pw_os ON pw_os.id = pw_rp.order_submission_id AND pw_os.deleted_at IS NULL AND pw_os.mirror_status = 'written'
    JOIN review_index pw_ri ON pw_ri.sheet_id = pw_rp.sheet_id AND pw_ri.tab_name = pw_rp.tab_name AND pw_ri.row_index = pw_rp.row_index AND pw_ri.is_submitted = FALSE
    JOIN recruit_campaigns pw_rc ON pw_rc.linked_sheet_id = pw_rp.sheet_id AND pw_rc.linked_tab_name = pw_rp.tab_name AND pw_rc.photo_use = TRUE
    LEFT JOIN photo_row_states pw_st ON pw_st.sheet_id = pw_rp.sheet_id AND pw_st.tab_name = pw_rp.tab_name AND pw_st.row_index = pw_rp.row_index`;
const _TURN_WHERE = `pw_rp.lifecycle_status = 'active' AND pw_rp.review_obligation_status = 'pending' AND ${_ROW_IS_PHOTO}`;
const _DEADLINE = `COALESCE(pw_st.deadline_at, ${_BASE_AT} + (pw_rc.photo_wait_days * INTERVAL '1 day'))`;

/* ── 옵션 판정 SQL (결정 573) — JS `resolveRowKey`·`bundleFits` 와 같은 규칙. 265 칸·표가 있을 때만 쓴다. */
const _ROW_OPTION_TEXT = `(SELECT pw_cp.option_text FROM campaign_participants pw_cp WHERE pw_cp.sheet_id = pw_rp.sheet_id AND pw_cp.tab_name = pw_rp.tab_name
      AND pw_cp.seq = pw_rp.row_index AND pw_cp.deleted_at IS NULL AND pw_cp.active = TRUE LIMIT 1)`;
const _ROW_RECORD = `(SELECT pw_oo.opt_key FROM photo_order_options pw_oo WHERE pw_oo.campaign_id = pw_rc.id AND pw_oo.order_submission_id = pw_os.id::text)`;
/* 빈칸 글자 집합 = JS 의 \s 와 같게 */
const _SQL_NORM = (e) => `lower(regexp_replace(COALESCE(${e}, ''), '[\\s\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]+', '', 'g'))`;
const _SQL_MATCH = (e) => `(SELECT COALESCE(MIN(pw_o.opt_key) FILTER (WHERE btrim(pw_o.opt_key) = btrim(${e})), CASE WHEN COUNT(*) = 1 THEN MIN(pw_o.opt_key) END)
      FROM campaign_options pw_o WHERE pw_o.campaign_id = pw_rc.id AND ${_SQL_NORM('pw_o.opt_key')} = ${_SQL_NORM(e)} AND ${_SQL_NORM(e)} <> '')`;
const _ROW_KEY = `NULLIF(COALESCE(
      (SELECT COALESCE((SELECT pw_o.opt_key FROM campaign_options pw_o WHERE pw_o.campaign_id = pw_rc.id AND pw_o.opt_key = pw_oo.opt_key), '')
         FROM photo_order_options pw_oo WHERE pw_oo.campaign_id = pw_rc.id AND pw_oo.order_submission_id = pw_os.id::text),
      ${_SQL_MATCH(_ROW_OPTION_TEXT)}, ${_SQL_MATCH('pw_os.selected_opt_key')}, ''), '')`;
const _ROW_ME = `CROSS JOIN LATERAL (SELECT (SELECT COUNT(*) FROM campaign_options pw_n WHERE pw_n.campaign_id = pw_rc.id) <= 1 AS single, ${_ROW_KEY} AS k) pw_me`;
const _FREE_WHERE = (sheetExpr, tabExpr) => `pw_b.sheet_id = ${sheetExpr} AND pw_b.tab_name = ${tabExpr} AND pw_b.status = 'confirmed'
               AND EXISTS (SELECT 1 FROM photo_items pw_i WHERE pw_i.bundle_id = pw_b.id AND pw_i.deleted_at IS NULL)
               AND NOT EXISTS (SELECT 1 FROM photo_assignments pw_a2 WHERE pw_a2.bundle_id = pw_b.id AND pw_a2.released_at IS NULL)`;

/**
 * 독촉·집계가 쓰는 「사진 기다리는 줄」 판정 조각(바깥 review_index 별칭 `ri`) — 사진 준비 중(배정 없음 · 기한 안 지남 · 남은 묶음 없음).
 *  ★ 독촉 후보 SQL 의 사전 필터다(LIMIT 에서 굶지 않게). 최종 게이트 `isWaitingForPhotos` 는 옵션이 얽히면 `planHandout` 으로 정확히 본다.
 *  ★ 결정 573 — 「남은 묶음」 = 이 줄에 **맞는** 묶음. 앞선 줄은 맞는 묶음 집합이 확실히 같은 줄만 센다 → 받을 줄은 절대 떨구지 않는다(덜 떨구는 쪽으로 거칠다).
 *    옵션 하나 이하 공고에서는 종전 조각과 결과가 같다. `scoped: false` = 265 가 없을 때의 종전 글자.
 */
function photoWaitingExistsSql(riAlias = 'ri', { scoped = true } = {}) {
  const q = (t) => t.replace(/pw_/g, 'pq_');
  /* ★ 기다리는 줄 = 남은 확정 묶음 수 ≤ 나보다 앞선(차례가 된 순) 아직 못 받은 줄 수 — 묶음이 하나라도 남아 있다고 뒷사람까지 「안 기다림」이 아니다(FIFO 로는 앞사람이 먼저 가져간다). */
  const fits = scoped ? ` AND (pw_b.option_scope = 'all' OR (pw_b.option_scope IS NULL AND pw_me.single) OR (pw_b.option_scope = 'opts' AND pw_me.k = ANY(pw_b.option_keys)))` : '';
  const named = (k) => `EXISTS (SELECT 1 FROM photo_bundles pw_b WHERE ${_FREE_WHERE(`${riAlias}.sheet_id`, `${riAlias}.tab_name`)} AND pw_b.option_scope = 'opts' AND ${k} = ANY(pw_b.option_keys))`;
  const sameBundles = scoped ? `
                   AND pq_rc.id = pw_rc.id AND (pq_me.k IS NOT DISTINCT FROM pw_me.k OR (NOT ${named('pq_me.k')} AND NOT ${named('pw_me.k')}))` : '';
  return `EXISTS (SELECT 1 ${_TURN_FROM}${scoped ? ` ${_ROW_ME}` : ''}
      WHERE pw_rp.sheet_id = ${riAlias}.sheet_id AND pw_rp.tab_name = ${riAlias}.tab_name AND pw_rp.row_index = ${riAlias}.row_index
        AND ${_TURN_WHERE}
        AND NOT ${_LIVE_ASSIGN(`${riAlias}.row_index`, `${riAlias}.sheet_id`, `${riAlias}.tab_name`, 'pw_rp.order_submission_id::text')}
        AND NOW() < ${_DEADLINE}
        AND (SELECT COUNT(*) FROM photo_bundles pw_b WHERE ${_FREE_WHERE(`${riAlias}.sheet_id`, `${riAlias}.tab_name`)}${fits})
            <= (SELECT COUNT(*) ${q(_TURN_FROM)}${scoped ? ` ${q(_ROW_ME)}` : ''}
                 WHERE pq_rp.sheet_id = ${riAlias}.sheet_id AND pq_rp.tab_name = ${riAlias}.tab_name AND ${q(_TURN_WHERE)}
                   AND NOT ${q(_LIVE_ASSIGN('pq_rp.row_index', 'pq_rp.sheet_id', 'pq_rp.tab_name', 'pq_rp.order_submission_id::text'))}
                   AND NOW() < ${q(_DEADLINE)}${sameBundles}
                   AND (COALESCE(pq_st.eligible_at, ${q(_BASE_AT)}), pq_rp.row_index) < (COALESCE(pw_st.eligible_at, ${_BASE_AT}), pw_rp.row_index)))`;
}
/** 독촉 후보 SQL 에 끼우는 조건 문자열 — 스위치 꺼짐·읽기 실패 = 빈 조건(종전 그대로). */
async function reminderExcludeSql(db, riAlias = 'ri') {
  try {
    if (!(await distributionEnabled(db))) return '';
    return ` AND NOT ${photoWaitingExistsSql(riAlias, { scoped: await scopeSchemaReady(db) })} `;
  } catch (_) { return ''; }
}
/** 한 줄이 지금 「사진 준비 중」인가(독촉 최종 게이트). 조회 실패 = false(종전 동작). */
async function isWaitingForPhotos(db, { sheetId, tabName, rowIndex }) {
  try {
    if (!(await distributionEnabled(db))) return false;
    const d = db || _pool();
    const scoped = await scopeSchemaReady(d);
    if (scoped) {
      const camp = await campaignForTab(d, sheetId, tabName, { fresh: true });
      if (camp && camp.photoUse && eligibility(camp).ok) {
        const free = await _freeBundles(d, sheetId, tabName);
        if (camp.optionTotal > 1 || free.some(b => b.option_scope === 'opts')) {   // 아니면 아래 조각이 종전과 같은 답
          const p = await _planWaiting(d, camp, free);
          const row = Number(rowIndex);
          return p.waiting.some(w => w.rowIndex === row) && !p.plan.some(x => x.rowIndex === row);
        }
      }
    }
    const { rows } = await d.query(
      `SELECT ${photoWaitingExistsSql('ri', { scoped })} AS w FROM review_index ri WHERE ri.sheet_id = $1 AND ri.tab_name = $2 AND ri.row_index = $3 LIMIT 1`,
      [sheetId, tabName, rowIndex]);
    return !!(rows[0] && rows[0].w === true);
  } catch (e) { logger.warn(`[photoBundle] 대기 판정 실패 → 종전 동작: ${e.message}`); return false; }
}

/* ── 배정 ─────────────────────────────────────────────────────────────────── */
async function _releaseStale(client, sheetId, tabName) {
  const r = await client.query(
    `UPDATE photo_assignments a SET released_at = NOW(), release_reason = 'row_closed'
      WHERE a.sheet_id = $1 AND a.tab_name = $2 AND a.released_at IS NULL AND a.reviewed_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM reviewer_participations rp
              JOIN order_submissions os ON os.id = rp.order_submission_id AND os.deleted_at IS NULL
             WHERE rp.sheet_id = a.sheet_id AND rp.tab_name = a.tab_name AND rp.row_index = a.row_index
               AND rp.lifecycle_status = 'active' AND rp.review_obligation_status IN ('pending', 'fulfilled')
               AND (a.order_submission_id IS NULL OR os.id::text = a.order_submission_id))`, [sheetId, tabName]);
  return r.rowCount || 0;
}
/** 리뷰 차례가 된 줄의 첫 기록(그 순간의 첨부기한을 복사) — 이미 있으면 그대로. */
async function _recordStates(client, camp) {
  await client.query(
    `INSERT INTO photo_row_states (sheet_id, tab_name, row_index, eligible_at, wait_days, deadline_at)
     SELECT pw_rp.sheet_id, pw_rp.tab_name, pw_rp.row_index, ${_BASE_AT}, pw_rc.photo_wait_days, ${_BASE_AT} + (pw_rc.photo_wait_days * INTERVAL '1 day')
       ${_TURN_FROM}
      WHERE pw_rp.sheet_id = $1 AND pw_rp.tab_name = $2 AND pw_rc.id = $3 AND ${_TURN_WHERE} AND pw_st.row_index IS NULL
     ON CONFLICT (sheet_id, tab_name, row_index) DO NOTHING`, [camp.sheetId, camp.tabName, camp.id]);
}
/** 차례가 된 · 아직 못 받은 줄(기다린 순서). scoped = 줄의 옵션을 읽을 칸도 함께. */
const _candidateSql = (scoped) => `SELECT pw_rp.row_index, pw_rp.order_submission_id::text AS os_id, COALESCE(pw_st.eligible_at, ${_BASE_AT}) AS eligible_at, ${_DEADLINE} AS deadline_at${scoped ? `,
        pw_os.selected_opt_key, ${_ROW_OPTION_TEXT} AS option_text, ${_ROW_RECORD} AS rec_key` : ''}
       ${_TURN_FROM}
      WHERE pw_rp.sheet_id = $1 AND pw_rp.tab_name = $2 AND pw_rc.id = $3 AND ${_TURN_WHERE}
        AND NOT ${_LIVE_ASSIGN('pw_rp.row_index', 'pw_rp.sheet_id', 'pw_rp.tab_name', 'pw_rp.order_submission_id::text')}
      ORDER BY COALESCE(pw_st.eligible_at, ${_BASE_AT}), pw_rp.row_index`;
const _FREE_BUNDLES_SQL = `SELECT b.id, b.option_scope, b.option_keys FROM photo_bundles b
      WHERE b.sheet_id = $1 AND b.tab_name = $2 AND b.status = 'confirmed'
        AND EXISTS (SELECT 1 FROM photo_items i WHERE i.bundle_id = b.id AND i.deleted_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM photo_assignments a WHERE a.bundle_id = b.id AND a.released_at IS NULL)
      ORDER BY b.id`;
async function _freeBundles(db, sheetId, tabName) { return (await db.query(_FREE_BUNDLES_SQL, [sheetId, tabName])).rows; }
/** 읽기 전용 — 지금 기다리는 줄(줄의 옵션 포함)과, 남은 묶음을 나누면 누가 받는가. 265 가 있을 때만. */
async function _planWaiting(db, camp, free, { now = new Date() } = {}) {
  const options = await _campOptions(db, camp.id);
  const optionKeys = options.map(o => o.opt_key);
  const { rows } = await db.query(_candidateSql(true), [camp.sheetId, camp.tabName, camp.id]);
  const waiting = rows.filter(r => new Date(r.deadline_at).getTime() > now.getTime())
    .map(r => ({ rowIndex: Number(r.row_index), osId: r.os_id, optKey: resolveRowKey(r, optionKeys) }));
  return { options, optionKeys, waiting, plan: planHandout(waiting, free, { optionKeys }) };
}
/**
 * 남은 확정 묶음을 기다린 순서대로 주인 없는 줄에 하나씩. 호출부가 잠금을 이미 잡았어도 다시 잡는다(같은 트랜잭션 안 재진입).
 * ★ 결정 573 — 묶음을 **먼저 전부 잠그고**(SKIP LOCKED) 그 다음에 옵션·대응표를 읽는다: 옵션 이름 바꾸기가 묶음 범위를 고치는 중이면 그 묶음은
 *   건너뛰고, 우리가 먼저 잠갔으면 이름 바꾸기가 기다린다 → 옛 범위와 새 이름이 섞이지 않는다.
 * @param forceRow (호환용 — 기한이 지난 줄은 텍스트로 전환돼 있어 후보에 넣지 않는다)
 * @returns {Promise<{assigned:Array<{rowIndex:number,bundleId:number}>, released:number}>}
 */
async function distributeInTx(client, camp, { forceRow = null, now = new Date() } = {}) {
  await _lockTab(client, camp.sheetId, camp.tabName);
  const released = await _releaseStale(client, camp.sheetId, camp.tabName);
  await _recordStates(client, camp);
  const scoped = await scopeSchemaReady(client);
  let free = [];
  if (scoped) {
    ({ rows: free } = await client.query(`${_FREE_BUNDLES_SQL} FOR UPDATE OF b SKIP LOCKED`, [camp.sheetId, camp.tabName]));
    if (!free.length) return { assigned: [], released };
  }
  const optionKeys = scoped ? (await _campOptions(client, camp.id)).map(o => o.opt_key) : [];
  const { rows: cand } = await client.query(_candidateSql(scoped), [camp.sheetId, camp.tabName, camp.id]);
  const nowMs = now.getTime();
  /* ★ 기한이 지난 줄은 「텍스트 자율리뷰」로 전환된 줄 — 사진이 늦게 확정돼도 배정하지 않는다(리뷰어가 막 연 줄도 같다). forceRow 는 기한 안의 줄을 앞세우는 용도로만 남는다. */
  const wanted = cand.filter(r => new Date(r.deadline_at).getTime() > nowMs);
  if (!wanted.length) return { assigned: [], released };
  let pairs;
  if (scoped) {
    const rows = wanted.map(w => ({ rowIndex: Number(w.row_index), osId: w.os_id, optKey: resolveRowKey(w, optionKeys) }));
    pairs = planHandout(rows, free, { optionKeys }).map(p => ({ rowIndex: p.rowIndex, osId: p.row.osId, bundleId: p.bundleId }));
  } else {
    // 265 전 = 아무 묶음이나 아무 줄에(종전). 옵션 여러 개 공고는 여기 오지 않는다(eligibility).
    const { rows: bundles } = await client.query(
      `SELECT b.id FROM photo_bundles b
        WHERE b.sheet_id = $1 AND b.tab_name = $2 AND b.status = 'confirmed'
          AND EXISTS (SELECT 1 FROM photo_items i WHERE i.bundle_id = b.id AND i.deleted_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM photo_assignments a WHERE a.bundle_id = b.id AND a.released_at IS NULL)
        ORDER BY b.id LIMIT $3 FOR UPDATE OF b SKIP LOCKED`, [camp.sheetId, camp.tabName, wanted.length]);
    pairs = bundles.slice(0, wanted.length).map((b, k) => ({ rowIndex: Number(wanted[k].row_index), osId: wanted[k].os_id, bundleId: Number(b.id) }));
  }
  // forceRow 가 맨 뒤에 있어도 FIFO 는 지킨다 — 앞사람이 먼저 받고 남은 것이 forceRow 에게 간다
  const assigned = [];
  for (const p of pairs) {
    const ins = await client.query(
      `INSERT INTO photo_assignments (bundle_id, sheet_id, tab_name, row_index, order_submission_id)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`, [p.bundleId, camp.sheetId, camp.tabName, p.rowIndex, p.osId]);
    if (ins.rowCount) assigned.push({ rowIndex: p.rowIndex, bundleId: p.bundleId });
  }
  return { assigned, released };
}

/* ── 리뷰어: 한 줄의 사진 상태 ───────────────────────────────────────────── */
function _daysLeft(deadlineAt, now) {
  const ms = new Date(deadlineAt).getTime() - now.getTime();
  return ms > 0 ? Math.max(1, Math.ceil(ms / DAY_MS)) : 0;
}
/**
 * ★ 「기한 초과 → 텍스트 자율리뷰 자동 전환」 신호 — 줄 좌표 → 전환 여부(읽기 전용 · 쓰기 0 · 잠금 0).
 *  전환 = 사진 분배를 쓰는 공고의 포토 줄이 기한(photo_row_states.deadline_at)을 넘겼는데 받은 묶음이 없다(리뷰를 낸 뒤에도 같은 답).
 *  · 받은 사진이 있는 줄·기다리는 줄·사진을 안 쓰는 공고·다른 종류(구매확정 등) 줄은 전환이 아니다.
 *  · 이 신호는 `reviewType.resolveReviewType({ photoFallback })` 에만 넘긴다 — 소비처가 「포토→텍스트」를 따로 치환하지 않는다(단일 출처).
 *  · 2단계(자동 반려)가 이 줄을 검사 대상에서 빼려면 이 함수를 부른다.
 *  · 스위치 꺼짐·조회 실패·빈 입력 = 빈 집합(전환 안 함 — 종전 판정 그대로, 리뷰어를 막지 않는다).
 * @param rows [{ sheetId, tabName, rowIndex }]
 * @returns {Promise<Set<string>>} `${sheetId}|${tabName}|${rowIndex}` 키들
 */
function fallbackKey(r) { return [r.sheetId, r.tabName, Number(r.rowIndex)].join('|'); }
async function textFallbackKeys(db, rows, { now = new Date() } = {}) {
  const out = new Set();
  try {
    const list = (rows || []).filter(r => r && r.sheetId && r.tabName && Number.isInteger(Number(r.rowIndex)) && Number(r.rowIndex) > 0);
    if (!list.length) return out;
    if (!(await distributionEnabled(db, { now: now.getTime() }))) return out;
    /* ★ 제출한 뒤에도 같은 답이어야 한다(AI 검수는 제출 뒤에 돈다) — 그래서 「아직 안 냄(is_submitted=FALSE)·의무 pending」 조건을 빼고
       의무 pending|fulfilled · 낸 줄 포함으로 읽는다. 대신 「받은 사진이 있는 줄(살아 있는 배정 또는 사용 표시된 배정)」은 어느 때든 전환이 아니다. */
    const from = _TURN_FROM.replace(' AND pw_ri.is_submitted = FALSE', '');
    const { rows: hit } = await (db || _pool()).query(
      `SELECT pw_rp.sheet_id, pw_rp.tab_name, pw_rp.row_index
         ${from}
        WHERE (pw_rp.sheet_id, pw_rp.tab_name, pw_rp.row_index) IN (
                SELECT u.s, u.t, u.r FROM UNNEST($1::text[], $2::text[], $3::int[]) AS u(s, t, r))
          AND pw_rp.lifecycle_status = 'active' AND pw_rp.review_obligation_status IN ('pending', 'fulfilled') AND ${_ROW_IS_PHOTO}
          AND NOT EXISTS (SELECT 1 FROM photo_assignments pw_pa WHERE pw_pa.sheet_id = pw_rp.sheet_id AND pw_pa.tab_name = pw_rp.tab_name AND pw_pa.row_index = pw_rp.row_index
                            AND (pw_pa.released_at IS NULL OR pw_pa.reviewed_at IS NOT NULL)
                            AND (pw_pa.order_submission_id IS NULL OR pw_pa.order_submission_id = pw_rp.order_submission_id::text))
          AND ${_DEADLINE} <= $4::timestamptz`,
      [list.map(r => r.sheetId), list.map(r => r.tabName), list.map(r => Number(r.rowIndex)), now.toISOString()]);
    const okTab = new Map();   // 대상 범위 밖(일반 리뷰 아님·동시진행)이면 전환도 없다 — rowState/tabStatus 와 같은 기준
    for (const h of hit) {
      const tk = `${h.sheet_id}|${h.tab_name}`;
      if (!okTab.has(tk)) {
        const camp = await campaignForTab(db, h.sheet_id, h.tab_name, { now: now.getTime() });
        okTab.set(tk, !!(camp && camp.photoUse && eligibility(camp).ok));
      }
      if (okTab.get(tk)) out.add(fallbackKey({ sheetId: h.sheet_id, tabName: h.tab_name, rowIndex: h.row_index }));
    }
  } catch (e) {
    logger.warn(`[photoBundle] 텍스트 전환 신호 읽기 실패 → 전환 안 함(종전 판정): ${e.message}`);
    return new Set();
  }
  return out;
}
/** 한 줄이 「텍스트 자율리뷰」로 전환됐는가. 실패 = false. */
async function isTextFallback(db, row, opts) { return (await textFallbackKeys(db, [row], opts)).has(fallbackKey(row)); }
/**
 * 리뷰어 화면·제출이 읽는 상태. state: off(종전 — 카드 없음) | assigned | waiting | expired
 *  ★ 읽는 순간 배정한다(앞사람 FIFO 먼저). 어떤 오류도 off 로 접는다(리뷰어를 막지 않는다 — fail-open).
 */
async function rowState(db, { sheetId, tabName, rowIndex }, { now = new Date(), assign = true } = {}) {
  const off = { state: 'off' };
  try {
    if (!sheetId || !tabName || !Number.isInteger(Number(rowIndex))) return off;
    if (!(await distributionEnabled(db, { now: now.getTime() }))) return off;
    const camp = await campaignForTab(db, sheetId, tabName, { now: now.getTime() });
    if (!camp || !camp.photoUse || !eligibility(camp).ok) return off;
    const row = Number(rowIndex);
    return await _tx(db, async (client) => {
      if (assign) await distributeInTx(client, camp, { forceRow: row, now });
      const { rows: a } = await client.query(
        `SELECT a.id, a.bundle_id, a.reviewed_at,
                (SELECT COUNT(*) + 1 FROM photo_bundles x WHERE x.sheet_id = a.sheet_id AND x.tab_name = a.tab_name AND x.id < a.bundle_id)::int AS bundle_no
           FROM photo_assignments a WHERE a.sheet_id = $1 AND a.tab_name = $2 AND a.row_index = $3 AND a.released_at IS NULL AND ${_ASG_IS_CURRENT('a')} LIMIT 1`, [sheetId, tabName, row]);
      if (a[0]) {
        const { rows: it } = await client.query(
          `SELECT id FROM photo_items WHERE bundle_id = $1 AND deleted_at IS NULL ORDER BY id`, [a[0].bundle_id]);
        return { state: 'assigned', bundleNo: a[0].bundle_no, count: it.length, reviewed: !!a[0].reviewed_at };
      }
      const { rows: t } = await client.query(
        `SELECT ${_DEADLINE} AS deadline_at, COALESCE(pw_st.wait_days, pw_rc.photo_wait_days) AS wait_days
           ${_TURN_FROM} WHERE pw_rp.sheet_id = $1 AND pw_rp.tab_name = $2 AND pw_rp.row_index = $3 AND pw_rc.id = $4 AND ${_TURN_WHERE} LIMIT 1`,
        [sheetId, tabName, row, camp.id]);
      if (!t[0]) return off;
      const left = _daysLeft(t[0].deadline_at, now);
      const waitDays = Number(t[0].wait_days);
      if (left > 0) return { state: 'waiting', daysLeft: left, waitDays, deadlineAt: new Date(t[0].deadline_at).toISOString() };
      return { state: 'expired', waitDays, reviewType: 'text', textFallback: true };   // ★ 기한 초과 = 그 줄은 텍스트 자율리뷰
    });
  } catch (e) {
    logger.warn(`[photoBundle] 줄 상태 읽기 실패 → 종전 동작(카드 없음·제출 안 막음): ${e.message}`);
    return off;
  }
}
/** 리뷰 제출 직전 확인 — 기다리는 중이면 막을 이유를 돌려준다. 읽기 실패 = 통과. */
async function submitBlock(db, target, opts) {
  const s = await rowState(db, target, opts);
  if (s.state === 'waiting') return { blocked: true, daysLeft: s.daysLeft, error: `업체 사진이 아직 도착하지 않았어요. 사진이 오면 바로 받을 수 있어요(${s.daysLeft}일 안에 오지 않으면 텍스트 리뷰로 작성하실 수 있어요).` };
  return { blocked: false };
}
/** 리뷰어가 받은 사진 한 장의 파일 번호(배정된 묶음 안에서 번호 순) — 배정 밖 = null. 조회 실패는 던진다(fail-closed). */
async function assignedFileId(db, { sheetId, tabName, rowIndex }, no) {
  const { rows } = await (db || _pool()).query(
    `SELECT i.file_id FROM photo_assignments a JOIN photo_items i ON i.bundle_id = a.bundle_id AND i.deleted_at IS NULL
      WHERE a.sheet_id = $1 AND a.tab_name = $2 AND a.row_index = $3 AND a.released_at IS NULL AND ${_ASG_IS_CURRENT('a')}
      ORDER BY i.id OFFSET $4 LIMIT 1`, [sheetId, tabName, rowIndex, Math.max(0, Number(no) - 1)]);
  return rows[0] ? rows[0].file_id : null;
}
/** 리뷰 제출 완료 트랜잭션 안에서 「리뷰 냄」 표시 — 이 표시가 있으면 묶음은 돌아가지 않는다. 실패해도 리뷰 완료는 유지(격리). */
async function markPhotoReviewedInTx(client, { sheetId, tabName, rowIndex } = {}) {
  const n = parseInt(rowIndex, 10);
  if (!sheetId || !tabName || !Number.isInteger(n)) return 0;
  const q = client || _pool();
  const sp = !!(client && typeof client.release === 'function');
  try {
    if (sp) await q.query('SAVEPOINT photo_reviewed');
    const r = await q.query(`UPDATE photo_assignments a SET reviewed_at = NOW() WHERE a.sheet_id = $1 AND a.tab_name = $2 AND a.row_index = $3 AND a.released_at IS NULL AND a.reviewed_at IS NULL AND ${_ASG_IS_CURRENT('a')}`, [sheetId, tabName, n]);
    if (sp) await q.query('RELEASE SAVEPOINT photo_reviewed');
    return r.rowCount || 0;
  } catch (e) {
    if (sp) { try { await q.query('ROLLBACK TO SAVEPOINT photo_reviewed'); await q.query('RELEASE SAVEPOINT photo_reviewed'); } catch (_) { /* 바깥이 정리 */ } }
    if (!/relation .*photo_assignments.* does not exist/i.test(String(e.message))) logger.warn(`[photoBundle] 리뷰 낸 묶음 표시 실패(리뷰 완료는 그대로) tab=${tabName} row=${n}: ${e.message}`);
    return 0;
  }
}

/* ── 직원: 올리기 · 설정 ─────────────────────────────────────────────────── */
async function registerUpload(db, camp, { fileId, mimeType, by, sha256 = null, source = 'upload:staff' }) {
  if (!fileId || !PHOTO_MIME.test(String(mimeType || ''))) throw Object.assign(new Error('사진(이미지 파일)만 올릴 수 있습니다.'), { code: 'bad_mime', status: 400 });
  return _tx(db, async (client) => {
    await _lockTab(client, camp.sheetId, camp.tabName);
    const { rows: c } = await client.query(`SELECT COUNT(*)::int AS n FROM photo_items WHERE sheet_id = $1 AND tab_name = $2 AND deleted_at IS NULL`, [camp.sheetId, camp.tabName]);
    /* ★ 결정 525 — 같은 사진(지문)이 이 작업에 이미 있으면 새 줄을 만들지 않고 기존 항목을 돌려준다(멱등 · 인트라넷 자동 재시도). 한도 검사보다 먼저 — 300장에서도 다시 보내면 같은 답. */
    if (sha256) {
      const { rows: dup } = await client.query(`SELECT id FROM photo_items WHERE sheet_id = $1 AND tab_name = $2 AND content_sha256 = $3 AND deleted_at IS NULL LIMIT 1`, [camp.sheetId, camp.tabName, sha256]);
      if (dup[0]) return { itemId: Number(dup[0].id), count: c[0].n, duplicate: true };
    }
    if (c[0].n >= MAX_PHOTOS_PER_WORK) throw Object.assign(new Error(`한 작업에 사진은 ${MAX_PHOTOS_PER_WORK}장까지 올릴 수 있어요.`), { code: 'photo_limit', status: 409 });
    // ★ 주소(번호)를 돌려주기 전에 비공개 목록에 먼저 적는다(결정 352·420 — 같은 트랜잭션 안에서 사진 줄과 함께)
    await client.query(`INSERT INTO photo_review_files (file_id, source, mime_type, created_by) VALUES ($1, $4, $2, $3) ON CONFLICT (file_id) DO NOTHING`, [fileId, mimeType, String(by || '').slice(0, 80), source]);
    const { rows } = await client.query(`INSERT INTO photo_items (file_id, sheet_id, tab_name, created_by, content_sha256) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [fileId, camp.sheetId, camp.tabName, String(by || '').slice(0, 80), sha256 || null]);
    /* ★ 결정 525 — 올리기만으로는 「업체제공 이미지 사용」을 켜지 않는다(리뷰어 제출 잠금 = 첫 묶음 확정부터 · confirmBundles). */
    return { itemId: Number(rows[0].id), count: c[0].n + 1, duplicate: false };
  });
}
/**
 * ★ 올리기 규칙 한 곳(결정 525 — 직원 입구·인트라넷 입구 공용 · 라우트에 있던 것을 그대로 옮김): 스위치 → 형식 → (크기) → 지문 중복 → 300장 → 드라이브(공개 권한 0) → 비공개 목록.
 * @returns {{itemId:number,count:number,duplicate:boolean}}
 */
async function uploadPhoto(db, camp, { imageBase64, mimeType, fileName, by, source = 'upload:staff', maxBytes = null }) {
  if (!(await distributionEnabled(db))) throw _fail('photo_off', '지금은 사진 나눠 주기를 쓰지 않고 있어요.', 409);
  const raw = typeof imageBase64 === 'string' ? imageBase64.trim() : '';
  const dataMime = (/^data:([^;,]+)[;,]/.exec(raw) || [])[1] || '';
  const mime = String(mimeType || dataMime || '').trim().toLowerCase();
  if (!raw || !PHOTO_MIME.test(mime) || (dataMime && !PHOTO_MIME.test(dataMime))) throw _fail('bad_mime', '사진(JPG·PNG·WEBP·HEIC)만 올릴 수 있어요.', 400);
  const bytes = Buffer.from(raw.replace(/^data:[^;]+;base64,/, ''), 'base64');
  if (!bytes.length) throw _fail('bad_image', '사진 내용이 비어 있어요.', 400);
  if (maxBytes && bytes.length > maxBytes) throw _fail('photo_too_large', `사진 한 장은 ${Math.round(maxBytes / 1048576)}MB 이하여야 해요.`, 413);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const q = db || _pool();
  const { rows: dup } = await q.query(`SELECT id FROM photo_items WHERE sheet_id = $1 AND tab_name = $2 AND content_sha256 = $3 AND deleted_at IS NULL LIMIT 1`, [camp.sheetId, camp.tabName, sha256]);
  if (dup[0]) return { itemId: Number(dup[0].id), count: await photoCount(db, camp), duplicate: true };   // 드라이브에 다시 올리지 않는다
  if ((await photoCount(db, camp)) >= MAX_PHOTOS_PER_WORK) throw _fail('photo_limit', `한 작업에 사진은 ${MAX_PHOTOS_PER_WORK}장까지 올릴 수 있어요.`, 409);
  const drive = require('./drive.service');
  let folderId = process.env.PHOTO_REVIEW_FOLDER_ID;
  if (!folderId) {
    const root = process.env.AI_REVIEW_FOLDER_ID || process.env.DRIVE_ROOT_FOLDER_ID;
    if (!root) throw _fail('drive_folder_missing', 'Drive 폴더가 설정되지 않았습니다. (PHOTO_REVIEW_FOLDER_ID 또는 AI_REVIEW_FOLDER_ID)', 503);
    folderId = (await drive.ensureFolderPath(root, ['[포토사진분배]'])).id;
  }
  const ext = (mime.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
  let name = String(fileName || ('photo_' + Date.now())).replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120);
  if (!/\.[a-z0-9]+$/i.test(name)) name += '.' + ext;
  const up = await drive.uploadFileBase64(raw, name, mime, folderId, { shareAnyone: false });   // ★ 공개 권한 0
  /* ★ 결정 543 — 위 「중복 없음」 검사는 잠금 밖이라 같은 사진이 동시에 오면 모두 통과해 N번 올라간다. 등록(잠금 안)에서 기존 줄을 돌려주거나 거절되면 방금 올린 파일은
     어디에도 적히지 않은 고아가 되므로 휴지통으로 보낸다. 결과(성공·원래 오류)는 정리 성패와 무관하게 그대로. */
  let out;
  try { out = await registerUpload(db, camp, { fileId: up.id, mimeType: mime, by, sha256, source }); }
  catch (e) { await _discardUnregisteredFile(db, up.id); throw e; }
  if (out && out.duplicate) await _discardUnregisteredFile(db, up.id);
  return out;
}
/** 방금 올렸지만 사진 줄에 안 적힌 드라이브 파일을 휴지통으로(최선 노력 · 절대 던지지 않는다). 줄에 적혀 있는지 확인되지 않으면 지우지 않는다 — 고아가 남는 쪽이 등록된 사진을 잃는 쪽보다 안전하다. */
async function _discardUnregisteredFile(db, fileId) {
  try {
    if (!fileId) return false;
    const { rows } = await (db || _pool()).query(`SELECT 1 FROM photo_items WHERE file_id = $1 LIMIT 1`, [fileId]);
    if (rows.length) return false;
    const r = await require('./drive.service').trashFiles([{ id: fileId, name: 'photo-unregistered' }]);
    if (r && r.failed) { logger.warn(`[photoBundle] 등록 안 된 올린 파일 휴지통 이동 실패(사용자 응답은 그대로) file=${fileId}: ${r.errors && r.errors[0] && r.errors[0].error}`); return false; }
    return true;
  } catch (e) {
    logger.warn(`[photoBundle] 등록 안 된 올린 파일 정리 못 함(사용자 응답은 그대로) file=${fileId}: ${e.message}`);
    return false;
  }
}
async function photoCount(db, camp) {
  const { rows } = await (db || _pool()).query(`SELECT COUNT(*)::int AS n FROM photo_items WHERE sheet_id = $1 AND tab_name = $2 AND deleted_at IS NULL`, [camp.sheetId, camp.tabName]);
  return rows[0].n;
}
function normalizeWaitDays(v) {
  if (v === undefined || v === null || v === '') return { value: null };
  const n = Number(v);
  if (!WAIT_CHOICES.includes(n)) return { error: '업체제공 이미지 첨부기한은 3일·5일·7일 중에서 골라 주세요.' };
  return { value: n };
}
/** 공고 설정 저장(사용 켜기·첨부기한). 기한이 바뀌면 지금 기다리는 줄의 옛 값을 먼저 굳힌다(이미 기다리는 사람은 처음 값 유지). */
async function saveSettings(db, camp, { photoUse, waitDays }) {
  const wd = normalizeWaitDays(waitDays);
  if (wd.error) throw Object.assign(new Error(wd.error), { code: 'bad_wait_days', status: 400 });
  return _tx(db, async (client) => {
    await _lockTab(client, camp.sheetId, camp.tabName);
    if (wd.value !== null && wd.value !== camp.waitDays) await _recordStates(client, camp);   // 옛 값으로 먼저 굳힌 뒤 바꾼다
    const use = photoUse === undefined || photoUse === null ? null : photoUse === true;
    await client.query(
      `UPDATE recruit_campaigns SET photo_use = COALESCE($2::boolean, photo_use), photo_wait_days = COALESCE($3::integer, photo_wait_days),
              photo_enabled_at = CASE WHEN $2::boolean IS TRUE AND NOT photo_use THEN NOW() ELSE photo_enabled_at END WHERE id = $1`, [camp.id, use, wd.value]);
    _campCache.delete(`${camp.sheetId}|${camp.tabName}`);
    return { photoUse: use === null ? camp.photoUse : use, waitDays: wd.value === null ? camp.waitDays : wd.value };
  });
}

/* ── 직원: 묶음 보기 · 옮기기 · 합치기 · 확정 ─────────────────────────────── */
async function overview(db, camp) {
  const q = (s, p) => (db || _pool()).query(s, p);
  /* ★ 번호를 묶음 내용보다 **먼저** 읽는다(리뷰 지적 · 결정 525) — 읽는 사이 다른 쪽이 고쳐도 「새 번호 + 옛 내용」 조합은 나오지 않는다:
     번호를 먼저 읽으면 내용은 그 번호보다 같거나 새롭다 → 화면이 나중에 옛 번호로 고치면 서버가 409 로 거절한다(불필요한 409 는 있어도 낡은 내용 위의 덮어쓰기는 없다). */
  const version = await _readVersion({ query: q }, camp.sheetId, camp.tabName).catch(() => null);   // 표가 없으면 null(화면은 번호 없이 보낸다 = 종전)
  const multi = camp.optionTotal > 1 && await scopeSchemaReady(db);   // 결정 573 — 옵션 값은 여러 개 공고에만 싣는다(아니면 응답 종전 그대로)
  const [{ rows: bundles }, { rows: items }, { rows: assigns }, { rows: batch }] = await Promise.all([
    q(`SELECT id, status, source, ai_conf${multi ? ', option_scope, option_keys' : ''} FROM photo_bundles WHERE sheet_id = $1 AND tab_name = $2 ORDER BY id`, [camp.sheetId, camp.tabName]),
    q(`SELECT id, bundle_id, low_conf FROM photo_items WHERE sheet_id = $1 AND tab_name = $2 AND deleted_at IS NULL ORDER BY id`, [camp.sheetId, camp.tabName]),
    q(`SELECT bundle_id, row_index, reviewed_at FROM photo_assignments WHERE sheet_id = $1 AND tab_name = $2 AND released_at IS NULL`, [camp.sheetId, camp.tabName]),
    q(`SELECT id, status, photo_count, group_count, error_code, started_at, finished_at FROM photo_batches WHERE sheet_id = $1 AND tab_name = $2 ORDER BY id DESC LIMIT 1`, [camp.sheetId, camp.tabName]),
  ]);
  const byBundle = new Map(); const unclassified = [];
  for (const it of items) {
    if (it.bundle_id == null) { unclassified.push({ id: Number(it.id), lowConf: it.low_conf }); continue; }
    (byBundle.get(String(it.bundle_id)) || byBundle.set(String(it.bundle_id), []).get(String(it.bundle_id))).push({ id: Number(it.id), lowConf: it.low_conf });
  }
  const asg = new Map(assigns.map(a => [String(a.bundle_id), a]));
  const list = []; let no = 0;
  /* ★ 결정 573 — 모자람은 실제 배분과 같은 계획 **한 번**(남은 확정 묶음 · 모름 줄 포함 전체 FIFO)에서 못 받는 줄이다. 옵션마다 따로 세면 「전체」 묶음 하나가 여러 옵션에 남은 것처럼 보인다. */
  const extra = multi ? await _planWaiting({ query: q }, camp, await _freeBundles({ query: q }, camp.sheetId, camp.tabName)) : null;
  for (const b of bundles) {
    const ph = byBundle.get(String(b.id)) || [];
    no++;
    if (!ph.length) continue;   // 빈 묶음은 보여 주지 않는다(번호는 유지)
    const a = asg.get(String(b.id));
    list.push({ id: Number(b.id), no, status: b.status, source: b.source, photos: ph,
      assignment: a ? { rowIndex: Number(a.row_index), reviewed: !!a.reviewed_at } : null,
      ...(multi ? { scope: _scopeView(b, extra.optionKeys) } : {}) });
  }
  const confirmedFree = list.filter(b => b.status === 'confirmed' && !b.assignment).length;
  let grouping = batch[0] ? { id: Number(batch[0].id), status: batch[0].status, error: batch[0].error_code || null } : null;
  if (grouping && grouping.status === 'running' && Date.now() - new Date(batch[0].started_at).getTime() > GROUP_STALE_MS) grouping = { ...grouping, status: 'failed', error: 'stale' };
  const out = {
    settings: { photoUse: camp.photoUse, waitDays: camp.waitDays }, limit: MAX_PHOTOS_PER_WORK, version,
    bundles: list, unclassified, grouping,
    counts: { bundles: list.length, free: confirmedFree, assigned: list.filter(b => b.assignment && !b.assignment.reviewed).length,
      used: list.filter(b => b.assignment && b.assignment.reviewed).length, draft: list.filter(b => b.status !== 'confirmed').length,
      photos: items.length, unclassified: unclassified.length,
      /* 결정 525 — 「확정 전 N장」 = 확정된 묶음에 못 든 사진(확정 전 묶음 + 묶음 못 정한 사진). 작업보드·공고 카드·인트라넷이 같은 값을 쓴다. */
      unconfirmedPhotos: items.length - list.filter(b => b.status === 'confirmed').reduce((n, b) => n + b.photos.length, 0) },
  };
  if (!multi) return out;
  const rowOf = new Map(bundles.map(b => [Number(b.id), b]));
  const open = list.filter(b => !b.assignment).map(b => rowOf.get(b.id));
  out.options = extra.options.map(o => ({ key: o.opt_key, label: o.opt_key, product: o.product_name || '', kind: o.unit_kind || 'option', ...(o.status === 'closed' ? { closed: true } : {}) }));
  out.counts.scopeNeeded = open.filter(b => !scopeUsable(b, extra.optionKeys)).length;
  const served = new Set(extra.plan.map(p => p.rowIndex));
  const shortOf = key => extra.waiting.filter(w => w.optKey === key && !served.has(w.rowIndex)).length;
  out.byOption = extra.optionKeys.map(key => ({ key, waiting: extra.waiting.filter(w => w.optKey === key).length,
    free: open.filter(b => b.status === 'confirmed' && bundleFits(b, key, false)).length, short: shortOf(key) }));
  out.unknownOption = extra.waiting.filter(w => w.optKey == null).length;
  out.unknownShort = extra.waiting.filter(w => w.optKey == null && !served.has(w.rowIndex)).length;
  return out;
}
/** 화면에 보내는 범위: null(안 고름) | { all:true } | { keys, missing } — missing = 공고에서 아예 사라진 열쇠 수. */
function _scopeView(b, optionKeys) {
  if (b.option_scope === 'all') return { all: true };
  if (b.option_scope !== 'opts') return null;
  const keys = b.option_keys || [];
  return { keys, missing: keys.filter(k => !optionKeys.includes(k)).length };
}
function _fail(code, message, status = 409) { return Object.assign(new Error(message), { code, status }); }
const LOCK_MSG = '이미 리뷰어에게 보인 묶음이라 사진을 빼거나 옮길 수 없어요.';

async function _assignedBundleIds(client, camp, ids) {
  if (!ids.length) return new Set();
  const { rows } = await client.query(`SELECT bundle_id FROM photo_assignments WHERE sheet_id = $1 AND tab_name = $2 AND released_at IS NULL AND bundle_id = ANY($3::bigint[])`, [camp.sheetId, camp.tabName, ids]);
  return new Set(rows.map(r => String(r.bundle_id)));
}
async function _dropEmptyBundles(client, camp) {
  await client.query(`DELETE FROM photo_bundles b WHERE b.sheet_id = $1 AND b.tab_name = $2
      AND NOT EXISTS (SELECT 1 FROM photo_items i WHERE i.bundle_id = b.id AND i.deleted_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM photo_assignments a WHERE a.bundle_id = b.id AND a.released_at IS NULL)`, [camp.sheetId, camp.tabName]);
}
/** 사진 옮기기 — toBundleId 가 null/'new' = 새 묶음으로 빼기 · 'none' = 묶음 밖(미분류)으로. 이미 배정된 묶음은 보내는 쪽도 받는 쪽도 안 된다. */
async function movePhotos(db, camp, { itemIds, toBundleId, version }, by) {
  const ids = [...new Set((itemIds || []).map(Number).filter(Number.isInteger))];
  if (!ids.length) throw _fail('no_items', '옮길 사진을 골라 주세요.', 400);
  return _tx(db, async (client) => {
    await _lockTab(client, camp.sheetId, camp.tabName);
    await _lockCampaign(client, camp.id);   // 결정 573 — 새 묶음이 범위를 물려받는 동안 옵션 이름이 바뀌면 새 묶음만 옛 이름으로 남는다
    await _checkVersion(client, camp, version);
    const { rows: its } = await client.query(`SELECT id, bundle_id FROM photo_items WHERE id = ANY($1::bigint[]) AND sheet_id = $2 AND tab_name = $3 AND deleted_at IS NULL FOR UPDATE`, [ids, camp.sheetId, camp.tabName]);
    if (its.length !== ids.length) throw _fail('item_gone', '사진이 바뀌었어요. 화면을 새로고침해 주세요.');
    const from = [...new Set(its.map(i => i.bundle_id).filter(v => v != null).map(Number))];
    let target = null;
    if (toBundleId !== null && toBundleId !== undefined && toBundleId !== 'new' && toBundleId !== 'none') target = Number(toBundleId);
    // 받는 묶음 + 보내는 묶음(비면 지워진다)을 번호 순으로 한 번에 — 옵션 이름 바꾸기와 같은 순서(결정 573)
    const touched = target == null ? from : [...new Set([...from, target])];
    if (touched.length) {
      const { rows: held } = await client.query('SELECT id FROM photo_bundles WHERE id = ANY($1::bigint[]) AND sheet_id = $2 AND tab_name = $3 ORDER BY id FOR UPDATE', [touched, camp.sheetId, camp.tabName]);
      if (target != null && !held.some(b => Number(b.id) === target)) throw _fail('bundle_gone', '묶음이 바뀌었어요. 화면을 새로고침해 주세요.');
    }
    // ★ 서버가 다시 읽어 거절한다(화면 표시는 편의일 뿐) — 이미 배정된 묶음은 사진이 들어오지도 나가지도 못한다
    const locked = await _assignedBundleIds(client, camp, target == null ? from : [...from, target]);
    if (locked.size) throw _fail('bundle_locked', LOCK_MSG);
    const scoped = await scopeSchemaReady(client);
    if (toBundleId === 'none') {
      await client.query(`UPDATE photo_items SET bundle_id = NULL, low_conf = FALSE WHERE id = ANY($1::bigint[])`, [ids]);
    } else {
      if (target == null) {
        /* ★ 결정 573 — 새 묶음은 원래 묶음의 범위를 물려받는다. 범위가 다른 묶음들에서(또는 묶음 밖 사진이 섞여) 모으면 범위 없음. */
        let heir = null;
        if (scoped && from.length && its.every(i => i.bundle_id != null)) {
          const { rows: src } = await client.query('SELECT option_scope, option_keys FROM photo_bundles WHERE id = ANY($1::bigint[])', [from]);
          if (src.length && src.every(b => _scopeSig(b) === _scopeSig(src[0])) && src[0].option_scope) heir = src[0];
        }
        const nb = await client.query(`INSERT INTO photo_bundles (sheet_id, tab_name, status, source) VALUES ($1, $2, 'proposed', 'manual') RETURNING id`, [camp.sheetId, camp.tabName]);
        target = Number(nb.rows[0].id);
        if (heir) await client.query('UPDATE photo_bundles SET option_scope = $2, option_keys = $3::text[] WHERE id = $1', [target, heir.option_scope, heir.option_keys]);
      }
      await client.query(`UPDATE photo_items SET bundle_id = $1, low_conf = FALSE WHERE id = ANY($2::bigint[])`, [target, ids]);
    }
    await _dropEmptyBundles(client, camp);
    return { moved: ids.length, bundleId: target, version: await _bumpVersion(client, camp, by) };
  });
}
/** 묶음 합치기 — 가장 앞 번호 묶음으로. 확정은 전부 확정이었을 때만 유지(섞이면 확정 전). */
async function mergeBundles(db, camp, bundleIds, { version, by } = {}) {
  const ids = [...new Set((bundleIds || []).map(Number).filter(Number.isInteger))].sort((a, b) => a - b);
  if (ids.length < 2) throw _fail('need_two', '합칠 묶음을 두 개 이상 골라 주세요.', 400);
  return _tx(db, async (client) => {
    await _lockTab(client, camp.sheetId, camp.tabName);
    await _checkVersion(client, camp, version);
    const scoped = await scopeSchemaReady(client);
    // 사진 줄 → 묶음 순(파일 머리말) — 탭 잠금을 안 잡는 탭 이름 바꾸기·작업 삭제가 이 순서다
    await client.query('SELECT id FROM photo_items WHERE bundle_id = ANY($1::bigint[]) AND sheet_id = $2 AND tab_name = $3 AND deleted_at IS NULL ORDER BY id FOR UPDATE', [ids, camp.sheetId, camp.tabName]);
    const { rows: bs } = await client.query(`SELECT id, status${scoped ? ', option_scope, option_keys' : ''} FROM photo_bundles WHERE id = ANY($1::bigint[]) AND sheet_id = $2 AND tab_name = $3 ORDER BY id FOR UPDATE`, [ids, camp.sheetId, camp.tabName]);
    if (bs.length !== ids.length) throw _fail('bundle_gone', '묶음이 바뀌었어요. 화면을 새로고침해 주세요.');
    if ((await _assignedBundleIds(client, camp, ids)).size) throw _fail('bundle_locked', LOCK_MSG);
    const keep = Number(bs[0].id);
    await client.query(`UPDATE photo_items SET bundle_id = $1 WHERE bundle_id = ANY($2::bigint[]) AND deleted_at IS NULL`, [keep, ids]);
    const allConfirmed = bs.every(b => b.status === 'confirmed');
    const sameScope = !scoped || bs.every(b => _scopeSig(b) === _scopeSig(bs[0]));   // 결정 573 — 범위가 다르면 다시 골라야 한다
    await client.query(`UPDATE photo_bundles SET status = $2, updated_at = NOW() WHERE id = $1`, [keep, allConfirmed && sameScope ? 'confirmed' : 'proposed']);
    if (!sameScope) await client.query('UPDATE photo_bundles SET option_scope = NULL, option_keys = NULL WHERE id = $1', [keep]);
    await _dropEmptyBundles(client, camp);
    return { bundleId: keep, version: await _bumpVersion(client, camp, by) };
  });
}
/** 확정 — 확정 직후 기다리던 줄에게 같은 트랜잭션 안에서 순서대로 나눈다(확정과 배정 사이에 새치기 불가). */
async function confirmBundles(db, camp, { bundleIds, all, version }, by) {
  const want = all === true ? null : [...new Set((bundleIds || []).map(Number).filter(Number.isInteger))];
  if (want !== null && !want.length) throw _fail('no_bundles', '확정할 묶음을 골라 주세요.', 400);
  return _tx(db, async (client) => {
    await _lockTab(client, camp.sheetId, camp.tabName);
    /* ★ 결정 573 — 첫 묶음 잠금보다 **먼저** 공고 행(잠금 순서 = 파일 머리말). 번호 확인보다 앞이어야 그 사이 옵션 이름 바꾸기가 올린 번호를 본다. */
    await _lockCampaign(client, camp.id);
    await _checkVersion(client, camp, version);
    const proposed = `b.sheet_id = $1 AND b.tab_name = $2 AND b.status = 'proposed' AND ($3::bigint[] IS NULL OR b.id = ANY($3::bigint[]))
          AND EXISTS (SELECT 1 FROM photo_items i WHERE i.bundle_id = b.id AND i.deleted_at IS NULL)`;
    /* ★ 결정 573 — 옵션이 여러 개면 범위를 안 고른(또는 옵션이 다 사라진) 묶음은 확정하지 않는다. 하나라도 있으면 아무것도 확정하지 않는다. */
    if (camp.optionTotal > 1 && await scopeSchemaReady(client)) {
      const keys = (await _campOptions(client, camp.id)).map(o => o.opt_key);
      const { rows: bs } = await client.query(`SELECT b.id, b.option_scope, b.option_keys FROM photo_bundles b WHERE ${proposed} ORDER BY b.id FOR UPDATE`, [camp.sheetId, camp.tabName, want]);
      const bad = bs.filter(b => !scopeUsable(b, keys)).length;
      if (bad) throw _fail('scope_required', all === true ? `${SCOPE_MSG} (아직 안 고른 묶음 ${bad}개)` : SCOPE_MSG);
    }
    /* ★ 결정 525(3Q3) — 「업체제공 이미지 사용」(= 리뷰어 제출 잠금 「사진 준비 중」 · 기한 시작)은 **첫 묶음이 확정될 때** 켠다. 배정 전에 켜야 이번 확정이 기다리던 줄에게 바로 나간다.
       꺼진 상태에서만(WHERE photo_use = FALSE) — 이미 켜져 있으면 켜진 시각을 건드리지 않는다. 켜는 식은 직원 설정(saveSettings)과 같다(NOW()). */
    const u = await client.query(`UPDATE recruit_campaigns SET photo_use = TRUE, photo_enabled_at = NOW() WHERE id = $4 AND photo_use = FALSE
          AND EXISTS (SELECT 1 FROM photo_bundles b WHERE ${proposed})`, [camp.sheetId, camp.tabName, want, camp.id]);
    const turnedOn = (u.rowCount || 0) > 0;
    if (turnedOn) _campCache.delete(`${camp.sheetId}|${camp.tabName}`);
    const r = await client.query(
      `UPDATE photo_bundles b SET status = 'confirmed', confirmed_by = $4, confirmed_at = NOW(), updated_at = NOW() WHERE ${proposed}`,
      [camp.sheetId, camp.tabName, want, String(by || '').slice(0, 80)]);
    const dist = r.rowCount ? await distributeInTx(client, camp, {}) : { assigned: [], released: 0 };
    const nv = r.rowCount ? await _bumpVersion(client, camp, by) : await _readVersion(client, camp.sheetId, camp.tabName).catch(() => null);
    return { confirmed: r.rowCount || 0, assigned: dist.assigned.length, photoUseTurnedOn: turnedOn, version: nv };
  });
}
/**
 * 묶음의 옵션 범위 고르기(결정 573) — 확정 전·확정(미배정) 묶음만. 전부 아니면 전무. 확정 묶음이 있으면 같은 트랜잭션에서 바로 나눈다.
 * @param scope { all:true } | { keys:[opt_key, …] }
 */
async function setScope(db, camp, { bundleIds, scope, version } = {}, by) {
  const ids = [...new Set((Array.isArray(bundleIds) ? bundleIds : []).map(Number).filter(Number.isInteger))];
  if (!(camp.optionTotal > 1) || !(await scopeSchemaReady(db))) throw _fail('bad_scope', '옵션이 여러 개인 공고에서만 옵션을 고를 수 있어요.', 400);
  if (!ids.length) throw _fail('no_bundles', '옵션을 정할 묶음을 골라 주세요.', 400);
  const all = !!scope && scope.all === true;
  const picked = new Set(!all && scope && Array.isArray(scope.keys) ? scope.keys.map(String) : []);
  if (!all && !picked.size) throw _fail('bad_scope', '사진을 받을 옵션을 골라 주세요.', 400);
  /* ★ 번호 필수 — 두 이름을 맞바꾸면 옛 이름이 「있는 이름」인 채 다른 옵션을 뜻한다. 이름 검사로는 못 거른다. */
  if (version === undefined || version === null || version === '') throw _fail('version_required', '화면을 새로고침한 뒤 다시 골라 주세요.', 400);
  return _tx(db, async (client) => {
    await _lockTab(client, camp.sheetId, camp.tabName);
    await _lockCampaign(client, camp.id);   // 열쇠는 이 뒤에 읽는다
    await _checkVersion(client, camp, version);
    const keys = (await _campOptions(client, camp.id)).map(o => o.opt_key);
    if ([...picked].some(k => !keys.includes(k))) throw _fail('bad_scope', '없는 옵션이 있어요. 화면을 새로고침해 주세요.', 400);
    const { rows: bs } = await client.query('SELECT id, status FROM photo_bundles WHERE id = ANY($1::bigint[]) AND sheet_id = $2 AND tab_name = $3 ORDER BY id FOR UPDATE', [ids, camp.sheetId, camp.tabName]);
    if (bs.length !== ids.length) throw _fail('bundle_gone', '묶음이 바뀌었어요. 화면을 새로고침해 주세요.');
    if ((await _assignedBundleIds(client, camp, ids)).size) throw _fail('bundle_locked', '이미 리뷰어에게 보인 묶음이라 옵션을 바꿀 수 없어요.');
    await client.query('UPDATE photo_bundles SET option_scope = $2, option_keys = $3::text[], updated_at = NOW() WHERE id = ANY($1::bigint[])',
      [ids, all ? 'all' : 'opts', all ? null : keys.filter(k => picked.has(k))]);
    const dist = bs.some(b => b.status === 'confirmed') ? await distributeInTx(client, camp, {}) : { assigned: [] };
    return { updated: ids.length, assigned: dist.assigned.length, version: await _bumpVersion(client, camp, by) };
  });
}
/**
 * 옵션 이름 바꾸기·합치기를 따라간다(결정 573) — 호출자의 트랜잭션 안에서 oldKeys(고치기 전 열쇠 전부)와 함께 부른다.
 *  ① 이미 낸 주문마다 「지금 이름」을 대응표에 적는다(이름으로 되짚으면 틀려지는 주문만 새로 · 있는 줄은 이어서). 주문·채운 줄의 산 당시 이름은 그대로(결정 197).
 *  ② 이 작업 묶음의 범위 열쇠를 바꾼다.
 * ★ 265 가 없으면 아무것도 안 함. 그 밖의 읽기·쓰기 실패는 **던진다**(이름 바꾸기 전체가 되돌아간다 — 조용한 빈틈 0).
 * @param plan [{ from, to }]
 */
async function carryOptionRenameInTx(client, campaignId, oldKeys, plan) {
  const map = new Map((plan || []).filter(p => p && p.from && p.to && p.from !== p.to).map(p => [p.from, p.to]));
  if (!map.size) return;
  const { rows: ready } = await client.query(_SCHEMA_SQL);
  if (!(ready[0] && ready[0].ok === true)) return;
  const tos = new Set(map.values());
  const newKeys = [...new Set([...oldKeys.filter(k => !map.has(k)), ...tos])];
  const { rows: c } = await client.query('SELECT linked_sheet_id, linked_tab_name FROM recruit_campaigns WHERE id = $1', [campaignId]);
  const sheet = (c[0] && c[0].linked_sheet_id) || '', tab = (c[0] && c[0].linked_tab_name) || '';
  const { rows: orders } = await client.query(
    `SELECT os.id::text AS os_id, os.sheet_id, os.tab_name, os.selected_opt_key, oo.opt_key AS rec_key,
            (SELECT cp.option_text FROM campaign_participants cp
              WHERE cp.sheet_id = os.sheet_id AND cp.tab_name = os.tab_name AND cp.deleted_at IS NULL AND cp.active = TRUE
                AND (cp.order_submission_id = os.id OR EXISTS (SELECT 1 FROM reviewer_participations rp
                      WHERE rp.order_submission_id = os.id AND rp.sheet_id = cp.sheet_id AND rp.tab_name = cp.tab_name AND rp.row_index = cp.seq))
              ORDER BY (cp.order_submission_id = os.id) DESC NULLS LAST LIMIT 1) AS option_text
       FROM order_submissions os
       LEFT JOIN photo_order_options oo ON oo.campaign_id = $1 AND oo.order_submission_id = os.id::text
      WHERE (os.sheet_id = $2 AND os.tab_name = $3) OR os.campaign_application_id IN (SELECT id FROM campaign_applications WHERE campaign_id = $1)`,
    [campaignId, sheet, tab]);
  for (const o of orders) {
    const before = resolveRowKey(o, oldKeys);
    const target = before == null ? '' : (map.get(before) || before);
    if (o.rec_key === null || o.rec_key === undefined) {
      const byName = matchOptionKey(o.option_text, newKeys) || matchOptionKey(o.selected_opt_key, newKeys) || '';
      if (byName === target) continue;   // 이름으로 읽어도 같은 답 — 적지 않는다
    } else if (o.rec_key === target) continue;
    await client.query(
      `INSERT INTO photo_order_options (campaign_id, order_submission_id, sheet_id, tab_name, opt_key) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (campaign_id, order_submission_id) DO UPDATE SET opt_key = EXCLUDED.opt_key, updated_at = NOW()`,
      [campaignId, o.os_id, sheet || o.sheet_id || '', tab || o.tab_name || '', target]);
  }
  if (!sheet || !tab) return;
  const { rows: bs } = await client.query(
    `SELECT id, option_keys FROM photo_bundles WHERE sheet_id = $1 AND tab_name = $2 AND option_scope = 'opts' AND option_keys && $3::text[] ORDER BY id FOR UPDATE`,
    [sheet, tab, [...new Set([...map.keys(), ...tos])]]);
  for (const b of bs) {
    const next = [...new Set(b.option_keys.map(k => (map.has(k) ? map.get(k) : (tos.has(k) && !oldKeys.includes(k) ? GONE_PREFIX + k : k))))];
    if (next.join('\n') === b.option_keys.join('\n')) continue;
    await client.query('UPDATE photo_bundles SET option_keys = $2::text[], updated_at = NOW() WHERE id = $1', [b.id, next]);
  }
  /* ★ 고친 묶음이 없어도 올린다 — 같은 이름이 이제 다른 옵션을 뜻할 수 있어, 열려 있던 사진 창의 저장은 전부 옛것이다. */
  await _bumpVersion(client, { sheetId: sheet, tabName: tab }, '옵션 이름 바꾸기');
}
/** 확정 취소(결정 525 · 인트라넷 입구) — 확정됐지만 아직 아무에게도 안 간 묶음을 확정 전으로 되돌린다. 이미 배정된 묶음은 안 된다(양쪽 잠김). */
async function unconfirmBundles(db, camp, { bundleIds, version }, by) {
  const want = [...new Set((bundleIds || []).map(Number).filter(Number.isInteger))];
  if (!want.length) throw _fail('no_bundles', '확정을 취소할 묶음을 골라 주세요.', 400);
  return _tx(db, async (client) => {
    await _lockTab(client, camp.sheetId, camp.tabName);
    await _checkVersion(client, camp, version);
    const { rows: bs } = await client.query(`SELECT id, status FROM photo_bundles WHERE id = ANY($1::bigint[]) AND sheet_id = $2 AND tab_name = $3 ORDER BY id FOR UPDATE`, [want, camp.sheetId, camp.tabName]);
    if (bs.length !== want.length) throw _fail('bundle_gone', '묶음이 바뀌었어요. 화면을 새로고침해 주세요.');
    if ((await _assignedBundleIds(client, camp, want)).size) throw _fail('bundle_locked', LOCK_MSG);
    const r = await client.query(`UPDATE photo_bundles SET status = 'proposed', confirmed_by = NULL, confirmed_at = NULL, updated_at = NOW() WHERE id = ANY($1::bigint[]) AND status = 'confirmed'`, [want]);
    const nv = r.rowCount ? await _bumpVersion(client, camp, by) : await _readVersion(client, camp.sheetId, camp.tabName).catch(() => null);
    return { unconfirmed: r.rowCount || 0, version: nv };
  });
}
async function deletePhotos(db, camp, itemIds, { version, by } = {}) {
  const ids = [...new Set((itemIds || []).map(Number).filter(Number.isInteger))];
  if (!ids.length) throw _fail('no_items', '지울 사진을 골라 주세요.', 400);
  return _tx(db, async (client) => {
    await _lockTab(client, camp.sheetId, camp.tabName);
    await _checkVersion(client, camp, version);
    const { rows: its } = await client.query(`SELECT id, bundle_id FROM photo_items WHERE id = ANY($1::bigint[]) AND sheet_id = $2 AND tab_name = $3 AND deleted_at IS NULL FOR UPDATE`, [ids, camp.sheetId, camp.tabName]);
    if (its.length !== ids.length) throw _fail('item_gone', '사진이 바뀌었어요. 화면을 새로고침해 주세요.');
    const from = [...new Set(its.map(i => i.bundle_id).filter(v => v != null).map(Number))];
    // 비면 지워질 묶음을 번호 순으로 먼저(결정 573)
    if (from.length) await client.query('SELECT id FROM photo_bundles WHERE id = ANY($1::bigint[]) AND sheet_id = $2 AND tab_name = $3 ORDER BY id FOR UPDATE', [from, camp.sheetId, camp.tabName]);
    if ((await _assignedBundleIds(client, camp, from)).size) throw _fail('bundle_locked', LOCK_MSG);
    await client.query(`UPDATE photo_items SET deleted_at = NOW(), bundle_id = NULL WHERE id = ANY($1::bigint[])`, [ids]);
    await _dropEmptyBundles(client, camp);
    return { deleted: ids.length, version: await _bumpVersion(client, camp, by) };
  });
}
/** 직원 사진 보기 — 이 공고 작업의 사진만(파일 번호 비노출 · 항목 번호로 찾음). */
async function itemFileId(db, camp, itemId) {
  const { rows } = await (db || _pool()).query(`SELECT file_id FROM photo_items WHERE id = $1 AND sheet_id = $2 AND tab_name = $3 AND deleted_at IS NULL LIMIT 1`, [Number(itemId), camp.sheetId, camp.tabName]);
  return rows[0] ? rows[0].file_id : null;
}

/* ── 작업표: 줄 상태 · 알림 칩 ───────────────────────────────────────────── */
async function tabStatus(db, sheetId, tabName, { now = new Date() } = {}) {
  const none = { enabled: false, rows: {}, counts: { waiting: 0, shortage: 0, unassigned: 0 } };
  try {
    if (!(await distributionEnabled(db, { now: now.getTime() }))) return none;
    const camp = await campaignForTab(db, sheetId, tabName, { now: now.getTime() });
    if (!camp || !eligibility(camp).ok) return none;
    /* ★ 결정 525 — 「확정 전 N장」 표시용 값. 사진 사용이 아직 꺼져 있어도(첫 묶음 확정 전) 세어 준다 — 올렸는데 아직 안 나가는 사진을 직원이 알아보는 자리.
       N 이 0 이면 키 자체를 싣지 않는다(응답 바이트 종전과 같다). 꺼진 상태의 나머지 값은 종전 그대로 none. */
    const unconfirmed = await unconfirmedCount(db, sheetId, tabName);
    if (!camp.photoUse) return unconfirmed > 0 ? { ...none, unconfirmed } : none;
    const q = (s, p) => (db || _pool()).query(s, p);
    const scoped = await scopeSchemaReady(db);
    const [{ rows: turn }, { rows: asg }, { rows: free }, { rows: nos }] = await Promise.all([
      q(`SELECT pw_rp.row_index, ${_DEADLINE} AS deadline_at, pw_st.row_index IS NOT NULL AS has_state, COALESCE(pw_st.eligible_at, ${_BASE_AT}) AS eligible_at
           ${_TURN_FROM} WHERE pw_rp.sheet_id = $1 AND pw_rp.tab_name = $2 AND pw_rc.id = $3 AND ${_TURN_WHERE}`, [sheetId, tabName, camp.id]),
      q(`SELECT a.row_index, a.bundle_id, a.reviewed_at FROM photo_assignments a WHERE a.sheet_id = $1 AND a.tab_name = $2 AND a.released_at IS NULL AND ${_ASG_IS_CURRENT('a')}`, [sheetId, tabName]),
      q(`SELECT COUNT(*)::int AS n${scoped ? `, COUNT(*) FILTER (WHERE b.option_scope = 'opts')::int AS named` : ''} FROM photo_bundles b WHERE b.sheet_id = $1 AND b.tab_name = $2 AND b.status = 'confirmed'
           AND EXISTS (SELECT 1 FROM photo_items i WHERE i.bundle_id = b.id AND i.deleted_at IS NULL)
           AND NOT EXISTS (SELECT 1 FROM photo_assignments a WHERE a.bundle_id = b.id AND a.released_at IS NULL)`, [sheetId, tabName]),
      q(`SELECT id FROM photo_bundles WHERE sheet_id = $1 AND tab_name = $2 ORDER BY id`, [sheetId, tabName]),
    ]);
    const noOf = new Map(nos.map((r, i) => [String(r.id), i + 1]));
    const rows = {}; let waiting = 0, unassigned = 0;
    const asgRows = new Set(asg.map(a => Number(a.row_index)));
    for (const a of asg) rows[a.row_index] = { state: 'assigned', bundleNo: noOf.get(String(a.bundle_id)) || null, reviewed: !!a.reviewed_at };
    for (const t of turn) {
      const r = Number(t.row_index);
      if (asgRows.has(r)) continue;
      const left = _daysLeft(t.deadline_at, now);
      if (left > 0) { waiting++; rows[r] = { state: 'waiting', daysLeft: left }; }
      else { unassigned++; rows[r] = { state: 'expired', reviewType: 'text' }; }
    }
    /* 결정 516 — 받은 사진 사용 확인 결과(자동 반려 · 확인 필요). 읽기 실패 = 표시만 생략(tabSummary 가 빈 값을 준다). */
    const pu = await require('./photoUseCheck.service').tabSummary(db, sheetId, tabName);
    for (const [ri, k] of Object.entries(pu.rows)) if (rows[ri] && rows[ri].state === 'assigned') rows[ri].check = k;
    /* ★ 결정 573 — 옵션이 얽히면 「부족」 = 맞는 묶음이 안 남는 줄 수(배분 계획 그대로). 아니면 종전 셈. */
    let shortage = Math.max(0, waiting - free[0].n);
    if (scoped && (camp.optionTotal > 1 || free[0].named > 0)) {
      const d = { query: q };
      const p = await _planWaiting(d, camp, await _freeBundles(d, sheetId, tabName), { now });
      const planned = new Set(p.plan.map(x => x.rowIndex));
      shortage = Object.entries(rows).filter(([r, v]) => v.state === 'waiting' && !planned.has(Number(r))).length;
    }
    return { enabled: true, rows, counts: { waiting, shortage, unassigned, useRejected: pu.counts.rejected, useReview: pu.counts.review }, ...(unconfirmed > 0 ? { unconfirmed } : {}) };
  } catch (e) {
    logger.warn(`[photoBundle] 작업표 사진 상태 읽기 실패 → 표시 없음: ${e.message}`);
    return { ...none, failed: true };   // 결정 525 — 인트라넷 요약이 「0」으로 꾸미지 않게 실패 표시(화면 쪽은 종전처럼 enabled:false 만 본다)
  }
}
/** 「확정 전 N장」 = 확정된 묶음에 못 든 살아 있는 사진(확정 전 묶음 + 묶음 못 정한 사진). 읽기 실패 = 0(표시만 빠진다). */
async function unconfirmedCount(db, sheetId, tabName) {
  try {
    const { rows } = await (db || _pool()).query(
      `SELECT COUNT(*)::int AS n FROM photo_items i WHERE i.sheet_id = $1 AND i.tab_name = $2 AND i.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM photo_bundles b WHERE b.id = i.bundle_id AND b.status = 'confirmed')`, [sheetId, tabName]);
    return rows[0] ? Number(rows[0].n) : 0;
  } catch (e) { logger.warn(`[photoBundle] 확정 전 사진 수 읽기 실패 → 표시 없음: ${e.message}`); return 0; }
}
/** 공고 카드 목록용 — 여러 작업의 「확정 전 N장」을 한 번에(N+1 금지). 0 인 작업은 Map 에 없다. 읽기 실패 = 빈 Map. */
async function unconfirmedByTabs(db, pairs) {
  const out = new Map();
  try {
    const list = (pairs || []).filter(p => p && p.sheetId && p.tabName);
    if (!list.length) return out;
    const { rows } = await (db || _pool()).query(
      `SELECT i.sheet_id, i.tab_name, COUNT(*)::int AS n FROM photo_items i
        WHERE i.deleted_at IS NULL AND (i.sheet_id, i.tab_name) IN (SELECT u.s, u.t FROM UNNEST($1::text[], $2::text[]) AS u(s, t))
          AND NOT EXISTS (SELECT 1 FROM photo_bundles b WHERE b.id = i.bundle_id AND b.status = 'confirmed')
        GROUP BY i.sheet_id, i.tab_name`, [list.map(p => p.sheetId), list.map(p => p.tabName)]);
    for (const r of rows) if (Number(r.n) > 0) out.set(`${r.sheet_id}|${r.tab_name}`, Number(r.n));
  } catch (e) { logger.warn(`[photoBundle] 공고 카드 확정 전 사진 수 읽기 실패 → 표시 없음: ${e.message}`); }
  return out;
}

/* ── 인트라넷 입구가 쓰는 읽기 모양(결정 525) — 작업표 줄 번호·드라이브 번호·주소 없음 ───────────────── */
/** 올리기·고치기를 막는 이유(마감 공고). 보기는 막지 않는다. */
function closedReason(camp) { return camp && (camp.status === 'closed' || camp.archived) ? { code: 'closed', message: '마감된 공고라 사진을 올릴 수 없어요.' } : null; }
/**
 * 요약 — 인트라넷 보낸 오더 카드가 그리는 숫자. 판정(대상 여부·상태)은 여기서 하고 인트라넷은 그리기만 한다(결정 163).
 *  state: unsupported | disabled | empty | grouping | needs_review | confirmed   (공고 없음 no_campaign 은 입구가 만든다)
 *  모르는 값은 null — 0 으로 꾸미지 않는다. 읽기가 실패하면 던진다(입구가 5xx).
 */
async function intranetSummary(db, camp) {
  const el = eligibility(camp, { refuseMultiOption: true });
  const closed = closedReason(camp);
  const nul = { photos: null, bundles: null, confirmedBundles: null, draftBundles: null, unclassified: null, unconfirmedPhotos: null, shortage: null, unassigned: null, version: null, grouping: null };
  if (!el.ok) return { state: 'unsupported', reasonCode: el.code, reason: el.message, canUpload: false, canEdit: false, limit: MAX_PHOTOS_PER_WORK, ...nul };
  if (!(await distributionEnabled(db))) return { state: 'disabled', reasonCode: 'photo_off', reason: '지금은 사진 나눠 주기를 쓰지 않고 있어요.', canUpload: false, canEdit: false, limit: MAX_PHOTOS_PER_WORK, ...nul };
  const ov = await overview(db, camp);
  const c = ov.counts;
  const ts = camp.photoUse ? await tabStatus(db, camp.sheetId, camp.tabName) : { enabled: false, counts: { shortage: 0, unassigned: 0 } };
  const grouping = ov.grouping ? { status: ov.grouping.status, error: ov.grouping.error } : null;
  let state = 'confirmed';
  if (!c.photos) state = 'empty';
  else if (grouping && grouping.status === 'running') state = 'grouping';
  else if (c.draft > 0 || c.unclassified > 0) state = 'needs_review';   // 묶기가 실패해도 못 묶은 사진이 없으면(손으로 다 처리) 확인 필요가 아니다 — 실패는 grouping.status 로 따로 알린다
  return {
    state, reasonCode: closed ? closed.code : null, reason: closed ? closed.message : null, canUpload: !closed, canEdit: true, limit: MAX_PHOTOS_PER_WORK,
    photos: c.photos, bundles: c.bundles, confirmedBundles: c.bundles - c.draft, draftBundles: c.draft, unclassified: c.unclassified, unconfirmedPhotos: c.unconfirmedPhotos,
    shortage: ts.failed ? null : (ts.counts.shortage || 0), unassigned: ts.failed ? null : (ts.counts.unassigned || 0), version: ov.version, grouping,
  };
}
/** 묶음 보기 — 묶음별 사진(항목 번호) + 잠김 여부. 배정된 작업표 줄 번호는 내주지 않는다. */
async function intranetBundles(db, camp) {
  const ov = await overview(db, camp);
  return {
    version: ov.version, limit: ov.limit, grouping: ov.grouping ? { status: ov.grouping.status, error: ov.grouping.error } : null,
    counts: { photos: ov.counts.photos, bundles: ov.counts.bundles, draftBundles: ov.counts.draft, unclassified: ov.counts.unclassified, unconfirmedPhotos: ov.counts.unconfirmedPhotos },
    bundles: ov.bundles.map(b => ({ id: b.id, no: b.no, status: b.status, source: b.source, locked: !!b.assignment, used: !!(b.assignment && b.assignment.reviewed), photos: b.photos })),
    unclassified: ov.unclassified,
  };
}

/* ── AI 묶기(백그라운드) ───────────────────────────────────────────────── */
const _running = new Set();
/** 묶기 시작 — 이미 도는 것이 있으면(6분 안) 그것을 돌려준다. 응답은 즉시, 일은 뒤에서. */
async function startGrouping(db, camp, { runner, ...deps } = {}) {
  const batch = await _tx(db, async (client) => {
    await _lockTab(client, camp.sheetId, camp.tabName);
    const { rows: cur } = await client.query(`SELECT id, started_at FROM photo_batches WHERE sheet_id = $1 AND tab_name = $2 AND status = 'running' ORDER BY id DESC LIMIT 1`, [camp.sheetId, camp.tabName]);
    if (cur[0] && Date.now() - new Date(cur[0].started_at).getTime() < GROUP_STALE_MS) return { id: Number(cur[0].id), already: true };
    if (cur[0]) await client.query(`UPDATE photo_batches SET status = 'failed', error_code = 'stale', finished_at = NOW() WHERE id = $1`, [cur[0].id]);
    const { rows: n } = await client.query(`SELECT COUNT(*)::int AS n FROM photo_items WHERE sheet_id = $1 AND tab_name = $2 AND deleted_at IS NULL AND bundle_id IS NULL`, [camp.sheetId, camp.tabName]);
    if (!n[0].n) return { id: null, empty: true };
    const ins = await client.query(`INSERT INTO photo_batches (sheet_id, tab_name, status, photo_count) VALUES ($1, $2, 'running', $3) RETURNING id`, [camp.sheetId, camp.tabName, n[0].n]);
    return { id: Number(ins.rows[0].id), already: false };
  });
  if (batch.id && !batch.already) {
    const go = () => runGrouping(db, camp, batch.id, deps).catch(e => logger.warn(`[photoBundle] 묶기 작업 실패(기록됨): ${e.message}`));
    if (runner) runner(go); else setImmediate(go);
  }
  return batch;
}
async function _finishBatch(db, id, status, groups, errorCode) {
  await (db || _pool()).query(`UPDATE photo_batches SET status = $2, group_count = $3, error_code = $4, finished_at = NOW() WHERE id = $1`, [id, status, groups || 0, errorCode || null]);
}
/**
 * 묶기 본체 — 묶음이 없는 사진을 받아 줄여서 AI 에 보내고 「제안」 묶음을 만든다.
 *  ★ 못 끝내면(AI 없음·시간 초과·깨진 응답) 묶음 0 · 전부 미분류 그대로(자동 확정 0 · 한 장씩 묶음으로 접지 않는다 — 같은 배경이 둘에게 갈 수 있다).
 *  deps(시험용 주입): fetchBytes(fileId) → {buffer,mime} · shrink(buffer,mime) → {base64,mime} · group(photos) → {groups,ungrouped}
 */
async function runGrouping(db, camp, batchId, deps = {}) {
  if (_running.has(`${camp.sheetId}|${camp.tabName}`)) return;
  _running.add(`${camp.sheetId}|${camp.tabName}`);
  try {
    const { rows: items } = await (db || _pool()).query(`SELECT id, file_id FROM photo_items WHERE sheet_id = $1 AND tab_name = $2 AND deleted_at IS NULL AND bundle_id IS NULL ORDER BY id`, [camp.sheetId, camp.tabName]);
    const fetchBytes = deps.fetchBytes || (async (fid) => { const f = await require('./drive.service').downloadFile(fid); return { buffer: f.buffer, mime: f.mimeType }; });
    const shrink = deps.shrink || _shrink;
    const groupFn = deps.group || ((photos) => require('./gemini.service').groupPhotosByBackground(photos));
    const loaded = [];
    let next = 0;
    const worker = async () => {
      while (next < items.length) {
        const it = items[next++];
        try { const f = await fetchBytes(it.file_id); const s = await shrink(f.buffer, f.mime); if (s) loaded.push({ id: Number(it.id), ...s }); } catch (_) { /* 못 연 사진은 미분류로 남는다 */ }
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
    loaded.sort((a, b) => a.id - b.id);
    if (!loaded.length) { await _finishBatch(db, batchId, 'failed', 0, 'no_readable_photo'); return; }
    const found = [];   // { ids:[itemId], conf }
    for (let i = 0; i < loaded.length; i += GROUP_CHUNK) {
      const chunk = loaded.slice(i, i + GROUP_CHUNK);
      const out = await groupFn(chunk.map(c => ({ base64: c.base64, mime: c.mime })));
      for (const g of out.groups || []) found.push({ ids: g.photos.map(n => chunk[n - 1].id), conf: g.confidence });
    }
    if (loaded.length > GROUP_CHUNK && found.length > 1 && found.length <= GROUP_CHUNK) {
      // 조각마다 따로 묶였으니 묶음 대표 사진끼리 한 번 더 합쳐 본다(실패하면 합치지 않음 — 직원이 합친다)
      try {
        const byId = new Map(loaded.map(l => [l.id, l]));
        const out = await groupFn(found.map(f => { const r = byId.get(f.ids[0]); return { base64: r.base64, mime: r.mime }; }));
        const merged = [];
        for (const g of out.groups || []) merged.push({ ids: g.photos.flatMap(n => found[n - 1].ids), conf: Math.min(...g.photos.map(n => found[n - 1].conf ?? 1), g.confidence ?? 1) });
        const seen = new Set(merged.flatMap(m => m.ids));
        for (const f of found) if (!f.ids.every(id => seen.has(id))) merged.push(f);
        if (merged.length) { found.length = 0; found.push(...merged); }
      } catch (_) { /* 합치기 실패 — 조각 그대로 */ }
    }
    const made = await _tx(db, async (client) => {
      await _lockTab(client, camp.sheetId, camp.tabName);
      let n = 0;
      for (const g of found) {
        // 그 사이 직원이 옮겼거나 지운 사진은 건드리지 않는다(묶음 없는 사진만)
        const { rows: ok } = await client.query(`SELECT id FROM photo_items WHERE id = ANY($1::bigint[]) AND bundle_id IS NULL AND deleted_at IS NULL FOR UPDATE`, [g.ids]);
        if (!ok.length) continue;
        const nb = await client.query(`INSERT INTO photo_bundles (sheet_id, tab_name, status, source, ai_conf) VALUES ($1, $2, 'proposed', 'ai', $3) RETURNING id`, [camp.sheetId, camp.tabName, g.conf]);
        await client.query(`UPDATE photo_items SET bundle_id = $1, low_conf = $3 WHERE id = ANY($2::bigint[])`, [nb.rows[0].id, ok.map(o => o.id), g.conf != null && g.conf < 0.7]);
        n++;
      }
      if (n) await _bumpVersion(client, camp, 'AI 묶기');   // 결정 525 — AI 가 묶음을 만들었다 = 고치던 화면의 번호가 낡았다
      return n;
    });
    await _finishBatch(db, batchId, 'done', made, null);
  } catch (e) {
    await _finishBatch(db, batchId, 'failed', 0, String((e && (e.code || e.name)) || 'error').slice(0, 60)).catch(() => {});
    throw e;
  } finally { _running.delete(`${camp.sheetId}|${camp.tabName}`); }
}
async function _shrink(buffer, mime) {
  try {
    const sharp = require('sharp');
    const out = await sharp(buffer).rotate().resize(768, 768, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 70 }).toBuffer();
    return { base64: out.toString('base64'), mime: 'image/jpeg' };
  } catch (_) {
    if (/^image\/(jpe?g|png|webp)$/i.test(String(mime || '')) && buffer.length < 1500000) return { base64: buffer.toString('base64'), mime };
    return null;   // 열 수 없는 사진(HEIC 등)은 미분류로 남긴다
  }
}

/* ── 사진 내주기(비공개 통로) ───────────────────────────────────────────── */
/** 파일을 내준다 — 캐시 금지 · 파일 번호 비노출. thumb 이면 긴 변 640px 로 줄여서(실패하면 원본). */
async function sendPhoto(res, fileId, { thumb = false, download = false, name = 'photo' } = {}) {
  const f = await require('./drive.service').downloadFile(fileId);
  let buf = f.buffer, mime = /^image\//i.test(f.mimeType || '') ? f.mimeType : 'image/jpeg';
  if (thumb) {
    try { buf = await require('sharp')(buf).rotate().resize(640, 640, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 78 }).toBuffer(); mime = 'image/jpeg'; } catch (_) { /* 원본 */ }
  }
  res.set('Cache-Control', 'private, no-store');
  res.set('Content-Type', mime);
  if (download) res.set('Content-Disposition', `attachment; filename="${encodeURIComponent(name)}"`);
  res.send(buf);
}

module.exports = {
  MAX_PHOTOS_PER_WORK, MAX_WAIT_DAYS, WAIT_CHOICES, DEFAULT_WAIT_DAYS, PHOTO_MIME, textFallbackKeys, isTextFallback, fallbackKey,
  distributionEnabled, parseSwitch, campaignById, campaignForTab, eligibility,
  photoWaitingExistsSql, reminderExcludeSql, isWaitingForPhotos,
  distributeInTx, rowState, submitBlock, assignedFileId, markPhotoReviewedInTx,
  registerUpload, uploadPhoto, photoCount, normalizeWaitDays, saveSettings,
  overview, movePhotos, mergeBundles, confirmBundles, unconfirmBundles, deletePhotos, itemFileId,
  setScope, carryOptionRenameInTx, planHandout, matchOptionKey, resolveRowKey, scopeSchemaReady,
  unconfirmedCount, unconfirmedByTabs, intranetSummary, intranetBundles, closedReason, INTRANET_MAX_PHOTO_BYTES, VERSION_MSG,
  tabStatus, startGrouping, runGrouping, sendPhoto,
  ASG_IS_CURRENT: _ASG_IS_CURRENT,   // 결정 516 — 받은 사진 사용 확인이 같은 「지금 배정」 판정을 쓴다(사본 0)
  _resetCaches,
};
