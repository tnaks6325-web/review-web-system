/**
 * reviewLinkFindings.test.js — PR #1964 자동 코드리뷰(Codex) 지적 5건의 회귀가드 (결정 492)
 * 실행: PGLITE_MODULE=$(node -e "console.log(require.resolve('@electric-sql/pglite'))") [REVIEW_LINK_PG_URL=postgresql://…/rw_link_conc] node tests/reviewLinkFindings.test.js
 *   - PGLITE_MODULE 없으면 DB 부분 SKIP(SKIP 은 통과가 아니다) · REVIEW_LINK_PG_URL 없으면 실제 Postgres 동시성 부분만 SKIP.
 *
 * ① 제출이 끝난 뒤 다른 탭의 새 링크 확인이, 이미 낸 캡처의 검수 항목(checks.link)에 붙는다 → 재검수 때 엉뚱한 경고
 * ② 자동 반려 카드 목록(최대 100)의 길이가 「전체 건수」로 더해지고 truncated 에는 반려 목록이 빠져 있다
 * ③ 대체 사진을 고른 뒤 같은 신청을 다시 그리면 사진은 보이는데 제출 버튼이 꺼진 채 남는다(예약·영수증 둘 다)
 * ④ 서로 다른 리뷰어가 같은 리뷰 id 를 동시에 확인하면 둘 다 ok(재사용 표시 0)
 * ⑤ 다른 신청으로 바꾸면 이전 신청의 자동 반려 횟수(rejN)가 이어져 사진 길이 잘못 열린다
 * ★ 외부 호출 0 — Worker 는 가짜 전송으로만 답한다.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0; const failed = [];
const t = (name, cond) => { if (cond) { pass++; console.log('  ✓ ' + name); } else { failed.push(name); console.log('  ✗ ' + name); } };
const SERVER = path.join(__dirname, '..');
const S = p => fs.readFileSync(path.join(SERVER, p), 'utf8');
const CAMP = fs.readFileSync(path.join(SERVER, '..', 'frontend', 'campaign.html'), 'utf8');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-review-link-findings';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';

/* ── 화면 함수 추출 (③·⑤) ─────────────────────────────────────── */
function braceEnd(src, k) {
  let depth = 0;
  for (; k < src.length; k++) {
    const c = src[k];
    if (c === "'" || c === '"' || c === '`') { const q = c; for (k++; k < src.length && src[k] !== q; k++) if (src[k] === '\\') k++; continue; }
    if (c === '/' && src[k + 1] === '/') { k = src.indexOf('\n', k); continue; }
    if (c === '/' && src[k + 1] === '*') { k = src.indexOf('*/', k) + 1; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (!depth) return k; }
  }
  throw new Error('중괄호 불균형');
}
const fn = (src, name) => { let i = src.indexOf('\nfunction ' + name + '('); if (i < 0) i = src.indexOf('\nasync function ' + name + '('); if (i < 0) throw new Error('함수 없음 ' + name); i += 1; return src.slice(i, braceEnd(src, src.indexOf('{', src.indexOf(')', i))) + 1) + '\n'; };
const SCRIPT = (CAMP.match(/<script>([\s\S]*?)<\/script>/g) || []).map(s => s.replace(/^<script>|<\/script>$/g, '')).join('\n');

function makeSandbox() {
  const els = {};
  const el = (id) => ({ id, value: '', innerHTML: '', textContent: '', style: {}, dataset: {}, disabled: false, classList: { toggle() {}, add() {}, remove() {} }, closest: () => null, addEventListener() {}, setAttribute() {}, removeAttribute() {}, focus() {}, readOnly: false });
  const g = { els, $: (id) => (els[id] || (els[id] = el(id))), _escAttr: String, _qnaDateLabel: String, _bkShort: String, _qnaHm: String, startHoldCountdown() {}, clearInterval, clearTimeout, setTimeout,
    PREVIEW: false, _holdTick: 0, _camp: { work_kind: 'booking' }, _detail: null, _rcLoadImage() {}, _rcSwapHtml: () => '', onReceiptJoin() {}, CAMP_ID: 'c', sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: { querySelector: () => null, querySelectorAll: () => [] }, console };
  vm.createContext(g);
  const names = ['_lkOn', '_lkReset', '_lkInit', '_lkErr', '_lkMini', '_lkY', '_lkReadRows', '_lkPhotoBlock', '_lkMainBtn', '_lkHtml', '_lkRender', '_bkErr', '_rcErr', 'renderBookingCard', 'renderReceiptCard'];
  const consts = SCRIPT.match(/const _LK_NOT_NAVER[^\n]*\nconst _LK_TRUNC[^\n]*\nconst _LK = \{[^\n]*\};\n/)[0];
  vm.runInContext(consts + 'let _bkResvB64 = "", _bkReviewB64 = "", _rcReviewB64 = "";\n' + names.map(n => fn(SCRIPT, n)).join('\n'), g);
  return g;
}
const run = (g, code) => vm.runInContext(code, g);

console.log('\n▶ ⑤ 신청이 바뀌면 자동 반려 횟수를 서버 값으로 다시 시작 (같은 신청은 유지)');
{
  const g = makeSandbox();
  const J = (id, rejects) => ({ application: { id }, reviewLink: { on: true, rejects, photoAfter: 2, limitSec: 12 } });
  run(g, '_lkInit("receipt", ' + JSON.stringify(J(1, 2)) + ')');
  t('신청 1(서버 반려 2회) → rejN 2', run(g, '_LK.rejN') === 2);
  run(g, '_lkInit("receipt", ' + JSON.stringify(J(2, 0)) + ')');
  t('★ 신청 2(서버 반려 0회)로 바꾸면 rejN 이 0 — 이전 신청 횟수가 이어지지 않는다(사진 길이 잘못 열리지 않음)', run(g, '_LK.rejN') === 0);
  t('★ 그 화면에 「사진으로 낼게요」 길이 열려 있지 않다', !/사진으로 낼게요/.test(g.els.lkMount.innerHTML));
  run(g, '_LK.rejN = 1');   // 같은 신청에서 방금 반려 1번(응답 직후 화면값)
  run(g, '_lkInit("receipt", ' + JSON.stringify(J(2, 0)) + ')');
  t('같은 신청을 다시 그릴 때는 화면이 센 값을 유지(서버가 아직 0 이라고 해도 내려가지 않는다)', run(g, '_LK.rejN') === 1);
  run(g, '_lkInit("receipt", ' + JSON.stringify(J(2, 2)) + ')');
  t('같은 신청에서 서버 값이 더 크면 서버 값(2)을 따른다', run(g, '_LK.rejN') === 2);
  run(g, '_lkInit("booking", ' + JSON.stringify(J(2, 0)) + ')');
  t('★ 종류(영수증→예약)가 바뀌어도 처음부터(0)', run(g, '_LK.rejN') === 0);
  run(g, '_lkInit("booking", ' + JSON.stringify(J(3, 1)) + ')');
  t('다른 신청 + 서버 1회 → 1(서버 값 기준)', run(g, '_LK.rejN') === 1);
  // 같은 부류 점검: _lkReset 이 부르는 다른 곳(다른 링크 넣기 · 지우기)은 횟수를 지우면 안 된다
  run(g, '_LK.rejN = 2; _lkReset();');
  t('★ _lkReset(다른 링크 넣기·지우기)은 횟수를 지우지 않는다 — 같은 신청의 반려 횟수는 유지', run(g, '_LK.rejN') === 2);
}

console.log('\n▶ ③ 대체 사진을 고른 뒤 같은 신청을 다시 그려도 제출 버튼이 살아 있다');
{
  const photoHtml = '<img src="blob:x" alt="선택한 캡처"/>다른 사진으로 바꾸려면 누르세요';
  for (const kind of ['booking', 'receipt']) {
    const g = makeSandbox();
    const bk = kind === 'booking';
    const j = bk
      ? { application: { id: 7, status: 'submitted', expiresAt: 'x' }, reviewLink: { on: true, rejects: 0, photoAfter: 2, limitSec: 12 }, bookingSlot: { date: '2026-12-10', place: { placeName: '식당', payMode: 'refund' }, deadline: 'x', reviewDeadline: '2026-12-20' } }
      : { application: { id: 7, status: 'submitted' }, reviewLink: { on: true, rejects: 0, photoAfter: 2, limitSec: 12 }, receiptSeat: { joined: true, receiptNo: 1, place: { placeName: '카페' }, reviewDeadline: '2026-12-20' } };
    const box = bk ? 'bookingBox' : 'receiptBox', fileTxt = bk ? 'bkReviewFileTxt' : 'rcReviewFileTxt', btn = bk ? 'bkReviewBtn' : 'rcReviewBtn', b64 = bk ? '_bkReviewB64' : '_rcReviewB64';
    // 그리던 중이던 상태: 같은 신청 · 리뷰 단계 · 확인 못 함(사진 칸) · 사진 1장 골라 둠
    g.$(box).dataset.stage = 'review'; g.$(box).dataset.app = '7';
    run(g, '_LK.app = "7"; _LK.kind = "' + kind + '"; _LK.phase = "fail"; _LK.fail = "private"; _LK.photoHtml = ' + JSON.stringify(photoHtml) + ';');
    run(g, b64 + ' = "AAAA";'); g.$(fileTxt).innerHTML = photoHtml;
    run(g, (bk ? 'renderBookingCard' : 'renderReceiptCard') + '(' + JSON.stringify(j) + ', null)');
    const html = g.$('lkMount').innerHTML;
    const tag = new RegExp('<button[^>]*id="' + (bk ? 'bk' : 'rc') + 'ReviewBtn"[^>]*>').exec(html);
    t(`[${kind}] ★ 다시 그린 사진 칸의 [리뷰 캡처 제출] 버튼이 켜져 있다(disabled 없음)`, !!tag && !/\sdisabled/.test(tag[0]));
    t(`[${kind}] 고른 사진 바이트와 미리보기가 그대로`, run(g, b64) === 'AAAA' && html.includes('다른 사진으로 바꾸려면 누르세요'));
    t(`[${kind}] 복원 뒤 버튼 상태도 바이트 기준으로 맞춘다(버튼 요소 disabled=false)`, g.$(btn).disabled === false);
  }
  // 사진을 안 골랐으면 종전처럼 꺼짐
  const g = makeSandbox();
  const j = { application: { id: 7, status: 'submitted' }, reviewLink: { on: true, rejects: 0, photoAfter: 2, limitSec: 12 }, receiptSeat: { joined: true, receiptNo: 1, place: { placeName: '카페' }, reviewDeadline: '2026-12-20' } };
  g.$('receiptBox').dataset.stage = 'review'; g.$('receiptBox').dataset.app = '7';
  run(g, '_LK.app = "7"; _LK.kind = "receipt"; _LK.phase = "fail"; _LK.fail = "private";');
  run(g, 'renderReceiptCard(' + JSON.stringify(j) + ', null)');
  t('사진을 안 골랐으면 버튼은 종전처럼 꺼져 있다', /id="rcReviewBtn"[^>]*disabled/.test(g.$('lkMount').innerHTML));
}

/* ── DB 부분 ─────────────────────────────────────────────────── */
(async () => {
  if (!process.env.PGLITE_MODULE) { console.log('\nSKIP PGlite 부분(PGLITE_MODULE not set) — SKIP 은 통과가 아니다'); return summary(true); }
  const { PGlite } = require(process.env.PGLITE_MODULE);
  const db0 = new PGlite();
  const strip = sql => sql.replace(/CREATE EXTENSION[^;]*;/gi, '').replace(/CREATE INDEX[^;]*gin_trgm_ops[^;]*;/gi, '');
  const dir = path.join(SERVER, 'migrations');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    const sql = fs.readFileSync(path.join(dir, f), 'utf8');
    try { await db0.exec(sql); } catch (_) { try { await db0.exec(strip(sql)); } catch (_) { /* 이 시험과 무관한 파일 */ } }
  }
  const pool = { query: async (sql, p) => { const r = await db0.query(sql, p || []); return { rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length }; }, on() {}, end: async () => {},
    connect: async () => ({ query: (...a) => pool.query(...a), release() {} }) };
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  const q = (s, p) => pool.query(s, p);
  const svc = require('../src/services/reviewLinkCapture.service');

  /* ── ① 증거는 제출한 캡처에 묶인다 ───────────────────────────── */
  console.log('\n▶ ① 제출 뒤 다른 링크 확인이 이미 낸 캡처에 붙지 않는다');
  {
    const ins = (app, state, reason, createdAt, row = 5, rid = '') => q(
      `INSERT INTO review_link_checks (application_id, sheet_id, tab_name, row_index, link, review_id, state, reason, read_json, expected_json, created_at)
       VALUES ($1,'shX','tabX',$2,'https://naver.me/AbCdEf12',$3,$4,$5,'{"store":"가짜카페"}'::jsonb,'{"placeName":"가짜카페"}'::jsonb,$6::timestamptz)`, [app, row, rid, state, reason, createdAt]);
    await ins(901, 'ok', '', '2026-12-10T10:00:00Z');                // 제출 전 확인(받아들여짐)
    await q(`INSERT INTO review_submissions (sheet_id, tab_name, row_index, reviewer_name, file_id, file_name, source, slot_key, uploaded_at) VALUES ('shX','tabX',5,'x','file-bound-0001abcdefghijkl','n','upload','review','2026-12-10T10:05:00Z')`);
    await ins(901, 'unavailable', 'private', '2026-12-10T10:30:00Z');  // 제출 뒤 다른 탭에서 한 확인(비공개)
    const bound = await svc.evidenceForRow(pool, { sheetId: 'shX', tabName: 'tabX', rowIndex: 5, fileId: 'file-bound-0001abcdefghijkl' });
    t('★ 파일 번호가 있으면 그 파일을 낸 시각 이전의 가장 최근 확인(ok)을 본다 — 나중의 비공개 확인은 안 붙는다', bound && bound.kind === 'ok' && bound.verdict === 'pass');
    const loose = await svc.evidenceForRow(pool, { sheetId: 'shX', tabName: 'tabX', rowIndex: 5 });
    t('파일 번호가 없으면(구버전 호출) 종전처럼 줄의 가장 최근 확인', loose && loose.kind === 'photo' && loose.reason === 'private');
    const unknownFile = await svc.evidenceForRow(pool, { sheetId: 'shX', tabName: 'tabX', rowIndex: 5, fileId: 'file-not-yet-in-ledger-xyz123' });
    t('원장에 아직 없는 파일(첫 검수가 원장보다 먼저)은 종전처럼 가장 최근 확인', unknownFile && unknownFile.kind === 'photo');
    await q(`INSERT INTO review_submissions (sheet_id, tab_name, row_index, reviewer_name, file_id, file_name, source, slot_key, uploaded_at) VALUES ('shX','tabX',6,'x','file-nocheck-0002abcdefghijk','n','upload','review','2026-12-10T10:05:00Z')`);
    await ins(902, 'unavailable', 'private', '2026-12-10T11:00:00Z', 6);   // 이 파일 뒤에만 확인이 있다
    t('★ 파일을 낸 시각 이전의 확인이 하나도 없으면 null(뒤의 확인을 끌어다 붙이지 않는다 → checks 에 키 없음)', (await svc.evidenceForRow(pool, { sheetId: 'shX', tabName: 'tabX', rowIndex: 6, fileId: 'file-nocheck-0002abcdefghijk' })) === null);
    t('배선: 2차 검수가 file_id 를 넘긴다(reviewInspect → evidenceForRow)', /evidenceForRow\(_db\(\), \{ sheetId, tabName, rowIndex, fileId \}\)/.test(S('src/services/reviewInspect.service.js')));
  }

  /* ── ② 자동 반려 카드: 건수는 따로 센다 ──────────────────────── */
  console.log('\n▶ ② 자동 반려 카드 100장 상한과 전체 건수를 섞지 않는다');
  {
    for (let i = 0; i < 101; i++) {
      await q(`INSERT INTO review_link_checks (application_id, sheet_id, tab_name, row_index, link, review_id, state, reason, reject_no, read_json, expected_json)
               VALUES ($1,'shR','tabR',$2,'https://naver.me/AbCdEf12','','reject','store_differs',1,'{"store":"다른집"}'::jsonb,'{"placeName":"가짜카페"}'::jsonb)`, [5000 + i, 100 + i]);
    }
    const cards = await svc.listRejectCards(pool, { sheetId: 'shR', tabName: 'tabR' });
    t('카드 목록은 100장까지(상한)', cards.length === 100);
    t('★ 별도 COUNT = 101(상한과 무관)', (await svc.countRejectCards(pool, { sheetId: 'shR', tabName: 'tabR' })) === 101);
    const sum = await svc.rejectListSummary(pool, { sheetId: 'shR', tabName: 'tabR' });
    t('★ 요약: 카드 100 · 전체 101 · 잘림 true', sum.cards.length === 100 && sum.total === 101 && sum.truncated === true);
    const small = await svc.rejectListSummary(pool, { sheetId: 'shR', tabName: 'tabR', limit: 300 });
    t('상한(300) 안이면 잘림 false · 전체 = 카드 수', small.cards.length === 101 && small.total === 101 && small.truncated === false);
    const none = await svc.rejectListSummary(pool, { tabs: [] });
    t('담당 탭 0개 = 카드 0 · 전체 0 · 잘림 false(모르면 전체를 세지 않는다)', none.cards.length === 0 && none.total === 0 && none.truncated === false);
    t('다른 탭 범위 = 0', (await svc.countRejectCards(pool, { sheetId: 'zz', tabName: 'zz' })) === 0);
    // 라우트가 이 요약을 쓴다 — 실제 처리기를 돌린다
    const trackB = require('../src/routes/trackB.routes');
    const insp = require('../src/services/reviewInspect.service');
    insp.listInspections = async () => []; insp.inspectionSummary = async () => ({ open: 0 }); insp.inspectionTypeCounts = async () => ({ total: 7, link_reject: 0 });
    const layer = trackB.stack.find(l => l.route && l.route.path === '/review-inspect/list' && l.route.methods.get);
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;
    const call = async (query) => { const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
      await handler({ query, admin: { role: 'master', name: 'm', username: 'm' }, user: { role: 'master' }, headers: {} }, res); return res; };
    const r1 = await call({ status: 'open', sheetId: 'shR', tabName: 'tabR' });
    t('★ 라우트: 카드 100장만 싣고 · 유형 합계에는 전체 101 을 더한다(100 이 아니다)', r1.code === 200 && r1.body.items.length === 100 && r1.body.typeCounts.link_reject === 101 && r1.body.typeCounts.total === 7 + 101);
    t('★ 라우트: 일반 목록은 안 잘렸어도 반려 카드가 잘렸으면 truncated=true', r1.body.truncated === true);
    const r2 = await call({ status: 'open', sheetId: 'shX', tabName: 'tabX' });
    t('라우트: 반려 카드가 상한 안이면 truncated=false 그대로', r2.code === 200 && r2.body.truncated === false);
  }

  /* ── ④ 같은 리뷰 id 동시 확인 — 재사용 표시는 정확히 1개만 ok ───── */
  console.log('\n▶ ④ 같은 리뷰 id 를 서로 다른 리뷰어가 동시에 확인해도 ok 는 하나');
  {
    const GOOD = (rid) => ({ status: 'ok', finalUrl: 'https://m.place.naver.com/my/aa11/reviewfeed?reviewId=' + rid, reviewId: rid, ms: 100,
      data: { found: true, store: '가짜카페', storeFromTitle: '가짜카페', visitDate: '5.6.수', visitDateLong: '5월 06일 수요일', visitNth: '1', verifyMethod: '영수증' },
      image: { mime: 'image/jpeg', base64: Buffer.from('x'.repeat(300)).toString('base64'), width: 780, height: 1000, textTop: 0.5 } });
    const mk = (n, rid, app) => ({ db: pool, kind: 'receipt', link: 'https://naver.me/Same' + String(n).padStart(4, '0'), applicationId: app, campaignId: 'c1', ownerReviewerId: '00000000-0000-0000-0000-' + String(app).padStart(12, '0'),
      target: { sheetId: 'shC', tabName: 'tabC', rowIndex: app }, expectedPlace: '가짜카페' });
    svc._resetForTest();
    const rid = 'abcdabcdabcdabcdabcdabcd';
    // ★ PGlite 는 연결이 하나라 advisory lock 이 서로를 막지 못한다 — 여기서는 「먼저 낸 쪽 ok · 나중 쪽 재사용」 판정 논리만 차례로 본다(진짜 동시성은 아래 실제 Postgres 시험).
    const outs = [];
    for (const n of [1, 2, 3]) outs.push(await svc.checkLink(mk(n, rid, 7100 + n), { callWorker: async () => GOOD(rid) }));
    const oks = (await q(`SELECT state, reason FROM review_link_checks WHERE review_id = $1 ORDER BY id`, [rid])).rows;
    t('차례로 세 참여건이 같은 리뷰 id → 기록 3줄: 먼저 낸 1개만 ok · 나머지 2개 review_reused', oks.length === 3 && oks.filter(r => r.state === 'ok').length === 1 && oks.filter(r => r.reason === 'review_reused').length === 2 && oks[0].state === 'ok');
    t('응답도 같은 결과(ok 1 · 확인 필요 2 — 응답이 저장된 기록과 같다)', outs.filter(o => o.state === 'ok').length === 1 && outs.filter(o => o.state === 'review' && o.reason === 'review_reused').length === 2);
    t('같은 참여건이 같은 리뷰를 다시 내는 건 재활용이 아니다(원래 주인은 계속 ok)', await (async () => {
      svc._resetForTest();
      const r = await svc.checkLink({ ...mk(9, rid, 7101), link: 'https://naver.me/Same0099' }, { callWorker: async () => GOOD(rid) });
      return r.state === 'ok';
    })());
    t('배선: 재사용 조회와 기록 저장이 한 트랜잭션 + 리뷰 id 키 advisory lock(leaf 잠금 — 다른 잠금을 잡지 않는다)', (() => {
      const src = S('src/services/reviewLinkCapture.service.js');
      const body = /async function recordCheck[\s\S]*?\n\}\n/.exec(src);
      return !!body && /BEGIN/.test(body[0]) && /pg_advisory_xact_lock\(hashtext\('review_link_rid'\), hashtext\(\$1\)\)/.test(body[0]) && body[0].indexOf('pg_advisory_xact_lock') < body[0].indexOf('_reusedByOther') && body[0].indexOf('_reusedByOther') < body[0].lastIndexOf('_insert(') && /COMMIT/.test(body[0]) && (body[0].match(/pg_advisory/g) || []).length === 1;
    })());
  }

  /* ── ④ 실제 Postgres 동시성 ──────────────────────────────────── */
  if (!process.env.REVIEW_LINK_PG_URL) { console.log('\nSKIP 실제 Postgres 동시성(REVIEW_LINK_PG_URL not set) — SKIP 은 통과가 아니다'); return summary(true); }
  console.log('\n▶ ④ 실제 Postgres 동시성 (서로 다른 연결 · 동시 2~10)');
  {
    const { Pool } = require(path.join(SERVER, 'node_modules/pg'));
    const real = new Pool({ connectionString: process.env.REVIEW_LINK_PG_URL, max: 12 });
    await real.query(fs.readFileSync(path.join(dir, '241_review_link_checks.sql'), 'utf8'));
    const tag = 'cc' + Date.now().toString(16);
    const GOOD = (rid) => ({ status: 'ok', finalUrl: 'https://m.place.naver.com/my/aa11/reviewfeed?reviewId=' + rid, reviewId: rid, ms: 50,
      data: { found: true, store: '가짜카페', storeFromTitle: '가짜카페', visitDate: '5.6.수', visitDateLong: '5월 06일 수요일', visitNth: '1', verifyMethod: '영수증' },
      image: { mime: 'image/jpeg', base64: Buffer.from('y'.repeat(300)).toString('base64'), width: 780, height: 1000, textTop: 0.5 } });
    let app = 880000 + (Date.now() % 100000) * 10;
    const hex = (n) => (tag + String(n)).replace(/[^0-9a-f]/g, '0').padEnd(24, '0').slice(0, 24);
    const rows = []; let worst = 0;
    // (a) 저장 단계 직접: 동시 2·3·5·10
    for (const N of [2, 3, 5, 10]) {
      for (let round = 0; round < 6; round++) {
        const rid = hex(N * 100 + round);
        const base = (a) => ({ applicationId: a, campaignId: tag, ownerReviewerId: null, kind: 'receipt', sheetId: tag, tabName: 't', rowIndex: a % 1000, link: 'https://naver.me/Real' + a, finalUrl: '', reviewId: rid,
          durationMs: 1, expected: {}, state: 'ok', reason: '', storeVerdict: 'same', methodVerdict: 'same', read: {}, captureHash: '', captureJpeg: null, previewY: 0.5 });
        const outs = await Promise.all(Array.from({ length: N }, () => svc.recordCheck(real, base(++app))));
        const okN = (await real.query(`SELECT COUNT(*)::int AS n FROM review_link_checks WHERE review_id = $1 AND state = 'ok'`, [rid])).rows[0].n;
        const reusedN = (await real.query(`SELECT COUNT(*)::int AS n FROM review_link_checks WHERE review_id = $1 AND reason = 'review_reused'`, [rid])).rows[0].n;
        rows.push({ N, okN, reusedN }); worst = Math.max(worst, okN);
        assert.strictEqual(okN, 1, `동시 ${N}: ok 가 ${okN}개`); assert.strictEqual(reusedN, N - 1, `동시 ${N}: 재사용 표시 ${reusedN}`);
        assert.strictEqual(outs.filter(o => o.reused).length, N - 1);
      }
    }
    t(`★ 실제 Postgres · 저장 단계 직접 동시 2·3·5·10 × 6판 = ${rows.length}판 — 모든 판에서 ok 정확히 1개(최대 ${worst}) · 나머지 N-1 개는 review_reused`, true);
    // (b) checkLink 전체 길(리뷰어별 동시 상한 3 안): 동시 3 × 25판
    let bad = 0;
    for (let round = 0; round < 25; round++) {
      svc._resetForTest();
      const rid = hex(9000 + round);
      await Promise.all([1, 2, 3].map(() => { const a = ++app; return svc.checkLink({ db: real, kind: 'receipt', link: 'https://naver.me/Full' + a, applicationId: a, campaignId: tag, ownerReviewerId: '00000000-0000-0000-0000-' + String(a).padStart(12, '0'),
        target: { sheetId: tag, tabName: 't', rowIndex: a % 1000 }, expectedPlace: '가짜카페' }, { callWorker: async () => { await new Promise(r => setTimeout(r, Math.random() * 3)); return GOOD(rid); } }); }));
      const okN = (await real.query(`SELECT COUNT(*)::int AS n FROM review_link_checks WHERE review_id = $1 AND state = 'ok'`, [rid])).rows[0].n;
      if (okN !== 1) bad++;
    }
    t(`★ 실제 Postgres · checkLink 전체 길 동시 3 × 25판 — ok 가 1개가 아닌 판 ${bad}개`, bad === 0);
    await real.query(`DELETE FROM review_link_checks WHERE campaign_id = $1 OR sheet_id = $1`, [tag]);
    await real.end();
  }
  summary(false);
})().catch(e => { console.error('❌ 예외:', e && e.message); failed.push('예외: ' + (e && e.message)); summary(false); });

function summary(skipped) {
  if (failed.length) { console.log(`\n❌ reviewLinkFindings — ${failed.length}개 실패 / ${pass} 통과`); failed.forEach(f => console.log('   - ' + f)); process.exit(1); }
  console.log(`\n${skipped ? '⚠ 일부 SKIP — ' : ''}✅ reviewLinkFindings — ${pass} 케이스 통과`); process.exit(0);
}
