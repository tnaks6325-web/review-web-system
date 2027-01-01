'use strict';
/* 결정 566 — 사진을 확인하는 동안 리뷰 옵션 폴더를 미리 「찾아만」 둔다.
 *
 * 배경: review-upload 평균 3.59초 중 0.55초가 옵션 서브폴더 Drive 조회인데, 5분 저장은 415번 중 4번만 맞았다.
 *
 * 고정하는 것:
 *   S. 서버 — 실제 diag.routes(express) + 실제 drive.service + 가짜 Drive(호출 수를 센다) + 가짜 DB.
 *      확인 → 올리기에서 폴더 조회는 통틀어 1번 · 확인은 폴더를 만들지 않는다 · 없음은 기억하지 않는다 ·
 *      응답을 늦추거나 바꾸지 않는다 · 로그인 세션 없으면 Drive 0 · 늦은 결과는 버려진 캐시를 되살리지 않는다.
 *   F. 화면 — search-app.js 실제 함수를 vm 에서. 확인이 보내는 폴더 이름 = 올리기 두 길이 보내는 이름.
 *
 * 실행: node tests/reviewOptionFolderWarm.test.js
 */
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-option-folder';
process.env.AI_REVIEW_FOLDER_ID = 'ROOT_FOLDER_0000';
process.env.RL_REVIEW_PRECHECK_MAX = '100000';
process.env.RL_REVIEW_UPLOAD_MAX = '100000';
process.env.RL_REVIEW_IMAGE_IP_CEILING = '100000';
delete process.env.DRIVE_OAUTH_CLIENT_ID;
delete process.env.DRIVE_OAUTH_CLIENT_SECRET;
delete process.env.DRIVE_OAUTH_REFRESH_TOKEN;
delete process.env.DRIVE_SUBFOLDER_TTL_MS;
delete process.env.IMAGE_BACKUP_ENABLED;

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const TTL = 5 * 60 * 1000;
let clockOffset = 0;
const realNow = Date.now.bind(Date);
Date.now = () => realNow() + clockOffset;

const unhandled = [];
process.on('unhandledRejection', (e) => unhandled.push(e));

/* ── 가짜 Drive (SA 하나) ─────────────────────────────────────────── */
const drive = {
  calls: [],                 // { op, parent, name }
  folders: new Map(),        // parent|name → id
  listMode: 'ok',            // ok | error | hang | gate
  gates: [],
  uploadFail: false,
  seq: 0,
};
const count = (op, parent) => drive.calls.filter((c) => c.op === op && (!parent || c.parent === parent)).length;
const releaseGates = () => { drive.gates.splice(0).forEach((g) => g()); };
const fakeDrive = {
  files: {
    list: async ({ q }) => {
      const m = /^name = '((?:\\.|[^'\\])*)' and '([^']+)' in parents/.exec(q);
      const name = m[1].replace(/\\(.)/g, '$1');
      const parent = m[2];
      drive.calls.push({ op: 'folder.list', parent, name });
      const mode = drive.listMode;
      if (mode === 'error') throw new Error('Drive 500');
      if (mode === 'hang') await new Promise(() => {});
      // 물은 시점의 답을 잡아 둔다(늦게 도착하는 옛 답)
      const id = drive.folders.get(parent + '|' + name);
      if (mode === 'gate') await new Promise((r) => drive.gates.push(r));
      return { data: { files: id ? [{ id, name, webViewLink: 'L' }] : [] } };
    },
    create: async (params) => {
      const parent = params.requestBody.parents[0];
      const name = params.requestBody.name;
      if (params.media) {
        drive.calls.push({ op: 'file.create', parent, name });
        if (drive.uploadFail) throw new Error('File not found: 404');
        return { data: { id: 'FILE_' + (++drive.seq), name, webViewLink: 'L' } };
      }
      drive.calls.push({ op: 'folder.create', parent, name });
      const id = 'FOLDER_NEW_' + (++drive.seq);
      drive.folders.set(parent + '|' + name, id);
      return { data: { id, name, webViewLink: 'L' } };
    },
  },
  permissions: { create: async () => ({ data: {} }) },
  about: { get: async () => ({ data: { user: { emailAddress: 'sa@x' } } }) },
};

/* ── 가짜 DB ──────────────────────────────────────────────────────── */
const tabs = new Map();      // sheet|tab → folder_url
const db = { folderQueries: 0, folderMode: 'ok', writes: [] };
const fakePool = {
  query: async (sql, params = []) => {
    const s = String(sql);
    if (/SELECT folder_url\b[\s\S]*FROM tab_configs/.test(s)) {
      // 미리 찾기 전용 조회(올리기는 capture_slots 까지 함께 읽는다)
      if (!/capture_slots/.test(s)) {
        db.folderQueries++;
        if (db.folderMode === 'error') throw new Error('DB down');
        if (db.folderMode === 'hang') await new Promise(() => {});
      }
      const url = tabs.get(params[0] + '|' + params[1]);
      return { rows: url === undefined ? [] : [{ folder_url: url }], rowCount: url === undefined ? 0 : 1 };
    }
    if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(s)) db.writes.push(s);
    return { rows: [], rowCount: 1 };
  },
  connect: async () => ({ query: async () => ({ rows: [], rowCount: 0 }), release() {} }),
  on() {},
};

function stub(rel, exports) {
  const p = require.resolve(rel);
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
}
const inspectState = { enabled: true, workKind: null };
stub('../src/db/pool', fakePool);
stub('../src/services/sheets.service', {
  drive: fakeDrive, sheets: {}, throttledCall: async (f) => f(), driveThrottledCall: async (f) => f(),
  readSheet: async () => [], getSpreadsheetMeta: async () => ({}),
});
stub('../src/services/reviewInspect.service', {
  get PRECHECK_ENABLED() { return inspectState.enabled; },
  hashBase64: (b) => 'H' + String(b).length,
  findOwnDuplicate: async () => null,
  loadTabExpectations: async () => ({ expectedChannel: null, reviewType: null, workKind: inspectState.workKind }),
  submissionSamples: async () => [],
  precheckPolicy: () => ({ verdict: 'pass', code: 'ok', message: '좋아요', channel: null }),
  inspectSubmission: async () => null,
});
stub('../src/services/gemini.service', {
  classifySubmissionImage: async () => null, extractOrderFromImage: async () => null, verifyAddressMatch: async () => null,
});
stub('../src/services/captureVerify.service', {
  verifyCapture: async () => null, logCaptureMismatch: async () => {}, resolveCaptureMismatch: async () => {},
});
stub('../src/services/reviewerTargetOwnership.service', { ownsReviewerTarget: async () => true });
stub('../src/services/reviewReminder.service', { closedStateForTarget: async () => null });
stub('../src/services/reviewerSuspension.service', { assertReviewerActive: async () => false });
stub('../src/services/imageWarm.service', { scheduleUploadWarm() {} });

const express = require('express');
const D = require('../src/services/drive.service');
const { issueReviewerSession } = require('../src/services/reviewerSession.service');
const router = require('../src/routes/diag.routes');

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use('/api/image', router);
let server;
let base;
test.before(async () => {
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => { server.closeAllConnections(); server.close(); });

const TOKEN = issueReviewerSession({ ownerReviewerId: 'r1', loginName: '김예시', loginPhone8: '12345678' });
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); await new Promise((r) => setTimeout(r, 10)); };

let tabSeq = 0;
function newTab({ folder = true } = {}) {
  const n = ++tabSeq;
  const t = { sheetId: 'sheet' + n, tabName: '작업' + n, parent: 'PARENT_FOLDER_' + String(n).padStart(4, '0') };
  tabs.set(t.sheetId + '|' + t.tabName, folder ? 'https://drive.google.com/drive/folders/' + t.parent : null);
  return t;
}
function reset() {
  releaseGates();
  Object.assign(drive, { calls: [], listMode: 'ok', uploadFail: false });
  Object.assign(db, { folderQueries: 0, folderMode: 'ok', writes: [] });
  Object.assign(inspectState, { enabled: true, workKind: null });
  clockOffset = 0;
}
async function post(url, body, token) {
  const res = await fetch(base + url, {
    method: 'POST', signal: AbortSignal.timeout(2000),
    headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { 'X-Reviewer-Token': token } : {}),
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}
const precheck = (t, name, extra = {}, token = TOKEN) => post('/api/image/review-precheck', Object.assign({
  base64: 'QUJD', mimeType: 'image/jpeg', sheetId: t.sheetId, tabName: t.tabName, slotKey: 'review', rowIndex: 5,
}, name === undefined ? {} : { optionFolderName: name }, extra), token);
const upload = (t, name) => post('/api/image/review-upload', {
  sheetId: t.sheetId, tabName: t.tabName, rowIndex: 5, reviewerName: '김예시', optionFolderName: name,
  files: [{ data: 'QUJD', mimeType: 'image/jpeg' }],
}, TOKEN);
const addFolder = (t, name) => { const id = 'OPT_' + t.parent + '_' + (++drive.seq); drive.folders.set(t.parent + '|' + name, id); return id; };

/* ═══ S. 서버 ═══ */
test('S1 확인 뒤 올리기 — 폴더 조회는 통틀어 1번, 올리는 동안은 0번', async () => {
  reset();
  const t = newTab(); const id = addFolder(t, '100포');
  assert.equal((await precheck(t, '100포')).json.verdict, 'pass');
  await settle();
  assert.equal(count('folder.list'), 1, '확인이 끝나면 폴더를 이미 찾아 둔 상태');
  const before = drive.calls.length;
  const up = await upload(t, '100포');
  assert.equal(up.json.ok, true, JSON.stringify(up.json));
  assert.equal(drive.calls.slice(before).filter((c) => c.op === 'folder.list').length, 0, '올리는 동안 다시 묻지 않는다');
  assert.equal(count('folder.list'), 1);
  assert.equal(count('folder.create'), 0);
  assert.equal(drive.calls.find((c) => c.op === 'file.create').parent, id, '찾아 둔 폴더에 올린다');
});

test('S2 폴더가 없으면 확인은 만들지 않고 「없음」도 기억하지 않는다 — 올리기가 종전대로 한 번 만든다', async () => {
  reset();
  const t = newTab();
  await precheck(t, '새옵션');
  await settle();
  assert.equal(count('folder.list'), 1);
  assert.equal(count('folder.create'), 0, '★ 확인은 폴더를 만들지 않는다');
  const up = await upload(t, '새옵션');
  assert.equal(up.json.ok, true, JSON.stringify(up.json));
  assert.equal(count('folder.list'), 2, '올리기는 종전대로 다시 찾는다(없음을 기억하지 않는다)');
  assert.equal(count('folder.create'), 1, '정확히 한 번 만든다');
});

test('S3 로그인 세션이 없거나 위조면 Drive 0 · 폴더 조회 0', async () => {
  reset();
  const t = newTab(); addFolder(t, '100포');
  await precheck(t, '100포', {}, null);
  await precheck(t, '100포', {}, 'forged.token.value');
  await settle();
  assert.equal(drive.calls.length, 0);
  assert.equal(db.folderQueries, 0);
});

test('S4 일찍 끝나는 확인(꺼짐·사진 없음·리뷰 칸 아님)·쓸 수 없는 이름·폴더 주소 없음 = Drive 0', async () => {
  reset();
  const t = newTab(); addFolder(t, '100포');
  inspectState.enabled = false;
  await precheck(t, '100포');
  inspectState.enabled = true;
  await precheck(t, '100포', { base64: '' });
  await precheck(t, '100포', { slotKey: 'receipt' });
  for (const bad of [undefined, '', '   ', 5, ['100포'], { a: 1 }, null, 'x'.repeat(201)]) await precheck(t, bad);
  const noUrl = newTab({ folder: false });
  await precheck(noUrl, '100포');
  const unknown = { sheetId: 'none', tabName: 'none' };
  await precheck(unknown, '100포');
  await settle();
  assert.equal(drive.calls.length, 0, JSON.stringify(drive.calls));
  assert.equal(db.writes.length, 0, 'DB 쓰기 0');
});

test('S5 앞뒤 공백은 떼고 찾는다 · 길이 200 은 받는다', async () => {
  reset();
  const t = newTab(); addFolder(t, '100포');
  await precheck(t, '  100포  ');
  await precheck(t, 'x'.repeat(200));
  await settle();
  assert.deepStrictEqual(drive.calls.map((c) => c.name), ['100포', 'x'.repeat(200)]);
});

test('S6 다른 작업·다른 이름은 따로 찾는다', async () => {
  reset();
  const a = newTab(); const b = newTab();
  addFolder(a, '100포'); addFolder(a, '200포'); addFolder(b, '100포');
  await precheck(a, '100포'); await settle();
  await precheck(a, '200포'); await settle();
  await precheck(b, '100포'); await settle();
  assert.equal(count('folder.list'), 3);
  await precheck(a, '100포'); await settle();
  assert.equal(count('folder.list'), 3, '유효한 저장분이 있으면 묻지 않는다');
});

test('S7 예약·영수증 작업처럼 AI 판별을 건너뛰는 확인도 폴더는 찾아 둔다', async () => {
  reset();
  inspectState.workKind = 'booking';
  const t = newTab(); addFolder(t, '100포');
  await precheck(t, '100포'); await settle();
  assert.equal(count('folder.list'), 1);
});

test('S8 Drive 오류·멈춘 조회·DB 오류·멈춘 DB — 확인 응답은 같고 기다리지 않는다', async () => {
  reset();
  const plain = newTab();
  const expected = (await precheck(plain, undefined)).json;
  for (const [label, set] of [
    ['Drive 오류', () => { drive.listMode = 'error'; }],
    ['Drive 멈춤', () => { drive.listMode = 'hang'; }],
    ['DB 오류', () => { db.folderMode = 'error'; }],
    ['DB 멈춤', () => { db.folderMode = 'hang'; }],
  ]) {
    reset(); set();
    const t = newTab();
    const t0 = realNow();
    const res = await precheck(t, '100포');        // 기다리면 2초 제한에 걸려 실패한다
    assert.equal(res.status, 200, label);
    assert.deepStrictEqual(res.json, expected, label);
    assert.ok(realNow() - t0 < 1500, label);
    await settle();
  }
  assert.equal(unhandled.length, 0, String(unhandled[0]));
});

test('S9 멈춘 미리 찾기가 있어도 올리기는 종전처럼 스스로 찾는다', async () => {
  reset();
  const t = newTab(); addFolder(t, '100포');
  drive.listMode = 'hang';
  await precheck(t, '100포'); await settle();
  drive.listMode = 'ok';
  const up = await upload(t, '100포');
  assert.equal(up.json.ok, true, JSON.stringify(up.json));
  assert.equal(count('folder.list'), 2);
  assert.equal(count('folder.create'), 0);
});

test('S10 사진 5장이 한꺼번에 — 조회 1번', async () => {
  reset();
  const t = newTab(); addFolder(t, '100포');
  drive.listMode = 'gate';
  await Promise.all([1, 2, 3, 4, 5].map(() => precheck(t, '100포')));
  await settle();
  assert.equal(count('folder.list'), 1);
  releaseGates(); await settle();
  drive.listMode = 'ok';
  await upload(t, '100포');
  assert.equal(count('folder.list'), 1);
});

test('S11 조회가 끝난 뒤에는 다음 확인이 다시 물을 수 있다(진행 중 표시가 남지 않는다)', async () => {
  reset();
  const t = newTab();
  await precheck(t, '나중옵션'); await settle();
  addFolder(t, '나중옵션');
  await precheck(t, '나중옵션'); await settle();
  assert.equal(count('folder.list'), 2);
  await upload(t, '나중옵션');
  assert.equal(count('folder.list'), 2);
});

test('S12 조회 중에 업로드 실패로 버려진 폴더는 늦은 결과가 되살리지 않는다', async () => {
  reset();
  const t = newTab(); const id = addFolder(t, '100포');
  drive.listMode = 'gate';
  const warm = D.warmSubFolder(t.parent, '100포');
  await settle();
  drive.uploadFail = true;
  await assert.rejects(() => D.uploadFileBase64('QUJD', 'a.jpg', 'image/jpeg', id));
  drive.uploadFail = false;
  releaseGates(); await warm;
  drive.listMode = 'ok';
  await D.getOrCreateSubFolder(t.parent, '100포');
  assert.equal(count('folder.list'), 2, '죽은 폴더를 다시 저장하지 않았으므로 새로 묻는다');
});

test('S13 조회 중 버려진 것이 다른 폴더면 결과는 저장된다', async () => {
  reset();
  const t = newTab(); addFolder(t, '100포');
  drive.listMode = 'gate';
  const warm = D.warmSubFolder(t.parent, '100포');
  await settle();
  D.invalidateSubFolderById('SOMETHING_ELSE_0001');
  releaseGates(); await warm;
  drive.listMode = 'ok';
  await D.getOrCreateSubFolder(t.parent, '100포');
  assert.equal(count('folder.list'), 1);
});

test('S14 유효한 저장분은 묻지도 시간을 늘리지도 않는다 · 만료되면 다시 찾는다', async () => {
  reset();
  const t = newTab(); addFolder(t, '100포');
  await D.warmSubFolder(t.parent, '100포');
  clockOffset = TTL - 60000;
  await D.warmSubFolder(t.parent, '100포');
  assert.equal(count('folder.list'), 1, '유효하면 조회 0');
  clockOffset = TTL + 1000;
  await D.getOrCreateSubFolder(t.parent, '100포');
  assert.equal(count('folder.list'), 2, '미리 찾기가 시간을 늘리지 않았다');
  clockOffset = 3 * TTL;
  await D.warmSubFolder(t.parent, '100포');
  assert.equal(count('folder.list'), 3, '만료분은 다시 찾는다');
});

test('S15 늦게 끝난 미리 찾기는 그사이 올리기가 저장한 것을 덮지 않는다', async () => {
  reset();
  const t = newTab(); addFolder(t, '100포');
  drive.listMode = 'gate';
  const warm = D.warmSubFolder(t.parent, '100포');
  await settle();
  drive.listMode = 'ok';
  await D.getOrCreateSubFolder(t.parent, '100포');
  clockOffset = TTL - 60000;
  releaseGates(); await warm;
  clockOffset = TTL + 1000;
  await D.getOrCreateSubFolder(t.parent, '100포');
  assert.equal(count('folder.list'), 3, '저장 시각이 늦은 결과로 갱신되지 않았다');
});

test('S16 미리 찾기는 어떤 입력에도 던지지 않고 만들지 않는다', async () => {
  reset();
  drive.listMode = 'error';
  await D.warmSubFolder('PARENT_FOLDER_ERR1', '100포');
  await D.warmSubFolder('', '100포');
  await D.warmSubFolder('PARENT_FOLDER_ERR1', '');
  await D.warmSubFolder('PARENT_FOLDER_ERR1', { toString() { throw new Error('boom'); } });
  assert.equal(count('folder.create'), 0);
  assert.equal(count('folder.list'), 1);
});

/* ═══ F. 화면 ═══ */
const SA = fs.readFileSync(path.resolve(__dirname, '../../frontend/js/search-app.js'), 'utf8');
function fn(name) {
  let at = SA.indexOf('\nasync function ' + name + '(');
  if (at < 0) at = SA.indexOf('\nfunction ' + name + '(');
  if (at < 0) return '';
  return SA.slice(at + 1, SA.indexOf('\n}', at) + 2);
}
const rvHelpers = [...SA.matchAll(/^(?:async )?function (_rv[A-Z]\w*)\(/gm)].map((m) => m[1]);
const preDecls = (SA.match(/^(?:const|let) _(?:pre|PRE_)\w* = [^\n]*;[^\n]*$/gm) || []).join('\n');

function front(row) {
  const sent = { pre: [], upload: [] };
  const nodes = {};
  const el = (id) => nodes[id] || (nodes[id] = { id, value: '', innerHTML: '', textContent: '', disabled: false, style: {}, className: '',
    classList: { add() {}, remove() {}, toggle() {} } });
  const item = { sheetId: 'sh', tabName: 'tab', gid: '1', rowIndex: 5, recipientName: '김예시', displayName: '김예시', row };
  const g = {
    console: { log() {}, warn() {}, error() {} },
    Date, Math, JSON, Promise, Object, Array, String, Number, Set, Map, Error, AbortController, setTimeout, clearTimeout,
    APP_CONFIG: { GAS_WEB_APP_URL: 'https://fake.invalid/gas' },
    _loadAuthSession: () => ({ name: '김예시', phone8: '12345678' }),
    _ofPostJson: async (url, body) => { sent.pre.push(JSON.parse(JSON.stringify(body))); return { response: { ok: true }, data: { ok: true, verdict: 'pass' } }; },
    gasPostUpload: async (p) => { sent.upload.push(p); return { ok: true, uploadBatchId: 'b1', files: p.files.map((f, i) => ({ fileId: 'f' + i })) }; },
    gasPost: async () => ({ ok: true, complete: true, missingSlots: [] }),
    showToast() {}, showLoading() {}, hideLoading() {}, show() {}, goStep() {},
    _updateReceiptStepActions() {}, _clearSearchCache() {}, escHtml: String,
    _isBlogItem: () => false, _isPostUrl: () => false, _BLOG_POST_URL_HINT: '',
    _csIsReceiptSlot: () => false, _dualReviewItem: () => false, _dualReviewSlotsReady: () => true,
    _csShowVerdict() {}, _csClearVerdict() {}, _csShowRouteNotice() {}, _csClearRouteNotice() {},
    _preRender() {}, _preRenderDup() {}, _showDuplicateBlockModal() {},
    S: { selectedRows: [item], selectedRow: item, files: [], filesByIdx: {}, filesBySlot: {}, captureSlots: null, receiptStepMode: false, step: 2 },
    document: { getElementById: el },
  };
  nodes.memoTxt = { value: '' };
  vm.createContext(g);
  vm.runInContext([preDecls,
    ...['extractProductOption', '_optionFolderName', '_preCtx', '_preCacheCtxKey', '_preCheckOne', '_preIsChecking', '_preAwaitChecks',
      '_preHasBlock', '_preBlockedMessage', '_reviewPhotoRules', '_reviewPhotoSendCheck', ...rvHelpers,
      'submitReview', '_submitReviewSlots'].map(fn)].join('\n'), g);
  return { g, sent, item };
}
const photo = () => ({ b64: 'QUJD', size: 10, type: 'image/png', name: 'a.png', file: {} });

const ROWS = [
  ['옵션 하나', { 상품명: '젤리', 옵션: '100포' }, '100포'],
  ['옵션 여럿', { 옵션1: ' 빨강 ', Option2: 'L', 옵션3: '', 옵션4: '2개' }, '빨강 L 2개'],
  ['특수 문자', { 옵션: "JJ's \\ 1+1 / (대) 'x'" }, "JJ's \\ 1+1 / (대) 'x'"],
  ['옵션 없음', { 상품명: '젤리' }, ''],
  ['빈 행', {}, ''],
];
for (const [label, row, want] of ROWS) {
  test(`F1 ${label} — 확인과 올리기 두 길이 같은 폴더 이름을 보낸다`, async () => {
    const h = front(row);
    await h.g._preCheckOne(photo(), Object.assign(h.g._preCtx(0), { slotKey: 'review' }));
    h.g.S.files = [photo()];
    await h.g.submitReview();
    h.g.S.captureSlots = [{ key: 'review', label: '리뷰', role: 'review' }];
    h.g.S.filesBySlot = { review: [photo()] };
    await h.g.submitReview();
    assert.equal(h.sent.upload.length, 2, '올리기 두 길이 모두 실행됐다');
    assert.deepStrictEqual(h.sent.upload.map((p) => p.optionFolderName), [want, want]);
    assert.equal(h.sent.pre[0].optionFolderName, want);
  });
}

test('F2 묶음(여러 건) — 확인은 그 건의 폴더 이름을 보낸다', async () => {
  const h = front({ 옵션: 'A' });
  h.g.S.selectedRows = [h.item, Object.assign({}, h.item, { rowIndex: 6, row: { 옵션: 'B' } })];
  assert.equal(h.g._preCtx(1).optionFolderName, 'B');
  assert.equal(h.g._preCtx(0).optionFolderName, 'A');
});

test('F3 이름 계산이 던져도 _preCtx 는 계속된다(결정 169)', () => {
  const h = front({ 옵션: 'A' });
  h.g._optionFolderName = () => { throw new Error('boom'); };
  const ctx = h.g._preCtx(0);
  assert.equal(ctx.optionFolderName, '');
  assert.equal(ctx.sheetId, 'sh');
  assert.equal(ctx.rowIndex, 5);
});

test('F4 폴더 이름은 판정 기억의 열쇠에 들어가지 않는다', () => {
  const h = front({ 옵션: 'A' });
  const ctx = h.g._preCtx(0);
  assert.equal(h.g._preCacheCtxKey(photo(), ctx), h.g._preCacheCtxKey(photo(), Object.assign({}, ctx, { optionFolderName: '다른 것' })));
});
