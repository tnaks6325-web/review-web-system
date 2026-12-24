/**
 * receiptSwapNativePg.test.js — 결정 531 동시성 · **실제 PostgreSQL**(연결 여러 개)
 *   선택 실행: RECEIPT_SWAP_NATIVE_PG_TEST=1 (initdb 로 임시 클러스터를 만들고 끝나면 지운다 — tests/helpers/captureNativePgFixture.js).
 *   ① 마지막 한 장 경합 — 이미 참여한 A 의 [바꾸기]와 새 참여자 B 의 [참여]가 동시에 같은 마지막 영수증을 노린다(8번 반복) → 정확히 한 쪽만 받는다
 *   ② 같은 참여의 [바꾸기]를 동시에 두 번(이중 클릭 · 두 기기) → 정확히 1번만 되고 문제 영수증은 1장
 *   ③ 참여자 4명이 동시에 바꾸기 — 남은 영수증 4장이면 4명 다 다른 영수증 · 2장이면 정확히 2명(나머지는 「영수증 없음」· 바뀐 것 0)
 *   ④ 바꾸기와 [참여 취소]가 동시에 → 어느 순서든 영수증이 둘에게 가지 않고 줄 번호가 겹치지 않는다
 *   ⑤ 섞어서 한꺼번에(바꾸기·참여·취소·직원 바꾸기) → 교착 오류가 사용자에게 안 나가고 불변식이 모두 유지된다
 *   시험 데이터는 모두 가짜 값.
 */
const assert = require('assert');
const path = require('path');
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
if (process.env.RECEIPT_SWAP_NATIVE_PG_TEST !== '1') { console.log('  ⏭ 영수증 바꾸기 동시성(실 PostgreSQL)은 RECEIPT_SWAP_NATIVE_PG_TEST=1 일 때만'); process.exit(0); }
const { startNativeCaptureDatabase } = require('./helpers/captureNativePgFixture');
const F = require('./helpers/r1QtyTiersFixture');
const FX = require('./helpers/receiptSwapFixture');
const SERVER = path.join(__dirname, '..');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-receipt-swap-native-secret';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';
let pass = 0;
const t = (name, cond, extra) => { assert(cond, name + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 700) : '')); pass++; console.log('  ✓ ' + name); };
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
  const cluster = await startNativeCaptureDatabase();
  console.log('  · ' + cluster.version.split(',')[0]);
  let dbPool = null;
  try {
    await cluster.pool.query(`CREATE DATABASE rswp ENCODING 'UTF8' TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C'`);
    const { Pool } = require('pg');
    dbPool = new Pool({ host: '127.0.0.1', port: cluster.port, user: 'capturetest', password: 'local-test-only', database: 'rswp', max: 40,
      connectionTimeoutMillis: 8000, options: '-c statement_timeout=30000 -c lock_timeout=20000' });
    const skipped = await F.applyMigrations(sql => dbPool.query(sql));
    if (skipped.length) console.log(`  · migrations 건너뜀 ${skipped.length}개(확장 등)`);
    const pool = { query: (...a) => dbPool.query(...a), connect: () => dbPool.connect(), on() {}, end: async () => {} };
    const poolPath = require.resolve(path.join(SERVER, 'src/db/pool'));
    require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
    const q = (s, p) => pool.query(s, p);
    const rp = require('../src/services/receiptPool.service');
    const drive = require('../src/services/drive.service');
    drive.downloadFile = async (id) => ({ buffer: Buffer.from('IMG:' + id), mimeType: 'image/jpeg', name: id });
    require('../src/services/csBridge.service').postAdminNotice = async () => ({ ok: true });
    const acc = require('../src/services/sheetlessAccept.service');
    const rs = require('../src/services/reviewerSession.service');
    const wk = require('../src/utils/workKind'); wk.NOT_READY_WORK_KINDS.length = 0;
    const campaignRoutes = require('../src/routes/campaign.routes');
    const submitRoutes = require('../src/routes/submit.routes');
    const trackBRoutes = require('../src/routes/trackB.routes');
    const apply = handlerOf(campaignRoutes, 'post', '/:id/apply');
    const cancelH = handlerOf(campaignRoutes, 'post', '/:id/cancel');
    const joinH = handlerOf(submitRoutes, 'post', '/receipt');
    const swapH = handlerOf(submitRoutes, 'post', '/receipt/swap');
    const staffH = handlerOf(trackBRoutes, 'post', '/workdesk/receipt-swap');
    const call = async (h, { body = {}, params = {}, headers = {}, admin } = {}) => {
      const res = fakeRes(); let err = null;
      await h({ body, params, query: {}, headers, admin, ip: '127.0.0.1', get: () => '' }, res, e => { err = e; });
      if (err) throw err;
      return res;
    };
    const env = { q, rp, acc, rs };
    const person = () => FX.makePerson(env);
    const joinBody = (a, p) => ({ campaignId: a.campaignId, campaignApplicationId: a.applicationId, holdToken: a.holdToken, holdPhone8: p.p8, loginPhone8: p.p8 });
    const joinAs = async (S, p) => {
      const a = await call(apply, { params: { id: S.camp }, body: { name: p.name, phone: p.phone, optionKey: S.opt }, headers: p.H });
      assert(a.statusCode === 200 && a.body.ok, 'apply ' + JSON.stringify(a.body));
      await q('UPDATE campaign_applications SET owner_reviewer_id = $2 WHERE id = $1', [a.body.applicationId, p.id]);
      const app = { ...a.body, campaignId: S.camp };
      const j = await call(joinH, { body: joinBody(app, p), headers: p.H });
      assert(j.statusCode === 200 && j.body.ok, 'join ' + JSON.stringify(j.body));
      return { app, p };
    };
    const swapAs = (J, reason = 'unreadable') => call(swapH, { body: { ...joinBody(J.app, J.p), reason }, headers: J.p.H });
    const poolOfApp = async (id) => (await q('SELECT p.id, p.pool_seq, p.seq FROM campaign_applications ca JOIN receipt_pool p ON p.id = ca.receipt_pool_id WHERE ca.id = $1', [id])).rows[0];
    /** 불변식: 살아 있는 신청마다 영수증 하나 · 영수증마다 살아 있는 신청 최대 하나 · 같은 줄 번호 둘 없음 · 문제 영수증은 신청 0 · 줄의 「영수증」 칸 = 그 줄 영수증 번호 */
    const invariants = async (S) => {
      const live = (await q(`SELECT ca.receipt_pool_id, COUNT(*)::int n FROM campaign_applications ca WHERE ca.campaign_id = $1 AND ca.status IN ('applied','submitted') GROUP BY 1`, [S.camp])).rows;
      const dupApp = live.filter(r => r.n > 1).length;
      const dupSeq = (await q(`SELECT COUNT(*)::int n FROM (SELECT seq FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2 AND seq IS NOT NULL GROUP BY seq HAVING COUNT(*) > 1) x`, [S.sheetId, S.tab])).rows[0].n;
      const probLive = (await q(`SELECT COUNT(*)::int n FROM receipt_pool p WHERE p.sheet_id = $1 AND p.tab_name = $2 AND p.problem_at IS NOT NULL AND EXISTS (SELECT 1 FROM campaign_applications ca WHERE ca.receipt_pool_id = p.id AND ca.status IN ('applied','submitted'))`, [S.sheetId, S.tab])).rows[0].n;
      const cells = (await q(`SELECT COUNT(*)::int n FROM receipt_pool p JOIN campaign_participants cp ON cp.sheet_id = p.sheet_id AND cp.tab_name = p.tab_name AND cp.seq = p.seq AND cp.deleted_at IS NULL
                               WHERE p.sheet_id = $1 AND p.tab_name = $2 AND p.seq IS NOT NULL AND COALESCE(cp.row_json->>'영수증', '') <> p.pool_seq::text || '번'`, [S.sheetId, S.tab])).rows[0].n;
      const total = (await q(`SELECT COUNT(*) FILTER (WHERE status <> 'cancelled')::int n FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2`, [S.sheetId, S.tab])).rows[0].n;
      return { dupApp, dupSeq, probLive, cells, total };
    };
    const ok0 = (v, S, n) => v.dupApp === 0 && v.dupSeq === 0 && v.probLive === 0 && v.cells === 0 && v.total === n;

    console.log('\n① 마지막 한 장 — 바꾸기 vs 새 참여자(8번 반복)');
    for (let i = 0; i < 8; i++) {
      const S = await FX.makeSet(env, { n: 2 });
      const A = await person(), B = await person();
      const jA = await joinAs(S, A);
      const [sw, ap] = await Promise.all([swapAs(jA), call(apply, { params: { id: S.camp }, body: { name: B.name, phone: B.phone, optionKey: S.opt }, headers: B.H })]);
      const swOk = sw.statusCode === 200 && sw.body.ok, apOk = ap.statusCode === 200 && ap.body.ok;
      const v = await invariants(S);
      t(`라운드 ${i + 1}: 정확히 한 쪽만 마지막 영수증을 받는다(바꾸기 ${swOk ? '성공' : '없음'} · 참여 ${apOk ? '성공' : '마감'}) · 불변식 유지`,
        swOk !== apOk && ok0(v, S, 2) && (swOk ? ap.body.reason === 'receipt_sold_out' : sw.body.code === 'RECEIPT_SWAP_NO_RECEIPT'), { swOk, apOk, sw: sw.body, ap: ap.body && ap.body.reason, v });
      if (!swOk) t('  └ 바꾸기가 졌으면 A 는 그대로 1번 영수증 · 문제 표시 0 · 바꾸기 기회 안 씀', (await poolOfApp(jA.app.applicationId)).pool_seq === 1 && (await q(`SELECT COUNT(*)::int n FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2 AND problem_at IS NOT NULL`, [S.sheetId, S.tab])).rows[0].n === 0 && (await q('SELECT COUNT(*)::int n FROM receipt_swap_log WHERE application_id = $1', [jA.app.applicationId])).rows[0].n === 0);
    }

    console.log('\n② 같은 참여의 바꾸기를 동시에 두 번');
    {
      const S = await FX.makeSet(env, { n: 4 });
      const A = await person(); const jA = await joinAs(S, A);
      const res = await Promise.all([swapAs(jA, 'used'), swapAs(jA, 'used'), swapAs(jA, 'used')]);
      const oks = res.filter(r => r.statusCode === 200).length, limits = res.filter(r => r.body && r.body.code === 'RECEIPT_SWAP_LIMIT').length;
      const v = await invariants(S);
      t('★★★ 정확히 1번만 바뀌고 나머지는 「한 번만」 안내 · 오류 0 · 문제 영수증 1장', oks === 1 && limits === 2 && ok0(v, S, 4) && (await q(`SELECT COUNT(*)::int n FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2 AND problem_at IS NOT NULL`, [S.sheetId, S.tab])).rows[0].n === 1, { res: res.map(r => [r.statusCode, r.body.code]), v });
    }

    console.log('\n③ 참여자 4명이 동시에 바꾸기');
    for (const [n, freeLeft] of [[8, 4], [6, 2]]) {
      const S = await FX.makeSet(env, { n });
      const people = []; for (let i = 0; i < 4; i++) people.push(await person());
      const js = []; for (const p of people) js.push(await joinAs(S, p));
      // 남은 영수증 = n - 4 → 원하는 수(freeLeft)만큼 미리 문제로 빼 둔다
      const extra = (n - 4) - freeLeft;
      if (extra > 0) await q(`UPDATE receipt_pool SET problem_at = NOW(), problem_reason = 'staff_other', problem_by = '직원 시험' WHERE id IN (SELECT id FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2 AND problem_at IS NULL AND NOT EXISTS (SELECT 1 FROM campaign_applications ca WHERE ca.receipt_pool_id = receipt_pool.id AND ca.status IN ('applied','submitted')) ORDER BY pool_seq DESC LIMIT $3)`, [S.sheetId, S.tab, extra]);
      const before = await Promise.all(js.map(j => poolOfApp(j.app.applicationId)));
      const res = await Promise.all(js.map(j => swapAs(j)));
      const okIdx = res.map((r, i) => (r.statusCode === 200 ? i : -1)).filter(i => i >= 0);
      const after = await Promise.all(js.map(j => poolOfApp(j.app.applicationId)));
      const v = await invariants(S);
      const distinct = new Set(after.map(a => a.id)).size === 4;
      t(`★★★ 남은 영수증 ${freeLeft}장 · 동시 4명 → 정확히 ${Math.min(4, freeLeft)}명이 서로 다른 새 영수증 · 나머지는 영수증 없음(바뀐 것 0) · 불변식 유지`,
        okIdx.length === Math.min(4, freeLeft) && distinct && ok0(v, S, n)
          && res.every((r, i) => okIdx.includes(i) ? after[i].id !== before[i].id : (r.body.code === 'RECEIPT_SWAP_NO_RECEIPT' && after[i].id === before[i].id)), { res: res.map(r => [r.statusCode, r.body.code]), v });
    }

    console.log('\n④ 바꾸기와 참여 취소가 동시에(10번)');
    for (let i = 0; i < 10; i++) {
      const S = await FX.makeSet(env, { n: 4 });
      const A = await person(); const jA = await joinAs(S, A);
      const [sw, cn] = await Promise.all([swapAs(jA), call(cancelH, { params: { id: S.camp }, body: { phone8: A.p8, holdToken: jA.app.holdToken }, headers: A.H })]);
      const v = await invariants(S);
      const appSt = (await q('SELECT status FROM campaign_applications WHERE id = $1', [jA.app.applicationId])).rows[0].status;
      t(`라운드 ${i + 1}: 바꾸기 ${sw.statusCode} · 취소 ${cn.statusCode} → 신청 ${appSt} · 불변식 유지(영수증 둘에게 안 감 · 줄 번호 안 겹침 · 문제 영수증 신청 0)`,
        appSt === 'cancelled' && cn.statusCode === 200 && ok0(v, S, 4) && (sw.statusCode === 200 || sw.statusCode === 409), { sw: sw.body, cn: cn.body, v });
    }

    console.log('\n⑤ 섞어서 한꺼번에');
    {
      const S = await FX.makeSet(env, { n: 14 });
      const ps = []; for (let i = 0; i < 6; i++) ps.push(await person());
      const js = []; for (const p of ps) js.push(await joinAs(S, p));
      const newcomers = []; for (let i = 0; i < 4; i++) newcomers.push(await person());
      const rowOf = async (j) => (await q(`SELECT cp.id FROM campaign_applications ca JOIN receipt_pool p ON p.id = ca.receipt_pool_id JOIN campaign_participants cp ON cp.sheet_id = p.sheet_id AND cp.tab_name = p.tab_name AND cp.seq = p.seq AND cp.deleted_at IS NULL WHERE ca.id = $1`, [j.app.applicationId])).rows[0].id;
      const rowIds = await Promise.all(js.slice(3, 5).map(rowOf));
      const jobs = [
        ...js.slice(0, 3).map(j => swapAs(j, 'other_store')),
        ...rowIds.map(id => call(staffH, { body: { sheetId: S.sheetId, tabName: S.tab, rowId: id, action: 'swap', reason: 'used' }, admin: { role: 'master', name: '가짜직원' } })),
        call(cancelH, { params: { id: S.camp }, body: { phone8: ps[5].p8, holdToken: js[5].app.holdToken }, headers: ps[5].H }),
        ...newcomers.map(p => call(apply, { params: { id: S.camp }, body: { name: p.name, phone: p.phone, optionKey: S.opt }, headers: p.H })),
      ];
      const res = await Promise.all(jobs);
      const bad = res.filter(r => r.statusCode >= 500 || (r.body && (r.body.pgCode === '40P01' || r.body.code === 'RECEIPT_SWAP_BUSY' || r.body.code === 'busy')));
      const v = await invariants(S);
      t('★★★ 교착·서버 오류가 사용자에게 나가지 않는다(500 · 40P01 · busy 0) · 불변식 모두 유지', bad.length === 0 && ok0(v, S, 14), { bad: bad.map(r => [r.statusCode, r.body]), v });
      t('★★ 살아 있는 참여자 수 = 영수증을 쥔 수(두 번 세지 않음)', (await q(`SELECT COUNT(*)::int n FROM campaign_applications WHERE campaign_id = $1 AND status IN ('applied','submitted')`, [S.camp])).rows[0].n === (await q(`SELECT COUNT(*)::int n FROM receipt_pool p WHERE p.sheet_id = $1 AND p.tab_name = $2 AND p.status = 'open' AND EXISTS (SELECT 1 FROM campaign_applications ca WHERE ca.receipt_pool_id = p.id AND ca.status IN ('applied','submitted'))`, [S.sheetId, S.tab])).rows[0].n);
    }
    console.log(`\n✅ 영수증 바꾸기 동시성(실 PostgreSQL) ${pass}건 통과`);
  } finally {
    try { if (dbPool) await dbPool.end(); } catch (_) { /* noop */ }
    await cluster.close().catch(() => {});
  }
  process.exit(0);
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });
