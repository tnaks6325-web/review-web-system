/**
 * gridTodayProgress.test.js — 작업보드 표 툴바 "오늘 참여현황" 표기 회귀가드
 * 실행: node tests/gridTodayProgress.test.js
 * 시안: frontend/docs/design-grid-today-progress.html (사용자 확정 = C안 도넛 + B안 파란 날짜)
 *
 * 이 표기가 깨지면 아픈 것 여섯. 전부 "숫자가 조용히 틀리는" 종류다.
 *  ① **정원 판정 사본** — 툴바가 "일건수 + 이월" 로 되계산하면 066 이월 상한·095 날짜별 조절·
 *     098 이월 보류·총량 clamp 를 모르는 두 번째 기준이 생겨 **카드·[📅 인원] 과 숫자가 갈린다**.
 *     → `computeCampaignState` 를 실제로 태우는지 **실행으로** 고정(총량 clamp 케이스로 검출).
 *  ② **분자에 홀드 혼입** — 확정+진행중을 한 숫자로 합치면 홀드 만료 때 **숫자가 줄어든다**
 *     ("12명이었는데 10명이 됐다"). 분자는 `todaySubmitted` 뿐이고 홀드는 따로 싣는다.
 *  ③ **0 으로 위장** — 조회 실패·공고 없음을 `0/0` 으로 그리면 "오늘 할 일 없음"으로 읽힌다.
 *     "없다(정원 0)"와 "모른다(공고 없음·실패)"는 화면에서 다른 모양이어야 한다.
 *  ④ **클라이언트 gid 신뢰** — 낡은 화면이 보낸 gid 로 공고를 찾으면 **같은 시트 다른 탭의 정원**이
 *     이 표에 뜬다. gid 는 서버가 `tab_configs` 에서 다시 구한다(스코프 판정과 같은 규율).
 *  ⑤ **광고주 노출** — 정원·모집 기준은 내부 운영값이다. 광고주 응답에 실리면 안 된다.
 *  ⑥ **툴바 높이 증가** — 칩이 다른 컨트롤보다 높으면 툴바가 늘어 표가 아래로 밀린다(28px 계약).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const normalizeEol = s => s.replace(/\r\n/g, '\n');
const F = p => normalizeEol(fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', p), 'utf8'));
const S = p => normalizeEol(fs.readFileSync(path.join(__dirname, '..', p), 'utf8'));

let pass = 0;
const t = (name, cond, extra) => { assert(cond, name + (extra ? ' → ' + extra : '')); pass++; console.log('  ✓ ' + name); };

console.log('\n▶ 작업보드 "오늘 참여현황" 표기 회귀가드\n');

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://u:p@127.0.0.1:1/none';
const WD = F('workdesk.html');
const SVC_SRC = S('src/services/trackB.service.js');

/* ══ 1) 서비스 — 스텁 pool 로 실제 실행 ═══════════════════════════════════════ */
console.log('1) tabTodayProgress (서비스 실행)');
const pool = require('../src/db/pool');
const svc = require('../src/services/trackB.service');

const CAMP = (o) => Object.assign({
  id: 'c1', title: '공고A', status: 'active', participation_mode: true,
  linked_sheet_id: 'S1', linked_tab_name: 'T1', linked_tab_gid: '111',
  daily_limit: 20, recruit_total: 0, hold_ttl_min: 15, close_buffer_min: 10,
  window_start: null, window_end: null, start_date: null, carry_mode: 'auto',
  created_at: new Date('2026-08-01T00:00:00Z'),
}, o);

// SQL 갈래별 스텁. 반환 못 정한 쿼리는 빈 행(= 계획·기준선 없음 = 기존 동작).
let SQL = [];
const stub = ({ camps = [], gid = '111', counts = null, fail = null } = {}) => {
  SQL = [];
  pool.query = async (q, p) => {
    const s = String(q); SQL.push({ q: s, p });
    if (fail && fail(s)) throw new Error('boom');
    if (/FROM recruit_campaigns/.test(s)) return { rows: camps };
    if (/FROM tab_configs/.test(s)) return { rows: gid === null ? [] : [{ gid }] };
    if (/FROM campaign_applications/.test(s)) return { rows: counts || [] };
    return { rows: [] };
  };
};
const CNT = (id, o) => Object.assign({
  campaign_id: id, active_holds: 0, today_active_holds: 0, submitted_all: 0,
  today_submitted: 0, submitted_before_today: 0, submitted_since_carry: 0, submitted_since_hold: 0,
}, o);

(async () => {
  const call = () => svc.tabTodayProgress(pool, { sheetId: 'S1', tabName: 'T1' });

  // ── 연결 공고 0건 = "정원을 정할 수 없음". 0/0 으로 꾸미지 않는다.
  stub({ camps: [] });
  let r = await call();
  t('연결 공고 없음 → quota null + reason no_campaign (0 으로 위장 금지)',
    r.ok === true && r.quota === null && r.reason === 'no_campaign', JSON.stringify(r));
  t('오늘 날짜(KST)를 함께 준다', /^\d{4}-\d{2}-\d{2}$/.test(r.dateStr), r.dateStr);

  // ── 게시 전(draft)·레거시는 "오늘 사람을 받는 공고"가 아니다.
  stub({ camps: [CAMP({ status: 'draft' })] });
  t('게시 전 공고 → no_live_campaign', (await call()).reason === 'no_live_campaign');
  stub({ camps: [CAMP({ participation_mode: false })] });
  t('레거시(카톡 신청) 공고 → no_live_campaign (정원 개념 없음)', (await call()).reason === 'no_live_campaign');

  // ── ★★ 핵심: 분자는 확정만, 홀드는 따로.
  stub({ camps: [CAMP()], counts: [CNT('c1', { today_submitted: 12, today_active_holds: 2 })] });
  r = await call();
  t('정원 20 · 구매 완료 12', r.quota === 20 && r.done === 12, JSON.stringify(r));
  t('★ 분자에 진행 중(홀드)을 섞지 않는다 — 만료 때 숫자가 줄어든다', r.done === 12 && r.holds === 2);
  t('공고 1개', r.campaignCount === 1);

  // ── ★★ 판정이 computeCampaignState 를 실제로 태우는지: 총량 clamp 로 검출.
  //    (일건수만 베껴 쓰면 20 이 나온다 — 남은 자리는 1 이다.)
  stub({ camps: [CAMP({ recruit_total: 5 })], counts: [CNT('c1', { submitted_before_today: 4, today_submitted: 0 })] });
  r = await call();
  t('★ 총량 clamp 반영 — 남은 자리만 연다(정원 판정 사본 금지)', r.quota === 1, 'quota=' + r.quota);

  // ── 총원 충족 = "오늘 열린 자리 0"(있는 사실). 모름과 다른 상태여야 한다.
  stub({ camps: [CAMP({ recruit_total: 5 })], counts: [CNT('c1', { submitted_before_today: 5 })] });
  r = await call();
  t('총원 충족 → quota 0 (null 아님 = "없다"와 "모른다"의 구분)', r.quota === 0 && r.reason === null);

  // ── 차수 재발행 등으로 살아있는 공고가 여럿이면 합산하고 그 사실을 말한다.
  stub({
    camps: [CAMP({ id: 'c1' }), CAMP({ id: 'c2', daily_limit: 10 })],
    counts: [CNT('c1', { today_submitted: 12 }), CNT('c2', { today_submitted: 3 })],
  });
  r = await call();
  t('공고 여럿 → 합산(하나만 골라 쓰면 나머지 물량이 조용히 빠진다)', r.quota === 30 && r.done === 15);
  t('합산했다는 사실을 campaignCount 로 말한다', r.campaignCount === 2);

  // ── ④ gid 는 서버가 다시 구한다 + 이름이 바뀌어도 gid 로 찾는다.
  const campSql = SQL.find(x => /FROM recruit_campaigns/.test(x.q));
  t('★ 공고 조회에 gid 폴백이 있다(탭 리네임으로 연결이 조용히 풀리지 않게)',
    /linked_tab_gid/.test(campSql.q));
  t('★ gid 는 tab_configs 에서 읽는다(클라이언트 값 미신뢰)',
    SQL.some(x => /FROM tab_configs/.test(x.q) && /tab_gid/.test(x.q)));
  // ★ **선언부만** 본다 — 호출부(`tabTodayProgress(db, { sheetId, tabName })`)까지 허용하면
  //   선언에 tabGid 를 되살려도 호출부 문자열이 대신 통과시킨다(변이시험이 실제로 뚫었다).
  const TP_DECL = /async function tabTodayProgress\(db, \{([^}]*)\}/.exec(SVC_SRC);
  t('선언부를 찾았다', !!TP_DECL, SVC_SRC.slice(SVC_SRC.indexOf('async function tabTodayProgress'), SVC_SRC.indexOf('async function tabTodayProgress') + 90));
  t('★ 시그니처가 tabGid 를 받지 않는다(받으면 낡은 화면이 남의 탭 정원을 띄운다)',
    !/tabGid/.test(TP_DECL[1]), TP_DECL[1]);
  // ★ 빈 gid 는 조건을 만들지 않는다 — 만들면 gid 없는 공고가 전부 이 탭에 매칭된다.
  //   (스텁은 SQL 을 해석하지 않으므로 쿼리문·바인딩으로 고정한다.)
  t("★ 빈 gid 는 gid 절을 켜지 않는다($3 <> '' 가드)", /\$3 <> ''/.test(campSql.q), campSql.q);
  stub({ camps: [], gid: '' });
  await call();
  const campSql2 = SQL.find(x => /FROM recruit_campaigns/.test(x.q));
  t('gid 미보유 탭은 빈 문자열로 바인딩된다(NULL 매칭 사고 방지)', campSql2.p[2] === '', JSON.stringify(campSql2.p));

  // ── ⑦ 어떤 실패도 throw 하지 않는다(작업보드 로딩을 죽이지 않는다) + ok:false 로 말한다.
  stub({ fail: s => /FROM recruit_campaigns/.test(s) });
  r = await call();
  t('조회 실패 → throw 없이 ok:false (0/0 으로 위장하지 않는다)', r.ok === false && r.quota === null);

  // ── ⑧ 결정 507 — 영수증리뷰 공고는 표의 「참여일자」 칸을 날짜로 세지 못해(review_index.start_date 비어 있음)
  //    표 기준 숫자가 늘 0 이었다(12/18 뿌리공스 2건: 오늘 5명 참여·오늘 마감인데 「오늘 모집 0/5」).
  //    영수증 공고는 마감 판정과 같은 숫자(todayCount)를 보여 준다 — 판정 사본을 만들지 않는다.
  const CS = require('../src/services/campaignState.service');
  const _origFetch = CS.fetchCampaignCounts;
  const withReceiptFree = (free) => {
    CS.fetchCampaignCounts = async (...a) => {
      const m = await _origFetch(...a);
      for (const v of m.values()) v.receiptFree = free;
      return m;
    };
  };
  withReceiptFree(2);
  stub({ camps: [CAMP({ daily_limit: 67, recruit_total: 67 })], counts: [CNT('c1', { today_submitted: 5 })] });
  r = await call();
  t('★ 영수증 공고: 표에서 0줄로 세져도 오늘 참여 5명을 보여 준다(마감 판정과 같은 숫자)',
    r.ok === true && r.sheetFilled === 5 && r.quota === 7, JSON.stringify(r));
  withReceiptFree(0);
  stub({ camps: [CAMP({ daily_limit: 67, recruit_total: 67 })], counts: [CNT('c1', { today_submitted: 5 })] });
  r = await call();
  t('★ 영수증 공고 오늘 마감(남은 영수증 0)이어도 오늘 참여 5명', r.sheetFilled === 5, JSON.stringify(r));
  CS.fetchCampaignCounts = _origFetch;
  // ★ 일정(오더 단위 takenToday)이 있는 영수증 공고 둘이 같은 탭이면 같은 3명을 두 번 세지 않는다(Codex 리뷰 P2).
  {
    const todayIso = CS.kstTodayStr(new Date());
    CS.fetchCampaignCounts = async (...a) => {
      const m = await _origFetch(...a);
      for (const v of m.values()) { v.receiptFree = 2; v.receiptSchedule = { list: [{ date: todayIso, count: 5 }], today: todayIso, takenToday: 3 }; }
      return m;
    };
    stub({ camps: [CAMP({ id: 'c1' }), CAMP({ id: 'c2' })], counts: [CNT('c1', { today_submitted: 2 }), CNT('c2', { today_submitted: 1 })] });
    r = await call();
    t('★ 일정 영수증 공고 둘(오더 전체 3명) → 툴바 3명(6 아님)', r.sheetFilled === 3, JSON.stringify(r));
    t('판정 도우미: 일정 사용 = 오더 전체 값', CS.receiptTodayIsPoolTotal({ receiptFree: 1, receiptSchedule: { list: [{ date: todayIso, count: 5 }], takenToday: 3 } }) === true
      && CS.receiptTodayIsPoolTotal({ receiptFree: 1 }) === false && CS.receiptTodayIsPoolTotal({ receiptFree: 1, receiptSchedule: { unknown: true } }) === false);
    CS.fetchCampaignCounts = _origFetch;
  }
  stub({ camps: [CAMP()], counts: [CNT('c1', { today_submitted: 12 })] });
  r = await call();
  t('★ 영수증 아닌 공고 = 종전 그대로(표 기준 숫자 · 여기선 0줄)', r.sheetFilled === 0, JSON.stringify(r));

  t('판정 도우미: 영수증 공고면 todayCount', CS.receiptShownTodayFilled({ receiptFree: 1 }, { todayCount: 5 }) === 5);
  t('판정 도우미: 영수증 아님 = null(종전 표 기준 유지)', CS.receiptShownTodayFilled({}, { todayCount: 5 }) === null
    && CS.receiptShownTodayFilled(null, { todayCount: 5 }) === null);
  t('판정 도우미: 남은 영수증 조회 실패(null) = 영수증으로 보지 않음(종전)', CS.receiptShownTodayFilled({ receiptFree: null }, { todayCount: 5 }) === null);
  const ROUTES_SRC = S('src/routes/campaign.routes.js');
  t('★ 모집공고 목록(리뷰어·관리자 카드 공용)이 같은 도우미를 부른다',
    (ROUTES_SRC.match(/receiptShownTodayFilled\(/g) || []).length >= 2, 'routes 호출 수');

  /* ══ 2) 배선 · 노출 범위 ══════════════════════════════════════════════════ */
  console.log('\n2) workdeskTab 배선 · 노출 범위');
  const wdBlock = SVC_SRC.slice(SVC_SRC.indexOf('async function workdeskTab('), SVC_SRC.indexOf('function tabTodayProgress') > 0 ? SVC_SRC.length : undefined);
  const showEditsStart = SVC_SRC.indexOf('if (showEdits) {\n    res.orphanEdits');
  const showEditsBlock = SVC_SRC.slice(showEditsStart, SVC_SRC.indexOf("else if (role === 'advertiser')", showEditsStart));
  t('★ 내부인은 원본 그대로 받는다', /res\.todayProgress = await tabTodayProgress\(/.test(showEditsBlock));
  // ★★ 업체 뷰어에도 같은 표기를 넣되(사용자 확정 2026-08-10) **렌즈를 반드시 거친다** —
  //   원본을 그대로 실으면 공고 확정 수·결제 중 홀드·합산 공고 수가 외부로 샌다.
  const advStart = SVC_SRC.indexOf("else if (role === 'advertiser') {", showEditsStart);
  const advBlock = SVC_SRC.slice(advStart, advStart + 700);
  t('★★ 광고주는 렌즈를 거쳐서만 받는다(원본 직결 금지)',
    /res\.todayProgress = _tpAdvertiserLens\(await tabTodayProgress\(/.test(advBlock)
    && !/res\.todayProgress = await tabTodayProgress\(/.test(advBlock));
  // 렌즈를 실제로 실행해 필드 누수를 본다(문자열 검사만으로는 스프레드 부활을 못 잡는다).
  const lens = svc._tpAdvertiserLens({
    ok: true, dateStr: '2026-08-10', quota: 42, done: 13, holds: 4, sheetFilled: 40,
    campaignCount: 2, state: 'open', stateReason: null, reason: null, secret: 'x',
  });
  t('★ 공고 확정 수를 그대로 내보내지 않는다(표 기준과 같은 값으로 눕힌다)', lens.done === 40);
  t('★ 결제 중 홀드·합산 공고 수는 폐기', lens.holds === 0 && lens.campaignCount === 1);
  t('★ 화이트리스트 재구성 — 모르는 필드는 통과하지 못한다(스프레드 금지)',
    lens.secret === undefined, JSON.stringify(lens));
  t('표시에 필요한 값은 남는다', lens.quota === 42 && lens.sheetFilled === 40 && lens.dateStr === '2026-08-10');
  const lensNull = svc._tpAdvertiserLens({ ok: true, dateStr: '2026-08-10', quota: 42, done: 13, holds: 4, sheetFilled: null, campaignCount: 1 });
  t('표 기준을 못 세면 종전 값으로 폴백(업체도 숫자는 본다)', lensNull.done === 13 && lensNull.sheetFilled === null);
  t('export 되어 있다(가드·호출부가 쓴다)', typeof svc.tabTodayProgress === 'function');
  // ★ 함수 본문을 그 함수 범위로 잘라서 본다 — 고정 길이 슬라이스는 함수가 자라면 조용히 빗나간다.
  const TP_BODY = SVC_SRC.slice(SVC_SRC.indexOf('async function tabTodayProgress('),
    SVC_SRC.indexOf('// ══ M2: 열린 작업 줄'));
  t('본문을 실제로 잘라냈다', TP_BODY.length > 500 && /computeCampaignState/.test(TP_BODY));
  t('쓰기 쿼리 0 — 이 함수는 읽기 전용', !/\b(INSERT|UPDATE|DELETE)\b/i.test(TP_BODY));
  t('시트 API 무접촉', !/sheets|readSheet|writeSheet/i.test(TP_BODY));
  t('★ 정원은 computeCampaignState 의 dailyQuota 를 그대로 쓴다(사본 금지)',
    /st\.dailyQuota/.test(TP_BODY) && !/daily_limit/.test(TP_BODY));
  t('★ 분자는 todaySubmitted 뿐(홀드 미포함)',
    /done \+= Number\(counts\.todaySubmitted\)/.test(TP_BODY) && /holds \+= Number\(counts\.todayActiveHolds\)/.test(TP_BODY));

  /* ══ 3) 프론트 렌더러 — vm 으로 실제 실행 ════════════════════════════════ */
  console.log('\n3) _tpHtml (렌더러 실행)');
  const cut = (from, to) => WD.slice(WD.indexOf(from), WD.indexOf(to));
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(
    'const esc=' + /const esc=(s=>[\s\S]*?);\n/.exec(WD)[1] + ';\n'
    + cut('function _fmtKDate(v){', '// 입금 컬럼:')
    + cut('function _tpHtml(tp, totals){', '// 시트형 그리드:'), sandbox);
  const tp = (o, totals) => sandbox._tpHtml(o, totals);
  const TODAY = '2026-08-10';   // 월요일

  t('필드 자체가 없으면 아무것도 그리지 않는다(광고주·구버전 백엔드)', tp(undefined) === '' && tp(null) === '');

  let h = tp(undefined, { filled: 800, completionCap: 800 });
  t('★ 총 모집 완료는 날짜 없이 "총 모집인원 800/800 달성"으로 표기(느낌표 없음 — 결정 537)',
    /class="tprog totaldone"/.test(h) && /총 모집인원/.test(h) && /800/.test(h) && /\/800/.test(h) && /✓ 달성</.test(h) && !/달성!/.test(h) && !/8\/10/.test(h), h);
  h = tp({ ok: true, dateStr: TODAY, quota: 20, done: 21 }, { filled: 801, completionCap: 800 });
  t('★ 총건수 초과 데이터는 완료로 덮지 않고 기존 초과 표기를 유지', /class="tprog over"/.test(h) && !/totaldone/.test(h), h);

  /* ── B안(사용자 확정 2026-08-10): 표기 기준 = 작업표 ─────────────────────── */
  h = tp({ ok: true, dateStr: TODAY, quota: 42, done: 8, holds: 0, sheetFilled: 27, campaignCount: 1 });
  t('★ 표 기준으로 표기한다(27/42) — 공고 확정(8)이 아니라', />27</.test(h) && /\/42명/.test(h) && !/>8</.test(h), h);
  t('★ 차이는 숨기지 않고 툴팁이 말한다(지각 확정 대기·수기 입력 신호)',
    /공고를 거쳐 확정된 건 8명/.test(h) && /차이 19명/.test(h), h);
  t('도넛도 표 기준 비율', /--p:64/.test(h), h);
  h = tp({ ok: true, dateStr: TODAY, quota: 42, done: 8, holds: 0, sheetFilled: null, campaignCount: 1 });
  t('★ 표 기준을 못 세면 종전(공고 확정)으로 폴백', />8</.test(h) && /\/42명/.test(h));
  t('★ 폴백했다는 사실을 말한다(조용히 다른 기준으로 바꾸지 않는다)',
    /표 기준으로 세지 못해/.test(h), h);
  h = tp({ ok: true, dateStr: TODAY, quota: 42, done: 8, holds: 0, sheetFilled: 8, campaignCount: 1 });
  t('표와 공고가 같으면 차이 문구를 붙이지 않는다', !/차이/.test(h), h);

  h = tp({ ok: true, dateStr: TODAY, quota: 20, done: 12, holds: 2, campaignCount: 1 });
  t('진행 중 — 날짜·라벨·숫자', /8\/10 \(월\)/.test(h) && /참여현황/.test(h) && />12</.test(h) && /\/20명/.test(h), h);
  t('달성률이 도넛 각도로 들어간다', /--p:60/.test(h), h);
  t('진행 중은 상태 클래스 없음(파랑 기본)', /class="tprog "/.test(h), h);
  t('진행 중 인원을 툴팁으로 알린다(분자에는 안 섞고)', /진행 중 2명/.test(h));

  h = tp({ ok: true, dateStr: TODAY, quota: 20, done: 20, holds: 0, campaignCount: 1 });
  t('달성 → done 클래스 + [달성] 배지', /class="tprog done"/.test(h) && /달성/.test(h) && /--p:100/.test(h));

  h = tp({ ok: true, dateStr: TODAY, quota: 20, done: 23, holds: 0, campaignCount: 1 });
  t('초과 → over 클래스 + +3 (감추지 않는다)', /class="tprog over"/.test(h) && /\+3/.test(h));

  h = tp({ ok: true, dateStr: TODAY, quota: 0, done: 0, holds: 0, state: 'daily_done', stateReason: 'rest_day' });
  t('정원 0 → zero 클래스 + "오늘 모집 없음"', /class="tprog zero"/.test(h) && /오늘 모집 없음/.test(h));
  t('사유를 툴팁으로 말한다(휴무일)', /휴무일/.test(h), h);

  h = tp({ ok: true, dateStr: TODAY, quota: null, done: 12, reason: 'no_campaign' });
  t('★ 기준 모름 → unk(점선) + "모집 기준 없음" · 분모만 ?', /class="tprog unk"/.test(h) && /모집 기준 없음/.test(h) && /\/ \?명/.test(h));
  t('★ 구매한 인원은 사실이므로 그대로 보여준다', />12</.test(h), h);

  h = tp({ ok: false, dateStr: TODAY, quota: null, done: 0 });
  t('★ 조회 실패 → "불러오지 못함" (0/0 위장 금지)', /불러오지 못함/.test(h) && /\? \/ \?명/.test(h) && !/0\/0/.test(h));

  // 비정형 날짜는 _fmtKDate 가 원본을 유지하므로(설계), escape 가 유일한 방어다.
  h = tp({ ok: true, dateStr: 'x"><img src=x onerror=alert(1)>', quota: 20, done: 1 });
  t('★ 서버 문자열은 escape 된다(속성 탈출 금지)', !/<img/.test(h) && /&quot;/.test(h) && /&lt;img/.test(h), h);

  /* ══ 4) 툴바 배선 · CSS 계약 ═════════════════════════════════════════════ */
  console.log('\n4) 툴바 배선 · CSS 계약');
  t('★ 칩은 툴바 맨 앞 = 검색창 왼쪽(사용자 지시)',
    /<div class="gridbar">\s*\$\{_tpHtml\(wd\.todayProgress,wd\.counts\)\}\s*<div class="gsearch">/.test(WD));
  t('★ 칩 높이 28px — 툴바의 다른 컨트롤과 같다(표가 아래로 안 밀린다)',
    /\.tprog\{[^}]*height:28px/.test(WD));
  t('도넛은 conic-gradient(외부 이미지·SVG 0)', /\.tprog \.ring\{[^}]*conic-gradient/.test(WD));
  t('★ 날짜 텍스트는 파랑(B안 믹스 — 사용자 확정)', /\.tprog \.d\{[^}]*color:var\(--accent-deep\)/.test(WD));
  t('상태 4색이 전부 정의돼 있다(진행·달성·초과·없음)',
    /\.tprog\.done /.test(WD) && /\.tprog\.over /.test(WD) && /\.tprog\.zero /.test(WD) && /\.tprog\.unk\{/.test(WD));
  t('★ 클래스는 tprog 접두로 스코프 — 맨몸 .ring 규칙 금지(남의 화면 오염)',
    !/^\s*\.ring\{/m.test(WD));
  t('좁은 화면에서 라벨만 접고 숫자는 남긴다', /@media\(max-width:720px\)\{\.tprog \.lbl\{display:none\}/.test(WD));
  t('표기 단일 출처 — 날짜는 _fmtKDate 를 쓴다(사본 금지)',
    /_fmtKDate\(String\(tp\.dateStr/.test(WD));
  t('★ 프론트에 정원 재계산 사본이 없다(daily_limit·이월을 다시 더하지 않는다)',
    !/todayProgress[\s\S]{0,400}carryAdded/.test(WD)
    && !/todayProgress\.quota\s*[+\-*]/.test(WD)          // quota 에 산술을 얹지 않는다
    && !/dailyLimit\s*[+*]|daily_limit\s*[+*]/.test(WD)); // 기본+이월 재계산 부활 금지
  t('클릭 동작 없음 = 읽기 전용 표기', !/tprog[^>]*onclick/.test(WD));
  // 지금 tip 은 숫자·고정문구뿐이라 escape 를 빼도 당장은 안 터진다 — 그래서 **규칙 자체를 고정**한다.
  // (나중에 공고 제목 같은 외부 문자열을 툴팁에 넣는 순간 속성 탈출이 된다.)
  // ★★ 반드시 _tpHtml **본문 안에서** 볼 것 — `title="${esc(tip)}"` 는 이 파일의 다른 기능에도
  //   4곳 더 있어서, 파일 전체를 보면 여기서 esc 를 빼도 남의 것이 대신 통과시킨다(변이시험 실측).
  const TP_FN = cut('function _tpHtml(tp, totals){', '// 시트형 그리드:');
  t('★ title 속성도 escape 를 거친다(외부 문자열이 들어와도 안전하게)', /title="\$\{esc\(tip\)\}"/.test(TP_FN));
  t('총 모집 완료는 서버의 filled/completionCap만으로 판정(오늘 정원 재계산 금지)',
    /totals\.filled/.test(TP_FN) && /totals\.completionCap/.test(TP_FN) && /totalFilled===totalCap/.test(TP_FN));
  t('시트 기반도 총 모집완료 기준을 받되 초과행 표시는 무시트에만 유지',
    /const _recruitCap/.test(SVC_SRC) && /completionCap: _recruitCap/.test(SVC_SRC) && /meta\[0\] && meta\[0\]\.sheetless/.test(SVC_SRC));

  console.log(`\n✅ 통과 ${pass}건\n`);
  process.exit(0);
})().catch(e => { console.error('\n❌ ' + e.message + '\n'); process.exit(1); });
