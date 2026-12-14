/**
 * settlementAutoLink.test.js — 작업오더 → 정산 계약 연결 보장 함수(결정 489) 회귀가드. PGlite(진짜 SQL · 054 표 그대로).
 *
 * 고정하는 것(규칙 번호 = 서비스 머리말):
 *   규칙1 계약 없음 → null · 쓰기 0
 *   규칙2 연결 없음 → linked(자동(작업오더)) · 같은 탭 두 번째는 already
 *   규칙3 같은 계약 → 빈 quote_id·contract_number 만 채움(값 있는 칸 불변) · 사람 연결도 같은 규율
 *   규칙4 자동 연결 + 이전 계약 일치 → relinked(소프트삭제 + INSERT · 활성 1개 유지)
 *   규칙5 사람이 만든 연결 · 이전 계약이 다른 자동 연결 → kept_existing(한 글자도 안 바뀜)
 *   fail-soft 연결 표가 없어도 throw 없이 'failed' · 바깥 트랜잭션(client)을 망가뜨리지 않음(SAVEPOINT)
 *   동시성 유니크 충돌(23505) → 다시 판정해 결과가 한쪽으로 수렴
 *   표기 AUTO_LINK_BY ≡ workTabDelete 의 SETTLEMENT_AUTO_BY
 *
 * 실행: node tests/settlementAutoLink.test.js (로컬 PGlite 만 · 운영 DB 접속 0)
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const { ensureSettlementLinkForWorkOrder, AUTO_LINK_BY } = require('../src/services/settlementAutoLink.service');

let pass = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.stack || e)); process.exitCode = 1; }
}

async function makePool() {
  const db = new PGlite();
  await db.exec(fs.readFileSync(path.join(__dirname, '..', 'migrations', '054_trackb_settlement.sql'), 'utf8'));
  const q = [];
  const query = async (sql, params) => { q.push(String(sql).replace(/\s+/g, ' ').trim()); const r = await db.query(sql, params || []); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; };
  // 같은 PGlite 한 연결을 pool.connect() 로 돌려준다(트랜잭션이 이 연결 하나에서 돈다).
  const pool = { query, connect: async () => ({ query, release() {} }) };
  return { db, pool, q };
}
const ARGS = { sheetId: 'S1', tabName: '작업A', salesId: 'sales-1', quoteId: 'q-1', contractNumber: 'C-001', reason: 'test' };
const rowsOf = async (pool, where = '') => (await pool.query(`SELECT * FROM trackb_settlement_links ${where} ORDER BY id`)).rows;

(async () => {
  console.log('settlementAutoLink');

  await t('표기 — AUTO_LINK_BY 와 작업 삭제 판정의 자동 연결 표기가 같다', () => {
    const s = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'workTabDelete.service.js'), 'utf8');
    const m = s.match(/const SETTLEMENT_AUTO_BY = '([^']+)';/);
    assert.ok(m && m[1] === AUTO_LINK_BY, '두 표기가 다르면 작업 삭제 판정이 자동 연결을 사람 연결로 오인한다');
  });

  await t('규칙1 — 계약 없음 → null · DB 접근 0', async () => {
    const { pool, q } = await makePool();
    const n0 = q.length;
    for (const salesId of ['', null, undefined, '  ']) assert.equal(await ensureSettlementLinkForWorkOrder(pool, { ...ARGS, salesId }), null);
    assert.equal(q.length, n0, '쿼리 0');
  });

  await t('접수 전(탭 이름 없음) → null · 쓰기 0 (접수 때 규칙2 로 붙는다)', async () => {
    const { pool } = await makePool();
    assert.equal(await ensureSettlementLinkForWorkOrder(pool, { ...ARGS, tabName: '' }), null);
    assert.equal((await rowsOf(pool)).length, 0);
  });

  await t('규칙2 — 연결 없음 → linked · 자동(작업오더) 로 한 줄', async () => {
    const { pool } = await makePool();
    assert.equal(await ensureSettlementLinkForWorkOrder(pool, ARGS), 'linked');
    const r = await rowsOf(pool);
    assert.equal(r.length, 1);
    assert.deepEqual([r[0].sheet_id, r[0].tab_name, r[0].sales_id, r[0].quote_id, r[0].contract_number, r[0].linked_by],
      ['S1', '작업A', 'sales-1', 'q-1', 'C-001', AUTO_LINK_BY]);
    assert.equal(r[0].deleted_at, null);
  });

  await t('규칙2 — 견적 없는 오더는 quote_id NULL · 계약번호 빈 글자(종전 INSERT 와 같은 값)', async () => {
    const { pool } = await makePool();
    await ensureSettlementLinkForWorkOrder(pool, { ...ARGS, quoteId: undefined, contractNumber: undefined });
    const r = await rowsOf(pool);
    assert.equal(r[0].quote_id, null); assert.equal(r[0].contract_number, '');
  });

  await t('규칙3 — 같은 계약 두 번째 호출 = already · 줄 수 그대로', async () => {
    const { pool } = await makePool();
    await ensureSettlementLinkForWorkOrder(pool, ARGS);
    assert.equal(await ensureSettlementLinkForWorkOrder(pool, ARGS), 'already');
    assert.equal((await rowsOf(pool)).length, 1);
  });

  await t('규칙3 — 같은 계약이면 빈 quote_id·계약번호만 채우고 값 있는 칸은 안 바꾼다 (사람 연결 포함)', async () => {
    const { pool } = await makePool();
    await pool.query(`INSERT INTO trackb_settlement_links (sheet_id,tab_name,sales_id,quote_id,contract_number,linked_by) VALUES ('S1','작업A','sales-1',NULL,'','이만수')`);
    assert.equal(await ensureSettlementLinkForWorkOrder(pool, ARGS), 'already');
    let r = (await rowsOf(pool))[0];
    assert.equal(r.quote_id, 'q-1'); assert.equal(r.contract_number, 'C-001'); assert.equal(r.linked_by, '이만수', '사람 표기는 그대로');
    // 값이 이미 있으면 다른 값이 와도 안 바뀐다
    await ensureSettlementLinkForWorkOrder(pool, { ...ARGS, quoteId: 'q-OTHER', contractNumber: 'C-OTHER' });
    r = (await rowsOf(pool))[0];
    assert.equal(r.quote_id, 'q-1'); assert.equal(r.contract_number, 'C-001');
  });

  await t('규칙4 — 자동 연결 + 이전 계약 일치 → relinked · 옛 줄 소프트삭제 · 활성 1개 · 새 줄도 자동', async () => {
    const { pool } = await makePool();
    await ensureSettlementLinkForWorkOrder(pool, { ...ARGS, salesId: 'sales-OLD', quoteId: 'q-old', contractNumber: 'C-OLD' });
    const st = await ensureSettlementLinkForWorkOrder(pool, { ...ARGS, prevSalesId: 'sales-OLD' });
    assert.equal(st, 'relinked');
    const all = await rowsOf(pool);
    assert.equal(all.length, 2);
    const active = all.filter(x => !x.deleted_at);
    assert.equal(active.length, 1, '탭당 활성 연결 1개');
    assert.deepEqual([active[0].sales_id, active[0].quote_id, active[0].linked_by], ['sales-1', 'q-1', AUTO_LINK_BY]);
    assert.equal(all.find(x => x.deleted_at).sales_id, 'sales-OLD');
  });

  await t('규칙5 — 사람이 만든 연결은 이전 계약이 같아도 안 덮는다 (불변식 ①)', async () => {
    const { pool } = await makePool();
    await pool.query(`INSERT INTO trackb_settlement_links (sheet_id,tab_name,sales_id,quote_id,contract_number,linked_by) VALUES ('S1','작업A','sales-OLD','q-h','C-H','이만수')`);
    const before = JSON.stringify(await rowsOf(pool));
    assert.equal(await ensureSettlementLinkForWorkOrder(pool, { ...ARGS, prevSalesId: 'sales-OLD' }), 'kept_existing');
    assert.equal(JSON.stringify(await rowsOf(pool)), before, '한 글자도 안 바뀜');
  });

  await t('규칙5 — 자동 연결이어도 이전 계약이 다르면(=이 오더가 붙인 게 아님) 안 덮는다 · prevSalesId 없어도 안 덮는다', async () => {
    const { pool } = await makePool();
    await ensureSettlementLinkForWorkOrder(pool, { ...ARGS, salesId: 'sales-X' });
    const before = JSON.stringify(await rowsOf(pool));
    assert.equal(await ensureSettlementLinkForWorkOrder(pool, { ...ARGS, prevSalesId: 'sales-OLD' }), 'kept_existing');
    assert.equal(await ensureSettlementLinkForWorkOrder(pool, ARGS), 'kept_existing');
    assert.equal(JSON.stringify(await rowsOf(pool)), before);
  });

  await t('규칙5 — 접수 경로(prevSalesId 없음)는 종전과 같다: 다른 계약 연결이 있으면 kept_existing', async () => {
    const { pool } = await makePool();
    await pool.query(`INSERT INTO trackb_settlement_links (sheet_id,tab_name,sales_id,linked_by) VALUES ('S1','작업A','sales-OTHER','자동(작업오더)')`);
    assert.equal(await ensureSettlementLinkForWorkOrder(pool, ARGS), 'kept_existing');
  });

  await t('탭 이름은 앞뒤 공백까지 그대로 저장한다(다듬으면 다른 탭이 된다 — 종전 접수 INSERT 와 같은 값)', async () => {
    const { pool } = await makePool();
    assert.equal(await ensureSettlementLinkForWorkOrder(pool, { ...ARGS, tabName: ' 작업A ' }), 'linked');
    assert.deepEqual((await rowsOf(pool)).map(r => r.tab_name), [' 작업A ']);
    assert.equal(await ensureSettlementLinkForWorkOrder(pool, { ...ARGS, tabName: ' 작업A ' }), 'already');
    assert.equal((await rowsOf(pool)).length, 1);
    assert.equal(await ensureSettlementLinkForWorkOrder(pool, { ...ARGS, tabName: '작업A' }), 'linked', '다듬은 이름은 다른 탭');
  });

  await t('다른 탭은 서로 건드리지 않는다', async () => {
    const { pool } = await makePool();
    await ensureSettlementLinkForWorkOrder(pool, ARGS);
    assert.equal(await ensureSettlementLinkForWorkOrder(pool, { ...ARGS, tabName: '작업B', salesId: 'sales-2' }), 'linked');
    assert.equal((await rowsOf(pool)).length, 2);
  });

  await t('fail-soft — 연결 표가 없어도 throw 없이 failed', async () => {
    const db = new PGlite();
    const query = async (sql, params) => { const r = await db.query(sql, params || []); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; };
    const pool = { query, connect: async () => ({ query, release() {} }) };
    assert.equal(await ensureSettlementLinkForWorkOrder(pool, ARGS), 'failed');
  });

  await t('fail-soft — 연결을 못 빌려도(connect 실패) throw 없이 failed', async () => {
    const pool = { query: async () => { throw new Error('x'); }, connect: async () => { throw new Error('연결 끊김'); } };
    assert.equal(await ensureSettlementLinkForWorkOrder(pool, ARGS), 'failed');
  });

  await t('바깥 트랜잭션(client) — 실패해도 SAVEPOINT 로 격리되어 바깥 트랜잭션은 계속 쓸 수 있다', async () => {
    const { db } = await makePool();
    await db.exec('DROP TABLE trackb_settlement_links; CREATE TABLE keep_me (v INT);');
    const client = { query: async (sql, p) => { const r = await db.query(sql, p || []); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; } };
    await client.query('BEGIN');
    await client.query('INSERT INTO keep_me VALUES (1)');
    assert.equal(await ensureSettlementLinkForWorkOrder(client, ARGS), 'failed');
    await client.query('INSERT INTO keep_me VALUES (2)');   // 트랜잭션이 죽었으면 여기서 던진다
    await client.query('COMMIT');
    assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM keep_me')).rows[0].n, 2);
  });

  await t('바깥 트랜잭션(client) — 성공하면 바깥 커밋에 같이 들어간다 · 롤백하면 같이 사라진다', async () => {
    const { db, pool } = await makePool();
    const client = { query: async (sql, p) => { const r = await db.query(sql, p || []); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; } };
    await client.query('BEGIN');
    assert.equal(await ensureSettlementLinkForWorkOrder(client, ARGS), 'linked');
    await client.query('ROLLBACK');
    assert.equal((await rowsOf(pool)).length, 0);
  });

  await t('동시성 — 유니크 충돌(23505)이면 한 번 다시 판정해 이긴 쪽 행 기준으로 수렴(활성 1개)', async () => {
    const { db, pool } = await makePool();
    // 첫 SELECT 직후, INSERT 직전에 다른 요청이 같은 탭에 먼저 넣은 상황을 만든다.
    // (PGlite 는 연결이 하나라 그 행이 우리 트랜잭션 안에 들어간다 → 우리 ROLLBACK 이 지우므로, 롤백 직후 「이긴 쪽 커밋」으로 다시 넣는다.)
    const racer = `INSERT INTO trackb_settlement_links (sheet_id,tab_name,sales_id,linked_by) VALUES ('S1','작업A','sales-1','자동(작업오더)')`;
    let raced = false;
    const query = async (sql, params) => {
      const r = await db.query(sql, params || []);
      if (!raced && /^\s*SELECT id, sales_id/.test(String(sql))) { raced = true; await db.query(racer); }
      else if (raced && /^\s*ROLLBACK/.test(String(sql))) { raced = 'done'; await db.query(racer); }
      return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
    };
    const racing = { query, connect: async () => ({ query, release() {} }) };
    assert.equal(await ensureSettlementLinkForWorkOrder(racing, ARGS), 'already');
    assert.equal(raced, 'done', '충돌 → 롤백 → 다시 판정 경로를 실제로 탔다');
    assert.equal((await rowsOf(pool, 'WHERE deleted_at IS NULL')).length, 1);
  });

  await t('규칙4 경합 — 읽은 뒤 사람이 연결을 바꿨으면(UPDATE 0행) 덮지 않고 kept_existing', async () => {
    const { db, pool } = await makePool();
    await ensureSettlementLinkForWorkOrder(pool, { ...ARGS, salesId: 'sales-OLD' });
    let swapped = false;
    const query = async (sql, params) => {
      const r = await db.query(sql, params || []);
      if (!swapped && /^\s*SELECT id, sales_id/.test(String(sql))) {
        swapped = true;   // 읽은 직후 사람이 같은 줄을 자기 이름으로 바꿈
        await db.query(`UPDATE trackb_settlement_links SET linked_by='이만수'`);
      }
      return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
    };
    const racing = { query, connect: async () => ({ query, release() {} }) };
    assert.equal(await ensureSettlementLinkForWorkOrder(racing, { ...ARGS, prevSalesId: 'sales-OLD' }), 'kept_existing');
    const active = await rowsOf(pool, 'WHERE deleted_at IS NULL');
    assert.equal(active.length, 1); assert.equal(active[0].sales_id, 'sales-OLD'); assert.equal(active[0].linked_by, '이만수');
  });

  console.log(`\nsettlementAutoLink: ${pass} 통과`);
})();
