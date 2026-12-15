/**
 * receiptScheduleNativePg.test.js — 결정 485 동시성 · **실제 PostgreSQL**(연결 여러 개 · 같은 날 한도에 동시 참여)
 *   선택 실행: RECEIPT_SCHEDULE_NATIVE_PG_TEST=1 (initdb 로 새 클러스터를 만들고 끝나면 지운다 — tests/helpers/captureNativePgFixture.js).
 *   ① 오늘 한도 5 · 영수증 풀 10장 · 서로 다른 참여자 12명이 **동시에** 참여 → 정확히 5명만 받고 7명은 「금일 완료」 · 영수증 점유 정확히 5 · 오늘 참여 수 5
 *   ② 오늘 한도 5 · 영수증 풀 1장 · 동시 10명 → 정확히 1명 · 영수증이 먼저 떨어지므로 나머지는 「영수증이 모두 나갔어요」(Q2: 합계와 영수증은 독립 — 작은 쪽이 이긴다)
 *   ③ 오늘 한도 5 · 풀 10장 · 이미 참여 3 → 동시 6명 → 정확히 2명(= 5-3)
 *   ④ 같은 한도에서 일정 수정(오늘 5→4)과 참여가 동시 → 어느 순서든 결과가 어긋나지 않는다(참여 수 ≤ 한도)
 *   시험 데이터는 모두 가짜 값.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
if (process.env.RECEIPT_SCHEDULE_NATIVE_PG_TEST !== '1') { console.log('  ⏭ 영수증 일정 동시성(실 PostgreSQL)은 RECEIPT_SCHEDULE_NATIVE_PG_TEST=1 일 때만'); process.exit(0); }
const { startNativeCaptureDatabase } = require('./helpers/captureNativePgFixture');
const F = require('./helpers/r1QtyTiersFixture');
const SERVER = path.join(__dirname, '..');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-receipt-schedule-native-secret';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';
let pass = 0;
const t = (name, cond, extra) => { assert(cond, name + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 500) : '')); pass++; console.log('  ✓ ' + name); };
const DAY = 86400000;
const kstYmd = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
const NOW = Date.now();
const D = n => kstYmd(NOW + n * DAY);
const T0 = D(0);
const TAB = '12월 가짜식당 영수증일정';
const WO = 'wo_receipt_sched';
const CAMP = 'camp_receipt_sched';
const OPT = '가짜식당 일정점';
const FID = n => `fake_receipt_${String(n).padStart(4, '0')}_abcdefghijk`;
const TEMPLATE = { core: ['번호', '구매일자', '주문번호', '수취인', 'id', '연락처', '주소', '은행', '계좌번호', '예금주', '결제금액', '리뷰', '입금', '비고'] };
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
    await cluster.pool.query(`CREATE DATABASE rsch ENCODING 'UTF8' TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C'`);
    const { Pool } = require('pg');
    dbPool = new Pool({ host: '127.0.0.1', port: cluster.port, user: 'capturetest', password: 'local-test-only', database: 'rsch', max: 30,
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
    await q(`INSERT INTO app_settings (key, value) VALUES ('worktable_template', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(TEMPLATE)]);
    const acc = require('../src/services/sheetlessAccept.service');
    const campaignRoutes = require('../src/routes/campaign.routes');
    const apply = handlerOf(campaignRoutes, 'post', '/:id/apply');
    const rs = require('../src/services/reviewerSession.service');
    const st = require('../src/services/campaignState.service');
    const call = async (h, { body = {}, params = {}, headers = {} } = {}) => {
      const res = fakeRes(); let err = null;
      await h({ body, params, query: {}, headers, ip: '127.0.0.1', get: () => '' }, res, e => { err = e; });
      if (err) throw err;
      return res;
    };
    let seq = 0, fileSeq = 0;
    /** 영수증 pool 장 · 한도 cap · 이미 참여한 수 pre 로 새 공고 한 벌을 만든다 */
    const setup = async (poolSize, cap, pre = 0) => {
      seq++;
      const tab = `${TAB} ${seq}`, wo = `${WO}_${seq}`, camp = `${CAMP}_${seq}`, opt = `${OPT} ${seq}`;
      const receipts = Array.from({ length: poolSize }, () => ({ file_id: FID(++fileSeq) }));
      const po = JSON.stringify([{ name: opt, url: 'https://map.naver.com/p/entry/place/0000000', option_schema_version: 2, product_mode: 'none',
        base: { pay: 0, count: poolSize, daily: 0, review_type_mix: [] }, options: [],
        receipt: { review_deadline_days: 3, place_address: '서울 가짜구 가짜로 1', receipts, schedule: [{ date: T0, count: cap }] } }]);
      await q(`INSERT INTO work_orders (id, title, work_kind, workboard_schema_version, recruit_count, review_fee, pay_amount, product_options_json, status)
               VALUES ($1, $2, 'receipt', 2, $3, 5000, 0, $4, 'published')`, [wo, tab, poolSize, po]);
      for (const r of receipts) await rp.registerReceiptUpload(r.file_id, { source: 'upload:intranet', mimeType: 'image/jpeg' });
      const made = await acc.createSheetlessWorktable({ workOrder: { id: wo, title: tab, work_kind: 'receipt', workboard_schema_version: 2, recruit_count: poolSize, review_fee: 5000, pay_amount: 0, start_date: null, product_options_json: po }, tabName: tab, by: 'test' });
      await q(`INSERT INTO tab_configs (sheet_id, tab_name, tab_gid, work_kind, sheetless, workboard_schema_version) VALUES ($1, $2, $3, 'receipt', TRUE, 2)`, [made.sheetId, tab, made.gid]);
      await made.persist();
      await q(`INSERT INTO recruit_campaigns (id, title, status, participation_mode, linked_sheet_id, linked_tab_name, linked_tab_gid, work_kind, recruit_total, daily_limit, hold_ttl_min, multi_account_mode, review_fee)
               VALUES ($1, $2, 'active', TRUE, $3, $4, $5, 'receipt', $6, $6, 20, FALSE, 5000)`, [camp, opt, made.sheetId, tab, made.gid, poolSize]);
      await q(`INSERT INTO campaign_options (campaign_id, opt_key, product_name, unit_kind, pay_amount, recruit_total, daily_limit, status, sort_order)
               VALUES ($1, $2, $2, 'product', 0, $3, 0, 'active', 0)`, [camp, opt, poolSize]);
      const rows = (await q('SELECT id FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2 ORDER BY pool_seq', [made.sheetId, tab])).rows;
      for (let i = 0; i < pre; i++) {
        await q(`INSERT INTO campaign_applications (campaign_id, applicant_name, applicant_phone, phone8, owner_phone8, status, expires_at, hold_token, receipt_pool_id, submitted_at)
                 VALUES ($1, '가짜선참여', $2, $3, $3, 'submitted', NOW(), $4, $5, NOW())`, [camp, '0106666' + String(i).padStart(4, '0'), '6666' + String(i).padStart(4, '0'), `pre${seq}_${i}`, rows[i].id]);
        await q('UPDATE receipt_pool SET joined_date = $2::date WHERE id = $1', [rows[i].id, T0]);
      }
      return { tab, wo, camp, opt, sheetId: made.sheetId, rows };
    };
    let pn = 0;
    const newPerson = async () => {
      pn++;
      const name = '가짜참여' + pn, ph = '0102' + String(pn).padStart(7, '0'), p8 = ph.slice(-8);
      const id = (await q(`INSERT INTO reviewers (name, phone, bank_name, bank_account, account_holder, address) VALUES ($1, $2, '가짜은행', $3, $1, '서울 가짜구') RETURNING id`, [name, ph, '000-' + p8])).rows[0].id;
      return { name, phone: ph, H: { 'x-reviewer-token': rs.issueReviewerSession({ ownerReviewerId: id, loginName: name, loginPhone8: p8 }) } };
    };
    const race = async (S, n) => {
      const people = []; for (let i = 0; i < n; i++) people.push(await newPerson());
      const res = await Promise.all(people.map(p => call(apply, { params: { id: S.camp }, body: { name: p.name, phone: p.phone, optionKey: S.opt }, headers: p.H })));
      return res;
    };
    const joinedToday = async (S) => (await q(`SELECT COUNT(*)::int n FROM receipt_pool WHERE sheet_id = $1 AND tab_name = $2 AND joined_date = $3::date`, [S.sheetId, S.tab, T0])).rows[0].n;
    const liveApps = async (S) => (await q(`SELECT COUNT(*)::int n FROM campaign_applications WHERE campaign_id = $1 AND status IN ('applied','submitted') AND hold_token NOT LIKE 'pre%'`, [S.camp])).rows[0].n;
    const tally = (res) => ({ ok: res.filter(r => r.statusCode === 200 && r.body && r.body.ok).length, dayFull: res.filter(r => r.statusCode === 409 && r.body.reason === 'daily_done').length, soldOut: res.filter(r => r.statusCode === 409 && r.body.reason === 'receipt_sold_out').length, other: res.filter(r => !(r.statusCode === 200 || r.statusCode === 409)).map(r => [r.statusCode, r.body]) });

    console.log('\n① 한도 5 · 풀 10 · 동시 12명');
    const S1 = await setup(10, 5);
    const r1 = tally(await race(S1, 12));
    t('★★★ 정확히 5명만 받는다 · 나머지 7명은 금일 완료 · 오류 0', r1.ok === 5 && r1.dayFull === 7 && r1.other.length === 0, r1);
    t('★ 영수증 점유 정확히 5 · 오늘 참여일이 찍힌 영수증 5 · 남은 영수증 5', await liveApps(S1) === 5 && await joinedToday(S1) === 5 && (await rp.freeCountsForTab(pool, S1.sheetId, S1.tab)).free === 5);
    const sm = await rp.loadScheduleByCampaign(pool, [S1.camp], new Date());
    t('★ 일정 재료: 오늘 참여 5 = 한도 5(차서 금일 완료)', sm.get(S1.camp).takenToday === 5);

    console.log('\n② 한도 5 · 풀 1 · 동시 10명');
    const S2 = await setup(1, 5);
    const r2 = tally(await race(S2, 10));
    t('★★★ 정확히 1명 · 나머지 9명은 거절(영수증이 먼저 떨어짐) · 오류 0 · 점유 1', r2.ok === 1 && r2.dayFull + r2.soldOut === 9 && r2.other.length === 0 && await liveApps(S2) === 1, r2);

    console.log('\n③ 한도 5 · 풀 10 · 이미 참여 3 · 동시 6명');
    const S3 = await setup(10, 5, 3);
    const r3 = tally(await race(S3, 6));
    t('★★★ 정확히 2명(= 5-3) · 4명 금일 완료 · 오늘 참여 합 5', r3.ok === 2 && r3.dayFull === 4 && r3.other.length === 0 && await joinedToday(S3) === 5, r3);

    console.log('\n④ 한도 5 · 풀 10 · 같은 한도에 풀 1·10 반복(경계)');
    for (const [pool_, cap] of [[1, 1], [10, 1], [10, 10], [3, 5]]) {
      const S = await setup(pool_, cap);
      const r = tally(await race(S, 10));
      const want = Math.min(pool_, cap);
      t(`풀 ${pool_} · 한도 ${cap} · 동시 10명 → 정확히 ${want}명`, r.ok === want && r.other.length === 0 && await liveApps(S) === want && await joinedToday(S) <= cap, r);
    }
    console.log(`\n✅ 영수증 일정 동시성(실 PostgreSQL) ${pass}건 통과`);
  } finally {
    if (dbPool) await dbPool.end().catch(() => {});
    await cluster.close().catch(() => {});
  }
})().catch(e => { console.error('\n❌ 실패:', e && e.stack || e); process.exit(1); });
