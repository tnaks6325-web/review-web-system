'use strict';
/**
 * serverSpeedWatch.test.js — 느린 서버 자리 감시 회귀가드 (결정 572)
 *   실행: node tests/serverSpeedWatch.test.js
 *   가짜 시계 · 가짜 풀(상태 줄은 PGlite 실제 SQL) · 가짜 문자 공급자. 실제 발송·운영 접속 0.
 */
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const svc = require('../src/services/serverSpeedWatch.service');
const { STEP_LABELS, CATEGORY_PHRASES, SOURCE_PHRASES } = require('../src/services/errorLog.service');

const SERVER = path.join(__dirname, '..');
const NUMBER = '010-0000-9999';
const DIGITS = '01000009999';
const PROD = { RAILWAY_ENVIRONMENT_NAME: 'production', SLOW_SERVER_ALERT_PHONE: NUMBER };
const NOON = Date.parse('2027-01-02T03:00:00Z');        // KST 12:00
const MIN = 60_000, HOUR = 3600_000;
const TEXT = {
  slow: (x) => `[리뷰웹] 서버가 평소보다 느립니다(조회 한 번 ${x}ms, 평소 3ms 안팎). 사람이 몰리면 화면이 멈출 수 있어요. 클로드에게 "리뷰웹 서버 다시 배포해"라고 말해 주세요.`,
  blocked: '[리뷰웹] 서버가 데이터베이스와 5분째 제대로 통신하지 못합니다. 화면이 안 열릴 수 있어요. 클로드에게 "리뷰웹 서버 확인해"라고 말해 주세요.',
  recovery: '[리뷰웹] 서버 속도가 정상으로 돌아왔습니다. 하실 일은 없습니다.',
};
const FIRST = 29;   // 30초 간격: 20번째(10분)부터 창에 담고 29번째에 10표본이 찬다

let db;
const everything = [];   // 모든 로그·이상로그 — 번호가 새지 않았는지 마지막에 본다

function fakeClock(start) {
  let t = start, seq = 0;
  const timers = new Map();
  return {
    now: () => t, mono: () => t,
    setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { at: t + ms, fn }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        let next = null;
        for (const e of timers) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
        if (!next) break;
        timers.delete(next[0]); t = Math.max(t, next[1].at); next[1].fn();
      }
      t = Math.max(t, end);
    },
    jump(to) { t = to; },
  };
}

/* mode: latency(ms 또는 SELECT 1 순번→ms 함수) · borrow/query: 'ok'|'hang'|'error' · state: 'ok'|'error' */
function fakePool(clock, mode) {
  const p = { connects: 0, releases: [], hanging: 0, selects: 0, beforeWrite: null, held: [] };
  const never = () => { p.hanging++; return new Promise(() => {}); };
  p.connect = () => {
    p.connects++;
    if (mode.borrow === 'throw') throw new Error('boom');
    if (mode.borrow === 'error') return Promise.reject(new Error('timeout exceeded when trying to connect'));
    const client = {
      release: (destroy) => p.releases.push(destroy === true ? 'destroyed' : 'returned'),
      query: async (sql, params) => {
        if (/^SELECT 1$/.test(sql)) {
          if (mode.query === 'hang') return never();
          if (mode.query === 'error') throw new Error('Connection terminated');
          const ms = typeof mode.latency === 'function' ? mode.latency(p.selects) : mode.latency;
          p.selects++;
          clock.advance(ms);
          return { rows: [{}] };
        }
        if (mode.state === 'error') throw new Error('ECONNREFUSED');
        if (p.beforeWrite && /^\s*(INSERT|UPDATE)/.test(sql)) await p.beforeWrite();
        const r = await db.query(sql, params || []);
        if (p.afterRead && /^SELECT value/.test(sql)) await p.afterRead();
        return { rows: r.rows };
      },
    };
    if (mode.borrow === 'hang') { p.hanging++; return new Promise((res) => p.held.push(() => res(client))); }
    return Promise.resolve(client);
  };
  return p;
}

function setup({ env = PROD, clock = fakeClock(NOON), latency = 3 } = {}) {
  const mode = { latency, borrow: 'ok', query: 'ok', state: 'ok' };
  const pool = fakePool(clock, mode);
  const logs = [], records = [];
  const sms = { calls: [], results: [] };
  const push = (level) => (m) => { logs.push(`${level} ${m}`); everything.push(m); };
  const watcher = svc.createWatcher({
    env, pool, clock,
    logger: { info: push('info'), warn: push('warn'), error: push('error'), debug: push('debug') },
    logAbnormal: async (p) => { records.push(p); everything.push(JSON.stringify(p)); },
    sendSms: async (m) => {
      sms.calls.push(m);
      const r = sms.results.shift() || 'ok';
      if (r === 'ok') return { accepted: true, statusCode: '2000' };
      if (r === 'reject') return { accepted: false, statusCode: '3040', reason: `bad to ${DIGITS}` };
      if (r === 'empty') return { accepted: false, statusCode: '', reason: 'SOLAPI_EMPTY_RESULT' };
      if (r === 'http') { const e = new Error(`SOLAPI_HTTP_400:${NUMBER}`); e.status = 400; e.code = `bad ${DIGITS}`; throw e; }
      if (r === 'timeout') { const e = new Error(`SOLAPI_REQUEST_TIMEOUT ${DIGITS}`); e.code = 'SOLAPI_REQUEST_TIMEOUT'; throw e; }
      throw new Error(`unknown ${r}`);
    },
  });
  async function tick() {
    clock.advance(30_000);
    let done = false;
    const running = watcher.tick().then(() => { done = true; });
    for (let spins = 0; !done; spins++) {
      await new Promise((r) => setImmediate(r));
      if (!done && pool.hanging > 0) { pool.hanging = 0; clock.advance(11_000); }
      assert.ok(spins < 5000, '점검이 끝나지 않는다');
    }
    await running;
  }
  const ticks = async (n) => { for (let i = 0; i < n; i++) await tick(); };
  return { watcher, clock, pool, mode, logs, records, sms, tick, ticks };
}

const reset = () => db.query('DELETE FROM app_settings');
const state = async () => {
  const { rows } = await db.query('SELECT value FROM app_settings WHERE key = $1', [svc.STATE_KEY]);
  return rows.length ? JSON.parse(rows[0].value) : null;
};
const seed = (v) => db.query('INSERT INTO app_settings (key, value) VALUES ($1, $2)', [svc.STATE_KEY, JSON.stringify(v)]);
const kinds = (s) => s.sms.calls.map((c) => (c.text === TEXT.blocked ? 'blocked' : c.text === TEXT.recovery ? 'recovery' : /느립니다/.test(c.text) ? 'slow' : '?'));

const tests = [];
const t = (name, fn) => tests.push([name, fn]);

t('문구 3종 — 글자 그대로 · 제목 · 받는 번호', async () => {
  const s = setup({ latency: 20 });
  await s.ticks(FIRST);
  s.mode.query = 'error';
  await s.ticks(8);
  s.mode.query = 'ok'; s.mode.latency = 3;
  await s.ticks(8);
  assert.deepEqual(s.sms.calls.map((c) => c.text), [TEXT.slow(20), TEXT.blocked, TEXT.recovery]);
  assert.ok(s.sms.calls.every((c) => c.subject === '리뷰웹 서버 알림' && c.to === DIGITS));
});

t('처음 10분은 판정하지 않는다 — 29번째 점검에서 첫 문자', async () => {
  const s = setup({ latency: 20 });
  await s.ticks(FIRST - 1);
  assert.equal(s.sms.calls.length, 0);
  assert.equal(await state(), null);
  await s.tick();
  assert.deepEqual(kinds(s), ['slow']);
});

t('평소의 몰림(10번 중 3번 느림)은 아무것도 보내지 않는다 · 7번도 아니고 8번부터', async () => {
  for (const [slowOf10, expected] of [[3, 0], [7, 0], [8, 1]]) {
    await reset();
    const s = setup({ latency: (i) => (Math.floor(i / 3) % 10 < slowOf10 ? 40 : 3) });
    await s.ticks(FIRST + 20);
    assert.equal(s.sms.calls.length, expected, `${slowOf10}/10`);
  }
});

t('기준값: 기본 15ms 는 느림 · 14ms 는 아님 · SLOW_SERVER_DB_MS 로 바꾼다', async () => {
  for (const [env, latency, expected] of [[PROD, 15, 1], [PROD, 14, 0], [{ ...PROD, SLOW_SERVER_DB_MS: '40' }, 30, 0], [{ ...PROD, SLOW_SERVER_DB_MS: '40' }, 40, 1]]) {
    await reset();
    const s = setup({ env, latency });
    await s.ticks(FIRST);
    assert.equal(s.sms.calls.length, expected, `${latency}ms`);
  }
});

t('표본은 SELECT 1 세 번 중 가장 빠른 값', async () => {
  const s = setup({ latency: (i) => (i % 3 === 1 ? 3 : 50) });
  await s.ticks(FIRST);
  assert.equal(s.pool.selects, FIRST * 3);
  assert.equal(s.sms.calls.length, 0);
});

t('답이 없는 조회 = 막힘 · 연결은 버린다 · 상태 저장이 되면 막힘 문자', async () => {
  const s = setup();
  s.mode.query = 'hang';
  await s.ticks(FIRST);
  assert.deepEqual(kinds(s), ['blocked']);
  assert.equal(s.pool.releases.filter((r) => r === 'destroyed').length, FIRST);
  assert.equal((await state()).kind, 'blocked');
});

t('조회 오류도 막힘', async () => {
  const s = setup();
  s.mode.query = 'error';
  await s.ticks(FIRST);
  assert.deepEqual(kinds(s), ['blocked']);
});

t('빌리기 3초 초과 = 막힘 · 답 없는 풀에 줄을 쌓지 않는다 · 늦게 온 연결은 돌려준다', async () => {
  const s = setup();
  s.mode.borrow = 'hang';
  await s.ticks(FIRST);
  assert.equal(s.pool.connects, 1);
  assert.deepEqual(kinds(s), ['blocked']);
  s.pool.held.forEach((give) => give());
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(s.pool.releases, ['returned']);
});

t('두 점검이 겹치지 않는다', async () => {
  const s = setup();
  const a = s.watcher.tick(), b = s.watcher.tick();
  await Promise.all([a, b]);
  assert.equal(s.pool.connects, 1);
});

t('풀이 그 자리에서 던져도 점검은 던지지 않는다', async () => {
  const s = setup();
  s.mode.borrow = 'throw';
  await s.ticks(FIRST);
  assert.deepEqual(kinds(s), ['blocked']);
});

/** 두 감시가 상태를 둘 다 읽은 뒤에야 쓰게 한다 — 선점이 조건부가 아니면 둘 다 보낸다. */
async function race(prepare) {
  const clock = fakeClock(NOON);
  const a = setup({ clock, latency: 20 }), b = setup({ clock, latency: 20 });
  // 시계는 둘이 함께 쓴다 — 한 주기에 한 번만 민다.
  for (let i = 0; i < FIRST - 1; i++) { clock.advance(30_000); await a.watcher.tick(); await b.watcher.tick(); }
  assert.equal(a.sms.calls.length + b.sms.calls.length, 0, '겨루기 전에는 아무도 안 보냈다');
  assert.equal(await state(), null);
  await prepare(clock);
  let reads = 0, open;
  const gate = new Promise((r) => { open = r; });
  const afterRead = async () => { if (++reads === 2) open(); await gate; };
  a.pool.afterRead = afterRead; b.pool.afterRead = afterRead;
  clock.advance(30_000);
  await Promise.all([a.watcher.tick(), b.watcher.tick()]);
  assert.equal(reads, 2);
  return [a, b];
}

t('두 프로세스 동시 — 상태 줄이 없을 때 문자 한 통', async () => {
  const [a, b] = await race(async () => {});
  assert.equal(a.sms.calls.length + b.sms.calls.length, 1);
  assert.equal(a.records.length + b.records.length, 1);
  assert.equal((await state()).sentToday, 1);
});

t('두 프로세스 동시 — 상태 줄이 있을 때도 문자 한 통', async () => {
  const [a, b] = await race((clock) => seed({ open: false, day: '2027-01-02', sentToday: 1, lastSentAt: new Date(clock.now() - HOUR).toISOString() }));
  assert.equal(a.sms.calls.length + b.sms.calls.length, 1);
  assert.equal((await state()).sentToday, 2);
});

t('계속 느리면 마지막 문자 6시간 뒤에 다시 · 이상로그는 열 때 한 번', async () => {
  const s = setup({ latency: 20 });
  await s.ticks(FIRST);
  const sentAt = Date.parse((await state()).lastSentAt);
  s.clock.jump(sentAt + 6 * HOUR - 61_000);
  await s.tick();
  assert.equal(s.sms.calls.length, 1);
  await s.ticks(2);
  assert.deepEqual(kinds(s), ['slow', 'slow']);
  assert.equal(s.records.length, 1);
});

t('느림 → 막힘은 한 번만 · 다시 느림·막힘을 오가도 더 보내지 않는다', async () => {
  const s = setup({ latency: 20 });
  await s.ticks(FIRST);
  s.mode.query = 'error'; await s.ticks(15);
  s.mode.query = 'ok'; await s.ticks(15);
  s.mode.query = 'error'; await s.ticks(15);
  assert.deepEqual(kinds(s), ['slow', 'blocked']);
});

t('정상이 되면 닫고 회복 문자 · 애매한 값(12ms)에서는 아무 일도 없다', async () => {
  const s = setup({ latency: 20 });
  await s.ticks(FIRST);
  s.mode.latency = 12; await s.ticks(30);
  assert.equal(s.sms.calls.length, 1);
  assert.equal((await state()).open, true);
  s.mode.latency = (i) => (Math.floor(i / 3) % 10 < 7 ? 9 : 12); await s.ticks(30);
  assert.equal(s.sms.calls.length, 1, '10 중 7은 회복이 아니다');
  s.mode.latency = 9; await s.ticks(12);
  assert.deepEqual(kinds(s), ['slow', 'recovery']);
  assert.equal((await state()).open, false);
  await s.ticks(20);
  assert.equal(s.sms.calls.length, 2);
});

t('다시 배포해 고쳐지면 새 프로세스가 10 + 5분 뒤 회복 문자', async () => {
  await seed({ open: true, kind: 'slow', since: new Date(NOON - HOUR).toISOString(), lastSentAt: new Date(NOON - HOUR).toISOString(), day: '2027-01-02', sentToday: 1 });
  const s = setup();
  await s.ticks(FIRST - 1);
  assert.equal(s.sms.calls.length, 0);
  await s.tick();
  assert.deepEqual(kinds(s), ['recovery']);
});

t('하루 3건 — 4번째는 보내지 않고 상태만 바꾸고 로그에 적는다', async () => {
  await seed({ open: true, kind: 'slow', lastSentAt: new Date(NOON - HOUR).toISOString(), day: '2027-01-02', sentToday: 3 });
  const s = setup();
  await s.ticks(FIRST);
  assert.equal(s.sms.calls.length, 0);
  assert.equal((await state()).open, false);
  assert.equal((await state()).sentToday, 3);
  assert.ok(s.logs.some((l) => /3건을 다 써서/.test(l)));
  s.mode.latency = 20; await s.ticks(15);
  assert.equal(s.sms.calls.length, 0);
  assert.equal((await state()).open, true);
  assert.equal(s.records.length, 1, '문자가 막혀도 열린 알림은 이상로그에 남는다');
});

t('한국 날짜가 바뀌면 상한이 풀린다(자정 KST)', async () => {
  const start = Date.parse('2027-01-02T14:40:00Z');   // KST 23:40
  await seed({ open: true, kind: 'slow', lastSentAt: new Date(start - 7 * HOUR).toISOString(), day: '2027-01-02', sentToday: 3 });
  const s = setup({ clock: fakeClock(start), latency: 20 });
  await s.ticks(FIRST);                               // KST 23:54
  assert.equal(s.sms.calls.length, 0);
  assert.equal(s.logs.filter((l) => /3건을 다 써서/.test(l)).length, 1);
  await s.ticks(15);                                  // KST 00:02
  assert.deepEqual(kinds(s), ['slow']);
  assert.equal((await state()).day, '2027-01-03');
  assert.equal((await state()).sentToday, 1);
});

t('공급자가 확실히 거절 → 30분 뒤에 다시(그 전엔 안 함) · 건수는 센다', async () => {
  for (const how of ['reject', 'http']) {
    await reset();
    const s = setup({ latency: 20 });
    s.sms.results.push(how);
    await s.ticks(FIRST);
    await s.ticks(58);                                // 29분 남짓
    assert.equal(s.sms.calls.length, 1, how);
    await s.ticks(4);
    assert.equal(s.sms.calls.length, 2, how);
    assert.equal((await state()).sentToday, 2, how);
    assert.equal((await state()).retry, null, how);
  }
});

t('회복 문자가 거절돼도 30분 뒤 다시', async () => {
  const s = setup({ latency: 20 });
  s.sms.results.push('ok', 'reject');
  await s.ticks(FIRST);
  s.mode.latency = 3;
  await s.ticks(80);
  assert.deepEqual(kinds(s), ['slow', 'recovery', 'recovery']);
});

t('결과를 모르면 다시 보내지 않는다(시간 초과 · 빈 응답)', async () => {
  for (const how of ['timeout', 'empty']) {
    await reset();
    const s = setup({ latency: 20 });
    s.sms.results.push(how);
    await s.ticks(FIRST + 130);
    assert.equal(s.sms.calls.length, 1, how);
  }
});

t('DB 에 저장할 수 없으면 프로세스당 6시간에 한 통', async () => {
  const s = setup();
  s.mode.borrow = 'error';
  await s.ticks(FIRST + 60);
  assert.deepEqual(kinds(s), ['blocked']);
  s.clock.advance(6 * HOUR);
  await s.tick();
  assert.deepEqual(kinds(s), ['blocked', 'blocked']);
});

t('DB 불통이 날마다 이어져도 하루 3건을 넘지 않는다', async () => {
  const s = setup({ clock: fakeClock(Date.parse('2027-01-01T15:00:00Z')) });   // KST 00:00
  s.mode.borrow = 'error';
  await s.ticks(FIRST);
  for (let i = 0; i < 3; i++) { s.clock.advance(6 * HOUR); await s.tick(); }
  assert.equal(s.sms.calls.length, 3);
});

t('DB 불통 중 거절되면 30분 뒤 다시', async () => {
  const s = setup();
  s.mode.borrow = 'error';
  s.sms.results.push('reject');
  await s.ticks(FIRST + 58);
  assert.equal(s.sms.calls.length, 1);
  await s.ticks(4);
  assert.equal(s.sms.calls.length, 2);
});

t('DB 가 돌아오면 보낸 것을 적어 넣는다 — 같은 문자를 또 안 보내고 회복 문자는 간다', async () => {
  const s = setup();
  s.mode.borrow = 'error';
  await s.ticks(FIRST);
  s.mode.borrow = 'ok'; s.mode.query = 'error';
  await s.ticks(3);
  assert.equal(s.sms.calls.length, 1);
  assert.equal((await state()).open, true);
  assert.equal((await state()).sentToday, 1);
  assert.equal(s.records.filter((r) => r.step === 'server_db_blocked').length, 1, '적어 넣을 때 한 번');
  s.mode.query = 'ok';
  await s.ticks(12);
  assert.deepEqual(kinds(s), ['blocked', 'recovery']);
});

t('운영이 아니거나 번호가 없거나 틀리면 — 문자 0 · 상태 줄 0 · 판정은 로그에만', async () => {
  for (const env of [
    {}, { SLOW_SERVER_ALERT_PHONE: NUMBER }, { ...PROD, RAILWAY_ENVIRONMENT_NAME: '' },
    { ...PROD, RAILWAY_ENVIRONMENT_NAME: 'review-web-system-pr-7' }, { ...PROD, RAILWAY_ENVIRONMENT_NAME: 'Production' },
    { RAILWAY_ENVIRONMENT_NAME: 'production' }, { ...PROD, SLOW_SERVER_ALERT_PHONE: '02-000-0000' },
    { ...PROD, SLOW_SERVER_ALERT_PHONE: '010-0000-9999, 010-0000-8888' },
  ]) {
    await reset();
    const s = setup({ env, latency: 20 });
    await s.ticks(FIRST + 5);
    assert.equal(s.watcher.sending, false);
    assert.equal(s.sms.calls.length, 0);
    assert.equal(await state(), null);
    assert.equal(s.logs.filter((l) => /판정 slow — 문자는 보내지 않습니다/.test(l)).length, 1);
  }
  assert.equal(svc.koreanMobile('010 0000 9999'), DIGITS);
});

t('SLOW_SERVER_WATCH=0 이면 타이머도 없다 · 켜지면 30초 타이머를 unref', async () => {
  const made = [];
  const setInterval = (fn, ms) => { const h = { ms, unrefed: false, unref() { this.unrefed = true; } }; made.push(h); return h; };
  const logs = [];
  const logger = { info: (m) => { logs.push(m); everything.push(m); }, warn() {} };
  assert.equal(svc.start({ env: { ...PROD, SLOW_SERVER_WATCH: '0' }, logger, setInterval, pool: {} }), null);
  assert.equal(made.length, 0);
  assert.ok(svc.start({ env: PROD, logger, setInterval, pool: {} }));
  assert.deepEqual(made.map((h) => [h.ms, h.unrefed]), [[30_000, true]]);
  assert.ok(logs.some((l) => /감시 시작 — 문자 켜짐/.test(l)));
});

t('첫 창에 한 줄 · 한 시간에 한 줄(중간·최대·막힘·표본)', async () => {
  const s = setup({ latency: (i) => (i === 3 * 5 || i === 3 * 5 + 1 || i === 3 * 5 + 2 ? 44 : 3) });
  await s.ticks(FIRST - 1);
  assert.equal(s.logs.filter((l) => /첫 판정 창/.test(l)).length, 0);
  await s.tick();
  assert.ok(s.logs.includes('info [ServerSpeed] 조회 1번 중간 3ms · 최대 3ms · 막힘 0 (표본 10) — 첫 판정 창'));
  await s.ticks(120);
  const hourly = s.logs.filter((l) => /\(표본 \d+\)$/.test(l));
  assert.equal(hourly.length, 1);
  assert.match(hourly[0], /^info \[ServerSpeed\] 조회 1번 중간 3ms · 최대 44ms · 막힘 0 \(표본 1(19|20)\)$/);
});

t('이상로그 값은 표가 받는 값 · 한국어 단계 이름 · 기록이 실패해도 문자는 간다', async () => {
  const s = setup({ latency: 20 });
  await s.ticks(FIRST);
  for (const r of s.records) {
    assert.ok(CATEGORY_PHRASES[r.category] && SOURCE_PHRASES[r.source]);
    assert.ok(/서버 속도 감시/.test(STEP_LABELS[r.step]));
  }
  assert.ok(STEP_LABELS.server_db_blocked);
  await reset();
  const sent = [];
  const clock = fakeClock(NOON);
  const mode = { latency: 20, borrow: 'ok', query: 'ok', state: 'ok' };
  const w = svc.createWatcher({
    env: PROD, clock, pool: fakePool(clock, mode), logger: { info() {}, warn() {} },
    logAbnormal: () => { throw new Error('log down'); },
    sendSms: async (m) => { sent.push(m); return { accepted: true, statusCode: '2000' }; },
  });
  for (let i = 0; i < FIRST; i++) { clock.advance(30_000); await w.tick(); }
  assert.equal(sent.length, 1);
});

t('10표본이 안 되면 판정 자체가 없다', async () => {
  const slow = { blocked: false, ms: 20 };
  assert.equal(svc.judge(Array(9).fill(slow), 15), null);
  assert.equal(svc.judge(Array(10).fill(slow), 15), 'slow');
});

t('문자를 보내는 중에는 다음 점검이 연결을 빌리지 않는다', async () => {
  let finish;
  const clock = fakeClock(NOON);
  const pool = fakePool(clock, { latency: 20, borrow: 'ok', query: 'ok', state: 'ok' });
  const w = svc.createWatcher({
    env: PROD, clock, pool, logger: { info() {}, warn() {} }, logAbnormal: async () => {},
    sendSms: () => new Promise((r) => { finish = r; }),
  });
  for (let i = 0; i < FIRST - 1; i++) { clock.advance(30_000); await w.tick(); }
  clock.advance(30_000);
  const first = w.tick();
  while (!finish) await new Promise((r) => setImmediate(r));
  const before = pool.connects;
  await w.tick();
  assert.equal(pool.connects, before);
  finish({ accepted: true, statusCode: '2000' });
  await first;
});

t('로그 쓰기가 던져도 점검은 던지지 않는다', async () => {
  const clock = fakeClock(NOON);
  const pool = fakePool(clock, { latency: 3, borrow: 'ok', query: 'ok', state: 'ok' });
  const w = svc.createWatcher({
    env: PROD, clock, pool, logger: { info() { throw new Error('log'); }, warn() {} },
    logAbnormal: async () => {}, sendSms: async () => ({ accepted: true }),
  });
  // 첫 창의 로그가 던진 주기 다음에도 판정은 이어진다(연결 = 표본 30 + 상태 1).
  for (let i = 0; i < FIRST + 1; i++) { clock.advance(30_000); await w.tick(); }
  assert.equal(pool.connects, FIRST + 2);
});

t('빌린 연결은 모두 돌려준다', async () => {
  const s = setup({ latency: 20 });
  await s.ticks(FIRST);
  assert.equal(s.pool.releases.length, s.pool.connects);
  assert.ok(s.pool.releases.every((r) => r === 'returned'));
});

t('막힘과 느림이 섞여 8번 = 느림 · 적는 숫자는 느린 값', async () => {
  let ms = 3;
  const s = setup({ latency: () => ms });
  await s.ticks(19);
  s.mode.query = 'error'; await s.ticks(7);
  s.mode.query = 'ok'; ms = 20; await s.tick();
  ms = 3; await s.ticks(2);
  assert.deepEqual(s.sms.calls.map((c) => c.text), [TEXT.slow(20)]);
});

t('상한을 넘긴 느림 → 막힘도 상태에는 남는다', async () => {
  await seed({ open: true, kind: 'slow', lastSentAt: new Date(NOON - HOUR).toISOString(), day: '2027-01-02', sentToday: 3 });
  const s = setup();
  s.mode.query = 'error';
  await s.ticks(FIRST);
  assert.equal(s.sms.calls.length, 0);
  assert.equal((await state()).kind, 'blocked');
});

t('저장 불통 중에는 느림 뒤에 막힘이 와도 6시간 안에는 더 보내지 않는다', async () => {
  const s = setup({ latency: 20 });
  s.mode.state = 'error';
  await s.ticks(FIRST);
  s.mode.query = 'error';
  await s.ticks(30);
  assert.deepEqual(kinds(s), ['slow']);
});

t('크론이 감시를 시작한다(실패해도 크론은 계속)', async () => {
  const cron = fs.readFileSync(path.join(SERVER, 'src/jobs/cron.js'), 'utf8');
  assert.match(cron, /try \{ require\('\.\.\/services\/serverSpeedWatch\.service'\)\.start\(\); \}\s*\n\s*catch/);
});

t('받는 번호는 어떤 로그·이상로그·상태 줄에도 없다', async () => {
  for (const how of ['reject', 'http', 'timeout', 'ok']) {
    await reset();
    const s = setup({ latency: 20 });
    s.sms.results.push(how);
    await s.ticks(FIRST);
    assert.ok(!JSON.stringify(await state()).includes(DIGITS));
  }
  const all = everything.join('\n');
  assert.ok(all.includes('거절됨') && all.includes('결과 모름'));
  for (const secret of [DIGITS, NUMBER, '00009999']) assert.ok(!all.includes(secret), '번호가 로그에 남았다');
});

(async () => {
  process.exitCode = 1;   // 중간에 조용히 끝나도 실패
  db = new PGlite();
  const ddl = fs.readFileSync(path.join(SERVER, 'migrations/001_create_tables.sql'), 'utf8')
    .match(/CREATE TABLE IF NOT EXISTS app_settings \([\s\S]*?\);/)[0];
  await db.exec(ddl);
  let failed = 0;
  for (const [name, fn] of tests) {
    await reset();
    let timer;
    try {
      await Promise.race([fn(), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('시험 시간초과')), 8000); })]);
      console.log(`  ✓ ${name}`);
    } catch (e) {
      failed++;
      console.log(`  ✗ ${name}\n      ${String(e && e.message).split('\n')[0]}`);
    } finally { clearTimeout(timer); }
  }
  await db.close();
  console.log(`serverSpeedWatch: ${tests.length - failed}개 통과 · ${failed}개 실패`);
  process.exit(failed ? 1 : 0);
})();
