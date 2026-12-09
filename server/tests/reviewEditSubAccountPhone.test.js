/**
 * 타계정 참여 건 조회 회귀 테스트
 *   타계정 번호는 reviewers.sub_accounts[].phone 에 '010-2705-9518'(11자리)로 저장된다.
 *   소유 범위(phone8 목록)는 뒤 8자리로 맞춰야 review_index.phone8 과 같아진다.
 *   안 맞추면 /participation-brief 가 403 → 참여상품 정보 팝업에 리뷰 가이드·상품정보가 안 뜬다.
 * 실행: node tests/reviewEditSubAccountPhone.test.js
 */
const assert = require('assert');
const poolPath = require.resolve('../src/db/pool');
const fakePool = {
  query: async (sql, params) => {
    if (/FROM reviewers/.test(sql)) return { rows: [{ phone8: '82217191', sub_accounts: [{ phone: '010-2705-9518' }] }] };
    if (/FROM reviewer_identities/.test(sql)) return { rows: [] };
    if (/SELECT 1\s+FROM review_index/.test(sql)) return { rows: params[3].includes('27059518') || params[3].includes('82217191') ? [{ '?column?': 1 }] : [] };
    if (/FROM recruit_campaigns/.test(sql)) return { rows: [{ id: 'c1', title: 't', chat_url: '', landing_url: '', source_work_order_id: '', work_detail: { reviewGuide: '가이드 본문' } }] };
    return { rows: [] };
  },
  connect: async () => ({ query: fakePool.query, release() {} }),
};
require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: fakePool };
const router = require('../src/routes/reviewEdit.routes');
const layer = router.stack.find(l => l.route && l.route.path === '/participation-brief');
const handler = layer.route.stack[layer.route.stack.length - 1].handle;

async function call(reviewer, p8) {
  const res = { _status: 200, _json: null, status(c) { this._status = c; return this; }, json(o) { this._json = o; return this; } };
  await handler({ query: { phone8: p8, sheetId: 's', tabName: 't', rowIndex: '3' }, reviewer }, res);
  return res;
}

(async () => {
  // 소유자 로그인 → 타계정 번호(11자리 저장)가 소유 범위에 들어와 리뷰가이드가 내려간다
  const own = await call({ ownerReviewerId: 'o', loginKind: 'owner', loginPhone8: '82217191' }, '82217191');
  assert.strictEqual(own._status, 200);
  assert.strictEqual(own._json.brief.reviewGuide, '가이드 본문');
  // 타계정 본인 로그인(번호 11자리로 와도) → 자기 번호만 허용, 가이드 내려감
  const sub = await call({ ownerReviewerId: 'o', loginKind: 'sub', loginPhone8: '010-2705-9518' }, '27059518');
  assert.strictEqual(sub._status, 200);
  assert.strictEqual(sub._json.brief.reviewGuide, '가이드 본문');
  // 타계정 로그인이 형제(본계정) 번호를 요청하면 여전히 403
  const sib = await call({ ownerReviewerId: 'o', loginKind: 'sub', loginPhone8: '010-2705-9518' }, '82217191');
  assert.strictEqual(sib._status, 403);
  console.log('reviewEditSubAccountPhone OK');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
