/**
 * applyNoPoolInTx.test.js — 참여 신청이 빌린 연결을 쥔 동안 풀을 또 부르지 않는다(결정 571).
 * 풀이 바닥나면 잠금을 쥔 신청이 두 번째 연결을 기다리고, 그 연결은 잠금을 기다리는 신청들이 쥐고 있다.
 * 작업 종류 캐시를 0초로 둬서 「캐시가 막 끝난」 갈래를 늘 태운다. PGlite + 진짜 라우터(가짜 이름·가짜 계좌).
 */
const assert = require('assert');

if (!process.env.PGLITE_MODULE) { try { require.resolve('@electric-sql/pglite'); } catch (_) { console.log('SKIP applyNoPoolInTx: PGLITE_MODULE 없음'); process.exit(0); } }
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-apply-lock';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';
process.env.WORK_KIND_CACHE_MS = '0';
const { openApplyWorld, lockSection } = require('./helpers/applyWorldFixture');

let pass = 0;

// 약속이 끝내 안 풀리면 node 는 조용히 0 으로 끝난다 — 끝까지 못 간 실행은 실패다.
let finished = false;
process.on('exit', (code) => { if (!finished && code === 0) { console.log('✗ 끝까지 실행되지 않았다'); process.exitCode = 1; } });
const fails = [];
const t = async (name, fn) => {
  try { await fn(); pass += 1; console.log('  ✓', name); }
  catch (e) { fails.push(name); console.log('  ✗', name, '\n     ', String(e.stack || e.message).split('\n').slice(0, 10).join('\n      ')); }
};

(async () => {
  console.log('\n▶ 잠금 중 풀 호출 없음(결정 571)\n');
  const w = await openApplyWorld();
  const camps = await w.build(['plain', 'plans', 'options', 'order', 'shared', 'notab', 'receipt', 'booking', 'qna']);
  const { logger } = require('../src/utils/logger');
  logger.level = 'error';
  const { qnaApplyClosed } = require('../src/services/qnaSlots.service');

  for (const [kind, camp] of Object.entries(camps)) {
    if (kind === 'peer') continue;
    if (kind === 'qna' && qnaApplyClosed(new Date())) { console.log('  - qna: 23:50 이후라 신청 시험 건너뜀'); continue; }
    await t(`★ ${kind}: 신청 성공 · 연결을 쥔 동안 pool.query 0`, async () => {
      const rv = await w.seed.mkReviewer('가짜리뷰어');
      w.usage.stray.length = 0;
      const res = await w.applyTo(camp, rv);
      assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
      assert.deepStrictEqual(w.usage.stray, []);
      assert.strictEqual(w.usage.held, 0, '연결 반납');
    });
  }

  await t('★ 잠금 뒤 작업 종류 조회가 실패해도 트랜잭션은 살고 신청된다(모름 = 종전)', async () => {
    const rv = await w.seed.mkReviewer('가짜리뷰어');
    w.state.fail = /tab_work_kind/;
    try {
      const { result, log } = await w.record(() => w.applyTo(camps.plain, rv));
      assert.strictEqual(result.statusCode, 200, JSON.stringify(result.body));
      const sec = lockSection(log);
      assert.ok(sec && sec.includes('ROLLBACK TO SAVEPOINT work_kind'), 'SAVEPOINT 로 되돌린다');
    } finally { w.state.fail = null; }
  });

  await t('★ 캐시가 살아 있으면 잠금 구간에 문장을 더하지 않는다', async () => {
    const wk = require.resolve('../src/services/workKindContext.service');
    delete require.cache[wk];
    process.env.WORK_KIND_CACHE_MS = '60000';
    const svc = require('../src/services/workKindContext.service');
    const c = camps.plain;
    const first = await svc.workKindForTab({ sheetId: c.linked_sheet_id, tabName: c.linked_tab_name });
    const client = await w.pool.connect();
    try {
      await client.query('BEGIN');
      const { result, log } = await w.record(() => svc.workKindForTabInTx({ sheetId: c.linked_sheet_id, tabName: c.linked_tab_name, client }));
      assert.strictEqual(result, first);
      assert.deepStrictEqual(log, []);
      await client.query('COMMIT');
    } finally { client.release(); }
  });

  console.log(`\n통과 ${pass} · 실패 ${fails.length}`);
  finished = true;
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
