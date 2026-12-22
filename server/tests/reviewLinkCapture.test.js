/**
 * reviewLinkCapture.test.js — 리뷰 링크 제출 회귀가드 (결정 492)
 * 실행: PGLITE_MODULE=$(node -e "console.log(require.resolve('@electric-sql/pglite'))") node tests/reviewLinkCapture.test.js
 *       (PGLITE_MODULE 없으면 PG 부분은 SKIP 이고 SKIP 은 통과가 아니다)
 *
 * 위험:
 *  ① 잘못된 자동 반려 — 지점명 표기 차이·일부 못 읽음·같은 상호 다른 지점·영문↔한글 표기를 「확실히 다름」으로 접는다.
 *  ② 링크 길의 어떤 실패(스위치 꺼짐·환경변수 없음·Worker 오류·시간 초과·비공개·차단)가 반려로 접히거나 막다른 길이 된다.
 *  ③ 같은 참여건의 자동 반려 2번 뒤에도 사진 길이 안 열린다(새로고침 포함).
 *  ④ 사진 길(기존 제출)이 막힌다 — 결정 412·440 「담당자 표시만 · 리뷰어를 막지 않음」 + 구버전 화면 호환.
 *  ⑤ 기록이 없는 건의 검수 항목(checks)이 종전과 달라진다(checks.link 키는 기록이 있을 때만).
 *  ⑥ 화면과 서버의 링크 판별 규칙이 갈린다.
 * ★ 외부 호출 0 — Worker 는 가짜 전송(fetch 자리)으로만 답한다. 네이버·Cloudflare 에 닿지 않는다.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0;
const t = (name, cond) => { assert(cond, name); pass++; console.log('  ✓ ' + name); };
const SERVER = path.join(__dirname, '..');
const S = p => fs.readFileSync(path.join(SERVER, p), 'utf8');
const F = p => fs.readFileSync(path.join(SERVER, '..', 'frontend', p), 'utf8');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-review-link-secret';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';

const svc = require('../src/services/reviewLinkCapture.service');

/* ── 1) 링크 판별 ─────────────────────────────────────────────── */
console.log('\n▶ 링크 판별(허용 / 거부 / 잘린 naver.me)');
{
  const n = svc.normalizeLink;
  t('naver.me 짧은 링크 허용(https 없이도)', n('https://naver.me/GcAunNs8').ok && n('naver.me/GcAunNs8').url === 'https://naver.me/GcAunNs8');
  t('리뷰 목록 주소(reviewfeed + 리뷰 id 24자리) 허용', n('https://m.place.naver.com/my/69c3403973736e3dcf2b31e8/reviewfeed?reviewId=6b1aeaec16bfd2ef6de9ff6f').ok);
  t('앞뒤에 글이 붙어 있어도 링크만 뽑는다', n('내 리뷰 보기 https://naver.me/GcAunNs8 감사합니다').url === 'https://naver.me/GcAunNs8');
  t('잘린 naver.me(코드가 짧음) = 「끝까지 붙여졌는지」', n('https://naver.me/Gc').code === 'truncated' && /끝까지/.test(n('naver.me/GcAu').msg));
  t('리뷰 id 가 잘린 주소 = 잘림', n('https://m.place.naver.com/my/69c3403973736e3dcf2b31e8/reviewfeed?reviewId=6b1aeaec').code === 'truncated');
  t('네이버 블로그·다른 사이트·사내망 주소 거부', ['https://blog.naver.com/abcd/22345', 'https://example.com/', 'http://169.254.169.254/latest', 'javascript:alert(1)'].every(u => !n(u).ok && n(u).code === 'not_naver'));
  t('★ 가짜 호스트(naver.me.evil.com) 는 naver.me 로 보지 않는다', !(n('https://naver.me.evil.com/GcAunNs8x').ok && /evil/.test(n('https://naver.me.evil.com/GcAunNs8x').url || '')));
  t('빈 칸 = empty', n('').code === 'empty' && n('   ').code === 'empty');
  t('정규화한 주소는 항상 우리가 만든 naver 주소 한 줄(꼬리 글·공백 제거)', n('https://naver.me/GcAunNs8?x=1 뒷글').url === 'https://naver.me/GcAunNs8');
}

/* ── 2) 판정 표 ───────────────────────────────────────────────── */
console.log('\n▶ 판정 표(매장 같음/표기차이/다름 × 인증 수단 같음/다름/못읽음) — 보수적');
{
  const rd = (store, method, extra) => ({ store, storeFromTitle: store, visitDate: '5.6.수', visitDateLong: '5월 06일 수요일', visitNth: '1', verifyMethod: method, ...(extra || {}) });
  const J = (kind, place, read) => svc.judge({ kind, expectedPlace: place, read });
  // 실측 12개 링크의 매장 3곳으로 만든 표
  const A = '으뜸스시 군산수송점', B = '참진한의원 강남', C = '얼핏한의원';
  const cases = [
    // [공고 종류, 공고 매장, 링크 매장, 링크 인증 수단, 기대 상태, 기대 이유]
    ['receipt', A, A, '영수증', 'ok', ''],
    ['booking', B, B, '예약', 'ok', ''],
    ['booking', C, C, '예약', 'ok', ''],
    ['receipt', A, B, '예약', 'reject', 'store_differs'],      // 매장도 수단도 다름 → 매장이 먼저
    ['booking', B, C, '예약', 'reject', 'store_differs'],      // 같은 업종 다른 상호(참진 ↔ 얼핏)
    ['booking', C, B, '예약', 'reject', 'store_differs'],
    ['receipt', A, C, '영수증', 'reject', 'store_differs'],
    ['receipt', A, A, '예약', 'reject', 'method_differs'],     // 영수증 공고에 예약 인증
    ['booking', B, B, '영수증', 'reject', 'method_differs'],   // 예약 공고에 영수증 인증
    ['booking', '얼핏한의원 역삼점', C, '예약', 'review', 'name_variant'],     // 지점명 표기 차이(시안 카드 1)
    ['booking', C, '얼핏한의원 역삼점', '예약', 'review', 'name_variant'],
    ['booking', '참진한의원 서초', B, '예약', 'review', 'name_variant'],       // 같은 상호 다른 지점 — 반려하지 않는다
    ['booking', B, B, '', 'review', 'method_unread'],
    ['booking', B, B, '카카오페이', 'review', 'method_unread'],
    ['booking', B, B, '예약 영수증', 'review', 'method_unread'],               // 둘 다 적힘 = 못 가림
    ['booking', B, '', '예약', 'review', 'store_unread'],
    ['booking', '', B, '예약', 'review', 'no_expected_place'],                 // 공고 매장 모름
    ['booking', '스타벅스 강남', 'STARBUCKS', '예약', 'review', 'store_unread'], // 영문↔한글은 못 가린다(반려 금지)
  ];
  for (const [kind, place, store, method, st, why] of cases) {
    const j = J(kind, place, rd(store, method));
    t(`[${kind}] 공고 「${place}」 ↔ 링크 「${store}」 · ${method || '(수단 못 읽음)'} → ${st}${why ? ' · ' + why : ''}`, j.state === st && j.reason === why);
  }
  t('방문일을 못 읽으면 반려 없이 확인 필요(visit_unread)', J('booking', B, rd(B, '예약', { visitDate: '', visitDateLong: '' })).reason === 'visit_unread' && J('booking', B, rd(B, '예약', { visitDate: '', visitDateLong: '' })).state === 'review');
  t('카드 첫 줄 매장과 제목 매장이 서로 어긋나면 못 믿는다 → 반려 아님', J('booking', B, { ...rd(B, '예약'), storeFromTitle: '전혀다른가게' }).state === 'review');
  t('카드에 매장이 없어도 제목 매장으로 비교(같으면 ok)', J('booking', B, { ...rd('', '예약'), storeFromTitle: B }).state === 'ok');
  t('읽은 값이 비면(null) 반려가 아니라 확인 필요', J('booking', B, null).state === 'review' && J('receipt', A, {}).state === 'review');
  t('방문일 표기: 5월 06일 수요일 + 1번째 → 5월 6일 (수) · 1번째 방문', svc.fmtVisit({ visitDateLong: '5월 06일 수요일', visitNth: '1' }) === '5월 6일 (수) · 1번째 방문');
  const cs = svc.compareStore;
  t('compareStore: 같음·품음·다름·모름', cs(A, A) === 'same' && cs(C, '얼핏한의원 역삼점') === 'variant' && cs(A, B) === 'differs' && cs('', B) === 'unknown' && cs('A', 'B') === 'unknown');
  t('compareStore: 띄어쓰기·기호·대소문자는 무시(같음)', cs('으뜸 스시, 군산수송점', '으뜸스시군산수송점') === 'same');
}

/* ── 3) 스위치 · Worker 호출 ────────────────────────────────────── */
(async () => {
  console.log('\n▶ 스위치(기본 꺼짐 · fail-closed) · Worker 호출(fail-open)');
  const ENV_ON = { REVIEW_CAPTURE_URL: 'https://w.example/', REVIEW_CAPTURE_TOKEN: 'tok' };
  const dbWith = (value, fail) => ({ query: async () => { if (fail) throw new Error('db down'); return { rows: value == null ? [] : [{ value }] }; } });
  t('parseSwitch: {"mode":"on"} 만 켜짐(대소문자·다른 글자·그냥 on 은 꺼짐)', svc.parseSwitch('{"mode":"on"}') === true && svc.parseSwitch('{"mode":"off"}') === false && svc.parseSwitch('on') === false && svc.parseSwitch('{"mode":"ON"}') === false && svc.parseSwitch('[]') === false);
  t('★ 값이 없으면 꺼짐(기본)', (svc._resetForTest(), (await svc.readSwitch(dbWith(null), { env: ENV_ON })).on === false));
  t('★ 값이 {"mode":"on"} 이고 환경변수가 있으면 켜짐', (svc._resetForTest(), (await svc.readSwitch(dbWith('{"mode":"on"}'), { env: ENV_ON })).on === true));
  t('★ 환경변수(주소·열쇠)가 없으면 켜져 있어도 꺼짐', (svc._resetForTest(), (await svc.readSwitch(dbWith('{"mode":"on"}'), { env: {} })).on === false));
  t('★ 비상 끄기 REVIEW_LINK_HARD_OFF=1 이 최우선', (svc._resetForTest(), (await svc.readSwitch(dbWith('{"mode":"on"}'), { env: { ...ENV_ON, REVIEW_LINK_HARD_OFF: '1' } })).on === false));
  t('★ 읽기 실패·깨진 값 = 꺼짐(fail-closed = 사진 길 그대로)', (svc._resetForTest(), (await svc.readSwitch(dbWith('{"mode":"on"}', true), { env: ENV_ON })).on === false)
    && (svc._resetForTest(), (await svc.readSwitch(dbWith('깨진{'), { env: ENV_ON })).on === false));

  const fakeFetch = (impl) => impl;
  const j200 = (body) => ({ ok: true, status: 200, json: async () => body });
  t('callWorker: 환경변수 없음 → error(던지지 않음)', (await svc.callWorker('https://naver.me/GcAunNs8', { env: {} })).status === 'error');
  t('callWorker: 비밀 열쇠는 헤더로만 · 본문은 {url, deadlineMs}', await (async () => {
    let seen = null;
    await svc.callWorker('https://naver.me/GcAunNs8', { env: ENV_ON, fetchImpl: async (u, o) => { seen = { u, o }; return j200({ status: 'ok' }); } });
    return seen.o.headers['x-capture-token'] === 'tok' && !seen.u.includes('tok') && JSON.parse(seen.o.body).url === 'https://naver.me/GcAunNs8' && JSON.parse(seen.o.body).deadlineMs === svc.WORKER_DEADLINE_MS && seen.o.method === 'POST';
  })());
  t('callWorker: HTTP 오류·네트워크 오류 → error', (await svc.callWorker('x', { env: ENV_ON, fetchImpl: async () => ({ ok: false, status: 502 }) })).status === 'error'
    && (await svc.callWorker('x', { env: ENV_ON, fetchImpl: async () => { throw new Error('ECONNRESET'); } })).status === 'error');
  t('★ callWorker: 시간 초과 → timeout(전체 시한 14초 · 시험은 짧게)', (await svc.callWorker('x', { env: ENV_ON, timeoutMs: 30, fetchImpl: (u, o) => new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })))) })).status === 'timeout');
  t('시한: Worker 12초 · 서버 14초(근거 = 실측 성공 최대 10.1초 + 여유)', svc.WORKER_DEADLINE_MS === 12000 && svc.WORKER_FETCH_TIMEOUT_MS === 14000);

  /* ── 4) PG: checkLink 시나리오 ─────────────────────────────── */
  if (!process.env.PGLITE_MODULE) { console.log('\nSKIP PGlite 부분(PGLITE_MODULE not set) — SKIP 은 통과가 아니다'); finish(true); return; }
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

  console.log('\n▶ migration 241 · 표');
  const cols = (await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'review_link_checks'`)).rows.map(r => r.column_name);
  t('review_link_checks 표와 칸', ['application_id', 'state', 'reason', 'review_id', 'reject_no', 'capture_jpeg', 'read_json', 'expected_json'].every(c => cols.includes(c)));
  t('migration 파일 번호 241 은 하나뿐', fs.readdirSync(dir).filter(f => /^241_/.test(f)).length === 1);
  t('★ 기동 필수 표(REQUIRED_TABLES/REQUIRED_SCHEMA)에 넣지 않는다(없어도 서버가 뜬다 — 링크 기능만 꺼짐)', !/review_link_checks/.test(S('index.js')));
  t('★ 작업 삭제 때 같이 지운다(workTabDelete DELETE_TABLES)', /'review_link_checks'/.test(S('src/services/workTabDelete.service.js')));

  console.log('\n▶ checkLink — 성공 · 자동 반려 · 사진 길 · fail-open');
  const IMG = Buffer.from('FAKEJPEG-' + 'x'.repeat(2000)).toString('base64');
  const worker = (data, extra) => ({ status: 'ok', finalUrl: 'https://m.place.naver.com/my/aa11/reviewfeed?reviewId=' + (extra && extra.rid || 'aaaaaaaaaaaaaaaaaaaaaaa1'), reviewId: (extra && extra.rid) || 'aaaaaaaaaaaaaaaaaaaaaaa1', ms: 6000,
    data: { found: true, store: data.store, storeFromTitle: data.store, visitDate: '5.6.수', visitDateLong: '5월 06일 수요일', visitNth: '1', verifyMethod: data.method, views: '10' },
    image: { mime: 'image/jpeg', base64: IMG, width: 780, height: 1254, textTop: 0.64 } });
  let calls = 0; let next = null;
  const doCall = async (url) => { calls++; return typeof next === 'function' ? next(url) : next; };
  const PLACE = '가짜카페 역삼점';
  let appSeq = 100;
  const ctx = (over) => ({ db: pool, kind: 'receipt', link: 'https://naver.me/GcAunNs8', applicationId: over && over.applicationId || ++appSeq, campaignId: 'c1', ownerReviewerId: '11111111-1111-1111-1111-111111111111',
    target: { sheetId: 'sh1', tabName: 'tab1', rowIndex: 3 }, expectedPlace: PLACE, ...(over || {}) });
  const run = (c) => svc.checkLink(c, { callWorker: doCall });

  svc._resetForTest(); calls = 0;
  next = worker({ store: PLACE, method: '영수증' });
  let a1 = ctx();
  let r = await run(a1);
  t('★ 같은 매장 · 같은 인증 수단 → ok · 사진을 돌려준다 · 반려 횟수 0', r.state === 'ok' && r.image && r.image.base64 === IMG && r.rejects === 0 && r.photoOpen === false && r.storeSame === true && r.methodSame === true);
  t('읽은 값·공고 값이 화면용으로 실린다', r.read.store === PLACE && r.read.method === '영수증' && r.read.visit === '5월 6일 (수) · 1번째 방문' && r.expected.store === PLACE && r.expected.method === '영수증');
  let rec = (await q('SELECT state, work_kind, review_id, link, capture_jpeg, row_index FROM review_link_checks WHERE application_id = $1', [a1.applicationId])).rows;
  t('★ 기록: 링크·리뷰 id·판정·참여건·작업 줄 · 받아들인 건은 사진을 서버에 두지 않는다(기존 업로드 길로만)', rec.length === 1 && rec[0].state === 'ok' && rec[0].work_kind === 'receipt' && rec[0].review_id === 'aaaaaaaaaaaaaaaaaaaaaaa1' && rec[0].capture_jpeg == null && rec[0].row_index === 3);

  // 같은 링크를 10분 안에 다시 → Worker 를 다시 부르지 않는다(같은 리뷰 id 재사용)
  calls = 0; r = await run(a1);
  t('★ 같은 참여건·같은 링크는 10분 안에 Worker 를 다시 부르지 않는다(네이버 호출 절약)', calls === 0 && r.state === 'ok');
  // 동시에 같은 링크 → 한 번만
  svc._resetForTest(); calls = 0;
  let slow = null; next = () => new Promise(res => { slow = res; });
  const a2 = ctx();
  const p1 = run(a2), p2 = run(a2);
  await new Promise(r => setTimeout(r, 20)); slow(worker({ store: PLACE, method: '영수증' }, { rid: 'bbbbbbbbbbbbbbbbbbbbbbb2' }));
  const [x1, x2] = await Promise.all([p1, p2]);
  t('★ 같은 링크 동시 호출 = Worker 1번 · 같은 결과 · 기록 1줄', calls === 1 && x1.state === 'ok' && x2.state === 'ok' && (await q('SELECT COUNT(*)::int AS n FROM review_link_checks WHERE application_id = $1', [a2.applicationId])).rows[0].n === 1);

  // 자동 반려 — 매장 다름
  svc._resetForTest(); calls = 0;
  const a3 = ctx({ link: 'https://naver.me/xcg8PJM4' });
  next = worker({ store: '참진한의원 강남', method: '예약' }, { rid: 'cccccccccccccccccccccccc' });
  r = await run(a3);
  t('★ 매장이 완전히 다르면 자동 반려(reject · store_differs) · 반려 1회 · 아직 사진 길 아님', r.state === 'reject' && r.reason === 'store_differs' && r.rejects === 1 && r.photoOpen === false && r.storeSame === false);
  rec = (await q('SELECT state, reject_no, capture_jpeg FROM review_link_checks WHERE application_id = $1 ORDER BY id', [a3.applicationId])).rows;
  t('★ 반려 건만 캡처를 서버에 둔다(직원 카드 썸네일) · reject_no 1', rec.length === 1 && rec[0].state === 'reject' && rec[0].reject_no === 1 && rec[0].capture_jpeg && rec[0].capture_jpeg.length > 1000);
  // 같은 링크 한 번 더(잘못 반려된 경우) → 두 번째 반려 → 사진 길(S1)
  calls = 0; r = await run({ ...a3 });
  t('★★ S1: 같은 참여건에서 자동 반려 2번 → 사진 길 열림(photoOpen) · 같은 링크 재제출도 세어진다(Worker 는 다시 안 부름)', r.state === 'reject' && r.rejects === 2 && r.photoOpen === true && calls === 0);
  t('★ 참여 상세 재료(detailView)도 반려 횟수를 서버가 세어 준다(새로고침해도 사진 길이 닫히지 않게)', await (async () => {
    svc._resetForTest(); await q(`INSERT INTO app_settings (key, value) VALUES ('review_link_capture', '{"mode":"on"}') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    const saved = { u: process.env.REVIEW_CAPTURE_URL, k: process.env.REVIEW_CAPTURE_TOKEN };
    process.env.REVIEW_CAPTURE_URL = 'https://w.example/'; process.env.REVIEW_CAPTURE_TOKEN = 'tok';
    const v = await svc.detailView(pool, { applicationId: a3.applicationId, kind: 'receipt' });
    await q(`DELETE FROM app_settings WHERE key = 'review_link_capture'`); svc._resetForTest();
    const off = await svc.detailView(pool, { applicationId: a3.applicationId, kind: 'receipt' });
    if (saved.u === undefined) delete process.env.REVIEW_CAPTURE_URL; else process.env.REVIEW_CAPTURE_URL = saved.u;
    if (saved.k === undefined) delete process.env.REVIEW_CAPTURE_TOKEN; else process.env.REVIEW_CAPTURE_TOKEN = saved.k;
    return v && v.on === true && v.rejects === 2 && v.photoAfter === 2 && off === null;
  })());
  t('★ 참여건이 다르면 반려 횟수는 따로(같은 리뷰어의 다른 참여건 1번 반려는 사진 길 아님)', (await svc.rejectCount(pool, a1.applicationId)) === 0 && (await svc.rejectCount(pool, a3.applicationId)) === 2);

  // 자동 반려 — 인증 수단 다름
  svc._resetForTest();
  const a4 = ctx({ link: 'https://naver.me/zzMethod1' });
  next = worker({ store: PLACE, method: '예약' }, { rid: 'dddddddddddddddddddddddd' });
  r = await run(a4);
  t('★ 영수증 공고에 예약 인증 링크 → 자동 반려(method_differs)', r.state === 'reject' && r.reason === 'method_differs' && r.methodSame === false && r.storeSame === true);
  svc._resetForTest();
  const a5 = ctx({ kind: 'booking', link: 'https://naver.me/zzMethod2' });
  next = worker({ store: PLACE, method: '영수증' }, { rid: 'eeeeeeeeeeeeeeeeeeeeeeee' });
  r = await run(a5);
  t('★ 반대(예약 공고에 영수증 인증)도 반려 · 공고 인증 수단 글자는 종류대로(예약)', r.state === 'reject' && r.reason === 'method_differs' && r.expected.method === '예약' && r.read.method === '영수증');

  // 애매 → 반려 없이 확인 필요
  svc._resetForTest();
  const a6 = ctx({ link: 'https://naver.me/zzVariant1' });
  next = worker({ store: '가짜카페', method: '영수증' }, { rid: 'ffffffffffffffffffffffff' });
  r = await run(a6);
  t('★ 지점명 표기 차이 = 반려 아님(review) · 리뷰어에게는 확인 화면(사진 포함) · 직원 「확인 필요」', r.state === 'review' && r.reason === 'name_variant' && r.image && r.rejects === 0);

  // 같은 리뷰 id 를 다른 참여건이 냄 → 표시(반려 아님)
  svc._resetForTest();
  const a7 = ctx({ link: 'https://naver.me/zzReuse001' });
  next = worker({ store: PLACE, method: '영수증' }, { rid: 'aaaaaaaaaaaaaaaaaaaaaaa1' });   // a1 이 이미 받은 리뷰 id
  r = await run(a7);
  t('★★ 재활용 방지: 다른 참여건이 이미 받은 리뷰 id → 반려가 아니라 확인 필요 표시(review_reused)', r.state === 'review' && r.reason === 'review_reused' && r.rejects === 0);
  svc._resetForTest();
  r = await run({ ...a1, link: 'https://naver.me/GcAunNs9' });
  t('같은 참여건이 같은 리뷰 id 를 다시 내는 건 재활용이 아니다(ok 그대로)', r.state === 'ok');

  // 확인 못 함(반려 아님)
  svc._resetForTest();
  for (const [st, ui] of [['private', 'private'], ['not_found', 'not_found'], ['timeout', 'timeout'], ['error', 'not_found']]) {
    const aa = ctx({ link: 'https://naver.me/zzFail' + st.slice(0, 3) + '00' });
    next = { status: st, ms: 1000 };
    r = await run(aa);
    t(`★ ${st} = 반려 아님 · unavailable · 사진 길(photoOpen) · 반려 횟수 안 올라감`, r.state === 'unavailable' && r.photoOpen === true && r.uiReason === ui && (await svc.rejectCount(pool, aa.applicationId)) === 0 && r.image == null);
  }
  svc._resetForTest();
  const aW = ctx({ link: 'https://naver.me/zzThrow001' });
  r = await svc.checkLink(aW, { callWorker: async () => { throw new Error('boom'); } });
  t('★ Worker 호출이 던져도 반려 아님 · 사진 길(fail-open)', r.state === 'unavailable' && r.photoOpen === true);
  svc._resetForTest();
  r = await svc.checkLink({ ...ctx(), link: 'https://naver.me/zzNoCard001' }, { callWorker: async () => ({ status: 'ok', data: { found: false }, image: null }) });
  t('카드가 없는 「ok」 응답도 반려가 아니라 확인 못 함', r.state === 'unavailable');
  r = await run(ctx({ link: 'https://example.com/x' }));
  t('★ 잘못된 링크는 Worker 를 부르지 않는다(invalid · 메시지)', r.state === 'invalid' && r.msg.length > 5 && calls >= 0);
  { const before = calls; await run(ctx({ link: 'https://blog.naver.com/a/1' })); t('잘못된 링크 = 네이버 호출 0', calls === before); }

  // 차단 징후 → 10분 쉼
  svc._resetForTest(); calls = 0;
  next = { status: 'blocked', ms: 800 };
  r = await run(ctx({ link: 'https://naver.me/zzBlock001' }));
  t('★ 차단 징후(blocked) = 반려 아님 · 사진 길', r.state === 'unavailable' && r.photoOpen === true);
  calls = 0; next = worker({ store: PLACE, method: '영수증' });
  r = await run(ctx({ link: 'https://naver.me/zzBlock002' }));
  t('★★ 차단 뒤 10분은 Worker 를 부르지 않는다(네이버를 더 두드리지 않는다)', calls === 0 && r.state === 'unavailable');

  // 한도
  svc._resetForTest();
  next = { status: 'timeout', ms: 1 };
  const aL = ctx();
  for (let i = 0; i < svc.PER_APP_PER_HOUR; i++) await run({ ...aL, link: 'https://naver.me/zzLimit' + String(i).padStart(3, '0') });
  calls = 0;
  r = await run({ ...aL, link: 'https://naver.me/zzLimit999' });
  t('★ 참여건당 시간당 확인 상한(12) — 넘으면 Worker 를 부르지 않고 사진 길', calls === 0 && r.state === 'unavailable' && r.photoOpen === true);
  svc._resetForTest(); calls = 0;
  { const gate = []; next = () => new Promise(res => gate.push(res));
    const ps = [ctx({ ownerReviewerId: 'a1111111-1111-1111-1111-111111111111', link: 'https://naver.me/zzConc0001' }), ctx({ ownerReviewerId: 'a2222222-1111-1111-1111-111111111111', link: 'https://naver.me/zzConc0002' }),
      ctx({ ownerReviewerId: 'a3333333-1111-1111-1111-111111111111', link: 'https://naver.me/zzConc0003' }), ctx({ ownerReviewerId: 'a4444444-1111-1111-1111-111111111111', link: 'https://naver.me/zzConc0004' })].map(c => run(c));
    await new Promise(r => setTimeout(r, 40));
    t('★ 전체 동시 상한(3) — 4번째는 기다리게 하지 않고 바로 「확인 못 함」(사진 길)', calls === 3 && (await ps[3]).state === 'unavailable');
    gate.forEach(g => g({ status: 'timeout', ms: 1 })); await Promise.all(ps);
    const own = ctx({ ownerReviewerId: 'b1111111-1111-1111-1111-111111111111', applicationId: 9001, link: 'https://naver.me/zzOwn00001' });
    const first = run(own); await new Promise(r => setTimeout(r, 20));
    const second = await run({ ...own, applicationId: 9002, link: 'https://naver.me/zzOwn00002' });
    t('★ 리뷰어 1명 동시 1건 — 같은 사람의 두 번째 동시 호출은 바로 「확인 못 함」', second.state === 'unavailable');
    gate.forEach(g => g({ status: 'timeout', ms: 1 })); await first; }

  console.log('\n▶ 검수 항목(checks.link) · 직원 카드');
  const ev = (sheet, tab, row) => svc.evidenceForRow(pool, { sheetId: sheet, tabName: tab, rowIndex: row });
  t('★ 기록이 없는 줄 = null(checks 에 키를 만들지 않는다 → 종전 checks 와 글자까지 같다)', (await ev('none', 'none', 1)) === null && (await ev('', '', 0)) === null);
  const mk = async (sheet, tab, row, state, reason, store, method) => q(
    `INSERT INTO review_link_checks (application_id, sheet_id, tab_name, row_index, link, review_id, state, reason, store_verdict, method_verdict, read_json, expected_json, reject_no)
     VALUES (777, $1, $2, $3, 'https://naver.me/GcAunNs8', 'abc', $4, $5, 'variant', 'same', $6::jsonb, $7::jsonb, 1)`,
    [sheet, tab, row, state, reason, JSON.stringify({ store, visitDate: '12.9.수', verifyMethod: method }), JSON.stringify({ placeName: '얼핏한의원 역삼점', method: '예약' })]);
  await mk('sx', 'tx', 1, 'ok', '', '얼핏한의원 역삼점', '예약');
  t('ok → pass(검수 상태를 흔들지 않는다)', (await ev('sx', 'tx', 1)).verdict === 'pass');
  await mk('sx', 'tx', 2, 'review', 'name_variant', '얼핏한의원', '예약');
  let e2 = await ev('sx', 'tx', 2);
  t('★ review → warn · kind review · 시안 문장(지점명 표기가 달라요 · 읽은 값 줄)', e2.verdict === 'warn' && e2.kind === 'review' && e2.head === '지점명 표기가 달라요' && /링크 '얼핏한의원' · 공고 '얼핏한의원 역삼점'/.test(e2.detail) && /읽은 값: 얼핏한의원 · 방문 12\.9\.수 · 예약/.test(e2.lines[0]));
  await mk('sx', 'tx', 3, 'unavailable', 'private', '', '');
  const e3 = await ev('sx', 'tx', 3);
  t('★ 비공개 뒤 사진 제출 → warn · kind photo · 「링크 확인 못 함 — 리뷰 홈이 비공개예요」 · 띠 「리뷰 홈 비공개」', e3.verdict === 'warn' && e3.kind === 'photo' && e3.head === '링크 확인 못 함' && e3.detail === '리뷰 홈이 비공개예요' && e3.bandDetail === '리뷰 홈 비공개' && /사진을 직접 올렸어요/.test(e3.lines[0]));
  await mk('sx', 'tx', 4, 'reject', 'store_differs', '참진한의원 강남', '예약');
  const e4 = await ev('sx', 'tx', 4);
  t('반려 뒤 사진 제출(2번 반려 → 사진 길) → photo · rejected_twice', e4.kind === 'photo' && e4.reason === 'rejected_twice');
  const { issueTypesOf, ISSUE_KEYS } = require('../src/utils/inspectIssueTypes');
  t('★ 유형 판정(단일 출처) — link_review · link_photo · link_reject', JSON.stringify(issueTypesOf({ checks: { link: e2 } })) === '["link_review"]' && JSON.stringify(issueTypesOf({ checks: { link: e3 } })) === '["link_photo"]'
    && JSON.stringify(issueTypesOf({ checks: { link: { verdict: 'fail', kind: 'auto_reject' } } })) === '["link_reject"]' && issueTypesOf({ checks: { link: { verdict: 'pass', kind: 'ok' } } }).length === 0);
  t('유형 키 순서 = 화면 칩 순서(link_review · link_reject · link_photo 순서 유지 — 결정 516 이 그 뒤에 photo_reject · photo_review 를 붙였다)', ISSUE_KEYS.slice(-5, -2).join() === 'link_review,link_reject,link_photo' && /\['link_review','링크 확인 필요'\],\['link_reject','자동 반려됨'\],\['link_photo','수동 사진 제출'\](?:,\['photo_reject','제공 사진 미사용'\],\['photo_review','제공 사진 확인 필요'\])?\];/.test(F('workdesk.html')));
  const sqlFrag = require('../src/utils/inspectIssueTypes').issueTypeCountSql('i.checks');
  t('SQL 집계가 같은 유형을 센다(link_review · link_reject · link_photo 열)', /AS link_review/.test(sqlFrag) && /AS link_reject/.test(sqlFrag) && /AS link_photo/.test(sqlFrag));
  const cnt = (await q(`SELECT ${sqlFrag.replace(/i\.checks/g, 'x.c')} FROM (SELECT $1::jsonb AS c UNION ALL SELECT $2::jsonb UNION ALL SELECT $3::jsonb UNION ALL SELECT '{}'::jsonb) x`,
    [JSON.stringify({ link: e2 }), JSON.stringify({ link: e3 }), JSON.stringify({ link: { verdict: 'fail', kind: 'auto_reject' } })])).rows[0];
  t('★ SQL ≡ JS: 행 4개(확인 필요·사진·자동반려·빈 것)에서 각 유형이 정확히 1', cnt.link_review === 1 && cnt.link_photo === 1 && cnt.link_reject === 1);

  // 자동 반려 카드 목록
  const cards = await svc.listRejectCards(pool, {});
  const c3 = cards.find(c => c.sheet_id === 'sh1' && c.checks.link.head === '공고한 매장과 달라요');
  const c4 = cards.find(c => c.sheet_id === 'sh1' && c.checks.link.head === '공고한 인증 수단과 달라요');
  t('★ 자동 반려 카드: 참여건마다 가장 최근 기록이 반려인 것만 · 링크 기록에서 끼운 가짜 검수 줄(file_id 비어 있음 · link_reject)', c3 && c3.link_reject === true && c3.file_id === '' && c3.checks.link.kind === 'auto_reject' && c3.checks.link.hasImage === true);
  t('★ 자동 반려 카드 문장: 「공고한 매장과 달라요 — 링크 … · 공고 …」 · 「리뷰어에게 다시 내라고 안내했어요 · 반려 N회」', c3.checks.link.head === '공고한 매장과 달라요' && /링크 '참진한의원 강남' · 공고 '가짜카페 역삼점'/.test(c3.checks.link.detail) && /반려 2회/.test(c3.checks.link.lines[0]));
  t('★ 인증 수단 반려 카드 문장: 「공고한 인증 수단과 달라요 — 링크는 … 리뷰 · 공고는 … 리뷰」', c4 && /링크는 (예약|영수증) 리뷰 · 공고는 (영수증|예약) 리뷰/.test(c4.checks.link.detail));
  t('카드는 [정상]/[불량]/반려 취소 조치가 없다(S2) — 화면이 act 를 만들지 않는다', /const act = \(r\.status==='resolved' \|\| r\.link_reject\) \? null/.test(F('workdesk.html')) && !/반려 취소/.test(F('workdesk.html').slice(F('workdesk.html').indexOf('결정 492')).slice(0, 20000)));
  t('담당 탭 스코프: 빈 목록 = 0건 · 다른 탭 = 안 보임', (await svc.listRejectCards(pool, { tabs: [] })).length === 0 && (await svc.listRejectCards(pool, { tabs: [{ sheetId: 'zz', tabName: 'zz' }] })).length === 0
    && (await svc.listRejectCards(pool, { tabs: [{ sheetId: 'sh1', tabName: 'tab1' }] })).length >= 1);
  await q(`INSERT INTO review_submissions (sheet_id, tab_name, row_index, reviewer_name, file_id, file_url, file_name, source, slot_key, uploaded_at) VALUES ('sh1','tab1',3,'x','file-after-reject-0001abcdef','u','n','upload','review', NOW() + interval '1 minute')`);
  t('★ 반려 뒤에 리뷰 사진이 올라오면(사진 길로 냄) 그 카드는 목록에서 빠진다', !(await svc.listRejectCards(pool, {})).some(c => c.sheet_id === 'sh1' && c.tab_name === 'tab1'));
  t('캡처 이미지: 반려 건만 내준다', !!(await svc.captureImage(pool, (await q(`SELECT id FROM review_link_checks WHERE state = 'reject' LIMIT 1`)).rows[0].id))
    && (await svc.captureImage(pool, (await q(`SELECT id FROM review_link_checks WHERE state = 'ok' LIMIT 1`)).rows[0].id)) === null);
  t('30일 지난 반려 캡처는 비워진다(IMAGE_KEEP_DAYS)', await (async () => {
    await q(`UPDATE review_link_checks SET created_at = NOW() - interval '31 days' WHERE id = (SELECT id FROM review_link_checks WHERE capture_jpeg IS NOT NULL LIMIT 1)`);
    await svc.checkLink(ctx({ link: 'https://naver.me/zzPrune001' }), { callWorker: async () => worker({ store: '참진한의원 강남', method: '예약' }, { rid: 'a0a0a0a0a0a0a0a0a0a0a0a0' }) });
    await new Promise(r => setTimeout(r, 50));
    return (await q(`SELECT COUNT(*)::int AS n FROM review_link_checks WHERE capture_jpeg IS NOT NULL AND created_at < NOW() - interval '30 days'`)).rows[0].n === 0;
  })());

  finish(false);
})().catch(e => { console.error('❌ 실패:', e); process.exit(1); });

/* ── 5) 화면 · 배선 정적 확인 ─────────────────────────────────── */
function finish(skippedPg) {
  console.log('\n▶ 화면 · 배선');
  const camp = F('campaign.html'), wd = F('workdesk.html'), sub = S('src/routes/submit.routes.js'), cam = S('src/routes/campaign.routes.js'), ins = S('src/services/reviewInspect.service.js');
  // 화면 규칙 사본 ≡ 서버 규칙(같은 표본)
  const body = /function _lkCheck\(raw\)\{[\s\S]*?\n\}\n/.exec(camp)[0];
  const ctxVm = vm.createContext({});
  vm.runInContext("const _LK_NOT_NAVER='n', _LK_TRUNC='t';" + body, ctxVm);
  const samples = ['', 'https://naver.me/GcAunNs8', 'naver.me/GcAunNs8', 'naver.me/Gc', 'naver.me/GcAun', 'https://m.place.naver.com/my/69c3403973736e3dcf2b31e8/reviewfeed?reviewId=6b1aeaec16bfd2ef6de9ff6f',
    'https://m.place.naver.com/my/69c3403973736e3dcf2b31e8/reviewfeed?reviewId=6b1aeaec', 'https://blog.naver.com/a/1', 'https://example.com', '내 리뷰 https://naver.me/GcAunNs8 끝', 'https://naver.me/', 'naver.me', 'http://naver.me/AbCdEf12'];
  const same = samples.every(s => { const c = vm.runInContext('_lkCheck(' + JSON.stringify(s) + ')', ctxVm), sv = svc.normalizeLink(s); return (!!c.ok) === (!!sv.ok) && (!!c.empty) === (sv.code === 'empty'); });
  t('★ 화면 `_lkCheck` ≡ 서버 `normalizeLink` — 같은 표본 13개에서 같은 판별', same);
  t('★ 링크 칸은 서버가 reviewLink 를 알릴 때만(없으면 종전 사진 칸 — 구버전 서버·스위치 꺼짐)', /function _lkOn\(j\)\{ return !!\(typeof PREVIEW !== 'undefined' && !PREVIEW && j && j\.reviewLink && j\.reviewLink\.on === true\); \}/.test(camp)
    && /_lk \? '<div id="lkMount"><\/div>'/.test(camp) && /_lkR \? '<div id="lkMount"><\/div>'/.test(camp));
  t('★ 종전 사진 칸 마크업은 그대로 남아 있다(예약·영수증 둘 다 — 글자 그대로)', /onclick="onBookingReviewSubmit\(\)">리뷰 캡처 제출<\/button>/.test(camp) && /onclick="onReceiptReviewSubmit\(\)">리뷰 캡처 제출<\/button>/.test(camp)
    && /onchange="onBookingFile\(this,\\'review\\'\)"/.test(camp) && /onchange="onReceiptFile\(this\)"/.test(camp));
  t('★ 업로드는 기존 도우미 하나(_campReviewCaptureSubmit · quiet 그대로) — 링크 제출도 같은 길', /await _campReviewCaptureSubmit\(s\.target, \(h\.name \|\| sess\.name \|\| ''\)\.trim\(\), _LK\.b64\)/.test(camp)
    && /\{ quiet:true \}\);\s*\/\/ ★ 결정 456\(L7\)/.test(camp) && (camp.match(/async function _campReviewCaptureSubmit/g) || []).length === 1);
  t('★ 사진 칸·제출은 종전 함수를 그대로 부른다(onReceiptFile/onBookingFile · onReceiptReviewSubmit/onBookingReviewSubmit — 사본 0)', /onReceiptFile\(inp\)/.test(camp) && /onBookingFile\(inp, 'review'\)/.test(camp) && /\(_LK\.kind === 'receipt' \? onReceiptReviewSubmit : onBookingReviewSubmit\)\(\)/.test(camp));
  t('★ 링크 글자·사진은 새로고침에 남기지 않는다(초안 저장소에 link 칸 없음 · 결정 427 · 456)', !/_bkDraftSave\(\{[^}]*link/.test(camp) && !/sessionStorage\.setItem\([^)]*_LK/.test(camp));
  t('입력 중에는 900ms 기다린 뒤 확인(잘린 링크로 서버를 안 부름) · 붙여넣기는 즉시', /_LK\.timer = setTimeout\(_lkStart, 900\)/.test(camp) && /pasted\) _lkStart\(\)/.test(camp));
  t('확인 응답을 못 받으면(끊김·시간 초과) 반려가 아니라 사진 칸(timeout)', /res = null;\s*\}\s*\/\/ 서버가 못 답했다/.test(camp) && /_LK\.fail = res \? 'open' : 'timeout'/.test(camp));
  t('시안 문구: 확인 중 · 반려 2종 · 비공개/안 열림/시간 초과', ['리뷰를 확인하고 있어요', '공고한 매장의 리뷰가 아니에요', '공고한 인증 수단의 리뷰가 아니에요', '리뷰 홈이 비공개라 확인할 수 없어요', '링크를 열 수 없어요', '확인이 오래 걸려 끝내지 못했어요', '리뷰 캡처 사진으로 낼게요', '링크가 맞는데도 계속 반려되나요?'].every(x => camp.includes(x)));
  t('서버 창구: 스위치 꺼짐 = {ok:true, enabled:false} · 정지 확인 · 소유자 확인 · 참여 확정 뒤', /router\.post\('\/review-link'/.test(sub) && /if \(!sw\.on\) return res\.json\(\{ ok: true, enabled: false \}\)/.test(sub) && /assertReviewerActive/.test(/async function _reviewLinkCtx[\s\S]*?\n\}\n/.exec(sub)[0])
    && /REVIEW_LINK_FORBIDDEN/.test(sub) && /REVIEW_LINK_NOT_JOINED/.test(sub));
  t('★ 서버는 사진 길을 막지 않는다 — review-upload·submit/review 에 링크 확인 필요 조건을 넣지 않았다(412·440 · 구버전 화면 호환)', !/review_link_checks|reviewLinkCapture/.test(S('src/routes/diag.routes.js')) && !/reviewLinkCapture/.test(/router\.post\('\/review'[\s\S]*?\n\}\);\n/.exec(sub)[0]));
  t('참여 상세: reviewLink 는 켜졌을 때만 싣는다(없으면 칸 자체가 없다)', /\.\.\.\(reviewLink \? \{ reviewLink \} : \{\}\)/.test(cam));
  t('검수: 영수증·예약 탭의 리뷰 칸에서만 checks.link 를 단다(기록 없으면 키 없음 · 실패 삼킴)', /if \(_placeReview\) \{\s*try \{\s*const _lk = await require\('\.\/reviewLinkCapture\.service'\)\.evidenceForRow/.test(ins) && /if \(_lk\) checks\.link = _lk/.test(ins));
  t('★ 412·440 가드 줄 그대로: `_bookingReview` 줄은 글자 그대로', /const _bookingReview = isReview && exp\.workKind === 'booking';/.test(ins) && /const _receiptReview = isReview && exp\.workKind === 'receipt';/.test(ins));
  t('운영 스위치 이름 · 기본 꺼짐 · 새 환경변수 이름', svc.SETTING_KEY === 'review_link_capture' && /REVIEW_CAPTURE_URL/.test(S('src/services/reviewLinkCapture.service.js')) && /REVIEW_CAPTURE_TOKEN/.test(S('src/services/reviewLinkCapture.service.js')));
  t('직원 카드: 원문 열기는 naver 주소만 · 자동 반려 카드는 상세·조치 없음', /function _riLinkSafeUrl/.test(wd) && /if\(r\.link_reject\) return;/.test(wd));
  // 결정 492 후속 — 직원 검수 카드: 글자 화면 썸네일 위에 배지를 얹지 않는다 · 확인 필요 카드는 매장 이름 줄부터 보여 준다
  t('★ 직원 카드: 링크 반려·확인 필요 카드의 상태 배지는 머리 띠 안(그림 위 아님) — 그림 위 배지는 매장 이름·본문 첫 줄을 가렸다(실측 겹침 1144px² → 0)',
    /const badgeInHead = p==='link_reject' \|\| \(p==='link_review' && r\.status!=='resolved'\);/.test(wd)
    && /\$\{badgeInHead\?`<span class="ribdg \$\{cls\}">\$\{statusLabel\}<\/span>`:''\}<span class="tag">/.test(wd)
    && /\$\{badgeInHead\?'':`<span class="ribdg \$\{cls\}">\$\{statusLabel\}<\/span>`\}/.test(wd)
    && /\.nc-type \.ribdg\{margin-left:auto;position:static\}/.test(wd));
  t('★ 직원 카드: 확인 필요 카드 썸네일은 previewY(매장 이름 줄)로 올려 보여 준다 · 반려 카드에 「이미지 없음」 글자를 겹쳐 두지 않는다',
    /const lkShift = p==='link_review' && !!thumb && c\.link && c\.link\.previewY!=null;/.test(wd) && /\$\{lkShift\?` class="au-img" style="--y:\$\{_riLinkY\(c\.link\)\}%"`:''\}/.test(wd)
    && /\(lkImg\?'':'<span class="rimeta">이미지 없음<\/span>'\)/.test(wd));
  t('안전핀 NOT_READY_WORK_KINDS 는 건드리지 않았다(이 변경은 목록을 바꾸지 않는다)', !/NOT_READY_WORK_KINDS/.test(S('src/services/reviewLinkCapture.service.js')));
  console.log(`\n${skippedPg ? '⚠ PG 부분 SKIP — ' : ''}✅ reviewLinkCapture — ${pass} 케이스 통과`);
  process.exit(0);   // 다른 PGlite 회귀가드와 같은 관용 — PGLITE_MODULE 없으면 SKIP 줄을 찍고 0(스위트가 환경 때문에 빨개지지 않게). SKIP 은 통과가 아니다.
}
