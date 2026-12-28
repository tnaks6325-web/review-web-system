'use strict';

/**
 * 저장소 지도(graphify) 맞춤이 같은 작업용 복사본에 겹겹이 쌓이지 않는지 본다.
 *   2026-12-28 실제 사고: 대화가 시작될 때마다 하나씩 줄을 서서 복사본 2곳에 25개가 쌓였다.
 *   - 뒤에서 도는 요청(bg)은 "도는 것 1개 + 기다리는 것 1개"까지만 둔다.
 *   - 빠진 요청의 변경도 기다리던 1개가 반영해야 한다(갱신 누락 금지).
 *   - 사람이 직접 실행하면(인자 없음) 종전처럼 자기 차례까지 기다려 실제로 돌린다.
 * 진짜 graphify 대신 가짜 실행파일을 쓰므로 graphify 가 없는 CI 에서도 돈다.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const SRC = path.resolve(__dirname, '../../scripts/graphify');
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function until(fn, what, ms = 60000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await sleep(50); }
  assert.fail(`시간 안에 되지 않음: ${what}`);
}

function world(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'graphify-map-')));
  const repo = path.join(root, 'repo');
  const bin = path.join(root, 'bin');
  const home = path.join(root, 'home');
  const runs = path.join(root, 'runs.log');
  const gate = path.join(root, 'gate');
  for (const d of [bin, home, path.join(repo, 'scripts/graphify'), path.join(repo, 'graphify-out')]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: home, RUNS: runs, GATE: gate };
  execFileSync('git', ['init', '-q', repo], { env });
  for (const f of ['map.sh', 'session-start.sh']) fs.copyFileSync(path.join(SRC, f), path.join(repo, 'scripts/graphify', f));
  fs.writeFileSync(path.join(repo, 'scripts/graphify/extract-inline.js'), '');
  fs.writeFileSync(path.join(repo, 'graphify-out/graph.json'), '{}');
  fs.writeFileSync(path.join(repo, 'code.txt'), 'v1');
  // 시작할 때 본 코드 내용을 적고, gate 파일이 생길 때까지 도는 척한다.
  fs.writeFileSync(path.join(bin, 'graphify'),
    '#!/bin/sh\necho "$(cat code.txt)" >> "$RUNS"\nuntil [ -f "$GATE" ]; do sleep 0.1; done\n', { mode: 0o755 });

  const kids = [];
  const run = (script, ...args) => {
    const p = spawn('sh', [`scripts/graphify/${script}`, ...args], { cwd: repo, env, stdio: 'ignore' });
    p.done = new Promise(r => p.on('exit', (code, signal) => { p.over = true; r({ code, signal }); }));
    kids.push(p);
    return p;
  };
  t.after(async () => {
    fs.writeFileSync(gate, '');
    kids.forEach(p => { if (!p.over) p.kill('SIGKILL'); });
    await sleep(300);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  return {
    repo, run,
    wait: path.join(repo, '.git/graphify-map.wait'),
    lock: path.join(repo, '.git/graphify-map.lock'),
    runs: () => (fs.existsSync(runs) ? fs.readFileSync(runs, 'utf8').trim().split('\n') : []),
    edit: v => fs.writeFileSync(path.join(repo, 'code.txt'), v),
    open: () => fs.writeFileSync(gate, ''),
  };
}

test('뒤에서 도는 요청이 몰려도 도는 것 1개 + 기다리는 것 1개만 남고, 마지막 변경까지 반영된다', async t => {
  const w = world(t);
  const first = w.run('map.sh', 'bg');
  await until(() => w.runs().length === 1, '첫 갱신 시작');
  const waiter = w.run('map.sh', 'bg');
  await until(() => fs.existsSync(w.wait), '대기 1개 등록');

  w.edit('v2');
  const extra = Array.from({ length: 5 }, () => w.run('map.sh', 'bg'));
  await until(() => extra.every(p => p.over), '나머지 요청은 바로 끝남', 20000);
  for (const p of extra) assert.deepEqual(await p.done, { code: 0, signal: null });
  assert.equal(waiter.over, undefined, '기다리던 1개는 남아 있어야 한다');

  w.open();
  await Promise.all([first.done, waiter.done]);
  assert.deepEqual(w.runs(), ['v1', 'v2'], '두 번만 돌고, 두 번째가 나중 변경을 본다');
  assert.equal(fs.existsSync(w.wait), false);
  assert.equal(fs.existsSync(w.lock), false);
});

test('기다리던 것이 돌기 시작한 뒤에 온 요청은 빠지지 않는다', async t => {
  const w = world(t);
  fs.mkdirSync(w.lock);
  const waiter = w.run('map.sh', 'bg');
  await until(() => fs.existsSync(w.wait), '대기 등록');
  fs.rmdirSync(w.lock);
  await until(() => w.runs().length === 1, '대기하던 것이 시작');
  assert.equal(fs.existsSync(w.wait), false, '시작하면 대기 자리를 비운다');

  w.edit('v2');
  const late = w.run('map.sh', 'bg');
  await until(() => fs.existsSync(w.wait), '늦은 요청이 새 대기 자리를 얻음');
  w.open();
  await Promise.all([waiter.done, late.done]);
  assert.deepEqual(w.runs(), ['v1', 'v2']);
});

test('사람이 직접 실행하면 대기 중인 것이 있어도 빠지지 않고 실제로 돌린다', async t => {
  const w = world(t);
  const first = w.run('map.sh', 'bg');
  await until(() => w.runs().length === 1, '첫 갱신 시작');
  const waiter = w.run('map.sh', 'bg');
  await until(() => fs.existsSync(w.wait), '대기 등록');
  const manual = w.run('map.sh');
  await sleep(1500);
  assert.equal(manual.over, undefined, '직접 실행은 기다려야 한다');
  w.open();
  await Promise.all([first.done, waiter.done, manual.done]);
  assert.equal(w.runs().length, 3);
});

test('기다리던 것이 갑자기 죽어도 다음 요청이 영영 막히지 않는다', async t => {
  const w = world(t);
  fs.mkdirSync(w.lock);
  const stopped = w.run('map.sh', 'bg');
  await until(() => fs.existsSync(w.wait), '대기 등록');
  stopped.kill('SIGTERM');
  await stopped.done;
  assert.equal(fs.existsSync(w.wait), false, '멈추라는 신호를 받으면 자리를 치운다');
  assert.equal(fs.existsSync(w.lock), true, '남의 잠금은 건드리지 않는다');

  // 강제로 죽어 자리가 남은 경우 — 오래 소식이 없으면 죽은 것으로 본다.
  fs.mkdirSync(w.wait);
  const old = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(w.wait, old, old);
  fs.rmdirSync(w.lock);
  w.open();
  fs.mkdirSync(w.lock);
  const next = w.run('map.sh', 'bg');
  await until(() => fs.existsSync(w.wait) && Date.now() - fs.statSync(w.wait).mtimeMs < 60000, '죽은 자리를 이어받음');
  fs.rmdirSync(w.lock);
  await next.done;
  assert.equal(w.runs().length, 1);
});

test('대화 시작 훅은 쌓이지 않는 방식(bg)으로 부른다', async t => {
  const w = world(t);
  await w.run('session-start.sh').done;
  await until(() => w.runs().length === 1, '첫 갱신 시작');
  await w.run('session-start.sh').done;
  await until(() => fs.existsSync(w.wait), '대기 1개 등록');
  await Promise.all(Array.from({ length: 4 }, () => w.run('session-start.sh').done));
  await sleep(1500);
  w.open();
  await until(() => w.runs().length === 2 && !fs.existsSync(w.lock) && !fs.existsSync(w.wait), '두 번째까지 끝남');
  await sleep(2500);
  assert.equal(w.runs().length, 2, '여섯 번 시작해도 두 번만 돈다');
});

test('첫 지도를 만들 때 클로드를 부르지 않는다 — 부르면 그 대화 시작이 지도를 또 줄 세운다', async t => {
  const w = world(t);
  fs.rmSync(path.join(w.repo, 'graphify-out'), { recursive: true });
  w.open();
  fs.writeFileSync(path.join(w.repo, '../bin/graphify'), '#!/bin/sh\necho "$*" >> "$RUNS"\n', { mode: 0o755 });
  assert.deepEqual(await w.run('map.sh').done, { code: 0, signal: null });
  assert.deepEqual(w.runs(), ['extract . --code-only', 'cluster-only . --no-label']);
});
