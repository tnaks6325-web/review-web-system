'use strict';
/**
 * oneDayExtraStaysOpenPg.test.js — 하루짜리 공고는 인원을 늘려도(그날 도중이든 전날까지 미리든) 정한 날에 연다 (결정 531 보강 · migration 258·259·260).
 *
 * 종전: 토요일에 도는 하루짜리(총 6 · 하루 6)에 3명을 더하면 총 9 > 하루 6 이라 하루짜리가 아니게 되어 그 순간 「주말 미게시」로 닫혔다.
 *
 * 고정하는 것
 *   ① 어느 길로 바꾸든(차수 추가·공고/오더 저장의 총 인원·하루 인원 줄이기) 그날은 계속 열려 있다 — DB 트리거 하나
 *   ② 그날 하루만이다 — 다음 날(일)은 쉬고, 늘린 몫은 다음 영업일로 간다. 그날 받는 인원은 하루 인원 그대로
 *   ③ 시작 전에 미리 늘려도 그날 연다 · 시작일을 옮기면 옮긴 날에 연다(259)
 *      시작 전에 **하루 인원을 줄인** 공고(여러 날로 나눔) · 처음부터 여러 날인 공고는 종전대로 쉰다(결정 172)
 *   ④ 작업표 빈 줄도 그날에 남는다
 *   ⑤ 모집공고를 만들기 전에 **오더에서** 늘려도 같다 — 오더에 남긴 표시를 공고가 만들어질 때 넘겨받고, 접수 작업표도 그날에 깐다(260)
 *
 * 실 SQL(PGlite · 저장소 migrations 그대로). DB 의 NOW() 와 JS 의 Date 를 같은 가짜 시각으로 맞춘다. 운영 DB 에 닿지 않는다.
 */
const assert = require('node:assert/strict');
const F = require('./helpers/qnaExtraPgFixture');
if (!process.env.PGLITE_MODULE) { try { require.resolve('@electric-sql/pglite'); } catch (_) { console.log('SKIP oneDayExtraStaysOpenPg (PGLITE_MODULE not set)'); process.exit(0); } }

const RealDate = Date;
let clock = null;   // null = 진짜 시각
global.Date = class extends RealDate {
  constructor(...a) { if (a.length || !clock) super(...a); else super(clock); }
  static now() { return clock ? new RealDate(clock).getTime() : RealDate.now(); }
};

const ID = 'camp_oneday', SHEET = 'wt_oneday', TAB = '12/26 하루짜리 6건';
const SAT = '2026-12-26', SUN = '2026-12-27', MON = '2026-12-28';
let failed = 0, n = 0;
const t = async (name, fn) => { n++; try { await fn(); console.log('  ✓ ' + name); } catch (e) { failed++; console.log('  ✗ ' + name + '\n      ' + String(e.message).slice(0, 400)); } };

(async () => {
  const { db } = await F.openDb();
  const pool = F.poolOf(db);
  F.injectPool(pool);
  const plan = require('../src/services/campaignPlan.service');
  const wk = require('../src/services/campaignWeekend.service');
  const st = require('../src/services/campaignState.service');
  const { businessDays } = require('../src/utils/worktablePlan');
  const label = d => businessDays({ count: 1, startDate: d, skipWeekends: false })[0].label;

  // DB 의 NOW() 를 가짜 시각으로 — pg_catalog 보다 앞에 둔 스키마의 now()
  await db.exec(`CREATE SCHEMA fake; CREATE TABLE fake.clock (at timestamptz);
    INSERT INTO fake.clock VALUES (pg_catalog.now());
    CREATE FUNCTION fake.now() RETURNS timestamptz LANGUAGE sql STABLE AS 'SELECT at FROM fake.clock';
    SET search_path = fake, public, pg_catalog;`);
  const setNow = async (day, hm) => { clock = `${day}T${hm}:00+09:00`; await pool.query('UPDATE fake.clock SET at = $1::timestamptz', [clock]); };

  const seed = async (o = {}) => {
    const c = { total: 6, daily: 6, start: SAT, skip: true, ...o };
    for (const x of ['campaign_applications', 'campaign_participants', 'campaign_daily_plans', 'campaign_plan_events', 'campaign_rounds', 'recruit_campaigns', 'tab_configs']) await pool.query(`DELETE FROM ${x}`);
    await pool.query(`INSERT INTO tab_configs (sheet_id, tab_name, sheetless) VALUES ($1, $2, true)`, [SHEET, TAB]);
    await pool.query(
      `INSERT INTO recruit_campaigns (id, title, participation_mode, status, daily_limit, recruit_total, window_start, window_end, skip_weekends, carry_mode, start_date, linked_sheet_id, linked_tab_name)
       VALUES ($1, '하루짜리', true, 'active', $2, $3, '07:00', '22:00', $4, 'auto', $5::date, $6, $7)`, [ID, c.daily, c.total, c.skip, c.start, SHEET, TAB]);
    for (let i = 0; i < c.total; i++) {
      await pool.query(`INSERT INTO campaign_participants (sheet_id, tab_name, seq, start_date, row_json, active) VALUES ($1, $2, $3, $4, $5, true)`,
        [SHEET, TAB, i + 2, label(SAT), JSON.stringify({ 진행일자: label(SAT) })]);
    }
  };
  const camp = async () => (await pool.query('SELECT * FROM recruit_campaigns WHERE id = $1', [ID])).rows[0];
  const look = async () => {
    const c = await camp(), now = new Date();
    const counts = (await st.fetchCampaignCounts(pool, [ID], now)).get(ID);
    return { c, w: wk.weekendPublicationState(c, now, counts.plans), s: st.computeCampaignState(c, counts, now, null), pj: st.projectDailyQuotas(c, counts, { now, maxDays: 30 }) };
  };
  const isOpen = v => { assert.equal(v.w.blocked, false, '닫힘: ' + v.w.message); assert.equal(v.s.state, 'open'); };

  await t('바탕 — 토요일 하루짜리는 열려 있다', async () => { await setNow(SAT, '14:00'); await seed(); isOpen(await look()); });

  await t('★★ 차수로 3명을 더해도 그날은 계속 열려 있다 · 그날 받는 인원은 하루 인원 그대로 · 늘린 몫은 월요일', async () => {
    await seed();
    assert.equal((await plan.addRound(ID, { count: 3 }, '망고')).newTotal, 9);
    const v = await look();
    isOpen(v); assert.equal(v.s.dailyQuota, 6);
    assert.deepEqual(v.pj.days.filter(d => d.quota > 0).map(d => [d.date, d.quota]), [[SAT, 6], [MON, 3]]);
    await setNow(SUN, '14:00');
    const sun = await look();
    assert.equal(sun.w.blocked, true, '다음 날(일)은 쉰다'); assert.equal(sun.w.resumesOn, MON);
    await setNow(SAT, '14:00');
  });

  await t('★★ 공고·오더 저장으로 총 인원만 늘려도 같다 · 연달아 두 번 늘려도 같다', async () => {
    await seed();
    await pool.query('UPDATE recruit_campaigns SET recruit_total = 9 WHERE id = $1', [ID]); isOpen(await look());
    await pool.query('UPDATE recruit_campaigns SET recruit_total = 20 WHERE id = $1', [ID]); isOpen(await look());
  });

  await t('★ 하루 인원을 줄여도 그날은 닫히지 않는다', async () => {
    await seed();
    await pool.query('UPDATE recruit_campaigns SET daily_limit = 4 WHERE id = $1', [ID]);
    const v = await look(); isOpen(v); assert.equal(v.s.dailyQuota, 4);
  });

  await t('★ 당일 문 열기 전(00:30)에 늘려도 정한 시각에 열린다', async () => {
    await setNow(SAT, '00:30'); await seed();
    await plan.addRound(ID, { count: 3 }, '망고');
    const v = await look(); assert.equal(v.w.blocked, false); assert.equal(v.s.state, 'preopen');
    await setNow(SAT, '07:01'); isOpen(await look());
    await setNow(SAT, '14:00');
  });

  await t('★★ 작업표 빈 줄도 그날에 남는다(종전 월요일로 옮겨짐)', async () => {
    await seed();
    await plan.addRound(ID, { count: 3 }, '망고');
    const r = await plan.relayCampaignWorktable(ID, { by: 'test', ledgers: false });
    assert.equal(r.ok, true, JSON.stringify(r));
    const { rows } = await pool.query(`SELECT start_date, COUNT(*)::int AS n FROM campaign_participants WHERE sheet_id = $1 AND active GROUP BY 1`, [SHEET]);
    assert.deepEqual(rows.map(x => [x.start_date, x.n]), [[label(SAT), 6]]);
  });

  await t('★★ 순서대로 여는 공고의 일정표도 그날을 연 날로 본다', async () => {
    const src = require('fs').readFileSync(require.resolve('../src/services/campaignState.service'), 'utf8');
    const seq = src.slice(src.indexOf('async function _loadSequentialSchedules('), src.indexOf('async function loadSequentialSchedule('));
    assert.match(seq, /recruit_total, to_char\(one_day_open_date, 'YYYY-MM-DD'\) AS one_day_open_date/);
    const routes = require('fs').readFileSync(require.resolve('../src/routes/campaign.routes'), 'utf8');
    const list = routes.slice(routes.indexOf("router.get('/list'"), routes.indexOf('FROM recruit_campaigns', routes.indexOf("router.get('/list'")));
    assert.match(list, /one_day_open_date/, '공개 목록 카드도 같은 칸을 읽는다(빠지면 카드만 「주말 미게시」)');
  });

  const FRI = '2026-12-25', SAT2 = '2027-01-02';
  const set = (sql, ...p) => pool.query(`UPDATE recruit_campaigns SET ${sql} WHERE id = $1`, [ID, ...p]);

  await t('★★ 전날까지 미리 늘려도 그날 정한 시각에 열린다 — 총 인원 저장 · 차수 추가 · 연달아 두 번', async () => {
    for (const grow of [() => set('recruit_total = 9'), () => plan.addRound(ID, { count: 3 }, '망고'), async () => { await set('recruit_total = 9'); await set('recruit_total = 20'); }]) {
      await setNow(FRI, '14:00'); await seed(); await grow();
      await setNow(SAT, '00:30'); const early = await look();
      assert.equal(early.w.blocked, false, '당일 0시 30분 ' + early.w.message); assert.equal(early.s.state, 'preopen');
      await setNow(SAT, '14:00'); const v = await look(); isOpen(v); assert.equal(v.s.dailyQuota, 6);
      await setNow(SUN, '14:00'); assert.equal((await look()).w.blocked, true, '다음 날(일)은 쉰다');
    }
  });

  await t('★ 미리 늘리면 작업표 빈 줄도 그날부터 깔린다', async () => {
    await setNow(FRI, '14:00'); await seed(); await set('recruit_total = 9');
    const r = await plan.relayCampaignWorktable(ID, { by: 'test', ledgers: false });
    assert.equal(r.ok, true, JSON.stringify(r));
    const { rows } = await pool.query(`SELECT start_date, COUNT(*)::int AS n FROM campaign_participants WHERE sheet_id = $1 AND active GROUP BY 1`, [SHEET]);
    assert.deepEqual(rows.map(x => [x.start_date, x.n]), [[label(SAT), 6]]);
  });

  await t('★ 늘린 뒤 시작일을 다른 주말로 옮기면 옮긴 날에 연다(한 번에 저장해도 같다) · 옛 날짜는 쉰다', async () => {
    for (const move of [async () => { await set('recruit_total = 9'); await set('start_date = $2::date', SAT2); }, () => set('recruit_total = 9, start_date = $2::date', SAT2)]) {
      await setNow(FRI, '14:00'); await seed(); await move();
      const c = await camp();
      assert.equal(wk.closedKindOn(c, SAT2), null); assert.equal(wk.closedKindOn(c, SAT), 'weekend');
    }
  });

  await t('★★ 시작 전에 하루 인원을 줄이면 여러 날로 나눈 것 — 종전대로 쉰다(먼저 늘렸어도 · 총 인원과 함께 바꿔도)', async () => {
    for (const split of [() => set('daily_limit = 2'), async () => { await set('recruit_total = 9'); await set('daily_limit = 3'); }, () => set('recruit_total = 60, daily_limit = 3'),
      async () => { await set('daily_limit = 3'); await set('recruit_total = 60'); }]) {
      await setNow(FRI, '14:00'); await seed(); await split();
      await setNow(SAT, '14:00'); assert.equal((await look()).w.blocked, true);
    }
  });

  await t('★★ 처음부터 여러 날인 공고는 늘려도 종전대로 쉰다 · 이미 끝난 하루짜리를 여러 날로 다시 쓰는 것도 같다', async () => {
    await setNow(FRI, '14:00'); await seed({ total: 60 }); await set('recruit_total = 70');
    await setNow(SAT, '14:00'); assert.equal((await look()).w.blocked, true);
    await setNow('2026-12-29', '14:00'); await seed(); await set('recruit_total = 60, start_date = $2::date', SAT2);
    assert.equal(wk.closedKindOn(await camp(), SAT2), 'weekend', '지난 하루짜리 재사용');
    await setNow(SAT, '14:00'); await seed(); await set('recruit_total = 9');
    await setNow('2026-12-29', '14:00'); await set('start_date = $2::date', SAT2);
    assert.equal(wk.closedKindOn(await camp(), SAT2), 'weekend', '그날이 지난 뒤 시작일을 옮김');
  });

  await t('★ 0명으로 정한 날은 늘려도 열리지 않는다', async () => {
    await setNow(FRI, '14:00'); await seed(); await set('recruit_total = 9');
    await pool.query(`INSERT INTO campaign_daily_plans (campaign_id, plan_date, planned_count, updated_by) VALUES ($1, $2::date, 0, '망고')`, [ID, SAT]);
    await setNow(SAT, '14:00'); assert.notEqual((await look()).s.state, 'open');
  });

  // ── 오더에서 먼저 늘린 경우(260) ──
  const { buildWorktablePlan } = require('../src/utils/worktablePlan');
  const WO = 'wo_oneday';
  const order = async (o = {}) => {
    const c = { total: 6, daily: 6, start: SAT, ...o };
    for (const x of ['campaign_applications', 'campaign_participants', 'campaign_daily_plans', 'campaign_plan_events', 'campaign_rounds', 'recruit_campaigns', 'work_orders', 'tab_configs']) await pool.query(`DELETE FROM ${x}`);
    await pool.query(`INSERT INTO tab_configs (sheet_id, tab_name, sheetless) VALUES ($1, $2, true)`, [SHEET, TAB]);
    await pool.query(`INSERT INTO work_orders (id, title, status, recruit_count, daily_count, start_date, skip_weekends, product_options_json, purchase_channel, created_by) VALUES ($1, '하루짜리', 'submitted', $2, $3, $4::date, true, '[]', '쿠팡', '망고')`, [WO, c.total, c.daily, c.start]);
  };
  const setWo = (sql, ...p) => pool.query(`UPDATE work_orders SET ${sql} WHERE id = $1`, [WO, ...p]);
  const wo = async () => (await pool.query('SELECT * FROM work_orders WHERE id = $1', [WO])).rows[0];
  const publish = async (o = {}) => {   // 공고 만들기 — 오더 값을 그대로 받되 창에서 고친 값(o)이 이긴다
    const w = await wo(), c = { total: w.recruit_count, daily: w.daily_count, start: st.dateOnlyStr(w.start_date), ...o };
    await pool.query(
      `INSERT INTO recruit_campaigns (id, title, participation_mode, status, daily_limit, recruit_total, window_start, window_end, skip_weekends, carry_mode, start_date, linked_sheet_id, linked_tab_name, source_work_order_id)
       VALUES ($1, '하루짜리', true, 'active', $2, $3, '07:00', '22:00', true, 'auto', $4::date, $5, $6, $7)`, [ID, c.daily, c.total, c.start, SHEET, TAB, WO]);
  };
  const template = { columns: ['번호', '구매일자', '주문자', '리뷰캡처', '비고'].map(name => ({ name })) };
  const planDays = async (options) => buildWorktablePlan({ workOrder: await wo(), template, options }).dates.map(d => [d.date, d.count]);

  await t('★★ 공고를 만들기 전에 오더에서 늘려도 그날 열린다 · 접수 작업표도 그날부터', async () => {
    for (const grow of [() => setWo('recruit_count = 9'), async () => { await setWo('recruit_count = 9'); await setWo('recruit_count = 20'); }]) {
      await setNow('2026-12-24', '14:00'); await order(); await grow();
      assert.deepEqual((await planDays())[0], [SAT, 6], '접수 작업표 첫날');
      await setNow(FRI, '14:00'); await publish();
      await setNow(SAT, '14:00'); const v = await look(); isOpen(v); assert.equal(v.s.dailyQuota, 6);
      await setNow(SUN, '14:00'); assert.equal((await look()).w.blocked, true, '다음 날(일)은 쉰다');
    }
  });

  await t('★ 상품이 둘 이상인 오더도 접수 작업표가 그날부터 깔린다', async () => {
    await setNow(FRI, '14:00'); await order();
    await setWo('product_options_json = $2', JSON.stringify([{ name: 'P', options: [{ name: 'A', count: 5, daily: 3 }, { name: 'B', count: 4, daily: 3 }] }]));
    await setWo('recruit_count = 9');
    assert.equal((await planDays())[0][0], SAT);
  });

  await t('★ 오더에서 늘리고 시작일을 옮기면(따로든 한 번에든 · 공고 만드는 창에서든) 옮긴 날에 연다', async () => {
    for (const [move, form] of [[async () => { await setWo('recruit_count = 9'); await setWo('start_date = $2::date', SAT2); }, {}],
      [() => setWo('recruit_count = 9, start_date = $2::date', SAT2), {}], [() => setWo('recruit_count = 9'), { start: SAT2 }]]) {
      await setNow(FRI, '14:00'); await order(); await move(); await publish(form);
      const c = await camp(); assert.equal(wk.closedKindOn(c, SAT2), null); assert.equal(wk.closedKindOn(c, SAT), 'weekend');
    }
  });

  await t('★ 오더는 하루짜리인데 공고 만드는 창에서 총 인원을 늘려도 그날 열린다', async () => {
    await setNow(FRI, '14:00'); await order(); await publish({ total: 9 });
    await setNow(SAT, '14:00'); isOpen(await look());
  });

  await t('★★ 여러 날로 나눈 오더는 종전대로 쉰다 — 오더에서 하루 인원을 줄임 · 공고 만드는 창에서 줄임 · 처음부터 여러 날', async () => {
    for (const [o, edit, form] of [[{}, () => setWo('daily_count = 2'), {}], [{}, async () => { await setWo('recruit_count = 9'); await setWo('daily_count = 3'); }, {}],
      [{}, () => setWo('recruit_count = 60, daily_count = 3'), {}], [{}, () => setWo('recruit_count = 9'), { daily: 3 }], [{}, async () => {}, { daily: 2 }],
      [{ total: 60 }, () => setWo('recruit_count = 70'), {}]]) {
      await setNow(FRI, '14:00'); await order(o); await edit();
      await publish(form);
      if (!Object.keys(form).length) assert.notEqual((await planDays())[0][0], SAT, '접수 작업표');
      await setNow(SAT, '14:00'); assert.equal((await look()).w.blocked, true);
    }
    await setNow(FRI, '14:00'); await order(); await setWo('recruit_count = 9');
    assert.equal((await planDays({ daily: 3 }))[0][0], MON, '접수 미리보기에서 하루 인원을 줄임');
  });

  await t('★ 오더 휴무일로 적은 날은 존중 · 시작일이 지난 오더로 새 공고를 만들면 이어받지 않는다', async () => {
    await setNow(FRI, '14:00'); await order(); await setWo('recruit_count = 9'); await setWo('holidays = $2', JSON.stringify([SAT]));
    assert.equal((await planDays())[0][0], MON);
    await order(); await setWo('recruit_count = 9');
    await setNow('2026-12-29', '14:00'); await publish({ start: SAT2 });
    assert.equal(wk.closedKindOn(await camp(), SAT2), 'weekend');
  });

  await db.close();
  console.log(failed ? `\noneDayExtraStaysOpenPg: FAILED (${failed}/${n})` : `\noneDayExtraStaysOpenPg: ${n} passed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
