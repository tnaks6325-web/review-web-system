'use strict';
/* 결정 457 (남은화면 점검 A · M4) — 예약 공고 참여자의 홈 [주문취소]에서 「품절」·「가격」 사유를 뺀다(서버도 거절) · 품절·가격 신고로 세지 않는다.
 *
 *  종전: 예약 줄도 주문 장부 줄이 있고 리뷰 전이면 취소창이 열려, 사유 「품절이라 구매하지 못했어요」「화면과 가격이 달라요」가 보였다.
 *        서로 다른 리뷰어 2명이 「품절」을 고르면 그 예약 공고 전체가 「품절 자동 멈춤」이 되고 관리자 전원에게 알림이 갔다(결정 229·259).
 *        영수증은 결정 438 Q7 에서 막았는데 예약은 빠져 있었다.
 *  이제: 영수증과 같은 방식 — 서버가 사유 목록(개인 사정 하나)·창 문구(copy)를 싣고, 받는 쪽도 같은 목록으로 거절(400 reason_not_allowed),
 *        취소 실행은 kind:'booking'(신고 0). 일반 줄·영수증 줄은 한 글자도 안 바뀐다.
 *
 * 실제 라우터(/api/review-edit/order-cancel · /participation-brief) + 실제 취소 서비스를 실제 마이그레이션 PGlite 위에서 돌린다.
 * 실행부(trackB.hideWorkdeskRow)·신고 쓰기·문의방 알림만 가짜로 갈아 끼워 「불렸나」를 센다(운영·외부 호출 0).
 * 실행: cd server && nice -n 10 node --require ./scripts/test-bootstrap.js --test tests/newKindsCancel.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'new-kinds-cancel-test-secret';
const SERVER = path.join(__dirname, '..');
const P8 = '12345678';

let db;
const calls = { hide: [], soldout: [], price: [], notice: [], event: [] };
async function openDb() {
  const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
  const d = new PGlite();
  const dir = path.join(SERVER, 'migrations');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    try { await d.exec(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { /* PGlite 에 없는 확장 파일 */ }
  }
  return d;
}
const poolOf = (d) => {
  const query = async (sql, params) => { const r = await d.query(sql, params || []); return { rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length }; };
  return { query, connect: async () => ({ query, release() {} }), on() {}, end: async () => {} };
};
const TABS = { book: ['sheet1', '예약 가짜식당', 'booking'], recv: ['sheet1', '영수증 가짜카페', 'receipt'], norm: ['sheet1', '일반 가짜상품', ''] };
let server, base, restore = [];

test.before(async () => {
  db = await openDb();
  await db.query(`INSERT INTO reviewers (name, phone) VALUES ('본인','010-1234-5678')`);
  let seq = 0;
  for (const [key, [sheet, tab, kind]] of Object.entries(TABS)) {
    await db.query(`INSERT INTO tab_configs (sheet_id, tab_name, work_kind, sheetless) VALUES ($1,$2,$3,TRUE)`, [sheet, tab, kind]);
    const os = await db.query(`INSERT INTO order_submissions (sheet_id, tab_name) VALUES ($1,$2) RETURNING id`, [sheet, tab]);
    await db.query(`INSERT INTO campaign_participants (sheet_id, tab_name, seq, order_submission_id, active) VALUES ($1,$2,1,$3,TRUE)`, [sheet, tab, os.rows[0].id]);
    await db.query(`INSERT INTO review_index (reviewer_name, sheet_id, tab_name, row_index, phone8) VALUES ('본인',$1,$2,1,$3)`, [sheet, tab, P8]);
    seq++;
  }
  // 외부로 나가는 것만 가짜로 — 취소 실행부 · 신고 쓰기 · 문의방 알림 · 이벤트 기록
  const pool = require('../src/db/pool'); const p = poolOf(db);
  const prev = { query: pool.query, connect: pool.connect }; pool.query = p.query; pool.connect = p.connect;
  restore.push(() => { pool.query = prev.query; pool.connect = prev.connect; });
  const patch = (mod, name, fn) => { const m = require(mod); const old = m[name]; m[name] = fn; restore.push(() => { m[name] = old; }); };
  patch('../src/services/trackB.service', 'hideWorkdeskRow', async (a) => { calls.hide.push(a); return { ok: true }; });
  patch('../src/services/campaignOptionPause.service', 'recordSoldoutReport', async (a) => { calls.soldout.push(a); return { ok: true, action: 'reported' }; });
  patch('../src/services/campaignPriceReport.service', 'recordPriceReport', async (a) => { calls.price.push(a); return { ok: true, action: 'reported' }; });
  patch('../src/services/csBridge.service', 'postAdminNotice', async (a) => { calls.notice.push(a); return { id: 'n1' }; });
  patch('../src/services/reviewerEventLog.service', 'logReviewerEvent', async (a) => { calls.event.push(a); return { ok: true }; });
  const express = require('express');
  const app = express(); app.set('trust proxy', 1); app.use(express.json());
  app.use('/api/review-edit', require('../src/routes/reviewEdit.routes'));
  app.use((err, req, res, next) => res.status(500).json({ ok: false, error: 'HANDLER ' + (err && err.message) }));
  server = app.listen(0); await new Promise(r => server.once('listening', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => { try { server && server.close(); } catch (_) {} restore.forEach(f => f()); });

let ip = 50;
const call = (method, url, { token, body } = {}) => new Promise((resolve, reject) => {
  const headers = { 'X-Real-IP': '51.0.0.' + (++ip % 250), 'Content-Type': 'application/json' };
  if (token) headers['X-Reviewer-Token'] = token;
  const rq = http.request(base + url, { method, headers }, (res) => { let d = ''; res.on('data', c => d += c); res.on('end', () => { let j = null; try { j = JSON.parse(d); } catch (_) {} resolve({ status: res.statusCode, j, raw: d }); }); });
  rq.on('error', reject); if (body) rq.write(JSON.stringify(body)); rq.end();
});
const reset = () => { for (const k of Object.keys(calls)) calls[k].length = 0; };
const cancelBody = (key, reasonKey) => ({ phone8: P8, sheetId: TABS[key][0], tabName: TABS[key][1], rowIndex: 1, reasonKey, name: '본인' });
const reviewerToken = async () => {
  const id = (await db.query(`SELECT id FROM reviewers WHERE phone8 = $1`, [P8])).rows[0].id;
  return require('../src/services/reviewerSession.service').issueReviewerSession({ ownerReviewerId: id, loginName: '본인', loginPhone8: P8, loginKind: 'self' });
};
const roc = () => require('../src/services/reviewerOrderCancel.service');

test('M4 서버: 예약 줄 — 「품절」·「가격」 사유는 400 reason_not_allowed · 취소 실행·신고·알림 모두 0', async () => {
  for (const reasonKey of ['soldout', 'price']) {
    reset();
    const r = await call('POST', '/api/review-edit/order-cancel', { body: cancelBody('book', reasonKey) });
    assert.equal(r.status, 400, reasonKey + ': ' + r.raw);
    assert.equal(r.j.code, 'reason_not_allowed'); assert.match(r.j.error, /예약/);
    assert.equal(calls.hide.length + calls.soldout.length + calls.price.length + calls.notice.length, 0, reasonKey + ' 거절인데 뭔가 실행됨');
  }
});
test('M4 서버: 예약 줄 — 「개인 사정」은 취소되고 품절·가격 신고로 세지 않으며 문의방 문구는 예약 말', async () => {
  reset();
  const r = await call('POST', '/api/review-edit/order-cancel', { body: { ...cancelBody('book', 'personal'), reasonEtc: '일정이 바뀜' } });
  assert.equal(r.status, 200, r.raw); assert.equal(r.j.ok, true);
  assert.equal(calls.hide.length, 1);
  assert.equal(calls.soldout.length, 0); assert.equal(calls.price.length, 0);
  assert.match(calls.notice[0].message, /예약 취소가 접수되었습니다/); assert.doesNotMatch(calls.notice[0].message, /구매양식|주문취소가 접수/);
  assert.match(calls.event[0].message, /예약/); assert.doesNotMatch(calls.event[0].message, /주문을 취소했습니다/);
});
test('M4 서버: 서비스 직접 호출도 kind:booking 이면 품절·가격 신고로 세지 않는다(2명이면 공고가 멈추는 길 차단)', async () => {
  for (const reasonKey of ['soldout', 'price']) {
    reset();
    const out = await roc().cancelOrderByReviewer({ sheetId: TABS.book[0], tabName: TABS.book[1], rowIndex: 1, phone8: P8, reviewerName: '본인', reasonKey, kind: 'booking' });
    assert.equal(out.ok, true);
    assert.equal(calls.soldout.length + calls.price.length, 0, reasonKey + ' 이 신고로 셈');
  }
});
test('M4 서버: 일반 줄은 종전 그대로 — 「품절」은 받고 품절 신고로 센다 · 「가격」은 가격 신고 · 문의방 문구 종전', async () => {
  reset();
  let r = await call('POST', '/api/review-edit/order-cancel', { body: cancelBody('norm', 'soldout') });
  assert.equal(r.status, 200, r.raw); assert.equal(calls.soldout.length, 1); assert.equal(calls.price.length, 0);
  assert.match(calls.notice[0].message, /주문취소가 접수되었습니다/);
  reset();
  r = await call('POST', '/api/review-edit/order-cancel', { body: cancelBody('norm', 'price') });
  assert.equal(r.status, 200, r.raw); assert.equal(calls.price.length, 1); assert.equal(calls.soldout.length, 0);
  reset();
  r = await call('POST', '/api/review-edit/order-cancel', { body: cancelBody('norm', 'nope') });
  assert.equal(r.status, 400); assert.equal(r.j.code, 'reason_required');
});
test('M4 서버: 영수증 줄은 438 그대로 — 품절 거절 · 가격은 받되 신고 0', async () => {
  reset();
  let r = await call('POST', '/api/review-edit/order-cancel', { body: cancelBody('recv', 'soldout') });
  assert.equal(r.status, 400); assert.equal(r.j.code, 'reason_not_allowed'); assert.match(r.j.error, /영수증리뷰/);
  reset();
  r = await call('POST', '/api/review-edit/order-cancel', { body: cancelBody('recv', 'personal') });
  assert.equal(r.status, 200); assert.equal(calls.soldout.length + calls.price.length, 0);
});
test('M4 서버: 참여상품 정보의 취소 창 재료 — 예약 줄만 사유 하나 + 예약 문구(copy), 일반·영수증 줄은 종전', async () => {
  const token = await reviewerToken();
  const brief = async (key) => (await call('GET', `/api/review-edit/participation-brief?phone8=${P8}&sheetId=${encodeURIComponent(TABS[key][0])}&tabName=${encodeURIComponent(TABS[key][1])}&rowIndex=1`, { token })).j;
  const book = (await brief('book')).brief.cancelable;
  assert.equal(book.ok, true); assert.deepEqual(book.reasons.map(r => r.key), ['personal']);
  assert.equal(book.copy.title, '예약을 취소할까요?'); assert.match(book.copy.warn, /예약 자리는 다른 분께 넘어갑니다/); assert.equal(book.copy.go, '예약 취소하기');
  assert.equal(book.copy.doneTitle, '예약이 취소되었습니다'); assert.ok(Array.isArray(book.copy.doneBody) && book.copy.doneBody.length === 2);
  const norm = (await brief('norm')).brief.cancelable;
  assert.deepEqual(norm.reasons, roc().CANCEL_REASONS); assert.equal(norm.copy, undefined, '일반 줄에 copy 가 생김');
  const recv = (await brief('recv')).brief.cancelable;
  assert.deepEqual(recv.reasons.map(r => r.key), ['price', 'personal']); assert.equal(recv.copy.title, '참여를 취소할까요?');
});
test('M4 서버: 일반 줄의 사유 목록·상수는 바탕(e308763c)과 같다', () => {
  const base = require('child_process').execFileSync('git', ['show', 'e308763c:server/src/services/reviewerOrderCancel.service.js'], { cwd: path.join(SERVER, '..'), encoding: 'utf8' });
  const m = base.match(/const CANCEL_REASONS = \[[\s\S]*?\n\];/);
  assert.ok(m); const cur = fs.readFileSync(path.join(SERVER, 'src/services/reviewerOrderCancel.service.js'), 'utf8');
  assert.ok(cur.includes(m[0]), '일반 사유 목록이 바뀜');
  const rc = base.match(/const RECEIPT_CANCEL_COPY = Object\.freeze\(\{[\s\S]*?\}\);/);
  assert.ok(cur.includes(rc[0]), '영수증 창 문구가 바뀜');
});
test('M4 화면: 취소 창은 서버가 준 사유·문구를 그린다 — 화면에 예약 문구 사본이 없다', () => {
  const idx = fs.readFileSync(path.join(SERVER, '../frontend/index.html'), 'utf8');
  assert.match(idx, /\(g\.reasons \|\| \[\]\)\.map\(/); assert.match(idx, /g\.copy && typeof g\.copy === 'object'/);
  assert.doesNotMatch(idx, /예약을 취소할까요/);
});
