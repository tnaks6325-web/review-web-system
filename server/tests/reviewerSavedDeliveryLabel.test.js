'use strict';
/*
 * 저장된 배송정보 별명(결정 480 · migration 238) — PGlite 실제 SQL · 외부 호출 0 · CI 에서 돈다.
 *   ① 별명 저장·표시 · 10자 상한 · 빈 글자 = 지우기
 *   ② 본문에 label 칸이 없으면(옛 화면 · [＋ 저장] · 지난 주문 [저장]) 있던 별명을 그대로 둔다(배포 스큐)
 *   ③ 별명은 명의 확인 근거(profileHash)에 들어가지 않는다 — fold 줄도 별명만 제자리에서 바뀌고 증명은 불변
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { PGlite } = require('@electric-sql/pglite');
const sd = require('../src/services/reviewerSavedDelivery.service');
const fold = require('../src/services/reviewerIdentityFold.service');
const roi = require('../src/services/reviewerOrderIdentity.service');

let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log('  ✓ ' + name); };
const OWNER = '11111111-1111-4111-8111-111111111111';
const ROOT = path.resolve(__dirname, '..');

(async () => {
  const pg = new PGlite();
  const db = { query: (...a) => pg.query(...a) };
  const mig = fs.readFileSync(path.join(ROOT, 'migrations', '238_reviewer_saved_delivery_label.sql'), 'utf8');
  await pg.exec(`
    CREATE TABLE reviewers(id uuid PRIMARY KEY);
    CREATE TABLE reviewer_identity_decisions(id bigserial PRIMARY KEY, undone_at timestamptz);
    CREATE TABLE reviewer_delivery_addresses(
      id bigserial PRIMARY KEY, owner_reviewer_id uuid NOT NULL REFERENCES reviewers(id) ON DELETE CASCADE,
      recipient text NOT NULL DEFAULT '', address text NOT NULL, address_key text NOT NULL,
      source text NOT NULL DEFAULT 'fold' CHECK (source IN ('fold','user')),
      decision_id bigint REFERENCES reviewer_identity_decisions(id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      phone text NOT NULL DEFAULT '', scope_key text NOT NULL DEFAULT 'self', updated_at timestamptz, hidden_at timestamptz, prior_scope_key text);
    CREATE UNIQUE INDEX uq_rda ON reviewer_delivery_addresses (owner_reviewer_id, address_key, recipient);
    INSERT INTO reviewers VALUES ('${OWNER}');
    INSERT INTO reviewer_delivery_addresses (owner_reviewer_id, recipient, address, address_key, source) VALUES ('${OWNER}', '옛줄', '서울 옛구 1', '서울 옛구 1', 'fold');`);
  await pg.exec(mig);   // 옛 행이 있는 표에 그대로 얹힌다(가산 · 기본값 '')
  await pg.exec(mig);   // 두 번 돌려도 된다(멱등)

  const V = (o) => sd.validateInput(o);
  const list = async () => (await sd.listForScope(db, OWNER, 'self')).items;
  const byRec = async (r) => (await list()).find((x) => x.recipient === r);
  const hash = async () => roi._test.profileHash({ identityKey: 'self', name: '김본인', phone: '010-1111-2222', address: '서울 본계정 1', deliveryAddresses: await fold.loadDeliveryAddresses(db, OWNER) });

  await test('⓪ migration 238 — 가산만 · 옛 줄은 별명 없음 · 필수 스키마에 등록', async () => {
    assert.ok(/ADD COLUMN IF NOT EXISTS label TEXT NOT NULL DEFAULT ''/.test(mig));
    assert.ok(!/DROP|UPDATE |DELETE/i.test(mig.replace(/--.*$/gm, '')), '기존 칸·행을 건드리지 않는다');
    assert.strictEqual((await byRec('옛줄')).label, '');
    assert.ok(/\['reviewer_delivery_addresses', 'label'\]/.test(fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')));
  });

  await test('① 저장하면 별명이 목록에 나온다 · 상한 10자 · 앞뒤 빈칸 정리', async () => {
    assert.strictEqual(sd.LABEL_MAX, 10);
    await sd.createInScope(db, OWNER, 'self', V({ label: '  세희1대구 ', recipient: '김세희', phone: '010-1234-5678', address: '대구 수성구 1' }));
    assert.strictEqual((await byRec('김세희')).label, '세희1대구');
    assert.throws(() => V({ label: '열한글자짜리의별명이다', recipient: 'a', phone: '01012345678', address: '서울 어디 1' }), (e) => e.field === 'label' && /10자/.test(e.message) && e.status === 400);
    assert.doesNotThrow(() => V({ label: '열글자짜리의별명이다', recipient: 'a', phone: '01012345678', address: '서울 어디 1' }));
  });

  await test('② 칸이 없으면(옛 화면 · [＋ 저장]) 있던 별명 그대로 — 저장·고치기 모두', async () => {
    await sd.createInScope(db, OWNER, 'self', V({ recipient: '김세희', phone: '010-9999-0000', address: '대구 수성구 1' }));
    assert.deepStrictEqual([(await byRec('김세희')).label, (await byRec('김세희')).phone], ['세희1대구', '01099990000'], '같은 받는 분·주소 다시 저장 = 연락처만');
    const id = (await byRec('김세희')).id;
    await sd.updateInScope(db, OWNER, 'self', id, V({ recipient: '김세희', phone: '010-9999-0000', address: '대구 수성구 2' }));
    assert.strictEqual((await byRec('김세희')).label, '세희1대구', '옛 화면이 고쳐도 별명이 안 지워진다');
    await sd.updateInScope(db, OWNER, 'self', id, V({ label: '세희2부천', recipient: '김세희', phone: '010-9999-0000', address: '대구 수성구 2' }));
    assert.strictEqual((await byRec('김세희')).label, '세희2부천');
    await sd.updateInScope(db, OWNER, 'self', id, V({ label: '', recipient: '김세희', phone: '010-9999-0000', address: '대구 수성구 2' }));
    assert.strictEqual((await byRec('김세희')).label, '', '빈 글자 = 지우기');
  });

  await test('③ fold 줄(명의 확인 근거) — 별명만 바꾸면 제자리 · 출처 fold · profileHash 불변', async () => {
    const h0 = await hash();
    const id = (await byRec('옛줄')).id;
    await sd.updateInScope(db, OWNER, 'self', id, V({ label: '본가', recipient: '옛줄', phone: '010-5555-6666', address: '서울 옛구 1' }));
    const row = (await pg.query('SELECT source, label, hidden_at FROM reviewer_delivery_addresses WHERE id = $1', [id])).rows[0];
    assert.deepStrictEqual({ ...row }, { source: 'fold', label: '본가', hidden_at: null });
    assert.strictEqual(await hash(), h0, '별명은 승인 증명에 안 들어간다');
    assert.ok(!/label/.test(fold.loadDeliveryAddresses.toString()), '명의 확인 근거는 별명을 읽지 않는다');
  });

  await test('③ fold 줄을 다른 값으로 고치면 새 사용자 줄이 별명을 이어받는다(칸 없음) · 증명 불변', async () => {
    const h0 = await hash();
    const id = (await byRec('옛줄')).id;
    const r = await sd.updateInScope(db, OWNER, 'self', id, V({ recipient: '옛줄', phone: '010-5555-6666', address: '서울 새구 9' }));
    assert.notStrictEqual(r.id, id);
    assert.strictEqual((await byRec('옛줄')).label, '본가');
    assert.strictEqual(await hash(), h0);
  });

  await test('④ 응답에 labelMax — 화면은 이 값이 있을 때만 별명 칸을 보인다(옛 서버면 칸 없음)', async () => {
    const svc = fs.readFileSync(path.join(ROOT, 'src', 'services', 'reviewerSavedDelivery.service.js'), 'utf8');
    assert.strictEqual((svc.match(/labelMax: LABEL_MAX/g) || []).length, 4, 'list·create·update·remove');
    assert.ok(/labelMax: sd\.LABEL_MAX/.test(fs.readFileSync(path.join(ROOT, 'src', 'services', 'reviewerOrderIdentity.service.js'), 'utf8')), '구매양식 첫 응답');
  });

  await test('⑤ 화면 — 이름표는 textContent · 별명 칸은 labelMax 있을 때만 · 별명은 고치기 칸에서만 보낸다', async () => {
    const SA = fs.readFileSync(path.join(ROOT, '..', 'frontend', 'js', 'search-app.js'), 'utf8');
    const CSS = fs.readFileSync(path.join(ROOT, '..', 'frontend', 'css', 'search.css'), 'utf8');
    assert.ok(/lb\.className = "of-sd-label"; lb\.textContent = item\.label;/.test(SA), '별명은 글자로만(HTML 해석 금지)');
    assert.ok(/if \(_savedDelivery\.labelMax > 0\) box\.append\(mk\("label", "별명 \(선택\)"/.test(SA), '옛 서버(labelMax 없음)면 칸을 숨긴다');
    assert.ok(/labelMax: Number\(data\.savedDelivery\.labelMax\) \|\| 0/.test(SA) && /labelMax: Number\(data\.labelMax\) \|\| _savedDelivery\.labelMax/.test(SA));
    assert.ok(/label: labelEl \? labelEl\.value : undefined/.test(SA), '고치기 저장만 별명을 싣는다');
    assert.ok(/if \(v\.label !== undefined && _savedDelivery\.labelMax > 0\)/.test(SA), '칸이 없으면 label 을 안 보낸다(서버가 있던 별명 유지)');
    assert.ok(/label: get\("label"\), recipient: get\("recipient"\)/.test(SA), '다시 그려도 치던 별명 보존');
    const css = (CSS.match(/\.of-sd-row \.of-order-info-top>span\.of-sd-label\{[^}]*\}/) || [''])[0];
    assert.ok(/background:rgba\(31,79,163,\.10\)/.test(css) && /color:#1f4fa3/.test(css) && /font-weight:(?:700|800)/.test(css), '한 가지 색(짙은 파랑 — 결정 541 · 종전 맥 파랑) · 글자만 진하게');
    assert.ok(/js\/search-app\.js\?v=20261209-rverr-mask2-cls-sdlabel/.test(fs.readFileSync(path.join(ROOT, '..', 'frontend', 'search.html'), 'utf8')), '캐시 꼬리표');
  });

  console.log('reviewerSavedDeliveryLabel: ' + passed + ' passed');
})().catch((e) => { console.error(e); process.exit(1); });
