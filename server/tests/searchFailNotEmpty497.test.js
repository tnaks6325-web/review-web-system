'use strict';
/**
 * 결정 497(UI/UX 점검 2026-12-04 「중」 남은 것) — 리뷰제출 화면 참여 내역 검색이 실패하면 「불러오지 못했어요」 + [다시 검색].
 *   gasGet 은 끊김·시간 초과·서버 오류·로그인 만료에도 던지지 않고 {ok:false, error} 를 돌려준다 → 종전 doSearch 는 결과 배열이 없으니
 *   빈 목록으로 보고 「아직 참여 내역이 없습니다」를 띄우고 그 빈 결과를 5분 캐시에까지 넣었다(인터넷이 돌아와도 5분 동안 「없음」).
 *   던지는 갈래(catch)는 「GAS URL을 확인하거나…」·「❌ 검색 오류: <영어 원문>」 개발자 말이었다.
 * 실물 함수(doSearch · _doAdminSearch · _searchFailed · _showSearchFail · _searchFailReset · _showNoResult · _rvFail)를 잘라 vm 으로 돌린다.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { rvFailSrc } = require('./helpers/rvFailSandbox');

const SA = fs.readFileSync(path.resolve(__dirname, '..', '..', 'frontend', 'js', 'search-app.js'), 'utf8');
const API = fs.readFileSync(path.resolve(__dirname, '..', '..', 'frontend', 'api.js'), 'utf8');
// 실물 문장 조립(api.js apiFriendlyErrorMessage · API_ERROR_CODE_TEXT · apiFailReason · apiFailText) — 브라우저와 같은 답(사본 없음)
const API_PART = API.slice(API.indexOf('function apiFriendlyErrorMessage('), API.indexOf('function apiFailReason(')) + cutAny(API, 'apiFailReason') + '\n' + cutAny(API, 'apiFailText');
function cutAny(src, name) { const i = src.indexOf('function ' + name + '('); let d = 0, j = src.indexOf('{', i); for (; j < src.length; j++) { if (src[j] === '{') d++; else if (src[j] === '}' && --d === 0) break; } return src.slice(i, j + 1); }
function cut(src, name) {
  const i = src.search(new RegExp('(async )?function ' + name + '\\('));
  if (i < 0) throw new Error(name + ' 없음');
  let d = 0, j = src.indexOf('{', i);
  for (; j < src.length; j++) { if (src[j] === '{') d++; else if (src[j] === '}' && --d === 0) break; }
  return src.slice(i, j + 1);
}
const NAMES = ['doSearch', '_doAdminSearch', '_searchFailed', '_showSearchFail', '_searchFailReset', '_showNoResult'];

function makeCtx(gasGetImpl) {
  const els = new Map(); const log = { toasts: [], shown: [], hidden: [], cached: [] };
  const mk = (id) => {
    const el = { id, value: '', textContent: '', className: '', hidden: false, style: {}, innerHTML: '', _l: {}, children: [],
      addEventListener(t, f) { this._l[t] = f; }, after(n) { els.set(n.id, n); this.children.push(n); }, appendChild(n) { els.set(n.id, n); },
      querySelector(q) { return q === ':scope > i' && id === 'noResultView' ? get('noResultViewIcon') : null; }, focus() {} };
    return el;
  };
  const get = (id) => { if (!els.has(id)) els.set(id, mk(id)); return els.get(id); };
  get('noResultViewIcon').className = 'fas fa-clipboard-list';
  get('nameInput').value = '김예시';
  get('adminSearchInput').value = '김예시';
  const ctx = {
    console, log, els,
    document: { getElementById: (id) => (id === 'searchFailRetry' ? (els.get(id) || null) : get(id)), createElement: () => mk(''),
      querySelector: (q) => (q === '#noResultView > i' ? get('noResultViewIcon') : null) },
    _authState: { phone8: '12345678' }, APP_CONFIG: { GAS_WEB_APP_URL: 'http://x' },
    hide: (id) => log.hidden.push(id), show: (id) => log.shown.push(id),
    showToast: (m, k) => log.toasts.push([m, k]), startProgress() {}, stopProgress() {}, cancelAutoRetry() {}, _startAutoRetry() {},
    renderResults: (r) => { log.rendered = r; }, _getCachedSearch: () => null, _setCachedSearch: (k, v) => log.cached.push([k, v]),
    _isAdminSession: () => true, gasGet: gasGetImpl,
  };
  vm.createContext(ctx);
  vm.runInContext(API_PART + '\n' + rvFailSrc() + NAMES.map((n) => cut(SA, n)).join('\n') + '\nthis.doSearch=doSearch;this._doAdminSearch=_doAdminSearch;this._searchFailed=_searchFailed;', ctx);
  return ctx;
}
const searchOnly = (resp) => async (p) => { if (p.action === 'blacklist') return { isBlacklisted: false }; if (resp instanceof Error) throw resp; return resp; };

let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log('  ✓ ' + name); };

(async () => {
  await test('① 실패 판정 — 결과 배열이 없거나 ok:false 면 실패', async () => {
    const c = makeCtx(searchOnly({}));
    for (const d of [null, {}, { ok: false, error: 'x' }, { error: '인터넷 연결이 불안정해요.' }, { ok: false, results: [] }]) assert.strictEqual(c._searchFailed(d), true, JSON.stringify(d));
    for (const d of [{ results: [] }, { ok: true, results: [{ a: 1 }] }, { results: [], wasExpired: true }]) assert.strictEqual(c._searchFailed(d), false, JSON.stringify(d));
  });

  for (const [label, resp, word] of [
    ['인터넷 끊김', { ok: false, networkError: true, error: '인터넷 연결이 불안정해요. 잠시 후 다시 시도해 주세요.' }, '인터넷'],
    ['시간 초과', { ok: false, networkError: true, timeout: true, error: '요청 시간이 초과되었습니다.' }, '시간'],
    ['로그인 만료(401)', { ok: false, code: 'REVIEWER_SESSION_EXPIRED', error: '로그인 시간이 만료되었습니다. 다시 로그인해주세요.' }, '로그인'],
    ['서버 오류 응답', { ok: false, badResponse: true, httpStatus: 502, error: '서버에 일시적인 문제가 있어요. 잠시 후 다시 시도해 주세요.' }, '서버'],
    ['던진 오류(Failed to fetch)', new Error('Failed to fetch'), '인터넷'],
  ]) {
    await test('② ' + label + ' → 「불러오지 못했어요」 + [다시 검색] · 「없습니다」 아님 · 캐시 안 함 · 개발자 말 없음', async () => {
      const c = makeCtx(searchOnly(resp));
      await c.doSearch();
      const msg = c.els.get('noResultMsg').textContent, sub = c.els.get('noResultSub').textContent;
      assert.strictEqual(msg, '참여 내역을 불러오지 못했어요');
      assert.ok(!/없습니다/.test(msg + sub), '「없음」으로 위장');
      if (word) assert.ok(sub.includes(word), '이유 「' + sub + '」');
      assert.deepStrictEqual(c.log.cached, [], '실패를 캐시에 넣으면 5분 동안 「없음」');
      assert.ok(c.log.shown.includes('noResultView'));
      const btn = c.els.get('searchFailRetry'); assert.ok(btn && btn.hidden === false && /다시 검색/.test(btn.innerHTML));
      assert.strictEqual(c.els.get('noResultViewIcon').className, 'fas fa-exclamation-circle');
      const [t, kind] = c.log.toasts[c.log.toasts.length - 1];
      assert.strictEqual(kind, 'error'); assert.ok(/^참여 내역을 불러오지 못했어요/.test(t));
      assert.ok(!/GAS|❌|Failed to fetch|REVIEWER_/.test(t + msg + sub), '개발자 말: ' + t + ' / ' + sub);
    });
  }

  await test('③ [다시 검색] — 실패 표시를 걷고 같은 검색을 다시 · 성공하면 정상 「없음」/결과', async () => {
    let n = 0;
    const c = makeCtx(async (p) => { if (p.action === 'blacklist') return {}; n++; return n === 1 ? { ok: false, networkError: true, error: '인터넷 연결이 불안정해요.' } : { results: [] }; });
    await c.doSearch();
    const btn = c.els.get('searchFailRetry');
    await btn._l.click(); await new Promise((r) => setImmediate(r));
    assert.strictEqual(n, 2, '다시 검색했다');
    assert.strictEqual(c.els.get('noResultMsg').textContent, '아직 참여 내역이 없습니다');
    assert.strictEqual(btn.hidden, true, '정상 「없음」에서는 [다시 검색] 숨김');
    assert.strictEqual(c.els.get('noResultViewIcon').className, 'fas fa-clipboard-list');
    assert.strictEqual(c.log.cached.length, 1, '성공한 빈 결과만 캐시');
  });

  await test('④ 관리자 이름 검색도 같은 규칙 · [다시 검색]은 관리자 검색을 다시', async () => {
    let n = 0;
    const c = makeCtx(async () => { n++; return { ok: false, networkError: true, error: '인터넷 연결이 불안정해요.' }; });
    await c._doAdminSearch();
    assert.strictEqual(c.els.get('noResultMsg').textContent, '참여 내역을 불러오지 못했어요');
    assert.deepStrictEqual(c.log.cached, []);
    await c.els.get('searchFailRetry')._l.click(); await new Promise((r) => setImmediate(r));
    assert.strictEqual(n, 2);
  });

  await test('⑤ 개발자 말 문장이 화면 코드에 남지 않는다 · 꼬리표', async () => {
    assert.ok(!SA.includes('GAS URL을 확인하거나'), '「GAS URL을 확인하거나…」');
    assert.ok(!SA.includes('"❌ 검색 오류: "'), '「❌ 검색 오류: <원문>」');
    assert.ok(/js\/search-app\.js\?v=[^"]*-srchfail/.test(fs.readFileSync(path.resolve(__dirname, '..', '..', 'frontend', 'search.html'), 'utf8')));
  });

  console.log('searchFailNotEmpty497: ' + passed + ' passed');
})().catch((e) => { console.error(e); process.exit(1); });
