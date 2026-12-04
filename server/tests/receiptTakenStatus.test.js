/**
 * receiptTakenStatus.test.js — 영수증리뷰: 인트라넷 원본 수정 창이 「이미 리뷰어에게 간 영수증」을 알아보도록
 * 리뷰웹 `/intake/source/:id/shared` 응답에 영수증별 상태(`receipt_status: [{file_id, taken}]`)를 싣는다.
 * 판정 = `receiptTakenSql` 한 곳(빼기 실행부 · 남은 영수증 수와 같은 SQL) — 사본 판정 금지.
 * 실행: node tests/receiptTakenStatus.test.js   (RTS_SOFT=1 이면 실패를 세고 계속 간다 — RED 기록용)
 * ★ PGlite · 가짜 이름·가짜 파일 번호 · 외부 호출 0.
 */
'use strict';
const assert = require('assert');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');

const SOFT = process.env.RTS_SOFT === '1';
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-receipt-taken-secret';
process.env.ORDER_INTAKE_KEY = 'test-intake-key-receipt-taken';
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
const FID = n => `fake_receipt_ts_${String(n).padStart(4, '0')}_abcdefghij`;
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
  console.log('\n▶ 영수증별 「리뷰어에게 감」 상태 — /shared 응답 receipt_status\n');
  const wdog = setTimeout(() => { console.error('❌ 시험이 멈췄다'); process.exit(2); }, 120000);
  const wk = require('../src/utils/workKind');
  const shipped = wk.NOT_READY_WORK_KINDS.slice();
  const db = await openDb();
  const pool = poolOf(db);
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  const q = (s, p) => pool.query(s, p);
  await q(`INSERT INTO app_settings (key, value) VALUES ('worktable_template', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(TEMPLATE)]);
  for (let i = 1; i <= 20; i++) await q(`INSERT INTO receipt_review_files (file_id, source, mime_type, created_by) VALUES ($1, 'test', 'image/png', 'test') ON CONFLICT DO NOTHING`, [FID(i)]);
  const orders = require('../src/routes/order.routes');
  const intakeH = handlerOf(orders, 'post', '/intake');
  const revisionH = handlerOf(orders, 'put', '/intake/source/:sourceReviewOrderId');
  const sharedH = handlerOf(orders, 'get', '/intake/source/:sourceReviewOrderId/shared');
  const acceptH = orders.handlers.orderAdminAccept;
  const ADMIN = { name: '가짜관리자', role: 'master', id: 1, username: 'fake-admin' };
  const call = async (h, { body = {}, params = {}, query = {}, headers = {}, admin } = {}) => {
    const res = fakeRes(); let err = null;
    const req = { body, params, query, headers: { 'x-intake-key': process.env.ORDER_INTAKE_KEY, ...headers }, ip: '127.0.0.1', get: () => '', path: '/x', method: 'GET', ...(admin ? { admin, user: admin } : {}) };
    await h(req, res, e => { err = e; });
    if (err) res.error = err;
    return res;
  };
  const poolRows = async id => (await q('SELECT id, pool_seq, seq, file_id, status FROM receipt_pool WHERE work_order_id = $1 ORDER BY pool_seq', [id])).rows;
  const shared = sid => call(sharedH, { params: { sourceReviewOrderId: sid }, query: { caps: 'delivery,manager,tiers' } });
  const statusOf = res => (res.body && Array.isArray(res.body.receipt_status) ? res.body.receipt_status : []);
  const takenIds = res => statusOf(res).filter(x => x.taken === true).map(x => x.file_id).sort();

  wk.NOT_READY_WORK_KINDS.splice(0, wk.NOT_READY_WORK_KINDS.length);   // ★ 시험 안에서만 — 끝에서 되돌린다
  try {
    const A = { sid: 'ro_rc_ts_a' };
    const r0 = await call(intakeH, { body: intranetBody({ sid: A.sid, rev: 1, receipts: RECEIPTS(6) }) });
    A.wo = (await q('SELECT * FROM work_orders WHERE source_review_order_id = $1', [A.sid])).rows[0];
    const ra = await call(acceptH, { body: { id: A.wo.id }, admin: ADMIN });
    t('준비: 영수증 6장 오더 접수', r0.statusCode < 300 && ra.statusCode === 200 && (await poolRows(A.wo.id)).length === 6, ra.body);
    const rows = await poolRows(A.wo.id);
    const byNo = n => rows.find(x => x.pool_seq === n);

    // 1) 아무도 안 받음
    const s1 = await shared(A.sid);
    t('★★★ [필드] 영수증 오더의 /shared 응답에 receipt_status 가 있다(영수증 수만큼 · 번호 순 · 모양 {file_id, taken})',
      s1.statusCode === 200 && Array.isArray(s1.body.receipt_status) && statusOf(s1).length === 6
      && statusOf(s1).every((x, i) => Object.keys(x).sort().join() === 'file_id,taken' && x.file_id === FID(i + 1) && typeof x.taken === 'boolean'), s1.body && s1.body.receipt_status);
    t('  아무에게도 안 갔으면 전부 taken:false', statusOf(s1).every(x => x.taken === false), statusOf(s1));

    // 2) 갈래별
    const cnt = { n: 0 };
    await q(`INSERT INTO recruit_campaigns (id, title, status, participation_mode, linked_sheet_id, linked_tab_name, linked_tab_gid, work_kind, recruit_total, daily_limit, hold_ttl_min, multi_account_mode, review_fee, manager)
             VALUES ('camp_ts_dummy', '더미', 'draft', TRUE, 'sheet_dummy_ts', 'tab_dummy', 'gid_d', 'receipt', 1, 1, 20, FALSE, 5000, '망고') ON CONFLICT DO NOTHING`);
    const bindTo = async (poolSeq, status, expiresSql) => {
      cnt.n++; const p8 = String(10000000 + cnt.n);
      const { rows: ins } = await q(`INSERT INTO campaign_applications (campaign_id, applicant_name, applicant_phone, phone8, owner_phone8, status, expires_at, hold_token, submitted_at, receipt_pool_id)
        VALUES ('camp_ts_dummy', $1, $2, $3, $3, $4, ${expiresSql}, $5, CASE WHEN $4 = 'submitted' THEN NOW() ELSE NULL END, $6) RETURNING id`,
        ['가짜신청자' + cnt.n, '010' + p8, p8, status, 'tokts' + cnt.n, byNo(poolSeq).id]);
      return ins[0].id;
    };
    await bindTo(1, 'submitted', "NOW() + interval '20 minutes'");        // 제출 확정
    await bindTo(2, 'applied', "NOW() + interval '10 minutes'");          // 살아 있는 홀드
    const a3 = await bindTo(3, 'applied', "NOW() - interval '1 second'"); // 막 만료 — 유예(30초) 안
    const a4 = await bindTo(4, 'applied', "NOW() - interval '10 minutes'"); // 만료 — 유예 지남
    const a5 = await bindTo(5, 'submitted', "NOW() + interval '20 minutes'");
    await q(`UPDATE campaign_applications SET status = 'cancelled' WHERE id = $1`, [a5]);   // 취소됨 → 돌아옴
    await q(`UPDATE receipt_pool SET reviewed_at = NOW() WHERE id = $1`, [byNo(6).id]);     // 리뷰 냄(신청 없음)
    const s2 = await shared(A.sid);
    const m = Object.fromEntries(statusOf(s2).map(x => [x.file_id, x.taken]));
    t('★★ [제출 확정 신청이 쥠] 1번 = taken:true', m[FID(1)] === true, m);
    t('★★ [살아 있는 홀드] 2번 = taken:true', m[FID(2)] === true, m);
    t('★★ [홀드 만료 직후 · 유예 안] 3번 = taken:true (receiptTakenSql 그대로)', m[FID(3)] === true, m);
    t('★★ [홀드 만료 · 유예 지남] 4번 = taken:false(돌아옴)', m[FID(4)] === false, m);
    t('★★ [신청 취소] 5번 = taken:false(돌아옴)', m[FID(5)] === false, m);
    t('★★ [리뷰를 냄] 6번 = taken:true (신청이 없어도 간 것)', m[FID(6)] === true, m);
    await q(`UPDATE campaign_applications SET status = 'cancelled' WHERE id = $1`, [a3]);
    await q(`UPDATE campaign_applications SET status = 'cancelled' WHERE campaign_id = 'camp_ts_dummy' AND receipt_pool_id = $1`, [byNo(6).id]);
    const s2b = await shared(A.sid);
    t('★ [신청 취소 뒤 · 리뷰 낸 영수증] 6번은 신청과 무관하게 계속 taken:true · 3번은 신청 취소로 false', takenIds(s2b).includes(FID(6)) && !takenIds(s2b).includes(FID(3)), takenIds(s2b));

    // 3) 단일 출처 — 「안 간 영수증」 목록(빼기 후보)과 정확히 보완 관계
    const rpSvc = require('../src/services/receiptPool.service');
    const free = await rpSvc.unassignedFileIds(pool, A.wo.id);
    const notTaken = statusOf(s2b).filter(x => x.taken === false).map(x => x.file_id);
    t('★★★ [단일 출처] taken:false 인 번호 = 빼기 실행부가 쓰는 「안 간 영수증」 목록(unassignedFileIds)과 순서까지 같다', JSON.stringify(notTaken) === JSON.stringify(free), { notTaken, free });

    // 4) 빠진(cancelled) 영수증은 싣지 않는다
    await q(`UPDATE receipt_pool SET status = 'cancelled' WHERE id = $1`, [byNo(4).id]);
    const s4 = await shared(A.sid);
    t('★ [빠진 영수증] cancelled 인 4번은 목록에 없다(영수증 5개)', statusOf(s4).length === 5 && !statusOf(s4).some(x => x.file_id === FID(4)), statusOf(s4).map(x => x.file_id));
    await q(`UPDATE receipt_pool SET status = 'open' WHERE id = $1`, [byNo(4).id]);

    // 5) 개인정보 0 · 파일 번호는 이 오더 것만
    const text = JSON.stringify(s2b.body.receipt_status || []);
    t('★ [개인정보 0] 신청자 이름·전화·신청 번호가 응답 상태 칸에 없다', !/가짜신청자|01000|phone|applicant|hold_token|tokts/.test(text), text.slice(0, 200));
    t('  받은 쪽이 아는 것만: file_id 는 이 오더 영수증 번호뿐', statusOf(s2b).every(x => rows.some(r => r.file_id === x.file_id)));

    // 6) 조회 실패 = 칸 없음(모른다) · 나머지 응답은 그대로 200
    const realTaken = rpSvc.receiptTakenStatusForWorkOrder;
    t('서비스 함수 receiptTakenStatusForWorkOrder 가 있다', typeof realTaken === 'function');
    global.__failOn = /FROM receipt_pool p/;
    const s6 = await shared(A.sid);
    global.__failOn = null;
    t('★★★ [fail 방향] 상태 조회가 실패하면 receipt_status 칸을 싣지 않는다(「안 갔다」로 꾸미지 않음) · 응답은 200 · 다른 칸 그대로', s6.statusCode === 200 && s6.body.ok === true && !('receipt_status' in s6.body) && s6.body.work_order_id === A.wo.id && s6.body.capabilities && s6.body.capabilities.bidir_v1 === true, s6.body);

    // 7) 영수증이 아닌 오더 · 없는 오더
    const N = { sid: 'ro_rc_ts_plain' };
    const rN = await call(intakeH, { body: intranetBody({ sid: N.sid, rev: 1, receipts: RECEIPTS(2, 11) }) });
    await q(`UPDATE work_orders SET work_kind = 'review' WHERE source_review_order_id = $1`, [N.sid]);   // 영수증이 아닌 오더(같은 표 · 종류만 다름)
    const sN = await shared(N.sid);
    t('★ [영수증이 아닌 오더] receipt_status 칸이 없다(응답 모양 불변)', rN.statusCode < 300 && sN.statusCode === 200 && !('receipt_status' in sN.body), { st: rN.statusCode, body: sN.body && Object.keys(sN.body) });
    const s404 = await shared('ro_rc_ts_none');
    t('  없는 오더 = 종전 404', s404.statusCode === 404);
    const sNoKey = await call(sharedH, { params: { sourceReviewOrderId: A.sid }, headers: { 'x-intake-key': 'wrong' } });
    t('  인트라넷 키가 틀리면 종전 401(상태 칸도 안 나감)', sNoKey.statusCode === 401 && !('receipt_status' in (sNoKey.body || {})));

    // 8) 기존 칸 불변(모양 비교: 새 칸 하나만 늘었다)
    const keys = Object.keys(s1.body).filter(k => k !== 'receipt_status').sort().join();
    t('★ [배포 스큐] 응답에서 새 칸 하나를 빼면 종전 키 목록과 같다', keys === 'bidir_active,bidir_state,capabilities,field_owner,intake_view,kind_change,manager_base_version,manager_edit_capable,ok,option_used,qty_tiers_edit,sync_version,work_order_id,writable', keys);
  } finally {
    wk.NOT_READY_WORK_KINDS.splice(0, wk.NOT_READY_WORK_KINDS.length, ...shipped);
  }
  t('★★★ 시험 뒤 안전핀이 시험 전 그대로다', JSON.stringify(wk.NOT_READY_WORK_KINDS) === JSON.stringify(shipped));

  console.log('\n정적 계약');
  const ord = S('src/routes/order.routes.js'), svc = S('src/services/receiptPool.service.js');
  const fnBody = (svc.match(/async function receiptTakenStatusForWorkOrder[\s\S]*?\n\}\n/) || [''])[0];
  t('★★★ [사본 금지] 상태 함수는 receiptTakenSql 을 부르고 reviewed_at·applications 판정을 다시 쓰지 않는다', /receiptTakenSql\('p'/.test(fnBody) && !/reviewed_at|campaign_applications|expires_at/.test(fnBody), fnBody.slice(0, 300));
  t('★ 처리기(/shared)는 서비스 함수만 부른다(판정 사본 0)', /receiptTakenStatusForWorkOrder/.test(ord) && !/reviewed_at IS NOT NULL/.test(ord.slice(ord.indexOf("'/intake/source/:sourceReviewOrderId/shared'"), ord.indexOf("'/intake/source/:sourceReviewOrderId/shared'") + 6000)));
  t('★ 읽기만 한다(상태 함수에 INSERT·UPDATE·DELETE 없음)', fnBody.length > 0 && !/INSERT|UPDATE|DELETE/i.test(fnBody));
  clearTimeout(wdog);
  console.log(`\n${fail ? '❌' : '✅'} ${pass}개 통과${fail ? ` · ${fail}개 실패(RTS_SOFT)` : ''}`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('❌', e && e.stack || e); process.exit(1); });
