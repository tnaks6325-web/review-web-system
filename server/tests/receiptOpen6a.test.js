/**
 * receiptOpen6a.test.js — 영수증리뷰 6a(결정 438): 접수 뒤 잠금 · 영수증 다 떨어짐 알림 · 공고 수정 프리필 · 주문취소/현금영수증/열린 칸 규칙 회귀가드.
 * 실행: PGLITE_MODULE=<경로> node tests/receiptOpen6a.test.js      (RO6_SOFT=1 이면 실패를 세고 계속 간다 — RED 기록용)
 *
 * ★★★ 안전핀(NOT_READY_WORK_KINDS)은 6a 에서 **풀지 않는다** — 이 시험이 안에서만 비우고(finally 로 되돌림) 실제 처리기를 운영 순서로 돈다.
 * ★ PGlite(저장소 migrations 그대로) · 가짜 이름·가짜 매장·가짜 파일 번호 · 외부 호출 0.
 * ★ 6a 는 덧붙이기·「안 간 영수증 빼기」 **실행**을 하지 않는다(6b) — 그 요청은 지금처럼 「아직 못 함」 409 로 남는다.
 */
'use strict';
const assert = require('assert');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');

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
const S = p => fs.readFileSync(path.join(SERVER, p), 'utf8');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-receipt-6a-secret';
process.env.ORDER_INTAKE_KEY = 'test-intake-key-receipt-6a';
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
const FID = n => `fake_receipt_6a_${String(n).padStart(4, '0')}_abcdefghij`;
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
  console.log('\n▶ 영수증리뷰 6a — 접수 뒤 잠금 · 알림 · 프리필 · 주문취소/현금영수증/열린 칸\n');
  const R = require('../src/utils/receiptPool');
  const rl = d => (d && Array.isArray(d.remove) ? d.remove.length : 0);
  const wk = require('../src/utils/workKind');
  const shipped = wk.NOT_READY_WORK_KINDS.slice();
  t('★★★ 시작: 안전핀 배포 그대로 (결정 444 — 6b 가 안전핀을 풀었다: 배포 그대로의 목록 = [])', shipped.length === 0 && wk.isWorkKindReady('receipt') === true);

  /* ── 1) 순수 판정 · 문구 ──────────────────────────────────── */
  console.log('\n1) 잠금 표·문구·덧붙이기/빼기 판정(순수)');
  t('RECEIPT_EDITABLE_AFTER_ACCEPT_KEYS = [place_address] 하나(넓히지 말 것)', Array.isArray(R.RECEIPT_EDITABLE_AFTER_ACCEPT_KEYS)
    && JSON.stringify(R.RECEIPT_EDITABLE_AFTER_ACCEPT_KEYS) === '["place_address"]' && Object.isFrozen(R.RECEIPT_EDITABLE_AFTER_ACCEPT_KEYS));
  const LB = R.RECEIPT_LOCK_LABELS || {};
  t('RECEIPT_LOCK_LABELS 5종(매장 이름·리뷰 마감·이미 붙인 영수증·매장 구성·총 모집인원)', ['place_name', 'review_deadline_days', 'receipts_removed', 'receipt_shape', 'total'].every(k => typeof LB[k] === 'string' && LB[k]));
  const msg = typeof R.receiptLockMessage === 'function' ? R.receiptLockMessage({ locked: ['place_name', 'receipts_removed'], topLabels: ['총 건수'] }) : '';
  t('★ 잠금 문구: 잠긴 칸 이름 · 「원래 값으로 되돌려」 · 「새 리뷰오더」 · 고칠 수 있는 칸 목록', /매장 이름/.test(msg) && /이미 붙인 영수증/.test(msg) && /총 건수/.test(msg)
    && /원래 값으로 되돌려 저장/.test(msg) && /새 리뷰오더로 접수/.test(msg) && /매장 주소/.test(msg) && /네이버 플레이스 링크/.test(msg) && /리뷰비/.test(msg), msg);
  t('★★ 잠금 문구에 「추가 모집」이 없다(인트라넷이 Q&A 안내로 바꿔 보인다 — 414)', msg.length > 0 && !/추가 모집/.test(msg), msg);
  const inv = typeof R.receiptLockMessage === 'function' ? R.receiptLockMessage({ invalid: ['영수증리뷰는 결제금액이 0이어야 합니다.'] }) : '';
  t('계약이 새로 깨진 경우 문구 — 사유 + 「새 리뷰오더」', /결제금액이 0/.test(inv) && /새 리뷰오더로 접수/.test(inv) && !/추가 모집/.test(inv), inv);

  const wo = (n, over = {}) => ({ workboard_schema_version: 2, work_kind: 'receipt', recruit_count: n, review_fee: 5000, pay_amount: 0,
    product_options_json: JSON.stringify([{ name: '가짜카페 역삼점', url: 'https://m.place.naver.com/restaurant/0000000', option_schema_version: 2, product_mode: 'none', options: [],
      base: { pay: 0, count: n, daily: 0, review_type_mix: [] }, receipt: { review_deadline_days: 3, place_address: '서울 가짜구 가짜로 1', receipts: RECEIPTS(n) } }]), ...over });
  const withReceipts = (n, ids, over = {}) => { const o = wo(n); const p = JSON.parse(o.product_options_json); p[0].receipt.receipts = ids.map(file_id => ({ file_id })); p[0].base.count = ids.length; return { ...o, recruit_count: ids.length, product_options_json: JSON.stringify(p), ...over }; };
  const ids = a => a.map(x => FID(x));
  const base3 = wo(3);
  const d0 = R.receiptAppendDecision(base3, base3);
  t('같은 값 재전송 = 덧붙임 0 · 잠금 0 · 새 사유 0(기본 호출 결과 키 그대로 + remove 빈 목록)', d0.append.length === 0 && !d0.locked.length && !d0.invalid.length && d0.fromTotal === 3 && d0.toTotal === 3
    && Array.isArray(d0.remove) && rl(d0) === 0, d0);
  const dApp = R.receiptAppendDecision(base3, withReceipts(5, ids([1, 2, 3, 4, 5])));
  t('뒤에 2장 덧붙이기 = append 2(번호 4·5) · 잠금 0 (6b 가 실행)', dApp.append.length === 2 && dApp.append[0].poolSeq === 4 && rl(dApp) === 0 && !dApp.locked.length, dApp);
  // 안 간 영수증 빼기(Q6 ② · 순수 — 어느 것이 안 갔는지는 호출자가 넘긴다)
  const del2 = withReceipts(3, ids([1, 3]), {});
  const dNoList = R.receiptAppendDecision(base3, del2);
  t('★★ 안 간 영수증 목록을 안 넘기면(기본) 빼기 = 지금처럼 잠금 receipts_removed(종전 결과 불변)', dNoList.locked.includes('receipts_removed') && rl(dNoList) === 0 && dNoList.append.length === 0, dNoList);
  const dRm = R.receiptAppendDecision(base3, del2, { unassignedFileIds: [FID(2)] });
  t('★★★ 안 간 2번만 빼면 remove 1(번호 2) · 잠금 0 · 총 3→2', rl(dRm) === 1 && (dRm.remove || [{}])[0].fileId === FID(2) && (dRm.remove || [{}])[0].poolSeq === 2 && !dRm.locked.length
    && dRm.append.length === 0 && dRm.fromTotal === 3 && dRm.toTotal === 2, dRm);
  const dRmBusy = R.receiptAppendDecision(base3, del2, { unassignedFileIds: [FID(1), FID(3)] });
  t('★★★ 이미 간(받은·리뷰 낸) 영수증을 빼면 잠금 — 안 간 목록에 없는 번호는 못 뺀다', dRmBusy.locked.includes('receipts_removed') && rl(dRmBusy) === 0, dRmBusy);
  const dRmUnk = R.receiptAppendDecision(base3, del2, { unassignedFileIds: null });
  t('★ 안 간 목록을 못 알면(null · 조회 실패) 빼기 잠금 — 모르면 막는다(fail-closed)', dRmUnk.locked.includes('receipts_removed') && rl(dRmUnk) === 0, dRmUnk);
  const dSwap = R.receiptAppendDecision(base3, withReceipts(3, ids([1, 9, 3])), { unassignedFileIds: [FID(2)] });
  t('★ 빼면서 다른 사진으로 바꾸기(1·9·3)는 빼기가 아니다 — 잠금', dSwap.locked.includes('receipts_removed') && rl(dSwap) === 0, dSwap);
  const dOrder = R.receiptAppendDecision(base3, withReceipts(3, ids([3, 2, 1])), { unassignedFileIds: [FID(1), FID(2), FID(3)] });
  t('★ 순서 바꾸기는 안 간 영수증이어도 잠금(영수증 번호가 줄과 짝)', dOrder.locked.includes('receipts_removed') && rl(dOrder) === 0, dOrder);
  const dMix = R.receiptAppendDecision(base3, withReceipts(4, ids([1, 3, 4, 5])), { unassignedFileIds: [FID(2)] });
  t('★ 빼기와 덧붙이기를 한 번에 = 6b(결정 444 · Opus D7)부터 한 판정(빼기 1 + 덧붙이기 2 · 검사 의미 변경: 6a 「한 번에 하나만」 → 한 트랜잭션으로 같이) — 상세는 receiptOpen6b', !dMix.locked.length && rl(dMix) === 1 && dMix.append.length === 2, dMix);
  const dAll = R.receiptAppendDecision(base3, withReceipts(1, ids([1])), { unassignedFileIds: [FID(2), FID(3)] });
  t('안 간 2장을 한꺼번에 빼기 = remove 2(총 3→1)', rl(dAll) === 2 && dAll.toTotal === 1 && !dAll.locked.length, dAll);
  const dNone = R.receiptAppendDecision(base3, { ...base3, product_options_json: '[]', recruit_count: 0 }, { unassignedFileIds: [FID(1), FID(2), FID(3)] });
  t('전부 빼서 0장이면 계약이 깨지므로 잠금/새 사유(receipt_shape) — 빈 작업표를 만들지 않는다', (dNone.locked.length > 0 || dNone.invalid.length > 0) && rl(dNone) === 0, dNone);
  const dPlace = R.receiptAppendDecision(base3, wo(3, { product_options_json: wo(3).product_options_json.replace('가짜카페 역삼점', '가짜카페 선릉점') }), { unassignedFileIds: [FID(1)] });
  t('매장 이름 잠금은 빼기 목록과 무관하게 유지', dPlace.locked.includes('place_name'), dPlace);

  /* ── 2) 실제 처리기 — 접수 뒤 원본 수정 · 옛 수정 · 관리자 수정 ── */
  console.log('\n2) 실제 처리기: 접수 뒤 잠금(원본 수정 · 옛 수정 · 관리자 수정)');
  const db = await openDb();
  const pool = poolOf(db);
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  const q = (s, p) => pool.query(s, p);
  await q(`INSERT INTO app_settings (key, value) VALUES ('worktable_template', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(TEMPLATE)]);
  for (let i = 1; i <= 12; i++) await q(`INSERT INTO receipt_review_files (file_id, source, mime_type, created_by) VALUES ($1, 'test', 'image/png', 'test') ON CONFLICT DO NOTHING`, [FID(i)]);

  const orders = require('../src/routes/order.routes');
  const intakeH = handlerOf(orders, 'post', '/intake');
  const revisionH = handlerOf(orders, 'put', '/intake/source/:sourceReviewOrderId');
  const legacyH = handlerOf(orders, 'post', '/intake/:id/update');
  const acceptH = orders.handlers.orderAdminAccept;
  const adminEditH = orders.handlers.orderAdminEdit;
  const ADMIN = { name: '가짜관리자', role: 'master', id: 1, username: 'fake-admin' };
  const adminJwt = jwt.sign({ role: 'master', name: ADMIN.name, id: 1, username: 'fake-admin' }, process.env.JWT_SECRET);
  const call = async (h, { body = {}, params = {}, query = {}, headers = {}, admin } = {}) => {
    const res = fakeRes(); let err = null;
    const req = { body, params, query, headers: { 'x-intake-key': process.env.ORDER_INTAKE_KEY, ...headers }, ip: '127.0.0.1', get: () => '', path: '/x', method: 'POST', ...(admin ? { admin, user: admin } : {}) };
    await h(req, res, e => { err = e; });
    if (err) throw err;
    return res;
  };
  const rowOf = async id => (await q('SELECT * FROM work_orders WHERE id = $1', [id])).rows[0];
  const snap = async (id) => {
    const w = await rowOf(id);
    const tab = w.linked_tab_name ? (await q(`SELECT seq, row_json FROM campaign_participants WHERE sheet_id = $1 AND tab_name = $2 ORDER BY seq`, [w.linked_tab_sheet_id, w.linked_tab_name])).rows : [];
    const pl = (await q('SELECT pool_seq, seq, file_id FROM receipt_pool WHERE work_order_id = $1 ORDER BY pool_seq', [id])).rows;
    return JSON.stringify({ rev: w.source_revision, rc: w.recruit_count, po: w.product_options_json, sn: w.special_notes, fee: w.review_fee, tab, pl });
  };

  wk.NOT_READY_WORK_KINDS.splice(0, wk.NOT_READY_WORK_KINDS.length);   // ★ 시험 안에서만 — finally 가 되돌린다
  try {
    const A = { sid: 'ro_rc_6a_a' };
    const r0 = await call(intakeH, { body: intranetBody({ sid: A.sid, rev: 1 }) });
    t('인트라넷 새 오더(영수증 3장) 접수 창구 통과', r0.statusCode < 300 && r0.body && r0.body.ok !== false, r0.body);
    A.wo = (await q('SELECT * FROM work_orders WHERE source_review_order_id = $1', [A.sid])).rows[0];
    const ra = await call(acceptH, { body: { id: A.wo.id }, admin: ADMIN });
    t('접수(실제 처리기) 성공 → 작업표 3줄 · 영수증 묶음 3줄', ra.statusCode === 200 && ra.body && ra.body.ok === true
      && (await q('SELECT count(*)::int n FROM receipt_pool WHERE work_order_id = $1', [A.wo.id])).rows[0].n === 3, ra.body);
    A.wo = await rowOf(A.wo.id);

    const rev = (n, over) => call(revisionH, { params: { sourceReviewOrderId: A.sid }, body: intranetBody({ sid: A.sid, rev: n, ...over }) });
    const lockedRes = r => r.statusCode === 409 && r.body && r.body.code === 'receipt_source_locked' && /새 리뷰오더로 접수/.test(r.body.error || '') && !/추가 모집/.test(r.body.error || '');
    const before = await snap(A.wo.id);
    const ro = [];   // 잠금 6종 — 각각 409 receipt_source_locked · 쓰기 0
    ro.push(['매장 이름', await rev(2, { placeOver: { name: '가짜카페 선릉점', prev_name: '가짜카페 역삼점' } }), 'place_name']);
    ro.push(['리뷰 마감 일수', await rev(2, { recOver: { review_deadline_days: 5 } }), 'review_deadline_days']);
    /* ★ 결정 444(6b) — 아직 아무에게도 안 간 영수증 빼기는 이제 실행된다(receiptOpen6b). 여기서는 「이미 간 영수증(1번 · 리뷰 냄) 빼기」가 계속 잠금임을 본다. */
    await q('UPDATE receipt_pool SET reviewed_at = NOW() WHERE work_order_id = $1 AND pool_seq = 1', [A.wo.id]);
    ro.push(['이미 간 영수증 빼기', await rev(2, { receipts: [{ file_id: FID(2) }, { file_id: FID(3) }] }), 'receipts_removed']);
    ro.push(['영수증 바꾸기', await rev(2, { receipts: [{ file_id: FID(1) }, { file_id: FID(9) }, { file_id: FID(3) }] }), 'receipts_removed']);
    ro.push(['영수증 순서 바꾸기', await rev(2, { receipts: [{ file_id: FID(3) }, { file_id: FID(2) }, { file_id: FID(1) }] }), 'receipts_removed']);
    for (const [name, r, code] of ro) {
      t(`★★★ 접수 뒤 ${name} → 409 receipt_source_locked(새 리뷰오더 안내 · 「추가 모집」 없음)`, lockedRes(r) && Array.isArray(r.body.receipt_locked) && r.body.receipt_locked.includes(code), r.body);
    }
    // 매장 둘(상품 하나 더) — 본문을 직접 만든다
    {
      const b = intranetBody({ sid: A.sid, rev: 2 });
      const p = JSON.parse(b.product_options_json); p.push({ ...p[0], name: '가짜카페 둘째점', receipt: { ...p[0].receipt, receipts: RECEIPTS(3, 4) } });
      b.product_options_json = JSON.stringify(p);
      const r = await call(revisionH, { params: { sourceReviewOrderId: A.sid }, body: b });
      t('★★★ 접수 뒤 매장 둘 → 409 receipt_source_locked(receipt_shape)', lockedRes(r) && r.body.receipt_locked.includes('receipt_shape'), r.body);
    }
    t('★★★ 막힌 수정은 아무것도 쓰지 않았다(오더 행·원본 번호·작업표·묶음 전후 같음)', (await snap(A.wo.id)) === before);
    await q('UPDATE receipt_pool SET reviewed_at = NULL WHERE work_order_id = $1 AND pool_seq = 1', [A.wo.id]);   // 아래 열린 칸 시험은 종전 그대로 이어 간다
    // 덧붙이기 — 6a 는 아직 못 함(6b) — 잠금 응답으로 남는다(조용히 저장되지 않는다)
    /* ★ 결정 444(6b) — 원본 수정의 덧붙이기는 이제 실행된다(receiptOpen6b). 6a 의 「아직 못 함」 409 는 **실행하지 않는 길**(옛 수정 경로)에 그대로 남는다. */
    const _p5 = JSON.parse(A.wo.product_options_json); _p5[0].receipt.receipts = RECEIPTS(5); _p5[0].base.count = 5;
    const app = await call(legacyH, { params: { id: A.wo.id }, body: { product_options_json: JSON.stringify(_p5), recruit_count: 5 } });
    t('★★ 덧붙이기(영수증 2장 더)는 옛 수정 경로에서 「이 길에서는 받지 않음」 409 — 아무것도 쓰지 않는다(원본 수정만 실행 · 결정 444)', app.statusCode === 409 && (await snap(A.wo.id)) === before, app.body);
    t('  그 409 는 receipt_source_locked + receipt_append_pending(안내 표시)', app.body && app.body.code === 'receipt_source_locked' && app.body.receipt_append_pending === true, app.body);
    // 열린 칸 — 주소·링크·리뷰비·특이사항
    const ok1 = await rev(2, { over: { special_notes: '주차 가능', review_fee: 6000, product_url: 'https://m.place.naver.com/restaurant/1111111' },
      placeOver: { url: 'https://m.place.naver.com/restaurant/1111111' }, recOver: { place_address: '서울 가짜구 가짜로 2, 3층' } });
    t('★★★ 매장 주소·플레이스 링크·리뷰비·특이사항 수정은 통과(번호 +1)', ok1.statusCode === 200 && ok1.body.ok !== false, ok1.body);
    const w2 = await rowOf(A.wo.id); const p2 = JSON.parse(w2.product_options_json)[0];
    t('  저장됨: 번호 2 · 주소·링크·리뷰비·특이사항 · 영수증 3장 그대로', Number(w2.source_revision) === 2 && p2.receipt.place_address === '서울 가짜구 가짜로 2, 3층' && p2.url.endsWith('1111111')
      && Number(w2.review_fee) === 6000 && w2.special_notes === '주차 가능' && p2.receipt.receipts.length === 3 && Number(w2.recruit_count) === 3, w2);
    const rp = require('../src/services/receiptPool.service');
    const place = await rp.placeInfoForTab(pool, w2.linked_tab_sheet_id, w2.linked_tab_name);
    t('  리뷰어 매장 안내가 고친 주소를 바로 읽는다(오더 단일 출처)', place && /가짜로 2, 3층/.test(JSON.stringify(place)), place);
    const bad = await rev(3, { over: { pay_amount: 5000 }, placeOver: { base: { pay: 1000, count: 3, daily: 0, review_type_mix: [] } } });
    t('★★ 열린 칸이라도 결과가 계약을 깨면(결제금액 > 0) 409 — 리뷰어 신청·입금이 멈추지 않게', lockedRes(bad) && (bad.body.receipt_invalid || []).length > 0, bad.body);
    const again = await rev(3, { receipts: [{ file_id: FID(3) }, { file_id: FID(2) }, { file_id: FID(1) }], over: {} });   // 순서 바꾸기 = 계속 잠금(결정 444 — 안 간 영수증 빼기는 receiptOpen6b)
    t('★ 통과한 뒤에도 잠금 그대로(번호 3)', lockedRes(again), again.body);

    // 옛 수정 경로 · 관리자 수정 — 같은 판정 · 같은 문구
    const lg = await call(legacyH, { params: { id: A.wo.id }, body: { product_options_json: JSON.stringify([{ ...p2, name: '가짜카페 선릉점' }]) } });
    t('★★ 옛 수정 경로(POST /intake/:id/update)도 같은 잠금(매장 이름)', lg.statusCode === 409 && lg.body.code === 'receipt_source_locked' && /새 리뷰오더로 접수/.test(lg.body.error || ''), lg.body);
    const lgOk = await call(legacyH, { params: { id: A.wo.id }, body: { special_notes: '옛 경로 특이사항' } });
    t('  옛 수정 경로: 글 칸(특이사항) 수정은 통과', lgOk.statusCode === 200 && (await rowOf(A.wo.id)).special_notes === '옛 경로 특이사항', lgOk.body);
    const ad = await call(adminEditH, { body: { id: A.wo.id, product_options_json: JSON.stringify([{ ...p2, receipt: { ...p2.receipt, review_deadline_days: 9 } }]) }, admin: ADMIN });
    t('★★ 관리자 수정 창도 같은 잠금(리뷰 마감 일수)', ad.statusCode === 409 && ad.body.code === 'receipt_source_locked', ad.body);
    const adOk = await call(adminEditH, { body: { id: A.wo.id, special_notes: '관리자 특이사항' }, admin: ADMIN });
    t('  관리자 수정: 글 칸 수정은 통과', adOk.statusCode === 200 && (await rowOf(A.wo.id)).special_notes === '관리자 특이사항', adOk.body);

    // 접수 여부 조회 실패 = 잠금(fail-closed) · 표 없음(42P01) = 열림 — 실제 원본 수정 처리기
    {
      const B = { sid: 'ro_rc_6a_b' };
      const rb = await call(intakeH, { body: intranetBody({ sid: B.sid, rev: 1, receipts: RECEIPTS(2, 6) }) });
      B.wo = (await q('SELECT * FROM work_orders WHERE source_review_order_id = $1', [B.sid])).rows[0];
      t('(접수 전) 새 오더 B — 아직 접수 안 됨 = 잠금 없음', rb.statusCode < 300 && !B.wo.linked_tab_name);
      const realQuery = pool.query;
      pool.query = async (sql, params) => { if (/FROM receipt_pool WHERE work_order_id/.test(String(sql))) { const e = new Error('boom'); e.code = '57P01'; throw e; } return realQuery(sql, params); };
      const lockFail = await call(revisionH, { params: { sourceReviewOrderId: B.sid }, body: intranetBody({ sid: B.sid, rev: 2, receipts: RECEIPTS(2, 6), placeOver: { name: '가짜카페 바꾼점' } }) });
      pool.query = async (sql, params) => { if (/FROM receipt_pool WHERE work_order_id/.test(String(sql))) { const e = new Error('no table'); e.code = '42P01'; throw e; } return realQuery(sql, params); };
      const lockNoTable = await call(revisionH, { params: { sourceReviewOrderId: B.sid }, body: intranetBody({ sid: B.sid, rev: 2, receipts: RECEIPTS(2, 6), placeOver: { name: '가짜카페 바꾼점' } }) });
      pool.query = realQuery;
      t('★★ 접수 여부 조회 실패(57P01) = 잠금(409 receipt_source_locked · fail-closed)', lockFail.statusCode === 409 && lockFail.body.code === 'receipt_source_locked', lockFail.body);
      t('★ 표 없음(42P01) = 잠금 아님(접수 전과 같은 길 — 200)', lockNoTable.statusCode === 200, lockNoTable.body);
    }
    /* ── 3) 공고 발행 → 공고 수정 창 프리필 · 양방향 연결 오더(공유 저장) ── */
    console.log('\n3) 공고 발행 · 공고 수정 창 프리필 · 양방향(공유 저장)');
    const campaignRoutes = require('../src/routes/campaign.routes');
    const createH = handlerOf(campaignRoutes, 'post', '/admin/create');
    const detailH = handlerOf(campaignRoutes, 'get', '/admin/:id');
    const wA = await rowOf(A.wo.id);
    const createBody = {
      title: '가짜카페 역삼점 영수증리뷰', participation_mode: true, status: 'active', work_kind: 'receipt',
      linked_sheet_id: wA.linked_tab_sheet_id, linked_tab_name: wA.linked_tab_name, linked_tab_gid: wA.linked_tab_gid, source_work_order_id: wA.id,
      recruit_total: 3, daily_limit: 3, max_slots: 3, hold_ttl_min: 20, review_fee: 6000,
      window_start: '00:00', window_end: '23:59', close_buffer_min: 0, skip_weekends: false, multi_account_mode: false,
      thumbnail_url: '', review_type: '', review_type_mix: [], delivery_type: '', channel: '네이버', transfer_bank: 'kbank', transfer_memo: '인애드',
      work_detail: { guide: '방문 후 솔직한 리뷰를 남겨 주세요.' },
      options: [{ optKey: '가짜카페 역삼점', productName: '가짜카페 역삼점', unitKind: 'product', payAmount: 0, recruitTotal: 3, dailyLimit: 0, optionUrl: 'https://m.place.naver.com/restaurant/1111111' }],
    };
    const cr = await call(createH, { body: createBody, admin: ADMIN });
    t('공고 발행(실제 처리기 · 영수증 오더 연결) 성공', cr.statusCode < 300 && cr.body && (cr.body.ok !== false) && (cr.body.id || (cr.body.data && cr.body.data.id)), cr.body);
    A.campId = cr.body && (cr.body.id || (cr.body.data && cr.body.data.id));
    const dt = await call(detailH, { params: { id: A.campId }, headers: { authorization: 'Bearer ' + adminJwt } });
    const dj = dt.body || {};
    t('★★★ 공고 수정 창 상세에 receiptSpec(매장·주소·링크·장수·리뷰 기한) — 예전엔 칸 자체가 없어 「불러오지 못했습니다」', dj.receiptSpec && dj.receiptSpec.placeName === '가짜카페 역삼점'
      && dj.receiptSpec.total === 3 && dj.receiptSpec.reviewDeadlineDays === 3 && /가짜로 2, 3층/.test(dj.receiptSpec.placeAddress || ''), Object.keys(dj));
    t('★★★ receiptSpec 에 영수증 파일 번호가 없다(응답 전체 어디에도)', !JSON.stringify(dj).includes('fake_receipt_6a_'), null);
    t('  영수증 공고가 아닌 응답에는 receiptSpec 키가 없다(예약·리뷰 응답 바이트 불변은 얼린 사본 시험)', !('receiptSpec' in (await (async () => {
      const x = await call(detailH, { params: { id: 'camp_none_6a' }, headers: { authorization: 'Bearer ' + adminJwt } }); return x.body || {}; })())), null);

    // 양방향 — 연결된 오더(bidir_state on · 스위치 apply)
    await q(`INSERT INTO app_settings (key, value) VALUES ('bidir_sync', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [JSON.stringify({ in2rw: 'apply', push: 'off', campaign_edit: 'on', publish_reconcile: 'off' })]);
    require('../src/utils/bidirSwitch')._resetBidirSwitchCacheForTest();
    const sp = require('../src/services/sharedPatch.service');
    await sp.linkSharedOrder({ workOrderId: A.wo.id, actor: '가짜관리자' });
    const ar = await require('../src/services/sharedReconcile.service').reconcileOnPublish({ workOrderId: A.wo.id, campaignId: A.campId, actor: '가짜관리자' });
    const wl = await rowOf(A.wo.id);
    t('영수증 오더도 발행 맞추기로 연결된다(bidir_state on)', wl.bidir_state === 'on', { ar, state: wl.bidir_state });
    const baseV = Number(wl.sync_version);
    let srev = Number(wl.source_revision);
    const bd = (over = {}, placeOver = {}, recOver = {}) => intranetBody({ sid: A.sid, rev: srev + 1, over: { bidir: { inflow: 1, dual_channel: 1, base_sync_version: baseV, money: 1, guide: 1 }, special_notes: '양방향 특이사항', ...over },
      placeOver, recOver: { place_address: '서울 가짜구 가짜로 2, 3층', ...recOver } });
    const bl1 = await call(revisionH, { params: { sourceReviewOrderId: A.sid }, body: bd({}, { name: '가짜카페 선릉점', prev_name: '가짜카페 역삼점' }) });
    t('★★★ 양방향 연결 오더: 매장 이름 바꾸기 = receipt_source_locked(공유 저장보다 먼저 · 쓰기 0)', lockedRes(bl1) && bl1.body.receipt_locked.includes('place_name'), bl1.body);
    t('  버전 그대로(아무것도 쓰지 않음)', Number((await rowOf(A.wo.id)).sync_version) === baseV);
    const bl2 = await call(revisionH, { params: { sourceReviewOrderId: A.sid }, body: bd({}, {}, { place_address: '서울 가짜구 가짜로 4, 1층' }) });
    t('★★★ [Q9] 양방향 연결 오더: 매장 주소 수정이 공유 저장으로 통과(번호 +1 · 공고에 반영)', bl2.statusCode === 200 && bl2.body && bl2.body.ok !== false, bl2.body);
    const wl2 = await rowOf(A.wo.id);
    t('  저장됨: 주소 · 영수증 3장 · 특이사항 · 버전 올라감', JSON.parse(wl2.product_options_json)[0].receipt.place_address === '서울 가짜구 가짜로 4, 1층'
      && JSON.parse(wl2.product_options_json)[0].receipt.receipts.length === 3 && wl2.special_notes === '양방향 특이사항' && Number(wl2.sync_version) > baseV, wl2.product_options_json);
    const bl3 = await call(detailH, { params: { id: A.campId }, headers: { authorization: 'Bearer ' + adminJwt } });
    t('★ 공고 수정 창이 고친 주소를 바로 읽는다(오더 단일 출처 · 공고 반영)', /가짜로 4, 1층/.test((bl3.body.receiptSpec || {}).placeAddress || ''), bl3.body.receiptSpec);
    // 공고 창 출처(공유 저장)로 영수증 칸을 통째로 바꾸는 시도 — 영수증 목록·마감 일수는 막힘
    {
      const st = sp.readSharedState(await rowOf(A.wo.id));
      const mutate = f => { const a = JSON.parse(st.product_options_json); f(a[0]); return JSON.stringify(a); };
      const rp1 = await sp.applySharedPatch({ workOrderId: A.wo.id, baseVersion: Number((await rowOf(A.wo.id)).sync_version), origin: 'campaign', actor: '가짜관리자',
        mine: { product_options_json: mutate(p => { p.receipt.review_deadline_days = 7; }) } });
            t('★★ 공유 저장 출처(공고 창)로 리뷰 마감 일수 바꾸기도 막힌다(receipt_source_locked · 쓰기 0)', rp1 && rp1.status === 409 && rp1.body.code === 'receipt_source_locked' && JSON.parse((await rowOf(A.wo.id)).product_options_json)[0].receipt.review_deadline_days === 3, rp1 && rp1.body);
      const rp2 = await sp.applySharedPatch({ workOrderId: A.wo.id, baseVersion: Number((await rowOf(A.wo.id)).sync_version), origin: 'campaign', actor: '가짜관리자',
        mine: { product_options_json: mutate(p => { p.receipt.receipts.pop(); p.base.count = 2; }), recruit_count: 2 } });
      t('★★ 공유 저장 출처로 영수증 빼기도 막힌다(「안 간 영수증 빼기」도 6a 는 아직 못 함)', rp2 && rp2.status === 409 && rp2.body.code === 'receipt_source_locked' && JSON.parse((await rowOf(A.wo.id)).product_options_json)[0].receipt.receipts.length === 3, rp2 && rp2.body);
    }

    // 예약·Q&A·리뷰 오더 불변 — 잠금 코드가 영수증 오더에만 닿는다
    const rv = await call(intakeH, { body: { ...intranetBody({ sid: 'ro_rv_6a', rev: 1 }), work_kind: 'review', product_options_json: JSON.stringify([{ name: '가짜상품', option_schema_version: 2, product_mode: 'none', options: [], base: { pay: 10000, count: 3, daily: 0, review_type_mix: [] } }]), recruit_count: 3, pay_amount: 30000 } });
    const rvRow = (await q(`SELECT * FROM work_orders WHERE source_review_order_id = 'ro_rv_6a'`)).rows[0];
    const rvUp = await call(revisionH, { params: { sourceReviewOrderId: 'ro_rv_6a' }, body: { ...intranetBody({ sid: 'ro_rv_6a', rev: 2 }), work_kind: 'review', title: '[가짜] 바뀐 제목', product_options_json: rvRow.product_options_json, recruit_count: 3, pay_amount: 30000, product_url: rvRow.product_url } });
    t('★ 리뷰 오더(접수 전) 원본 수정은 종전대로(영수증 잠금 0)', rv.statusCode < 300 && rvUp.statusCode === 200 && !(rvUp.body && rvUp.body.code === 'receipt_source_locked'), rvUp.body);
  } finally {
    wk.NOT_READY_WORK_KINDS.splice(0, wk.NOT_READY_WORK_KINDS.length, ...shipped);
  }
  t('★★★ 시험 뒤 안전핀이 배포 그대로 돌아왔다(해제 상태 그대로)', JSON.stringify(wk.NOT_READY_WORK_KINDS) === JSON.stringify(shipped) && wk.isWorkKindReady('receipt') === true);

  console.log(`\n${fail ? '❌' : '✅'} ${pass}개 통과${fail ? ` · ${fail}개 실패(RO6_SOFT)` : ''}`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('❌', e && e.stack || e); process.exit(1); });
