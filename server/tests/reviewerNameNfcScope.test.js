'use strict';
// 결정 448 리뷰 보강 — 저장된 타계정 이름이 자모 분리형(NFD)이어도, 로그인표(NFC)와 같은 이름으로 본다.
// 서버가 로그인 때 이름을 NFC 로 돌려주므로(reviewer.service _matchReviewer) 로그인표 이름과 저장 이름을 비교하는 곳은
// 모두 같은 정리(NFC)를 거쳐야 한다. 안 그러면 「잃어버린 참여 자리 되찾기」가 인증 오류로 끝난다.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { sessionIdentityScope, recoverActiveHolds } = require('../src/services/campaignHoldRecovery.service');
const { normName, findSubAccount } = require('../src/services/identity.service');

const NFC = '김가나';
const NFD = NFC.normalize('NFD');
assert.notStrictEqual(NFC, NFD);   // 시험 자료가 정말 다른 글자 조합인지

const owner = {
  id: '11111111-1111-4111-8111-111111111111', name: '본인', phone8: '12345678',
  sub_accounts: [{ name: NFD, phone: '010-8765-4321' }],
};
const subSession = { ownerReviewerId: owner.id, loginName: NFC, loginPhone8: '87654321', loginKind: 'sub' };
const selfSession = { ownerReviewerId: owner.id, loginName: '본인', loginPhone8: '12345678', loginKind: 'self' };
const app = (o = {}) => ({
  id: 8, status: 'applied', expires_at: new Date(Date.now() + 600000).toISOString(), applied_at: new Date().toISOString(),
  option_key: null, hold_token: 'sub-secret', phone8: '87654321', owner_phone8: '12345678', applicant_name: NFC, ...o,
});
const stubDb = (ownerRow, apps) => { let n = 0; return { async query() { n++; return n === 1 ? { rows: [ownerRow] } : { rows: apps }; } }; };

test('저장 타계정 이름 NFD + 로그인표 이름 NFC → 범위를 찾는다', () => {
  const scope = sessionIdentityScope(owner, subSession);
  assert.ok(scope, 'NFD 저장 타계정이 NFC 로그인표와 안 맞아 null');
  assert.strictEqual(scope.identities.length, 1);
  assert.strictEqual(scope.identities[0].type, 'sub');
});

test('반대(저장 NFC + 로그인표 NFD)도 같은 이름', () => {
  const o = { ...owner, sub_accounts: [{ name: NFC, phone: '010-8765-4321' }] };
  assert.ok(sessionIdentityScope(o, { ...subSession, loginName: NFD }));
});

test('위조 이름은 여전히 거절(NFC 를 해도 다른 이름은 다르다)', () => {
  assert.strictEqual(sessionIdentityScope(owner, { ...subSession, loginName: '김가다' }), null);
});

test('recoverActiveHolds — NFD 저장 타계정의 홀드를 돌려준다(신청자 이름이 NFC 든 NFD 든)', async () => {
  for (const applicant of [NFC, NFD]) {
    const r = await recoverActiveHolds(stubDb(owner, [app({ applicant_name: applicant })]), { campaignId: 'c', session: subSession });
    assert.strictEqual(r.authorized, true, `applicant=${applicant === NFC ? 'NFC' : 'NFD'}`);
    assert.deepStrictEqual(r.holds.map(h => h.phone8), ['87654321']);
    assert.strictEqual(r.holds[0].name.normalize('NFC'), NFC);
  }
});

test('본계정 로그인(NFC)이 NFD 저장 타계정 홀드도 함께 돌려준다', async () => {
  const r = await recoverActiveHolds(stubDb(owner, [app()]), { campaignId: 'c', session: selfSession });
  assert.strictEqual(r.authorized, true);
  assert.strictEqual(r.holds.length, 1);
  assert.strictEqual(r.holds[0].isSub, true);
});

test('identity.normName 은 NFC 로 정리(공백 제거는 종전 그대로) — 같은 이름 비교의 단일 출처', () => {
  assert.strictEqual(normName(NFD), NFC);
  assert.strictEqual(normName(' 김 가 나 '), NFC);
  assert.strictEqual(normName(null), '');
});

test('findSubAccount(타계정 신청 게이트) — NFD 저장 + NFC 입력도 찾는다', () => {
  const hit = findSubAccount([{ name: NFD, phone: '010-8765-4321' }], NFC, '87654321');
  assert.ok(hit && hit.index === 0);
});

test('같은 정리를 쓰지 않는 사본이 늘지 않았다 — 홀드 되찾기는 identity.normName 한 곳', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/services/campaignHoldRecovery.service.js'), 'utf8');
  assert.match(src, /require\('\.\/identity\.service'\)/);
  assert.doesNotMatch(src, /\.replace\(\/\\s\+\/g/);
});
