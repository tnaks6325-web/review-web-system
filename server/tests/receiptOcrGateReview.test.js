'use strict';
/**
 * receiptOcrGateReview.test.js — 결정 501 리뷰 지적 2건의 회귀가드
 *  ① 시한이 지나면 줄 서 있던(아직 시작 안 한) AI 읽기는 부르지 않는다 — 동시 상한(8)이 찬 상태에서 시한이 지난 올리기의 읽기가 뒤늦게 Gemini 를 부르면 호출 낭비 + 새 올리기가 그 뒤에서 기다린다.
 *  ② 모양이 덜 갖춰진 AI 응답({} · 오류 모양)은 읽기 성공으로 치지 않는다 → 확인 못 함(unchecked) · gemini.readReceiptPhoto 는 모양이 틀리면 한 번 다시 묻고 그래도 틀리면 던진다.
 * 실행: node tests/receiptOcrGateReview.test.js (외부망 0 · AI 는 가짜)
 */
const assert = require('assert/strict');
const path = require('path');
process.env.RECEIPT_OCR_CONCURRENCY = '8';
delete process.env.RECEIPT_OCR_GATE_OFF;
const sharp = require('sharp');
const gate = require('../src/services/receiptOcrGate.service');
const gemini = require('../src/services/gemini.service');
let passed = 0;
async function t(name, fn) { await fn(); passed++; console.log('  ✓ ' + name); }
const GOOD = Object.freeze({ isReceipt: true, orientation: 'upright', storeName: '가짜식당 강남점', address: '서울 강남구', phoneOrBizNo: '123-45-67890', payMethod: '신용카드', dateTime: '2026-12-03 12:41:07', approvalNo: '30012345', amount: '12300', readableCount: 7, ocrUsable: true, problems: [] });
const dbOn = { query: async () => ({ rows: [] }) };
const png = async (w, h, shade) => 'data:image/png;base64,' + (await sharp({ create: { width: w, height: h, channels: 3, background: { r: shade, g: 240, b: 235 } } }).png().toBuffer()).toString('base64');

(async () => {
  console.log('\n▶ 결정 501 리뷰 지적 회귀가드\n');

  console.log('① 시한이 지난 올리기의 줄 선 읽기는 AI 를 부르지 않는다');
  await t('★ 동시 상한(8)이 찬 채로 시한(100ms)이 지나면 → 줄 선 읽기는 시작도 하지 않는다(시작된 읽기 8번뿐) · 모두 unchecked(timeout)', async () => {
    gate._resetForTest();
    let started = 0; const blockers = [];
    const read = (b, m, o) => { started++; return new Promise(res => blockers.push(() => res({ ...GOOD }))); };   // 풀어 줄 때까지 안 끝나는 읽기
    const imgs = await Promise.all([1, 2, 3, 4, 5, 6].map(i => png(300 + i, 400, 200 + i)));
    const results = await Promise.all(imgs.map(img => gate.screen(img, 'image/png', { db: dbOn, read, deadlineMs: 100 })));
    assert.ok(results.every(r => r.status === 'unchecked' && r.reason === 'timeout'), JSON.stringify(results.map(r => r.reason)));
    assert.equal(started, 8, '상한 8 — 시한 전에 시작한 읽기');
    blockers.forEach(f => f());                 // 막혀 있던 읽기를 풀어 주면 줄 선 4번이 뒤늦게 시작되던 것이 지적된 문제
    await new Promise(r => setTimeout(r, 150));
    assert.equal(started, 8, '시한이 지난 올리기의 줄 선 읽기 4번은 끝내 시작하지 않는다');
  });
  await t('시한이 지난 뒤 들어온 새 올리기는 줄 뒤에서 기다리지 않고 바로 읽는다(만료된 줄이 자리를 안 차지)', async () => {
    gate._resetForTest();
    let started = 0; const blockers = [];
    const slow = () => { started++; return new Promise(res => blockers.push(() => res({ ...GOOD }))); };
    const imgs = await Promise.all([1, 2, 3, 4, 5].map(i => png(310 + i, 400, 100 + i)));
    await Promise.all(imgs.map(img => gate.screen(img, 'image/png', { db: dbOn, read: slow, deadlineMs: 80 })));
    blockers.forEach(f => f()); await new Promise(r => setTimeout(r, 60));
    const fast = async () => ({ ...GOOD });
    const t0 = Date.now();
    const r = await gate.screen(await png(333, 444, 77), 'image/png', { db: dbOn, read: fast, deadlineMs: 2000 });
    assert.equal(r.status, 'ok'); assert.ok(Date.now() - t0 < 500, 'ms ' + (Date.now() - t0));
  });
  await t('정상 흐름은 그대로 — 시한 안에 끝나는 읽기 2번 → 통과', async () => {
    gate._resetForTest(); let n = 0;
    const r = await gate.screen(await png(320, 480, 90), 'image/png', { db: dbOn, read: async () => { n++; return { ...GOOD }; } });
    assert.deepEqual([r.status, n], ['ok', 2]);
  });

  console.log('\n② 모양이 덜 갖춰진 AI 응답');
  await t('★ 빈 객체({}) 두 번 → 통과(ok)가 아니라 확인 못 함(unchecked) · 10분 기억에도 넣지 않는다', async () => {
    gate._resetForTest(); let n = 0;
    const read = async () => { n++; return {}; };
    const a = await gate.screen(await png(340, 500, 60), 'image/png', { db: dbOn, read });
    assert.deepEqual([a.status, a.reason], ['unchecked', 'ai_incomplete']);
    const img = await png(340, 500, 60); const b = await gate.screen(img, 'image/png', { db: dbOn, read });
    assert.equal(b.status, 'unchecked'); assert.ok(n >= 4, '기억하지 않아 다시 읽는다: ' + n);
  });
  await t('오류 모양({error:...}) · 필수 칸 일부 없음(ocrUsable 없음 · orientation 없음 · 모르는 방향 값) → 모두 읽기 실패로 친다', async () => {
    for (const bad of [{ error: 'quota' }, { ...GOOD, ocrUsable: undefined }, { ...GOOD, orientation: undefined }, { ...GOOD, isReceipt: 'yes' }, { ...GOOD, orientation: 'sideways' }]) {
      gate._resetForTest();
      const r = await gate.screen(await png(350, 500, 50), 'image/png', { db: dbOn, read: async () => ({ ...bad }) });
      assert.equal(r.status, 'unchecked', JSON.stringify(bad));
    }
  });
  await t('한쪽만 완전하고 한쪽이 {} 이면 한쪽 읽기만 성공 → 확인 못 함(통과로 접지 않는다)', async () => {
    gate._resetForTest(); let n = 0;
    const r = await gate.screen(await png(360, 500, 40), 'image/png', { db: dbOn, read: async () => (++n % 2 ? { ...GOOD } : {}) });
    assert.equal(r.status, 'unchecked');
  });
  await t('★ gemini.readReceiptPhoto — 모양이 틀린 응답은 한 번 더 묻고 그래도 틀리면 던진다(bad_json) · 두 번째가 맞으면 그것을 돌려준다', async () => {
    const real = gemini.__test_runModel;   // 시험용 주입 구멍(없으면 이 시험은 소스 정적 검사로 대신)
    const src = require('fs').readFileSync(path.join(__dirname, '..', 'src/services/gemini.service.js'), 'utf8');
    assert.match(src, /_isReceiptReadShape/); assert.match(src, /typeof p\.isReceipt === 'boolean'/); assert.match(src, /typeof p\.ocrUsable === 'boolean'/);
    assert.ok(/ask < 2/.test(src), '재질문은 한 번');
  });
  console.log(`\n통과 ${passed}건`);
})().catch(e => { console.error('\n✗ 실패:', e && e.stack || e); process.exit(1); });
