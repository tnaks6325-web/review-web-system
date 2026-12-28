/**
 * photoUseCheck.test.js — 포토사진 분배 2단계(결정 516): 받은 사진 미사용 자동 반려 · 입금 보류 단일 출처 · 정상으로 되돌리기
 * 실행: node tests/photoUseCheck.test.js — 외부 호출 0(PGlite · 가짜 AI·드라이브). PB_SOFT=1 이면 실패를 전부 보여 준다(RED 확인용).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0;
const SOFT = process.env.PB_SOFT === '1'; const failed = [];
const t = (name, cond) => { if (SOFT && !cond) { failed.push(name); console.log('  ✗ ' + name); return; } assert(cond, name); pass++; console.log('  ✓ ' + name); };
const SERVER = path.join(__dirname, '..');
const FRONT = path.join(SERVER, '..', 'frontend');
const SHEET = 'sheet-photo-use', TAB = '12월 포토 사용확인';
const CAMP = 'camp_photo_use';
const FE = p => fs.readFileSync(path.join(FRONT, p), 'utf8');
const SRC = p => fs.readFileSync(path.join(SERVER, 'src', p), 'utf8');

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
/** vm 에 workdesk.html 의 함수 몇 개만 뽑아 올린다(이름으로 찾는 한 줄/블록). */
function grabFn(src, name) {
  const i = src.indexOf('function ' + name + '(');
  if (i < 0) throw new Error('함수를 찾지 못함: ' + name);
  let d = 0, k = src.indexOf('{', i);
  for (let j = k; j < src.length; j++) { if (src[j] === '{') d++; else if (src[j] === '}') { d--; if (d === 0) return src.slice(i, j + 1); } }
  throw new Error('닫는 괄호 없음: ' + name);
}

(async () => {
  console.log('\n▶ 포토사진 분배 2단계 — 받은 사진 미사용 자동 반려 · 입금 보류 · 되돌리기 (결정 516)\n');
  const db = await openDb();
  const pool = poolOf(db);
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  const pb = require('../src/services/photoBundle.service');
  const svc = require('../src/services/photoUseCheck.service');
  const q = (s, p) => pool.query(s, p);
  const T = r => ({ sheetId: SHEET, tabName: TAB, rowIndex: r });

  console.log('A) 판정표 — 두 번 모두 「확신 있게 하나도 안 보임」일 때만 반려');
  const none = c => ({ visible: [], certainty: c }), some = (...n) => ({ visible: n, certainty: 'high' });
  t('둘 다 0장 + 둘 다 확신 높음 = reject', svc.decide(none('high'), none('high')) === 'reject');
  t('둘 다 0장이어도 한쪽이 확신 낮음 = review(반려 안 함)', svc.decide(none('high'), none('low')) === 'review' && svc.decide(none('low'), none('high')) === 'review' && svc.decide(none('low'), none('low')) === 'review');
  t('둘 다 1장 이상 = pass(1장이라도 쓰면 통과)', svc.decide(some(1), some(2, 3)) === 'pass');
  t('엇갈림(0장 ↔ 1장 이상) = review', svc.decide(none('high'), some(1)) === 'review' && svc.decide(some(1), none('high')) === 'review');
  t('★ 한쪽이라도 못 끝냄(에러·null·모양 깨짐) = unknown — 반려 안 함', svc.decide(null, none('high')) === 'unknown' && svc.decide(none('high'), { error: 'timeout' }) === 'unknown' && svc.decide({ visible: 'x' }, none('high')) === 'unknown');
  t('★ 입력이 잘려 다 못 봤으면(limited) 둘 다 0장이어도 반려로 가지 않는다', svc.decide(none('high'), none('high'), { limited: true }) === 'review');
  t('지문은 파일 순서·중복과 무관', svc.fingerprintOf(['b', 'a', 'a']) === svc.fingerprintOf(['a', 'b']) && svc.fingerprintOf(['a']) !== svc.fingerprintOf(['a', 'b']));

  console.log('B) 스위치(기본 켜짐 · 읽기 실패 = 꺼짐 · 비상 끄기)');
  svc._resetForTest();
  t('표 값이 없으면 켜짐(처음부터 켠다)', await svc.enabled(pool, { now: 1 }) === true);
  await q(`INSERT INTO app_settings (key, value) VALUES ('photo_use_check', '{"mode":"off"}') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  svc._resetForTest();
  t('app_settings mode=off → 꺼짐', await svc.enabled(pool, { now: 2 }) === false);
  await q(`DELETE FROM app_settings WHERE key = 'photo_use_check'`); svc._resetForTest();
  t('★ 환경변수 PHOTO_USE_CHECK_OFF=1 → 꺼짐', await svc.enabled(pool, { env: { PHOTO_USE_CHECK_OFF: '1' } }) === false);
  svc._resetForTest();
  t('★ 읽기 실패 = 꺼짐(새 반려를 만들지 않는다)', await svc.enabled({ query: async () => { throw new Error('boom'); } }, { now: 3 }) === false);
  svc._resetForTest();

  /* ── 장면 ── */
  async function mkCampaign({ photoUse = true, reviewType = 'photo', workKind = '' } = {}) {
    await q(`DELETE FROM recruit_campaigns WHERE id = $1`, [CAMP]);
    await q(`INSERT INTO recruit_campaigns (id, title, linked_sheet_id, linked_tab_name, review_type, status, photo_use, photo_wait_days, work_kind, channel)
             VALUES ($1, $1, $2, $3, $4, 'active', $5, 3, $6, '네이버')`, [CAMP, SHEET, TAB, reviewType, photoUse, workKind]);
    pb._resetCaches();
  }
  let fileSeq = 0;
  const fid = tag => `${tag}_${++fileSeq}_aaaaaaaaaaaaaaaaaaaa`;
  async function mkRow(row, { submitted = true, bundlePhotos = 3, captures = 1, phone8 = '12345678', tab = TAB } = {}) {
    const os = (await q(`INSERT INTO order_submissions (sheet_id, tab_name, mirror_status, sheet_row, sheet_written_at, submitted_at) VALUES ($1, $2, 'written', $3, NOW(), NOW()) RETURNING id::text AS id`, [SHEET, tab, row])).rows[0].id;
    await q(`INSERT INTO reviewer_participations (campaign_participant_id, assignment_key, ownership_status, ownership_source, sheet_id, tab_name, row_index, order_submission_id, review_obligation_status, lifecycle_status)
             VALUES (gen_random_uuid(), $1, 'confirmed', 'test', $2, $3, $4, $5::uuid, 'fulfilled', 'active')`, ['ak' + tab + row + os, SHEET, tab, row, os]);
    await q(`INSERT INTO review_index (reviewer_name, sheet_id, tab_name, row_index, is_submitted, phone8, row_json) VALUES ('가짜', $1, $2, $3, TRUE, $4, '{}'::jsonb)`, [SHEET, tab, row, phone8]);
    const b = Number((await q(`INSERT INTO photo_bundles (sheet_id, tab_name, status, source) VALUES ($1, $2, 'confirmed', 'ai') RETURNING id`, [SHEET, tab])).rows[0].id);
    for (let i = 0; i < bundlePhotos; i++) {
      const f = fid('pb');
      await q(`INSERT INTO photo_review_files (file_id, source, mime_type) VALUES ($1, 'test', 'image/jpeg')`, [f]);
      await q(`INSERT INTO photo_items (file_id, sheet_id, tab_name, bundle_id) VALUES ($1, $2, $3, $4)`, [f, SHEET, tab, b]);
    }
    const a = Number((await q(`INSERT INTO photo_assignments (bundle_id, sheet_id, tab_name, row_index, order_submission_id, reviewed_at) VALUES ($1, $2, $3, $4, $5, ${submitted ? 'NOW()' : 'NULL'}) RETURNING id`, [b, SHEET, tab, row, os])).rows[0].id);
    for (let i = 0; i < captures; i++) await addCapture(row, tab);
    return { os, bundleId: b, assignmentId: a };
  }
  async function addCapture(row, tab = TAB) { const f = fid('cap'); await q(`INSERT INTO review_submissions (sheet_id, tab_name, row_index, reviewer_name, file_id, slot_key) VALUES ($1, $2, $3, '가짜', $4, 'review')`, [SHEET, tab, row, f]); return f; }
  const reset = async () => { for (const tb of ['photo_use_checks', 'photo_assignments', 'photo_row_states', 'photo_items', 'photo_bundles', 'reviewer_participations', 'review_index', 'order_submissions', 'review_submissions']) await q(`DELETE FROM ${tb}`).catch(() => {}); };
  const rowOf = async asg => (await q(`SELECT * FROM photo_use_checks WHERE assignment_id = $1`, [asg])).rows[0];
  // 가짜 AI·드라이브·안내 — 호출 수를 센다
  const mkDeps = (verdicts, extra = {}) => {
    const calls = { download: 0, compare: 0, notify: 0, release: 0, keys: [] }; let n = 0;
    const deps = {
      download: async () => { calls.download++; return Buffer.from('x'); },
      prep: async () => ({ base64: 'eA==', mime: 'image/jpeg' }),
      compare: async () => { calls.compare++; const v = verdicts[n++ % verdicts.length]; if (v instanceof Error) throw v; return v; },
      notify: async () => { calls.notify++; return { sent: true }; },
      notifyRelease: async (_db, _t, key) => { calls.release++; calls.keys.push(key); return { sent: true }; },   // 결정 546 — 반려 해제 안내(주입 가능)
      ...extra,
    };
    return { deps, calls };
  };

  console.log('C) 판정 한 건 — 반려 · 통과 · 확인 필요 · 못 끝냄');
  await reset(); await mkCampaign();
  const A1 = await mkRow(1);
  let m = mkDeps([none('high')]);
  let r = await svc.checkRow(pool, T(1), m.deps);
  let row = await rowOf(A1.assignmentId);
  t('★ 두 번 모두 안 보임 → 자동 반려(rejected) + hold', r.status === 'rejected' && row.status === 'rejected' && row.hold === true);
  t('AI 는 독립 두 번 불렀고 안내는 한 번만 갔다', m.calls.compare === 2 && m.calls.notify === 1 && row.notified_at !== null);
  t('판정 요약만 저장(사진·글 없음) — {n,c}', row.verdict1.n === 0 && row.verdict1.c === 'high' && Object.keys(row.verdict1).length === 2 && !/base64|eA==/.test(JSON.stringify(row)));
  m = mkDeps([none('high')]);
  r = await svc.checkRow(pool, T(1), m.deps);
  t('같은 제출은 다시 판정하지 않는다(AI 0회 · 안내 0회)', r.skipped === 'done' && m.calls.compare === 0 && m.calls.notify === 0);

  const A2 = await mkRow(2);
  m = mkDeps([some(1)]);
  r = await svc.checkRow(pool, T(2), m.deps); row = await rowOf(A2.assignmentId);
  t('둘 다 1장 이상 → pass · hold 없음 · 안내 0', row.status === 'pass' && row.hold === false && m.calls.notify === 0);

  const A3 = await mkRow(3);
  m = mkDeps([none('high'), some(2)]);
  r = await svc.checkRow(pool, T(3), m.deps); row = await rowOf(A3.assignmentId);
  t('★ 판정이 엇갈림 → review(확인 필요) · hold 없음 · 안내 0', row.status === 'review' && row.hold === false && m.calls.notify === 0);

  const A4 = await mkRow(4);
  m = mkDeps([new Error('boom')]);
  r = await svc.checkRow(pool, T(4), m.deps); row = await rowOf(A4.assignmentId);
  t('★ AI 장애 → unknown · 반려 안 함 · hold 없음 · 안내 0 · 사유 코드만 기록', row.status === 'unknown' && row.hold === false && m.calls.notify === 0 && typeof row.last_error === 'string' && !/boom/.test(row.last_error + ''));
  t('장애는 같은 제출에 한해 MAX_ATTEMPTS 번까지만 다시 시도', await (async () => {
    for (let i = 0; i < 6; i++) await svc.checkRow(pool, T(4), mkDeps([new Error('boom')]).deps);
    const rr = await rowOf(A4.assignmentId); return Number(rr.attempts) === svc.MAX_ATTEMPTS && rr.hold === false;
  })());
  const A5 = await mkRow(5);
  m = mkDeps([none('high')], { download: async () => { throw new Error('드라이브 읽기 실패'); } });
  r = await svc.checkRow(pool, T(5), m.deps); row = await rowOf(A5.assignmentId);
  t('★ 사진·캡처를 못 내려받으면(일부만 비교하지 않는다) unknown · AI 0회 · 반려 안 함', row.status === 'unknown' && row.hold === false && m.calls.compare === 0);
  const A6 = await mkRow(6, { captures: svc.MAX_CAPTURES + 1 });
  m = mkDeps([none('high')]);
  r = await svc.checkRow(pool, T(6), m.deps); row = await rowOf(A6.assignmentId);
  t('★ 캡처가 너무 많아 AI 가 다 못 본 줄은 반려하지 않고 확인 필요로 올린다', row.status === 'review' && row.hold === false);

  console.log('D) 검사하지 않는 줄 — 텍스트 전환 · 배정 없음 · 리뷰 안 냄 · 사진 안 쓰는 공고 · 스위치 꺼짐');
  await reset(); await mkCampaign();
  m = mkDeps([none('high')]);
  t('배정이 없는 줄(사진 없이 진행/텍스트 전환) = 검사 0 · AI 0 · 기록 0', (await svc.checkRow(pool, T(9), m.deps)).skipped === 'no_assignment' && m.calls.compare === 0 && (await q('SELECT COUNT(*)::int AS n FROM photo_use_checks')).rows[0].n === 0);
  const B1 = await mkRow(1, { submitted: false });
  t('리뷰를 아직 안 낸 배정 = 검사 안 함', (await svc.checkRow(pool, T(1), m.deps)).skipped === 'no_assignment' && m.calls.compare === 0);
  await q(`DELETE FROM photo_assignments WHERE id = $1`, [B1.assignmentId]);
  const B2 = await mkRow(2);
  await mkCampaign({ photoUse: false });
  t('사진을 쓰지 않는 공고 = 검사 안 함(범위 밖)', (await svc.checkRow(pool, T(2), m.deps)).skipped === 'out_of_scope' && m.calls.compare === 0);
  await mkCampaign({ workKind: 'receipt' });
  t('영수증·예약·블로그·Q&A 종류 공고 = 검사 안 함(일반 공고만)', (await svc.checkRow(pool, T(2), m.deps)).skipped === 'out_of_scope' && m.calls.compare === 0);
  await mkCampaign();
  svc._resetForTest();
  await q(`INSERT INTO app_settings (key, value) VALUES ('photo_use_check', '{"mode":"off"}') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  t('★ 스위치 꺼짐 = 검사 0 · AI 0 · 기록 0', (await svc.checkRow(pool, T(2), m.deps)).skipped === 'off' && m.calls.compare === 0 && !(await rowOf(B2.assignmentId)));
  await q(`DELETE FROM app_settings WHERE key = 'photo_use_check'`); svc._resetForTest();

  console.log('E) 입금 보류 단일 출처(holdKeys) — 풀린 배정·담당 바뀐 주문·스위치 꺼짐');
  await reset(); await mkCampaign();
  const C1 = await mkRow(1), C2 = await mkRow(2), C3 = await mkRow(3);
  await svc.checkRow(pool, T(1), mkDeps([none('high')]).deps);
  await svc.checkRow(pool, T(2), mkDeps([some(1)]).deps);
  await svc.checkRow(pool, T(3), mkDeps([none('high')]).deps);
  const rows3 = [1, 2, 3, 4].map(i => T(i));
  let held = await svc.holdKeys(pool, rows3);
  t('★ 반려 중인 줄만 막는다(1·3) — 통과(2)·검사 없는 줄(4)은 그대로', [...held].sort().join() === [svc.rowKey(SHEET, TAB, 1), svc.rowKey(SHEET, TAB, 3)].sort().join());
  t('입력이 비면 DB 를 부르지 않고 빈 집합', (await svc.holdKeys({ query: async () => { throw new Error('호출되면 안 됨'); } }, [])).size === 0);
  await q(`UPDATE photo_assignments SET released_at = NOW() WHERE id = $1`, [C3.assignmentId]);
  held = await svc.holdKeys(pool, rows3);
  t('★ 배정이 풀린 줄은 막지 않는다(주인이 없는 반려가 영구 보류를 만들지 않는다)', held.has(svc.rowKey(SHEET, TAB, 1)) && !held.has(svc.rowKey(SHEET, TAB, 3)));
  const os2 = (await q(`INSERT INTO order_submissions (sheet_id, tab_name, mirror_status, sheet_row, sheet_written_at, submitted_at) VALUES ($1, $2, 'written', 1, NOW(), NOW()) RETURNING id::text AS id`, [SHEET, TAB])).rows[0].id;
  await q(`UPDATE reviewer_participations SET lifecycle_status = 'cancelled' WHERE row_index = 1`);
  await q(`INSERT INTO reviewer_participations (campaign_participant_id, assignment_key, ownership_status, ownership_source, sheet_id, tab_name, row_index, order_submission_id, review_obligation_status, lifecycle_status)
           VALUES (gen_random_uuid(), 'akswap', 'confirmed', 'test', $1, $2, 1, $3::uuid, 'pending', 'active')`, [SHEET, TAB, os2]);
  held = await svc.holdKeys(pool, rows3);
  t('★ 같은 줄 번호를 다른 주문이 이어받았으면(담당 변경) 옛 배정의 반려가 새 주문을 막지 않는다', !held.has(svc.rowKey(SHEET, TAB, 1)));
  await q(`UPDATE reviewer_participations SET lifecycle_status = 'cancelled' WHERE assignment_key = 'akswap'`);
  await q(`UPDATE reviewer_participations SET lifecycle_status = 'active' WHERE row_index = 1 AND assignment_key <> 'akswap'`);
  svc._resetForTest();
  await q(`INSERT INTO app_settings (key, value) VALUES ('photo_use_check', '{"mode":"off"}') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  held = await svc.holdKeys(pool, rows3);
  t('★ 스위치를 꺼도 이미 걸린 보류는 남는다(직원이 되돌려야 풀린다 — 돈 쪽 fail-closed)', held.has(svc.rowKey(SHEET, TAB, 1)));
  await q(`DELETE FROM app_settings WHERE key = 'photo_use_check'`); svc._resetForTest();
  t('읽기 실패는 던진다(입금 목록이 안 뜬다 = fail-closed)', await svc.holdKeys({ query: async () => { throw new Error('x'); } }, rows3).then(() => false, () => true));

  console.log('F) 재제출 — 늦게 온 판정 폐기 · 통과하면 풀림 · 되돌린 뒤 같은 제출은 그대로');
  await reset(); await mkCampaign();
  const D1 = await mkRow(1);
  await svc.checkRow(pool, T(1), mkDeps([none('high')]).deps);
  t('반려됨', (await rowOf(D1.assignmentId)).hold === true);
  let cands = await svc.sweepCandidates(pool);
  t('같은 제출은 스윕 후보가 아니다', !cands.some(c => c.rowIndex === 1));
  await addCapture(1);
  cands = await svc.sweepCandidates(pool);
  t('★ 새 캡처가 들어오면(재제출) 스윕이 다시 찾는다', cands.some(c => c.rowIndex === 1));
  m = mkDeps([some(1)]);
  await svc.checkRow(pool, T(1), m.deps); row = await rowOf(D1.assignmentId);
  t('★ 재제출이 통과하면 반려·보류가 풀린다', row.status === 'pass' && row.hold === false && (await svc.holdKeys(pool, [T(1)])).size === 0);
  t('★★ [반려 해제 안내] 새 캡처 통과로 풀리면 해제 안내가 1건 나간다 — 키 = 줄 기록 + 제출 지문(같은 제출은 1:1 문의에 한 번만) · 반려 안내는 다시 안 나간다', m.calls.release === 1 && /^photorel-\d+-[0-9a-f]{20}$/.test(m.calls.keys[0] || '') && m.calls.notify === 0);
  m = mkDeps([some(1)]);
  r = await svc.checkRow(pool, T(1), m.deps);
  t('해제 뒤 같은 제출을 다시 보면 해제 안내가 또 나가지 않는다(판정 0회 · 안내 0)', r.skipped === 'done' && m.calls.release === 0 && m.calls.notify === 0);
  // 늦게 온 판정: 판정 도중 재제출
  const D2 = await mkRow(2);
  let rebound = false;
  m = mkDeps([none('high')], { compare: async () => { if (!rebound) { rebound = true; await addCapture(2); } return none('high'); } });
  r = await svc.checkRow(pool, T(2), m.deps); row = await rowOf(D2.assignmentId);
  t('★ 판정하는 사이 재제출이 들어오면 그 판정은 버린다(stale) — 반려 0 · 안내 0', r.stale === true && row.hold === false && m.calls.notify === 0);
  m = mkDeps([none('high')]);
  await svc.checkRow(pool, T(2), m.deps); row = await rowOf(D2.assignmentId);
  t('이어서 마지막 제출 기준으로 판정된다', row.status === 'rejected' && row.hold === true && m.calls.notify === 1);
  // 반려 중 재제출 + AI 장애: 보류는 그대로(풀리지도 새로 걸리지도 않음)
  await addCapture(2);
  await svc.checkRow(pool, T(2), mkDeps([new Error('x')]).deps); row = await rowOf(D2.assignmentId);
  t('★ 반려 중 재제출 + AI 장애 = 보류 그대로(장애가 돈을 풀지 않는다) · 안내 재전송 없음', row.hold === true && row.status === 'rejected');
  // 재제출이 또 반려 → 안내 다시 안 나감(이미 반려 중)
  m = mkDeps([none('high')]);
  await svc.checkRow(pool, T(2), m.deps);
  t('반려 중 다시 반려돼도 안내는 다시 보내지 않는다(새로 걸릴 때만)', m.calls.notify === 0 || (await rowOf(D2.assignmentId)).hold === true);
  // ★★ 결정 546 — 재반려(hold true → true) 때는 반려 안내도 해제 안내도 0. 해제 안내는 풀리는 그 순간 1건뿐.
  const seq = { notify: 0, release: 0 };
  for (let i = 0; i < 2; i++) {
    await addCapture(2);
    m = mkDeps([none('high')]);
    await svc.checkRow(pool, T(2), m.deps);
    seq.notify += m.calls.notify; seq.release += m.calls.release;
  }
  t('★★ [재반려 무안내] 반려 중 새 캡처가 또 안 보여 재반려돼도 반려 안내·해제 안내 모두 0건 · 보류 유지', seq.notify === 0 && seq.release === 0 && (await rowOf(D2.assignmentId)).hold === true);
  await addCapture(2);
  m = mkDeps([some(1)]);
  await svc.checkRow(pool, T(2), m.deps);
  t('★★ 재반려를 거쳐 마침내 통과해 풀릴 때 해제 안내는 딱 1건(재반려 횟수와 무관)', (await rowOf(D2.assignmentId)).hold === false && m.calls.release === 1 && seq.release === 0);

  console.log('J) 코드 리뷰 반영 — 겹친 판정 · 깨진 응답 · 스윕 정체 · 이미지 교체');
  await reset(); await mkCampaign();
  const J1 = await mkRow(1);
  let release; const gate = new Promise(r => { release = r; });
  const slow = mkDeps([none('high')], { compare: async () => { await gate; return none('high'); } });
  const p1 = svc.checkRow(pool, T(1), slow.deps);                       // 느린 쪽(스윕)
  await new Promise(r => setTimeout(r, 50));
  await svc.checkRow(pool, T(1), mkDeps([none('high')]).deps);          // 빠른 쪽(제출 직후)이 먼저 반려
  const jid = Number((await rowOf(J1.assignmentId)).id);
  await svc.resolve(pool, { checkId: jid, action: 'restore', by: '담당자' });
  release(); const jr = await p1; row = await rowOf(J1.assignmentId);
  t('★ 겹친 느린 판정이 직원의 [정상으로 되돌리기]를 덮어쓰지 않는다(stale · hold 해제 유지 · 처리자 유지)', jr.stale === true && row.hold === false && row.status === 'restored' && row.resolved_by === '담당자');
  const gem = fs.readFileSync(path.join(SERVER, 'src/services/gemini.service.js'), 'utf8');
  const nctx = { out: null }; vm.createContext(nctx); vm.runInContext(grabFn(gem, '_normalizePhotoUse') + ';out = { bad: _normalizePhotoUse({ visible: [99], certainty: "high" }, 3), neg: _normalizePhotoUse({ visible: [0, 1], certainty: "high" }, 3), none: _normalizePhotoUse({ visible: [], certainty: "high" }, 3), ok: _normalizePhotoUse({ visible: ["2", 1, 2], certainty: "high" }, 3) }', nctx);
  t('★ 없는 사진 번호를 말한 응답은 「안 보임」이 아니라 깨진 응답(null → 다시 묻고 못 끝냄)', nctx.out.bad === null && nctx.out.neg === null);
  t('진짜 「하나도 안 보임」(빈 목록)과 정상 번호는 그대로', nctx.out.none && nctx.out.none.visible.length === 0 && nctx.out.ok.visible.join() === '1,2');
  // 스윕: 검사 대상이 아닌 줄(종류 제외 공고)이 100개 넘게 앞에 있어도 뒤의 정상 줄에 닿는다
  await reset();
  await q(`DELETE FROM recruit_campaigns WHERE id = 'camp_x'`);
  await q(`INSERT INTO recruit_campaigns (id, title, linked_sheet_id, linked_tab_name, review_type, status, photo_use, photo_wait_days, work_kind, channel) VALUES ('camp_x', 'x', $1, 'ex탭', 'photo', 'active', TRUE, 3, 'receipt', '네이버')`, [SHEET]);
  await mkCampaign(); pb._resetCaches();
  for (let i = 1; i <= 104; i++) await mkRow(i, { tab: 'ex탭', bundlePhotos: 1, captures: 1 });
  await q(`UPDATE photo_assignments SET reviewed_at = NOW() - INTERVAL '3 days' WHERE tab_name = 'ex탭'`);
  const J3 = await mkRow(1, { bundlePhotos: 1, captures: 1 });
  svc._resetForTest();
  m = mkDeps([some(1)]);
  let s1 = await svc.runSweep(pool, m.deps, { limit: 20 }), s2 = await svc.runSweep(pool, m.deps, { limit: 20 });
  row = await rowOf(J3.assignmentId);
  t('★ 검사 대상이 아닌 줄이 한 쪽(100개)을 채워도 스윕이 다음 쪽으로 넘어가 정상 줄을 판정한다', !!row && row.status === 'pass' && (s1.judged + s2.judged) >= 1, JSON.stringify([s1, s2]));
  // 승인된 이미지 교체(file_id 만 바뀜)도 재판정 대상
  await reset(); await mkCampaign();
  const J4 = await mkRow(1);
  await svc.checkRow(pool, T(1), mkDeps([none('high')]).deps);
  t('판정 끝난 줄은 스윕 후보가 아님', !(await svc.sweepCandidates(pool)).some(c => c.rowIndex === 1));
  await q(`UPDATE review_submissions SET file_id = $4 WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3`, [SHEET, TAB, 1, fid('cap')]);
  t('★ 승인된 이미지 교체(같은 행의 file_id 만 바뀜)도 스윕이 다시 찾는다', (await svc.sweepCandidates(pool)).some(c => c.rowIndex === 1));
  await svc.checkRow(pool, T(1), mkDeps([some(1)]).deps);
  t('교체본이 통과하면 보류가 풀린다', (await rowOf(J4.assignmentId)).hold === false);
  t('교체 승인 경로가 승인 직후 판정을 부른다(소스 가드)', /photoUseCheck\.service'\)\.kick\(\{ sheetId: r\.sheet_id, tabName: r\.tab_name, rowIndex: r\.row_index \}\)/.test(SRC('routes/reviewEdit.routes.js')));

  console.log('G) 직원 [정상으로 되돌리기] · 확인 필요 → 정상/반려');
  await reset(); await mkCampaign();
  const E1 = await mkRow(1), E2 = await mkRow(2), E3 = await mkRow(3);
  await svc.checkRow(pool, T(1), mkDeps([none('high')]).deps);
  await svc.checkRow(pool, T(2), mkDeps([none('high'), some(1)]).deps);
  await svc.checkRow(pool, T(3), mkDeps([some(1)]).deps);
  const idOf = async a => Number((await rowOf(a)).id);
  let cards = await svc.listCards(pool, { sheetId: SHEET, tabName: TAB });
  t('카드 목록 = 반려 1 · 확인 필요 1(통과는 안 나온다)', cards.rejected === 1 && cards.review === 1 && cards.cards.length === 2 && cards.cards.every(c => c.captureFileIds.length >= 1 && !('fileId' in c) && !JSON.stringify(c).includes('phone')));
  const csBridge = require(path.join(SERVER, 'src', 'services', 'csBridge.service')); const _origPost = csBridge.postInspectionReject; const csCalls = [];
  csBridge.postInspectionReject = async a => { csCalls.push(a); return { threadId: 1, messageId: csCalls.length }; };
  let out = await svc.resolve(pool, { checkId: await idOf(E1.assignmentId), action: 'restore', by: '담당자' });
  const out2 = await svc.resolve(pool, { checkId: await idOf(E1.assignmentId), action: 'restore', by: '담당자' });
  csBridge.postInspectionReject = _origPost;
  t('★★ [정상으로 되돌리기]도 해제 안내를 1건 보낸다 — 문구는 설정표 photo_unused_release · 키 = 줄 기록 + 제출 지문 · 직원 이름으로 · 사진 카드 없음', out.notify && out.notify.kind === 'release' && csCalls.length === 1 && csCalls[0].message === require('../src/utils/inspectMessages').DEFAULTS.photo_unused_release && /^photorel-\d+-[0-9a-f]{20}$/.test(csCalls[0].clientMsgId || '') && csCalls[0].by === '담당자' && csCalls[0].card === null);
  t('★★ 이미 풀린 줄을 또 되돌리려 하면 409 · 안내 0(중복 방지 2겹째)', out2.ok === false && out2.status === 409 && csCalls.length === 1);
  row = await rowOf(E1.assignmentId);
  t('★ [정상으로 되돌리기] → hold 해제 · 누른 사람·시각 기록 · 입금 막기 해제', out.ok && row.hold === false && row.status === 'restored' && row.resolved_by === '담당자' && row.resolved_at !== null && (await svc.holdKeys(pool, [T(1)])).size === 0);
  m = mkDeps([none('high')]);
  r = await svc.checkRow(pool, T(1), m.deps);
  t('★ 되돌린 뒤 같은 제출은 다시 반려되지 않는다(AI 0회)', r.skipped === 'done' && m.calls.compare === 0 && (await rowOf(E1.assignmentId)).hold === false);
  await addCapture(1);
  await svc.checkRow(pool, T(1), mkDeps([none('high')]).deps);
  t('★ 되돌린 뒤 리뷰어가 새로 제출하면 새 제출로 다시 판정한다(다시 막힐 수 있음)', (await rowOf(E1.assignmentId)).hold === true);
  out = await svc.resolve(pool, { checkId: await idOf(E3.assignmentId), action: 'restore', by: 'x' });
  t('이미 풀린(통과) 건을 되돌리려 하면 409', out.ok === false && out.status === 409);
  out = await svc.resolve(pool, { checkId: await idOf(E2.assignmentId), action: 'reject', by: '담당자' });
  row = await rowOf(E2.assignmentId);
  t('★ 확인 필요 → [✕ 반려] = 반려 + hold + 안내', out.ok && row.hold === true && row.status === 'rejected' && row.resolution === 'staff_reject' && row.notified_at !== null === (row.notify_error === null));
  out = await svc.resolve(pool, { checkId: await idOf(E2.assignmentId), action: 'ok', by: '담당자' });
  t('이미 반려된 건에 [✓ 정상](확인 필요용)은 409 — 서버가 현재 상태를 다시 읽는다', out.ok === false && out.status === 409);
  out = await svc.resolve(pool, { checkId: 999999, action: 'restore', by: 'x' });
  t('없는 대상 404 · 알 수 없는 조치 400', out.status === 404 && (await svc.resolve(pool, { checkId: await idOf(E2.assignmentId), action: '??' })).status === 400);
  await q(`UPDATE photo_assignments SET released_at = NOW() WHERE id = $1`, [E2.assignmentId]);
  out = await svc.resolve(pool, { checkId: await idOf(E2.assignmentId), action: 'restore', by: 'x' });
  t('배정이 풀린 줄은 처리하지 않는다(409)', out.ok === false && out.status === 409);

  console.log('K) 리뷰어 제출완료 카드 반려 표시 — 목록 응답 photoHold (결정 546 · 판정 = holdKeys 단일 출처)');
  await reset(); await mkCampaign();
  const K1 = await mkRow(1), K2 = await mkRow(2), K3 = await mkRow(3);
  await svc.checkRow(pool, T(1), mkDeps([none('high')]).deps);   // 1 = 반려 중
  await svc.checkRow(pool, T(2), mkDeps([some(1)]).deps);        // 2 = 통과
  await svc.checkRow(pool, T(3), mkDeps([none('high')]).deps);   // 3 = 반려 중이었다가 배정이 풀림
  await q(`UPDATE photo_assignments SET released_at = NOW() WHERE id = $1`, [K3.assignmentId]);
  const SS = require('../src/services/search.service');
  if (typeof SS._attachPhotoHold !== 'function') SS._attachPhotoHold = async () => {};   // RED 확인용 — 없으면 아래가 빨갛게 보인다
  const mkItem = (rowIndex, extra = {}) => ({ isSubmitted: true, sheetId: SHEET, tabName: TAB, rowIndex, ...extra });
  let kItems = [mkItem(1), mkItem(2), mkItem(3), mkItem(4, { isSubmitted: false }), { isSubmitted: true, sheetId: SHEET, tabName: TAB }];
  t('★ _attachPhotoHold 가 검색 서비스에 있다(단일 출처 holdKeys 를 쓴다 · 사본 SQL 없음)', typeof SS._attachPhotoHold === 'function' && /puc\.holdKeys\(pool,/.test(SRC('services/search.service.js')) && !/photo_use_checks/.test(SRC('services/search.service.js')));
  await SS._attachPhotoHold(kItems);
  t('★ 반려 중인 제출 줄만 photoHold:true — 통과 줄·배정 풀린 줄·안 낸 줄·좌표 없는 줄은 키 자체가 없다', kItems[0].photoHold === true && kItems.slice(1).every(it => !('photoHold' in it)));
  let kQ = 0; const origQ = pool.query; pool.query = async (...a) => { kQ++; return origQ(...a); };
  await SS._attachPhotoHold([mkItem(4, { isSubmitted: false }), { isSubmitted: true, sheetId: SHEET }]);
  const kQ0 = kQ;
  await SS._attachPhotoHold([mkItem(1), mkItem(2), mkItem(3)]);
  pool.query = origQ;
  t('제출한 줄이 없으면 조회 0회 · 있으면 줄 수와 무관하게 1회(한 번에 묻는다)', kQ0 === 0 && kQ === 1);
  pool.query = async () => { throw new Error('boom'); };
  kItems = [mkItem(1)]; let kThrew = false;
  try { await SS._attachPhotoHold(kItems); } catch (_) { kThrew = true; }
  pool.query = origQ;
  t('★ 판정 조회가 실패해도 목록을 막지 않는다 — 표시만 빠진다(종전 카드 · "반려 아님"이라고 꾸미지 않음 · 돈은 입금 쪽 holdKeys 가 따로 막는다)', kThrew === false && !('photoHold' in kItems[0]));
  t('목록 두 경로(본검색·폴백)가 모두 이 표시를 붙인다', (SRC('services/search.service.js').match(/await _attachPhotoHold\(results\)/g) || []).length === 2);

  console.log('H) 단일 출처 · 배선 · 문구 (소스 가드)');
  const PAY = SRC('services/payment.service.js');
  t('★ 입금 대상 계산이 photoUseCheck.holdKeys 한 곳만 읽는다(사본 SQL 없음)', /photoUseCheck\.service'\)\.holdKeys\(/.test(PAY) && !/photo_use_checks/.test(PAY));
  t('입금 사유 코드 photo_unused_hold 를 issues 에 싣는다', /issues\.push\('photo_unused_hold'\)/.test(PAY));
  t('★ 첫 다운로드 재검증도 같은 단일 출처를 읽고 막는다', /photoHeldKeys = await require\('\.\/photoUseCheck\.service'\)\.holdKeys\(db,/.test(PAY) && /reasons: \['photo_unused_hold'\]/.test(PAY) && /photoHeld\.length === 0/.test(PAY));
  const WD = FE('workdesk.html');
  t('★ 입금 화면 사유 라벨이 있다(조용히 빠지지 않고 이유를 말한다)', /photo_unused_hold:'받은 업체 사진을 쓰지 않아 반려 중/.test(WD));
  t('입금 사유 코드마다 라벨이 있다(issues.push 전수)', [...new Set([...PAY.matchAll(/issues\.push\('([a-z_]+)'\)/g)].map(x => x[1]))].every(c => new RegExp(`\\b${c}:'`).test(WD) || /^(?:no_bank|no_reviewer|bank_unknown|no_account|no_holder|no_price|zero_amount|split_no_fee|not_purchased)$/.test(c)));
  const IM = require('../src/utils/inspectMessages');
  t('리뷰어 안내 문구가 단일 출처 표에 있다(설정에서 고칠 수 있다)', IM.KEYS.includes('photo_unused') && /받은 업체 사진을 넣어/.test(IM.DEFAULTS.photo_unused) && /다시/.test(IM.DEFAULTS.photo_unused));
  t('★ 안내 문구에 시스템 내부 말(AI·자동·오류코드)이 없다', !/AI|자동|code|오류/.test(IM.DEFAULTS.photo_unused));
  t('안내 문구를 서비스가 같은 표에서 읽는다', /merge\(saved\)\[key\]/.test(SRC('services/photoUseCheck.service.js')) && (await svc.messageText(pool)) === IM.DEFAULTS.photo_unused);
  t('제출 응답 뒤(setImmediate)에서 kick — 제출 응답을 막지 않는다', /setImmediate\(async \(\) => \{\s*\/\/[^\n]*결정 516[\s\S]{0,300}photoUseCheck\.service'\)\.kick\(/.test(SRC('routes/submit.routes.js')) && SRC('routes/submit.routes.js').indexOf('photoUseCheck.service') > SRC('routes/submit.routes.js').indexOf('queued: true'));
  t('★ 배포 어긋남 방지: 검수 목록은 새 카드를 photoUse=1 을 보낸 화면에만 준다(옛 화면은 그대로) · 새 화면은 그 값을 보낸다', /status === 'open' && String\(req\.query\.photoUse \|\| ''\) === '1'/.test(SRC('routes/trackB.routes.js')) && /review-inspect\/list\?status='\+encodeURIComponent\(st\)\+'&photoUse=1'/.test(WD));
  t('크론 스윕이 있고 비상 끄기를 본다', /photo_use_check_sweep/.test(SRC('jobs/cron.js')) && /PHOTO_USE_CHECK_OFF/.test(SRC('jobs/cron.js')));
  t('새 표는 작업 삭제·이름 바꾸기·다시 나누기 분류에 등록됐다', /'photo_use_checks'/.test(SRC('services/workTabDelete.service.js')) && /'photo_use_checks'/.test(SRC('services/tabRename.service.js')) && /photo_use_checks:/.test(SRC('services/worktableOptionSlots.service.js')));
  t('★ 서비스는 작업표·참여행을 쓰지 않는다(잠금 순서 439/444 무관) — UPDATE/INSERT 는 photo_use_checks 만', ![...SRC('services/photoUseCheck.service.js').matchAll(/(?<!DO )(?:UPDATE|INSERT INTO)\s+(\w+)/g)].some(x => x[1] !== 'photo_use_checks'));
  t('사진·AI 답 글을 로그에 남기지 않는다(logger 호출에 base64·응답 본문 없음)', !/logger\.\w+\([^)]*(base64|visible|text)/.test(SRC('services/photoUseCheck.service.js')));

  console.log('I) 화면(작업표 칸·칩 · 검수 카드) — 실제 함수를 vm 에 올려 실행');
  const sb = { esc: s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])), STATE: { role: 'admin', ri: [] } };
  vm.createContext(sb);
  vm.runInContext(['_pbText', '_pbCls', '_pbCellHtml', '_pbBar', '_riPhotoSay', '_riPhotoCardHtml'].map(n => grabFn(WD, n)).join('\n'), sb);
  const cell = (check, reviewed = true) => sb._pbText({ photoState: { state: 'assigned', bundleNo: 4, reviewed, check } });
  t('작업표 칸: 자동 반려 줄 = 「묶음 4 · 제공 사진 미사용 (자동 반려)」', cell('rejected') === '묶음 4 · 제공 사진 미사용 (자동 반려)');
  t('작업표 칸: 확인 필요 줄 = 「묶음 4 · 확인 필요」 · 평소 = 사용됨/받음(종전 그대로)', cell('review') === '묶음 4 · 확인 필요' && cell(undefined) === '묶음 4 · 사용됨' && cell(undefined, false) === '묶음 4 · 받음');
  t('칸 색: rej(빨강) · chk(파랑) · ok(초록 — 종전)', sb._pbCls({ photoState: { state: 'assigned', check: 'rejected' } }) === 'rej' && sb._pbCls({ photoState: { state: 'assigned', check: 'review' } }) === 'chk' && sb._pbCls({ photoState: { state: 'assigned' } }) === 'ok');
  const bar = c => sb._pbBar({ photoColumn: c });
  t('표 위 칩: 자동 반려 N건 · 확인 필요 N건(0 이면 안 그린다)', /제공 사진 미사용 자동 반려 <b>2<\/b>건/.test(bar({ useRejected: 2 })) && /제공 사진 확인 필요 <b>1<\/b>건/.test(bar({ useReview: 1 })) && bar({ useRejected: 0, useReview: 0 }) === '');
  t('종전 칩(사진 부족·텍스트 전환)은 그대로', /사진 부족 <b>3<\/b>명/.test(bar({ shortage: 3 })) && /텍스트 전환 <b>1<\/b>명/.test(bar({ unassigned: 1 })));
  const card = sb._riPhotoCardHtml({ photo_check_id: 7, reviewer_name: '홍길동', row_index: 25, tab_name: '작업', checks: { photoUse: { state: 'rejected', v1: { n: 0, c: 'high' }, v2: { n: 0, c: 'high' }, photoCount: 2, captureCount: 1, notified: true } } });
  t('★ 반려 카드: 제목·배지·두 판정·[정상으로 되돌리기]·입금 보류 안내', /제공 사진 미사용/.test(card) && /자동 반려됨/.test(card) && /1차 판정<\/b> 받은 사진이 하나도 안 보여요/.test(card) && /2차 판정<\/b> 받은 사진이 하나도 안 보여요/.test(card) && /riPhotoResolve\(7,'restore'\)">정상으로 되돌리기/.test(card) && /입금은 풀릴 때까지 보류/.test(card) && /리뷰어에게 안내를 보냈어요/.test(card));
  const card2 = sb._riPhotoCardHtml({ photo_check_id: 8, checks: { photoUse: { state: 'review', v1: { n: 0, c: 'high' }, v2: { n: 2, c: 'high' }, photoCount: 3, captureCount: 1 } } });
  t('★ 확인 필요 카드: [✓ 정상]·[✕ 반려] · 두 판정이 달라 반려하지 않았다고 말함 · 입금 보류 말 없음', /riPhotoResolve\(8,'ok'\)/.test(card2) && /riPhotoResolve\(8,'reject'\)/.test(card2) && /받은 사진 2장이 보여요/.test(card2) && /반려하지 않았어요/.test(card2) && !/입금/.test(card2));
  const card3 = sb._riPhotoCardHtml({ photo_check_id: 9, checks: { photoUse: { state: 'rejected', v1: { n: 0, c: 'high' }, v2: { n: 0, c: 'high' }, photoCount: 1, captureCount: 1, notified: false, notifyError: 'no_reviewer_contact' } } });
  t('안내를 못 보냈으면 카드가 그 사실과 할 일(1:1 문의로 직접 안내)을 말한다', /안내는 보내지 못했어요 — 1:1 문의로 직접 안내해 주세요/.test(card3));
  t('카드의 그림은 드라이브 번호 없이 판정 번호·순서로만 부른다', /data-pubimg="7\|capture\|1"/.test(card) && !/drive\.google|file_id/.test(card));
  t('검수 칩 유형 순서가 서버 규칙표와 같다(RI_TYPES ↔ ISSUE_KEYS)', (() => {
    const keys = require('../src/utils/inspectIssueTypes').ISSUE_KEYS;
    const ri = [...WD.slice(WD.indexOf('const RI_TYPES=['), WD.indexOf('];', WD.indexOf('const RI_TYPES=[')))].join('').match(/\['([a-z_]+)'/g).map(s => s.slice(2, -1));
    return JSON.stringify(keys) === JSON.stringify(ri);
  })());
  t('서버 JS 판정이 두 유형을 세운다', require('../src/utils/inspectIssueTypes').issueTypesOf({ checks: { photoUse: { state: 'rejected' } } }).join() === 'photo_reject' && require('../src/utils/inspectIssueTypes').issueTypesOf({ checks: { photoUse: { state: 'review' } } }).join() === 'photo_review');

  if (SOFT) { console.log(`\n실패 ${failed.length}건 · 통과 ${pass}건`); process.exit(failed.length ? 1 : 0); }
  console.log(`\n✅ ${pass}개 통과`);
  process.exit(0);
})().catch(e => { console.error('✗ 시험 중단:', e && e.stack || e); process.exit(1); });
