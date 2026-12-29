'use strict';
/**
 * priceChangeAlert.test.js — 결정 549: 쿠팡 가격 변동(500원 이상 · 같은 금액 다른 리뷰어 2명)을 직원·AE 가 바로 안다 (사용자 확정 2026-12-30)
 *   A. 순수 판정(priceChange · detectPriceChange — 쓰기 0 · fail-open)
 *   B. 세기·알림·AE 처리메모(PGlite + 저장소 migrations · 인트라넷 웹훅은 가짜)
 *   C. 제출 배선(라우트 조각 실행) + 실제 제출 라우트(PGlite) — 리뷰어 응답·접수·🚩 불변
 *   D. 돌려보낸 오더 자동 삭제 시점은 이 메모로 바뀌지 않는다(결정 529)
 * 실행: node tests/priceChangeAlert.test.js  (외부 연결 0)
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');

const SERVER = path.join(__dirname, '..');
const HOOK = 'http://intranet.invalid/memo-hook';
process.env.JWT_SECRET = 'test-price-change';
process.env.ORDER_LEDGER_WRITE_ENABLED = 'true';
process.env.INTRANET_MEMO_WEBHOOK_URL = HOOK;
process.env.INTRANET_WEBHOOK_KEY = 'fake-key';
delete process.env.CAMPAIGN_PRICE_REPORT;
delete process.env.PRICE_ALERT_AE_NOTICE;
delete process.env.CAPTURE_PRICE_CHECK;

// 인트라넷 웹훅만 가로챈다(로컬 시험 서버 호출은 그대로)
const realFetch = global.fetch;
const sent = [];
let hookOk = true;
global.fetch = async (url, opts) => {
  if (String(url) !== HOOK) return realFetch(url, opts);
  sent.push(JSON.parse(opts.body));
  return { ok: hookOk, status: hookOk ? 200 : 500 };
};

(async () => {
  let passed = 0;
  const t = async (name, fn) => { await fn(); passed++; console.log('PASS ' + name); };

  const db = new PGlite();
  for (const f of fs.readdirSync(path.join(SERVER, 'migrations')).filter(n => n.endsWith('.sql')).sort()) {
    try { await db.exec(fs.readFileSync(path.join(SERVER, 'migrations', f), 'utf8')); } catch (_) { /* 확장(pg_trgm 등) */ }
  }
  const query = async (sql, params) => {
    const r = await db.query(sql, params || []);
    return { rows: r.rows, rowCount: r.affectedRows || r.rows.length };
  };
  // 트랜잭션은 한 번에 하나(공고 행 잠금 흉내 — PGlite 는 연결이 하나다)
  let tail = Promise.resolve();
  const connect = async () => {
    let done; const prev = tail; tail = new Promise(r => { done = r; });
    await prev;
    return { query, release() { done(); } };
  };
  const pool = { query, connect, on() {}, end: async () => {} };
  const poolPath = require.resolve(path.join(SERVER, 'src/db/pool'));
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };

  const cpc = require('../src/services/capturePriceCheck.service');
  const svc = require('../src/services/campaignPriceReport.service');
  const one = async (sql, p) => (await query(sql, p)).rows[0];
  const all = async (sql, p) => (await query(sql, p)).rows;

  // ── A. 판정 ──
  const PC = (o) => cpc.priceChange({ kind: 'coupang', expected: 18620, paid: 20900, typed: 20900, item: '', ...o });
  await t('판정: 쿠팡 500원 이상이면 비싸도 싸도 센다 · 499원은 아니다 · 쿠팡 밖은 보지 않는다', async () => {
    assert.strictEqual(cpc.COUPANG_CHANGE_WON, 500);
    assert.deepStrictEqual(PC({}), { expected: 18620, paid: 20900 });
    assert.deepStrictEqual(PC({ paid: 19120, typed: '' }), { expected: 18620, paid: 19120 }, '500원');
    assert.strictEqual(PC({ paid: 19119, typed: '' }), null, '499원');
    assert.deepStrictEqual(PC({ paid: 18120, typed: '' }), { expected: 18620, paid: 18120 }, '싸진 경우');
    assert.strictEqual(PC({ paid: 18121, typed: '' }), null);
    assert.deepStrictEqual(PC({ expected: '14,530', paid: '15,260', typed: '15,260' }), { expected: 14530, paid: 15260 }, '+5%');
    for (const kind of ['other', '', undefined]) assert.strictEqual(PC({ kind }), null, String(kind));
    for (const o of [{ expected: 0 }, { paid: 0 }, { expected: '' }, { paid: null }]) assert.strictEqual(PC(o), null);
  });
  await t('판정: 양식 금액 = 공고 금액이면 아니다(319 개정) · 상품금액이 공고와 500원 안이면 배송비 차이 · 700원 오른 상품금액은 센다', async () => {
    assert.strictEqual(PC({ typed: '18,620' }), null);
    assert.strictEqual(PC({ paid: 21120, typed: 21120, item: 18620 }), null, '배송비만 다름');
    assert.strictEqual(PC({ paid: 21619, typed: '', item: 19119 }), null, '상품금액 499원');
    assert.deepStrictEqual(PC({ paid: 21620, typed: '', item: 19120 }), { expected: 18620, paid: 21620 }, '상품금액 500원');
    assert.deepStrictEqual(PC({ paid: 21820, typed: '', item: 19320 }), { expected: 18620, paid: 21820 }, '상품금액 700원 — itemMatchesExpected(1,000원) 로 거르면 놓친다');
    assert.strictEqual(PC({ paid: 18620, typed: '', item: 17000 }), null, '결제금액이 공고 금액이면 변동 아님');
  });

  const stub = (channel, pay, seen = []) => ({
    query: async (sql) => {
      seen.push(sql);
      assert.ok(!/\b(UPDATE|INSERT|DELETE)\b/i.test(sql), '판정은 쓰기 0');
      return { rows: /FROM recruit_campaigns/.test(sql) ? [{ channel, pl: `가짜 - 결제금액 ${pay}원`, pay: null }] : [] };
    },
  });
  const HOLD = (o = {}) => ({ verified: true, campaignId: 'x', ...o });
  await t('detectPriceChange: 캡처 금액 우선 · 없으면 적은 금액 · 모름·실패·스위치·미검증·접수됨·개수 단계 = null', async () => {
    const run = (o = {}) => cpc.detectPriceChange({ holdCtx: HOLD(), capturePrice: '20,900', typedPrice: '20900', db: stub('쿠팡', '18,620'), ...o });
    assert.deepStrictEqual(await run(), { expected: 18620, paid: 20900 });
    assert.deepStrictEqual(await run({ capturePrice: '', typedPrice: '20,900' }), { expected: 18620, paid: 20900 });
    assert.deepStrictEqual(await run({ typedPrice: '1' }), { expected: 18620, paid: 20900 });
    assert.strictEqual(await run({ typedPrice: '18620' }), null);
    assert.strictEqual(await run({ captureItemPrice: '18,620' }), null);
    assert.strictEqual(await run({ capturePrice: '', typedPrice: '' }), null);
    assert.strictEqual(await run({ holdCtx: null }), null);
    assert.strictEqual(await run({ holdCtx: HOLD({ verified: false }) }), null);
    assert.strictEqual(await run({ holdCtx: HOLD({ doneKind: 'confirmed' }) }), null);
    assert.strictEqual(await run({ holdCtx: HOLD({ qtyTierAmount: 18620 }) }), null);
    assert.strictEqual(await run({ db: stub('네이버', '18,620') }), null);
    assert.strictEqual(await run({ db: stub('', '18,620') }), null);
    assert.strictEqual(await run({ db: { query: async () => { throw new Error('db down'); } } }), null);
    process.env.CAPTURE_PRICE_CHECK = '0';
    assert.strictEqual(await run(), null);
    delete process.env.CAPTURE_PRICE_CHECK;
  });
  await t('기존 판정은 그대로 — 쿠팡 +12%·+5% 는 막지도 🚩 를 달지도 않는다', async () => {
    for (const [expected, paid] of [[18620, 20900], [14530, 15260]]) {
      assert.deepStrictEqual(cpc.judge({ kind: 'coupang', expected, paid }), { action: 'none' });
      assert.deepStrictEqual(cpc.decideForExpected({ channel: '쿠팡', expected, capturePrice: paid }), { action: 'none' });
      assert.deepStrictEqual(await cpc.decideAtSubmit({ holdCtx: HOLD(), capturePrice: paid, db: stub('쿠팡', expected) }), { action: 'none' });
    }
  });

  // ── B. 세기·알림·AE 메모 ──
  let n = 0;
  const camp = async ({ pay = 18620, channel = '쿠팡', creator = '가짜AE', order = true, title = '가짜 핫팩' } = {}) => {
    const i = ++n, cid = `camp_pca_${i}`, wo = order ? `wo_pca_${i}` : null;
    if (wo) await query(`INSERT INTO work_orders (id, title, status, created_by) VALUES ($1, '가짜 오더', 'done', $2)`, [wo, creator]);
    await query(`INSERT INTO recruit_campaigns (id, title, channel, work_detail, source_work_order_id) VALUES ($1, $2, $3, $4::jsonb, $5)`,
      [cid, title, channel, JSON.stringify({ productLines: `가짜 상품 - 결제금액 ${pay.toLocaleString('en-US')}원`, payAmount: pay }), wo]);
    return { cid, wo };
  };
  let m = 0;
  const order = async (cid, optKey = null, orderer = '홍길동', phone = '010-9999-8888') => {
    const i = ++m;
    const o = await one(
      `INSERT INTO order_submissions (sheet_id, tab_name, orderer, phone, order_num, selected_opt_key)
       VALUES ($1, $1, $2, $3, $4, $5) RETURNING id`, ['campaign:' + cid, orderer, phone, `SECRET-ORDER-${i}`, optKey]);
    return String(o.id);
  };
  const buy = async (cid, phone8, paid, expected = 18620, optKey = null) => {
    const orderSubmissionId = await order(cid, optKey);
    const r = await svc.recordPriceReport({ orderSubmissionId, phone8, change: { expected, paid }, pool });
    await svc._flushAeNotices();
    return { ...r, orderSubmissionId };
  };
  const direct = async (cid, phone8, orderSubmissionId) => {
    const r = await svc.recordPriceReport({ orderSubmissionId: orderSubmissionId || await order(cid), phone8, pool });
    await svc._flushAeNotices();
    return r;
  };
  // 🚩 신고 — 결제금액 차이로 접수된 주문(submit.routes 가 capture_flags 의 금액을 넘긴다)
  const flag = async (cid, phone8, paid, expected = 18620) => {
    const orderSubmissionId = await order(cid);
    const r = await svc.recordPriceReport({ orderSubmissionId, phone8, flagged: { expected, paid }, pool });
    await svc._flushAeNotices();
    return { ...r, orderSubmissionId };
  };
  const alerts = (cid) => all(`SELECT * FROM campaign_price_alerts WHERE campaign_id = $1 ORDER BY id`, [cid]);
  const open = async (cid) => (await alerts(cid)).filter(a => !a.resolved_at);
  const reports = (cid) => all(`SELECT * FROM campaign_price_reports WHERE campaign_id = $1 ORDER BY id`, [cid]);
  const memos = (wo) => sent.filter(s => s.order_id === wo);
  const resolve = (id, action, amount) => svc.resolveAlert({ id, action, amount, by: '관리자갑', pool });
  const logOf = async (wo) => JSON.parse((await one(`SELECT memo_log FROM work_orders WHERE id = $1`, [wo])).memo_log || '[]');

  await t('1. 18,620 → 20,900 두 사람 = 알림 1개(seen 20,900) · AE 메모 1번 · 세 번째 사람은 알림 그대로·메모 추가 0', async () => {
    const { cid, wo } = await camp();
    let r = await buy(cid, '11110001', 20900);
    assert.deepStrictEqual([r.action, r.reporters], ['reported', 1]);
    assert.strictEqual(memos(wo).length, 0);
    r = await buy(cid, '11110002', 20900);
    assert.deepStrictEqual([r.action, r.reporters], ['alerted', 2]);
    let a = await open(cid);
    assert.deepStrictEqual([a.length, a[0].seen_amount, a[0].report_count, !!a[0].ae_notified_at], [1, 20900, 2, true]);
    const got = memos(wo);
    assert.strictEqual(got.length, 1);
    assert.deepStrictEqual([got[0].requester_name, got[0].sent_by, got[0].status, got[0].title], ['가짜AE', '리뷰웹 자동알림', 'done', '가짜 오더']);
    assert.strictEqual(got[0].memo, '[가격 변동] "가짜 핫팩" 실제 결제금액이 공고와 달라요. 공고 18,620원 → 실제 결제 20,900원 (리뷰어 2명). 스토어 가격을 확인해 주세요.');
    const log = await logOf(wo);
    assert.deepStrictEqual([log.length, log[0].kind, log[0].delivered, log[0].by, log[0].memo], [1, 'price_alert', true, '리뷰웹 자동알림', got[0].memo]);
    assert.ok(Number.isFinite(Date.parse(log[0].at)));
    await buy(cid, '11110003', 20900);
    a = await open(cid);
    assert.deepStrictEqual([a.length, a[0].report_count, memos(wo).length], [1, 3, 1]);
    const rep = await reports(cid);
    assert.deepStrictEqual(rep.map(x => [x.source, x.expected_amount, x.paid_amount]), Array(3).fill(['change', 18620, 20900]));
    assert.strictEqual((await one(`SELECT work_detail->>'payAmount' AS p FROM recruit_campaigns WHERE id = $1`, [cid])).p, '18620', '공고 금액은 자동으로 바뀌지 않는다');
  });

  await t('2. 14,530 → 15,260(+5%) 두 사람 = 알림 · 싸진 경우도 알림', async () => {
    for (const [pay, paid] of [[14530, 15260], [15260, 14530]]) {
      const { cid, wo } = await camp({ pay });
      await buy(cid, '12000001', paid, pay); await buy(cid, '12000002', paid, pay);
      assert.deepStrictEqual((await open(cid)).map(a => a.seen_amount), [paid]);
      assert.strictEqual(memos(wo).length, 1);
    }
  });

  await t('4. 서로 다른 금액 두 명 = 알림 없음 · 같은 사람 두 주문 = 알림 없음 · 직접 신고 1명 + 변동 1명 = 알림', async () => {
    const a = await camp();
    await buy(a.cid, '41000001', 20900);
    const r = await buy(a.cid, '41000002', 19900);
    assert.deepStrictEqual([r.action, r.reporters], ['reported', 1]);
    assert.deepStrictEqual([(await alerts(a.cid)).length, memos(a.wo).length], [0, 0]);
    const b = await camp();
    await buy(b.cid, '42000001', 20900); await buy(b.cid, '42000001', 20900);
    assert.strictEqual((await alerts(b.cid)).length, 0);
    for (const directFirst of [true, false]) {
      const c = await camp();
      if (directFirst) { await direct(c.cid, '43000001'); await buy(c.cid, '43000002', 20900); }
      else { await buy(c.cid, '43000002', 20900); await direct(c.cid, '43000001'); }
      assert.deepStrictEqual((await open(c.cid)).map(x => [x.report_count, x.seen_amount]), [[2, 20900]], 'directFirst=' + directFirst);
      assert.strictEqual(memos(c.wo).length, 1);
      assert.ok(/실제 결제 20,900원 \(리뷰어 2명\)/.test(memos(c.wo)[0].memo), memos(c.wo)[0].memo);
    }
  });

  await t('4-2. 금액별로 세어 가장 큰 수 · 동률이면 가장 최근 금액', async () => {
    const { cid } = await camp();
    await buy(cid, '44000001', 20900); await buy(cid, '44000002', 20900);
    await buy(cid, '44000003', 19900);
    assert.deepStrictEqual((await open(cid)).map(a => [a.report_count, a.seen_amount]), [[2, 20900]]);
    await buy(cid, '44000004', 19900);
    assert.deepStrictEqual((await open(cid)).map(a => [a.report_count, a.seen_amount]), [[2, 19900]], '동률 = 최근');
    await buy(cid, '44000005', 20900);
    assert.deepStrictEqual((await open(cid)).map(a => [a.report_count, a.seen_amount]), [[3, 20900]]);
  });

  await t('4-3. 변동으로 센 주문을 가격 사유로 취소 = 직접 신고 · 금액은 남아 그 금액하고만 합친다 · 같은 주문은 한 명', async () => {
    const { cid, wo } = await camp();
    const x = await buy(cid, '45000001', 20900);
    let r = await direct(cid, '45000001', x.orderSubmissionId);
    assert.deepStrictEqual([r.action, r.reporters], ['reported', 1]);
    assert.deepStrictEqual((await reports(cid)).map(v => [v.source, v.expected_amount, v.paid_amount]), [['', 18620, 20900]]);
    r = await buy(cid, '45000002', 19900);
    assert.deepStrictEqual([r.action, r.reporters], ['reported', 1], '다른 금액 한 명');
    assert.strictEqual((await alerts(cid)).length, 0);
    assert.strictEqual((await direct(cid, '45000001', x.orderSubmissionId)).action, 'duplicate');
    r = await buy(cid, '45000003', 20900);
    assert.deepStrictEqual([r.action, r.reporters], ['alerted', 2]);
    assert.deepStrictEqual((await open(cid)).map(a => a.seen_amount), [20900]);
    assert.ok(/실제 결제 20,900원 \(리뷰어 2명\)/.test(memos(wo)[0].memo), memos(wo)[0].memo);
  });

  await t('4-4. 🚩 신고는 그때 결제금액을 남기고 그 금액하고만 합친다(순서 무관)', async () => {
    for (const flaggedFirst of [true, false]) {
      const run = async (steps) => { for (const s of flaggedFirst ? steps : steps.reverse()) await s(); };
      const a = await camp();
      await run([() => flag(a.cid, '46000001', 45000), () => buy(a.cid, '46000002', 30000)]);
      assert.deepStrictEqual([(await alerts(a.cid)).length, memos(a.wo).length], [0, 0], '다른 금액 flaggedFirst=' + flaggedFirst);
      const b = await camp();
      await run([() => flag(b.cid, '46000003', 45000), () => buy(b.cid, '46000004', 45000)]);
      assert.deepStrictEqual((await open(b.cid)).map(x => [x.report_count, x.seen_amount]), [[2, 45000]], '같은 금액 flaggedFirst=' + flaggedFirst);
      assert.ok(/실제 결제 45,000원 \(리뷰어 2명\)/.test(memos(b.wo)[0].memo), memos(b.wo)[0].memo);
      assert.deepStrictEqual((await reports(b.cid)).map(x => [x.source, x.expected_amount, x.paid_amount]).sort(), [['', 18620, 45000], ['change', 18620, 45000]]);
    }
  });

  await t('4-5. 🚩 두 명: 금액이 달라도 종전대로 알림(금액 모름 [가격 신고]) · 같으면 그 금액 [가격 변동]', async () => {
    const naver = () => camp({ channel: '네이버', pay: 12000, title: '가짜 간장' });
    const a = await naver();
    await flag(a.cid, '48000001', 15000, 12000);
    const r = await flag(a.cid, '48000002', 16000, 12000);
    assert.deepStrictEqual([r.action, r.reporters], ['alerted', 2]);
    assert.deepStrictEqual((await open(a.cid)).map(x => [x.report_count, x.seen_amount]), [[2, null]]);
    assert.ok(/^\[가격 신고\] "가짜 간장" 리뷰어 2명/.test(memos(a.wo)[0].memo), memos(a.wo)[0].memo);
    const b = await naver();
    await flag(b.cid, '48000003', 15000, 12000); await flag(b.cid, '48000004', 15000, 12000);
    assert.deepStrictEqual((await open(b.cid)).map(x => [x.report_count, x.seen_amount]), [[2, 15000]]);
    assert.strictEqual(memos(b.wo)[0].memo, '[가격 변동] "가짜 간장" 실제 결제금액이 공고와 달라요. 공고 12,000원 → 실제 결제 15,000원 (리뷰어 2명). 스토어 가격을 확인해 주세요.');
  });

  await t('4-6. 메모의 인원은 같은 금액 묶음만 — 세 명 중 한 명이 다른 금액', async () => {
    const { cid, wo } = await camp();
    hookOk = false;
    await flag(cid, '47000001', 45000); await flag(cid, '47000002', 50000);
    hookOk = true;
    await flag(cid, '47000003', 45000);
    assert.deepStrictEqual((await open(cid)).map(a => [a.report_count, a.seen_amount]), [[3, 45000]]);
    assert.strictEqual(memos(wo).length, 2, '실패 1 + 성공 1');
    assert.ok(/실제 결제 45,000원 \(리뷰어 2명\)/.test(memos(wo)[1].memo), memos(wo)[1].memo);
  });

  await t('4-7. 🚩 금액이 이상하면 NULL 로 남기고 신고는 받는다', async () => {
    const { cid } = await camp();
    for (const [i, flagged] of [{}, { expected: 'x', paid: -1 }, { expected: 0, paid: 1.5 }, { paid: 10000000 }].entries()) {
      const r = await svc.recordPriceReport({ orderSubmissionId: await order(cid), phone8: '4900000' + i, flagged, pool });
      assert.strictEqual(r.ok, true);
    }
    await svc._flushAeNotices();
    assert.deepStrictEqual((await reports(cid)).map(x => [x.source, x.expected_amount, x.paid_amount]), Array(4).fill(['', null, null]));
  });

  await t('5. 금액을 20,900 으로 고친 뒤 옛 신청자가 20,900 결제 = 안 셈(행 0) · 23,000 두 명 = 새 알림 + 메모', async () => {
    const { cid, wo } = await camp();
    await buy(cid, '50000001', 20900); await buy(cid, '50000002', 20900);
    assert.ok((await resolve((await open(cid))[0].id, 'edit', 20900)).ok);
    const before = (await reports(cid)).length;
    for (const paid of [20900, 21399, 20401]) assert.strictEqual((await buy(cid, '50000003', paid)).action, 'already_current', String(paid));
    assert.strictEqual((await reports(cid)).length, before, '신고 행도 남기지 않는다');
    await buy(cid, '50000004', 23000, 20900); await buy(cid, '50000005', 23000, 20900);
    assert.deepStrictEqual((await open(cid)).map(a => a.seen_amount), [23000]);
    assert.strictEqual(memos(wo).length, 2);
    assert.ok(/공고 20,900원 → 실제 결제 23,000원 \(리뷰어 2명\)/.test(memos(wo)[1].memo));
  });

  await t('5-2. 모집공고 수정으로 금액을 맞춘 뒤 남은 옛 변동 신고는 사람 수에 넣지 않는다', async () => {
    const { cid, wo } = await camp();
    await buy(cid, '51000001', 20900);
    await query(`UPDATE recruit_campaigns SET work_detail = $2::jsonb WHERE id = $1`, [cid, JSON.stringify({ productLines: '가짜 상품 - 결제금액 20,900원', payAmount: 20900 })]);
    const r = await direct(cid, '51000002');
    assert.deepStrictEqual([r.action, r.reporters], ['reported', 1]);
    assert.deepStrictEqual([(await alerts(cid)).length, memos(wo).length], [0, 0]);
  });

  await t('6. 「그대로 두기」 뒤 같은 금액 = 안 셈 · 다른 금액 두 명 = 새 알림 · 공고 금액이 바뀌면 다시 센다', async () => {
    const { cid, wo } = await camp();
    await buy(cid, '60000001', 20900); await buy(cid, '60000002', 20900);
    assert.ok((await resolve((await open(cid))[0].id, 'keep')).ok);
    const before = (await reports(cid)).length;
    assert.strictEqual((await buy(cid, '60000003', 20900)).action, 'kept_amount');
    assert.strictEqual((await buy(cid, '60000004', 20900)).action, 'kept_amount');
    assert.strictEqual((await reports(cid)).length, before);
    await buy(cid, '60000005', 22000); await buy(cid, '60000006', 22000);
    assert.deepStrictEqual((await open(cid)).map(a => a.seen_amount), [22000]);
    assert.strictEqual(memos(wo).length, 2);
    const other = await camp();
    await buy(other.cid, '61000001', 20900); await buy(other.cid, '61000002', 20900);
    await resolve((await open(other.cid))[0].id, 'keep');
    await query(`UPDATE recruit_campaigns SET work_detail = $2::jsonb WHERE id = $1`, [other.cid, JSON.stringify({ productLines: '가짜 상품 - 결제금액 19,000원', payAmount: 19000 })]);
    assert.strictEqual((await buy(other.cid, '61000003', 20900, 19000)).action, 'reported');
  });

  await t('7. 보류 뒤 새 사람 같은 금액 = 다시 열림 · AE 메모 추가 0 · 이미 센 사람·다른 금액 한 명으로는 안 열린다', async () => {
    const { cid, wo } = await camp();
    await buy(cid, '70000001', 20900); await buy(cid, '70000002', 20900);
    await resolve((await open(cid))[0].id, 'defer');
    await buy(cid, '70000001', 20900);
    assert.strictEqual((await open(cid)).length, 0, '이미 센 사람');
    await buy(cid, '70000009', 25000);
    assert.strictEqual((await open(cid)).length, 0, '혼자 다른 금액');
    for (const [who, count] of [['70000003', 3], ['70000004', 4]]) {
      const r = await buy(cid, who, 20900);
      assert.deepStrictEqual([r.action, r.reporters], ['alerted', count]);
      assert.strictEqual(memos(wo).length, 1, '같은 금액으로 다시 열림 — AE 에게 다시 보내지 않는다');
      await resolve((await open(cid))[0].id, 'defer');   // 두 번 연속 보류해도 그대로
    }
    await buy(cid, '70000005', 23000);
    for (const who of ['70000006', '70000007', '70000008', '70000010']) await buy(cid, who, 23000);
    assert.deepStrictEqual((await open(cid)).map(a => a.seen_amount), [23000]);
    assert.strictEqual(memos(wo).length, 2, '금액이 달라졌으면 보낸다');
  });

  await t('8. 메모 전달 실패 → 차지를 되돌리고 다음 신고 때 다시 · 알림은 유효', async () => {
    const { cid, wo } = await camp();
    hookOk = false;
    await buy(cid, '80000001', 20900);
    const r = await buy(cid, '80000002', 20900);
    assert.strictEqual(r.action, 'alerted');
    assert.deepStrictEqual((await open(cid)).map(a => a.ae_notified_at), [null]);
    assert.deepStrictEqual((await logOf(wo)).map(e => [e.kind, e.delivered, e.error]), [['price_alert', false, 'HTTP 500']]);
    hookOk = true;
    await buy(cid, '80000003', 20900);
    assert.ok((await open(cid))[0].ae_notified_at);
    await buy(cid, '80000004', 20900);
    assert.deepStrictEqual([memos(wo).length, (await logOf(wo)).length], [2, 2], '실패 1 + 성공 1');
  });

  await t('8-2. 오더 없음·삭제된 오더·등록자 빈 값 = 보내지 않고 알림은 유효 · AE 스위치', async () => {
    const cases = [await camp({ order: false }), await camp({ creator: '  ' }), await camp()];
    await query(`UPDATE work_orders SET deleted_at = NOW() WHERE id = $1`, [cases[2].wo]);
    const before = sent.length;
    for (const c of cases) {
      await buy(c.cid, '81000001', 20900); await buy(c.cid, '81000002', 20900);
      assert.deepStrictEqual((await open(c.cid)).map(a => a.ae_notified_at), [null]);
    }
    const off = await camp();
    process.env.PRICE_ALERT_AE_NOTICE = '0';
    await buy(off.cid, '82000001', 20900); await buy(off.cid, '82000002', 20900);
    assert.deepStrictEqual((await open(off.cid)).map(a => a.ae_notified_at), [null]);
    delete process.env.PRICE_ALERT_AE_NOTICE;
    assert.strictEqual(sent.length, before);
  });

  await t('8-3. 신고 처리는 웹훅 응답을 기다리지 않는다(취소·접수를 막지 않는다)', async () => {
    const { cid } = await camp();
    const stubbed = global.fetch; let release;
    global.fetch = async () => new Promise(res => { release = () => res({ ok: true, status: 200 }); });
    await buy(cid, '83000001', 20900);
    const r = await svc.recordPriceReport({ orderSubmissionId: await order(cid), phone8: '83000002', change: { expected: 18620, paid: 20900 }, pool });
    assert.strictEqual(r.action, 'alerted');
    for (let i = 0; i < 50 && !release; i++) await new Promise(res => setImmediate(res));
    assert.ok(release, '웹훅은 불렸고 아직 답하지 않았다');
    release(); await svc._flushAeNotices(); global.fetch = stubbed;
  });

  await t('9. 동시 두 건 = 알림 1개 · 메모 1번(차지 UPDATE 는 한 번만 성공)', async () => {
    const { cid, wo } = await camp();
    await buy(cid, '90000001', 20900);
    const ids = [await order(cid), await order(cid)];
    await Promise.all(ids.map((id, i) => svc.recordPriceReport({ orderSubmissionId: id, phone8: '9000001' + i, change: { expected: 18620, paid: 20900 }, pool })));
    await svc._flushAeNotices();
    assert.deepStrictEqual([(await alerts(cid)).length, memos(wo).length], [1, 1]);
    const [a] = await open(cid);
    await query(`UPDATE campaign_price_alerts SET ae_notified_at = NULL WHERE id = $1`, [a.id]);
    await Promise.all([svc._notifyAe(a.id, pool), svc._notifyAe(a.id, pool), svc._notifyAe(a.id, pool)]);
    assert.strictEqual(memos(wo).length, 2);
  });

  await t('메모·기록에 이름·전화·주문번호가 없다', async () => {
    assert.ok(sent.length > 5);
    const text = JSON.stringify(sent.map(s => s.memo));
    assert.ok(!/홍길동|010|9999|8888|SECRET-ORDER|\d{8}/.test(text), text);
  });

  await t('10. 쿠팡 밖·종전 신고 = 종전 그대로 · AE 는 가격 알림 전부 대상(금액 모름 문구)', async () => {
    const { cid, wo } = await camp({ channel: '네이버', pay: 12000, title: '가짜 간장' });
    let r = await direct(cid, '10000001');
    assert.deepStrictEqual([r.ok, r.action, r.reporters], [true, 'reported', 1]);
    r = await direct(cid, '10000002');
    assert.deepStrictEqual([r.ok, r.action, r.reporters], [true, 'alerted', 2]);
    assert.deepStrictEqual((await reports(cid)).map(x => [x.source, x.expected_amount, x.paid_amount]), Array(2).fill(['', null, null]));
    assert.deepStrictEqual((await open(cid)).map(a => [a.report_count, a.seen_amount]), [[2, null]]);
    assert.deepStrictEqual(memos(wo).map(s => s.memo),
      ['[가격 신고] "가짜 간장" 리뷰어 2명이 공고 금액과 스토어 가격이 다르다고 알렸어요. 지금 공고 금액 12,000원. 스토어 가격을 확인해 주세요.']);
  });

  await t('상품을 나눈 공고 — 상품별로 세고 그 상품 이름·금액으로 알린다', async () => {
    const { cid, wo } = await camp();
    await query(`INSERT INTO campaign_options (campaign_id, opt_key, product_name, unit_kind, pay_amount) VALUES ($1, 'A', '가짜 탈취제', 'option', 9000), ($1, 'B', '가짜 탈취제', 'option', 11000)`, [cid]);
    await buy(cid, '13000001', 9900, 9000, 'A'); await buy(cid, '13000002', 9900, 9000, 'B');
    assert.strictEqual((await alerts(cid)).length, 0);
    await buy(cid, '13000003', 9900, 9000, 'A');
    assert.deepStrictEqual((await open(cid)).map(a => [a.opt_key, a.seen_amount]), [['A', 9900]]);
    assert.ok(memos(wo)[0].memo.startsWith('[가격 변동] "가짜 탈취제 - A" 실제 결제금액이 공고와 달라요. 공고 9,000원 → 실제 결제 9,900원'), memos(wo)[0].memo);
  });

  await t('보관된 공고의 변동은 세지 않는다 · 모양이 틀린 change 는 종전 신고로 둔갑하지 않는다', async () => {
    const { cid } = await camp();
    for (const change of [{}, { expected: 18620 }, { expected: 0, paid: 20900 }]) {
      assert.strictEqual((await svc.recordPriceReport({ orderSubmissionId: await order(cid), phone8: '14000001', change, pool })).ok, false);
    }
    await query(`UPDATE recruit_campaigns SET archived_at = NOW() WHERE id = $1`, [cid]);
    assert.strictEqual((await buy(cid, '14000002', 20900)).action, 'gone');
    assert.strictEqual((await reports(cid)).length, 0);
  });

  await t('신고자 상세: 변동 신고 = 「구매 금액이 공고와 다름」+ 당시 기준·결제 · sources price_change · 🚩 근거가 있으면 종전 표시', async () => {
    const { cid } = await camp();
    await buy(cid, '15000001', 20900);
    const flagged = await order(cid);
    await query(`UPDATE order_submissions SET capture_flags = $2::jsonb WHERE id::text = $1`, [flagged, JSON.stringify({ flags: [{ code: 'price_over', expected: 18620, paid: 45000 }] })]);
    await direct(cid, '15000002', flagged);
    const list = (await svc.priceReportsForCampaign(pool, cid)).reporters;
    const ch = list.find(x => x.orderSubmissionId !== flagged), fl = list.find(x => x.orderSubmissionId === flagged);
    assert.deepStrictEqual([ch.sources, ch.reason, ch.expectedAmount, ch.paidAmount], [['price_change'], '구매 금액이 공고와 다름', 18620, 20900]);
    assert.deepStrictEqual([fl.sources, fl.reason, fl.paidAmount], [['capture_price_check'], '금액 차이 검사 기록', 45000]);
  });

  // ── D. 돌려보낸 오더 자동 삭제 ──
  await t('11. price_alert 메모는 「돌려보낸 오더 7일」 시점을 바꾸지 않는다 · 다른 메모·깨진 기록은 종전대로', async () => {
    const { judge } = require('../src/services/returnedOrderCleanup.service');
    const base = { source_review_order_id: 'ro', returned_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', status: 'rejected' };
    const at = '2026-03-01T00:00:00.000Z';
    const idle = (log) => new Date(judge({ ...base, memo_log: JSON.stringify(log) }).idleSince).toISOString();
    assert.strictEqual(idle([{ at, kind: 'price_alert' }]), '2026-01-01T00:00:00.000Z');
    assert.strictEqual(idle([{ at }, { at: '2026-04-01T00:00:00Z', kind: 'price_alert' }]), at);
    assert.strictEqual(idle([{ at, kind: 'tab_deleted' }]), at);
    assert.deepStrictEqual(judge({ ...base, memo_log: JSON.stringify([{ kind: 'price_alert' }]) }).blocked, ['memo_unreadable']);
  });

  // ── C. 제출 배선 ──
  const routeSrc = fs.readFileSync(path.join(SERVER, 'src/routes/submit.routes.js'), 'utf8');
  await t('12. 배선 조각 실행: 응답 뒤에만 · 🚩 금액이면 종전 신고 · product_differs/qty_differs 면 부르지 않는다 · 실패는 삼킨다', async () => {
    const from = routeSrc.indexOf("if (captureFlags.some(f => f.code === 'price_over' || f.code === 'price_diff'))");
    const to = routeSrc.indexOf('// ★ 2026-10-02 B안 — 리뷰어가 캡처와');
    assert.ok(from > 0 && to > from);
    const block = new Function('captureFlags', 'ledger', 'holdCtx', '_idPhone8', 'b', 'price', 'captureItemPrice', 'require', 'setImmediate', 'logger', routeSrc.slice(from, to));
    const run = async (codes, { change = { expected: 18620, paid: 20900 }, throws = false, holdCtx = { verified: true, phone8: '12345678' } } = {}) => {
      const calls = { detect: [], record: [], warn: [] }, later = [];
      const fakeRequire = (p) => p.includes('capturePriceCheck')
        ? { detectPriceChange: async (a) => { calls.detect.push(a); if (throws) throw new Error('boom'); return change; } }
        : { recordPriceReport: async (a) => { calls.record.push(a); return { ok: true }; } };
      block(codes.map(code => /^price_/.test(code) ? { code, expected: 18620, paid: 45000 } : { code }), { orderSubmissionId: 'os1' }, holdCtx, '', { productCapturePrice: '20,900' }, '20900', '18000',
        fakeRequire, (f) => later.push(f), { warn: (x) => calls.warn.push(x) });
      assert.deepStrictEqual([calls.detect.length, calls.record.length], [0, 0], '응답 전에는 아무것도 부르지 않는다');
      later.forEach(f => f());
      for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
      return calls;
    };
    let c = await run([]);
    assert.deepStrictEqual(c.record, [{ orderSubmissionId: 'os1', phone8: '12345678', change: { expected: 18620, paid: 20900 } }]);
    assert.deepStrictEqual([c.detect[0].capturePrice, c.detect[0].typedPrice, c.detect[0].captureItemPrice, c.detect[0].holdCtx.verified], ['20,900', '20900', '18000', true]);
    assert.strictEqual((await run(['shipping_differs'])).record.length, 1);
    assert.strictEqual((await run([], { change: null })).record.length, 0);
    for (const code of ['price_over', 'price_diff']) {
      c = await run([code, 'product_differs']);
      assert.deepStrictEqual([c.detect.length, c.record], [0, [{ orderSubmissionId: 'os1', phone8: '12345678', flagged: { expected: 18620, paid: 45000 } }]]);
    }
    for (const code of ['product_differs', 'qty_differs']) {
      c = await run([code]);
      assert.deepStrictEqual([c.detect.length, c.record.length], [0, 0], code);
    }
    c = await run([], { throws: true });
    assert.deepStrictEqual([c.record.length, c.warn.length], [0, 1]);
  });

  await t('13. 실제 제출 라우트: 쿠팡 +12% 두 건 = 그냥 접수(🚩 없음) → 응답 뒤 변동 신고 · 알림 · AE 메모', async () => {
    const app = require('../src/app');
    const srv = app.listen(0);
    try {
      const { cid, wo } = await camp({ title: '가짜 실경로' });
      await query(`UPDATE recruit_campaigns SET participation_mode = TRUE WHERE id = $1`, [cid]);
      for (const i of [1, 2]) {
        const p8 = '7700000' + i, tok = 'tok_pca_' + i;
        const hold = await one(`INSERT INTO campaign_applications (campaign_id, applicant_name, phone8, status, hold_token, expires_at)
          VALUES ($1, '가짜', $2, 'applied', $3, NOW() + INTERVAL '1 hour') RETURNING id`, [cid, p8, tok]);
        const res = await (await realFetch(`http://127.0.0.1:${srv.address().port}/api/submit/order`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ campaignId: cid, campaignApplicationId: String(hold.id), holdToken: tok, holdPhone8: p8, sheetId: 'campaign:' + cid, tabName: 'campaign:' + cid,
            orderer: '가짜', recipient: '가짜', phone: '010-0000-0000', address: '가짜주소', orderNum: 'PCA' + i, productCapturePrice: '20,900', price: '20900' }),
        })).json();
        assert.strictEqual(res.ok, true, JSON.stringify(res));
        assert.ok(!('priceChange' in res));
      }
      for (let i = 0; i < 100 && !memos(wo).length; i++) await new Promise(r => setTimeout(r, 30));
      await svc._flushAeNotices();
      assert.deepStrictEqual((await all(`SELECT capture_flags FROM order_submissions WHERE tab_name = $1`, ['campaign:' + cid])).map(r => r.capture_flags), [null, null]);
      assert.deepStrictEqual((await reports(cid)).map(x => [x.source, x.expected_amount, x.paid_amount]), Array(2).fill(['change', 18620, 20900]));
      assert.deepStrictEqual((await open(cid)).map(a => a.seen_amount), [20900]);
      assert.strictEqual(memos(wo).length, 1);
    } finally { srv.close(); }
  });

  await t('13-2. 실제 제출 라우트: 🚩 45,000원 1건 + 변동 22,000원 1건 = 금액을 남기고 알림 없음', async () => {
    const app = require('../src/app');
    const srv = app.listen(0);
    try {
      const { cid, wo } = await camp({ title: '가짜 실경로 🚩' });
      await query(`UPDATE recruit_campaigns SET participation_mode = TRUE WHERE id = $1`, [cid]);
      for (const [i, paid, extra] of [[1, '45000', { capturePriceStaffReview: 'true' }], [2, '22000', {}]]) {
        const p8 = '7800000' + i, tok = 'tok_pcf_' + i;
        const hold = await one(`INSERT INTO campaign_applications (campaign_id, applicant_name, phone8, status, hold_token, expires_at)
          VALUES ($1, '가짜', $2, 'applied', $3, NOW() + INTERVAL '1 hour') RETURNING id`, [cid, p8, tok]);
        const res = await (await realFetch(`http://127.0.0.1:${srv.address().port}/api/submit/order`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ campaignId: cid, campaignApplicationId: String(hold.id), holdToken: tok, holdPhone8: p8, sheetId: 'campaign:' + cid, tabName: 'campaign:' + cid,
            orderer: '가짜', recipient: '가짜', phone: '010-0000-0000', address: '가짜주소', orderNum: 'PCF' + i, productCapturePrice: paid, price: paid, ...extra }),
        })).json();
        assert.strictEqual(res.ok, true, JSON.stringify(res));
      }
      for (let i = 0; i < 100 && (await reports(cid)).length < 2; i++) await new Promise(r => setTimeout(r, 30));
      await svc._flushAeNotices();
      assert.deepStrictEqual((await reports(cid)).map(x => [x.source, x.expected_amount, x.paid_amount]).sort(), [['', 18620, 45000], ['change', 18620, 22000]]);
      assert.deepStrictEqual([(await alerts(cid)).length, memos(wo).length], [0, 0]);
    } finally { srv.close(); }
  });

  await t('마이그레이션 262 = 추가만 · 다시 실행해도 무해 · 옛 행은 그대로(일괄 발송 없음) · 필수 스키마', async () => {
    const sql = fs.readFileSync(path.join(SERVER, 'migrations', '262_price_change_reports.sql'), 'utf8');
    await db.exec(sql); await db.exec(sql);
    const code = sql.replace(/--.*$/gm, '');
    assert.ok(!/\b(DROP|DELETE|UPDATE|INSERT|RENAME)\b/i.test(code), code);
    const idx = fs.readFileSync(path.join(SERVER, 'index.js'), 'utf8');
    for (const [tb, col] of [['campaign_price_reports', 'source'], ['campaign_price_reports', 'expected_amount'], ['campaign_price_reports', 'paid_amount'],
      ['campaign_price_alerts', 'seen_amount'], ['campaign_price_alerts', 'ae_notified_at']]) {
      assert.ok(idx.includes(`['${tb}', '${col}']`), tb + '.' + col);
    }
  });

  console.log(`\n✅ priceChangeAlert: ${passed}개 통과`);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
