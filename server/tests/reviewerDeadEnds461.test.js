'use strict';
/**
 * reviewerDeadEnds461.test.js — 결정 461 회귀가드(리뷰어가 막히는 세 곳)
 * 실행: node tests/reviewerDeadEnds461.test.js
 *
 *  ① 구매양식 단축링크(search.html?r=코드)를 열지 못하면 알림창 뒤 **빈 화면**이었다
 *     → 화면 안 안내(없는 링크 = [홈으로 가기] / 연결·서버 문제 = [다시 시도]·[홈으로 가기]) · 알림창 0
 *  ② 리뷰 사진 올리기가 응답 없이 멈추면 「서버 처리 중… 100%」 창이 닫을 길 없이 최대 3분
 *     → 정한 시간이 지나면 [멈추고 다시 하기] · 누르면 요청을 끊고 cancelled 로 돌려준다 · 리뷰 제출은 그 뒤 남은 칸·건을 올리지 않는다
 *  ③ 내정보 [＋ 타계정 추가]를 눌러도 이름 칸이 하단 탭바 뒤에 숨었다 → 이름 칸을 화면 가운데로
 * 실제 함수 본문을 vm 으로 꺼내 실행한다(문자열만 보지 않는다).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FE = p => fs.readFileSync(path.resolve(__dirname, '../../frontend', p), 'utf8');
const SA = FE('js/search-app.js');
const API = FE('api.js');
const IDX = FE('index.html');

function grab(src, name) {
  let i = src.indexOf('\nfunction ' + name + '(');
  let pre = '';
  if (i < 0) { i = src.indexOf('\nasync function ' + name + '('); pre = ''; }
  assert.ok(i >= 0, name + ' 함수를 찾지 못했습니다');
  i += 1;
  let d = 0, started = false, j = src.indexOf('{', src.indexOf(')', i));
  for (; j < src.length; j++) {
    const c = src[j];
    if (c === '{') { d++; started = true; }
    else if (c === '}') { d--; if (started && d === 0) { j++; break; } }
  }
  return pre + src.slice(i, j);
}
function grabObj(src, decl) {   // `const _uploadProgress = { ... };`
  const i = src.indexOf(decl);
  assert.ok(i >= 0, decl + ' 를 찾지 못했습니다');
  let d = 0, j = src.indexOf('{', i);
  for (; j < src.length; j++) { if (src[j] === '{') d++; else if (src[j] === '}' && --d === 0) { j++; break; } }
  return src.slice(i, j) + ';';
}

let pass = 0;
async function t(name, fn) { await fn(); pass++; console.log('  ✓ ' + name); }
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));

/* ── 가짜 DOM(필요한 만큼) ── */
function fakeDom() {
  const byId = new Map();
  const body = { children: [], appendChild(n) { this.children.push(n); n.parent = this; if (n.id) byId.set(n.id, n); scan(n); } };
  function mk(tag) {
    return { tagName: tag, id: '', style: { cssText: '' }, attrs: {}, children: [], _html: '', onclick: null,
      setAttribute(k, v) { this.attrs[k] = v; }, remove() { byId.delete(this.id); if (this.parent) this.parent.children = this.parent.children.filter(x => x !== this); },
      set innerHTML(h) { this._html = h; }, get innerHTML() { return this._html; },
      querySelector(sel) { return byId.get(sel.replace('#', '')) || null; } };
  }
  // innerHTML 안의 id 붙은 버튼을 실제 노드로 만들어 둔다(onclick 을 걸 수 있게)
  function scan(n) {
    const re = /<(button|div)[^>]*id="([^"]+)"[^>]*>([^<]*)/g; let m;
    while ((m = re.exec(n._html || ''))) { const c = mk(m[1]); c.id = m[2]; c.text = m[3]; c.parent = n; byId.set(c.id, c); }
  }
  return { byId, body, document: { body, createElement: mk, getElementById: id => byId.get(id) || null,
    querySelectorAll: () => [] } };
}

(async () => {
  console.log('\n▶ 결정 461 — 리뷰어가 막히는 세 곳\n');

  console.log('① 구매양식 단축링크를 열지 못했을 때');
  function linkBox(fetchImpl) {
    const D = fakeDom();
    const loading = { style: { display: 'none' } }, loadingText = { textContent: '' };
    D.byId.set('loadingOverlay', loading); D.byId.set('loadingText', loadingText);
    const alerts = [], nav = [];
    let search = '?r=ABC123';
    const sb = {
      console, URLSearchParams, setTimeout, clearTimeout, AbortController, Promise, JSON,
      document: D.document, alert: m => alerts.push(m), fetch: fetchImpl,
      API_BASE_URL: 'http://api', BOOTSTRAP_GAS_URL: '', localStorage: { getItem: () => null },
      _jsonpGet: () => Promise.reject(new Error('no gas')),
      history: { replaceState: (a, b, u) => { search = u.slice(u.indexOf('?')); } },
      // 성공 뒤 다시 부를 때(?s=…)는 로그인 화면 갈래로 간다 — 그 갈래가 부르는 것만 흉내
      _EMBED_CTX: null, _PREVIEW_MODE: false, APP_CONFIG: {}, _loadAuthSession: () => null,
      showScreen() {}, _switchAuthTab() {}, _embedPost() {}, showToast() {},
      _ofFramePlace: () => false,   // 화면 고정 창 공용 자리잡기(틀 밖 = 무동작)
    };
    Object.defineProperty(sb, 'location', { value: { get search() { return search; }, pathname: '/search.html', set href(v) { nav.push(v); } } });
    sb.window = sb;
    vm.createContext(sb);
    vm.runInContext([grab(SA, '_shortLinkFailHide'), grab(SA, '_shortLinkFailShow'), grab(SA, 'initOrderFormMode')].join('\n'), sb);
    return { sb, D, alerts, nav, loading, get search() { return search; } };
  }
  const resp = (status, body) => Promise.resolve({ ok: status < 400, status, json: async () => body });

  await t('없는 코드(서버: error) → 「링크를 열 수 없어요」 + [홈으로 가기]만 · 알림창 0 · 빈 화면 아님', async () => {
    const b = linkBox(() => resp(200, { error: '유효하지 않은 코드입니다.' }));
    assert.strictEqual(vm.runInContext('initOrderFormMode()', b.sb), true);
    await tick(5);
    const box = b.D.byId.get('shortLinkFail');
    assert.ok(box, '안내 화면이 있어야 한다');
    assert.ok(box.innerHTML.includes('링크를 열 수 없어요') && box.innerHTML.includes('새 링크'), box.innerHTML);
    assert.ok(!box.innerHTML.includes('유효하지 않은 코드'), '서버 원문을 싣지 않는다');
    assert.ok(!b.D.byId.get('shortLinkRetry'), '없는 링크는 다시 시도해도 같다 — [다시 시도] 없음');
    assert.deepStrictEqual(b.alerts, []);
    assert.strictEqual(b.loading.style.display, 'none');
    b.D.byId.get('shortLinkHome').onclick();
    assert.deepStrictEqual(b.nav, ['/']);
  });
  await t('연결 끊김 → 「링크를 확인하지 못했어요」 + [다시 시도]·[홈으로 가기] · 영어 원문 없음', async () => {
    const b = linkBox(() => Promise.reject(new TypeError('Failed to fetch')));
    vm.runInContext('initOrderFormMode()', b.sb);
    await tick(5);
    const box = b.D.byId.get('shortLinkFail');
    assert.ok(box && box.innerHTML.includes('링크를 확인하지 못했어요') && !/Failed to fetch/.test(box.innerHTML));
    assert.ok(b.D.byId.get('shortLinkRetry') && b.D.byId.get('shortLinkHome'));
    assert.deepStrictEqual(b.alerts, []);
  });
  await t('서버 오류(502·JSON 아님)는 「없는 링크」가 아니라 [다시 시도] 쪽', async () => {
    const b = linkBox(() => Promise.resolve({ ok: false, status: 502, json: () => Promise.reject(new SyntaxError("Unexpected token '<'")) }));
    vm.runInContext('initOrderFormMode()', b.sb);
    await tick(5);
    assert.ok(b.D.byId.get('shortLinkRetry'), '[다시 시도]가 있어야 한다');
  });
  await t('[다시 시도] → 안내를 치우고 다시 확인 → 이번엔 성공하면 링크를 풀어 폼 갈래로 들어간다', async () => {
    let n = 0;
    const b = linkBox(() => (++n === 1 ? Promise.reject(new TypeError('Failed to fetch')) : resp(200, { success: true, s: 'S1', t: 'T1', d: '상품' })));
    vm.runInContext('initOrderFormMode()', b.sb);
    await tick(5);
    b.D.byId.get('shortLinkRetry').onclick();
    assert.ok(!b.D.byId.get('shortLinkFail'), '누르면 안내가 치워진다');
    await tick(5);
    assert.strictEqual(n, 2);
    assert.ok(!b.D.byId.get('shortLinkFail'));
    assert.ok(/\?s=S1/.test(b.search), '복원된 주소로 바뀐다: ' + b.search);
  });
  await t('응답이 안 오면 15초 제한으로 끊는다(무한 「링크 확인 중…」 없음)', async () => {
    assert.ok(/setTimeout\(\(\) => \{ try \{ ctl\.abort\(\); \} catch \(_\) \{\} \}, 15000\)/.test(grab(SA, 'initOrderFormMode')));
  });
  await t('정적: 단축링크 갈래에 alert 가 남지 않았다', async () => {
    const body = grab(SA, 'initOrderFormMode');
    const shortPart = body.slice(0, body.indexOf('// ★ 단축키(s/g/t/d/rd)'));
    assert.ok(!/alert\(/.test(shortPart));
  });

  console.log('\n② 사진 올리기가 멈췄을 때 [멈추고 다시 하기]');
  function upBox() {
    const D = fakeDom();
    const xhrs = [];
    class FakeXHR {
      constructor() { this.upload = {}; this.headers = {}; xhrs.push(this); }
      open() {} setRequestHeader(k, v) { this.headers[k] = v; }
      send() {}   // 응답 없음(멈춤)
      abort() { if (this.onabort) this.onabort(); }
    }
    const toasts = [];
    const sb = { console, JSON, Math, Number, setTimeout, clearTimeout, Promise, document: D.document,
      XMLHttpRequest: FakeXHR, API_BASE_URL: 'http://api', _getAuthHeaders: () => ({}),
      showToast: m => toasts.push(m) };
    vm.createContext(sb);
    const ACTION_MAP = API.slice(API.indexOf('const _ACTION_MAP'), API.indexOf('};', API.indexOf('const _ACTION_MAP')) + 2);
    vm.runInContext([ACTION_MAP, grabObj(API, 'const _uploadProgress = {'), grab(API, '_apiToast'), grab(API, '_xhrPost'), grab(API, 'gasPostUpload'),
      'this._uploadProgress=_uploadProgress;'].join('\n'), sb);
    return { sb, D, xhrs, toasts };
  }
  await t('정한 시간 전엔 버튼 없음 → 지나면 [멈추고 다시 하기] → 누르면 끊고 cancelled 로 돌려준다 · 창은 닫힌다', async () => {
    const u = upBox();
    const pr = vm.runInContext("gasPostUpload({ action: 'uploadReviewImage', files: [] }, 180000, { quiet: true, cancelAfterMs: 30 })", u.sb);
    await tick(5);
    const btn = u.D.byId.get('_upCancel');
    assert.ok(btn, '버튼 자리는 있다');
    assert.strictEqual(btn.style.display, 'none', '처음엔 숨김');
    await tick(60);
    assert.strictEqual(btn.style.display, 'block', '정한 시간이 지나면 보인다');
    assert.ok(/멈춘 뒤 다시 눌러도 사진은 그대로/.test(u.D.byId.get('_upHint').textContent));
    btn.onclick();
    const r = JSON.parse(JSON.stringify(await pr));
    assert.strictEqual(r.ok, false); assert.strictEqual(r.cancelled, true); assert.strictEqual(r.networkError, true);
    assert.ok(/멈췄어요/.test(r.error) && !/네트워크/.test(r.error), r.error);
    assert.strictEqual(u.D.byId.get('_apiUploadProgress').style.display, 'none');
    assert.strictEqual(btn.style.display, 'none');
    assert.deepStrictEqual(u.toasts, [], 'quiet 면 도구 토스트 없음');
  });
  await t('cancelAfterMs 를 안 주면 종전 그대로 — 아무리 기다려도 버튼이 안 나온다', async () => {
    const u = upBox();
    vm.runInContext("gasPostUpload({ action: 'uploadOrderImage' }, 180000)", u.sb);
    await tick(60);
    assert.strictEqual(u.D.byId.get('_upCancel').style.display, 'none');
  });
  await t('다음 업로드 창이 앞 업로드의 버튼·타이머를 물려받지 않는다', async () => {
    const u = upBox();
    vm.runInContext("gasPostUpload({ action: 'uploadReviewImage' }, 180000, { cancelAfterMs: 30 })", u.sb);
    await tick(5);
    u.xhrs[0].onload = u.xhrs[0].onload;   // 그대로 둔 채
    u.xhrs[0].responseText = '{"ok":true}'; u.xhrs[0].status = 200; u.xhrs[0].onload();
    await tick(5);
    vm.runInContext("gasPostUpload({ action: 'uploadOrderImage' }, 180000)", u.sb);
    await tick(60);
    assert.strictEqual(u.D.byId.get('_upCancel').style.display, 'none');
  });
  await t('리뷰 제출 실패 문구 — 멈춤은 「인터넷 불안정」이 아니라 「멈췄어요 · 다시 눌러 주세요」', async () => {
    const sb = { console, Error, String, Number, apiFriendlyErrorMessage: undefined };
    vm.createContext(sb);
    vm.runInContext(grab(SA, '_rvFailReason') + '\n' + grab(SA, '_rvFailErr'), sb);
    const e = vm.runInContext("_rvFailErr({ ok:false, networkError:true, cancelled:true, _transport:true, error:'사진 올리기를 멈췄어요. 다시 눌러 주세요.' }, 'x')", sb);
    assert.strictEqual(e.message, '사진 올리기를 멈췄어요. 다시 눌러 주세요.');
    assert.strictEqual(e.rvCancelled, true);
    const n = vm.runInContext("_rvFailErr({ ok:false, networkError:true, _transport:true, error:'업로드가 중단되었습니다.' }, 'x')", sb);
    assert.ok(/인터넷/.test(n.message) && !n.rvCancelled, '진짜 끊김은 종전 문구');
  });
  await t('리뷰 제출 두 길 모두 20초 뒤 [멈추고 다시 하기]를 켜고, 멈추면 남은 칸·건을 올리지 않는다', async () => {
    const slots = grab(SA, '_submitReviewSlots'), single = grab(SA, 'submitReview');
    for (const [n, b] of [['_submitReviewSlots', slots], ['submitReview', single]]) {
      assert.ok(/uploadReviewImage[\s\S]*?\}, 180000, \{ quiet: true, cancelAfterMs: 20000 \}\)/.test(b), n + ' 가 멈춤 버튼을 켠다');
    }
    assert.ok(/if \(slotErr && slotErr\.rvCancelled\) \{ uploadErrors\.cancelled = why; break; \}/.test(slots));
    assert.ok(/if \(uploadErrors\.cancelled\) \{[\s\S]{0,200}_rvFailNoticeShow\(btn, "제출을 멈췄어요"[\s\S]{0,120}return;/.test(slots), '멈추면 제출 기록을 남기지 않는다');
    assert.ok(slots.indexOf('if (uploadErrors.cancelled)') < slots.indexOf('action:       "submitReview"'), '제출 기록보다 앞에서 멈춘다');
    assert.ok(/if \(itemErr && itemErr\.rvCancelled\) \{[\s\S]{0,400}break;/.test(single), '여러 건 제출도 멈추면 남은 건을 올리지 않는다');
    assert.ok(/cancelled: !!\(itemErr && itemErr\.rvCancelled\)/.test(single) && /errors\[0\] && errors\[0\]\.cancelled \? "제출을 멈췄어요" : "제출되지 않았어요"/.test(single), '한 건 제출도 멈춤이면 제목이 「제출을 멈췄어요」');
  });

  console.log('\n③ 타계정 추가·수정 칸이 하단 탭바 뒤에 숨지 않는다');
  for (const [label, src] of [['리뷰어 홈(index.html)', IDX], ['리뷰 제출 화면(search-app.js)', SA]]) {
    await t(label + ' — 이름 칸을 화면 가운데로(스크롤) + 포커스는 스크롤 없이', async () => {
      const calls = [];
      const inp = { focus(o) { calls.push(['focus', JSON.parse(JSON.stringify(o || null))]); }, scrollIntoView(o) { calls.push(['scroll', JSON.parse(JSON.stringify(o))]); } };
      const sb = { document: { getElementById: id => (id === 'inlineSubName' ? inp : null) } };
      vm.createContext(sb);
      vm.runInContext(grab(src, '_inlineSubFormReveal'), sb);
      vm.runInContext('_inlineSubFormReveal()', sb);
      assert.deepStrictEqual(calls, [['focus', { preventScroll: true }], ['scroll', { behavior: 'smooth', block: 'center' }]]);
      for (const f of ['toggleInlineSubForm', 'editInlineSubAccount']) {
        const b = grab(src, f);
        assert.ok(/form\.style\.display = "";\s*_inlineSubFormReveal\(\);\s*\}$/.test(b), f + ' 가 폼을 연 뒤 이름 칸을 보이게 한다');
      }
    });
  }

  console.log(`\n✅ ${pass}건 통과\n`);
})().catch(e => { console.error(e); process.exit(1); });
