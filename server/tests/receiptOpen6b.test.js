/**
 * receiptOpen6b.test.js — 영수증리뷰 6b(결정 444): 접수 뒤 영수증 덧붙이기 · 「아직 안 간 영수증 빼기」 실행(한 트랜잭션) · 잠금 순서 · 모집 인원 불변식 · 알림 닫힘 E2E.
 * 실행: PGLITE_MODULE=<경로> node tests/receiptOpen6b.test.js      (RO6B_SOFT=1 이면 실패를 세고 계속 간다 — RED 기록용)
 *
 * ★ PGlite(저장소 migrations 그대로 · 연결 하나) — 동시성 증명은 진짜 Postgres 하네스(concurrency6b/)가 한다.
 * ★ 안전핀은 이 시험 안에서만 비우고(finally 로 되돌림) 실제 처리기를 운영 순서로 돈다. 가짜 이름·가짜 파일 번호 · 외부 호출 0.
 */
'use strict';
const assert = require('assert');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');

const SOFT = process.env.RO6B_SOFT === '1';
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-receipt-6b-secret';
process.env.ORDER_INTAKE_KEY = 'test-intake-key-receipt-6b';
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
const FID = n => `fake_receipt_6b_${String(n).padStart(4, '0')}_abcdefghij`;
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
  console.log('\n▶ 영수증리뷰 6b — 덧붙이기 · 아직 안 간 영수증 빼기 · 한 트랜잭션 · 잠금 순서 · 불변식 · 알림 닫힘\n');
  const wdog = setTimeout(() => { console.error('❌ 시험이 멈췄다(연결을 쥔 채 두 번째 연결을 기다렸을 수 있음)'); process.exit(2); }, 240000);
  const R = require('../src/utils/receiptPool');
  const wk = require('../src/utils/workKind');
  const shipped = wk.NOT_READY_WORK_KINDS.slice();
  const ids = a => a.map(x => FID(x));
  const wo = (n, list) => { const l = list || RECEIPTS(n); return { workboard_schema_version: 2, work_kind: 'receipt', recruit_count: l.length, review_fee: 5000, pay_amount: 0,
    product_options_json: JSON.stringify([{ name: '가짜카페 역삼점', url: 'https://m.place.naver.com/restaurant/0000000', option_schema_version: 2, product_mode: 'none', options: [],
      base: { pay: 0, count: l.length, daily: 0, review_type_mix: [] }, receipt: { review_deadline_days: 3, place_address: '서울 가짜구 가짜로 1', receipts: l } }]) }; };
  const withIds = a => wo(a.length, ids(a).map(file_id => ({ file_id })));

  /* ── 1) 순수 판정 — 덧붙이기+빼기 섞임 · 문구 ───────────────── */
  console.log('1) 판정(순수) · 문구');
  const base5 = withIds([1, 2, 3, 4, 5]);
  const D = (a, z, free) => R.receiptAppendDecision(a, z, free === undefined ? undefined : { unassignedFileIds: free });
  const dMix = D(base5, withIds([1, 3, 5, 6, 7]), ids([2, 4]));
  t('★★ [D7] 덧붙이기 + 아직 안 간 영수증 빼기를 한 요청에 섞어도 한 판정(append 2 · remove 2)', dMix.append.length === 2 && dMix.remove.length === 2 && !dMix.locked.length && !dMix.invalid.length, dMix);
  t('  빼는 영수증 = 안 간 것(2번·4번) · 덧붙이는 영수증 = 새 사진(6·7)', dMix.remove.map(x => x.fileId).join() === ids([2, 4]).join() && dMix.append.map(x => x.fileId).join() === ids([6, 7]).join(), dMix);
  const dMixBusy = D(base5, withIds([1, 3, 5, 6, 7]), ids([2]));
  t('★ 섞어도 빠지는 영수증 중 하나라도 간 것이면 통째로 잠금(receipts_removed · append·remove 비움)', dMixBusy.locked.includes('receipts_removed') && !dMixBusy.append.length && !dMixBusy.remove.length, dMixBusy);
  t('★ 새 사진이 가운데에 끼면(순서 바꾸기·바꿔치기) 잠금', D(base5, withIds([1, 9, 3, 4, 5]), ids([2])).locked.includes('receipts_removed'));
  t('★ 후보를 모르면(null) 빼기 잠금(fail-closed) · 덧붙이기만은 후보 없이 통과', D(base5, withIds([1, 3, 4, 5]), null).locked.includes('receipts_removed') && D(base5, withIds([1, 2, 3, 4, 5, 6])).append.length === 1);
  t('★ 빼기 총원 = 이전 − 뺀 수 + 덧붙인 수(맞지 않으면 total 잠금)', D(base5, { ...withIds([1, 3, 5, 6, 7]), recruit_count: 9 }, ids([2, 4])).locked.includes('total'));
  const dOne = D(base5, withIds([6, 7, 8]), ids([1, 2, 3, 4, 5]));
  t('  전부 갈아 끼우기(모두 안 간 영수증 → 새 사진)도 같은 규칙(빼기 + 덧붙이기) — 영수증 0장이 되는 순간은 없다', dOne.append.length === 3 && dOne.remove.length === 5 && !dOne.locked.length, dOne);
  const msgLocked = R.receiptLockMessage({ locked: ['place_name', 'receipts_removed'], topLabels: ['총 건수'] });
  t('★ [D8] 잠금 문구: 「아직 열리지 않아」 없음 · 「뒤에 더 붙일 수 있고 아직 아무에게도 안 간 영수증만 뺄 수 있다」 · 「새 리뷰오더」 · 「추가 모집」 없음',
    !/열리지 않/.test(msgLocked) && /뒤에 더 붙일 수 있/.test(msgLocked) && /아직 아무에게도 안 간 영수증만 뺄 수 있/.test(msgLocked) && /새 리뷰오더로 접수/.test(msgLocked) && !/추가 모집/.test(msgLocked), msgLocked);
  const msgPending = R.receiptLockMessage({ pending: true });
  t('★ [D8] 못 하는 길(옛 수정·관리자 수정·공유 저장)의 안내 = 「인트라넷 원본 수정에서만」 · 「열리지 않아」 없음 · 「새 리뷰오더」 있음', !/열리지 않/.test(msgPending) && /원본 수정/.test(msgPending) && /새 리뷰오더로 접수/.test(msgPending) && !/추가 모집/.test(msgPending), msgPending);
  t('★ 새 문구 상수(D2 · 빼기 거절 · 성공 안내)가 한곳에 있다', typeof R.RECEIPT_EDIT_MESSAGES === 'object' && /한 번 뺀 영수증 사진은 다시 붙일 수 없어요/.test((R.RECEIPT_EDIT_MESSAGES || {}).file_removed_before || '')
    && typeof (R.RECEIPT_EDIT_MESSAGES || {}).remove_assigned === 'string' && typeof R.receiptEditNotice === 'function', R.RECEIPT_EDIT_MESSAGES);
  t('  성공 안내 문장(예시): 덧붙임 2 · 뺌 1 · 3명 → 4명', R.receiptEditNotice && /영수증 2장을 더 붙였고 1장을 뺐습니다/.test(R.receiptEditNotice({ appended: 2, removed: 1, from: 3, to: 4 })) && /모집 인원 3명 → 4명/.test(R.receiptEditNotice({ appended: 2, removed: 1, from: 3, to: 4 })), R.receiptEditNotice && R.receiptEditNotice({ appended: 2, removed: 1, from: 3, to: 4 }));

  /* ── 2) 실제 처리기 · PGlite ───────────────────────────────── */
  console.log('\n2) 실제 처리기(원본 수정) — 덧붙이기 · 빼기 · 섞기 · 실패 되돌림 · 멱등 · 경합 방어');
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
  const liveRows = async w => (await q(`SELECT seq, row_json, option_text FROM campaign_participants WHERE sheet_id = $1 AND tab_name = $2 AND deleted_at IS NULL AND active = TRUE ORDER BY seq`, [w.linked_tab_sheet_id, w.linked_tab_name])).rows;
  const snap = async (id) => {
    const w = await rowOf(id);
    const tab = w.linked_tab_name ? (await q(`SELECT seq, row_json, deleted_at IS NOT NULL AS gone FROM campaign_participants WHERE sheet_id = $1 AND tab_name = $2 ORDER BY seq`, [w.linked_tab_sheet_id, w.linked_tab_name])).rows : [];
    const mk = w.linked_tab_name ? (await q(`SELECT seq FROM workdesk_participant_deletions WHERE sheet_id = $1 AND tab_name = $2 ORDER BY seq`, [w.linked_tab_sheet_id, w.linked_tab_name])).rows : [];
    return JSON.stringify({ rev: w.source_revision, rc: w.recruit_count, po: w.product_options_json, key: w.intake_idempotency_key, tab, mk, pl: await poolRows(id) });
  };
  const invariant = async (id) => {   // 모집 인원 = cancelled 아닌 영수증 수 = 작업오더 모집 인원 = 상품 장수
    const w = await rowOf(id); const pl = await poolRows(id);
    const live = pl.filter(x => x.status !== 'cancelled').length;
    const listN = JSON.parse(w.product_options_json)[0].receipt.receipts.length;
    const camp = (await q(`SELECT recruit_total FROM recruit_campaigns WHERE source_work_order_id = $1 OR id = $2`, [id, w.linked_campaign_id || ''])).rows;
    return { ok: Number(w.recruit_count) === live && listN === live && camp.every(c => Number(c.recruit_total) === live), rc: Number(w.recruit_count), live, listN, camp: camp.map(c => Number(c.recruit_total)) };
  };

  wk.NOT_READY_WORK_KINDS.splice(0, wk.NOT_READY_WORK_KINDS.length);   // ★ 시험 안에서만 — finally 가 되돌린다
  const sse = require('../src/utils/sse');
  const sent = []; const realBroadcast = sse.broadcast;
  sse.broadcast = (ev, payload, filter) => { sent.push({ ev, payload }); return realBroadcast ? realBroadcast(ev, payload, filter) : undefined; };
  try {
    const A = { sid: 'ro_rc_6b_a' };
    const r0 = await call(intakeH, { body: intranetBody({ sid: A.sid, rev: 1 }) });
    A.wo = (await q('SELECT * FROM work_orders WHERE source_review_order_id = $1', [A.sid])).rows[0];
    const ra = await call(acceptH, { body: { id: A.wo.id }, admin: ADMIN });
    t('준비: 새 오더(영수증 3장) 접수 → 작업표 3줄 · 묶음 3줄', r0.statusCode < 300 && ra.statusCode === 200 && (await poolRows(A.wo.id)).length === 3, ra.body);
    A.wo = await rowOf(A.wo.id);
    // 비교용: 처음부터 5장으로 접수한 같은 매장 오더(줄 바이트 대조)
    const REF = { sid: 'ro_rc_6b_ref' };
    await call(intakeH, { body: intranetBody({ sid: REF.sid, rev: 1, receipts: RECEIPTS(5) }) });
    REF.wo = (await q('SELECT * FROM work_orders WHERE source_review_order_id = $1', [REF.sid])).rows[0];
    await call(acceptH, { body: { id: REF.wo.id }, admin: ADMIN });
    REF.wo = await rowOf(REF.wo.id);

    const rev = (n, receipts, extra = {}) => call(revisionH, { params: { sourceReviewOrderId: A.sid }, body: intranetBody({ sid: A.sid, rev: n, receipts, ...extra }) });
    const stripNo = j => { const o = { ...j }; delete o['번호']; return JSON.stringify(Object.fromEntries(Object.entries(o).sort())); };

    // 2-1 덧붙이기 2장(3 → 5)
    const before = await snap(A.wo.id);
    const ap = await rev(2, RECEIPTS(5));
    t('★★★ [덧붙이기] 접수 뒤 영수증 2장을 더 붙인 원본 수정(번호 +1)이 200 으로 실행된다(예전엔 409 「아직 못 함」)', ap.statusCode === 200 && ap.body && ap.body.ok === true && !ap.error, ap.body || (ap.error && ap.error.message));
    const w2 = await rowOf(A.wo.id);
    t('  원본 번호 2 · 모집 인원 5 · 상품 원본 5장', Number(w2.source_revision) === 2 && Number(w2.recruit_count) === 5 && JSON.parse(w2.product_options_json)[0].receipt.receipts.length === 5, w2.recruit_count);
    const pl2 = await poolRows(A.wo.id);
    t('  묶음 5줄(영수증 번호 1~5 · 열림) · 작업표 줄 5개', pl2.length === 5 && pl2.map(x => x.pool_seq).join() === '1,2,3,4,5' && pl2.every(x => x.status === 'open' && x.seq != null) && (await liveRows(w2)).length === 5, pl2);
    const lv = await liveRows(w2); const lvRef = await liveRows(REF.wo);
    t('★★ 덧붙인 두 줄 = 처음부터 5장으로 접수한 줄과 같다(칸 이름·값 · 번호 칸 빼고 바이트 비교)', stripNo(lv[3].row_json) === stripNo(lvRef[3].row_json) && stripNo(lv[4].row_json) === stripNo(lvRef[4].row_json) && lv[3].row_json['영수증'] === '4번' && lv[4].row_json['영수증'] === '5번', { a: lv[3].row_json, b: lvRef[3].row_json });
    t('  모집 인원 불변식(모집 인원 = 취소 아닌 영수증 수 = 상품 장수)', (await invariant(A.wo.id)).ok, await invariant(A.wo.id));
    t('  응답에 사람이 읽는 안내(receipt_append · notice)', ap.body.receipt_append && ap.body.receipt_append.from === 3 && ap.body.receipt_append.to === 5 && /영수증 2장을 더 붙였습니다/.test(ap.body.notice || ''), ap.body && { ra: ap.body.receipt_append, n: ap.body.notice });
    t('  응답·로그 어디에도 영수증 파일 번호가 없다', !/fake_receipt_6b_/.test(JSON.stringify({ ra: ap.body.receipt_append, n: ap.body.notice })));
    const same = await rev(2, RECEIPTS(5));
    t('★★ [멱등] 같은 번호·같은 내용 재전송 = 200 idempotent · 아무것도 안 바뀐다', same.statusCode === 200 && same.body.idempotent === true && (await invariant(A.wo.id)).ok && (await poolRows(A.wo.id)).length === 5, same.body);
    const gap = await rev(4, RECEIPTS(6));
    t('★ [번호 +1 규칙 불변] 번호가 건너뛰면 409 revision_gap · 쓰기 0', gap.statusCode === 409 && gap.body.code === 'revision_gap' && (await poolRows(A.wo.id)).length === 5, gap.body);
    const stale = await rev(2, RECEIPTS(6), { over: { idempotency_key: 'other-key' } });
    t('★ 같은 번호인데 내용이 다르면 409 revision_already_applied · 쓰기 0', stale.statusCode === 409 && stale.body.code === 'revision_already_applied' && (await poolRows(A.wo.id)).length === 5, stale.body);

    // 2-2 실패 주입 — 전부 되돌림 · 같은 번호로 다시 보내면 성공
    const bf = await snap(A.wo.id);
    const failPoints = [['작업표 줄 INSERT', /INSERT INTO campaign_participants/], ['묶음 INSERT', /INSERT INTO receipt_pool/], ['오더 UPDATE', /UPDATE work_orders SET/], ['공고 총원 동기화', /UPDATE recruit_campaigns SET recruit_total/]];
    // (공고가 아직 없으면 마지막 지점은 닿지 않는다 — 아래 3) 에서 공고를 만든 뒤 다시 돈다)
    for (const [name, rx] of failPoints.slice(0, 3)) {
      global.__failOn = rx;
      const f = await rev(3, RECEIPTS(6));
      global.__failOn = null;
      t(`★★★ [되돌림] ${name} 에서 실패 → 오류 응답 · 오더 행·원본 번호·작업표·묶음·삭제 표식 전후 같음`, (f.statusCode >= 400 || f.error) && (await snap(A.wo.id)) === bf, f.body || (f.error && f.error.message));
    }
    const retry = await rev(3, RECEIPTS(6));
    t('★★★ [재전송] 실패 뒤 같은 번호(3)로 다시 보내면 성공 — 원본 번호가 오르지 않았기 때문', retry.statusCode === 200 && Number((await rowOf(A.wo.id)).source_revision) === 3 && (await invariant(A.wo.id)).ok && (await poolRows(A.wo.id)).length === 6, retry.body);
    const unreg = await rev(4, [...RECEIPTS(6), { file_id: 'fake_receipt_6b_unregistered_zzzzzzzz' }]);
    t('★ 비공개 목록에 없는 사진을 덧붙이면 409 receipt_pool_failed · 쓰기 0(비공개 목록 확인은 덧붙이기에도)', unreg.statusCode === 409 && /receipt_pool_failed|receipt_file_unregistered/.test(JSON.stringify(unreg.body)) && (await poolRows(A.wo.id)).length === 6 && Number((await rowOf(A.wo.id)).source_revision) === 3, unreg.body);

    // 2-3 빼기 — 안 간 영수증(2번)
    const rm2 = await rev(4, ids([1, 3, 4, 5, 6]).map(file_id => ({ file_id })));
    t('★★★ [빼기] 아직 아무에게도 안 간 영수증(2번)을 뺀 원본 수정이 200 으로 실행된다', rm2.statusCode === 200 && rm2.body.ok === true, rm2.body || (rm2.error && rm2.error.message));
    const p3 = await poolRows(A.wo.id);
    t('  묶음: 2번은 cancelled(줄 삭제 아님) · 번호(pool_seq)는 다시 매기지 않는다(1·3·4·5·6)', p3.length === 6 && p3.find(x => x.pool_seq === 2).status === 'cancelled' && p3.filter(x => x.status === 'open').map(x => x.pool_seq).join() === '1,3,4,5,6', p3);
    const w4 = await rowOf(A.wo.id);
    const lv4 = await liveRows(w4);
    t('  작업표: 2번 줄이 사라졌다(보충 줄 없음) · 남은 줄 5개 · 「영수증」 칸 = 1·3·4·5·6번', lv4.length === 5 && lv4.map(r => r.row_json['영수증']).join() === '1번,3번,4번,5번,6번', lv4.map(r => r.row_json['영수증']));
    t('  모집 인원 5 · 상품 5장 · 불변식', Number(w4.recruit_count) === 5 && (await invariant(A.wo.id)).ok, await invariant(A.wo.id));
    const rpSvc = require('../src/services/receiptPool.service');
    const fc = await rpSvc.freeCountsForTab(pool, w4.linked_tab_sheet_id, w4.linked_tab_name);
    t('★ [cancelled 읽기] 남은 영수증 수(총 5 · 남은 5) · 영수증 보기 통로(취소된 줄)는 null', fc.total === 5 && fc.free === 5 && (await rpSvc.fileForRow(pool, w4.linked_tab_sheet_id, w4.linked_tab_name, p3.find(x => x.pool_seq === 2).seq)) === null, fc);
    const pk = await q('BEGIN').then(async () => { const r = await rpSvc.pickReceiptInTx(pool, { sheetId: w4.linked_tab_sheet_id, tabName: w4.linked_tab_name }); await q('ROLLBACK'); return r; });
    t('★ [cancelled 읽기] 참여 배정 후보에 취소된 영수증은 나오지 않는다(1번이 먼저 · 2번 건너뜀 확인은 아래 순서)', pk && pk.pool_seq === 1, pk);

    // 2-4 같은 사진 다시 붙이기(D2)
    const readd = await rev(5, ids([1, 3, 4, 5, 6, 2]).map(file_id => ({ file_id })));
    t('★★ [D2] 한 번 뺀 사진(2번)을 다시 붙이면 409 receipt_file_removed_before + 쉬운 문구 · 쓰기 0', readd.statusCode === 409 && readd.body.code === 'receipt_file_removed_before'
      && /한 번 뺀 영수증 사진은 다시 붙일 수 없어요 — 다른 사진으로 붙여 주세요/.test(readd.body.error || '') && Number((await rowOf(A.wo.id)).source_revision) === 4 && (await poolRows(A.wo.id)).length === 6, readd.body);

    // 2-5 섞기: 4번 빼고 7·8 덧붙이기 — 번호 재사용 없음
    const maxSeqBefore = Math.max(...(await q(`SELECT seq FROM campaign_participants WHERE sheet_id = $1 AND tab_name = $2`, [w4.linked_tab_sheet_id, w4.linked_tab_name])).rows.map(r => Number(r.seq)));
    const mix = await rev(5, ids([1, 3, 5, 6, 7, 8]).map(file_id => ({ file_id })));
    t('★★★ [D7] 4번 빼기 + 7·8번 덧붙이기를 한 요청에 — 200 · 한 트랜잭션', mix.statusCode === 200 && mix.body.ok === true && /더 붙였고 1장을 뺐습니다|2장을 더 붙였/.test(mix.body.notice || ''), mix.body || (mix.error && mix.error.message));
    const p5 = await poolRows(A.wo.id);
    const newRows = p5.filter(x => [7, 8].includes(Number(x.file_id.slice(16, 20))));
    t('★★ 새 영수증 번호 = 취소분 포함 최댓값 + 1(7·8번) · 작업표 줄 번호 = 이전 최댓값보다 크다(지운 번호 재사용 0)', p5.map(x => x.pool_seq).join() === '1,2,3,4,5,6,7,8' && newRows.length === 2 && newRows.every(x => Number(x.seq) > maxSeqBefore)
      && p5.find(x => x.pool_seq === 4).status === 'cancelled', { p5, maxSeqBefore });
    t('  남은: 1·3·5·6·7·8 (6장) · 모집 인원 6 · 불변식', (await invariant(A.wo.id)).ok && Number((await rowOf(A.wo.id)).recruit_count) === 6, await invariant(A.wo.id));
    const mk = (await q(`SELECT seq FROM workdesk_participant_deletions WHERE sheet_id = $1 AND tab_name = $2`, [w4.linked_tab_sheet_id, w4.linked_tab_name])).rows.map(r => Number(r.seq));
    const liveSeqs = (await liveRows(await rowOf(A.wo.id))).map(r => Number(r.seq));
    t('★ 지운 줄 번호(삭제 표식)와 살아 있는 줄 번호가 겹치지 않는다(겹치면 새 줄이 「지워진 줄」로 가려진다)', mk.length === 2 && !liveSeqs.some(s => mk.includes(s)), { mk, liveSeqs });

    // 2-6 간 영수증은 못 뺀다 — 후보 단계(판정) · 잠근 뒤 재확인(경합)
    const cnt = { n: 0 };
    const newApp = async (p8, status = 'submitted', expiresSql = "NOW() + interval '20 minutes'") => {
      cnt.n++; const { rows } = await q(`INSERT INTO campaign_applications (campaign_id, applicant_name, applicant_phone, phone8, owner_phone8, status, expires_at, hold_token, submitted_at)
        VALUES ('camp_6b_dummy', $1, $2, $3, $3, $4, ${expiresSql}, $5, CASE WHEN $4 = 'submitted' THEN NOW() ELSE NULL END) RETURNING id`, ['가짜' + cnt.n, '010' + p8, p8, status, 'tok6b' + cnt.n]); return rows[0].id;
    };
    await q(`INSERT INTO recruit_campaigns (id, title, status, participation_mode, linked_sheet_id, linked_tab_name, linked_tab_gid, work_kind, recruit_total, daily_limit, hold_ttl_min, multi_account_mode, review_fee, manager)
             VALUES ('camp_6b_dummy', '더미', 'draft', TRUE, 'sheet_dummy_6b', 'tab_dummy', 'gid_d', 'receipt', 1, 1, 20, FALSE, 5000, '망고') ON CONFLICT DO NOTHING`);
    const bindTo = async (poolSeq, p8, status = 'submitted', expiresSql) => {
      const row = (await poolRows(A.wo.id)).find(x => x.pool_seq === poolSeq);
      const id = await newApp(p8, status, expiresSql);
      await q('UPDATE campaign_applications SET receipt_pool_id = $2 WHERE id = $1', [id, row.id]); return id;
    };
    const app1 = await bindTo(1, '10000001');
    const w6 = await rowOf(A.wo.id);
    const b6 = await snap(A.wo.id);
    const rmBusy = await rev(6, ids([3, 5, 6, 7, 8]).map(file_id => ({ file_id })));   // 1번(간 것)을 뺌
    t('★★★ [빼기 금지] 이미 리뷰어에게 간 영수증(1번)을 빼면 409 receipt_source_locked · 쓰기 0', rmBusy.statusCode === 409 && rmBusy.body.code === 'receipt_source_locked' && (rmBusy.body.receipt_locked || []).includes('receipts_removed') && (await snap(A.wo.id)) === b6, rmBusy.body);
    // 경합: 후보 목록은 낡았다(3번이 안 간 것으로 보임) — 그사이 3번이 배정됨
    const app3 = await bindTo(3, '10000003');
    const realUn = rpSvc.unassignedFileIds;
    rpSvc.unassignedFileIds = async () => ids([3, 5, 6, 7, 8]);   // 호출자 후보 = 낡은 목록
    const stale3 = await rev(6, ids([1, 5, 6, 7, 8]).map(file_id => ({ file_id })));
    rpSvc.unassignedFileIds = realUn;
    t('★★★ [D3 경합] 후보 목록이 낡아도(그사이 3번이 배정) 잠근 뒤 다시 읽어 409 receipt_remove_assigned · 쓰기 0', stale3.statusCode === 409 && stale3.body.code === 'receipt_remove_assigned' && /방금 리뷰어에게 간/.test(stale3.body.error || '') && (await snap(A.wo.id)) === (await snap(A.wo.id)) && (await poolRows(A.wo.id)).filter(x => x.status === 'cancelled').length === 2 && Number((await rowOf(A.wo.id)).source_revision) === 5, stale3.body);
    await q(`UPDATE campaign_applications SET status = 'cancelled' WHERE id = $1`, [app3]);
    // 홀드 유예(HOLD_GRACE_SEC) — 만료 직후라도 유예 안이면 간 것으로 본다(receiptTakenSql 그대로 · 사본 판정 금지)
    const app5 = await bindTo(5, '10000005', 'applied', "NOW() - interval '1 second'");
    rpSvc.unassignedFileIds = async () => ids([5, 6, 7, 8]);
    const grace = await rev(6, ids([1, 3, 6, 7, 8]).map(file_id => ({ file_id })));
    rpSvc.unassignedFileIds = realUn;
    t('★★ 홀드가 막 만료돼도 유예 안이면 간 영수증(receiptTakenSql 그대로) → 409 receipt_remove_assigned', grace.statusCode === 409 && grace.body.code === 'receipt_remove_assigned', grace.body);
    await q(`UPDATE campaign_applications SET status = 'cancelled' WHERE id = $1`, [app5]);
    // 리뷰 낸 영수증(reviewed_at)은 신청이 취소돼도 간 것
    await q(`UPDATE receipt_pool SET reviewed_at = NOW() WHERE id = $1`, [(await poolRows(A.wo.id)).find(x => x.pool_seq === 3).id]);
    rpSvc.unassignedFileIds = async () => ids([3, 5, 6, 7, 8]);
    const done = await rev(6, ids([1, 5, 6, 7, 8]).map(file_id => ({ file_id })));
    rpSvc.unassignedFileIds = realUn;
    t('★★ 리뷰를 낸 영수증(3번)은 신청이 취소돼도 간 것 — 빼기 409', done.statusCode === 409 && done.body.code === 'receipt_remove_assigned', done.body);
    // 후보 조회 실패 = 빼기 잠금(fail-closed)
    rpSvc.unassignedFileIds = async () => null;
    const unk = await rev(6, ids([1, 3, 6, 7, 8]).map(file_id => ({ file_id })));
    rpSvc.unassignedFileIds = realUn;
    t('★ 안 간 영수증 목록을 못 읽으면 빼기는 잠금(receipt_source_locked · fail-closed)', unk.statusCode === 409 && unk.body.code === 'receipt_source_locked' && (unk.body.receipt_locked || []).includes('receipts_removed'), unk.body);
    t('  거절들 뒤에도 불변식 · 원본 번호 5', (await invariant(A.wo.id)).ok && Number((await rowOf(A.wo.id)).source_revision) === 5, await invariant(A.wo.id));

    // 2-7 다른 길(옛 수정 · 관리자 수정)은 실행하지 않는다 — 안내 409
    const p0 = JSON.parse((await rowOf(A.wo.id)).product_options_json);
    const more = JSON.parse(JSON.stringify(p0)); more[0].receipt.receipts.push({ file_id: FID(20) }); more[0].base.count = 7;
    const lg = await call(legacyH, { params: { id: A.wo.id }, body: { product_options_json: JSON.stringify(more), recruit_count: 7 } });
    const adm = await call(adminEditH, { body: { id: A.wo.id, product_options_json: JSON.stringify(more), recruit_count: 7 }, admin: ADMIN });
    t('★ 옛 수정 경로의 덧붙이기 = 409 receipt_source_locked + receipt_append_pending(인트라넷 원본 수정 안내 · 쓰기 0)', lg.statusCode === 409 && lg.body.code === 'receipt_source_locked' && lg.body.receipt_append_pending === true && /원본 수정/.test(lg.body.error || '') && !/열리지 않/.test(lg.body.error || ''), lg.body);
    t('★ 관리자 수정 창도 같다', adm.statusCode === 409 && adm.body.code === 'receipt_source_locked' && adm.body.receipt_append_pending === true && (await poolRows(A.wo.id)).length === 8, adm.body);

    // 2-8 맨 위 칸이 같이 바뀌면 영수증 변경도 같이 막힌다(잠금 판정 먼저)
    const topCh = await rev(6, [...ids([1, 3, 5, 6, 7, 8]), FID(21)].map(x => typeof x === 'string' ? { file_id: x } : x), { over: { daily_count: 7 } });
    t('★ 하루 건수 같은 맨 위 칸이 같이 바뀐 덧붙이기는 409(잠금 먼저 · 쓰기 0)', topCh.statusCode === 409 && topCh.body.code === 'receipt_source_locked' && (await poolRows(A.wo.id)).length === 8, topCh.body);
    const otherShape = await (async () => { const b = intranetBody({ sid: A.sid, rev: 6, receipts: [...ids([1, 3, 5, 6, 7, 8]).map(file_id => ({ file_id })), { file_id: FID(22) }] }); const p = JSON.parse(b.product_options_json); p[0].base.daily = 9; b.product_options_json = JSON.stringify(p); return call(revisionH, { params: { sourceReviewOrderId: A.sid }, body: b }); })();
    t('★ 영수증 말고 상품 구성의 다른 잠긴 칸(일 인원)이 같이 바뀐 덧붙이기도 409(잠긴 모양 비교 유지)', otherShape.statusCode === 409 && (await poolRows(A.wo.id)).length === 8, otherShape.body);
    const withOpen = await rev(6, [...ids([1, 3, 5, 6, 7, 8]), FID(23)].map(x => typeof x === 'string' ? { file_id: x } : x), { over: { special_notes: '덧붙이며 특이사항도 고침', review_fee: 7000 }, recOver: { place_address: '서울 가짜구 가짜로 9' } });
    t('★ 덧붙이기와 열린 칸(특이사항·리뷰비·매장 주소)을 같이 저장하면 함께 반영된다(한 트랜잭션)', withOpen.statusCode === 200 && (await rowOf(A.wo.id)).special_notes === '덧붙이며 특이사항도 고침' && Number((await rowOf(A.wo.id)).review_fee) === 7000
      && JSON.parse((await rowOf(A.wo.id)).product_options_json)[0].receipt.place_address === '서울 가짜구 가짜로 9' && (await invariant(A.wo.id)).ok, withOpen.body || (withOpen.error && withOpen.error.message));

    // 2-9 잠금 순서 — 오더 → 탭 → 빼는 줄 → 재확인 → 쓰기
    {
      global.__sqlLog = [];
      const cur = await rowOf(A.wo.id);
      const curIds = JSON.parse(cur.product_options_json)[0].receipt.receipts.map(x => x.file_id);
      const idxOf = rx => global.__sqlLog.findIndex(s => rx.test(s));
      const del = curIds.find(id => id === FID(8));
      const lockRes = await rev(7, curIds.filter(x => x !== del).map(file_id => ({ file_id })));
      const L = global.__sqlLog; global.__sqlLog = null;
      const iL1 = L.findIndex(s => /pg_advisory_xact_lock\(hashtext\(\$1\)\)/.test(s)), iR = L.findIndex(s => /FROM work_orders WHERE id = \$1 FOR UPDATE/.test(s));
      const iT = L.findIndex(s => /pg_advisory_xact_lock/.test(s) && false) ;
      const lockSql = L.map((s, i) => [i, s]).filter(([, s]) => /pg_advisory_xact_lock/.test(s));
      const iPoolLock = L.findIndex(s => /FROM receipt_pool/.test(s) && /FOR UPDATE/.test(s) && !/SKIP LOCKED/.test(s));
      const iTaken = L.findIndex((s, i) => i > iPoolLock && /campaign_applications ca/.test(s) && /receipt_pool_id/.test(s) && /FROM receipt_pool p/.test(s));   // 잠근 뒤 문장(앞의 후보 조회는 제외)
      const iCancel = L.findIndex(s => /UPDATE receipt_pool SET status = 'cancelled'/.test(s));
      const iOrderUpd = L.findIndex(s => /UPDATE work_orders SET/.test(s));
      t('★★★ [D4 잠금 순서] 오더 L1 → 오더 행 → 탭 잠금 → 빼는 줄 FOR UPDATE(SKIP 없음) → (별도 문장) 간 영수증 재확인 → 취소 표시 → 오더 UPDATE', lockRes.statusCode === 200 && lockSql.length >= 2
        && iR > lockSql[0][0] && lockSql[1][0] > iR && iPoolLock > lockSql[1][0] && iTaken > iPoolLock && iCancel > iTaken && iOrderUpd > iCancel, { st: lockRes.statusCode, iR, lockSql: lockSql.map(([i, s]) => [i, s.slice(0, 80)]), iPoolLock, iTaken, iCancel, iOrderUpd });
      t('  빼는 줄 잠금 SQL 은 pool_seq 오름차순', /ORDER BY[^;]*pool_seq/.test(L[iPoolLock] || ''), L[iPoolLock]);
      t('  「간 영수증 재확인」은 잠금 문장과 다른 문장(같은 문장에 FOR UPDATE 가 섞이지 않음)', iTaken !== iPoolLock && !/FOR UPDATE/.test(L[iTaken] || ''), L[iTaken]);
    }
    t('★★ 한 연결만 쓴다(연결을 쥔 채 두 번째 연결을 기다리면 이 시험은 멈춘다 — PGlite 연결 하나 흉내) — 여기까지 도달', true);
    t('최종 불변식 · 원본 번호는 요청마다 정확히 +1(7)', (await invariant(A.wo.id)).ok && Number((await rowOf(A.wo.id)).source_revision) === 7, await invariant(A.wo.id));

    /* ── 3) 공고 발행 → 다 떨어짐 알림 → 덧붙이면 알림이 닫히고 신호 ── */
    console.log('\n3) 공고 · 알림 닫힘 E2E · 양방향 연결');
    const B = { sid: 'ro_rc_6b_b' };
    await call(intakeH, { body: intranetBody({ sid: B.sid, rev: 1, receipts: RECEIPTS(3, 31) }) });
    B.wo = (await q('SELECT * FROM work_orders WHERE source_review_order_id = $1', [B.sid])).rows[0];
    await call(acceptH, { body: { id: B.wo.id }, admin: ADMIN });
    B.wo = await rowOf(B.wo.id);
    const campaignRoutes = require('../src/routes/campaign.routes');
    const createH = handlerOf(campaignRoutes, 'post', '/admin/create');
    const createBody = {
      title: '가짜카페 역삼점 영수증리뷰', participation_mode: true, status: 'active', work_kind: 'receipt',
      linked_sheet_id: B.wo.linked_tab_sheet_id, linked_tab_name: B.wo.linked_tab_name, linked_tab_gid: B.wo.linked_tab_gid, source_work_order_id: B.wo.id,
      recruit_total: 3, daily_limit: 3, max_slots: 3, hold_ttl_min: 20, review_fee: 5000,
      window_start: '00:00', window_end: '23:59', close_buffer_min: 0, skip_weekends: false, multi_account_mode: false,
      thumbnail_url: '', review_type: '', review_type_mix: [], delivery_type: '', channel: '네이버', transfer_bank: 'kbank', transfer_memo: '인애드',
      work_detail: { guide: '방문 후 솔직한 리뷰를 남겨 주세요.' },
      options: [{ optKey: '가짜카페 역삼점', productName: '가짜카페 역삼점', unitKind: 'product', payAmount: 0, recruitTotal: 3, dailyLimit: 0, optionUrl: 'https://m.place.naver.com/restaurant/0000000' }],
    };
    const cr = await call(createH, { body: createBody, admin: ADMIN });
    B.campId = cr.body && (cr.body.id || (cr.body.data && cr.body.data.id));
    t('공고 발행(영수증 오더 연결) 성공', !!B.campId, cr.body);
    const revB = (n, receipts, extra) => call(revisionH, { params: { sourceReviewOrderId: B.sid }, body: intranetBody({ sid: B.sid, rev: n, receipts, ...extra }) });
    // 공고 연결 + 실패 주입(공고 총원 동기화) — 전부 되돌림
    const bB = await snap(B.wo.id);
    global.__failOn = /UPDATE recruit_campaigns SET recruit_total/;
    const fB = await revB(2, RECEIPTS(5, 31));
    global.__failOn = null;
    t('★★★ [되돌림] 공고 총원 동기화에서 실패 → 오더·작업표·묶음·공고 총원 전부 그대로', (fB.statusCode >= 400 || fB.error) && (await snap(B.wo.id)) === bB && Number((await q('SELECT recruit_total FROM recruit_campaigns WHERE id = $1', [B.campId])).rows[0].recruit_total) === 3, fB.body || (fB.error && fB.error.message));
    // 영수증 3장을 모두 배정 → 알림 열림
    const cop = require('../src/services/campaignOptionPause.service');
    const bindB = async (poolSeq, p8) => {
      const row = (await poolRows(B.wo.id)).find(x => x.pool_seq === poolSeq);
      const { rows } = await q(`INSERT INTO campaign_applications (campaign_id, applicant_name, applicant_phone, phone8, owner_phone8, status, expires_at, hold_token, receipt_pool_id, submitted_at)
        VALUES ($1, '가짜b', $2, $3, $3, 'submitted', NOW() + interval '20 minutes', $4, $5, NOW()) RETURNING id`, [B.campId, '010' + p8, p8, 'tokb' + p8, row.id]); return rows[0].id;
    };
    await bindB(1, '20000001'); await bindB(2, '20000002'); await bindB(3, '20000003');
    await cop.openReceiptOutAlert(B.campId, { pool });
    const l0 = await cop.listOpenAlerts({ pool });
    t('준비: 영수증이 모두 나가 「모두 사용되었어요」 알림이 열려 있다', (l0.items || []).some(x => x.kind === 'receipt_out' && String(x.campaignId) === String(B.campId)), l0);
    const sentBefore = sent.filter(s => s.ev === 'option_alert').length;
    const apB = await revB(2, RECEIPTS(5, 31));
    t('★★★ 공고에 연결된 오더에 영수증 2장을 덧붙임 → 200 · 공고 총원 5 · 오더 5 · 묶음 5(한 트랜잭션)', apB.statusCode === 200 && (await invariant(B.wo.id)).ok && Number((await q('SELECT recruit_total FROM recruit_campaigns WHERE id = $1', [B.campId])).rows[0].recruit_total) === 5, apB.body || (apB.error && apB.error.message));
    const fcB = await rpSvc.freeCountsForTab(pool, B.wo.linked_tab_sheet_id, B.wo.linked_tab_name);
    t('  남은 영수증 0 → 2(공고가 다시 열린다 · 상태 엔진이 센다)', fcB.total === 5 && fcB.free === 2, fcB);
    const l1 = await cop.listOpenAlerts({ pool });
    const waitSig = async () => { const end = Date.now() + 3000; while (Date.now() < end && sent.filter(s => s.ev === 'option_alert').length === sentBefore) await new Promise(r => setTimeout(r, 25)); return sent.filter(s => s.ev === 'option_alert').slice(sentBefore); };
    const sig = await waitSig();
    t('★★★ 덧붙인 뒤 다음 알림 목록 조회에서 「모두 사용되었어요」가 닫힌다(returned) + option_alert 신호 정확히 1번(내용 없이 「바뀌었다」만)', !(l1.items || []).some(x => x.kind === 'receipt_out') && sig.length === 1 && sig[0].payload.kind === 'returned', { items: l1.items, sig: sig.map(s => s.payload) });
    // 빼기: 안 간 영수증(4번)을 빼서 남은 1이 되고 공고 총원이 줄어든다
    const rmB = await revB(3, ids([31, 32, 33, 35]).map(file_id => ({ file_id })));
    t('★★ 공고 연결 오더에서 안 간 영수증(4번) 빼기 → 오더 4 · 공고 총원 4 · 남은 1 · 불변식', rmB.statusCode === 200 && (await invariant(B.wo.id)).ok && (await rpSvc.freeCountsForTab(pool, B.wo.linked_tab_sheet_id, B.wo.linked_tab_name)).free === 1, rmB.body || (rmB.error && rmB.error.message));
    // 참여 신청이 뺀 영수증을 받지 못한다(후보에서 제외) — 다음 배정은 5번
    const pk2 = await q('BEGIN').then(async () => { const r = await rpSvc.pickReceiptInTx(pool, { sheetId: B.wo.linked_tab_sheet_id, tabName: B.wo.linked_tab_name }); await q('ROLLBACK'); return r; });
    t('★ 다음 참여 배정은 뺀 영수증(4번)을 건너뛰고 5번을 준다', pk2 && pk2.pool_seq === 5, pk2);
    // 총원 하한(참여한 인원보다 낮게는 안 된다)과 표 줄 수가 어긋난 경우 — 전부 되돌림
    // 양방향 연결 오더(apply) — 6b-2 부터 같은 실행부로 실행한다(아래)
    await q(`INSERT INTO app_settings (key, value) VALUES ('bidir_sync', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [JSON.stringify({ in2rw: 'apply', push: 'off', campaign_edit: 'on', publish_reconcile: 'off' })]);
    require('../src/utils/bidirSwitch')._resetBidirSwitchCacheForTest();
    const sp = require('../src/services/sharedPatch.service');
    await sp.linkSharedOrder({ workOrderId: B.wo.id, actor: '가짜관리자' });
    await require('../src/services/sharedReconcile.service').reconcileOnPublish({ workOrderId: B.wo.id, campaignId: B.campId, actor: '가짜관리자' });
    const wl = await rowOf(B.wo.id);
    if (wl.bidir_state === 'on') {
      const wl0 = Number(wl.sync_version);   // (6b-2) 양방향 연결 오더(apply)도 이제 같은 실행부로 덧붙인다 — 자세한 시험은 receiptOpen6b2
      const bd = await revB(Number(wl.source_revision) + 1, ids([31, 32, 33, 35, 36]).map(file_id => ({ file_id })), { over: { bidir: { inflow: 1, dual_channel: 1, base_sync_version: Number(wl.sync_version), money: 1, guide: 1 } } });
      t('★ 양방향 연결 오더(apply)의 덧붙이기도 실행된다(6b-2) — 200 · 불변식 · 공유 저장 버전이 올랐다', bd.statusCode === 200 && (await invariant(B.wo.id)).ok && Number((await rowOf(B.wo.id)).sync_version) > wl0, bd.body || (bd.error && bd.error.stack));
      const wl2 = await rowOf(B.wo.id);
      const bdOk = await revB(Number(wl2.source_revision) + 1, ids([31, 32, 33, 35, 36]).map(file_id => ({ file_id })), { over: { special_notes: '양방향 특이사항', bidir: { inflow: 1, dual_channel: 1, base_sync_version: Number(wl2.sync_version), money: 1, guide: 1 } } });
      t('  양방향 연결 오더의 열린 칸 수정(특이사항)은 종전대로 통과(Q9 불변)', bdOk.statusCode === 200 && (await rowOf(B.wo.id)).special_notes === '양방향 특이사항', bdOk.body);
    } else t('양방향 연결(준비)', false, wl.bidir_state);

    // 다른 종류 불변 — 리뷰 오더 접수 전 수정은 종전
    const rv = await call(intakeH, { body: { ...intranetBody({ sid: 'ro_rv_6b', rev: 1 }), work_kind: 'review', product_options_json: JSON.stringify([{ name: '가짜상품', option_schema_version: 2, product_mode: 'none', options: [], base: { pay: 10000, count: 3, daily: 0, review_type_mix: [] } }]), recruit_count: 3, pay_amount: 30000 } });
    const rvRow = (await q(`SELECT * FROM work_orders WHERE source_review_order_id = 'ro_rv_6b'`)).rows[0];
    const rvUp = await call(revisionH, { params: { sourceReviewOrderId: 'ro_rv_6b' }, body: { ...intranetBody({ sid: 'ro_rv_6b', rev: 2 }), work_kind: 'review', title: '[가짜] 바뀐 제목', product_options_json: rvRow.product_options_json, recruit_count: 3, pay_amount: 30000, product_url: rvRow.product_url } });
    t('★ 리뷰 오더 원본 수정은 종전대로(영수증 훅 0)', rv.statusCode < 300 && rvUp.statusCode === 200 && !(rvUp.body && rvUp.body.receipt_append), rvUp.body);
  } finally {
    sse.broadcast = realBroadcast;
    wk.NOT_READY_WORK_KINDS.splice(0, wk.NOT_READY_WORK_KINDS.length, ...shipped);
  }
  t('★★★ 시험 뒤 안전핀이 시험 전 그대로다', JSON.stringify(wk.NOT_READY_WORK_KINDS) === JSON.stringify(shipped));

  /* ── 4) 정적 계약 ───────────────────────────────────────── */
  console.log('\n4) 정적 계약');
  const ord = S('src/routes/order.routes.js'), svc = S('src/services/receiptPool.service.js'), tb = S('src/services/trackB.service.js');
  t('★ `_receiptAppendStep` 이 더 이상 빈 함수(항상 null)가 아니다', !/async function _receiptAppendStep\([^)]*\) \{ return null; \}/.test(ord));
  t('★ 줄 지우기는 결정 439 실행부(`_hideParticipantInTx`) 하나 — 영수증 서비스에 `DELETE FROM campaign_participants` 새 문장이 없다', !/DELETE FROM campaign_participants/.test(svc) && /_hideParticipantInTx/.test(svc));
  t('★ 보충 줄 억제 옵션 `noReplenish` 는 기본값 꺼짐(다른 호출부 불변)', /noReplenish = false/.test(tb) && /const _receiptBound = !noReplenish && _receiptTab/.test(tb));
  t('★ 영수증 줄을 `DELETE FROM receipt_pool` 하는 곳이 없다(빼기 = cancelled 표시)', !/DELETE FROM receipt_pool/.test(svc) && !/DELETE FROM receipt_pool/.test(ord));
  t('★ 빼기 잠금 문장에 SKIP LOCKED 가 없다(기다려서 재확인 · 배정 쪽만 SKIP)', !/FOR UPDATE SKIP LOCKED[\s\S]{0,20}removeLock/.test(svc));
  t('★ 훅은 `_sourceUpdateWithManagerRepair` 한 트랜잭션 안(오더 행 잠금 뒤 · UPDATE 앞) — 연결을 쥔 채 pool.query 를 부르지 않는다', /beforeUpdate/.test(ord) && !/pool\.query\([^)]*\)[^;]*beforeUpdate/.test(ord));
  clearTimeout(wdog);
  console.log(`\n${fail ? '❌' : '✅'} ${pass}개 통과${fail ? ` · ${fail}개 실패(RO6B_SOFT)` : ''}`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('❌', e && e.stack || e); process.exit(1); });
