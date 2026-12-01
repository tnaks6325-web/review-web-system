'use strict';
// 결정 447 리뷰 보강(P1)·결정 181 — 왜 홈이 다른 리뷰어(B)의 열쇠를 A 의 요청에 실으면 안 되는가를 서버 쪽에서 못 박는 시험.
// REVIEWER_CAPTURE_IDENTITY_ENABLED=true 이면 POST /api/reviewer/profile 은 본문의 이름·번호(A)를 무시하고 **열쇠 주인(B)** 으로 읽고 쓴다
// (bindProfileOwnerWhenEnabled). 그래서 클라이언트(홈)가 A 의 요청에 B 의 열쇠를 실으면 A 화면에 B 의 정보가 뜨고 A 가 고친 값이 B 에 저장된다.
// 이 동작은 정상(열쇠가 곧 신원)이므로 서버는 바꾸지 않는다 — 고치는 곳은 클라이언트(frontend/index.html _homeBindAuthHeaders).
// 실행: cd server && nice -n 10 node --test tests/profileOwnerBindsToTokenOwner.test.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');

process.env.JWT_SECRET = 'profile-owner-bind-test-secret';
process.env.REVIEWER_CAPTURE_IDENTITY_ENABLED = 'true';

const express = require('express');
const pool = require('../src/db/pool');
const router = require('../src/routes/reviewer.routes');
const { issueReviewerSession } = require('../src/services/reviewerSession.service');

const B = { id: '22222222-2222-4222-8222-222222222222', name: '이타계', phone8: '11112222' };
const A = { id: '11111111-1111-4111-8111-111111111111', name: '김예시', phone8: '00000000' };
const queries = [];
pool.query = async (sql, params = []) => {
  const s = String(sql);
  queries.push({ s, params });
  if (/SELECT phone8 FROM reviewers WHERE id = \$1/.test(s)) return { rows: params[0] === B.id ? [{ phone8: B.phone8 }] : [] };
  if (/FROM reviewers WHERE id = \$1 LIMIT 1/.test(s)) return { rows: params[0] === B.id ? [{ name: B.name, phone: '010-1111-2222', address: 'B-주소', subAccounts: [] }] : [] };
  if (/FROM reviewers WHERE phone8 = \$1 LIMIT 1/.test(s)) return { rows: params[0] === A.phone8 ? [{ name: A.name, phone: '010-0000-0000', address: 'A-주소', subAccounts: [] }] : [] };
  return { rows: [], rowCount: 0 };
};

const app = express();
app.use(express.json());
app.use('/api/reviewer', router);
app.use((err, req, res, next) => res.status(500).json({ ok: false, error: String(err && err.message) }));
let server, base;
const post = (headers, body) => new Promise((resolve, reject) => {
  const r = http.request(base + '/api/reviewer/profile', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } }, (res) => {
    let d = ''; res.on('data', (c) => d += c); res.on('end', () => resolve({ status: res.statusCode, j: JSON.parse(d) }));
  });
  r.on('error', reject); r.write(JSON.stringify(body)); r.end();
});

test.before(async () => { server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = 'http://127.0.0.1:' + server.address().port; });
test.after(() => server.close());

test('B 의 열쇠 + 본문은 A → 서버는 B 로 읽는다(그래서 클라이언트가 A 요청에 B 열쇠를 실으면 안 된다)', async () => {
  const tokenB = issueReviewerSession({ ownerReviewerId: B.id, loginName: B.name, loginPhone8: B.phone8, loginKind: 'self' });
  queries.length = 0;
  const r = await post({ 'X-Reviewer-Token': tokenB }, { action: 'get', name: A.name, phone8: A.phone8 });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.j.profile && r.j.profile.name, B.name, 'A 를 적었는데 B 의 정보가 돌아온다 — 열쇠가 신원');
  assert.ok(queries.some((q) => q.params[0] === B.id), 'B 의 id 로 조회');
  assert.ok(!queries.some((q) => q.params[0] === A.phone8), 'A 의 번호로는 조회하지 않았다');
});

test('열쇠가 없으면 401(REVIEWER_AUTH_REQUIRED) · 만료/위조면 401(REVIEWER_AUTH_INVALID) — 홈의 「한 번 갱신 후 다시」가 받는 코드', async () => {
  const none = await post({}, { action: 'get', name: A.name, phone8: A.phone8 });
  assert.strictEqual(none.status, 401);
  assert.strictEqual(none.j.code, 'REVIEWER_AUTH_REQUIRED');
  const bad = await post({ 'X-Reviewer-Token': 'h.bad.sig' }, { action: 'get', name: A.name, phone8: A.phone8 });
  assert.strictEqual(bad.status, 401);
  assert.strictEqual(bad.j.code, 'REVIEWER_AUTH_INVALID');
});
