/**
 * submitHoldCheckFailed.test.js — 구매양식의 참여 확인이 DB 때문에 실패하면 503, 아무것도 쓰지 않는다(결정 571).
 * 2027-01-02 재현: 연결을 못 얻은 확인 조회가 「유효한 참여 문맥이 없어」 400 으로 끝났다.
 * PGlite + 진짜 /order 처리기(가짜 이름·가짜 계좌).
 */
const assert = require('assert');

if (!process.env.PGLITE_MODULE) { try { require.resolve('@electric-sql/pglite'); } catch (_) { console.log('SKIP submitHoldCheckFailed: PGLITE_MODULE 없음'); process.exit(0); } }
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-hold-check';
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
const HOLD_LOOKUP = /ca\.hold_token = \$3/;
const WRITE = /^\s*(INSERT|UPDATE|DELETE)\b/i;

(async () => {
  console.log('\n▶ 참여 확인 실패 = 503(결정 571)\n');
  const w = await openApplyWorld();
  const camps = await w.build(['plain']);
  const { logger } = require('../src/utils/logger');
  logger.level = 'silent';
  const submit = require('../src/routes/submit.routes');
  const handle = fx.handlerOf(submit, 'post', '/order');

  const rv = await w.seed.mkReviewer('가짜리뷰어');
  const hold = (await w.applyTo(camps.plain, rv)).body;
  assert.ok(hold && hold.holdToken, JSON.stringify(hold));
  const body = (over = {}) => ({
    campaignId: camps.plain.id, campaignApplicationId: String(hold.applicationId), holdToken: hold.holdToken, holdPhone8: hold.phone8,
    loginPhone8: rv.phone8, loginName: rv.name, recipient: rv.name, phone: rv.phone, address: '서울 가짜구 가짜로 1',
    bank: '국민은행', account: '1000' + rv.phone.slice(-8), depositor: rv.name, price: '15000', orderNum: '20270102-0001', userId: 'fake-shop',
    sheetId: camps.plain.linked_sheet_id, tabName: camps.plain.linked_tab_name, identityConfirmed: 'true', ...over,
  });
  const order = async (over) => {
    const res = fx.fakeRes();
    let err = null;
    const { log } = await w.record(() => handle({ params: {}, query: {}, headers: {}, ip: '127.0.0.1', get: () => '', body: body(over) }, res, (e) => { err = e; }));
    return { res, err, log };
  };
  const counts = async () => (await w.q(`SELECT (SELECT COUNT(*) FROM order_submissions) AS orders,
                                          (SELECT status FROM campaign_applications WHERE id = $1) AS app`, [hold.applicationId])).rows[0];

  await t('★ 확인 조회 실패 = 503 HOLD_CHECK_FAILED · 쓰기 0(작업 좌표를 함께 보낸 요청도)', async () => {
    const before = await counts();
    w.state.fail = HOLD_LOOKUP;
    try {
      const { res, err, log } = await order();
      assert.ifError(err);
      assert.strictEqual(res.statusCode, 503, JSON.stringify(res.body));
      assert.strictEqual(res.body.ok, false);
      assert.strictEqual(res.body.code, 'HOLD_CHECK_FAILED');
      assert.ok(/다시 눌러/.test(res.body.error));
      assert.deepStrictEqual(log.filter(s => WRITE.test(s)), []);
    } finally { w.state.fail = null; }
    assert.deepStrictEqual(await counts(), before);
  });
  await t('★ 공고 화면처럼 좌표 없이 보내도 503(종전 400 「유효한 참여 문맥이 없어」)', async () => {
    w.state.fail = HOLD_LOOKUP;
    try {
      const { res } = await order({ sheetId: '', tabName: '' });
      assert.strictEqual(res.statusCode, 503, JSON.stringify(res.body));
    } finally { w.state.fail = null; }
  });
  await t('행 없음·열쇠 불일치는 503 이 아니다(종전 길)', async () => {
    for (const over of [{ holdToken: 'wrong-token', sheetId: '', tabName: '' }, { campaignApplicationId: '999999', sheetId: '', tabName: '' }]) {
      const { res } = await order(over);
      assert.strictEqual(res.statusCode, 400, JSON.stringify(res.body));
      assert.ok(res.body.code !== 'HOLD_CHECK_FAILED');
    }
  });
  await t('다시 누르면(DB 회복) 그대로 접수 길로 간다', async () => {
    const { res, err } = await order();
    assert.ifError(err);
    assert.ok(res.statusCode !== 503, JSON.stringify(res.body));
    console.log(`     회복 뒤 응답 ${res.statusCode} ${res.body && (res.body.code || res.body.error || (res.body.ok && 'ok'))}`);
  });

  console.log(`\n통과 ${pass} · 실패 ${fails.length}`);
  finished = true;
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
