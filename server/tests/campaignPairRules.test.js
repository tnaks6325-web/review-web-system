/**
 * campaignPairRules.test.js — 함께 신청(결정 548) 판정 단일 출처(services/campaignPair.service)의 순수 규칙.
 *  스위치 · 참여권 시간 · 공고 자격 · 짝 규칙 · 결제 금액 · 진행 단계 · 짝 풀기(세이브포인트).
 */
const assert = require('assert');
const fx = require('./helpers/pairApplyFixture');

fx.usePool({ query: async () => ({ rows: [], rowCount: 0 }), connect: async () => { throw new Error('unused'); }, on() {} });
const pair = require('../src/services/campaignPair.service');

let pass = 0;
const fails = [];
const t = async (name, fn) => {
  try { await fn(); pass += 1; console.log('  ✓', name); }
  catch (e) { fails.push(name); console.log('  ✗', name, '\n     ', String(e.message).split('\n').slice(0, 6).join('\n      ')); }
};
const withEnv = (key, value, fn) => {
  const before = process.env[key];
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
  try { return fn(); } finally { if (before === undefined) delete process.env[key]; else process.env[key] = before; }
};

const camp = (over = {}) => ({ id: 'c1', participation_mode: true, status: 'active', archived_at: null, is_popular: false,
  linked_sheet_id: 's1', linked_tab_name: 't1', reviewer_hidden: false, soldout_paused_at: null, window_end: null, hold_ttl_min: 20, ...over });
const ok = { kind: 'review', hasQtyTiers: false };

(async () => {
  console.log('\n▶ 함께 신청 — 판정 규칙');

  await t('스위치: 없음·빈 값·0 = 꺼짐 · all = 전부 · 그 밖 = 인기 공고 번호 목록', () => {
    for (const v of [undefined, '', '0', ' 0 ']) withEnv('CAMPAIGN_PAIR_APPLY', v, () => assert.strictEqual(pair.pairEnabledFor('p1'), false, String(v)));
    withEnv('CAMPAIGN_PAIR_APPLY', 'all', () => assert.strictEqual(pair.pairEnabledFor('p1'), true));
    withEnv('CAMPAIGN_PAIR_APPLY', 'p1, p2', () => {
      assert.strictEqual(pair.pairEnabledFor('p1'), true);
      assert.strictEqual(pair.pairEnabledFor('p2'), true);
      assert.strictEqual(pair.pairEnabledFor('p3'), false);
      assert.strictEqual(pair.pairEnabledFor(''), false);
      assert.strictEqual(pair.pairEnabledFor(null), false);
    });
  });

  await t('참여권 시간 = 인기 공고의 본계정 시간(없으면 기본 20분)', () => {
    assert.strictEqual(pair.pairTtlMin({ hold_ttl_min: 30, sub_hold_ttl_min: 15 }), 30);
    assert.strictEqual(pair.pairTtlMin({ hold_ttl_min: null }), 20);
    assert.strictEqual(pair.pairTtlMin({ hold_ttl_min: 0 }), 20);
  });

  await t('공고 자격 표', () => {
    const r = (c, ctx = ok) => pair.staticBlockReason(c, ctx);
    assert.strictEqual(r(camp()), null);
    assert.strictEqual(r(null), 'not_open');
    assert.strictEqual(r(camp({ participation_mode: false })), 'unsupported');
    assert.strictEqual(r(camp({ status: 'closed' })), 'not_open');
    assert.strictEqual(r(camp({ archived_at: new Date() })), 'not_open');
    assert.strictEqual(r(camp({ soldout_paused_at: new Date() })), 'not_open');
    for (const kind of ['blog', 'qna', 'booking', 'receipt', null]) assert.strictEqual(r(camp(), { ...ok, kind }), 'unsupported', String(kind));
    assert.strictEqual(r(camp({ channel: '네이버+쿠팡' })), 'unsupported');
    assert.strictEqual(r(camp(), { ...ok, hasQtyTiers: true }), 'unsupported');
    assert.strictEqual(r(camp(), { ...ok, hasQtyTiers: null }), 'unsupported', '모르면 제외');
  });

  await t('마감 임박: 창 끝까지 참여권 시간보다 적게 남으면 closing', () => {
    const now = new Date('2026-12-29T05:00:00.000Z');   // KST 14:00
    assert.strictEqual(pair.closingBlockReason(camp({ window_end: null }), now, 30), null);
    assert.strictEqual(pair.closingBlockReason(camp({ window_end: '14:30' }), now, 30), null, '딱 맞으면 받는다');
    assert.strictEqual(pair.closingBlockReason(camp({ window_end: '14:29' }), now, 30), 'closing');
  });

  await t('짝 규칙', () => {
    const P = camp({ id: 'p', is_popular: true, linked_sheet_id: 'sp', linked_tab_name: 'tp' });
    const N = camp({ id: 'n' });
    assert.strictEqual(pair.pairRuleReason(P, N), null);
    assert.deepStrictEqual(pair.pairRuleReason({ ...P, is_popular: false }, N), { side: 'popular', reason: 'not_popular' });
    assert.deepStrictEqual(pair.pairRuleReason(P, { ...N, is_popular: true }), { side: 'normal', reason: 'unsupported' });
    assert.deepStrictEqual(pair.pairRuleReason(P, { ...N, id: 'p' }), { side: 'normal', reason: 'unsupported' });
    assert.deepStrictEqual(pair.pairRuleReason(P, { ...N, linked_sheet_id: 'sp', linked_tab_name: 'tp' }), { side: 'normal', reason: 'unsupported' });
    assert.deepStrictEqual(pair.pairRuleReason(P, { ...N, reviewer_hidden: true }), { side: 'normal', reason: 'unsupported' });
    assert.strictEqual(pair.pairRuleReason({ ...P, reviewer_hidden: true }, { ...N, reviewer_hidden: true }), null);
    assert.strictEqual(pair.pairRuleReason({ ...P, linked_sheet_id: null, linked_tab_name: null }, { ...N, linked_sheet_id: null, linked_tab_name: null }), null, '작업표가 없으면 같은 작업표가 아니다');
  });

  await t('결제 금액: 선택지별 · 없으면 안내 글의 금액이 정확히 한 종류일 때만', () => {
    const wd = lines => camp({ work_detail: { payAmount: 9999, productLines: lines } });
    assert.strictEqual(pair.amountsOf(wd('A 결제금액 15,000원\nB 결제금액 15,000원'), []).amount, 15000);
    assert.strictEqual(pair.amountsOf(wd('A 결제금액 15,000원\nB 결제금액 16,000원'), []).amount, null);
    assert.strictEqual(pair.amountsOf(wd('금액 안내 없음'), []).amount, null);
    assert.strictEqual(pair.amountsOf(camp({ work_detail: JSON.stringify({ productLines: '결제금액 7,000원' }) }), []).amount, 7000);
    const two = pair.amountsOf(camp(), [{ optKey: 'a', payAmount: 1000 }, { optKey: 'b', payAmount: 3000 }]);
    assert.deepStrictEqual(two, { amount: null, amountMin: 1000, amountMax: 3000, options: [{ key: 'a', amount: 1000 }, { key: 'b', amount: 3000 }] });
    const same = pair.amountsOf(camp(), [{ optKey: 'a', payAmount: 1000 }, { optKey: 'b', payAmount: 1000 }]);
    assert.strictEqual(same.amount, 1000);
    const unknown = pair.amountsOf(camp(), [{ optKey: 'a', payAmount: 1000 }, { optKey: 'b', payAmount: 0 }]);
    assert.deepStrictEqual([unknown.amount, unknown.amountMin, unknown.amountMax, unknown.options[1].amount], [null, null, null, null], '모르는 금액이 섞이면 범위를 지어내지 않는다');
  });

  await t('진행 단계 표', () => {
    const table = [
      ['applied', 'applied', 'normal'], ['applied', 'cancelled', 'single'], ['applied', 'expired', 'single'],
      ['submitted', 'applied', 'popular'], ['submitted', 'expired', 'popular_ended'], ['submitted', 'cancelled', 'popular_ended'],
      ['submitted', 'submitted', 'done'], ['applied', 'submitted', 'done'], ['cancelled', 'submitted', 'done'],
      ['expired', 'expired', 'both_ended'], ['cancelled', 'cancelled', 'both_ended'], ['cancelled', 'applied', 'both_ended'],
    ];
    for (const [n, p, want] of table) assert.strictEqual(pair.stageOf(n, p), want, `${n}/${p}`);
  });

  await t('시간이 지난 applied 는 expired 로 본다', () => {
    const now = new Date();
    assert.strictEqual(pair.effectiveStatus({ status: 'applied', expires_at: new Date(now - 1000) }, now), 'expired');
    assert.strictEqual(pair.effectiveStatus({ status: 'applied', expires_at: new Date(+now + 1000) }, now), 'applied');
    assert.strictEqual(pair.effectiveStatus({ status: 'submitted', expires_at: new Date(now - 1000) }, now), 'submitted');
  });

  await t('짝 풀기: 세이브포인트 안에서 · 실패해도 던지지 않는다 · 대상이 없으면 아무것도 안 묻는다', async () => {
    const log = [];
    const client = (failOn) => ({ query: async (sql) => { log.push(String(sql).trim().split(/\s+/).slice(0, 3).join(' ')); if (failOn && failOn.test(sql)) throw new Error('boom'); return { rows: /^\s*UPDATE/.test(sql) ? [{ id: 7 }] : [] }; } });
    assert.deepStrictEqual(await pair.releasePairedPopular(client(), [], { cause: 'x' }), []);
    assert.strictEqual(log.length, 0);
    assert.deepStrictEqual(await pair.releasePairedPopular(client(), [3], { cause: 'x' }), [7]);
    assert.match(log.join(' | '), /^SAVEPOINT pair_release \| UPDATE campaign_applications SET \| RELEASE SAVEPOINT pair_release$/);
    log.length = 0;
    assert.deepStrictEqual(await pair.releasePairedPopular(client(/^\s*UPDATE/), [3], { cause: 'x' }), []);
    assert.match(log.join(' | '), /ROLLBACK TO SAVEPOINT/);
    assert.deepStrictEqual(await pair.releasePairedPopular(client(/SAVEPOINT/), [3], { cause: 'x' }), []);
  });

  console.log(`\n결과: ${pass} 통과 / ${fails.length} 실패`);
  process.exit(fails.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
