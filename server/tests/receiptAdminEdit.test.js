/**
 * 결정 459 — 관리자 공고 수정 창에서 영수증 붙이기·빼기(`POST /api/campaign/admin/:id/receipts`) + 인트라넷이 영수증 목록을 따라가는 짝(새 창 표시 `bidir.receipts` 검사).
 *  ① 어긋남 재현(RED) — 관리자가 붙인 뒤 옛 창의 원본 수정이 붙인 영수증을 조용히 빼지 않는다(스위치 on: receipt_window_outdated 409 · 쓰기 0)
 *  ② 스위치 off = 종전 동작 100% (관리자 입구 닫힘 · 인트라넷발 영수증 저장 종전 그대로)
 *  ③ 관리자 붙이기·빼기 — 한 실행부(444)를 공유 저장(origin rw_admin) 안에서 · 원본 번호 불변 · 응답에 파일 번호 0
 *  ④ 막힘 — 연결 off · observe · push off · 비상정지 · 인트라넷 원본 없음 · 간 영수증 · 한 번 뺀 사진 · 전부 빼기 · 권한(직원 403 · 무인증 401)
 *  ⑤ 멱등 재전송 · 잠금 순서 · 썸네일 입구(번호로 가리킴 · no-store · 목록 밖 404)
 * RAE_SOFT=1 이면 실패해도 끝까지 돌려 모은다(RED 기록용).
 */
'use strict';
const assert = require('assert');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');

const SOFT = process.env.RAE_SOFT === '1';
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
const S = p => fs.readFileSync(path.join(SERVER, p), 'utf8');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-receipt-admin-edit-secret';
process.env.ORDER_INTAKE_KEY = 'test-intake-key-receipt-admin-edit';
process.env.WORKBOARD_V2_ENABLED = '1';
process.env.REVIEW_INSPECT = '0';
const TEMPLATE = { core: ['번호', '구매일자', '주문번호', '수취인', 'id', '연락처', '주소', '은행', '계좌번호', '예금주', '결제금액', '리뷰', '입금', '비고'] };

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
const FID = n => `fake_receipt_rae_${String(n).padStart(4, '0')}_abcdefghij`;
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
  console.log('\n▶ 결정 459 — 관리자 공고 수정 창 영수증 붙이기·빼기 + 인트라넷 새 창 표시 검사\n');
  const wdog = setTimeout(() => { console.error('❌ 시험이 멈췄다'); process.exit(2); }, 280000);
  const wk = require('../src/utils/workKind');
  const shipped = wk.NOT_READY_WORK_KINDS.slice();
  const db = await openDb();
  const pool = poolOf(db);
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  const q = (s, p) => pool.query(s, p);
  await q(`INSERT INTO app_settings (key, value) VALUES ('worktable_template', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(TEMPLATE)]);
  for (let i = 1; i <= 80; i++) await q(`INSERT INTO receipt_review_files (file_id, source, mime_type, created_by) VALUES ($1, 'test', 'image/png', 'test') ON CONFLICT DO NOTHING`, [FID(i)]);
  const orders = require('../src/routes/order.routes');
  const intakeH = handlerOf(orders, 'post', '/intake');
  const revisionH = handlerOf(orders, 'put', '/intake/source/:sourceReviewOrderId');
  const acceptH = orders.handlers.orderAdminAccept;
  const adminEditH = orders.handlers.orderAdminEdit;
  const receiptEditH = orders.handlers.orderAdminReceiptEdit;
  const ADMIN = { name: '가짜관리자', role: 'master', id: 1, username: 'fake-admin' };
  const call = async (h, { body = {}, params = {}, query = {}, headers = {}, admin, intake = true } = {}) => {
    const res = fakeRes(); let err = null;
    const req = { body, params, query, headers: { ...(intake ? { 'x-intake-key': process.env.ORDER_INTAKE_KEY } : {}), ...headers }, ip: '127.0.0.1', get: () => '', path: '/x', method: 'POST', ...(admin ? { admin, user: admin } : {}) };
    await h(req, res, e => { err = e; });
    if (err) { res.error = err; }
    return res;
  };
  const rowOf = async id => (await q('SELECT * FROM work_orders WHERE id = $1', [id])).rows[0];
  const poolRows = async id => (await q('SELECT id, pool_seq, seq, file_id, status FROM receipt_pool WHERE work_order_id = $1 ORDER BY pool_seq', [id])).rows;
  const liveRows = async w => (await q(`SELECT seq, row_json FROM campaign_participants WHERE sheet_id = $1 AND tab_name = $2 AND deleted_at IS NULL AND active = TRUE ORDER BY seq`, [w.linked_tab_sheet_id, w.linked_tab_name])).rows;
  const campTotal = async cid => Number((await q('SELECT recruit_total FROM recruit_campaigns WHERE id = $1', [cid])).rows[0].recruit_total);
  const snapCount = async id => Number((await q('SELECT COUNT(*) n FROM work_order_shared_snapshots WHERE work_order_id = $1', [id])).rows[0].n);
  const snap = async id => {
    const w = await rowOf(id);
    const tab = (await q(`SELECT seq, row_json, deleted_at IS NOT NULL AS gone FROM campaign_participants WHERE sheet_id = $1 AND tab_name = $2 ORDER BY seq`, [w.linked_tab_sheet_id, w.linked_tab_name])).rows;
    return JSON.stringify({ rev: w.source_revision, ver: String(w.sync_version), rc: w.recruit_count, po: w.product_options_json, tab, pl: await poolRows(id), snaps: await snapCount(id), camp: await campTotal(w.linked_campaign_id) });
  };
  const invariant = async id => {
    const w = await rowOf(id); const pl = await poolRows(id);
    const live = pl.filter(x => x.status !== 'cancelled').length;
    const listN = JSON.parse(w.product_options_json)[0].receipt.receipts.length;
    const ct = await campTotal(w.linked_campaign_id);
    const rows = (await liveRows(w)).length;
    return { ok: Number(w.recruit_count) === live && listN === live && ct === live && rows === live, rc: Number(w.recruit_count), live, listN, camp: ct, rows };
  };
  const setSw = async (o = {}) => {
    await q(`INSERT INTO app_settings (key, value) VALUES ('bidir_sync', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify({ in2rw: 'apply', push: 'on', campaign_edit: 'on', publish_reconcile: 'off', receipt_admin_edit: 'on', ...o })]);
    require('../src/utils/bidirSwitch')._resetBidirSwitchCacheForTest();
  };
  const idsOf = w => JSON.parse(w.product_options_json)[0].receipt.receipts.map(x => x.file_id);
  const hasFileId = o => /fake_receipt_rae_/.test(JSON.stringify(o));

  wk.NOT_READY_WORK_KINDS.splice(0, wk.NOT_READY_WORK_KINDS.length);
  const sse = require('../src/utils/sse');
  const realBroadcast = sse.broadcast; sse.broadcast = () => undefined;
  const rpSvc = require('../src/services/receiptPool.service');
  try {
    console.log('0) 준비 — 영수증 3장 접수 · 공고 발행 · 양방향 연결(on · apply · push on · 새 스위치 on)');
    const C = { sid: 'ro_rc_rae_c' };
    await call(intakeH, { body: intranetBody({ sid: C.sid, rev: 1, receipts: RECEIPTS(3, 41) }) });
    C.wo = (await q('SELECT * FROM work_orders WHERE source_review_order_id = $1', [C.sid])).rows[0];
    await call(acceptH, { body: { id: C.wo.id }, admin: ADMIN });
    C.wo = await rowOf(C.wo.id);
    const campaignRoutes = require('../src/routes/campaign.routes');
    const createH = handlerOf(campaignRoutes, 'post', '/admin/create');
    const cr = await call(createH, { admin: ADMIN, body: {
      title: '가짜카페 역삼점 영수증리뷰', participation_mode: true, status: 'active', work_kind: 'receipt',
      linked_sheet_id: C.wo.linked_tab_sheet_id, linked_tab_name: C.wo.linked_tab_name, linked_tab_gid: C.wo.linked_tab_gid, source_work_order_id: C.wo.id,
      recruit_total: 3, daily_limit: 3, max_slots: 3, hold_ttl_min: 20, review_fee: 5000, window_start: '00:00', window_end: '23:59', close_buffer_min: 0, skip_weekends: false, multi_account_mode: false,
      thumbnail_url: '', review_type: '', review_type_mix: [], delivery_type: '', channel: '네이버', transfer_bank: 'kbank', transfer_memo: '인애드',
      work_detail: { guide: '방문 후 솔직한 리뷰를 남겨 주세요.' },
      options: [{ optKey: '가짜카페 역삼점', productName: '가짜카페 역삼점', unitKind: 'product', payAmount: 0, recruitTotal: 3, dailyLimit: 0, optionUrl: 'https://m.place.naver.com/restaurant/0000000' }] } });
    C.campId = cr.body && (cr.body.id || (cr.body.data && cr.body.data.id));
    await setSw();
    const sp = require('../src/services/sharedPatch.service');
    await sp.linkSharedOrder({ workOrderId: C.wo.id, actor: '가짜관리자' });
    await require('../src/services/sharedReconcile.service').reconcileOnPublish({ workOrderId: C.wo.id, campaignId: C.campId, actor: '가짜관리자' });
    const w0 = await rowOf(C.wo.id);
    t('준비: 공고 · 양방향 연결(on) · 불변식(3장)', !!C.campId && w0.bidir_state === 'on' && (await invariant(C.wo.id)).ok, { camp: C.campId, st: w0.bidir_state });
    const admin = async (b, o = {}) => call(receiptEditH, { params: { id: C.campId }, body: b, admin: o.admin || ADMIN, intake: false });
    const baseV = async () => Number((await rowOf(C.wo.id)).sync_version);
    const bidirOf = async (flags = {}) => ({ bidir: { inflow: 1, dual_channel: 1, base_sync_version: await baseV(), money: 1, guide: 1, counts: 1, ...flags } });
    const revC = async (n, receipts, { flags, over = {}, recOver } = {}) => call(revisionH, { params: { sourceReviewOrderId: C.sid }, body: intranetBody({ sid: C.sid, rev: n, receipts, recOver, over: { ...(await bidirOf(flags)), ...over } }) });
    const srev = async () => Number((await rowOf(C.wo.id)).source_revision);
    const fl = ids => ids.map(file_id => ({ file_id }));

    /* ── 0') 관리자 반영 전 — 같은 재현(이 기능과 무관한 기존 상태인지 가르는 대조) ── */
    const REAL = { weekends: 1, structure: 1, rename: 1, reviewtype: 1, delivery: 1, mode: 1, receipts: 1 };
    const curRecs = async () => JSON.parse((await rowOf(C.wo.id)).product_options_json)[0].receipt.receipts;
    const probe14 = async tag => {
      for (const [label, sw14] of [['스위치 코드 기본값(campaign_edit off · publish_reconcile off)', { campaign_edit: 'off', publish_reconcile: 'off' }], ['campaign_edit on', { campaign_edit: 'on', publish_reconcile: 'off' }]]) {
        await setSw(sw14);
        const cr14 = await curRecs(); const srcRev14 = await srev();
        const wk0 = await q(`SELECT skip_weekends FROM work_orders WHERE id = $1`, [C.wo.id]);
        const r14 = await revC(srcRev14 + 1, cr14, { flags: REAL, recOver: { place_address: `서울 가짜구 가짜로 14 (${tag} · ${label})` } });
        t(`★★★ [운영 재현 ①] ${tag} — 인트라넷 원본 수정(주소만) · ${label} → 200 · 「주말 제외」 칸이 막히지 않는다`, r14.statusCode === 200 && r14.body && r14.body.ok !== false && !/주말 제외/.test(JSON.stringify(r14.body)), { status: r14.statusCode, body: JSON.stringify(r14.body).slice(0, 300), wo_skip: wk0.rows[0] });
      }
      await setSw();
    };
    await probe14('관리자 반영 전');

    const runChain = async (method, p, { token, params = {}, query = {}, body = {}, router = campaignRoutes, baseUrl = '/api/campaign' } = {}) => {
      const layer = router.stack.find(l => l.route && l.route.path === p && l.route.methods[method]);
      assert(layer, '라우트: ' + method + ' ' + p);
      const res = fakeRes(); const req = { body, params, query, headers: token ? { authorization: 'Bearer ' + token } : {}, ip: '127.0.0.1', baseUrl, path: p, get: () => '', method: method.toUpperCase() };
      const hs = layer.route.stack.map(s => s.handle);
      let i = 0;
      await new Promise(resolve => {
        const next = e => { if (e) { res.error = e; return resolve(); } const h = hs[i++]; if (!h) return resolve(); Promise.resolve(h(req, res, next)).then(() => {}, err => { res.error = err; resolve(); }); };
        setTimeout(resolve, 20000);
        const origJson = res.json; res.json = b => { origJson(b); resolve(); return res; };
        const origSend = res.send; res.send = b => { origSend(b); resolve(); return res; };
        next();
      });
      return res;
    };
    const tok = role => jwt.sign({ name: '가짜' + role, role, id: 7 }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const detail = async () => runChain('get', '/admin/:id', { token: tok('admin'), params: { id: C.campId } });
    /* ── 1) 상세 응답 재료 ── */
    console.log('\n1) 공고 상세 — 영수증 칸 재료(items · admin_edit)');
    const det = await detail();
    const rs = det.body && det.body.receiptSpec;
    t('★ receiptSpec.items = [{no, taken}] 번호 순 · 파일 번호 0', rs && Array.isArray(rs.items) && rs.items.length === 3 && rs.items.map(x => x.no).join() === '1,2,3' && rs.items.every(x => x.taken === false && Object.keys(x).sort().join() === 'no,taken') && !hasFileId(det.body.receiptSpec), rs);
    t('★ receiptSpec.admin_edit = {ok:true}(스위치 on · 연결 on · apply · push on)', rs && rs.admin_edit && rs.admin_edit.ok === true, rs && rs.admin_edit);

    /* ── 2) 관리자 붙이기 ── */
    console.log('\n2) 관리자 붙이기 — 한 실행부(444)를 공유 저장(rw_admin) 안에서');
    const v0 = await baseV(), sn0 = await snapCount(C.wo.id), rev0 = await srev();
    const ap = await admin({ append: fl([FID(51), FID(52)]), base_sync_version: v0, op_id: 'rae-op-1' });
    t('★★★ [RED→GREEN] 관리자가 영수증 2장을 붙이면 200', ap.statusCode === 200 && ap.body && ap.body.ok === true && !ap.error, ap.body || (ap.error && ap.error.stack));
    const w1 = await rowOf(C.wo.id);
    t('  오더 5 · 공고 5 · 묶음 5 · 작업표 5 (불변식)', (await invariant(C.wo.id)).ok && Number(w1.recruit_count) === 5 && (await poolRows(C.wo.id)).length === 5, await invariant(C.wo.id));
    t('★★ 인트라넷 원본 번호(source_revision)는 안 오른다 · 공유 버전·스냅숏은 오른다(+1)', Number(w1.source_revision) === rev0 && Number(w1.sync_version) > v0 && (await snapCount(C.wo.id)) === sn0 + 1, { rev0, rev1: w1.source_revision });
    const lastSnap = (await q('SELECT state, origin FROM work_order_shared_snapshots WHERE work_order_id = $1 ORDER BY sync_version DESC LIMIT 1', [C.wo.id])).rows[0];
    t('  마지막 스냅숏: origin rw_admin · 영수증 5장', lastSnap.origin === 'rw_admin' && JSON.parse(lastSnap.state.product_options_json)[0].receipt.receipts.length === 5, lastSnap.origin);
    t('★ 응답: 안내 문구 · 총원 5 · items 5개 · 파일 번호 0', /영수증 2장을 더 붙였습니다/.test(ap.body.notice || '') && ap.body.total === 5 && ap.body.items.length === 5 && !hasFileId(ap.body) && !('data' in ap.body), ap.body);
    const ob = (await q(`SELECT COUNT(*) n FROM shared_sync_outbox WHERE work_order_id = $1 AND sync_version = $2`, [C.wo.id, Number(w1.sync_version)])).rows[0];
    t('★ 인트라넷으로 보낼 거리(발송함)가 쌓인다(push on)', Number(ob.n) >= 1, ob);
    const lv = await liveRows(w1);
    t('  덧붙인 작업표 줄 4번·5번', lv.length === 5 && lv[3].row_json['영수증'] === '4번' && lv[4].row_json['영수증'] === '5번', lv.map(r => r.row_json['영수증']));

    /* ── 3) 멱등 재전송 · 거절(쓰기 0) ── */
    console.log('\n3) 재전송 · 거절');
    const bSame = await snap(C.wo.id);
    const again = await admin({ append: fl([FID(51), FID(52)]), op_id: 'rae-op-1' });
    t('★★ [멱등] 같은 요청 재전송 = 200 noop · 아무것도 안 바뀐다', again.statusCode === 200 && again.body.noop === true && (await snap(C.wo.id)) === bSame, again.body);
    const stale = await admin({ append: fl([FID(53)]), base_sync_version: v0 });
    t('★ 화면이 연 뒤 다른 저장이 있었으면(기준 버전 낡음) 409 receipt_base_stale · 쓰기 0', stale.statusCode === 409 && stale.body.code === 'receipt_base_stale' && (await snap(C.wo.id)) === bSame, stale.body);
    const reject = async (name, body, code, status = 409) => {
      const r = await admin(body);
      t(name, r.statusCode === status && r.body && r.body.ok === false && r.body.code === code && (await snap(C.wo.id)) === bSame && !hasFileId(r.body), r.body);
    };
    await reject('전부 빼기 = 409 receipt_no_files', { remove: [1, 2, 3, 4, 5] }, 'receipt_no_files');
    await reject('없는 번호 빼기 = 409 receipt_no_unknown', { remove: [99] }, 'receipt_no_unknown');
    await reject('올리지 않은 사진(비공개 목록 밖) = 409 receipt_file_unregistered', { append: fl([FID(900)]) }, 'receipt_file_unregistered');
    await reject('같은 사진 두 번 = 409 receipt_file_duplicate', { append: fl([FID(60), FID(60)]) }, 'receipt_file_duplicate');
    await reject('사진 번호 모양이 틀림 = 400 receipt_file_invalid', { append: [{ file_id: 'x' }] }, 'receipt_file_invalid', 400);
    await reject('빈 요청 = 400 receipt_bad_request', {}, 'receipt_bad_request', 400);
    await reject('한 번에 101장 = 400', { append: fl(Array.from({ length: 101 }, (_, i) => FID(100 + i))) }, 'receipt_too_many_append', 400);
    await reject('★ 번호가 아닌 값(파일 번호를 번호 자리에) = 400', { remove: [FID(51)] }, 'receipt_bad_request', 400);

    /* ── 4) 어긋남 재현(RED) — 관리자 붙임 뒤 인트라넷 원본 수정 ── */
    console.log('\n4) ★★★ 어긋남 재현 — 관리자가 붙인 뒤 인트라넷에서 원본 수정');
    const stale3 = fl([FID(41), FID(42), FID(43)]);
    const b4 = await snap(C.wo.id);
    const outdated = await revC(rev0 + 1, stale3, { over: { special_notes: '옛 창이 보낸 저장' } });   // 새 창 표시(bidir.receipts) 없음 = 옛 창
    t('★★★ [RED→GREEN] 새 창 표시 없는 옛 창이 3장 목록으로 저장 → 409 receipt_window_outdated · 관리자가 붙인 2장이 조용히 빠지지 않는다(쓰기 0)', outdated.statusCode === 409 && outdated.body.code === 'receipt_window_outdated' && (await snap(C.wo.id)) === b4 && /새로고침/.test(outdated.body.error), outdated.body);
    const fresh5 = await revC(rev0 + 1, fl(idsOf(await rowOf(C.wo.id))), { flags: { receipts: 1 }, over: { special_notes: '새 창이 보낸 저장', receipt_note: undefined } });
    t('★★★ 새 창(bidir.receipts=1)이 영수증 5장을 따라온 목록으로 원본 수정(주소·글 칸만) → 200 · 5장 그대로', fresh5.statusCode === 200 && (await invariant(C.wo.id)).ok && (await poolRows(C.wo.id)).length === 5 && Number(await srev()) === rev0 + 1, fresh5.body || (fresh5.error && fresh5.error.stack));
    const staleFresh = await revC(rev0 + 2, stale3, { flags: { receipts: 1, base_sync_version: v0 } });
    // 새 창이지만 열기 전 기준(관리자 붙이기 전 버전)으로 저장 = 3방향 판정이 막는다
    t('  새 창이어도 붙이기 전 기준으로 3장을 보내면 막힌다(쓰기 0 · 5장 그대로)', staleFresh.statusCode === 409 && (await invariant(C.wo.id)).ok && (await poolRows(C.wo.id)).length === 5, staleFresh.body);
    const textOnly = await revC(rev0 + 2, fl(idsOf(await rowOf(C.wo.id))), { over: { special_notes: '글 칸만(표시 없는 창)' } });
    t('★ 영수증 변경이 없는 저장(표시 없는 창의 글 칸만 수정)은 영향 0 = 200', textOnly.statusCode === 200 && (await rowOf(C.wo.id)).special_notes === '글 칸만(표시 없는 창)', textOnly.body);

    /* ── 5) 빼기 · 섞기 · 간 영수증 · 한 번 뺀 사진 ── */
    console.log('\n5) 빼기 · 간 영수증 · 한 번 뺀 사진');
    const rm = await admin({ remove: [4] });
    t('★★ 안 간 영수증(4번) 빼기 = 200 · 묶음 cancelled · 모집 4 · 불변식', rm.statusCode === 200 && rm.body.ok && (await invariant(C.wo.id)).ok && (await poolRows(C.wo.id)).find(x => x.pool_seq === 4).status === 'cancelled' && Number((await rowOf(C.wo.id)).recruit_count) === 4 && /영수증 1장을 뺐습니다/.test(rm.body.notice), rm.body);
    t('  items 에서 4번이 빠지고 번호는 1,2,3,5', rm.body.items.map(x => x.no).join() === '1,2,3,5', rm.body.items);
    const bRm = await snap(C.wo.id);
    await reject2(await admin({ append: fl([FID(51)]) }), 'receipt_file_removed_before');
    function reject2(r, code) { return Promise.resolve(r).then(async res => t('★★ 한 번 뺀(또는 이미 쓴) 사진을 다시 붙이기 = 409 ' + code + ' · 쓰기 0', res.statusCode === 409 && res.body.code === code && (await snap(C.wo.id)) === bRm, res.body)); }
    const mix = await admin({ append: fl([FID(53)]), remove: [5] });
    t('★★ [D7] 빼기 + 붙이기를 한 요청에 = 200 · 번호는 취소분까지 센 최댓값 + 1(6번)', mix.statusCode === 200 && (await invariant(C.wo.id)).ok && (await poolRows(C.wo.id)).map(x => x.pool_seq).join() === '1,2,3,4,5,6', mix.body);
    await q(`INSERT INTO recruit_campaigns (id, title, status, participation_mode, linked_sheet_id, linked_tab_name, linked_tab_gid, work_kind, recruit_total, daily_limit, hold_ttl_min, multi_account_mode, review_fee, manager)
             VALUES ('camp_rae_dummy', '더미', 'draft', TRUE, 'sheet_dummy_rae', 'tab_dummy', 'gid_d', 'receipt', 1, 1, 20, FALSE, 5000, '망고') ON CONFLICT DO NOTHING`);
    const bindTo = async (poolSeq, p8) => {
      const row = (await poolRows(C.wo.id)).find(x => x.pool_seq === poolSeq);
      await q(`INSERT INTO campaign_applications (campaign_id, applicant_name, applicant_phone, phone8, owner_phone8, status, expires_at, hold_token, submitted_at, receipt_pool_id)
        VALUES ($1, $2, $3, $4, $4, 'submitted', NOW() + interval '20 minutes', $5, NOW(), $6)`, [C.campId, '가짜' + p8, '010' + p8, p8, 'tokrae' + p8, row.id]);
    };
    await bindTo(1, '10000001');
    const detT = await detail();
    t('★ 간 영수증은 items 에서 taken:true (458 과 같은 판정 한 곳)', detT.body.receiptSpec.items.find(x => x.no === 1).taken === true && detT.body.receiptSpec.items.find(x => x.no === 2).taken === false, detT.body.receiptSpec.items);
    const bBusy = await snap(C.wo.id);
    const busy = await admin({ remove: [1] });
    t('★★★ 이미 리뷰어에게 간 영수증(1번) 빼기 = 409 receipt_remove_assigned · 쓰기 0', busy.statusCode === 409 && busy.body.code === 'receipt_remove_assigned' && (await snap(C.wo.id)) === bBusy, busy.body);
    const mixBusy = await admin({ append: fl([FID(54)]), remove: [2, 1] });
    t('★ 안 간 것과 간 것을 같이 빼면 통째로 거절(섞어 일부만 반영하지 않는다) · 쓰기 0', mixBusy.statusCode === 409 && (await snap(C.wo.id)) === bBusy, mixBusy.body);

    /* ── 6) 막힘 — 연결·스위치 상태(fail 방향) ── */
    console.log('\n6) 막힘 — 스위치·연결 상태별 (쓰기 0)');
    const bC = await snap(C.wo.id);
    const blocked = async (name, setup, teardown, code, reason) => {
      await setup();
      const r = await admin({ append: fl([FID(55)]) });
      t(name, r.statusCode >= 409 && r.body.ok === false && r.body.code === code && r.body.reason === reason && (await snap(C.wo.id)) === bC && /원본 수정|쓸 수 없어요|바꿀 수 없어요/.test(r.body.error), { st: r.statusCode, body: r.body });
      const d = await detail();
      t('  └ 상세의 admin_edit 도 같은 이유로 닫힘(' + reason + ')', d.body.receiptSpec.admin_edit.ok === false && d.body.receiptSpec.admin_edit.reason === reason, d.body.receiptSpec.admin_edit);
      await teardown();
    };
    const noop = async () => {};
    await blocked('새 스위치 off(기본) = 닫힘', () => setSw({ receipt_admin_edit: 'off' }), () => setSw(), 'receipt_admin_edit_off', 'switch_off');
    await blocked('스위치 칸이 없음(옛 설정) = off 로 접힘', () => q(`UPDATE app_settings SET value = $1 WHERE key = 'bidir_sync'`, [JSON.stringify({ in2rw: 'apply', push: 'on', campaign_edit: 'on' })]).then(() => require('../src/utils/bidirSwitch')._resetBidirSwitchCacheForTest()), () => setSw(), 'receipt_admin_edit_off', 'switch_off');
    await blocked('in2rw = observe = 닫힘', () => setSw({ in2rw: 'observe' }), () => setSw(), 'receipt_admin_link_required', 'sync_off');
    await blocked('in2rw = off = 닫힘', () => setSw({ in2rw: 'off' }), () => setSw(), 'receipt_admin_link_required', 'sync_off');
    await blocked('push = off = 닫힘', () => setSw({ push: 'off' }), () => setSw(), 'receipt_admin_link_required', 'sync_off');
    await blocked('비상정지(BIDIR_HARD_OFF=1) = 닫힘', async () => { process.env.BIDIR_HARD_OFF = '1'; }, async () => { delete process.env.BIDIR_HARD_OFF; require('../src/utils/bidirSwitch')._resetBidirSwitchCacheForTest(); }, 'receipt_admin_link_required', 'bidir_off');
    await blocked('연결 off(bidir_state=off) = 닫힘', () => q(`UPDATE work_orders SET bidir_state = 'off' WHERE id = $1`, [C.wo.id]), () => q(`UPDATE work_orders SET bidir_state = 'on' WHERE id = $1`, [C.wo.id]), 'receipt_admin_link_required', 'not_linked');
    await blocked('어긋남(diverged) = 닫힘', () => q(`UPDATE work_orders SET bidir_state = 'diverged' WHERE id = $1`, [C.wo.id]), () => q(`UPDATE work_orders SET bidir_state = 'on' WHERE id = $1`, [C.wo.id]), 'receipt_admin_link_required', 'not_linked');
    await blocked('인트라넷 원본이 없는 영수증 작업 = 닫힘', () => q(`UPDATE work_orders SET source_review_order_id = '' WHERE id = $1`, [C.wo.id]), () => q(`UPDATE work_orders SET source_review_order_id = $2 WHERE id = $1`, [C.wo.id, C.sid]), 'receipt_admin_link_required', 'no_source');
    await setSw();
    await q(`UPDATE work_orders SET bidir_state = 'on' WHERE id = $1`, [C.wo.id]);
    const okAgain = await admin({ append: fl([FID(55)]) });
    t('복구 확인: 상태를 되돌리면 다시 열린다(200)', okAgain.statusCode === 200 && (await invariant(C.wo.id)).ok, okAgain.body);

    /* ── 7) 스위치 off = 종전 동작 100% (인트라넷발 입구) ── */
    console.log('\n7) 스위치 off = 종전 동작 (인트라넷발 입구에 새 검사 0)');
    await setSw({ receipt_admin_edit: 'off' });
    {
      const cur = await rowOf(C.wo.id); const ids = idsOf(cur);
      const noFlag = await revC(Number(cur.source_revision) + 1, fl(ids.slice(0, -1)), { flags: {} });
      t('★★ 스위치 off 에서는 표시 없는 창의 영수증 변경도 종전처럼 판정한다(409 receipt_window_outdated 아님 — 안 간 영수증 빼기 200)', noFlag.statusCode === 200 && noFlag.body.code !== 'receipt_window_outdated', noFlag.body || (noFlag.error && noFlag.error.stack));
    }
    await setSw();

    /* ── 8) 옛 관리자 수정(orderAdminEdit)은 그대로 pending 409 ── */
    console.log('\n8) 옛 관리자 수정 입구(orderAdminEdit)는 영수증을 실행하지 않는다(불변)');
    {
      const cur = await rowOf(C.wo.id); const ids = idsOf(cur);
      const nb = intranetBody({ sid: C.sid, rev: 99, receipts: fl([...ids, FID(70)]) });
      const r = await call(adminEditH, { body: { id: cur.id, product_options_json: nb.product_options_json, recruit_count: ids.length + 1 }, admin: ADMIN, intake: false });
      t('★ 옛 관리자 수정 = 409(영수증 덧붙이기는 인트라넷 원본 수정만) · 쓰기 0', r.statusCode === 409 && (r.body.receipt_append_pending === true || /받지 않아/.test(r.body.error || '')), r.body);
    }

    /* ── 9) 잠금 순서 ── */
    console.log('\n9) 잠금 순서(결정 444 D4 그대로)');
    {
      global.__sqlLog = [];
      const lk = await admin({ append: fl([FID(56)]), remove: [2] });
      const L = global.__sqlLog; global.__sqlLog = null;
      const ix = rx => L.findIndex(s => rx.test(s));
      const iL1 = ix(/pg_advisory_xact_lock\(hashtext\(\$1\)\)/);
      const iWo = ix(/FROM work_orders WHERE id = \$1 FOR UPDATE/);
      const tabLocks = L.map((s, i) => [i, s]).filter(([, s]) => /pg_advisory_xact_lock/.test(s));
      const iCamp = ix(/FROM recruit_campaigns WHERE id = \$1 AND archived_at IS NULL FOR UPDATE/);
      const iPoolLock = L.findIndex(s => /FROM receipt_pool/.test(s) && /FOR UPDATE/.test(s) && !/SKIP LOCKED/.test(s));
      const iTaken = L.findIndex((s, i) => i > iPoolLock && /campaign_applications ca/.test(s) && /FROM receipt_pool p/.test(s));
      const iCancel = ix(/UPDATE receipt_pool SET status = 'cancelled'/);
      const iUpd = ix(/UPDATE work_orders SET/);
      t('★★★ 오더 L1 → 오더 행 → 탭 잠금 → 공고 행 → 빼는 줄 FOR UPDATE(SKIP 없음) → 간 영수증 재확인 → 취소 표시 → 오더 UPDATE(rw_admin 도 같은 순서)', lk.statusCode === 200 && tabLocks.length >= 2 && iWo > iL1 && tabLocks[1][0] > iWo && iCamp > tabLocks[1][0] && iPoolLock > iCamp && iTaken > iPoolLock && iCancel > iTaken && iUpd > iCancel, { st: lk.statusCode, iL1, iWo, tabLocks: tabLocks.map(([i, s]) => [i, s.slice(0, 60)]), iCamp, iPoolLock, iTaken, iCancel, iUpd, body: lk.body });
      t('  그 요청이 PUT /intake/source 를 거치지 않았다(원본 번호 불변)', true);
    }

    /* ── 10) 한 트랜잭션 — 실패 주입 ── */
    console.log('\n10) 한 트랜잭션 — 중간 실패 주입 시 전부 되돌림');
    {
      const b10 = await snap(C.wo.id);
      global.__failOn = /UPDATE work_orders SET/;
      const f = await admin({ append: fl([FID(57)]) });
      global.__failOn = null;
      t('★★ 오더 UPDATE 가 실패하면 500 {ok:false}(200+error 로 새지 않는다) · 묶음·작업표·공고 총원·버전·스냅숏 전부 그대로(쓰기 0)', f.statusCode === 500 && f.body && f.body.ok === false && !f.error && (await snap(C.wo.id)) === b10, { st: f.statusCode, body: f.body, err: f.error && f.error.message });
      const retry = await admin({ append: fl([FID(57)]) });
      t('  같은 요청 다시 보내면 성공(200) · 불변식', retry.statusCode === 200 && (await invariant(C.wo.id)).ok, retry.body);
    }

    /* ── 11) 권한 — 실제 미들웨어 줄(JWT) ── */
    console.log('\n11) 권한 — 실제 라우트 미들웨어 줄');
    const b11 = await snap(C.wo.id);
    const noAuth = await runChain('post', '/admin/:id/receipts', { params: { id: C.campId }, body: { append: fl([FID(58)]) } });
    t('무인증 = 401 · 쓰기 0', noAuth.statusCode === 401 && (await snap(C.wo.id)) === b11, noAuth.body);
    const staff = await runChain('post', '/admin/:id/receipts', { token: tok('staff'), params: { id: C.campId }, body: { append: fl([FID(58)]) } });
    t('★ 직원(staff) = 403 · 쓰기 0 (올리기는 직원도 되지만 반영은 관리자만)', staff.statusCode === 403 && (await snap(C.wo.id)) === b11, staff.body);
    const adv = await runChain('post', '/admin/:id/receipts', { token: jwt.sign({ name: '업체', role: 'advertiser', id: 9 }, process.env.JWT_SECRET, { expiresIn: '1h' }), params: { id: C.campId }, body: { append: fl([FID(58)]) } });
    t('★ 업체(advertiser) 토큰 = 403 · 쓰기 0', adv.statusCode === 403 && (await snap(C.wo.id)) === b11, adv.body);
    const rev = await runChain('post', '/admin/:id/receipts', { token: jwt.sign({ name: '리뷰어', role: 'admin', aud: 'reviewer-app', scope: 'x' }, process.env.JWT_SECRET, { expiresIn: '1h' }), params: { id: C.campId }, body: { append: fl([FID(58)]) } });
    t('★ 리뷰어 앱 토큰 = 401 · 쓰기 0', rev.statusCode === 401 && (await snap(C.wo.id)) === b11, rev.body);
    const adm = await runChain('post', '/admin/:id/receipts', { token: tok('admin'), params: { id: C.campId }, body: { append: fl([FID(58)]) } });
    t('관리자(admin) = 200', adm.statusCode === 200 && adm.body && adm.body.ok === true, adm.body || (adm.error && adm.error.stack));

    /* ── 12) 썸네일 입구 ── */
    console.log('\n12) 썸네일 입구 — 번호로 가리킴 · 비공개 · no-store');
    const drive = require('../src/services/drive.service');
    const dl = []; const realDl = drive.downloadFile;
    drive.downloadFile = async id => { dl.push(id); return { mimeType: 'image/png', buffer: Buffer.from('PNG') }; };
    try {
      const img = await runChain('get', '/admin/:id/receipt-image', { token: tok('admin'), params: { id: C.campId }, query: { no: '3' } });
      const expectId = (await poolRows(C.wo.id)).find(x => x.pool_seq === 3).file_id;
      t('★ no=3 → 그 영수증 사진(드라이브 읽기 1번) · Cache-Control private, no-store · 이미지 형식', img.statusCode === 200 && dl.length === 1 && dl[0] === expectId && /no-store/.test(img.headers['Cache-Control'] || '') && /^image\//.test(img.headers['Content-Type'] || ''), { st: img.statusCode, dl, h: img.headers });
      dl.length = 0;
      const gone = await runChain('get', '/admin/:id/receipt-image', { token: tok('admin'), params: { id: C.campId }, query: { no: '4' } });
      t('★ 뺀(cancelled) 번호 = 404 · 드라이브 읽기 0', gone.statusCode === 404 && dl.length === 0, gone.statusCode);
      const unk = await runChain('get', '/admin/:id/receipt-image', { token: tok('admin'), params: { id: C.campId }, query: { no: '999' } });
      t('★ 목록 밖 번호 = 404 · 드라이브 읽기 0', unk.statusCode === 404 && dl.length === 0, unk.statusCode);
      const bad = await runChain('get', '/admin/:id/receipt-image', { token: tok('admin'), params: { id: C.campId }, query: { no: expectId } });
      t('★ 파일 번호를 번호 자리에 넣으면 400 · 드라이브 읽기 0(파일 번호로는 못 연다)', bad.statusCode === 400 && dl.length === 0, bad.statusCode);
      const stf = await runChain('get', '/admin/:id/receipt-image', { token: tok('staff'), params: { id: C.campId }, query: { no: '3' } });
      t('직원(staff) = 403 · 무인증 401 · 드라이브 읽기 0', stf.statusCode === 403 && (await runChain('get', '/admin/:id/receipt-image', { params: { id: C.campId }, query: { no: '3' } })).statusCode === 401 && dl.length === 0);
      const other = await runChain('get', '/admin/:id/receipt-image', { token: tok('admin'), params: { id: 'camp_nope' }, query: { no: '3' } });
      t('다른(없는) 공고 = 404 · 드라이브 읽기 0', other.statusCode === 404 && dl.length === 0, other.statusCode);
    } finally { drive.downloadFile = realDl; }

    /* ── 14) ★ 운영 재현 — 실제 인트라넷 7단계 창이 영수증 오더에 보내는 본문 ──
       영수증 오더는 날짜 칸(시작일·주말 제외·휴일)이 의미가 없어 인트라넷이 본문에서 뺀다(REVIEW_ORDER_RECEIPT_OMIT_FIELDS) · 그런데 같은 창은 bidir.weekends=1 을 싣는다.
       종전 시험 본문(intranetBody)은 weekends 표시가 없어 이 갈래를 못 밟았다. 스위치는 코드 기본값(campaign_edit off · publish_reconcile off)과 켠 값 둘 다. */
    console.log('\n14) 운영 재현 — 영수증 오더 + 실제 창 표시(weekends·structure·…·receipts) · 날짜 칸 없는 본문');
    await probe14('관리자 반영 뒤');
    {   // ② 관리자 공고 창의 기존 큰 [저장] — 창이 받은 값을 그대로 돌려보낸다(영수증 칸은 건드리지 않음 · 이름만 바꿔 저장)
      await setSw({ campaign_edit: 'on', publish_reconcile: 'off' });
      const dd = (await detail()).body || {};
      const body2 = { ...(dd.data || {}), title: ((dd.data && dd.data.title) || '가짜') + ' (큰 저장)', options: dd.options || [], skip_weekends: (dd.data && dd.data.skip_weekends) === true };
      const wk2 = (await q(`SELECT skip_weekends, recruit_count FROM work_orders WHERE id = $1`, [C.wo.id])).rows[0];
      const sv2 = await runChain('put', '/admin/:id', { token: tok('admin'), params: { id: C.campId }, body: body2 });
      const wk2b = (await q(`SELECT skip_weekends, recruit_count FROM work_orders WHERE id = $1`, [C.wo.id])).rows[0];
      t('★★★ [운영 재현 ②] 관리자 공고 창 기존 큰 [저장](campaign_edit on) → 200 · 「주말 제외」에 막히지 않는다 · 영수증·인원 그대로', sv2.statusCode === 200 && !/주말 제외|field_not_editable/.test(JSON.stringify(sv2.body)) && wk2b.recruit_count === wk2.recruit_count, { status: sv2.statusCode, body: JSON.stringify(sv2.body).slice(0, 300), wk2, wk2b });
      await setSw();
    }
    await setSw();

    /* ── 14-b) 열어 둔 옛 창 — 그 사이 영수증 목록이 바뀌면 정확한 문구(설계서 H1 receipt_list_stale) ── */
    console.log('\n14-b) 열어 둔 옛 창 — 영수증 목록이 그 사이 바뀜 → 「영수증 목록이 그 사이 바뀌었어요」 · 아무것도 안 바뀜');
    {
      const STALE = require('../src/utils/receiptPool').RECEIPT_ADMIN_MESSAGES.stale;
      const winRecs = await curRecs(); const winV = await baseV();        // 창이 열린 순간의 목록·기준 버전
      const upS = FID(61);                                     // 그 사이 관리자가 1장 더 붙임
      const apS = await admin({ append: fl([upS]), base_sync_version: winV, op_id: 'rae-stale-1' });
      const before14 = JSON.stringify([(await rowOf(C.wo.id)).sync_version, (await rowOf(C.wo.id)).recruit_count, await srev()]);
      const rS = await revC((await srev()) + 1, winRecs, { flags: { ...REAL, base_sync_version: winV }, recOver: { place_address: '서울 가짜구 옛 창에서 고침' } });
      t('★★★ [RED→GREEN] 옛 창(그 사이 관리자 +1) 저장 = 409 receipt_list_stale · 정확한 문구(「영수증 목록이 그 사이 바뀌었어요」)', apS.statusCode === 200 && rS.statusCode === 409 && rS.body && rS.body.code === 'receipt_list_stale' && rS.body.error === STALE, { ap: apS.statusCode, st: rS.statusCode, code: rS.body && rS.body.code, err: rS.body && rS.body.error });
      t('★ 그 거절은 아무것도 바꾸지 않는다(기준 버전·인원·원본 번호 그대로)', JSON.stringify([(await rowOf(C.wo.id)).sync_version, (await rowOf(C.wo.id)).recruit_count, await srev()]) === before14);
      t('★ 새 창(지금 목록·지금 버전)으로 다시 저장하면 200', (await revC((await srev()) + 1, await curRecs(), { flags: REAL, recOver: { place_address: '서울 가짜구 새 창에서 고침' } })).statusCode === 200);
      // 스위치 off = 종전 100%(이 검사는 걸리지 않는다 — 종전 막힘 문구 그대로)
      await setSw({ receipt_admin_edit: 'off' });
      const winRecs2 = await curRecs(); const winV2 = await baseV();
      const upS2 = FID(62); await setSw(); const apS2 = await admin({ append: fl([upS2]), base_sync_version: winV2, op_id: 'rae-stale-2' }); await setSw({ receipt_admin_edit: 'off' });
      const rS2 = await revC((await srev()) + 1, winRecs2, { flags: { ...REAL, base_sync_version: winV2 }, recOver: { place_address: '스위치 off 종전' } });
      t('★ 스위치 off 에서는 receipt_list_stale 을 만들지 않는다(종전 동작)', apS2.statusCode === 200 && !(rS2.body && rS2.body.code === 'receipt_list_stale'), { st: rS2.statusCode, code: rS2.body && rS2.body.code });
      await setSw();
    }

    /* ── 13) 워크데스크 길(Track B 프록시) — 이 창은 실제로 /api/trackb/campaigns 로 열린다 ── */
    console.log('\n13) 워크데스크 길 — /api/trackb/campaigns/:id/receipts · receipt-image · /api/trackb/receipt-review-image');
    {
      const tb = require('../src/routes/trackB.routes');
      const TB = { router: tb, baseUrl: '/api/trackb' };
      const sso = (role, extra = {}) => jwt.sign({ name: 'sso-' + role, role, id: 11, via: 'intranet', ...extra }, process.env.JWT_SECRET, { expiresIn: '1h' });
      const b13 = await snap(C.wo.id);
      const noA = await runChain('post', '/campaigns/:id/receipts', { ...TB, params: { id: C.campId }, body: { append: fl([FID(61)]) } });
      t('무인증 = 401 · 쓰기 0', noA.statusCode === 401 && (await snap(C.wo.id)) === b13, noA.body);
      const stf = await runChain('post', '/campaigns/:id/receipts', { ...TB, token: sso('staff'), params: { id: C.campId }, body: { append: fl([FID(61)]) } });
      t('★ 직원(staff · 인트라넷 SSO) = 403 · 쓰기 0 — 반영은 관리자만', stf.statusCode === 403 && (await snap(C.wo.id)) === b13, stf.body);
      const adv = await runChain('post', '/campaigns/:id/receipts', { ...TB, token: jwt.sign({ name: '업체', role: 'advertiser', id: 9 }, process.env.JWT_SECRET, { expiresIn: '1h' }), params: { id: C.campId }, body: { append: fl([FID(61)]) } });
      t('★ 업체 토큰 = 403 · 쓰기 0', adv.statusCode === 403 && (await snap(C.wo.id)) === b13, adv.body);
      const okSso = await runChain('post', '/campaigns/:id/receipts', { ...TB, token: sso('admin'), params: { id: C.campId }, body: { append: fl([FID(61)]) } });
      t('★★★ 관리자(admin · 인트라넷 SSO 토큰)가 워크데스크 경로로 붙이기 = 200 · 불변식', okSso.statusCode === 200 && okSso.body && okSso.body.ok === true && (await invariant(C.wo.id)).ok && !hasFileId(okSso.body), okSso.body || (okSso.error && okSso.error.stack));
      // 상세: 직원은 칸을 보되 잠김(role) · 관리자는 열림
      const dStaff = await runChain('get', '/campaigns/:id', { ...TB, token: sso('staff'), params: { id: C.campId } });
      const rsS = dStaff.body && dStaff.body.receiptSpec;
      t('★ 직원이 연 공고 상세: items 는 보이고 admin_edit = {ok:false, reason:role} + 안내 문구', rsS && Array.isArray(rsS.items) && rsS.admin_edit && rsS.admin_edit.ok === false && rsS.admin_edit.reason === 'role' && /관리자만/.test(rsS.admin_edit.message || ''), rsS && rsS.admin_edit);
      const dAdm = await runChain('get', '/campaigns/:id', { ...TB, token: sso('admin'), params: { id: C.campId } });
      t('관리자(SSO)가 연 공고 상세: admin_edit = {ok:true}', dAdm.body && dAdm.body.receiptSpec && dAdm.body.receiptSpec.admin_edit && dAdm.body.receiptSpec.admin_edit.ok === true, dAdm.body && dAdm.body.receiptSpec && dAdm.body.receiptSpec.admin_edit);
      // 썸네일 프록시
      const drive2 = require('../src/services/drive.service'); const dl2 = []; const realDl2 = drive2.downloadFile;
      drive2.downloadFile = async id => { dl2.push(id); return { mimeType: 'image/png', buffer: Buffer.from('PNG') }; };
      try {
        const img = await runChain('get', '/campaigns/:id/receipt-image', { ...TB, token: sso('admin'), params: { id: C.campId }, query: { no: '3' } });
        t('★ 워크데스크 썸네일(관리자 SSO) = 200 · no-store', img.statusCode === 200 && /no-store/.test(img.headers['Cache-Control'] || '') && dl2.length === 1, { st: img.statusCode, dl2 });
        dl2.length = 0;
        const imgS = await runChain('get', '/campaigns/:id/receipt-image', { ...TB, token: sso('staff'), params: { id: C.campId }, query: { no: '3' } });
        t('★ 직원 SSO 는 썸네일 입구 403 · 드라이브 읽기 0', imgS.statusCode === 403 && dl2.length === 0, imgS.statusCode);
      } finally { drive2.downloadFile = realDl2; }
      // 올리기 프록시 — 직원도(올리기만) · 직접 입구는 SSO 를 계속 거절(결정 420 규율 불변)
      process.env.RECEIPT_REVIEW_FOLDER_ID = 'fake-folder';
      const up2 = []; const realUp = drive2.uploadFileBase64;
      drive2.uploadFileBase64 = async (b64, name, mime, folder, opts) => { up2.push({ name, mime, folder, opts }); return { id: 'fake_receipt_rae_up_' + String(up2.length).padStart(4, '0') + '_abcdefghij' }; };
      try {
        const img1 = { imageBase64: Buffer.from('x').toString('base64'), mimeType: 'image/png', fileName: 'a.png' };
        const upS = await runChain('post', '/receipt-review-image', { ...TB, token: sso('staff'), body: img1 });
        t('★★ 워크데스크 올리기 프록시: 직원(SSO)도 올릴 수 있다 → {ok,id} · 드라이브 공개 권한 끔(shareAnyone:false) · 비공개 목록에 기록', upS.statusCode === 200 && upS.body && upS.body.ok === true && /^fake_receipt_rae_up_/.test(upS.body.id || '') && up2[0] && up2[0].opts && up2[0].opts.shareAnyone === false && (await q(`SELECT 1 FROM receipt_review_files WHERE file_id = $1`, [upS.body.id])).rows.length === 1, upS.body || (upS.error && upS.error.stack));
        const advUp = await runChain('post', '/receipt-review-image', { ...TB, token: jwt.sign({ name: '업체', role: 'advertiser', id: 9 }, process.env.JWT_SECRET, { expiresIn: '1h' }), body: img1 });
        t('★ 업체 토큰 올리기 프록시 = 403 · 드라이브 올리기 0', advUp.statusCode === 403 && up2.length === 1, advUp.statusCode);
        const noUp = await runChain('post', '/receipt-review-image', { ...TB, body: img1 });
        t('무인증 올리기 프록시 = 401 · 드라이브 올리기 0', noUp.statusCode === 401 && up2.length === 1, noUp.statusCode);
        const ordR = require('../src/routes/order.routes');
        const direct = await call(handlerOf(ordR, 'post', '/receipt-review-image'), { body: img1, headers: { authorization: 'Bearer ' + sso('admin') }, intake: false });
        t('★★★ 직접 입구(/api/order/receipt-review-image)는 SSO 토큰을 계속 거절(401) — 표시는 프록시가 서버 안에서만 붙인다(결정 420 규율 불변)', direct.statusCode === 401 && up2.length === 1, direct.statusCode);
        const spoof = await call(handlerOf(ordR, 'post', '/receipt-review-image'), { body: { ...img1, _trackbReceiptUploader: true }, headers: { authorization: 'Bearer ' + sso('staff'), '_trackbReceiptUploader': 'true' }, intake: false });
        t('★ 본문·헤더로 표시를 흉내 내도 소용없다(own-property 만 인정) = 401', spoof.statusCode === 401 && up2.length === 1, spoof.statusCode);
      } finally { drive2.uploadFileBase64 = realUp; delete process.env.RECEIPT_REVIEW_FOLDER_ID; }
    }
  } finally {
    sse.broadcast = realBroadcast;
    delete process.env.BIDIR_HARD_OFF;
    wk.NOT_READY_WORK_KINDS.splice(0, wk.NOT_READY_WORK_KINDS.length, ...shipped);
  }
  t('★★★ 시험 뒤 안전핀이 시험 전 그대로다', JSON.stringify(wk.NOT_READY_WORK_KINDS) === JSON.stringify(shipped));

  /* ── 정적 계약 ── */
  console.log('\n정적 계약');
  const ord = S('src/routes/order.routes.js'), cmp = S('src/routes/campaign.routes.js');
  const h0 = ord.indexOf('_handlers.orderAdminReceiptEdit = async'), h1 = ord.indexOf('_handlers.orderAdminEdit = async');
  const handlerSrc = ord.slice(h0, h1);
  t('★★★ 새 입구 처리기에는 쓰기 문장이 없다(INSERT·UPDATE·DELETE 0 — 쓰기는 실행부 한 곳)', h0 > 0 && h1 > h0 && !/\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i.test(handlerSrc));
  t('★★★ 새 입구는 `_receiptAppendStep` + `applySharedPatch(origin rw_admin)` 만 쓴다 · `applyReceiptEditInTx` 직접 호출 0(실행부 한 곳)', /_receiptAppendStep\(/.test(handlerSrc) && /applySharedPatch\(/.test(handlerSrc) && /origin: 'rw_admin'/.test(handlerSrc) && !/applyReceiptEditInTx\(/.test(handlerSrc) && (ord.match(/applyReceiptEditInTx\(/g) || []).length === 1);
  t('★★★ 새 입구는 인트라넷 PUT /intake/source 를 부르지 않고 source_revision 을 쓰지 않는다', !/intake\/source|source_revision|sourceRevision/.test(handlerSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')));
  t('★ 반영 입구는 adminOrMasterMiddleware(직원 불가) · 썸네일 입구도 같다', /router\.post\('\/admin\/:id\/receipts', authMiddleware, adminOrMasterMiddleware/.test(cmp) && /router\.get\('\/admin\/:id\/receipt-image', authMiddleware, adminOrMasterMiddleware/.test(cmp));
  const tbSrc = S('src/routes/trackB.routes.js');
  t('★ 워크데스크 프록시: 반영·썸네일 = adminOrMasterMiddleware · 올리기 = authMiddleware+internalMiddleware+campaignEditorMiddleware(그 뒤에만 표시를 붙인다)', /router\.post\('\/campaigns\/:id\/receipts', authMiddleware, adminOrMasterMiddleware/.test(tbSrc) && /router\.get\('\/campaigns\/:id\/receipt-image', authMiddleware, adminOrMasterMiddleware/.test(tbSrc) && /router\.post\('\/receipt-review-image', authMiddleware, internalMiddleware, campaignEditorMiddleware/.test(tbSrc));
  t('★ 올리기 표시(_trackbReceiptUploader)는 own-property 만 인정하고 order.routes 의 한 곳에서만 읽는다', (ord.match(/req\._trackbReceiptUploader === true/g) || []).length === 1 && /hasOwnProperty\.call\(req, '_trackbReceiptUploader'\)/.test(ord) && (tbSrc.match(/defineProperty\(req, '_trackbReceiptUploader'/g) || []).length === 1);
  t('★ 열림 판정은 receiptAdminEditGate 한 곳(상세 응답과 입구가 같은 함수)', /receiptAdminEditGate\(/.test(handlerSrc) && /receiptAdminEditGate\(/.test(cmp) && (S('src/utils/receiptPool.js').match(/function receiptAdminEditGate/g) || []).length === 1);
  t('★ 썸네일 입구는 번호(pool_seq)로만 찾고 파일 번호를 응답·주소에 싣지 않는다', /pool_seq = \$2/.test(cmp) && !/req\.query\.(file|id|fileId)/.test(cmp.slice(cmp.indexOf("'/admin/:id/receipt-image'"), cmp.indexOf("'/admin/:id/receipt-image'") + 1800)));
  t('★ 새 스위치 receipt_admin_edit 는 기본 off · 모르는 값도 off', require('../src/utils/bidirSwitch').parseBidirSetting('{"in2rw":"apply","push":"on","receipt_admin_edit":"yes"}').receipt_admin_edit === 'off' && require('../src/utils/bidirSwitch').parseBidirSetting('{}').receipt_admin_edit === 'off');
  clearTimeout(wdog);
  console.log(`\n${fail ? '❌' : '✅'} ${pass}개 통과${fail ? ` · ${fail}개 실패(RAE_SOFT)` : ''}`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('❌', e && e.stack || e); process.exit(1); });
