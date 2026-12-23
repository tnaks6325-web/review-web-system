/**
 * usageDashboard.test.js — 이용 현황(결정 527) 회귀가드
 * 실행: node tests/usageDashboard.test.js   (PGlite 필요 — 시험 실행기가 PGLITE_MODULE 을 준다)
 *
 * 저장소 migrations 를 올린 PGlite 에서 진짜 라우트(권한 문 포함)·진짜 서비스를 돌린다(가짜 이름·가짜 계좌).
 *  ① 내부 직원 모두 같은 내용 열람 · 광고주/비로그인 거절 · 단추가 여는 화면(등록리뷰어DB·계좌 창)도 직원에게 열림
 *  ② 제출까지 끝낸 참여만 · 타계정은 로그인으로 · 같은 계좌/주소는 묶음으로 · 대형 공고 빼기
 *  ③ 90% 도달 시간 · 주별 평일 평균 · 첫 참여 비율은 한국 시간
 *  ④ 10분 재사용 · 동시에 열어도 계산 1번 · 실패는 담아 두지 않음 · 쓰기 0
 *  ⑤ 화면: 두 메뉴 모두 · 이름은 글자로만 · 단추는 직원 모두에게 · 실패 때 [다시 시도]
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

if (!process.env.PGLITE_MODULE) { try { require.resolve('@electric-sql/pglite'); } catch (_) { console.log('SKIP usageDashboard: PGLITE_MODULE 없음'); process.exit(0); } }
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-usage-dashboard';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';
const SERVER = path.join(__dirname, '..'), FRONT = path.join(SERVER, '..', 'frontend');
let pass = 0;
const t = (name, cond, extra) => { assert(cond, name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); pass++; console.log('  ✓ ' + name); };

async function openDb() {
  const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
  const db = new PGlite(), dir = path.join(SERVER, 'migrations');
  const strip = s => s.replace(/CREATE EXTENSION[^;]*;/gi, '').replace(/CREATE INDEX[^;]*gin_trgm_ops[^;]*;/gi, '');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    const sql = fs.readFileSync(path.join(dir, f), 'utf8');
    try { await db.exec(sql); } catch (_) { try { await db.exec(strip(sql)); } catch (_e) { /* 확장 없는 환경 */ } }
  }
  return db;
}

(async () => {
  console.log('\n▶ 이용 현황 (결정 527)\n');
  const db = await openDb();
  const log = []; let fail = false;
  const query = async (sql, params) => {
    log.push(String(sql)); if (fail) throw new Error('시험용 DB 실패');
    const r = await db.query(String(sql), params || []); return { rows: r.rows, rowCount: r.rows.length };
  };
  const pool = { query, connect: async () => ({ query, release() {}, on() {}, removeListener() {} }), on() {}, end: async () => {} };
  const pp = require.resolve('../src/db/pool');
  require.cache[pp] = { id: pp, filename: pp, loaded: true, exports: pool };
  const svc = require('../src/services/usageDashboard.service');
  const q = (s, p) => db.query(s, p);

  /* ── 가짜 자료 ── */
  const ACCT = '44440201999001';
  const ppl = [['가하나', '10000001', ACCT], ['가둘', '10000002', '4444-0201-999001'], ['가셋', '10000003', ACCT], ['가넷', '10000004', ACCT], ['가다섯', '10000005', ACCT], ['<b>나홀로</b>', '10000006', '110555000222']];
  for (const [n, p, a] of ppl) await q(`INSERT INTO reviewers(name, phone, status, consent, bank_account, sub_accounts, registered_at) VALUES($1, '010' || $2, 'active', TRUE, $3, $4::jsonb, NOW())`,
    [n, p, a, JSON.stringify(p === '10000006' ? [{ name: '나동생', phone: '010-2000-0001', bankAccount: '' }] : [])]);
  t('전화번호 뒤 8자리가 채워진다(시험 전제)', (await q(`SELECT count(*)::int n FROM reviewers WHERE phone8 = '10000001'`)).rows[0].n === 1);
  for (const [id, lim] of [['c_small', 10], ['c_big', 200]]) await q(`INSERT INTO recruit_campaigns(id, title, status, daily_limit) VALUES($1, $1, 'active', $2)`, [id, lim]);
  const app = (c, p, own, at, done = true) => q(`INSERT INTO campaign_applications(campaign_id, applicant_name, applicant_phone, phone8, owner_phone8, status, applied_at, submitted_at) VALUES($1, '이름', '010' || $2, $2, $3, $4, $5::timestamptz, $6::timestamptz)`,
    [c, p, own, done ? 'submitted' : 'expired', at, done ? at : null]);
  const DAY = 86400e3, now = Date.now();
  const kstNoon = new Date(Math.floor((now + 9 * 3600e3) / DAY) * DAY - 9 * 3600e3 - 3 * DAY + 12 * 3600e3).getTime();   // 사흘 전 한국 낮 12시
  for (let i = 0; i < 6; i++) await app('c_small', '10000006', null, new Date(kstNoon + i * 60e3).toISOString());      // 혼자 6건
  await app('c_small', '20000001', '10000006', new Date(kstNoon + 6 * 60e3).toISOString());                             // 타계정 → 같은 로그인
  for (let i = 0; i < 3; i++) await app('c_small', ppl[i][1], null, new Date(kstNoon + (17 + i) * 60e3).toISOString()); // 같은 계좌 셋
  await app('c_small', '10000004', null, new Date(kstNoon).toISOString(), false);                                       // 제출 안 함 → 안 센다
  for (let i = 0; i < 90; i++) await app('c_big', String(30000000 + i), null, new Date(kstNoon + i * 1000).toISOString());
  await q(`INSERT INTO order_submissions(sheet_id, tab_name, recipient, phone, submitted_at) VALUES('s','t','가하나','01010000001', NOW() - INTERVAL '70 days'),('s','t','가하나','01010000001', NOW()),('s','t','가둘','010-1000-0002', NOW())`);

  /* ── ① 권한 ── */
  const jwt = require('jsonwebtoken'), express = require('express');
  const server = express().use('/api/trackb', require('../src/routes/trackB.routes')).use((e, _q, r, _n) => r.status(500).json({ ok: false, error: 'x' })).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const get = async role => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/trackb/usage-dashboard`, role ? { headers: { Authorization: 'Bearer ' + jwt.sign({ name: '시험', role, via: 'intranet' }, process.env.JWT_SECRET) } } : {}); return { status: r.status, text: await r.text() }; };
  t('비로그인 401', (await get()).status === 401);
  t('광고주 403', (await get('advertiser')).status === 403);
  t('거절된 요청은 계산하지 않는다', !log.some(s => /usage_/.test(s)));
  const staff = await get('staff'), admin = await get('admin');
  t('일반 직원·관리자·마스터 모두 열람', staff.status === 200 && admin.status === 200 && (await get('master')).status === 200, [staff.status, admin.status]);
  t('일반 직원도 관리자와 똑같은 내용(계좌번호 포함)을 받는다', staff.text === admin.text && JSON.parse(staff.text).shared[0].account === ACCT);
  /* 단추·화면이 부르는 주소는 직원에게 막히면 안 된다(보이는데 눌러도 403 = 막다른 길). 빈 요청이라 아무것도 바뀌지 않는다. */
  const call = async (role, m, p) => (await fetch(`http://127.0.0.1:${server.address().port}/api/trackb${p}`, { method: m, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt.sign({ name: '시험', role, via: 'intranet' }, process.env.JWT_SECRET) }, body: m === 'POST' ? '{}' : undefined })).status;
  const open = [...require('../src/routes/trackB.routes').stack].filter(l => l.route && (/^\/reviewers(\/|$)/.test(l.route.path) || /^\/identity-cards\/(merge|merge-counts|duplicates|shared-phones|decisions|keep-separate|shared-phone-ok|decision-undo)$/.test(l.route.path) || /^\/account-blocks(\/(lookup|one|release))?$/.test(l.route.path)))
    .map(l => [l.route.methods.get ? 'GET' : 'POST', l.route.path.replace(':id', '00000000-0000-4000-8000-000000000000')]);
  const st = [], ad = []; for (const [m, p] of open) { st.push([p, await call('staff', m, p)]); ad.push([p, await call('advertiser', m, p)]); }
  t('★ 등록리뷰어DB·계좌 창 주소 24개가 일반 직원에게 열려 있다', open.length === 24 && st.every(x => x[1] !== 403 && x[1] !== 401), st.filter(x => x[1] === 403 || x[1] === 401).concat([['개수', open.length]]));
  t('★ 광고주는 24개 모두 403', ad.every(x => x[1] === 403), ad.filter(x => x[1] !== 403));
  t('★ 입금 보류를 푸는 주소와 입금관리는 여전히 관리자만', (await call('staff', 'POST', '/account-blocks/decide')) === 403 && (await call('staff', 'GET', '/account-blocks/holds')) === 403 && (await call('staff', 'GET', '/payment/targets')) === 403);
  t('빈 요청으로 리뷰어가 지워지지 않는다', (await q('SELECT count(*)::int n FROM reviewers')).rows[0].n === 6);
  t('★ 전화번호는 끝 4자리만', !/\b[123]0000\d{3}\b/.test(staff.text) && /"tail":"0006"/.test(staff.text));
  t('10분 재사용 — 세 번 열어도 계산은 한 번', log.filter(s => /usage_apps/.test(s)).length === 1);
  const own = []; svc.__reset(); await svc.view({ query: async (s, p) => { own.push(String(s)); return query(s, p); } });   // 서버 부팅 작업과 섞이지 않게 따로 센다
  t('★ 읽기만 한다(조회 5개)', own.length === 5 && own.every(s => /^\/\* usage_\w+ \*\/\s+SELECT\b/.test(s) && !/\b(INSERT|UPDATE|DELETE|ALTER|CREATE)\b/.test(s)), own.length);

  /* ── ② 집계 ── */
  const d = JSON.parse(admin.text), v = k => d.views[k];
  t('제출까지 끝낸 참여만 센다(100건)', v('30-0-0').n === 100, v('30-0-0').n);
  t('타계정 참여는 로그인 한 사람으로', v('30-0-0').top[0].n === 7 && v('30-0-0').top[0].members.length === 1 && v('30-0-0').top[0].maxIds === 2, v('30-0-0').top[0]);
  t('묶지 않으면 94명 · 묶으면 92묶음', v('30-0-0').people === 94 && v('30-0-1').people === 92, [v('30-0-0').people, v('30-0-1').people]);
  const grp = v('30-0-1').top[1];
  t('같은 계좌(표기가 달라도)는 한 묶음 + 이유', grp.n === 3 && grp.members.length === 3 && grp.why === '같은 계좌', grp);
  t('대형 공고 빼기', v('30-1-0').n === 10 && v('30-1-0').people === 4, [v('30-1-0').n, v('30-1-0').people]);
  t('몇 건씩: 합이 전체와 같다', v('30-0-0').dist.reduce((a, x) => a + x.n, 0) === 100 && v('30-0-0').dist.reduce((a, x) => a + x.people, 0) === 94);
  t('계좌 하나에 로그인 5개 이상만', d.shared.length === 1 && d.shared[0].members.length === 5 && d.shared[0].n30 === 3, d.shared);

  /* ── ③ 시간 ── */
  const seoul = m => svc.compute({ apps: [], plans: [], people: [], subs: [], orders: [], ...m }, Date.parse('2026-12-23T06:00:00Z'));   // 수요일 15시
  const mk = (n, start, gap) => Array.from({ length: n }, (_, i) => ({ campaign_id: 'c', phone8: String(50000000 + i), own: String(50000000 + i), at: new Date(Date.parse(start) + i * gap), daily_limit: 10 }));
  const cell = (r, z, m) => r.speed.rows[z].cells[m];
  const mid = seoul({ apps: mk(10, '2026-12-20T15:00:00Z', 60e3) });
  t('한국 0시(전날 15시 UTC)에 연 공고 · 9번째까지 8분', cell(mid, 0, 2).min === 8 && cell(mid, 0, 2).days === 1 && cell(mid, 0, 2).quota === 10, cell(mid, 0, 2));
  t('정원을 못 채운 날은 속도에서 뺀다', cell(seoul({ apps: mk(9, '2026-12-20T15:00:00Z', 60e3) }), 0, 2).days === 0);
  t('날짜별 인원이 하루 정원보다 먼저', cell(seoul({ apps: mk(10, '2026-12-20T15:00:00Z', 60e3), plans: [{ campaign_id: 'c', day: '2026-12-21', planned_count: 20 }] }), 0, 2).days === 0);
  t('이번 주 평균은 지난 평일 수로 나눈다(월·화·수 = 3일)', mid.weeks[12].from === '12.21' && mid.weeks[12].normal === 3 && mid.weeks.length === 13, mid.weeks[12]);
  const jan = svc.compute({ apps: [], plans: [], people: [], subs: [], orders: [] }, Date.parse('2027-01-01T00:00:00Z'));
  t('해가 바뀌어도 최근 3개월', jan.speed.months.join() === '2026-11,2026-12,2027-01');
  const cur = d.joins[d.joins.length - 1];
  t('이번 달 가입 6명 · 처음 온 사람 50%', cur.joined === 6 && cur.firstPct === 50, cur);
  t('자료 없음은 0%가 아니라 없음', jan.joins[0].firstPct === null);

  /* ── ④ 재사용·실패 ── */
  svc.__reset(); log.length = 0;
  await Promise.all([svc.view(), svc.view(), svc.view()]);
  t('동시에 열어도 계산은 한 번', log.filter(s => /usage_apps/.test(s)).length === 1);
  svc.__reset(); fail = true;
  t('DB 실패는 실패로 알린다', (await get('staff')).status === 500);
  fail = false;
  t('★ 실패를 담아 두지 않는다', (await get('staff')).status === 200);
  server.close();

  /* ── ⑤ 화면 ── */
  const HTML = fs.readFileSync(path.join(FRONT, 'workdesk.html'), 'utf8'), JS = fs.readFileSync(path.join(FRONT, 'js/usage-dashboard.js'), 'utf8'), CSS = fs.readFileSync(path.join(FRONT, 'css/usage-dashboard.css'), 'utf8');
  t('메뉴는 관리자·일반 직원 두 곳', (HTML.match(/data-v="usage" onclick="switchView\('usage'\)">이용 현황</g) || []).length === 2 && /v==='usage'\) renderUsageView\(\)/.test(HTML));
  t('스타일은 .ud 안에서만', CSS.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@media[^{]*\{/g, '').split('}').map(x => x.split('{')[0].trim()).filter(Boolean).every(s => s.split(',').every(x => /^\.ud\b/.test(x.trim()))));
  const screen = async (role, res) => {
    const els = {}; const el = id => els[id] || (els[id] = { innerHTML: '' });
    const X = { STATE: { role }, document: { getElementById: el, querySelectorAll: () => [] }, console,
      api: async () => { if (res instanceof Error) throw res; return res; },
      esc: s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])), _wdLoadFailHtml: (m, r) => `${m}|${r}` };
    vm.createContext(X); vm.runInContext(JS, X); await X.renderUsageView();
    let det = ''; if (els.udTop) X._udToggle(0, { getAttribute: () => 'false', setAttribute() {}, parentElement: { querySelectorAll: () => [] }, insertAdjacentHTML: (_p, h) => { det = h; } });
    return { body: els.udBody.innerHTML, top: els.udTop ? els.udTop.innerHTML : '', det };
  };
  const sv = await screen('staff', JSON.parse(staff.text)), av = await screen('admin', d);
  t('★ 이름 속 태그는 글자로만', sv.top.includes('&lt;b&gt;나홀로') && !sv.top.includes('<b>나홀로') && !sv.det.includes('<b>나홀로'));
  t('일반 직원도 관리자와 같은 단추를 본다', sv.body === av.body && sv.det === av.det && /계좌 확인/.test(sv.body) && /명단에서 보기/.test(sv.det));
  t('연결 끊김·서버 실패는 [다시 시도]', /\|renderUsageView\(\)/.test((await screen('staff', new Error('x'))).body) && /\|renderUsageView\(\)/.test((await screen('staff', { ok: false })).body));

  console.log(`\n✅ usageDashboard: ${pass} cases passed`);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
