/**
 * blogPostCheckPayment.test.js — 블로그체험단 4단계(결정 522): 실제 입금 대상 목록(listPaymentTargets · 스텁 DB)에서 「포스팅 점검 확인 전」 보류
 * 실행: node tests/blogPostCheckPayment.test.js
 *   ★ 입금 판정 단일 출처(payment.service.blogPayoutOf)가 점검 기록(blog_post_checks)의 보류만 읽고, 금액·다른 사유는 그대로인지 실제 목록으로 확인한다.
 */
const assert = require('assert');
const path = require('path');

const SRC = p => path.join(__dirname, '..', 'src', p);
let pass = 0;
const t = (name, cond, extra) => { assert(cond, name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); pass++; console.log('  ✓ ' + name); };

function withStubPool(handler, run) {
  const poolPath = require.resolve(SRC('db/pool'));
  const mods = ['services/payment.service', 'services/advertiserPayout.service', 'services/blogPostCheck.service'].map(m => require.resolve(SRC(m)));
  const stub = {
    query: async (sql, params) => (await handler(String(sql), params)) || { rows: [], rowCount: 0 },
    connect: async () => ({ query: stub.query, release() {} }),
  };
  const orig = require.cache[poolPath];
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: stub };
  for (const m of mods) delete require.cache[m];
  return Promise.resolve().then(() => run(require(mods[0]))).finally(() => {
    for (const m of mods) delete require.cache[m];
    if (orig) require.cache[poolPath] = orig; else delete require.cache[poolPath];
  });
}
const WO_PAID = JSON.stringify([{ name: 'x', base: { pay: 15900 }, options: [] }]);
/* o.kind 공고 종류 · o.check = blog_post_checks 한 줄({status, review_state}) 또는 undefined(줄 없음) · o.checkFail = 점검 기록 조회 실패 · o.onCheckQuery */
function handler(o = {}) {
  const woCols = { workOrderId: 'wo_1', workOrderPayAmount: 159000, workOrderOptionsJson: WO_PAID };
  return (sql) => {
    if (/blog_check_holds/.test(sql)) {
      if (o.onCheckQuery) o.onCheckQuery();
      if (o.checkFail) throw new Error('db down(시험)');
      return { rows: o.check ? [{ sheet_id: 'S1', tab_name: 'T1', row_index: 3, status: o.check.status, review_state: o.check.review_state, has_check: true, submitted: true }] : [] };
    }
    if (/blog_payout_inputs/.test(sql)) return { rows: [] };
    if (/receipt_payout_seats/.test(sql)) return { rows: [] };
    if (/FROM booking_slots s JOIN work_orders wo/.test(sql)) return { rows: [] };
    if (/FROM review_index ri/.test(sql)) return { rows: [{ sheetId: 'S1', tabName: 'T1', rowIndex: 3, reviewerName: '김리뷰', phone8: '12345678', startDate: '11 / 3 (월)', productName: '더스트 휴그로 H', amountCells: { '결제금액': '15,900' } }] };
    if (/SELECT transfer_bank FROM tab_configs/.test(sql)) return { rows: [{ transfer_bank: '' }] };
    if (/SELECT transfer_bank FROM recruit_campaigns/.test(sql)) return { rows: [] };
    if (/FROM recruit_campaigns c/.test(sql)) return { rows: [{ id: 'camp_1', title: '휴그로 블로그', sheetId: 'S1', tabName: 'T1', reviewFee: 30000, transferBank: 'kbank', transferMemo: '휴그로망고', goodsCostType: '계산서(농협)', workKind: o.kind === undefined ? 'blog' : o.kind, ...woCols }] };
    if (/FROM tab_configs tc/.test(sql)) return { rows: [{ sheetId: 'S1', tabName: 'T1', label: '휴그로 블로그', transferBank: '', depositName: '', goodsCostType: '계산서(농협)', workKind: '', ...woCols }] };
    if (/zero_price_linked_orders/.test(sql)) return { rows: [] };
    if (/FROM order_submissions/.test(sql) && !/FROM unnest/.test(sql)) return { rows: [{ sheetId: 'S1', tabName: 'T1', sheetRow: 3, price: '15900', feeSnapshot: null, orderedAt: '2026-11-03T09:00:00+09:00', bank: '국민은행', account: '12345678901', depositor: '김리뷰' }] };
    if (/FROM unnest/.test(sql) && /order_submissions/.test(sql) && /os\.bank/.test(sql)) return { rows: [{ sheetId: 'S1', tabName: 'T1', rowIndex: 3, bank: '국민은행', account: '12345678901', depositor: '김리뷰', orderedAt: '2026-11-03T09:00:00+09:00' }] };
    return { rows: [] };
  };
}
const other = it => (it.issues || []).filter(x => x !== 'dual_bundle_check_failed');   // 스텁 pool 한계(동시진행 재료 없음)
async function listOne(o) {
  return withStubPool(handler(o), async svc => {
    const r = await svc.listPaymentTargets({ includeFinished: true, includeAdvertiserPaid: true });
    assert.strictEqual(r.items.length, 1, '대상 계산에 줄이 실려야 한다');
    return r.items[0];
  });
}

(async () => {
  console.log('\n▶ 입금 대상 목록의 포스팅 점검 보류 (결정 522)\n');
  const base = await listOne({ kind: 'blog' });
  t('(기준) 점검 줄이 없는 블로그 줄 = 보류 사유 없음 · 금액 = 상품비 + 원고료', !other(base).includes('blog_post_check_hold') && base.reviewFee === 30000 && base.amount === 45900, other(base));
  const cases = [
    ['fail', 'none', true], ['unknown', 'none', true], ['pass', 'none', false], ['pass', 'requested', true], ['fail', 'requested', true],
    ['fail', 'confirmed', false], ['unknown', 'confirmed', false], ['pass', 'confirmed', false],
  ];
  for (const [status, review_state, held] of cases) {
    const it = await listOne({ kind: 'blog', check: { status, review_state } });
    t(`★ 점검 ${status} · 확인 ${review_state} → ${held ? '보류(blog_post_check_hold · 지급 불가)' : '보류 없음'} · 금액은 그대로`, other(it).includes('blog_post_check_hold') === held && (!held || it.payable === false) && it.amount === base.amount && it.reviewFee === base.reviewFee, other(it));
  }
  const failed = await listOne({ kind: 'blog', checkFail: true });
  t('★★ 점검 기록을 못 읽으면 블로그 줄은 보류(fail-closed — 모르면 먼저 내보내지 않는다)', other(failed).includes('blog_post_check_hold') && failed.payable === false);
  let touched = 0;
  const rev = await listOne({ kind: 'review', check: { status: 'fail', review_state: 'none' }, onCheckQuery: () => { touched++; } });
  t('★★ 블로그가 아닌 작업은 점검 기록을 읽지도 않는다(조회 0) · 보류 없음 = 종전 그대로', touched === 0 && !other(rev).includes('blog_post_check_hold'));
  console.log(`\n✅ blogPostCheckPayment — 통과 ${pass}`);
})().catch(e => { console.error(e); process.exit(1); });
