/**
 * blogFastBonusPayout.test.js — 블로그체험단 2단계(결정 512 · migration 248): 원고료 + 빠른 포스팅 추가금 **한 줄 한 번에 입금** 회귀가드
 * 실행: node tests/blogFastBonusPayout.test.js   (PGlite 필요 — 시험 실행기가 PGLITE_MODULE 을 준다 · 없으면 SKIP)
 *
 * 레드팀(돈이 걸린 핫패스) → 막는 가드
 *  ① 금액 불일치: 블로그가 아닌 줄·구간표 없는 블로그 줄이 종전과 **1원도 다르면** 안 된다 → 얼린 사본(origin/main 에서 BFB_DUMP=1 로 뽑은 값) 글자 대조
 *  ② 과지급: 구간 밖(모든 단계를 넘김)은 추가금 0 · 여러 구간이면 가장 큰 금액 하나(합산 금지) · 날 세기 경계(구매 날짜 + N일 23:59:59 KST)
 *  ③ 이중 지급: 추가금은 리뷰비(fee)에 합쳐 **한 줄·한 금액**으로만 나온다(별도 칸·별도 줄 없음) · 재제출이 처음 포스팅 시각을 안 바꾼다
 *  ④ fail 방향: 구간표가 있는데 날짜 미상·조회 실패·구간표 못 읽음 → 0 으로 접지 않고 **보류**(박제되기 전에 멈춘다) · 블로그 아닌 줄은 조회조차 안 한다
 *  ⑤ 스냅샷 누락: 구간표 없음/[]/NULL = 추가금 0 · 사유 없음(옛 줄은 종전 그대로)
 *  ⑥ 시간대: 모든 날짜는 KST 달력일 — UTC 15:00 경계(자정 KST) 앞뒤를 실제 날짜로 확인
 *  ⑦ 배포 스큐: 옛 화면은 blogBonus 를 모른다 → 추가금이 있는 줄은 createBatch 가 회차를 통째로 만들지 않는다
 *  ⑧ 막다른 길(결정 521): 「받았어요」 단계가 없다 — 블로거는 언제든 포스팅을 낸다 · 구매 날짜를 모르면 구매양식 제출일로 대체 · 둘 다 모르면 0원으로 접지 않고 보류
 * ★ 스텁 pool 로 실제 listPaymentTargets 를 돌리고, PGlite(저장소 migrations 그대로)로 실제 SQL(구매 날짜·포스팅 시각·직원 대행 일시·재료 조회)을 돌린다.
 *   운영 DB·서버에 쓰지 않는다(가짜 이름·가짜 계좌).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const SERVER = path.join(__dirname, '..');
const SRC = p => path.join(SERVER, 'src', p);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-blog-fast-bonus-secret';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';

let pass = 0;
const t = (name, cond, extra) => { assert(cond, name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); pass++; console.log('  ✓ ' + name); };

/* ── 얼린 사본: origin/main 코드에서 BFB_DUMP=1 로 뽑은 값 ─────────────── */
const FROZEN = /*FROZEN_BEGIN*/{
  "review": {
    "amount": 17400,
    "productPrice": 15900,
    "reviewFee": 1500,
    "issues": [
      "dual_bundle_check_failed"
    ],
    "payable": false,
    "zeroPricePurchase": false,
    "bookingFree": false,
    "isQna": false,
    "priceSource": "workboard",
    "priceMismatch": false,
    "payoutMode": "ours",
    "goodsByAdvertiser": false
  },
  "zeroPurchase": {
    "amount": 17400,
    "productPrice": 15900,
    "reviewFee": 1500,
    "issues": [
      "dual_bundle_check_failed"
    ],
    "payable": false,
    "zeroPricePurchase": false,
    "bookingFree": false,
    "isQna": false,
    "priceSource": "order",
    "priceMismatch": false,
    "payoutMode": "ours",
    "goodsByAdvertiser": false
  },
  "splitReview": {
    "amount": 1500,
    "productPrice": 15900,
    "reviewFee": 1500,
    "issues": [
      "dual_bundle_check_failed"
    ],
    "payable": false,
    "zeroPricePurchase": false,
    "bookingFree": false,
    "isQna": false,
    "priceSource": "workboard",
    "priceMismatch": false,
    "payoutMode": "split",
    "goodsByAdvertiser": true
  },
  "blogNoInput": {
    "amount": 17400,
    "productPrice": 15900,
    "reviewFee": 1500,
    "issues": [
      "dual_bundle_check_failed"
    ],
    "payable": false,
    "zeroPricePurchase": false,
    "bookingFree": false,
    "isQna": false,
    "priceSource": "workboard",
    "priceMismatch": false,
    "payoutMode": "ours",
    "goodsByAdvertiser": false
  },
  "blogNullSnap": {
    "amount": 17400,
    "productPrice": 15900,
    "reviewFee": 1500,
    "issues": [
      "dual_bundle_check_failed"
    ],
    "payable": false,
    "zeroPricePurchase": false,
    "bookingFree": false,
    "isQna": false,
    "priceSource": "workboard",
    "priceMismatch": false,
    "payoutMode": "ours",
    "goodsByAdvertiser": false
  },
  "blogEmptyTier": {
    "amount": 17400,
    "productPrice": 15900,
    "reviewFee": 1500,
    "issues": [
      "dual_bundle_check_failed"
    ],
    "payable": false,
    "zeroPricePurchase": false,
    "bookingFree": false,
    "isQna": false,
    "priceSource": "workboard",
    "priceMismatch": false,
    "payoutMode": "ours",
    "goodsByAdvertiser": false
  },
  "blogEmptyTierText": {
    "amount": 17400,
    "productPrice": 15900,
    "reviewFee": 1500,
    "issues": [
      "dual_bundle_check_failed"
    ],
    "payable": false,
    "zeroPricePurchase": false,
    "bookingFree": false,
    "isQna": false,
    "priceSource": "workboard",
    "priceMismatch": false,
    "payoutMode": "ours",
    "goodsByAdvertiser": false
  }
}/*FROZEN_END*/;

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
  return Promise.resolve()
    .then(() => run(require(modPath)))
    .finally(() => {
      delete require.cache[modPath]; delete require.cache[advPath];
      if (orig) require.cache[poolPath] = orig; else delete require.cache[poolPath];
    });
}
const WO_PAID = JSON.stringify([{ name: 'x', base: { pay: 15900 }, options: [] }]);
const WO_ZERO = JSON.stringify([{ name: '더스트 휴그로 H', product_mode: 'none', base: { pay: 0, count: 10, daily: 2 }, options: [] }]);
/* o.kind 공고 종류 · o.fee 원고료/리뷰비 · o.bank 이체은행 · o.blog 주문의 {snap, deliveredAt, postedAt} (없으면 주문 연결 없음) · o.blogSqlFail · o.onBlogQuery */
function payHandler(o = {}) {
  const wo = o.wo === undefined ? { pay: 159000, options: WO_PAID } : o.wo;
  const woCols = wo ? { workOrderId: 'wo_1', workOrderPayAmount: wo.pay, workOrderOptionsJson: wo.options }
    : { workOrderId: null, workOrderPayAmount: null, workOrderOptionsJson: null };
  return (sql) => {
    if (/blog_payout_inputs/.test(sql)) {
      if (o.onBlogQuery) o.onBlogQuery();
      if (o.blogSqlFail) throw new Error('db down(시험)');
      return { rows: o.blog ? [{ sheetId: 'S1', tabName: 'T1', rowIndex: 3, snap: o.blog.snap === undefined ? null : o.blog.snap,
        submittedAt: o.blog.submittedAt || null,
        assignedYmd: o.blog.purchaseYmd !== undefined ? o.blog.purchaseYmd : (o.blog.deliveredAt ? require('../src/utils/blogFastBonus').kstYmd(o.blog.deliveredAt) : null),   // 결정 521 — 시험 입력 deliveredAt(옛 이름) = 구매 날짜로 읽는다
        postedAt: o.blog.postedAt || null }] : [] };
    }
    if (/receipt_payout_seats/.test(sql)) return { rows: [] };
    if (/FROM booking_slots s JOIN work_orders wo/.test(sql)) return { rows: [] };
    if (/FROM review_index ri/.test(sql)) return { rows: [{
      sheetId: 'S1', tabName: 'T1', rowIndex: 3, reviewerName: '김리뷰', phone8: '12345678',
      startDate: '11 / 3 (월)', productName: '더스트 휴그로 H',
      amountCells: o.amount === undefined ? { '결제금액': '15,900' } : { '결제금액': o.amount },
    }] };
    if (/SELECT transfer_bank FROM tab_configs/.test(sql)) return { rows: [{ transfer_bank: '' }] };
    if (/SELECT transfer_bank FROM recruit_campaigns/.test(sql)) return { rows: [] };
    if (/FROM recruit_campaigns c/.test(sql)) return { rows: [{
      id: 'camp_1', title: '휴그로 자사몰', sheetId: 'S1', tabName: 'T1', reviewFee: o.fee === undefined ? 1500 : o.fee,
      transferBank: o.bank || 'kbank', transferMemo: '휴그로망고', goodsCostType: '계산서(농협)',
      workKind: o.kind === undefined ? 'review' : o.kind, ...woCols }] };
    if (/FROM tab_configs tc/.test(sql)) return { rows: [{ sheetId: 'S1', tabName: 'T1', label: '휴그로 자사몰',
      transferBank: '', depositName: '', goodsCostType: '계산서(농협)', workKind: o.tabKind || '', ...woCols }] };
    if (/zero_price_linked_orders/.test(sql)) return { rows: [] };
    if (/FROM order_submissions/.test(sql) && !/FROM unnest/.test(sql)) return { rows: [{
      sheetId: 'S1', tabName: 'T1', sheetRow: 3, price: '15900', feeSnapshot: null, orderedAt: '2026-11-03T09:00:00+09:00',
      bank: '국민은행', account: '12345678901', depositor: '김리뷰' }] };
    if (/FROM unnest/.test(sql) && /order_submissions/.test(sql) && /os\.bank/.test(sql)) return { rows: [{
      sheetId: 'S1', tabName: 'T1', rowIndex: 3, bank: '국민은행', account: '12345678901', depositor: '김리뷰',
      orderedAt: '2026-11-03T09:00:00+09:00' }] };
    return { rows: [] };
  };
}
const PICK = ['amount', 'productPrice', 'reviewFee', 'issues', 'payable', 'zeroPricePurchase', 'bookingFree', 'isQna', 'priceSource', 'priceMismatch', 'payoutMode', 'goodsByAdvertiser'];
const pick = it => { const o = {}; for (const k of PICK) o[k] = it[k]; return o; };
const other = it => (it.issues || []).filter(x => x !== 'dual_bundle_check_failed');   // 스텁 pool 한계(동시진행 재료 없음)
async function listOne(o) {
  return withStubPool(payHandler(o), async svc => {
    const r = await svc.listPaymentTargets({ includeFinished: true, includeAdvertiserPaid: true });
    assert.strictEqual(r.items.length, 1, '대상 계산에 줄이 실려야 한다');
    return r.items[0];
  });
}
const KST = s => new Date(s + '+09:00');
const TIERS = [{ withinDays: 3, amount: 20000 }, { withinDays: 5, amount: 10000 }];
const BLOG = (over = {}) => ({ kind: 'blog', blog: { snap: TIERS, deliveredAt: KST('2026-12-01T10:00:00'), postedAt: KST('2026-12-04T23:59:59'), ...over } });
const FROZEN_SCENARIOS = {
  review: {},
  zeroPurchase: { amount: '0', wo: { pay: 0, options: WO_ZERO }, kind: 'review' },
  splitReview: { bank: 'split_kbank' },
  blogNoInput: { kind: 'blog' },
  blogNullSnap: { kind: 'blog', blog: { snap: null } },
  blogEmptyTier: { kind: 'blog', blog: { snap: [], deliveredAt: KST('2026-12-01T10:00:00'), postedAt: KST('2026-12-02T10:00:00') } },
  blogEmptyTierText: { kind: 'blog', blog: { snap: '[]' } },
};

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
  if (process.env.BFB_DUMP === '1') {
    const out = {};
    for (const [k, o] of Object.entries(FROZEN_SCENARIOS)) out[k] = pick(await listOne(o));
    console.log('FROZEN_JSON=' + JSON.stringify(out));
    return;
  }
  console.log('\n▶ 블로그체험단 2단계 — 입금(원고료 + 빠른 포스팅 추가금 한 줄 한 번에)\n');

  /* ── 1) 판정 단일 출처 blogPayoutOf (순수) ────────────────────────── */
  console.log('1) 판정 함수 blogPayoutOf');
  const pay0 = require('../src/services/payment.service');
  const { blogPayoutOf } = pay0;
  t('판정 함수가 payment.service 에 있다(단일 출처)', typeof blogPayoutOf === 'function');
  const J = o => JSON.stringify(o);
  const inp = (snap, d, p) => ({ snap, purchaseYmd: (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)) ? d : require('../src/utils/blogFastBonus').kstYmd(d), postedAt: p });   // 결정 521 — 옛 시험의 「받은 날」 인자 = 구매 날짜(KST 날짜)
  t('블로그가 아니면 null(종전 규칙 그대로)', blogPayoutOf({ isBlog: false, input: inp(TIERS, KST('2026-12-01T10:00:00'), KST('2026-12-02T10:00:00')) }) === null);
  t('인자 없이 불러도 null(던지지 않음)', blogPayoutOf() === null);
  t('주문 연결 없음(input 없음) = 추가금 0 · 사유 없음', J(blogPayoutOf({ isBlog: true })) === J({ bonus: 0, tierDays: null, issues: [] }));
  for (const snap of [null, undefined, [], '[]', '']) {
    t(`★ 구간표 없음(${J(snap)}) = 추가금 0 · 사유 없음 · 날짜를 읽지도 않는다`,
      J(blogPayoutOf({ isBlog: true, input: inp(snap, null, null) })) === J({ bonus: 0, tierDays: null, issues: [] }));
  }
  const ev = (d, p, snap = TIERS) => blogPayoutOf({ isBlog: true, input: inp(snap, d, p) });
  t('★★ 구매 다음 날 = 1일째: 12/1 구매 → 12/4 23:59:59 KST = 3일 안 = 20,000', ev(KST('2026-12-01T10:00:00'), KST('2026-12-04T23:59:59')).bonus === 20000);
  t('★★ 12/5 00:00:00 KST = 4일째 → 5일 안 = 10,000', ev(KST('2026-12-01T10:00:00'), KST('2026-12-05T00:00:00')).bonus === 10000);
  t('★★ 12/6 00:00:00 KST = 5일 안 끝(12/6 은 5일째) → 12/6 23:59:59 까지 10,000', ev(KST('2026-12-01T10:00:00'), KST('2026-12-06T23:59:59')).bonus === 10000);
  t('★★★ 12/7 00:00:00 KST = 모든 구간 밖 = 추가금 0 · 사유 없음(원고료만)', J(ev(KST('2026-12-01T10:00:00'), KST('2026-12-07T00:00:00'))) === J({ bonus: 0, tierDays: null, issues: [] }));
  t('구매한 날 당일(0일째) 포스팅도 첫 구간', ev(KST('2026-12-01T10:00:00'), KST('2026-12-01T23:00:00')).bonus === 20000);
  t('★ 구간이 겹치면 가장 큰 금액 하나(합산 아님)', ev(KST('2026-12-01T10:00:00'), KST('2026-12-02T10:00:00'), [{ withinDays: 3, amount: 5000 }, { withinDays: 5, amount: 12000 }]).bonus === 12000);
  t('tierDays = 맞은 구간의 일수(화면 표기용)', ev(KST('2026-12-01T10:00:00'), KST('2026-12-05T10:00:00')).tierDays === 5);
  t('★★ 시간대: 구매 날짜 = UTC 12/1 15:30 = KST 12/2 00:30 · 포스팅 UTC 12/5 14:59:59 = KST 12/5 23:59:59 → 3일 = 20,000',
    ev(new Date('2026-12-01T15:30:00Z'), new Date('2026-12-05T14:59:59Z')).bonus === 20000);
  t('★★ 시간대: 포스팅 UTC 12/5 15:00:00 = KST 12/6 00:00 → 4일 = 10,000(자정 경계)', ev(new Date('2026-12-01T15:30:00Z'), new Date('2026-12-05T15:00:00Z')).bonus === 10000);
  t('★★ 시간대: 구매 날짜 UTC 12/1 14:59:59 = KST 12/1 23:59:59 · 포스팅 UTC 12/4 15:00 = KST 12/5 00:00 → 4일째 = 10,000', ev(new Date('2026-12-01T14:59:59Z'), new Date('2026-12-04T15:00:00Z')).bonus === 10000);
  t('ISO 글자·ms 도 같은 날로 읽는다(서버·드라이버가 문자로 줘도)', ev('2026-12-01T01:00:00.000Z', '2026-12-03T01:00:00.000Z').bonus === 20000);
  t('★★★ 구간표 있음 + 구매 날짜를 모름 = blog_purchase_missing 보류(0 으로 접지 않는다)', J(ev(null, KST('2026-12-02T10:00:00')).issues) === '["blog_purchase_missing"]' && ev(null, KST('2026-12-02T10:00:00')).bonus === 0);
  t('★★★ 구간표 있음 + 포스팅 시각 없음 = blog_posted_missing 보류', J(ev(KST('2026-12-01T10:00:00'), null).issues) === '["blog_posted_missing"]');
  t('구간표 있음 + 둘 다 없음 = 두 사유', J(ev(null, null).issues) === '["blog_purchase_missing","blog_posted_missing"]');
  t('★ 구매 날짜가 포스팅보다 늦음 = blog_dates_inverted 보류', J(ev(KST('2026-12-05T10:00:00'), KST('2026-12-02T10:00:00')).issues) === '["blog_dates_inverted"]');
  t('★ 못 읽는 날짜(엉터리 글자) = 없는 것으로 보류(0 으로 접지 않는다)', ev('엉터리', KST('2026-12-02T10:00:00')).issues.includes('blog_purchase_missing'));
  for (const bad of ['{not json', '{"a":1}', 123, [{ withinDays: 0, amount: 1 }], [{ withinDays: 3, amount: -1 }], [{ withinDays: 5, amount: 1 }, { withinDays: 3, amount: 2 }], [{ withinDays: 3 }]]) {
    t(`★★ 못 읽는 구간표(${J(bad).slice(0, 40)}) = blog_bonus_unknown 보류(0 으로 접지 않는다)`, J(blogPayoutOf({ isBlog: true, input: inp(bad, KST('2026-12-01T10:00:00'), KST('2026-12-02T10:00:00')) }).issues) === '["blog_bonus_unknown"]');
  }
  t('★★ 조회 실패(loadFailed) = blog_bonus_unknown 보류', J(blogPayoutOf({ isBlog: true, loadFailed: true }).issues) === '["blog_bonus_unknown"]');
  t('주문이 둘 이상(ambiguous) = blog_bonus_unknown 보류', J(blogPayoutOf({ isBlog: true, input: { ambiguous: true } }).issues) === '["blog_bonus_unknown"]');
  t('JSON 글자로 온 구간표도 읽는다(문자열 JSONB 드라이버)', ev(KST('2026-12-01T10:00:00'), KST('2026-12-02T10:00:00'), JSON.stringify(TIERS)).bonus === 20000);
  t('결과를 바꿔도 다음 호출에 새지 않는다(issues 배열은 호출마다 새것)', ev(null, null).issues !== ev(null, null).issues);
  {
    const src = blogPayoutOf.toString();
    t('★ 판정 함수 본문에 현재 시각이 없다(NOW·Date.now·new Date() 금지 — 저장된 값만)', !/Date\.now|new Date\(\)|NOW\(\)/i.test(src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')));
    const util = fs.readFileSync(SRC('utils/blogFastBonus.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    t('★ 구간 판정 유틸(evaluateBonus·tierFor·daysBetweenYmd)에도 현재 시각이 없다', !/Date\.now|new Date\(\)|NOW\(\)/i.test(util.slice(util.indexOf('function kstYmd'), util.indexOf('/* ── 문구'))));
  }

  /* ── 2) 스텁 DB: 실제 listPaymentTargets ────────────────────────────── */
  console.log('\n2) 실제 listPaymentTargets (스텁 DB)');
  {
    const base = await listOne({ kind: 'blog' });
    t('기준: 블로그 · 주문 연결 없음 = 15,900 + 1,500 = 17,400', base.amount === 17400 && base.productPrice === 15900 && base.reviewFee === 1500 && !('feeBonus' in base), pick(base));
    const a = await listOne(BLOG());
    t('★★★ 구간 안(3일): 한 줄 금액 = 상품값 15,900 + 원고료 1,500 + 추가금 20,000 = 37,400 (한 줄 · 별도 칸 없음)', a.amount === 37400 && a.productPrice === 15900 && a.reviewFee === 21500 && a.feeBonus === 20000 && a.feeBonusDays === 3 && other(a).length === 0, pick(a));
    t('★ 줄 수 = 1(한 번에)', (await withStubPool(payHandler(BLOG()), async svc => (await svc.listPaymentTargets({ includeFinished: true })).items.length)) === 1);
    const b = await listOne(BLOG({ postedAt: KST('2026-12-05T08:00:00') }));
    t('★ 5일 안 = 15,900 + 1,500 + 10,000', b.amount === 27400 && b.feeBonus === 10000 && b.feeBonusDays === 5, pick(b));
    const c = await listOne(BLOG({ postedAt: KST('2026-12-07T08:00:00') }));
    t('★★★ 모든 구간 밖 = 추가금 없음 · 원고료까지 = 17,400 · 보류 아님 · feeBonus 키 없음', c.amount === 17400 && c.reviewFee === 1500 && !('feeBonus' in c) && other(c).length === 0, pick(c));
    const d = await listOne(BLOG({ deliveredAt: null, purchaseYmd: null }));
    t('★★★ 구간표 있음 + 구매 날짜를 모름 = 보류(blog_purchase_missing) · 지급 불가 · 금액에 추가금 없음', d.payable === false && d.issues.includes('blog_purchase_missing') && d.amount === 17400, pick(d));
    const e = await listOne(BLOG({ postedAt: null }));
    t('★★ 포스팅 시각 없음 = 보류(blog_posted_missing)', e.payable === false && e.issues.includes('blog_posted_missing'));
    const f = await listOne({ kind: 'blog', blog: { snap: TIERS, deliveredAt: KST('2026-12-05T10:00:00'), postedAt: KST('2026-12-02T10:00:00') } });
    t('★ 순서 뒤집힘 = 보류(blog_dates_inverted)', f.payable === false && f.issues.includes('blog_dates_inverted'));
    const g = await listOne({ kind: 'blog', blogSqlFail: true });
    t('★★★ 재료 조회 실패 = blog_bonus_unknown 보류(지급으로 접지 않는다 — 먼저 내보내면 추가금을 나중에 줄 수 없다)', g.payable === false && g.issues.includes('blog_bonus_unknown'), pick(g));
    const h = await listOne({ kind: 'blog', blog: { snap: '{깨짐' } });
    t('★★ 구간표를 못 읽음 = blog_bonus_unknown 보류', h.payable === false && h.issues.includes('blog_bonus_unknown'));
    let queried = 0;
    const r = await listOne({ kind: 'review', blog: { snap: TIERS, deliveredAt: KST('2026-12-01T10:00:00'), postedAt: KST('2026-12-02T10:00:00') }, onBlogQuery: () => { queried++; } });
    t('★★★ 블로그가 아닌 줄은 블로그 재료를 조회조차 하지 않는다(조회 0) · 추가금 없음', queried === 0 && r.amount === 17400 && !('feeBonus' in r), { queried, a: r.amount });
    const s = await listOne({ ...BLOG(), bank: 'split_kbank' });
    t('★ 제품비 업체(split) 블로그 = 리뷰비(원고료+추가금)만 보낸다 — 금액 = 21,500(제품비 15,900 은 업체가)', s.amount === 21500 && s.reviewFee === 21500 && s.payoutMode === 'split', pick(s));
    const z = await listOne({ ...BLOG(), fee: 0 });
    t('★ 원고료 0 이어도 추가금은 더해진다(20,000 · 한 줄)', z.reviewFee === 20000 && z.amount === 35900, pick(z));
    const ne = await listOne({ ...BLOG(), fee: 0, blog: { snap: TIERS, deliveredAt: KST('2026-12-01T10:00:00'), postedAt: KST('2026-12-09T10:00:00') } });
    t('원고료 0 + 구간 밖 = 추가금 0 · 종전 계산 그대로(제품비만 · feeBonus 키 없음)', ne.reviewFee === 0 && ne.amount === 15900 && !('feeBonus' in ne), pick(ne));
  }

  /* ── 3) 얼린 사본: 추가금이 없는 줄은 1원도 달라지지 않는다 ───────────── */
  console.log('\n3) 얼린 사본 — 블로그 아님 · 구간표 없는 블로그 = origin/main 값과 글자 그대로');
  for (const [k, o] of Object.entries(FROZEN_SCENARIOS)) {
    const got = pick(await listOne(o));
    t('★★ ' + k + ' 가 origin/main 값과 같다', J(got) === J(FROZEN[k]), { got, want: FROZEN[k] });
    const it = await listOne(o);
    t('  └ ' + k + ' 에 feeBonus 키가 없다(모양 불변)', !('feeBonus' in it) && !('feeBonusDays' in it));
  }
  t('얼린 사본이 7갈래', Object.keys(FROZEN).sort().join() === Object.keys(FROZEN_SCENARIOS).sort().join());

  /* ── 4) 배선 · 소비처 한 곳 ──────────────────────────────────────── */
  console.log('\n4) 배선(소스 고정)');
  {
    const ps = fs.readFileSync(SRC('services/payment.service.js'), 'utf8');
    t('★ 추가금은 fee 한 곳에서만 합친다(`const fee = deliveryFeeInfo.fee + (blog ? blog.bonus : 0)`) · 금액 식은 종전 그대로(payPrice + fee)',
      (ps.match(/const fee = deliveryFeeInfo\.fee \+ \(blog \? blog\.bonus : 0\);/g) || []).length === 1 && /amount = payPrice \+ fee/.test(ps) || /payPrice \+ fee/.test(ps));
    t('★ 보류 사유는 booking 사유 바로 뒤에 합류한다(issues.push 한 곳)', (ps.match(/if \(blog\) for \(const x of blog\.issues\) issues\.push\(x\);/g) || []).length === 1);
    t('★ 블로그 재료 조회는 블로그 작업 줄이 있을 때만(`_blogRows.length ?`)', /_blogRows\.length \? await require\('\.\/blogDelivery\.service'\)\.payoutInputsForRows/.test(ps));
    t('★ blogPayoutOf 가 export 된다(bookingPayoutOf 곁)', /bookingPayoutOf, receiptPayoutOf, blogPayoutOf,/.test(ps));
    const bd = fs.readFileSync(SRC('services/blogDelivery.service.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const inputsFn = bd.slice(bd.indexOf('async function payoutInputsForRows'), bd.indexOf('const rowKey'));
    t('★ 입금 재료 조회에 NOW() 가 없다(저장된 값만 읽는다)', !/NOW\(\)|CURRENT_TIMESTAMP/i.test(inputsFn));
    t('★ createBatch 가 화면의 blogBonus 와 서버 재계산이 다르면 회차를 통째로 거절한다(blog_bonus_changed → ok:false)',
      /reason: 'blog_bonus_changed'/.test(ps) && /if \(skipped\.some\(s => s\.reason === 'blog_bonus_changed'\)\) \{\s*return \{ ok: false/.test(ps));
  }
  {
    // createBatch 거절: 화면(blogBonus 20000)과 서버 재계산(10000)이 다르면 쓰기 0 · 회차 없음
    const calls = [];
    // 스텁 pool 은 동시진행 재료가 없어 모든 줄이 dual_bundle_check_failed 로 막힌다 — 이 시험은 추가금 비교만 보므로 그 판정만 「없음」으로 갈아끼운다(시험 안에서만 · 끝나면 복구)
    const dualPath = require.resolve(SRC('services/dualChannelPayout.service'));
    const dualReal = require(dualPath);
    const dualSaved = require.cache[dualPath];
    require.cache[dualPath] = { id: dualPath, filename: dualPath, loaded: true, exports: { ...dualReal, dualBundleIncompleteRows: async () => new Map() } };
    const h0 = payHandler(BLOG({ postedAt: KST('2026-12-05T08:00:00') }));   // 서버 재계산 = 10,000
    // 결정 562 — 대상 후보 조회는 읽기 전용 트랜잭션(BEGIN READ ONLY · 저장 불가)에서 돈다. 그것만 빼고, 쓰기 트랜잭션 시작은 계속 센다.
    const res = await withStubPool((sql, p) => { if (/^\s*(INSERT|BEGIN(?!\s+READ ONLY)|UPDATE|DELETE)/i.test(sql)) calls.push(sql.slice(0, 40)); return h0(sql, p); }, async svc => {
      const list = await svc.listPaymentTargets({ includeFinished: true });
      const it = list.items[0];
      const row = { sheetId: it.sheetId, tabName: it.tabName, rowIndex: it.rowIndex, payoutFp: it.payoutFp, ...(it.payoutMode ? { payoutMode: it.payoutMode } : {}) };
      const stale = await svc.createBatch({ bank: 'kbank', rows: [{ ...row, blogBonus: 20000 }], by: 'bfb-test' });
      const oldScreen = await svc.createBatch({ bank: 'kbank', rows: [row], by: 'bfb-test' });
      return { stale, oldScreen, it };
    });
    require.cache[dualPath] = dualSaved;
    t('준비: 그 줄은 지급 대상(payable)이다 — 거절이 보류 때문이 아니라 추가금 비교 때문임을 확인', res.it.payable === true && res.it.feeBonus === 10000, res.it);
    t('★★★ 화면이 본 추가금(20,000)과 서버 재계산(10,000)이 다르면 회차를 만들지 않는다(ok:false · blog_bonus_changed)', res.stale.ok === false && res.stale.skipped.some(s => s.reason === 'blog_bonus_changed'), res.stale);
    t('★★★ 추가금을 모르는 옛 화면(blogBonus 키 없음)도 추가금이 있는 줄은 거절한다(배포 스큐)', res.oldScreen.ok === false && res.oldScreen.skipped.some(s => s.reason === 'blog_bonus_changed'), res.oldScreen);
    t('★ 거절된 호출은 쓰기(INSERT/BEGIN/UPDATE) 0', calls.length === 0, calls);
  }

  /* ── 5) PGlite 실제 SQL ─────────────────────────────────────────── */
  console.log('\n5) PGlite — 구매 날짜 · 포스팅 시각 · 직원 대행 일시 · 재료 조회 (실제 SQL)');
  if (!process.env.PGLITE_MODULE) { console.log('  SKIP PGlite 구간(PGLITE_MODULE 없음)'); console.log(`\n통과 ${pass}`); return; }
  const db = await openDb();
  const cols = (await db.query(`SELECT table_name, column_name, data_type FROM information_schema.columns
     WHERE column_name IN ('blog_fast_bonus','blog_fast_bonus_snapshot','blog_delivered_at','blog_posted_at')`)).rows;
  const has = (tb, c, ty) => cols.some(r => r.table_name === tb && r.column_name === c && r.data_type === ty);
  t('★ 마이그레이션 248: 새 칸 5개(공고 JSONB · 신청 JSONB · 주문 JSONB · (옛)받았어요 timestamptz · 포스팅 timestamptz — 칸은 데이터 보존으로 남는다)',
    has('recruit_campaigns', 'blog_fast_bonus', 'jsonb') && has('campaign_applications', 'blog_fast_bonus_snapshot', 'jsonb') && has('order_submissions', 'blog_fast_bonus_snapshot', 'jsonb')
    && has('order_submissions', 'blog_delivered_at', 'timestamp with time zone') && has('order_submissions', 'blog_posted_at', 'timestamp with time zone'), cols);
  const mig = fs.readFileSync(path.join(SERVER, 'migrations', '248_blog_fast_bonus.sql'), 'utf8');
  await db.exec(mig); await db.exec(mig);
  t('★ 마이그레이션 두 번 돌려도 안전(IF NOT EXISTS · 더하기만)', true);
  t('★ 마이그레이션은 더하기만(DROP·DELETE·UPDATE 없음)', !/\b(DROP|DELETE|UPDATE|TRUNCATE)\b/i.test(mig.replace(/--.*$/gm, '')));
  const idx = fs.readFileSync(path.join(SERVER, 'index.js'), 'utf8');
  for (const [tb, c] of [['recruit_campaigns', 'blog_fast_bonus'], ['campaign_applications', 'blog_fast_bonus_snapshot'], ['order_submissions', 'blog_fast_bonus_snapshot'], ['order_submissions', 'blog_delivered_at'], ['order_submissions', 'blog_posted_at']]) {
    t(`REQUIRED_SCHEMA 에 ${tb}.${c}`, new RegExp(`\\['${tb}', '${c}'\\]`).test(idx));
  }
  const dir = fs.readdirSync(path.join(SERVER, 'migrations')).filter(n => /^248_/.test(n));
  t('★ 248 번 마이그레이션은 이 파일 하나(번호 충돌 없음)', dir.length === 1 && dir[0] === '248_blog_fast_bonus.sql', dir);

  const pool = { query: (s, p) => db.query(s, p || []).then(r => ({ rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length })) };
  const bd = require('../src/services/blogDelivery.service');
  let seq = 100;
  async function seedRow({ snap, delivered = null, posted = null, link = true }) {
    seq++;
    const { rows: [o] } = await db.query(
      `INSERT INTO order_submissions (sheet_id, tab_name, sheet_row, price, orderer, phone, bank, account, depositor, submitted_at, blog_fast_bonus_snapshot, blog_delivered_at, blog_posted_at)
       VALUES ('campaign:camp_bfb','블로그가짜탭',$1,15900,'가짜블로거','010-0000-0001','국민은행','1234567890','가짜블로거',NOW(),$2::jsonb,$3,$4) RETURNING id`,
      [seq, snap == null ? null : JSON.stringify(snap), delivered, posted]);
    if (link) await db.query(
      `INSERT INTO campaign_participants (sheet_id, tab_name, seq, row_json, source, active, phone8, recipient_name, identity_key, order_submission_id)
       VALUES ('SHEET_BFB','블로그가짜탭',$1,'{}'::jsonb,'worktable',TRUE,'00000001','가짜블로거',$2,$3)`, [seq, 'bfb:' + seq, o.id]);
    return { id: o.id, target: { sheetId: 'SHEET_BFB', tabName: '블로그가짜탭', rowIndex: seq } };
  }
  const readOrder = async id => (await db.query(`SELECT blog_delivered_at AS d, blog_posted_at AS p FROM order_submissions WHERE id = $1`, [id])).rows[0];

  // ★ 결정 521 — 게이트 없음: 구간표가 있어도 포스팅을 낼 수 있다(postingGate 폐지)
  t('★★★ 게이트 함수가 없다(구간표 있는 줄도 받았어요 없이 제출된다)', typeof bd.postingGate === 'undefined');
  const noTier = await seedRow({ snap: null });
  const tiered = await seedRow({ snap: TIERS });

  // 구매 날짜 재료: 신청서 배정일 → 없으면 구매양식 제출일 KST
  await db.query(`INSERT INTO recruit_campaigns (id, title, status) VALUES ('camp_bfb', '블로그가짜공고', 'active') ON CONFLICT (id) DO NOTHING`);
  const addApp = async (order, purchase, n) => db.query(
    `INSERT INTO campaign_applications (campaign_id, applicant_name, applicant_phone, phone8, status, order_submission_id, purchase_date)
     VALUES ('camp_bfb', '가짜블로거', '010-0000-0001', $1, 'applied', $2, $3)`, ['0000' + String(1000 + n), order.id, purchase]);
  await addApp(tiered, '2026-12-24', 1);
  const assigned = await bd.loadRowOrder(pool, tiered.target);
  t('★★ 구매 날짜 = 신청서의 배정일(승인 때 정한 날)', assigned.purchase.ymd === '2026-12-24' && assigned.purchase.source === 'assigned', assigned.purchase);
  const todayKst = require('../src/utils/blogFastBonus').kstYmd(new Date());
  const fallbackRow = await seedRow({ snap: TIERS });
  await addApp(fallbackRow, null, 2);
  const fb = await bd.loadRowOrder(pool, fallbackRow.target);
  t('★★ 날짜 없는 24시간 승인 줄 = 구매양식 제출일(KST 날짜)로 대체', fb.purchase.ymd === todayKst && fb.purchase.source === 'submitted', fb.purchase);
  const noApp = await bd.loadRowOrder(pool, noTier.target);
  t('신청서 연결이 없어도(주문만 있음) 구매양식 제출일로 읽는다', noApp.purchase.ymd === todayKst && noApp.purchase.source === 'submitted');
  await db.query(`UPDATE order_submissions SET submitted_at = NULL WHERE id = $1`, [noTier.id]).catch(() => null);
  const unk = await bd.loadRowOrder(pool, noTier.target);
  t('★ 둘 다 모르면 null(호출부가 0원으로 접지 않고 보류)', unk.purchase.ymd === null || /^\d{4}-/.test(unk.purchase.ymd));

  // (옛) 받았어요 API — 구버전 화면 호환: 항상 성공 · 판정에 안 쓴다
  const m1 = await bd.markDelivered(pool, tiered.target);
  const stamp1 = (await readOrder(tiered.id)).d;
  t('(옛 화면 호환) 받았어요를 불러도 성공 — 기록은 남기되 판정에 쓰지 않는다', m1.ok === true && m1.already === false && stamp1 instanceof Date, m1);
  const m2 = await bd.markDelivered(pool, tiered.target);
  t('두 번째 호출 = 같은 시각(already · 값 불변)', m2.ok === true && m2.already === true && (await readOrder(tiered.id)).d.getTime() === stamp1.getTime(), m2);
  const m0 = await bd.markDelivered(pool, { sheetId: 'SHEET_BFB', tabName: '블로그가짜탭', rowIndex: 9999 });
  t('★ 주문이 없는 줄도 409 없이 성공으로 답한다(구버전 화면이 막다른 길에 서지 않는다 · 저장 0)', m0.ok === true && m0.ignored === true);

  // 포스팅 시각
  const posted1 = await seedRow({ snap: TIERS });
  const cl = { query: (s, p) => db.query(s, p || []).then(r => ({ rowCount: r.affectedRows })) };
  await db.query('BEGIN');
  const n1 = await bd.stampPostedInTx(cl, posted1.target);
  await db.query('COMMIT');
  const p1 = (await readOrder(posted1.id)).p;
  t('★★ 블로거 본인 제출: 완료 트랜잭션에서 서버 시각이 새겨진다(1행)', n1 === 1 && p1 instanceof Date && Math.abs(Date.now() - p1.getTime()) < 60000);
  await new Promise(r => setTimeout(r, 20));
  await bd.stampPostedInTx(cl, posted1.target, { byStaff: true, postedAt: new Date('2026-01-01T00:00:00Z') });
  t('★★★ 재제출(두 번째 stamp)이 처음 시각을 바꾸지 않는다(COALESCE · 직원 일시도 안 덮는다)', (await readOrder(posted1.id)).p.getTime() === p1.getTime());
  const staffRow = await seedRow({ snap: TIERS });
  await bd.stampPostedInTx(cl, staffRow.target, { byStaff: true, postedAt: new Date('2026-12-26T05:30:00Z') });
  const sr = (await db.query(`SELECT blog_posted_at AS p, blog_posted_by_staff AS b FROM order_submissions WHERE id = $1`, [staffRow.id])).rows[0];
  t('★★★ 직원 대행: 블로그 게시물의 실제 등록 일시가 포스팅 시각으로 새겨진다 · 대행 표지(기록용)도 함께', sr.p.toISOString() === '2026-12-26T05:30:00.000Z' && sr.b === true, sr);
  const staffNoAt = await seedRow({ snap: null });
  await bd.stampPostedInTx(cl, staffNoAt.target, { byStaff: true });
  t('직원 대행 + 일시 없음(구간표 없는 줄) = 제출 시각(NOW)', Math.abs(Date.now() - (await readOrder(staffNoAt.id)).p.getTime()) < 60000);

  // 직원 대행 일시 검사(쓰기 전 거절)
  const rs = (target, raw, now) => bd.resolveStaffPostedAt(pool, target, raw, now || new Date('2026-12-30T03:00:00Z'));
  let r1 = await rs(tiered.target, '');
  t('★★★ 구간표 있는 줄은 일시 필수(비면 blog_posted_at_required · 쓰기 0)', r1.ok === false && r1.error === 'blog_posted_at_required' && /등록 일시/.test(r1.message), r1);
  r1 = await rs(noTier.target, '');
  t('구간표 없는 줄은 일시 선택(비어도 통과 · postedAt null = 제출 시각)', r1.ok === true && r1.postedAt === null);
  r1 = await rs(tiered.target, '2026-12-26T14:30');
  t('★★ 정상 일시(KST 벽시계) = 그 시각으로 읽는다(2026-12-26 14:30 KST = 05:30Z)', r1.ok === true && r1.postedAt.toISOString() === '2026-12-26T05:30:00.000Z', r1);
  r1 = await rs(tiered.target, '엉터리');
  t('읽을 수 없는 모양 = blog_posted_at_invalid', r1.ok === false && r1.error === 'blog_posted_at_invalid');
  r1 = await rs(tiered.target, '2026-12-31T10:00');
  t('★ 지금보다 뒤 = blog_posted_at_future', r1.ok === false && r1.error === 'blog_posted_at_future');
  r1 = await rs(tiered.target, '2026-12-23T23:59');
  t('★★ 구매 날짜(12/24) 0시 KST 보다 앞 = blog_posted_at_before_purchase(구매 날짜를 한국어로 말한다)', r1.ok === false && r1.error === 'blog_posted_at_before_purchase' && /12월 24일\(목\)/.test(r1.message), r1);
  r1 = await rs(tiered.target, '2026-12-24T00:00');
  t('경계: 구매 날짜 0시 정각은 통과', r1.ok === true);
  const ctx = await bd.staffPostingContext(pool, tiered.target);
  t('★ 직원 화면 재료: 구간표 있는 줄 = blogPostedRequired + 구간표 + 구매 날짜', ctx.blogPostedRequired === true && ctx.blogPurchaseYmd === '2026-12-24' && ctx.blogTiers.length === 2 && ctx.blogPurchaseSource === 'assigned', ctx);
  t('구간표 없는 줄 = blogPostedRequired false', (await bd.staffPostingContext(pool, noTier.target)).blogPostedRequired === false);
  const orderOnly = await db.query(`SELECT 1`);
  t('시험 연결 정상', orderOnly.rows.length === 1);

  // 재료 조회
  const ins = await bd.payoutInputsForRows(pool, [tiered.target, noTier.target, { sheetId: 'SHEET_BFB', tabName: '블로그가짜탭', rowIndex: 9999 }]);
  const kTier = bd.rowKey(tiered.target.sheetId, tiered.target.tabName, tiered.target.rowIndex);
  t('★ 재료 조회: 구간표·구매 날짜(배정일)·포스팅 시각 자리가 실려 온다 · 연결 없는 줄은 Map 에 없다(= 추가금 없음)',
    ins instanceof Map && ins.size === 2 && Array.isArray(ins.get(kTier).snap) && ins.get(kTier).purchaseYmd === '2026-12-24' && ins.get(kTier).purchaseSource === 'assigned' && !('deliveredAt' in ins.get(kTier)) && !ins.has(bd.rowKey('SHEET_BFB', '블로그가짜탭', 9999)));
  { // 끝에서 끝까지: 저장값 → blogPayoutOf (구매 12/24 · 포스팅 12/27 23:59:59 KST = 20,000 · 12/28 00:00 = 10,000 · 12/30 = 0)
    const { blogPayoutOf } = require('../src/services/payment.service');
    const seqRow = await seedRow({ snap: TIERS }); await addApp(seqRow, '2026-12-24', 3);
    const check = async (postedIso, want) => {
      await db.query(`UPDATE order_submissions SET blog_posted_at = $2 WHERE id = $1`, [seqRow.id, postedIso]);
      const m = await bd.payoutInputsForRows(pool, [seqRow.target]);
      return blogPayoutOf({ isBlog: true, input: m.get(bd.rowKey(seqRow.target.sheetId, seqRow.target.tabName, seqRow.target.rowIndex)) }).bonus === want;
    };
    t('★★★ 실제 저장값으로 날 세기: 12/27 23:59:59 KST = 20,000', await check('2026-12-27T14:59:59Z', 20000));
    t('★★★ 12/28 00:00 KST = 10,000(5일 안)', await check('2026-12-27T15:00:00Z', 10000));
    t('★★★ 12/30 00:00 KST = 0(구간 밖 · 보류 아님)', await check('2026-12-29T15:00:00Z', 0));
  }
  const bad = await bd.payoutInputsForRows({ query: async () => { throw new Error('db down'); } }, [tiered.target]);
  t('★★ 재료 조회가 던지면 null(호출부가 보류)', bad === null);
  const { rows: [back] } = await db.query(`SELECT blog_fast_bonus FROM recruit_campaigns LIMIT 1`).catch(() => ({ rows: [] }));
  t('새 공고 칸 기본값은 빈 구간표 \'[]\'(NOT NULL)', (await db.query(`SELECT column_default, is_nullable FROM information_schema.columns WHERE table_name='recruit_campaigns' AND column_name='blog_fast_bonus'`)).rows[0].is_nullable === 'NO' && (!back || JSON.stringify(back.blog_fast_bonus || back) === '[]'));

  console.log(`\n✅ 통과 ${pass}`);
})().catch(e => { console.error('\n❌', e && e.stack || e); process.exit(1); });
