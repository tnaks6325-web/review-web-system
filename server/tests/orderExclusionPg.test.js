/**
 * 인트라넷 오더의 「타 공고 참여자 투입금지설정」 — 실 PG (결정 500)
 *
 * ① 오더 id → 공고 → 참여자를 새 공고의 참여 불가로 맞춘다(멱등 · 두 번째는 0건)
 * ② 직원이 정한 것은 건드리지 않는다: 활성 행(차단·허용 예외) 그대로 · 직원이 자동 차단을 직접 푼 사람은 다시 넣지 않는다
 * ③ 선택에서 오더를 빼면 이 기능이 넣은 차단만 풀고(직원이 넣은 차단은 유지) · 다른 오더에도 있는 사람은 유지한다
 * ④ 공고가 아직 없는 오더는 unresolved 로 말한다(조용히 0명으로 꾸미지 않는다) · 자기 자신 공고는 안 막는다
 * ⑤ 새 공고 생성 훅(reconcileNewCampaign)·공고 창 안내(describeForCampaign)·다시 맞추기(syncCampaign)
 * ⑥ 입력 정규화: 안 보냄 = 그대로 · 깨진 모양 = 오류 · 자기 자신·중복 제거 · 20건 상한
 * PGTEST_URL 이 없으면 건너뛴다.
 */
'use strict';
const assert = require('assert');
if (!process.env.PGTEST_URL) { console.log('orderExclusionPg: PGTEST_URL 없음 — 건너뜀'); process.exit(0); }
process.env.DATABASE_URL = process.env.PGTEST_URL;
const pool = require('../src/db/pool');
const svc = require('../src/services/orderExclusion.service');

const stamp = Date.now();
const ids = { oldA: `camp_oe_a_${stamp}`, oldB: `camp_oe_b_${stamp}`, neu: `camp_oe_new_${stamp}`, empty: `camp_oe_none_${stamp}` };
const wo = { a: `wo_oe_a_${stamp}`, b: `wo_oe_b_${stamp}`, n: `wo_oe_n_${stamp}`, c: `wo_oe_c_${stamp}` };
const SRC = { a: `in-order-a-${stamp}`, b: `in-order-b-${stamp}`, n: `in-order-n-${stamp}`, c: `in-order-c-${stamp}` };
const p8 = (n) => String(40000000 + n);
let pass = 0;
async function t(name, fn) { await fn(); pass++; console.log('  ✓ ' + name); }
const active = async (cid) => (await pool.query(
  `SELECT phone8, mode, created_by FROM campaign_reviewer_gates WHERE campaign_id=$1 AND released_at IS NULL ORDER BY phone8`, [cid])).rows;
const people = async (cid) => (await active(cid)).map(r => r.phone8);

(async () => {
  try {
    const mkWo = (key, srcKey, campaign, extra = '') => pool.query(
      `INSERT INTO work_orders (id, title, source_review_order_id, linked_campaign_id, status ${extra ? ', exclude_source_orders' : ''})
       VALUES ($1, $2, $3, $4, 'published' ${extra ? ', $5::jsonb' : ''})`, extra ? [wo[key], '가짜오더 ' + key, SRC[srcKey], campaign, extra] : [wo[key], '가짜오더 ' + key, SRC[srcKey], campaign]);
    const mkCamp = (id, srcWo) => pool.query(`INSERT INTO recruit_campaigns (id, title, status, source_work_order_id) VALUES ($1,'가짜 공고 '||$1,'closed',$2)`, [id, srcWo || '']);
    await mkCamp(ids.oldA, wo.a); await mkCamp(ids.oldB, wo.b); await mkCamp(ids.neu, wo.n); await mkCamp(ids.empty, wo.c);
    await mkWo('a', 'a', ids.oldA); await mkWo('b', 'b', ids.oldB);
    await mkWo('c', 'c', '');                                             // 아직 공고가 없는 오더(linked 없음) — 단 위에서 empty 공고를 원본 c 로 만들었으니 아래서 분리
    await pool.query(`UPDATE recruit_campaigns SET source_work_order_id='' WHERE id=$1`, [ids.empty]);
    await mkWo('n', 'n', ids.neu, JSON.stringify([SRC.a, SRC.b, SRC.c]));
    const app = (cid, n, st, name) => pool.query(
      `INSERT INTO campaign_applications (campaign_id, applicant_name, applicant_phone, phone8, status, submitted_at)
       VALUES ($1,$2,$3,$4,$5, ${st === 'submitted' ? 'NOW()' : 'NULL'})`, [cid, name, '010' + p8(n), p8(n), st]);
    await app(ids.oldA, 1, 'submitted', '가짜1'); await app(ids.oldA, 2, 'submitted', '가짜2'); await app(ids.oldA, 3, 'cancelled', '취소3');
    await app(ids.oldB, 2, 'submitted', '가짜2'); await app(ids.oldB, 4, 'submitted', '가짜4');          // 2번은 두 오더에 모두 참여

    console.log('\n[오더 투입금지설정 · 실 PG]');
    await t('① 선택한 오더들의 참여자(취소 제외)가 새 공고의 참여 불가로 들어간다 · 공고 없는 오더는 unresolved', async () => {
      const r = await svc.reconcileCampaign(ids.neu, [SRC.a, SRC.b, SRC.c]);
      assert.deepStrictEqual([r.added, r.released, r.desired], [3, 0, 3], JSON.stringify(r));
      assert.deepStrictEqual(r.unresolved, [SRC.c]);
      assert.deepStrictEqual(await people(ids.neu), [p8(1), p8(2), p8(4)]);
      const rows = await active(ids.neu);
      assert.ok(rows.every(x => x.mode === 'block' && x.created_by === svc.AUTO_BY));
    });
    await t('① 멱등 — 다시 돌리면 0건', async () => {
      const r = await svc.reconcileCampaign(ids.neu, [SRC.a, SRC.b, SRC.c]);
      assert.deepStrictEqual([r.added, r.released], [0, 0]);
    });
    await t('② 직원이 정한 허용 예외·차단은 그대로 · 직원이 자동 차단을 푼 사람은 다시 안 넣는다', async () => {
      // 새 참여자 5(오더 A 에 늦게 들어옴) — 직원이 허용 예외로 정해 둔 사람
      await app(ids.oldA, 5, 'submitted', '가짜5'); await app(ids.oldA, 6, 'submitted', '가짜6');
      await pool.query(`INSERT INTO campaign_reviewer_gates (campaign_id, phone8, reviewer_name, mode, created_by) VALUES ($1,$2,'가짜5','allow','직원')`, [ids.neu, p8(5)]);
      // 직원이 자동 차단된 1번을 풀어 줌
      await pool.query(`UPDATE campaign_reviewer_gates SET released_at=NOW(), released_by='직원' WHERE campaign_id=$1 AND phone8=$2 AND released_at IS NULL`, [ids.neu, p8(1)]);
      const r = await svc.reconcileCampaign(ids.neu, [SRC.a, SRC.b]);
      assert.strictEqual(r.added, 1, '새로 막는 사람은 6번 하나뿐: ' + JSON.stringify(r));
      const rows = await active(ids.neu);
      assert.deepStrictEqual(rows.map(x => x.phone8), [p8(2), p8(4), p8(5), p8(6)]);
      assert.strictEqual(rows.find(x => x.phone8 === p8(5)).mode, 'allow', '허용 예외가 이긴다');
      assert.ok(!rows.some(x => x.phone8 === p8(1)), '직원이 푼 1번은 다시 안 막힌다');
    });
    await t('③ 오더 A 를 선택에서 빼면 A 에만 있던 사람은 풀리고(직원 행·허용 예외는 유지) · B 에도 있는 사람은 유지', async () => {
      await pool.query(`INSERT INTO campaign_reviewer_gates (campaign_id, phone8, reviewer_name, mode, message_type, created_by) VALUES ($1,'49999999','직원이막음','block','closed','직원')`, [ids.neu]);
      const r = await svc.reconcileCampaign(ids.neu, [SRC.b]);
      assert.strictEqual(r.released, 1, '6 은 A 에만 있어 풀리고, 5(허용 예외)는 이 기능 행이 아니라 그대로: ' + JSON.stringify(r));
    });
    await t('③-b 결과 상태', async () => {
      const rows = await active(ids.neu);
      assert.deepStrictEqual(rows.map(x => x.phone8).sort(), ['49999999', p8(2), p8(4), p8(5)].sort());
      assert.strictEqual(rows.find(x => x.phone8 === '49999999').created_by, '직원', '직원이 넣은 차단은 건드리지 않는다');
      assert.strictEqual(rows.find(x => x.phone8 === p8(5)).mode, 'allow');
    });
    await t('④ 모든 선택을 비우면 이 기능이 넣은 차단만 전부 풀린다', async () => {
      await svc.reconcileCampaign(ids.neu, [SRC.a, SRC.b]);
      const r = await svc.reconcileCampaign(ids.neu, []);
      const rows = await active(ids.neu);
      assert.ok(r.released >= 2);
      assert.ok(rows.every(x => x.created_by !== svc.AUTO_BY), '자동 행이 남지 않는다');
      assert.ok(rows.some(x => x.phone8 === '49999999'), '직원 행은 남는다');
    });
    await t('④-b 자기 자신 오더·자기 공고 참여자는 막지 않는다', async () => {
      const r = await svc.reconcileCampaign(ids.neu, [SRC.n]);
      assert.strictEqual(r.added, 0);
    });
    await t('⑤ reconcileNewCampaign — 원본 오더의 저장된 선택으로 · 선택 없으면 건너뜀', async () => {
      await pool.query(`DELETE FROM campaign_reviewer_gates WHERE campaign_id=$1`, [ids.neu]);
      const none = await svc.reconcileNewCampaign(ids.neu, '');
      assert.strictEqual(none.skipped, true);
      const r = await svc.reconcileNewCampaign(ids.neu, wo.n);
      assert.ok(r.ok && r.added >= 3, JSON.stringify(r));
      const skip = await svc.reconcileNewCampaign(ids.empty, wo.c);                // wo c 는 선택 없음
      assert.strictEqual(skip.skipped, true);
    });
    await t('⑤ describeForCampaign — 오더 제목·공고 유무 · syncCampaign 이 같은 결과', async () => {
      const d = await svc.describeForCampaign(ids.neu);
      assert.strictEqual(d.workOrderId, wo.n);
      const by = Object.fromEntries(d.sourceOrders.map(o => [o.sourceOrderId, o]));
      assert.strictEqual(by[SRC.a].title, '가짜오더 a');
      assert.strictEqual(by[SRC.a].hasCampaign, true);
      assert.strictEqual(by[SRC.c].hasCampaign, false);
      const s = await svc.syncCampaign(ids.neu);
      assert.ok(s.ok && s.added === 0 && s.released === 0, JSON.stringify(s));
      assert.strictEqual((await svc.syncCampaign(`camp_none_${stamp}`)).ok, false);
    });
    await t('⑤ reconcileForWorkOrder — 오더 하나에 딸린 공고 전부', async () => {
      await pool.query(`DELETE FROM campaign_reviewer_gates WHERE campaign_id=$1`, [ids.neu]);
      const r = await svc.reconcileForWorkOrder(wo.n);
      assert.ok(r.ok && r.campaigns === 1 && r.added >= 3, JSON.stringify(r));
      assert.strictEqual((await svc.reconcileForWorkOrder('wo_없음')).ok, false);
    });
    await t('⑦ persistSelection — 요청 번호가 저장된 번호와 같으면 저장+맞춤 · 더 새 수정이 반영됐으면 덮어쓰지 않는다', async () => {
      await pool.query(`UPDATE work_orders SET source_revision = 3, exclude_source_orders = $2::jsonb WHERE id = $1`, [wo.n, JSON.stringify([SRC.a])]);
      await pool.query(`DELETE FROM campaign_reviewer_gates WHERE campaign_id=$1`, [ids.neu]);
      const stale = await svc.persistSelection(wo.n, [SRC.b], 2);                       // 낡은(번호 2) 요청
      assert.deepStrictEqual([stale.applied, stale.skipped], [false, 'stale_revision']);
      const row = await pool.query(`SELECT exclude_source_orders FROM work_orders WHERE id=$1`, [wo.n]);
      assert.deepStrictEqual(row.rows[0].exclude_source_orders, [SRC.a], '더 새 선택이 그대로');
      assert.strictEqual((await active(ids.neu)).length, 0, '낡은 요청은 차단도 건드리지 않는다');
      const fresh = await svc.persistSelection(wo.n, [SRC.b], 3);
      assert.ok(fresh.applied && fresh.added === 2, JSON.stringify(fresh));
      assert.deepStrictEqual(await people(ids.neu), [p8(2), p8(4)]);
      const noRev = await svc.persistSelection(wo.n, [SRC.b], undefined);                // 번호를 모르는 호출 = 순서 검사 없이 적용
      assert.ok(noRev.applied);
    });
    await t('⑦ 같은 빈 선택을 다시 받아도 맞춘다 — 맞추기가 실패했던 뒤 재전송에서 풀리지 않은 차단이 남지 않는다', async () => {
      await pool.query(`UPDATE work_orders SET exclude_source_orders = '[]'::jsonb WHERE id=$1`, [wo.n]);   // 저장은 이미 비어 있는데 차단은 남은 상태(이전 맞추기 실패)
      assert.ok((await active(ids.neu)).some(x => x.created_by === svc.AUTO_BY));
      const r = await svc.persistSelection(wo.n, [], 3);
      assert.ok(r.applied && r.released >= 1, JSON.stringify(r));
      assert.ok(!(await active(ids.neu)).some(x => x.created_by === svc.AUTO_BY));
    });
    await t('⑥ 입력 정규화', async () => {
      const n = svc.normalizeExcludeSourceOrders;
      assert.deepStrictEqual(n(undefined), { provided: false });
      assert.deepStrictEqual(n(null), { provided: true, ids: [] });
      assert.deepStrictEqual(n(['a', ' b ', 'a', '', 'me'], 'me'), { provided: true, ids: ['a', 'b'] });
      assert.deepStrictEqual(n('["x"]'), { provided: true, ids: ['x'] });
      assert.ok(n('{깨짐').error && n({ a: 1 }).error);
      assert.ok(n(Array.from({ length: 21 }, (_, i) => 'o' + i)).error, '20건 상한');
      assert.ok(n(['x'.repeat(101)]).error);
    });
    console.log(`\norderExclusionPg: ${pass}개 통과`);
  } finally {
    const all = Object.values(ids);
    await pool.query('DELETE FROM campaign_reviewer_gates WHERE campaign_id = ANY($1)', [all]).catch(() => {});
    await pool.query('DELETE FROM campaign_applications WHERE campaign_id = ANY($1)', [all]).catch(() => {});
    await pool.query('DELETE FROM recruit_campaigns WHERE id = ANY($1)', [all]).catch(() => {});
    await pool.query('DELETE FROM work_orders WHERE id = ANY($1)', [Object.values(wo)]).catch(() => {});
    await pool.end().catch(() => {});
  }
})().catch((e) => { console.error(e); process.exit(1); });
