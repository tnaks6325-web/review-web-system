/**
 * 회귀가드 — 입금관리 맨 위 상품구입비 게이지 (결정 296)
 *
 * 고정하는 것:
 *   §1 서버는 인트라넷 GET /api/review-paybacks/gauge 를 서버간 키(X-Api-Key)로 부르고, 숫자만 옮겨 담는다(다시 계산하지 않는다)
 *   §2 인트라넷이 막거나(403)·죽거나·모양이 다르면 0 으로 꾸미지 않고 ok:false
 *   §3 1분 안에는 다시 부르지 않는다 · force 면 다시 부른다
 *   §4 화면 — 상품구입비 총액 − 리뷰웹으로 돌려준 상품값 − 기록 없이 나간 돈 = 남은 상품구입비, 막대·비율, 실제 내역이 없으면 「기록 없이 나간 돈」 칸 없음
 *   §5 라우트 — 입금관리와 같은 권한(admin/master) · 화면이 입금관리를 열 때 부른다
 *
 * 실행: node tests/paymentPaybackGauge.test.js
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

const G = { contract_total: 301456420, contract_count: 91, paid_product: 208131750, outside: 32931516, rest: 60393154, unlinked_paid_product: 75406108, through: '2026-10-26' };

// 2026-10-28 — 인트라넷이 하나은행 장부를 붙인 뒤의 은행별 칸
const GH = { outside: 34547916, rest: 58776238, outside_kbank: 32931516, outside_hana: 1616400, hana_from: '2026-10-01', hana_through: '2026-10-23' };

// 기준점 전/후 칸(인트라넷 baseline_date) — 옛 인트라넷은 전부 없다 → null
const NB = { baseline_date: null, outside_kbank_before: null, outside_kbank_after: null, outside_hana_before: null, outside_hana_after: null, kbank_covered_to: null, hana_covered_to: null };
const GB = { baseline_date: '2026-11-30', outside_kbank_before: 30000000, outside_kbank_after: 2931516, outside_hana_before: 1000000, outside_hana_after: 616400, kbank_covered_to: '2026-12-05', hana_covered_to: '2026-12-03' };

function freshSvc() {
  const p = require.resolve('../src/services/trackB.service');
  delete require.cache[p];
  return require(p);
}

(async () => {
  console.log('\n▶ paymentPaybackGauge 회귀가드\n');
  const realFetch = global.fetch;

  await ta('§1 인트라넷 게이지를 서버간 키로 받아 숫자만 옮겨 담는다', async () => {
    process.env.INTRANET_API_KEY = 'k-test'; process.env.INTRANET_API_BASE = 'https://intra.test';
    const calls = [];
    global.fetch = async (url, opts) => { calls.push({ url, opts }); return { ok: true, status: 200, json: async () => ({ ok: true, gauge: { ...G, extra: 'x' } }) }; };
    const svc = freshSvc();
    const r = await svc.intranetPaybackGauge({ force: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://intra.test/api/review-paybacks/gauge');
    assert.equal(calls[0].opts.headers['X-Api-Key'], 'k-test', '키는 헤더로만');
    assert.ok(!/k-test/.test(calls[0].url), '주소에 키를 싣지 않는다');
    assert.equal(r.ok, true);
    assert.deepEqual(r.gauge, { ...G, outside_kbank: null, outside_hana: null, hana_from: null, hana_through: null, ...NB }, '모르는 칸은 버리고 숫자는 그대로(옛 인트라넷 = 은행별 칸 null)');
    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, gauge: { ...G, ...GH } }) });
    assert.deepEqual((await freshSvc().intranetPaybackGauge({ force: true })).gauge, { ...G, ...GH, ...NB }, '은행별 칸도 그대로 옮긴다');
  });

  await ta('§1b 기준점 전/후 칸 — 옮겨 담음 · 없으면 null · 이상한 값은 null', async () => {
    process.env.INTRANET_API_KEY = 'k-test'; process.env.INTRANET_API_BASE = 'https://intra.test';
    const get = async extra => {
      global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, gauge: { ...G, ...GH, ...extra } }) });
      return (await freshSvc().intranetPaybackGauge({ force: true })).gauge;
    };
    const pick = g => ({ baseline_date: g.baseline_date, outside_kbank_before: g.outside_kbank_before, outside_kbank_after: g.outside_kbank_after, outside_hana_before: g.outside_hana_before, outside_hana_after: g.outside_hana_after, kbank_covered_to: g.kbank_covered_to, hana_covered_to: g.hana_covered_to });
    assert.deepEqual(pick(await get(GB)), GB, '새 키 7개를 그대로 옮긴다');
    assert.deepEqual(pick(await get({})), NB, '구버전 인트라넷(키 없음) → 전부 null');
    assert.deepEqual(pick(await get({ baseline_date: '2026-11-30T00:00:00Z', outside_kbank_before: '100', outside_kbank_after: NaN, outside_hana_before: Infinity, outside_hana_after: null, kbank_covered_to: '2026-12-05T00:00:00Z', hana_covered_to: 20261203 })), NB, '이상한 값 → null');
    assert.deepEqual(pick(await get({ baseline_date: '2026/11/30', kbank_covered_to: '2026/12/05', hana_covered_to: '' })), NB, '날짜 모양 아님 → null');
    assert.deepEqual(pick(await get({ baseline_date: 20261130, outside_hana_after: {}, kbank_covered_to: {}, hana_covered_to: ['2026-12-03'] })), NB, '문자열이 아닌 날짜 · 객체 → null');
    assert.equal((await get({ ...GB, outside_kbank_before: 0 })).outside_kbank_before, 0, '0 은 0 으로 둔다(모름이 아님)');
  });

  await ta('§2 막힘·오류·모양 다름은 ok:false (0 으로 꾸미지 않음)', async () => {
    const svc = freshSvc();
    global.fetch = async () => ({ ok: false, status: 403, json: async () => ({}) });
    assert.deepEqual(await svc.intranetPaybackGauge({ force: true }), { ok: false, error: 'intranet_denied' });
    global.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
    assert.deepEqual(await svc.intranetPaybackGauge({ force: true }), { ok: false, error: 'intranet_error' });
    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });
    assert.deepEqual(await svc.intranetPaybackGauge({ force: true }), { ok: false, error: 'intranet_error' });
    global.fetch = async () => { throw new Error('down'); };
    assert.deepEqual(await svc.intranetPaybackGauge({ force: true }), { ok: false, error: 'intranet_unreachable' });
  });

  await ta('§3 1분 안에는 다시 부르지 않고, force 면 다시 부른다', async () => {
    const svc = freshSvc();
    let n = 0;
    global.fetch = async () => { n++; return { ok: true, status: 200, json: async () => ({ ok: true, gauge: G }) }; };
    await svc.intranetPaybackGauge(); await svc.intranetPaybackGauge();
    assert.equal(n, 1);
    await svc.intranetPaybackGauge({ force: true });
    assert.equal(n, 2);
  });
  global.fetch = realFetch;

  const html = read('frontend/workdesk.html');
  const grab = (start, end) => { const i = html.indexOf(start); const j = html.indexOf(end, i); assert.ok(i >= 0 && j > i, start); return html.slice(i, j); };
  const src = grab('function _pmGaugeHtml(){', 'function _pmBankPaint(){');
  const run = state => {
    const ctx = { STATE: { pmGauge: state }, esc: s => String(s == null ? '' : s), _pmNum: n => (Number(n) || 0).toLocaleString('en-US') };
    vm.createContext(ctx);
    vm.runInContext(src + '\nthis.out = _pmGaugeHtml();', ctx);
    return ctx.out;
  };

  await ta('§4 화면 — 총액 − 돌려준 상품값 − 기록 없이 나간 돈 = 남은 상품구입비 · 막대 · 비율', async () => {
    const out = run({ ok: true, gauge: G });
    assert.match(out, /상품구입비 총액<\/div><div class="v ">301,456,420원/);
    assert.match(out, /계약 91건/);
    assert.match(out, /리뷰웹으로 돌려준 상품값<\/div><div class="v ">208,131,750원/);
    assert.match(out, /기록 없이 나간 돈<\/div><div class="v red">32,931,516원/);
    assert.match(out, /남은 상품구입비<\/div><div class="v ">60,393,154원/);
    assert.match(out, /계약에 잇지 않은 작업에 돌려준 상품값 75,406,108원/);
    assert.match(out, /2026-10-26까지 케이뱅크 실제 내역/);
    assert.equal((out.match(/<div style="background:/g) || []).length, 3, '막대 세 칸');
    assert.match(out, />69%</, '208,131,750 / 301,456,420');
    // 실제 내역이 없으면 「기록 없이 나간 돈」 칸 없음 · 더 나가면 음수 + 경고
    const over = run({ ok: true, gauge: { ...G, outside: null, paid_product: 130, contract_total: 100, rest: -30, unlinked_paid_product: 0 } });
    assert.doesNotMatch(over, /기록 없이 나간 돈<\/div>/);
    assert.match(over, /남은 상품구입비<\/div><div class="v warn">−30원/);
    assert.match(over, /30원 더 나갔습니다/);
    // 하나은행이 있으면 합치지 않고 은행별 두 칸 · 막대 네 칸 · 남은 상품구입비는 둘 다 뺀 값(사용자 요청 2026-10-28)
    const split = run({ ok: true, gauge: { ...G, ...GH } });
    assert.match(split, /기록 없이 나간 돈 · 케이뱅크<\/div><div class="v red">32,931,516원/);
    assert.match(split, /기록 없이 나간 돈 · 하나은행<\/div><div class="v red">1,616,400원/);
    assert.doesNotMatch(split, /34,547,916원/, '합친 금액은 보이지 않는다');
    assert.match(split, /남은 상품구입비<\/div><div class="v ">58,776,238원/);
    assert.equal((split.match(/<div style="background:/g) || []).length, 4, '막대 네 칸');
    assert.match(split, /케이뱅크 2026-10-26까지 · 하나은행 2026-10-01~2026-10-23 실제 내역/);
    assert.match(run(null), /받는 중/);
    assert.match(run({ error: 'intranet_denied' }), /받지 못했습니다 — 인트라넷 연결 설정/);
    assert.equal(run({ ok: true, gauge: { ...G, contract_total: 0 } }), '');
  });

  await ta('§4b 화면 — 기준점 이전(회색)·이후(빨강/없음/확인 전) 칸 · 남은 상품구입비는 그대로', async () => {
    const BASE = { ...G, ...GH, baseline_date: '2026-12-04', outside_kbank_before: 30000000, outside_hana_before: 1000000, outside_kbank_after: 0, outside_hana_after: 0, kbank_covered_to: '2026-12-05', hana_covered_to: '2026-12-05' };
    const RESTV = /남은 상품구입비<\/div><div class="v ">58,776,238원/;
    // 1) 받기 끝남 + 이후 0원 → 이전 칸(past) + 이후 0원 + 「12/5부터 없음」, 옛 케이뱅크 칸 없음
    const a = run({ ok: true, gauge: BASE });
    assert.match(a, /기준점 이전 · 기록 없이 나간 돈<\/div><div class="v past">31,000,000원/, '이전 = kbank_before + hana_before');
    assert.match(a, /기준점 이후 · 기록 없이 나간 돈<\/div><div class="v ">0원/);
    assert.match(a, /12\/5부터 없음/);
    assert.doesNotMatch(a, /기록 없이 나간 돈 · 케이뱅크</, '옛 칸 없음');
    assert.doesNotMatch(a, /기록 없이 나간 돈 · 하나은행</);
    assert.doesNotMatch(a, /확인 전/);
    assert.match(a, RESTV, '남은 상품구입비 그대로');
    // 2) 이후 > 0 → 빨강 + 금액
    const b = run({ ok: true, gauge: { ...BASE, outside_kbank_after: 2931516, outside_hana_after: 616400 } });
    assert.match(b, /기준점 이후 · 기록 없이 나간 돈<\/div><div class="v red">3,547,916원/);
    assert.match(b, /12\/5부터 · 케이뱅크 2,931,516원 · 하나은행 616,400원/);
    assert.match(b, /기준점 이전 · 기록 없이 나간 돈<\/div><div class="v past">31,000,000원/);
    assert.match(b, RESTV);
    // 3) 하나은행을 기준일 이후까지 못 받음 → 「확인 전」 + 「하나은행」, 범례에 이후 항목 없음
    const c = run({ ok: true, gauge: { ...BASE, hana_covered_to: '2026-12-03' } });
    assert.match(c, /기준점 이후 · 기록 없이 나간 돈<\/div><div class="v past">확인 전/);
    assert.match(c, /12\/5 뒤 하나은행 내역을 아직 받지 않았습니다/);
    assert.doesNotMatch(c, /케이뱅크 내역을 아직/);
    assert.doesNotMatch(c, /부터 기록 없이 나간 돈\(기준점 이후\)/);
    assert.match(c, RESTV);
    // 3b) 받은 마지막 날 키가 둘 다 없으면(옛 인트라넷) 거래 있는 마지막 날로 판정 — 기준일 이전이면 확인 전
    const d = run({ ok: true, gauge: { ...BASE, kbank_covered_to: null, hana_covered_to: null, through: '2026-12-03', hana_through: '2026-12-03' } });
    assert.match(d, /기준점 이후 · 기록 없이 나간 돈<\/div><div class="v past">확인 전/);
    assert.match(d, /12\/5 뒤 케이뱅크 · 하나은행 내역을 아직 받지 않았습니다/);
    assert.doesNotMatch(d, /부터 기록 없이 나간 돈\(기준점 이후\)/);
    assert.match(d, RESTV);
    // 3c) 거래 없는 날이라 거래 마지막 날은 기준일 이전이어도 받은 마지막 날이 이후면 확인 전이 아님
    const e = run({ ok: true, gauge: { ...BASE, through: '2026-12-03', hana_through: '2026-12-03' } });
    assert.doesNotMatch(e, /확인 전/);
    assert.match(e, /12\/5부터 없음/);
  });

  await ta('§5 라우트 권한 = 입금관리와 같음 · 입금관리를 열 때 부른다 · 맨 위 자리', async () => {
    const routes = read('server/src/routes/trackB.routes.js');
    assert.match(routes, /router\.get\('\/payment\/payback-gauge', authMiddleware, adminOrMasterMiddleware, async/);
    // 결정 509 — 게이지는 입금관리를 열 때 집계와 같은 순간에 먼저 출발한다(_pmEarlyStart). 그림 뒤 줄은 「먼저 출발했으면 건너뛴다」 가드가 붙었을 뿐 — 기다리지 않고(await 없음) 뒤에서 채우는 것은 그대로
    assert.match(html, /_pmBankRefresh\(false\);[^\n]*\n\s*(?:if\(!early\.gauge\) )?_pmGaugeRefresh\(\);/);
    assert.doesNotMatch(html, /await _pmGaugeRefresh\(\);/, '게이지는 입금대상 표를 기다리게 하지 않는다');
    assert.match(html, /function _pmEarlyStart\(\)\{[^]*?_pmGaugeRefresh\(false,epoch\)/, '열 때 집계와 같은 순간에 같은 요청을 먼저 출발(수·주소 불변)');
    assert.match(html, /\$\{_pmTabsHtml\(\)\}\s*<div id="pmGauge">\$\{_pmGaugeHtml\(\)\}<\/div>\s*(?:<div id="pmPrefund">\$\{_pmPrefundHtml\(\)\}<\/div>\s*)?\$\{_pmFilterBar\(allItems\)\}/);   // 결정 452 — 게이지 바로 아래 미리 보낸 돈 칸이 끼어도 게이지는 맨 위
  });

  console.log(`\n  ${pass} passed, ${fail} failed\n`);
  if (fail) process.exit(1);
})();
