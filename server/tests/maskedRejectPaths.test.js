'use strict';
// 결정 473 — 주문을 받는 모든 서버 입구는 가림(*)이 남은 받는 분·연락처·주소를 거절한다(쓰기 0건 · 한 문장 · 칸 이름).
// 리뷰어가 「저장된 배송정보」·「내 정보」에서 고른 값에 별표가 남아 있어도 같다 — 「이미 저장된 별표 값은 그대로 통과」는 내 정보 저장 화면에만 해당하고 주문에는 해당하지 않는다.
// 오프라인(가짜 DB · 외부 호출 0). 진짜 PG 흐름은 reviewerSavedDelivery.test.js(PGTEST_URL).
process.env.JWT_SECRET = 'masked-reject-paths-test-secret';
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');
const pool = require('../src/db/pool');
const { issueReviewerSession } = require('../src/services/reviewerSession.service');
const MASK_MSG = '가려진(*) 글자를 실제 정보로 채워 주세요';

let passed = 0;
const t = async (name, fn) => { await fn(); passed++; console.log('  ✓ ' + name); };

// ── 가짜 DB: 읽기는 빈 결과(내 정보에 별표 주소가 저장돼 있다고 대답) · 쓰기는 전부 기록 ──
const writes = [];
const OWNER = '11111111-1111-4111-8111-111111111111';
pool.query = async (sql) => {
  const s = String(sql);
  if (/^\s*SELECT status FROM reviewers/i.test(s)) return { rows: [{ status: 'active' }] };
  if (/^\s*(INSERT|UPDATE|DELETE|BEGIN|COMMIT)/i.test(s)) { writes.push(s.replace(/\s+/g, ' ').slice(0, 60)); return { rows: [], rowCount: 0 }; }
  if (/FROM reviewers/i.test(s)) return { rows: [{ id: OWNER, name: '김민수', phone: '01012345678', address: '서울 강남구 ***동 12', sub_accounts: [] }] };
  return { rows: [], rowCount: 0 };
};
pool.connect = async () => ({ query: pool.query, release() {} });

const app = express(); app.use(express.json());
app.use('/api/submit', require('../src/routes/submit.routes'));
app.use((err, req, res, next) => res.status(500).json({ ok: false, error: 'HANDLER_ERROR ' + (err && err.message) }));
let server, base;
const post = (url, body, token) => new Promise((resolve, reject) => {
  const headers = { 'Content-Type': 'application/json', 'X-Real-IP': '30.0.0.' + (1 + Math.floor(Math.random() * 200)) };
  if (token) headers['X-Reviewer-Token'] = token;
  const r = http.request(base + url, { method: 'POST', headers }, (res) => {
    let d = ''; res.on('data', (c) => d += c);
    res.on('end', () => { let j = null; try { j = JSON.parse(d); } catch (_) {} resolve({ status: res.statusCode, j }); });
  });
  r.on('error', reject); r.write(JSON.stringify(body)); r.end();
});
const REAL = { recipient: '김민수', phone: '010-1234-5678', address: '서울 강남구 테헤란로 12, 101동 202호' };
const BAD = [
  ['recipient', { ...REAL, recipient: '김*수' }],
  ['phone', { ...REAL, phone: '010-****-5678' }],
  ['phone', { ...REAL, phone: '010-xxxx-5678' }],
  ['address', { ...REAL, address: '서울 강남구 ***동 12' }],
];

(async () => {
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; r(); }); });
  const token = issueReviewerSession({ ownerReviewerId: OWNER, loginName: '김민수', loginPhone8: '12345678', loginKind: 'self' });
  try {
    // ① 구매양식 제출 — 공고 참여·직접 링크·옛 화면·「내 정보」에서 고른 별표 주소(저장값과 같아도) 모두
    await t('① POST /api/submit/order — 이름·연락처(* x)·주소 어느 칸이든 400 · 한 문장 · 칸 이름 · 쓰기 0건', async () => {
      const w0 = writes.length;
      for (const [field, v] of BAD) {
        const r = await post('/api/submit/order', { sheetId: 's', tabName: 't', orderer: '김민수', loginPhone8: '12345678', ...v }, token);
        assert.strictEqual(r.status, 400, JSON.stringify(r.j)); assert.strictEqual(r.j.code, 'MASKED_INFO_REMAINS'); assert.strictEqual(r.j.field, field); assert.strictEqual(r.j.error, MASK_MSG);
      }
      assert.strictEqual(writes.length, w0, '쓰기 0건: ' + writes.slice(w0).join(' | '));
    });
    await t('② 「내 정보」에 같은 별표 주소가 저장돼 있어도 주문은 거절 — 「이미 저장된 별표는 통과」는 내 정보 저장 화면 전용(주문에는 저장값 예외 없음)', async () => {
      const r = await post('/api/submit/order', { sheetId: 's', tabName: 't', orderer: '김민수', loginPhone8: '12345678', ...REAL, address: '서울 강남구 ***동 12' }, token);   // 가짜 DB 의 내 정보 주소 = 바로 이 값
      assert.strictEqual(r.status, 400); assert.strictEqual(r.j.code, 'MASKED_INFO_REMAINS');
      const sub = fs.readFileSync(path.join(__dirname, '../src/routes/submit.routes.js'), 'utf8');
      const at = sub.indexOf("require('../utils/maskedText').maskedReject({ recipient, phone, address })");
      assert.ok(at > 0 && !/reviewers|sub_accounts|stored|saved/i.test(sub.slice(at - 120, at + 260)), '주문 거절 자리에 저장값 예외가 없다');
    });
    await t('③ 재제출·다시 보내기 — 같은 본문을 되풀이해도 매번 거절(이미 접수 단축 경로가 별표를 통과시키지 않음) · 쓰기 0건', async () => {
      const w0 = writes.length;
      for (let i = 0; i < 3; i++) {
        const r = await post('/api/submit/order', { sheetId: 's', tabName: 't', orderer: '김민수', loginPhone8: '12345678', ...BAD[0][1], campaignApplicationId: '7', campaignHoldToken: 'h', retry: true }, token);
        assert.strictEqual(r.status, 400, JSON.stringify(r.j)); assert.strictEqual(r.j.code, 'MASKED_INFO_REMAINS');
      }
      assert.strictEqual(writes.length, w0);
    });
    await t('④ 별표 자리 맞추기로 펼친 값에 별표가 남아 있으면 거절 · 펼쳐서 별표가 없으면 이 거절에 걸리지 않는다', async () => {
      const mt = require('../src/utils/maskedText');
      assert.ok(mt.maskedReject({ recipient: '김*수', phone: '', address: '' }), '펼치지 못한 값은 거절');
      assert.strictEqual(mt.maskedReject({ recipient: '김민수', phone: '010-1234-5678', address: '서울 강남구 테헤란로 12' }), null, '펼친 뒤 실제 값은 통과');
      const sub = fs.readFileSync(path.join(__dirname, '../src/routes/submit.routes.js'), 'utf8');
      assert.ok(!/maskedCompatible|resolved/.test(sub.slice(sub.indexOf("router.post('/order'"), sub.indexOf("router.post('/order'") + 4000)), '/order 는 펼침을 서버에서 다시 하지 않고 화면이 펼친 값을 받는다(최종 값 = 거절 대상 값)');
    });

    // ⑤ 수동 제출
    await t('⑤ 직원 수동 제출(submitExternalOrder) — 가림이 남으면 거절 · 쓰기 0건 · 실제 값을 넣으면 이 거절에 걸리지 않는다', async () => {
      const manual = require('../src/services/manualOrder.service');
      const w0 = writes.length;
      for (const [field, v] of BAD) {
        const m = await manual.submitExternalOrder({ sheetId: 's', tabName: 't', fields: { ...v, bank: '국민', account: '1', depositor: 'a', price: '1000' } });
        assert.strictEqual(m.ok, false); assert.strictEqual(m.code, 'MASKED_INFO_REMAINS'); assert.strictEqual(m.error, MASK_MSG);
      }
      assert.strictEqual(writes.length, w0);
      const good = await manual.submitExternalOrder({ sheetId: 's', tabName: 't', fields: { ...REAL, bank: '국민', account: '1', depositor: 'a', price: '1000' } }).catch((e) => ({ ok: false, code: 'THROWN', error: String(e && e.message) }));
      assert.notStrictEqual(good.code, 'MASKED_INFO_REMAINS', '실제 값은 가림 거절에 걸리지 않는다(다른 이유로 실패해도 무방 — 가짜 DB)');
    });

    // ⑥ 동시진행 — 리뷰어(구매처별 값) · 직원 대리(부모 칸 + 구매처 칸) · 보완(기존 주문 완성)
    const sub = require('../src/services/dualPurchaseSubmission.service');
    const P = { orderNum: 'ORD1', userId: 'uid', ...REAL, paidAmount: 9000 };
    await t('⑥-1 동시진행 구매처 값(cleanPurchase — 리뷰어 제출 3곳·직원 대리·보완이 모두 이 한 함수를 지난다) — 가림이 남으면 400', async () => {
      for (const [field, v] of BAD) {
        let err; try { sub.cleanPurchase({ ...P, ...v }); } catch (e) { err = e; }
        assert.ok(err && err.code === 'MASKED_INFO_REMAINS' && err.status === 400 && err.message === MASK_MSG, field);
      }
      assert.deepStrictEqual(sub.cleanPurchase(P).recipient, '김민수');
      const src = fs.readFileSync(path.join(__dirname, '../src/services/dualPurchaseSubmission.service.js'), 'utf8');
      assert.strictEqual((src.match(/cleanPurchase\(/g) || []).length >= 4, true, '리뷰어 제출 경로가 모두 cleanPurchase 를 부른다(정의 1 + 호출 3)');
    });
    const dss = require('../src/services/dualStaffSubmission.service');
    const never = new Proxy({}, { get: () => () => { throw new Error('LEAK db'); } });
    const svc = dss.createService({ db: { query: async () => { throw new Error('LEAK db'); } }, runtime: { assertDualChannelReady() {} }, lifecycle: { discoverDualScope: async () => ({ campaignIds: ['c1'] }) } });
    await t('⑥-2 직원 대리 묶음 제출 — 부모 칸(fields)의 별표도 구매처 칸의 별표도 거절 · DB 접근 전(쓰기 0) · 실제 값은 이 거절에 걸리지 않는다', async () => {
      const F = { ...REAL, userId: 'uid', bank: '국민', account: '1', depositor: 'a' };
      for (const [field, v] of BAD) {
        let err; try { await svc.submitStaffBundle({ staff: { name: '직원' }, sheetId: 's', tabName: 't', fields: { ...F, ...v } }); } catch (e) { err = e; }
        assert.ok(err && err.code === 'MASKED_INFO_REMAINS' && err.status === 400, '부모 칸 ' + field + ' — ' + (err && err.code));
      }
      // 빈틈이었던 갈래: 구매처 칸은 모두 실제 값인데 부모 칸(fields)의 이름·연락처만 별표 — 부모 주문행은 fields 값을 그대로 쓰므로 여기서 걸러야 한다
      const CH = (n) => ({ orderNum: n, userId: 'uid', recipient: '김민수', phone: '010-1234-5678', address: '서울 강남구 테헤란로 12', paidAmount: 1000 });
      for (const [field, v] of [['recipient', { recipient: '김*수' }], ['phone', { phone: '010-****-5678' }]]) {
        let e0; try { await svc.submitStaffBundle({ staff: { name: '직원' }, sheetId: 's', tabName: 't', fields: { ...F, ...v }, naver: CH('N1'), coupang: CH('C1') }); } catch (e) { e0 = e; }
        assert.ok(e0 && e0.code === 'MASKED_INFO_REMAINS', '구매처 칸은 실제 값 · 부모 칸 ' + field + ' 만 별표 — ' + (e0 && e0.code));
      }
      // 부모 칸은 실제 값이고 구매처 칸(naver)에만 별표 — 구매처 값은 cleanPurchase 가 거른다
      let err2; try { await svc.submitStaffBundle({ staff: { name: '직원' }, sheetId: 's', tabName: 't', fields: F, naver: { orderNum: 'N1', address: '서울 ***동 1', paidAmount: 1000 }, coupang: { orderNum: 'C1', paidAmount: 1000 } }); } catch (e) { err2 = e; }
      assert.ok(err2 && err2.code === 'MASKED_INFO_REMAINS', '구매처 칸 — ' + (err2 && err2.code));
      let err3; try { await svc.submitStaffBundle({ staff: { name: '직원' }, sheetId: 's', tabName: 't', fields: F, naver: { orderNum: 'N1', paidAmount: 1000 }, coupang: { orderNum: 'C1', paidAmount: 1000 } }); } catch (e) { err3 = e; }
      assert.ok(err3 && err3.code !== 'MASKED_INFO_REMAINS', '실제 값은 가림 거절에 걸리지 않는다(이 뒤 단계에서 다른 이유로 멈춰도 무방): ' + (err3 && err3.code));
    });
    await t('⑥-3 보완(수동제출 보통 주문을 묶음으로 완성) — 입력한 구매처 값에 별표가 남으면 거절 · 직원이 실제 값을 넣으면 통과', async () => {
      const order = { id: '55555555-5555-4555-8555-555555555555', sheet_id: 's', tab_name: 't', gid: '', deleted_at: null, mirror_status: 'pending', purchase_bundle_version: null,
        order_num: 'O1', user_id: 'u', recipient: '김민수', phone: '01012345678', address: '서울 강남구 ***동 1', price: '1000', capture_file_id: 'f1' };
      const db = { query: async (sql) => (/FROM order_submissions WHERE id/.test(String(sql)) ? { rows: [order] } : { rows: [] }) };
      const s2 = dss.createService({ db, runtime: { assertDualChannelReady() {} }, lifecycle: { discoverDualScope: async () => ({ campaignIds: ['c1'] }) } });
      const img = Buffer.from('x').toString('base64');
      // 기존 주문의 주소가 별표(옛 데이터) → 직원이 실제 주소를 넣지 않으면 거절
      let e1; try { await s2.completePlainOrder({ staff: { name: '직원' }, orderSubmissionId: order.id, naver: { imageBase64: img, mimeType: 'image/png', orderNum: 'N1', paidAmount: 500 }, coupang: { orderNum: 'C1', paidAmount: 500 } }); } catch (e) { e1 = e; }
      assert.ok(e1 && e1.code === 'MASKED_INFO_REMAINS', '기존 별표 주소를 그대로 두면 거절: ' + (e1 && e1.code));
      let e2; try { await s2.completePlainOrder({ staff: { name: '직원' }, orderSubmissionId: order.id, naver: { imageBase64: img, mimeType: 'image/png', orderNum: 'N1', address: '서울 강남구 테헤란로 12', paidAmount: 500 }, coupang: { orderNum: 'C1', address: '서울 강남구 테헤란로 12', paidAmount: 500 } }); } catch (e) { e2 = e; }
      assert.ok(!e2 || e2.code !== 'MASKED_INFO_REMAINS', '직원이 실제 주소를 넣으면 이 거절에 걸리지 않는다: ' + (e2 && e2.code));
    });

    // ⑦ 거절 입구 전수(구조) — 주문 INSERT 입구 6곳이 각자 거절을 지난다
    await t('⑦ 주문 행을 만드는 입구 전수 — 각 입구가 가림 거절(maskedReject / cleanPurchase)과 한 파일·한 함수 안에 있다', async () => {
      const rd = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
      const submit = rd('src/routes/submit.routes.js');
      const ord = submit.slice(submit.indexOf("router.post('/order'"));
      assert.ok(ord.indexOf('maskedReject') > 0 && ord.indexOf('maskedReject') < ord.indexOf('createOrderLedgerEntry({'), '/order: 거절이 원장 쓰기보다 앞');
      assert.ok(/maskedReject/.test(rd('src/services/manualOrder.service.js')), '수동 제출');
      assert.ok(/maskedReject/.test(rd('src/services/dualPurchaseSubmission.service.js')), '동시진행(리뷰어·보완)');
      assert.ok(/maskedReject/.test(rd('src/services/dualStaffSubmission.service.js')) && /cleanPurchase/.test(rd('src/services/dualStaffSubmission.service.js')), '직원 대리');
    });
  } finally { await new Promise((r) => server.close(r)); }
  console.log(`\n${passed} passed`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
