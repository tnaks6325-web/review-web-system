/**
 * reviewLinkRoute.test.js — 리뷰 링크 제출 창구 `POST /api/submit/review-link` 처리기 시험 (결정 492)
 * 실행: PGLITE_MODULE=$(node -e "console.log(require.resolve('@electric-sql/pglite'))") node tests/reviewLinkRoute.test.js
 * 영수증리뷰 신청 → 참여 확정까지는 실제 처리기를 돌리고(PGlite · 저장소 migrations 그대로), Worker 는 가짜 전송(fetch 자리)으로만 답한다 — 외부 호출 0.
 * 위험: ① 스위치 꺼짐인데 링크 칸·창구가 살아 있다 ② 남의 참여·확정 전 참여에서 Worker 가 불린다(네이버·요금) ③ 켜졌을 때 참여 상세에 칸이 없다/꺼졌는데 있다
 *       ④ Worker 가 죽어도 반려로 막힌다 ⑤ 사진 길(기존 제출)이 달라진다.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

if (!process.env.PGLITE_MODULE) { console.log('SKIP embedded PostgreSQL regression (PGLITE_MODULE not set)'); process.exit(0); }
let pass = 0;
const t = (name, cond) => { assert(cond, name); pass++; console.log('  ✓ ' + name); };
const SERVER = path.join(__dirname, '..');
const TAB = '12월 가짜카페 영수증리뷰', WO = 'wo_receipt_link', CAMP = 'camp_receipt_link', OPT = '가짜카페 역삼점';
const FID = n => `fake_receipt_link_${String(n).padStart(4, '0')}_abcdefghijk`;
const TEMPLATE = { core: ['번호', '구매일자', '주문번호', '수취인', 'id', '연락처', '주소', '은행', '계좌번호', '예금주', '결제금액', '리뷰', '입금', '비고'] };
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-review-link-route';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';
delete process.env.REVIEW_CAPTURE_URL; delete process.env.REVIEW_CAPTURE_TOKEN; delete process.env.REVIEW_LINK_HARD_OFF;

async function openDb() {
  const { PGlite } = require(process.env.PGLITE_MODULE);
  const db = new PGlite();
  const dir = path.join(SERVER, 'migrations');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    try { await db.exec(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { /* PGlite 에 없는 확장을 쓰는 몇 파일 — 이 시험의 표와 무관 */ }
  }
  return db;
}
function poolOf(db) {
  const query = async (sql, params) => { const r = await db.query(sql, params || []); return { rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length }; };
  return { query, connect: async () => ({ query, release() {} }), on() {}, end: async () => {} };
}
function fakeRes() {
  const res = { statusCode: 200, body: null, headers: {}, sent: null };
  res.status = c => { res.statusCode = c; return res; }; res.json = b => { res.body = b; return res; }; res.send = b => { res.sent = b; return res; };
  res.set = (k, v) => { res.headers[k] = v; return res; }; res.setHeader = res.set;
  return res;
}
function handlerOf(router, method, p) {
  const layer = router.stack.find(l => l.route && l.route.path === p && l.route.methods[method]);
  return layer && layer.route.stack[layer.route.stack.length - 1].handle;
}

(async () => {
  console.log('\n▶ 리뷰 링크 제출 창구 — 영수증리뷰 참여 확정 뒤');
  const db = await openDb(); const pool = poolOf(db);
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  const q = (s, p) => pool.query(s, p);
  const rp = require('../src/services/receiptPool.service');
  const svc = require('../src/services/reviewLinkCapture.service');
  const drive = require('../src/services/drive.service');
  drive.downloadFile = async (id) => ({ buffer: Buffer.from('IMG:' + id), mimeType: 'image/jpeg', name: id });

  await q(`INSERT INTO app_settings (key, value) VALUES ('worktable_template', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(TEMPLATE)]);
  const receipts = [1, 2].map(n => ({ file_id: FID(n) }));
  const place = { name: OPT, url: 'https://map.naver.com/p/entry/place/0000000', option_schema_version: 2, product_mode: 'none',
    base: { pay: 0, count: 2, daily: 0, review_type_mix: [] }, options: [], receipt: { review_deadline_days: 3, place_address: '서울 가짜구 가짜로 1', receipts } };
  const wo = { id: WO, title: TAB, work_kind: 'receipt', workboard_schema_version: 2, recruit_count: 2, review_fee: 5000, pay_amount: 0, start_date: null, product_options_json: JSON.stringify([place]) };
  await q(`INSERT INTO work_orders (id, title, work_kind, workboard_schema_version, recruit_count, review_fee, pay_amount, product_options_json, status) VALUES ($1,$2,'receipt',2,2,5000,0,$3,'published')`, [WO, TAB, wo.product_options_json]);
  for (const r of receipts) await rp.registerReceiptUpload(r.file_id, { source: 'upload:intranet', mimeType: 'image/jpeg' });
  const made = await require('../src/services/sheetlessAccept.service').createSheetlessWorktable({ workOrder: wo, tabName: TAB, by: 'test' });
  const sheetId = made.sheetId;
  await q(`INSERT INTO tab_configs (sheet_id, tab_name, tab_gid, work_kind, sheetless, workboard_schema_version) VALUES ($1,$2,$3,'receipt',TRUE,2)`, [sheetId, TAB, made.gid]);
  await made.persist();
  await q(`INSERT INTO recruit_campaigns (id, title, status, participation_mode, linked_sheet_id, linked_tab_name, linked_tab_gid, work_kind, recruit_total, daily_limit, hold_ttl_min, multi_account_mode, review_fee)
           VALUES ($1,$2,'active',TRUE,$3,$4,$5,'receipt',2,2,20,FALSE,5000)`, [CAMP, OPT, sheetId, TAB, made.gid]);
  await q(`INSERT INTO campaign_options (campaign_id, opt_key, product_name, unit_kind, pay_amount, recruit_total, daily_limit, status, sort_order) VALUES ($1,$2,$2,'product',0,2,0,'active',0)`, [CAMP, OPT]);

  const campaignRoutes = require('../src/routes/campaign.routes'), submitRoutes = require('../src/routes/submit.routes');
  const apply = handlerOf(campaignRoutes, 'post', '/:id/apply'), detailH = handlerOf(campaignRoutes, 'get', '/:id/work-detail');
  const joinH = handlerOf(submitRoutes, 'post', '/receipt'), linkH = handlerOf(submitRoutes, 'post', '/review-link');
  t('창구가 라우터에 있다', typeof linkH === 'function');
  const call = async (h, { body = {}, params = {}, query = {}, headers = {} } = {}) => {
    const res = fakeRes(); let err = null;
    await h({ body, params, query, headers, ip: '127.0.0.1', get: () => '' }, res, e => { err = e; });
    if (err) throw err; return res;
  };
  for (const [n, ph] of [['가짜하나', '01011112222'], ['가짜둘', '01033334444']]) {
    await q(`INSERT INTO reviewers (name, phone, bank_name, bank_account, account_holder, address) VALUES ($1,$2,'가짜은행',$3,$1,'서울 가짜구')`, [n, ph, '000-' + ph.slice(-4)]);
  }
  const rs = require('../src/services/reviewerSession.service');
  const who = async (n, ph) => { const p8 = ph.slice(-8); const id = (await q('SELECT id FROM reviewers WHERE phone8 = $1', [p8])).rows[0].id;
    return { name: n, phone: ph, p8, id, H: { 'x-reviewer-token': rs.issueReviewerSession({ ownerReviewerId: id, loginName: n, loginPhone8: p8 }) } }; };
  const A = await who('가짜하나', '01011112222'), B = await who('가짜둘', '01033334444');
  const ap = await call(apply, { params: { id: CAMP }, body: { name: A.name, phone: A.phone, optionKey: OPT }, headers: A.H });
  const appA = ap.body;
  await q('UPDATE campaign_applications SET owner_reviewer_id = $2 WHERE id = $1', [appA.applicationId, A.id]);
  const body = (extra) => ({ campaignId: CAMP, campaignApplicationId: appA.applicationId, holdToken: appA.holdToken, holdPhone8: A.p8, loginPhone8: A.p8, ...(extra || {}) });

  // Worker 가짜 — global fetch 자리
  const realFetch = globalThis.fetch; let wCalls = 0; let wAnswer = null;
  let lastCall = null;
  globalThis.fetch = async (url, opt) => { wCalls++; lastCall = { url, opt }; const a = typeof wAnswer === 'function' ? wAnswer(url, opt) : wAnswer; return { ok: true, status: 200, json: async () => a }; };
  const IMG = Buffer.from('FAKE' + 'y'.repeat(500)).toString('base64');
  const good = (store, method, rid) => ({ status: 'ok', finalUrl: 'https://m.place.naver.com/my/aa11/reviewfeed?reviewId=' + rid, reviewId: rid, ms: 5000,
    data: { found: true, store, storeFromTitle: store, visitDate: '5.6.수', visitDateLong: '5월 06일 수요일', visitNth: '1', verifyMethod: method }, image: { mime: 'image/jpeg', base64: IMG, width: 780, height: 1254, textTop: 0.6 } });

  try {
    console.log('\n1) 스위치 꺼짐(기본) = 종전 그대로');
    svc._resetForTest();
    let r = await call(linkH, { body: body({ link: 'https://naver.me/GcAunNs8' }), headers: A.H });
    t('★ 스위치·환경변수 없음 → {ok:true, enabled:false} · Worker 호출 0 · 기록 0', r.statusCode === 200 && r.body.ok === true && r.body.enabled === false && wCalls === 0 && (await q('SELECT COUNT(*)::int AS n FROM review_link_checks')).rows[0].n === 0);
    await q(`INSERT INTO app_settings (key, value) VALUES ('review_link_capture', '{"mode":"on"}') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    svc._resetForTest();
    r = await call(linkH, { body: body({ link: 'https://naver.me/GcAunNs8' }), headers: A.H });
    t('★ 스위치만 켜고 환경변수가 없으면 여전히 꺼짐(Worker 주소·열쇠가 있어야 켜진다)', r.body.enabled === false && wCalls === 0);

    console.log('\n2) 켜졌을 때 — 확정 전 · 남의 참여 · 로그인 없음은 Worker 를 부르지 않는다');
    process.env.REVIEW_CAPTURE_URL = 'https://worker.example/'; process.env.REVIEW_CAPTURE_TOKEN = 'secret-token'; svc._resetForTest();
    wAnswer = good(OPT, '영수증', 'a1a1a1a1a1a1a1a1a1a1a1a1');
    const noTok = await call(linkH, { body: body({ link: 'https://naver.me/GcAunNs8' }) });
    t('리뷰어 로그인 없음 = 401 · Worker 0', noTok.statusCode === 401 && wCalls === 0);
    const other = await call(linkH, { body: body({ link: 'https://naver.me/GcAunNs8' }), headers: B.H });
    t('★★ 다른 리뷰어 = 403(남의 참여로 네이버를 부르지 못한다) · Worker 0', other.statusCode === 403 && wCalls === 0);
    const early = await call(linkH, { body: body({ link: 'https://naver.me/GcAunNs8' }), headers: A.H });
    t('★ 참여 확정 전 = 409 REVIEW_LINK_NOT_JOINED · Worker 0', early.statusCode === 409 && early.body.code === 'REVIEW_LINK_NOT_JOINED' && wCalls === 0);
    const det0 = await call(detailH, { params: { id: CAMP }, query: { phone8: A.p8, holdToken: appA.holdToken } });
    t('참여 상세(확정 전)에는 reviewLink 칸이 없다', !('reviewLink' in det0.body));

    const okJ = await call(joinH, { body: body(), headers: A.H });
    t('참여 확정(실제 처리기) 통과', okJ.statusCode === 200 && okJ.body.ok);
    const poolA = await rp.poolForApplication(pool, appA.applicationId);

    console.log('\n3) 켜짐 + 확정 뒤');
    const det1 = await call(detailH, { params: { id: CAMP }, query: { phone8: A.p8, holdToken: appA.holdToken } });
    t('★ 참여 상세에 reviewLink {on:true, rejects:0, photoAfter:2, kind:receipt, limitSec:12}', det1.body.reviewLink && det1.body.reviewLink.on === true && det1.body.reviewLink.rejects === 0 && det1.body.reviewLink.photoAfter === 2 && det1.body.reviewLink.kind === 'receipt' && det1.body.reviewLink.limitSec === 12);
    r = await call(linkH, { body: body({ link: 'https://naver.me/GcAunNs8' }), headers: A.H });
    t('★★ 같은 매장·영수증 → ok · 사진 · 읽은 값', r.statusCode === 200 && r.body.enabled === true && r.body.state === 'ok' && r.body.image.base64 === IMG && r.body.read.store === OPT && wCalls === 1);
    t('Worker 호출: 환경변수 주소로 POST · 비밀 열쇠는 헤더에만(본문·주소에 없음)', lastCall && lastCall.url === 'https://worker.example/' && lastCall.opt.method === 'POST' && lastCall.opt.headers['x-capture-token'] === 'secret-token' && !String(lastCall.opt.body).includes('secret-token') && JSON.parse(lastCall.opt.body).url === 'https://naver.me/GcAunNs8');
    const row = (await q('SELECT row_index, sheet_id, tab_name, work_kind, state FROM review_link_checks ORDER BY id DESC LIMIT 1')).rows[0];
    t('★ 기록의 작업 줄 = 배정된 영수증 줄(리뷰 제출·검수와 같은 줄)', Number(row.row_index) === Number(poolA.seq) && row.sheet_id === sheetId && row.tab_name === TAB && row.work_kind === 'receipt' && row.state === 'ok');
    wAnswer = good('참진한의원 강남', '예약', 'b2b2b2b2b2b2b2b2b2b2b2b2');
    r = await call(linkH, { body: body({ link: 'https://naver.me/xcg8PJM4' }), headers: A.H });
    t('★ 다른 매장 링크 → 자동 반려 1회(사진 길은 아직)', r.body.state === 'reject' && r.body.reason === 'store_differs' && r.body.rejects === 1 && r.body.photoOpen === false);
    r = await call(linkH, { body: body({ link: 'https://naver.me/xcg8PJM4' }), headers: A.H });
    t('★ 같은 링크를 한 번 더 → 반려 2회 → 사진 길 열림', r.body.rejects === 2 && r.body.photoOpen === true);
    const det2 = await call(detailH, { params: { id: CAMP }, query: { phone8: A.p8, holdToken: appA.holdToken } });
    t('★ 새로고침해도(참여 상세) 반려 2회가 남아 사진 길이 열려 있다', det2.body.reviewLink.rejects === 2);
    wAnswer = { status: 'private', ms: 2000 };
    r = await call(linkH, { body: body({ link: 'https://naver.me/xsZNjY17' }), headers: A.H });
    t('★ 비공개 → 반려 아님 · 사진 길(private)', r.body.state === 'unavailable' && r.body.uiReason === 'private' && r.body.photoOpen === true && r.body.rejects === 2);
    globalThis.fetch = async () => { throw new Error('worker down'); };
    r = await call(linkH, { body: body({ link: 'https://naver.me/zzDownXXXX' }), headers: A.H });
    t('★★ Worker 가 죽어 있어도 200 · 확인 못 함 · 사진 길(fail-open — 500 이 아니다)', r.statusCode === 200 && r.body.ok === true && r.body.state === 'unavailable' && r.body.photoOpen === true);
    r = await call(linkH, { body: body({ link: 'https://example.com/x' }), headers: A.H });
    t('잘못된 링크 → invalid + 안내(네이버 호출 없음)', r.body.state === 'invalid' && /네이버 리뷰 링크가 아니에요/.test(r.body.msg));
    r = await call(linkH, { body: { ...body({ link: 'https://naver.me/GcAunNs8' }), holdToken: 'wrong' }, headers: A.H });
    t('홀드 토큰이 틀리면 403', r.statusCode === 403);

    console.log('\n4) 스위치를 다시 끄면(비상 끄기) 다음 호출부터 종전');
    process.env.REVIEW_LINK_HARD_OFF = '1'; svc._resetForTest();
    r = await call(linkH, { body: body({ link: 'https://naver.me/GcAunNs8' }), headers: A.H });
    const det3 = await call(detailH, { params: { id: CAMP }, query: { phone8: A.p8, holdToken: appA.holdToken } });
    t('★ REVIEW_LINK_HARD_OFF=1 → 창구 enabled:false · 참여 상세에 칸 없음(= 사진 길)', r.body.enabled === false && !('reviewLink' in det3.body));
    delete process.env.REVIEW_LINK_HARD_OFF;
    console.log(`\n✅ reviewLinkRoute — ${pass} 케이스 통과`);
  } finally { globalThis.fetch = realFetch; delete process.env.REVIEW_CAPTURE_URL; delete process.env.REVIEW_CAPTURE_TOKEN; }
  process.exit(0);
})().catch(e => { console.error('❌ 실패:', e); process.exit(1); });
