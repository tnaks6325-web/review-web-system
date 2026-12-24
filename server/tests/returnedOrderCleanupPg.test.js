'use strict';
/**
 * returnedOrderCleanupPg.test.js — 결정 529: 반려·보완요청 뒤 7일 동안 변화가 없는 오더의 자동 삭제(리뷰웹 쪽 판정·삭제).
 * ★ 사람 확인 없이 지우는 길이라 「지우지 않는 경우」를 더 많이 본다. 실 SQL(PGlite · 저장소 migrations) + 실제 라우트 핸들러.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const SERVER = path.join(__dirname, '..');
const DAY = 86400000;

(async () => {
  const db = new PGlite();
  for (const f of fs.readdirSync(path.join(SERVER, 'migrations')).filter(n => n.endsWith('.sql')).sort()) {
    try { await db.exec(fs.readFileSync(path.join(SERVER, 'migrations', f), 'utf8')); } catch (_) { /* 확장(pg_trgm 등) */ }
  }
  let failOn = null, released = [];
  const query = async (sql, params) => {
    if (failOn && failOn.test(sql)) throw new Error('일부러 낸 조회 실패');
    const r = await db.query(sql, params || []); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
  };
  const pool = { query, connect: async () => ({ query, release(x) { released.push(x); } }), on() {}, end: async () => {} };
  const poolPath = require.resolve(path.join(SERVER, 'src/db/pool'));
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  const q = (t, p) => pool.query(t, p);
  const router = require('../src/routes/order.routes');
  const KEY = 'test-intake-key'; process.env.ORDER_INTAKE_KEY = KEY;
  const H = { 'x-intake-key': KEY };
  const run = async (handle, { id, headers = H, query: qs = {}, body = {} } = {}) => {
    const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    let err = null; await handle({ headers, query: qs, body, params: { id }, admin: { name: '가상직원' } }, res, e => { err = e; }); if (err) throw err; return res;
  };
  const route = (m, p) => { const i = router.stack.findIndex(l => l.route && l.route.path === p && l.route.methods[m]); assert.ok(i >= 0, `${m} ${p}`); return { i, h: router.stack[i].route.stack.at(-1).handle }; };
  const list = opt => run(route('get', '/intake/returned').h, opt);
  const del = (id, body, opt = {}) => run(route('post', '/intake/:id/returned-delete').h, { id, body, ...opt });
  const status = body => run(router.handlers.orderAdminStatus, { body });
  let n = 0;
  /** 오더를 만들어 실제 상태 변경 핸들러로 돌려보내고, 그 시각을 days 일 전으로 옮긴다. */
  const make = async (to, days, extra = {}) => {
    const id = 'wo_t' + (++n);
    await q(`INSERT INTO work_orders (id, title, status, source_review_order_id, source_revision, sync_version) VALUES ($1,$2,'reviewing',$3,1,0)`, [id, '가짜 오더 ' + n, extra.source === undefined ? 'ro_' + id : extra.source]);
    const r = await status({ id, status: to, admin_memo: '가짜 사유' }); assert.equal(r.code, 200, JSON.stringify(r.body));
    await q(`UPDATE work_orders SET returned_at = NOW() - ($2||' days')::interval, updated_at = NOW() - ($2||' days')::interval WHERE id=$1`, [id, String(days)]);
    return id;
  };
  const row = async id => (await q('SELECT * FROM work_orders WHERE id=$1', [id])).rows[0];
  const item = async id => (await list()).body.orders.find(o => o.id === id);
  const kill = async id => { const o = await item(id); return del(id, { status: o ? o.status : 'rejected', idle_since: o ? o.idle_since : new Date(0).toISOString() }); };
  let passed = 0;
  const ok = async (name, fn) => { try { await fn(); passed++; console.log('  ✓ ' + name); } catch (e) { console.log('  ✗ ' + name); throw e; } };

  await ok('돌려보낼 때 시각과 그때의 원본 번호를 적는다 · 다시 돌려보내면 다시 적는다 · 재검토는 안 적는다', async () => {
    const id = await make('revision', 3); let r = await row(id); assert.equal(r.returned_source_revision, 1); assert.equal(Number(r.returned_sync_version), 0);
    await q('UPDATE work_orders SET source_revision=2 WHERE id=$1', [id]); await status({ id, status: 'revision', admin_memo: '또 보완' });
    r = await row(id); assert.equal(r.returned_source_revision, 2); assert.ok(Date.now() - new Date(r.returned_at) < 60000);
    const at = String(r.returned_at); await status({ id, status: 'reviewing' }); assert.equal(String((await row(id)).returned_at), at); assert.equal(await item(id), undefined);
  });
  await ok('7일이 지난 반려·보완요청 = 지울 수 있음 → 지우면 목록에서 빠지고 기록은 남는다 · 다시 불러도 같은 답', async () => {
    for (const to of ['rejected', 'revision']) {
      const id = await make(to, 7.01), o = await item(id);
      assert.equal(o.source_review_order_id, 'ro_' + id); assert.equal(o.status, to); assert.deepEqual(o.blocked, []); assert.equal(o.reason, '가짜 사유');
      assert.equal(new Date(o.due_at) - new Date(o.idle_since), 7 * DAY);
      const r = await del(id, { status: to, idle_since: o.idle_since }); assert.equal(r.code, 200, JSON.stringify(r.body)); assert.equal(r.body.ok, true);
      const w = await row(id); assert.ok(w.deleted_at); assert.equal(w.deleted_by, 'auto:returned'); assert.equal(w.title, o.title); assert.equal(await item(id), undefined);
      const again = await del(id, { status: to, idle_since: o.idle_since }); assert.equal(again.body.ok, true); assert.equal(again.body.alreadyDeleted, true);
    }
  });
  await ok('7일이 안 됐으면 거절(서버 시계로) · 삭제 0', async () => {
    const id = await make('rejected', 6.99), r = await kill(id); assert.equal(r.code, 409); assert.equal(r.body.code, 'not_due'); assert.equal((await row(id)).deleted_at, null);
  });
  await ok('보완한 오더(원본 번호·공유 번호가 올라감)는 며칠이 지나도 지우지 않는다', async () => {
    for (const col of ['source_revision', 'sync_version']) {
      const id = await make('revision', 40); await q(`UPDATE work_orders SET ${col} = ${col} + 1 WHERE id=$1`, [id]);
      assert.deepEqual((await item(id)).blocked, ['supplemented']); const r = await kill(id); assert.equal(r.code, 409); assert.equal(r.body.code, 'supplemented'); assert.equal((await row(id)).deleted_at, null);
    }
  });
  await ok('반려된 오더를 고치거나 메모를 남기면 그때부터 다시 7일', async () => {
    const a = await make('rejected', 30); await q(`UPDATE work_orders SET source_revision=2, updated_at=NOW()-interval '2 days' WHERE id=$1`, [a]); assert.equal((await kill(a)).body.code, 'not_due');
    const b = await make('rejected', 30); await q('UPDATE work_orders SET memo_log=$2 WHERE id=$1', [b, JSON.stringify([{ memo: '가짜', at: new Date(Date.now() - DAY).toISOString() }])]);
    assert.equal((await kill(b)).body.code, 'not_due'); await q(`UPDATE work_orders SET memo_log='깨진 글' WHERE id=$1`, [b]); assert.equal((await kill(b)).body.code, 'memo_unreadable');
    const c = await make('revision', 30); await q('UPDATE work_orders SET memo_log=$2 WHERE id=$1', [c, JSON.stringify([{ memo: '시각 없음' }])]); assert.equal((await kill(c)).body.code, 'memo_unreadable');
  });
  await ok('모집공고(보관된 것도)·작업표가 있으면 지우지 않는다', async () => {
    const a = await make('rejected', 30); await q(`INSERT INTO recruit_campaigns (id,title,status,source_work_order_id,archived_at) VALUES ('c_a','가짜','closed',$1,NOW())`, [a]);
    const b = await make('rejected', 30); await q(`UPDATE work_orders SET linked_campaign_id='c_없는공고' WHERE id=$1`, [b]);
    const c = await make('revision', 30); await q(`UPDATE work_orders SET linked_tab_sheet_id='wt_x', linked_tab_name='가짜 탭' WHERE id=$1`, [c]);
    const d = await make('revision', 30); await q(`INSERT INTO trackb_work_order_links (sheet_id,tab_name,work_order_id) VALUES ('wt_y','가짜 탭2',$1)`, [d]);
    for (const [id, code] of [[a, 'has_campaign'], [b, 'has_campaign'], [c, 'has_worktable'], [d, 'has_worktable']]) {
      assert.deepEqual((await item(id)).blocked, [code]); const r = await kill(id); assert.equal(r.code, 409); assert.equal(r.body.code, code); assert.equal((await row(id)).deleted_at, null);
    }
  });
  await ok('작업표가 이미 삭제된 오더는 막지 않는다', async () => { const id = await make('rejected', 30); await q(`UPDATE work_orders SET tab_deleted_at=NOW(), tab_deleted_tab='옛 탭' WHERE id=$1`, [id]); assert.equal((await kill(id)).body.ok, true); });
  await ok('목록을 본 뒤 상태나 변화 시각이 달라졌으면 거절', async () => {
    const id = await make('revision', 30), o = await item(id);
    assert.equal((await del(id, { status: 'rejected', idle_since: o.idle_since })).body.code, 'changed'); assert.equal((await del(id, { status: 'revision', idle_since: '2020-01-01T00:00:00.000Z' })).body.code, 'changed');
    assert.equal((await del(id, {})).code, 400); await status({ id, status: 'reviewing' }); assert.equal((await del(id, { status: 'revision', idle_since: o.idle_since })).body.code, 'not_returned'); assert.equal((await row(id)).deleted_at, null);
  });
  await ok('돌려보낸 시각이 없는 옛 오더·인트라넷에서 오지 않은 오더는 지우지 않는다', async () => {
    const a = await make('rejected', 30); await q('UPDATE work_orders SET returned_at=NULL WHERE id=$1', [a]); assert.equal((await kill(a)).body.code, 'no_returned_at');
    const b = await make('rejected', 30, { source: '' }); assert.equal(await item(b), undefined); assert.equal((await kill(b)).body.code, 'no_source'); assert.equal((await row(b)).deleted_at, null);
  });
  await ok('사람이 이미 지운 오더는 「자동 삭제됨」으로 답하지 않는다', async () => { const id = await make('rejected', 30), o = await item(id); await q(`UPDATE work_orders SET deleted_at=NOW(), deleted_by='jhm' WHERE id=$1`, [id]); const r = await del(id, { status: 'rejected', idle_since: o.idle_since }); assert.equal(r.code, 409); assert.equal(r.body.code, 'deleted_by_other'); });
  await ok('확인하다 조회가 실패하면 지우지 않는다', async () => {
    const id = await make('rejected', 30), o = await item(id);
    for (const re of [/FROM recruit_campaigns/, /FROM trackb_work_order_links/]) { failOn = re; await assert.rejects(del(id, { status: 'rejected', idle_since: o.idle_since })); failOn = null; assert.equal((await row(id)).deleted_at, null); }
    assert.ok(released.length > 5);
  });
  await ok('직원이 일을 시작하면(접수·공고·연결) 자동 삭제가 물러나고, 이미 지워졌으면 시작하지 못한다', async () => {
    const svc = require('../src/services/returnedOrderCleanup.service'), track = require('../src/services/trackB.service'); track.__setPoolForTest(pool);
    const a = await make('revision', 30), o = await item(a), seen = { status: 'revision', idle_since: o.idle_since };
    assert.equal(await svc.claimReturnedOrder(a), true); assert.equal((await del(a, seen)).body.code, 'not_due');
    const b = await make('rejected', 30); assert.equal((await kill(b)).body.ok, true); assert.equal(await svc.claimReturnedOrder(b), false);
    assert.equal((await track.linkWorkOrder({ workOrderId: b, sheetId: 'wt_z', tabName: '가짜 탭3' })).error, 'work_order_not_found');
    // 화면이 읽은 뒤 저장하기 직전에 지워진 경우 — 첫 확인은 통과했지만 저장이 0건
    const c = await make('rejected', 30), real = pool.query; let hit = 0;
    pool.query = async (t, p) => { const r = await real(t, p); if (/SELECT id FROM work_orders WHERE id=\$1/.test(t)) { hit++; pool.query = real; assert.equal((await kill(c)).body.ok, true); } return r; };
    assert.equal((await track.linkWorkOrder({ workOrderId: c, sheetId: 'wt_z', tabName: '가짜 탭3' })).error, 'work_order_not_found'); pool.query = real; assert.equal(hit, 1);
    assert.equal((await q(`SELECT 1 FROM trackb_work_order_links WHERE sheet_id='wt_z'`)).rows.length, 0);
    const d = await make('revision', 30); pool.query = async (t, p) => { const r = await real(t, p); if (/SELECT status, chat_room_url/.test(t)) { pool.query = real; assert.equal((await kill(d)).body.ok, true); } return r; };
    assert.equal((await status({ id: d, status: 'reviewing' })).code, 404); pool.query = real; assert.equal((await row(d)).status, 'revision');
    const accept = await run(router.handlers.orderAdminAccept, { body: { id: b } }); assert.equal(accept.code, 404);
    const e = await make('revision', 30); pool.query = async (t, p) => { const r = await real(t, p); if (/SELECT \* FROM work_orders WHERE id = \$1 AND deleted_at IS NULL/.test(t)) { pool.query = real; assert.equal((await kill(e)).body.ok, true); } return r; };
    const late = await run(router.handlers.orderAdminAccept, { body: { id: e } }); pool.query = real; assert.equal(late.code, 409); assert.equal(late.body.code, 'WORK_ORDER_AUTO_DELETED');
    assert.equal((await q('SELECT 1 FROM tab_configs')).rows.length, 0, '작업표를 만들기 전에 멈춘다');
    const f = await make('reviewing', 30), before = String((await row(f)).updated_at); assert.equal(await svc.claimReturnedOrder(f), true); assert.equal(String((await row(f)).updated_at), before, '돌려보낸 오더가 아니면 건드리지 않는다'); assert.equal(await svc.claimReturnedOrder(''), true);
    const src = require('fs').readFileSync(path.join(SERVER, 'src/routes/campaign.routes.js'), 'utf8');
    for (const [claim, write] of [['claimReturnedOrder(_srcWoId)', 'INSERT INTO recruit_campaigns'], ['claimReturnedOrder(source_work_order_id)', 'UPDATE recruit_campaigns SET\n        title = COALESCE($2, title)']]) { const i = src.indexOf(claim); assert.ok(i > 0 && i < src.indexOf(write), claim); }
  });
  await ok('열쇠는 헤더만 · 끄는 스위치 · 주소가 「오더 하나 보기」에 가리지 않는다', async () => {
    const id = await make('rejected', 30), o = await item(id), b = { status: 'rejected', idle_since: o.idle_since };
    for (const headers of [{}, { 'x-intake-key': 'x' }]) { assert.equal((await list({ headers, query: { intakeKey: KEY } })).code, 401); assert.equal((await del(id, { ...b, intakeKey: KEY }, { headers })).code, 401); }
    process.env.RETURNED_ORDER_AUTO_DELETE = '0'; const off = await list(); assert.equal(off.body.enabled, false); assert.deepEqual(off.body.orders, []); assert.equal((await del(id, b)).body.code, 'switch_off'); delete process.env.RETURNED_ORDER_AUTO_DELETE;
    assert.equal((await row(id)).deleted_at, null); assert.ok(route('get', '/intake/returned').i < route('get', '/intake/:id').i);
    assert.deepEqual(Object.keys(o).sort(), ['blocked', 'due_at', 'id', 'idle_since', 'reason', 'source_review_order_id', 'status', 'title']);
  });
  console.log(`\n${passed} passed`); await db.close(); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
