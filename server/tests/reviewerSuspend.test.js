'use strict';
// 결정 450 — 직원이 리뷰어를 「정지」하면 즉시 참여·구매양식·리뷰 제출이 서버에서 막힌다(로그인표가 아직 유효해도).
// 실행: node --require ./scripts/test-bootstrap.js tests/reviewerSuspend.test.js   (RS_KEEP_GOING=1 → 실패해도 끝까지 돌려 빨간 갈래를 한 번에 본다)
// 구성: 실제 라우터(campaign·submit·diag·reviewer·구매캡처·동시진행·trackB)를 실제 http 로 띄우고 DB 만 가짜.
//   가짜 DB 는 「리뷰어 상태 조회」만 대답하고 그 밖의 쿼리는 전부 「새어 나감」으로 기록 + 던진다 →
//   정지 리뷰어가 문 앞(게이트)에서 끝나는지(= 그 뒤 로직·쓰기에 못 닿는지)를 쿼리 수로 증명한다. 가짜 이름·번호 · 외부 호출 0.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');

process.env.JWT_SECRET = 'reviewer-suspend-test-secret';
delete process.env.REVIEWER_STATUS_BLOCK_MODE;

const express = require('express');
const jwt = require('jsonwebtoken');
const pool = require('../src/db/pool');
const { issueReviewerSession } = require('../src/services/reviewerSession.service');

const ROOT = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let passed = 0;
const failed = [];
const t = async (name, fn) => {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) {
    if (!process.env.RS_KEEP_GOING) throw e;
    failed.push(name); console.log('  ✗ ' + name + ' — ' + String(e.message).split('\n')[0].slice(0, 100));
  }
};

const SUSPENDED_MSG = '이용이 제한된 계정입니다. 문의는 담당자에게 해 주세요.';
const WITHDRAWN_MSG = '탈퇴한 계정입니다.';
const ID_SUSP = '11111111-1111-4111-8111-111111111111';
const ID_OK = '22222222-2222-4222-8222-222222222222';
const ID_INACT = '33333333-3333-4333-8333-333333333333';
const ID_WD = '44444444-4444-4444-8444-444444444444';
const p8 = (phone) => String(phone).replace(/\D/g, '').slice(-8);

// ── 가짜 DB ─────────────────────────────────────────────────────────────
let reviewers = [];
let leaks = [];          // 상태 조회 말고 새어 나간 쿼리
let statusQueries = 0;
let failStatusLookup = false;
const mkReviewers = () => [
  { id: ID_SUSP, name: '정지자', phone: '01011112222', status: '정지', status_prev: 'active', sub_accounts: [{ name: '정지타계정', phone: '01033334444' }] },
  { id: ID_OK, name: '정상인', phone: '01055556666', status: 'active', sub_accounts: [] },
  { id: ID_INACT, name: '비활성', phone: '01077778888', status: 'inactive', sub_accounts: [] },
  { id: ID_WD, name: '탈퇴자', phone: '01099990000', status: '탈퇴', sub_accounts: [] },
];
pool.query = async (sql, params = []) => {
  const s = String(sql);
  if (/^\s*SELECT status FROM reviewers/i.test(s)) {
    statusQueries++;
    if (failStatusLookup) throw Object.assign(new Error('connection terminated'), { code: '57P01' });
    if (/WHERE id = \$1/.test(s)) return { rows: reviewers.filter((r) => r.id === params[0]).map((r) => ({ status: r.status })) };
    if (/jsonb_array_elements/.test(s)) {
      return { rows: reviewers.filter((r) => (r.sub_accounts || []).some((x) => p8(x.phone) === params[0])).map((r) => ({ status: r.status })) };
    }
    if (/phone8 = \$1/.test(s)) return { rows: reviewers.filter((r) => p8(r.phone) === params[0]).map((r) => ({ status: r.status })) };
  }
  leaks.push(s.replace(/\s+/g, ' ').slice(0, 90));
  throw new Error('LEAK ' + s.slice(0, 60));
};

// ── 서버: app.js 와 같은 마운트 ───────────────────────────────────────────
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '5mb' }));
app.use('/api/reviewer', require('../src/routes/reviewer.routes'));
app.use('/api/reviewer', require('../src/routes/purchaseCapture.routes').createPurchaseCaptureRouters({
  core: new Proxy({}, { get: () => () => { throw new Error('LEAK capture core'); } }),
  checks: new Proxy({}, { get: () => () => { throw new Error('LEAK capture checks'); } }),
}).reviewerRouter);
app.use('/api/submit', require('../src/routes/submit.routes'));
app.use('/api/diag', require('../src/routes/diag.routes'));
app.use('/api/campaign', require('../src/routes/campaign.routes'));
app.use('/api/trackb', require('../src/routes/trackB.routes'));
app.use((err, req, res, next) => res.status(500).json({ ok: false, error: 'HANDLER_ERROR ' + (err && err.message) }));
let server, base;
let ipSeq = 100;
function call(method, url, { token, body, bearer } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { 'X-Real-IP': '30.0.0.' + (++ipSeq % 250), 'Content-Type': 'application/json' };
    if (token) headers['X-Reviewer-Token'] = token;
    if (bearer) headers.Authorization = 'Bearer ' + bearer;
    const r = http.request(base + url, { method, headers }, (res) => {
      let d = ''; res.on('data', (c) => d += c);
      res.on('end', () => { let j = null; try { j = JSON.parse(d); } catch (_) {} resolve({ status: res.statusCode, j, raw: d }); });
    });
    r.on('error', reject); if (body) r.write(JSON.stringify(body)); r.end();
  });
}
const tokenFor = (id, name, phone, loginKind = 'self') => issueReviewerSession({ ownerReviewerId: id, loginName: name, loginPhone8: p8(phone), loginKind });
const T_SUSP = () => tokenFor(ID_SUSP, '정지자', '01011112222');
const T_SUSP_SUB = () => tokenFor(ID_SUSP, '정지타계정', '01033334444', 'sub');
const T_OK = () => tokenFor(ID_OK, '정상인', '01055556666');

const UUID_ORDER = '55555555-5555-4555-8555-555555555555';
const SHEET = { sheetId: 'sheet-1', tabName: '탭1', rowIndex: 5, gid: '0' };
// 18곳 — 세션 열쇠 하나로 부르는 입구들(참여·구매양식·리뷰·캡처 올리기)
const ENDPOINTS = [
  ['campaign apply', 'POST', '/api/campaign/camp-1/apply', () => ({ name: '정지자', phone: '01011112222' }), false],
  ['campaign pair apply', 'POST', '/api/campaign/pair/apply', () => ({ popularId: 'camp-1', normalId: 'camp-2', name: '정지자', phone: '01011112222' }), true],   // 결정 548
  ['submit/order', 'POST', '/api/submit/order', () => ({ ...SHEET, loginPhone8: '11112222', loginName: '정지자', orderer: '정지자' }), true],
  ['submit/order (동시진행 모양)', 'POST', '/api/submit/order', () => ({ campaignApplicationId: '7', campaignHoldToken: 'h', purchases: { naver: {}, coupang: {} }, ...SHEET }), true],
  ['submit/review', 'POST', '/api/submit/review', () => ({ ...SHEET, submitCol: 'F', value: 'x' }), true],
  ['submit/qna', 'POST', '/api/submit/qna', () => ({ campaignId: 'camp-1', applicationId: 1 }), true],
  ['submit/booking', 'POST', '/api/submit/booking', () => ({ campaignId: 'camp-1', applicationId: 1 }), true],
  ['submit/receipt', 'POST', '/api/submit/receipt', () => ({ campaignId: 'camp-1', applicationId: 1 }), true],
  ['submit/receipt/swap', 'POST', '/api/submit/receipt/swap', () => ({ campaignId: 'camp-1', campaignApplicationId: 1, reason: 'used' }), true],   // 결정 533
  ['diag/review-upload', 'POST', '/api/diag/review-upload', () => ({ ...SHEET, reviewerName: '정지자', files: [{ base64: 'AAAA', mimeType: 'image/png', name: 'a.png' }] }), true],
  ['diag/image-upload', 'POST', '/api/diag/image-upload', () => ({ imageBase64: 'AAAA', mimeType: 'image/png', orderSubmissionId: UUID_ORDER, captureSessionId: 's', captureSessionToken: 't' }), true],
  ['diag/dual/extract', 'POST', '/api/diag/dual/extract', () => ({ imageBase64: 'AAAA' }), true],
  ['diag/dual/artifacts', 'POST', '/api/diag/dual/artifacts', () => ({ campaignApplicationId: 1 }), true],
  ['diag/dual/approve', 'POST', '/api/diag/dual/approve', () => ({ campaignApplicationId: 1 }), true],
  ['diag/dual/review-stage', 'POST', '/api/diag/dual/review-stage', () => ({ orderSubmissionId: UUID_ORDER }), true],
  ['diag/dual/review-complete', 'POST', '/api/diag/dual/review-complete', () => ({ orderSubmissionId: UUID_ORDER, uploadTokens: ['a'] }), true],
  ['purchase-captures supplements', 'POST', `/api/reviewer/purchase-captures/${UUID_ORDER}/supplements`, () => ({ channel: 'naver', imageBase64: 'AAAA', mimeType: 'image/png', requestKey: 'k' }), true],
  ['purchase-captures check-requests', 'POST', `/api/reviewer/purchase-captures/${UUID_ORDER}/check-requests`, () => ({ channel: 'naver', expectedEvidenceHash: 'h' }), true],
  ['order-identity-context', 'POST', '/api/reviewer/order-identity-context', () => ({ campaignId: 'camp-1' }), true],
  ['order-identity-match', 'POST', '/api/reviewer/order-identity-match', () => ({ imageBase64: 'AAAA' }), true],
  ['order-identity-match/manual-confirm', 'POST', '/api/reviewer/order-identity-match/manual-confirm', () => ({ campaignId: 'camp-1' }), true],
];

(async () => {
  server = app.listen(0); await new Promise((r) => server.once('listening', r));
  base = 'http://127.0.0.1:' + server.address().port;
  const beforeAll = () => { reviewers = mkReviewers(); leaks = []; statusQueries = 0; failStatusLookup = false; delete process.env.REVIEWER_STATUS_BLOCK_MODE; };

  console.log('\n▶ 1. 정지 리뷰어는 로그인표가 아직 유효해도 18곳 모두 문 앞에서 막힌다(403 · 서버 한 문구 · 그 뒤 쿼리 0)');
  for (const [name, method, url, mk, needToken] of ENDPOINTS) {
    await t(`${name} — 정지 → 403 REVIEWER_SUSPENDED + 한 문구 · 새어 나간 쿼리 0`, async () => {
      beforeAll();
      const r = await call(method, url, { token: needToken ? T_SUSP() : undefined, body: mk() });
      assert.equal(r.status, 403, `상태 ${r.status} ${r.raw.slice(0, 120)}`);
      assert.equal(r.j.ok, false);
      assert.equal(r.j.code, 'REVIEWER_SUSPENDED');
      assert.equal(r.j.error, SUSPENDED_MSG);
      assert.deepEqual(leaks, [], '문 앞에서 끝나지 않고 뒤 로직에 닿음: ' + leaks.join(' | '));
    });
  }

  console.log('\n▶ 2. 같은 입구에서 정상 리뷰어는 막히지 않는다(통과 = 정지 코드가 아님)');
  for (const [name, method, url, mk] of ENDPOINTS) {
    await t(`${name} — 정상 → 정지 거절 아님`, async () => {
      beforeAll();
      const body = JSON.parse(JSON.stringify(mk()));
      if (body.phone) body.phone = '01055556666';
      if (body.loginPhone8) body.loginPhone8 = '55556666';
      const r = await call(method, url, { token: T_OK(), body });
      assert.ok(!(r.j && (r.j.code === 'REVIEWER_SUSPENDED' || r.j.code === 'REVIEWER_WITHDRAWN')), '정상 리뷰어가 막힘: ' + r.raw.slice(0, 120));
    });
  }

  console.log('\n▶ 3. 신원 갈래 — 타계정·번호만 오는 요청·탈퇴·값 모양·실패 방향·스위치');
  await t('타계정으로 로그인한 표(소유자 = 정지 본계정) → 막힌다', async () => {
    beforeAll();
    const r = await call('POST', '/api/submit/review', { token: T_SUSP_SUB(), body: { ...SHEET, submitCol: 'F', value: 'x' } });
    assert.equal(r.status, 403); assert.equal(r.j.code, 'REVIEWER_SUSPENDED'); assert.deepEqual(leaks, []);
  });
  await t('참여 신청: 열쇠 없이 본문 번호만 와도(본계정 번호) 막힌다', async () => {
    beforeAll();
    const r = await call('POST', '/api/campaign/camp-1/apply', { body: { name: '정지자', phone: '010-1111-2222' } });
    assert.equal(r.status, 403); assert.equal(r.j.error, SUSPENDED_MSG); assert.deepEqual(leaks, []);
  });
  await t('참여 신청: 본문 번호가 정지 본계정의 「타계정 번호」여도 막힌다(타계정 번호는 본계정 칸 안에만 있다)', async () => {
    beforeAll();
    const r = await call('POST', '/api/campaign/camp-1/apply', { body: { name: '정지타계정', phone: '01033334444' } });
    assert.equal(r.status, 403); assert.equal(r.j.code, 'REVIEWER_SUSPENDED'); assert.deepEqual(leaks, []);
  });
  await t('참여 신청: 타계정 이름으로 참여(subName)도 소유자 정지면 막힌다', async () => {
    beforeAll();
    const r = await call('POST', '/api/campaign/camp-1/apply', { token: T_SUSP(), body: { name: '정지자', phone: '01011112222', subName: '정지타계정', subPhone: '01033334444' } });
    assert.equal(r.status, 403); assert.equal(r.j.code, 'REVIEWER_SUSPENDED'); assert.deepEqual(leaks, []);
  });
  await t('탈퇴 값도 같은 문 — 403 REVIEWER_WITHDRAWN + 「탈퇴한 계정입니다.」(문구는 448 한 곳)', async () => {
    beforeAll();
    const r = await call('POST', '/api/submit/review', { token: tokenFor(ID_WD, '탈퇴자', '01099990000'), body: { ...SHEET, submitCol: 'F', value: 'x' } });
    assert.equal(r.status, 403); assert.equal(r.j.code, 'REVIEWER_WITHDRAWN'); assert.equal(r.j.error, WITHDRAWN_MSG);
  });
  await t('inactive(코드 신원)·빈 값·모르는 값은 막지 않는다(448 과 같은 좁은 기준)', async () => {
    beforeAll();
    for (const status of ['inactive', '', null, '휴면', 'active', '활성']) {
      reviewers[2].status = status;
      const r = await call('POST', '/api/submit/review', { token: tokenFor(ID_INACT, '비활성', '01077778888'), body: { ...SHEET, submitCol: 'F', value: 'x' } });
      assert.ok(!(r.j && /^REVIEWER_(SUSPENDED|WITHDRAWN)$/.test(r.j.code)), `status=${JSON.stringify(status)} 가 막힘`);
    }
  });
  await t('값 모양 — 앞뒤 공백·NFD 로 저장된 「정지」도 막힌다(448 정규화 그대로)', async () => {
    beforeAll();
    for (const status of [' 정지 ', '정지'.normalize('NFD')]) {
      reviewers[0].status = status;
      const r = await call('POST', '/api/submit/review', { token: T_SUSP(), body: { ...SHEET, submitCol: 'F', value: 'x' } });
      assert.equal(r.status, 403, JSON.stringify(status));
    }
  });
  await t('상태 조회가 오류를 내면 통과(fail-open) — 장애 한 번에 모든 리뷰어가 막히지 않는다 · 막지 못했다는 경고는 남긴다', async () => {
    beforeAll(); failStatusLookup = true;
    const warns = [];
    const { logger } = require('../src/utils/logger');
    const origWarn = logger.warn; logger.warn = (...a) => { warns.push(a.join(' ')); };
    try {
      const r = await call('POST', '/api/submit/review', { token: T_SUSP(), body: { ...SHEET, submitCol: 'F', value: 'x' } });
      assert.ok(!(r.j && r.j.code === 'REVIEWER_SUSPENDED'), '조회 오류인데 막힘(fail-closed)');
    } finally { logger.warn = origWarn; }
    assert.ok(warns.some((w) => /정지|suspend|상태 조회/i.test(w)), '경고 로그 없음: ' + warns.join(' | '));
  });
  await t('비상 스위치 REVIEWER_STATUS_BLOCK_MODE=off — 새 즉시 차단도 같은 스위치로 꺼진다', async () => {
    beforeAll(); process.env.REVIEWER_STATUS_BLOCK_MODE = 'off';
    try {
      const r = await call('POST', '/api/submit/review', { token: T_SUSP(), body: { ...SHEET, submitCol: 'F', value: 'x' } });
      assert.ok(!(r.j && r.j.code === 'REVIEWER_SUSPENDED'));
      const a = await call('POST', '/api/campaign/camp-1/apply', { body: { name: '정지자', phone: '01011112222' } });
      assert.ok(!(a.j && a.j.code === 'REVIEWER_SUSPENDED'));
    } finally { delete process.env.REVIEWER_STATUS_BLOCK_MODE; }
  });
  await t('막지 않는 곳 — 참여 취소·1:1 문의·직원 「홈 열기」(home-session)는 정지 거절이 아니다', async () => {
    beforeAll();
    const cancel = await call('POST', '/api/campaign/camp-1/cancel', { body: { phone8: '11112222', holdToken: 'h' } });
    assert.ok(!(cancel.j && cancel.j.code === 'REVIEWER_SUSPENDED'));
    const cs = await call('POST', '/api/reviewer/cs/message', { token: T_SUSP(), body: { phone8: '11112222', message: '문의' } });
    assert.ok(!(cs.j && cs.j.code === 'REVIEWER_SUSPENDED'));
    const hs = await call('POST', '/api/reviewer/home-session', { body: {} });
    assert.ok(!(hs.j && hs.j.code === 'REVIEWER_SUSPENDED'));
  });
  await t('직원 JWT 로 리뷰를 대신 올리는 길은 정지 조회를 하지 않는다(리뷰어 세션이 없으면 문 안 열림)', async () => {
    beforeAll();
    const staff = jwt.sign({ role: 'staff', name: '담당자' }, process.env.JWT_SECRET);
    const r = await call('POST', '/api/submit/review', { bearer: staff, body: { ...SHEET, submitCol: 'F', value: 'x' } });
    assert.ok(!(r.j && r.j.code === 'REVIEWER_SUSPENDED'));
    assert.equal(statusQueries, 0, '직원 경로가 리뷰어 상태를 조회함');
  });

  console.log('\n▶ 4. 정지 설정 입구 POST /api/trackb/reviewers/status');
  const ADMIN = () => jwt.sign({ role: 'admin', name: '담당자A' }, process.env.JWT_SECRET);
  const STAFF = () => jwt.sign({ role: 'staff', name: '직원B' }, process.env.JWT_SECRET);
  let updates = [];
  let columnsMissing = false;
  const baseQuery = pool.query;
  pool.query = async (sql, params = []) => {
    const s = String(sql);
    if (/FROM reviewers WHERE id = \$1/.test(s) && /status_prev/.test(s) && !/^\s*UPDATE/i.test(s)) {
      if (columnsMissing) throw Object.assign(new Error('column "status_prev" does not exist'), { code: '42703' });
      const r = reviewers.find((x) => x.id === params[0]);
      return { rows: r ? [{ id: r.id, name: r.name, phone: r.phone, status: r.status, status_prev: r.status_prev == null ? null : r.status_prev }] : [] };
    }
    if (/^\s*UPDATE reviewers\s+SET/i.test(s) && /status_reason/.test(s)) {
      if (columnsMissing) throw Object.assign(new Error('column does not exist'), { code: '42703' });
      updates.push({ sql: s.replace(/\s+/g, ' '), params });
      const suspend = /status = '정지'/.test(s);
      const id = params[0];
      const r = reviewers.find((x) => x.id === id);
      const expected = suspend ? params[4] : params[3];
      if (!r || (r.status == null ? null : r.status) !== (expected == null ? null : expected)) return { rows: [], rowCount: 0 };
      if (suspend) { r.status_prev = params[1]; r.status = '정지'; r.status_reason = params[2]; r.status_changed_by = params[3]; }
      else { r.status = params[1]; r.status_prev = null; r.status_reason = null; r.status_changed_by = params[2]; }
      return { rows: [{ id: r.id, status: r.status }], rowCount: 1 };
    }
    if (/status_reason|status_changed_by/.test(s) && /^\s*SELECT/i.test(s)) {   // 목록 보강(감사 칸)
      if (columnsMissing) throw Object.assign(new Error('column does not exist'), { code: '42703' });
      return { rows: reviewers.filter((r) => (params[0] || []).includes(r.id)).map((r) => ({ id: r.id, status_reason: r.status_reason || null, status_changed_by: r.status_changed_by || null, status_changed_at: r.status_changed_at || null })) };
    }
    if (/^\s*SELECT COUNT\(\*\)/i.test(s) && /FROM reviewers/.test(s)) return { rows: [{ n: reviewers.length }] };
    if (/FROM reviewers/.test(s) && /registered_at DESC/.test(s)) return { rows: reviewers.map((r) => ({ id: r.id, name: r.name, phone: r.phone, phone8: p8(r.phone), status: r.status, subAccounts: r.sub_accounts, subCount: (r.sub_accounts || []).length })) };
    return baseQuery(sql, params);
  };
  const setStatus = (body, tok) => call('POST', '/api/trackb/reviewers/status', { bearer: tok === undefined ? ADMIN() : tok, body });
  const infoLines = [];
  const { logger } = require('../src/utils/logger');
  const origInfo = logger.info; logger.info = (...a) => { infoLines.push(a.join(' ')); };

  await t('권한 — 로그인 없음 401 · 광고주 403(쓰기 0) · 직원(staff)은 관리자와 똑같이 정지 가능(블랙리스트와 같은 내부 직원 · 결정 527)', async () => {
    beforeAll(); updates = [];
    const none = await call('POST', '/api/trackb/reviewers/status', { body: { id: ID_OK, suspend: true, reason: '사유' } });
    assert.equal(none.status, 401);
    const adv = await setStatus({ id: ID_OK, suspend: true, reason: '사유' }, jwt.sign({ role: 'advertiser', name: '업체' }, process.env.JWT_SECRET));
    assert.equal(adv.status, 403);
    assert.equal(updates.length, 0);
    const st = await setStatus({ id: ID_OK, suspend: true, reason: '사유' }, STAFF());
    assert.equal(st.status, 200, st.raw.slice(0, 200)); assert.equal(st.j.status, '정지');
    assert.equal(reviewers.find((x) => x.id === ID_OK).status_changed_by, '직원B');
  });
  await t('입력 — id 가 uuid 아님 400 · suspend 가 불리언 아님 400 · 정지 사유 비면 400(쓰기 0)', async () => {
    beforeAll(); updates = [];
    assert.equal((await setStatus({ id: 'abc', suspend: true, reason: '사유' })).status, 400);
    assert.equal((await setStatus({ id: ID_OK, suspend: 'yes', reason: '사유' })).status, 400);
    const blank = await setStatus({ id: ID_OK, suspend: true, reason: '   ' });
    assert.equal(blank.status, 400); assert.equal(blank.j.ok, false); assert.ok(/사유/.test(blank.j.error));
    assert.equal((await setStatus({ id: ID_OK, suspend: true })).status, 400);
    assert.equal(updates.length, 0);
  });
  await t('정지 — 정상(active) 리뷰어 → status 「정지」 · 이전값 active 보관 · 사유·담당자 기록 · 로그 한 줄', async () => {
    beforeAll(); updates = []; infoLines.length = 0;
    const r = await setStatus({ id: ID_OK, suspend: true, reason: '  허위 구매 의심  ' });
    assert.equal(r.status, 200, r.raw.slice(0, 200)); assert.equal(r.j.ok, true); assert.equal(r.j.status, '정지');
    const row = reviewers.find((x) => x.id === ID_OK);
    assert.equal(row.status, '정지'); assert.equal(row.status_prev, 'active');
    assert.equal(row.status_reason, '허위 구매 의심'); assert.equal(row.status_changed_by, '담당자A');
    assert.ok(infoLines.some((l) => /reviewers\/status/.test(l) && /정지/.test(l)), '감사 로그 없음');
    assert.ok(!infoLines.some((l) => /01055556666|55556666/.test(l)), '로그에 번호 전체가 남음');
  });
  await t('정지 뒤 곧바로 18곳의 문이 닫힌다 — 같은 리뷰어의 기존 로그인표로 리뷰 제출 → 403', async () => {
    const r = await call('POST', '/api/submit/review', { token: T_OK(), body: { ...SHEET, submitCol: 'F', value: 'x' } });
    assert.equal(r.status, 403); assert.equal(r.j.code, 'REVIEWER_SUSPENDED');
  });
  await t('정지 해제 — 이전 값(active)으로 복원 · 사유 비움 · 다시 통과 · 해제는 사유 없이도 된다', async () => {
    const r = await setStatus({ id: ID_OK, suspend: false });
    assert.equal(r.status, 200); assert.equal(r.j.ok, true);
    const row = reviewers.find((x) => x.id === ID_OK);
    assert.equal(row.status, 'active'); assert.equal(row.status_prev, null); assert.equal(row.status_reason, null);
    const again = await call('POST', '/api/submit/review', { token: T_OK(), body: { ...SHEET, submitCol: 'F', value: 'x' } });
    assert.ok(!(again.j && again.j.code === 'REVIEWER_SUSPENDED'));
  });
  await t('inactive(코드 신원) 행 — 정지하면 이전 값 inactive 를 보관하고 해제하면 그대로 inactive 로 돌아온다', async () => {
    beforeAll(); updates = [];
    assert.equal((await setStatus({ id: ID_INACT, suspend: true, reason: '테스트' })).j.ok, true);
    let row = reviewers.find((x) => x.id === ID_INACT);
    assert.equal(row.status, '정지'); assert.equal(row.status_prev, 'inactive');
    assert.equal((await setStatus({ id: ID_INACT, suspend: false })).j.ok, true);
    row = reviewers.find((x) => x.id === ID_INACT);
    assert.equal(row.status, 'inactive');
  });
  await t('이미 정지인 행을 또 정지 → 멱등(ok · already) · 이전 값이 「정지」로 덮이지 않는다', async () => {
    beforeAll(); updates = [];
    const r = await setStatus({ id: ID_SUSP, suspend: true, reason: '또' });
    assert.equal(r.status, 200); assert.equal(r.j.ok, true); assert.equal(r.j.already, true);
    assert.equal(updates.length, 0);
    assert.equal(reviewers.find((x) => x.id === ID_SUSP).status_prev, 'active');
  });
  await t('정지 아닌 행을 해제 → 멱등(ok · already) · 쓰기 0', async () => {
    beforeAll(); updates = [];
    const r = await setStatus({ id: ID_OK, suspend: false });
    assert.equal(r.status, 200); assert.equal(r.j.already, true); assert.equal(updates.length, 0);
  });
  await t('탈퇴 행은 정지·해제 모두 409(탈퇴 선택지는 직원에게 없다 · 값을 바꾸지 않는다)', async () => {
    beforeAll(); updates = [];
    const a = await setStatus({ id: ID_WD, suspend: true, reason: '사유' });
    const b = await setStatus({ id: ID_WD, suspend: false });
    assert.equal(a.status, 409); assert.equal(b.status, 409);
    assert.equal(updates.length, 0); assert.equal(reviewers.find((x) => x.id === ID_WD).status, '탈퇴');
  });
  await t('없는 id → 404', async () => {
    beforeAll();
    const r = await setStatus({ id: '99999999-9999-4999-8999-999999999999', suspend: true, reason: '사유' });
    assert.equal(r.status, 404); assert.equal(r.j && r.j.ok, false); assert.equal(r.j.code, 'not_found');
  });
  await t('마이그레이션 233 이 아직 없으면(42703) 「준비 전」으로 말한다 — 500 으로 터지지 않고 값도 안 바뀐다', async () => {
    beforeAll(); updates = []; columnsMissing = true;
    try {
      const r = await setStatus({ id: ID_OK, suspend: true, reason: '사유' });
      assert.equal(r.status, 200); assert.equal(r.j.ok, false); assert.equal(r.j.code, 'not_ready');
      assert.ok(/migration 233|배포 완료/.test(r.j.error));
      assert.equal(reviewers.find((x) => x.id === ID_OK).status, 'active');
    } finally { columnsMissing = false; }
  });
  await t('리뷰어 DB 목록 — 정지 행에 사유·담당자·시각이 실려 오고, 감사 칸 조회가 실패해도 목록은 산다', async () => {
    beforeAll();
    reviewers[0].status_reason = '허위 구매'; reviewers[0].status_changed_by = '담당자A'; reviewers[0].status_changed_at = '2026-12-01T01:00:00.000Z';
    const r = await call('GET', '/api/trackb/reviewers?limit=50', { bearer: ADMIN() });
    assert.equal(r.status, 200); assert.equal(r.j.ok, true);
    const row = r.j.items.find((x) => x.id === ID_SUSP);
    assert.equal(row.statusReason, '허위 구매'); assert.equal(row.statusChangedBy, '담당자A'); assert.ok(row.statusChangedAt);
    columnsMissing = true;
    try {
      const r2 = await call('GET', '/api/trackb/reviewers?limit=50', { bearer: ADMIN() });
      assert.equal(r2.status, 200); assert.equal(r2.j.ok, true); assert.equal(r2.j.items.length, 4);
      assert.ok(!r2.j.items[0].statusReason);
    } finally { columnsMissing = false; }
  });
  logger.info = origInfo;
  pool.query = baseQuery;

  console.log('\n▶ 5. 정적 — 마이그레이션 · 단일 출처 · 직원 화면 · 리뷰어 화면');
  await t('migration 233 — 추가만(ADD COLUMN IF NOT EXISTS 4개 · NULL 허용) · 삭제·타입변경·데이터변경 없음 · 번호 중복 없음', () => {
    const dir = path.join(ROOT, 'server', 'migrations');
    const files = fs.readdirSync(dir).filter((f) => /^233_/.test(f));
    assert.deepEqual(files, ['233_reviewer_status_audit.sql']);
    const sql = fs.readFileSync(path.join(dir, files[0]), 'utf8');
    const code = sql.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');
    assert.ok(!/\b(DROP|ALTER\s+COLUMN|TYPE\b|DELETE|UPDATE|TRUNCATE|SET\s+NOT\s+NULL|RENAME)\b/i.test(code), '추가만 해야 한다');
    const adds = code.match(/ADD COLUMN IF NOT EXISTS\s+(\w+)\s+(\w+)/gi) || [];
    assert.deepEqual(adds.map((a) => a.replace(/ADD COLUMN IF NOT EXISTS\s+/i, '').split(/\s+/)[0]).sort(),
      ['status_changed_at', 'status_changed_by', 'status_prev', 'status_reason']);
    assert.ok(!/NOT NULL|DEFAULT/i.test(code), '새 칸은 NULL 허용 · 기본값 없음(기존 행 갱신 없음)');
  });
  await t('단일 출처 — 정지 문구는 reviewer.service 한 곳 · 입구 18곳은 한 도우미(assertReviewerActive / rejectSuspendedReviewer)만 부른다', () => {
    const files = { campaign: 'server/src/routes/campaign.routes.js', submit: 'server/src/routes/submit.routes.js', diag: 'server/src/routes/diag.routes.js',
      dual: 'server/src/routes/dualChannelHttp.routes.js', cap: 'server/src/routes/purchaseCapture.routes.js', reviewer: 'server/src/routes/reviewer.routes.js' };
    const count = (f, re) => (read(f).match(re) || []).length;
    assert.equal(count(files.campaign, /assertReviewerActive\(/g), 2);   // 단건 참여 신청 1 + 함께 신청(/pair/apply) 1 (결정 548 · 검사 의미 불변: 새 신청 입구도 같은 한 도우미를 탄다)
    assert.equal(count(files.submit, /assertReviewerActive\(/g), 12);   // (결정 533 — 영수증 바꾸기 /receipt/swap 입구가 같은 정지 확인을 탄다: +1 · 결정 511 — 포토사진 분배 사진 입구 2개가 도우미 _photoCtx 하나로 같은 정지 확인을 탄다: +1 · 결정 512 — 블로그 「받았어요」 /blog-delivered 입구가 같은 도우미를 하나 더 부른다: +1 · 검사 의미 불변: 정지 리뷰어는 모든 제출 입구에서 막힌다)
    assert.equal(count(files.diag, /assertReviewerActive\(/g), 4);   // review-upload·image-upload 헤더 확인 2 + image-upload 캡처 세션 주문 소유자 확인 1 + 소유자 칸 빈 옛 주문의 주문 번호 확인 1(「리뷰 보강」)
    assert.equal(count(files.dual, /rejectSuspendedReviewer/g), 2);   // import + 준비 상태 래퍼 한 곳(suspendedGate — 구매 3 · 리뷰 2 입구가 이것을 탄다)
    assert.equal(count(files.dual, /suspendedGate\('/g), 2);
    assert.equal(count(files.cap, /rejectSuspendedReviewer/g), 2);   // import + reviewerWrite 묶음 한 곳(supplements·check-requests 두 입구)
    assert.equal(count(files.reviewer, /rejectSuspendedReviewer/g), 3 + 4 + 1 + 1);   // 3 입구 + 저장된 배송정보 4 입구(GET·POST·PATCH·DELETE — 결정 475, 같은 한 도우미) + 본인 이름 수정 1 입구(PATCH /profile/name — 같은 한 도우미) + import
    // 문구·코드는 reviewer.service 한 곳 — 어디에도 사본 문자열을 두지 않는다
    for (const f of Object.values(files).concat(['server/src/services/reviewerSuspension.service.js'])) {
      assert.ok(!/이용이 제한된 계정입니다/.test(read(f)), f + ' 에 문구 사본');
      assert.ok(!/'REVIEWER_SUSPENDED'/.test(read(f)), f + ' 에 코드 사본');
    }
    assert.ok(/reviewerStatusBlock/.test(read('server/src/services/reviewerSuspension.service.js')), '도우미가 448 판정 함수를 쓰지 않음');
  });
  await t('직원 화면(workdesk) — [정지] 열 · 머리글 · RV_COLSPAN 18 · 정지 알약 · 한 설명문 · 이 파일의 prompt/confirm 방식', () => {
    const w = read('frontend/workdesk.html');
    assert.ok(/const RV_COLSPAN = 18;/.test(w), 'RV_COLSPAN 18');
    const head = w.slice(w.indexOf('function _renderRvBody'));
    const ths = (head.slice(0, head.indexOf('</tr></thead>')).match(/<th\b/g) || []).length;
    assert.equal(ths, 18, '머리글 칸 수 = RV_COLSPAN');
    const tds = (head.slice(head.indexOf('<tbody>'), head.indexOf('<tr class="rvsubrow"')).match(/<td\b/g) || []).length;
    assert.equal(tds, 18, '본문 칸 수 = RV_COLSPAN');
    assert.ok(/_rvSuspend\(\$\{i\}\)/.test(w) && /class="rvsus/.test(w));
    assert.ok(/바로 로그인·참여 신청·구매양식·리뷰 제출이 막힙니다/.test(w));
    assert.ok(/타계정도 함께 막힙니다/.test(w) && /이미 제출한 기록과 입금은 그대로입니다/.test(w));
    assert.ok(/\/api\/trackb\/reviewers\/status/.test(w));
    assert.ok(!/↗|➚|↖|↘/.test(w.slice(w.indexOf('function _rvSuspend') - 1500, w.indexOf('function _rvSuspend') + 3000)), '대각선 화살표 아이콘 금지');
  });
  await t('직원 화면 동작(vm) — 알약·버튼 글자 · 정지 사유 필수(취소·빈칸 = 요청 0) · 해제는 확인만', async () => {
    const vm = require('vm');
    const w = read('frontend/workdesk.html');
    const grab = (name) => { const i = w.indexOf(name); assert.ok(i >= 0, name + ' 없음'); let d = 0, j = w.indexOf('{', i); const s = i; for (; j < w.length; j++) { if (w[j] === '{') d++; else if (w[j] === '}') { d--; if (!d) break; } } return w.slice(s, j + 1); };
    const src = ['function _rvStatusNorm', 'function _rvStatusBadge', 'function _rvSuspendBtn', 'async function _rvSuspend'].map(grab).join('\n');
    const calls = []; const toasts = []; let promptAnswer = null; let confirmAnswer = true; const prompts = [];
    const ctx = {
      esc: (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])),
      STATE: { rv: [{ id: ID_OK, name: '정상인', phone: '01055556666', status: 'active' }, { id: ID_SUSP, name: '정지자', phone: '01011112222', status: '정지', statusReason: '허위 구매', statusChangedBy: '담당자A', statusChangedAt: '2026-12-01T01:00:00.000Z' }] },
      _fmtPhone: (p) => p, _toast: (m) => toasts.push(m), toast: (m) => toasts.push(m), _loadReviewers: () => calls.push('reload'),
      prompt: (m) => { prompts.push(m); return promptAnswer; }, confirm: (m) => { prompts.push(m); return confirmAnswer; },
      api: async (u, o) => { calls.push({ u, body: JSON.parse(o.body) }); return { ok: true, status: JSON.parse(o.body).suspend ? '정지' : 'active' }; },
      console,
    };
    vm.createContext(ctx); vm.runInContext(src, ctx);
    const b0 = ctx._rvStatusBadge(ctx.STATE.rv[0]); const b1 = ctx._rvStatusBadge(ctx.STATE.rv[1]);
    assert.ok(/활성/.test(b0) && !/정지/.test(b0));
    assert.ok(/정지/.test(b1) && !/활성/.test(b1) && /허위 구매/.test(b1) && /담당자A/.test(b1), '알약 툴팁에 사유·담당자·시각');
    assert.ok(/bad/.test(b1) || /#b91c1c|#dc2626|var\(--bad\)/.test(b1) || /rvsus-badge|sus/.test(b1), '빨간 알약');
    assert.ok(/정지 해제/.test(ctx._rvSuspendBtn(ctx.STATE.rv[1], 1)) && !/정지 해제/.test(ctx._rvSuspendBtn(ctx.STATE.rv[0], 0)));
    promptAnswer = null; await ctx._rvSuspend(0); assert.equal(calls.length, 0, '취소 = 요청 0');
    promptAnswer = '   '; await ctx._rvSuspend(0); assert.equal(calls.length, 0, '빈 사유 = 요청 0');
    assert.ok(/바로 로그인·참여 신청·구매양식·리뷰 제출이 막힙니다/.test(prompts[0]) && /타계정도 함께 막힙니다/.test(prompts[0]) && /이미 제출한 기록과 입금은 그대로입니다/.test(prompts[0]));
    promptAnswer = ' 허위 구매 의심 '; await ctx._rvSuspend(0);
    assert.deepEqual(calls[0], { u: '/api/trackb/reviewers/status', body: { id: ID_OK, suspend: true, reason: '허위 구매 의심' } });
    calls.length = 0; confirmAnswer = false; await ctx._rvSuspend(1); assert.equal(calls.length, 0, '해제 확인 취소 = 요청 0');
    confirmAnswer = true; await ctx._rvSuspend(1);
    assert.deepEqual(calls[0], { u: '/api/trackb/reviewers/status', body: { id: ID_SUSP, suspend: false } });
  });
  await t('직원 화면 — 상태 칸이 정지를 「활성」으로 찍지 않는다 · 상태 필터에 「정지」 · 서버 준비 전 응답을 그대로 말한다', () => {
    const w = read('frontend/workdesk.html');
    assert.ok(!/r\.status==='inactive'\?'<span class="bd">비활성<\/span>':'<span class="bd g">활성<\/span>'/.test(w), '옛 상태 칸 표현식이 남음');
    assert.ok(/<option value="정지"/.test(w));
    const fn = w.slice(w.indexOf('async function _rvSuspend'));
    assert.ok(/not_ready|r\.error|_wdFail\([^)]*,r\)/.test(fn.slice(0, 2500)));   // 결정 469: 서버 이유는 _wdFail 이 그대로(코드면 쉬운 말) 싣는다
  });
  await t('리뷰어 화면 — 참여(campaign.html)·구매양식·리뷰 제출(search-app.js)·동시진행은 서버 error 를 그대로 보인다(로그인 안내로 안 샌다)', () => {
    const c = read('frontend/campaign.html');
    assert.ok(/_applyReasonText\(j\)/.test(c) && /\(j && j\.error\)/.test(c), '참여 거절 문구 = 서버 error');
    assert.ok(/j\.code === 'REVIEWER_SUSPENDED'/.test(c) && /j\.code === 'REVIEWER_WITHDRAWN'/.test(c), '여러 명의 참여는 정지를 「모집 자체가 닫힘」처럼 한 번만 안내');
    const s = read('frontend/js/search-app.js');
    assert.ok(/if \(!res\.ok\) throw new Error\(res\.error\|\|"제출 실패"\)/.test(s), '구매양식 제출 거절 문구');
    assert.ok(/status === 401 \|\| status === 403\) \{ text = korean \? serverText :/.test(s) && /else if \(korean\) \{ text = serverText;/.test(s), '동시진행 리뷰 거절 문구 = 서버가 한국어로 준 error(정지 403 포함)를 그대로');   // ★ 결정 457 — 거절 문구는 _dualReviewFailure 한 곳이 서버 한국어 error 를 그대로 싣는다(행동은 newKindsDualReview 가 403 정지 문구로 확인)
    for (const f of ['frontend/js/search-app.js', 'frontend/campaign.html', 'frontend/api.js']) {
      assert.ok(!/REVIEWER_SUSPENDED[^\n]{0,80}(로그인|login)/i.test(read(f)), f + ' 가 정지를 로그인 안내로 처리');
    }
  });

  server.close();
  const total = passed + failed.length;
  console.log(`\n${failed.length ? '✗' : '✓'} ${passed}/${total} 통과` + (failed.length ? `\n실패: \n - ${failed.join('\n - ')}` : ''));
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('\n✗ 실패:', e && e.stack || e); process.exit(1); });
