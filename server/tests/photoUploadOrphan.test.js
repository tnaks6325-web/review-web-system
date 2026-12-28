/**
 * photoUploadOrphan.test.js — 포토사진 올리기 「드라이브 고아 파일」 회귀가드 (결정 543)
 * 실행: node tests/photoUploadOrphan.test.js  (PGlite — 저장소 migrations 그대로 · 외부 호출 0 · 가짜 드라이브)
 *
 * 사고: 같은 사진이 동시에 N번 올라오면 N번 모두 「중복 없음」 검사를 통과해 드라이브에 N번 올리고,
 *       DB 에는 1줄만 남고 나머지 N-1개 파일은 어디에도 적히지 않은 채 드라이브에 남았다(고아).
 * 지키는 것:
 *  ① 같은 사진 5번 동시 업로드 → 사진 줄 1개 · 모든 응답 성공(같은 itemId, 새로 만든 1번만 duplicate:false) · 드라이브에 올라간 파일 중 DB 에 안 적힌 것은 전부 휴지통으로
 *  ② 휴지통 이동이 실패해도 사용자 응답은 성공(fail-open) · 경고 로그만
 *  ③ 300장 한도에 걸려 등록이 거절돼도(올린 뒤 경합) 올린 파일을 치운다 · 오류는 원래대로 photo_limit
 *  ④ 등록 중 DB 오류가 나도 파일을 치우고 오류는 그대로 던진다 / 이미 등록된 파일은 절대 치우지 않는다
 *  ⑤ 정상 업로드는 휴지통을 부르지 않는다 · 공개 권한 0(shareAnyone:false) 유지
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let pass = 0;
const t = (name, cond) => { assert(cond, name); pass++; console.log('  ✓ ' + name); };
const SERVER = path.join(__dirname, '..');
const SHEET = 'sheet-orphan-1', TAB = '12월 고아 시험';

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
/* PGlite 는 연결이 하나라서, 진짜 Postgres 의 「연결마다 따로 트랜잭션」을 흉내 내려고 트랜잭션 하나가 끝날 때까지 다른 질의를 줄 세운다. */
function poolOf(db, hooks) {
  let tail = Promise.resolve();
  const acquire = () => { let release; const prev = tail; tail = new Promise(r => { release = r; }); return prev.then(() => release); };
  const raw = async (sql, params) => {
    if (hooks.beforeQuery) await hooks.beforeQuery(sql, params);
    const r = await db.query(sql, params || []);
    return { rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length };
  };
  return {
    query: async (sql, params) => { const rel = await acquire(); try { return await raw(sql, params); } finally { rel(); } },
    connect: async () => { const rel = await acquire(); return { query: raw, release: rel }; },
    on() {}, end: async () => {},
  };
}

(async () => {
  console.log('\n▶ 포토사진 올리기 — 드라이브 고아 파일 (결정 543)\n');
  delete process.env.PHOTO_DISTRIBUTION_OFF;
  process.env.PHOTO_REVIEW_FOLDER_ID = 'folder_test';
  const hooks = {};
  const db = await openDb();
  const pool = poolOf(db, hooks);
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };

  /* 가짜 드라이브 — 올린 파일·휴지통으로 보낸 파일을 모두 적는다. 올리기는 한 박자 늦춰 동시 요청이 모두 검사를 통과하게 한다. */
  const D = { uploaded: [], trashed: [], shareAnyone: [], delayMs: 25, failTrash: false, seq: 0 };
  const drivePath = require.resolve('../src/services/drive.service');
  require.cache[drivePath] = { id: drivePath, filename: drivePath, loaded: true, exports: {
    uploadFileBase64: async (b64, name, mime, folder, opts) => {
      const id = 'drv_' + (++D.seq) + '_aaaaaaaaaaaaaaaaaaaa';
      D.shareAnyone.push(opts && opts.shareAnyone);
      await new Promise(r => setTimeout(r, D.delayMs));
      if (hooks.afterUpload) await hooks.afterUpload(id);
      D.uploaded.push(id);
      return { id };
    },
    trashFiles: async (files) => {
      if (D.failTrash) { return { success: 0, failed: files.length, errors: files.map(f => ({ fileId: f.id, error: 'drive 500' })) }; }
      files.forEach(f => D.trashed.push(f.id));
      return { success: files.length, failed: 0, errors: [] };
    },
    ensureFolderPath: async () => ({ id: 'folder_x' }),
    downloadFile: async () => ({ buffer: Buffer.from('thumb'), mimeType: 'image/jpeg' }),
  } };
  const svc = require('../src/services/photoBundle.service');
  const q = (s, p) => pool.query(s, p);
  const b64 = s => Buffer.from(s).toString('base64');
  const reset = () => { D.uploaded.length = 0; D.trashed.length = 0; D.shareAnyone.length = 0; D.failTrash = false; delete hooks.afterUpload; delete hooks.beforeQuery; };
  const orphans = async () => {
    const live = new Set((await q(`SELECT file_id FROM photo_items`)).rows.map(r => r.file_id));
    return D.uploaded.filter(id => !live.has(id) && !D.trashed.includes(id));
  };

  await q(`INSERT INTO work_orders (id, title, status) VALUES ('wo_orphan1111', 't', 'submitted')`);
  await q(`INSERT INTO recruit_campaigns (id, title, linked_sheet_id, linked_tab_name, review_type, status, photo_use, photo_wait_days, work_kind, channel, source_work_order_id)
           VALUES ('c_orphan', 'c_orphan', $1, $2, '포토', 'active', false, 3, '', '네이버', 'wo_orphan1111')`, [SHEET, TAB]);
  const camp = await svc.campaignById(pool, 'c_orphan');
  const up = (content, extra = {}) => svc.uploadPhoto(pool, camp, { imageBase64: b64(content), mimeType: 'image/jpeg', fileName: 'a.jpg', by: '직원', ...extra });

  /* ⑤ 정상 업로드 */
  console.log('⑤ 정상 업로드는 휴지통을 부르지 않는다');
  reset();
  const ok = await up('photo-normal');
  t('올리면 줄 1개 · 드라이브 1번 · 휴지통 0 · 공개 권한 0', ok.duplicate === false && D.uploaded.length === 1 && D.trashed.length === 0 && D.shareAnyone[0] === false);

  /* ① 같은 사진 5번 동시 */
  console.log('① 같은 사진 5번 동시 업로드');
  reset();
  const res = await Promise.all([1, 2, 3, 4, 5].map(() => up('photo-same')));
  const rows = (await q(`SELECT id, file_id FROM photo_items WHERE content_sha256 = $1 AND deleted_at IS NULL`, [require('crypto').createHash('sha256').update('photo-same').digest('hex')])).rows;
  t('사진 줄은 1개뿐', rows.length === 1);
  t('5번 모두 성공 · 같은 itemId · 새로 만든 것은 1번뿐(나머지 duplicate:true)', res.every(r => r.itemId === Number(rows[0].id)) && res.filter(r => r.duplicate === false).length === 1 && res.filter(r => r.duplicate === true).length === 4);
  t('시험이 동시 경합을 실제로 만들었다(드라이브에 2번 이상 올라감)', D.uploaded.length >= 2);
  const orph = await orphans();
  t('★ 드라이브에 올라간 파일 중 DB 에 안 적힌 것(고아)이 0 — 남은 고아: ' + orph.length, orph.length === 0);
  t('★ 등록된 파일은 휴지통에 보내지 않았다', !D.trashed.includes(rows[0].file_id));
  t('등록된 파일 수 + 휴지통 수 = 올린 수', D.trashed.length + 1 === D.uploaded.length);

  /* ② 휴지통 실패 = 응답은 성공 */
  console.log('② 휴지통 이동이 실패해도 응답은 성공');
  reset(); D.failTrash = true;
  const res2 = await Promise.all([1, 2, 3].map(() => up('photo-trashfail')));
  t('휴지통이 실패해도 3번 모두 성공(같은 itemId)', res2.every(r => r.itemId === res2[0].itemId) && res2.filter(r => r.duplicate === false).length === 1);
  t('줄은 여전히 1개', (await q(`SELECT COUNT(*)::int AS n FROM photo_items WHERE content_sha256 = $1 AND deleted_at IS NULL`, [require('crypto').createHash('sha256').update('photo-trashfail').digest('hex')])).rows[0].n === 1);

  /* ③ 한도 */
  console.log('③ 올린 뒤 300장 한도에 걸리면 파일을 치운다');
  reset();
  await q(`INSERT INTO photo_items (file_id, sheet_id, tab_name) SELECT 'fill_' || g || '_aaaaaaaaaaaaaaaaaaaa', $1, $2 FROM generate_series(1, ${svc.MAX_PHOTOS_PER_WORK - 3 - (await svc.photoCount(pool, camp))}) g`, [SHEET, TAB]);
  const room = svc.MAX_PHOTOS_PER_WORK - (await svc.photoCount(pool, camp));
  /* 올리는 도중에 다른 요청이 빈자리를 모두 채운다 */
  hooks.afterUpload = async () => { delete hooks.afterUpload; await q(`INSERT INTO photo_items (file_id, sheet_id, tab_name) SELECT 'race_' || g || '_aaaaaaaaaaaaaaaaaaaa', $1, $2 FROM generate_series(1, ${room}) g`, [SHEET, TAB]); };
  const lim = await up('photo-limit').then(() => null, e => e);
  t('시험이 「올린 뒤 경합」을 만들었다(드라이브 1번 올림)', D.uploaded.length === 1);
  t('오류는 원래대로 409 photo_limit', lim && lim.code === 'photo_limit' && lim.status === 409);
  t('★ 올린 파일은 휴지통으로 — 고아 0', (await orphans()).length === 0 && D.trashed.length === 1);

  /* ④ DB 오류 */
  console.log('④ 등록 중 DB 오류');
  reset();
  await q(`DELETE FROM photo_items WHERE file_id LIKE 'fill_%' OR file_id LIKE 'race_%'`);
  hooks.beforeQuery = async (sql) => { if (/INSERT INTO photo_items/.test(sql)) { delete hooks.beforeQuery; throw new Error('simulated db failure'); } };
  const dbErr = await up('photo-dberr').then(() => null, e => e);
  t('DB 오류는 그대로 던진다', dbErr && /simulated db failure/.test(dbErr.message));
  t('★ 올린 파일은 휴지통으로 — 고아 0', (await orphans()).length === 0 && D.trashed.length === 1);

  reset();
  /* 이미 등록된 파일은 지우지 않는다 — 등록은 됐는데 응답만 잃은 경우(COMMIT 중 끊김)를 흉내: 올리기 직후 같은 파일 번호를 먼저 등록해 둔다 */
  hooks.afterUpload = async (id) => {
    await q(`INSERT INTO photo_items (file_id, sheet_id, tab_name) VALUES ($1, $2, $3)`, [id, SHEET, TAB]);
    hooks.beforeQuery = async (sql) => { if (/INSERT INTO photo_items/.test(sql)) { delete hooks.beforeQuery; throw new Error('connection lost after commit'); } };
  };
  const lost = await up('photo-lost').then(() => null, e => e);
  t('등록 확인이 되는 파일은 오류가 나도 휴지통에 보내지 않는다', lost && D.trashed.length === 0 && D.uploaded.length === 1);

  console.log(`\n✅ ${pass} passed`);
  process.exit(0);
})().catch(e => { console.error('\n❌ ' + (e && e.stack || e)); process.exit(1); });
