'use strict';
/**
 * photoBundleOptions.test.js — 옵션이 여러 개인 공고의 포토사진 분배 회귀가드 (결정 573 · migration 265)
 * 실행: node tests/photoBundleOptions.test.js  (PGlite — 저장소 migrations 전부 + 실제 앱 · 외부 호출 0 · 값은 모두 가짜)
 *
 * 한 줄 규칙: 리뷰어는 사지 않은 것의 사진을 절대 받지 않는다.
 * ★ PGlite 는 연결이 하나라 트랜잭션을 줄 세워 돌린다 — 실제 여러 연결의 잠금 경합은 이 시험이 보지 않는다.
 */
const assert = require('assert');
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
const fs = require('fs');
const path = require('path');
const F = require('./helpers/r1QtyTiersFixture');

const SERVER = path.join(__dirname, '..');
const S = p => fs.readFileSync(path.join(SERVER, p), 'utf8');

let passed = 0, failed = 0;
const ok = async (name, fn) => {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.log('  ✗ ' + name); console.log('    → ' + String(e.message).split('\n').slice(0, 3).join(' | ').slice(0, 400)); }
};

(async () => {
  console.log('\n▶ 옵션별 사진 분배 (결정 573)\n');
  const { pool } = await F.installPglitePool();
  const H = await F.boot({ pool });
  const svc = require('../src/services/photoBundle.service');
  const ren = require('../src/services/campaignOptionRename.service');
  const jwt = require('jsonwebtoken');
  const auth = { authorization: 'Bearer ' + jwt.sign({ role: 'admin', name: '시험' }, process.env.JWT_SECRET) };
  const q = (s, p) => pool.query(s, p);

  /* ── 도우미 ─────────────────────────────────────────────────── */
  let seq = 0, fileSeq = 0;
  /** opts: ['고등어', {key:'갈치', status:'closed'}] */
  async function mkCamp(opts = [], { photoUse = true, channel = '네이버', waitDays = 3 } = {}) {
    seq += 1;
    const id = `camp_po_${seq}`, sheet = 'sheet_po', tab = `tab_po_${seq}`;
    await q(`INSERT INTO recruit_campaigns (id, title, linked_sheet_id, linked_tab_name, review_type, status, photo_use, photo_wait_days, channel)
             VALUES ($1, $1, $2, $3, '포토', 'active', $4, $5, $6)`, [id, sheet, tab, photoUse, waitDays, channel]);
    let i = 0;
    for (const o of opts) await addOption(id, o, i++);
    return { id, sheet, tab };
  }
  async function addOption(campId, o, sort = 99) {
    const v = typeof o === 'string' ? { key: o } : o;
    await q(`INSERT INTO campaign_options (campaign_id, opt_key, product_name, unit_kind, status, sort_order) VALUES ($1, $2, $3, $4, $5, $6)`,
      [campId, v.key, v.product || '생선', v.kind || 'option', v.status || 'active', sort]);
  }
  /** 리뷰 차례가 된 줄 하나. option = 작업표 옵션 칸(option_text) · selected = 주문의 선택 옵션. ago 가 클수록 먼저 기다렸다. */
  async function mkRow(c, row, { option = '', selected = '', ago = 100000 - row * 1000 } = {}) {
    const os = (await q(`INSERT INTO order_submissions (sheet_id, tab_name, mirror_status, sheet_row, sheet_written_at, submitted_at, selected_opt_key)
        VALUES ($1, $2, 'written', $3, NOW() - ($4 || ' milliseconds')::interval, NOW() - ($4 || ' milliseconds')::interval, $5) RETURNING id::text AS id`,
      [c.sheet, c.tab, row, String(ago), selected])).rows[0].id;
    const had = await q('SELECT id FROM campaign_participants WHERE sheet_id=$1 AND tab_name=$2 AND seq=$3 AND deleted_at IS NULL', [c.sheet, c.tab, row]);
    if (had.rows.length) await q('UPDATE campaign_participants SET option_text=$2, order_submission_id=$3::uuid WHERE id=$1', [had.rows[0].id, option || null, os]);
    else await q(`INSERT INTO campaign_participants (sheet_id, tab_name, seq, row_json, source, updated_by, updated_at, option_text, order_submission_id)
        VALUES ($1, $2, $3, '{}'::jsonb, 'worktable', '시험', NOW(), $4, $5::uuid)`, [c.sheet, c.tab, row, option || null, os]);
    await q(`INSERT INTO reviewer_participations (campaign_participant_id, assignment_key, ownership_status, ownership_source, sheet_id, tab_name, row_index, order_submission_id, review_obligation_status, lifecycle_status)
        VALUES (gen_random_uuid(), $1, 'confirmed', 'test', $2, $3, $4, $5::uuid, 'pending', 'active')`, [`ak_${c.tab}_${row}`, c.sheet, c.tab, row, os]);
    await q(`INSERT INTO review_index (reviewer_name, sheet_id, tab_name, row_index, is_submitted, row_json) VALUES ('가짜', $1, $2, $3, FALSE, '{}'::jsonb)`, [c.sheet, c.tab, row]);
    return os;
  }
  /** scope: null | 'all' | ['고등어', …] */
  async function mkBundle(c, scope = null, { status = 'confirmed', n = 1 } = {}) {
    const s = scope === null ? null : (scope === 'all' ? 'all' : 'opts');
    const b = Number((await q(`INSERT INTO photo_bundles (sheet_id, tab_name, status, source) VALUES ($1, $2, $3, 'ai') RETURNING id`, [c.sheet, c.tab, status])).rows[0].id);
    if (s !== null) await q('UPDATE photo_bundles SET option_scope=$2, option_keys=$3::text[] WHERE id=$1', [b, s, s === 'opts' ? scope : null]);
    const items = [];
    for (let i = 0; i < n; i++) {
      const fid = `file_po_${++fileSeq}_aaaaaaaaaaaaaaaaaaaa`;
      await q(`INSERT INTO photo_review_files (file_id, source, mime_type) VALUES ($1, 'test', 'image/jpeg')`, [fid]);
      items.push(Number((await q(`INSERT INTO photo_items (file_id, sheet_id, tab_name, bundle_id) VALUES ($1, $2, $3, $4) RETURNING id`, [fid, c.sheet, c.tab, b])).rows[0].id));
    }
    return { id: b, items };
  }
  const camp = async c => { svc._resetCaches(); return svc.campaignById(pool, c.id); };
  const T = (c, row) => ({ sheetId: c.sheet, tabName: c.tab, rowIndex: row });
  const state = async (c, row, db = pool) => { svc._resetCaches(); return svc.rowState(db, T(c, row)); };
  const got = async (c, row) => {
    const r = await q('SELECT bundle_id FROM photo_assignments WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3 AND released_at IS NULL', [c.sheet, c.tab, row]);
    return r.rows.length ? Number(r.rows[0].bundle_id) : null;
  };
  const scopeOf = async id => (await q('SELECT status, option_scope, option_keys FROM photo_bundles WHERE id=$1', [id])).rows[0];
  const rejects = async (p, code) => {
    try { await p; } catch (e) { assert.equal(e.code, code, `code=${e.code} (${e.message})`); return e; }
    throw new Error(`거절되지 않음 — 기대 ${code}`);
  };
  const FISH = ['고등어', '갈치'];
  const verOf = async c => (await svc.overview(pool, await camp(c))).version;   // 사진 창이 읽는 번호
  const pickScope = async (c, p) => svc.setScope(pool, await camp(c), { version: await verOf(c), ...p }, '직원');

  /* ── 0) 마이그레이션 · 자격 ─────────────────────────────────── */
  await ok('[0] 265 는 두 번 돌려도 같고 필수 칸(REQUIRED_SCHEMA)에 없다', async () => {
    const mig = S('migrations/265_photo_bundle_option_scope.sql');
    await pool.query(mig.replace(/--.*$/gm, '').split(';')[0]);
    for (const stmt of mig.replace(/--.*$/gm, '').split(';').map(x => x.trim()).filter(Boolean)) await pool.query(stmt);
    assert.ok(!/option_scope|option_keys|photo_order_options/.test(S('index.js')), 'index.js 에 새 칸·표가 없다');
  });

  await ok('[1] 자격 — 옵션 여러 개 공고는 직원·리뷰어 쪽에서 됨 · 인트라넷 입구(refuseMultiOption)만 거절 · 동시진행은 계속 거절 · 마감 옵션도 센다', async () => {
    const c = await mkCamp(['고등어', { key: '갈치', status: 'closed' }]);
    const x = await camp(c);
    assert.equal(x.optionTotal, 2);
    assert.equal(svc.eligibility(x).ok, true);
    assert.equal(svc.eligibility(x, { refuseMultiOption: true }).code, 'multi_option');
    assert.equal(svc.eligibility(await camp(await mkCamp(FISH, { channel: '네이버+쿠팡' }))).code, 'dual');
    assert.equal(svc.eligibility(await camp(await mkCamp(['고등어'])), { refuseMultiOption: true }).ok, true);
  });

  /* ── 2) 배분 규칙 ───────────────────────────────────────────── */
  await ok('[2] ★ 고등어 구매자는 갈치 묶음을 받지 않는다(남은 게 그것뿐이어도) · 갈치 구매자가 받는다', async () => {
    const c = await mkCamp(FISH);
    const b = await mkBundle(c, ['갈치']);
    await mkRow(c, 1, { option: '고등어' }); await mkRow(c, 2, { option: '갈치' });
    assert.equal((await state(c, 1)).state, 'waiting');
    assert.equal(await got(c, 1), null);
    assert.equal(await got(c, 2), b.id);
  });

  await ok('[3] 좁은 범위 먼저 — 「전체」 1개 + 고등어 1개면 고등어 구매자 → 갈치 구매자 둘 다 받는다', async () => {
    const c = await mkCamp(FISH);
    const all = await mkBundle(c, 'all'), mack = await mkBundle(c, ['고등어']);
    await mkRow(c, 1, { option: '고등어' }); await mkRow(c, 2, { option: '갈치' });
    await state(c, 2);
    assert.deepEqual([await got(c, 1), await got(c, 2)], [mack.id, all.id]);
  });

  await ok('[4] 같은 옵션 안에서는 기다린 순서 — 세 번째가 먼저 열어도 앞의 두 사람이 받는다', async () => {
    const c = await mkCamp(FISH);
    const a = await mkBundle(c, ['고등어']), b = await mkBundle(c, ['고등어', '갈치']);
    await mkRow(c, 1, { option: '고등어' }); await mkRow(c, 2, { option: '고등어' }); await mkRow(c, 3, { option: '고등어' });
    assert.equal((await state(c, 3)).state, 'waiting');
    assert.deepEqual([await got(c, 1), await got(c, 2), await got(c, 3)], [a.id, b.id, null]);
  });

  await ok('[5] 줄의 옵션 = 작업표 옵션 칸(공백·대소문자 무시, 부분 일치 금지) → 주문의 선택 옵션 → 모름. 모르는 줄은 「전체」만', async () => {
    const c = await mkCamp(['고등어 1kg', '고등어 2kg', 'Blue XL']);
    const k1 = await mkBundle(c, ['고등어 1kg']), all = await mkBundle(c, 'all'), blue = await mkBundle(c, ['Blue XL']), k2 = await mkBundle(c, ['고등어 2kg']);
    await mkRow(c, 1, { option: '고등어' });                          // 부분 일치 = 모름
    await mkRow(c, 2, { option: '고등어1kg' });
    await mkRow(c, 3, { option: '', selected: ' blue xl ' });
    await mkRow(c, 4, { option: '없는 이름', selected: '고등어 2kg' });
    await mkRow(c, 5, { option: '' });
    await state(c, 1);
    assert.deepEqual([await got(c, 1), await got(c, 2), await got(c, 3), await got(c, 4), await got(c, 5)], [all.id, k1.id, blue.id, k2.id, null]);
  });

  /* ── 6) 확정 거절 ───────────────────────────────────────────── */
  await ok('[6] 범위를 안 고른 묶음은 확정 거절(409 scope_required) · all:true 는 하나라도 있으면 전부 확정 안 함(몇 개인지 알림) · 마감 옵션만 고른 것은 됨', async () => {
    const c = await mkCamp(['고등어', { key: '갈치', status: 'closed' }]);
    const none = await mkBundle(c, null, { status: 'proposed' }), none2 = await mkBundle(c, null, { status: 'proposed' });
    const gone = await mkBundle(c, ['사라진 옵션'], { status: 'proposed' }), closed = await mkBundle(c, ['갈치'], { status: 'proposed' });
    let e = await rejects(svc.confirmBundles(pool, await camp(c), { bundleIds: [none.id] }, '직원'), 'scope_required');
    assert.equal(e.status, 409);
    assert.ok(e.message.startsWith('어느 옵션의 사진인지 먼저 골라 주세요.'), e.message);
    await rejects(svc.confirmBundles(pool, await camp(c), { bundleIds: [gone.id] }, '직원'), 'scope_required');
    e = await rejects(svc.confirmBundles(pool, await camp(c), { all: true }, '직원'), 'scope_required');
    assert.ok(e.message.includes('3개'), e.message);
    for (const b of [none, none2, gone, closed]) assert.equal((await scopeOf(b.id)).status, 'proposed');
    const r = await svc.confirmBundles(pool, await camp(c), { bundleIds: [closed.id] }, '직원');
    assert.equal(r.confirmed, 1);
  });

  /* ── 7) 범위 고르기 ─────────────────────────────────────────── */
  await ok('[7] 확정돼 있던 묶음의 범위를 고르면 그 자리에서 나간다 · 번호(version) 올림', async () => {
    const c = await mkCamp(FISH);
    const b = await mkBundle(c, null);
    await mkRow(c, 1, { option: '갈치' });
    assert.equal((await state(c, 1)).state, 'waiting');
    const r = await svc.setScope(pool, await camp(c), { bundleIds: [b.id], scope: { keys: ['갈치'] }, version: 0 }, '직원');
    assert.deepEqual([r.updated, r.assigned, r.version], [1, 1, 1]);
    assert.equal(await got(c, 1), b.id);
  });

  await ok('[8] 범위 거절 — 빈 목록·모르는 옵션·옵션 하나뿐인 공고 = bad_scope · 옛 번호 = version_conflict · 없는 묶음 = bundle_gone · 배정된 것이 섞이면 전부 bundle_locked', async () => {
    const c = await mkCamp(FISH);
    const used = await mkBundle(c, 'all'), free = await mkBundle(c, null, { status: 'proposed' });
    await mkRow(c, 1, { option: '고등어' }); await state(c, 1);
    const set = async (ids, scope, extra = {}) => pickScope(c, { bundleIds: ids, scope, ...extra });
    await rejects(set([free.id], { keys: [] }), 'bad_scope');
    await rejects(set([free.id], { keys: ['고등어', '없음'] }), 'bad_scope');
    await rejects(set([free.id], null), 'bad_scope');
    await rejects(set([free.id], { all: true }, { version: 7 }), 'version_conflict');
    await rejects(set([free.id, 999999], { all: true }), 'bundle_gone');
    await rejects(set([free.id, used.id], { keys: ['갈치'] }), 'bundle_locked');
    assert.equal((await scopeOf(free.id)).option_scope, null);
    const one = await mkCamp(['고등어']);
    const ob = await mkBundle(one, null, { status: 'proposed' });
    await rejects(svc.setScope(pool, await camp(one), { bundleIds: [ob.id], scope: { all: true } }, '직원'), 'bad_scope');
  });

  await ok('[9] 입구 POST /api/trackb/photos/scope — { campaignId, bundleIds, scope, version } → { ok, updated, assigned, version }', async () => {
    const c = await mkCamp(FISH);
    const b = await mkBundle(c, null, { status: 'proposed' });
    svc._resetCaches();
    const r = await H.call('POST', '/api/trackb/photos/scope', { campaignId: c.id, bundleIds: [b.id], scope: { keys: ['갈치', '고등어'] }, version: 0 }, auth);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { ok: true, updated: 1, assigned: 0, version: 1 });
    assert.deepEqual((await scopeOf(b.id)).option_keys, ['고등어', '갈치'], '공고 순서로 저장');
    const bad = await H.call('POST', '/api/trackb/photos/scope', { campaignId: c.id, bundleIds: [b.id], scope: { keys: ['x'] }, version: 1 }, auth);
    assert.deepEqual([bad.status, bad.body.code], [400, 'bad_scope']);
  });

  /* ── 10) 합치기 · 나누기 · 옮기기 ───────────────────────────── */
  await ok('[10] 합치기 — 범위가 같으면 유지, 다르면 범위 없음 + 확정 전', async () => {
    const c = await mkCamp(FISH);
    const a = await mkBundle(c, ['고등어']), b = await mkBundle(c, ['고등어']), d = await mkBundle(c, ['갈치']);
    await svc.mergeBundles(pool, await camp(c), [a.id, b.id]);
    assert.deepEqual(await scopeOf(a.id), { status: 'confirmed', option_scope: 'opts', option_keys: ['고등어'] });
    await svc.mergeBundles(pool, await camp(c), [a.id, d.id]);
    assert.deepEqual(await scopeOf(a.id), { status: 'proposed', option_scope: null, option_keys: null });
  });

  await ok('[11] 나누기 — 한 묶음에서 빼면 범위를 물려받고, 범위가 다른 묶음들에서 빼면 범위 없음 · 있는 묶음으로 옮겨도 그 묶음 범위는 그대로', async () => {
    const c = await mkCamp(FISH);
    const a = await mkBundle(c, ['고등어'], { n: 3 }), d = await mkBundle(c, ['갈치'], { n: 3 });
    const s1 = await svc.movePhotos(pool, await camp(c), { itemIds: [a.items[0]], toBundleId: 'new' }, '직원');
    assert.deepEqual(await scopeOf(s1.bundleId), { status: 'proposed', option_scope: 'opts', option_keys: ['고등어'] });
    const s2 = await svc.movePhotos(pool, await camp(c), { itemIds: [a.items[1], d.items[0]], toBundleId: 'new' }, '직원');
    assert.deepEqual(await scopeOf(s2.bundleId), { status: 'proposed', option_scope: null, option_keys: null });
    await svc.movePhotos(pool, await camp(c), { itemIds: [d.items[1]], toBundleId: a.id }, '직원');
    assert.deepEqual((await scopeOf(a.id)).option_keys, ['고등어']);
  });

  /* ── 12) 마감 · 단일↔복수 ───────────────────────────────────── */
  await ok('[12] ★ 마감한 옵션을 산 사람은 그 묶음을 받고, 다른 사람은 받지 않는다', async () => {
    const c = await mkCamp(['고등어', { key: '갈치', status: 'closed' }]);
    const b = await mkBundle(c, ['갈치']);
    await mkRow(c, 1, { option: '고등어' }); await mkRow(c, 2, { option: '갈치' });
    await state(c, 1);
    assert.deepEqual([await got(c, 1), await got(c, 2)], [null, b.id]);
  });

  await ok('[13] 옵션 하나 → 둘: 범위 없는 확정 묶음은 멈춘다(이미 받은 것은 그대로) · 직원이 고르면 다시 나간다', async () => {
    const c = await mkCamp(['고등어']);
    const a = await mkBundle(c, null);
    await mkRow(c, 1, { option: '고등어' });
    assert.equal((await state(c, 1)).state, 'assigned');
    const b = await mkBundle(c, null);
    await addOption(c.id, '갈치');
    await mkRow(c, 2, { option: '고등어' });
    assert.equal((await state(c, 2)).state, 'waiting');
    assert.equal((await state(c, 1)).state, 'assigned');
    assert.equal(await got(c, 1), a.id);
    await pickScope(c, { bundleIds: [b.id], scope: { all: true } });
    assert.equal(await got(c, 2), b.id);
  });

  await ok('[14] 옵션이 다시 하나가 돼도 「옵션 지정」 묶음은 그 옵션 구매자에게만 — 지워진 옵션의 묶음은 아무에게도 안 간다', async () => {
    const c = await mkCamp(['고등어']);
    await mkBundle(c, ['갈치']);
    await mkRow(c, 1, { option: '고등어' });
    assert.equal((await state(c, 1)).state, 'waiting');
    assert.equal(await got(c, 1), null);
  });

  /* ── 15) 직원 화면 값 ───────────────────────────────────────── */
  await ok('[15] overview(옵션 여러 개) — options(마감 표시) · scope · counts.scopeNeeded · byOption · unknownOption', async () => {
    const c = await mkCamp([{ key: '고등어', product: '국내산' }, { key: '갈치', status: 'closed' }]);
    const a = await mkBundle(c, ['고등어', '사라짐']), b = await mkBundle(c, 'all'), n = await mkBundle(c, null), g = await mkBundle(c, ['사라짐'], { status: 'proposed' });
    await q('UPDATE photo_bundles SET option_keys = $2::text[] WHERE id = $1', [a.id, ['고등어', '사라짐']]);
    await mkRow(c, 1, { option: '갈치' }); await mkRow(c, 2, { option: '갈치' }); await mkRow(c, 3, { option: '???' });
    const o = await svc.overview(pool, await camp(c));
    assert.deepEqual(o.options, [{ key: '고등어', label: '고등어', product: '국내산', kind: 'option' }, { key: '갈치', label: '갈치', product: '생선', kind: 'option', closed: true }]);
    const sc = new Map(o.bundles.map(x => [x.id, x.scope]));
    assert.deepEqual(sc.get(a.id), { keys: ['고등어', '사라짐'], missing: 1 });
    assert.deepEqual(sc.get(b.id), { all: true });
    assert.equal(sc.get(n.id), null);
    assert.deepEqual(sc.get(g.id), { keys: ['사라짐'], missing: 1 });
    assert.equal(o.counts.scopeNeeded, 2);
    assert.deepEqual(o.byOption, [{ key: '고등어', waiting: 0, free: 2, short: 0 }, { key: '갈치', waiting: 2, free: 1, short: 1 }]);
    assert.deepEqual([o.unknownOption, o.unknownShort], [1, 1]);
  });

  await ok('[16] 옵션 하나(또는 없음) 공고의 overview·tab-status 는 종전 키 그대로(새 값 0)', async () => {
    for (const opts of [[], ['고등어']]) {
      const c = await mkCamp(opts);
      await mkBundle(c, null);
      await mkRow(c, 1, { option: '고등어' }); await mkRow(c, 2);
      await state(c, 1);
      const o = await svc.overview(pool, await camp(c));
      assert.deepEqual(Object.keys(o), ['settings', 'limit', 'version', 'bundles', 'unclassified', 'grouping', 'counts']);
      assert.deepEqual(Object.keys(o.bundles[0]), ['id', 'no', 'status', 'source', 'photos', 'assignment']);
      assert.deepEqual(Object.keys(o.counts), ['bundles', 'free', 'assigned', 'used', 'draft', 'photos', 'unclassified', 'unconfirmedPhotos']);
      const ts = await svc.tabStatus(pool, c.sheet, c.tab);
      assert.deepEqual(Object.keys(ts), ['enabled', 'rows', 'counts']);
      assert.deepEqual(ts.counts, { waiting: 1, shortage: 1, unassigned: 0, useRejected: 0, useReview: 0 });
    }
  });

  /* ── 17) 기다림 ─────────────────────────────────────────────── */
  await ok('[17] ★ 부족·독촉 제외는 옵션별 — 고등어 묶음이 남아도 갈치 구매자는 기다림(독촉에서 빠짐) · 부족 2명', async () => {
    const c = await mkCamp(FISH);
    await mkBundle(c, ['고등어']); await mkBundle(c, ['고등어']);
    await mkRow(c, 1, { option: '고등어' }); await mkRow(c, 2, { option: '갈치' }); await mkRow(c, 3, { option: '갈치' });
    svc._resetCaches();
    const ts = await svc.tabStatus(pool, c.sheet, c.tab);
    assert.deepEqual([ts.counts.waiting, ts.counts.shortage], [3, 2]);
    assert.deepEqual([await svc.isWaitingForPhotos(pool, T(c, 1)), await svc.isWaitingForPhotos(pool, T(c, 2)), await svc.isWaitingForPhotos(pool, T(c, 3))], [false, true, true]);
    const pre = (await q(`SELECT ri.row_index FROM review_index ri WHERE ri.tab_name = $1 AND ${svc.photoWaitingExistsSql('ri')} ORDER BY 1`, [c.tab])).rows.map(r => r.row_index);
    assert.deepEqual(pre, [2, 3]);
  });

  let rnd = 20270102;
  const rand = n => { rnd = (rnd * 1103515245 + 12345) % 2147483648; return Math.floor((rnd / 2147483648) * n); };
  const pick = a => a[rand(a.length)];
  const waitingSql = async (c, opt) => (await q(`SELECT ri.row_index FROM review_index ri WHERE ri.tab_name = $1 AND ${svc.photoWaitingExistsSql('ri', opt)} ORDER BY 1`, [c.tab])).rows.map(r => Number(r.row_index));
  /** 실제 배분을 돌려 보고 되돌린다 — 지금 배정을 받게 될 줄 */
  const dryRun = async c => {
    const x = await camp(c);
    await q('BEGIN');
    try {
      await svc.distributeInTx(pool, x, {});
      return (await q('SELECT row_index, bundle_id FROM photo_assignments WHERE sheet_id=$1 AND tab_name=$2 AND released_at IS NULL', [c.sheet, c.tab])).rows.map(r => [Number(r.row_index), Number(r.bundle_id)]);
    } finally { await q('ROLLBACK'); }
  };

  await ok('[18] 무작위 60판(옵션 여러 개) — SQL 사전 필터는 받을 줄을 하나도 떨구지 않고, 최종 게이트는 실제 배분과 같고, 범위 밖 배정 0', async () => {
    const NAMES = ['가', '나', '다'];
    let excluded = 0, handed = 0;
    for (let k = 0; k < 60; k++) {
      const keys = NAMES.slice(0, 2 + rand(2));
      const c = await mkCamp(keys.map((key, i) => ({ key, status: i && !rand(4) ? 'closed' : 'active' })));
      const bundles = new Map();
      for (let i = 0; i < rand(6); i++) {
        const scope = pick([null, 'all', [pick(keys)], [pick(keys)], [keys[0], pick(keys)], ['사라짐']]);
        bundles.set((await mkBundle(c, scope)).id, scope);
      }
      const rows = new Map();
      for (let r = 1; r <= 1 + rand(7); r++) {
        const option = pick([...keys, ...keys, '모름', '']);
        const selected = rand(4) ? '' : pick(keys);
        const os = await mkRow(c, r, { option, selected });
        let want = keys.includes(option) ? option : (keys.includes(selected) ? selected : null);
        if (!rand(6)) {
          want = pick(keys);
          await q(`INSERT INTO photo_order_options (campaign_id, order_submission_id, sheet_id, tab_name, opt_key) VALUES ($1,$2,$3,$4,$5)`, [c.id, os, c.sheet, c.tab, want]);
        }
        rows.set(r, want);
      }
      svc._resetCaches();
      const pre = await waitingSql(c);
      const plan = await dryRun(c);
      const will = new Set(plan.map(p => p[0]));
      for (const [row, b] of plan) {
        const s = bundles.get(b);
        assert.ok(s === 'all' || (Array.isArray(s) && s.includes(rows.get(row))), `판 ${k} 줄 ${row}(${rows.get(row)}) ← 범위 ${JSON.stringify(s)}`);
        handed++;
      }
      for (const row of pre) assert.ok(!will.has(row), `판 ${k} 사전 필터가 받을 줄 ${row} 을 떨굼`);
      excluded += pre.length;
      for (const row of rows.keys()) {
        assert.equal(await svc.isWaitingForPhotos(pool, T(c, row)), !will.has(row), `판 ${k} 최종 게이트 줄 ${row}`);
      }
    }
    assert.ok(handed > 40 && excluded > 20, `시험이 비어 있지 않다 handed=${handed} excluded=${excluded}`);
  });

  await ok('[19] 무작위 60판(옵션 하나 이하) — 새 조회문과 종전 조회문의 결과가 같다 · 종전 글자는 새 칸을 안 읽는다', async () => {
    assert.ok(!/option_scope|option_keys|photo_order_options|campaign_options/.test(svc.photoWaitingExistsSql('ri', { scoped: false })));
    let excluded = 0;
    for (let k = 0; k < 60; k++) {
      const opts = pick([[], ['가']]);
      const c = await mkCamp(opts);
      for (let i = 0; i < rand(5); i++) await mkBundle(c, pick([null, null, 'all']), { status: pick(['confirmed', 'confirmed', 'proposed']) });
      for (let r = 1; r <= 1 + rand(7); r++) await mkRow(c, r, { option: pick(['가', '모름', '']), ago: pick([100000 - r * 1000, 10 * 86400000]) });
      if (!rand(3)) { svc._resetCaches(); await svc.rowState(pool, T(c, 1)); }
      const before = await waitingSql(c, { scoped: false });
      assert.deepEqual(await waitingSql(c), before, `판 ${k}`);
      excluded += before.length;
    }
    assert.ok(excluded > 20, `excluded=${excluded}`);
  });

  /* ── 20) 동시 읽기 ──────────────────────────────────────────── */
  await ok('[20] 열 명이 한꺼번에 읽어도 한 묶음은 한 사람 · 옵션 밖 0(트랜잭션을 줄 세운 확인)', async () => {
    const c = await mkCamp(FISH);
    for (let i = 0; i < 3; i++) { await mkBundle(c, ['고등어']); await mkBundle(c, ['갈치']); }
    for (let r = 1; r <= 10; r++) await mkRow(c, r, { option: FISH[r % 2] });
    let tail = Promise.resolve();
    const queued = { query: pool.query, connect: async () => { let done; const prev = tail; tail = new Promise(res => { done = res; }); await prev; return { query: pool.query, release() { done(); } }; } };
    svc._resetCaches();
    const out = await Promise.all(Array.from({ length: 10 }, (_, i) => svc.rowState(queued, T(c, i + 1))));
    assert.equal(out.filter(s => s.state === 'assigned').length, 6);
    const a = (await q(`SELECT a.row_index, a.bundle_id, b.option_keys FROM photo_assignments a JOIN photo_bundles b ON b.id = a.bundle_id WHERE a.tab_name = $1 AND a.released_at IS NULL`, [c.tab])).rows;
    assert.equal(new Set(a.map(x => String(x.bundle_id))).size, a.length);
    for (const x of a) assert.deepEqual(x.option_keys, [FISH[x.row_index % 2]]);
  });

  /* ── 21) 이름 바꾸기 — 실제 길 ──────────────────────────────── */
  const windowSave = async (c, pairs) => {
    const { rows } = await q(`SELECT opt_key, product_name, unit_kind, status, sort_order FROM campaign_options WHERE campaign_id = $1 ORDER BY sort_order, id`, [c.id]);
    const m = new Map(pairs);
    const r = await H.call('PUT', `/api/campaign/admin/${c.id}`, { options: rows.map(o => ({ optKey: m.get(o.opt_key) || o.opt_key, prevOptKey: o.opt_key, productName: o.product_name, unitKind: o.unit_kind, sortOrder: o.sort_order })) }, auth);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  const optKeys = async c => (await q('SELECT opt_key FROM campaign_options WHERE campaign_id=$1 ORDER BY sort_order, id', [c.id])).rows.map(r => r.opt_key);
  const recOf = async (c, os) => { const r = await q('SELECT opt_key FROM photo_order_options WHERE campaign_id=$1 AND order_submission_id=$2', [c.id, os]); return r.rows.length ? r.rows[0].opt_key : undefined; };

  await ok('[21] ★ 공고 창 저장(PUT /api/campaign/admin/:id) — 이름을 바꿔도 산 사람은 같은 물건 사진 · 묶음 범위도 따라감 · 산 당시 이름은 그대로', async () => {
    const c = await mkCamp(FISH);
    const b = await mkBundle(c, ['고등어']);
    const os = await mkRow(c, 1, { option: '고등어', selected: '고등어' });
    await windowSave(c, [['고등어', '자반고등어']]);
    assert.deepEqual(await optKeys(c), ['자반고등어', '갈치']);
    assert.equal(await recOf(c, os), '자반고등어');
    assert.deepEqual((await scopeOf(b.id)).option_keys, ['자반고등어']);
    assert.equal((await q('SELECT selected_opt_key FROM order_submissions WHERE id=$1::uuid', [os])).rows[0].selected_opt_key, '고등어');
    await state(c, 1);
    assert.equal(await got(c, 1), b.id);
    await mkRow(c, 2, { option: '자반고등어' });
    const b2 = await mkBundle(c, ['자반고등어']);
    await state(c, 2);
    assert.equal(await got(c, 2), b2.id, '바꾼 뒤 주문은 자기 이름으로');
  });

  await ok('[22] ★ 맞바꾸기 A↔B · 이어 바꾸기(A→B→C) — 산 사람의 물건이 뒤섞이지 않는다', async () => {
    const c = await mkCamp(FISH);
    const m = await mkBundle(c, ['고등어']), h = await mkBundle(c, ['갈치']);
    const os1 = await mkRow(c, 1, { option: '고등어' }), os2 = await mkRow(c, 2, { option: '갈치' });
    await windowSave(c, [['고등어', '갈치'], ['갈치', '고등어']]);
    assert.deepEqual([await recOf(c, os1), await recOf(c, os2)], ['갈치', '고등어']);
    assert.deepEqual([(await scopeOf(m.id)).option_keys, (await scopeOf(h.id)).option_keys], [['갈치'], ['고등어']]);
    await windowSave(c, [['갈치', '삼치']]);
    await windowSave(c, [['삼치', '병어']]);
    assert.equal(await recOf(c, os1), '병어');
    assert.deepEqual((await scopeOf(m.id)).option_keys, ['병어']);
    await state(c, 1);
    assert.deepEqual([await got(c, 1), await got(c, 2)], [m.id, h.id]);
  });

  await ok('[23] 사라진 이름을 다른 옵션이 가져가도 옛 묶음·옛 주문이 되살아나지 않는다', async () => {
    const c = await mkCamp(FISH);
    const old = await mkBundle(c, ['삼치']);
    const os = await mkRow(c, 1, { option: '삼치' });
    await windowSave(c, [['갈치', '삼치']]);
    await state(c, 1);
    assert.equal(await got(c, 1), null);
    assert.equal(await recOf(c, os), '');
    assert.ok(!(await scopeOf(old.id)).option_keys.includes('삼치'));
  });

  await ok('[24] ★ 인트라넷 원본 수정(공유 저장) 길 — XL→엑스라지 뒤에도 XL 구매자가 그 묶음을 받는다(사진이 아직 없어도 기록)', async () => {
    const A = await H.setup('po_sh', [{ name: '티셔츠', url: 'https://www.coupang.com/vp/products/701', option_schema_version: 2, product_mode: 'opt', base: { pay: 0, count: 0, daily: 0, review_type_mix: [] },
      options: ['블루', 'XL'].map(v => ({ option_1: { name: '', value: v }, label: v, url: '', pay: 10000, count: 2, daily: 1, review_type_mix: [] })) }]);
    const c = { id: A.camp, sheet: A.sheet, tab: A.tab, wo: A.w.id };
    await q('UPDATE recruit_campaigns SET photo_use = TRUE WHERE id = $1', [c.id]);
    const os = await mkRow(c, 1, { option: 'XL' });
    const cur = await A.wo(); const p = JSON.parse(cur.product_options_json);
    const o = p[0].options[1];
    p[0].options[1] = { ...o, prev_label: o.label, label: '엑스라지', option_1: { ...o.option_1, value: '엑스라지' } };
    const r = await A.putSource(H.tierEdit({ ...cur, product_options_json: JSON.stringify(p) }, () => {}), { structure: 1, rename: 1 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual((await A.opts()).map(x => x.opt_key), ['블루', '엑스라지']);
    assert.equal(await recOf(c, os), '엑스라지');
    const b = await mkBundle(c, ['엑스라지']);
    await state(c, 1);
    assert.equal(await got(c, 1), b.id);

    // 인트라넷 사진 입구는 옵션 여러 개를 계속 거절
    svc._resetCaches();
    const sum = await H.call('GET', `/api/order/photos/${c.wo}/summary`);
    assert.deepEqual([sum.body.state, sum.body.reasonCode], ['unsupported', 'multi_option'], JSON.stringify(sum.body));
    const hdr = { 'x-intake-user-id': 'u1', 'x-intake-user-name': 'tester' };
    for (const [m, p2, body] of [['GET', 'bundles', null], ['POST', 'upload', { imageBase64: 'eA==', mimeType: 'image/jpeg' }], ['POST', 'confirm', { all: true, version: 0 }]]) {
      const x = await H.call(m, `/api/order/photos/${c.wo}/${p2}`, body, hdr);
      assert.deepEqual([x.status, x.body.code], [422, 'multi_option'], p2);
    }
  });

  await ok('[25] ★ 갈라진 선택지 합치기(POST …/options/merge) — 옛 이름 구매자·묶음이 새 이름으로 · 미리보기는 아무것도 안 바꿈', async () => {
    const c = await mkCamp([{ key: '옛고등어', status: 'closed' }, '고등어', '갈치']);
    const b = await mkBundle(c, ['옛고등어', '고등어']), h = await mkBundle(c, ['갈치']);
    const os = await mkRow(c, 1, { option: '옛고등어' });
    let r = await H.call('POST', `/api/campaign/admin/${c.id}/options/merge`, { pairs: [{ from: '옛고등어', to: '고등어' }] }, auth);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(await recOf(c, os), undefined);
    r = await H.call('POST', `/api/campaign/admin/${c.id}/options/merge`, { pairs: [{ from: '옛고등어', to: '고등어' }], confirm: true }, auth);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(await recOf(c, os), '고등어');
    assert.deepEqual((await scopeOf(b.id)).option_keys, ['고등어']);
    assert.deepEqual((await scopeOf(h.id)).option_keys, ['갈치']);
    await state(c, 1);
    assert.equal(await got(c, 1), b.id);
  });

  await ok('[26] 기록을 못 쓰면 이름 바꾸기도 되돌린다(조용한 빈틈 0)', async () => {
    const c = await mkCamp(FISH);
    await mkRow(c, 1, { option: '고등어' });
    await q(`CREATE OR REPLACE FUNCTION po_test_fail() RETURNS trigger AS $f$ BEGIN RAISE EXCEPTION '기록 실패(시험)'; END $f$ LANGUAGE plpgsql`);
    await q(`CREATE TRIGGER po_test_fail BEFORE INSERT ON photo_order_options FOR EACH ROW EXECUTE FUNCTION po_test_fail()`);
    try {
      const body = await windowSave(c, [['고등어', '자반고등어']]);
      assert.ok(/기록 실패/.test(String(body.optionsWarning || JSON.stringify(body))), JSON.stringify(body).slice(0, 200));
      assert.deepEqual(await optKeys(c), FISH);
    } finally { await q('DROP TRIGGER po_test_fail ON photo_order_options'); }
  });

  await ok('[27] 작업 삭제·탭 이름 바꾸기·줄 다시 나누기 분류에 새 표가 있다', async () => {
    assert.ok(require('../src/services/workTabDelete.service').DELETE_TABLES.includes('photo_order_options'));
    assert.ok(/photo_order_options/.test(S('src/services/tabRename.service.js')));
    assert.ok(/photo_order_options:/.test(S('src/services/worktableOptionSlots.service.js')));
  });

  /* ── 29) 잠금 순서 ──────────────────────────────────────────
     PGlite 는 연결이 하나라 경합은 못 만든다 — 대신 트랜잭션마다 「기다릴 수 있는 잠금」을 잡은 순서를 받아 적는다. */
  const LOCK_TABLES = { recruit_campaigns: 'campaign', photo_items: 'item', photo_bundles: 'bundle', campaign_participants: 'participant', photo_assignments: 'assign' };
  const lockOf = (sql, params) => {
    const s = String(sql).replace(/--.*$/gm, ' ').replace(/\s+/g, ' ').trim();
    if (/pg_advisory_xact_lock\(hashtext\('photo_dist'\)/.test(s)) return 'photoTab';
    if (/pg_advisory_xact_lock/.test(s)) return String(params && params[0]).startsWith('sheetless_worktable:') ? 'worktable' : null;
    if (/SKIP LOCKED/.test(s)) return null;   // 기다리지 않는 잠금은 교착을 만들지 않는다
    let m = /^(?:UPDATE|DELETE FROM) (\w+)/.exec(s);
    if (!m && /FOR (NO KEY )?UPDATE\b/.test(s)) m = /FROM (\w+)/.exec(s);
    return (m && LOCK_TABLES[m[1]]) || null;
  };
  /** fn 이 연 트랜잭션들 → [{ order: 처음 잡은 순서, bundle: 첫 묶음 잠금 문장 }] (잠금 없는 트랜잭션은 뺀다) */
  const recordLocks = async fn => {
    const real = pool.connect;
    const txs = [];
    pool.connect = async () => {
      const client = await real();
      let cur = null;
      return {
        query: (sql, params) => {
          const text = String((sql && sql.text) || sql).trim();
          if (/^BEGIN/i.test(text)) cur = { order: [], bundle: null };
          else if (/^(COMMIT|ROLLBACK)\s*;?$/i.test(text)) { if (cur && cur.order.length) txs.push(cur); cur = null; }
          else if (cur) {
            if (cur.versionAfterCampaign === undefined && /^SELECT version FROM photo_tab_versions/.test(text)) cur.versionAfterCampaign = cur.order.includes('campaign');
            const kind = lockOf(text, params);
            if (kind && !cur.order.includes(kind)) cur.order.push(kind);
            if (kind === 'bundle' && !cur.bundle) cur.bundle = { sql: text.replace(/\s+/g, ' '), params };
          }
          return client.query(sql, params);
        },
        release() { client.release(); },
      };
    };
    try { await fn(); } finally { pool.connect = real; }
    return txs;
  };
  /* [앞, 뒤] — 둘 다 잡는 트랜잭션은 반드시 이 순서. 묶음↔작업표 줄은 둘 다 공고 행을 먼저 쥐므로 여기 없다(아래 단언). */
  const ORDER_RULES = [['photoTab', 'worktable'], ['photoTab', 'campaign'], ['photoTab', 'item'], ['photoTab', 'bundle'], ['photoTab', 'assign'],
    ['worktable', 'campaign'], ['worktable', 'participant'], ['campaign', 'item'], ['campaign', 'bundle'], ['campaign', 'participant'], ['campaign', 'assign'],
    ['item', 'bundle'], ['bundle', 'assign'], ['participant', 'assign']];
  const checkRules = (name, order) => {
    for (const [a, b] of ORDER_RULES) {
      if (order.includes(a) && order.includes(b)) assert.ok(order.indexOf(a) < order.indexOf(b), `${name}: ${a} 가 ${b} 보다 먼저여야 한다 — ${order.join(' → ')}`);
    }
    if (order.includes('bundle') && order.includes('participant')) assert.ok(order.includes('campaign'), `${name}: 묶음·작업표 줄을 함께 잡으면 공고 행을 먼저 — ${order.join(' → ')}`);
  };
  /** 그 길의 트랜잭션 중 want 를 잡은 것 하나의 순서가 expected 와 같다. */
  const lockOrderIs = async (name, fn, expected, { sortedBundleIds = null, versionAfterCampaign = false } = {}) => {
    const txs = await recordLocks(fn);
    for (const t of txs) checkRules(name, t.order);
    const want = expected[expected.length - 1];
    const tx = txs.find(t => t.order.includes(want) && t.order.includes(expected[0]));
    assert.ok(tx, `${name}: 잠금 트랜잭션 없음 — ${JSON.stringify(txs.map(t => t.order))}`);
    assert.deepEqual(tx.order, expected, `${name}: ${tx.order.join(' → ')}`);
    if (versionAfterCampaign) assert.equal(tx.versionAfterCampaign, true, `${name}: 번호는 공고 행을 잠근 뒤에 읽는다`);
    if (sortedBundleIds) {
      assert.match(tx.bundle.sql, /ORDER BY (b\.)?id FOR UPDATE/, `${name}: 묶음은 번호 순으로 먼저 잠근다 — ${tx.bundle.sql.slice(0, 160)}`);
      const ids = tx.bundle.params.find(Array.isArray);
      if (ids) assert.deepEqual(ids.map(Number).sort((x, y) => x - y), sortedBundleIds, `${name}: 잠근 묶음`);
    }
  };

  await ok('[29] ★ 잠금 순서(직원 사진 창) — 확정은 공고 행을 묶음보다 먼저 · 확정/범위/취소/옮기기/합치기/삭제/설정/묶기/리뷰어 배분', async () => {
    const c = await mkCamp(FISH);
    const a = await mkBundle(c, ['고등어'], { status: 'proposed', n: 3 }), b = await mkBundle(c, ['고등어'], { status: 'proposed', n: 2 });
    await mkRow(c, 1, { option: '고등어' });
    await lockOrderIs('확정', async () => svc.confirmBundles(pool, await camp(c), { bundleIds: [a.id], version: await verOf(c) }, '직원'), ['photoTab', 'campaign', 'bundle', 'assign'], { sortedBundleIds: [a.id], versionAfterCampaign: true });

    const one = await mkCamp(['고등어']);
    await mkBundle(one, null, { status: 'proposed' });
    await mkRow(one, 1, { option: '고등어' });
    await lockOrderIs('확정(옵션 하나)', async () => svc.confirmBundles(pool, await camp(one), { all: true }, '직원'), ['photoTab', 'campaign', 'bundle', 'assign']);

    const d = await mkBundle(c, null, { n: 2 });
    await lockOrderIs('범위 고르기', async () => pickScope(c, { bundleIds: [d.id], scope: { all: true } }), ['photoTab', 'campaign', 'bundle', 'assign'], { sortedBundleIds: [d.id], versionAfterCampaign: true });
    const e = await mkBundle(c, 'all', { n: 2 }), f = await mkBundle(c, 'all', { n: 2 });
    await lockOrderIs('확정 취소', async () => svc.unconfirmBundles(pool, await camp(c), { bundleIds: [f.id, e.id] }, '직원'), ['photoTab', 'bundle'], { sortedBundleIds: [e.id, f.id] });
    await lockOrderIs('옮기기', async () => svc.movePhotos(pool, await camp(c), { itemIds: [f.items[0]], toBundleId: e.id, version: await verOf(c) }, '직원'), ['photoTab', 'campaign', 'item', 'bundle'], { sortedBundleIds: [e.id, f.id], versionAfterCampaign: true });
    await lockOrderIs('새 묶음으로 빼기', async () => svc.movePhotos(pool, await camp(c), { itemIds: [e.items[1]], toBundleId: 'new', version: await verOf(c) }, '직원'), ['photoTab', 'campaign', 'item', 'bundle'], { sortedBundleIds: [e.id], versionAfterCampaign: true });
    await lockOrderIs('합치기', async () => svc.mergeBundles(pool, await camp(c), [f.id, e.id]), ['photoTab', 'item', 'bundle'], { sortedBundleIds: [e.id, f.id] });
    await lockOrderIs('사진 지우기', async () => svc.deletePhotos(pool, await camp(c), [b.items[0], e.items[0]]), ['photoTab', 'item', 'bundle'], { sortedBundleIds: [b.id, e.id] });
    await lockOrderIs('설정 저장', async () => svc.saveSettings(pool, await camp(c), { waitDays: 5 }), ['photoTab', 'campaign']);
    await mkBundle(c, 'all');
    await mkRow(c, 2, { option: '갈치' });
    await lockOrderIs('리뷰어 읽기·제출 배분', async () => state(c, 2), ['photoTab', 'assign']);
    await q(`INSERT INTO photo_review_files (file_id, source, mime_type) VALUES ('file_po_group_aaaaaaaaaaaaaaaaaaaa', 'test', 'image/jpeg')`);
    const loose = Number((await q(`INSERT INTO photo_items (file_id, sheet_id, tab_name) VALUES ('file_po_group_aaaaaaaaaaaaaaaaaaaa', $1, $2) RETURNING id`, [c.sheet, c.tab])).rows[0].id);
    const batch = Number((await q(`INSERT INTO photo_batches (sheet_id, tab_name, status, photo_count) VALUES ($1, $2, 'running', 1) RETURNING id`, [c.sheet, c.tab])).rows[0].id);
    await lockOrderIs('AI 묶기', async () => svc.runGrouping(pool, await camp(c), batch, { fetchBytes: async () => ({}), shrink: async () => ({ base64: 'eA==', mime: 'image/jpeg' }), group: async () => ({ groups: [{ photos: [1], confidence: 1 }] }) }), ['photoTab', 'item']);
    assert.ok((await q('SELECT bundle_id FROM photo_items WHERE id = $1', [loose])).rows[0].bundle_id, '묶기가 실제로 돌았다');
  });

  await ok('[30] ★ 잠금 순서(이름 바꾸기 세 길·탭 이름 바꾸기·작업 삭제) — 공고 행 → 묶음', async () => {
    // PGlite 에는 pg_trgm·pgcrypto 확장이 없어 그 선언이 든 파일이 통째로 빠진다 — 탭 이름 바꾸기·작업 삭제가 읽는 표라 확장 선언과 trgm 색인만 걷고 다시 깐다
    for (const f of ['081_review_inspections', '092_review_inspect_learning', '148_review_product_cluster_learning', '124_unconfirmed_transfer_reviews']) {
      const sql = S(`migrations/${f}.sql`).replace(/--.*$/gm, '').replace(/CREATE EXTENSION[^;]*;/gi, '').replace(/CREATE INDEX[^;]*gin_trgm_ops[^;]*;/gi, '');
      for (const stmt of sql.split(';').map(x => x.trim()).filter(Boolean)) await q(stmt);
    }
    const c = await mkCamp(FISH);
    await mkBundle(c, ['고등어']);
    await lockOrderIs('공고 창 저장', async () => windowSave(c, [['고등어', '자반고등어']]), ['campaign', 'bundle']);

    const A = await H.setup('po_lock', [{ name: '티셔츠', url: 'https://www.coupang.com/vp/products/702', option_schema_version: 2, product_mode: 'opt', base: { pay: 0, count: 0, daily: 0, review_type_mix: [] },
      options: ['블루', 'XL'].map(v => ({ option_1: { name: '', value: v }, label: v, url: '', pay: 10000, count: 2, daily: 1, review_type_mix: [] })) }]);
    await q('UPDATE recruit_campaigns SET photo_use = TRUE WHERE id = $1', [A.camp]);
    await mkBundle({ sheet: A.sheet, tab: A.tab }, ['XL']);
    const cur = await A.wo(); const p = JSON.parse(cur.product_options_json);
    const o = p[0].options[1];
    p[0].options[1] = { ...o, prev_label: o.label, label: '엑스라지', option_1: { ...o.option_1, value: '엑스라지' } };
    const shared = await recordLocks(async () => {
      const r = await A.putSource(H.tierEdit({ ...cur, product_options_json: JSON.stringify(p) }, () => {}), { structure: 1, rename: 1 });
      assert.equal(r.status, 200, JSON.stringify(r.body));
    });
    for (const t of shared) checkRules('공유 저장', t.order);
    const sx = shared.find(t => t.order.includes('bundle'));
    assert.ok(sx, '공유 저장: 묶음 잠금 트랜잭션 없음 — ' + JSON.stringify(shared.map(t => t.order)));
    assert.equal(sx.order.filter(k => k === 'campaign' || k === 'bundle')[0], 'campaign', '공유 저장: ' + sx.order.join(' → '));

    const m = await mkCamp([{ key: '옛고등어', status: 'closed' }, '고등어']);
    await mkBundle(m, ['옛고등어']);
    await lockOrderIs('선택지 합치기', async () => H.call('POST', `/api/campaign/admin/${m.id}/options/merge`, { pairs: [{ from: '옛고등어', to: '고등어' }], confirm: true }, auth), ['campaign', 'bundle']);

    const t = await mkCamp(FISH);
    await mkBundle(t, 'all'); await mkRow(t, 1, { option: '고등어' }); await state(t, 1);
    const moved = t.tab + '_new';
    await lockOrderIs('탭 이름 바꾸기', async () => require('../src/services/tabRename.service').renameTabState(pool, { sheetId: t.sheet, oldTabName: t.tab, newTabName: moved, tabGid: '' }),
      ['campaign', 'participant', 'item', 'bundle', 'assign']);
    assert.equal((await q('SELECT COUNT(*)::int AS n FROM photo_bundles WHERE tab_name = $1', [moved])).rows[0].n, 1, '묶음이 새 이름으로');

    await lockOrderIs('작업 삭제', async () => {
      const out = await require('../src/services/workTabDelete.service').deleteTask({ sheetId: t.sheet, tabName: moved, confirm: true, pool, notifyIntranet: false, by: '시험' });
      assert.equal(out.ok, true, JSON.stringify(out));
    }, ['campaign', 'item', 'bundle', 'participant', 'assign']);
    assert.equal((await q('SELECT COUNT(*)::int AS n FROM photo_bundles WHERE tab_name = $1', [moved])).rows[0].n, 0);
  });

  /* ── 31) 옵션별 모자람 ──────────────────────────────────────── */
  await ok('[31] ★ 「전체」 1개 + A·B 구매자 한 명씩 — 앞 사람은 short 0, 뒤 사람 옵션은 short 1 · 작업표 부족 1', async () => {
    const c = await mkCamp(FISH);
    await mkBundle(c, 'all');
    await mkRow(c, 1, { option: '고등어' }); await mkRow(c, 2, { option: '갈치' });
    const o = await svc.overview(pool, await camp(c));
    assert.deepEqual(o.byOption, [{ key: '고등어', waiting: 1, free: 1, short: 0 }, { key: '갈치', waiting: 1, free: 1, short: 1 }]);
    assert.equal(o.unknownShort, 0);
    assert.equal((await svc.tabStatus(pool, c.sheet, c.tab)).counts.shortage, 1);
  });

  await ok('[32] 확정 묶음이 남아도 사진 사용이 꺼져 있으면 둘 다 0 · 기한 지난 줄은 short 에 안 든다', async () => {
    const off = await mkCamp(FISH, { photoUse: false });
    await mkBundle(off, ['고등어']);
    await mkRow(off, 1, { option: '갈치' });
    const o = await svc.overview(pool, await camp(off));
    assert.deepEqual(o.byOption, [{ key: '고등어', waiting: 0, free: 1, short: 0 }, { key: '갈치', waiting: 0, free: 0, short: 0 }]);
    assert.equal(o.unknownShort, 0);
    assert.equal((await svc.tabStatus(pool, off.sheet, off.tab)).counts.shortage, 0);
    const c = await mkCamp(FISH);
    await mkRow(c, 1, { option: '갈치', ago: 10 * 86400000 }); await mkRow(c, 2, { option: '', ago: 10 * 86400000 });
    const x = await svc.overview(pool, await camp(c));
    assert.deepEqual([x.byOption[1].waiting, x.byOption[1].short, x.unknownShort], [0, 0, 0]);
    const ts = await svc.tabStatus(pool, c.sheet, c.tab);
    assert.deepEqual([ts.counts.shortage, ts.counts.unassigned], [0, 2]);
  });

  await ok('[33] 무작위 60판 — sum(short) + unknownShort = 작업표 부족 · 실제 배분이 주는 줄 = 모자라지 않다고 센 줄', async () => {
    const NAMES = ['가', '나', '다'];
    let shortSeen = 0, servedSeen = 0, unknownSeen = 0;
    for (let k = 0; k < 60; k++) {
      const keys = NAMES.slice(0, 2 + rand(2));
      const c = await mkCamp(keys.map((key, i) => ({ key, status: i && !rand(4) ? 'closed' : 'active' })));
      for (let i = 0; i < rand(6); i++) {
        await mkBundle(c, pick([null, 'all', 'all', [pick(keys)], [pick(keys)], [keys[0], pick(keys)], ['사라짐']]), { status: pick(['confirmed', 'confirmed', 'confirmed', 'proposed']), n: pick([1, 1, 1, 0]) });
      }
      const want = new Map();
      for (let r = 1; r <= 1 + rand(8); r++) {
        const option = pick([...keys, ...keys, '모름', '']);
        await mkRow(c, r, { option, ago: pick([100000 - r * 1000, 100000 - r * 1000, 100000 - r * 1000, 10 * 86400000]) });
        want.set(r, keys.includes(option) ? option : null);
      }
      if (!rand(3)) await state(c, 1);
      svc._resetCaches();
      const o = await svc.overview(pool, await camp(c));
      const ts = await svc.tabStatus(pool, c.sheet, c.tab);
      const total = o.byOption.reduce((n, b) => n + b.short, 0) + o.unknownShort;
      assert.equal(total, ts.counts.shortage, `판 ${k} ${JSON.stringify(o.byOption)} 모름 ${o.unknownShort}`);
      const held = new Set((await q('SELECT row_index FROM photo_assignments WHERE sheet_id=$1 AND tab_name=$2 AND released_at IS NULL', [c.sheet, c.tab])).rows.map(r => Number(r.row_index)));
      const served = (await dryRun(c)).map(x => x[0]).filter(row => !held.has(row));
      for (const b of o.byOption) assert.equal(served.filter(row => want.get(row) === b.key).length, b.waiting - b.short, `판 ${k} 옵션 ${b.key}`);
      assert.equal(served.filter(row => want.get(row) === null).length, o.unknownOption - o.unknownShort, `판 ${k} 모름`);
      for (const [row, v] of Object.entries(ts.rows)) {
        if (v.state !== 'waiting') continue;
        assert.equal(await svc.isWaitingForPhotos(pool, T(c, Number(row))), !served.includes(Number(row)), `판 ${k} 줄 ${row}`);
      }
      shortSeen += total; servedSeen += served.length; unknownSeen += o.unknownShort;
    }
    assert.ok(shortSeen > 40 && servedSeen > 20 && unknownSeen > 5,`시험이 비어 있지 않다 short=${shortSeen} served=${servedSeen} unknown=${unknownSeen}`);
  });

  /* ── 34~36) 범위 고르기와 이름 바꾸기 사이 ──────────────────── */
  const bundlesOf = async c => (await q('SELECT id, status, option_scope, option_keys FROM photo_bundles WHERE tab_name=$1 ORDER BY id', [c.tab])).rows;
  await ok('[34] ★ 창을 읽은 뒤 이름이 바뀌면(맞바꾸기 포함) 범위 고르기는 version_conflict · 아무 줄도 안 바뀐다', async () => {
    for (const pairs of [[['고등어', '자반고등어']], [['고등어', '갈치'], ['갈치', '고등어']]]) {
      const c = await mkCamp(FISH);
      await mkBundle(c, ['고등어']);
      const target = await mkBundle(c, null, { status: 'proposed' });
      const version = await verOf(c);
      await windowSave(c, pairs);
      const before = await bundlesOf(c);
      await rejects(svc.setScope(pool, await camp(c), { bundleIds: [target.id], scope: { keys: ['고등어'] }, version }, '직원'), 'version_conflict');
      assert.deepEqual(await bundlesOf(c), before);
    }
  });

  await ok('[35] ★ 번호 없는 범위 고르기 = 400 version_required · 아무것도 안 적는다', async () => {
    const c = await mkCamp(FISH);
    const b = await mkBundle(c, null, { status: 'proposed' });
    const before = await bundlesOf(c);
    for (const version of [undefined, null, '']) {
      const e = await rejects(svc.setScope(pool, await camp(c), { bundleIds: [b.id], scope: { all: true }, version }, '직원'), 'version_required');
      assert.deepEqual([e.status, e.message], [400, '화면을 새로고침한 뒤 다시 골라 주세요.']);
    }
    svc._resetCaches();
    const r = await H.call('POST', '/api/trackb/photos/scope', { campaignId: c.id, bundleIds: [b.id], scope: { all: true } }, auth);
    assert.deepEqual([r.status, r.body.code], [400, 'version_required']);
    assert.deepEqual(await bundlesOf(c), before);
    assert.equal((await q('SELECT COUNT(*)::int AS n FROM photo_tab_versions WHERE tab_name=$1', [c.tab])).rows[0].n, 0);
  });

  await ok('[36] ★ 새 묶음으로 뺀 뒤 맞바꾸면 새 묶음도 이름을 따라간다', async () => {
    const c = await mkCamp(FISH);
    const a = await mkBundle(c, ['고등어'], { n: 2 });
    const s = await svc.movePhotos(pool, await camp(c), { itemIds: [a.items[0]], toBundleId: 'new' }, '직원');
    await windowSave(c, [['고등어', '갈치'], ['갈치', '고등어']]);
    assert.deepEqual([(await scopeOf(a.id)).option_keys, (await scopeOf(s.bundleId)).option_keys], [['갈치'], ['갈치']]);
  });

  /* ── 37~41) 이름이 바뀌면 열려 있던 사진 창은 언제나 옛것이다 ─────
     범위 없는 묶음뿐이라 이름 바꾸기가 묶음을 하나도 안 고쳐도, 번호는 올라가야 한다. */
  const staleSaveRejected = async (c, bundleId, version, keys, rows) => {
    await rejects(svc.setScope(pool, await camp(c), { bundleIds: [bundleId], scope: { keys }, version }, '직원'), 'version_conflict');
    assert.deepEqual(await scopeOf(bundleId), { status: 'confirmed', option_scope: null, option_keys: null }, '범위가 적히지 않는다');
    for (const row of rows) { await state(c, row); assert.equal(await got(c, row), null, `줄 ${row} 은 사진을 받지 않는다`); }
  };
  const rowsOfVersion = async c => (await q('SELECT version FROM photo_tab_versions WHERE tab_name=$1', [c.tab])).rows.map(r => Number(r.version));

  await ok('[37] ★ 범위 없는 묶음뿐일 때 두 이름을 맞바꾸면 옛 창의 저장은 version_conflict · 아무도 사진을 받지 않는다', async () => {
    const c = await mkCamp(FISH);
    const b = await mkBundle(c, null);
    await mkRow(c, 1, { option: '고등어' }); await mkRow(c, 2, { option: '갈치' });
    const version = await verOf(c);
    await windowSave(c, [['고등어', '갈치'], ['갈치', '고등어']]);
    await staleSaveRejected(c, b.id, version, ['고등어'], [1, 2]);
  });

  await ok('[38] ★ 선택지 합치기 뒤에도 옛 창의 저장은 version_conflict', async () => {
    const c = await mkCamp([{ key: '옛고등어', status: 'closed' }, '고등어', '갈치']);
    const b = await mkBundle(c, null);
    await mkRow(c, 1, { option: '옛고등어' }); await mkRow(c, 2, { option: '고등어' });
    const version = await verOf(c);
    const r = await H.call('POST', `/api/campaign/admin/${c.id}/options/merge`, { pairs: [{ from: '옛고등어', to: '고등어' }], confirm: true }, auth);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await staleSaveRejected(c, b.id, version, ['고등어'], [1, 2]);
  });

  await ok('[39] ★ 인트라넷 원본 수정(공유 저장)으로 맞바꿔도 옛 창의 저장은 version_conflict', async () => {
    const A = await H.setup('po_stale', [{ name: '티셔츠', url: 'https://www.coupang.com/vp/products/703', option_schema_version: 2, product_mode: 'opt', base: { pay: 0, count: 0, daily: 0, review_type_mix: [] },
      options: ['블루', 'XL'].map(v => ({ option_1: { name: '', value: v }, label: v, url: '', pay: 10000, count: 2, daily: 1, review_type_mix: [] })) }]);
    const c = { id: A.camp, sheet: A.sheet, tab: A.tab };
    await q('UPDATE recruit_campaigns SET photo_use = TRUE WHERE id = $1', [c.id]);
    const b = await mkBundle(c, null);
    await mkRow(c, 1, { option: '블루' }); await mkRow(c, 3, { option: 'XL' });
    const version = await verOf(c);
    const rename = async (from, to) => {
      const cur = await A.wo(); const p = JSON.parse(cur.product_options_json);
      p[0].options = p[0].options.map(({ prev_label, ...o }) => (o.label === from ? { ...o, prev_label: from, label: to, option_1: { ...o.option_1, value: to } } : o));
      const r = await A.putSource(H.tierEdit({ ...cur, product_options_json: JSON.stringify(p) }, () => {}), { structure: 1, rename: 1 });
      assert.equal(r.status, 200, JSON.stringify(r.body));
    };
    // 공유 저장은 한 번에 맞바꾸기를 안 받는다 — 안내대로 겹치지 않는 이름을 거쳐 세 번
    await rename('블루', '청색'); await rename('XL', '블루'); await rename('청색', 'XL');
    assert.deepEqual((await A.opts()).map(x => x.opt_key), ['XL', '블루'], '실제로 맞바뀌었다');
    await staleSaveRejected(c, b.id, version, ['블루'], [1, 3]);
  });

  await ok('[40] 이름을 안 바꾸는 공고 저장은 번호를 올리지 않는다(열려 있던 창의 저장 그대로 됨)', async () => {
    const c = await mkCamp(FISH);
    const b = await mkBundle(c, null);
    const version = await verOf(c);
    await windowSave(c, []);
    assert.deepEqual(await rowsOfVersion(c), []);
    assert.equal((await svc.setScope(pool, await camp(c), { bundleIds: [b.id], scope: { all: true }, version }, '직원')).updated, 1);
  });

  await ok('[41] 번호 표(255)가 없어도 이름 바꾸기·합치기는 그대로 되고 범위도 따라간다', async () => {
    const c = await mkCamp(FISH), m = await mkCamp([{ key: '옛고등어', status: 'closed' }, '고등어']);
    const b = await mkBundle(c, ['고등어']), mb = await mkBundle(m, ['옛고등어']);
    const os = await mkRow(c, 1, { option: '고등어' });
    await q('DROP TABLE photo_tab_versions');
    try {
      const body = await windowSave(c, [['고등어', '자반고등어']]);
      assert.ok(!body.optionsWarning, String(body.optionsWarning));
      assert.deepEqual(await optKeys(c), ['자반고등어', '갈치']);
      assert.deepEqual([await recOf(c, os), (await scopeOf(b.id)).option_keys], ['자반고등어', ['자반고등어']]);
      const r = await H.call('POST', `/api/campaign/admin/${m.id}/options/merge`, { pairs: [{ from: '옛고등어', to: '고등어' }], confirm: true }, auth);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual([await optKeys(m), (await scopeOf(mb.id)).option_keys], [['고등어'], ['고등어']]);
    } finally {
      const create = /CREATE TABLE IF NOT EXISTS photo_tab_versions[\s\S]*?\);/.exec(S('migrations/255_photo_intranet_entry.sql').replace(/--.*$/gm, ''));
      await q(create[0]);
    }
  });

  /* ── 28) 새 칸·표가 없는 DB (마지막 — 지운다) ──────────────── */
  await ok('[28] 새 표·칸이 없으면: 옵션 하나 공고는 종전대로 · 옵션 여러 개는 종전처럼 거절·꺼짐 · 이름 바꾸기는 그대로 됨', async () => {
    await q('DROP TABLE photo_order_options');
    await q('ALTER TABLE photo_bundles DROP COLUMN option_scope, DROP COLUMN option_keys');
    svc._resetCaches();
    const one = await mkCamp(['고등어']);
    const b = await mkBundle(one, null, { status: 'proposed' });
    await mkRow(one, 1, { option: '고등어' }); await mkRow(one, 2, { option: '고등어' });
    assert.equal((await svc.confirmBundles(pool, await camp(one), { all: true }, '직원')).assigned, 1);
    assert.equal(await got(one, 1), b.id);
    assert.equal((await state(one, 2)).state, 'waiting');
    assert.equal(await svc.isWaitingForPhotos(pool, T(one, 2)), true);
    assert.ok(!/option_scope|photo_order_options/.test(await svc.reminderExcludeSql(pool)));
    assert.deepEqual(Object.keys(await svc.overview(pool, await camp(one))), ['settings', 'limit', 'version', 'bundles', 'unclassified', 'grouping', 'counts']);
    assert.equal((await svc.tabStatus(pool, one.sheet, one.tab)).counts.shortage, 1);
    const multi = await mkCamp(FISH);
    assert.equal(svc.eligibility(await camp(multi)).code, 'multi_option');
    await mkRow(multi, 1, { option: '고등어' });
    assert.equal((await state(multi, 1)).state, 'off');
    await windowSave(multi, [['고등어', '자반고등어']]);
    assert.deepEqual(await optKeys(multi), ['자반고등어', '갈치']);
  });

  console.log(`\nphotoBundleOptions: ${passed} passed${failed ? `, ${failed} failed` : ''}`);
  await H.close();
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('\n❌ 실패:', e); process.exit(1); });
