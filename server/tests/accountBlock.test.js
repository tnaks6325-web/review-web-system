/**
 * accountBlock.test.js — 계좌 차단(결정 523 · migration 254) 회귀가드
 * 실행: node tests/accountBlock.test.js   (PGlite 필요 — 시험 실행기가 PGLITE_MODULE 을 준다)
 *
 * 저장소 migrations 를 그대로 올린 PGlite 에서 진짜 서비스·진짜 참여 신청 핸들러·진짜 listPaymentTargets 를 돌린다(가짜 이름·가짜 계좌).
 *  ① 막는 계좌 = 직원이 고른 계좌만 · 숫자만 비교 · 허용한 사람은 통과
 *  ② 참여 신청은 「마감」으로 거절(차단이라고 말하지 않음) · 자리 미점유 · 판정 실패는 통과
 *  ③ 입금: 차단 뒤 접수된 건만 보류 · 제출 뒤 계좌를 바꿔도 걸림 · 판정 실패는 던짐(돈은 fail-closed)
 *  ④ 허용/계속 보류/해제가 입금 대상에 그대로 반영
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

if (!process.env.PGLITE_MODULE) { try { require.resolve('@electric-sql/pglite'); } catch (_) { console.log('SKIP accountBlock: PGLITE_MODULE 없음'); process.exit(0); } }
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-account-block';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';
const SERVER = path.join(__dirname, '..');
let pass = 0;
const t = (name, cond, extra) => { assert(cond, name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); pass++; console.log('  ✓ ' + name); };
const rejects = async (p, re) => p.then(() => false, e => !re || re.test(e.message));

const A = '44440201999001', B = '110555000222', C = '3333099990001';
const SHEET = 'wt_acct_block', TAB = '12월 가짜상품 30건', CAMP = 'camp_acct_block';

async function openDb() {
  const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
  const db = new PGlite();
  const dir = path.join(SERVER, 'migrations');
  const strip = s => s.replace(/CREATE EXTENSION[^;]*;/gi, '').replace(/CREATE INDEX[^;]*gin_trgm_ops[^;]*;/gi, '');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    const sql = fs.readFileSync(path.join(dir, f), 'utf8');
    try { await db.exec(sql); } catch (e) {
      try { await db.exec(strip(sql)); } catch (e2) { if (/^254_/.test(f)) throw e2; }
    }
  }
  return db;
}
function poolOf(db) {
  const query = async (sql, params) => {
    if (poolOf.fail && poolOf.fail.test(String(sql))) { await db.query('SELECT 1/0'); }
    const r = await db.query(String(sql), params || []);
    return { rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length };
  };
  return { query, connect: async () => ({ query, release() {}, on() {}, removeListener() {} }), on() {}, end: async () => {} };
}
const fakeRes = () => { const r = { statusCode: 200, body: null, headersSent: false }; r.status = c => { r.statusCode = c; return r; }; r.json = b => { r.body = b; return r; }; r.set = r.setHeader = () => r; return r; };
const handlerOf = (router, m, p) => { const l = router.stack.find(x => x.route && x.route.path === p && x.route.methods[m]); return l && l.route.stack[l.route.stack.length - 1].handle; };

(async () => {
  console.log('\n▶ 계좌 차단 (결정 523)\n');
  const db = await openDb();
  const pool = poolOf(db);
  const pp = require.resolve('../src/db/pool');
  require.cache[pp] = { id: pp, filename: pp, loaded: true, exports: pool };
  const q = (s, p) => pool.query(s, p);
  const svc = require('../src/services/accountBlock.service');

  let ph = 10000000;
  const mkReviewer = async (name, acct, { bank = '국민은행', holder, subs = [] } = {}) => {
    const phone = '010' + (++ph);
    const { rows } = await q(`INSERT INTO reviewers (name, phone, status, consent, bank_name, bank_account, account_holder, sub_accounts, kakao_id, shopping_id, address, resident_num, income_type)
      VALUES ($1, $2, 'active', TRUE, $3, $4, $5, $6::jsonb, 'fake-kakao', 'fake-shop', '서울 가짜구 가짜로 1', '000000-0000000', '사업소득') RETURNING id::text AS id, phone8`, [name, phone, bank, acct, holder || name, JSON.stringify(subs)]);
    return { id: rows[0].id, phone8: rows[0].phone8, phone, name };
  };
  let seq = 0;
  const mkOrder = async (rv, acct, { at = 'NOW()', bank = '국민은행', holder = '가짜예금주', price = '15,000' } = {}) => {
    seq++;
    const { rows } = await q(`INSERT INTO order_submissions (sheet_id, tab_name, recipient, orderer, phone, bank, account, depositor, price, submitted_at, owner_reviewer_id, mirror_status, sheet_row)
      VALUES ($1, $2, $3, $3, $4, $5, $6, $7, $8, ${at}, $9::uuid, 'written', $10) RETURNING id::text AS id`, [SHEET, TAB, rv.name, rv.phone, bank, acct, holder, price, rv.id, seq]);
    await q(`INSERT INTO campaign_participants (sheet_id, tab_name, seq, reviewer_name, phone8, order_submission_id, owner_reviewer_id, is_submitted, active) VALUES ($1, $2, $3, $4, $5, $6::uuid, $7::uuid, TRUE, TRUE)`,
      [SHEET, TAB, seq, rv.name, rv.phone8, rows[0].id, rv.id]);
    await q(`INSERT INTO review_index (sheet_id, tab_name, row_index, reviewer_name, phone8, is_submitted, start_date, product_name, row_json) VALUES ($1, $2, $3, $4, $5, TRUE, '12 / 18 (금)', '가짜상품', '{"결제금액":"15,000"}'::jsonb)`,
      [SHEET, TAB, seq, rv.name, rv.phone8]);
    await q(`UPDATE reviewer_participations SET review_obligation_status = 'fulfilled' WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3`, [SHEET, TAB, seq]);   // 리뷰까지 끝낸 줄
    return { id: rows[0].id, row: seq };
  };
  await q(`INSERT INTO tab_configs (sheet_id, tab_name, tab_gid, sheetless, manager, display_name) VALUES ($1, $2, '1', TRUE, '만두', '가짜상품 30건')`, [SHEET, TAB]);
  await q(`INSERT INTO raw_sheet_tabs (sheet_id, tab_gid, tab_name, detected_headers) VALUES ($1, '1', $2, $3::jsonb)`, [SHEET, TAB, JSON.stringify(['번호', '은행', '계좌번호', '예금주', '결제금액'])]);
  await q(`INSERT INTO recruit_campaigns (id, title, status, participation_mode, linked_sheet_id, linked_tab_name, linked_tab_gid, recruit_total, daily_limit, hold_ttl_min, multi_account_mode, review_fee, transfer_bank, transfer_memo)
    VALUES ($1, '가짜 공고', 'active', TRUE, $2, $3, '1', 100, 100, 20, FALSE, 3000, 'kbank', '가짜')`, [CAMP, SHEET, TAB]);

  const bad = await mkReviewer('정예시', '4444-02-01999001');
  const again = await mkReviewer('정하나', A, { bank: '국민', holder: '정예시' });
  const family = await mkReviewer('윤예시', '110222333444', { subs: [{ name: '윤둘째', phone: '01000003311', bankName: '국민은행', bankAccount: A, accountHolder: '정예시' }] });
  const formOnly = await mkReviewer('서예시', '1002555666777');
  const clean = await mkReviewer('노예시', '01055566677788');
  const before = await mkOrder(formOnly, '4444 0201 999001', { at: "NOW() - INTERVAL '3 days'" });

  console.log('① 계좌를 쓰는 사람 · 차단 등록');
  const one = await svc.one(A);
  t('★ 본계정(하이픈·은행 표기 달라도)·타계정·예전 구매양식까지 4명', one.users.length === 4 && ['정예시', '정하나', '윤예시', '서예시'].every(n => one.users.some(u => u.name === n)), one.users);
  t('어디서 썼는지 말한다', one.users.find(u => u.name === '윤예시').where[0] === '타계정 윤둘째' && one.users.find(u => u.name === '서예시').where[0] === '구매양식 1건');
  t('등록 전 = 차단 아님', one.block === null);
  t('사유가 없으면 거절', await rejects(svc.save({ account: A, reason: '  ' }), /사유/));
  t('★ 짧은 번호는 거절(엉뚱한 사람이 한꺼번에 걸리지 않게)', await rejects(svc.save({ account: '1', reason: 'x' }), /계좌번호/));
  t('차단 전에는 아무도 안 막는다', !(await svc.applyBlocked(pool, { campaignId: CAMP, reviewer: bad })));
  const saved = await svc.save({ account: '4444-0201-999001', reason: '업무시간 중 반복 연락', allow: [family.id, clean.id, 'x'], by: '망고' });
  t('★ 허용은 그 계좌를 쓰는 사람만 받는다', JSON.stringify(saved.block.allow) === JSON.stringify([family.id]), saved.block);
  const again2 = await svc.save({ account: A, reason: '사유 고침', allow: [family.id], by: '만두' });
  t('다시 저장 = 사유만 바뀜(줄이 늘지 않고 처음 차단한 때 유지)', again2.block.id === saved.block.id && again2.block.reason === '사유 고침' && +new Date(again2.block.at) === +new Date(saved.block.at) && (await svc.list()).length === 1);

  console.log('② 참여 신청');
  for (const [r, want] of [[bad, true], [again, true], [formOnly, true], [family, false], [clean, false]]) t(`${r.name} → ${want ? '막힘' : '통과'}`, await svc.applyBlocked(pool, { campaignId: CAMP, reviewer: r }) === want);
  await q(`INSERT INTO campaign_reviewer_gates (campaign_id, phone8, reviewer_name, mode, created_by) VALUES ($1, $2, '정하나', 'allow', '직원')`, [CAMP, again.phone8]);
  t('★ 직원이 그 공고에 직접 허용한 사람은 덮지 않는다', !(await svc.applyBlocked(pool, { campaignId: CAMP, reviewer: again })) && await svc.applyBlocked(pool, { campaignId: 'other', reviewer: again }));
  await q(`DELETE FROM campaign_reviewer_gates`);
  const applyH = handlerOf(require('../src/routes/campaign.routes'), 'post', '/:id/apply');
  const jwt = require('jsonwebtoken');
  const apply = async r => {
    const reviewer = { role: 'reviewer', name: r.name, phone8: r.phone8 };
    const res = fakeRes(); let err = null;
    await applyH({ params: { id: CAMP }, body: { name: r.name, phone: r.phone8, phone8: r.phone8 }, query: {}, headers: { 'x-reviewer-token': jwt.sign(reviewer, process.env.JWT_SECRET) }, reviewer, ip: '127.0.0.1', get: () => '' }, res, e => { err = e; });
    return { status: res.statusCode, body: res.body, err: err && err.message };
  };
  const apps = async () => (await q(`SELECT COUNT(*)::int AS n FROM campaign_applications`)).rows[0].n;
  const r1 = await apply(again);
  t('★ 신청하면 「마감」으로 거절', r1.status === 403 && r1.body.reason === 'reviewer_blocked' && r1.body.gate === 'closed', r1);
  t('★ 답에 차단·계좌라는 말이 없다 · 자리도 안 쓴다', !/차단|계좌|블랙/.test(JSON.stringify(r1.body)) && await apps() === 0);
  const r2 = await apply(clean);
  t('상관없는 사람은 그대로 참여된다', r2.status === 200 && r2.body.ok === true && await apps() === 1, r2);
  poolOf.fail = /account_block_apply/;
  const r3 = await apply(again); poolOf.fail = null;
  t('★ 판정이 실패하면 통과(정상 참여를 막지 않음)', r3.status === 200 && r3.body.ok === true, r3);

  console.log('③ 입금 보류');
  const pay = require('../src/services/payment.service');
  const targets = async () => new Map((await pay.listPaymentTargets({ includeFinished: true })).items.map(i => [i.rowIndex, i]));
  const after = await mkOrder(formOnly, A, { bank: 'KB국민' });
  const okRow = await mkOrder(clean, '01055566677788', { bank: '기업은행' });
  const famRow = await mkOrder(family, A);
  const changed = await mkOrder(again, '9999888877776', { holder: '정예시' });   // 다른 계좌로 냈다가
  let m = await targets();
  const has = r => (m.get(r.row).issues || []).includes('account_blocked');
  t('★ 차단 전에 접수된 주문은 보류하지 않는다', !has(before), m.get(before.row).issues);
  t('★ 차단 뒤 접수된 주문은 보류(은행 표기가 달라도)', has(after) && m.get(after.row).payable === false && m.get(after.row).accountBlock.reason === '사유 고침', m.get(after.row).issues);
  t('다른 계좌·허용한 사람은 그대로', !has(okRow) && !has(famRow));
  t('다른 계좌로 낸 주문은 처음엔 보류 아님', !has(changed));
  await q(`INSERT INTO participant_edits (sheet_id, tab_name, anchor_type, anchor_value, field, kind, value_text, created_by, created_at) VALUES ($1, $2, 'order', $3, 'col:계좌번호', 'text', $4, '직원', NOW() + INTERVAL '1 minute')`, [SHEET, TAB, changed.id, A]);
  m = await targets();
  t('★ 제출 뒤 차단 계좌로 바뀌면 걸린다(실제로 보낼 계좌로 판정)', m.get(changed.row).bankAccount === A && has(changed), { acct: m.get(changed.row).bankAccount, issues: m.get(changed.row).issues });
  poolOf.fail = /account_blocks_active/;
  t('★ 판정을 못 읽으면 입금 목록을 만들지 않는다(fail-closed)', await rejects(pay.listPaymentTargets({ includeFinished: true }))); poolOf.fail = null;
  const batchItem = (r, acct) => ({ id: r.row, status: 'pending', sheet_id: SHEET, tab_name: TAB, row_index: r.row, bank_account: acct, reviewer_name: 'x' });
  const chk = await pay.checkBatchReceiptEligibility({ items: [batchItem(after, A), batchItem(before, A), batchItem(okRow, '01055566677788')] }, { db: pool });
  t('★ 이미 만든 회차도 첫 다운로드에서 그 건만 짚는다', chk.ok === false && chk.blocked.filter(b => (b.reasons || []).includes('account_blocked')).map(b => b.itemId).join() === String(after.row), chk);

  // 옛 줄 = 주문·참여행에 소유자 기록이 없다. 입금 목록은 연락처로 찾은 소유자로 허용을 인정하므로 다운로드 재검증도 같아야 한다.
  const legacy = await mkOrder(family, A);
  await q(`UPDATE order_submissions SET owner_reviewer_id = NULL WHERE id = $1::uuid`, [legacy.id]);
  await q(`UPDATE campaign_participants SET owner_reviewer_id = NULL WHERE order_submission_id = $1::uuid`, [legacy.id]);
  await q(`UPDATE reviewer_participations SET review_obligation_status = 'fulfilled' WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3`, [SHEET, TAB, legacy.row]);
  m = await targets();
  t('소유자 기록이 없는 옛 줄도 허용한 사람이면 입금 대상', m.get(legacy.row).ownerReviewerId === family.id && !has(legacy), m.get(legacy.row).issues);
  const chk2 = await pay.checkBatchReceiptEligibility({ items: [{ ...batchItem(legacy, A), owner_reviewer_id: family.id }] }, { db: pool });
  t('★ 그 줄은 회차 첫 다운로드에서도 막히지 않는다', !chk2.blocked.some(b => (b.reasons || []).includes('account_blocked')), chk2.blocked);
  await q(`DELETE FROM campaign_participants WHERE order_submission_id = $1::uuid`, [legacy.id]); await q(`DELETE FROM order_submissions WHERE id = $1::uuid`, [legacy.id]); await q(`DELETE FROM review_index WHERE sheet_id = $1 AND row_index = $2`, [SHEET, legacy.row]);

  console.log('④ 알림 · 한 건 결정 · 해제');
  let holds = await svc.listHolds();
  t('★ 홈 알림 = 차단 뒤 그 계좌로 낸 구매양식(전·허용한 사람 제외)', holds.length === 1 && holds[0].targetKey === 'o:' + after.id && holds[0].manager === '만두' && holds[0].work === '가짜상품 30건' && holds[0].payer === 'ours' && holds[0].price === 15000, holds);
  t('잘못된 요청은 거절', await rejects(svc.decide({ blockId: saved.block.id, targetKey: "o:' OR 1=1", decision: 'allow' }), /요청/) && await rejects(svc.decide({ blockId: saved.block.id, targetKey: 'o:' + after.id, decision: 'x' }), /요청/));
  await q(`INSERT INTO order_submissions (sheet_id, tab_name, recipient, orderer, phone, bank, account, depositor, price, submitted_at, owner_reviewer_id, mirror_status)
    SELECT 'x', 'x', '많음', '많음', $2, '국민', $1, 'x', '1', NOW() + INTERVAL '1 hour', $3::uuid, 'written' FROM generate_series(1, 205)`, [A, formOnly.phone, formOnly.id]);
  t('★ 보류가 200건을 넘어도 오래된 알림이 빠지지 않는다', (await svc.listHolds()).length === 206 && (await svc.listHolds()).some(h => h.targetKey === 'o:' + after.id) && (await svc.one(A)).held === 206, (await svc.listHolds()).length);
  await q(`DELETE FROM order_submissions WHERE sheet_id = 'x'`);
  await svc.decide({ blockId: saved.block.id, targetKey: 'o:' + after.id, decision: 'keep', by: '만두' });
  m = await targets();
  t('계속 보류 → 입금은 계속 막힘 · 답이 남는다', has(after) && m.get(after.row).accountBlock.decision === 'keep' && (await svc.listHolds())[0].decision === 'keep');
  t('보류 건수 1', (await svc.one(A)).held === 1);
  await svc.decide({ blockId: saved.block.id, targetKey: 'o:' + after.id, decision: 'allow', by: '만두' });
  m = await targets();
  t('★ 이번 건 허용 → 입금 대상으로 돌아오고 알림이 사라진다', !has(after) && (await svc.listHolds()).length === 0);
  t('허용해도 계좌 차단은 유지', await svc.applyBlocked(pool, { campaignId: CAMP, reviewer: formOnly }));
  const after2 = await mkOrder(formOnly, A);
  t('다음 건은 다시 보류', (await targets()).get(after2.row).issues.includes('account_blocked'));
  const rel = await svc.release({ account: A, by: '망고' });
  m = await targets();
  t('★ 해제 → 보류가 모두 풀리고 다시 참여할 수 있다', rel.released === 1 && !has(after2) && !has(changed) && !(await svc.applyBlocked(pool, { campaignId: CAMP, reviewer: bad })) && (await svc.list()).length === 0, rel);
  t('해제된 차단에는 답을 남길 수 없다', await rejects(svc.decide({ blockId: saved.block.id, targetKey: 'o:' + after2.id, decision: 'allow' }), /해제/));
  t('해제 기록은 남는다', (await q(`SELECT released_by FROM account_blocks`)).rows[0].released_by === '망고');

  console.log('⑤ 검색');
  await mkReviewer('한예시', B); await mkReviewer('오예시', C);
  t('계좌번호 일부(4자리부터)', (await svc.lookup('1105')).items[0].account === B && (await svc.lookup('110')).total === 0);
  t('이름·전화번호로도 그 사람의 계좌가 나온다', (await svc.lookup('한예시')).items[0].account === B && (await svc.lookup(clean.phone.slice(-8))).items.some(x => x.account === '01055566677788'));
  t('★ 이름 검색에 % 를 넣어도 전체가 나오지 않는다', (await svc.lookup('%%')).total === 0 && (await svc.lookup('가%')).total === 0);
  for (let i = 0; i < 11; i++) await mkReviewer('많은' + i, '7777000000' + String(100 + i));
  const many = await svc.lookup('7777');
  t('너무 많으면 개수만', many.items.length === 0 && many.total === 11);
  const listH = handlerOf(require('../src/routes/trackB.routes'), 'get', '/reviewers');
  const search = async s => { const res = fakeRes(); await listH({ query: { q: s }, admin: { role: 'admin' } }, res, e => { throw e; }); return res.body.items; };
  await svc.save({ account: B, reason: 'x', by: 'y' });
  const s1 = await search(A);
  t('★ 등록리뷰어DB 검색도 같은 4명(타계정·예전 구매양식 포함)', ['정예시', '정하나', '윤예시', '서예시'].every(n => s1.some(r => r.name === n)), s1.map(r => r.name));
  t('차단된 계좌에 표시가 붙는다', (await search('한예시'))[0].acctBlocked === true && s1.every(r => !r.acctBlocked));

  console.log('⑥ 권한 · 배선');
  const { authMiddleware } = require('../src/middleware/auth.middleware');
  const ab = require('../src/routes/trackB.routes').stack.filter(l => l.route && /^\/account-blocks/.test(l.route.path));
  const gate = l => (/\/(holds|decide)$/.test(l.route.path) ? 'adminOrMasterMiddleware' : 'internalMiddleware');   // 입금 보류를 푸는 둘만 관리자(입금관리와 같은 권한 · 결정 527)
  t('★ 계좌 차단 주소 7개 모두 로그인 + 역할 문 뒤', ab.length === 7 && ab.every(l => l.route.stack[0].handle === authMiddleware && l.route.stack[1].handle.name === gate(l)), ab.map(l => [l.route.path, l.route.stack[1].handle.name]));
  const idx = fs.readFileSync(path.join(SERVER, 'index.js'), 'utf8');
  t('기동 필수 표 3개', ['account_blocks', 'account_block_allows', 'account_block_decisions'].every(x => idx.includes(`['${x}',`)));
  console.log(`\n✅ ${pass} passed`);
  process.exit(0);
})().catch(e => { console.error('\n✗ ' + (e && e.stack || e)); process.exit(1); });
