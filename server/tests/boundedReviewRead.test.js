'use strict';
const assert = require('assert');
const pool = require('../src/db/pool');
const { boundedReviewRead, settings, __waiting } = require('../src/services/boundedReviewRead.service');
// 약속이 끝내 안 풀리면 node 는 조용히 0 으로 끝난다 — 끝까지 못 간 실행은 실패다.
let finished = false;
process.on('exit', code => { if (!finished && code === 0) { console.log('✗ 끝까지 실행되지 않았다'); process.exitCode = 1; } });
const original = pool.connect;
let commands = [], releases = [], failRollback = false, connections = 0;
pool.connect = async () => {
  connections++;
  return {
    query: async sql => { commands.push(sql); if (sql === 'ROLLBACK' && failRollback) throw Error('rollback failed'); return { rows:[] }; },
    release: err => releases.push(err),
  };
};
(async () => {
  assert.equal(await boundedReviewRead(async () => 42), 42);
  assert.deepEqual(commands, ["BEGIN READ ONLY; SET LOCAL statement_timeout = '1500ms'; SET LOCAL lock_timeout = '500ms'; SET LOCAL temp_file_limit = '64MB'; SET LOCAL max_parallel_workers_per_gather = 0; SET LOCAL jit = off", 'COMMIT']);
  // 결정 561 — 반드시 SET LOCAL(트랜잭션 한정). 그냥 SET 이면 풀에 돌려준 연결에 남는다.
  assert.match(commands[0], /; SET LOCAL jit = off(;|$)/);
  assert.doesNotMatch(commands[0], /(^|;)\s*SET\s+(SESSION\s+)?jit\b/i);
  assert.equal(releases.length, 1);
  commands=[];
  await assert.rejects(boundedReviewRead(async () => { throw Object.assign(Error('timeout'), { code:'57014' }); }), { code:'57014' });
  assert.equal(commands.at(-1), 'ROLLBACK');
  assert.equal(releases.length, 2);
  failRollback=true;
  await assert.rejects(boundedReviewRead(async()=>{throw Error('read failed');}), /read failed/);
  assert.ok(releases.at(-1) instanceof Error, 'broken connection is discarded');
  failRollback=false;
  // 결정 571 — 자리 4 · 최대 3초 · 대기 60. 기다리는 동안 연결을 빌리지 않는다.
  assert.deepEqual(settings, { slots: 4, waitMs: 3000, maxWaiting: 60 });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const gates = [], order = [];
  const hold = name => boundedReviewRead(() => { order.push(name); return new Promise(resolve => gates.push(resolve)); });
  let before = connections;
  const running = [1, 2, 3, 4].map(hold);
  const fifth = hold(5), sixth = hold(6);
  await tick();
  assert.equal(connections - before, 4, '자리 4개만 연결을 빌린다');
  assert.equal(__waiting(), 2);
  gates.shift()(); await tick(); await tick();
  assert.deepEqual(order, [1, 2, 3, 4, 5], '비면 먼저 온 것부터');
  assert.equal(connections - before, 5);
  while (gates.length || __waiting()) { gates.splice(0).forEach(done => done()); await tick(); }
  await Promise.all([...running, fifth, sixth]);

  // 시간 초과 = 종전과 같은 code · 연결 없음 · 줄에 남지 않는다
  const four = [1, 2, 3, 4].map(hold);
  await tick();
  settings.waitMs = 30;
  before = connections;
  await assert.rejects(boundedReviewRead(async () => {}), { code: 'REVIEW_WARNING_BUSY' });
  assert.equal(connections, before, 'saturated optional work does not queue DB connections');
  assert.equal(__waiting(), 0);

  // 대기 60 초과 = 기다리지 않고 바로
  settings.waitMs = 3000;
  const queued = Array.from({ length: 60 }, () => boundedReviewRead(async () => 1));
  assert.equal(__waiting(), 60);
  const at = Date.now();
  await assert.rejects(boundedReviewRead(async () => {}), { code: 'REVIEW_WARNING_BUSY' });
  assert.ok(Date.now() - at < 1000, '61번째는 바로 거절');
  assert.equal(connections, before);
  gates.splice(0).forEach(done => done());
  await Promise.all([...four, ...queued]);
  assert.equal(__waiting(), 0);

  // 예외·연결 실패 뒤에도 자리가 돌아온다(자리 수보다 많이 실패시켜 확인)
  for (let i = 0; i < 6; i++) await assert.rejects(boundedReviewRead(async () => { throw Error('read failed'); }), /read failed/);
  const connect = pool.connect;
  pool.connect=async()=>{throw Error('connect failed');};
  for(let i=0;i<6;i++) await assert.rejects(boundedReviewRead(async()=>{}),/connect failed/);
  pool.connect = connect;
  assert.equal(await boundedReviewRead(async()=>7),7,'capacity released after all outcomes');
  finished = true;
  console.log('PASS bounded optional reads: limits, success, rollback, broken release, saturation, reconnect');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{pool.connect=original;});
