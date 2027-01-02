/**
 * reviewCaptureDelete.test.js — 작업보드 「잘못 낸 리뷰 삭제」 회귀가드 (결정 574)
 * 실행: node tests/reviewCaptureDelete.test.js  (PGLITE_MODULE 이 없으면 저장소 설치본을 쓴다 — SKIP 은 통과가 아니다)
 *
 * 위험:
 *  ① 지웠다고 나오는데 다시 「제출」로 돌아간다(참여 원장 트리거 · 편집 덧씌움 · 장부 재생성) → 안 쓴 리뷰에 돈이 나간다.
 *  ② 이미 입금한 줄을 지우고 다시 냈을 때 또 입금 대상에 오른다.
 *  ③ 이체 결과를 기다리는 줄을 지워 입금 기록을 못 남긴다.
 *  ④ 지운 사진이 남아 「중복」으로 잡히거나 화면에 계속 보인다 · 현금영수증까지 사라진다.
 *  ⑤ 리뷰어가 다시 낼 수 없는 작업(마감·보관·종결)에서 지워 막다른 길이 된다.
 * ★ DB 는 저장소 migrations 그대로(트리거 실물) · 제출·업로드·입금 대상·회차 담기는 실제 처리기. 드라이브만 가짜. 운영에 닿지 않는다.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const SERVER = path.join(__dirname, '..');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-review-delete-secret';
process.env.AI_REVIEW_FOLDER_ID = 'FAKE_ROOT_FOLDER_000';

let pass = 0;
const t = (name, cond, extra) => { assert(cond, name + (extra === undefined ? '' : ' :: ' + JSON.stringify(extra))); pass++; console.log('  ✓ ' + name); };

const HEADERS = ['번호', '구매일자', '주문번호', '수취인', 'id', '연락처', '주소', '은행', '계좌번호', '예금주', '결제금액', '리뷰', '입금', '비고'];
const NOTICE = '제출하신 리뷰가 삭제되었습니다. 리뷰를 다시 확인하신 뒤 새로 제출해 주세요.';

async function openDb() {
  const mod = process.env.PGLITE_MODULE || require.resolve('@electric-sql/pglite');
  const { PGlite } = require(mod);
  const base = path.dirname(require.resolve(mod));
  const ext = n => require(require.resolve('@electric-sql/pglite/contrib/' + n, { paths: [base] }))[n];
  const db = new PGlite({ extensions: { pgcrypto: ext('pgcrypto'), pg_trgm: ext('pg_trgm') } });
  const dir = path.join(SERVER, 'migrations');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    try { await db.exec(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { /* PGlite 에서 안 도는 몇 파일 */ }
  }
  const trg = (await db.query(`SELECT 1 FROM pg_trigger WHERE tgname IN ('reviewer_participation_cp','reviewer_participation_index','reviewer_participation_edits')`)).rows;
  assert(trg.length === 3, '참여 원장 트리거가 실물로 올라와야 한다');
  return db;
}

(async () => {
  console.log('\n▶ 작업보드 리뷰 삭제(결정 574)\n');
  const db = await openDb();
  let intercept = null;   // 시험에서만 쓰는 가로채기(undefined = 그대로 실행)
  const query = async (sql, params) => {
    if (intercept) { const over = await intercept(String(sql), params); if (over !== undefined) return over; }
    const r = await db.query(sql, params || []);
    return { rows: r.rows, rowCount: r.affectedRows || r.rows.length };
  };
  const pool = { query, connect: async () => ({ query, release() {} }), on() {}, end: async () => {} };
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  require('../src/utils/logger').logger.level = 'error';   // 처리기들의 안내 로그가 결과를 덮지 않게
  const q =async (s, p) => (await query(s, p)).rows;
  const one = async (s, p) => (await q(s, p))[0];

  /* ── 가짜 드라이브 ─────────────────────────────────────────────── */
  const drive = require('../src/services/drive.service');
  let driveSeq = 0;
  const trashed = [];
  const okTrash = async files => { trashed.push(...files.map(f => f.id)); return { success: files.length, failed: 0, errors: [] }; };
  drive.trashFiles = okTrash;
  drive.uploadFileBase64 = async (data, name) => { const id = 'drvfile' + String(++driveSeq).padStart(6, '0'); return { id, name, webViewLink: 'https://drive.google.com/file/d/' + id + '/view' }; };
  drive.getOrCreateSubFolder = async () => ({ id: 'FAKE_SUB_FOLDER_000' });

  const trackB = require('../src/services/trackB.service');
  const ledger = require('../src/services/sheetlessLedger.service');
  const pay = require('../src/services/payment.service');
  const obligation = require('../src/services/reviewObligation.service');
  const inspect = require('../src/services/reviewInspect.service');
  const csBridge = require('../src/services/csBridge.service');
  const search = require('../src/services/search.service');
  const workKind = require('../src/services/workKindContext.service');
  const sessions = require('../src/services/reviewerSession.service');
  const handlerOf = (router, method, p) => {
    const layer = router.stack.find(l => l.route && l.route.path === p && l.route.methods[method]);
    return layer && layer.route.stack[layer.route.stack.length - 1].handle;
  };
  const chainOf = (router, method, p) => {
    const layer = router.stack.find(l => l.route && l.route.path === p && l.route.methods[method]);
    return layer && layer.route.stack.map(s => s.handle);
  };
  const fakeRes = () => {
    const res = { statusCode: 200, body: null, headers: {} };
    res.status = c => { res.statusCode = c; return res; };
    res.json = b => { res.body = b; res.done = true; return res; };
    res.set = (k, v) => { res.headers[k] = v; return res; };
    res.setHeader = res.set;
    res.getHeader = k => res.headers[k];
    return res;
  };
  const call = async (h, { body = {}, params = {}, query: qs = {}, headers = {} } = {}) => {
    const res = fakeRes(); let err = null;
    await h({ body, params, query: qs, headers, ip: '127.0.0.1', get: () => '' }, res, e => { err = e || null; });
    if (err) throw err;
    return res;
  };
  const submitReview = handlerOf(require('../src/routes/submit.routes'), 'post', '/review');
  const uploadReview = handlerOf(require('../src/routes/diag.routes'), 'post', '/review-upload');
  const myFiles = handlerOf(require('../src/routes/reviewEdit.routes'), 'get', '/my-files');
  const editRequest = handlerOf(require('../src/routes/reviewEdit.routes'), 'post', '/request');

  /* ── 작업(무시트 탭) · 참여자 ───────────────────────────────────── */
  async function makeTab(key, { workKind: kind = 'review', captureSlots = null } = {}) {
    const w = { sheetId: 'virtual:rvd-' + key, tabName: '가짜작업 ' + key, gid: 'g' + key, campId: 'camp_rvd_' + key, next: 2 };
    await q(`INSERT INTO tab_configs (sheet_id, tab_name, tab_gid, sheetless, work_kind, folder_url, capture_slots)
             VALUES ($1,$2,$3,TRUE,$4,'https://drive.google.com/drive/folders/FAKE_REVIEW_FOLDER_000',$5::jsonb)`,
      [w.sheetId, w.tabName, w.gid, kind, captureSlots ? JSON.stringify(captureSlots) : null]);
    await q(`INSERT INTO recruit_campaigns (id, title, status, participation_mode, linked_sheet_id, linked_tab_name, linked_tab_gid, work_kind,
               recruit_total, daily_limit, hold_ttl_min, multi_account_mode, review_fee, transfer_bank, transfer_memo)
             VALUES ($1,$2,'active',TRUE,$3,$2,$4,$5,30,30,20,FALSE,3000,'케이뱅크','인애드')`, [w.campId, w.tabName, w.sheetId, w.gid, kind]);
    return w;
  }
  let people = 0;
  const rebuild = w => ledger.rebuildLedgers({ sheetId: w.sheetId, tabName: w.tabName, columns: HEADERS, by: 'test' });
  async function addSeat(w) {
    const n = ++people;
    const p = { ...w, n, seq: w.next++, name: '가짜리뷰어' + n, phone: '0100000' + String(1000 + n) };
    p.phone8 = p.phone.slice(-8);
    await q(`INSERT INTO reviewers (name, phone, bank_name, bank_account, account_holder, address)
             VALUES ($1,$2,'국민은행',$3,$1,'서울 가짜구')`, [p.name, p.phone, '90000000' + String(100 + n)]);
    p.reviewerId = (await one('SELECT id FROM reviewers WHERE phone8=$1', [p.phone8])).id;
    const row = { 번호: String(n), 구매일자: '12/20', 수취인: p.name, 연락처: p.phone, 은행: '국민은행', 계좌번호: '90000000' + String(100 + n),
      예금주: p.name, 결제금액: '20000', 리뷰: '', 입금: '', 비고: '' };
    p.rowId = (await one(`INSERT INTO campaign_participants (sheet_id, tab_gid, tab_name, seq, reviewer_name, recipient_name, phone8, row_json, active, source, identity_key, owner_reviewer_id)
             VALUES ($1,$2,$3,$4,$5,$5,$6,$7::jsonb,TRUE,'sheet',$8,$9) RETURNING id`,
      [w.sheetId, w.gid, w.tabName, p.seq, p.name, p.phone8, JSON.stringify(row), 'idk-' + n, p.reviewerId])).id;
    await rebuild(w);
    p.token = sessions.issueReviewerSession({ ownerReviewerId: p.reviewerId, loginName: p.name, loginPhone8: p.phone8 });
    return p;
  }
  const image = s => Buffer.from('fake-image-' + s).toString('base64');
  /** 리뷰어 실제 업로드 → 실제 제출 */
  async function upload(p, data, slot = 'review') {
    const res = await call(uploadReview, { headers: { 'x-reviewer-token': p.token },
      body: { sheetId: p.sheetId, tabName: p.tabName, gid: p.gid, rowIndex: p.seq, reviewerName: p.name, slotKey: slot, files: [{ data, mimeType: 'image/jpeg' }] } });
    return res.body;
  }
  async function submit(p, batch) {
    return call(submitReview, { headers: { 'x-reviewer-token': p.token },
      body: { sheetId: p.sheetId, tabName: p.tabName, gid: p.gid, rowIndex: p.seq, uploadBatchId: batch } });
  }
  async function submitted(w, { data, cell = '12/30 00:17' } = {}) {
    const p = await addSeat(w);
    const up = await upload(p, data || image('seat' + p.n));
    assert(up && up.uploaded === 1, '업로드 실패 ' + JSON.stringify(up));
    p.fileId = up.files.find(f => f.fileId).fileId;
    const res = await submit(p, up.uploadBatchId);
    assert(res.statusCode === 200 && res.body.ok !== false && !res.body.error, '제출 실패 ' + JSON.stringify(res.body));
    await q(`UPDATE campaign_participants SET row_json = jsonb_set(row_json, '{리뷰}', to_jsonb($2::text)) WHERE id=$1`, [p.rowId, cell]);
    await rebuild(w);
    return p;
  }

  const state = async p => ({
    cp: await one(`SELECT is_submitted, row_json->>'리뷰' AS cell, row_json->>'입금' AS paidcell, is_paid, submit_col FROM campaign_participants WHERE id=$1`, [p.rowId]),
    ri: await one(`SELECT is_submitted, is_submitted2, review_file_id, review_file_url, review_file_name, review_file_count, review_file_at FROM review_index WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3`, [p.sheetId, p.tabName, p.seq]),
    rp: await one(`SELECT review_obligation_status AS status, review_evidence AS ev FROM reviewer_participations WHERE campaign_participant_id=$1 AND lifecycle_status='active'`, [p.rowId]),
    subs: await q(`SELECT file_id, slot_key, routed_from_slot, routed_by, completed_at, file_hash FROM review_submissions WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3 ORDER BY uploaded_at, file_id`, [p.sheetId, p.tabName, p.seq]),
  });
  const snapshot = async p => JSON.stringify({
    s: await state(p),
    edits: await q(`SELECT field, anchor_type, value_text, reverted_at FROM participant_edits WHERE sheet_id=$1 AND tab_name=$2 ORDER BY id`, [p.sheetId, p.tabName]),
    insp: await q(`SELECT file_id, status, resolved_by FROM review_inspections WHERE sheet_id=$1 AND tab_name=$2 ORDER BY file_id`, [p.sheetId, p.tabName]),
    cs: (await one('SELECT COUNT(*)::int AS n FROM cs_messages')).n,
    log: (await one(`SELECT COUNT(*)::int AS n FROM reviewer_event_logs WHERE event_type='review_capture_deleted'`)).n,
    trash: trashed.length,
  });
  const look = p => trackB.previewWorkdeskReviewDelete({ sheetId: p.sheetId, tabName: p.tabName, rowId: p.rowId });
  const del = async (p, ids) => trackB.deleteWorkdeskReview({ sheetId: p.sheetId, tabName: p.tabName, rowId: p.rowId,
    expectFileIds: ids || (await look(p)).files.map(f => f.fileId), by: '가짜직원' });
  const target = async p => (await pay.listPaymentTargets({ includeFinished: true })).items
    .find(it => it.sheetId === p.sheetId && it.tabName === p.tabName && Number(it.rowIndex) === p.seq);
  /** 거절 = GET 의 block 과 POST 의 error 가 같고, 아무것도 안 바뀐다 */
  async function refused(name, p, code, ids) {
    const before = await snapshot(p);
    const pre = await look(p);
    t(`${name} → GET block=${code}`, pre.ok === true && pre.block === code, pre);
    const out = await del(p, ids || pre.files.map(f => f.fileId));
    t(`${name} → POST ${code}`, out.ok === false && out.error === code, out);
    t(`${name} → 쓰기 0`, before === await snapshot(p));
  }

  const A = await makeTab('A');

  /* ── 0) 자료 모양 = 운영 ─────────────────────────────────────── */
  console.log('0) 시험 자료');
  const p1 = await submitted(A);
  {
    const s = await state(p1);
    t('제출한 줄: 칸에 시각 · 두 장부 제출 · 의무 완료(증거에 web_submission) · 줄의 submit_col 은 비어 있음', s.cp.cell === '12/30 00:17' && s.ri.is_submitted === true
      && s.rp.status === 'fulfilled' && !!s.rp.ev.web_submission && s.rp.ev.value !== undefined && s.cp.submit_col == null, s);
    t('원장 1장: review 칸 · 완료 시각 · 파일 지문', s.subs.length === 1 && s.subs[0].slot_key === 'review' && !!s.subs[0].completed_at && !!s.subs[0].file_hash && s.ri.review_file_id === p1.fileId, s);
  }

  /* ── 1) 미입금 줄 삭제 ──────────────────────────────────────── */
  console.log('\n1) 미입금 줄 삭제');
  t('삭제 전에는 입금 대상', !!(await target(p1)));
  {
    const before = await snapshot(p1);
    const pre = await look(p1);
    t('GET: 이름·사진·제출·미입금·보낼 문구·알림 가능 · block 없음', pre.ok === true && pre.name === p1.name && pre.files.length === 1 && pre.files[0].fileId === p1.fileId
      && pre.submitted === true && pre.payout === 'none' && pre.block === null && pre.noticeText === NOTICE && pre.canNotify === true, pre);
    t('GET 은 아무것도 쓰지 않는다', before === await snapshot(p1));
    const out = await del(p1);
    t('POST 응답 모양', JSON.stringify(out) === JSON.stringify({ ok: true, rowIndex: p1.seq, payout: 'none', trashed: 1, kept: 0, notified: true }), out);
  }
  t('★ 입금 대상에서 빠진다', !(await target(p1)));
  {
    const s = await state(p1);
    t('리뷰 칸 비움 · 두 장부 미제출 · 의무 대기', s.cp.cell === '' && s.cp.is_submitted === false && s.ri.is_submitted === false && s.rp.status === 'pending', s);
    // value 는 이어지는 트리거가 지금 칸 값(빈 값)으로 다시 적는다 — 옛 제출 시각이 남지 않으면 된다.
    t('증거에서 web_submission 제거 · 옛 제출 시각 없음', s.rp.ev.web_submission === undefined && !s.rp.ev.value, s.rp);
    t('원장: trashed · 옛 칸 이름 보관 · 완료 시각·지문 비움', s.subs[0].slot_key === 'trashed' && s.subs[0].routed_from_slot === 'review'
      && s.subs[0].routed_by === 'review-delete:가짜직원' && s.subs[0].completed_at === null && s.subs[0].file_hash === null, s.subs);
    t('대표 이미지 비움', s.ri.review_file_id === null && s.ri.review_file_url === null && s.ri.review_file_name === null && s.ri.review_file_at === null && Number(s.ri.review_file_count) === 0, s.ri);
    const insp = await one('SELECT status, resolved_by FROM review_inspections WHERE file_id=$1', [p1.fileId]);
    t('검수 카드 닫음', insp && insp.status === 'resolved', insp);
    t('드라이브 휴지통', trashed.includes(p1.fileId));
    const msg = await one(`SELECT m.* FROM cs_messages m JOIN cs_threads th ON th.id = m.thread_id WHERE th.reviewer_phone8=$1`, [p1.phone8]);
    t('★ 리뷰어 계정으로 1:1 문구 그대로', !!msg && JSON.stringify(msg).includes(NOTICE) && JSON.stringify(msg).includes('가짜직원'), msg);
    const ev = await one(`SELECT * FROM reviewer_event_logs WHERE event_type='review_capture_deleted' AND sheet_id=$1`, [p1.sheetId]);
    t('작업 기록 1건(누가·몇 행·어느 파일·입금 상태)', !!ev && JSON.stringify(ev).includes(p1.fileId) && JSON.stringify(ev).includes('가짜직원'), ev);
    const d = require('../src/services/reviewerEventLog.service').describeEvent({ eventType: 'review_capture_deleted', context: { by: '가짜직원', payout: 'paid' } });
    t('작업 기록 화면 문구(누가 · 입금 완료 줄 안내)', d.problem.includes('가짜직원') && d.action.includes('입금'), d);
  }

  /* ── 2) 뒤따르는 재생성·수정에도 미제출 유지 ─────────────────── */
  console.log('\n2) 다시 살아나지 않는다');
  await rebuild(A);
  {
    const ed = await trackB.editWorkdeskRow({ sheetId: A.sheetId, tabName: A.tabName, rowId: p1.rowId, field: 'col:비고', value: '메모', by: '가짜직원' });
    assert(ed.ok !== false, '무관한 수정 실패 ' + JSON.stringify(ed));
    await rebuild(A);
    const s = await state(p1);
    t('장부 재생성·다른 칸 수정 뒤에도 미제출', s.cp.cell === '' && s.cp.is_submitted === false && s.ri.is_submitted === false && s.rp.status === 'pending' && !(await target(p1)), s);
    t('★ 14: 다시 독촉할 수 있는 상태(canRemind)', await obligation.canRemind({ sheetId: p1.sheetId, tabName: p1.tabName, rowIndex: p1.seq }, pool) === true);
  }

  /* ── 2-1) 직원이 칸에 직접 적은 덧씌움 ──────────────────────── */
  console.log('\n2-1) 편집 덧씌움이 있는 줄(4a)');
  {
    const p = await submitted(A);
    await q(`INSERT INTO participant_edits (sheet_id, tab_name, anchor_type, anchor_value, field, kind, value_text, created_by)
             VALUES ($1,$2,'identity',$3,'col:리뷰','text','제출','가짜직원')`, [p.sheetId, p.tabName, 'idk-' + p.n]);
    await q(`INSERT INTO participant_edits (sheet_id, tab_name, anchor_type, anchor_value, field, kind, value_bool, created_by)
             VALUES ($1,$2,'manual',$3,'is_submitted','bool',TRUE,'가짜직원')`, [p.sheetId, p.tabName, p.rowId]);
    const out = await del(p);
    t('덧씌움이 있어도 삭제된다', out.ok === true, out);
    const live = await q(`SELECT field FROM participant_edits WHERE sheet_id=$1 AND tab_name=$2 AND anchor_value = ANY($3) AND reverted_at IS NULL AND field <> 'col:비고'`, [p.sheetId, p.tabName, ['idk-' + p.n, p.rowId]]);
    t('★ 두 앵커의 덧씌움을 모두 되돌렸다', live.length === 0, live);
    t('의무 대기', (await state(p)).rp.status === 'pending');
  }

  /* ── 3) 이미 입금한 줄 ─────────────────────────────────────── */
  console.log('\n3) 이미 입금한 줄');
  async function paidItem(p, status) {
    const b = (await one(`INSERT INTO payment_batches (bank, created_by) VALUES ('kbank','test') RETURNING id`)).id;
    await q(`INSERT INTO payment_batch_items (batch_id, sheet_id, tab_name, row_index, reviewer_name, phone8, amount, status) VALUES ($1,$2,$3,$4,$5,$6,23000,$7)`,
      [b, p.sheetId, p.tabName, p.seq, p.name, p.phone8, status]);
  }
  for (const withCell of [true, false]) {
    const p = await submitted(A);
    await paidItem(p, 'paid');
    if (withCell) {
      await q(`UPDATE campaign_participants SET row_json = jsonb_set(row_json, '{입금}', '"12/31"'), is_paid = TRUE WHERE id=$1`, [p.rowId]);
      await rebuild(A);
    }
    const label = withCell ? '입금 칸·PAID 있음' : '회차 기록만';
    const item = JSON.stringify(await q('SELECT * FROM payment_batch_items WHERE sheet_id=$1 AND row_index=$2', [p.sheetId, p.seq]));
    const s0 = await state(p);
    t(`${label}: GET payout=paid · 막지 않음`, (await look(p)).payout === 'paid' && (await look(p)).block === null);
    const out = await del(p);
    t(`${label}: 삭제 성공 · payout paid`, out.ok === true && out.payout === 'paid', out);
    const s1 = await state(p);
    t(`${label}: 입금 칸·입금 표시·회차 항목 그대로`, s1.cp.paidcell === s0.cp.paidcell && s1.cp.is_paid === s0.cp.is_paid && s1.ri.is_submitted2 === s0.ri.is_submitted2
      && item === JSON.stringify(await q('SELECT * FROM payment_batch_items WHERE sheet_id=$1 AND row_index=$2', [p.sheetId, p.seq])), { s0, s1 });
    const up = await upload(p, image('again' + p.n));
    const res = await submit(p, up.uploadBatchId);
    t(`${label}: 다시 제출된다`, up.uploaded === 1 && res.statusCode === 200 && !res.body.error, { up, body: res.body });
    await rebuild(A);
    t(`★ ${label}: 다시 내도 입금 대상에 오르지 않는다`, (await state(p)).ri.is_submitted === true && !(await target(p)));
  }
  {
    const p = await submitted(A);
    await q(`INSERT INTO payment_records (sheet_id, tab_name, reviewer_name, row_index, amount) VALUES ($1,$2,$3,$4,'23000')`, [p.sheetId, p.tabName, p.name, p.seq]);
    t('수동 입금 원장만 있어도 payout=paid', (await look(p)).payout === 'paid');
  }

  /* ── 4) 이체 결과 대기 ─────────────────────────────────────── */
  console.log('\n4) 이체 결과 대기');
  {
    const p = await submitted(A);
    await paidItem(p, 'pending');
    t('GET payout=pending', (await look(p)).payout === 'pending');
    await refused('이체 대기', p, 'payout_in_progress');
  }

  /* ── 5) 거절 ───────────────────────────────────────────────── */
  console.log('\n5) 거절 사유');
  {
    const out = await trackB.deleteWorkdeskReview({ sheetId: A.sheetId, tabName: A.tabName, rowId: '00000000-0000-0000-0000-000000000000', expectFileIds: [], by: 'x' });
    t('없는 줄 = row_not_found', out.ok === false && out.error === 'row_not_found', out);
    for (const bad of [{}, { sheetId: A.sheetId, tabName: A.tabName }, { sheetId: A.sheetId, tabName: A.tabName, rowId: p1.rowId }, { sheetId: A.sheetId, tabName: A.tabName, rowId: 'not-a-uuid', expectFileIds: [] }]) {
      const r = await trackB.deleteWorkdeskReview({ ...bad, by: 'x' });
      t('빠지거나 틀린 값 = bad_request ' + Object.keys(bad).join(','), r.ok === false && r.error === 'bad_request', r);
    }
    const p = await submitted(A);
    await q('UPDATE campaign_participants SET active=FALSE WHERE id=$1', [p.rowId]);
    const out2 = await del(p, [p.fileId]);
    t('빠진(비활성) 줄 = row_not_found', out2.ok === false && out2.error === 'row_not_found', out2);
  }
  {
    const p = await addSeat(A);
    await refused('제출도 사진도 없는 줄', p, 'nothing_to_delete');
  }
  {
    const p = await submitted(A);
    await q(`INSERT INTO review_edit_requests (sheet_id, tab_name, row_index, phone8, old_file_id) VALUES ($1,$2,$3,$4,$5)`, [p.sheetId, p.tabName, p.seq, p.phone8, p.fileId]);
    await refused('교체 요청 대기', p, 'pending_edit_request');
  }
  {
    const p = await submitted(A);
    await q(`INSERT INTO workdesk_review_resolutions (participant_id, review_participation_id, sheet_id, tab_name, row_index, resolution, reason, resolved_by)
             SELECT id, review_participation_id, sheet_id, tab_name, seq, 'closed_no_review', '시험', 'x' FROM campaign_participants WHERE id=$1`, [p.rowId]);
    await refused('미작성 종결', p, 'closed_no_review');
  }
  for (const marker of ['미작성 종결', '취소건']) {
    const p = await submitted(A);
    await q(`UPDATE campaign_participants SET row_json = jsonb_set(row_json, '{리뷰}', to_jsonb($2::text)) WHERE id=$1`, [p.rowId, marker]);
    await refused('옛 종결 표시(' + marker + ') 칸', p, 'closed_no_review');
  }
  {
    const W = await makeTab('closed');
    const p = await submitted(W);
    await q('UPDATE tab_configs SET is_closed=TRUE WHERE sheet_id=$1', [W.sheetId]);
    await refused('닫힌 작업', p, 'work_closed');
    await q('UPDATE tab_configs SET is_closed=FALSE WHERE sheet_id=$1', [W.sheetId]);
    await q(`INSERT INTO index_master_archive (sheet_id, tab_name) VALUES ($1,$2)`, [W.sheetId, W.tabName]);
    await refused('보관함 작업', p, 'work_closed');
    await q(`DELETE FROM index_master_archive WHERE sheet_id=$1`, [W.sheetId]);
    await q(`UPDATE campaign_participants SET round='1차' WHERE id=$1`, [p.rowId]);
    await q(`UPDATE tab_configs SET archived_rounds='1차' WHERE sheet_id=$1`, [W.sheetId]);
    await refused('보관한 차수', p, 'work_closed');
    await q(`UPDATE tab_configs SET archived_rounds=NULL WHERE sheet_id=$1`, [W.sheetId]);
    await q(`INSERT INTO trackb_tab_finished (sheet_id, tab_name) VALUES ($1,$2)`, [W.sheetId, W.tabName]);
    await refused('마감한 작업', p, 'work_finished');
    await q(`UPDATE trackb_tab_finished SET deleted_at=NOW() WHERE sheet_id=$1`, [W.sheetId]);
    await q('UPDATE tab_configs SET sheetless=FALSE WHERE sheet_id=$1', [W.sheetId]);
    require('../src/utils/sheetlessScope').__resetForTest?.();
    await refused('시트 작업', p, 'not_sheetless');
  }
  {
    const W = await makeTab('blog');
    const p = await submitted(W);
    await q(`UPDATE tab_configs SET work_kind='blog' WHERE sheet_id=$1`, [W.sheetId]);
    await q(`UPDATE recruit_campaigns SET work_kind='blog' WHERE id=$1`, [W.campId]);
    workKind.__setPoolForTest(null);
    await refused('블로그 작업', p, 'blog_not_supported');
    await q(`UPDATE tab_configs SET work_kind='review' WHERE sheet_id=$1`, [W.sheetId]);
    await q(`UPDATE recruit_campaigns SET work_kind='review' WHERE id=$1`, [W.campId]);
    workKind.__setPoolForTest(null);
    intercept = async sql => { if (sql.includes('camp_work_kind')) throw new Error('db down'); };
    try { await refused('작업 종류를 못 읽음', p, 'blog_not_supported'); } finally { intercept = null; workKind.__setPoolForTest(null); }
  }
  {
    const D = await makeTab('dual');
    const p = await submitted(D);
    await q(`UPDATE recruit_campaigns SET channel='네이버+쿠팡' WHERE id=$1`, [D.campId]);
    const app = (await one(`INSERT INTO campaign_applications (campaign_id, applicant_name) VALUES ($1,$2) RETURNING id`, [D.campId, p.name])).id;
    const order = (await one(`INSERT INTO order_submissions (sheet_id, tab_name, recipient, purchase_bundle_version, purchase_bundle_application_id, purchase_bundle_hash,
        purchase_condition_snapshot, purchase_identity_result, purchase_bundle_revision)
      VALUES ($1,$2,$3,1,$4,$5,'{}'::jsonb,'match',1) RETURNING id`, [p.sheetId, p.tabName, p.name, app, 'a'.repeat(64)])).id;
    await q('UPDATE campaign_participants SET order_submission_id=$2 WHERE id=$1', [p.rowId, order]);
    await refused('동시진행 묶음', p, 'dual_not_supported');
    await q('UPDATE campaign_participants SET order_submission_id=NULL WHERE id=$1', [p.rowId]);   // 증빙 없는 가짜 묶음이 뒤의 입금 대상 조회에 섞이지 않게
  }
  {
    const W = await makeTab('nocol');
    const p = await submitted(W);
    await q(`UPDATE review_index SET submit_col=NULL WHERE sheet_id=$1`, [W.sheetId]);
    await refused('리뷰제출 칸 없음', p, 'submit_column_missing');
  }
  {
    const p = await submitted(A);
    const before = await snapshot(p);
    intercept = async sql => (/UPDATE reviewer_participations/.test(sql) ? { rows: [], rowCount: 0 } : undefined);
    let out;
    try { out = await del(p, [p.fileId]); } finally { intercept = null; }
    t('★ 되돌아가지 않으면 state_not_reverted', out.ok === false && out.error === 'state_not_reverted', out);
    t('state_not_reverted → 쓰기 0(통째로 되돌림)', before === await snapshot(p));
  }

  /* ── 6) 그 사이 사진이 바뀜 ────────────────────────────────── */
  console.log('\n6) 사진 목록 불일치');
  {
    const p = await submitted(A);
    for (const [name, ids] of [['모자람', []], ['남음', [p.fileId, 'drvfile_other_000000']], ['다른 파일', ['drvfile_other_000000']]]) {
      const before = await snapshot(p);
      const out = await del(p, ids);
      t(`${name} = capture_changed · 쓰기 0`, out.ok === false && out.error === 'capture_changed' && before === await snapshot(p), out);
    }
    const before = await snapshot(p);
    intercept = async sql => (sql.includes('pg_try_advisory_xact_lock') ? { rows: [{ locked: false }], rowCount: 1 } : undefined);
    let out;
    try { out = await del(p, [p.fileId]); } finally { intercept = null; }
    t('사진 교체가 진행 중이면 capture_changed(교착 대신) · 쓰기 0', out.ok === false && out.error === 'capture_changed' && before === await snapshot(p), out);
  }

  /* ── 7) 지우는 파일 범위 ───────────────────────────────────── */
  console.log('\n7) 현금영수증·구매캡처는 남긴다');
  {
    const C = await makeTab('cash', { captureSlots: [{ key: 'review', label: '리뷰' }, { key: 'slot2', label: '현금영수증' }, { key: 'slot3', label: '추가컷' }] });
    const p = await submitted(C);
    const add = (id, slot) => q(`INSERT INTO review_submissions (sheet_id, tab_name, row_index, reviewer_name, file_id, source, slot_key, uploaded_at) VALUES ($1,$2,$3,$4,$5,'upload',$6,NOW())`,
      [p.sheetId, p.tabName, p.seq, p.name, id, slot]);
    await add('drv_receipt_slot2_00', 'slot2');
    await add('drv_receipt_legacy_0', 'receipt');
    await add('drv_cash_receipt_000', 'cash_receipt');
    await add('drv_order_capture_00', 'order_capture');
    await add('drv_extra_slot3_0000', 'slot3');
    const pre = await look(p);
    t('GET 목록 = 리뷰 칸 사진만(리뷰·추가컷)', JSON.stringify(pre.files.map(f => f.fileId).sort()) === JSON.stringify([p.fileId, 'drv_extra_slot3_0000'].sort()), pre.files);
    const out = await del(p);
    const s = await state(p);
    const slotOf = id => (s.subs.find(r => r.file_id === id) || {}).slot_key;
    t('★ 영수증·구매캡처는 그대로, 리뷰 사진만 trashed', out.ok === true && out.trashed === 2 && slotOf('drv_receipt_slot2_00') === 'slot2' && slotOf('drv_receipt_legacy_0') === 'receipt'
      && slotOf('drv_cash_receipt_000') === 'cash_receipt' && slotOf('drv_order_capture_00') === 'order_capture' && slotOf(p.fileId) === 'trashed' && slotOf('drv_extra_slot3_0000') === 'trashed'
      && !trashed.includes('drv_receipt_slot2_00'), { out, subs: s.subs });
  }
  {
    const p = await submitted(A);
    await q('DELETE FROM review_submissions WHERE file_id=$1', [p.fileId]);
    t('원장에 없는 대표 사진도 목록에 든다', (await look(p)).files.map(f => f.fileId).join() === p.fileId);
    const out = await del(p);
    t('대표 사진만 있는 줄도 삭제', out.ok === true && out.trashed === 1 && (await state(p)).ri.review_file_id === null, out);
  }
  {
    const p = await submitted(A);
    await q('DELETE FROM review_submissions WHERE file_id=$1', [p.fileId]);
    await q('UPDATE review_index SET review_file_id=NULL WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3', [p.sheetId, p.tabName, p.seq]);
    const out = await del(p);
    t('사진 없이 제출 표시만 있어도 삭제', out.ok === true && out.trashed === 0 && out.kept === 0 && (await state(p)).rp.status === 'pending', out);
  }

  /* ── 8·9) 다시 제출 · 같은 캡처를 다른 작업에 ──────────────── */
  console.log('\n8·9) 다시 제출 · 같은 캡처');
  {
    const data = image('same-capture');
    const W = await makeTab('wrong'), R = await makeTab('right');
    const p = await submitted(W, { data });
    // 영수증 줄·사진 묶음의 「리뷰 냄」 표시는 삭제가 남겨 둔다 — 남아 있어도 다시 낼 수 있어야 한다.
    await q(`INSERT INTO receipt_pool (sheet_id, tab_name, seq, pool_seq, work_order_id, file_id, status, reviewed_at)
             VALUES ($1,$2,$3,1,'wo_x','drv_pool_receipt_000','open',NOW())`, [p.sheetId, p.tabName, p.seq]);
    await q(`INSERT INTO photo_assignments (bundle_id, sheet_id, tab_name, row_index, reviewed_at) VALUES (1,$1,$2,$3,NOW())`, [p.sheetId, p.tabName, p.seq]);
    const out = await del(p);
    assert(out.ok === true, JSON.stringify(out));
    const marks = await one(`SELECT (SELECT COUNT(*)::int FROM receipt_pool WHERE sheet_id=$1 AND reviewed_at IS NOT NULL) AS receipt,
      (SELECT COUNT(*)::int FROM photo_assignments WHERE sheet_id=$1 AND reviewed_at IS NOT NULL) AS photo`, [p.sheetId]);
    t('영수증 줄·사진 배정의 「리뷰 냄」 표시는 그대로', marks.receipt === 1 && marks.photo === 1, marks);
    const again = await upload(p, data);
    const res = await submit(p, again.uploadBatchId);
    t('★ 8: 실제 제출 길로 다시 제출(영수증 「리뷰 냄」 표시가 있어도)', again.uploaded === 1 && res.statusCode === 200 && !res.body.error && (await state(p)).rp.status === 'fulfilled', { again, body: res.body });
    await del(p);
    const other = await addSeat(R);
    await q('UPDATE campaign_participants SET reviewer_name=$2, recipient_name=$2, phone8=$3, owner_reviewer_id=$4 WHERE id=$1', [other.rowId, p.name, p.phone8, p.reviewerId]);
    await rebuild(R);
    other.name = p.name; other.token = p.token; other.phone8 = p.phone8;
    const up = await upload(other, data);
    const dup = await inspect.findDuplicate({ fileHash: inspect.hashBase64(data), fileId: up.files[0].fileId, sheetId: other.sheetId, tabName: other.tabName, rowIndex: other.seq, reviewerName: other.name });
    t('★ 9: 같은 캡처를 맞는 작업에 올려도 중복이 아니다', up.uploaded === 1 && dup.verdict === 'pass', { up, dup });
  }

  /* ── 10) 회차 담기 직전에 지워짐(A) ─────────────────────────── */
  console.log('\n10) 회차 담기');
  {
    const p = await submitted(A);
    const it = await target(p);
    assert(it && it.payable === true, '담을 수 있는 대상이어야 한다 ' + JSON.stringify(it));
    let done = false;
    intercept = async sql => {
      if (!done && sql.includes('submit_col2 AS "paidCol"')) {
        done = true;
        await db.query('UPDATE review_index SET is_submitted=FALSE WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3', [p.sheetId, p.tabName, p.seq]);
      }
    };
    let made;
    try { made = await pay.createBatch({ bank: 'kbank', rows: [{ sheetId: p.sheetId, tabName: p.tabName, rowIndex: p.seq, payoutFp: it.payoutFp, payoutMode: it.payoutMode }], by: 'test' }); }
    finally { intercept = null; }
    const n = (await one(`SELECT COUNT(*)::int AS n FROM payment_batch_items WHERE sheet_id=$1 AND row_index=$2`, [p.sheetId, p.seq])).n;
    t('★ A: 잠근 뒤 미제출이면 review_removed 로 건너뛴다', done && n === 0 && (made.skipped || []).some(s => s.reason === 'review_removed'), { made, n });
  }

  /* ── 11) 지운 사진은 화면에 없다(B) ─────────────────────────── */
  console.log('\n11) 작업보드 · 리뷰어 내 파일');
  {
    const W = await makeTab('view');
    const p = await submitted(W);
    await del(p);
    // 옛 대표 이미지가 남아 있어도 되살리지 않는다
    await q('UPDATE review_index SET review_file_id=$4 WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3', [p.sheetId, p.tabName, p.seq, p.fileId]);
    for (const includeReceipt of [true, false]) {
      const imgs = await trackB.reviewImagesForTab({ sheetId: W.sheetId, tabName: W.tabName, includeReceipt });
      t(`★ B: 작업보드 사진(includeReceipt=${includeReceipt})에 지운 사진 없음`, !(imgs[String(p.seq)] || []).some(f => f.fileId === p.fileId), imgs);
    }
    const res = await call(Object.assign((req, r, next) => { req.reviewer = sessions.verifyReviewerSession(p.token); return myFiles(req, r, next); }),
      { query: { phone8: p.phone8, sheetId: p.sheetId, tabName: p.tabName, rowIndex: p.seq } });
    t('★ B: 리뷰어 「내 파일」에 지운 사진 없음', res.body.ok === true && res.body.files.length === 0, res.body);
    // 삭제 전에 열어 둔 화면에서 옛 사진으로 교체를 요청 — 받아 주면 승인 때 새 사진이 휴지통 자리에 들어가 사라진다.
    const asked = await call(editRequest, { body: { phone8: p.phone8, sheetId: p.sheetId, tabName: p.tabName, gid: p.gid, rowIndex: p.seq, oldFileId: p.fileId, file: { data: image('late'), mimeType: 'image/jpeg' } } });
    const n = (await one('SELECT COUNT(*)::int AS n FROM review_edit_requests WHERE sheet_id=$1', [p.sheetId])).n;
    t('★ B: 지운 사진은 교체 요청 대상이 아니다(요청 0)', asked.body.ok === false && n === 0, { body: asked.body, n });
  }
  {
    // 여러 칸을 받는 작업: 리뷰어 홈은 낸 칸 **개수**를 세므로 지운 사진(trashed)이 한 칸으로 남으면 안 된다.
    const W = await makeTab('slots', { captureSlots: [{ key: 'review', label: '리뷰' }, { key: 'slot2', label: '추가 화면' }] });
    const p = await addSeat(W);
    for (const slot of ['review', 'slot2']) {
      await q(`INSERT INTO review_submissions (sheet_id, tab_name, row_index, reviewer_name, file_id, source, slot_key, uploaded_at) VALUES ($1,$2,$3,$4,$5,'upload',$6,NOW())`,
        [p.sheetId, p.tabName, p.seq, p.name, 'drv_multi_' + slot + '_0000', slot]);
    }
    const mine = async () => (await search.searchByName(p.name, p.phone8)).results.find(r => r.sheetId === p.sheetId && Number(r.rowIndex) === p.seq);
    t('삭제 전: 두 칸을 낸 것으로 센다', JSON.stringify(((await mine()) || {}).submittedSlots.slice().sort()) === JSON.stringify(['review', 'slot2']), await mine());
    const out = await del(p);
    assert(out.ok === true, JSON.stringify(out));
    const after = await mine();
    t('★ B: 리뷰어 홈의 낸 칸 목록에 지운 사진이 없다', !!after && after.submittedSlots.length === 0, after);
  }

  /* ── 12) 커밋 뒤 단계가 실패해도 삭제는 성공 ─────────────────── */
  console.log('\n12) 뒤처리 실패');
  {
    const p = await submitted(A);
    drive.trashFiles = async () => { throw new Error('drive down'); };
    const realSend = csBridge.postInspectionReject, realRebuild = ledger.rebuildLedgers;
    csBridge.postInspectionReject = async () => { throw new Error('cs down'); };
    ledger.rebuildLedgers = async () => { throw new Error('rebuild down'); };
    let out;
    try { out = await del(p); } finally { drive.trashFiles = okTrash; csBridge.postInspectionReject = realSend; ledger.rebuildLedgers = realRebuild; }
    t('드라이브·알림·재생성 실패 → ok · trashed 0 · kept 1 · notified false', out.ok === true && out.trashed === 0 && out.kept === 1 && out.notified === false, out);
    t('그래도 미제출', (await state(p)).ri.is_submitted === false);
  }
  {
    const p = await submitted(A);
    const o = (await one(`INSERT INTO order_submissions (sheet_id, tab_name, recipient, capture_file_id) VALUES ($1,$2,'x',$3) RETURNING id`, [p.sheetId, p.tabName, p.fileId])).id;
    const out = await del(p);
    t('다른 곳이 가리키는 사진은 휴지통에 안 보낸다', !!o && out.ok === true && out.trashed === 0 && out.kept === 1 && !trashed.includes(p.fileId), out);
  }

  /* ── 13) 라우트 권한 ───────────────────────────────────────── */
  console.log('\n13) 권한');
  {
    const jwt = require('jsonwebtoken');
    const router = require('../src/routes/trackB.routes');
    const p = await submitted(A);
    const run = async (method, token, extra) => {
      const chain = chainOf(router, method, '/workdesk/review-delete');
      assert(chain, '라우트가 없다: ' + method);
      const req = { method: method.toUpperCase(), baseUrl: '/api/trackb', path: '/workdesk/review-delete', headers: { authorization: 'Bearer ' + token }, query: {}, body: {}, ip: '127.0.0.1', get: () => '', ...extra };
      const res = fakeRes();
      for (const h of chain) {
        let nexted = false, err = null;
        await new Promise((resolve, reject) => {
          const r = res.json; res.json = b => { r(b); resolve(); return res; };
          Promise.resolve(h(req, res, e => { nexted = true; err = e || null; resolve(); })).then(() => { if (res.done) resolve(); }, reject);
        });
        if (err) throw err;
        if (!nexted) break;
      }
      return res;
    };
    const sign = o => jwt.sign(o, process.env.JWT_SECRET);
    const qs = { sheetId: p.sheetId, tabName: p.tabName, rowId: p.rowId };
    const adv = sign({ role: 'advertiser', name: '업체' });
    const before = await snapshot(p);
    for (const method of ['get', 'post']) {
      const res = await run(method, adv, method === 'get' ? { query: qs } : { body: { ...qs, expectFileIds: [p.fileId] } });
      t(`광고주 ${method.toUpperCase()} = 403`, res.statusCode === 403, res.body);
    }
    t('광고주 요청은 아무것도 안 바꾼다', before === await snapshot(p));
    const sso = await run('get', sign({ role: 'staff', name: '연동직원', via: 'intranet' }), { query: qs });
    t('인트라넷 연동 직원 GET 통과', sso.statusCode === 200 && sso.body.ok === true, sso.body);
    const bad = await run('post', sign({ role: 'staff', name: '직원' }), { body: { ...qs, expectFileIds: ['drvfile_other_000000'] } });
    t('거절은 4xx + 코드(409 capture_changed)', bad.statusCode === 409 && bad.body.error === 'capture_changed', bad.body);
    const none = await run('get', sign({ role: 'staff', name: '직원' }), { query: { ...qs, rowId: '00000000-0000-0000-0000-000000000000' } });
    t('없는 줄 GET = 404', none.statusCode === 404 && none.body.error === 'row_not_found', none.body);
    const done = await run('post', sign({ role: 'staff', name: '직원' }), { body: { ...qs, expectFileIds: [p.fileId] } });
    t('직원 POST 성공', done.statusCode === 200 && done.body.ok === true, done.body);
  }

  console.log(`\n✅ reviewCaptureDelete: ${pass} checks passed`);
  process.exit(0);
})().catch(e => { console.error('\n❌ FAILED:', e && e.stack ? e.stack : e); process.exit(1); });
