#!/usr/bin/env node
/**
 * 회귀가드 — 블로그체험단 승인 때 구매 날짜 · 배정일 전 구매양식 차단 · 승인 취소 · 날짜 변경 (서버 · 결정 509 · migration 246)
 * 실행: node tests/blogPurchaseDateApi.test.js
 *
 *  §1 승인 + 날짜 — 실제 라우터 + 스텁 연결: 기한 = 배정일 KST 23:59:59 · 날짜 검증 실패는 쓰기 0 · 날짜 없으면 종전 24시간(문장 그대로)
 *  §2 날짜 변경 — 미제출 applied 만 · 기한 재계산 · 제출된 건/날짜 없는 건/대기 건 거절
 *  §3 승인 취소 — 사유 필수 · 기존 취소와 같은 status · 제출된 건 거절 · 차례 줄 당김
 *  §4 권한 — 인트라넷 SSO admin/staff 토큰 trackb 200 · 광고주·리뷰어·무토큰 거절(쓰기 0) — 세 경로 모두
 *  §5 work-detail — 배정일 전 reason(작업정보 미노출) · 당일은 열림 · 승인 취소 reason
 *  §6 구매양식 제출(/api/submit/order) — 배정일 전 409 쓰기 0 · 당일·당일 23:59 통과 · 날짜 없음 통과 · 조회 실패 fail-open
 *  §7 1:1 안내문(COMMIT 뒤 fail-soft)
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://u:***@127.0.0.1:1/none';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'blog-purchase-date-secret';

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
let passed = 0;
function ok(name, cond, extra) { assert(cond, name + (extra ? ' — ' + extra : '')); passed++; console.log('  ✓ ' + name); }

const U = require('../src/utils/blogPurchaseDate');
const pool = require('../src/db/pool');

/* ── 시간 고정(가짜 Date) — 토큰은 진짜 시계로 먼저 만든다 ── */
const RealDate = Date;
function setNow(iso) {
  const t = new RealDate(iso).getTime();
  global.Date = class FakeDate extends RealDate {
    constructor(...a) { if (a.length === 0) super(t); else super(...a); }
    static now() { return t; }
  };
}
function realNow() { global.Date = RealDate; }
const NOW_ISO = '2026-12-18T03:00:00Z';   // 2026-12-18(금) 낮 12시 KST

/* ── 스텁 연결 ───────────────────────────────────────────── */
const scn = { camp: null, app: null, total: 0, chainRows: [] };
let clients = [];
let poolQueries = [];
const notices = [];
function resetScn(over) {
  scn.pool = null; scn.dateUpdateZero = false; scn.cancelUpdateZero = false;
  Object.assign(scn, {
    camp: { id: 'camp1', recruit_total: 0, participation_mode: true, linked_sheet_id: 'S1', linked_tab_name: '블로그탭', multi_account_mode: false },
    app: { id: 9, status: 'blog_pending', phone8: '11112222', applicant_name: '블로거', option_key: null, expires_at: null, purchase_date_txt: null, decided_at: null, order_submission_id: null, turn_starts_at: null },
  }, over || {});
}
function makeClient() {
  const queries = [];
  const c = {
    queries,
    async query(sql, params) {
      const S = String(sql);
      queries.push({ sql: S, params });
      if (/FROM recruit_campaigns WHERE id = \$1 FOR UPDATE/.test(S)) return { rows: scn.camp ? [scn.camp] : [] };
      if (/FROM campaign_applications WHERE id = \$1 AND campaign_id = \$2 FOR UPDATE/.test(S)) {
        return { rows: scn.app && Number(params[0]) === scn.app.id ? [scn.app] : [] };
      }
      if (/COUNT\(\*\) FILTER \(WHERE status='submitted'\) AS sub/.test(S)) return { rows: [{ sub: 0, holds: 0 }] };
      if (/UPDATE campaign_applications[\s\S]*SET status = 'applied'[\s\S]*RETURNING/.test(S)) {
        const dated = /purchase_date\s*=/.test(S);
        const exp = dated ? params.find(p => typeof p === 'string' && /T\d\d:\d\d:\d\d/.test(p)) : '2026-12-19T03:00:00.000Z';
        const pd = dated ? params.find(p => typeof p === 'string' && /^\d{4}-\d\d-\d\d$/.test(p)) : null;
        return { rows: [{ expires_at: exp, purchase_date: pd }] };
      }
      if (/UPDATE campaign_applications[\s\S]*SET purchase_date/.test(S)) {
        if (scn.dateUpdateZero) return { rows: [] };
        const exp = params.find(p => typeof p === 'string' && /T\d\d:\d\d:\d\d/.test(p));
        const pd = params.find(p => typeof p === 'string' && /^\d{4}-\d\d-\d\d$/.test(p));
        return { rows: [{ expires_at: exp, purchase_date: pd }] };
      }
      if (/UPDATE campaign_applications[\s\S]*SET status = 'cancelled'/.test(S)) {
        if (scn.cancelUpdateZero) return { rows: [] };
        return { rows: [{ id: scn.app.id }] };
      }
      return { rows: [] };
    },
    release() { c.released = true; },
  };
  clients.push(c);
  return c;
}
pool.connect = async () => makeClient();
pool.query = async (sql, params) => {
  const s = String(sql);
  poolQueries.push({ sql: s, params });
  if (/FROM workdesk_editors/.test(s)) return { rows: [] };
  if (scn.pool) return scn.pool(s, params);
  return { rows: [] };
};
const csBridge = require('../src/services/csBridge.service');
csBridge.postAdminNotice = async (arg) => { notices.push(arg); return { ok: true }; };
const chain = require('../src/services/campaignHoldChain.service');
const chainCalls = [];
chain.pullChainEarlierSafe = async (client, arg) => { chainCalls.push(arg); };

const writes = () => clients.flatMap(c => c.queries).filter(q => /^\s*(UPDATE|INSERT|DELETE)/i.test(q.sql));

(async () => {
  const express = require('express');
  const jwt = require('jsonwebtoken');
  const app = express(); app.use(express.json());
  app.use('/api/trackb', require('../src/routes/trackB.routes'));
  app.use('/api/campaign', require('../src/routes/campaign.routes'));
  const srv = await new Promise(res => { const x = app.listen(0, '127.0.0.1', () => res(x)); });
  const base = `http://127.0.0.1:${srv.address().port}/api`;
  const TOKENS = {};
  const T = {
    ssoAdmin: { role: 'admin', via: 'intranet', name: '이만수' },
    ssoStaff: { role: 'staff', via: 'intranet', ae: false, name: 'AE담당' },
    master: { role: 'master', name: '마스터' },
    adv: { role: 'advertiser', name: '광고주', advertiser_id: 1 },
    advLink: { role: 'advertiser', name: '광고주', advertiser_id: 1, via: 'link' },
    reviewerCamp: { role: 'admin', via: 'reviewer_campaign', iu: 'rv', ia: true, name: '리뷰어관리' },
    reviewerApp: { role: 'staff', aud: 'reviewer-app', name: '리뷰어' },
  };
  for (const [k, v] of Object.entries(T)) TOKENS[k] = jwt.sign(v, process.env.JWT_SECRET);
  const hit = async (method, p, tokKey, body) => {
    const headers = { 'Content-Type': 'application/json' };
    if (tokKey) headers.Authorization = 'Bearer ' + TOKENS[tokKey];
    const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    let b = null; try { b = await r.json(); } catch (_) { /* noop */ }
    await new Promise(r2 => setImmediate(r2));
    return { status: r.status, body: b };
  };
  const reset = (over) => { resetScn(over); clients = []; poolQueries = []; notices.length = 0; chainCalls.length = 0; };
  const AP = '/trackb/campaigns/camp1/blog-approve';
  const DT = '/trackb/campaigns/camp1/blog-purchase-date';
  const CN = '/trackb/campaigns/camp1/blog-approval-cancel';

  setNow(NOW_ISO);
  console.log('\n§1 승인 + 구매 날짜');
  reset();
  let r = await hit('POST', AP, 'ssoAdmin', { applicationId: 9, purchaseDate: '2026-12-20' });
  ok('★ 인트라넷 SSO admin 토큰 → trackb 승인(날짜 포함) 200', r.status === 200 && r.body && r.body.ok === true, `status=${r.status} ${JSON.stringify(r.body)}`);
  ok('응답: purchaseDate · expiresAt = 배정일 KST 23:59:59 (UTC 14:59:59)', r.body.purchaseDate === '2026-12-20' && r.body.expiresAt === '2026-12-20T14:59:59.000Z', JSON.stringify(r.body));
  {
    const up = clients.flatMap(c => c.queries).find(q => /SET status = 'applied'/.test(q.sql));
    ok('★ UPDATE 가 배정일을 쓴다(purchase_date) · 기한은 24시간 식(make_interval)이 아니라 기한 값', up && /purchase_date\s*=\s*\$\d/.test(up.sql) && !/make_interval/.test(up.sql) && up.params.includes('2026-12-20T14:59:59.000Z') && up.params.includes('2026-12-20'));
    ok('UPDATE 는 blog_pending 조건부(경합 안전) + decided_by 기록', /WHERE id = \$1 AND status = 'blog_pending'/.test(up.sql) && up.params.includes('이만수'));
  }
  ok('안내문(1:1): 날짜 문구 — 「12월 20일(일)에 구매해 주세요 · 그날 밤 12시까지」', notices.length === 1 && notices[0].message === '신청이 승인되었습니다. 12월 20일(일)에 구매해 주세요. 그날 밤 12시까지 구매양식을 내야 합니다.', JSON.stringify(notices));

  reset();
  r = await hit('POST', AP, 'ssoStaff', { applicationId: 9 });
  ok('날짜 없이 승인 = 종전 24시간(인트라넷 SSO staff 200)', r.status === 200 && r.body.ok === true && r.body.purchaseDate === null, JSON.stringify(r.body));
  {
    const up = clients.flatMap(c => c.queries).find(q => /SET status = 'applied'/.test(q.sql));
    ok('날짜 없을 때 UPDATE 는 종전 문장 그대로(make_interval · purchase_date 안 건드림)', up && /make_interval\(mins => \$2\)/.test(up.sql) && !/purchase_date/.test(up.sql));
    ok('날짜 없을 때 안내문은 종전 24시간 문구', notices.length === 1 && /24시간 안에 구매/.test(notices[0].message) && !/구매해 주세요/.test(notices[0].message));
  }
  reset();
  r = await hit('POST', AP, 'ssoAdmin', { applicationId: 9, purchaseDate: '' });
  ok('빈 날짜("")도 날짜 없음 = 종전 24시간(옛 화면 호환)', r.status === 200 && r.body.purchaseDate === null);

  console.log('\n   잘못된 날짜 — 400 · 연결도 열지 않는다(쓰기 0)');
  for (const [name, v, reason] of [['형식 오류', '12/20', 'purchase_date_invalid'], ['없는 날(2/30)', '2026-02-30', 'purchase_date_invalid'], ['어제', '2026-12-17', 'purchase_date_past'], ['31일 뒤', '2027-01-18', 'purchase_date_far'], ['숫자', 20261220, 'purchase_date_invalid']]) {
    reset();
    r = await hit('POST', AP, 'ssoAdmin', { applicationId: 9, purchaseDate: v });
    ok(`${name}: 400 ${reason} · 연결 0 · 쓰기 0 · 안내 0`, r.status === 400 && r.body.ok === false && r.body.reason === reason && clients.length === 0 && writes().length === 0 && notices.length === 0 && !!r.body.error, `status=${r.status} ${JSON.stringify(r.body)}`);
  }
  reset();
  r = await hit('POST', AP, 'ssoAdmin', { applicationId: 9, purchaseDate: '2026-12-18' });
  ok('오늘 날짜 승인은 된다(당일 구매)', r.status === 200 && r.body.expiresAt === '2026-12-18T14:59:59.000Z');
  reset();
  r = await hit('POST', AP, 'ssoAdmin', { applicationId: 9, purchaseDate: '2027-01-17' });
  ok('오늘 + 30일 승인은 된다', r.status === 200);

  reset({ app: Object.assign({}, scn.app, { status: 'applied', expires_at: '2026-12-20T14:59:59.000Z', purchase_date_txt: '2026-12-20' }) });
  r = await hit('POST', AP, 'ssoAdmin', { applicationId: 9, purchaseDate: '2026-12-22' });
  ok('이미 승인된 건을 다시 승인 = 멱등(already) · 날짜는 바뀌지 않는다 · 쓰기 0 · 응답에 지금 배정일', r.status === 200 && r.body.already === true && r.body.purchaseDate === '2026-12-20' && writes().length === 0 && notices.length === 0, JSON.stringify(r.body));

  console.log('\n§2 날짜 변경');
  const APPROVED = (over) => Object.assign({ id: 9, status: 'applied', phone8: '11112222', applicant_name: '블로거', option_key: null, expires_at: '2026-12-20T14:59:59.000Z', purchase_date_txt: '2026-12-20', decided_at: '2026-12-18T01:00:00Z', order_submission_id: null, turn_starts_at: null }, over || {});
  reset({ app: APPROVED() });
  r = await hit('POST', DT, 'ssoAdmin', { applicationId: 9, purchaseDate: '2026-12-22' });
  ok('★ 인트라넷 SSO admin 토큰 → trackb 날짜 변경 200', r.status === 200 && r.body.ok === true, `status=${r.status} ${JSON.stringify(r.body)}`);
  ok('응답: 새 배정일 · 새 기한(배정일 KST 23:59:59)', r.body.purchaseDate === '2026-12-22' && r.body.expiresAt === '2026-12-22T14:59:59.000Z');
  {
    const up = clients.flatMap(c => c.queries).find(q => /SET purchase_date/.test(q.sql));
    ok('UPDATE: purchase_date·expires_at 재계산 · 미제출 applied 조건부(제출 확정과 경합하면 0행)', up && /expires_at\s*=\s*\$\d/.test(up.sql) && /status = 'applied'/.test(up.sql) && /order_submission_id IS NULL/.test(up.sql) && up.params.includes('2026-12-22T14:59:59.000Z') && up.params.includes('2026-12-22'));
    ok('날짜 변경은 승인 기록(decided_by·decided_at)을 덮지 않는다', !/decided_/.test(up.sql));
  }
  ok('안내문(1:1): 「구매 날짜가 12월 22일(화)로 바뀌었습니다…」', notices.length === 1 && notices[0].message === '구매 날짜가 12월 22일(화)로 바뀌었습니다. 그날 밤 12시까지 구매양식을 내 주세요.', JSON.stringify(notices));

  reset({ app: APPROVED() });
  r = await hit('POST', DT, 'ssoAdmin', { applicationId: 9, purchaseDate: '2026-12-20' });
  ok('같은 날짜로 변경 = 변경 없음(unchanged) · 쓰기 0 · 안내 0', r.status === 200 && r.body.unchanged === true && writes().length === 0 && notices.length === 0);

  for (const [name, a, want, reason] of [
    ['이미 구매양식을 낸 건(submitted)', APPROVED({ status: 'submitted', order_submission_id: 'os-1' }), 409, 'form_submitted'],
    ['구매양식 접수 흔적이 있는 applied', APPROVED({ order_submission_id: 'os-2' }), 409, 'form_submitted'],
    ['날짜가 없는(24시간) 승인 건', APPROVED({ purchase_date_txt: null }), 409, 'no_purchase_date'],
    ['승인 대기 건', APPROVED({ status: 'blog_pending', purchase_date_txt: null, decided_at: null }), 409, 'not_approved'],
    ['이미 취소·만료된 건', APPROVED({ status: 'cancelled' }), 409, 'not_approved'],
  ]) {
    reset({ app: a });
    r = await hit('POST', DT, 'ssoAdmin', { applicationId: 9, purchaseDate: '2026-12-22' });
    ok(`${name}: ${want} ${reason} · 쓰기 0 · 안내 0`, r.status === want && r.body.reason === reason && writes().length === 0 && notices.length === 0 && !!r.body.error, JSON.stringify(r.body));
  }
  for (const [name, body, want] of [
    ['날짜 없음', { applicationId: 9 }, 'purchase_date_required'],
    ['날짜 빈 값', { applicationId: 9, purchaseDate: '' }, 'purchase_date_required'],
    ['형식 오류', { applicationId: 9, purchaseDate: '내일' }, 'purchase_date_invalid'],
    ['과거', { applicationId: 9, purchaseDate: '2026-12-01' }, 'purchase_date_past'],
    ['30일 초과', { applicationId: 9, purchaseDate: '2027-02-01' }, 'purchase_date_far'],
  ]) {
    reset({ app: APPROVED() });
    r = await hit('POST', DT, 'ssoAdmin', body);
    ok(`변경 요청 ${name}: 400 ${want} · 연결 0 · 쓰기 0`, r.status === 400 && r.body.reason === want && clients.length === 0 && writes().length === 0, JSON.stringify(r.body));
  }
  reset({ app: APPROVED() });
  r = await hit('POST', DT, 'ssoAdmin', { purchaseDate: '2026-12-22' });
  ok('신청 번호 없음: 400', r.status === 400 && clients.length === 0);
  reset({ app: APPROVED() });
  r = await hit('POST', DT, 'ssoAdmin', { applicationId: 77, purchaseDate: '2026-12-22' });
  ok('다른 공고·없는 신청: 404 · 쓰기 0', r.status === 404 && writes().length === 0);
  reset({ app: APPROVED(), dateUpdateZero: true });
  r = await hit('POST', DT, 'ssoAdmin', { applicationId: 9, purchaseDate: '2026-12-22' });
  ok('★ 잠금 뒤 UPDATE 가 0행(그 사이 제출 확정)이면 409 · 롤백 · 안내 0', r.status === 409 && clients[0].queries.some(q => q.sql === 'ROLLBACK') && !clients[0].queries.some(q => q.sql === 'COMMIT') && notices.length === 0, JSON.stringify(r.body));
  reset({ app: APPROVED() });
  r = await hit('POST', '/campaign/admin/camp1/blog-purchase-date', 'master', { applicationId: 9, purchaseDate: '2026-12-22' });
  ok('원본 경로(마스터)도 200', r.status === 200 && r.body.purchaseDate === '2026-12-22');

  console.log('\n§3 승인 취소');
  reset({ app: APPROVED() });
  r = await hit('POST', CN, 'ssoAdmin', { applicationId: 9, reason: '블로그 주소가 바뀌었어요' });
  ok('★ 인트라넷 SSO admin 토큰 → trackb 승인 취소 200', r.status === 200 && r.body.ok === true, `status=${r.status} ${JSON.stringify(r.body)}`);
  {
    const up = clients.flatMap(c => c.queries).find(q => /SET status = 'cancelled'/.test(q.sql));
    ok('UPDATE: 기존 취소와 같은 status=\'cancelled\'(새 상태 0) · 사유 · 누가 · 미제출 applied 조건부', up && /reject_reason = \$\d/.test(up.sql) && /decided_by = \$\d/.test(up.sql) && /status = 'applied'/.test(up.sql) && /order_submission_id IS NULL/.test(up.sql) && up.params.includes('블로그 주소가 바뀌었어요') && up.params.includes('이만수'));
    ok('dismissed_at 은 찍지 않는다(취소 뒤 몰래 산 주문이 관제에서 가려지지 않게 — 기존 취소와 같은 결과)', !/dismissed/.test(up.sql));
    ok('새 status 값을 만들지 않았다(\'cancelled\' 외 상태 문자열 0)', !/status = '(?!cancelled|applied)/.test(up.sql));
  }
  ok('COMMIT 됐다', clients[0].queries.some(q => q.sql === 'COMMIT'));
  ok('안내문(1:1): 사유 포함', notices.length === 1 && notices[0].message === '블로그체험단 승인이 취소되었습니다.\n사유: 블로그 주소가 바뀌었어요\n궁금한 점은 이 문의로 남겨 주세요.', JSON.stringify(notices));
  ok('차례 줄이 없으면 당김 호출 0', chainCalls.length === 0);

  reset({ app: APPROVED({ turn_starts_at: '2026-12-19T00:00:00Z' }) });
  r = await hit('POST', CN, 'ssoAdmin', { applicationId: 9, reason: '취소' });
  ok('차례 줄(turn_starts_at)이 있으면 리뷰어 취소와 같이 뒤 명의를 앞으로 당긴다', r.status === 200 && chainCalls.length === 1 && chainCalls[0].cause === 'cancel' && chainCalls[0].endedIds.includes(9), JSON.stringify(chainCalls));

  for (const body of [{ applicationId: 9 }, { applicationId: 9, reason: '' }, { applicationId: 9, reason: '   ' }]) {
    reset({ app: APPROVED() });
    r = await hit('POST', CN, 'ssoAdmin', body);
    ok(`사유 필수(${JSON.stringify(body.reason)}): 400 · 연결 0 · 쓰기 0`, r.status === 400 && clients.length === 0 && writes().length === 0 && /사유/.test(r.body.error));
  }
  reset({ app: APPROVED() });
  r = await hit('POST', CN, 'ssoAdmin', { applicationId: 9, reason: 'x'.repeat(700) });
  {
    const up = clients.flatMap(c => c.queries).find(q => /SET status = 'cancelled'/.test(q.sql));
    ok('사유는 500자까지만 저장(반려와 같은 상한)', r.status === 200 && up.params.some(p => typeof p === 'string' && p.length === 500));
  }
  for (const [name, a, reason] of [
    ['이미 구매양식을 낸 건(submitted)', APPROVED({ status: 'submitted', order_submission_id: 'os-1' }), 'form_submitted'],
    ['구매양식 접수 흔적이 있는 applied', APPROVED({ order_submission_id: 'os-2' }), 'form_submitted'],
    ['승인 대기 건(반려로 처리)', APPROVED({ status: 'blog_pending', decided_at: null, purchase_date_txt: null }), 'not_approved'],
    ['승인한 적 없는 홀드(리뷰 공고 등)', APPROVED({ decided_at: null, purchase_date_txt: null }), 'not_approved'],
    ['만료된 건', APPROVED({ status: 'expired' }), 'not_approved'],
  ]) {
    reset({ app: a });
    r = await hit('POST', CN, 'ssoAdmin', { applicationId: 9, reason: '사유' });
    ok(`${name}: 409 ${reason} · 쓰기 0 · 안내 0`, r.status === 409 && r.body.reason === reason && writes().length === 0 && notices.length === 0 && !!r.body.error, JSON.stringify(r.body));
  }
  reset({ app: APPROVED({ status: 'cancelled', decided_at: '2026-12-18T05:00:00Z' }) });
  r = await hit('POST', CN, 'ssoAdmin', { applicationId: 9, reason: '사유' });
  ok('이미 취소된 건(승인 취소 포함)을 다시 누르면 멱등(already) · 쓰기 0 · 안내 0', r.status === 200 && r.body.already === true && writes().length === 0 && notices.length === 0, JSON.stringify(r.body));
  reset({ app: APPROVED(), cancelUpdateZero: true });
  r = await hit('POST', CN, 'ssoAdmin', { applicationId: 9, reason: '사유' });
  ok('★ 잠금 뒤 UPDATE 가 0행(그 사이 제출 확정)이면 409 · 롤백 · 안내 0', r.status === 409 && clients[0].queries.some(q => q.sql === 'ROLLBACK') && notices.length === 0, JSON.stringify(r.body));
  reset({ app: APPROVED() });
  r = await hit('POST', '/campaign/admin/camp1/blog-approval-cancel', 'master', { applicationId: 9, reason: '사유' });
  ok('원본 경로(마스터)도 200', r.status === 200 && r.body.ok === true);
  reset({ app: APPROVED() });
  csBridge.postAdminNotice = async () => { throw new Error('문의 서버 다운'); };
  r = await hit('POST', CN, 'ssoAdmin', { applicationId: 9, reason: '사유' });
  ok('★ 안내(1:1)가 실패해도 취소는 그대로 성공(COMMIT 뒤 fail-soft)', r.status === 200 && r.body.ok === true && clients[0].queries.some(q => q.sql === 'COMMIT'));
  csBridge.postAdminNotice = async (arg) => { notices.push(arg); return { ok: true }; };

  console.log('\n§4 권한 — 세 경로 모두(승인·날짜 변경·승인 취소)');
  const BODY = { [AP]: { applicationId: 9, purchaseDate: '2026-12-20' }, [DT]: { applicationId: 9, purchaseDate: '2026-12-22' }, [CN]: { applicationId: 9, reason: '사유' } };
  for (const p of [AP, DT, CN]) {
    const orig = p.replace('/trackb/campaigns/', '/campaign/admin/');
    for (const tk of ['ssoAdmin', 'ssoStaff']) {
      reset(p === AP ? {} : { app: APPROVED() });
      r = await hit('POST', p, tk, BODY[p]);
      ok(`${p.split('/').pop()}: 인트라넷 SSO ${tk} 토큰 trackb 200`, r.status === 200 && r.body.ok === true, `status=${r.status}`);
    }
    for (const [name, tk] of [['광고주', 'adv'], ['광고주 링크', 'advLink'], ['리뷰어 공고수정 토큰', 'reviewerCamp'], ['리뷰어앱 토큰', 'reviewerApp'], ['토큰 없음', null]]) {
      reset(p === AP ? {} : { app: APPROVED() });
      const a = await hit('POST', p, tk, BODY[p]);
      const b = await hit('POST', orig, tk, BODY[p]);
      ok(`${p.split('/').pop()}: ${name} — trackb·원본 모두 거절 + 쓰기 0`, a.status >= 401 && a.status <= 403 && b.status >= 401 && b.status <= 403 && writes().length === 0 && clients.length === 0, `trackb=${a.status} orig=${b.status}`);
    }
  }

  console.log('\n§5 work-detail — 배정일 전 · 승인 취소');
  const wdRow = (over) => Object.assign({ id: 9, status: 'applied', expires_at: '2026-12-20T14:59:59.000Z', applied_at: '2026-12-17T01:00:00Z', submitted_at: null, option_key: null, owner_phone8: '11112222', purchase_date: '2026-12-20', reject_reason: null, decided_at: '2026-12-18T01:00:00Z', decided_by: '이만수' }, over || {});
  const wdPool = (rowOver) => (s) => {
    if (/FROM recruit_campaigns WHERE id = \$1/.test(s)) return { rows: [{ id: 'camp1', participation_mode: true, work_detail: {}, status: 'active' }] };
    if (/FROM campaign_applications\s+WHERE campaign_id = \$1 AND phone8 = \$2 AND hold_token = \$3/.test(s)) return { rows: [wdRow(rowOver)] };
    return { rows: [] };
  };
  const WD = '/campaign/camp1/work-detail?phone8=11112222&holdToken=tok-1';
  reset({ pool: wdPool() });
  r = await hit('GET', WD);
  ok('★ 배정일 전: 403 purchase_wait + purchaseDate + 「N월 N일에 구매해 주세요」', r.status === 403 && r.body.reason === 'purchase_wait' && r.body.purchaseDate === '2026-12-20' && /12월 20일\(일\)에 구매해 주세요/.test(r.body.error), JSON.stringify(r.body));
  ok('배정일 전: 작업 정보(상품 금액·구매 링크·구매양식·옵션)를 싣지 않는다', !/landing|payAmount|options|inflow|product|application|orderForm|workDetail|amount/i.test(JSON.stringify(r.body)), JSON.stringify(r.body));
  ok('배정일 전: 옵션·정원·상태 계산 쿼리를 아예 안 돌린다(작업 정보를 읽지도 않는다)', !poolQueries.some(q => /campaign_options|order_submissions|FROM review_index/.test(q.sql)));
  ok('응답에 serverNow(화면 시계 보정)', typeof r.body.serverNow === 'string');
  setNow('2026-12-19T14:59:59Z');   // 12/19 23:59:59 KST — 아직 배정일(12/20) 전
  reset({ pool: wdPool() });
  r = await hit('GET', WD);
  ok('배정일 전날 23:59:59 도 아직 대기', r.status === 403 && r.body.reason === 'purchase_wait');
  setNow('2026-12-19T15:00:00Z');   // 12/20 00:00:00 KST — 배정일 시작
  reset({ pool: wdPool() });
  r = await hit('GET', WD);
  ok('★ 배정일 00:00:00 KST = 대기가 아니다(작업 정보 읽기로 넘어간다)', !(r.status === 403 && r.body && r.body.reason === 'purchase_wait'), `status=${r.status}`);
  setNow(NOW_ISO);
  reset({ pool: wdPool({ purchase_date: null }) });
  r = await hit('GET', WD);
  ok('날짜 없는(24시간) 홀드는 대기가 아니다 = 종전', !(r.body && r.body.reason === 'purchase_wait'));
  reset({ pool: wdPool({ status: 'submitted', submitted_at: '2026-12-18T01:00:00Z' }) });
  r = await hit('GET', WD);
  ok('이미 제출된 건은 배정일이 미래여도 대기가 아니다(완료 화면을 가리지 않는다)', !(r.body && r.body.reason === 'purchase_wait'));
  reset({ pool: wdPool({ status: 'applied', expires_at: '2026-12-17T14:59:59.000Z', purchase_date: '2026-12-17' }) });
  r = await hit('GET', WD);
  ok('기한이 지난 홀드(applied · 과거 기한)는 대기가 아니라 종전 만료', r.status === 403 && r.body.reason === 'expired');
  reset({ pool: wdPool({ status: 'cancelled', reject_reason: '블로그 주소가 바뀌었어요', decided_at: '2026-12-18T02:00:00Z', decided_by: '이만수' }) });
  r = await hit('GET', WD);
  ok('★ 직원이 승인을 취소한 건: 403 approval_cancelled + 사유(리뷰어가 이유를 안다)', r.status === 403 && r.body.reason === 'approval_cancelled' && r.body.cancelReason === '블로그 주소가 바뀌었어요' && /취소/.test(r.body.error), JSON.stringify(r.body));
  reset({ pool: wdPool({ status: 'cancelled', reject_reason: null, decided_at: null, decided_by: null }) });
  r = await hit('GET', WD);
  ok('리뷰어가 스스로 취소한 건(사유·결정자 없음)은 종전 만료 안내', r.status === 403 && r.body.reason === 'expired');

  console.log('\n§6 구매양식 제출 — 배정일 전 409 · 쓰기 0');
  const submitRouter = require('../src/routes/submit.routes');
  const layer = submitRouter.stack.find(l => l.route && l.route.path === '/order' && l.route.methods.post);
  const orderHandler = layer.route.stack[layer.route.stack.length - 1].handle;
  const callOrder = (body) => new Promise((resolve) => {
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { resolve({ statusCode: this.statusCode, body: b }); return this; }, set() { return this; } };
    Promise.resolve(orderHandler({ body, headers: {} }, res, (err) => resolve({ next: true, err }))).catch((err) => resolve({ threw: true, err }));
  });
  const HOLD_BODY = { sheetId: 'SHEET1', tabName: '블로그탭', recipient: '김블로', phone: '010-1111-2222', address: '서울', price: '10000', orderer: '김블로', userId: 'uid', bank: '국민', account: '1', depositor: '김블로', campaignId: 'camp1', campaignApplicationId: '9', holdToken: 'tok-1', holdPhone8: '11112222' };
  const holdRow = (over) => Object.assign({ phone8: '11112222', option_key: null, status: 'applied', order_submission_id: null, late_order_id: null, sub_alive: false, late_alive: false, owner_phone8: '11112222', purchase_date: '2026-12-20' }, over || {});
  const realQuery = pool.query;
  let sqlLog = [];
  const mkPool = (row, thenThrow) => async (sql, params) => {
    const s = String(sql); sqlLog.push({ sql: s, params });
    if (/FROM campaign_applications ca/.test(s)) { if (row instanceof Error) throw row; return { rows: row ? [row] : [] }; }
    if (/FROM workdesk_editors/.test(s)) return { rows: [] };
    if (thenThrow) throw new Error('stop-after-gate');
    return { rows: [] };
  };
  pool.query = mkPool(holdRow(), true); sqlLog = [];
  let o = await callOrder(HOLD_BODY);
  ok('★ 배정일(12/20) 전 제출 = 409 purchase_wait + 「12월 20일(일)에 구매해 주세요」 + purchaseDate', o.statusCode === 409 && o.body.reason === 'purchase_wait' && o.body.purchaseDate === '2026-12-20' && /12월 20일\(일\)에 구매해 주세요/.test(o.body.error), JSON.stringify(o.body));
  ok('★ 쓰기 0 — 홀드 조회 외 쿼리 없음(INSERT·UPDATE·원장·시트 0)', sqlLog.every(q => /FROM campaign_applications ca|FROM workdesk_editors|FROM reviewers|reviewer_status|SELECT/.test(q.sql)) && !sqlLog.some(q => /^\s*(INSERT|UPDATE|DELETE)/i.test(q.sql)), JSON.stringify(sqlLog.map(q => q.sql.slice(0, 60))));
  ok('홀드 조회가 배정일 칸을 같은 왕복에서 읽는다(왕복 순증 0)', sqlLog.some(q => /FROM campaign_applications ca/.test(q.sql) && /purchase_date/.test(q.sql)));
  setNow('2026-12-20T14:59:00Z');   // 12/20 23:59:00 KST
  pool.query = mkPool(holdRow(), true); sqlLog = [];
  o = await callOrder(HOLD_BODY);
  ok('★ 배정일 당일 23:59 = 배정일 게이트에 안 걸린다(정상 확정으로 넘어간다)', !(o.body && o.body.reason === 'purchase_wait'), JSON.stringify(o.body || o.err && o.err.message));
  setNow('2026-12-19T15:00:00Z');   // 12/20 00:00:00 KST
  pool.query = mkPool(holdRow(), true); sqlLog = [];
  o = await callOrder(HOLD_BODY);
  ok('★ 배정일 00:00:00 KST 부터 열린다', !(o.body && o.body.reason === 'purchase_wait'));
  setNow(NOW_ISO);
  pool.query = mkPool(holdRow({ purchase_date: null }), true);
  o = await callOrder(HOLD_BODY);
  ok('날짜 없는(24시간) 홀드는 게이트 없음 = 종전', !(o.body && o.body.reason === 'purchase_wait'));
  pool.query = mkPool(holdRow({ status: 'submitted', order_submission_id: 'os-1', sub_alive: true }), false);
  o = await callOrder(HOLD_BODY);
  ok('이미 확정된 홀드의 재전송은 멱등 통과(배정일 게이트가 가리지 않는다)', o.body && o.body.ok === true && o.body.alreadySubmitted === true, JSON.stringify(o.body));
  pool.query = mkPool(new Error('db down'), true);
  o = await callOrder(HOLD_BODY);
  ok('홀드 조회 실패는 배정일 거절이 아니라 503 다시 누르기(결정 571)', !(o.body && o.body.reason === 'purchase_wait') && o.body && o.body.code === 'HOLD_CHECK_FAILED');
  pool.query = mkPool(null, true);
  o = await callOrder(HOLD_BODY);
  ok('홀드 미확인(행 없음)은 게이트 없음 = 종전', !(o.body && o.body.reason === 'purchase_wait'));
  pool.query = mkPool(holdRow({ purchase_date: '엉터리' }), true);
  o = await callOrder(HOLD_BODY);
  ok('못 읽는 배정일은 막지 않는다(모르면 막지 않음 — 읽을 수 있는 날짜로만 판정)', !(o.body && o.body.reason === 'purchase_wait'));
  pool.query = realQuery;
  {
    const S = read('src/routes/submit.routes.js');
    const iHold = S.indexOf('const holdCtx = await _authoritativeHold(_campaignHoldCtx(b, loginPhone8));\n    if (await _assertHoldOwnerActive');
    const iGate = S.indexOf('purchase_wait', iHold);
    const iIdem = S.indexOf('홀드 멱등 게이트', iHold);
    ok('정적: 게이트가 홀드 확인 직후 · 멱등 게이트·신원 게이트·원장보다 앞', iHold > 0 && iGate > iHold && iGate < iIdem && iGate < S.indexOf('createOrderLedgerEntry(', iHold));
    ok('정적: 배정일 게이트는 /order 한 곳(5개 입구 중 qna·booking·receipt 는 블로그 제출이 아니다)', (S.match(/reason: 'purchase_wait'/g) || []).length === 1);
  }

  console.log('\n§7 안내문은 COMMIT 뒤 · 어투');
  {
    const C = read('src/routes/campaign.routes.js');
    const i = C.indexOf("router.post('/admin/:id/blog-purchase-date'");
    const j = C.indexOf("router.post('/admin/:id/blog-approval-cancel'");
    ok('날짜 변경·승인 취소 핸들러가 있다 + trackb 위임 이름(_handlers)', i > 0 && j > i && /_handlers\.adminBlogPurchaseDate = lastRouteHandler\(router\)/.test(C) && /_handlers\.adminBlogApprovalCancel = lastRouteHandler\(router\)/.test(C));
    const seg = (a, b) => C.slice(a, b);
    const chg = seg(i, j);
    ok('날짜 변경: 안내가 COMMIT 뒤(실패해도 변경은 유지)', chg.indexOf("await client.query('COMMIT')") > 0 && chg.indexOf('_notifyBlogDecision') > chg.indexOf("await client.query('COMMIT')"));
    const can = seg(j, j + 6000);
    ok('승인 취소: 안내가 COMMIT 뒤', can.indexOf('_notifyBlogDecision') > can.indexOf("await client.query('COMMIT')"));
    ok('잠금 순서 = 공고 행 → 신청 행(승인·반려·확정과 같다)', /FROM recruit_campaigns WHERE id = \$1 FOR UPDATE[\s\S]*FROM campaign_applications WHERE id = \$1 AND campaign_id = \$2 FOR UPDATE/.test(chg) && /FROM recruit_campaigns WHERE id = \$1 FOR UPDATE[\s\S]*FROM campaign_applications WHERE id = \$1 AND campaign_id = \$2 FOR UPDATE/.test(can));
  }
  {
    const TB = read('src/routes/trackB.routes.js');
    ok('trackb 프록시: blog-purchase-date · blog-approval-cancel 이 승인과 같은 게이트(authMiddleware·internalMiddleware·campaignEditorMiddleware)',
      /router\.post\('\/campaigns\/:id\/blog-purchase-date', authMiddleware, internalMiddleware, campaignEditorMiddleware/.test(TB)
      && /router\.post\('\/campaigns\/:id\/blog-approval-cancel', authMiddleware, internalMiddleware, campaignEditorMiddleware/.test(TB));
  }

  realNow();
  srv.close();
  console.log(`\n${passed} passed`);
  process.exit(0);
})().catch(e => { realNow(); console.error('\n❌', e && e.stack || e); process.exit(1); });
