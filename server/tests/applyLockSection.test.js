/**
 * applyLockSection.test.js — 참여 신청의 잠금 구간 줄이기(결정 571).
 * ① 잠금 ~ COMMIT 문장 수 ② 같은 공고를 두 번 세지 않는다 ③ 부가 재료를 SAVEPOINT 하나로 묶어도 결과가 같다(표가 깨졌을 때 포함).
 * 저장소 migrations 를 그대로 올린 PGlite + 진짜 라우터(가짜 이름·가짜 계좌).
 */
const assert = require('assert');

if (!process.env.PGLITE_MODULE) { try { require.resolve('@electric-sql/pglite'); } catch (_) { console.log('SKIP applyLockSection: PGLITE_MODULE 없음'); process.exit(0); } }
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-apply-lock';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';
process.env.CAMPAIGN_TABLE_QUOTA = 'on';   // 원장 합산(_mergeCountBasis 가 항목을 고친다)까지 태운다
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
const countOf = (list, re) => list.filter(s => re.test(s)).length;
const MAIN_COUNT = /submitted_since_carry/;   // fetchCampaignCounts 의 신청 집계
const EXTRA_SAVEPOINT = /^SAVEPOINT (cs_order_quota|cdp_plans|ctq_orders|opt_day_caps|qna_today|booking_free|receipt_free|receipt_schedule)$/;

(async () => {
  console.log('\n▶ 참여 신청 잠금 구간(결정 571)\n');
  const w = await openApplyWorld();
  const camps = await w.build(['plain', 'plans', 'options', 'order', 'shared', 'notab', 'receipt', 'booking', 'qna']);
  const { logger } = require('../src/utils/logger');
  logger.level = 'error';
  const st = require('../src/services/campaignState.service');
  const router = require('../src/routes/campaign.routes');
  const ids = Object.values(camps).map(c => c.id);

  // 집계에 실릴 신청 몇 건(어제 확정·오늘 확정·살아 있는 홀드)
  let n = 0;
  for (const c of Object.values(camps)) {
    for (const [status, ago] of [['submitted', '26 hours'], ['submitted', '1 minute'], ['applied', '1 minute']]) {
      n += 1;
      const p8 = String(70000000 + n);
      await w.q(`INSERT INTO campaign_applications (campaign_id, applicant_name, applicant_phone, phone8, owner_phone8, status, applied_at, submitted_at, expires_at, hold_token)
                 VALUES ($1, $2, $3, $4, $4, $5::text, NOW() - $6::interval, CASE WHEN $5::text = 'submitted' THEN NOW() - $6::interval END, NOW() + interval '20 minutes', $7)`,
        [c.id, '가짜' + n, '010' + p8, p8, status, ago, 'seed-' + n]);
    }
  }

  // 원장 주문이 신청보다 많은 공고 — 합산(_mergeCountBasis)이 항목을 고치므로, 묶음이 뒤에서 깨졌을 때 반쯤 고친 값이 남으면 안 된다
  for (let i = 0; i < 4; i += 1) {
    await w.q(`INSERT INTO order_submissions (sheet_id, tab_name, submitted_at) VALUES ($1, $1, NOW() - INTERVAL '50 hours')`, ['campaign:' + camps.plain.id]);
  }

  console.log('① 잠금 ~ COMMIT');
  const measure = async (camp) => {
    const rv = await w.seed.mkReviewer('가짜리뷰어');
    const { result, log } = await w.record(() => w.applyTo(camp, rv));
    assert.strictEqual(result.statusCode, 200, `${camp.id} ${JSON.stringify(result.body)}`);
    return lockSection(log);
  };
  const sections = {};
  await t('종류별 신청 성공 · 잠금 구간 문장 수 기록', async () => {
    for (const k of ['plain', 'options', 'receipt', 'booking', 'shared']) sections[k] = await measure(camps[k]);
    console.log('     문장 수:', Object.entries(sections).map(([k, s]) => `${k}=${s.length}`).join(' '));
  });
  await t('★ 같은 탭에 다른 공고가 없으면 자기 공고를 한 번만 센다', () => {
    for (const k of ['plain', 'options', 'receipt', 'booking']) assert.strictEqual(countOf(sections[k], MAIN_COUNT), 1, `${k}: 신청 집계 ${countOf(sections[k], MAIN_COUNT)}번`);
    assert.strictEqual(countOf(sections.shared, MAIN_COUNT), 2, '같은 탭 공고가 있으면 그 공고만 한 번 더');
  });
  await t('★ 부가 재료는 SAVEPOINT 하나(cs_counts_group)로 묶는다', () => {
    assert.strictEqual(countOf(sections.plain, EXTRA_SAVEPOINT), 0);
    assert.strictEqual(countOf(sections.plain, /^SAVEPOINT cs_counts_group$/), 1);
    assert.strictEqual(countOf(sections.plain, /^RELEASE SAVEPOINT cs_counts_group$/), 1);
    assert.strictEqual(countOf(sections.plain, /^ROLLBACK TO SAVEPOINT cs_counts_group$/), 0);
  });
  // 고치기 전 88 · 고친 뒤 54(2027-01-02 실측). 조회를 잠금 안에 더하면 여기서 알린다.
  await t('문장 수 상한(옵션 없는 공고)', () => assert.ok(sections.plain.length <= 56, `plain=${sections.plain.length}`));

  console.log('② 연결(트랜잭션)로 센 값 = 풀로 센 값 — 부가 표가 깨져도');
  const noon = Date.parse(new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10) + 'T12:00:00+09:00');
  let step = 0;
  const both = async (failRe) => {
    step += 1;
    const now = new Date(noon + step * 180000);   // 풀 쪽 짧은 캐시(원장·발주)를 매번 지나게
    st.__resetPlanCacheForTest();
    st.__resetTableQuotaCacheForTest();
    w.state.fail = failRe;
    try {
      const viaPool = await st.fetchCampaignCounts(w.pool, ids, now);
      const client = await w.pool.connect();
      try {
        await client.query('BEGIN');
        const { result: viaClient, log } = await w.record(() => st.fetchCampaignCounts(client, ids, now));
        const alive = (await client.query('SELECT 1 AS ok')).rows[0].ok;   // 트랜잭션이 죽지 않았다
        await client.query('COMMIT');
        assert.strictEqual(alive, 1);
        return { viaPool, viaClient, log };
      } finally { client.release(); }
    } finally { w.state.fail = null; }
  };
  let healthy;
  await t('정상: 값이 같다 · 문장 순서 계약(066: 집계 → 부가)', async () => {
    const r = await both(null);
    healthy = r.viaClient;
    assert.deepStrictEqual(r.viaClient, r.viaPool);
    assert.strictEqual(r.viaClient.get(camps.plans.id).plans.size > 0 || Object.keys(r.viaClient.get(camps.plans.id).plans).length > 0, true, '계획이 실렸다');
    assert.ok(r.viaClient.get(camps.receipt.id).receiptFree >= 0, '영수증 재료가 실렸다');
    assert.ok(r.viaClient.get(camps.booking.id).bookingFree >= 0, '예약 재료가 실렸다');
    assert.ok(r.viaClient.get(camps.qna.id).qnaToday >= 0, 'Q&A 재료가 실렸다');
    assert.ok(r.viaClient.get(camps.order.id).orderQuota, '발주 정원이 실렸다');
    assert.strictEqual(r.viaClient.get(camps.plain.id).countBasis, 'max', '원장 합산까지 태웠다');
    assert.strictEqual(countOf(r.log, EXTRA_SAVEPOINT), 0);
  });
  const TABLES = ['campaign_daily_plans', 'order_submissions', 'work_orders', 'campaign_options', 'campaign_participants',
    'participant_edits', 'qna_slots', 'booking_slots', 'receipt_pool', 'recruit_campaigns', 'tab_configs'];
  await t('★ 표 하나씩 깨뜨려도 값이 같다(빠지는 재료가 그 표 것뿐)', async () => {
    let hit = 0, changed = 0;
    for (const table of TABLES) {
      const re = new RegExp(`\\b(FROM|JOIN)\\s+${table}\\b`);
      const r = await both(re);
      const triggered = r.log.some(s => re.test(s));
      assert.deepStrictEqual(r.viaClient, r.viaPool, `깨진 표 ${table}`);
      if (triggered) {
        hit += 1;
        assert.ok(r.log.includes('ROLLBACK TO SAVEPOINT cs_counts_group'), `${table}: 묶음을 되돌린다`);
        assert.ok(r.log.some(s => EXTRA_SAVEPOINT.test(s)), `${table}: 하나씩 다시 실행한다`);
        try { assert.deepStrictEqual(r.viaClient, healthy); } catch (_) { changed += 1; }
      }
    }
    console.log(`     실제로 걸린 표 ${hit}개 · 결과가 일부 빠진 표 ${changed}개`);
    assert.ok(hit >= 7 && changed >= 5, `시험이 비었다: hit=${hit} changed=${changed}`);
  });

  console.log('③ 작업표 오늘 채움 상태');
  await t('★ 넘겨받은 값의 공고는 다시 세지 않고 결과는 같다(같은 탭 둘 · 혼자 · 탭 없음)', async () => {
    const fresh = router._withFreshTableTodayFilled;
    assert.strictEqual(typeof fresh, 'function');
    for (const k of ['shared', 'plain', 'plans', 'options', 'receipt', 'booking', 'qna', 'notab']) {
      const camp = (await w.q('SELECT * FROM recruit_campaigns WHERE id = $1', [camps[k].id])).rows[0];
      const now = new Date();
      const counts = (await st.fetchCampaignCounts(w.pool, [camp.id], now)).get(camp.id);
      st.__resetTableQuotaCacheForTest();
      const recounted = await fresh(w.pool, camp, null, now);            // 넘기지 않음 = 전부 센다(종전 계산과 같은 길)
      const a = await w.record(() => fresh(w.pool, camp, counts, now));
      if (recounted) assert.deepStrictEqual(a.result, recounted, k);
      else assert.deepStrictEqual(a.result, counts, k);
      assert.strictEqual(countOf(a.log, MAIN_COUNT), k === 'shared' ? 1 : 0, `${k}: 다시 센 횟수`);
    }
  });
  await t('★ 넘긴 값이 그 공고의 값으로 쓰인다', async () => {
    const camp = (await w.q('SELECT * FROM recruit_campaigns WHERE id = $1', [camps.shared.id])).rows[0];
    const now = new Date();
    const counts = (await st.fetchCampaignCounts(w.pool, [camp.id], now)).get(camp.id);
    const a = await router._withFreshTableTodayFilled(w.pool, camp, counts, now);
    const b = await router._withFreshTableTodayFilled(w.pool, camp, { ...counts, activeHolds: counts.activeHolds + 7 }, now);
    assert.strictEqual(b.activeHolds, a.activeHolds + 7);
  });

  console.log(`\n통과 ${pass} · 실패 ${fails.length}`);
  finished = true;
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
