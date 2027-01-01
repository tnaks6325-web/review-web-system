/**
 * campaignPairNativePg.test.js — 함께 신청(결정 548) 진짜 PostgreSQL 동시성 시험(고른 사람만 실행).
 * 실행: PAIR_NATIVE_PG_TEST=1 또는 --native. 임시 클러스터를 새로 만들고 그 안에 UTF8 DB 를 따로 만든다
 * (--scratch=<폴더> 로 임시 위치를 바꿀 수 있다). 바깥 DB 에는 접속하지 않는다. 가짜 이름·가짜 계좌만.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

if (process.env.PAIR_NATIVE_PG_TEST !== '1' && !process.argv.includes('--native')) {
  console.log('SKIP campaignPairNativePg: PAIR_NATIVE_PG_TEST=1 또는 --native 일 때만 실행');
  process.exit(0);
}
const scratchArg = process.argv.find((a) => a.startsWith('--scratch='));
if (scratchArg) process.env.CAPTURE_TEST_SCRATCH = scratchArg.slice('--scratch='.length);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-campaign-pair';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';
process.env.CAMPAIGN_PAIR_APPLY = 'all';

const { startNativeCaptureDatabase } = require('./helpers/captureNativePgFixture');
const fx = require('./helpers/pairApplyFixture');

(async () => {
  console.log('\n▶ 함께 신청 — 진짜 PostgreSQL 동시성\n');
  const h = await startNativeCaptureDatabase();   // PG*·DATABASE_URL 환경값은 여기서 지워진다
  const { Pool } = require('pg');
  const connect = (extra) => new Pool({ host: '127.0.0.1', port: h.port, user: 'capturetest', password: 'local-test-only', database: 'pairtest', ...extra });
  const fails = [];
  let raw;
  try {
    await h.pool.query(`CREATE DATABASE pairtest ENCODING 'UTF8' TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C'`);
    const mig = connect({ max: 1 });
    await fx.applyMigrations((sql) => mig.query(sql));
    await mig.end();
    // 운영 풀과 같은 크기(20). 교착은 lock_timeout 보다 먼저(deadlock_timeout 1초) 잡힌다.
    raw = connect({ max: 20, connectionTimeoutMillis: 30000, options: '-c lock_timeout=20000 -c statement_timeout=30000' });
    const errors = [];
    const note = (e) => { errors.push({ code: e.code || '', message: e.message }); throw e; };
    const pool = {
      query: (...a) => raw.query(...a).catch(note),
      connect: async () => {
        const c = await raw.connect();
        return { query: (...a) => c.query(...a).catch(note), release: (x) => c.release(x), on: c.on.bind(c), removeListener: c.removeListener.bind(c) };
      },
      on() {},
      end: () => raw.end(),
    };
    fx.usePool(pool);
    const q = (s, p) => raw.query(s, p);
    const seed = fx.seeder(q);
    const router = require('../src/routes/campaign.routes');
    const { logger } = require('../src/utils/logger');
    logger.level = 'error';
    const enc = (await q('SHOW server_encoding')).rows[0].server_encoding;
    console.log(`  서버: ${h.version.split(' on ')[0]} · DB 글자 방식 ${enc} · 연결 풀 20`);

    async function call(p, { params = {}, body = {}, reviewer = null }) {
      const res = fx.fakeRes();
      let err = null;
      await fx.handlerOf(router, 'post', p)({ params, body, query: {}, headers: {}, reviewer, ip: '127.0.0.1', get: () => '' }, res, (e) => { err = e; });
      return { status: err ? 500 : res.statusCode, body: res.body, err };
    }
    const session = (rv) => ({ ownerReviewerId: rv.id, loginName: rv.name, loginPhone8: rv.phone8, loginKind: 'self' });
    const pairApply = (rv, P, N) => call('/pair/apply', { body: { popularId: P.id, normalId: N.id, name: rv.name, phone: rv.phone }, reviewer: session(rv) });
    const single = (rv, c) => call('/:id/apply', { params: { id: c.id }, body: { name: rv.name, phone: rv.phone }, reviewer: session(rv) });
    const credit = (rv, c) => q(`INSERT INTO campaign_applications (campaign_id, applicant_name, applicant_phone, phone8, owner_phone8, status, applied_at, submitted_at, hold_token)
      VALUES ($1, $2, $3, $4, $4, 'submitted', NOW() - interval '1 hour', NOW() - interval '30 minutes', $5)`, [c.id, rv.name, rv.phone, rv.phone8, 'past-' + rv.phone8]);
    const reviewers = async (n, tag) => { const out = []; for (let i = 0; i < n; i += 1) out.push(await seed.mkReviewer(`${tag}${i}`)); return out; };
    const liveIn = async (c) => Number((await q(`SELECT COUNT(*) AS n FROM campaign_applications WHERE campaign_id = $1 AND status = 'applied' AND expires_at > NOW()`, [c.id])).rows[0].n);
    const rowsOf = async (rv, camps) => (await q('SELECT id, campaign_id, status, pair_application_id FROM campaign_applications WHERE phone8 = $1 AND campaign_id = ANY($2::text[]) ORDER BY id', [rv.phone8, camps.map((c) => c.id)])).rows;
    // 고아 = 살아 있는 줄 중 짝이 없는 것(함께 신청만 한 사람 기준: 0줄 또는 서로 이어진 2줄)
    const orphanCount = (rows) => {
      if (!rows.length) return 0;
      const linked = rows.filter((r) => r.pair_application_id != null && rows.some((x) => x.id === r.pair_application_id));
      return rows.length - linked.length * 2;
    };
    const tally = (results) => {
      const out = {};
      for (const r of results) {
        const key = r.status === 200 ? '성공' : (r.status === 500 ? `500 ${r.err && r.err.message}` : `${r.status} ${(r.body && (r.body.reason || r.body.code)) || ''}`);
        out[key] = (out[key] || 0) + 1;
      }
      return out;
    };
    const deadlocks = () => errors.filter((e) => e.code === '40P01').length;
    const lockTimeouts = () => errors.filter((e) => e.code === '55P03' || e.code === '57014').length;

    async function scenario(name, fn) {
      errors.length = 0;
      try {
        const info = await fn();
        assert.strictEqual(deadlocks(), 0, '교착(40P01) 발생');
        assert.strictEqual(lockTimeouts(), 0, '잠금·문장 시간초과 발생');
        console.log(`  ✓ ${name}\n      ${JSON.stringify(info)} · 교착 0 · 시간초과 0`);
      } catch (e) {
        fails.push(name);
        console.log(`  ✗ ${name}\n      교착 ${deadlocks()} · 시간초과 ${lockTimeouts()}\n      ${String(e.message).split('\n').slice(0, 8).join('\n      ')}`);
      }
    }
    const no500 = (results) => assert.strictEqual(results.filter((r) => r.status === 500).length, 0, JSON.stringify(tally(results)));

    await scenario('① 인기 자리 1개에 함께 신청 30건 동시 → 정확히 1쌍', async () => {
      const P = await seed.mkCampaign({ is_popular: true, hold_ttl_min: 30, recruit_total: 1, daily_limit: 1 });
      const N = await seed.mkCampaign();
      const rvs = await reviewers(30, '하나');
      const results = await Promise.all(rvs.map((rv) => pairApply(rv, P, N)));
      no500(results);
      let orphans = 0;
      for (const rv of rvs) orphans += orphanCount(await rowsOf(rv, [P, N]));
      const info = { 결과: tally(results), 인기: await liveIn(P), 일반: await liveIn(N), 짝없는줄: orphans };
      assert.deepStrictEqual([results.filter((r) => r.status === 200).length, info.인기, info.일반, orphans], [1, 1, 1, 0], JSON.stringify(info));
      return info;
    });

    await scenario('② 함께 20 + 인기 단건 20 + 일반 단건 20 = 60건 동시 → 두 공고 모두 정원 그대로', async () => {
      const P = await seed.mkCampaign({ is_popular: true, hold_ttl_min: 30, recruit_total: 7, daily_limit: 7 });
      const N = await seed.mkCampaign({ recruit_total: 9, daily_limit: 9 });
      const M = await seed.mkCampaign();
      const pairs = await reviewers(20, '함께');
      const pops = await reviewers(20, '인기');
      const nors = await reviewers(20, '일반');
      for (const rv of pops) await credit(rv, M);
      const jobs = [];
      for (let i = 0; i < 20; i += 1) jobs.push(pairApply(pairs[i], P, N), single(pops[i], P), single(nors[i], N));
      const results = await Promise.all(jobs);
      no500(results);
      let orphans = 0;
      let pairOk = 0;
      for (const rv of pairs) { const rows = await rowsOf(rv, [P, N]); orphans += orphanCount(rows); if (rows.length === 2) pairOk += 1; }
      const info = { 결과: tally(results), 인기: `${await liveIn(P)}/7`, 일반: `${await liveIn(N)}/9`, 쌍: pairOk, 짝없는줄: orphans };
      assert.deepStrictEqual([info.인기, info.일반, orphans], ['7/7', '9/9', 0], JSON.stringify(info));
      assert.strictEqual(results.filter((r, i) => i % 3 === 0 && r.status === 200).length, pairOk, JSON.stringify(info));
      return info;
    });

    await scenario('③ 같은 사람의 함께 5 + 일반 단건 5 + 인기 단건 5 동시(8명) → 교착 0', async () => {
      const P = await seed.mkCampaign({ is_popular: true, hold_ttl_min: 30, recruit_total: 500, daily_limit: 500 });
      const N = await seed.mkCampaign({ recruit_total: 500, daily_limit: 500 });
      const M = await seed.mkCampaign();
      const rvs = await reviewers(8, '같은');
      for (const rv of rvs) await credit(rv, M);
      const jobs = [];
      for (const rv of rvs) for (let i = 0; i < 5; i += 1) jobs.push(pairApply(rv, P, N), single(rv, N), single(rv, P));
      const results = await Promise.all(jobs);
      no500(results);
      let maxRows = 0;
      for (const rv of rvs) {
        const rows = await rowsOf(rv, [P, N]);
        maxRows = Math.max(maxRows, rows.filter((r) => r.status === 'applied').length);
        for (const c of [P, N]) assert.ok(rows.filter((r) => r.campaign_id === c.id && r.status === 'applied').length <= 1, JSON.stringify(rows));
      }
      return { 결과: tally(results), 사람당_최대_자리: maxRows };
    });

    await scenario('④ 작업표가 엇갈린 두 짝 + 공고를 섞은 짝·단건 동시(5회) → 교착 0', async () => {
      const big = { recruit_total: 2000, daily_limit: 2000 };
      // 짝1: a(작업표 X) + b(작업표 Y) · 짝2: c(작업표 Y) + d(작업표 X) — 공고 번호 순서로 잡으면 두 짝의 작업표 순서가 반대다
      const A = await seed.mkCampaign({ id: 'pair4_a', is_popular: true, hold_ttl_min: 30, linked_sheet_id: 'wt_x', linked_tab_name: '작업 X', ...big });
      const B = await seed.mkCampaign({ id: 'pair4_b', linked_sheet_id: 'wt_y', linked_tab_name: '작업 Y', ...big });
      const C = await seed.mkCampaign({ id: 'pair4_c', is_popular: true, hold_ttl_min: 30, linked_sheet_id: 'wt_y', linked_tab_name: '작업 Y', noTab: true, ...big });
      const D = await seed.mkCampaign({ id: 'pair4_d', linked_sheet_id: 'wt_x', linked_tab_name: '작업 X', noTab: true, ...big });
      // 인기 공고 번호가 일반보다 뒤인 짝
      const E = await seed.mkCampaign({ id: 'pair4_z', is_popular: true, hold_ttl_min: 30, ...big });
      const M = await seed.mkCampaign();
      const results = [];
      for (let round = 0; round < 5; round += 1) {
        const rvs = await reviewers(40, `엇갈${round}_`);
        const jobs = rvs.map((rv, i) => {
          const combo = [[A, B], [C, D], [E, B], [E, D]][i % 4];
          return pairApply(rv, combo[0], combo[1]);
        });
        const solo = await reviewers(8, `단건${round}_`);
        for (const [i, rv] of solo.entries()) {
          await credit(rv, M);
          jobs.push(single(rv, [B, D, A, C][i % 4]));
        }
        results.push(...await Promise.all(jobs));
      }
      no500(results);
      return { 결과: tally(results) };
    });

    const log = fs.readFileSync(path.join(h.dir, 'server.log'), 'utf8');
    const inLog = (log.match(/deadlock detected/g) || []).length;
    console.log(`\n  서버 기록의 "deadlock detected" ${inLog}회`);
    if (inLog) fails.push('서버 기록에 교착');
  } finally {
    if (raw) await raw.end().catch(() => {});
    await h.close();
  }
  console.log(`\n결과: ${fails.length ? '실패 ' + fails.length + ' — ' + fails.join(', ') : '모두 통과'}`);
  if (!fails.length) fs.rmSync(h.dir, { recursive: true, force: true });   // 이 시험이 만든 임시 클러스터만
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
