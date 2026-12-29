'use strict';
/**
 * publishPriceCheck.test.js — 결정 551: 쿠팡 공고를 게시할 때 공고 금액을 확인한다 (사용자 확정 2026-12-30 「1①, 2①」)
 *   PGlite + 저장소 migrations + 실제 라우트(외부 연결 0).
 *   A. 묻는 조건  B. 상품·주소  C. 오늘 한 번  D. 최근 구매 금액  E. 가격 같음  F. 금액 고치기  G. 리뷰오더 연결  H. 권한·기록·개인정보
 * 실행: node tests/publishPriceCheck.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');

const SERVER = path.join(__dirname, '..');
process.env.JWT_SECRET = 'test-publish-price-check';
process.env.ORDER_INTAKE_KEY = 'test-intake';
delete process.env.CAMPAIGN_PUBLISH_PRICE_CHECK;
delete process.env.CAMPAIGN_PRICE_REPORT;
delete process.env.INTRANET_MEMO_WEBHOOK_URL;

(async () => {
  let passed = 0;
  const t = async (name, fn) => { await fn(); passed++; console.log('PASS ' + name); };

  const db = new PGlite();
  for (const f of fs.readdirSync(path.join(SERVER, 'migrations')).filter(n => n.endsWith('.sql')).sort()) {
    try { await db.exec(fs.readFileSync(path.join(SERVER, 'migrations', f), 'utf8')); } catch (_) { /* 확장(pg_trgm 등) */ }
  }
  const writes = [];
  let breakSql = null;   // 이 정규식에 걸리는 질의는 실패시킨다(조회·기록 실패 흉내)
  let between = null;    // 이 정규식 질의 직전에 한 번, 다른 사람의 저장을 끼워 넣는다
  const query = async (sql, params) => {
    if (breakSql && breakSql.test(String(sql))) throw new Error('forced failure (test)');
    if (between && between.re.test(String(sql))) { const run = between.run; between = null; await run(); }
    if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(String(sql))) writes.push(String(sql));
    const r = await db.query(sql, params || []);
    return { rows: r.rows, rowCount: r.affectedRows || r.rows.length };
  };
  // PGlite 는 연결이 하나 — 트랜잭션은 한 번에 하나
  let tail = Promise.resolve();
  const connect = async () => {
    let done; const prev = tail; tail = new Promise(r => { done = r; });
    await prev;
    return { query, release() { done(); } };
  };
  const pool = { query, connect, on() {}, end: async () => {} };
  const poolPath = require.resolve(path.join(SERVER, 'src/db/pool'));
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  // 통과 목록만 보이게 — 접속 기록·서버 로그는 TEST_VERBOSE=1 일 때만
  if (!process.env.TEST_VERBOSE) {
    const accessPath = require.resolve(path.join(SERVER, 'src/utils/accessLog'));
    require.cache[accessPath] = { id: accessPath, filename: accessPath, loaded: true, exports: { createAccessLogger: () => (req, res, next) => next() } };
    require('../src/utils/logger').logger.silent = true;
  }

  const svc = require('../src/services/campaignPublishPriceCheck.service');
  const app = require('../src/app');
  const jwt = require('jsonwebtoken');
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;

  const one = async (sql, p) => (await query(sql, p)).rows[0];
  const all = async (sql, p) => (await query(sql, p)).rows;

  const STAFF = { role: 'staff', via: 'intranet', ae: false, name: '직원갑' };
  const STAFF2 = { role: 'admin', via: 'intranet', name: '직원을' };
  const hit = async (method, cid, body, claims = STAFF) => {
    const headers = { 'content-type': 'application/json' };
    if (claims) headers.authorization = 'Bearer ' + jwt.sign(claims, process.env.JWT_SECRET);
    const r = await fetch(`${base}/api/trackb/campaigns/${encodeURIComponent(cid)}/price-check`,
      { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    let b = null; try { b = await r.json(); } catch (_) { /* noop */ }
    return { status: r.status, body: b };
  };
  const get = async (cid, claims) => { const r = await hit('GET', cid, undefined, claims); assert.strictEqual(r.status, 200, JSON.stringify(r.body)); return r.body; };
  const post = (cid, body, claims) => hit('POST', cid, body, claims);

  let n = 0;
  const camp = async ({ pay = 18620, channel = '쿠팡', status = 'draft', participation = true, lines, wd = {}, total = 0, landing = 'https://www.coupang.com/vp/products/1', archived = false } = {}) => {
    const cid = `camp_ppc_${++n}`;
    const productLines = lines !== undefined ? lines : `가짜 상품 - 결제금액 ${pay.toLocaleString('en-US')}원`;
    await query(
      `INSERT INTO recruit_campaigns (id, title, channel, status, participation_mode, recruit_total, landing_url, thumbnail_url, work_detail, archived_at, linked_sheet_id, linked_tab_name)
       VALUES ($1, '가짜 공고', $2, $3, $4, $5, $6, 'https://img.invalid/t.jpg', $7::jsonb, $8, $9, $9)`,
      [cid, channel, status, participation, total, landing, JSON.stringify({ productLines, ...(pay ? { payAmount: pay } : {}), ...wd }), archived ? new Date() : null, 'sheet_' + cid]);
    return cid;
  };
  const option = async (cid, optKey, pay, { product = '', kind = 'option', status = 'active', optionUrl = '', productUrl = null, sort = 0 } = {}) =>
    (await one(`INSERT INTO campaign_options (campaign_id, opt_key, product_name, unit_kind, pay_amount, status, option_url, product_url, sort_order)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`, [cid, optKey, product, kind, pay, status, optionUrl, productUrl, sort])).id;
  const HOUR = 3600 * 1000;
  let m = 0;
  // 구매 1건 = 제출 확정 신청 + 연결된 주문
  const buy = async (cid, price, { optKey = null, at = new Date(Date.now() - HOUR), phone, qty = null, deleted = false, appStatus = 'submitted' } = {}) => {
    const i = ++m;
    const p = phone || `010-55${String(100000 + i)}`;
    const o = await one(
      `INSERT INTO order_submissions (sheet_id, tab_name, orderer, phone, order_num, price, submitted_at, purchase_qty, deleted_at)
       VALUES ($1, $1, '가짜구매자', $2, $3, $4, $5, $6, $7) RETURNING id`,
      ['campaign:' + cid, p, `SECRET-ORDER-${i}`, String(price), at, qty, deleted ? new Date() : null]);
    await query(
      `INSERT INTO campaign_applications (campaign_id, applicant_name, applicant_phone, phone8, status, option_key, order_submission_id, submitted_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [cid, '가짜구매자' + i, p, p.replace(/\D/g, '').slice(-8), appStatus, optKey, o.id, at]);
    return String(o.id);
  };
  const events = (cid, action = 'price_checked') => all(`SELECT actor, action, detail FROM campaign_plan_events WHERE campaign_id = $1 AND action = $2 ORDER BY created_at, id`, [cid, action]);
  const wdOf = async (cid) => (await one(`SELECT work_detail FROM recruit_campaigns WHERE id = $1`, [cid])).work_detail;
  const optPay = async (cid) => (await all(`SELECT pay_amount FROM campaign_options WHERE campaign_id = $1 ORDER BY id`, [cid])).map(r => Number(r.pay_amount));
  const seenOf = (g) => g.items.map(i => ({ optKey: i.optKey, amount: i.currentAmount }));
  const KEYS = ['ok', 'needed', 'why', 'campaignId', 'title', 'thumbnailUrl', 'linked', 'checked', 'items'];

  try {
    // ── A. 묻는 조건 ──
    await t('A1 쿠팡 공고 = 묻는다 · 응답 모양 · GET 은 쓰기 0', async () => {
      const cid = await camp();
      writes.length = 0;
      const g = await get(cid);
      assert.deepStrictEqual(Object.keys(g).sort(), [...KEYS].sort());
      assert.deepStrictEqual(g, { ok: true, needed: true, why: '', campaignId: cid, title: '가짜 공고', thumbnailUrl: 'https://img.invalid/t.jpg', linked: false, checked: null,
        items: [{ optKey: '', label: '', url: 'https://www.coupang.com/vp/products/1', currentAmount: 18620, editable: true, recent: null }] });
      assert.deepStrictEqual(writes, []);
    });
    await t('A2 묻지 않는 이유 — 네이버·구매처 없음·동시진행·참여형 아님·보관·가득 차 마감·금액 모름 (전부 200)', async () => {
      const full = await camp({ status: 'closed', total: 1 });
      await buy(full, 18620);
      const cases = [
        [await camp({ channel: '네이버' }), 'not_coupang'], [await camp({ channel: '' }), 'not_coupang'],
        [await camp({ channel: '네이버+쿠팡' }), 'dual'], [await camp({ wd: { dualChannelProduct: {} } }), 'dual'],
        [await camp({ participation: false }), 'not_participation'],
        [await camp({ archived: true }), 'ended'], [full, 'ended'],
        [await camp({ pay: 0, lines: '안내만 있는 글' }), 'no_amount'],
        [await camp({ pay: 0, lines: 'A - 결제금액 1,000원\nB - 결제금액 2,000원' }), 'no_amount'],
      ];
      for (const [cid, why] of cases) {
        const g = await get(cid);
        assert.deepStrictEqual([g.ok, g.needed, g.why], [true, false, why], why + ' ' + cid);
        assert.deepStrictEqual(Object.keys(g).sort(), [...KEYS].sort());
      }
    });
    await t('A3 게시 스위치를 껐던 공고(closed · 자리 남음)와 임시저장은 다시 게시할 때 묻는다', async () => {
      const off = await camp({ status: 'closed', total: 5 });
      await buy(off, 18620);
      for (const cid of [off, await camp({ status: 'closed' }), await camp({ status: 'draft' })]) assert.strictEqual((await get(cid)).needed, true, cid);
    });
    await t('A4 없는 공고 = 404 · 끄는 스위치 = why disabled(쓰기 없음)', async () => {
      assert.strictEqual((await hit('GET', 'camp_none')).status, 404);
      assert.strictEqual((await post('camp_none', { action: 'same', seen: [{ optKey: '', amount: 1 }] })).status, 404);
      const cid = await camp();
      process.env.CAMPAIGN_PUBLISH_PRICE_CHECK = '0';
      try {
        const g = await get(cid);
        assert.deepStrictEqual([g.needed, g.why], [false, 'disabled']);
        const e = await post(cid, { action: 'edit', optKey: '', amount: 19000, seenAmount: 18620 });
        assert.strictEqual(e.body.ok, false);
        assert.strictEqual((await post(cid, { action: 'same', seen: [{ optKey: '', amount: 18620 }] })).body.ok, true);
        assert.strictEqual((await events(cid)).length, 0);
        assert.strictEqual((await wdOf(cid)).payAmount, 18620);
      } finally { delete process.env.CAMPAIGN_PUBLISH_PRICE_CHECK; }
    });
    await t('A5 금액 조회 실패 = 오류로 답한다(화면이 처리)', async () => {
      const cid = await camp();
      breakSql = /AS has_live/;
      // 이 서버의 공통 오류 응답 = 상태 200 + {error}(error.middleware) — 화면은 ok !== true 를 실패로 읽어야 한다
      try { const r = await hit('GET', cid); assert.ok(r.body.ok !== true && r.body.error && r.body.needed === undefined, JSON.stringify(r)); }
      finally { breakSql = null; }
    });

    // ── B. 상품·주소 ──
    await t('B1 열린 상품마다 한 줄(마감 제외) · 이름 규칙 · 주소 = 상품 메인 → 옵션 → 공고 · http(s) 만', async () => {
      const cid = await camp({ landing: 'javascript:alert(1)' });
      await option(cid, '블랙', 9000, { product: '가짜 탈취제', productUrl: 'https://c.invalid/main', optionUrl: 'https://c.invalid/opt', sort: 1 });
      await option(cid, '화이트', 0, { product: '가짜 탈취제', optionUrl: 'http://c.invalid/opt2', sort: 2 });
      await option(cid, '가짜 린스', 7000, { product: '가짜 린스', kind: 'product', optionUrl: 'ftp://c.invalid/x', sort: 3 });
      await option(cid, '단종', 5000, { status: 'closed', sort: 4 });
      const g = await get(cid);
      assert.deepStrictEqual(g.items.map(i => [i.optKey, i.label, i.url, i.currentAmount, i.editable]), [
        ['블랙', '가짜 탈취제 - 블랙', 'https://c.invalid/main', 9000, true],
        ['화이트', '가짜 탈취제 - 화이트', 'http://c.invalid/opt2', 18620, true],   // 상품 금액 0 = 공고 공통 금액(061)
        ['가짜 린스', '가짜 린스', '', 7000, true],
      ]);
    });
    await t('B2 금액을 모르는 상품은 null 로 남고, 아는 상품이 하나라도 있으면 묻는다', async () => {
      const cid = await camp({ pay: 0, lines: '' });
      await option(cid, 'A', 9000); await option(cid, 'B', 0, { sort: 1 });
      const g = await get(cid);
      assert.deepStrictEqual([g.needed, g.items.map(i => i.currentAmount)], [true, [9000, null]]);
    });

    // ── C. 오늘 한 번 ──
    await t('C1 가격 같음 → 그날은 누가 열어도 안 묻는다 · 기록 한 줄(날짜·결과·금액)', async () => {
      const cid = await camp();
      const r = await post(cid, { action: 'same', seen: [{ optKey: '', amount: 18620 }] });
      assert.deepStrictEqual([r.status, r.body.ok], [200, true]);
      const g = await get(cid, STAFF2);
      assert.deepStrictEqual([g.needed, g.why, g.checked.by], [false, 'checked_today', '직원갑']);
      assert.ok(Number.isFinite(Date.parse(g.checked.at)));
      assert.strictEqual((await post(cid, { action: 'same', seen: [{ optKey: '', amount: 18620 }] }, STAFF2)).body.ok, true);
      const ev = await events(cid);
      assert.strictEqual(ev.length, 1);
      assert.deepStrictEqual([ev[0].actor, ev[0].detail.result, ev[0].detail.amounts], ['직원갑', 'same', [{ optKey: '', amount: 18620 }]]);
      assert.match(ev[0].detail.date, /^\d{4}-\d{2}-\d{2}$/);
    });
    await t('C2 한국 자정 경계 — 23:59 에 확인하면 00:00 에는 다시 묻는다', async () => {
      const cid = await camp();
      const late = new Date('2026-12-30T14:59:00Z');       // 한국 12/30 23:59
      const r = await svc.answerPriceCheck({ campaignId: cid, body: { action: 'same', seen: [{ optKey: '', amount: 18620 }] }, by: '직원갑', now: late });
      assert.strictEqual(r.body.ok, true);
      assert.strictEqual((await events(cid))[0].detail.date, '2026-12-30');
      assert.strictEqual((await svc.getPriceCheck({ campaignId: cid, now: new Date('2026-12-30T14:59:59Z') })).body.why, 'checked_today');
      const next = (await svc.getPriceCheck({ campaignId: cid, now: new Date('2026-12-30T15:00:00Z') })).body;
      assert.deepStrictEqual([next.needed, next.checked], [true, null]);
    });

    // ── D. 최근 구매 금액 ──
    const NOW = new Date('2026-12-30T06:00:00Z');   // 한국 12/30 15:00
    const kst = (md, hm = '12:00') => new Date(`2026-${md}T${hm}:00+09:00`);
    const recentOf = async (cid) => (await svc.getPriceCheck({ campaignId: cid, now: NOW })).body.items.map(i => i.recent);
    await t('D1 가장 최근 구매일 하루의 가장 많은 금액 · 그 금액을 낸 사람 수 · M/D', async () => {
      const cid = await camp();
      await buy(cid, '30,000', { at: kst('12-27') }); await buy(cid, '30,000', { at: kst('12-27') }); await buy(cid, '30,000', { at: kst('12-27') });
      await buy(cid, '20,900', { at: kst('12-29', '00:10') }); await buy(cid, '20900원', { at: kst('12-29', '10:00') });
      await buy(cid, '19900', { at: kst('12-29', '23:50') });
      await buy(cid, '', { at: kst('12-30', '09:00') }); await buy(cid, '2만원', { at: kst('12-30', '09:00') });   // 금액을 못 읽음
      await buy(cid, '50000', { at: kst('12-30', '09:00'), qty: 2 });                                           // 2개 구매
      await buy(cid, '50000', { at: kst('12-30', '09:00'), deleted: true });                                   // 취소
      await buy(cid, '50000', { at: kst('12-30', '09:00'), appStatus: 'applied' });                            // 제출 확정 아님
      assert.deepStrictEqual(await recentOf(cid), [{ amount: 20900, people: 2, date: '12/29' }]);
    });
    await t('D2 동률 = 가장 늦은 구매 · 같은 사람 두 번 = 한 명 · 14일 밖은 안 본다', async () => {
      const a = await camp();
      await buy(a, '20900', { at: kst('12-28', '09:00') }); await buy(a, '19900', { at: kst('12-28', '18:00') });
      assert.deepStrictEqual(await recentOf(a), [{ amount: 19900, people: 1, date: '12/28' }]);
      const b = await camp();
      await buy(b, '20900', { at: kst('12-28', '09:00'), phone: '010-1234-0001' }); await buy(b, '20900', { at: kst('12-28', '10:00'), phone: '010-1234-0001' });
      await buy(b, '19900', { at: kst('12-28', '11:00') }); await buy(b, '19900', { at: kst('12-28', '12:00') });
      assert.deepStrictEqual(await recentOf(b), [{ amount: 19900, people: 2, date: '12/28' }]);
      const c = await camp();
      await buy(c, '20900', { at: kst('12-16', '23:59') });
      assert.deepStrictEqual(await recentOf(c), [null]);
      await buy(c, '20900', { at: kst('12-17', '00:00') });
      assert.deepStrictEqual(await recentOf(c), [{ amount: 20900, people: 1, date: '12/17' }]);
    });
    await t('D3 금액을 고친 뒤 옛 구매는 안 보인다(가격 알림·게시 확인 기록) · 옵션 금액 이력도 같다', async () => {
      const a = await camp({ pay: 20900 });
      await buy(a, '18620', { at: kst('12-28') });
      await query(`INSERT INTO campaign_plan_events (campaign_id, actor, action, detail, created_at) VALUES ($1, 'x', 'price_edited', '{"optKey":"","from":18620,"to":20900}'::jsonb, $2)`, [a, kst('12-29')]);
      assert.deepStrictEqual(await recentOf(a), [null]);
      await buy(a, '21500', { at: kst('12-29', '13:00') });
      assert.deepStrictEqual(await recentOf(a), [{ amount: 21500, people: 1, date: '12/29' }]);

      const b = await camp();
      const id = await option(b, 'A', 9500);
      for (const [pay, at] of [[9000, new Date('1970-01-01T00:00:00Z')], [9500, kst('12-29')]]) {
        await query(`INSERT INTO campaign_option_price_history (campaign_id, option_id, pay_amount, effective_at, actor) VALUES ($1, $2, $3, $4, 'x')`, [b, id, pay, at]);
      }
      await buy(b, '9000', { optKey: 'A', at: kst('12-28') });
      assert.deepStrictEqual(await recentOf(b), [null]);
      await buy(b, '9500', { optKey: 'A', at: kst('12-29', '13:00') });
      assert.deepStrictEqual(await recentOf(b), [{ amount: 9500, people: 1, date: '12/29' }]);
    });
    await t('D4 상품별로 따로 · 상품이 하나뿐이면 상품 이름이 빈 신청도 그 상품 · 여럿이면 버린다', async () => {
      const two = await camp();
      await option(two, 'A', 9000); await option(two, 'B', 11000, { sort: 1 });
      await buy(two, '9900', { optKey: 'A', at: kst('12-28') }); await buy(two, '11900', { optKey: 'B', at: kst('12-29') });
      await buy(two, '50000', { optKey: null, at: kst('12-30', '09:00') });
      assert.deepStrictEqual(await recentOf(two), [{ amount: 9900, people: 1, date: '12/28' }, { amount: 11900, people: 1, date: '12/29' }]);
      const sole = await camp();
      await option(sole, 'A', 9000);
      await buy(sole, '9900', { optKey: null, at: kst('12-28') });
      assert.deepStrictEqual(await recentOf(sole), [{ amount: 9900, people: 1, date: '12/28' }]);
    });
    await t('D5 최근 구매 조회가 실패해도 창은 뜬다(recent 만 null)', async () => {
      const cid = await camp();
      await buy(cid, '20900', { at: kst('12-29') });
      breakSql = /JOIN order_submissions os/;
      try {
        const b = (await svc.getPriceCheck({ campaignId: cid, now: NOW })).body;
        assert.deepStrictEqual([b.needed, b.items[0].currentAmount, b.items[0].recent], [true, 18620, null]);
      } finally { breakSql = null; }
    });

    // ── E. 가격 같음 ──
    await t('E1 본 금액이 지금과 다르면 409 amount_changed · 기록 없음(빠진 상품·없는 상품 포함)', async () => {
      const cid = await camp();
      await option(cid, 'A', 9000); await option(cid, 'B', 11000, { sort: 1 });
      for (const seen of [
        [{ optKey: 'A', amount: 9000 }, { optKey: 'B', amount: 10000 }],
        [{ optKey: 'A', amount: 9000 }],
        [{ optKey: 'A', amount: 9000 }, { optKey: 'B', amount: 11000 }, { optKey: 'C', amount: 1 }],
      ]) {
        const r = await post(cid, { action: 'same', seen });
        assert.deepStrictEqual([r.status, r.body], [409, { ok: false, code: 'amount_changed', error: '그사이 공고 금액이 바뀌었어요. 금액을 다시 확인해 주세요.' }], JSON.stringify(seen));
      }
      assert.strictEqual((await events(cid)).length, 0);
      for (const body of [{}, { action: 'same' }, { action: 'same', seen: [] }, { action: 'publish' }, { action: 'edit', optKey: 'A', amount: 9500 }]) {
        assert.strictEqual((await post(cid, body)).status, 400, JSON.stringify(body));
      }
    });
    await t('E2 대상이 아닌 공고(동시진행·네이버)에는 쓰지 않는다', async () => {
      for (const cid of [await camp({ channel: '네이버+쿠팡' }), await camp({ channel: '네이버' }), await camp({ archived: true })]) {
        const r = await post(cid, { action: 'edit', optKey: '', amount: 19000, seenAmount: 18620 });
        assert.deepStrictEqual([r.status, r.body.code], [409, 'not_applicable']);
        assert.strictEqual((await wdOf(cid)).payAmount, 18620);
        assert.strictEqual((await events(cid)).length, 0);
      }
    });
    await t('E3 동시에 두 번 눌러도 기록은 한 줄', async () => {
      const cid = await camp();
      const rs = await Promise.all([1, 2].map(() => post(cid, { action: 'same', seen: [{ optKey: '', amount: 18620 }] })));
      assert.deepStrictEqual(rs.map(r => r.body.ok), [true, true]);
      assert.strictEqual((await events(cid)).length, 1);
    });

    // ── F. 금액 고치기 ──
    await t('F1 상품을 나누지 않은 공고 — 글자·payAmount 를 고치고 신고 정리 · 기록(via publish_check) · 오늘 확인', async () => {
      const cid = await camp();
      await query(`INSERT INTO campaign_price_reports (campaign_id, opt_key, order_submission_id, reporter) VALUES ($1, '', 'os_f1', '11112222')`, [cid]);
      const r = await post(cid, { action: 'edit', optKey: '', amount: 20900, seenAmount: 18620 });
      assert.deepStrictEqual([r.status, r.body], [200, { ok: true, oldAmount: 18620, newAmount: 20900, linked: false }]);
      const wd = await wdOf(cid);
      assert.deepStrictEqual([wd.payAmount, wd.productLines], [20900, '가짜 상품 - 결제금액 20,900원']);
      assert.strictEqual(Number((await one(`SELECT COUNT(*) n FROM campaign_price_reports WHERE campaign_id = $1 AND cleared_at IS NULL`, [cid])).n), 0);
      assert.deepStrictEqual((await events(cid, 'price_edited')).map(e => [e.actor, e.detail]), [['직원갑', { optKey: '', from: 18620, to: 20900, via: 'publish_check' }]]);
      assert.deepStrictEqual((await events(cid)).map(e => [e.detail.result, e.detail.amounts]), [['edited', [{ optKey: '', amount: 20900 }]]]);
      assert.strictEqual((await get(cid)).why, 'checked_today');
      assert.strictEqual((await one(`SELECT status FROM recruit_campaigns WHERE id = $1`, [cid])).status, 'draft', '게시는 하지 않는다');
    });
    await t('F2 상품별 — 그 상품 칸과 안내 글 그 줄만 · 열린 가격 알림은 같이 닫힌다(팝업)', async () => {
      const cid = await camp({ lines: '탈취제 - A - 결제금액 9,000원\n탈취제 - B - 결제금액 11,000원', pay: 0 });
      await option(cid, 'A', 9000, { product: '탈취제' }); await option(cid, 'B', 11000, { product: '탈취제', sort: 1 });
      const aid = (await one(`INSERT INTO campaign_price_alerts (campaign_id, opt_key, report_count) VALUES ($1, 'A', 2) RETURNING id`, [cid])).id;
      await query(`INSERT INTO campaign_price_reports (campaign_id, opt_key, order_submission_id, reporter) VALUES ($1, 'A', 'os_f2a', '1'), ($1, 'B', 'os_f2b', '2')`, [cid]);
      const r = await post(cid, { action: 'edit', optKey: 'A', amount: 9500, seenAmount: 9000 });
      assert.deepStrictEqual([r.status, r.body], [200, { ok: true, oldAmount: 9000, newAmount: 9500, linked: false }]);
      assert.deepStrictEqual(await optPay(cid), [9500, 11000]);
      assert.strictEqual((await wdOf(cid)).productLines, '탈취제 - A - 결제금액 9,500원\n탈취제 - B - 결제금액 11,000원');
      const al = await one(`SELECT resolution, resolved_by, old_amount, new_amount FROM campaign_price_alerts WHERE id = $1`, [aid]);
      assert.deepStrictEqual([al.resolution, al.resolved_by, al.old_amount, al.new_amount], ['edited', '직원갑', 9000, 9500]);
      assert.deepStrictEqual((await all(`SELECT opt_key, cleared_at IS NULL AS open FROM campaign_price_reports WHERE campaign_id = $1 ORDER BY opt_key`, [cid])).map(x => [x.opt_key, x.open]), [['A', false], ['B', true]]);
      assert.deepStrictEqual((await events(cid, 'price_edited')).map(e => e.detail.via), ['price_report'], '알림 처리(resolveAlert) 길의 기록 하나뿐');
      assert.deepStrictEqual((await events(cid))[0].detail.amounts, [{ optKey: 'A', amount: 9500 }, { optKey: 'B', amount: 11000 }]);
    });
    await t('F3 거절 — 상한·정수·같은 금액·본 금액과 다름·금액 여럿·상품이 나뉜 공고·마감 상품 (전부 쓰기 0)', async () => {
      const cid = await camp();
      for (const amount of [0, -1, 8900.5, 'abc', 10000000, 93240000]) {
        const r = await post(cid, { action: 'edit', optKey: '', amount, seenAmount: 18620 });
        assert.deepStrictEqual([r.status, r.body.error], [400, '금액은 1원부터 9,999,999원 사이의 숫자로 적어 주세요(1건당 금액).'], String(amount));
      }
      const same = await post(cid, { action: 'edit', optKey: '', amount: 18620, seenAmount: 18620 });
      assert.ok(same.status === 400 && /지금 금액과 같아요/.test(same.body.error), JSON.stringify(same));
      const stale = await post(cid, { action: 'edit', optKey: '', amount: 20000, seenAmount: 17000 });
      assert.deepStrictEqual([stale.status, stale.body.code], [409, 'amount_changed']);
      assert.strictEqual((await wdOf(cid)).payAmount, 18620);

      const many = await camp({ pay: 0, lines: 'A - 결제금액 1,000원\nB - 결제금액 2,000원' });
      const mr = await post(many, { action: 'edit', optKey: '', amount: 3000, seenAmount: null });
      assert.deepStrictEqual([mr.status, mr.body.error], [409, '공고 글에 금액이 여러 개라 여기서 고칠 수 없어요. 모집공고 수정에서 고쳐 주세요.']);
      const split = await camp();
      await option(split, 'A', 9000); await option(split, 'Z', 100, { status: 'closed' });
      const sr = await post(split, { action: 'edit', optKey: '', amount: 3000, seenAmount: 18620 });
      assert.deepStrictEqual([sr.status, sr.body.error], [409, '그사이 상품이 나뉜 공고예요. 모집공고 수정에서 상품별 금액을 고쳐 주세요.']);
      const gone = await post(split, { action: 'edit', optKey: 'Z', amount: 3000, seenAmount: 100 });
      assert.deepStrictEqual([gone.status, gone.body.error], [409, '상품이 마감됐거나 사라졌어요. 새로고침 후 다시 확인해주세요.']);
      for (const c of [cid, many, split]) assert.strictEqual((await events(c)).length + (await events(c, 'price_edited')).length, 0, c);
    });
    await t('F4 동시에 두 번 = 금액 한 번 · 기록 한 줄 (알림 유무 모두)', async () => {
      for (const withAlert of [false, true]) {
        const cid = await camp();
        if (withAlert) await query(`INSERT INTO campaign_price_alerts (campaign_id, opt_key, report_count) VALUES ($1, '', 2)`, [cid]);
        const rs = await Promise.all([1, 2].map(() => post(cid, { action: 'edit', optKey: '', amount: 20900, seenAmount: 18620 })));
        assert.deepStrictEqual(rs.map(r => r.status).sort(), [200, 409], JSON.stringify(rs.map(r => r.body)));
        assert.strictEqual((await events(cid, 'price_edited')).length, 1, 'withAlert=' + withAlert);
        assert.strictEqual((await events(cid)).length, 1);
      }
    });
    await t('F4-2 처음 확인한 뒤 저장 전에 다른 사람이 금액을 바꾸면 덮지 않는다 (알림 유무 모두)', async () => {
      for (const withAlert of [false, true]) {
        const cid = await camp();
        if (withAlert) await query(`INSERT INTO campaign_price_alerts (campaign_id, opt_key, report_count) VALUES ($1, '', 2)`, [cid]);
        between = { re: /SELECT id FROM campaign_price_alerts WHERE campaign_id = \$1/, run: () => db.query(
          `UPDATE recruit_campaigns SET work_detail = $2::jsonb WHERE id = $1`, [cid, JSON.stringify({ productLines: '가짜 상품 - 결제금액 19,000원', payAmount: 19000 })]) };
        const r = await post(cid, { action: 'edit', optKey: '', amount: 20900, seenAmount: 18620 });
        assert.strictEqual(between, null, '끼워 넣기가 실행됐다');
        assert.deepStrictEqual([r.status, r.body.code], [409, 'amount_changed'], 'withAlert=' + withAlert);
        assert.strictEqual((await wdOf(cid)).payAmount, 19000);
        assert.strictEqual((await events(cid)).length + (await events(cid, 'price_edited')).length, 0);
      }
    });
    await t('F5 금액은 고쳤는데 확인 기록만 실패 = 성공(다음에 한 번 더 묻는다)', async () => {
      const cid = await camp();
      const real = pool.query, realConnect = pool.connect;
      const failRecord = (sql, p) => (/INSERT INTO campaign_plan_events/.test(String(sql)) && p && p.includes('price_checked'))
        ? Promise.reject(new Error('forced record failure')) : query(sql, p);
      pool.query = failRecord;
      pool.connect = async () => { const c = await connect(); return { query: failRecord, release: c.release }; };
      try {
        const r = await post(cid, { action: 'edit', optKey: '', amount: 20900, seenAmount: 18620 });
        assert.deepStrictEqual([r.status, r.body.ok], [200, true]);
        assert.strictEqual((await post(cid, { action: 'same', seen: [{ optKey: '', amount: 20900 }] })).body.ok, true);
      } finally { pool.query = real; pool.connect = realConnect; }
      assert.strictEqual((await wdOf(cid)).payAmount, 20900);
      assert.strictEqual((await events(cid)).length, 0);
      assert.strictEqual((await get(cid)).needed, true);
    });
    await t('F6 가격 신고 스위치를 꺼도 게시 확인의 금액 고치기는 된다(열린 알림도 닫는다)', async () => {
      const cid = await camp();
      const aid = (await one(`INSERT INTO campaign_price_alerts (campaign_id, opt_key, report_count) VALUES ($1, '', 2) RETURNING id`, [cid])).id;
      // 스위치는 모듈을 읽을 때 정해진다 — 끈 채로 새로 읽는다
      const reportPath = require.resolve(path.join(SERVER, 'src/services/campaignPriceReport.service'));
      const loaded = require.cache[reportPath];
      delete require.cache[reportPath];
      process.env.CAMPAIGN_PRICE_REPORT = '0';
      try {
        const off = require(reportPath);
        assert.strictEqual(off.ENABLED, false);
        const r = await off.editCampaignPrice({ campaignId: cid, optKey: '', amount: 20900, seenAmount: 18620, by: '직원갑' });
        assert.strictEqual(r.ok, true, JSON.stringify(r));
      } finally { delete process.env.CAMPAIGN_PRICE_REPORT; require.cache[reportPath] = loaded; }
      assert.strictEqual((await wdOf(cid)).payAmount, 20900);
      assert.strictEqual((await one(`SELECT resolution FROM campaign_price_alerts WHERE id = $1`, [aid])).resolution, 'edited');
      assert.deepStrictEqual((await events(cid, 'price_edited')).map(e => e.detail.via), ['publish_check']);
    });

    // ── G. 리뷰오더 연결 ──
    const sw = require('../src/utils/bidirSwitch');
    const { linkSharedOrder } = require('../src/services/sharedPatch.service');
    const { projectOrderToCampaign } = require('../src/utils/orderToCampaignProjection');
    const { _woCampaignPrefill, _woProductMode } = require('../src/utils/woCampaignPrefill.generated');
    const { productSummaryText } = require('../src/utils/orderProductSummary');
    await query(`INSERT INTO app_settings (key, value) VALUES ('bidir_sync', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, ['{"in2rw":"apply","push":"off","campaign_edit":"on"}']);
    sw._resetBidirSwitchCacheForTest();
    const linkedSetup = async (tag, products) => {
      const sid = `ro_ppc_${tag}`, cid = `camp_ppc_link_${tag}`;
      const json = JSON.stringify(products);
      const res = await fetch(`${base}/api/order/intake`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-intake-key': 'test-intake' }, body: JSON.stringify({
        source_system: 'inadd_intranet', source_review_order_id: sid, source_revision: 1, idempotency_key: `${sid}:1:a`,
        title: '가짜 게시확인 오더 ' + tag, recruit_count: 10, review_fee: 1000, purchase_time: '13:00 ~ 18:00',
        review_guide: '[리뷰등록 가이드]\n사진 3장', special_notes: '', product_url: 'https://www.coupang.com/vp/products/5',
        inflow_type: 'link', purchase_channel: '쿠팡', delivery_type: '실배송', review_type: '포토', skip_weekends: false, requester_name: '가짜AE',
        product_options_json: json, product_option: productSummaryText(json), pay_amount: 0 }) });
      assert.strictEqual(res.status, 200, await res.clone().text());
      const w = await one('SELECT * FROM work_orders WHERE source_review_order_id = $1', [sid]);
      const proj = projectOrderToCampaign(w);
      const pre = _woCampaignPrefill(JSON.parse(JSON.stringify(w)));
      await query(
        `INSERT INTO recruit_campaigns (id, title, source_work_order_id, recruit_total, review_fee, time_range, window_start, window_end,
           delivery_type, review_type, work_kind, skip_weekends, channel, channel_custom, landing_url, thumbnail_url, daily_limit, participation_mode, status, work_detail,
           linked_sheet_id, linked_tab_name)
         VALUES ($1, '가짜 공고', $2, $3, $4, $5, '13:00', '18:00', $6, $7, 'review', $8, $9, '', $10, $11, $12, TRUE, 'draft', $13::jsonb, 'sheet_ppc', $14)`,
        [cid, w.id, Number(proj.recruit_total), Number(proj.review_fee), pre.time_range, proj.delivery_type, proj.review_type,
          proj.skip_weekends === '1', proj.channel, proj.landing_url, proj.thumbnail_url, Number(proj.daily_limit) || 1,
          JSON.stringify({ inflowType: 'link', reviewGuide: pre.wd_review, specialNotes: pre.wd_notes, reviewGuideImages: [], specialNotesImages: [], productLines: pre.wd_product }),
          `tab_ppc_${tag}`]);
      for (const o of (_woProductMode(JSON.parse(JSON.stringify(w))) === 'opt' ? proj.options : [])) {
        const [pName, oKey] = o.key.split('|');
        await query(`INSERT INTO campaign_options (campaign_id, opt_key, product_name, unit_kind, option_url, pay_amount, recruit_total, daily_limit, status, sort_order)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', 0)`,
          [cid, oKey || pName, pName, o.unit_kind, o.option_url, Number(o.pay_amount) || 0, Number(o.recruit_total) || 0, Number(o.daily_limit) || 0]);
      }
      await query('UPDATE work_orders SET linked_campaign_id = $2 WHERE id = $1', [w.id, cid]);
      const ln = await linkSharedOrder({ workOrderId: w.id, actor: '시험' });
      assert.strictEqual(ln.body.state, 'on', JSON.stringify(ln.body));
      const wo = async () => one('SELECT * FROM work_orders WHERE id = $1', [w.id]);
      return { cid, wo, products: async () => JSON.parse((await wo()).product_options_json), version: async () => Number((await wo()).sync_version),
        saves: async () => Number((await one('SELECT COUNT(*) n FROM work_order_shared_snapshots WHERE work_order_id = $1', [w.id])).n) };
    };
    const single = (pay) => [{ name: '샴푸', url: 'https://www.coupang.com/vp/products/5', option_schema_version: 2, product_mode: 'none',
      base: { pay, count: 10, daily: 2, review_type_mix: [] }, options: [] }];
    const opted = [{ name: '탈취제', url: '', option_schema_version: 2, product_mode: 'opt', base: { pay: 0, count: 0, daily: 0, review_type_mix: [] }, options: [
      { option_1: { name: '', value: '블랙' }, label: '블랙', url: '', pay: 15900, count: 5, daily: 1, review_type_mix: [] },
      { option_1: { name: '', value: '화이트' }, label: '화이트', url: '', pay: 21500, count: 5, daily: 1, review_type_mix: [] }] }];

    await t('G1 연결 공고 — linked true · 리뷰오더 금액까지 · 버전 한 번만', async () => {
      const c = await linkedSetup('one', single(13000));
      const g = await get(c.cid);
      assert.deepStrictEqual([g.linked, g.needed, g.items[0].currentAmount], [true, true, 13000]);
      const n0 = await c.saves();
      const rs = await Promise.all([1, 2].map(() => post(c.cid, { action: 'edit', optKey: '', amount: 12500, seenAmount: 13000 })));
      assert.deepStrictEqual(rs.map(r => r.status).sort(), [200, 409], JSON.stringify(rs.map(r => r.body)));
      assert.deepStrictEqual(rs.find(r => r.status === 200).body, { ok: true, oldAmount: 13000, newAmount: 12500, linked: true });
      assert.strictEqual((await c.products())[0].base.pay, 12500);
      assert.ok(/결제금액 12,500원/.test((await wdOf(c.cid)).productLines));
      assert.strictEqual(await c.saves(), n0 + 1, '리뷰오더 저장은 한 번');
      assert.strictEqual((await events(c.cid, 'price_edited')).length, 1);
      assert.strictEqual((await events(c.cid)).length, 1);
    });
    await t('G2 연결 공고 — 같은 금액으로 되돌아갔다가 다시 고쳐도 리뷰오더가 따라온다(옛 저장 번호를 재사용하지 않는다)', async () => {
      const c = await linkedSetup('back', single(13000));
      for (const [seen, amount] of [[13000, 12500], [12500, 13000], [13000, 12500]]) {
        const r = await post(c.cid, { action: 'edit', optKey: '', amount, seenAmount: seen });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual((await c.products())[0].base.pay, amount, `${seen}→${amount}`);
      }
    });
    await t('G2-2 연결 공고 — 두 사람이 서로 다른 금액을 동시에 넣으면 하나만 들어간다(뒤의 값이 덮지 않는다)', async () => {
      const c = await linkedSetup('race', single(13000));
      const rs = await Promise.all([12500, 12000].map(amount => post(c.cid, { action: 'edit', optKey: '', amount, seenAmount: 13000 })));
      assert.deepStrictEqual(rs.map(r => r.status).sort(), [200, 409], JSON.stringify(rs.map(r => r.body)));
      const won = rs.find(r => r.status === 200).body.newAmount;
      assert.strictEqual((await c.products())[0].base.pay, won);
      assert.strictEqual((await wdOf(c.cid)).payAmount, won);
    });
    await t('G2-3 연결 공고 — 금액 확인을 지난 뒤 다른 저장이 먼저 들어가면 덮지 않는다', async () => {
      const c = await linkedSetup('late', single(13000));
      let first = null;
      between = { re: /SELECT state FROM work_order_shared_snapshots/, run: async () => { first = await post(c.cid, { action: 'edit', optKey: '', amount: 12000, seenAmount: 13000 }); } };
      const r = await post(c.cid, { action: 'edit', optKey: '', amount: 12500, seenAmount: 13000 });
      assert.strictEqual(first && first.status, 200, JSON.stringify(first));
      assert.deepStrictEqual([r.status, r.body.code], [409, 'amount_changed'], JSON.stringify(r.body));
      assert.strictEqual((await c.products())[0].base.pay, 12000);
      assert.strictEqual((await wdOf(c.cid)).payAmount, 12000);
      assert.strictEqual((await events(c.cid, 'price_edited')).length, 1);
    });
    // 리뷰오더 공유 저장이 끝난 직후(공고 행을 잠그기 전)에 run 을 한 번 끼워 넣는다
    const afterShared = async (c, amount, run, work) => {
      const real = pool.connect; let armed = true;
      pool.connect = async () => {
        if (armed && (await c.products())[0].base.pay === amount) { armed = false; await run(); }
        return real();
      };
      try { const r = await work(); assert.strictEqual(armed, false, '끼워 넣기가 실행됐다'); return r; } finally { pool.connect = real; }
    };
    await t('G2-4 연결 공고 — 공유 저장 직후 더 새 금액이 들어오면 공고를 옛 금액으로 되돌리지 않는다(되돌린 금액 포함)', async () => {
      for (const newer of [12000, 13000]) {
        const c = await linkedSetup('after' + newer, single(13000));
        let second = null;
        const r = await afterShared(c, 12500, async () => { second = await post(c.cid, { action: 'edit', optKey: '', amount: newer, seenAmount: 12500 }); },
          () => post(c.cid, { action: 'edit', optKey: '', amount: 12500, seenAmount: 13000 }));
        assert.strictEqual(second.status, 200, JSON.stringify(second));
        assert.deepStrictEqual([(await c.products())[0].base.pay, (await wdOf(c.cid)).payAmount], [newer, newer], '리뷰오더·공고가 같은 금액');
        assert.deepStrictEqual([r.status, r.body.code], [409, 'amount_changed'], JSON.stringify(r.body));
      }
    });
    await t('G2-5 연결 공고 — 가격 알림 팝업의 [금액 고치기]도 더 새 금액을 덮지 않는다', async () => {
      const c = await linkedSetup('afteralert', single(13000));
      const id = (await one(`INSERT INTO campaign_price_alerts (campaign_id, opt_key, report_count) VALUES ($1, '', 2) RETURNING id`, [c.cid])).id;
      const r = await afterShared(c, 12500, async () => {
        assert.strictEqual((await post(c.cid, { action: 'edit', optKey: '', amount: 12000, seenAmount: 12500 })).status, 200);
        await query('UPDATE campaign_price_alerts SET resolved_at = NULL WHERE id = $1', [id]);
      }, () => require('../src/services/campaignPriceReport.service').resolveAlert({ id, action: 'edit', amount: 12500, by: '직원갑' }));
      assert.deepStrictEqual([(await c.products())[0].base.pay, (await wdOf(c.cid)).payAmount], [12000, 12000]);
      assert.deepStrictEqual([r.ok, r.reason], [false, 'amount_changed'], JSON.stringify(r));
    });
    await t('G2-6 연결 공고 — 리뷰오더만 바뀌고 공고가 안 따라왔으면 종전대로 공고를 맞춘다', async () => {
      const c = await linkedSetup('skip', single(13000)); const old = await wdOf(c.cid);
      const r = await afterShared(c, 12500, () => query('UPDATE recruit_campaigns SET work_detail = $2::jsonb WHERE id = $1', [c.cid, JSON.stringify(old)]),
        () => post(c.cid, { action: 'edit', optKey: '', amount: 12500, seenAmount: 13000 }));
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.deepStrictEqual([(await c.products())[0].base.pay, (await wdOf(c.cid)).payAmount], [12500, 12500]);
    });
    await t('G3 연결 옵션 공고 — 그 옵션만 · 열린 알림이 있으면 알림 길로 닫는다', async () => {
      const c = await linkedSetup('opt', opted);
      await query(`INSERT INTO campaign_price_alerts (campaign_id, opt_key, report_count) VALUES ($1, '화이트', 2)`, [c.cid]);
      const r = await post(c.cid, { action: 'edit', optKey: '화이트', amount: 19900, seenAmount: 21500 });
      assert.deepStrictEqual([r.status, r.body], [200, { ok: true, oldAmount: 21500, newAmount: 19900, linked: true }]);
      assert.deepStrictEqual((await c.products())[0].options.map(o => o.pay), [15900, 19900]);
      assert.deepStrictEqual(await optPay(c.cid), [15900, 19900]);
      assert.strictEqual(Number((await one(`SELECT COUNT(*) n FROM campaign_price_alerts WHERE campaign_id = $1 AND resolved_at IS NULL`, [c.cid])).n), 0);
    });
    await t('G4 리뷰오더와 갈라진 공고 — 종전 안내 그대로 · 아무것도 안 바뀐다', async () => {
      const c = await linkedSetup('div', opted);
      await option(c.cid, '자스민', 7000, { product: '탈취제', sort: 9 });
      const v0 = await c.version();
      const r = await post(c.cid, { action: 'edit', optKey: '블랙', amount: 14000, seenAmount: 15900 });
      assert.ok(r.status === 409 && /오더·공고 다름/.test(r.body.error), JSON.stringify(r));
      assert.strictEqual(await c.version(), v0);
      assert.deepStrictEqual(await optPay(c.cid), [15900, 21500, 7000]);
      assert.strictEqual((await events(c.cid)).length, 0);
    });

    // ── H. 권한·기록·개인정보 ──
    await t('H1 광고주·리뷰어·비로그인 거절 · 인트라넷 직원 허용', async () => {
      const cid = await camp();
      const body = { action: 'same', seen: [{ optKey: '', amount: 18620 }] };
      for (const claims of [{ role: 'advertiser', name: '광고주', advertiser_id: 1 }, { role: 'advertiser', via: 'link', name: '광고주', advertiser_id: 1 },
        { role: 'admin', via: 'reviewer_campaign', iu: 'rv', ia: true, name: '리뷰어관리' }, { role: 'staff', aud: 'reviewer-app', name: '리뷰어' }, null]) {
        for (const [method, b] of [['GET', undefined], ['POST', body]]) {
          const r = await hit(method, cid, b, claims);
          assert.ok(r.status === 401 || r.status === 403, `${method} ${claims && claims.role} ${r.status}`);
        }
      }
      assert.strictEqual((await events(cid)).length, 0);
      assert.strictEqual((await get(cid, { role: 'staff', via: 'intranet', ae: false, name: '명단밖직원' })).needed, true);
    });
    await t('H2 응답에 리뷰어 이름·전화·주문번호가 없다', async () => {
      const cid = await camp();
      await buy(cid, '20900', { phone: '010-9999-8888' });
      const g = await get(cid);
      assert.strictEqual(g.items[0].recent.amount, 20900);
      assert.ok(!/가짜구매자|9999|8888|SECRET-ORDER/.test(JSON.stringify(g)), JSON.stringify(g));
    });
    await t('H3 작업 로그 이름 = 게시 전 가격 확인 · [📅 인원] 이력에는 안 섞인다', async () => {
      const cid = await camp();
      await post(cid, { action: 'same', seen: [{ optKey: '', amount: 18620 }] });
      const log = await require('../src/services/tabActivityLog.service').tabActivityLog({ sheetId: 'sheet_' + cid, tabName: 'sheet_' + cid, kind: 'quota', pool });
      assert.deepStrictEqual(log.items.map(i => i.message), ['게시 전 가격 확인']);
      const ov = await require('../src/services/campaignPlan.service').getPlanOverview(cid);
      assert.deepStrictEqual(ov.events.map(e => e.action), []);
    });
  } finally { srv.close(); }

  console.log(`\n✅ publishPriceCheck: ${passed}개 통과`);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
