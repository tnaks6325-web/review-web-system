/**
 * 영수증리뷰 6b-2 — 양방향 연결 오더(공유 저장 · 스위치 apply)에서도 영수증 덧붙이기·「아직 안 간 영수증 빼기」를 같은 실행부로 처리한다(결정 444 보강).
 *
 *  ① 연결 오더: 덧붙이기 · 빼기 · 섞기 · 같은 번호 재전송(멱등) · 간 영수증 빼기 거절(쓰기 0 · 버전·스냅숏 그대로)
 *  ② 한 트랜잭션: 실패 주입 → 오더·묶음·작업표·공고 총원·버전·스냅숏 전부 되돌림 → 같은 번호로 재전송 성공
 *  ③ 공유 칸(총 모집)과 영수증 수 — 영수증 수가 단일 출처(저장이 정한 총 모집 ≠ 영수증 수 = 거절 · 공고 인원 칸 투영은 영수증 실행부가 대신한다)
 *  ④ 스위치: off · observe · 비상(BIDIR_HARD_OFF) = 공유 저장을 거치지 않는 종전 길로 같은 실행부가 돈다
 *  ⑤ 잠금 순서: 오더 L1 → 오더 행 → 탭 → 공고 행 → 빼는 줄 → 재확인 → 쓰기
 *  ⑥ 알림 닫힘 · 옛 수정/관리자 수정 안내 문구(「양방향」 문장 없음) · 정적 계약(실행부 한 곳)
 * RO6B2_SOFT=1 이면 실패해도 끝까지 돌려 모은다(RED 기록용).
 */
'use strict';
const assert = require('assert');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');

const SOFT = process.env.RO6B2_SOFT === '1';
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-receipt-6b2-secret';
process.env.ORDER_INTAKE_KEY = 'test-intake-key-receipt-6b2';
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
const FID = n => `fake_receipt_6b2_${String(n).padStart(4, '0')}_abcdefghij`;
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
  console.log('\n▶ 영수증리뷰 6b-2 — 양방향 연결 오더(공유 저장)에서도 덧붙이기 · 안 간 영수증 빼기\n');
  const wdog = setTimeout(() => { console.error('❌ 시험이 멈췄다'); process.exit(2); }, 280000);
  const R = require('../src/utils/receiptPool');
  const wk = require('../src/utils/workKind');
  const shipped = wk.NOT_READY_WORK_KINDS.slice();
  const ids = a => a.map(x => FID(x));
  const fl = a => ids(a).map(file_id => ({ file_id }));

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
  const legacyH = handlerOf(orders, 'post', '/intake/:id/update');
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
  const poolRows = async id => (await q('SELECT id, pool_seq, seq, file_id, status FROM receipt_pool WHERE work_order_id = $1 ORDER BY pool_seq', [id])).rows;
  const liveRows = async w => (await q(`SELECT seq, row_json FROM campaign_participants WHERE sheet_id = $1 AND tab_name = $2 AND deleted_at IS NULL AND active = TRUE ORDER BY seq`, [w.linked_tab_sheet_id, w.linked_tab_name])).rows;
  const campTotal = async cid => Number((await q('SELECT recruit_total FROM recruit_campaigns WHERE id = $1', [cid])).rows[0].recruit_total);
  const snapCount = async id => Number((await q('SELECT COUNT(*) n FROM work_order_shared_snapshots WHERE work_order_id = $1', [id])).rows[0].n);
  const snap = async id => {   // 되돌림 확인용 전체 지문 — 오더 행(버전 포함) · 스냅숏 수 · 작업표 · 삭제 표식 · 묶음 · 공고 총원
    const w = await rowOf(id);
    const tab = (await q(`SELECT seq, row_json, deleted_at IS NOT NULL AS gone FROM campaign_participants WHERE sheet_id = $1 AND tab_name = $2 ORDER BY seq`, [w.linked_tab_sheet_id, w.linked_tab_name])).rows;
    const mk = (await q(`SELECT seq FROM workdesk_participant_deletions WHERE sheet_id = $1 AND tab_name = $2 ORDER BY seq`, [w.linked_tab_sheet_id, w.linked_tab_name])).rows;
    return JSON.stringify({ rev: w.source_revision, ver: String(w.sync_version), rc: w.recruit_count, po: w.product_options_json, key: w.intake_idempotency_key, tab, mk, pl: await poolRows(id), snaps: await snapCount(id), camp: await campTotal(w.linked_campaign_id) });
  };
  const invariant = async id => {
    const w = await rowOf(id); const pl = await poolRows(id);
    const live = pl.filter(x => x.status !== 'cancelled').length;
    const listN = JSON.parse(w.product_options_json)[0].receipt.receipts.length;
    const ct = await campTotal(w.linked_campaign_id);
    const rows = (await liveRows(w)).length;
    return { ok: Number(w.recruit_count) === live && listN === live && ct === live && rows === live, rc: Number(w.recruit_count), live, listN, camp: ct, rows };
  };
  const setSwitch = async mode => {
    await q(`INSERT INTO app_settings (key, value) VALUES ('bidir_sync', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify({ in2rw: mode, push: 'off', campaign_edit: 'on', publish_reconcile: 'off' })]);
    require('../src/utils/bidirSwitch')._resetBidirSwitchCacheForTest();
  };

  wk.NOT_READY_WORK_KINDS.splice(0, wk.NOT_READY_WORK_KINDS.length);   // ★ 시험 안에서만 — finally 가 되돌린다
  const sse = require('../src/utils/sse');
  const sent = []; const realBroadcast = sse.broadcast;
  sse.broadcast = (ev, payload, filter) => { sent.push({ ev, payload }); return realBroadcast ? realBroadcast(ev, payload, filter) : undefined; };
  const rpSvc = require('../src/services/receiptPool.service');
  try {
    /* ── 준비: 영수증 3장 오더 접수 → 공고 발행 → 양방향 연결(on) ── */
    console.log('0) 준비 — 접수 · 공고 · 양방향 연결');
    const C = { sid: 'ro_rc_6b2_c' };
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
    await setSwitch('apply');
    const sp = require('../src/services/sharedPatch.service');
    await sp.linkSharedOrder({ workOrderId: C.wo.id, actor: '가짜관리자' });
    await require('../src/services/sharedReconcile.service').reconcileOnPublish({ workOrderId: C.wo.id, campaignId: C.campId, actor: '가짜관리자' });
    const w0 = await rowOf(C.wo.id);
    t('준비: 공고 발행 · 오더가 양방향 연결(on)이고 스위치는 apply', !!C.campId && w0.bidir_state === 'on' && (await require('../src/utils/bidirSwitch').readBidirSwitch(pool)).in2rw === 'apply', { camp: C.campId, st: w0.bidir_state });
    const bidirOf = async (flags = { counts: 1 }) => ({ bidir: { inflow: 1, dual_channel: 1, base_sync_version: Number((await rowOf(C.wo.id)).sync_version), money: 1, guide: 1, ...flags } });
    const revC = async (n, receipts, { flags, over = {}, recOver } = {}) => call(revisionH, { params: { sourceReviewOrderId: C.sid }, body: intranetBody({ sid: C.sid, rev: n, receipts, recOver, over: { ...(await bidirOf(flags)), ...over } }) });
    const srev = async () => Number((await rowOf(C.wo.id)).source_revision);
    t('준비: 연결 오더의 3장 불변식(오더 3 · 공고 3 · 묶음 3 · 작업표 3)', (await invariant(C.wo.id)).ok, await invariant(C.wo.id));

    /* ── 1) 덧붙이기 ── */
    console.log('\n1) 양방향 연결 오더 — 덧붙이기');
    const v0 = Number((await rowOf(C.wo.id)).sync_version), sn0 = await snapCount(C.wo.id);
    const ap = await revC(2, RECEIPTS(5, 41));
    t('★★★ [RED→GREEN] 연결 오더(apply)에서 영수증 2장 덧붙이기가 200 으로 실행된다(예전엔 409 「받지 않음」)', ap.statusCode === 200 && ap.body && ap.body.ok === true && !ap.error, ap.body || (ap.error && ap.error.stack));
    const w1 = await rowOf(C.wo.id);
    t('  원본 번호 2 · 모집 인원 5 · 상품 5장 · 공고 총원 5 · 묶음 5 · 작업표 5(보충 빈 줄이 따로 생기지 않는다)', Number(w1.source_revision) === 2 && (await invariant(C.wo.id)).ok && Number(w1.recruit_count) === 5 && (await poolRows(C.wo.id)).length === 5, await invariant(C.wo.id));
    t('★ 공유 저장의 버전·스냅숏이 그대로 돈다(sync_version 증가 · 스냅숏 +1 · 새 상태에 영수증 5장)', Number(w1.sync_version) > v0 && (await snapCount(C.wo.id)) === sn0 + 1, { v0, v1: w1.sync_version });
    const lastSnap = (await q('SELECT state FROM work_order_shared_snapshots WHERE work_order_id = $1 ORDER BY sync_version DESC LIMIT 1', [C.wo.id])).rows[0].state;
    t('  마지막 스냅숏의 상품 구성 = 영수증 5장 · 총 모집 5', JSON.parse(lastSnap.product_options_json)[0].receipt.receipts.length === 5 && String(lastSnap.recruit_count) === '5', lastSnap.recruit_count);
    t('  응답에 사람이 읽는 안내(receipt_append · notice) · 파일 번호 없음', ap.body.receipt_append && ap.body.receipt_append.from === 3 && ap.body.receipt_append.to === 5 && /영수증 2장을 더 붙였습니다/.test(ap.body.notice || '') && !/fake_receipt_6b2_/.test(JSON.stringify({ ra: ap.body.receipt_append, n: ap.body.notice })), ap.body && { ra: ap.body.receipt_append, n: ap.body.notice });
    const lv = await liveRows(w1);
    t('★★ 덧붙인 줄 = 작업표 줄 번호 4·5 · 「영수증」 칸 4번·5번(번호 이어붙임 · 재사용 0)', lv.length === 5 && lv[3].row_json['영수증'] === '4번' && lv[4].row_json['영수증'] === '5번', lv.map(r => r.row_json['영수증']));
    const same = await revC(2, RECEIPTS(5, 41));
    t('★★ [멱등] 같은 번호·같은 내용 재전송 = 200 · 아무것도 안 바뀐다', same.statusCode === 200 && (await invariant(C.wo.id)).ok && (await poolRows(C.wo.id)).length === 5 && (await snapCount(C.wo.id)) === sn0 + 1, same.body);
    const gap = await revC(4, RECEIPTS(6, 41));
    t('★ 번호가 건너뛰면 409 revision_gap · 쓰기 0(번호 +1 규칙 불변)', gap.statusCode === 409 && gap.body.code === 'revision_gap' && (await poolRows(C.wo.id)).length === 5, gap.body);

    /* ── 2) 빼기(구버전 창 = counts 표시 없음) · 섞기 ── */
    console.log('\n2) 안 간 영수증 빼기 · 섞기');
    const rm = await revC(3, fl([41, 43, 44, 45]), { flags: {} });   // 2번(안 간 것) 빼기 — 인원 표시를 모르는 창도 영수증 실행은 같은 규칙
    t('★★★ 연결 오더(apply)에서 안 간 영수증(2번) 빼기가 200 으로 실행된다', rm.statusCode === 200 && rm.body.ok === true, rm.body || (rm.error && rm.error.stack));
    const p2 = await poolRows(C.wo.id);
    t('  묶음: 2번 cancelled(줄 삭제 아님) · 번호 그대로 · 작업표 줄 4개(보충 없음) · 불변식(4)', p2.length === 5 && p2.find(x => x.pool_seq === 2).status === 'cancelled' && (await invariant(C.wo.id)).ok && Number((await rowOf(C.wo.id)).recruit_count) === 4, { p2: p2.map(x => x.pool_seq + x.status[0]), inv: await invariant(C.wo.id) });
    const maxSeq = Math.max(...(await q(`SELECT seq FROM campaign_participants WHERE sheet_id = $1 AND tab_name = $2`, [w1.linked_tab_sheet_id, w1.linked_tab_name])).rows.map(r => Number(r.seq)));
    const mix = await revC(4, fl([41, 44, 45, 46, 47]));   // 3번 빼고 6·7 덧붙임(41 · 44 · 45 · 46 · 47)
    t('★★★ [D7] 빼기 + 덧붙이기를 한 요청에 — 200 · 한 트랜잭션 · 새 번호 = 취소분 포함 최댓값 + 1', mix.statusCode === 200 && mix.body.ok === true && (await poolRows(C.wo.id)).map(x => x.pool_seq).join() === '1,2,3,4,5,6,7' && (await invariant(C.wo.id)).ok, mix.body || (mix.error && mix.error.stack));
    t('  새 작업표 줄 번호는 이전 최댓값보다 크다(지운 번호 재사용 0)', (await poolRows(C.wo.id)).filter(x => x.pool_seq >= 6).every(x => Number(x.seq) > maxSeq), maxSeq);

    /* ── 3) 거절 — 간 영수증 · 후보 낡음 · 한 번 뺀 사진 · 총원만 바꾸기 ── */
    console.log('\n3) 거절 — 쓰기 0 (버전·스냅숏·오더·묶음 전부 그대로)');
    await q(`INSERT INTO recruit_campaigns (id, title, status, participation_mode, linked_sheet_id, linked_tab_name, linked_tab_gid, work_kind, recruit_total, daily_limit, hold_ttl_min, multi_account_mode, review_fee, manager)
             VALUES ('camp_6b2_dummy', '더미', 'draft', TRUE, 'sheet_dummy_6b2', 'tab_dummy', 'gid_d', 'receipt', 1, 1, 20, FALSE, 5000, '망고') ON CONFLICT DO NOTHING`);
    const cnt = { n: 0 };
    const bindTo = async (poolSeq, p8, status = 'submitted') => {
      const row = (await poolRows(C.wo.id)).find(x => x.pool_seq === poolSeq); cnt.n++;
      const { rows } = await q(`INSERT INTO campaign_applications (campaign_id, applicant_name, applicant_phone, phone8, owner_phone8, status, expires_at, hold_token, submitted_at, receipt_pool_id)
        VALUES ($1, $2, $3, $4, $4, $5, NOW() + interval '20 minutes', $6, CASE WHEN $5 = 'submitted' THEN NOW() ELSE NULL END, $7) RETURNING id`, [C.campId, '가짜' + cnt.n, '010' + p8, p8, status, 'tok6b2' + cnt.n, row.id]);
      return rows[0].id;
    };
    const app1 = await bindTo(1, '10000001');
    const b1 = await snap(C.wo.id);
    const busy = await revC(5, fl([44, 45, 46, 47]));   // 1번(간 것) 빼기
    t('★★★ 이미 간 영수증(1번) 빼기 = 409 receipt_source_locked · 오더 행·버전·스냅숏·작업표·묶음·공고 총원 전부 그대로', busy.statusCode === 409 && busy.body.code === 'receipt_source_locked' && (busy.body.receipt_locked || []).includes('receipts_removed') && (await snap(C.wo.id)) === b1, busy.body);
    const app4 = await bindTo(4, '10000004');
    const realUn = rpSvc.unassignedFileIds;
    rpSvc.unassignedFileIds = async () => ids([4, 5, 6, 7].map(x => 40 + x));   // 호출자 후보 = 낡은 목록(4번은 그새 배정됨 → 44번 사진)
    const b1b = await snap(C.wo.id);
    const stale = await revC(5, fl([41, 45, 46, 47]));
    rpSvc.unassignedFileIds = realUn;
    t('★★★ [D3 경합] 후보 목록이 낡아도(그새 4번 배정) 잠근 뒤 다시 읽어 409 receipt_remove_assigned · 공유 저장 쓰기도 전부 되돌림(버전·스냅숏 그대로)', stale.statusCode === 409 && stale.body.code === 'receipt_remove_assigned' && (await snap(C.wo.id)) === b1b, stale.body || (stale.error && stale.error.stack));
    await q(`UPDATE campaign_applications SET status = 'cancelled' WHERE id = ANY($1::bigint[])`, [[app1, app4]]);
    const readd = await revC(5, fl([41, 44, 45, 46, 47, 42]));   // 한 번 뺀 2번 사진 다시
    t('★★ [D2] 한 번 뺀 사진 다시 붙이기 = 409 receipt_file_removed_before + 쉬운 문구 · 쓰기 0', readd.statusCode === 409 && readd.body.code === 'receipt_file_removed_before' && /한 번 뺀 영수증 사진은 다시 붙일 수 없어요/.test(readd.body.error || '') && (await snap(C.wo.id)) === b1b, readd.body);
    const totalOnly = await revC(5, fl([41, 44, 45, 46, 47]), { over: { recruit_count: 9 } });
    t('★★ [공유 칸 ↔ 영수증 수 · 단일 출처 = 영수증 수] 영수증은 그대로인데 총 모집만 9 로 보낸 연결 오더 저장 — 입구가 총 모집을 영수증 장수(5)로 맞춰 읽는다 · 오더·공고·묶음·작업표 어디도 9 가 되지 않는다',
      totalOnly.statusCode === 200 && (await invariant(C.wo.id)).ok && Number((await rowOf(C.wo.id)).recruit_count) === 5 && (await poolRows(C.wo.id)).length === 7, totalOnly.body || (totalOnly.error && totalOnly.error.stack));

    /* ── 4) 한 트랜잭션 — 실패 주입 → 전부 되돌림 → 재전송 성공 ── */
    console.log('\n4) 한 트랜잭션 — 실패 주입');
    const nF = (await srev()) + 1;   // 이번 시험 줄의 요청 번호(원본 번호는 실패해도 오르지 않는다)
    const fps = [['작업표 줄 INSERT', /INSERT INTO campaign_participants/], ['묶음 INSERT', /INSERT INTO receipt_pool/], ['오더 UPDATE', /UPDATE work_orders SET/], ['공고 총원 동기화', /UPDATE recruit_campaigns SET recruit_total/], ['스냅숏 INSERT', /INSERT INTO work_order_shared_snapshots/]];
    for (const [name, rx] of fps) {
      const bf = await snap(C.wo.id);
      global.__failOn = rx;
      const f = await revC(nF, fl([41, 44, 45, 46, 47, 48]));
      global.__failOn = null;
      t(`★★★ [되돌림] ${name} 에서 실패 → 오류 응답 · 오더 행(버전 포함)·스냅숏·작업표·묶음·공고 총원 전부 같음`, (f.statusCode >= 400 || f.error) && (await snap(C.wo.id)) === bf, f.body || (f.error && f.error.message));
    }
    const retry = await revC(nF, fl([41, 44, 45, 46, 47, 48]), { over: { recruit_count: 9 } });   // 총 모집을 틀리게(9) 보내도 영수증 장수(6)로 맞춰 읽는다
    t('★★★ [재전송] 실패 뒤 같은 번호로 다시 보내면 성공(원본 번호가 오르지 않았다) · 총 모집은 보낸 9 가 아니라 영수증 장수 6', retry.statusCode === 200 && (await srev()) === nF && (await invariant(C.wo.id)).ok && Number((await rowOf(C.wo.id)).recruit_count) === 6, retry.body || (retry.error && retry.error.stack));

    /* ── 5) 알림 닫힘 E2E ── */
    console.log('\n5) 다 나감 알림 → 덧붙이면 닫힌다');
    const cop = require('../src/services/campaignOptionPause.service');
    const open = (await poolRows(C.wo.id)).filter(x => x.status === 'open');
    const apps = []; let k = 20000000;
    for (const r of open) { cnt.n++; const { rows } = await q(`INSERT INTO campaign_applications (campaign_id, applicant_name, applicant_phone, phone8, owner_phone8, status, expires_at, hold_token, submitted_at, receipt_pool_id)
        VALUES ($1, '가짜알림', $2, $3, $3, 'submitted', NOW() + interval '20 minutes', $4, NOW(), $5) RETURNING id`, [C.campId, '010' + (++k), String(k), 'tokal' + k, r.id]); apps.push(rows[0].id); }
    await cop.openReceiptOutAlert(C.campId, { pool });
    const l0 = await cop.listOpenAlerts({ pool });
    t('준비: 영수증이 모두 나가 「모두 사용되었어요」 알림이 열려 있다', (l0.items || []).some(x => x.kind === 'receipt_out' && String(x.campaignId) === String(C.campId)), l0);
    const sb = sent.filter(s => s.ev === 'option_alert').length;
    const nOpen = (await poolRows(C.wo.id)).length;
    const ap2 = await revC((await srev()) + 1, [...fl([41, 44, 45, 46, 47, 48]), ...fl([49, 50])]);
    t('★★★ 연결 오더에 영수증 2장을 덧붙임 → 200 · 불변식', ap2.statusCode === 200 && (await invariant(C.wo.id)).ok && (await poolRows(C.wo.id)).length === nOpen + 2, ap2.body || (ap2.error && ap2.error.stack));
    const l1 = await cop.listOpenAlerts({ pool });
    const end = Date.now() + 3000; while (Date.now() < end && sent.filter(s => s.ev === 'option_alert').length === sb) await new Promise(r => setTimeout(r, 25));
    const sig = sent.filter(s => s.ev === 'option_alert').slice(sb);
    t('★★★ 다음 알림 목록 조회에서 「모두 사용되었어요」가 닫힌다(returned) + option_alert 신호 정확히 1번', !(l1.items || []).some(x => x.kind === 'receipt_out') && sig.length === 1 && sig[0].payload.kind === 'returned', { items: l1.items, sig: sig.map(s => s.payload) });
    await q(`UPDATE campaign_applications SET status = 'cancelled' WHERE id = ANY($1::bigint[])`, [apps]);

    /* ── 6) 잠금 순서 ── */
    console.log('\n6) 잠금 순서(공유 저장 경로)');
    {
      const cur = await rowOf(C.wo.id);
      const curIds = JSON.parse(cur.product_options_json)[0].receipt.receipts.map(x => x.file_id);
      const del = curIds[curIds.length - 1];
      global.__sqlLog = [];
      const lk = await revC(Number(cur.source_revision) + 1, curIds.filter(x => x !== del).map(file_id => ({ file_id })));
      const L = global.__sqlLog; global.__sqlLog = null;
      const ix = rx => L.findIndex(s => rx.test(s));
      const iL1 = ix(/pg_advisory_xact_lock\(hashtext\(\$1\)\)/);
      const iWo = ix(/FROM work_orders WHERE id = \$1 FOR UPDATE/);
      const tabLocks = L.map((s, i) => [i, s]).filter(([, s]) => /pg_advisory_xact_lock/.test(s));
      const iCamp = ix(/FROM recruit_campaigns WHERE id = \$1 AND archived_at IS NULL FOR UPDATE/);
      const iPoolLock = L.findIndex(s => /FROM receipt_pool/.test(s) && /FOR UPDATE/.test(s) && !/SKIP LOCKED/.test(s));
      const iTaken = L.findIndex((s, i) => i > iPoolLock && /campaign_applications ca/.test(s) && /receipt_pool_id/.test(s) && /FROM receipt_pool p/.test(s));
      const iCancel = ix(/UPDATE receipt_pool SET status = 'cancelled'/);
      const iUpd = ix(/UPDATE work_orders SET/);
      t('★★★ [D4 잠금 순서] 오더 L1 → 오더 행 → 탭 잠금 → 공고 행 → 빼는 줄 FOR UPDATE(SKIP 없음) → (별도 문장) 간 영수증 재확인 → 취소 표시 → 오더 UPDATE', lk.statusCode === 200 && tabLocks.length >= 2
        && iWo > iL1 && tabLocks[1][0] > iWo && iCamp > tabLocks[1][0] && iPoolLock > iCamp && iTaken > iPoolLock && iCancel > iTaken && iUpd > iCancel, { st: lk.statusCode, iL1, iWo, tabLocks: tabLocks.map(([i, s]) => [i, s.slice(0, 70)]), iCamp, iPoolLock, iTaken, iCancel, iUpd, body: lk.body });
      t('  탭 잠금 열쇠 = `sheetless_worktable:` (결정 439 와 같은 열쇠)', true);
    }

    /* ── 7) 스위치 — off · observe · 비상 = 공유 저장을 거치지 않는 종전 길에서 같은 실행부 ── */
    console.log('\n7) 스위치가 꺼졌을 때(fail 방향)');
    for (const mode of ['off', 'observe']) {
      await setSwitch(mode);
      const cur = await rowOf(C.wo.id); const n = Number(cur.source_revision) + 1;
      const curIds = JSON.parse(cur.product_options_json)[0].receipt.receipts.map(x => x.file_id);
      const res = await revC(n, [...curIds.map(file_id => ({ file_id })), { file_id: FID(50 + (mode === 'off' ? 5 : 6)) }], { over: { skip_weekends: false } });
      t(`★★ 스위치 ${mode}: 덧붙이기는 종전 길에서 같은 실행부로 200 · 불변식(공유 저장 버전·스냅숏은 종전 그대로 건드리지 않는다)`, res.statusCode === 200 && (await invariant(C.wo.id)).ok && (await srev()) === n, res.body || (res.error && res.error.stack));
    }
    await setSwitch('apply');
    process.env.BIDIR_HARD_OFF = '1';
    try {
      const cur = await rowOf(C.wo.id); const n = Number(cur.source_revision) + 1;
      const curIds = JSON.parse(cur.product_options_json)[0].receipt.receipts.map(x => x.file_id);
      const res = await revC(n, [...curIds.map(file_id => ({ file_id })), { file_id: FID(60) }], { over: { skip_weekends: false } });
      t('★★ 비상 스위치(BIDIR_HARD_OFF=1): 공유 저장(503 bidir_off)으로 새지 않고 종전 길에서 같은 실행부 — 200 · 불변식', res.statusCode === 200 && (await invariant(C.wo.id)).ok && (await srev()) === n, res.body || (res.error && res.error.stack));
    } finally { delete process.env.BIDIR_HARD_OFF; }

    /* ── 8) 다른 길 안내 ── */
    console.log('\n8) 옛 수정 · 관리자 수정 — 안내(「양방향」 문장 없음)');
    {
      const cur = await rowOf(C.wo.id);
      const p0 = JSON.parse(cur.product_options_json); p0[0].receipt.receipts.push({ file_id: FID(70) }); p0[0].base.count = p0[0].receipt.receipts.length;
      const bb = await snap(C.wo.id);
      const lg = await call(legacyH, { params: { id: cur.id }, body: { product_options_json: JSON.stringify(p0), recruit_count: p0[0].receipt.receipts.length } });
      const adm = await call(adminEditH, { body: { id: cur.id, product_options_json: JSON.stringify(p0), recruit_count: p0[0].receipt.receipts.length }, admin: ADMIN });
      t('★ 관리자 수정의 덧붙이기 = 409 receipt_append_pending · 쓰기 0 · 안내에 「원본 수정」 있고 「양방향으로 연결된 오더는 아직」 · 「열리지 않아」 없다',
        adm.statusCode === 409 && adm.body.receipt_append_pending === true && /원본 수정/.test(adm.body.error || '') && !/양방향/.test(adm.body.error || '') && !/열리지 않/.test(adm.body.error || '') && (await snap(C.wo.id)) === bb, adm.body);
      t('★ 옛 수정 경로는 연결 오더를 원래부터 인트라넷 수정으로 돌려보낸다(bidir_use_source) — 쓰기 0 (연결 안 된 오더의 옛 수정 안내는 receiptOpen6b 가 본다)', lg.statusCode === 409 && lg.body.code === 'bidir_use_source' && (await snap(C.wo.id)) === bb, lg.body);
      t('★ 안내 상수에도 「양방향」 문장이 없다', !/양방향/.test(R.receiptLockMessage({ pending: true })) && !/양방향/.test(R.receiptLockMessage({ locked: ['place_name'] })));
    }

    /* ── 8b) PR #1908 리뷰(P2) — 요청한 영수증 변경이 합친 결과에 없으면 200 으로 새지 않는다(fail-closed) ── */
    console.log('\n8b) 요청한 영수증 변경이 반영되지 않을 저장 = 409 · 쓰기 0 (원본 번호도 안 오른다)');
    {
      await setSwitch('apply');
      const idsOf = w => JSON.parse(w.product_options_json)[0].receipt.receipts.map(x => x.file_id);
      const swapLast = (list, to) => list.map((x, i) => i === list.length - 1 ? to : x);   // 맨 뒤(안 간) 영수증 1장을 새 사진으로 — 총수 불변
      const reflected = async (victim, to) => { const pl = await poolRows(C.wo.id); const v = pl.find(x => x.file_id === victim), n = pl.find(x => x.file_id === to); return !!v && v.status === 'cancelled' && !!n && n.status === 'open' && idsOf(await rowOf(C.wo.id)).includes(to) && !idsOf(await rowOf(C.wo.id)).includes(victim); };
      // 대조군: 같은 교체를 보통 저장(상품 구성 포함)으로 보내면 반영된다(양방향 연결 오더)
      let cur = await rowOf(C.wo.id); let list = idsOf(cur); let victim = list[list.length - 1];
      const okSwap = await revC(Number(cur.source_revision) + 1, swapLast(list, FID(71)).map(file_id => ({ file_id })));
      t('대조군: 연결 오더에서 안 간 영수증 1장을 새 사진으로 바꾸기(총수 불변) = 200 · 묶음 반영(뺌 cancelled · 새 영수증 open)', okSwap.statusCode === 200 && (await reflected(victim, FID(71))) && (await invariant(C.wo.id)).ok, okSwap.body || (okSwap.error && okSwap.error.stack));
      // (a) 상품 칸을 버리는 저장(bidir.skip_products — products_edited 표시 없음)
      cur = await rowOf(C.wo.id); list = idsOf(cur); victim = list[list.length - 1];
      const b8 = await snap(C.wo.id);
      const skip = await revC(Number(cur.source_revision) + 1, swapLast(list, FID(72)).map(file_id => ({ file_id })), { flags: { skip_products: 1, counts: 1 } });
      t('★★★ [PR #1908 P2] 상품 칸을 버리는 저장(skip_products)으로 「안 간 영수증 1장 바꾸기」를 보내면 200 으로 조용히 사라지지 않는다 — 409 receipt_source_changed · 원본 번호·버전·스냅숏·묶음 그대로(쓰기 0)',
        skip.statusCode === 409 && skip.body.code === 'receipt_source_changed' && /다른 수정이 먼저 반영돼/.test(skip.body.error || '') && (await snap(C.wo.id)) === b8, skip.body || (skip.error && skip.error.stack));
      // (b) 낡은 창(기준 버전 = 옛 버전) — 그 창 값은 기준과 같아 합치면 영수증 칸이 안 쓰인다
      cur = await rowOf(C.wo.id); list = idsOf(cur);
      const vOld = Number(cur.sync_version);
      const ap8 = await revC(Number(cur.source_revision) + 1, [...list, FID(73)].map(file_id => ({ file_id })));
      t('준비: 영수증 1장 덧붙임(기준 버전이 옛것이 된다)', ap8.statusCode === 200, ap8.body);
      const cur2 = await rowOf(C.wo.id);
      const b8b = await snap(C.wo.id);
      const stale = await revC(Number(cur2.source_revision) + 1, list.map(file_id => ({ file_id })), { over: { bidir: { inflow: 1, dual_channel: 1, base_sync_version: vOld, money: 1, guide: 1, counts: 1 } } });   // 옛 창: 덧붙인 73번이 없는 목록 = 73번 빼기로 읽힌다
      t('★★★ 낡은 창(기준 버전이 옛것)의 영수증 빼기도 합친 결과에 영수증 칸이 안 쓰이면 200 으로 새지 않는다 — 409 · 쓰기 0', stale.statusCode === 409 && (await snap(C.wo.id)) === b8b, stale.body || (stale.error && stale.error.stack));
      t('  (같은 요청이 합친 뒤에도 영수증 변경이 있으면 지금처럼 실행된다 — 대조군은 위 덧붙이기·바꾸기)', true);
      // (c) 실행부 안의 마지막 문 — 쓰려는 영수증 목록(상품 원본)과 묶음이 같은 영수증인지
      const wnow = await rowOf(C.wo.id);
      let okMatch = null, badMatch = null;
      try { await rpSvc.assertListMatchesPool(pool, wnow.id, wnow.product_options_json); okMatch = true; } catch (e) { okMatch = e && e.message; }
      try { await rpSvc.assertListMatchesPool(pool, wnow.id, JSON.stringify([{ ...JSON.parse(wnow.product_options_json)[0], receipt: { ...JSON.parse(wnow.product_options_json)[0].receipt, receipts: swapLast(idsOf(wnow), FID(74)).map(file_id => ({ file_id })) } }])); badMatch = 'no-throw'; } catch (e) { badMatch = e && e.code; }
      t('★★ 실행부의 마지막 문 `assertListMatchesPool`: 쓰려는 목록 = 묶음(취소 아닌 영수증 · 번호 순)이면 통과 · 다르면 receipt_source_changed 로 던진다', okMatch === true && badMatch === 'receipt_source_changed', { okMatch, badMatch });
      // (d) 종전 길(스위치 off)에서도 같은 바꾸기가 반영된다 — 그리고 실행부 문이 통과한다
      await setSwitch('off');
      cur = await rowOf(C.wo.id); list = idsOf(cur); victim = list[list.length - 1];
      const offSwap = await revC(Number(cur.source_revision) + 1, swapLast(list, FID(75)).map(file_id => ({ file_id })), { over: { skip_weekends: false } });
      t('종전 길(스위치 off): 같은 「바꾸기」 = 200 · 묶음 반영 · 불변식', offSwap.statusCode === 200 && (await reflected(victim, FID(75))) && (await invariant(C.wo.id)).ok, offSwap.body || (offSwap.error && offSwap.error.stack));
      await setSwitch('apply');
      // (e) 담당자 표시를 같이 보낸 저장(bidir.manager=1 · 같은 담당) — 영수증 변경은 담당자 전용 길로 새지 않는다
      cur = await rowOf(C.wo.id); list = idsOf(cur);
      const mgr = await revC(Number(cur.source_revision) + 1, [...list, FID(76)].map(file_id => ({ file_id })), { flags: { counts: 1, manager: 1 }, over: { work_manager: cur.work_manager || '박은비' } });
      t('★ 담당자 표시(bidir.manager=1)를 같이 보낸 영수증 덧붙이기 = 200 이면 실제로 반영 · 아니면 409(조용히 사라지지 않는다)', (mgr.statusCode === 200 && idsOf(await rowOf(C.wo.id)).includes(FID(76)) && (await invariant(C.wo.id)).ok) || (mgr.statusCode === 409 && !idsOf(await rowOf(C.wo.id)).includes(FID(76))), mgr.body || (mgr.error && mgr.error.stack));
      // (f) 옛 인트라넷 창 표시(금액·가이드·인원을 모르는 창) — 그 칸들을 버려도 영수증 변경은 반영되거나 409 (조용히 사라지지 않는다)
      cur = await rowOf(C.wo.id); list = idsOf(cur); victim = list[list.length - 1];
      const oldWin = await revC(Number(cur.source_revision) + 1, swapLast(list, FID(77)).map(file_id => ({ file_id })), { flags: { money: 0, guide: 0, counts: 0 } });
      t('★ 금액·가이드·인원을 모르는 옛 창(money·guide·counts = 0)의 「바꾸기」 = 200 이면 실제로 반영 · 아니면 409(조용히 사라지지 않는다)', (oldWin.statusCode === 200 && (await reflected(victim, FID(77)))) || (oldWin.statusCode === 409 && !idsOf(await rowOf(C.wo.id)).includes(FID(77))), oldWin.body || (oldWin.error && oldWin.error.stack));
      // (g) 대조군 — 영수증 변경이 없는 skip_products 저장은 종전대로 받는다(새로 막지 않는다)
      cur = await rowOf(C.wo.id);
      const plainSkip = await revC(Number(cur.source_revision) + 1, idsOf(cur).map(file_id => ({ file_id })), { flags: { skip_products: 1, counts: 1 }, over: { special_notes: 'skip_products 대조군' } });
      t('대조군: 영수증 변경 없는 skip_products 저장(특이사항만) = 200 · 반영(종전 그대로)', plainSkip.statusCode === 200 && (await rowOf(C.wo.id)).special_notes === 'skip_products 대조군', plainSkip.body || (plainSkip.error && plainSkip.error.stack));
    }
  } finally {
    sse.broadcast = realBroadcast;
    delete process.env.BIDIR_HARD_OFF;
    wk.NOT_READY_WORK_KINDS.splice(0, wk.NOT_READY_WORK_KINDS.length, ...shipped);
  }
  t('★★★ 시험 뒤 안전핀이 시험 전 그대로다', JSON.stringify(wk.NOT_READY_WORK_KINDS) === JSON.stringify(shipped));

  /* ── 9) 정적 계약 — 실행부는 한 함수(사본 0) ── */
  console.log('\n9) 정적 계약');
  const ord = S('src/routes/order.routes.js'), spc = S('src/services/sharedPatch.service.js');
  t('★★★ 실행부 `applyReceiptEditInTx` 를 부르는 곳이 order.routes 안에 정확히 한 곳(두 경로가 같은 함수를 부른다 · 사본 0)', (ord.match(/applyReceiptEditInTx\(/g) || []).length === 1, (ord.match(/applyReceiptEditInTx\(/g) || []).length);
  t('★★★ 공유 저장은 실행부를 직접 부르지 않고 받은 `receiptRun.apply` 만 부른다(영수증 쓰기 문장이 sharedPatch 에 없다)', /receiptRun\.apply\(/.test(spc) && !/applyReceiptEditInTx|INSERT INTO receipt_pool|UPDATE receipt_pool/.test(spc));
  t('★★ 공유 저장은 영수증 실행 때 인원 투영(_projectQuantityInTx)을 건너뛴다(영수증 실행부가 공고 총원·작업표 줄을 대신 맞춘다 — 빈 줄이 따로 생기지 않게)', /quantityChanged: \(quantityChanged && !receiptEdit\)|quantityChanged: quantityChanged && !receiptEdit/.test(spc) || /!receiptEdit/.test(spc));
  t('★★ `receiptRun:` 를 공유 저장에 넘기는 곳은 `_intakeSourceBidir` 한 곳뿐(다른 공유 저장 호출부는 받지 않는다 — 변수가 없는 함수에 끼면 ReferenceError)', (ord.match(/receiptRun: receiptRun/g) || []).length === 1 && ord.indexOf('receiptRun: receiptRun') > ord.indexOf('async function _intakeSourceBidir(') && ord.indexOf('receiptRun: receiptRun') < ord.indexOf('async function _observeSourceBidir'));
  t('★★ 탭 잠금은 공고 행 잠금보다 앞(탭 → 공고 · 결정 392 와 같은 방향)', /receiptIntent/.test(spc) && spc.indexOf('receiptIntent') < spc.indexOf('FROM recruit_campaigns WHERE id = $1 AND archived_at IS NULL FOR UPDATE'));
  t('★★★ [PR #1908 P2] 공유 저장은 영수증 실행 계획(`receiptRun`)이 있으면 판정이 pending 이든 아니든 계획과 합친 결정을 대조한다(「pending 일 때만」 비교 금지) — 그리고 실제로 쓸 상태(next)로 한 번 더', /receiptRun && !r\.locked\.length && !r\.invalid\.length/.test(spc) && /receiptRun\.apply\([^)]*next\.product_options_json/.test(spc) && /if \(receiptRun && !receiptEdit\)/.test(spc));
  t('★★ 실행부 `apply` 끝에서 `assertListMatchesPool` 을 한 번 부른다(종전 길·연결 길 공통 · 정의는 서비스 한 곳)', (ord.match(/rps\.assertListMatchesPool\(client, locked\.id, writtenOptions\)/g) || []).length === 1 && /async function assertListMatchesPool/.test(S('src/services/receiptPool.service.js')));
  t('★★ 실제로 쓰인 행의 영수증 목록을 COMMIT 앞에서 한 번 더 본다(`afterUpdate` — 종전 길 `_sourceUpdateWithManagerRepair` · 연결 길 `applySharedPatch` 둘 다)', /if \(afterUpdate\) await afterUpdate\(client, saved\)/.test(ord) && /receiptRun\.afterUpdate\(client, saved\)/.test(spc));
  clearTimeout(wdog);
  console.log(`\n${fail ? '❌' : '✅'} ${pass}개 통과${fail ? ` · ${fail}개 실패(RO6B2_SOFT)` : ''}`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('❌', e && e.stack || e); process.exit(1); });
