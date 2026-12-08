'use strict';
// 결정 448 — 첫 로그인 묶음 C: 로그인 시도 제한(S1 ㉉) · 가입 제한 사람별(L3) · 이름 NFC(L4) · 정지·탈퇴 로그인 막기(L6 ②) · 010 안내(L9).
// 실행: node --require ./scripts/test-bootstrap.js tests/loginGuard.test.js
// 구성: 실제 리뷰어 라우터를 실제 http 로 띄우고 DB 만 가짜(pool.query 교체). 가짜 이름·번호 · 외부 호출 0.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');

process.env.JWT_SECRET = 'login-guard-test-secret';
// 한도를 작게 — 실제 기본값은 아래 「기본값」 시험에서 따로 확인한다.
process.env.RL_LOGIN_FAIL_IP_MAX = '6';
process.env.RL_LOGIN_FAIL_PAIR_MAX = '3';
process.env.RL_REGISTER_PAIR_MAX = '3';
process.env.RL_REGISTER_IP_CEILING = '12';
delete process.env.REVIEWER_STATUS_BLOCK_MODE;
delete process.env.SAME_PHONE_REGISTER_MODE;

const express = require('express');
const jwt = require('jsonwebtoken');
const pool = require('../src/db/pool');
const rl = require('../src/middleware/rateLimit.middleware');
const reviewerService = require('../src/services/reviewer.service');
const router = require('../src/routes/reviewer.routes');
require('../src/services/reviewerIdentityCards.service').syncOwnerCardsSoon = () => {};   // 가입 뒤 카드 맞추기는 이 시험의 대상이 아니다(DB 접속 시도 방지)

const ROOT = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let passed = 0;
const failed = [];
// LG_KEEP_GOING=1 — 옛 코드에 돌려 어느 갈래가 빨간지 한 번에 본다(기본은 첫 실패에서 멈춘다)
const t = async (name, fn) => {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { if (!process.env.LG_KEEP_GOING) throw e; failed.push(name); console.log('  ✗ ' + name + ' — ' + String(e.message).split('\n')[0].slice(0, 90)); }
};

// ── 가짜 DB ─────────────────────────────────────────────────────────────
const NFC = (s) => s.normalize('NFC');
const NFD = (s) => s.normalize('NFD');
let reviewers = [];              // { id, name, phone, status, sub_accounts }
let queryLog = [];
const p8 = (phone) => String(phone).replace(/\D/g, '').slice(-8);
pool.query = async (sql, params = []) => {
  const s = String(sql);
  queryLog.push({ sql: s, params });
  if (/WHERE phone8 = \$1 AND name = \$2/.test(s)) {
    const rows = reviewers.filter((r) => p8(r.phone) === params[0] && r.name === params[1]);
    return { rows: rows.map((r) => ({ id: r.id, name: r.name, phone: r.phone, status: r.status })) };
  }
  if (/sub_accounts IS NOT NULL/.test(s)) {
    return { rows: reviewers.filter((r) => Array.isArray(r.sub_accounts) && r.sub_accounts.length)
      .map((r) => ({ id: r.id, name: r.name, phone: r.phone, status: r.status, sub_accounts: r.sub_accounts })) };
  }
  if (/SELECT name FROM reviewers WHERE phone8 = \$1/.test(s)) {
    return { rows: reviewers.filter((r) => p8(r.phone) === params[0]).map((r) => ({ name: r.name })) };
  }
  if (/SELECT phone FROM reviewers WHERE name = \$1/.test(s)) {
    return { rows: reviewers.filter((r) => r.name === params[0]).map((r) => ({ phone: r.phone })) };
  }
  if (/SELECT name, phone FROM reviewers WHERE phone8 = \$1/.test(s)) {
    return { rows: reviewers.filter((r) => p8(r.phone) === params[0]).slice(0, 1).map((r) => ({ name: r.name, phone: r.phone })) };
  }
  if (/jsonb_array_elements/.test(s)) return { rows: [] };
  if (/INSERT INTO reviewers/.test(s)) {
    const phone = params[1];
    const hit = reviewers.find((r) => r.phone === phone);
    if (hit) return { rows: [], rowCount: 0 };
    const row = { id: 'id-' + (reviewers.length + 1), name: params[0], phone, status: 'active', sub_accounts: [] };
    reviewers.push(row);
    return { rows: [row], rowCount: 1 };
  }
  if (/SELECT id, name, sub_accounts FROM reviewers WHERE phone = \$1/.test(s)) {
    return { rows: reviewers.filter((r) => r.phone === params[0]).map((r) => ({ id: r.id, name: r.name, sub_accounts: r.sub_accounts })) };
  }
  if (/UPDATE reviewers SET kakao_id/.test(s)) return { rows: [], rowCount: 0 };
  if (/SELECT id, name, phone, phone8 FROM reviewers WHERE name = \$1 AND phone8 = \$2/.test(s)) {
    return { rows: reviewers.filter((r) => r.name === params[0] && p8(r.phone) === params[1]).map((r) => ({ id: r.id, name: r.name, phone: r.phone, phone8: p8(r.phone) })) };
  }
  throw new Error('예상하지 못한 쿼리: ' + s.slice(0, 80));
};

// ── 서버 ────────────────────────────────────────────────────────────────
const app = express();
app.set('trust proxy', 1);
app.use(express.json());
app.use('/api/reviewer', router);
app.use((err, req, res, next) => res.status(500).json({ ok: false, error: 'HANDLER_ERROR ' + (err && err.message) }));
let server, base;
function call(method, url, { ip = '1.1.1.1', body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request(base + url, { method, headers: { 'X-Real-IP': ip, 'Content-Type': 'application/json' } }, (res) => {
      let d = ''; res.on('data', (c) => d += c);
      res.on('end', () => { let j = null; try { j = JSON.parse(d); } catch (_) {} resolve({ status: res.statusCode, j, raw: d, headers: res.headers }); });
    });
    r.on('error', reject); if (body) r.write(JSON.stringify(body)); r.end();
  });
}
const verify = (name, phone8, opts) => call('GET', `/api/reviewer/verify?phone8=${phone8}&name=${encodeURIComponent(name)}`, opts);
const lookup = (phone8, opts) => call('GET', `/api/reviewer/lookup?phone8=${phone8}`, opts);
const register = (name, phone, ip) => call('POST', '/api/reviewer/register', { ip, body: { name, phone, consent: true, kakaoId: 'kk_' + String(phone).slice(-4) } });

const LOGIN_MSG = '로그인 시도가 너무 많아요. 10분 뒤 다시 시도해 주세요.';
const REG_MSG = '등록 요청이 너무 많아요. 1분 뒤 다시 시도해 주세요.';
const SUSPENDED_MSG = '이용이 제한된 계정입니다. 문의는 담당자에게 해 주세요.';
const WITHDRAWN_MSG = '탈퇴한 계정입니다.';

let ipSeq = 10;
const freshIp = () => `20.0.0.${++ipSeq}`;

(async () => {
  server = app.listen(0); await new Promise((r) => server.once('listening', r));
  base = 'http://127.0.0.1:' + server.address().port;

  console.log('\n▶ S1 ㉉ 로그인 시도 제한 — 빗나간 시도만 센다');
  await t('같은 주소·같은 번호로 빗나가면 3번 뒤 4번째는 429 + 쉬운 한국어 문구(ok:false)', async () => {
    reviewers = [{ id: 'r1', name: '김가상', phone: '01011112222', status: 'active', sub_accounts: [] }];
    const ip = freshIp();
    for (let i = 0; i < 3; i++) { const r = await verify('아무개', '11112222', { ip }); assert.equal(r.status, 200); assert.equal(r.j.ok, false); }
    const blocked = await verify('아무개', '11112222', { ip });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.j.ok, false);
    assert.equal(blocked.j.error, LOGIN_MSG);
    assert.equal(blocked.j.code, 'LOGIN_RATE_LIMITED');
    assert.ok(!('_miss' in blocked.j));
  });
  await t('성공한 로그인은 세지 않는다 — 한 주소에서 같은 번호로 20번 로그인해도 막히지 않고 그 뒤 빗나간 시도도 그대로 200', async () => {
    reviewers = [{ id: 'r1', name: '김가상', phone: '01011112222', status: 'active', sub_accounts: [] }];
    const ip = freshIp();
    for (let i = 0; i < 20; i++) { const r = await verify('김가상', '11112222', { ip }); assert.equal(r.status, 200); assert.equal(r.j.ok, true); assert.ok(r.j.reviewerToken); }
    const miss = await verify('아무개', '11112222', { ip });
    assert.equal(miss.status, 200);
    assert.equal(miss.j.ok, false);
  });
  await t('통신사 공유 주소 — 한 사람이 막혀도 같은 주소의 다른 리뷰어는 로그인된다 · 막힌 번호도 다른 주소에서는 된다', async () => {
    reviewers = [
      { id: 'r1', name: '김가상', phone: '01011112222', status: 'active', sub_accounts: [] },
      { id: 'r2', name: '이가상', phone: '01033334444', status: 'active', sub_accounts: [] },
    ];
    const ip = freshIp();
    for (let i = 0; i < 3; i++) await verify('아무개', '11112222', { ip });
    assert.equal((await verify('아무개', '11112222', { ip })).status, 429, '그 번호는 막힘');
    const other = await verify('이가상', '33334444', { ip });
    assert.equal(other.status, 200); assert.equal(other.j.ok, true, '같은 주소의 다른 리뷰어는 통과');
    const elsewhere = await verify('김가상', '11112222', { ip: freshIp() });
    assert.equal(elsewhere.status, 200); assert.equal(elsewhere.j.ok, true, '남이 시도를 퍼부어도 본인은 다른 주소에서 로그인(번호만으로 잠그는 통 없음)');
  });
  await t('번호를 바꿔 가며 찍어 보면 주소별 실패 합계(6)에서 막힌다 — 그 주소의 성공 로그인도 잠시 멈춘다(완화 금지: 번호 돌려막기 차단)', async () => {
    reviewers = [{ id: 'r2', name: '이가상', phone: '01033334444', status: 'active', sub_accounts: [] }];
    const ip = freshIp();
    for (let i = 0; i < 6; i++) { const r = await verify('아무개', '9000000' + i, { ip }); assert.equal(r.status, 200, '실패 ' + (i + 1)); }
    const r7 = await verify('아무개', '90000007', { ip });
    assert.equal(r7.status, 429); assert.equal(r7.j.error, LOGIN_MSG);
    assert.equal((await verify('이가상', '33334444', { ip })).status, 429, '같은 주소는 잠시 멈춤');
    assert.equal((await verify('이가상', '33334444', { ip: freshIp() })).status, 200, '다른 주소는 영향 없음');
  });
  await t('입력 검사에 걸린 요청(이름 빔·8자리 아님)과 정지·탈퇴 안내는 빗나간 시도로 세지 않는다', async () => {
    reviewers = [{ id: 'r3', name: '박정지', phone: '01055556666', status: '정지', sub_accounts: [] }];
    const ip = freshIp();
    for (let i = 0; i < 10; i++) {
      assert.equal((await verify('', '55556666', { ip })).status, 200);
      assert.equal((await verify('박정지', '5555', { ip })).status, 200);
      const s = await verify('박정지', '55556666', { ip });
      assert.equal(s.status, 200); assert.equal(s.j.status, '정지');
    }
    const miss = await verify('아무개', '55556666', { ip });
    assert.equal(miss.status, 200); assert.equal(miss.j.ok, false);
  });
  await t('서버 오류(500)로 끝난 시도는 빗나감으로 세지 않는다', async () => {
    const ip = freshIp();
    const keep = pool.query;
    pool.query = async () => { throw new Error('boom'); };
    const origErr = console.error; console.error = () => {};
    try { for (let i = 0; i < 8; i++) assert.equal((await verify('아무개', '12121212', { ip })).status, 500); } finally { pool.query = keep; console.error = origErr; }
    reviewers = [{ id: 'r1', name: '김가상', phone: '01012121212', status: 'active', sub_accounts: [] }];
    assert.equal((await verify('김가상', '12121212', { ip })).j.ok, true);
  });
  await t('공개 조회(/lookup)도 같은 주소 실패 합계를 쓴다 — 없는 번호 찍기는 막히고, 있는 번호 조회(성공)는 세지 않는다', async () => {
    reviewers = [{ id: 'r1', name: '김가상', phone: '01011112222', status: 'active', sub_accounts: [] }];
    const ip = freshIp();
    for (let i = 0; i < 20; i++) { const r = await lookup('11112222', { ip }); assert.equal(r.status, 200); assert.equal(r.j.ok, true); }
    for (let i = 0; i < 6; i++) { const r = await lookup('8000000' + i, { ip }); assert.equal(r.status, 200); assert.equal(r.j.ok, false); assert.ok(!('_miss' in r.j)); }
    const blocked = await lookup('80000007', { ip });
    assert.equal(blocked.status, 429); assert.equal(blocked.j.error, LOGIN_MSG); assert.equal(blocked.j.ok, false);
    assert.equal((await verify('김가상', '11112222', { ip })).status, 429, 'verify 와 같은 통');
  });
  await t('제한기의 저장소가 오류를 내도 로그인은 막히지 않는다(fail-open)', async () => {
    reviewers = [{ id: 'r1', name: '김가상', phone: '01011112222', status: 'active', sub_accounts: [] }];
    const broken = () => ({ init() {}, increment: async () => { throw new Error('store down'); }, decrement: async () => { throw new Error('store down'); }, resetKey() {} });
    const guard = rl.createLoginAttemptGuard({ ipStore: broken(), pairStore: broken() });
    const a = express(); a.use(express.json());
    a.get('/v', guard, (req, res) => res.json({ ok: true }));
    const s2 = a.listen(0); await new Promise((r) => s2.once('listening', r));
    const origErr = console.error; console.error = () => {};
    try {
      const out = await new Promise((resolve, reject) => http.get(`http://127.0.0.1:${s2.address().port}/v?phone8=11112222`, (res) => {
        let d = ''; res.on('data', (c) => d += c); res.on('end', () => resolve({ status: res.statusCode, d }));
      }).on('error', reject));
      assert.equal(out.status, 200);
    } finally { console.error = origErr; s2.close(); }
  });
  await t('기본 한도 = 주소 실패 30 · 주소+번호 실패 10 · 10분(환경변수로 조절)', async () => {
    const out = require('child_process').execFileSync(process.execPath, ['-e',
      "for (const k of ['RL_LOGIN_FAIL_IP_MAX','RL_LOGIN_FAIL_PAIR_MAX','RL_REGISTER_PAIR_MAX','RL_REGISTER_IP_CEILING']) delete process.env[k];" +
      "const m=require('./src/middleware/rateLimit.middleware');console.log(JSON.stringify(m.LOGIN_LIMITS));"], { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
    const lim = JSON.parse(out.trim().split('\n').pop());
    assert.deepStrictEqual(lim, { ipFailMax: 30, pairFailMax: 10, windowMs: 600000, registerPairMax: 10, registerIpCeiling: 60 });
  });

  console.log('\n▶ L3 가입 제한 — 주소+번호 통 + 넉넉한 주소 상한');
  await t('같은 주소에서 서로 다른 번호 12명은 모두 가입된다(종전: 11번째부터 429) · 13번째만 주소 상한', async () => {
    reviewers = [];
    const ip = freshIp();
    for (let i = 0; i < 12; i++) {
      const r = await register('가입자' + i, '0107000' + String(1000 + i), ip);
      assert.equal(r.status, 200, '가입 ' + (i + 1)); assert.equal(r.j.ok, true);
    }
    const r13 = await register('가입자13', '01070002000', ip);
    assert.equal(r13.status, 429); assert.equal(r13.j.error, REG_MSG); assert.equal(r13.j.ok, false);
  });
  await t('같은 사람이 같은 번호로 연달아 누르면 한도(3) 뒤 429 — 그 사이에도 다른 사람은 가입된다', async () => {
    reviewers = [];
    const ip = freshIp();
    for (let i = 0; i < 3; i++) assert.equal((await register('중복씨', '01080001111', ip)).status, 200);
    const blocked = await register('중복씨', '01080001111', ip);
    assert.equal(blocked.status, 429); assert.equal(blocked.j.error, REG_MSG);
    assert.equal((await register('다른씨', '01080002222', ip)).status, 200);
  });
  await t('가입 두 번 누르기는 여전히 안전 — 같은 이름·번호 재가입은 성공(이미 가입)', async () => {
    reviewers = [];
    const ip = freshIp();
    const a = await register('두번씨', '01090001111', ip);
    const b = await register('두번씨', '01090001111', ip);
    assert.equal(a.j.ok, true); assert.equal(b.j.ok, true); assert.equal(b.j.alreadyRegistered, true);
  });

  console.log('\n▶ L4 이름 글자 조합(NFC) — 서버 한 곳에서');
  await t('자모 분리(NFD)로 넣은 이름도 로그인된다 · 가입된 이름이 NFC 로 저장된다', async () => {
    reviewers = [{ id: 'r1', name: NFC('홍길동'), phone: '01012345678', status: 'active', sub_accounts: [] }];
    const r = await verify(NFD('홍길동'), '12345678', { ip: freshIp() });
    assert.equal(r.j.ok, true); assert.equal(r.j.name, NFC('홍길동'));
    reviewers = [];
    const g = await register(NFD('최가입'), '01077778888', freshIp());
    assert.equal(g.j.ok, true);
    assert.equal(reviewers[0].name, NFC('최가입'), '저장은 NFC');
    assert.equal(reviewers[0].name.length, 3);
  });
  await t('예전에 NFD 로 저장된 이름도 NFC 로 넣으면 로그인된다 · 같은 이름 재가입은 이미 가입', async () => {
    reviewers = [{ id: 'r1', name: NFD('홍길동'), phone: '01012345678', status: 'active', sub_accounts: [] }];
    const r = await verify(NFC('홍길동'), '12345678', { ip: freshIp() });
    assert.equal(r.j.ok, true);
    const again = await register(NFC('홍길동'), '01012345678', freshIp());
    assert.equal(again.j.ok, true); assert.equal(again.j.alreadyRegistered, true);
  });
  await t('타계정 이름도 글자 조합이 달라도 맞는다', async () => {
    reviewers = [{ id: 'r1', name: '김본인', phone: '01012345678', status: 'active', sub_accounts: [{ name: NFD('이가족'), phone: '010-9999-0000' }] }];
    const r = await verify(NFC('이가족'), '99990000', { ip: freshIp() });
    assert.equal(r.j.ok, true); assert.equal(r.j.subAccountLogin, true);
  });
  await t('안내에 나오는 가입된 이름은 NFC · 공개 조회가 돌려주는 이름도 NFC · 가운데 띄어쓰기는 그대로 풀린다(정상 확인 유지)', async () => {
    reviewers = [{ id: 'r1', name: NFD('홍길동'), phone: '01012345678', status: 'active', sub_accounts: [] }];
    const hint = await verify('홍 길동', '12345678', { ip: freshIp() });
    assert.equal(hint.j.ok, false);
    assert.ok(hint.j.error.includes(`'${NFC('홍길동')}'`), hint.j.error);
    assert.ok(!hint.j.error.includes(NFD('홍길동')), 'NFD 글자가 섞이지 않는다');
    const lk = await lookup('12345678', { ip: freshIp() });
    assert.equal(lk.j.name, NFC('홍길동'));
  });

  console.log('\n▶ L6 ② 정지·탈퇴 리뷰어는 로그인에서 막는다');
  await t('정지 = 이름·번호가 맞아도 200 + ok:false + status + 안내 문구 · 로그인표 없음', async () => {
    reviewers = [{ id: 'r1', name: '박정지', phone: '01055556666', status: '정지', sub_accounts: [] }];
    const r = await verify('박정지', '55556666', { ip: freshIp() });
    assert.equal(r.status, 200);
    assert.deepStrictEqual({ ok: r.j.ok, status: r.j.status, code: r.j.code, error: r.j.error },
      { ok: false, status: '정지', code: 'REVIEWER_SUSPENDED', error: SUSPENDED_MSG });
    assert.ok(!r.j.reviewerToken); assert.ok(!('_ownerReviewerId' in r.j));
  });
  await t('탈퇴 = 같은 모양, 문구만 「탈퇴한 계정입니다.」', async () => {
    reviewers = [{ id: 'r1', name: '최탈퇴', phone: '01055557777', status: '탈퇴', sub_accounts: [] }];
    const r = await verify('최탈퇴', '55557777', { ip: freshIp() });
    assert.deepStrictEqual({ ok: r.j.ok, status: r.j.status, code: r.j.code, error: r.j.error },
      { ok: false, status: '탈퇴', code: 'REVIEWER_WITHDRAWN', error: WITHDRAWN_MSG });
    assert.ok(!r.j.reviewerToken);
  });
  await t('정상(active·빈 값·없음)과 inactive 는 종전대로 로그인된다 — 막는 값은 정확히 「정지」「탈퇴」뿐', async () => {
    for (const st of ['active', '', null, undefined, 'inactive', ' 정지됨 ', 'suspended']) {
      reviewers = [{ id: 'r1', name: '정상씨', phone: '01055558888', status: st, sub_accounts: [] }];
      const r = await verify('정상씨', '55558888', { ip: freshIp() });
      assert.equal(r.j.ok, true, '상태 ' + JSON.stringify(st));
      assert.ok(r.j.reviewerToken);
    }
  });
  await t('타계정으로 로그인해도 소유자가 정지·탈퇴면 막는다', async () => {
    reviewers = [{ id: 'r1', name: '김본인', phone: '01012345678', status: '정지', sub_accounts: [{ name: '이가족', phone: '010-9999-0000' }] }];
    const r = await verify('이가족', '99990000', { ip: freshIp() });
    assert.equal(r.j.ok, false); assert.equal(r.j.status, '정지'); assert.equal(r.j.error, SUSPENDED_MSG);
  });
  await t('상태 값의 글자 조합·앞뒤 공백이 달라도 막는다(NFD 정지 · " 탈퇴 ")', async () => {
    reviewers = [{ id: 'r1', name: '박정지', phone: '01055556666', status: NFD('정지'), sub_accounts: [] }];
    assert.equal((await verify('박정지', '55556666', { ip: freshIp() })).j.status, '정지');
    reviewers = [{ id: 'r1', name: '박정지', phone: '01055556666', status: ' 탈퇴 ', sub_accounts: [] }];
    assert.equal((await verify('박정지', '55556666', { ip: freshIp() })).j.status, '탈퇴');
  });
  await t('비상 스위치 REVIEWER_STATUS_BLOCK_MODE=off — 막지 않는다(종전 동작)', async () => {
    reviewers = [{ id: 'r1', name: '박정지', phone: '01055556666', status: '정지', sub_accounts: [] }];
    process.env.REVIEWER_STATUS_BLOCK_MODE = 'off';
    try { assert.equal((await verify('박정지', '55556666', { ip: freshIp() })).j.ok, true); }
    finally { delete process.env.REVIEWER_STATUS_BLOCK_MODE; }
  });
  await t('관리자 「홈 열기」 교환(/home-session)은 정지 리뷰어에게도 그대로 열린다 — 직원 안내용(문서화된 예외)', async () => {
    reviewers = [{ id: 'r1', name: '박정지', phone: '01055556666', status: '정지', sub_accounts: [] }];
    const ticket = jwt.sign({ scope: 'reviewer_home_admin', name: '박정지', phone8: '55556666' }, process.env.JWT_SECRET, { issuer: 'review-web-system', expiresIn: '5m' });
    const r = await call('POST', '/api/reviewer/home-session', { body: { ticket } });
    assert.equal(r.status, 200); assert.equal(r.j.ok, true); assert.ok(r.j.reviewerToken);
  });

  console.log('\n▶ 화면 — 서버 문구를 그대로 보인다 · 죽은 안내를 살린다 · 010 안내 · ?v=');
  const searchApp = read('frontend/js/search-app.js');
  const searchHtml = read('frontend/search.html');
  const home = read('frontend/index.html');
  const camp = read('frontend/campaign.html');
  await t('제출 화면: 정지·탈퇴 안내는 서버가 준 문구(data.error)를 먼저 쓰고, 없을 때만 같은 한국어 대체 문구', () => {
    const m = /if \(data\.status === "정지" \|\| data\.status === "탈퇴"\) \{([\s\S]*?)\n    \}/.exec(searchApp);
    assert.ok(m, '정지·탈퇴 분기');
    assert.ok(/_showLoginBlocked\(\s*data\.error\s*\|\|/.test(m[1]), 'data.error 우선: ' + m[1]);
    assert.ok(m[1].includes(SUSPENDED_MSG) && m[1].includes(WITHDRAWN_MSG), '대체 문구가 서버와 같다');
    assert.ok(searchApp.includes('_hideLoginBlocked()'), '다시 시도 때 지움');
  });
  await t('홈·공고 창은 서버 error 를 그대로 보인다(문구 사본 없음) · 429 도 같은 길', () => {
    assert.ok(/_loginMsg\(json\.error \|\|/.test(home), '홈 doLogin');   // 결정 446: 실패 안내는 칸 아래 문장(_loginMsg) — 옛 패턴(showToast)은 결정 470 이 걷은 옛 신청칸에서만 맞고 있었다(검사 의미: 홈 로그인이 서버 문구를 그대로 보인다)
    assert.ok(/const msg = j && j\.error \? j\.error :|_liMsg\(j && j\.error \? j\.error :/.test(camp), '공고 doVerify');   // 결정 446 이 실패 안내를 창 안 문장으로 옮긴 뒤의 모양도 같은 뜻(서버 error 그대로)
    assert.ok(!home.includes('이용이 제한된 계정입니다') && !camp.includes('이용이 제한된 계정입니다'), '문구는 서버 한 곳');
  });
  await t('가입 화면: 전화번호 칸 가까이에 「010 번호만 가입할 수 있어요」 한 줄(작은 안내 글씨)', () => {
    const reg = /id="registerPanel"[\s\S]*?<div id="regErrInline"/.exec(searchHtml) || /id="registerPanel"[\s\S]*?카카오톡 아이디/.exec(searchHtml);
    assert.ok(reg, '가입 패널');
    const phoneBlock = /regPhone2Inline[\s\S]{0,700}/.exec(reg[0]);
    assert.ok(phoneBlock && phoneBlock[0].includes('010 번호만 가입할 수 있어요'), '전화번호 칸 바로 아래');
    assert.ok(/font-size:\.72rem;color:var\(--t3\)[^>]*>010 번호만 가입할 수 있어요/.test(searchHtml), '카카오 안내와 같은 작은 안내 글씨');
  });
  await t('search-app.js 를 새로 받게 ?v= 를 올렸다(login-guard)', () => {
    const v = /js\/search-app\.js\?v=(\d{8})-([\w-]+)/.exec(searchHtml);
    assert.ok(v && v[1] >= '20261201', v && v[0]);   // ★ 결정 456 — 뒤 이름표(login-…)는 고정하지 않는다(후속 변경이 ?v= 를 다시 올려도 이 검사 뜻 「그날 이후 판」은 그대로)
  });

  server.close();
  if (failed.length) { console.log(`\n❌ loginGuard: ${passed} passed · ${failed.length} failed`); process.exit(1); }
  console.log(`\n✅ loginGuard: ${passed} cases passed`);
  process.exit(0);
})().catch((err) => { console.error('❌ ' + (err.stack || err.message)); process.exit(1); });
