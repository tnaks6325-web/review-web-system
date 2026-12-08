'use strict';
// 결정 450 「리뷰 보강」 — 정지 확인은 「열쇠가 있을 때만」이 아니라 **그 입구가 실제로 믿고 일하는 신원**으로 한다.
//   ① POST /api/diag/image-upload — 구매캡처 세션(주문 소유자)으로 올리는 요청은 리뷰어 열쇠(x-reviewer-token)가 없다
//      (frontend/index.html 의 「빠진 캡처 올리기」도 세션 값만 보낸다) → 세션이 가리키는 주문의 소유자를 본다.
//   ② POST /api/submit/order — 홀드 열쇠(신청번호+홀드토큰)만으로도 받는다 → 홀드가 가리키는 신청의 소유자를 본다.
// 실행: node --require ./scripts/test-bootstrap.js tests/reviewerSuspendOwner.test.js   (RS_KEEP_GOING=1 → 끝까지)
// 구성: 실제 라우터를 실제 http 로 띄우고 DB 만 가짜(상태 조회·캡처 세션 조회·홀드 조회만 대답, 그 밖은 새어 나감으로 기록 + 던짐).
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');

process.env.JWT_SECRET = 'reviewer-suspend-owner-test-secret';
delete process.env.REVIEWER_STATUS_BLOCK_MODE;

const express = require('express');
const jwt = require('jsonwebtoken');
const pool = require('../src/db/pool');
const { issueReviewerSession } = require('../src/services/reviewerSession.service');
const { _hash } = require('../src/services/purchaseSubmissionSession.service');

const ROOT = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let passed = 0;
const failed = [];
const t = async (name, fn) => {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) {
    if (!process.env.RS_KEEP_GOING) throw e;
    failed.push(name); console.log('  ✗ ' + name + ' — ' + String(e.message).split('\n')[0].slice(0, 110));
  }
};

const SUSPENDED_MSG = '이용이 제한된 계정입니다. 문의는 담당자에게 해 주세요.';
const ID_SUSP = '11111111-1111-4111-8111-111111111111';
const ID_OK = '22222222-2222-4222-8222-222222222222';
const UUID_ORDER = '55555555-5555-4555-8555-555555555555';
const CAP_ID = '66666666-6666-4666-8666-666666666666';
const CAP_TOKEN = 'capture-token-xyz';
const p8 = (phone) => String(phone).replace(/\D/g, '').slice(-8);

// ── 가짜 DB ─────────────────────────────────────────────────────────────
let reviewers = [];
let leaks = [];
let failStatusLookup = false;
let capOwner = ID_SUSP;       // 캡처 세션이 가리키는 주문의 소유자(null = 소유자 모름)
let capPhone = '';            // 그 주문의 전화번호(소유자 칸이 빈 옛 주문은 이 번호로 본다)
let capDone = true;           // 이미 연결된 캡처(= 통과해도 Drive 에 안 간다)
let holdRow = null;           // _authoritativeHold 가 읽는 신청 행
const mkReviewers = () => [
  { id: ID_SUSP, phone: '01011112222', status: '정지', sub_accounts: [{ name: '정지타계정', phone: '01033334444' }] },
  { id: ID_OK, phone: '01055556666', status: 'active', sub_accounts: [] },
];
pool.query = async (sql, params = []) => {
  const s = String(sql);
  if (/^\s*SELECT status FROM reviewers/i.test(s)) {
    if (failStatusLookup) throw Object.assign(new Error('connection terminated'), { code: '57P01' });
    if (/WHERE id = \$1/.test(s)) return { rows: reviewers.filter((r) => r.id === params[0]).map((r) => ({ status: r.status })) };
    if (/jsonb_array_elements/.test(s)) return { rows: reviewers.filter((r) => (r.sub_accounts || []).some((x) => p8(x.phone) === params[0])).map((r) => ({ status: r.status })) };
    if (/phone8 = \$1/.test(s)) return { rows: reviewers.filter((r) => p8(r.phone) === params[0]).map((r) => ({ status: r.status })) };
  }
  if (/FROM purchase_submission_sessions ps\s+JOIN order_submissions os/i.test(s) && /ps\.token_hash = \$3/.test(s) && !/FOR UPDATE/.test(s)) {
    if (params[0] !== CAP_ID || params[1] !== UUID_ORDER || params[2] !== _hash(CAP_TOKEN)) return { rows: [] };
    return { rows: [{
      id: CAP_ID, status: 'prepared', captureSheetId: 'sheet-1', captureTabName: '탭1', sessionFileId: '',
      orderSubmissionId: UUID_ORDER, orderFileId: capDone ? 'file-1' : '', orderFileId2: '', orderSource: 'order_submit',
      ownerReviewerId: capOwner, orderPhone: capPhone,
    }] };
  }
  if (/FROM campaign_applications ca\s+LEFT JOIN recruit_campaigns rc/i.test(s) && holdRow) {
    if (params[0] === holdRow.id && params[2] === 'hold-token-1') return { rows: [holdRow.row] };
    return { rows: [] };
  }
  leaks.push(s.replace(/\s+/g, ' ').slice(0, 90));
  throw new Error('LEAK ' + s.slice(0, 60));
};

// ── 서버 ─────────────────────────────────────────────────────────────────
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
app.use((err, req, res, next) => res.status(500).json({ ok: false, error: 'HANDLER_ERROR ' + (err && err.message) }));
let server, base;
let ipSeq = 100;
function call(method, url, { token, body, bearer } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { 'X-Real-IP': '31.0.0.' + (++ipSeq % 250), 'Content-Type': 'application/json' };
    if (token) headers['X-Reviewer-Token'] = token;
    if (bearer) headers.Authorization = 'Bearer ' + bearer;
    const r = http.request(base + url, { method, headers }, (res) => {
      let d = ''; res.on('data', (c) => d += c);
      res.on('end', () => { let j = null; try { j = JSON.parse(d); } catch (_) {} resolve({ status: res.statusCode, j, raw: d }); });
    });
    r.on('error', reject); if (body) r.write(JSON.stringify(body)); r.end();
  });
}
const tokenFor = (id, name, phone) => issueReviewerSession({ ownerReviewerId: id, loginName: name, loginPhone8: p8(phone), loginKind: 'self' });
const T_OK = () => tokenFor(ID_OK, '정상인', '01055556666');
const isSuspendedBody = (r) => r.status === 403 && r.j && r.j.code === 'REVIEWER_SUSPENDED' && r.j.error === SUSPENDED_MSG;
const notSuspended = (r) => !(r.j && /^REVIEWER_(SUSPENDED|WITHDRAWN)$/.test(r.j.code));

const capBody = () => ({ imageBase64: 'AAAA', mimeType: 'image/png', fileName: 'a.png', orderSubmissionId: UUID_ORDER, captureSessionId: CAP_ID, captureSessionToken: CAP_TOKEN });
const holdBody = (extra = {}) => ({ campaignId: 'camp-1', campaignApplicationId: '7', holdToken: 'hold-token-1', sheetId: 'ignored', tabName: 'ignored', ...extra });
const mkHold = (over = {}) => ({ id: 7, row: {
  phone8: '11112222', option_key: 'opt', owner_phone8: '11112222', owner_reviewer_id: ID_SUSP, blog_url: null, status: 'applied',
  order_submission_id: null, late_order_id: null, applied_at: new Date().toISOString(), purchase_qty: null, qty_tier_amount: null,
  qna_slot_id: null, booking_slot_id: null, receipt_pool_id: null, unit_kind: 'option', product_name: 'P', sub_alive: false, late_alive: false,
  sub_mirror_status: null, late_mirror_status: null, dual_campaign_probe: null, ...over } });

(async () => {
  server = app.listen(0); await new Promise((r) => server.once('listening', r));
  base = 'http://127.0.0.1:' + server.address().port;
  const reset = () => { reviewers = mkReviewers(); leaks = []; failStatusLookup = false; capOwner = ID_SUSP; capPhone = ''; capDone = true; holdRow = null; delete process.env.REVIEWER_STATUS_BLOCK_MODE; };

  console.log('\n▶ 1. /api/diag/image-upload — 열쇠(x-reviewer-token) 없이 구매캡처 세션만 들고 와도 주문 소유자가 정지면 막힌다');
  await t('정지 소유자 · 열쇠 없음 · 유효한 캡처 세션 → 403 REVIEWER_SUSPENDED + 한 문구 · 뒤 로직(쿼리) 0', async () => {
    reset();
    const r = await call('POST', '/api/diag/image-upload', { body: capBody() });
    assert.ok(isSuspendedBody(r), `막히지 않음: ${r.status} ${r.raw.slice(0, 140)}`);
    assert.deepEqual(leaks, [], '문 앞에서 끝나지 않음: ' + leaks.join(' | '));
  });
  await t('정지 소유자 · 열쇠는 **다른 정상 리뷰어** 것 → 막힌다(주문 주인이 일하는 신원이다)', async () => {
    reset();
    const r = await call('POST', '/api/diag/image-upload', { token: T_OK(), body: capBody() });
    assert.ok(isSuspendedBody(r), `막히지 않음: ${r.status} ${r.raw.slice(0, 140)}`);
  });
  await t('정지 소유자 · 아직 안 올린 캡처(업로드 시작 단계로 못 간다) → 막힌다 · 점유(업로드 중 표시) 쿼리 0', async () => {
    reset(); capDone = false;
    const r = await call('POST', '/api/diag/image-upload', { body: capBody() });
    assert.ok(isSuspendedBody(r), `막히지 않음: ${r.status} ${r.raw.slice(0, 140)}`);
    assert.deepEqual(leaks, [], '업로드 점유까지 갔다: ' + leaks.join(' | '));
  });
  await t('정상 소유자 · 열쇠 없음 → 정지 거절이 아니다(기존 「빠진 캡처 올리기」 길 그대로)', async () => {
    reset(); capOwner = ID_OK;
    const r = await call('POST', '/api/diag/image-upload', { body: capBody() });
    assert.ok(notSuspended(r), '정상 소유자가 막힘: ' + r.raw.slice(0, 140));
    assert.equal(r.status, 200); assert.equal(r.j.ok, true); assert.equal(r.j.alreadyCompleted, true);
  });
  await t('소유자 칸이 빈 주문(운영 최근 30일 약 12%) → 주문 전화번호의 리뷰어가 정지면 막힌다', async () => {
    reset(); capOwner = null; capPhone = '010-1111-2222';
    const r = await call('POST', '/api/diag/image-upload', { body: capBody() });
    assert.ok(isSuspendedBody(r), `막히지 않음: ${r.status} ${r.raw.slice(0, 140)}`);
  });
  await t('소유자 칸이 빈 주문 · 주문 번호가 정지 리뷰어의 타계정 번호 → 막힌다(본계정 정지 = 타계정도)', async () => {
    reset(); capOwner = null; capPhone = '01033334444';
    const r = await call('POST', '/api/diag/image-upload', { body: capBody() });
    assert.ok(isSuspendedBody(r), `막히지 않음: ${r.status} ${r.raw.slice(0, 140)}`);
  });
  await t('소유자 칸이 빈 주문 · 주문 번호가 정상 리뷰어 → 통과', async () => {
    reset(); capOwner = null; capPhone = '01055556666';
    const r = await call('POST', '/api/diag/image-upload', { body: capBody() });
    assert.ok(notSuspended(r)); assert.equal(r.status, 200);
  });
  await t('소유자도 번호도 모르는 주문 → 막지 않는다(값 없음 = 통과)', async () => {
    reset(); capOwner = null; capPhone = '';
    const r = await call('POST', '/api/diag/image-upload', { body: capBody() });
    assert.ok(notSuspended(r)); assert.equal(r.status, 200);
  });
  await t('상태 조회가 오류 → 통과(fail-open · 결정 450 그대로)', async () => {
    reset(); failStatusLookup = true;
    const r = await call('POST', '/api/diag/image-upload', { body: capBody() });
    assert.ok(notSuspended(r)); assert.equal(r.status, 200);
  });
  await t('비상 스위치 REVIEWER_STATUS_BLOCK_MODE=off → 이 길도 같이 꺼진다(한 스위치)', async () => {
    reset(); process.env.REVIEWER_STATUS_BLOCK_MODE = 'off';
    const r = await call('POST', '/api/diag/image-upload', { body: capBody() });
    assert.ok(notSuspended(r)); assert.equal(r.status, 200);
  });
  await t('틀린 캡처 세션 열쇠 → 기존 거절(capture_session_invalid) 그대로 — 정지 여부를 새로 알려주지 않는다', async () => {
    reset();
    const r = await call('POST', '/api/diag/image-upload', { body: { ...capBody(), captureSessionToken: 'wrong' } });
    assert.equal(r.status, 403); assert.equal(r.j.code, 'capture_session_invalid');
  });
  await t('직원(검증된 직원 JWT · 열쇠 없음)의 대행 업로드 → 정지 소유자 주문이어도 막지 않는다(결정 450 「직원 대행은 해당 없음」)', async () => {
    reset();
    const staff = jwt.sign({ id: 1, username: 'staff1', role: 'staff' }, process.env.JWT_SECRET);
    const r = await call('POST', '/api/diag/image-upload', { bearer: staff, body: capBody() });
    assert.ok(notSuspended(r), '직원 대행이 막힘: ' + r.raw.slice(0, 140)); assert.equal(r.status, 200);
  });
  await t('직원 표처럼 보이지만 검증 못 한 값(서명 틀림) → 직원 예외 없음 → 막힌다', async () => {
    reset();
    const forged = jwt.sign({ id: 1, username: 'staff1', role: 'staff' }, 'other-secret');
    const r = await call('POST', '/api/diag/image-upload', { bearer: forged, body: capBody() });
    assert.ok(isSuspendedBody(r), `막히지 않음: ${r.status} ${r.raw.slice(0, 140)}`);
  });
  await t('리뷰어 참여용 JWT(via=reviewer_campaign)는 직원이 아니다 → 직원 예외 없음 → 막힌다', async () => {
    reset();
    const camp = jwt.sign({ id: 1, username: 'x', role: 'staff', via: 'reviewer_campaign' }, process.env.JWT_SECRET);
    const r = await call('POST', '/api/diag/image-upload', { bearer: camp, body: capBody() });
    assert.ok(isSuspendedBody(r), `막히지 않음: ${r.status} ${r.raw.slice(0, 140)}`);
  });

  console.log('\n▶ 2. /api/submit/order — 홀드 열쇠(신청번호+홀드토큰)만으로 와도 신청의 소유자가 정지면 막힌다(열쇠 없음 · 본문 번호 없음)');
  const orderBody = (extra) => ({ ...holdBody(), recipient: 'x', address: 'y', ...extra });
  await t('정지 소유자 홀드 · 열쇠 없음 · loginPhone8 없음 → 403 REVIEWER_SUSPENDED · 홀드 조회 뒤 다른 쿼리 0', async () => {
    reset(); holdRow = mkHold();
    const r = await call('POST', '/api/submit/order', { body: orderBody() });
    assert.ok(isSuspendedBody(r), `막히지 않음: ${r.status} ${r.raw.slice(0, 140)}`);
    assert.deepEqual(leaks, [], '문 앞에서 끝나지 않음: ' + leaks.join(' | '));
  });
  await t('정지 소유자 홀드 · 열쇠는 다른 정상 리뷰어 것 · loginPhone8 도 정상인 번호 → 막힌다', async () => {
    reset(); holdRow = mkHold();
    const r = await call('POST', '/api/submit/order', { token: T_OK(), body: orderBody({ loginPhone8: '55556666' }) });
    assert.ok(isSuspendedBody(r), `막히지 않음: ${r.status} ${r.raw.slice(0, 140)}`);
  });
  await t('타계정 홀드(명의 = 타계정 번호 · 소유자 = 정지 본계정 · 소유자 id 칸은 비어 있음) → 소유자 번호로 막힌다', async () => {
    reset(); holdRow = mkHold({ phone8: '33334444', owner_phone8: '11112222', owner_reviewer_id: null });
    const r = await call('POST', '/api/submit/order', { body: orderBody() });
    assert.ok(isSuspendedBody(r), `막히지 않음: ${r.status} ${r.raw.slice(0, 140)}`);
  });
  await t('소유자 칸이 둘 다 비고 명의 번호만 있는 옛 홀드 → 명의 번호로 막힌다', async () => {
    reset(); holdRow = mkHold({ owner_phone8: null, owner_reviewer_id: null });
    const r = await call('POST', '/api/submit/order', { body: orderBody() });
    assert.ok(isSuspendedBody(r), `막히지 않음: ${r.status} ${r.raw.slice(0, 140)}`);
  });
  await t('정상 소유자 홀드 → 정지 거절이 아니다', async () => {
    reset(); holdRow = mkHold({ phone8: '55556666', owner_phone8: '55556666', owner_reviewer_id: ID_OK });
    const r = await call('POST', '/api/submit/order', { token: T_OK(), body: orderBody({ loginPhone8: '55556666' }) });
    assert.ok(notSuspended(r), '정상 리뷰어가 막힘: ' + r.raw.slice(0, 140));
  });
  await t('홀드 열쇠가 틀리면(홀드 미확인) 이 확인으로 정지 여부를 새로 알려주지 않는다 · 본문 번호가 정지자면 종전처럼 막힌다', async () => {
    reset(); holdRow = mkHold();
    const r1 = await call('POST', '/api/submit/order', { body: orderBody({ holdToken: 'wrong' }) });
    assert.ok(notSuspended(r1), '틀린 홀드 열쇠로 정지 여부가 새어 나감: ' + r1.raw.slice(0, 140));
    const r2 = await call('POST', '/api/submit/order', { body: orderBody({ holdToken: 'wrong', loginPhone8: '11112222' }) });
    assert.ok(isSuspendedBody(r2));
  });
  await t('홀드 조회 자체가 실패 → 통과(fail-open) — 홀드 서버확정이 원래 fail-open 이다', async () => {
    reset(); holdRow = { id: 7, row: null };
    const r = await call('POST', '/api/submit/order', { body: orderBody() });
    assert.ok(notSuspended(r));
  });
  await t('상태 조회 오류 → 통과(fail-open)', async () => {
    reset(); holdRow = mkHold(); failStatusLookup = true;
    const r = await call('POST', '/api/submit/order', { body: orderBody() });
    assert.ok(notSuspended(r));
  });
  await t('이미 접수된 홀드(멱등 재전송) 도 정지 소유자면 새 캡처 세션을 발급하지 않고 막힌다', async () => {
    reset(); holdRow = mkHold({ status: 'submitted', order_submission_id: UUID_ORDER, sub_alive: true });
    const r = await call('POST', '/api/submit/order', { body: orderBody() });
    assert.ok(isSuspendedBody(r), `막히지 않음: ${r.status} ${r.raw.slice(0, 140)}`);
    assert.deepEqual(leaks, [], '캡처 세션 발급까지 갔다: ' + leaks.join(' | '));
  });

  console.log('\n▶ 3. 감사 — 열쇠가 필수인 입구(나머지 16곳)는 열쇠 없이 「다른 자격」으로 들어올 길이 없다(401 · 쿼리 0)');
  const NEED_KEY = [
    ['submit/review', '/api/submit/review', { sheetId: 's', tabName: 't', rowIndex: 5, submitCol: 'F', value: 'x' }],
    ['submit/qna', '/api/submit/qna', { campaignId: 'camp-1', campaignApplicationId: '7', holdToken: 'hold-token-1' }],
    ['submit/booking', '/api/submit/booking', { campaignId: 'camp-1', campaignApplicationId: '7', holdToken: 'hold-token-1' }],
    ['submit/receipt', '/api/submit/receipt', { campaignId: 'camp-1', campaignApplicationId: '7', holdToken: 'hold-token-1' }],
    ['diag/review-upload', '/api/diag/review-upload', { sheetId: 's', tabName: 't', files: [{ base64: 'AAAA', mimeType: 'image/png' }] }],
    ['diag/dual/extract', '/api/diag/dual/extract', { imageBase64: 'AAAA' }],
    ['diag/dual/artifacts', '/api/diag/dual/artifacts', { campaignApplicationId: 7, campaignHoldToken: 'hold-token-1' }],
    ['diag/dual/approve', '/api/diag/dual/approve', { campaignApplicationId: 7, campaignHoldToken: 'hold-token-1' }],
    ['diag/dual/review-stage', '/api/diag/dual/review-stage', { orderSubmissionId: UUID_ORDER }],
    ['diag/dual/review-complete', '/api/diag/dual/review-complete', { orderSubmissionId: UUID_ORDER, uploadTokens: ['a'] }],
    ['purchase-captures supplements', `/api/reviewer/purchase-captures/${UUID_ORDER}/supplements`, { channel: 'naver' }],
    ['purchase-captures check-requests', `/api/reviewer/purchase-captures/${UUID_ORDER}/check-requests`, { channel: 'naver' }],
    ['order-identity-context', '/api/reviewer/order-identity-context', { campaignId: 'camp-1' }],
    ['order-identity-match', '/api/reviewer/order-identity-match', { imageBase64: 'AAAA' }],
    ['order-identity-match/manual-confirm', '/api/reviewer/order-identity-match/manual-confirm', { campaignId: 'camp-1' }],
    ['submit/order (동시진행 묶음)', '/api/submit/order', { campaignApplicationId: '7', campaignHoldToken: 'hold-token-1', purchases: { naver: {}, coupang: {} } }],
  ];
  for (const [name, url, body] of NEED_KEY) {
    await t(`${name} — 열쇠 없이 홀드·세션 값만 보내면 정지 확인 이전에 인증에서 끝난다(401/409 · 2xx 아님 · 쿼리 0)`, async () => {
      reset(); holdRow = mkHold();
      const r = await call('POST', url, { body });
      assert.ok(r.status === 401 || r.status === 409, `열쇠 없이 통과 가능: ${r.status} ${r.raw.slice(0, 120)}`);
      assert.deepEqual(leaks, [], '인증 전에 DB 로 샌 쿼리: ' + leaks.join(' | '));
    });
  }

  console.log('\n▶ 4. 정적 — 새 확인도 같은 한 도우미(문구·판정 사본 0) · 입구 목록 문서화');
  await t('diag.routes / submit.routes 는 상태 문구·코드를 직접 쓰지 않는다(도우미 한 곳)', async () => {
    for (const f of ['server/src/routes/diag.routes.js', 'server/src/routes/submit.routes.js']) {
      const src = read(f);
      assert.ok(!/REVIEWER_SUSPENDED|이용이 제한된 계정/.test(src), f + ' 가 정지 문구·코드를 직접 가짐');
    }
  });
  await t('image-upload 는 세션 검증(inspectForUpload) 뒤 · 업로드 점유(markUploading) 앞에서 주문 소유자를 확인한다', async () => {
    const src = read('server/src/routes/diag.routes.js');
    const seg = src.slice(src.indexOf("router.post('/image-upload'"), src.indexOf("router.post('/review-precheck'"));
    const iInspect = seg.indexOf('purchaseSessions.inspectForUpload');
    const iOwner = seg.indexOf('uploadCtx.ownerReviewerId');
    const iMark = seg.indexOf('purchaseSessions.markUploading');
    assert.ok(iInspect > 0 && iOwner > iInspect && iMark > iOwner, `순서 어긋남 inspect=${iInspect} owner=${iOwner} mark=${iMark}`);
  });
  await t('결정 450 문서에 입구별 판정(리뷰 보강)이 18곳 모두 적혀 있다', async () => {
    const doc = fs.readdirSync(path.join(ROOT, 'docs/decisions')).find((f) => f.startsWith('450-'));
    const body = read('docs/decisions/' + doc);
    const i = body.indexOf('리뷰 보강');
    assert.ok(i > 0, '「리뷰 보강」 문단 없음');
    const sec = body.slice(i);
    for (const k of ['campaign/:id/apply', 'submit/order', 'submit/review', 'qna,booking,receipt', 'diag/review-upload', 'diag/image-upload', 'diag/dual', 'supplements', 'check-requests', 'order-identity']) {
      assert.ok(sec.includes(k), '판정표에 ' + k + ' 없음');
    }
  });

  if (failed.length) { console.log(`\n✗ ${failed.length}건 실패 / ${passed} 통과`); failed.forEach((n) => console.log('  - ' + n)); process.exitCode = 1; }
  else console.log(`\n✓ ${passed}/${passed} 통과`);
  server.close();
  setTimeout(() => process.exit(process.exitCode || 0), 100).unref();
})().catch((e) => { console.error(e); process.exit(1); });
