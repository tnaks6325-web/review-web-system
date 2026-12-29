/**
 * popularCreditPair.test.js — 함께 신청(결정 548) 짝 인기 자리의 참여권 계산.
 *
 *  ① 순수 계산: 짝 인기 자리는 **자기 짝 일반 건만** 쓴다(아직 없으면 0개 사용) · 순서·같은 시각 무관
 *  ② 짝이 없는 이력은 종전 함수와 결과가 완전히 같다(시험 안에 얼린 옛 함수와 무작위 2,000회 비교)
 *  ③ 진짜 SQL(PGlite + 저장소 migrations): 짝 인기 사건 시각 = max(신청, 짝 일반 제출) · 24시간 경계
 */
const assert = require('assert');
const path = require('path');

if (!process.env.PGLITE_MODULE) { try { require.resolve('@electric-sql/pglite'); } catch (_) { console.log('SKIP popularCreditPair: PGLITE_MODULE 없음'); process.exit(0); } }
const fx = require('./helpers/pairApplyFixture');
const credit = require('../src/services/popularCredit.service');

const NOW = new Date('2026-12-29T03:00:00.000Z');
const ago = hours => new Date(NOW.getTime() - hours * 3600000).toISOString();
const normal = (id, h, phone8 = '11112222') => ({ id, phone8, event_type: 'normal', event_at: ago(h) });
const popular = (id, h, phone8 = '11112222') => ({ id, phone8, event_type: 'popular', event_at: ago(h) });
const paired = (id, h, pairId, over = {}) => ({ ...popular(id, h), pair_application_id: pairId, pair_pending: false, ...over });
const st = events => credit.calculatePopularCreditState(events, NOW);
const match = events => credit.calculatePopularCreditMatches(events, NOW);

/* ── 얼린 옛 함수(2026-12-29 origin/main 그대로) — 짝 없는 이력의 기준값 ── */
function frozenMatches(events, evaluatedAt) {
  const DAY = 24 * 3600000;
  const time = v => { const t = new Date(v).getTime(); return Number.isFinite(t) ? t : null; };
  const idOrder = (a, b) => {
    const na = Number(a || 0); const nb = Number(b || 0);
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
    return String(a || '').localeCompare(String(b || ''));
  };
  const evaluatedAtMs = time(evaluatedAt);
  const cutoffMs = evaluatedAtMs - DAY;
  const ordered = events.map(e => ({ ...e, phone8: String(e.phone8 || ''), eventAtMs: time(e.event_at) }))
    .filter(e => e.eventAtMs !== null && e.eventAtMs >= cutoffMs && e.eventAtMs <= evaluatedAtMs)
    .sort((a, b) => a.phone8.localeCompare(b.phone8) || a.eventAtMs - b.eventAtMs || idOrder(a.id, b.id));
  const states = new Map(); const queues = new Map();
  const matchedNormalIds = new Set(); const matchedPopularIds = new Set(); const matchedPairs = new Map(); const popularEvents = [];
  for (const event of ordered) {
    if (!states.has(event.phone8)) states.set(event.phone8, { normalDone: 0, popularUsed: 0, credits: 0, validityDays: 1 });
    if (!queues.has(event.phone8)) queues.set(event.phone8, { credits: [], next: 0 });
    const state = states.get(event.phone8); const queue = queues.get(event.phone8);
    if (event.event_type === 'normal') { queue.credits.push(event); state.normalDone += 1; continue; }
    if (event.event_type !== 'popular') continue;
    popularEvents.push(event);
    const c = queue.credits[queue.next];
    if (!c || c.eventAtMs > event.eventAtMs) continue;
    queue.next += 1; state.popularUsed += 1;
    matchedNormalIds.add(String(c.id)); matchedPopularIds.add(String(event.id)); matchedPairs.set(String(c.id), String(event.id));
  }
  for (const state of states.values()) state.credits = Math.max(0, state.normalDone - state.popularUsed);
  return { states, matchedNormalIds, matchedPopularIds, matchedPairs, popularEvents };
}
const plain = m => ({
  states: [...m.states].sort((a, b) => a[0].localeCompare(b[0])),
  normal: [...m.matchedNormalIds].sort(), popular: [...m.matchedPopularIds].sort(),
  pairs: [...m.matchedPairs].sort((a, b) => a[0].localeCompare(b[0])),
  events: m.popularEvents.map(e => String(e.id)),
});

let pass = 0;
const fails = [];
const t = async (name, fn) => {
  try { await fn(); pass += 1; console.log('  ✓', name); }
  catch (e) { fails.push(name); console.log('  ✗', name, '\n     ', String(e.message).split('\n').slice(0, 6).join('\n      ')); }
};

(async () => {
  console.log('\n▶ 함께 신청 — 참여권 짝 규칙\n① 순수 계산');
  await t('★ 인기 자리를 일반 제출보다 먼저 잡아도, 제출 뒤 참여권이 남지 않는다(1 → 0)', () => {
    assert.strictEqual(st([paired(2, 2, 1), normal(1, 1)]).credits, 0);
    assert.strictEqual(st([paired(2, 2, 1), normal(1, 1)]).popularUsed, 1);
    assert.deepStrictEqual([...match([paired(2, 2, 1), normal(1, 1)]).matchedPairs], [['1', '2']]);
  });
  await t('★ 짝 일반이 아직 없으면 다른 참여권을 쓰지 않는다', () => {
    const s = st([normal(5, 5), paired(7, 1, 6, { pair_pending: true })]);
    assert.strictEqual(s.credits, 1);
    assert.strictEqual(s.popularUsed, 0);
  });
  await t('★ 짝 인기 자리는 자기 짝만 쓴다 — 먼저 생긴 다른 참여권은 남는다', () => {
    const m = match([normal(5, 5), paired(7, 1, 6), normal(6, 1)]);
    assert.strictEqual(m.states.get('11112222').credits, 1);
    assert.deepStrictEqual([...m.matchedPairs], [['6', '7']]);
  });
  await t('짝 인기 자리를 취소하면(사건에 없음) 일반 건은 보통 참여권이다', () => {
    assert.strictEqual(st([normal(6, 1)]).credits, 1);
  });
  await t('★ 짝이 예약한 참여권은 다른 인기 참여가 가져가지 못한다(같은 시각·id 순서 무관)', () => {
    const events = [popular(3, 1), paired(9, 1, 6), normal(6, 1)];
    for (const list of [events, [...events].reverse(), [events[1], events[2], events[0]]]) {
      const m = match(list);
      assert.deepStrictEqual([...m.matchedPairs], [['6', '9']]);
      assert.strictEqual(m.states.get('11112222').credits, 0);
    }
  });
  await t('같은 시각에 인기 id 가 더 작아도 자기 짝을 쓴다', () => {
    assert.strictEqual(st([paired(1, 1, 2), normal(2, 1)]).credits, 0);
  });
  await t('짝 일반이 24시간 밖이면 인기 자리는 아무것도 쓰지 않는다', () => {
    assert.strictEqual(st([normal(5, 3), paired(7, 1, 6), normal(6, 25)]).credits, 1);
  });
  await t('제출 전 짝 인기 자리는 따로 알려 준다(운영 「확인 필요」에서 빼는 재료)', () => {
    const m = match([paired(7, 1, 6, { pair_pending: true }), popular(8, 1)]);
    assert.deepStrictEqual([...m.pendingPairPopularIds], ['7']);
  });

  console.log('② 짝 없는 이력 = 종전과 동일(무작위 2,000회)');
  await t('얼린 옛 함수와 결과 일치', () => {
    let seed = 548;
    const rnd = n => { seed = (seed * 48271) % 2147483647; return seed % n; };
    for (let round = 0; round < 2000; round += 1) {
      const events = [];
      const count = rnd(14);
      for (let i = 0; i < count; i += 1) {
        const id = rnd(5) === 0 ? `os:${rnd(40)}` : rnd(60) + 1;
        const phone8 = ['11112222', '33334444'][rnd(2)];
        const h = rnd(4) === 0 ? 24 + rnd(3) - 1 : rnd(30) - 1;
        const e = { id, phone8, event_type: rnd(2) ? 'normal' : 'popular', event_at: ago(h) };
        if (rnd(3) === 0) { e.pair_application_id = null; e.pair_pending = null; }
        events.push(e);
      }
      assert.deepStrictEqual(plain(match(events)), plain(frozenMatches(events, NOW)), `round ${round}: ${JSON.stringify(events)}`);
    }
  });

  console.log('③ 진짜 SQL');
  const { pool } = await fx.openPglite();
  const q = (s, p) => pool.query(s, p);
  const seed = fx.seeder(q);
  const real = new Date();
  const min = m => new Date(real.getTime() - m * 60000);
  const N = await seed.mkCampaign({ id: 'c_normal' });
  const P = await seed.mkCampaign({ id: 'c_popular', is_popular: true });
  const add = async (campaignId, phone8, status, { applied, submitted = null, expires = null, pair = null }) => {
    const cols = ['campaign_id', 'applicant_name', 'applicant_phone', 'phone8', 'owner_phone8', 'status', 'applied_at', 'submitted_at', 'expires_at', 'hold_token', 'is_popular_snapshot'];
    const vals = [campaignId, '가짜', '010' + phone8, phone8, phone8, status, applied, submitted, expires, 'tok-' + Math.random(), campaignId === P.id];
    if (pair !== null) { cols.push('pair_application_id'); vals.push(pair); }
    const { rows } = await q(`INSERT INTO campaign_applications (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, vals);
    return rows[0].id;
  };
  const stateOf = phone8 => credit.loadPopularCreditState(pool, phone8, { evaluatedAt: real });
  const future = new Date(real.getTime() + 600000);

  await t('★ 신청(짝) → 일반 제출 → 남은 참여권 0', async () => {
    const n = await add(N.id, '50000001', 'submitted', { applied: min(10), submitted: min(5) });
    await add(P.id, '50000001', 'applied', { applied: min(10), expires: future, pair: n });
    const s = await stateOf('50000001');
    assert.strictEqual(s.credits, 0);
    assert.strictEqual(s.popularUsed, 1);
  });
  await t('★ 24시간 경계 — 인기 신청이 창 밖으로 먼저 빠져 참여권이 되살아나지 않는다', async () => {
    const n = await add(N.id, '50000002', 'submitted', { applied: min(24 * 60 + 5), submitted: min(24 * 60 - 5) });
    await add(P.id, '50000002', 'submitted', { applied: min(24 * 60 + 5), submitted: min(24 * 60 - 5), pair: n });
    const s = await stateOf('50000002');
    assert.strictEqual(s.normalDone, 1);
    assert.strictEqual(s.popularUsed, 1);
    assert.strictEqual(s.credits, 0);
  });
  await t('짝 인기 자리를 취소하면 일반 제출 건이 참여권 1장', async () => {
    const n = await add(N.id, '50000003', 'submitted', { applied: min(10), submitted: min(5) });
    await add(P.id, '50000003', 'cancelled', { applied: min(10), expires: future, pair: n });
    assert.strictEqual((await stateOf('50000003')).credits, 1);
  });
  await t('일반 제출 전 — 갖고 있던 다른 참여권은 그대로 1장', async () => {
    await add(N.id, '50000004', 'submitted', { applied: min(200), submitted: min(180) });
    const n = await add(N.id, '50000004', 'applied', { applied: min(1), expires: future });
    const p = await add(P.id, '50000004', 'applied', { applied: min(1), expires: future, pair: n });
    assert.strictEqual((await stateOf('50000004')).credits, 1);
    const m = await credit.loadPopularCreditMatches(pool, ['50000004'], { evaluatedAt: real });
    assert.deepStrictEqual([...m.pendingPairPopularIds], [String(p)]);
  });
  await t('일반이 만료됐는데 인기 주문만 낸 건은 「확인 필요」에서 빼지 않는다', async () => {
    const n = await add(N.id, '50000005', 'expired', { applied: min(60), expires: min(30) });
    await add(P.id, '50000005', 'submitted', { applied: min(60), submitted: min(40), pair: n });
    const m = await credit.loadPopularCreditMatches(pool, ['50000005'], { evaluatedAt: real });
    assert.strictEqual(m.popularEvents.length, 1);
    assert.strictEqual(m.pendingPairPopularIds.size, 0);
  });

  console.log(`\n결과: ${pass} 통과 / ${fails.length} 실패`);
  process.exit(fails.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
