/**
 * 회귀가드 — 입금관리 「케이뱅크 미리 보낸 돈」 (결정 452 · 계약 B 소비 쪽)
 *
 * 고정하는 것(완화 금지):
 *   §1 서버는 인트라넷 GET /api/review-paybacks/prefund 를 서버간 키(X-Api-Key 헤더)로 부르고 검증된 칸만 옮겨 담는다(다시 계산하지 않는다)
 *   §2 막힘(401/403)·오류·모양 다름·숫자가 아닌 칸·연결 실패 = ok:false (0 으로 꾸미지 않는다) · 모르는 상태 줄은 버린다
 *   §3 1분 캐시 · force 는 다시 부른다 · 실패는 캐시하지 않는다
 *   §4 라우트 = 입금관리와 같은 권한(admin/master) · 읽기 전용(GET 하나뿐) · 입금관리를 열 때 부른다
 *   §5 화면 — 오늘 보낼 돈(읽기 전용 · 「보내기는 대표님이 인트라넷에서」) · 못 받으면 「받지 못했습니다 + 다시 받기」(0 아님) · 0 은 실제 0 일 때만
 *   §6 작업별 남은 돈 — 새 방식 작업만 문구가 붙고 예전 방식·목록에 없는 작업은 아무것도 더하지 않는다 · 확인창 문구 · 「케이뱅크로」
 *   §7 금지 UI — ↗ 아이콘·이니셜 아바타 없음 · 이 화면은 쓰기 호출이 없다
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
    assert.equal(calls[0].url, 'https://intra.test/api/review-paybacks/prefund');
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
      { kind: 'work', label: '새 작업 A', detail: '모집 10명', amount: 500000, start_date: '2026-12-04', sheet_id: 'S1', tab_name: 'T1' },
      { kind: 'settle', label: '끝난 작업 B', detail: '정산', amount: -120000, start_date: null, sheet_id: 'S3', tab_name: 'T3' },
      { kind: 'manual', label: '직접 추가', detail: '', amount: 30000, start_date: null, sheet_id: null, tab_name: null },
    ],
    proposals: [{ label: '작업 C 상계 제안', diff: 10000 }],
    tomorrow_items: [{ label: '내일 작업 D', detail: '모집 5명', amount: 250000, start_date: '2026-12-05' }],
    sent_today: [{ at: 1764800000000, amount: 5400000, items: [{ kind: 'work', label: '새 작업 A', amount: 500000 }, { kind: 'manual', label: '직접 추가', amount: 30000 }] }],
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
    for (const k of ['todayItems', 'proposals', 'tomorrowItems', 'sentToday', 'lastSend', 'leak', 'feedOk', 'paymentsSyncing', 'heldCount']) assert.strictEqual(n[k], null, k + ' = 모름(null)');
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
    assert.deepEqual(Object.keys(n.todayItems[3]).sort(), ['amount', 'detail', 'kind', 'label', 'sheet_id', 'start_date', 'tab_name'], 'created_by 는 버린다');
    assert.deepEqual(n.proposals, [{ label: 'b', diff: 2 }]);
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
    assert.deepEqual(n.sentToday[0].items, [{ kind: 'work', label: 'a', amount: 60 }, { kind: 'future', label: 'd', amount: 1 }, { kind: 'manual', label: 'c', amount: 40 }]);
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
  global.fetch = realFetch;
  if (savedEnv.k === undefined) delete process.env.INTRANET_API_KEY; else process.env.INTRANET_API_KEY = savedEnv.k;
  if (savedEnv.b === undefined) delete process.env.INTRANET_API_BASE; else process.env.INTRANET_API_BASE = savedEnv.b;

  const html = read('frontend/workdesk.html');
  await ta('§4 라우트 권한 = 입금관리와 같음 · 쓰기 경로 없음 · 입금관리를 열 때 부른다', async () => {
    const routes = read('server/src/routes/trackB.routes.js');
    assert.match(routes, /router\.get\('\/payment\/prefund', authMiddleware, adminOrMasterMiddleware, async/);
    assert.doesNotMatch(routes, /router\.(post|put|patch|delete)\('\/payment\/prefund/, '미리 보낸 돈은 인트라넷에서만 쓴다');
    assert.match(html, /_pmGaugeRefresh\(\);[^\n]*\n\s*_pmPrefundRefresh\(\);/);
    assert.match(html, /<div id="pmPrefund">\$\{_pmPrefundHtml\(\)\}<\/div>/);
    const svcSrc = read('server/src/services/trackB.service.js');
    const body = svcSrc.slice(svcSrc.indexOf('async function intranetPaybackPrefund('), svcSrc.indexOf('// 계약 검색(링크 UI)'));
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

  await ta('§5 화면 — 오늘 보낼 돈 · 이미 보낸 돈 · 읽기 전용 안내(보내기는 대표님이 인트라넷에서)', async () => {
    const out = html1(OK);
    assert.match(out, /오늘 보낼 돈<\/div><div class="v ">2,780,000원/);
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
    assert.match(zero, /오늘 보낼 돈<\/div><div class="v ">0원/);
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

  // ── 화면 — 오늘 보낼 작업 목록 · 보낸 작업 · 맨 아래 두 줄(인트라넷 값을 받은 그대로 · 쓰기 버튼 없음) ──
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
    assert.doesNotMatch(out, /오늘 보낼 작업/);
    assert.match(out, /아직 미리 보내지 않은 작업 1개/);
    const out2 = html1({ ...OK, todayItems: null, proposals: null });
    assert.doesNotMatch(out2, /오늘 보낼 작업/);
    assert.match(out2, /아직 미리 보내지 않은 작업 1개/);
    assert.equal(call(OK, '_pmPrefundListHtml(STATE.pmPrefund)'), '', '옛 인트라넷은 아무것도 그리지 않는다');
  });
  await ta('§5 목록 (b) 오늘 2줄 + 확정 대기 1줄 + 내일 시작 1개 → 인트라넷 합계 · 각 줄 · 옛 문장은 안 나옴', async () => {
    const out = html1(LIST_ST);
    assert.match(out, /오늘 보낼 작업 2개 · 2,780,000원/, '머리 합계는 인트라넷 today.total');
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
  await ta('§5 목록 (f) todayItems 가 빈 목록 → 「오늘 보낼 돈이 없습니다」(null 과 구분)', async () => {
    const out = html1({ ...LIST_ST, todayItems: [], proposals: [], tomorrowItems: null });
    assert.match(out, /오늘 보낼 돈이 없습니다/);
    assert.match(out, /오늘 보낼 작업 0개/);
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

  await ta('§7 금지 UI — ↗ 아이콘·이니셜 아바타 없음 · 새 화면 코드에 쓰기 호출 없음', async () => {
    const all = prefundSrc + euroSrc + html1(OK);
    assert.doesNotMatch(all, /↗/);
    assert.doesNotMatch(all, /avatar|initial/i);
    assert.doesNotMatch(prefundSrc, /method\s*:\s*['"](POST|PUT|PATCH|DELETE)/, '미리 보낸 돈 화면은 보기 전용');
    assert.match(prefundSrc, /api\('\/api\/trackb\/payment\/prefund'\+\(force\?'\?force=1':''\)\)/);
  });

  console.log(`\n  ${pass} passed, ${fail} failed\n`);
  if (fail) process.exit(1);
})();
