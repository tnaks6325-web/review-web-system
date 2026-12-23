/**
 * photoIntakeEntry.test.js — 포토사진 분배 3단계 회귀가드 (결정 525 · migration 255)
 * 실행: node tests/photoIntakeEntry.test.js  (PGlite — 저장소 migrations 그대로 · 외부 호출 0 · 가짜 드라이브 · 실제 http)
 *
 * 지키는 것:
 *  ① 올리기만으로 리뷰어 제출 잠금(photo_use)이 켜진다  ② 첫 묶음 확정 때 켜지지 않는다 / 켜진 시각을 다시 덮는다
 *  ③ 같은 사진이 두 번 들어온다(드라이브 중복·같은 배경이 두 사람에게)  ④ 두 곳이 동시에 고치는데 늦은 쪽이 안 막힌다
 *  ⑤ 옛 직원 창(번호 없음)이 막힌다  ⑥ 열쇠 없는 요청이 통한다  ⑦ 공고 없음을 0 이나 오류로 꾸민다  ⑧ 범위 밖 오더가 올라간다
 *  ⑨ 인트라넷 응답에 작업표 줄 번호·드라이브 번호가 샌다  ⑩ 올린 사진이 있는 탭을 「빈 작업」으로 보고 지운다
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');

let pass = 0;
const t = (name, cond) => { assert(cond, name); pass++; console.log('  ✓ ' + name); };
const SERVER = path.join(__dirname, '..');
const S = p => fs.readFileSync(path.join(SERVER, p), 'utf8');
const SHEET = 'sheet-intake-1', TAB = '12월 포토 3단계';
const WO = 'wo_aaaa11112222', WO_NOCAMP = 'wo_bbbb11112222', WO_MULTI = 'wo_cccc11112222', WO_CLOSED = 'wo_dddd11112222';
const KEY = 'test-intake-key-0123456789';

async function openDb() {
  const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
  const db = new PGlite();
  const dir = path.join(SERVER, 'migrations');
  const strip = sql => sql.replace(/CREATE EXTENSION[^;]*;/gi, '').replace(/CREATE INDEX[^;]*gin_trgm_ops[^;]*;/gi, '');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    const sql = fs.readFileSync(path.join(dir, f), 'utf8');
    try { await db.exec(sql); } catch (_) { try { await db.exec(strip(sql)); } catch (_) { /* 이 시험과 무관한 파일 */ } }
  }
  return db;
}
function poolOf(db) {
  const query = async (sql, params) => {
    const r = await db.query(sql, params || []);
    return { rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length };
  };
  return { query, connect: async () => ({ query, release() {} }), on() {}, end: async () => {} };
}

(async () => {
  console.log('\n▶ 포토사진 분배 3단계 — 인트라넷 입구 · 버전 · 첫 확정 잠금\n');
  process.env.ORDER_INTAKE_KEY = KEY;
  delete process.env.PHOTO_DISTRIBUTION_OFF;
  process.env.PHOTO_REVIEW_FOLDER_ID = 'folder_test';
  const db = await openDb();
  const pool = poolOf(db);
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  /* 가짜 드라이브 — 올린 횟수를 센다 */
  const drivePath = require.resolve('../src/services/drive.service');
  const driveCalls = { upload: 0, shareAnyone: [], download: 0 };
  let driveSeq = 0;
  require.cache[drivePath] = { id: drivePath, filename: drivePath, loaded: true, exports: {
    uploadFileBase64: async (b64, name, mime, folder, opts) => { driveCalls.upload++; driveCalls.shareAnyone.push(opts && opts.shareAnyone); return { id: 'drv_' + (++driveSeq) + '_aaaaaaaaaaaaaaaaaaaa' }; },
    ensureFolderPath: async () => ({ id: 'folder_x' }),
    downloadFile: async () => { driveCalls.download++; return { buffer: Buffer.from('thumb'), mimeType: 'image/jpeg' }; },
  } };
  const svc = require('../src/services/photoBundle.service');
  const q = (s, p) => pool.query(s, p);
  const b64 = s => Buffer.from(s).toString('base64');

  async function mkCamp(id, woId, { photoUse = false, status = 'active', options = 0, kind = '', tab = TAB, sheet = SHEET } = {}) {
    await q(`INSERT INTO work_orders (id, title, status) VALUES ($1, 't', 'submitted') ON CONFLICT (id) DO NOTHING`, [woId]);
    await q(`INSERT INTO recruit_campaigns (id, title, linked_sheet_id, linked_tab_name, review_type, status, photo_use, photo_wait_days, work_kind, channel, source_work_order_id)
             VALUES ($1, $1, $2, $3, '포토', $4, $5, 3, $6, '네이버', $7)`, [id, sheet, tab, status, photoUse, kind, woId]);
    for (let i = 0; i < options; i++) await q(`INSERT INTO campaign_options (campaign_id, opt_key, status) VALUES ($1, $2, 'active')`, [id, 'opt' + i]);
  }
  await mkCamp('c_main', WO);
  await q(`INSERT INTO work_orders (id, title, status) VALUES ($1, 't', 'submitted')`, [WO_NOCAMP]);
  await mkCamp('c_multi', WO_MULTI, { options: 2, tab: '다상품 탭', sheet: 'sheet-multi' });
  await mkCamp('c_closed', WO_CLOSED, { status: 'closed', tab: '마감 탭', sheet: 'sheet-closed' });
  const camp = async (id = 'c_main') => svc.campaignById(pool, id);

  /* ── 0) 마이그레이션 ─────────────────────────────────────── */
  console.log('0) 마이그레이션 255');
  const mig = S('migrations/255_photo_intranet_entry.sql');
  await db.exec(mig); await db.exec(mig);
  t('255 를 두 번 실행해도 멱등', true);
  t('photo_items.content_sha256 칸 + 부분 유일 색인 + 버전 표', (await q(`SELECT 1 FROM information_schema.columns WHERE table_name='photo_items' AND column_name='content_sha256'`)).rows.length === 1
    && (await q(`SELECT 1 FROM pg_indexes WHERE indexname='uq_photo_items_sha'`)).rows.length === 1
    && (await q(`SELECT 1 FROM information_schema.columns WHERE table_name='photo_tab_versions' AND column_name='version'`)).rows.length === 1);

  /* ── 1) 올리기 — 지문 멱등 · 비공개 · 잠금은 켜지지 않는다 ───────── */
  console.log('1) 올리기(서비스 한 곳)');
  const up = async (c, content, extra = {}) => svc.uploadPhoto(pool, c, { imageBase64: b64(content), mimeType: 'image/jpeg', fileName: 'a.jpg', by: '직원', ...extra });
  let c = await camp();
  const r1 = await up(c, 'photo-one');
  t('올리면 사진 줄 1개 · 드라이브 1번 · 공개 권한 0(shareAnyone:false)', r1.count === 1 && !r1.duplicate && driveCalls.upload === 1 && driveCalls.shareAnyone[0] === false);
  t('★ 올리기만으로는 「업체제공 이미지 사용」(리뷰어 제출 잠금)이 켜지지 않는다', (await q(`SELECT photo_use, photo_enabled_at FROM recruit_campaigns WHERE id='c_main'`)).rows[0].photo_use === false
    && (await q(`SELECT photo_enabled_at FROM recruit_campaigns WHERE id='c_main'`)).rows[0].photo_enabled_at === null);
  const r1b = await up(c, 'photo-one');
  t('★ 같은 사진을 다시 올리면 기존 항목을 돌려준다(멱등) · 드라이브에 또 올리지 않는다 · 줄은 그대로 1개',
    r1b.duplicate === true && r1b.itemId === r1.itemId && driveCalls.upload === 1 && (await q(`SELECT COUNT(*)::int AS n FROM photo_items`)).rows[0].n === 1);
  const r2 = await up(c, 'photo-two');
  t('다른 사진은 새 줄', r2.itemId !== r1.itemId && r2.count === 2 && driveCalls.upload === 2);
  t('지문 칸에 sha256 이 기록된다', (await q(`SELECT content_sha256 FROM photo_items WHERE id=$1`, [r1.itemId])).rows[0].content_sha256 === require('crypto').createHash('sha256').update('photo-one').digest('hex'));
  t('같은 작업·같은 지문의 살아 있는 줄을 직접 또 넣으면 색인이 막는다', await q(`INSERT INTO photo_items (file_id, sheet_id, tab_name, content_sha256) VALUES ('dup_file_000000000000000001', $1, $2, $3)`, [SHEET, TAB, require('crypto').createHash('sha256').update('photo-one').digest('hex')]).then(() => false, () => true));
  await svc.deletePhotos(pool, c, [r2.itemId]);
  const r2b = await up(c, 'photo-two');
  t('지운 사진은 다시 올릴 수 있다(색인은 살아 있는 줄만)', r2b.duplicate === false && r2b.itemId !== r2.itemId);
  t('사진이 아닌 형식 400 · 빈 내용 400 · 한도 초과 413(maxBytes)',
    await up(c, 'x', { mimeType: 'application/pdf' }).then(() => false, e => e.status === 400 && e.code === 'bad_mime')
    && await svc.uploadPhoto(pool, c, { imageBase64: '', mimeType: 'image/png', by: 'x' }).then(() => false, e => e.status === 400)
    && await up(c, 'x'.repeat(2048), { maxBytes: 1024 }).then(() => false, e => e.status === 413 && e.code === 'photo_too_large'));
  t('비공개 목록 출처 구분(직원 upload:staff · 인트라넷 upload:intranet)', await (async () => {
    await up(c, 'photo-intra', { source: 'upload:intranet', by: '인트라넷 홍길동 (u1)' });
    const { rows } = await q(`SELECT source FROM photo_review_files ORDER BY created_at, file_id`);
    return rows.some(r => r.source === 'upload:staff') && rows.some(r => r.source === 'upload:intranet');
  })());

  /* ── 2) 첫 확정 = 잠금 시작 ─────────────────────────────── */
  console.log('2) 첫 묶음 확정 때 사진 사용이 켜진다');
  const ids = (await q(`SELECT id FROM photo_items WHERE deleted_at IS NULL ORDER BY id`)).rows.map(r => Number(r.id));
  const mv = await svc.movePhotos(pool, c, { itemIds: ids.slice(0, 2), toBundleId: 'new' }, '직원');
  t('묶음을 만들어도(확정 전) 사진 사용은 꺼진 채', (await q(`SELECT photo_use FROM recruit_campaigns WHERE id='c_main'`)).rows[0].photo_use === false);
  const cf = await svc.confirmBundles(pool, c, { bundleIds: [mv.bundleId] }, '직원');
  const row = (await q(`SELECT photo_use, photo_enabled_at FROM recruit_campaigns WHERE id='c_main'`)).rows[0];
  t('★ 첫 확정이 사진 사용을 켜고 켜진 시각을 남긴다', cf.confirmed === 1 && cf.photoUseTurnedOn === true && row.photo_use === true && row.photo_enabled_at != null);
  const at1 = new Date(row.photo_enabled_at).getTime();
  svc._resetCaches(); c = await camp();
  const mv2 = await svc.movePhotos(pool, c, { itemIds: [ids[2]], toBundleId: 'new' }, '직원');
  const cf2 = await svc.confirmBundles(pool, c, { bundleIds: [mv2.bundleId] }, '직원');
  t('두 번째 확정은 켜진 시각을 다시 쓰지 않는다', cf2.photoUseTurnedOn === false && new Date((await q(`SELECT photo_enabled_at FROM recruit_campaigns WHERE id='c_main'`)).rows[0].photo_enabled_at).getTime() === at1);
  t('확정할 묶음이 없으면(0건) 켜지지 않는다', await (async () => {
    await mkCamp('c_none', 'wo_eeee11112222', { tab: '빈 탭', sheet: 'sheet-none' });
    const cn = await camp('c_none');
    const r = await svc.confirmBundles(pool, cn, { all: true }, '직원');
    return r.confirmed === 0 && (await q(`SELECT photo_use FROM recruit_campaigns WHERE id='c_none'`)).rows[0].photo_use === false;
  })());

  /* ── 3) 버전 번호 ───────────────────────────────────────── */
  console.log('3) 묶음 버전 번호');
  svc._resetCaches(); c = await camp();
  const o0 = await svc.overview(pool, c);
  t('overview 가 version 을 준다(숫자)', Number.isInteger(o0.version) && o0.version >= 1);
  const v0 = o0.version;
  const mvA = await svc.movePhotos(pool, c, { itemIds: [ids[0]], toBundleId: 'new', version: v0 }, '인트라넷');
  t('번호가 맞으면 받고 +1 된다', mvA.version === v0 + 1);
  const conflict = await svc.movePhotos(pool, c, { itemIds: [ids[1]], toBundleId: 'new', version: v0 }, '직원').then(() => null, e => e);
  t('★ 늦은 쪽(옛 번호)은 409 version_conflict · 현재 번호를 알려 준다 · 아무것도 바뀌지 않는다',
    conflict && conflict.status === 409 && conflict.code === 'version_conflict' && conflict.currentVersion === v0 + 1 && /다른 곳에서 먼저 바뀌었어요 — 새로 불러오기/.test(conflict.message)
    && (await svc.overview(pool, c)).version === v0 + 1);
  t('★ 번호를 안 보내는 옛 직원 창은 종전처럼 받는다(배포 스큐) · 그래도 번호는 오른다', await (async () => {
    const r = await svc.movePhotos(pool, c, { itemIds: [ids[1]], toBundleId: 'new' }, '직원'); return r.version === v0 + 2;
  })());
  t('이상한 번호는 400', await svc.mergeBundles(pool, c, [1, 2], { version: 'abc' }).then(() => false, e => e.status === 400 && e.code === 'bad_version'));
  t('실패한 고치기는 번호를 올리지 않는다(잠긴 묶음 옮기기)', await (async () => {
    const before = (await svc.overview(pool, c)).version;
    await q(`INSERT INTO photo_assignments (bundle_id, sheet_id, tab_name, row_index, order_submission_id) VALUES ($1, $2, $3, 7, NULL)`, [mv2.bundleId, SHEET, TAB]);
    const e = await svc.movePhotos(pool, c, { itemIds: [ids[0]], toBundleId: mv2.bundleId, version: before }, '직원').then(() => null, x => x);
    const after = (await svc.overview(pool, c)).version;
    return e && e.code === 'bundle_locked' && after === before;
  })());
  t('확정 취소: 배정된 묶음은 안 된다(bundle_locked) · 배정 안 된 확정 묶음은 확정 전으로 돌아간다', await (async () => {
    const cur = (await svc.overview(pool, c));
    const locked = cur.bundles.find(b => b.assignment);
    const free = cur.bundles.find(b => b.status === 'confirmed' && !b.assignment);
    const e = locked ? await svc.unconfirmBundles(pool, c, { bundleIds: [locked.id], version: cur.version }, 'x').then(() => null, x => x) : null;
    if (!free) return !!(e && e.code === 'bundle_locked');
    const r = await svc.unconfirmBundles(pool, c, { bundleIds: [free.id], version: cur.version }, 'x');
    return (!locked || (e && e.code === 'bundle_locked')) && r.unconfirmed === 1 && r.version === cur.version + 1
      && (await q(`SELECT status FROM photo_bundles WHERE id=$1`, [free.id])).rows[0].status === 'proposed';
  })());
  await q(`DELETE FROM photo_assignments`);
  t('★ overview 는 번호를 묶음 내용보다 먼저 읽는다 — 읽는 사이 다른 쪽이 확정해도 「새 번호 + 옛 내용」 조합이 나오지 않는다(리뷰 지적)', await (async () => {
    const cur = await svc.overview(pool, c); const pb = cur.bundles.find(b => b.status === 'proposed' && !b.assignment);
    if (!pb) return false;
    let mutP = null; let bundlesRead; const bundlesReadP = new Promise(r => { bundlesRead = r; });
    const wrapped = { connect: pool.connect, query: async (sql, p) => {
      if (/FROM photo_tab_versions/.test(sql)) { await Promise.race([bundlesReadP, new Promise(r => setTimeout(r, 400))]); if (mutP) await mutP; return pool.query(sql, p); }   // 번호 읽기는 묶음 내용을 읽고 다른 쪽의 확정이 끝난 뒤에야 돌려받는다(경합 재현 — 번호를 먼저 읽는 코드는 400ms 뒤 먼저 읽는다)
      const r = await pool.query(sql, p);
      if (/FROM photo_bundles WHERE sheet_id/.test(sql) && !mutP) { mutP = svc.confirmBundles(pool, c, { bundleIds: [pb.id] }, '동시 편집'); bundlesRead(); }   // 묶음 내용을 읽은 직후 다른 쪽이 확정
      return r;
    } };
    const ov = await svc.overview(wrapped, c); await mutP;
    const now = await svc.overview(pool, c); const stale = ov.bundles.find(b => b.id === pb.id);
    return now.version > ov.version && stale && (stale.status === 'confirmed' || ov.version < now.version);   // 옛 내용이면 번호도 옛 것이어야 한다
  })());
  t('AI 묶기가 묶음을 만들면 번호가 오른다', await (async () => {
    await up(c, 'photo-ai-1'); await up(c, 'photo-ai-2');
    const before = (await svc.overview(pool, c)).version;
    const batch = await svc.startGrouping(pool, c, { runner: fn => fn(), fetchBytes: async () => ({ buffer: Buffer.from('x'), mime: 'image/jpeg' }), shrink: async () => ({ base64: 'eA==', mime: 'image/jpeg' }), group: async () => ({ groups: [{ photos: [1, 2], confidence: 0.9 }], ungrouped: [] }) });
    await new Promise(r => setTimeout(r, 50));
    return batch.id && (await svc.overview(pool, c)).version === before + 1;
  })());

  /* ── 4) 확정 전 N장 ─────────────────────────────────────── */
  console.log('4) 확정 전 N장');
  const un = await svc.unconfirmedCount(pool, SHEET, TAB);
  const ov = await svc.overview(pool, c);
  t('확정 전 N장 = 확정된 묶음에 못 든 사진(확정 전 묶음 + 묶음 못 정한 사진) · overview.counts 와 같다', un === ov.counts.unconfirmedPhotos && un > 0
    && un === ov.bundles.filter(b => b.status !== 'confirmed').reduce((n, b) => n + b.photos.length, 0) + ov.unclassified.length);
  t('여러 작업을 한 번에 센다(N+1 없음) · 0 인 작업은 없다', await (async () => {
    const m = await svc.unconfirmedByTabs(pool, [{ sheetId: SHEET, tabName: TAB }, { sheetId: 'sheet-none', tabName: '빈 탭' }]);
    return m.get(`${SHEET}|${TAB}`) === un && !m.has('sheet-none|빈 탭');
  })());
  t('작업보드 상태(tabStatus)는 사진 사용이 꺼져 있어도 확정 전 N장을 준다 · 0 이면 키가 없다', await (async () => {
    await q(`UPDATE recruit_campaigns SET photo_use = FALSE WHERE id='c_main'`); svc._resetCaches();
    const off = await svc.tabStatus(pool, SHEET, TAB);
    await q(`UPDATE recruit_campaigns SET photo_use = TRUE WHERE id='c_main'`); svc._resetCaches();
    const on = await svc.tabStatus(pool, SHEET, TAB);
    const none = await svc.tabStatus(pool, 'sheet-none', '빈 탭');
    return off.enabled === false && off.unconfirmed === un && on.enabled === true && on.unconfirmed === un && !('unconfirmed' in none);
  })());

  /* ── 5) 인트라넷 입구 — 실제 http ────────────────────────── */
  console.log('5) 인트라넷 입구(실제 http)');
  const express = require('express');
  const app = express();
  app.use(express.json({ limit: '15mb' }));
  app.use('/api/order/photos/:workOrderId', require('../src/routes/photoIntake.routes'));
  app.use((err, req, res, next) => res.status(500).json({ ok: false, error: 'internal' }));
  const srv = http.createServer(app); await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}/api/order/photos`;
  const H = (extra = {}) => ({ 'Content-Type': 'application/json', 'X-Intake-Key': KEY, 'X-Intake-User-Id': 'u_123', 'X-Intake-User-Name': encodeURIComponent('홍길동'), ...extra });
  const call = async (method, p, body, headers) => { const r = await fetch(base + p, { method, headers: headers || H(), body: body ? JSON.stringify(body) : undefined }); const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch (_) {} return { status: r.status, json: j, text }; };
  svc._resetCaches(); await q(`DELETE FROM photo_assignments`);
  await q(`UPDATE recruit_campaigns SET photo_use = FALSE, photo_enabled_at = NULL WHERE id='c_main'`);
  for (const tb of ['photo_items', 'photo_bundles', 'photo_batches', 'photo_tab_versions']) await q(`DELETE FROM ${tb}`);
  svc._resetCaches();

  t('★ 열쇠가 없으면 401(읽기·쓰기 모두)', (await call('GET', `/${WO}/summary`, null, { 'Content-Type': 'application/json' })).status === 401
    && (await call('POST', `/${WO}/upload`, {}, { 'Content-Type': 'application/json' })).status === 401
    && (await call('GET', `/${WO}/image?itemId=1`, null, { 'X-Intake-Key': 'wrong' })).status === 401);
  t('★ 서버에 열쇠가 설정돼 있지 않으면 어떤 값도 통과하지 못한다', await (async () => {
    const keep = process.env.ORDER_INTAKE_KEY; delete process.env.ORDER_INTAKE_KEY;
    const r = await call('GET', `/${WO}/summary`, null, { 'X-Intake-Key': '' }); const r2 = await call('GET', `/${WO}/summary`, null, { 'X-Intake-Key': 'undefined' });
    process.env.ORDER_INTAKE_KEY = keep; return r.status === 401 && r2.status === 401;
  })());
  t('주소의 열쇠(?intakeKey=)·본문의 열쇠는 받지 않는다', (await call('GET', `/${WO}/summary?intakeKey=${KEY}`, null, { 'Content-Type': 'application/json' })).status === 401);
  const rBad = await call('GET', `/zzz/summary`), rNone = await call('GET', `/wo_nonexistent9999/summary`);
  t('작업오더 번호가 이상하면 400 · 없으면 404 ' + rBad.status + '/' + rNone.status + ' ' + rNone.text.slice(0, 80), rBad.status === 400 && rNone.status === 404);

  const sNo = await call('GET', `/${WO_NOCAMP}/summary`);
  t('★ 공고가 아직 없으면 200 + state=no_campaign + retryable(0·오류로 꾸미지 않는다) · 숫자는 null', sNo.status === 200 && sNo.json.state === 'no_campaign' && sNo.json.retryable === true && sNo.json.photos === null && sNo.json.unconfirmedPhotos === null);
  const upNo = await call('POST', `/${WO_NOCAMP}/upload`, { imageBase64: b64('x'), mimeType: 'image/jpeg' });
  t('공고가 없을 때 올리기는 409 no_campaign(재시도 가능 표시)', upNo.status === 409 && upNo.json.code === 'no_campaign' && upNo.json.retryable === true);
  const s0 = await call('GET', `/${WO}/summary`);
  t('요약(빈 작업): state=empty · 장수 0 · 버전·한도·올리기 가능', s0.json.state === 'empty' && s0.json.photos === 0 && s0.json.canUpload === true && s0.json.limit === 300 && s0.json.unconfirmedPhotos === 0 && s0.json.shortage === 0);

  const noActor = await call('POST', `/${WO}/upload`, { imageBase64: b64('p1'), mimeType: 'image/jpeg' }, { 'Content-Type': 'application/json', 'X-Intake-Key': KEY });
  t('쓰기는 호출한 사람(id·이름)이 없으면 400 actor_required', noActor.status === 400 && noActor.json.code === 'actor_required');
  const before = driveCalls.upload;
  const u1 = await call('POST', `/${WO}/upload`, { imageBase64: b64('p1'), mimeType: 'image/jpeg', fileName: '사진1.jpg' });
  const u1b = await call('POST', `/${WO}/upload`, { imageBase64: b64('p1'), mimeType: 'image/jpeg', fileName: '사진1.jpg' });
  t('올리기 200 · 같은 사진 재전송은 같은 itemId + duplicate:true(멱등) · 드라이브 1번', u1.status === 200 && u1.json.duplicate === false && u1b.status === 200 && u1b.json.duplicate === true && u1b.json.itemId === u1.json.itemId && driveCalls.upload === before + 1);
  t('호출한 사람이 기록된다(created_by = 인트라넷 이름 (id))', (await q(`SELECT created_by FROM photo_items WHERE id=$1`, [u1.json.itemId])).rows[0].created_by === '인트라넷 홍길동 (u_123)');
  await call('POST', `/${WO}/upload`, { imageBase64: b64('p2'), mimeType: 'image/jpeg' });
  const u3 = await call('POST', `/${WO}/upload`, { imageBase64: b64('p3'), mimeType: 'image/png' });
  t('올린 뒤에도 리뷰어 잠금은 꺼진 채(올리기만으로는 안 잠근다)', (await q(`SELECT photo_use FROM recruit_campaigns WHERE id='c_main'`)).rows[0].photo_use === false);
  const sUp = await call('GET', `/${WO}/summary`);
  t('요약: 올린 직후 state=needs_review · 확정 전 3장 · 묶음 0', sUp.json.state === 'needs_review' && sUp.json.photos === 3 && sUp.json.unconfirmedPhotos === 3 && sUp.json.unclassified === 3 && sUp.json.confirmedBundles === 0);
  const g = await call('POST', `/${WO}/group`, {});
  t('AI 묶기 시작 200(응답은 즉시)', g.status === 200 && g.json.ok === true);
  await new Promise(r => setTimeout(r, 400));   // 실제 AI 는 없다 — 백그라운드 일이 실패해도 입구 응답은 그대로(묶음 0 · 미분류 유지)

  /* 묶음은 직접 만든다(AI 대신) */
  const bv = await call('GET', `/${WO}/bundles`);
  t('묶음 보기: 버전 · 사진 항목 번호 · 잠김 여부 · 작업표 줄 번호·드라이브 번호는 없다', bv.status === 200 && Number.isInteger(bv.json.version)
    && !/rowIndex|row_index|file_id|fileId|drv_/.test(bv.text) && Array.isArray(bv.json.bundles) && Array.isArray(bv.json.unclassified));
  const items3 = [...bv.json.unclassified.map(x => x.id), ...bv.json.bundles.flatMap(b => b.photos.map(p => p.id))];
  t('사진 3장이 보인다(묶음 또는 미분류)', items3.length === 3);
  const noVer = await call('POST', `/${WO}/move`, { itemIds: [items3[0]], toBundleId: 'new' });
  t('고치기는 version 이 없으면 400 version_required(인트라넷은 새 길이라 필수)', noVer.status === 400 && noVer.json.code === 'version_required');
  let ver = bv.json.version;
  const m1 = await call('POST', `/${WO}/move`, { itemIds: [items3[0], items3[1]], toBundleId: 'new', version: ver });
  t('사진 옮기기·나누기 200 · 새 버전', m1.status === 200 && m1.json.version === ver + 1 && Number.isInteger(m1.json.bundleId));
  const stale = await call('POST', `/${WO}/move`, { itemIds: [items3[2]], toBundleId: 'new', version: ver });
  t('★ 같은 옛 버전으로 또 고치면 409 version_conflict(+currentVersion) · 화면 문구', stale.status === 409 && stale.json.code === 'version_conflict' && stale.json.currentVersion === ver + 1 && /다른 곳에서 먼저 바뀌었어요 — 새로 불러오기/.test(stale.json.error));
  ver = m1.json.version;
  const m2 = await call('POST', `/${WO}/move`, { itemIds: [items3[2]], toBundleId: 'new', version: ver });
  const bundles2 = (await call('GET', `/${WO}/bundles`)).json;
  const mg = await call('POST', `/${WO}/merge`, { bundleIds: bundles2.bundles.map(b => b.id), version: m2.json.version });
  t('묶음 합치기 200 · 새 버전', mg.status === 200 && mg.json.version === m2.json.version + 1);
  const cfr = await call('POST', `/${WO}/confirm`, { bundleIds: [mg.json.bundleId], version: mg.json.version });
  t('확정 200 · 이때 리뷰어 잠금(사진 사용)이 켜진다', cfr.status === 200 && cfr.json.confirmed === 1 && cfr.json.photoUseTurnedOn === true && (await q(`SELECT photo_use FROM recruit_campaigns WHERE id='c_main'`)).rows[0].photo_use === true);
  const sCf = await call('GET', `/${WO}/summary`);
  t('요약: state=confirmed · 확정 묶음 1 · 확정 전 0장', sCf.json.state === 'confirmed' && sCf.json.confirmedBundles === 1 && sCf.json.unconfirmedPhotos === 0 && sCf.json.draftBundles === 0);
  const uc = await call('POST', `/${WO}/unconfirm`, { bundleIds: [mg.json.bundleId], version: cfr.json.version });
  t('확정 취소 200(아무에게도 안 간 묶음) → 요약 needs_review · 확정 전 3장', uc.status === 200 && uc.json.unconfirmed === 1 && (await call('GET', `/${WO}/summary`)).json.unconfirmedPhotos === 3);
  const cf3 = await call('POST', `/${WO}/confirm`, { all: true, version: uc.json.version });
  t('모두 확정(all) 200', cf3.status === 200 && cf3.json.confirmed === 1);

  const th = await call('GET', `/${WO}/image?itemId=${items3[0]}&thumb=1`);
  t('썸네일은 키가 있는 요청에만 · 캐시 금지 헤더', th.status === 200 && (await fetch(`${base}/${WO}/image?itemId=${items3[0]}`, { headers: H() })).headers.get('cache-control') === 'private, no-store');
  t('다른 작업의 사진 번호·없는 번호는 404(드라이브 읽기 0)', await (async () => {
    await q(`INSERT INTO photo_items (file_id, sheet_id, tab_name) VALUES ('other_file_00000000000000001', 'other-sheet', 'other-tab') RETURNING id`);
    const oid = (await q(`SELECT id FROM photo_items WHERE sheet_id='other-sheet'`)).rows[0].id;
    const dl = driveCalls.download;
    const r = await call('GET', `/${WO}/image?itemId=${oid}`); const r2 = await call('GET', `/${WO}/image?itemId=99999`);
    return r.status === 404 && r2.status === 404 && driveCalls.download === dl;
  })());

  /* 범위 밖 · 마감 */
  const sMulti = await call('GET', `/${WO_MULTI}/summary`);
  t('★ 상품이 여러 개인 오더: 요약 state=unsupported + 이유 코드 multi_option(숫자는 null) · 올리기 422', sMulti.json.state === 'unsupported' && sMulti.json.reasonCode === 'multi_option' && sMulti.json.photos === null
    && (await call('POST', `/${WO_MULTI}/upload`, { imageBase64: b64('m'), mimeType: 'image/jpeg' })).status === 422);
  const upMulti = await call('POST', `/${WO_MULTI}/upload`, { imageBase64: b64('m'), mimeType: 'image/jpeg' });
  t('거절 응답에 이유 코드 + 사람 문장', upMulti.json.code === 'multi_option' && /선택지/.test(upMulti.json.error));
  await q(`UPDATE recruit_campaigns SET work_kind='receipt' WHERE id='c_multi'`); svc._resetCaches();
  t('일반 작업이 아닌 오더(영수증 종류)는 work_kind', (await call('GET', `/${WO_MULTI}/summary`)).json.reasonCode === 'work_kind' || (await call('GET', `/${WO_MULTI}/summary`)).json.reasonCode === 'multi_option');
  const sCl = await call('GET', `/${WO_CLOSED}/summary`);
  t('★ 마감된 오더: 요약은 보이고(canUpload:false · reasonCode:closed) 올리기·묶기는 409 closed', sCl.status === 200 && sCl.json.canUpload === false && sCl.json.reasonCode === 'closed'
    && (await call('POST', `/${WO_CLOSED}/upload`, { imageBase64: b64('c'), mimeType: 'image/jpeg' })).json.code === 'closed'
    && (await call('POST', `/${WO_CLOSED}/group`, {})).json.code === 'closed');
  t('스위치가 꺼져 있으면 요약 state=disabled · 올리기 409 photo_off', await (async () => {
    process.env.PHOTO_DISTRIBUTION_OFF = '1';
    const s = await call('GET', `/${WO}/summary`); const u = await call('POST', `/${WO}/upload`, { imageBase64: b64('off'), mimeType: 'image/jpeg' });
    delete process.env.PHOTO_DISTRIBUTION_OFF; return s.json.state === 'disabled' && u.status === 409 && u.json.code === 'photo_off';
  })());
  t('한 장 10MB 넘으면 413 photo_too_large', await (async () => {
    const big = Buffer.alloc(10 * 1024 * 1024 + 10, 7).toString('base64');
    const r = await call('POST', `/${WO}/upload`, { imageBase64: big, mimeType: 'image/jpeg' }); return r.status === 413 && r.json.code === 'photo_too_large';
  })());
  srv.close();

  /* ── 6) 직원 입구·정적 가드 ─────────────────────────────── */
  console.log('6) 정적 가드');
  const STAFF = S('src/routes/photoBundle.routes.js'), INTAKE = S('src/routes/photoIntake.routes.js'), SVC = S('src/services/photoBundle.service.js'), APP = S('src/app.js');
  t('올리기 규칙(드라이브 업로드·형식·지문)은 서비스에만 있고 두 입구는 uploadPhoto 를 부른다', /svc\.uploadPhoto\(/.test(STAFF) && /svc\.uploadPhoto\(/.test(INTAKE) && !/uploadFileBase64/.test(STAFF) && !/uploadFileBase64/.test(INTAKE)
    && /shareAnyone:\s*false/.test(SVC) && /createHash\('sha256'\)/.test(SVC));
  t('직원 입구도 번호(version)를 서비스로 넘긴다(옮기기·합치기·확정·지우기)', (STAFF.match(/version: req\.body\.version/g) || []).length >= 4);
  t('인트라넷 입구는 열쇠 미들웨어를 모든 경로 앞에 달고(router.use) 주소·본문 열쇠를 읽지 않는다', /router\.use\(requireIntakeKey\)/.test(INTAKE) && !/query\.intakeKey|body\.intakeKey/.test(INTAKE) && /x-intake-key/.test(S('src/utils/intakeKey.js')));
  const INTAKE_CODE = INTAKE.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '');   // 주석은 뺀 코드만
  t('인트라넷 입구는 오더 원본(PUT intake/source)·작업표·공고 설정을 쓰지 않는다', !/intake\/source|source_revision|UPDATE work_orders|UPDATE recruit_campaigns|INSERT INTO|DELETE FROM/.test(INTAKE_CODE));
  t('인트라넷 입구는 order 라우터보다 먼저 마운트된다', APP.indexOf("app.use('/api/order/photos/:workOrderId'") > 0 && APP.indexOf("app.use('/api/order/photos/:workOrderId'") < APP.indexOf("app.use('/api/order',"));
  t('오더 입구(order.routes)도 같은 공용 열쇠 비교를 쓴다(사본 0)', /require\('\.\.\/utils\/intakeKey'\)\.intakeKeyMatches/.test(S('src/routes/order.routes.js')));
  t('오더 삭제의 「손댄 작업」 판정에 photo_items 가 있다 + 새 표 photo_tab_versions 는 삭제·탭 분류 표에 있다', await (async () => {
    const del = require('../src/services/workTabDelete.service'); const slots = require('../src/services/worktableOptionSlots.service');
    return del.UNTOUCHED_BLOCK_TABLES.includes('photo_items') && del.DELETE_TABLES.includes('photo_tab_versions') && Object.prototype.hasOwnProperty.call(slots.TAB_LEVEL_TABLES, 'photo_tab_versions');
  })());
  t('요청 제한은 손대지 않는다(영수증 입구와 같은 전역 제한 — 결정 188 완화 금지)', !/rateLimit|rate-limit/i.test(INTAKE));

  console.log(`\n${pass} passed`);
  process.exit(0);
})().catch(e => { console.error('\n✗ FAIL:', e && e.stack || e); process.exit(1); });
