/**
 * sheetlessStatus.service.js — 무시트 탭의 상태 칸 기록 (탈 구글시트 W3)
 *
 * ═══════════════════════════════════════════════════════════════════════
 * ★★ 왜 필요한가 — **재생성이 지우는 값** 이 있다.
 *
 *   무시트 탭의 장부(`review_index`)는 `sheetlessLedger.rebuildLedgers` 가
 *   **지우고 작업표에서 다시 만든다**. 그래서 시스템이 `review_index` 를 **직접 UPDATE** 한 값은
 *   **주문 한 건만 더 들어와도 통째로 증발**한다.
 *
 *     · 리뷰 제출 표시  `is_submitted = TRUE`      (submit.routes 캡처 제출 완료)
 *     · 입금 완료 표시  `is_submitted2 = 'PAID'`   (paymentApply.service.recordDeposits — 3버전 입금관리)
 *
 *   시트 기반 탭에서는 같은 값이 **시트 칸에도 써져서** 다음 빌드에 살아남는다.
 *   무시트 탭은 시트 쓰기가 막혀 있으므로(W2-a 4중 차단) **어디에도 안 남는다.**
 *
 * ★★ 해결 = 보존이 아니라 **작업표 칸에 쓴다**(진실원본 일원화).
 *   보존(스냅샷 복원)으로 처리하면 작업표에서 사람이 그 칸을 지워도 장부만 PAID 로 남아
 *   **작업표가 진실원본**이라는 W1 의 전제가 깨진다. 시트에 칸이 있는 값은 작업표 칸이 진실이다.
 *   (반대로 대표 리뷰 이미지처럼 **시트에 칸이 없는** 시스템 전용 값은 rebuildLedgers 가 보존한다.)
 *
 * ★★ 어느 칸이 리뷰제출·입금 열인가 = **파서가 감지해 둔 `review_index.submit_col/submit_col2`**
 *   판정 사본을 만들지 않는다. 그 값은 `parseTabRows` 가 그 탭에서 실제로 고른 헤더명이라,
 *   여기에 쓰면 다음 재생성 때 같은 파서가 그대로 읽어 낸다(왕복 일치가 구조적으로 보장).
 *
 * ★ 쓰는 값도 시트 경로와 같은 것을 쓴다 — 리뷰제출 `'O'`(Track B write-back 과 동일),
 *   입금은 호출부가 준 이체 시각 스탬프. 파서의 판정은 "값이 비어있지 않으면 참"이라
 *   형식이 달라도 판정은 같지만, **화면에 그대로 보이는 값**이므로 표기를 맞춘다.
 *
 * ★ fail-closed 가 아니라 **handled 신호**: 시트 기반 탭이면 `{handled:false}` 를 돌려주고
 *   호출부는 자기 기존 경로(시트 쓰기)를 그대로 탄다 — 기존 동작 무변경.
 * ═══════════════════════════════════════════════════════════════════════
 */
'use strict';

const { logger } = require('../utils/logger');
const pool = require('../db/pool');
const { mergeDepositStamps } = require('../utils/depositStamp');
const { findPaymentColumnIndex } = require('./columnResolver');

let _pool = null;
function getPool() { return _pool || pool; }
function __setPoolForTest(p) { _pool = p; }

/** 리뷰제출 칸에 쓰는 값 — Track B write-back(`_wantMark`)과 같은 표기 */
const SUBMIT_MARK = 'O';

/**
 * 결정 375: 시스템이 리뷰제출 칸에 쓰는 **제출 시각** — KST `M/D HH:MM`(결정 137 「그 칸의 집주인 형식」).
 * 리뷰어 웹 제출 화면이 만드는 값(`search-app.js` submitTimeValue)과 같은 모양이고, 서버가 스스로 시각을
 * 정하는 경로(직원 수동 리뷰제출 · 동시진행 묶음 완료 · 결정 415 부터 리뷰어 웹 제출 `submit.routes` 도 — 화면 값은
 * 기기 시계라 칸에 쓰지 않는다)는 이 SQL 식 한 벌을 쓴다. `NOW()` 는 트랜잭션 시작
 * 시각이라 같은 트랜잭션의 `completed_at`·`updated_at` 과 같은 순간이다.
 * ★ markStatusCell 의 kind 기본값('제출'/'O')은 바꾸지 않는다 — 시각을 쓰려면 호출부가 value 로 넘긴다.
 */
const SUBMIT_TIME_SQL = "to_char(NOW() AT TIME ZONE 'Asia/Seoul', 'FMMM/FMDD HH24:MI')";
async function submitTimeValue(db) {
  const { rows } = await db.query(`SELECT ${SUBMIT_TIME_SQL} AS v`);
  return String((rows[0] && rows[0].v) || '').trim();
}

/**
 * 그 탭이 쓰는 상태 칸(리뷰제출·입금) 헤더명 — **줄이 아니라 탭 단위**로 해석한다.
 * ★ 소비처가 둘이다: 무시트 상태 기록(markStatusCell)과 **관리자 수동 리뷰제출**
 *   (수동/작업표로 추가한 줄은 `campaign_participants.submit_col` 이 비어 있다 —
 *    그 칸은 `review_index` 복제 경로에서만 채워진다). 각자 SQL 을 쓰면 "장부는 A 칸에
 *    쓰는데 수동 제출은 B 칸에 쓰는" 상태가 된다.
 * @param {object} db  pool 또는 **트랜잭션 client**(잠근 tx 안에서 부를 수 있어야 한다)
 */
async function statusHeaderForTab(db, { sheetId, tabName, kind = 'submit' } = {}) {
  if (!db || !sheetId || !tabName) return '';
  const col = kind === 'paid' ? 'submit_col2' : 'submit_col';
  return _resolveStatusHeader(db, { sheetId, tabName, col, kind });
}

async function _v2StatusHeaders(db, { sheetId, tabName }) {
  const { rows: configs } = await db.query(
    `SELECT tab_gid, workboard_schema_version FROM tab_configs WHERE sheet_id=$1 AND tab_name=$2 LIMIT 1`, [sheetId, tabName]
  );
  if (Number(configs[0] && configs[0].workboard_schema_version) !== 2) return null;
  const { rows: tabRows } = await db.query(
    `SELECT COALESCE(detected_headers, headers) AS h FROM raw_sheet_tabs
      WHERE sheet_id=$1 AND tab_name=$2 ORDER BY mirrored_at DESC NULLS LAST LIMIT 1`, [sheetId, tabName]
  );
  const headers = Array.isArray(tabRows[0] && tabRows[0].h) ? tabRows[0].h : [];
  const bindings = await require('./statusColumnBinding.service').loadV2StatusBindings(db, {
    sheetId, tabGid: configs[0] && configs[0].tab_gid, tabName, headers,
  });
  return { submit: bindings.review_submit.header, paid: bindings.payment_status.header };
}

async function _resolveStatusHeader(db, { sheetId, tabName, col, kind }) {
  const { rows } = await db.query(
    `SELECT ${col} AS h FROM review_index
      WHERE sheet_id = $1 AND tab_name = $2 AND COALESCE(${col}, '') <> ''
      LIMIT 1`, [sheetId, tabName]);
  let header = rows.length ? String(rows[0].h || '').trim() : '';
  if (header || kind !== 'paid') return header;

  // 이전 빌드가 입금 헤더를 저장하지 못한 무시트 탭도, 작업보드가 보관한 실제 헤더에서 복구한다.
  const { rows: tabRows } = await db.query(
    `SELECT COALESCE(detected_headers, headers) AS h FROM raw_sheet_tabs
      WHERE sheet_id = $1 AND tab_name = $2 ORDER BY mirrored_at DESC NULLS LAST LIMIT 1`,
    [sheetId, tabName]);
  const headers = Array.isArray(tabRows[0] && tabRows[0].h) ? tabRows[0].h : [];
  const index = findPaymentColumnIndex(headers);
  return index >= 0 ? String(headers[index] || '').trim() : '';
}

/**
 * 무시트 탭의 상태 칸(리뷰제출·입금)에 값을 기록하고 장부를 다시 만든다.
 *
 * @param {object} o
 * @param {string} o.sheetId · o.tabName
 * @param {number} o.rowIndex            시트 실제 행 번호(= 작업표 seq)
 * @param {'submit'|'paid'} o.kind
 * @param {string} [o.value]             입금 스탬프 등. 미지정 시 kind 기본값
 * @param {string} [o.by='system']
 * @returns {Promise<{handled:boolean, ok?:boolean, reason?:string, column?:string}>}
 *   handled=false → 무시트 탭이 아님(호출부는 종전 경로 유지)
 */
async function markStatusCell({ sheetId, tabName, rowIndex, kind, value = '', by = 'system', deferRebuild = false, client = null } = {}) {
  if (!sheetId || !tabName || !rowIndex) return { handled: false };
  if (kind !== 'submit' && kind !== 'paid') return { handled: false };

  const db = client || getPool();

  // ── 무시트 판정은 단일 출처 ──
  let sheetless = false;
  try {
    sheetless = await require('../utils/sheetlessScope').isSheetless(db, sheetId, tabName);
  } catch (_) {
    if (client) return { handled: true, ok: false, reason: 'scope_lookup_failed' };
    // 판정 실패 = 모른다 → 종전 경로(시트 쓰기)로 보낸다.
    // ★ 여기서 handled:true 로 접으면 시트 기반 탭의 입금 기록이 조용히 사라진다.
    return { handled: false };
  }
  if (!sheetless) return { handled: false };

  let v2Headers = null;
  try { v2Headers = await _v2StatusHeaders(db, { sheetId, tabName }); }
  catch (e) { return { handled: true, ok: false, reason: e.code || 'status_binding_failed', message: e.message }; }
  const col = kind === 'submit' ? 'submit_col' : 'submit_col2';
  const mark = String(value || '').trim() || (kind === 'submit' ? (v2Headers ? '제출' : SUBMIT_MARK) : '');
  if (!mark) return { handled: true, ok: false, reason: 'empty_value' };

  // ── 그 탭이 쓰는 상태 칸 헤더명(파서가 감지한 값) ──
  let header = '';
  try {
    header = v2Headers ? v2Headers[kind] : await _resolveStatusHeader(db, { sheetId, tabName, col, kind });
  } catch (e) {
    return { handled: true, ok: false, reason: 'lookup_failed', message: e.message };
  }
  // ★ 조용히 성공으로 접지 않는다 — 그 작업표에 리뷰제출/입금 열이 없다는 뜻이고,
  //   담당자가 열을 추가해야 표시가 남는다(모르면 "왜 입금 표시가 안 뜨지"가 된다).
  if (!header) return { handled: true, ok: false, reason: 'no_status_column' };

  return _writeCellAndRebuild(db, { sheetId, tabName, rowIndex, header, value: mark, by, kind,
    mergeDeposit: kind === 'paid', deferRebuild: deferRebuild || !!client });
}

/**
 * Verify the value that is actually rendered by a sheetless workboard after
 * its ledger has been rebuilt.  A successful UPDATE alone is not enough:
 * the workboard reads the rebuilt raw mirror, not the transient request.
 */
async function verifyStatusCell({ sheetId, tabName, rowIndex, kind, value = '' } = {}) {
  if (!sheetId || !tabName || !rowIndex) return { handled: false };
  if (kind !== 'submit' && kind !== 'paid') return { handled: false };

  const db = getPool();
  let sheetless = false;
  try {
    sheetless = await require('../utils/sheetlessScope').isSheetless(db, sheetId, tabName);
  } catch (_) {
    return { handled: false };
  }
  if (!sheetless) return { handled: false };

  let v2Headers = null;
  try { v2Headers = await _v2StatusHeaders(db, { sheetId, tabName }); }
  catch (e) { return { handled: true, ok: false, reason: e.code || 'status_binding_failed', message: e.message }; }
  const col = kind === 'submit' ? 'submit_col' : 'submit_col2';
  const header = v2Headers ? v2Headers[kind] : await _resolveStatusHeader(db, { sheetId, tabName, col, kind });
  if (!header) return { handled: true, ok: false, reason: 'no_status_column' };

  // `workdeskTab` renders campaign_participants.row_json directly.  The RAW
  // mirror is a derived ledger and can be stale while the board is already
  // showing different data, so it must not be used as this confirmation's
  // source of truth.
  const { rows } = await db.query(
    `SELECT COALESCE(row_json ->> $4, '') AS value
       FROM campaign_participants
      WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3
        AND deleted_at IS NULL AND active = TRUE
      LIMIT 1`, [sheetId, tabName, rowIndex, header]);
  if (!rows.length) return { handled: true, ok: false, reason: 'workboard_row_not_found', column: header };
  const observed = String(rows[0].value || '').trim();
  const normalized = mergeDepositStamps(observed, '');
  const expected = mergeDepositStamps(observed, value);
  return {
    handled: true,
    ok: normalized === expected,
    reason: normalized === expected ? undefined : 'workboard_value_missing',
    column: header,
    observed,
  };
}

/**
 * 무시트 탭의 **memo(비고 / 포스팅URL) 칸** 기록 — 블로그체험단 결과물이 여기 남는다(099 · M4).
 *
 * ★★ 왜 별도 경로인가: 시트 기반 탭은 `submit.routes` 배경 작업이 시트 칸에 memo 를 쓰지만,
 *   무시트 탭은 그 쓰기가 막혀 있어(W2-a) **어디에도 안 남는다**. 리뷰제출 표시와 같은 이유.
 * ★★ 열 고르기는 `utils/memoColumn` 단일 출처(시트 경로·큐 재시도와 같은 규칙) — 사본을 두면
 *   "시트 탭은 포스팅 칸, 무시트 탭은 비고 칸"으로 갈린다.
 * ★ 헤더 출처는 `detected_headers || headers` — `rebuildLedgers` 가 읽는 그 값(A1 행이 아니다).
 * ★ 시트 기반 탭이면 `{handled:false}` = 호출부 종전 경로.
 * 완료 트랜잭션에서는 범위 확인 실패도 실패로 반환하고 장부 재생성은 COMMIT 뒤로 미룬다.
 */
async function markSheetlessMemo({ sheetId, tabName, rowIndex, memo, blog = false, by = 'system', client = null, deferRebuild = false } = {}) {
  if (!sheetId || !tabName || !rowIndex) return { handled: false };
  const text = String(memo == null ? '' : memo).trim();
  if (!text) return { handled: false };                       // 쓸 값이 없으면 관여하지 않는다

  const db = client || getPool();
  let sheetless = false;
  try {
    sheetless = await require('../utils/sheetlessScope').isSheetless(db, sheetId, tabName);
  } catch (e) {
    if (client) return { handled: true, ok: false, reason: 'scope_lookup_failed', message: e.message };
    return { handled: false };
  }
  if (!sheetless) return { handled: false };

  let headers = [];
  try {
    const { rows } = await db.query(
      `SELECT COALESCE(detected_headers, headers) AS h FROM raw_sheet_tabs
        WHERE sheet_id = $1 AND tab_name = $2 ORDER BY mirrored_at DESC NULLS LAST LIMIT 1`,
      [sheetId, tabName]);
    headers = Array.isArray(rows[0] && rows[0].h) ? rows[0].h : [];
  } catch (e) {
    return { handled: true, ok: false, reason: 'lookup_failed', message: e.message };
  }
  const header = require('../utils/memoColumn').pickMemoColumnName(headers, { blog });
  // ★ 조용히 성공으로 접지 않는다 — 그 작업표에 비고/포스팅 열이 없다는 뜻이다.
  if (!header) return { handled: true, ok: false, reason: 'no_memo_column' };

  return _writeCellAndRebuild(db, { sheetId, tabName, rowIndex, header, value: text, by,
    deferRebuild: deferRebuild || !!client });
}

/** 127: 포스팅제출일 자동 기록(blog 제출 완료 시) — memo 기록과 같은 규율·같은 실행부.
 *  열 고르기는 utils/memoColumn.pickPostDateColumnName 단일 출처(시트 경로·큐 재시도와 동일). */
async function markSheetlessPostDate({ sheetId, tabName, rowIndex, date, by = 'system' } = {}) {
  if (!sheetId || !tabName || !rowIndex) return { handled: false };
  const text = String(date == null ? '' : date).trim();
  if (!text) return { handled: false };

  const db = getPool();
  let sheetless = false;
  try {
    sheetless = await require('../utils/sheetlessScope').isSheetless(db, sheetId, tabName);
  } catch (_) { return { handled: false }; }
  if (!sheetless) return { handled: false };

  let headers = [];
  try {
    const { rows } = await db.query(
      `SELECT COALESCE(detected_headers, headers) AS h FROM raw_sheet_tabs
        WHERE sheet_id = $1 AND tab_name = $2 ORDER BY mirrored_at DESC NULLS LAST LIMIT 1`,
      [sheetId, tabName]);
    headers = Array.isArray(rows[0] && rows[0].h) ? rows[0].h : [];
  } catch (e) {
    return { handled: true, ok: false, reason: 'lookup_failed', message: e.message };
  }
  const header = require('../utils/memoColumn').pickPostDateColumnName(headers);
  if (!header) return { handled: true, ok: false, reason: 'no_post_date_column' };

  return _writeCellAndRebuild(db, { sheetId, tabName, rowIndex, header, value: text, by });
}

/** 결정 512: 배송완료일(블로거가 「받았어요」를 누른 날) 자동 기록 — 포스팅제출일과 같은 규율·같은 실행부(표시 전용 · 입금 판정은 주문의 blog_delivered_at 만 읽는다).
 *  그 작업표에 「배송완료일」 칸이 없으면(옛 블로그 작업표) `no_delivered_date_column` — 호출부는 경고만 남긴다. */
async function markSheetlessDeliveredDate({ sheetId, tabName, rowIndex, date, by = 'system' } = {}) {
  if (!sheetId || !tabName || !rowIndex) return { handled: false };
  const text = String(date == null ? '' : date).trim();
  if (!text) return { handled: false };

  const db = getPool();
  let sheetless = false;
  try {
    sheetless = await require('../utils/sheetlessScope').isSheetless(db, sheetId, tabName);
  } catch (_) { return { handled: false }; }
  if (!sheetless) return { handled: false };

  let headers = [];
  try {
    const { rows } = await db.query(
      `SELECT COALESCE(detected_headers, headers) AS h FROM raw_sheet_tabs
        WHERE sheet_id = $1 AND tab_name = $2 ORDER BY mirrored_at DESC NULLS LAST LIMIT 1`,
      [sheetId, tabName]);
    headers = Array.isArray(rows[0] && rows[0].h) ? rows[0].h : [];
  } catch (e) {
    return { handled: true, ok: false, reason: 'lookup_failed', message: e.message };
  }
  const header = require('../utils/memoColumn').pickDeliveredDateColumnName(headers);
  if (!header) return { handled: true, ok: false, reason: 'no_delivered_date_column' };

  return _writeCellAndRebuild(db, { sheetId, tabName, rowIndex, header, value: text, by });
}

/**
 * 무시트 탭의 **구매일자 칸**에 날짜를 기록한다 (2026-08-21 · 달력 편집 창구).
 *
 * ★ 어느 칸인가 = `campaignSchedule.findDateColumnIndex` 단일 출처(재번호·일정 인식과 같은 판정).
 * ★ 표기 = `worktablePlan.sheetDateStr`(`M / D (요일)`) — 재번호 파서(parseDateColumn)가 그대로 읽는다.
 * ★ 시트 기반 탭은 handled:false(시트가 진실원본 — 그쪽 편집은 시트에서).
 * @param {string} o.dateYmd 'YYYY-MM-DD'
 */
async function markSheetlessPurchaseDate({ sheetId, tabName, rowIndex, dateYmd, by = 'system' } = {}) {
  if (!sheetId || !tabName || !rowIndex) return { handled: false };
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateYmd || '').trim());
  if (!m) return { handled: true, ok: false, reason: 'bad_date' };
  const o = { y: +m[1], m: +m[2], d: +m[3] };
  const chk = new Date(Date.UTC(o.y, o.m - 1, o.d));
  if (chk.getUTCFullYear() !== o.y || chk.getUTCMonth() + 1 !== o.m || chk.getUTCDate() !== o.d) {
    return { handled: true, ok: false, reason: 'bad_date' };
  }

  const db = getPool();
  let sheetless = false;
  try { sheetless = await require('../utils/sheetlessScope').isSheetless(db, sheetId, tabName); }
  catch (_) { return { handled: false }; }
  if (!sheetless) return { handled: false };

  let headers = [];
  try {
    const { rows } = await db.query(
      `SELECT COALESCE(detected_headers, headers) AS h FROM raw_sheet_tabs
        WHERE sheet_id = $1 AND tab_name = $2 ORDER BY mirrored_at DESC NULLS LAST LIMIT 1`,
      [sheetId, tabName]);
    headers = Array.isArray(rows[0] && rows[0].h) ? rows[0].h : [];
  } catch (e) {
    return { handled: true, ok: false, reason: 'lookup_failed', message: e.message };
  }
  const di = require('./campaignSchedule.service').findDateColumnIndex(headers);
  if (di < 0) return { handled: true, ok: false, reason: 'no_date_column' };
  const header = String(headers[di] || '').trim();

  const value = require('../utils/worktablePlan').sheetDateStr(o);
  return _writeCellAndRebuild(db, { sheetId, tabName, rowIndex, header, value, by });
}

/**
 * 무시트 탭의 **주문자·수취인 칸**에 이름을 기록한다 (2026-08-24 · 리뷰내역 반영 창구).
 *
 * ★★ 왜 필요한가 — 리뷰어 홈 "리뷰 내역" 카드(`search.service`)의 이름은 `review_index.reviewer_name`
 *   이고, 그 값은 **작업표의 '주문자' 계열 칸**(`orderLedger._fieldToCol(headers,'orderer')`가 찾는
 *   헤더 — 흔히 '주문자제출')에서 온다. `review_index.recipient_name`(작업표 '수취인' 칸)은
 *   현재 리뷰어 화면 어디에도 표시되지 않는다 — 그래도 참고용으로 함께 실제 반영시킨다.
 * ★ 어느 칸이 주문자/수취인인가 = **`orderLedger._fieldToCol` 단일 출처**(관리자 주문 편집이 이미
 *   쓰는 판정 — 사본을 두면 "주문 편집은 이 칸에 쓰는데 여기는 저 칸을 찾는" 드리프트가 생긴다).
 * ★ 이 행에 연결된 주문(`order_submissions`)이 있으면 이 함수를 부르지 않는다 — 그 경우는
 *   원장을 먼저 고치고 `writeOrderToWorktable`로 재기록해야 다음 주문 편집에 안 덮인다
 *   (호출부 `trackB.service.setWorkdeskIdentityField` 가 분기).
 */
async function markSheetlessIdentityName({ sheetId, tabName, rowIndex, field, name, by = 'system' } = {}) {
  if (!sheetId || !tabName || !rowIndex) return { handled: false };
  if (field !== 'orderer' && field !== 'recipient') return { handled: false };
  const text = String(name == null ? '' : name).trim();
  if (!text) return { handled: true, ok: false, reason: 'empty_value' };

  const db = getPool();
  let sheetless = false;
  try { sheetless = await require('../utils/sheetlessScope').isSheetless(db, sheetId, tabName); }
  catch (_) { return { handled: false }; }
  if (!sheetless) return { handled: false };

  let headers = [];
  try {
    const { rows } = await db.query(
      `SELECT COALESCE(detected_headers, headers) AS h FROM raw_sheet_tabs
        WHERE sheet_id = $1 AND tab_name = $2 ORDER BY mirrored_at DESC NULLS LAST LIMIT 1`,
      [sheetId, tabName]);
    headers = Array.isArray(rows[0] && rows[0].h) ? rows[0].h : [];
  } catch (e) {
    return { handled: true, ok: false, reason: 'lookup_failed', message: e.message };
  }
  const { _fieldToCol } = require('./orderLedger.service');
  const idx = _fieldToCol(headers, field);
  if (idx < 0) return { handled: true, ok: false, reason: field === 'orderer' ? 'no_orderer_column' : 'no_recipient_column' };
  const header = String(headers[idx] || '').trim();

  return _writeCellAndRebuild(db, { sheetId, tabName, rowIndex, header, value: text, by });
}

/** 작업표 한 칸 기록 + 장부 재생성 — 상태 칸·memo 칸 공용(쓰기 규율 사본 금지) */
async function _writeCellAndRebuild(db, { sheetId, tabName, rowIndex, header, value, by, kind = null, mergeDeposit = false, deferRebuild = false }) {
  let nextValue = value;
  if (mergeDeposit) {
    try {
      const { rows } = await db.query(
        `SELECT COALESCE(row_json ->> $4, '') AS value
           FROM campaign_participants
          WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3 AND deleted_at IS NULL
          LIMIT 1`, [sheetId, tabName, rowIndex, header]);
      nextValue = mergeDepositStamps(rows[0] && rows[0].value, value);
    } catch (e) {
      return { handled: true, ok: false, reason: 'lookup_failed', message: e.message, column: header };
    }
  }
  try {
    const r = await db.query(
      `UPDATE campaign_participants
          SET row_json = COALESCE(row_json, '{}'::jsonb) || jsonb_build_object($4::text, $5::text),
              is_submitted = CASE WHEN $6::text = 'submit' THEN TRUE ELSE is_submitted END,
              updated_at = NOW()
        WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3 AND deleted_at IS NULL
          AND ($6::text IS DISTINCT FROM 'submit' OR (
            active=TRUE
            AND NOT EXISTS (SELECT 1 FROM tab_configs tc WHERE tc.sheet_id=$1 AND tc.tab_name=$2
              AND (tc.is_closed OR (NULLIF(btrim(campaign_participants.round),'') IS NOT NULL
                AND btrim(campaign_participants.round)=ANY(regexp_split_to_array(btrim(COALESCE(tc.archived_rounds,'')),'[[:space:]]*,[[:space:]]*')))))
            AND NOT EXISTS (SELECT 1 FROM index_master_archive a WHERE a.sheet_id=$1 AND a.tab_name=$2)
            AND
            review_cell_text(row_json ->> $4) NOT IN ('미작성 종결','미제출','취소건')
            AND NOT EXISTS (SELECT 1 FROM review_closed_targets closed
              WHERE closed.sheet_id=$1 AND closed.tab_name=$2 AND closed.row_index=$3)))`,
      [sheetId, tabName, rowIndex, header, nextValue, kind]);
    if (!r.rowCount) return { handled: true, ok: false, reason: 'row_not_found', column: header };
  } catch (e) {
    return { handled: true, ok: false, reason: 'write_failed', message: e.message, column: header };
  }
  /* ★★ 결정 434(PR #1897 리뷰 ①) — 「리뷰제출」 칸 기록 = 리뷰 완료. 영수증리뷰 줄이면 같은 트랜잭션에서 그 영수증에 「리뷰 냄」을 새긴다
       (리뷰어 제출 · 담당자 [리뷰제출일 기록] · 동시진행 묶음 완료가 모두 여기를 지난다 — 단일 출처 `markReceiptReviewedInTx`).
       영수증 줄이 아니면 0줄 · 실패는 그 도우미가 격리하고 경고만(리뷰 완료를 되돌리지 않는다). */
  if (kind === 'submit') await require('./receiptPool.service').markReceiptReviewedInTx(db, { sheetId, tabName, rowIndex });
  /* ★★ 결정 511 — 포토사진 분배: 같은 자리에서 그 줄에 배정된 묶음에 「리뷰 냄」을 새긴다 — 이 표시가 있으면 묶음은 돌아가지 않는다(제출 뒤엔 안 돌림).
       배정 없는 줄(대부분)은 0줄 · 실패는 그 도우미가 격리하고 경고만(리뷰 완료를 되돌리지 않는다). */
  if (kind === 'submit') await require('./photoBundle.service').markPhotoReviewedInTx(db, { sheetId, tabName, rowIndex });

  // ── 장부 재생성 — 이걸 빼면 화면(검색·리뷰내역·홈 통계)에 반영되지 않는다 ──
  if (deferRebuild) return { handled: true, ok: true, deferred: true, column: header, value: nextValue };

  try {
    await require('./sheetlessLedger.service').rebuildLedgers({ sheetId, tabName, by });
  } catch (e) {
    // 작업표에는 남았으므로 다음 재생성(주문 유입 등)에 자동 반영된다 → 실패해도 값은 안 잃는다.
    logger.warn(`[sheetlessStatus] 장부 재생성 실패(값은 작업표에 기록됨) tab=${tabName} row=${rowIndex}: ${e.message}`);
    return { handled: true, ok: true, deferred: true, reason: 'ledger_deferred', column: header };
  }

  return { handled: true, ok: true, column: header, value: nextValue };
}

/* (8/10 이전 'O' 표기 → 업로드 시각 보정 backfillReviewSubmitTimes — 최근 5일 창이라 8월 중순에 할 일 종료,
   'O' 를 적는 경로 없음 → 2026-09-28 제거 · 결정 186 63번) */

module.exports = {
  markStatusCell,
  statusHeaderForTab,
  verifyStatusCell,
  markSheetlessMemo,
  markSheetlessPostDate,
  markSheetlessDeliveredDate,
  markSheetlessPurchaseDate,
  markSheetlessIdentityName,
  SUBMIT_MARK,
  SUBMIT_TIME_SQL,
  submitTimeValue,
  __setPoolForTest,
};
