/**
 * blogStaffPostingWaive.test.js — 블로그체험단 2단계 정책 답(사용자 2026-12-21): 직원이 블로거 대신 포스팅을 냈으면
 * 「받았어요」 단계를 생략한다(409 로 막지 않는다) · 그 줄은 빠른 포스팅 추가금 0원 · 입금은 막지 않는다. (결정 512 · migration 249)
 * 실행: node tests/blogStaffPostingWaive.test.js   (PGlite 구간은 시험 실행기가 PGLITE_MODULE 을 줄 때만)
 *
 *  ① 판정(blogPayoutOf): 직원 대행 + 받았어요 없음 + 포스팅 시각 있음 → 추가금 0 · 보류 없음 · 표시용 staffPosted
 *     · 블로거가 이미 받았어요를 눌렀으면 종전 계산 · 구간표 못 읽음/포스팅 시각 없음은 여전히 보류(fail-closed)
 *  ② 입금 목록(실제 listPaymentTargets): 대행 줄 = 상품값 + 원고료만 · payable · feeBonus 키 없음 · blogStaffPosted:true
 *  ③ 저장된 값으로만 판정: `order_submissions.blog_posted_by_staff`(migration 249 · REQUIRED_SCHEMA) — NOW()·화면 값 금지
 *  ④ 실제 SQL(PGlite): 직원 포스팅 게이트 통과 · stamp 가 대행 사실을 박제(받았어요 뒤엔 박제 안 함) · 블로거 재제출은 첫 박제를 안 바꿈
 *     · 대행 뒤 받았어요 = 409 blog_already_posted(기존) · 블로거 본인 게이트는 그대로
 *  ⑤ 작업보드 [📎 리뷰 대신 제출](manualWorkdeskReviewSubmit): 사전 확인이 「추가금 없이 제출」 사실을 알려 주고, 제출이 대행 사실을 박제한다
 *  ⑥ 직원 화면 문구(확인창·안내줄) · 입금관리 「대행 제출 · 추가금 없음」 표시
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const SERVER = path.join(__dirname, '..');
const SRC = p => path.join(SERVER, 'src', p);
const FRONT = path.join(SERVER, '..', 'frontend');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-blog-staff-waive-secret';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://u:p@127.0.0.1:1/none';

let pass = 0;
const t = (name, cond, extra) => { assert(cond, name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); pass++; console.log('  ✓ ' + name); };
const J = o => JSON.stringify(o);
const KST = s => new Date(s + '+09:00');
const TIERS = [{ withinDays: 3, amount: 20000 }, { withinDays: 5, amount: 10000 }];
const NO_COMMENT = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

function withStubPool(handler, run) {
  const poolPath = require.resolve(SRC('db/pool'));
  const modPath = require.resolve(SRC('services/payment.service'));
  const advPath = require.resolve(SRC('services/advertiserPayout.service'));
  const stub = {
    query: async (sql, params) => (await handler(String(sql), params)) || { rows: [], rowCount: 0 },
    connect: async () => ({ query: stub.query, release() {} }),
  };
  const orig = require.cache[poolPath];
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: stub };
  delete require.cache[modPath]; delete require.cache[advPath];
  return Promise.resolve().then(() => run(require(modPath))).finally(() => {
    delete require.cache[modPath]; delete require.cache[advPath];
    if (orig) require.cache[poolPath] = orig; else delete require.cache[poolPath];
  });
}
const WO_PAID = JSON.stringify([{ name: 'x', base: { pay: 15900 }, options: [] }]);
function payHandler(o = {}) {
  const woCols = { workOrderId: 'wo_1', workOrderPayAmount: 159000, workOrderOptionsJson: WO_PAID };
  return (sql) => {
    if (/blog_payout_inputs/.test(sql)) {
      return { rows: o.blog ? [{ sheetId: 'S1', tabName: 'T1', rowIndex: 3, snap: o.blog.snap === undefined ? null : o.blog.snap,
        deliveredAt: o.blog.deliveredAt || null, postedAt: o.blog.postedAt || null, postedByStaff: o.blog.postedByStaff === undefined ? null : o.blog.postedByStaff }] : [] };
    }
    if (/receipt_payout_seats/.test(sql)) return { rows: [] };
    if (/FROM booking_slots s JOIN work_orders wo/.test(sql)) return { rows: [] };
    if (/FROM review_index ri/.test(sql)) return { rows: [{ sheetId: 'S1', tabName: 'T1', rowIndex: 3, reviewerName: '김리뷰', phone8: '12345678', startDate: '11 / 3 (월)', productName: '더스트 휴그로 H', amountCells: { '결제금액': '15,900' } }] };
    if (/SELECT transfer_bank FROM tab_configs/.test(sql)) return { rows: [{ transfer_bank: '' }] };
    if (/SELECT transfer_bank FROM recruit_campaigns/.test(sql)) return { rows: [] };
    if (/FROM recruit_campaigns c/.test(sql)) return { rows: [{ id: 'camp_1', title: '휴그로 자사몰', sheetId: 'S1', tabName: 'T1', reviewFee: 1500, transferBank: 'kbank', transferMemo: '휴그로망고', goodsCostType: '계산서(농협)', workKind: 'blog', ...woCols }] };
    if (/FROM tab_configs tc/.test(sql)) return { rows: [{ sheetId: 'S1', tabName: 'T1', label: '휴그로 자사몰', transferBank: '', depositName: '', goodsCostType: '계산서(농협)', workKind: '', ...woCols }] };
    if (/zero_price_linked_orders/.test(sql)) return { rows: [] };
    if (/FROM order_submissions/.test(sql) && !/FROM unnest/.test(sql)) return { rows: [{ sheetId: 'S1', tabName: 'T1', sheetRow: 3, price: '15900', feeSnapshot: null, orderedAt: '2026-11-03T09:00:00+09:00', bank: '국민은행', account: '12345678901', depositor: '김리뷰' }] };
    if (/FROM unnest/.test(sql) && /order_submissions/.test(sql) && /os\.bank/.test(sql)) return { rows: [{ sheetId: 'S1', tabName: 'T1', rowIndex: 3, bank: '국민은행', account: '12345678901', depositor: '김리뷰', orderedAt: '2026-11-03T09:00:00+09:00' }] };
    return { rows: [] };
  };
}
const other = it => (it.issues || []).filter(x => x !== 'dual_bundle_check_failed');   // 스텁 pool 한계(동시진행 재료 없음)
async function listOne(o) {
  return withStubPool(payHandler(o), async svc => {
    const r = await svc.listPaymentTargets({ includeFinished: true, includeAdvertiserPaid: true });
    assert.strictEqual(r.items.length, 1);
    return r.items[0];
  });
}

(async () => {
  console.log('\n▶ 직원 대행 포스팅 — 받았어요 생략 · 추가금 0원 · 입금 막지 않음\n');

  /* ── ① 판정 ─────────────────────────────────────────────────────── */
  console.log('① 판정 blogPayoutOf');
  const { blogPayoutOf } = require('../src/services/payment.service');
  const ev = (d, p, staff, snap = TIERS) => blogPayoutOf({ isBlog: true, input: { snap, deliveredAt: d, postedAt: p, postedByStaff: staff } });
  const waived = ev(null, KST('2026-12-04T10:00:00'), true);
  t('★★★ 직원 대행 + 받았어요 없음 + 포스팅 시각 있음 = 추가금 0 · 보류 사유 없음(입금을 막지 않는다)', waived.bonus === 0 && waived.issues.length === 0, waived);
  t('★ 대행으로 건너뛴 줄은 표시용 표지(staffPosted)를 단다 — 화면이 「대행 제출 · 추가금 없음」을 그린다', waived.staffPosted === true, waived);
  t('★★ 받았어요 없음 + 대행 표지 없음 = 종전대로 보류(blog_delivered_missing) — 정상 경로의 안전핀은 그대로', J(ev(null, KST('2026-12-04T10:00:00'), null).issues) === '["blog_delivered_missing"]');
  t('★★ 대행 표지가 false 여도 종전대로 보류', J(ev(null, KST('2026-12-04T10:00:00'), false).issues) === '["blog_delivered_missing"]');
  const afterDelivered = ev(KST('2026-12-01T10:00:00'), KST('2026-12-04T23:59:59'), true);
  t('★★★ 블로거가 받았어요를 누른 뒤 직원이 대행 제출 = 종전 계산(받은 날 기준 3일 안 = 20,000)', afterDelivered.bonus === 20000 && afterDelivered.issues.length === 0 && !afterDelivered.staffPosted, afterDelivered);
  t('★★ 대행 표지가 있어도 포스팅 시각이 없으면 보류(blog_posted_missing — 대행이 실제로 들어왔다는 근거가 없다)', ev(null, null, true).issues.includes('blog_posted_missing'));
  t('★★ 구간표를 못 읽으면 대행이어도 보류(blog_bonus_unknown) — 모르는 것을 0 으로 접지 않는다', J(ev(null, KST('2026-12-04T10:00:00'), true, '{깨짐').issues) === '["blog_bonus_unknown"]');
  t('★ 구간표 없음(대행 표지만 있음) = 추가금 0 · 사유 없음 · 표지 없음(조용한 종전)', J(ev(null, null, true, null)) === J({ bonus: 0, tierDays: null, issues: [] }));
  const fnSrc = NO_COMMENT(blogPayoutOf.toString());
  t('★ 판정 함수 본문에 현재 시각이 없다(NOW·Date.now·new Date() 금지 — 대행 사실도 저장된 값으로만)', !/Date\.now|new Date\(\)|NOW\(\)/i.test(fnSrc));

  /* ── ② 입금 목록 ─────────────────────────────────────────────────── */
  console.log('\n② 실제 listPaymentTargets (스텁 DB)');
  {
    const a = await listOne({ blog: { snap: TIERS, deliveredAt: null, postedAt: KST('2026-12-04T10:00:00'), postedByStaff: true } });
    t('★★★ 대행 줄 = 상품값 15,900 + 원고료 1,500 = 17,400 · 지급 가능(보류 없음)', a.amount === 17400 && a.reviewFee === 1500 && other(a).length === 0, { amount: a.amount, issues: a.issues });
    t('★ 대행 줄에는 추가금 키(feeBonus)가 없다 · 표시용 blogStaffPosted:true', !('feeBonus' in a) && !('feeBonusDays' in a) && a.blogStaffPosted === true);
    const b = await listOne({ blog: { snap: TIERS, deliveredAt: null, postedAt: KST('2026-12-04T10:00:00'), postedByStaff: null } });
    t('★★ 대행 표지 없는 같은 줄은 종전대로 보류(blog_delivered_missing)', b.payable === false && b.issues.includes('blog_delivered_missing') && !('blogStaffPosted' in b));
    const c = await listOne({ blog: { snap: TIERS, deliveredAt: KST('2026-12-01T10:00:00'), postedAt: KST('2026-12-04T23:59:59'), postedByStaff: null } });
    t('★ 정상 경로(받았어요 → 포스팅) 줄은 그대로 3일 안 = 37,400 · blogStaffPosted 키 없음', c.amount === 37400 && c.feeBonus === 20000 && !('blogStaffPosted' in c));
    const d = await listOne({ blog: { snap: null, deliveredAt: null, postedAt: KST('2026-12-04T10:00:00'), postedByStaff: true } });
    t('구간표 없는 블로그 줄은 대행이어도 모양 불변(blogStaffPosted 키 없음 · 17,400)', d.amount === 17400 && !('blogStaffPosted' in d) && !('feeBonus' in d));
    // createBatch: 대행 줄은 추가금 0 → 화면(blogBonus 없음)과 서버(0)가 같으므로 거절하지 않는다
    const dualPath = require.resolve(SRC('services/dualChannelPayout.service'));
    const dualReal = require(dualPath); const dualSaved = require.cache[dualPath];
    require.cache[dualPath] = { id: dualPath, filename: dualPath, loaded: true, exports: { ...dualReal, dualBundleIncompleteRows: async () => new Map() } };
    const h0 = payHandler({ blog: { snap: TIERS, deliveredAt: null, postedAt: KST('2026-12-04T10:00:00'), postedByStaff: true } });
    let res;
    try {
      res = await withStubPool((sql, p) => { if (/^\s*(INSERT|BEGIN|UPDATE|DELETE)/i.test(sql)) return { rows: [{ id: 'batch-1' }], rowCount: 1 }; return h0(sql, p); }, async svc => {
        const list = await svc.listPaymentTargets({ includeFinished: true });
        const it = list.items[0];
        const row = { sheetId: it.sheetId, tabName: it.tabName, rowIndex: it.rowIndex, payoutFp: it.payoutFp, ...(it.payoutMode ? { payoutMode: it.payoutMode } : {}) };
        let out = null;
        try { out = await svc.createBatch({ bank: 'kbank', rows: [row], by: 'waive-test' }); } catch (e) { out = { threw: e.message }; }
        return { it, out };
      });
    } finally { require.cache[dualPath] = dualSaved; }
    t('준비: 대행 줄은 지급 대상(payable)이다', res.it.payable === true, res.it.issues);
    t('★★ 대행 줄은 createBatch 가 blog_bonus_changed 로 거절하지 않는다(화면 0 = 서버 0)', !(res.out && res.out.skipped && res.out.skipped.some(s => s.reason === 'blog_bonus_changed')), res.out);
  }

  /* ── ③ 저장 · 배선(소스 고정) ───────────────────────────────────── */
  console.log('\n③ 저장된 값 · 배선');
  const mig = fs.readFileSync(path.join(SERVER, 'migrations', '249_blog_posted_by_staff.sql'), 'utf8');
  const mig248 = fs.readFileSync(path.join(SERVER, 'migrations', '248_blog_fast_bonus.sql'), 'utf8');
  t('★ migration 249 에 대행 표지 칸(order_submissions.blog_posted_by_staff BOOLEAN · 더하기만)', /ADD COLUMN IF NOT EXISTS blog_posted_by_staff BOOLEAN/.test(mig) && !/\b(DROP|DELETE|UPDATE|TRUNCATE)\b/i.test(mig.replace(/--.*$/gm, '')));
  // 이미 push 된 248 에 칸을 덧붙이면 PR 환경 DB(248 첫 판 적용됨)에는 칸이 안 생겨 REQUIRED_SCHEMA 가 부팅을 거부했다(2026-12-21 실측) — 새 칸은 새 번호 파일에만
  t('★ 248 에는 대행 표지 칸이 없다(이미 적용된 파일에 덧붙이지 않는다)', !/blog_posted_by_staff/.test(mig248.replace(/--.*$/gm, '')));
  t('★ 249 번 마이그레이션은 이 파일 하나(번호 충돌 없음)', fs.readdirSync(path.join(SERVER, 'migrations')).filter(n => /^249_/.test(n)).join() === '249_blog_posted_by_staff.sql');
  const idx = fs.readFileSync(path.join(SERVER, 'index.js'), 'utf8');
  t('★ REQUIRED_SCHEMA 에 order_submissions.blog_posted_by_staff(칸이 없으면 부팅에서 막는다 — 대행 줄이 조용히 보류로 접히는 것 방지)', /\['order_submissions', 'blog_posted_by_staff'\]/.test(idx));
  const bd = NO_COMMENT(fs.readFileSync(SRC('services/blogDelivery.service.js'), 'utf8'));
  const inputsFn = bd.slice(bd.indexOf('async function payoutInputsForRows'), bd.indexOf('const rowKey'));
  t('★ 입금 재료 조회가 대행 표지(blog_posted_by_staff)를 읽는다 · NOW() 없음(저장된 값만)', /blog_posted_by_staff/.test(inputsFn) && !/NOW\(\)|CURRENT_TIMESTAMP/i.test(inputsFn));
  const ps = NO_COMMENT(fs.readFileSync(SRC('services/payment.service.js'), 'utf8'));
  t('★ 표시용 키는 대행 표지가 선 줄에만(...(blog && blog.staffPosted ? { blogStaffPosted: true } : {}))', /blog && blog\.staffPosted \? \{ blogStaffPosted: true \}/.test(ps));
  const sub = NO_COMMENT(fs.readFileSync(SRC('routes/submit.routes.js'), 'utf8'));
  t('★ /api/submit/review: 게이트가 직원 호출(!reviewerSession)을 알고, 포스팅 시각 stamp 도 같은 사실을 넘긴다', /postingGate\(pool, \{ sheetId, tabName, rowIndex \}, \{ byStaff: !reviewerSession \}\)/.test(sub) && /stampPostedInTx\(completionClient, \{ sheetId, tabName, rowIndex \}, \{ byStaff: !reviewerSession \}\)/.test(sub));
  const tb = NO_COMMENT(fs.readFileSync(SRC('services/trackB.service.js'), 'utf8'));
  const manualBlock = tb.slice(tb.indexOf('async function manualWorkdeskReviewSubmitInTx'), tb.indexOf('async function hideWorkdeskRow'));
  t('★ 작업보드 수동 제출(manualWorkdeskReviewSubmitInTx)이 블로그 줄에서 포스팅 시각 + 대행 표지를 같은 트랜잭션에서 새긴다', /stampPostedInTx\(client, \{ sheetId, tabName, rowIndex: participant\.seq \}, \{ byStaff: true \}\)/.test(manualBlock));
  t('★ 사전 확인(preflight)이 「추가금 없이 제출」 사실을 같은 함수(staffPostingNote)로 알려 준다', /staffPostingNote\(client/.test(tb) && /preflight: true, rowIndex: participant\.seq, submitColumn: submitCol, \.\.\.\(await _blogStaffNoBonusNote\(client/.test(manualBlock));

  /* ── ④ PGlite 실제 SQL ─────────────────────────────────────────── */
  console.log('\n④ PGlite — 게이트 · stamp · 재료 조회 (실제 SQL)');
  if (!process.env.PGLITE_MODULE) { console.log('  SKIP PGlite 구간(PGLITE_MODULE 없음)'); }
  else {
    const { PGlite } = require(process.env.PGLITE_MODULE);
    const extensions = {};
    const base = path.dirname(require.resolve(process.env.PGLITE_MODULE));
    const ext = n => require(require.resolve('@electric-sql/pglite/contrib/' + n, { paths: [base] }))[n];
    try { extensions.pgcrypto = ext('pgcrypto'); extensions.pg_trgm = ext('pg_trgm'); } catch (_) {}
    const db = new PGlite({ extensions });
    const dir = path.join(SERVER, 'migrations');
    for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) { try { await db.exec(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) {} }
    const colRow = (await db.query(`SELECT data_type FROM information_schema.columns WHERE table_name='order_submissions' AND column_name='blog_posted_by_staff'`)).rows[0];
    t('★ migration 249 가 PGlite 에서 boolean 칸을 만든다', colRow && colRow.data_type === 'boolean', colRow);
    await db.exec(mig); await db.exec(mig);
    t('★ 두 번 돌려도 안전', true);

    const pool = { query: (s, p) => db.query(s, p || []).then(r => ({ rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length })) };
    const txc = { query: (s, p) => db.query(s, p || []).then(r => ({ rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length })) };
    const bdSvc = require('../src/services/blogDelivery.service');
    let seq = 500;
    async function seedRow({ snap, delivered = null, posted = null, staff = null }) {
      seq++;
      const { rows: [o] } = await db.query(
        `INSERT INTO order_submissions (sheet_id, tab_name, sheet_row, price, orderer, phone, bank, account, depositor, submitted_at, blog_fast_bonus_snapshot, blog_delivered_at, blog_posted_at, blog_posted_by_staff)
         VALUES ('campaign:camp_w','블로그가짜탭',$1,15900,'가짜블로거','010-0000-0001','국민은행','1234567890','가짜블로거',NOW(),$2::jsonb,$3,$4,$5) RETURNING id`,
        [seq, snap == null ? null : JSON.stringify(snap), delivered, posted, staff]);
      await db.query(
        `INSERT INTO campaign_participants (sheet_id, tab_name, seq, row_json, source, active, phone8, recipient_name, identity_key, order_submission_id)
         VALUES ('SHEET_W','블로그가짜탭',$1,'{}'::jsonb,'worktable',TRUE,'00000001','가짜블로거',$2,$3)`, [seq, 'w:' + seq, o.id]);
      return { id: o.id, target: { sheetId: 'SHEET_W', tabName: '블로그가짜탭', rowIndex: seq } };
    }
    const read = async id => (await db.query(`SELECT blog_delivered_at AS d, blog_posted_at AS p, blog_posted_by_staff AS s FROM order_submissions WHERE id = $1`, [id])).rows[0];

    const r1 = await seedRow({ snap: TIERS });
    const gBlogger = await bdSvc.postingGate(pool, r1.target);
    t('★ 블로거 본인 제출: 받았어요 전 = 종전대로 409(블로거 경로 불변)', gBlogger.block === true && gBlogger.code === 'blog_delivery_required');
    const gStaff = await bdSvc.postingGate(pool, r1.target, { byStaff: true });
    t('★★★ 직원 대행 제출: 받았어요 전이어도 막지 않는다(409 없음)', gStaff.block === false, gStaff);
    const note1 = await bdSvc.staffPostingNote(pool, r1.target);
    t('★ 사전 확인: 구간표 있고 · 받았어요 없고 · 아직 포스팅 전 = blogNoBonus:true', note1.blogNoBonus === true, note1);
    const rNone = await seedRow({ snap: null });
    t('★ 구간표 없는 줄은 사전 확인에 아무 키도 없다(모양 불변)', J(await bdSvc.staffPostingNote(pool, rNone.target)) === '{}');
    const rDel = await seedRow({ snap: TIERS, delivered: new Date() });
    t('★ 블로거가 받았어요를 이미 눌렀으면 「추가금 없이」 문구를 띄우지 않는다', J(await bdSvc.staffPostingNote(pool, rDel.target)) === '{}');

    const nS = await bdSvc.stampPostedInTx(txc, r1.target, { byStaff: true });
    const s1 = await read(r1.id);
    t('★★★ 직원 대행 stamp = 포스팅 시각 + 대행 표지가 같은 문장으로 박제된다', nS === 1 && s1.p instanceof Date && s1.s === true && s1.d === null, s1);
    await new Promise(r => setTimeout(r, 20));
    await bdSvc.stampPostedInTx(txc, r1.target, { byStaff: false });
    const s1b = await read(r1.id);
    t('★★★ 블로거 재제출(보완)이 첫 포스팅 시각도 대행 표지도 바꾸지 않는다', s1b.p.getTime() === s1.p.getTime() && s1b.s === true);
    const gAfter = await bdSvc.postingGate(pool, r1.target);
    t('★★ 대행으로 올라간 줄은 블로거 본인 재제출도 막지 않는다(받았어요 요구 없음 — 보완 제출 막다른 길 방지)', gAfter.block === false, gAfter);
    const mAfter = await bdSvc.markDelivered(pool, r1.target);
    t('★★★ 대행 뒤 블로거가 받았어요 = 409 blog_already_posted(기존) · 받았어요 시각은 계속 비어 있다', mAfter.ok === false && mAfter.code === 'blog_already_posted' && (await read(r1.id)).d === null);
    const note2 = await bdSvc.staffPostingNote(pool, r1.target);
    t('대행 제출이 끝난 줄은 사전 확인 문구가 더 뜨지 않는다', J(note2) === '{}');

    const r2 = await seedRow({ snap: TIERS, delivered: new Date() });
    await bdSvc.stampPostedInTx(txc, r2.target, { byStaff: true });
    const s2 = await read(r2.id);
    t('★★★ 받았어요를 이미 누른 줄을 직원이 대행 제출하면 대행 표지를 박제하지 않는다(종전 계산 — 포스팅일 = 그 제출 시각)', s2.p instanceof Date && s2.s !== true, s2);

    const r3 = await seedRow({ snap: TIERS });
    await bdSvc.stampPostedInTx(txc, r3.target, { byStaff: false });
    t('★ 블로거 본인 제출 stamp 는 대행 표지를 세우지 않는다', (await read(r3.id)).s !== true);

    const ins = await bdSvc.payoutInputsForRows(pool, [r1.target, r3.target]);
    const i1 = ins.get(bdSvc.rowKey(r1.target.sheetId, r1.target.tabName, r1.target.rowIndex));
    t('★ 입금 재료 조회: 대행 줄은 postedByStaff:true · 본인 제출 줄은 true 가 아니다', i1.postedByStaff === true && ins.get(bdSvc.rowKey(r3.target.sheetId, r3.target.tabName, r3.target.rowIndex)).postedByStaff !== true);
    // 실제 입금 판정과 한 번에: 저장값만으로 추가금 0 · 보류 없음
    const pay = blogPayoutOf({ isBlog: true, input: i1 });
    t('★★★ 저장된 값(구간표 · 시각 · 대행 표지)만으로 입금 판정 = 추가금 0 · 보류 없음', pay.bonus === 0 && pay.issues.length === 0 && pay.staffPosted === true, pay);
  }

  /* ── ⑤ 작업보드 [📎 리뷰 대신 제출] ───────────────────────────── */
  console.log('\n⑤ 작업보드 수동 제출(manualWorkdeskReviewSubmit · 스텁 DB)');
  {
    const svc = require('../src/services/trackB.service');
    const FID = 'FILE1234567890';
    const mk = ({ blogKind, snap, delivered = null, posted = null }) => {
      const calls = [];
      const client = {
        async query(sql, params) {
          const q = String(sql).replace(/\s+/g, ' ');
          calls.push({ q, params });
          if (/SELECT order_submission_id, tab_gid FROM campaign_participants/.test(q)) return { rows: [{ order_submission_id: null, tab_gid: '' }] };
          if (/^BEGIN|^ROLLBACK|^COMMIT/.test(q)) return { rows: [] };
          if (/FROM campaign_participants WHERE id=\$1/.test(q)) return { rows: [{ id: 'p1', seq: 444, reviewer_name: '최은지', submit_col: '리뷰제출', is_submitted: false, source: 'manual', order_submission_id: null, identity_key: null, phone8: '0402', recipient_name: '최은지', option_text: null, row_json: {} }] };
          if (/FROM review_index WHERE sheet_id = \$1 AND tab_name = \$2 AND COALESCE/.test(q)) return { rows: [{ h: '리뷰제출' }] };
          if (/blog_row_order/.test(q)) return { rows: snap === undefined ? [] : [{ orderId: 'ord-9', snap, deliveredAt: delivered, postedAt: posted, postedByStaff: null }] };
          if (/SELECT is_submitted FROM review_index/.test(q)) return { rows: [{ is_submitted: false }] };
          if (/FROM review_submissions/.test(q)) return { rows: [{ file_id: FID }] };
          if (/UPDATE campaign_participants/.test(q)) return { rows: [{ submit_value: '12/21 15:00' }], rowCount: 1 };
          return { rows: [], rowCount: 0 };
        },
        release() {},
      };
      return { calls, query: (...a) => client.query(...a), async connect() { return client; } };
    };
    const wkc = require('../src/services/workKindContext.service');
    const setKind = (o, calls) => wkc.__setPoolForTest({ query: async sql => { calls.push({ q: 'WORKKIND ' + String(sql).replace(/\s+/g, ' ').slice(0, 40), params: [] }); return { rows: [{ tab_work_kind: o.blogKind ? 'blog' : 'review', camp_work_kind: null }] }; } });
    const pre = async o => { const p = mk(o); svc.__setPoolForTest(p); setKind(o, p.calls); return { out: await svc.manualWorkdeskReviewSubmit({ sheetId: 'sW' + Math.random(), tabName: 'T' + Math.random(), rowId: 'p1', preflight: true }), p }; };
    const sub1 = async o => { const p = mk(o); svc.__setPoolForTest(p); setKind(o, p.calls); return { out: await svc.manualWorkdeskReviewSubmit({ sheetId: 'sW' + Math.random(), tabName: 'T' + Math.random(), rowId: 'p1', fileIds: [FID] }), p }; };
    let r = await pre({ blogKind: true, snap: TIERS });
    t('★★★ 블로그 · 구간표 있음 · 받았어요 없음: 사전 확인이 blogNoBonus:true 를 준다(직원 화면이 「추가금 없이 제출」을 말한다)', r.out.ok === true && r.out.preflight === true && r.out.blogNoBonus === true, r.out);
    t('  └ 사전 확인은 쓰기 0(ROLLBACK)', !r.p.calls.some(c => /^(UPDATE|INSERT|DELETE)\b/.test(c.q.trim())));
    r = await pre({ blogKind: true, snap: TIERS, delivered: new Date() });
    t('받았어요를 이미 눌렀으면 blogNoBonus 키가 없다', r.out.ok === true && !('blogNoBonus' in r.out), r.out);
    r = await pre({ blogKind: true, snap: null });
    t('구간표 없는 블로그 줄은 blogNoBonus 키가 없다(모양 불변)', r.out.ok === true && !('blogNoBonus' in r.out), r.out);
    r = await pre({ blogKind: false, snap: TIERS });
    t('블로그가 아닌 줄은 블로그 조회조차 하지 않는다(blog_row_order 쿼리 0)', r.out.ok === true && !('blogNoBonus' in r.out) && !r.p.calls.some(c => /blog_row_order/.test(c.q)));
    r = await sub1({ blogKind: true, snap: TIERS });
    const stamp = r.p.calls.find(c => /blog_stamp_posted/.test(c.q));
    t('★★★ 블로그 줄 수동 제출은 포스팅 시각 + 대행 표지 UPDATE 를 같은 트랜잭션에서 낸다(byStaff 파라미터 true)', r.out.ok === true && !!stamp && stamp.params[3] === true, stamp);
    const iBegin = r.p.calls.findIndex(c => /^BEGIN/.test(c.q)), iStamp = r.p.calls.findIndex(c => /blog_stamp_posted/.test(c.q)), iCommit = r.p.calls.findIndex(c => /^COMMIT/.test(c.q));
    t('  └ BEGIN < stamp < COMMIT(완료와 같이 커밋/롤백)', iBegin >= 0 && iStamp > iBegin && iCommit > iStamp, { iBegin, iStamp, iCommit });
    r = await sub1({ blogKind: false, snap: TIERS });
    t('★ 블로그가 아닌 줄의 수동 제출은 stamp 가 없다(무회귀)', r.out.ok === true && !r.p.calls.some(c => /blog_stamp_posted/.test(c.q)));
    t('★★ 종류 확인(workKind)은 수동 제출 트랜잭션의 문장 순서에 끼지 않는다 — 트랜잭션 client 로는 종류를 묻지 않는다(문장 순서를 고정한 기존 가드 불변)', !r.p.calls.some(c => /FROM tab_configs c/.test(c.q)));
    wkc.__setPoolForTest(null);
  }

  /* ── ⑥ 화면 문구 ──────────────────────────────────────────────── */
  console.log('\n⑥ 직원 화면 문구 · 입금관리 표시');
  {
    const wd = fs.readFileSync(path.join(FRONT, 'workdesk.html'), 'utf8');
    const NOTICE = '블로거가 받았어요를 누르지 않아 빠른 포스팅 추가금 없이 제출됩니다';
    t('★ 직원 화면에 확인 문구가 있다: 「' + NOTICE + '」', wd.includes(NOTICE));
    const conf = wd.slice(wd.indexOf('function _manualReviewBlogNoBonusOk'), wd.indexOf('function _manualReviewBlogNoBonusOk') + 900);
    t('★ 확인창은 사전 확인이 준 blogNoBonus 일 때만 뜬다 · 취소하면 업로드·제출을 하지 않는다', wd.includes('function _manualReviewBlogNoBonusOk') && /blogNoBonus/.test(conf) && /confirm\(/.test(conf));
    const submitFn = wd.slice(wd.indexOf('async function _manualReviewSubmit()'), wd.indexOf('async function _manualReviewDateOnly'));
    const existFn = wd.slice(wd.indexOf('async function _manualReviewSubmitExisting'), wd.indexOf('async function _manualReviewFinish'));
    t('★ 새 캡처 제출도 · 기존 캡처 제출도 확인창을 먼저 지난다(업로드 전에 — 취소하면 파일이 쌓이지 않는다)',
      /_manualReviewBlogNoBonusOk\(\)/.test(submitFn) && submitFn.indexOf('_manualReviewBlogNoBonusOk()') < submitFn.indexOf('review-upload')
      && /_manualReviewBlogNoBonusOk\(\)/.test(existFn));
    t('★ 팝오버 안에도 같은 사실을 줄로 보여 준다(화면에 보이는 안내 — 확인창만 믿지 않는다)', /wrp-blognb/.test(wd));
    t('★ 입금관리 금액 칸에 「대행 제출 · 추가금 없음」 작은 표시(blogStaffPosted 일 때만)', /it\.blogStaffPosted/.test(wd) && wd.includes('대행 제출 · 추가금 없음'));
    const pmFn = wd.slice(wd.indexOf('function _pmBonusHtml'), wd.indexOf('const PAY_BANKS'));
    t('★ 추가금 칩은 추가금이 있을 때(b>0)만 — 대행 표시는 추가금이 없는 줄(b<=0)에서만 그린다(둘이 같이 뜨지 않는다)', /if\(b<=0\) return \(it&&it\.blogStaffPosted===true\)\?'<span class="pmauto"[^']*대행 제출 · 추가금 없음<\/span>':''/.test(pmFn));
  }

  console.log(`\n✅ blogStaffPostingWaive — 통과 ${pass}`);
})().catch(e => { console.error('\n❌', e && e.stack || e); process.exit(1); });
