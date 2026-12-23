/**
 * reviewLinkWorkboard.test.js — 작업표 「리뷰링크」 칸 (영수증·예약 리뷰 · 결정 503 · 결정 492 후속)
 * 실행: PGLITE_MODULE=$(node -e "console.log(require.resolve('@electric-sql/pglite'))") node tests/reviewLinkWorkboard.test.js
 *   - 설치된 @electric-sql/pglite 가 있으면 자동으로 쓴다. 없고 PGLITE_MODULE 도 없으면 DB 부분은 SKIP(SKIP 은 통과가 아니다).
 *
 * ① 어느 링크를 보이나 — 그 줄의 제출(가장 최근 리뷰 사진을 낸 시각) 이전의 가장 최근 확인 · state ok/review 만 · 줄을 잡은 신청의 기록만
 * ② 비우는 경우 — reject · unavailable(비공개로 사진 제출) · 제출 전 · 허용 호스트 아님 · 수식/스크립트 모양
 * ③ 영수증·예약 작업만 — 다른 작업은 칸 선언 자체가 없다(null)
 * ④ 묶음 조회 — 줄 수와 상관없이 쿼리 2번(N+1 금지) · 실패하면 작업표는 정상(칸만 빔)
 * ⑤ 화면 — 칸 위치(리뷰 칸 바로 뒤) · 다른 작업 불변 · 엑셀(gCellDisp → downloadWorkdeskXlsx) 포함 · 수식 주입 방어
 * ★ 외부 호출 0.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0; const failed = [];
const t = (name, cond) => { if (cond) { pass++; console.log('  ✓ ' + name); } else { failed.push(name); console.log('  ✗ ' + name); } };
const SERVER = path.join(__dirname, '..');
const S = p => fs.readFileSync(path.join(SERVER, p), 'utf8');
const HTML = fs.readFileSync(path.join(SERVER, '..', 'frontend', 'workdesk.html'), 'utf8');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-review-link-workboard';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';
function summary(skipped) {
  console.log(failed.length ? `\n❌ ${failed.length}건 실패:\n  - ${failed.join('\n  - ')}` : `\n${skipped ? '⚠ 일부 SKIP — ' : ''}✅ reviewLinkWorkboard — ${pass} 케이스 통과`);
  process.exit(failed.length ? 1 : 0);
}

(async () => {
  const svc = require('../src/services/reviewLinkCapture.service');

  /* ── 순수 함수 ───────────────────────────────────────────────── */
  console.log('▶ ① 보여 줄 주소 고르기 · 허용 호스트');
  t('safeReviewUrl 이 export 된다', typeof svc.safeReviewUrl === 'function');
  t('pickRowLink 가 export 된다', typeof svc.pickRowLink === 'function');
  t('reviewLinksForTab 이 export 된다', typeof svc.reviewLinksForTab === 'function');
  if (typeof svc.safeReviewUrl === 'function' && typeof svc.pickRowLink === 'function') {
    const ok = (u) => svc.safeReviewUrl(u) === u;
    t('naver.me 공유 링크 허용', ok('https://naver.me/AbCdEf12'));
    t('m.place.naver.com 리뷰 피드 허용', ok('https://m.place.naver.com/my/5f1e2d3c4b5a69788796a5b4/reviewfeed?reviewId=0123456789abcdef01234567'));
    t('http 도 허용(네이버 호스트일 때)', ok('http://naver.me/AbCdEf12'));
    t('★ 네이버가 아닌 호스트 = 빈 값', svc.safeReviewUrl('https://evil.example.com/naver.me/abc') === '');
    t('★ 호스트 위장(naver.me.evil.com · evilnaver.me) = 빈 값', svc.safeReviewUrl('https://naver.me.evil.com/a') === '' && svc.safeReviewUrl('https://evilnaver.me/a') === '');
    t('★ 로그인 정보가 든 주소(naver.me@evil) = 빈 값', svc.safeReviewUrl('https://naver.me@evil.com/a') === '' && svc.safeReviewUrl('https://u:p@naver.me/a') === '');
    t('★ 수식 주입 모양(= + - @ 로 시작) = 빈 값', ['=HYPERLINK("http://x")', '+cmd|x', '-2+3', '@SUM(1)'].every(v => svc.safeReviewUrl(v) === ''));
    t('★ javascript: · data: · ftp: = 빈 값', ['javascript:alert(1)', 'data:text/html,x', 'ftp://naver.me/abc'].every(v => svc.safeReviewUrl(v) === ''));
    t('공백·따옴표·꺾쇠가 든 주소 = 빈 값', ['https://naver.me/a b', 'https://naver.me/a"b', 'https://naver.me/a<b'].every(v => svc.safeReviewUrl(v) === ''));
    t('빈 값·null·숫자 = 빈 값', svc.safeReviewUrl('') === '' && svc.safeReviewUrl(null) === '' && svc.safeReviewUrl(123) === '');
    const P = svc.pickRowLink;
    t('ok → 리뷰어가 낸 공유 링크 그대로', JSON.stringify(P({ state: 'ok', link: 'https://naver.me/AbCdEf12', final_url: 'https://m.place.naver.com/x' })) === JSON.stringify({ url: 'https://naver.me/AbCdEf12', state: 'ok' }));
    t('review → 보이되 state=review', (P({ state: 'review', link: 'https://naver.me/AbCdEf12', final_url: '' }) || {}).state === 'review');
    t('공유 링크가 없으면 final_url 을 쓴다', (P({ state: 'ok', link: '', final_url: 'https://m.place.naver.com/my/5f1e2d3c4b5a69788796a5b4/reviewfeed?reviewId=0123456789abcdef01234567' }) || {}).url.indexOf('m.place.naver.com') > 0);
    t('공유 링크가 허용 호스트가 아니면 final_url 로 넘어간다', (P({ state: 'ok', link: 'https://evil.example.com/x', final_url: 'https://naver.me/AbCdEf12' }) || {}).url === 'https://naver.me/AbCdEf12');
    t('둘 다 허용 밖이면 null', P({ state: 'ok', link: 'https://evil.example.com/x', final_url: '=1+1' }) === null);
    t('★ reject → null', P({ state: 'reject', link: 'https://naver.me/AbCdEf12', final_url: '' }) === null);
    t('★ unavailable(비공개로 사진 제출) → null', P({ state: 'unavailable', link: 'https://naver.me/AbCdEf12', final_url: '' }) === null);
    t('기록이 없으면 null', P(null) === null && P(undefined) === null);
  }

  /* ── DB 부분 ─────────────────────────────────────────────────── */
  let PGlite = null;
  try { PGlite = require(process.env.PGLITE_MODULE || '@electric-sql/pglite').PGlite; } catch (_) { PGlite = null; }
  if (!PGlite) { console.log('\nSKIP PGlite 부분(@electric-sql/pglite 없음) — SKIP 은 통과가 아니다'); await runStatic(); return summary(true); }
  const db0 = new PGlite();
  const strip = sql => sql.replace(/CREATE EXTENSION[^;]*;/gi, '').replace(/CREATE INDEX[^;]*gin_trgm_ops[^;]*;/gi, '');
  const dir = path.join(SERVER, 'migrations');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    const sql = fs.readFileSync(path.join(dir, f), 'utf8');
    try { await db0.exec(sql); } catch (_) { try { await db0.exec(strip(sql)); } catch (_) { /* 이 시험과 무관한 파일 */ } }
  }
  await db0.exec('ALTER TABLE campaign_applications DISABLE TRIGGER ALL');   // 외래키 없이 가짜 신청만 넣는다
  let queries = 0;
  const pool = { query: async (sql, p) => { queries++; const r = await db0.query(sql, p || []); return { rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length }; } };
  const q = (s, p) => db0.query(s, p || []);
  const SH = 'shW', TAB = '영수증탭', BTAB = '예약탭', OTAB = '일반탭';
  const app = async (poolId, bookingId, status = 'submitted') => (await q(
    `INSERT INTO campaign_applications (campaign_id, applicant_name, status, submitted_at, receipt_pool_id, booking_slot_id) VALUES ('c1', 'x', $1, NOW(), $2, $3) RETURNING id`,
    [status, poolId, bookingId])).rows[0].id;
  const rp = async (tab, seq) => (await q(`INSERT INTO receipt_pool (work_order_id, sheet_id, tab_name, seq, pool_seq, file_id) VALUES ('w', $1, $2, $3::int, $3::int, 'rf' || $1 || $2 || $3::text) RETURNING id`, [SH, tab, seq])).rows[0].id;
  const bs = async (tab, seq) => (await q(`INSERT INTO booking_slots (work_order_id, sheet_id, tab_name, seq, slot_date, date_seq) VALUES ('w', $1, $2, $3::int, '2026-12-20', $3::int) RETURNING id`, [SH, tab, seq])).rows[0].id;
  const chk = (appId, tab, row, state, link, finalUrl, at) => q(
    `INSERT INTO review_link_checks (application_id, sheet_id, tab_name, row_index, link, final_url, state, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::timestamptz)`,
    [appId, SH, tab, row, link, finalUrl || '', state, at]);
  const sub = (tab, row, at, slot = 'review') => q(
    `INSERT INTO review_submissions (sheet_id, tab_name, row_index, reviewer_name, file_id, file_name, source, slot_key, uploaded_at) VALUES ($1,$2,$3,'x',$4,'n','upload',$5,$6::timestamptz)`,
    [SH, tab, row, 'file-' + tab + '-' + row + '-' + Math.random().toString(36).slice(2) + 'abcdefghij', slot, at]);

  console.log('\n▶ ② 영수증 작업표 — 어느 링크가 보이나');
  {
    // 줄 1: ok 확인 뒤 제출 → 보임
    const p1 = await rp(TAB, 1), a1 = await app(p1, null);
    await chk(a1, TAB, 1, 'ok', 'https://naver.me/AAAAAA11', 'https://m.place.naver.com/x', '2026-12-10T10:00:00Z');
    await sub(TAB, 1, '2026-12-10T10:05:00Z');
    // 줄 2: 확인 필요(review) → 보임(state=review)
    const p2 = await rp(TAB, 2), a2 = await app(p2, null);
    await chk(a2, TAB, 2, 'review', 'https://naver.me/BBBBBB22', '', '2026-12-10T10:00:00Z');
    await sub(TAB, 2, '2026-12-10T10:05:00Z');
    // 줄 3: 자동 반려 뒤 다시 ok(두 번째 확인이 제출에 쓰인 것) → 두 번째
    const p3 = await rp(TAB, 3), a3 = await app(p3, null);
    await chk(a3, TAB, 3, 'reject', 'https://naver.me/CCCCCC33', '', '2026-12-10T10:00:00Z');
    await chk(a3, TAB, 3, 'ok', 'https://naver.me/DDDDDD44', '', '2026-12-10T10:02:00Z');
    await sub(TAB, 3, '2026-12-10T10:05:00Z');
    // 줄 4: 비공개 → 사진으로 제출(unavailable) → 빈칸
    const p4 = await rp(TAB, 4), a4 = await app(p4, null);
    await chk(a4, TAB, 4, 'unavailable', 'https://naver.me/EEEEEE55', '', '2026-12-10T10:00:00Z');
    await sub(TAB, 4, '2026-12-10T10:05:00Z');
    // 줄 5: 자동 반려 → 링크 길을 접고 사진 제출(반려가 가장 최근) → 빈칸
    const p5 = await rp(TAB, 5), a5 = await app(p5, null);
    await chk(a5, TAB, 5, 'reject', 'https://naver.me/FFFFFF66', '', '2026-12-10T10:00:00Z');
    await sub(TAB, 5, '2026-12-10T10:05:00Z');
    // 줄 6: ok 확인만 있고 아직 제출 전 → 빈칸(낸 적 없는 링크를 제출처럼 보이지 않는다)
    const p6 = await rp(TAB, 6), a6 = await app(p6, null);
    await chk(a6, TAB, 6, 'ok', 'https://naver.me/GGGGGG77', '', '2026-12-10T10:00:00Z');
    // 줄 7: 사진을 낸 뒤(다른 탭에서) 한 새 확인(비공개)은 이미 낸 제출에 붙지 않는다 → 앞의 ok
    const p7 = await rp(TAB, 7), a7 = await app(p7, null);
    await chk(a7, TAB, 7, 'ok', 'https://naver.me/HHHHHH88', '', '2026-12-10T10:00:00Z');
    await sub(TAB, 7, '2026-12-10T10:05:00Z');
    await chk(a7, TAB, 7, 'unavailable', 'https://naver.me/IIIIII99', '', '2026-12-10T10:30:00Z');
    // 줄 8: 제출 뒤의 확인만 있다 → 빈칸(뒤의 확인을 끌어다 붙이지 않는다)
    const p8 = await rp(TAB, 8), a8 = await app(p8, null);
    await sub(TAB, 8, '2026-12-10T10:05:00Z');
    await chk(a8, TAB, 8, 'ok', 'https://naver.me/JJJJJJ00', '', '2026-12-10T11:00:00Z');
    // 줄 9: 이 줄에 앞서 있던 다른 신청(만료)의 ok 기록 — 지금 줄을 잡은 신청의 것이 아니면 보이지 않는다
    const p9 = await rp(TAB, 9), a9old = await app(p9, null, 'expired'), a9 = await app(p9, null);
    await chk(a9old, TAB, 9, 'ok', 'https://naver.me/OLDOLD99', '', '2026-12-09T10:00:00Z');
    await sub(TAB, 9, '2026-12-10T10:05:00Z');
    // 줄 10: 링크는 허용 호스트가 아님(옛 기록 오염 가정) · final_url 도 없음 → 빈칸
    const p10 = await rp(TAB, 10), a10 = await app(p10, null);
    await chk(a10, TAB, 10, 'ok', 'https://evil.example.com/a', '', '2026-12-10T10:00:00Z');
    await sub(TAB, 10, '2026-12-10T10:05:00Z');
    // 줄 11: 공유 링크가 없고 final_url 만 있음 → final_url
    const p11 = await rp(TAB, 11), a11 = await app(p11, null);
    await chk(a11, TAB, 11, 'ok', '', 'https://m.place.naver.com/my/5f1e2d3c4b5a69788796a5b4/reviewfeed?reviewId=0123456789abcdef01234567', '2026-12-10T10:00:00Z');
    await sub(TAB, 11, '2026-12-10T10:05:00Z');
    // 줄 12: 사진을 두 번 냄(재제출) — 가장 최근 제출 이전의 가장 최근 확인
    const p12 = await rp(TAB, 12), a12 = await app(p12, null);
    await chk(a12, TAB, 12, 'unavailable', 'https://naver.me/KKKKKK12', '', '2026-12-10T10:00:00Z');
    await sub(TAB, 12, '2026-12-10T10:05:00Z');
    await chk(a12, TAB, 12, 'ok', 'https://naver.me/LLLLLL12', '', '2026-12-10T12:00:00Z');
    await sub(TAB, 12, '2026-12-10T12:05:00Z');
    // 줄 13: 구매 캡처 등 다른 칸 사진(slot_key 다름)만 냈다 → 리뷰 제출 아님 → 빈칸
    const p13 = await rp(TAB, 13), a13 = await app(p13, null);
    await chk(a13, TAB, 13, 'ok', 'https://naver.me/MMMMMM13', '', '2026-12-10T10:00:00Z');
    await sub(TAB, 13, '2026-12-10T10:05:00Z', 'order_capture');
    // 줄 14: 다른 작업표 같은 줄 번호 — 섞이지 않는다
    await rp('다른탭', 14);

    queries = 0;
    const out = await svc.reviewLinksForTab(pool, { sheetId: SH, tabName: TAB });
    t('★ 쿼리는 줄 수와 무관하게 2번(해당 탭 판정 1 + 묶음 조회 1 · N+1 아님)', queries === 2);
    t('영수증 작업표는 칸이 선언된다(null 아님 · 조회 실패 아님)', out && out.unavailable === false && out.bySeq instanceof Map);
    const g = (n) => out && out.bySeq.get(n);
    t('줄1 ok → 공유 링크', g(1) && g(1).url === 'https://naver.me/AAAAAA11' && g(1).state === 'ok');
    t('줄2 review → 보임 · state=review', g(2) && g(2).url === 'https://naver.me/BBBBBB22' && g(2).state === 'review');
    t('★ 줄3 반려 뒤 ok → 제출에 쓴 두 번째 링크', g(3) && g(3).url === 'https://naver.me/DDDDDD44');
    t('★ 줄4 비공개(unavailable) → 빈칸', !g(4));
    t('★ 줄5 마지막이 자동 반려 → 빈칸', !g(5));
    t('★ 줄6 확인만 하고 제출 전 → 빈칸', !g(6));
    t('★ 줄7 제출 뒤의 새 확인(비공개)은 붙지 않는다 → 제출 전의 ok', g(7) && g(7).url === 'https://naver.me/HHHHHH88');
    t('★ 줄8 제출 뒤의 확인만 있으면 빈칸', !g(8));
    t('★ 줄9 지금 줄을 잡은 신청의 기록이 아니면(앞 신청) 빈칸 — 남의 링크가 새 사람 줄에 붙지 않는다', !g(9));
    t('★ 줄10 허용 호스트가 아닌 주소 → 빈칸', !g(10));
    t('줄11 공유 링크 없음 → final_url', g(11) && g(11).url.indexOf('https://m.place.naver.com/my/') === 0);
    t('줄12 재제출 → 가장 최근 제출 이전의 가장 최근 확인(ok)', g(12) && g(12).url === 'https://naver.me/LLLLLL12');
    t('★ 줄13 리뷰 사진이 아닌 칸(slot) 제출은 리뷰 제출이 아니다 → 빈칸', !g(13));
    t('다른 작업표의 줄은 섞이지 않는다', !g(14));
    t('보이는 줄은 1·2·3·7·11·12 여섯 줄뿐', [...out.bySeq.keys()].sort((a, b) => a - b).join(',') === '1,2,3,7,11,12');

    // 원본 규칙(evidenceForRow)과 같은 줄을 같은 기록으로 고른다
    const ev1 = await svc.evidenceForRow(pool, { sheetId: SH, tabName: TAB, rowIndex: 3, fileId: (await q(`SELECT file_id FROM review_submissions WHERE tab_name=$1 AND row_index=3`, [TAB])).rows[0].file_id });
    t('★ 결정 492 evidenceForRow 와 같은 기록을 고른다(줄3)', ev1 && ev1.link === g(3).url && ev1.kind === 'ok');
  }

  console.log('\n▶ ③ 예약 작업표 · 다른 작업은 칸이 없다');
  {
    const s1 = await bs(BTAB, 1), a1 = await app(null, s1);
    await chk(a1, BTAB, 1, 'ok', 'https://naver.me/BKBKBK11', '', '2026-12-11T10:00:00Z');
    await sub(BTAB, 1, '2026-12-11T10:05:00Z');
    const out = await svc.reviewLinksForTab(pool, { sheetId: SH, tabName: BTAB });
    t('예약 작업표도 같은 규칙으로 보인다', out && out.bySeq.get(1) && out.bySeq.get(1).url === 'https://naver.me/BKBKBK11');
    const none = await svc.reviewLinksForTab(pool, { sheetId: SH, tabName: OTAB });
    t('★ 영수증·예약이 아닌 작업표 = null(칸 선언 없음 → 다른 종류 불변)', none === null);
    // 영수증 작업표인데 링크 기록이 아직 하나도 없다 → 칸은 있고 모든 줄이 빈칸
    await rp('빈영수증', 1);
    const empty = await svc.reviewLinksForTab(pool, { sheetId: SH, tabName: '빈영수증' });
    t('영수증 작업표 + 링크 기록 0건 = 칸은 선언 · 값은 모두 빈칸', empty && empty.unavailable === false && empty.bySeq.size === 0);
  }

  console.log('\n▶ ④ 조회가 실패하면 — 작업표는 정상 · 칸만 빔');
  {
    let n = 0;
    const failSecond = { query: async (sql, p) => { n++; if (n === 2) throw new Error('boom'); return pool.query(sql, p); } };
    const r2 = await svc.reviewLinksForTab(failSecond, { sheetId: SH, tabName: TAB });
    t('★ 묶음 조회 실패 → 던지지 않고 {unavailable:true, 빈 줄}', r2 && r2.unavailable === true && r2.bySeq.size === 0);
    const failFirst = { query: async () => { throw new Error('no table'); } };
    const r1 = await svc.reviewLinksForTab(failFirst, { sheetId: SH, tabName: TAB });
    t('★ 해당 탭 판정 실패 → null(칸을 싣지 않는다 = 종전 표)', r1 === null);
    t('sheetId/tabName 이 없으면 null', (await svc.reviewLinksForTab(pool, {})) === null);
  }

  await runStatic();
  summary(false);

  /* ── 서버·화면 배선 ───────────────────────────────────────────── */
  async function runStatic() {
    console.log('\n▶ ⑤ 서버 배선 (trackB.service.workdeskTab)');
    const SVC = S('src/services/trackB.service.js');
    const wd0 = SVC.indexOf('async function workdeskTab(');
    const wd = SVC.slice(wd0, SVC.indexOf('\nasync function _isTabColumn') > wd0 ? SVC.indexOf('\n// 시트 컬럼(col:<헤더>) 편집 허용 검증') : undefined);
    t('내부 화면(showEdits)에서만 묶음 조회', /if \(showEdits\) \{[^}]{0,200}reviewLinksForTab\(db, \{ sheetId, tabName \}\)/.test(wd));
    t('줄마다 reviewLink(주소) · reviewLinkReview(확인 필요일 때만)를 싣는다', /syn\.reviewLink = lk\.url/.test(wd) && /syn\.reviewLinkReview = true/.test(wd));
    t('응답에 reviewLinkColumn 선언(내부 응답 · 업체 응답엔 없음)', /res\.reviewLinkColumn = \{ key: '__reviewLink', label: '리뷰링크'/.test(wd) && wd.indexOf('res.reviewLinkColumn') < wd.indexOf('res.todayProgress = _tpAdvertiserLens(') && wd.indexOf('res.reviewLinkColumn') > wd.indexOf('res.cashReceiptColumn'));
    t('조회는 줄 루프 밖(루프 안에서 부르지 않는다 = N+1 아님)', wd.indexOf('reviewLinksForTab(') < wd.indexOf('syn.filled = _isFilledRow(syn)'));
    t('저장하는 곳이 없다(INSERT/UPDATE 없음)', !/reviewLink[\s\S]{0,300}(INSERT|UPDATE)/.test(S('src/services/reviewLinkCapture.service.js').slice(S('src/services/reviewLinkCapture.service.js').indexOf('async function reviewLinksForTab'), S('src/services/reviewLinkCapture.service.js').indexOf('module.exports'))));

    console.log('\n▶ ⑥ 화면 (workdesk.html) — 실제 함수를 꺼내 돌린다');
    const grab = (name) => { const i = HTML.indexOf(`function ${name}(`); assert.ok(i > 0, name); for (let k = HTML.indexOf('{', i), d = 0; ; k++) { if (HTML[k] === '{') d++; else if (HTML[k] === '}') { d--; if (!d) return HTML.slice(i, k + 1); } } };
    const grabConst = (name) => { const m = HTML.match(new RegExp(`const ${name}=[^;]+;`)); assert.ok(m, name); return m[0]; };
    const ctx = { STATE: { wd: null, role: 'admin' }, String, Number, RegExp, Map, Set, encodeURIComponent, esc: (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') };
    vm.createContext(ctx);
    const pieces = [
      "const _CASH_RECEIPT_COL='__cashReceiptStatus';const _PURCHASE_QTY_COL='__purchaseQty';const _FEE_DEPOSIT_COL='__feeDeposit';",
      grabConst('_REVIEW_LINK_COL'), grab('_feeDepositPaidHeader'), grab('_rlUrl'), grab('_rlShown'), grab('_rlCellHtml'), grab('_rlInsertCol'), grabConst('_PHOTO_COL'), grab('_pbInsertCol'), grabConst('_BLOG_CHECK_COL'), grab('_bcInsertCol'), grab('_gridSheetCols'), grab('_colLabel'),
      grab('_workdeskXlsxValue'), 'function _gridVal(h,raw){return raw==null?"":String(raw);} function _gridEditVal(h,raw){return raw==null?"":String(raw);} function _workdeskStatusKind(){return "";} function _workboardDisplayName(){return "";} function _isWorkboardProductHeader(){return false;} function _fmtPhone(v){return v;} function _cashReceiptDisplay(){return "";} function _purchaseQtyDisplay(){return "";}',
      grab('gCellDisp'), grab('gFilterValues'), 'function _isClassifyCol(){return false;} function _clsNeedsCheck(){return false;} const _CLS_NOORDER="(미분류)";',
    ].join('\n');
    let loaded = true;
    try { vm.runInContext(pieces, ctx); } catch (e) { loaded = false; console.log('   (화면 함수 추출 실패: ' + e.message + ')'); }
    t('화면 함수들이 존재한다(_REVIEW_LINK_COL · _rlUrl · _rlShown · _rlCellHtml)', loaded);
    if (loaded) {
      const H = ['번호', '수취인', '결제금액', '리뷰', '입금일', '메모'];
      ctx.STATE.wd = { headers: H, statusCols: { submit: '리뷰', paid: '입금일' }, reviewLinkColumn: { key: '__reviewLink', label: '리뷰링크' } };
      const keys = vm.runInContext('_gridSheetCols(STATE.wd,STATE.wd.headers)', ctx).map(c => c.key);
      t('★ 칸은 리뷰 칸 바로 뒤', keys.indexOf('__reviewLink') === keys.indexOf('리뷰') + 1, keys.join(','));
      t('이름표 = 리뷰링크', vm.runInContext("_colLabel('__reviewLink')", ctx) === '리뷰링크');
      t('원래 시트 칸 순서는 그대로', H.every((h, i) => keys.filter(k => k !== '__reviewLink').indexOf(h) === i));
      ctx.STATE.wd = { headers: H, statusCols: { submit: '리뷰완료' }, reviewLinkColumn: { key: '__reviewLink', label: '리뷰링크' } };
      const k2 = vm.runInContext('_gridSheetCols(STATE.wd,STATE.wd.headers)', ctx).map(c => c.key);
      t('리뷰 칸을 못 찾으면 시트 칸 맨 뒤', k2[k2.length - 1] === '__reviewLink');
      ctx.STATE.wd = { headers: H, statusCols: { submit: '리뷰' }, purchaseQtyColumn: { key: '__purchaseQty' }, reviewLinkColumn: { key: '__reviewLink', label: '리뷰링크' } };
      const k3 = vm.runInContext('_gridSheetCols(STATE.wd,STATE.wd.headers)', ctx).map(c => c.key);
      t('구매수량 칸과 함께여도 리뷰링크는 리뷰 칸 바로 뒤', k3.indexOf('__reviewLink') === k3.indexOf('리뷰') + 1 && k3.includes('__purchaseQty'), k3.join(','));
      ctx.STATE.wd = { headers: H, statusCols: { submit: '리뷰' } };
      const k4 = vm.runInContext('_gridSheetCols(STATE.wd,STATE.wd.headers)', ctx).map(c => c.key);
      t('★ 다른 작업(칸 선언 없음) = 종전 표 그대로', k4.join(',') === H.join(','));
      ctx.STATE.wd = { headers: H, statusCols: { submit: '리뷰' }, reviewLinkColumn: { key: '__reviewLink' } }; ctx.STATE.role = 'advertiser';
      t('★ 업체(advertiser) 화면에는 칸이 서지 않는다(서버가 안 줘도 화면이 한 번 더 막는다)', !vm.runInContext('_gridSheetCols(STATE.wd,STATE.wd.headers)', ctx).some(c => c.key === '__reviewLink'));
      ctx.STATE.role = 'admin';

      t('표시값(엑셀·필터·복사) = 주소', vm.runInContext("gCellDisp({reviewLink:'https://naver.me/AbCdEf12'},'__reviewLink')", ctx) === 'https://naver.me/AbCdEf12');
      t('값 없는 줄 = 빈칸', vm.runInContext("gCellDisp({},'__reviewLink')", ctx) === '');
      t('★ 수식·스크립트 모양이 서버를 통과해 와도 화면은 빈칸으로 접는다', ['=HYPERLINK("http://x")', '+1', '-1', '@A1', 'javascript:alert(1)'].every(v => { ctx.__v = v; return vm.runInContext("gCellDisp({reviewLink:__v},'__reviewLink')", ctx) === ''; }));
      t('엑셀: 주소는 그대로 · 수식 모양은 앞에 \' 로 고정(기존 방어 재사용)', vm.runInContext("_workdeskXlsxValue('https://naver.me/AbCdEf12')", ctx) === 'https://naver.me/AbCdEf12' && vm.runInContext("_workdeskXlsxValue('=1+1')", ctx) === "'=1+1");
      t('필터: 값 있음 = 「링크 있음」 한 묶음(주소마다 따로 나열하지 않는다)', vm.runInContext("gFilterValues({reviewLink:'https://naver.me/AbCdEf12'},'__reviewLink')", ctx).join() === '링크 있음' && vm.runInContext("gFilterValues({},'__reviewLink')", ctx).join() === '');

      const cell = vm.runInContext("_rlCellHtml({reviewLink:'https://naver.me/AbCdEf12'})", ctx);
      t('칸 = 새 창으로 열리는 링크(target=_blank · rel=noopener noreferrer) · 글자 「리뷰 열기」', /<a [^>]*href="https:\/\/naver\.me\/AbCdEf12"[^>]*target="_blank"[^>]*rel="noopener noreferrer"[^>]*>리뷰 열기<\/a>/.test(cell));
      t('★ 전체 주소는 툴팁(title)', /title="https:\/\/naver\.me\/AbCdEf12"/.test(cell));
      t('★ 링크 옆 ↗ 화살표를 넣지 않는다(디자인 금지)', !/[↗➚⬈]/.test(cell) && !/[↗➚⬈]/.test(grab('_rlCellHtml')));
      t('행 눌림이 칸 선택으로 번지지 않게 stopPropagation', /onclick="event\.stopPropagation\(\)"/.test(cell));
      const rvCell = vm.runInContext("_rlCellHtml({reviewLink:'https://naver.me/AbCdEf12',reviewLinkReview:true})", ctx);
      t('확인 필요(review)이면 같은 글자 그대로 클래스만 review(글자를 더하지 않는다 — 줄마다 칸 정렬이 흔들리지 않게) · 툴팁에 안내', /class="grlink review"/.test(rvCell) && />리뷰 열기<\/a>$/.test(rvCell) && /확인 필요/.test(rvCell.match(/title="[^"]*"/)[0]) && !/class="grlink review"/.test(cell));
      t('값 없음 = 빈 글자', vm.runInContext("_rlCellHtml({})", ctx) === '');
      t('따옴표가 든 주소가 와도 속성 밖으로 못 나간다(이스케이프)', !/href="[^"]*"[^>]*onmouseover/.test(vm.runInContext("_rlCellHtml({reviewLink:'https://naver.me/a\" onmouseover=\"x'})", ctx)));
    }

    console.log('\n▶ ⑦ 배선 · 엑셀');
    t('rowHtml 에 reviewLink 칸 분기(읽기 전용 gstatuslock · data-val=주소 → 셀 복사가 주소를 낸다)', /c\.kind==='reviewLink'\)\{[\s\S]{0,900}gstatuslock[\s\S]{0,500}data-val="\$\{esc\(/.test(HTML));
    t('buildGrid 의 칸 목록은 _gridSheetCols 를 쓴다(엑셀 내려받기가 보이는 열 gVCols 를 그대로 쓴다)', /\.\.\._gridSheetCols\(wd,H\)/.test(HTML) && /const cols=STATE\.gVCols\|\|\[\]/.test(HTML.slice(HTML.indexOf('function downloadWorkdeskXlsx'), HTML.indexOf('function downloadWorkdeskXlsx') + 400)));
    t('엑셀 값은 gCellDisp 한 곳(사본 0)', /rows\.forEach\(row=>data\.push\(cols\.map\(c=>_workdeskXlsxValue\(gCellDisp\(row,c\.key\)\)\)\)\)/.test(HTML));
    t('자동 열 폭: 주소 길이가 아니라 「리뷰 열기」 글자 폭으로 잰다', /_rlShown\(r\)/.test(HTML.slice(HTML.indexOf('function _gridAutoColumnWidths'), HTML.indexOf('function _gridAutoColumnWidths') + 600)));
    t('_isCtrCol 에 새 칸(가운데 정렬)', /h===_REVIEW_LINK_COL/.test(HTML.slice(HTML.indexOf('function _isCtrCol'), HTML.indexOf('function _isCtrCol') + 300)));
    t('CSS: 링크 글자색+밑줄(.grlink) · 확인 필요 = 주황 점선', /\.grlink\{[^}]*text-decoration:underline/.test(HTML) && /\.grlink\.review\{[^}]*#B45309[^}]*dotted/.test(HTML));
  }
})().catch(e => { console.error('❌ 예외:', e && e.stack || e); failed.push('예외: ' + (e && e.message)); summary(false); });
