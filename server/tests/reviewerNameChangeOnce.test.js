/**
 * 리뷰어 본인 이름 직접 수정 — 딱 1회 (사용자 확정 2026-12-09)
 *   1) 처음 한 번은 바뀌고 previous_name·name_changed_at 이 기록된다
 *   2) 두 번째는 name_change_used 로 거절(쓰기 0)
 *   3) 같은 이름·빈 이름·이상한 글자는 거절(쓰기 0)
 *   4) 칸(migration 239)이 없는 환경(42703)은 쓰지 않고 「준비 중」
 *   5) 본인 코드 명의(reviewer_identities member_no 0)의 표시 이름도 같이 바뀐다
 * 실행: node tests/reviewerNameChangeOnce.test.js
 */
const assert = require('assert');
const poolPath = require.resolve('../src/db/pool');
const ID = '2ecb0972-34e3-4eb0-a655-60cec625e148';
let row, writes, missingColumn;
function reset(r) { row = r; writes = []; missingColumn = false; }
const q = async (sql, params) => {
  if (/^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT)/.test(sql)) return { rows: [] };
  if (/SELECT id, name, name_changed_at FROM reviewers/.test(sql)) {
    if (missingColumn) { const e = new Error('no col'); e.code = '42703'; throw e; }
    return { rows: row ? [row] : [] };
  }
  if (/UPDATE reviewers SET name/.test(sql)) { writes.push(['reviewers', params]); row.name = params[1]; row.name_changed_at = new Date(); return { rows: [] }; }
  if (/UPDATE reviewer_identities SET current_name/.test(sql)) { writes.push(['identities', params]); return { rows: [] }; }
  return { rows: [] };
};
const fakePool = { query: q, connect: async () => ({ query: q, release() {} }) };
require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: fakePool };
const { changeOwnerName } = require('../src/services/reviewer.service');

(async () => {
  reset({ id: ID, name: '구하녕', name_changed_at: null });
  const a = await changeOwnerName(ID, '구하영');
  assert.strictEqual(a.ok, true); assert.strictEqual(a.name, '구하영'); assert.strictEqual(a.previousName, '구하녕');
  assert.deepStrictEqual(writes.find(w => w[0] === 'reviewers')[1], [ID, '구하영', '구하녕']);
  assert.ok(writes.find(w => w[0] === 'identities'), '본인 명의 표시 이름도 같이');

  const before = writes.length;
  const b = await changeOwnerName(ID, '구하용');
  assert.strictEqual(b.ok, false); assert.strictEqual(b.code, 'name_change_used'); assert.strictEqual(writes.length, before);

  reset({ id: ID, name: '구하녕', name_changed_at: null });
  for (const [bad, code] of [['구하녕', 'name_same'], ['   ', 'name_empty'], ['a*b', 'name_invalid'], ['가'.repeat(21), 'name_invalid']]) {
    const r = await changeOwnerName(ID, bad);
    assert.strictEqual(r.ok, false, bad); assert.strictEqual(r.code, code, bad);
  }
  assert.strictEqual(writes.length, 0, '거절된 요청은 쓰기 0');
  assert.strictEqual((await changeOwnerName('not-a-uuid', '홍길동')).ok, false);

  reset({ id: ID, name: '구하녕', name_changed_at: null }); missingColumn = true;
  const c = await changeOwnerName(ID, '구하영');
  assert.strictEqual(c.code, 'name_change_unavailable'); assert.strictEqual(writes.length, 0);
  // 진행 중 참여(옛 이름으로 기록) 되찾기 — 이름을 고쳐도 같은 본인 명의로 인정(Codex P1)
  const { sessionIdentityScope } = require('../src/services/campaignHoldRecovery.service');
  const owner = { name: '구하영', previous_name: '구하녕', phone: '01052581219', phone8: '52581219', sub_accounts: [] };
  for (const loginName of ['구하영', '구하녕']) {
    const sc = sessionIdentityScope(owner, { loginName, loginPhone8: '52581219', loginKind: 'self' });
    assert.ok(sc, loginName);
    assert.deepStrictEqual(sc.identities.map(i => i.name).sort(), ['구하녕', '구하영']);
  }
  assert.strictEqual(sessionIdentityScope({ ...owner, previous_name: null }, { loginName: '구하녕', loginPhone8: '52581219' }), null, '고친 적 없으면 종전 그대로');
  console.log('reviewerNameChangeOnce OK');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
