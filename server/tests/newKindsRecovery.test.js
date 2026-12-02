'use strict';
/* 결정 455 (남은화면 점검 A · H1 + L2) — 영수증·예약 참여를 「확정」한 뒤에도 본인 세션으로 되찾는다.
 *
 *  H1 영수증·예약은 참여 확정(submitted) 뒤에도 며칠 화면을 쓴다(영수증 사진은 그 화면에서만 본다).
 *     그런데 서버의 홀드 복구(my-active-holds)는 임시 참여(applied)·블로그 대기만 돌려줘서, 저장소를 잃으면(카톡 인앱 ↔ 크롬 ·
 *     저장소 삭제 · 다음 날 「어제 홀드 폐기」) 내 영수증·예약 카드를 영영 못 보고 [참여하기]는 「다른 명의로 이미 참여했어요」만 말한다.
 *  → ① 복구가 **영수증·예약 공고의 확정 참여**를 본인 세션 범위 안에서 돌려준다(일반 공고는 한 줄도 달라지지 않는다).
 *    ② 같은 명의 재참여 거절(one_per_person)에 own:true 를 덧붙이고, 화면은 영수증·예약 공고에서 서버 문장을 쓴다(사유 표가 덮지 않는다).
 *  L2 시간 표기가 없는 영수증·예약 카드에 「⏱ 자율주문」을 붙이지 않는다(주문이 없는 종류).
 *
 * 서버 쪽은 실제 마이그레이션을 얹은 PGlite 에서 실제 서비스·실제 라우터를 돌린다(운영 DB·외부 호출 0).
 * 실행: cd server && nice -n 10 node --require ./scripts/test-bootstrap.js --test tests/newKindsRecovery.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const vm = require('vm');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'new-kinds-recovery-test-secret';
const SERVER = path.join(__dirname, '..');
const ROOT = path.join(SERVER, '..');
const FRONT = (p) => fs.readFileSync(path.join(ROOT, 'frontend', p), 'utf8');
const BASE_SHA = 'e308763c';   // 이 작업의 바탕(origin/main) — 「일반 공고는 안 달라진다」 대조용
const baseFile = (p) => require('child_process').execFileSync('git', ['show', `${BASE_SHA}:${p}`], { cwd: ROOT, encoding: 'utf8' });

const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const SESSION = { ownerReviewerId: OWNER, loginName: '본인', loginPhone8: '12345678', loginKind: 'self' };

let db;
async function openDb() {
  const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
  const d = new PGlite();
  const dir = path.join(SERVER, 'migrations');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    try { await d.exec(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { /* PGlite 에 없는 확장 파일 — 이 시험의 표와 무관 */ }
  }
  return d;
}
const poolOf = (d) => {
  const query = async (sql, params) => { const r = await d.query(sql, params || []); return { rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length }; };
  return { query, connect: async () => ({ query, release() {} }), on() {}, end: async () => {} };
};
let seq = 0;
async function app(campaign, over = {}) {
  const row = Object.assign({ status: 'submitted', name: '본인', phone8: '12345678', owner: OWNER, ownerP8: '12345678', token: 'tok-' + (++seq), expires: "NOW() - INTERVAL '2 days'", order: null }, over);
  const r = await db.query(
    `INSERT INTO campaign_applications (campaign_id, applicant_name, phone8, owner_phone8, owner_reviewer_id, status, hold_token, expires_at, applied_at, submitted_at, order_submission_id)
     VALUES ($1,$2,$3,$4,$5::uuid,$6,$7, ${row.expires}, NOW() - INTERVAL '3 days', NOW() - INTERVAL '2 days', $8) RETURNING id`,
    [campaign, row.name, row.phone8, row.ownerP8, row.owner, row.status, row.token, row.order]);
  return { id: r.rows[0].id, token: row.token };
}

test.before(async () => {
  db = await openDb();
  await db.query(`INSERT INTO reviewers (id, name, phone) VALUES ($1::uuid,'본인','010-1234-5678'), ($2::uuid,'남','010-9999-8888')`, [OWNER, OTHER]);
  for (const [id, kind] of [['c_receipt', 'receipt'], ['c_booking', 'booking'], ['c_normal', ''], ['c_review', 'review'], ['c_qna', 'qna'], ['c_blog', 'blog']]) {
    await db.query(`INSERT INTO recruit_campaigns (id, title, work_kind) VALUES ($1,$1,$2)`, [id, kind]);
  }
});

const recover = (campaignId, session = SESSION) =>
  require('../src/services/campaignHoldRecovery.service').recoverActiveHolds(poolOf(db), { campaignId, session });

test('H1 서버: 영수증·예약 공고의 확정(submitted) 참여를 본인 세션에 돌려준다 (열쇠·신청번호·상태 포함)', async () => {
  const r = await app('c_receipt'); const b = await app('c_booking');
  for (const [camp, a] of [['c_receipt', r], ['c_booking', b]]) {
    const out = await recover(camp);
    assert.equal(out.authorized, true);
    assert.equal(out.holds.length, 1, camp + ' 확정 참여가 안 돌아옴');
    assert.equal(String(out.holds[0].applicationId), String(a.id));
    assert.equal(out.holds[0].holdToken, a.token);
    assert.equal(out.holds[0].status, 'submitted');
    assert.equal(out.holds[0].phone8, '12345678');
  }
});

test('H1 서버: 일반(기본) 공고의 확정 참여는 종전처럼 돌려주지 않는다 — 종류가 비었든 review/blog/qna 든', async () => {
  for (const camp of ['c_normal', 'c_review', 'c_qna', 'c_blog']) {
    await app(camp);
    const out = await recover(camp);
    assert.equal(out.authorized, true);
    assert.equal(out.holds.length, 0, camp + ' 에서 확정 참여가 새어 나옴');
  }
});

test('H1 서버: 일반 공고의 임시(applied) 참여는 종전 그대로 돌려준다 (기존 동작 불변)', async () => {
  const a = await app('c_normal', { status: 'applied', expires: "NOW() + INTERVAL '10 minutes'", name: '본인', phone8: '12345678' });
  const out = await recover('c_normal');
  assert.equal(out.holds.length, 1);
  assert.equal(out.holds[0].holdToken, a.token);
  assert.equal(out.holds[0].status, 'applied');
});

test('H1 서버: 남의 참여는 안 나온다 — 다른 소유자 · 다른 이름 · 다른 로그인(타계정 세션이면 본계정 건 없음)', async () => {
  await db.query(`DELETE FROM campaign_applications WHERE campaign_id='c_receipt'`);
  const theirApp = await app('c_receipt', { owner: OTHER, ownerP8: '99998888', phone8: '99998888', name: '남' });   // 다른 소유자
  await app('c_receipt', { name: '다른사람' });                                                         // 같은 번호 다른 이름
  let out = await recover('c_receipt');
  assert.equal(out.holds.length, 0, '남의 열쇠가 나옴');
  const mine = await app('c_receipt');
  out = await recover('c_receipt');
  assert.deepEqual(out.holds.map(h => h.holdToken), [mine.token]);
  // 다른 사람의 세션(소유자가 다름)은 내 참여를 받지 못한다
  const theirs = await recover('c_receipt', { ownerReviewerId: OTHER, loginName: '남', loginPhone8: '99998888', loginKind: 'self' });
  assert.deepEqual(theirs.holds.map(h => h.holdToken), [theirApp.token], '다른 세션은 자기 것만 받아야 한다(내 열쇠를 받으면 안 된다)');
  // 위조 이름 세션은 승인 자체가 안 된다
  const forged = await recover('c_receipt', { ...SESSION, loginName: '위조' });
  assert.equal(forged.authorized, false);
});

test('H1 서버: 취소된 참여·삭제된 주문에 매달린 확정 참여는 돌려주지 않는다', async () => {
  await db.query(`DELETE FROM campaign_applications WHERE campaign_id='c_booking'`);
  await app('c_booking', { status: 'cancelled' });
  const os = await db.query(`INSERT INTO order_submissions (sheet_id, tab_name, deleted_at) VALUES ('s','t', NOW()) RETURNING id`);
  await app('c_booking', { order: os.rows[0].id });
  const out = await recover('c_booking');
  assert.equal(out.holds.length, 0);
  const os2 = await db.query(`INSERT INTO order_submissions (sheet_id, tab_name) VALUES ('s','t2') RETURNING id`);
  await db.query(`DELETE FROM campaign_applications WHERE campaign_id='c_booking'`);
  const live = await app('c_booking', { order: os2.rows[0].id });
  assert.deepEqual((await recover('c_booking')).holds.map(h => h.holdToken), [live.token]);
});

test('H1 서버: 확정 참여를 되찾은 열쇠로 work-detail 이 같은 참여를 돌려준다는 전제 — 열쇠는 hold_token 그대로(새 열쇠를 만들지 않는다)', async () => {
  const src = fs.readFileSync(path.join(SERVER, 'src/services/campaignHoldRecovery.service.js'), 'utf8');
  assert.doesNotMatch(src, /crypto|randomBytes|UPDATE\s+campaign_applications/i, '복구가 열쇠를 새로 만들거나 쓰기를 한다');
});

/* ── 라우터 ── */
async function withServer(fn) {
  const pool = require('../src/db/pool');
  const prev = pool.query; const prevConnect = pool.connect;
  const p = poolOf(db); pool.query = p.query; pool.connect = p.connect;
  const express = require('express');
  const a = express(); a.set('trust proxy', 1); a.use(express.json());
  a.use('/api/campaign', require('../src/routes/campaign.routes'));
  a.use((err, req, res, next) => res.status(500).json({ ok: false, error: 'HANDLER ' + (err && err.message) }));
  const server = a.listen(0); await new Promise(r => server.once('listening', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  let ip = 10;
  const call = (method, url, { token, body } = {}) => new Promise((resolve, reject) => {
    const headers = { 'X-Real-IP': '41.0.0.' + (++ip % 250), 'Content-Type': 'application/json' };
    if (token) headers['X-Reviewer-Token'] = token;
    const rq = http.request(base + url, { method, headers }, (res) => { let d = ''; res.on('data', c => d += c); res.on('end', () => { let j = null; try { j = JSON.parse(d); } catch (_) {} resolve({ status: res.statusCode, j, raw: d }); }); });
    rq.on('error', reject); if (body) rq.write(JSON.stringify(body)); rq.end();
  });
  try { return await fn(call); } finally { server.close(); pool.query = prev; pool.connect = prevConnect; }
}
const sessionToken = (id, name, p8) => require('../src/services/reviewerSession.service').issueReviewerSession({ ownerReviewerId: id, loginName: name, loginPhone8: p8, loginKind: 'self' });

test('H1 라우터: GET /my-active-holds — 열쇠 없으면 401 · 본인 열쇠면 확정 참여 · 다른 사람 열쇠면 빈 목록 · no-store', async () => {
  await db.query(`DELETE FROM campaign_applications WHERE campaign_id='c_receipt'`);
  const mine = await app('c_receipt');
  await withServer(async (call) => {
    const none = await call('GET', '/api/campaign/c_receipt/my-active-holds');
    assert.equal(none.status, 401, '열쇠 없는 요청이 통과');
    assert.ok(!/tok-/.test(none.raw), '열쇠 없는 요청에 토큰이 새어 나옴');
    const ok = await call('GET', '/api/campaign/c_receipt/my-active-holds', { token: sessionToken(OWNER, '본인', '12345678') });
    assert.equal(ok.status, 200); assert.equal(ok.j.ok, true);
    assert.deepEqual(ok.j.holds.map(h => [h.holdToken, h.status]), [[mine.token, 'submitted']]);
    const other = await call('GET', '/api/campaign/c_receipt/my-active-holds', { token: sessionToken(OTHER, '남', '99998888') });
    assert.equal(other.status, 200);
    assert.ok(other.j.holds.every(h => h.holdToken !== mine.token), '다른 리뷰어가 내 열쇠를 받음');
    assert.ok(!other.raw.includes(mine.token));
    const normal = await call('GET', '/api/campaign/c_normal/my-active-holds', { token: sessionToken(OWNER, '본인', '12345678') });
    assert.ok(!normal.raw.includes('submitted'), '일반 공고 확정 참여가 나옴');
  });
});

/* ── H1 ②: 같은 명의 재참여 거절 — 서버가 own:true 를 덧붙이고, 화면은 영수증·예약에서 서버 문장을 쓴다 ── */
test('H1 서버: 같은 명의 재참여 거절(one_per_person)에 own:true 를 덧붙인다 — 소스 계약 + 종류별 문장은 종전 그대로', () => {
  const src = fs.readFileSync(path.join(SERVER, 'src/routes/campaign.routes.js'), 'utf8');
  const i = src.indexOf('(qnaApply || bookingApply || receiptApply) && sameCampaignSubmittedAt');
  assert.ok(i > 0);
  const block = src.slice(i, i + 700);
  assert.match(block, /reason: 'one_per_person'[\s\S]*?own: true/, '같은 명의 거절에 own:true 가 없다');
  assert.match(block, /이 예약 공고에는 이미 참여했어요/); assert.match(block, /이 영수증리뷰 공고에는 이미 참여했어요/);
  // 다른 명의 거절(2곳)에는 own 이 없다 — 그건 정말 다른 명의다
  const others = src.match(/reason: 'one_per_person', availableFrom[^}]*?\}/g) || [];
  assert.ok(others.length >= 2); others.forEach(o => assert.doesNotMatch(o, /own:/));
});

/* ── 화면: campaign.html ── */
function braceEnd(src, k) {
  let depth = 0;
  for (; k < src.length; k++) {
    const c = src[k];
    if (c === "'" || c === '"' || c === '`') { const q = c; for (k++; k < src.length && src[k] !== q; k++) if (src[k] === '\\') k++; continue; }
    if (c === '/' && src[k + 1] === '/') { k = src.indexOf('\n', k); continue; }
    if (c === '/' && src[k + 1] === '*') { k = src.indexOf('*/', k) + 1; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (!depth) return k; }
  }
  throw new Error('중괄호 불균형');
}
function fnSrc(src, name) {
  let i = src.indexOf('\nfunction ' + name + '(');
  if (i < 0) i = src.indexOf('\nasync function ' + name + '(');
  if (i < 0) return '';
  i += 1;
  return src.slice(i, braceEnd(src, src.indexOf('{', src.indexOf(')', i))) + 1) + '\n';
}
const CAMP_JS = (src) => (src.match(/<script>([\s\S]*?)<\/script>/) || [])[1] || '';
const tableSrc = (src) => { const i = src.indexOf('const _APPLY_REASON_TEXT = {'); return i < 0 ? 'const _APPLY_REASON_TEXT = {};' : src.slice(i, src.indexOf('\n};', i) + 3); };
function reasonText(src, camp, j) {
  const g = { _camp: camp };
  vm.runInNewContext(tableSrc(src) + fnSrc(src, 'isBookingCampaign') + fnSrc(src, 'isReceiptCampaign') + fnSrc(src, '_applyReasonText') + '\nthis.f=_applyReasonText;', g);
  return g.f(j);
}
const ONE = { reason: 'one_per_person', error: '이 영수증리뷰 공고에는 이미 참여했어요.', own: true };

test('H1 화면: 영수증·예약 공고의 one_per_person 은 서버 문장을 그대로 보인다 (사유 표가 「다른 명의로」로 덮지 않는다)', () => {
  const now = CAMP_JS(FRONT('campaign.html'));
  assert.equal(reasonText(now, { work_kind: 'receipt' }, ONE), '이 영수증리뷰 공고에는 이미 참여했어요.');
  assert.equal(reasonText(now, { work_kind: 'booking' }, { ...ONE, error: '이 예약 공고에는 이미 참여했어요.' }), '이 예약 공고에는 이미 참여했어요.');
});

test('H1 화면: 일반 공고의 one_per_person 문장은 종전과 바이트까지 같다 (바탕 e308763c 와 대조)', () => {
  const now = CAMP_JS(FRONT('campaign.html')), base = CAMP_JS(baseFile('frontend/campaign.html'));
  for (const kind of ['', 'review', 'blog', 'qna']) {
    for (const j of [{ reason: 'one_per_person', error: '이 공고는 1인 1회예요 — 다른 명의로 이미 참여 중이에요.' }, { reason: 'one_per_person', error: 'X', own: true }, { reason: 'closed' }, { error: '서버 문장' }, {}]) {
      assert.equal(reasonText(now, { work_kind: kind }, j), reasonText(base, { work_kind: kind }, j), `kind=${kind} ${JSON.stringify(j)}`);
    }
  }
  assert.equal(reasonText(now, { work_kind: '' }, { reason: 'one_per_person', error: '다름' }), '이 공고는 1인 1회예요 — 다른 명의로 이미 참여했어요');
});

test('H1 화면: 같은 명의 재참여(own) → 홀드를 서버에서 다시 받아 내 영수증·예약 카드로 간다 · 못 받으면 홈 리뷰 내역 안내 한 줄', async () => {
  const src = CAMP_JS(FRONT('campaign.html'));
  const body = fnSrc(src, '_doApply');
  assert.match(body, /await _ownParticipationRecover\(j, sub, s\)/, '_doApply 가 own 거절을 복구로 잇지 않는다');
  // 행동: 복구가 되면 enterJoined, 안 되면 토스트에 리뷰어 홈 안내
  const run = async (recovered) => {
    const log = { toasts: [], entered: 0, recover: 0 };
    const g = { log, getHold: () => (recovered ? { phone8: '12345678' } : null), recoverActiveHolds: async () => { log.recover++; return recovered; }, enterJoined: async () => { log.entered++; }, toast: (m) => log.toasts.push(m), _applyReasonText: (j) => j.error,
      isBookingCampaign: () => true, isReceiptCampaign: () => false, loadCampaign: async () => {} };
    vm.runInNewContext(fnSrc(src, '_ownParticipationRecover') + '\nthis.f=_ownParticipationRecover;', g);
    const handled = await g.f({ reason: 'one_per_person', error: '이 예약 공고에는 이미 참여했어요.', own: true }, null, { phone8: '12345678' });
    return { handled, log };
  };
  const ok = await run(true);
  assert.equal(ok.handled, true); assert.equal(ok.log.entered, 1);
  const no = await run(false);
  assert.equal(no.handled, true); assert.equal(no.log.entered, 0);
  assert.match(no.log.toasts.join(' '), /이미 참여했어요/); assert.match(no.log.toasts.join(' '), /리뷰어 홈[\s\S]*리뷰 내역/);
  // 일반 거절(own 없음)은 이 도우미가 건드리지 않는다
  const g2 = { toast() {}, recoverActiveHolds: async () => true, enterJoined: async () => {}, isBookingCampaign: () => false, isReceiptCampaign: () => false };
  vm.runInNewContext(fnSrc(src, '_ownParticipationRecover') + '\nthis.f=_ownParticipationRecover;', g2);
  assert.equal(await g2.f({ reason: 'one_per_person', error: 'x' }, null, {}), false);
  assert.equal(await g2.f({ reason: 'closed', own: true }, null, {}), false);
});

test('H1 화면: 저장소가 비어도 영수증·예약 공고에서 로그인한 리뷰어면 확인 중 화면을 먼저 보이고 [참여하기]는 못 찾았을 때만 — 일반 공고는 조건이 거짓', () => {
  const src = CAMP_JS(FRONT('campaign.html'));
  const body = fnSrc(src, '_campInit');
  assert.match(body, /const _mayRecover = !_hadHold && !!getSession\(\) && \(isReceiptCampaign\(\) \|\| isBookingCampaign\(\)\);/);
  assert.match(body, /else if\(_mayRecover\) _setLoadingView\(/);
  assert.match(body, /else if\(_hadHold \|\| _mayRecover\) renderPre\(\);/);
  // 행동: 같은 한 줄 조건을 종류별로 돌려 본다
  const cond = (kind, session, hadHold) => vm.runInNewContext('!hadHold && !!getSession() && (isReceiptCampaign() || isBookingCampaign())',
    { hadHold, getSession: () => session, isReceiptCampaign: () => kind === 'receipt', isBookingCampaign: () => kind === 'booking' });
  assert.equal(cond('receipt', { phone8: '12345678' }, false), true);
  assert.equal(cond('booking', { phone8: '12345678' }, false), true);
  assert.equal(cond('', { phone8: '12345678' }, false), false, '일반 공고가 확인 화면을 탐');
  assert.equal(cond('receipt', null, false), false, '로그인 안 한 사람에겐 확인 화면 없음(복구는 로그인 필요)');
  assert.equal(cond('receipt', { phone8: '1' }, true), false);
});

/* ── L2 ── */
function cardTimeText(src, c) {
  const i = src.indexOf('const timeTxt =');
  const j = src.indexOf('const timeIcon', i);
  const g = { c, _fmtHM: (x) => String(x) };
  vm.runInNewContext(src.slice(i, j) + '\nthis.t = timeTxt;', g);
  return g.t;
}
test('L2: 시간 표기가 없는 영수증·예약 카드에는 「자율주문」을 붙이지 않는다 · 일반 카드는 종전 그대로', () => {
  const now = FRONT('js/campaign-cards.js'), base = baseFile('frontend/js/campaign-cards.js');
  for (const kind of ['receipt', 'booking']) {
    assert.equal(cardTimeText(now, { work_kind: kind, participation_mode: true }), '', kind + ' 카드에 자율주문');
    assert.equal(cardTimeText(base, { work_kind: kind, participation_mode: true }), '자율주문', '대조: 바탕은 자율주문이었다');
    assert.equal(cardTimeText(now, { work_kind: kind, participation_mode: true, time_range: '방문 후 리뷰' }), '방문 후 리뷰', '직접 적은 시간 표기는 그대로');
  }
  for (const kind of ['', 'review', 'blog', 'qna']) for (const c of [
    { work_kind: kind, participation_mode: true }, { work_kind: kind, participation_mode: true, time_range: '14~16시' },
    { work_kind: kind, participation_mode: false }, { work_kind: kind, participation_mode: true, opensAt: '2026-12-02T01:00:00Z', closesAt: '2026-12-02T05:00:00Z' }]) {
    assert.equal(cardTimeText(now, c), cardTimeText(base, c), `일반 카드가 달라짐 kind=${kind} ${JSON.stringify(c)}`);
  }
});
