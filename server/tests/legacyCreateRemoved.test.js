'use strict';
// 결정 505 — 「옛 방식(참여형 아님) 공고」를 새로 만들거나, 참여형 공고를 옛 방식으로 되돌리는 서버 길을 닫았다.
//   (결정 470 이 옛 방식 공고의 신청을 410 으로 걷은 뒤, 새로 만들어진 옛 방식 공고는 아무도 신청 못 하는 막다른 길이다.)
//   ① POST /api/campaign/admin/create(= 워크데스크 /api/trackb/campaigns/create 가 위임하는 같은 처리기):
//      participation_mode 가 **명시적으로 true** 가 아니면 쓰기 전에 400 {ok:false, code:'legacy_create_removed'}.
//   ② PUT /api/campaign/admin/:id: 지금 참여형인 공고에 participation_mode 를 true 가 아닌 값(false·"false"·0…)으로
//      보내면 쓰기 전에 400 'legacy_demote_blocked'. 안 보냄(undefined)·null = 지금 값 유지(옛 방식 공고 수정은 종전 그대로).
// 실행: node --require ./scripts/test-bootstrap.js tests/legacyCreateRemoved.test.js
// 구성: 실제 라우터 처리기를 가짜 req/res 로 직접 부르고 DB 만 가짜(읽기만 대답 · 쓰기·연결은 기록). git 기록에 기대지 않는다.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'legacy-create-removed-test-secret';
const pool = require('../src/db/pool');
const campaigns = require('../src/routes/campaign.routes');
const trackB = require('../src/routes/trackB.routes');

const ROOT = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let passed = 0;
const failed = [];
const t = async (name, fn) => {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed.push(name); console.log('  ✗ ' + name + ' — ' + String(e.message).split('\n')[0].slice(0, 160)); }
};

const CREATE_MSG = '이제 참여형 공고만 만들 수 있어요. 참여형으로 다시 만들어 주세요.';
const DEMOTE_MSG = '참여형 공고는 옛 방식으로 되돌릴 수 없어요. 이 공고는 참여형으로 그대로 두세요.';

const route = (router, method, p) => {
  const layer = router.stack.find((l) => l.route && l.route.path === p && l.route.methods[method]);
  assert.ok(layer, '실제 처리기 경로: ' + p);
  return layer.route.stack.at(-1).handle;
};
const campCreate = route(campaigns, 'post', '/admin/create');
const campUpdate = route(campaigns, 'put', '/admin/:id');

const isWrite = (s) => /^\s*(INSERT|UPDATE|DELETE|CREATE|ALTER|BEGIN|COMMIT|ROLLBACK|SAVEPOINT)\b/i.test(s)
  || /\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i.test(s);

const origQuery = pool.query, origConnect = pool.connect;
// 읽기(SELECT)만 대답하고, 쓰기·연결(connect)은 전부 기록한다. camps = 가짜 recruit_campaigns 표.
async function call(handler, body, params = {}, camps = {}) {
  const writes = [];
  const note = (s) => writes.push(String(s).replace(/\s+/g, ' ').slice(0, 90));
  pool.query = async (sql, p = []) => {
    const s = String(sql);
    if (isWrite(s)) {
      note(s);
      // 없는 공고의 UPDATE 는 0행(→ 종전의 404) · 그 밖의 쓰기는 한 행
      if (/^\s*UPDATE recruit_campaigns\b/i.test(s) && !camps[params.id]) return { rows: [] };
      return { rows: [{ id: params.id || 'new' }] };
    }
    if (/FROM recruit_campaigns\b[^;]*WHERE id = \$1/i.test(s) && camps[p[0]]) return { rows: [{ ...camps[p[0]] }] };
    return { rows: [] };
  };
  pool.connect = async () => {
    note('connect');
    return { query: async (sql) => { const s = String(sql); if (isWrite(s)) note(s); return { rows: [] }; }, release() {} };
  };
  const res = { statusCode: 200, body: null, status(n) { this.statusCode = n; return this; }, json(b) { this.body = b; return this; } };
  let thrown = null;
  try {
    await handler({ body, params, query: {}, headers: {}, admin: { name: '로컬 검사', role: 'admin' }, ip: '127.0.0.1', get: () => '' },
      res, (e) => { thrown = e; });
  } catch (e) { thrown = e; }
  return { res, writes, thrown };
}
const legacyRow = (o = {}) => ({ id: 'camp-x', title: '옛 공고', status: 'active', participation_mode: false, archived_at: null, ...o });

(async () => {
  console.log('\n[A] 만들기 — participation_mode 가 명시적 true 가 아니면 쓰기 전에 400');
  const CREATE_BODY = { title: '새 공고', channel: '네이버', status: 'draft' };
  for (const [label, extra] of [
    ['participation_mode 안 보냄', {}],
    ['participation_mode=false', { participation_mode: false }],
    ['participation_mode=null', { participation_mode: null }],
    ['participation_mode="true"(글자 — 서버는 true 만 참여형으로 저장했다)', { participation_mode: 'true' }],
    ['participation_mode=1', { participation_mode: 1 }],
  ]) {
    await t(`A1 ${label}: 400 legacy_create_removed + 고정 문구 + 쓰기·연결 0`, async () => {
      const r = await call(campCreate, { ...CREATE_BODY, ...extra });
      assert.ifError(r.thrown);
      assert.strictEqual(r.res.statusCode, 400, JSON.stringify(r.res.body));
      assert.deepStrictEqual(r.res.body, { ok: false, code: 'legacy_create_removed', error: CREATE_MSG });
      assert.deepStrictEqual(r.writes, [], '쓰기가 일어났다: ' + r.writes.join(' | '));
    });
  }
  await t('A2 참여형(participation_mode:true)은 이 문에 안 걸린다 — 저장 단계(쓰기 시도)까지 간다', async () => {
    const r = await call(campCreate, { ...CREATE_BODY, participation_mode: true });
    assert.ok(!(r.res.body && r.res.body.code === 'legacy_create_removed'), JSON.stringify(r.res.body));
    assert.ok(r.writes.some((w) => /INSERT INTO recruit_campaigns/i.test(w)), '공고 INSERT 까지 가야 한다: ' + JSON.stringify({ w: r.writes, b: r.res.body, e: r.thrown && r.thrown.message }));
  });
  await t('A3 앞 관문은 그대로 — 제목 빈칸 400(고정 문구 아님)', async () => {
    const r = await call(campCreate, { title: '  ', participation_mode: true });
    assert.strictEqual(r.res.statusCode, 400);
    assert.strictEqual(r.res.body.error, '공고 제목을 입력해주세요.');
  });
  await t('A4 워크데스크 공고 만들기(POST /api/trackb/campaigns/create)는 같은 처리기를 부른다 — 별도 INSERT 없음', async () => {
    const tb = read('server/src/routes/trackB.routes.js');
    assert.ok(/create: _handler\(_campRoutes, 'adminCreate'\)/.test(tb));
    assert.ok(/_handlers\.adminCreate = lastRouteHandler\(router\)/.test(read('server/src/routes/campaign.routes.js')));
    assert.ok(trackB && campaigns);
  });

  console.log('\n[B] 고치기 — 참여형 공고를 옛 방식으로 되돌리는 값은 쓰기 전에 400');
  const PART = { 'camp-p': legacyRow({ id: 'camp-p', participation_mode: true }) };
  for (const [label, v] of [['false', false], ['"false"(글자)', 'false'], ['0', 0], ['""(빈 글자)', ''], ['"true"(글자 — 서버가 true 만 참여형으로 저장하므로 강등과 같다)', 'true']]) {
    await t(`B1 참여형 공고 + participation_mode=${label}: 400 legacy_demote_blocked + 쓰기 0`, async () => {
      const r = await call(campUpdate, { title: '새 이름', participation_mode: v }, { id: 'camp-p' }, PART);
      assert.ifError(r.thrown);
      assert.strictEqual(r.res.statusCode, 400, JSON.stringify(r.res.body));
      assert.deepStrictEqual(r.res.body, { ok: false, code: 'legacy_demote_blocked', error: DEMOTE_MSG });
      assert.deepStrictEqual(r.writes, [], '쓰기가 일어났다: ' + r.writes.join(' | '));
    });
  }
  for (const [label, body] of [['안 보냄(undefined)', {}], ['null', { participation_mode: null }], ['true', { participation_mode: true }]]) {
    await t(`B2 참여형 공고 + participation_mode ${label}: 강등 문에 안 걸린다`, async () => {
      const r = await call(campUpdate, { title: '새 이름', ...body }, { id: 'camp-p' }, PART);
      assert.ok(!(r.res.body && r.res.body.code === 'legacy_demote_blocked'), JSON.stringify(r.res.body));
    });
  }
  await t('B3 참여형 공고를 안 보냄으로 고치면 UPDATE 까지 간다(저장 정상) — 화면의 보존 저장(preserveLegacyCampaign)과 같은 모양', async () => {
    const r = await call(campUpdate, { title: '새 이름' }, { id: 'camp-p' }, PART);
    assert.ok(r.writes.some((w) => /UPDATE recruit_campaigns SET/i.test(w)), JSON.stringify({ w: r.writes, b: r.res.body, e: r.thrown && r.thrown.message }));
  });
  for (const mode of [false, null]) {
    await t(`B4 이미 옛 방식(participation_mode=${mode})인 공고는 종전 그대로 고쳐진다 — 안 보냄이면 UPDATE 까지 간다`, async () => {
      const r = await call(campUpdate, { title: '새 이름' }, { id: 'camp-x' }, { 'camp-x': legacyRow({ participation_mode: mode }) });
      assert.ok(!(r.res.body && r.res.body.code === 'legacy_demote_blocked'));
      assert.ok(r.writes.some((w) => /UPDATE recruit_campaigns SET/i.test(w)), JSON.stringify({ w: r.writes, b: r.res.body }));
    });
  }
  await t('B5 이미 옛 방식인 공고에 false 를 다시 보내도 강등이 아니라 걸지 않는다(바뀌는 게 없다)', async () => {
    const r = await call(campUpdate, { title: '새 이름', participation_mode: false }, { id: 'camp-x' }, { 'camp-x': legacyRow({ participation_mode: false }) });
    assert.ok(!(r.res.body && r.res.body.code === 'legacy_demote_blocked'), JSON.stringify(r.res.body));
  });
  await t('B6 옛 방식 공고를 참여형으로 올리는 것(true)은 열려 있다 — 화면 「참여형으로 전환」 버튼 길', async () => {
    const r = await call(campUpdate, { title: '새 이름', participation_mode: true }, { id: 'camp-x' }, { 'camp-x': legacyRow({ participation_mode: false }) });
    assert.ok(!(r.res.body && r.res.body.code === 'legacy_demote_blocked'), JSON.stringify(r.res.body));
  });
  await t('B7 없는 공고에 false 를 보내면 종전의 404 흐름(강등 문이 새 오류를 만들지 않는다)', async () => {
    const r = await call(campUpdate, { title: 'x', participation_mode: false }, { id: 'nope' }, {});
    assert.ok(!(r.res.body && r.res.body.code === 'legacy_demote_blocked'), JSON.stringify(r.res.body));
    // 종전 흐름: UPDATE 가 0행이라 404(없는 공고) — 새 문이 낸 오류가 아니다
    assert.strictEqual(r.res.statusCode, 404, JSON.stringify(r.res.body));
    assert.strictEqual(r.res.body.error, '캠페인을 찾을 수 없습니다.');
  });

  console.log('\n[C] 소스 — 길이 이 둘뿐이고 문이 쓰기 앞에 있다');
  await t('C1 recruit_campaigns 에 participation_mode 를 쓰는 SQL 은 server/src 에서 create INSERT·update SET 두 곳뿐', () => {
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
    const files = walk(path.join(ROOT, 'server', 'src')).filter((f) => f.endsWith('.js'));
    const inserts = [], sets = [];
    for (const f of files) {
      const s = fs.readFileSync(f, 'utf8');
      if (/INSERT INTO recruit_campaigns/.test(s)) inserts.push(path.relative(ROOT, f));
      // UPDATE recruit_campaigns SET … 의 SET 목록(WHERE 앞까지)에서 participation_mode 에 값을 대입하는 곳
      for (const m of s.matchAll(/UPDATE recruit_campaigns\s+SET((?:(?!\bWHERE\b)[\s\S])*)/g)) {
        if (/(^|[\s,])participation_mode\s*=/.test(m[1])) { sets.push(path.relative(ROOT, f)); break; }
      }
    }
    assert.deepStrictEqual(inserts, ['server/src/routes/campaign.routes.js']);
    assert.deepStrictEqual(sets, ['server/src/routes/campaign.routes.js']);
  });
  await t('C2 create: 문이 첫 쓰기(INSERT INTO recruit_campaigns·BEGIN) 앞에 있다', () => {
    const src = read('server/src/routes/campaign.routes.js');
    const a = src.indexOf("router.post('/admin/create'");
    const gate = src.indexOf("code: 'legacy_create_removed'", a);
    assert.ok(a > 0 && gate > a, '문이 없다');
    assert.ok(gate < src.indexOf('INSERT INTO recruit_campaigns', a));
    assert.ok(gate < src.indexOf('BEGIN', a));
  });
  await t('C3 update: 강등 문이 첫 UPDATE·BEGIN 앞에 있다', () => {
    const src = read('server/src/routes/campaign.routes.js');
    const a = src.indexOf("router.put('/admin/:id', authMiddleware");
    const gate = src.indexOf("code: 'legacy_demote_blocked'", a);
    assert.ok(a > 0 && gate > a, '문이 없다');
    assert.ok(gate < src.indexOf('UPDATE recruit_campaigns', a));
    assert.ok(gate < src.indexOf('BEGIN', a));
  });
  await t('C4 화면은 새 공고에 false 를 보내지 않는다 — 신규는 항상 true(hidden 체크 켜짐), 옛 공고 수정은 미전송', () => {
    const js = read('frontend/js/index-recruit.js');
    assert.ok(/if \(!preserveLegacyCampaign\) payload\.participation_mode = isPart;/.test(js));
    assert.ok(/const _partEl = document\.getElementById\("rf_participation"\);\s*if \(_partEl\) \{ _partEl\.checked = true;/.test(js));
    assert.ok(/id="rf_participation" checked /.test(read('frontend/js/recruit-modal.js')));
  });

  pool.query = origQuery; pool.connect = origConnect;
  console.log(`\n${passed} passed, ${failed.length} failed`);
  if (failed.length) { failed.forEach((f) => console.log('  FAIL: ' + f)); process.exit(1); }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
