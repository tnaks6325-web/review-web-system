/**
 * blogStaffPostedAt.test.js — 블로그체험단 5단계(결정 521, 사용자 확정 2026-12-22): 직원 대행 제출의 추가금은 **블로그 게시물의 실제 등록 일시**로 판단한다.
 * (결정 512 의 「대행이면 받았어요 생략 · 추가금 0원」 — blogStaffPostingWaive — 을 이 가드가 대체한다: 대행도 같은 계산 · 일시가 곧 판정 재료.)
 * 실행: node tests/blogStaffPostedAt.test.js
 *
 *  ① 판정(blogPayoutOf): 대행 표지가 판정에 쓰이지 않는다 — 구매 날짜 + 포스팅 시각(실제 등록 일시)만으로 같은 계산 · 「대행이면 0원」 예외 없음
 *  ② 입금 목록(실제 listPaymentTargets): 대행 줄도 구간 안이면 추가금이 붙는다(37,400) · 구간 밖 0 · 일시가 구매 날짜보다 앞서면 보류
 *  ③ 서버 배선(소스 고정): 쓰기 전 거절 · 사전 확인 재료 · 라우트가 postedAt 을 넘긴다 · 일시 읽기 라우트는 내부 직원만
 *  ④ 직원 화면(vm): 구간표 있는 줄은 일시 없으면 이유를 말하며 멈춘다 · 일시 읽기 성공/실패 → 직접 입력 길은 항상 열려 있다
 *  ⑤ 네이버 게시물 읽기(순수): 주소 모양 · 등록 일시 칸 읽기 · 상대시간 · 읽기 서비스(가짜 fetch)의 남용 방지
 *  ⑥ 옛 표지 흔적 없음(blogStaffPosted · blogNoBonus · staffPosted · staffPostingNote)
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SERVER = path.join(__dirname, '..');
const SRC = p => path.join(SERVER, 'src', p);
const FRONT = path.join(SERVER, '..', 'frontend');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-blog-staff-postedat-secret';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://u:p@127.0.0.1:1/none';

let pass = 0;
const t = (name, cond, extra) => { assert(cond, name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); pass++; console.log('  ✓ ' + name); };
const J = o => JSON.stringify(o);
const KST = s => new Date(s + '+09:00');
const TIERS = [{ withinDays: 3, amount: 20000 }, { withinDays: 5, amount: 10000 }];
const NO_COMMENT = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

function withStubPool(handler, run) {
  const poolPath = require.resolve(SRC('db/pool'));
  const modPath = require.resolve(SRC('services/payment.service'));
  const advPath = require.resolve(SRC('services/advertiserPayout.service'));
  const stub = {
    query: async (sql, params) => (await handler(String(sql), params)) || { rows: [], rowCount: 0 },
    connect: async () => ({ query: stub.query, release() {} }),
  };
  const orig = require.cache[poolPath];
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: stub };
  delete require.cache[modPath]; delete require.cache[advPath];
  return Promise.resolve().then(() => run(require(modPath))).finally(() => {
    delete require.cache[modPath]; delete require.cache[advPath];
    if (orig) require.cache[poolPath] = orig; else delete require.cache[poolPath];
  });
}
const WO_PAID = JSON.stringify([{ name: 'x', base: { pay: 15900 }, options: [] }]);
function payHandler(o = {}) {
  const woCols = { workOrderId: 'wo_1', workOrderPayAmount: 159000, workOrderOptionsJson: WO_PAID };
  return (sql) => {
    if (/blog_payout_inputs/.test(sql)) {
      return { rows: o.blog ? [{ sheetId: 'S1', tabName: 'T1', rowIndex: 3, snap: o.blog.snap === undefined ? null : o.blog.snap,
        assignedYmd: o.blog.purchaseYmd || null, submittedAt: null, postedAt: o.blog.postedAt || null }] : [] };
    }
    if (/receipt_payout_seats/.test(sql)) return { rows: [] };
    if (/FROM booking_slots s JOIN work_orders wo/.test(sql)) return { rows: [] };
    if (/FROM review_index ri/.test(sql)) return { rows: [{ sheetId: 'S1', tabName: 'T1', rowIndex: 3, reviewerName: '김리뷰', phone8: '12345678', startDate: '11 / 3 (월)', productName: '더스트 휴그로 H', amountCells: { '결제금액': '15,900' } }] };
    if (/SELECT transfer_bank FROM tab_configs/.test(sql)) return { rows: [{ transfer_bank: '' }] };
    if (/SELECT transfer_bank FROM recruit_campaigns/.test(sql)) return { rows: [] };
    if (/FROM recruit_campaigns c/.test(sql)) return { rows: [{ id: 'camp_1', title: '휴그로 자사몰', sheetId: 'S1', tabName: 'T1', reviewFee: 1500, transferBank: 'kbank', transferMemo: '휴그로망고', goodsCostType: '계산서(농협)', workKind: 'blog', ...woCols }] };
    if (/FROM tab_configs tc/.test(sql)) return { rows: [{ sheetId: 'S1', tabName: 'T1', label: '휴그로 자사몰', transferBank: '', depositName: '', goodsCostType: '계산서(농협)', workKind: '', ...woCols }] };
    if (/zero_price_linked_orders/.test(sql)) return { rows: [] };
    if (/FROM order_submissions/.test(sql) && !/FROM unnest/.test(sql)) return { rows: [{ sheetId: 'S1', tabName: 'T1', sheetRow: 3, price: '15900', feeSnapshot: null, orderedAt: '2026-11-03T09:00:00+09:00', bank: '국민은행', account: '12345678901', depositor: '김리뷰' }] };
    if (/FROM unnest/.test(sql) && /order_submissions/.test(sql) && /os\.bank/.test(sql)) return { rows: [{ sheetId: 'S1', tabName: 'T1', rowIndex: 3, bank: '국민은행', account: '12345678901', depositor: '김리뷰', orderedAt: '2026-11-03T09:00:00+09:00' }] };
    return { rows: [] };
  };
}
const other = it => (it.issues || []).filter(x => x !== 'dual_bundle_check_failed');   // 스텁 pool 한계(동시진행 재료 없음)
async function listOne(o) {
  return withStubPool(payHandler(o), async svc => {
    const r = await svc.listPaymentTargets({ includeFinished: true, includeAdvertiserPaid: true });
    assert.strictEqual(r.items.length, 1);
    return r.items[0];
  });
}

(async () => {
  console.log('\n▶ 직원 대행 포스팅 — 블로그 게시물의 실제 등록 일시로 추가금 판단 (결정 521)\n');

  /* ── ① 판정 ─────────────────────────────────────────────────────── */
  console.log('① 판정 blogPayoutOf');
  const { blogPayoutOf } = require('../src/services/payment.service');
  const ev = (purchase, posted, snap = TIERS, extra = {}) => blogPayoutOf({ isBlog: true, input: { snap, purchaseYmd: purchase, postedAt: posted, ...extra } });
  const inRange = ev('2026-12-24', KST('2026-12-26T14:30:00'), TIERS, { postedByStaff: true });
  t('★★★ 대행 표지가 있어도 같은 계산: 구매 12/24 · 실제 등록 12/26 14:30 = 3일 안 = 20,000', inRange.bonus === 20000 && inRange.issues.length === 0 && !('staffPosted' in inRange), inRange);
  t('★★★ 「대행이면 0원」 예외 없음: 대행 표지가 있어도 구간 밖이면 0 · 구간 안이면 추가금(표지는 판정에 안 쓰인다)', ev('2026-12-24', KST('2026-12-26T14:30:00'), TIERS, { postedByStaff: true }).bonus === ev('2026-12-24', KST('2026-12-26T14:30:00'), TIERS, { postedByStaff: false }).bonus);
  t('실제 등록 일시가 구간 밖(12/30)이면 0 · 보류 아님(원고료만)', J(ev('2026-12-24', KST('2026-12-30T10:00:00'), TIERS, { postedByStaff: true })) === J({ bonus: 0, tierDays: null, issues: [] }));
  t('★★ 대행인데 포스팅 시각이 없으면 보류(blog_posted_missing — 0 으로 접지 않는다)', J(ev('2026-12-24', null, TIERS, { postedByStaff: true }).issues) === '["blog_posted_missing"]');
  t('★★ 실제 등록 일시가 구매 날짜보다 앞서면 보류(blog_dates_inverted)', J(ev('2026-12-24', KST('2026-12-23T10:00:00'), TIERS, { postedByStaff: true }).issues) === '["blog_dates_inverted"]');
  t('★ 구간표 없음 = 추가금 0 · 사유 없음(대행 표지가 있어도 조용한 종전)', J(ev(null, null, null, { postedByStaff: true })) === J({ bonus: 0, tierDays: null, issues: [] }));
  t('★★ 판정 함수 본문에 대행 표지(postedByStaff·staffPosted)가 없다 — 판정은 구간표·구매 날짜·포스팅 시각 셋뿐', !/postedByStaff|staffPosted/.test(NO_COMMENT(blogPayoutOf.toString())));
  t('★ 판정 함수 본문에 현재 시각이 없다(NOW·Date.now·new Date() 금지)', !/Date\.now|new Date\(\)|NOW\(\)/i.test(NO_COMMENT(blogPayoutOf.toString())));

  /* ── ② 입금 목록 ─────────────────────────────────────────────────── */
  console.log('\n② 실제 listPaymentTargets (스텁 DB)');
  {
    const a = await listOne({ blog: { snap: TIERS, purchaseYmd: '2026-12-24', postedAt: KST('2026-12-26T14:30:00') } });
    t('★★★ 대행 줄(실제 등록 12/26 · 구매 12/24)도 상품값 15,900 + 원고료 1,500 + 추가금 20,000 = 37,400 · 지급 가능', a.amount === 37400 && a.feeBonus === 20000 && a.feeBonusDays === 3 && other(a).length === 0, { amount: a.amount, issues: a.issues });
    t('★ 옛 대행 표지 키(blogStaffPosted)가 응답에 없다', !('blogStaffPosted' in a));
    const b = await listOne({ blog: { snap: TIERS, purchaseYmd: '2026-12-24', postedAt: KST('2026-12-23T10:00:00') } });
    t('★ 일시가 구매 날짜보다 앞서면 보류(blog_dates_inverted) · 지급 불가', b.payable === false && b.issues.includes('blog_dates_inverted'));
    const c = await listOne({ blog: { snap: TIERS, purchaseYmd: null, postedAt: KST('2026-12-26T10:00:00') } });
    t('★★ 구매 날짜를 몰라도 0원으로 접지 않는다 — 보류(blog_purchase_missing)', c.payable === false && c.issues.includes('blog_purchase_missing') && c.amount === 17400);
  }

  /* ── ③ 서버 배선(소스 고정) ──────────────────────────────────────── */
  console.log('\n③ 서버 배선');
  const bd = NO_COMMENT(fs.readFileSync(SRC('services/blogDelivery.service.js'), 'utf8'));
  const tb = fs.readFileSync(SRC('services/trackB.service.js'), 'utf8');
  const routes = fs.readFileSync(SRC('routes/trackB.routes.js'), 'utf8');
  t('★ 일시 검사 단일 출처 resolveStaffPostedAt: 수동 제출 트랜잭션과 직원 토큰 제출이 같은 함수를 부른다',
    (tb.match(/resolveStaffPostedAt\(/g) || []).length === 1 && /resolveStaffPostedAt\(client,/.test(tb) && /blogDelivery\.resolveStaffPostedAt/.test(fs.readFileSync(SRC('routes/submit.routes.js'), 'utf8')));
  t('★★ 수동 제출: 일시 검사가 첫 쓰기(UPDATE campaign_participants SET is_submitted)보다 앞이다(쓰기 전 거절)', tb.indexOf('resolveStaffPostedAt(client,') > 0 && tb.indexOf('resolveStaffPostedAt(client,') < tb.indexOf('SET is_submitted=TRUE'));
  t('★ 일시 검사는 사전 확인(preflight) 반환 뒤 · 실제 제출에서만(사전 확인은 쓰기 0 · 안내만)', tb.indexOf("if (preflight) {\n      return { ok: true, preflight: true") > 0 && tb.indexOf("if (preflight) {\n      return { ok: true, preflight: true") < tb.indexOf('resolveStaffPostedAt(client,'));
  t('★ 사전 확인이 직원 화면 재료(blogPostedRequired · 구간표 · 구매 날짜)를 준다', /async function staffPostingContext/.test(bd) && /blogPostedRequired: true/.test(bd) && /blogPurchaseYmd/.test(bd));
  t('★ 거절 코드 4종(필수·형식·미래·구매 전)이 서버에 있고 한국어 문장을 동봉한다', ['blog_posted_at_required', 'blog_posted_at_invalid', 'blog_posted_at_future', 'blog_posted_at_before_purchase'].every(c => bd.includes(c)) && /STAFF_MSG/.test(bd));
  t('★ 라우트가 postedAt 을 서비스로 넘긴다(문자열일 때만 — 옛 화면은 안 보낸다 = 종전)', /const \{ sheetId, tabName, rowId, fileIds, postUrl, postedAt \} = req\.body/.test(routes) && /\.\.\.\(typeof postedAt === 'string' \? \{ postedAt \} : \{\}\)/.test(routes));
  t('★ 서비스가 postedAt 을 트랜잭션 함수로 넘긴다', /postedAt: typeof input\.postedAt === 'string' \? input\.postedAt : ''/.test(tb));
  const lay = routes.slice(routes.indexOf("router.post('/workdesk/blog-post-time'"), routes.indexOf("router.post('/workdesk/blog-post-time'") + 220);
  t('★★ 일시 읽기 라우트는 로그인 + 내부 직원만(광고주·리뷰어 차단) · 서비스 한 줄', /authMiddleware, internalMiddleware/.test(lay) && /readPostTime/.test(routes.slice(routes.indexOf("router.post('/workdesk/blog-post-time'"), routes.indexOf("router.post('/workdesk/blog-post-time'") + 700)));
  t('★ 직원 토큰 제출(/api/submit/review): 직원 호출이면 쓰기 전에 일시를 거르고 stamp 에 실제 일시를 넘긴다', /postedAt: _staffPostedAt/.test(fs.readFileSync(SRC('routes/submit.routes.js'), 'utf8')));

  /* ── ④ 직원 화면(vm) ─────────────────────────────────────────────── */
  console.log('\n④ 직원 화면');
  {
    const WD = fs.readFileSync(path.join(FRONT, 'workdesk.html'), 'utf8');
    const from = WD.indexOf('const _MR_POSTED_REQUIRED'), to = WD.indexOf('function _manualReviewErr(code, fallback)');
    t('화면 구역을 찾았다', from > 0 && to > from);
    const rendered = [];
    const calls = [];
    const sb = { console, _MR_ERR: { blog_posted_at_required: '필수 문장', post_url_invalid: '주소 틀림' }, _manualReviewRender: () => rendered.push(1), _manualReviewState: null,
      _mrIsPostUrl: v => /^https?:\/\/[^\s]+\.[a-z]+/i.test(String(v || '').trim()),
      api: async (url, opt) => { calls.push([url, opt && opt.body]); return sb._reply; }, _reply: null };
    vm.createContext(sb);
    vm.runInContext(WD.slice(from, to), sb);
    const mk = (pre, over = {}) => { sb._manualReviewState = { pre, postUrl: '', postedAt: '', postedNote: '', reading: false, saving: false, err: '', ...over }; return sb._manualReviewState; };
    let st = mk({ ok: true, blog: true, blogPostedRequired: true });
    t('★★★ 구간표 있는 줄 + 일시 없음 = 제출을 이유와 함께 멈춘다(요청 0)', vm.runInContext('_manualReviewPostedOk()', sb) === false && /필수 문장/.test(st.err) && calls.length === 0);
    st = mk({ ok: true, blog: true, blogPostedRequired: true }, { postedAt: '2026-12-26T14:30' });
    t('일시를 넣으면 통과', vm.runInContext('_manualReviewPostedOk()', sb) === true);
    st = mk({ ok: true, blog: true, blogPostedRequired: false });
    t('구간표 없는 블로그 줄은 일시 없이도 통과(선택)', vm.runInContext('_manualReviewPostedOk()', sb) === true);
    st = mk({ ok: true, blog: false });
    t('블로그가 아닌 줄은 건드리지 않는다', vm.runInContext('_manualReviewPostedOk()', sb) === true);
    // 일시 읽기
    st = mk({ ok: true, blog: true, blogPostedRequired: true }, { postUrl: '' });
    await vm.runInContext('_manualReviewReadTime()', sb);
    t('주소가 비면 읽지 않고 안내(요청 0)', calls.length === 0 && /주소/.test(st.err));
    st = mk({ ok: true, blog: true, blogPostedRequired: true }, { postUrl: 'https://blog.naver.com/abcde/123456789012' });
    sb._reply = { ok: true, postedAt: '2026-12-26T05:30:00.000Z', postedAtInput: '2026-12-26T14:30', approx: false, raw: '2026. 12. 26. 14:30' };
    await vm.runInContext('_manualReviewReadTime()', sb);
    t('★★ 읽기 성공: 일시 칸이 채워지고 「읽은 등록 일시」 안내가 붙는다(요청 1건 · 주소만 보낸다)', st.postedAt === '2026-12-26T14:30' && /2026. 12. 26. 14:30/.test(st.postedNote) && calls.length === 1 && calls[0][0] === '/api/trackb/workdesk/blog-post-time' && J(JSON.parse(calls[0][1])) === J({ postUrl: 'https://blog.naver.com/abcde/123456789012' }) && st.reading === false);
    st = mk({ ok: true, blog: true, blogPostedRequired: true }, { postUrl: 'https://blog.naver.com/abcde/123456789012' });
    sb._reply = { ok: false, reason: 'http_404', error: '게시물에서 등록 일시를 읽지 못했어요… 직접 입력해 주세요.' };
    await vm.runInContext('_manualReviewReadTime()', sb);
    t('★★★ 읽기 실패: 사유를 말하고 일시 칸은 비어 있어도 직접 입력할 수 있다(막다른 길 없음)', st.postedAt === '' && /직접 입력/.test(st.postedNote) && st.reading === false);
    st = mk({ ok: true, blog: true, blogPostedRequired: true }, { postUrl: 'https://blog.naver.com/abcde/123456789012', postedAt: '2026-12-25T09:00' });
    sb._reply = { ok: false, error: '실패' };
    await vm.runInContext('_manualReviewReadTime()', sb);
    t('읽기가 실패해도 직원이 이미 적은 일시는 지우지 않는다', st.postedAt === '2026-12-25T09:00');
    sb.api = async () => { throw new Error('네트워크'); };
    st = mk({ ok: true, blog: true, blogPostedRequired: true }, { postUrl: 'https://blog.naver.com/abcde/123456789012' });
    await vm.runInContext('_manualReviewReadTime()', sb);
    t('요청이 던져도 읽는 중 상태가 풀리고 직접 입력 안내가 남는다', st.reading === false && /직접 입력/.test(st.postedNote));
    t('구매 날짜 표기 도우미(_mrKoYmd)', vm.runInContext("_mrKoYmd('2026-12-24')", sb) === '12월 24일(목)' && vm.runInContext("_mrKoYmd('x')", sb) === '');
    // 마크업·전송
    t('★ 일시 입력칸(datetime-local) + [일시 읽기] 버튼이 블로그 줄에만 그려진다', /id="wrpAt" type="datetime-local"/.test(WD) && /onclick="_manualReviewReadTime\(\)"/.test(WD) && /pre&&pre\.ok&&pre\.blog&&!blocked\)\?`<div class="wrp-url wrp-at">/.test(WD));
    t('★ 제출 두 길(붙여넣기·기존 캡처) 모두 등록 일시 검사를 먼저 통과해야 한다', (WD.match(/if\(!_manualReviewPostedOk\(\)\)return;/g) || []).length === 2);
    t('★ 제출 본문: 블로그 줄 + 값 있을 때만 postedAt 을 싣는다(옛 서버·구간표 없는 줄 호환)', /\.\.\.\(_mrAt\?\{postedAt:_mrAt\}:\{\}\)/.test(WD));
    t('★ 서버가 준 거절 문장(message)을 그대로 보인다', /throw new Error\(\(saved&&saved\.message\)\|\|_manualReviewErr/.test(WD));
    t('사전 확인 상태에서 옛 칸(blogNoBonus) 안내가 없다 · 「받았어요」 문구가 없다', !/blogNoBonus|_MR_BLOG_NO_BONUS/.test(WD) && !/받았어요/.test(NO_COMMENT(WD.slice(WD.indexOf('function _mrIsPostUrl'), WD.indexOf('function _manualReviewErr')))));
  }

  /* ── ⑤ 네이버 게시물 읽기 ────────────────────────────────────────── */
  console.log('\n⑤ 네이버 게시물 읽기');
  {
    const nb = require('../src/utils/naverBlogPost');
    const R = (u) => nb.parsePostRef(u);
    t('blog.naver.com/<아이디>/<글번호> · m.blog · PostView.naver?blogId&logNo · 스킴 없는 주소를 읽을 주소 하나로 정규화',
      R('https://blog.naver.com/sptk0916/224290418006').readUrl === 'https://blog.naver.com/PostView.naver?blogId=sptk0916&logNo=224290418006'
      && R('https://m.blog.naver.com/sisi245/224462397238').blogId === 'sisi245'
      && R('https://blog.naver.com/PostView.naver?blogId=rujin200&logNo=224487128715').logNo === '224487128715'
      && R('blog.naver.com/rujin200/224487128715?fromRss=true').readUrl.endsWith('logNo=224487128715'));
    t('★ 읽는 주소는 항상 PostView.naver 하나(robots 허용 경로) — /post/·/PostList 를 만들지 않는다', /\/PostView\.naver\?/.test(R('https://blog.naver.com/abcde/123456').readUrl) && !/\/post\/|PostList/i.test(fs.readFileSync(SRC('utils/naverBlogPost.js'), 'utf8').replace(/^\s*\*.*$/gm, '').replace(/\/\/.*$/gm, '')));
    t('★ 못 읽는 주소(naver.me 단축·비네이버·글번호 없음·PostList·이상한 글번호) = null(직접 입력으로)', ['https://naver.me/abc123', 'https://tistory.com/x/1', 'https://blog.naver.com/sptk0916', 'https://blog.naver.com/PostList.naver?blogId=abc&logNo=12', 'https://blog.naver.com/abcde/12', 'https://evil.com/blog.naver.com/abcde/123456', 'javascript:alert(1)', '', null, 5].every(u => R(u) === null));
    const FIX = fs.readFileSync(path.join(__dirname, 'fixtures', 'naverPostViewHeader.html'), 'utf8');
    const p = nb.parsePublishedAt(FIX, new Date('2026-12-22T00:00:00Z'));
    t('★★ 실제 공개 글 머리(2026-12-22 읽기 확인)에서 등록 일시를 읽는다: 「2026. 5. 19. 17:27」 = 2026-05-19 17:27 KST', p && p.approx === false && p.date.toISOString() === '2026-05-19T08:27:00.000Z' && nb.toKstInputValue(p.date) === '2026-05-19T17:27', p);
    const NOW = new Date('2026-12-22T10:00:00Z');
    const H = x => `<span class="se_publishDate pcol2">${x}</span>`;
    t('상대 표기: 「3시간 전」 · 「20분 전」 · 「방금 전」 = 현재 − 값(approx:true — 직원이 확인한다)', nb.parsePublishedAt(H('3시간 전'), NOW).date.toISOString() === '2026-12-22T07:00:00.000Z' && nb.parsePublishedAt(H('20분 전'), NOW).date.toISOString() === '2026-12-22T09:40:00.000Z' && nb.parsePublishedAt(H('방금 전'), NOW).approx === true);
    t('★ 읽을 수 없는 표기·칸 없음·달력에 없는 날 = null(지어내지 않는다)', [H('어제'), H('2026. 2. 30. 10:00'), '<span>2026. 5. 19. 17:27</span>', '', null, H('99999시간 전')].every(h => nb.parsePublishedAt(h, NOW) === null));
    t('본문 글에 같은 모양의 날짜가 있어도 머리의 se_publishDate 칸만 읽는다', nb.parsePublishedAt('<p>2026. 1. 1. 00:00</p>' + H('2026. 5. 19. 17:27'), NOW).date.toISOString() === '2026-05-19T08:27:00.000Z');
    const K = nb.parseKstDateTime;
    t('직원 입력 일시: 「2026-12-26T14:30」·「2026-12-26 14:30」은 한국 시각 · Z/오프셋 ISO 는 그대로 · 달력에 없는 값·글자는 null', K('2026-12-26T14:30').toISOString() === '2026-12-26T05:30:00.000Z' && K('2026-12-26 14:30').toISOString() === '2026-12-26T05:30:00.000Z' && K('2026-12-26T05:30:00Z').toISOString() === '2026-12-26T05:30:00.000Z' && K('2026-02-30T10:00') === null && K('엉터리') === null && K(5) === null);

    const svc = require('../src/services/blogPostTime.service');
    const okFetch = (log, html, status = 200) => async (url, opt) => { log.push([url, opt]); return { status, body: null, text: async () => html }; };
    svc.__resetForTest();
    let log = [];
    let r = await svc.readPostTime('https://blog.naver.com/sptk0916/224290418006', { by: 'u1', now: NOW, fetchImpl: okFetch(log, FIX) });
    t('★★ 가짜 게시물 응답으로 읽기 성공: GET 한 건 · 주소 = PostView.naver · redirect 따라가지 않음 · 쿠키·로그인 없음 · 시간 제한 신호', r.ok === true && r.postedAtInput === '2026-05-19T17:27' && log.length === 1 && log[0][0] === 'https://blog.naver.com/PostView.naver?blogId=sptk0916&logNo=224290418006' && log[0][1].method === 'GET' && log[0][1].redirect === 'manual' && !!log[0][1].signal && !/cookie|authorization/i.test(J(log[0][1].headers)), r);
    r = await svc.readPostTime('https://blog.naver.com/sptk0916/224290418006', { by: 'u1', now: NOW, fetchImpl: okFetch(log, FIX) });
    t('★ 같은 주소 60초 안 재요청은 캐시로 답한다(네이버 요청 늘지 않음)', r.ok === true && log.length === 1);
    r = await svc.readPostTime('https://blog.naver.com/sptk0916/224290418007', { by: 'u1', now: NOW, fetchImpl: okFetch(log, '<html>없음</html>') });
    t('★ 등록 일시 칸이 없는 페이지 = 읽지 못함 + 직접 입력 안내(reason not_found_in_page)', r.ok === false && r.reason === 'not_found_in_page' && /직접 입력/.test(r.error));
    r = await svc.readPostTime('https://blog.naver.com/sptk0916/224290418008', { by: 'u1', now: NOW, fetchImpl: okFetch(log, '', 404) });
    t('★ 비공개·삭제(404)·차단(403)·리다이렉트(302) = 읽지 못함 + 직접 입력 안내(막다른 길 없음)', r.ok === false && r.reason === 'http_404' && /직접 입력/.test(r.error));
    r = await svc.readPostTime('https://naver.me/abc123', { by: 'u1', fetchImpl: okFetch(log, FIX) });
    t('naver.me 단축 주소 = 네이버에 요청하지 않고 직접 입력 안내(bad_url)', r.ok === false && r.reason === 'bad_url' && log.length === 3);
    svc.__resetForTest();
    r = await svc.readPostTime('https://blog.naver.com/sptk0916/224290418009', { by: 'u2', now: NOW, fetchImpl: async () => { const e = new Error('abort'); e.name = 'AbortError'; throw e; } });
    t('★ 시간 초과/연결 오류 = 읽지 못함(timeout) + 직접 입력 안내 · 던지지 않는다', r.ok === false && r.reason === 'timeout' && /직접 입력/.test(r.error));
    svc.__resetForTest();
    let n = 0; const burst = [];
    for (let i = 0; i < 14; i++) burst.push(await svc.readPostTime('https://blog.naver.com/sptk0916/22429041' + (1000 + i), { by: 'u3', now: NOW, fetchImpl: async () => { n++; return { status: 404, body: null, text: async () => '' }; } }));
    t('★ 남용 방지: 같은 사람 분당 12건 상한(13번째부터 네이버에 요청하지 않고 rate_limited)', n === 12 && burst[12].reason === 'rate_limited' && burst[13].reason === 'rate_limited', { n });
    const svcSrc = fs.readFileSync(SRC('services/blogPostTime.service.js'), 'utf8');
    t('시간 제한 6초 · 본문 1.5MB 상한 · 동시 4건 상한 상수가 있다', svc.TIMEOUT_MS === 6000 && svc.MAX_BYTES === 1500000 && /MAX_INFLIGHT = 4/.test(svcSrc));
    t('이 서비스는 자동으로 돌지 않는다(크론·setInterval 없음 — 직원이 누를 때만)', !/setInterval|cron\.schedule|setTimeout\([^)]*readPostTime/.test(svcSrc) && !/blogPostTime/.test(fs.readFileSync(SRC('jobs/cron.js'), 'utf8')));
  }

  /* ── ⑥ 옛 표지 흔적 ─────────────────────────────────────────────── */
  console.log('\n⑥ 옛 표지 흔적 없음');
  {
    const files = ['services/payment.service.js', 'services/blogDelivery.service.js', 'services/trackB.service.js', 'routes/submit.routes.js', 'routes/trackB.routes.js'];
    const code = files.map(f => NO_COMMENT(fs.readFileSync(SRC(f), 'utf8'))).join('\n') + NO_COMMENT(fs.readFileSync(path.join(FRONT, 'workdesk.html'), 'utf8'));
    t('★ blogStaffPosted · blogNoBonus · staffPosted · staffPostingNote · 「대행 제출 · 추가금 없음」 가 코드에 없다', !/blogStaffPosted|blogNoBonus|\bstaffPosted\b|staffPostingNote|대행 제출 · 추가금 없음/.test(code));
  }
  const mig249 = fs.readFileSync(path.join(SERVER, 'migrations', '249_blog_posted_by_staff.sql'), 'utf8');
  t('★ 칸 blog_posted_by_staff(249)는 지우지 않는다 — 기록용으로 남는다(데이터 보존)', /ADD COLUMN IF NOT EXISTS blog_posted_by_staff BOOLEAN/.test(mig249) && /\['order_submissions', 'blog_posted_by_staff'\]/.test(fs.readFileSync(path.join(SERVER, 'index.js'), 'utf8')));
  console.log(`\n✅ blogStaffPostedAt — 통과 ${pass}`);
})().catch(e => { console.error('\n❌', e && e.stack || e); process.exit(1); });
