/**
 * receiptOpen6aReviewer.test.js — 영수증리뷰 6a(결정 438): ① 영수증 다 나감 담당자 알림(팝업·홈 카드가 읽는 같은 목록) ② 주문취소 영수증 줄(품절 사유 없음 · 신고로 세지 않음)
 *   ③ 현금영수증을 켤 수 없다(Q8) ④ 화면 계약. 실행: PGLITE_MODULE=<경로> node tests/receiptOpen6aReviewer.test.js  (RO6_SOFT=1 = 실패를 세고 계속 — RED 기록용)
 * ★★★ 안전핀은 6a 에서 풀지 않는다 — 이 시험이 안에서만 비우고 finally 로 되돌린다. PGlite(저장소 migrations) · 가짜 데이터 · 외부 호출 0.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');

const SOFT = process.env.RO6_SOFT === '1';
let pass = 0, fail = 0;
const t = (name, cond, extra) => {
  if (!cond) {
    const msg = name + (extra !== undefined ? ' — ' + JSON.stringify(extra).slice(0, 500) : '');
    if (SOFT) { fail++; console.log('  ✗ ' + msg); return; }
    assert(cond, msg);
  }
  pass++; console.log('  ✓ ' + name);
};
const SERVER = path.join(__dirname, '..');
const F = p => fs.readFileSync(path.join(SERVER, '..', 'frontend', p), 'utf8');
const SRC = p => fs.readFileSync(path.join(SERVER, p), 'utf8');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-receipt-6a-rv-secret';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';
const TAB = '12월 가짜카페 영수증6a';
const WO = 'wo_receipt_6a_rv';
const CAMP = 'camp_receipt_6a_rv';
const OPT = '가짜카페 선릉점';
const FID = n => `fake_r6a_rv_${String(n).padStart(4, '0')}_abcdefghijk`;
const TEMPLATE = { core: ['번호', '구매일자', '주문번호', '수취인', 'id', '연락처', '주소', '은행', '계좌번호', '예금주', '결제금액', '리뷰', '입금', '비고'] };

async function openDb() {
  const mod = process.env.PGLITE_MODULE || '@electric-sql/pglite';
  const { PGlite } = require(mod);
  const base = path.dirname(require.resolve(mod));
  const ext = n => require(require.resolve('@electric-sql/pglite/contrib/' + n, { paths: [base] }))[n];
  const extensions = {};
  try { extensions.pgcrypto = ext('pgcrypto'); extensions.pg_trgm = ext('pg_trgm'); } catch (_) { /* noop */ }
  const db = new PGlite({ extensions });
  const dir = path.join(SERVER, 'migrations');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    try { await db.exec(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { /* PGlite 에서 안 도는 몇 파일 */ }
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
  assert(layer, '실제 처리기 경로: ' + method + ' ' + p);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  console.log('\n▶ 영수증리뷰 6a — 다 나감 알림 · 주문취소 · 현금영수증\n');
  const db = await openDb();
  const pool = poolOf(db);
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  const q = (s, p) => pool.query(s, p);
  const rp = require('../src/services/receiptPool.service');
  const cop = require('../src/services/campaignOptionPause.service');
  const drive = require('../src/services/drive.service');
  drive.downloadFile = async (id) => ({ buffer: Buffer.from('IMG:' + id), mimeType: 'image/jpeg', name: id });
  const cs = require('../src/services/csBridge.service');
  cs.postAdminNotice = async () => ({ ok: true });
  // 실시간 신호(SSE)를 기록한다 — 내용 없이 「바뀌었다」만 가는지
  const sse = require('../src/utils/sse');
  const sent = [];
  const realBroadcast = sse.broadcast;
  sse.broadcast = (ev, payload, filter) => { sent.push({ ev, payload }); return realBroadcast ? realBroadcast(ev, payload, filter) : undefined; };

  /* ── 준비: 영수증 작업표 2줄 · 공고 ─────────────────────────── */
  await q(`INSERT INTO app_settings (key, value) VALUES ('worktable_template', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(TEMPLATE)]);
  const receipts = [1, 2].map(n => ({ file_id: FID(n) }));
  const place = { name: OPT, url: 'https://map.naver.com/p/entry/place/0000001', option_schema_version: 2, product_mode: 'none',
    base: { pay: 0, count: 2, daily: 0, review_type_mix: [] }, options: [], receipt: { review_deadline_days: 3, place_address: '서울 가짜구 가짜로 2', receipts } };
  const wo = { id: WO, title: TAB, work_kind: 'receipt', workboard_schema_version: 2, recruit_count: 2, review_fee: 5000, pay_amount: 0, start_date: null,
    product_options_json: JSON.stringify([place]) };
  await q(`INSERT INTO work_orders (id, title, work_kind, workboard_schema_version, recruit_count, review_fee, pay_amount, product_options_json, status)
           VALUES ($1, $2, 'receipt', 2, 2, 5000, 0, $3, 'published')`, [WO, TAB, wo.product_options_json]);
  for (const r of receipts) await rp.registerReceiptUpload(r.file_id, { source: 'upload:intranet', mimeType: 'image/jpeg' });
  const made = await require('../src/services/sheetlessAccept.service').createSheetlessWorktable({ workOrder: wo, tabName: TAB, by: 'test' });
  const sheetId = made.sheetId;
  await q(`INSERT INTO tab_configs (sheet_id, tab_name, tab_gid, work_kind, sheetless, workboard_schema_version) VALUES ($1, $2, $3, 'receipt', TRUE, 2)`, [sheetId, TAB, made.gid]);
  await made.persist();
  await q(`INSERT INTO recruit_campaigns (id, title, status, participation_mode, linked_sheet_id, linked_tab_name, linked_tab_gid, work_kind,
             recruit_total, daily_limit, hold_ttl_min, multi_account_mode, review_fee, manager)
           VALUES ($1, $2, 'active', TRUE, $3, $4, $5, 'receipt', 2, 2, 20, FALSE, 5000, '망고')`, [CAMP, OPT, sheetId, TAB, made.gid]);
  await q(`INSERT INTO campaign_options (campaign_id, opt_key, product_name, unit_kind, pay_amount, recruit_total, daily_limit, status, sort_order)
           VALUES ($1, $2, $2, 'product', 0, 2, 0, 'active', 0)`, [CAMP, OPT]);

  const wk = require('../src/utils/workKind');
  const shipped = wk.NOT_READY_WORK_KINDS.slice();
  const campaignRoutes = require('../src/routes/campaign.routes');
  const submitRoutes = require('../src/routes/submit.routes');
  const reviewEdit = require('../src/routes/reviewEdit.routes');
  const apply = handlerOf(campaignRoutes, 'post', '/:id/apply');
  const cancelH = handlerOf(campaignRoutes, 'post', '/:id/cancel');
  const joinH = handlerOf(submitRoutes, 'post', '/receipt');
  const orderCancelH = handlerOf(reviewEdit, 'post', '/order-cancel');
  const briefH = handlerOf(reviewEdit, 'get', '/participation-brief');
  const call = async (h, { body = {}, params = {}, query = {}, headers = {}, extra = {} } = {}) => {
    const res = fakeRes(); let err = null;
    await h({ body, params, query, headers, ip: '127.0.0.1', get: () => '', ...extra }, res, e => { err = e; });
    if (err) throw err;
    return res;
  };
  const people = [['가짜알림하나', '01031112222'], ['가짜알림둘', '01033334444'], ['가짜알림셋', '01035556666']];
  for (const [n, ph] of people) await q(`INSERT INTO reviewers (name, phone, bank_name, bank_account, account_holder, address) VALUES ($1, $2, '가짜은행', $3, $1, '서울 가짜구')`, [n, ph, '000-' + ph.slice(-4)]);
  const rs = require('../src/services/reviewerSession.service');
  const who = async (i) => {
    const [n, ph] = people[i]; const p8 = ph.slice(-8);
    const id = (await q('SELECT id FROM reviewers WHERE phone8 = $1', [p8])).rows[0].id;
    return { name: n, phone: ph, p8, id, H: { 'x-reviewer-token': rs.issueReviewerSession({ ownerReviewerId: id, loginName: n, loginPhone8: p8 }) } };
  };
  const A = await who(0), B = await who(1), C = await who(2);
  const joinBody = (app, p) => ({ campaignId: CAMP, campaignApplicationId: app.applicationId, holdToken: app.holdToken, holdPhone8: p.p8, loginPhone8: p.p8 });
  const doApply = p => call(apply, { params: { id: CAMP }, body: { name: p.name, phone: p.phone, optionKey: OPT }, headers: p.H });
  const joinAs = async (p) => {
    const a = await doApply(p);
    assert(a.statusCode === 200 && a.body.ok, 'apply ' + JSON.stringify(a.body));
    await q('UPDATE campaign_applications SET owner_reviewer_id = $2 WHERE id = $1', [a.body.applicationId, p.id]);
    const j = await call(joinH, { body: joinBody(a.body, p), headers: p.H });
    assert(j.statusCode === 200 && j.body.ok, 'join ' + JSON.stringify(j.body));
    return { app: a.body, target: j.body.target, orderId: j.body.orderSubmissionId };
  };
  const openAlerts = async () => (await q(`SELECT id, kind, opt_key, resolution FROM campaign_option_alerts WHERE campaign_id = $1 AND resolved_at IS NULL`, [CAMP])).rows;
  const allAlerts = async () => (await q(`SELECT id, kind, resolution, resolved_at FROM campaign_option_alerts WHERE campaign_id = $1 ORDER BY id`, [CAMP])).rows;
  const waitFor = async (fn, ms = 4000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return v; await sleep(25); } };

  wk.NOT_READY_WORK_KINDS.splice(0, wk.NOT_READY_WORK_KINDS.length);   // ★ 시험 안에서만 — finally 가 되돌린다
  try {
    /* ── 1) 영수증이 다 나가면 알림 한 건 ───────────────────────── */
    console.log('1) 영수증이 모두 사용되었어요 — 담당자 알림');
    const jA = await joinAs(A);
    await sleep(150);
    t('영수증 1장이 남아 있으면 알림 없음', (await openAlerts()).length === 0, await allAlerts());
    const jB = await joinAs(B);
    const al = await waitFor(async () => { const r = await openAlerts(); return r.length ? r : null; });
    t('★★★ 마지막 영수증이 나가면 알림 한 건이 열린다(kind receipt_out · 공고 전체 칸) — 신청 응답은 그대로 200', Array.isArray(al) && al.length === 1 && al[0].kind === 'receipt_out' && al[0].opt_key === '', al);
    const camp1 = (await q('SELECT status FROM recruit_campaigns WHERE id = $1', [CAMP])).rows[0];
    t('★★★ 공고는 「마감」으로 저장되지 않는다(434 — 돌아온 영수증을 받아야 하므로 active 그대로)', camp1.status === 'active', camp1);
    const c1 = await doApply(C);
    t('4번째 참여는 409 receipt_sold_out(새 참여만 막고 공고는 열어 둠 · Q5 ①)', c1.statusCode === 409 && c1.body.reason === 'receipt_sold_out', c1.body);
    await sleep(100);
    t('  막힌 시도가 알림을 더 만들지 않는다(열린 알림 하나 · 지금까지 1건)', (await openAlerts()).length === 1 && (await allAlerts()).length === 1, await allAlerts());
    t('★ 실시간 신호(option_alert)는 이름·번호 없이 「바뀌었다」만(kind·공고 번호뿐)', sent.some(s => s.ev === 'option_alert' && s.payload.kind === 'receipt_out')
      && sent.every(s => !/가짜|0103|fake_r6a/.test(JSON.stringify(s.payload))), sent.map(s => s.payload));

    const L1 = await cop.listOpenAlerts({ pool });
    const it = (L1.items || []).find(x => x.kind === 'receipt_out');
    t('★★★ 알림 목록(팝업·홈 카드가 읽는 같은 목록)에 receipt_out 이 실린다 — 서버가 만든 notice(제목·본문)', it && it.notice
      && it.notice.title === `🧾 영수증이 모두 사용되었어요 — ${OPT}`
      && it.notice.body === '담당 망고 · 새 참여는 받지 않고 있어요. 인트라넷 리뷰오더 → 원본 수정에서 영수증 사진을 더 붙이면 다시 열립니다. 리뷰 전에 그만둔 분의 영수증은 저절로 다음 분께 갑니다.', it);
    t('  항목에 파일 번호·전화·이름이 없다', !/fake_r6a|0103|가짜알림/.test(JSON.stringify(it)), it);
    t('  멈추기·다시 열기 단서 없음(hasOptions·wholeCampaign false)', it.hasOptions === false && it.wholeCampaign === false && it.paused === false, it);

    // 허용 동작 — [확인했어요](ack)만. 품절 멈추기 계열은 거절
    const rsBad = await cop.resolveAlert({ id: it.id, action: 'pause', by: '가짜관리자', pool });
    t('★ 영수증 알림에 「품절로 멈추기」 같은 동작은 받지 않는다(409 · 알림 그대로)', rsBad.ok === false && rsBad.code === 409 && (await openAlerts()).length === 1, rsBad);

    // 영수증이 돌아오면 알림이 저절로 닫힌다(리뷰 전 취소)
    const cancelOut = await call(cancelH, { params: { id: CAMP }, body: { phone8: A.p8, holdToken: jA.app.holdToken }, headers: A.H });
    t('준비: A 가 리뷰 전에 참여 취소(영수증 돌아감)', cancelOut.statusCode === 200 && cancelOut.body.ok, cancelOut.body);
    const L2 = await cop.listOpenAlerts({ pool });
    t('★★★ 영수증이 돌아오면 목록에서 빠진다(같은 목록을 읽는 팝업·홈 카드 둘 다 사라짐)', !(L2.items || []).some(x => x.kind === 'receipt_out'), L2.items);
    await sleep(60);
    const closed = (await allAlerts())[0];
    t('  닫힘 기록 = resolution returned(system)', closed && closed.resolution === 'returned' && closed.resolved_at, closed);
    const c2 = await joinAs(C);
    t('  돌아온 영수증은 다음 참여자 C 가 받는다', !!c2.orderId);
    const al2 = await waitFor(async () => { const r = await openAlerts(); return r.length ? r : null; });
    t('★★ 다시 다 나가면 새 알림 한 건(두 번째 마감에도 1건)', Array.isArray(al2) && al2.length === 1 && (await allAlerts()).length === 2, await allAlerts());
    const rsAck = await cop.resolveAlert({ id: al2[0].id, action: 'ack', by: '가짜관리자', pool });
    t('[확인했어요] = ack → 닫힘(모두의 화면에서 사라짐)', rsAck.ok === true && (await openAlerts()).length === 0 && !((await cop.listOpenAlerts({ pool })).items || []).some(x => x.kind === 'receipt_out'), rsAck);
    const rsAck2 = await cop.resolveAlert({ id: al2[0].id, action: 'ack', by: '다른관리자', pool });
    t('  늦게 누른 사람 = 이미 처리됨', rsAck2.ok === true && rsAck2.already === true, rsAck2);

    // 남은 영수증 조회 실패 = 알림을 닫지 않는다(보이는 쪽)
    await q(`INSERT INTO campaign_option_alerts (campaign_id, opt_key, kind, report_count) VALUES ($1, '', 'receipt_out', 0)`, [CAMP]);
    const realFree = rp.freeCountsForTab;
    rp.freeCountsForTab = async () => { throw new Error('boom'); };
    const L3 = await cop.listOpenAlerts({ pool });
    rp.freeCountsForTab = realFree;
    t('★★ 남은 영수증을 못 읽으면(조회 실패) 알림을 닫지 않고 보여 준다', (L3.items || []).some(x => x.kind === 'receipt_out') && (await openAlerts()).length === 1, L3.items);
    await q(`UPDATE campaign_option_alerts SET resolved_at = NOW(), resolved_by = 'test', resolution = 'ack' WHERE campaign_id = $1 AND resolved_at IS NULL`, [CAMP]);

    // 알림 쓰기 실패는 참여를 되돌리지 않는다(COMMIT 뒤 · 경고만)
    const realOpen = cop.openReceiptOutAlert;
    cop.openReceiptOutAlert = async () => { throw new Error('alert boom'); };
    await call(cancelH, { params: { id: CAMP }, body: { phone8: C.p8, holdToken: c2.app.holdToken }, headers: C.H });
    const jC2 = await joinAs(C);
    await sleep(120);
    cop.openReceiptOutAlert = realOpen;
    t('★★★ 알림 쓰기가 실패해도 참여는 확정된다(응답 200 · 신청 submitted · 알림 없음)', !!jC2.orderId
      && (await q('SELECT status FROM campaign_applications WHERE id = $1', [jC2.app.applicationId])).rows[0].status === 'submitted' && (await openAlerts()).length === 0);

    /* ── 2) 리뷰어 [주문취소] — 영수증 줄 ────────────────────────── */
    console.log('\n2) 리뷰 내역 [주문취소] — 영수증 줄은 품절 사유 없음 · 품절 신고로 세지 않음');
    const rowOf = async () => (await q(`SELECT seq FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2 AND pool_seq = (SELECT pool_seq FROM receipt_pool WHERE id = (SELECT receipt_pool_id FROM campaign_applications WHERE id = $3))`, [sheetId, TAB, jC2.app.applicationId])).rows[0];
    const seqC = (await rowOf()).seq;
    await q(`INSERT INTO review_index (sheet_id, tab_name, row_index, phone8, reviewer_name) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`, [sheetId, TAB, seqC, C.p8, C.name]);
    const brief = await call(briefH, { query: { phone8: C.p8, sheetId, tabName: TAB, rowIndex: String(seqC) }, extra: { reviewer: { ownerReviewerId: String(C.id), loginKind: 'main', loginPhone8: C.p8 } } });
    const cb = brief.body && brief.body.brief && brief.body.brief.cancelable;
    t('★★★ 취소 창 재료(participation-brief)의 사유 목록에 「품절」이 없다(서버가 목록을 만든다)', cb && Array.isArray(cb.reasons) && cb.reasons.length > 0 && !cb.reasons.some(r => r.key === 'soldout'), brief.body);
    t('★★ 영수증용 문구가 실린다(「받은 영수증은 더 볼 수 없고」 — 문제 영수증은 다른 분께 안 가므로 결정 540)', cb && cb.copy && /받은 영수증은 더 볼 수 없고/.test(cb.copy.warn) && cb.copy.title === '참여를 취소할까요?' && cb.copy.go === '참여 취소하기', cb && cb.copy);
    const bad = await call(orderCancelH, { body: { phone8: C.p8, sheetId, tabName: TAB, rowIndex: seqC, reasonKey: 'soldout' } });
    t('★★★ 서버도 영수증 줄의 「품절」 사유를 받지 않는다(화면만 숨기지 않는다 · 400 reason_not_allowed · 아무것도 지우지 않음)', bad.statusCode === 400 && bad.body.code === 'reason_not_allowed'
      && (await q('SELECT status FROM campaign_applications WHERE id = $1', [jC2.app.applicationId])).rows[0].status === 'submitted', bad.body);
    const okc = await call(orderCancelH, { body: { phone8: C.p8, name: C.name, sheetId, tabName: TAB, rowIndex: seqC, reasonKey: 'personal' } });
    t('개인 사정으로 취소는 된다(영수증은 다음 분께)', okc.statusCode === 200 && okc.body.ok === true, okc.body);
    t('★★ 품절 신고로 세지 않았다(신고 0 · 알림 0)', (await q('SELECT count(*)::int n FROM campaign_option_soldout_reports')).rows[0].n === 0 && (await openAlerts()).length === 0);
    const free = await rp.freeCountsForTab(pool, sheetId, TAB);
    t('  영수증은 돌아왔다(남은 영수증 1)', free.free === 1, free);

    // 일반 리뷰 줄 — 사유 목록·문구 종전 그대로(영수증 판정이 안 닿는다)
    const roc = require('../src/services/reviewerOrderCancel.service');
    t('★ 일반 줄 사유 목록은 종전 그대로 3종(품절·가격·개인 사정)', roc.CANCEL_REASONS.map(r => r.key).join() === 'soldout,price,personal' && roc.RECEIPT_CANCEL_REASONS.map(r => r.key).join() === 'unreadable,used,other_store,personal');
  } finally {
    wk.NOT_READY_WORK_KINDS.splice(0, wk.NOT_READY_WORK_KINDS.length, ...shipped);
    sse.broadcast = realBroadcast;
  }
  t('★★★ 시험 뒤 안전핀이 배포 그대로 돌아왔다(해제 상태 그대로)', JSON.stringify(wk.NOT_READY_WORK_KINDS) === JSON.stringify(shipped) && wk.isWorkKindReady('receipt') === true);

  /* ── 3) 현금영수증을 켤 수 없다(Q8) ─────────────────────────── */
  console.log('\n3) 영수증리뷰 공고·작업에 현금영수증을 켤 수 없다');
  {
    const wk2 = wk.NOT_READY_WORK_KINDS.splice(0, wk.NOT_READY_WORK_KINDS.length);
    try {
      const createH = handlerOf(campaignRoutes, 'post', '/admin/create');
      const updateH = handlerOf(campaignRoutes, 'put', '/admin/:id');
      const tabCfgH = require('../src/routes/tabconfig.routes').handlers ? require('../src/routes/tabconfig.routes').handlers.tabConfigSave : null;
      const ADMIN = { name: '가짜관리자', role: 'master', id: 1, username: 'fake-admin' };
      const adm = { admin: ADMIN, user: ADMIN };
      const callA = async (h, { body = {}, params = {} } = {}) => { const res = fakeRes(); let err = null; await h({ body, params, query: {}, headers: {}, ip: '127.0.0.1', get: () => '', ...adm }, res, e => { err = e; }); if (err) throw err; return res; };
      const mk = (over) => ({ title: '가짜 공고 현영', participation_mode: true, status: 'active', recruit_total: 2, daily_limit: 2, max_slots: 2, hold_ttl_min: 20, review_fee: 5000,
        window_start: '00:00', window_end: '23:59', close_buffer_min: 0, skip_weekends: false, multi_account_mode: false, thumbnail_url: '', review_type: '', review_type_mix: [], delivery_type: '', channel: '네이버', work_detail: {}, options: [], ...over });
      const r1 = await callA(createH, { body: mk({ work_kind: 'receipt', cash_receipt_required: true, linked_sheet_id: sheetId, linked_tab_name: TAB, linked_tab_gid: made.gid }) });
      t('★★★ 영수증리뷰 공고에 현금영수증을 켜서 만들면 409 receipt_no_cash_receipt(아무것도 만들지 않음)', r1.statusCode === 409 && r1.body.code === 'receipt_no_cash_receipt'
        && (await q(`SELECT count(*)::int n FROM recruit_campaigns WHERE title = '가짜 공고 현영'`)).rows[0].n === 0, r1.body);
      const before = (await q('SELECT cash_receipt_required FROM recruit_campaigns WHERE id = $1', [CAMP])).rows[0];
      const r2 = await callA(updateH, { params: { id: CAMP }, body: { cash_receipt_required: true } });
      t('★★★ 이미 있는 영수증 공고를 수정으로 현금영수증 켜기도 409(값 그대로)', r2.statusCode === 409 && r2.body.code === 'receipt_no_cash_receipt'
        && (await q('SELECT cash_receipt_required FROM recruit_campaigns WHERE id = $1', [CAMP])).rows[0].cash_receipt_required === before.cash_receipt_required, r2.body);
      const r2b = await callA(updateH, { params: { id: CAMP }, body: { cash_receipt_required: false } });
      t('  끄는 값(false)은 막지 않는다', r2b.statusCode !== 409 || r2b.body.code !== 'receipt_no_cash_receipt', r2b.body);
      t('탭 설정 저장 처리기를 이름으로 찾는다', typeof tabCfgH === 'function');
      const r3 = await callA(tabCfgH, { body: { sheetId, tabName: TAB, incomeType: '현영' } });
      t('★★★ 영수증 작업의 탭 설정에 진행방식 「현영」을 켜면 409(저장 안 됨)', r3.statusCode === 409 && r3.body.code === 'receipt_no_cash_receipt'
        && !/현영/.test(((await q('SELECT income_type FROM tab_configs WHERE sheet_id = $1 AND tab_name = $2', [sheetId, TAB])).rows[0] || {}).income_type || ''), r3.body);
      const r4 = await callA(tabCfgH, { body: { sheetId, tabName: TAB, captureSlots: [{ key: 'review', label: '리뷰' }, { key: 'receipt', label: '현금영수증' }] } });
      t('★★★ 영수증 작업에 현금영수증 캡처 칸을 두려 해도 409', r4.statusCode === 409 && r4.body.code === 'receipt_no_cash_receipt', r4.body);
      // 다른 종류(일반 리뷰 탭) — 종전 그대로(막지 않음)
      const OTHER_TAB = '12월 가짜 일반리뷰 탭';
      await q(`INSERT INTO tab_configs (sheet_id, tab_name, tab_gid, work_kind) VALUES ('sheet_other_6a', $1, 'gid_o', 'review')`, [OTHER_TAB]);
      const r5 = await callA(tabCfgH, { body: { sheetId: 'sheet_other_6a', tabName: OTHER_TAB, incomeType: '현영' } });
      t('★★★ 일반 리뷰 작업의 현금영수증 켜기는 종전 그대로 통과(막지 않음)', !(r5.statusCode === 409) && !(r5.body && r5.body.code === 'receipt_no_cash_receipt')
        && /현영/.test(((await q(`SELECT income_type FROM tab_configs WHERE sheet_id = 'sheet_other_6a' AND tab_name = $1`, [OTHER_TAB])).rows[0] || {}).income_type || ''), r5.body);
      const r6 = await callA(tabCfgH, { body: { sheetId: 'sheet_other_6a', tabName: OTHER_TAB, captureSlots: [{ key: 'review', label: '리뷰' }, { key: 'receipt', label: '현금영수증' }] } });
      t('★★★ 일반 리뷰 작업에 현금영수증 캡처 칸도 종전 그대로', !(r6.statusCode === 409), r6.body);
      const r7 = await callA(createH, { body: mk({ work_kind: 'review', cash_receipt_required: true, title: '가짜 일반 공고 현영', linked_sheet_id: 'sheet_other_6a', linked_tab_name: OTHER_TAB }) });
      t('★★★ 일반 리뷰 공고에 현금영수증을 켜서 만들기는 종전 그대로(막지 않음)', !(r7.statusCode === 409 && r7.body && r7.body.code === 'receipt_no_cash_receipt'), r7.body);
      // 판정 단일 출처 — 조회 실패 = 영수증 탭(막는 쪽)
      const realProbe = pool.query;
      t('판정 단일 출처 cashReceiptBlocked: 영수증 오더 종류 = 막음 · 일반 종류·일반 탭 = 안 막음', await rp.cashReceiptBlocked(pool, { workKind: 'receipt' }) === true
        && await rp.cashReceiptBlocked(pool, { workKind: 'review', sheetId: 'sheet_other_6a', tabName: OTHER_TAB }) === false);
      void realProbe;
    } finally {
      wk.NOT_READY_WORK_KINDS.splice(0, wk.NOT_READY_WORK_KINDS.length, ...wk2);
    }
  }

  /* ── 4) 화면 계약(정적) ───────────────────────────────────────── */
  console.log('\n4) 화면 계약');
  const oap = F('js/option-alert-prompt.js');
  const roBody = oap.slice(oap.indexOf('function receiptOutHtml(it, i)'), oap.indexOf('function itemHtml(it, i)'));
  t('팝업: receipt_out 은 서버 notice 를 그대로 그리고 [확인했어요](ack)만 둔다(멈추기·다시 열기·1시간 뒤 단추 없음)', roBody.length > 100 && /n\.title \|\| \('🧾 영수증이 모두 사용되었어요 — '/.test(roBody)
    && /data-a="ack"/.test(roBody) && !/data-a="(pause|reopen|snooze|keep|not_soldout)"/.test(roBody) && /if \(it\.kind === 'receipt_out'\) return receiptOutHtml\(it, i\)/.test(oap), roBody.slice(0, 80));
  const wd = F('workdesk.html');
  t('홈 「오늘 확인할 것」: 같은 알림 목록(/api/trackb/option-alerts)을 읽어 receipt_out 만 카드로 그린다(판정 사본 0)', /async function _tckLoadReceiptOut\(session\)[\s\S]{0,400}'\/api\/trackb\/option-alerts'/.test(wd)
    && /a\.kind==='receipt_out'/.test(wd) && /tck-card tck-red/.test(wd) && /_tckReceiptOutAck/.test(wd));
  t('홈 카드 문장도 서버 notice 그대로(화면에 문구 사본 0) · SSE option_alert 에서 같이 다시 읽음', /n\.body\|\|''/.test(wd) && /_tckReceiptOutRefresh/.test(wd) && !/새 참여는 받지 않고 있어요/.test(wd) && !/새 참여는 받지 않고 있어요/.test(oap));
  const idx = F('index.html');
  t('주문취소 창: 서버가 준 사유 목록·영수증용 문구(copy)를 그대로 그린다(종전 문구는 기본값)', /_pcCopy\.title/.test(idx) && /_pcCopy\.warn/.test(idx) && /g\.copy/.test(idx) && /_pcDoneCopy/.test(idx));
  const ir = F('js/index-recruit.js');
  t('공고 수정 창: 연결 오더 계약(receiptSpec)을 종류 복원(_rfApplyWorkKindUi) 전에 받는다', ir.indexOf('json.receiptSpec') > 0 && ir.indexOf('json.receiptSpec') < ir.indexOf('_rfApplyWorkKindUi();', ir.indexOf('json.receiptSpec')));

  console.log(`\n${fail ? '❌' : '✅'} ${pass}개 통과${fail ? ` · ${fail}개 실패(RO6_SOFT)` : ''}`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('❌', e && e.stack || e); process.exit(1); });
