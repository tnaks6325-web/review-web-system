/**
 * receiptPool.service.js — 영수증리뷰 영수증 묶음 저장·조회 + 비공개 영수증 사진 목록 (결정 418·420 · migration 230).
 *
 * 영수증 묶음 = 접수 때 작업오더 계약에서 **한 번** 만든다(`utils/receiptPool` 순수 생성기 → 여기서 저장).
 *   한 줄 = 영수증 한 장 = 리뷰어 한 명 자리. 작업표 줄(campaign_participants)은 그 자리를 칸(「영수증」 N번)으로 보여 줄 뿐이고,
 *   3단계 참여 때 「안 쓴 영수증 한 장」을 고르는 기준은 이 표다(campaign_applications.receipt_pool_id + 부분 유일 색인 — 3단계).
 *
 * ★★ 이 표가 있거나 탭 종류가 receipt 인 탭 = 영수증 탭. 작업표를 손보는 자동 작업(빈 줄 날짜 옮기기·총 건수 맞추기·
 *   빈 줄 정리·아무 빈 줄에나 주문 끼우기·줄 정리·날짜 고치기)은 이 판정으로 영수증 탭을 건너뛴다 —
 *   영수증 줄에 날짜를 지어 붙이거나(참여일자는 참여할 때 생긴다) 영수증 자리를 지우면 안 된다.
 * ★ 판정 실패는 **영수증 탭으로 본다**(fail-closed) — 자동 작업 하나를 쉬는 것이 자리를 지우는 것보다 싸다.
 *   표 존재는 기동 필수 표 검사(index.js REQUIRED_TABLES)가 보장한다.
 * ★★ 트랜잭션 안에서도 불린다 — 조회 실패가 바깥 트랜잭션을 죽이지 않게 SAVEPOINT 로 감싼다(qnaSlots·bookingSlots 와 같은 규율).
 * ★ 예약 자리표(booking_slots)·Q&A 자리표(qna_slots)와 표를 나눈 이유: 그 판정(`isBookingTab`·`isQnaTab` = 자리표 존재)이
 *   영수증 탭을 자기 탭으로 읽으면 날짜 신청·캡처 기한 스윕·추가 모집이 영수증 탭에 붙는다.
 *
 * ★★ 비공개 영수증 사진 목록(receipt_review_files) — 결정 352 사진 통로의 **거절 목록**(imageAllowlist.PRIVATE_SOURCES)이다.
 *   올리기(`POST /api/order/receipt-review-image`)가 주소를 돌려주기 전에 여기 적고, 접수는 계약의 파일 번호가 **전부** 여기 있을 때만
 *   묶음을 깐다(`insertPool` — 없으면 던진다). 그래서 직원·리뷰어 통로가 꺼내 주는 파일은 언제나 「영수증으로 올라온 사진」뿐이다.
 */
'use strict';

const { logger } = require('../utils/logger');
const { isReceiptFileId } = require('../utils/receiptPool');

function _pool() { return require('../db/pool'); }
const _inTx = db => !!(db && typeof db.release === 'function');   // 풀에서 빌린 연결 = 트랜잭션 중일 수 있다

/** 조회 하나를 SAVEPOINT 로 감싼다 — 실패하면 되돌리고 `onFail` 값을 돌려준다(던지지 않음). */
async function _probe(db, name, sql, params, read, onFail, what) {
  const q = db || _pool();
  let sp = false;
  try {
    if (_inTx(db)) {
      try { await q.query(`SAVEPOINT ${name}`); sp = true; } catch (_) { sp = false; }   // 트랜잭션 밖이면 그냥 조회
    }
    const r = await q.query(sql, params);
    if (sp) await q.query(`RELEASE SAVEPOINT ${name}`);
    return read(r && Array.isArray(r.rows) ? r.rows : []);
  } catch (e) {
    if (sp) await q.query(`ROLLBACK TO SAVEPOINT ${name}`).catch(() => {});
    logger.warn(`[receiptPool] ${what} 판정 실패 — 안전 쪽으로 봄(fail-closed): ${e.message}`);
    return onFail;
  }
}

/* ── 비공개 영수증 사진 목록 ─────────────────────────────────────── */

/** 올린 영수증 사진을 비공개 목록에 적는다 — 실패하면 던진다(올리기 실패로 알린다 · 목록 밖 번호는 접수가 거절한다). */
async function registerReceiptUpload(fileId, { source = '', mimeType = '', by = '' } = {}, db = null) {
  const id = String(fileId || '');
  if (!isReceiptFileId(id)) throw Object.assign(new Error('영수증 파일 번호가 올바르지 않습니다.'), { code: 'receipt_file_invalid' });
  await (db || _pool()).query(
    `INSERT INTO receipt_review_files (file_id, source, mime_type, created_by) VALUES ($1, $2, $3, $4) ON CONFLICT (file_id) DO NOTHING`,
    [id, String(source || '').slice(0, 60), String(mimeType || '').slice(0, 100) || null, String(by || '').slice(0, 100) || null]);
}

/** 주어진 번호 중 비공개 목록에 없는 것. 조회 실패는 던진다(호출부가 접수를 멈춘다 — fail-closed). */
async function unregisteredFiles(db, fileIds = []) {
  const list = [...new Set((fileIds || []).map(String))];
  if (!list.length) return [];
  const { rows } = await (db || _pool()).query('SELECT file_id FROM receipt_review_files WHERE file_id = ANY($1::text[])', [list]);
  const have = new Set(rows.map(r => String(r.file_id)));
  return list.filter(id => !have.has(id));
}

/** 비공개 목록에 있는 영수증 사진인가(인트라넷 미리보기 통로). 조회 실패는 던진다(호출부가 500 — 내주지 않음). */
async function isRegisteredReceiptFile(fileId, db = null) {
  if (!isReceiptFileId(String(fileId || ''))) return false;
  const { rows } = await (db || _pool()).query('SELECT 1 FROM receipt_review_files WHERE file_id = $1 LIMIT 1', [String(fileId)]);
  return rows.length > 0;
}

/* ── 영수증 묶음 ─────────────────────────────────────────────────── */

/**
 * 묶음 저장 — 재접수·재시도에 안전(같은 자리는 ON CONFLICT DO NOTHING).
 * ★★ 파일 번호가 전부 비공개 목록에 있어야 한다 — 하나라도 없으면 아무것도 쓰지 않고 던진다(code receipt_file_unregistered).
 * @param {Array} p.slots  receiptPool 슬롯 + `rowSeq`(작업표 줄 번호)
 */
async function insertPool({ db, workOrderId, sheetId, tabName, slots = [], by = 'system' } = {}) {
  if (!slots.length) return { inserted: 0 };
  const q = db || _pool();
  const missing = await unregisteredFiles(q, slots.map(s => s.fileId));
  if (missing.length) {
    throw Object.assign(new Error(`영수증 ${missing.length}장이 영수증 올리기로 올라온 사진이 아닙니다 — 인트라넷에서 그 영수증을 다시 올려 보내 주세요.`),
      { code: 'receipt_file_unregistered', missing: missing.length });
  }
  const c = { seq: [], ps: [], fid: [] };
  for (const s of slots) {
    c.seq.push(Number.isInteger(s.rowSeq) ? s.rowSeq : null);
    c.ps.push(Number(s.poolSeq));
    c.fid.push(String(s.fileId));
  }
  const { rowCount } = await q.query(
    `INSERT INTO receipt_pool (work_order_id, sheet_id, tab_name, seq, pool_seq, file_id, created_by)
     SELECT $1, $2, $3, u.seq, u.ps, u.fid, $4
       FROM UNNEST($5::int[], $6::int[], $7::text[]) AS u(seq, ps, fid)
     ON CONFLICT DO NOTHING`,
    [String(workOrderId || ''), sheetId, tabName, String(by || 'system').slice(0, 100), c.seq, c.ps, c.fid],
  );
  return { inserted: rowCount || 0 };
}

/* 판정 = 묶음이 있거나, 탭이 영수증리뷰로 등록돼 있다(묶음 저장이 실패한 영수증 탭도 리뷰 탭처럼 정리되지 않게).
   탭 종류는 접수 때 tab_configs.work_kind 에 기록된다. */
const IS_RECEIPT_POOL_TAB_SQL = `SELECT ${require('../utils/receiptTabSql').receiptTabSql('$1', '$2')} AS b`;   // 판정 조각 단일 출처(utils/receiptTabSql)

/**
 * 이 탭이 영수증 탭인가.
 * @returns {Promise<boolean>} 조회 실패(표 없음 포함) = true(fail-closed — 자동 정리를 쉰다)
 */
async function isReceiptPoolTab(db, sheetId, tabName) {
  if (!sheetId || !tabName) return false;
  return _probe(db, 'receipt_pool_tab_probe', IS_RECEIPT_POOL_TAB_SQL, [sheetId, tabName], rows => !!(rows[0] && rows[0].b === true), true, '영수증 탭');
}

/**
 * 이 줄(seq)이 영수증 자리인가.
 * @returns {Promise<boolean>} 조회 실패 = true(묶인 것으로 본다 — 호출부가 안전 쪽으로 접는다)
 */
async function isPoolBoundRow(db, sheetId, tabName, seq) {
  return _probe(db, 'receipt_pool_bound_probe', 'SELECT 1 FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3 LIMIT 1',
    [sheetId, tabName, Number(seq)], rows => rows.length > 0, true, '영수증 자리 묶임');
}

/**
 * ★★ 결정 438(사용자 확정 2026-11-30 Q8 ①) — 영수증리뷰 공고·작업에는 현금영수증(칸·안내)을 켤 수 없다: **켜는 모든 쓰기가 이 판정 하나**를 태운다
 *   (공고 만들기·수정 · 탭 설정 소득유형/캡처 칸). 영수증 오더·탭이면 true. 조회 실패 = 영수증 탭(`isReceiptPoolTab` fail-closed) = 막는 쪽 — 켜기만 막는다.
 *   ★ 다른 종류의 현금영수증 기능은 이 판정이 false 라 종전 그대로(얼린 사본 대조 시험).
 */
async function cashReceiptBlocked(db, { workKind, sheetId, tabName } = {}) {
  if (require('../utils/workKind').isReceiptKind(workKind)) return true;
  return await isReceiptPoolTab(db, sheetId, tabName);
}
const CASH_RECEIPT_BLOCK = Object.freeze({ code: 'receipt_no_cash_receipt',
  message: '영수증리뷰 작업에는 현금영수증을 켤 수 없습니다 — 리뷰어는 매장을 방문해 리뷰 캡처만 내고 리뷰비만 입금됩니다.' });

/**
 * 이 모집공고가 영수증 탭에 연결돼 있나(차수 같은 인원 조작을 막는 데 쓴다).
 * @returns {Promise<boolean>} 공고 없음/연결 없음 = false · 조회 실패 = true(fail-closed)
 */
async function isReceiptPoolCampaign(campaignId) {
  try {
    const { rows } = await _pool().query('SELECT linked_sheet_id, linked_tab_name FROM recruit_campaigns WHERE id = $1', [String(campaignId)]);
    if (!rows.length || !rows[0].linked_sheet_id || !rows[0].linked_tab_name) return false;
    return await isReceiptPoolTab(null, rows[0].linked_sheet_id, rows[0].linked_tab_name);
  } catch (e) {
    logger.warn(`[receiptPool] 공고 영수증 판정 실패 — 막음(fail-closed): ${e.message}`);
    return true;
  }
}

/** 주어진 줄 번호 중 영수증 자리에 묶인 것. 조회 실패는 던진다(호출부가 정리를 멈춘다 — fail-closed). */
async function poolBoundSeqs(db, sheetId, tabName, seqs = []) {
  const list = [...new Set((seqs || []).map(n => parseInt(n, 10)).filter(Number.isFinite))];
  if (!list.length) return [];
  const { rows } = await (db || _pool()).query(
    'SELECT seq FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2 AND seq = ANY($3::int[]) ORDER BY seq',
    [sheetId, tabName, list]);
  return rows.map(r => Number(r.seq));
}

/** SQL 조각 — 이 줄(seq)이 영수증 자리에 묶여 있으면 참. 자동 삭제에서 `NOT (…)` 로 쓴다. */
function poolBoundRowSql(alias) {
  return `EXISTS (SELECT 1 FROM receipt_pool rcp WHERE rcp.sheet_id = ${alias}.sheet_id AND rcp.tab_name = ${alias}.tab_name AND rcp.seq = ${alias}.seq)`;
}

/** 탭의 묶음 전체 — 영수증 번호 순. ★ 파일 번호가 들어 있다 — 화면 응답에 그대로 싣지 말 것(직원 보기 통로만 쓴다). */
async function poolForTab(db, sheetId, tabName) {
  const { rows } = await (db || _pool()).query(
    `SELECT id, work_order_id, seq, pool_seq, file_id, status
       FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2
      ORDER BY pool_seq`, [sheetId, tabName]);
  return rows.map(r => ({ ...r, id: Number(r.id), seq: r.seq == null ? null : Number(r.seq), pool_seq: Number(r.pool_seq) }));
}

/**
 * 영수증 수 — 3단계 참여 화면의 재료(취소 제외).
 * ★ 2단계에는 신청 묶기가 없어 open = total 이다. 3단계가 신청 묶기(receipt_pool_id)를 더하면
 *   남은 영수증 = open − 묶인 살아 있는 신청 — 그 계산은 3단계가 잠금 안에서 한다(여기 값으로 넘침을 막지 않는다).
 */
async function poolCounts(db, sheetId, tabName) {
  const { rows } = await (db || _pool()).query(
    `SELECT COUNT(*) FILTER (WHERE status <> 'cancelled')::int AS total, COUNT(*) FILTER (WHERE status = 'open')::int AS open
       FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2`, [sheetId, tabName]);
  return { total: Number(rows[0] ? rows[0].total : 0), open: Number(rows[0] ? rows[0].open : 0) };
}

/** 작업표 줄 → 그 자리의 영수증 파일 번호(취소된 자리·없는 줄 = null). 직원 작업보드 보기 통로가 쓴다. */
async function fileForRow(db, sheetId, tabName, seq) {
  const n = parseInt(seq, 10);
  if (!sheetId || !tabName || !Number.isInteger(n)) return null;
  const { rows } = await (db || _pool()).query(
    `SELECT file_id FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3 AND status <> 'cancelled' LIMIT 1`,
    [sheetId, tabName, n]);
  return rows.length ? String(rows[0].file_id) : null;
}

/**
 * 이미 깔린 작업표 줄이 이 계획 줄과 **줄마다 같은가** — 묶음을 그 줄 번호에 붙여도 되는지.
 * 비교 = 줄 번호마다 선택지(매장)·영수증 칸(묶음을 정하는 칸만 · 참여일자는 3단계에 채워지는 값이라 보지 않는다).
 * @returns {Promise<{ok:boolean, mismatches:number[]}>}
 */
async function verifyRowsMatchPool({ db, sheetId, tabName, planRows = [] } = {}) {
  const { RECEIPT_POOL_HEADER } = require('../utils/worktablePlan');
  const { rows } = await (db || _pool()).query(
    `SELECT seq, option_text, row_json FROM campaign_participants
      WHERE sheet_id = $1 AND tab_name = $2 AND seq = ANY($3::int[])`,
    [sheetId, tabName, planRows.map(r => r.seq)]);
  const bySeq = new Map(rows.map(r => [Number(r.seq), r]));
  const t = v => String(v == null ? '' : v).trim();
  const mismatches = [];
  for (const pr of planRows) {
    const cur = bySeq.get(Number(pr.seq));
    const rj = (cur && cur.row_json && typeof cur.row_json === 'object') ? cur.row_json : {};
    const pj = pr.rowJson || {};
    const same = cur && t(cur.option_text) === t(pr.optionText).slice(0, 200) && t(rj[RECEIPT_POOL_HEADER]) === t(pj[RECEIPT_POOL_HEADER]);
    if (!same) mismatches.push(Number(pr.seq));
  }
  return { ok: mismatches.length === 0, mismatches };
}

/**
 * ★ 묶음 복구 — 작업표 줄은 깔렸는데 묶음 저장만 실패한 영수증 탭을 **재접수**로 되살린다.
 *   지금 오더 값으로 계획을 다시 만들고(같은 오더 = 같은 묶음), 깔린 줄과 줄마다 같을 때만 저장한다(fail-closed).
 */
async function repairPoolIfMissing({ workOrder, sheetId, tabName, by = 'admin' } = {}) {
  const q = _pool();
  const { rows: have } = await q.query('SELECT 1 FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2 LIMIT 1', [sheetId, tabName]);
  if (have.length) return { ok: true, repaired: false, reason: 'present' };
  const { createSheetlessWorktable } = require('./sheetlessAccept.service');
  const made = await createSheetlessWorktable({ workOrder, tabName, by });
  if (!made.ok || !Array.isArray(made.receiptPoolSlots) || !made.receiptPoolSlots.length) {
    return { ok: false, repaired: false, reason: 'plan_failed', error: made.error || '영수증 묶음 계획을 만들 수 없습니다.' };
  }
  if (made.sheetId !== sheetId) return { ok: false, repaired: false, reason: 'sheet_mismatch', error: '작업표 위치가 오더와 다릅니다.' };
  const v = await verifyRowsMatchPool({ db: q, sheetId, tabName, planRows: made.rows });
  if (!v.ok) {
    return { ok: false, repaired: false, reason: 'rows_mismatch',
      error: `작업표 줄 ${v.mismatches.length}개가 지금 오더로 만든 영수증 묶음과 달라 다시 깔 수 없습니다(줄 ${v.mismatches.slice(0, 5).join(', ')}).` };
  }
  const r = await insertPool({ workOrderId: workOrder.id, sheetId, tabName, slots: made.receiptPoolSlots, by: `reaccept:${by}` });
  logger.info(`[receiptPool] 영수증 묶음 복구 ${r.inserted}/${made.receiptPoolSlots.length}장 tab=${tabName}`);
  return { ok: true, repaired: true, inserted: r.inserted };
}

/**
 * 영수증 사진 내보내기(직원·인트라넷 통로 공용) — 드라이브에서 받아 **사진일 때만** 보낸다.
 * ★ 캐시 금지(private, no-store) · 구글 썸네일로 돌리지 않는다(비공개 파일 — 돌리면 주소가 새로 생긴다).
 */
async function sendReceiptImage(res, fileId) {
  const drive = require('./drive.service');
  let f;
  try { f = await drive.downloadFile(fileId); } catch (e) {
    logger.warn(`[receiptPool] 영수증 사진 읽기 실패: ${e.message}`);
    res.set('Cache-Control', 'no-store');
    return res.status(502).json({ ok: false, error: '영수증 사진을 불러오지 못했습니다. 잠시 뒤 다시 시도해 주세요.' });
  }
  if (!/^image\//i.test(String(f && f.mimeType || ''))) {
    res.set('Cache-Control', 'no-store');
    return res.status(404).send('not found');
  }
  res.set('Content-Type', f.mimeType);
  res.set('Cache-Control', 'private, no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  return res.send(f.buffer);
}

/* ═══ ★★ 결정 434 — 3단계: 참여 = 안 쓴 영수증 한 장 배정 (migration 232) ═══
   영수증이 비었는지 판정은 **이 SQL 조각 하나**(`receiptTakenSql`)다 — 배정(pickReceiptInTx)·남은 영수증 수(공고 카드·정원)가 함께 쓴다.
     쓴 영수증 = ㉮ 그 영수증으로 리뷰를 낸 적 있음(reviewed_at) 또는 ㉯ 살아 있는 신청(제출 확정 · 유예 안의 홀드)이 쥐고 있음.
   ★★ 「되돌리기」 쓰기가 따로 없다 — 신청 표가 단일 출처라, 신청이 취소·만료·줄 삭제로 살아 있지 않게 되는 순간
     (campaignHoldChainSites ① 표의 모든 status 변경 자리) 영수증이 저절로 다음 참여자에게 돌아간다(예약 228 과 같은 방식).
     리뷰를 이미 낸 영수증은 ㉮ 때문에 돌아가지 않는다(사용자 확정 2026-11-27). */

/** SQL 조각 — 이 영수증(alias)이 쓰였다(리뷰 냄 · 또는 살아 있는 신청이 쥠). graceParam = 홀드 유예 초 자리 번호. */
function receiptTakenSql(alias, graceParam) {
  return `(${alias}.reviewed_at IS NOT NULL
           OR EXISTS (SELECT 1 FROM campaign_applications ca
                       WHERE ca.receipt_pool_id = ${alias}.id
                         AND (ca.status = 'submitted'
                              OR (ca.status = 'applied' AND (ca.expires_at IS NULL OR ca.expires_at > NOW() - make_interval(secs => ${graceParam}))))))`;
}

/** 탭의 남은 영수증 — { total(취소 제외), free(아직 아무에게도 안 간 장) }. */
async function freeCountsForTab(db, sheetId, tabName) {
  const grace = require('./campaignHold.service').HOLD_GRACE_SEC;
  const { rows } = await (db || _pool()).query(
    `SELECT COUNT(*) FILTER (WHERE p.status <> 'cancelled')::int AS total,
            COUNT(*) FILTER (WHERE p.status = 'open' AND p.seq IS NOT NULL AND p.problem_at IS NULL AND NOT ${receiptTakenSql('p', '$3')})::int AS free
       FROM receipt_pool p WHERE p.sheet_id = $1 AND p.tab_name = $2`, [sheetId, tabName, grace]);
  return { total: Number(rows[0] ? rows[0].total : 0), free: Number(rows[0] ? rows[0].free : 0) };
}

/**
 * 공고별 남은 영수증 — Map(campaignId → { free, total }). 영수증 탭에 연결된 공고만 싣는다.
 * ★ 공고 정원의 단일 출처 재료 — `campaignState.fetchCampaignCounts` 가 맨 뒤에서 `counts.receiptFree` 로 싣는다.
 * ★ 실패 = null(덮지 않음 — 표시는 종전). 실제 참여는 배정(`pickReceiptInTx`)이 fail-closed 로 다시 막는다.
 */
async function loadFreeByCampaign(db, campaignIds) {
  const ids = (campaignIds || []).filter(Boolean).map(String);
  if (!ids.length) return new Map();
  const q = db || _pool();
  let sp = false;
  try {
    if (_inTx(db)) { try { await q.query('SAVEPOINT receipt_free'); sp = true; } catch (_) { sp = false; } }
    const grace = require('./campaignHold.service').HOLD_GRACE_SEC;
    const { rows } = await q.query(
      `SELECT rc.id::text AS campaign_id,
              COUNT(*) FILTER (WHERE p.status <> 'cancelled')::int AS total,
              COUNT(*) FILTER (WHERE p.status = 'open' AND p.seq IS NOT NULL AND p.problem_at IS NULL AND NOT ${receiptTakenSql('p', '$2')})::int AS free
         FROM recruit_campaigns rc
         JOIN receipt_pool p ON p.sheet_id = rc.linked_sheet_id AND p.tab_name = rc.linked_tab_name
        WHERE rc.id::text = ANY($1::text[])
        GROUP BY 1`, [ids, grace]);
    if (sp) await q.query('RELEASE SAVEPOINT receipt_free');
    const out = new Map();
    for (const r of rows) out.set(String(r.campaign_id), { free: Number(r.free) || 0, total: Number(r.total) || 0 });
    return out;
  } catch (e) {
    if (sp) await q.query('ROLLBACK TO SAVEPOINT receipt_free').catch(() => {});
    logger.warn(`[receiptPool] 남은 영수증 조회 실패(표시는 종전 · 참여는 배정이 막는다): ${e.message}`);
    return null;
  }
}

/* ═══ ★★ 결정 485 — 참여 일정(receipt.schedule): 그날 참여 한도 ═══
   일정은 오더 계약(`work_orders.product_options_json[0].receipt.schedule`)에만 있다 — 참여일자 칸·작업표·날짜별 계획은 **읽지 않는다**(결정 434 완화 금지가 막던 사고 — 아래 결정 문서).
   그날 참여 수 = 영수증 표의 참여일(`joined_date` · 참여 순간 같은 트랜잭션에서 새긴 값) 이 그날이고 **지금 살아 있는**(`receiptTakenSql`) 영수증의 수.
   → 리뷰 전 취소·만료로 영수증이 돌아오면 그날 칸도 같이 돌아온다(영수증 표·신청 표가 단일 출처 — 새 쓰기 0). */

/** 날짜별 참여 수 — Map(오더 번호 → { 'YYYY-MM-DD': 수 }) · 참여일이 upToYmd 이하인 것만. 실패는 던진다(호출부가 방향을 정한다). */
async function scheduleTakenByDate(db, workOrderIds, upToYmd) {
  const ids = [...new Set((workOrderIds || []).filter(Boolean).map(String))];
  const out = new Map(ids.map(id => [id, {}]));
  if (!ids.length) return out;
  const grace = require('./campaignHold.service').HOLD_GRACE_SEC;
  const { rows } = await (db || _pool()).query(
    `SELECT p.work_order_id::text AS wid, to_char(p.joined_date, 'YYYY-MM-DD') AS d, COUNT(*)::int AS n
       FROM receipt_pool p
      WHERE p.work_order_id::text = ANY($1::text[]) AND p.status <> 'cancelled'
        AND p.joined_date IS NOT NULL AND p.joined_date <= $2::date
        AND ${receiptTakenSql('p', '$3')}
      GROUP BY 1, 2`, [ids, upToYmd, grace]);
  for (const r of rows) { const m = out.get(String(r.wid)); if (m) m[String(r.d)] = Number(r.n) || 0; }
  return out;
}

/**
 * 공고별 참여 일정 재료 — Map(campaignId → null | { unknown:true } | { list, today, takenToday, takenByDate }).
 *   · null(값) = 일정 없음(키 없음·빈 배열) = 종전 동작 · { unknown:true } = 일정이 있어야 하는데 못 읽음(모양 오류·오더 못 찾음) → 상태 엔진이 **닫는다**(fail-closed)
 *   · 맵 자체가 null = 조회 실패 → 호출부가 영수증 공고 전부를 unknown 으로 둔다(fail-closed).
 * ★ 영수증 탭에 연결된 공고 id 만 넘긴다(fetchCampaignCounts 가 영수증 재료가 실린 공고만 부른다).
 */
async function loadScheduleByCampaign(db, campaignIds, now = new Date()) {
  const ids = (campaignIds || []).filter(Boolean).map(String);
  if (!ids.length) return new Map();
  const q = db || _pool();
  let sp = false;
  try {
    if (_inTx(db)) { try { await q.query('SAVEPOINT receipt_schedule'); sp = true; } catch (_) { sp = false; } }
    const { normalizeSchedule, readScheduleRaw } = require('../utils/receiptSchedule');
    const { rows } = await q.query(
      `SELECT DISTINCT ON (rc.id) rc.id::text AS campaign_id, p.work_order_id::text AS wid, wo.product_options_json AS poj, (wo.id IS NOT NULL) AS wo_found
         FROM recruit_campaigns rc
         JOIN receipt_pool p ON p.sheet_id = rc.linked_sheet_id AND p.tab_name = rc.linked_tab_name
         LEFT JOIN work_orders wo ON wo.id::text = p.work_order_id::text
        WHERE rc.id::text = ANY($1::text[])
        ORDER BY rc.id, p.pool_seq`, [ids]);
    const today = _kstToday(now);
    const out = new Map();
    const need = [];
    for (const r of rows) {
      if (!r.wo_found) { out.set(String(r.campaign_id), { unknown: true }); continue; }
      const raw = readScheduleRaw(r.poj);
      if (!raw.found || raw.raw === undefined) { out.set(String(r.campaign_id), null); continue; }
      const sc = normalizeSchedule(raw.raw);
      if (sc.blockers.length) { out.set(String(r.campaign_id), { unknown: true }); continue; }
      if (!sc.list.length) { out.set(String(r.campaign_id), null); continue; }
      out.set(String(r.campaign_id), { list: sc.list, today, takenToday: 0, takenByDate: {}, _wid: String(r.wid) });
      need.push(String(r.wid));
    }
    if (need.length) {
      const taken = await scheduleTakenByDate(q, need, today);
      for (const [cid, v] of out) {
        if (!v || v.unknown) continue;
        const m = taken.get(v._wid) || {};
        v.takenByDate = m; v.takenToday = Number(m[today]) || 0; delete v._wid;
      }
    }
    if (sp) await q.query('RELEASE SAVEPOINT receipt_schedule');
    return out;
  } catch (e) {
    if (sp) await q.query('ROLLBACK TO SAVEPOINT receipt_schedule').catch(() => {});
    logger.warn(`[receiptPool] 참여 일정 조회 실패 — 영수증 공고를 닫아 둠(fail-closed · 다시 조회하면 열림): ${e.message}`);
    return null;
  }
}

/**
 * ★ 오더 하나의 일정 스냅숏 — 공유 상태 응답(인트라넷 수정 창)·관리자 공고 상세가 읽는다.
 *   { schedule:[{date,count}], schedule_today:'YYYY-MM-DD'(서버 한국 오늘), schedule_taken:{날짜:수}(오늘·지난 날만),
 *     schedule_carry:[{date,count,taken}](결정 538 — 모자란 건수를 이어받는 날들 · 지난 날 + 오늘·앞날 예상), schedule_total:총 건수, schedule_left:아직 못 채운 건수 }
 *   일정 없음 = null · 일정은 읽었는데 참여 수를 못 읽음 = taken·today·carry·total·left 칸 없음(「모른다」를 0 으로 꾸미지 않는다 — 인트라넷은 잠금 표시 없이 서버 409 에 맡긴다).
 *   이어받기 스위치(RECEIPT_CARRY=0)·계산 오류 = carry·total·left 칸 없음(응답은 종전 그대로). 계산은 utils/receiptSchedule.carryPlan 한 곳.
 */
async function scheduleSnapshotForWorkOrder(db, woRow, now = new Date()) {
  try {
    const { normalizeSchedule, readScheduleRaw } = require('../utils/receiptSchedule');
    const raw = readScheduleRaw(woRow && woRow.product_options_json);
    if (!raw.found || raw.raw === undefined) return null;
    const sc = normalizeSchedule(raw.raw);
    if (sc.blockers.length || !sc.list.length) return sc.blockers.length ? null : { schedule: [] };
    const today = _kstToday(now);
    let taken = null;
    try { taken = (await scheduleTakenByDate(db, [woRow.id], today)).get(String(woRow.id)) || {}; }
    catch (e) { logger.warn(`[receiptPool] 일정 참여 수 조회 실패 — 칸을 싣지 않는다(인트라넷은 서버 409 에 맡김): ${e.message}`); }
    const plan = taken ? require('../utils/receiptSchedule').carryPlanSafe(sc.list, taken, today) : null;
    return {
      schedule: sc.list,
      ...(taken ? { schedule_today: today, schedule_taken: taken } : {}),
      ...(plan ? { schedule_carry: plan.days.map(x => ({ date: x.date, count: x.count, taken: x.taken })), schedule_total: plan.total, schedule_left: plan.left } : {}),
    };
  } catch (e) {
    logger.warn(`[receiptPool] 일정 스냅숏 실패 — 칸을 싣지 않는다: ${e.message}`);
    return null;
  }
}

/**
 * ★ 수정 트랜잭션 안에서 「오늘 참여 수」를 **잠근 뒤** 다시 읽는다(사용자 확정 Q5 — 참여 트랜잭션과 경합 없게).
 *   순서: [호출부: 공고 행들(L1) → 오더 행] → 탭 잠금(sheetless_worktable · 영수증 덧붙이기와 같은 키) → **참여가 쥐는 탭 잠금(`camp_tab_daily`)** → 읽기.
 *   참여는 공고 행 → … → camp_tab_daily 순서로 쥐므로 같은 방향(순환 없음) — 이 안에서 읽은 값은 그 순간 이후 새 참여가 끼어들 수 없다(공고 행 잠금 + 탭 잠금).
 * @returns {{ today:string, takenByDate:object }}  못 읽으면 던진다(호출부가 ROLLBACK · 409 unreadable)
 */
async function lockedScheduleTakenInTx(client, { workOrderId, now = new Date() } = {}) {
  const wid = String(workOrderId || '');
  const { rows: tabs } = await client.query('SELECT sheet_id, tab_name FROM receipt_pool WHERE work_order_id::text = $1 ORDER BY pool_seq LIMIT 1', [wid]);
  const today = _kstToday(now);
  if (!tabs.length) return { today, takenByDate: {} };   // 접수 전(묶음 없음) — 참여가 있을 수 없다
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`sheetless_worktable:${tabs[0].sheet_id}:${tabs[0].tab_name}`]);
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('camp_tab_daily:' || $1::text), hashtext($2::text))`, [tabs[0].sheet_id, tabs[0].tab_name]);
  const m = await scheduleTakenByDate(client, [wid], today);
  return { today, takenByDate: m.get(wid) || {} };
}

/**
 * 안 쓴 영수증 한 장을 고른다(영수증 번호 앞부터).
 * ★ 반드시 신청 트랜잭션 안·작업표 잠금(`camp_tab_daily`) 뒤에서 부른다. 고른 줄은 `FOR UPDATE SKIP LOCKED` —
 *   다른 트랜잭션이 막 쥔 장은 건너뛰고 다음 장을 본다. 마지막 장을 둘이 노리면 하나만 받는다(뒤에는 부분 유일 색인 232 이 받친다).
 * ★ 마감이 지났는데 아직 스윕이 정리하지 않은 홀드는 먼저 정리한다(부분 유일 색인이 그 신청을 살아 있다고 본다).
 * ★ 결정 533 — 문제 영수증(`problem_at`)은 고르지 않는다(배정의 단일 출처가 여기라 새 참여 · 바꾸기 모두 같은 규칙). `receiptTakenSql` 은 건드리지 않는다
 *   (문제 영수증은 「간」 영수증이 아니라서 인트라넷이 그대로 뺄 수 있다 — 444).
 * ★ `emptyRowOnly` = 바꾸기만 켠다: 그 영수증의 작업표 줄이 살아 있고 비어 있을 때만(줄 맞바꾸기가 남의 주문을 옮기지 않게).
 */
async function pickReceiptInTx(client, { sheetId, tabName, graceSec, emptyRowOnly = false } = {}) {
  if (!client || !sheetId || !tabName) return null;
  if (graceSec == null) graceSec = require('./campaignHold.service').HOLD_GRACE_SEC;
  await client.query(
    `UPDATE campaign_applications ca SET status = 'expired'
       FROM receipt_pool p
      WHERE ca.receipt_pool_id = p.id AND p.sheet_id = $1 AND p.tab_name = $2
        AND ca.status = 'applied' AND ca.expires_at <= NOW() - make_interval(secs => $3)`,
    [sheetId, tabName, graceSec]);
  const { rows } = await client.query(
    `SELECT p.id, p.work_order_id, p.seq, p.pool_seq
       FROM receipt_pool p
      WHERE p.sheet_id = $1 AND p.tab_name = $2 AND p.status = 'open' AND p.seq IS NOT NULL
        AND p.reviewed_at IS NULL
        AND p.problem_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM campaign_applications ca
                         WHERE ca.receipt_pool_id = p.id AND ca.status IN ('applied', 'submitted'))
        ${emptyRowOnly ? `AND EXISTS (SELECT 1 FROM campaign_participants cp
                         WHERE cp.sheet_id = p.sheet_id AND cp.tab_name = p.tab_name AND cp.seq = p.seq
                           AND cp.deleted_at IS NULL AND cp.order_submission_id IS NULL)` : ''}
      ORDER BY p.pool_seq
      LIMIT 1
      FOR UPDATE OF p SKIP LOCKED`, [sheetId, tabName]);
  return rows[0] ? { ...rows[0], id: Number(rows[0].id), seq: Number(rows[0].seq), pool_seq: Number(rows[0].pool_seq) } : null;
}

/** 오늘(KST) YYYY-MM-DD — 서버 시계(휴대폰 시계 안 씀 · 결정 415·422 와 같은 방향). */
function _kstToday(now = new Date()) { return require('./qnaSlots.service').kstDateStr(now); }

/** 참여일 → { joinedDate, joinedLabel, reviewDeadline, reviewDeadlineLabel } (달력 날 · 날짜 더하기 단일 출처 = bookingCalendar.reviewDeadlineOf). */
function joinDatesFor(joinYmd, days) {
  const { reviewDeadlineOf } = require('../utils/bookingCalendar');
  const j = reviewDeadlineOf(joinYmd, 0);
  const d = reviewDeadlineOf(joinYmd, days);
  if (!j || !d) return null;
  return { joinedDate: j.date, joinedLabel: j.label, reviewDeadline: d.date, reviewDeadlineLabel: d.label };
}

/**
 * 매장 안내(매장 이름·주소·네이버 플레이스 주소·리뷰 마감 N일) — 작업오더 계약(`receiptReviewSpecFromWorkOrder`) 단일 출처.
 * ★ 파일 번호는 싣지 않는다. 오더를 못 읽으면 null(호출부가 참여를 막는다 — fail-closed).
 */
async function placeInfoForTab(db, sheetId, tabName) {
  const { rows } = await (db || _pool()).query(
    `SELECT wo.id, wo.work_kind, wo.workboard_schema_version, wo.recruit_count, wo.pay_amount, wo.product_url, wo.product_options_json, wo.review_fee
       FROM receipt_pool p JOIN work_orders wo ON wo.id::text = p.work_order_id::text
      WHERE p.sheet_id = $1 AND p.tab_name = $2 ORDER BY p.pool_seq LIMIT 1`, [sheetId, tabName]);
  if (!rows.length) return null;
  return _placeFromWorkOrderRow(rows[0]);
}

/** 오더 한 줄 → 매장 안내(placeInfoForTab · payoutInfoForTabs 가 같은 변환을 탄다 — 사본 0). 계약을 못 읽으면 null. */
function _placeFromWorkOrderRow(row) {
  const { spec } = require('../utils/receiptPool').receiptReviewSpecFromWorkOrder(row);
  if (!spec) return null;
  return { placeName: spec.placeName, placeAddress: spec.placeAddress, placeUrl: spec.placeUrl, reviewDeadlineDays: spec.reviewDeadlineDays };
}

/**
 * ★ 결정 437(5단계 입금) — 여러 작업의 영수증 안내를 한 번에. 영수증리뷰 입금 판정(`payment.receiptPayoutOf`)의 재료.
 * 고르는 오더 = placeInfoForTab 과 같다(그 탭 묶음 중 영수증 번호가 가장 작은 줄의 오더 · 같은 변환).
 * @param {Array<{sheetId,tabName}>} pairs
 * @returns {Promise<Map<string,{place:object|null, seatSeqs:Set<number>}>|null>}
 *   키 `시트||탭` · 영수증 묶음이 있는 작업만 키가 생긴다(오더 계약을 못 읽으면 place null) ·
 *   seatSeqs = 그 탭 영수증 자리의 작업표 줄 번호(receipt_pool.seq · 취소된 자리·줄 없는 자리 제외) ·
 *   ★ 조회 실패 = null(호출부가 영수증 줄을 「확인 필요」로 보류한다 — fail-closed · 경고 로그).
 */
async function payoutInfoForTabs(db, pairs = []) {
  const uniq = [...new Map((pairs || []).filter(p => p && p.sheetId && p.tabName)
    .map(p => [String(p.sheetId) + '||' + String(p.tabName), { sheetId: String(p.sheetId), tabName: String(p.tabName) }])).values()];
  const out = new Map();
  if (!uniq.length) return out;
  try {
    const { rows } = await (db || _pool()).query(
      `/* receipt_payout_seats */
       SELECT p.sheet_id AS "sheetId", p.tab_name AS "tabName", p.seq, p.status, p.pool_seq AS "poolSeq",
              wo.id, wo.work_kind, wo.workboard_schema_version, wo.recruit_count, wo.pay_amount, wo.product_url, wo.product_options_json, wo.review_fee
         FROM receipt_pool p JOIN work_orders wo ON wo.id::text = p.work_order_id::text
         JOIN jsonb_to_recordset($1::jsonb) AS x("sheetId" text, "tabName" text) ON x."sheetId" = p.sheet_id AND x."tabName" = p.tab_name
        ORDER BY p.sheet_id, p.tab_name, p.pool_seq`, [JSON.stringify(uniq)]);
    for (const r of rows) {
      if (!r || !r.sheetId || !r.tabName) continue;
      const key = r.sheetId + '||' + r.tabName;
      let e = out.get(key);
      if (!e) { e = { place: _placeFromWorkOrderRow(r), seatSeqs: new Set() }; out.set(key, e); }   // 첫 줄(영수증 번호가 가장 작은 줄)의 오더 = placeInfoForTab 과 같다
      if (r.seq != null && String(r.status) !== 'cancelled' && Number.isInteger(Number(r.seq))) e.seatSeqs.add(Number(r.seq));
    }
    return out;
  } catch (e) {
    logger.warn('[receiptPool] 영수증 자리 묶음 조회 실패(영수증리뷰 입금은 확인 필요로 보류): ' + e.message);
    return null;
  }
}

/**
 * 신청 트랜잭션 안에서 영수증 한 장을 이 신청에 묶는다 — 고르기 · 신청 행에 새기기 · 참여일·리뷰마감일 새기기(같은 트랜잭션).
 * @returns {Promise<{ok:true, pool, dates}|{ok:false, reason:'receipt_sold_out'|'receipt_place_unknown'}>}
 *   ★ 못 고르면·오더 계약을 못 읽으면 묶지 않는다(fail-closed — 영수증 없는 참여는 할 일이 없다).
 */
async function bindReceiptForApply(client, { sheetId, tabName, applicationId, now = new Date() } = {}) {
  if (!sheetId || !tabName || !applicationId) return { ok: false, reason: 'receipt_sold_out' };
  const place = await placeInfoForTab(client, sheetId, tabName);
  if (!place) return { ok: false, reason: 'receipt_place_unknown' };
  const picked = await pickReceiptInTx(client, { sheetId, tabName });
  if (!picked) return { ok: false, reason: 'receipt_sold_out' };
  const dates = joinDatesFor(_kstToday(now), place.reviewDeadlineDays);
  if (!dates) return { ok: false, reason: 'receipt_place_unknown' };
  // 새기기 — 그 사이 다른 신청이 같은 장을 쥐었으면 0줄(조건) · 진짜 동시면 부분 유일 색인이 23505 로 막는다.
  //   ★ 둘 다 「마감」으로 접는다 — 호출부(신청)가 곧바로 ROLLBACK 하므로 깨진 트랜잭션을 이어 쓰지 않는다(SAVEPOINT 불필요).
  let upd;
  try {
    upd = await client.query(
      `UPDATE campaign_applications SET receipt_pool_id = $2
        WHERE id = $1
          AND NOT EXISTS (SELECT 1 FROM campaign_applications o
                           WHERE o.receipt_pool_id = $2 AND o.id <> $1 AND o.status IN ('applied', 'submitted'))`,
      [applicationId, picked.id]);
  } catch (e) {
    if (e && e.code === '23505') return { ok: false, reason: 'receipt_sold_out' };   // 부분 유일 색인 — 같은 장을 다른 신청이 먼저 쥠
    throw e;
  }
  if (!upd || !(upd.rowCount > 0)) return { ok: false, reason: 'receipt_sold_out' };
  await client.query(
    `UPDATE receipt_pool SET joined_date = $2::date, review_deadline = $3::date, updated_at = NOW() WHERE id = $1`,
    [picked.id, dates.joinedDate, dates.reviewDeadline]);
  return { ok: true, pool: picked, dates, place };
}

/** 신청에 배정된 영수증(없으면 null). 참여 상세·참여 확정·영수증 보기 통로가 읽는다. ★ file_id 는 서버 안에서만 쓴다(응답에 싣지 말 것). */
async function poolForApplication(db, applicationId) {
  const { rows } = await (db || _pool()).query(
    `SELECT p.id, p.work_order_id, p.sheet_id, p.tab_name, p.seq, p.pool_seq, p.file_id, p.status,
            to_char(p.joined_date, 'YYYY-MM-DD') AS joined_date, to_char(p.review_deadline, 'YYYY-MM-DD') AS review_deadline,
            p.reviewed_at
       FROM campaign_applications ca JOIN receipt_pool p ON p.id = ca.receipt_pool_id
      WHERE ca.id = $1 LIMIT 1`, [Number(applicationId) || 0]);
  return rows[0] ? { ...rows[0], id: Number(rows[0].id), seq: rows[0].seq == null ? null : Number(rows[0].seq) } : null;
}

/**
 * 참여 전 공고 상세의 영수증리뷰 안내 — 매장 이름·주소·리뷰 기한 + 남은 영수증 수. 영수증 탭이 아니면 null.
 * ★ 네이버 플레이스 주소·영수증 사진(파일 번호)은 **참여 후**에만(결정 041 · 431 공개 칸 허용목록 밖).
 */
async function receiptPublicView(db, camp) {
  if (!camp || !camp.linked_sheet_id || !camp.linked_tab_name) return null;
  const c = await freeCountsForTab(db, camp.linked_sheet_id, camp.linked_tab_name);
  if (!c.total) return null;
  const place = await placeInfoForTab(db, camp.linked_sheet_id, camp.linked_tab_name);
  return {
    placeName: place ? place.placeName : '', placeAddress: place ? place.placeAddress : '',
    reviewDeadlineDays: place ? place.reviewDeadlineDays : null,
    placeKnown: !!place, total: c.total, free: c.free,
  };
}

/** 참여 상세(work-detail)의 영수증 칸 — 할 일·마감만(작업표 위치·파일 번호 없음). 마감 안내 = bookingSlots.reviewerDeadlineView 하나(결정 422). */
function reviewerSeatView(poolRow, place, now = new Date()) {
  if (!poolRow) return null;
  const dl = require('./bookingSlots.service').reviewerDeadlineView(poolRow.review_deadline || null, now);
  const view = {
    receiptNo: Number(poolRow.pool_seq) || null,
    joinedDate: poolRow.joined_date || null,
    reviewDeadline: dl.reviewDeadline, reviewDeadlineState: dl.reviewDeadlineState, reviewDeadlineNotice: dl.reviewDeadlineNotice,
    place: place ? { placeName: place.placeName, placeAddress: place.placeAddress, placeUrl: place.placeUrl, reviewDeadlineDays: place.reviewDeadlineDays } : null,
  };
  /* ★ 결정 532 — 참여 당일 제출(오더의 리뷰 마감 일수 === 0). 명시된 0 일 때만 키를 더한다(3일·5일·칸 없음 = 응답 모양 그대로).
     화면은 날짜 대신 「오늘 안에 리뷰를 써서 제출해 주세요」를 그리고, 다음날 0시(KST)부터 「마감 지남」을 보인다(제출은 계속 받는다). */
  if (place && place.reviewDeadlineDays === 0) {
    view.reviewSameDay = true;
    view.reviewDeadlineNotice = require('../utils/bookingCalendar').sameDayDeadlineNotice(dl.reviewDeadlineState);
  }
  return view;
}

/**
 * ★★ 결정 434(PR #1897 리뷰 ①) — 「이 영수증으로 리뷰를 냈다」(receipt_pool.reviewed_at)를 새기는 **단일 출처**.
 *   그 뒤 신청이 취소되거나 담당자가 줄을 지워 영수증이 보충 줄로 옮겨 가도 다시 주지 않는 근거(receiptTakenSql ㉮ · pickReceiptInTx).
 * ★ 부르는 곳 = 리뷰 완료를 쓰는 **모든** 트랜잭션 안(커밋과 함께 굳고, 완료가 되돌려지면 같이 되돌려진다):
 *     ㉠ 무시트 상태 칸 「리뷰제출」 기록 단일 실행부 `sheetlessStatus._writeCellAndRebuild(kind='submit')`
 *        = 리뷰어 리뷰 캡처 제출 · 담당자 [리뷰제출일 기록] · 동시진행 묶음 완료
 *     ㉡ 그 실행부를 거치지 않는 담당자 [수동 리뷰제출] `trackB.manualWorkdeskReviewSubmitInTx`
 *     ㉢ 받침 — 담당자 [줄 삭제]가 리뷰 낸 줄의 영수증을 보충 줄로 옮기기 직전(`trackB._hideParticipantInTx` — 영수증이 줄을 옮기는 유일한 곳)
 * ★ 영수증 줄이 아니면 0줄(다른 종류 작업 쓰기 0). 트랜잭션 안이면 SAVEPOINT 로 격리 — 실패해도 리뷰 완료를 되돌리지 않는다
 *   (경고만 · 그 사이에는 제출 확정 신청이 영수증을 쥐고 있고, 줄을 지울 때 ㉢ 받침이 다시 새긴다).
 * @returns {Promise<number>} 새긴 줄 수(0 = 영수증 줄 아님 · 이미 새김 · 실패)
 */
async function markReceiptReviewedInTx(client, { sheetId, tabName, rowIndex } = {}) {
  const n = parseInt(rowIndex, 10);
  if (!sheetId || !tabName || !Number.isInteger(n)) return 0;
  const q = client || _pool();
  const sp = _inTx(client);
  try {
    if (sp) await q.query('SAVEPOINT receipt_reviewed');
    const r = await q.query(
      `UPDATE receipt_pool SET reviewed_at = NOW(), updated_at = NOW()
        WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3 AND reviewed_at IS NULL`, [sheetId, tabName, n]);
    if (sp) await q.query('RELEASE SAVEPOINT receipt_reviewed');
    return (r && r.rowCount) || 0;
  } catch (e) {
    if (sp) {
      try { await q.query('ROLLBACK TO SAVEPOINT receipt_reviewed'); await q.query('RELEASE SAVEPOINT receipt_reviewed'); } catch (_) { /* 바깥 트랜잭션이 정리한다 */ }
    }
    logger.warn(`[receiptPool] 리뷰 낸 영수증 표시 실패(리뷰 완료는 그대로 · 줄 삭제 때 다시 새김) tab=${tabName} seq=${n}: ${e.message}`);
    return 0;
  }
}

/** 옛 이름(시험·호출 호환) — 같은 실행부(`markReceiptReviewedInTx`)로만 간다. */
async function markReviewedRow(db, sheetId, tabName, seq) {
  return markReceiptReviewedInTx(db, { sheetId, tabName, rowIndex: seq });
}


/* ═══ ★★★ 결정 444 — 6단계(b): 접수 뒤 영수증 덧붙이기 · 「아직 안 간 영수증 빼기」 실행 ═══
   한 요청 = 한 트랜잭션(호출부 `order.routes._sourceUpdateWithManagerRepair` 의 `beforeUpdate` 훅 안 — 원본 오더 행 잠금 뒤 · 오더 UPDATE 앞).
   ★ 빼기 = 줄 삭제가 아니라 `receipt_pool.status = 'cancelled'`(마이그레이션 0 · 이 파일의 모든 읽기가 이미 cancelled 를 뺀다) — 영수증 번호(pool_seq)·작업표 줄 번호는
     다시 매기지 않고 다시 쓰지도 않는다(덧붙이기 = 취소분 포함 최댓값 + 1). 같은 사진(file_id)은 다시 붙일 수 없다(uq_receipt_pool_file · 되살리기 없음).
   ★ 잠금 순서(결정 439 · 지시서 4.4): [호출부: L1 → 오더 행] → 탭 잠금 → 빼는 줄 `FOR UPDATE`(pool_seq 오름차순 · SKIP 없음) → **별도 문장**으로 receiptTakenSql 재확인
     → 작업표 줄(`trackB._hideParticipantInTx` = 결정 439 줄 삭제 실행부 · 보충 줄 없음) → [호출부: 공고 총원 동기화]. 참여 배정(pickReceiptInTx)은 같은 줄을 SKIP LOCKED 로 지나가므로 둘이 기다림 순환을 만들 수 없다.
   ★ 「간 영수증」 판정은 `receiptTakenSql` 하나(홀드 유예 포함) — 사본 판정 금지. 호출자가 준 「안 간 영수증」 목록은 후보일 뿐 믿지 않는다. */
class ReceiptEditError extends Error {
  constructor(code, message, status = 409, extra = {}) { super(message); this.name = 'ReceiptEditError'; this.code = code; this.status = status; this.extra = extra; this.receiptEdit = true; }
}

/**
 * ★ 인트라넷 원본 수정 창이 「이미 리뷰어에게 간 영수증」을 알아보게 하는 영수증별 상태 — `/intake/source/:id/shared` 가 싣는다.
 *   [{ file_id, taken }] (영수증 번호 순 · 빠진(cancelled) 영수증 제외). `taken` = receiptTakenSql 그대로(리뷰 냄 · 제출 확정 신청 · 유예 안 홀드).
 *   ★ 판정 사본 금지 — 빼기 실행부(`unassignedFileIds`)·남은 영수증 수와 같은 SQL 조각 하나. 표시는 편의일 뿐, 최종 문은 빼기 실행부(409).
 *   ★ 읽기만 한다 · 신청자·전화 등 개인정보는 읽지도 싣지도 않는다(파일 번호는 인트라넷이 이미 아는 값).
 *   ★ 실패 = null — 호출부가 칸을 싣지 않는다(「안 갔다」로 꾸미지 않는다 · 인트라넷은 종전처럼 ✕ 를 보이고 저장 때 리뷰웹이 막는다).
 */
async function receiptTakenStatusForWorkOrder(db, workOrderId) {
  try {
    const grace = require('./campaignHold.service').HOLD_GRACE_SEC;
    const { rows } = await (db || _pool()).query(
      `SELECT p.file_id, ${receiptTakenSql('p', '$2')} AS taken FROM receipt_pool p
        WHERE p.work_order_id = $1 AND p.status = 'open' ORDER BY p.pool_seq`, [String(workOrderId), grace]);
    return rows.map(r => ({ file_id: String(r.file_id), taken: r.taken === true }));
  } catch (e) {
    logger.warn(`[receiptPool] 영수증별 상태 조회 실패 — 칸을 싣지 않는다(인트라넷은 종전 그대로): ${e.message}`);
    return null;
  }
}

/**
 * ★ 결정 459 — 관리자 공고 수정 창이 영수증 칸을 그리는 재료: [{ no(= pool_seq · 영수증 번호), taken }] (빠진(cancelled) 영수증 제외 · 번호 순).
 *   ★ **파일 번호를 싣지 않는다**(번호로 가리킨다) · 판정 = `receiptTakenSql` 하나(위 상태 함수·빼기 실행부와 같은 SQL 조각 — 사본 금지).
 *   ★ 실패 = null — 호출부가 칸을 싣지 않고 화면은 「확인 못 함」(안 갔다로 꾸미지 않는다 · [영수증 반영] 잠금).
 */
async function receiptItemsForWorkOrder(db, workOrderId) {
  try {
    const grace = require('./campaignHold.service').HOLD_GRACE_SEC;
    const { rows } = await (db || _pool()).query(
      `SELECT p.pool_seq, ${receiptTakenSql('p', '$2')} AS taken FROM receipt_pool p
        WHERE p.work_order_id = $1 AND p.status = 'open' ORDER BY p.pool_seq`, [String(workOrderId), grace]);
    return rows.map(r => ({ no: Number(r.pool_seq), taken: r.taken === true }));
  } catch (e) {
    logger.warn(`[receiptPool] 관리자 창 영수증 목록 조회 실패 — 칸을 싣지 않는다(화면은 확인 못 함): ${e.message}`);
    return null;
  }
}

/** 영수증 번호(pool_seq) → 파일 번호 · 상태. 빠진 영수증도 상태로 돌려준다(재전송 멱등 판정). 실패 = null(호출부가 막는다). ★ 파일 번호는 서버 안에서만 쓰고 응답에 싣지 않는다. */
async function receiptFilesByNo(db, workOrderId) {
  try {
    const { rows } = await (db || _pool()).query(
      `SELECT pool_seq, file_id, status FROM receipt_pool WHERE work_order_id = $1 ORDER BY pool_seq`, [String(workOrderId)]);
    return rows.map(r => ({ no: Number(r.pool_seq), fileId: String(r.file_id), status: String(r.status) }));
  } catch (e) {
    logger.warn(`[receiptPool] 영수증 번호 조회 실패(fail-closed): ${e.message}`);
    return null;
  }
}

/** 이 오더의 「아직 아무에게도 안 간」 영수증 파일 번호(영수증 번호 순). 조회 실패 = null(호출부가 빼기를 잠근다 — fail-closed). ★ 후보일 뿐 — 빼기 실행부가 잠근 뒤 다시 확인한다. */
async function unassignedFileIds(db, workOrderId) {
  try {
    const grace = require('./campaignHold.service').HOLD_GRACE_SEC;
    const { rows } = await (db || _pool()).query(
      `SELECT p.file_id FROM receipt_pool p
        WHERE p.work_order_id = $1 AND p.status = 'open' AND NOT ${receiptTakenSql('p', '$2')}
        ORDER BY p.pool_seq`, [String(workOrderId), grace]);
    return rows.map(r => String(r.file_id));
  } catch (e) {
    logger.warn(`[receiptPool] 안 간 영수증 목록 조회 실패 — 빼기는 잠금(fail-closed): ${e.message}`);
    return null;
  }
}

/**
 * 덧붙이기·빼기를 **호출부의 트랜잭션 안에서** 실행한다(커밋·롤백은 호출부). 어느 곳에서 던져도 호출부가 통째로 되돌린다.
 * @param {object} client  트랜잭션 중인 연결(★ 이 안에서 다른 연결을 빌리지 않는다)
 * @param {object} p
 * @param {string} p.workOrderId
 * @param {Array<{fileId:string}>} [p.append]  덧붙일 사진(목록 순서대로)
 * @param {string[]} [p.removeFileIds]  뺄 사진 — 후보일 뿐, 여기서 잠근 뒤 다시 확인한다
 * @param {Map<string,{rowJson:object,optionText:string|null,startDate:string|null}>} [p.planRows]  덧붙이는 영수증의 작업표 줄 내용(접수 계획 함수가 만든 값 — 줄 하나 = 영수증 하나)
 * @param {number|null} p.expectedTotal  끝났을 때 cancelled 아닌 영수증 수(= 새 모집 인원) — 다르면 던진다(불변식)
 * @returns {Promise<{sheetId:string, tabName:string, appended:object[], removed:object[], total:number}>}
 */
async function applyReceiptEditInTx(client, { workOrderId, append = [], removeFileIds = [], planRows = null, expectedTotal = null, by = 'intake-source' } = {}) {
  const E = ReceiptEditError;
  const M = require('../utils/receiptPool').RECEIPT_EDIT_MESSAGES;
  const wid = String(workOrderId || '');
  const { rows: tabs } = await client.query('SELECT sheet_id, tab_name FROM receipt_pool WHERE work_order_id = $1 ORDER BY pool_seq LIMIT 1', [wid]);
  if (!tabs.length) throw new E('receipt_pool_missing', M.pool_missing);
  const sheetId = tabs[0].sheet_id, tabName = tabs[0].tab_name;
  // ① 탭 잠금 — 결정 439(줄 삭제·구매 기록·정원 보충과 같은 키 · 같은 자리). 호출부가 오더 행을 이미 잠갔다(오더 → 탭).
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`sheetless_worktable:${sheetId}:${tabName}`]);
  const grace = require('./campaignHold.service').HOLD_GRACE_SEC;

  // ② 같은 사진 다시 붙이기 금지(D2) — 한 번 뺀(cancelled) 줄도 uq_receipt_pool_file 이 쥔다.
  if (append.length) {
    const { rows: dup } = await client.query('SELECT file_id FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2 AND file_id = ANY($3::text[])', [sheetId, tabName, append.map(a => String(a.fileId))]);
    if (dup.length) throw new E('receipt_file_removed_before', M.file_removed_before);
  }

  // ③ 빼기 — 대상 줄 잠금(pool_seq 오름차순 · SKIP 없음) → 별도 문장으로 「간 영수증」 재확인 → cancelled 표시 → 작업표 줄 지우기(결정 439 실행부 · 보충 없음)
  const removed = [];
  if (removeFileIds.length) {
    const rmIds = [...new Set(removeFileIds.map(String))];
    const { rows: locked } = await client.query(
      `SELECT id, pool_seq, seq, file_id, status FROM receipt_pool
        WHERE sheet_id = $1 AND tab_name = $2 AND file_id = ANY($3::text[])
        ORDER BY pool_seq
        FOR UPDATE`, [sheetId, tabName, rmIds]);
    if (locked.length !== rmIds.length) throw new E('receipt_remove_assigned', M.remove_assigned);
    const { rows: busy } = await client.query(
      `SELECT p.id FROM receipt_pool p
        WHERE p.id = ANY($1::bigint[]) AND (p.status <> 'open' OR ${receiptTakenSql('p', '$2')})`, [locked.map(r => r.id), grace]);
    if (busy.length) throw new E('receipt_remove_assigned', M.remove_assigned);
    const up = await client.query(`UPDATE receipt_pool SET status = 'cancelled', updated_at = NOW() WHERE id = ANY($1::bigint[]) AND status = 'open'`, [locked.map(r => r.id)]);
    if ((up.rowCount || 0) !== locked.length) throw new E('receipt_remove_assigned', M.remove_assigned);
    const trackB = require('./trackB.service');
    for (const r of locked) {
      removed.push({ poolSeq: Number(r.pool_seq), seq: r.seq == null ? null : Number(r.seq), fileId: String(r.file_id) });
      if (r.seq == null) continue;
      const { rows: part } = await client.query(
        `SELECT id, order_submission_id, reviewer_name, recipient_name, phone8 FROM campaign_participants
          WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3 AND deleted_at IS NULL`, [sheetId, tabName, r.seq]);
      if (!part.length) continue;   // 줄이 이미 없다 — 지울 것이 없다
      const row = part[0];
      if (row.order_submission_id || String(row.reviewer_name || '').trim() || String(row.recipient_name || '').trim() || String(row.phone8 || '').trim()) throw new E('receipt_remove_assigned', M.remove_assigned);
      try {
        await trackB.hideParticipantInTx(client, { sheetId, tabName, rowId: row.id, by, requireNoReview: true, noReplenish: true });
      } catch (e) {
        if (e && e.name === 'HideRowError') throw new E('receipt_remove_assigned', M.remove_assigned, 409, { hide: e.code });
        throw e;
      }
    }
  }

  // ④ 덧붙이기 — 번호는 취소분까지 센 최댓값 + 1 · 줄 번호는 지운 줄·삭제 표식까지 센 최댓값 + 1(재사용 0)
  const appended = [];
  if (append.length) {
    const { RECEIPT_POOL_HEADER } = require('../utils/worktablePlan');
    const { receiptPoolLabel } = require('../utils/receiptPool');
    const participants = require('./participants.service');
    const { rows: mx } = await client.query('SELECT COALESCE(MAX(pool_seq), 0)::int AS max_pool, COALESCE(MAX(seq), 0)::int AS max_seq FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2', [sheetId, tabName]);
    const { rows: mk } = await client.query('SELECT COALESCE(MAX(seq), 0)::int AS m FROM workdesk_participant_deletions WHERE sheet_id = $1 AND tab_name = $2', [sheetId, tabName]);
    const { rows: tabRows } = await client.query(`SELECT tab_gid, row_json FROM campaign_participants WHERE sheet_id = $1 AND tab_name = $2 AND deleted_at IS NULL AND active = TRUE ORDER BY seq LIMIT 200`, [sheetId, tabName]);
    const headers = [];
    for (const tr of tabRows) for (const key of Object.keys(tr.row_json || {})) if (key && !headers.includes(key)) headers.push(key);
    const tabGid = (tabRows.find(tr => tr.tab_gid != null) || {}).tab_gid || null;
    const floor = Math.max(Number(mx[0].max_seq) || 0, Number(mk[0].m) || 0) + 1;
    let poolSeq = Number(mx[0].max_pool) || 0;
    const slots = [];
    for (const a of append) {
      poolSeq++;
      const plan = planRows && planRows.get(String(a.fileId));
      if (!plan) throw new E('receipt_plan_failed', M.plan_failed);
      const rowJson = {};
      headers.forEach(h => { rowJson[h] = ''; });
      for (const [k, v] of Object.entries(plan.rowJson || {})) if (!headers.length || headers.includes(k)) rowJson[k] = v == null ? '' : String(v);
      rowJson[RECEIPT_POOL_HEADER] = receiptPoolLabel(poolSeq);
      let seq = null;
      for (let attempt = 0; attempt < 5 && seq == null; attempt++) {
        const ins = await client.query(
          `INSERT INTO campaign_participants
             (sheet_id, tab_gid, tab_name, seq, start_date, row_json, option_text, source, updated_by, updated_at)
           SELECT $1, $2, $3, GREATEST(COALESCE(MAX(seq) FILTER (WHERE seq < ${participants.MANUAL_SEQ_BASE}), 0) + 1, $7::int), $4, $5::jsonb, $6, 'worktable', $8, NOW()
             FROM campaign_participants WHERE sheet_id = $1 AND tab_name = $3
           ON CONFLICT (sheet_id, tab_name, seq) DO NOTHING
           RETURNING seq`,
          [sheetId, tabGid, tabName, plan.startDate || null, JSON.stringify(rowJson), plan.optionText || null, floor, String(by).slice(0, 100)]);
        if (ins.rows.length) seq = Number(ins.rows[0].seq);
      }
      if (seq == null) throw new E('receipt_table_mismatch', M.table_mismatch);
      slots.push({ rowSeq: seq, poolSeq, fileId: String(a.fileId) });
      appended.push({ poolSeq, seq, fileId: String(a.fileId) });
    }
    let ins;
    try { ins = await insertPool({ db: client, workOrderId: wid, sheetId, tabName, slots, by: `intake-source:${by}` }); }
    catch (e) { if (e && e.code === 'receipt_file_unregistered') throw new E('receipt_pool_failed', e.message); throw e; }
    if ((ins.inserted || 0) !== slots.length) throw new E('receipt_pool_failed', M.table_mismatch);
  }
  if (removed.length || appended.length) {
    await require('./rowNumbering.service').renumberTabInTx(client, { sheetId, tabName, by: `receipt-edit:${by}`.slice(0, 100) });
  }

  // ⑤ 불변식 — 모집 인원 = cancelled 아닌 영수증 수. 다르면 전부 되돌린다(호출부 ROLLBACK).
  const { rows: cnt } = await client.query(`SELECT COUNT(*) FILTER (WHERE status <> 'cancelled')::int AS n FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2`, [sheetId, tabName]);
  const total = Number(cnt[0] ? cnt[0].n : 0);
  if (expectedTotal != null && total !== Number(expectedTotal)) throw new E('receipt_table_mismatch', M.table_mismatch);
  return { sheetId, tabName, appended, removed, total };
}

/**
 * ★★★ 결정 444(PR #1908 리뷰) — 실행부의 마지막 문: **오더에 쓰려는 영수증 목록(상품 원본)이 방금 맞춘 묶음(cancelled 아닌 영수증 · 번호 순)과 같은 영수증들**인가.
 *   다르면 「요청한 변경이 오더에 안 써지는데 묶음·작업표만 바뀐」 반쪽 저장이다 → `receipt_source_changed` 로 던진다(호출부 ROLLBACK · 쓰기 0 · 원본 번호 그대로).
 *   종전 길(원본 수정 훅)과 연결 오더(공유 저장)가 같은 `apply` 끝에서 부른다 — 사본 판정 0.
 */
async function assertListMatchesPool(db, workOrderId, optionsJson) {
  const M = require('../utils/receiptPool').RECEIPT_EDIT_MESSAGES;
  let list = null;
  try {
    const arr = typeof optionsJson === 'string' ? JSON.parse(optionsJson) : optionsJson;
    const live = (Array.isArray(arr) ? arr : []).filter(p => p && typeof p === 'object' && !p.closed);
    const r = live.length === 1 && live[0].receipt && typeof live[0].receipt === 'object' ? live[0].receipt : null;
    if (r && Array.isArray(r.receipts)) list = r.receipts.map(x => String(x && x.file_id || ''));
  } catch (_) { list = null; }
  const { rows } = await db.query(`SELECT file_id FROM receipt_pool WHERE work_order_id = $1 AND status <> 'cancelled' ORDER BY pool_seq`, [String(workOrderId || '')]);
  if (!list || list.length !== rows.length || list.some((id, i) => id !== String(rows[i].file_id))) throw new ReceiptEditError('receipt_source_changed', M.source_changed);
  return true;
}

module.exports = {
  receiptTakenStatusForWorkOrder, receiptItemsForWorkOrder, receiptFilesByNo,   // 결정 459
  registerReceiptUpload, unregisteredFiles, isRegisteredReceiptFile,
  insertPool, isReceiptPoolTab, isReceiptPoolCampaign, isPoolBoundRow, poolBoundSeqs, poolBoundRowSql,
  poolForTab, poolCounts, fileForRow, verifyRowsMatchPool, repairPoolIfMissing, sendReceiptImage,
  // 3단계(결정 434)
  receiptTakenSql, freeCountsForTab, loadFreeByCampaign, pickReceiptInTx,
  // 결정 485 — 참여 일정(그날 참여 한도)
  loadScheduleByCampaign, scheduleTakenByDate, scheduleSnapshotForWorkOrder, lockedScheduleTakenInTx,
  joinDatesFor, placeInfoForTab, payoutInfoForTabs,
  bindReceiptForApply, poolForApplication, receiptPublicView, reviewerSeatView, markReviewedRow, markReceiptReviewedInTx,
  // 6a(결정 438) — 현금영수증을 켤 수 없다(Q8)
  cashReceiptBlocked, CASH_RECEIPT_BLOCK,
  // 6b(결정 444) — 덧붙이기·빼기 실행
  unassignedFileIds, applyReceiptEditInTx, assertListMatchesPool, ReceiptEditError,
};
