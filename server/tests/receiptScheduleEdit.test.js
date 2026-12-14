/**
 * receiptScheduleEdit.test.js — 영수증리뷰 **참여 일정 접수 뒤 수정**(결정 485 · 사용자 확정 Q5·Q6) — 실제 처리기(PGlite · 저장소 migrations 그대로)
 * 실행: node tests/receiptScheduleEdit.test.js
 *
 *  ① 내일 이후 = 자유(추가·삭제·변경) · 오늘 = 이미 참여한 수 이상으로만(늘리기·새로 추가 허용) · 지난 날 = 고정 — 어기면 409 receipt_schedule_locked(reason·date·taken·사람 문장) · 쓰기 0 · 원본 번호 그대로
 *  ② 일정 키가 없는 저장(옛 인트라넷) = 기존 일정 유지 · 새 창 표시(bidir.receipt_schedule) 없는 연결 오더의 옛 창이 보낸 일정은 무시·보존 · 빈 배열 = 지움(지난 날 있으면 잠금)
 *  ③ 연결 오더(공유 저장)와 종전 길 두 곳이 같은 판정 · 리뷰웹 옛 수정·관리자 수정은 일정을 고치지 못한다(receipt_shape · Q6)
 *  ④ 공유 상태 응답(/intake/source/:id/shared)이 receipt.schedule · schedule_taken · schedule_today 를 싣는다(참여 수를 못 읽으면 칸 없음)
 *  ⑤ 새 오더·원본 수정의 일정 모양 오류는 저장 전 400
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
let pass = 0;
const t = (name, cond, extra) => { if (!cond) assert(cond, name + (extra !== undefined ? ' — ' + JSON.stringify(extra).slice(0, 600) : '')); pass++; console.log('  ✓ ' + name); };
const SERVER = path.join(__dirname, '..');
const S = p => fs.readFileSync(path.join(SERVER, p), 'utf8');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-receipt-sched-edit-secret';
process.env.ORDER_INTAKE_KEY = 'test-intake-key-receipt-sched';
process.env.WORKBOARD_V2_ENABLED = '1';
process.env.REVIEW_INSPECT = '0';
const TEMPLATE = { core: ['번호', '구매일자', '주문번호', '수취인', 'id', '연락처', '주소', '은행', '계좌번호', '예금주', '결제금액', '리뷰', '입금', '비고'] };
const DAY = 86400000;
const kstYmd = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
const NOW = Date.now();
const D = n => kstYmd(NOW + n * DAY);
const T0 = D(0);

async function openDb() {
  const mod = process.env.PGLITE_MODULE || '@electric-sql/pglite';
  const { PGlite } = require(mod);
  const base = path.dirname(require.resolve(mod));
  const ext = n => require(require.resolve('@electric-sql/pglite/contrib/' + n, { paths: [base] }))[n];
  const extensions = {};
  try { extensions.pgcrypto = ext('pgcrypto'); extensions.pg_trgm = ext('pg_trgm'); } catch (_) { /* 아래 확인 */ }
  const db = new PGlite({ extensions });
  const dir = path.join(SERVER, 'migrations');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    try { await db.exec(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { /* PGlite 에서 안 도는 몇 파일 */ }
  }
  return db;
}
function poolOf(db) {
  let chain = Promise.resolve();
  const raw = async (sql, params) => {
    if (global.__sqlLog) global.__sqlLog.push(String(sql));
    if (global.__failOn && global.__failOn.test(String(sql))) { global.__failOn = null; const e = new Error('주입된 실패'); e.code = 'XX999'; throw e; }
    const r = await db.query(sql, params || []);
    return { rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length };
  };
  const connect = async () => {
    let release; const wait = chain; chain = new Promise(r => { release = r; }); await wait;
    return { query: raw, release() { release(); } };
  };
  return { query: raw, connect, on() {}, end: async () => {} };
}
function fakeRes() {
  const res = { statusCode: 200, body: null, headers: {} };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.set = (k, v) => { res.headers[k] = v; return res; };
  res.setHeader = res.set;
  res.send = b => { res.body = b; return res; };
  return res;
}
function handlerOf(router, method, p) {
  const layer = router.stack.find(l => l.route && l.route.path === p && l.route.methods[method]);
  assert(layer, '실제 처리기 경로: ' + method + ' ' + p);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}
const FID = n => `fake_receipt_sch_${String(n).padStart(4, '0')}_abcdefghij`;
const RECEIPTS = (n, from = 1) => Array.from({ length: n }, (_, i) => ({ file_id: FID(from + i) }));

/** 인트라넷이 보내는 영수증 오더 본문(결정 420 계약 · 지시서 4.14 — 구매 칸·날짜 칸 없음) */
function intranetBody({ sid, rev, receipts = RECEIPTS(3), over = {}, placeOver = {}, recOver = {} }) {
  const place = {
    name: '가짜카페 역삼점', url: 'https://m.place.naver.com/restaurant/0000000', option_schema_version: 2, product_mode: 'none', options: [],
    base: { pay: 0, count: receipts.length, daily: 0, review_type_mix: [] },
    receipt: { review_deadline_days: 3, place_address: '서울 가짜구 가짜로 1', receipts, ...recOver },
    ...placeOver,
  };
  return {
    requester_id: 'u-fake-1', requester_username: 'fake-owner', requester_name: '가짜등록자',
    source_review_order_id: sid, source_revision: rev, workboard_schema_version: 2, idempotency_key: `${sid}:${rev}`,
    work_series_id: sid, work_round: 1,
    intranet_advertiser_id: '', intranet_advertiser_name: '', intranet_advertiser_contact: '', intranet_advertiser_business_number: '',
    sales_id: '', quote_id: '', contract_number: '',
    title: '[가짜] 가짜카페 영수증리뷰', ae_name: '가짜등록자', work_manager: '박은비', manager_name: '가짜담당',
    work_kind: 'receipt', recruit_count: receipts.length, review_fee: 5000, pay_amount: 0,
    product_options_json: JSON.stringify([place]), product_url: place.url,
    review_guide: '메뉴 사진 3장', special_notes: '가짜 특이사항', ...over,
  };
}



(async () => {
  console.log('\n▶ 영수증 참여 일정 — 접수 뒤 수정(원본 수정 · 연결 오더 · 종전 길 · 관리자 입구) · 공유 상태 응답\n');
  const wdog = setTimeout(() => { console.error('❌ 시험이 멈췄다'); process.exit(2); }, 280000);
  const wk = require('../src/utils/workKind');
  const RS = require('../src/utils/receiptSchedule');
  const db = await openDb();
  const pool = poolOf(db);
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  const q = (s, p) => pool.query(s, p);
  await q(`INSERT INTO app_settings (key, value) VALUES ('worktable_template', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(TEMPLATE)]);
  for (let i = 1; i <= 40; i++) await q(`INSERT INTO receipt_review_files (file_id, source, mime_type, created_by) VALUES ($1, 'test', 'image/png', 'test') ON CONFLICT DO NOTHING`, [FID(i)]);
  const orders = require('../src/routes/order.routes');
  const intakeH = handlerOf(orders, 'post', '/intake');
  const revisionH = handlerOf(orders, 'put', '/intake/source/:sourceReviewOrderId');
  const sharedH = handlerOf(orders, 'get', '/intake/source/:sourceReviewOrderId/shared');
  const acceptH = orders.handlers.orderAdminAccept;
  const adminEditH = orders.handlers.orderAdminEdit;
  const ADMIN = { name: '가짜관리자', role: 'master', id: 1, username: 'fake-admin' };
  const call = async (h, { body = {}, params = {}, query = {}, headers = {}, admin } = {}) => {
    const res = fakeRes(); let err = null;
    const req = { body, params, query, headers: { 'x-intake-key': process.env.ORDER_INTAKE_KEY, ...headers }, ip: '127.0.0.1', get: () => '', path: '/x', method: 'POST', ...(admin ? { admin, user: admin } : {}) };
    await h(req, res, e => { err = e; });
    if (err) { res.error = err; }
    return res;
  };
  const rowOf = async id => (await q('SELECT * FROM work_orders WHERE id = $1', [id])).rows[0];
  const schedOf = async id => { const r = RS.readScheduleRaw((await rowOf(id)).product_options_json); return r.raw; };
  const snap = async id => {
    const w = await rowOf(id);
    return JSON.stringify({ rev: w.source_revision, ver: String(w.sync_version), po: w.product_options_json, snaps: Number((await q('SELECT COUNT(*) n FROM work_order_shared_snapshots WHERE work_order_id = $1', [id])).rows[0].n) });
  };
  const setSwitch = async mode => {
    await q(`INSERT INTO app_settings (key, value) VALUES ('bidir_sync', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify({ in2rw: mode, push: 'off', campaign_edit: 'on', publish_reconcile: 'off' })]);
    require('../src/utils/bidirSwitch')._resetBidirSwitchCacheForTest();
  };
  wk.NOT_READY_WORK_KINDS.splice(0, wk.NOT_READY_WORK_KINDS.length);
  const sse = require('../src/utils/sse'); const realBroadcast = sse.broadcast; sse.broadcast = (ev, payload, filter) => (realBroadcast ? realBroadcast(ev, payload, filter) : undefined);
  const SCH0 = [{ date: D(-2), count: 3 }, { date: T0, count: 5 }, { date: D(2), count: 4 }];
  try {
    /* ── ⑤ 새 오더 입구: 모양 오류 거절 ── */
    console.log('1) 새 오더 입구 — 일정 모양');
    const bad = await call(intakeH, { body: intranetBody({ sid: 'ro_sch_bad', rev: 1, receipts: RECEIPTS(3), recOver: { schedule: [{ date: T0, count: 0 }] } }) });
    t('★ 건수 0 인 일정으로 새 오더 = 저장 전 400(receipt_schedule_count) · 오더 0', bad.statusCode === 400 && bad.body.code === 'receipt_schedule_count' && (await q(`SELECT 1 FROM work_orders WHERE source_review_order_id = 'ro_sch_bad'`)).rows.length === 0, bad.body);
    const bad2 = await call(intakeH, { body: intranetBody({ sid: 'ro_sch_bad2', rev: 1, receipts: RECEIPTS(3), recOver: { schedule: [{ date: D(3), count: 1 }, { date: D(1), count: 1 }] } }) });
    t('날짜가 이른 순이 아니면 400(receipt_schedule_unsorted)', bad2.statusCode === 400 && bad2.body.code === 'receipt_schedule_unsorted', bad2.body);
    const noSch = await call(intakeH, { body: intranetBody({ sid: 'ro_sch_none', rev: 1, receipts: RECEIPTS(3) }) });
    t('★ [Q4 호환] 일정 없는 영수증 오더는 종전처럼 받는다(옛 인트라넷)', noSch.statusCode < 300 && noSch.body.ok === true, noSch.body);

    /* ── 준비: 일정 있는 오더 · 접수 · 공고 · 양방향 연결 ── */
    console.log('\n2) 준비 — 접수 · 공고 · 양방향 연결(apply)');
    const C = { sid: 'ro_sch_c' };
    const okIn = await call(intakeH, { body: intranetBody({ sid: C.sid, rev: 1, receipts: RECEIPTS(6), recOver: { schedule: SCH0 } }) });
    t('일정(지난 날 포함)이 있는 새 오더 접수 입구 통과 — 서버는 접수 때 과거 날짜를 막지 않는다(인트라넷 몫)', okIn.statusCode < 300, okIn.body);
    C.wo = (await q('SELECT * FROM work_orders WHERE source_review_order_id = $1', [C.sid])).rows[0];
    const acc = await call(acceptH, { body: { id: C.wo.id }, admin: ADMIN });
    C.wo = await rowOf(C.wo.id);
    t('접수(작업표 6줄 · 영수증 묶음 6장) — 일정이 계약 막힘을 만들지 않는다', acc.statusCode === 200 && (await q('SELECT COUNT(*)::int n FROM receipt_pool WHERE work_order_id = $1', [C.wo.id])).rows[0].n === 6, acc.body);
    const campaignRoutes = require('../src/routes/campaign.routes');
    const createH = handlerOf(campaignRoutes, 'post', '/admin/create');
    const cr = await call(createH, { admin: ADMIN, body: {
      title: '가짜카페 역삼점 영수증리뷰', participation_mode: true, status: 'active', work_kind: 'receipt',
      linked_sheet_id: C.wo.linked_tab_sheet_id, linked_tab_name: C.wo.linked_tab_name, linked_tab_gid: C.wo.linked_tab_gid, source_work_order_id: C.wo.id,
      recruit_total: 6, daily_limit: 6, max_slots: 6, hold_ttl_min: 20, review_fee: 5000, window_start: '00:00', window_end: '23:59', close_buffer_min: 0, skip_weekends: false, multi_account_mode: false,
      thumbnail_url: '', review_type: '', review_type_mix: [], delivery_type: '', channel: '네이버', transfer_bank: 'kbank', transfer_memo: '인애드',
      work_detail: { guide: '방문 후 솔직한 리뷰를 남겨 주세요.' },
      options: [{ optKey: '가짜카페 역삼점', productName: '가짜카페 역삼점', unitKind: 'product', payAmount: 0, recruitTotal: 6, dailyLimit: 0, optionUrl: 'https://m.place.naver.com/restaurant/0000000' }] } });
    C.campId = cr.body && (cr.body.id || (cr.body.data && cr.body.data.id));
    await setSwitch('apply');
    const sp = require('../src/services/sharedPatch.service');
    await sp.linkSharedOrder({ workOrderId: C.wo.id, actor: '가짜관리자' });
    await require('../src/services/sharedReconcile.service').reconcileOnPublish({ workOrderId: C.wo.id, campaignId: C.campId, actor: '가짜관리자' });
    t('준비: 공고 발행 · 양방향 연결(on) · 스위치 apply', !!C.campId && (await rowOf(C.wo.id)).bidir_state === 'on', { camp: C.campId });
    // 오늘 3건 참여 + 지난 날(D-2) 3건 참여 — 영수증 표 참여일 + 신청 표(확정)
    const pools = (await q('SELECT id, pool_seq FROM receipt_pool WHERE work_order_id = $1 ORDER BY pool_seq', [C.wo.id])).rows;
    const take = async (poolRow, day, n) => {
      await q(`INSERT INTO campaign_applications (campaign_id, applicant_name, applicant_phone, phone8, owner_phone8, status, expires_at, hold_token, receipt_pool_id, submitted_at)
               VALUES ($1, '가짜시험', $2, $3, $3, 'submitted', NOW(), $4, $5, NOW())`, [C.campId, '0109999' + String(n).padStart(4, '0'), '9999' + String(n).padStart(4, '0'), 'tk' + n, poolRow.id]);
      await q('UPDATE receipt_pool SET joined_date = $2::date WHERE id = $1', [poolRow.id, day]);
    };
    await take(pools[0], D(-2), 1); await take(pools[1], D(-2), 2); await take(pools[2], D(-2), 3);
    await take(pools[3], T0, 4); await take(pools[4], T0, 5); await take(pools[5], T0, 6);
    const snapT = await rpSnap(C.wo.id);
    function rpSnap() { return require('../src/services/receiptPool.service').scheduleSnapshotForWorkOrder(pool, C.wo, new Date(NOW)); }
    t('★ 공유 상태 재료: 일정 그대로 · 서버 한국 오늘 · 참여 수(오늘·지난 날만)', JSON.stringify(snapT.schedule) === JSON.stringify(SCH0) && snapT.schedule_today === T0 && snapT.schedule_taken[T0] === 3 && snapT.schedule_taken[D(-2)] === 3 && !(D(2) in snapT.schedule_taken), snapT);

    const bid = async (flags = {}) => ({ bidir: { inflow: 1, dual_channel: 1, base_sync_version: Number((await rowOf(C.wo.id)).sync_version), money: 1, guide: 1, counts: 1, ...flags } });
    const revC = async (schedule, { flags = { receipt_schedule: 1 }, recOver = {}, over = {} } = {}) => {
      const n = Number((await rowOf(C.wo.id)).source_revision) + 1;
      return call(revisionH, { params: { sourceReviewOrderId: C.sid }, body: intranetBody({ sid: C.sid, rev: n, receipts: RECEIPTS(6), recOver: { ...(schedule === undefined ? {} : { schedule }), ...recOver }, over: { ...(await bid(flags)), ...over } }) });
    };

    /* ── 연결 오더(공유 저장) ── */
    console.log('\n3) 연결 오더 — 공유 저장 길');
    let before = await snap(C.wo.id);
    let r = await revC([{ date: D(-2), count: 4 }, SCH0[1], SCH0[2]]);
    t('★★★ 지난 날 건수 변경 = 409 receipt_schedule_locked · past_date · 날짜 · 사람 문장 · 쓰기 0(번호·버전·스냅숏 그대로)', r.statusCode === 409 && r.body.code === 'receipt_schedule_locked' && r.body.reason === 'past_date' && r.body.date === D(-2)
      && r.body.error === '지난 날은 고칠 수 없어요 — 이미 지난 일정은 그대로 남아요' && (await snap(C.wo.id)) === before, r.body || (r.error && r.error.stack));
    r = await revC([SCH0[0], { date: T0, count: 2 }, SCH0[2]]);
    t('★★★ 오늘 이미 참여한 3건 아래(2)로 줄이기 = 409 below_taken · taken 3 · 「이미 3건이 참여했어요 — 3건 아래로는 줄일 수 없어요」 · 쓰기 0',
      r.statusCode === 409 && r.body.code === 'receipt_schedule_locked' && r.body.reason === 'below_taken' && r.body.taken === 3 && r.body.date === T0
      && r.body.error === '이미 3건이 참여했어요 — 3건 아래로는 줄일 수 없어요' && (await snap(C.wo.id)) === before, r.body || (r.error && r.error.stack));
    const rev0 = Number((await rowOf(C.wo.id)).source_revision);
    r = await revC([SCH0[0], { date: T0, count: 3 }, SCH0[2]]);
    t('★ 오늘을 참여한 수(3)까지 줄이기 = 200(받는다) · 일정 저장 · 원본 번호 +1', r.statusCode === 200 && r.body.ok === true && JSON.stringify((await schedOf(C.wo.id))[1]) === JSON.stringify({ date: T0, count: 3 }) && Number((await rowOf(C.wo.id)).source_revision) === rev0 + 1, r.body || (r.error && r.error.stack));
    r = await revC([SCH0[0], { date: T0, count: 8 }, { date: D(2), count: 1 }, { date: D(5), count: 9 }]);
    const s1 = await schedOf(C.wo.id);
    t('★ 오늘 늘리기(3→8) + 내일 이후 변경·추가(자유) = 200', r.statusCode === 200 && s1.length === 4 && s1[1].count === 8 && s1[2].count === 1 && s1[3].date === D(5), r.body || (r.error && r.error.stack));
    r = await revC([SCH0[0], { date: T0, count: 8 }]);
    t('내일 이후 일정 삭제(자유) = 200', r.statusCode === 200 && (await schedOf(C.wo.id)).length === 2, r.body || (r.error && r.error.stack));
    const wBefore = await rowOf(C.wo.id);
    r = await revC(undefined, { recOver: { place_address: '서울 가짜구 새주소 9' } });
    t('★★ 일정 키가 없는 저장(일정을 모르는 옛 인트라넷) = 기존 일정 유지(지우지 않는다) · 다른 칸(매장 주소)은 그대로 반영', r.statusCode === 200 && JSON.stringify(await schedOf(C.wo.id)) === JSON.stringify([SCH0[0], { date: T0, count: 8 }])
      && /새주소 9/.test((await rowOf(C.wo.id)).product_options_json) && Number((await rowOf(C.wo.id)).source_revision) === Number(wBefore.source_revision) + 1, r.body || (r.error && r.error.stack));
    const keep = JSON.stringify(await schedOf(C.wo.id));
    r = await revC([SCH0[0], { date: T0, count: 8 }, { date: D(3), count: 99 }], { flags: {} });
    t('★★ 새 창 표시(bidir.receipt_schedule)가 없는 옛 창이 일정을 보내도 무시하고 보존한다(낡은 사본이 일정을 되돌리지 않는다) · 저장은 200', r.statusCode === 200 && JSON.stringify(await schedOf(C.wo.id)) === keep, r.body || (r.error && r.error.stack));
    before = await snap(C.wo.id);
    r = await revC([]);
    t('★ 빈 배열(지움)이어도 지난 날이 있으면 잠금(past_date) · 쓰기 0', r.statusCode === 409 && r.body.reason === 'past_date' && (await snap(C.wo.id)) === before, r.body || (r.error && r.error.stack));
    r = await revC([SCH0[0], { date: T0, count: 8 }, { date: D(1), count: 2 }], { recOver: { 모르는키: 1 } });
    t('일정을 고칠 수 있어도 일정 밖 모르는 키는 여전히 잠금(receipt_source_locked · 넓히지 않는다)', r.statusCode === 409 && r.body.code === 'receipt_source_locked', r.body || (r.error && r.error.stack));
    r = await revC([SCH0[0], { date: T0, count: 8 }, { date: D(1), count: 0 }]);
    t('일정 모양 오류(건수 0)는 저장 전 400', r.statusCode === 400 && r.body.code === 'receipt_schedule_count', r.body);

    /* ── 공유 상태 응답 ── */
    console.log('\n4) 공유 상태 응답(/intake/source/:id/shared)');
    const sh = await call(sharedH, { params: { sourceReviewOrderId: C.sid } });
    t('★ 응답에 receipt.schedule(그대로) · schedule_taken(오늘·지난 날만) · schedule_today(서버 한국 오늘)', sh.statusCode === 200 && sh.body.receipt && JSON.stringify(sh.body.receipt.schedule) === JSON.stringify(await schedOf(C.wo.id))
      && sh.body.receipt.schedule_today === T0 && sh.body.receipt.schedule_taken[T0] === 3 && sh.body.receipt.schedule_taken[D(-2)] === 3 && sh.body.capabilities.receipt_schedule === true, sh.body);
    t('영수증 상태(receipt_status)는 종전 그대로', Array.isArray(sh.body.receipt_status) && sh.body.receipt_status.length === 6);
    global.__failOn = /p\.joined_date <= \$2::date/;   // 날짜별 참여 수 조회 한 번만 실패시킨다
    const sh2 = await call(sharedH, { params: { sourceReviewOrderId: C.sid } });
    global.__failOn = null;
    t('★ 참여 수를 못 읽으면 taken·today 칸을 싣지 않는다(모른다를 0 으로 꾸미지 않음) · 일정은 그대로', sh2.statusCode === 200 && sh2.body.receipt && Array.isArray(sh2.body.receipt.schedule) && !('schedule_taken' in sh2.body.receipt) && !('schedule_today' in sh2.body.receipt), sh2.body.receipt);

    /* ── 리뷰웹 다른 입구는 일정을 고치지 못한다(Q6) ── */
    console.log('\n5) 리뷰웹 다른 입구 — 일정을 고치지 못한다(Q6)');
    const w5 = await rowOf(C.wo.id);
    const po = JSON.parse(w5.product_options_json); po[0].receipt.schedule = [{ date: D(7), count: 9 }];
    before = await snap(C.wo.id);
    const ae = await call(adminEditH, { admin: ADMIN, body: { id: C.wo.id, product_options_json: JSON.stringify(po) } });
    t('★★ 관리자 오더 수정(옛 수정 창)에서 일정을 바꾸려 하면 receipt_source_locked(일정 = 참여 일정 이름표) · 쓰기 0', ae.statusCode === 409 && ae.body.code === 'receipt_source_locked' && (await snap(C.wo.id)) === before, ae.body || (ae.error && ae.error.stack));
    const po2 = JSON.parse(w5.product_options_json); po2[0].receipt.place_address = '관리자가 고친 주소';
    const ae2 = await call(adminEditH, { admin: ADMIN, body: { id: C.wo.id, product_options_json: JSON.stringify(po2) } });
    t('같은 일정으로 글 칸(매장 주소)만 고치는 관리자 저장은 종전처럼 통과(일정이 안 바뀌면 막지 않는다)', ae2.statusCode === 200 || (ae2.statusCode === 409 && ae2.body.code !== 'receipt_source_locked'), ae2.body || (ae2.error && ae2.error.stack));
    t('정적: 일정 옵트인은 원본 수정 입구와 공유 저장(인트라넷 출처) 둘뿐 — 관리자 영수증 입구·옛 수정은 opts.schedule 을 넘기지 않는다', (S('src/routes/order.routes.js').match(/schedule: _sched/g) || []).length === 2
      && (S('src/services/sharedPatch.service.js').match(/schedule: schedOpts/g) || []).length === 2 && !/schedule:/.test((S('src/routes/order.routes.js').match(/_handlers\.orderAdminReceiptEdit[\s\S]*?_handlers\.orderAdminEdit/) || [''])[0].replace(/receipt\.schedule|schedule 를|일정/g, '')));

    /* ── 종전 길(연결 안 된 오더) ── */
    console.log('\n6) 종전 길 — 연결 안 된 오더(같은 판정 · 잠근 뒤 재확인 훅)');
    await setSwitch('off');
    const N = { sid: 'ro_sch_n' };
    await call(intakeH, { body: intranetBody({ sid: N.sid, rev: 1, receipts: RECEIPTS(6, 11), recOver: { schedule: SCH0 } }) });
    N.wo = (await q('SELECT * FROM work_orders WHERE source_review_order_id = $1', [N.sid])).rows[0];
    await call(acceptH, { body: { id: N.wo.id }, admin: ADMIN });
    N.wo = await rowOf(N.wo.id);
    const np = (await q('SELECT id FROM receipt_pool WHERE work_order_id = $1 ORDER BY pool_seq', [N.wo.id])).rows;
    // 지난 날 1건 · 오늘 2건 참여(신청 없이 영수증 표만으로는 「살아 있는」 판정이 안 되므로 신청을 함께 둔다)
    await q(`INSERT INTO recruit_campaigns (id, title, status, participation_mode, linked_sheet_id, linked_tab_name, linked_tab_gid, work_kind, recruit_total, daily_limit, hold_ttl_min, multi_account_mode, review_fee)
             VALUES ('camp_sch_n', '종전길', 'active', TRUE, $1, $2, $3, 'receipt', 6, 6, 20, FALSE, 5000)`, [N.wo.linked_tab_sheet_id, N.wo.linked_tab_name, N.wo.linked_tab_gid]);
    for (const [i, day] of [[0, D(-2)], [1, T0], [2, T0]]) {
      await q(`INSERT INTO campaign_applications (campaign_id, applicant_name, applicant_phone, phone8, owner_phone8, status, expires_at, hold_token, receipt_pool_id, submitted_at)
               VALUES ('camp_sch_n', '가짜시험', $1, $2, $2, 'submitted', NOW(), $3, $4, NOW())`, ['0108888' + String(i).padStart(4, '0'), '8888' + String(i).padStart(4, '0'), 'nk' + i, np[i].id]);
      await q('UPDATE receipt_pool SET joined_date = $2::date WHERE id = $1', [np[i].id, day]);
    }
    const revN = async (schedule, { recOver = {}, over = {} } = {}) => {
      const n = Number((await rowOf(N.wo.id)).source_revision) + 1;
      return call(revisionH, { params: { sourceReviewOrderId: N.sid }, body: intranetBody({ sid: N.sid, rev: n, receipts: RECEIPTS(6, 11), recOver: { ...(schedule === undefined ? {} : { schedule }), ...recOver }, over }) });
    };
    before = await snap(N.wo.id);
    r = await revN([{ date: D(-2), count: 9 }, SCH0[1], SCH0[2]]);
    t('★ [종전 길] 지난 날 변경 = 409 receipt_schedule_locked(past_date) · 쓰기 0', r.statusCode === 409 && r.body.code === 'receipt_schedule_locked' && r.body.reason === 'past_date' && (await snap(N.wo.id)) === before, r.body || (r.error && r.error.stack));
    r = await revN([SCH0[0], { date: T0, count: 1 }, SCH0[2]]);
    t('★ [종전 길] 오늘 참여 2건 아래(1) = 409 below_taken · taken 2', r.statusCode === 409 && r.body.reason === 'below_taken' && r.body.taken === 2 && (await snap(N.wo.id)) === before, r.body || (r.error && r.error.stack));
    r = await revN([SCH0[0], { date: T0, count: 2 }, { date: D(4), count: 7 }]);
    t('★ [종전 길] 오늘 2 · 내일 이후 변경 = 200 · 저장(잠근 뒤 재확인 훅 통과)', r.statusCode === 200 && (await schedOf(N.wo.id)).length === 3 && (await schedOf(N.wo.id))[2].date === D(4), r.body || (r.error && r.error.stack));
    r = await revN(undefined, { recOver: { place_address: '다른 주소' } });
    t('★ [종전 길] 일정 키 없음 = 기존 일정 유지', r.statusCode === 200 && (await schedOf(N.wo.id)).length === 3, r.body || (r.error && r.error.stack));
    // 잠근 뒤 재확인: 미리 읽기 이후 참여가 늘어난 경우(경합) — 미리 읽기가 통과해도 훅이 잠금 안에서 다시 읽고 거절한다
    const rpsMod = require('../src/services/receiptPool.service');
    const realLocked = rpsMod.lockedScheduleTakenInTx;
    let hookCalled = 0;
    rpsMod.lockedScheduleTakenInTx = async (client, o) => { hookCalled++; const out = await realLocked(client, o); out.takenByDate[out.today] = 99; return out; };   // 미리 읽은 뒤 참여가 폭증한 상황을 흉내
    before = await snap(N.wo.id);
    r = await revN([SCH0[0], { date: T0, count: 5 }, { date: D(4), count: 7 }]);
    rpsMod.lockedScheduleTakenInTx = realLocked;
    t('★★★ [경합] 미리 읽을 땐 통과였어도(오늘 2 → 5 로 늘리기) 잠근 뒤 다시 읽은 참여 수(99)로 거절 — 훅이 실제로 돌았다 · 쓰기 0', hookCalled === 1 && r.statusCode === 409 && r.body.reason === 'below_taken' && r.body.taken === 99 && (await snap(N.wo.id)) === before, { hookCalled, body: r.body });
    rpsMod.lockedScheduleTakenInTx = async () => { throw new Error('x'); };
    r = await revN([SCH0[0], { date: T0, count: 6 }, { date: D(4), count: 7 }]);
    rpsMod.lockedScheduleTakenInTx = realLocked;
    t('★ [fail-closed] 잠근 뒤 참여 수를 못 읽으면 일정 변경을 통째로 거절(409 unreadable) · 쓰기 0', r.statusCode === 409 && r.body.code === 'receipt_schedule_locked' && r.body.reason === 'unreadable' && (await snap(N.wo.id)) === before, r.body || (r.error && r.error.stack));

    console.log(`\n✅ 영수증 참여 일정 접수 뒤 수정 ${pass}건 통과`);
  } finally {
    wk.NOT_READY_WORK_KINDS.length = 0; Object.assign(wk.NOT_READY_WORK_KINDS, []);
    sse.broadcast = realBroadcast;
    clearTimeout(wdog);
  }
})().catch(e => { console.error('\n❌ 실패:', e && e.stack || e); process.exit(1); });
