/**
 * receiptSwap.test.js — 영수증리뷰 [다른 영수증으로 바꾸기](리뷰어 + 직원) — 결정 531 (사용자 확정 2026-12-25)
 * 실행: node tests/receiptSwap.test.js   (서버 폴더에서 · PGLITE_MODULE 로 PGlite 위치를 줄 수 있다)
 *
 * 위험:
 *  ① 문제 영수증이 취소 후 재참여처럼 다음 사람에게 다시 나간다(운영: 순천 25번 영수증이 4명에게 5번).
 *  ② 바꾸다가 참여·작업표 줄·주문·참여일·리뷰 마감일이 흩어진다 / 반만 바뀐다.
 *  ③ 남의 참여를 바꾼다 · 리뷰를 낸 참여를 바꾼다 · 한 참여를 여러 번 바꿔 영수증을 갉아먹는다.
 *  ④ 하루 참여 한도(485)를 더 쓰거나, 문제 영수증의 옛 참여일이 그날 수에 남는다 · 참여자를 두 번 센다.
 *  ⑤ 새 영수증이 없는데 아무것도 안 바뀌어야 하는 자리에서 일부가 바뀐다.
 *  ⑥ 응답·주소에 영수증 파일 번호가 샌다 · 바꾼 뒤에도 옛 영수증이 보인다.
 * ★ 실제 처리기(POST /api/submit/receipt/swap · POST /api/trackb/workdesk/receipt-swap · apply · work-detail · 내 영수증 보기)와
 *   실제 실행부를 PGlite(저장소 migrations 그대로)에서 돌린다. 운영 DB·드라이브에 닿지 않는다(가짜 이름·가짜 파일 번호).
 *   진짜 PostgreSQL 동시 경합은 receiptSwapNativePg.test.js(RECEIPT_SWAP_NATIVE_PG_TEST=1).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let pass = 0;
const t = (name, cond, extra) => {
  assert(cond, name + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 900) : ''));
  pass++; console.log('  ✓ ' + name);
};
const SERVER = path.join(__dirname, '..');
const FRONT = p => fs.readFileSync(path.join(SERVER, '..', 'frontend', p), 'utf8');
const SRC = p => fs.readFileSync(path.join(SERVER, p), 'utf8');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-receipt-swap-secret';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';
const FX = require('./helpers/receiptSwapFixture');

async function openDb() {
  const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
  const db = new PGlite();
  const dir = path.join(SERVER, 'migrations');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    try { await db.exec(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { /* PGlite 에 없는 확장을 쓰는 몇 파일 — 이 시험의 표와 무관 */ }
  }
  return db;
}
function poolOf(db) {
  const query = async (sql, params) => {
    const r = await db.query(sql, params || []);
    return { rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length };
  };
  return { query, connect: async () => ({ query, release() {} }), on() {}, end: async () => {} };
}
function fakeRes() {
  const res = { statusCode: 200, body: null, headers: {}, sent: null };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.send = b => { res.sent = b; return res; };
  res.set = (k, v) => { res.headers[k] = v; return res; };
  res.setHeader = res.set;
  return res;
}
function handlerOf(router, method, p) {
  const layer = router.stack.find(l => l.route && l.route.path === p && l.route.methods[method]);
  return layer && layer.route.stack[layer.route.stack.length - 1].handle;
}

(async () => {
  console.log('\n▶ 영수증리뷰 — [다른 영수증으로 바꾸기] (결정 531)\n');
  const db = await openDb();
  const pool = poolOf(db);
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  const q = (s, p) => pool.query(s, p);
  const rp = require('../src/services/receiptPool.service');
  const SW = require('../src/services/receiptSwap.service');
  const drive = require('../src/services/drive.service');
  const reads = [];
  drive.downloadFile = async (id) => { reads.push(id); return { buffer: Buffer.from('IMG:' + id), mimeType: 'image/jpeg', name: id }; };
  const cs = require('../src/services/csBridge.service');
  cs.postAdminNotice = async () => ({ ok: true });
  const acc = require('../src/services/sheetlessAccept.service');
  const rs = require('../src/services/reviewerSession.service');
  const wk = require('../src/utils/workKind');
  const campaignRoutes = require('../src/routes/campaign.routes');
  const submitRoutes = require('../src/routes/submit.routes');
  const trackBRoutes = require('../src/routes/trackB.routes');
  const apply = handlerOf(campaignRoutes, 'post', '/:id/apply');
  const cancelH = handlerOf(campaignRoutes, 'post', '/:id/cancel');
  const detailH = handlerOf(campaignRoutes, 'get', '/:id/work-detail');
  const joinH = handlerOf(submitRoutes, 'post', '/receipt');
  const imgH = handlerOf(submitRoutes, 'post', '/receipt/image');
  const swapH = handlerOf(submitRoutes, 'post', '/receipt/swap');
  const staffH = handlerOf(trackBRoutes, 'post', '/workdesk/receipt-swap');
  t('처리기 6개를 찾았다(내 영수증 바꾸기 · 직원 바꾸기 포함)', [apply, cancelH, detailH, joinH, imgH, swapH, staffH].every(h => typeof h === 'function'), { swap: typeof swapH, staff: typeof staffH });

  const call = async (h, { body = {}, params = {}, query = {}, headers = {}, admin } = {}) => {
    const res = fakeRes(); let err = null;
    await h({ body, params, query, headers, admin, ip: '127.0.0.1', get: () => '' }, res, e => { err = e; });
    if (err) throw err;
    return res;
  };
  const env = { q, rp, acc, rs };
  const person = () => FX.makePerson(env);
  const joinBody = (a, p) => ({ campaignId: a.campaignId, campaignApplicationId: a.applicationId, holdToken: a.holdToken, holdPhone8: p.p8, loginPhone8: p.p8 });
  const doApply = (S, p) => call(apply, { params: { id: S.camp }, body: { name: p.name, phone: p.phone, optionKey: S.opt }, headers: p.H });
  const joinAs = async (S, p) => {   // 참여 → 영수증 배정 → 참여 확정(submitted · 그 줄 기록)
    const a = await doApply(S, p);
    assert(a.statusCode === 200 && a.body.ok, 'apply ' + JSON.stringify(a.body));
    await q('UPDATE campaign_applications SET owner_reviewer_id = $2 WHERE id = $1', [a.body.applicationId, p.id]);
    const app = { ...a.body, campaignId: S.camp };
    const j = await call(joinH, { body: joinBody(app, p), headers: p.H });
    assert(j.statusCode === 200 && j.body.ok, 'join ' + JSON.stringify(j.body));
    return { app, target: j.body.target, orderId: j.body.orderSubmissionId, p };
  };
  const swapAs = (J, reason, headers) => call(swapH, { body: { ...joinBody(J.app, J.p), reason }, headers: headers === undefined ? J.p.H : headers });
  const staffSwap = (S, rowId, action, reason, role = 'master') => call(staffH, { body: { sheetId: S.sheetId, tabName: S.tab, rowId, action, ...(reason ? { reason } : {}) }, admin: { role, name: '가짜직원' } });
  const poolsOf = async (S) => (await q(`SELECT id, pool_seq, seq, status, problem_at, problem_reason, problem_by, to_char(joined_date,'YYYY-MM-DD') AS joined, to_char(review_deadline,'YYYY-MM-DD') AS dl, reviewed_at FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2 ORDER BY pool_seq`, [S.sheetId, S.tab])).rows;
  const poolNo = async (S, no) => (await poolsOf(S)).find(r => Number(r.pool_seq) === no);
  const rowAt = async (S, seq) => (await q(`SELECT id, order_submission_id, reviewer_name, row_json FROM campaign_participants WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3 AND deleted_at IS NULL`, [S.sheetId, S.tab, seq])).rows[0];
  const appRow = async (id) => (await q('SELECT status, receipt_pool_id, order_submission_id FROM campaign_applications WHERE id = $1', [id])).rows[0];
  const logCount = async (S) => (await q(`SELECT COUNT(*)::int n FROM receipt_swap_log WHERE sheet_id = $1 AND tab_name = $2`, [S.sheetId, S.tab])).rows[0].n;
  const snap = async (S) => JSON.stringify({
    pool: (await poolsOf(S)).map(r => ({ ...r, reviewed_at: r.reviewed_at ? 1 : 0, problem_at: r.problem_at ? 1 : 0 })),
    apps: (await q(`SELECT id, status, receipt_pool_id FROM campaign_applications WHERE campaign_id = $1 ORDER BY id`, [S.camp])).rows,
    rows: (await q(`SELECT seq, order_submission_id, reviewer_name, row_json FROM campaign_participants WHERE sheet_id = $1 AND tab_name = $2 AND deleted_at IS NULL ORDER BY seq`, [S.sheetId, S.tab])).rows,
    log: await logCount(S),
  });
  const free = async (S) => (await rp.freeCountsForTab(pool, S.sheetId, S.tab));
  const detail = (S, J) => call(detailH, { params: { id: S.camp }, query: { phone8: J.p.p8, holdToken: J.app.holdToken } });

  const saved = wk.NOT_READY_WORK_KINDS.slice();
  wk.NOT_READY_WORK_KINDS.length = 0;   // ★ 시험 안에서만 — 흐름을 돌리려고 비운다(끝에 saved 로 되돌림)
  try {
    /* ── 1) 바꾸기 성공 ─────────────────────────────────────────── */
    console.log('1) 성공 — 영수증만 바뀌고 참여·줄·주문·참여일·마감일은 그대로');
    const S = await FX.makeSet(env, { n: 6 });
    const A = await person(), B = await person(), C = await person(), D = await person(), E = await person(), F = await person();
    const jA = await joinAs(S, A);
    const jB = await joinAs(S, B);
    const a0 = await appRow(jA.app.applicationId);
    const p1 = await poolNo(S, 1), p2 = await poolNo(S, 2);
    t('준비: A = 1번 · B = 2번 영수증 · 참여 확정(submitted)', Number(a0.receipt_pool_id) === Number(p1.id) && a0.status === 'submitted' && Number(jA.target.rowIndex) === Number(p1.seq));
    const rowA0 = await rowAt(S, p1.seq);
    const free0 = await free(S);
    const p3before = await poolNo(S, 3);
    reads.length = 0;
    const swOk = await swapAs(jA, 'unreadable');
    t('★★★ 이유를 고르고 바꾸면 200 · ok · 새 영수증 번호(3번)만 알려 준다', swOk.statusCode === 200 && swOk.body.ok === true && Number(swOk.body.receiptNo) === 3, swOk.body);
    t('★★ 응답 어디에도 영수증 파일 번호가 없다', !FX.FILE_RE.test(JSON.stringify(swOk.body)));
    t('★ 안내 문구는 쉬운 ~요 체 · 이전 영수증을 쓰지 말라는 말이 있다', /요\.?$/.test(String(swOk.body.message || '').trim()) && /이전 영수증/.test(swOk.body.message || ''), swOk.body.message);
    const a1 = await appRow(jA.app.applicationId);
    const p1a = await poolNo(S, 1), p3a = await poolNo(S, 3);
    t('★★★ A 의 참여는 그대로(submitted) · 같은 주문 · 영수증만 3번으로', a1.status === 'submitted' && String(a1.order_submission_id) === String(jA.orderId) && Number(a1.receipt_pool_id) === Number(p3a.id), a1);
    t('★★★ 두 영수증의 줄 번호가 맞바뀌었다(3번 = A 의 줄 · 1번 = 3번이 있던 줄) — 유일 색인 안 깨짐', Number(p3a.seq) === Number(p1.seq) && Number(p1a.seq) === Number(p3before.seq), { p1a, p3a });
    t('★★★ 문제 영수증 표시(이유·누가·언제) — 1번만 · 상태(status)는 open 그대로(취소로 만들지 않음)', !!p1a.problem_at && p1a.problem_reason === 'unreadable' && /리뷰어/.test(p1a.problem_by || '') && p1a.status === 'open' && !p3a.problem_at, p1a);
    t('★★ 참여일 · 리뷰 마감일은 새 영수증이 이어받고 문제 영수증은 비운다(그날 수에 안 남음)', p3a.joined === p1.joined && p3a.dl === p1.dl && p3a.joined && p1a.joined == null && p1a.dl == null, { p1, p3a, p1a });
    const rowA1 = await rowAt(S, p3a.seq), rowOld = await rowAt(S, p1a.seq);
    t('★★★ A 의 작업표 줄은 그 자리 그대로(같은 줄 번호 · 같은 주문 · 같은 이름) · 「영수증」 칸 3번', rowA1 && rowA1.id === rowA0.id && String(rowA1.order_submission_id) === String(jA.orderId) && rowA1.reviewer_name === rowA0.reviewer_name && rowA1.row_json['영수증'] === '3번', rowA1);
    t('★★ 줄에 적힌 참여일자·리뷰마감일 칸도 그대로', rowA1.row_json['참여일자'] === rowA0.row_json['참여일자'] && rowA1.row_json['리뷰마감일'] === rowA0.row_json['리뷰마감일'] && !!rowA1.row_json['리뷰마감일'], { a: rowA0.row_json, b: rowA1.row_json });
    t('★★★ 옛 줄(비어 있던 3번 자리)의 「영수증」 칸은 1번(맞교환) · 주문 없음 · 빈 줄 그대로', rowOld && rowOld.row_json['영수증'] === '1번' && !rowOld.order_submission_id && !rowOld.reviewer_name, rowOld);
    t('★★ 작업표의 영수증 줄 수 = 영수증 수(6) — 줄이 늘거나 줄지 않았다', (await q(`SELECT COUNT(*)::int n FROM campaign_participants WHERE sheet_id = $1 AND tab_name = $2 AND deleted_at IS NULL`, [S.sheetId, S.tab])).rows[0].n === 6);
    const fr1 = await free(S);
    t('★★★ 모집 수(취소 아닌 영수증) 6 그대로 · 남은 영수증 4 → 3(새로 쓴 1장만 줄고 문제 영수증은 원래 쓰던 것이라 더 안 줄어듦)', fr1.total === 6 && free0.free === 4 && fr1.free === 3, { free0, fr1 });
    t('★ 바꾸기 기록 1줄(리뷰어 · 이유 · 어느 영수증에서 어느 영수증으로)', await logCount(S) === 1 && (await q(`SELECT action, actor_kind, reason, from_pool_id, to_pool_id FROM receipt_swap_log WHERE application_id = $1`, [jA.app.applicationId])).rows.every(r => r.action === 'swap' && r.actor_kind === 'reviewer' && r.reason === 'unreadable' && Number(r.from_pool_id) === Number(p1.id) && Number(r.to_pool_id) === Number(p3a.id)));
    const imgNew = await call(imgH, { body: joinBody(jA.app, A), headers: A.H });
    t('★★★ 내 영수증 보기 = 새 영수증(3번)의 사진 · 옛 영수증 파일은 한 번도 읽지 않았다', imgNew.statusCode === 200 && String(imgNew.sent) === 'IMG:' + S.fileIds[2] && reads.join() === S.fileIds[2], { reads });
    const det = await detail(S, jA);
    t('★ 참여 상세: 영수증 3번 · 바꾸기 1번 썼음(used) · 더는 못 바꿈(canSwap false) · 파일 번호 없음', det.body.receiptSeat && det.body.receiptSeat.receiptNo === 3 && det.body.receiptSeat.swap && det.body.receiptSeat.swap.used === true && det.body.receiptSeat.swap.canSwap === false && !FX.FILE_RE.test(JSON.stringify(det.body)), det.body.receiptSeat);
    const detB = await detail(S, jB);
    t('★ B(안 바꿈) 참여 상세: 바꿀 수 있음(canSwap true)', detB.body.receiptSeat.swap && detB.body.receiptSeat.swap.canSwap === true && detB.body.receiptSeat.swap.used === false, detB.body.receiptSeat);

    /* ── 2) 두 번째 시도 · 남의 참여 · 이유 ────────────────────── */
    console.log('\n2) 거절 — 두 번째 · 남의 참여 · 이유 없음 · 로그인 없음');
    const snapBefore = await snap(S);
    const again = await swapAs(jA, 'used');
    t('★★★ 같은 참여 두 번째 = 409 RECEIPT_SWAP_LIMIT · 1:1문의 안내 · 아무것도 안 바뀜', again.statusCode === 409 && again.body.code === 'RECEIPT_SWAP_LIMIT' && /1:1문의/.test(again.body.error) && await snap(S) === snapBefore, again.body);
    const other = await call(swapH, { body: { ...joinBody(jB.app, B), reason: 'used' }, headers: A.H });
    t('★★★ 남의 참여(다른 리뷰어 세션) = 403 · 아무것도 안 바뀜', other.statusCode === 403 && await snap(S) === snapBefore, other.body);
    const noSess = await swapAs(jB, 'used', {});
    t('★★ 로그인(세션) 없음 = 401 · 아무것도 안 바뀜', noSess.statusCode === 401 && await snap(S) === snapBefore, noSess.body);
    const badTok = await call(swapH, { body: { ...joinBody(jB.app, B), holdToken: 'wrong', reason: 'used' }, headers: B.H });
    t('★★ 홀드 토큰이 틀림 = 403 · 아무것도 안 바뀜', badTok.statusCode === 403 && await snap(S) === snapBefore, badTok.body);
    const noReason = await swapAs(jB, '');
    t('★★ 이유를 안 고르면 400 RECEIPT_SWAP_REASON · 아무것도 안 바뀜', noReason.statusCode === 400 && noReason.body.code === 'RECEIPT_SWAP_REASON' && await snap(S) === snapBefore, noReason.body);
    const freeText = await swapAs(jB, '그냥 마음에 안 들어요');
    t('★★ 자유 입력(목록 밖 이유)도 400 — 이유는 세 가지뿐', freeText.statusCode === 400 && await snap(S) === snapBefore, freeText.body);
    const staffOnly = await swapAs(jB, 'staff_other');
    t('★ 직원 전용 이유(staff_other)를 리뷰어가 보내면 400', staffOnly.statusCode === 400 && await snap(S) === snapBefore, staffOnly.body);
    wk.NOT_READY_WORK_KINDS.push('receipt');
    const pinned = await swapAs(jB, 'used');
    wk.NOT_READY_WORK_KINDS.length = 0;
    t('★ 준비 중 안전핀(배포 그대로)이면 409 work_kind_not_ready · 아무것도 안 바뀜', pinned.statusCode === 409 && pinned.body.code === 'work_kind_not_ready' && await snap(S) === snapBefore, pinned.body);

    /* ── 3) 리뷰를 낸 뒤 ─────────────────────────────────────── */
    console.log('\n3) 리뷰를 낸 뒤 · 참여 전(받는 중) · 취소된 참여');
    const jC = await joinAs(S, C);
    const pC = await q('SELECT p.* FROM campaign_applications ca JOIN receipt_pool p ON p.id = ca.receipt_pool_id WHERE ca.id = $1', [jC.app.applicationId]);
    await q(`UPDATE campaign_participants SET is_submitted = TRUE WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3`, [S.sheetId, S.tab, pC.rows[0].seq]);
    const s0 = await snap(S);
    const rev1 = await swapAs(jC, 'used');
    t('★★★ 작업표에 리뷰 제출 표시가 있으면 409 RECEIPT_SWAP_REVIEWED · 아무것도 안 바뀜', rev1.statusCode === 409 && rev1.body.code === 'RECEIPT_SWAP_REVIEWED' && await snap(S) === s0, rev1.body);
    await q(`UPDATE campaign_participants SET is_submitted = FALSE WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3`, [S.sheetId, S.tab, pC.rows[0].seq]);
    await rp.markReviewedRow(pool, S.sheetId, S.tab, pC.rows[0].seq);
    const s1 = await snap(S);
    const rev2 = await swapAs(jC, 'used');
    t('★★★ 영수증에 「리뷰 냄」(reviewed_at)만 있어도 409 · 아무것도 안 바뀜', rev2.statusCode === 409 && rev2.body.code === 'RECEIPT_SWAP_REVIEWED' && await snap(S) === s1, rev2.body);
    const aD = await doApply(S, D);
    await q('UPDATE campaign_applications SET owner_reviewer_id = $2 WHERE id = $1', [aD.body.applicationId, D.id]);
    const jDapp = { ...aD.body, campaignId: S.camp };
    const notJoined = await call(swapH, { body: { ...joinBody(jDapp, D), reason: 'used' }, headers: D.H });
    t('★★ 참여 확정 전(영수증 받는 중 · applied)은 409 RECEIPT_SWAP_NOT_JOINED · 바꾸지 않음', notJoined.statusCode === 409 && notJoined.body.code === 'RECEIPT_SWAP_NOT_JOINED', notJoined.body);
    const dPool = (await q('SELECT receipt_pool_id FROM campaign_applications WHERE id = $1', [jDapp.applicationId])).rows[0].receipt_pool_id;
    await call(cancelH, { params: { id: S.camp }, body: { phone8: D.p8, holdToken: jDapp.holdToken }, headers: D.H });
    const cancelledSwap = await call(swapH, { body: { ...joinBody(jDapp, D), reason: 'used' }, headers: D.H });
    t('★★ 취소된 참여는 거절(403/409) · 영수증 줄 안 바뀜', (cancelledSwap.statusCode === 403 || cancelledSwap.statusCode === 409) && !(await q('SELECT 1 FROM receipt_pool WHERE id = $1 AND problem_at IS NOT NULL', [dPool])).rows.length);

    /* ── 4) 문제 영수증 재배정 0 · 영수증 없음 ───────────────── */
    console.log('\n4) 문제 영수증은 다시 나가지 않는다 · 새 영수증이 없으면 아무것도 안 바꾼다');
    // 현재: 1번 문제 · 2번(B) · 3번(A) · 4번(C 리뷰 냄) · 5·6번 남음 → 남은 2장을 새 참여자들이 가져간다
    const jD = await joinAs(S, D);
    const jE = await joinAs(S, E);
    const dNo = (await q('SELECT p.pool_seq FROM campaign_applications ca JOIN receipt_pool p ON p.id = ca.receipt_pool_id WHERE ca.id = $1', [jD.app.applicationId])).rows[0].pool_seq;
    const eNo = (await q('SELECT p.pool_seq FROM campaign_applications ca JOIN receipt_pool p ON p.id = ca.receipt_pool_id WHERE ca.id = $1', [jE.app.applicationId])).rows[0].pool_seq;
    t('★★★ 다음 참여자 D·E 는 5번·6번을 받는다 — 문제 영수증(1번)은 건너뛴다', Number(dNo) === 5 && Number(eNo) === 6, { dNo, eNo });
    const frEmpty = await free(S);
    t('★★ 남은 영수증 0 (문제 영수증은 남은 수에 안 든다) · 모집 수 6 그대로', frEmpty.free === 0 && frEmpty.total === 6, frEmpty);
    const aF = await doApply(S, F);
    t('★★★ 새 참여자 F = 마감(receipt_sold_out) — 문제 영수증을 주지 않는다 · 신청 없음', aF.statusCode === 409 && aF.body.reason === 'receipt_sold_out' && !(await q(`SELECT 1 FROM campaign_applications WHERE campaign_id = $1 AND phone8 = $2`, [S.camp, F.p8])).rows.length, aF.body);
    const s2 = await snap(S);
    const none = await swapAs(jB, 'other_store');
    t('★★★ 새 영수증이 없으면 409 RECEIPT_SWAP_NO_RECEIPT · 안내 · 아무것도 안 바뀜(내 영수증도 그대로)', none.statusCode === 409 && none.body.code === 'RECEIPT_SWAP_NO_RECEIPT' && /영수증/.test(none.body.error) && await snap(S) === s2, none.body);
    t('★★ 바꾸기 기회는 안 쓰였다(기록 0 · 참여 상세 canSwap true)', (await q(`SELECT COUNT(*)::int n FROM receipt_swap_log WHERE application_id = $1`, [jB.app.applicationId])).rows[0].n === 0 && (await detail(S, jB)).body.receiptSeat.swap.canSwap === true);

    /* ── 5) 직원 되살리기 ───────────────────────────────────── */
    console.log('\n5) 직원 — 되살리기 · 쓰지 않기 · 바꾸기 · 권한');
    const prob = await poolNo(S, 1);
    const probRow = await rowAt(S, prob.seq);
    t('준비: 문제 영수증(1번)이 비어 있는 줄 위에 있다', !!probRow && !probRow.order_submission_id);
    const sym = await SW.problemSeatsForTab(pool, S.sheetId, S.tab);
    t('★ 작업보드용 문제 줄 목록 = 1번 줄 하나 · 이유·표시한 사람 · 파일 번호 없음', sym && sym[String(prob.seq)] && sym[String(prob.seq)].reason === 'unreadable' && Object.keys(sym).length === 1 && !FX.FILE_RE.test(JSON.stringify(sym)), sym);
    const adv = await staffSwap(S, probRow.id, 'restore', null, 'advertiser');
    t('★★★ 업체(광고주) 권한은 403 · 아무것도 안 바뀜(문제 표시 그대로)', adv.statusCode === 403 && !!(await poolNo(S, 1)).problem_at, adv.body);
    const noRole = await call(staffH, { body: { sheetId: S.sheetId, tabName: S.tab, rowId: probRow.id, action: 'restore' } });
    t('★★ 권한 정보 없음 = 403', noRole.statusCode === 403, noRole.body);
    const badAct = await staffSwap(S, probRow.id, 'explode');
    t('★ 알 수 없는 동작 = 400', badAct.statusCode === 400, badAct.body);
    const noRow = await staffSwap(S, '00000000-0000-0000-0000-000000000000', 'restore');
    t('★ 없는 줄 = 404', noRow.statusCode === 404, noRow.body);
    const rest = await staffSwap(S, probRow.id, 'restore');
    const prob2 = await poolNo(S, 1);
    t('★★★ [다시 쓰기] = 문제 표시가 풀리고 다시 안 쓴 영수증이 된다(200)', rest.statusCode === 200 && rest.body.ok === true && !prob2.problem_at && !prob2.problem_reason && (await free(S)).free === 1, { b: rest.body, prob2 });
    t('★ 되살리기 기록(직원 · restore)', (await q(`SELECT 1 FROM receipt_swap_log WHERE sheet_id = $1 AND tab_name = $2 AND action = 'restore' AND actor_kind = 'staff'`, [S.sheetId, S.tab])).rows.length === 1);
    const restAgain = await staffSwap(S, probRow.id, 'restore');
    t('★ 이미 문제가 아닌 영수증을 다시 되살리면 409(멱등 아님 · 바뀐 것 없음)', restAgain.statusCode === 409, restAgain.body);
    // 되살린 영수증은 B 가 바꾸기로 받을 수 있다
    const swB = await swapAs(jB, 'used');
    t('★★★ 되살린 1번 영수증을 B 가 바꾸기로 받는다(영수증 없음 → 생김 · 기회는 이제 1번 쓴다)', swB.statusCode === 200 && Number(swB.body.receiptNo) === 1, swB.body);
    t('★ B 의 옛 2번은 문제 영수증(이유 used)', (await poolNo(S, 2)).problem_reason === 'used' && (await free(S)).free === 0);

    // 직원 바꾸기(횟수 제한 없음) — 먼저 한 장 만들어 둔다
    const rowOfA = await rowAt(S, (await poolNo(S, 3)).seq);
    await staffSwap(S, (await rowAt(S, (await poolNo(S, 2)).seq)).id, 'restore');   // 2번을 되살려 남은 영수증 1장
    const stf1 = await staffSwap(S, rowOfA.id, 'swap', 'other_store');
    t('★★ 직원 바꾸기: 이미 리뷰어가 한 번 바꾼 A 의 참여도 바꿀 수 있다(직원은 횟수 제한 없음)', stf1.statusCode === 200 && stf1.body.ok === true && Number(stf1.body.receiptNo) === 2 && !FX.FILE_RE.test(JSON.stringify(stf1.body)), stf1.body);
    const aAfter = await appRow(jA.app.applicationId);
    t('★ A 의 신청은 2번 영수증 · 3번은 문제(직원 · other_store) · 같은 줄·주문', Number(aAfter.receipt_pool_id) === Number((await poolNo(S, 2)).id) && (await poolNo(S, 3)).problem_reason === 'other_store' && /직원/.test((await poolNo(S, 3)).problem_by) && String(aAfter.order_submission_id) === String(jA.orderId));
    const stfNo = await staffSwap(S, rowOfA.id, 'swap', 'other_store');
    t('★★ 남은 영수증이 없으면 직원 바꾸기도 409 · 아무것도 안 바뀜', stfNo.statusCode === 409 && stfNo.body.code === 'no_receipt', stfNo.body);
    const rvRow = await rowAt(S, (await poolNo(S, 4)).seq);
    const stfRev = await staffSwap(S, rvRow.id, 'swap', 'used');
    t('★★ 리뷰 낸 참여(4번 · C)는 직원도 바꿀 수 없다(409 reviewed)', stfRev.statusCode === 409 && stfRev.body.code === 'reviewed', stfRev.body);
    const stfEmpty = await staffSwap(S, probRow.id, 'swap', 'used');
    t('★ 참여자가 없는 빈 줄은 「바꾸기」 대상이 아니다(409 not_joined)', stfEmpty.statusCode === 409 && stfEmpty.body.code === 'not_joined', stfEmpty.body);

    // [이 영수증 쓰지 않기] — 안 나간 영수증
    const S2 = await FX.makeSet(env, { n: 3 });
    const G = await person(), H2 = await person();
    const jG = await joinAs(S2, G);
    const freeRow = await rowAt(S2, (await poolNo(S2, 3)).seq);
    const usedRow = await rowAt(S2, (await poolNo(S2, 1)).seq);
    const unTaken = await staffSwap(S2, usedRow.id, 'unuse', 'unreadable');
    t('★★★ 이미 리뷰어에게 간 영수증은 [쓰지 않기] 불가(409 · 바꾸기를 쓰라는 안내)', unTaken.statusCode === 409 && unTaken.body.code === 'taken', unTaken.body);
    const unNoReason = await staffSwap(S2, freeRow.id, 'unuse');
    t('★ 이유 없이는 [쓰지 않기] 불가(400)', unNoReason.statusCode === 400);
    const un = await staffSwap(S2, freeRow.id, 'unuse', 'staff_other');
    t('★★★ 안 나간 영수증 [쓰지 않기] = 문제 표시(200) · 남은 영수증에서 빠짐 · 모집 수(3) 그대로', un.statusCode === 200 && (await poolNo(S2, 3)).problem_reason === 'staff_other' && (await free(S2)).free === 1 && (await free(S2)).total === 3, un.body);
    const aH = await doApply(S2, H2);
    t('★★ 다음 참여자(H2)는 2번을 받는다(쓰지 않기 한 3번은 건너뜀)', aH.statusCode === 200 && Number((await q('SELECT p.pool_seq FROM campaign_applications ca JOIN receipt_pool p ON p.id = ca.receipt_pool_id WHERE ca.id = $1', [aH.body.applicationId])).rows[0].pool_seq) === 2);
    const unTwice = await staffSwap(S2, freeRow.id, 'unuse', 'staff_other');
    t('★ 이미 문제로 표시한 영수증을 또 [쓰지 않기] = 409', unTwice.statusCode === 409);

    /* ── 6) 이후 리뷰 제출 · 취소 · 줄 삭제 ───────────────────── */
    console.log('\n6) 바꾼 뒤 — 리뷰 제출이 새 영수증에 기록 · 참여 취소 · 하루 한도');
    const S3 = await FX.makeSet(env, { n: 4 });
    const P = await person(), Q = await person();
    const jP = await joinAs(S3, P);
    await swapAs(jP, 'unreadable');
    const pNew = await q('SELECT p.* FROM campaign_applications ca JOIN receipt_pool p ON p.id = ca.receipt_pool_id WHERE ca.id = $1', [jP.app.applicationId]);
    await rp.markReceiptReviewedInTx(pool, { sheetId: S3.sheetId, tabName: S3.tab, rowIndex: Number(jP.target.rowIndex) });
    t('★★★ 이후 리뷰 제출(줄 번호로 「리뷰 냄」)은 새 영수증(2번)에 기록되고 문제 영수증(1번)은 그대로', !!(await poolNo(S3, 2)).reviewed_at && !(await poolNo(S3, 1)).reviewed_at && Number(pNew.rows[0].pool_seq) === 2);
    const det3 = await detail(S3, jP);
    t('★ 리뷰를 낸 참여 상세: 바꾸기 불가(canSwap false · 영수증 줄의 「리뷰 냄」을 본다)', det3.body.receiptSeat.swap && det3.body.receiptSeat.swap.canSwap === false, det3.body.receiptSeat);
    const jQ = await joinAs(S3, Q);
    await swapAs(jQ, 'used');   // Q: 3번 → 4번 · 3번 문제
    const cq = await call(cancelH, { params: { id: S3.camp }, body: { phone8: Q.p8, holdToken: jQ.app.holdToken }, headers: Q.H });
    t('★★ 바꾼 뒤 [참여 취소](리뷰 전)는 종전처럼 된다 — 4번은 돌아오고 3번(문제)은 돌아오지 않는다', cq.statusCode === 200 && (await free(S3)).free === 1 && !!(await poolNo(S3, 3)).problem_at && !(await poolNo(S3, 4)).problem_at, { cq: cq.body, f: await free(S3) });
    const jQ2 = await joinAs(S3, await person());
    t('★★ 취소 뒤 새 참여자는 돌아온 4번만 받는다(문제 3번 아님)', Number((await q('SELECT p.pool_seq FROM campaign_applications ca JOIN receipt_pool p ON p.id = ca.receipt_pool_id WHERE ca.id = $1', [jQ2.app.applicationId])).rows[0].pool_seq) === 4);
    t('★★ 줄 번호 유일 색인 점검 — 같은 (탭, 줄)에 영수증 둘이 없다', (await q(`SELECT COUNT(*)::int n FROM (SELECT seq FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2 AND seq IS NOT NULL GROUP BY seq HAVING COUNT(*) > 1) x`, [S3.sheetId, S3.tab])).rows[0].n === 0);

    /* ── 6-2) 같은 공고에서 한 사람당 한 번(사용자 확정 2026-12-25 「2①」) ── */
    console.log('\n6-2) 취소하고 다시 참여해도 두 번째 바꾸기는 안 된다 — 같은 공고 · 로그인한 사람 기준(타계정 포함)');
    const S5 = await FX.makeSet(env, { n: 6 }), S6 = await FX.makeSet(env, { n: 3 });
    const V = await person(), W = await person();
    const jV = await joinAs(S5, V);
    const v1 = await swapAs(jV, 'used');
    const cv1 = await call(cancelH, { params: { id: S5.camp }, body: { phone8: V.p8, holdToken: jV.app.holdToken }, headers: V.H });
    const jV2 = await joinAs(S5, V);
    const detV2 = await detail(S5, jV2);
    const sV = await snap(S5);
    const v2 = await swapAs(jV2, 'used');
    t('전제: 첫 바꾸기 200 · 취소 200 · 다시 참여는 새 신청', v1.statusCode === 200 && cv1.statusCode === 200 && Number(jV2.app.applicationId) !== Number(jV.app.applicationId), { v1: v1.body, cv1: cv1.body });
    t('★★★ 취소 후 다시 참여한 사람의 바꾸기 = 409 RECEIPT_SWAP_LIMIT · 아무것도 안 바뀜', v2.statusCode === 409 && v2.body.code === 'RECEIPT_SWAP_LIMIT' && await snap(S5) === sV, v2.body);
    t('★★★ 다시 참여한 화면도 버튼 대신 안내(used true · canSwap false)', !!detV2.body.receiptSeat.swap && detV2.body.receiptSeat.swap.used === true && detV2.body.receiptSeat.swap.canSwap === false, detV2.body.receiptSeat);
    const jW = await joinAs(S5, W);
    const w1 = await swapAs(jW, 'used');
    t('★★ 같은 공고의 다른 사람은 그대로 한 번 바꿀 수 있다', w1.statusCode === 200, w1.body);
    const jV6 = await joinAs(S6, V);
    const v6 = await swapAs(jV6, 'used');
    t('★★ 같은 사람도 다른 공고에서는 다시 한 번 바꿀 수 있다', v6.statusCode === 200, v6.body);
    await q('UPDATE campaign_applications SET owner_reviewer_id = $2 WHERE id = $1', [jW.app.applicationId, V.id]);   // 타계정 참여 = 신청 번호·전화는 다르고 로그인한 사람이 같다
    const alt = await require('../src/services/receiptSwap.service').reviewerSwapView(pool, { applicationId: jW.app.applicationId, joined: true, reviewed: false });
    t('★★ 타계정으로 한 참여도 같은 사람으로 센다', !!alt && alt.used === true && alt.canSwap === false, alt);

    /* ── 7) 하루 참여 한도(485) ─────────────────────────────── */
    console.log('\n7) 하루 참여 한도 — 바꾸기는 한도를 더 쓰지 않는다 · 옛 참여일이 남지 않는다');
    const T0 = FX.kstYmd(Date.now());
    const S4 = await FX.makeSet(env, { n: 4, schedule: [{ date: T0, count: 2 }] });
    const [L1, L2, L3] = [await person(), await person(), await person()];
    const j1 = await joinAs(S4, L1), j2 = await joinAs(S4, L2);
    const apFull = await doApply(S4, L3);
    t('준비: 오늘 한도 2 — 두 명이 받고 세 번째는 금일 완료', apFull.statusCode === 409 && apFull.body.reason === 'daily_done', apFull.body);
    const taken0 = (await rp.scheduleTakenByDate(pool, [S4.wo], T0)).get(S4.wo);
    const swL1 = await swapAs(j1, 'used');
    const taken1 = (await rp.scheduleTakenByDate(pool, [S4.wo], T0)).get(S4.wo);
    t('★★★ 바꾼 뒤에도 오늘 참여 수는 그대로 2(한도를 더 쓰지 않는다 · 두 번 세지 않는다)', swL1.statusCode === 200 && taken0[T0] === 2 && taken1[T0] === 2, { taken0, taken1 });
    t('★★ 문제 영수증(1번)에는 참여일이 남아 있지 않다(그날 수에 안 든다)', (await poolNo(S4, 1)).joined == null && (await q(`SELECT COUNT(*)::int n FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2 AND joined_date = $3::date`, [S4.sheetId, S4.tab, T0])).rows[0].n === 2);
    const apFull2 = await doApply(S4, L3);
    t('★★ 바꾼 뒤에도 세 번째 참여자는 여전히 금일 완료 — 한도가 풀리지도 줄지도 않았다', apFull2.statusCode === 409 && apFull2.body.reason === 'daily_done', apFull2.body);
    const yday = FX.kstYmd(Date.now() - FX.DAY);
    const p2row = await poolNo(S4, 2);
    await q(`UPDATE receipt_pool SET joined_date = $2::date WHERE id = $1`, [p2row.id, yday]);   // L2 는 어제 참여했던 것으로 맞춘다
    const t0 = (await rp.scheduleTakenByDate(pool, [S4.wo], T0)).get(S4.wo);
    const swL2 = await swapAs(j2, 'other_store');
    const t1 = (await rp.scheduleTakenByDate(pool, [S4.wo], T0)).get(S4.wo);
    t('★★★ 어제 참여한 사람이 오늘 바꿔도 날짜별 참여 수가 그대로(어제 1 · 오늘 1) — 오늘 한도를 쓰지 않는다', swL2.statusCode === 200 && JSON.stringify(t0) === JSON.stringify(t1) && t1[yday] === 1 && t1[T0] === 1, { t0, t1 });
    const sm = await rp.loadScheduleByCampaign(pool, [S4.camp], new Date());
    t('★ 일정 재료(공고 카드)의 오늘 참여 수 = 1', sm.get(S4.camp) && sm.get(S4.camp).takenToday === 1, sm.get(S4.camp));
    const taken = (await q(`SELECT COUNT(*)::int n FROM receipt_pool p WHERE p.sheet_id = $1 AND p.tab_name = $2 AND ${rp.receiptTakenSql('p', '$3')}`, [S4.sheetId, S4.tab, 600])).rows[0].n;
    t('★ 「간 영수증」 수 = 참여자 수(2) — 두 번 세지 않는다', taken === 2, taken);

    /* ── 8) 정적 계약 ───────────────────────────────────────── */
    console.log('\n8) 정적 계약 — 잠금 순서 · 단일 출처 · 화면');
    const swSrc = SRC('src/services/receiptSwap.service.js');
    const iTab = swSrc.indexOf("`sheetless_worktable:${sheetId}"), iCamp = swSrc.indexOf('FROM recruit_campaigns WHERE'), iDaily = swSrc.indexOf("hashtext('camp_tab_daily:'"), iPool = swSrc.indexOf('pickReceiptInTx(client');
    t('★★ 잠금 순서: 탭 잠금 → 공고 행 → 참여 잠금(camp_tab_daily) 순서로 한 함수에 정의', iTab > 0 && iTab < iCamp && iCamp < iDaily, { iTab, iCamp, iDaily });
    const iBody = swSrc.indexOf('async function _swapInTx('), iCall = swSrc.indexOf('_lockTabInTx(client, sheetId, tabName)', iBody), iFirstFor = swSrc.indexOf('FOR UPDATE', iBody);
    t('★★ 바꾸기 본체는 그 잠금을 맨 먼저 잡고(영수증·작업표 줄 잠금보다 앞) 새 영수증을 고른다', iBody > 0 && iCall > iBody && iCall < iFirstFor && iFirstFor < iPool && iPool > 0, { iBody, iCall, iFirstFor, iPool });
    t('★★ 새 영수증 고르기는 receiptPool.pickReceiptInTx 하나(사본 판정 금지)', /pickReceiptInTx\(/.test(swSrc) && !/ORDER BY p\.pool_seq[\s\S]{0,80}LIMIT 1/.test(swSrc));
    t('★★ 영수증 줄의 status 를 바꾸는 문장이 없다(문제 칸 problem_at 만 — 취소로 만들지 않는다)', !/UPDATE receipt_pool[^`;]{0,400}\bstatus\b/.test(swSrc));
    t('★ 40P01(교착)만 처음부터 다시(최대 3번) · 업무 거절은 다시 하지 않는다', /40P01/.test(swSrc) && /ATTEMPTS\s*=\s*3/.test(swSrc));
    const rps = SRC('src/services/receiptPool.service.js');
    t('★★★ 배정(pickReceiptInTx)·남은 영수증 수(freeCountsForTab·loadFreeByCampaign)가 모두 문제 영수증을 뺀다', (rps.match(/problem_at IS NULL/g) || []).length >= 3, (rps.match(/problem_at IS NULL/g) || []).length);
    t('★★ receiptTakenSql 의미 불변(리뷰 냄 OR 살아 있는 신청) — 문제 칸을 끼우지 않았다', !/function receiptTakenSql[\s\S]{0,700}problem/.test(rps));
    const submitSrc = SRC('src/routes/submit.routes.js');
    t('★ 리뷰어 통로는 내 영수증 보기와 같은 본인 확인(_receiptCtx)을 쓴다', /router\.post\('\/receipt\/swap'[\s\S]{0,900}_receiptCtx\(req, res, 'RECEIPT_SWAP'\)/.test(submitSrc));
    t('★★ 정지된 리뷰어 확인(assertReviewerActive)도 같이 탄다(결정 450)', /router\.post\('\/receipt\/swap'[\s\S]{0,400}assertReviewerActive/.test(submitSrc));
    const tbr = SRC('src/routes/trackB.routes.js');
    t('★★ 직원 통로는 /api/trackb 아래 · 내부 직원 전용(internalMiddleware) · 쓰기 전 편집 권한(_ensureEditScope)', /router\.post\('\/workdesk\/receipt-swap', authMiddleware, internalMiddleware[\s\S]{0,700}_ensureEditScope/.test(tbr));
    const tbs = SRC('src/services/trackB.service.js');
    t('★★ 작업보드 응답: 문제 줄 표시는 내부 응답에만(업체 응답엔 없음) · 파일 번호 없음', /problemSeats/.test(tbs) && /if \(!archived\)[\s\S]{0,900}receiptPoolColumn[\s\S]{0,400}problemSeats/.test(tbs));
    const idx = SRC('index.js');
    t('★ 기동 필수 칸(REQUIRED_SCHEMA)에 문제 영수증 칸 3개 · 필수 표에 바꾸기 기록', /\['receipt_pool', 'problem_at'\]/.test(idx) && /\['receipt_pool', 'problem_reason'\]/.test(idx) && /\['receipt_pool', 'problem_by'\]/.test(idx) && /'receipt_swap_log'/.test(idx));
    t('★ 마이그레이션 257: 추가만(DROP·DELETE·UPDATE 없음)', (() => { const m = fs.readdirSync(path.join(SERVER, 'migrations')).find(f => f.startsWith('257_')); const s = m ? fs.readFileSync(path.join(SERVER, 'migrations', m), 'utf8').replace(/--[^\n]*/g, '') : 'DROP'; return !!m && !/\b(DROP|DELETE|UPDATE|TRUNCATE)\b/i.test(s); })());
    t('★ 작업 삭제·탭 이름 바꾸기가 바꾸기 기록 표를 같이 다룬다', /'receipt_swap_log'/.test(SRC('src/services/workTabDelete.service.js')) && /receipt_swap_log/.test(SRC('src/services/tabRename.service.js')));

    const cv = FRONT('campaign.html');
    t('★ 리뷰어 화면: 영수증 카드에 [다른 영수증으로 바꾸기] 버튼 · 서버가 canSwap 일 때만', /다른 영수증으로 바꾸기/.test(cv) && /swap\.canSwap/.test(cv));
    t('★ 이유 3가지 문구(쉬운 ~요 체)', ['영수증이 인식되지 않아요', '이미 쓴 영수증이라고 나와요', '다른 매장으로 나와요'].every(s => cv.includes(s)));
    t('★ 요청은 리뷰어 세션 헤더 + 홀드 열쇠(내 영수증 보기와 같은 통로) · 성공하면 사진을 지우고 다시 받는다', /\/api\/submit\/receipt\/swap'[\s\S]{0,700}_getAuthHeaders\(\)/.test(cv) && /async function onReceiptSwap[\s\S]{0,2500}_rcDropImage\(\)/.test(cv));
    t('★ 영수증이 없을 때·두 번째일 때 안내는 서버 문장을 그대로 보인다(화면이 덮어쓰지 않음)', /RECEIPT_SWAP_NO_RECEIPT|j\.error/.test(cv));
    const wd = FRONT('workdesk.html');
    t('★ 작업보드: 기존 우클릭 줄 메뉴에 [다른 영수증으로 바꾸기]·[다시 쓰기]·[이 영수증 쓰지 않기] (새 상단 버튼 없음)', /다른 영수증으로 바꾸기/.test(wd) && /다시 쓰기/.test(wd) && /이 영수증 쓰지 않기/.test(wd) && /receipt-swap/.test(wd));
    t('★ 작업보드 영수증 칸에 문제 영수증 표시(이유는 칸의 title)', /problemSeats/.test(wd));
  } finally {
    wk.NOT_READY_WORK_KINDS.length = 0; wk.NOT_READY_WORK_KINDS.push(...saved);
  }
  t('★★ 시험 뒤 준비 중 목록 원상 복귀', wk.NOT_READY_WORK_KINDS.length === saved.length);
  console.log(`\n✅ receiptSwap: ${pass}개 통과\n`);
  process.exit(0);
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });
