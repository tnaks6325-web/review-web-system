/**
 * sampleCacheSpeed.test.js — 결정 565: AI 판별 예시사진을 **아무도 기다리지 않게** 하는 저장(캐시) 규칙.
 *
 *  ① 없는 예시는 동시에 받는다(순서·key·빠지는 규칙은 차례로 받던 때와 같다 = sampleSig 불변)
 *  ② 주소 하나는 한 번에 한 번만 받는다
 *  ③ TTL 지난 것은 바로 주고 뒤에서 새로 받는다 · 새로 못 받으면 지운다
 *  ④ 받는 사이에 목록에서 지운 것은 되살리지 않는다
 *  ⑤ 서버가 켜진 뒤 미리 받는다(묶음별로 · 실패해도 무해)
 *
 * 실제로 기다리지 않는다 — 내려받기는 시험이 손으로 끝내고, 시각은 Date.now 를 바꿔 흘린다.
 * 실행: node tests/sampleCacheSpeed.test.js
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

let n = 0;
const failed = [];
const ok = (name, cond) => { if (cond) { n++; console.log('  ✓ ' + name); } else { failed.push(name); console.log('  ✗ ' + name); } };

const unhandled = [];
process.on('unhandledRejection', (e) => { unhandled.push(e); });

/* ── 시각 ── */
let NOW = Date.parse('2027-01-01T00:00:00Z');
Date.now = () => NOW;
const MIN = 60 * 1000;
const TTL = 30 * MIN;

/* ── 드라이브: 내려받기를 시험이 손으로 끝낸다 ── */
const pending = [];   // { id, done(ver), fail() }
const started = [];   // 받기를 시작한 번호
const drivePath = require.resolve('../src/services/drive.service');
require.cache[drivePath] = {
  id: drivePath, filename: drivePath, loaded: true, exports: {
    downloadFile: (id) => new Promise((resolve, reject) => {
      started.push(id);
      pending.push({
        id,
        done: (ver = 'v1') => resolve({ buffer: Buffer.from(ver + ':' + id), mimeType: 'image/png', name: id }),
        fail: () => reject(new Error('drive down')),
      });
    }),
  },
};

const { logger } = require('../src/utils/logger');
const infos = [];
const warns = [];
let warnThrows = false;
logger.info = (m) => { infos.push(String(m)); };
logger.warn = (m) => { if (warnThrows) throw new Error('logger boom'); warns.push(String(m)); };

const RI = require('../src/services/reviewInspect.service');
const AL = require('../src/services/imageAllowlist.service');

const flush = async () => { for (let i = 0; i < 40; i++) await new Promise(r => setImmediate(r)); };
const take = (id) => {
  const i = pending.findIndex(p => p.id === id);
  if (i < 0) return { done() {}, fail() {} };   // 안 받고 있으면 시험은 ok() 에서 드러난다
  return pending.splice(i, 1)[0];
};
/* 약속이 끝날 때까지 남은 받기를 모두 성공시킨다 */
async function drain(p, ver) {
  let done = false, value, error;
  p.then(v => { done = true; value = v; }, e => { done = true; error = e; });
  for (let i = 0; i < 100 && !done; i++) { await flush(); pending.splice(0).forEach(x => x.done(ver)); }
  if (error) throw error;
  assert.ok(done, '끝나지 않는 약속');
  return value;
}
/* 받기를 건드리지 않고, 지금 이미 끝났는지 본다 */
async function settledNow(p) {
  let done = false, value;
  p.then(v => { done = true; value = v; }, () => { done = true; });
  await flush();
  return { done, value };
}

let seq = 0;
const ID = () => 'S'.repeat(20) + String(++seq).padStart(6, '0');
const url = (id) => `https://api.example.com/api/drive/image/${id}`;
const hash = (u) => crypto.createHash('sha1').update(u).digest('hex').slice(0, 8);
const dataOf = (id, ver = 'v1') => Buffer.from(ver + ':' + id).toString('base64');

const settings = {};
let dbThrowsFor = null;
const settingsPool = { query: async (sql, params) => {
  if (dbThrowsFor && params[0] && [].concat(params[0]).some(k => dbThrowsFor.test(k))) throw new Error('db down');
  if (/key = ANY/.test(sql)) return { rows: params[0].filter(k => settings[k]).map(k => ({ key: k, value: settings[k] })) };
  if (/SELECT value FROM app_settings/.test(sql)) return { rows: settings[params[0]] ? [{ value: settings[params[0]] }] : [] };
  if (/INSERT INTO app_settings/.test(sql)) { settings[params[0]] = params[1]; return { rows: [] }; }
  return { rows: [] };
} };
const refused = new Set();
const allowPool = { query: async (_sql, params) => ({ rows: [{ private: refused.has(params[0]), allowed: true }] }) };

const put = (key, ids) => { settings[key] = JSON.stringify(ids.map(url)); };
const CONFIRM = 'route_sample_purchase_confirm';
const CONFIRM_PC = 'route_sample_purchase_confirm_pc';
const CAPTURE = 'route_sample_order_capture';
async function reset() {
  await flush();
  pending.splice(0).forEach(x => x.done());
  await flush();
  for (const k of Object.keys(settings)) delete settings[k];
  started.length = 0; warns.length = 0; infos.length = 0; refused.clear();
  dbThrowsFor = null; warnThrows = false;
  NOW += 24 * 60 * MIN;
  AL.__resetCacheForTest();
}
const load = () => RI.loadRouteSamples();
const datas = (r) => (r || []).map(s => s.data).join('|');

(async () => {
  RI.__setPoolForTest(settingsPool);
  AL.__setPoolForTest(allowPool);

  console.log('\n1) 동시에 받기 — 결과는 차례로 받던 때와 같다');
  await reset();
  {
    const [a, b, c, d] = [ID(), ID(), ID(), ID()];
    put(CAPTURE, [a, b]); put(CONFIRM, [c]); put(CONFIRM_PC, [d]);
    const p = load();
    await flush();
    ok('★ 한 장이 끝나기 전에 네 장 모두 받기 시작한다', pending.length === 4);
    for (const id of [d, c]) { take(id).done(); await flush(); }
    take(b).fail(); await flush(); take(a).done();
    const r = await drain(p);
    const expect = [['route_order_capture', a], ['route_purchase_confirm', c], ['route_purchase_confirm_pc', d]];
    ok('★★ 거꾸로 끝나고 하나가 실패해도 순서 = 슬롯 순 · 주소 순, 실패한 것만 빠진다',
      datas(r) === expect.map(([, id]) => dataOf(id)).join('|'));
    ok('★★ key 는 종전 그대로(슬롯key#주소해시) — sampleSig 불변',
      r.map(s => s.key).join('|') === expect.map(([k, id]) => k + '#' + hash(url(id))).join('|'));
    started.length = 0;
    const again = await drain(load());
    ok('★ 실패한 것은 기억하지 않는다 — 다음 호출이 그것만 다시 받는다', started.join() === b && again.length === 4);
  }

  console.log('\n2) 주소 하나는 한 번에 한 번만');
  await reset();
  {
    const [a, b] = [ID(), ID()];
    put(CAPTURE, [a, b]);
    const p1 = load(), p2 = load();
    await flush();
    ok('★★ 동시에 두 번 불러도 사진마다 받기는 1번', started.filter(x => x === a).length === 1 && started.filter(x => x === b).length === 1);
    const [r1, r2] = await drain(Promise.all([p1, p2]));
    ok('★ 두 호출이 같은 결과를 받는다', datas(r1) === datas(r2) && r1.length === 2);
  }

  console.log('\n3) TTL 지난 것 — 바로 주고 뒤에서 새로 받는다');
  await reset();
  {
    const a = ID();
    put(CONFIRM, [a]);
    await drain(load());
    started.length = 0;
    NOW += TTL + 1;
    const p1 = load(), p2 = load();
    const s1 = await settledNow(p1), s2 = await settledNow(p2);
    ok('★★ 새로 받기가 끝나기 전에 옛것으로 답한다', s1.done && s2.done && datas(s1.value) === dataOf(a));
    ok('★ 새로 받기는 주소당 1번', started.length === 1);
    NOW += 20 * MIN;                       // 받는 데 20분 걸렸다고 치고
    take(a).done('v2');
    await drain(Promise.all([p1, p2]));
    await flush();
    started.length = 0;
    NOW += TTL - 1;                        // 끝난 시각에서 TTL 이 안 됐다
    const p3 = load(); const s3 = await settledNow(p3);
    ok('★★ 새로 받은 뒤에는 새 것을 준다', s3.done && datas(s3.value) === dataOf(a, 'v2'));
    ok('★ 저장 시각 = 받기가 끝난 시각(시작 시각이 아니다)', started.length === 0);
    await drain(p3);
  }

  console.log('\n4) 새로 받기가 빈손이면 지운다');
  await reset();
  {
    const [a, b] = [ID(), ID()];
    put(CAPTURE, [a, b]);
    await drain(load());
    refused.add(a);                        // 그 사이에 거절 목록에 올랐다
    NOW += TTL + 1;
    const p = load(); await settledNow(p);
    pending.splice(0).forEach(x => x.done());
    await drain(p);
    await flush();
    started.length = 0;
    const r = await drain(load());
    ok('★★ 허용 목록이 거절하면 다음 호출부터 빠진다(옛것을 계속 쓰지 않는다)', datas(r) === dataOf(b));
    ok('★ 거절한 번호는 드라이브를 읽지 않는다', !started.includes(a));
    ok('★ 이후에도 계속 빠진다', datas(await drain(load())) === dataOf(b));
  }
  await reset();
  {
    const a = ID();
    put(CONFIRM, [a]);
    await drain(load());
    NOW += TTL + 1;
    const p = load(); await settledNow(p);
    take(a).fail();                        // 지워진 파일
    await drain(p);
    await flush();
    started.length = 0;
    const p2 = load(); const s2 = await settledNow(p2);
    ok('★★ 새로 받기가 실패하면 지운다 — 다음 호출은 옛것 없이 다시 받아 본다', !s2.done && started.join() === a);
    take(a).fail();
    ok('★ 또 실패하면 그 예시만 빠진다', (await drain(p2)).length === 0);
  }
  await reset();
  {
    const a = ID();
    put(CONFIRM, [a]);
    await drain(load());
    NOW += TTL + 1;
    unhandled.length = 0;
    const p = load(); await settledNow(p);
    warnThrows = true;                     // 내려받기 실패 + 그 기록까지 던진다
    take(a).fail();
    await flush(); await flush();
    warnThrows = false;
    await drain(p).catch(() => {});
    ok('★★ 뒤에서 새로 받다 던져도 unhandledRejection 이 없다', unhandled.length === 0);
    started.length = 0;
    const p2 = load(); const s2 = await settledNow(p2);
    ok('★ 던진 뒤에도 다시 받아 본다(받는 중 표시가 남지 않는다)', !s2.done && started.join() === a);
    await drain(p2);
  }

  console.log('\n5) 받는 사이에 목록에서 지우면 되살리지 않는다');
  await reset();
  {
    const a = ID();
    put(CONFIRM, [a]);
    const p = load(); await flush();
    await RI.saveRouteSample({ key: 'purchase_confirm', mode: 'remove', index: 0 });
    take(a).done();
    await drain(p);
    put(CONFIRM, [a]);
    started.length = 0;
    await drain(load());
    ok('★★ 지운 뒤에 끝난 첫 받기는 저장에 넣지 않는다', started.join() === a);
  }
  await reset();
  {
    const a = ID();
    put(CONFIRM, [a]);
    const p1 = load(); await flush();
    const old = take(a);
    await RI.saveRouteSample({ key: 'purchase_confirm', mode: 'remove', index: 0 });
    put(CONFIRM, [a]);
    const p2 = load(); await flush();
    ok('★ 지운 뒤의 호출은 옛 받기에 얹히지 않고 새로 받는다', pending.length === 1);
    take(a).done('v2'); await flush();
    old.done('v1');
    await drain(Promise.all([p1, p2]));
    await flush();
    ok('★★ 늦게 끝난 옛 받기가 새 것을 덮지 않는다', datas(await drain(load())) === dataOf(a, 'v2'));
  }

  console.log('\n6) 멈춘 내려받기 — 다 같이 계속 기다리지 않는다');
  await reset();
  {
    const a = ID();
    put(CONFIRM, [a]);
    const real = global.setTimeout;
    const deadlines = [];
    global.setTimeout = (fn, ms, ...rest) => {
      if (ms === 60 * 1000) { deadlines.push(fn); return real(() => {}, 0); }
      return real(fn, ms, ...rest);
    };
    const p = load(); await flush();
    global.setTimeout = real;
    deadlines.forEach(fn => fn());
    const s = await settledNow(p);
    ok('★★ 60초가 지나면 그 예시만 빼고 답한다', deadlines.length === 1 && s.done && s.value.length === 0);
    const stuck = take(a);
    started.length = 0;
    const p2 = load(); await flush();
    ok('★ 다음 호출은 새로 받아 본다', started.join() === a);
    stuck.done('late');
    await drain(p2, 'v2');
    await drain(p);
  }

  console.log('\n7) 서버가 켜진 뒤 미리 받기');
  await reset();
  const warm = typeof RI.warmSampleCache === 'function' ? RI.warmSampleCache : null;
  ok('warmSampleCache 가 있다', !!warm);
  {
    const [r, c, a] = [ID(), ID(), ID()];
    put('review_inspect_sample_naver_mo', [r]); put('cash_receipt_sample_naver', [c]); put(CAPTURE, [a]);
    const p = warm ? warm() : Promise.resolve();
    await flush();
    ok('★ 한꺼번에 다 받지 않는다 — 리뷰 묶음부터', started.join() === r);
    take(r).done(); await flush();
    ok('★ 다음은 현금영수증', started.join() === [r, c].join());
    await drain(p);
    ok('세 묶음 모두 받는다', started.join() === [r, c, a].join());
    const lines = infos.filter(m => /미리 받기/.test(m));
    ok('★ 기록 한 줄(장수·ms, 주소 없음)',
      lines.length === 1 && /3장/.test(lines[0]) && /\d+ms/.test(lines[0]) && !/https?:|SSSS/.test(lines[0]));
    started.length = 0;
    await drain(RI.loadSamplesFor('naver'));
    await drain(RI.loadReceiptSamplesFor('naver'));
    await drain(load());
    await drain(RI.loadOrderExtractionSamples());
    ok('★★ 미리 받은 뒤에는 아무 호출도 내려받지 않는다', started.length === 0);
  }
  await reset();
  {
    const a = ID();
    put(CAPTURE, [a]);
    dbThrowsFor = /^review_inspect_sample_/;
    let threw = false;
    try { if (warm) await drain(warm()); } catch (_) { threw = true; }
    ok('★★ 미리 받기 실패는 던지지 않고, 다른 묶음은 계속 받는다', !!warm && !threw && started.join() === a);
    dbThrowsFor = /./;
    try { if (warm) await drain(warm()); } catch (_) { threw = true; }
    ok('★ 전부 실패해도 던지지 않는다', !!warm && !threw);
  }
  await reset();
  {
    put(CAPTURE, [ID()]);
    const svcPath = require.resolve('../src/services/reviewInspect.service');
    const saved = require.cache[svcPath];
    delete require.cache[svcPath];
    process.env.REVIEW_INSPECT_SAMPLES = '0';
    const off = require('../src/services/reviewInspect.service');
    delete process.env.REVIEW_INSPECT_SAMPLES;
    off.__setPoolForTest(settingsPool);
    if (off.warmSampleCache) await drain(off.warmSampleCache());
    ok('★ REVIEW_INSPECT_SAMPLES=0 이면 미리 받기도 하지 않는다(기록도 남기지 않는다)',
      !!off.warmSampleCache && started.length === 0 && !infos.some(m => /미리 받기/.test(m)));
    require.cache[svcPath] = saved;
  }
  {
    const index = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
    const at = index.indexOf('warmSampleCache(');
    ok('★ listen 뒤에 한 번, 시험 환경 밖에서, 기다리지 않고 부른다',
      at > index.indexOf('app.listen(') && (index.match(/warmSampleCache\(/g) || []).length === 1
      && /NODE_ENV !== 'test'[\s\S]{0,200}warmSampleCache\(\)\s*\.catch/.test(index)
      && !/await[^\n]*warmSampleCache/.test(index));
  }

  ok('전체에서 unhandledRejection 0', unhandled.length === 0);
  RI.__setPoolForTest(null); AL.__setPoolForTest(null);
  console.log(`\n${n} passed, ${failed.length} failed`);
  assert.strictEqual(failed.length, 0, '실패: ' + failed.join(' / '));
})().catch(e => { console.error(e); process.exit(1); });

/* 끝까지 못 가고 조용히 끝나는 것을 성공으로 보지 않는다 */
let finished = false;
process.on('beforeExit', () => { if (!finished && n + failed.length < 20) process.exitCode = 1; });
