/**
 * blogNotice.test.js — 블로그체험단 5단계(결정 521 · migration 252): 블로거 안내 자동화(구매일 당일 · 만료 · 추가금 기한 전날 · 입금 완료) — 1:1 문의함 + 알림톡(가짜 공급자)
 * 실행: PGLITE_MODULE=… node tests/blogNotice.test.js   (실제 SQL 은 PGlite 가 있을 때만 · 없으면 순수 구간만)
 *
 *  ① 순수: 시간대(9/10시~21시 KST) · 중복 방지 키 · 문구(1:1 · 알림톡 변수) · 환경 판정(운영만) · 테스트 번호
 *  ② 실제 SQL(PGlite · 저장소 migrations 그대로): 종류별 후보 · 시각 경계 · 한 번만(재실행·동시 실행) · 이미 낸 줄·기한 지난 차수 제외 · 밤 보류 · 금액 구성 = 입금 기록
 *  ③ 알림톡 fail-soft: 스위치 꺼짐/템플릿 없음 = 1:1 만 · 숨김 공고·테스트 번호 = 알림톡 0 · 일일 상한 · 실패 3번까지 · 시간 초과(unknown)는 다시 보내지 않는다
 *  ④ 배선(소스 고정): 크론 · REQUIRED_SCHEMA · 마이그레이션 더하기만 · 운영 아님 = DB·공급자 0
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const SERVER = path.join(__dirname, '..');
const SRC = p => path.join(SERVER, 'src', p);
let pass = 0;
const t = (name, cond, extra) => { assert(cond, name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); pass++; console.log('  ✓ ' + name); };
const J = o => JSON.stringify(o);
const KST = s => new Date(s + '+09:00');
const N = require('../src/services/blogNotice.service');

async function openDb() {
  const { PGlite } = require(process.env.PGLITE_MODULE);
  const extensions = {};
  const base = path.dirname(require.resolve(process.env.PGLITE_MODULE));
  const ext = n => require(require.resolve('@electric-sql/pglite/contrib/' + n, { paths: [base] }))[n];
  try { extensions.pgcrypto = ext('pgcrypto'); extensions.pg_trgm = ext('pg_trgm'); } catch (_) {}
  const db = new PGlite({ extensions });
  const dir = path.join(SERVER, 'migrations');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    try { await db.exec(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { /* PGlite 에서 안 도는 몇 파일 */ }
  }
  return db;
}

(async () => {
  console.log('\n▶ 블로거 안내 자동화 (결정 521)\n');
  console.log('① 순수');
  t('종류 4가지 · 시작 시각(구매일 9시 · 만료 9시 · 추가금 전날 10시 · 입금 9시) · 21시 이후 금지', J(N.KINDS) === J(['purchase_day', 'expired', 'tier_eve', 'paid']) && N.FROM_HOUR.purchase_day === 9 && N.FROM_HOUR.expired === 9 && N.FROM_HOUR.tier_eve === 10 && N.FROM_HOUR.paid === 9 && N.SEND_UNTIL_HOUR === 21);
  const W = (k, s) => N.inSendWindow(k, KST(s));
  t('★ 구매일 알림: 08:59 ✕ · 09:00 ○ · 20:59 ○ · 21:00 ✕ · 00:30 ✕', !W('purchase_day', '2026-12-24T08:59:59') && W('purchase_day', '2026-12-24T09:00:00') && W('purchase_day', '2026-12-24T20:59:59') && !W('purchase_day', '2026-12-24T21:00:00') && !W('purchase_day', '2026-12-25T00:30:00'));
  t('★ 추가금 기한 전날 알림은 10:00 부터', !W('tier_eve', '2026-12-26T09:59:59') && W('tier_eve', '2026-12-26T10:00:00') && !W('tier_eve', '2026-12-26T21:00:00'));
  t('★ 밤(21~다음 날 9시)에는 어떤 종류도 못 보낸다(입금·만료는 다음 날 9시 점검에서)', N.KINDS.every(k => !W(k, '2026-12-24T23:10:00') && !W(k, '2026-12-25T03:00:00') && !W(k, '2026-12-25T08:59:00')));
  t('서버 시간대가 UTC 여도 같다(KST 계산: UTC 23:50 = KST 08:50 ✕ · UTC 00:00 = KST 09:00 ○)', !N.inSendWindow('paid', new Date('2026-12-24T23:50:00Z')) && N.inSendWindow('paid', new Date('2026-12-25T00:00:00Z')));
  t('중복 방지 키: 신청·종류·차수마다 하나(tier_eve 는 차수 포함 · paid 는 입금 항목)', N.keyOf('purchase_day', { appId: 7 }) === 'purchase_day:7' && N.keyOf('expired', { appId: 7 }) === 'expired:7' && N.keyOf('tier_eve', { appId: 7, tierNo: 2 }) === 'tier_eve:7:2' && N.keyOf('paid', { itemId: 'abc' }) === 'paid:abc');
  const V = { name: '김블로', title: '휴그로 블로그', purchaseKo: '12월 24일(목)', deadlineKo: '12월 27일(일)', bonus: 20000, amount: 62000, product: 12000, fee: 30000 };
  t('★ 1:1 문구 4종(~습니다 톤)', N.inboxText('purchase_day', V) === '오늘(12월 24일(목))은 블로그체험단 「휴그로 블로그」 구매하는 날입니다. 오늘 밤 12시까지 상품을 구매하고 리뷰웹에서 구매양식을 제출해 주세요. 기한이 지나면 참여가 자동 취소됩니다.'
    && N.inboxText('expired', V) === '블로그체험단 「휴그로 블로그」은 구매 날짜(12월 24일(목))까지 구매양식이 제출되지 않아 참여가 취소되었습니다. 궁금한 점은 이 문의로 남겨 주세요.'
    && N.inboxText('tier_eve', V) === '블로그체험단 「휴그로 블로그」 포스팅을 내일(12월 27일(일))까지 올리고 리뷰웹에 제출하면 빠른 포스팅 추가금 20,000원을 더 드립니다.'
    && N.inboxText('paid', { ...V, bonus: 20000 }) === '블로그체험단 「휴그로 블로그」 62,000원(상품비 12,000원 + 리뷰비 30,000원 + 추가금 20,000원)을 보냈습니다.'
    && N.inboxText('paid', { ...V, amount: 42000, bonus: 0 }) === '블로그체험단 「휴그로 블로그」 42,000원(상품비 12,000원 + 리뷰비 30,000원)을 보냈습니다.');
  t('★ 알림톡 변수 이름(템플릿 등록용): 구매일·만료 = 이름·공고명·구매일 / 추가금 = 이름·공고명·기한일·추가금 / 입금 = 이름·공고명·입금액·상품비·리뷰비·추가금',
    J(Object.keys(N.alimVars('purchase_day', V))) === J(['#{이름}', '#{공고명}', '#{구매일}']) && J(Object.keys(N.alimVars('expired', V))) === J(['#{이름}', '#{공고명}', '#{구매일}'])
    && J(Object.keys(N.alimVars('tier_eve', V))) === J(['#{이름}', '#{공고명}', '#{기한일}', '#{추가금}']) && J(Object.keys(N.alimVars('paid', V))) === J(['#{이름}', '#{공고명}', '#{입금액}', '#{상품비}', '#{리뷰비}', '#{추가금}']));
  t('변수 값: 금액은 쉼표 숫자(단위 원은 템플릿 글에 있다) · 날짜는 「12월 27일(일)」', N.alimVars('tier_eve', V)['#{추가금}'] === '20,000' && N.alimVars('tier_eve', V)['#{기한일}'] === '12월 27일(일)' && N.alimVars('paid', V)['#{입금액}'] === '62,000');
  t('공고명이 길면 알림톡 변수 길이 상한(40자)으로 줄인다', N.alimVars('purchase_day', { ...V, title: '가'.repeat(80) })['#{공고명}'].length === 40);
  t('★ 테스트 번호(010-0000-xxxx · 개통되지 않는 번호)는 실제 발송 제외 판정', N.isTestPhone('01000000001') && N.isTestPhone('01000009999') && !N.isTestPhone('01012345678') && !N.isTestPhone('01001234567'));
  t('운영 판정: 로컬(변수 없음)·production 만 · PR/테스트 환경은 아니다', N.runtimeAllowed({}) && N.runtimeAllowed({ RAILWAY_ENVIRONMENT_NAME: 'production' }) && !N.runtimeAllowed({ RAILWAY_ENVIRONMENT_NAME: 'review-web-system-pr-1999' }));
  t('스위치: 전체 중지 BLOG_NOTICE_ENABLED=0 · 알림톡은 BLOG_NOTICE_ALIMTALK_ENABLED=1 일 때만(기본 꺼짐) · 템플릿 번호는 종류별 환경변수', !N.enabled({ BLOG_NOTICE_ENABLED: '0' }) && N.enabled({}) && !N.alimEnabled({}) && N.alimEnabled({ BLOG_NOTICE_ALIMTALK_ENABLED: '1' })
    && N.templateOf('tier_eve', { BLOG_NOTICE_TEMPLATE_TIER_EVE: ' T3 ' }) === 'T3' && N.templateOf('paid', {}) === '');
  let touched = 0;
  t('운영이 아닌 환경 변수(RAILWAY_ENVIRONMENT_NAME=pr-…)에서는 DB 를 읽지도 않는다', await (async () => { process.env.RAILWAY_ENVIRONMENT_NAME = 'review-web-system-pr-1'; try { const r = await N.runSweep({ now: KST('2026-12-24T10:00:00'), db: { query: async () => { touched++; return { rows: [] }; } } }); return r.skipped === 'not_production' && touched === 0; } finally { delete process.env.RAILWAY_ENVIRONMENT_NAME; } })());

  if (!process.env.PGLITE_MODULE) { console.log('  SKIP PGlite 구간(PGLITE_MODULE 없음)'); console.log(`\n통과 ${pass}`); return; }

  console.log('\n② 실제 SQL (PGlite)');
  const db = await openDb();
  const pool = { query: (s, p) => db.query(s, p || []).then(r => ({ rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length })) };
  const mig = fs.readFileSync(path.join(SERVER, 'migrations', '252_blog_notice_log.sql'), 'utf8');
  await db.exec(mig); await db.exec(mig);
  t('★ 마이그레이션 252: 장부 표 + dedupe_key 유일 색인 · 두 번 돌려도 안전 · 더하기만(DROP/DELETE/UPDATE 없음)', (await db.query(`SELECT 1 FROM pg_indexes WHERE indexname='uq_blog_notice_dedupe'`)).rows.length === 1 && !/\b(DROP|TRUNCATE)\b|DELETE\s+FROM|\bUPDATE\b/i.test(mig.replace(/--.*$/gm, '')));
  t('★ 252 번 마이그레이션은 이 파일 하나', fs.readdirSync(path.join(SERVER, 'migrations')).filter(n => /^252_/.test(n)).join() === '252_blog_notice_log.sql');
  const idx = fs.readFileSync(path.join(SERVER, 'index.js'), 'utf8');
  t('REQUIRED_SCHEMA 에 blog_notice_log.dedupe_key', /\['blog_notice_log', 'dedupe_key'\]/.test(idx));
  t('작업 삭제 분류 가드 대상 아님: sheet_id/tab_name 칸이 없다 · 신청이 지워지면 줄도 함께(CASCADE)', !/sheet_id|tab_name/.test(mig.replace(/--.*$/gm, '')) && /REFERENCES campaign_applications\(id\) ON DELETE CASCADE/.test(mig));

  // 가짜 공급자 · 가짜 1:1
  const csCalls = [], alim = [];
  let csMode = 'ok', alimMode = 'ok';
  N.__setCsForTest({ postAdminNotice: async a => { csCalls.push(a); if (csMode === 'null') return null; if (csMode === 'throw') throw new Error('cs down'); return { threadId: 1, messageId: csCalls.length }; } });
  N.__setProviderForTest({ sendTemplateAlimTalk: async a => {
    alim.push(a);
    if (alimMode === 'ok') return { accepted: true, messageId: 'M' + alim.length };
    if (alimMode === 'reject') return { accepted: false, reason: '템플릿 불일치' };
    if (alimMode === 'status') { const e = new Error('HTTP 400'); e.status = 400; throw e; }
    const e = new Error('timeout'); e.code = 'SOLAPI_REQUEST_TIMEOUT'; throw e;
  } });
  const resetEnv = () => { delete process.env.BLOG_NOTICE_ALIMTALK_ENABLED; for (const k of Object.values(N.TEMPLATE_ENV)) delete process.env[k]; delete process.env.BLOG_NOTICE_ALIMTALK_DAILY_CAP; };
  const clearLedger = async () => { await db.query('DELETE FROM blog_notice_log'); csCalls.length = 0; alim.length = 0; csMode = 'ok'; alimMode = 'ok'; };
  const sweep = (s) => N.runSweep({ now: KST(s), db: pool });
  const ledger = async () => (await db.query('SELECT * FROM blog_notice_log ORDER BY id')).rows;

  await db.query(`INSERT INTO recruit_campaigns (id, title, status, work_kind, linked_sheet_id, linked_tab_name, reviewer_hidden)
    VALUES ('camp_n1', '휴그로 블로그', 'active', 'blog', 'SHEET_N', '블로그알림탭', FALSE),
           ('camp_hid', '숨김 테스트 공고', 'active', 'blog', 'SHEET_H', '숨김탭', TRUE),
           ('camp_rev', '일반 리뷰 공고', 'active', 'review', 'SHEET_R', '리뷰탭', FALSE)`);
  let pn = 0;
  const addApp = async ({ camp = 'camp_n1', status = 'applied', purchase = null, expires = null, phone = '010-2345-6789', name = '김블로', snap = null, order = null } = {}) => {
    pn++;
    const { rows } = await db.query(
      `INSERT INTO campaign_applications (campaign_id, applicant_name, applicant_phone, phone8, status, purchase_date, expires_at, blog_fast_bonus_snapshot, order_submission_id, submitted_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10) RETURNING id`,
      [camp, name, phone, '1000' + String(1000 + pn), status, purchase, expires, snap ? JSON.stringify(snap) : null, order, status === 'submitted' ? new Date() : null]);
    return rows[0].id;
  };
  const addOrder = async ({ seq, posted = null, submitted = '2026-12-24T01:00:00Z', snap = null } = {}) => {
    const { rows } = await db.query(
      `INSERT INTO order_submissions (sheet_id, tab_name, sheet_row, price, orderer, phone, bank, account, depositor, submitted_at, blog_posted_at, blog_fast_bonus_snapshot)
       VALUES ('SHEET_N','블로그알림탭',$1,12000,'김블로','010-2345-6789','국민은행','1234567890','김블로',$2,$3,$4::jsonb) RETURNING id`, [seq, submitted, posted, snap ? JSON.stringify(snap) : null]);
    return rows[0].id;
  };

  /* ── ① 구매일 당일 ── */
  console.log('\n  [구매일 당일 9시]');
  const a1 = await addApp({ purchase: '2026-12-24' });
  await addApp({ purchase: '2026-12-25', name: '내일 구매' });
  await addApp({ purchase: '2026-12-24', camp: 'camp_rev', name: '리뷰공고' });
  let r = await sweep('2026-12-24T08:59:00');
  t('★ 08:59 에는 아무것도 나가지 않는다', csCalls.length === 0 && (await ledger()).length === 0 && !r.kinds.includes('purchase_day'));
  r = await sweep('2026-12-24T09:00:00');
  t('★★★ 09:00 에 구매일 당일 블로거에게만 1:1 한 건(내일 구매·일반 리뷰 공고는 안 감)', csCalls.length === 1 && csCalls[0].message.startsWith('오늘(12월 24일(목))은 블로그체험단 「휴그로 블로그」 구매하는 날입니다') && csCalls[0].reviewerName === '김블로' && csCalls[0].sheetId === 'SHEET_N' && csCalls[0].tabName === '블로그알림탭', csCalls.map(c => c.message));
  t('1:1 요청은 중복 방지 키(clientMsgId)를 싣는다 · 발신 = 자동안내', /^blognotice-purchase_day-\d+$/.test(csCalls[0].clientMsgId) && csCalls[0].by === N.SENDER);
  let L = await ledger();
  t('장부: purchase_day:<신청> 한 줄 · 1:1 sent · 알림톡은 스위치 꺼짐으로 건너뜀(switch_off) · 전체 번호가 장부에 없다', L.length === 1 && L[0].dedupe_key === 'purchase_day:' + a1 && L[0].inbox_state === 'sent' && L[0].alim_state === 'skipped' && L[0].alim_reason === 'switch_off' && L[0].recipient_masked === '010-****-6789' && !J(L).includes('2345'), L);
  await sweep('2026-12-24T09:10:00'); await sweep('2026-12-24T12:00:00');
  t('★★★ 같은 날 다시 점검해도 한 번만(1:1 1건 · 장부 1줄)', csCalls.length === 1 && (await ledger()).length === 1);
  const [p1, p2] = await Promise.all([sweep('2026-12-24T13:00:00'), sweep('2026-12-24T13:00:00')]);
  t('★★★ 두 서버가 동시에 점검해도 한 번만', csCalls.length === 1 && (await ledger()).length === 1 && p1 && p2);
  await clearLedger();
  await sweep('2026-12-24T21:00:00');
  t('★ 21:00 이후에는 그날 구매일 알림을 보내지 않는다(밤에 안 보낸다)', csCalls.length === 0);
  await sweep('2026-12-25T09:00:00');
  t('★ 다음 날 9시에도 어제 구매일 알림은 안 간다(오늘 구매하는 날이 아니므로) — 내일 구매였던 사람만 그날 간다', csCalls.length === 1 && csCalls[0].reviewerName === '내일 구매');
  await db.query(`UPDATE campaign_applications SET status='submitted', submitted_at=NOW(), order_submission_id=NULL WHERE purchase_date = '2026-12-25'`);
  await clearLedger();
  await sweep('2026-12-25T10:00:00');
  t('이미 구매양식을 제출한(applied 가 아닌) 줄에는 안 보낸다', csCalls.length === 0);

  /* ── ② 만료 ── */
  console.log('\n  [구매 기한 만료]');
  await db.query('DELETE FROM campaign_applications'); await clearLedger();
  const e1 = await addApp({ status: 'expired', purchase: '2026-12-24', expires: '2026-12-24T14:59:59Z', name: '만료블로거' });
  await addApp({ status: 'expired', purchase: '2026-12-10', expires: '2026-12-10T14:59:59Z', name: '오래된만료' });
  await addApp({ status: 'expired', purchase: '2026-12-24', expires: '2026-12-24T14:59:59Z', name: '숨김만료', camp: 'camp_hid' });
  r = await sweep('2026-12-25T08:30:00');
  t('★ 만료 직후라도 08:30 에는 안 간다(밤·새벽 금지)', csCalls.length === 0);
  r = await sweep('2026-12-25T09:00:00');
  t('★★★ 12/24 밤 12시 만료 → 다음 날 09:00 에 한 번(구매 날짜 12월 24일(목) 문구) · 3일 지난 옛 만료는 안 보낸다', csCalls.filter(c => c.reviewerName === '만료블로거').length === 1 && csCalls.every(c => c.reviewerName !== '오래된만료') && /구매 날짜\(12월 24일\(목\)\)까지 구매양식이 제출되지 않아 참여가 취소되었습니다/.test(csCalls.find(c => c.reviewerName === '만료블로거').message), csCalls.map(c => c.reviewerName));
  await sweep('2026-12-25T15:00:00'); await sweep('2026-12-26T09:00:00');
  t('★ 다시 점검해도 한 번만', csCalls.filter(c => c.reviewerName === '만료블로거').length === 1);
  await db.query(`UPDATE campaign_applications SET late_order_id = gen_random_uuid() WHERE applicant_name = '숨김만료'`).catch(() => null);

  /* ── ③ 추가금 기한 전날 ── */
  console.log('\n  [추가금 기한 전날 10시]');
  await db.query('DELETE FROM campaign_applications'); await clearLedger();
  const TIERS = [{ withinDays: 3, amount: 20000 }, { withinDays: 5, amount: 10000 }];
  const o1 = await addOrder({ seq: 1 });
  const s1 = await addApp({ status: 'submitted', purchase: '2026-12-24', snap: TIERS, order: o1, name: '추가금블로거' });
  const o2 = await addOrder({ seq: 2, posted: '2026-12-25T01:00:00Z' });
  await addApp({ status: 'submitted', purchase: '2026-12-24', snap: TIERS, order: o2, name: '이미낸블로거' });
  await addApp({ status: 'submitted', purchase: '2026-12-24', snap: null, order: await addOrder({ seq: 3 }), name: '구간표없음' });
  await addApp({ status: 'submitted', purchase: '2026-12-24', snap: [{ withinDays: 3, amount: 0 }], order: await addOrder({ seq: 4 }), name: '영원차수' });
  r = await sweep('2026-12-26T09:59:00');
  t('★ 1차(3일 → 12/27 까지)의 전날은 12/26 · 09:59 에는 안 간다', csCalls.length === 0);
  r = await sweep('2026-12-26T10:00:00');
  t('★★★ 12/26 10:00 에 「내일(12월 27일(일))까지 … 추가금 20,000원」 한 건 — 이미 포스팅한 줄 · 구간표 없는 줄 · 0원 차수는 안 간다', csCalls.length === 1 && csCalls[0].reviewerName === '추가금블로거' && csCalls[0].message === '블로그체험단 「휴그로 블로그」 포스팅을 내일(12월 27일(일))까지 올리고 리뷰웹에 제출하면 빠른 포스팅 추가금 20,000원을 더 드립니다.', csCalls.map(c => c.reviewerName + ':' + c.message));
  L = await ledger();
  t('장부 키 = tier_eve:<신청>:1', L.length === 1 && L[0].dedupe_key === 'tier_eve:' + s1 + ':1' && L[0].tier_no === 1);
  await sweep('2026-12-26T11:00:00'); await sweep('2026-12-26T15:00:00');
  t('★★★ 같은 차수는 한 번만', csCalls.length === 1);
  await sweep('2026-12-27T10:00:00');
  t('★ 12/27(1차 기한 당일)에는 1차 안내를 안 보낸다 · 2차(5일 → 12/29)의 전날은 12/28', csCalls.length === 1);
  await sweep('2026-12-28T10:00:00');
  t('★★★ 12/28 10:00 에 2차 안내 한 건(내일 12월 29일(화)까지 · 추가금 10,000원) — 차수별로 한 번씩', csCalls.length === 2 && /내일\(12월 29일\(화\)\)까지.*10,000원/.test(csCalls[1].message) && (await ledger()).map(x => x.dedupe_key).join() === `tier_eve:${s1}:1,tier_eve:${s1}:2`);
  await db.query(`UPDATE order_submissions SET blog_posted_at = '2026-12-28T00:30:00Z' WHERE id = $1`, [o1]);
  await clearLedger();
  await sweep('2026-12-28T11:00:00');
  t('★★ 포스팅을 낸 뒤에는 남은 차수 안내도 안 간다(이미 제출한 줄)', csCalls.length === 0);
  await db.query(`UPDATE order_submissions SET blog_posted_at = NULL WHERE id = $1`, [o1]);
  await clearLedger();
  await sweep('2026-12-30T10:00:00');
  t('★ 기한이 다 지난 차수는 안 간다(12/30)', csCalls.length === 0);
  // 구매일 당일에 1일 안 차수(전날 = 구매 당일) + 아직 구매양식 전(applied)
  await db.query('DELETE FROM campaign_applications'); await clearLedger();
  await addApp({ status: 'applied', purchase: '2026-12-24', snap: [{ withinDays: 1, amount: 5000 }], name: '일일차수' });
  await sweep('2026-12-24T10:00:00');
  t('★ 1일 안 차수는 구매 당일이 「전날」 — 구매양식 전(applied)이어도 그날 10시에 안내(기한이 내일 밤 12시)', csCalls.filter(c => c.message.includes('추가금 5,000원')).length === 1);
  await sweep('2026-12-24T10:10:00');
  t('  └ 한 번만 · (같은 날 09:00 구매일 안내와는 별개 줄)', csCalls.filter(c => c.message.includes('추가금 5,000원')).length === 1);

  /* ── ④ 입금 완료 ── */
  console.log('\n  [입금 완료]');
  await db.query('DELETE FROM campaign_applications'); await clearLedger();
  const o5 = await addOrder({ seq: 5, posted: '2026-12-27T01:00:00Z', submitted: '2026-12-24T01:00:00Z', snap: TIERS });
  await db.query(`INSERT INTO campaign_participants (sheet_id, tab_name, seq, row_json, source, active, phone8, recipient_name, identity_key, order_submission_id)
     VALUES ('SHEET_N','블로그알림탭',5,'{}'::jsonb,'worktable',TRUE,'23456789','김블로','n:5',$1)`, [o5]);
  await addApp({ status: 'submitted', purchase: '2026-12-24', snap: TIERS, order: o5, name: '입금블로거' });
  const { rows: [batch] } = await db.query(`INSERT INTO payment_batches (bank, status, item_count, total_amount) VALUES ('kbank','applied',1,62000) RETURNING id`);
  const { rows: [item] } = await db.query(
    `INSERT INTO payment_batch_items (batch_id, sheet_id, tab_name, row_index, campaign_id, reviewer_name, phone8, product_price, review_fee, amount, status, paid_at)
     VALUES ($1,'SHEET_N','블로그알림탭',5,'camp_n1','김블로','23456789',12000,50000,62000,'paid',$2) RETURNING id`, [batch.id, '2026-12-31T05:00:00Z']);
  await sweep('2026-12-31T22:00:00');
  t('★ 입금이 반영돼도 밤(22시)에는 안 보낸다', csCalls.length === 0);
  await sweep('2026-12-31T14:30:00');
  t('★★★ 낮에 입금 완료 한 건 — 금액 구성 = 상품비 12,000 + 리뷰비 30,000(입금 기록 50,000 − 추가금 20,000) + 추가금 20,000 = 62,000(은행 파일 금액과 같다)', csCalls.length === 1 && csCalls[0].message === '블로그체험단 「휴그로 블로그」 62,000원(상품비 12,000원 + 리뷰비 30,000원 + 추가금 20,000원)을 보냈습니다.', csCalls.map(c => c.message));
  L = await ledger();
  t('장부 키 = paid:<입금 항목>', L.length === 1 && L[0].dedupe_key === 'paid:' + item.id && L[0].payment_item_id === item.id);
  await sweep('2026-12-31T15:00:00'); await sweep('2027-01-01T09:00:00');
  t('★★★ 다음 점검에서도 한 번만', csCalls.length === 1);
  await clearLedger();
  await sweep('2027-01-08T10:00:00');
  t('7일 지난 옛 입금은 이제 와서 안내하지 않는다(처음 켤 때 과거가 쏟아지지 않게)', csCalls.length === 0);
  await db.query(`UPDATE payment_batch_items SET status='pending' WHERE id = $1`, [item.id]).catch(() => null);
  await clearLedger();
  await sweep('2026-12-31T14:30:00');
  t('입금이 안 끝난(paid 가 아닌) 항목은 안 보낸다', csCalls.length === 0);
  await db.query(`UPDATE payment_batch_items SET status='paid' WHERE id = $1`, [item.id]);

  /* ── ⑤ 알림톡 ── */
  console.log('\n③ 알림톡 (가짜 공급자)');
  await clearLedger(); resetEnv();
  await db.query('DELETE FROM campaign_applications');
  const tp = await addApp({ purchase: '2026-12-24', name: '정상블로거' });
  await addApp({ purchase: '2026-12-24', name: '테스트리뷰어', phone: '010-0000-0001' });
  await addApp({ purchase: '2026-12-24', name: '숨김참여자', camp: 'camp_hid' });
  await addApp({ purchase: '2026-12-24', name: '번호없음', phone: '' });
  await sweep('2026-12-24T09:00:00');
  t('★ 스위치·템플릿 없음 = 알림톡 호출 0 · 1:1 은 4건 모두(번호 없는 사람 포함) · 장부에 사유(switch_off)', alim.length === 0 && csCalls.length === 4 && (await ledger()).every(x => x.alim_state === 'skipped' && x.alim_reason === 'switch_off'));
  await clearLedger();
  process.env.BLOG_NOTICE_ALIMTALK_ENABLED = '1';
  await sweep('2026-12-24T09:00:00');
  t('★ 스위치만 켜고 템플릿 번호가 없으면 알림톡 생략(no_template) · 1:1 은 그대로', alim.length === 0 && csCalls.length === 4 && (await ledger()).every(x => x.alim_reason === 'no_template'));
  await clearLedger();
  process.env.BLOG_NOTICE_TEMPLATE_PURCHASE_DAY = 'KA_PURCHASE';
  await sweep('2026-12-24T09:00:00');
  L = await ledger();
  const byName = n => L.find(x => x.dedupe_key.startsWith('purchase_day:') && x.recipient_masked === n);
  t('★★★ 스위치 + 템플릿 번호가 있으면 정상 블로거에게만 알림톡 한 건(템플릿 번호·변수·받는 번호) — 테스트 번호·숨김 공고·번호 없음은 호출 0', alim.length === 1 && alim[0].templateId === 'KA_PURCHASE' && alim[0].to === '01023456789' && J(alim[0].variables) === J({ '#{이름}': '정상블로거', '#{공고명}': '휴그로 블로그', '#{구매일}': '12월 24일(목)' }) && alim[0].customFields.kind === 'blog_notice_purchase_day', alim);
  t('  └ 건너뜀 사유: 테스트 번호·숨김 = test_or_hidden · 번호 없음 = no_phone · 1:1 은 4건 다 감(내부 기록)', csCalls.length === 4 && L.filter(x => x.alim_reason === 'test_or_hidden').length === 2 && L.filter(x => x.alim_reason === 'no_phone').length === 1 && L.filter(x => x.alim_state === 'accepted').length === 1);
  t('  └ 장부에 템플릿 번호 · 메시지 번호가 남는다', L.find(x => x.alim_state === 'accepted').template_id === 'KA_PURCHASE' && L.find(x => x.alim_state === 'accepted').alim_message_id === 'M1');
  await sweep('2026-12-24T09:30:00');
  t('★★★ 재점검에서 알림톡을 다시 보내지 않는다', alim.length === 1);
  // 실패 재시도
  await clearLedger(); await db.query('DELETE FROM campaign_applications');
  await addApp({ purchase: '2026-12-24', name: '재시도블로거' });
  alimMode = 'status';
  await sweep('2026-12-24T09:00:00');
  L = await ledger();
  t('★ 공급자 거절(HTTP 400)은 failed 로 기록(1번째 시도) · 1:1 은 이미 나갔다', L[0].alim_state === 'failed' && L[0].alim_attempts === 1 && L[0].inbox_state === 'sent' && csCalls.length === 1);
  await sweep('2026-12-24T09:10:00');
  t('★ 30분 쿨다운 안에는 다시 안 보낸다', alim.length === 1);
  for (let i = 2; i <= 5; i++) { await db.query(`UPDATE blog_notice_log SET updated_at = NOW() - interval '1 hour'`); await sweep('2026-12-24T1' + (i - 2) + ':00:00'); }
  L = await ledger();
  t('★★ 실패는 채널별 최대 3번까지만 다시 시도(그 뒤 포기 · 1:1 은 다시 안 보낸다)', alim.length === 3 && L[0].alim_attempts === 3 && L[0].alim_state === 'failed' && csCalls.length === 1, { alim: alim.length, att: L[0].alim_attempts });
  await clearLedger(); await db.query('DELETE FROM campaign_applications');
  await addApp({ purchase: '2026-12-24', name: '시간초과블로거' });
  alimMode = 'timeout';
  await sweep('2026-12-24T09:00:00');
  await db.query(`UPDATE blog_notice_log SET updated_at = NOW() - interval '1 hour'`); await sweep('2026-12-24T10:00:00');
  L = await ledger();
  t('★★★ 시간 초과(받았는지 모름)는 unknown 으로 남기고 다시 보내지 않는다(이중 발송 방지)', L[0].alim_state === 'unknown' && alim.length === 1);
  await clearLedger(); await db.query('DELETE FROM campaign_applications');
  await addApp({ purchase: '2026-12-24', name: '반려블로거' });
  alimMode = 'reject';
  await sweep('2026-12-24T09:00:00');
  t('공급자가 접수 거절(accepted:false)이면 failed + 사유 기록', (await ledger())[0].alim_state === 'failed' && /템플릿 불일치/.test((await ledger())[0].alim_reason));
  // 일일 상한
  await clearLedger(); await db.query('DELETE FROM campaign_applications'); alimMode = 'ok';
  process.env.BLOG_NOTICE_ALIMTALK_DAILY_CAP = '2';
  for (let i = 0; i < 4; i++) await addApp({ purchase: '2026-12-24', name: '상한' + i });
  await sweep('2026-12-24T09:00:00');
  L = await ledger();
  t('★ 일일 상한(2): 알림톡 2건 · 나머지는 daily_cap 으로 건너뜀(1:1 은 4건)', alim.length === 2 && L.filter(x => x.alim_reason === 'daily_cap').length === 2 && csCalls.length === 4, { alim: alim.length, cs: csCalls.length, L: L.map(x => x.alim_state + ':' + x.alim_reason) });
  resetEnv();
  // 1:1 실패/예외 재시도
  await clearLedger(); await db.query('DELETE FROM campaign_applications');
  await addApp({ purchase: '2026-12-24', name: '일대일실패' });
  csMode = 'null';
  await sweep('2026-12-24T09:00:00');
  L = await ledger();
  t('★ 1:1 이 실패(null)해도 점검은 죽지 않는다 · failed 기록(1번째)', L[0].inbox_state === 'failed' && L[0].inbox_attempts === 1 && csCalls.length === 1);
  csMode = 'ok';
  await db.query(`UPDATE blog_notice_log SET updated_at = NOW() - interval '1 hour'`);
  await sweep('2026-12-24T10:00:00');
  L = await ledger();
  t('★★ 쿨다운 뒤 1:1 만 다시 시도해 성공(같은 키 — 중복 저장 없음) · 알림톡 상태는 건드리지 않는다', L[0].inbox_state === 'sent' && L[0].inbox_attempts === 2 && csCalls.length === 2 && csCalls[0].clientMsgId === csCalls[1].clientMsgId);
  await clearLedger();
  csMode = 'throw';
  await sweep('2026-12-24T11:00:00');
  t('1:1 이 예외를 던져도 점검은 계속된다(장부에 failed)', (await ledger())[0].inbox_state === 'failed');

  /* ── ⑥ PR #1998 리뷰 반영 ── */
  console.log('\n⑤ 리뷰 반영(후보 넘기기 · 로그인 본계정 · 입금 공고 묶기)');
  resetEnv(); csMode = 'ok'; alimMode = 'ok';
  // (가) 한 번에 읽는 수보다 후보가 많아도 뒤 사람까지 간다 — 페이지 크기 2, 후보 5
  await clearLedger(); await db.query('DELETE FROM campaign_applications');
  process.env.BLOG_NOTICE_PAGE_SIZE = '2';
  for (let i = 0; i < 5; i++) await addApp({ purchase: '2026-12-24', name: '많음' + i });
  await sweep('2026-12-24T09:00:00');
  t('★★ 리뷰 P2: 후보가 한 번 읽는 수(2)보다 많아도 한 번의 점검에서 5명 모두에게 간다(같은 앞쪽만 반복 금지)', csCalls.length === 5 && new Set(csCalls.map(c => c.reviewerName)).size === 5, csCalls.map(c => c.reviewerName));
  await sweep('2026-12-24T09:10:00');
  t('  └ 다시 점검해도 중복 없음', csCalls.length === 5);
  // 추가금: 앞쪽 3명은 오늘 전날이 아님(구매 12/20), 뒤 1명만 해당 — 날짜 판정이 LIMIT 뒤에 있어도 닿는다
  await clearLedger(); await db.query('DELETE FROM campaign_applications');
  for (let i = 0; i < 3; i++) await addApp({ status: 'applied', purchase: '2026-12-20', snap: TIERS, name: '전날아님' + i });
  await addApp({ status: 'applied', purchase: '2026-12-24', snap: TIERS, name: '뒤쪽전날' });
  await sweep('2026-12-26T10:00:00');
  t('★★ 리뷰 P2: 추가금 전날 판정도 페이지를 넘겨 뒤쪽 후보까지 본다', csCalls.length === 1 && csCalls[0].reviewerName === '뒤쪽전날', csCalls.map(c => c.reviewerName));
  delete process.env.BLOG_NOTICE_PAGE_SIZE;

  // (나) 타계정(명의)으로 신청한 건은 로그인 본계정 문의함으로 · 알림톡도 본계정 번호로
  await clearLedger(); await db.query('DELETE FROM campaign_applications');
  await db.query(`INSERT INTO reviewers (name, phone, bank_name, bank_account, account_holder, address) VALUES ('본계정블로거','010-7777-1234','국민은행','111','본계정블로거','서울 가짜구')`);
  const { rows: [sub] } = await db.query(
    `INSERT INTO campaign_applications (campaign_id, applicant_name, applicant_phone, phone8, owner_phone8, status, purchase_date)
     VALUES ('camp_n1','명의가족','010-5555-9876','55559876','77771234','applied','2026-12-24') RETURNING id`);
  process.env.BLOG_NOTICE_ALIMTALK_ENABLED = '1'; process.env.BLOG_NOTICE_TEMPLATE_PURCHASE_DAY = 'KA_PURCHASE';
  await sweep('2026-12-24T09:00:00');
  t('★★ 리뷰 P2: 1:1 은 로그인 본계정 번호(owner_phone8)로 — 명의 번호로 만들면 아무도 못 읽는 방이 된다', csCalls.length === 1 && csCalls[0].phone8 === '77771234', csCalls.map(c => c.phone8));
  t('  └ 알림톡도 본계정의 등록 번호로(명의 가족 번호 아님)', alim.length === 1 && alim[0].to === '01077771234', alim.map(a => a.to));
  resetEnv();
  const routes = fs.readFileSync(SRC('routes/campaign.routes.js'), 'utf8');
  const nb = routes.slice(routes.indexOf('async function _notifyBlogDecision'), routes.indexOf('async function _notifyBlogDecision') + 1500);
  t('★ 같은 뿌리: 승인·반려 안내(_notifyBlogDecision)도 본계정 번호로(owner_phone8 우선)', /phone8: app\.owner_phone8 \|\| app\.phone8/.test(nb));
  void sub;

  // (다) 한 작업표를 두 블로그 공고가 같이 쓰면 입금 기록의 공고로 묶는다
  await clearLedger(); await db.query('DELETE FROM campaign_applications');
  await db.query(`INSERT INTO recruit_campaigns (id, title, status, work_kind, linked_sheet_id, linked_tab_name, reviewer_hidden)
    VALUES ('camp_share_hid', '같은탭 숨김 공고', 'active', 'blog', 'SHEET_N', '블로그알림탭', TRUE)`);
  await db.query(`UPDATE payment_batch_items SET campaign_id = 'camp_share_hid' WHERE id = $1`, [item.id]);
  process.env.BLOG_NOTICE_ALIMTALK_ENABLED = '1'; process.env.BLOG_NOTICE_TEMPLATE_PAID = 'KA_PAID';
  await sweep('2026-12-31T14:30:00');
  L = await ledger();
  t('★★ 리뷰 P2: 입금 안내는 입금 기록에 적힌 공고(숨김 공고)로 — 제목도 그 공고 · 숨김이라 알림톡 0(test_or_hidden)', csCalls.length === 1 && csCalls[0].message.includes('「같은탭 숨김 공고」') && alim.length === 0 && L.length === 1 && L[0].alim_reason === 'test_or_hidden' && L[0].campaign_id === 'camp_share_hid', { m: csCalls.map(c => c.message), L: L.map(x => x.campaign_id + ':' + x.alim_reason) });
  await clearLedger();
  await db.query(`UPDATE payment_batch_items SET campaign_id = 'camp_n1' WHERE id = $1`, [item.id]);
  await sweep('2026-12-31T14:30:00');
  L = await ledger();
  t('  └ 입금 기록이 보이는 공고면 그 제목 · 숨김 사유로 막히지 않는다(이 줄은 신청 연결이 없어 번호 없음 = no_phone)', csCalls.length === 1 && csCalls[0].message.includes('「휴그로 블로그」') && L[0].campaign_id === 'camp_n1' && L[0].alim_reason === 'no_phone', L.map(x => x.campaign_id + ':' + x.alim_reason));
  await clearLedger();
  await db.query(`UPDATE payment_batch_items SET campaign_id = NULL WHERE id = $1`, [item.id]);
  await sweep('2026-12-31T14:30:00');
  t('★ 공고 기록이 없는 옛 항목 + 같은 탭에 블로그 공고 둘 + 신청 연결 없음 = 어느 공고인지 모름 → 보내지 않는다', csCalls.length === 0 && alim.length === 0);
  await db.query(`DELETE FROM recruit_campaigns WHERE id = 'camp_share_hid'`);
  await sweep('2026-12-31T14:40:00');
  t('  └ 같은 탭 블로그 공고가 하나뿐이면 그 공고로(옛 항목 대비)', csCalls.length === 1 && csCalls[0].message.includes('「휴그로 블로그」'));
  await db.query(`UPDATE payment_batch_items SET campaign_id = 'camp_n1' WHERE id = $1`, [item.id]);
  resetEnv();

  console.log('\n④ 배선');
  const svcSrc = fs.readFileSync(SRC('services/blogNotice.service.js'), 'utf8');
  const cron = fs.readFileSync(SRC('jobs/cron.js'), 'utf8');
  t('★ 크론: BLOG_NOTICE_ENABLED=0 이 아니면 10분마다 · 작업 잠금(withJobLock blog_notice) · 서비스 한 곳', /process\.env\.BLOG_NOTICE_ENABLED !== '0'/.test(cron) && /'\*\/10 \* \* \* \*'/.test(cron) && /withJobLock\('blog_notice'/.test(cron) && /blogNotice\.service'\)\.runSweep\(\)/.test(cron));
  t('★ 알림톡 발송은 기존 공급자 함수 sendTemplateAlimTalk 하나 · 1:1 은 csBridge.postAdminNotice 하나(새로 만들지 않는다)', (svcSrc.match(/sendTemplateAlimTalk\(/g) || []).length === 1 && (svcSrc.match(/postAdminNotice\(/g) || []).length === 1);
  t('★ 공급자를 부르기 전에 장부 줄을 먼저 만든다(INSERT … ON CONFLICT DO NOTHING 이 sendTemplateAlimTalk 보다 앞)', svcSrc.indexOf('INSERT INTO blog_notice_log') > 0 && svcSrc.indexOf('INSERT INTO blog_notice_log') < svcSrc.indexOf('sendTemplateAlimTalk('));
  t('판정 날짜·금액은 단일 출처를 쓴다(purchaseYmdOf · eveYmd · deadlineYmd · blogPayoutOf) — 새 계산을 만들지 않는다', /bf\.purchaseYmdOf/.test(svcSrc) && /bf\.eveYmd/.test(svcSrc) && /bf\.deadlineYmd/.test(svcSrc) && /blogPayoutOf/.test(svcSrc));
  console.log(`\n✅ blogNotice — 통과 ${pass}`);
})().catch(e => { console.error('\n❌', e && e.stack || e); process.exit(1); });
