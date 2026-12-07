/**
 * recruitPolish.test.js — 결정 441 회귀가드 (모집안내 점검 묶음 5 · M7 접근성 · L2 말 · L3 숫자 · L8 성능)
 *
 * 대상 = 리뷰어가 보는 모집 화면: 공유 목록(recruit.html) · 리뷰어 홈 모집 목록(index.html) · 공용 카드(js/campaign-cards.js)
 *       · 공고 화면(campaign.html)의 머리 이름·확대 설정만.
 * 방법: 카드 모듈은 vm 에 올려 cardHtml 을 **실제로** 돌리고, recruit.html 은 인라인 스크립트를 vm 에서 원래 진입점으로 돌리고,
 *       index.html 은 함수만 잘라 vm 에서 돌린다. 문자열 존재만으로 끝내지 않는다.
 * 실행: node --test tests/recruitPolish.test.js
 */
'use strict';
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FRONT = path.resolve(__dirname, '..', '..', 'frontend');
const rd = (f) => fs.readFileSync(path.join(FRONT, f), 'utf8');
const RECRUIT = rd('recruit.html');
const INDEX = rd('index.html');
const CAMPAIGN = rd('campaign.html');
const CARDS = rd('js/campaign-cards.js');
const TOSS = rd('css/toss-theme.css');
const API = rd('api.js');

/* ── 공용 도우미 ─────────────────────────────────────────────── */
function fnSrc(src, name) {
  const re = new RegExp('(?:async\\s+)?function ' + name.replace(/\$/g, '\\$') + '\\s*\\(');
  const m = re.exec(src);
  if (!m) return '';
  const i = m.index;
  let depth = 0; const j = src.indexOf('{', src.indexOf(')', i));
  for (let k = j; k < src.length; k++) { if (src[k] === '{') depth++; else if (src[k] === '}' && --depth === 0) return src.slice(i, k + 1); }
  return '';
}
const visibleHtml = (h) => h.replace(/<!--[\s\S]*?-->/g, '').replace(/<script[\s\S]*?<\/script>/g, '').replace(/<style[\s\S]*?<\/style>/g, '');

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
  CC.setServerNow('2026-11-27T02:00:00.000Z');
  return CC;
}
const H = 3600e3, T0 = Date.parse('2026-11-27T02:00:00.000Z');
const at = (h) => new Date(T0 + h * H).toISOString();
const BASE = { participation_mode: true, status: 'active', dailyQuota: 20, todayCount: 8, opensAt: at(-3), closesAt: at(5),
  review_fee: 3000, channel: '네이버', delivery_type: '실배송', thumbnail_url: 'https://shop.example/a.jpg' };
const CARD = {
  open: { ...BASE, id: 'c_open', title: '열린 공고', state: 'open', cutoffAt: at(3) },
  cut: { ...BASE, id: 'c_cut', title: '구매마감 공고', state: 'cutoff', closesAt: at(1) },
  daily: { ...BASE, id: 'c_daily', title: '오늘마감 공고', state: 'daily_done', reopensAt: at(14), todayCount: 20 },
  dailyNoTick: { ...BASE, id: 'c_daily2', title: '오늘마감 공고2', state: 'daily_done', todayCount: 20 },
  full: { ...BASE, id: 'c_full', title: '잔여대기 공고', state: 'soft_full', todayCount: 20 },
  closed: { ...BASE, id: 'c_closed', title: '종료 공고', state: 'closed' },
};

/* ═══ M7 접근성 ═══════════════════════════════════════════════ */
test('M7-1 카드 제목은 진짜 링크(<a href=campaign.html?id=…>) — 새 탭 열기·화면 읽기 프로그램이 제목을 읽는다', () => {
  const CC = loadCards();
  const h = CC.cardHtml(CARD.open);
  const m = /<h3 class="ptitle">\s*<a [^>]*href="campaign\.html\?id=c_open"[^>]*>열린 공고<\/a>\s*<\/h3>/.exec(h);
  assert.ok(m, '제목이 링크가 아니다 :: ' + h.slice(h.indexOf('<h3'), h.indexOf('</h3>') + 5));
  assert.match(m[0], /onclick="event\.stopPropagation\(\)"/, '링크 클릭이 카드 전체 이동으로 번지면 새 탭 열기가 막힌다');
  assert.match(h, /<article class="pcard[^"]*"[^>]*onclick="location\.href='campaign\.html\?id=c_open'"/, '카드 전체 누르기는 종전 그대로');
});
test('M7-2 카드 안 단추는 이름에 공고 제목이 들어 있고 탭 순서는 제목 링크가 맡는다(중복 제거)', () => {
  const CC = loadCards();
  for (const k of ['open', 'cut', 'daily', 'full']) {
    const h = CC.cardHtml(CARD[k]);
    const btns = h.match(/<button[^>]*class="pbtn[^"]*"[^>]*>[^<]*<\/button>/g) || [];
    assert.ok(btns.length >= 1, k + ' 단추 없음');
    for (const b of btns) {
      assert.match(b, /tabindex="-1"/, k + ' 단추가 탭 순서에 또 들어간다 :: ' + b);
      assert.match(b, new RegExp('aria-label="[^"]*' + CARD[k].title + '"'), k + ' 단추 이름에 공고 제목이 없다 :: ' + b);
    }
  }
});
test('M7-3 관리자 카드(admin:true)는 종전 그대로 — 제목 링크·aria 없음, 눌러도 이동 안 함', () => {
  const CC = loadCards();
  const h = CC.cardHtml({ ...CARD.open, status: 'active' }, { admin: true });
  assert.ok(!/<h3 class="ptitle"><a /.test(h), '관리자 카드 제목에 링크가 생겼다');
  assert.ok(!/aria-label="참여하기/.test(h));
  assert.match(h, /style="cursor:default"/);
});
test('M7-5 리뷰어 카드 글자는 11px(.69rem) 아래가 없다 — 관리자 격자(pc-admin)는 건드리지 않는다', () => {
  const a = CARDS.indexOf('결정 441 — 리뷰어 카드 글자 하한');
  assert.ok(a > -1, '하한 블록이 없다');
  const block = CARDS.slice(a, CARDS.indexOf('`;', a));
  const rules = [...block.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  assert.ok(rules.length >= 10, '규칙이 너무 적다 ' + rules.length);
  const must = ['.pt-badge', '.pt-ribbon', '.pt-pop', '.pt-ovl .ol', '.pt-ovl .lab', '.live-pill', '.pt-live', '.pmeta', '.pg-row', '.pnote', '.ps-t', '.ps-d', '.ppausechip', '.poptchip'];
  for (const sel of must) assert.ok(rules.some(r => r[1].includes(sel)), '하한 규칙 없음: ' + sel);
  for (const r of rules) {
    assert.match(r[1], /:not\(\.pc-admin\)/, '관리자 격자까지 바뀐다 :: ' + r[1].trim());
    const fs_ = [...r[2].matchAll(/font-size:\s*([\d.]+)rem/g)].map(x => Number(x[1]));
    assert.ok(fs_.length === 1 && fs_[0] >= 0.69, '11px 미만 :: ' + r[1].trim() + ' ' + r[2]);
  }
  // 기존(관리자와 공유) 규칙은 그대로 — 관리자 카드 글자 불변
  assert.match(CARDS, /\.pcard \.pt-badge\{font-size:\.6rem;/);
  assert.match(CARDS, /\.pcard \.pnote\{font-size:\.6rem;/);
});
test('M7-6 확대(핀치)를 막지 않는다 — 홈·공고 화면·공유 목록: user-scalable=no·maximum-scale 없음 + 아이폰만 maximum-scale=1.0(결정 388)', () => {
  for (const [name, html] of [['index.html', INDEX], ['campaign.html', CAMPAIGN], ['recruit.html', RECRUIT]]) {
    const meta = /<meta name="viewport" content="([^"]*)"/.exec(html);
    assert.ok(meta, name + ' viewport 없음');
    assert.doesNotMatch(meta[1], /user-scalable|maximum-scale/, name + ' 확대가 막힌다 :: ' + meta[1]);
    const sm = /<script id="ios-zoom-441">[^<]*결정 388[\s\S]*?<\/script>/.exec(html.slice(0, html.indexOf('</head>')));   // 속성을 단 이유: 여러 가드가 「첫 맨 <script>」를 화면 본 스크립트로 읽는다
    assert.ok(sm, name + ' 아이폰 한정 보정 스크립트 없음');
    const run = (ua, pts) => {
      const m = { content: meta[1], getAttribute() { return this.content; }, setAttribute(k, v) { this.content = v; } };
      const sb = { navigator: { userAgent: ua, maxTouchPoints: pts || 0 }, document: { querySelector: () => m } };
      vm.runInNewContext(sm[0].replace(/^<script[^>]*>|<\/script>$/g, ''), sb);
      return m.content;
    };
    assert.strictEqual(run('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148'), meta[1] + ', maximum-scale=1.0', name + ' 아이폰');
    assert.strictEqual(run('Mozilla/5.0 (Linux; Android 15; Pixel 7) AppleWebKit/537.36 Chrome/130 Mobile Safari/537.36'), meta[1], name + ' 안드로이드는 그대로(핀치 확대 허용)');
    assert.strictEqual(run('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15', 0), meta[1], name + ' PC 맥 사파리 그대로');
  }
});
test('M7-7 아이콘뿐인 단추에 이름 — 홈 행/카드 보기 전환(aria-label + aria-pressed) · 공고 화면 ← (aria-label)', () => {
  assert.match(INDEX, /class="rc-vt-list"[^>]*aria-label="행으로 보기"/);
  assert.match(INDEX, /class="rc-vt-card"[^>]*aria-label="카드로 보기"/);
  const apply = fnSrc(INDEX, 'applyRecruitView');
  assert.match(apply, /aria-pressed/, '현재 보기 상태를 화면 읽기 프로그램에 알리지 않는다');
  assert.match(CAMPAIGN, /<a class="hd-back"[^>]*aria-label="뒤로"/);
  // 종류 탭: 지금 고른 탭을 알린다(홈 · 공유 목록)
  assert.match(fnSrc(INDEX, '_rcPaintKindTabs'), /aria-pressed/);
  assert.match(fnSrc(RECRUIT, '_rcPaintKindTabs'), /aria-pressed/);
});
test('M7-8 누르는 자리: 종류 탭·보기 전환·공고 화면 ←  ≥ 40px', () => {
  assert.match(INDEX, /\.rc-kt\{[^}]*min-height:(4\d|[5-9]\d)px/);
  assert.match(INDEX, /\.rc-viewtoggle button\{[^}]*width:(4\d)px;\s*height:(3[6-9]|4\d)px/);
  assert.match(RECRUIT, /rc-kt[^"]*"\s*[^>]*style="[^"]*min-height:(4\d)px/);
  assert.match(CAMPAIGN, /\.hd-back\{[^}]*(width:4\d|min-width:4\d)/);
});

/* ═══ L2 말 ═══════════════════════════════════════════════════ */
test('L2-1 공유 목록·공고 화면이 리뷰어 홈과 같은 이름(모집공고)을 쓴다 — 화면 글자에 「캠페인」 없음', () => {
  const vis = visibleHtml(RECRUIT);
  assert.ok(!/캠페인/.test(vis), '공유 목록 화면 글자에 「캠페인」 :: ' + (vis.match(/.{0,20}캠페인.{0,20}/) || [''])[0]);
  assert.match(RECRUIT, /<title>모집공고[^<]*<\/title>/);
  assert.match(RECRUIT, /id="rcPageTitle">모집공고</);
  // 스크립트가 만드는 글자만 본다 — 주석(결정 기록)은 제외
  const script = RECRUIT.slice(RECRUIT.indexOf('<script>\n/* ═══')).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!/(?:캠페인 목록|마감된 캠페인|모집 중인 캠페인)/.test(script), '스크립트가 만드는 글자에 옛 이름 :: ' + (script.match(/.{0,20}(?:캠페인 목록|마감된 캠페인|모집 중인 캠페인).{0,10}/) || [''])[0]);
  assert.match(CAMPAIGN, /<title>모집공고[^<]*<\/title>/);
  assert.match(CAMPAIGN, /id="hdTitle">모집공고</);
  assert.match(CAMPAIGN, /\$\('hdTitle'\)\.textContent = c\.title \|\| '모집공고'/);
});
test('L2-2 공유 목록 안내문 — 지금 흐름(참여 뒤 정해진 시간 안에 제출)으로, 옛 「자동으로 등록」 없음', () => {
  const m = /<div class="rc-notice">[\s\S]*?<span>([\s\S]*?)<\/span>/.exec(RECRUIT);
  assert.ok(m, '안내문 없음');
  assert.ok(!/자동으로 등록|정원 초과|🎯/.test(m[1]), '옛 안내가 남았다 :: ' + m[1]);
  assert.match(m[1], /정해진 시간 안에/);
});
test('L2-3 옛 방식 신청 창은 없다(결정 466 — 연락처 안내·예시 칸 자체가 없어졌다. 옛 「뒷자리 4~8자리」 안내도 그대로 없다)', () => {
  assert.ok(!/뒷자리 4~8자리/.test(RECRUIT));
  assert.ok(!/연락처 \(휴대폰 번호\)/.test(RECRUIT), '신청 창의 연락처 칸이 남아 있다');
});
test('L2-4 「오늘 마감」 한 가지 말 — 리본·사진 위·버튼 (금일 모집완료 · 오늘 모집 완료 · 오늘은 마감 · 오늘 참여 마감 폐기)', () => {
  const CC = loadCards();
  const dailyTick = CC.cardHtml(CARD.daily), dailyNoTick = CC.cardHtml(CARD.dailyNoTick), cut = CC.cardHtml(CARD.cut);
  for (const [k, h] of [['daily', dailyTick], ['daily(리본)', dailyNoTick], ['cut', cut]]) {
    assert.ok(!/금일 모집완료|오늘 모집 완료|오늘은 마감|오늘 참여 마감/.test(h), k + ' 옛 말 :: ' + (h.match(/금일 모집완료|오늘 모집 완료|오늘은 마감|오늘 참여 마감/) || [''])[0]);
  }
  assert.match(dailyTick, /<span class="ol">오늘 마감<\/span><span class="ot" data-camp-countdown/, '사진 위');
  assert.match(dailyTick, /<button[^>]*class="pbtn off"[^>]*>오늘 마감<\/button>/, '버튼');
  assert.match(dailyNoTick, /<span class="pt-ribbon done">오늘 마감<\/span>/, '리본');
  assert.match(cut, /<button[^>]*class="pbtn off"[^>]*>오늘 마감<\/button>/, '구매 마감 뒤 버튼');
  assert.match(cut, /진행 중인 분은 .*까지 제출/, '진행 중인 분 안내는 그대로');
  const i = CAMPAIGN.indexOf("jb.textContent = st==='open'");
  const detail = CAMPAIGN.slice(i, i + 700);
  assert.ok(i > -1 && !/오늘 참여 마감|오늘은 마감되었어요/.test(detail), '공고 화면 참여 전 버튼에 옛 말');
  assert.match(detail, /st==='cutoff' \? '오늘 마감'[\s\S]*st==='daily_done' \? '오늘 마감'/);
});
test('L2-5 「잔여 대기 중」 아래에 무엇을 기다리는지(자리가 나면 다시 열려요) — 영수증 카드 안내는 종전 그대로', () => {
  const CC = loadCards();
  const h = CC.cardHtml(CARD.full);
  assert.match(h, /<button[^>]*class="pbtn off"[^>]*>잔여 대기 중<\/button><div class="pnote">자리가 나면 다시 열려요<\/div>/);
  const rc = CC.cardHtml({ ...CARD.full, work_kind: 'receipt', stateReason: 'receipt_full' });
  assert.match(rc, /영수증이 모두 나갔어요/);
});

/* ═══ L3 숫자 ═══════════════════════════════════════════════════ */
test('L3-1 게이지 라벨은 늘 「오늘 모집」(오늘 숫자라는 말) — 「모집 현황」 폐기, 오늘 다 찬 카드는 「… 완료」 그대로', () => {
  const CC = loadCards();
  const open = CC.cardHtml(CARD.open), daily = CC.cardHtml(CARD.daily);
  assert.match(open, /<span class="pg-lb">오늘 모집<\/span><span class="pg-vl"><b>8<\/b> \/ 20명<\/span>/);
  assert.ok(!/모집 현황/.test(open + daily));
  assert.match(daily, /<span class="pg-lb">오늘 모집<\/span><span class="pg-vl"><b>20<\/b> \/ 20명 완료<\/span>/);
});
test('L3-2 홈 종류 탭 숫자 = 그 탭에 실제로 보이는 카드 수(맨 앞에 붙는 Q&A·종료·오늘 마감 카드 포함)', () => {
  const src = [fnSrc(INDEX, '_rcKindOf'), fnSrc(INDEX, '_rcTabCounts')].join('\n');
  assert.ok(fnSrc(INDEX, '_rcTabCounts'), '_rcTabCounts 없음');
  const sb = {}; vm.createContext(sb);
  vm.runInContext(src + '\nthis._rcKindOf=_rcKindOf;this._rcTabCounts=_rcTabCounts;', sb);
  const mk = (id, kind, extra) => ({ id, participation_mode: true, status: 'active', work_kind: kind, ...extra });
  const data = [
    ...Array.from({ length: 12 }, (_, i) => mk('r' + i, 'review')),
    mk('rc', 'review', { status: 'closed' }),              // 참여형 종료 → 홈이 안 그린다(센 적 없음)
    mk('rd', 'review', { state: 'daily_done' }),           // 오늘 마감 → 그린다 = 센다
    mk('re', 'review', { state: 'closed' }),               // 상태 closed 지만 status active → 그린다 = 센다
    mk('q1', 'qna'), mk('q2', 'qna'),
    mk('b1', 'blog'), mk('b2', 'blog'), mk('b3', 'blog'),
    { id: 'l1', status: 'active', work_kind: 'blog' },     // 옛 방식 active → 그린다
    { id: 'l2', status: 'closed', work_kind: 'blog' },     // 옛 방식 closed → 안 그린다
    { id: 'l3', status: 'draft', work_kind: 'review' },    // 안 그린다
  ];
  const got = sb._rcTabCounts(data);
  // 독립 계산: 홈이 각 탭에서 그리는 카드 = (참여형 비종료 중 그 탭에 보이는 것) + (옛 방식 active 중 그 탭 종류)
  const shown = (kind) => data.filter(c => (c.participation_mode && c.status !== 'closed' && (sb._rcKindOf(c) === kind || (kind === 'review' && sb._rcKindOf(c) === 'qna')))
    || (c.status === 'active' && !c.participation_mode && sb._rcKindOf(c) === kind)).length;
  assert.deepStrictEqual({ ...got }, { review: shown('review'), blog: shown('blog'), qna: shown('qna') });
  assert.strictEqual(got.review, 12 + 1 + 1 + 2, '리뷰 탭 = 리뷰 14 + 맨 앞 Q&A 2');
  assert.strictEqual(got.qna, 2); assert.strictEqual(got.blog, 4);
  assert.match(fnSrc(INDEX, '_renderRecruitPreview'), /_rcPaintKindTabs\(_rcTabCounts\(/);
});
test('L3-3 공유 목록 머리 숫자 = 「지금 참여 가능 N건」 — 품절 멈춤·오늘 구매마감·재참여 대기·종료를 세지 않는다', async () => {
  const a = RECRUIT.indexOf('<script>\n/* ═══'); const script = RECRUIT.slice(a + 8, RECRUIT.indexOf('</script>', a));
  const els = {};
  const mkEl = (id) => ({ id, style: {}, dataset: {}, className: '', _h: '', kids: [],
    set innerHTML(v) { this._h = String(v); this.kids = []; }, get innerHTML() { return this._h + this.kids.map(k => k._h || '').join(''); },
    set textContent(v) { this._h = String(v); }, get textContent() { return this._h; },
    appendChild(c) { this.kids.push(c); return c; }, setAttribute() {}, addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; },
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } } });
  for (const id of ['rcLoading', 'rcEmpty', 'rcError', 'rcList', 'rcActiveCount', 'rcToast']) els[id] = mkEl(id);
  const j = (id, state, extra) => ({ id, participation_mode: true, status: 'active', state, work_kind: '', ...extra });
  const data = [j('a', 'open'), j('b', 'open'), j('c', 'open', { soldoutPaused: true }), j('d', 'cutoff'), j('e', 'daily_done'),
    j('f', 'closed'), j('g', 'preopen'), j('h', 'open', { work_kind: 'qna' }),
    { id: 'L1', status: 'active', work_kind: '', max_slots: 5, current_slots: 1 }, { id: 'L2', status: 'active', work_kind: '', max_slots: 5, current_slots: 5 }];
  const ctx = {
    console, Promise, JSON, Math, Date, Object, Array, String, Number, Error, Set, Map, RegExp, URLSearchParams, AbortController,
    encodeURIComponent, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    API_BASE_URL: 'https://api.example', sessionStorage: { getItem: () => null, setItem() {} }, localStorage: { getItem: () => null },
    navigator: {}, scrollY: 0, scrollTo() {}, alert() {}, fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data }) }),
    document: { getElementById: (id) => els[id] || null, createElement: () => mkEl('x'), createDocumentFragment: () => Object.assign(mkEl('f'), { __frag: true }),
      querySelectorAll: () => [], querySelector: () => null, addEventListener() {} },
  };
  ctx.CampCards = {
    seedThumbs() {}, setServerNow() {}, qnaFirst: (l) => l, sortByAvailability: (l) => l, startTicker() {}, cardHtml: (c) => `<article data-camp-id="${c.id}"></article>`,
    reviewerNow: (c) => (c.state === 'open' ? (c.soldoutPaused ? 'paused' : 'join') : c.state),
  };
  ctx.window = ctx; vm.createContext(ctx);
  vm.runInContext([fnSrc(API, 'apiFriendlyErrorMessage'), fnSrc(API, 'legacyRecruitBlock')].join('\n'), ctx);
  vm.runInContext(script, ctx);
  await vm.runInContext('loadCampaigns()', ctx);
  for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r));
  const t = els.rcActiveCount.textContent;
  // 참여 가능 = a, b, h(Q&A — 리뷰 탭 맨 앞). ★ 결정 466: 옛 방식 L1(정원 여유)도 신청 창이 없어져 세지 않는다(L2 는 정원 참)
  assert.strictEqual(t, '지금 참여 가능 3건', '머리 숫자 :: ' + t);
});

/* ═══ L8 성능 ═══════════════════════════════════════════════════ */
test('L8-1 공유 목록: 존재하지 않는 구글 글꼴(Pretendard · 400)을 요청하지 않는다 + 글꼴 연결 선행(preconnect)', () => {
  assert.ok(!/fonts\.googleapis\.com\/css2\?family=Pretendard/.test(RECRUIT));
  assert.match(RECRUIT, /<link rel="preconnect" href="https:\/\/cdn\.jsdelivr\.net" crossorigin>/);
  assert.match(INDEX.slice(0, INDEX.indexOf('</head>')), /<link rel="preconnect" href="https:\/\/cdn\.jsdelivr\.net" crossorigin\s*\/?>/);
});
test('L8-2 글꼴 버전 고정 — toss-theme.css 의 Pretendard 는 @latest 가 아니라 @1.3.9(현재 latest 와 같은 파일)', () => {
  assert.ok(!/pretendard@latest/.test(TOSS));
  assert.match(TOSS, /@import url\('https:\/\/cdn\.jsdelivr\.net\/gh\/orioncactus\/pretendard@1\.3\.9\/dist\/web\/variable\/pretendardvariable-dynamic-subset\.min\.css'\)/);
});
test('L8-3 공유 목록: 직원 공고수정 창 전용 모듈(campaign-workdetail.js 43KB)은 직원 토큰이 있을 때만 받는다', () => {
  assert.ok(!/<script src="js\/campaign-workdetail\.js"><\/script>/.test(RECRUIT), '리뷰어에게도 항상 받는다');
  const head = RECRUIT.slice(0, RECRUIT.indexOf('</head>'));
  const m = /<script id="wd-staff-441">[^<]*campaign-workdetail\.js[^<]*<\/script>/.exec(head);
  assert.ok(m, '직원 조건부 로더 없음');
  // 실행: 직원 토큰이 있을 때만 script 를 단다
  const run = (store) => {
    const added = [];
    const sb = { sessionStorage: { getItem: (k) => store[k] || null }, localStorage: { getItem: () => null },
      document: { createElement: () => ({}), head: { appendChild: (s) => added.push(s.src) }, write: (s) => added.push(s) } };
    vm.runInNewContext(m[0].replace(/^<script[^>]*>|<\/script>$/g, ''), sb);
    return added;
  };
  assert.deepStrictEqual(run({}), [], '리뷰어: 받지 않는다');
  const staff = run({ admin_token: 'x' }); assert.ok(staff.length === 1 && /campaign-workdetail\.js/.test(String(staff[0])), '직원(admin_token): 받는다');
  const scoped = run({ rapp_camp_edit_token: 'x' }); assert.ok(scoped.length === 1, '공고수정 스코프 토큰: 받는다');
  assert.match(CARDS, /function _adminTok\(\)[\s\S]{0,400}admin_token[\s\S]{0,200}rapp_camp_edit_token/, '로더가 따라 쓰는 판정(_adminTok)과 같은 세 칸');
});
test('L8-4 사진(카드): decoding=async + 크기 힌트(width/height) + 지연 로딩 유지', () => {
  const CC = loadCards();
  const h = CC.cardHtml(CARD.open);
  const img = /<img class="pt-img"[^>]*>/.exec(h);
  assert.ok(img, 'img 없음');
  assert.match(img[0], /loading="lazy"/); assert.match(img[0], /decoding="async"/);
  assert.match(img[0], /width="400"/); assert.match(img[0], /height="400"/);
});
