/**
 * photoBundleTextFallback.test.js — 포토사진 분배 후속(결정 511): 첨부기한 3·5·7일 · 기한 초과 = 텍스트 자율리뷰 자동 전환
 * 실행: node tests/photoBundleTextFallback.test.js — 외부 호출 0(PGlite). RED→GREEN 용.
 */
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
  const ctx = { window: win, document: { getElementById: id => els[id] || null, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], createElement: fakeEl, head: { appendChild() {} }, body: { appendChild() {} } },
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


const FE = p => fs.readFileSync(path.join(FRONT, p), 'utf8');

(async () => {
  console.log('\n▶ 포토사진 분배 — 첨부기한 3·5·7일 · 기한 초과 = 텍스트 자율리뷰 자동 전환 (결정 511 후속)\n');

  /* ── A) 화면(공고 설정 줄) ── */
  console.log('A) 공고 설정 줄');
  const RM = FE('js/recruit-modal.js'), PB = FE('js/photo-bundles.js');
  const waitSeg = RM.slice(RM.indexOf('업체제공 이미지 첨부기한</span>'), RM.indexOf('id="rf_classify_candidates"'));
  const vals = [...waitSeg.matchAll(/data-photo-wait="(\d+)"/g)].map(m => Number(m[1]));
  t('★ 첨부기한 버튼은 3·5·7 세 개뿐', JSON.stringify(vals) === '[3,5,7]');
  t('처음 값 3일(숨은 칸 value=3)', /id="rf_photo_wait" type="hidden" value="3"/.test(waitSeg));
  t('★ 설명 문구 1 — 정확히 일치', waitSeg.includes('리뷰어에게 분배할 이미지가 모자랄 때, 업체가 보내줄 기한이에요.'));
  t('★ 설명 문구 2 — 정확히 일치', waitSeg.includes('설정기간 초과시, 텍스트 자율리뷰 작성가능으로 자동적용 됩니다.'));
  t('★ 「이 줄은 이렇게 움직여요」는 화면 어디에도 없다(frontend 전체)', (() => {
    const hits = require('child_process').execSync(`grep -rl "이 줄은 이렇게 움직여요" "${FRONT}" || true`).toString().trim();
    return hits === '';
  })());
  t('기존 네모 버튼(square-toggle) 관용 그대로', /id="rf_photo_wait_toggle" class="square-toggle"/.test(waitSeg));
  {
    const withRow = w => { for (const id of ['rf_photo_rows', 'rf_photo_sum', 'rf_photo_hint', 'rf_photo_open', 'rf_photo_use', 'rf_photo_wait', 'rf_photo_wait_tag']) { w.els[id] = Object.assign(fakeEl(), { style: {}, hidden: false }); } return w; };
    const near = {}; for (const v of [0, 1, 2, 3, 4, 5, 6, 7, 9]) {
      const w = withRow(loadFront('photo-bundles.js', async () => jsonResp(200, { supported: true, counts: {} })));
      await w.win.PhotoBundles.mountRow({ photo_use: true, photo_wait_days: v }, 'c1');
      near[v] = w.win.PhotoBundles._state().row.wait;
    }
    t('★ 저장돼 있던 3·5·7 밖 값은 화면에서 가장 가까운 선택지로(동률은 긴 쪽) — 0·1·2→3 · 4→5 · 6→7 · 9→7', JSON.stringify(near) === JSON.stringify({ 0: 3, 1: 3, 2: 3, 3: 3, 4: 5, 5: 5, 6: 7, 7: 7, 9: 7 }));
    const w2 = withRow(loadFront('photo-bundles.js', async () => jsonResp(200, { ok: true, supported: true, counts: {} })));
    await w2.win.PhotoBundles.mountRow({ photo_use: true, photo_wait_days: 4 }, 'c1');
    const r2 = w2.win.PhotoBundles._state().row;
    t('★ 화면만 가까운 값을 보일 뿐 저장된 값을 몰래 바꾸지 않는다(열기만 하고 저장하면 기한을 보내지 않는다)', r2.wait === 5 && r2.loaded.wait === 5 && /저장된 값은 4일/.test(w2.els.rf_photo_wait_tag.textContent));
  }

  /* ── B) 판정 한 곳(resolveReviewType) ── */
  console.log('B) 리뷰 종류 판정 단일 출처');
  const { resolveReviewType } = require('../src/utils/reviewType');
  const { requiredSlotKeys, effectiveCaptureSlots } = require('../src/utils/captureSlots');
  const base = [{}, { campaignType: 'photo' }, { tabReviewType: 'photo' }, { rowOption: '포토리뷰', campaignType: 'photo' }, { campaignType: 'mixed', rowOption: '포토리뷰' }];
  t('★ 신호가 없거나 false 면 종전과 같다(전 조합)', base.every(b => resolveReviewType(b) === resolveReviewType({ ...b, photoFallback: false })));
  t('★ 포토 줄 + 기한 초과 = text', base.slice(1).every(b => resolveReviewType({ ...b, photoFallback: true }) === 'text'));
  t('행이 구매확정·별점·텍스트이면 신호가 있어도 그 종류 그대로', resolveReviewType({ rowOption: '구매확정', campaignType: 'photo', photoFallback: true }) === 'confirm'
    && resolveReviewType({ rowOption: '별점', campaignType: 'photo', photoFallback: true }) === 'star' && resolveReviewType({ rowOption: '텍스트', campaignType: 'photo', photoFallback: true }) === 'text');
  t('전환된 줄의 캡처 칸·필수 칸은 텍스트 리뷰와 같다(금액·칸 수 불변)', (() => {
    const slots = ['review'];
    const a = JSON.stringify(effectiveCaptureSlots(null, null, resolveReviewType({ campaignType: 'photo', photoFallback: true }), false));
    const b = JSON.stringify(effectiveCaptureSlots(null, null, 'text', false));
    const c = JSON.stringify(effectiveCaptureSlots(null, null, 'photo', false));
    return a === b && b === c && JSON.stringify(requiredSlotKeys(null, null, 'text', false)) === JSON.stringify(requiredSlotKeys(null, null, 'photo', false));
  })());

  /* ── C) 서버: 첨부기한 값 ── */
  const db = await openDb();
  const pool = poolOf(db);
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  const svc = require('../src/services/photoBundle.service');
  const q = (s, p) => pool.query(s, p);
  const T = r => ({ sheetId: SHEET, tabName: TAB, rowIndex: r });
  console.log('C) 서버 첨부기한');
  t('★ 3·5·7 만 받는다 — 0·1·2·4·6·8·-1·글자는 거절(가까운 값으로 접지 않음)', [3, 5, 7, '3', '5', '7'].every(v => svc.normalizeWaitDays(v).value === Number(v))
    && [0, 1, 2, 4, 6, 8, -1, 'abc', 3.5].every(v => !!svc.normalizeWaitDays(v).error));
  t('값이 없으면 바꾸지 않음(value null) · 기본 3 · 선택지 목록', svc.normalizeWaitDays(undefined).value === null && svc.DEFAULT_WAIT_DAYS === 3 && JSON.stringify(svc.WAIT_CHOICES) === '[3,5,7]');
  t('거절 문구가 3·5·7 을 말한다', /3일.*5일.*7일/.test(svc.normalizeWaitDays(4).error));
  async function mkCampaign({ waitDays = 3, photoUse = true, reviewType = 'photo' } = {}) {
    await q(`DELETE FROM recruit_campaigns WHERE id = $1`, [CAMP]); await q(`DELETE FROM tab_configs WHERE sheet_id = $1 AND tab_name = $2`, [SHEET, TAB]);
    await q(`INSERT INTO recruit_campaigns (id, title, linked_sheet_id, linked_tab_name, review_type, status, photo_use, photo_wait_days, work_kind, channel)
             VALUES ($1, $1, $2, $3, $4, 'active', $5, $6, '', '네이버')`, [CAMP, SHEET, TAB, reviewType, photoUse, waitDays]);
    svc._resetCaches();
  }
  async function mkOrderRow(row, { writtenAgoMs = 0, option = '' } = {}) {
    const os = (await q(`INSERT INTO order_submissions (sheet_id, tab_name, mirror_status, sheet_row, sheet_written_at, submitted_at)
                         VALUES ($1, $2, 'written', $3, NOW() - ($4 || ' milliseconds')::interval, NOW() - ($4 || ' milliseconds')::interval) RETURNING id::text AS id`, [SHEET, TAB, row, String(writtenAgoMs)])).rows[0].id;
    await q(`INSERT INTO reviewer_participations (campaign_participant_id, assignment_key, ownership_status, ownership_source, sheet_id, tab_name, row_index, order_submission_id, review_obligation_status, lifecycle_status)
             VALUES (gen_random_uuid(), $1, 'confirmed', 'test', $2, $3, $4, $5::uuid, 'pending', 'active')`, ['ak' + row + os, SHEET, TAB, row, os]);
    await q(`INSERT INTO review_index (reviewer_name, sheet_id, tab_name, row_index, is_submitted, row_json) VALUES ('가짜', $1, $2, $3, FALSE, $4::jsonb)`, [SHEET, TAB, row, JSON.stringify(option ? { '리뷰옵션': option } : {})]);
    return os;
  }
  let fileSeq = 0;
  async function mkBundle(n = 1) {
    const b = Number((await q(`INSERT INTO photo_bundles (sheet_id, tab_name, status, source) VALUES ($1, $2, 'confirmed', 'ai') RETURNING id`, [SHEET, TAB])).rows[0].id);
    for (let i = 0; i < n; i++) {
      const fid = 'tf_' + (++fileSeq) + '_aaaaaaaaaaaaaaaaaaaa';
      await q(`INSERT INTO photo_review_files (file_id, source, mime_type) VALUES ($1, 'test', 'image/jpeg')`, [fid]);
      await q(`INSERT INTO photo_items (file_id, sheet_id, tab_name, bundle_id) VALUES ($1, $2, $3, $4)`, [fid, SHEET, TAB, b]);
    }
    return b;
  }
  const reset = async () => { for (const tb of ['photo_assignments', 'photo_row_states', 'photo_items', 'photo_bundles', 'photo_batches', 'reviewer_participations', 'review_index', 'order_submissions']) await q(`DELETE FROM ${tb}`); svc._resetCaches(); };
  const DAY = 86400000;

  await q(`INSERT INTO recruit_campaigns (id, title, status) VALUES ('c_def', 'c_def', 'active')`);
  t('★ 새 공고의 첨부기한 칸 기본값 = 3(마이그레이션)', (await q(`SELECT photo_wait_days FROM recruit_campaigns WHERE id = 'c_def'`)).rows[0].photo_wait_days === 3);
  await mkCampaign();
  {
    let err = null; try { await svc.saveSettings(pool, await svc.campaignForTab(pool, SHEET, TAB, { fresh: true }), { waitDays: 4 }); } catch (e) { err = e; }
    t('★ 저장 시 4일은 400(bad_wait_days) — 가까운 값으로 접지 않는다', err && err.status === 400 && err.code === 'bad_wait_days'
      && (await q(`SELECT photo_wait_days FROM recruit_campaigns WHERE id = $1`, [CAMP])).rows[0].photo_wait_days === 3);
    await svc.saveSettings(pool, await svc.campaignForTab(pool, SHEET, TAB, { fresh: true }), { waitDays: 5 });
    t('5일 저장 정상', (await q(`SELECT photo_wait_days FROM recruit_campaigns WHERE id = $1`, [CAMP])).rows[0].photo_wait_days === 5);
  }

  /* ── D) 기한 초과 = 텍스트 ── */
  console.log('D) 기한 전·배정됨 = 포토 · 기한 초과 = 텍스트');
  await reset(); await mkCampaign({ waitDays: 3 });
  await mkOrderRow(5, { writtenAgoMs: 4 * DAY });     // 기한(3일) 지남
  await mkOrderRow(6, { writtenAgoMs: 1 * DAY });     // 기다리는 중
  await mkOrderRow(7, { writtenAgoMs: 4 * DAY, option: '구매확정' });   // 다른 종류
  const s5 = await svc.rowState(pool, T(5)), s6 = await svc.rowState(pool, T(6));
  t('기한 지난 줄 = expired + 종류 text', s5.state === 'expired' && s5.reviewType === 'text' && s5.textFallback === true);
  t('기다리는 줄 = waiting · 전환 아님(신호 없음)', s6.state === 'waiting' && !s6.reviewType && !s6.textFallback);
  const keys = await svc.textFallbackKeys(pool, [T(5), T(6), T(7), T(99)]);
  t('★ 일괄 조회: 기한 지난 줄만 전환(5) · 기다림(6)·다른 종류(7)·없는 줄(99)은 아님', keys.has('sheet-photo-fix|12월 포토 수정|5') && keys.size === 1);
  t('한 줄 조회 isTextFallback', (await svc.isTextFallback(pool, T(5))) === true && (await svc.isTextFallback(pool, T(6))) === false);
  t('★ 판정 한 곳을 태운 결과 = text / 기다림 = photo', resolveReviewType({ campaignType: 'photo', photoFallback: await svc.isTextFallback(pool, T(5)) }) === 'text'
    && resolveReviewType({ campaignType: 'photo', photoFallback: await svc.isTextFallback(pool, T(6)) }) === 'photo');
  // 낸 뒤에도 같은 답(AI 검수는 제출 뒤에 돈다)
  await q(`UPDATE review_index SET is_submitted = TRUE WHERE row_index = 5`); await q(`UPDATE reviewer_participations SET review_obligation_status = 'fulfilled' WHERE row_index = 5`);
  t('★ 리뷰를 낸 뒤에도 같은 답(전환 유지) — 제출 완료·검수가 제출 뒤에 돌아도 갈리지 않는다', (await svc.isTextFallback(pool, T(5))) === true);
  await q(`UPDATE review_index SET is_submitted = FALSE WHERE row_index = 5`); await q(`UPDATE reviewer_participations SET review_obligation_status = 'pending' WHERE row_index = 5`);
  // 늦게 확정된 묶음
  await mkBundle(2);
  const late = await svc.rowState(pool, T(5));
  t('★ 기한 초과 뒤 사진이 늦게 확정돼도 그 줄은 텍스트 그대로(배정하지 않음 — 리뷰어가 막 열어도)', late.state === 'expired' && (await q(`SELECT COUNT(*)::int n FROM photo_assignments WHERE row_index = 5`)).rows[0].n === 0);
  t('(대조) 기다리는 줄은 그 묶음을 받는다', (await svc.rowState(pool, T(6))).state === 'assigned');
  t('★ 배정된 줄은 기한이 지나도 포토 그대로(전환 아님)', (await svc.isTextFallback(pool, T(6))) === false);
  await q(`UPDATE photo_row_states SET deadline_at = NOW() - INTERVAL '1 day' WHERE row_index = 6`);
  t('★ 받은 사진이 있는 줄은 나중에 기한이 지나도 텍스트로 바뀌지 않는다', (await svc.isTextFallback(pool, T(6))) === false && (await svc.rowState(pool, T(6))).state === 'assigned');
  const ts = await svc.tabStatus(pool, SHEET, TAB);
  t('직원 작업표: 기한 지난 줄 상태에 종류 text', ts.rows[5] && ts.rows[5].state === 'expired' && ts.rows[5].reviewType === 'text');
  // 사진 기능 꺼짐/공고 사용 꺼짐 → 전환 없음
  await q(`UPDATE recruit_campaigns SET photo_use = FALSE WHERE id = $1`, [CAMP]); svc._resetCaches();
  t('★ 업체제공 이미지 「안 함」 공고는 전환 없음', (await svc.isTextFallback(pool, T(5))) === false);
  // 조회 실패 = 전환 안 함
  t('★ 조회 실패는 전환 안 함(fail-open) — 이상한 입력·빈 목록', (await svc.textFallbackKeys({ query: async () => { throw new Error('boom'); } }, [T(5)])).size === 0 && (await svc.textFallbackKeys(pool, [])).size === 0);

  /* ── E) 소비처 배선 ── */
  console.log('E) 소비처가 같은 신호를 쓴다');
  const INSP = fs.readFileSync(path.join(SERVER, 'src/services/reviewInspect.service.js'), 'utf8');
  const SUBM = fs.readFileSync(path.join(SERVER, 'src/routes/submit.routes.js'), 'utf8');
  const SRCH = fs.readFileSync(path.join(SERVER, 'src/services/search.service.js'), 'utf8');
  t('AI 검수: 행 판정에 같은 신호', /resolveReviewType\(\{ rowOption: _rowType, campaignType: exp\.reviewType, photoFallback:/.test(INSP));
  t('제출 완료 판정: 같은 신호', /photoFallback/.test(SUBM.slice(SUBM.indexOf('let _photoFb = false;'), SUBM.indexOf('const required = requiredSlotKeys') + 80)));
  t('리뷰어 검색 결과(행 종류): 같은 신호 2곳', (SRCH.match(/textFallbackKeys/g) || []).length >= 2);
  t('판정 사본이 없다 — 「photo→text」 치환은 resolveReviewType 한 곳(소비처에 직접 text 대입 없음)', !/photoFallback\s*\?\s*'text'/.test(INSP + SUBM + SRCH));

  /* ── F) 리뷰어 카드 ── */
  console.log('F) 리뷰어 화면 안내');
  {
    const w = loadFront('photo-dist-reviewer.js', async () => jsonResp(200, { ok: true, state: 'expired', waitDays: 3, reviewType: 'text', textFallback: true }));
    await w.win.PhotoDist.load([{ sheetId: 's', tabName: 't', rowIndex: 5 }]); await tick(); await tick();
    const html = w.els.photoDistHost.innerHTML;
    t('★ 기한 지남 카드 = 텍스트 리뷰 안내', /텍스트 리뷰/.test(html) && /업체 사진이 오지 않아/.test(html) && !/직접 찍은 사진/.test(html) && !/포토 리뷰를 작성/.test(html));
    t('기한 지남은 제출 버튼을 잠그지 않는다', w.els.btnSubmit.disabled === false);
  }

  t('★ 리뷰어 카드·직원 화면·서버 안내 어디에도 옛 문구(직접 찍은 사진 · 사진 미배정)가 남지 않았다', ['js/photo-dist-reviewer.js', 'js/photo-bundles.js'].every(f => !/직접 찍은|사진 미배정/.test(FE(f)))
    && !/직접 찍은|사진 미배정/.test(fs.readFileSync(path.join(SERVER, 'src/services/photoBundle.service.js'), 'utf8')) && !/사진 미배정/.test(FE('workdesk.html')));
  console.log(`\n✅ photoBundleTextFallback — ${pass} 케이스 통과`);
  process.exit(0);
})().catch(e => { console.error('FAIL', e); process.exit(1); });
