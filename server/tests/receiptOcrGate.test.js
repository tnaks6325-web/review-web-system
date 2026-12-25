'use strict';
/**
 * receiptOcrGate.test.js — 영수증 사진 올리기 사전 검수 (결정 501)
 * 실행: node tests/receiptOcrGate.test.js
 *
 * ① 판정 표(judgeReads) — 가짜 AI 응답 · 사진 가로세로가 아니라 「글자 방향」으로 가른다 · 거절은 두 번 읽은 결과가 같은 말을 할 때만
 * ② screen() — 크기 바닥 · EXIF 방향 · 해시 기억 · 시한 · 장애 = 통과+확인 못 함 · 스위치(켜짐 기본 · 꺼짐 = 종전 · 비상 환경변수 · 읽기 실패)
 * ③ 실제 입구(order.routes + 작업보드 프록시) — 거절 422 = 드라이브 쓰기 0 · 비공개 목록 0 / 통과·확인 못 함 = 올라간다 / 꺼짐 = 응답이 종전과 같다 / 기존 가드 유지
 * 외부 네트워크 0 — AI 는 가짜(`gemini.readReceiptPhoto` 를 바꿔 끼움) · DB 는 PGlite(저장소 migrations 그대로) · 드라이브는 가짜.
 */
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');

process.env.ORDER_INTAKE_KEY = 'test-intake-key';
process.env.JWT_SECRET = 'test-jwt-secret-receipt-ocr';
delete process.env.RECEIPT_REVIEW_FOLDER_ID;
process.env.AI_REVIEW_FOLDER_ID = 'root-folder-test';
delete process.env.RECEIPT_OCR_GATE_OFF;

const SERVER = path.resolve(__dirname, '..');
const S = p => fs.readFileSync(path.join(SERVER, p), 'utf8');
let passed = 0;
async function t(name, fn) { await fn(); passed++; console.log('  ✓ ' + name); }

let sharp = null; try { sharp = require('sharp'); } catch (_) { /* 선택 의존성 — 없으면 사진을 만드는 시험만 건너뜀 */ }

const gate = require('../src/services/receiptOcrGate.service');
const gemini = require('../src/services/gemini.service');

/* 가짜 AI 응답(원 응답 모양) — 값은 가짜 상호·번호 */
const GOOD = Object.freeze({ isReceipt: true, orientation: 'upright', storeName: '가짜식당 강남점', address: '서울 강남구 테헤란로 1', phoneOrBizNo: '123-45-67890', payMethod: '신용카드', dateTime: '2026-12-03 12:41:07', approvalNo: '30012345', amount: '12300', readableCount: 7, ocrUsable: true, problems: [], reason: '선명' });
const rd = (o = {}) => gate.normalizeRead({ ...GOOD, ...o });
const verdict = (a, b) => gate.judgeReads([a, b]);

(async () => {
  console.log('\n▶ 영수증 사진 사전 검수 (결정 501)\n');

  /* ── ① 판정 표 ── */
  console.log('① 판정 표 (가짜 AI 응답)');
  await t('두 번 읽은 값이 같고 똑바로 서 있고 읽힌다 → 통과', () => {
    assert.equal(verdict(rd(), rd()).status, 'ok');
  });
  await t('★ 글자가 옆으로 누웠다고 두 번 모두 답하면 → 거절(rotated) · 사진이 가로로 찍혔어도 글자가 서 있으면(upright) 통과', () => {
    const v = verdict(rd({ orientation: 'rotated_90' }), rd({ orientation: 'rotated_90' }));
    assert.deepEqual([v.status, v.reason], ['rejected', 'rotated']);
    assert.equal(verdict(rd({ orientation: 'upright' }), rd({ orientation: 'upright' })).status, 'ok', '가로 사진 비율은 판정에 들어가지 않는다(입력에 크기 자체가 없다)');
    assert.equal(gate.judgeReads.length, 1, '판정 함수는 읽은 결과만 받는다 — 가로세로 인자 없음');
  });
  await t('거꾸로(두 번 모두) → upside_down · 눕힘+거꾸로 섞이면 rotated', () => {
    assert.equal(verdict(rd({ orientation: 'upside_down' }), rd({ orientation: 'upside_down' })).reason, 'upside_down');
    assert.equal(verdict(rd({ orientation: 'upside_down' }), rd({ orientation: 'rotated_90' })).reason, 'rotated');
  });
  await t('★ 한 번만 눕다고 하고 한 번은 똑바르다고 하면 방향으로는 막지 않는다(두 읽기가 같은 말을 할 때만 막는다)', () => {
    assert.equal(verdict(rd({ orientation: 'rotated_90' }), rd()).status, 'ok');
  });
  await t('두 번 모두 「네이버가 못 읽는다」(ocrUsable=false) → 거절(unreadable) · 한 번만 못 읽는다면 통과', () => {
    const v = verdict(rd({ ocrUsable: false, readableCount: 1 }), rd({ ocrUsable: false, readableCount: 0 }));
    assert.deepEqual([v.status, v.reason], ['rejected', 'unreadable']);
    assert.equal(verdict(rd({ ocrUsable: false }), rd()).status, 'ok');
  });
  await t('못 읽는데 두 번 모두 「너무 작다·영수증이 작게 찍혔다」 표시 → too_small(사진이 너무 작아요)', () => {
    const v = verdict(rd({ ocrUsable: false, problems: ['too_small_in_frame'] }), rd({ ocrUsable: false, problems: ['low_resolution', 'blurry'] }));
    assert.deepEqual([v.status, v.reason], ['rejected', 'too_small']);
    assert.equal(verdict(rd({ ocrUsable: false, problems: ['too_small_in_frame'] }), rd({ ocrUsable: false, problems: ['blurry'] })).reason, 'unreadable', '한쪽만 작다고 하면 일반 문구');
  });
  await t('두 번 모두 「영수증이 작게 찍혔다」 + 한쪽이 못 읽는다 → too_small · 작게 찍혔다는 표시만으로는(둘 다 읽힘) 통과', () => {
    const small = { problems: ['too_small_in_frame'] };
    assert.deepEqual(verdict(rd({ ...small, ocrUsable: false }), rd({ ...small, ocrUsable: true })).reason, 'too_small');
    assert.equal(verdict(rd({ ...small }), rd({ ...small })).status, 'ok', '둘 다 읽힌다고 하면 막지 않는다(폰 사진 속 작은 영수증도 읽히면 통과)');
    assert.equal(verdict(rd({ ...small, ocrUsable: false }), rd()).status, 'ok', '한쪽만 작다고 하면 막지 않는다');
  });
  await t('★ 영수증이 아니라고 두 번 모두 답하면 거절 · 한 번만이면 통과', () => {
    assert.equal(verdict(rd({ isReceipt: false }), rd({ isReceipt: false })).reason, 'unreadable');
    assert.equal(verdict(rd({ isReceipt: false }), rd()).status, 'ok');
  });
  await t('★★ 지어낸 값 — 두 번 읽은 핵심 값이 둘 이상 다르면 거절(사용자 예시 모양: 상호·금액이 서로 다름)', () => {
    const a = rd({ storeName: 'BHC', amount: '12300', phoneOrBizNo: '', dateTime: '', approvalNo: '' });
    const b = rd({ storeName: '푸라닭_금암점', amount: '', phoneOrBizNo: '063-247-9296', dateTime: '2023-12-03', approvalNo: 'T2II0001JK7D' });
    assert.deepEqual(gate.conflictingFields(a, b), ['storeName'], '빈 칸은 충돌로 세지 않는다 — 이 모양은 1개 충돌이라 값 비교만으로는 통과(방향 판정이 막는다)');
    const c = rd({ storeName: '푸라닭 금암점', amount: '12300', approvalNo: '30012345' });
    const d = rd({ storeName: '가짜식당 강남점', amount: '9500', approvalNo: '41987654' });
    const v = verdict(c, d);
    assert.deepEqual([v.status, v.reason], ['rejected', 'unreadable']);
    assert.deepEqual(v.detail.conflict.sort(), ['amount', 'approvalNo', 'storeName']);
  });
  await t('값 한 칸만 다르면(글자 하나 흔들림) 통과 · 표기 차이(쉼표·공백·날짜 형식·연도 두 자리)는 같은 값', () => {
    assert.equal(verdict(rd(), rd({ approvalNo: '30012349' })).status, 'ok');
    assert.deepEqual(gate.conflictingFields(rd({ amount: '12,300원' }), rd({ amount: '12300' })), []);
    assert.deepEqual(gate.conflictingFields(rd({ dateTime: '2026-12-03 12:41:07' }), rd({ dateTime: '26/12/03 12:41' })), []);
    assert.deepEqual(gate.conflictingFields(rd({ storeName: '가짜식당 강남점' }), rd({ storeName: '가짜식당' })), [], '한쪽이 다른 쪽을 품으면 같은 상호');
    assert.deepEqual(gate.conflictingFields(rd({ storeName: '가짜식당 강남점' }), rd({ storeName: '가짜식당 강남정' })), [], '글자 하나 차이');
  });
  await t('★ 읽기가 하나라도 없으면(null) 막지 않는다 — 확인 못 함', () => {
    assert.deepEqual(gate.judgeReads([rd(), null]), { status: 'unchecked', reason: 'ai_incomplete' });
    assert.deepEqual(gate.judgeReads([null, null]), { status: 'unchecked', reason: 'ai_incomplete' });
    assert.deepEqual(gate.judgeReads([]), { status: 'unchecked', reason: 'ai_incomplete' });
    assert.equal(gate.normalizeRead(null), null); assert.equal(gate.normalizeRead([]), null); assert.equal(gate.normalizeRead('x'), null);
  });
  await t('모르는 방향 값·빠진 칸은 거절 근거가 되지 않는다(unknown · isReceipt 없음 = 영수증으로 봄 · ocrUsable 없음 = 모름)', () => {
    const x = gate.normalizeRead({ orientation: 'diagonal' });
    assert.equal(x.orientation, 'unknown'); assert.equal(x.isReceipt, true); assert.equal(x.ocrUsable, null);
    assert.equal(verdict(x, x).status, 'ok');
  });
  await t('거절 문구 4종 = 사용자 확정 문장(이유 + 다시 할 일)', () => {
    assert.equal(gate.MESSAGES.too_small, '사진이 너무 작아요 — 영수증을 가까이서 다시 찍어 주세요');
    assert.equal(gate.MESSAGES.rotated, '영수증이 옆으로 누워 있어요 — 세워서 다시 올려 주세요');
    assert.equal(gate.MESSAGES.unreadable, '글자를 읽을 수 없어요 — 흔들리지 않게 영수증만 크게 다시 찍어 주세요');
    assert.match(gate.MESSAGES.upside_down, /거꾸로/);
  });

  /* ── ② screen() ── */
  console.log('\n② screen() — 크기 · 방향 · 기억 · 시한 · 장애 · 스위치');
  const dbOn = { query: async () => ({ rows: [] }) };
  const dbOff = { query: async () => ({ rows: [{ value: '{"mode":"off"}' }] }) };
  const dbBroken = { query: async () => { throw new Error('db down'); } };
  const png = async (w, h, opts = {}) => {
    let im = sharp({ create: { width: w, height: h, channels: 3, background: { r: 240, g: 240, b: 235 } } });
    im = im.png();
    return (await im.toBuffer());
  };
  const b64 = buf => 'data:image/png;base64,' + buf.toString('base64');
  const mkRead = (o1, o2) => { const calls = []; const seq = [o1, o2 || o1]; const fn = async (data, mime, opts) => { calls.push({ data, mime, opts }); const r = seq[Math.min(calls.length - 1, seq.length - 1)]; if (r instanceof Error) throw r; return { ...GOOD, ...r }; }; fn.calls = calls; return fn; };

  if (!sharp) console.log('  (sharp 없음 — 사진을 만드는 시험은 건너뜀)');
  if (sharp) {
    await t('★ 통과 사진은 AI 를 두 번 부르고(병렬) 통과 · 같은 사진을 다시 올리면 AI 를 다시 부르지 않는다(해시 기억)', async () => {
      gate._resetForTest();
      const img = b64(await png(600, 900));
      const read = mkRead({});
      const a = await gate.screen(img, 'image/png', { db: dbOn, read });
      assert.deepEqual([a.run, a.status], [true, 'ok']); assert.equal(read.calls.length, 2);
      const b = await gate.screen(img, 'image/png', { db: dbOn, read });
      assert.equal(b.status, 'ok'); assert.equal(read.calls.length, 2, '기억한 판정 — AI 호출 늘지 않음'); assert.equal(b.cached, true);
    });
    await t('★ 거절도 기억한다(같은 사진 다시 올려도 AI 0회 · 같은 이유) · 문구가 사람 말', async () => {
      gate._resetForTest();
      const img = b64(await png(640, 480));
      const read = mkRead({ orientation: 'rotated_90' });
      const a = await gate.screen(img, 'image/png', { db: dbOn, read });
      assert.deepEqual([a.status, a.reason, a.message], ['rejected', 'rotated', gate.MESSAGES.rotated]);
      const b = await gate.screen(img, 'image/png', { db: dbOn, read });
      assert.deepEqual([b.status, b.reason], ['rejected', 'rotated']); assert.equal(read.calls.length, 2);
    });
    await t('★ 사진 짧은 변이 바닥(200px)보다 작으면 AI 를 부르지 않고 바로 거절(too_small) · 바닥 바로 위는 통과', async () => {
      gate._resetForTest();
      const read = mkRead({});
      const tiny = await gate.screen(b64(await png(199, 600)), 'image/png', { db: dbOn, read });
      assert.deepEqual([tiny.status, tiny.reason], ['rejected', 'too_small']); assert.equal(read.calls.length, 0);
      const ok = await gate.screen(b64(await png(200, 600)), 'image/png', { db: dbOn, read });
      assert.equal(ok.status, 'ok'); assert.equal(read.calls.length, 2);
    });
    await t('★★ EXIF 방향을 적용한 사진을 AI 에 보낸다 — 화소는 600×300 이지만 방향 표시 6 이면 사람 눈에는 300×600(세로) · 보내는 사진도 300×600', async () => {
      gate._resetForTest();
      const buf = await sharp({ create: { width: 600, height: 300, channels: 3, background: '#eee' } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
      const read = mkRead({});
      const r = await gate.screen('data:image/jpeg;base64,' + buf.toString('base64'), 'image/jpeg', { db: dbOn, read });
      assert.equal(r.status, 'ok');
      const sent = await sharp(Buffer.from(read.calls[0].data, 'base64')).metadata();
      assert.deepEqual([sent.width, sent.height], [300, 600]);
      // 크기 바닥도 방향 적용 뒤의 짧은 변으로 본다: 화소 900×150 + 방향 6 → 150×900 → 짧은 변 150 → 거절
      const thin = await sharp({ create: { width: 900, height: 150, channels: 3, background: '#eee' } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
      assert.equal((await gate.screen('data:image/jpeg;base64,' + thin.toString('base64'), 'image/jpeg', { db: dbOn, read })).reason, 'too_small');
    });
    await t('큰 사진(긴 변 4032)은 긴 변 2048 로 줄여 보낸다(확대 없음 · 작은 사진은 그대로)', async () => {
      gate._resetForTest();
      const read = mkRead({});
      await gate.screen(b64(await png(4032, 3024)), 'image/png', { db: dbOn, read });
      const m = await sharp(Buffer.from(read.calls[0].data, 'base64')).metadata();
      assert.equal(Math.max(m.width, m.height), 2048);
      const read2 = mkRead({});
      await gate.screen(b64(await png(500, 700)), 'image/png', { db: dbOn, read: read2 });
      const m2 = await sharp(Buffer.from(read2.calls[0].data, 'base64')).metadata();
      assert.deepEqual([m2.width, m2.height], [500, 700]);
    });
  }
  await t('★★ AI 장애(두 번 모두 던짐) → 막지 않는다(unchecked) · 장애는 기억하지 않아 다음에 다시 시도', async () => {
    gate._resetForTest();
    const img = sharp ? b64(await png(600, 900)) : 'data:image/png;base64,' + Buffer.from('x').toString('base64');
    const read = mkRead(new Error('503'));
    const a = await gate.screen(img, 'image/png', { db: dbOn, read });
    assert.deepEqual([a.run, a.status, a.reason], [true, 'unchecked', 'ai_incomplete']); assert.equal(a.message, gate.UNCHECKED_MESSAGE);
    const n = read.calls.length;
    await gate.screen(img, 'image/png', { db: dbOn, read });
    assert.equal(read.calls.length, n + 2, '장애 판정은 기억하지 않는다');
  });
  await t('★★ 한쪽 읽기만 성공(다른 쪽 던짐) → 막지 않는다 — 못 읽는다는 한쪽 답만으로는 거절하지 않는다', async () => {
    gate._resetForTest();
    const img = 'data:image/jpeg;base64,' + Buffer.from('anything').toString('base64');
    const read = mkRead({ orientation: 'rotated_90', ocrUsable: false }, new Error('broken json'));
    const a = await gate.screen(img, 'image/jpeg', { db: dbOn, read });
    assert.equal(a.status, 'unchecked');
  });
  await t('★★ 시한(deadline)을 넘으면 막지 않고 확인 못 함(timeout)', async () => {
    gate._resetForTest();
    const slow = async () => { await new Promise(r => setTimeout(r, 400)); return { ...GOOD }; };
    const a = await gate.screen('data:image/jpeg;base64,' + Buffer.from('slow').toString('base64'), 'image/jpeg', { db: dbOn, read: slow, deadlineMs: 60 });
    assert.deepEqual([a.status, a.reason], ['unchecked', 'timeout']);
  });
  await t('gif(AI 지원 밖) · 열 수 없는 사진 → 막지 않는다(unchecked)', async () => {
    gate._resetForTest();
    const read = mkRead({});
    const g = await gate.screen('data:image/gif;base64,' + Buffer.from('GIF89a').toString('base64'), 'image/gif', { db: dbOn, read });
    assert.deepEqual([g.status, g.reason], ['unchecked', 'unsupported_format']); assert.equal(read.calls.length, 0);
  });
  await t('★ 스위치: 값 없음 = 켜짐(기본) · {"mode":"off"} = 꺼짐(run:false, AI 0회) · 깨진 값 = 켜짐 · 읽기 실패 = 검수 건너뜀(통과+확인 못 함)', async () => {
    const img = 'data:image/jpeg;base64,' + Buffer.from('sw').toString('base64');
    gate._resetForTest(); let read = mkRead({});
    assert.equal((await gate.screen(img, 'image/jpeg', { db: dbOn, read })).run, true);
    gate._resetForTest(); read = mkRead({});
    const off = await gate.screen(img, 'image/jpeg', { db: dbOff, read });
    assert.deepEqual(off, { run: false }); assert.equal(read.calls.length, 0);
    assert.equal(gate.parseSwitch('{broken'), true); assert.equal(gate.parseSwitch(null), true); assert.equal(gate.parseSwitch('{"mode":"on"}'), true);
    assert.equal(gate.parseSwitch('{"mode":"OFF"}'), false); assert.equal(gate.parseSwitch({ mode: 'off' }), false);
    gate._resetForTest(); read = mkRead({});
    const bad = await gate.screen(img, 'image/jpeg', { db: dbBroken, read });
    assert.deepEqual([bad.run, bad.status, bad.reason], [true, 'unchecked', 'switch_unreadable']); assert.equal(read.calls.length, 0);
  });
  await t('★ 비상 끄기 환경변수 RECEIPT_OCR_GATE_OFF=1 → 표 값과 무관하게 꺼짐', async () => {
    gate._resetForTest(); const read = mkRead({});
    const r = await gate.screen('data:image/jpeg;base64,' + Buffer.from('e').toString('base64'), 'image/jpeg', { db: dbOn, read, env: { RECEIPT_OCR_GATE_OFF: '1' } });
    assert.deepEqual(r, { run: false }); assert.equal(read.calls.length, 0);
  });
  await t('AI 호출은 한 번 8초 · 재시도 2번 이내(시한 근거: 실측 한 번 중앙값 1.6초·최대 3.7초) · 전체 시한 15초', async () => {
    gate._resetForTest(); const read = mkRead({});
    await gate.screen('data:image/jpeg;base64,' + Buffer.from('opts').toString('base64'), 'image/jpeg', { db: dbOn, read });
    assert.deepEqual(read.calls[0].opts, { timeoutMs: 8000, maxAttempts: 2 });
    assert.equal(gate.DEADLINE_MS, 15000);
  });

  /* ── ③ 실제 입구 ── */
  console.log('\n③ 실제 입구(order.routes · 작업보드 프록시)');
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
  drive.uploadFileBase64 = async (b, name, mime, folderId, opts) => { uploads.push({ name, mime, folderId, opts }); return { id: `RCPTUPLOAD${++upSeq}_abcdefghijklmnop` }; };
  drive.ensureFolderPath = async (root, segs) => ({ id: 'receipt-folder-' + segs.join('/') });
  const jwt = require('jsonwebtoken');
  const tok = (role, extra = {}) => jwt.sign({ role, name: `가짜${role}`, ...extra }, process.env.JWT_SECRET);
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
  let aiCalls = 0; let aiMode = { ...GOOD };
  gemini.readReceiptPhoto = async () => { aiCalls++; if (aiMode instanceof Error) throw aiMode; return { ...aiMode }; };
  const IMG = 'data:image/jpeg;base64,' + (sharp ? (await sharp({ create: { width: 600, height: 900, channels: 3, background: '#eee' } }).jpeg().toBuffer()).toString('base64') : Buffer.from('fake-jpeg').toString('base64'));
  const regCount = async () => Number((await query('SELECT COUNT(*)::int AS n FROM receipt_review_files')).rows[0].n);
  try {
    await t('★ 통과: 200 · {ok, id, ocr:{status:ok}} · 올라가고 비공개 목록에 적힌다', async () => {
      gate._resetForTest(); aiMode = { ...GOOD }; uploads.length = 0;
      const r = await post('/api/order/receipt-review-image', { imageBase64: IMG, mimeType: 'image/jpeg' }, KEY);
      assert.equal(r.s, 200, JSON.stringify(r.json));
      assert.equal(r.json.ok, true); assert.ok(/^RCPTUPLOAD/.test(r.json.id)); assert.deepEqual(r.json.ocr, { status: 'ok' });
      assert.equal(uploads.length, 1); assert.equal(uploads[0].opts.shareAnyone, false);
      assert.equal(await regCount(), 1);
    });
    await t('★★ 거절: 422 · code receipt_unreadable · error = 사람 문장(옛 화면도 그대로 보여 준다) · 드라이브 쓰기 0 · 비공개 목록 0', async () => {
      gate._resetForTest(); aiMode = { ...GOOD, orientation: 'rotated_90' }; uploads.length = 0;
      const before = await regCount();
      const r = await post('/api/order/receipt-review-image', { imageBase64: IMG, mimeType: 'image/jpeg', fileName: 'a.jpg' }, KEY);
      assert.equal(r.s, 422);
      assert.deepEqual([r.json.ok, r.json.code, r.json.reason], [false, 'receipt_unreadable', 'rotated']);
      assert.equal(r.json.error, '영수증이 옆으로 누워 있어요 — 세워서 다시 올려 주세요');
      assert.deepEqual(r.json.ocr, { status: 'rejected', reason: 'rotated', message: r.json.error });
      assert.ok(!('id' in r.json), '파일 번호를 주지 않는다');
      assert.equal(uploads.length, 0, '드라이브에 올리지 않는다'); assert.equal(await regCount(), before, '비공개 목록에도 적지 않는다');
    });
    await t('★★ 확인 못 함(AI 장애): 200 으로 올라가고 ocr.status=unchecked(표시만) · 막지 않는다', async () => {
      gate._resetForTest(); aiMode = new Error('boom'); uploads.length = 0;
      const r = await post('/api/order/receipt-review-image', { imageBase64: IMG, mimeType: 'image/jpeg' }, KEY);
      assert.equal(r.s, 200); assert.equal(r.json.ok, true); assert.ok(r.json.id);
      assert.equal(r.json.ocr.status, 'unchecked'); assert.match(r.json.ocr.message, /검수를 하지 못했어요/);
      assert.equal(uploads.length, 1);
    });
    await t('★★ 스위치 꺼짐 = 종전 동작: 응답이 {ok:true,id} 뿐(ocr 칸 없음) · AI 0회 · 눕힌 사진도 올라간다', async () => {
      gate._resetForTest(); aiMode = { ...GOOD, orientation: 'rotated_90' }; uploads.length = 0; aiCalls = 0;
      await query(`INSERT INTO app_settings (key, value) VALUES ('receipt_ocr_gate', '{"mode":"off"}') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
      const r = await post('/api/order/receipt-review-image', { imageBase64: IMG, mimeType: 'image/jpeg' }, KEY);
      assert.equal(r.s, 200); assert.deepEqual(Object.keys(r.json).sort(), ['id', 'ok']); assert.equal(aiCalls, 0); assert.equal(uploads.length, 1);
      await query(`DELETE FROM app_settings WHERE key = 'receipt_ocr_gate'`); gate._resetForTest();
    });
    await t('★ 작업보드 프록시(/api/trackb/receipt-review-image)도 같은 입구 — 거절 422 · 직원 SSO 토큰', async () => {
      gate._resetForTest(); aiMode = { ...GOOD, orientation: 'rotated_90' }; uploads.length = 0;
      const sso = jwt.sign({ name: 'sso-staff', role: 'staff', id: 11, via: 'intranet' }, process.env.JWT_SECRET, { expiresIn: '1h' });
      const r = await post('/api/trackb/receipt-review-image', { imageBase64: IMG, mimeType: 'image/jpeg' }, { Authorization: 'Bearer ' + sso });
      assert.equal(r.s, 422, JSON.stringify(r.json)); assert.equal(r.json.code, 'receipt_unreadable'); assert.equal(uploads.length, 0);
      aiMode = { ...GOOD }; gate._resetForTest();
      const ok = await post('/api/trackb/receipt-review-image', { imageBase64: IMG, mimeType: 'image/jpeg' }, { Authorization: 'Bearer ' + sso });
      assert.equal(ok.s, 200, JSON.stringify(ok.json)); assert.deepEqual(ok.json.ocr, { status: 'ok' }); assert.equal(uploads.length, 1);
    });
    await t('기존 가드 유지: 인증 없으면 401 · 사진이 아니면 400 — 검수보다 앞(AI 0회)', async () => {
      gate._resetForTest(); aiCalls = 0; aiMode = { ...GOOD };
      assert.equal((await post('/api/order/receipt-review-image', { imageBase64: IMG, mimeType: 'image/jpeg' }, {})).s, 401);
      assert.equal((await post('/api/order/receipt-review-image', { imageBase64: 'data:application/pdf;base64,AAAA', mimeType: 'application/pdf' }, KEY)).s, 400);
      assert.equal(aiCalls, 0);
    });
  } finally {
    gemini.readReceiptPhoto = realRead;
    srv.close();
  }

  /* ── ④ 정적 대조 ── */
  console.log('\n④ 정적 대조');
  await t('★ 입구: 검수(screen) → 드라이브 올리기 → 비공개 목록 기록 → 응답 순서 · 거절 응답에 드라이브·목록 쓰기가 없다', () => {
    const orr = S('src/routes/order.routes.js');
    const at = orr.indexOf("router.post('/receipt-review-image'");
    const body = orr.slice(at, orr.indexOf('_handlers.receiptReviewImageUpload', at));
    const iGate = body.indexOf('receiptOcrGate.service'), iUp = body.indexOf('drive.uploadFileBase64'), iReg = body.indexOf('registerReceiptUpload('), iOk = body.indexOf('res.json({ ok: true, id: up.id');
    assert.ok(iGate > 0 && iGate < iUp && iUp < iReg && iReg < iOk, '순서');
    const rej = body.slice(body.indexOf("ocrGate.status === 'rejected'"), body.indexOf('let folderId'));
    assert.match(rej, /res\.status\(422\)/); assert.doesNotMatch(rej, /drive\.|registerReceiptUpload|ensureFolderPath/);
  });
  await t('★ 열쇠·호출은 gemini.service 단일 출처(_runModel) — 새 서비스는 열쇠·모델·SDK 를 직접 만지지 않는다 · 사진 내용·AI 답을 로그에 남기지 않는다', () => {
    const g = S('src/services/receiptOcrGate.service.js');
    assert.doesNotMatch(g, /GEMINI_API_KEY|GoogleGenerativeAI|process\.env\.GEMINI/);
    assert.doesNotMatch(g, /logger\.\w+\([^)]*(base64|clean|raw|reads|reason:|text)/i);
    const gs = S('src/services/gemini.service.js');
    const fn = gs.slice(gs.indexOf('async function readReceiptPhoto'), gs.indexOf('\nmodule.exports'));
    assert.match(fn, /_runModel\(/); assert.doesNotMatch(fn, /_putToCache|_getFromCache/, '캐시를 쓰지 않는다 — 독립으로 두 번 읽는 것이 목적');
  });
  await t('마이그레이션 0 — 스위치는 기존 app_settings 표(이 변경이 새 migration 을 더하지 않는다)', () => {
    assert.doesNotMatch(S('src/services/receiptOcrGate.service.js'), /CREATE TABLE|ALTER TABLE/i);
  });

  console.log(`\n✅ ${passed}개 통과\n`);
  await db.close();
  process.exit(0);
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });
