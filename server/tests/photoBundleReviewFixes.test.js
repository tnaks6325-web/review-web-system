/**
 * photoBundleReviewFixes.test.js — 포토사진 자동 분배 PR #1988 의 코드 리뷰 6건 회귀가드 (결정 511 · migration 247)
 * 실행: node tests/photoBundleReviewFixes.test.js  (PGlite — 저장소 migrations 그대로 · 외부 호출 0)
 *
 *  1) 행별 리뷰형태(리뷰옵션 칸)가 공고 유형보다 먼저 — SQL 판정이 `reviewType.resolveReviewType` 과 같은 결과를 내는지 입력 묶음으로 대조
 *  2) 리뷰어 카드: clear() 가 이전 요청·타이머를 무효로 만든다
 *  3) 독촉 게이트: 남은 묶음 수 ≤ 나보다 앞선 못 받은 줄 수 이면 「기다림」
 *  4) 배정은 「그 주문」에 묶인다 — 맨 끝 줄을 지운 뒤 같은 좌표에 다른 주문이 들어와도 앞사람 묶음이 안 보인다
 *  5) 탭 이름을 바꾸면 사진 표 5개가 같이 옮겨진다(표가 없으면 건너뜀)
 *  6) HTTP 200 + error 필드 응답은 실패로 읽는다(직원 화면 · 리뷰어 화면)
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0;
// PB_SOFT=1 이면 첫 실패에서 멈추지 않고 전부 보여 준다(옛 코드에서 RED 를 건건이 확인하는 용도)
const SOFT = process.env.PB_SOFT === '1'; const failed = [];
const t = (name, cond) => { if (SOFT && !cond) { failed.push(name); console.log('  ✗ ' + name); return; } assert(cond, name); pass++; console.log('  ✓ ' + name); };
const SERVER = path.join(__dirname, '..');
const FRONT = path.join(SERVER, '..', 'frontend');
const SHEET = 'sheet-photo-fix', TAB = '12월 포토 수정';
const CAMP = 'camp_photo_fix';

/* ── 프런트 시험 도우미: 실제 파일을 vm 에 올린다 ─────────────────────── */
function fakeEl() {
  const attrs = {};
  return { innerHTML: '', disabled: false, textContent: '', setAttribute(k, v) { attrs[k] = String(v); }, getAttribute(k) { return k in attrs ? attrs[k] : null; },
    removeAttribute(k) { delete attrs[k]; }, hasAttribute(k) { return k in attrs; }, contains() { return true; }, querySelector() { return null; } };
}
function loadFront(file, fetchImpl) {
  const els = { photoDistHost: fakeEl(), btnSubmit: fakeEl(), btnToReceipt: fakeEl() };
  const win = {};
  const ctx = { window: win, document: { getElementById: id => els[id] || null, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], createElement: fakeEl },
    fetch: fetchImpl, URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} }, console, setTimeout, clearTimeout, Promise, JSON, Object, Number, String, Array, Error, Date, encodeURIComponent,
    _getAuthHeaders: () => ({}), API_BASE_URL: '' };
  win.window = win; Object.assign(win, ctx);
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(FRONT, 'js', file), 'utf8'), ctx);
  return { win: ctx.window, els, ctx };
}
const deferred = () => { let res; const p = new Promise(r => { res = r; }); return { p, res }; };
const jsonResp = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, blob: async () => ({ type: 'application/json' }) });
const tick = () => new Promise(r => setTimeout(r, 0));

async function frontTests() {
  console.log('2) 리뷰어 카드 — clear() 가 이전 요청을 무효로 만든다');
  {
    const first = deferred(); let calls = 0;
    const { win, els } = loadFront('photo-dist-reviewer.js', () => { calls++; return first.p; });
    const one = { sheetId: 's', tabName: 't', rowIndex: 5 };
    const pending = win.PhotoDist.load([one]);
    await tick();
    t('한 줄 제출 화면: 사진 상태를 물어 본다(요청 1건)', calls === 1);
    win.PhotoDist.load([one, { sheetId: 's', tabName: 't', rowIndex: 6 }]);   // 여러 줄 화면으로 바뀜 — 사진 상태는 묻지 않고 돌아간다
    await tick();
    first.res(jsonResp(200, { ok: true, state: 'waiting', daysLeft: 2, count: 0 }));
    await pending; await tick();
    t('★ 늦게 온 옛 줄 응답이 카드를 그리지 않는다', els.photoDistHost.innerHTML === '');
    t('★ 옛 줄 응답이 지금 화면의 제출 버튼을 잠그지 않는다', els.btnSubmit.disabled === false && els.btnSubmit.getAttribute('data-pdlock') === null);
    t('상태는 off', win.PhotoDist._state().state === 'off');
    const seqBefore = win.PhotoDist._state().seq;
    win.PhotoDist.clear();
    t('clear() 는 요청 번호를 올린다(진행 중 요청·타이머 무효)', win.PhotoDist._state().seq === seqBefore + 1);
  }

  console.log('6) HTTP 200 + error 응답은 실패로 읽는다');
  {
    const { win, els } = loadFront('photo-dist-reviewer.js', async () => jsonResp(200, { error: '서버 오류' }));
    await win.PhotoDist.load([{ sheetId: 's', tabName: 't', rowIndex: 5 }]);
    t('★ 리뷰어 카드: HTTP 200 + error 필드면 카드도 잠금도 없다', els.photoDistHost.innerHTML === '' && win.PhotoDist._state().state === 'off' && els.btnSubmit.disabled === false);
    const okCase = loadFront('photo-dist-reviewer.js', async () => jsonResp(200, { ok: true, state: 'waiting', daysLeft: 2, count: 0 }));
    await okCase.win.PhotoDist.load([{ sheetId: 's', tabName: 't', rowIndex: 5 }]);
    t('(대조) 정상 waiting 응답은 그대로 카드를 그린다', okCase.win.PhotoDist._state().state === 'waiting' && okCase.els.photoDistHost.innerHTML !== '');
  }
  t('★ 리뷰어 사진 저장: JSON 오류 응답을 사진으로 저장하지 않는다(소스에 JSON 형식 거절이 있다)', (src => /fetchFull[\s\S]{0,500}json\/i\.test/.test(src) && /loadThumbs[\s\S]{0,900}json\/i\.test/.test(src))(fs.readFileSync(path.join(FRONT, 'js', 'photo-dist-reviewer.js'), 'utf8')));
  {
    const { win } = loadFront('photo-bundles.js', async () => jsonResp(200, { error: 'DB 오류' }));
    const s = win.PhotoBundles._state();
    Object.assign(s.row, { campaignId: 'c1', supported: true, use: true, wait: 2, loaded: { use: false, wait: 2 } });
    const r = await win.PhotoBundles.saveSettings('c1');
    t('★ 직원 화면: HTTP 200 + error 필드를 저장 성공으로 읽지 않는다(경고 문구가 나온다)', r.ok === false && /업체제공 이미지 설정이 저장되지 않았습니다/.test(r.error));
    t('★ 실패면 「저장된 값」을 갱신하지 않는다(같은 설정으로 다시 눌러도 다시 보낸다)', win.PhotoBundles._state().row.loaded.use === false);
    const okCase = loadFront('photo-bundles.js', async () => jsonResp(200, { ok: true }));
    Object.assign(okCase.win.PhotoBundles._state().row, { campaignId: 'c1', supported: true, use: true, wait: 2, loaded: { use: false, wait: 2 } });
    const r2 = await okCase.win.PhotoBundles.saveSettings('c1');
    t('(대조) ok:true 응답은 성공', r2.ok === true && okCase.win.PhotoBundles._state().row.loaded.use === true);
  }
}

/* ── DB 시험 도우미(photoBundleDistribution.test.js 와 같은 방식) ───────── */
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
  console.log('\n▶ 포토사진 분배 — 코드 리뷰 6건\n');
  await frontTests();

  const db = await openDb();
  const pool = poolOf(db);
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  const svc = require('../src/services/photoBundle.service');
  const { resolveReviewType } = require('../src/utils/reviewType');
  const q = (s, p) => pool.query(s, p);
  const T = r => ({ sheetId: SHEET, tabName: TAB, rowIndex: r });

  async function mkCampaign({ reviewType = 'photo', tabReviewType = null } = {}) {
    await q(`DELETE FROM recruit_campaigns WHERE id = $1`, [CAMP]); await q(`DELETE FROM tab_configs WHERE sheet_id = $1 AND tab_name = $2`, [SHEET, TAB]);
    await q(`INSERT INTO recruit_campaigns (id, title, linked_sheet_id, linked_tab_name, review_type, status, photo_use, photo_wait_days, work_kind, channel)
             VALUES ($1, $1, $2, $3, $4, 'active', TRUE, 2, '', '네이버')`, [CAMP, SHEET, TAB, reviewType]);
    if (tabReviewType != null) await q(`INSERT INTO tab_configs (sheet_id, tab_name, review_type) VALUES ($1, $2, $3)`, [SHEET, TAB, tabReviewType]);
    svc._resetCaches();
  }
  async function mkOrderRow(row, { writtenAgoMs = 0, option = '', rowJson = null, withIndex = true } = {}) {
    const os = (await q(`INSERT INTO order_submissions (sheet_id, tab_name, mirror_status, sheet_row, sheet_written_at, submitted_at)
                         VALUES ($1, $2, 'written', $3, NOW() - ($4 || ' milliseconds')::interval, NOW() - ($4 || ' milliseconds')::interval) RETURNING id::text AS id`, [SHEET, TAB, row, String(writtenAgoMs)])).rows[0].id;
    await q(`INSERT INTO reviewer_participations (campaign_participant_id, assignment_key, ownership_status, ownership_source, sheet_id, tab_name, row_index, order_submission_id, review_obligation_status, lifecycle_status)
             VALUES (gen_random_uuid(), $1, 'confirmed', 'test', $2, $3, $4, $5::uuid, 'pending', 'active')`, ['ak' + row + os, SHEET, TAB, row, os]);
    if (withIndex) await q(`INSERT INTO review_index (reviewer_name, sheet_id, tab_name, row_index, is_submitted, row_json) VALUES ('가짜', $1, $2, $3, FALSE, $4::jsonb)`,
      [SHEET, TAB, row, JSON.stringify(rowJson || (option ? { '리뷰옵션': option } : {}))]);
    return os;
  }
  let fileSeq = 0;
  async function mkBundle(n = 1) {
    const b = Number((await q(`INSERT INTO photo_bundles (sheet_id, tab_name, status, source) VALUES ($1, $2, 'confirmed', 'ai') RETURNING id`, [SHEET, TAB])).rows[0].id);
    for (let i = 0; i < n; i++) {
      const fid = 'fix_' + (++fileSeq) + '_aaaaaaaaaaaaaaaaaaaa';
      await q(`INSERT INTO photo_review_files (file_id, source, mime_type) VALUES ($1, 'test', 'image/jpeg')`, [fid]);
      await q(`INSERT INTO photo_items (file_id, sheet_id, tab_name, bundle_id) VALUES ($1, $2, $3, $4)`, [fid, SHEET, TAB, b]);
    }
    return b;
  }
  const reset = async () => {
    for (const tb of ['photo_assignments', 'photo_row_states', 'photo_items', 'photo_bundles', 'photo_batches', 'reviewer_participations', 'review_index', 'order_submissions']) await q(`DELETE FROM ${tb}`);
    svc._resetCaches();
  };

  /* ── 1) 행별 리뷰형태 우선 — SQL 판정 ≡ resolveReviewType ─────────────── */
  console.log('1) 행별 리뷰형태가 공고 유형보다 먼저(SQL ≡ resolveReviewType)');
  const rowOpts = ['', '텍스트', '포토리뷰', '포토', '사진', '구매확정', '구매 확정', '별점', '평점', '혼합(포토 3건, 텍스트 2건)', '믹스', '자율리뷰', '실배송', 'TEXT', 'Photo', 'confirm', 'purchase_confirm', 'star', '포토+텍스트'];
  const campTypes = ['photo', 'text', 'confirm', 'star', 'mixed', '', '포토리뷰'];
  const tabTypes = [null, 'photo', 'text', '믹스'];
  let combos = 0; const mismatches = [];
  for (const camp of campTypes) {
    for (const tab of tabTypes) {
      await mkCampaign({ reviewType: camp, tabReviewType: tab });
      for (const opt of rowOpts) {
        await reset(); svc._resetCaches();
        await mkBundle(1); await mkOrderRow(7, { writtenAgoMs: 1000, option: opt });
        const expectPhoto = resolveReviewType({ rowOption: opt, campaignType: camp, tabReviewType: tab }) === 'photo';
        const st = (await svc.rowState(pool, T(7))).state;
        const waitingSql = (await q(`SELECT ${svc.photoWaitingExistsSql('ri')} AS w FROM review_index ri WHERE ri.row_index = 7`)).rows[0].w;
        combos++;
        // 묶음이 있으니 포토 줄이면 받고(assigned) 아니면 off — 기다림 판정(SQL)은 묶음 소진 뒤 같은 기준을 본다
        if ((st === 'assigned') !== expectPhoto || (!expectPhoto && st !== 'off')) mismatches.push({ camp, tab, opt, st, expectPhoto });
        await q(`DELETE FROM photo_assignments`); svc._resetCaches();
        await q(`UPDATE photo_bundles SET status = 'proposed'`);   // 묶음 없음 = 포토 줄이면 기다림
        const w2 = (await q(`SELECT ${svc.photoWaitingExistsSql('ri')} AS w FROM review_index ri WHERE ri.row_index = 7`)).rows[0].w;
        if (w2 !== expectPhoto) mismatches.push({ camp, tab, opt, waitingSql: w2, expectPhoto });
        void waitingSql;
      }
    }
  }
  if (mismatches.length) console.log(JSON.stringify(mismatches.slice(0, 8)));
  t(`★ ${combos}가지 입력(행 값 ${rowOpts.length} × 공고 ${campTypes.length} × 탭 ${tabTypes.length}) 모두 SQL 판정 = resolveReviewType (불일치 ${mismatches.length})`, mismatches.length === 0);
  await mkCampaign({ reviewType: 'photo' });
  t('★ 포토 공고라도 행이 텍스트면 사진도 기다림도 없다(제출 잠금 없음 · 독촉 안 빠짐)', await (async () => {
    await reset(); await mkOrderRow(8, { writtenAgoMs: 1000, option: '텍스트' });
    const s = await svc.rowState(pool, T(8)); const b = await svc.submitBlock(pool, T(8)); const w = await svc.isWaitingForPhotos(pool, T(8));
    return s.state === 'off' && b.blocked === false && w === false;
  })());
  t('★ 같은 포토 공고의 포토 행은 기다린다', await (async () => { await mkOrderRow(9, { writtenAgoMs: 1000, option: '포토리뷰' }); return (await svc.rowState(pool, T(9))).state === 'waiting' && (await svc.isWaitingForPhotos(pool, T(9))) === true; })());
  t('★ 포토 행이 있어도 텍스트 행이 묶음을 가져가지 않는다', await (async () => {
    await reset(); await mkBundle(1); await mkOrderRow(10, { writtenAgoMs: 3000, option: '구매확정' }); await mkOrderRow(11, { writtenAgoMs: 1000, option: '포토' });
    await svc.rowState(pool, T(11));
    const live = (await q(`SELECT row_index FROM photo_assignments WHERE released_at IS NULL`)).rows.map(r => r.row_index);
    return live.length === 1 && live[0] === 11;
  })());
  t('상품옵션 칸 값은 행 판정을 가로채지 않는다(리뷰옵션 칸만 본다)', await (async () => {
    await reset(); await mkBundle(1); await mkOrderRow(12, { writtenAgoMs: 1000, rowJson: { '상품옵션': '텍스트 카드지갑' } });
    return (await svc.rowState(pool, T(12))).state === 'assigned';
  })());

  /* ── 3) 독촉 게이트가 FIFO 수요를 센다 ─────────────────────────────── */
  console.log('3) 독촉 게이트 — 남은 묶음 수 ≤ 나보다 앞선 못 받은 줄 수 이면 기다림');
  await mkCampaign({ reviewType: 'photo' });
  const waitRows = async () => (await q(`SELECT ri.row_index FROM review_index ri WHERE ${svc.photoWaitingExistsSql('ri')} ORDER BY ri.row_index`)).rows.map(r => Number(r.row_index));
  await reset(); await mkBundle(1);
  await mkOrderRow(21, { writtenAgoMs: 5000, option: '포토' }); await mkOrderRow(22, { writtenAgoMs: 1000, option: '포토' });
  t('★ 묶음 1개 · 줄 2개(아직 아무도 안 열었음): 앞사람은 받을 수 있어 안 기다림 · 뒷사람은 기다림', JSON.stringify(await waitRows()) === JSON.stringify([22]));
  t('★ 게이트가 말한 대로 뒷사람 줄을 열면 실제로 waiting(독촉 보내고 제출은 막히는 어긋남 없음)', await (async () => {
    const a = await svc.isWaitingForPhotos(pool, T(22)); const s = await svc.rowState(pool, T(22)); return a === true && s.state === 'waiting' && (await svc.rowState(pool, T(21))).state === 'assigned';
  })());
  await reset(); await mkBundle(1); await mkBundle(1);
  await mkOrderRow(31, { writtenAgoMs: 5000, option: '포토' }); await mkOrderRow(32, { writtenAgoMs: 1000, option: '포토' });
  t('묶음 2개 · 줄 2개: 둘 다 받을 수 있어 아무도 안 기다림', (await waitRows()).length === 0);
  await reset(); await mkBundle(1);
  await mkOrderRow(41, { writtenAgoMs: 5000, option: '텍스트' }); await mkOrderRow(42, { writtenAgoMs: 1000, option: '포토' });
  t('앞줄이 텍스트면(포토 줄이 아님) 줄 세는 데 안 들어간다 — 포토 줄 하나가 묶음 하나를 받음', (await waitRows()).length === 0);

  /* ── 4) 배정을 지금 주문에 묶는다 ─────────────────────────────────── */
  console.log('4) 배정은 「그 주문」에 묶인다');
  await mkCampaign({ reviewType: 'photo' });
  await reset(); const b1 = await mkBundle(2);
  const osA = await mkOrderRow(51, { writtenAgoMs: 9000, option: '포토' });
  const sA = await svc.rowState(pool, T(51));
  t('앞사람(주문 A)이 묶음 1을 받는다', sA.state === 'assigned');
  await svc.markPhotoReviewedInTx(pool, T(51));
  t('앞사람이 리뷰를 냄(reviewed) 표시', (await svc.rowState(pool, T(51))).reviewed === true);
  // 직원이 맨 끝 줄을 지움 → 같은 좌표(51)에 다른 주문 B 가 들어옴
  await q(`UPDATE reviewer_participations SET lifecycle_status = 'cancelled' WHERE order_submission_id = $1::uuid`, [osA]);
  await q(`UPDATE order_submissions SET deleted_at = NOW() WHERE id = $1::uuid`, [osA]);
  const osB = await mkOrderRow(51, { writtenAgoMs: 100, option: '포토', withIndex: false });
  const sB = await svc.rowState(pool, T(51));
  t('★ 같은 좌표의 새 주문은 앞사람의 묶음을 받지 않는다(앞사람 묶음 비노출 · 이미 냄 표시도 안 따라옴)', sB.state !== 'assigned');
  t('★ 새 주문 화면에는 앞사람 묶음이 아닌 상태가 보인다(묶음 없음 = 기다림)', sB.state === 'waiting' && (await svc.assignedFileId(pool, T(51), 1)) === null);
  const bundle2 = await mkBundle(1);
  const sB2 = await svc.rowState(pool, T(51));
  const live = (await q(`SELECT bundle_id, order_submission_id, reviewed_at IS NOT NULL AS rv FROM photo_assignments WHERE released_at IS NULL ORDER BY id`)).rows;
  t('★ 새 묶음이 생기면 새 주문이 그것을 받는다(같은 좌표 유일 색인에 막히지 않음)', sB2.state === 'assigned' && live.length === 2
    && live[1].order_submission_id === osB && Number(live[1].bundle_id) === bundle2 && live[1].rv === false);
  t('★ 앞사람의 기록(사용한 묶음 · 리뷰 냄)은 그대로 남는다', live[0].order_submission_id === osA && Number(live[0].bundle_id) === b1 && live[0].rv === true);
  t('★ 새 주문의 사진 파일은 새 묶음의 것이다(앞사람 사진이 아님)', await (async () => {
    const f = await svc.assignedFileId(pool, T(51), 1);
    const own = (await q(`SELECT file_id FROM photo_items WHERE bundle_id = $1`, [bundle2])).rows.map(r => r.file_id);
    return own.includes(f);
  })());
  t('★ 새 주문이 리뷰를 내면 새 주문의 배정만 「리뷰 냄」이 된다', await (async () => { await svc.markPhotoReviewedInTx(pool, T(51)); const r = (await q(`SELECT order_submission_id, reviewed_at IS NOT NULL AS rv FROM photo_assignments ORDER BY id`)).rows; return r.every(x => x.rv === true); })());
  t('★ 유일 색인: 같은 줄·같은 주문의 살아 있는 배정은 2개가 안 된다(마지막 방어)', await (async () => {
    const x = await mkBundle(1); const y = await mkBundle(1);
    await q(`INSERT INTO photo_assignments (bundle_id, sheet_id, tab_name, row_index, order_submission_id) VALUES ($1, $2, $3, 77, 'os-x')`, [x, SHEET, TAB]);
    const dup = await q(`INSERT INTO photo_assignments (bundle_id, sheet_id, tab_name, row_index, order_submission_id) VALUES ($1, $2, $3, 77, 'os-x')`, [y, SHEET, TAB]).then(() => false, e => e.code === '23505' || /duplicate|unique/i.test(e.message));
    const other = await q(`INSERT INTO photo_assignments (bundle_id, sheet_id, tab_name, row_index, order_submission_id) VALUES ($1, $2, $3, 77, 'os-y')`, [y, SHEET, TAB]).then(() => true, () => false);
    return dup && other;
  })());

  t('★ 옛 정의의 줄 색인이 이미 있는 DB(이 PR 의 테스트 서버)에서도 247 을 다시 돌리면 새 정의로 바뀐다', await (async () => {
    await q(`DELETE FROM photo_assignments WHERE id > 0`);   // 옛 색인은 같은 좌표 두 줄(이 시험의 앞 장면)을 못 담는다
    await q(`CREATE UNIQUE INDEX IF NOT EXISTS uq_photo_assign_row ON photo_assignments (sheet_id, tab_name, row_index) WHERE released_at IS NULL`);
    await db.exec(fs.readFileSync(path.join(SERVER, 'migrations', '247_photo_bundle_distribution.sql'), 'utf8'));
    const ix = (await q(`SELECT indexname FROM pg_indexes WHERE tablename = 'photo_assignments'`)).rows.map(r => r.indexname);
    return !ix.includes('uq_photo_assign_row') && ix.includes('uq_photo_assign_row_order');
  })());

  /* ── 5) 탭 이름 바꾸기가 사진 표 5개를 같이 옮긴다 ─────────────────── */
  console.log('5) 탭 이름 바꾸기 — 사진 표 5개');
  const { renameTabState } = require('../src/services/tabRename.service');
  await mkCampaign({ reviewType: 'photo' });
  await reset(); const rb = await mkBundle(1);
  await mkOrderRow(61, { writtenAgoMs: 1000, option: '포토' }); await svc.rowState(pool, T(61));   // 줄 상태·배정 생성
  const cnt = async (tab) => { const o = {}; for (const tb of ['photo_items', 'photo_bundles', 'photo_batches', 'photo_assignments', 'photo_row_states']) o[tb] = Number((await q(`SELECT COUNT(*) AS n FROM ${tb} WHERE sheet_id = $1 AND tab_name = $2`, [SHEET, tab])).rows[0].n); return o; };
  await q(`INSERT INTO photo_batches (sheet_id, tab_name, status) VALUES ($1, $2, 'done')`, [SHEET, TAB]);
  const before = await cnt(TAB);
  t('(준비) 다섯 표 모두 옛 이름 아래 한 줄 이상', Object.values(before).every(n => n >= 1));
  const NEW = '12월 포토 수정(새 이름)';
  await renameTabState(pool, { sheetId: SHEET, oldTabName: TAB, newTabName: NEW, tabGid: '' });
  const afterOld = await cnt(TAB), afterNew = await cnt(NEW);
  t('★ 이름을 바꾸면 사진·묶음·묶음 작업·배정·줄 상태가 새 이름으로 같이 간다', Object.keys(before).every(k => afterNew[k] === before[k] && afterOld[k] === 0));
  t('★ 새 이름으로 사진 개요가 비지 않는다', await (async () => {
    const o = await svc.overview(pool, { id: CAMP, sheetId: SHEET, tabName: NEW });
    return Array.isArray(o.bundles) && o.bundles.some(b => Number(b.id) === rb);
  })());
  // 표가 없는(마이그레이션이 늦은) 배포 순서에서도 이름 바꾸기 전체가 막히지 않는다
  for (const tb of ['photo_assignments', 'photo_row_states', 'photo_items', 'photo_batches']) await q(`DROP TABLE ${tb} CASCADE`);
  await q(`DROP TABLE photo_bundles CASCADE`);
  t('★ 사진 표가 없어도 이름 바꾸기는 성공한다(건너뜀)', await renameTabState(pool, { sheetId: SHEET, oldTabName: NEW, newTabName: TAB + '(2)', tabGid: '' }).then(() => true, e => { console.log(e.message); return false; }));

  if (failed.length) { console.log(`\n❌ ${failed.length}건 실패 (통과 ${pass})`); process.exit(1); }
  console.log(`\n✅ photoBundleReviewFixes — ${pass} 케이스 통과`);
  process.exit(0);
})().catch(e => { console.error('\n❌ 실패:', e); process.exit(1); });
