'use strict';
/**
 * 회귀가드 — 허브 「광고주 요약 통로」 서비스 (T2 개인정보 · T3 읽기 전용 실행 · T4 단일 출처 동등 · T5 상자 · T6 없는 번호 ·
 *               T7 날짜 · T8 부분 실패 · T10 보고서 · 30초 캐시)
 *
 * 실행: node tests/hubSummary.test.js   (PGlite — 저장소 migrations 전부 그대로 · 외부 호출 0 · 가짜 자료)
 *   낱개로: cd server && PGLITE_MODULE=$(node -e "console.log(require.resolve('@electric-sql/pglite'))") node tests/hubSummary.test.js
 *
 * ★ 이 서비스가 부르는 기존 단일 출처(finishedTabsMap · tabStatsMap · finishCandidate · openRequestCounts)는 **진짜 함수 그대로** 돈다.
 *   시험이 판정을 다시 짜지 않는다 — 기대값은 명세 5절의 정의 표(독립 기준)와 손으로 센 숫자다.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const SERVER = path.join(__dirname, '..');
let pass = 0, fail = 0;
async function ta(name, fn) {
  try { await fn(); console.log('  ✓ ' + name); pass++; }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.stack || e)); fail++; }
}

async function openDb() {
  const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
  const db = new PGlite();
  const dir = path.join(SERVER, 'migrations');
  const strip = sql => sql.replace(/CREATE EXTENSION[^;]*;/gi, '').replace(/CREATE INDEX[^;]*gin_trgm_ops[^;]*;/gi, '');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    const sql = fs.readFileSync(path.join(dir, f), 'utf8');
    try { await db.exec(sql); } catch (_) { try { await db.exec(strip(sql)); } catch (_) { /* 이 시험과 무관한 파일(확장 기능 필요) */ } }
  }
  return db;
}

/* 운영에 없는 칸을 시험 자료에 심지 않는다 — 표는 전부 저장소 migrations 가 만든 것이다. */
const adv = k => `aaaaaaaa-${String(k).padStart(4, '0')}-4000-8000-000000000000`;
const CANARY = 'CANARY';
const PHONE8 = '99887766';
const HEADERS = JSON.stringify(['번호', '수취인', '리뷰제출', '입금일자']);

(async () => {
  console.log('\n▶ hubSummary 서비스 회귀가드\n');
  const db = await openDb();
  const allSql = [], mineSql = [];
  let failOn = null;
  const run = async (sql, params) => {
    allSql.push(String(sql));
    if (failOn && failOn.test(String(sql))) throw new Error('injected failure');
    return db.query(sql, params || []);
  };
  const pool = require('../src/db/pool');
  pool.query = run; pool.connect = async () => ({ query: run, release() {} });
  const myDb = { query: async (sql, params) => { mineSql.push(String(sql)); return run(sql, params); } };

  const trackB = require('../src/services/trackB.service');
  const quota = require('../src/services/linkedRecruitQuota.service');
  const hub = require('../src/services/hubSummary.service');
  const responses = [];

  /* ── 시험 자료 만들기 ─────────────────────────────────── */
  let seq = 0;
  async function mkOrder(o) {
    seq++;
    const id = o.id || 'wo_t' + String(seq).padStart(8, '0');
    await db.query(
      `INSERT INTO work_orders (id, title, status, start_date, sales_id, intranet_advertiser_id, intranet_advertiser_name, intranet_advertiser_contact,
         intranet_advertiser_business_number, created_by, manager_name, work_manager, chat_room_url, admin_memo, product_url, special_notes,
         linked_tab_sheet_id, linked_tab_name, linked_campaign_id, deleted_at, tab_deleted_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
      [id, CANARY + '_제목_' + id, o.status || 'reviewing', o.start || null, o.sales === undefined ? 'SALES-' + id : o.sales, o.adv || '',
        CANARY + '_광고주이름', CANARY + '_010-1234-5678', CANARY + '_1234567890', CANARY + '_작성자', CANARY + '_담당', CANARY + '_작업담당',
        'https://' + CANARY + '.example/chat', CANARY + '_메모', 'https://' + CANARY + '.example/p', CANARY + '_특이',
        o.sheet || '', o.tab || '', o.campaign || '', o.deleted ? '2026-12-01T00:00:00Z' : null, o.tabDeleted ? '2026-12-02T00:00:00Z' : null]);
    return id;
  }
  const link = (wo, sheet, tab) => db.query(`INSERT INTO trackb_work_order_links (sheet_id, tab_name, work_order_id) VALUES ($1,$2,$3)`, [sheet, tab, wo]);
  async function mkTab(o) {
    const { sheet, tab } = o; const gid = o.gid || 'g_' + tab;
    const total = o.total || 0, submitted = o.submitted || 0, paid = o.paid || 0;
    await db.query(`INSERT INTO raw_sheet_tabs (sheet_id, spreadsheet_title, tab_gid, tab_name, row_count, is_system_tab, detected_headers, mirrored_at)
                    VALUES ($1,$2,$3,$4,$5,FALSE,$6::jsonb,NOW())`, [sheet, CANARY + '_시트', gid, tab, total, HEADERS]);
    if (!o.noConfig) await db.query(`INSERT INTO tab_configs (sheet_id, tab_name, tab_gid, sheetless, is_closed, manager, display_name, folder_url)
                    VALUES ($1,$2,$3,TRUE,$4,$5,$6,$7)`, [sheet, tab, gid, !!o.closed, CANARY + '_매니저', CANARY + '_표시', 'https://' + CANARY + '.example/f']);
    if (total) {
      await db.query(
        `INSERT INTO campaign_participants (sheet_id, tab_gid, tab_name, seq, reviewer_name, recipient_name, phone8, is_submitted, is_paid, source, submit_col, submit_col2, row_json, active)
         SELECT $1,$2,$3, g, $4||g, $4||g, $5, g<=$6, g<=$7, 'worktable', '리뷰제출', '입금일자',
                jsonb_build_object('번호', g::text, '리뷰제출', CASE WHEN g<=$6 THEN 'O' ELSE '' END, '입금일자', CASE WHEN g<=$7 THEN '10/2' ELSE '' END), TRUE
           FROM generate_series(1,$8::int) g`, [sheet, gid, tab, CANARY + '_이름', PHONE8, submitted, paid, total]);
    }
    if (o.finished) await db.query(`INSERT INTO trackb_tab_finished (sheet_id, tab_name, tab_gid, finished_by) VALUES ($1,$2,$3,$4)`, [sheet, tab, gid, CANARY + '_마감자']);
    return { sheet, tab, gid };
  }
  const thread = (sheet, tab, status, o = {}) => db.query(
    `INSERT INTO trackb_tab_threads (sheet_id, tab_name, kind, body, status, author_role, author_name, deleted_at) VALUES ($1,$2,$3,$4,$5,'staff',$6,$7)`,
    [sheet, tab, o.kind || 'request', CANARY + '_본문', o.kind === 'comment' ? null : status, CANARY + '_작성자', o.deleted ? '2026-12-01T00:00:00Z' : null]);
  const company = (id, o = {}) => db.query(
    `INSERT INTO advertisers (id, name, inad_pm, contact, memo, intranet_advertiser_id) VALUES ($1,$2,$3,$4,$5,$6)`,
    [id, CANARY + '_업체_' + id, CANARY + '_담당AE', CANARY + '_연락', CANARY + '_메모', o.intranet || '']);
  const own = (compId, sheet, gid, deleted) => db.query(`INSERT INTO advertiser_campaigns (advertiser_id, sheet_id, tab_gid, deleted_at) VALUES ($1,$2,$3,$4)`, [compId, sheet, gid, deleted ? '2026-12-01T00:00:00Z' : null]);
  const advLink = (compId, o = {}) => db.query(
    `INSERT INTO trackb_advertiser_links (advertiser_id, token, active, created_by, created_at, last_used_at) VALUES ($1,$2,$3,$4,$5,$6)`,
    [compId, CANARY + '_TOKEN_' + compId, o.active !== false, CANARY + '_발급자', o.created || '2026-11-02T01:00:00Z', o.used || null]);
  const notify = (sheet, tab, day, o = {}) => db.query(
    `INSERT INTO trackb_deploy_notify_sends (kind, sheet_id, tab_name, day, advertiser_id, work_kind, state, phone_masked, work_title, message_id, created_by)
     VALUES ($1,$2,$3,$4,'adv_x','review',$5,$6,$7,$8,$9)`, [o.kind || 'auto', sheet, tab, day, o.state || 'accepted', CANARY + '-PHONE', CANARY + '_작업명', CANARY + '_MSG', CANARY + '_발송자']);
  const campaign = (id, o = {}) => db.query(
    `INSERT INTO recruit_campaigns (id, title, source_work_order_id, start_date, archived_at, created_at) VALUES ($1,$2,$3,$4,$5,$6)`,
    [id, CANARY + '_공고', o.source || '', o.start || null, o.archived ? '2026-12-01T00:00:00Z' : null, o.created || '2026-12-01T00:00:00Z']);
  let appSeq = 0;
  const application = (o) => db.query(
    `INSERT INTO campaign_applications (campaign_id, applicant_name, status, receipt_pool_id, booking_slot_id, submitted_at)
     VALUES ($1,$2,$3::text,$4,$5, CASE WHEN $3::text = 'submitted' THEN NOW() END)`,
    ['c_app', CANARY + '_신청자' + (++appSeq), o.status || 'submitted', o.pool || null, o.slot || null]);
  const participantRow = (sheet, tab, rowSeq, submitted) => db.query(
    `INSERT INTO campaign_participants (sheet_id, tab_gid, tab_name, seq, reviewer_name, is_submitted, active, source) VALUES ($1,'g',$2,$3,$4,$5,TRUE,'worktable')`,
    [sheet, tab, rowSeq, CANARY + '_참여자', !!submitted]).then(async r => {
      /* 운영의 참여 장부(reviewer_participations)가 있으면 그것이 「제출했나」의 진실이다 — 제출 완료 줄은 거기도 맞춰 둔다. */
      if (submitted) await db.query(`UPDATE reviewer_participations SET review_obligation_status='fulfilled' WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3 AND lifecycle_status='active'`, [sheet, tab, rowSeq]);
      return r;
    });
  /* 작업표 줄의 색인(review_index) — 알림·리뷰어 「써야 하는 작업」이 읽는 줄. 통로의 review_due 는 이 줄이 기존 판정(canRemind)을 통과해야 센다(명세 5-4 · 보강 3). */
  const idx = (sheet, tab, rowSeq, o = {}) => db.query(
    `INSERT INTO review_index (reviewer_name, sheet_id, tab_gid, tab_name, row_index, is_submitted, submit_col, row_json, round, phone8)
     VALUES ($1,$2,$3,$4,$5,$6,'리뷰제출',$7::jsonb,$8,$9)`,
    [CANARY + '_색인', sheet, o.gid || 'g_' + tab, tab, rowSeq, !!o.submitted,
      JSON.stringify({ '리뷰제출': o.cell !== undefined ? o.cell : (o.submitted ? 'O' : '') }), o.round || null, PHONE8]);
  /* 「미작성 종결」 = review_closed_targets 뷰(읽기 전용) — 원천은 review_reminder_states 의 closed_no_review 줄이다. */
  async function closeTarget(sheet, tab, rowSeq) {
    const { rows } = await db.query(`INSERT INTO order_submissions (sheet_id, tab_name) VALUES ($1,$2) RETURNING id`, [sheet, tab]);
    const id = rows[0].id;
    await db.query(
      `INSERT INTO review_reminder_states (order_submission_id, review_index_id, sheet_id, tab_name, row_index, reviewer_name, phone8, product_name, review_deadline_at, review_status, closed_at)
       VALUES ($1, gen_random_uuid(), $2,$3,$4,$5,$6,$7, NOW(), 'closed_no_review', NOW())`, [id, sheet, tab, rowSeq, CANARY + '_이름', PHONE8, CANARY + '_상품']);
    await db.query(`UPDATE campaign_participants SET order_submission_id=$1 WHERE sheet_id=$2 AND tab_name=$3 AND seq=$4`, [id, sheet, tab, rowSeq]);
  }
  let poolSeq = 0;
  async function receipt(wo, sheet, tab, rowSeq, o = {}) {
    poolSeq++;
    const { rows } = await db.query(
      `INSERT INTO receipt_pool (work_order_id, sheet_id, tab_name, seq, pool_seq, file_id, status, review_deadline, reviewed_at, joined_date)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'2026-12-20') RETURNING id`,
      [wo, sheet, tab, rowSeq, poolSeq, CANARY + '_FILE_' + poolSeq, o.status || 'open', o.deadline || null, o.reviewed ? '2026-12-25T00:00:00Z' : null]);
    if (o.held !== false) await application({ pool: rows[0].id, status: o.appStatus || 'submitted' });
    if (o.row !== undefined) { await participantRow(sheet, tab, rowSeq, o.row === 'submitted'); if (o.index !== false) await idx(sheet, tab, rowSeq, { submitted: o.row === 'submitted' }); }
    if (o.closed) await closeTarget(sheet, tab, rowSeq);
    return rows[0].id;
  }
  let dateSeq = 0;
  async function booking(wo, sheet, tab, rowSeq, o = {}) {
    dateSeq++;
    const { rows } = await db.query(
      `INSERT INTO booking_slots (work_order_id, sheet_id, tab_name, seq, slot_date, date_seq, review_deadline, status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [wo, sheet, tab, rowSeq, o.day || '2026-12-27', dateSeq, o.deadline || null, o.status || 'open']);
    if (o.held) await application({ slot: rows[0].id, status: 'submitted' });
    if (o.row !== undefined) { await participantRow(sheet, tab, rowSeq, o.row === 'submitted'); if (o.index !== false) await idx(sheet, tab, rowSeq, { submitted: o.row === 'submitted' }); }
    if (o.closed) await closeTarget(sheet, tab, rowSeq);
    return rows[0].id;
  }
  let unitSeq = 0;
  const qna = (wo, sheet, tab, day, status = 'open') => db.query(
    `INSERT INTO qna_slots (work_order_id, sheet_id, tab_name, unit_key, unit_seq, slot_date, status, product_name, question_text) VALUES ($1,$2,$3,'u',$4,$5,$6,$7,$8)`,
    [wo, sheet, tab, ++unitSeq, day, status, CANARY + '_상품', CANARY + '_질문']);

  const fresh = () => { trackB.__resetTabStatsCacheForTest(); hub._resetCacheForTest(); };
  async function sum(advId, o = {}) {
    fresh();
    const r = await hub.summarize(advId, { now: o.now || new Date('2026-12-28T03:00:00Z'), db: o.db || myDb, deps: o.deps, cache: o.cache === true });
    responses.push(r);
    return r;
  }
  const NOW1 = new Date('2026-12-28T14:59:59Z');   // KST 2026-12-28 23:59:59
  const NOW2 = new Date('2026-12-28T15:00:00Z');   // KST 2026-12-29 00:00:00

  await campaign('c_app');   // 신청 줄들이 매달리는 공고(어느 오더와도 짝짓지 않는다)

  /* ═══ 시험 자료 기준 확인 — 진짜 단일 출처 함수가 이 자료를 기대대로 읽는지(자료 자체의 검증) ═══ */
  const SB = 'SH_BOX';
  await mkTab({ sheet: SB, tab: 'RUN1', total: 10, submitted: 4, paid: 2 });
  await mkTab({ sheet: SB, tab: 'FINA', total: 5, submitted: 5, paid: 5, finished: true });
  await mkTab({ sheet: SB, tab: 'CAND', total: 10, submitted: 10, paid: 10 });
  await mkTab({ sheet: SB, tab: 'RUN3', total: 20, submitted: 5, paid: 0 });
  await mkTab({ sheet: SB, tab: 'F2', total: 3, submitted: 3, paid: 3, finished: true });
  await mkTab({ sheet: SB, tab: 'F3', total: 3, submitted: 1, paid: 0, closed: true });
  await mkTab({ sheet: SB, tab: 'F4A', total: 2, submitted: 2, paid: 2, finished: true });
  await mkTab({ sheet: SB, tab: 'F4B', total: 2, submitted: 0, paid: 0, closed: true });
  await ta('자료 기준 — 진짜 tabStatsMap · finishedTabsMap · finishCandidate 가 이 자료를 기대대로 읽는다', async () => {
    fresh();
    const st = await trackB.tabStatsMap({ force: true });
    assert.strictEqual(st.ok, true);
    const g = t => st.map[SB + '\t' + t];
    assert.deepStrictEqual([g('RUN1').total, g('RUN1').submitted, g('RUN1').paid], [10, 4, 2]);
    assert.strictEqual(trackB.finishCandidate(g('CAND')), true);
    assert.strictEqual(trackB.finishCandidate(g('RUN1')), false);
    const fin = await trackB.finishedTabsMap();
    assert.strictEqual(fin.ok, true);
    assert(trackB.isTabFinishedIn(fin.map, SB, 'FINA', 'g_FINA'));
    assert(!trackB.isTabFinishedIn(fin.map, SB, 'RUN1', 'g_RUN1'));
  });

  /* ═══ T5 상자 ═══ */
  const A = adv(1);
  const wA1 = await mkOrder({ adv: A, status: 'submitted', sales: '' });
  const wA2 = await mkOrder({ adv: A, status: 'await_chatroom', sales: 'S-2' });
  const wR1 = await mkOrder({ adv: A, status: 'rejected', sales: '' });
  const wR2 = await mkOrder({ adv: A, status: 'revision', sales: 'S-3' });
  const wRun1 = await mkOrder({ adv: A, status: 'reviewing', sales: 'S-4' });
  const wRun2 = await mkOrder({ adv: A, status: 'published', sales: '' });
  const wRun3 = await mkOrder({ adv: A, status: 'reviewing', sales: 'S-5', sheet: SB, tab: 'RUN3' });   // 직접 연결 칸만(연결 표 없음)
  const wFin1 = await mkOrder({ adv: A, status: 'done', sales: 'S-6' });
  const wFin2 = await mkOrder({ adv: A, status: 'published', sales: 'S-6' });
  const wFin3 = await mkOrder({ adv: A, status: 'reviewing', sales: 'S-6' });
  const wFin4 = await mkOrder({ adv: A, status: 'published', sales: 'S-6', sheet: SB, tab: 'F4B' });    // 직접(⬛) + 연결 표(🏁)
  const wSetup = await mkOrder({ adv: A, status: 'reviewing', sales: 'S-7' });
  await mkOrder({ adv: A, status: 'published', sales: 'S-8', tabDeleted: true });                       // 작업표가 지워진 오더 — 어느 상자에도 안 센다
  await mkOrder({ adv: A, status: 'submitted', sales: 'S-9', deleted: true });                           // 지운 오더
  const AO = adv(99);
  await mkOrder({ adv: AO, status: 'reviewing' }); await mkOrder({ adv: AO, status: 'submitted' });     // 다른 광고주 — 섞이면 안 된다
  await link(wRun1, SB, 'RUN1'); await link(wRun2, SB, 'FINA'); await link(wRun2, SB, 'CAND');
  await link(wFin2, SB, 'F2'); await link(wFin3, SB, 'F3'); await link(wFin4, SB, 'F4A');
  await thread(SB, 'RUN1', 'open'); await thread(SB, 'RUN1', 'confirming'); await thread(SB, 'RUN1', 'done');
  await thread(SB, 'RUN1', null, { kind: 'comment' }); await thread(SB, 'RUN1', 'open', { deleted: true });
  await thread(SB, 'FINA', 'open'); await thread(SB, 'CAND', 'open'); await thread(SB, 'F2', 'open');    // F2 는 끝난 오더의 것 — 세지 않는다

  await ta('T5 상자 — 대기 2 · 돌려보냄 2 · 진행 3 · 준비 1 · 끝남 4, 합 12 · 진행 중 6 (연결 표만 · 직접 연결 칸만 · 둘 다 · 둘이 다른 표)', async () => {
    const r = await sum(A);
    assert.strictEqual(r.ok, true); assert.strictEqual(r.found, true);
    const w = r.works;
    assert.deepStrictEqual([w.waiting_accept, w.returned, w.running, w.setup, w.finished], [2, 2, 3, 1, 4]);
    assert.strictEqual(w.total, 12);
    assert.strictEqual(w.total, w.waiting_accept + w.returned + w.running + w.setup + w.finished, '합 불변식');
    assert.strictEqual(w.in_progress, w.waiting_accept + w.running + w.setup);
    assert.strictEqual(w.in_progress, 6);
  });
  await ta('T5 꼬리표 — 마감 후보 1(CAND) · 확인요청 4(RUN1 둘 + FINA 하나 + CAND 하나 · 끝난 오더 것·지운 글·완료·댓글은 뺀다) · 계약 번호 빈 작업 3', async () => {
    const w = (await sum(A)).works;
    assert.strictEqual(w.finish_candidate, 1);
    assert.strictEqual(w.open_requests, 4);
    assert.strictEqual(w.unkeyed, 3, '대기(빈) + 돌려보냄(빈) + 진행(빈)');
  });
  await ta('T5 진행률 — 진행 중 오더의 안 끝난 작업표만 합친다(RUN1 10/4 + CAND 10/10 + RUN3 20/5 = 40/19 · 🏁 FINA 는 뺀다)', async () => {
    assert.deepStrictEqual((await sum(A)).progress, { total: 40, submitted: 19, unknown_tabs: 0 });
  });
  await ta('T5 다른 광고주의 오더가 섞이지 않는다 · 번호만 다르면 따로 센다', async () => {
    const o = await sum(AO);
    assert.strictEqual(o.works.total, 2); assert.deepStrictEqual([o.works.running, o.works.setup, o.works.waiting_accept], [0, 1, 1]);
  });
  await ta('T5 작업표가 지워진 오더(tab_deleted_at)와 지운 오더는 어느 상자에도 세지 않는다', async () => {
    const r = await sum(A);
    assert.strictEqual(r.works.total, 12, '14건 중 둘 제외');
    assert.strictEqual(r.found, true);
  });

  const AF = adv(13);
  await mkTab({ sheet: SB, tab: 'SUBONLY', total: 4, submitted: 4, paid: 1 });
  await mkOrder({ adv: AF, status: 'reviewing', sheet: SB, tab: 'SUBONLY' });
  await ta('T4 마감 후보 — 제출은 다 됐어도 입금이 덜 됐으면 후보가 아니다(제출만 보는 사본 판정을 막는다) · 숫자는 4/4', async () => {
    const r = await sum(AF);
    assert.strictEqual(r.works.finish_candidate, 0); assert.deepStrictEqual(r.progress, { total: 4, submitted: 4, unknown_tabs: 0 });
  });

  const AW = adv(14);
  await mkTab({ sheet: SB, tab: 'WTAB' }); await mkTab({ sheet: SB, tab: 'DTAB' });
  const wWait = await mkOrder({ adv: AW, status: 'await_chatroom' }); await link(wWait, SB, 'WTAB');
  const wDone = await mkOrder({ adv: AW, status: 'done' }); await link(wDone, SB, 'DTAB');
  await thread(SB, 'WTAB', 'open'); await thread(SB, 'DTAB', 'open');
  await ta('T5 확인요청 — 끝나지 않은 오더(접수 대기 포함)의 작업표 것은 세고, 끝난 오더의 것은 안 센다', async () => {
    const r = await sum(AW);
    assert.strictEqual(r.works.open_requests, 1);
    assert.deepStrictEqual([r.works.waiting_accept, r.works.finished, r.works.total], [1, 1, 2]);
  });

  /* T5 상태 7가지 × 작업표 0/1/2 × 끝남 조합 — 기대값은 명세 5-2 표를 그대로 옮긴 독립 기준 */
  const AM = adv(2), SM = 'SH_MAT';
  const exp = { waiting_accept: 0, returned: 0, running: 0, setup: 0, finished: 0 };
  {
    const STAT = ['submitted', 'await_chatroom', 'rejected', 'revision', 'reviewing', 'published', 'done'];
    const TABS = [[], ['o'], ['f'], ['c'], ['o', 'o'], ['o', 'f'], ['f', 'f'], ['c', 'f']];   // o 열림 · f 🏁 · c ⬛
    let k = 0;
    for (const st of STAT) for (const tabs of TABS) {
      k++;
      const wo = await mkOrder({ adv: AM, status: st, sales: 'M' + k });
      let i = 0;
      for (const t of tabs) { i++; const name = `M${k}_${i}`; await mkTab({ sheet: SM, tab: name, finished: t === 'f', closed: t === 'c' }); await link(wo, SM, name); }
      const allDone = tabs.length > 0 && tabs.every(t => t !== 'o');
      let box;
      if (['submitted', 'await_chatroom'].includes(st)) box = 'waiting_accept';
      else if (['rejected', 'revision'].includes(st)) box = 'returned';
      else if (st === 'done') box = 'finished';
      else box = tabs.length === 0 ? 'setup' : (allDone ? 'finished' : 'running');
      exp[box]++;
    }
  }
  await ta('T5 상태 7 × 작업표 0/1/2 × 끝남 조합(56건) — 상자 배정이 명세 표와 같고 합 불변식이 선다', async () => {
    const w = (await sum(AM)).works;
    assert.deepStrictEqual({ waiting_accept: w.waiting_accept, returned: w.returned, running: w.running, setup: w.setup, finished: w.finished }, exp);
    assert.strictEqual(w.total, 56);
    assert.strictEqual(w.total, w.waiting_accept + w.returned + w.running + w.setup + w.finished);
    assert.strictEqual(w.in_progress, w.waiting_accept + w.running + w.setup);
  });

  /* ═══ T6 없는 번호 ═══ */
  await ta('T6 없는 번호 → 200 found:false · works/progress null · events/reports 빈 목록 (오류가 아니다)', async () => {
    const r = await sum(adv(777));
    assert.deepStrictEqual(r, { ok: true, schema: 1, system: 'review', generated_at: r.generated_at, today_kst: '2026-12-28', advertiser_id: adv(777), found: false,
      works: null, progress: null, events: [], reports: [], truncated: { events: false, reports: false }, skipped: [] });
    assert(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(r.generated_at));
  });
  await ta('T6 대문자로 불러도 같은 광고주(요청을 소문자로 바꿔 찾는다 — 저장된 번호가 소문자일 때) · 응답 번호는 요청한 그대로', async () => {
    const up = A.toUpperCase();
    const r = await sum(up);
    assert.strictEqual(r.found, true); assert.strictEqual(r.advertiser_id, up); assert.strictEqual(r.works.total, 12);
  });

  /* ═══ T7 날짜 ═══ */
  const AD = adv(3), SD = 'SH_DT';
  await mkTab({ sheet: SD, tab: 'D1', total: 4, submitted: 1, paid: 0 });
  const dW1 = await mkOrder({ adv: AD, status: 'published', start: '2026-12-30', sheet: SD, tab: 'D1' });
  await campaign('c_dw1', { source: dW1, start: '2026-12-28' });
  const dW2 = await mkOrder({ adv: AD, status: 'submitted', start: '2026-12-30' });
  await mkOrder({ adv: AD, status: 'submitted', start: null });
  await mkOrder({ adv: AD, status: 'submitted', start: '2026-12-20' });
  const dW5 = await mkOrder({ adv: AD, status: 'submitted', start: '2027-01-02' });
  await campaign('c_dw5', { source: dW5, start: '2026-12-31', archived: true });
  const dW6 = await mkOrder({ adv: AD, status: 'submitted', start: '2027-01-09' });
  await campaign('c_dw6', { source: dW6, start: null });
  const dW7 = await mkOrder({ adv: AD, status: 'submitted', start: '2027-01-20' });
  await campaign('c_dw7a', { source: dW7, start: '2027-01-05', created: '2026-11-01T00:00:00Z' });
  await campaign('c_dw7b', { source: dW7, start: '2027-01-03', created: '2026-12-01T00:00:00Z' });
  const dW8 = await mkOrder({ adv: AD, status: 'submitted', start: '2027-01-21', campaign: 'c_dw8' });   // 역방향 링크(오더 → 공고)
  await campaign('c_dw8', { source: '', start: '2027-01-06' });
  const dW9 = await mkOrder({ adv: AD, status: 'submitted', start: '2026-12-30' });
  await mkTab({ sheet: SD, tab: 'DF', total: 2, submitted: 2, paid: 2, finished: true });
  const dFin = await mkOrder({ adv: AD, status: 'published', start: '2027-01-15', sheet: SD, tab: 'DF' });
  await campaign('c_dfin', { source: dFin, start: '2027-01-16' });
  await qna(dFin, SD, 'DF', '2027-01-17');
  await ta('T7 start — 공고가 있으면 공고 시작일(basis campaign) · 없으면 오더 희망일(order_hope) · 날짜 NULL·과거는 줄 없음 · 보관된 공고는 없는 것 · 오래된 공고 우선 · 역방향 링크도 · 끝난 오더는 제외', async () => {
    const r = await sum(AD, { now: NOW1 });
    assert.deepStrictEqual(r.events, [
      { date: '2026-12-28', kind: 'start', basis: 'campaign', count: 1 },       // dW1 — 희망일(12-30)이 아니라 공고 날짜
      { date: '2026-12-30', kind: 'start', basis: 'order_hope', count: 2 },     // dW2 + dW9 한 줄로 합침
      { date: '2027-01-02', kind: 'start', basis: 'order_hope', count: 1 },     // dW5 — 공고는 보관됨
      { date: '2027-01-05', kind: 'start', basis: 'campaign', count: 1 },       // dW7 — 먼저 만든 공고(c_dw7a)
      { date: '2027-01-06', kind: 'start', basis: 'campaign', count: 1 },       // dW8 — 오더가 가리키는 공고
    ]);
    assert.strictEqual(r.truncated.events, false);
    assert(!r.events.some(e => e.date === '2027-01-09' || e.date === '2027-01-15' || e.date === '2027-01-16' || e.date === '2027-01-17' || e.date === '2027-01-20'), '날짜가 비었거나 끝난 오더');
  });
  await ta('T7 KST 자정 경계 — 12-28 23:59:59(KST)엔 오늘 날짜가 남고 12-29 00:00:00(KST)엔 사라진다 · today_kst 는 UTC 날짜가 아니다', async () => {
    const a = await sum(AD, { now: NOW1 }); const b = await sum(AD, { now: NOW2 });
    assert.strictEqual(a.today_kst, '2026-12-28'); assert.strictEqual(b.today_kst, '2026-12-29');
    assert(a.events.some(e => e.date === '2026-12-28')); assert(!b.events.some(e => e.date === '2026-12-28'));
    assert.strictEqual(b.events.length, 4);
    const c = await sum(AD, { now: new Date('2026-12-28T14:59:59.999Z') });
    assert.strictEqual(c.today_kst, '2026-12-28');
  });
  await ta('T4 짝짓기 동등 — 같은 오더에서 서비스가 고른 공고 = 기존 liveCampaignForWorkOrders 가 고른 공고', async () => {
    const m = await hub.liveCampaignStartDates(myDb, [dW1, dW2, dW5, dW6, dW7, dW8]);
    for (const wo of [dW1, dW2, dW5, dW6, dW7, dW8]) {
      const real = await quota.liveCampaignForWorkOrders(pool, [wo], '');
      const mine = m.get(wo) || null;
      assert.strictEqual(mine ? mine.campaign_id : null, real ? real.id : null, wo);
    }
  });

  const ADU = adv(4), SU = 'SH_DUE';
  await mkTab({ sheet: SU, tab: 'U1', total: 0 });   // 줄은 receipt/booking 도우미가 만든다(번호가 겹치지 않게)
  const dd1 = await mkOrder({ adv: ADU, status: 'published', sheet: SU, tab: 'U1' });
  await link(dd1, SU, 'U1');
  // 영수증 줄 — 마감 12-28(오늘) 1건 + 12-29 2건이 「아직 리뷰 안 낸 줄」
  await receipt(dd1, SU, 'U1', 1, { deadline: '2026-12-28', row: 'open' });                    // ✔ 오늘 마감(12-28)
  await receipt(dd1, SU, 'U1', 2, { deadline: '2026-12-29', reviewed: true, row: 'open' });     // ✔(보강 3) reviewed_at 은 더 이상 보지 않는다 — 기존 판정(색인 줄이 미제출)만. 현실에는 없는 조합(reviewed_at 은 제출 완료와 같은 트랜잭션에서 찍힌다 · 쓴 영수증은 다시 주지 않는다) — 통로가 색인 줄만 본다는 것을 고정
  await receipt(dd1, SU, 'U1', 3, { deadline: '2026-12-29', row: 'submitted' });               // ✘ 작업표 줄이 제출 완료
  await receipt(dd1, SU, 'U1', 4, { deadline: '2026-12-29', held: false });                    // ✘ 색인 줄이 없다(빈 영수증 — 알림도 보내지 않는 줄)
  await receipt(dd1, SU, 'U1', 5, { deadline: '2026-12-29', status: 'cancelled', row: 'open' }); // ✘ 취소된 영수증
  await receipt(dd1, SU, 'U1', 6, { deadline: null, row: 'open' });                             // ✘ 마감일 NULL
  await receipt(dd1, SU, 'U1', 7, { deadline: '2026-12-27', row: 'open' });                     // ✘ 지난 날짜
  await receipt(dd1, SU, 'U1', 8, { deadline: '2026-12-29', closed: true, row: 'open' });       // ✘ 미작성 종결
  await receipt(dd1, SU, 'U1', 9, { deadline: '2026-12-29', row: 'open' });                     // ✔
  await receipt(dd1, SU, 'U1', 10, { deadline: '2026-12-29', appStatus: 'cancelled', row: 'open' }); // ✔(보강 3) 신청 상태도 더 이상 보지 않는다. 현실에는 없는 조합 — 통로가 색인 줄만 본다는 것을 고정
  await booking(dd1, SU, 'U1', 11, { deadline: '2026-12-29', held: true, row: 'open' });        // ✔ 예약 자리
  await booking(dd1, SU, 'U1', 12, { deadline: '2026-12-29', held: true, row: 'submitted' });   // ✘ 제출 완료
  await booking(dd1, SU, 'U1', 13, { deadline: '2026-12-29', held: true, status: 'cancelled' });  // ✘ 취소된 자리
  await booking(dd1, SU, 'U1', 14, { deadline: '2026-12-26', held: true, row: 'open' });        // ✘ 지난 날짜
  // 끝난 오더의 줄은 세지 않는다
  await mkTab({ sheet: SU, tab: 'UF', total: 0, finished: true });
  const dd2 = await mkOrder({ adv: ADU, status: 'published', sheet: SU, tab: 'UF' });
  await receipt(dd2, SU, 'UF', 1, { deadline: '2026-12-29', row: 'open' });
  await ta('T7 review_due — 색인 줄이 미제출인 자리만(제출 완료 · 색인 줄 없음 · 취소 · 종결 · NULL · 지난 날짜 제외 · reviewed_at 과 신청 상태는 보지 않는다) · 끝난 오더 제외 · 한 날짜는 한 줄로 합침', async () => {
    const r = await sum(ADU, { now: NOW1 });
    assert.deepStrictEqual(r.events, [
      { date: '2026-12-28', kind: 'review_due', count: 1 },
      { date: '2026-12-29', kind: 'review_due', count: 4 },     // 영수증 2 · 9 · 10번 + 예약 11번(영수증 1번은 12-28)
    ]);
    assert(r.events.every(e => !('basis' in e)), 'basis 는 start 만');
  });
  await ta('T7 review_due 자정 경계 — KST 12-29 00:00 에는 12-28 마감이 사라진다', async () => {
    assert.deepStrictEqual((await sum(ADU, { now: NOW2 })).events, [{ date: '2026-12-29', kind: 'review_due', count: 4 }]);
  });

  /* ═══ T7 review_due 동등 (명세 5-4 · 보강 3) — 통로가 센 줄 = 진짜 canRemind 가 참이고 미작성 종결이 아닌 줄 ═══ */
  const reviewObligation = require('../src/services/reviewObligation.service');
  const SQ = 'SH_EQ';
  const woEq = await mkOrder({ adv: adv(40), status: 'published' });
  const EQ_TODAY = '2027-02-15';
  const eqCases = [];
  let eqDay = 0;
  /** 한 경우 = 탭 하나 + 자리 하나 + 날짜 하나(마감일이 곧 그 경우의 이름표 — 센 날짜 = 센 경우). */
  async function eqCase(name, o = {}) {
    eqDay++;
    const tab = 'Q' + eqDay, date = '2027-03-' + String(eqDay).padStart(2, '0');
    await mkTab({ sheet: SQ, tab, total: 0, closed: !!o.tabClosed });
    const seat = o.kind === 'booking' ? booking : receipt;
    const rowSeq = o.noSeq ? null : 1;
    await seat(woEq, SQ, tab, rowSeq, { deadline: date, status: o.spotStatus, held: false });
    if (!o.noIndex && !o.noSeq) await idx(SQ, tab, 1, { submitted: o.submitted, cell: o.cell, round: o.round });
    if (!o.noParticipant && !o.noSeq) await participantRow(SQ, tab, 1, false);
    if (o.after) await o.after(tab);
    eqCases.push({ name, tab, date, live: !(o.spotStatus === 'cancelled' || o.noSeq), kind: o.kind || 'receipt' });
  }
  await eqCase('평범한 미제출 줄');
  await eqCase('색인 줄이 이미 제출됨', { submitted: true });
  const ledger = st => async tab => { await db.query(`UPDATE reviewer_participations SET review_obligation_status=$4 WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3 AND lifecycle_status='active'`, [SQ, tab, 1, st]); };
  await eqCase('참여 장부 fulfilled', { after: ledger('fulfilled') });
  await eqCase('참여 장부 closed_no_review', { after: ledger('closed_no_review') });
  await eqCase('참여 장부 unknown', { after: ledger('unknown') });
  await eqCase('제출칸 글 「미제출」', { cell: '미제출' });
  await eqCase('제출칸 글 「미작성 종결」', { cell: '미작성 종결' });
  await eqCase('제출칸 글 「취소건」', { cell: '취소건' });
  await eqCase('🏁 마감(이름)', { after: tab => db.query(`INSERT INTO trackb_tab_finished (sheet_id, tab_name, tab_gid, finished_by) VALUES ($1,$2,$3,'x')`, [SQ, tab, 'g_' + tab]) });
  await eqCase('🏁 마감(탭 이름이 바뀐 뒤 — gid 로만 만난다)', { after: tab => db.query(`INSERT INTO trackb_tab_finished (sheet_id, tab_name, tab_gid, finished_by) VALUES ($1,$2,$3,'x')`, [SQ, 'OLD_' + tab, 'g_' + tab]) });
  await eqCase('⬛ 작업표 설정 마감(is_closed)', { tabClosed: true });
  await eqCase('보관된 회차', { round: 'R1', after: tab => db.query(`UPDATE tab_configs SET archived_rounds='R1' WHERE sheet_id=$1 AND tab_name=$2`, [SQ, tab]) });
  await eqCase('참여 줄이 꺼짐(active=false)', { after: tab => db.query(`UPDATE campaign_participants SET active=FALSE WHERE sheet_id=$1 AND tab_name=$2`, [SQ, tab]) });
  await eqCase('참여 줄이 지워짐(deleted_at)', { after: tab => db.query(`UPDATE campaign_participants SET deleted_at=NOW() WHERE sheet_id=$1 AND tab_name=$2`, [SQ, tab]) });
  await eqCase('index_master_archive 에 있는 탭', { after: tab => db.query(`INSERT INTO index_master_archive (sheet_id, tab_name) VALUES ($1,$2)`, [SQ, tab]) });
  await eqCase('미작성 종결(review_closed_targets)', { after: tab => closeTarget(SQ, tab, 1) });
  // 종결 표시(review_closed_targets)만 있고 참여 장부는 아직 pending 인 경우 — 기존 판정(canRemind)은 참이지만 알림은 「미작성 종결」로 빼므로 통로도 뺀다(이 제외 조건이 빠지면 여기서 드러난다)
  await eqCase('미작성 종결 표시만 있고 장부는 아직 pending', { after: async tab => { await closeTarget(SQ, tab, 1); await ledger('pending')(tab); } });
  await eqCase('색인 줄이 없다', { noIndex: true });
  await eqCase('취소된 영수증', { spotStatus: 'cancelled' });
  await eqCase('줄 번호(seq)가 없다', { noSeq: true });
  await eqCase('예약 자리 · 평범한 미제출', { kind: 'booking' });
  await eqCase('예약 자리 · 제출 완료', { kind: 'booking', submitted: true });
  await eqCase('예약 자리 · 취소된 자리', { kind: 'booking', spotStatus: 'cancelled' });
  await eqCase('예약 자리 · 미작성 종결', { kind: 'booking', after: tab => closeTarget(SQ, tab, 1) });
  await ta('T7 review_due 동등 — 통로가 센 자리 ⇔ 진짜 reviewObligation.canRemind 가 참이고 review_closed_targets 에 없는 자리(자리가 살아 있고 줄 번호가 있을 때)', async () => {
    const got = new Set((await hub.reviewDueCounts(myDb, [woEq], EQ_TODAY)).map(e => e.date));
    let yes = 0, no = 0; const wrong = [];
    for (const c of eqCases) {
      const can = await reviewObligation.canRemind({ sheetId: SQ, tabName: c.tab, rowIndex: 1 }, pool);
      const closed = (await db.query(`SELECT 1 FROM review_closed_targets WHERE sheet_id=$1 AND tab_name=$2 AND row_index=1`, [SQ, c.tab])).rows.length > 0;
      const want = c.live && can && !closed;
      if (want) yes++; else no++;
      if (got.has(c.date) !== want) wrong.push(`${c.name}: 통로=${got.has(c.date)} 기대(진짜 판정)=${want} (canRemind=${can} closed=${closed})`);
    }
    assert.deepStrictEqual(wrong, []);
    assert(yes >= 2 && no >= 12, `검사가 허공이 아니려면 참·거짓 양쪽이 있어야 한다: 참 ${yes} · 거짓 ${no}`);
  });
  await ta('T7 review_due 이름 붙인 경우 — 평범한 미제출·예약 미제출은 센다 · 제출·종결·마감·보관·취소·색인 없음·줄 번호 없음은 세지 않는다', async () => {
    const got = new Set((await hub.reviewDueCounts(myDb, [woEq], EQ_TODAY)).map(e => e.date));
    const by = n => got.has(eqCases.find(c => c.name === n).date);
    assert.strictEqual(by('평범한 미제출 줄'), true);
    assert.strictEqual(by('예약 자리 · 평범한 미제출'), true);
    for (const n of ['색인 줄이 이미 제출됨', '참여 장부 fulfilled', '참여 장부 closed_no_review', '참여 장부 unknown', '🏁 마감(이름)', '🏁 마감(탭 이름이 바뀐 뒤 — gid 로만 만난다)',
      '⬛ 작업표 설정 마감(is_closed)', '보관된 회차', '참여 줄이 꺼짐(active=false)', '참여 줄이 지워짐(deleted_at)', 'index_master_archive 에 있는 탭', '미작성 종결(review_closed_targets)', '미작성 종결 표시만 있고 장부는 아직 pending',
      '색인 줄이 없다', '취소된 영수증', '줄 번호(seq)가 없다', '예약 자리 · 제출 완료', '예약 자리 · 취소된 자리', '예약 자리 · 미작성 종결']) assert.strictEqual(by(n), false, n);
  });
  await ta('T7 review_due 마감일 동등 — 통로가 센 날짜 = 알림이 읽는 deadline_ymd(reminderPlanLateralSql) · 영수증 탭 · 예약 탭 각각', async () => {
    const plan = require('../src/utils/reviewReminderPlan');
    const SD = 'SH_DL';
    await mkTab({ sheet: SD, tab: 'DR', total: 0 }); await mkTab({ sheet: SD, tab: 'DB', total: 0 });
    const wo = await mkOrder({ adv: adv(41), status: 'published' });
    for (let i = 1; i <= 3; i++) { await receipt(wo, SD, 'DR', i, { deadline: `2027-04-0${i}`, held: false }); await idx(SD, 'DR', i); await participantRow(SD, 'DR', i, false); }
    for (let i = 1; i <= 3; i++) { await booking(wo, SD, 'DB', i, { deadline: `2027-05-0${i}` }); await idx(SD, 'DB', i); await participantRow(SD, 'DB', i, false); }
    const { rows } = await db.query(`SELECT ri.tab_name, ri.row_index, pl.plan, pl.deadline_ymd FROM review_index ri JOIN LATERAL (${plan.reminderPlanLateralSql({ alias: 'ri' })}) pl ON TRUE WHERE ri.sheet_id=$1 ORDER BY 1,2`, [SD]);
    assert.strictEqual(rows.length, 6);
    assert.deepStrictEqual([...new Set(rows.map(r => r.plan))].sort(), ['day_before_deadline_once', 'deadline_day_once']);
    const got = (await hub.reviewDueCounts(myDb, [wo], EQ_TODAY)).map(e => e.date).sort();
    assert.deepStrictEqual(got, rows.map(r => r.deadline_ymd).sort());
  });
  await ta('T7 review_due 원천 가드 — 서비스는 기존 판정을 부르고(unfulfilledSql 호출) 그 글을 복사하지 않는다 · reviewed_at · submittedSql 을 더 쓰지 않는다', () => {
    const src = fs.readFileSync(path.join(SERVER, 'src/services/hubSummary.service.js'), 'utf8');
    assert(/unfulfilledSql\(/.test(src), 'unfulfilledSql 호출이 있어야 한다');
    assert(!/review_obligation_status\s+IN\s*\(/.test(src), '판정 글을 복사했다');
    assert(!/NOT EXISTS \(SELECT 1 FROM reviewer_participations/.test(src), '판정 조각을 복사했다');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    assert(!/reviewed_at/.test(code), 'reviewed_at 은 더 이상 보지 않는다');
    assert(!/submittedSql/.test(code), 'submittedSql 은 더 이상 쓰지 않는다');
    assert(/review_closed_targets/.test(code), '미작성 종결 제외');
  });

  const ASL = adv(5), SS = 'SH_SLOT';
  await mkTab({ sheet: SS, tab: 'S1', total: 3 });
  const sl1 = await mkOrder({ adv: ASL, status: 'reviewing', sheet: SS, tab: 'S1' });
  await link(sl1, SS, 'S1');
  await qna(sl1, SS, 'S1', '2026-12-28'); await qna(sl1, SS, 'S1', '2026-12-29'); await qna(sl1, SS, 'S1', '2026-12-29');
  await qna(sl1, SS, 'S1', '2026-12-27'); await qna(sl1, SS, 'S1', '2026-12-29', 'lapsed'); await qna(sl1, SS, 'S1', '2026-12-30', 'cancelled');
  await booking(sl1, SS, 'S1', 21, { day: '2026-12-29' }); await booking(sl1, SS, 'S1', 22, { day: '2026-12-30', status: 'cancelled' });
  await ta('T7 slot — Q&A·예약 자리 중 status=open 이고 오늘(KST) 이후인 것만 날짜별 건수 · 열린 자리는 쥐고 있어도 센다', async () => {
    assert.deepStrictEqual((await sum(ASL, { now: NOW1 })).events, [
      { date: '2026-12-28', kind: 'slot', count: 1 }, { date: '2026-12-29', kind: 'slot', count: 3 }]);
    assert.deepStrictEqual((await sum(ASL, { now: NOW2 })).events, [{ date: '2026-12-29', kind: 'slot', count: 3 }]);
  });

  const AEV = adv(6), SE = 'SH_EV';
  await mkTab({ sheet: SE, tab: 'E1', total: 2 });
  const evOrders = [];
  for (let d = 1; d <= 7; d++) evOrders.push(await mkOrder({ adv: AEV, status: 'submitted', start: `2027-01-0${d}` }));
  await mkOrder({ adv: AEV, status: 'submitted', start: '2027-01-01' });                         // 같은 날 둘 → count 2
  await qna(evOrders[0], SE, 'E1', '2027-01-01');                                                // 같은 날 slot
  await booking(evOrders[0], SE, 'E1', 31, { day: '2027-01-09', deadline: '2027-01-01', held: true, row: 'open' });   // 같은 날 review_due
  await ta('T7 정렬 · 5개 자르기 — 날짜 오름차순 · 같은 날은 start → slot → review_due · 6개째부터 자르고 truncated.events', async () => {
    const r = await sum(AEV, { now: NOW1 });
    assert.deepStrictEqual(r.events, [
      { date: '2027-01-01', kind: 'start', basis: 'order_hope', count: 2 },
      { date: '2027-01-01', kind: 'slot', count: 1 },
      { date: '2027-01-01', kind: 'review_due', count: 1 },
      { date: '2027-01-02', kind: 'start', basis: 'order_hope', count: 1 },
      { date: '2027-01-03', kind: 'start', basis: 'order_hope', count: 1 }]);
    assert.strictEqual(r.truncated.events, true);
    assert.strictEqual(r.events.length, 5);
  });

  /* ═══ T10 보고서 · T4b 소유 판정 ═══ */
  const ARP = adv(7), SR = 'SH_RP';
  await mkTab({ sheet: SR, tab: 'R1', total: 2 }); await mkTab({ sheet: SR, tab: 'R2', total: 2 });
  const rp1 = await mkOrder({ adv: ARP, status: 'published', sheet: SR, tab: 'R1' });
  const rp2 = await mkOrder({ adv: ARP, status: 'done' }); await link(rp2, SR, 'R2');
  await company('adv_own1', { intranet: adv(8) });         // 업체 칸의 번호는 다른 광고주(운영의 「10쌍」 모양) — 그래도 오더 길로 이어진다
  await company('adv_decoy', { intranet: ARP });           // 업체 칸 번호만 이 광고주와 같은 업체 — 작업은 없다
  await company('adv_own2', { intranet: '' });
  await own('adv_own1', SR, 'g_R1');                       // 탭 지정(R1)
  await own('adv_own2', SR, null);                         // 시트 전체 — 단 R1 은 own1 이 탭 지정으로 가져갔으므로 R2 만
  await own('adv_decoy', 'SH_ELSEWHERE', null);
  await advLink('adv_own1', { created: '2026-11-02T14:30:00Z', used: '2026-12-26T16:00:00Z' });      // KST 11-02 23:30 / 12-27 01:00
  await advLink('adv_own2', { active: false, created: '2026-10-01T00:00:00Z', used: null });
  await advLink('adv_decoy', { used: '2026-12-27T00:00:00Z' });
  await ta('T10 전용 링크 — 오더 → 작업표 → 소유 업체로만 잇는다(업체 칸의 번호가 맞는 미끼 업체는 안 나온다) · 상태·발급일·마지막 열람일(KST 날짜) · 열람 최신 먼저', async () => {
    const r = await sum(ARP);
    assert.deepStrictEqual(r.reports, [
      { kind: 'advertiser_link', status: 'active', issued_at: '2026-11-02', seen_at: '2026-12-27', shared: false },
      { kind: 'advertiser_link', status: 'inactive', issued_at: '2026-10-01', seen_at: null, shared: false }]);
    assert.strictEqual(r.truncated.reports, false);
  });
  await ta('T10 접속 열쇠 칸(token)을 SELECT 하지도 응답에 싣지도 않는다', async () => {
    mineSql.length = 0;
    const r = await sum(ARP);
    assert(!mineSql.some(s => /\btoken\b/i.test(s)), 'token 이 SQL 에 있다');
    assert(!JSON.stringify(r).includes(CANARY));
  });
  await ta('T4b 소유 판정 동등 — 서비스의 소유 업체 = 기존 ownedTabsForAdvertiser (탭 지정 · 시트 전체 · 서로 다른 업체 충돌 · 지운 줄 · 같은 업체 둘 다)', async () => {
    const SO = 'SH_OWN';
    const tabs = ['O1', 'O2', 'O3', 'O4', 'O5'];
    for (const [i, t] of tabs.entries()) await mkTab({ sheet: SO, tab: t, gid: 'go' + i, total: 0 });
    for (const c of ['own_a', 'own_b', 'own_c']) await company(c);
    await own('own_a', SO, null);            // 시트 전체
    await own('own_b', SO, 'go0');           // O1 을 탭 지정으로 가져감(own_a 의 시트 전체에서 O1 은 빠진다)
    await own('own_c', SO, 'go1');           // O2 도 탭 지정
    await own('own_a', SO, 'go1', true);     // 지워진 줄 — 아무 일도 없다
    await own('own_b', SO, 'go2', true);     // 지워진 줄
    await own('own_c', SO, null, true);      // 지워진 시트 전체
    await own('own_b', SO, 'go3'); await own('own_a', SO, 'go3');   // O4 — 두 업체가 같이 탭 지정
    const keyOf = (s, t) => s + '\t' + t;
    const m = await hub.ownersOfTabs(myDb, tabs.map(t => ({ sheet_id: SO, tab_name: t })));
    for (const c of ['own_a', 'own_b', 'own_c']) {
      fresh();
      const real = new Set((await trackB.ownedTabsForAdvertiser({ advertiserId: c })).rows.map(x => keyOf(x.sheetId, x.tabName)));
      for (const t of tabs) {
        const mine = (m.get(keyOf(SO, t)) || new Set()).has(c);
        assert.strictEqual(mine, real.has(keyOf(SO, t)), `${c} · ${t}: 서비스 ${mine} / 기존 ${real.has(keyOf(SO, t))}`);
      }
    }
    // 정방향(업체 → 작업표) — 기존 함수가 돌려주는 (시트·탭) 집합과 같다
    const fwd = await hub.tabsOfCompanies(myDb, ['own_a', 'own_b', 'own_c']);
    for (const c of ['own_a', 'own_b', 'own_c']) {
      fresh();
      const real = new Set((await trackB.ownedTabsForAdvertiser({ advertiserId: c })).rows.map(x => keyOf(x.sheetId, x.tabName)));
      assert.deepStrictEqual([...(fwd.get(c) || new Set())].sort(), [...real].sort(), `${c} 정방향`);
    }
    assert(fwd.get('own_a').size > 0 && fwd.get('own_b').size > 0, '시험 자료가 비어 있으면 안 된다');
  });

  /* ═══ 보강 1 — advertiser_link 의 shared ═══ */
  const OTHER = n => `ffffffff-0777-4000-8000-00000000000${n}`;     // 「다른 광고주」 번호 — 응답에 한 글자도 나오면 안 된다(T2c)
  const mkShareCase = async (n, setup) => {
    const reqId = adv(50 + n), sheet = 'SH_SHARE' + n, comp = 'adv_share' + n;
    await mkTab({ sheet, tab: 'MINE' }); await mkTab({ sheet, tab: 'OTHER' });
    await company(comp); await own(comp, sheet, null); await advLink(comp, { used: '2026-12-26T01:00:00Z' });
    const mine = await mkOrder({ adv: reqId, status: 'published' }); await link(mine, sheet, 'MINE');
    await setup({ sheet, reqId });
    return reqId;
  };
  const sharedOf = async (id) => { const r = await sum(id); assert.strictEqual(r.reports.length, 1, JSON.stringify(r.reports)); return r.reports[0].shared; };
  await ta('T10 shared — 다른 번호의 오더가 연결 표로 이어져 있으면 true', async () => {
    const id = await mkShareCase(1, async ({ sheet }) => { const o = await mkOrder({ adv: OTHER(1), status: 'published' }); await link(o, sheet, 'OTHER'); });
    assert.strictEqual(await sharedOf(id), true);
  });
  await ta('T10 shared — 다른 번호의 오더가 직접 연결 칸으로 이어져 있으면 true', async () => {
    const id = await mkShareCase(2, async ({ sheet }) => { await mkOrder({ adv: OTHER(2), status: 'reviewing', sheet, tab: 'OTHER' }); });
    assert.strictEqual(await sharedOf(id), true);
  });
  await ta('T10 shared — 같은 번호의 오더만 있으면 false (대소문자만 다른 같은 번호도 같은 광고주)', async () => {
    const id = await mkShareCase(3, async ({ sheet, reqId }) => { const o = await mkOrder({ adv: reqId.toUpperCase(), status: 'published' }); await link(o, sheet, 'OTHER');
      await mkOrder({ adv: reqId.toUpperCase(), status: 'reviewing', sheet, tab: 'OTHER' }); });   // 연결 표 길과 직접 연결 길 둘 다
    assert.strictEqual(await sharedOf(id), false);
  });
  await ta('T10 shared — 다른 번호의 오더가 지워졌으면(deleted_at) false', async () => {
    const id = await mkShareCase(4, async ({ sheet }) => {
      const o = await mkOrder({ adv: OTHER(4), status: 'published', deleted: true }); await link(o, sheet, 'OTHER');
      await mkOrder({ adv: OTHER(4), status: 'published', deleted: true, sheet, tab: 'OTHER' });
    });
    assert.strictEqual(await sharedOf(id), false);
  });
  await ta('T10 shared — 번호가 빈 오더뿐이면 false (빈 값은 다른 광고주로 세지 않는다)', async () => {
    const id = await mkShareCase(5, async ({ sheet }) => {
      const o = await mkOrder({ adv: '', status: 'published' }); await link(o, sheet, 'OTHER');
      await mkOrder({ adv: '', status: 'published', sheet, tab: 'OTHER' });
    });
    assert.strictEqual(await sharedOf(id), false);
  });
  await ta('T10 shared — 다른 업체의 작업표에 이어진 다른 번호의 오더는 이 업체의 shared 가 아니다', async () => {
    const id = await mkShareCase(6, async () => {
      await mkTab({ sheet: 'SH_ELSEWHERE6', tab: 'X' }); const o = await mkOrder({ adv: OTHER(6), status: 'published' }); await link(o, 'SH_ELSEWHERE6', 'X');
    });
    assert.strictEqual(await sharedOf(id), false);
  });
  await ta('T10 shared — 판정 조회가 던지면 링크 줄은 두고 shared:null · skipped:[advertiser_link_shared] · 캐시하지 않는다', async () => {
    const id = await mkShareCase(7, async ({ sheet }) => { const o = await mkOrder({ adv: OTHER(7), status: 'published' }); await link(o, sheet, 'OTHER'); });
    failOn = /\/\* hub:shared \*\//;
    try {
      const r = await sum(id);
      assert.strictEqual(r.reports.length, 1); assert.strictEqual(r.reports[0].kind, 'advertiser_link'); assert.strictEqual(r.reports[0].shared, null);
      assert.deepStrictEqual(r.skipped, ['advertiser_link_shared']);
      fresh();
      await hub.summarize(id, { now: new Date('2026-12-28T03:00:00Z'), db: myDb, cache: true });
      assert.strictEqual(hub._cacheSize(), 0, '실패 응답은 캐시되지 않는다');
    } finally { failOn = null; }
    assert.strictEqual(await sharedOf(id), true, '다시 시도하면 정상');
  });
  await ta('T10 shared — 링크 줄이 없으면 판정 조회도 하지 않는다(업체 번호·개수를 읽지 않는다)', async () => {
    mineSql.length = 0;
    await sum(adv(777));
    assert(!mineSql.some(q => /hub:shared/.test(q)));
  });

  /* ═══ 보강 2 — progress.unknown_tabs ═══ */
  const SUNK = 'SH_UNK';
  await mkTab({ sheet: SUNK, tab: 'KNOWN', total: 6, submitted: 6, paid: 6 });
  await mkTab({ sheet: SUNK, tab: 'NOCFG', noConfig: true }); await mkTab({ sheet: SUNK, tab: 'NOCFG2', noConfig: true });
  const wU1 = await mkOrder({ adv: adv(60), status: 'reviewing' }); await link(wU1, SUNK, 'KNOWN'); await link(wU1, SUNK, 'NOCFG');
  const wU2 = await mkOrder({ adv: adv(61), status: 'reviewing' }); await link(wU2, SUNK, 'NOCFG2');
  await mkTab({ sheet: SUNK, tab: 'KNOWN2', total: 6, submitted: 6, paid: 6 });
  const wU3 = await mkOrder({ adv: adv(62), status: 'reviewing', sheet: SUNK, tab: 'NOCFG' }); await link(wU3, SUNK, 'KNOWN2');
  await mkOrder({ adv: adv(62), status: 'published', sheet: SUNK, tab: 'NOCFG' });   // 같은 작업표를 다른 오더도 직접 가리킨다 → 한 번만
  await ta('보강2 숫자 있는 작업표 1 + 없는 작업표 1 → 합은 있는 것만 · unknown_tabs 1 · skipped 에 progress 없음 · finish_candidate 는 숫자', async () => {
    const r = await sum(adv(60));
    assert.deepStrictEqual(r.progress, { total: 6, submitted: 6, unknown_tabs: 1 });
    assert.strictEqual(r.works.finish_candidate, 1); assert.deepStrictEqual(r.skipped, []);
  });
  await ta('보강2 숫자 없는 작업표뿐이면 {0, 0, unknown_tabs:n} · finish_candidate 0 · skipped 없음', async () => {
    const r = await sum(adv(61));
    assert.deepStrictEqual(r.progress, { total: 0, submitted: 0, unknown_tabs: 1 }); assert.strictEqual(r.works.finish_candidate, 0); assert.deepStrictEqual(r.skipped, []);
  });
  await ta('보강2 같은 작업표를 여러 오더가 가리켜도 unknown_tabs 는 한 번만 센다', async () => {
    const r = await sum(adv(62));
    assert.deepStrictEqual(r.progress, { total: 6, submitted: 6, unknown_tabs: 1 }); assert.strictEqual(r.works.finish_candidate, 1);
  });
  await ta('보강2 unknown_tabs>0 응답은 실패가 아니라 캐시한다', async () => {
    fresh();
    const t0 = new Date('2026-12-28T03:00:00Z');
    await hub.summarize(adv(60), { now: t0, db: myDb, cache: true });
    const n = mineSql.length;
    await hub.summarize(adv(60), { now: new Date(t0.getTime() + 1000), db: myDb, cache: true });
    assert.strictEqual(mineSql.length, n, '캐시에서 나와야 한다');
  });
  await ta('보강2 tabStatsMap 이 던지면(ok:false 와 같이) progress:null · finish_candidate:null · skipped:[progress]', async () => {
    const deps = { ...hub.defaultDeps(), tabStatsMap: async () => { throw new Error('boom'); } };
    const r = await sum(adv(60), { deps });
    assert.strictEqual(r.progress, null); assert.strictEqual(r.works.finish_candidate, null); assert.deepStrictEqual(r.skipped, ['progress']);
  });

  // 「투입 완료」 알림톡 — 30일 · 90일 경계(KST 오늘 12-28 기준: 30일 전 = 11-28 · 90일 전 = 09-29)
  const AN = adv(9), SN = 'SH_NOTI';
  const nOrder = async (name) => { await mkTab({ sheet: SN, tab: name, total: 1 }); const w = await mkOrder({ adv: adv(100 + nOrder.i++), status: 'published', sheet: SN, tab: name }); return w; };
  nOrder.i = 0;
  await ta('T10 알림톡 — accepted·auto 만 · 최근 30일 건수(경계 포함) · 마지막 날짜 · 90일 밖이면 줄이 없다 · 다른 작업·시험 발송·실패는 안 센다', async () => {
    await mkTab({ sheet: SN, tab: 'NA', total: 1 }); await mkTab({ sheet: SN, tab: 'NB', total: 1 }); await mkTab({ sheet: SN, tab: 'NC', total: 1 }); await mkTab({ sheet: SN, tab: 'NX', total: 1 });
    const a = adv(110), b = adv(111), c = adv(112);
    await mkOrder({ adv: a, status: 'published', sheet: SN, tab: 'NA' });
    await mkOrder({ adv: b, status: 'published', sheet: SN, tab: 'NB' });
    await mkOrder({ adv: c, status: 'published', sheet: SN, tab: 'NC' });
    // a: 90일 경계 딱(09-29)만 → 줄은 있고 30일 건수 0
    await notify(SN, 'NA', '2026-09-29');
    // b: 90일 밖(09-28)만 → 줄 없음
    await notify(SN, 'NB', '2026-09-28');
    // c: 30일 경계(11-28) 포함 · 11-27 은 30일 밖 · 12-20 · 실패 · 시험 · 다른 작업(NX)의 발송
    await notify(SN, 'NC', '2026-11-28'); await notify(SN, 'NC', '2026-11-27'); await notify(SN, 'NC', '2026-12-20');
    await notify(SN, 'NC', '2026-12-27', { state: 'failed' }); await notify(SN, 'NC', '2026-12-27', { kind: 'test' }); await notify(SN, 'NX', '2026-12-27');
    const ra = (await sum(a, { now: new Date('2026-12-28T03:00:00Z') })).reports, rb = (await sum(b)).reports, rc = (await sum(c)).reports;
    assert.deepStrictEqual(ra, [{ kind: 'deploy_notify', status: 'accepted', date: '2026-09-29', count: 0 }]);
    assert.deepStrictEqual(rb, []);
    assert.deepStrictEqual(rc, [{ kind: 'deploy_notify', status: 'accepted', date: '2026-12-20', count: 2 }]);
  });
  await ta('T10 보고서 줄은 최대 5 — 넘으면 자르고 truncated.reports · 알림톡 줄은 남긴다', async () => {
    const AT = adv(12), ST = 'SH_TRUNC';
    await mkTab({ sheet: ST, tab: 'T1', total: 1 });
    await mkOrder({ adv: AT, status: 'published', sheet: ST, tab: 'T1' });
    for (let i = 0; i < 6; i++) { const cid = 'adv_tr' + i; await company(cid); await own(cid, ST, null); await advLink(cid, { used: `2026-12-2${i}T00:00:00Z` }); }
    await notify(ST, 'T1', '2026-12-20');
    const r = await sum(AT);
    assert.strictEqual(r.reports.length, 5); assert.strictEqual(r.truncated.reports, true);
    assert.strictEqual(r.reports[4].kind, 'deploy_notify');
    const seen = r.reports.filter(x => x.kind === 'advertiser_link').map(x => x.seen_at);
    assert.deepStrictEqual(seen, [...seen].sort().reverse(), '열람 최신 먼저');
  });

  /* ═══ T8 부분 실패 ═══ */
  const baseline = async () => sum(A);
  await ta('T8 finishedTabsMap 이 ok:false → works:null · progress:null · skipped 에 이름 · 200 (「안 끝남」으로 접지 않는다)', async () => {
    failOn = /FROM trackb_tab_finished WHERE deleted_at IS NULL/;
    try {
      const r = await baseline();
      assert.strictEqual(r.ok, true); assert.strictEqual(r.works, null); assert.strictEqual(r.progress, null);
      for (const k of ['works', 'progress']) assert(r.skipped.includes(k), k);
      assert.strictEqual(r.found, true);
    } finally { failOn = null; }
  });
  await ta('T8 tabStatsMap 이 ok:false → progress:null · finish_candidate:null · skipped:[progress] · 나머지 건수는 그대로', async () => {
    const real = await baseline();
    const deps = { ...hub.defaultDeps(), tabStatsMap: async () => ({ ok: false, map: {} }) };
    const r = await sum(A, { deps });
    assert.strictEqual(r.progress, null); assert.strictEqual(r.works.finish_candidate, null);
    assert(r.skipped.includes('progress'));
    for (const k of ['total', 'in_progress', 'waiting_accept', 'running', 'setup', 'returned', 'finished', 'open_requests', 'unkeyed']) assert.strictEqual(r.works[k], real.works[k], k);
  });
  await ta('T8 확인요청 조회가 던지면 works:null · skipped:[works]', async () => {
    const deps = { ...hub.defaultDeps(), openRequestCounts: async () => { throw new Error('boom'); } };
    const r = await sum(A, { deps });
    assert.strictEqual(r.works, null); assert(r.skipped.includes('works')); assert.strictEqual(r.ok, true);
  });
  const SKIPCASES = [
    ['hub:start', ['start'], r => !r.events.some(e => e.kind === 'start'), AD],
    ['hub:review_due_receipt', ['review_due'], r => !r.events.some(e => e.kind === 'review_due'), ADU],
    ['hub:review_due_booking', ['review_due'], r => !r.events.some(e => e.kind === 'review_due'), ADU],
    ['hub:slot_qna', ['slot'], r => !r.events.some(e => e.kind === 'slot'), ASL],
    ['hub:slot_booking', ['slot'], r => !r.events.some(e => e.kind === 'slot'), ASL],
    ['hub:links', ['advertiser_link'], r => !r.reports.some(x => x.kind === 'advertiser_link'), ARP],
    ['hub:notify', ['deploy_notify'], r => !r.reports.some(x => x.kind === 'deploy_notify'), adv(112)],
  ];
  const KIND_OF = { 'hub:start': ['events', 'start'], 'hub:review_due_receipt': ['events', 'review_due'], 'hub:review_due_booking': ['events', 'review_due'],
    'hub:slot_qna': ['events', 'slot'], 'hub:slot_booking': ['events', 'slot'], 'hub:links': ['reports', 'advertiser_link'], 'hub:notify': ['reports', 'deploy_notify'] };
  for (const [tag, names, check, who] of SKIPCASES) {
    await ta(`T8 ${tag} 가 던지면 200 · skipped ${JSON.stringify(names)} · 그 갈래만 비고 다른 갈래는 정상 응답과 같다`, async () => {
      const healthy = await sum(who, { now: NOW1 });
      assert.deepStrictEqual(healthy.skipped, [], '정상 응답은 skipped 가 비어 있어야 비교가 된다');
      failOn = new RegExp('/\\* ' + tag + ' \\*/');
      try {
        const r = await sum(who, { now: NOW1 });
        assert.strictEqual(r.ok, true); assert.deepStrictEqual(r.skipped, names); assert(check(r), '빈 갈래');
        const [field, kind] = KIND_OF[tag];
        const strip = x => { const c = JSON.parse(JSON.stringify(x)); delete c.skipped; delete c.truncated; delete c.generated_at; c[field] = c[field].filter(e => e.kind !== kind); return c; };
        // 실패한 갈래의 줄을 뺀 나머지(상자 · 진행률 · 다른 날짜 줄 · 다른 보고서 줄)는 정상 응답과 똑같다
        assert.deepStrictEqual(strip(r), strip(healthy));
        assert(healthy[field].some(e => e.kind === kind), '정상 응답에 그 갈래의 줄이 있어야 빠진 것이 보인다: ' + tag);
      } finally { failOn = null; }
    });
  }
  await ta('T8 오더·작업표를 못 읽으면 그에 기대는 모든 갈래를 skipped 로(모르는 것을 0 으로 꾸미지 않는다)', async () => {
    failOn = /\/\* hub:tabs \*\//;
    try {
      const r = await sum(A, { now: NOW1 });
      assert.strictEqual(r.ok, true); assert.strictEqual(r.works, null); assert.strictEqual(r.progress, null);
      for (const k of ['works', 'progress', 'start', 'review_due', 'slot', 'advertiser_link', 'deploy_notify']) assert(r.skipped.includes(k), k);
      assert.deepStrictEqual(r.skipped, ['works', 'progress', 'start', 'review_due', 'slot', 'advertiser_link', 'deploy_notify'], '명세 순서');
    } finally { failOn = null; }
  });
  await ta('T8 기본 오더 조회까지 못 읽으면 던진다(입구가 500) — 빈 응답으로 꾸미지 않는다', async () => {
    failOn = /\/\* hub:orders \*\//;
    try { await assert.rejects(() => sum(A)); } finally { failOn = null; }
  });

  /* ═══ 번호 맞추기 · found (명세 4 · 5-1 · 보강 3) ═══ */
  const AUP = 'aaaaaaaa-0050-4000-8000-00000000000a';           // 소문자 번호(저장된 모양)
  const AUP_UP = AUP.toUpperCase();
  await mkOrder({ adv: AUP, status: 'submitted', sales: '' });
  await ta('번호 대소문자 — 대문자로 물어도 소문자로 물은 것과 같은 답(응답의 advertiser_id 만 요청 그대로) · 캐시 열쇠 하나', async () => {
    fresh();
    const lo = await hub.summarize(AUP, { now: NOW1, db: myDb, cache: true });
    const up = await hub.summarize(AUP_UP, { now: NOW1, db: myDb, cache: true });
    assert.strictEqual(lo.advertiser_id, AUP); assert.strictEqual(up.advertiser_id, AUP_UP);
    assert.strictEqual(lo.found, true);
    assert.deepStrictEqual({ ...up, advertiser_id: AUP }, lo);
    assert.strictEqual(hub._cacheSize(), 1, '같은 번호 한 칸');
    fresh();
    const up2 = await hub.summarize(AUP_UP, { now: NOW1, db: myDb, cache: false });
    assert.deepStrictEqual({ ...up2, advertiser_id: AUP }, lo, '캐시 없이도 같다');
    assert.strictEqual(lo.works.waiting_accept, 1);
  });
  await ta('번호 대소문자 — 조회는 소문자 한 가지 모양뿐이다(= $1) · 대문자로 저장된 오더는 찾지 못한다(전제 고정)', async () => {
    const UPSTORED = 'AAAAAAAA-0051-4000-8000-00000000000B';
    await mkOrder({ adv: UPSTORED, status: 'submitted' });
    mineSql.length = 0;
    const r = await sum(UPSTORED); const r2 = await sum(UPSTORED.toLowerCase());
    assert.strictEqual(r.found, false); assert.strictEqual(r2.found, false);
    const q = mineSql.find(x => /hub:orders/.test(x));
    assert(/intranet_advertiser_id\s*=\s*\$1\b/.test(q) && !/ANY\(/.test(q), '= $1 한 가지 모양');
    const src = fs.readFileSync(path.join(SERVER, 'src/services/hubSummary.service.js'), 'utf8');
    assert(!/intranet_advertiser_id\s*=\s*ANY/.test(src), 'ANY 로 두 모양을 찾지 않는다');
  });
  await ta('found — 작업표를 지운 오더만 있는 광고주는 found:false 모양(works·progress null · 빈 줄)이다 · 살아 있는 오더가 하나라도 있으면 true', async () => {
    const ONLY = adv(200);
    await mkOrder({ adv: ONLY, status: 'published', tabDeleted: true }); await mkOrder({ adv: ONLY, status: 'submitted', tabDeleted: true });
    const r = await sum(ONLY);
    assert.deepStrictEqual(r, { ...(await sum(adv(9953))), advertiser_id: ONLY });   // 아예 없는 번호와 같은 모양
    assert.strictEqual(r.found, false); assert.strictEqual(r.works, null); assert.strictEqual(r.progress, null);
    assert.deepStrictEqual([r.events, r.reports, r.skipped], [[], [], []]);
    await mkOrder({ adv: ONLY, status: 'submitted' });
    assert.strictEqual((await sum(ONLY)).found, true);
  });

  /* ═══ 부하 · 경고 기록 · unknown_tabs (검수 지적 1 · 2 · 5) ═══ */
  await ta('부하 — 확인요청 건수는 한 번에 하나씩 묻는다(동시에 둘 이상 없음) · 합은 이전과 같다', async () => {
    let now = 0, max = 0, calls = 0;
    const deps = { ...hub.defaultDeps(), openRequestCounts: async (o) => {
      calls++; now++; max = Math.max(max, now);
      await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r));
      now--; return trackB.openRequestCounts(o);
    } };
    const r = await sum(A, { deps });
    assert(calls >= 3, '끝나지 않은 작업표가 여럿이어야 의미가 있다: ' + calls);
    assert.strictEqual(max, 1);
    assert.strictEqual(r.works.open_requests, 4);                       // T5 와 같은 합
  });
  const { logger } = require('../src/utils/logger');
  const warns = [];
  const origWarn = logger.warn;
  logger.warn = (m) => { warns.push(String(m)); };
  const mine = () => warns.filter(w => w.includes('[hubSummary]'));
  await ta('경고 기록 — 정상일 때는 0줄', async () => {
    warns.length = 0;
    for (const who of [A, ADU, ASL, ARP]) await sum(who, { now: NOW1 });
    assert.deepStrictEqual(mine(), []);
  });
  const WARNCASES = [
    ['hub:tabs', 'tabs', A], ['hub:tab_meta', 'box', A], ['hub:start', 'start', AD], ['hub:review_due_receipt', 'review_due', ADU], ['hub:review_due_booking', 'review_due', ADU],
    ['hub:slot_qna', 'slot', ASL], ['hub:slot_booking', 'slot', ASL], ['hub:links', 'advertiser_link', ARP], ['hub:owners', 'advertiser_link', ARP], ['hub:notify', 'deploy_notify', adv(112)],
  ];
  for (const [tag, branch, who] of WARNCASES) {
    await ta(`경고 기록 — ${tag} 실패 → [hubSummary] 한 줄 · 갈래 이름 ${branch} · 오류 글 앞부분 · 열쇠·SQL 값 없음`, async () => {
      warns.length = 0; failOn = new RegExp('/\\* ' + tag + ' \\*/');
      try { await sum(who, { now: NOW1 }); } finally { failOn = null; }
      const m = mine();
      assert.strictEqual(m.length, 1, JSON.stringify(m));
      assert(m[0].includes(`갈래 실패 ${branch}:`), m[0]);
      assert(m[0].includes('injected failure'), m[0]);
      assert(m[0].length < 300 && !m[0].includes(CANARY) && !/X-Intake|ORDER_INTAKE/.test(m[0]));
    });
  }
  await ta('경고 기록 — 기존 함수가 ok:false 를 돌려줘도(finishedTabsMap → box · tabStatsMap → progress) 한 줄씩 · 열린 요청 실패 → open_requests', async () => {
    warns.length = 0;
    let r = await sum(A, { deps: { ...hub.defaultDeps(), finishedTabsMap: async () => ({ ok: false }) } });
    assert.strictEqual(mine().length, 1); assert(mine()[0].includes('갈래 실패 box:'));
    assert.strictEqual(r.works, null);
    warns.length = 0;
    r = await sum(A, { deps: { ...hub.defaultDeps(), tabStatsMap: async () => ({ ok: false }) } });
    assert.strictEqual(mine().length, 1); assert(mine()[0].includes('갈래 실패 progress:'));
    assert.strictEqual(r.progress, null);
    warns.length = 0;
    r = await sum(A, { deps: { ...hub.defaultDeps(), openRequestCounts: async () => { throw new Error('boom'); } } });
    assert.strictEqual(mine().length, 1); assert(mine()[0].includes('갈래 실패 open_requests:')); assert(r.skipped.includes('works'));
  });
  await ta('경고 기록 — 같은 갈래는 한 번만(여러 작업표가 있어도 줄 수가 늘지 않는다)', async () => {
    warns.length = 0;
    await sum(A, { deps: { ...hub.defaultDeps(), openRequestCounts: async () => { throw new Error('boom'); } } });
    assert.strictEqual(mine().length, 1);
  });

  /* unknown_tabs — 제출 수가 숫자가 아닌 작업표는 합에 더하지 않고 알 수 없는 작업표로 센다 */
  await ta('unknown_tabs — 제출 수가 숫자가 아니면 그 작업표는 알 수 없는 쪽(합계에도 더하지 않는다)', async () => {
    const real = await trackB.tabStatsMap({ force: true });
    const patched = { ...real, map: { ...real.map } };
    patched.map[SB + '\tRUN1'] = { ...real.map[SB + '\tRUN1'], submitted: null };
    patched.map[SB + '\tRUN3'] = { ...real.map[SB + '\tRUN3'], submitted: 'abc' };
    const r = await sum(A, { deps: { ...hub.defaultDeps(), tabStatsMap: async () => patched } });
    assert.deepStrictEqual(r.progress, { total: 10, submitted: 10, unknown_tabs: 2 });   // CAND 10/10 만 센다
    assert(!r.skipped.includes('progress'));
  });

  /* ═══ T8 보강 — 모르는 상태 낱말 · 작업표 메타 · 소유 업체 조회 · 이름 바뀐 작업표 ═══ */
  const AUN = adv(201), SUN = 'SH_UNK';
  await mkTab({ sheet: SUN, tab: 'N1', total: 2 });
  // 지금 DB 는 7가지 상태만 허용한다(work_orders_status_check) — 나중에 새 상태가 생긴 경우를 흉내 내려고 이 시험 DB 에서만 그 제약을 푼다.
  await db.query(`ALTER TABLE work_orders DROP CONSTRAINT work_orders_status_check`);
  const unO = await mkOrder({ adv: AUN, status: 'zzz_unknown', sheet: SUN, tab: 'N1' }); await link(unO, SUN, 'N1');
  await mkOrder({ adv: AUN, status: 'published', sheet: SUN, tab: 'N1' });
  await company('adv_unk'); await own('adv_unk', SUN, 'g_N1'); await advLink('adv_unk', { used: '2026-12-26T16:00:00Z' });
  await notify(SUN, 'N1', '2026-12-20');
  await ta('T8 모르는 상태 낱말 — 상자·진행률·날짜 갈래 전부 skipped · 보고서 줄은 그대로 · 경고 한 줄', async () => {
    warns.length = 0;
    const r = await sum(AUN, { now: NOW1 });
    assert.strictEqual(r.ok, true); assert.strictEqual(r.found, true);
    assert.strictEqual(r.works, null); assert.strictEqual(r.progress, null); assert.deepStrictEqual(r.events, []);
    assert.deepStrictEqual(r.skipped, ['works', 'progress', 'start', 'review_due', 'slot']);
    assert.deepStrictEqual(r.reports.map(x => x.kind), ['advertiser_link', 'deploy_notify']);
    assert.strictEqual(mine().length, 1); assert(mine()[0].includes('갈래 실패 box:'));
  });
  await ta('T8 hub:tab_meta 실패 — 상자를 못 가르니 상자·날짜 갈래 skipped · 보고서 줄은 그대로', async () => {
    failOn = /\/\* hub:tab_meta \*\//;
    try {
      const r = await sum(AUN, { now: NOW1 });
      assert.deepStrictEqual(r.skipped, ['works', 'progress', 'start', 'review_due', 'slot']);
      assert.deepStrictEqual(r.reports.map(x => x.kind), ['advertiser_link', 'deploy_notify']);
    } finally { failOn = null; }
  });
  await ta('T8 hub:owners 실패 — advertiser_link 만 skipped · deploy_notify 는 그대로(다른 갈래도 정상 응답과 같다)', async () => {
    const healthy = await sum(ARP, { now: NOW1 });
    failOn = /\/\* hub:owners \*\//;
    try {
      const r = await sum(ARP, { now: NOW1 });
      assert.deepStrictEqual(r.skipped, ['advertiser_link']);
      assert.strictEqual(r.reports.some(x => x.kind === 'advertiser_link'), false);
      assert.deepStrictEqual(r.works, healthy.works); assert.deepStrictEqual(r.events, healthy.events); assert.deepStrictEqual(r.progress, healthy.progress);
      const r2 = await sum(AUN, { now: NOW1 });     // deploy_notify 가 있는 광고주
      assert.deepStrictEqual(r2.skipped.filter(n => n === 'advertiser_link'), ['advertiser_link']);
      assert.deepStrictEqual(r2.reports.map(x => x.kind), ['deploy_notify']);
    } finally { failOn = null; }
  });
  await ta('알려진 한계 — 이름이 바뀐 작업표(오더에는 옛 이름 · 시트 목록에는 새 이름): 소유 업체를 못 찾아 링크 줄이 없다 · skipped 가 아니다', async () => {
    const SRN = 'SH_REN', AREN = adv(202);
    await mkTab({ sheet: SRN, tab: 'NEWNAME', gid: 'g_ren', total: 0 });          // 시트 목록(raw_sheet_tabs)에는 새 이름
    await company('adv_ren'); await own('adv_ren', SRN, 'g_ren'); await advLink('adv_ren', { used: '2026-12-26T16:00:00Z' });
    await mkOrder({ adv: AREN, status: 'published', sheet: SRN, tab: 'OLDNAME' });   // 오더는 옛 이름
    const r = await sum(AREN, { now: NOW1 });
    assert.strictEqual(r.reports.some(x => x.kind === 'advertiser_link'), false);
    assert.deepStrictEqual(r.skipped, []);
  });

  /* ═══ unkeyed = 「현재 계약이 없는」 오더 수 (명세 5-2 보강 4 · 결정 539) ═══ */
  const settle = (sheet, tab, salesId, deleted) => db.query(
    `INSERT INTO trackb_settlement_links (sheet_id, tab_name, sales_id, quote_id, contract_number, linked_by, deleted_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [sheet, tab, salesId, CANARY + '_견적', CANARY + '_C-번호', CANARY + '_연결자', deleted ? '2026-12-01T00:00:00Z' : null]);
  const SCT = 'SH_CT';
  let ctN = 0;
  /** 한 경우 = 광고주 하나 · 오더 하나(칸 값 · 상태 · 작업표 목록) · 정산 연결 목록. → 통로가 센 unkeyed */
  async function ctCase(o) {
    ctN++;
    const A_ = adv(300 + ctN), tabs = (o.tabs || ['T']).map(t => `c${ctN}_${t}`);
    for (const t of tabs) await mkTab({ sheet: SCT, tab: t, total: 0 });
    const wo = await mkOrder({ adv: A_, status: o.status || 'published', sales: o.cell === undefined ? '' : o.cell });
    for (const t of tabs) await link(wo, SCT, t);
    for (const [ti, sales, del] of (o.links || [])) await settle(SCT, tabs[ti], sales, del);
    return { adv: A_, wo, tabs };
  }
  const CT_CASES = [
    ['연결만(칸 빔 · 살아 있는 연결 · sales_id 있음)', { links: [[0, 'S-1']] }, 0],
    ['칸만(칸 참 · 연결 없음)', { cell: 'S-9' }, 0],
    ['둘 다 있음', { cell: 'S-9', links: [[0, 'S-1']] }, 0],
    ['둘 다 없음', {}, 1],
    ['연결이 소프트삭제됨', { links: [[0, 'S-1', true]] }, 1],
    ['연결의 sales_id 가 빈 글', { links: [[0, '']] }, 1],
    ['연결의 sales_id 가 공백', { links: [[0, '   ']] }, 1],
    ['작업표가 둘이고 둘째에만 연결', { tabs: ['A', 'B'], links: [[1, 'S-2']] }, 0],
    ['작업표가 둘이고 둘 다 연결 없음', { tabs: ['A', 'B'] }, 1],
    ['끝난 오더(done)는 세지 않는다', { status: 'done', links: [] }, 0],
    ['접수 대기 오더도 센다(칸 빔 · 연결 없음)', { status: 'submitted' }, 1],
  ];
  const ctRes = [];
  for (const [name, o, want] of CT_CASES) ctRes.push([name, await ctCase(o), want]);
  for (const [name, c, want] of ctRes) {
    await ta(`unkeyed 현재 계약 — ${name} → ${want}`, async () => {
      const r = await sum(c.adv, { now: NOW1 });
      assert.strictEqual(r.works.unkeyed, want);
    });
  }
  await ta('unkeyed 현재 계약 — 연결을 읽는 문장은 연결의 sales_id·계약번호·견적·연결자 값을 고르지 않고(조건에서만 빈지 본다) 응답 키는 그대로', async () => {
    mineSql.length = 0;
    const r = await sum(ctRes[0][1].adv, { now: NOW1 });
    const q = mineSql.find(x => /hub:contract_links/.test(x));
    assert(q, '/* hub:contract_links */ 문장이 보내져야 한다');
    assert(!/\b(contract_number|quote_id|linked_by)\b/i.test(q), q);
    assert(!/SELECT[^;]*\bsales_id\b[^;]*FROM/i.test(q.replace(/\s+/g, ' ')), 'sales_id 값을 SELECT 하면 안 된다(조건에서만)');
    assert(!JSON.stringify(r).includes(CANARY));
  });
  await ta('unkeyed 현재 계약 — 연결 조회가 던지면 200 · unkeyed null · skipped contract_link · 나머지 works 숫자는 그대로 · 캐시 안 함 · 경고 한 줄(작업오더 칸으로 대신하지 않는다)', async () => {
    const c = ctRes[0][1];                      // 칸은 비어 있고 연결로만 계약이 있다 — 칸으로 대신하면 1 이 된다
    const healthy = await sum(c.adv, { now: NOW1 });
    warns.length = 0; failOn = /\/\* hub:contract_links \*\//;
    try {
      const r = await sum(c.adv, { now: NOW1 });
      assert.strictEqual(r.ok, true); assert.strictEqual(r.works.unkeyed, null);
      assert.deepStrictEqual(r.skipped, ['contract_link']);
      for (const k of Object.keys(healthy.works)) if (k !== 'unkeyed') assert.strictEqual(r.works[k], healthy.works[k], k);
      assert.deepStrictEqual(r.events, healthy.events);
      const m = mine(); assert.strictEqual(m.length, 1, JSON.stringify(m)); assert(m[0].includes('갈래 실패 contract_link:'));
      fresh();
      const n0 = mineSql.length;
      await hub.summarize(c.adv, { now: NOW1, db: myDb, cache: true });
      await hub.summarize(c.adv, { now: NOW1, db: myDb, cache: true });
      assert(mineSql.length - n0 > 10, '실패 응답은 캐시되지 않아 두 번째도 다시 계산한다');
    } finally { failOn = null; }
  });

  /* ═══ T4 단일 출처 ═══ */
  await ta('T4 판정 단일 출처 — 서비스는 trackB 의 finishCandidate · finishedTabsMap · tabStatsMap · openRequestCounts 와 KST 날짜 함수를 그대로 쓴다(사본 0)', () => {
    const d = hub.defaultDeps();
    assert.strictEqual(d.finishCandidate, trackB.finishCandidate);
    assert.strictEqual(d.finishedTabsMap, trackB.finishedTabsMap);
    assert.strictEqual(d.tabStatsMap, trackB.tabStatsMap);
    assert.strictEqual(d.openRequestCounts, trackB.openRequestCounts);
    assert.strictEqual(d.isTabFinishedIn, trackB.isTabFinishedIn);
    assert.strictEqual(d.kstTodayStr, require('../src/services/campaignState.service').kstTodayStr);
    const src = fs.readFileSync(path.join(SERVER, 'src/services/hubSummary.service.js'), 'utf8');
    assert(!/submitted\s*>=\s*\w*\.?total|paid\s*>=\s*\w*\.?total/.test(src), '마감 후보 판정을 다시 짜면 안 된다');
    const noGen = src.replace(/generated_at[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    assert(!/getUTC(Date|Month|FullYear|Day)|toISOString\(\)\s*\.\s*(slice|substring|substr|split)|\.split\(\s*['"]T['"]\s*\)|new Date\([^)]*\)\s*\.\s*toISOString/.test(noGen), '오늘 날짜를 UTC 로 자르면 안 된다(KST 날짜 함수로만)');
  });
  await ta('T4 마감 후보 동등 — 서비스의 finish_candidate = 진행 중 오더의 안 끝난 작업표 중 진짜 finishCandidate 가 참인 오더 수', async () => {
    fresh();
    const st = await trackB.tabStatsMap({ force: true });
    const cand = ['RUN1', 'CAND', 'RUN3'].filter(t => trackB.finishCandidate(st.map[SB + '\t' + t])).length;
    assert.strictEqual((await sum(A)).works.finish_candidate, cand);
    assert.strictEqual(cand, 1);
  });

  /* ═══ T2 개인정보 · T3 읽기 전용(실행) ═══ */
  const FORBIDDEN = ['reviewer_name', 'recipient_name', 'applicant_name', 'applicant_phone', 'phone8', 'phone', 'phone_masked', 'notify_phone', 'bank_name', 'bank_account', 'account_holder',
    'intranet_advertiser_name', 'intranet_advertiser_contact', 'intranet_advertiser_business_number', 'created_by', 'manager_name', 'work_manager', 'updated_by', 'inad_pm', 'manager',
    'finished_by', 'token', 'link_token', 'code', 'chat_room_url', 'work_sheet_url', 'product_url', 'folder_url', 'capture_folder_url', 'admin_memo', 'memo_log', 'special_notes', 'memo',
    'pay_amount', 'review_fee', 'amount', 'settlement', 'body', 'author_name', 'title', 'work_title', 'display_name', 'message_id', 'file_id', 'question_text', 'product_name', 'name', 'contact', 'guide_images',
    'linked_by', 'contract_number', 'quote_id', 'shipping_fee', 'agreed_coupon', 'thumbnail_url', 'updated_by_name', 'campaign_name', 'spreadsheet_title', 'close_reason', 'deleted_by_name'];
  await ta('T2a 서비스가 DB 에 보낸 모든 SQL 글에 금지 칸 이름이 하나도 없다 (이름·연락처·계좌·금액·열쇠·자유 글)', async () => {
    mineSql.length = 0;
    for (const who of [A, AD, ADU, ASL, AEV, ARP, adv(110), adv(112)]) await sum(who, { now: NOW1 });
    assert(mineSql.length > 20, '서비스 SQL 이 기록돼야 한다: ' + mineSql.length);
    for (const col of FORBIDDEN) {
      const re = new RegExp('\\b' + col + '\\b', 'i');
      const hit = mineSql.find(s => re.test(s));
      assert(!hit, `금지 칸 ${col} 가 SQL 에 있다: ${hit && hit.replace(/\s+/g, ' ').slice(0, 160)}`);
    }
  });
  await ta('T3 실제 실행된 SQL 이 전부 SELECT/WITH 로 시작한다(서비스 것 + 부른 기존 함수 것 모두 · 쓰기 0)', () => {
    const start = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '').trim();
    const nonRead = [...mineSql, ...allSql].filter(s => !/^(SELECT|WITH)\b/i.test(start(s)));
    assert.deepStrictEqual(nonRead.map(s => s.slice(0, 80)), []);
    // ★ WITH 로 시작하는 문장 안의 쓰기(WITH … UPDATE)도 잡는다 — 모든 문장에서 쓰기 낱말을 찾는다(따옴표 안 글은 뺀다)
    const bare = s => start(s).replace(/'(?:[^']|'')*'/g, "''");
    const writes = allSql.filter(s => /\b(INSERT\s+INTO|UPDATE\s+[\w."]+\s+SET|DELETE\s+FROM|MERGE\s+INTO|TRUNCATE|ALTER\s+(TABLE|INDEX|SEQUENCE)|DROP\s+(TABLE|INDEX|SEQUENCE|VIEW|FUNCTION)|CREATE\s+(TABLE|INDEX|SEQUENCE|VIEW|FUNCTION|TEMP|TEMPORARY|OR)|FOR\s+UPDATE)\b/i.test(bare(s)));
    assert.deepStrictEqual(writes.map(s => s.replace(/\s+/g, ' ').slice(0, 100)), []);
  });
  await ta('T2b 응답 전체 — 허용 칸 목록 밖의 키가 없고 · 전화·메일·주소·긴 토큰·한글 글이 없다', () => {
    assert(responses.length > 30, '응답 수집: ' + responses.length);
    const KEYS = {
      top: ['ok', 'schema', 'system', 'generated_at', 'today_kst', 'advertiser_id', 'found', 'works', 'progress', 'events', 'reports', 'truncated', 'skipped'],
      works: ['total', 'in_progress', 'waiting_accept', 'running', 'setup', 'returned', 'finished', 'finish_candidate', 'open_requests', 'unkeyed'],   // unkeyed 는 숫자 또는 null(contract_link 실패)
      progress: ['total', 'submitted', 'unknown_tabs'], event: ['date', 'kind', 'basis', 'count'], report: ['kind', 'status', 'issued_at', 'seen_at', 'shared', 'date', 'count'], truncated: ['events', 'reports'],
    };
    const ENUM = new Set(['review', 'start', 'slot', 'review_due', 'campaign', 'order_hope', 'advertiser_link', 'deploy_notify', 'active', 'inactive', 'accepted',
      'works', 'progress', 'start', 'review_due', 'slot', 'advertiser_link_shared', 'contract_link']);
    const subset = (obj, allowed, where) => { for (const k of Object.keys(obj)) assert(allowed.includes(k), where + ' 에 허용 밖 키: ' + k); };
    const walk = (v, where) => {
      if (typeof v === 'string') {
        if (/^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/.test(v)) return;   // 광고주 번호(요청한 그대로) — 모양 자체가 UUID
        assert(!/\d{2,3}-\d{3,4}-\d{4}|\b01\d{8,9}\b/.test(v), where + ' 전화 모양: ' + v);
        assert(!/@/.test(v), where + ' 메일 모양'); assert(!/https?:|www\./i.test(v), where + ' 주소');
        assert(!/[가-힣]/.test(v), where + ' 한글 글: ' + v);
        const ok = ENUM.has(v) || /^\d{4}-\d{2}-\d{2}$/.test(v) || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) || /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/.test(v);
        assert(ok, where + ' 허용 모양이 아닌 글: ' + v.slice(0, 40));
        assert(ENUM.has(v) || !(v.length >= 20 && /^[A-Za-z0-9_-]+$/.test(v) && !/^\d{4}-\d{2}-\d{2}T/.test(v)) || /^[0-9A-Fa-f-]{36}$/.test(v), where + ' 토큰 모양');
      } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, where + '[' + i + ']'));
      else if (v && typeof v === 'object') for (const k of Object.keys(v)) walk(v[k], where + '.' + k);
    };
    for (const r of responses) {
      subset(r, KEYS.top, 'top'); if (r.works) { subset(r.works, KEYS.works, 'works'); assert(r.works.unkeyed === null || Number.isInteger(r.works.unkeyed), 'unkeyed 는 숫자 또는 null'); } if (r.progress) subset(r.progress, KEYS.progress, 'progress');
      (r.events || []).forEach(e => subset(e, KEYS.event, 'event')); (r.reports || []).forEach(x => subset(x, KEYS.report, 'report')); subset(r.truncated, KEYS.truncated, 'truncated');
      walk(r, 'res');
    }
  });
  await ta('T2c 심어 둔 표식(CANARY…)과 전화 8자리가 응답 전체 글에 0건 — 이름·연락처·사업자번호·열쇠·작업명·메모·주소·마감자·작성자', () => {
    const all = JSON.stringify(responses);
    assert(!all.includes(CANARY), '표식이 샌다: ' + (all.match(/.{20}CANARY.{20}/) || [])[0]);
    assert(!all.includes(PHONE8)); assert(!/1234567890|010-1234/.test(all));
    assert(!all.includes('ffffffff-0777'), '다른 광고주의 번호가 응답에 샌다');
  });

  /* ═══ 30초 캐시 ═══ */
  await ta('캐시 — 같은 번호 30초 안은 다시 계산하지 않는다 · 30초가 지나면 다시 · 번호가 다르면 따로', async () => {
    fresh();
    const t0 = new Date('2026-12-28T03:00:00Z');
    const n0 = mineSql.length;
    const a = await hub.summarize(ARP, { now: t0, db: myDb, cache: true });
    const n1 = mineSql.length; assert(n1 > n0);
    const b = await hub.summarize(ARP, { now: new Date(t0.getTime() + 29000), db: myDb, cache: true });
    assert.strictEqual(mineSql.length, n1, '30초 안: SQL 0'); assert.deepStrictEqual(b, a);
    const c = await hub.summarize(ARP.toUpperCase(), { now: new Date(t0.getTime() + 29500), db: myDb, cache: true });
    assert.strictEqual(mineSql.length, n1, '대소문자만 다른 번호도 같은 키'); assert.strictEqual(c.advertiser_id, ARP.toUpperCase());
    await hub.summarize(ARP, { now: new Date(t0.getTime() + 31000), db: myDb, cache: true });
    assert(mineSql.length > n1, '30초 뒤: 다시 계산');
    const n2 = mineSql.length;
    await hub.summarize(AD, { now: new Date(t0.getTime() + 31500), db: myDb, cache: true });
    assert(mineSql.length > n2, '다른 번호는 따로');
  });
  await ta('캐시 — 일부 갈래가 실패한 응답은 담지 않는다(다음 요청이 다시 시도한다)', async () => {
    fresh();
    const t0 = new Date('2026-12-28T03:00:00Z');
    failOn = /\/\* hub:links \*\//;
    let r1; try { r1 = await hub.summarize(ARP, { now: t0, db: myDb, cache: true }); } finally { failOn = null; }
    assert(r1.skipped.length > 0);
    const n = mineSql.length;
    const r2 = await hub.summarize(ARP, { now: new Date(t0.getTime() + 1000), db: myDb, cache: true });
    assert(mineSql.length > n, '실패 응답은 캐시되지 않았다'); assert.deepStrictEqual(r2.skipped, []);
  });
  await ta('캐시 — 크기 상한 500 (넘으면 오래된 것부터 버린다)', async () => {
    fresh();
    const t0 = new Date('2026-12-28T03:00:00Z');
    for (let i = 0; i < hub.CACHE_MAX + 20; i++) await hub.summarize(adv(100000 + i), { now: new Date(t0.getTime() + i), db: myDb, cache: true });
    assert.strictEqual(hub._cacheSize(), hub.CACHE_MAX);
  });

  console.log(`\n  ${pass} passed, ${fail} failed\n`);
  if (fail) process.exit(1);
})().catch(e => { console.error(e); process.exit(1); });
