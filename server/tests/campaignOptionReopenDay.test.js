/**
 * campaignOptionReopenDay.test.js — 「오늘 마감」 선택지가 다시 열리는 날(결정 172).
 * 실행: node tests/campaignOptionReopenDay.test.js
 *
 * 선택지 하나의 오늘 몫이 차도 공고는 모집중(open)이라 reopensAt 이 없다. 화면이 「내일 가능」이라고
 * 말하면 주말 제외 공고의 금요일에는 거짓이 된다 → 공고 상세(GET /:id)가 optionReopensOn 을 내려준다.
 *   A. 실제 라우터(DB 스텁 · 시계 고정)  B. 라우트 헬퍼 직접  C. 화면 문구(campaign.html 함수 실행)
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://u:***@127.0.0.1:1/none';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'campaign-option-reopen-day-secret';

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
}
const read = (p) => fs.readFileSync(path.join(__dirname, '..', '..', p), 'utf8');

const FRI = '2027-01-08T05:00:00Z';   // 금 14:00 KST
const WED = '2027-01-06T05:00:00Z';   // 수 14:00 KST

const BASE = {
  title: '옵션 공고', participation_mode: true, status: 'active', archived_at: null, reviewer_hidden: false,
  created_at: '2026-12-01T00:00:00Z', channel: '네이버', delivery_type: '실배송', review_fee: 3000, badges: '[]',
  work_kind: 'review', daily_limit: 10, recruit_total: 100, window_start: '10:00:00', window_end: '18:00:00',
  close_buffer_min: 0, hold_ttl_min: 20, start_date: null, skip_weekends: true, linked_sheet_id: '',
  linked_tab_name: '', linked_tab_gid: '', soldout_paused_at: null,
};

/* id 는 시나리오마다 다르게 — 깔때기의 10초 캐시가 섞이지 않게 */
const CAMPS = new Map();
const camp = (id, o = {}, hasOptions = true) => CAMPS.set(id, { row: { ...BASE, ...o, id }, hasOptions });
camp('fri-excl');
camp('fri-incl', { skip_weekends: false });
camp('wed-excl');
camp('total-full', { recruit_total: 5 });
camp('archived', { archived_at: '2026-12-20T00:00:00Z' });
camp('no-option', {}, false);

const OPTS = [
  { opt_key: 'A', daily_limit: 5, recruit_total: 50, status: 'active', pay_amount: 0 },
  { opt_key: 'B', daily_limit: 5, recruit_total: 50, status: 'active', pay_amount: 0 },
];
const optionRows = (ids) => ids.flatMap(id => ((CAMPS.get(id) || {}).hasOptions ? OPTS.map(o => ({ ...o, campaign_id: id })) : []));

/* 옵션 A 가 오늘 5명 확정 — 선택지별 카운트와 공고 카운트가 같은 사실을 말한다 */
async function stubQuery(sql, params) {
  const s = String(sql);
  const p = params || [];
  const ids = Array.isArray(p[0]) ? p[0] : [p[0]];
  if (/SELECT \* FROM recruit_campaigns WHERE id = \$1/.test(s)) {
    const c = CAMPS.get(p[0]);
    return { rows: c ? [{ ...c.row }] : [] };
  }
  if (/FROM campaign_applications/.test(s) && /GROUP BY campaign_id, option_key/.test(s)) {
    return { rows: ids.filter(id => (CAMPS.get(id) || {}).hasOptions)
      .map(id => ({ campaign_id: id, option_key: 'A', active_holds: 0, today_active_holds: 0, submitted: 5, today_submitted: 5 })) };
  }
  if (/FROM campaign_applications/.test(s) && /submitted_before_today/.test(s)) {
    return { rows: ids.filter(id => CAMPS.has(id))
      .map(id => ({ campaign_id: id, active_holds: 0, today_active_holds: 0, submitted_all: 5, today_submitted: 5, submitted_before_today: 0 })) };
  }
  if (/FROM campaign_options WHERE campaign_id\s*=\s*(ANY\(\$1\)|\$1)/.test(s)) return { rows: optionRows(ids) };
  return { rows: [] };
}

async function routeCases() {
  console.log('\nA. 공개 상세 GET /api/campaign/:id — 선택지 A 가 오늘 마감, 공고는 모집중');
  const pool = require('../src/db/pool');
  pool.query = stubQuery;
  const express = require('express');
  const app = express(); app.use(express.json());
  app.use('/api/campaign', require('../src/routes/campaign.routes'));
  app.use((err, req, res, _next) => res.status(500).json({ ok: false, error: String(err && err.message) }));
  const srv = await new Promise(res => { const x = app.listen(0, '127.0.0.1', () => res(x)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const RealDate = Date;
  const hit = async (id, iso) => {
    const fixed = new RealDate(iso).getTime();
    class FakeDate extends RealDate {
      constructor(...a) { if (a.length) super(...a); else super(fixed); }
      static now() { return fixed; }
    }
    global.Date = FakeDate;
    try {
      const r = await fetch(`${base}/api/campaign/${id}`);
      const b = await r.json();
      return { status: r.status, data: (b && b.data) || {}, raw: JSON.stringify(b).slice(0, 300) };
    } finally { global.Date = RealDate; }
  };
  const opt = (d, k) => (d.options || []).find(o => o.optKey === k) || {};
  const show = (r) => `state=${r.data.state} optionReopensOn=${JSON.stringify(r.data.optionReopensOn)}`;

  try {
    for (const [id, iso, want, label] of [
      ['fri-excl', FRI, '2027-01-11', '금요일 · 주말 제외 → 월요일'],
      ['fri-incl', FRI, '2027-01-09', '금요일 · 주말 포함 → 토요일'],
      ['wed-excl', WED, '2027-01-07', '수요일 · 주말 제외 → 목요일'],
    ]) {
      const r = await hit(id, iso);
      ok(`A 전제(${label}): 200 · 공고 open · A=today_done · B=open`,
        r.status === 200 && r.data.state === 'open' && opt(r.data, 'A').status === 'today_done' && opt(r.data, 'B').status === 'open',
        `${r.status} ${show(r)} A=${opt(r.data, 'A').status} B=${opt(r.data, 'B').status} ${r.raw}`);
      ok(`A ${label} — optionReopensOn ${want}`, r.data.optionReopensOn === want, show(r));
    }
    const full = await hit('total-full', FRI);
    ok('A 전제: 총원이 찬 공고(soft_full) · 선택지 있음', full.data.state === 'soft_full' && (full.data.options || []).length === 2, show(full));
    ok('A 총원이 찬 공고 → optionReopensOn null(키는 있음)', 'optionReopensOn' in full.data && full.data.optionReopensOn === null, show(full));
    const arc = await hit('archived', FRI);
    ok('A 전제: 보관 공고 · 선택지 있음', arc.data.stateReason === 'archived' && (arc.data.options || []).length === 2, show(arc));
    ok('A 보관 공고 → optionReopensOn null(키는 있음)', 'optionReopensOn' in arc.data && arc.data.optionReopensOn === null, show(arc));
    const no = await hit('no-option', FRI);
    ok('A 선택지 없는 공고 → 키 자체가 없음', no.status === 200 && no.data.state === 'open' && !('options' in no.data) && !('optionReopensOn' in no.data), `${no.status} ${show(no)}`);
  } finally {
    srv.close();
  }
}

/* B — 라우트 스텁으로 만들기 비싼 갈래는 진짜 헬퍼 소스를 뽑아 돌린다(campaignReopenWeekend [7-2] 와 같은 방식) */
function helperCases() {
  console.log('\nB. 헬퍼 _optionReopensOn');
  const route = read('server/src/routes/campaign.routes.js');
  const grab = (a, b) => { const x = route.indexOf(a), y = route.indexOf(b, x); return x < 0 || y < 0 ? '' : route.slice(x, y); };
  const src = grab('const PUBLIC_FIELDS_LEGACY', '/** 결정 259: 품절 멈춤 서비스') + grab('function _pick(', '/* 작업표 기준 오늘 채움 수를');
  const warns = [];
  const ctx = { ...require('../src/services/campaignState.service'), kstDateStr: require('../src/utils/campaignFee').kstDateStr,
    weekendPublicationState: require('../src/services/campaignWeekend.service').weekendPublicationState,
    logger: { warn: m => warns.push(m) }, _optionPause: () => ({ ENABLED: true }), blogGuideSvc: { publicView: () => null } };
  vm.createContext(ctx);
  vm.runInContext(src + ';this.fn = typeof _optionReopensOn === "function" ? _optionReopensOn : null', ctx);
  if (!ctx.fn) { ok('B0 라우트에 _optionReopensOn 이 있다', false); return; }
  ok('B0 라우트에 _optionReopensOn 이 있다', true);

  const now = new Date(FRI);
  const row = { ...BASE, id: 'h' };
  const Z = { activeHolds: 0, todayActiveHolds: 0, submittedAll: 5, todaySubmitted: 5, submittedBeforeToday: 0 };
  const run = (o = {}, c = {}, sch = null) => ctx.fn({ ...row, ...o }, { ...Z, ...c }, now, sch);
  const eq = (name, got, want) => ok(name, got === want, `got=${JSON.stringify(got)}`);
  const mk = ds => ({ ok: true, dates: ds.map(d => ({ date: d, slots: 10 })), byDate: Object.fromEntries(ds.map(d => [d, 10])),
    firstDate: ds[0], lastDate: ds[ds.length - 1], totalSlots: ds.length * 10 });

  eq('B1 기준(금 · 주말 제외) → 2027-01-11', run(), '2027-01-11');
  eq('B2 counts 가 없어도(0 으로 봄) 같은 날', ctx.fn(row, undefined, now, null), '2027-01-11');
  eq('B3 Q&A 오늘 자리 수가 실린 공고 → null', run({}, { qnaToday: 3 }), null);
  eq('B4 예약 남은 자리가 실린 공고 → null', run({}, { bookingFree: 3 }), null);
  eq('B5 영수증 남은 장수가 실린 공고 → null', run({}, { receiptFree: 3 }), null);
  eq('B6 시트 일정 — 다음 진행일', run({}, {}, mk(['2027-01-08', '2027-01-12'])), '2027-01-12');
  eq('B7 시트 일정의 마지막 날 → null', run({}, {}, mk(['2027-01-06', '2027-01-08'])), null);
  eq('B8 다음 진행일이 0명 조절이면 건너뛴다', run({}, { plans: { '2027-01-11': 0 } }), '2027-01-12');
  eq('B9 시작일 전 → null', run({ start_date: '2027-01-11' }), null);
  eq('B10 닫힌 공고 → null', run({ status: 'closed' }), null);
  const broken = { ...row };
  Object.defineProperty(broken, 'archived_at', { get() { throw new Error('boom'); } });
  eq('B11 계산 실패 → null', ctx.fn(broken, Z, now, null), null);
  ok('B11 실패는 경고 로그를 남긴다', warns.length === 1 && /boom/.test(warns[0]), JSON.stringify(warns));
}

/* C — 화면 문구 */
function screenCases() {
  console.log('\nC. 화면 문구(frontend/campaign.html)');
  const html = read('frontend/campaign.html');
  const i = html.indexOf('function _optRemainText(o){'), j = html.indexOf('function _optSubText(o){', i);
  const src = i < 0 || j < 0 ? '' : html.slice(i, j);
  ok('C0 화면에 _optRemainText · _optReopenText · _seqMD 가 있다',
    /function _optRemainText/.test(src) && /function _optReopenText/.test(src) && /function _seqMD/.test(src));
  let nowMs = 0;
  const ctx = { _pvOpenSim: () => false, CampCards: { serverNow: () => nowMs }, _camp: null };
  vm.createContext(ctx);
  vm.runInContext(src + ';this.fn = _optRemainText', ctx);
  const say = (name, camp_, iso, want, o = { status: 'today_done' }) => {
    ctx._camp = camp_; nowMs = Date.parse(iso);
    const got = ctx.fn(o);
    ok(`C ${name} → 「${want}」`, got === want, `got=「${got}」`);
  };
  say('금 · 다음 여는 날이 월요일', { optionReopensOn: '2027-01-11' }, FRI, '오늘 마감 (1/11(월) 다시)');
  say('금 · 토요일이면 정말 내일', { optionReopensOn: '2027-01-09' }, FRI, '오늘 마감 (내일 가능)');
  say('여는 날 없음(null)', { optionReopensOn: null }, FRI, '오늘 마감');
  say('옛 서버(키 없음)', {}, FRI, '오늘 마감 (내일 가능)');
  say('금 23:50 KST', { optionReopensOn: '2027-01-09' }, '2027-01-08T14:50:00Z', '오늘 마감 (내일 가능)');
  say('월말 → 다음 달 1일', { optionReopensOn: '2027-02-01' }, '2027-01-31T05:00:00Z', '오늘 마감 (내일 가능)');
  say('날짜별 상품 일정표는 그 상품의 날짜', { optionReopensOn: '2027-01-11' }, FRI, '오늘 마감 (1/12(화) 다시)',
    { status: 'today_done', seqDays: true, opensOn: '2027-01-12' });
}

(async () => {
  console.log('\n▶ 「오늘 마감」 선택지의 다시 여는 날');
  await routeCases();
  helperCases();
  screenCases();
  console.log(`\n결과: ${pass} 통과 / ${fail} 실패`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
