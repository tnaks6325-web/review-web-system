/**
 * applyQueue.test.js — 참여 신청 대기열(결정 571): 기다리는 신청은 DB 연결을 쥐지 않는다.
 * ① 대기열 자체(순서·공고별 2건·시간 초과·떠난 손님·남는 것 없음) ② 진짜 라우터(PGlite · 가짜 이름·가짜 계좌).
 */
const assert = require('assert');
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
  finally { queue.settings.waitMs = 12000; }
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const timers = () => process.getActiveResourcesInfo().filter(k => k === 'Timeout').length;
const liveRes = () => Object.assign(new EventEmitter(), fx.fakeRes(), { destroyed: false });
/* 아직 안 끝난 약속인지 */
const state = (p) => Promise.race([p.then(() => 'done', () => 'done'), sleep(20).then(() => 'waiting')]);

(async () => {
  console.log('\n▶ 참여 신청 대기열(결정 571)\n');
  console.log('① 대기열');
  await t('설정: 공고당 2건 · 최대 12초', () => assert.deepStrictEqual(queue.settings, { perCampaign: 2, waitMs: 12000 }));
  await t('★ 공고별 2건까지 · 먼저 온 순서대로 · 다른 공고는 기다리지 않는다', async () => {
    const before = timers();
    const first = await queue.enter('A');
    const second = await queue.enter('A');
    const order = [];
    const waiting = [3, 4, 5].map(n => queue.enter('A').then((turn) => { order.push(n); return turn; }));
    assert.strictEqual(await state(waiting[0]), 'waiting');
    assert.deepStrictEqual(queue.snapshot(), { A: { active: 2, waiting: 3 } });
    const other = await queue.enter('B');
    assert.ok(other.ok, '다른 공고');
    other.release();
    first.release();
    first.release();   // 두 번 불러도 한 자리만
    const third = await waiting[0];
    assert.strictEqual(await state(waiting[1]), 'waiting');
    second.release();
    const fourth = await waiting[1];
    third.release();
    const fifth = await waiting[2];
    assert.deepStrictEqual(order, [3, 4, 5]);
    fourth.release(); fifth.release();
    assert.deepStrictEqual(queue.snapshot(), {}, '빈 공고는 지운다');
    await sleep(0);
    assert.strictEqual(timers(), before, '타이머가 남지 않는다');
  });
  await t('★ 시간 초과 = {timeout} · 줄에서 빠지고 뒷사람에게 영향 없다', async () => {
    const a = await queue.enter('A'), b = await queue.enter('A');
    queue.settings.waitMs = 30;
    const res = liveRes();
    assert.deepStrictEqual(await queue.enter('A', res), { ok: false, timeout: true });
    assert.strictEqual(res.listenerCount('close'), 0);
    assert.deepStrictEqual(queue.snapshot(), { A: { active: 2, waiting: 0 } });
    a.release(); b.release();
    assert.deepStrictEqual(queue.snapshot(), {});
  });
  await t('★ 기다리다 떠난 손님(연결 끊김)은 건너뛴다', async () => {
    const a = await queue.enter('A'), b = await queue.enter('A');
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
    turn.release(); b.release();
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
  const occupy = async (id) => [await queue.enter(id), await queue.enter(id)];
  const free = (turns) => turns.forEach(x => x.release());
  const rowsOf = async (rv) => Number((await w.q('SELECT COUNT(*) AS n FROM campaign_applications WHERE owner_phone8 = $1', [rv.phone8])).rows[0].n);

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
  await t('★ 12초(시험 30ms) 넘게 기다리면 503 apply_busy · reason 없음 · 쓰기 0', async () => {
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
    const req = {
      method: 'POST', path: `/api/campaign/${camps.plain.id}/apply`, params: { id: camps.plain.id }, query: {}, headers: {}, ip: '127.0.0.1', get: () => '',
      reviewer: { ownerReviewerId: rv.id, loginName: rv.name, loginPhone8: rv.phone8, loginKind: 'self' },
      body: { name: rv.name, phone: rv.phone },
    };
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
