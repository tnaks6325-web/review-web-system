/**
 * paymentTargetsQuerySpeed.test.js — 결정 562: 입금 대상 후보 조회를 빠르게 하되 결과·잠금은 그대로
 * 실행: node tests/paymentTargetsQuerySpeed.test.js   (PGlite 필요 — 시험 실행기가 PGLITE_MODULE 을 준다)
 *
 *  ① 저장소 migrations 를 올린 PGlite 에서 진짜 listPaymentTargets — 대기·지급 회차가 있는 줄만 빠진다(이중 지급 잠금)
 *  ② 그 조회 하나만 JIT 를 끈다(같은 연결·같은 트랜잭션 · SET LOCAL) · 실패하면 ROLLBACK · 연결은 언제나 반납
 *  ③ 호출자가 넘긴 연결(잠금 트랜잭션)에서는 BEGIN/COMMIT 을 하지 않는다 — 하면 호출자의 잠금이 풀린다
 *  ④ 소스 가드: OFFSET 0 · HAVING COUNT(*) > 1
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const SERVER = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(SERVER, p), 'utf8');
let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); console.log('  ✓ ' + name); pass++; }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.message || e)); fail++; }
}

const poolPath = require.resolve('../src/db/pool');
const svcPath = require.resolve('../src/services/payment.service');
function loadWith(pool) {
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  delete require.cache[svcPath];
  return require(svcPath);
}

const isCandidate = sql => /manual_paid AS MATERIALIZED/.test(sql);
const CAND_ROW = i => ({ sheetId: 'S1', tabName: 'T1', rowIndex: i, reviewerName: '가짜', phone8: '00000000', startDate: '', productName: '', amountCells: null, deliveryKind: '', strictOk: true });

/* 연결별로 보낸 문장을 적는 가짜 pool */
function recorder({ onCandidate, failRollback } = {}) {
  const log = [];       // { c: 연결 번호(0 = pool.query), sql }
  const released = [];  // { c, err }
  let n = 0;
  const run = c => async (sql, params) => {
    sql = String(sql);
    log.push({ c, sql, params });
    if (failRollback && sql === 'ROLLBACK') throw new Error('rollback broke');
    if (isCandidate(sql) && onCandidate) return onCandidate(sql, params);
    return { rows: [], rowCount: 0 };
  };
  const pool = {
    query: run(0),
    connect: async () => { const c = ++n; return { query: run(c), release: err => released.push({ c, err }) }; },
    on() {}, end: async () => {},
  };
  return { pool, log, released, connects: () => n };
}
const plainJitSet = log => log.filter(x => /(^|;)\s*SET\s+(SESSION\s+)?jit\b/i.test(x.sql));

async function jitTests() {
  console.log('\n② 후보 조회만 JIT 끄기');
  await t('★ 같은 연결·같은 트랜잭션: BEGIN READ ONLY → SET LOCAL jit = off → 조회 → COMMIT → 반납', async () => {
    const r = recorder();
    await loadWith(r.pool).listPaymentTargets();
    const cand = r.log.find(x => isCandidate(x.sql));
    assert.ok(cand, '후보 조회가 없다');
    assert.ok(cand.c > 0, '후보 조회가 연결을 빌리지 않고 pool.query 로 나갔다(JIT 를 끌 수 없다)');
    assert.deepStrictEqual(r.log.filter(x => x.c === cand.c).map(x => (isCandidate(x.sql) ? '후보 조회' : x.sql)),
      ['BEGIN READ ONLY', 'SET LOCAL jit = off', '후보 조회', 'COMMIT']);
    assert.deepStrictEqual(r.released, [{ c: cand.c, err: undefined }]);
    assert.deepStrictEqual(plainJitSet(r.log), [], 'LOCAL 없는 SET jit 은 빌린 연결에 남는다');
  });
  await t('★ 조회가 실패하면 ROLLBACK 뒤 반납하고 오류를 그대로 올린다', async () => {
    const r = recorder({ onCandidate: () => { throw new Error('boom'); } });
    await assert.rejects(loadWith(r.pool).listPaymentTargets(), /boom/);
    const c = r.log.find(x => isCandidate(x.sql)).c;
    assert.deepStrictEqual(r.log.filter(x => x.c === c).map(x => (isCandidate(x.sql) ? '후보 조회' : x.sql)),
      ['BEGIN READ ONLY', 'SET LOCAL jit = off', '후보 조회', 'ROLLBACK']);
    assert.deepStrictEqual(r.released, [{ c, err: undefined }]);
  });
  await t('★ ROLLBACK 까지 실패하면 그 연결은 버린다(release(오류)) · 올리는 오류는 처음 것', async () => {
    const r = recorder({ onCandidate: () => { throw new Error('boom'); }, failRollback: true });
    await assert.rejects(loadWith(r.pool).listPaymentTargets(), /boom/);
    assert.strictEqual(r.released.length, 1);
    assert.match(String(r.released[0].err && r.released[0].err.message), /rollback broke/);
  });
  await t('쪽 넘기기는 그대로 — 2,000건씩 OFFSET 0 → 2000, 쪽마다 자기 트랜잭션', async () => {
    const r = recorder({ onCandidate: (sql, params) => {
      const offset = params[params.length - 1];
      return { rows: offset === 0 ? Array.from({ length: 2000 }, (_, i) => CAND_ROW(i + 1)) : [CAND_ROW(2001)] };
    } });
    await loadWith(r.pool).listPaymentTargets({ accountsForAllRows: true, sheetId: 'S1', tabName: 'T1' });
    const cands = r.log.filter(x => isCandidate(x.sql));
    assert.deepStrictEqual(cands.map(x => x.params.slice(-2)), [[2000, 0], [2000, 2000]]);
    assert.strictEqual(new Set(cands.map(x => x.c)).size, 2);
    assert.strictEqual(r.released.length, r.connects());
  });
  await t('★★★ 호출자가 넘긴 연결(잠금 트랜잭션)에는 BEGIN/COMMIT/ROLLBACK/SET 을 보내지 않고 새 연결도 열지 않는다', async () => {
    const r = recorder();
    const caller = [];
    const lockedClient = {
      query: async sql => { caller.push(String(sql)); return { rows: [], rowCount: 0 }; },
      connect: async () => { throw new Error('이미 연결된 client 에 connect 를 부르면 안 된다'); },
      release() { throw new Error('호출자의 연결을 반납하면 안 된다'); },
    };
    await loadWith(r.pool).resolveDualFinancialContext(lockedClient, { sheetId: 'S1', tabName: 'T1', rowIndex: 3 });
    assert.ok(caller.some(isCandidate), '후보 조회가 호출자의 연결로 가지 않았다');
    assert.deepStrictEqual(caller.filter(s => /^\s*(BEGIN|COMMIT|ROLLBACK|SET)\b/i.test(s)), []);
    assert.strictEqual(r.connects(), 0);
  });
}

async function candidateTests() {
  console.log('\n① 진짜 listPaymentTargets(PGlite) — 회차 잠금');
  if (!process.env.PGLITE_MODULE) { try { require.resolve('@electric-sql/pglite'); } catch (_) { console.log('SKIP paymentTargetsQuerySpeed ①: PGLITE_MODULE 없음'); return; } }
  const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
  const db = new PGlite();
  const dir = path.join(SERVER, 'migrations');
  const strip = s => s.replace(/CREATE EXTENSION[^;]*;/gi, '').replace(/CREATE INDEX[^;]*gin_trgm_ops[^;]*;/gi, '');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    const sql = read('migrations/' + f);
    try { await db.exec(sql); } catch (_) { try { await db.exec(strip(sql)); } catch (__) { /* PGlite 에서 안 도는 몇 파일 */ } }
  }
  const jitSeen = [];
  const query = async (sql, params) => {
    if (isCandidate(String(sql))) jitSeen.push((await db.query('SHOW jit')).rows[0].jit);
    const r = await db.query(String(sql), params || []);
    return { rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length };
  };
  const pay = loadWith({ query, connect: async () => ({ query, release() {} }), on() {}, end: async () => {} });

  const SHEET = 'wt_speed', TAB = '가짜작업';
  // 줄 번호 → 그 줄의 회차 항목 상태들
  const ITEMS = { 1: [], 2: ['pending'], 3: ['paid'], 4: ['failed'], 5: ['cancelled'], 6: ['failed', 'cancelled'], 7: ['failed', 'pending'], 8: ['cancelled', 'paid', 'failed'], 9: [] };
  for (const row of Object.keys(ITEMS).map(Number)) {
    await db.query(`INSERT INTO review_index (sheet_id, tab_name, row_index, reviewer_name, phone8, is_submitted, start_date, product_name, row_json)
      VALUES ($1,$2,$3,$4,$5,TRUE,'12 / 18 (금)','가짜상품','{"결제금액":"15,000"}'::jsonb)`, [SHEET, TAB, row, '가짜' + row, '1000000' + row]);
  }
  const item = async (tab, row, status) => {
    const { rows: [b] } = await db.query(`INSERT INTO payment_batches (bank, created_by) VALUES ('kbank','speed-test') RETURNING id`);
    await db.query(`INSERT INTO payment_batch_items (batch_id, sheet_id, tab_name, row_index, reviewer_name, phone8, bank_name, bank_account, account_holder, product_price, review_fee, amount, status)
      VALUES ($1,$2,$3,$4,'가짜','10000000','국민은행','1234567890','가짜',15000,0,15000,$5)`, [b.id, SHEET, tab, row, status]);
  };
  for (const [row, statuses] of Object.entries(ITEMS)) for (const s of statuses) await item(TAB, Number(row), s);
  await item('다른 작업', 9, 'paid');   // 같은 줄 번호라도 다른 작업의 회차는 잠그지 않는다

  await t('★★★ 대기·지급 항목이 하나라도 있는 줄만 빠진다(실패·취소는 다시 대상)', async () => {
    const { items } = await pay.listPaymentTargets({ includeFinished: true, includeAdvertiserPaid: true });
    assert.deepStrictEqual(items.map(i => i.rowIndex).sort((a, b) => a - b), [1, 4, 5, 6, 9]);
  });
  await t('★ 진짜 엔진: 후보 조회 때 jit = off, 끝난 뒤에는 원래대로(on) — 설정이 연결에 남지 않는다', async () => {
    assert.ok(jitSeen.length && jitSeen.every(v => v === 'off'), '조회 때 jit = ' + jitSeen.join());
    assert.strictEqual((await db.query('SHOW jit')).rows[0].jit, 'on');
  });
  await db.close();
}

async function guardTests() {
  console.log('\n④ 소스 가드 (완화 금지 · 결정 562)');
  await t('★ 회차 항목 NOT EXISTS 는 OFFSET 0 을 유지(떼면 표 전체를 다시 훑는 조인이 된다)', () => {
    assert.ok(/SELECT 1 FROM payment_batch_items pi\s+WHERE pi\.sheet_id = ri\.sheet_id AND pi\.tab_name = ri\.tab_name\s+AND pi\.row_index = ri\.row_index AND pi\.status IN \('pending','paid'\)\s+OFFSET 0\)/
      .test(read('src/services/payment.service.js')), '회차 항목 조회에 OFFSET 0 이 없거나 조건이 바뀌었다');
  });
  await t('★ 개수 표 두 개는 2줄 이상만(HAVING COUNT(*) > 1) · 없으면 1로 읽는다', () => {
    const src = read('src/services/paymentWorkboardAmount.service.js');
    assert.strictEqual((src.match(/HAVING COUNT\(\*\) > 1/g) || []).length, 2);
    assert.ok(/COALESCE\(oc\.n, 1\) = 1/.test(src) && /COALESCE\(ic\.n, 1\) = 1/.test(src), '개수 표에 없는 앵커는 1로 읽어야 한다');
    assert.ok(!/COALESCE\((oc|ic)\.n, 0\) = 1/.test(src), '없으면 0으로 읽으면 편집이 통째로 사라진다');
  });
}

(async () => {
  console.log('\n▶ 입금 화면 조회 속도 (결정 562)');
  await candidateTests();
  await jitTests();
  await guardTests();
  console.log(`\npaymentTargetsQuerySpeed: ${pass} 통과, ${fail} 실패`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });
