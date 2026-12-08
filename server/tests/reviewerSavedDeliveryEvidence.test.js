'use strict';
/*
 * 저장된 배송정보 × 명의 확인 근거 × 같은 번호 타계정 정리(fold) — 결정 474 보강 (Codex 리뷰 P2 셋)
 *   ① fold 줄(명의 확인 근거)은 리뷰어가 저장 목록에서 고치거나 지워도 승인 증명(profileHash)이 변하지 않는다
 *   ③ 같은 번호 타계정에 같은 주소의 사용자 줄이 있어도 fold 가 그 주소를 잃지 않는다(본계정 범위로 승격 · 5개 상한이면 fold 중단)
 *   ③' 같은 번호 타계정(정리 대상)은 저장 자리를 만들지 않는다(정리가 주소를 고아로 만들지 않게)
 * 진짜 PG 전용(PGTEST_URL = 전체 마이그레이션이 적용된 시험 DB). 없으면 생략 — CI 는 reviewerSavedDeliveryCore.test.js(PGlite)가 ①을 같은 규칙으로 고정한다.
 */
const assert = require('assert');
if (process.env.PGTEST_URL) process.env.DATABASE_URL = process.env.PGTEST_URL;
let passed = 0;
const failed = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { if (!process.env.KEEP_GOING) throw e; failed.push(name); console.log('  ✗ ' + name + ' — ' + String(e && e.message).split('\n')[0].slice(0, 110)); }
}

(async () => {
  if (!process.env.PGTEST_URL) { console.log('PGTEST_URL 없음 — 생략'); return; }
  const pool = require('../src/db/pool');
  const sd = require('../src/services/reviewerSavedDelivery.service');
  const fold = require('../src/services/reviewerIdentityFold.service');
  const cards = require('../src/services/reviewerIdentityCards.service');
  const merge = require('../src/services/reviewerIdentityMerge.service');
  const roi = require('../src/services/reviewerOrderIdentity.service');
  const key = (v) => sd.addrKey(v);
  const tag = Date.now().toString().slice(-5);
  const mkOwner = async (name, phone, subs = []) => {
    const { rows: [r] } = await pool.query(`INSERT INTO reviewers (name, phone, address, sub_accounts) VALUES ($1,$2,'서울 본계정 1',$3::jsonb) RETURNING id`, [name, phone, JSON.stringify(subs)]);
    return r.id;
  };
  const ids = [];
  const mk = async (...a) => { const id = await mkOwner(...a); ids.push(id); return id; };
  const hashOf = async (owner) => roi._test.profileHash((await roi.loadOwnerProfile(owner)).identities[0]);
  const selfKeyOf = async (owner) => (await roi.loadOwnerProfile(owner)).identities[0].identityKey;
  const foldRow = (owner, recipient, address, extra = {}) => pool.query(
    `INSERT INTO reviewer_delivery_addresses (owner_reviewer_id, recipient, address, address_key, source) VALUES ($1,$2,$3,$4,'fold') RETURNING id`, [owner, recipient, address, key(address)]).then((r) => String(r.rows[0].id));
  const evidence = async (owner) => JSON.stringify(await fold.loadDeliveryAddresses(pool, owner));

  try {
    // ── ① fold 줄은 저장 목록 조작으로 흔들리지 않는다 ─────────────────────────
    const H = await mk('하본' + tag, '010-7600-' + tag.slice(0, 4));
    const hKey = await selfKeyOf(H);
    const f1 = await foldRow(H, '정리가족', '서울 정리구 1');
    const f2 = await foldRow(H, '정리친구', '서울 정리구 2');
    const f3 = await foldRow(H, '정리동료', '서울 정리구 3');
    const h0 = await hashOf(H); const e0 = await evidence(H);
    await test('① fold 줄을 다른 값으로 고쳐도 명의 확인 근거(승인 증명)가 그대로 — 새 사용자 줄이 생기고 옛 fold 줄은 목록에서만 빠진다', async () => {
      const out = await sd.update(H, hKey, f1, { recipient: '새가족', phone: '010-1234-0001', address: '서울 새주소구 11' });
      assert.strictEqual(await hashOf(H), h0, 'profileHash 가 바뀌면 이미 받은 승인이 STALE 로 거절된다');
      assert.strictEqual(await evidence(H), e0, '명의 확인이 읽는 줄이 그대로');
      assert.ok(out.items.some((i) => i.recipient === '새가족' && i.phone === '01012340001'));
      assert.ok(!out.items.some((i) => i.recipient === '정리가족'), '옛 fold 줄은 목록에서 빠진다(고친 값으로 대체됨)');
    });
    await test('① 고친 새 줄(사용자 줄)을 다시 고치거나 지워도 근거 그대로', async () => {
      const cur = (await sd.list(H, hKey)).items.find((i) => i.recipient === '새가족');
      await sd.update(H, hKey, cur.id, { recipient: '새가족', phone: '010-1234-0002', address: '서울 새주소구 12' });
      assert.strictEqual(await hashOf(H), h0);
      const cur2 = (await sd.list(H, hKey)).items.find((i) => i.address === '서울 새주소구 12');
      const out = await sd.remove(H, hKey, cur2.id);
      assert.strictEqual(await hashOf(H), h0);
      assert.ok(!out.items.some((i) => i.address === '서울 새주소구 12'));
    });
    await test('① fold 줄을 지워도 근거 그대로 — 목록에서만 빠지고 줄은 남는다', async () => {
      const out = await sd.remove(H, hKey, f2);
      assert.strictEqual(await hashOf(H), h0); assert.strictEqual(await evidence(H), e0);
      assert.ok(!out.items.some((i) => i.recipient === '정리친구'));
      assert.strictEqual((await pool.query('SELECT count(*)::int n FROM reviewer_delivery_addresses WHERE id = $1', [f2])).rows[0].n, 1, '줄은 지워지지 않는다');
    });
    await test('① 같은 받는 분·주소로 연락처만 고치면 fold 줄은 그대로(출처 fold 유지) · 연락처만 바뀐다', async () => {
      await sd.update(H, hKey, f3, { recipient: '정리동료', phone: '010-5555-0003', address: '서울 정리구 3' });
      const row = (await pool.query('SELECT source, phone FROM reviewer_delivery_addresses WHERE id = $1', [f3])).rows[0];
      assert.strictEqual(row.source, 'fold'); assert.strictEqual(row.phone, '01055550003');
      assert.strictEqual(await hashOf(H), h0);
    });
    await test('① 지운(숨긴) fold 줄은 5개 세기에서 빠지고, 같은 값으로 다시 저장하면 되살아난다(근거는 그대로)', async () => {
      for (let n = 1; n <= 4; n++) await sd.create(H, hKey, { recipient: '채움' + n, phone: '010-2000-000' + n, address: '서울 채움구 ' + n });   // 보이는 줄: f1(대체돼 숨김)·f2(숨김)·f3 + 4 = 5
      const full = await sd.create(H, hKey, { recipient: '채움5', phone: '010-2000-0005', address: '서울 채움구 5' }).catch((e) => e);
      assert.strictEqual(full.code, 'SAVED_DELIVERY_FULL', '보이는 줄이 5개면 가득');
      const items = (await sd.list(H, hKey)).items; assert.strictEqual(items.length, 5);
      await sd.remove(H, hKey, String(items.find((i) => i.recipient === '채움4').id));
      const back = await sd.create(H, hKey, { recipient: '정리친구', phone: '010-3000-0002', address: '서울 정리구 2' });
      assert.ok(back.items.some((i) => i.recipient === '정리친구' && i.phone === '01030000002'), '숨겼던 fold 줄이 목록에 되살아남');
      assert.strictEqual(await hashOf(H), h0);
      assert.strictEqual((await pool.query(`SELECT count(*)::int n FROM reviewer_delivery_addresses WHERE owner_reviewer_id = $1 AND recipient = '정리친구'`, [H])).rows[0].n, 1, '새 줄이 아니라 같은 줄');
    });

    // ── ③ 같은 번호 타계정 정리와 저장 줄 충돌 ───────────────────────────────
    const subOf = (n, addr, phone) => ({ name: n, phone, address: addr });
    const mkFoldable = async (label, addr) => {
      const phone = (label === '가' ? '010-7611-' : '010-7612-') + tag.slice(0, 4);
      const owner = await mk('정본' + label + tag, phone, [subOf('이가족' + label, addr, phone)]);
      await cards.reconcileCards({ db: pool, dryRun: false, by: 'test' });
      const card = (await pool.query(`SELECT id FROM reviewer_identity_cards WHERE owner_reviewer_id = $1 AND kind = 'sub' AND status = 'active'`, [owner])).rows[0];
      return { owner, cardId: card.id, name: '이가족' + label, addr };
    };
    const E = await mkFoldable('가', '부모님 댁 가');
    const F = await mkFoldable('나', '부모님 댁 나');
    const userRow = (owner, scope, name, addr, phone = '01099998888') => pool.query(
      `INSERT INTO reviewer_delivery_addresses (owner_reviewer_id, recipient, phone, address, address_key, source, scope_key) VALUES ($1,$2,$3,$4,$5,'user',$6)
       ON CONFLICT (owner_reviewer_id, address_key, recipient) DO UPDATE SET scope_key = EXCLUDED.scope_key, source = 'user', phone = EXCLUDED.phone RETURNING id`,
      [owner, name, phone, addr, key(addr), scope]).then((r) => String(r.rows[0].id));
    await test('③\' 같은 번호 타계정(정리 대상)에는 저장 자리를 만들지 않는다 — 정리가 주소를 고아로 만들지 않게', async () => {
      const prof = await roi.loadOwnerProfile(E.owner);
      const sub = prof.identities.find((i) => i.type !== 'self');
      assert.ok(sub, '타계정 명의가 있다');
      const err = await sd.create(E.owner, sub.identityKey, { recipient: E.name, phone: '010-9999-8888', address: E.addr }).catch((e) => e);
      assert.strictEqual(err.code, 'SAVED_DELIVERY_UNAVAILABLE');
      assert.strictEqual((await sd.list(E.owner, sub.identityKey)).available, false);
    });
    const rowE = await userRow(E.owner, 'card:' + E.cardId, E.name, E.addr);
    const rowF = await userRow(F.owner, 'card:' + F.cardId, F.name, F.addr);
    for (let n = 1; n <= 5; n++) await userRow(F.owner, 'self', '채움' + n, '서울 채움 ' + n);   // 본계정 범위가 이미 5개
    let pv; let ap;
    await test('③ 충돌한 사용자 줄은 본계정 범위의 명의 확인 근거(fold)로 승격되고 fold 가 진행된다 — 주소가 고아로 남지 않는다', async () => {
      pv = await fold.preview({ db: pool });
      ap = await fold.apply({ previewRunId: pv.runId, db: pool, retryDelayMs: 10 });
      assert.strictEqual(ap.results.find((r) => r.ownerId === E.owner).result, 'folded');
      const row = (await pool.query('SELECT source, scope_key, phone, decision_id FROM reviewer_delivery_addresses WHERE id = $1', [rowE])).rows[0];
      assert.strictEqual(row.scope_key, 'self', '본계정 범위로'); assert.strictEqual(row.source, 'fold', '명의 확인이 읽는 줄로');
      assert.strictEqual(row.phone, '01099998888', '리뷰어가 저장한 연락처는 보존');
      assert.ok(row.decision_id, '이 정리 몫');
      assert.deepStrictEqual((await fold.loadDeliveryAddresses(pool, E.owner)).map((x) => x.address), [E.addr], '등록 주소 인정에 들어감');
      assert.ok((await sd.list(E.owner, await selfKeyOf(E.owner))).items.some((i) => i.address === E.addr), '본계정 저장 목록에 보임');
    });
    await test('③ 본계정 범위가 5개로 가득이면 fold 를 중단한다 — 타계정 칸·카드·줄이 그대로, 이유가 기록된다', async () => {
      const r = ap.results.find((x) => x.ownerId === F.owner);
      assert.notStrictEqual(r.result, 'folded', '0행을 「이미 보존됨」으로 보고 지우지 않는다');
      assert.strictEqual(r.result, 'saved_address_conflict');
      assert.strictEqual((await pool.query('SELECT sub_accounts FROM reviewers WHERE id = $1', [F.owner])).rows[0].sub_accounts.length, 1, '타계정 칸이 남아 있다');
      assert.strictEqual((await pool.query('SELECT status FROM reviewer_identity_cards WHERE id = $1', [F.cardId])).rows[0].status, 'active');
      const row = (await pool.query('SELECT source, scope_key FROM reviewer_delivery_addresses WHERE id = $1', [rowF])).rows[0];
      assert.deepStrictEqual(row, { source: 'user', scope_key: 'card:' + F.cardId });
      const items = (await pool.query('SELECT items FROM reviewer_identity_fold_runs WHERE id = $1', [ap.applyRunId])).rows[0].items;
      assert.ok(items.some((x) => x.ownerId === F.owner && x.result === 'saved_address_conflict' && Array.isArray(x.reasons) && x.reasons.length), '실행 기록에 이유');
      assert.ok(!JSON.stringify(items).includes(F.addr), '기록에 주소 값 없음');
    });
    await test('③ 승격된 줄은 정리를 되돌리면 원래 사용자 줄(타계정 범위)로 돌아간다 — 리뷰어가 저장한 줄을 잃지 않는다', async () => {
      const dec = (await pool.query(`SELECT id FROM reviewer_identity_decisions WHERE owner_reviewer_id = $1 AND kind = 'fold_self' AND undone_at IS NULL`, [E.owner])).rows[0].id;
      const u = await merge.undoDecision({ decisionId: String(dec), by: 'tester', db: pool });
      assert.ok(u.ok);
      const row = (await pool.query('SELECT source, scope_key, phone, decision_id FROM reviewer_delivery_addresses WHERE id = $1', [rowE])).rows[0];
      assert.deepStrictEqual({ ...row }, { source: 'user', scope_key: 'card:' + E.cardId, phone: '01099998888', decision_id: null });
    });
  } finally {
    await pool.query('DELETE FROM reviewer_delivery_addresses WHERE owner_reviewer_id = ANY($1::uuid[])', [ids]).catch(() => {});
    await pool.query('DELETE FROM reviewer_identity_decisions WHERE owner_reviewer_id = ANY($1::uuid[])', [ids]).catch(() => {});
    await pool.query('DELETE FROM reviewer_account_change_audit WHERE reviewer_id = ANY($1::uuid[])', [ids]).catch(() => {});
    await pool.query('DELETE FROM reviewers WHERE id = ANY($1::uuid[])', [ids]).catch((e) => console.log('  (정리 생략: ' + (e.code || e.message) + ')'));
    await pool.end();
  }
  console.log(`\n${passed} passed${failed.length ? ', ' + failed.length + ' failed' : ''}`);
  if (failed.length) process.exit(1);
})().catch((e) => { console.error('❌', e && e.stack || e); process.exit(1); });
