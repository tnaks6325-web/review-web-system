/**
 * qnaSlots.service.js — Q&A체험단 날짜별 자리표 저장·조회 (결정 321 · migration 210).
 *
 * 자리표 = 접수 때 작업오더에서 **한 번** 만든다(`utils/qnaCalendar` 순수 생성기 → 여기서 저장).
 * 작업표 줄(campaign_participants)은 그 사본을 칸으로 보여 줄 뿐이고, 신청 때 자리를 고르는 기준은 이 표다.
 *
 * ★★ 이 표가 있는 탭 = Q&A 자리표 탭. 작업표를 손보는 자동 작업(빈 줄 날짜 옮기기·총건수 맞추기·
 *   빈 줄 정리·아무 빈 줄에나 주문 끼우기)은 이 판정으로 Q&A 탭을 건너뛴다 — 정해 둔
 *   "3일째 공개글" 자리가 흩어지거나 지워지면 안 된다.
 * ★ 판정 실패는 **Q&A 탭으로 본다**(fail-closed) — 자동 작업 하나를 쉬는 것이 자리를 지우는 것보다 싸다.
 *   표 존재는 기동 필수 표 검사(index.js REQUIRED_TABLES)가 보장한다.
 * ★★ 트랜잭션 안에서도 불린다(행 삭제·정원 맞추기·주문 기록·날짜 맞추기) — 조회 실패가 바깥 트랜잭션을
 *   통째로 죽이지 않게 SAVEPOINT 로 감싼다(sharedPatch p7q_rounds 와 같은 규율).
 */
'use strict';

const { logger } = require('../utils/logger');

function _pool() { return require('../db/pool'); }

/**
 * 자리표 저장 — 재접수·재시도에 안전(같은 자리는 ON CONFLICT DO NOTHING).
 * @param {object} p
 * @param {Array}  p.slots  qnaCalendar 슬롯 + `rowSeq`(작업표 줄 번호)
 * @returns {Promise<{inserted:number}>}
 */
async function insertCalendar({ db, workOrderId, sheetId, tabName, slots = [], by = 'system' } = {}) {
  if (!slots.length) return { inserted: 0 };
  const q = db || _pool();
  const cols = { wo: [], seq: [], key: [], pn: [], o1: [], o2: [], ui: [], us: [], dt: [], vis: [], txt: [] };
  for (const s of slots) {
    cols.wo.push(String(workOrderId || ''));
    cols.seq.push(Number.isInteger(s.rowSeq) ? s.rowSeq : null);
    cols.key.push(String(s.unitKey));
    cols.pn.push(String(s.productName || ''));
    cols.o1.push(String(s.option1Value || ''));
    cols.o2.push(String(s.option2Value || ''));
    cols.ui.push(Number(s.unitIdx) || 0);
    cols.us.push(Number(s.unitSeq));
    cols.dt.push(String(s.date));
    cols.vis.push(s.visibility === 'public' ? 'public' : 'private');
    cols.txt.push(s.visibility === 'public' ? String(s.text || '') : '');
  }
  const { rowCount } = await q.query(
    `INSERT INTO qna_slots (work_order_id, sheet_id, tab_name, seq, unit_key, product_name, option1_value, option2_value,
                            unit_idx, unit_seq, slot_date, visibility, question_text, created_by)
     SELECT u.wo, $1, $2, u.seq, u.key, u.pn, u.o1, u.o2, u.ui, u.us, u.dt::date, u.vis, u.txt, $3
       FROM UNNEST($4::text[], $5::int[], $6::text[], $7::text[], $8::text[], $9::text[], $10::int[], $11::int[],
                   $12::text[], $13::text[], $14::text[])
            AS u(wo, seq, key, pn, o1, o2, ui, us, dt, vis, txt)
     ON CONFLICT DO NOTHING`,
    [sheetId, tabName, String(by || 'system').slice(0, 100),
      cols.wo, cols.seq, cols.key, cols.pn, cols.o1, cols.o2, cols.ui, cols.us, cols.dt, cols.vis, cols.txt],
  );
  return { inserted: rowCount || 0 };
}

/**
 * 이 탭이 Q&A 자리표 탭인가.
 * @returns {Promise<boolean>} 조회 실패(표 없음 포함) = true(fail-closed — 자동 정리를 쉰다).
 */
/* 판정 = 자리표가 있거나, 탭이 Q&A체험단으로 등록돼 있다(자리표 저장이 실패했거나 1단계 시절에 접수된 Q&A 탭도
   리뷰 탭처럼 정리되지 않게). 탭 종류는 접수 때 tab_configs.work_kind 에 기록된다. */
const IS_QNA_TAB_SQL = `SELECT (EXISTS (SELECT 1 FROM qna_slots WHERE sheet_id = $1 AND tab_name = $2)
                            OR EXISTS (SELECT 1 FROM tab_configs WHERE sheet_id = $1 AND tab_name = $2 AND work_kind = 'qna')) AS q`;

async function isQnaTab(db, sheetId, tabName) {
  if (!sheetId || !tabName) return false;
  const q = db || _pool();
  const inTx = !!(db && typeof db.release === 'function');   // 풀에서 빌린 연결 = 트랜잭션 중일 수 있다
  let sp = false;
  try {
    if (inTx) {
      try { await q.query('SAVEPOINT qna_tab_probe'); sp = true; } catch (_) { sp = false; }   // 트랜잭션 밖이면 그냥 조회
    }
    const { rows } = await q.query(IS_QNA_TAB_SQL, [sheetId, tabName]);
    if (sp) await q.query('RELEASE SAVEPOINT qna_tab_probe');
    return !!(rows[0] && rows[0].q === true);
  } catch (e) {
    if (sp) await q.query('ROLLBACK TO SAVEPOINT qna_tab_probe').catch(() => {});
    logger.warn(`[qnaSlots] Q&A 탭 판정 실패 — 자동 정리를 건너뜀(fail-closed): ${e.message}`);
    return true;
  }
}

/**
 * 이 줄(seq)이 자리표의 자리인가. 트랜잭션 안에서 불려도 바깥을 죽이지 않게 SAVEPOINT 로 감싼다.
 * @returns {Promise<boolean>} 조회 실패 = true(묶인 것으로 본다 — 호출부가 안전 쪽으로 접는다)
 */
async function isBoundRow(db, sheetId, tabName, seq) {
  const q = db || _pool();
  const inTx = !!(db && typeof db.release === 'function');
  let sp = false;
  try {
    if (inTx) {
      try { await q.query('SAVEPOINT qna_bound_probe'); sp = true; } catch (_) { sp = false; }
    }
    const { rows } = await q.query('SELECT 1 FROM qna_slots WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3 LIMIT 1',
      [sheetId, tabName, Number(seq)]);
    if (sp) await q.query('RELEASE SAVEPOINT qna_bound_probe');
    return rows.length > 0;
  } catch (e) {
    if (sp) await q.query('ROLLBACK TO SAVEPOINT qna_bound_probe').catch(() => {});
    logger.warn(`[qnaSlots] 자리 묶임 판정 실패 — 묶인 것으로 봄: ${e.message}`);
    return true;
  }
}

/**
 * 이 모집공고가 Q&A 자리표 탭에 연결돼 있나(차수 추가·삭제 같은 인원 조작을 막는 데 쓴다).
 * @returns {Promise<boolean>} 공고 없음/연결 없음 = false · 조회 실패 = true(fail-closed — 막는 쪽)
 */
async function isQnaCampaign(campaignId) {
  try {
    const { rows } = await _pool().query('SELECT linked_sheet_id, linked_tab_name FROM recruit_campaigns WHERE id = $1', [String(campaignId)]);
    if (!rows.length || !rows[0].linked_sheet_id || !rows[0].linked_tab_name) return false;
    return await isQnaTab(null, rows[0].linked_sheet_id, rows[0].linked_tab_name);
  } catch (e) {
    logger.warn(`[qnaSlots] 공고 Q&A 판정 실패 — 막음(fail-closed): ${e.message}`);
    return true;
  }
}

/** 주어진 줄 번호 중 자리표에 묶인 것. 조회 실패는 던진다(호출부가 정리를 멈춘다 — fail-closed). */
async function boundSeqs(db, sheetId, tabName, seqs = []) {
  const list = [...new Set((seqs || []).map(n => parseInt(n, 10)).filter(Number.isFinite))];
  if (!list.length) return [];
  const { rows } = await (db || _pool()).query(
    'SELECT seq FROM qna_slots WHERE sheet_id = $1 AND tab_name = $2 AND seq = ANY($3::int[]) ORDER BY seq',
    [sheetId, tabName, list]);
  return rows.map(r => Number(r.seq));
}

/**
 * SQL 조각 — 이 줄(seq)이 자리표에 묶여 있으면 참. 빈 줄 정리 같은 자동 삭제에서 `NOT (…)` 로 쓴다.
 * @param {string} alias  campaign_participants 별칭
 */
function boundRowSql(alias) {
  return `EXISTS (SELECT 1 FROM qna_slots qs WHERE qs.sheet_id = ${alias}.sheet_id AND qs.tab_name = ${alias}.tab_name AND qs.seq = ${alias}.seq)`;
}

/** 탭의 자리표 전체 — 날짜 · 상품 순. */
async function calendarForTab(db, sheetId, tabName) {
  const { rows } = await (db || _pool()).query(
    `SELECT id, seq, unit_key, product_name, option1_value, option2_value, unit_idx, unit_seq,
            to_char(slot_date, 'YYYY-MM-DD') AS slot_date, visibility, question_text, round, status
       FROM qna_slots WHERE sheet_id = $1 AND tab_name = $2
      ORDER BY slot_date, unit_idx, unit_seq`, [sheetId, tabName]);
  return rows;
}

/**
 * 이미 깔린 작업표 줄이 이 계획 줄과 **줄마다 같은가** — 자리표를 그 줄 번호에 붙여도 되는지.
 * 비교 = 줄 번호마다 선택지·진행일자·공개여부·문의문구(자리표를 정하는 칸만).
 * @param {Array<{seq,optionText,startDate,rowJson}>} planRows  `createSheetlessWorktable().rows`
 * @returns {Promise<{ok:boolean, mismatches:number[]}>}  mismatches = 다른(또는 없는) 줄 번호
 */
async function verifyRowsMatchPlan({ db, sheetId, tabName, planRows = [] } = {}) {
  const { QNA_VISIBILITY_HEADER, QNA_TEXT_HEADER } = require('../utils/worktablePlan');
  const { rows } = await (db || _pool()).query(
    `SELECT seq, option_text, start_date, row_json FROM campaign_participants
      WHERE sheet_id = $1 AND tab_name = $2 AND seq = ANY($3::int[])`,
    [sheetId, tabName, planRows.map(r => r.seq)]);
  const bySeq = new Map(rows.map(r => [Number(r.seq), r]));
  const t = v => String(v == null ? '' : v).trim();
  const mismatches = [];
  for (const pr of planRows) {
    const cur = bySeq.get(Number(pr.seq));
    const rj = (cur && cur.row_json && typeof cur.row_json === 'object') ? cur.row_json : {};
    const pj = pr.rowJson || {};
    const same = cur
      && t(cur.option_text) === t(pr.optionText).slice(0, 200) && t(cur.start_date) === t(pr.startDate).slice(0, 100)   // 저장 때 자르는 길이 그대로
      && t(rj[QNA_VISIBILITY_HEADER]) === t(pj[QNA_VISIBILITY_HEADER])
      && t(rj[QNA_TEXT_HEADER]) === t(pj[QNA_TEXT_HEADER]);
    if (!same) mismatches.push(Number(pr.seq));
  }
  return { ok: mismatches.length === 0, mismatches };
}

/**
 * ★ 자리표 복구 — 접수 때 작업표 줄은 깔렸는데 자리표 저장만 실패한 Q&A 탭을 **재접수**로 되살린다.
 *   지금 오더 값으로 계획을 다시 만들고(같은 오더 = 같은 자리표 — 결정적 생성), 깔린 줄과 줄마다 같을 때만 저장한다.
 *   ★ 하나라도 다르면 저장하지 않는다(fail-closed) — 줄과 어긋난 자리표는 없는 것보다 나쁘다.
 *   접수 뒤에는 오더의 자리표 칸이 잠겨(`_qnaCalendarLocked` — 작업표 연결만으로 잠김) 보통은 같다.
 * @returns {Promise<{ok:boolean, repaired:boolean, inserted?:number, reason?:string, error?:string}>}
 */
async function repairCalendarIfMissing({ workOrder, sheetId, tabName, by = 'admin' } = {}) {
  const q = _pool();
  const { rows: have } = await q.query('SELECT 1 FROM qna_slots WHERE sheet_id = $1 AND tab_name = $2 LIMIT 1', [sheetId, tabName]);
  if (have.length) return { ok: true, repaired: false, reason: 'present' };
  const { createSheetlessWorktable } = require('./sheetlessAccept.service');
  const made = await createSheetlessWorktable({ workOrder, tabName, by });
  if (!made.ok || !Array.isArray(made.qnaSlots) || !made.qnaSlots.length) {
    return { ok: false, repaired: false, reason: 'plan_failed', error: made.error || 'Q&A 자리표 계획을 만들 수 없습니다.' };
  }
  if (made.sheetId !== sheetId) return { ok: false, repaired: false, reason: 'sheet_mismatch', error: '작업표 위치가 오더와 다릅니다.' };
  const v = await verifyRowsMatchPlan({ db: q, sheetId, tabName, planRows: made.rows });
  if (!v.ok) {
    return { ok: false, repaired: false, reason: 'rows_mismatch',
      error: `작업표 줄 ${v.mismatches.length}개가 지금 오더로 만든 자리표와 달라 자리표를 다시 깔 수 없습니다(줄 ${v.mismatches.slice(0, 5).join(', ')}).` };
  }
  const r = await insertCalendar({ workOrderId: workOrder.id, sheetId, tabName, slots: made.qnaSlots, by: `reaccept:${by}` });
  logger.info(`[qnaSlots] 자리표 복구 ${r.inserted}/${made.qnaSlots.length}칸 tab=${tabName}`);
  return { ok: true, repaired: true, inserted: r.inserted };
}

/* ══════════════════════════════════════════════════════════════════════════════
   3단계 — 리뷰어 신청 ↔ 자리 (사용자 확정 2026-11-03 「전부 권장」 · migration 211)
   ══════════════════════════════════════════════════════════════════════════════ */

const DAY_MS = 86400000;
const KST_MS = 9 * 3600000;
/** 신청 뒤 제출 기한(분) — 신청 후 1시간과 그날 자정 중 빠른 쪽. */
const QNA_SUBMIT_MIN = 60;
/** 새 신청을 받지 않기 시작하는 시각(KST 분) — 23:50. 자정 직전에 묶여 10분 안에 못 쓰고 풀리는 자리를 만들지 않는다. */
const QNA_APPLY_CUTOFF_MIN = 23 * 60 + 50;

/** KST 기준 오늘 날짜(YYYY-MM-DD). */
function kstDateStr(now = new Date()) {
  return new Date(now.getTime() + KST_MS).toISOString().slice(0, 10);
}
/** 다음 KST 자정(= 오늘 자리의 마지막 순간). */
function nextKstMidnight(now = new Date()) {
  const k = now.getTime() + KST_MS;
  return new Date(Math.floor(k / DAY_MS) * DAY_MS + DAY_MS - KST_MS);
}
/** 신청 홀드 마감 = min(신청 + 1시간, 그날 자정). */
function qnaHoldExpiry(now = new Date()) {
  return new Date(Math.min(now.getTime() + QNA_SUBMIT_MIN * 60000, nextKstMidnight(now).getTime()));
}
/** 오늘 새 신청 마감(23:50 KST)이 지났나. */
function qnaApplyClosed(now = new Date()) {
  const k = new Date(now.getTime() + KST_MS);
  return k.getUTCHours() * 60 + k.getUTCMinutes() >= QNA_APPLY_CUTOFF_MIN;
}
/** 오늘 새 신청 마감 시각(Date) — 공고 상태의 마감 표시에 쓴다. */
function qnaApplyCutoffAt(now = new Date()) {
  return new Date(nextKstMidnight(now).getTime() - DAY_MS + QNA_APPLY_CUTOFF_MIN * 60000);
}

/**
 * 공고 선택지 키(campaign_options.opt_key) → 자리표 단위 키(unit_key).
 * ★ 공고 선택지는 작업오더에서 `_woOptionRows`(공고 프리필 단일 출처)로 만들어진다 — 같은 함수 결과를 **같은 순서로**
 *   상품·옵션에 짝지어 그 줄이 가리키는 (상품, 옵션)의 `selectionKey` 를 붙인다(이름 규칙 사본 0).
 *   옵션 없는 상품 줄은 공고에 **상품 이름이 키로** 저장된다(운영 실측 2026-11-03: unit_kind='product' 92건 전부 opt_key = product_name).
 * ★ 못 짝지으면 그 선택지는 표에 없다 — 부르는 쪽이 "오늘 자리 없음"으로 접는다(fail-closed).
 * @returns {Map<string,string>}
 */
function qnaOptKeyMap(workOrder) {
  const out = new Map();
  let arr;
  try { arr = JSON.parse((workOrder && workOrder.product_options_json) || '[]'); } catch (_) { arr = null; }
  if (!Array.isArray(arr)) return out;
  const { _woOptionRows } = require('../utils/woCampaignPrefill.generated');
  const { selectionKey } = require('./productOptions.service');
  const rows = _woOptionRows(workOrder) || [];
  const clean = v => String(v == null ? '' : v).replace(/\|/g, '').trim();
  let i = 0;
  for (const prod of arr) {
    const name = String((prod && prod.name) || '').trim();
    // ★ 자리 단위는 자리표(qnaCalendar.qnaUnitsFromWorkOrder)와 **같은 기준** = 상품의 product_mode.
    //   선택지 행의 unitKind 로 정하면 「단일」·「없음」 같은 옵션 이름이 상품 선택지로 접혀 자리표에 없는 단위를 가리킨다.
    const optMode = String((prod && prod.product_mode) || '').trim() === 'opt';
    const opts = Array.isArray(prod && prod.options) ? prod.options : [];
    const units = opts.length ? opts : (clean(prod && prod.name) ? [null] : []);
    for (const op of units) {
      const r = rows[i++];
      if (!r) continue;
      const key = clean(r.optKey) || clean(r.productName);
      const unit = (op && optMode)
        ? selectionKey(name, String((op.option_1 && op.option_1.value) || '').trim(), String((op.option_2 && op.option_2.value) || '').trim())
        : selectionKey(name, '', '');
      if (key && !out.has(key)) out.set(key, unit);
    }
  }
  return out;
}

/**
 * 공고별 오늘 자리 수 — Map(campaignId → { total, byOpt: Map(opt_key → n) }). Q&A 공고(연결 작업표에 자리표가 있는 공고)만 싣는다.
 * ★ 「오늘 남은 자리」의 단일 출처 재료 — `campaignState.fetchCampaignCounts`(공고 정원)·`fetchOptionCountsBatch`(상품별)가 싣는다.
 *   오늘 자리 수 = 오늘 날짜 자리(취소 제외) — 쓴 수(제출·유효 홀드)는 종전 집계가 뺀다(같은 신청 표).
 * ★ 실패 = null(덮지 않음 — 표시는 종전). 실제 신청은 자리 묶기(`pickSlotInTx`)가 fail-closed 로 다시 막는다.
 */
async function loadTodayByCampaign(db, campaignIds, now = new Date()) {
  const ids = (campaignIds || []).filter(Boolean).map(String);
  if (!ids.length) return new Map();
  const q = db || _pool();
  const inTx = !!(db && typeof db.release === 'function');
  let sp = false;
  try {
    if (inTx) { try { await q.query('SAVEPOINT qna_today'); sp = true; } catch (_) { sp = false; } }
    const { rows } = await q.query(
      `SELECT rc.id::text AS campaign_id, s.work_order_id, s.unit_key,
              COUNT(*) FILTER (WHERE s.slot_date = $2::date AND s.status <> 'cancelled')::int AS today_n
         FROM recruit_campaigns rc
         JOIN qna_slots s ON s.sheet_id = rc.linked_sheet_id AND s.tab_name = rc.linked_tab_name
        WHERE rc.id::text = ANY($1::text[])
        GROUP BY 1, 2, 3`, [ids, kstDateStr(now)]);
    const woIds = [...new Set(rows.map(r => r.work_order_id).filter(Boolean))];
    const woMap = new Map();
    if (woIds.length) {
      const { rows: wos } = await q.query('SELECT id, product_options_json FROM work_orders WHERE id = ANY($1::text[])', [woIds]);
      for (const w of wos) woMap.set(String(w.id), w);
    }
    if (sp) await q.query('RELEASE SAVEPOINT qna_today');
    const out = new Map();
    const byCamp = new Map();
    for (const r of rows) {
      if (!byCamp.has(r.campaign_id)) byCamp.set(r.campaign_id, []);
      byCamp.get(r.campaign_id).push(r);
    }
    for (const [cid, list] of byCamp) {
      const unitToday = new Map(list.map(r => [r.unit_key, Number(r.today_n) || 0]));
      const wo = woMap.get(String(list[0].work_order_id));
      const byOpt = new Map();
      for (const [optKey, unitKey] of qnaOptKeyMap(wo)) byOpt.set(optKey, unitToday.get(unitKey) || 0);
      out.set(cid, { total: list.reduce((a, r) => a + (Number(r.today_n) || 0), 0), byOpt });
    }
    return out;
  } catch (e) {
    if (sp) await q.query('ROLLBACK TO SAVEPOINT qna_today').catch(() => {});
    logger.warn(`[qnaSlots] 오늘 자리 수 조회 실패(표시는 종전 · 신청은 자리 묶기가 막는다): ${e.message}`);
    return null;
  }
}

/**
 * 오늘 빈 자리 하나를 고른다(그 상품의 그날 앞 자리부터 — 공개 자리가 그날 첫 자리라 먼저 찬다 · 확정 1).
 * ★ 반드시 신청 트랜잭션 안·작업표 잠금(`camp_tab_daily`) 뒤에서 부른다 — 같은 작업표 신청이 한 줄로 서서 한 자리에 둘이 묶이지 않는다.
 * ★ 마감이 지났는데 아직 스윕이 정리하지 않은 신청은 여기서 먼저 정리한다(부분 유일 색인이 그 신청을 살아 있다고 본다).
 * @returns {Promise<null|{id,seq,unit_key,unit_seq,slot_date,visibility,question_text}>}
 */
async function pickSlotInTx(client, { sheetId, tabName, unitKey, now = new Date(), graceSec } = {}) {
  if (!client || !sheetId || !tabName || !unitKey) return null;
  // 유예 = 신청 홀드와 같은 값(확정·만료 경계가 갈리지 않게 — 단일 출처)
  if (graceSec == null) graceSec = require('./campaignHold.service').HOLD_GRACE_SEC;
  const day = kstDateStr(now);
  await client.query(
    `UPDATE campaign_applications ca SET status = 'expired'
       FROM qna_slots s
      WHERE ca.qna_slot_id = s.id AND s.sheet_id = $1 AND s.tab_name = $2 AND s.unit_key = $3 AND s.slot_date = $4::date
        AND ca.status = 'applied' AND ca.expires_at <= NOW() - make_interval(secs => $5)`,
    [sheetId, tabName, unitKey, day, graceSec]);
  const { rows } = await client.query(
    `SELECT s.id, s.seq, s.unit_key, s.unit_seq, to_char(s.slot_date, 'YYYY-MM-DD') AS slot_date, s.visibility, s.question_text
       FROM qna_slots s
      WHERE s.sheet_id = $1 AND s.tab_name = $2 AND s.unit_key = $3 AND s.slot_date = $4::date AND s.status = 'open'
        AND NOT EXISTS (SELECT 1 FROM campaign_applications ca
                         WHERE ca.qna_slot_id = s.id AND ca.status IN ('applied', 'submitted'))
      ORDER BY (s.visibility <> 'public'), s.unit_seq   -- 공개 자리가 먼저 찬다(확정 1 — 추가 모집으로 순서가 섞여도)
      LIMIT 1
      FOR UPDATE OF s`, [sheetId, tabName, unitKey, day]);
  return rows[0] || null;
}

/** 신청에 묶인 자리(없으면 null). 화면 카드·제출이 읽는다. */
/**
 * 신청 트랜잭션 안에서 이 공고·선택지의 오늘 자리 하나를 묶을 대상을 고른다(`pickSlotInTx` 앞의 선택지→자리 단위 짝짓기).
 * ★ 선택지 없는 공고는 자리 단위가 하나뿐일 때만 그 단위로 본다(여럿이면 고를 근거가 없다 → null).
 * @returns {Promise<null|{slot, unitKey}>} null = 오늘 묶을 자리 없음(fail-closed — 부르는 쪽이 신청을 막는다)
 */
async function bindSlotForApply(client, { sheetId, tabName, optKey = null, now = new Date() } = {}) {
  const { rows: w } = await client.query(
    `SELECT wo.id, wo.product_options_json
       FROM qna_slots s JOIN work_orders wo ON wo.id = s.work_order_id
      WHERE s.sheet_id = $1 AND s.tab_name = $2
      ORDER BY s.id LIMIT 1`, [sheetId, tabName]);
  if (!w.length) return null;
  const map = qnaOptKeyMap(w[0]);
  let unitKey = null;
  if (optKey) unitKey = map.get(String(optKey).trim()) || null;
  else {
    const units = [...new Set(map.values())];
    if (units.length === 1) unitKey = units[0];
  }
  if (!unitKey) return null;
  const slot = await pickSlotInTx(client, { sheetId, tabName, unitKey, now });
  return slot ? { slot, unitKey } : null;
}

/**
 * 리뷰어 화면에 내보내는 자리 정보(내부 번호·작업표 위치는 빼고 할 일만).
 * deadline = 이 신청의 제출 기한(신청 홀드 마감).
 */
function publicSlotView(slot, deadline) {
  if (!slot) return null;
  const pub = slot.visibility === 'public';
  return {
    date: slot.slot_date || null,
    visibility: pub ? 'public' : 'private',
    questionText: pub ? String(slot.question_text || '') : '',
    deadline: deadline ? new Date(deadline).toISOString() : null,
  };
}

async function slotForApplication(db, applicationId) {
  const { rows } = await (db || _pool()).query(
    `SELECT s.id, s.sheet_id, s.tab_name, s.seq, s.unit_key, s.product_name, s.option1_value, s.option2_value,
            to_char(s.slot_date, 'YYYY-MM-DD') AS slot_date, s.visibility, s.question_text, s.status
       FROM campaign_applications ca JOIN qna_slots s ON s.id = ca.qna_slot_id
      WHERE ca.id = $1 LIMIT 1`, [Number(applicationId) || 0]);
  return rows[0] || null;
}

/* ══════════════════════════════════════════════════════════════════════════════
   3단계 — 일정 끝 「추가 모집 / 그대로 끝내기」 (사용자 확정 5 · 결정 321)
   마지막 자리 날짜가 지난 Q&A 공고에 못 채운 자리가 있으면, 순차진행 끝 팝업(campaignSequentialEnd)과 **같은 창**에서 묻는다.
   [추가 모집] = 못 채운 자리를 **같은 공개 여부·문구 그대로** 다음 영업일부터 그 상품의 하루 건수로 다시 깐다
                (자리·작업표 줄을 새로 만들지 않고 그 줄의 진행일자만 옮긴다 — 줄 수·총원 불변).
   [그대로 끝내기] = 못 채운 자리를 닫고(lapsed) 공고를 마감한다.
   ★ 같은 일정 끝(end)에 대한 [추가 모집]은 한 번만(공고 행 잠금 뒤 기록 재확인).
   ★★ 결정 377(사용자 확정 2026-11-16 「선택 B」) — 시작일을 **오늘부터 / 내일부터** 고른다(321 확정 5 「다음 날부터」를 이만큼 바꿈).
     · 오늘부터 = 오늘 정원 판정(computeCampaignState)이 아직 오늘 신청을 받을 수 있을 때만(마감 시각 전 · 휴무·종료 아님 · 영업일).
       판정 실패·모름 = 거절(fail-closed). 화면을 믿지 않고 잠금 안에서 다시 잰다.
     · 시작일을 안 보낸 옛 화면 = 내일부터(종전).
   ★★ 결정 379(사용자 확정 2026-11-17) — Q&A 공고의 하루 기준은 **그날 자리 수 하나**다. 날짜별 계획(campaign_daily_plans)의
     0명 휴무는 Q&A 판정에 쓰지 않으므로(campaignState — qnaToday 가 실린 공고는 계획을 보지 않는다) 「0명 휴무일 건너뛰기」
     (결정 377)는 없앴다. 오더 휴무일(wo.holidays)·주말 제외는 자리를 놓지 않는 날로 계속 존중한다.
   ══════════════════════════════════════════════════════════════════════════════ */
const QNA_END_ACTIONS = { extra: 'qna_extra', finish: 'qna_finish' };

/** 못 채운 자리 = 그 날짜가 지났고(<= end) 열려 있고 제출된 신청이 없는 자리. */
function _unfilledSql(alias) {
  /* ★ 줄 기준으로도 본다 — 자리 줄에 주문이 앉아 있으면(신청 상태와 어긋난 경우 포함) 채운 자리다.
       줄이 지워진 자리(seq 가 가리키는 살아 있는 줄 없음)는 옮길 줄이 없어 묻지도 옮기지도 않는다. */
  return `${alias}.status = 'open'
      AND NOT EXISTS (SELECT 1 FROM campaign_applications ca2 WHERE ca2.qna_slot_id = ${alias}.id AND ca2.status = 'submitted')
      AND (${alias}.seq IS NULL OR EXISTS (
            SELECT 1 FROM campaign_participants cp2
             WHERE cp2.sheet_id = ${alias}.sheet_id AND cp2.tab_name = ${alias}.tab_name AND cp2.seq = ${alias}.seq
               AND cp2.deleted_at IS NULL AND cp2.order_submission_id IS NULL))`;
}

/**
 * 결정 379 — 조절 창에서 **옮길 수 있는** 빈 자리 = 못 채운 자리(위 판정 그대로) 가운데 지금 신청 중(유효 홀드)인 자리를 뺀 것.
 *   신청 중인 자리를 옮기면 그 사람이 받은 날짜·제출 기한이 어긋난다. 홀드의 유효 = 신청 홀드와 같은 유예(HOLD_GRACE_SEC — 단일 출처).
 */
function _movableSql(alias) {
  const grace = Math.max(0, Number(require('./campaignHold.service').HOLD_GRACE_SEC) || 0);
  return `${_unfilledSql(alias)}
      AND NOT EXISTS (SELECT 1 FROM campaign_applications ca3
                       WHERE ca3.qna_slot_id = ${alias}.id AND ca3.status = 'applied'
                         AND (ca3.expires_at IS NULL OR ca3.expires_at > NOW() - make_interval(secs => ${grace})))`;
}

/**
 * 물을 Q&A 공고 — [{campaignId,title,thumbnailUrl,manager,end,sheetId,tabName,workOrderId,unfilled:[slot...]}]
 * ★ 모르면 묻지 않는다 — 조회 실패는 부르는 쪽이 빈 목록으로 접는다.
 */
async function listQnaEnds(db, { campaignIds = null, now = new Date() } = {}) {
  const q = db || _pool();
  const today = kstDateStr(now);
  const params = [today];
  let idClause = '';
  if (Array.isArray(campaignIds)) { params.push(campaignIds.map(String)); idClause = 'AND rc.id::text = ANY($2::text[])'; }
  const { rows: camps } = await q.query(
    `SELECT rc.id::text AS campaign_id, rc.title, rc.thumbnail_url, rc.manager, rc.linked_sheet_id AS sheet_id, rc.linked_tab_name AS tab_name,
            MIN(s.work_order_id) AS work_order_id,
            to_char(MAX(s.slot_date) FILTER (WHERE s.status <> 'cancelled'), 'YYYY-MM-DD') AS end_date
       FROM recruit_campaigns rc
       JOIN qna_slots s ON s.sheet_id = rc.linked_sheet_id AND s.tab_name = rc.linked_tab_name
      WHERE rc.participation_mode AND rc.status = 'active' AND rc.archived_at IS NULL ${idClause}
      GROUP BY rc.id, rc.title, rc.thumbnail_url, rc.manager, rc.linked_sheet_id, rc.linked_tab_name
     HAVING MAX(s.slot_date) FILTER (WHERE s.status <> 'cancelled') < $1::date`, params);
  if (!camps.length) return [];
  const out = [];
  for (const c of camps) {
    const { rows: un } = await q.query(
      `SELECT s.id, s.seq, s.unit_key, s.unit_seq, s.visibility, s.round, to_char(s.slot_date, 'YYYY-MM-DD') AS slot_date
         FROM qna_slots s
        WHERE s.sheet_id = $1 AND s.tab_name = $2 AND s.slot_date <= $3::date AND ${_unfilledSql('s')}
        ORDER BY s.slot_date, s.unit_key, s.unit_seq`, [c.sheet_id, c.tab_name, c.end_date]);
    if (!un.length) continue;
    out.push({ campaignId: c.campaign_id, title: c.title || '', thumbnailUrl: c.thumbnail_url || '', manager: c.manager || '',
      end: c.end_date, sheetId: c.sheet_id, tabName: c.tab_name, workOrderId: c.work_order_id, unfilled: un });
  }
  return out;
}

/** 팝업에 보일 상품별 모자란 건수 — 이름은 공고 선택지 이름(없으면 자리 단위 이름). */
function qnaShortages(item, workOrder) {
  const back = new Map();
  for (const [optKey, unit] of qnaOptKeyMap(workOrder)) if (!back.has(unit)) back.set(unit, optKey);
  const by = new Map();
  for (const s of item.unfilled) by.set(s.unit_key, (by.get(s.unit_key) || 0) + 1);
  return [...by].map(([unit, n]) => ({ optKey: back.get(unit) || unit, n }));
}

/** 결정 377 — 추가 모집 시작일 고르기. 없음(옛 화면) = 'tomorrow'(종전). */
const QNA_EXTRA_STARTS = ['today', 'tomorrow'];

/**
 * 오늘부터 다시 깔아도 되나 — **오늘 정원 판정(computeCampaignState) 그대로**(사본 0).
 *   열림 = 게시 중 · 모집 중/오늘 늦은 시각에 엶/오늘 몫이 차서 닫힘(사유 없음) · 신청 마감 시각(cutoffAt) 전 · 영업일.
 *   막힘 = 공고 시작일 전(not_started — 리뷰 반영) · 마감 시각 지남 · 종료·총원 충족 · 주말·공휴일·제외일 · 오늘 자리 수를 모름.
 *   ★ 결정 379 — 0명 휴무(rest_day) 막힘은 없앴다: Q&A 는 날짜별 계획을 판정에 쓰지 않는다(그날 자리 수가 유일 기준).
 * @param c       recruit_campaigns 행 · counts = fetchCampaignCounts 결과(qnaToday 실림)
 * @returns {{ok:boolean, code?:string, why?:string, cutoffAt?:string}}
 */
function qnaTodayStartCheck(c, counts, now = new Date(), { skipWeekends = true, holidays = [] } = {}) {
  // Q&A 판정 재료(오늘 자리 수)가 없으면 마감 시각도 모른다 — 모르면 열지 않는다
  if (!c || !counts || typeof counts.qnaToday !== 'number') return { ok: false, code: 'unknown', why: '오늘 모집 상태를 확인하지 못해 오늘부터 열 수 없습니다' };
  let s = null;
  try { s = require('./campaignState.service').computeCampaignState(c, counts, now, null); } catch (_) { s = null; }
  if (!s) return { ok: false, code: 'unknown', why: '오늘 모집 상태를 확인하지 못해 오늘부터 열 수 없습니다' };
  const today = kstDateStr(now);
  /* ★ PR #1839 리뷰 반영(Codex P2) — 시작일이 오늘보다 뒤인 공고(날짜 preopen)는 오늘 아무도 신청할 수 없다.
       오늘 늦은 시각에 여는 공고(시간 preopen)와 구분한다 — 판정 = computeCampaignState 의 startDate(같은 시작일 출처). */
  if (s.state === 'preopen' && s.startDate && today < s.startDate) {
    return { ok: false, code: 'not_started', why: `공고 시작일(${_md(s.startDate)}) 전이라 오늘부터 열 수 없습니다` };
  }
  const cut = s.cutoffAt ? new Date(s.cutoffAt) : null;
  if (s.state === 'cutoff' || !cut || now >= cut) return { ok: false, code: 'cutoff', why: '오늘 신청 마감 시각이 지나 오늘부터 열 수 없습니다' };
  if (!['open', 'preopen', 'daily_done'].includes(s.state) || s.stateReason) return { ok: false, code: 'closed', why: '지금은 모집이 닫혀 있어 오늘부터 열 수 없습니다' };
  const { businessDays } = require('../utils/worktablePlan');
  const bd = businessDays({ count: 1, startDate: today, skipWeekends, holidays, openDate: _openDate(c) });
  if (!bd.length || bd[0].date !== today) return { ok: false, code: 'not_business_day', why: '오늘은 주말·공휴일·제외일이라 오늘부터 열 수 없습니다' };
  return { ok: true, cutoffAt: cut.toISOString() };
}

/**
 * 못 채운 자리를 어느 날로 옮길지(쓰기 0건) — 반영(applyQnaEnd)과 팝업 미리보기가 같은 계산을 쓴다.
 *   그 상품의 하루 건수 = 자리표를 만든 원천(오더 상품별 하루 건수 · _unitDailyCap — 321 확정 5 · 옮기기와 같은 함수).
 *   ★ 원천에 없는 상품 = 거절(qna_capacity_unknown · fail-closed — 모르는 하루 건수로 깔지 않는다).
 * @returns {{moves:Array<{slot,date,label}>, days:string[], skipped:string[]}}
 *   skipped = 늘 빈 목록(결정 379 — 0명 휴무일 건너뛰기를 없앴다 · 응답 모양만 유지해 옛 화면이 그대로 읽는다)
 */
async function qnaExtraPlan(db, it, wo, { startDate, openDate = null } = {}) {
  const { businessDays, normalizeHolidayList } = require('../utils/worktablePlan');
  const perDay = _unitDailyCap(wo);
  const holidays = normalizeHolidayList(wo.holidays);
  const byUnit = new Map();
  for (const s of it.unfilled) { if (!byUnit.has(s.unit_key)) byUnit.set(s.unit_key, []); byUnit.get(s.unit_key).push(s); }
  const moves = [];
  for (const [, list] of byUnit) {
    const pd = perDay.get(list[0].unit_key);
    if (!pd) throw _qerr(`「${list[0].unit_key}」의 하루 건수를 오더에서 확인하지 못해 다시 깔지 않았습니다.`, 'qna_capacity_unknown');
    // 공개 자리가 그날 첫 자리라 먼저 찬다(확정 1) — 다시 깔 때도 그날 안에서 공개를 앞에 둔다
    const days = businessDays({ count: Math.ceil(list.length / pd), startDate, skipWeekends: wo.skip_weekends !== false, holidays, openDate });
    if (days.length * pd < list.length) throw Object.assign(new Error('다시 깔 날짜를 만들지 못했습니다.'), { code: 'no_days' });
    for (let d = 0; d < days.length; d++) {
      const chunk = list.slice(d * pd, (d + 1) * pd).sort((a, b) => (a.visibility === 'public' ? 0 : 1) - (b.visibility === 'public' ? 0 : 1) || a.unit_seq - b.unit_seq);
      for (const s of chunk) moves.push({ slot: s, date: days[d].date, label: days[d].label });
    }
  }
  const dayList = [...new Set(moves.map(m => m.date))].sort();
  return { moves, days: dayList, skipped: [] };
}

/**
 * 팝업에 보일 시작일 선택지(쓰기 0건 · 결정 377). 실패는 던진다 — 부르는 쪽이 칸을 빼서 화면이 종전 버튼으로 접힌다.
 * @returns {{default:'today'|'tomorrow', today:{ok,code?,why?,cutoffAt?,days?,skipped?}, tomorrow:{ok:true,days,skipped}}}
 */
async function qnaExtraStartOptions(db, it, wo, camp, counts, now = new Date()) {
  const { normalizeHolidayList } = require('../utils/worktablePlan');
  const today = kstDateStr(now);
  const tomorrow = kstDateStr(new Date(now.getTime() + DAY_MS));
  const chk = qnaTodayStartCheck(camp, counts, now, { skipWeekends: wo.skip_weekends !== false, holidays: normalizeHolidayList(wo.holidays) });
  const tPlan = await qnaExtraPlan(db, it, wo, { startDate: tomorrow, openDate: _openDate(camp) });
  const out = { today: { ...chk }, tomorrow: { ok: true, days: tPlan.days, skipped: tPlan.skipped }, default: 'tomorrow' };
  if (chk.ok) {
    const p = await qnaExtraPlan(db, it, wo, { startDate: today, openDate: _openDate(camp) });
    out.today.days = p.days; out.today.skipped = p.skipped;
    out.default = 'today';
  }
  return out;
}

/**
 * 조절 창(모집인원 조절)의 Q&A 화면 재료 — 자리표가 하루 인원을 정하는 공고만(결정 377).
 *   days = 자리표 날짜별 자리 수(취소 제외 = 오늘 정원 loadTodayByCampaign 과 같은 셈) · filled = 제출된 자리 · open = 못 채운/남은 자리.
 *   extra = 정규 일정 끝 결정 대상이면(listQnaEnds — 팝업과 같은 판정) { end, total, canDecide, start }.
 *     canDecide = 이 사람이 팝업에서 정할 수 있나(받는 사람 규칙 — 팝업 목록 그대로) · null = 모름(사람 정보 없음).
 *   결정 379 — days[].movable = 옮길 수 있는 빈 자리(_movableSql) · move = 옮기기 재료(qnaMoveMaterial — 실패면 칸 없음 = 화면이 버튼을 숨김).
 *     counts = 정원 판정 재료(fetchCampaignCounts) — 오늘로 옮길 수 있나(qnaTodayStartCheck)에 쓴다. 없으면 오늘은 막힘(fail-closed).
 */
async function qnaPlanView(db, camp, { admin = null, now = new Date(), counts = null } = {}) {
  const q = db || _pool();
  const today = kstDateStr(now);
  const { rows } = await q.query(
    `SELECT to_char(s.slot_date, 'YYYY-MM-DD') AS d,
            COUNT(*) FILTER (WHERE s.status <> 'cancelled')::int AS slots,
            COUNT(*) FILTER (WHERE s.status <> 'cancelled' AND EXISTS (
              SELECT 1 FROM campaign_applications ca WHERE ca.qna_slot_id = s.id AND ca.status = 'submitted'))::int AS filled,
            COUNT(*) FILTER (WHERE ${_unfilledSql('s')})::int AS open,
            COUNT(*) FILTER (WHERE ${_movableSql('s')})::int AS movable
       FROM qna_slots s
      WHERE s.sheet_id = $1 AND s.tab_name = $2
      GROUP BY 1 ORDER BY 1`, [camp.linked_sheet_id, camp.linked_tab_name]);
  const days = rows.filter(r => r.slots > 0).map(r => ({ date: r.d, slots: r.slots, filled: r.filled, open: r.open, movable: r.movable }));
  const first = days.length ? days[0].date : null;
  const last = days.length ? days[days.length - 1].date : null;
  const view = { today, days, first, last, ended: !!(last && last < today),
    total: days.reduce((a, x) => a + x.slots, 0), filled: days.reduce((a, x) => a + x.filled, 0), extra: null };
  if (view.ended) {
    const all = await listQnaEnds(q, { campaignIds: [String(camp.id)], now });
    if (all.length) {
      view.extra = { end: all[0].end, total: all[0].unfilled.length, canDecide: null, start: null };
      if (admin) {
        const mine = await require('./campaignSequentialEnd.service').listQnaEndItems(admin, { db: q, campaignIds: [String(camp.id)], now });
        view.extra.canDecide = mine.length > 0;
        if (mine[0] && mine[0].start) view.extra.start = mine[0].start;
      }
    }
  }
  try { view.move = await qnaMoveMaterial(q, camp, { counts, now, last }); }
  catch (e) { logger.warn(`[qnaSlots] 조절 창 옮기기 재료 실패 — 옮기기 버튼 숨김 camp=${camp && camp.id}: ${e.message}`); }
  return view;
}

/* ══════════════════════════════════════════════════════════════════════════════
   결정 379 — 조절 창에서 빈 자리를 날짜 사이로 옮기기(사용자 확정 2026-11-17 「1+2까지만」)
   · 옮기는 것 = 빈 자리(_movableSql — 못 채운 자리 판정 + 신청 중 아님) · 총 자리 수 불변(새 자리·새 줄 없음 · 그 줄의 진행일자만)
   · 받는 날 = 오늘 이후 · 오늘은 신청 마감 전(qnaTodayStartCheck — 추가 모집 「오늘부터」와 같은 판정) · 오더 휴무일·주말 제외 아님
     (businessDays — 자리표를 만들 때와 같은 날짜 규칙) · 공고 시작일 이후(리뷰 반영)
     · 상품별 하루 건수(자리표를 만든 원천 = 오더 상품별 하루 건수 · _unitDailyCap — 추가 모집과 같은 함수)를 넘지 않음
   · 화면은 날짜별 증감(날짜 → ±n)만 보낸다(리뷰 반영 — 날짜 순 짝짓기 없음). 어느 빈 자리를 어느 날로 보낼지는 서버가 잠근 뒤
     고른 날짜 전체를 한꺼번에 배정한다(_assignQnaMoves — 최소 비용 유량 · 결정적 · 해가 있으면 찾는다 · 탐색 상한).
     해가 여러 개면 비공개 먼저 · 상품 순서 · 상품 안 순번. 공개 자리는 그 상품의 그날 공개가 이미 있으면 놓지 않는다(공개글 하루 1건).
   · 화면이 본 값(빼는 날의 옮길 수 있는 빈 자리 수 · 총 자리 수)과 지금 값이 다르면 409(qna_move_stale) — 화면이 다시 받아 그린다.
   · 잠금·줄 날짜 갱신·장부 다시 만들기 = 추가 모집(applyQnaEnd)과 **같은 함수**(_lockQnaCampaign · _moveSlotRows · _rebuildAfterMove).
   · 「지금」은 잠근 뒤 읽는다(결정 377 리뷰 반영과 같은 규율) · 하나라도 실패 = 전부 되돌림(fail-closed).
   · 일정 끝 결정(qna_extra)이 이미 있어도 옮길 수 있다(결정 기록과 무관 — 옮긴 뒤 새 일정 끝이 생기면 그때 다시 묻는다).
   ══════════════════════════════════════════════════════════════════════════════ */
const QNA_MOVE_MAX = 60;          // 한 번에 보내는 날짜(증감) 줄 수 상한
const QNA_MOVE_MAX_N = 500;       // 한 날짜의 증감 · 한 번에 옮기는 자리 수 상한
const QNA_MOVE_WINDOW_DAYS = 14;  // 조절 창이 보여 줄 받는 날 범위 = 오늘 ~ (마지막 날·오늘 중 늦은 날) + 14일
const _YMD = /^\d{4}-\d{2}-\d{2}$/;
function _qerr(message, code) { return Object.assign(new Error(message), { code }); }
function _addDays(ymd, n) { return new Date(Date.parse(ymd + 'T00:00:00Z') + n * DAY_MS).toISOString().slice(0, 10); }
function _md(ymd) { const [, m, d] = String(ymd).split('-'); return `${Number(m)}/${Number(d)}`; }

/** 공고의 자리표 오더(없으면 null) — 자리표의 work_order_id 로 찾는다(자리 묶기 bindSlotForApply 와 같은 짝). */
async function _qnaWorkOrder(db, sheetId, tabName) {
  const { rows } = await db.query(
    `SELECT wo.* FROM qna_slots s JOIN work_orders wo ON wo.id = s.work_order_id
      WHERE s.sheet_id = $1 AND s.tab_name = $2 ORDER BY s.id LIMIT 1`, [sheetId, tabName]);
  return rows[0] || null;
}

/** 하루짜리 공고가 정해 둔 그날(결정 531) — 신청을 여는 판정과 같은 함수. 주말·공휴일이어도 자리를 둘 수 있다. */
function _openDate(camp) { return require('./campaignWeekend.service').oneDayOpenDate(camp); }

/** 이 날이 자리를 놓을 수 있는 날인가 — 자리표를 만들 때와 같은 날짜 규칙(businessDays · 오더 휴무일·주말 제외 · 하루짜리 시작일은 열림). label = 작업표 진행일자 표기. */
function _slotDay(wo, ymd, camp) {
  const { businessDays, normalizeHolidayList } = require('../utils/worktablePlan');
  const bd = businessDays({ count: 1, startDate: ymd, skipWeekends: wo.skip_weekends !== false, holidays: normalizeHolidayList(wo.holidays), openDate: _openDate(camp) });
  return bd.length && bd[0].date === ymd ? { ok: true, label: bd[0].label } : { ok: false };
}

/**
 * 조절 창 옮기기 재료(쓰기 0) — { from, to, closed:[쉬는 날], start:공고 시작일|null, today:{ok, code?, why?, cutoffAt?} }.
 *   start = 이 날보다 이른 날로는 옮길 수 없다(리뷰 반영 — 화면은 [＋]를 잠근다 · 서버도 저장 때 다시 막는다).
 * ★ 화면은 이 칸이 있을 때만 [−]/[＋]를 그린다(구버전 서버 = 칸 없음 = 버튼 숨김). 서버는 저장 때 다시 잰다.
 */
async function qnaMoveMaterial(db, camp, { counts = null, now = new Date(), last = null } = {}) {
  const wo = await _qnaWorkOrder(db, camp.linked_sheet_id, camp.linked_tab_name);
  if (!wo) throw new Error('자리표 오더를 찾지 못했습니다');
  const today = kstDateStr(now);
  const from = today, to = _addDays(last && last > today ? last : today, QNA_MOVE_WINDOW_DAYS);
  const closed = [];
  for (let d = from; d <= to; d = _addDays(d, 1)) if (!_slotDay(wo, d, camp).ok) closed.push(d);
  const { normalizeHolidayList } = require('../utils/worktablePlan');
  const chk = qnaTodayStartCheck(camp, counts, now, { skipWeekends: wo.skip_weekends !== false, holidays: normalizeHolidayList(wo.holidays) });
  const start = require('./campaignState.service').dateOnlyStr(camp.start_date) || null;
  return { from, to, closed, start, today: chk };
}

/**
 * 공고·작업표 잠금 — 작업표(advisory) → 공고(FOR UPDATE) 순서(다른 경로와 같은 순서 — 반대로 잡으면 교착 40P01).
 * 어느 작업표인지는 잠그지 않고 먼저 읽고, 공고를 잠근 뒤 그 연결이 그대로인지 다시 본다.
 * @returns 잠근 공고 행(id·status·연결)
 */
async function _lockQnaCampaign(client, campaignId) {
  const { rows: pre } = await client.query('SELECT linked_sheet_id, linked_tab_name FROM recruit_campaigns WHERE id = $1', [campaignId]);
  if (!pre.length || !pre[0].linked_sheet_id || !pre[0].linked_tab_name) throw Object.assign(new Error('게시 중인 공고가 아닙니다.'), { code: 'not_active' });
  // 작업표 줄 기록(Q&A 제출)과 같은 잠금 — 옮기는 사이 그 줄에 제출이 끼지 않는다
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`sheetless_worktable:${pre[0].linked_sheet_id}:${pre[0].linked_tab_name}`]);
  const { rows: lock } = await client.query('SELECT id, status, linked_sheet_id, linked_tab_name FROM recruit_campaigns WHERE id = $1 FOR UPDATE', [campaignId]);
  if (!lock.length || lock[0].status !== 'active') throw Object.assign(new Error('게시 중인 공고가 아닙니다.'), { code: 'not_active' });
  if (lock[0].linked_sheet_id !== pre[0].linked_sheet_id || lock[0].linked_tab_name !== pre[0].linked_tab_name) {
    throw Object.assign(new Error('그사이 상황이 바뀌었습니다 — 다시 확인해 주세요.'), { code: 'changed' });
  }
  return lock[0];
}

/**
 * 상품(자리 단위)별 하루 건수 — **자리표를 만든 원천** 그대로(321 확정 5 · 추가 모집·옮기기가 같은 함수).
 *   원천 = 작업오더 상품 목록을 자리표 생성기가 읽는 해석(qnaCalendar.qnaUnitsFromWorkOrder — 선택지 daily · 없으면 오더 daily_count).
 *   단위 키 = 자리표 unit_key 와 같은 규칙(selectionKey). 접수 뒤 이 칸은 잠긴다(_qnaCalendarLocked · 상품 일건수 바꾸기도 Q&A 거절).
 * ★ PR #1839 리뷰 반영(Codex P2) — 종전에는 지금 자리표의 날짜 분포에서 하루 최대치를 다시 쟀다. 옮기기로 분포가 흩어지면
 *   최대치가 내려가 되돌리기가 막히고 추가 모집 용량도 줄었다. 바뀌는 자리 날짜가 아니라 바뀌지 않는 원천을 읽는다.
 * @returns Map(unit_key → 하루 건수 ≥1) — 원천에 없거나 0 인 상품은 칸이 없다(부르는 쪽이 거절 · fail-closed)
 */
function _unitDailyCap(wo) {
  let units = [];
  try { units = require('../utils/qnaCalendar').qnaUnitsFromWorkOrder(wo || {}).units || []; } catch (_) { units = []; }
  const out = new Map();
  for (const u of units) if (u && u.unitKey && u.daily > 0) out.set(u.unitKey, u.daily);
  return out;
}

/**
 * 자리·작업표 줄의 날짜를 옮긴다(트랜잭션 안 · 잠금 뒤). moves = [{slot:{id,seq}, date, label}]
 * ★ 새 자리·새 줄을 만들지 않고 그 줄의 진행일자만 바꾼다(줄 수·총원 불변 · 주문 붙은 줄은 건드리지 않음).
 * ★ 빈 줄이 살아 있는 자리만 옮긴다 — 잠금 안에서 줄이 안 움직이면 상황이 바뀐 것이다(throw → 부르는 쪽이 전부 되돌린다).
 * @param bumpRound  추가 모집 = 회차 +1 · 조절 창 옮기기 = 그대로
 */
async function _moveSlotRows(client, { sheetId, tabName }, moves, { by, bumpRound }) {
  const { QNA_DATE_HEADER } = require('../utils/worktablePlan');
  let moved = 0;
  for (const m of moves) {
    const s = m.slot;
    if (bumpRound) await client.query(`UPDATE qna_slots SET slot_date = $2::date, round = round + 1, updated_at = NOW() WHERE id = $1`, [s.id, m.date]);
    else await client.query(`UPDATE qna_slots SET slot_date = $2::date, updated_at = NOW() WHERE id = $1`, [s.id, m.date]);
    if (s.seq != null) {
      const mv = await client.query(
        `UPDATE campaign_participants
            SET start_date = $4, row_json = jsonb_set(COALESCE(row_json, '{}'::jsonb), ARRAY[$5::text], to_jsonb($4::text), true),
                updated_by = $6, updated_at = NOW()
          WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3 AND deleted_at IS NULL AND order_submission_id IS NULL`,
        [sheetId, tabName, s.seq, m.label, QNA_DATE_HEADER, String(by).slice(0, 100)]);
      if (mv.rowCount !== 1) throw Object.assign(new Error('그사이 상황이 바뀌었습니다 — 다시 확인해 주세요.'), { code: 'changed' });
    }
    moved++;
  }
  return moved;
}

/** 커밋 뒤 작업보드 장부를 새 날짜로 다시 만든다(실패해도 반영은 유효 — 다음 갱신이 맞춘다). */
async function _rebuildAfterMove(sheetId, tabName, by) {
  try { await require('./sheetlessLedger.service').rebuildLedgers({ sheetId, tabName, by }); }
  catch (e) { logger.warn(`[qnaSlots] 자리 옮긴 뒤 장부 갱신 실패(다음 갱신이 맞춘다) by=${by}: ${e.message}`); }
}

/**
 * 화면이 보낸 날짜별 증감 검사(쓰기 전) — [{date, n, movable?}] → 정규화. 틀리면 qna_move_bad/empty.
 *   n < 0 = 그날 빈 자리 n개 빼기(movable = 화면이 본 그날 옮길 수 있는 빈 자리 수 — 필수) · n > 0 = 그날로 n개 더하기.
 * ★ PR #1839 리뷰 반영(Codex P2) — 화면은 「어느 날에서 어느 날로」 짝짓지 않는다(날짜 순 짝짓기는 가능한 재배치를 거절했다).
 *   어느 빈 자리를 어느 날로 보낼지는 서버가 잠근 뒤 한꺼번에 정한다(_assignQnaMoves).
 */
function _normalizeDays(days) {
  if (!Array.isArray(days) || !days.length) throw _qerr('옮길 자리가 없습니다.', 'qna_move_empty');
  if (days.length > QNA_MOVE_MAX) throw _qerr(`한 번에 ${QNA_MOVE_MAX}일까지만 바꿀 수 있습니다.`, 'qna_move_bad');
  const froms = new Map(), tos = new Map();
  let minus = 0, plus = 0;
  for (const x of days) {
    const date = String((x && x.date) || '').trim(), n = Number(x && x.n);
    if (!_YMD.test(date)) throw _qerr('날짜 형식이 올바르지 않습니다.', 'qna_move_bad');
    if (froms.has(date) || tos.has(date)) throw _qerr(`${_md(date)}이 두 번 들어 있습니다 — 새로고침한 뒤 다시 옮겨 주세요.`, 'qna_move_bad');
    if (!Number.isInteger(n) || n === 0 || Math.abs(n) > QNA_MOVE_MAX_N) throw _qerr('옮길 자리 수가 올바르지 않습니다.', 'qna_move_bad');
    if (n < 0) {
      const movable = Number(x && x.movable);
      if (x == null || x.movable == null || !Number.isInteger(movable) || movable < 0) throw _qerr('화면이 본 빈 자리 수가 없습니다 — 새로고침한 뒤 다시 옮겨 주세요.', 'qna_move_bad');
      if (-n > movable) throw _qerr(`${_md(date)}의 빈 자리(${movable}개)보다 많이 옮길 수 없습니다.`, 'qna_move_bad');
      froms.set(date, { need: -n, movable }); minus += -n;
    } else { tos.set(date, n); plus += n; }
  }
  if (!minus || minus !== plus) throw _qerr(`뺀 자리(${minus}개)와 더한 자리(${plus}개)가 같아야 옮길 수 있습니다.`, 'qna_move_bad');
  if (minus > QNA_MOVE_MAX_N) throw _qerr(`한 번에 ${QNA_MOVE_MAX_N}개까지만 옮길 수 있습니다.`, 'qna_move_bad');
  const sortMap = m => new Map([...m].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
  return { froms: sortMap(froms), tos: sortMap(tos), total: minus };
}

const QNA_MOVE_SEARCH_BUDGET = 2000000;   // 배정 탐색 상한(간선 완화 횟수) — 넘으면 거절(qna_move_too_big · 나눠서 옮기게)

/**
 * 빈 자리 배정(순수 · 쓰기 0) — 빼는 날마다 정확히 need 개, 받는 날마다 정확히 need 개, 받는 날 상품별 하루 건수(cap − 이미 있는 수)
 * · 공개 자리는 그 상품의 그날 공개가 없을 때 1개까지(공개글 하루 1건 · qnaCalendar 규칙)를 모두 지키는 배정을 찾는다.
 *   방법 = 최소 비용 최대 유량(작은 규모 · 결정적 — 같은 입력이면 언제나 같은 결과). 해가 있으면 반드시 찾는다(날짜 순 짝짓기 아님).
 *   해가 여러 개면 비공개 자리 → 상품 순서(unit_idx) → 상품 안 순번(unit_seq)을 먼저 옮긴다(비용 = 그날 후보 순서의 자리 묶음 순위).
 * @param cand   Map(from → 그날 옮길 수 있는 빈 자리[] — 비공개 먼저·unit_idx·unit_seq 순)
 * @param froms  Map(from → {need}) · tos Map(to → need) · occ Map('to|unit' → {n,pub}) · cap Map(unit → 하루 건수)
 * @returns {{ ok:true, plan:Array<{slot,from,to}> } | { ok:false, placed:number }}
 */
function _assignQnaMoves({ cand, froms, tos, occ, cap, budget = QNA_MOVE_SEARCH_BUDGET }) {
  const nodes = [];   // 정점 = 간선 목록 index 배열
  const E = [];       // 간선 {to, cap, cost, rev}
  const node = () => { nodes.push([]); return nodes.length - 1; };
  const edge = (u, v, c, w) => {
    nodes[u].push(E.length); E.push({ to: v, cap: c, cost: w });
    nodes[v].push(E.length); E.push({ to: u, cap: 0, cost: -w });
    return E.length - 2;
  };
  const S = node(), T = node();
  const toList = [...tos.keys()];
  const destNode = new Map();   // to → 정점
  for (const t of toList) { const d = node(); destNode.set(t, d); edge(d, T, tos.get(t), 0); }
  const unitNode = new Map();   // 'to|unit' → 정점(그날 그 상품 칸)
  const pubNode = new Map();    // 'to|unit' → 정점(그날 그 상품 공개 칸)
  const unitAt = (t, u) => {
    const k = t + '|' + u;
    if (!unitNode.has(k)) {
      const o = occ.get(k) || { n: 0, pub: 0 };
      const x = node(); unitNode.set(k, x); edge(x, destNode.get(t), Math.max(0, (cap.get(u) || 0) - o.n), 0);
    }
    return unitNode.get(k);
  };
  const pubAt = (t, u) => {
    const k = t + '|' + u;
    if (!pubNode.has(k)) {
      const o = occ.get(k) || { n: 0, pub: 0 };
      const x = node(); pubNode.set(k, x); edge(x, unitAt(t, u), o.pub > 0 ? 0 : 1, 0);
    }
    return pubNode.get(k);
  };
  const BIG = 1000000;
  const groups = [];   // {from, rows, edgeIn, outs:[{to, e}]}
  for (const [f, fr] of froms) {
    const fn = node(); edge(S, fn, fr.need, 0);
    const byKey = new Map();
    for (const s of cand.get(f) || []) {
      const k = s.unit_key + '|' + (s.visibility === 'public' ? 'P' : 'R');
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(s);
    }
    let rank = 0;
    for (const [, rows] of byKey) {   // Map 은 넣은 순서 = 후보 순서(비공개 먼저 · unit_idx · unit_seq)
      const pub = rows[0].visibility === 'public', u = rows[0].unit_key;
      const g = node();
      const ge = edge(fn, g, rows.length, (pub ? BIG : 0) + (rank++));
      const outs = [];
      for (const t of toList) {
        const o = occ.get(t + '|' + u) || { n: 0, pub: 0 };
        if ((cap.get(u) || 0) - o.n <= 0) continue;   // 그날 그 상품은 이미 찼다
        if (pub && o.pub > 0) continue;                // 그날 그 상품 공개가 이미 있다
        outs.push({ to: t, e: edge(g, pub ? pubAt(t, u) : unitAt(t, u), rows.length, 0) });
      }
      groups.push({ from: f, rows, ge, outs });
    }
  }
  // 최소 비용 경로로 하나씩 흘린다(SPFA — 되돌림 간선의 음수 비용 처리) · 탐색 상한
  let flow = 0, work = 0;
  const need = [...froms.values()].reduce((a, x) => a + x.need, 0);
  while (flow < need) {
    const dist = new Array(nodes.length).fill(Infinity), prevE = new Array(nodes.length).fill(-1), inQ = new Array(nodes.length).fill(false);
    dist[S] = 0; const q = [S]; inQ[S] = true;
    for (let h = 0; h < q.length; h++) {
      const u = q[h]; inQ[u] = false;
      for (const ei of nodes[u]) {
        if (++work > budget) throw _qerr('한 번에 옮기기에는 고른 자리가 너무 많습니다 — 나눠서 옮겨 주세요.', 'qna_move_too_big');
        const e = E[ei];
        if (e.cap > 0 && dist[u] + e.cost < dist[e.to]) {
          dist[e.to] = dist[u] + e.cost; prevE[e.to] = ei;
          if (!inQ[e.to]) { inQ[e.to] = true; q.push(e.to); }
        }
      }
    }
    if (dist[T] === Infinity) break;
    let add = Infinity;
    for (let v = T; v !== S; v = E[prevE[v] ^ 1].to) add = Math.min(add, E[prevE[v]].cap);
    for (let v = T; v !== S; v = E[prevE[v] ^ 1].to) { E[prevE[v]].cap -= add; E[prevE[v] ^ 1].cap += add; }
    flow += add;
  }
  if (flow < need) return { ok: false, placed: flow };
  // 흐른 양 = 그 묶음에서 그 날로 보낼 수 → 묶음 안 순번 순으로 자리를 고른다
  const plan = [];
  for (const g of groups) {
    let i = 0;
    for (const o of g.outs) {
      const k = E[o.e ^ 1].cap;   // 되돌림 간선 용량 = 흐른 양
      for (let c = 0; c < k; c++) plan.push({ slot: g.rows[i++], from: g.from, to: o.to });
    }
  }
  return { ok: true, plan };
}

/**
 * 조절 창 [확정 저장] — 빈 자리 옮기기(공고 하나 · 독립 트랜잭션).
 * @param days   [{date, n, movable?}] — 날짜별 증감(n<0 빼기 · n>0 더하기) · movable = 화면이 본 그날 옮길 수 있는 빈 자리 수(빼는 날 필수)
 * @param total  화면이 본 총 자리 수(없으면 검사 안 함)
 * @returns {{ok:true, moved:number, moves:Array<{from,to,n,units:Array<{name,n}>}>}}  실패는 throw(e.code)
 */
async function moveQnaSlots({ campaignId, days, total = null, actor = 'admin', now: nowIn = null, clock = null } = {}) {
  const { froms, tos } = _normalizeDays(days);
  const toList = [...tos.keys()];
  if (total != null && !Number.isInteger(Number(total))) throw _qerr('총 자리 수가 올바르지 않습니다.', 'qna_move_bad');
  const client = await _pool().connect();
  try {
    await client.query('BEGIN');
    const lock = await _lockQnaCampaign(client, campaignId);
    const now = clock ? clock() : (nowIn || new Date());   // ★ 잠근 뒤 시각 하나로 판정한다
    const today = kstDateStr(now);
    const sheetId = lock.linked_sheet_id, tabName = lock.linked_tab_name;
    const wo = await _qnaWorkOrder(client, sheetId, tabName);
    if (!wo) throw _qerr('Q&A 자리표가 있는 공고가 아닙니다.', 'not_qna');
    if (total != null) {
      const { rows: tr } = await client.query(
        `SELECT COUNT(*) FILTER (WHERE status <> 'cancelled')::int AS n FROM qna_slots WHERE sheet_id = $1 AND tab_name = $2`, [sheetId, tabName]);
      if ((tr[0] && tr[0].n) !== Number(total)) throw _qerr('그사이 자리표가 바뀌었습니다 — 최신 자리로 다시 불러왔으니 다시 옮겨 주세요.', 'qna_move_stale');
    }
    const { rows: cr } = await client.query('SELECT * FROM recruit_campaigns WHERE id = $1', [campaignId]);
    // ★ 리뷰 반영(Codex P2) — 공고 시작일 = 정원 판정(computeCampaignState)과 같은 출처(start_date · dateOnlyStr)
    const startDate = require('./campaignState.service').dateOnlyStr(cr[0] && cr[0].start_date);
    // 받는 날 — 지난 날 · 공고 시작일 전 · 쉬는 날 · (오늘이면) 신청 마감 뒤는 막는다
    const labels = new Map();
    for (const d of toList) {
      if (d < today) throw _qerr(`지난 날(${_md(d)})로는 옮길 수 없습니다.`, 'qna_move_past');
      if (startDate && d < startDate) throw _qerr(`공고 시작일(${_md(startDate)}) 전인 ${_md(d)}로는 옮길 수 없습니다 — 그날은 아무도 신청할 수 없습니다.`, 'qna_move_before_start');
      const sd = _slotDay(wo, d, cr[0]);
      if (!sd.ok) throw _qerr(`${_md(d)}은 오더의 휴무일·주말이라 자리를 둘 수 없습니다.`, 'qna_move_closed_day');
      labels.set(d, sd.label);
    }
    if (tos.has(today)) {
      let counts = null;
      await client.query('SAVEPOINT qna_move_counts');
      try {
        counts = (await require('./campaignState.service').fetchCampaignCounts(client, [campaignId], now)).get(campaignId) || null;
        await client.query('RELEASE SAVEPOINT qna_move_counts');
      } catch (e) {
        await client.query('ROLLBACK TO SAVEPOINT qna_move_counts');
        logger.warn(`[qnaSlots] 자리 옮기기 — 정원 재료 조회 실패(오늘로는 막음) camp=${campaignId}: ${e.message}`);
      }
      const { normalizeHolidayList } = require('../utils/worktablePlan');
      const chk = qnaTodayStartCheck(cr[0], counts, now, { skipWeekends: wo.skip_weekends !== false, holidays: normalizeHolidayList(wo.holidays) });
      if (!chk.ok) throw _qerr(String(chk.why || '').replace('오늘부터 열 수 없습니다', '오늘로 옮길 수 없습니다'), 'qna_move_today');
    }
    // 빼는 날 — 잠근 뒤 그날 옮길 수 있는 빈 자리(화면이 본 수와 같아야)
    const cand = new Map();
    for (const [d, f] of froms) {
      const { rows } = await client.query(
        `SELECT s.id, s.seq, s.unit_key, s.unit_seq, s.visibility, s.product_name, s.option1_value, s.option2_value
           FROM qna_slots s
          WHERE s.sheet_id = $1 AND s.tab_name = $2 AND s.slot_date = $3::date AND ${_movableSql('s')}
          ORDER BY (s.visibility = 'public'), s.unit_idx, s.unit_seq, s.id
          FOR UPDATE OF s`, [sheetId, tabName, d]);
      if (rows.length !== f.movable) throw _qerr(`그사이 ${_md(d)}의 빈 자리가 바뀌었습니다(지금 ${rows.length}개) — 최신 자리로 다시 불러왔으니 다시 옮겨 주세요.`, 'qna_move_stale');
      cand.set(d, rows);
    }
    // 상품별 하루 건수 = 자리표를 만든 원천(리뷰 반영) — 옮길 후보 상품의 원천이 없으면 거절(fail-closed)
    const cap = _unitDailyCap(wo);
    for (const [, rows] of cand) {
      const miss = rows.find(s => !cap.has(s.unit_key));
      if (miss) throw _qerr(`「${miss.unit_key}」의 하루 건수를 오더에서 확인하지 못해 옮기지 않았습니다.`, 'qna_move_capacity_unknown');
    }
    // 받는 날 상품별 자리 수(하루 건수 · 공개 1건)
    const { rows: occRows } = await client.query(
      `SELECT to_char(slot_date, 'YYYY-MM-DD') AS d, unit_key, COUNT(*)::int AS n,
              COUNT(*) FILTER (WHERE visibility = 'public')::int AS pub
         FROM qna_slots WHERE sheet_id = $1 AND tab_name = $2 AND status <> 'cancelled' AND slot_date = ANY($3::date[])
        GROUP BY 1, 2`, [sheetId, tabName, toList]);
    const occ = new Map(occRows.map(r => [r.d + '|' + r.unit_key, { n: r.n, pub: r.pub }]));
    // ★ 리뷰 반영(Codex P2) — 고른 날짜 전체를 한꺼번에 배정(날짜 순 짝짓기 아님 · 해가 있으면 찾는다)
    const got = _assignQnaMoves({ cand, froms, tos, occ, cap });
    if (!got.ok) {
      const want = [...tos.values()].reduce((a, n) => a + n, 0);
      throw _qerr(`고른 날(${toList.map(_md).join('·')})은 상품별 하루 건수가 이미 차서 빈 자리 ${want}개를 다 옮길 수 없습니다(들어갈 수 있는 수 ${got.placed}개).`, 'qna_move_no_room');
    }
    const plan = got.plan.map(p => ({ slot: p.slot, date: p.to, label: labels.get(p.to), from: p.from }));
    // 기록·응답 = 「빼는 날 → 받는 날, n개(상품별)」 — 빼는 날·받는 날 순
    const by = new Map();
    for (const p of plan) {
      const k = p.from + '|' + p.date;
      if (!by.has(k)) by.set(k, { from: p.from, to: p.date, n: 0, units: new Map() });
      const x = by.get(k), s = p.slot;
      const name = [s.product_name, s.option1_value, s.option2_value].map(v => String(v || '').trim()).filter(Boolean).join(' · ') || s.unit_key;
      x.n++; x.units.set(name, (x.units.get(name) || 0) + 1);
    }
    const summary = [...by.values()].sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : 1))
      .map(x => ({ from: x.from, to: x.to, n: x.n, units: [...x.units].map(([name, n]) => ({ name, n })) }));
    const moved = await _moveSlotRows(client, { sheetId, tabName }, plan, { by: 'qna-move', bumpRound: false });
    await client.query(
      `INSERT INTO campaign_plan_events (campaign_id, actor, action, detail) VALUES ($1,$2,'qna_move',$3::jsonb)`,
      [campaignId, String(actor).slice(0, 100), JSON.stringify({ after: today, total: total != null ? Number(total) : null, moved,
        days: [...froms].map(([date, f]) => ({ date, n: -f.need })).concat([...tos].map(([date, n]) => ({ date, n }))), moves: summary })]);
    await client.query('COMMIT');
    await _rebuildAfterMove(sheetId, tabName, 'qna-move');
    logger.info(`[qnaSlots] 조절 창 자리 옮기기 camp=${campaignId} moved=${moved} by=${actor}`);
    return { ok: true, moved, moves: summary };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    throw e;
  } finally {
    client.release();
  }
}

/**
 * 결정 하나 반영(공고마다 독립 트랜잭션 — 부르는 쪽이 BEGIN/COMMIT 하지 않는다).
 * @returns {{ok:true, moved?:number, lapsed?:number}}  실패는 throw(e.code 있음 = 사람에게 보일 말)
 */
async function applyQnaEnd({ campaignId, action, end, start = null, actor = 'admin', now: nowIn = null, clock = null } = {}) {
  if (!QNA_END_ACTIONS[action]) throw Object.assign(new Error('잘못된 결정입니다.'), { code: 'bad_action' });
  // 결정 377 — 시작일(없음 = 내일부터 · 옛 화면). 모르는 값은 막는다(조용히 내일로 접지 않는다)
  if (start != null && !QNA_EXTRA_STARTS.includes(start)) throw Object.assign(new Error('시작일을 다시 골라 주세요.'), { code: 'bad_start' });
  const client = await _pool().connect();
  try {
    await client.query('BEGIN');
    // ★ 잠금 순서 = 작업표 → 공고 — 조절 창 옮기기(moveQnaSlots)와 같은 함수(결정 379 · 사본 0)
    await _lockQnaCampaign(client, campaignId);
    /* ★ 결정 377 — 「지금」은 **잠금을 얻은 뒤** 읽는다. 들어올 때 잰 시각을 쓰면, 마감 직전에 들어와 잠금을 기다리는 사이
         마감이 지나도 오늘로 옮기고 성공이라 답한다(리뷰어는 이미 신청 불가). 이 아래의 정원 재료·오늘 판정·옮길 날짜는
         모두 이 한 시각을 쓴다. clock = 시험용(잠금 뒤 시계), now = 시험용 고정 시각. 운영은 둘 다 없음 = 실제 시계. */
    const now = clock ? clock() : (nowIn || new Date());
    const it = (await listQnaEnds(client, { campaignIds: [campaignId], now }))[0];
    if (!it || (end && String(end) !== it.end)) throw Object.assign(new Error('그사이 상황이 바뀌었습니다 — 다시 확인해 주세요.'), { code: 'changed' });
    const { rows: dup } = await client.query(
      `SELECT 1 FROM campaign_plan_events WHERE campaign_id = $1 AND action = $2 AND detail->>'end' = $3 LIMIT 1`,
      [campaignId, QNA_END_ACTIONS.extra, it.end]);
    if (dup.length) throw Object.assign(new Error('다른 담당자가 방금 처리했습니다.'), { code: 'already' });
    const { rows: wos } = await client.query('SELECT * FROM work_orders WHERE id = $1', [it.workOrderId]);
    const wo = wos[0] || {};
    const shortages = qnaShortages(it, wo);
    let moved = 0, lapsed = 0, extraFrom = null, skipped = [];
    if (action === 'extra') {
      const { normalizeHolidayList } = require('../utils/worktablePlan');
      /* ★ 결정 377 — 시작일은 **잠근 뒤** 이 트랜잭션에서 다시 잰다(화면 값 불신).
           재료 = 정원 판정 깔때기(fetchCampaignCounts — 오늘 자리 수). 실패는 SAVEPOINT 로 가둔다:
           오늘부터 = 거절(모르면 열지 않는다) · 내일부터 = 종전 그대로.
         ★ 결정 379 — 0명 휴무일 건너뛰기는 없앴다(Q&A 는 날짜별 계획을 판정에 쓰지 않는다). */
      let counts = null;
      await client.query('SAVEPOINT qna_extra_counts');
      try {
        counts = (await require('./campaignState.service').fetchCampaignCounts(client, [campaignId], now)).get(campaignId) || null;
        await client.query('RELEASE SAVEPOINT qna_extra_counts');
      } catch (e) {
        await client.query('ROLLBACK TO SAVEPOINT qna_extra_counts');
        logger.warn(`[qnaSlots] 추가 모집 — 정원 재료 조회 실패 camp=${campaignId}: ${e.message}`);
      }
      const today = kstDateStr(now);
      const { rows: cr } = await client.query('SELECT * FROM recruit_campaigns WHERE id = $1', [campaignId]);
      if (start === 'today') {
        const chk = qnaTodayStartCheck(cr[0], counts, now, { skipWeekends: wo.skip_weekends !== false, holidays: normalizeHolidayList(wo.holidays) });
        if (!chk.ok) throw Object.assign(new Error(chk.why), { code: 'today_' + chk.code });
        extraFrom = today;
      } else {
        extraFrom = kstDateStr(new Date(now.getTime() + DAY_MS));
      }
      const plan = await qnaExtraPlan(client, it, wo, { startDate: extraFrom, openDate: _openDate(cr[0]) });
      skipped = plan.skipped;
      // 자리·작업표 줄 날짜 옮기기 = 조절 창 옮기기와 같은 함수(결정 379) — 줄이 안 움직이면 전부 되돌린다
      moved = await _moveSlotRows(client, { sheetId: it.sheetId, tabName: it.tabName }, plan.moves, { by: 'qna-extra', bumpRound: true });
    } else {
      const r = await client.query(
        `UPDATE qna_slots s SET status = 'lapsed', updated_at = NOW()
          WHERE s.id = ANY($1::bigint[]) AND ${_unfilledSql('s')}`, [it.unfilled.map(s => s.id)]);
      lapsed = r.rowCount;
      await client.query(`UPDATE recruit_campaigns SET status = 'closed', updated_at = NOW() WHERE id = $1`, [campaignId]);
    }
    await client.query(
      `INSERT INTO campaign_plan_events (campaign_id, actor, action, detail) VALUES ($1,$2,$3,$4::jsonb)`,
      [campaignId, String(actor).slice(0, 100), QNA_END_ACTIONS[action],
       JSON.stringify({ end: it.end, after: kstDateStr(now), shortages, moved, lapsed,
         ...(action === 'extra' ? { start: start === 'today' ? 'today' : 'tomorrow', from: extraFrom, skipped } : {}) })]);
    await client.query('COMMIT');
    // 작업보드 장부를 새 날짜로 다시 만든다(커밋 뒤 · 실패해도 결정은 유효 — 다음 갱신이 맞춘다 · 옮기기와 같은 함수)
    if (action === 'extra') await _rebuildAfterMove(it.sheetId, it.tabName, 'qna-extra');
    logger.info(`[qnaSlots] 일정 끝 ${action} camp=${campaignId} end=${it.end} moved=${moved} lapsed=${lapsed}`);
    return { ok: true, moved, lapsed, title: it.title, total: it.unfilled.length, ...(action === 'extra' ? { from: extraFrom, skipped } : {}) };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    throw e;
  } finally {
    client.release();
  }
}

/* ══════════════════════════════════════════════════════════════════════════════
   3단계 — 캡처 기한 넘긴 신청 정리 (사용자 확정 7 · 결정 321)
   제출 버튼(줄 기록)은 캡처 전에 신청을 확정한다(그래야 캡처를 올릴 줄이 생긴다). 그래서 기한까지 캡처를 안 올리면
   확정된 채 자리를 쥐고 있게 된다 → 기한(+유예 30초 +여유 2분)이 지나도 캡처가 없으면 「줄 삭제」와 같은 길로 푼다:
   주문 취소 + 신청 취소 + 그 줄 삭제 + **같은 날·같은 자리의 빈 줄 보충**(자리표가 새 줄을 가리킴 — trackB.hideWorkdeskRow).
   ★ 판정 = 그 줄의 캡처 제출 여부 — 작업표 줄(campaign_participants.is_submitted · 진실원본)과 색인(review_index) 중
     **하나라도** 냈다고 하면 낸 것(안전한 쪽 — 낸 사람의 자리를 푸는 것이 가장 나쁘다). 리뷰어 화면 captureDone 과 같은 기준.
   ★ 줄 리비전을 넘긴다 — 목록을 읽은 뒤 그 줄이 바뀌었으면(캡처 반영 등) 건너뛴다(다음 주기에 다시 본다).
   ★ 끄는 스위치 `QNA_CAPTURE_SWEEP=0`(자리를 풀지 않을 뿐 — 다른 동작 불변).
   ══════════════════════════════════════════════════════════════════════════════ */
const QNA_CAPTURE_SWEEP_BUFFER_SEC = 120;

async function listQnaCaptureTimeouts(db, { limit = 20 } = {}) {
  const grace = require('./campaignHold.service').HOLD_GRACE_SEC;
  const { rows } = await (db || _pool()).query(
    `SELECT ca.id AS app_id, ca.order_submission_id::text AS order_submission_id,
            cp.id AS row_id, cp.updated_at::text AS revision, s.sheet_id, s.tab_name, s.seq
       FROM campaign_applications ca
       JOIN qna_slots s ON s.id = ca.qna_slot_id
       JOIN campaign_participants cp
         ON cp.sheet_id = s.sheet_id AND cp.tab_name = s.tab_name AND cp.seq = s.seq
        AND cp.deleted_at IS NULL AND cp.order_submission_id = ca.order_submission_id
      WHERE ca.status = 'submitted' AND ca.qna_slot_id IS NOT NULL
        AND ca.expires_at <= NOW() - make_interval(secs => $1)
        AND cp.is_submitted IS NOT TRUE   -- 캡처 제출의 진실원본 = 작업표 줄(색인은 재생성 때 지워질 수 있다)
        AND NOT EXISTS (SELECT 1 FROM review_index ri
                         WHERE ri.sheet_id = s.sheet_id AND ri.tab_name = s.tab_name AND ri.row_index = s.seq
                           AND ri.is_submitted = TRUE)
      ORDER BY ca.id
      LIMIT $2`, [grace + QNA_CAPTURE_SWEEP_BUFFER_SEC, Math.max(1, Number(limit) || 20)]);
  return rows;
}

async function sweepQnaCaptureTimeouts({ db = null, limit = 20 } = {}) {
  if (process.env.QNA_CAPTURE_SWEEP === '0') return { off: true, released: 0 };
  const due = await listQnaCaptureTimeouts(db, { limit });
  let released = 0, failed = 0;   // ★ 'skipped' 는 withJobLock 의 「잠금 양보」 표식과 겹쳐 쓰지 않는다
  for (const r of due) {
    try {
      const out = await require('./trackB.service').hideWorkdeskRow({
        sheetId: r.sheet_id, tabName: r.tab_name, rowId: r.row_id, by: 'qna-capture-timeout', expectedRevision: r.revision });
      if (out && out.ok) {
        released++;
        logger.info(`[qnaSlots] 캡처 기한 넘김 — 자리 풀기 app=${r.app_id} os=${r.order_submission_id} tab=${r.tab_name} seq=${r.seq} → 새 줄 ${out.replacementSeq || '-'}`);
      } else {
        failed++;
        logger.warn(`[qnaSlots] 캡처 기한 넘김 정리 건너뜀 app=${r.app_id} seq=${r.seq}: ${(out && out.error) || 'unknown'}`);
      }
    } catch (e) {
      failed++;
      logger.warn(`[qnaSlots] 캡처 기한 넘김 정리 실패 app=${r.app_id} seq=${r.seq}: ${e.message}`);
    }
  }
  return { released, failed };
}

module.exports = { insertCalendar, isQnaTab, isQnaCampaign, isBoundRow, boundSeqs, boundRowSql, calendarForTab, verifyRowsMatchPlan, repairCalendarIfMissing,
  QNA_SUBMIT_MIN, QNA_APPLY_CUTOFF_MIN, kstDateStr, nextKstMidnight, qnaHoldExpiry, qnaApplyClosed, qnaApplyCutoffAt,
  qnaOptKeyMap, loadTodayByCampaign, pickSlotInTx, bindSlotForApply, publicSlotView, slotForApplication,
  QNA_END_ACTIONS, listQnaEnds, qnaShortages, applyQnaEnd,
  QNA_EXTRA_STARTS, qnaTodayStartCheck, qnaExtraPlan, qnaExtraStartOptions, qnaPlanView,
  QNA_MOVE_MAX, QNA_MOVE_WINDOW_DAYS, qnaMoveMaterial, moveQnaSlots, _assignQnaMoves, _unitDailyCap,
  QNA_CAPTURE_SWEEP_BUFFER_SEC, listQnaCaptureTimeouts, sweepQnaCaptureTimeouts };
