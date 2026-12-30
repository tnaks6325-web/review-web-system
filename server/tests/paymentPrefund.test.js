/**
 * 회귀가드 — 입금관리 「케이뱅크 미리 보낸 돈」 (결정 452 · 계약 B 소비 쪽)
 *
 * 고정하는 것(완화 금지):
 *   §1 서버는 인트라넷 GET /api/review-paybacks/prefund 를 서버간 키(X-Api-Key 헤더)로 부르고 검증된 칸만 옮겨 담는다(다시 계산하지 않는다)
 *   §2 막힘(401/403)·오류·모양 다름·숫자가 아닌 칸·연결 실패 = ok:false (0 으로 꾸미지 않는다) · 모르는 상태 줄은 버린다
 *   §3 1분 캐시 · force 는 다시 부른다 · 실패는 캐시하지 않는다
 *   §4 라우트 = 입금관리와 같은 권한(admin/master) · 읽기 전용(GET 하나뿐) · 입금관리를 열 때 부른다
 *   §5 화면 — 보내야 할 돈(읽기 전용 · 「보내기는 대표님이 인트라넷에서」) · 못 받으면 「받지 못했습니다 + 다시 받기」(0 아님) · 0 은 실제 0 일 때만
 *   §6 작업별 남은 돈 — 새 방식 작업만 문구가 붙고 예전 방식·목록에 없는 작업은 아무것도 더하지 않는다 · 확인창 문구 · 「케이뱅크로」
 *   §8 (결정 452 · 2026-12-04 오후) 입금 대기 정규화 · 만들기/취소는 검증 뒤 인트라넷에 전달만(저장 0) · 오류 상태·문장 보존 · 연결 실패/키 문제 502 · 성공하면 캐시 비움
 *   §7 금지 UI — ↗ 아이콘·이니셜 아바타·체크박스 없음 · 이 화면의 쓰기 호출은 입금 대기 만들기·취소 두 주소뿐
 *   §9 입금 대기 화면 — 고르기(옛 인트라넷이면 꺼짐) · 합계·버튼 · 만들기(응답 유실·unknown 이면 같은 req_id 재사용 · 0원 이하 막힘)·취소 · 메시지 · 세션 끝 풀림 · 대기 카드·경고 · 이스케이프
 *
 * 실행: node tests/paymentPrefund.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0, fail = 0;
async function ta(name, fn) {
  try { await fn(); console.log('  ✓ ' + name); pass++; }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.stack || e)); fail++; }
}
const ROOT = path.join(__dirname, '..', '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

const OK = {
  ok: true, from: '2026-12-02', generated_at: '2026-12-02T01:00:00Z',
  today: { total: 2780000, new_works_total: 3000000, new_works_count: 2, settle_total: -120000, settle_count: 1, manual_total: -100000, sent_today: 5400000 },
  works: [
    { sheet_id: 'S1', tab_name: 'T1', state: 'sent', prefunded: 2300000, paid: 1060000, remaining: 1240000, settle_diff: null },
    { sheet_id: 'S2', tab_name: 'T2', state: 'to_send', prefunded: 0, paid: 0, remaining: 0, settle_diff: null },
    { sheet_id: 'S3', tab_name: 'T3', state: 'settle_proposed', prefunded: 1500000, paid: 1380000, remaining: 120000, settle_diff: 120000 },
    { sheet_id: 'S4', tab_name: 'T4', state: 'settled', prefunded: 800000, paid: 790000, remaining: 10000, settle_diff: 10000 },
    { sheet_id: 'S5', tab_name: 'T5', state: 'old_method', prefunded: null, paid: null, remaining: null, settle_diff: null },
  ],
};
function freshSvc() {
  const p = require.resolve('../src/services/trackB.service');
  delete require.cache[p];
  return require(p);
}

(async () => {
  console.log('\n▶ paymentPrefund 회귀가드 (결정 452)\n');
  const realFetch = global.fetch;
  const savedEnv = { k: process.env.INTRANET_API_KEY, b: process.env.INTRANET_API_BASE };
  process.env.INTRANET_API_KEY = 'k-test'; process.env.INTRANET_API_BASE = 'https://intra.test';

  await ta('§1 인트라넷 prefund 를 서버간 키로 받아 검증된 칸만 옮겨 담는다', async () => {
    const calls = [];
    global.fetch = async (url, opts) => { calls.push({ url, opts }); return { ok: true, status: 200, json: async () => ({ ...OK, extra: 'x', today: { ...OK.today, secret: 1 }, works: [...OK.works, { sheet_id: 'S9', tab_name: 'T9', state: 'sent', prefunded: 1, paid: 0, remaining: 1, settle_diff: null, reviewer: '홍길동' }] }) }; };
    const svc = freshSvc();
    const r = await svc.intranetPaybackPrefund({ force: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://intra.test/api/review-paybacks/prefund?collect=1', '인트라넷이 통장을 받고 대기를 맞추게 collect=1');
    assert.equal(calls[0].opts.headers['X-Api-Key'], 'k-test', '키는 헤더로만');
    assert.ok(!/k-test/.test(calls[0].url), '주소에 키를 싣지 않는다');
    assert.equal(calls[0].opts.method, undefined, 'GET 하나뿐(쓰기 0)');
    assert.equal(r.ok, true);
    assert.equal(r.from, '2026-12-02');
    assert.deepEqual(r.today, OK.today, '모르는 칸(secret)은 버린다');
    assert.equal(r.works.length, 6);
    assert.deepEqual(Object.keys(r.works[5]).sort(), ['paid', 'prefunded', 'remaining', 'settle_diff', 'sheet_id', 'state', 'tab_name'], '리뷰어 이름 같은 칸은 싣지 않는다');
    assert.deepEqual(r.works[0], { sheet_id: 'S1', tab_name: 'T1', state: 'sent', prefunded: 2300000, paid: 1060000, remaining: 1240000, settle_diff: null });
  });

  await ta('§2 막힘·오류·모양 다름·연결 실패 = ok:false (0 으로 꾸미지 않음)', async () => {
    const svc = freshSvc();
    const g = async impl => { global.fetch = impl; return svc.intranetPaybackPrefund({ force: true }); };
    assert.deepEqual(await g(async () => ({ ok: false, status: 403, json: async () => ({}) })), { ok: false, error: 'intranet_denied' });
    assert.deepEqual(await g(async () => ({ ok: false, status: 401, json: async () => ({}) })), { ok: false, error: 'intranet_denied' });
    assert.deepEqual(await g(async () => ({ ok: false, status: 500, json: async () => ({}) })), { ok: false, error: 'intranet_error' });
    assert.deepEqual(await g(async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) })), { ok: false, error: 'intranet_error' });
    assert.deepEqual(await g(async () => ({ ok: true, status: 200, json: async () => ({ ok: false, today: OK.today, works: [] }) })), { ok: false, error: 'intranet_error' });
    assert.deepEqual(await g(async () => ({ ok: true, status: 200, json: async () => ({ ...OK, today: { ...OK.today, total: '2780000' } }) })), { ok: false, error: 'intranet_error' }, '숫자가 아닌 칸 = 모양 다름');
    assert.deepEqual(await g(async () => ({ ok: true, status: 200, json: async () => ({ ...OK, today: { ...OK.today, sent_today: undefined } }) })), { ok: false, error: 'intranet_error' }, '빈 칸을 0 으로 채우지 않는다');
    assert.deepEqual(await g(async () => ({ ok: true, status: 200, json: async () => ({ ...OK, works: 'x' }) })), { ok: false, error: 'intranet_error' });
    assert.deepEqual(await g(async () => { throw new Error('down'); }), { ok: false, error: 'intranet_unreachable' });
  });

  await ta('§2 줄 단위 — 모르는 상태·숫자 빠진 새 방식 줄은 버리고, 예전 방식 줄은 숫자 없이도 받는다', async () => {
    const svc = freshSvc();
    const n = svc.normalizePaybackPrefund({ ...OK, works: [
      { sheet_id: 'A', tab_name: 'a', state: 'weird', prefunded: 1, paid: 1, remaining: 0 },
      { sheet_id: 'B', tab_name: 'b', state: 'sent', prefunded: 1, paid: 'x', remaining: 0 },
      { sheet_id: 'C', tab_name: 'c', state: 'old_method' },
      { sheet_id: 'D', tab_name: 'd', state: 'sent', prefunded: 10, paid: 30, remaining: -20, settle_diff: null },
      { tab_name: 'e', state: 'sent', prefunded: 1, paid: 1, remaining: 0 },
    ] });
    assert.deepEqual(n.works.map(w => w.tab_name), ['c', 'd']);
    assert.equal(n.works[1].remaining, -20, '더 나간 작업은 음수 그대로');
    assert.equal(svc.normalizePaybackPrefund(null), null);
  });

  // ── 선택적 새 키(today_items · proposals · tomorrow_items · sent_today · last_send · leak · feed_ok · payments_syncing · held_count) ──
  const NEW_KEYS = {
    today_items: [
      { kind: 'work', label: '새 작업 A', detail: '모집 10명', amount: 500000, start_date: '2026-12-04', sheet_id: 'S1', tab_name: 'T1', pending_id: 'pend-1', ref_id: null, deposit: 'unpaid', ae: '가짜AE 하나' },
      { kind: 'settle', label: '끝난 작업 B', detail: '정산', amount: -120000, start_date: null, sheet_id: 'S3', tab_name: 'T3', pending_id: null, ref_id: null, deposit: null, ae: '가짜AE 둘' },
      { kind: 'manual', label: '직접 추가', detail: '', amount: 30000, start_date: null, sheet_id: null, tab_name: null, pending_id: null, ref_id: '77', deposit: null, ae: null },
    ],
    proposals: [{ label: '작업 C 상계 제안', diff: 10000, ae: '가짜AE 셋' }],
    tomorrow_items: [{ label: '내일 작업 D', detail: '모집 5명', amount: 250000, start_date: '2026-12-05' }],
    sent_today: [{ at: 1764800000000, amount: 5400000, items: [{ kind: 'work', label: '새 작업 A', amount: 500000, deposit: 'paid', ae: '가짜AE 하나' }, { kind: 'manual', label: '직접 추가', amount: 30000, deposit: null, ae: null }] }],
    last_send: { date: '2026-12-03', amount: 4000000, topped: 1000000, state: 'sent', diff: -5000, is_today: false },
    leak: { expected: 7000000, balance: 6990000, balance_at: '2026-12-04T01:00:00Z', gap: 10000, external_free: { amount: 20000, count: 2 } },
    feed_ok: true, payments_syncing: false, held_count: 3,
  };
  await ta('§1 새 선택 키를 다 담은 응답 → 기대값 그대로(칸 이름은 인트라넷 이름)', async () => {
    const svc = freshSvc();
    const n = svc.normalizePaybackPrefund({ ...OK, ...NEW_KEYS });
    assert.deepEqual(n.todayItems, NEW_KEYS.today_items);
    assert.deepEqual(n.proposals, NEW_KEYS.proposals);
    assert.deepEqual(n.tomorrowItems, NEW_KEYS.tomorrow_items);
    assert.deepEqual(n.sentToday, NEW_KEYS.sent_today);
    assert.deepEqual(n.lastSend, NEW_KEYS.last_send);
    assert.strictEqual(n.lastSendKnown, true, '모양이 맞는 객체 = 알고 있음');
    assert.deepEqual(n.leak, NEW_KEYS.leak);
    assert.equal(n.feedOk, true);
    assert.equal(n.paymentsSyncing, false);
    assert.equal(n.heldCount, 3);
    assert.deepEqual(n.today, OK.today, '기존 칸 불변');
    assert.equal(n.works.length, 5);
  });
  await ta('§2 옛 인트라넷(새 키 없음) → 새 칸 전부 null · 기존 칸 불변 · 전체는 ok', async () => {
    const svc = freshSvc();
    const n = svc.normalizePaybackPrefund(OK);
    assert.ok(n, 'ok:false 로 만들지 않는다');
    for (const k of ['todayItems', 'proposals', 'tomorrowItems', 'sentToday', 'lastSend', 'leak', 'feedOk', 'paymentsSyncing', 'heldCount', 'pendings', 'pendingTotal', 'matchError', 'bankCollectedAt']) assert.strictEqual(n[k], null, k + ' = 모름(null)');
    assert.strictEqual(n.lastSendKnown, false, '키가 없음 = 모름(없음이 아님)');
    assert.deepEqual(n.today, OK.today);
    assert.equal(n.works.length, 5);
    assert.strictEqual(n.manualLines, null);
    // 통로 전체(intranetPaybackPrefund)도 ok:true
    global.fetch = async () => ({ ok: true, status: 200, json: async () => OK });
    const r = await svc.intranetPaybackPrefund({ force: true });
    assert.equal(r.ok, true);
    assert.strictEqual(r.todayItems, null);
  });
  await ta('§2 줄 단위 — today_items 에 이상한 줄(amount 문자열 · label 없음 · kind 숫자/없음)이 섞이면 그 줄만 빠진다 · 모르는 종류(문자열)는 받는다', async () => {
    const svc = freshSvc();
    const n = svc.normalizePaybackPrefund({ ...OK, ...NEW_KEYS, today_items: [
      { kind: 'work', label: '좋은 줄', detail: 'd', amount: 1, start_date: '2026-12-04', sheet_id: 'S', tab_name: 'T' },
      { kind: 'work', label: '금액 문자열', detail: 'd', amount: '1000' },
      { kind: 'work', detail: '이름 없음', amount: 5 },
      { kind: 'weird', label: '모르는 종류', detail: '', amount: 5 },
      { kind: 7, label: 'kind 숫자', detail: '', amount: 5 },
      { label: 'kind 없음', detail: '', amount: 5 },
      { kind: 'k'.repeat(40), label: '긴 종류', detail: '', amount: 9 },
      null, 'x',
      { kind: 'settle', label: '음수 OK', detail: '', amount: -7, created_by: '홍길동' },
    ], proposals: [{ label: 'a', diff: 'x' }, { label: 'b', diff: 2 }] });
    assert.deepEqual(n.todayItems.map(x => x.label), ['좋은 줄', '모르는 종류', '긴 종류', '음수 OK']);
    assert.equal(n.todayItems[1].kind, 'weird', '모르는 종류도 받는다(합계 어긋남 방지)');
    assert.equal(n.todayItems[2].kind.length, 20, 'kind 는 앞 20자');
    assert.equal(n.todayItems[3].amount, -7);
    assert.deepEqual(Object.keys(n.todayItems[3]).sort(), ['ae', 'amount', 'deposit', 'detail', 'kind', 'label', 'pending_id', 'ref_id', 'sheet_id', 'start_date', 'tab_name'], 'created_by 는 버린다');
    assert.deepEqual(n.proposals, [{ label: 'b', diff: 2, ae: null }]);
    assert.deepEqual(n.tomorrowItems, NEW_KEYS.tomorrow_items, '다른 키는 정상');
  });
  await ta('§2 키 단위 — leak 이 문자열이면 leak 만 null · 나머지 정상 · last_send 모양 틀리면 그것만 null', async () => {
    const svc = freshSvc();
    const n = svc.normalizePaybackPrefund({ ...OK, ...NEW_KEYS, leak: 'oops', last_send: { date: 5, amount: 'x' }, feed_ok: 'yes', held_count: '3' });
    assert.strictEqual(n.leak, null);
    assert.strictEqual(n.lastSend, null);
    assert.strictEqual(n.lastSendKnown, false, '모양 틀림 = 모름');
    assert.strictEqual(n.feedOk, null, 'boolean 아니면 null');
    assert.strictEqual(n.heldCount, null);
    assert.deepEqual(n.todayItems, NEW_KEYS.today_items);
    assert.deepEqual(n.sentToday, NEW_KEYS.sent_today);
    assert.equal(n.paymentsSyncing, false);
    assert.ok(n.today && n.works.length === 5);
    // leak 안의 external_free 가 틀리면 그 칸만 null
    const m = svc.normalizePaybackPrefund({ ...OK, leak: { expected: 1, balance: null, balance_at: null, gap: null, external_free: { amount: 'x', count: 1 } } });
    assert.deepEqual(m.leak, { expected: 1, balance: null, balance_at: null, gap: null, external_free: null });
  });
  await ta('§2 last_send 「없음」과 「모름」 구분 — null 이면 known:true, 키 없음·문자열·date 없음·amount 숫자 아님이면 known:false', async () => {
    const svc = freshSvc();
    const g = v => svc.normalizePaybackPrefund({ ...OK, last_send: v });
    assert.deepEqual([g(null).lastSend, g(null).lastSendKnown], [null, true], 'null = 보낸 기록이 정말 없음');
    assert.equal(g({ date: '2026-12-03', amount: 1 }).lastSendKnown, true);
    assert.equal(g({ date: '2026-12-03', amount: 1 }).lastSend.date, '2026-12-03');
    const missing = svc.normalizePaybackPrefund(OK);
    assert.deepEqual([missing.lastSend, missing.lastSendKnown], [null, false], '키 없음 = 모름');
    for (const bad of ['x', 5, [], {}, { amount: 1 }, { date: '2026-12-03' }, { date: '2026-12-03', amount: 'x' }, { date: 5, amount: 1 }]) {
      const r = g(bad);
      assert.deepEqual([r.lastSend, r.lastSendKnown], [null, false], '모양 틀림 = 모름: ' + JSON.stringify(bad));
    }
    assert.deepEqual([g(undefined).lastSend, g(undefined).lastSendKnown], [null, false], 'undefined = 모름');
  });
  await ta('§1 sent_today.items — created_by·모르는 칸은 버리고 이상한 줄은 건너뛴다 · 상한', async () => {
    const svc = freshSvc();
    const n = svc.normalizePaybackPrefund({ ...OK, sent_today: [
      { at: 1, amount: 100, created_by: '홍길동', secret: 1, items: [
        { kind: 'work', label: 'a', amount: 60, created_by: '홍길동', tab_name: 'x' },
        { kind: 'work', label: 'b', amount: 'x' },
        { kind: 'manual', amount: 3 },
        { kind: 5, label: 'kind 숫자', amount: 3 },
        { label: 'kind 없음', amount: 3 },
        { kind: 'future', label: 'd', amount: 1 },
        { kind: 'manual', label: 'c', amount: 40 },
      ] },
      { at: 'x', amount: 5, items: [] },
    ] });
    assert.equal(n.sentToday.length, 1);
    assert.deepEqual(Object.keys(n.sentToday[0]).sort(), ['amount', 'at', 'items']);
    assert.deepEqual(n.sentToday[0].items, [{ kind: 'work', label: 'a', amount: 60, deposit: null, ae: null }, { kind: 'future', label: 'd', amount: 1, deposit: null, ae: null }, { kind: 'manual', label: 'c', amount: 40, deposit: null, ae: null }]);
    const big = svc.normalizePaybackPrefund({ ...OK,
      today_items: Array.from({ length: 600 }, (_, i) => ({ kind: 'work', label: 'L' + i, detail: '', amount: i })),
      sent_today: [{ at: 1, amount: 1, items: Array.from({ length: 400 }, () => ({ kind: 'work', label: 'x', amount: 1 })) }] });
    assert.equal(big.todayItems.length, 500);
    assert.equal(big.sentToday[0].items.length, 300);
    const long = svc.normalizePaybackPrefund({ ...OK, today_items: [{ kind: 'work', label: 'ㄱ'.repeat(300), detail: 'd'.repeat(300), amount: 1, start_date: '2026-12-04T00:00:00Z' }] });
    assert.equal(long.todayItems[0].label.length, 120);
    assert.equal(long.todayItems[0].detail.length, 120);
    assert.equal(long.todayItems[0].start_date, '2026-12-04');
  });

  await ta('§3 1분 안에는 다시 부르지 않고 force 면 다시 부른다 · 실패는 캐시하지 않는다', async () => {
    const svc = freshSvc();
    let n = 0, mode = 'ok';
    global.fetch = async () => { n++; return mode === 'ok' ? { ok: true, status: 200, json: async () => OK } : { ok: false, status: 500, json: async () => ({}) }; };
    await svc.intranetPaybackPrefund(); await svc.intranetPaybackPrefund();
    assert.equal(n, 1);
    await svc.intranetPaybackPrefund({ force: true });
    assert.equal(n, 2);
    const svc2 = freshSvc();
    n = 0; mode = 'bad';
    assert.equal((await svc2.intranetPaybackPrefund()).ok, false);
    mode = 'ok';
    assert.equal((await svc2.intranetPaybackPrefund()).ok, true, '실패 뒤 곧바로 다시 받을 수 있다');
    assert.equal(n, 2);
  });

  // ── 결정 452(2026-12-04 오후) — 입금 대기 정규화 · 만들기/취소 전달 ──
  const PEND = { id: 'p1', amount: 500500, source: 'review-web', created_at: 1764800000000, state: 'waiting', done_at: null, tran_date: null, tran_time: null,
    items: [{ kind: 'work', label: '작업 A', amount: 500000, sheet_id: 'S1', tab_name: 'T1' }, { kind: 'manual', label: '직접', amount: 500, sheet_id: null, tab_name: null }] };
  await ta('§1 pendings · pending_total · match_error · bank_collected_at 정규화 · 사람 칸(created_by 등)은 버린다', async () => {
    const svc = freshSvc();
    const n = svc.normalizePaybackPrefund({ ...OK, today: { ...OK.today, pending_total: 500500 }, match_error: '통장 받기 실패', bank_collected_at: 1764800000000,
      pendings: [{ ...PEND, created_by: '홍길동', secret: 1, items: [{ ...PEND.items[0], created_by: '홍길동' }, PEND.items[1]] },
        { ...PEND, id: 'p2', state: 'done', done_at: 1764800100000, tran_date: '2026-12-04', tran_time: '10:30', source: 'intranet' }] });
    assert.equal(n.pendings.length, 2);
    assert.deepEqual(n.pendings[0], PEND, 'created_by·모르는 칸 버림');
    assert.deepEqual(n.pendings[1], { ...PEND, id: 'p2', state: 'done', done_at: 1764800100000, tran_date: '2026-12-04', tran_time: '10:30', source: 'intranet' });
    assert.equal(n.pendingTotal, 500500);
    assert.equal(n.matchError, '통장 받기 실패');
    assert.equal(n.bankCollectedAt, 1764800000000);
    assert.deepEqual(n.today, OK.today, 'pending_total 은 today 필수 7칸에 섞지 않는다');
    assert.equal(n.works.length, 5);
  });
  await ta('§2 옛 인트라넷(새 키 없음) → pendings·pendingTotal·matchError·bankCollectedAt = null · todayItems 의 pending_id·ref_id = null', async () => {
    const svc = freshSvc();
    const n = svc.normalizePaybackPrefund(OK);
    assert.ok(n);
    for (const k of ['pendings', 'pendingTotal', 'matchError', 'bankCollectedAt']) assert.strictEqual(n[k], null, k);
    const m = svc.normalizePaybackPrefund({ ...OK, today_items: [{ kind: 'work', label: 'a', amount: 1 }, { kind: 'manual', label: 'b', amount: 2, pending_id: 5, ref_id: 9 }] });
    assert.strictEqual(m.todayItems[0].pending_id, null); assert.strictEqual(m.todayItems[0].ref_id, null);
    assert.strictEqual(m.todayItems[1].pending_id, null, '문자열이 아니면 null'); assert.strictEqual(m.todayItems[1].ref_id, null);
    const ok = svc.normalizePaybackPrefund({ ...OK, today_items: [{ kind: 'manual', label: 'b', amount: 2, pending_id: 'pend-1', ref_id: '77' }] });
    assert.strictEqual(ok.todayItems[0].pending_id, 'pend-1'); assert.strictEqual(ok.todayItems[0].ref_id, '77');
    const long = svc.normalizePaybackPrefund({ ...OK, today_items: [{ kind: 'manual', label: 'b', amount: 2, pending_id: 'x'.repeat(200), ref_id: 'r'.repeat(100) }] });
    assert.equal(long.todayItems[0].pending_id.length, 80); assert.equal(long.todayItems[0].ref_id.length, 40);
  });
  await ta('§2 pendings 줄 단위 — 모르는 state·id 없음·금액 문자열·객체 아님은 그 줄만 건너뜀 · 키 단위 독립 · 상한', async () => {
    const svc = freshSvc();
    const n = svc.normalizePaybackPrefund({ ...OK, today: { ...OK.today, pending_total: 'x' }, match_error: 5, bank_collected_at: 'x',
      pendings: [{ ...PEND, id: 'ok1' }, { ...PEND, id: 'bad-state', state: 'weird' }, { ...PEND, id: '' }, { ...PEND, id: 7 }, { ...PEND, id: 'bad-amt', amount: '5' }, null, 'x',
        { ...PEND, id: 'ok2', state: 'ambiguous', source: 'other', items: [{ kind: 'work', label: 'z', amount: 1 }, { kind: 'work', label: 'y', amount: 'x' }, { kind: 5, label: 'k', amount: 1 }, { label: 'n', amount: 1 }] },
        { ...PEND, id: 'ok3', state: 'cancelled', items: 'x', created_at: 'x', tran_date: 20261204 }] });
    assert.deepEqual(n.pendings.map(p => p.id), ['ok1', 'ok2', 'ok3']);
    assert.strictEqual(n.pendings[1].source, null, '모르는 source = null');
    assert.deepEqual(n.pendings[1].items.map(i => i.label), ['z']);
    assert.deepEqual(n.pendings[2].items, []);
    assert.strictEqual(n.pendings[2].created_at, null); assert.strictEqual(n.pendings[2].tran_date, null);
    const tl = svc.normalizePaybackPrefund({ ...OK, pendings: [{ ...PEND, tran_date: '2026-12-04T00:00:00Z', tran_time: '10:30:59' }, { ...PEND, id: 'q', tran_date: '20261204', tran_time: '1030' }] }).pendings;
    assert.deepEqual([tl[0].tran_date, tl[0].tran_time], ['2026-12-04', '10:30'], '형식은 강제하지 않고 앞 10자/5자만');
    assert.deepEqual([tl[1].tran_date, tl[1].tran_time], ['20261204', '1030'], '다른 형식도 문자열이면 그대로');
    assert.strictEqual(n.pendingTotal, null); assert.strictEqual(n.matchError, null); assert.strictEqual(n.bankCollectedAt, null);
    assert.equal(n.todayItems, null); assert.ok(n.today && n.works.length === 5, '다른 키는 그대로');
    for (const st of ['waiting', 'stale', 'ambiguous', 'conflict', 'done', 'cancelled']) assert.equal(svc.normalizePaybackPrefund({ ...OK, pendings: [{ ...PEND, state: st }] }).pendings.length, 1, st);
    const big = svc.normalizePaybackPrefund({ ...OK, pendings: Array.from({ length: 150 }, (_, i) => ({ ...PEND, id: 'p' + i, items: Array.from({ length: 400 }, () => PEND.items[0]) })) });
    assert.equal(big.pendings.length, 100); assert.equal(big.pendings[0].items.length, 300);
    assert.equal(svc.normalizePaybackPrefund({ ...OK, pendings: 'x' }).pendings, null);
    assert.deepEqual(svc.normalizePaybackPrefund({ ...OK, pendings: [] }).pendings, [], '빈 배열 = 대기 없음(null 과 구분)');
    assert.equal(svc.normalizePaybackPrefund({ ...OK, pendings: [{ ...PEND, id: 'i'.repeat(200) }] }).pendings[0].id.length, 80);
    assert.equal(svc.normalizePaybackPrefund({ ...OK, match_error: 'e'.repeat(500) }).matchError.length, 200);
  });

  const ITEMS = [{ kind: 'work', sheet_id: 'S1', tab_name: 'T1', label: '무시될 칸', amount: 999 }, { kind: 'settle', sheet_id: 'S3', tab_name: 'T3' }, { kind: 'manual', id: '12', note: 'x' }, { kind: 'manual', id: 13 }];
  const jsonResp = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  await ta('§8 만들기 — 검증 실패는 400 이고 인트라넷을 부르지 않는다', async () => {
    const svc = freshSvc();
    let n = 0; global.fetch = async () => { n++; return jsonResp(200, { ok: true, id: 'x', amount: 1 }); };
    const good = { reqId: 'r1', items: ITEMS, expectTotal: 1000, actor: '관리자' };
    const bads = [
      { ...good, reqId: '' }, { ...good, reqId: 5 }, { ...good, reqId: 'r'.repeat(81) },
      { ...good, items: [] }, { ...good, items: 'x' }, { ...good, items: Array.from({ length: 301 }, () => ITEMS[0]) },
      { ...good, expectTotal: 10.5 }, { ...good, expectTotal: '1000' }, { ...good, expectTotal: undefined },
      { ...good, items: [{ kind: 'work', sheet_id: 'S1' }] }, { ...good, items: [{ kind: 'work', sheet_id: 'S', tab_name: 't'.repeat(301) }] },
      { ...good, items: [{ kind: 'settle', sheet_id: 5, tab_name: 'T' }] }, { ...good, items: [{ kind: 'manual', id: 'abc' }] }, { ...good, items: [{ kind: 'manual' }] },
      { ...good, items: [{ kind: 'weird', sheet_id: 'S', tab_name: 'T' }] }, { ...good, items: [null] }, undefined,
    ];
    for (const b of bads) { const r = await svc.intranetPaybackPendingCreate(b); assert.equal(r.status, 400, JSON.stringify(b)); assert.equal(r.body.ok, false); assert.ok(r.body.error); }
    assert.equal(n, 0, '인트라넷에 보내지 않는다');
    const r = await svc.intranetPaybackPendingCreate(good);
    assert.equal(r.status, 200); assert.equal(n, 1);
  });
  await ta('§8 만들기 — 인트라넷 주소·메서드·헤더·본문(actor 포함 · 모르는 칸 제거) · 성공 응답', async () => {
    const svc = freshSvc();
    const calls = [];
    global.fetch = async (url, opts) => { calls.push({ url, opts }); return jsonResp(200, { ok: true, id: 'pend-9', amount: 1001000, already: false, secret: 1 }); };
    const r = await svc.intranetPaybackPendingCreate({ reqId: 'req-1', items: ITEMS, expectTotal: 1000, actor: '가'.repeat(60) });
    assert.deepEqual(r, { status: 200, body: { ok: true, id: 'pend-9', amount: 1001000, already: false } }, '모르는 칸 버림');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://intra.test/api/review-paybacks/pendings');
    assert.equal(calls[0].opts.method, 'POST');
    assert.equal(calls[0].opts.headers['X-Api-Key'], 'k-test');
    assert.equal(calls[0].opts.headers['Content-Type'], 'application/json');
    assert.ok(!/k-test/.test(calls[0].url) && !/k-test/.test(calls[0].opts.body), '키는 헤더로만');
    assert.ok(calls[0].opts.signal, '15초 타임아웃(AbortController)');
    assert.deepEqual(JSON.parse(calls[0].opts.body), { req_id: 'req-1', expect_total: 1000, actor: '가'.repeat(40),
      items: [{ kind: 'work', sheet_id: 'S1', tab_name: 'T1' }, { kind: 'settle', sheet_id: 'S3', tab_name: 'T3' }, { kind: 'manual', id: '12' }, { kind: 'manual', id: 13 }] });
    global.fetch = async () => jsonResp(200, { ok: true, already: true, id: 'pend-1', amount: 5 });
    assert.deepEqual((await svc.intranetPaybackPendingCreate({ reqId: 'r', items: [ITEMS[0]], expectTotal: 0, actor: '' })).body, { ok: true, id: 'pend-1', amount: 5, already: true });
  });
  await ta('§8 만들기 — 인트라넷 거절(409·400)은 상태·오류 문장 보존 · 5xx/모양 다름 → 502 · 키 문제 → 502 · 연결 실패 → 502', async () => {
    const svc = freshSvc();
    const go = async impl => { global.fetch = impl; return svc.intranetPaybackPendingCreate({ reqId: 'r', items: [ITEMS[0]], expectTotal: 1, actor: '관리자' }); };
    assert.deepEqual(await go(async () => jsonResp(409, { ok: false, error: '이미 다른 대기에 담긴 항목이 있습니다.' })), { status: 409, body: { ok: false, error: '이미 다른 대기에 담긴 항목이 있습니다.' } });
    assert.deepEqual(await go(async () => jsonResp(400, { ok: false, error: 'e'.repeat(500) })), { status: 400, body: { ok: false, error: 'e'.repeat(200) } }, '오류 문장 200자');
    assert.equal((await go(async () => jsonResp(400, null))).status, 400);
    assert.ok((await go(async () => jsonResp(400, {}))).body.error, '오류 문장이 없으면 기본 문장');
    assert.equal((await go(async () => jsonResp(500, { ok: false, error: '서버 오류' }))).status, 502);
    assert.equal((await go(async () => jsonResp(500, { ok: false, error: '서버 오류' }))).body.error, '서버 오류');
    assert.equal((await go(async () => jsonResp(200, { ok: false, error: '거절' }))).status, 502, '2xx 인데 ok 아님');
    assert.equal((await go(async () => jsonResp(200, { id: 'x' }))).status, 502, '모양 다름 = 성공으로 접지 않는다');
    assert.deepEqual(await go(async () => ({ ok: false, status: 500, json: async () => { throw new Error('not json'); } })), { status: 502, body: { ok: false, error: '인트라넷에 연결하지 못했습니다. 잠시 뒤 다시 해 주세요.', unknown: true } }, '읽을 수 없는 5xx = 받았는지 모름');
    const denied = { status: 502, body: { ok: false, error: '인트라넷 연결 설정(키)을 확인해 주세요.' } };
    assert.deepEqual(await go(async () => jsonResp(401, { ok: false, error: 'x' })), denied);
    assert.deepEqual(await go(async () => jsonResp(403, { ok: false, error: 'x' })), denied);
    const down = { status: 502, body: { ok: false, error: '인트라넷에 연결하지 못했습니다. 잠시 뒤 다시 해 주세요.', unknown: true } };
    assert.deepEqual(await go(async () => { throw new Error('down'); }), down);
    assert.deepEqual(await go(async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }), down, '타임아웃');
  });
  await ta('§8 unknown:true — 인트라넷이 요청을 받았는지 모르는 경우(연결 실패·시간 초과·5xx·읽을 수 없는/모양 다른 2xx)에만 붙는다 · 키 오류·4xx·ok:false 거절에는 없다', async () => {
    const svc = freshSvc();
    const create = async impl => { global.fetch = impl; return svc.intranetPaybackPendingCreate({ reqId: 'r', items: [ITEMS[0]], expectTotal: 1, actor: '관리자' }); };
    const cancel = async impl => { global.fetch = impl; return svc.intranetPaybackPendingCancel({ id: 'p1', actor: '관리자' }); };
    for (const [name, f] of [['만들기', create], ['취소', cancel]]) {
      // 모름 → 502 + unknown:true
      let r = await f(async () => { throw new Error('ECONNREFUSED'); });
      assert.equal(r.status, 502, name + ' 연결 실패'); assert.strictEqual(r.body.unknown, true); assert.equal(r.body.ok, false);
      r = await f(async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; });
      assert.equal(r.status, 502, name + ' 시간 초과'); assert.strictEqual(r.body.unknown, true);
      for (const st of [500, 502, 503, 504]) { r = await f(async () => jsonResp(st, { ok: false, error: '서버 오류' })); assert.equal(r.status, 502, name + ' ' + st); assert.strictEqual(r.body.unknown, true, name + ' ' + st); assert.equal(r.body.error, '서버 오류', '인트라넷 문장은 보존'); }
      r = await f(async () => ({ ok: false, status: 500, json: async () => { throw new Error('bad json'); } })); assert.equal(r.status, 502); assert.strictEqual(r.body.unknown, true, name + ' 5xx 본문 파싱 실패');
      r = await f(async () => ({ ok: true, status: 200, json: async () => { throw new Error('bad json'); } })); assert.equal(r.status, 502); assert.strictEqual(r.body.unknown, true, name + ' 2xx 본문 파싱 실패');
      r = await f(async () => jsonResp(200, { id: 'x' })); assert.equal(r.status, 502); assert.strictEqual(r.body.unknown, true, name + ' 2xx 모양 다름');
      // 분명한 거절·키 오류 → unknown 없음
      for (const st of [400, 404, 409, 422]) { r = await f(async () => jsonResp(st, { ok: false, error: '거절' })); assert.equal(r.status, st, name + ' ' + st); assert.ok(!('unknown' in r.body), name + ' ' + st + ' unknown 없음'); }
      r = await f(async () => ({ ok: false, status: 409, json: async () => { throw new Error('bad json'); } })); assert.equal(r.status, 409); assert.ok(!('unknown' in r.body), name + ' 읽을 수 없는 4xx 도 분명한 거절');
      r = await f(async () => jsonResp(200, { ok: false, error: '거절' })); assert.equal(r.status, 502); assert.ok(!('unknown' in r.body), name + ' 2xx ok:false = 분명한 거절');
      for (const st of [401, 403]) { r = await f(async () => jsonResp(st, {})); assert.equal(r.status, 502); assert.ok(!('unknown' in r.body), name + ' 키 오류 ' + st); assert.equal(r.body.error, '인트라넷 연결 설정(키)을 확인해 주세요.'); }
      r = await f(async () => jsonResp(200, { ok: true, id: 'p', amount: 1 })); assert.equal(r.status, 200); assert.ok(!('unknown' in r.body), name + ' 성공');
    }
    // 검증 실패 400 은 인트라넷에 안 보낸 것이라 unknown 없음
    const bad = await svc.intranetPaybackPendingCreate({ reqId: '', items: [], expectTotal: 1 }); assert.equal(bad.status, 400); assert.ok(!('unknown' in bad.body));
    // 돌려준 본문을 바꿔도 다음 응답에 새지 않는다(공유 상수가 오염되지 않는다)
    const a = await create(async () => { throw new Error('x'); }); a.body.extra = 1;
    const b = await create(async () => { throw new Error('x'); }); assert.ok(!('extra' in b.body), '상수가 오염되지 않는다');
  });
  await ta('§8 취소 — 검증(id) · 주소·본문·헤더 · 거절 상태 보존 · 연결 실패 502', async () => {
    const svc = freshSvc();
    let n = 0; const calls = [];
    global.fetch = async (url, opts) => { n++; calls.push({ url, opts }); return jsonResp(200, { ok: true }); };
    for (const id of ['', 'a/b', '../x', 'a b', 'x'.repeat(81), 5, undefined, 'a?b']) { const r = await svc.intranetPaybackPendingCancel({ id, actor: '관리자' }); assert.equal(r.status, 400, String(id)); }
    assert.equal(n, 0, '인트라넷에 보내지 않는다');
    const r = await svc.intranetPaybackPendingCancel({ id: 'pend_9-A', actor: '가'.repeat(60) });
    assert.deepEqual(r, { status: 200, body: { ok: true } });
    assert.equal(calls[0].url, 'https://intra.test/api/review-paybacks/pendings/pend_9-A/cancel');
    assert.equal(calls[0].opts.method, 'POST');
    assert.equal(calls[0].opts.headers['X-Api-Key'], 'k-test');
    assert.deepEqual(JSON.parse(calls[0].opts.body), { actor: '가'.repeat(40) });
    global.fetch = async () => jsonResp(409, { ok: false, error: '이미 보냄 완료된 대기입니다.' });
    assert.deepEqual(await svc.intranetPaybackPendingCancel({ id: 'p1', actor: 'a' }), { status: 409, body: { ok: false, error: '이미 보냄 완료된 대기입니다.' } });
    global.fetch = async () => { throw new Error('down'); };
    assert.equal((await svc.intranetPaybackPendingCancel({ id: 'p1', actor: 'a' })).status, 502);
    global.fetch = async () => jsonResp(403, {});
    assert.equal((await svc.intranetPaybackPendingCancel({ id: 'p1', actor: 'a' })).body.error, '인트라넷 연결 설정(키)을 확인해 주세요.');
  });
  await ta('§8 성공하면 미리 보낸 돈 캐시를 비운다(실패·거절은 비우지 않는다)', async () => {
    const svc = freshSvc();
    let gets = 0, postMode = 'ok';
    global.fetch = async (url, opts) => {
      if (opts && opts.method === 'POST') return postMode === 'ok' ? jsonResp(200, { ok: true, id: 'p', amount: 1 }) : jsonResp(409, { ok: false, error: 'x' });
      gets++; return jsonResp(200, OK);
    };
    await svc.intranetPaybackPrefund(); await svc.intranetPaybackPrefund();
    assert.equal(gets, 1, '캐시');
    postMode = 'bad';
    await svc.intranetPaybackPendingCreate({ reqId: 'r', items: [ITEMS[0]], expectTotal: 1, actor: 'a' });
    await svc.intranetPaybackPrefund();
    assert.equal(gets, 1, '거절은 캐시를 그대로 둔다');
    postMode = 'ok';
    await svc.intranetPaybackPendingCreate({ reqId: 'r', items: [ITEMS[0]], expectTotal: 1, actor: 'a' });
    await svc.intranetPaybackPrefund();
    assert.equal(gets, 2, '만들기 성공 → 다음 GET 이 새로 받는다');
    await svc.intranetPaybackPendingCancel({ id: 'p', actor: 'a' });
    await svc.intranetPaybackPrefund();
    assert.equal(gets, 3, '취소 성공 → 다음 GET 이 새로 받는다');
  });
  global.fetch = realFetch;
  if (savedEnv.k === undefined) delete process.env.INTRANET_API_KEY; else process.env.INTRANET_API_KEY = savedEnv.k;
  if (savedEnv.b === undefined) delete process.env.INTRANET_API_BASE; else process.env.INTRANET_API_BASE = savedEnv.b;

  const html = read('frontend/workdesk.html');
  await ta('§4 라우트 권한 = 입금관리와 같음 · 쓰기 경로 없음 · 입금관리를 열 때 부른다', async () => {
    const routes = read('server/src/routes/trackB.routes.js');
    assert.match(routes, /router\.get\('\/payment\/prefund', authMiddleware, adminOrMasterMiddleware, async/);
    assert.doesNotMatch(routes, /router\.(put|patch|delete)\('\/payment\/prefund/, '입금 대기 만들기·취소(POST 둘) 외의 쓰기는 만들지 않는다');
    const posts = routes.match(/router\.post\('\/payment\/prefund[^']*'/g) || [];
    assert.deepEqual(posts, ["router.post('/payment/prefund/pending'", "router.post('/payment/prefund/pending/:id/cancel'"], 'POST 는 정확히 둘');
    assert.match(routes, /router\.post\('\/payment\/prefund\/pending', authMiddleware, adminOrMasterMiddleware, async/, '만들기 = 입금관리와 같은 권한');
    assert.match(routes, /router\.post\('\/payment\/prefund\/pending\/:id\/cancel', authMiddleware, adminOrMasterMiddleware, async/, '취소 = 입금관리와 같은 권한');
    assert.match(routes, /intranetPaybackPendingCreate\(\{ reqId: b\.req_id, items: b\.items, expectTotal: b\.expect_total, actor: _by\(req\) \}\)/, 'actor 는 로그인한 사람(요청 본문 값을 믿지 않는다)');
    // 결정 510 — 미리 보낸 돈도 열 때 집계와 같은 순간에 먼저 출발한다. 그림 뒤 줄에는 「먼저 출발했으면 건너뛴다」 가드만 붙었고 게이지 다음·기다리지 않음(await 없음)은 그대로
    assert.match(html, /(?:if\(!early\.gauge\) )?_pmGaugeRefresh\(\);[^\n]*\n\s*(?:if\(!early\.prefund\) )?_pmPrefundRefresh\(\);/);
    assert.doesNotMatch(html, /await _pmPrefundRefresh\(\);/, '미리 보낸 돈은 입금대상 표를 기다리게 하지 않는다');
    assert.match(html, /function _pmEarlyStart\(\)\{[^]*?_pmPrefundRefresh\(false,epoch\)/, '열 때 집계와 같은 순간에 같은 요청을 먼저 출발(수·주소 불변)');
    assert.match(html, /<div id="pmPrefund">\$\{_pmPrefundHtml\(\)\}<\/div>/);
    const svcSrc = read('server/src/services/trackB.service.js');
    const body = svcSrc.slice(svcSrc.indexOf('async function intranetPaybackPrefund('), svcSrc.indexOf('/* 입금관리 「입금 대기」 만들기·취소'));
    assert.doesNotMatch(body, /method:\s*'(POST|PUT|PATCH|DELETE)'/);
    assert.match(body, /AbortController/); assert.match(body, /15000/);
  });

  const grab = (start, end) => { const i = html.indexOf(start); const j = html.indexOf(end, i); assert.ok(i >= 0 && j > i, start); return html.slice(i, j); };
  const prefundSrc = grab('let _pmPrefundBusy=false;', 'function _pmBankPaint(){');
  const euroSrc = grab('function _pmEuro(word){', '\n\nasync function _pmDownload(bank){');
  const mkCtx = st => {
    const ctx = { STATE: { pmPrefund: st }, esc: s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])),
      _pmNum: n => (Number(n) || 0).toLocaleString('en-US'), _pmWorkKey: it => it.sheetId + '||' + it.tabName, document: { getElementById() { return null; }, querySelector() { return null; } } };
    vm.createContext(ctx);
    vm.runInContext(prefundSrc + '\n' + euroSrc, ctx);
    return ctx;
  };
  const html1 = st => { const c = mkCtx(st); vm.runInContext('this.out = _pmPrefundHtml();', c); return c.out; };

  await ta('§5 화면 — 보내야 할 돈 · 이미 보낸 돈 · 읽기 전용 안내(보내기는 대표님이 인트라넷에서)', async () => {
    const out = html1(OK);
    assert.match(out, /보내야 할 돈<\/div><div class="v ">2,780,000원/);
    assert.match(out, /새 작업 2개 3,000,000원 · 끝난 작업 정산 1건 −120,000원 · 직접 추가 −100,000원/, '빼는 돈은 −로');
    assert.match(out, /오늘 이미 보낸 돈<\/div><div class="v ">5,400,000원/);
    assert.match(out, /보내기는 대표님이 인트라넷\(계좌관리 › 리뷰 페이백\)에서 합니다\. 이 화면은 보기만 합니다/);
    assert.match(out, /2026-12-02 이후 시작한 케이뱅크 작업부터 이 방식이고, 그 전 작업은 예전 방식 그대로/);
    assert.match(out, /아직 미리 보내지 않은 작업 1개/);
    assert.doesNotMatch(out, /\[보냄\]<\/button>|onclick="[^"]*(send|보냄)/i, '보내는 버튼이 없다');
    assert.equal((out.match(/<button/g) || []).length, 1, '버튼은 [다시 받기] 하나뿐');
  });
  await ta('§5 못 받으면 「받지 못했습니다 + 다시 받기」 — 0원을 그리지 않는다', async () => {
    for (const error of ['intranet_error', 'intranet_unreachable']) {
      const out = html1({ error });
      assert.match(out, /받지 못했습니다/); assert.match(out, /다시 받기/);
      assert.doesNotMatch(out, /\d원/, '숫자(0원)를 꾸미지 않는다');
    }
    assert.match(html1({ error: 'intranet_denied' }), /인트라넷 연결 설정을 확인해 주세요/);
    assert.match(html1(null), /받는 중/);
    // 정상 응답의 0 은 실제 0 이다
    const zero = html1({ ...OK, today: { total: 0, new_works_total: 0, new_works_count: 0, settle_total: 0, settle_count: 0, manual_total: 0, sent_today: 0 }, works: [] });
    assert.match(zero, /보내야 할 돈<\/div><div class="v ">0원/);
    assert.match(zero, /직접 추가 0원/);
  });

  await ta('§6 작업별 남은 돈 — 새 방식 작업만 문구 · 예전 방식·목록에 없는 작업은 아무것도 더하지 않는다', async () => {
    const c = mkCtx(OK);
    const chip = k => { c.k = k; vm.runInContext('this.out = _pmPrefundChipHtml(k);', c); return c.out; };
    assert.match(chip('S1||T1'), /미리 보낸 돈에서 나갑니다 · 이 작업 남은 돈 1,240,000원/);
    assert.match(chip('S2||T2'), /아직 미리 보내지 않은 작업입니다/);
    assert.match(chip('S3||T3'), /이 작업 남은 돈 120,000원 · 마감 정산 확정 대기/);
    assert.match(chip('S4||T4'), /마감 정산이 끝난 작업입니다/);
    assert.equal(chip('S5||T5'), '', '예전 방식 작업은 아무것도 없다');
    assert.equal(chip('NOPE||NOPE'), '', '목록에 없는 작업도 아무것도 없다');
    const none = mkCtx({ error: 'intranet_error' });
    none.k = 'S1||T1'; vm.runInContext('this.out = _pmPrefundChipHtml(k);', none);
    assert.equal(none.out, '', '못 받았으면 칩도 없다(0 으로 꾸미지 않음)');
    // 더 나간 작업은 빨간 경고 문장
    const over = mkCtx({ ok: true, today: OK.today, works: [{ sheet_id: 'S', tab_name: 'T', state: 'sent', prefunded: 90000, paid: 120000, remaining: -30000, settle_diff: null }] });
    over.k = 'S||T'; vm.runInContext('this.out = _pmPrefundChipHtml(k);', over);
    assert.match(over.out, /class="pmworkpre warn"/); assert.match(over.out, /미리 보낸 돈보다 30,000원 더 나갔습니다/);
  });

  await ta('§6 확인창 — 새 방식 작업은 남은 돈과 이번 금액 · 모자라면 말한다 · 하나은행·예전 방식은 줄 없음 · 못 받았으면 그 사실', async () => {
    const it = (sheet, tab, amount, bank = 'kbank') => ({ sheetId: sheet, tabName: tab, tabLabel: tab, amount, bank });
    const lines = (st, picked) => { const c = mkCtx(st); c.picked = picked; vm.runInContext('this.out = _pmPrefundConfirmLines(picked);', c); return c.out; };
    const out = lines({ ok: true, today: OK.today, works: [
      { sheet_id: 'S1', tab_name: 'T1', state: 'sent', prefunded: 100, paid: 30, remaining: 70, settle_diff: null },
      { sheet_id: 'S2', tab_name: 'T2', state: 'sent', prefunded: 100, paid: 30, remaining: 70, settle_diff: null },
      { sheet_id: 'S5', tab_name: 'T5', state: 'old_method', prefunded: null, paid: null, remaining: null, settle_diff: null },
    ] }, [it('S1', 'T1', 20), it('S1', 'T1', 10), it('S2', 'T2', 100), it('S5', 'T5', 50), it('S1', 'T1', 999, 'hana')]);
    assert.match(out, /^케이뱅크 미리 보낸 돈 \(인트라넷 기준\)\n/);
    assert.match(out, /· T1: 미리 보낸 돈에서 나갑니다 · 이 작업 남은 돈 70원 · 이번 30원\n/, '같은 작업의 줄은 합쳐서(하나은행 줄은 빼고)');
    assert.match(out, /· T2: .* · 이번 100원 → 이 이체 뒤 미리 보낸 돈보다 30원 더 나감/);
    assert.doesNotMatch(out, /T5/, '예전 방식 작업은 줄이 없다');
    assert.equal(lines({ ok: true, today: OK.today, works: [] }, [it('S5', 'T5', 1)]), '', '새 방식 작업이 없으면 문구 없음');
    assert.equal(lines(OK, [it('S1', 'T1', 1, 'hana')]), '', '하나은행만 담으면 문구 없음');
    assert.match(lines({ error: 'intranet_error' }, [it('S1', 'T1', 1)]), /숫자를 받지 못해 .* 확인 불가/);
    assert.equal(lines(null, [it('S1', 'T1', 1)]), '', '아직 받는 중이면 말없이 넘어간다');
    // 확인창 본문과 「케이뱅크로」
    const c = mkCtx(OK);
    vm.runInContext(grab('function _pmDownloadConfirmText(', '// 「…으로/…로」'), c);
    c._pmFilterState = () => ({ manager: '' }); c._pmManagerLabel = () => '전체 담당자';
    c.picked = [it('S1', 'T1', 100)];
    vm.runInContext('this.a = _pmDownloadConfirmText("케이뱅크", picked); this.b = _pmDownloadConfirmText("하나은행", picked);', c);
    assert.match(c.a, /^케이뱅크로 1건\(100원\)을 내려받습니다\./);
    assert.match(c.b, /^하나은행으로 1건\(100원\)을 내려받습니다\./);
    assert.doesNotMatch(c.a, /케이뱅크으로/);
  });
  await ta('§6 「으로/로」 — 받침 없음·ㄹ 받침은 로', async () => {
    const c = mkCtx(OK);
    vm.runInContext('this.r = [_pmEuro("케이뱅크"), _pmEuro("하나은행"), _pmEuro("서울"), _pmEuro("")];', c);
    assert.deepEqual(Array.from(c.r), ['로', '으로', '로', '으로']);
  });

  // ── 화면 — 보내야 할 작업 목록 · 보낸 작업 · 맨 아래 두 줄(인트라넷 값을 받은 그대로 · 쓰기 버튼 없음) ──
  const LIST_ST = {
    ...OK,
    todayItems: [
      { kind: 'work', label: '새 작업 A', detail: '모집 10명', amount: 500000, start_date: '2026-12-04', sheet_id: 'S1', tab_name: 'T1' },
      { kind: 'settle', label: '끝난 작업 B', detail: '정산', amount: -120000, start_date: null, sheet_id: 'S3', tab_name: 'T3' },
    ],
    proposals: [{ label: '작업 C', diff: 10000 }],
    tomorrowItems: [{ label: '내일 작업 D', detail: '', amount: 250000, start_date: '2026-12-05' }],
    sentToday: null, lastSend: null, lastSendKnown: false, leak: null, feedOk: null, paymentsSyncing: null, heldCount: null,
  };
  const call = (st, expr) => { const c = mkCtx(st); vm.runInContext('this.out = ' + expr + ';', c); return c.out; };

  await ta('§5 목록 (a) todayItems 없는 옛 응답 → 목록 없음 · 「아직 미리 보내지 않은 작업 N개」 문장 그대로', async () => {
    const out = html1(OK);   // OK 에는 새 키가 없다(undefined)
    assert.doesNotMatch(out, /보내야 할 작업/);
    assert.match(out, /아직 미리 보내지 않은 작업 1개/);
    const out2 = html1({ ...OK, todayItems: null, proposals: null });
    assert.doesNotMatch(out2, /보내야 할 작업/);
    assert.match(out2, /아직 미리 보내지 않은 작업 1개/);
    assert.equal(call(OK, '_pmPrefundListHtml(STATE.pmPrefund)'), '', '옛 인트라넷은 아무것도 그리지 않는다');
  });
  await ta('§5 목록 (b) 오늘 2줄 + 확정 대기 1줄 + 내일 시작 1개 → 인트라넷 합계 · 각 줄 · 옛 문장은 안 나옴', async () => {
    const out = html1(LIST_ST);
    assert.match(out, /보내야 할 작업 2개 · 2,780,000원/, '머리 합계는 인트라넷 today.total');
    assert.match(out, /새 작업 A/); assert.match(out, /500,000원/);
    assert.match(out, /끝난 작업 B/); assert.match(out, /−120,000원/);
    assert.match(out, /작업 C/); assert.match(out, /인트라넷에서 확정 전/);
    assert.match(out, /내일 시작 1개 · 250,000원/);
    assert.doesNotMatch(out, /아직 미리 보내지 않은 작업/, '목록이 개수를 말한다');
  });
  await ta('§5 목록 (c) 오늘 보낸 작업 — 1번 보냄(작업 2개) → 개수와 인트라넷 sent_today 합계', async () => {
    const st = { ...LIST_ST, sentToday: [{ at: 1764800000000, amount: 5400000, items: [{ kind: 'work', label: '보낸 작업 1', amount: 3000000 }, { kind: 'manual', label: '보낸 직접 추가', amount: 2400000 }] }] };
    const out = html1(st);
    assert.match(out, /오늘 보낸 작업 2개 · 5,400,000원/);
    assert.match(out, /보낸 작업 1/); assert.match(out, /보낸 직접 추가/);
    assert.doesNotMatch(html1(LIST_ST), /오늘 보낸 작업/, '보낸 게 없으면 칸을 그리지 않는다');
  });
  await ta('§5 목록 (d) 마지막 보낸 날 문장 — 기록 없음 · 통장과 맞음 · 출금 아직 안 보임', async () => {
    assert.equal(call(OK, '_pmPreLastSendText(null)'), '아직 보낸 기록이 없습니다');
    assert.match(call(OK, '_pmPreLastSendText({ date: "2026-12-03", amount: 4000000, topped: 1000000, state: "match", diff: 0, is_today: false })'), /12\/3 보낸 돈 4,000,000원 · 통장과 맞음/);
    assert.match(call(OK, '_pmPreLastSendText({ date: "2026-12-04", amount: 4000000, topped: 0, state: "short", diff: null, is_today: true })'), /통장 출금은 아직 안 보임/);
    assert.match(call(OK, '_pmPreLastSendText({ date: "2026-12-03", amount: 100, topped: 1, state: "x", diff: 5000, is_today: false })'), /통장과 다름 \(5,000원 더 나감\)/);
    // 화면 안에서는 「없음」(lastSendKnown:true)일 때만 첫 문장이 나온다
    assert.match(html1({ ...LIST_ST, lastSend: null, lastSendKnown: true }), /아직 보낸 기록이 없습니다/);
    // 「모름」(lastSendKnown:false 또는 칸 없음)이면 그 문장이 없고, leak 줄은 그대로 나온다
    const leakSt = { expected: 7000000, balance: 7000000, balance_at: null, gap: 0, external_free: null };
    for (const unknown of [{ lastSendKnown: false }, {}]) {
      const o = html1({ ...LIST_ST, lastSend: null, leak: leakSt, ...unknown });
      assert.doesNotMatch(o, /아직 보낸 기록이 없습니다/, '모름일 때 거짓 안내 금지');
      assert.match(o, /차이 없음/, 'leak 줄은 그대로');
    }
    // 통장과 맞음 등 다른 문장은 lastSendKnown:true 와 함께 유지
    const withLast = html1({ ...LIST_ST, lastSendKnown: true, lastSend: { date: '2026-12-03', amount: 4000000, topped: 1000000, state: 'match', diff: 0, is_today: false } });
    assert.match(withLast, /12\/3 보낸 돈 4,000,000원 · 통장과 맞음/);
  });
  await ta('§5 목록 (e) 잔액 ↔ 있어야 할 돈 — 잔액 모름은 「받지 못함」 · 차이 0 은 「차이 없음」', async () => {
    const a = call(OK, '_pmPreLeakText({ expected: 7000000, balance: null, balance_at: null, gap: null, external_free: null })');
    assert.match(a, /받지 못함/); assert.match(a, /있어야 할 돈 700만 원/); assert.doesNotMatch(a, /차이/);
    const b = call(OK, '_pmPreLeakText({ expected: 7000000, balance: 7000000, balance_at: null, gap: 0, external_free: null })');
    assert.match(b, /차이 없음/); assert.doesNotMatch(b, /받지 못함/);
    assert.match(call(OK, '_pmPreLeakText({ expected: 7000000, balance: 6990000, balance_at: null, gap: -10000, external_free: { amount: 20000, count: 2 } })'), /차이 −1만 원.*리뷰웹 밖 작업\(미리 보낸 돈 없이\) 2만 원/);
    assert.equal(call(OK, '_pmPreLeakText(null)'), '', '모르면 줄을 그리지 않는다');
  });
  await ta('§5 목록 (f) todayItems 가 빈 목록 → 「보내야 할 돈이 없습니다」(null 과 구분)', async () => {
    const out = html1({ ...LIST_ST, todayItems: [], proposals: [], tomorrowItems: null });
    assert.match(out, /보내야 할 돈이 없습니다/);
    assert.match(out, /보내야 할 작업 0개/);
    assert.doesNotMatch(out, /아직 미리 보내지 않은 작업/);
  });
  await ta('§7 목록 (g) 쓰기 버튼 금지 — 체크박스·[보냄] 버튼이 칸 안에 없다(결정 452 완화 금지)', async () => {
    const full = { ...LIST_ST, sentToday: [{ at: 1764800000000, amount: 1, items: [{ kind: 'work', label: 'x', amount: 1 }] }], lastSend: { date: '2026-12-03', amount: 1, topped: 1, state: 'match', diff: 0, is_today: false }, lastSendKnown: true, leak: { expected: 1, balance: 1, balance_at: null, gap: 0, external_free: null }, feedOk: false, paymentsSyncing: true, heldCount: 2 };
    const list = call(full, '_pmPrefundListHtml(STATE.pmPrefund)');
    assert.ok(list.length > 100);
    assert.doesNotMatch(list, /<input|type="?checkbox/i);
    assert.doesNotMatch(list, /<button/i, '목록 칸에는 버튼이 하나도 없다');
    assert.doesNotMatch(list, /onclick/i);
    assert.doesNotMatch(html1(full), /<input|type="?checkbox/i);
    assert.equal((html1(full).match(/<button/g) || []).length, 1, '칸 전체 버튼은 [다시 받기] 하나뿐');
    assert.match(list, /체크와 \[보냄\]은 인트라넷에서/);
  });
  // ── 광고주→회사 · 회사→케이뱅크 두 칸(사용자 요청 2026-12-22 — 인트라넷 리뷰 페이백과 같은 표시값) ──
  await ta('§10 입금 표시 정규화 — 작업 줄의 네 값만 받고, 없거나 모르는 값·작업이 아닌 줄은 null(모름) · 줄은 버리지 않는다', async () => {
    const svc = freshSvc();
    const it = (kind, deposit) => ({ kind, label: 'x', amount: 1, ...(deposit === undefined ? {} : { deposit }) });
    const list = [it('work', 'paid'), it('work', 'partial'), it('work', 'unpaid'), it('work', 'none'), it('work'), it('work', 'weird'), it('work', 5), it('work', 'constructor'), it('manual', 'paid'), it('settle', 'unpaid')];
    const want = ['paid', 'partial', 'unpaid', 'none', null, null, null, null, null, null];
    const n = svc.normalizePaybackPrefund({ ...OK, today_items: list, sent_today: [{ at: 1, amount: 10, items: list }] });
    assert.deepEqual(n.todayItems.map(x => x.deposit), want);
    assert.deepEqual(n.sentToday[0].items.map(x => x.deposit), want);
  });
  const cells = (out, label) => { const m = out.match(new RegExp('<(?:div|button)[^>]*class="pmpre-row(?:(?!<div|<button)[^])*?<span class="n" title="' + label + '">')); assert.ok(m, label + ' 줄'); return [...m[0].matchAll(/<span class="io-[vk][^>]*>(?:<span class="pmpre-io [a-z]+" title="[^"]*">)?([^<]*)/g)].map(x => x[1]); };
  const IO = ['paid', 'partial', 'unpaid', 'none', null].map((deposit, i) => ({ kind: 'work', label: '줄' + i, detail: '', amount: 1000, start_date: null, sheet_id: 'S' + i, tab_name: 'T' + i, pending_id: null, ref_id: null, deposit }))
    .concat([{ kind: 'manual', label: '직접줄', detail: '', amount: 1, start_date: null, sheet_id: null, tab_name: null, pending_id: null, ref_id: '7', deposit: null }]);
  await ta('§10 화면 — 오늘 보낼 줄 = 광고주 상태 그대로 + 케이뱅크 미입금 · 오늘 보낸 줄 = 케이뱅크 입금완료 · 확정 전 줄은 둘 다 — · 칸 이름 줄', async () => {
    const sent = [{ at: 1764800000000, amount: 2, items: [{ kind: 'work', label: '보낸미수', amount: 1, deposit: 'unpaid' }, { kind: 'manual', label: '보낸직접', amount: 1, deposit: null, ae: null }] }];
    for (const pendings of [null, []]) {   // 보기만(옛 인트라넷) · 고르기 켜짐 둘 다
      const out = html1({ ...LIST_ST, todayItems: IO, pendings, sentToday: sent });
      assert.deepEqual(IO.map(x => cells(out, x.label)), [['입금완료', '미입금'], ['일부입금', '미입금'], ['미입금', '미입금'], ['계약없음', '미입금'], ['—', '미입금'], ['—', '미입금']]);
      assert.deepEqual(cells(out, '보낸미수'), ['미입금', '입금완료'], '먼저 보냈는데 광고주에서 못 받은 줄');
      assert.deepEqual(cells(out, '보낸직접'), ['—', '입금완료']);
      assert.deepEqual(cells(out, '작업 C'), ['—', '—'], '확정 전 정산');
      assert.equal((out.match(/class="pmpre-row hd"/g) || []).length, 2, '오늘 보낼 · 오늘 보낸 목록마다 칸 이름 한 줄');
      assert.match(out, /광고주→회사/); assert.match(out, /회사→케이뱅크/);
    }
    assert.doesNotMatch(html1({ ...LIST_ST, todayItems: [], proposals: [] }), /pmpre-row hd/, '빈 목록에는 칸 이름을 그리지 않는다');
  });
  await ta('§10 AE 담당자 — 작업 바로 왼쪽 칸 · 보낼 줄·보낸 줄·확정 전 정산 모두 · 없으면 — · 이스케이프 · 이상한 값은 null', async () => {
    const svc = freshSvc();
    const n = svc.normalizePaybackPrefund({ ...OK, today_items: ['가짜AE', ' ', 5, undefined, 'ㄱ'.repeat(90)].map(ae => ({ kind: 'work', label: 'x', amount: 1, ae })) });
    assert.deepEqual(n.todayItems.map(x => x.ae && x.ae.length), [4, null, null, null, 60]);
    const st = { ...LIST_ST, todayItems: IO.map((x, i) => ({ ...x, ae: i === 0 ? '가짜AE 하나' : i === 1 ? '<b>x' : null })), proposals: [{ label: '작업 C', diff: 1, ae: '가짜AE 셋' }], sentToday: [{ at: 1, amount: 1, items: [{ kind: 'work', label: '보낸줄', amount: 1, deposit: 'paid', ae: '가짜AE 둘' }] }] };
    for (const pendings of [null, []]) {
      const out = html1({ ...st, pendings });
      assert.match(out, /<span class="ae">AE 담당자<\/span><span class="n">작업<\/span>/);
      const ae = l => (out.match(new RegExp('<span class="ae[^>]*>([^<]*)</span><span class="n" title="' + l + '">')) || [])[1];
      assert.deepEqual(['줄0', '줄1', '줄2', '직접줄', '작업 C', '보낸줄'].map(ae), ['가짜AE 하나', '&lt;b&gt;x', '—', '—', '가짜AE 셋', '가짜AE 둘']);
    }
  });
  await ta('§10 광고주 미입금이어도 고르기·합계·입금 대기 만들기는 그대로(표시일 뿐 막지 않는다)', async () => {
    const c = mkCtx({ ...LIST_ST, todayItems: IO, pendings: [] });
    vm.runInContext('_pmPreSel().add("work|S2|T2").add("work|S3|T3"); this.out = _pmPreActionHtml(STATE.pmPrefund); this.html = _pmPrefundHtml();', c);
    assert.match(c.out, /고른 2개 · <b>2,000원<\/b>/); assert.doesNotMatch(c.out, /pmpre-go" disabled/);
    assert.equal((c.html.match(/<button type="button" class="pmpre-row pick/g) || []).length, 6);
  });
  await ta('§7 목록 (h) label·detail 의 <script> 는 이스케이프된다', async () => {
    const evil = '<script>alert(1)</script>';
    const st = { ...LIST_ST,
      todayItems: [{ kind: 'work', label: evil, detail: '<img onerror=x>', amount: 1, start_date: null, sheet_id: null, tab_name: null }],
      proposals: [{ label: evil, diff: 1 }], tomorrowItems: [{ label: evil, detail: '', amount: 1, start_date: null }],
      sentToday: [{ at: 1, amount: 1, items: [{ kind: 'work', label: evil, amount: 1 }] }] };
    const out = html1(st);
    assert.doesNotMatch(out, /<script/i);
    assert.doesNotMatch(out, /<img/i);
    assert.match(out, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  });

  await ta('§7 금지 UI — ↗ 아이콘·이니셜 아바타·체크박스 없음 · 쓰기 호출은 입금 대기 만들기·취소 두 주소뿐', async () => {
    const all = prefundSrc + euroSrc + html1(OK);
    assert.doesNotMatch(all, /↗/);
    assert.doesNotMatch(all, /avatar|initial/i);
    assert.match(prefundSrc, /api\('\/api\/trackb\/payment\/prefund'\+\(force\?'\?force=1':''\)\)/);
    // 쓰기(method) 는 정확히 둘 — 만들기 · 취소(결정 452 변경 절). 그 밖의 쓰기 길을 이 화면에 더하지 않는다.
    assert.doesNotMatch(prefundSrc, /method\s*:\s*['"](PUT|PATCH|DELETE)/);
    const writes = prefundSrc.match(/method\s*:\s*['"]POST['"]/g) || [];
    assert.equal(writes.length, 2, 'POST 는 만들기·취소 둘뿐');
    assert.match(prefundSrc, /api\('\/api\/trackb\/payment\/prefund\/pending',\{ method:'POST'/, '만들기 주소');
    assert.match(prefundSrc, /api\('\/api\/trackb\/payment\/prefund\/pending\/'\+encodeURIComponent\(id\)\+'\/cancel',\{ method:'POST'/, '취소 주소');
    // 이 화면이 부르는 trackb 주소는 prefund 계열 셋뿐(읽기 하나 + 쓰기 둘)
    const urls = (prefundSrc.match(/\/api\/trackb\/[A-Za-z0-9_\/-]*/g) || []);
    assert.deepEqual([...new Set(urls)].sort(), ['/api/trackb/payment/prefund', '/api/trackb/payment/prefund/pending', '/api/trackb/payment/prefund/pending/'].sort());
    // 인트라넷에만 있는 쓰기 길(보냄 기록·상계 확정·직접 추가·통장 받기)을 이 화면에 만들지 않는다
    assert.doesNotMatch(prefundSrc, /\/prefunds|settlements|manual-lines|\/sync/);
    assert.doesNotMatch(prefundSrc, /<input|type="?checkbox/i, '체크박스 없음(C스타일 — 줄 전체를 눌러 고른다)');
  });

  // ── 화면 — 입금 대기 고르기·만들기·취소(결정 452 변경 절 · 사용자 확정 2026-12-04 오후) ──
  const WORK = { kind: 'work', label: '새 작업 A', detail: '모집 10명', amount: 500000, start_date: '2026-12-04', sheet_id: 'S1', tab_name: 'T1', pending_id: null, ref_id: null };
  const SETTLE = { kind: 'settle', label: '끝난 작업 B', detail: '정산', amount: -120000, start_date: null, sheet_id: 'S3', tab_name: 'T3', pending_id: null, ref_id: null };
  const HELD = { kind: 'work', label: '대기 중 작업', detail: '', amount: 700000, start_date: null, sheet_id: 'S7', tab_name: 'T7', pending_id: 'pend-1', ref_id: null };
  const MAN = { kind: 'manual', label: '직접 추가 가', detail: '', amount: 30000, start_date: null, sheet_id: null, tab_name: null, pending_id: null, ref_id: '77' };
  const MAN_NOREF = { kind: 'manual', label: '직접 추가 나', detail: '', amount: 9000, start_date: null, sheet_id: null, tab_name: null, pending_id: null, ref_id: null };
  const ZERO = { kind: 'work', label: '0원 줄', detail: '', amount: 0, start_date: null, sheet_id: 'S0', tab_name: 'T0', pending_id: null, ref_id: null };
  const PST = { ...OK, todayItems: [WORK, SETTLE, HELD, MAN, MAN_NOREF], pendings: [], proposals: null, tomorrowItems: null, sentToday: null, lastSend: null, lastSendKnown: false,
    leak: null, feedOk: null, paymentsSyncing: null, heldCount: null, pendingTotal: null, matchError: null, bankCollectedAt: null };
  // 입금 대기 화면용 vm — api 를 가짜로 끼우고(호출을 기록) _pmPrefundRefresh 는 호출만 기록한다
  const mkPre = (st, apiImpl) => {
    const log = { api: [], refresh: [] };
    const ctx = { STATE: { pmPrefund: st }, esc: s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])),
      _pmNum: n => (Number(n) || 0).toLocaleString('en-US'), _pmWorkKey: it => it.sheetId + '||' + it.tabName, window: {}, navigator: {},
      document: { getElementById() { return null; }, querySelector() { return null; } },
      api: async (url, opts) => { log.api.push({ url, opts }); return apiImpl ? apiImpl(url, opts, log.api.length) : { ok: true }; } };
    vm.createContext(ctx);
    vm.runInContext(prefundSrc + '\n' + euroSrc, ctx);
    ctx._pmPrefundRefresh = async f => { log.refresh.push(f); };
    return { ctx, log, run: code => vm.runInContext(code, ctx), sel: keys => vm.runInContext('STATE.pmPreSel = new Set(' + JSON.stringify(keys) + ');', ctx) };
  };
  const selKeys = p => vm_json(p.run('JSON.stringify([..._pmPreSel()])'));
  const vm_json = s => JSON.parse(s);

  await ta('§9 (a) pendings 가 null(옛 인트라넷) → 고르기 꺼짐 — 줄 버튼 0 · 「체크와 [보냄]은 인트라넷에서」 · 「입금 대기로 만들기」 없음', async () => {
    const out = html1({ ...PST, pendings: null });
    assert.equal((out.match(/class="pmpre-row pick/g) || []).length, 0);
    assert.doesNotMatch(out, /<button type="button" class="pmpre-row/);
    assert.match(out, /체크와 \[보냄\]은 인트라넷에서/);
    assert.doesNotMatch(out, /입금 대기로 만들기/);
    assert.doesNotMatch(out, /aria-pressed/);
    assert.equal((out.match(/<button/g) || []).length, 1, '[다시 받기] 하나뿐');
    assert.match(out, /보내기는 대표님이 인트라넷\(계좌관리 › 리뷰 페이백\)에서 합니다\. 이 화면은 보기만 합니다/);
    // todayItems 가 null 이어도(pendings 만 있어도) 켜지지 않는다
    assert.equal(call({ ...PST, todayItems: null }, '_pmPreCanPick(STATE.pmPrefund)'), false);
    assert.equal(call({ ...PST, pendings: null }, '_pmPreCanPick(STATE.pmPrefund)'), false);
    assert.equal(call(PST, '_pmPreCanPick(STATE.pmPrefund)'), true);
  });
  await ta('§9 (b) pendings=[] → 고를 수 있는 줄은 pick 버튼(aria-pressed) · pending_id 줄은 held + 「입금 대기」 · ref_id 없는 직접 추가 줄은 고를 수 없다', async () => {
    const out = html1(PST);
    const picks = out.match(/<button type="button" class="pmpre-row pick[^>]*>/g) || [];
    assert.equal(picks.length, 3, '새 작업 · 정산 · ref_id 있는 직접 추가');
    for (const b of picks) assert.match(b, /aria-pressed="false"/);
    assert.match(out, /<div class="pmpre-row held">[^]*?대기 중 작업[^]*?<span class="pmpre-tag">입금 대기<\/span><\/div>/);
    assert.doesNotMatch(out.match(/<div class="pmpre-row held">[^]*?<\/div>/)[0], /<button/);
    assert.match(out, /<div class="pmpre-row"><span class="io">(?:(?!<div).)*?<span class="n" title="직접 추가 나">/, 'ref_id 없는 직접 추가 = 버튼 아님');
    assert.doesNotMatch(out, /<button[^>]*직접 추가 나/);
    assert.match(out, /입금 대기로 만들기/);
    assert.match(out, /줄을 눌러 이번에 채워 넣을 작업을 고르세요/);
    assert.doesNotMatch(out, /<input|type="?checkbox/i);
    const p = mkPre(PST);
    assert.equal(p.run('_pmPreItemKey(' + JSON.stringify(WORK) + ')'), 'work|S1|T1');
    assert.equal(p.run('_pmPreItemKey(' + JSON.stringify(MAN) + ')'), 'manual|77');
    assert.equal(p.run('_pmPreItemKey(' + JSON.stringify(MAN_NOREF) + ')'), '');
    assert.equal(p.run('_pmPreItemKey(' + JSON.stringify({ ...WORK, sheet_id: null }) + ')'), '');
    // 고른 줄은 aria-pressed=true · on
    p.sel(['work|S1|T1']);
    const on = p.run('_pmPrefundHtml()');
    assert.match(on, /class="pmpre-row pick on" aria-pressed="true"/);
    assert.equal((on.match(/aria-pressed="true"/g) || []).length, 1);
  });
  await ta('§9 (c) 고른 줄 합계 문구 · 버튼 활성 / 0개 · 합이 음수면 비활성', async () => {
    const p = mkPre(PST);
    p.sel(['work|S1|T1', 'manual|77']);
    const a = p.run('_pmPreActionHtml(STATE.pmPrefund)');
    assert.match(a, /고른 2개 · <b>530,000원<\/b>/);
    assert.match(a, /<button class="btn pmpre-go"\s+onclick="_pmPreCreate\(\)">입금 대기로 만들기<\/button>/, '활성');
    p.sel([]);
    const none = p.run('_pmPreActionHtml(STATE.pmPrefund)');
    assert.match(none, /class="btn pmpre-go" disabled/);
    assert.doesNotMatch(none, /고른 \d/);
    p.sel(['settle|S3|T3']);
    const neg = p.run('_pmPreActionHtml(STATE.pmPrefund)');
    assert.match(neg, /고른 1개 · <b>−120,000원<\/b>/);
    assert.match(neg, /class="btn pmpre-go" disabled/, '합이 음수면 만들 수 없다');
    const z = mkPre({ ...PST, todayItems: [...PST.todayItems, ZERO] });
    z.sel(['work|S0|T0']);
    const zero = z.run('_pmPreActionHtml(STATE.pmPrefund)');
    assert.match(zero, /고른 1개 · <b>0원<\/b>/);
    assert.match(zero, /class="btn pmpre-go" disabled/, '합이 0원이면 만들 수 없다');
    z.sel(['work|S0|T0', 'settle|S3|T3']);   // 0 + (−120,000) 도 마찬가지
    assert.match(z.run('_pmPreActionHtml(STATE.pmPrefund)'), /class="btn pmpre-go" disabled/);
    z.sel(['work|S0|T0', 'work|S1|T1']);   // 0 + 500,000 = 양수 → 활성
    assert.doesNotMatch(z.run('_pmPreActionHtml(STATE.pmPrefund)'), /class="btn pmpre-go" disabled/);
  });
  await ta('§9 (d) 만들기 — 주소·POST·본문(req_id rw- · work 는 {kind,sheet_id,tab_name} · manual 은 {kind,id:ref_id} · expect_total=합) · 성공이면 고른 것 비움 + 다시 받기 · 실패면 유지 + 오류 문장', async () => {
    const p = mkPre(PST, () => ({ ok: true, id: 'pend-9', amount: 530000 }));
    p.sel(['work|S1|T1', 'manual|77']);
    await p.run('_pmPreCreate()');
    assert.equal(p.log.api.length, 1);
    const c = p.log.api[0];
    assert.equal(c.url, '/api/trackb/payment/prefund/pending');
    assert.equal(c.opts.method, 'POST');
    const body = JSON.parse(c.opts.body);
    assert.match(body.req_id, /^rw-.+/);
    assert.deepEqual(body.items, [{ kind: 'work', sheet_id: 'S1', tab_name: 'T1' }, { kind: 'manual', id: '77' }]);
    assert.equal(body.expect_total, 530000);
    assert.deepEqual(Object.keys(body).sort(), ['expect_total', 'items', 'req_id']);
    assert.deepEqual(selKeys(p), [], '성공 → 고른 것 비움');
    assert.deepEqual(p.log.refresh, [true], '성공 → _pmPrefundRefresh(true)');
    assert.equal(p.run('_pmPreMsg.bad'), false);
    assert.match(p.run('_pmPreMsg.text'), /입금 대기 530,000원을 만들었습니다/);
    assert.equal(p.run('STATE.pmPreReq'), null, '성공하면 번호를 버린다');
    // 실패({ok:false,error})
    const q = mkPre(PST, () => ({ ok: false, error: 'x' }));
    q.sel(['work|S1|T1', 'manual|77']);
    await q.run('_pmPreCreate()');
    assert.deepEqual(selKeys(q).sort(), ['manual|77', 'work|S1|T1'], '실패 → 고른 것 유지');
    assert.deepEqual(q.log.refresh, [], '실패 → 다시 받지 않는다');
    assert.equal(q.run('_pmPreMsg.text'), 'x'); assert.equal(q.run('_pmPreMsg.bad'), true);
    assert.equal(q.run('_pmPreBusy'), false, '다시 누를 수 있다');
    // 고른 것이 없거나 대기 기능이 꺼져 있으면 아무것도 부르지 않는다
    const r = mkPre(PST); r.sel([]); await r.run('_pmPreCreate()'); assert.equal(r.log.api.length, 0);
    const s = mkPre({ ...PST, pendings: null }); s.sel(['work|S1|T1']); await s.run('_pmPreCreate()'); assert.equal(s.log.api.length, 0, '옛 인트라넷 = 보내지 않는다');
    // 합이 0원 이하면 눌러도 그냥 돌아간다(인트라넷도 400) — api 호출 0 · 고른 것 유지 · 번호도 만들지 않는다
    const z = mkPre({ ...PST, todayItems: [...PST.todayItems, ZERO] });
    z.sel(['work|S0|T0']); await z.run('_pmPreCreate()');
    assert.equal(z.log.api.length, 0, '0원 → api 호출 0'); assert.deepEqual(selKeys(z), ['work|S0|T0']); assert.equal(z.run('STATE.pmPreReq || null'), null);
    const z2 = mkPre(PST); z2.sel(['settle|S3|T3']); await z2.run('_pmPreCreate()');
    assert.equal(z2.log.api.length, 0, '음수 합 → api 호출 0');
    // 이미 대기에 들어간 줄(pending_id)은 고른 것에 있어도 보내지 않는다
    const t = mkPre(PST); t.sel(['work|S7|T7']); await t.run('_pmPreCreate()'); assert.equal(t.log.api.length, 0);
  });
  await ta('§9 (e) 요청 번호 — 응답 유실(api 예외)이면 같은 고르기로 다시 눌러도 같은 req_id · 고르기를 바꾸면 새 번호 · {ok:false} 거절 뒤·성공 뒤에는 번호를 버린다', async () => {
    const idsOf = p => p.log.api.map(c => JSON.parse(c.opts.body).req_id);
    // 응답 유실 — api 가 예외를 던진다(연결 끊김). 번호는 남고 오류 문장은 「응답을 받지 못했습니다」.
    let n = 0;
    const p = mkPre(PST, () => { n++; if (n === 1) throw new Error('network lost'); return { ok: true, id: 'pend-2', amount: 500000 }; });
    p.sel(['work|S1|T1']);
    await p.run('_pmPreCreate()');
    assert.equal(p.run('_pmPreMsg.bad'), true, '유실 → 오류 문장');
    assert.match(p.run('_pmPreMsg.text'), /응답을 받지 못했습니다/);
    assert.deepEqual(selKeys(p), ['work|S1|T1'], '고른 것 유지');
    assert.equal(p.run('STATE.pmPreReq.sig'), 'work|S1|T1#500000', 'sig = 고른 키 정렬 + # + 합');
    assert.equal(p.run('STATE.pmPreReq.id'), idsOf(p)[0], '유실이면 번호 유지');
    await p.run('_pmPreCreate()');
    assert.equal(p.log.api.length, 2);
    assert.equal(idsOf(p)[0], idsOf(p)[1], '응답 유실 뒤 같은 고르기로 다시 눌러도 같은 req_id');
    assert.match(idsOf(p)[1], /^rw-/);
    assert.equal(p.run('STATE.pmPreReq'), null, '성공하면 번호를 버린다');
    // 같은 예외 뒤 고르기를 바꾸면(항목 · 합이 달라짐) 새 번호
    let k = 0;
    const q = mkPre(PST, () => { k++; if (k <= 2) throw new Error('network lost'); return { ok: true, id: 'p', amount: 530000 }; });
    q.sel(['work|S1|T1']);
    await q.run('_pmPreCreate()');
    q.sel(['work|S1|T1', 'manual|77']);
    await q.run('_pmPreCreate()');
    const qi = idsOf(q);
    assert.notEqual(qi[0], qi[1], '고르기가 바뀌면 새 번호');
    assert.equal(q.run('STATE.pmPreReq.sig'), 'manual|77|work|S1|T1#530000', '키는 정렬해서 묶는다');
    q.sel(['manual|77', 'work|S1|T1']);   // 같은 고르기(순서만 다름) → 같은 번호
    await q.run('_pmPreCreate()');
    assert.equal(idsOf(q)[2], qi[1], '같은 고르기는 순서가 달라도 같은 번호');
    assert.equal(q.run('STATE.pmPreReq'), null);
    // 서버가 {ok:false, unknown:true} 로 답해도(인트라넷이 받았는지 모름: 연결 실패·시간 초과·5xx) 예외와 똑같이 번호를 유지한다
    let u = 0;
    const w = mkPre(PST, () => { u++; return u === 1 ? { ok: false, error: '인트라넷에 연결하지 못했습니다. 잠시 뒤 다시 해 주세요.', unknown: true } : { ok: true, id: 'p', amount: 500000 }; });
    w.sel(['work|S1|T1']);
    await w.run('_pmPreCreate()');
    assert.equal(w.run('_pmPreMsg.bad'), true);
    assert.match(w.run('_pmPreMsg.text'), /인트라넷이 받았는지 확인하지 못했습니다/, '서버 문장 대신 「받았는지 확인하지 못했습니다」 안내');
    assert.equal(w.run('STATE.pmPreReq.id'), idsOf(w)[0], 'unknown:true 응답 → 번호 유지');
    assert.deepEqual(selKeys(w), ['work|S1|T1'], '고른 것 유지');
    await w.run('_pmPreCreate()');
    assert.equal(idsOf(w)[0], idsOf(w)[1], 'unknown:true 뒤 다시 눌러도 같은 req_id');
    assert.equal(w.run('STATE.pmPreReq'), null, '성공하면 버린다');
    // unknown 이 아닌 거절({ok:false}, unknown 없음/false)은 번호를 버린다
    for (const rej of [{ ok: false, error: 'x' }, { ok: false, error: 'x', unknown: false }]) {
      const v = mkPre(PST, () => rej); v.sel(['work|S1|T1']); await v.run('_pmPreCreate()');
      assert.equal(v.run('STATE.pmPreReq'), null, JSON.stringify(rej) + ' → 번호 버림');
    }
    // 인트라넷이 JSON 으로 거절({ok:false}) — 번호를 버리므로 다시 누르면 새 번호
    let m = 0;
    const r = mkPre(PST, () => { m++; return m === 1 ? { ok: false, error: '이미 담긴 항목이 있습니다' } : { ok: true, id: 'p', amount: 500000 }; });
    r.sel(['work|S1|T1']);
    await r.run('_pmPreCreate()');
    assert.equal(r.run('STATE.pmPreReq'), null, '거절 → 번호 버림');
    assert.equal(r.run('_pmPreMsg.text'), '이미 담긴 항목이 있습니다');
    await r.run('_pmPreCreate()');
    const ri = idsOf(r);
    assert.notEqual(ri[0], ri[1], '거절 뒤에는 새 번호');
    assert.match(ri[1], /^rw-/);
  });
  await ta('§9 (f) 대기 카드 — waiting 금액·「채워 넣으면」·금액 복사·취소 · stale/ambiguous/conflict 경고 · done 줄 · matchError · label 이스케이프', async () => {
    const P = (o) => ({ id: 'p1', amount: 500500, source: 'review-web', created_at: 1764800000000, state: 'waiting', done_at: null, tran_date: null, tran_time: null,
      items: [{ kind: 'work', label: '작업 A', amount: 500000, sheet_id: 'S1', tab_name: 'T1' }, { kind: 'manual', label: '직접', amount: 500, sheet_id: null, tab_name: null }], ...o });
    const w = html1({ ...PST, pendings: [P()], bankCollectedAt: 1764800000000 });
    assert.match(w, /입금 대기 500,500원/);
    assert.match(w, /케이뱅크에 500,500원을 채워 넣으면 통장 기록을 확인해 자동으로 보냄 완료됩니다/);
    assert.match(w, /onclick="_pmPreCopy\(500500\)">금액 복사<\/button>/);
    assert.match(w, /onclick="_pmPreCancel\(&quot;p1&quot;\)">취소<\/button>/);
    assert.match(w, /입금 대기 1건/);
    assert.match(w, /2개 · 리뷰웹에서/);
    assert.match(w, /통장 확인 \d\d:\d\d/);
    assert.match(w, /작업 A · 직접/);
    const st = (state) => html1({ ...PST, pendings: [P({ state })] });
    assert.match(st('stale'), /3일 넘게 통장에 안 보입니다/);
    assert.match(st('ambiguous'), /같은 금액의 입금 대기가 둘 이상/);
    assert.match(st('conflict'), /다른 곳에서 먼저 보낸 작업이 있어 자동 완료하지 못했습니다/);
    for (const s of ['stale', 'ambiguous', 'conflict']) assert.doesNotMatch(st(s), /채워 넣으면 통장 기록을 확인해/, s + ' 은 안내 대신 경고');
    // 「오늘」 판정(한국)은 Date.now 에 걸려 있다 — vm 안의 Date.now 를 2026-12-04 12:00 KST 로 고정한다
    const htmlAt = st => { const q = mkPre(st); q.run('Date.now = () => Date.parse("2026-12-04T03:00:00Z");'); return q.run('_pmPrefundHtml()'); };
    const d = htmlAt({ ...PST, pendings: [P({ state: 'done', done_at: 1764800100000, tran_date: '2026-12-04', tran_time: '10:30' })] });
    assert.match(d, /✓ 통장 출금 확인 10:30 — 500,500원 자동으로 보냄 완료 \(2개\)/, '오늘 출금 = 날짜 없음');
    assert.match(d, /<b>오늘 자동 완료<\/b>/, '살아 있는 대기 0건 + 완료만 → 「오늘 자동 완료」');
    assert.doesNotMatch(d, /입금 대기 \d+건/);
    assert.doesNotMatch(d, /금액 복사/, '끝난 줄에는 복사·취소 없음');
    assert.match(d, /title="[^"]*인트라넷\(계좌관리 › 리뷰 페이백\)에서 되돌릴 수 있습니다"/, '잘못 짝지어졌으면 인트라넷에서 되돌린다');
    // 어제 날짜 출금 → 「12/3 10:30」 · 시간만 있고 날짜 없음/옛 HHMM → 날짜 없음
    const y = htmlAt({ ...PST, pendings: [P({ state: 'done', tran_date: '2026-12-03', tran_time: '10:30' })] });
    assert.match(y, /✓ 통장 출금 확인 12\/3 10:30 — 500,500원/);
    const y2 = htmlAt({ ...PST, pendings: [P({ state: 'done', tran_date: '2026-12-03T00:00:00Z', tran_time: '10:30:59' })] });
    assert.match(y2, /통장 출금 확인 12\/3 10:30:59 —/, '날짜는 앞 10자로 판정');
    // 한국 날짜 기준 — UTC 로는 어제(12/3 20:00Z = 12/4 05:00 KST)여도 KST 12/4 면 오늘
    const kq = mkPre({ ...PST, pendings: [P({ state: 'done', tran_date: '2026-12-04', tran_time: '05:00' })] }); kq.run('Date.now = () => Date.parse("2026-12-03T20:00:00Z");');
    assert.match(kq.run('_pmPrefundHtml()'), /통장 출금 확인 05:00 —/, 'KST 오늘이면 날짜 없음');
    const d2 = htmlAt({ ...PST, pendings: [P({ state: 'done', tran_time: '1030' })] });
    assert.match(d2, /통장 출금 확인 10:30 —/, '옛 HHMM 도 읽는다 · 날짜 없으면 붙이지 않는다');
    // 살아 있는 대기가 있으면 머리글은 「입금 대기 N건」(완료 줄이 같이 있어도)
    const mix = htmlAt({ ...PST, pendings: [P(), P({ id: 'p9', state: 'done', tran_date: '2026-12-04', tran_time: '10:30' })] });
    assert.match(mix, /<b>입금 대기 1건<\/b>/);
    assert.doesNotMatch(mix, /오늘 자동 완료/);
    const e = html1({ ...PST, pendings: [], matchError: '통장 받기 실패' });
    assert.match(e, /통장 기록과 맞춰 보지 못했습니다 — 통장 받기 실패/);
    assert.match(e, /<b>입금 확인<\/b>/, '대기도 완료도 없고 오류만 있으면 머리글은 「입금 확인」');
    assert.doesNotMatch(e, /오늘 자동 완료|입금 대기 \d+건/);
    const e2 = html1({ ...PST, pendings: [P({ state: 'done', tran_time: '10:30' })], matchError: '통장 받기 실패' });
    assert.match(e2, /<b>오늘 자동 완료<\/b>/, '완료 줄이 있으면 오류가 있어도 「오늘 자동 완료」');
    assert.match(e2, /통장 기록과 맞춰 보지 못했습니다/);
    assert.match(html1({ ...PST, pendings: [P()], matchError: '통장 받기 실패' }), /<b>입금 대기 1건<\/b>/, '살아 있는 대기가 있으면 오류가 있어도 「입금 대기 N건」');
    const none = html1({ ...PST, pendings: [] });
    assert.doesNotMatch(none, /입금 대기 \d+건|오늘 자동 완료/, '대기도 오류도 없으면 칸을 그리지 않는다');
    const evil = '<script>alert(1)</script>';
    const x = html1({ ...PST, matchError: evil, pendings: [P({ id: 'a"b', items: [{ kind: 'work', label: evil, amount: 1, sheet_id: null, tab_name: null }] }), P({ id: 'p2', state: 'done', items: [] })],
      todayItems: [{ ...WORK, label: evil, detail: '<img onerror=x>' }] });
    assert.doesNotMatch(x, /<script/i); assert.doesNotMatch(x, /<img/i);
    assert.match(x, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(x, /_pmPreCancel\(&quot;a\\&quot;b&quot;\)/, 'id 의 따옴표는 onclick 안에서 이스케이프');
    // 보내야 할 작업 머리에 인트라넷 pending_total 을 그대로 덧붙인다(리뷰웹이 다시 계산하지 않는다)
    assert.match(html1({ ...PST, pendingTotal: 500500 }), /그중 입금 대기 500,500원/);
    assert.doesNotMatch(html1({ ...PST, pendingTotal: 0 }), /그중 입금 대기/);
    assert.doesNotMatch(html1({ ...PST, pendingTotal: null }), /그중 입금 대기/);
  });
  await ta('§9 (g) _pmPrePrune — 목록에서 사라졌거나 대기에 들어간 줄은 고른 것에서 빠진다(새로 받을 때마다)', async () => {
    const p = mkPre(PST);
    p.sel(['work|S1|T1', 'work|S7|T7', 'manual|77', 'work|GONE|X']);
    p.run('_pmPrePrune(STATE.pmPrefund)');
    assert.deepEqual(selKeys(p).sort(), ['manual|77', 'work|S1|T1'], '대기에 들어간 줄(S7)·목록에 없는 줄(GONE)은 빠진다');
    p.run('STATE.pmPrefund = ' + JSON.stringify({ ...PST, todayItems: [MAN] }) + '; _pmPrePrune(STATE.pmPrefund);');
    assert.deepEqual(selKeys(p), ['manual|77']);
    p.run('STATE.pmPrefund = ' + JSON.stringify({ ...PST, todayItems: null }) + '; _pmPrePrune(STATE.pmPrefund);');
    assert.deepEqual(selKeys(p), [], '목록을 못 받으면 다 빠진다');
    // 그리기만 해도(_pmPrefundListHtml) 정리된다
    const q = mkPre(PST); q.sel(['work|S7|T7', 'work|S1|T1']); q.run('_pmPrefundHtml()');
    assert.deepEqual(selKeys(q), ['work|S1|T1']);
    // _pmPrePicked 는 pending_id 줄을 돌려주지 않는다
    const r = mkPre(PST); r.sel(['work|S7|T7', 'work|S1|T1', 'manual|77']);
    assert.deepEqual(vm_json(r.run('JSON.stringify(_pmPrePicked(STATE.pmPrefund).map(_pmPreItemKey))')), ['work|S1|T1', 'manual|77']);
  });
  await ta('§9 (i) 고를 줄이 하나도 없어 [입금 대기로 만들기] 칸이 안 그려져도 메시지(취소 실패/성공)는 목록 안에 보인다', async () => {
    const ALLHELD = { ...PST, todayItems: [HELD, { ...HELD, label: '대기 중 작업 2', sheet_id: 'S8', tab_name: 'T8', pending_id: 'pend-2' }],
      pendings: [{ id: 'pend-1', amount: 1400000, source: 'review-web', created_at: 1764800000000, state: 'waiting', done_at: null, tran_date: null, tran_time: null, items: [] }] };
    const p = mkPre(ALLHELD, () => ({ ok: false, error: '이미 보냄 완료된 대기입니다.' }));
    const before = p.run('_pmPrefundHtml()');
    assert.doesNotMatch(before, /입금 대기로 만들기/, '고를 줄이 없으면 만들기 칸이 없다');
    assert.doesNotMatch(before, /이미 보냄 완료된 대기입니다/);
    await p.run('_pmPreCancel("pend-1")');
    const after = p.run('_pmPrefundHtml()');
    assert.doesNotMatch(after, /입금 대기로 만들기/);
    assert.match(after, /<div class="pmpre-line warn">이미 보냄 완료된 대기입니다\.<\/div>/, '취소 거절 문장이 목록 안에 보인다');
    // 성공 문장은 ok 로
    const q = mkPre(ALLHELD, () => ({ ok: true }));
    await q.run('_pmPreCancel("pend-1")');
    assert.match(q.run('_pmPrefundHtml()'), /<div class="pmpre-line ok">입금 대기를 취소했습니다<\/div>/);
    // 고를 줄이 있으면 문장은 만들기 칸 안(span)에만 — 같은 문장이 두 번 나오지 않는다
    const r = mkPre(PST, () => ({ ok: false, error: '이미 보냄 완료된 대기입니다.' }));
    await r.run('_pmPreCancel("p1")');
    const out = r.run('_pmPrefundHtml()');
    assert.equal((out.match(/이미 보냄 완료된 대기입니다/g) || []).length, 1);
    assert.match(out, /<span class="pmpre-msg bad">이미 보냄 완료된 대기입니다\.<\/span>/);
    // 옛 인트라넷(고르기 꺼짐)에서는 문장 칸을 그리지 않는다
    const o = mkPre({ ...PST, pendings: null }); o.run('_pmPreMsg = { text: "남은 문장", bad: true };');
    assert.doesNotMatch(o.run('_pmPrefundHtml()'), /남은 문장/);
  });
  await ta('§9 (j) 세션이 끝나면(_dropSession) 만드는 중·메시지 상태를 푼다 — 다시 로그인하면 버튼이 풀린다', async () => {
    const m = html.match(/function _dropSession\(msg\)\{\s*(try\{[^\n]*?\}catch\(_\)\{ \})/);
    assert.ok(m, '_dropSession 첫 줄');
    assert.match(m[1], /_pmPreBusy=false;\s*_pmPreMsg=\{ text:'', bad:false \};/, '첫 줄에서 풀어 준다(뒤 코드가 예외로 끊겨도 풀리게)');
    // 실제로 실행해 확인 — 그 첫 문장만 같은 vm 에서 돌린다
    const p = mkPre(PST);
    p.run('_pmPreBusy = true; _pmPreMsg = { text: "남은 문장", bad: true };');
    assert.equal(p.run('_pmPreBusy'), true);
    p.run('(function(){ ' + m[1] + ' })()');
    assert.equal(p.run('_pmPreBusy'), false, '_dropSession 뒤 만드는 중 아님');
    assert.deepEqual(vm_json(p.run('JSON.stringify(_pmPreMsg)')), { text: '', bad: false });
    p.sel(['work|S1|T1']);
    assert.match(p.run('_pmPreActionHtml(STATE.pmPrefund)'), /<button class="btn pmpre-go"\s+onclick="_pmPreCreate\(\)">입금 대기로 만들기/, '버튼 활성');
  });
  await ta('§9 (h) 취소 — 주소 /api/trackb/payment/prefund/pending/<encodeURIComponent(id)>/cancel · POST · 성공이면 다시 받기 · 실패면 오류 문장', async () => {
    const p = mkPre(PST, () => ({ ok: true }));
    await p.run('_pmPreCancel("a b/c?d")');
    assert.equal(p.log.api.length, 1);
    assert.equal(p.log.api[0].url, '/api/trackb/payment/prefund/pending/' + encodeURIComponent('a b/c?d') + '/cancel');
    assert.equal(p.log.api[0].opts.method, 'POST');
    assert.deepEqual(p.log.refresh, [true]);
    assert.equal(p.run('_pmPreMsg.text'), '입금 대기를 취소했습니다');
    const q = mkPre(PST, () => ({ ok: false, error: '이미 보냄 완료된 대기입니다.' }));
    await q.run('_pmPreCancel("p1")');
    assert.deepEqual(q.log.refresh, []);
    assert.equal(q.run('_pmPreMsg.text'), '이미 보냄 완료된 대기입니다.'); assert.equal(q.run('_pmPreMsg.bad'), true);
    const r = mkPre(PST, () => { throw new Error('boom'); });
    await r.run('_pmPreCancel("p1")');
    assert.equal(r.run('_pmPreMsg.bad'), true); assert.equal(r.run('_pmPreBusy'), false);
    const s = mkPre(PST); await s.run('_pmPreCancel("")'); assert.equal(s.log.api.length, 0, 'id 없으면 보내지 않는다');
  });

  /* ═══ 항목 종류 adjust 「더 보낸 돈 정리」 (결정 552) — 직접 추가 줄과 같은 방식으로 {kind, id} ═══ */
  const ADJ = { kind: 'adjust', label: '더 보낸 작업', detail: '더 보낸 돈 빼기', amount: -100000, start_date: null, sheet_id: 'S5', tab_name: 'T5', pending_id: null, ref_id: '5' };
  await ta('결정 552 서버 — adjust 는 {kind,id} 로 전달(시트·탭·금액은 버린다) · id 가 없거나 숫자 아니면 400', () => {
    const svc = freshSvc();
    const ok = svc.normalizePaybackPendingCreate({ reqId: 'r', expectTotal: 1, actor: 'a', items: [{ kind: 'adjust', id: '5', sheet_id: 'S5', tab_name: 'T5', amount: -1 }, { kind: 'adjust', id: 6 }] });
    assert.deepStrictEqual(ok.body && ok.body.items, [{ kind: 'adjust', id: '5' }, { kind: 'adjust', id: 6 }]);
    for (const bad of [{ kind: 'adjust' }, { kind: 'adjust', id: 'abc' }, { kind: 'adjust', id: null }, { kind: 'adjust', sheet_id: 'S5', tab_name: 'T5' }]) {
      assert.ok(svc.normalizePaybackPendingCreate({ reqId: 'r', expectTotal: 1, actor: 'a', items: [bad] }).error, JSON.stringify(bad));
    }
  });
  await ta('결정 552 화면 — adjust 줄의 키 · 고를 수 있음 · 만들기 본문 {kind,id:ref_id} · 오늘 보낸 줄 설명 「더 보낸 돈 정리」', async () => {
    const p = mkPre({ ...PST, todayItems: [WORK, ADJ] }, () => ({ ok: true, id: 'pend-a', amount: 400000 }));
    assert.equal(p.run('_pmPreItemKey(' + JSON.stringify(ADJ) + ')'), 'adjust|5');
    assert.equal(p.run('_pmPreItemKey(' + JSON.stringify({ ...ADJ, ref_id: null }) + ')'), '', 'id 없는 줄은 고를 수 없다(시트·탭 키로 대신하지 않는다)');
    assert.equal((p.run('_pmPrefundHtml()').match(/<button type="button" class="pmpre-row pick/g) || []).length, 2);
    p.sel(['work|S1|T1', 'adjust|5']);
    await p.run('_pmPreCreate()');
    const body = JSON.parse(p.log.api[0].opts.body);
    assert.deepStrictEqual(body.items, [{ kind: 'work', sheet_id: 'S1', tab_name: 'T1' }, { kind: 'adjust', id: '5' }]);
    assert.equal(body.expect_total, 400000);
    const out = html1({ ...PST, sentToday: [{ at: 1764800000000, amount: -100000, items: [{ kind: 'adjust', label: '보낸 정리 줄', amount: -100000, deposit: null, ae: null }] }] });
    assert.match(out, /<span class="d" title="더 보낸 돈 정리">더 보낸 돈 정리<\/span>/);
  });

  console.log(`\n  ${pass} passed, ${fail} failed\n`);
  if (fail) process.exit(1);
})();
