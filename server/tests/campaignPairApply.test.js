/**
 * campaignPairApply.test.js — 함께 신청(결정 548) 진짜 라우터 시험.
 * 저장소 migrations 를 그대로 올린 PGlite + src/routes/campaign.routes 의 처리기(가짜 이름·가짜 계좌).
 */
const assert = require('assert');

if (!process.env.PGLITE_MODULE) { try { require.resolve('@electric-sql/pglite'); } catch (_) { console.log('SKIP campaignPairApply: PGLITE_MODULE 없음'); process.exit(0); } }
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-campaign-pair';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';
process.env.CAMPAIGN_PAIR_APPLY = 'all';
const fx = require('./helpers/pairApplyFixture');

let pass = 0;
const fails = [];
const t = async (name, fn) => {
  try { await fn(); pass += 1; console.log('  ✓', name); }
  catch (e) { fails.push(name); console.log('  ✗', name, '\n     ', String(e.stack || e.message).split('\n').slice(0, 8).join('\n      ')); }
};

(async () => {
  console.log('\n▶ 함께 신청 — 진짜 라우터\n');
  const { pool, state } = await fx.openPglite();
  fx.usePool(pool);
  const q = (s, p) => pool.query(s, p);
  const seed = fx.seeder(q);
  const router = require('../src/routes/campaign.routes');
  const { reviewerSessionMiddleware } = require('../src/services/reviewerSession.service');

  async function call(method, p, { params = {}, body = {}, query = {}, reviewer = null, admin = null } = {}) {
    const handle = fx.handlerOf(router, method, p);
    assert.ok(handle, `${method} ${p} 처리기가 없음`);
    const res = fx.fakeRes();
    let err = null;
    await handle({ params, body, query, headers: {}, reviewer, admin, ip: '127.0.0.1', get: () => '' }, res, (e) => { err = e; });
    return { status: res.statusCode, body: res.body, headers: res.headers, err };
  }
  const session = (rv, over = {}) => ({ ownerReviewerId: rv.id, loginName: rv.name, loginPhone8: rv.phone8, loginKind: 'self', ...over });
  const pairApply = (rv, P, N, extra = {}, sess = session(rv)) =>
    call('post', '/pair/apply', { body: { popularId: P.id, normalId: N.id, name: rv.name, phone: rv.phone, ...extra }, reviewer: sess });
  const singleApply = (rv, c, extra = {}) =>
    call('post', '/:id/apply', { params: { id: c.id }, body: { name: rv.name, phone: rv.phone, ...extra }, reviewer: session(rv) });
  const workDetail = (c, hold) => call('get', '/:id/work-detail', { params: { id: c.id }, query: { phone8: hold.phone8, holdToken: hold.holdToken } });
  const cancel = (c, hold) => call('post', '/:id/cancel', { params: { id: c.id }, body: { phone8: hold.phone8, holdToken: hold.holdToken } });
  const options = (rv, popularId, sess = session(rv)) => call('get', '/pair/options', { query: { popularId }, reviewer: sess });
  const detail = (c) => call('get', '/:id', { params: { id: c.id } });
  const rowsOf = async (rv) => (await q('SELECT * FROM campaign_applications WHERE owner_phone8 = $1 ORDER BY id', [rv.phone8])).rows;
  const liveOf = async (rv) => (await rowsOf(rv)).filter((r) => r.status === 'applied');
  const submit = (id) => q(`UPDATE campaign_applications SET status = 'submitted', submitted_at = NOW() WHERE id = $1`, [id]);
  const past = async (rv, c, over = {}) => {
    const row = { campaign_id: c.id, applicant_name: rv.name, applicant_phone: rv.phone, phone8: rv.phone8, owner_phone8: rv.phone8,
      status: 'submitted', applied_at: new Date(Date.now() - 3600000), submitted_at: new Date(Date.now() - 1800000), hold_token: 'past-' + Math.random(), ...over };
    const cols = Object.keys(row);
    return (await q(`INSERT INTO campaign_applications (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, cols.map((k) => row[k]))).rows[0].id;
  };
  const closeAll = () => q(`UPDATE recruit_campaigns SET status = 'closed'`);
  const world = async ({ pop = {}, nor = {} } = {}) => ({
    P: await seed.mkCampaign({ is_popular: true, hold_ttl_min: 30, ...pop }),
    N: await seed.mkCampaign({ hold_ttl_min: 20, ...nor }),
    rv: await seed.mkReviewer('가짜리뷰어'),
  });
  const applied = async () => {
    const w = await world();
    const r = await pairApply(w.rv, w.P, w.N);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body) + (r.err ? r.err.stack : ''));
    return { ...w, r: r.body };
  };

  console.log('① 주소 등록');
  await t('/pair/apply 는 /:id/apply 앞 · /pair/options 는 /:id 앞 · 둘 다 리뷰어 로그인 필수', () => {
    assert.ok(fx.routeIndex(router, 'post', '/pair/apply') >= 0);
    assert.ok(fx.routeIndex(router, 'post', '/pair/apply') < fx.routeIndex(router, 'post', '/:id/apply'));
    assert.ok(fx.routeIndex(router, 'get', '/pair/options') >= 0);
    assert.ok(fx.routeIndex(router, 'get', '/pair/options') < fx.routeIndex(router, 'get', '/:id'));
    for (const [m, p] of [['post', '/pair/apply'], ['get', '/pair/options']]) {
      const handles = router.stack.find((x) => x.route && x.route.path === p && x.route.methods[m]).route.stack.map((s) => s.handle);
      assert.strictEqual(handles[0], reviewerSessionMiddleware);
      assert.ok(handles.length >= 3, '요청 횟수 제한');
    }
  });

  console.log('② 신청');
  await t('★ 성공: 두 줄 · 같은 만료(인기 공고 시간) · 짝 번호는 인기 줄에만 · 참여권 없이도', async () => {
    const { rv, P, N, r } = await applied();
    const rows = await rowsOf(rv);
    assert.strictEqual(rows.length, 2);
    const [n, p] = rows;
    assert.strictEqual(n.campaign_id, N.id);
    assert.strictEqual(p.campaign_id, P.id);
    assert.strictEqual(p.pair_application_id, n.id);
    assert.strictEqual(n.pair_application_id, null);
    assert.strictEqual(n.status, 'applied');
    assert.strictEqual(p.status, 'applied');
    assert.strictEqual(+new Date(n.expires_at), +new Date(p.expires_at));
    const ttl = (new Date(n.expires_at) - Date.now()) / 60000;
    assert.ok(ttl > 29 && ttl <= 30.5, `ttl=${ttl}`);
    assert.strictEqual(r.ok, true);
    assert.ok(r.serverNow);
    assert.strictEqual(+new Date(r.expiresAt), +new Date(n.expires_at));
    assert.strictEqual(r.normal.campaignId, N.id);
    assert.strictEqual(r.popular.campaignId, P.id);
    for (const side of [r.normal, r.popular]) {
      for (const key of ['ok', 'applicationId', 'holdToken', 'status', 'phone8', 'ownerPhone8', 'participant', 'expiresAt', 'serverNow']) assert.ok(key in side, key);
    }
    assert.strictEqual(r.normal.applicationId, n.id);
    assert.strictEqual(r.popular.applicationId, p.id);
  });
  await t('한 건 인기 신청의 참여권 문은 그대로(참여권 없으면 popular_locked)', async () => {
    const { rv, P } = await world();
    const r = await singleApply(rv, P);
    assert.strictEqual(r.status, 403);
    assert.strictEqual(r.body.reason, 'popular_locked');
  });
  await t('★★ 잠금 순서(완화 금지): 두 공고 행(id 순) → owner → phone → 두 작업표(문자열 순) — 저장보다 먼저', async () => {
    // 인기 공고를 먼저 만들고 작업표 이름은 뒤로 가게 둔다 — 정렬이 빠지면 작업표를 거꾸로 잠근다(진짜 PostgreSQL 시험 ④의 평소 검사판)
    const P = await seed.mkCampaign({ id: 'lock_a_pop', is_popular: true, hold_ttl_min: 30, linked_sheet_id: 'wt_zz', linked_tab_name: '작업 ZZ' });
    const N = await seed.mkCampaign({ id: 'lock_b_nor', linked_sheet_id: 'wt_aa', linked_tab_name: '작업 AA' });
    const rv = await seed.mkReviewer('잠금순서');
    const seen = [];
    const original = pool.connect;
    pool.connect = async () => {
      const c = await original();
      return { ...c, query: (sql, params) => { seen.push({ sql: String(sql), params }); return c.query(sql, params); } };
    };
    try { assert.strictEqual((await pairApply(rv, P, N)).status, 200); }
    finally { pool.connect = original; }
    const at = (re) => seen.findIndex((x) => re.test(x.sql));
    const rowLock = at(/FROM recruit_campaigns WHERE id = ANY\(\$1::text\[\]\) ORDER BY id FOR UPDATE/);
    const owner = at(/camp_hold_owner/);
    const phone = at(/camp_hold_phone/);
    const tabs = seen.map((x, i) => ({ ...x, i })).filter((x) => /camp_tab_daily/.test(x.sql));
    const insert = at(/INSERT INTO campaign_applications/);
    assert.ok(rowLock >= 0, '두 공고 행은 id 순으로 잠근다');
    assert.ok(rowLock < owner && owner < phone && phone < tabs[0].i, JSON.stringify([rowLock, owner, phone, tabs[0].i]));
    assert.deepStrictEqual(tabs.slice(0, 2).map((x) => x.params), [['wt_aa', '작업 AA'], ['wt_zz', '작업 ZZ']]);
    assert.ok(tabs[1].i < insert, '작업표 잠금 둘 다 저장 전에');
  });
  await t('★ 일반 쪽 문에 걸리면 0줄', async () => {
    const { rv, P, N } = await world({ nor: { recruit_total: 1 } });
    await past(await seed.mkReviewer('먼저온이'), N);
    const r = await pairApply(rv, P, N);
    assert.notStrictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.side, 'normal');
    assert.strictEqual((await rowsOf(rv)).length, 0);
  });
  await t('★★ 인기 쪽 문에 걸리면(정원 참) 일반도 0줄', async () => {
    const { rv, P, N } = await world({ pop: { recruit_total: 1 } });
    await past(await seed.mkReviewer('먼저온이'), P, { is_popular_snapshot: true });
    const r = await pairApply(rv, P, N);
    assert.strictEqual(r.status, 409, JSON.stringify(r.body));
    assert.strictEqual(r.body.side, 'popular');
    assert.strictEqual(r.body.reason, 'soft_full');
    assert.strictEqual((await rowsOf(rv)).length, 0);
  });
  await t('★ 이미 자리 1개를 잡고 있으면 동시 2개 상한(hold_cap) → 새 줄 0', async () => {
    const { rv, P, N } = await world();
    const other = await seed.mkCampaign();
    assert.strictEqual((await singleApply(rv, other)).status, 200);
    const r = await pairApply(rv, P, N);
    assert.strictEqual(r.body.reason, 'hold_cap', JSON.stringify(r.body));
    assert.strictEqual(r.body.side, 'popular');
    assert.strictEqual((await rowsOf(rv)).length, 1);
  });
  await t('1인 1회 · 재구매 대기 → 0줄', async () => {
    for (const over of [{ multi_account_mode: false }, { multi_account_mode: true, repurchase_days: 30 }]) {
      const { rv, P, N } = await world({ nor: over });
      await past(rv, N, { applied_at: new Date(Date.now() - 2 * 86400000), submitted_at: new Date(Date.now() - 2 * 86400000) });
      const r = await pairApply(rv, P, N);
      assert.notStrictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(r.body.side, 'normal');
      assert.strictEqual((await rowsOf(rv)).length, 1);
    }
  });
  await t('선택지 필수 · 고르면 각 줄에 자기 선택지', async () => {
    const { rv, P, N } = await world();
    await seed.mkOption(P.id, '인기옵션', 30000);
    await seed.mkOption(N.id, '일반옵션', 12000);
    const miss = await pairApply(rv, P, N, { popularOptionKey: '인기옵션' });
    assert.strictEqual(miss.body.reason, 'option_required');
    assert.strictEqual(miss.body.side, 'normal');
    const missP = await pairApply(rv, P, N, { optionKey: '일반옵션' });
    assert.strictEqual(missP.body.side, 'popular');
    assert.strictEqual((await rowsOf(rv)).length, 0);
    const r = await pairApply(rv, P, N, { popularOptionKey: '인기옵션', optionKey: '일반옵션' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const rows = await rowsOf(rv);
    assert.deepStrictEqual(rows.map((x) => x.option_key), ['일반옵션', '인기옵션']);
    const wd = await workDetail(N, r.body.normal);
    assert.strictEqual(wd.body.pair.normal.amount, 12000);
    assert.strictEqual(wd.body.pair.popular.amount, 30000);
  });
  await t('짝 규칙 위반은 0줄: 숨김 테스트 섞기 · 인기+인기 · 일반+일반 · 같은 작업표 · 없는 공고', async () => {
    const hidden = await world({ pop: { reviewer_hidden: true } });
    let r = await pairApply(hidden.rv, hidden.P, hidden.N);
    assert.deepStrictEqual([r.status, r.body.side, r.body.reason], [409, 'normal', 'unsupported'], JSON.stringify(r.body));
    const two = await world({ nor: { is_popular: true } });
    r = await pairApply(two.rv, two.P, two.N);
    assert.deepStrictEqual([r.status, r.body.side], [409, 'normal']);
    const plain = await world({ pop: { is_popular: false } });
    r = await pairApply(plain.rv, plain.P, plain.N);
    assert.deepStrictEqual([r.status, r.body.side, r.body.reason], [409, 'popular', 'not_popular']);
    const same = await world();
    await q('UPDATE recruit_campaigns SET linked_sheet_id = $2, linked_tab_name = $3 WHERE id = $1', [same.N.id, same.P.linked_sheet_id, same.P.linked_tab_name]);
    r = await pairApply(same.rv, same.P, same.N);
    assert.deepStrictEqual([r.status, r.body.side], [409, 'normal']);
    r = await pairApply(same.rv, same.P, { id: 'camp_none' });
    assert.strictEqual(r.status, 404);
    for (const w of [hidden, two, plain, same]) assert.strictEqual((await rowsOf(w.rv)).length, 0);
  });
  await t('보관·비참여형·블로그·품절 멈춤·수량 단계 공고는 0줄', async () => {
    const cases = [{ archived_at: new Date() }, { participation_mode: false }, { work_kind: 'blog' }, { soldout_paused_at: new Date() }, {}];
    for (let i = 0; i < cases.length; i += 1) {
      const { rv, P, N } = await world({ nor: cases[i] });
      if (i === cases.length - 1) await q('INSERT INTO campaign_qty_tiers (campaign_id, qty, people, pay_amount) VALUES ($1, 2, 5, 30000)', [N.id]);
      const r = await pairApply(rv, P, N);
      assert.ok(r.status >= 400, `${i}: ${JSON.stringify(r.body)}`);
      assert.strictEqual(r.body.side, 'normal', `${i}`);
      assert.strictEqual((await rowsOf(rv)).length, 0, `${i}`);
    }
  });
  await t('★ 스위치가 꺼지면 409 off · 0줄', async () => {
    const { rv, P, N } = await world();
    process.env.CAMPAIGN_PAIR_APPLY = '';
    try {
      const r = await pairApply(rv, P, N);
      assert.deepStrictEqual([r.status, r.body.reason], [409, 'off']);
      assert.strictEqual((await rowsOf(rv)).length, 0);
      assert.deepStrictEqual((await options(rv, P.id)).body, { ok: true, available: false, reason: 'off' });
      assert.ok(!('pairAvailable' in (await detail(P)).body.data));
    } finally { process.env.CAMPAIGN_PAIR_APPLY = 'all'; }
  });
  await t('★ 남의 번호로는 403 · 타계정 로그인은 자기 명의만', async () => {
    const { rv, P, N } = await world();
    const other = await seed.mkReviewer('다른사람');
    let r = await pairApply(rv, P, N, {}, session(other));
    assert.strictEqual(r.status, 403, JSON.stringify(r.body));
    assert.strictEqual((await rowsOf(rv)).length, 0);
    const owner = await seed.mkReviewer('본계정', { subs: [fx.subAccount('둘째', '01090000001'), fx.subAccount('셋째', '01090000002')] });
    const subSess = session(owner, { loginName: '둘째', loginPhone8: '90000001', loginKind: 'sub' });
    r = await pairApply(owner, P, N, {}, subSess);
    assert.strictEqual(r.status, 403, '타계정 로그인으로 본계정 신청 금지');
    assert.match(r.body.error, /본계정으로 로그인하면/, '타계정 로그인은 다음 할 일을 말한다');
    r = await pairApply(owner, P, N, { subName: '셋째', subPhone: '01090000002' }, subSess);
    assert.strictEqual(r.status, 403, '타계정 로그인으로 형제 명의 신청 금지');
    assert.strictEqual((await rowsOf(owner)).length, 0);
    r = await pairApply(owner, P, N, { subName: '둘째', subPhone: '01090000001' }, subSess);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const rows = await rowsOf(owner);
    assert.deepStrictEqual(rows.map((x) => x.phone8), ['90000001', '90000001']);
    assert.strictEqual(+new Date(rows[0].expires_at), +new Date(rows[1].expires_at));
    assert.ok((new Date(rows[0].expires_at) - Date.now()) / 60000 > 29, '타계정도 인기 공고의 본계정 시간');
  });

  console.log('③ 작업내용 잠금');
  await t('★ 일반 제출 전에는 인기 작업내용이 안 열린다(내용 0) → 제출 뒤 열린다', async () => {
    const { rv, P, N, r } = await applied();
    const locked = await workDetail(P, r.popular);
    assert.strictEqual(locked.status, 403, JSON.stringify(locked.body));
    assert.deepStrictEqual(Object.keys(locked.body).sort(), ['error', 'expiresAt', 'normalId', 'ok', 'reason', 'serverNow']);
    assert.strictEqual(locked.body.reason, 'pair_locked');
    assert.strictEqual(locked.body.normalId, N.id);
    assert.strictEqual(locked.body.error, '일반상품 구매양식을 먼저 제출해 주세요.');
    const before = await workDetail(N, r.normal);
    assert.strictEqual(before.status, 200, JSON.stringify(before.body));
    assert.strictEqual(before.body.pair.role, 'normal');
    assert.strictEqual(before.body.pair.stage, 'normal');
    assert.strictEqual(before.body.pair.creditUntil, null);
    assert.deepStrictEqual(before.body.pair.normal, { campaignId: N.id, name: N.title, amount: 15000, status: 'applied' });
    assert.deepStrictEqual(before.body.pair.popular, { campaignId: P.id, name: P.title, amount: 15000, status: 'applied' });
    await submit(r.normal.applicationId);
    const open = await workDetail(P, r.popular);
    assert.strictEqual(open.status, 200, JSON.stringify(open.body));
    assert.strictEqual(open.body.pair.role, 'popular');
    assert.strictEqual(open.body.pair.stage, 'popular');
    assert.strictEqual(open.body.pair.expiresAt, new Date(r.expiresAt).toISOString());
    const n = (await rowsOf(rv))[0];
    assert.strictEqual(open.body.pair.creditUntil, new Date(+new Date(n.submitted_at) + 86400000).toISOString());
    await submit(r.popular.applicationId);
    assert.strictEqual((await workDetail(P, r.popular)).body.pair.stage, 'done');
    assert.strictEqual((await workDetail(N, r.normal)).body.pair.stage, 'done');
  });
  await t('일반이 만료되면 인기 작업내용은 종전 「만료」(+pair)', async () => {
    const { P, r } = await applied();
    await q(`UPDATE campaign_applications SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [r.normal.applicationId]);
    const w = await workDetail(P, r.popular);
    assert.deepStrictEqual([w.status, w.body.reason], [403, 'expired'], JSON.stringify(w.body));
    assert.strictEqual(w.body.pair.normal.status, 'expired');
    assert.strictEqual(w.body.pair.stage, 'both_ended');
  });
  await t('일반 상태를 못 읽으면 열지 않는다 · 일반 쪽에서 짝을 못 읽으면 pair 만 빠진다', async () => {
    const { P, N, r } = await applied();
    state.fail = /FROM campaign_applications a JOIN recruit_campaigns c/;
    try {
      const w = await workDetail(P, r.popular);
      assert.ok(w.err, '인기 줄은 next(err)');
      assert.strictEqual(w.body, null);
      const n = await workDetail(N, r.normal);
      assert.strictEqual(n.status, 200, JSON.stringify(n.body));
      assert.ok(!('pair' in n.body));
    } finally { state.fail = null; }
  });
  await t('짝이 아닌 참여의 작업내용에는 pair 키가 없다', async () => {
    const { rv, N } = await world();
    const a = await singleApply(rv, N);
    const w = await workDetail(N, a.body);
    assert.strictEqual(w.status, 200);
    assert.ok(!('pair' in w.body));
  });
  await t('잠긴 인기 자리는 선택지 변경 응답으로도 작업 재료를 주지 않는다', async () => {
    const { rv, P, N } = await world();
    await seed.mkOption(P.id, '가', 30000, { option_url: 'https://example.invalid/popular-link' });
    await seed.mkOption(P.id, '나', 31000, { option_url: 'https://example.invalid/popular-link-2' });
    const r = await pairApply(rv, P, N, { popularOptionKey: '가' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const change = () => call('post', '/:id/change-option', { params: { id: P.id }, body: { phone8: r.body.popular.phone8, holdToken: r.body.popular.holdToken, optionKey: '나' } });
    const locked = await change();
    assert.deepStrictEqual([locked.status, locked.body.reason], [403, 'pair_locked'], JSON.stringify(locked.body));
    assert.ok(!JSON.stringify(locked.body).includes('example.invalid'));
    await submit(r.body.normal.applicationId);
    const after = await change();
    assert.strictEqual(after.status, 200, JSON.stringify(after.body));
  });

  console.log('④ 취소 · 관리자 확정');
  await t('★ 일반을 취소하면 인기 자리도 풀린다(pairReleased)', async () => {
    const { rv, P, N, r } = await applied();
    const c = await cancel(N, r.normal);
    assert.strictEqual(c.status, 200, JSON.stringify(c.body));
    assert.strictEqual(c.body.pairReleased, true);
    assert.deepStrictEqual((await rowsOf(rv)).map((x) => x.status), ['cancelled', 'cancelled']);
    const w = await workDetail(P, r.popular);
    assert.deepStrictEqual([w.status, w.body.reason], [403, 'expired']);
  });
  await t('풀린 인기 자리 뒤에 차례를 기다리던 같은 소유자 명의는 당겨진다(결정 356)', async () => {
    const { rv, P, N, r } = await applied();
    const hold = new Date(r.expiresAt).getTime();
    const waiting = await past(rv, P, { phone8: '90000077', applicant_name: '둘째', status: 'applied', submitted_at: null,
      expires_at: new Date(hold + 30 * 60000), turn_starts_at: new Date(hold), chain_ttl_min: 30 });
    assert.strictEqual((await cancel(N, r.normal)).status, 200);
    const row = (await q('SELECT turn_starts_at FROM campaign_applications WHERE id = $1', [waiting])).rows[0];
    assert.ok(new Date(row.turn_starts_at).getTime() < hold, String(row.turn_starts_at));
  });
  await t('인기만 취소하면 일반은 남는다(pairReleased 없음)', async () => {
    const { rv, P, N, r } = await applied();
    const c = await cancel(P, r.popular);
    assert.ok(!('pairReleased' in c.body));
    assert.deepStrictEqual((await rowsOf(rv)).map((x) => x.status), ['applied', 'cancelled']);
    assert.strictEqual((await workDetail(N, r.normal)).body.pair.stage, 'single');
  });
  await t('짝 풀기가 실패해도 일반 취소는 성공한다', async () => {
    const { rv, N, r } = await applied();
    state.fail = /WHERE pair_application_id = ANY/;
    try {
      const c = await cancel(N, r.normal);
      assert.strictEqual(c.status, 200, JSON.stringify(c.body));
      assert.ok(!('pairReleased' in c.body));
    } finally { state.fail = null; }
    assert.deepStrictEqual((await rowsOf(rv)).map((x) => x.status), ['cancelled', 'applied']);
  });
  await t('★ 관리자 수동확정이 일반 홀드를 먼저 정리하면 짝 인기 자리도 풀린다', async () => {
    const { rv, P, N } = await world({ nor: { multi_account_mode: true, repurchase_days: 0 } });
    const old = await past(rv, N, { status: 'expired', submitted_at: null, applied_at: new Date(Date.now() - 3 * 86400000) });
    const r = await pairApply(rv, P, N);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const c = await call('post', '/admin/:id/confirm', { params: { id: N.id }, body: { applicationId: old }, admin: { name: '직원' } });
    assert.strictEqual(c.status, 200, JSON.stringify(c.body) + (c.err ? c.err.stack : ''));
    const byId = new Map((await rowsOf(rv)).map((x) => [x.id, x.status]));
    assert.strictEqual(byId.get(r.body.normal.applicationId), 'cancelled');
    assert.strictEqual(byId.get(r.body.popular.applicationId), 'cancelled');
  });

  console.log('⑤ 참여권 · 운영 집계 · 스위치 꺼진 뒤');
  await t('★ 함께 신청 뒤 일반을 제출하면 인기 1건을 더 못 한다', async () => {
    const { rv, r } = await applied();
    await submit(r.normal.applicationId);
    await submit(r.popular.applicationId);
    const another = await seed.mkCampaign({ is_popular: true });
    const res = await singleApply(rv, another);
    assert.deepStrictEqual([res.status, res.body.reason], [403, 'popular_locked'], JSON.stringify(res.body));
  });
  await t('제출 전 짝 인기 자리는 운영 집계 「확인 필요」에 세지 않는다', async () => {
    const before = (await call('get', '/admin/popular-credit-audit', { admin: { name: '직원' } })).body.data;
    await applied();
    const after = (await call('get', '/admin/popular-credit-audit', { admin: { name: '직원' } })).body.data;
    assert.strictEqual(after.total_popular_uses, before.total_popular_uses + 1);
    assert.strictEqual(after.needs_review, before.needs_review);
    assert.deepStrictEqual(Object.keys(after).sort(), Object.keys(before).sort());
  });
  await t('★ 스위치를 끈 뒤에도 이미 만든 짝은 잠금·풀기가 그대로다', async () => {
    const { rv, P, N, r } = await applied();
    process.env.CAMPAIGN_PAIR_APPLY = '0';
    try {
      assert.strictEqual((await workDetail(P, r.popular)).body.reason, 'pair_locked');
      assert.strictEqual((await cancel(N, r.normal)).body.pairReleased, true);
      assert.deepStrictEqual((await liveOf(rv)).length, 0);
    } finally { process.env.CAMPAIGN_PAIR_APPLY = 'all'; }
  });

  console.log('⑥ 상세 · 고르기 목록');
  await t('상세: 자격 있는 인기 공고에만 pairAvailable · 그 밖의 값은 꺼졌을 때와 같고 금액을 더하지 않는다', async () => {
    const { P, N } = await world();
    const on = (await detail(P)).body.data;
    assert.strictEqual(on.pairAvailable, true);
    assert.ok(!('pairAvailable' in (await detail(N)).body.data));
    process.env.CAMPAIGN_PAIR_APPLY = '';
    let off;
    try { off = (await detail(P)).body.data; } finally { process.env.CAMPAIGN_PAIR_APPLY = 'all'; }
    const strip = ({ pairAvailable, serverNow, ...rest }) => rest;
    assert.deepStrictEqual(strip(on), strip(off));
    assert.ok(!/amount|15000/i.test(JSON.stringify(on).replace(P.id, '')), JSON.stringify(on));
    require('../src/services/publicReadFacade.service').__reset();   // 결정 571: 공고 수준 읽기는 1초까지 다시 쓴다 — 시험은 1초를 기다리지 않는다
    state.fail = /FROM campaign_qty_tiers WHERE campaign_id = \$1 LIMIT 1/;
    try { assert.ok(!('pairAvailable' in (await detail(P)).body.data), '판정 실패 = 키 없음'); }
    finally { state.fail = null; }
  });
  await t('★ 고르기 목록: 응답 모양 · 자격 있는 일반 공고만 · 목록 순서 · 잠긴 명의', async () => {
    await closeAll();
    const P = await seed.mkCampaign({ is_popular: true, hold_ttl_min: 25 });
    const older = await seed.mkCampaign({ multi_account_mode: true, repurchase_days: 30, created_at: new Date(Date.now() - 86400000), thumbnail_url: 'https://example.invalid/t.png', channel: '직접입력', channel_custom: '가짜몰' });
    const newer = await seed.mkCampaign({ recruit_total: 5 });
    const withOpt = await seed.mkCampaign({ created_at: new Date(Date.now() - 2 * 86400000) });
    await seed.mkOption(withOpt.id, '가', 12000, { daily_limit: 3 });
    await seed.mkOption(withOpt.id, '나', 14000, { recruit_total: 0, daily_limit: 0 });
    const soldOpt = await seed.mkCampaign();
    await seed.mkOption(soldOpt.id, '다', 9000, { recruit_total: 1 });
    await past(await seed.mkReviewer('옵션먼저'), soldOpt, { option_key: '다' });
    const full = await seed.mkCampaign({ recruit_total: 1 });
    await past(await seed.mkReviewer('정원먼저'), full);
    await seed.mkCampaign({ is_popular: true });
    await seed.mkCampaign({ reviewer_hidden: true });
    await seed.mkCampaign({ work_kind: 'blog' });
    await seed.mkCampaign({ status: 'closed' });
    await seed.mkCampaign({ linked_sheet_id: P.linked_sheet_id, linked_tab_name: P.linked_tab_name, noTab: true });
    const rv = await seed.mkReviewer('목록리뷰어', { subs: [fx.subAccount('목록둘째', '01090000011')] });
    await past(rv, older, { applied_at: new Date(Date.now() - 2 * 86400000), submitted_at: new Date(Date.now() - 2 * 86400000) });

    const res = await options(rv, P.id);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body) + (res.err ? res.err.stack : ''));
    assert.strictEqual(res.headers['cache-control'], 'no-store');
    const b = res.body;
    assert.deepStrictEqual([b.ok, b.available, b.ttlMin], [true, true, 25]);
    assert.deepStrictEqual(b.popular, { id: P.id, name: P.title, channel: '쿠팡', amount: 15000, options: [], left: 100 });
    assert.deepStrictEqual(b.items.map((x) => x.id), [newer.id, older.id, withOpt.id]);
    const [a, o, w] = b.items;
    assert.deepStrictEqual(a, { id: newer.id, name: newer.title, channel: '쿠팡', reviewFee: 3000, amount: 15000, amountMin: 15000, amountMax: 15000, options: [], left: 5, lockedAccounts: [] });
    assert.strictEqual(o.channel, '가짜몰');
    assert.strictEqual(o.thumb, 'https://example.invalid/t.png');
    assert.deepStrictEqual(o.lockedAccounts, [rv.phone8]);
    // 선택지 남은 자리 = 선택지·공고 중 작은 쪽(선택지 '나' 는 제한이 없어 공고의 오늘 남은 100 이 된다)
    assert.deepStrictEqual(w.options, [{ key: '가', amount: 12000, left: 3 }, { key: '나', amount: 14000, left: 100 }], JSON.stringify(w));
    assert.strictEqual(w.left, 100);
    assert.deepStrictEqual([w.amount, w.amountMin, w.amountMax], [null, 12000, 14000]);
    const st = await call('get', '/my-repurchase-status', { query: { ids: b.items.map((x) => x.id).join(',') }, reviewer: session(rv) });
    for (const item of b.items) {
      const locked = ((st.body.status[item.id] || {}).accounts || []).filter((x) => x.status !== 'ready' && x.status !== 'unknown').map((x) => x.phone8);
      assert.deepStrictEqual(item.lockedAccounts, locked, item.id);
    }
  });
  await t('고르기 목록 거절 사유: 인기 아님 · 닫힘 · 마감 임박 · 미지원 · 없는 공고', async () => {
    const rv = await seed.mkReviewer('사유리뷰어');
    const N = await seed.mkCampaign();
    const reason = async (c) => (await options(rv, c.id)).body.reason;
    assert.strictEqual(await reason(N), 'not_popular');
    assert.strictEqual(await reason(await seed.mkCampaign({ is_popular: true, status: 'closed' })), 'not_open');
    assert.strictEqual(await reason(await seed.mkCampaign({ is_popular: true, recruit_total: 1, work_kind: 'blog' })), 'unsupported');
    const kst = new Date(Date.now() + 9 * 3600000);
    const mins = kst.getUTCHours() * 60 + kst.getUTCMinutes();
    if (mins < 23 * 60 + 20 && mins > 1) {
      const end = mins + 25;
      const hhmm = `${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`;
      assert.strictEqual(await reason(await seed.mkCampaign({ is_popular: true, hold_ttl_min: 30, window_start: '00:00', window_end: hhmm, close_buffer_min: 0 })), 'closing');
    }
    assert.strictEqual(await reason({ id: 'camp_none' }), 'not_open');
  });

  console.log(`\n결과: ${pass} 통과 / ${fails.length} 실패`);
  if (fails.length) console.log('실패:\n - ' + fails.join('\n - '));
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
