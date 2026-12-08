/**
 * 구매캡처 결제금액 규칙(2026-12-07) — 작업 설정 칸 2개(배송비 조건[+금액] · 사전 협의 쿠폰)는 오더·공고 양방향 공유 칸(결정 287 필수 배송메세지가 본보기).
 *   ① 순수 — 비교에 들어간다 · 빈 값 = 미설정(fill 로 접힌다 — 필수 배송메세지와 달리 「결정」이 아니다) · 정규화 한 곳 · 공고 창 → 오더 계산 · 발행 프리필
 *   ② (PGTEST_URL) 진짜 PG + 실제 라우트: 접수 INSERT · 접수 뒤 원본 수정 · 인트라넷 → 공고 칸 · 공고 창 → 오더 · 칸을 모르는 옛 화면 = 유지 · 맞추기
 */
const assert = require('assert');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
if (process.env.PGTEST_URL) process.env.DATABASE_URL = process.env.PGTEST_URL;

const { productSummaryText } = require('../src/utils/orderProductSummary');
const SP = require('../src/services/sharedPatch.service');
const { compareOrderCampaign, projectOrderToCampaign, readCampaignShared, SCALAR_KEYS } = require('../src/utils/orderToCampaignProjection');
const E = require('../src/utils/campaignSharedEdit');
const { _woCampaignPrefill } = require('../src/utils/woCampaignPrefill.generated');
const { SHARED_FIELDS } = require('../src/utils/sharedFields');

const KEYS = ['shipping_fee_type', 'shipping_fee', 'agreed_coupon'];
const PRODUCTS = [{ name: '가짜 상품', url: 'https://www.coupang.com/vp/products/7', option_schema_version: 2, product_mode: 'none',
  base: { pay: 9000, count: 10, daily: 2, review_type_mix: [] }, options: [] }];
const diffKinds = (o, c, field) => compareOrderCampaign(o, c, []).filter(d => d.field === field).map(d => d.kind);

{
  for (const k of KEYS) {
    assert.ok(SCALAR_KEYS.includes(k), '비교 칸 ' + k);
    assert.ok(SP.PHASE3_SHARED_FIELDS.includes(k), '양방향 공유 칸 ' + k);
    assert.ok(SP.PUSH_VIEW_KEYS.includes(k), '인트라넷으로 보내는 칸 ' + k);
    for (const origin of ['intranet', 'reconcile', 'rw_admin', 'campaign']) assert.ok(SP.WRITABLE_BY_ORIGIN[origin].has(k), origin + ' 가 쓸 수 있는 칸 ' + k);
    const f = SHARED_FIELDS.find(x => x.key === k); assert.ok(f && f.owner === 'shared', '공유 칸 표 ' + k);
  }
  // 발행 프리필 = 저장 규칙(모르는 값은 미설정 · 금액은 유료일 때만)
  let pre = _woCampaignPrefill({ shipping_fee_type: 'paid', shipping_fee: '2500', agreed_coupon: 'has' });
  assert.deepStrictEqual([pre.shipping_fee_type, pre.shipping_fee, pre.agreed_coupon], ['paid', '2500', 'has']);
  pre = _woCampaignPrefill({ shipping_fee_type: 'free', shipping_fee: '2500', agreed_coupon: '있음' });
  assert.deepStrictEqual([pre.shipping_fee_type, pre.shipping_fee, pre.agreed_coupon], ['free', '', ''], '무료면 금액 버림 · 모르는 값 = 미설정');
  pre = _woCampaignPrefill({});
  assert.deepStrictEqual([pre.shipping_fee_type, pre.shipping_fee, pre.agreed_coupon], ['', '', ''], '칸이 없는 옛 오더 = 미설정');
  // 투영·읽기 = 같은 모양
  assert.deepStrictEqual([projectOrderToCampaign({ shipping_fee_type: 'paid', shipping_fee: '2,500', agreed_coupon: 'none' }).shipping_fee], ['2500']);
  const r = readCampaignShared({ shipping_fee_type: 'paid', shipping_fee: '2500', agreed_coupon: 'has' });
  assert.deepStrictEqual([r.shipping_fee_type, r.shipping_fee, r.agreed_coupon], ['paid', '2500', 'has']);
  // 비교: 같으면 차이 없음 · 빈 값 vs 값 = fill(미설정은 「모름」이라 충돌이 아니다) · 둘 다 값이면 diff
  assert.deepStrictEqual(diffKinds({ shipping_fee_type: 'free' }, { shipping_fee_type: 'free' }, 'shipping_fee_type'), []);
  assert.deepStrictEqual(diffKinds({}, {}, 'shipping_fee_type'), [], '둘 다 미설정(기존 작업 전부)은 차이 0');
  assert.deepStrictEqual(diffKinds({ shipping_fee_type: '' }, { shipping_fee_type: 'free' }, 'shipping_fee_type'), ['fill'], '오더 미설정 + 공고만 값 = fill');
  assert.deepStrictEqual(diffKinds({ shipping_fee_type: 'free' }, { shipping_fee_type: '' }, 'shipping_fee_type'), ['diff'], '오더에만 값 = 다름');
  assert.deepStrictEqual(diffKinds({ agreed_coupon: 'has' }, { agreed_coupon: 'none' }, 'agreed_coupon'), ['diff']);
  assert.deepStrictEqual(diffKinds({ shipping_fee_type: 'paid', shipping_fee: '2500' }, { shipping_fee_type: 'paid', shipping_fee: '2,500' }, 'shipping_fee'), [], '금액 표기 차이(2500 vs 2,500)는 같은 값');
  // 공고 창 → 오더
  const base = { shipping_fee_type: 'free', shipping_fee: '', agreed_coupon: '' };
  let p = E.planCampaignSharedEdit({ baseState: base, camp: {}, body: { shipping_fee_type: 'paid', shipping_fee: '2,500' } });
  assert.deepStrictEqual(p.mine, { shipping_fee_type: 'paid', shipping_fee: '2500' }, JSON.stringify(p)); assert.deepStrictEqual(p.unmappable, []);
  p = E.planCampaignSharedEdit({ baseState: base, camp: {}, body: { shipping_fee_type: 'free', shipping_fee: '', agreed_coupon: '' } });
  assert.deepStrictEqual(p.mine, {}, '같은 값 = 바뀐 것 없음');
  p = E.planCampaignSharedEdit({ baseState: { shipping_fee_type: 'paid', shipping_fee: '2500' }, camp: {}, body: { shipping_fee_type: 'free', shipping_fee: '2500' } });
  assert.deepStrictEqual(p.mine, { shipping_fee_type: 'free', shipping_fee: '' }, '무료로 바꾸면 금액도 비운다(무료인데 금액이 남지 않게)');
  p = E.planCampaignSharedEdit({ baseState: base, camp: {}, body: { title: '칸 없는 화면' } });
  assert.deepStrictEqual(p.mine, {}, '칸을 안 보낸 화면 = 유지');
  p = E.planCampaignSharedEdit({ baseState: { agreed_coupon: 'has' }, camp: {}, body: { agreed_coupon: '' } });
  assert.deepStrictEqual(p.mine, { agreed_coupon: '' }, '미설정으로 되돌리기');
  p = E.planCampaignSharedEdit({ baseState: base, camp: {}, body: { agreed_coupon: '있음' } });
  assert.deepStrictEqual(p.mine, {}, '모르는 값 = 미설정 = 바뀐 것 없음(없던 값을 꾸며 넣지 않는다)');
  assert.deepStrictEqual(E.driftFromCampaign({ agreed_coupon: 'has' }, { agreed_coupon: 'none' }), ['사전 협의 쿠폰'], '옛 화면(기준 없음) = 거부');
}
// Codex 리뷰(인트라넷 PR #944) — 배송비 금액 칸 step: 100 단위면 2,750원이 브라우저 검사(checkValidity)에서 걸려 저장 전체가 막힌다 → 1원 단위
{
  const html = require('fs').readFileSync(require('path').join(__dirname, '../../frontend/js/recruit-modal.js'), 'utf8');
  const input = (html.match(/<input id="rf_shipping_fee"[^>]*>/) || [''])[0];
  assert.ok(input, '배송비 금액 칸이 있다');
  assert.match(input, /step="1"/); assert.doesNotMatch(input, /step="100"/);
}
console.log('bidirShippingCoupon: static passed');

async function pg() {
  process.env.ORDER_INTAKE_KEY = 'test-intake';
  const jwt = require('jsonwebtoken');
  const app = require('../src/app');
  const pool = require('../src/db/pool');
  const sw = require('../src/utils/bidirSwitch');
  const R = require('../src/services/sharedReconcile.service');
  const { linkSharedOrder, applySharedPatch, readSharedState } = SP;
  const srv = app.listen(0);
  const port = srv.address().port;
  const stamp = Date.now();
  const admin = { authorization: 'Bearer ' + jwt.sign({ id: 'admin_t', role: 'admin', name: '시험관리자' }, process.env.JWT_SECRET) };
  const call = async (method, p, body, headers = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { 'content-type': 'application/json', 'x-intake-key': 'test-intake', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  const setSwitch = async (v) => {
    await pool.query(`INSERT INTO app_settings (key, value) VALUES ('bidir_sync', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [v]);
    sw._resetBidirSwitchCacheForTest();
  };
  const sids = [], camps = [];
  /** 인트라넷 오더 + 공고(옵션 없음) — link=false 면 연결하지 않는다(맞추기 대상). */
  const setup = async (tag, { orderSet = {}, campSet = {}, link = true } = {}) => {
    const sid = `ro_ship_${tag}_${stamp}`; sids.push(sid);
    const camp = `camp_ship_${tag}_${stamp}`; camps.push(camp);
    const json = JSON.stringify(PRODUCTS);
    const r = await call('POST', '/api/order/intake', {
      source_system: 'inadd_intranet', source_review_order_id: sid, source_revision: 1, idempotency_key: `${sid}:1:a`,
      title: '가짜 배송비 쿠폰 ' + tag, recruit_count: 10, daily_count: 2, review_fee: 1000, purchase_time: '13:00 ~ 18:00',
      review_guide: '[리뷰등록 가이드]\n사진 3장', special_notes: '주의 없음', product_url: 'https://www.coupang.com/vp/products/7',
      inflow_type: 'link', purchase_channel: '쿠팡', delivery_type: '실배송', review_type: '포토', skip_weekends: false, requester_name: '가짜AE',
      ...orderSet, product_options_json: json, product_option: productSummaryText(json), pay_amount: 90000 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const w = (await pool.query('SELECT * FROM work_orders WHERE source_review_order_id = $1', [sid])).rows[0];
    for (const k of KEYS) assert.equal(w[k], String((orderSet[k] !== undefined ? (k === 'shipping_fee' && orderSet.shipping_fee_type !== 'paid' ? '' : orderSet[k]) : '')), '접수가 오더 칸에 담는다 ' + k);
    const proj = projectOrderToCampaign(w);
    const pre = _woCampaignPrefill(JSON.parse(JSON.stringify(w)));
    await pool.query(
      `INSERT INTO recruit_campaigns (id, title, source_work_order_id, recruit_total, review_fee, time_range, window_start, window_end,
         delivery_type, review_type, work_kind, skip_weekends, channel, channel_custom, landing_url, thumbnail_url, daily_limit, participation_mode, status, work_detail,
         shipping_fee_type, shipping_fee, agreed_coupon)
       VALUES ($1, '가짜 공고', $2, $3, $4, $5, '13:00', '18:00', $6, $7, 'review', $8, $9, '', $10, $11, $12, TRUE, 'active', $13::jsonb, $14, $15, $16)`,
      [camp, w.id, Number(proj.recruit_total), Number(proj.review_fee), pre.time_range, proj.delivery_type, proj.review_type,
        proj.skip_weekends === '1', proj.channel, proj.landing_url, proj.thumbnail_url, Number(proj.daily_limit) || 1,
        JSON.stringify({ inflowType: 'link', reviewGuide: pre.wd_review, specialNotes: pre.wd_notes, reviewGuideImages: [], specialNotesImages: [], productLines: pre.wd_product }),
        campSet.shipping_fee_type || '', campSet.shipping_fee || '', campSet.agreed_coupon || '']);
    await pool.query('UPDATE work_orders SET linked_campaign_id = $2 WHERE id = $1', [w.id, camp]);
    if (link) {
      const ln = await linkSharedOrder({ workOrderId: w.id, actor: '시험' });
      assert.equal(ln.body.state, 'on', JSON.stringify(ln.body));
    }
    const wo = async () => (await pool.query('SELECT * FROM work_orders WHERE id = $1', [w.id])).rows[0];
    const cRow = async () => (await pool.query('SELECT * FROM recruit_campaigns WHERE id = $1', [camp])).rows[0];
    const intranet = async (patch) => {
      const cur = await wo();
      return applySharedPatch({ workOrderId: w.id, mine: { ...readSharedState(cur), ...patch }, baseVersion: Number(cur.sync_version), origin: 'intranet', actor: '인트라넷',
        conflictPolicy: 'last_writer', moneyCapable: true, guideCapable: true, countsCapable: true, weekendsCapable: true });
    };
    return { sid, camp, w, wo, cRow, intranet };
  };
  const openBody = async (camp) => {
    const dd = await call('GET', `/api/campaign/admin/${camp}`, null, admin);
    const c0 = dd.body.data;
    return { title: c0.title, review_fee: c0.review_fee, max_slots: c0.max_slots, sort_order: c0.sort_order, deadline: c0.deadline,
      work_detail: { ...c0.work_detail }, thumbnail_url: c0.thumbnail_url, time_range: c0.time_range, landing_url: c0.landing_url,
      channel: c0.channel, channel_custom: c0.channel_custom || '', window_start: String(c0.window_start || '').slice(0, 5), window_end: String(c0.window_end || '').slice(0, 5),
      recruit_total: c0.recruit_total, daily_limit: c0.daily_limit, skip_weekends: c0.skip_weekends === true,
      shipping_fee_type: c0.shipping_fee_type, shipping_fee: c0.shipping_fee, agreed_coupon: c0.agreed_coupon,
      bidir_base_sync_version: dd.body.bidir ? dd.body.bidir.sync_version : undefined };
  };
  const outbox = async (woId) => (await pool.query(`SELECT count(*)::int n FROM shared_sync_outbox WHERE work_order_id = $1`, [woId])).rows[0].n;
  const prevSetting = (await pool.query(`SELECT value FROM app_settings WHERE key = 'bidir_sync'`)).rows[0];
  const set3 = r => [r.shipping_fee_type, r.shipping_fee, r.agreed_coupon];
  try {
    await setSwitch('{"in2rw":"apply","push":"on","campaign_edit":"on"}');
    // ── ⓪ 접수: 칸을 모르는 옛 인트라넷(미전송) = 빈 값 · 새 인트라넷 = 담는다 ──
    const Z = await setup('z');
    assert.deepStrictEqual(set3(await Z.wo()), ['', '', ''], '미전송 = 미설정'); assert.deepStrictEqual(set3(await Z.cRow()), ['', '', '']);
    const Y = await setup('y', { orderSet: { shipping_fee_type: 'paid', shipping_fee: 2500, agreed_coupon: 'has' }, link: false });
    assert.deepStrictEqual(set3(await Y.wo()), ['paid', '2500', 'has'], '접수가 오더 칸에 담는다(금액은 TEXT)');

    // ── 연결된 작업 ──
    const A = await setup('a');
    // ① 인트라넷 → 공고 칸
    let r = await A.intranet({ shipping_fee_type: 'paid', shipping_fee: '2500', agreed_coupon: 'has' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok((r.body.campaign_applied || []).includes('shipping_coupon'), JSON.stringify(r.body));
    assert.deepStrictEqual(set3(await A.wo()), ['paid', '2500', 'has']);
    assert.deepStrictEqual(set3(await A.cRow()), ['paid', '2500', 'has'], '구매양식 판독이 읽는 공고 칸');
    // 판독이 읽는 곳(loadSettings)이 그 값을 그대로 본다
    const CP = require('../src/services/capturePayment.service');
    assert.deepStrictEqual(await CP.loadSettings({ campaignId: A.camp, db: pool }), { shippingType: 'paid', shippingFee: 2500, agreedCoupon: 'has' });
    // 무료로 바꾸면 금액도 비워진다(양쪽)
    r = await A.intranet({ shipping_fee_type: 'free', shipping_fee: '', agreed_coupon: 'has' });
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepStrictEqual(set3(await A.cRow()), ['free', '', 'has']);
    // 미설정으로 되돌리기도 따라간다
    r = await A.intranet({ shipping_fee_type: '', shipping_fee: '', agreed_coupon: '' });
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepStrictEqual(set3(await A.cRow()), ['', '', '']);
    r = await A.intranet({ shipping_fee_type: 'paid', shipping_fee: '3000', agreed_coupon: 'none' });
    assert.deepStrictEqual(set3(await A.cRow()), ['paid', '3000', 'none']);

    // ② 공고 창 → 오더 · 인트라넷으로 보낼 거리
    const ob0 = await outbox(A.w.id);
    let eb = await openBody(A.camp);
    assert.deepStrictEqual([eb.shipping_fee_type, eb.shipping_fee, eb.agreed_coupon], ['paid', '3000', 'none'], '창은 공고 값으로 열린다');
    eb.shipping_fee_type = 'free'; eb.shipping_fee = ''; eb.agreed_coupon = 'has';
    r = await call('PUT', `/api/campaign/admin/${A.camp}`, eb, admin);
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.notEqual(r.body.ok, false, JSON.stringify(r.body));
    assert.ok(r.body.shared && r.body.shared.changed.includes('배송비 조건') && r.body.shared.changed.includes('사전 협의 쿠폰'), JSON.stringify(r.body.shared));
    assert.deepStrictEqual(set3(await A.wo()), ['free', '', 'has'], '오더도 바뀐다');
    assert.deepStrictEqual(set3(await A.cRow()), ['free', '', 'has'], '공고 칸 = 오더 값');
    assert.equal(r.body.requiredMemoWarning, undefined);
    assert.ok(await outbox(A.w.id) > ob0, '인트라넷으로 보낼 거리');
    // 인트라넷이 가져갈 view 에 새 칸이 실린다(수정 창이 리뷰웹 값으로 열린다)
    const view = SP.readSharedState(await A.wo());
    for (const k of KEYS) assert.ok(Object.prototype.hasOwnProperty.call(view, k) && SP.PUSH_VIEW_KEYS.includes(k), '푸시 view 에 ' + k);
    // 같은 값 다시 저장 = 공유 저장 없음
    eb = await openBody(A.camp);
    const v1 = Number((await A.wo()).sync_version);
    r = await call('PUT', `/api/campaign/admin/${A.camp}`, eb, admin);
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.shared, undefined, '그대로 = 공유 저장 없음');
    assert.equal(Number((await A.wo()).sync_version), v1);
    // ③ 배포 스큐: 칸이 없는 옛 공고 창(미전송) = 공고·오더 그대로 · 409 없음
    eb = await openBody(A.camp); for (const k of KEYS) delete eb[k]; eb.title = '제목만';
    r = await call('PUT', `/api/campaign/admin/${A.camp}`, eb, admin);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(set3(await A.cRow()), ['free', '', 'has']); assert.deepStrictEqual(set3(await A.wo()), ['free', '', 'has']);
    // ④ 배포 스큐: 칸을 모르는 인트라넷의 원본 수정(미전송) = 설정을 지우지 않는다 — 접수 뒤(연결·게시 뒤)에도
    const cur = await A.wo();
    r = await call('PUT', `/api/order/intake/source/${A.sid}`, {
      source_system: 'inadd_intranet', source_review_order_id: A.sid, source_revision: Number(cur.source_revision) + 1, idempotency_key: `${A.sid}:${Number(cur.source_revision) + 1}:b`,
      title: cur.title, recruit_count: cur.recruit_count, daily_count: cur.daily_count, review_fee: cur.review_fee, purchase_time: cur.purchase_time,
      review_guide: cur.review_guide, special_notes: cur.special_notes, product_url: cur.product_url, inflow_type: cur.inflow_type, purchase_channel: cur.purchase_channel,
      delivery_type: cur.delivery_type, review_type: cur.review_type, skip_weekends: false, requester_name: '가짜AE',
      product_options_json: cur.product_options_json, product_option: cur.product_option, pay_amount: cur.pay_amount,
      bidir: { base_sync_version: Number(cur.sync_version) } }, {});
    assert.equal(r.status, 200, '칸을 모르는 옛 인트라넷 수정: ' + JSON.stringify(r.body));
    assert.deepStrictEqual(set3(await A.wo()), ['free', '', 'has'], '미전송 = 유지(배포 순서와 무관)');
    assert.deepStrictEqual(set3(await A.cRow()), ['free', '', 'has']);
    // ⑤ 새 인트라넷의 원본 수정(접수 뒤에도 고칠 수 있다) — 보냈을 때만 바뀐다 · 공고 칸까지 따라간다
    const cur2 = await A.wo();
    const edit = (extra, tag) => call('PUT', `/api/order/intake/source/${A.sid}`, {
      source_system: 'inadd_intranet', source_review_order_id: A.sid, source_revision: Number(cur2.source_revision) + tag, idempotency_key: `${A.sid}:${Number(cur2.source_revision) + tag}:c`,
      title: cur2.title, recruit_count: cur2.recruit_count, daily_count: cur2.daily_count, review_fee: cur2.review_fee, purchase_time: cur2.purchase_time,
      review_guide: cur2.review_guide, special_notes: cur2.special_notes, product_url: cur2.product_url, inflow_type: cur2.inflow_type, purchase_channel: cur2.purchase_channel,
      delivery_type: cur2.delivery_type, review_type: cur2.review_type, skip_weekends: false, requester_name: '가짜AE',
      product_options_json: cur2.product_options_json, product_option: cur2.product_option, pay_amount: cur2.pay_amount,
      bidir: { base_sync_version: Number(cur2.sync_version) }, ...extra }, {});
    r = await edit({ shipping_fee_type: 'paid', shipping_fee: 2800, agreed_coupon: 'none' }, 1);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(set3(await A.wo()), ['paid', '2800', 'none'], '접수 뒤 원본 수정이 설정을 고친다');
    // ⑤-2 칸별 지움(Codex 리뷰 2) — 쿠폰 칸만 실려 와도(배송 종류 키 없이) 쿠폰만 미설정으로 지워지고 배송 칸은 그대로 · 공고 칸까지 따라간다 · 반대 방향도 같다
    let e2n = 0;
    const edit2 = async (extra) => {
      const c = await A.wo(); const rev = Number(c.source_revision) + 1;
      return call('PUT', `/api/order/intake/source/${A.sid}`, {
        source_system: 'inadd_intranet', source_review_order_id: A.sid, source_revision: rev, idempotency_key: `${A.sid}:${rev}:d${++e2n}`,
        title: c.title, recruit_count: c.recruit_count, daily_count: c.daily_count, review_fee: c.review_fee, purchase_time: c.purchase_time,
        review_guide: c.review_guide, special_notes: c.special_notes, product_url: c.product_url, inflow_type: c.inflow_type, purchase_channel: c.purchase_channel,
        delivery_type: c.delivery_type, review_type: c.review_type, skip_weekends: false, requester_name: '가짜AE',
        product_options_json: c.product_options_json, product_option: c.product_option, pay_amount: c.pay_amount,
        bidir: { base_sync_version: Number(c.sync_version) }, ...extra }, {});
    };
    r = await edit2({ agreed_coupon: '' });
    assert.equal(r.status, 200, '쿠폰만 지움: ' + JSON.stringify(r.body));
    assert.deepStrictEqual(set3(await A.wo()), ['paid', '2800', ''], '쿠폰만 미설정으로 — 배송 칸은 유지');
    assert.deepStrictEqual(set3(await A.cRow()), ['paid', '2800', ''], '공고 칸도 따라간다(배송 칸 유지)');
    r = await edit2({ agreed_coupon: 'has' }); assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await edit2({ shipping_fee_type: '', shipping_fee: '' });
    assert.equal(r.status, 200, '배송만 지움: ' + JSON.stringify(r.body));
    assert.deepStrictEqual(set3(await A.wo()), ['', '', 'has'], '배송만 미설정으로 — 쿠폰 칸은 유지');
    assert.deepStrictEqual(set3(await A.cRow()), ['', '', 'has']);
    r = await edit2({ shipping_fee_type: 'paid', shipping_fee: 2800, agreed_coupon: 'none' }); assert.equal(r.status, 200, JSON.stringify(r.body));

    // ── 연결 전 값이 다른 작업 = 맞추기 ──
    const B = await setup('b', { orderSet: { shipping_fee_type: 'free' }, campSet: {}, link: false });
    let ln = await linkSharedOrder({ workOrderId: B.w.id, actor: '시험' });
    assert.notEqual(ln.body.state, 'on', '오더에만 값이 있으면 자동 연결하지 않는다: ' + JSON.stringify(ln.body));
    const item = async (wo) => (await R.listReconcile(pool)).items.find(x => x.workOrderId === wo);
    let it = await item(B.w.id);
    assert.ok(it, '맞추기 목록에 나온다');
    const f = it.fields.find(x => x.id === 'shipping_fee_type');
    assert.ok(f && f.label === '배송비 조건', JSON.stringify(it.fields));
    r = await R.reconcileSharedOrder({ workOrderId: B.w.id, picks: { shipping_fee_type: 'order' }, fingerprint: it.fingerprint, actor: '시험' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(set3(await B.cRow()), ['free', '', ''], '오더 쪽으로 = 공고 칸이 오더 값'); assert.equal((await B.wo()).bidir_state, 'on');

    const C = await setup('c', { orderSet: {}, campSet: { shipping_fee_type: 'paid', shipping_fee: '2500', agreed_coupon: 'has' }, link: false });
    ln = await linkSharedOrder({ workOrderId: C.w.id, actor: '시험' });
    it = await item(C.w.id);
    if (it) {
      const ids = it.fields.map(x => x.id);
      assert.ok(ids.includes('shipping_fee_type') || ln.body.state === 'on', '맞추기 목록 또는 자동 연결: ' + JSON.stringify(ln.body));
    }
    console.log('bidirShippingCoupon: pg passed');
  } finally {
    if (prevSetting) await pool.query(`UPDATE app_settings SET value = $1 WHERE key = 'bidir_sync'`, [prevSetting.value]);
    else await pool.query(`DELETE FROM app_settings WHERE key = 'bidir_sync'`);
    for (const c of camps) await pool.query('DELETE FROM recruit_campaigns WHERE id = $1', [c]);
    for (const s of sids) {
      const ids = (await pool.query('SELECT id FROM work_orders WHERE source_review_order_id = $1', [s])).rows.map(x => x.id);
      for (const id of ids) {
        for (const t of ['shared_sync_outbox', 'work_order_shared_snapshots']) await pool.query(`DELETE FROM ${t} WHERE work_order_id = $1`, [id]).catch(() => {});
        await pool.query('DELETE FROM work_orders WHERE id = $1', [id]);
      }
    }
    srv.close();
    await pool.end().catch(() => {});
  }
}

if (process.env.PGTEST_URL) pg().catch(e => { console.error(e); process.exit(1); });
