/**
 * blogPostCheck.test.js — 블로그체험단 4단계(결정 522 · migration 253): 제출된 포스팅 자동 점검 · 직원 수정 요청 · 확인 완료 · 입금 보류 · 배선
 * 실행: PGLITE_MODULE=… node tests/blogPostCheck.test.js   (실제 SQL 은 PGlite 가 있을 때만 · 없으면 순수·배선 구간만)
 *
 *  ① 순수: 입금 보류 판정 진리표(isHold) · 보기 글(labelOf) · blogPayoutOf 보류 사유
 *  ② 실제 SQL(PGlite · 저장소 migrations 그대로): 점검 실행(통과/미달/못 읽음/읽다 죽음) · 읽기 전 「점검 대기」 줄 · 재제출은 확인 상태를 처음으로 · 직원 재점검은 지킨다 ·
 *     수정 요청(사유 필수 · 1:1) · 확인 완료(누가·언제) · 가이드 없음 = 줄 0 · 작업보드 칸 규칙 · 블로거 제출 대기 SQL
 *  ③ 배선(소스 고정): 제출 직후 배경 점검(응답 뒤) · 대행 제출 · 라우트 4개 · 입금 재료 · 저장 400(쓰기 전) · 검색 SQL 3곳 · 마이그레이션 더하기만
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const SERVER = path.join(__dirname, '..');
const SRC = p => path.join(SERVER, 'src', p);
const read = p => fs.readFileSync(p, 'utf8');
let pass = 0;
const t = (name, cond, extra) => { assert(cond, name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); pass++; console.log('  ✓ ' + name); };
const J = o => JSON.stringify(o);
const B = require('../src/services/blogPostCheck.service');
const P = require('../src/utils/blogPostCheck');
const G = require('../src/utils/blogGuide');
const PAY = require('../src/services/payment.service');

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

// 표본 facts (판정 함수가 읽는 모양)
const facts = (o = {}) => ({ ok: true, title: '[협찬] 휴그로 샴푸 후기', charCount: 1500, imageCount: 12, gifCount: 0, videoCount: 1, links: ['https://smartstore.naver.com/s/products/1'], adMarks: ['협찬'], bodyText: '샴푸 두피 후기 본문입니다', ...o });
const GUIDE = { mainKeyword: '휴그로', subKeywords: ['샴푸', '두피'], minPhotos: 10, minChars: 1000, requireVideo: true, requirePurchaseLink: true, requireAdMark: true, memo: '' };

(async () => {
  console.log('\n▶ 포스팅 자동 점검 서비스 (결정 522)\n');
  console.log('① 순수');
  const H = (status, review_state) => B.isHold({ status, review_state });
  t('★★★ 입금 보류 진리표: 통과=보류 없음 · 미달/확인 필요=보류 · 수정 요청=무조건 보류 · 확인 완료=전부 풀림 · 줄 없음=보류 없음', !H('pass', 'none') && H('fail', 'none') && H('unknown', 'none')
    && H('pass', 'requested') && H('fail', 'requested') && H('unknown', 'requested') && !H('pass', 'confirmed') && !H('fail', 'confirmed') && !H('unknown', 'confirmed')
    && B.isHold(null) === false && B.isHold(undefined) === false && B.isHold({ status: 'pass' }) === false && B.isHold({ status: 'fail' }) === true);
  t('줄에 보이는 글: 통과 · 미달 N · 확인 필요 (+ 수정 요청 · 확인 완료)', B.labelOf({ status: 'pass' }) === '통과' && B.labelOf({ status: 'fail', fail_count: 3 }) === '미달 3' && B.labelOf({ status: 'unknown' }) === '확인 필요'
    && B.labelOf({ status: 'fail', fail_count: 2, review_state: 'requested' }) === '미달 2 · 수정 요청' && B.labelOf({ status: 'fail', fail_count: 2, review_state: 'confirmed' }) === '미달 2 · 확인 완료' && B.labelOf({ status: 'pass', review_state: 'confirmed' }) === '통과 · 확인 완료');
  const pb = (o) => PAY.blogPayoutOf({ isBlog: true, ...o });
  t('★★★ blogPayoutOf: checkHeld → blog_post_check_hold 한 사유만 더한다(금액·추가금 판정은 그대로)', J(pb({ input: null, checkHeld: true })) === J({ bonus: 0, tierDays: null, issues: ['blog_post_check_hold'] }) && J(pb({ input: null })) === J({ bonus: 0, tierDays: null, issues: [] }));
  t('점검 기록을 못 읽으면(checkLoadFailed) 같은 사유로 보류(fail-closed) · 블로그가 아니면 null(종전 규칙)', pb({ input: null, checkLoadFailed: true }).issues.includes('blog_post_check_hold') && PAY.blogPayoutOf({ isBlog: false, checkHeld: true }) === null);
  t('다른 보류 사유와 함께여도 중복 없이 붙는다 · 추가금 계산 사유(loadFailed)는 그대로 먼저', J(pb({ loadFailed: true, checkHeld: true }).issues) === J(['blog_bonus_unknown', 'blog_post_check_hold']) && pb({ checkHeld: true, checkLoadFailed: true }).issues.length === 1);
  t('★ blogNotice 가 추가금을 구할 때(점검 인자 없음)는 보류 사유가 붙지 않는다', pb({ input: null }).issues.length === 0);

  console.log('\n③ 배선(소스 고정)');
  const sub = read(SRC('routes/submit.routes.js'));
  const iResp = sub.indexOf("res.json({\n      ok: true,\n      submitted: submitValue,");
  const iKick = sub.indexOf("require('../services/blogPostCheck.service').kick(");
  t('★★ 블로거 제출: 점검은 응답(res.json) **뒤** setImmediate 안에서 — 제출은 점검 때문에 막히거나 늦어지지 않는다', iResp > 0 && iKick > iResp && /setImmediate\(async \(\) => \{[\s\S]{0,1500}blogPostCheck\.service/.test(sub));
  t('블로거 본인=blogger · 직원 토큰 대행=staff_submit · 블로그 줄(_isBlog)이고 완료(complete)일 때만', /_isBlog && complete[\s\S]{0,400}source: reviewerSession \? 'blogger' : 'staff_submit'/.test(sub));
  t('점검 호출은 try/catch 안(던져도 제출 그대로)', /try \{\s*if \(_isBlog && complete\) \{[\s\S]{0,600}\} catch \(_\) \{/.test(sub));
  const tbs = read(SRC('services/trackB.service.js'));
  t('★ 작업보드 [리뷰 대신 제출]: 커밋 뒤 · 주소를 낸 줄만 점검(staff_submit)', /if \(out\.ok && !preflight && postUrl\) \{\s*try \{ require\('\.\/blogPostCheck\.service'\)\.kick\(\{[\s\S]{0,200}source: 'staff_submit'/.test(tbs)
    && tbs.indexOf("require('./blogPostCheck.service').kick(") > tbs.indexOf('markSheetlessPostDate({ sheetId, tabName, rowIndex: out.rowIndex'));
  t('★ 작업보드 응답: 점검 칸은 내부 화면(showEdits) · 보관 아님일 때만 — 광고주 응답에는 없다', /let blogChk = null;\s*if \(showEdits && !archived\)/.test(tbs) && /if \(blogChk\) \{\s*\/\/ 결정 522|if \(blogChk\) \{   \/\/ 결정 522/.test(tbs) && /res\.blogCheckColumn = \{ key: '__blogCheck'/.test(tbs));
  const rt = read(SRC('routes/trackB.routes.js'));
  for (const [m, p] of [['get', '/workdesk/blog-check'], ['post', '/workdesk/blog-check/recheck'], ['post', '/workdesk/blog-check/request-fix'], ['post', '/workdesk/blog-check/confirm']]) {
    t(`★ 라우트 ${m.toUpperCase()} ${p} = /api/trackb 아래 · 내부 직원만(authMiddleware + internalMiddleware)`, new RegExp(`router\\.${m}\\('${p.replace(/\//g, '\\/')}', authMiddleware, internalMiddleware,`).test(rt));
  }
  const pays = read(SRC('services/payment.service.js'));
  t('★★ 입금 목록: 블로그 줄만 점검 보류 재료를 읽고(조회 0 = 블로그 아닌 작업) 판정은 blogPayoutOf 로 넘긴다 · 읽기 실패는 null → 보류', /_blogRows\.length \? await require\('\.\/blogPostCheck\.service'\)\.holdKeysForRows\(_db\(\), _blogRows\) : new Set\(\)/.test(pays)
    && /checkLoadFailed: blogCheckHolds === null/.test(pays) && /checkHeld: blogCheckHolds !== null && blogCheckHolds\.has\(/.test(pays));
  t('★ 보류 판정은 한 곳 — 입금 쪽에 상태·확인 상태 글자 비교를 두지 않는다(isHold 만)', !/review_state\s*[=!]==?\s*'(requested|confirmed)'/.test(pays) && !/blog_post_checks/.test(pays));
  const cr = read(SRC('routes/campaign.routes.js'));
  const iCreate = cr.indexOf("const _bgdCheck = blogGuideSvc.parseRequest(blog_guide);");
  t('★ 공고 저장: 틀린 가이드는 쓰기 전에 400(만들기·고치기 둘 다) · 저장 직후 따로 저장 · 연결 공고 경로에도', (cr.match(/blogGuideSvc\.parseRequest\(blog_guide\)/g) || []).length === 2 && iCreate > 0 && iCreate < cr.indexOf('INSERT INTO recruit_campaigns')
    && (cr.match(/blogGuideSvc\.saveBlogGuide\(/g) || []).length === 3 && /reason: 'blog_guide_invalid'/.test(cr));
  t('공개 응답은 원본 칸이 아니라 blog_guide_view(문장 목록)로만 · 공개 칸 목록에 blog_guide 없음', /\.\.\._blogGuidePublic\(row\)/.test(cr) && !/PUBLIC_FIELDS_PARTICIPATION = \[[\s\S]*?'blog_guide'[\s\S]*?\];/.test(cr));
  t('승인 안내에 가이드 요약을 붙인다(없으면 종전 문장 그대로)', /_blogGuideNoticeSuffix\(camp\)/.test(cr) && /function _blogGuideNoticeSuffix/.test(cr));
  const ss = read(SRC('services/search.service.js'));
  t('★ 블로거 제출 대기 SQL 3곳(홈 소유자 조회 · 이름 검색 · 폴백)이 수정 요청 줄을 제출 대기로 본다 · 인증 내역 조회(ownerHistory)도 같은 조각(fixRequestedSql)으로 완료 기록은 두고 대기로만 보여 준다', (ss.match(/_blogFixAware\(/g) || []).length >= 4 && /opts\.ownerHistory \? `\(p\.review_obligation_status='fulfilled' AND NOT \$\{require\('\.\/blogPostCheck\.service'\)\.fixRequestedSql\('p'\)\}\)` : _blogFixAware\(/.test(ss));
  const mig = read(path.join(SERVER, 'migrations', '253_blog_guide_post_checks.sql'));
  t('★ 253 번 마이그레이션은 이 파일 하나 · 더하기만(DROP/DELETE/UPDATE/TRUNCATE 없음) · IF NOT EXISTS', fs.readdirSync(path.join(SERVER, 'migrations')).filter(n => /^253_/.test(n)).join() === '253_blog_guide_post_checks.sql'
    && !/\b(DROP|DELETE|TRUNCATE|UPDATE)\b/i.test(mig.replace(/--.*$/gm, '')) && !/CREATE TABLE (?!IF NOT EXISTS)/.test(mig) && /ADD COLUMN IF NOT EXISTS blog_guide JSONB/.test(mig));
  const idx = read(path.join(SERVER, 'index.js'));
  t('REQUIRED_SCHEMA: recruit_campaigns.blog_guide · blog_post_checks.review_state', /\['recruit_campaigns', 'blog_guide'\]/.test(idx) && /\['blog_post_checks', 'review_state'\]/.test(idx));
  const del = read(SRC('services/workTabDelete.service.js')), slots = read(SRC('services/worktableOptionSlots.service.js'));
  t('★ 작업 삭제 분류: 두 표(sheet_id+tab_name 칸)가 DELETE_TABLES · 다시 나누기 분류에도 있다', /'blog_post_checks',/.test(del) && /'blog_post_check_log',/.test(del) && /blog_post_checks: _seqSql\('blog_post_checks', 'row_index'\)/.test(slots) && /blog_post_check_log: _seqSql/.test(slots));
  const svc = read(SRC('services/blogPostCheck.service.js'));
  t('★ 점검 읽기는 크론·일괄이 아니다: 서비스에 cron/setInterval/반복 읽기가 없다 · 읽는 길은 blogPostTime.readPostFacts 하나', !/cron|setInterval|schedule\(/i.test(svc) && /readPostFacts/.test(svc) && !/fetch\(/.test(svc));
  t('★ 점검 서비스는 작업표·참여행·공고를 잠그지 않는다(FOR UPDATE · advisory 없음 — 탭 → 공고 → 참여 잠금 순서와 무관)', !/FOR UPDATE|advisory/i.test(svc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')));
  const cron = fs.existsSync(SRC('jobs/cron.js')) ? read(SRC('jobs/cron.js')) : '';
  t('크론에 포스팅 점검이 없다(읽는 때 = 제출 직후 · 직원 [다시 점검]뿐)', !/blogPostCheck/.test(cron));

  if (!process.env.PGLITE_MODULE) { console.log('  SKIP PGlite 구간(PGLITE_MODULE 없음)'); console.log(`\n통과 ${pass}`); return; }

  console.log('\n② 실제 SQL (PGlite)');
  const db = await openDb();
  const pool = { query: (s, p) => db.query(s, p || []).then(r => ({ rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length })) };
  const mig2 = read(path.join(SERVER, 'migrations', '253_blog_guide_post_checks.sql'));
  await db.exec(mig2); await db.exec(mig2);
  t('★ 253 두 번 돌려도 안전 · 표/칸/유일 색인', (await db.query(`SELECT 1 FROM information_schema.columns WHERE table_name='recruit_campaigns' AND column_name='blog_guide'`)).rows.length === 1
    && (await db.query(`SELECT 1 FROM pg_indexes WHERE indexname='uq_blog_post_checks_row'`)).rows.length === 1 && (await db.query(`SELECT 1 FROM information_schema.tables WHERE table_name='blog_post_check_log'`)).rows.length === 1);

  const SH = 'SHEET_C', TAB = '점검탭';
  await db.query(`INSERT INTO recruit_campaigns (id, title, status, work_kind, linked_sheet_id, linked_tab_name, landing_url, blog_guide)
    VALUES ('camp_g', '가이드 공고', 'active', 'blog', $1, $2, 'https://smartstore.naver.com/s/products/1', $3::jsonb),
           ('camp_n', '가이드 없는 공고', 'active', 'blog', 'SHEET_N', '무가이드탭', 'https://smartstore.naver.com/s/products/2', NULL)`, [SH, TAB, J(GUIDE)]);
  let seq = 0;
  const addRow = async ({ camp = 'camp_g', sheet = SH, tab = TAB, rowJson = {} } = {}) => {
    seq++;
    const { rows: [o] } = await db.query(
      `INSERT INTO order_submissions (sheet_id, tab_name, sheet_row, price, orderer, phone, bank, account, depositor, submitted_at)
       VALUES ($1,$2,$3,12000,'김블로','010-2345-6789','국민은행','1234567890','김블로',NOW()) RETURNING id`, [sheet, tab, seq]);
    const { rows: [a] } = await db.query(
      `INSERT INTO campaign_applications (campaign_id, applicant_name, applicant_phone, phone8, owner_phone8, status, order_submission_id, submitted_at)
       VALUES ($1,'김블로','010-2345-6789',$2,$2,'submitted',$3,NOW()) RETURNING id`, [camp, '2345' + String(6000 + seq), o.id]);
    await db.query(`UPDATE order_submissions SET campaign_application_id = $2 WHERE id = $1`, [o.id, a.id]);
    await db.query(`INSERT INTO campaign_participants (sheet_id, tab_name, seq, row_json, source, active, phone8, recipient_name, identity_key, order_submission_id)
       VALUES ($1,$2,$3,$4::jsonb,'worktable',TRUE,$5,'김블로',$6,$7)`, [sheet, tab, seq, J(rowJson), '2345' + String(6000 + seq), 'g:' + seq, o.id]);
    return { sheetId: sheet, tabName: tab, rowIndex: seq };
  };
  const rowOf = async k => (await db.query(`SELECT * FROM blog_post_checks WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3`, [k.sheetId, k.tabName, k.rowIndex])).rows[0];
  const logOf = async k => (await db.query(`SELECT kind, status, actor FROM blog_post_check_log WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3 ORDER BY id`, [k.sheetId, k.tabName, k.rowIndex])).rows;
  const run = (k, o = {}) => B.runCheck({ ...k, postUrl: 'https://blog.naver.com/abc/123456789', source: 'blogger', db: pool, readFacts: async () => ({ ok: true, facts: facts(), readUrl: 'https://blog.naver.com/PostView.naver?blogId=abc&logNo=123456789' }), ...o });

  console.log('\n  [점검 실행]');
  const nog = await addRow({ camp: 'camp_n', sheet: 'SHEET_N', tab: '무가이드탭' });
  let r = await run(nog);
  t('★★ 가이드 없는 공고 = 점검 줄 0 · 읽기 0 = 종전 그대로(보류 없음)', r.ok && r.skipped === 'no_guide' && !(await rowOf(nog)));
  let reads = 0;
  await run(nog, { readFacts: async () => { reads++; return { ok: true, facts: facts() }; } });
  t('가이드 없으면 게시물을 읽지도 않는다', reads === 0);

  const k1 = await addRow();
  r = await run(k1);
  let row = await rowOf(k1);
  t('★★ 전부 맞으면 pass · 보류 없음 · 항목 7개 값이 남는다(기준·측정값) · 읽은 주소·시각·가이드 스냅샷', r.status === 'pass' && row.status === 'pass' && row.fail_count === 0 && !B.isHold(row) && row.items.length === 7
    && row.items[2].key === 'minPhotos' && row.items[2].actual === 12 && row.items[2].expected === 10 && row.read_url.includes('PostView.naver') && row.checked_at && row.guide_snapshot.mainKeyword === '휴그로' && row.source === 'blogger' && row.review_state === 'none', row);
  t('★ 저장한 사실에 본문 글(bodyText)은 없다 — 숫자·목록만', row.facts && !('bodyText' in row.facts) && row.facts.imageCount === 12 && J(row.facts.links) === J(['https://smartstore.naver.com/s/products/1']));

  const k2 = await addRow();
  await run(k2, { readFacts: async () => ({ ok: true, facts: facts({ title: '그냥 후기', imageCount: 3, charCount: 100, videoCount: 0, links: [], adMarks: [] }), readUrl: 'x' }) });
  row = await rowOf(k2);
  t('★★ 미달: fail · 미달 개수 · 보류 · 미달 항목 키가 남는다', row.status === 'fail' && row.fail_count === 6 && B.isHold(row) && row.items.filter(i => i.status === 'fail').map(i => i.key).join() === 'mainKeyword,minPhotos,minChars,video,purchaseLink,adMark', row.items.map(i => i.key + i.status));

  const k3 = await addRow();
  await run(k3, { readFacts: async () => ({ ok: false, reason: 'http_404', error: 'x' }) });
  row = await rowOf(k3);
  t('★★ 글을 못 읽음(404·비공개·차단·시간 초과·형식 변경) = unknown(확인 필요) · 보류 · 사유 코드 · 미달 0', row.status === 'unknown' && row.fail_count === 0 && row.unknown_count === 7 && row.read_reason === 'http_404' && B.isHold(row));
  const v3 = B.viewOf(row);
  t('보기: 확인 필요 라벨 · hold=true · 항목마다 사람 말(상세/문장)', v3.label === '확인 필요' && v3.hold === true && v3.items.length === 7 && v3.items.every(i => i.text && i.line), v3);

  const k4 = await addRow();
  let mid = null;
  r = await run(k4, { readFacts: async () => { mid = await rowOf(k4); return { ok: true, facts: facts() }; } });
  t('★★ 읽기 **전에** 줄이 먼저 생긴다(점검 대기 = unknown · pending = 보류) — 읽는 도중 서버가 죽어도 입금이 새지 않는다', mid && mid.status === 'unknown' && mid.read_reason === 'pending' && B.isHold(mid) && (await rowOf(k4)).status === 'pass');

  const k5 = await addRow();
  r = await run(k5, { readFacts: async () => { throw new Error('boom'); } });
  row = await rowOf(k5);
  t('★★ 읽다 던져도 점검은 던지지 않고(제출 성공 불변) 줄은 「점검 대기=확인 필요」로 남아 보류된다', r.ok === false && r.reason === 'check_failed' && row && row.status === 'unknown' && row.read_reason === 'pending' && B.isHold(row));

  const k6 = await addRow();
  await run(k6, { postUrl: '', readFacts: async () => { throw new Error('읽으면 안 됨'); } });
  row = await rowOf(k6);
  t('주소가 없으면(작업표 칸에도 없음) 읽지 않고 확인 필요(no_post_url)', row.status === 'unknown' && row.read_reason === 'no_post_url' && row.unknown_count === 7);

  console.log('\n  [재제출 · 직원 재점검 · 수정 요청 · 확인 완료]');
  const k7 = await addRow();
  await run(k7, { readFacts: async () => ({ ok: true, facts: facts({ imageCount: 2 }), readUrl: 'x' }) });
  t('(준비) 미달 줄', (await rowOf(k7)).status === 'fail');
  const csCalls = []; let csMode = 'ok';
  const cs = require('../src/services/csBridge.service');
  const csOrig = cs.postAdminNotice;
  cs.postAdminNotice = async a => { csCalls.push(a); if (csMode === 'throw') throw new Error('cs down'); return csMode === 'null' ? null : { threadId: 1 }; };
  let q = await B.requestFix({ ...k7, reason: '   ', by: '이만수', db: pool });
  t('★ 수정 요청은 사유 필수(빈 글 400) · 점검 줄이 없으면 404 — 쓰기 0', q.ok === false && q.status === 400 && (await rowOf(k7)).review_state === 'none' && csCalls.length === 0
    && (await B.requestFix({ ...nog, reason: '고쳐 주세요', by: 'x', db: pool })).status === 404);
  t('사유 1001자는 거절', (await B.requestFix({ ...k7, reason: '가'.repeat(1001), by: 'x', db: pool })).status === 400);
  q = await B.requestFix({ ...k7, reason: '사진이 2장이에요 (10장 이상 필요)\n직원 메모: 동영상도 넣어 주세요', by: '이만수', db: pool });
  row = await rowOf(k7);
  t('★★ 수정 요청: requested · 사유·누가·언제 저장 · 미달이어도 통과여도 보류', q.ok && row.review_state === 'requested' && row.request_reason.includes('사진이 2장') && row.review_by === '이만수' && row.review_at && B.isHold(row));
  t('★★ 블로거 1:1 안내가 한 건 나갔다(notified=true)', q.notified === true && csCalls.length === 1);
  t('1:1 요청 내용(본계정 번호 · 이름 · 사유 줄 · 다시 제출 안내)', csCalls.length === 1 && csCalls[0].phone8.length === 8 && csCalls[0].reviewerName === '김블로' && csCalls[0].message.includes('[포스팅 수정 요청]') && csCalls[0].message.includes('· 사진이 2장이에요') && csCalls[0].message.includes('다시 제출') && csCalls[0].message.includes('처음 제출한 시각 그대로') && csCalls[0].by === B.SENDER, csCalls[0]);
  csMode = 'throw';
  const k7b = await addRow(); await run(k7b, { readFacts: async () => ({ ok: true, facts: facts({ imageCount: 2 }), readUrl: 'x' }) });
  q = await B.requestFix({ ...k7b, reason: '사진 부족', by: 'x', db: pool });
  t('★ 1:1 안내가 실패해도 수정 요청은 저장된다(막다른 길 아님 · notified=false + 사유 코드)', q.ok && q.notified === false && q.notifyReason === 'cs_exception' && (await rowOf(k7b)).review_state === 'requested');
  csMode = 'ok';

  // 재제출(블로거) — 확인 상태를 처음으로 · 다시 점검
  r = await run(k7, { readFacts: async () => ({ ok: true, facts: facts(), readUrl: 'y' }) });
  row = await rowOf(k7);
  t('★★ 블로거가 고쳐 다시 내면: 수정 요청이 풀리고(none) 다시 점검한 결과가 판정한다(통과 → 보류 없음) · 사유는 비운다', row.review_state === 'none' && row.status === 'pass' && row.request_reason === '' && !B.isHold(row));
  t('기록: 점검 → 수정 요청 → 재제출 → 점검(덧붙이기만)', J((await logOf(k7)).map(l => l.kind)) === J(['check', 'request_fix', 'resubmit', 'check']));

  const k8 = await addRow();
  await run(k8, { readFacts: async () => ({ ok: true, facts: facts({ imageCount: 1 }), readUrl: 'x' }) });
  const c = await B.confirm({ ...k8, by: '박은비', db: pool });
  row = await rowOf(k8);
  t('★★ [확인 완료]: 점검이 미달이어도 사람이 넘긴다 — confirmed · 누가·언제 · 보류 풀림 · 결과(미달)는 그대로 남는다', c.ok && row.review_state === 'confirmed' && row.review_by === '박은비' && row.review_at && row.status === 'fail' && !B.isHold(row));
  t('확인 완료는 두 번 눌러도 안전(already) · 점검 줄이 없으면 404', (await B.confirm({ ...k8, by: 'x', db: pool })).already === true && (await B.confirm({ ...nog, by: 'x', db: pool })).status === 404);
  // 직원 재점검은 확인 상태를 지킨다
  await B.recheck({ ...k8, by: '박은비', db: pool, readFacts: async () => ({ ok: true, facts: facts({ imageCount: 1 }), readUrl: 'z' }) });
  row = await rowOf(k8);
  t('★★ 직원 [다시 점검]은 확인 완료를 풀지 않는다(결과만 새로 · 확인 상태 유지) · source=staff_recheck', row.review_state === 'confirmed' && row.source === 'staff_recheck' && !B.isHold(row));
  // 확인 완료 뒤 블로거가 다시 제출하면 처음부터
  await run(k8, { readFacts: async () => ({ ok: true, facts: facts({ imageCount: 1 }), readUrl: 'w' }) });
  t('★ 확인 완료 뒤에 블로거가 글을 다시 내면 새 제출이라 확인 상태가 처음으로(미달이면 다시 보류)', (await rowOf(k8)).review_state === 'none' && B.isHold(await rowOf(k8)));
  t('수정 요청 중인 줄에 직원이 [확인 완료] = 풀림(요청 취소와 같다)', await (async () => { await B.requestFix({ ...k8, reason: '다시', by: 'x', db: pool, notify: false }); await B.confirm({ ...k8, by: 'x', db: pool }); return (await rowOf(k8)).review_state === 'confirmed'; })());
  const rc0 = await B.recheck({ ...nog, by: 'x', db: pool });
  t('가이드 없는 줄에 [다시 점검]은 409 문장(점검할 가이드가 없어요)', rc0.ok === false && rc0.status === 409);
  // 가이드를 나중에 지운 줄
  const kd = await addRow(); await run(kd, { readFacts: async () => ({ ok: true, facts: facts({ imageCount: 1 }), readUrl: 'x' }) });
  await db.query(`UPDATE recruit_campaigns SET blog_guide = NULL WHERE id = 'camp_g'`);
  const rd = await B.recheck({ ...kd, by: 'x', db: pool });
  row = await rowOf(kd);
  t('★ 가이드를 나중에 지운 공고의 줄은 [다시 점검]이 통과로 접어 보류를 푼다(기록은 남긴다)', rd.ok && row.status === 'pass' && row.read_reason === 'no_guide' && !B.isHold(row));
  await db.query(`UPDATE recruit_campaigns SET blog_guide = $1::jsonb WHERE id = 'camp_g'`, [J(GUIDE)]);
  await db.query(`UPDATE recruit_campaigns SET blog_guide = '{"minPhotos":-5,"mainKeyword":"a"}'::jsonb WHERE id = 'camp_g'`);
  const ki = await addRow(); await run(ki, { readFacts: async () => { throw new Error('읽으면 안 됨'); } });
  row = await rowOf(ki);
  t('★ 가이드 값이 깨져 있으면 0 으로 접지 않고 확인 필요(guide_invalid · 보류)', row.status === 'unknown' && row.read_reason === 'guide_invalid' && B.isHold(row));
  await db.query(`UPDATE recruit_campaigns SET blog_guide = $1::jsonb WHERE id = 'camp_g'`, [J(GUIDE)]);
  cs.postAdminNotice = csOrig;

  console.log('\n  [입금 보류 재료 · 보기 · 제출 대기]');
  const keys = [k1, k2, k3, k7, k8, nog, kd];
  const holds = await B.holdKeysForRows(pool, keys);
  const want = new Set([k2, k3, k8].map(k => B.rowKey(k.sheetId, k.tabName, k.rowIndex)));   // k1 통과 · k7 재제출 통과 · k8 확인 완료(풀림 → 이어서 위에서 none+fail 로 되돌린 뒤 다시 confirm 됨) · nog 줄 없음 · kd 통과
  const k8state = await rowOf(k8);
  t('★★ holdKeysForRows: 보류인 줄만(미달 k2 · 확인 필요 k3) — 통과·확인 완료·줄 없음은 빠진다', holds.has(B.rowKey(k2.sheetId, k2.tabName, k2.rowIndex)) && holds.has(B.rowKey(k3.sheetId, k3.tabName, k3.rowIndex))
    && !holds.has(B.rowKey(k1.sheetId, k1.tabName, k1.rowIndex)) && !holds.has(B.rowKey(nog.sheetId, nog.tabName, nog.rowIndex)) && !holds.has(B.rowKey(kd.sheetId, kd.tabName, kd.rowIndex)) && (k8state.review_state === 'confirmed') === !holds.has(B.rowKey(k8.sheetId, k8.tabName, k8.rowIndex)), [...holds]);
  void want;
  const failPool = { query: async () => { throw Object.assign(new Error('db down'), { code: '57P01' }); } };
  t('★ 보류 재료 조회 실패 = null(호출부가 블로그 줄을 보류 — fail-closed) · 빈 입력 = 빈 집합', (await B.holdKeysForRows(failPool, keys)) === null && (await B.holdKeysForRows(pool, [])).size === 0);
  t('보류 SQL 도 같은 판정: 줄 하나가 pass/none → 조회 결과 없음', !(await B.holdKeysForRows(pool, [k1])).size);

  const vt = await B.viewsForTab(pool, SH, TAB);
  t('★ 작업보드 칸 규칙: 가이드가 있는 작업이면 칸이 선다 · 줄별 보기(라벨·hold)', vt.column === true && vt.tabGuide === true && vt.bySeq.get(k2.rowIndex).label === '미달 6' && vt.bySeq.get(k2.rowIndex).hold === true && vt.bySeq.get(k1.rowIndex).label === '통과');
  const vn = await B.viewsForTab(pool, 'SHEET_N', '무가이드탭');
  t('★★ 가이드도 점검 줄도 없는 작업은 칸이 없다(column=false = 종전 표 그대로)', vn.column === false && vn.tabGuide === false && vn.bySeq.size === 0);
  t('조회 실패는 null(표는 뜬다 · 칸만 빠진다)', (await B.viewsForTab(failPool, SH, TAB)) === null);
  const dt = await B.detailFor({ ...k2, db: pool });
  t('상세: 항목별 상세·문장 · 수정 요청 사유 자동 채움(미달 문장 줄바꿈) · 기록 최근 순', dt.view.items.length === 7 && dt.view.autoReason.split('\n').length === 6 && dt.view.autoReason.includes('사진이 3장이에요 (10장 이상 필요)') && dt.view.history[0].kind === 'check' && dt.view.postUrl.includes('blog.naver.com'), dt.view.autoReason);
  t('상세 — 줄이 없으면 view:null', (await B.detailFor({ ...nog, db: pool })).view === null);

  const fx = await B.fixRequestsForRows(pool, [k7b, k1, nog]);
  t('★ 블로거 화면 재료: 수정 요청이 걸린 줄만(사유·시각) — 나머지는 키 없음', fx.size === 1 && fx.get(B.rowKey(k7b.sheetId, k7b.tabName, k7b.rowIndex)).reason === '사진 부족' && (await B.fixRequestsForRows(failPool, [k7b])).size === 0);

  // 제출 대기 SQL
  await db.query(`CREATE TABLE IF NOT EXISTS _t_ri (sheet_id text, tab_name text, row_index int, is_submitted boolean)`);
  await db.query(`INSERT INTO _t_ri VALUES ($1,$2,$3,TRUE),($1,$2,$4,TRUE),($1,$2,$5,FALSE)`, [SH, TAB, k7b.rowIndex, k1.rowIndex, 99999]);
  const sq = await db.query(`SELECT row_index, ${B.submittedExceptFixSql('ri.is_submitted', 'ri')} AS s FROM _t_ri ri ORDER BY row_index`);
  const sm = Object.fromEntries(sq.rows.map(x => [x.row_index, x.s]));
  t('★★ 제출 대기 SQL: 수정 요청 줄은 제출 완료가 아니다(false) · 다른 줄·점검 줄 없는 줄은 그대로(true/false)', sm[k7b.rowIndex] === false && sm[k1.rowIndex] === true && sm[99999] === false, sm);
  await B.confirm({ ...k7b, by: 'x', db: pool });
  const sq2 = await db.query(`SELECT ${B.submittedExceptFixSql('ri.is_submitted', 'ri')} AS s FROM _t_ri ri WHERE row_index = $1`, [k7b.rowIndex]);
  t('[확인 완료]로 요청이 풀리면 다시 제출 완료로 닫힌다', sq2.rows[0].s === true);

  // 블로거 가이드 보기
  const gv = await require('../src/services/blogGuide.service').guideViewsForRows(pool, [k1, nog]);
  t('★ 블로거 제출 창 가이드: 줄의 공고 가이드 문장 목록(가이드 없는 공고 줄은 키 없음)', gv.size === 1 && gv.get(B.rowKey(k1.sheetId, k1.tabName, k1.rowIndex)).items.length === 7 && gv.get(B.rowKey(k1.sheetId, k1.tabName, k1.rowIndex)).items[0].text.includes('휴그로'));

  // 저장
  const GS = require('../src/services/blogGuide.service');
  const wr = [];
  const spy = { query: async (sql, p) => { wr.push([sql, p]); return { rows: [] }; } };
  t('★ 저장: 틀린 값은 쓰지 않고 말한다 · 안 보냄=쓰기 0 · 블로그 아닌 공고는 쓰지 않고 말한다 · 비움은 NULL', (await GS.saveBlogGuide(spy, 'c1', { minPhotos: -1 }, { work_kind: 'blog' })) && wr.length === 0
    && (await GS.saveBlogGuide(spy, 'c1', undefined, { work_kind: 'blog' })) === null && wr.length === 0
    && /블로그체험단 공고에서만/.test(await GS.saveBlogGuide(spy, 'c1', { mainKeyword: 'a' }, { work_kind: 'review' })) && wr.length === 0
    && (await GS.saveBlogGuide(spy, 'c1', {}, { work_kind: 'blog' })) === null && wr.length === 1 && wr[0][1][1] === null);
  t('저장 값은 정규화된 JSON(기본 사진 10 · 글자 1000 채움)', await (async () => { wr.length = 0; await GS.saveBlogGuide(spy, 'c1', { mainKeyword: ' 휴그로 ' }, { work_kind: 'blog' }); const g = JSON.parse(wr[0][1][1]); return g.mainKeyword === '휴그로' && g.minPhotos === 10 && g.minChars === 1000; })());
  t('공개 보기: 문장 목록 + 메모(원본 숫자 칸 없음) · 가이드 없음=null', await (async () => { const v = GS.publicView(GUIDE); return v && v.items.length === 7 && !('minPhotos' in v) && GS.publicView(null) === null && GS.publicView({ minPhotos: -1 }) === null; })());


  console.log('\n  [자동 검토 반영 — 겹친 점검 · 점검 기록 유실 · 공고 해석 · 가이드 해제 뒤 재제출]');
  const sleepMs = ms => new Promise(r => setTimeout(r, ms));
  // F1) 겹친 점검: 느린 옛 점검이 나중에 끝나도 새 제출의 결과를 덮지 못한다
  await db.query(`UPDATE recruit_campaigns SET blog_guide = $1::jsonb WHERE id = 'camp_g'`, [J(GUIDE)]);
  const kf1 = await addRow();
  await run(kf1, { readFacts: async () => ({ ok: true, facts: facts({ imageCount: 1 }), readUrl: 'first' }) });   // 먼저 미달 줄
  let releaseSlow; const slowGate = new Promise(r => { releaseSlow = r; });
  const slow = B.runCheck({ ...kf1, source: 'staff_recheck', by: '직원', db: pool, readFacts: async () => { await slowGate; return { ok: true, facts: facts(), readUrl: 'OLD-PASS' }; } });   // 직원이 옛 주소를 재점검(통과가 나올 느린 읽기)
  await sleepMs(30);
  await run(kf1, { postUrl: 'https://blog.naver.com/abc/987654321', readFacts: async () => ({ ok: true, facts: facts({ imageCount: 1 }), readUrl: 'NEW-FAIL' }) });   // 블로거가 새 주소로 다시 제출 → 미달
  releaseSlow(); const slowOut = await slow;
  row = await rowOf(kf1);
  t('★★★ F1 겹친 점검: 나중에 끝난 옛 점검(통과)이 새 제출(미달)의 결과·주소를 덮지 못한다 → 보류 유지', row.status === 'fail' && row.read_url === 'NEW-FAIL' && row.post_url.includes('987654321') && B.isHold(row) && slowOut.stale === true, [row.status, row.read_url, slowOut]);
  const kf1b = await addRow();
  await run(kf1b, { readFacts: async () => ({ ok: true, facts: facts({ imageCount: 1 }), readUrl: 'a' }) });
  await B.confirm({ ...kf1b, by: '직원', db: pool });
  let rel2; const g2 = new Promise(r => { rel2 = r; });
  const inflight = B.runCheck({ ...kf1b, source: 'staff_recheck', by: '직원', db: pool, readFacts: async () => { await g2; return { ok: true, facts: facts(), readUrl: 'b' }; } });
  await sleepMs(30); await B.requestFix({ ...kf1b, reason: '다시', by: '직원', db: pool, notify: false }); rel2(); const io = await inflight;
  t('직원이 확인 완료·수정 요청을 누르는 일은 진행 중인 점검 결과를 버리게 하지 않는다(세대는 제출만 바꾼다)', io.ok && !io.stale && (await rowOf(kf1b)).status === 'pass' && (await rowOf(kf1b)).review_state === 'requested');

  // F2) 점검 기록이 못 만들어져도 가이드 공고의 제출 줄은 입금이 새지 않는다
  const kf2 = await addRow();
  const flaky = { query: async (sql, p) => { if (/FROM campaign_participants cp/.test(sql) && /LEFT JOIN order_submissions/.test(sql)) throw Object.assign(new Error('transient'), { code: '57P01' }); return pool.query(sql, p); } };
  const r2 = await B.runCheck({ ...kf2, postUrl: 'https://blog.naver.com/abc/55555555', source: 'blogger', db: flaky, readFacts: async () => ({ ok: true, facts: facts() }) });
  t('★★★ F2a 맥락 조회가 일시 실패해도 「점검 대기」 줄을 남긴다(가이드 없는 공고였는지 모르므로 보류가 안전)', r2.ok === false && (await rowOf(kf2)) && (await rowOf(kf2)).read_reason === 'pending' && B.isHold(await rowOf(kf2)));
  await db.query(`DELETE FROM blog_post_checks WHERE row_index = $1 AND sheet_id = $2`, [kf2.rowIndex, kf2.sheetId]);
  await db.query(`UPDATE campaign_participants SET is_submitted = TRUE WHERE sheet_id=$1 AND tab_name=$2 AND seq=$3`, [kf2.sheetId, kf2.tabName, kf2.rowIndex]);
  const hk = await B.holdKeysForRows(pool, [kf2, nog]);
  t('★★★ F2b 가이드 공고의 제출 줄에 점검 기록이 아예 없으면(유실) 보류 · 가이드 없는 공고의 줄은 보류 없음', hk.has(B.rowKey(kf2.sheetId, kf2.tabName, kf2.rowIndex)) && !hk.has(B.rowKey(nog.sheetId, nog.tabName, nog.rowIndex)), [...hk]);
  const kf2c = await addRow();   // 아직 제출 전(is_submitted 거짓)인 줄은 점검 기록이 없어도 보류 사유를 붙이지 않는다
  t('제출 전 줄은 기록이 없어도 보류 사유 없음', !(await B.holdKeysForRows(pool, [kf2c])).size);
  const vt2 = await B.viewsForTab(pool, kf2.sheetId, kf2.tabName);
  t('작업보드: 기록 없는 가이드 줄은 「점검 전」으로 보이고 보류로 센다', vt2.noRecordHoldSeqs.has(kf2.rowIndex));
  const cf = await B.confirm({ ...kf2, by: '박은비', db: pool });
  t('★ F2c 기록이 없는 줄도 [확인 완료]로 풀 수 있다(막다른 길 없음) — 누가·언제 남김', cf.ok && (await rowOf(kf2)).review_state === 'confirmed' && !(await B.holdKeysForRows(pool, [kf2])).size);
  const kn = await addRow({ camp: 'camp_n', sheet: 'SHEET_N', tab: '무가이드탭' });
  t('가이드 없는 공고 줄에는 [확인 완료]도 404(점검할 것이 없다)', (await B.confirm({ ...kn, by: 'x', db: pool })).status === 404);

  // F4) 가이드를 뗀 공고에서 수정 요청 중이던 줄을 블로거가 다시 내면 요청도 풀린다
  const kf4 = await addRow();
  await run(kf4, { readFacts: async () => ({ ok: true, facts: facts({ imageCount: 1 }), readUrl: 'x' }) });
  await B.requestFix({ ...kf4, reason: '사진', by: '직원', db: pool, notify: false });
  await db.query(`UPDATE recruit_campaigns SET blog_guide = NULL WHERE id = 'camp_g'`);
  await run(kf4, { readFacts: async () => { throw new Error('읽으면 안 됨'); } });   // 블로거 재제출
  row = await rowOf(kf4);
  t('★★ F4 가이드를 뗀 뒤 블로거 재제출: pass 로 접히고 수정 요청도 풀린다(보류 없음 · 사유 비움)', row.status === 'pass' && row.review_state === 'none' && row.request_reason === '' && !B.isHold(row), row);
  const kf4b = await addRow(); await db.query(`UPDATE recruit_campaigns SET blog_guide = $1::jsonb WHERE id = 'camp_g'`, [J(GUIDE)]);
  await run(kf4b, { readFacts: async () => ({ ok: true, facts: facts({ imageCount: 1 }), readUrl: 'x' }) });
  await B.requestFix({ ...kf4b, reason: '사진', by: '직원', db: pool, notify: false });
  await db.query(`UPDATE recruit_campaigns SET blog_guide = NULL WHERE id = 'camp_g'`);
  await B.recheck({ ...kf4b, by: '직원', db: pool });   // 직원 재점검은 요청을 풀지 않는다(블로거의 새 제출만 푼다)
  t('직원 [다시 점검]은 수정 요청을 풀지 않는다(가이드 뗀 경우도)', (await rowOf(kf4b)).review_state === 'requested');
  await db.query(`UPDATE recruit_campaigns SET blog_guide = $1::jsonb WHERE id = 'camp_g'`, [J(GUIDE)]);

  // F5) 같은 작업에 옛 공고(가이드 없음) + 새 공고(가이드 있음): 줄은 자기 공고를 따른다 — 보이는 가이드와 점검 기준이 같은 해석
  await db.query(`INSERT INTO recruit_campaigns (id, title, status, work_kind, linked_sheet_id, linked_tab_name, landing_url, blog_guide, created_at)
    VALUES ('camp_old', '옛 공고', 'closed', 'blog', 'SHEET_S', '공유탭', 'https://smartstore.naver.com/s/products/9', NULL, now() - interval '3 day'),
           ('camp_new', '새 공고', 'active', 'blog', 'SHEET_S', '공유탭', 'https://smartstore.naver.com/s/products/9', $1::jsonb, now())`, [J({ ...GUIDE, mainKeyword: '새키워드' })]);
  const ko = await addRow({ camp: 'camp_old', sheet: 'SHEET_S', tab: '공유탭' });
  const kw = await addRow({ camp: 'camp_new', sheet: 'SHEET_S', tab: '공유탭' });
  const gv5 = await require('../src/services/blogGuide.service').guideViewsForRows(pool, [ko, kw]);
  const ctxO = await B.loadContext(pool, ko), ctxW = await B.loadContext(pool, kw);
  t('★★★ F5 옛 공고 소속 줄: 보이는 가이드 없음 · 점검 기준도 없음(같은 해석) / 새 공고 소속 줄: 둘 다 새 가이드', !gv5.has(B.rowKey(ko.sheetId, ko.tabName, ko.rowIndex)) && ctxO.guideState.state === 'none' && ctxO.campaignId === 'camp_old'
    && gv5.has(B.rowKey(kw.sheetId, kw.tabName, kw.rowIndex)) && ctxW.guideState.state === 'ok' && ctxW.campaignId === 'camp_new' && gv5.get(B.rowKey(kw.sheetId, kw.tabName, kw.rowIndex)).items[0].text.includes('새키워드'));
  await db.query(`UPDATE campaign_participants SET is_submitted = TRUE WHERE sheet_id='SHEET_S'`);
  t('옛 공고 소속 제출 줄은 새 공고의 가이드 때문에 보류되지 않는다(기록 없음 + 자기 공고 가이드 없음)', !(await B.holdKeysForRows(pool, [ko])).size && (await B.holdKeysForRows(pool, [kw])).size === 1);

  // F3) 인증 내역(소유자 이력) 쪽도 같은 SQL 조각을 쓴다
  t('★ F3 수정 요청 SQL 조각 한 곳(fixRequestedSql) — 제출 대기 조각과 같은 근거', typeof B.fixRequestedSql === 'function' && B.fixRequestedSql('p').includes("review_state = 'requested'") && B.submittedExceptFixSql('x', 'ri').includes(B.fixRequestedSql('ri')));
  const rh = read(SRC('services/reviewerHistory.service.js'));
  t('★ F3 인증 내역 선택(대기·완료·건수)이 수정 요청 줄을 대기로 본다(완료 기록 fulfilled 는 그대로)', /const fix=require\('\.\/blogPostCheck\.service'\)\.fixRequestedSql\('p'\)/.test(rh) && /OR \(p\.review_obligation_status='fulfilled' AND \$\{fix\}\)/.test(rh) && /FILTER\(WHERE \$\{doneSql\}\)/.test(rh));


  console.log(`\n✅ blogPostCheck — 통과 ${pass}`);
})().catch(e => { console.error(e); process.exit(1); });
