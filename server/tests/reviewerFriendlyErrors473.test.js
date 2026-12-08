'use strict';
/**
 * 결정 473(UI/UX 점검 2-다) — 리뷰어 화면 실패 안내 한 벌.
 *   ① 문장: api.js apiFailText(…, {code:false}) — 원래 코드 숨김 · 이유 없으면 「잠시 후 다시 시도해 주세요」
 *   ② 실패 창 한 벌 api.js apiErrorDialog — 가운데 · [확인] 하나 · 눌러야만 닫힘 · 같은 문장 한 번만 · 포커스 안 빼앗음 · 키 캡처
 *   ③ 화면마다 알림 함수의 「실패」 갈래가 그 창으로(홈 showToast(m,true) · 리뷰 제출 showToast(m,'error')·showCenterAlert · 공고 toast(m,true))
 *   ④ 원문(e.message · res.error)을 「❌ 오류: 원문」으로 붙여 띄우는 자리 0
 *   ⑤ 글로 적힌 실패 알림(「…실패」「…못했어요」)이 검은 알림으로 남지 않는다(홈·공고)
 *   ⑥ 알림은 화면 한가운데(홈·리뷰 제출·공고·모집) · 틀 안이면 보이는 자리의 한가운데
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FE = path.resolve(__dirname, '..', '..', 'frontend');
const read = (p) => fs.readFileSync(path.join(FE, p), 'utf8');
const API = read('api.js');
const IX = read('index.html');
const SA = read('js/search-app.js');
const CP = read('campaign.html');
const RC = read('recruit.html');
const CSS = read('css/search.css');
const RCS = read('js/reviewer-cs.js');

function cut(src, name) {
  const i = src.indexOf('function ' + name + '(');
  assert.ok(i >= 0, name + ' 없음');
  let d = 0, j = src.indexOf('{', i);
  for (; j < src.length; j++) { if (src[j] === '{') d++; else if (src[j] === '}' && --d === 0) break; }
  return src.slice(i, j + 1);
}
const noComments = (s) => s.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');

let passed = 0;
const t = (name, fn) => { fn(); passed++; console.log('  ✓ ' + name); };

t('① 리뷰어 문장 — 원래 코드 숨김 · 이유 없으면 다시 시도 안내 · 직원 문장은 그대로', () => {
  const a = API.indexOf('function apiFriendlyErrorMessage(');
  const c = {}; vm.createContext(c);
  vm.runInContext(API.slice(a, API.indexOf('function apiFailReason(')) + cut(API, 'apiFailReason') + cut(API, 'apiFailText') + ';this.T=apiFailText;', c);
  const R = (p, s, f) => c.T(p, s, f, { code: false });
  assert.strictEqual(R('저장하지 못했어요', new Error('HTTP 500')), '저장하지 못했어요 — 서버에 일시적인 문제가 있어요. 잠시 후 다시 시도해 주세요.');
  assert.strictEqual(R('저장하지 못했어요', new TypeError('Failed to fetch')), '저장하지 못했어요 — 인터넷 연결이 불안정해요. 잠시 후 다시 시도해 주세요.');
  assert.strictEqual(R('저장하지 못했어요', { error: 'mystery_code' }), '저장하지 못했어요 — 잠시 후 다시 시도해 주세요.', '모르는 코드는 숨기고 다시 시도 안내');
  assert.strictEqual(R('삭제하지 못했어요', { error: '이미 지워진 정보예요' }), '삭제하지 못했어요 — 이미 지워진 정보예요');
  assert.strictEqual(R('', new Error('Cannot read properties of undefined'), '참여 명의를 확인하지 못했습니다.'), '참여 명의를 확인하지 못했습니다.');
  assert.ok(!/\((?:HTTP|row_|mystery)/.test(R('저장하지 못했어요', new Error('HTTP 404'))), '코드가 보인다');
  assert.strictEqual(c.T('저장 실패', new Error('HTTP 500')), '저장 실패 — 서버에 일시적인 문제가 있어요. 잠시 후 다시 시도해 주세요. (HTTP 500)', '직원 문장(코드 작게)은 그대로');
});

t('② 실패 창 한 벌 apiErrorDialog — 가운데 · [확인] 하나 · 눌러야만 닫힘 · 같은 문장 한 번 · 포커스·키', () => {
  const dlg = cut(API, 'apiErrorDialog'), open = cut(API, '_apiErrDlgOpen'), key = cut(API, '_apiErrDlgKey'), css = cut(API, '_apiErrDlgStyle');
  assert.ok(/\.apierr\{position:fixed;inset:0;z-index:100500;display:flex;align-items:center;justify-content:center/.test(css), '화면 한가운데 · 열린 창 위');
  assert.ok(/opacity:0;transition:opacity \.2s ease;pointer-events:none/.test(css) && /\.apierr\.show\{opacity:1;pointer-events:auto\}/.test(css), '부드럽게 · 사라지는 동안 클릭 안 막음');
  assert.ok(/prefers-reduced-motion:reduce/.test(css), '움직임 줄이기');
  assert.strictEqual((open.match(/<button/g) || []).length, 1, '단추는 [확인] 하나(사용자 확정 가1)');
  assert.ok(!/복사/.test(open), '복사 단추 없음');
  assert.ok(/\.textContent = title/.test(open) && /\.textContent = body/.test(open), '글은 textContent 로만');
  assert.ok(!/setTimeout\([^)]*_apiErrDlgClose/.test(API) && !/addEventListener\('click'[^)]*close/i.test(open), '시간·바깥 누름으로 닫지 않는다');
  assert.ok(/ok\.addEventListener\('mousedown', \(e\) => e\.preventDefault\(\)\)/.test(open), '단추가 뒤 입력칸 포커스를 빼앗지 않는다');
  assert.ok(/a\.matches\('input,textarea,select,\[contenteditable="true"\]'\)\)\) ok\.focus/.test(open), '입력칸에 있으면 포커스 그대로');
  assert.ok(/window\.addEventListener\('keydown', _apiErrDlgKey, true\)/.test(open) && !/focusin/.test(API), '키는 window 캡처 · focusin 되돌리기 없음');
  assert.ok(/\(!cur\._closing && cur\._text === text\) \|\| _API_ERRDLG_Q\.some\(\(q\) => q\.text === text\)\) return;/.test(dlg), '같은 문장은 한 번만');
  assert.ok(/opts\.place\(ov\)/.test(open), '틀 안 자리 맞춤 훅');
  // 리뷰 지적(P2) — 닫히는 0.2초 사이에 온 실패도 줄을 선다(창 두 개 · 덮개 두 겹 금지) · 긴 문장은 창 안에서 넘겨 본다([확인]이 화면 밖으로 안 나감)
  {
    const D = {}; vm.createContext(D);
    vm.runInContext('const _API_ERRDLG_Q = [];' + dlg + ';this.d=apiErrorDialog;this.q=_API_ERRDLG_Q;', D);
    let opened = 0; D._apiErrDlgOpen = () => { opened++; }; D._apiErrDlgMore = () => {};
    const cur = { _closing: true, _text: '앞 오류' }; D.document = { getElementById: () => cur };
    D.d('새 오류'); assert.strictEqual(opened, 0, '닫히는 중인 창이 있는데 새 창을 바로 띄웠다'); assert.strictEqual(D.q.length, 1, '닫히는 중에 온 실패가 줄에 서지 않았다');
    D.d('새 오류'); assert.strictEqual(D.q.length, 1, '같은 문장이 줄에 두 번');
    cur._closing = false; D.d('앞 오류'); assert.strictEqual(D.q.length, 1, '지금 보이는 것과 같은 문장');
    D.document = { getElementById: () => null }; D.d('다른 오류'); assert.strictEqual(opened, 1);
  }
  assert.ok(/\.apierr-card\{[^}]*max-height:100%;[^}]*display:flex;flex-direction:column/.test(css) && /\.apierr-m\{[^}]*overflow-y:auto;[^}]*min-height:0/.test(css) && /\.apierr-ok\{[^}]*flex:none/.test(css), '긴 문장은 설명 칸 안에서 넘겨 보고 [확인]은 늘 보인다');
  // 키 동작 vm
  const K = {}; vm.createContext(K); vm.runInContext(key + ';this.k=_apiErrDlgKey;', K);
  let closed = 0; const ov = { _closing: false, querySelector: () => ({ focus() {} }) };
  K.document = { getElementById: () => ov }; K._apiErrDlgClose = () => { closed++; };
  const ev = (k, x) => Object.assign({ key: k, keyCode: 0, isComposing: false, repeat: false, s: 0, p: 0, stopPropagation() { this.s++; }, stopImmediatePropagation() { this.s++; }, preventDefault() { this.p++; } }, x || {});
  let e = ev('Enter'); K.k(e); assert.ok(closed === 1 && e.s && e.p, 'Enter = 확인 · 뒤로 안 샘');
  e = ev('Escape'); K.k(e); assert.ok(closed === 1 && e.s && e.p, 'Esc 는 막기만');
  e = ev('a'); K.k(e); assert.ok(e.s && e.p, '글자도 뒤로 안 샘');
  e = ev('Enter', { isComposing: true }); K.k(e); assert.ok(!e.s, '한글 조합 중은 그대로');
});

t('③ 화면마다 알림의 실패 갈래 → 실패 창 한 벌', () => {
  assert.ok(/function showToast\(msg, isErr\) \{\s*\/\/[^\n]*\n\s*if \(isErr === true && typeof apiErrorDialog === 'function'\) \{ apiErrorDialog\(/.test(IX), '홈 showToast(m, true)');
  assert.ok(/if \(kind === "error" && typeof apiErrorDialog === "function"\) \{ apiErrorDialog\(String\(msg == null \? "" : msg\), \{ place: _ofFramePlace \}\); return; \}/.test(SA), '리뷰 제출 showToast(m, error) · 틀 안 자리');
  assert.ok(/function showCenterAlert[\s\S]{0,700}apiErrorDialog\(text, \{ place: _ofFramePlace \}\)/.test(SA) && /tp\.content\.textContent/.test(SA), '리뷰 제출 가운데 알림도 같은 창(HTML 조각은 글자만)');
  assert.ok(/function toast\(msg, isErr\)\{\s*if\(isErr === true && typeof apiErrorDialog === 'function'\)\{ apiErrorDialog\(/.test(CP), '공고 toast(m, true)');
  assert.ok(/function _rvErrAlert\(m\) \{ if \(typeof apiErrorDialog === 'function'\) apiErrorDialog\(m\); else alert\(m\); \}/.test(IX), '홈 실패 alert → 창');
  for (const [name, src] of [['홈', IX], ['리뷰 제출', SA], ['공고', CP]]) {
    const body = cut(src, '_rvFail');
    assert.ok(/apiFailText\(p, src, fb, \{ ?code: ?false ?\}\)/.test(body), name + ' 문장은 한 벌(코드 숨김)');
  }
});

t('④ 원문을 「❌ 오류: 원문」처럼 붙여 띄우는 자리 0', () => {
  const bad = [];
  for (const [f, src] of [['index.html', IX], ['js/search-app.js', SA], ['campaign.html', CP], ['js/reviewer-cs.js', RCS]]) {
    noComments(src).split('\n').forEach((l, i) => {
      if (!/\b(?:e\d?|err|error)\.message\b|\bres\??\.error\b/.test(l)) return;
      if (/_rvFail\(|console\.|throw |friendlyErr\(|_rhErrMsg\(|apiFriendlyErrorMessage/.test(l)) return;
      if (/(?:showToast|toast|showCenterAlert|_showRegErr|_showCardAiError)\(|innerHTML\s*=|textContent\s*=/.test(l)) bad.push(f + ' ' + l.trim().slice(0, 100));
    });
  }
  assert.deepStrictEqual(bad, []);
  assert.ok(!/"❌ 오류: "|'❌ 오류: '/.test(IX + SA), '「❌ 오류:」 접두 0');
});

t('⑤ 글로 적힌 실패 알림이 검은 알림으로 남지 않는다(홈·공고)', () => {
  const left = [];
  for (const [name, src, fn] of [['홈', IX, 'showToast'], ['공고', CP, 'toast']]) {
    const re = new RegExp('(?<![\\w.])' + fn + '\\(([^;\\n]{0,260})', 'g'); let m;
    while ((m = re.exec(src))) {
      const a = m[1];
      if (/^msg[,)]/.test(a) || /^msg, isErr/.test(a)) continue;
      if (/실패|못했|오류|거부|에러/.test(a) && !/성공|완료|저장됨|복사했|확인됐/.test(a) && !/, true\)\s*$|, true\)/.test(a)) left.push(name + ': ' + a.slice(0, 90));
    }
  }
  assert.deepStrictEqual(left, []);
});

t('⑥ 알림은 화면 한가운데(홈·리뷰 제출·공고·모집) · 틀 안이면 보이는 자리의 한가운데', () => {
  assert.ok(/\.toast \{ position:fixed; top:50%; left:50%; transform:translate\(-50%,-50%\); z-index:100400; pointer-events:none;/.test(IX), '홈');
  assert.ok(/#toastContainer\{position:fixed;top:50%;left:50%;transform:translate\(-50%,-50%\);z-index:100400;/.test(CSS), '리뷰 제출');
  assert.ok(/\.toast\{position:fixed;top:50%;left:50%;transform:translate\(-50%,-50%\);pointer-events:none;/.test(CP), '공고');
  assert.ok(/\.rc-toast\{\s*position:fixed;top:50%;left:50%;/.test(RC) && /\.rc-toast\.show\{opacity:1;transform:translate\(-50%,-50%\)\}/.test(RC), '모집');
  const ap = cut(SA, '_ofFrameApply');
  assert.ok(/el\.style\.setProperty\("top", Math\.round\(\(band\.top \+ band\.bottom\) \/ 2\) \+ "px", "important"\);/.test(ap) && /setProperty\("bottom", "auto", "important"\)/.test(ap), '틀 안 = 보이는 자리 한가운데');
});

t('⑦ 캐시 꼬리표', () => {
  assert.ok(/js\/search-app\.js\?v=20261209-rverr/.test(read('search.html')));
  assert.ok(/js\/reviewer-cs\.js\?v=20261209-rverr/.test(IX));
});

console.log('reviewerFriendlyErrors473: ' + passed + ' passed');
