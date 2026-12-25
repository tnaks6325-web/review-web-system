#!/usr/bin/env node
/**
 * 회귀가드 — 블로그체험단 블덱스 등급 기록 · 공고별 최소 등급 (서버 · 결정 508 · migration 245)
 * 실행: node tests/blogGradeApi.test.js
 *
 *  §1 등급 저장 API — 실제 라우터(trackb 위임 포함) + 스텁 pool
 *     권한: 인트라넷 SSO admin/staff 토큰 200 · 광고주·리뷰어·토큰 없음 거절 · 잘못된 등급 400
 *     blog_id 는 요청 본문이 아니라 그 신청의 blog_url 에서(서버) · 아이디를 못 뽑으면 거절(쓰기 0)
 *  §2 신청 목록 응답 — 아이디·최신 등급 주석 · 표 없음/조회 실패 fail-soft(응답을 막지 않는다)
 *  §3 최소 등급 저장 — 블로그만 · 허용값만 · 큰 INSERT/UPDATE 에 끼우지 않고 따로 UPDATE · 연결 공고(dual 생성·수정)도
 *  §4 공개 응답에 없다 · 스코프 화이트리스트에 없다 · 프록시 목록
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://u:***@127.0.0.1:1/none';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'blog-grade-api-secret';

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const CAMP_SRC = read('src/routes/campaign.routes.js');
const TB_SRC = read('src/routes/trackB.routes.js');

let passed = 0;
function ok(name, cond, extra) { assert(cond, name + (extra ? ' — ' + extra : '')); passed++; console.log('  ✓ ' + name); }

/* ── 스텁 pool ─────────────────────────────────────────────── */
const pool = require('../src/db/pool');
const scn = { app: null, reviewers: [{ id: '11111111-2222-3333-4444-555555555555' }], insertErr: null, gradeRows: [], gradeErr: null, minGrade: '' };
let inserts = [];
let queries = [];
pool.query = async (sql, params) => {
  const s = String(sql);
  queries.push({ sql: s, params });
  if (/FROM workdesk_editors/.test(s)) return { rows: [] };
  if (/FROM campaign_applications WHERE id = \$1 AND campaign_id = \$2/.test(s)) {
    const [aid, cid] = params;
    return { rows: scn.app && scn.app.id === Number(aid) && scn.app.campaign_id === cid ? [scn.app] : [] };
  }
  if (/FROM reviewers WHERE phone8/.test(s)) return { rows: scn.reviewers };
  if (/INSERT INTO reviewer_blog_grades/.test(s)) {
    if (scn.insertErr) throw scn.insertErr;
    inserts.push(params);
    return { rows: [{ checked_at: new Date('2026-12-18T05:03:00Z') }] };
  }
  if (/FROM reviewer_blog_grades/.test(s)) {
    if (scn.gradeErr) throw scn.gradeErr;
    return { rows: scn.gradeRows };
  }
  if (/SELECT min_blog_grade FROM recruit_campaigns/.test(s)) return { rows: [{ min_blog_grade: scn.minGrade }] };
  if (/UPDATE recruit_campaigns SET min_blog_grade/.test(s)) { scn.minUpdates = (scn.minUpdates || []).concat([params]); return { rows: [] }; }
  return { rows: [] };
};

const APP = (over) => Object.assign({ id: 9, campaign_id: 'camp1', blog_url: 'https://blog.naver.com/Hong_Gil/223000', phone8: '11112222', owner_phone8: '11112222', status: 'blog_pending' }, over || {});

(async () => {
  const express = require('express');
  const jwt = require('jsonwebtoken');
  const app = express(); app.use(express.json());
  app.use('/api/trackb', require('../src/routes/trackB.routes'));
  app.use('/api/campaign', require('../src/routes/campaign.routes'));
  const srv = await new Promise(res => { const x = app.listen(0, '127.0.0.1', () => res(x)); });
  const base = `http://127.0.0.1:${srv.address().port}/api`;
  const hit = async (method, p, tok, body) => {
    const headers = { 'Content-Type': 'application/json' };
    if (tok) headers.Authorization = 'Bearer ' + jwt.sign(tok, process.env.JWT_SECRET);
    const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    let b = null; try { b = await r.json(); } catch (_) { /* noop */ }
    return { status: r.status, body: b };
  };
  const T = {
    ssoAdmin: { role: 'admin', via: 'intranet', name: '이만수' },
    ssoStaff: { role: 'staff', via: 'intranet', ae: false, name: 'AE담당' },
    master: { role: 'master', name: '마스터' },
    adv: { role: 'advertiser', name: '광고주', advertiser_id: 1 },
    advLink: { role: 'advertiser', name: '광고주', advertiser_id: 1, via: 'link' },
    reviewerCamp: { role: 'admin', via: 'reviewer_campaign', iu: 'rv', ia: true, name: '리뷰어관리' },
    reviewerApp: { role: 'staff', aud: 'reviewer-app', name: '리뷰어' },
  };

  console.log('\n§1 등급 저장 API');
  scn.app = APP();
  let r = await hit('POST', '/trackb/campaigns/camp1/blog-grade', T.ssoAdmin, { applicationId: 9, grade: '준최5' });
  ok('★ 인트라넷 SSO admin 토큰 → trackb 경로 200(AE 가 403 으로 막다른 길에 서지 않는다)', r.status === 200 && r.body && r.body.ok === true, 'status=' + r.status + ' ' + JSON.stringify(r.body));
  ok('응답: blog_id·grade·checked_by·checked_at', r.body.blog_id === 'hong_gil' && r.body.grade === '준최5' && r.body.checked_by === '이만수' && !!r.body.checked_at);
  ok('INSERT 1건 — 아이디는 신청의 blog_url 에서(소문자) · 등급 순번 5 · 출처 blogdex · 공고/신청 번호',
    inserts.length === 1 && inserts[0][0] === 'hong_gil' && inserts[0][1] === '준최5' && inserts[0][2] === 5, JSON.stringify(inserts));
  const ins = inserts[0];
  ok('INSERT 파라미터에 리뷰어 id·공고 id·신청 id·기록자가 실린다', ins.includes('11111111-2222-3333-4444-555555555555') && ins.includes('camp1') && ins.includes(9) && ins.includes('이만수'));
  const insSql = queries.find(q => /INSERT INTO reviewer_blog_grades/.test(q.sql)).sql;
  ok('INSERT 칸 목록 = blog_id, grade, grade_rank, source, reviewer_id, campaign_id, application_id, checked_by',
    /\(blog_id, grade, grade_rank, source, reviewer_id, campaign_id, application_id, checked_by\)/.test(insSql));

  inserts = [];
  r = await hit('POST', '/trackb/campaigns/camp1/blog-grade', T.ssoStaff, { applicationId: 9, grade: '최적1+', blogId: 'evil', blog_id: 'evil2' });
  ok('인트라넷 SSO staff(명단 밖) 토큰 200(승인과 같은 게이트)', r.status === 200 && r.body.ok === true, 'status=' + r.status);
  ok('★ 본문의 blogId/blog_id 는 믿지 않는다 — 저장된 아이디는 신청의 blog_url 에서', inserts.length === 1 && inserts[0][0] === 'hong_gil' && !inserts.flat().includes('evil') && !inserts.flat().includes('evil2'));

  inserts = [];
  r = await hit('POST', '/campaign/admin/camp1/blog-grade', T.master, { applicationId: 9, grade: '일반' });
  ok('원본 경로(관리자·마스터)도 200', r.status === 200 && r.body.ok === true && inserts.length === 1);
  for (const [name, tok] of [['광고주', T.adv], ['광고주 링크', T.advLink], ['리뷰어 공고수정 토큰', T.reviewerCamp], ['리뷰어앱 토큰', T.reviewerApp], ['토큰 없음', null]]) {
    inserts = [];
    const a = await hit('POST', '/trackb/campaigns/camp1/blog-grade', tok, { applicationId: 9, grade: '준최5' });
    const b = await hit('POST', '/campaign/admin/camp1/blog-grade', tok, { applicationId: 9, grade: '준최5' });
    ok(`${name}: trackb·원본 모두 거절 + 쓰기 0`, a.status >= 401 && a.status <= 403 && b.status >= 401 && b.status <= 403 && inserts.length === 0, `trackb=${a.status} orig=${b.status}`);
  }

  console.log('\n   잘못된 요청 — 400/404 · 쓰기 0');
  for (const [name, body, want] of [
    ['등급 15단계 밖', { applicationId: 9, grade: '준최8' }, 400],
    ['등급 빈 값', { applicationId: 9, grade: '' }, 400],
    ['등급 없음', { applicationId: 9 }, 400],
    ['신청 번호 없음', { grade: '준최5' }, 400],
    ['신청 번호가 숫자 아님', { applicationId: 'x', grade: '준최5' }, 400],
    ['다른 공고의 신청', { applicationId: 77, grade: '준최5' }, 404],
  ]) {
    inserts = [];
    const x = await hit('POST', '/trackb/campaigns/camp1/blog-grade', T.ssoAdmin, body);
    ok(`${name} → ${want} · 쓰기 0`, x.status === want && x.body && x.body.ok === false && inserts.length === 0, `status=${x.status}`);
  }
  inserts = [];
  r = await hit('POST', '/trackb/campaigns/camp1/blog-grade', T.ssoAdmin, { applicationId: 9, grade: '최적4+' });
  ok('경계: 최적4+ = 순번 14 저장', r.status === 200 && inserts[0][2] === 14);

  scn.app = APP({ blog_url: 'https://naver.me/FabCd12' });
  inserts = [];
  r = await hit('POST', '/trackb/campaigns/camp1/blog-grade', T.ssoAdmin, { applicationId: 9, grade: '준최5' });
  ok('★ 아이디를 못 뽑는 주소(단축 주소 등)는 거절(400 · no_blog_id · 쓰기 0 — 엉뚱한 키로 기록하지 않는다)',
    r.status === 400 && r.body.reason === 'no_blog_id' && inserts.length === 0 && /블로그 아이디/.test(r.body.error));
  scn.app = APP({ blog_url: null });
  r = await hit('POST', '/trackb/campaigns/camp1/blog-grade', T.ssoAdmin, { applicationId: 9, grade: '준최5' });
  ok('블로그 주소가 없는 신청도 같은 거절', r.status === 400 && r.body.reason === 'no_blog_id' && inserts.length === 0);

  scn.app = APP();
  scn.reviewers = [];
  inserts = [];
  r = await hit('POST', '/trackb/campaigns/camp1/blog-grade', T.ssoAdmin, { applicationId: 9, grade: '준최5' });
  ok('리뷰어를 못 찾으면 reviewer_id 는 NULL 로 저장(저장은 성공)', r.status === 200 && inserts.length === 1 && inserts[0][4] === null);
  scn.reviewers = [{ id: 'a' }, { id: 'b' }];
  inserts = [];
  r = await hit('POST', '/trackb/campaigns/camp1/blog-grade', T.ssoAdmin, { applicationId: 9, grade: '준최5' });
  ok('같은 번호 리뷰어가 둘 이상이면 모호 — reviewer_id NULL(지어내지 않는다)', r.status === 200 && inserts[0][4] === null);
  scn.reviewers = [{ id: '11111111-2222-3333-4444-555555555555' }];

  scn.insertErr = Object.assign(new Error('relation "reviewer_blog_grades" does not exist'), { code: '42P01' });
  r = await hit('POST', '/trackb/campaigns/camp1/blog-grade', T.ssoAdmin, { applicationId: 9, grade: '준최5' });
  ok('표가 아직 없으면(42P01) 503 + 쉬운 안내(스택·영문 노출 없음)', r.status === 503 && r.body.ok === false && /[가-힣]/.test(r.body.error) && !/relation/.test(r.body.error));
  scn.insertErr = null;

  console.log('\n§2 신청 목록 응답 주석');
  const svc = require('../src/services/blogGrade.service');
  const rows = [
    { id: 1, blog_url: 'https://blog.naver.com/Hong_Gil/1', status: 'blog_pending' },
    { id: 2, blog_url: 'https://m.blog.naver.com/hong_gil', status: 'applied' },
    { id: 3, blog_url: 'https://blog.naver.com/other99', status: 'blog_pending' },
    { id: 4, blog_url: 'https://naver.me/zzz', status: 'blog_pending' },
    { id: 5, blog_url: '', status: 'submitted' },
  ];
  scn.gradeRows = [{ blog_id: 'hong_gil', grade: '준최5', checked_at: new Date('2026-12-17T01:00:00Z'), checked_by: '이만수' }];
  queries = [];
  await svc.annotateBlogGrades(pool, rows);
  eq2(rows.map(x => x.blog_id), ['hong_gil', 'hong_gil', 'other99', null, null], '행마다 blog_id(주소에서)');
  ok('최신 등급이 같은 아이디의 두 행에 붙는다(등급 · 기록 시각 · 기록자)', rows[0].blog_grade === '준최5' && rows[1].blog_grade === '준최5' && rows[0].blog_grade_checked_by === '이만수' && !!rows[0].blog_grade_checked_at);
  ok('기록이 없는 아이디·못 뽑은 행은 빈 값(등급 미확인)', rows[2].blog_grade === '' && rows[3].blog_grade === '' && rows[4].blog_grade === '' && rows[2].blog_grade_checked_at === null);
  ok('등급 조회는 한 번만(행마다 부르지 않는다) · 소문자 아이디 배열로', queries.filter(q => /FROM reviewer_blog_grades/.test(q.sql)).length === 1 && JSON.stringify(queries.find(q => /FROM reviewer_blog_grades/.test(q.sql)).params[0].sort()) === JSON.stringify(['hong_gil', 'other99']));
  ok('최신 1건만 고른다(DISTINCT ON … checked_at DESC)', /DISTINCT ON \(lower\(blog_id\)\)[\s\S]*ORDER BY lower\(blog_id\), checked_at DESC, id DESC/.test(queries.find(q => /FROM reviewer_blog_grades/.test(q.sql)).sql));

  for (const code of ['42P01', '42703', 'XX000']) {
    scn.gradeErr = Object.assign(new Error('db: ' + code), { code });
    const rr = [{ id: 1, blog_url: 'https://blog.naver.com/hong_gil', status: 'blog_pending' }];
    let threw = false;
    try { await svc.annotateBlogGrades(pool, rr); } catch (_) { threw = true; }
    ok(`★ 등급 조회 실패(${code}) → 던지지 않고 등급 없음으로(응답을 막지 않는다) · blog_id 는 그대로`, !threw && rr[0].blog_id === 'hong_gil' && rr[0].blog_grade === '');
  }
  scn.gradeErr = null;
  scn.minGrade = '준최4';
  ok('공고의 최소 등급 읽기(loadMinBlogGrade)', (await svc.loadMinBlogGrade(pool, 'camp1')) === '준최4');
  scn.minGrade = '쓰레기값';
  ok('저장된 값이 15단계가 아니면 기준 없음(\'\')으로 읽는다', (await svc.loadMinBlogGrade(pool, 'camp1')) === '');
  const savedQuery = pool.query;
  pool.query = async (s) => { if (/min_blog_grade/.test(String(s))) { const e = new Error('column does not exist'); e.code = '42703'; throw e; } return { rows: [] }; };
  ok('칸이 없어 읽기 실패해도 \'\'(던지지 않는다)', (await svc.loadMinBlogGrade(pool, 'camp1')) === '');
  pool.query = savedQuery;

  const APPS = CAMP_SRC.slice(CAMP_SRC.indexOf("router.get('/admin/:id/applications'"), CAMP_SRC.indexOf('_handlers.adminApplications ='));
  ok('applications 핸들러가 주석 서비스를 부르고 minBlogGrade 를 응답에 싣는다',
    /blogGradeSvc\.annotateBlogGrades\(pool, controlRows\)/.test(APPS) && /minBlogGrade/.test(APPS) && /blogGradeSvc\.loadMinBlogGrade\(pool, id\)/.test(APPS));
  ok('주석은 try/catch 로 감싸 응답 실패로 번지지 않는다', /try \{[^}]*annotateBlogGrades\(pool, controlRows\)[^}]*\}\s*catch/.test(APPS));
  ok('applications 의 기존 SQL 추출 규칙(`const { rows } = await pool.query(` 가 한 번뿐)을 깨지 않는다', (APPS.match(/const \{ rows \} = await pool\.query\(/g) || []).length === 1);

  console.log('\n§3 최소 등급 저장');
  scn.minUpdates = [];
  const blogRow = { id: 'camp1', work_kind: 'blog', linked_sheet_id: '', linked_tab_name: '' };
  let w = await svc.saveMinBlogGrade(pool, 'camp1', '준최4', blogRow);
  ok('블로그 공고 + 허용값 → 별도 UPDATE 1회 · 행에도 반영', w === null && scn.minUpdates.length === 1 && scn.minUpdates[0][1] === '준최4' && blogRow.min_blog_grade === '준최4');
  scn.minUpdates = [];
  w = await svc.saveMinBlogGrade(pool, 'camp1', '', Object.assign({}, blogRow));
  ok('빈 값(\'\') = 기준 없음으로 되돌리기도 저장', w === null && scn.minUpdates.length === 1 && scn.minUpdates[0][1] === '');
  scn.minUpdates = [];
  for (const v of [undefined, null]) {
    w = await svc.saveMinBlogGrade(pool, 'camp1', v, Object.assign({}, blogRow));
    ok(`${v === undefined ? 'undefined' : 'null'} = 유지(쓰기 0 · 이 칸이 없는 화면이 저장해도 안 지워진다)`, w === null && scn.minUpdates.length === 0);
  }
  w = await svc.saveMinBlogGrade(pool, 'camp1', '준최9', Object.assign({}, blogRow));
  ok('★ 허용값이 아니면 쓰지 않고 경고 문장을 돌려준다', typeof w === 'string' && /최소 블로그 등급/.test(w) && scn.minUpdates.length === 0);
  for (const kind of ['', 'review', 'qna', 'booking', 'receipt']) {
    w = await svc.saveMinBlogGrade(pool, 'camp1', '준최4', { id: 'camp1', work_kind: kind, linked_sheet_id: '', linked_tab_name: '' });
    ok(`★ 블로그가 아닌 공고(work_kind=${JSON.stringify(kind)})는 건드리지 않는다`, w === null && scn.minUpdates.length === 0);
  }
  // 공고 값이 비었으면 탭 값(연결 작업)이 판정한다 — 공고 > 탭(workKind 단일 출처)
  const wkc = require('../src/services/workKindContext.service');
  wkc.__setPoolForTest({ query: async () => ({ rows: [{ tab_work_kind: 'blog', camp_work_kind: '' }] }) });
  w = await svc.saveMinBlogGrade(pool, 'camp1', '최적1', { id: 'camp1', work_kind: '', linked_sheet_id: 'S', linked_tab_name: 'T' });
  ok('공고 종류가 비어도 연결 탭이 blog 면 저장(판정은 resolveWorkKind 단일 출처)', w === null && scn.minUpdates.length === 1 && scn.minUpdates[0][1] === '최적1');
  scn.minUpdates = [];
  wkc.__setPoolForTest({ query: async () => { throw new Error('tab lookup down'); } });
  w = await svc.saveMinBlogGrade(pool, 'camp1', '최적1', { id: 'camp1', work_kind: '', linked_sheet_id: 'S2', linked_tab_name: 'T2' });
  ok('종류 판정 불가(조회 실패)면 건드리지 않는다(모르면 블로그로 단정하지 않는다)', w === null && scn.minUpdates.length === 0);
  wkc.__setPoolForTest(null);
  const savedQ2 = pool.query;
  pool.query = async (s) => { if (/UPDATE recruit_campaigns SET min_blog_grade/.test(String(s))) throw new Error('boom'); return { rows: [] }; };
  w = await svc.saveMinBlogGrade(pool, 'camp1', '준최4', Object.assign({}, blogRow));
  ok('UPDATE 실패는 던지지 않고 경고 문장(공고 저장 자체는 유지)', typeof w === 'string' && /저장/.test(w));
  pool.query = savedQ2;

  const CREATE = CAMP_SRC.slice(CAMP_SRC.indexOf("router.post('/admin/create'"), CAMP_SRC.indexOf('_handlers.adminCreate ='));
  const UPDATE = CAMP_SRC.slice(CAMP_SRC.indexOf("router.put('/admin/:id', authMiddleware"), CAMP_SRC.indexOf('_handlers.adminUpdate ='));
  ok('create: 본문에서 min_blog_grade 를 받는다', /\bmin_blog_grade\b/.test(CREATE.slice(0, CREATE.indexOf('required_delivery_memo,') + 400)));
  ok('create 일반 경로: 저장 직후 별도 저장(_saveMinBlogGrade → 서비스) 호출', /blogGradeSvc\.saveMinBlogGrade\(pool, rows\[0\]\.id, min_blog_grade, rows\[0\]\)/.test(CREATE));
  const dualAt = CREATE.indexOf('if (isDualCreate) {\n      if (dualLink?.quota?.worktable)');
  const dualEnd = CREATE.indexOf('return res.json({ ok: true, data: rows[0], options: []', dualAt);
  ok('★ create 연결(dual) 경로에서도 저장하고 응답 경고를 싣는다(early return 이 이 칸을 건너뛰지 않는다)',
    dualAt > 0 && dualEnd > dualAt && /saveMinBlogGrade\(pool, rows\[0\]\.id, min_blog_grade, rows\[0\]\)/.test(CREATE.slice(dualAt, dualEnd)) && /minBlogGradeWarning/.test(CREATE.slice(dualEnd, dualEnd + 700)));
  ok('update: 본문에서 받는다', /\bmin_blog_grade\b/.test(UPDATE.slice(0, UPDATE.indexOf('required_delivery_memo,') + 400)));
  ok('★ update: 연결 공고(_bx)에서도 쓴다 — 공유 칸이 아니므로 _bx 여부와 무관하게 호출(_rdmStore 처럼 끄지 않는다)',
    /blogGradeSvc\.saveMinBlogGrade\(pool, id, min_blog_grade, rows\[0\]\)/.test(UPDATE) && !/_bx \? undefined : min_blog_grade/.test(UPDATE));
  ok('create·update 응답에 minBlogGradeWarning', (CREATE.match(/minBlogGradeWarning/g) || []).length >= 2 && /\.\.\.\(minBlogGradeWarning \? \{ minBlogGradeWarning \} : \{\}\)/.test(UPDATE));
  const insAt = CREATE.indexOf('INSERT INTO recruit_campaigns');
  const insBody = CREATE.slice(insAt, CREATE.indexOf('RETURNING', insAt));
  const updAt = UPDATE.indexOf('UPDATE recruit_campaigns SET');
  const updBody = UPDATE.slice(updAt, UPDATE.indexOf('RETURNING', updAt));
  ok('★ 큰 INSERT/UPDATE 에 칸을 끼우지 않았다(자리표시자 계수 가드 보호) — 두 SQL 본문에 min_blog_grade 0',
    insAt > 0 && updAt > 0 && insBody.length > 500 && updBody.length > 500 && !/min_blog_grade/.test(insBody) && !/min_blog_grade/.test(updBody));

  console.log('\n§4 노출·권한 표면');
  const pub1 = CAMP_SRC.match(/const PUBLIC_FIELDS_LEGACY = \[[\s\S]*?\];/)[0];
  const pub2 = CAMP_SRC.match(/const PUBLIC_FIELDS_PARTICIPATION = \[[\s\S]*?\];/)[0];
  ok('★ 공개 화이트리스트(레거시·참여형)에 min_blog_grade 없음', !/min_blog_grade/.test(pub1) && !/min_blog_grade/.test(pub2));
  const LIST_SQL = CAMP_SRC.slice(CAMP_SRC.indexOf("router.get('/list', async"), CAMP_SRC.indexOf('FROM recruit_campaigns', CAMP_SRC.indexOf("router.get('/list', async")));
  ok('★ 공개 /list SELECT 에 min_blog_grade 없음', !/min_blog_grade/.test(LIST_SQL));
  const scoped = CAMP_SRC.slice(CAMP_SRC.indexOf('async function _scopedCampaignEdit'), CAMP_SRC.indexOf('async function _scopedCampaignEdit') + 6000);
  ok('★ 스코프 토큰(리뷰어앱 공고수정) 화이트리스트에 넣지 않았다', !/min_blog_grade/.test(scoped));
  ok('trackb: POST /campaigns/:id/blog-grade = 승인과 같은 게이트(internal + campaignEditor) + 이름 위임',
    /router\.post\('\/campaigns\/:id\/blog-grade', authMiddleware, internalMiddleware, campaignEditorMiddleware/.test(TB_SRC)
    && /blogGrade: _handler\(_campRoutes, 'adminBlogGrade'\)/.test(TB_SRC));
  ok('원본: POST /admin/:id/blog-grade (adminOrMaster) + 핸들러 이름 등록', /router\.post\('\/admin\/:id\/blog-grade', authMiddleware, adminOrMasterMiddleware/.test(CAMP_SRC) && /_handlers\.adminBlogGrade = lastRouteHandler\(router\)/.test(CAMP_SRC));
  ok('등급 저장 라우트가 승인·반려 상태를 바꾸지 않는다(campaign_applications 에 쓰지 않는다)', !/UPDATE campaign_applications/.test(CAMP_SRC.slice(CAMP_SRC.indexOf("router.post('/admin/:id/blog-grade'"), CAMP_SRC.indexOf('_handlers.adminBlogGrade ='))));

  srv.close();
  console.log(`\n✅ blogGradeApi: ${passed}개 통과`);
  process.exit(0);
})().catch(e => { console.error('\n❌ ' + (e && e.stack || e)); process.exit(1); });

function eq2(a, b, name) { assert.deepStrictEqual(a, b, name + ' — ' + JSON.stringify(a)); passed++; console.log('  ✓ ' + name); }
