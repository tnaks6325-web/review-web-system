/**
 * blogFastBonusApi.test.js — 블로그체험단 2단계(결정 512) → 5단계(결정 521): (옛) 「받았어요」 API 는 무해하게만 · 구매평 캡처 칸 · 작업표 「배송완료일」 칸
 * 실행: node tests/blogFastBonusApi.test.js
 *
 *  §1 POST /api/submit/blog-delivered(옛 화면 호환) — 로그인·소유·블로그·마감 거절(쓰기 0) · 그 밖은 항상 성공(판정에 안 쓴다 · 구버전 화면이 막다른 길에 서지 않는다) · 본문 날짜는 읽지 않는다
 *  §2 구매평 캡처 칸(captureSlots.withBlogSlots) — 블로그만 붙는다 · 비블로그는 받은 그대로(참조까지)
 *  §3 작업표 「배송완료일」 칸 — 이름 판정 · 블로그 필수 머리 · 리뷰제출 열 오탐 방지
 *  §4 배선(소스 고정) — 검색 응답이 블로그 줄에만 안내를 싣는다 · 신청 박제 · 구매양식 확정 이관
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const SRC = p => path.join(__dirname, '..', 'src', p);
const read = p => fs.readFileSync(SRC(p), 'utf8');
let passed = 0;
function ok(name, cond, extra) { assert(cond, name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); passed++; console.log('  ✓ ' + name); }
const J = x => JSON.stringify(x);

function loadRouter({ workKind = 'blog', owns = true, finished = false, rowOrder, sheetWrite }) {
  const queries = [];
  const mods = {};
  const set = (rel, exp) => { const p = require.resolve(SRC(rel)); mods[p] = require.cache[p]; require.cache[p] = { id: p, filename: p, loaded: true, exports: exp }; };
  const db = { async connect() { return { query: db.query.bind(db), release() {} }; }, async query(sql, params) {
    queries.push({ sql: String(sql), params });
    if (/blog_row_order/.test(sql)) return rowOrder ? { rows: [rowOrder], rowCount: 1 } : { rows: [], rowCount: 0 };
    if (/UPDATE order_submissions SET blog_delivered_at = NOW\(\)/.test(sql)) return { rows: [{ deliveredAt: new Date('2026-12-01T10:00:00+09:00') }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  } };
  set('db/pool', db);
  set('services/workKindContext.service', { workKindForTab: async () => workKind, workKindsForTabs: async () => new Map() });
  set('services/reviewerSession.service', { verifyReviewerSession: t => { if (t === 'bad') throw new Error('x'); return t ? { ownerReviewerId: 'o1', loginPhone8: '12345678' } : null; } });
  set('services/reviewerTargetOwnership.service', { ownsReviewerTarget: async () => owns });
  set('services/reviewCompletionTransaction.service', { isWorkFinished: async () => finished, FINISHED_MSG: '마감된 작업', ...{} });
  const writes = [];
  set('services/sheetlessStatus.service', { markSheetlessDeliveredDate: async a => { writes.push(a); if (sheetWrite) return sheetWrite(a); return { handled: true, ok: true }; },
    markStatusCell: async () => ({ handled: false }), markSheetlessMemo: async () => ({ handled: false }), markSheetlessPostDate: async () => ({ handled: false }), submitTimeValue: async () => '' });
  const routePath = require.resolve(SRC('routes/submit.routes')); mods[routePath] = require.cache[routePath]; delete require.cache[routePath];
  const router = require(SRC('routes/submit.routes'));
  const restore = () => { for (const p of Object.keys(mods)) { if (mods[p]) require.cache[p] = mods[p]; else delete require.cache[p]; } };
  return { router, queries, writes, restore };
}
async function call(opts, body, token = 'tok') {
  const { router, queries, writes, restore } = loadRouter(opts);
  try {
    const layer = router.stack.find(l => l.route && l.route.path === '/blog-delivered');
    assert(layer, 'POST /blog-delivered 라우트가 없다');
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;
    const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    let err = null;
    await handler({ body, headers: token ? { 'x-reviewer-token': token } : {} }, res, e => { err = e; });
    if (err) throw err;
    return { res, queries, writes };
  } finally { restore(); }
}
const BODY = { sheetId: 'S', tabName: 'T', rowIndex: 7 };
const ROW = (over = {}) => ({ orderId: 'ord-1', snap: [{ withinDays: 3, amount: 20000 }], deliveredAt: null, postedAt: null, ...over });
const wrote = qs => qs.some(q => /^\s*UPDATE order_submissions SET blog_delivered_at/.test(q.sql));

(async () => {
console.log('\n§1 받았어요 API');
{
  let r = await call({ rowOrder: ROW() }, {}, 'tok');
  ok('필수 파라미터 없음 = 400 · 쓰기 0', r.res.code === 400 && !wrote(r.queries));
  r = await call({ rowOrder: ROW() }, BODY, '');
  ok('★ 로그인 없음 = 401 · 쓰기 0', r.res.code === 401 && !wrote(r.queries));
  r = await call({ rowOrder: ROW() }, BODY, 'bad');
  ok('로그인 토큰 깨짐 = 401', r.res.code === 401);
  r = await call({ rowOrder: ROW(), owns: false }, BODY);
  ok('★★ 내 줄이 아니면 403 · 쓰기 0(남의 받았어요를 못 누른다)', r.res.code === 403 && !wrote(r.queries));
  r = await call({ rowOrder: ROW(), workKind: 'review' }, BODY);
  ok('블로그가 아닌 작업 = 409 blog_not_blog · 쓰기 0', r.res.code === 409 && r.res.body.code === 'blog_not_blog' && !wrote(r.queries));
  r = await call({ rowOrder: ROW(), finished: true }, BODY);
  ok('마감된 작업 = 409 · 쓰기 0', r.res.code === 409 && r.res.body.code === 'REVIEW_TARGET_ARCHIVED' && !wrote(r.queries));
  r = await call({ rowOrder: null }, BODY);
  ok('★ 결정 521: 구매양식 확정 전(주문 연결 없음)도 구버전 화면에는 성공으로 답한다(저장 0 · 막다른 길 없음)', r.res.code === 200 && r.res.body.ok === true && !wrote(r.queries), r.res.body);
  r = await call({ rowOrder: ROW({ snap: null }) }, BODY);
  ok('구간표 없는 줄도 성공(409 아님) — 구버전 화면이 안내 상자에서 멈추지 않는다', r.res.code === 200 && r.res.body.ok === true);
  r = await call({ rowOrder: ROW({ postedAt: new Date() }) }, BODY);
  ok('★ 이미 포스팅한 줄도 성공 응답이지만 쓰기 0(받은 날은 판정에 안 쓴다)', r.res.code === 200 && r.res.body.ok === true && !wrote(r.queries));
  r = await call({ rowOrder: ROW() }, { ...BODY, deliveredAt: '2020-01-01', deliveredYmd: '2020-01-01', blog_delivered_at: '2020-01-01' });
  ok('★★★ 성공: 서버 시각 한 번 · 응답에 날짜(KST) · 본문의 날짜는 읽지 않는다(쿼리 파라미터에 본문 날짜 0)',
    r.res.code === 200 && r.res.body.ok === true && r.res.body.already === false && r.res.body.deliveredYmd === '2026-12-01' && wrote(r.queries)
    && !r.queries.some(q => (q.params || []).some(p => String(p).includes('2020'))), r.res.body);
  ok('첫 누름이면 (옛) 작업표 「배송완료일」 칸을 한 번 쓴다(표시 전용 · 날짜 = 2026-12-01 · by review-delivered)', r.writes.length === 1 && r.writes[0].date === '2026-12-01' && r.writes[0].by === 'review-delivered' && r.writes[0].rowIndex === 7);
  r = await call({ rowOrder: ROW({ deliveredAt: new Date('2026-12-01T10:00:00+09:00') }) }, BODY);
  ok('★★★ 두 번째 누름 = already:true · 같은 시각 · 쓰기 0 · 작업표 칸도 다시 안 쓴다', r.res.code === 200 && r.res.body.already === true && !wrote(r.queries) && r.writes.length === 0);
  r = await call({ rowOrder: ROW(), sheetWrite: async () => ({ handled: true, ok: false, reason: 'no_delivered_date_column' }) }, BODY);
  ok('★ 작업표 칸 기록이 실패해도(옛 작업표 · 칸 없음) 응답은 성공 — 판정은 주문 시각만 읽는다', r.res.code === 200 && r.res.body.ok === true);
  r = await call({ rowOrder: ROW(), sheetWrite: async () => { throw new Error('시트 장애'); } }, BODY);
  ok('작업표 기록이 던져도 응답은 성공', r.res.code === 200 && r.res.body.ok === true);
  ok('받았어요 UPDATE 는 한 문장 · 이미 눌렀거나 포스팅한 줄은 건드리지 않는 조건', (() => { const q = r.queries.find(x => /UPDATE order_submissions SET blog_delivered_at/.test(x.sql)); return q && /blog_delivered_at IS NULL AND blog_posted_at IS NULL/.test(q.sql) && /NOW\(\)/.test(q.sql); })());
}

console.log('\n§2 구매평 캡처 칸');
{
  const cs = require('../src/utils/captureSlots');
  ok('블로그가 아니면 받은 그대로(같은 참조 · null 도 null)', cs.withBlogSlots(null, 'review') === null && cs.withBlogSlots(undefined, null) === undefined && (() => { const a = [{ key: 'review', label: '리뷰' }]; return cs.withBlogSlots(a, 'receipt') === a; })());
  const withNull = cs.withBlogSlots(null, 'blog');
  ok('★ 블로그 + 칸 없음 → [포스팅 캡처, 구매평 캡처]', J(withNull.map(s => [s.key, s.label])) === J([['review', '포스팅 캡처'], ['blogbuy', '구매평 캡처']]));
  ok('★ 구매평 캡처 칸은 필수(required 가 false 가 아니다)', withNull.every(s => s.required !== false));
  const withReceipt = cs.withBlogSlots([{ key: 'review', label: '리뷰', required: true }, { key: 'receipt', label: '현금영수증', required: false }], 'blog');
  ok('현금영수증 칸이 있으면 포스팅 캡처 바로 뒤에 끼운다', J(withReceipt.map(s => s.key)) === J(['review', 'blogbuy', 'receipt']));
  ok('두 번 붙이지 않는다', cs.withBlogSlots(withNull, 'blog').length === 2);
  ok('원본 배열을 바꾸지 않는다', (() => { const a = [{ key: 'review', label: '리뷰' }]; cs.withBlogSlots(a, 'blog'); return a.length === 1; })());
  ok('slotLabel(blogbuy) = 구매평 캡처(업로드 폴더·원장 이름)', cs.slotLabel(null, '', 'blogbuy', null) === '구매평 캡처');
  ok('예약 키 blogbuy 는 탭 설정으로 만들 수 없는 이름이다(가드: 현금영수증 receipt 와 같은 방식)', typeof cs.BLOG_PURCHASE_SLOT === 'object' && cs.BLOG_PURCHASE_SLOT.key === 'blogbuy');
}

console.log('\n§3 작업표 「배송완료일」 칸');
{
  const mc = require('../src/utils/memoColumn');
  ok('정확히 「배송완료일」(공백 무시)만', mc.isDeliveredDateHeader('배송완료일') && mc.isDeliveredDateHeader(' 배송 완료일 ') && !mc.isDeliveredDateHeader('배송완료') && !mc.isDeliveredDateHeader('배송완료일자') && !mc.isDeliveredDateHeader('구매일자'));
  ok('머리 목록에서 이름을 고른다', mc.pickDeliveredDateColumnName(['번호', '배송완료일', '리뷰']) === '배송완료일' && mc.pickDeliveredDateColumnName(['번호']) === '');
  const cr = require('../src/services/columnResolver');
  ok('★ 「배송완료일」이 리뷰제출 열로 오탐되지 않는다(포스팅제출일과 같은 사고 방지)', cr.findSubmitColumnIndex(['번호', '구매일자', '배송완료일', '입금']) === -1 || cr.findSubmitColumnIndex(['번호', '구매일자', '배송완료일', '입금']) !== 2);
  ok('★ 진짜 리뷰제출 열은 그대로 찾는다(무회귀)', cr.findSubmitColumnIndex(['번호', '구매일자', '리뷰제출', '입금']) === 2 && cr.findSubmitColumnIndex(['번호', '배송완료일', '리뷰완료', '입금']) === 2);
  const wp = require('../src/utils/worktablePlan');
  ok('블로그 필수 머리에 배송완료일이 들어 있다(포스팅제출일 뒤)', J(wp.BLOG_REQUIRED_HEADERS) === J(['블로그URL', '포스팅결과URL', '포스팅제출일', '배송완료일']));
  const cols = [{ name: '번호' }, { name: '리뷰' }];
  wp.ensureBlogColumns(cols);
  ok('블로그 작업표를 만들면 배송완료일 칸이 생긴다', cols.some(c => c.name === '배송완료일'));
  const again = cols.length; wp.ensureBlogColumns(cols);
  ok('두 번 불러도 중복으로 생기지 않는다', cols.length === again);
}

console.log('\n§4 배선(소스 고정)');
{
  const search = read('services/search.service.js');
  ok('★ 검색 응답: 구간표 안내는 블로그 · 미제출 줄에만 싣는다(조회 0 · 키 없음 = 종전 화면)', /it\.workKind === 'blog' && !it\.isSubmitted && it\.rowIndex != null/.test(search) && /_attachBlogFastBonus\(results\)/.test(search));
  ok('★ 구매평 캡처 칸은 미제출 줄에만(이미 낸 옛 줄의 완료 화면 불변)', /row\.isSubmitted \? eff : withBlogSlots\(eff,/.test(search));
  const camp = read('routes/campaign.routes.js');
  ok('★ 신청 박제: 블로그 신청에서만 · INSERT 칸 목록은 그대로 두고 뒤이은 UPDATE(같은 트랜잭션)', /if \(blogApply\) \{\s*const _bfbSnap = blogFastBonusSvc\.snapshotTiers\(camp\.blog_fast_bonus\);/.test(camp) && /UPDATE campaign_applications SET blog_fast_bonus_snapshot = \$2::jsonb WHERE id = \$1/.test(camp));
  ok('★ 연결(양방향) 공고 공유 칸(sharedFields)에 구간표를 넣지 않는다(리뷰웹 전용 — 결정 490 과 같은 이유)', !/sharedFields[\s\S]{0,400}blog_fast_bonus/.test(camp) && !/blog_fast_bonus[\s\S]{0,200}sharedFields/.test(camp));
  ok('저장은 생성·수정·연결 생성 세 곳 모두 saveBlogFastBonus', (camp.match(/blogFastBonusSvc\.saveBlogFastBonus\(/g) || []).length === 3);
  ok('틀린 값은 쓰기 전 400(생성·수정 두 곳 parseRequest)', (camp.match(/blogFastBonusSvc\.parseRequest\(blog_fast_bonus\)/g) || []).length === 2);
  const hold = read('services/campaignHold.service.js');
  ok('★ 구매양식 확정: 신청의 구간표를 주문으로 COALESCE 이관(이미 있는 값은 안 덮는다)', /blog_fast_bonus_snapshot = COALESCE\(os\.blog_fast_bonus_snapshot, ca\.blog_fast_bonus_snapshot\)/.test(hold));
  const sub = read('routes/submit.routes.js');
  ok('★★ 결정 521: 「받았어요 먼저」 게이트가 없다 — 구간표가 있어도 블로거는 언제든 포스팅을 낸다(postingGate·blog_delivery_required 폐지)', (() => { const code = t => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''); return !/postingGate|blog_delivery_required|blog_delivery_check_failed/.test(code(sub)) && !/postingGate/.test(code(read('services/blogDelivery.service.js'))); })());
  ok('★ 직원 토큰 제출(/api/submit/review)은 쓰기 전에 실제 등록 일시를 거른다(resolveStaffPostedAt · 구간표 있으면 필수) · 블로거 본인은 안 거른다', /_isBlog && !reviewerSession\) \{\s*try \{\s*const _rp = await blogDelivery\.resolveStaffPostedAt/.test(sub) && sub.indexOf('blogDelivery.resolveStaffPostedAt') < sub.indexOf('blog_purchase_review_required'));
  ok('포스팅 시각은 완료 트랜잭션 안(completionClient)에서 새긴다(직원 대행이면 실제 등록 일시)', /stampPostedInTx\(completionClient, \{ sheetId, tabName, rowIndex \}, \{ byStaff: !reviewerSession, postedAt: _staffPostedAt \}\)/.test(sub));
}
console.log(`\n✅ blogFastBonusApi — 통과 ${passed}`);
})().catch(e => { console.error('\n❌', e && e.stack || e); process.exit(1); });
