'use strict';
/**
 * 결정 554 — 쿠폰을 뺀 금액이 공고 금액과 정확히 같으면 쿠폰을 뺀다.
 *
 * 사고(운영 2026-12-31): 공고 금액이 「스토어 쿠폰 적용 후 금액」인 네이버 작업에서 「사전 협의 쿠폰」이 비어 있어
 *   쿠폰 적용 전 금액이 구매양식에 자동으로 채워졌다(16건 770,930원 과다 · 가격 변동 알림 오발).
 *
 *   [A] 순수 계산 — 사고 5줄 · 개인 쿠폰 · 우연의 일치 · 1원 차이 · 최종결제 없음/불일치 · 설정 「있음」 불변
 *   [B] 화면 — 공고 안 구매양식만 판독 요청에 campaignId 를 싣는다(링크 양식 payload 불변 · 2장째 동일)
 *   [C] 제출 재계산 — 옛 화면(쿠폰 적용 전 금액을 보냄)의 경고는 꺼지지 않는다
 *   [D] 공고 금액 조회(PGlite · 저장소 migrations) · 실제 /image-extract · 실제 동시진행 extractPurchase   (PGLITE_MODULE 있을 때)
 *
 * 실행: PGLITE_MODULE=<@electric-sql/pglite 경로> node tests/captureCouponNotice.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const vm = require('vm');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-coupon-notice';
process.env.NODE_ENV = 'test';

const SERVER = path.join(__dirname, '..');
const ROOT = path.join(SERVER, '..');
const cp = require('../src/services/capturePayment.service');

let n = 0;
let failed = 0;
const check = async (name, fn) => {
  try { await fn(); n++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.log('  ✗ ' + name + ' :: ' + String((e && e.message) || e).split('\n').slice(0, 6).join(' | ').slice(0, 400)); }
};
const eq = assert.deepStrictEqual;

const P = (item, ship, coupon, fin, extra) => ({ itemAmount: item, shippingFee: ship, couponDiscount: coupon, finalPaid: fin, ...(extra || {}) });
const calc = (payment, settings, price) => cp.computeCapturePrice({ price: price || String((payment && payment.itemAmount) || ''), payment }, settings);
const S = (noticeAmounts, row) => ({ ...cp.normalizeSettings(row || {}), noticeAmounts });
const without = (o) => { const x = { ...o }; delete x.couponMatchedNotice; return x; };

// [상품, 배송비, 쿠폰, 최종결제=공고 금액, 종전에 저장된 금액, 설정]
const INCIDENT = [
  [126500, 4000, 94500, 36000, 130500, ''],
  [132000, 4000, 82400, 53600, 136000, ''],
  [52520, 0, 31720, 20800, 52520, ''],
  [105370, 0, 45450, 59920, 105370, ''],
  [99000, 0, 20000, 79000, 99000, 'none'],
];
const rowPayment = ([item, ship, coupon, fin]) => P(String(item), String(ship), String(coupon), String(fin));

async function pureSection() {
  console.log('[A] 순수 계산');
  for (const row of INCIDENT) {
    const [, , coupon, fin, wrong, agreed] = row;
    await check(`사고 줄: ${wrong} → 공고 금액 ${fin} (설정 '${agreed}')`, () => {
      const before = calc(rowPayment(row), cp.normalizeSettings({ agreed_coupon: agreed }));
      eq(before.price, wrong, '공고 금액을 모르면 종전 값');
      const c = calc(rowPayment(row), S([fin], { agreed_coupon: agreed }));
      eq([c.price, c.couponDeducted, c.couponMatchedNotice, c.source], [fin, coupon, true, 'parts']);
      eq(c.itemAmount, row[0] - coupon, '상품금액도 「있음」과 똑같이 쿠폰만큼 내려간다');
      eq(c.itemAmount, calc(rowPayment(row), cp.normalizeSettings({ agreed_coupon: 'has' })).itemAmount);
    });
    await check(`같은 화면을 AI 가 즉시할인으로 읽은 경우: ${fin} (종전과 동일)`, () => {
      const p = rowPayment(row); p.instantDiscount = p.couponDiscount; p.couponDiscount = '';
      const c = calc(p, S([fin], { agreed_coupon: agreed }));
      eq([c.price, c.couponDeducted, c.couponMatchedNotice], [fin, 0, false]);
      eq(without(c), without(calc(p, cp.normalizeSettings({ agreed_coupon: agreed }))));
    });
  }
  await check('개인 쿠폰: 상품 20,800 · 쿠폰 1,000 · 최종 19,800 · 공고 20,800 → 20,800 그대로', () => {
    const c = calc(P('20,800', '0', '1,000', '19,800'), S([20800]));
    eq([c.price, c.couponDeducted, c.couponMatchedNotice], [20800, 0, false]);
  });
  await check('우연의 일치: 쿠폰 전 64,800 도 공고 금액이면 안 뺀다(공고 [64,800 · 60,800])', () => {
    const c = calc(P('64800', '0', '4000', '60800'), S([64800, 60800]));
    eq([c.price, c.couponDeducted, c.couponMatchedNotice], [64800, 0, false]);
  });
  await check('1원 차이 → 안 뺀다', () => {
    const c = calc(rowPayment(INCIDENT[0]), S([36001, 35999]));
    eq([c.price, c.couponDeducted, c.couponMatchedNotice], [130500, 0, false]);
  });
  await check('최종결제를 못 읽음 → 안 뺀다', () => {
    const c = calc(P('52520', '0', '31720', ''), S([20800]));
    eq([c.price, c.couponDeducted, c.couponMatchedNotice, c.source], [52520, 0, false, 'parts_unverified']);
  });
  await check('부품이 서로 안 맞음 → 종전대로 옛 값', () => {
    const c = calc(P('52520', '0', '31720', '30000'), S([20800]), '30,000');
    eq([c.price, c.source, c.reason, c.couponMatchedNotice], [30000, 'legacy', 'parts_inconsistent', false]);
  });
  await check('쿠폰 + 포인트(포인트가 최종을 줄임) · 공고 = 쿠폰 적용 후 금액 → 그 금액', () => {
    const c = calc(P('52520', '0', '31720', '15800', { pointsUsed: '5000' }), S([20800]));
    eq([c.price, c.couponDeducted, c.couponMatchedNotice], [20800, 31720, true]);
  });
  await check('설정 「있음」은 불변(공고 금액과 무관하게 뺀다 · 표시는 false)', () => {
    for (const notice of [[20800], [52520], [1]]) {
      const c = calc(rowPayment(INCIDENT[2]), S(notice, { agreed_coupon: 'has' }));
      eq([c.price, c.couponDeducted, c.couponMatchedNotice], [20800, 31720, false]);
    }
  });
  await check('noticeAmounts 없음 · [] · 엉터리 = 종전 결과와 동일', () => {
    for (const row of INCIDENT) {
      const base = calc(rowPayment(row), cp.normalizeSettings({}));
      eq(base.couponMatchedNotice, false);
      for (const bad of [undefined, null, [], '20800', 20800, {}, [null, 'x', -1, 0, 1.5, NaN], [String(row[3])], [row[3] + 0.5]]) {
        eq(without(calc(rowPayment(row), S(bad))), without(base), JSON.stringify(bad));
      }
    }
  });
  await check('캐시는 부품만: 같은 판독 객체 + 다른 공고 금액 = 다른 값 · 원본 불변 · priceInfo 표시 · 안내 문구 불변', () => {
    const src = { ok: true, price: '130,500', payment: rowPayment(INCIDENT[0]) };
    const frozen = JSON.stringify(src);
    const a = cp.applyToExtracted(src, S([36000]));
    const b = cp.applyToExtracted(src, S([99999]));
    eq([a.price, a.priceLegacy, a.priceInfo.couponMatchedNotice, a.priceInfo.itemAmount], ['36,000', '130,500', true, 32000]);
    eq([b.price, b.priceInfo.couponMatchedNotice], ['130,500', false]);
    eq(JSON.stringify(src), frozen);
    eq(cp.reviewerNote(a.priceInfo), cp.reviewerNote(cp.applyToExtracted(src, cp.normalizeSettings({ agreed_coupon: 'has' })).priceInfo));
    eq(cp.normalizeSettings({ noticeAmounts: [1] }), { shippingType: '', shippingFee: null, agreedCoupon: '' }, 'normalizeSettings 모양 불변');
  });
}

async function frontSection() {
  console.log('[B] 화면 — 판독 요청의 campaignId');
  const source = fs.readFileSync(path.join(ROOT, 'frontend/js/search-app.js'), 'utf8').replace(/\r\n/g, '\n');
  const fnSrc = (head) => {
    const start = source.indexOf(head);
    assert(start >= 0, head);
    const ends = ['\nfunction ', '\nasync function ', '\nwindow.', '\n/**'].map((x) => source.indexOf(x, start + 1)).filter((x) => x >= 0);
    return source.slice(start, Math.min(...ends));
  };
  const el = () => ({ textContent: '', innerHTML: '', value: '', style: {}, dataset: {}, classList: { add() {}, remove() {} } });
  async function firstRequest(extra) {
    let sent = null;
    const ctx = {
      _cardAiState: { c1: {} }, APP_CONFIG: { GAS_WEB_APP_URL: 'http://local' }, window: { _orderFormCtx: { sheetId: 'S', tabName: 'T' } }, _orderCardIds: ['c1'],
      document: { getElementById: el }, _resetSavedIdentityPickerLabels() {}, _syncSubmissionIdentityAction() {}, _stopCardCountdown() {},
      _renderIdentityMatchState() {}, _showCardAiError() {},
      setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {}, AbortController: class { abort() {} },
      gasPostUpload: async (payload) => { sent = payload; return { error: 'x' }; }, ...extra,
    };
    vm.createContext(ctx);
    vm.runInContext(fnSrc('async function _callCardExtractAi(') + '\nthis._run = _callCardExtractAi;', ctx);
    await ctx._run('c1', 'QUJD', 'image/jpeg');
    return JSON.parse(JSON.stringify(sent));
  }
  async function secondRequest(extra) {
    let sent = null;
    const ctx = {
      _cardAiState: { c1: { lastBase64: 'FIRST', img2: { dataUrl: 'data:image/png;base64,OTHER', mime: 'image/png', req: 1 }, extracted: { orderNumber: '1' } } },
      document: { getElementById: el }, window: { _orderFormCtx: { sheetId: '', tabName: '' } }, removeCardImg2() {}, showToast() {},
      gasPostUpload: async (payload) => { sent = payload; return { ok: true }; }, _OFP: { capName: {} }, ...extra,
    };
    vm.createContext(ctx);
    vm.runInContext(fnSrc('async function _callCardExtractAi2Run(') + '\nthis._run = _callCardExtractAi2Run;', ctx);
    await ctx._run('c1');
    return JSON.parse(JSON.stringify(sent));
  }
  const FIRST_KEYS = ['action', 'imageBase64', 'mimeType', 'sheetId', 'tabName'];
  const SECOND_KEYS = [...FIRST_KEYS, 'captureIndex', 'orderNumberHint'];
  for (const [label, run, keys] of [['첫 장', firstRequest, FIRST_KEYS], ['2장째', secondRequest, SECOND_KEYS]]) {
    await check(`${label}: 공고 안 구매양식은 campaignId 를 보낸다(홀드 토큰은 안 보낸다)`, async () => {
      const p = await run({ _EMBED_CTX: { campId: 'camp-1', app: '7', holdToken: 'tk', holdPhone8: '00000000' } });
      eq(p.campaignId, 'camp-1');
      eq(Object.keys(p).sort(), [...keys, 'campaignId'].sort());
    });
    await check(`${label}: 링크 양식(임베드 아님 · campId 없음)의 payload 는 종전 그대로`, async () => {
      for (const extra of [{ _EMBED_CTX: null }, { _EMBED_CTX: { campId: '', app: '' } }, {}]) {
        eq(Object.keys(await run(extra)).sort(), [...keys].sort(), JSON.stringify(extra));
      }
    });
  }
}

async function submitSection() {
  console.log('[C] 제출 재계산 — 옛 화면의 경고는 남는다');
  const check319 = require('../src/services/capturePriceCheck.service');
  const holdCtx = { verified: true, campaignId: 'c1' };
  const db = { query: async () => ({ rows: [{ channel: '네이버', pl: '상품 결제금액 36,000원', pay: '' }] }) };
  const loaded = cp.normalizeSettings({});
  const body = (sent) => ({ productCapturePrice: sent, productCapturePayment: JSON.stringify({ legacy: '130,500', payment: rowPayment(INCIDENT[0]) }) });
  // 라우트와 같은 순서: 설정 고르기 → 재계산 → 공고 금액 판정
  const run = async (b, notice) => {
    const stg = cp.settingsForSubmit(b, loaded, notice);
    const rc = cp.recomputeFromBody(b, stg);
    const captureItemPrice = rc ? rc.itemAmount || '' : '';
    const d = await check319.decideAtSubmit({ holdCtx, capturePrice: b.productCapturePrice, typedPrice: b.productCapturePrice, captureItemPrice, db });
    return { stg, captureItemPrice, d };
  };
  await check('새 화면(36,000 을 보냄) → 공고 금액으로 재계산 · 금액 차이 없음', async () => {
    const r = await run(body('36,000'), [36000]);
    eq([r.captureItemPrice, r.d.action], [32000, 'none']);
    eq(r.stg.noticeAmounts, [36000]);
    // 양식 금액을 고치지 않아도(캡처 금액 = 공고 금액) 알림 없음
    const d = await check319.decideAtSubmit({ holdCtx, capturePrice: '36,000', typedPrice: '', captureItemPrice: r.captureItemPrice, db });
    eq(d.action, 'none');
  });
  await check('새 화면 · 배송비 없는 줄(20,800) → 상품금액 = 공고 금액', async () => {
    const b = { productCapturePrice: '20,800', productCapturePayment: JSON.stringify({ legacy: '52,520', payment: rowPayment(INCIDENT[2]) }) };
    eq(cp.recomputeFromBody(b, cp.settingsForSubmit(b, loaded, [20800])).itemAmount, 20800);
  });
  await check('옛 화면(130,500 을 보냄) → 종전 재계산(상품금액 126,500) · 가격 알림 유지', async () => {
    const r = await run(body('130,500'), [36000]);
    eq(r.captureItemPrice, 126500);
    eq([r.d.action, r.d.expected, r.d.paid], ['warn', 36000, 130500]);
    eq(r.stg, loaded);
    const acked = await check319.decideAtSubmit({ holdCtx, capturePrice: '130,500', typedPrice: '130,500', captureItemPrice: r.captureItemPrice, ack: true, db });
    eq([acked.action, acked.code], ['flag', 'price_diff']);
  });
  await check('보낸 금액 없음 · 부품 없음 · 공고 금액 없음 = 종전 설정 그대로', async () => {
    eq(cp.settingsForSubmit(body(''), loaded, [36000]), loaded);
    eq(cp.settingsForSubmit({ productCapturePrice: '36,000' }, loaded, [36000]), loaded);
    eq(cp.settingsForSubmit(body('36,000'), loaded, []), loaded);
    eq(cp.settingsForSubmit(body('36,000'), loaded, undefined), loaded);
    eq(cp.settingsForSubmit(undefined, loaded, [36000]), loaded);
    eq(cp.recomputeFromBody({ productCapturePrice: '36,000' }, cp.settingsForSubmit({ productCapturePrice: '36,000' }, loaded, [36000])), null);
  });
  await check('제출 라우트가 실제로 settingsForSubmit 을 거친다(글자 확인 — 라우트는 실행하지 않음)', () => {
    const route = fs.readFileSync(path.join(SERVER, 'src/routes/submit.routes.js'), 'utf8');
    assert.match(route, /cp\.loadSettings\(\{ holdCtx/);
    assert.match(route, /const notice = await cp\.loadNoticeAmounts\(\{ holdCtx, sheetId: orderScope\.sheetId, tabName: orderScope\.tabName \}\);/);
    assert.match(route, /const stg = cp\.settingsForSubmit\(b, loaded, notice\);/);
    assert.match(route, /cp\.recomputeFromBody\(b, stg\)/);
  });
}

async function dbSection() {
  if (!process.env.PGLITE_MODULE) { console.log('[D] SKIP — PGLITE_MODULE 이 없어 PGlite 시험을 건너뜁니다.'); return; }
  console.log('[D] 공고 금액 조회(PGlite) · 실제 호출 지점');
  const { installPglitePool } = require('./helpers/r1QtyTiersFixture');
  const { pool } = await installPglitePool();

  const camp = async (id, { wd = {}, channel = '네이버', sheet = '', tab = '', gid = '', archived = false, createdAgo = 0, agreed = '', ship = '' } = {}) => {
    await pool.query(
      `INSERT INTO recruit_campaigns (id, title, channel, work_detail, linked_sheet_id, linked_tab_name, linked_tab_gid, agreed_coupon, shipping_fee_type, created_at, archived_at)
       VALUES ($1, '가짜 공고', $2, $3::jsonb, $4, $5, $6, $7, $8, NOW() - ($9 || ' minutes')::interval, $10)`,
      [id, channel, JSON.stringify(wd), sheet, tab, gid, agreed, ship, String(createdAgo), archived ? new Date() : null]);
  };
  const opt = (cid, key, pay, status = 'active') => pool.query('INSERT INTO campaign_options (campaign_id, opt_key, pay_amount, status) VALUES ($1, $2, $3, $4)', [cid, key, pay, status]);
  const tier = (cid, qty, pay) => pool.query('INSERT INTO campaign_qty_tiers (campaign_id, qty, people, pay_amount) VALUES ($1, $2, 1, $3)', [cid, qty, pay]);
  const sorted = (a) => [...a].sort((x, y) => x - y);
  const load = async (args) => sorted(await cp.loadNoticeAmounts({ db: pool, ...args }));

  await camp('n-opts', { wd: { payAmount: '999999' }, agreed: 'has', ship: 'free' });
  await opt('n-opts', 'A', 36000); await opt('n-opts', 'B', 20800, 'closed'); await opt('n-opts', 'C', 77777, 'deleted');
  await opt('n-opts', 'D', 0, 'deleted'); await opt('n-opts', 'E', 36000);
  await tier('n-opts', 2, 53600); await tier('n-opts', 3, 0);
  await camp('n-zero', { wd: { payAmount: '79000' } });
  await opt('n-zero', 'A', 0); await opt('n-zero', 'B', 0, 'closed');
  await camp('n-mixed', { wd: { payAmount: '79000' } });
  await opt('n-mixed', 'A', 0); await opt('n-mixed', 'B', 20800);
  await camp('n-full', { wd: { payAmount: '79000' } });
  await opt('n-full', 'A', 36000); await opt('n-full', 'B', 20800, 'closed');
  await camp('n-whole', { wd: { productLines: '상품 결제금액 59,920원', payAmount: '1' } });
  await camp('n-pay', { wd: { productLines: '상품', payAmount: '79,000' } });
  await camp('n-two', { wd: { productLines: 'A 결제금액 1,000원\nB 결제금액 2,000원' } });
  await pool.query(`INSERT INTO tab_configs (sheet_id, tab_name, tab_gid) VALUES ('sheetA', '새 이름', '55')`);
  await camp('t-new', { wd: { payAmount: '11000' }, sheet: 'sheetA', tab: '새 이름', createdAgo: 1 });
  await camp('t-gid', { wd: { payAmount: '12000' }, sheet: 'sheetA', tab: '옛 이름', gid: '55', createdAgo: 2 });
  await camp('t-arch', { wd: { payAmount: '13000' }, sheet: 'sheetA', tab: '새 이름', archived: true });
  await camp('t-other', { wd: { payAmount: '14000' }, sheet: 'sheetA', tab: '다른 작업' });

  await check('옵션(마감 포함 · 삭제 제외 · 중복 제거) + 수량 단계 — 옵션 금액이 전부 있으면 공고 공통 금액은 안 넣는다', async () => {
    eq(await load({ campaignId: 'n-opts' }), [20800, 36000, 53600]);
    eq(await load({ campaignId: 'n-full' }), [20800, 36000]);
  });
  await check('옵션 금액이 전부 0(공통 금액을 쓰는 공고) → 공통 금액', async () => {
    eq(await load({ campaignId: 'n-zero' }), [79000]);
  });
  await check('옵션 하나만 0 → 그 옵션이 쓰는 공통 금액도 함께', async () => {
    eq(await load({ campaignId: 'n-mixed' }), [20800, 79000]);
  });
  await check('옵션 없는 공고 = 리뷰어 화면과 같은 규칙(wholeCampaignPay)', async () => {
    eq(await load({ campaignId: 'n-whole' }), [59920]);
    eq(await load({ campaignId: 'n-pay' }), [79000]);
    eq(await load({ campaignId: 'n-two' }), []);
  });
  await check('공고 찾는 순서: campaign:<id> (tabName · sheetId) → 검증된 홀드 → campaignId 우선', async () => {
    eq(await load({ tabName: 'campaign:n-pay' }), [79000]);
    eq(await load({ sheetId: 'campaign:n-pay' }), [79000]);
    eq(await load({ holdCtx: { verified: true, campaignId: 'n-whole' }, tabName: 'campaign:n-pay' }), [59920]);
    eq(await load({ campaignId: 'n-pay', holdCtx: { verified: false, campaignId: 'n-whole' } }), [79000]);
  });
  await check('작업표 연결(이름 · 탭 번호) · 보관 공고 제외 · 최신 5개까지', async () => {
    eq(await load({ sheetId: 'sheetA', tabName: '새 이름' }), [11000, 12000]);
    for (let i = 0; i < 6; i++) await camp('many-' + i, { wd: { payAmount: String(100 + i) }, sheet: 'sheetB', tab: 'T', createdAgo: i });
    eq(await load({ sheetId: 'sheetB', tabName: 'T' }), [100, 101, 102, 103, 104]);
  });
  await check('홀드: 검증된 것만 — 고른 단계 금액 + 신청 시각 금액을 더한다', async () => {
    eq(await load({ holdCtx: { verified: true, campaignId: 'n-whole', qtyTierAmount: 4321 } }), [4321, 59920]);
    eq(await load({ holdCtx: { verified: false, campaignId: 'n-whole', qtyTierAmount: 4321 } }), []);
    eq(await load({ holdCtx: { verified: false, qtyTierAmount: 4321 }, campaignId: 'n-pay' }), [79000]);
    eq(await load({ holdCtx: { verified: true, campaignId: 'n-opts', optionKey: 'C' } }), [20800, 36000, 53600, 77777], '신청한 뒤 삭제된 옵션이라도 그 사람이 고른 금액은 대조 대상');
  });
  await check('좌표 없음 · 모르는 공고 · 조회 실패 = [] (던지지 않음) · 홀드 금액 조회만 실패하면 나머지는 남는다', async () => {
    eq(await load({}), []);
    eq(await load({ campaignId: 'nope' }), []);
    eq(await cp.loadNoticeAmounts(), []);
    eq(await cp.loadNoticeAmounts({ campaignId: 'n-pay', db: { query: async () => { throw new Error('db down'); } } }), []);
    const flaky = { query: (sql, p) => { if (/SELECT channel/.test(sql)) return Promise.reject(new Error('boom')); return pool.query(sql, p); } };
    eq(sorted(await cp.loadNoticeAmounts({ holdCtx: { verified: true, campaignId: 'n-whole', qtyTierAmount: 4321 }, db: flaky })), [4321, 59920]);
  });

  // ── 실제 /image-extract 라우트(판독기만 가짜 — 읽은 부품에 서버 계산을 그대로 붙인다) ──
  const gemPath = require.resolve(path.join(SERVER, 'src/services/gemini.service'));
  let seen = null;
  require.cache[gemPath] = { id: gemPath, filename: gemPath, loaded: true, exports: {
    extractOrderFromImage: async (b64, mime, opts) => {
      seen = opts.paymentSettings;
      return { ...cp.applyToExtracted({ ok: true, price: '130,500', recipient: '', orderNumber: '', productName: '', payment: rowPayment(INCIDENT[0]) }, opts.paymentSettings) };
    },
    verifyAddressMatch: async () => ({}), classifySubmissionImage: async () => ({}),
  } };
  const inspectPath = require.resolve(path.join(SERVER, 'src/services/reviewInspect.service'));
  require.cache[inspectPath] = { id: inspectPath, filename: inspectPath, loaded: true, exports: { loadOrderExtractionSamples: async () => [] } };
  const express = require('express');
  const app = express(); app.use(express.json()); app.use('/api/image', require('../src/routes/diag.routes'));
  const server = http.createServer(app); await new Promise((r) => server.listen(0, r));
  const post = async (extra) => {
    seen = null;
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/image/image-extract`, {
      method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify({ imageBase64: 'aGVsbG8=', mimeType: 'image/jpeg', ...extra }) });
    return { json: await r.json(), seen };
  };
  try {
    await camp('incident', { wd: { payAmount: '36000' } });   // 사고 그대로: 설정 빈칸 — 쿠폰은 공고 금액 대조로만 빠진다
    await camp('incident-set', { wd: { payAmount: '36000' }, agreed: 'has', ship: 'free' });
    await check('사고 경로: 작업 좌표가 빈 채 campaignId 만 → 판독기가 공고 금액을 받고 36,000 이 채워진다', async () => {
      const r = await post({ sheetId: '', tabName: '', campaignId: ' incident ' });
      eq([r.seen.noticeAmounts, r.json.ok, r.json.price], [[36000], true, '36,000']);
    });
    await check('campaignId 로 배송비 조건·협의 쿠폰 설정도 읽는다(2026-12-31 추기 — 자세한 갈래는 capturePaymentCampaignForm)', async () => {
      const r = await post({ sheetId: '', tabName: '', campaignId: 'incident-set' });
      eq([r.seen.agreedCoupon, r.seen.shippingType], ['has', 'free']);
    });
    await check('모르는 · 80자 초과 · 글자가 아닌 campaignId = 공고 금액 없음 · 판독은 정상(종전 값)', async () => {
      await camp('x'.repeat(81), { wd: { payAmount: '36000' } });
      for (const campaignId of ['nope', 'x'.repeat(81), ['incident'], { id: 'incident' }, undefined]) {
        const r = await post({ sheetId: '', tabName: '', campaignId });
        eq([r.seen.noticeAmounts, r.json.ok, r.json.price], [[], true, '130,500'], JSON.stringify(campaignId));
      }
    });
  } finally { server.close(); }

  // ── 실제 동시진행 extractPurchase — 그 구매처의 금액만 ──
  await camp('dual', { channel: '네이버+쿠팡', wd: { dualChannelProduct: { name: '상품', channels: { naver: { pay: 9000 }, coupang: { pay: 10000 } } } } });
  await camp('dual-nopay', { channel: '네이버+쿠팡', wd: { dualChannelProduct: { name: '상품', channels: { naver: {}, coupang: {} } } } });
  await opt('dual', 'A', 55555);
  await pool.query(`INSERT INTO campaign_applications (id, campaign_id, applicant_name) VALUES (901, 'dual', '가짜'), (902, 'dual-nopay', '가짜')`);
  const dual = require('../src/services/dualPurchaseSubmission.service');
  let got = null;
  const service = dual.createService({ db: pool, runtime: { assertDualChannelReady() {} },
    identity: { resolveApplicationIdentity: async (args) => ({ owner: { id: 'o1' }, application: { id: args.applicationId, campaign_id: args.campaignId }, selected: { identityKey: 'k' } }) },
    extractAI: async (b64, mime, opts) => { got = opts.paymentSettings; return { ok: true, data: {} }; } });
  const extract = async (applicationId, channel) => {
    got = null;
    const r = await service.extractPurchase({ reviewerSession: { ownerReviewerId: 'o1' },
      body: { campaignApplicationId: applicationId, channel, role: 'primary', revision: 1, imageBase64: 'aGVsbG8=', mimeType: 'image/png' } });
    return { r, got };
  };
  await check('동시진행: 네이버 캡처에는 네이버 금액만 · 쿠팡에는 쿠팡 금액만', async () => {
    eq((await extract(901, 'naver')).got.noticeAmounts, [9000]);
    eq((await extract(901, 'coupang')).got.noticeAmounts, [10000]);
  });
  await check('동시진행: 금액이 없으면 공고 금액 없이 판독은 계속', async () => {
    const r = await extract(902, 'naver');
    eq([r.got.noticeAmounts || [], r.r.extractionOk], [[], true]);
  });
}

(async () => {
  await dbSection();   // PGlite pool 을 먼저 끼운다 — 뒤 require 들이 진짜 pg pool 을 잡지 않게
  await pureSection();
  await frontSection();
  await submitSection();
  console.log(`\n${n} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
