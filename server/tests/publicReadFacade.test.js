/**
 * publicReadFacade.test.js — 로그인 없는 공고 화면의 공유 읽기(결정 571).
 * ① 창구 자체: 동시 요청은 한 번 · 길어야 1초 · 실패는 안 담음 · 사본 · 개수 상한 · 쓰기는 그대로 통과
 * ② 진짜 라우터(PGlite): 값은 종전과 같다 · 개인 줄은 안 지나감 · 관리자·참여·주문은 안 씀 · 열리는 순간이 늦지 않다
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

if (!process.env.PGLITE_MODULE) { try { require.resolve('@electric-sql/pglite'); } catch (_) { console.log('SKIP publicReadFacade: PGLITE_MODULE 없음'); process.exit(0); } }
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-public-read';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';
process.env.CAMPAIGN_TABLE_QUOTA = 'on';

/* 시계: fake 가 있으면 new Date()·Date.now() 가 그 시각 */
const RealDate = Date;
let fake = null;
global.Date = class extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(fake == null ? RealDate.now() : fake); }
  static now() { return fake == null ? RealDate.now() : fake; }
};
const kst = (hms) => RealDate.parse(new RealDate(RealDate.now() + 9 * 3600000).toISOString().slice(0, 10) + `T${hms}+09:00`);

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

(async () => {
  console.log('\n▶ 공개 화면 공유 읽기(결정 571)\n');
  fake = kst('12:00:00');
  const w = await openApplyWorld();
  const camps = await w.build(['plain', 'options', 'shared', 'receipt', 'booking', 'qna', 'order', 'plans']);
  require('../src/utils/logger').logger.level = 'error';
  const router = require('../src/routes/campaign.routes');
  const facade = require('../src/services/publicReadFacade.service');
  const realQuery = w.pool.query;

  console.log('① 창구');
  const stub = async (fn) => {
    const calls = [];
    let n = 0;
    w.pool.query = (s, p) => {
      calls.push({ s, p });
      n += 1;
      const mine = n;
      return new Promise((resolve, reject) => setImmediate(() => (String(s).includes('boom') ? reject(new Error('boom ' + mine))
        : resolve({ rows: [{ n: mine, at: new RealDate(0), nested: { a: [1] } }], rowCount: 1 }))));
    };
    facade.__reset();
    try { await fn(calls); } finally { w.pool.query = realQuery; facade.__reset(); }
  };

  await t('설정: 1초 · 3초 · 항목 500', () => assert.deepStrictEqual(facade.settings, { ttlMs: 1000, joinMs: 3000, maxEntries: 500 }));
  /* 손으로 끝내는 읽기 — at(ms) = 첫 물음에서 그만큼 지난 시각 */
  const held = async (fn) => {
    const calls = [];
    const base = fake;
    w.pool.query = () => new Promise((resolve, reject) => calls.push({ ok: (n) => resolve({ rows: [{ n }], rowCount: 1 }), fail: () => reject(new Error('늦은 실패')) }));
    facade.__reset();
    const ask = () => facade.query('SELECT 1').then(r => r.rows[0].n);
    try { await fn(calls, (ms) => { fake = base + ms; }, ask); }
    finally { calls.forEach(c => c.ok(0)); w.pool.query = realQuery; facade.__reset(); fake = base; }
  };
  await t('★ 3초 넘게 안 끝난 읽기에는 올라타지 않는다 · 새 읽기는 3초에 한 번까지', () => held(async (calls, at, ask) => {
    const p1 = ask();
    at(3000); const p2 = ask();
    assert.strictEqual(calls.length, 1, '3초까지는 함께 기다린다');
    at(3001); const p3 = ask();
    assert.strictEqual(calls.length, 2, '3초가 넘으면 새로 묻는다');
    at(6001); const p4 = ask();
    assert.strictEqual(calls.length, 2, '새 읽기도 3초까지는 함께');
    at(6002); const p5 = ask();
    assert.strictEqual(calls.length, 3);
    calls.forEach((c, i) => c.ok(i + 1));
    assert.deepStrictEqual(await Promise.all([p1, p2, p3, p4, p5]), [1, 1, 2, 2, 3]);
  }));
  await t('★ 늦게 끝난 읽기는 새 결과를 덮지 않는다', () => held(async (calls, at, ask) => {
    const p1 = ask();
    at(3500); const p2 = ask();
    calls[1].ok(2); assert.strictEqual(await p2, 2);
    calls[0].ok(1); assert.strictEqual(await p1, 1, '기다리던 사람은 자기 것을 받는다');
    at(3600); const p3 = ask();
    assert.strictEqual(calls.length, 2, '새 결과를 그대로 쓴다');   // 먼저 확인 — 규칙이 깨지면 아래 await 는 안 끝난다
    assert.strictEqual(await p3, 2);
  }));
  await t('★ 늦게 실패한 읽기는 새 결과를 지우지 않는다', () => held(async (calls, at, ask) => {
    const p1 = ask();
    at(3500); const p2 = ask();
    calls[1].ok(2); await p2;
    calls[0].fail(); await assert.rejects(p1, /늦은 실패/);
    assert.strictEqual(facade.__size(), 1);
    at(3600); const p3 = ask();
    assert.strictEqual(calls.length, 2, '새 결과를 그대로 쓴다');
    assert.strictEqual(await p3, 2);
  }));
  await t('★ 같은 문장·같은 값이 동시에 오면 한 번만 묻는다(값이 다르면 따로)', () => stub(async (calls) => {
    const r = await Promise.all([facade.query('SELECT $1', [1]), facade.query('SELECT $1', [1]), facade.query('SELECT $1', [2])]);
    assert.strictEqual(calls.length, 2);
    assert.deepStrictEqual(r.map(x => x.rows[0].n), [1, 1, 2]);
  }));
  await t('★ 결과는 1초까지만 다시 쓴다', () => stub(async (calls) => {
    const base = fake;
    await facade.query('SELECT 1');
    fake = base + 999;
    await facade.query('SELECT 1');
    assert.strictEqual(calls.length, 1, '999ms 는 다시 씀');
    fake = base + 1000;
    await facade.query('SELECT 1');
    assert.strictEqual(calls.length, 2, '1000ms 부터 다시 묻는다');
    fake = base;
  }));
  await t('★ 실패는 담아 두지 않는다(기다리던 요청만 실패)', () => stub(async (calls) => {
    const r = await Promise.allSettled([1, 2, 3].map(() => facade.query("SELECT 'boom'")));
    assert.deepStrictEqual(r.map(x => x.status), ['rejected', 'rejected', 'rejected']);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(facade.__size(), 0);
    await assert.rejects(facade.query("SELECT 'boom'"), /boom 2/);
  }));
  await t('★ 부르는 쪽마다 사본(한쪽이 고쳐도 다른 쪽·다음 요청은 그대로)', () => stub(async () => {
    const [a, b] = await Promise.all([facade.query('SELECT 1'), facade.query('SELECT 1')]);
    assert.notStrictEqual(a.rows, b.rows);
    a.rows[0].nested.a.push(2); a.rows[0].n = 99; a.rows.push({});
    const c = await facade.query('SELECT 1');
    for (const x of [b, c]) { assert.strictEqual(x.rows.length, 1); assert.strictEqual(x.rows[0].n, 1); assert.deepStrictEqual(x.rows[0].nested.a, [1]); }
    assert.ok(c.rows[0].at instanceof RealDate, '날짜 값은 날짜로 남는다');
  }));
  await t('★ 개수 상한', () => stub(async () => {
    facade.settings.maxEntries = 3;
    try { for (let i = 0; i < 10; i += 1) await facade.query('SELECT $1', [i]); assert.strictEqual(facade.__size(), 3); }
    finally { facade.settings.maxEntries = 500; }
  }));
  await t('★ 읽기가 아닌 문장은 나눠 쓰지 않는다', () => stub(async (calls) => {
    const writes = ['UPDATE t SET a = 1', 'INSERT INTO t VALUES (1)', 'DELETE FROM t', 'SELECT * FROM t FOR UPDATE',
      'WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d', 'WITH u AS (UPDATE t x SET a = 1 RETURNING *) SELECT * FROM u', "SELECT nextval('s')", 'SAVEPOINT a'];
    for (const s of writes) { await facade.query(s); await facade.query(s); }
    assert.strictEqual(calls.length, writes.length * 2);
    assert.strictEqual(facade.__size(), 0);
    await facade.query('SELECT updated_at, deleted_at FROM t'); await facade.query('SELECT updated_at, deleted_at FROM t');
    assert.strictEqual(calls.length, writes.length * 2 + 1, '칸 이름은 쓰기가 아니다');
  }));

  console.log('② 라우터');
  const get = async (p, params, { query = {}, headers = {} } = {}) => {
    const res = fx.fakeRes();
    let err = null;
    await fx.handlerOf(router, 'get', p)({ params, query, headers, get: () => '' }, res, (e) => { err = e; });
    if (err) throw err;
    return res;
  };
  const detail = (c, opts) => get('/:id', { id: c.id }, opts);
  /* fn 이 도는 동안: facade = 창구가 받은 문장 · db = DB 로 실제 나간 문장(via = 창구 경유 여부) */
  const watch = async (fn) => {
    const seen = { facade: [], db: [] };
    const realFacade = facade.query;
    facade.query = (s, p) => { seen.facade.push({ sql: String(s).replace(/\s+/g, ' '), params: p }); return realFacade(s, p); };
    w.pool.query = (s, p) => { seen.db.push({ sql: String(s).replace(/\s+/g, ' '), via: new Error().stack.includes('publicReadFacade') }); return realQuery(s, p); };
    try { seen.result = await fn(); return seen; } finally { facade.query = realFacade; w.pool.query = realQuery; }
  };
  /* 화면이 받는 모양(JSON)으로 비교한다 */
  const strip = (b) => { const { serverNow, ...rest } = b; return JSON.parse(JSON.stringify(rest)); };

  await t('★ 공개 상세의 값은 창구를 안 탈 때와 같다(종류별)', async () => {
    for (const c of Object.values(camps)) {
      const realFacade = facade.query;
      facade.query = (s, p) => w.pool.query(s, p);
      let direct;
      try { direct = await detail(c); } finally { facade.query = realFacade; }
      facade.__reset();
      const shared = await detail(c);
      const again = await detail(c);
      assert.strictEqual(direct.statusCode, 200, `${c.id}: ${JSON.stringify(direct.body)}`);
      assert.deepStrictEqual(strip(shared.body), strip(direct.body), c.id);
      assert.deepStrictEqual(strip(again.body), strip(direct.body), c.id + ' 두 번째');
    }
  });
  await t('★ 공개 상세는 DB 읽기가 전부 창구를 지난다 · 동시 20건 = DB 는 한 건 몫', async () => {
    for (const c of Object.values(camps)) {
      facade.__reset();
      // 10분씩 민다 = 라우터 안의 다른 짧은 캐시(일정·종류·이월 설정)가 1건·20건에 똑같이 비어 있게
      fake += 600000;
      const one = await watch(() => detail(c));
      fake += 600000;
      const many = await watch(() => Promise.all(Array.from({ length: 20 }, () => detail(c))));
      assert.deepStrictEqual(many.db.filter(q => !q.via).map(q => q.sql.slice(0, 100)), [], c.id + ': 풀로 바로 간 문장');
      assert.ok(many.facade.length >= 20, c.id);
      assert.ok(many.db.length <= one.db.length, `${c.id}: 20건에 ${many.db.length}문장 · 1건 ${one.db.length}문장`);
    }
    fake = kst('12:00:00');
  });
  await t('★ 관리자 상세·수정 토큰은 창구를 안 쓴다(방금 저장한 값을 본다)', async () => {
    const jwt = require('jsonwebtoken');
    const c = camps.plain;
    const admin = { headers: { authorization: 'Bearer ' + jwt.sign({ role: 'admin', name: '가짜관리자' }, process.env.JWT_SECRET) } };
    const scoped = { headers: { authorization: 'Bearer ' + jwt.sign({ via: 'reviewer_campaign' }, process.env.JWT_SECRET) } };
    facade.__reset();
    fake = kst('12:30:00');
    const before = (await detail(c)).body.data.title;
    await w.q(`UPDATE recruit_campaigns SET title = '바뀐 가짜 공고' WHERE id = $1`, [c.id]);
    const a = await watch(() => detail(c, admin));
    assert.strictEqual(a.facade.length, 0);
    assert.strictEqual(a.result.body.data.title, '바뀐 가짜 공고');
    const s = await watch(() => detail(c, scoped));
    assert.strictEqual(s.facade.length, 0);
    assert.strictEqual(s.result.body.data.title, '바뀐 가짜 공고');
    assert.strictEqual((await detail(c)).body.data.title, before, '공개는 1초 안이면 앞 값');
    fake += 1000;
    assert.strictEqual((await detail(c)).body.data.title, '바뀐 가짜 공고');
  });
  await t('★ 여는 순간: 열리기 직전은 「아직」 · 직후는 「열림」(DB 를 다시 묻지 않아도)', async () => {
    const c = await w.seed.mkCampaign({ id: 'camp_w_open7', window_start: '13:00', window_end: '22:00' });
    facade.__reset();
    fake = kst('12:59:59') + 800;
    const before = await detail(c);
    assert.strictEqual(before.body.data.state, 'preopen');
    fake = kst('13:00:00') + 200;
    const after = await watch(() => detail(c));
    assert.strictEqual(after.result.body.data.state, 'open');
    assert.strictEqual(after.result.body.serverNow, new RealDate(fake).toISOString());
    assert.strictEqual(after.db.length, 0, '같은 읽기를 다시 쓰고도 상태는 새로 계산');
    fake = kst('12:00:00');
  });
  await t('★ 작업내용: 신청·열쇠 줄은 창구를 안 지난다 · 각자 자기 것 · 취소는 바로 반영', async () => {
    for (const k of ['plain', 'options', 'receipt', 'booking']) {
      const c = camps[k];
      const people = [];
      for (let i = 0; i < 2; i += 1) {
        const rv = await w.seed.mkReviewer('가짜열람자');
        const ap = await w.applyTo(c, rv);
        assert.strictEqual(ap.statusCode, 200, `${k}: ${JSON.stringify(ap.body)}`);
        const row = (await w.q('SELECT id, hold_token, phone8 FROM campaign_applications WHERE campaign_id = $1 AND phone8 = $2', [c.id, rv.phone8])).rows[0];
        people.push(row);
      }
      facade.__reset();
      const view = (p) => get('/:id/work-detail', { id: c.id }, { query: { phone8: p.phone8, holdToken: p.hold_token } });
      const seen = await watch(() => Promise.all(people.map(view)));
      seen.result.forEach((r, i) => {
        assert.strictEqual(r.statusCode, 200, `${k}: ${JSON.stringify(r.body)}`);
        assert.strictEqual(r.body.application.id, people[i].id, k + ': 자기 신청');
      });
      assert.ok(seen.facade.length > 0, k + ': 공고 수준 읽기는 창구');
      for (const q of seen.facade) {
        const params = JSON.stringify(q.params || []);
        for (const p of people) assert.ok(!params.includes(p.phone8) && !params.includes(p.hold_token), `${k}: 개인 값이 창구로 — ${q.sql.slice(0, 120)}`);
        assert.doesNotMatch(q.sql, /hold_token = \$|phone8 = \$|application_id = \$|\bca\.id = \$|FROM order_submissions WHERE/i, k + ': 개인 줄을 창구로');
      }
      const campaignReads = seen.db.filter(q => /^SELECT \* FROM recruit_campaigns WHERE id = \$1$/.test(q.sql.trim())).length;
      assert.strictEqual(campaignReads, 1, k + ': 두 사람이 공고 줄을 한 번만 읽는다');
      await w.q(`UPDATE campaign_applications SET status = 'cancelled' WHERE id = $1`, [people[0].id]);
      assert.strictEqual((await view(people[0])).statusCode, 403, k + ': 취소는 바로');
    }
  });
  await t('★ 참여 신청·주문은 창구를 쓰지 않는다', async () => {
    const rv = await w.seed.mkReviewer('가짜신청자');
    const seen = await watch(() => w.applyTo(camps.options, rv));
    assert.strictEqual(seen.result.statusCode, 200, JSON.stringify(seen.result.body));
    assert.strictEqual(seen.facade.length, 0);
    const src = path.join(__dirname, '..', 'src');
    const users = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (f.endsWith('.js') && /require\(['"][^'"]*publicReadFacade/.test(fs.readFileSync(f, 'utf8'))) users.push(path.relative(src, f));
    } };
    walk(src);
    assert.deepStrictEqual(users, ['routes/campaign.routes.js']);
  });

  console.log(`\n통과 ${pass} · 실패 ${fails.length}`);
  finished = true;
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
