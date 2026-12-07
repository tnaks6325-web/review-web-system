/**
 * bookingIntranetWeekendDeadEnd.test.js — 네이버예약리뷰 오더의 인트라넷 원본 수정이 「주말 제외」 칸에 막히는 막다른 길(결정 459 후속).
 *
 * 인트라넷 7단계 수정 창은 예약 오더 본문에서 날짜 관련 칸 중 주말 제외·제외일(skip_weekends·holidays)을 뺀다(REVIEW_ORDER_BOOKING_OMIT_FIELDS)
 * 그런데 같은 창은 bidir.weekends=1(주말을 아는 창)을 싣는다 → 리뷰웹이 빠진 칸을 「비우기」로 읽어, 연결(bidir on)된 예약 오더의 원본 수정이 전부
 * 409 field_not_editable(주말 제외)로 막힌다(주소만 고쳐도). 영수증 오더는 같은 문제를 PR #1926 이 고쳤다(`workKindOmitsDateFields` 한 곳).
 *
 * ★ 이 시험은 실제 인트라넷 창이 보내는 본문(7단계 bidir 표시 전부 + 예약 오더 payload)을 그대로 재현한다.
 * ★ 스위치는 코드 기본값(campaign_edit off · publish_reconcile off)과 켠 값 둘 다 — 운영 값은 모른다.
 * BKW_SOFT=1 이면 실패해도 끝까지 돌려 모은다(RED 기록용).
 * 실행: node tests/bookingIntranetWeekendDeadEnd.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');

const SOFT = process.env.BKW_SOFT === '1';
let pass = 0, fail = 0;
const t = (name, cond, extra) => {
  if (!cond) {
    const msg = name + (extra !== undefined ? ' — ' + JSON.stringify(extra).slice(0, 500) : '');
    if (SOFT) { fail++; console.log('  ✗ ' + msg); return; }
    assert(cond, msg);
  }
  pass++; console.log('  ✓ ' + name);
};
const SERVER = path.join(__dirname, '..');
const S = p => fs.readFileSync(path.join(SERVER, p), 'utf8');
const TEMPLATE = { core: ['번호', '구매일자', '주문번호', '수취인', 'id', '연락처', '주소', '은행', '계좌번호', '예금주', '결제금액', '리뷰', '입금', '비고'] };
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-booking-weekend-secret';
process.env.ORDER_INTAKE_KEY = 'test-intake-key-booking-weekend';
process.env.REVIEW_INSPECT = '0';
process.env.BOOKING_CAPTURE_CHECK = '0';
process.env.WORKBOARD_V2_ENABLED = '1';

const DAY = 86400000;
const kstYmd = ms => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
const NOW = Date.now();
const D1 = kstYmd(NOW + 9 * DAY), D2 = kstYmd(NOW + 10 * DAY), D3 = kstYmd(NOW + 12 * DAY);

async function openDb() {
  const mod = process.env.PGLITE_MODULE || '@electric-sql/pglite';
  const { PGlite } = require(mod);
  const base = path.dirname(require.resolve(mod));
  const ext = n => require(require.resolve('@electric-sql/pglite/contrib/' + n, { paths: [base] }))[n];
  const extensions = {};
  try { extensions.pgcrypto = ext('pgcrypto'); extensions.pg_trgm = ext('pg_trgm'); } catch (_) { /* 아래 확인 */ }
  const db = new PGlite({ extensions });
  const dir = path.join(SERVER, 'migrations');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    try { await db.exec(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { /* PGlite 에서 안 도는 몇 파일 */ }
  }
  return db;
}
function poolOf(db) {
  let chain = Promise.resolve();
  const raw = async (sql, params) => {
    const r = await db.query(sql, params || []);
    return { rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length };
  };
  const connect = async () => {
    let release; const wait = chain; chain = new Promise(r => { release = r; }); await wait;
    return { query: raw, release() { release(); } };
  };
  return { query: raw, connect, on() {}, end: async () => {} };
}
function fakeRes() {
  const res = { statusCode: 200, body: null, headers: {} };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.set = (k, v) => { res.headers[k] = v; return res; };
  res.setHeader = res.set;
  res.send = b => { res.body = b; return res; };
  return res;
}
function handlerOf(router, method, p) {
  const layer = router.stack.find(l => l.route && l.route.path === p && l.route.methods[method]);
  assert(layer, '실제 처리기 경로: ' + method + ' ' + p);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

/** 인트라넷 예약 오더 본문 — `buildReviewOrderSourcePayload` + `reviewOrderApplyBookingRule`/`reviewOrderApplyBookingPayloadRule` 뒤 모양 그대로
 *  (구매 칸·하루 건수·주말 제외(skip_weekends)·제외일(holidays) 없음 · 시작일 = 첫 이용일 · 총 모집·결제합계는 날짜표에서 계산). */
function intranetBody({ sid, rev, mode = 'refund', over = {}, productsOver = null, kind = 'booking' }) {
  const free = mode === 'free';
  const place = {
    name: '가짜식당 강남점', url: 'https://booking.naver.com/booking/6/bizes/000000', option_schema_version: 2, product_mode: 'none',
    base: { pay: free ? 0 : 25000, count: 6, daily: 0, review_type_mix: [] }, options: [],
    booking: { pay_mode: free ? 'free' : 'refund', dates: [{ date: D1, count: 2 }, { date: D2, count: 1 }, { date: D3, count: 3 }],
      review_deadline_days: 3, place_address: '서울 가짜구 가짜로 1' },
  };
  const products = productsOver ? productsOver(JSON.parse(JSON.stringify(place))) : [place];
  return {
    requester_id: 'u-fake-1', requester_username: 'fake-owner', requester_name: '가짜등록자',
    source_review_order_id: sid, source_revision: rev, workboard_schema_version: 2, idempotency_key: `${sid}:${rev}`,
    work_series_id: sid, work_round: 1,
    intranet_advertiser_id: '', intranet_advertiser_name: '', intranet_advertiser_contact: '', intranet_advertiser_business_number: '',
    sales_id: '', quote_id: '', contract_number: '',
    title: `[가짜] 가짜식당 예약리뷰 ${free ? '무료' : '환급'}`, ae_name: '가짜등록자', work_manager: free ? '박은비' : '박세희', manager_name: '가짜담당',
    work_kind: kind, start_date: D1, recruit_count: 6, review_fee: free ? 3000 : 5000, pay_amount: free ? 0 : 150000,
    product_option: `[매장/날짜/인원] 1. 가짜식당 강남점 - ${D1} 2명 / ${D2} 1명 / ${D3} 3명`,
    product_options_json: JSON.stringify(products), product_url: 'https://booking.naver.com/booking/6/bizes/000000',
    review_guide: '맛·분위기 사진 3장 이상', special_notes: '가짜 특이사항',
    ...over,
  };
}

(async () => {
  console.log('\n▶ 네이버예약리뷰 — 인트라넷 원본 수정이 「주말 제외」에 막히는 막다른 길(실제 창 본문 재현)\n');
  const wdog = setTimeout(() => { console.error('❌ 시험이 멈췄다'); process.exit(2); }, 280000);
  const db = await openDb();
  const pool = poolOf(db);
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  const q = (s, p) => pool.query(s, p);
  await q(`INSERT INTO app_settings (key, value) VALUES ('worktable_template', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(TEMPLATE)]);
  const sse = require('../src/utils/sse'); sse.broadcast = () => undefined;

  const orders = require('../src/routes/order.routes');
  const campaignRoutes = require('../src/routes/campaign.routes');
  const intakeH = handlerOf(orders, 'post', '/intake');
  const revisionH = handlerOf(orders, 'put', '/intake/source/:sourceReviewOrderId');
  const acceptH = orders.handlers.orderAdminAccept;
  const createH = handlerOf(campaignRoutes, 'post', '/admin/create');
  const ADMIN = { name: '가짜관리자', role: 'master', id: 1, username: 'fake-admin' };
  const adminJwt = jwt.sign({ role: 'master', name: ADMIN.name, id: 1, username: 'fake-admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const call = async (h, { body = {}, params = {}, query = {}, headers = {}, admin } = {}) => {
    const res = fakeRes(); let err = null;
    const req = { body, params, query, headers: { 'x-intake-key': process.env.ORDER_INTAKE_KEY, ...headers }, ip: '127.0.0.1', get: () => '', path: '/x', method: 'POST', ...(admin ? { admin } : {}) };
    await h(req, res, e => { err = e; });
    if (err) res.error = err;
    return res;
  };
  const runChain = async (method, p, { token, params = {}, query = {}, body = {} } = {}) => {
    const layer = campaignRoutes.stack.find(l => l.route && l.route.path === p && l.route.methods[method]);
    assert(layer, '라우트: ' + method + ' ' + p);
    const res = fakeRes(); const req = { body, params, query, headers: token ? { authorization: 'Bearer ' + token } : {}, ip: '127.0.0.1', baseUrl: '/api/campaign', path: p, get: () => '', method: method.toUpperCase() };
    const hs = layer.route.stack.map(s => s.handle);
    let i = 0;
    await new Promise(resolve => {
      const next = e => { if (e) { res.error = e; return resolve(); } const h = hs[i++]; if (!h) return resolve(); Promise.resolve(h(req, res, next)).then(() => {}, err => { res.error = err; resolve(); }); };
      setTimeout(resolve, 20000);
      const oj = res.json; res.json = b => { oj(b); resolve(); return res; };
      const os = res.send; res.send = b => { os(b); resolve(); return res; };
      next();
    });
    return res;
  };
  const rowOf = async id => (await q('SELECT * FROM work_orders WHERE id = $1', [id])).rows[0];
  const setSw = async (o = {}) => {
    await q(`INSERT INTO app_settings (key, value) VALUES ('bidir_sync', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify({ in2rw: 'apply', push: 'off', campaign_edit: 'off', publish_reconcile: 'off', ...o })]);
    require('../src/utils/bidirSwitch')._resetBidirSwitchCacheForTest();
  };
  // 실제 인트라넷 7단계 수정 창이 싣는 bidir 표시 전부(review-orders.js fullBidirEdit + inflow)
  const REAL = { money: 1, guide: 1, counts: 1, weekends: 1, structure: 1, rename: 1, reviewtype: 1, delivery: 1, mode: 1, inflow: 1 };
  const lockedRes = r => r.statusCode === 409 && r.body && r.body.code === 'booking_calendar_locked';
  const isWeekendDeadEnd = r => r.statusCode === 409 && /주말 제외|field_not_editable/.test(JSON.stringify(r.body || {}));

  console.log('0) 준비 — 예약 오더 접수 · 공고 발행 · 양방향 연결(on)');
  const sid = 'ro_bk_wk_c';
  const first = await call(intakeH, { body: intranetBody({ sid, rev: 1 }) });
  t('새 오더 접수', first.statusCode < 300 && first.body && first.body.ok !== false, first.body);
  let wo = (await q('SELECT * FROM work_orders WHERE source_review_order_id = $1', [sid])).rows[0];
  await call(acceptH, { body: { id: wo.id }, admin: ADMIN });
  wo = await rowOf(wo.id);
  const cr = await call(createH, { admin: ADMIN, headers: { authorization: 'Bearer ' + adminJwt }, body: {
    title: '가짜식당 강남점 방문 체험', participation_mode: true, status: 'active', work_kind: 'booking',
    linked_sheet_id: wo.linked_tab_sheet_id, linked_tab_name: wo.linked_tab_name, linked_tab_gid: wo.linked_tab_gid, source_work_order_id: wo.id,
    recruit_total: 6, daily_limit: 6, max_slots: 6, hold_ttl_min: 20, review_fee: 5000, window_start: '00:00', window_end: '23:59', close_buffer_min: 0,
    skip_weekends: false, multi_account_mode: false, thumbnail_url: '', review_type: '', review_type_mix: [], delivery_type: '', channel: '네이버',
    transfer_bank: 'kbank', transfer_memo: '인애드', work_detail: { guide: '방문 후 솔직한 리뷰를 남겨 주세요.' },
    options: [{ optKey: '가짜식당 강남점', productName: '가짜식당 강남점', unitKind: 'product', payAmount: 25000, recruitTotal: 6, dailyLimit: 0, optionUrl: 'https://booking.naver.com/booking/6/bizes/000000' }] } });
  const campId = cr.body && cr.body.data && cr.body.data.id;
  await setSw({ campaign_edit: 'on' });
  const sp = require('../src/services/sharedPatch.service');
  await sp.linkSharedOrder({ workOrderId: wo.id, actor: '가짜관리자' });
  await require('../src/services/sharedReconcile.service').reconcileOnPublish({ workOrderId: wo.id, campaignId: campId, actor: '가짜관리자' });
  wo = await rowOf(wo.id);
  t('준비: 공고 발행 · 연결 상태 on', !!campId && wo.bidir_state === 'on', { camp: campId, st: wo.bidir_state });
  const baseV = async () => Number((await rowOf(wo.id)).sync_version);
  const srev = async () => Number((await rowOf(wo.id)).source_revision);
  const send = async (productsOver, over = {}, flags = REAL) => {
    const cur = await srev();
    return call(revisionH, { params: { sourceReviewOrderId: sid }, body: intranetBody({ sid, rev: cur + 1, productsOver, over: { bidir: { base_sync_version: await baseV(), ...flags }, ...over } }) });
  };
  const noWrite = async (fn) => {
    const b = JSON.stringify([(await rowOf(wo.id)).sync_version, await srev(), (await rowOf(wo.id)).recruit_count, (await rowOf(wo.id)).product_options_json]);
    const r = await fn();
    const a = JSON.stringify([(await rowOf(wo.id)).sync_version, await srev(), (await rowOf(wo.id)).recruit_count, (await rowOf(wo.id)).product_options_json]);
    return { r, same: a === b };
  };

  const SWITCHES = [['스위치 코드 기본값(campaign_edit off · publish_reconcile off)', { campaign_edit: 'off', publish_reconcile: 'off' }], ['campaign_edit on', { campaign_edit: 'on', publish_reconcile: 'off' }]];

  console.log('\n1) ★★★ 운영 재현 ① — 연결 on 예약 오더의 원본 수정(주소만) · 실제 창 표시(weekends 포함)');
  let n = 0;
  for (const [label, sw] of SWITCHES) {
    await setSw(sw);
    n++;
    const r = await send(p => { p.booking.place_address = `서울 가짜구 가짜로 ${100 + n}`; return [p]; });
    t(`★★★ [RED→GREEN] 주소만 수정 · ${label} → 200 · 「주말 제외」에 막히지 않는다`, r.statusCode === 200 && r.body && r.body.ok !== false && !isWeekendDeadEnd(r), { status: r.statusCode, body: JSON.stringify(r.body).slice(0, 300) });
    const p = JSON.parse((await rowOf(wo.id)).product_options_json)[0];
    t('  저장됨: 주소가 새 값 · 날짜·인원 그대로', p.booking.place_address === `서울 가짜구 가짜로 ${100 + n}` && JSON.stringify(p.booking.dates.map(d => d.date)) === JSON.stringify([D1, D2, D3]), p.booking);
  }
  t('  (대조) 같은 저장에 weekends 표시가 없는 옛 창은 처음부터 주말 칸을 받지 않아 막히지 않는다(종전 그대로)', await (async () => {
    await setSw(); const r = await send(p => { p.booking.place_address = '서울 가짜구 옛 창'; return [p]; }, {}, { money: 1, guide: 1, counts: 1, inflow: 1 }); return r.statusCode === 200; })());

  console.log('\n2) ★★★ 운영 재현 ② — 열린 칸 수정(예약 링크 · 1인 결제금액 · 특이사항 · 매장 주소) · 실제 창 표시');
  for (const [label, sw] of SWITCHES) {
    await setSw(sw);
    n++;
    const r = await send(p => { p.url = `https://booking.naver.com/booking/6/bizes/${200 + n}`; p.base.pay = 26000 + n; p.booking.place_address = `서울 가짜구 열린 칸 ${n}`; return [p]; },
      { special_notes: `주차 가능 ${n}`, pay_amount: (26000 + n) * 6, product_url: `https://booking.naver.com/booking/6/bizes/${200 + n}` });
    t(`★★★ [RED→GREEN] 링크·1인 금액·주소·특이사항 수정 · ${label} → 200`, r.statusCode === 200 && r.body && r.body.ok !== false && !isWeekendDeadEnd(r), { status: r.statusCode, body: JSON.stringify(r.body).slice(0, 300) });
    const w = await rowOf(wo.id); const p = JSON.parse(w.product_options_json)[0];
    t('  저장됨: 링크 · 1인 결제금액 · 주소 · 특이사항', p.url.endsWith(String(200 + n)) && Number(p.base.pay) === 26000 + n && p.booking.place_address === `서울 가짜구 열린 칸 ${n}` && w.special_notes === `주차 가능 ${n}`, { url: p.url, pay: p.base.pay, sn: w.special_notes });
  }
  await setSw();

  console.log('\n3) ★★★ 잠금은 하나도 약해지지 않는다 — 실제 창 표시로 보내도 결정 414 잠금 표 그대로(쓰기 0)');
  {
    const cases = [
      ['날짜 바꾸기', p => { p.booking.dates[1].date = kstYmd(NOW + 11 * DAY); return [p]; }, {}, 'dates'],
      ['날짜별 인원 늘리기(총 모집 포함)', p => { p.booking.dates[2].count = 4; p.base.count = 7; return [p]; }, { recruit_count: 7, pay_amount: 7 * 25000 }, 'dates'],
      ['진행 방식 환급형 → 무료체험형', p => { p.booking.pay_mode = 'free'; p.base.pay = 0; return [p]; }, { pay_amount: 0 }, 'pay_mode'],
      ['리뷰 마감(이용일 + N일) 바꾸기', p => { p.booking.review_deadline_days = 5; return [p]; }, {}, 'review_deadline_days'],
      ['매장 이름 바꾸기', p => { p.prev_name = p.name; p.name = '가짜식당 역삼점'; return [p]; }, {}, 'place_name'],
    ];
    for (const [label, mut, over, key] of cases) {
      for (const [swLabel, sw] of SWITCHES) {
        await setSw(sw);
        const { r, same } = await noWrite(() => send(mut, over));
        t(`★ ${label} · ${swLabel} → 409 booking_calendar_locked(${key}) · 쓰기 0`, lockedRes(r) && Array.isArray(r.body.booking_locked) && r.body.booking_locked.includes(key) && same, { st: r.statusCode, code: r.body && r.body.code, locked: r.body && r.body.booking_locked, same });
      }
    }
    await setSw();
    // 무료체험형에 결제금액을 넣는 계약 깨짐(열린 칸이라도)도 그대로 409
    const free = await (async () => { const { r, same } = await noWrite(() => send(p => { p.booking.pay_mode = 'free'; p.base.pay = 1000; return [p]; }, { pay_amount: 6000 })); return { r, same }; })();
    t('★ 진행 방식을 바꾸면서 결제금액을 넣어도 409(booking_calendar_locked) · 쓰기 0', lockedRes(free.r) && free.same, free.r.body);
  }

  console.log('\n4) 관리자 공고 창 큰 [저장](campaign 출처) · 예약 오더 — 주말 제외에 막히지 않는다');
  {
    await setSw({ campaign_edit: 'on', publish_reconcile: 'off' });
    const tok = jwt.sign({ name: '가짜admin', role: 'admin', id: 7 }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const det = await runChain('get', '/admin/:id', { token: tok, params: { id: campId } });
    const dd = det.body || {};
    t('공고 상세(관리자) 읽힘', det.statusCode === 200 && !!(dd.data || dd.id), det.statusCode);
    const body2 = { ...(dd.data || {}), title: ((dd.data && dd.data.title) || '가짜') + ' (큰 저장)', options: dd.options || [], skip_weekends: (dd.data && dd.data.skip_weekends) === true };
    const w0 = await rowOf(wo.id);
    const sv = await runChain('put', '/admin/:id', { token: tok, params: { id: campId }, body: body2 });
    const w1 = await rowOf(wo.id);
    t('★★★ 관리자 공고 창 큰 [저장](campaign_edit on) → 200 · 「주말 제외」에 막히지 않는다 · 인원·날짜 그대로', sv.statusCode === 200 && !/주말 제외|field_not_editable/.test(JSON.stringify(sv.body)) && w1.recruit_count === w0.recruit_count && w1.product_options_json === w0.product_options_json, { status: sv.statusCode, body: JSON.stringify(sv.body).slice(0, 300) });
    await setSw();
  }

  console.log('\n5) 다른 종류 · 다른 출처는 종전 그대로(불변)');
  {
    // 정적: 같은 판정 한 곳(workKindOmitsDateFields) — 영수증·예약만 · sharedPatch 가 그 함수를 부른다(사본 0)
    const wkMod = require('../src/utils/workKind');
    t('★ workKindOmitsDateFields: 영수증·예약만 true · 리뷰·블로그·Q&A·빈 값·모르는 값 false', typeof wkMod.workKindOmitsDateFields === 'function'
      && wkMod.workKindOmitsDateFields('receipt') === true && wkMod.workKindOmitsDateFields('booking') === true
      && ['review', 'blog', 'qna', '', null, undefined, '모르는종류'].every(k => wkMod.workKindOmitsDateFields(k) === false), 'workKindOmitsDateFields');
    const src = S('src/services/sharedPatch.service.js');
    const flat = src.replace(/\s+/g, ' ');
    const blk = flat.slice(flat.indexOf('const _recvNoDates'), flat.indexOf('let droppedMoney'));
    t('★ sharedPatch 는 이 판정 함수 하나(workKindOmitsDateFields)를 부른다 — 종류 이름(receipt·booking)을 따로 적은 사본 0', /workKindOmitsDateFields\(/.test(blk) && !/'receipt'|'booking'/.test(blk), blk.slice(0, 300));
    t('★ 주말 칸을 뺄 때 출처 조건(intranet)은 그대로 — 리뷰웹발(rw_admin·campaign·reconcile) 저장은 이 판정을 타지 않는다', /const _recvNoDates = p\.origin === 'intranet' && /.test(blk));
    t('★ 예약 잠금 판정(bookingLockedChanges)은 주말 칸 제거보다 먼저 — 주말 칸을 빼는 줄이 예약 잠금을 건너뛰게 하지 않는다', src.indexOf('bc.bookingLockedChanges(') > 0 && src.indexOf('bc.bookingLockedChanges(') < src.indexOf('const _recvNoDates'));
    t('★ 예약 잠금 판정·잠금 표 단일 출처(BOOKING_EDITABLE_AFTER_ACCEPT_KEYS)는 이 변경이 건드리지 않았다(주말 제거 블록 밖)', !/BOOKING_EDITABLE_AFTER_ACCEPT_KEYS|bookingLockedChanges/.test(blk));
  }
  console.log('\n6) 다른 종류는 종전 그대로 — 같은 「주말 칸 빠진 저장」을 종류만 바꿔 직접 적용(공유 저장 · origin intranet · weekends 아는 창)');
  {
    // 이 줄의 목적: 영수증·예약이 아닌 종류는 주말 칸을 빼지 않는다(= 빠진 칸은 종전대로 거절된다). 종류만 바꿔 같은 입력을 넣는다.
    const probe = async kind => {
      await q('UPDATE work_orders SET work_kind = $2 WHERE id = $1', [wo.id, kind]);
      const cur = await rowOf(wo.id);
      const mine = sp.readSharedState(cur); mine.skip_weekends = '';   // 빠진 칸 = 빈 값(_sourceSharedMine 이 본문에 없는 칸을 이렇게 읽는다)
      mine.special_notes = '종류 ' + kind + ' 특이사항';
      const r = await sp.applySharedPatch({ workOrderId: wo.id, baseVersion: Number(cur.sync_version), origin: 'intranet', weekendsCapable: true, actor: '가짜', mine });
      return { st: r.status, code: r.body && r.body.code, fields: JSON.stringify((r.body && r.body.fields) || []).slice(0, 120) };
    };
    const out = {};
    for (const k of ['review', 'blog', 'qna', 'booking', 'receipt']) out[k] = await probe(k);
    console.log('    종류별 결과 ' + JSON.stringify(out));
    t('★★ 일반 리뷰 = 주말 칸이 빠지면 종전대로 409(field_not_editable · 주말 제외) — 이 변경이 건드리지 않았다', out.review.st === 409 && out.review.code === 'field_not_editable' && /skip_weekends/.test(out.review.fields), out.review);
    t('★★ 블로그 = 종전대로 409(field_not_editable · 주말 제외)', out.blog.st === 409 && out.blog.code === 'field_not_editable' && /skip_weekends/.test(out.blog.fields), out.blog);
    t('★★ Q&A = 종전대로 409(qna_calendar_locked)', out.qna.st === 409 && out.qna.code === 'qna_calendar_locked', out.qna);
    t('★★★ 예약 = 이제 주말 칸을 받지 않아 주말 제외로는 막히지 않는다', !(out.booking.code === 'field_not_editable' && /skip_weekends/.test(out.booking.fields)), out.booking);
    t('★★★ 영수증 = 종전(#1926)대로 주말 제외로 막히지 않는다(이 예약 픽스처는 영수증 묶음이 없어 영수증 잠금으로 거절되는 것이 정상 — 진짜 영수증 오더 재현은 receiptAdminEdit.test.js 14)', !(out.receipt.code === 'field_not_editable' && /skip_weekends/.test(out.receipt.fields)), out.receipt);
    await q('UPDATE work_orders SET work_kind = $2 WHERE id = $1', [wo.id, 'booking']);
  }
  clearTimeout(wdog);
  console.log(`\n${fail ? '❌' : '✅'} ${pass}개 통과${fail ? ` · ${fail}개 실패(SOFT)` : ''}\n`);
  await db.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
