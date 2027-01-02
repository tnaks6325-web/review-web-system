/**
 * applyQueue.test.js — 참여 신청 대기열(결정 571): 기다리는 신청은 DB 연결을 쥐지 않는다.
 * ① 대기열 자체(순서·공고별 1건·시간 초과·떠난 손님·남는 것 없음) ② 진짜 라우터(PGlite · 가짜 이름·가짜 계좌).
 */
const assert = require('assert');
const http = require('http');
const { EventEmitter } = require('events');

if (!process.env.PGLITE_MODULE) { try { require.resolve('@electric-sql/pglite'); } catch (_) { console.log('SKIP applyQueue: PGLITE_MODULE 없음'); process.exit(0); } }
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-apply-queue';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';
process.env.CAMPAIGN_PAIR_APPLY = 'all';
const { openApplyWorld } = require('./helpers/applyWorldFixture');
const fx = require('./helpers/pairApplyFixture');
const queue = require('../src/services/applyQueue.service');

let pass = 0;

// 약속이 끝내 안 풀리면 node 는 조용히 0 으로 끝난다 — 끝까지 못 간 실행은 실패다.
let finished = false;
process.on('exit', (code) => { if (!finished && code === 0) { console.log('✗ 끝까지 실행되지 않았다'); process.exitCode = 1; } });
const fails = [];
const t = async (name, fn) => {
  try { await fn(); pass += 1; console.log('  ✓', name); }
  catch (e) { fails.push(name); console.log('  ✗', name, '\n     ', String(e.stack || e.message).split('\n').slice(0, 10).join('\n      ')); }
  finally { queue.settings.waitMs = 11000; }
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const timers = () => process.getActiveResourcesInfo().filter(k => k === 'Timeout').length;
const liveRes = () => Object.assign(new EventEmitter(), fx.fakeRes(), { destroyed: false });
/* 아직 안 끝난 약속인지 */
const state = (p) => Promise.race([p.then(() => 'done', () => 'done'), sleep(20).then(() => 'waiting')]);

(async () => {
  console.log('\n▶ 참여 신청 대기열(결정 571)\n');
  console.log('① 대기열');
  await t('설정: 공고당 1건 · 최대 11초', () => assert.deepStrictEqual(queue.settings, { perCampaign: 1, waitMs: 11000 }));
  await t('★ 공고별 한 건씩 · 먼저 온 순서대로 · 다른 공고는 기다리지 않는다', async () => {
    const before = timers();
    const first = await queue.enter('A');
    const order = [];
    const waiting = [2, 3, 4].map(n => queue.enter('A').then((turn) => { order.push(n); return turn; }));
    assert.strictEqual(await state(waiting[0]), 'waiting', '두 번째는 첫 번째가 끝날 때까지 들어가지 않는다');
    assert.deepStrictEqual(queue.snapshot(), { A: { active: 1, waiting: 3 } });
    const other = await queue.enter('B');
    assert.ok(other.ok, '다른 공고');
    other.release();
    first.release();
    first.release();   // 두 번 불러도 한 자리만
    const second = await waiting[0];
    assert.strictEqual(await state(waiting[1]), 'waiting');
    second.release();
    const third = await waiting[1];
    third.release();
    const fourth = await waiting[2];
    assert.deepStrictEqual(order, [2, 3, 4]);
    fourth.release();
    assert.deepStrictEqual(queue.snapshot(), {}, '빈 공고는 지운다');
    await sleep(0);
    assert.strictEqual(timers(), before, '타이머가 남지 않는다');
  });
  await t('★ 시간 초과 = {timeout} · 줄에서 빠지고 뒷사람에게 영향 없다', async () => {
    const a = await queue.enter('A');
    queue.settings.waitMs = 30;
    const res = liveRes();
    assert.deepStrictEqual(await queue.enter('A', res), { ok: false, timeout: true });
    assert.strictEqual(res.listenerCount('close'), 0);
    assert.deepStrictEqual(queue.snapshot(), { A: { active: 1, waiting: 0 } });
    a.release();
    assert.deepStrictEqual(queue.snapshot(), {});
  });
  await t('★ 기다리다 떠난 손님(연결 끊김)은 건너뛴다', async () => {
    const a = await queue.enter('A');
    const gone = liveRes(), stays = liveRes(), silent = liveRes();
    const p1 = queue.enter('A', gone), p2 = queue.enter('A', silent), p3 = queue.enter('A', stays);
    gone.emit('close');
    assert.deepStrictEqual(await p1, { ok: false, gone: true });
    silent.destroyed = true;   // close 를 못 들었어도 차례가 올 때 다시 본다
    a.release();
    assert.deepStrictEqual(await p2, { ok: false, gone: true });
    const turn = await p3;
    assert.ok(turn.ok, '다음 사람이 바로 받는다');
    assert.strictEqual(stays.listenerCount('close'), 0);
    turn.release();
    assert.deepStrictEqual(queue.snapshot(), {});
    assert.deepStrictEqual(await queue.enter('A', Object.assign(liveRes(), { destroyed: true })), { ok: false, gone: true });
    assert.deepStrictEqual(queue.snapshot(), {});
  });

  console.log('② 진짜 라우터');
  const w = await openApplyWorld();
  const camps = await w.build(['plain', 'plans']);
  const { logger } = require('../src/utils/logger');
  logger.level = 'silent';
  const router = require('../src/routes/campaign.routes');
  const occupy = async (id) => [await queue.enter(id)];
  const free = (turns) => turns.forEach(x => x.release());
  const rowsOf = async (rv) => Number((await w.q('SELECT COUNT(*) AS n FROM campaign_applications WHERE owner_phone8 = $1', [rv.phone8])).rows[0].n);
  const realConnect = w.pool.connect;
  /* 연결을 빌리는 일만 잠깐 바꾼다 */
  const withConnect = async (connect, fn) => {
    w.pool.connect = connect;
    try { return await fn(); } finally { w.pool.connect = realConnect; }
  };
  const reqOf = (camp, rv) => ({
    method: 'POST', path: `/api/campaign/${camp.id}/apply`, params: { id: camp.id }, query: {}, headers: {}, ip: '127.0.0.1', get: () => '',
    reviewer: { ownerReviewerId: rv.id, loginName: rv.name, loginPhone8: rv.phone8, loginKind: 'self' },
    body: { name: rv.name, phone: rv.phone },
  });

  await t('★ 차례를 기다리는 동안 연결을 빌리지 않는다 → 차례가 오면 신청된다', async () => {
    const turns = await occupy(camps.plain.id);
    const rv = await w.seed.mkReviewer('가짜리뷰어');
    const connects = w.usage.connects;
    const p = w.applyTo(camps.plain, rv);
    await sleep(80);
    assert.strictEqual(await state(p), 'waiting');
    assert.strictEqual(w.usage.connects, connects, '기다리는 동안 연결 0');
    free(turns);
    const res = await p;
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(queue.snapshot(), {});
  });
  await t('★ 다른 공고의 신청은 기다리지 않는다', async () => {
    const turns = await occupy(camps.plain.id);
    const rv = await w.seed.mkReviewer('가짜리뷰어');
    const res = await w.applyTo(camps.plans, rv);
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
    free(turns);
  });
  await t('★ 11초(시험 30ms) 넘게 기다리면 503 apply_busy · reason 없음 · 쓰기 0', async () => {
    const turns = await occupy(camps.plain.id);
    queue.settings.waitMs = 30;
    const rv = await w.seed.mkReviewer('가짜리뷰어');
    const connects = w.usage.connects;
    const res = await w.applyTo(camps.plain, rv);
    assert.strictEqual(res.statusCode, 503);
    assert.strictEqual(res.body.code, 'apply_busy');
    assert.strictEqual(res.body.ok, false);
    assert.ok(!('reason' in res.body), '화면이 「잠시 후 다시」로 보이려면 reason 이 없어야 한다');
    assert.ok(/[가-힣]/.test(res.body.error));
    assert.strictEqual(w.usage.connects, connects);
    assert.strictEqual(await rowsOf(rv), 0);
    free(turns);
  });
  await t('★ 기다리다 떠난 손님에게는 자리를 잡지 않는다', async () => {
    const turns = await occupy(camps.plain.id);
    const rv = await w.seed.mkReviewer('가짜리뷰어');
    const res = liveRes();
    const connects = w.usage.connects;
    const p = w.applyTo(camps.plain, rv, {}, res);
    await sleep(40);
    res.destroyed = true; res.emit('close');
    await p;
    free(turns);
    assert.strictEqual(res.body, null);
    assert.strictEqual(w.usage.connects, connects);
    assert.strictEqual(await rowsOf(rv), 0);
    assert.deepStrictEqual(queue.snapshot(), {});
  });
  await t('★ 연결을 기다리는 사이 떠난 손님: BEGIN 전에 그만둔다 · 연결·차례 반납 · 쓰기 0', async () => {
    const rv = await w.seed.mkReviewer('가짜리뷰어');
    const res = liveRes();
    const connects = w.usage.connects;
    const seen = await withConnect(async () => { const c = await realConnect(); res.destroyed = true; return c; },
      () => w.record(() => w.applyTo(camps.plain, rv, {}, res)));
    assert.strictEqual(w.usage.connects, connects + 1, '연결까지는 갔다');
    assert.deepStrictEqual(seen.log.filter(s => /^BEGIN/.test(s)), [], 'BEGIN 을 보내지 않는다');
    assert.strictEqual(res.body, null);
    assert.strictEqual(w.usage.held, 0, '연결 반납');
    assert.deepStrictEqual(queue.snapshot(), {}, '차례 반납');
    assert.strictEqual(await rowsOf(rv), 0);
  });
  await t('★ 진짜 HTTP 응답에서도 연결을 기다리는 사이의 끊김을 알아본다', async () => {
    const rv = await w.seed.mkReviewer('가짜리뷰어');
    const handle = fx.handlerOf(router, 'post', '/:id/apply');
    let response, answered = false, done;
    const handled = new Promise(resolve => { done = resolve; });
    const server = http.createServer((_, res) => {
      response = res;
      res.status = (c) => { res.statusCode = c; return res; };
      res.json = (b) => { answered = true; res.end(JSON.stringify(b)); return res; };
      done(handle(reqOf(camps.plain, rv), res, (e) => { throw e; }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const client = http.request({ host: '127.0.0.1', port: server.address().port, method: 'POST' });
    client.on('error', () => {});
    try {
      await withConnect(async () => {
        const c = await realConnect();
        const closed = new Promise(resolve => response.once('close', resolve));
        client.destroy();   // 손님이 화면을 닫았다
        await closed;
        return c;
      }, async () => { client.end(); await handled; });
    } finally { server.closeAllConnections(); server.close(); }
    assert.strictEqual(answered, false);
    assert.strictEqual(w.usage.held, 0);
    assert.deepStrictEqual(queue.snapshot(), {});
    assert.strictEqual(await rowsOf(rv), 0);
  });
  await t('★ 거절(잠금 안 ROLLBACK) · 예외 · 연결 실패에도 차례를 돌려준다', async () => {
    const rv = await w.seed.mkReviewer('가짜리뷰어');
    assert.strictEqual((await w.applyTo(camps.plain, rv)).statusCode, 200);
    const again = await w.applyTo(camps.plain, rv);
    assert.notStrictEqual(again.statusCode, 200, '같은 사람 두 번째는 거절');
    assert.deepStrictEqual(queue.snapshot(), {}, '거절 뒤');

    const rv2 = await w.seed.mkReviewer('가짜리뷰어');
    w.state.fail = /INSERT INTO campaign_applications/;
    try { await assert.rejects(w.applyTo(camps.plain, rv2)); } finally { w.state.fail = null; }
    assert.deepStrictEqual(queue.snapshot(), {}, '예외 뒤');

    w.usage.failConnect = 1;
    await assert.rejects(w.applyTo(camps.plain, rv2), /timeout exceeded when trying to connect/);
    assert.deepStrictEqual(queue.snapshot(), {}, '연결 실패 뒤');
    assert.strictEqual(w.usage.held, 0);
    assert.strictEqual((await w.applyTo(camps.plain, rv2)).statusCode, 200, '그 뒤 정상 신청');
  });
  await t('★ 연결을 빌리지 못해도 답이 나간다(5xx · 사유 없음) · 차례 반납 · 쓰기 0 · 다음 사람은 통과', async () => {
    const { errorHandler } = require('../src/middleware/error.middleware');
    const rv = await w.seed.mkReviewer('가짜리뷰어');
    const res = fx.fakeRes();
    const req = reqOf(camps.plain, rv);
    w.usage.failConnect = 1;
    await fx.handlerOf(router, 'post', '/:id/apply')(req, res, (e) => errorHandler(e, req, res, () => {}));
    assert.ok(res.body, '답이 나간다');
    assert.ok(res.statusCode >= 500, `status ${res.statusCode}`);
    assert.ok(!('reason' in res.body), '화면이 「잠시 후 다시」로 보이려면 reason 이 없어야 한다');
    assert.strictEqual(res.body.ok, false);
    assert.ok(/[가-힣]/.test(res.body.error));
    assert.deepStrictEqual(queue.snapshot(), {}, '차례 반납');
    assert.strictEqual(w.usage.held, 0);
    assert.strictEqual(await rowsOf(rv), 0);
    assert.strictEqual((await w.applyTo(camps.plain, rv)).statusCode, 200, '다음 신청은 통과');
  });
  await t('★ 연결 반납이 던져도 차례는 돌아온다 · 다음 사람은 통과', async () => {
    const rv = await w.seed.mkReviewer('가짜리뷰어');
    await withConnect(async () => { const c = await realConnect(); return { ...c, release() { c.release(); throw new Error('release failed'); } }; },
      () => assert.rejects(w.applyTo(camps.plain, rv), /release failed/));
    assert.deepStrictEqual(queue.snapshot(), {}, '차례 반납');
    const next = await w.seed.mkReviewer('가짜리뷰어');
    assert.strictEqual((await w.applyTo(camps.plain, next)).statusCode, 200);
  });
  await t('★ 함께 신청(/pair/apply)은 줄을 서지 않는다(이미 연결을 쥔 길)', async () => {
    const P = await w.seed.mkCampaign({ id: 'camp_q_popular', is_popular: true, hold_ttl_min: 30 });
    const N = await w.seed.mkCampaign({ id: 'camp_q_normal' });
    const rv = await w.seed.mkReviewer('가짜리뷰어');
    const turns = [...await occupy(P.id), ...await occupy(N.id)];
    queue.settings.waitMs = 30;
    const res = fx.fakeRes();
    let err = null;
    await fx.handlerOf(router, 'post', '/pair/apply')({
      params: {}, query: {}, headers: {}, ip: '127.0.0.1', get: () => '',
      reviewer: { ownerReviewerId: rv.id, loginName: rv.name, loginPhone8: rv.phone8, loginKind: 'self' },
      body: { popularId: P.id, normalId: N.id, name: rv.name, phone: rv.phone },
    }, res, (e) => { err = e; });
    free(turns);
    assert.ifError(err);
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
  });

  console.log(`\n통과 ${pass} · 실패 ${fails.length}`);
  finished = true;
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
