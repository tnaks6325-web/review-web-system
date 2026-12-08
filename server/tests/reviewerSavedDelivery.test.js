'use strict';
/*
 * 저장된 배송정보 + 가림(*) 거절 — 결정 475 (migration 236 · 사용자 확정 2026-12-08)
 *   A. 배선·판정(DB 없음): 새 표 없음(기존 reviewer_delivery_addresses 확장) · 명의 확인은 source='fold' 만 읽음 · 세션 라우트 4개 · 서버 최종 거절 입구
 *   B. PGTEST_URL(전체 마이그레이션 DB) 있으면 진짜 PG + 진짜 http 라우터:
 *      옛 97행 모양 줄이 그대로 보임 · 저장/갱신/고치기/지우기 · 5개 상한 · 가림 거절 · 다른 리뷰어·다른 명의 접근 0 ·
 *      명의 확인 근거(loadDeliveryAddresses)는 사용자 줄을 읽지 않음 · 타계정 저장 범위 · 내정보 저장 별표 거절(기존 값 그대로면 통과)
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
if (process.env.PGTEST_URL) process.env.DATABASE_URL = process.env.PGTEST_URL;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-saved-delivery';

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log('  ✓ ' + name); }
const read = (p) => fs.readFileSync(path.resolve(__dirname, '..', p), 'utf8');

(async () => {
  console.log('A. 배선·판정');
  await test('새 표를 만들지 않는다 — 마이그레이션은 기존 표만 ALTER', async () => {
    const sql = read('migrations/236_reviewer_saved_delivery.sql');
    assert(!/CREATE TABLE/i.test(sql), '새 표 금지(사본 금지)');
    assert(/ALTER TABLE reviewer_delivery_addresses ADD COLUMN IF NOT EXISTS phone/.test(sql));
    assert(/ADD COLUMN IF NOT EXISTS scope_key/.test(sql));
    assert(/IN \('fold', 'user'\)/.test(sql));
    assert(!/DROP (TABLE|COLUMN|INDEX)/i.test(sql), '삭제 금지');
    assert(!/\b(UPDATE|DELETE)\b/.test(sql.replace(/--.*$/gm, '')), '운영 데이터 변경 금지');
    // 237 — 이미 적용된 236 을 고치지 않고 새 칸은 다음 파일로(러너는 적용된 파일 이름을 건너뛴다).
    const sql237 = read('migrations/237_reviewer_saved_delivery_evidence.sql');
    assert(/ADD COLUMN IF NOT EXISTS hidden_at/.test(sql237) && /ADD COLUMN IF NOT EXISTS prior_scope_key/.test(sql237));
    assert(!/hidden_at|prior_scope_key/.test(sql.replace(/--.*$/gm, '')), '236 에 새 칸을 덧붙이지 않는다');
    assert(!/CREATE TABLE|DROP (TABLE|COLUMN|INDEX)/i.test(sql237) && !/\b(UPDATE|DELETE)\b/.test(sql237.replace(/--.*$/gm, '')));
    assert(/\['reviewer_delivery_addresses', 'phone'\]/.test(read('index.js')) && /\['reviewer_delivery_addresses', 'scope_key'\]/.test(read('index.js')));
  });
  await test('명의 확인 근거(등록 주소 인정·승인 증명)는 source=fold 줄만 읽는다 · fold 가 사용자 줄을 가져가지 않는다', async () => {
    const fold = read('src/services/reviewerIdentityFold.service.js');
    assert(/FROM reviewer_delivery_addresses WHERE owner_reviewer_id = \$1 AND source = 'fold'/.test(fold));
    assert(/reviewer_delivery_addresses\.source = 'fold'/.test(fold));
  });
  await test('API 4개 모두 서명된 리뷰어 세션 + 정지 거절 · 소유자는 로그인표에서만', async () => {
    const r = read('src/routes/reviewer.routes.js');
    for (const m of ['get', 'post', 'patch', 'delete']) {
      assert(new RegExp(`router\\.${m}\\('/saved-delivery[^']*', reviewerSessionMiddleware, rejectSuspendedReviewer`).test(r), m);
    }
    assert(!/saved-delivery[\s\S]{0,400}req\.(body|query)\.(owner|reviewerId|ownerReviewerId)/.test(r), '다른 리뷰어 id 를 받는 칸 금지');
    assert(/service'\)\.create\(req\.reviewer\.ownerReviewerId/.test(r));
  });
  await test('값을 로그에 남기지 않는다', async () => {
    const s = read('src/services/reviewerSavedDelivery.service.js');
    const logs = s.match(/logger\.\w+\([^)]*\)/g) || [];
    for (const l of logs) assert(!/(recipient|phone|address|input|v\.)/.test(l), l);
  });
  await test('서버 최종 거절 입구 — 구매양식 제출 · 수동 제출 · 동시진행 묶음 · 내정보 저장 · 주소 [저장]', async () => {
    assert(/maskedReject\(\{ recipient, phone, address \}\)/.test(read('src/routes/submit.routes.js')));
    assert(/maskedReject\(\{ recipient: f\.recipient/.test(read('src/services/manualOrder.service.js')));
    assert(/maskedReject\(out\)/.test(read('src/services/dualPurchaseSubmission.service.js')));
    const rv = read('src/services/reviewer.service.js');
    assert(/maskedText\.hasMask\(v, kind\) && v !== /.test(rv), '타계정 저장: 바뀐/새 가림만 거절');
    assert(/maskedText\.hasMask\(addr, 'address'\)/.test(rv), '본계정 주소 저장');
    assert(/maskedText\.hasMask\(value, 'address'\)/.test(read('src/services/reviewerOrderIdentity.service.js')), '주소 [저장]');
  });
  await test('구매양식 제출 거절은 신원 게이트보다 앞(쓰기 0건)', async () => {
    const s = read('src/routes/submit.routes.js');
    assert(s.indexOf("maskedReject({ recipient, phone, address })") < s.indexOf('const _newIdentityGate'));
    assert(s.indexOf("maskedReject({ recipient, phone, address })") < s.indexOf('createOrderLedgerEntry({', s.indexOf("router.post('/order'")));
  });

  await test('동시진행(리뷰어 제출·직원 대리 공용 cleanPurchase) — 가림이 남으면 400 한 문장 · 실제 값은 통과', async () => {
    const { cleanPurchase } = require('../src/services/dualPurchaseSubmission.service');
    const good = { orderNum: '1', userId: 'u', recipient: '김민수', phone: '010-1234-5678', address: '서울 강남구 테헤란로 12', paidAmount: 1000 };
    assert.strictEqual(cleanPurchase(good).recipient, '김민수');
    for (const bad of [{ recipient: '김*수' }, { phone: '010-****-5678' }, { address: '서울 ○○동 1' }]) {
      assert.throws(() => cleanPurchase({ ...good, ...bad }), (e) => e.code === 'MASKED_INFO_REMAINS' && e.status === 400 && e.message === '가려진(*) 글자를 실제 정보로 채워 주세요');
    }
    assert.strictEqual(cleanPurchase({ ...good, address: '서울 강남구 BOX타워 3층' }).address, '서울 강남구 BOX타워 3층', '영문 건물명 오탐 없음');
  });

  if (!process.env.PGTEST_URL) { console.log(`\n${passed} passed (PGTEST_URL 없음 — B 생략)`); return; }

  console.log('B. 진짜 PG');
  const pool = require('../src/db/pool');
  const sd = require('../src/services/reviewerSavedDelivery.service');
  const fold = require('../src/services/reviewerIdentityFold.service');
  const cards = require('../src/services/reviewerIdentityCards.service');
  const { issueReviewerSession } = require('../src/services/reviewerSession.service');
  const reviewerService = require('../src/services/reviewer.service');

  const mk = async (name, phone, extra = {}) => {
    const { rows: [r] } = await pool.query(
      `INSERT INTO reviewers (name, phone, address, sub_accounts) VALUES ($1, $2, $3, $4::jsonb) RETURNING id`,
      [name, phone, extra.address || '', JSON.stringify(extra.subs || [])]);
    if (extra.subs && extra.subs.length) {
      const c = await pool.connect();
      try { await c.query('BEGIN'); await cards.syncCardsAfterWrite(c, r.id); await c.query('COMMIT'); } finally { c.release(); }
    }
    return r.id;
  };
  const tag = Date.now().toString().slice(-6);
  const A = await mk('가나다' + tag, '010-1111-' + tag.slice(0, 4), { address: '서울 마포구 합정동 1-1', subs: [{ name: '라마바' + tag, phone: '010-5555-' + tag.slice(0, 4), address: '부산 해운대구 1' }] });
  const B = await mk('사아자' + tag, '010-2222-' + tag.slice(0, 4), { address: '대구 중구 1' });
  const identA = await require('../src/services/reviewerOrderIdentity.service').loadOwnerProfile(A);
  const selfKey = identA.identities[0].identityKey;
  const subKey = identA.identities[1].identityKey;
  const identB = await require('../src/services/reviewerOrderIdentity.service').loadOwnerProfile(B);
  const bKey = identB.identities[0].identityKey;

  // 옛 정리(fold) 줄 — 97행과 같은 모양(연락처 없음 · source fold · scope self)
  await test('구매양식 제출(/api/submit/order) — 가림이 남으면 400 · 한 문장 · 칸 이름 · 쓰기 0건 / 직원 수동 제출도 같은 거절', async () => {
    const express = require('express');
    const app = express(); app.use(express.json());
    app.use('/api/submit', require('../src/routes/submit.routes'));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      const before = (await pool.query('SELECT COUNT(*)::int AS n FROM order_submissions')).rows[0].n;
      const post = async (body) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/submit/order`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, data: await r.json().catch(() => ({})) }; };
      for (const [bad, field] of [[{ recipient: '김*수', phone: '010-1234-5678', address: '서울 강남구 12' }, 'recipient'], [{ recipient: '김민수', phone: '010-****-5678', address: '서울 강남구 12' }, 'phone'], [{ recipient: '김민수', phone: '010-1234-5678', address: '서울 강남구 ***동 ****호' }, 'address']]) {
        const r = await post({ sheetId: 's', tabName: 't', ...bad });
        assert.strictEqual(r.status, 400);
        assert.strictEqual(r.data.code, 'MASKED_INFO_REMAINS');
        assert.strictEqual(r.data.field, field);
        assert.strictEqual(r.data.error, '가려진(*) 글자를 실제 정보로 채워 주세요');
      }
      assert.strictEqual((await pool.query('SELECT COUNT(*)::int AS n FROM order_submissions')).rows[0].n, before, '쓰기 0건');
    } finally { await new Promise((r) => server.close(r)); }
    const manual = require('../src/services/manualOrder.service');
    const m = await manual.submitExternalOrder({ sheetId: 's', tabName: 't', fields: { recipient: '김*수', phone: '010-1234-5678', address: '서울 강남구 12', bank: '국민', account: '1', depositor: 'a', price: '1' } });
    assert.strictEqual(m.ok, false);
    assert.strictEqual(m.code, 'MASKED_INFO_REMAINS');
    assert.strictEqual(m.error, '가려진(*) 글자를 실제 정보로 채워 주세요');
    const m2 = await manual.submitExternalOrder({ sheetId: 's', tabName: 't', fields: { recipient: '김민수', phone: '010-xxxx-5678', address: '서울 강남구 12', bank: '국민', account: '1', depositor: 'a', price: '1' } });
    assert.strictEqual(m2.code, 'MASKED_INFO_REMAINS', '연락처의 x 도 가림');
    // (가림 없는 실제 값은 이 거절에 걸리지 않는다 — hasMask 표본이 보장하고, 시험이 주문을 실제로 쓰지 않도록 여기서는 보내지 않는다)
  });

  await pool.query(`INSERT INTO reviewer_delivery_addresses (owner_reviewer_id, recipient, address, address_key, source) VALUES ($1,'옛받는분','서울 종로구 옛주소 7','서울 종로구 옛주소 7','fold')`, [A]);

  await test('옛 줄이 그대로 목록에 보인다(연락처 없음 · 가림 아님)', async () => {
    const out = await sd.list(A, selfKey);
    assert.strictEqual(out.items.length, 1);
    assert.strictEqual(out.items[0].recipient, '옛받는분');
    assert.strictEqual(out.items[0].phone, '');
    assert.deepStrictEqual(out.items[0].needsFix, []);
    assert.strictEqual(out.max, 5);
  });

  let firstId;
  await test('저장 → 목록 맨 위 · 같은 받는분+주소는 한 줄(연락처만 갱신)', async () => {
    const out = await sd.create(A, selfKey, { recipient: '김민수', phone: '010-1234-5678', address: '서울 강남구 테헤란로 12, 101동 202호' });
    firstId = out.id;
    assert.strictEqual(out.items.length, 2);
    assert.strictEqual(out.items[0].recipient, '김민수');
    assert.strictEqual(out.items[0].phone, '01012345678');
    const again = await sd.create(A, selfKey, { recipient: '김민수', phone: '010-9999-0000', address: '서울 강남구 테헤란로 12, 101동 202호' });
    assert.strictEqual(again.items.length, 2, '한 줄');
    assert.strictEqual(again.items[0].phone, '01099990000');
  });

  await test('가림(*) 값은 저장하지 않는다 — 한 문장 · 칸 이름', async () => {
    for (const bad of [{ recipient: '김*수', phone: '010-1234-5678', address: '서울 강남구 12' }, { recipient: '김민수', phone: '010-****-5678', address: '서울 강남구 12' }, { recipient: '김민수', phone: '010-1234-5678', address: '서울 강남구 ***동 12' }]) {
      await assert.rejects(() => sd.create(A, selfKey, bad), (e) => e.code === 'MASKED_INFO_REMAINS' && e.message === '가려진(*) 글자를 실제 정보로 채워 주세요' && e.status === 400 && !!e.field);
    }
    // 영문 x·가운뎃점이 든 정상 주소는 저장된다(오탐 없음)
    const ok = await sd.create(A, selfKey, { recipient: '박오탐', phone: '010-7777-1111', address: '서울 BOX타워 3층 · 광주·전남' });
    assert(ok.items.some((i) => i.recipient === '박오탐'));
    await sd.remove(A, selfKey, ok.id);
  });

  await test('고치기 — 같은 줄이 바뀐다 · 옛 줄(fold)의 연락처만 고치면 줄은 fold 그대로(명의 확인 근거 불변 — 값을 바꾸는 고치기는 reviewerSavedDeliveryEvidence 가 본다)', async () => {
    const out = await sd.update(A, selfKey, firstId, { recipient: '김민수', phone: '010-1234-5678', address: '서울 강남구 테헤란로 99' });
    const row = out.items.find((i) => i.id === firstId);
    assert.strictEqual(row.address, '서울 강남구 테헤란로 99');
    assert.strictEqual(out.items.length, 2);
    const old = out.items.find((i) => i.recipient === '옛받는분');
    const fixed = await sd.update(A, selfKey, old.id, { recipient: '옛받는분', phone: '010-3000-4000', address: '서울 종로구 옛주소 7' });
    assert.strictEqual(fixed.items.find((i) => i.id === old.id).phone, '01030004000');
    const { rows: [src] } = await pool.query('SELECT source FROM reviewer_delivery_addresses WHERE id = $1', [old.id]);
    assert.strictEqual(src.source, 'fold', '결정 475 보강 — fold 줄은 고쳐도 출처가 바뀌지 않는다(바뀌면 승인 증명이 낡아진다)');
    await assert.rejects(() => sd.update(A, selfKey, firstId, { recipient: '옛받는분', phone: '010-3000-4000', address: '서울 종로구 옛주소 7' }), (e) => e.code === 'SAVED_DELIVERY_DUPLICATE');
    await assert.rejects(() => sd.update(A, selfKey, firstId, { recipient: '김*수', phone: '010-1234-5678', address: '서울 강남구 테헤란로 99' }), (e) => e.code === 'MASKED_INFO_REMAINS');
  });

  await test('5개까지 — 6번째는 거절(안내 문구) · 지우면 다시 저장 가능', async () => {
    const mkRow = (i) => ({ recipient: '채움' + i, phone: '010-4000-000' + i, address: '서울 채움구 ' + i + '번지 1' });
    let out = await sd.list(A, selfKey);
    for (let i = out.items.length; i < 5; i++) out = await sd.create(A, selfKey, mkRow(i));
    assert.strictEqual(out.items.length, 5);
    await assert.rejects(() => sd.create(A, selfKey, mkRow(9)), (e) => e.code === 'SAVED_DELIVERY_FULL' && e.status === 409 && /5개까지/.test(e.message));
    // 같은 줄 갱신은 가득 차도 된다
    const upd = await sd.create(A, selfKey, { recipient: '김민수', phone: '010-1234-0000', address: '서울 강남구 테헤란로 99' });
    assert.strictEqual(upd.items.length, 5);
    out = await sd.remove(A, selfKey, out.items[4].id);
    assert.strictEqual(out.items.length, 4);
    out = await sd.create(A, selfKey, mkRow(9));
    assert.strictEqual(out.items.length, 5);
  });

  await test('다른 리뷰어·다른 명의 접근 0 — 남의 줄 번호로는 고치기·지우기 404, 목록에도 안 보인다', async () => {
    const mine = (await sd.list(A, selfKey)).items[0];
    await assert.rejects(() => sd.update(B, bKey, mine.id, { recipient: '해킹', phone: '010-0000-1111', address: '서울 해킹구 1' }), (e) => e.code === 'SAVED_DELIVERY_NOT_FOUND' && e.status === 404);
    await assert.rejects(() => sd.remove(B, bKey, mine.id), (e) => e.code === 'SAVED_DELIVERY_NOT_FOUND');
    // 명의 키가 같은 글자('self')여도 그 리뷰어 자신의 것으로만 풀린다 — A 의 줄은 B 의 목록에 없다
    assert.strictEqual((await sd.list(B, selfKey)).items.some((i) => i.id === mine.id), false);
    // A 의 타계정 키로 B 가 접근하면 B 의 명의가 아니다
    await assert.rejects(() => sd.list(B, subKey), (e) => e.code === 'IDENTITY_NOT_FOUND');
    await assert.rejects(() => sd.create(B, subKey, { recipient: 'x', phone: '010-1111-2222', address: '서울 어딘가 1' }), (e) => e.code === 'IDENTITY_NOT_FOUND');
    assert.strictEqual((await sd.list(B, bKey)).items.length, 0);
    const { rows: [still] } = await pool.query('SELECT 1 AS n FROM reviewer_delivery_addresses WHERE id = $1', [mine.id]);
    assert(still, '남의 줄은 그대로');
    // 같은 소유자의 다른 명의(타계정) 범위로도 안 보이고 안 고쳐진다
    assert.strictEqual((await sd.list(A, subKey)).items.length, 0);
    await assert.rejects(() => sd.update(A, subKey, mine.id, { recipient: '김민수', phone: '010-1234-5678', address: '서울 강남구 테헤란로 99' }), (e) => e.code === 'SAVED_DELIVERY_NOT_FOUND');
    await assert.rejects(() => sd.remove(A, subKey, mine.id), (e) => e.code === 'SAVED_DELIVERY_NOT_FOUND');
  });

  await test('타계정은 자기 범위에 따로 5개 — 본계정 줄이 섞이지 않는다', async () => {
    const out = await sd.create(A, subKey, { recipient: '라마바' + tag, phone: '010-5555-0001', address: '부산 해운대구 새주소 3' });
    assert.strictEqual(out.items.length, 1);
    assert.strictEqual((await sd.list(A, selfKey)).items.length, 5);
    // 같은 받는분+주소가 다른 명의에 이미 있으면 거절(색인 하나 · 섞이지 않음)
    await assert.rejects(() => sd.create(A, selfKey, { recipient: '라마바' + tag, phone: '010-5555-0001', address: '부산 해운대구 새주소 3' }), (e) => ['SAVED_DELIVERY_DUPLICATE', 'SAVED_DELIVERY_FULL'].includes(e.code));
  });

  await test('명의 확인이 읽는 줄(loadDeliveryAddresses)은 옛 정리(fold) 줄만 — 저장·고치기·지우기가 승인 증명을 흔들지 않는다', async () => {
    // 위에서 옛 줄을 고쳐 사용자 줄이 됐으니, 새 fold 줄 하나를 만들어 확인
    await pool.query(`INSERT INTO reviewer_delivery_addresses (owner_reviewer_id, recipient, address, address_key, source) VALUES ($1,'정리받는분','서울 정리구 9','서울 정리구 9','fold')`, [B]);
    const evidenceB = await fold.loadDeliveryAddresses(pool, B);
    assert.deepStrictEqual(evidenceB.map((x) => x.recipient), ['정리받는분']);
    const before = JSON.stringify(await fold.loadDeliveryAddresses(pool, B));
    await sd.create(B, bKey, { recipient: '새저장', phone: '010-8888-9999', address: '서울 새저장구 1' });
    assert.strictEqual(JSON.stringify(await fold.loadDeliveryAddresses(pool, B)), before, '사용자 저장은 명의 확인 근거를 바꾸지 않는다');
    const evidenceA = await fold.loadDeliveryAddresses(pool, A);
    assert(!evidenceA.some((x) => x.recipient === '김민수'), '사용자 줄 미포함');
  });

  await test('정리(fold)의 ON CONFLICT 는 사용자 줄을 가져가지 않는다', async () => {
    const { rowCount } = await pool.query(
      `INSERT INTO reviewer_delivery_addresses (owner_reviewer_id, recipient, address, address_key, source, decision_id)
       VALUES ($1,'새저장','서울 새저장구 1','서울 새저장구 1','fold', NULL)
       ON CONFLICT (owner_reviewer_id, address_key, recipient) DO UPDATE SET decision_id = EXCLUDED.decision_id
        WHERE reviewer_delivery_addresses.source = 'fold' AND (reviewer_delivery_addresses.decision_id IS NULL)
       RETURNING id`, [B]);
    assert.strictEqual(rowCount, 0, '사용자 줄은 갱신되지 않음');
  });

  await test('가림이 남은 옛 줄은 지우지 않고 읽을 때 「보완 필요」(needsFix)로 표시한다', async () => {
    await pool.query(`INSERT INTO reviewer_delivery_addresses (owner_reviewer_id, recipient, phone, address, address_key, source, scope_key) VALUES ($1,'김*수','01012345678','서울 ***동 1','서울 ***동 1','user','self')`, [B]);
    const out = await sd.list(B, bKey);
    const star = out.items.find((i) => i.recipient === '김*수');
    assert(star, '지우지 않았다');
    assert.deepStrictEqual(star.needsFix, ['recipient', 'address']);
    // 고치면 풀린다
    const fixed = await sd.update(B, bKey, star.id, { recipient: '김민수', phone: '010-1234-5678', address: '서울 강남구 1번지 5' });
    assert.deepStrictEqual(fixed.items.find((i) => i.id === star.id).needsFix, []);
  });

  await test('내정보 저장 — 새 별표 주소는 거절 · 기존에 저장된 별표 주소 그대로면 통과(막다른 길 없음)', async () => {
    const subs0 = (await pool.query('SELECT sub_accounts FROM reviewers WHERE id = $1', [B])).rows[0].sub_accounts;
    const star = [{ name: '타계정' + tag, phone: '010-6666-' + tag.slice(0, 4), address: '서울 ***동 ****호' }];
    const bad = await reviewerService.handleReviewerProfile({ action: 'saveSubAccounts', phone8: ('010-2222-' + tag.slice(0, 4)).replace(/\D/g, '').slice(-8), subAccounts: JSON.stringify(star) });
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.code, 'MASKED_INFO_REMAINS');
    assert.strictEqual(bad.error, '가려진(*) 글자를 실제 정보로 채워 주세요');
    assert.deepStrictEqual((await pool.query('SELECT sub_accounts FROM reviewers WHERE id = $1', [B])).rows[0].sub_accounts, subs0, '쓰기 0');
    // 이미 별표가 저장된 상태(옛 데이터)를 흉내
    await pool.query('UPDATE reviewers SET sub_accounts = $2::jsonb WHERE id = $1', [B, JSON.stringify(star)]);
    const same = await reviewerService.handleReviewerProfile({ action: 'saveSubAccounts', phone8: ('010-2222-' + tag.slice(0, 4)).replace(/\D/g, '').slice(-8), subAccounts: JSON.stringify([{ ...star[0], bankName: '국민' }]) });
    assert.strictEqual(same.ok, true, '기존 별표 그대로 두고 다른 칸만 고치는 저장은 통과');
    const changed = await reviewerService.handleReviewerProfile({ action: 'saveSubAccounts', phone8: ('010-2222-' + tag.slice(0, 4)).replace(/\D/g, '').slice(-8), subAccounts: JSON.stringify([{ ...star[0], address: '서울 ○○동 5' }]) });
    assert.strictEqual(changed.ok, false, '다른 가림 값으로 바꾸는 것은 거절');
    const fixedOk = await reviewerService.handleReviewerProfile({ action: 'saveSubAccounts', phone8: ('010-2222-' + tag.slice(0, 4)).replace(/\D/g, '').slice(-8), subAccounts: JSON.stringify([{ ...star[0], address: '서울 강남구 테헤란로 5' }]) });
    assert.strictEqual(fixedOk.ok, true, '실제 값으로 고치면 통과');
    // 본계정 주소
    const p8 = ('010-2222-' + tag.slice(0, 4)).replace(/\D/g, '').slice(-8);
    const addrBad = await reviewerService.handleReviewerProfile({ action: 'saveAddress', phone8: p8, address: '대구 ***동 1' });
    assert.strictEqual(addrBad.ok, false);
    assert.strictEqual(addrBad.code, 'MASKED_INFO_REMAINS');
    const addrOk = await reviewerService.handleReviewerProfile({ action: 'saveAddress', phone8: p8, address: '대구 수성구 1' });
    assert.strictEqual(addrOk.ok, true);
  });

  await test('http 라우터 — 로그인표 없이 401 · 표가 있으면 본인 것만 · 다른 사람 표로는 남의 줄 못 지움', async () => {
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/reviewer', require('../src/routes/reviewer.routes'));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/reviewer`;
    const call = async (method, p, token, body) => {
      const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { 'x-reviewer-token': token } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };
    try {
      const tokA = issueReviewerSession({ ownerReviewerId: A, loginName: '가나다' + tag, loginPhone8: '11111111' });
      const tokB = issueReviewerSession({ ownerReviewerId: B, loginName: '사아자' + tag, loginPhone8: '22222222' });
      assert.strictEqual((await call('GET', '/saved-delivery?identityKey=' + encodeURIComponent(selfKey))).status, 401);
      const listA = await call('GET', '/saved-delivery?identityKey=' + encodeURIComponent(selfKey), tokA);
      assert.strictEqual(listA.status, 200);
      assert.strictEqual(listA.data.items.length, 5);
      const target = listA.data.items[0].id;
      const evil = await call('DELETE', '/saved-delivery/' + target, tokB, { identityKey: bKey });
      assert.strictEqual(evil.status, 404);
      const evil2 = await call('PATCH', '/saved-delivery/' + target, tokB, { identityKey: selfKey, recipient: 'x', phone: '010-1111-2222', address: '서울 어딘가 1' });
      assert.strictEqual(evil2.status, 404);
      assert.strictEqual((await call('GET', '/saved-delivery?identityKey=' + encodeURIComponent(selfKey), tokA)).data.items.length, 5, '남의 요청으로 안 지워짐');
      const created = await call('POST', '/saved-delivery', tokA, { identityKey: selfKey, recipient: '여섯째', phone: '010-1212-3434', address: '서울 여섯째구 6' });
      assert.strictEqual(created.status, 409);
      assert.strictEqual(created.data.code, 'SAVED_DELIVERY_FULL');
      const masked = await call('POST', '/saved-delivery', tokB, { identityKey: bKey, recipient: '김*수', phone: '010-1212-3434', address: '서울 여섯째구 6' });
      assert.strictEqual(masked.status, 400);
      assert.strictEqual(masked.data.error, '가려진(*) 글자를 실제 정보로 채워 주세요');
      const del = await call('DELETE', '/saved-delivery/' + target, tokA, { identityKey: selfKey });
      assert.strictEqual(del.status, 200);
      assert.strictEqual(del.data.items.length, 4);
      // 응답·기록에 다른 사람 정보 없음
      assert(!JSON.stringify(del.data).includes('새저장'));
    } finally { await new Promise((r) => server.close(r)); }
  });

  // 시험이 만든 리뷰어 정리(감사 기록 줄이 붙어 있으면 먼저 지운다 — 시험용 DB 전용)
  try {
    await pool.query('DELETE FROM reviewer_account_change_audit WHERE reviewer_id = ANY($1::uuid[])', [[A, B]]);
    await pool.query('DELETE FROM reviewers WHERE id = ANY($1::uuid[])', [[A, B]]);
  } catch (e) { console.log('  (정리 생략: ' + (e.code || e.message) + ')'); }
  await pool.end();
  console.log(`\n${passed} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
