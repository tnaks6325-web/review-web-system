/**
 * 결정 438 후속 — 알림이 어떤 사유(gone·returned)로 listOpenAlerts 에서 자동으로 닫혀도
 * 실제로 닫은 줄이 있으면 option_alert 신호를 한 번만 낸다(홈 빨간 카드가 새로고침 전까지 남지 않게).
 *   · gone(공고 보관·사라짐·상품 사라짐/마감) → 1회 · returned → 1회 · 둘이 한 번에 → 1회
 *   · 닫을 것 없음 → 0회(폴링 폭주 금지) · 동시에 두 화면이 읽어도 1회
 *   · 닫기 실패는 목록 응답을 막지 않고 신호도 없다
 * ★ PGlite(저장소 migrations) · 가짜 데이터 · 외부 호출 0.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let pass = 0;
const t = (name, cond, extra) => {
  assert(cond, name + (extra !== undefined ? ' — ' + JSON.stringify(extra).slice(0, 500) : ''));
  pass++; console.log('  ✓ ' + name);
};
const SERVER = path.join(__dirname, '..');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-receipt-alert-gone-secret';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';

async function openDb() {
  const mod = process.env.PGLITE_MODULE || '@electric-sql/pglite';
  const { PGlite } = require(mod);
  const base = path.dirname(require.resolve(mod));
  const ext = n => require(require.resolve('@electric-sql/pglite/contrib/' + n, { paths: [base] }))[n];
  const extensions = {};
  try { extensions.pgcrypto = ext('pgcrypto'); extensions.pg_trgm = ext('pg_trgm'); } catch (_) { /* noop */ }
  const db = new PGlite({ extensions });
  const dir = path.join(SERVER, 'migrations');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    try { await db.exec(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { /* PGlite 에서 안 도는 몇 파일 */ }
  }
  return db;
}
function poolOf(db) {
  const fail = { on: false };
  const query = async (sql, params) => {
    if (fail.on && /UPDATE campaign_option_alerts/.test(String(sql))) throw new Error('boom(시험이 넣은 닫기 실패)');
    const r = await db.query(sql, params || []);
    return { rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length };
  };
  const self = { query, on() {}, end: async () => {}, fail };
  self.connect = async () => ({ query: (s, p) => self.query(s, p), release() {} });
  return self;
}

(async () => {
  console.log('\n▶ 결정 438 후속 — 알림이 어떤 사유로 닫혀도 option_alert 신호 한 번\n');
  const db = await openDb();
  const pool = poolOf(db);
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  const q = (s, p) => pool.query(s, p);
  const rp = require('../src/services/receiptPool.service');
  const cop = require('../src/services/campaignOptionPause.service');
  const sse = require('../src/utils/sse');
  const sent = [];
  const realBroadcast = sse.broadcast;
  sse.broadcast = (ev, payload, filter) => { sent.push({ ev, payload }); return realBroadcast ? realBroadcast(ev, payload, filter) : undefined; };
  const realFree = rp.freeCountsForTab;
  const opt = () => sent.filter(s => s.ev === 'option_alert');
  const settle = ms => new Promise(r => setTimeout(r, ms));
  const camp = (id, extra = '') => q(
    `INSERT INTO recruit_campaigns (id, title, status, participation_mode, linked_sheet_id, linked_tab_name, linked_tab_gid, work_kind, recruit_total, daily_limit, hold_ttl_min, multi_account_mode, review_fee, manager)
     VALUES ($1, '가짜카페 선릉점', 'active', TRUE, 'sheet_gone', '12월 가짜 영수증 탭', 'gid_g', 'receipt', 2, 2, 20, FALSE, 5000, '망고')`, [id]);
  const alertRow = (cid, key, kind) => q(`INSERT INTO campaign_option_alerts (campaign_id, opt_key, kind, report_count) VALUES ($1, $2, $3, 0)`, [cid, key, kind]);
  const res = async cid => (await q(`SELECT kind, resolution, resolved_at FROM campaign_option_alerts WHERE campaign_id = $1 ORDER BY id`, [cid])).rows;
  const reset = async () => { sent.length = 0; await q(`DELETE FROM campaign_option_alerts`); await q(`DELETE FROM campaign_options`); await q(`DELETE FROM recruit_campaigns`); };

  try {
    rp.freeCountsForTab = async () => ({ free: 0, total: 2 });

    console.log('1) gone — 영수증 알림이 공고가 보관돼 닫힘');
    await reset(); await camp('camp_g1'); await alertRow('camp_g1', '', 'receipt_out');
    await q(`UPDATE recruit_campaigns SET archived_at = NOW() WHERE id = 'camp_g1'`);
    const l1 = await cop.listOpenAlerts({ pool });
    t('목록에서 빠진다', !(l1.items || []).length);
    t('★★★ gone 으로 닫혔으면 option_alert 한 번 · 내용 없이 「바뀌었다」만', opt().length === 1 && !/가짜|camp_g1|sheet_gone/.test(JSON.stringify(opt()[0].payload)), opt().map(e => e.payload));
    const r1 = await res('camp_g1');
    t('  기록 = gone(system)', r1.length === 1 && r1[0].resolution === 'gone' && !!r1[0].resolved_at, r1);
    for (let i = 0; i < 3; i++) await cop.listOpenAlerts({ pool });
    await settle(60);
    t('★★ 그 뒤 폴링은 닫을 것이 없어 신호 0 더', opt().length === 1, opt().length);

    console.log('2) gone — 공고 자체가 사라짐(제목 없음) · 품절 알림(상품이 사라짐)');
    await reset(); await alertRow('camp_ghost', '', 'receipt_out');
    // 공고 행 없음: 외래키가 있으면 시험 데이터를 못 넣는다 → 그때는 공고를 만들고 지운 것으로 대체
    const ghost = (await res('camp_ghost')).length === 1;
    t('공고 없는 알림 한 줄을 넣었다', ghost);
    await cop.listOpenAlerts({ pool });
    t('공고가 사라진 알림이 닫히면 신호 1회', opt().length === 1 && (await res('camp_ghost'))[0].resolution === 'gone', opt().length);
    await reset(); await camp('camp_g2'); await alertRow('camp_g2', '없어진상품', 'soldout_report');
    await cop.listOpenAlerts({ pool });
    t('상품이 사라진 품절 알림이 닫혀도 신호 1회(품절 알림도 같은 갈래)', opt().length === 1 && (await res('camp_g2'))[0].resolution === 'gone', opt().length);

    console.log('3) returned — 영수증이 돌아와 닫힘');
    await reset(); await camp('camp_r1'); await alertRow('camp_r1', '', 'receipt_out');
    rp.freeCountsForTab = async () => ({ free: 0, total: 2 });
    await cop.listOpenAlerts({ pool }); await settle(40);
    t('아직 영수증이 없으면 신호 0', opt().length === 0);
    rp.freeCountsForTab = async () => ({ free: 1, total: 2 });
    await cop.listOpenAlerts({ pool });
    t('★★★ returned 로 닫으면 option_alert 한 번(kind=returned)', opt().length === 1 && opt()[0].payload.kind === 'returned', opt().map(e => e.payload));

    console.log('4) 한 번에 gone + returned → 신호는 한 번');
    await reset(); await camp('camp_m1'); await camp('camp_m2');
    await alertRow('camp_m1', '', 'receipt_out'); await alertRow('camp_m2', '', 'receipt_out');
    await q(`UPDATE recruit_campaigns SET archived_at = NOW() WHERE id = 'camp_m2'`);
    rp.freeCountsForTab = async () => ({ free: 1, total: 2 });
    await cop.listOpenAlerts({ pool });
    const rm = [...await res('camp_m1'), ...await res('camp_m2')].map(x => x.resolution).sort();
    t('두 줄이 각자 사유로 닫혔다', rm.join() === 'gone,returned', rm);
    t('★★ 신호는 합쳐서 한 번', opt().length === 1, opt().length);

    console.log('5) 동시에 두 화면이 읽어도 한 번 (gone)');
    await reset(); await camp('camp_c1'); await alertRow('camp_c1', '', 'receipt_out');
    await q(`UPDATE recruit_campaigns SET archived_at = NOW() WHERE id = 'camp_c1'`);
    await Promise.all([cop.listOpenAlerts({ pool }), cop.listOpenAlerts({ pool })]);
    await settle(60);
    t('★★★ 동시 두 번 읽어도 신호 1회', opt().length === 1, opt().length);

    console.log('6) 닫을 것이 없으면 0 · 보이는 알림은 그대로');
    await reset(); await camp('camp_n1'); await alertRow('camp_n1', '', 'receipt_out');
    rp.freeCountsForTab = async () => ({ free: 0, total: 2 });
    let last;
    for (let i = 0; i < 4; i++) last = await cop.listOpenAlerts({ pool });
    await settle(60);
    t('열린 알림 그대로 목록에 · 신호 0', (last.items || []).length === 1 && opt().length === 0, opt().length);

    console.log('7) 닫기 실패는 목록 응답을 막지 않고 신호도 없다');
    await reset(); await camp('camp_f1'); await camp('camp_f2');
    await alertRow('camp_f1', '', 'receipt_out'); await alertRow('camp_f2', '', 'receipt_out');
    await q(`UPDATE recruit_campaigns SET archived_at = NOW() WHERE id = 'camp_f1'`);
    pool.fail.on = true;
    let out = null, thrown = null;
    try { out = await cop.listOpenAlerts({ pool }); } catch (e) { thrown = e; }
    pool.fail.on = false;
    await settle(60);
    t('실패해도 던지지 않고 보이는 알림(camp_f2)을 돌려준다', !thrown && out && out.ok === true && out.items.length === 1 && out.items[0].campaignId === 'camp_f2', { thrown: thrown && thrown.message, out });
    t('닫지 못했으니 신호 0', opt().length === 0, opt().length);
    t('기록은 아직 열림(다음 읽기에서 다시 닫음)', (await res('camp_f1'))[0].resolved_at == null);
    await cop.listOpenAlerts({ pool });
    t('다음 읽기에서 닫히면 그때 신호 1회', opt().length === 1 && (await res('camp_f1'))[0].resolution === 'gone', opt().length);
  } finally {
    rp.freeCountsForTab = realFree;
    sse.broadcast = realBroadcast;
  }

  console.log(`\n✅ ${pass}개 통과`);
  process.exit(0);
})().catch(e => { console.error('❌', e && e.stack || e); process.exit(1); });
