'use strict';
/*
 * 저장된 배송정보 핵심 규칙(PGlite 실제 SQL · 외부 호출 0 · CI 에서 돈다) — 결정 475 보강 (Codex 리뷰 P2)
 *   ① fold 줄(명의 확인 근거)은 저장 목록 고치기·지우기로 변하지 않는다 → profileHash(실물 함수)가 그대로
 *   ③ 정리(fold)의 주소 보존 — 새 줄 · 이미 fold 줄 · 같은 주소의 리뷰어 저장 줄은 본계정 fold 줄로 승격 · 본계정 5개면 중단
 * 사람이 쓰는 전체 흐름(본계정·타계정·정리 실행·되돌리기)은 reviewerSavedDeliveryEvidence.test.js(PGTEST_URL).
 */
const assert = require('assert');
const { PGlite } = require('@electric-sql/pglite');
const sd = require('../src/services/reviewerSavedDelivery.service');
const fold = require('../src/services/reviewerIdentityFold.service');
const roi = require('../src/services/reviewerOrderIdentity.service');

let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log('  ✓ ' + name); };
const OWNER = '11111111-1111-4111-8111-111111111111';
const OWNER2 = '22222222-2222-4222-8222-222222222222';

(async () => {
  const pg = new PGlite();
  const db = { query: (...a) => pg.query(...a) };
  await pg.exec(`
    CREATE TABLE reviewers(id uuid PRIMARY KEY);
    CREATE TABLE reviewer_identity_decisions(id bigserial PRIMARY KEY, undone_at timestamptz);
    CREATE TABLE reviewer_delivery_addresses(
      id bigserial PRIMARY KEY, owner_reviewer_id uuid NOT NULL REFERENCES reviewers(id) ON DELETE CASCADE,
      recipient text NOT NULL DEFAULT '', address text NOT NULL, address_key text NOT NULL,
      source text NOT NULL DEFAULT 'fold' CHECK (source IN ('fold','user')),
      decision_id bigint REFERENCES reviewer_identity_decisions(id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      phone text NOT NULL DEFAULT '', scope_key text NOT NULL DEFAULT 'self', updated_at timestamptz, hidden_at timestamptz, prior_scope_key text,
      label text NOT NULL DEFAULT '');   -- migration 238(결정 480)
    CREATE UNIQUE INDEX uq_rda ON reviewer_delivery_addresses (owner_reviewer_id, address_key, recipient);
    INSERT INTO reviewers VALUES ('${OWNER}'), ('${OWNER2}');
    INSERT INTO reviewer_identity_decisions DEFAULT VALUES;`);
  const key = (v) => sd.addrKey(v);
  const V = (recipient, phone, address) => sd.validateInput({ recipient, phone, address });
  const fold1 = async (owner, recipient, address) => (await pg.query(
    `INSERT INTO reviewer_delivery_addresses (owner_reviewer_id, recipient, address, address_key, source) VALUES ($1,$2,$3,$4,'fold') RETURNING id`, [owner, recipient, address, key(address)])).rows[0].id;
  const hash = async (owner) => roi._test.profileHash({ identityKey: 'self', name: '김본인', phone: '010-1111-2222', address: '서울 본계정 1', deliveryAddresses: await fold.loadDeliveryAddresses(db, owner) });
  const ids = (list) => list.items.map((i) => i.recipient).sort();
  const list = (owner, scope = 'self') => sd.listForScope(db, owner, scope);

  const f1 = String(await fold1(OWNER, '가족', '서울 가구 1'));
  const f2 = String(await fold1(OWNER, '친구', '서울 나구 2'));
  const f3 = String(await fold1(OWNER, '동료', '서울 다구 3'));
  const h0 = await hash(OWNER);

  await test('① fold 줄을 다른 값으로 고치면 새 사용자 줄 + 옛 fold 줄 숨김 — profileHash 불변', async () => {
    const r = await sd.updateInScope(db, OWNER, 'self', f1, V('새가족', '010-1234-0001', '서울 새구 11'));
    assert.notStrictEqual(r.id, f1, '새 줄');
    assert.strictEqual(await hash(OWNER), h0, '승인 증명이 낡아지지 않는다');
    assert.deepStrictEqual(ids(await list(OWNER)), ['동료', '새가족', '친구']);
    const old = (await pg.query('SELECT source, hidden_at FROM reviewer_delivery_addresses WHERE id = $1', [f1])).rows[0];
    assert.strictEqual(old.source, 'fold'); assert.ok(old.hidden_at, '옛 fold 줄은 남고 숨김 표시만');
  });
  await test('① fold 줄을 지우면 숨기기만 — profileHash 불변 · 줄은 남는다', async () => {
    await sd.removeInScope(db, OWNER, 'self', f2);
    assert.strictEqual(await hash(OWNER), h0);
    assert.ok(!ids(await list(OWNER)).includes('친구'));
    assert.strictEqual((await pg.query('SELECT count(*)::int n FROM reviewer_delivery_addresses WHERE id = $1', [f2])).rows[0].n, 1);
  });
  await test('① 같은 받는 분·주소의 연락처만 고치면 fold 줄은 출처 그대로 · 연락처만 바뀜', async () => {
    await sd.updateInScope(db, OWNER, 'self', f3, V('동료', '010-5555-0003', '서울 다구 3'));
    const row = (await pg.query('SELECT source, phone, hidden_at FROM reviewer_delivery_addresses WHERE id = $1', [f3])).rows[0];
    assert.deepStrictEqual({ ...row }, { source: 'fold', phone: '01055550003', hidden_at: null });
    assert.strictEqual(await hash(OWNER), h0);
  });
  await test('① 사용자 줄은 종전대로 제자리 고치기 · 진짜 지우기', async () => {
    const cur = (await list(OWNER)).items.find((i) => i.recipient === '새가족');
    const r = await sd.updateInScope(db, OWNER, 'self', cur.id, V('새가족', '010-1234-0002', '서울 새구 12'));
    assert.strictEqual(r.id, cur.id, '같은 줄');
    await sd.removeInScope(db, OWNER, 'self', cur.id);
    assert.strictEqual((await pg.query('SELECT count(*)::int n FROM reviewer_delivery_addresses WHERE id = $1', [cur.id])).rows[0].n, 0);
    assert.strictEqual(await hash(OWNER), h0);
  });
  await test('① 숨긴 fold 줄은 5개 세기에서 빠지고, 같은 값으로 다시 저장하면 같은 줄이 되살아난다', async () => {
    for (let n = 1; n <= 4; n++) await sd.createInScope(db, OWNER, 'self', V('채움' + n, '010-2000-000' + n, '서울 채움구 ' + n));   // 보이는 줄 = 동료 + 4 = 5
    await assert.rejects(() => sd.createInScope(db, OWNER, 'self', V('여섯', '010-2000-0006', '서울 여섯구 6')), (e) => e.code === 'SAVED_DELIVERY_FULL');
    await assert.rejects(() => sd.createInScope(db, OWNER, 'self', V('친구', '010-3000-0002', '서울 나구 2')), (e) => e.code === 'SAVED_DELIVERY_FULL', '숨긴 줄을 되살리는 것도 보이는 줄 수를 센다');
    const four = (await list(OWNER)).items.find((i) => i.recipient === '채움4');
    await sd.removeInScope(db, OWNER, 'self', four.id);
    const back = await sd.createInScope(db, OWNER, 'self', V('친구', '010-3000-0002', '서울 나구 2'));
    assert.strictEqual(back.id, f2, '새 줄이 아니라 같은 줄');
    assert.strictEqual(await hash(OWNER), h0);
  });
  await test('① 다른 명의 범위의 줄 번호로는 고치기·지우기 불가(404) · 숨긴 줄도 고칠 수 없다', async () => {
    await assert.rejects(() => sd.updateInScope(db, OWNER, 'card:x', f3, V('동료', '010-5555-0003', '서울 다구 3')), (e) => e.status === 404);
    await assert.rejects(() => sd.removeInScope(db, OWNER2, 'self', f3), (e) => e.status === 404);
    await sd.removeInScope(db, OWNER, 'self', f3);
    await assert.rejects(() => sd.removeInScope(db, OWNER, 'self', f3), (e) => e.status === 404, '이미 숨긴 줄');
  });

  // ── ③ 주소 보존 ──────────────────────────────────────────────────────────
  const keep = (owner, recipient, address) => fold.preserveSlotAddress(db, { ownerId: owner, recipient, address, decisionId: 1 });
  await test('③ 새 주소는 fold 줄로 만든다 · 이미 fold 줄이면 existing', async () => {
    assert.strictEqual((await keep(OWNER2, '이가족', '부산 가구 1')).kind, 'inserted');
    assert.strictEqual((await pg.query(`SELECT source, scope_key FROM reviewer_delivery_addresses WHERE owner_reviewer_id = $1`, [OWNER2])).rows.length, 1);
    await pg.query('UPDATE reviewer_delivery_addresses SET decision_id = NULL WHERE owner_reviewer_id = $1', [OWNER2]);
    await pg.query(`INSERT INTO reviewer_identity_decisions DEFAULT VALUES`);
    const r2 = await fold.preserveSlotAddress(db, { ownerId: OWNER2, recipient: '이가족', address: '부산 가구 1', decisionId: 2 });
    assert.strictEqual(r2.kind, 'inserted', 'decision 없는 옛 fold 줄은 이번 정리 몫으로 가져온다');
    const r3 = await fold.preserveSlotAddress(db, { ownerId: OWNER2, recipient: '이가족', address: '부산 가구 1', decisionId: 3 });
    assert.strictEqual(r3.kind, 'existing', '다른 정리 몫의 살아 있는 fold 줄 — 근거가 이미 있다');
  });
  await test('③ 같은 주소의 타계정 범위 사용자 줄은 본계정 fold 줄로 승격(연락처 보존 · 옛 범위 기록) — 0행을 「이미 보존됨」으로 뭉뚱그리지 않는다', async () => {
    const id = (await pg.query(`INSERT INTO reviewer_delivery_addresses (owner_reviewer_id, recipient, phone, address, address_key, source, scope_key) VALUES ($1,'이가족','01099998888','대구 가구 1',$2,'user','card:abc') RETURNING id`, [OWNER2, key('대구 가구 1')])).rows[0].id;
    const r = await keep(OWNER2, '이가족', '대구 가구 1');
    assert.deepStrictEqual({ kind: r.kind, id: r.id }, { kind: 'promoted', id: String(id) });
    const row = (await pg.query('SELECT source, scope_key, phone, prior_scope_key, decision_id FROM reviewer_delivery_addresses WHERE id = $1', [id])).rows[0];
    assert.deepStrictEqual({ ...row }, { source: 'fold', scope_key: 'self', phone: '01099998888', prior_scope_key: 'card:abc', decision_id: 1 });
    assert.ok((await fold.loadDeliveryAddresses(db, OWNER2)).some((x) => x.address === '대구 가구 1'), '명의 확인이 읽는 줄에 들어간다');
  });
  await test('③ 같은 주소의 본계정 범위 사용자 줄도 fold 줄로 승격(5개 세기와 무관)', async () => {
    const id = (await pg.query(`INSERT INTO reviewer_delivery_addresses (owner_reviewer_id, recipient, phone, address, address_key, source, scope_key) VALUES ($1,'박가족','01011112222','광주 가구 1',$2,'user','self') RETURNING id`, [OWNER2, key('광주 가구 1')])).rows[0].id;
    assert.strictEqual((await keep(OWNER2, '박가족', '광주 가구 1')).kind, 'promoted');
    assert.strictEqual((await pg.query('SELECT prior_scope_key FROM reviewer_delivery_addresses WHERE id = $1', [id])).rows[0].prior_scope_key, 'self');
  });
  await test('③ 본계정 보이는 줄이 5개면 타계정 범위 줄은 승격하지 못해 blocked(호출자가 정리를 중단)', async () => {
    await pg.query(`DELETE FROM reviewer_delivery_addresses WHERE owner_reviewer_id = $1`, [OWNER2]);
    for (let n = 1; n <= 5; n++) await pg.query(`INSERT INTO reviewer_delivery_addresses (owner_reviewer_id, recipient, phone, address, address_key, source, scope_key) VALUES ($1,$2,'0100000000${n}',$3,$4,'user','self')`, [OWNER2, '채움' + n, '울산 채움 ' + n, key('울산 채움 ' + n)]);
    await pg.query(`INSERT INTO reviewer_delivery_addresses (owner_reviewer_id, recipient, phone, address, address_key, source, scope_key) VALUES ($1,'이가족','01099998888','제주 가구 1',$2,'user','card:abc')`, [OWNER2, key('제주 가구 1')]);
    const r = await keep(OWNER2, '이가족', '제주 가구 1');
    assert.strictEqual(r.kind, 'blocked');
    const row = (await pg.query(`SELECT source, scope_key FROM reviewer_delivery_addresses WHERE owner_reviewer_id = $1 AND recipient = '이가족'`, [OWNER2])).rows[0];
    assert.deepStrictEqual({ ...row }, { source: 'user', scope_key: 'card:abc' }, '아무것도 바꾸지 않는다');
  });
  await test('③\' 본계정과 같은 번호의 타계정은 저장 자리가 없다 · 다른 번호 타계정은 카드 범위', async () => {
    assert.strictEqual(sd.scopeKeyOf({ type: 'sub', cardId: 'c1', phone: '010-1111-2222' }, '01011112222'), null);
    assert.strictEqual(sd.scopeKeyOf({ type: 'sub', cardId: 'c1', phone: '010-3333-4444' }, '010-1111-2222'), 'card:c1');
    assert.strictEqual(sd.scopeKeyOf({ type: 'sub', cardId: 'c1', phone: '010-1111-2222' }), 'card:c1', '본계정 번호를 모르면 판정하지 않는다(종전)');
    assert.strictEqual(sd.scopeKeyOf({ type: 'self' }, '010-1111-2222'), 'self');
  });
  console.log(`\n${passed} passed`);
  process.exit(0);
})().catch((e) => { console.error('❌', e && e.stack || e); process.exit(1); });
