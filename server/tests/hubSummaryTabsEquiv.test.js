'use strict';
/**
 * 회귀가드 — 허브 요약의 「오더 → 작업표」 수집 = 작업 피드(paybackLedgerFeed.works)의 규칙과 같다 (T4a · 결정 542 · 결정 452)
 *
 * 실행: node tests/hubSummaryTabsEquiv.test.js   (PGlite — 저장소 migrations 전부 그대로 · 외부 호출 0 · 가짜 자료)
 *
 * 한 오더의 작업표는 여럿일 수 있다(연결 표 id 순 → 직접 연결). 허브 요약이 이 규칙을 따로 만들면 「피드는 끝난 작업이라는데 요약은 진행 중」이 생긴다.
 * 지금은 같은 문장(workOrderTabs.js · 결정 539)을 쓴다 — 이 시험은 그 위의 중복 제거와 주 작업표 고르기까지 같음을 고정하고, 원문 검사 한 건이 공용 문장 사용을 고정한다.
 * 같은 자료를 두 함수에 먹여 **주 작업표와 작업표 개수**가 같음을 고정한다(피드는 주 작업표 + tab_count 만 내보내므로 그 둘로 비교한다).
 * 피드가 규칙을 바꾸면 이 시험이 빨개진다 — 그때 허브 쪽도 같이 맞춘다.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const SERVER = path.join(__dirname, '..');
let pass = 0, fail = 0;
async function ta(name, fn) {
  try { await fn(); console.log('  ✓ ' + name); pass++; }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.stack || e)); fail++; }
}

(async () => {
  console.log('\n▶ hubSummary 작업표 수집 = 작업 피드 규칙 회귀가드\n');
  const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
  const db = new PGlite();
  const dir = path.join(SERVER, 'migrations');
  const strip = sql => sql.replace(/CREATE EXTENSION[^;]*;/gi, '').replace(/CREATE INDEX[^;]*gin_trgm_ops[^;]*;/gi, '');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    const sql = fs.readFileSync(path.join(dir, f), 'utf8');
    try { await db.exec(sql); } catch (_) { try { await db.exec(strip(sql)); } catch (_) { /* 이 시험과 무관한 파일 */ } }
  }
  const run = async (sql, params) => db.query(sql, params || []);
  const pool = require('../src/db/pool');
  pool.query = run; pool.connect = async () => ({ query: run, release() {} });

  const feed = require('../src/services/paybackLedgerFeed.service');
  const hub = require('../src/services/hubSummary.service');

  const ADV = 'bbbbbbbb-0001-4000-8000-000000000000';
  let n = 0;
  async function mkOrder(direct) {
    n++;
    const id = 'wo_eq' + String(n).padStart(4, '0');
    await db.query(
      `INSERT INTO work_orders (id, title, status, start_date, intranet_advertiser_id, linked_tab_sheet_id, linked_tab_name)
       VALUES ($1,$2,'reviewing','2026-11-01',$3,$4,$5)`, [id, '작업' + n, ADV, direct ? direct[0] : '', direct ? direct[1] : '']);
    return id;
  }
  const link = (wo, sheet, tab, deleted) => db.query(
    `INSERT INTO trackb_work_order_links (sheet_id, tab_name, work_order_id, deleted_at) VALUES ($1,$2,$3,$4)`, [sheet, tab, wo, deleted ? '2026-12-01T00:00:00Z' : null]);

  const cases = {
    linkOnly: await mkOrder(null),
    directOnly: await mkOrder(['SX', 'D1']),
    both: await mkOrder(['SX', 'B2']),
    bothDifferent: await mkOrder(['SX', 'DIFF_DIRECT']),
    duplicate: await mkOrder(['SX', 'DUP']),
    twoLinks: await mkOrder(null),
    deletedLink: await mkOrder(['SX', 'DL_DIRECT']),
    noTab: await mkOrder(null),
  };
  await link(cases.linkOnly, 'SX', 'L1');
  await link(cases.both, 'SX', 'B1'); await link(cases.both, 'SX', 'B2');          // 직접 연결(B2)은 연결 표 안에도 있다 → 한 번만
  await link(cases.bothDifferent, 'SX', 'DIFF_LINK');                              // 주 작업표 = 연결 표(먼저) · 직접 연결은 둘째
  await link(cases.duplicate, 'SX', 'DUP');
  await link(cases.twoLinks, 'SX', 'T2'); await link(cases.twoLinks, 'SX', 'T1');   // id 순 = 먼저 넣은 T2 가 주 작업표
  await link(cases.deletedLink, 'SX', 'DL_GONE', true);                            // 지운 연결 표는 없는 것

  const ids = Object.values(cases);
  const feedRows = await feed.works(pool, { from: '2026-01-01' });
  const mine = await hub.collectOrderTabs(pool, ids);

  for (const [name, id] of Object.entries(cases)) {
    await ta(`T4a ${name} — 주 작업표와 작업표 개수가 작업 피드와 같다`, () => {
      const f = feedRows.find(r => r.work_order_id === id);
      const tabs = mine.get(id) || [];
      if (!f) { assert.strictEqual(tabs.length, 0, '피드가 안 싣는 오더(작업표 없음)는 허브도 작업표가 없다'); return; }
      assert.strictEqual(tabs.length, f.tab_count, `개수 허브 ${tabs.length} / 피드 ${f.tab_count}`);
      assert.strictEqual(tabs[0].sheet_id, f.sheet_id); assert.strictEqual(tabs[0].tab_name, f.tab_name);
    });
  }
  await ta('T4a 구체 기대 — 연결 표가 직접 연결보다 먼저 · 같은 작업표는 한 번 · 지운 연결 표는 없는 것', () => {
    const names = id => (mine.get(id) || []).map(t => t.tab_name);
    assert.deepStrictEqual(names(cases.linkOnly), ['L1']);
    assert.deepStrictEqual(names(cases.directOnly), ['D1']);
    assert.deepStrictEqual(names(cases.both), ['B1', 'B2']);
    assert.deepStrictEqual(names(cases.bothDifferent), ['DIFF_LINK', 'DIFF_DIRECT']);
    assert.deepStrictEqual(names(cases.duplicate), ['DUP']);
    assert.deepStrictEqual(names(cases.twoLinks), ['T2', 'T1']);
    assert.deepStrictEqual(names(cases.deletedLink), ['DL_DIRECT']);
    assert.deepStrictEqual(names(cases.noTab), []);
  });

  /* ═══ T4c 현재 계약 동등 — 「피드의 sales_id === null」 ⇔ 「통로가 그 오더를 unkeyed 로 센다」 (결정 539 · 명세 보강 4) ═══ */
  const settle = (sheet, tab, salesId, deleted) => db.query(
    `INSERT INTO trackb_settlement_links (sheet_id, tab_name, sales_id, deleted_at) VALUES ($1,$2,$3,$4)`, [sheet, tab, salesId, deleted ? '2026-12-01T00:00:00Z' : null]);
  let cn = 0;
  async function ctOrder(cell, tabs) {
    cn++;
    const adv = `cccccccc-${String(cn).padStart(4, '0')}-4000-8000-000000000000`, id = 'wo_ct' + String(cn).padStart(4, '0');
    await db.query(`INSERT INTO work_orders (id, title, status, start_date, intranet_advertiser_id, sales_id) VALUES ($1,$2,'reviewing','2026-11-01',$3,$4)`, [id, '계약' + cn, adv, cell]);
    const names = tabs.map(t => `CT${cn}_${t}`);
    for (const t of names) await link(id, 'SC', t);
    return { id, adv, names };
  }
  const CT = [
    ['연결만', '', ['A'], [[0, 'S-1']]],
    ['칸만', 'S-9', ['A'], []],
    ['둘 다', 'S-9', ['A'], [[0, 'S-1']]],
    ['둘 다 없음', '', ['A'], []],
    ['삭제된 연결', '', ['A'], [[0, 'S-1', true]]],
    ['빈 sales_id 연결', '', ['A'], [[0, '']]],
    ['공백 sales_id 연결', '', ['A'], [[0, '   ']]],
    ['둘째 작업표에만 연결', '', ['A', 'B'], [[1, 'S-2']]],
  ];
  const ctMade = [];
  for (const [name, cell, tabs, links] of CT) {
    const o = await ctOrder(cell, tabs);
    for (const [ti, sales, del] of links) await settle('SC', o.names[ti], sales, del);
    ctMade.push([name, o]);
  }
  const feedCt = await feed.works(pool, { from: '2026-01-01' });
  for (const [name, o] of ctMade) {
    await ta(`T4c 현재 계약 — ${name}: 피드의 sales_id 가 null 인가 = 통로 unkeyed 가 1 인가`, async () => {
      const f = feedCt.find(r => r.work_order_id === o.id);
      assert.ok(f, '피드가 이 오더를 싣는다');
      const r = await hub.summarize(o.adv, { now: new Date('2026-12-28T03:00:00Z'), db: pool });
      assert.strictEqual(r.works.unkeyed, f.sales_id === null ? 1 : 0, `피드 sales_id=${JSON.stringify(f.sales_id)} / 통로 unkeyed=${r.works.unkeyed}`);
    });
  }
  await ta('T4c 현재 계약 — 경우의 참·거짓이 양쪽 다 있어 검사가 허공이 아니다', () => {
    const vals = ctMade.map(([, o]) => feedCt.find(r => r.work_order_id === o.id).sales_id === null);
    assert.ok(vals.includes(true) && vals.includes(false), JSON.stringify(vals));
  });

  await ta('T4a 공용 문장 — 통로 서비스는 workOrderTabs.js 의 WORK_ORDER_TABS_SQL 을 쓰고 순서 문장 사본을 갖고 있지 않다(결정 539)', () => {
    const SRC = fs.readFileSync(path.join(SERVER, 'src/services/hubSummary.service.js'), 'utf8');
    assert.ok(/WORK_ORDER_TABS_SQL/.test(SRC), '공용 문장을 쓴다');
    assert.ok(!/ORDER BY x\.work_order_id, x\.pri/.test(SRC), '순서 SQL 사본 금지(workOrderTabs.js 한 곳)');
    assert.ok(/\/\* hub:tabs \*\/\\n' \+ WORK_ORDER_TABS_SQL/.test(SRC), '꼬리표는 보내는 문장 맨 앞에 붙는다');
  });

  console.log(`\n  ${pass} passed, ${fail} failed\n`);
  if (fail) process.exit(1);
})().catch(e => { console.error(e); process.exit(1); });
