/**
 * reviewerGateImportSearch.test.js — 「다른 공고 참여자 불러오기」의 공고 이름 타이핑 검색 회귀가드 (결정 519)
 * 실행: node tests/reviewerGateImportSearch.test.js
 *
 * 고정하는 것
 *  A. 서버(PGlite) — 검색은 최근 60개 밖의 오래된 공고도 찾는다 · 띄어쓰기·대소문자 무시 · 낱말은 모두 들어 있어야 ·
 *     %·_·\ 는 글자 그대로 · 자기 자신 제외 · 검색어가 없으면 종전과 같은 최근 60개
 *  B. 화면(실제 모듈을 vm 에서 실행) — 타이핑 중 창 전체를 다시 그리지 않는다(한글 조합이 끊긴다) · 글자를 고치면 고른 공고가 풀린다 ·
 *     늦게 온 옛 검색 결과는 버린다 · 한글 조합 중 Enter 는 고르지 않는다 · 검색을 모르는 옛 서버여도 이름이 맞는 것만 보인다 ·
 *     검색 실패를 「없음」으로 꾸미지 않는다 · 공고 이름은 이스케이프
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://fake:fake@127.0.0.1:1/fake';

let passed = 0;
async function t(name, fn) { await fn(); passed++; console.log('  ✓ ' + name); }
const plain = (x) => JSON.parse(JSON.stringify(x));

/* ── B 준비: 필요한 만큼만 흉내 낸 화면 ── */
const SRC = fs.readFileSync(path.join(__dirname, '../../frontend/js/campaign-reviewer-gate.js'), 'utf8');
function world(handler) {
  const els = {};
  const mk = (id) => (els[id] = els[id] || { id, style: {}, value: '', disabled: false, textContent: '', _h: '', writes: 0,
    get innerHTML() { return this._h; }, set innerHTML(v) { this._h = v; this.writes++; },
    addEventListener() {}, appendChild() {}, setAttribute() {}, removeAttribute() {}, focus() {}, select() {}, querySelector() { return null; }, querySelectorAll() { return []; } });
  ['rgModal', 'rgModalCss', 'rgTitle', 'rgBody', 'rgSrcQ', 'rgSrcList', 'rgSrcBtn'].forEach(mk);
  const timers = [];
  const calls = [];
  const ctx = {
    document: { getElementById: (id) => els[id] || null, createElement: () => mk('x'), head: mk('head'), body: mk('body'), get activeElement() { return els.rgSrcQ; } },
    sessionStorage: { getItem: () => '' }, localStorage: { getItem: () => '' },
    setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout: (n) => { if (n) timers[n - 1] = null; },
    alert() {}, confirm: () => true, console, encodeURIComponent, URLSearchParams,
    fetch: (url) => { calls.push(url); return Promise.resolve(handler(url)).then((b) => ({ status: 200, json: async () => b })); },
  };
  ctx.window = ctx;
  vm.createContext(ctx); vm.runInContext(SRC, ctx);
  const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  return {
    els, calls, G: ctx.ReviewerGate, flush,
    type: (v) => { els.rgSrcQ.value = v; ctx.ReviewerGate._srcInput(v); },
    tick: async () => { const run = timers.splice(0); run.forEach((f) => f && f()); await flush(); },
    async start() { await ctx.ReviewerGate.open('NEW', '새 공고'); await ctx.ReviewerGate._srcToggle(); await flush(); },
  };
}
const RECENT = [
  { id: 'c1', title: '쿠 실 바디워시 1개, 1L', joined: 4 },
  { id: 'c2', title: '스키 장갑', joined: 5 },
  { id: 'c3', title: '<img src=x onerror=alert(1)> 장갑', joined: 1 },
];
const OLD = { id: 'c99', title: '작년 스키 고글', joined: 7 };
const qOf = (url) => new URL('http://x' + url).searchParams.get('q');
const base = (search) => (url) => {
  if (/import-sources/.test(url)) return qOf(url) ? search(qOf(url), url) : { ok: true, items: RECENT, limit: 60 };
  if (/\/import\//.test(url)) return { ok: true, total: 0, items: [], counts: {} };
  return { ok: true, blocks: [], allows: [], counts: {}, history: [], globalBlacklist: [] };
};

(async () => {
  console.log('\n[A] 서버 검색 (PGlite)');
  const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE recruit_campaigns (id text primary key, title text, status text, created_at timestamptz, linked_sheet_id text, linked_tab_name text);
    CREATE TABLE campaign_applications (campaign_id text, phone8 text, applicant_name text, status text, expires_at timestamptz, owner_phone8 text, owner_reviewer_id uuid);
    CREATE TABLE order_submissions (sheet_id text, tab_name text, phone text, orderer text, deleted_at timestamptz, owner_reviewer_id uuid);
    INSERT INTO recruit_campaigns SELECT 'n'||g, '새 공고 '||g, 'active', NOW() - g * INTERVAL '1 hour' FROM generate_series(1,80) g;
    INSERT INTO recruit_campaigns VALUES
      ('old', '작년 스키 고글 Pro', 'closed', NOW() - INTERVAL '400 days'),
      ('pct', '할인 50% 세트', 'closed', NOW() - INTERVAL '401 days'),
      ('self', '스키 고글 새 공고', 'draft', NOW()),
      ('nul', NULL, 'draft', NOW() - INTERVAL '402 days');
    INSERT INTO campaign_applications VALUES ('old','11112222','가','submitted',NULL), ('old','33334444','나','cancelled',NULL);`);
  const svc = require('../src/services/reviewerGate.service');
  const find = async (q) => (await svc.listImportSources('self', db, q)).map((c) => c.id);
  await t('검색어가 없으면 종전과 같다 — 최근 60개(오래된 공고는 없다)', async () => {
    const r = await find('');
    assert.strictEqual(r.length, 60); assert.strictEqual(r[0], 'n1'); assert.ok(!r.includes('old'));
    assert.deepStrictEqual(await find(undefined), r); assert.deepStrictEqual(await find('   '), r);
  });
  await t('최근 60개 밖의 오래된 공고도 찾고 · 참여 인원이 맞고 · 자기 자신은 없다', async () => {
    const r = await svc.listImportSources('self', db, '스키');
    assert.deepStrictEqual(r.map((c) => [c.id, c.joined]), [['old', 1]]);
  });
  await t('띄어쓰기·대소문자 무시 · 여러 낱말은 순서와 상관없이 모두 들어 있어야', async () => {
    for (const q of ['스키고글', '고글 작년', 'pro', ' PRO  스키 ']) assert.deepStrictEqual(await find(q), ['old'], q);
    assert.deepStrictEqual(await find('스키 장갑'), []);
  });
  await t('%·_·\\ 는 글자 그대로(전부 걸리지 않는다)', async () => {
    assert.deepStrictEqual(await find('50%'), ['pct']); assert.deepStrictEqual(await find('%'), ['pct']);
    assert.deepStrictEqual(await find('_'), []); assert.deepStrictEqual(await find('\\'), []);
  });
  await t('라우트가 검색어를 넘기고 목록 한도를 알려 준다', async () => {
    const real = svc.listImportSources; const seen = [];
    svc.listImportSources = async (id, d, q) => { seen.push([id, q]); return []; };
    try {
      const layer = require('../src/routes/trackB.routes').stack.find((l) => l.route && l.route.path === '/campaigns/:id/reviewer-gate/import-sources');
      const h = layer.route.stack[layer.route.stack.length - 1].handle;
      let body = null;
      await h({ params: { id: 'self' }, query: { q: '스키' } }, { json: (b) => { body = b; } }, (e) => { throw e; });
      assert.deepStrictEqual(seen, [['self', '스키']]); assert.deepStrictEqual(body, { ok: true, items: [], limit: 60 });
    } finally { svc.listImportSources = real; }
  });
  await db.close();

  console.log('\n[B] 화면');
  await t('타이핑하면 목록만 바뀐다 — 창 전체(#rgBody)는 다시 그리지 않는다(한글 조합 보존)', async () => {
    const w = world(base(() => ({ ok: true, items: [], limit: 60 }))); await w.start();
    const before = w.els.rgBody.writes;
    w.type('바디');
    assert.ok(/쿠 실 바디워시/.test(w.els.rgSrcList.innerHTML) && !/스키 장갑/.test(w.els.rgSrcList.innerHTML));
    await w.tick();
    assert.strictEqual(w.els.rgBody.writes, before);
  });
  await t('빠르게 여러 글자를 쳐도 서버에는 마지막 검색어만 묻고, 오래된 공고가 목록에 들어온다', async () => {
    const w = world(base((q) => ({ ok: true, items: q === '스키 고글' ? [OLD] : [], limit: 60 }))); await w.start();
    w.type('스'); w.type('스키'); w.type('스키 고글'); await w.tick();
    assert.deepStrictEqual(w.calls.map((u) => (/import-sources\?/.test(u) ? qOf(u) : null)).filter(Boolean), ['스키 고글']);
    assert.ok(/작년 스키 고글 · 참여 7명/.test(w.els.rgSrcList.innerHTML));
  });
  await t('고르면 그 공고의 참여자를 부르고 · 글자를 고치면 고른 것이 풀려 버튼이 잠긴다', async () => {
    const w = world(base(() => ({ ok: true, items: [OLD], limit: 60 }))); await w.start();
    w.type('고글'); await w.tick(); w.G._srcPick(0);
    assert.ok(/value="작년 스키 고글"/.test(w.els.rgBody.innerHTML), '고른 공고 이름이 칸에 보인다');
    await w.G._srcLoad();
    assert.ok(w.calls.some((u) => /\/reviewer-gate\/import\/c99$/.test(u)));
    w.type('작년 스키 고'); assert.strictEqual(w.els.rgSrcBtn.disabled, true);
    const n = w.calls.length; await w.G._srcLoad();
    assert.strictEqual(w.calls.length, n, '고른 공고가 없으면 부르지 않는다');
  });
  await t('고른 뒤 칸을 다시 누르면(포커스·클릭 모두) 이름 전체를 잡는다 — 새 글자가 뒤에 붙지 않게(사파리)', async () => {
    const w = world(base(() => ({ ok: true, items: [OLD], limit: 60 }))); await w.start();
    let n = 0; w.els.rgSrcQ.select = () => { n++; };
    w.type('고글'); await w.tick(); w.G._srcShow(true); assert.strictEqual(n, 0, '입력 중인 글자는 건드리지 않는다');
    w.G._srcPick(0); w.G._srcShow(true); w.G._srcShow(true); const now = n; await w.tick();
    assert.ok(now >= 1 && n > now, '클릭 처리가 끝난 뒤에도 한 번 더 잡는다');
    assert.ok(/onfocus="ReviewerGate\._srcShow\(true\)" onclick="ReviewerGate\._srcShow\(true\)"/.test(w.els.rgBody.innerHTML));
  });
  await t('늦게 온 옛 검색 결과는 버린다', async () => {
    let slow; const w = world(base((q) => (q === '스키' ? new Promise((r) => { slow = r; }) : { ok: true, items: [OLD], limit: 60 }))); await w.start();
    w.type('스키'); await w.tick(); w.type('고글'); await w.tick();
    slow({ ok: true, items: [{ id: 'zz', title: '스키 고글 옛 응답', joined: 0 }] }); await w.flush();
    assert.ok(!/옛 응답/.test(w.els.rgSrcList.innerHTML) && /작년 스키 고글/.test(w.els.rgSrcList.innerHTML));
  });
  await t('한글 조합 중 Enter 는 고르지 않고 · 조합이 끝난 Enter 는 맨 위를 고른다', async () => {
    const w = world(base(() => ({ ok: true, items: [RECENT[1]], limit: 60 }))); await w.start();
    w.type('스키'); await w.tick();
    const ev = (o) => Object.assign({ key: 'Enter', preventDefault() {}, stopPropagation() {} }, o);
    const n = w.els.rgBody.writes;
    w.G._srcKey(ev({ isComposing: true })); w.G._srcKey(ev({ keyCode: 229 }));
    assert.strictEqual(w.els.rgBody.writes, n);
    w.G._srcKey(ev({})); assert.ok(/value="스키 장갑"/.test(w.els.rgBody.innerHTML));
  });
  await t('최근 목록에 없던 오래된 공고가 늦게 도착해도 Enter 로 바로 고른다 · 결과가 없으면 Enter 는 아무 일도 하지 않는다', async () => {
    const w = world(base((q) => ({ ok: true, items: q === '고글' ? [OLD] : [], limit: 60 }))); await w.start();
    const enter = () => w.G._srcKey({ key: 'Enter', preventDefault() {}, stopPropagation() {} });
    w.type('없는이름'); await w.tick(); const n = w.els.rgBody.writes; enter(); assert.strictEqual(w.els.rgBody.writes, n);
    w.type('고글'); assert.ok(!/role="option"/.test(w.els.rgSrcList.innerHTML), '서버 답이 오기 전에는 맞는 공고가 없다');
    await w.tick(); assert.ok(/rg-src-item on/.test(w.els.rgSrcList.innerHTML), '도착한 맨 위 공고를 짚는다');
    enter(); assert.ok(/value="작년 스키 고글"/.test(w.els.rgBody.innerHTML));
  });
  await t('검색을 모르는 옛 서버(최근 목록을 그대로 줌)여도 이름이 맞는 것만 보인다', async () => {
    const w = world(base(() => ({ ok: true, items: RECENT }))); await w.start();
    w.type('쿠실'); await w.tick();
    assert.strictEqual((w.els.rgSrcList.innerHTML.match(/role="option"/g) || []).length, 1);
  });
  await t('검색 실패를 「없음」으로 꾸미지 않는다', async () => {
    const w = world(base(() => ({ ok: false, error: '조회 실패' }))); await w.start();
    w.type('고글'); await w.tick();
    assert.ok(/검색하지 못했습니다/.test(w.els.rgSrcList.innerHTML) && !/검색된 공고가 없습니다/.test(w.els.rgSrcList.innerHTML));
  });
  await t('공고 이름은 이스케이프 · onclick 에는 순번만', async () => {
    const w = world(base(() => ({ ok: true, items: RECENT, limit: 60 }))); await w.start();
    w.type('장갑'); await w.tick();
    const h = w.els.rgSrcList.innerHTML;
    assert.ok(!/<img/.test(h) && /&lt;img/.test(h));
    assert.deepStrictEqual(plain(h.match(/_srcPick\([^)]*\)/g)), ['_srcPick(0)', '_srcPick(1)']);
  });
  console.log(`\nreviewerGateImportSearch: ${passed}개 통과`);
})().catch((e) => { console.error(e); process.exit(1); });
