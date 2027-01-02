/**
 * campaignListRefill.test.js — 공고 목록의 5초 캐시가 끝났을 때 한 번만 다시 읽는다(결정 571).
 * 진짜 라우터 + PGlite(가짜 공고).
 */
const assert = require('assert');

if (!process.env.PGLITE_MODULE) { try { require.resolve('@electric-sql/pglite'); } catch (_) { console.log('SKIP campaignListRefill: PGLITE_MODULE 없음'); process.exit(0); } }
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-list-refill';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';

const { openApplyWorld } = require('./helpers/applyWorldFixture');
const fx = require('./helpers/pairApplyFixture');

let pass = 0;
// 약속이 끝내 안 풀리면 node 는 조용히 0 으로 끝난다 — 끝까지 못 간 실행은 실패다.
let finished = false;
process.on('exit', (code) => { if (!finished && code === 0) { console.log('✗ 끝까지 실행되지 않았다'); process.exitCode = 1; } });
const fails = [];
const t = async (name, fn) => {
  try { await fn(); pass += 1; console.log('  ✓', name); }
  catch (e) { fails.push(name); console.log('  ✗', name, '\n     ', String(e.stack || e.message).split('\n').slice(0, 10).join('\n      ')); }
};
const LIST_SQL = /FROM recruit_campaigns\s+WHERE status IN \('active', 'closed'\)/;

(async () => {
  console.log('\n▶ 공고 목록 한 번 읽기(결정 571)\n');
  const w = await openApplyWorld();
  await w.build(['plain', 'options', 'shared']);
  require('../src/utils/logger').logger.level = 'silent';
  const router = require('../src/routes/campaign.routes');
  const handle = fx.handlerOf(router, 'get', '/list');
  const list = async () => {
    const res = fx.fakeRes();
    let err = null;
    await handle({ params: {}, query: {}, headers: {}, get: () => '' }, res, (e) => { err = e; });
    return { res, err };
  };
  const realQuery = w.pool.query;
  let listReads = 0, afterRead = null;
  w.pool.query = async (s, p) => {
    const isList = LIST_SQL.test(String(s));
    if (isList) listReads += 1;
    const hook = isList ? afterRead : null;
    const out = await realQuery(s, p);
    if (hook) await hook();
    return out;
  };
  const ids = (r) => r.res.body.data.map(c => c.id).sort();

  await t('★ 동시 30건 = 다시 읽기 한 번 · 모두 같은 목록', async () => {
    router.invalidateListCache();
    listReads = 0;
    const all = await Promise.all(Array.from({ length: 30 }, list));
    assert.strictEqual(listReads, 1);
    for (const r of all) { assert.strictEqual(r.err, null); assert.deepStrictEqual(ids(r), ids(all[0])); }
    assert.ok(ids(all[0]).length >= 4);
    await list();
    assert.strictEqual(listReads, 1, '5초 안은 캐시');
  });
  await t('★ 5초가 지난 뒤 동시 30건 = 한 번 더', async () => {
    const realNow = Date;
    const shift = 6000;
    global.Date = class extends realNow { constructor(...a) { if (a.length) super(...a); else super(realNow.now() + shift); } static now() { return realNow.now() + shift; } };
    try {
      listReads = 0;
      await Promise.all(Array.from({ length: 30 }, list));
      assert.strictEqual(listReads, 1);
    } finally { global.Date = realNow; }
  });
  await t('★ 실패는 기다린 요청에만 · 남기지 않는다(다음 요청이 다시 읽어 성공)', async () => {
    router.invalidateListCache();
    listReads = 0;
    w.state.fail = LIST_SQL;
    let all;
    try { all = await Promise.all(Array.from({ length: 10 }, list)); } finally { w.state.fail = null; }
    assert.strictEqual(listReads, 1);
    for (const r of all) assert.ok(r.err, '기다린 요청은 모두 오류');
    const next = await list();
    assert.strictEqual(next.err, null);
    assert.strictEqual(next.res.body.ok, true);
    assert.strictEqual(listReads, 2);
  });
  await t('★ 읽는 중에 캐시를 비우면 뒤 요청은 새로 읽고, 옛 결과는 남지 않는다', async () => {
    router.invalidateListCache();
    listReads = 0;
    let open; const gate = new Promise(resolve => { open = resolve; });
    let reached; const atGate = new Promise(resolve => { reached = resolve; });
    afterRead = async () => { afterRead = null; reached(); await gate; };
    const first = list();       // 옛 값을 읽고 멈춰 있다
    await atGate;
    await w.seed.mkCampaign({ id: 'camp_w_new' });
    router.invalidateListCache();
    const second = await Promise.race([list(), new Promise(resolve => setTimeout(() => resolve(null), 3000))]);
    open();
    const a = await first;
    assert.ok(second, '뒤 요청이 옛 읽기를 기다렸다');
    assert.ok(ids(second).includes('camp_w_new'));
    assert.ok(!ids(a).includes('camp_w_new'));
    const third = await list();
    assert.ok(ids(third).includes('camp_w_new'), '늦게 끝난 옛 읽기가 덮지 않는다');
    assert.strictEqual(listReads, 2);
  });

  console.log(`\n통과 ${pass} · 실패 ${fails.length}`);
  finished = true;
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
