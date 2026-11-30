/**
 * receiptPr1905Review.test.js — PR #1905(영수증리뷰 6a · 결정 438) Codex 리뷰 지적 2건 회귀가드.
 *   (1) 영수증 탭에 captureSlots 를 라벨 배열로 보내도 현금영수증 칸은 저장되지 않는다(저장과 같은 정규화로 판정).
 *   (2) 영수증이 돌아와 listOpenAlerts 가 receipt_out 알림을 닫으면 option_alert 신호를 한 번 낸다(닫은 게 있을 때만) →
 *       홈 「오늘 확인할 것」 빨간 카드가 같은 신호로 다시 읽어 사라진다.
 * 실행: PGLITE_MODULE=<경로> node tests/receiptPr1905Review.test.js   (RO6_SOFT=1 이면 실패를 세고 계속 간다 — RED 기록용)
 * ★ PGlite(저장소 migrations) · 가짜 데이터 · 외부 호출 0.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOFT = process.env.RO6_SOFT === '1';
let pass = 0, fail = 0;
const t = (name, cond, extra) => {
  if (!cond) {
    const msg = name + (extra !== undefined ? ' — ' + JSON.stringify(extra).slice(0, 500) : '');
    if (SOFT) { fail++; console.log('  ✗ ' + msg); return; }
    assert(cond, msg);
  }
  pass++; console.log('  ✓ ' + name);
};
const SERVER = path.join(__dirname, '..');
const F = p => fs.readFileSync(path.join(SERVER, '..', 'frontend', p), 'utf8');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-receipt-pr1905-secret';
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
  const query = async (sql, params) => {
    const r = await db.query(sql, params || []);
    return { rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length };
  };
  const self = { query, on() {}, end: async () => {} };
  self.connect = async () => ({ query: (s, p) => self.query(s, p), release() {} });   // 빌린 연결도 self.query 를 따라간다(시험이 한 곳에서 실패를 주입)
  return self;
}
function fakeRes() {
  const res = { statusCode: 200, body: null, headers: {} };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.send = b => { res.body = b; return res; };
  res.set = (k, v) => { res.headers[k] = v; return res; };
  res.setHeader = res.set;
  return res;
}

(async () => {
  console.log('\n▶ PR #1905 리뷰 반영 — 라벨로 보낸 현금영수증 칸 · 영수증 돌아오면 홈 카드 신호\n');
  const db = await openDb();
  const pool = poolOf(db);
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  const q = (s, p) => pool.query(s, p);
  const tabCfgH = require('../src/routes/tabconfig.routes').handlers.tabConfigSave;
  const ADMIN = { name: '가짜관리자', role: 'master', id: 1, username: 'fake-admin' };
  const save = async (body) => { const res = fakeRes(); let err = null; await tabCfgH({ body, params: {}, query: {}, headers: {}, ip: '127.0.0.1', get: () => '', admin: ADMIN, user: ADMIN }, res, e => { err = e; }); if (err) throw err; return res; };
  const slotsOf = async (sheetId, tab) => ((await q('SELECT capture_slots FROM tab_configs WHERE sheet_id = $1 AND tab_name = $2', [sheetId, tab])).rows[0] || {}).capture_slots;
  const BLOCK = 'receipt_no_cash_receipt';

  /* ── (1) 라벨로 보낸 현금영수증 칸 ───────────────────────────── */
  console.log('1) 영수증 탭 — 어떤 모양으로 보내도 현금영수증 칸은 저장되지 않는다');
  const RT = '12월 가짜 영수증 탭 1905';
  await q(`INSERT INTO tab_configs (sheet_id, tab_name, tab_gid, work_kind) VALUES ('sheet_r1905', $1, 'gid_r', 'receipt')`, [RT]);
  const shapes = {
    '라벨 문자열 배열 [리뷰, 현금영수증]': ['리뷰', '현금영수증'],
    '라벨 문자열 [리뷰, 현영]': ['리뷰', '현영'],
    '라벨 문자열 [리뷰, 지출증빙]': ['리뷰', '지출증빙'],
    '앞뒤 공백 [리뷰, " 현금영수증 "]': ['리뷰', '  현금영수증  '],
    '꼬리말 [리뷰, 현금영수증(선택)]': ['리뷰', '현금영수증(선택)'],
    '문자열+객체 섞음': ['리뷰', { label: '현금영수증' }],
    '키 없는 객체 [{label}]': [{ label: '리뷰' }, { label: '현금영수증' }],
    '다른 키 객체 {key:slot2}': [{ key: 'review', label: '리뷰' }, { key: 'slot2', label: '현금영수증' }],
    '키+라벨 객체(종전 모양)': [{ key: 'review', label: '리뷰' }, { key: 'receipt', label: '현금영수증' }],
    '칸 하나뿐(현금영수증)': ['현금영수증'],
    '빈 칸 섞임 ["", 현금영수증]': ['', '리뷰', '현금영수증'],
  };
  for (const [name, slots] of Object.entries(shapes)) {
    await q('UPDATE tab_configs SET capture_slots = NULL WHERE sheet_id = $1 AND tab_name = $2', ['sheet_r1905', RT]);   // 칸마다 깨끗한 상태에서(앞 칸의 저장이 뒤 칸의 판정을 바꾸지 않게)
    const r = await save({ sheetId: 'sheet_r1905', tabName: RT, captureSlots: slots });
    t('★★★ 영수증 탭 · ' + name + ' → 409 ' + BLOCK + ' · 저장 안 됨', r.statusCode === 409 && r.body && r.body.code === BLOCK && (await slotsOf('sheet_r1905', RT)) == null, { st: r.statusCode, body: r.body, saved: await slotsOf('sheet_r1905', RT) });
  }
  // 이미 현금영수증 칸이 남아 있는 옛 영수증 탭 — 키를 보존한 채 다시 보내도 막는다 · 칸을 빼는 저장·다른 칸 저장은 통과
  await q(`UPDATE tab_configs SET capture_slots = $3::jsonb WHERE sheet_id = $1 AND tab_name = $2`, ['sheet_r1905', RT, JSON.stringify([{ key: 'review', label: '리뷰' }, { key: 'receipt', label: '증빙' }])]);
  const rk = await save({ sheetId: 'sheet_r1905', tabName: RT, captureSlots: [{ key: 'review', label: '리뷰' }, { key: 'receipt', label: '기타 증빙' }] });
  t('★★ 옛 데이터의 receipt 키를 그대로 이어 보내면(저장하면 현금영수증 역할이 된다) 409', rk.statusCode === 409 && rk.body.code === BLOCK, rk.body);
  const rOk = await save({ sheetId: 'sheet_r1905', tabName: RT, captureSlots: ['리뷰', '매장 사진'] });
  t('  현금영수증이 아닌 칸으로 바꿔 저장하면 통과(켜는 것만 막는다)', rOk.statusCode === 200 && rOk.body.ok === true && !/현금영수증/.test(JSON.stringify(rOk.body.captureSlots)) && !rOk.body.captureSlots.some(s => s.key === 'receipt'), rOk.body);

  // 다른 종류(일반 리뷰) 탭 — 종전 그대로 저장
  const OT = '12월 가짜 일반리뷰 탭 1905';
  await q(`INSERT INTO tab_configs (sheet_id, tab_name, tab_gid, work_kind) VALUES ('sheet_o1905', $1, 'gid_o', 'review')`, [OT]);
  const o1 = await save({ sheetId: 'sheet_o1905', tabName: OT, captureSlots: ['리뷰', '현금영수증'] });
  t('★★★ 일반 리뷰 탭에 라벨로 보낸 현금영수증 칸은 종전 그대로 저장된다', o1.statusCode === 200 && o1.body.ok === true && JSON.stringify(o1.body.captureSlots) === JSON.stringify([{ key: 'review', label: '리뷰' }, { key: 'slot2', label: '현금영수증' }]), o1.body);
  const saved = await slotsOf('sheet_o1905', OT);
  t('  DB 에도 그대로(리뷰 + 현금영수증 2칸)', Array.isArray(saved) && saved.length === 2 && saved[1].label === '현금영수증', saved);
  const o2 = await save({ sheetId: 'sheet_o1905', tabName: OT, captureSlots: [{ key: 'review', label: '리뷰' }, { key: 'receipt', label: '현금영수증' }] });
  t('  일반 리뷰 탭에 객체 모양 현금영수증 칸도 종전 그대로(200)', o2.statusCode === 200 && o2.body.ok === true, o2.body);

  // 판정 실패 — 영수증 탭이면 막는 쪽(fail-closed)
  const realQuery = pool.query;
  const rf = await (async () => {
    const orig = pool.query;
    pool.query = async (sql, p) => { if (/FROM receipt_pool WHERE/.test(String(sql))) throw new Error('boom'); return orig(sql, p); };
    try { return await save({ sheetId: 'sheet_o1905', tabName: OT, captureSlots: ['리뷰', '현금영수증 사본'] }); } finally { pool.query = orig; }
  })();
  void realQuery;
  t('★ 판정 조회가 실패하면 영수증 탭으로 보고 막는다(fail-closed · 현금영수증 칸을 켜는 저장만)', rf.statusCode === 409 && rf.body.code === BLOCK, rf.body);

  // 다른 입구 — 같은 금지 검사를 부르는 곳(공고 만들기·수정)은 불린 값만 받는다: 라벨 모양의 입력이 없다(정적 확인)
  const camp = fs.readFileSync(path.join(SERVER, 'src/routes/campaign.routes.js'), 'utf8');
  const callers = (camp.match(/cashReceiptBlocked\(/g) || []).length;
  t('다른 입구(공고 만들기·수정) = cashReceiptBlocked 호출 2곳 · 둘 다 cash_receipt_required === true(불린)만 판정', callers === 2
    && /if \(cash_receipt_required === true && await receiptPoolSvc\.cashReceiptBlocked/.test(camp) && /if \(cash_receipt_required === true\) \{\s*\n\s*const \{ rows: _crb \}/.test(camp), callers);

  /* ── (2) 영수증이 돌아오면 option_alert 신호 ─────────────────── */
  console.log('\n2) 영수증이 돌아와 알림이 닫히면 실시간 신호 한 번');
  const rp = require('../src/services/receiptPool.service');
  const cop = require('../src/services/campaignOptionPause.service');
  const sse = require('../src/utils/sse');
  const sent = [];
  const realBroadcast = sse.broadcast;
  sse.broadcast = (ev, payload, filter) => { sent.push({ ev, payload }); return realBroadcast ? realBroadcast(ev, payload, filter) : undefined; };
  const realFree = rp.freeCountsForTab;
  try {
    await q(`INSERT INTO recruit_campaigns (id, title, status, participation_mode, linked_sheet_id, linked_tab_name, linked_tab_gid, work_kind, recruit_total, daily_limit, hold_ttl_min, multi_account_mode, review_fee, manager)
             VALUES ('camp_1905', '가짜카페 선릉점', 'active', TRUE, 'sheet_r1905', $1, 'gid_r', 'receipt', 2, 2, 20, FALSE, 5000, '망고')`, [RT]);
    await q(`INSERT INTO campaign_option_alerts (campaign_id, opt_key, kind, report_count) VALUES ('camp_1905', '', 'receipt_out', 0)`);
    const alerts = async () => (await q(`SELECT kind, resolution, resolved_at FROM campaign_option_alerts WHERE campaign_id = 'camp_1905' ORDER BY id`)).rows;
    const opt = () => sent.filter(s => s.ev === 'option_alert');

    rp.freeCountsForTab = async () => ({ free: 0, total: 2 });
    const l0 = await cop.listOpenAlerts({ pool });
    for (let i = 0; i < 3; i++) await cop.listOpenAlerts({ pool });
    t('영수증이 아직 없으면 목록에 보이고 신호는 0(폴링마다 신호가 나가지 않는다)', (l0.items || []).some(x => x.kind === 'receipt_out') && opt().length === 0, { sent: sent.length });

    rp.freeCountsForTab = async () => ({ free: 1, total: 2 });
    const [la, lb] = await Promise.all([cop.listOpenAlerts({ pool }), cop.listOpenAlerts({ pool })]);   // 팝업·홈 카드가 동시에 읽는 경우
    t('영수증이 돌아오면 목록에서 빠진다(종전 그대로)', !(la.items || []).some(x => x.kind === 'receipt_out') && !(lb.items || []).some(x => x.kind === 'receipt_out'));
    const ev1 = await (async () => { const end = Date.now() + 3000; while (Date.now() < end && !opt().length) await new Promise(r => setTimeout(r, 25)); return opt(); })();
    t('★★★ 닫은 줄이 있으면 option_alert 한 번(동시에 두 곳이 읽어도 한 번) · 내용 없이 「바뀌었다」만(번호·이름 없음)', ev1.length === 1 && ev1[0].payload.kind === 'returned'
      && !/가짜|fake|0103/.test(JSON.stringify(ev1[0].payload)), ev1.map(e => e.payload));
    const al = await alerts();
    t('  알림 기록 = returned(system)로 닫힘', al.length === 1 && al[0].resolution === 'returned' && !!al[0].resolved_at, al);
    for (let i = 0; i < 3; i++) await cop.listOpenAlerts({ pool });
    await new Promise(r => setTimeout(r, 80));
    t('★★ 그 뒤 폴링은 닫을 것이 없어 신호를 더 내지 않는다(이벤트 폭주 없음)', opt().length === 1, opt().length);

    // 조회 실패 = 닫지 않음 = 신호 없음
    await q(`INSERT INTO campaign_option_alerts (campaign_id, opt_key, kind, report_count) VALUES ('camp_1905', '', 'receipt_out', 0)`);
    rp.freeCountsForTab = async () => { throw new Error('boom'); };
    const before = opt().length;
    await cop.listOpenAlerts({ pool });
    await new Promise(r => setTimeout(r, 60));
    t('남은 영수증을 못 읽으면 닫지 않고 신호도 없다', opt().length === before && (await alerts()).filter(a => !a.resolved_at).length === 1);
  } finally {
    rp.freeCountsForTab = realFree;
    sse.broadcast = realBroadcast;
  }

  // 홈 카드가 그 신호를 받으면 다시 읽어 카드를 지운다 — 실제 화면 함수를 꺼내 돌린다
  const wd = F('workdesk.html');
  const a0 = wd.indexOf('async function _tckLoadReceiptOut(session){');
  const a1 = wd.indexOf('function _tckReceiptOutRefresh(){');
  const a2 = wd.indexOf('\n', a1);
  t('화면 함수(_tckLoadReceiptOut·_tckReceiptOutRefresh)를 찾았다', a0 > 0 && a1 > a0 && a2 > a1);
  const painted = [];
  const ctx = { STATE: { tckReceiptOutItems: [{ kind: 'receipt_out', id: 'ro1', alertId: 1 }] }, document: { getElementById: () => ({}) }, _tckHomeCurrent: () => true, _tckPaint: () => painted.push(1),
    api: async () => ({ ok: true, items: [] }), Array, Promise };
  vm.createContext(ctx);
  vm.runInContext(wd.slice(a0, a2) + '\nthis.__refresh = _tckReceiptOutRefresh;', ctx);
  ctx.__refresh();
  await new Promise(r => setTimeout(r, 30));
  t('★★★ 홈 카드: 신호를 받아 다시 읽으니 알림이 목록에 없으면 카드 목록이 비고 다시 그린다', ctx.STATE.tckReceiptOutItems.length === 0 && painted.length >= 1, { items: ctx.STATE.tckReceiptOutItems, painted: painted.length });
  const ls = wd.slice(wd.indexOf("addEventListener('option_alert'"), wd.indexOf("addEventListener('work_order_new'"));
  t('  option_alert 수신 처리기가 _tckReceiptOutRefresh 를 부른다', /_tckReceiptOutRefresh\(\)/.test(ls) && /OptionAlertPrompt\.refresh\(\)/.test(ls));

  console.log(`\n${fail ? '❌' : '✅'} ${pass}개 통과${fail ? ` · ${fail}개 실패(RO6_SOFT)` : ''}`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('❌', e && e.stack || e); process.exit(1); });
