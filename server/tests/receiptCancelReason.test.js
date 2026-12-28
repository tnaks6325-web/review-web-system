/**
 * receiptCancelReason.test.js — 영수증리뷰 [참여 취소]가 이유를 묻는다 · 「영수증 문제」면 그 영수증은 다시 나가지 않는다 (결정 540 · 사용자 요청 2026-12-28)
 * 위험: ① 안 되는 영수증이 취소를 거쳐 다음 사람에게 또 나간다(운영 순천 34번) ② 개인 사정 취소까지 영수증을 묶어 버린다
 *       ③ 취소·재참여를 되풀이해 영수증을 갉아먹는다 ④ 표시 실패가 취소를 막는다 ⑤ 이유를 모르는 옛 화면이 취소를 못 한다 ⑥ 일반 작업에 이 이유가 섞인다
 * ★ 실제 처리기·실행부를 PGlite(저장소 migrations)에서 돌린다. 가짜 이름·가짜 파일 번호만 쓴다.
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-receipt-cancel-reason-secret';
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
  console.log('\n▶ 영수증리뷰 — 취소 이유 고르기 (결정 540)\n');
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
  const notices = []; cs.postAdminNotice = async (n) => { notices.push(n); return { ok: true }; };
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
  const cancelAs = (J, reasonKey) => call(cancelH, { params: { id: J.app.campaignId }, body: { phone8: J.p.p8, holdToken: J.app.holdToken, ...(reasonKey === undefined ? {} : { reasonKey }) }, headers: J.p.H });
  const swapAs = (J, reason) => call(swapH, { body: { ...joinBody(J.app, J.p), reason }, headers: J.p.H });
  const poolNo = async (S, no) => (await q(`SELECT * FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2 AND pool_seq = $3`, [S.sheetId, S.tab, no])).rows[0];
  const status = async J => (await q('SELECT status FROM campaign_applications WHERE id = $1', [J.app.applicationId])).rows[0].status;
  const free = async S => rp.freeCountsForTab(pool, S.sheetId, S.tab);
  const logs = async S => (await q(`SELECT action, reason, actor_kind, from_pool_id FROM receipt_swap_log WHERE sheet_id = $1 AND tab_name = $2 ORDER BY id`, [S.sheetId, S.tab])).rows;
  const detail = (S, J) => call(detailH, { params: { id: S.camp }, query: { phone8: J.p.p8, holdToken: J.app.holdToken } });
  const saved = wk.NOT_READY_WORK_KINDS.slice(); wk.NOT_READY_WORK_KINDS.length = 0;
  try {
    console.log('1) 영수증 문제로 취소');
    const S = await FX.makeSet(env, { n: 6 });
    const A = await person(), B = await person();
    const jA = await joinAs(S, A);
    const det = await detail(S, jA);
    const rs0 = det.body.receiptSeat.cancel && det.body.receiptSeat.cancel.reasons;
    t('참여 상세가 이유 목록을 준다(영수증 문제 3 + 개인 사정 · 「품절」「가격」 없음)', rs0 && rs0.map(r => r.key).join() === 'unreadable,used,other_store,personal' && rs0.filter(r => r.problem).length === 3, rs0);
    t('글자는 [다른 영수증으로 바꾸기]와 같은 한 벌', rs0.filter(r => r.problem).every(r => SW.REVIEWER_REASONS[r.key] === r.label));
    const bad = await cancelAs(jA, 'soldout');
    t('모르는 이유는 400 · 아무것도 안 바뀜', bad.statusCode === 400 && await status(jA) === 'submitted' && !(await poolNo(S, 1)).problem_at, bad.body);
    const f0 = await free(S);
    const c1 = await cancelAs(jA, 'unreadable');
    const p1 = await poolNo(S, 1);
    t('★★★ 취소되고 그 영수증은 문제 영수증(이유·누가) · status 는 open 그대로', c1.statusCode === 200 && await status(jA) === 'cancelled' && p1.problem_at && p1.problem_reason === 'unreadable' && /참여 취소/.test(p1.problem_by) && p1.status === 'open' && p1.joined_date == null, p1);
    t('사람에게는 다른 분께 안 나간다고 말한다(응답 · 문의방)', /다른 분께 나가지 않아요/.test(c1.body.message) && /나가지 않게 표시/.test(notices[0].message) && /인식되지 않아요/.test(notices[0].message), { m: c1.body, n: notices });
    const f1 = await free(S);
    t('★★ 모집 수는 그대로 · 남은 영수증은 늘지 않는다(종전엔 +1)', f1.total === f0.total && f1.free === f0.free, { f0, f1 });
    const jB = await joinAs(S, B);
    t('★★★ 다음 참여자는 1번이 아니라 2번을 받는다', (await rp.poolForApplication(pool, jB.app.applicationId)).pool_seq === 2);
    const seats = await SW.problemSeatsForTab(pool, S.sheetId, S.tab);
    t('작업보드에 「문제」로 보인다(보충 줄 · 이유 글자)', seats[String(p1.seq)] && seats[String(p1.seq)].no === 1 && /인식되지/.test(seats[String(p1.seq)].label), seats);
    const rowId = (await q(`SELECT id FROM campaign_participants WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3`, [S.sheetId, S.tab, p1.seq])).rows[0].id;
    const rst = await SW.staffAction({ sheetId: S.sheetId, tabName: S.tab, rowId, action: 'restore', actor: '가짜직원' });
    t('직원이 [다시 쓰기]로 되살릴 수 있다', rst.ok === true && !(await poolNo(S, 1)).problem_at, rst);

    console.log('2) 다른 이유 · 이유 없음(옛 화면) = 종전 그대로');
    const c2 = await cancelAs(jB, 'personal');
    t('★★ 개인 사정 = 영수증은 다음 분께', c2.statusCode === 200 && !(await poolNo(S, 2)).problem_at && /다른 분께 넘어갔어요/.test(c2.body.message), c2.body);
    const C1 = await person(), jC = await joinAs(S, C1);
    const c3 = await cancelAs(jC);
    t('★★ 이유를 안 보내는 옛 화면도 취소된다', c3.statusCode === 200 && await status(jC) === 'cancelled' && !(await poolNo(S, 1)).problem_at, c3.body);
    t('기록에 이유가 남는다', (await q(`SELECT context->>'reasonKey' k FROM reviewer_event_logs WHERE event_type = 'order_canceled_by_reviewer' ORDER BY id`)).rows.map(r => r.k).join() === 'unreadable,personal,');

    console.log('3) 바꾼 영수증도 안 될 때 · 되풀이');
    const S2 = await FX.makeSet(env, { n: 8 });
    const D = await person(); let jD = await joinAs(S2, D);
    const sw = await swapAs(jD, 'unreadable');
    t('준비: 1번 → 2번으로 바꿈', sw.statusCode === 200 && sw.body.receiptNo === 2, sw.body);
    await cancelAs(jD, 'unreadable');
    t('★★★ 바꾼 2번도 안 돼서 취소하면 2번도 문제로 남는다(순천 34번 재현 → 막힘)', !!(await poolNo(S2, 2)).problem_at);
    jD = await joinAs(S2, D);
    const no3 = (await rp.poolForApplication(pool, jD.app.applicationId)).pool_seq;
    const c4 = await cancelAs(jD, 'used');
    t('★★ 같은 사람이 또 취소하면 취소는 되지만 표시는 한 번뿐 · 거짓말하지 않는다', no3 === 3 && c4.statusCode === 200 && await status(jD) === 'cancelled' && !(await poolNo(S2, 3)).problem_at && !/나가지 않/.test(c4.body.message), c4.body);
    const lg = await logs(S2);
    t('기록: 바꾸기 1 · 취소 표시 1(바꾸기 횟수에 섞이지 않음)', lg.map(l => l.action).join() === 'swap,cancel', lg);

    console.log('3-2) 남이 돌려준 영수증으로 바꾼 뒤 취소 — 횟수는 취소한 본인 것');
    const S3 = await FX.makeSet(env, { n: 2 });
    const X = await person(), Y = await person();
    const jX = await joinAs(S3, X), jY = await joinAs(S3, Y);   // X=1번 · Y=2번(신청 번호는 Y 가 뒤)
    await cancelAs(jY, 'personal');
    const sx = await swapAs(jX, 'unreadable');
    t('준비: X 가 Y 가 돌려준 2번으로 바꿈', sx.statusCode === 200 && sx.body.receiptNo === 2, sx.body);
    await cancelAs(jX, 'unreadable');
    const lx = (await q(`SELECT application_id FROM receipt_swap_log WHERE sheet_id = $1 AND tab_name = $2 AND action = 'cancel'`, [S3.sheetId, S3.tab])).rows;
    t('★★★ 취소 표시는 앞서 그 영수증을 받았던 사람(Y)이 아니라 취소한 X 의 것으로 남는다', !!(await poolNo(S3, 2)).problem_at && lx.length === 1 && Number(lx[0].application_id) === Number(jX.app.applicationId), { lx, x: jX.app.applicationId, y: jY.app.applicationId });

    console.log('4) 표시 실패 · 주문취소 창 · 담당자 줄 삭제');
    const E = await person(), jE = await joinAs(S2, E);
    const real = SW.markProblemOnCancelInTx;
    SW.markProblemOnCancelInTx = async c => { await c.query('SELECT 1 FROM no_such_table_540'); };
    const c5 = await cancelAs(jE, 'unreadable'); SW.markProblemOnCancelInTx = real;
    t('★★★ 표시가 실패해도 취소는 된다 · 표시했다고 말하지 않는다', c5.statusCode === 200 && await status(jE) === 'cancelled' && !/나가지 않/.test(c5.body.message), c5.body);
    const roc = require('../src/services/reviewerOrderCancel.service');
    const G = await person(), jG = await joinAs(S2, G), gp = await rp.poolForApplication(pool, jG.app.applicationId);
    const viaList = await roc.cancelOrderByReviewer({ sheetId: S2.sheetId, tabName: S2.tab, rowIndex: gp.seq, phone8: G.p8, reviewerName: G.name, reasonKey: 'other_store', kind: 'receipt' });
    t('★★ 리뷰 내역의 주문취소 창으로 취소해도 같다', viaList.ok && viaList.problemMarked === true && (await poolNo(S2, gp.pool_seq)).problem_reason === 'other_store', viaList);
    const H = await person(), jH = await joinAs(S2, H), hp = await rp.poolForApplication(pool, jH.app.applicationId);
    const hr = (await q(`SELECT id FROM campaign_participants WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3`, [S2.sheetId, S2.tab, hp.seq])).rows[0].id;
    const del = await require('../src/services/trackB.service').hideWorkdeskRow({ sheetId: S2.sheetId, tabName: S2.tab, rowId: hr, by: '가짜직원' });
    t('담당자 [줄 삭제]는 종전 그대로(표시 없음)', del.ok && !del.receiptProblemMarked && !(await poolNo(S2, hp.pool_seq)).problem_at, del);
    t('일반 작업의 이유 목록에는 영수증 문제가 없다 · 예약도', !roc.CANCEL_REASONS.concat(roc.BOOKING_CANCEL_REASONS).some(r => r.problem));
    t('★★ 주문취소 창구: 영수증 줄이 아니면 영수증 문제 이유를 거절한다', /if \(!_receiptRow && roc\.isReceiptProblemReason\(b\.reasonKey\)\)[\s\S]{0,120}status\(400\)/.test(SRC('src/routes/reviewEdit.routes.js')));

    console.log('5) 화면');
    const cv = FRONT('campaign.html'), oc = cv.slice(cv.indexOf('async function onCancel('), cv.indexOf('async function _cancelSend('));
    t('이유는 서버 목록을 그린다 · 고르기 전에는 못 누른다 · 목록이 없으면 종전 확인 창', /receiptSeat\.cancel\.reasons/.test(oc) && /go\.disabled = true/.test(oc) && /confirm\(/.test(oc) && !/인식되지 않아요/.test(oc));
    t('바꿀 수 있는 참여만 [바꾸기]를 먼저 권한다 · 고른 이유를 이어 준다', /sw\.canSwap === true/.test(oc) && /onReceiptSwapPick\(k\)/.test(oc));
    t('[뒤로]로 이 창만 닫힌다', /case 'cancelSheet': return hideCancelSheet;/.test(cv));
  } finally { wk.NOT_READY_WORK_KINDS.length = 0; wk.NOT_READY_WORK_KINDS.push(...saved); }
  console.log(`\n✅ receiptCancelReason: ${pass}개 통과\n`);
  process.exit(0);
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });
