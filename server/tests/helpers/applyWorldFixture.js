/**
 * applyWorldFixture.js — 참여 신청 잠금 구간 시험 공용 재료(결정 571 · 가짜 이름·가짜 계좌·가짜 매장만).
 * 저장소 migrations 를 그대로 올린 PGlite 에 여러 종류의 공고를 만들고, 「빌린 연결을 쥔 동안 풀을 또 부르는지」를 센다.
 */
const fx = require('./pairApplyFixture');

const TEMPLATE = { core: ['번호', '구매일자', '주문번호', '수취인', 'id', '연락처', '주소', '은행', '계좌번호', '예금주', '결제금액', '리뷰', '입금', '비고'] };
const DAY = 86400000;
const kstYmd = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);

async function openApplyWorld() {
  const { pool: real, state } = await fx.openPglite();
  /* held = 지금 빌려 간 연결 수 · stray = 연결을 쥔 동안 나간 pool.query(운영에서는 두 번째 연결을 기다리게 된다) */
  const usage = { held: 0, connects: 0, stray: [], failConnect: 0 };
  const pool = {
    query: (s, p) => { if (usage.held) usage.stray.push(String(s).replace(/\s+/g, ' ').slice(0, 120)); return real.query(s, p); },
    connect: async () => {
      usage.connects += 1;
      if (usage.failConnect > 0) { usage.failConnect -= 1; throw new Error('timeout exceeded when trying to connect'); }
      const c = await real.connect();
      usage.held += 1;
      let released = false;
      return { query: (s, p) => c.query(s, p), release() { if (!released) { released = true; usage.held -= 1; } }, on() {}, removeListener() {} };
    },
    on() {},
    end: async () => {},
  };
  fx.usePool(pool);
  const q = (s, p) => real.query(s, p);
  const seed = fx.seeder(q);
  await q(`INSERT INTO app_settings (key, value) VALUES ('worktable_template', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(TEMPLATE)]);

  /* 자리표가 있는 종류(영수증·예약·Q&A): 실제 접수 서비스로 작업표를 만들고 공고를 잇는다 */
  async function slotCampaign(kind, { id, wo, tab, options = null, campaign = {} }) {
    const acc = require('../../src/services/sheetlessAccept.service');
    await q(`INSERT INTO work_orders (id, title, work_kind, workboard_schema_version, recruit_count, daily_count, review_fee, pay_amount, product_options_json, status)
             VALUES ($1, $2, $3, 2, $4, $5, $6, $7, $8, 'published')`,
      [wo.id, tab, kind, wo.recruit_count, wo.daily_count || 0, wo.review_fee, wo.pay_amount, wo.product_options_json]);
    if (kind === 'receipt') {
      const rp = require('../../src/services/receiptPool.service');
      for (const r of JSON.parse(wo.product_options_json)[0].receipt.receipts) await rp.registerReceiptUpload(r.file_id, { source: 'upload:intranet', mimeType: 'image/jpeg' });
    }
    const made = await acc.createSheetlessWorktable({ workOrder: { ...wo, title: tab, work_kind: kind, workboard_schema_version: 2, start_date: wo.start_date || null }, tabName: tab, by: 'test' });
    if (!made.sheetId) throw new Error(`작업표를 만들지 못함(${kind}): ${JSON.stringify(made)}`);
    await q(`INSERT INTO tab_configs (sheet_id, tab_name, tab_gid, work_kind, sheetless, workboard_schema_version) VALUES ($1, $2, $3, $4, TRUE, 2)`,
      [made.sheetId, tab, made.gid, kind]);
    await made.persist();
    const row = await seed.mkCampaign({
      id, title: tab, work_kind: kind, linked_sheet_id: made.sheetId, linked_tab_name: tab, linked_tab_gid: made.gid, noTab: true,
      recruit_total: wo.recruit_count, daily_limit: wo.recruit_count, work_detail: {}, ...campaign,
    });
    await q(`UPDATE work_orders SET linked_campaign_id = $2 WHERE id = $1`, [wo.id, id]);
    for (const [i, o] of (options || []).entries()) await seed.mkOption(id, o.key, o.pay, { sort_order: i, ...o.over });
    return { ...row, ...(options ? { optionKey: options[0].key } : {}) };
  }

  const builders = {
    plain: () => seed.mkCampaign({ id: 'camp_w_plain' }),
    plans: async () => {
      const c = await seed.mkCampaign({ id: 'camp_w_plans', daily_limit: 5 });
      for (const [d, n] of [[-1, 3], [0, 7], [1, 2]]) {
        await q('INSERT INTO campaign_daily_plans (campaign_id, plan_date, planned_count) VALUES ($1, $2, $3)', [c.id, kstYmd(Date.now() + d * DAY), n]);
      }
      return c;
    },
    options: async () => {
      const c = await seed.mkCampaign({ id: 'camp_w_options' });
      await seed.mkOption(c.id, '검정', 15000, { recruit_total: 5, daily_limit: 3 });
      await seed.mkOption(c.id, '흰색', 15000, { recruit_total: 4, daily_limit: 0 });
      return { ...c, optionKey: '검정' };
    },
    order: async () => {   // 연결 오더(발주 정원 폴백)
      const c = await seed.mkCampaign({ id: 'camp_w_order', recruit_total: 0, daily_limit: 0 });
      await q(`INSERT INTO work_orders (id, title, status, recruit_count, daily_count, linked_campaign_id) VALUES ('wo_w_order', '가짜 발주', 'published', 50, 9, $1)`, [c.id]);
      return c;
    },
    shared: () => seed.mkCampaign({ id: 'camp_w_shared' }),
    peer: () => seed.mkCampaign({ id: 'camp_w_peer', linked_sheet_id: 'wt_shared', linked_tab_name: '가짜 같은 탭', noTab: true }),
    notab: () => seed.mkCampaign({ id: 'camp_w_notab', linked_sheet_id: null, linked_tab_name: null, linked_tab_gid: null, noTab: true }),
    receipt: () => slotCampaign('receipt', {
      id: 'camp_w_receipt', tab: '가짜카페 영수증리뷰', options: [{ key: '가짜카페 역삼점', pay: 0, over: { product_name: '가짜카페 역삼점', unit_kind: 'product' } }],
      wo: { id: 'wo_w_receipt', recruit_count: 8, review_fee: 5000, pay_amount: 0, product_options_json: JSON.stringify([
        { name: '가짜카페 역삼점', url: 'https://map.naver.com/p/entry/place/0000000', option_schema_version: 2, product_mode: 'none',
          base: { pay: 0, count: 8, daily: 0, review_type_mix: [] }, options: [],
          receipt: { review_deadline_days: 3, place_address: '서울 가짜구 가짜로 1', receipts: [1, 2, 3, 4, 5, 6, 7, 8].map(n => ({ file_id: `fake_receipt_000${n}_abcdefghijk` })) } }]) },
    }),
    booking: () => slotCampaign('booking', {
      id: 'camp_w_booking', tab: '가짜식당 예약리뷰', options: [{ key: '가짜식당 강남점', pay: 25000, over: { product_name: '가짜식당 강남점', unit_kind: 'product' } }],
      wo: { id: 'wo_w_booking', recruit_count: 10, review_fee: 5000, pay_amount: 100000, product_options_json: JSON.stringify([
        { name: '가짜식당 강남점', url: 'https://booking.naver.com/booking/6/bizes/000000', option_schema_version: 2, product_mode: 'none',
          base: { pay: 25000, count: 10, daily: 0, review_type_mix: [] }, options: [],
          booking: { pay_mode: 'refund', dates: [{ date: kstYmd(Date.now() + DAY), count: 5 }, { date: kstYmd(Date.now() + 2 * DAY), count: 5 }], review_deadline_days: 3, place_address: '서울 가짜구 가짜로 1' } }]) },
    }),
    qna: () => slotCampaign('qna', {
      id: 'camp_w_qna', tab: '가짜 문의 체험단',
      wo: { id: 'wo_w_qna', start_date: kstYmd(Date.now()), recruit_count: 8, daily_count: 8, review_fee: 2000, pay_amount: 0,
        product_options_json: JSON.stringify([{ name: '가짜 상품', option_schema_version: 2, product_mode: 'none', base: { count: 8, daily: 8, pay: 0, review_type_mix: [] }, options: [] }]) },
    }),
  };

  async function build(names) {
    const out = {};
    for (const n of names) {
      if (n === 'shared' || n === 'peer') {
        if (!out.shared) {
          out.shared = await seed.mkCampaign({ id: 'camp_w_shared', linked_sheet_id: 'wt_shared', linked_tab_name: '가짜 같은 탭' });
          out.peer = await builders.peer();
        }
      } else out[n] = await builders[n]();
    }
    return out;
  }

  /* 라우터 호출 — usePool 뒤에 require 해야 시험 풀을 잡는다 */
  const router = () => require('../../src/routes/campaign.routes');
  async function applyTo(camp, rv, body = {}, res = fx.fakeRes()) {
    const handle = fx.handlerOf(router(), 'post', '/:id/apply');
    let err = null;
    await handle({
      params: { id: camp.id }, query: {}, headers: {}, ip: '127.0.0.1', get: () => '',
      reviewer: { ownerReviewerId: rv.id, loginName: rv.name, loginPhone8: rv.phone8, loginKind: 'self' },
      body: { name: rv.name, phone: rv.phone, ...(camp.work_kind === 'booking' ? { bookingDate: kstYmd(Date.now() + DAY) } : {}),
        ...(camp.optionKey ? { optionKey: camp.optionKey } : {}), ...body },
    }, res, (e) => { err = e; });
    if (err) throw err;
    return res;
  }

  /* fn 이 도는 동안 DB 로 나간 문장 */
  async function record(fn) {
    state.log = [];
    try { const result = await fn(); return { result, log: state.log.map(s => s.replace(/\s+/g, ' ').trim()) }; }
    finally { state.log = null; }
  }

  return { real, pool, state, usage, q, seed, build, applyTo, record };
}

/* 잠금(FOR UPDATE) 뒤 ~ COMMIT 앞의 문장 */
function lockSection(log) {
  const a = log.findIndex(s => /^SELECT \* FROM recruit_campaigns WHERE id = \$1 FOR UPDATE$/.test(s));
  const b = log.indexOf('COMMIT', a + 1);
  return a < 0 || b < 0 ? null : log.slice(a + 1, b);
}

module.exports = { openApplyWorld, lockSection, kstYmd, DAY };
