/**
 * applyQueueNativePg.test.js — 참여 신청 대기열(결정 571) 진짜 PostgreSQL 동시성 시험(고른 사람만 실행).
 * 실행: APPLY_QUEUE_NATIVE_PG_TEST=1 또는 --native. 임시 클러스터를 새로 만들고 그 안에 UTF8 DB 를 따로 만든다
 * (--scratch=<폴더> 로 임시 위치를 바꿀 수 있다). 바깥 DB 에는 접속하지 않는다. 가짜 이름·가짜 계좌만.
 */
const assert = require('assert');

if (process.env.APPLY_QUEUE_NATIVE_PG_TEST !== '1' && !process.argv.includes('--native')) {
  console.log('SKIP applyQueueNativePg: APPLY_QUEUE_NATIVE_PG_TEST=1 또는 --native 일 때만 실행');
  process.exit(0);
}
const scratchArg = process.argv.find((a) => a.startsWith('--scratch='));
if (scratchArg) process.env.CAPTURE_TEST_SCRATCH = scratchArg.slice('--scratch='.length);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-apply-queue';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';

const { startNativeCaptureDatabase } = require('./helpers/captureNativePgFixture');
const fx = require('./helpers/pairApplyFixture');

// 약속이 끝내 안 풀리면 node 는 조용히 0 으로 끝난다 — 끝까지 못 간 실행은 실패다.
let finished = false;
process.on('exit', (code) => { if (!finished && code === 0) { console.log('✗ 끝까지 실행되지 않았다'); process.exitCode = 1; } });

(async () => {
  console.log('\n▶ 참여 신청 대기열 — 진짜 PostgreSQL 동시성\n');
  const h = await startNativeCaptureDatabase();   // PG*·DATABASE_URL 환경값은 여기서 지워진다
  const { Pool } = require('pg');
  const connect = (extra) => new Pool({ host: '127.0.0.1', port: h.port, user: 'capturetest', password: 'local-test-only', database: 'queuetest', ...extra });
  let raw, failed = null;
  try {
    await h.pool.query(`CREATE DATABASE queuetest ENCODING 'UTF8' TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C'`);
    const mig = connect({ max: 1 });
    await fx.applyMigrations((sql) => mig.query(sql));
    await mig.end();
    raw = connect({ max: 50, connectionTimeoutMillis: 30000, options: '-c lock_timeout=20000 -c statement_timeout=30000' });
    const seen = { held: 0, peak: 0 };
    const pool = {
      query: (...a) => raw.query(...a),
      connect: async () => {
        const c = await raw.connect();
        seen.held += 1; seen.peak = Math.max(seen.peak, seen.held);
        return { query: (...a) => c.query(...a), release: (x) => { seen.held -= 1; c.release(x); }, on: c.on.bind(c), removeListener: c.removeListener.bind(c) };
      },
      on() {},
      end: () => raw.end(),
    };
    fx.usePool(pool);
    const q = (s, p) => raw.query(s, p);
    const seed = fx.seeder(q);
    const router = require('../src/routes/campaign.routes');
    const queue = require('../src/services/applyQueue.service');
    const { logger } = require('../src/utils/logger');
    logger.level = 'error';

    const apply = async (c, rv) => {
      const res = fx.fakeRes();
      await fx.handlerOf(router, 'post', '/:id/apply')({
        params: { id: c.id }, query: {}, headers: {}, ip: '127.0.0.1', get: () => '',
        reviewer: { ownerReviewerId: rv.id, loginName: rv.name, loginPhone8: rv.phone8, loginKind: 'self' },
        body: { name: rv.name, phone: rv.phone },
      }, res, (e) => { throw e; });
      return res;
    };
    const camp = await seed.mkCampaign({ recruit_total: 10, daily_limit: 10 });
    const people = [];
    for (let i = 0; i < 30; i += 1) people.push(await seed.mkReviewer(`몰림${i}`));

    const out = await Promise.all(people.map((rv) => apply(camp, rv)));
    const ok = out.filter((r) => r.statusCode === 200).length;
    const rows = Number((await q(`SELECT COUNT(*) AS n FROM campaign_applications WHERE campaign_id = $1 AND status = 'applied'`, [camp.id])).rows[0].n);
    console.log(`  30명 동시 → 성공 ${ok} · 거절 ${30 - ok} · 살아 있는 자리 ${rows} · 동시에 쥔 연결 최대 ${seen.peak}`);
    assert.strictEqual(ok, 10, '정원 10');
    assert.strictEqual(rows, 10, '초과 모집 없음');
    assert.ok(out.every((r) => r.statusCode === 200 || r.statusCode === 409), JSON.stringify(out.map((r) => r.statusCode)));
    assert.strictEqual(seen.peak, 1, `★ 한 공고에서 동시에 쥔 연결 ${seen.peak} (1이어야 한다)`);
    assert.strictEqual(seen.held, 0);
    assert.deepStrictEqual(queue.snapshot(), {});
    console.log('  ✓ 정원 10에 30명 동시 — 10명만 · 연결은 1개 · 줄에 남은 것 없음');
  } catch (e) {
    failed = e;
    console.error('  ✗', e.stack || e.message);
  } finally {
    if (raw) await raw.end().catch(() => {});
    await h.close();
  }
  finished = true;
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
