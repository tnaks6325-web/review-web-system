'use strict';
/**
 * 회귀가드 — 허브 「광고주 요약 통로」 입구 (T1 인증 · T3 읽기 전용 원문 · T6 입력 · T9 마운트)
 *
 * 실행: node tests/hubSummaryRoute.test.js   (실제 http · 서비스는 가짜 · 외부 호출 0)
 *
 * 고정하는 것(완화 금지):
 *   T1 열쇠 = X-Intake-Key 머리말만. 없음·틀림·주소에 실린 열쇠 → 401 · 서버 열쇠 미설정 → 503(not_configured) · 맞음 → 200
 *   T6 advertiser_id = 36자 · [0-9A-Fa-f-] · 하이픈 4개 / 받지 않는 인자 → 400 unsupported_param(조용히 무시하지 않는다)
 *      없는 번호(found:false)는 오류가 아니라 200 / 서비스가 던지면 500 internal_error(오류 글을 내보내지 않는다)
 *   T9 app.js 에서 이 라우터는 주문 라우터보다 앞
 *   T3 새 두 파일 원문에 쓰기 SQL · ensure·touch 호출 · 바깥 호출이 없다
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

const SERVER = path.join(__dirname, '..');
const S = p => fs.readFileSync(path.join(SERVER, p), 'utf8');
let pass = 0, fail = 0;
async function ta(name, fn) {
  try { await fn(); console.log('  ✓ ' + name); pass++; }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.stack || e)); fail++; }
}

const KEY = 'test-intake-key-0123456789';
const GOOD_ID = '12345678-abcd-4ef0-8123-0123456789ab';

(async () => {
  console.log('\n▶ hubSummary 입구 회귀가드\n');

  // 서비스는 가짜로 바꾼다 — 입구가 서비스에 넘기는 값과 응답 처리만 본다
  const svcPath = require.resolve('../src/services/hubSummary.service');
  const calls = [];
  let svcImpl = async id => ({ ok: true, schema: 1, system: 'review', advertiser_id: id, found: false, works: null, progress: null, events: [], reports: [], truncated: { events: false, reports: false }, skipped: [] });
  require.cache[svcPath] = { id: svcPath, filename: svcPath, loaded: true, exports: { summarize: async (id, o) => { calls.push(id); return svcImpl(id, o); } } };
  const router = require('../src/routes/hubSummary.routes');
  const app = express();
  app.use('/api/hub', router);
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const port = server.address().port;
  const get = (url, headers = {}) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: url, headers }, res => {
      let b = ''; res.on('data', c => { b += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch (_) { /* 본문이 JSON 이 아님 */ } resolve({ status: res.statusCode, headers: res.headers, body: b, json }); });
    }).on('error', reject);
  });
  const U = (q = '') => '/api/hub/advertiser-summary' + q;
  const savedKey = process.env.ORDER_INTAKE_KEY;

  try {
    /* ═══ T1 인증 ═══ */
    await ta('T1 서버 열쇠가 비어 있으면 503 not_configured — 맞는 머리말을 보내도 (설정 누락과 틀린 열쇠를 가른다)', async () => {
      delete process.env.ORDER_INTAKE_KEY;
      const r = await get(U('?advertiser_id=' + GOOD_ID), { 'x-intake-key': 'anything' });
      assert.strictEqual(r.status, 503); assert.strictEqual(r.json.code, 'not_configured'); assert.strictEqual(r.json.ok, false);
    });
    process.env.ORDER_INTAKE_KEY = KEY;
    const before = calls.length;
    await ta('T1 머리말 없음 · 틀림 → 401 (기존 응답 모양 {ok:false, code:"unauthorized"})', async () => {
      const a = await get(U('?advertiser_id=' + GOOD_ID));
      assert.strictEqual(a.status, 401); assert.strictEqual(a.json.code, 'unauthorized'); assert.strictEqual(a.json.ok, false);
      const b = await get(U('?advertiser_id=' + GOOD_ID), { 'x-intake-key': KEY + 'x' });
      assert.strictEqual(b.status, 401);
    });
    await ta('T1 주소(쿼리)에 실린 열쇠는 인정하지 않는다 → 401', async () => {
      for (const q of [`&intakeKey=${KEY}`, `&key=${KEY}`, `&x-intake-key=${KEY}`, `&intake_key=${KEY}`]) {
        const r = await get(U('?advertiser_id=' + GOOD_ID + q));
        assert.strictEqual(r.status, 401, q);
      }
    });
    await ta('T1 열쇠가 틀리면 서비스까지 가지 않는다(인증이 먼저)', () => { assert.strictEqual(calls.length, before); });
    await ta('T1 맞는 머리말 → 200 · Cache-Control: no-store · 번호는 그대로 서비스에 넘어간다', async () => {
      const r = await get(U('?advertiser_id=' + GOOD_ID), { 'x-intake-key': KEY });
      assert.strictEqual(r.status, 200); assert.strictEqual(r.json.ok, true); assert.strictEqual(r.json.advertiser_id, GOOD_ID);
      assert(/no-store/.test(r.headers['cache-control'] || ''), 'Cache-Control: ' + r.headers['cache-control']);
      assert.strictEqual(calls[calls.length - 1], GOOD_ID);
    });
    await ta('T1 401 · 503 · 400 응답에도 no-store', async () => {
      const a = await get(U('?advertiser_id=' + GOOD_ID));
      assert(/no-store/.test(a.headers['cache-control'] || ''));
      const b = await get(U('?advertiser_id=zz'), { 'x-intake-key': KEY });
      assert(/no-store/.test(b.headers['cache-control'] || ''));
    });

    /* ═══ T6 입력 ═══ */
    const H = { 'x-intake-key': KEY };
    await ta('T6 번호 형식 오류 → 400 bad_advertiser_id (없음 · 짧음 · 김 · 16진수 아님 · 하이픈 개수 · 배열)', async () => {
      const bad = ['', '?', '?advertiser_id=', '?advertiser_id=' + GOOD_ID.slice(0, 35), '?advertiser_id=' + GOOD_ID + 'a',
        '?advertiser_id=' + GOOD_ID.replace('a', 'g'),                                   // 16진수가 아닌 글자
        '?advertiser_id=' + '123456780abcd4ef0812301234567-9ab'.slice(0, 36),            // 하이픈 1개
        '?advertiser_id=' + '12345678-abcd-4ef0-8123-0123456789a-',                      // 36자지만 하이픈 5개
        '?advertiser_id=' + GOOD_ID + '&advertiser_id=' + GOOD_ID,                      // 두 번 (배열)
        '?advertiser_id=%E2%80%A6' + GOOD_ID.slice(1)];                                 // 숨은 글자
      const n = calls.length;
      for (const q of bad) {
        const r = await get(U(q), H);
        assert.strictEqual(r.status, 400, q); assert.strictEqual(r.json.code, 'bad_advertiser_id', q); assert.strictEqual(r.json.ok, false);
      }
      assert.strictEqual(calls.length, n, '형식이 틀리면 서비스를 부르지 않는다');
    });
    await ta('T6 대문자 16진수도 받는다(형식만 본다)', async () => {
      const r = await get(U('?advertiser_id=' + GOOD_ID.toUpperCase()), H);
      assert.strictEqual(r.status, 200);
    });
    await ta('T6 이번 판이 받지 않는 인자 → 400 unsupported_param (조용히 무시하지 않는다)', async () => {
      const n = calls.length;
      for (const p of ['advertiser_ids', 'sales_ids', 'review_order_ids', 'detail', 'all', 'biz', 'since_days', 'sales_id', 'name', 'whatever']) {
        const r = await get(U(`?advertiser_id=${GOOD_ID}&${p}=1`), H);
        assert.strictEqual(r.status, 400, p); assert.strictEqual(r.json.code, 'unsupported_param', p);
      }
      assert.strictEqual(calls.length, n);
    });
    await ta('T6 받지 않는 인자만 있어도(번호 없이) unsupported_param · 열쇠가 틀리면 그보다 먼저 401', async () => {
      assert.strictEqual((await get(U('?biz=1234567890'), H)).json.code, 'unsupported_param');
      assert.strictEqual((await get(U('?biz=1234567890'))).status, 401);
    });
    await ta('T6 없는 번호는 오류가 아니다 — 서비스의 found:false 를 200 으로 그대로 돌려준다', async () => {
      const r = await get(U('?advertiser_id=' + GOOD_ID), H);
      assert.strictEqual(r.status, 200); assert.strictEqual(r.json.found, false); assert.strictEqual(r.json.works, null);
    });
    await ta('서비스가 던지면 500 internal_error — 오류 글(내부 사정)을 내보내지 않는다', async () => {
      svcImpl = async () => { throw new Error('SECRET_INTERNAL_DETAIL relation "work_orders" does not exist'); };
      const r = await get(U('?advertiser_id=' + GOOD_ID), H);
      assert.strictEqual(r.status, 500); assert.strictEqual(r.json.code, 'internal_error'); assert.strictEqual(r.json.ok, false);
      assert(!/SECRET_INTERNAL_DETAIL|work_orders/.test(r.body), '오류 글이 새면 안 된다');
    });
    await ta('GET 만 받는다(POST 는 이 주소에 길이 없다)', async () => {
      const r = await new Promise((resolve, reject) => {
        const rq = http.request({ host: '127.0.0.1', port, path: U('?advertiser_id=' + GOOD_ID), method: 'POST', headers: H }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
        rq.on('error', reject); rq.end();
      });
      assert([404, 405].includes(r), 'POST → ' + r);
    });
  } finally {
    if (savedKey === undefined) delete process.env.ORDER_INTAKE_KEY; else process.env.ORDER_INTAKE_KEY = savedKey;
    await new Promise(r => server.close(r));
  }

  /* ═══ T9 마운트 ═══ */
  await ta('T9 app.js — 허브 라우터 마운트가 한 줄이고 주문 라우터(/api/order)보다 앞이다', () => {
    const app = S('src/app.js');
    const hub = [...app.matchAll(/app\.use\(\s*'\/api\/hub'[^)]*routes\/hubSummary\.routes'\s*\)/g)];
    assert.strictEqual(hub.length, 1, '허브 마운트는 정확히 한 줄');
    const order = app.search(/app\.use\(\s*'\/api\/order'\s*,\s*orderRoutes/);
    assert(order > 0, '주문 라우터 마운트를 찾지 못했다');
    assert(hub[0].index < order, '허브 마운트가 주문 라우터보다 앞이어야 한다');
    const lines = app.split('\n').filter(l => /hubSummary/.test(l));
    assert.strictEqual(lines.length, 1, 'app.js 에서 hubSummary 를 언급하는 줄은 하나');
  });
  await ta('T9 허브 라우터는 읽기 전용 미리보기(READ_ONLY_MODE)가 막지 않는 GET 하나뿐', () => {
    const src = S('src/routes/hubSummary.routes.js');
    const verbs = [...src.matchAll(/router\.(get|post|put|patch|delete|all|use)\(/g)].map(m => m[1]);
    assert(verbs.includes('get'));
    assert(!verbs.some(v => ['post', 'put', 'patch', 'delete', 'all'].includes(v)), '쓰기 메서드가 있다: ' + verbs);
  });

  /* ═══ T3 읽기 전용 · 바깥 호출 0 — 원문 ═══ */
  const FILES = ['src/routes/hubSummary.routes.js', 'src/services/hubSummary.service.js'];
  for (const f of FILES) {
    await ta('T3 ' + f + ' — 쓰기 SQL · ensure…/touch… 호출 · 바깥 호출 · 통째 SELECT 가 없다', () => {
      const src = S(f);
      const bad = [
        [/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|CREATE|GRANT|REVOKE|MERGE|UPSERT)\b/, '쓰기·구조 SQL 낱말'],
        [/\bON\s+CONFLICT\b/i, 'ON CONFLICT'], [/\bRETURNING\b/i, 'RETURNING'], [/\bFOR\s+UPDATE\b/i, 'FOR UPDATE'],
        [/\bensure[A-Z]/, 'ensure… 호출'], [/\btouch[A-Z]/, 'touch… 호출'],
        [/\bpool\.connect\b|\.connect\(\)/, '트랜잭션 연결'], [/\bBEGIN\b|\bCOMMIT\b|\bROLLBACK\b/, '트랜잭션 낱말'],
        [/\bfetch\(|\baxios\b|googleapis|require\('https?'\)|node-fetch|\bXMLHttpRequest\b/, '바깥 호출'],
        [/SELECT\s+\*|\b[a-z_]+\.\*/i, '통째 SELECT(칸을 하나씩 적는다)'],
      ];
      for (const [re, what] of bad) assert(!re.test(src), f + ' 에 ' + what + ': ' + (src.match(re) || [])[0]);
    });
  }

  console.log(`\n  ${pass} passed, ${fail} failed\n`);
  if (fail) process.exit(1);
})();
