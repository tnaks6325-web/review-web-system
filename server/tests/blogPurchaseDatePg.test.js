#!/usr/bin/env node
/**
 * 회귀가드 — 블로그체험단 승인 때 구매 날짜 (진짜 SQL · PGlite · 결정 509 · migration 246)
 * 실행: node tests/blogPurchaseDatePg.test.js   (PGLITE_MODULE 필요 — run-tests.js 가 채운다)
 *
 *  §1 승인: 기한 = 배정일 KST 23:59:59 · 날짜 없으면 종전 24시간 · 정원 가득이면 날짜가 있어도 거절 · 날짜 오류는 쓰기 0
 *  §2 스윕: 배정일 전 홀드는 만료시키지 않는다 · 배정일이 지난(기한 지난) 홀드는 종전대로 만료
 *  §3 work-detail: 배정일 전/승인 취소 reason 이 진짜 SELECT 로 나온다(to_char 문자열 · 시간대 영향 0)
 *  §4 제출(/api/submit/order) 게이트: 진짜 홀드 조회 SELECT 로 배정일 전 409 · 당일 통과
 *  §5 당일 확정: 배정일 기한 안(23:59:59 전)에 confirmHoldInTx 가 정상 확정 · 기한 뒤는 종전 late
 *  §6 날짜 변경: 기한 재계산 · 제출된 건 거절
 *  §7 승인 취소: 자리·정원 반환(가득 찼던 공고에서 다른 신청이 승인된다) · 제출된 건 거절 · 같은 번호 재신청 가능(부분 유니크)
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const PGLITE = process.env.PGLITE_MODULE;
if (!PGLITE) { console.log('SKIP embedded PostgreSQL regression (PGLITE_MODULE not set)'); process.exit(0); }
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://u:***@127.0.0.1:1/none';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'blog-purchase-date-pg';

const { PGlite } = require(PGLITE);
const ROOT = path.join(__dirname, '..');
let passed = 0;
function ok(name, cond, extra) { assert(cond, name + (extra ? ' — ' + extra : '')); passed++; console.log('  ✓ ' + name); }

(async () => {
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE recruit_campaigns (
      id TEXT PRIMARY KEY, title TEXT, status TEXT DEFAULT 'active', participation_mode BOOLEAN DEFAULT TRUE,
      recruit_total INTEGER DEFAULT 0, linked_sheet_id TEXT DEFAULT '', linked_tab_name TEXT DEFAULT '', linked_tab_gid TEXT DEFAULT '',
      multi_account_mode BOOLEAN DEFAULT FALSE, work_detail JSONB, work_kind TEXT DEFAULT 'blog');
    CREATE TABLE campaign_options (id SERIAL PRIMARY KEY, campaign_id TEXT, opt_key TEXT, unit_kind TEXT, product_name TEXT, recruit_total INTEGER DEFAULT 0);
    CREATE TABLE order_submissions (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), campaign_application_id INTEGER, campaign_was_late BOOLEAN DEFAULT FALSE,
      review_fee_snapshot INTEGER, delivery_review_fee_mix_snapshot JSONB, blog_fast_bonus_snapshot JSONB, blog_url TEXT, purchase_qty INTEGER, qty_tier_amount INTEGER,
      deleted_at TIMESTAMPTZ, mirror_status TEXT);
    CREATE TABLE campaign_applications (
      id SERIAL PRIMARY KEY, campaign_id TEXT NOT NULL, applicant_name TEXT NOT NULL, applicant_phone TEXT DEFAULT '', phone8 TEXT, owner_phone8 TEXT,
      owner_reviewer_id UUID, status TEXT DEFAULT 'applied' CHECK (status IN ('confirmed','cancelled','applied','submitted','expired','blog_pending','blog_rejected')),
      applied_at TIMESTAMPTZ DEFAULT NOW(), expires_at TIMESTAMPTZ, submitted_at TIMESTAMPTZ, hold_token TEXT, option_key TEXT,
      order_submission_id UUID, late_order_id UUID, decided_at TIMESTAMPTZ, decided_by TEXT, reject_reason TEXT,
      dismissed_at TIMESTAMPTZ, dismissed_by TEXT, turn_starts_at TIMESTAMPTZ, blog_url TEXT,
      review_fee_snapshot INTEGER, delivery_review_fee_mix_snapshot JSONB, blog_fast_bonus_snapshot JSONB, purchase_qty INTEGER, qty_tier_amount INTEGER,
      qna_slot_id INTEGER, booking_slot_id INTEGER, receipt_pool_id INTEGER, pair_application_id INTEGER);   -- 결정 548: work-detail·취소가 읽는 짝 칸(migration 261)
    CREATE UNIQUE INDEX uq_campaign_apps_active_hold ON campaign_applications (campaign_id, phone8) WHERE status IN ('applied', 'blog_pending');
  `);
  // ★ 진짜 migration 246 을 그대로 적용한다(칸 하나 더하기) — 두 번 돌려도 안전
  await db.exec(fs.readFileSync(path.join(ROOT, 'migrations', '246_blog_purchase_date.sql'), 'utf8'));
  await db.exec(fs.readFileSync(path.join(ROOT, 'migrations', '246_blog_purchase_date.sql'), 'utf8'));

  const clientOf = () => ({ query: (s, p) => db.query(s, p), release() {} });
  const pool = require('../src/db/pool');
  pool.query = (s, p) => db.query(s, p);
  pool.connect = async () => clientOf();
  const csBridge = require('../src/services/csBridge.service');
  const notices = [];
  csBridge.postAdminNotice = async (a) => { notices.push(a); return { ok: true }; };

  const U = require('../src/utils/blogPurchaseDate');
  const campaignRouter = require('../src/routes/campaign.routes');
  const handler = (method, p) => {
    const layer = campaignRouter.stack.find(l => l.route && l.route.path === p && l.route.methods[method]);
    assert(layer, '라우트 없음 ' + p);
    return layer.route.stack[layer.route.stack.length - 1].handle;
  };
  const call = (method, p, req) => new Promise((resolve) => {
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { resolve({ statusCode: this.statusCode, body: b }); return this; } };
    Promise.resolve(handler(method, p)(Object.assign({ params: { id: 'c1' }, body: {}, query: {}, headers: {}, admin: { role: 'admin', name: '이만수' } }, req), res, (err) => resolve({ err })))
      .catch((err) => resolve({ err }));
  });
  const one = async (sql, p) => (await db.query(sql, p)).rows[0];
  const day = (k) => new Date(Date.now() + k * 86400000 + 9 * 3600000).toISOString().slice(0, 10);   // KST 오늘 + k일
  const kstText = async (id) => (await one(`SELECT to_char(expires_at AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD HH24:MI:SS') AS t, to_char(purchase_date, 'YYYY-MM-DD') AS d, status FROM campaign_applications WHERE id = $1`, [id]));
  let phoneSeq = 10000000;
  const mkApp = async (over) => {
    const a = Object.assign({ campaign_id: 'c1', applicant_name: '블로거' + (phoneSeq % 100), phone8: String(phoneSeq++), status: 'blog_pending', hold_token: 'tok-' + phoneSeq }, over || {});
    a.owner_phone8 = a.owner_phone8 || a.phone8;
    const cols = Object.keys(a);
    return (await one(`INSERT INTO campaign_applications (${cols.join(',')}) VALUES (${cols.map((_, i) => '$' + (i + 1)).join(',')}) RETURNING id`, cols.map(c => a[c]))).id;
  };
  await db.query(`INSERT INTO recruit_campaigns (id, title, recruit_total, linked_sheet_id, linked_tab_name) VALUES ('c1', '블로그체험단', 5, 'wt_sheet1', '블로그탭')`);

  console.log('\n§1 승인 — 진짜 SQL');
  let id1 = await mkApp();
  let r = await call('post', '/admin/:id/blog-approve', { body: { applicationId: id1, purchaseDate: day(3) } });
  ok('날짜 승인 200 + purchaseDate · expiresAt', r.statusCode === 200 && r.body.ok === true && r.body.purchaseDate === day(3), JSON.stringify(r.body));
  let k = await kstText(id1);
  ok('★ DB: status=applied · purchase_date=배정일 · expires_at=배정일 KST 23:59:59', k.status === 'applied' && k.d === day(3) && k.t === `${day(3)} 23:59:59`, JSON.stringify(k));
  ok('1:1 안내가 진짜 컬럼(linked_sheet_id)으로 나갔다 — 문구는 배정일 문구', notices.length === 1 && notices[0].sheetId === 'wt_sheet1' && notices[0].tabName === '블로그탭' && /에 구매해 주세요\. 그날 밤 12시까지 구매양식을 내야 합니다\.$/.test(notices[0].message), JSON.stringify(notices));
  notices.length = 0;

  let id2 = await mkApp();
  r = await call('post', '/admin/:id/blog-approve', { body: { applicationId: id2 } });
  k = await kstText(id2);
  const secs = (await one(`SELECT EXTRACT(EPOCH FROM (expires_at - NOW()))::int AS s FROM campaign_applications WHERE id = $1`, [id2])).s;
  ok('날짜 없이 승인 = 종전 24시간(86400초 ± 10) · purchase_date 비어 있다', r.statusCode === 200 && r.body.purchaseDate === null && k.d === null && Math.abs(secs - 86400) < 10, `secs=${secs}`);
  ok('날짜 없는 승인의 안내문은 종전 24시간 문구', notices.length === 1 && /24시간 안에 구매/.test(notices[0].message));
  notices.length = 0;

  let id3 = await mkApp();
  r = await call('post', '/admin/:id/blog-approve', { body: { applicationId: id3, purchaseDate: day(-1) } });
  ok('★ 어제 날짜: 400 · 쓰기 0(그대로 blog_pending)', r.statusCode === 400 && r.body.reason === 'purchase_date_past' && (await kstText(id3)).status === 'blog_pending' && (await kstText(id3)).d === null);
  r = await call('post', '/admin/:id/blog-approve', { body: { applicationId: id3, purchaseDate: day(31) } });
  ok('31일 뒤: 400 purchase_date_far · 쓰기 0', r.statusCode === 400 && r.body.reason === 'purchase_date_far' && (await kstText(id3)).status === 'blog_pending');
  r = await call('post', '/admin/:id/blog-approve', { body: { applicationId: id3, purchaseDate: day(0) } });
  k = await kstText(id3);
  ok('오늘 날짜 승인: 기한 = 오늘 KST 23:59:59', r.statusCode === 200 && k.t === `${day(0)} 23:59:59` && k.d === day(0));

  console.log('\n§2 스윕 — 배정일 전 홀드는 만료시키지 않는다');
  const holdSvc = require('../src/services/campaignHold.service');
  const idOld = await mkApp({ status: 'applied', expires_at: new Date(Date.now() - 3600000).toISOString(), decided_at: new Date().toISOString() });   // 기한이 지난 홀드
  const sw = await holdSvc.sweepExpiredHolds(pool);   // 실제 매분 스윕 진입점(동시진행 공고 아닌 공고 = exclude 경로)
  ok('스윕이 돌았고(기한 지난 1건 이상 만료) …', sw.expired >= 1, JSON.stringify(sw));
  ok('★ 기한이 지난 홀드는 종전대로 expired', (await kstText(idOld)).status === 'expired');
  ok('★ 배정일이 아직 안 온 홀드(승인 완료)는 applied 그대로 — 스윕이 만료시키지 않는다', (await kstText(id1)).status === 'applied' && (await kstText(id1)).t === `${day(3)} 23:59:59`);
  ok('날짜 없는 24시간 홀드도 그대로(종전)', (await kstText(id2)).status === 'applied');

  console.log('\n§3 work-detail — 진짜 SELECT');
  const wd = (p8, tok) => call('get', '/:id/work-detail', { query: { phone8: p8, holdToken: tok } });
  const row1 = await one(`SELECT phone8, hold_token FROM campaign_applications WHERE id = $1`, [id1]);
  r = await wd(row1.phone8, row1.hold_token);
  ok('★ 배정일 전 홀드: 403 purchase_wait + 날짜 + 「N월 N일(요일)에 구매해 주세요」', r.statusCode === 403 && r.body.reason === 'purchase_wait' && r.body.purchaseDate === day(3) && r.body.error.includes(U.formatPurchaseDateKo(day(3)) + '에 구매해 주세요'), JSON.stringify(r.body));
  ok('작업 정보(상품 금액·구매양식·옵션)가 없다', !('options' in r.body) && !('application' in r.body) && !/amount|landing|payAmount/i.test(JSON.stringify(r.body)));
  const idCan = await mkApp({ status: 'cancelled', reject_reason: '블로그 주소가 바뀌었어요', decided_at: new Date().toISOString(), decided_by: '이만수' });
  const rowC = await one(`SELECT phone8, hold_token FROM campaign_applications WHERE id = $1`, [idCan]);
  r = await wd(rowC.phone8, rowC.hold_token);
  ok('승인 취소된 건: 403 approval_cancelled + 사유', r.statusCode === 403 && r.body.reason === 'approval_cancelled' && r.body.cancelReason === '블로그 주소가 바뀌었어요', JSON.stringify(r.body));
  const idSelf = await mkApp({ status: 'cancelled' });
  const rowS = await one(`SELECT phone8, hold_token FROM campaign_applications WHERE id = $1`, [idSelf]);
  r = await wd(rowS.phone8, rowS.hold_token);
  ok('리뷰어가 스스로 취소한 건은 종전 expired', r.statusCode === 403 && r.body.reason === 'expired');

  console.log('\n§4 구매양식 제출 게이트 — 진짜 홀드 조회 SELECT');
  const submitRouter = require('../src/routes/submit.routes');
  const orderLayer = submitRouter.stack.find(l => l.route && l.route.path === '/order' && l.route.methods.post);
  const orderHandler = orderLayer.route.stack[orderLayer.route.stack.length - 1].handle;
  const callOrder = (body) => new Promise((resolve) => {
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { resolve({ statusCode: this.statusCode, body: b }); return this; }, set() { return this; } };
    Promise.resolve(orderHandler({ body, headers: {} }, res, (err) => resolve({ next: true, err }))).catch((err) => resolve({ threw: true, err }));
  });
  const bodyOf = (appId, row) => ({ sheetId: 'wt_sheet1', tabName: '블로그탭', recipient: '김블로', phone: '010-1111-2222', address: '서울', price: '10000', orderer: '김블로', userId: 'uid', bank: '국민', account: '1', depositor: '김블로', campaignId: 'c1', campaignApplicationId: String(appId), holdToken: row.hold_token, holdPhone8: row.phone8 });
  const writesBefore = Number((await one(`SELECT COUNT(*)::int AS n FROM order_submissions`)).n);
  let o = await callOrder(bodyOf(id1, row1));
  ok('★ 진짜 SELECT: 배정일(+3일) 전 제출 = 409 purchase_wait · 쓰기 0(주문 0)', o.statusCode === 409 && o.body.reason === 'purchase_wait' && o.body.purchaseDate === day(3) && Number((await one(`SELECT COUNT(*)::int AS n FROM order_submissions`)).n) === writesBefore, JSON.stringify(o.body || o));
  const rowToday = await one(`SELECT phone8, hold_token FROM campaign_applications WHERE id = $1`, [id3]);
  // 당일 홀드는 게이트에 안 걸린다(이후 단계는 이 최소 DB 에 없는 표를 읽으므로 던질 수 있다 — 게이트 통과만 본다)
  o = await callOrder(bodyOf(id3, rowToday));
  ok('★ 진짜 SELECT: 배정일 당일 홀드는 게이트에 안 걸린다', !(o.body && o.body.reason === 'purchase_wait'));
  o = await callOrder(bodyOf(id2, await one(`SELECT phone8, hold_token FROM campaign_applications WHERE id = $1`, [id2])));
  ok('날짜 없는 24시간 홀드는 게이트에 안 걸린다', !(o.body && o.body.reason === 'purchase_wait'));
  const RealDate = Date;
  const setNow = (iso) => { const t = new RealDate(iso).getTime(); global.Date = class extends RealDate { constructor(...a) { if (a.length === 0) super(t); else super(...a); } static now() { return t; } }; };
  const kstAt = (d, hh, mm, ss) => new RealDate(`${d}T${hh}:${mm}:${ss}+09:00`).toISOString();
  setNow(kstAt(day(2), '23', '59', '59'));
  o = await callOrder(bodyOf(id1, row1));
  ok('배정일 전날 23:59:59 KST 제출 = 아직 409', o.statusCode === 409 && o.body.reason === 'purchase_wait');
  setNow(kstAt(day(3), '00', '00', '00'));
  o = await callOrder(bodyOf(id1, row1));
  ok('배정일 00:00:00 KST 제출 = 게이트 통과', !(o.body && o.body.reason === 'purchase_wait'));
  global.Date = RealDate;

  console.log('\n§5 당일 확정 — confirmHoldInTx');
  {
    const soon = await mkApp({ status: 'applied', expires_at: new Date(Date.now() + 60000).toISOString(), purchase_date: day(0), decided_at: new Date().toISOString() });   // 오늘 23:59 쯤(기한 1분 전)
    const r0 = await one(`SELECT phone8, hold_token FROM campaign_applications WHERE id = $1`, [soon]);
    const os = (await one(`INSERT INTO order_submissions (campaign_application_id) VALUES ($1) RETURNING id`, [soon])).id;
    const res = await holdSvc.confirmHoldInTx(clientOf(), { applicationId: soon, campaignId: 'c1', phone8: r0.phone8, holdToken: r0.hold_token, orderSubmissionId: os, sheetId: 'wt_sheet1', gid: '', tabName: '블로그탭', skipTabBinding: true });
    ok('★ 배정일 기한 안(23:59:59 전)에 확정: confirmed · status=submitted', res === 'confirmed' && (await kstText(soon)).status === 'submitted', String(res));
    const late = await mkApp({ status: 'applied', expires_at: new Date(Date.now() - 120000).toISOString(), purchase_date: day(0), decided_at: new Date().toISOString() });   // 기한(23:59:59) 2분 뒤
    const r1 = await one(`SELECT phone8, hold_token FROM campaign_applications WHERE id = $1`, [late]);
    const os2 = (await one(`INSERT INTO order_submissions (campaign_application_id) VALUES ($1) RETURNING id`, [late])).id;
    const res2 = await holdSvc.confirmHoldInTx(clientOf(), { applicationId: late, campaignId: 'c1', phone8: r1.phone8, holdToken: r1.hold_token, orderSubmissionId: os2, sheetId: 'wt_sheet1', gid: '', tabName: '블로그탭', skipTabBinding: true });
    ok('기한(배정일 23:59:59 + 유예 30초)을 넘긴 제출은 종전 late(자동 확정 아님)', res2 === 'late' && (await kstText(late)).status === 'applied');
  }

  console.log('\n§6 날짜 변경');
  r = await call('post', '/admin/:id/blog-purchase-date', { body: { applicationId: id1, purchaseDate: day(5) } });
  k = await kstText(id1);
  ok('★ 변경 200 · purchase_date·expires_at 재계산(새 날짜 KST 23:59:59) · status 그대로 applied', r.statusCode === 200 && r.body.purchaseDate === day(5) && k.d === day(5) && k.t === `${day(5)} 23:59:59` && k.status === 'applied', JSON.stringify(r.body) + JSON.stringify(k));
  ok('날짜 변경 안내문이 1:1 로 나갔다', notices.some(n => /로 바뀌었습니다/.test(n.message)));
  const idSub = await mkApp({ status: 'applied', expires_at: new Date(Date.now() + 86400000).toISOString(), purchase_date: day(2), decided_at: new Date().toISOString() });
  await db.query(`UPDATE campaign_applications SET order_submission_id = gen_random_uuid() WHERE id = $1`, [idSub]);
  r = await call('post', '/admin/:id/blog-purchase-date', { body: { applicationId: idSub, purchaseDate: day(5) } });
  ok('★ 구매양식 접수 흔적이 있는 건은 거절(409 form_submitted) · 날짜 그대로', r.statusCode === 409 && r.body.reason === 'form_submitted' && (await kstText(idSub)).d === day(2));
  const idNoDate = await mkApp({ status: 'applied', expires_at: new Date(Date.now() + 86400000).toISOString(), decided_at: new Date().toISOString() });
  r = await call('post', '/admin/:id/blog-purchase-date', { body: { applicationId: idNoDate, purchaseDate: day(5) } });
  ok('날짜 없는(24시간) 승인 건은 거절 no_purchase_date', r.statusCode === 409 && r.body.reason === 'no_purchase_date' && (await kstText(idNoDate)).d === null);

  console.log('\n§7 승인 취소 — 자리·정원 반환');
  // 정원 1 공고: 한 명 승인(날짜 있음) → 다른 신청은 정원 가득 → 취소 → 다른 신청 승인 가능
  await db.query(`INSERT INTO recruit_campaigns (id, title, recruit_total, linked_sheet_id, linked_tab_name) VALUES ('c2', '정원1', 1, 'wt_sheet2', '탭2')`);
  const a1 = await mkApp({ campaign_id: 'c2' });
  const a2 = await mkApp({ campaign_id: 'c2' });
  const p2 = (body) => call('post', '/admin/:id/blog-approve', { params: { id: 'c2' }, body });
  r = await p2({ applicationId: a1, purchaseDate: day(4) });
  ok('정원 1: 첫 승인 200', r.statusCode === 200);
  r = await p2({ applicationId: a2, purchaseDate: day(4) });
  ok('★ 정원이 찬 뒤 두 번째 승인은 거절(capacity_full) — 날짜가 있어도 정원 규칙은 그대로', r.statusCode === 409 && r.body.reason === 'capacity_full');
  r = await call('post', '/admin/:id/blog-approval-cancel', { params: { id: 'c2' }, body: { applicationId: a1, reason: '블로그 주소를 확인할 수 없어요' } });
  k = await kstText(a1);
  const row = await one(`SELECT reject_reason, decided_by, dismissed_at FROM campaign_applications WHERE id = $1`, [a1]);
  ok('취소 200 · status=cancelled(기존 취소와 같은 값) · 사유·누가 기록 · dismissed 안 찍음', r.statusCode === 200 && k.status === 'cancelled' && row.reject_reason === '블로그 주소를 확인할 수 없어요' && row.decided_by === '이만수' && row.dismissed_at === null, JSON.stringify(r.body));
  ok('취소 안내가 1:1 로 나갔다(사유 포함)', notices.some(n => n.sheetId === 'wt_sheet2' && /승인이 취소되었습니다\.\n사유: 블로그 주소를 확인할 수 없어요/.test(n.message)));
  r = await p2({ applicationId: a2, purchaseDate: day(4) });
  ok('★ 자리·정원 반환: 취소 뒤에는 다른 신청이 승인된다', r.statusCode === 200 && r.body.ok === true, JSON.stringify(r.body));
  r = await call('post', '/admin/:id/blog-approval-cancel', { params: { id: 'c2' }, body: { applicationId: a2 + 999, reason: '없음' } });
  ok('없는 신청 404', r.statusCode === 404);
  // 취소 뒤 같은 번호가 다시 신청해도 부분 유니크에 안 걸린다(cancelled 는 유니크 밖)
  const again = await one(`SELECT phone8 FROM campaign_applications WHERE id = $1`, [a1]);
  let reapplyOk = true;
  try { await db.query(`INSERT INTO campaign_applications (campaign_id, applicant_name, phone8, owner_phone8, status, hold_token) VALUES ('c2', '다시', $1, $1, 'blog_pending', 'tok-again')`, [again.phone8]); } catch (e) { reapplyOk = false; }
  ok('취소된 번호의 재신청이 부분 유니크에 막히지 않는다(기존 취소와 같은 의미)', reapplyOk);
  r = await call('post', '/admin/:id/blog-approval-cancel', { body: { applicationId: idSub, reason: '이미 냄' } });
  ok('★ 구매양식 접수 흔적이 있는 건은 취소 거절(409 form_submitted) · status 그대로', r.statusCode === 409 && r.body.reason === 'form_submitted' && (await kstText(idSub)).status === 'applied');
  r = await call('post', '/admin/:id/blog-approval-cancel', { body: { applicationId: idSub, reason: '' } });
  ok('사유 없이 취소 400', r.statusCode === 400);

  console.log(`\n${passed} passed`);
  process.exit(0);
})().catch(e => { console.error('\n❌', e && e.stack || e); process.exit(1); });
