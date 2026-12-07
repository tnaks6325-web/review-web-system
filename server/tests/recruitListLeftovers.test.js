/**
 * recruitListLeftovers.test.js — 결정 435 회귀가드 (모집안내 점검 L4 · L5)
 *
 *   L4. 공유용 공고 목록(recruit.html)도 로그인한 리뷰어에게는 홈과 같은 재참여 잠금을 보인다 —
 *       재참여 조회(my-repurchase-status · X-Reviewer-Token)를 하고 결과(c.repurchase)를 **정렬 전에** 붙인다
 *       (정렬·카드 판정 CampCards.reviewerNow 가 「재참여 대기」를 보고 아래로 보낸다 — 결정 432).
 *       · 로그인 기록이 없으면 요청 0 · 조회가 실패·지연(15초 제한)·401 이어도 목록은 바로 뜨고 그대로(fail-open)
 *       · 결과 도착 뒤 다시 그리기는 받아 둔 목록으로만(목록 재요청 0 · 카드 두 벌 0 · 서버 시계 그대로 — 결정 430)
 *   L5. 옛 방식(참여형 아님) 공고 카드 — 정원이 찼거나(current_slots ≥ max_slots) 서버가 「주말 미게시」 등
 *       열리지 않은 상태(state)를 보내면 [참여 신청하기] 대신 꺼진 버튼(「모집 종료」 / 서버 거절 문구).
 *       ★ 결정 466: 로그인 없는 신청 창을 걷어, 막히지 않은 옛 카드도 꺼진 「담당자에게 문의해 주세요」(홈은 카톡 링크가 있으면 링크 버튼).
 *       공유 목록·리뷰어 홈이 같은 함수(api.js legacyRecruitBlock)로 정한다.
 *
 * 방법: recruit.html 인라인 스크립트를 통째로 vm 에 올려 **원래 진입점**(loadCampaigns · setRecruitKind)을 가짜 fetch·DOM 으로
 *   돌리고(recruitListResilience 와 같은 틀), 홈은 index.html 의 `_renderRecruitPreview` 를 잘라 vm 에서 실제로 그린다.
 *   api.js 는 쓰는 함수(apiFriendlyErrorMessage · _getReviewerSession 묶음 · legacyRecruitBlock)를 잘라 같은 vm 에 올린다.
 * 실행: node --test tests/recruitListLeftovers.test.js
 */
'use strict';
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FRONT = path.resolve(__dirname, '..', '..', 'frontend');
const HTML = fs.readFileSync(path.join(FRONT, 'recruit.html'), 'utf8');
const INDEX = fs.readFileSync(path.join(FRONT, 'index.html'), 'utf8');
const API = fs.readFileSync(path.join(FRONT, 'api.js'), 'utf8');

function pageScript() {
  const a = HTML.indexOf('<script>\n/* ═══');
  assert.ok(a > -1, 'recruit.html 인라인 스크립트 시작 못 찾음');
  return HTML.slice(a + '<script>'.length, HTML.indexOf('</script>', a));
}
// 소스에서 `function name(` 부터 짝 맞는 `}` 까지 — 없으면 '' (옛 파일에서도 하네스가 죽지 않게)
function fnSrc(src, name) {
  const re = new RegExp('(?:async\\s+)?function ' + name.replace(/\$/g, '\\$') + '\\s*\\(');
  const m = re.exec(src);
  if (!m) return '';
  const i = m.index;
  let depth = 0; const j = src.indexOf('{', src.indexOf(')', i));
  for (let k = j; k < src.length; k++) { if (src[k] === '{') depth++; else if (src[k] === '}' && --depth === 0) return src.slice(i, k + 1); }
  return '';
}
function apiSrc() {
  return ["const _REVIEWER_AUTH_STORAGE_KEY = 'rapp_reviewer_auth';",
    fnSrc(API, 'apiFriendlyErrorMessage'), fnSrc(API, '_getReviewerSessionStore'), fnSrc(API, '_getReviewerSession'),
    fnSrc(API, 'legacyRecruitBlock')].join('\n');
}
function staticDiv(id) {
  const m = HTML.match(new RegExp('<div id="' + id + '"([^>]*)>([\\s\\S]*?)</div>'));
  if (!m) return null;
  return { hidden: /display\s*:\s*none/.test(m[1]), html: m[2] };
}
function mkEl(tag, id) {
  return {
    tagName: String(tag || 'div').toUpperCase(), id: id || '', style: {}, dataset: {}, className: '', disabled: false,
    _html: '', kids: [], __frag: false,
    set innerHTML(v) { this._html = String(v); this.kids = []; },
    get innerHTML() { return this._html + this.kids.map(k => k.outerHTML).join(''); },
    get outerHTML() { return this.__frag ? this.innerHTML : `<div class="${this.className}">${this.innerHTML}</div>`; },
    set textContent(v) { this._html = String(v).replace(/</g, '&lt;'); this.kids = []; },
    get textContent() { return this.innerHTML.replace(/<[^>]*>/g, ''); },
    appendChild(c) { if (c && c.__frag) { this.kids.push(...c.kids); c.kids = []; } else this.kids.push(c); return c; },
    remove() {}, setAttribute() {}, getAttribute() { return null; }, addEventListener() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
  };
}
function store(init) {
  return { _s: Object.assign({}, init || {}), getItem(k) { return Object.prototype.hasOwnProperty.call(this._s, k) ? this._s[k] : null; },
    setItem(k, v) { this._s[k] = String(v); }, removeItem(k) { delete this._s[k]; } };
}
// 정렬 흉내 = campaign-cards.js 규칙의 핵심만(재참여 잠금 카드는 아래로) — 정렬 시점에 c.repurchase 가 있었는지 기록한다
function cardsStub(ctx) {
  const locked = (c) => !!(c.repurchase && c.repurchase.status === 'locked');
  return {
    seedThumbs() {}, setServerNow(v) { (ctx.__clock = ctx.__clock || []).push(v); },
    sortByAvailability: (l) => { (ctx.__sortSaw = ctx.__sortSaw || []).push(l.map(c => c.id + (locked(c) ? ':wait' : ''))); return l.slice().sort((a, b) => locked(a) - locked(b)); },
    qnaFirst: (l) => l.slice(),
    cardHtml: (c) => `<article class="pcard" data-camp-id="${c.id}" data-now="${locked(c) ? 'repurchase_wait' : 'join'}"></article>`,
    startTicker() {},
  };
}

function makePage(fetchImpl, { local, session } = {}) {
  const els = {};
  for (const id of ['rcLoading', 'rcEmpty', 'rcError', 'rcList', 'rcActiveCount', 'rcPageTitle', 'rcFooter',
    'rcPaymentInfo', 'rcKakaoBtnMandu', 'rcKakaoBtnMango', 'rcToast']) {
    const s = staticDiv(id);
    const el = mkEl('div', id);
    if (s) { el._html = s.html; if (s.hidden) el.style.display = 'none'; }
    els[id] = el;
  }
  const timers = [];
  const calls = [];
  const ctx = {
    console, Promise, JSON, Math, Date, Object, Array, String, Number, Error, TypeError, Set, Map, RegExp, URLSearchParams,
    AbortController, DOMException, encodeURIComponent, decodeURIComponent,
    setTimeout: (fn, ms) => { const t = { fn, ms: Number(ms) || 0, cleared: false }; timers.push(t); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true; },
    setInterval: () => 0, clearInterval: () => {},
    API_BASE_URL: 'https://api.example',
    sessionStorage: store(session), localStorage: store(local),
    navigator: {},
    scrollY: 0, pageYOffset: 0, scrollTo() {},
    alert() {},
    fetch: (url, init) => { calls.push({ url: String(url), init: init || {} }); return ctx.__fetch(String(url), init || {}); },
    __fetch: fetchImpl,
    document: {
      title: '', getElementById: (id) => els[id] || null, createElement: (t) => mkEl(t),
      createDocumentFragment: () => Object.assign(mkEl('frag'), { __frag: true }),
      querySelectorAll: () => [], querySelector: () => null, addEventListener() {},
      body: mkEl('body'), documentElement: mkEl('html'),
    },
  };
  ctx.CampCards = cardsStub(ctx);
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(apiSrc(), ctx);
  vm.runInContext(pageScript(), ctx);
  const shown = (id) => els[id] && els[id].style.display !== 'none';
  const visibleText = () => ['rcLoading', 'rcEmpty', 'rcError', 'rcList'].filter(shown)
    .map(id => els[id].innerHTML.replace(/<[^>]*>/g, ' ')).join(' ').replace(/\s+/g, ' ').trim();
  const cards = () => (els.rcList.innerHTML.match(/data-camp-id="[^"]+" data-now="[^"]+"/g) || []).map(s => s.replace(/data-camp-id="([^"]+)" data-now="([^"]+)"/, '$1:$2'));
  const listCalls = () => calls.filter(c => /\/api\/campaign\/list/.test(c.url)).length;
  const repCalls = () => calls.filter(c => /\/api\/campaign\/my-repurchase-status/.test(c.url));
  return { ctx, els, timers, calls, shown, visibleText, cards, listCalls, repCalls, run: (code) => vm.runInContext(code, ctx) };
}

const flush = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
const jsonRes = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const SERVER_NOW = '2026-11-27T03:00:00.000Z';
const P = (id) => ({ id, participation_mode: true, status: 'active', state: 'open', work_kind: '' });
const DATA = [P('c_rep'), P('p1'), P('p2')];
const LOCKED = { c_rep: { status: 'locked', availableFrom: '2026-12-02T00:00:00+09:00', accounts: [] } };
const HOME_USER = { name: '김리뷰', phone8: '12345678', reviewerToken: 'tok-home', loginAt: 1 };
const LOGGED_IN = { local: { iad_reviewer_user: JSON.stringify(HOME_USER) } };

// URL 별 가짜 서버 — rep 는 함수(재참여 응답) 또는 undefined(오면 실패)
function server({ list = DATA, rep } = {}) {
  return (url, init) => {
    if (/\/api\/campaign\/list/.test(url)) return Promise.resolve(jsonRes(200, { ok: true, data: JSON.parse(JSON.stringify(list)), serverNow: SERVER_NOW }));
    if (/\/api\/campaign\/my-repurchase-status/.test(url)) return rep ? rep(url, init) : Promise.reject(new Error('예상 못 한 재참여 요청'));
    return Promise.reject(new TypeError('Failed to fetch'));
  };
}
const hang = (init) => new Promise((_, rej) => {
  const s = init && init.signal;
  if (s) s.addEventListener('abort', () => rej(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })));
});

/* ─────────────── L4 공유 목록 재참여 잠금 ─────────────── */

test('L4-a 로그인한 리뷰어: 재참여 조회(토큰 머리) → c_rep 「재참여 대기」 · 정렬이 그 재료를 보고 아래로', async () => {
  const pg = makePage(server({ rep: async () => jsonRes(200, { ok: true, status: LOCKED }) }), LOGGED_IN);
  pg.run('loadCampaigns()'); await flush();
  const rc = pg.repCalls();
  assert.strictEqual(rc.length, 1, '공유 목록이 로그인 리뷰어의 재참여 조회를 하지 않는다(홈과 다름) :: ' + JSON.stringify(pg.calls.map(c => c.url)));
  assert.match(rc[0].url, /my-repurchase-status\?ids=/);
  assert.deepStrictEqual(decodeURIComponent(rc[0].url.split('ids=')[1]).split(',').sort(), ['c_rep', 'p1', 'p2']);
  assert.strictEqual((rc[0].init.headers || {})['X-Reviewer-Token'], 'tok-home', '홈과 같은 인증(X-Reviewer-Token)');
  assert.ok(!/phone8=/.test(rc[0].url), '전화번호를 주소에 싣지 않는다');
  assert.deepStrictEqual(pg.cards(), ['p1:join', 'p2:join', 'c_rep:repurchase_wait'], '재참여 대기 카드가 아래로 가지 않음');
  const lastSort = pg.ctx.__sortSaw[pg.ctx.__sortSaw.length - 1];
  assert.ok(lastSort.includes('c_rep:wait'), '정렬 시점에 c.repurchase 가 없었다(정렬 뒤에 붙임) :: ' + lastSort.join(','));
  assert.strictEqual(pg.listCalls(), 1, '재참여 결과로 다시 그릴 때 목록을 또 부른다');
  assert.deepStrictEqual(pg.ctx.__clock, [SERVER_NOW], '재참여 결과로 다시 그릴 때 서버 시계를 다시 맞춘다(결정 430 P2)');
});

test('L4-a2 홈 신원에 열쇠가 없으면 같은 사람(이름+뒤8자리)의 공용 리뷰어 세션 열쇠를 쓴다 · 다른 사람이면 요청 0', async () => {
  const shared = { name: '김리뷰', phone8: '12345678', reviewerToken: 'tok-shared', expAt: Date.now() + 3600e3 };
  const pg = makePage(server({ rep: async () => jsonRes(200, { ok: true, status: LOCKED }) }),
    { local: { iad_reviewer_user: JSON.stringify({ name: '김리뷰', phone8: '12345678' }), rapp_reviewer_auth: JSON.stringify(shared) } });
  pg.run('loadCampaigns()'); await flush();
  assert.strictEqual(pg.repCalls().length, 1);
  assert.strictEqual(pg.repCalls()[0].init.headers['X-Reviewer-Token'], 'tok-shared');
  const other = makePage(server({}), { local: { iad_reviewer_user: JSON.stringify({ name: '김리뷰', phone8: '12345678' }),
    rapp_reviewer_auth: JSON.stringify(Object.assign({}, shared, { name: '박다른', phone8: '87654321' })) } });
  other.run('loadCampaigns()'); await flush();
  assert.strictEqual(other.repCalls().length, 0, '다른 사람의 열쇠로 묻는다');
  // 홈 신원 없이 공용 세션만(구매양식·공고 화면 로그인) — 홈이 그대로 이어받는 신원이라 같은 조회
  const onlyShared = makePage(server({ rep: async () => jsonRes(200, { ok: true, status: LOCKED }) }), { local: { rapp_reviewer_auth: JSON.stringify(shared) } });
  onlyShared.run('loadCampaigns()'); await flush();
  assert.strictEqual(onlyShared.repCalls().length, 1);
  assert.deepStrictEqual(onlyShared.cards(), ['p1:join', 'p2:join', 'c_rep:repurchase_wait']);
  // 만료된 공용 세션은 쓰지 않는다
  const expired = makePage(server({}), { local: { rapp_reviewer_auth: JSON.stringify(Object.assign({}, shared, { expAt: Date.now() - 1000 })) } });
  expired.run('loadCampaigns()'); await flush();
  assert.strictEqual(expired.repCalls().length, 0);
});

test('L4-b 로그인 기록이 없으면 재참여 요청 0 · 목록은 종전 그대로', async () => {
  const pg = makePage(server({}));
  pg.run('loadCampaigns()'); await flush();
  assert.strictEqual(pg.repCalls().length, 0);
  assert.deepStrictEqual(pg.cards(), ['c_rep:join', 'p1:join', 'p2:join']);
  pg.run("setRecruitKind('blog')"); pg.run("setRecruitKind('review')"); await flush();
  assert.strictEqual(pg.repCalls().length, 0);
  assert.strictEqual(pg.calls.length, 1, '로그인 안 한 방문자에게 요청이 늘었다 :: ' + pg.calls.map(c => c.url).join(' '));
});

test('L4-c 재참여 조회가 늦으면 목록은 기다리지 않고 뜬다 · 15초 제한으로 끊고 · 목록은 그대로(잠금 없이)', async () => {
  const pg = makePage(server({ rep: (u, init) => hang(init) }), LOGGED_IN);
  pg.run('loadCampaigns()'); await flush();
  assert.deepStrictEqual(pg.cards(), ['c_rep:join', 'p1:join', 'p2:join'], '재참여 조회를 기다리느라 목록이 안 뜸 :: ' + pg.visibleText());
  assert.strictEqual(pg.repCalls().length, 1);
  const t = pg.timers.filter(x => !x.cleared && x.ms > 0 && x.ms <= 15000);
  assert.ok(t.length >= 1, '재참여 조회에 시간 제한이 없다 :: ' + JSON.stringify(pg.timers.map(x => x.ms)));
  t.forEach(x => x.fn()); await flush();
  assert.deepStrictEqual(pg.cards(), ['c_rep:join', 'p1:join', 'p2:join'], '끊긴 뒤 목록이 비거나 바뀜');
  assert.ok(!/불러오지 못했/.test(pg.visibleText()), '부가 조회 실패를 목록 실패로 보임 :: ' + pg.visibleText());
});

test('L4-c2 재참여 조회 실패(500·끊김·401·ok:false) → 목록 그대로 · 실패 상자 없음 · 재시도 반복 없음', async () => {
  for (const [label, rep] of [
    ['500', async () => jsonRes(500, { ok: false, error: 'x' })],
    ['net', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['401', async () => jsonRes(401, { ok: false, code: 'REVIEWER_AUTH_INVALID' })],
    ['okfalse', async () => jsonRes(200, { ok: false })],
  ]) {
    const pg = makePage(server({ rep }), LOGGED_IN);
    pg.run('loadCampaigns()'); await flush();
    assert.deepStrictEqual(pg.cards(), ['c_rep:join', 'p1:join', 'p2:join'], label);
    assert.ok(!/불러오지 못했/.test(pg.visibleText()), label + ' :: ' + pg.visibleText());
    pg.run("setRecruitKind('blog')"); pg.run("setRecruitKind('review')"); await flush();
    assert.strictEqual(pg.repCalls().length, 1, label + ': 같은 분 안에 같은 조합을 또 묻는다(반복)');
    assert.strictEqual(pg.listCalls(), 1, label);
  }
});

test('L4-d 결과 도착 뒤 탭을 바꿔도 받아 둔 결과로 그린다(재요청 0 · 카드 두 벌 0) · 0일 전환이면 잠금이 풀린다', async () => {
  let status = LOCKED;
  const pg = makePage(server({ rep: async () => jsonRes(200, { ok: true, status }) }), LOGGED_IN);
  pg.run('loadCampaigns()'); await flush();
  pg.run("setRecruitKind('blog')"); pg.run("setRecruitKind('review')"); await flush();
  const got = pg.cards();
  assert.deepStrictEqual(got, ['p1:join', 'p2:join', 'c_rep:repurchase_wait']);
  assert.strictEqual(pg.repCalls().length, 1);
  assert.strictEqual(pg.listCalls(), 1);
  // 다음 분(키가 바뀜) 빈 응답 → 그 공고의 옛 잠금을 지운다(홈 결정 142 와 같은 교체)
  status = {};
  pg.run('_rcRepurchaseFetchKey = ""; loadCampaigns()'); await flush();
  assert.deepStrictEqual(pg.cards(), ['c_rep:join', 'p1:join', 'p2:join'], '빈 응답인데 옛 잠금이 남음');
});

/* ─────────────── L5 옛 방식 카드 ─────────────── */

const L = (o) => Object.assign({ id: 'l1', participation_mode: false, status: 'active', state: 'active', title: '옛 공고', work_kind: '' }, o);
const WEEKEND_MSG = '주말 미게시 · 12/1(월) 재개';
// 카드는 제목으로 찾는다(홈 카드엔 id 가 안 실린다 — 결정 466 로 신청칸 id 가 없어졌다)
const LEGACY_SET = [
  L({ id: 'l_open', title: 'T_l_open', max_slots: 10, current_slots: 3 }),
  L({ id: 'l_full', title: 'T_l_full', max_slots: 10, current_slots: 10 }),
  L({ id: 'l_wk', title: 'T_l_wk', max_slots: 10, current_slots: 1, state: 'weekend_unpublished', stateReason: 'weekend_unpublished', stateMessage: WEEKEND_MSG, closedKind: 'weekend' }),
  // 옛 서버(state 없음)에서도 정원은 본다
  L({ id: 'l_oldsrv_full', title: 'T_l_oldsrv_full', max_slots: 5, current_slots: 7, state: undefined }),
];

function recruitLegacyCard(pg, id) {
  // _buildCard 는 openApplyModal('<id>' …) 로 카드를 구분할 수 있다 — 꺼진 카드는 id 를 data 로 찾는다
  const html = pg.els.rcList.innerHTML;
  const parts = html.split('<div class="rc-card ').slice(1);
  return parts.find(p => p.includes(`data-legacy-id="${id}"`) || p.includes(`openApplyModal('${id}'`)) || '';
}

test('L5-a 공유 목록 옛 카드: 정원 찬 공고 = 꺼진 「모집 종료」 · 주말 미게시 = 꺼진 서버 거절 문구 · 열린 공고도 꺼진 「담당자에게 문의」(결정 466 — 신청 창 없음)', async () => {
  const pg = makePage(server({ list: LEGACY_SET }));
  pg.run('loadCampaigns()'); await flush();
  const open = recruitLegacyCard(pg, 'l_open');
  assert.ok(open, '열린 옛 카드를 못 찾음 :: ' + pg.els.rcList.innerHTML.slice(0, 600));
  assert.match(open, /<button[^>]*disabled[^>]*>[\s\S]*담당자에게 문의해 주세요/);
  assert.ok(!/참여 신청하기|openApplyModal|onclick/.test(open), '열린 옛 공고가 신청 창·눌림 버튼을 가졌다 :: ' + open);
  const full = recruitLegacyCard(pg, 'l_full');
  assert.ok(full, '정원 찬 카드를 못 찾음 :: ' + pg.els.rcList.innerHTML.slice(0, 600));
  assert.ok(!/참여 신청하기/.test(full), '정원 찬 옛 공고에 [참여 신청하기] :: ' + full);
  assert.ok(!/openApplyModal/.test(full), '정원 찬 옛 공고가 신청 창을 연다');
  assert.match(full, /<button[^>]*disabled[^>]*>[\s\S]*모집 종료/);
  const wk = recruitLegacyCard(pg, 'l_wk');
  assert.ok(wk && !/참여 신청하기|openApplyModal/.test(wk), '주말 미게시 옛 공고에 [참여 신청하기] :: ' + wk);
  assert.ok(wk.includes(WEEKEND_MSG), '서버 거절 문구(stateMessage)가 버튼에 없다 :: ' + wk);
  assert.match(wk, /<button[^>]*disabled/);
  const old = recruitLegacyCard(pg, 'l_oldsrv_full');
  assert.ok(old && /모집 종료/.test(old) && !/openApplyModal/.test(old), '옛 서버 모양(state 없음)에서도 정원은 본다 :: ' + old);
});

/* 홈 — index.html _renderRecruitPreview 를 잘라 실제로 그린다(옛 카드 갈래만 본다) */
function renderHome(data) {
  const els = { recruitPreviewList: mkEl('div', 'recruitPreviewList'), recruitPreviewList2: mkEl('div', 'recruitPreviewList2') };
  const ctx = {
    console, JSON, Math, Date, Object, Array, String, Number, Error, Set, Map, RegExp,
    document: { getElementById: (id) => els[id] || null, querySelectorAll: () => [] },
    _rcKind: 'review', _rcRepurchaseStatus: {},
    _rcKindOf: (c) => c && (c.work_kind === 'blog' || c.work_kind === 'qna') ? c.work_kind : 'review',
    _rcShown: () => true, _rcPaintKindTabs() {}, _rcTabCounts: () => ({}), _rcLoadRepurchaseStatus() {}, loadRecruitPreview() {},   // _rcTabCounts: 결정 441(L3) 탭 숫자 — 이 시험은 옛 카드 갈래만 본다
    escHtml: (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    _escAttrX: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(apiSrc(), ctx);
  const src = fnSrc(INDEX, '_renderRecruitPreview');
  assert.ok(src, 'index.html _renderRecruitPreview 없음');
  vm.runInContext(src, ctx);
  ctx.__json = { ok: true, data };
  vm.runInContext('_renderRecruitPreview(__json)', ctx);
  return els.recruitPreviewList.innerHTML;
}
function homeCard(html, id) {
  // 결정 466: 신청칸(rcForm_<id>)이 없어져 제목(T_<id>)으로 찾는다
  return html.split('<div class="rc-card"').slice(1).find(p => p.includes('>T_' + id + '<')) || '';
}

test('L5-b 리뷰어 홈 옛 카드: 정원 찬 공고 「모집 종료」(결정 454 — 「모집 마감」을 한 가지로) · 주말 미게시도 꺼진 서버 거절 문구 · 열린 공고(카톡 링크 없음)는 꺼진 「담당자에게 문의」 · 카톡 링크가 있으면 링크 버튼(결정 466)', () => {
  const html = renderHome(LEGACY_SET.concat([L({ id: 'l_chat', title: 'T_l_chat', max_slots: 10, current_slots: 2, chat_url: 'https://open.kakao.com/o/x' })]));
  assert.ok(!/렌더 실패/.test(html), html.slice(0, 300));
  const open = homeCard(html, 'l_open');
  assert.ok(open, '열린 옛 카드를 못 찾음 :: ' + html.slice(0, 400));
  assert.match(open, /<button class=\"rc-apply-btn rc-closed\" disabled>[\s\S]*담당자에게 문의해 주세요/);
  assert.ok(!/참여 신청하기|handleApplyClick|submitInlineApply|rc-inline-form/.test(open), '열린 옛 공고가 신청칸·눌림 버튼을 가졌다 :: ' + open);
  const chat = homeCard(html, 'l_chat');
  assert.match(chat, /class=\"rc-apply-btn rc-kakao\"[^>]*data-chat-url=\"https:\/\/open\.kakao\.com\/o\/x\"[^>]*onclick=\"handleApplyClick\(this\.dataset\.chatUrl\)\"/, '카톡 링크 버튼은 그대로 :: ' + chat);
  const full = homeCard(html, 'l_full');
  assert.match(full, /<button class=\"rc-apply-btn rc-closed\" disabled>[\s\S]*모집 종료/);
  assert.ok(!/참여 신청하기/.test(full));
  const wk = homeCard(html, 'l_wk');
  assert.ok(wk && !/참여 신청하기|handleApplyClick/.test(wk), '홈 주말 미게시 옛 공고에 [참여 신청하기] :: ' + wk);
  assert.ok(wk.includes(WEEKEND_MSG), '서버 거절 문구가 없다 :: ' + wk);
  assert.match(wk, /<button class=\"rc-apply-btn rc-closed\" disabled>/);
  assert.ok(!/>모집중</.test(wk), '주말 미게시인데 「모집중」 표시 :: ' + wk);
  assert.match(homeCard(html, 'l_oldsrv_full'), /모집 종료/);
});

test('L5-c 판정은 한 곳(api.js legacyRecruitBlock) — 두 화면이 그 함수를 부른다 · 순서는 신청 관문과 같다', () => {
  const ctx = {}; vm.createContext(ctx);
  vm.runInContext(apiSrc(), ctx);
  assert.strictEqual(typeof ctx.legacyRecruitBlock, 'function', 'api.js 에 legacyRecruitBlock 없음');
  const b = (o) => JSON.parse(JSON.stringify(ctx.legacyRecruitBlock(L(o))));
  assert.strictEqual(ctx.legacyRecruitBlock(L({ max_slots: 10, current_slots: 9 })), null);
  assert.strictEqual(ctx.legacyRecruitBlock(L({ max_slots: 0, current_slots: 99 })), null, '정원 0 = 제한 없음');
  assert.deepStrictEqual(b({ max_slots: 10, current_slots: 10 }), { kind: 'full', label: '모집 종료' });
  assert.deepStrictEqual(b({ state: 'weekend_unpublished', stateMessage: WEEKEND_MSG, max_slots: 1, current_slots: 1 }), { kind: 'weekend', label: WEEKEND_MSG }, '쉬는 날이 정원보다 먼저(관문 순서)');
  assert.deepStrictEqual(b({ state: 'weekend_unpublished', closedKind: 'holiday' }), { kind: 'weekend', label: '공휴일 미게시 · 다음 진행일 재개' });
  assert.deepStrictEqual(b({ state: 'closed', stateReason: 'archived' }), { kind: 'closed', label: '모집 종료' }, '보관(서버가 closed 로 덮음)');
  assert.deepStrictEqual(b({ status: 'closed', state: undefined }), { kind: 'closed', label: '모집 종료' });
  const rs = pageScript();
  assert.match(rs, /legacyRecruitBlock\(/, 'recruit.html 이 공용 판정을 부르지 않는다');
  const home = fnSrc(INDEX, '_renderRecruitPreview');
  assert.match(home, /legacyRecruitBlock\(/, 'index.html 이 공용 판정을 부르지 않는다');
});
