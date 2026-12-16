'use strict';
/**
 * receiptOcrGateRotate.test.js — 옆으로 누운/거꾸로 영수증을 서버가 세워서 올린다 (결정 501 확장 · 사용자 확정 2026-12-16 「가로로 누워있는건 너가 세워줄순 없어?」 → ① 자동으로 세운다)
 * 실행: node tests/receiptOcrGateRotate.test.js
 *
 * 규칙
 *  · 두 읽기가 **같은 방향**(top_right = 영수증 위쪽이 사진 오른쪽 → 시계로 270° · top_left → 90° · upside_down → 180°)을 말할 때만 돌린다(EXIF 먼저).
 *  · 돌린 사진으로 **두 번 읽기를 다시** 한다 → 통과면 **돌린 바이트**를 올린다(드라이브·비공개 목록) · 응답 ocr.rotated = 90|180|270.
 *  · 다시 읽어도 못 읽으면 거절 — 이유는 「글자를 읽을 수 없어요」 계열(이미 세웠으니 「세워서 다시」 문장 금지).
 *  · 방향이 엇갈리거나(top_right vs top_left) 옛 방향값(rotated_90 = 방향 모름)이면 돌리지 않고 종전 거절.
 *  · sharp 없음 · 돌리다 오류 · HEIC 등 돌릴 수 없는 형식 · 다시 읽기 실패/시한 초과 = 돌리지 않은 종전 거절(잘못 통과시키지 않는다).
 * AI 는 가짜(사진을 실제로 디코딩해서 빨간 띠(= 영수증 맨 위)가 어느 쪽에 있는지 보고 방향을 답한다 → 돌린 픽셀을 진짜로 검증) · 외부망 0.
 */
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');

process.env.ORDER_INTAKE_KEY = 'test-intake-key';
process.env.JWT_SECRET = 'test-jwt-secret-receipt-ocr-rotate';
delete process.env.RECEIPT_REVIEW_FOLDER_ID;
process.env.AI_REVIEW_FOLDER_ID = 'root-folder-test';
delete process.env.RECEIPT_OCR_GATE_OFF;

const SERVER = path.resolve(__dirname, '..');
let passed = 0;
async function t(name, fn) { await fn(); passed++; console.log('  ✓ ' + name); }
const sharp = require('sharp');
const gate = require('../src/services/receiptOcrGate.service');
const gemini = require('../src/services/gemini.service');

const GOOD = Object.freeze({ isReceipt: true, orientation: 'upright', storeName: '가짜식당 강남점', address: '서울 강남구 테헤란로 1', phoneOrBizNo: '123-45-67890', payMethod: '신용카드', dateTime: '2026-12-03 12:41:07', approvalNo: '30012345', amount: '12300', readableCount: 7, ocrUsable: true, problems: [] });
const rd = (o = {}) => gate.normalizeRead({ ...GOOD, ...o });
const verdict = (a, b) => gate.judgeReads([a, b]);
const dbOn = { query: async () => ({ rows: [] }) };

/** 영수증 모양 시험 사진: 위쪽 20% 가 빨간 띠(= 상호가 있는 맨 위) · 나머지는 흰색 · 폭 W×높이 H 세로 영수증 */
async function receiptPng(W = 300, H = 600) {
  const band = await sharp({ create: { width: W, height: Math.round(H * 0.2), channels: 3, background: '#ff0000' } }).png().toBuffer();
  return sharp({ create: { width: W, height: H, channels: 3, background: '#ffffff' } }).composite([{ input: band, left: 0, top: 0 }]).png().toBuffer();
}
/** 사진 안에서 빨간 띠가 어느 쪽에 있나 → 'top' | 'right' | 'bottom' | 'left' */
async function redSide(buf) {
  const { data, info } = await sharp(buf).removeAlpha().resize({ width: 40, height: 40, fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
  const red = (x, y) => { const i = (y * info.width + x) * 3; return data[i] > 200 && data[i + 1] < 80 && data[i + 2] < 80; };
  const cnt = { top: 0, bottom: 0, left: 0, right: 0 };
  for (let y = 0; y < 40; y++) for (let x = 0; x < 40; x++) if (red(x, y)) { if (y < 8) cnt.top++; if (y >= 32) cnt.bottom++; if (x < 8) cnt.left++; if (x >= 32) cnt.right++; }
  return Object.entries(cnt).sort((a, b) => b[1] - a[1])[0][0];
}
/** 가짜 AI — 보낸 사진을 진짜로 디코딩해 방향을 답한다(눕힌 사진은 못 읽는 것으로 답) */
function fakeAi(extra = {}) {
  const calls = [];
  const fn = async (data, mime) => {
    calls.push({ mime, data });
    const side = await redSide(Buffer.from(data, 'base64'));
    const ori = { top: 'upright', right: 'top_right', left: 'top_left', bottom: 'upside_down' }[side];
    return { ...GOOD, orientation: ori, ...(ori === 'upright' ? {} : { ocrUsable: false, readableCount: 2, problems: ['rotated'] }), ...extra };
  };
  fn.calls = calls; return fn;
}
const asB64 = (buf, mime = 'image/png') => `data:${mime};base64,${buf.toString('base64')}`;

(async () => {
  console.log('\n▶ 눕힌 영수증 자동 세우기 (결정 501 확장)\n');

  console.log('① 판정 표 — 같은 방향일 때만 돌릴 각도(fix)를 낸다');
  await t('top_right 두 번 → 거절(rotated) + fix 270 · top_left → 90 · upside_down → 180', () => {
    for (const [o, deg, reason] of [['top_right', 270, 'rotated'], ['top_left', 90, 'rotated'], ['upside_down', 180, 'upside_down']]) {
      const v = verdict(rd({ orientation: o }), rd({ orientation: o }));
      assert.deepEqual([v.status, v.reason, v.fix], ['rejected', reason, deg], o);
    }
  });
  await t('★ 방향이 엇갈리면(top_right vs top_left · vs upside_down) 돌리지 않는다 — fix 없음(종전 거절)', () => {
    for (const [a, b] of [['top_right', 'top_left'], ['top_right', 'upside_down'], ['upside_down', 'top_left']]) {
      const v = verdict(rd({ orientation: a }), rd({ orientation: b }));
      assert.equal(v.status, 'rejected'); assert.equal(v.fix, undefined, a + ' vs ' + b);
    }
  });
  await t('옛 방향값(rotated_90 = 방향 모름)은 거절은 하되 돌리지 않는다 · 한쪽만 눕다고 하면 통과(종전)', () => {
    const v = verdict(rd({ orientation: 'rotated_90' }), rd({ orientation: 'rotated_90' }));
    assert.deepEqual([v.status, v.reason, v.fix], ['rejected', 'rotated', undefined]);
    assert.equal(verdict(rd({ orientation: 'top_right' }), rd()).status, 'ok');
  });
  await t('새 문장: 세운 뒤에도 못 읽은 거절은 「세워서 다시」 문장을 쓰지 않는다(MESSAGES.unreadable) · 세웠다는 표시 문구가 있다', () => {
    assert.equal(gate.MESSAGES.unreadable, '글자를 읽을 수 없어요 — 흔들리지 않게 영수증만 크게 다시 찍어 주세요');
    assert.ok(!/세워서/.test(gate.MESSAGES.unreadable));
  });

  console.log('\n② screen() — 세운 뒤 다시 읽기 · 돌린 바이트');
  await t('★★ 90° 눕힌 사진(위쪽이 오른쪽) → 서버가 세워서(rotated 270) 통과 · 돌린 사진의 위쪽이 진짜 위 · AI 는 처음 2번 + 세운 뒤 2번 = 4번', async () => {
    gate._resetForTest();
    const upright = await receiptPng(300, 600);
    const lying = await sharp(upright).rotate(90).png().toBuffer();   // 시계 90° → 영수증 위쪽이 사진 오른쪽
    assert.equal(await redSide(lying), 'right');
    const read = fakeAi();
    const r = await gate.screen(asB64(lying), 'image/png', { db: dbOn, read });
    assert.deepEqual([r.run, r.status, r.rotated], [true, 'ok', 270], JSON.stringify({ s: r.status, reason: r.reason }));
    assert.equal(read.calls.length, 4);
    assert.ok(r.image && r.image.base64 && r.image.mime === 'image/png');
    const out = Buffer.from(r.image.base64, 'base64');
    assert.equal(await redSide(out), 'top', '돌린 바이트의 영수증 위쪽이 사진 위쪽');
    const m = await sharp(out).metadata(); assert.deepEqual([m.width, m.height], [300, 600], '세로 영수증 모양으로 복원');
  });
  await t('top_left(위쪽이 왼쪽 · 시계 270° 눕힘) → 90° 돌려 통과 · 거꾸로(180°) → 180° 돌려 통과', async () => {
    gate._resetForTest();
    const upright = await receiptPng(300, 600);
    const left = await sharp(upright).rotate(270).png().toBuffer(); assert.equal(await redSide(left), 'left');
    const a = await gate.screen(asB64(left), 'image/png', { db: dbOn, read: fakeAi() });
    assert.deepEqual([a.status, a.rotated], ['ok', 90]); assert.equal(await redSide(Buffer.from(a.image.base64, 'base64')), 'top');
    const down = await sharp(upright).rotate(180).png().toBuffer(); assert.equal(await redSide(down), 'bottom');
    const b = await gate.screen(asB64(down), 'image/png', { db: dbOn, read: fakeAi() });
    assert.deepEqual([b.status, b.rotated], ['ok', 180]); assert.equal(await redSide(Buffer.from(b.image.base64, 'base64')), 'top');
  });
  await t('★ 정상(똑바른) 사진은 돌리지 않는다 — rotated·image 없음 · AI 2번뿐', async () => {
    gate._resetForTest();
    const read = fakeAi();
    const r = await gate.screen(asB64(await receiptPng()), 'image/png', { db: dbOn, read });
    assert.equal(r.status, 'ok'); assert.equal(r.rotated, undefined); assert.equal(r.image, undefined); assert.equal(read.calls.length, 2);
  });
  await t('★★ EXIF 방향 표시가 있는 눕힌 사진 — EXIF 를 먼저 적용한 뒤 판단 · 돌린 결과에 EXIF 방향 표시가 남지 않는다(이중 회전 없음)', async () => {
    gate._resetForTest();
    const upright = await receiptPng(300, 600);
    // 화소는 위쪽이 왼쪽(시계 270°)이고 EXIF 6(시계 90° 돌려 보라)을 달면 화면에서는 똑바름 → 돌리면 안 된다
    const pixelsLeft = await sharp(upright).rotate(270).jpeg({ quality: 95 }).withMetadata({ orientation: 6 }).toBuffer();
    const read = fakeAi();
    const a = await gate.screen(asB64(pixelsLeft, 'image/jpeg'), 'image/jpeg', { db: dbOn, read });
    assert.equal(a.status, 'ok'); assert.equal(a.rotated, undefined, 'EXIF 로 이미 서 있는 사진은 돌리지 않는다');
    // 화소는 똑바른데 EXIF 6 → 화면에서는 위쪽이 오른쪽(눕힘) → 270 돌려 세운다 · 결과 화소 위쪽이 위 · EXIF 방향 없음
    gate._resetForTest();
    const exifLying = await sharp(upright).jpeg({ quality: 95 }).withMetadata({ orientation: 6 }).toBuffer();
    const b = await gate.screen(asB64(exifLying, 'image/jpeg'), 'image/jpeg', { db: dbOn, read: fakeAi() });
    assert.deepEqual([b.status, b.rotated], ['ok', 270]);
    const out = Buffer.from(b.image.base64, 'base64'); const m = await sharp(out).metadata();
    assert.ok(!m.orientation || m.orientation === 1, 'EXIF 방향 표시 없음'); assert.equal(await redSide(out), 'top');
  });
  await t('★ 같은 사진을 다시 올리면 AI 를 다시 부르지 않고(해시 기억) 같은 각도로 다시 세운다', async () => {
    gate._resetForTest();
    const lying = asB64(await sharp(await receiptPng()).rotate(90).png().toBuffer());
    const read = fakeAi();
    await gate.screen(lying, 'image/png', { db: dbOn, read }); const n = read.calls.length;
    const b = await gate.screen(lying, 'image/png', { db: dbOn, read });
    assert.equal(read.calls.length, n); assert.deepEqual([b.status, b.rotated, b.cached], ['ok', 270, true]);
    assert.equal(await redSide(Buffer.from(b.image.base64, 'base64')), 'top');
  });
  await t('★★ 세운 뒤에도 못 읽으면 거절 — 이유는 unreadable(「글자를 읽을 수 없어요」) · 「세워서 다시」 문장이 아니다', async () => {
    gate._resetForTest();
    const lying = asB64(await sharp(await receiptPng()).rotate(90).png().toBuffer());
    const read = fakeAi({ ocrUsable: false, readableCount: 0, problems: ['blurry'] });   // 세운 사진도 못 읽는다고 답함
    // 방향은 사진을 보고 답하되 세운 뒤에는 upright 인데 못 읽음
    const r = await gate.screen(lying, 'image/png', { db: dbOn, read });
    assert.deepEqual([r.status, r.reason], ['rejected', 'unreadable']);
    assert.equal(r.message, gate.MESSAGES.unreadable); assert.ok(!/세워서/.test(r.message)); assert.equal(read.calls.length, 4);
    assert.equal(r.image, undefined, '거절이면 올릴 사진 없음');
  });
  await t('★★ 세워서 통과하려면 일반 사진보다 엄격하다 — 두 읽기 모두 7칸 중 6칸 이상 읽고 값이 하나도 안 갈려야 한다(사용자 예시 같은 흐린 사진은 세워도 읽기마다 상호·번호·시각이 흔들린다 → 거절)', async () => {
    const lyingBuf = await sharp(await receiptPng()).rotate(90).png().toBuffer();
    const mk = (afterOpts) => { let n = 0; return async (d) => { const my = ++n; const side = await redSide(Buffer.from(d, 'base64')); if (side !== 'top') return { ...GOOD, orientation: side === 'right' ? 'top_right' : 'top_left', ocrUsable: false, readableCount: 2 }; return { ...GOOD, ...afterOpts(my) }; }; };
    // ① 읽힘 5/7(사용자 예시 모양) → 일반 사진이면 통과하지만 세운 사진은 거절
    gate._resetForTest();
    const a = await gate.screen(asB64(lyingBuf), 'image/png', { db: dbOn, read: mk(() => ({ readableCount: 5 })) });
    assert.deepEqual([a.status, a.reason], ['rejected', 'unreadable']); assert.equal(a.image, undefined);
    // 같은 읽기 결과를 똑바른 사진에서 받으면 통과(일반 기준은 그대로)
    gate._resetForTest();
    const plain = await gate.screen(asB64(await receiptPng(310, 610)), 'image/png', { db: dbOn, read: mk(() => ({ readableCount: 5 })) });
    assert.equal(plain.status, 'ok');
    // ② 값이 한 칸이라도 갈림(전화번호) → 거절 (일반 기준은 둘 이상 갈려야 거절)
    gate._resetForTest();
    const b = await gate.screen(asB64(lyingBuf), 'image/png', { db: dbOn, read: mk(n => (n % 2 ? {} : { phoneOrBizNo: '050-7833-6251' })) });
    assert.deepEqual([b.status, b.reason], ['rejected', 'unreadable']);
    // ③ 6칸 · 값 일치 → 통과 (경계)
    gate._resetForTest();
    const c = await gate.screen(asB64(lyingBuf), 'image/png', { db: dbOn, read: mk(() => ({ readableCount: 6 })) });
    assert.deepEqual([c.status, c.rotated], ['ok', 270]);
  });
  await t('세운 뒤에도 「여전히 눕다」고 답하면(방향 판단이 틀렸다) → unreadable 거절(rotated 문장 금지)', async () => {
    gate._resetForTest();
    const lying = asB64(await sharp(await receiptPng()).rotate(90).png().toBuffer());
    let n = 0; const read = async () => { n++; return { ...GOOD, orientation: 'top_right', ocrUsable: false, readableCount: 1 }; };   // 항상 top_right
    const r = await gate.screen(lying, 'image/png', { db: dbOn, read });
    assert.deepEqual([r.status, r.reason], ['rejected', 'unreadable']); assert.equal(n, 4);
  });
  await t('★★ 방향이 엇갈리면 돌리지 않는다 — 2번만 읽고 종전 거절(rotated · 「세워서 다시 올려 주세요」)', async () => {
    gate._resetForTest();
    const lying = asB64(await sharp(await receiptPng()).rotate(90).png().toBuffer());
    let n = 0; const read = async () => { n++; return { ...GOOD, orientation: n === 1 ? 'top_right' : 'top_left', ocrUsable: false, readableCount: 1 }; };
    const r = await gate.screen(lying, 'image/png', { db: dbOn, read });
    assert.deepEqual([r.status, r.reason, r.message], ['rejected', 'rotated', gate.MESSAGES.rotated]); assert.equal(n, 2); assert.equal(r.image, undefined);
  });
  await t('★★ 돌릴 수 없으면(sharp 없음 · 돌리다 오류 · HEIC) 돌리지 않고 종전 거절 — 잘못 통과시키지 않는다', async () => {
    const lyingBuf = await sharp(await receiptPng()).rotate(90).png().toBuffer();
    const always = async () => ({ ...GOOD, orientation: 'top_right', ocrUsable: false, readableCount: 1 });
    // ① sharp 없음 → 크기·방향 보정도 못 하므로 원본이 AI 로 가고, 눕힘 판정은 종전 거절
    gate._resetForTest(); gate._setSharpForTest(null);
    const a = await gate.screen(asB64(lyingBuf), 'image/png', { db: dbOn, read: always });
    assert.deepEqual([a.status, a.reason], ['rejected', 'rotated']); assert.equal(a.image, undefined);
    // ② 돌리다 오류
    gate._resetForTest();
    gate._setSharpForTest((...args) => { const i = sharp(...args); const orig = i.rotate.bind(i); i.rotate = (deg, ...r) => { if (deg !== undefined) throw new Error('rotate boom'); return orig(deg, ...r); }; return i; });
    let n = 0; const read2 = async () => { n++; return always(); };
    const b = await gate.screen(asB64(lyingBuf), 'image/png', { db: dbOn, read: read2 });
    assert.deepEqual([b.status, b.reason], ['rejected', 'rotated']); assert.equal(n, 2, '돌리지 못했으니 다시 읽지 않는다');
    gate._setSharpForTest(undefined);
    // ③ HEIC(돌릴 수 없는 형식)
    gate._resetForTest();
    const c = await gate.screen(asB64(Buffer.from('not-decodable-heic'), 'image/heic'), 'image/heic', { db: dbOn, read: always });
    assert.deepEqual([c.status, c.reason], ['rejected', 'rotated']); assert.equal(c.image, undefined);
  });
  await t('★★ 세운 뒤 다시 읽기가 못 끝나면(AI 장애·시한 초과) 통과시키지 않는다 — 돌리지 않은 종전 거절(rotated) · unchecked 로 접지 않는다', async () => {
    const lying = asB64(await sharp(await receiptPng()).rotate(90).png().toBuffer());
    gate._resetForTest();
    let n = 0; const flaky = async () => { n++; if (n > 2) throw new Error('ai down'); return { ...GOOD, orientation: 'top_right', ocrUsable: false, readableCount: 1 }; };
    const a = await gate.screen(lying, 'image/png', { db: dbOn, read: flaky });
    assert.deepEqual([a.status, a.reason], ['rejected', 'rotated']); assert.equal(a.image, undefined);
    gate._resetForTest();
    n = 0; const slow = async () => { n++; if (n > 2) await new Promise(r => setTimeout(r, 400)); return { ...GOOD, orientation: 'top_right', ocrUsable: false, readableCount: 1 }; };
    const b = await gate.screen(lying, 'image/png', { db: dbOn, read: slow, deadlineMs: 150 });
    assert.deepEqual([b.status, b.reason], ['rejected', 'rotated']);
  });
  await t('시한: 처음 읽기에서 시한을 넘기면 종전대로 확인 못 함(timeout) · 세우기 시간은 같은 전체 시한(15초) 안', async () => {
    gate._resetForTest();
    const slow = async () => { await new Promise(r => setTimeout(r, 400)); return { ...GOOD }; };
    const r = await gate.screen(asB64(await receiptPng()), 'image/png', { db: dbOn, read: slow, deadlineMs: 100 });
    assert.deepEqual([r.status, r.reason], ['unchecked', 'timeout']);
    assert.equal(gate.DEADLINE_MS, 15000);
  });
  await t('세운 뒤 다시 읽는 호출도 호출 한 번 8초 이내 · 남은 시한을 넘지 않는다', async () => {
    gate._resetForTest();
    const lying = asB64(await sharp(await receiptPng()).rotate(90).png().toBuffer());
    const optsSeen = []; const read = async (d, m, o) => { optsSeen.push(o); const side = await redSide(Buffer.from(d, 'base64')); return { ...GOOD, orientation: side === 'top' ? 'upright' : 'top_right', ...(side === 'top' ? {} : { ocrUsable: false }) }; };
    await gate.screen(lying, 'image/png', { db: dbOn, read });
    assert.equal(optsSeen.length, 4); for (const o of optsSeen) { assert.ok(o.timeoutMs > 0 && o.timeoutMs <= 8000, String(o.timeoutMs)); assert.equal(o.maxAttempts, 2); }
  });

  console.log('\n③ 실제 입구 — 돌린 바이트가 드라이브·비공개 목록에 올라간다');
  const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
  const db = new PGlite();
  for (const f of fs.readdirSync(path.join(SERVER, 'migrations')).filter(n => n.endsWith('.sql')).sort()) {
    try { await db.exec(fs.readFileSync(path.join(SERVER, 'migrations', f), 'utf8')); } catch (_) { /* PGlite 에 없는 확장 */ }
  }
  const query = async (sql, params) => { const r = await db.query(sql, params || []); return { rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length }; };
  const pool = { query, connect: async () => ({ query, release() {} }), on() {}, end: async () => {} };
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  const drive = require('../src/services/drive.service');
  const uploads = []; let upSeq = 0;
  drive.uploadFileBase64 = async (b, name, mime, folderId, opts) => { uploads.push({ bytes: Buffer.from(String(b).replace(/^data:[^;]+;base64,/, ''), 'base64'), name, mime, folderId, opts }); return { id: `RCPTUPLOAD${++upSeq}_abcdefghijklmnop` }; };
  drive.ensureFolderPath = async (root, segs) => ({ id: 'receipt-folder-' + segs.join('/') });
  const jwt = require('jsonwebtoken');
  const express = require('express');
  const app = express();
  app.use(express.json({ limit: '20mb' }));
  app.use('/api/order', require('../src/routes/order.routes'));
  app.use('/api/trackb', require('../src/routes/trackB.routes'));
  const srv = http.createServer(app);
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = async (url, body, headers) => {
    const res = await fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return { s: res.status, json: await res.json().catch(() => null) };
  };
  const KEY = { 'X-Intake-Key': 'test-intake-key' };
  const realRead = gemini.readReceiptPhoto;
  gemini.readReceiptPhoto = async (data, mime) => { const side = await redSide(Buffer.from(data, 'base64')); const ori = { top: 'upright', right: 'top_right', left: 'top_left', bottom: 'upside_down' }[side]; return { ...GOOD, orientation: ori, ...(ori === 'upright' ? {} : { ocrUsable: false, readableCount: 1 }) }; };
  const regRows = async () => (await query('SELECT file_id, mime_type FROM receipt_review_files ORDER BY file_id')).rows;
  try {
    await t('★★ 눕힌 사진 → 200 · ocr {status:ok, rotated:270} · 드라이브에는 돌린 바이트 1건 · 비공개 목록에 기록 · 원본 바이트는 올리지 않는다', async () => {
      gate._resetForTest(); uploads.length = 0;
      const lying = await sharp(await receiptPng()).rotate(90).jpeg({ quality: 95 }).toBuffer();
      const before = (await regRows()).length;
      const r = await post('/api/order/receipt-review-image', { imageBase64: asB64(lying, 'image/jpeg'), mimeType: 'image/jpeg', fileName: 'lying.jpg' }, KEY);
      assert.equal(r.s, 200, JSON.stringify(r.json));
      assert.deepEqual(r.json.ocr, { status: 'ok', rotated: 270 }); assert.ok(/^RCPTUPLOAD/.test(r.json.id));
      assert.equal(uploads.length, 1); assert.equal(uploads[0].mime, 'image/jpeg'); assert.equal(uploads[0].opts.shareAnyone, false);
      assert.equal(await redSide(uploads[0].bytes), 'top', '리뷰어가 받는 것은 세워진 사진');
      assert.ok(!uploads[0].bytes.equals(lying), '원본 그대로가 아니다');
      assert.equal((await regRows()).length, before + 1);
    });
    await t('똑바른 사진은 원본 그대로 올라간다(바이트 동일 · ocr {status:ok} — rotated 칸 없음)', async () => {
      gate._resetForTest(); uploads.length = 0;
      const upright = await sharp(await receiptPng()).jpeg({ quality: 90 }).toBuffer();
      const r = await post('/api/order/receipt-review-image', { imageBase64: asB64(upright, 'image/jpeg'), mimeType: 'image/jpeg' }, KEY);
      assert.equal(r.s, 200); assert.deepEqual(r.json.ocr, { status: 'ok' }); assert.ok(uploads[0].bytes.equals(upright));
    });
    await t('★★ 방향이 엇갈린 사진은 422(rotated) · 드라이브 0 · 목록 0 — 종전 거절 · 작업보드 프록시도 같은 입구(눕힌 사진을 세워서 올림)', async () => {
      gate._resetForTest(); uploads.length = 0;
      const sso = jwt.sign({ name: 'sso-staff', role: 'staff', id: 11, via: 'intranet' }, process.env.JWT_SECRET, { expiresIn: '1h' });
      const lying = await sharp(await receiptPng()).rotate(270).jpeg({ quality: 95 }).toBuffer();   // 위쪽이 왼쪽 → 90 으로 세움
      const r = await post('/api/trackb/receipt-review-image', { imageBase64: asB64(lying, 'image/jpeg'), mimeType: 'image/jpeg' }, { Authorization: 'Bearer ' + sso });
      assert.equal(r.s, 200, JSON.stringify(r.json)); assert.deepEqual(r.json.ocr, { status: 'ok', rotated: 90 }); assert.equal(await redSide(uploads[0].bytes), 'top');
      // 방향 엇갈림
      gate._resetForTest(); uploads.length = 0; let k = 0;
      gemini.readReceiptPhoto = async () => { k++; return { ...GOOD, orientation: k % 2 ? 'top_right' : 'top_left', ocrUsable: false, readableCount: 1 }; };
      const before = (await regRows()).length;
      const lying2 = await sharp(await receiptPng(310, 610)).rotate(90).jpeg({ quality: 95 }).toBuffer();
      const x = await post('/api/order/receipt-review-image', { imageBase64: asB64(lying2, 'image/jpeg'), mimeType: 'image/jpeg' }, KEY);
      assert.equal(x.s, 422); assert.equal(x.json.reason, 'rotated'); assert.equal(x.json.error, gate.MESSAGES.rotated); assert.equal(uploads.length, 0); assert.equal((await regRows()).length, before);
    });
  } finally {
    gemini.readReceiptPhoto = realRead;
    srv.close();
  }

  console.log('\n④ 정적 대조');
  const S = p => fs.readFileSync(path.join(SERVER, p), 'utf8');
  await t('프롬프트가 방향 4가지(upright · top_right · top_left · upside_down)를 구분해 묻는다 · 입구는 돌린 사진을 올린다', () => {
    const g = S('src/services/gemini.service.js');
    for (const k of ['top_right', 'top_left', 'upside_down', 'upright']) assert.ok(g.includes(k), k);
    const o = S('src/routes/order.routes.js');
    assert.match(o, /ocrGate\.image/); assert.match(o, /rotated: ocrGate\.rotated|rotated:\s*ocrGate\.rotated/);
  });
  console.log(`\n통과 ${passed}건`);
})().catch(e => { console.error('\n✗ 실패:', e && e.stack || e); process.exit(1); });
