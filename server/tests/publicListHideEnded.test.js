/**
 * publicListHideEnded.test.js — 결정 442 회귀가드(모집안내 점검 L8)
 * 실행: node tests/publicListHideEnded.test.js
 *
 * 로그인 없는 공개 공고 목록(GET /api/campaign/list)은 **끝난 참여형 공고(status='closed')** 를 보내지 않는다.
 *   - 리뷰어 홈(index.html)·공유 목록(recruit.html)은 참여형 closed 를 어디서도 그리지 않고 버린다(소비처 전수 = 결정 442).
 *   - 「오늘만 닫힌」 공고(status='active' 인 채 오늘 마감·일일 소진·가득 참·멈춤·오픈 전·주말)는 다시 열리고 「오늘 마감」 등으로
 *     그려지므로 **그대로 보낸다**.
 *   - 옛 방식(participation_mode=false) closed 는 공유 목록의 「── 마감된 공고 (N건) ──」 구역이 그리므로 **그대로 보낸다**.
 *   - 보관(archived_at)·리뷰어 숨김은 종전대로 빠진다. 직원 목록(/admin/list)과 공고 상세(/:id)는 불변.
 *
 * → 실제 라우터를 HTTP 로 두드린다(DB 는 스텁 — 목록 SQL 의 WHERE 를 해석해 행을 거른다). SQL 에 규칙이 없으면 거르지 못해 실패한다.
 */
const fs = require('fs');
const path = require('path');

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://u:***@127.0.0.1:1/none';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'public-list-hide-ended-secret';

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
}
const read = (p) => fs.readFileSync(path.join(__dirname, '..', '..', p), 'utf8');

const BASE = {
  status: 'active', archived_at: null, reviewer_hidden: false, created_at: '2026-11-01T00:00:00Z',
  channel: '네이버', channel_custom: '', time_range: '10:00~18:00', delivery_type: '실배송',
  review_fee: 3000, badges: '[]', sort_order: 0, deadline: null, is_popular: false,
  work_kind: 'review', carry_strategy: null, linked_tab_gid: '', manager: '망고', notes: '', chat_url: '',
  max_slots: 0, current_slots: 0, description: '', linked_sheet_id: '', linked_tab_name: '',
};
const PART = {
  ...BASE, participation_mode: true,
  daily_limit: 5, recruit_total: 50, window_start: '10:00:00', window_end: '18:00:00',
  close_buffer_min: 0, hold_ttl_min: 20, start_date: null, multi_account_mode: 'off', sub_hold_ttl_min: 10,
  carry_mode: 'auto', skip_weekends: false, cash_receipt_required: false, soldout_paused_at: null,
  thumbnail_url: '', delivery_review_fee_mix: null,
};
const LEGACY = { ...BASE, participation_mode: false, max_slots: 10, current_slots: 2, chat_url: 'https://open.kakao.com/o/x' };
const CAMPS = [
  { ...PART, id: 'p-active', title: '참여형 진행' },
  { ...PART, id: 'p-paused', title: '참여형 품절 멈춤(오늘만 닫힘)', soldout_paused_at: '2026-11-30T01:00:00Z' },
  { ...PART, id: 'p-daily', title: '참여형 일일 소진(오늘만)', daily_limit: 1 },
  { ...PART, id: 'p-closed', title: '참여형 끝남', status: 'closed' },
  { ...PART, id: 'p-closed-hidden', title: '참여형 끝남+숨김', status: 'closed', reviewer_hidden: true },
  { ...PART, id: 'p-closed-arch', title: '참여형 끝남+보관', status: 'closed', archived_at: '2026-11-20T00:00:00Z' },
  { ...PART, id: 'p-null-mode', title: '참여형 칸 NULL + closed', participation_mode: null, status: 'closed' },
  { ...LEGACY, id: 'l-active', title: '옛 방식 진행' },
  { ...LEGACY, id: 'l-closed', title: '옛 방식 마감', status: 'closed' },
];

/* 목록 SQL 의 WHERE 를 스텁이 해석한다 — 지원하는 조건: status IN, archived_at IS NULL, reviewer_hidden,
   그리고 결정 442 의 「참여형 closed 제외」 조건(식이 SQL 에 있을 때만 적용). 모르는 조건이 늘면 여기를 고친다. */
const EXCLUDE_ENDED = /AND\s+NOT\s*\(\s*COALESCE\(\s*participation_mode\s*,\s*FALSE\s*\)\s+AND\s+status\s*=\s*'closed'\s*\)/;
function listRows(sql) {
  const s = String(sql);
  const hasEndedRule = EXCLUDE_ENDED.test(s);
  return CAMPS.filter(c => {
    if (!['active', 'closed'].includes(c.status)) return false;
    if (/archived_at IS NULL/.test(s) && c.archived_at) return false;
    if (/COALESCE\(reviewer_hidden, FALSE\) = FALSE/.test(s) && c.reviewer_hidden) return false;
    if (hasEndedRule && !!c.participation_mode && c.status === 'closed') return false;
    return true;
  }).map(c => ({ ...c }));
}

(async () => {
  console.log('\n▶ 결정 442 — 공개 목록은 끝난 참여형 공고를 보내지 않는다 (오늘만 닫힌 공고 · 옛 방식 마감은 그대로)\n');

  const pool = require('../src/db/pool');
  let listSql = '';
  let listCalls = 0;
  pool.query = async (sql, params) => {
    const s = String(sql);
    if (/SELECT \* FROM recruit_campaigns WHERE id = \$1/.test(s)) {
      return { rows: CAMPS.filter(c => c.id === (params || [])[0]).map(c => ({ ...c })) };
    }
    if (/FROM recruit_campaigns/.test(s) && /archived_at IS NULL/.test(s) && /ORDER BY/.test(s)) {
      listSql = s; listCalls++;
      return { rows: listRows(s) };
    }
    if (/FROM recruit_campaigns/.test(s) && /ORDER BY/.test(s)) return { rows: CAMPS.filter(c => c.status !== 'draft').map(c => ({ ...c })) };   // /admin/list 류
    return { rows: [] };
  };

  const express = require('express');
  const jwt = require('jsonwebtoken');
  const routerMod = require('../src/routes/campaign.routes');
  const app = express(); app.use(express.json());
  app.use('/api/campaign', routerMod);
  app.use((err, req, res, _next) => res.status(500).json({ ok: false, error: String(err && err.message) }));
  const srv = await new Promise(res => { const x = app.listen(0, '127.0.0.1', () => res(x)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const hit = async (p, tok) => {
    const headers = {};
    if (tok) headers.Authorization = 'Bearer ' + jwt.sign(tok, process.env.JWT_SECRET);
    const r = await fetch(base + p, { headers });
    const text = await r.text();
    let b = null; try { b = JSON.parse(text); } catch (_) { /* noop */ }
    return { status: r.status, body: b, text };
  };
  const ADMIN = { role: 'admin', name: '관리자' };
  const idsOf = (r) => ((r.body && r.body.data) || []).map(c => c.id).sort();

  try {
    console.log('A. 공개 목록 GET /api/campaign/list (로그인 없음)');
    routerMod.invalidateListCache();
    const l = await hit('/api/campaign/list');
    const ids = idsOf(l);
    ok('A0 200 응답', l.status === 200 && l.body && l.body.ok === true, l.status + ' ' + l.text.slice(0, 160));
    ok('A1 끝난 참여형(status=closed)은 목록에 없다', !ids.includes('p-closed'), ids.join(','));
    ok('A2 참여형 칸이 비어 있는 closed 행(옛 방식으로 취급)은 종전대로 남는다(fail-open — 모르면 안 빼기)', ids.includes('p-null-mode'), ids.join(','));
    ok('A3 오늘만 닫힌 참여형(품절 멈춤 · 일일 소진 · 진행)은 그대로 있다',
      ['p-active', 'p-paused', 'p-daily'].every(i => ids.includes(i)), ids.join(','));
    ok('A4 옛 방식 마감(closed)은 그대로 있다 — 공유 목록 「마감된 공고」 구역이 그린다', ids.includes('l-closed') && ids.includes('l-active'), ids.join(','));
    ok('A5 보관·리뷰어 숨김은 종전대로 없다', !ids.includes('p-closed-arch') && !ids.includes('p-closed-hidden'), ids.join(','));
    const pcs = ((l.body && l.body.data) || []).filter(c => c.participation_mode);
    ok('A6 응답의 참여형 중 status=closed 0건', pcs.every(c => c.status !== 'closed'),
      pcs.filter(c => c.status === 'closed').map(c => c.id).join(','));
    ok('A7 오늘만 닫힌 공고의 상태 글자는 closed 가 아닌 active 로 남는다(공고 행 status)',
      ((l.body.data || []).find(c => c.id === 'p-paused') || {}).status === 'active');

    console.log('\nB. 로그인 있는 요청도 같은 공개 목록(목록은 직원 갈래가 없다 — 직원은 /admin/list)');
    routerMod.invalidateListCache();
    const la = await hit('/api/campaign/list', ADMIN);
    ok('B1 관리자 토큰으로 불러도 응답이 같다(공유 5초 캐시에 서로 다른 본문이 섞일 일 없음)', la.status === 200 && JSON.stringify(idsOf(la)) === JSON.stringify(ids), idsOf(la).join(','));
    const callsBefore = listCalls;
    const lc = await hit('/api/campaign/list');
    ok('B2 5초 안 두 번째 호출은 DB 목록 조회 없이 같은 본문', listCalls === callsBefore && JSON.stringify(idsOf(lc)) === JSON.stringify(ids),
      'calls ' + callsBefore + '→' + listCalls + ' ' + idsOf(lc).join(','));

    console.log('\nC. 직원 목록·공고 상세는 불변');
    const al = await hit('/api/campaign/admin/list', ADMIN);
    const aids = idsOf(al);
    ok('C1 직원 목록 /admin/list 는 끝난 참여형도 그대로 받는다(스텁이 SQL 규칙 없이 전부 돌려줌 — 직원 경로 SQL 에 규칙이 없음)',
      al.status === 200 && aids.includes('p-closed'), al.status + ' ' + aids.join(','));
    const d = await hit('/api/campaign/p-closed');
    ok('C2 끝난 공고를 id 로 직접 열기(/:id)는 그대로 200 + state closed', d.status === 200 && d.body && d.body.data && d.body.data.id === 'p-closed'
      && d.body.data.state === 'closed', d.status + ' ' + d.text.slice(0, 200));
  } finally {
    srv.close();
  }

  console.log('\nD. 정적 — 규칙은 목록 SQL 한 곳 · 직원 SQL·상태엔진 불변 · 화면 소비처가 closed 참여형을 안 그림');
  const routes = read('server/src/routes/campaign.routes.js');
  ok('D1 목록 SQL 이 참여형 closed 를 뺀다(NOT (COALESCE(participation_mode, FALSE) AND status = \'closed\'))', EXCLUDE_ENDED.test(routes));
  ok('D2 그 조건은 정확히 한 번(단일 출처 — 사본 금지)', (routes.match(new RegExp(EXCLUDE_ENDED.source, 'g')) || []).length === 1);
  ok('D3 종전 조건(status IN active·closed · 보관 · 리뷰어 숨김)은 그대로 — 옛 방식 closed 는 남김',
    /WHERE status IN \('active', 'closed'\)[\s\S]{0,900}?AND archived_at IS NULL[\s\S]{0,900}?AND COALESCE\(reviewer_hidden, FALSE\) = FALSE/.test(routes));
  ok('D4 /list 핸들러는 JWT 를 읽지 않는다(직원 갈래 없음 → 직원/공개 캐시 본문이 갈리지 않는다)',
    (() => {
      const i = routes.indexOf("router.get('/list'");
      const j = routes.indexOf("router.get('/popular-status'", i);
      return i > 0 && j > i && !/_decodeReq|_isAdmin|authMiddleware|req\.user/.test(routes.slice(i, j));
    })());
  const idx = read('frontend/index.html');
  const rec = read('frontend/recruit.html');
  ok('D5 홈: 참여형 closed 는 카드로도 탭 숫자로도 세지 않는다(소비처 — 서버가 빼도 화면 불변)',
    /c\.participation_mode && c\.status !== "closed" && _rcShown\(c\)/.test(idx) && /\(c\.participation_mode && c\.status !== "closed"\) \|\|/.test(idx));
  ok('D6 공유 목록: 참여형 closed 는 그리지 않는다 · 옛 방식 closed 구역은 유지', /c\.participation_mode && c\.status !== "closed" && _rcShown\(c\)/.test(rec)
    && /const closedList = all\.filter\(c => c\.status === "closed"\)/.test(rec) && /all = data\.filter\(c => !c\.participation_mode/.test(rec.replace(/\s+/g, ' ')));
  console.log(`\n결과: ${pass} 통과 / ${fail} 실패`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
