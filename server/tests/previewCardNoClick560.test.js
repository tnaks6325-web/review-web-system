/**
 * previewCardNoClick560.test.js — 결정 560 회귀가드 (직원 공고 창의 미리보기 카드는 눌리지 않는다)
 *
 * 무슨 사고였나: 공고 만들기·수정 창 오른쪽 「미리보기」 카드의 위쪽 표시(채널·배송 딱지)를 누르면 직원 화면이
 * 통째로 리뷰어 공고 화면(campaign.html?id=…)으로 넘어가 쓰던 공고 창이 사라졌다. 키보드(제목 링크에 초점 → Enter)도 같았다.
 *
 * 지키는 것 (js/recruit-modal.js 두 곳):
 *   · 칸의 `inert` — 마우스·터치·키보드 초점·Enter 를 모두 막는다.
 *   · `#recruitModal #rf_preview_listcard *{pointer-events:none!important}` — `inert` 를 모르는 브라우저의 마우스 길만 막는다.
 * 두 가지가 마우스에서는 겹치므로, 각각을 다른 하나를 끈 상태로 따로 확인한다(안 그러면 하나가 빠져도 통과한다).
 *
 * VM 검사(이름이 `VM ` 으로 시작)는 항상 돈다. 브라우저 검사는 Playwright(크롬·웹킷) 가 있을 때만 — 없으면 skip 으로 드러낸다.
 * 실행: cd server && PLAYWRIGHT_MODULE=<경로> node --test tests/previewCardNoClick560.test.js
 */
'use strict';
const nodeTest = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const vm = require('vm');

const FRONT = path.resolve(__dirname, '..', '..', 'frontend');
const rd = (f) => fs.readFileSync(path.join(FRONT, f), 'utf8');
const MODAL = rd('js/recruit-modal.js');
const CARDS = rd('js/campaign-cards.js');
const RECRUIT = rd('js/index-recruit.js');

let pw = null;
try { pw = require(process.env.PLAYWRIGHT_MODULE || 'playwright'); } catch (e) { if (process.env.PLAYWRIGHT_MODULE) throw e; }
const test = (name, fn) => nodeTest(name, { skip: !pw && !name.startsWith('VM ') ? 'Playwright unavailable; set PLAYWRIGHT_MODULE' : false }, fn);

/** 창 모양 규칙 문자열(`var CSS = \`…\``)만 잘라 주석을 걷는다 — 파일 전체에서 걷으면 accept="image/*" 가 주석 시작으로 읽힌다. */
function modalCss() {
  const m = /\n\s*var CSS = `([\s\S]*?)`;/.exec(MODAL);
  assert.ok(m, 'recruit-modal.js 에서 창 모양 규칙(var CSS)을 찾지 못했다');
  return m[1].replace(/\/\*[\s\S]*?\*\//g, '');
}

/* ═══ 1. VM — 두 장치가 파일에 있다 · 필요한 이유가 아직 있다 ═══════════════ */
test('VM 560-1 미리보기 칸에 inert · 자식까지 pointer-events:none!important · 필요한 이유(카드의 auto·onclick)가 그대로', () => {
  const tags = MODAL.match(/<div\b[^>]*\bid="rf_preview_listcard"[^>]*>/g) || [];
  assert.strictEqual(tags.length, 1, '미리보기 카드 칸은 하나');
  // 속성 값 속 글자(style="…")는 빼고 본다
  assert.match(tags[0].replace(/"[^"]*"/g, '""'), /\sinert(?=[\s>=\/])/, '칸에 inert 속성이 없다 — 키보드(제목 링크 Enter)로 직원 화면이 넘어간다(결정 560)');

  const rules = [...modalCss().matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((r) => r[1].trim() === '#recruitModal #rf_preview_listcard *');
  assert.strictEqual(rules.length, 1, '`#recruitModal #rf_preview_listcard *` 규칙이 있어야 한다(칸만이 아니라 자식까지 · 결정 560)');
  // !important 는 이 정적 검사만 지킨다: 지금 카드의 `.pt-top>*`(클래스 2개)는 ID 2개 선택자에 !important 없이도 져서
  // 브라우저 검사로는 있고 없고가 갈리지 않는다. 카드 쪽에 인라인 값·!important 가 생길 때를 위한 것이다.
  assert.match(rules[0][2], /(^|;)\s*pointer-events\s*:\s*none\s*!important\s*(;|$)/, 'pointer-events:none!important (결정 560 완화 금지)');

  const why = ' — 카드 파일이 바뀌었다. 미리보기를 막는 규칙이 아직 필요한지 결정 560 을 다시 볼 수 있다';
  assert.match(CARDS, /\.pcard \.pt-top>\*\{pointer-events:auto\}/, '위쪽 표시를 되살리는 규칙이 없어졌다' + why);
  assert.match(CARDS, /<article class="pcard[^<]*?"\s+data-camp-id="\$\{_esc\(c\.id\)\}"\s+onclick="location\.href=/, '리뷰어 카드의 인라인 onclick 이 없어졌다' + why);
});

/* ═══ 브라우저 — 진짜 미리보기 칸(창틀에서 잘라 옴) + 진짜 카드 렌더러를 http 오리진에서 ═══ */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAIAQMAAAD+wSzIAAAABlBMVEX/AAD///9BHTQRAAAAD0lEQVQI12P4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');
// is_popular + 관리자 토큰 → 왼쪽 묶음(.pt-topleft), 채널·배송 → 오른쪽 묶음(.pt-badges), 둘 다 있어야 .pt-top 이 생긴다
const DATA = { id: 'c560', title: '[가짜] 미리보기 공고', channel: '네이버', delivery_type: '실배송', review_fee: 3000, thumbnail_url: '/thumb.png',
  participation_mode: true, status: 'active', state: 'open', is_popular: true, cashReceiptRequired: true };

function harnessHtml() {
  const from = MODAL.indexOf('<aside class="rf-side">'), to = MODAL.indexOf('</aside>', from);
  assert.ok(from > 0 && to > from, '창틀에서 <aside class="rf-side"> 를 찾지 못했다');
  const aside = MODAL.slice(from, to + '</aside>'.length);
  assert.ok(!aside.includes('${'), '창틀 조각에 값 끼우기가 생겼다 — 이 검사 화면을 손봐야 한다');
  // 규칙을 손으로 다시 쓰지 않는다 — 파일의 줄을 그대로 쓴다
  const rules = modalCss().split('\n').filter((l) => /^\s*#recruitModal\b[^{]*#rf_preview_listcard/.test(l));
  assert.ok(rules.length >= 1, '미리보기 칸의 창 모양 규칙이 없다');
  return `<!doctype html><html><head><meta charset="utf-8"><style id="modalCss">${rules.join('\n')}</style></head><body>
<input id="before"><div id="recruitModal">${aside}</div><input id="after"><div id="marker">직원 화면</div>
<script src="/js/campaign-cards.js"></script>
<script>
  window.__calls = { pop: 0, edit: 0, mo: 0 };
  CampCards.togglePopular = function () { window.__calls.pop++; };
  CampCards.openAdminEdit = function () { window.__calls.edit++; };
  CampCards.openManualOrder = function () { window.__calls.mo++; };
  document.getElementById('rf_preview_listcard').innerHTML = CampCards.cardHtml(${JSON.stringify(DATA)}, { admin: false });
</script></body></html>`;
}

async function startSite() {
  const harness = harnessHtml();
  const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    const send = (code, body, type) => { res.statusCode = code; if (type) res.setHeader('Content-Type', type); res.end(body); };
    if (p === '/harness.html') return send(200, harness, 'text/html; charset=utf-8');
    if (p === '/campaign.html') return send(200, '<!doctype html><meta charset="utf-8"><title>left</title><p id="left">공고 화면</p>', 'text/html; charset=utf-8');
    if (p === '/thumb.png') return send(200, PNG, 'image/png');
    if (p === '/js/campaign-cards.js') return send(200, CARDS, 'text/javascript; charset=utf-8');
    return send(404, '');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: 'http://127.0.0.1:' + server.address().port + '/harness.html' };
}

// 목록은 고정 — Playwright 가 없어도 브라우저 검사를 등록해 「건너뜀」으로 드러낸다(빈 목록이면 흔적 없이 사라진다)
const engines = ['chromium', 'webkit'];
const browsers = {};
// 클라우드 환경은 설치된 Chromium 이 Playwright 가 기대하는 빌드와 달라 PW_CHROMIUM 을 쓴다(AGENTS.md)
nodeTest.before(async () => { if (!pw) return; for (const e of engines) browsers[e] = await pw[e].launch({ executablePath: (e === 'chromium' && process.env.PW_CHROMIUM) || pw[e].executablePath() }); });
nodeTest.after(async () => { for (const e of engines) if (browsers[e]) await browsers[e].close(); });

/** 한 장면: 직원 토큰이 있는 새 화면. fn(page, url) */
async function scene(engine, fn) {
  const st = await startSite();
  const ctx = await browsers[engine].newContext({ viewport: { width: 1000, height: 900 } });
  try {
    await ctx.addInitScript(() => {
      try { sessionStorage.setItem('admin_token', 'fake.staff.token'); } catch (_) {}
      window.ManualOrder = {};   // 외부모집 수동제출 단추까지 그리게
    });
    await ctx.route('**/*', (route) => (new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.fulfill({ status: 200, body: '' })));
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(st.url);
    await page.waitForSelector('#rf_preview_listcard article.pcard', { state: 'attached' });
    await fn(page, st.url);
  } finally { await ctx.close(); st.server.closeAllConnections(); await new Promise((r) => st.server.close(r)); }
}

const count = (page, sel) => page.evaluate((s) => document.querySelectorAll('#rf_preview_listcard ' + s).length, sel);
/** element.click() 이 아니라 진짜 마우스 — 그 자리의 가운데를 누른다 */
async function mouseClick(page, sel, i = 0) {
  const at = await page.evaluate(([s, n]) => {
    const el = document.querySelectorAll('#rf_preview_listcard ' + s)[n];
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, ok: r.width > 0 && r.height > 0 };
  }, [sel, i]);
  assert.ok(at.ok, sel + ' 이 화면에 그려지지 않았다');
  await page.mouse.click(at.x, at.y);
}
async function stayed(page, url, what) {
  await page.waitForTimeout(250);
  assert.strictEqual(page.url(), url, what + ' — 직원 화면을 떠났다');
  assert.strictEqual(await page.locator('#marker').count(), 1, what + ' — 직원 화면이 사라졌다');
}
async function left(page, what) {
  await page.waitForURL(/\/campaign\.html\?id=c560$/, { timeout: 3000 }).catch(() => assert.fail(what));
}
const TARGETS = ['.pt-top > *', '.pt-badge', '.pt-pop-toggle', '.pt-pop', '.peditchip', '.pmochip', '.pthumb', '.ptitle a', '.pbtn'];
// 대조 장면은 원래 눌리던 것(위쪽 표시)과 제목 링크만 — 전체는 560-2 가 누른다(시간)
const TOP_TARGETS = ['.pt-top > *', '.pt-badge', '.pt-pop-toggle', '.ptitle a'];
async function clickEverything(page, url, targets = TARGETS) {
  for (const sel of targets) {
    const n = await count(page, sel);
    assert.ok(n >= 1, sel + ' 이 카드에 없다 — 누를 대상이 없으면 이 검사는 아무것도 지키지 않는다');
    for (let i = 0; i < n; i++) { await mouseClick(page, sel, i); await stayed(page, url, `${sel}[${i}] 마우스 누르기`); }
  }
  assert.deepStrictEqual(await page.evaluate(() => window.__calls), { pop: 0, edit: 0, mo: 0 }, '카드 안 단추의 동작이 불렸다(인기 ON/OFF 는 실제 설정을 바꾼다)');
}
/** 링크·단추마다 초점을 주고 Enter·Space */
async function keyboardEverything(page, url) {
  const n = await count(page, ':is(a, button)');
  assert.ok(n >= 3, '카드 안 링크·단추를 찾지 못했다: ' + n);
  for (let i = 0; i < n; i++) {
    const got = await page.evaluate((k) => {
      const box = document.getElementById('rf_preview_listcard');
      box.querySelectorAll('a, button')[k].focus();
      return box.contains(document.activeElement) ? document.activeElement.outerHTML.slice(0, 120) : null;
    }, i);
    assert.strictEqual(got, null, '미리보기 카드 안으로 초점이 들어간다');
    await page.keyboard.press('Enter'); await page.keyboard.press('Space');
    await stayed(page, url, `카드 안 ${i}번째 링크·단추 Enter/Space`);
  }
  assert.deepStrictEqual(await page.evaluate(() => window.__calls), { pop: 0, edit: 0, mo: 0 });
}
/** 카드 앞 입력칸에서 Tab — 지나간 자리들 */
async function tabWalk(page) {
  await page.focus('#before');
  const seen = [];
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Tab');
    seen.push(await page.evaluate(() => (document.getElementById('rf_preview_listcard').contains(document.activeElement) ? 'card' : document.activeElement.id || document.activeElement.tagName)));
  }
  return seen;
}
const dropInert = (page) => page.evaluate(() => document.getElementById('rf_preview_listcard').removeAttribute('inert'));
/** 검사 화면에서 눌림 규칙만 끈다(폭 규칙은 남긴다). 지운 개수를 돌려준다 */
const dropRule = (page) => page.evaluate(() => {
  const sheet = document.getElementById('modalCss').sheet;
  let n = 0;
  for (let i = sheet.cssRules.length - 1; i >= 0; i--) if (sheet.cssRules[i].style.getPropertyValue('pointer-events')) { sheet.deleteRule(i); n++; }
  return n;
});

for (const engine of engines) {
  test(`${engine} 560-2 마우스·키보드 — 미리보기 카드의 어디를 눌러도 직원 화면에 그대로`, async () => {
    await scene(engine, async (page, url) => {
      assert.strictEqual(await count(page, '.pt-top'), 1, '.pt-top 이 생기지 않았다');
      assert.ok(await count(page, '.pt-top > *') >= 2, '.pt-top 의 자식이 둘 이상이어야 한다');
      const pe = await page.evaluate(() => Array.from(document.querySelectorAll('#rf_preview_listcard .pt-top > *, #rf_preview_listcard .ptitle a, #rf_preview_listcard button'))
        .map((el) => [el.className || el.tagName, getComputedStyle(el).pointerEvents]));
      assert.deepStrictEqual(pe.filter((x) => x[1] !== 'none'), [], '눌리는 요소가 남았다');
      await clickEverything(page, url);
      await keyboardEverything(page, url);
      const seen = await tabWalk(page);
      assert.ok(!seen.includes('card'), 'Tab 이 미리보기 카드 안에 들어간다: ' + seen);
      assert.ok(seen.includes('after'), 'Tab 이 카드 뒤 칸까지 가지 않았다(Tab 검사가 헛돌았다): ' + seen);
    });
  });

  /* ═══ 3. 대조 — 위 검사가 실제로 실패할 수 있다는 증명 · 두 장치를 하나씩 ═══ */
  test(`${engine} 560-3(i) 대조: 둘 다 끄면 위쪽 딱지 누르기가 직원 화면을 떠난다(원래 사고)`, async () => {
    const why = ' — 둘 다 껐는데 화면이 안 넘어간다. 카드 파일이 바뀐 것이니 결정 560 의 장치를 다시 볼 수 있다';
    await scene(engine, async (page) => {
      await dropInert(page);
      assert.strictEqual(await dropRule(page), 1, '끌 눌림 규칙이 하나 있어야 한다');
      await mouseClick(page, '.pt-top > .pt-badges .pt-badge');
      await left(page, '딱지 누르기' + why);
    });
    await scene(engine, async (page) => {
      await dropInert(page); await dropRule(page);
      await mouseClick(page, '.pt-pop-toggle');
      await page.waitForTimeout(250);
      assert.strictEqual(await page.evaluate(() => window.__calls.pop), 1, '인기 ON/OFF 단추가 눌리지 않는다' + why);
    });
  });

  test(`${engine} 560-3(ii) 대조: inert 없이 규칙만 — 마우스는 막히고, 키보드(제목 링크 Enter)는 뚫린다`, async () => {
    await scene(engine, async (page, url) => {
      await dropInert(page);
      await clickEverything(page, url, TOP_TARGETS);
      // WebKit 은 기본 설정에서 Tab 이 링크·단추를 건너뛰어, Tab 대조는 크롬에서만
      if (engine === 'chromium') { const seen = await tabWalk(page); assert.ok(seen.includes('card'), 'inert 없이도 Tab 이 안 들어가면 Tab 검사는 아무것도 지키지 않는다: ' + seen); }
      const focused = await page.evaluate(() => { const a = document.querySelector('#rf_preview_listcard .ptitle a'); a.focus(); return document.activeElement === a; });
      assert.ok(focused, 'inert 가 없으면 제목 링크에 초점이 간다');
      await page.keyboard.press('Enter');
      await left(page, '제목 링크 Enter 로 화면이 안 넘어간다 — inert 가 필요한 이유가 바뀌었다(결정 560)');
    });
  });

  test(`${engine} 560-3(iii) 대조: 규칙 없이 inert 만 — 마우스도 키보드도 막힌다`, async () => {
    await scene(engine, async (page, url) => {
      assert.strictEqual(await dropRule(page), 1, '끌 눌림 규칙이 하나 있어야 한다');
      await clickEverything(page, url, TOP_TARGETS);
      await page.evaluate(() => document.querySelector('#rf_preview_listcard .ptitle a').focus());
      await page.keyboard.press('Enter');
      await stayed(page, url, '제목 링크 Enter');
      assert.ok(!(await tabWalk(page)).includes('card'), 'Tab 이 미리보기 카드 안에 들어간다');
    });
  });
}

/* ═══ 4. VM — 같은 함정이 새로 생기면 알려 준다 ═══════════════════════════ */
test('VM 560-4 공고 창 코드에서 리뷰어 모양 카드(admin:true 아님)를 그리는 곳은 미리보기 함수 한 곳 — inert 자리(옛 칸 · 휴대폰 틀 두 자리)에만 그린다', () => {
  const calls = RECRUIT.split('\n').filter((l) => !/^\s*(\/\/|\/?\*)/.test(l) && /\bCampCards\.(cardHtml|gridHtml|renderInto)\(/.test(l));
  const viewOnly = calls.filter((l) => !/\badmin:\s*true\b/.test(l));
  assert.strictEqual(viewOnly.length, 1, '보기만 하는 카드가 늘거나 줄었다 — 결정 560 을 읽고, 칸에만 pointer-events:none 을 주지 말고 inert + 자식까지 막을 것:\n' + viewOnly.join('\n'));
  const fn = /function _renderCardPreview\(\) \{([\s\S]*?)\n\}/.exec(RECRUIT);
  assert.ok(fn, '_renderCardPreview 를 찾지 못했다');
  assert.ok(fn[1].includes(viewOnly[0].trim()), '그 호출은 _renderCardPreview 안에 있어야 한다: ' + viewOnly[0]);

  // 그 함수를 실제로 돌려 「글을 써 넣는 자리」를 전부 모은다 — 옛 칸(틀이 꺼짐)과 휴대폰 틀 두 자리(켜짐, 결정 558) 말고는 없어야 한다
  const written = (phoneOn) => {
    const at = [];
    const el = (name) => ({ style: {}, set innerHTML(v) { at.push(name); }, set outerHTML(v) { at.push(name); }, insertAdjacentHTML() { at.push(name); }, appendChild() { at.push(name); } });
    const doc = (where) => ({ getElementById: (id) => el(where + '#' + id), querySelector: (s) => el(where + ' ' + s) });
    const sb = { document: doc('staff'), _rfPvDoc: () => (phoneOn ? doc('phone') : null), _buildCardPreviewData: () => ({}), CampCards: { cardHtml: () => 'CARD' } };
    sb.window = sb;
    vm.runInNewContext(fn[0] + '\n_renderCardPreview();', sb);
    return at.sort();
  };
  const where = ' — 보기만 하는 카드를 다른 자리에 그린다. 결정 560·558 을 읽고 inert 자리에만 그릴 것';
  assert.deepStrictEqual(written(false), ['staff#rf_preview_listcard'], '틀이 꺼졌을 때' + where);
  assert.deepStrictEqual(written(true), ['phone#preCard', 'phone#rfpvRow'], '틀이 켜졌을 때' + where);

  // 옛 칸의 inert 는 560-1 이 본다. 틀 두 자리는 작은 창 내용 문자열(_RFPV_BODY)에서 inert 인 칸 안에 있어야 한다
  const a = RECRUIT.indexOf('const _RFPV_BODY ='), b = RECRUIT.indexOf('let _rfPvBaseP', a);
  assert.ok(a > 0 && b > a, '작은 창 내용(_RFPV_BODY)을 찾지 못했다(결정 558)');
  const body = vm.runInNewContext(RECRUIT.slice(a, b) + '\n;_RFPV_BODY');
  const insideInert = (id) => {
    const stack = [];
    for (const m of body.matchAll(/<(\/?)div\b([^>]*)>/g)) {
      if (m[1]) { stack.pop(); continue; }
      stack.push(/\sinert(?=[\s=\/]|$)/.test(m[2].replace(/"[^"]*"/g, '""')));
      if (m[2].includes(` id="${id}"`)) return stack.includes(true);
    }
    return false;
  };
  for (const id of ['rfpvRow', 'preCard']) assert.ok(insideInert(id), `#${id} 를 감싼 칸에 inert 가 없다 — 키보드(제목 링크 Enter)가 남는다(결정 560 · 558)`);
});
