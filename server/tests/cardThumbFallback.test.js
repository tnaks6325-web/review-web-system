/**
 * cardThumbFallback.test.js — 결정 443 회귀가드 (모집공고 카드 사진을 못 불러올 때 · 사진 없는 카드)
 *
 * 리뷰어 카드(홈 카드 보기·행 보기·공유 목록·공고 상세 맨 위) 한 곳(campaign-cards.js thumbInner)이 정한다:
 *   · 사진 주소가 있는데 못 불러오면 → 회색 칸 + 쇼핑백 선 그림 + 「사진을 불러오지」/「못했어요」 두 줄
 *   · 사진 주소가 아예 없으면(옛 🛍️ 이모지 자리) → 같은 회색 칸 + 같은 그림, 글자 없음
 *   · 카운트다운 덮개가 있는 카드 → 글자는 숨기고 카운트다운이 그대로 읽힌다
 *   · 결정 354 사다리를 해치지 않는다: <img> 는 지우지 않고(클래스만 켠다), 사다리가 끝까지 실패했을 때만 켜고(중간 실패에 깜빡임 0),
 *     나중에 사진이 뜨면(onload — swapIn 포함) 꺼진다. 쇼핑몰 주소는 재시도를 새로 만들지 않는다.
 *
 * VM 검사(이름이 `VM ` 으로 시작)는 항상 돈다. 브라우저 검사는 Playwright(크롬·웹킷) 가 있을 때만 — 없으면 skip 으로 드러낸다.
 * 실행: cd server && PLAYWRIGHT_MODULE=<경로> node --test tests/cardThumbFallback.test.js
 */
'use strict';
const nodeTest = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');

const FRONT = path.resolve(__dirname, '..', '..', 'frontend');
const rd = (f) => fs.readFileSync(path.join(FRONT, f), 'utf8');
const CARDS = rd('js/campaign-cards.js');

let pw = null;
try { pw = require(process.env.PLAYWRIGHT_MODULE || 'playwright'); } catch (e) { if (process.env.PLAYWRIGHT_MODULE) throw e; }
const test = (name, fn) => nodeTest(name, { skip: !pw && !name.startsWith('VM ') ? 'Playwright unavailable; set PLAYWRIGHT_MODULE' : false }, fn);

const SVG_PATHS = ['M11 17h26l-1.8 20.6A3 3 0 0 1 32.2 40H15.8a3 3 0 0 1-3-2.4L11 17z', 'M18 22v-6a6 6 0 0 1 12 0v6'];

/* ── VM: 진짜 campaign-cards.js 를 올려 cardHtml 을 실제로 돌린다 ── */
function loadCards() {
  const el = () => ({ style: {}, classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
    appendChild() {}, setAttribute() {}, removeAttribute() {}, addEventListener() {},
    getBoundingClientRect: () => ({}), querySelector: () => null, querySelectorAll: () => [],
    insertAdjacentHTML() {}, remove() {}, contains: () => true, innerHTML: '', textContent: '' });
  const win = { location: { hostname: 'x' }, addEventListener() {},
    sessionStorage: { getItem: () => null }, localStorage: { getItem: () => null }, confirm: () => true };
  const doc = { head: el(), body: el(), createElement: () => el(), getElementById: () => null,
    querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
  const sb = { window: win, document: doc, console: { log() {}, warn() {}, error() {} }, setTimeout,
    fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }), API_BASE_URL: '' };
  sb.globalThis = sb; win.document = doc;
  vm.createContext(sb);
  vm.runInContext(CARDS, sb, { filename: 'campaign-cards.js' });
  const CC = sb.window.CampCards;
  CC.setServerNow('2026-11-30T02:00:00.000Z');
  return CC;
}
const H = 3600e3, T0 = Date.parse('2026-11-30T02:00:00.000Z');
const at = (h) => new Date(T0 + h * H).toISOString();
const BASE = { participation_mode: true, status: 'active', dailyQuota: 20, todayCount: 8, opensAt: at(-3), closesAt: at(5),
  review_fee: 3000, channel: '네이버', delivery_type: '실배송', thumbnail_url: 'https://shop.example/a.jpg' };
const card = (o) => ({ ...BASE, id: 'c1', title: '열린 공고', state: 'open', cutoffAt: at(3), ...o });
const thumbOf = (h) => { const m = /<div class="pthumb[^"]*">[\s\S]*?<div class="pbody">/.exec(h); assert.ok(m, 'pthumb 없음'); return m[0]; };

/* ═══ VM — 마크업 ═══════════════════════════════════════════════ */
test('VM F1 쇼핑몰 주소 카드 — <img> 는 그대로 + 숨은 대체 칸(쇼핑백 그림 + 「사진을 불러오지」 줄바꿈 「못했어요」) + 실패/성공 표지', () => {
  const t = thumbOf(loadCards().cardHtml(card({ thumbnail_url: 'https://shop.example/a.jpg' })));
  const img = /<img class="pt-img"[^>]*>/.exec(t);
  assert.ok(img, '<img> 가 없다(지우면 결정 354 swapIn 이 되살릴 사진이 없어진다)');
  assert.match(img[0], /src="https:\/\/shop\.example\/a\.jpg"/);
  assert.match(img[0], /onerror="CampCards\._thumbMiss\(this\)"/, '실패 표지');
  assert.match(img[0], /onload="CampCards\._thumbOk\(this\)"/, '성공(되살아남) 표지');
  assert.match(img[0], /alt=""/); assert.match(img[0], /loading="lazy"/);
  const fb = /<div class="pt-fb">([\s\S]*?)<\/div>/.exec(t);
  assert.ok(fb, '대체 칸 없음');
  assert.match(fb[1], /<span class="fb-t">사진을 불러오지<br>못했어요<\/span>/, '글자는 정확히 두 줄 — 「불러오지」 뒤에서 줄바꿈');
  for (const d of SVG_PATHS) assert.ok(fb[1].includes(d), '시안의 쇼핑백 선 그림 경로: ' + d);
  assert.match(fb[1], /<svg class="fb-ico" viewBox="0 0 48 48" width="40" height="40" fill="none" stroke="#9AA2AF" stroke-width="2\.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">/);
  assert.ok(!/class="pthumb[^"]*pt-miss/.test(t), '처음엔 대체 칸이 꺼져 있다(사진이 뜰 수 있다)');
});

test('VM F2 우리 통로 주소 — 사다리가 끝까지 실패했을 때만 부르는 자리(guideAttrs 세 번째 인자)에 _thumbMiss', () => {
  // DriveThumb 없는 화면(모듈 없음)은 종전 src 한 개 + 같은 onerror
  const CC = loadCards();
  const t = thumbOf(CC.cardHtml(card({ thumbnail_url: 'https://x.up.railway.app/api/order/guide-image/abcdefghij1234567890ABCDE' })));
  assert.match(/<img class="pt-img"[^>]*>/.exec(t)[0], /onerror="CampCards\._thumbMiss\(this\)"/);
  // 소스 규약: DriveThumb 가 있으면 guideAttrs(u,400,'CampCards._thumbMiss(this)') — 중간 실패(guideFall)는 부르지 않는다
  assert.match(CARDS, /function _ptImgAttrs\(u\) \{\s*const miss = 'CampCards\._thumbMiss\(this\)';[\s\S]{0,400}DriveThumb\.guideAttrs\(u, 400, miss\)/);
});

test('VM F3 사진 주소가 없는 카드 — 🛍️ 이모지 대신 같은 회색 칸 + 같은 쇼핑백 그림 + 「사진 없는 공고」(사용자 확정 2026-11-30)', () => {
  const t = thumbOf(loadCards().cardHtml(card({ thumbnail_url: '' })));
  assert.ok(!t.includes('🛍'), '이모지가 남았다');
  const ph = /<div class="pt-ph[^"]*">([\s\S]*?)<\/div>/.exec(t);
  assert.ok(ph, '.pt-ph 칸이 있어야 한다(옛 가드·is-dim 필터 호환)');
  for (const d of SVG_PATHS) assert.ok(ph[1].includes(d));
  assert.strictEqual(ph[1].replace(/<svg[\s\S]*?<\/svg>/, '').replace(/<[^>]+>/g, '').trim(), '사진 없는 공고', '글자는 정확히 「사진 없는 공고」');
  assert.ok(/<span class="fb-t">사진 없는 공고<\/span>/.test(ph[1]), '실패 칸과 같은 글자 모양(.fb-t)');
  assert.ok(!/불러오지|못했어요/.test(t), '실패 문구와 섞이지 않는다');
  assert.ok(!/<img /.test(t), '사진 없음 = <img> 없음');
});

test('VM F4 카운트다운 덮개가 있는 카드 — .pthumb 에 pt-hasovl (덮개가 없으면 없다)', () => {
  const CC = loadCards();
  const pre = thumbOf(CC.cardHtml(card({ state: 'preopen', opensAt: at(2) })));
  assert.match(pre, /<div class="pthumb[^"]*\bpt-hasovl\b[^"]*">/);
  assert.match(pre, /pt-ovl/);
  const open = thumbOf(CC.cardHtml(card({ thumbnail_url: 'https://shop.example/b.jpg', state: 'open', cutoffAt: at(30), closesAt: at(40) })));
  assert.ok(!/pt-hasovl/.test(/<div class="pthumb[^"]*">/.exec(open)[0]) || /pt-ovl/.test(open), '덮개 없는 카드엔 표지 0');
});

test('VM F5 _thumbMiss/_thumbOk — 클래스만 켜고 끈다(<img> 를 건드리지 않음) · 실패 주소는 이 페이지에서 기억(다시 그릴 때 처음부터 켜 둠) · 성공하면 잊음', () => {
  const CC = loadCards();
  assert.equal(typeof CC._thumbMiss, 'function'); assert.equal(typeof CC._thumbOk, 'function');
  const cl = new Set();
  const th = { classList: { add: (c) => cl.add(c), remove: (c) => cl.delete(c), contains: (c) => cl.has(c) } };
  const attrs = { src: 'https://shop.example/dead.jpg', 'data-pt-u': 'https://shop.example/dead.jpg' };
  const img = { getAttribute: (k) => attrs[k] == null ? null : attrs[k], closest: (s) => (s === '.pthumb' ? th : null), parentNode: th };
  const url = 'https://shop.example/dead.jpg';
  assert.ok(!/pthumb pt-miss/.test(CC.cardHtml(card({ thumbnail_url: url }))));
  CC._thumbMiss(img);
  assert.ok(cl.has('pt-miss'), '실패 → 클래스 켬');
  assert.match(CC.cardHtml(card({ thumbnail_url: url })), /<div class="pthumb[^"]*\bpt-miss\b/, '다시 그릴 때 처음부터 켜 둔다(깜빡임 0)');
  assert.ok(!/<div class="pthumb[^"]*\bpt-miss\b/.test(CC.cardHtml(card({ thumbnail_url: 'https://shop.example/other.jpg' }))), '다른 주소는 영향 없음');
  CC._thumbOk(img);
  assert.ok(!cl.has('pt-miss'), '성공 → 클래스 끔');
  assert.ok(!/<div class="pthumb[^"]*\bpt-miss\b/.test(CC.cardHtml(card({ thumbnail_url: url }))), '성공하면 기억을 지운다');
  CC._thumbMiss({ getAttribute: () => null, closest: () => null }); CC._thumbMiss(null); CC._thumbOk(null);   // 이상한 입력에 안 터진다
});

test('VM F6 CSS — 칸 모양·글자 11px 이상(결정 441)·덮개 카드 규칙·행 보기, 관리자 격자 규칙 불변', () => {
  assert.match(CARDS, /\.pcard \.pt-fb\{display:none;/, '대체 칸은 평소 꺼짐');
  assert.match(CARDS, /\.pcard \.pthumb\.pt-miss \.pt-fb\{display:flex\}/);
  assert.match(CARDS, /\.pcard \.pthumb\.pt-miss \.pt-img\{[^}]*opacity:0/, '사진은 지우지 않고 투명 1px');
  assert.match(CARDS, /\.pcard \.pthumb\.pt-hasovl \.fb-t\{display:none\}/);
  assert.match(CARDS, /\.pcard \.pthumb\.pt-hasovl \.fb-ico\{display:none\}/);
  const sizes = [...CARDS.matchAll(/\.fb-t\{[^}]*font-size:([\d.]+)rem/g)].map(m => +m[1]);
  assert.ok(sizes.length >= 1 && sizes.every(s => s >= 0.69), '대체 글자 11px(.69rem) 이상: ' + sizes);
  assert.match(CARDS, /\.pcards-grid\.pc-admin\{grid-template-columns:repeat\(auto-fill,minmax\(258px,1fr\)\);gap:12px\}/, '관리자 격자 불변');
  assert.match(CARDS, /\.rc-view-row \.pcard \.pthumb\{position:static;width:92px;grid-area:1\/1\/3\/2[;}]/, '행 보기 칸 불변(대체 칸은 흐름 안에 둔다)');
});

test('VM F8 관리자·직원 카드(admin:true)도 같은 대체 칸 — thumbInner 한 곳(사본 0) · 사진 없음도 같은 그림', () => {
  const CC = loadCards();
  const bad = thumbOf(CC.cardHtml(card({ thumbnail_url: 'https://shop.example/adm.jpg' }), { admin: true }));
  assert.match(bad, /onerror="CampCards\._thumbMiss\(this\)"/); assert.match(bad, /<span class="fb-t">사진을 불러오지<br>못했어요<\/span>/);
  const none = thumbOf(CC.cardHtml(card({ thumbnail_url: '' }), { admin: true }));
  assert.ok(!none.includes('🛍') && SVG_PATHS.every(d => none.includes(d)));
  assert.strictEqual((CARDS.match(/<div class="pt-fb">/g) || []).length, 1, '대체 칸 마크업은 한 곳');
});

test('VM F7 버전 표 — campaign-cards.js 를 부르는 화면 4곳이 새 표(20261130 이후)', () => {
  for (const f of ['index.html', 'campaign.html', 'workdesk.html', 'recruit.html']) {
    const m = rd(f).match(/js\/campaign-cards\.js\?v=(\d{8})-([a-z0-9-]+)/);
    assert.ok(m, f + ' 표 없음');
    assert.ok(+m[1] >= 20261130 && m[2] !== 'kst-back' && m[2] !== 'inflow', f + ' 옛 표: ' + m[0]);
  }
});

/* ═══ 브라우저 — 진짜 index.html 을 http 오리진에서 ═══════════════════════ */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAIAQMAAAD+wSzIAAAABlBMVEX/AAD///9BHTQRAAAAD0lEQVQI12P4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');
const ID_A = 'LADDERaaaaaaaaaaaaaaaaaaaaaaaaa1', ID_B = 'LADDERbbbbbbbbbbbbbbbbbbbbbbbbb2', ID_C = 'LADDERccccccccccccccccccccccccc3', ID_D = 'LADDERddddddddddddddddddddddddd4';
const SIG = (id) => `/img/t/${id}?e=${Math.floor(Date.now() / 1000) + 3600}&s=${'a'.repeat(43)}`;

async function startSite() {
  const st = { list: { ok: true, data: [] }, hits: [], fast: {}, legacy: {}, mall: {}, delay: {}, staff: false };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'); let p = u.pathname;
    const send = (code, body, type) => { res.statusCode = code; if (type) res.setHeader('Content-Type', type); res.end(body); };
    let m;
    const later = (key, fn) => { const d = st.delay[key] || 0; d ? setTimeout(fn, d) : fn(); };
    if ((m = /^\/img\/t\/([-\w]+)$/.exec(p))) { st.hits.push('fast:' + m[1]); return later('fast', () => st.fast[m[1]] === 'ok' ? send(200, PNG, 'image/png') : send(404, '')); }
    if ((m = /^\/api\/order\/guide-image\/([-\w]+)$/.exec(p))) { st.hits.push('legacy:' + m[1]); return later('legacy', () => st.legacy[m[1]] === 'ok' ? send(200, PNG, 'image/png') : send(404, '')); }
    if ((m = /^\/mall\/([-\w.]+)$/.exec(p))) { st.hits.push('mall:' + m[1]); return later('mall', () => st.mall[m[1]] === 'ok' || /^ok/.test(m[1]) ? send(200, PNG, 'image/png') : send(404, '')); }
    if (p.startsWith('/api/')) {
      res.setHeader('Content-Type', 'application/json');
      if (p === '/api/campaign/list') return res.end(JSON.stringify(st.list));
      if (p === '/api/trackb/img/sign') return send(404, '{}', 'application/json');
      return res.end(JSON.stringify({ ok: true, data: [], items: [] }));
    }
    if (p === '/') p = '/index.html'; else if (!path.extname(p)) p += '.html';
    try {
      const body = fs.readFileSync(path.join(FRONT, p)); const ext = path.extname(p);
      res.setHeader('Content-Type', ext === '.html' ? 'text/html; charset=utf-8' : ext === '.css' ? 'text/css' : ext === '.js' ? 'text/javascript' : 'application/octet-stream');
      res.end(body);
    } catch { res.statusCode = 404; res.end(''); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  st.base = 'http://127.0.0.1:' + server.address().port; st.server = server;
  return st;
}
const mk = (id, extra) => ({ id, title: '[가짜] ' + id, participation_mode: true, status: 'active', state: 'open', work_kind: 'review', channel: '네이버',
  opensAt: nowAt(-3), closesAt: nowAt(5), total_slots: 20, filled: 3, dailyQuota: 20, todayCount: 3, review_fee: 1000, delivery_type: '실배송', ...extra });
const nowAt = (h) => new Date(Date.now() + h * H).toISOString();
const NOW_FIX = () => new Date().toISOString();

const engines = pw ? ['chromium', 'webkit'] : [];
const browsers = {};
nodeTest.before(async () => {
  for (const e of engines) browsers[e] = await pw[e].launch({ executablePath: pw[e].executablePath() });
});
nodeTest.after(async () => { for (const e of engines) await browsers[e].close(); });

/** 한 장면: 가짜 서버 + 진짜 홈. fn(page, st). */
async function scene(engine, setup, fn, { view = 'card', staff = false } = {}) {
  const st = await startSite();
  setup(st);
  const ctx = await browsers[engine].newContext({ viewport: { width: 390, height: 844 }, isMobile: engine === 'chromium', hasTouch: true });
  await ctx.addInitScript((staffTok) => {
    window.REVIEW_API_URL = location.origin;
    if (staffTok) { try { sessionStorage.setItem('admin_token', 'fake.staff.token'); } catch (_) {} }
    // 깜빡임 관찰 — 대체 칸 표지(pt-miss)가 켜지는 모든 순간을 기록한다
    window.__miss = [];
    const seen = new Set();
    const scan = () => {
      document.querySelectorAll('.pthumb.pt-miss').forEach((el) => {
        const art = el.closest('article.pcard'); const id = art ? art.getAttribute('data-camp-id') : '?';
        if (!seen.has(id)) { seen.add(id); window.__miss.push({ id, t: Math.round(performance.now()) }); }
      });
    };
    new MutationObserver(scan).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
  }, staff);
  await ctx.route('**/*', (route) => { const h = new URL(route.request().url()).hostname; return h === '127.0.0.1' ? route.continue() : route.abort(); });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  try {
    await page.goto(st.base + '/');
    await page.waitForFunction(() => document.querySelectorAll('article.pcard').length > 0);
    if (view === 'row') await page.evaluate(() => setRecruitView('row'));
    await fn(page, st);
  } finally { await ctx.close(); await new Promise(r => st.server.close(r)); }
}
const snap = (page, id) => page.evaluate((cid) => {
  const art = Array.from(document.querySelectorAll('article.pcard')).find(a => a.getAttribute('data-camp-id') === cid && a.getClientRects().length);
  if (!art) return null;
  const th = art.querySelector('.pthumb'), fb = th.querySelector('.pt-fb'), t = th.querySelector('.fb-t'), ph = th.querySelector('.pt-ph'), im = th.querySelector('img.pt-img');
  const vis = (e) => !!e && getComputedStyle(e).display !== 'none' && getComputedStyle(e).visibility !== 'hidden' && e.getClientRects().length > 0;
  let lines = 0, tops = [];
  if (t && vis(t)) { const r = document.createRange(); r.selectNodeContents(t); const set = new Set(Array.from(r.getClientRects()).filter(x => x.width > 0).map(x => Math.round(x.top))); tops = [...set]; lines = set.size; }
  const tr = th.getBoundingClientRect();
  return {
    miss: th.classList.contains('pt-miss'), fbVisible: vis(fb), textVisible: vis(t), text: t ? t.innerText : null, lines, tops,
    fontPx: t ? parseFloat(getComputedStyle(t).fontSize) : null, phVisible: vis(ph), phHasSvg: !!(ph && ph.querySelector('svg')), phText: ph ? ph.textContent.trim() : null,
    fbSvg: !!(fb && fb.querySelector('svg.fb-ico')), imgInDom: !!im, imgSrc: im ? im.getAttribute('src') : null,
    thumb: { x: tr.x, y: tr.y, w: tr.width, h: tr.height }, fbRect: fb && vis(fb) ? (() => { const r = fb.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })() : null,
    textRects: t && vis(t) ? Array.from((() => { const r = document.createRange(); r.selectNodeContents(t); return r.getClientRects(); })()).map(x => ({ l: x.left, r: x.right })) : [],
    bg: fb ? getComputedStyle(fb).backgroundColor : (ph ? getComputedStyle(ph).backgroundColor : null),
  };
}, id);
const waitMiss = (page, id, want = true) => page.waitForFunction(([cid, w]) => {
  const art = Array.from(document.querySelectorAll('article.pcard')).find(a => a.getAttribute('data-camp-id') === cid);
  return !!art && art.querySelector('.pthumb').classList.contains('pt-miss') === w;
}, [id, want]);
const settle = (page, ms = 900) => page.waitForTimeout(ms);

for (const engine of engines) {
  for (const view of ['card', 'row']) {
    test(`${engine} ${view} B1 쇼핑몰 404 → 회색 칸 + 쇼핑백 + 「사진을 불러오지」/「못했어요」 정확히 두 줄 (글자 11px 이상 · 칸 안에 들어감)`, async () => {
      await scene(engine, (st) => { st.list = { ok: true, serverNow: NOW_FIX(), data: [mk('c_bad', { thumbnail_url: st.base + '/mall/404.jpg' })] }; }, async (page, st) => {
        await waitMiss(page, 'c_bad');
        const s = await snap(page, 'c_bad');
        assert.ok(s.fbVisible && s.fbSvg && s.textVisible, JSON.stringify(s));
        assert.strictEqual(s.text.replace(/\s+/g, ' ').trim(), '사진을 불러오지 못했어요');
        assert.deepStrictEqual(s.text.split('\n').map(x => x.trim()), ['사진을 불러오지', '못했어요'], '두 줄 · 줄바꿈 위치');
        assert.strictEqual(s.lines, 2, '화면에 실제로 두 줄로 그려진다: ' + JSON.stringify(s.tops));
        assert.ok(s.fontPx >= 11, '글자 ' + s.fontPx + 'px');
        assert.ok(s.textRects.every(r => r.l >= s.thumb.x - 0.5 && r.r <= s.thumb.x + s.thumb.w + 0.5), '글자가 칸 밖으로 안 나감 ' + JSON.stringify([s.textRects, s.thumb]));
        assert.strictEqual(s.bg, 'rgb(238, 240, 243)', '회색 칸(#eef0f3)');
        assert.ok(s.imgInDom, '<img> 는 DOM 에 남아 있다(결정 354 되살아남)');
        assert.ok(s.fbRect && Math.abs(s.fbRect.w - s.thumb.w) < 1.5 && Math.abs(s.fbRect.h - s.thumb.h) < 1.5, '대체 칸이 사진 칸을 가득 채운다(밀림 0) ' + JSON.stringify([s.fbRect, s.thumb]));
        if (view === 'row') assert.ok(Math.abs(s.thumb.w - 92) < 1, '행 보기 칸 92px 불변: ' + s.thumb.w);
      }, { view });
    });
  }

  test(`${engine} B2 쇼핑몰 사진이 잘 뜨면 → 대체 칸 한 번도 안 켜짐`, async () => {
    await scene(engine, (st) => { st.list = { ok: true, serverNow: NOW_FIX(), data: [mk('c_ok', { thumbnail_url: st.base + '/mall/ok1.png' })] }; }, async (page, st) => {
      await page.waitForFunction(() => { const i = document.querySelector('article.pcard img.pt-img'); return i && i.complete && i.naturalWidth > 0; });
      await settle(page, 400);
      const s = await snap(page, 'c_ok');
      assert.ok(!s.miss && !s.fbVisible && !s.textVisible, JSON.stringify(s));
      assert.deepStrictEqual(await page.evaluate(() => window.__miss), []);
    });
  });

  test(`${engine} B3 우리 통로: 빠른 길 실패 → 종전 주소 성공 → 대체 칸이 한 번도 안 보임(시간에 따라 관찰 · 깜빡임 0)`, async () => {
    await scene(engine, (st) => {
      st.fast[ID_A] = 'fail'; st.legacy[ID_A] = 'ok'; st.delay.fast = 150; st.delay.legacy = 400;
      st.list = { ok: true, serverNow: NOW_FIX(), data: [mk('c_lad', { thumbnail_url: st.base + '/api/order/guide-image/' + ID_A })], thumbs: [SIG(ID_A)] };
    }, async (page, st) => {
      await page.waitForFunction(() => { const i = document.querySelector('article.pcard img.pt-img'); return i && i.complete && i.naturalWidth > 0; });
      await settle(page, 600);
      assert.deepStrictEqual(st.hits.filter(h => h.includes('LADDERa')).slice(0, 2), ['fast:' + ID_A, 'legacy:' + ID_A], '사다리 순서: 빠른 길 → 종전 주소');
      assert.deepStrictEqual(await page.evaluate(() => window.__miss), [], '중간 실패 동안에도 대체 칸이 한 번도 켜지지 않았다');
      const s = await snap(page, 'c_lad');
      assert.ok(!s.miss && !s.fbVisible);
    });
  });

  test(`${engine} B4 우리 통로: 사다리 전부 실패 → (그제야) 대체 칸 · 서명 없는 주소(onerror 직결)도 대체 칸`, async () => {
    await scene(engine, (st) => {
      st.delay.fast = 150; st.delay.legacy = 250;
      st.list = { ok: true, serverNow: NOW_FIX(), data: [mk('c_all', { thumbnail_url: st.base + '/api/order/guide-image/' + ID_B }), mk('c_unsigned', { thumbnail_url: st.base + '/api/order/guide-image/' + ID_C })], thumbs: [SIG(ID_B)] };
    }, async (page, st) => {
      await waitMiss(page, 'c_all'); await waitMiss(page, 'c_unsigned');
      const hitsB = st.hits.filter(h => h.includes('LADDERb'));
      assert.deepStrictEqual(hitsB.slice(0, 2), ['fast:' + ID_B, 'legacy:' + ID_B], '대체 칸은 사다리를 끝까지 간 뒤에만');
      const miss = await page.evaluate(() => window.__miss);
      const tAll = miss.find(m => m.id === 'c_all');
      assert.ok(tAll, '켜짐 기록');
      for (const id of ['c_all', 'c_unsigned']) { const s = await snap(page, id); assert.ok(s.fbVisible && s.textVisible && s.lines === 2, id + JSON.stringify(s)); }
    });
  });

  test(`${engine} B5 사진 주소 없는 카드 → 같은 쇼핑백 그림 + 「사진 없는 공고」 · 이모지 0 · 카드/행 둘 다`, async () => {
    for (const view of ['card', 'row']) {
      await scene(engine, (st) => { st.list = { ok: true, serverNow: NOW_FIX(), data: [mk('c_none', { thumbnail_url: '' })] }; }, async (page) => {
        const s = await snap(page, 'c_none');
        assert.ok(s.phVisible && s.phHasSvg, JSON.stringify(s));
        assert.strictEqual(s.phText, '사진 없는 공고', '글자 = 「사진 없는 공고」');
        assert.strictEqual(s.bg, 'rgb(238, 240, 243)');
        assert.ok(!(await page.evaluate(() => document.querySelector('article.pcard .pthumb').textContent.includes('🛍'))));
        assert.ok(!s.imgInDom);
        if (view === 'row') assert.ok(Math.abs(s.thumb.w - 92) < 1);
      }, { view });
    }
  });

  test(`${engine} B6 나중에 사진이 뜨면(swapIn 이 빠른 길로 갈아 끼움 · 쇼핑몰 주소는 src 교체) → 대체 칸이 꺼진다`, async () => {
    // (a) 우리 통로 + 직원 토큰: 서명이 늦게 도착하는 흐름(결정 354 swapIn)
    await scene(engine, (st) => {
      st.fast[ID_D] = 'ok'; st.legacy[ID_D] = 'fail';
      st.list = { ok: true, serverNow: NOW_FIX(), data: [mk('c_late', { thumbnail_url: st.base + '/api/order/guide-image/' + ID_D })] };       // thumbs 없음 = 서명이 아직 안 옴
    }, async (page, st) => {
      await waitMiss(page, 'c_late');                                               // 종전 주소 실패 → 대체 칸
      assert.ok((await snap(page, 'c_late')).imgInDom);
      await page.evaluate((u) => DriveThumb.seed([u]), SIG(ID_D));                  // 서명 도착 → swapIn
      await waitMiss(page, 'c_late', false);
      const s = await snap(page, 'c_late');
      assert.ok(!s.fbVisible, '되살아난 사진 위에 대체 칸이 남지 않는다');
    }, { staff: true });
    // (b) 쇼핑몰 주소: 같은 img 의 src 가 바뀌어 성공하면
    await scene(engine, (st) => { st.list = { ok: true, serverNow: NOW_FIX(), data: [mk('c_mall', { thumbnail_url: st.base + '/mall/404.jpg' })] }; }, async (page, st) => {
      await waitMiss(page, 'c_mall');
      await page.evaluate((u) => { document.querySelector('article.pcard img.pt-img').src = u; }, st.base + '/mall/ok2.png');
      await waitMiss(page, 'c_mall', false);
    });
  });

  test(`${engine} B7 다시 그려도 깜빡이지 않는다 — 한 번 실패한 주소는 처음부터 대체 칸 · 성공하면 잊는다`, async () => {
    await scene(engine, (st) => { st.list = { ok: true, serverNow: NOW_FIX(), data: [mk('c_re', { thumbnail_url: st.base + '/mall/404.jpg' })] }; }, async (page, st) => {
      const u = st.base + '/mall/404.jpg';
      await waitMiss(page, 'c_re');
      assert.match(await page.evaluate((x) => CampCards.cardHtml({ id: 'z', title: 'z', participation_mode: true, status: 'active', state: 'open', thumbnail_url: x, cutoffAt: new Date(Date.now() + 3600e3).toISOString() }), u), /class="pthumb[^"]*\bpt-miss\b/);
      await page.evaluate(() => loadRecruitPreview());                              // 다시 그린다
      await waitMiss(page, 'c_re');
      await page.evaluate((x) => { const i = document.querySelector('article.pcard img.pt-img'); i.src = x; }, st.base + '/mall/ok3.png');
      await waitMiss(page, 'c_re', false);
      assert.doesNotMatch(await page.evaluate((x) => CampCards.cardHtml({ id: 'z', title: 'z', participation_mode: true, status: 'active', state: 'open', thumbnail_url: x }), u), /class="pthumb[^"]*\bpt-miss\b/);
    });
  });

  for (const view of ['card', 'row']) {
    test(`${engine} ${view} B8 카운트다운 덮개 카드 — 대체 글자는 숨기고 카운트다운은 그대로 읽힌다 (사진 실패·사진 없음 둘 다)`, async () => {
      await scene(engine, (st) => {
        st.list = { ok: true, serverNow: NOW_FIX(), data: [mk('c_pre', { state: 'preopen', thumbnail_url: st.base + '/mall/404.jpg', opensAt: new Date(Date.now() + 2 * H).toISOString() }),
          mk('c_prenone', { state: 'preopen', thumbnail_url: '', opensAt: new Date(Date.now() + 2 * H).toISOString() }),
          mk('c_now', { thumbnail_url: st.base + '/mall/404.jpg', cutoffAt: nowAt(3) })] };
      }, async (page, st) => {
        await waitMiss(page, 'c_pre'); await waitMiss(page, 'c_now');
        for (const id of ['c_pre', 'c_prenone', 'c_now']) {
          const r = await page.evaluate((cid) => {
            const art = Array.from(document.querySelectorAll('article.pcard')).find(a => a.getAttribute('data-camp-id') === cid);
            const th = art.querySelector('.pthumb'), ot = th.querySelector('.pt-ovl .ot'), t = th.querySelector('.fb-t');
            const cs = (e) => getComputedStyle(e);
            return { hasOvl: th.classList.contains('pt-hasovl'), otShown: !!ot && ot.getClientRects().length > 0, otText: ot && ot.textContent, fbText: t ? cs(t).display : 'none',
              ico: (() => { const i = th.querySelector('.fb-ico'); return i ? { op: cs(i).opacity, disp: cs(i).display } : null; })(),
              inside: (() => { if (!ot) return false; const a = ot.getBoundingClientRect(), b = th.getBoundingClientRect(); return a.left >= b.left - 0.5 && a.right <= b.right + 0.5; })() };
          }, id);
          assert.ok(r.hasOvl && r.otShown && /[\d-]{2}/.test(r.otText) && r.inside, id + ' 카운트다운이 칸 안에 보인다 ' + JSON.stringify(r));
          assert.strictEqual(r.fbText, 'none', id + ' 덮개 카드는 대체 글자를 숨긴다');
          assert.ok(!r.ico || r.ico.disp === 'none', id + ' 덮개 카드는 쇼핑백 그림도 숨긴다(카운트다운만) ' + JSON.stringify(r.ico));
        }
      }, { view });
    });
  }
}
