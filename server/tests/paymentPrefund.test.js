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
    vm.runInContext(grab('function _pmDownloadConfirmText(label, picked){', '// 「…으로/…로」'), c);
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
