/**
 * photoBundleDistribution.test.js — 포토사진 자동 분배 1단계 회귀가드 (결정 511 · migration 247)
 * 실행: node tests/photoBundleDistribution.test.js  (PGlite — 저장소 migrations 그대로 · 외부 호출 0 · 가짜 AI·가짜 드라이브)
 *
 * 위험(이 시험이 지키는 것):
 *  ① 같은 묶음이 두 사람에게 간다  ② 「리뷰 차례」가 아닌 줄·글리뷰 줄·사진 없는 공고가 영향을 받는다(종전과 달라짐)
 *  ③ 기다리던 사람이 순서대로 못 받는다  ④ 첨부기한을 바꿨더니 이미 기다리던 사람의 마감이 따라 바뀐다
 *  ⑤ 이미 배정된 묶음의 사진이 옮겨지거나 지워진다  ⑥ 줄이 사라졌는데 묶음이 안 돌아온다 / 제출 뒤인데 돌아온다
 *  ⑦ 스위치·표 없음·판정 오류가 리뷰어를 막는다(fail-open 이어야 한다)  ⑧ AI 가 못 끝냈는데 한 장씩 묶음으로 접힌다(fail-closed 여야 한다)
 *  ⑨ 비공개 사진 목록 등록·작업 삭제 분류·독촉 제외·제출 잠금 연결이 빠진다
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let pass = 0;
const t = (name, cond) => { assert(cond, name); pass++; console.log('  ✓ ' + name); };
const SERVER = path.join(__dirname, '..');
const S = p => fs.readFileSync(path.join(SERVER, p), 'utf8');
const DAY = 86400000;
const SHEET = 'sheet-photo-1', TAB = '12월 포토 립밤';
const CAMP = 'camp_photo_1';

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
  console.log('\n▶ 포토사진 자동 분배 1단계\n');
  const db = await openDb();
  const pool = poolOf(db);
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  const svc = require('../src/services/photoBundle.service');
  const q = (s, p) => pool.query(s, p);

  /* ── 0) 마이그레이션 ─────────────────────────────────────────── */
  console.log('0) 마이그레이션');
  const mig = fs.readFileSync(path.join(SERVER, 'migrations', '247_photo_bundle_distribution.sql'), 'utf8');
  await db.exec(mig); await db.exec(mig);
  t('247 을 두 번 실행해도 멱등', true);
  t('공고 칸: 기본 꺼짐 · 첨부기한 3일', await (async () => {
    await q(`INSERT INTO recruit_campaigns (id, title) VALUES ('c_def', '기본')`);
    const r = (await q(`SELECT photo_use, photo_wait_days FROM recruit_campaigns WHERE id='c_def'`)).rows[0];
    return r.photo_use === false && r.photo_wait_days === 3;
  })());

  /* ── 시험 도우미 ─────────────────────────────────────────────── */
  let rowSeq = 100;
  async function mkCampaign(id, { sheet = SHEET, tab = TAB, reviewType = 'photo', photoUse = true, waitDays = 2, enabledAt = null, workKind = '', channel = '네이버' } = {}) {
    await q(`INSERT INTO recruit_campaigns (id, title, linked_sheet_id, linked_tab_name, review_type, status, photo_use, photo_wait_days, photo_enabled_at, work_kind, channel)
             VALUES ($1, $1, $2, $3, $4, 'active', $5, $6, $7, $8, $9)`, [id, sheet, tab, reviewType, photoUse, waitDays, enabledAt, workKind, channel]);
  }
  /** 리뷰 차례가 된 줄 하나(구매양식 반영됨 · 리뷰 미제출) — writtenAgoMs 만큼 전에 차례가 됐다 */
  async function mkTurnRow(row, { sheet = SHEET, tab = TAB, writtenAgoMs = 0, option = '', status = 'pending', life = 'active' } = {}) {
    const os = (await q(`INSERT INTO order_submissions (sheet_id, tab_name, mirror_status, sheet_row, sheet_written_at, submitted_at)
                          VALUES ($1, $2, 'written', $3, NOW() - ($4 || ' milliseconds')::interval, NOW() - ($4 || ' milliseconds')::interval) RETURNING id::text AS id`, [sheet, tab, row, String(writtenAgoMs)])).rows[0].id;
    await q(`INSERT INTO reviewer_participations (campaign_participant_id, assignment_key, ownership_status, ownership_source, sheet_id, tab_name, row_index, order_submission_id, review_obligation_status, lifecycle_status)
             VALUES (gen_random_uuid(), $1, 'confirmed', 'test', $2, $3, $4, $5::uuid, $6, $7)`, ['ak' + row + sheet + tab, sheet, tab, row, os, status, life]);
    await q(`INSERT INTO review_index (reviewer_name, sheet_id, tab_name, row_index, is_submitted, row_json) VALUES ('가짜', $1, $2, $3, FALSE, $4::jsonb)`,
      [sheet, tab, row, JSON.stringify(option ? { '리뷰옵션': option } : {})]);
    return os;
  }
  let fileSeq = 0;
  async function mkBundle(n, { status = 'confirmed', sheet = SHEET, tab = TAB } = {}) {
    const b = Number((await q(`INSERT INTO photo_bundles (sheet_id, tab_name, status, source) VALUES ($1, $2, $3, 'ai') RETURNING id`, [sheet, tab, status])).rows[0].id);
    const items = [];
    for (let i = 0; i < n; i++) {
      const fid = 'file_' + (++fileSeq) + '_aaaaaaaaaaaaaaaaaaaa';
      await q(`INSERT INTO photo_review_files (file_id, source, mime_type) VALUES ($1, 'test', 'image/jpeg')`, [fid]);
      items.push(Number((await q(`INSERT INTO photo_items (file_id, sheet_id, tab_name, bundle_id) VALUES ($1, $2, $3, $4) RETURNING id`, [fid, sheet, tab, b])).rows[0].id));
    }
    return { id: b, items };
  }
  const camp = async (id = CAMP) => svc.campaignById(pool, id);
  const live = async () => (await q(`SELECT row_index, bundle_id FROM photo_assignments WHERE released_at IS NULL ORDER BY row_index`)).rows.map(r => [Number(r.row_index), Number(r.bundle_id)]);
  const reset = async () => {
    for (const tb of ['photo_assignments', 'photo_row_states', 'photo_items', 'photo_bundles', 'photo_batches', 'reviewer_participations', 'review_index', 'order_submissions']) await q(`DELETE FROM ${tb}`);
    svc._resetCaches();
  };

  /* ── 1) 올리기 · 비공개 목록 · 300장 · 자동 켜짐 ───────────────── */
  console.log('1) 올리기');
  await mkCampaign(CAMP, { photoUse: false });
  let c = await camp();
  const up1 = await svc.registerUpload(pool, c, { fileId: 'up_file_000000000001abcd', mimeType: 'image/jpeg', by: '직원' });
  t('올리면 비공개 사진 목록(photo_review_files)에 파일 번호가 적히고 작업 사진 줄이 생긴다',
    (await q(`SELECT 1 FROM photo_review_files WHERE file_id='up_file_000000000001abcd'`)).rows.length === 1 && up1.count === 1);
  /* ★ 결정 525(3Q3) — 의미 변경: 종전엔 「처음 올리면」 사진 사용이 켜졌다. 이제는 올리기만으로 리뷰어 제출 잠금이 걸리지 않고 **첫 묶음 확정 때** 켜진다
     (켜지는 쪽 검사는 photoIntakeEntry.test.js 2절). 여기서는 「올려도 꺼진 채 · 켜진 시각 없음」을 지킨다. */
  t('★ 올리기만으로는 「업체제공 이미지 사용」이 켜지지 않고 켜진 시각도 안 남는다(첫 확정 때 켜진다 — 결정 525)',
    (await q(`SELECT photo_use, photo_enabled_at IS NOT NULL AS ts FROM recruit_campaigns WHERE id=$1`, [CAMP])).rows[0].photo_use === false
    && (await q(`SELECT photo_enabled_at IS NOT NULL AS ts FROM recruit_campaigns WHERE id=$1`, [CAMP])).rows[0].ts === false);
  t('사진이 아닌 형식은 거절', await svc.registerUpload(pool, c, { fileId: 'x_file_00000000000000000001', mimeType: 'application/pdf', by: 'x' }).then(() => false, e => e.code === 'bad_mime'));
  // 300장 상한 — 299장을 직접 채우고 마지막 1장은 되고 301번째는 거절
  await q(`INSERT INTO photo_items (file_id, sheet_id, tab_name) SELECT 'bulk_' || g || '_aaaaaaaaaaaaaaaaaaaa', $1, $2 FROM generate_series(1, 298) g`, [SHEET, TAB]);
  c = await camp();
  const up300 = await svc.registerUpload(pool, c, { fileId: 'up_file_000000000300abcd', mimeType: 'image/png', by: '직원' });
  t('★ 한 작업 300장까지는 올라간다', up300.count === 300);
  t('★ 301번째는 거절(photo_limit) · 비공개 목록에도 안 적힌다', await svc.registerUpload(pool, c, { fileId: 'up_file_000000000301abcd', mimeType: 'image/png', by: '직원' }).then(() => false, e => e.code === 'photo_limit')
    && (await q(`SELECT 1 FROM photo_review_files WHERE file_id='up_file_000000000301abcd'`)).rows.length === 0);
  await q(`DELETE FROM photo_items`); await q(`DELETE FROM photo_review_files`);
  t('범위 밖 공고(영수증·예약 종류 · 동시진행)는 이유와 함께 막는다 · 선택지 여럿은 인트라넷 입구만 막는다(결정 573)', (() => {
    const base = { sheetId: 's', tabName: 't', workKind: '', channel: '네이버', optionTotal: 0 };
    return svc.eligibility(base).ok === true && svc.eligibility({ ...base, workKind: 'receipt' }).code === 'work_kind' && svc.eligibility({ ...base, workKind: 'booking' }).ok === false
      && svc.eligibility({ ...base, channel: '네이버+쿠팡' }).code === 'dual' && svc.eligibility({ ...base, optionTotal: 2 }).ok === true
      && svc.eligibility({ ...base, optionTotal: 2 }, { refuseMultiOption: true }).code === 'multi_option'
      && svc.eligibility({ ...base, sheetId: '' }).code === 'not_linked' && svc.eligibility({ ...base, workKind: 'review' }).ok === true;
  })());

  /* ── 2) AI 묶기(가짜 AI) ───────────────────────────────────── */
  console.log('2) AI 묶기는 제안만 · 못 끝내면 묶음 0');
  await reset();
  const mk = async n => { const ids = []; for (let i = 0; i < n; i++) { const r = await svc.registerUpload(pool, await camp(), { fileId: `g_file_${fileSeq++}_aaaaaaaaaaaaaaaaaaaa`, mimeType: 'image/jpeg', by: 's' }); ids.push(r.itemId); } return ids; };
  let ids = await mk(5);
  const okDeps = { fetchBytes: async () => ({ buffer: Buffer.from('x'), mime: 'image/jpeg' }), shrink: async () => ({ base64: 'eA==', mime: 'image/jpeg' }),
    group: async ph => ({ groups: [{ photos: [1, 2], confidence: 0.9 }, { photos: [3, 4], confidence: 0.5 }], ungrouped: [5] }) };
  const runNow = fn => fn();
  let b1 = await svc.startGrouping(pool, await camp(), { runner: runNow, ...okDeps });
  await new Promise(r => setTimeout(r, 50));
  let ov = await svc.overview(pool, await camp());
  t('AI 결과 = 확정 전(제안) 묶음 2개 · 못 정한 사진 1장', ov.bundles.length === 2 && ov.bundles.every(b => b.status === 'proposed') && ov.unclassified.length === 1);
  t('확신 낮은 묶음(0.5)의 사진은 「확인」 표시(lowConf)', ov.bundles[1].photos.every(p => p.lowConf === true) && ov.bundles[0].photos.every(p => p.lowConf === false));
  t('묶기 기록이 done', ov.grouping && ov.grouping.status === 'done');
  t('★ 확정 전 묶음은 리뷰어에게 안 나간다(확정 안 했으니 남은 확정 묶음 0)', ov.counts.free === 0 && ov.counts.draft === 2);
  // 실패 = 전부 미분류(자동 묶음 0)
  await reset(); ids = await mk(4);
  await svc.startGrouping(pool, await camp(), { runner: runNow, ...okDeps, group: async () => { const e = new Error('시간 초과'); e.code = 'timeout'; throw e; } }).catch(() => {});
  await new Promise(r => setTimeout(r, 50));
  ov = await svc.overview(pool, await camp());
  t('★ AI 가 못 끝내면 묶음 0 · 사진은 전부 미분류 · 한 장씩 묶음으로 접지 않는다', ov.bundles.length === 0 && ov.unclassified.length === 4 && ov.grouping.status === 'failed');
  t('깨진 사진(못 연 사진)은 미분류로 남고 나머지만 묶인다', await (async () => {
    await reset(); await mk(3); let n = 0;
    await svc.startGrouping(pool, await camp(), { runner: runNow, ...okDeps, fetchBytes: async () => { if (++n === 2) throw new Error('열 수 없음'); return { buffer: Buffer.from('x'), mime: 'image/jpeg' }; }, group: async ph => ({ groups: [{ photos: ph.map((_, i) => i + 1), confidence: 0.9 }], ungrouped: [] }) });
    await new Promise(r => setTimeout(r, 50));
    const o = await svc.overview(pool, await camp());
    return o.bundles.length === 1 && o.bundles[0].photos.length === 2 && o.unclassified.length === 1;
  })());
  t('이미 묶음에 든 사진은 다시 묶지 않는다(묶음 없는 사진이 없으면 empty)', await (async () => {
    await reset(); await mkBundle(2, { status: 'proposed' });
    const r = await svc.startGrouping(pool, await camp(), { runner: runNow, ...okDeps });
    return r.empty === true;
  })());

  /* ── 3) 옮기기 · 합치기 · 확정 · 잠금 ──────────────────────── */
  console.log('3) 직원 확인(옮기기·합치기·나누기·확정) — 이미 배정된 묶음은 잠긴다');
  await reset();
  const A = await mkBundle(3, { status: 'proposed' }), B = await mkBundle(2, { status: 'proposed' });
  await svc.movePhotos(pool, await camp(), { itemIds: [A.items[0]], toBundleId: B.id }, '직원');
  ov = await svc.overview(pool, await camp());
  t('사진을 다른 묶음으로 옮긴다', ov.bundles.find(b => b.id === A.id).photos.length === 2 && ov.bundles.find(b => b.id === B.id).photos.length === 3);
  await svc.movePhotos(pool, await camp(), { itemIds: [B.items[0]], toBundleId: 'new' }, '직원');
  ov = await svc.overview(pool, await camp());
  t('새 묶음으로 빼기(나누기) — 묶음이 하나 늘고 확정 전', ov.bundles.length === 3 && ov.bundles.filter(b => b.status === 'proposed').length === 3);
  await svc.movePhotos(pool, await camp(), { itemIds: [B.items[0]], toBundleId: 'none' }, '직원');
  t('묶음 밖(미분류)으로 보내면 빈 묶음은 사라진다', (await svc.overview(pool, await camp())).bundles.length === 2 && (await svc.overview(pool, await camp())).unclassified.length === 1);
  await svc.mergeBundles(pool, await camp(), [A.id, B.id]);
  ov = await svc.overview(pool, await camp());
  t('묶음 합치기 — 앞 번호 묶음으로', ov.bundles.length === 1 && ov.bundles[0].id === A.id && ov.bundles[0].photos.length === 4);
  const cf = await svc.confirmBundles(pool, await camp(), { all: true }, '직원');
  t('확정하면 남은(확정) 묶음이 된다', cf.confirmed === 1 && (await svc.overview(pool, await camp())).counts.free === 1);
  // 잠금
  await mkTurnRow(7, { writtenAgoMs: 1000 });
  const st7 = await svc.rowState(pool, { sheetId: SHEET, tabName: TAB, rowIndex: 7 });
  t('차례가 된 포토리뷰 줄이 화면을 열면 남은 묶음을 받는다', st7.state === 'assigned' && st7.count === 4);
  const lockedErr = fn => fn().then(() => false, e => e.code === 'bundle_locked');
  var camp_ = await camp();
  const other = await mkBundle(1, { status: 'proposed' });
  t('★ 이미 배정된 묶음에서는 사진을 빼지도(옮기기) 지우지도 못하고 합치지도 못한다 — 서버가 다시 읽어 거절',
    await lockedErr(() => svc.movePhotos(pool, camp_, { itemIds: [A.items[1]], toBundleId: 'new' }, 'x'))
    && await lockedErr(() => svc.deletePhotos(pool, camp_, [A.items[1]]))
    && await lockedErr(() => svc.mergeBundles(pool, camp_, [A.id, other.id])));
  const C = await mkBundle(1, { status: 'proposed' });
  t('★ 이미 배정된 묶음으로 사진을 보태는 것도 거절', await lockedErr(() => svc.movePhotos(pool, camp_, { itemIds: C.items, toBundleId: A.id }, 'x')));

  /* ── 4) 배정 규칙 ──────────────────────────────────────────── */
  console.log('4) 배정: 차례 · 글리뷰 제외 · 순서 · 기다림');
  await reset(); camp_ = await camp();
  const b1_ = await mkBundle(2), b2_ = await mkBundle(3);
  await mkTurnRow(1, { writtenAgoMs: 3000 }); await mkTurnRow(2, { writtenAgoMs: 2000 }); await mkTurnRow(3, { writtenAgoMs: 1000 });
  const T = r => ({ sheetId: SHEET, tabName: TAB, rowIndex: r });
  // 3번이 먼저 화면을 열어도 먼저 기다린 1·2번이 앞선다(FIFO)
  const s3 = await svc.rowState(pool, T(3));
  t('★ 늦게 차례가 된 3번이 먼저 열어도 먼저 기다린 1·2번이 먼저 받는다(새치기 불가) — 3번은 기다림', s3.state === 'waiting' && s3.daysLeft === 2);
  t('  → 1번·2번은 서로 다른 묶음(같은 묶음 0)', JSON.stringify(await live()) === JSON.stringify([[1, b1_.id], [2, b2_.id]]));
  const s1 = await svc.rowState(pool, T(1));
  t('1번은 받은 묶음의 사진 장수를 본다', s1.state === 'assigned' && s1.count === 2);
  t('같은 줄을 다시 열어도 같은 묶음(멱등 · 새 배정 0)', (await svc.rowState(pool, T(1))).state === 'assigned' && (await live()).length === 2);
  // 묶음이 확정되면 기다리던 3번이 열지 않아도 받는다
  const b3_ = await mkBundle(1, { status: 'proposed' });
  const cf2 = await svc.confirmBundles(pool, camp_, { bundleIds: [b3_.id] }, '직원');
  t('★ 묶음을 확정하는 순간 기다리던 3번에게 같은 트랜잭션에서 배정된다(열지 않아도)', cf2.assigned === 1 && JSON.stringify(await live()) === JSON.stringify([[1, b1_.id], [2, b2_.id], [3, b3_.id]]));
  // 글리뷰
  await reset();
  await q(`DELETE FROM recruit_campaigns WHERE id=$1`, [CAMP]); await mkCampaign(CAMP, { reviewType: 'mixed' }); camp_ = await camp();
  await mkBundle(2);
  await mkTurnRow(11, { option: '텍스트' }); await mkTurnRow(12, { option: '포토리뷰' });
  t('★ 혼합 공고의 글리뷰(텍스트) 줄은 사진을 받지 않고 기다림·잠금도 없다(상태 off)', (await svc.rowState(pool, T(11))).state === 'off' && !(await live()).some(a => a[0] === 11));
  t('혼합 공고의 포토리뷰 줄은 받는다', (await svc.rowState(pool, T(12))).state === 'assigned');
  t('글리뷰 줄은 「사진 기다리는 줄」이 아니라 독촉에서도 안 빠진다', await (async () => {
    await q(`DELETE FROM photo_assignments`);
    const r = await q(`SELECT ri.row_index FROM review_index ri WHERE ${svc.photoWaitingExistsSql('ri')}`); return r.rows.length === 0;   // 묶음이 남아 있으니 아무도 안 기다림
  })());
  await q(`DELETE FROM recruit_campaigns WHERE id=$1`, [CAMP]); await mkCampaign(CAMP); camp_ = await camp();
  // 차례가 아닌 줄
  await reset();
  await mkBundle(1);
  await mkTurnRow(21, { status: 'fulfilled' }); await mkTurnRow(22, { life: 'cancelled' }); await mkTurnRow(23, { status: 'unknown' });
  t('★ 리뷰를 이미 냈거나(fulfilled) 취소·보관·확인 중(unknown)인 줄은 차례가 아니라 받지 않는다', (await svc.rowState(pool, T(21))).state === 'off' && (await svc.rowState(pool, T(22))).state === 'off' && (await svc.rowState(pool, T(23))).state === 'off' && (await live()).length === 0);
  await q(`UPDATE order_submissions SET mirror_status='pending' WHERE sheet_row=21`);
  await mkTurnRow(24); await q(`UPDATE order_submissions SET mirror_status='queued' WHERE sheet_row=24`);
  t('구매양식이 아직 작업표에 반영 안 된 줄(반영 중)은 차례가 아니다', (await svc.rowState(pool, T(24))).state === 'off');

  /* ── 5) 기다림 · 첨부기한 ─────────────────────────────────── */
  console.log('5) 기다림 · 기한 · 기한을 바꿔도 처음 값');
  await reset();
  await mkTurnRow(31, { writtenAgoMs: 1 * DAY - 3600000 });   // 23시간 전에 차례 → 2일 중 1일 남음
  const w31 = await svc.rowState(pool, T(31));
  t('남은 묶음이 없으면 「사진 준비 중」 + 남은 날수', w31.state === 'waiting' && w31.daysLeft === 2 && w31.waitDays === 2);
  t('★ 기다리는 동안 리뷰 제출 잠금(submitBlock)', (await svc.submitBlock(pool, T(31))).blocked === true);
  await mkTurnRow(32, { writtenAgoMs: 2 * DAY + 60000 });
  const e32 = await svc.rowState(pool, T(32));
  t('★ 기한이 지나면 「텍스트 자율리뷰」로 전환(expired) · 제출 허용', e32.state === 'expired' && (await svc.submitBlock(pool, T(32))).blocked === false);
  t('옛 설정에 남은 기한 0일도 읽을 땐 그대로 계산 = 기다림 없이 곧바로 expired(화면 선택지는 3·5·7 — 새로 저장은 거절)', await (async () => {
    await q(`UPDATE recruit_campaigns SET photo_wait_days=0 WHERE id=$1`, [CAMP]); svc._resetCaches();
    await mkTurnRow(33, { writtenAgoMs: 10 }); return (await svc.rowState(pool, T(33))).state === 'expired';
  })());
  await q(`UPDATE recruit_campaigns SET photo_wait_days=2 WHERE id=$1`, [CAMP]); svc._resetCaches();
  t('★ 기한이 지난 줄은 묶음이 남아 있어도 받지 않는다 — 텍스트 그대로(사용자 확정 2026-12-21 · 리뷰어가 열어도 같다)', await (async () => {
    await mkBundle(1); const s = await svc.rowState(pool, T(32)); return s.state === 'expired' && (await q(`SELECT COUNT(*)::int n FROM photo_assignments WHERE row_index = 32`)).rows[0].n === 0;
  })());
  t('★ 기한은 줄이 처음 기록될 때의 값이 남는다 — 이후 날수를 바꿔도 이미 기다리는 사람은 처음 값', await (async () => {
    await reset(); await mkTurnRow(41, { writtenAgoMs: 1000 });
    await svc.rowState(pool, T(41));   // 기록(첨부기한 2)
    c = await camp(); await svc.saveSettings(pool, c, { waitDays: 5 });
    await mkTurnRow(42, { writtenAgoMs: 1000 });
    const a = await svc.rowState(pool, T(41)), b = await svc.rowState(pool, T(42));
    return a.waitDays === 2 && a.daysLeft === 2 && b.waitDays === 5 && b.daysLeft === 5;
  })());
  t('★ 아직 기록되지 않은(열어 본 적 없는) 줄도 날수를 바꾸는 순간 옛 값으로 굳는다', await (async () => {
    await reset(); await q(`UPDATE recruit_campaigns SET photo_wait_days=2 WHERE id=$1`, [CAMP]); svc._resetCaches();
    await mkTurnRow(51, { writtenAgoMs: 1000 });   // 한 번도 안 열어 봄
    c = await camp(); await svc.saveSettings(pool, c, { waitDays: 7 });
    const a = await svc.rowState(pool, T(51)); return a.waitDays === 2 && a.daysLeft === 2;
  })());
  t('첨부기한 3·5·7 만 · 밖은 거절', svc.normalizeWaitDays(8).error && svc.normalizeWaitDays(-1).error && svc.normalizeWaitDays(0).error && svc.normalizeWaitDays(4).error && svc.normalizeWaitDays(3).value === 3 && svc.normalizeWaitDays(5).value === 5 && svc.normalizeWaitDays(7).value === 7 && svc.normalizeWaitDays('').value === null && svc.normalizeWaitDays(2.5).error);
  t('「업체제공 이미지 사용」을 켜 두면 사진이 하나도 안 왔어도 첨부기한만큼 기다린다(사진 0장 예외)', await (async () => {
    await reset(); await mkTurnRow(61, { writtenAgoMs: 1000 }); return (await svc.rowState(pool, T(61))).state === 'waiting';
  })());
  t('★ 사진 사용이 꺼진 공고(기본)는 종전과 완전히 같다 — 상태 off · 배정 0 · 독촉 제외 0 · 상태 줄 0', await (async () => {
    await reset(); await q(`UPDATE recruit_campaigns SET photo_use=FALSE WHERE id=$1`, [CAMP]); svc._resetCaches();
    await mkBundle(2); await mkTurnRow(71, { writtenAgoMs: 1000 });
    const s = await svc.rowState(pool, T(71)); const ts = await svc.tabStatus(pool, SHEET, TAB);
    const w = await q(`SELECT 1 FROM review_index ri WHERE ${svc.photoWaitingExistsSql('ri')}`);
    return s.state === 'off' && (await live()).length === 0 && ts.enabled === false && w.rows.length === 0
      && (await q(`SELECT 1 FROM photo_row_states`)).rows.length === 0 && (await svc.submitBlock(pool, T(71))).blocked === false;
  })());
  await q(`UPDATE recruit_campaigns SET photo_use=TRUE WHERE id=$1`, [CAMP]); svc._resetCaches();
  t('켜기 전에 이미 차례가 된 줄은 켠 시각부터 기다림을 센다', await (async () => {
    await reset(); await q(`UPDATE recruit_campaigns SET photo_enabled_at=NOW(), photo_wait_days=2 WHERE id=$1`, [CAMP]); svc._resetCaches();
    await mkTurnRow(81, { writtenAgoMs: 9 * DAY });   // 9일 전에 차례 — 하지만 켠 건 방금
    const s = await svc.rowState(pool, T(81)); return s.state === 'waiting' && s.daysLeft === 2;
  })());

  /* ── 6) 돌아가는 길 ─────────────────────────────────────── */
  console.log('6) 그만두면 돌아간다 · 제출 뒤엔 안 돌아간다');
  await reset(); await q(`UPDATE recruit_campaigns SET photo_enabled_at=NULL, photo_wait_days=2 WHERE id=$1`, [CAMP]); svc._resetCaches();
  const g1 = await mkBundle(2);
  await mkTurnRow(91, { writtenAgoMs: 2000 }); await mkTurnRow(92, { writtenAgoMs: 1000 });
  await svc.rowState(pool, T(91));
  t('91번이 묶음을 받고 92번은 기다린다', (await live()).length === 1 && (await svc.rowState(pool, T(92))).state === 'waiting');
  await q(`UPDATE reviewer_participations SET lifecycle_status='cancelled' WHERE row_index=91`);
  const s92 = await svc.rowState(pool, T(92));
  t('★ 91번이 리뷰 제출 전에 취소·탈락하면 묶음이 남은 묶음으로 돌아가 기다리던 92번이 받는다(쓰기 훅 0 — 읽을 때 정리)', s92.state === 'assigned'
    && JSON.stringify(await live()) === JSON.stringify([[92, g1.id]]) && (await q(`SELECT release_reason FROM photo_assignments WHERE row_index=91`)).rows[0].release_reason === 'row_closed');
  // 제출 뒤
  await reset(); const g2 = await mkBundle(1);
  await mkTurnRow(95, { writtenAgoMs: 1000 }); await svc.rowState(pool, T(95));
  await (async () => { await q('BEGIN'); const n = await svc.markPhotoReviewedInTx({ query: q, release() {} }, { sheetId: SHEET, tabName: TAB, rowIndex: 95 }); await q('COMMIT'); t('★ 리뷰 제출 완료 시 배정에 「리뷰 냄」이 새겨진다', n === 1); })();
  await q(`UPDATE reviewer_participations SET review_obligation_status='fulfilled' WHERE row_index=95`);
  await mkTurnRow(96, { writtenAgoMs: 500 });
  await svc.rowState(pool, T(96));
  t('★ 제출한 뒤엔 묶음이 돌아가지 않는다(다른 줄이 못 가져감)', JSON.stringify(await live()) === JSON.stringify([[95, g2.id]]));
  await q(`UPDATE order_submissions SET deleted_at=NOW() WHERE sheet_row=95`);
  await svc.rowState(pool, T(96));
  t('★ 제출한 뒤엔 주문이 나중에 취소돼도(reviewed_at 있음) 돌아가지 않는다', JSON.stringify(await live()) === JSON.stringify([[95, g2.id]]));
  t('리뷰 낸 표시 실패는 리뷰 완료를 막지 않는다(표 없음도 0 으로 접음)', await (async () => {
    const bad = { query: async (s) => { if (/SAVEPOINT/.test(s)) return { rows: [] }; throw new Error('relation "photo_assignments" does not exist'); }, release() {} };
    return (await svc.markPhotoReviewedInTx(bad, { sheetId: SHEET, tabName: TAB, rowIndex: 1 })) === 0;
  })());

  /* ── 7) 스위치 · fail 방향 ───────────────────────────────── */
  console.log('7) 스위치 · fail-open');
  await reset(); await mkBundle(1); await mkTurnRow(101, { writtenAgoMs: 1000 });
  process.env.PHOTO_DISTRIBUTION_OFF = '1'; svc._resetCaches();
  t('★ 비상 환경변수(PHOTO_DISTRIBUTION_OFF=1) = 종전: 상태 off · 배정 0 · 제출 안 막음 · 독촉 제외 조각 없음',
    (await svc.rowState(pool, T(101))).state === 'off' && (await live()).length === 0 && (await svc.submitBlock(pool, T(101))).blocked === false && (await svc.reminderExcludeSql(pool)) === '');
  delete process.env.PHOTO_DISTRIBUTION_OFF; svc._resetCaches();
  await q(`INSERT INTO app_settings (key, value) VALUES ('photo_distribution', '{"mode":"off"}') ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`);
  t('app_settings 스위치 off = 종전(재배포 없이)', (await svc.rowState(pool, T(101))).state === 'off' && (await svc.distributionEnabled(pool)) === false);
  await q(`DELETE FROM app_settings WHERE key='photo_distribution'`); svc._resetCaches();
  t('스위치 값이 없으면 기본 켜짐', (await svc.distributionEnabled(pool)) === true && svc.parseSwitch('깨진{값') === true && svc.parseSwitch('{"mode":"off"}') === false);
  t('★ 스위치 읽기 실패 = 꺼짐(종전 동작 · 리뷰어를 막지 않음)', await (async () => {
    svc._resetCaches(); const broken = { query: async () => { throw new Error('db down'); } };
    return (await svc.distributionEnabled(broken)) === false;
  })());
  t('★ 판정 중 오류(표 없음 등)는 off 로 접는다 — 제출을 막지 않는다', await (async () => {
    svc._resetCaches(); const broken = { query: async () => { throw new Error('relation "photo_bundles" does not exist'); }, connect: async () => { throw new Error('연결 실패'); } };
    return (await svc.rowState(broken, T(101))).state === 'off' && (await svc.submitBlock(broken, T(101))).blocked === false && (await svc.isWaitingForPhotos(broken, T(101))) === false;
  })());

  /* ── 8) 작업표 표시 · 독촉 제외 ─────────────────────────── */
  console.log('8) 작업표 표시(사진 부족·미배정) · 독촉 제외');
  await reset();
  await mkBundle(1);
  await mkTurnRow(111, { writtenAgoMs: 3000 }); await mkTurnRow(112, { writtenAgoMs: 2000 }); await mkTurnRow(113, { writtenAgoMs: 1000 });
  await mkTurnRow(114, { writtenAgoMs: 5 * DAY });
  await svc.rowState(pool, T(111));
  const ts = await svc.tabStatus(pool, SHEET, TAB);
  t('줄 상태: 111 받음 · 112·113 기다림 · 114 기다림 끝(미배정)', ts.enabled && ts.rows[111].state === 'assigned' && ts.rows[112].state === 'waiting' && ts.rows[113].state === 'waiting' && ts.rows[114].state === 'expired');
  t('★ 「사진 부족 N명」= 기다리는 사람 − 남은 확정 묶음 · 「텍스트 전환」= 기다림 끝난 줄', ts.counts.waiting === 2 && ts.counts.shortage === 2 && ts.counts.unassigned === 1);
  t('독촉 사전 필터: 기다리는 줄(112·113)만 걸리고 받은 줄·기한 끝난 줄은 안 걸린다', JSON.stringify((await q(`SELECT ri.row_index FROM review_index ri WHERE ${svc.photoWaitingExistsSql('ri')} ORDER BY 1`)).rows.map(r => r.row_index)) === JSON.stringify([112, 113]));
  t('최종 게이트 isWaitingForPhotos 도 같은 판정', (await svc.isWaitingForPhotos(pool, T(112))) === true && (await svc.isWaitingForPhotos(pool, T(111))) === false && (await svc.isWaitingForPhotos(pool, T(114))) === false);
  t('독촉 제외 조각은 스위치가 켜졌을 때만 붙는다', (await svc.reminderExcludeSql(pool)).includes('NOT EXISTS') || (await svc.reminderExcludeSql(pool)).includes('NOT (EXISTS') || /NOT\s+EXISTS/.test(await svc.reminderExcludeSql(pool)));
  t('남은 확정 묶음이 있으면 앞선 줄(112)은 「기다리는 줄」이 아니다(열면 받는다 — 독촉은 그대로 나간다) · 묶음 1개로는 뒷줄(113)까지 못 주니 113 은 여전히 기다림(FIFO — PR #1988 리뷰)', await (async () => {
    await mkBundle(1); const w = await q(`SELECT ri.row_index FROM review_index ri WHERE ${svc.photoWaitingExistsSql('ri')} ORDER BY 1`); return JSON.stringify(w.rows.map(r => r.row_index)) === JSON.stringify([113]);
  })());

  /* ── 9) 사진 보기 통로(본인 줄만) ─────────────────────── */
  console.log('9) 받은 사진 보기');
  await reset(); const g9 = await mkBundle(3);
  await mkTurnRow(121, { writtenAgoMs: 1000 }); await mkTurnRow(122, { writtenAgoMs: 500 });
  await svc.rowState(pool, T(121));
  const f1 = await svc.assignedFileId(pool, T(121), 1), f3 = await svc.assignedFileId(pool, T(121), 3), f4 = await svc.assignedFileId(pool, T(121), 4);
  t('배정된 묶음의 N번째 사진 파일을 찾는다(번호 순) · 범위 밖은 null', !!f1 && !!f3 && f1 !== f3 && f4 === null);
  t('★ 배정 안 된 줄은 어떤 번호도 못 본다(null → 404 · 드라이브 읽기 0)', (await svc.assignedFileId(pool, T(122), 1)) === null);
  t('다른 줄의 묶음 사진은 내 줄 번호로는 안 나온다', (await svc.assignedFileId(pool, T(122), 2)) === null);
  const ov9 = await svc.overview(pool, await camp());
  t('직원 화면 응답에 드라이브 파일 번호가 없다(항목 번호만)', !JSON.stringify(ov9).includes('file_') && !JSON.stringify(await svc.rowState(pool, T(121))).includes('file_'));
  t('직원 사진 보기는 이 작업의 사진만(다른 작업 항목 번호는 null)', (await svc.itemFileId(pool, await camp(), g9.items[0])) !== null
    && (await svc.itemFileId(pool, { sheetId: 'other', tabName: 'x' }, g9.items[0])) === null);

  /* ── 10) 정적 가드 ──────────────────────────────────── */
  console.log('10) 연결 가드(공개 통로 거절 · 작업 삭제 · 독촉 · 제출 잠금 · 스위치)');
  const AL = S('src/services/imageAllowlist.service.js');
  t('★ 비공개 사진 목록(photo_review_files)이 무인증 통로 거절 목록(PRIVATE_SOURCES)에 있다(완화 금지)', /PRIVATE_SOURCES\s*=\s*Object\.freeze\(\[[\s\S]*?\{\s*table:\s*'photo_review_files',\s*column:\s*'file_id'\s*\}[\s\S]*?\]\);/.test(AL));
  t('작업 삭제 분류: 새 표 5개(sheet_id+tab_name)가 DELETE_TABLES 에 있고 비공개 사진 목록은 남긴다', (() => {
    const W = S('src/services/workTabDelete.service.js'); const block = W.slice(W.indexOf('const DELETE_TABLES'), W.indexOf('];', W.indexOf('const DELETE_TABLES')));
    return ['photo_assignments', 'photo_items', 'photo_bundles', 'photo_batches', 'photo_row_states'].every(x => block.includes(`'${x}'`)) && !block.includes("'photo_review_files'");
  })());
  t('★ 영수증 판정 조각(receiptTabSql·isReceiptPoolTab)·영수증 표와 섞지 않는다', !/receiptTabSql|isReceiptPoolTab|receipt_pool|receipt_review_files|receiptFree/.test(S('src/services/photoBundle.service.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')));
  t('필수 칸(REQUIRED_SCHEMA)에 photo_wait_days · 필수 표(REQUIRED_TABLES)에는 안 넣는다', /\['recruit_campaigns',\s*'photo_wait_days'\]/.test(S('index.js')) && !/REQUIRED_TABLES[\s\S]{0,2500}'photo_/.test(S('index.js').slice(S('index.js').indexOf('REQUIRED_TABLES'), S('index.js').indexOf('REQUIRED_TABLES') + 2500)));
  const SUB = S('src/routes/submit.routes.js');
  t('★ 리뷰 제출 입구: 리뷰어 본인 제출일 때만 사진 대기 잠금(409 photo_waiting) · 직원 대행은 통과', /if \(reviewerSession\) \{\s*const _pb = await require\('\.\.\/services\/photoBundle\.service'\)\.submitBlock[\s\S]{0,200}photo_waiting/.test(SUB));
  t('리뷰어 사진 입구 2개는 리뷰어 세션·정지 확인·줄 소유 확인을 거치고 캐시 금지', /router\.post\('\/photo-bundle'/.test(SUB) && /router\.post\('\/photo-image'/.test(SUB) && /_photoCtx[\s\S]{0,900}assertReviewerActive[\s\S]{0,400}ownsReviewerTarget/.test(SUB) && /photo-image[\s\S]{0,400}private, no-store/.test(SUB));
  t('제출 완료 트랜잭션(markStatusCell) 안에서 「리뷰 냄」 표시', /kind === 'submit'\) await require\('\.\/photoBundle\.service'\)\.markPhotoReviewedInTx\(db,/.test(S('src/services/sheetlessStatus.service.js')));
  const REM = S('src/services/reviewReminder.service.js');
  t('★ 독촉 후보 SQL 사전 필터 + 최종 게이트에 사진 대기 제외가 있다', /reminderExcludeSql\(db, 'ri'\)/.test(REM) && /\$\{photoExclude\}/.test(REM) && /isWaitingForPhotos\(db, row\)/.test(REM));
  t('★ 사진 분배 표·칸이 아직 없어 독촉 제외 조각이 오류를 내면 조각 없이 다시 조회한다(독촉이 멈추지 않는다 — fail-open)', await (async () => {
    svc._resetCaches();
    const calls = [];
    const stub = { query: async (sql) => {
      calls.push(sql);
      if (/FROM app_settings/.test(sql)) return { rows: [] };
      if (/photo_assignments/.test(sql)) throw new Error('relation "photo_assignments" does not exist');
      return { rows: [{ reviewIndexId: 7 }] };
    } };
    const rs = require('../src/services/reviewReminder.service').createReviewReminderService({ db: stub, provider: {} });
    let rows = null; try { rows = await rs.loadCandidates(10); } catch (e) { rows = 'THROW ' + e.message; }
    svc._resetCaches();
    return Array.isArray(rows) && rows.length === 1 && calls.some(c => /photo_assignments/.test(c)) && /photo_assignments/.test(calls.find(c => /photo_assignments/.test(c))) && !/photo_assignments/.test(calls[calls.length - 1]);
  })());
  t('직원 입구는 /api/trackb/photos 아래(SSO 토큰 통과) · 쓰기는 공고 편집 가능한 로그인만', /app\.use\('\/api\/trackb\/photos'/.test(S('src/app.js')) && /campaignEditorMiddleware/.test(S('src/routes/photoBundle.routes.js')));
  /* ★ 결정 525 — 올리기 규칙(드라이브 올리기)이 라우트에서 서비스 `uploadPhoto` 로 옮겨졌다(직원·인트라넷 두 입구 공용). 검사 의미는 그대로(공개 권한 0 · 공개 안내 목록 안 적음)이고 보는 곳만 서비스까지 넓혔다. */
  t('올리기는 드라이브 공개 권한 0(shareAnyone:false) · 공개 안내 사진 목록에 안 적는다', (() => {
    const strip = x => x.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const SVCX = S('src/services/photoBundle.service.js'); const up = SVCX.slice(SVCX.indexOf('async function uploadPhoto'), SVCX.indexOf('async function photoCount'));
    return /shareAnyone:\s*false/.test(up) && /svc\.uploadPhoto\(/.test(S('src/routes/photoBundle.routes.js'))
      && !/guide_image_files|registerGuideImage|fetchThumbFromUrl/.test(strip(S('src/routes/photoBundle.routes.js')) + strip(S('src/routes/photoIntake.routes.js')) + strip(SVCX));
  })());
  t('배정 잠금: 탭별 어드바이저리 잠금이 첫 잠금 + 묶음 SKIP LOCKED + 부분 유일 색인(묶음당 1·줄·주문당 1 — 줄 좌표 재사용 대비 주문 번호까지 키)', (() => {
    const SV = S('src/services/photoBundle.service.js'); const M = S('migrations/247_photo_bundle_distribution.sql');
    return /pg_advisory_xact_lock\(hashtext\('photo_dist'\)/.test(SV) && /FOR UPDATE OF b SKIP LOCKED/.test(SV)
      && /uq_photo_assign_bundle ON photo_assignments \(bundle_id\) WHERE released_at IS NULL/.test(M) && /uq_photo_assign_row_order ON photo_assignments \(sheet_id, tab_name, row_index, COALESCE\(order_submission_id, ''\)\) WHERE released_at IS NULL/.test(M);
  })());
  t('★ 배정 트랜잭션은 작업표 줄·공고 행·탭 잠금을 잡지 않는다(결정 439·444 순서와 얽히지 않음)', (() => {
    const SV = S('src/services/photoBundle.service.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    return !/sheetless_worktable/.test(SV) && !/campaign_participants[^;]*FOR UPDATE/.test(SV) && !/recruit_campaigns[^;`]*FOR UPDATE/.test(SV);
  })());
  t('2단계 자리: 배정 기록이 묶음·줄·시각을 남긴다(어떤 묶음을 줬는지 조회 가능)', await (async () => {
    await reset(); const g = await mkBundle(1); await mkTurnRow(131, { writtenAgoMs: 100 }); await svc.rowState(pool, T(131));
    const a = (await q(`SELECT bundle_id, sheet_id, tab_name, row_index, order_submission_id, assigned_at FROM photo_assignments`)).rows[0];
    return Number(a.bundle_id) === g.id && a.row_index === 131 && !!a.order_submission_id && !!a.assigned_at;
  })());

  console.log(`\n✅ photoBundleDistribution — ${pass} 케이스 통과`);
  process.exit(0);
})().catch(e => { console.error('\n❌ 실패:', e); process.exit(1); });
