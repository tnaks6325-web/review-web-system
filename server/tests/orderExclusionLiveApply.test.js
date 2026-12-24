/**
 * orderExclusionLiveApply.test.js — 「타 공고 참여자 투입금지설정」을 참여하는 순간에도 본다 (결정 530)
 * 실행: node tests/orderExclusionLiveApply.test.js   (PGLITE_MODULE 필요 — run-tests.js 가 넣어 준다)
 *
 * 사고(2026-12-17~24): 두 지점 오더가 서로를 투입금지로 골랐는데, 명단은 오더를 저장할 때만 만들어져(그때 참여자 0명)
 *   아무도 안 막혔고 14명이 두 지점에 모두 참여했다.
 * ★ 실제 신청 처리기(POST /:id/apply)를 PGlite(저장소 migrations 그대로)에서 돌린다. 가짜 데이터만 · 운영 0.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

if (!process.env.PGLITE_MODULE) { try { process.env.PGLITE_MODULE = require.resolve('@electric-sql/pglite'); } catch (_) { /* 아래에서 실패 */ } }
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-order-exclusion-live';
delete process.env.CAMPAIGN_REVIEWER_GATE;
const SERVER = path.join(__dirname, '..');
let pass = 0;
const t = (name, cond, extra) => { assert(cond, name + (extra !== undefined ? ' → ' + JSON.stringify(extra) : '')); pass++; console.log('  ✓ ' + name); };

async function openDb() {
  const { PGlite } = require(process.env.PGLITE_MODULE);
  const db = new PGlite();
  const dir = path.join(SERVER, 'migrations');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    try { await db.exec(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { /* PGlite 에 없는 확장을 쓰는 몇 파일 — 이 시험의 표와 무관 */ }
  }
  return db;
}
function handlerOf(router, method, p) {
  const layer = router.stack.find(l => l.route && l.route.path === p && l.route.methods[method]);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

(async () => {
  console.log('\n▶ 타 공고 참여자 투입금지 — 참여하는 순간 확인 (결정 530)\n');
  const db = await openDb();
  let failSql = null;                                  // 이 정규식에 걸리는 조회만 실패시킨다(fail-open 확인)
  const query = async (sql, params) => {
    if (failSql && failSql.test(sql)) return db.query('SELECT * FROM no_such_table_530');
    const r = await db.query(sql, params || []);
    return { rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length };
  };
  const pool = { query, connect: async () => ({ query, release() {} }), on() {}, end: async () => {} };
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  const q = query;
  const svc = require('../src/services/orderExclusion.service');
  const apply = handlerOf(require('../src/routes/campaign.routes'), 'post', '/:id/apply');

  const mkCamp = async (key, { exclude = [], multi = false } = {}) => {
    await q(`INSERT INTO work_orders (id, title, source_review_order_id, linked_campaign_id, status, exclude_source_orders)
             VALUES ($1, $2, $3, $4, 'published', $5::jsonb)`, ['wo_' + key, '가짜오더 ' + key, 'ro_' + key, 'camp_' + key, JSON.stringify(exclude.map(x => 'ro_' + x))]);
    await q(`INSERT INTO recruit_campaigns (id, title, status, participation_mode, recruit_total, daily_limit, hold_ttl_min, multi_account_mode, repurchase_days, source_work_order_id)
             VALUES ($1, $2, 'active', TRUE, 50, 50, 20, $3, 0, $4)`, ['camp_' + key, '가짜공고 ' + key, multi, 'wo_' + key]);
  };
  await mkCamp('A', { exclude: ['B'], multi: true });   // 두 지점이 서로를 고름(실제 사고 모양)
  await mkCamp('B', { exclude: ['A'], multi: true });
  await mkCamp('F');                                    // 아무것도 고르지 않은 공고

  let n = 0;
  const mkPerson = async (subs = []) => {
    n++;
    const phone = '0107000' + String(1000 + n);
    const name = '가짜사람' + String.fromCharCode(0xac00 + n * 28);
    const { rows } = await q(`INSERT INTO reviewers (name, phone, bank_name, bank_account, account_holder, address, sub_accounts)
             VALUES ($1, $2, '가짜은행', $3, $1, '서울 가짜구', $4) RETURNING id`, [name, phone, '000-' + n, JSON.stringify(subs)]);
    return { id: rows[0].id, name, phone, p8: phone.slice(-8), subs };
  };
  const doApply = async (key, p, sub) => {
    const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, set() { return this; }, setHeader() { return this; } };
    let err = null;
    await apply({ params: { id: 'camp_' + key }, body: { name: p.name, phone: p.phone, ...(sub ? { subName: sub.name, subPhone: sub.phone } : {}) }, query: {}, headers: {}, ip: '127.0.0.1', get: () => '' }, res, e => { err = e; });
    if (err) throw err;
    return res;
  };
  const finish = (r) => q(`UPDATE campaign_applications SET status = 'submitted', submitted_at = NOW() WHERE id = $1`, [r.body.applicationId]);
  const setSt = (r, st) => q(`UPDATE campaign_applications SET status = $2 WHERE id = $1`, [r.body.applicationId, st]);
  const okd = (r) => r.statusCode === 200 && r.body && r.body.ok === true && !!r.body.applicationId;
  const blocked = (r) => r.statusCode === 403 && r.body && r.body.ok === false && r.body.reason === 'reviewer_blocked' && r.body.gate === 'closed';
  const liveIn = async (key, p8) => (await q(`SELECT COUNT(*)::int AS n FROM campaign_applications WHERE campaign_id = $1 AND phone8 = $2 AND status IN ('applied','submitted')`, ['camp_' + key, p8])).rows[0].n;

  console.log('1) 실제 사고 모양 — 오더를 저장할 때는 참여자가 0명');
  await svc.reconcileForWorkOrder('wo_A'); await svc.reconcileForWorkOrder('wo_B');
  t('준비: 저장 때 만든 명단은 비어 있다', (await q(`SELECT COUNT(*)::int AS n FROM campaign_reviewer_gates`)).rows[0].n === 0);
  const p1 = await mkPerson();
  const a1 = await doApply('A', p1);
  t('첫 지점은 그대로 참여된다', okd(a1), a1.body);
  const hold = await doApply('B', p1);
  t('★★ 첫 지점 자리를 잡고 있는 동안에도 다른 지점은 막힌다', blocked(hold), hold.body);
  await finish(a1);
  const b1 = await doApply('B', p1);
  t('★★★ 첫 지점 참여를 마친 사람은 다른 지점에 못 들어간다', blocked(b1), b1.body);
  t('★ 막힌 신청은 자리를 잡지 않는다', (await liveIn('B', p1.p8)) === 0);
  const other = await doApply('B', await mkPerson());
  t('참여한 적 없는 사람은 그대로 참여된다', okd(other), other.body);
  const free = await doApply('F', p1);
  t('설정이 없는 공고는 종전 그대로', okd(free), free.body);

  console.log('2) 타계정 — 어느 이름으로 들어와도 같은 사람으로 본다');
  const s2 = { name: '가짜타계정둘', phone: '01081110002' };
  const p2 = await mkPerson([s2]);
  const a2 = await doApply('A', p2, s2);
  t('준비: 타계정 이름으로 첫 지점 참여', okd(a2), a2.body);
  await finish(a2);
  const b2 = await doApply('B', p2);
  t('★★★ 타계정으로 참여한 뒤 본인 이름으로 다른 지점 = 막힘', blocked(b2), b2.body);
  const s3 = { name: '가짜타계정셋', phone: '01081110003' };
  const p3 = await mkPerson([s3]);
  await finish(await doApply('A', p3));
  const b3 = await doApply('B', p3, s3);
  t('★★★ 본인 이름으로 참여한 뒤 타계정으로 다른 지점 = 막힘', blocked(b3), b3.body);
  // 가족이 각자 계정으로 — 이름만 서로의 타계정에 있고 실제로는 남이 참여했다
  const p4 = await mkPerson();
  await finish(await doApply('A', p4));
  const p5 = await mkPerson([{ name: p4.name, phone: p4.phone }]);
  const b5 = await doApply('B', p5);
  t('★ 내 타계정 목록에 있는 사람이 자기 계정으로 참여한 것은 내 참여가 아니다(본인 이름은 통과)', okd(b5), b5.body);

  console.log('3) 로그인 번호를 바꾼 사람 · 작업표에 직접 들어간 주문');
  const p6 = await mkPerson();
  const a6 = await doApply('A', p6); await finish(a6);
  await q(`UPDATE campaign_applications SET phone8 = '99990006', owner_phone8 = '99990006', owner_reviewer_id = $2 WHERE id = $1`, [a6.body.applicationId, p6.id]);
  t('★ 옛 번호로 남은 참여도 같은 사람이면 막는다', blocked(await doApply('B', p6)));
  const p7 = await mkPerson();
  await q(`UPDATE recruit_campaigns SET linked_sheet_id = 'sh_A', linked_tab_name = '가짜탭A' WHERE id = 'camp_A'`);
  await q(`INSERT INTO order_submissions (sheet_id, tab_name, orderer, recipient, phone, submitted_at) VALUES ('sh_A', '가짜탭A', $1, $1, $2, NOW())`, [p7.name, p7.phone]);
  t('★ 공고 신청 없이 작업표에만 있는 주문(수동제출)도 참여로 센다', blocked(await doApply('B', p7)));
  await q(`UPDATE order_submissions SET deleted_at = NOW() WHERE phone = $1`, [p7.phone]);
  t('취소된 주문은 세지 않는다', okd(await doApply('B', p7)));
  await q(`UPDATE recruit_campaigns SET linked_sheet_id = '', linked_tab_name = '' WHERE id = 'camp_A'`);

  console.log('4) 취소·만료 · 직원이 정한 예외');
  const p8 = await mkPerson();
  const a8 = await doApply('A', p8);
  await setSt(a8, 'cancelled');
  t('★ 첫 지점을 취소하면 다른 지점에 참여할 수 있다', okd(await doApply('B', p8)));
  const p9 = await mkPerson();
  const a9 = await doApply('A', p9); await finish(a9);
  await q(`INSERT INTO campaign_reviewer_gates (campaign_id, phone8, reviewer_name, mode, created_by) VALUES ('camp_B', $1, $2, 'allow', '직원')`, [p9.p8, p9.name]);
  t('★★ 직원이 허용 예외로 정한 사람은 통과한다', okd(await doApply('B', p9)));
  const p10 = await mkPerson();
  await finish(await doApply('A', p10));
  await q(`INSERT INTO campaign_reviewer_gates (campaign_id, phone8, reviewer_name, mode, message_type, created_by, released_at, released_by)
           VALUES ('camp_B', $1, $2, 'block', 'closed', $3, NOW(), '직원')`, [p10.p8, p10.name, svc.AUTO_BY]);
  t('★★ 직원이 이 기능의 차단을 직접 푼 사람은 다시 막지 않는다', okd(await doApply('B', p10)));
  const p11 = await mkPerson();
  await finish(await doApply('A', p11));
  await q(`INSERT INTO campaign_reviewer_gates (campaign_id, phone8, reviewer_name, mode, message_type, created_by, released_at, released_by)
           VALUES ('camp_B', $1, $2, 'block', 'closed', $3, NOW(), $3)`, [p11.p8, p11.name, svc.AUTO_BY]);
  t('이 기능이 스스로 푼 기록은 예외가 아니다(여전히 막힘)', blocked(await doApply('B', p11)));

  console.log('5) 이미 참여한 사람이 같은 공고를 다시 누름 · 실패 · 끄기');
  const p12 = await mkPerson();
  const a12 = await doApply('A', p12); await finish(a12);
  const again = await doApply('A', p12);
  t('같은 공고 재참여는 이 규칙이 보지 않는다(종전 판정)', !blocked(again), again.body);
  const p13 = await mkPerson();
  await finish(await doApply('A', p13));
  failSql = /exclude_source_orders/;
  const f13 = await doApply('B', p13);
  failSql = null;
  t('★★ 확인이 실패하면 참여를 막지 않는다(트랜잭션도 깨지지 않는다)', okd(f13), f13.body);
  const p14 = await mkPerson();
  await finish(await doApply('A', p14));
  process.env.CAMPAIGN_REVIEWER_GATE = '0';
  const k14 = await doApply('B', p14);
  delete process.env.CAMPAIGN_REVIEWER_GATE;
  t('게이트 전체를 끄면(CAMPAIGN_REVIEWER_GATE=0) 이 확인도 꺼진다', okd(k14), k14.body);
  await q(`UPDATE work_orders SET exclude_source_orders = '[]'::jsonb WHERE id = 'wo_B'`);
  const p15 = await mkPerson();
  await finish(await doApply('A', p15));
  t('★ 오더에서 선택을 빼면 바로 풀린다', okd(await doApply('B', p15)));

  console.log('6) 자리(정적)');
  const src = fs.readFileSync(path.join(SERVER, 'src/routes/campaign.routes.js'), 'utf8');
  const body = src.slice(src.indexOf('async function _applyParticipation'), src.indexOf("router.post('/:id/apply'"));
  const at = body.indexOf('blockedByLiveParticipation');
  t('★★ 사람 단위 잠금(owner advisory) 뒤 · 본인 확정 참여 안내(own:true) 뒤 · 홀드 INSERT 앞',
    at > body.indexOf("camp_hold_owner:") && at > body.indexOf("own: true,\n") && at < body.indexOf('INSERT INTO campaign_applications'));
  t('SAVEPOINT 로 격리', /SAVEPOINT order_excl_live/.test(body) && /ROLLBACK TO SAVEPOINT order_excl_live/.test(body));
  const gateSrc = fs.readFileSync(path.join(SERVER, 'src/services/reviewerGate.service.js'), 'utf8');
  t('★ 참여자 정의는 한 벌(명단 만들기와 참여 순간 확인이 같은 조각)', (gateSrc.match(/WITH src AS \(/g) || []).length === 1);

  console.log(`\norderExclusionLiveApply: ${pass}개 통과`);
  process.exit(0);
})().catch(e => { console.error('\n✗ ' + (e && e.stack || e)); process.exit(1); });
