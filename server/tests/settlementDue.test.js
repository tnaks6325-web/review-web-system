/**
 * settlementDue.test.js — 광고주 화면 입금기한(결정 570 · migration 264) 서버 회귀가드.
 *
 * PGlite(진짜 SQL · 전체 마이그레이션) + 가짜 인트라넷으로 서비스·라우트를 그대로 실행한다. 운영 DB·외부 접속 0.
 *
 * 고정(개정 2 — 기준 = 수량 확정일):
 *  1. migration 264 두 번 적용 안전 · 기본 꺼짐 · 약속일 범위 · 확정일도 지정일도 없는 행 금지
 *  2. 모드(off/staff/on) × 역할(master·staff·광고주·브랜드) 노출표 — 'staff' 는 광고주 응답에 흔적 0
 *  3. 광고주에게 확정일·확정 가능 여부·확정한 사람·설정값 0
 *  4. 네 읽기 경로(업체관리·광고주 화면·작업보드 칸·직원 홈)가 같은 계약에 같은 날짜
 *  5. 확정도 지정도 없음·다 냄·계약 조회 실패·총비용 모름 = 기한 없음
 *  6. 직원 지정이 자동을 이기고, 지우면 돌아온다 · 확정 뒤 약속일을 바꾸면 따라 바뀐다
 *  7. 창: 확정 가능 판정(공유 계약·업체 밖 공유) · 정렬
 *  8. 저장: 키만 부분 변경 · 확정→취소→재확정 · 전체 거절과 롤백 · staff 는 설정 변경 403 · 광고주 403
 *  9. 기한 조회 실패는 fail-soft(정산·목록은 뜬다)
 *
 * 실행: node tests/settlementDue.test.js
 */
'use strict';
process.env.INTRANET_API_BASE = 'https://intranet.test';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');

const SERVER = path.join(__dirname, '..');
const MIG = path.join(SERVER, 'migrations');

let pass = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.stack || e)); process.exitCode = 1; }
}

/* ── 가짜 인트라넷 ─────────────────────────────────────────── */
const CONTRACTS = {
  S_SHARED: { total: 1100000, paid: 0 },
  S_PART: { total: 500000, paid: 100000 },
  S_PAID: { total: 300000, paid: 300000 },
  S_DOWN: { salesDown: true, total: 400000 },
  S_NOTOTAL: { total: 0, paid: 0 },
  S_OLD: { total: 200000, paid: 0 },
  S_NOSTART: { total: 100000, paid: 0 },
  S_QFAIL: { total: 700000, paid: 0, amount: 700000, quoteDown: true },
  S_CROSS: { total: 600000, paid: 0 },
  S_OTHER: { total: 900000, paid: 0 },
};
/* 홈 묶음 조회(결정 564): off = 404(하나씩 묻는다) · on = 정상 답 */
let batchMode = 'off', batchCalls = 0;
const batchItem = (id) => {
  const c = CONTRACTS[id];
  return {
    sales: c.gone ? null : { id, contract_number: 'C-' + id, amount: c.amount || 0, contract_amount: null, payment_status: '', payment_date: null,
      invoice_status: '', invoice_date: null, matched_bank_amount: c.paid || 0, matched_bank_date: null, sales_type: '', invoice_leg_amount: null },
    quotes: c.total ? [{ sales_id: id, quote_number: 'Q-' + id, status: 'accepted', quote_date: null, total_amount: c.total, plan_label: null, plan_selected: 0, created_at: null }] : [],
    invoices: [],
  };
};
global.fetch = async (url) => {
  const u = decodeURIComponent(String(url));
  const ok = (data) => ({ ok: true, status: 200, json: async () => ({ data }) });
  const many = u.match(/\/api\/review-web\/settlement-sources\?ids=(.+)$/);
  if (many && batchMode === 'on') {
    batchCalls++;
    return { ok: true, status: 200, json: async () => ({ ok: true, items: Object.fromEntries(many[1].split(',').map(id => [id, batchItem(id)])) }) };
  }
  let m = u.match(/\/api\/tables\/sales\/(S_[A-Z]+)/);
  if (m) {
    const c = CONTRACTS[m[1]];
    if (c.salesDown) throw new Error('intranet down');
    return ok({ id: m[1], contract_number: 'C-' + m[1], amount: c.amount || 0, matched_bank_amount: c.paid });
  }
  m = u.match(/\/api\/tables\/quotes\?where=sales_id=(S_[A-Z]+)/);
  if (m) {
    const c = CONTRACTS[m[1]];
    if (c.quoteDown) throw new Error('quotes down');
    return ok(c.total ? [{ id: 'q-' + m[1], quote_number: 'Q-' + m[1], status: 'accepted', total_amount: c.total }] : []);
  }
  if (/\/api\/tables\/tax_invoices/.test(u)) return ok([]);
  return { ok: false, status: 404, json: async () => ({}) };
};

(async () => {
  console.log('settlementDue');
  const db = new PGlite();
  for (const f of fs.readdirSync(MIG).filter(n => n.endsWith('.sql') && !n.startsWith('264_')).sort()) {
    try { await db.exec(fs.readFileSync(path.join(MIG, f), 'utf8')); } catch (_) { /* 확장 의존 표는 건너뛴다 */ }
  }
  const mig264 = fs.readFileSync(path.join(MIG, '264_settlement_due.sql'), 'utf8');
  await db.exec(mig264);
  await db.exec(mig264);

  let failOn = null;
  const log = [];
  const query = async (sql, params) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    log.push(s);
    if (failOn && failOn.test(s)) throw new Error('injected failure');
    const r = await db.query(sql, params || []);
    return { rows: r.rows, rowCount: r.affectedRows != null && r.affectedRows > 0 ? r.affectedRows : r.rows.length };
  };
  const pool = require('../src/db/pool');
  pool.query = query;
  pool.connect = async () => ({ query, release() {} });
  const { logger } = require('../src/utils/logger');
  const warns = [];
  logger.warn = (m) => { warns.push(String(m)); };
  logger.info = () => {};

  const svc = require('../src/services/trackB.service');
  const due = require('../src/services/settlementDue.service');
  const router = require('../src/routes/trackB.routes');
  const { dueState } = require('../src/utils/settlementDue');
  const { kstToday } = require('../src/utils/blogPurchaseDate');
  const stateOf = (d) => dueState(d, kstToday());

  /* ── 가짜 데이터 ── */
  const WORKS = [   // [탭, gid, 시트, 계약, 시작일, 정원, 구매(채워진 줄), 리뷰 제출]
    ['작업A1', '1', 'SH', 'S_SHARED', '2027-01-20', 100, 100, 100],
    ['작업A2', '2', 'SH', 'S_SHARED', '2027-01-05', 50, 50, 49],   // A1·A2 둘 다 확정 가능
    ['작업B', '3', 'SH', 'S_PART', '2027-01-16', 50, 40, 27],      // 확정 불가
    ['작업C', '4', 'SH', 'S_PAID', '2027-01-05', 10, 10, 10],
    ['작업D', '5', 'SH', 'S_DOWN', '2027-01-05', 10, 10, 10],
    ['작업E', '6', 'SH', 'S_NOTOTAL', '2027-01-05', 10, 0, 0],
    ['작업F', '7', 'SH', 'S_OLD', '2026-12-01', 100, 100, 99],     // 확정 가능
    ['작업G', '8', 'SH', null, '2027-01-05', 10, 10, 10],          // 계약 없음
    ['작업H', '9', 'SH', 'S_NOSTART', null, null, 0, 0],           // 발주 없음 = 시작일·정원 모름
    ['작업Q', '10', 'SH', 'S_QFAIL', '2027-01-05', 10, 0, 0],      // 견적 조회 실패 = 총비용 모름
    ['작업X', '12', 'SH', 'S_CROSS', '2027-01-25', 10, 10, 10],    // 다른 업체 작업과 계약 공유
    ['남의작업', '11', 'SH2', 'S_OTHER', '2027-01-05', 10, 10, 10],
    ['남의공유', '13', 'SH2', 'S_CROSS', '2027-01-05', 10, 10, 10],
  ];
  await db.exec(`
    INSERT INTO advertisers (id, name) VALUES ('adv1', '가짜업체'), ('adv2', '다른업체');
    INSERT INTO advertiser_campaigns (advertiser_id, sheet_id, tab_gid) VALUES ('adv1', 'SH', NULL), ('adv2', 'SH2', NULL);
    INSERT INTO trackb_brands (id, advertiser_id, name, link_token, settlement_visible) VALUES ('brd1', 'adv1', '가짜브랜드', 'tok1', TRUE);
    INSERT INTO trackb_brand_tab_map (brand_id, advertiser_id, sheet_id, tab_name) VALUES ('brd1', 'adv1', 'SH', '작업A1');`);
  let i = 0;
  for (const [tab, gid, sheet, sales, start, target, filled, submitted] of WORKS) {
    i++;
    await query(`INSERT INTO raw_sheet_tabs (sheet_id, spreadsheet_title, tab_gid, tab_name, row_count, is_system_tab) VALUES ($1,'가짜 시트',$2,$3,0,FALSE)`, [sheet, gid, tab]);
    await query(`INSERT INTO tab_configs (sheet_id, tab_name, tab_gid) VALUES ($1,$2,$3)`, [sheet, tab, gid]);
    await query(`INSERT INTO index_master (sheet_id, tab_name, tab_gid, status) VALUES ($1,$2,$3,'active')`, [sheet, tab, gid]);
    if (sales) await query(`INSERT INTO trackb_settlement_links (sheet_id, tab_name, sales_id, contract_number, linked_by) VALUES ($1,$2,$3,$4,'tester')`, [sheet, tab, sales, 'C-' + sales]);
    if (start) await query(`INSERT INTO work_orders (id, title, start_date, recruit_count, linked_tab_sheet_id, linked_tab_name) VALUES ($1,$2,$3,$4,$5,$6)`, ['wo' + i, tab, start, target, sheet, tab]);
    if (filled) await query(
      `INSERT INTO campaign_participants (sheet_id, tab_name, tab_gid, seq, reviewer_name, submit_col, row_json)
       SELECT $1, $2, $3, g, '사람' || g, '리뷰제출', CASE WHEN g <= $5::int THEN '{"리뷰제출":"O"}'::jsonb ELSE '{}'::jsonb END
         FROM generate_series(1, $4::int) g`, [sheet, tab, gid, filled, submitted]);
  }

  const setPref = (mode, payFirst = 0, paySecond = 15) => query(
    `INSERT INTO trackb_advertiser_prefs (advertiser_id, due_mode, due_pay_first, due_pay_second) VALUES ('adv1',$1,$2,$3)
     ON CONFLICT (advertiser_id) DO UPDATE SET due_mode=$1, due_pay_first=$2, due_pay_second=$3`, [mode, payFirst, paySecond]);
  const clearDue = () => query('DELETE FROM trackb_settlement_due');
  const confirmRow = (sales, on, who = '만두') => query(
    `INSERT INTO trackb_settlement_due (sales_id, confirmed_on, confirmed_by) VALUES ($1,$2::date,$3)`, [sales, on, who]);
  const manualRow = (sales, date, who = '만두') => query(
    `INSERT INTO trackb_settlement_due (sales_id, due_date, set_by) VALUES ($1,$2::date,$3)
     ON CONFLICT (sales_id) DO UPDATE SET due_date=$2::date, set_by=$3`, [sales, date, who]);
  /* 읽기 시험의 기본 확정: S_SHARED 1/11 → 1/29 · S_PART 1/18 → 2/15 */
  const seedConfirmed = async () => { await clearDue(); await confirmRow('S_SHARED', '2027-01-11'); await confirmRow('S_PART', '2027-01-18'); };

  /* 네 읽기 경로를 작업 이름 → 정산 조각으로 */
  const byTab = (rows) => new Map(rows.map(r => [r.tabName, r]));
  const summary = async () => byTab(await svc.settlementSummaryForAdvertiser({ advertiserId: 'adv1' }));
  const lens = async (brandId = null) => svc.advertiserWorkSummary({ advertiserId: 'adv1', brandId });
  const lensMap = async (brandId = null) => byTab((await lens(brandId)).items.map(x => ({ tabName: x.tabName, ...(x.settlement || {}) })));
  const forTab = (tab, role, extra = {}) => svc.settlementForTab({ sheetId: 'SH', tabName: tab, role, advertiserId: role === 'advertiser' ? 'adv1' : null, ...extra });
  const home = async (role = 'master') => byTab(await svc.homeSettlementSummary({ role, staffName: '직원', force: true, includeParticipantTabs: true }));
  const pick = (o) => (o && o.dueDate ? [o.dueDate, o.dueState, o.dueSource] : null);
  const noDueWords = (v, label) => assert.ok(!/due|confirmed|"ready"|payFirst|paySecond/i.test(JSON.stringify(v)),
    `${label}: 기한 흔적 ${JSON.stringify(v).match(/.{0,30}(due|confirmed|"ready"|payFirst|paySecond).{0,30}/i)}`);
  const fourDates = async (tab) => [
    (await summary()).get(tab).dueDate, (await lensMap()).get(tab).dueDate,
    (await forTab(tab, 'master')).dueDate, (await home()).get(tab).dueDate,
  ];

  await t('migration 264: 두 번 적용 · 기본 off/말일/15일 · 범위 · 빈 행 금지 · 새 표에 sheet/tab/업체 칸 없음', async () => {
    await query(`INSERT INTO trackb_advertiser_prefs (advertiser_id) VALUES ('adv_default')`);
    const r = (await query(`SELECT due_mode, due_pay_first, due_pay_second FROM trackb_advertiser_prefs WHERE advertiser_id='adv_default'`)).rows[0];
    assert.deepStrictEqual([r.due_mode, r.due_pay_first, r.due_pay_second], ['off', 0, 15]);
    const set = (col, v) => query(`UPDATE trackb_advertiser_prefs SET ${col}=$1 WHERE advertiser_id='adv_default'`, [v]);
    await assert.rejects(() => set('due_mode', 'x'));
    for (const v of [15, 29, -1, 1]) await assert.rejects(() => set('due_pay_first', v), undefined, 'first ' + v);
    for (const v of [29, -1]) await assert.rejects(() => set('due_pay_second', v), undefined, 'second ' + v);
    for (const v of [16, 28, 0]) await set('due_pay_first', v);
    for (const v of [0, 1, 28]) await set('due_pay_second', v);
    await assert.rejects(() => query(`INSERT INTO trackb_settlement_due (sales_id) VALUES ('empty')`), undefined, '확정일도 지정일도 없는 행');
    const cols = async (table) => (await query(`SELECT column_name FROM information_schema.columns WHERE table_name=$1 ORDER BY column_name`, [table])).rows.map(c => c.column_name);
    assert.deepStrictEqual(await cols('trackb_settlement_due'), ['confirmed_by', 'confirmed_on', 'due_date', 'sales_id', 'set_at', 'set_by']);
    assert.ok(!(await cols('trackb_advertiser_prefs')).includes('due_rule_from'), '적용 시작일 칸은 없앴다');
    assert.ok(!/\b(DROP|DELETE|UPDATE|TRUNCATE)\b/i.test(mig264.replace(/--.*$/gm, '')), '가산 전용');
    const idx = fs.readFileSync(path.join(SERVER, 'index.js'), 'utf8');
    for (const [tb, c] of [['trackb_advertiser_prefs', 'due_mode'], ['trackb_advertiser_prefs', 'due_pay_first'], ['trackb_advertiser_prefs', 'due_pay_second'],
      ['trackb_settlement_due', 'confirmed_on'], ['trackb_settlement_due', 'due_date']])
      assert.ok(new RegExp(`\\['${tb}', '${c}'\\]`).test(idx), `REQUIRED_SCHEMA ${tb}.${c}`);
    assert.ok(!/due_rule_from/.test(idx), 'REQUIRED_SCHEMA 에 없앤 칸이 남지 않는다');
  });

  await t('모드 off(행 없음): 확정해 둔 계약이 있어도 네 경로 모두 기한 없음', async () => {
    await seedConfirmed();
    assert.strictEqual(pick((await summary()).get('작업A1')), null);
    noDueWords(await lens(), '광고주 화면');
    noDueWords(await forTab('작업A1', 'master'), '작업보드 master');
    noDueWords(await forTab('작업A1', 'advertiser'), '작업보드 광고주');
    noDueWords([...(await home()).values()], '직원 홈');
  });

  await t("모드 staff: 내부는 보이고 광고주·브랜드 응답엔 흔적 0", async () => {
    await setPref('staff'); await seedConfirmed();
    const want = ['2027-01-29', stateOf('2027-01-29'), 'auto'];
    assert.deepStrictEqual(pick((await summary()).get('작업A1')), want);
    for (const role of ['master', 'admin', 'staff']) assert.deepStrictEqual(pick(await forTab('작업A1', role)), want, role);
    for (const role of ['master', 'staff']) {
      const h = (await home(role)).get('작업A1');
      assert.deepStrictEqual([h.dueDate, h.dueState], want.slice(0, 2), '직원 홈 ' + role);
    }
    noDueWords(await lens(), '광고주 화면');
    noDueWords(await lens('brd1'), '브랜드 화면');
    noDueWords(await forTab('작업A1', 'advertiser'), '작업보드 광고주');
    noDueWords(await forTab('작업A1', 'advertiser', { brandId: 'brd1' }), '작업보드 브랜드');
  });

  await t("모드 on: 광고주는 날짜·상태만(확정일·확정 가능·확정자·설정값 0) · 브랜드는 흔적 0 · 네 경로 같은 날짜", async () => {
    await setPref('on'); await seedConfirmed();
    const d = '2027-01-29', s = stateOf(d);
    const adv = await lensMap();
    for (const tab of ['작업A1', '작업A2']) assert.deepStrictEqual([adv.get(tab).dueDate, adv.get(tab).dueState], [d, s], tab);
    const card = await forTab('작업A1', 'advertiser');
    assert.deepStrictEqual([card.dueDate, card.dueState], [d, s]);
    /* 작업 칸 응답에는 salesId 가 원래부터 실린다(결정 570 이전 계약) — 그 키 하나만 빼고 나머지를 검사한다. */
    const { salesId, ...cardRest } = card;
    assert.strictEqual(salesId, 'S_SHARED');
    for (const [label, v] of [['목록', await lens()], ['칸', cardRest]]) {
      const json = JSON.stringify(v);
      assert.ok(!/dueSource|due_mode|dueMode|set_by|confirmed|"ready"|payFirst|paySecond|due_pay|salesId|sales_id/.test(json),
        `${label}: 내부 키 ${json.match(/.{0,30}(dueSource|confirmed|"ready"|payFirst|salesId).{0,30}/)}`);
      assert.ok(!json.includes('2027-01-11') && !json.includes('만두'), label + ': 확정일·확정자 값');
    }
    assert.ok(!/dueSource|confirmed|"ready"|payFirst|paySecond|due_pay/.test(JSON.stringify(card)), '광고주 칸에 내부 키 없음');
    assert.ok(!('dueSource' in card), '광고주 칸에 출처 없음');
    assert.deepStrictEqual(await fourDates('작업A1'), [d, d, d, d]);
    assert.deepStrictEqual(await fourDates('작업B'), ['2027-02-15', '2027-02-15', '2027-02-15', '2027-02-15']);
    noDueWords(await lens('brd1'), '브랜드 화면');
    noDueWords(await forTab('작업A1', 'advertiser', { brandId: 'brd1' }), '작업보드 브랜드');
  });

  await t('모드 on 이어도 정산 노출을 끈 업체의 광고주에겐 없다 · 내 작업이 아닌 칸에도 없다', async () => {
    await query(`UPDATE trackb_advertiser_prefs SET settlement_visible=FALSE WHERE advertiser_id='adv1'`);
    noDueWords(await lens(), '노출 끔 목록');
    noDueWords(await forTab('작업A1', 'advertiser'), '노출 끔 칸');
    await query(`UPDATE trackb_advertiser_prefs SET settlement_visible=TRUE WHERE advertiser_id='adv1'`);
    noDueWords(await svc.settlementForTab({ sheetId: 'SH2', tabName: '남의작업', role: 'advertiser', advertiserId: 'adv1' }), '남의 작업');
  });

  await t('확정일도 직원 지정도 없으면 기한 없음 — 작업 시작일로 만들지 않는다(네 경로)', async () => {
    await setPref('on'); await clearDue();
    noDueWords([...(await summary()).values()], '업체관리');
    noDueWords(await lens(), '광고주 화면');
    noDueWords(await forTab('작업A1', 'master'), '작업보드');
    noDueWords([...(await home()).values()], '직원 홈');
  });

  await t('다 냄 · 계약 조회 실패 · 총비용 모름(견적 조회 실패 포함)은 확정·지정이 있어도 기한 없음(네 경로)', async () => {
    await clearDue();
    for (const s of ['S_PAID', 'S_DOWN', 'S_NOTOTAL', 'S_QFAIL']) await confirmRow(s, '2027-01-11');
    await manualRow('S_PAID', '2099-03-02'); await manualRow('S_NOTOTAL', '2099-03-02');
    await confirmRow('S_PART', '2027-01-18');
    const sum = await summary(), adv = await lensMap(), h = await home();
    for (const tab of ['작업C', '작업D', '작업E', '작업Q']) {
      for (const [label, m] of [['업체관리', sum], ['광고주', adv], ['홈', h]]) assert.ok(!m.get(tab).dueDate, `${label} ${tab} → ${m.get(tab).dueDate}`);
      assert.ok(!(await forTab(tab, 'master')).dueDate, '작업보드 ' + tab);
    }
    assert.strictEqual(sum.get('작업D').proxyDown, true);
    assert.strictEqual(h.get('작업B').dueDate, '2027-02-15', '일부만 낸 계약은 기한이 있다');
  });

  await t('직원 지정이 자동을 이기고(확정 전 계약 포함), 지우면 돌아온다', async () => {
    await seedConfirmed();
    await manualRow('S_SHARED', '2099-03-02'); await manualRow('S_NOSTART', '2000-01-10');
    const sum = await summary();
    assert.deepStrictEqual(pick(sum.get('작업A2')), ['2099-03-02', 'ok', 'manual']);
    assert.deepStrictEqual(pick(sum.get('작업H')), ['2000-01-10', 'over', 'manual']);
    assert.deepStrictEqual(await fourDates('작업A1'), ['2099-03-02', '2099-03-02', '2099-03-02', '2099-03-02']);
    assert.ok(!JSON.stringify(await lens()).includes('만두'), '지정한 사람은 광고주에게 안 나간다');
    await query(`UPDATE trackb_settlement_due SET due_date=NULL, set_by='' WHERE sales_id='S_SHARED'`);
    assert.deepStrictEqual(pick((await summary()).get('작업A2')), ['2027-01-29', stateOf('2027-01-29'), 'auto']);
  });

  await t('확정 뒤 업체 약속일을 바꾸면 이미 확정한 계약의 입금일도 네 경로에서 함께 바뀐다(직접 정한 날은 그대로)', async () => {
    await setPref('on'); await seedConfirmed();
    await setPref('on', 25, 10);
    assert.deepStrictEqual(await fourDates('작업A1'), ['2027-01-25', '2027-01-25', '2027-01-25', '2027-01-25']);
    assert.deepStrictEqual(await fourDates('작업B'), ['2027-02-10', '2027-02-10', '2027-02-10', '2027-02-10']);
    await manualRow('S_SHARED', '2099-03-02');
    assert.strictEqual((await summary()).get('작업A1').dueDate, '2099-03-02');
    await setPref('on');
  });

  await t('직원 홈은 업체 수와 관계없이 기한 질의 수가 같다(N+1 금지) · 시작일 질의는 더 하지 않는다', async () => {
    await seedConfirmed();
    await query(`INSERT INTO trackb_advertiser_prefs (advertiser_id, due_mode) VALUES ('adv2','on')`);
    await confirmRow('S_OTHER', '2027-01-11');
    const from = log.length;
    const h = await home();
    const q = log.slice(from);
    assert.strictEqual(h.get('남의작업').dueDate, '2027-01-29');
    assert.strictEqual(q.filter(s => /due_mode/.test(s)).length, 1, '업체 설정 질의 1회');
    assert.strictEqual(q.filter(s => /FROM trackb_settlement_due/.test(s)).length, 1, '확정·지정 질의 1회');
    assert.strictEqual(q.filter(s => /MIN\(wo\.start_date\)/.test(s)).length, 0, '시작일 질의 없음');
    await query(`DELETE FROM trackb_advertiser_prefs WHERE advertiser_id='adv2'`);
  });

  await t('기한 조회 실패는 fail-soft — 네 경로의 정산은 그대로, 기한만 빠지고 경고를 남긴다', async () => {
    await setPref('on'); await seedConfirmed();
    for (const re of [/FROM trackb_settlement_due/, /due_mode/]) {
      failOn = re; warns.length = 0;
      try {
        const sum = await summary();
        assert.strictEqual(sum.get('작업A1').totalCost, 1100000); noDueWords([...sum.values()], '업체관리 ' + re);
        const adv = await lensMap();
        assert.strictEqual(adv.get('작업A1').totalCost, 1100000); noDueWords([...adv.values()], '광고주 ' + re);
        const card = await forTab('작업A1', 'master');
        assert.strictEqual(card.totalCost, 1100000); noDueWords(card, '작업보드 ' + re);
        const h = await home();
        assert.strictEqual(h.get('작업A1').totalCost, 1100000); noDueWords([...h.values()], '홈 ' + re);
        assert.ok(warns.some(w => /입금기한/.test(w)), '경고 ' + re);
      } finally { failOn = null; }
    }
  });

  await t('계약 조회가 실패해 옛 값을 쓰는 동안에는 기한 없음(네 경로·창) — 금액은 종전 값, 새 표시 없음, 돌아오면 기한도 돌아온다', async () => {
    await setPref('on'); await seedConfirmed();
    const realNow = Date.now;
    let skew = 61 * 1000;                       // 계약 20초·홈 60초 저장분을 넘긴다
    Date.now = () => realNow() + skew;
    const read = async () => ({
      업체관리: (await summary()).get('작업A1'),
      광고주: (await lensMap()).get('작업A1'),
      작업칸: await forTab('작업A1', 'master'),
      광고주칸: await forTab('작업A1', 'advertiser'),
      홈: (await home()).get('작업A1'),
    });
    const noDue = ({ dueDate, dueState, dueSource, ...others }) => others;
    const win = async () => (await due.getAdvertiserDue({ advertiserId: 'adv1', role: 'master' }));
    const winRow = (w) => w.items.find(x => x.tabName === '작업A2');
    try {
      const before = await read(), wBefore = await win();
      for (const [label, v] of Object.entries(before)) assert.strictEqual(v.dueDate, '2027-01-29', '정상 조회 ' + label);
      assert.strictEqual(winRow(wBefore).dueState, stateOf('2027-01-29'));

      skew += 61 * 1000; CONTRACTS.S_SHARED.salesDown = true;
      const down = await read();
      for (const [label, v] of Object.entries(down)) {
        assert.ok(!('dueDate' in v) && !('dueState' in v) && !('dueSource' in v), `${label}: 옛 값인데 기한이 나감 ${v.dueDate} ${v.dueState}`);
        assert.deepStrictEqual(v, noDue(before[label]), label + ': 기한 말고는 종전 그대로(옛 값 유지 · 새 표시 없음)');
      }
      assert.strictEqual((await home()).get('작업B').dueDate, '2027-02-15', '조회된 다른 계약은 기한이 있다');

      const w = await win();
      assert.deepStrictEqual(winRow(w), { ...winRow(wBefore), dueState: null }, '창: 확정일·날짜·금액은 그대로, 상태만 없음');
      assert.strictEqual(w.proxyDownCount, wBefore.proxyDownCount, '옛 값이 있는 계약은 창에서 빠지지 않는다');
      await manualRow('S_SHARED', '2000-01-10');
      const m = winRow(await win());
      assert.deepStrictEqual([m.confirmedOn, m.dueDate, m.dueState, m.dueSource], ['2027-01-11', '2000-01-10', null, 'manual']);
      assert.ok(!(await summary()).get('작업A1').dueDate, '직접 정한 날이 지났어도 옛 값이면 「지남」이라 하지 않는다');

      skew += 61 * 1000; CONTRACTS.S_SHARED.salesDown = false;
      for (const [label, v] of Object.entries(await read())) assert.deepStrictEqual([v.dueDate, v.dueState], ['2000-01-10', 'over'], '복구 뒤 ' + label);
      assert.strictEqual(winRow(await win()).dueState, 'over');
    } finally {
      CONTRACTS.S_SHARED.salesDown = false;
      Date.now = realNow;
      svc.clearHomeSettlementCache();
    }
  });

  await t('견적 조회만 실패해 옛 견적을 쓰는 동안에도 기한 없음(네 경로·창) — 견적이 낮아져 다 낸 계약을 「지남」이라 하지 않는다', async () => {
    await setPref('on'); await seedConfirmed(); await manualRow('S_SHARED', '2000-01-10');
    const realNow = Date.now;
    let skew = 6 * 60 * 1000;                   // 앞 시험이 앞당긴 시각에 저장한 값보다 뒤로
    Date.now = () => realNow() + skew;
    const C = CONTRACTS.S_SHARED, was = { ...C };
    const read = async () => ({
      업체관리: (await summary()).get('작업A1'),
      광고주: (await lensMap()).get('작업A1'),
      작업칸: await forTab('작업A1', 'master'),
      홈: (await home()).get('작업A1'),
    });
    const win = async () => (await due.getAdvertiserDue({ advertiserId: 'adv1', role: 'master' })).items.find(x => x.tabName === '작업A2');
    try {
      for (const [label, v] of Object.entries(await read())) assert.strictEqual(v.dueState, 'over', '정상 조회 ' + label);
      assert.strictEqual((await win()).dueState, 'over');

      skew += 61 * 1000; Object.assign(C, { total: 1000000, paid: 1000000, quoteDown: true });
      for (const [label, v] of Object.entries(await read())) {
        assert.strictEqual(v.totalCost, 1100000, label + ': 금액은 옛 견적 그대로');
        assert.ok(!('dueDate' in v) && !('dueState' in v), `${label}: 옛 견적인데 기한이 나감 ${v.dueDate} ${v.dueState}`);
      }
      const w = await win();
      assert.deepStrictEqual([w.confirmedOn, w.dueDate, w.dueState], ['2027-01-11', '2000-01-10', null], '창: 넣은 날짜는 그대로, 상태만 없음');

      skew += 61 * 1000; Object.assign(C, was, { quoteDown: false });
      for (const [label, v] of Object.entries(await read())) assert.strictEqual(v.dueState, 'over', '복구 뒤 ' + label);
    } finally {
      Object.assign(C, was); delete C.quoteDown;
      Date.now = realNow;
      svc.clearHomeSettlementCache();
    }
  });

  await t('홈 묶음 조회: 되면 기한이 있고, 묶음과 계약 조회가 끊겨 마지막 값을 쓰면 기한만 없고, 돌아오면 다시 있다', async () => {
    await setPref('on'); await seedConfirmed();
    const realNow = Date.now;
    let skew = 20 * 60 * 1000;                  // 앞 시험이 앞당긴 시각에 저장한 계약 값보다 뒤로
    Date.now = () => realNow() + skew;
    const noDue = ({ dueDate, dueState, dueSource, ...others }) => others;
    try {
      batchMode = 'on'; batchCalls = 0;
      const before = await home();
      assert.ok(batchCalls > 0, '묶음으로 물었다');
      assert.strictEqual(before.get('작업A1').dueDate, '2027-01-29');
      assert.strictEqual(before.get('작업B').dueDate, '2027-02-15');
      assert.ok(!before.get('작업C').dueDate, '다 낸 계약은 묶음으로도 기한 없음');

      skew += 61 * 1000; batchMode = 'off'; CONTRACTS.S_SHARED.salesDown = true;
      const down = (await home()).get('작업A1');
      assert.ok(!('dueDate' in down) && !('dueState' in down) && !('dueSource' in down), '마지막 값인데 기한이 나감 ' + down.dueDate);
      assert.deepStrictEqual(down, noDue(before.get('작업A1')), '금액·상태는 마지막 값 그대로');

      skew += 61 * 1000; batchMode = 'on'; CONTRACTS.S_SHARED.salesDown = false;
      assert.strictEqual((await home()).get('작업A1').dueDate, '2027-01-29', '복구 뒤');

      skew += 61 * 1000; CONTRACTS.S_SHARED.gone = true;
      const gone = (await home()).get('작업A1');
      assert.strictEqual(gone.totalCost, 1100000, '견적은 그대로 온다');
      noDueWords(gone, '묶음에서 계약이 없다고 온 경우');
    } finally {
      batchMode = 'off'; CONTRACTS.S_SHARED.salesDown = false; delete CONTRACTS.S_SHARED.gone;
      Date.now = realNow;
      svc.clearHomeSettlementCache();
    }
  });

  /* ── 라우트 ── */
  const layer = (method) => router.stack.find(l => l.route && l.route.path === '/advertiser-due' && l.route.methods[method]);
  const call = async (method, role, { query: qs = {}, body = {}, name = '직원' } = {}) => {
    const stack = layer(method).route.stack.map(s => s.handle);
    let code = 200, out = null;
    const res = { status(c) { code = c; return this; }, json(b) { out = b; return this; } };
    const req = { admin: { role, name, advertiser_id: role === 'advertiser' ? 'adv1' : undefined }, query: qs, body };
    let went = false;
    await stack[1](req, res, () => { went = true; });   // internalMiddleware
    if (went) await stack[stack.length - 1](req, res, (e) => { throw e; });
    return { code, body: out };
  };
  const get = (role = 'master') => call('get', role, { query: { advertiserId: 'adv1' } });
  const post = (body, role = 'master', name) => call('post', role, { body: { advertiserId: 'adv1', ...body }, name });
  const stored = async () => ({
    pref: (await query(`SELECT due_mode AS mode, due_pay_first AS first, due_pay_second AS second FROM trackb_advertiser_prefs WHERE advertiser_id='adv1'`)).rows[0] || null,
    due: (await query(`SELECT sales_id, confirmed_on::text AS c, confirmed_by, due_date::text AS d, set_by FROM trackb_settlement_due ORDER BY sales_id`))
      .rows.map(r => [r.sales_id, r.c, r.confirmed_by, r.d, r.set_by]),
  });
  const row = (r, tab) => r.body.items.find(x => x.tabName === tab);
  const B = (patch) => ({ sheetId: 'SH', tabName: '작업B', ...patch });

  await t('라우트 게이트: 로그인 + 내부 직원만 · 광고주 403', async () => {
    for (const m of ['get', 'post']) {
      assert.ok(layer(m), m + ' 라우트');
      assert.deepStrictEqual(layer(m).route.stack.slice(0, 2).map(s => s.name), ['authMiddleware', 'internalMiddleware']);
    }
    assert.strictEqual((await get('advertiser')).code, 403);
    assert.strictEqual((await post({ mode: 'off' }, 'advertiser')).code, 403);
    assert.strictEqual((await call('get', 'master', { query: {} })).code, 400);
    assert.strictEqual((await call('post', 'master', { body: {} })).code, 400);
  });

  await t('GET: 미수 계약만 계약당 한 줄 · 합계·확정 가능 · 확정 가능 → 확정 전 → 확정됨 순 · salesId 없음', async () => {
    await setPref('staff'); await clearDue();
    const r = await get();
    assert.strictEqual(r.code, 200);
    assert.deepStrictEqual(Object.keys(r.body).sort(), ['canChangeMode', 'items', 'mode', 'ok', 'payFirst', 'paySecond', 'proxyDownCount']);
    assert.deepStrictEqual([r.body.ok, r.body.mode, r.body.payFirst, r.body.paySecond, r.body.canChangeMode], [true, 'staff', 0, 15, true]);
    assert.deepStrictEqual(r.body.items.map(x => x.tabName), ['작업F', '작업A2', '작업E', '작업Q', '작업B', '작업X', '작업H'],
      '확정 가능(시작일 순) → 확정 전(시작일·이름, 시작일 없는 것 뒤) · 다 낸 C·조회 실패 D·계약 없는 G·공유 A1 제외');
    assert.strictEqual(r.body.proxyDownCount, 1);
    assert.deepStrictEqual(row(r, '작업A2'), { sheetId: 'SH', tabName: '작업A2', displayName: '', startDate: '2027-01-05',
      target: 150, filled: 150, submitted: 149, ready: true, confirmedOn: null, totalCost: 1100000, rest: 1100000,
      dueDate: null, dueState: null, dueSource: null, autoDate: null, sharedTabCount: 2 });
    assert.deepStrictEqual([row(r, '작업B').ready, row(r, '작업B').rest, row(r, '작업B').filled, row(r, '작업B').submitted], [false, 400000, 40, 27]);
    assert.deepStrictEqual([row(r, '작업X').ready, row(r, '작업X').sharedTabCount, row(r, '작업X').target], [false, 2, 10], '업체 밖 작업도 쓰는 계약은 확정 가능이 아니다');
    assert.deepStrictEqual([row(r, '작업H').ready, row(r, '작업H').target, row(r, '작업H').startDate], [false, null, null], '정원을 모르면 null');
    assert.deepStrictEqual([row(r, '작업E').totalCost, row(r, '작업E').rest], [null, null]);
    assert.ok(!/salesId|sales_id|S_SHARED"|S_PART"/.test(JSON.stringify(r.body)));
    assert.strictEqual((await get('staff')).body.canChangeMode, false);
    assert.strictEqual((await get('admin')).body.canChangeMode, true);

    // 업체 화면과 같은 출처(정원 · 채워진 줄 · 제출)
    const adv = byTab((await lens()).items);
    for (const tab of ['작업F', '작업B']) assert.deepStrictEqual([row(r, tab).target, row(r, tab).filled, row(r, tab).submitted],
      [adv.get(tab).target, adv.get(tab).filled, adv.get(tab).submitted], tab);

    // 확정됨은 뒤로, 그 안에서는 입금일 순
    await confirmRow('S_PART', '2027-01-11'); await confirmRow('S_SHARED', '2027-01-18');
    assert.deepStrictEqual((await get()).body.items.map(x => x.tabName), ['작업F', '작업E', '작업Q', '작업X', '작업H', '작업B', '작업A2']);
  });

  await t('GET: 공유 계약은 모든 작업이 각각 확정 가능일 때만 ready(합계로 메우지 않는다)', async () => {
    await clearDue();
    /* A1 은 3줄 모자라고(확정 불가) A2 는 5줄 넘친다 — 합계(152·151 / 150)만 보면 확정 가능해 보이는 상황.
       제출 표시는 참여 기록이 붙들고 있어 칸 값이 아니라 줄 자체를 빼고 더한다. */
    await query(`UPDATE campaign_participants SET deleted_at=NOW() WHERE tab_name='작업A1' AND seq <= 3`);
    await query(`INSERT INTO campaign_participants (sheet_id, tab_name, tab_gid, seq, reviewer_name, submit_col, row_json)
       SELECT 'SH', '작업A2', '2', g, '추가' || g, '리뷰제출', '{"리뷰제출":"O"}'::jsonb FROM generate_series(101, 105) g`);
    try {
      const a = row(await get(), '작업A2');
      assert.deepStrictEqual([a.target, a.filled, a.submitted, a.ready], [150, 152, 151, false]);
    } finally {
      await query(`UPDATE campaign_participants SET deleted_at=NULL WHERE tab_name='작업A1' AND seq <= 3`);
      await query(`UPDATE campaign_participants SET deleted_at=NOW() WHERE tab_name='작업A2' AND seq > 100`);
    }
    const back = row(await get(), '작업A2');
    assert.deepStrictEqual([back.filled, back.submitted, back.ready], [150, 149, true]);
  });

  await t('GET: 총비용을 모르는 계약에 저장한 확정일·날짜는 창에 남되 상태는 말하지 않는다(읽기 화면엔 없다)', async () => {
    await clearDue(); await confirmRow('S_NOTOTAL', '2027-01-11');
    let e = row(await get(), '작업E');
    assert.deepStrictEqual([e.confirmedOn, e.dueDate, e.dueState, e.dueSource, e.autoDate], ['2027-01-11', '2027-01-29', null, 'auto', '2027-01-29']);
    await manualRow('S_NOTOTAL', '2000-01-10');
    e = row(await get(), '작업E');
    assert.deepStrictEqual([e.dueDate, e.dueState, e.dueSource, e.autoDate], ['2000-01-10', null, 'manual', '2027-01-29']);
    assert.ok(!(await summary()).get('작업E').dueDate);
  });

  await t('GET: 모드 off 여도 미리보기로 계산한다 · 조회 실패는 빈 값으로 덮지 않고 그대로 올린다', async () => {
    await setPref('off'); await seedConfirmed();
    const r = await get();
    assert.strictEqual(r.body.mode, 'off');
    assert.strictEqual(row(r, '작업A2').dueDate, '2027-01-29');
    noDueWords([...(await summary()).values()], '끈 업체의 업체관리');
    failOn = /FROM trackb_settlement_due/;
    try { await assert.rejects(() => due.getAdvertiserDue({ advertiserId: 'adv1', role: 'master' })); }
    finally { failOn = null; }
  });

  await t('POST: 방식·약속일은 master/admin 만 — staff 는 403, 함께 보낸 확정도 저장 안 됨 · 안 보낸 값은 그대로', async () => {
    await setPref('staff'); await clearDue();
    const before = await stored();
    for (const body of [{ mode: 'on' }, { payFirst: 25 }, { paySecond: 10 }, { payFirst: null }, { mode: 'on', changes: [B({ confirmedOn: '2026-01-12' })] }])
      assert.strictEqual((await post(body, 'staff')).code, 403, JSON.stringify(body));
    assert.deepStrictEqual(await stored(), before);
    const ok = await post({ mode: 'on', payFirst: 25 }, 'admin');
    assert.strictEqual(ok.code, 200, JSON.stringify(ok.body));
    assert.deepStrictEqual([ok.body.mode, ok.body.payFirst, ok.body.paySecond], ['on', 25, 15]);
    const keep = await post({ paySecond: 0 });
    assert.deepStrictEqual([keep.body.mode, keep.body.payFirst, keep.body.paySecond], ['on', 25, 0]);
    const back = await post({ payFirst: 0, changes: [] });
    assert.deepStrictEqual([back.body.mode, back.body.payFirst, back.body.paySecond], ['on', 0, 0]);
  });

  await t('POST: 방식·약속일이 범위 밖이면 400, 아무것도 저장 안 됨', async () => {
    await setPref('staff'); await clearDue();
    const before = await stored();
    const bads = [{ mode: 'x' }, { mode: null }, { payFirst: 15 }, { payFirst: 29 }, { payFirst: -1 }, { payFirst: 20.5 }, { payFirst: '25' }, { payFirst: null },
      { paySecond: 29 }, { paySecond: -1 }, { paySecond: '10' }, { paySecond: null }, { changes: 'x' }, { mode: 'on', payFirst: 15 },
      { mode: 'on', changes: [{ sheetId: 'SH2', tabName: '남의작업', confirmedOn: null }] }];
    for (const body of bads) {
      const r = await post(body);
      assert.strictEqual(r.code, 400, JSON.stringify(body));
      assert.ok(/[가-힣]/.test(r.body.error), '오류 문장 ' + JSON.stringify(body));
      assert.deepStrictEqual(await stored(), before, JSON.stringify(body) + ' 저장 없음');
    }
  });

  await t('POST: 새 업체 행을 만들어도 정산 노출 기본값은 그대로 · 약속일 기본값', async () => {
    const r = await call('post', 'master', { body: { advertiserId: 'adv2', mode: 'staff' } });
    assert.strictEqual(r.code, 200);
    const p = (await query(`SELECT settlement_visible, due_mode, due_pay_first, due_pay_second FROM trackb_advertiser_prefs WHERE advertiser_id='adv2'`)).rows[0];
    assert.deepStrictEqual([p.settlement_visible, p.due_mode, p.due_pay_first, p.due_pay_second], [true, 'staff', 0, 15]);
    await query(`DELETE FROM trackb_advertiser_prefs WHERE advertiser_id='adv2'`);
  });

  await t('POST: 확정 → 취소 → 재확정 (확정 불가 작업도 직원 판단으로 확정 · 확정자 기록)', async () => {
    await setPref('on'); await clearDue();
    let r = await post({ changes: [B({ confirmedOn: '2026-01-12' })] }, 'staff', '망고');
    assert.strictEqual(r.code, 200, JSON.stringify(r.body));
    assert.deepStrictEqual([row(r, '작업B').ready, row(r, '작업B').confirmedOn, row(r, '작업B').dueDate, row(r, '작업B').dueState, row(r, '작업B').dueSource],
      [false, '2026-01-12', '2026-01-30', 'over', 'auto']);
    assert.deepStrictEqual((await stored()).due, [['S_PART', '2026-01-12', '망고', null, '']]);
    r = await post({ changes: [B({ confirmedOn: null })] }, 'staff', '만두');
    assert.strictEqual(r.code, 200);
    assert.deepStrictEqual([row(r, '작업B').confirmedOn, row(r, '작업B').dueDate], [null, null]);
    assert.deepStrictEqual((await stored()).due, [], '둘 다 없으면 행을 지운다');
    noDueWords([...(await lensMap()).values()].filter(x => x.tabName === '작업B'), '취소 뒤 광고주');
    r = await post({ changes: [B({ confirmedOn: '2026-01-20' })] }, 'staff', '만두');
    assert.deepStrictEqual([row(r, '작업B').confirmedOn, row(r, '작업B').dueDate], ['2026-01-20', '2026-02-13']);
    assert.deepStrictEqual((await stored()).due, [['S_PART', '2026-01-20', '만두', null, '']]);
    assert.strictEqual((await post({ changes: [B({ confirmedOn: kstToday() })] }, 'staff')).code, 200, '오늘은 확정일로 받는다');
  });

  await t('POST: 보낸 키만 바꾼다(null = 지우기) · 지우면 확정자도 비운다 · 둘 다 비면 행 삭제', async () => {
    await clearDue();
    const rowsNow = async () => (await stored()).due;
    const send = async (patch, who) => { const r = await post({ changes: [B(patch)] }, 'staff', who); assert.strictEqual(r.code, 200, JSON.stringify(r.body)); return r; };
    await send({ confirmedOn: '2026-01-12' }, '망고');
    await send({ dueDate: '2099-03-02' }, '만두');
    assert.deepStrictEqual(await rowsNow(), [['S_PART', '2026-01-12', '망고', '2099-03-02', '만두']], '날짜만 보내면 확정은 그대로');
    await send({ confirmedOn: '2026-01-20' }, '갈비');
    assert.deepStrictEqual(await rowsNow(), [['S_PART', '2026-01-20', '갈비', '2099-03-02', '만두']], '확정일만 보내면 지정일·지정자는 그대로');
    let r = await send({ confirmedOn: null }, '갈비');
    assert.deepStrictEqual(await rowsNow(), [['S_PART', null, '', '2099-03-02', '만두']]);
    assert.deepStrictEqual([row(r, '작업B').confirmedOn, row(r, '작업B').dueDate, row(r, '작업B').dueSource, row(r, '작업B').autoDate], [null, '2099-03-02', 'manual', null]);
    await send({ confirmedOn: '2026-01-12' }, '망고');
    r = await send({ dueDate: null }, '갈비');
    assert.deepStrictEqual(await rowsNow(), [['S_PART', '2026-01-12', '망고', null, '']]);
    assert.strictEqual(row(r, '작업B').dueDate, '2026-01-30', '지정을 지우면 자동으로 돌아온다');
    await send({ confirmedOn: null, dueDate: null });
    assert.deepStrictEqual(await rowsNow(), []);
    await send({ dueDate: null });
    await send({ confirmedOn: null });
    assert.deepStrictEqual(await rowsNow(), [], '없는 것을 지워도 빈 행이 생기지 않는다');
    await send({ confirmedOn: '2026-01-12', dueDate: null }, '망고');
    assert.deepStrictEqual(await rowsNow(), [['S_PART', '2026-01-12', '망고', null, '']]);
    await send({ confirmedOn: null, dueDate: '2099-01-05' }, '만두');
    assert.deepStrictEqual(await rowsNow(), [['S_PART', null, '', '2099-01-05', '만두']]);
  });

  /* ★ 한계: PGlite 는 연결이 하나라 두 트랜잭션을 섞지 못한다. 여기서는 「두 사람이 저장 전 화면을 보고 차례로 저장」만
     증명한다(보낸 칸만 바꾸므로 뒤 저장이 앞 저장을 지우지 않는다). 진짜 동시 실행의 행 잠금(FOR UPDATE)·
     ON CONFLICT 경합은 실제 PostgreSQL 이 있어야 확인할 수 있고, 이 시험은 그것을 확인하지 않는다. */
  await t('POST: 두 사람이 같은 계약의 서로 다른 칸을 저장해도 둘 다 남는다(순서 무관)', async () => {
    const confirm = () => post({ changes: [B({ confirmedOn: '2026-01-12' })] }, 'staff', '망고');
    const manual = () => post({ changes: [B({ dueDate: '2099-03-02' })] }, 'staff', '만두');
    for (const [label, order] of [['확정 먼저', [confirm, manual]], ['입금일 먼저', [manual, confirm]]]) {
      await clearDue();
      for (const who of ['망고', '만두']) assert.strictEqual(row(await get('staff'), '작업B').confirmedOn, null, who + ' 는 빈 화면을 보고 시작');
      for (const save of order) assert.strictEqual((await save()).code, 200);
      assert.deepStrictEqual((await stored()).due, [['S_PART', '2026-01-12', '망고', '2099-03-02', '만두']], label);
    }
  });

  await t('POST: 같은 계약의 두 줄은 한 건 · 응답 모양 = GET · 홈 저장분을 비운다', async () => {
    await setPref('on'); await clearDue();
    const homeCached = () => svc.homeSettlementSummary({ role: 'staff', staffName: '직원', includeParticipantTabs: true }).then(byTab);
    await home();
    assert.ok(!(await homeCached()).get('작업A1').dueDate);
    const r = await post({ changes: [{ sheetId: 'SH', tabName: '작업A1', confirmedOn: '2026-01-12' }, { sheetId: 'SH', tabName: '작업A2', dueDate: '2099-04-01' }] }, 'staff', '망고');
    assert.strictEqual(r.code, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(Object.keys(r.body).sort(), Object.keys((await get('staff')).body).sort());
    assert.deepStrictEqual((await stored()).due, [['S_SHARED', '2026-01-12', '망고', '2099-04-01', '망고']]);
    assert.strictEqual((await homeCached()).get('작업A1').dueDate, '2099-04-01', '저장 뒤 60초 저장분이 남지 않는다');
    assert.strictEqual((await post({ changes: [{ sheetId: 'SH', tabName: '작업A1', dueDate: null }, { sheetId: 'SH', tabName: '작업A2', dueDate: null }] })).code, 200);
    assert.strictEqual((await homeCached()).get('작업A1').dueDate, '2026-01-30');
  });

  await t('POST: 잘못된 요청은 400 으로 전체 거절(맞는 줄도 저장 안 됨)', async () => {
    await setPref('staff'); await clearDue();
    const before = await stored();
    const good = B({ confirmedOn: '2026-01-12' });
    const tomorrow = new Date(Date.parse(kstToday() + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
    const A = (tab, patch) => ({ sheetId: 'SH', tabName: tab, ...patch });
    const bads = {
      '남의 업체 작업': [good, { sheetId: 'SH2', tabName: '남의작업', dueDate: '2099-01-05' }],
      '계약 없는 작업': [good, A('작업G', { confirmedOn: '2026-01-12' })],
      '없는 작업': [good, A('없음', { dueDate: '2099-01-05' })],
      '같은 계약 다른 지정일': [good, A('작업A1', { dueDate: '2099-01-05' }), A('작업A2', { dueDate: '2099-01-06' })],
      '같은 계약 다른 확정일': [good, A('작업A1', { confirmedOn: '2026-01-12' }), A('작업A2', { confirmedOn: '2026-01-13' })],
      '같은 계약 지정+삭제': [A('작업A1', { dueDate: null }), A('작업A2', { dueDate: '2099-01-06' })],
      '내일 확정': [A('작업F', { confirmedOn: tomorrow })],
      '없는 확정일': [good, A('작업F', { confirmedOn: '2026-02-30' })],
      '없는 지정일': [good, A('작업F', { dueDate: '2027-02-30' })],
      '빈 문자열 지정일': [B({ dueDate: '' })],
      '빈 문자열 확정일': [B({ confirmedOn: '' })],
      '숫자 확정일': [B({ confirmedOn: 20260112 })],
      '키 없음': [good, A('작업F', {})],
      '좌표 없음': [{ confirmedOn: '2026-01-12' }],
      '빈 줄': [null],
      '201줄': Array.from({ length: 201 }, () => good),
    };
    for (const [name, changes] of Object.entries(bads)) {
      const r = await post({ changes });
      assert.strictEqual(r.code, 400, name + ' → ' + JSON.stringify(r.body));
      assert.ok(/[가-힣]/.test(r.body.error), name + ' 오류 문장');
      assert.deepStrictEqual(await stored(), before, name + ' 저장 없음');
    }
  });

  await t('POST: 저장 도중 실패하면 설정·확정까지 전부 되돌린다(한 트랜잭션)', async () => {
    await setPref('staff'); await clearDue(); await confirmRow('S_OLD', '2026-01-12');
    const before = await stored();
    let n = 0;
    failOn = { test: (s) => /INSERT INTO trackb_settlement_due/.test(s) && ++n === 2 };
    try {
      await assert.rejects(() => due.saveAdvertiserDue({ advertiserId: 'adv1', role: 'master', mode: 'on', payFirst: 25, by: '직원',
        changes: [B({ confirmedOn: '2026-01-12' }), { sheetId: 'SH', tabName: '작업A1', confirmedOn: '2026-01-12' }] }));
    } finally { failOn = null; }
    assert.strictEqual(n, 2, '두 번째 저장에서 실패시켰다');
    assert.deepStrictEqual(await stored(), before);
  });

  console.log(`\n${process.exitCode ? '❌' : '✅'} settlementDue: ${pass} 통과`);
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); process.exit(1); });
