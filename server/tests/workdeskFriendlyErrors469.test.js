/**
 * workdeskFriendlyErrors469.test.js — 결정 469 회귀가드
 * 실행: node tests/workdeskFriendlyErrors469.test.js
 *
 * 직원 작업보드 실패 알림(UI/UX 점검 2번 · 사용자 선택 「가.1 나.1 다.1」)
 *  ① 서버 영어 코드·통신 오류를 그대로 띄우는 자리 0 — `'…: '+r.error` · `(r&&r.error)||'…'` · `'…'+e.message` 꼴이 alert/toast 에 남지 않는다
 *  ② 이유 한 벌 = api.js apiFailReason(서버 한국어 → 코드 표 → 결정 359 쉬운 말 → 모르는 영어는 이유 없이 코드만) — vm 실행
 *  ③ 실패 알림 = 빨간 상자 6초 · role=alert · 끝의 「(코드)」 작은 글자 · 성공/실패 알림 모두 열린 창(z ≤ 100100) 위
 *  ④ showToast(m, true) 가 오류 표시를 버리지 않는다
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const FE = path.resolve(__dirname, '..', '..', 'frontend');
const WD = fs.readFileSync(path.join(FE, 'workdesk.html'), 'utf8');
const API = fs.readFileSync(path.join(FE, 'api.js'), 'utf8');
let pass = 0;
function t(name, fn) { fn(); pass++; console.log('  ✓ ' + name); }

function loadApi() {
  const doc = { addEventListener() {}, querySelector() { return null; }, getElementById() { return null; }, readyState: 'complete' };
  const loc = { hostname: 'x', href: '', search: '' };
  const c = { window: { location: loc, addEventListener() {}, document: doc }, location: loc, document: doc, navigator: {},
    sessionStorage: { getItem() {}, setItem() {} }, localStorage: { getItem() {}, setItem() {} },
    console: { log() {}, warn() {}, error() {} }, URLSearchParams, setTimeout, fetch() {} };
  vm.createContext(c); vm.runInContext(API, c); return c;
}
function wdFn(name) {
  const i = WD.indexOf('function ' + name + '(');
  assert.ok(i > 0, name);
  let d = 0, j = WD.indexOf('{', i);
  for (; j < WD.length; j++) { if (WD[j] === '{') d++; else if (WD[j] === '}' && --d === 0) break; }
  return WD.slice(i, j + 1);
}

t('① alert/toast 에 서버 코드·오류 원문을 그대로 붙이는 꼴 0', () => {
  const calls = [];
  const re = /\b(alert|toast|_toast|toastErr)\(/g; let m;
  while ((m = re.exec(WD))) {
    let i = m.index + m[0].length, d = 1, q = null;
    for (; i < WD.length && d; i++) { const ch = WD[i];
      if (q) { if (ch === '\\') { i++; continue; } if (ch === q) q = null; continue; }
      if (ch === "'" || ch === '"' || ch === '`') q = ch; else if (ch === '(') d++; else if (ch === ')') d--; }
    calls.push(WD.slice(m.index, i));
  }
  const bad = calls.filter(c => /\.error\b|\be\.message|\berr\.message/.test(c) && !/_wdErr\(|_wdFail\(/.test(c)
    && !/r\.blockers\.map/.test(c));   // 작업표 막힘 사유 = 서버가 만든 한국어 문장 목록
  assert.deepStrictEqual(bad, []);
  assert.ok((WD.match(/_wdErr\(|_wdFail\(/g) || []).length >= 115, '고친 자리 수');
});

t('① 화면 안 상자(빈 목록 안내·창 안 오류 줄)도 코드·오류 원문을 그대로 넣지 않는다', () => {
  const RAW = /\+\s*\(?\s*[A-Za-z_][\w.]*\.error\b|\+\s*\(?\s*(e|err|error)\.message\b|\?\s*\(?'[^']*'\s*\+\s*[A-Za-z_]\w*\.error|\|\|\s*\(?\s*[A-Za-z_][\w.]*\.error\b|[=:(]\s*(e|err)\.message\s*\|\||\b(e|err)\.message\s*:|\$\{[^}]*(e|err)\.message|\$\{[^}]*\.error\b|error:\s*(e|err)\.message|esc\([A-Za-z_][\w.]*\.error\)/;
  const OK = [
    /^\s*_wdFail\(앞말/,                                   // 설명 주석
    /tlmsg">\$\{esc\(e\.message\)\}/,                    // 로그 한 줄의 「내용」(e = 로그 항목 — 오류 아님)
    /^if\(!r\|\|r\.error\)\{ toastErr\(_wdFail\(/,         // 실패 여부 조건만 .error
    /\$\{esc\(\(d&&d\.error\)\?_wdErr\(d,''\):/,             // 있으면 쉬운 말로
    /`\$\{e\.kind\}\|\$\{e\.at\}\|\$\{e\.message\}/,        // 로그 항목 중복 제거 키
    /_manualReviewErr\(pre\.error,/,                       // 자체 표 + 모르는 코드는 (코드) 로 붙이는 기존 함수
    /STATE\.pmBank\.error\) return;|st\.error \|\| !Array\.isArray|st\.error==='intranet_denied'/,   // 여부·코드 비교(화면에 안 찍음)
    /\$\{r&&r\.error\?' — '\+esc\(_wdErr\(r,''\)\):''\}|\$\{t&&t\.error\?' — '\+esc\(_wdErr\(t,''\)\):''\}/   // 「있으면」 조건만 .error
  ];
  const bad = [];
  WD.split('\n').forEach((l, i) => {
    if (/console\.|logger\./.test(l)) return;
    const stripped = l.replace(/_wd(Err|Fail)\((?:[^()]|\([^()]*\))*\)/g, '');
    if (!RAW.test(stripped)) return;
    if (OK.some(rx => rx.test(l.trim()) || rx.test(l))) return;
    bad.push((i + 1) + ': ' + l.trim().slice(0, 140));
  });
  assert.deepStrictEqual(bad, []);
});

t('② 이유 한 벌(apiFailReason) — 한국어 우선 · 코드 표 · 통신 오류 쉬운 말 · 모르는 영어는 코드만', () => {
  const c = loadApi(); const f = vm.runInContext('apiFailReason', c);
  const r = (x) => JSON.parse(JSON.stringify(f(x)));
  assert.deepStrictEqual(r({ error: 'row_not_found' }), { text: '이 줄을 찾지 못했어요. 새로고침한 뒤 다시 해 주세요.', code: 'row_not_found' });
  assert.deepStrictEqual(r({ error: '이미 마감된 작업입니다' }), { text: '이미 마감된 작업입니다', code: '' });
  assert.deepStrictEqual(r({ error: 'qna_slot_cell_locked', message: 'Q&A 자리 줄은 못 고쳐요' }), { text: 'Q&A 자리 줄은 못 고쳐요', code: 'qna_slot_cell_locked' });
  assert.deepStrictEqual(r({ error: 'some_new_code' }), { text: '', code: 'some_new_code' });
  assert.deepStrictEqual(r(new TypeError('Failed to fetch')), { text: '인터넷 연결이 불안정해요. 잠시 후 다시 시도해 주세요.', code: '' });
  assert.deepStrictEqual(r(new SyntaxError("Unexpected token '<', \"<html>\" is not valid JSON")).code, '');
  assert.ok(/서버/.test(r(new SyntaxError("Unexpected token '<'")).text));
  assert.deepStrictEqual(r({ error: 'HTTP 200' }), { text: '', code: 'HTTP 200' }, '모르는 영어를 「서버 문제」로 지어내지 않는다');
  assert.deepStrictEqual(r(null), { text: '', code: '' });
  assert.deepStrictEqual(r({ ok: false }), { text: '', code: '' });
  // 서버가 실제로 돌려주는 코드 중 화면에 자주 오는 것은 표에 있다
  const T = vm.runInContext('API_ERROR_CODE_TEXT', c);
  for (const k of ['row_not_found', 'bad_request', 'intranet_unreachable', 'not_sheetless', 'lookup_failed', 'status_column_locked', 'need_confirm', 'concurrent_edit_conflict']) assert.ok(T[k] && /[가-힣]/.test(T[k]), k);
});

t('② 작업보드 문장 조립 — _wdErr(src, 대신말) · _wdFail(앞말, src, 대신이유)', () => {
  const c = loadApi();
  vm.runInContext(wdFn('_wdReason') + wdFn('_wdErr') + wdFn('_wdFail'), c);
  const E = vm.runInContext('_wdErr', c), F = vm.runInContext('_wdFail', c);
  assert.strictEqual(E({ error: 'row_not_found' }, '마감 실패'), '이 줄을 찾지 못했어요. 새로고침한 뒤 다시 해 주세요. (row_not_found)');
  assert.strictEqual(E({ error: '이미 마감됐어요' }, '마감 실패'), '이미 마감됐어요');
  assert.strictEqual(E(undefined, '마감 실패'), '마감 실패');
  assert.strictEqual(E({ error: 'brand_new' }, '마감 실패'), '마감 실패 (brand_new)');
  assert.strictEqual(F('저장 거부: ', { error: 'row_not_found' }), '저장 거부 — 이 줄을 찾지 못했어요. 새로고침한 뒤 다시 해 주세요. (row_not_found)');
  assert.strictEqual(F('삭제 실패', null), '삭제 실패');
  assert.strictEqual(F('확정 실패 — ', null, '다시 시도해 주세요'), '확정 실패 — 다시 시도해 주세요');
  assert.strictEqual(F('파일을 읽지 못했습니다: ', new TypeError('Failed to fetch')), '파일을 읽지 못했습니다 — 인터넷 연결이 불안정해요. 잠시 후 다시 시도해 주세요.');
  assert.ok(!/Failed to fetch|Unexpected token/.test(F('다운로드 실패: ', new SyntaxError("Unexpected token '<'"))));
});

t('③ 오류 창 — 한가운데 · 부드럽게 나타남/사라짐 · [확인]을 눌러야 닫힘 · [오류 내용 복사] · 코드 작은 글자 · 열린 창 위', () => {
  // 사용자 확정 2026-12-08: 빨간 상자 6초(나.1) → 오류 창(페이드 · 크게 · 확인으로만 닫힘 · 복사/확인 두 단추)
  assert.ok(/\.errpop\{position:fixed;inset:0;z-index:100500;display:flex;align-items:center;justify-content:center;[^}]*opacity:0;transition:opacity \.2s ease;pointer-events:none\}/.test(WD), '한가운데 · 페이드');
  assert.ok(/\.errpop\.show\{opacity:1;pointer-events:auto\}/.test(WD) && /\.errpop-card\{width:min\(460px,92vw\);/.test(WD), '크기 · 사라지는 동안엔 클릭을 막지 않음');
  assert.ok(/@media\(prefers-reduced-motion:reduce\)\{\.errpop,\.errpop-card\{transition:none\}\}/.test(WD));
  const open = wdFn('_errpopOpen');
  assert.ok(/role','alertdialog'/.test(open) && /오류 내용 복사<\/button><button type="button" class="errpop-ok">확인<\/button>/.test(open), '두 단추');
  assert.ok(/textContent=p\.title/.test(open) && /me\.textContent=p\.text/.test(open) && !/innerHTML=[^'\n]*p\./.test(open), '글은 textContent 로만(서버 문장 HTML 해석 금지)');
  // 리뷰 지적 P1(작업명 저장 실패가 저절로 수천 번 되풀이) · P2(표 선택이 남으면 Enter 가 뒤 칸 편집을 열고 창은 안 닫힘)
  assert.ok(!/focusin/.test(WD), '포커스를 억지로 되돌리지 않는다(뒤 입력칸 onblur 저장 되풀이)');
  assert.ok(/bt\.addEventListener\('mousedown',e=>e\.preventDefault\(\)\)/.test(open), '단추를 눌러도 뒤 입력칸 포커스를 빼앗지 않는다');
  assert.ok(/a\.matches\('input,textarea,select,\[contenteditable="true"\]'\)\)\) ov\.querySelector\('\.errpop-ok'\)\.focus/.test(open), '입력칸에 있으면 포커스를 옮기지 않는다');
  assert.ok(/window\.addEventListener\('keydown',_errpopKey,true\)/.test(open), '키는 window 캡처로 먼저 받는다');
  {
    const K = {}; vm.createContext(K);
    vm.runInContext(wdFn('_errpopKey') + ';this.k=_errpopKey;', K);
    const mk = (key, extra) => Object.assign({ key, keyCode: 0, isComposing: false, repeat: false, stopped: 0, prevented: 0,
      stopPropagation() { this.stopped++; }, stopImmediatePropagation() { this.stopped++; }, preventDefault() { this.prevented++; } }, extra || {});
    let closed = 0, clicked = '';
    const okB = { cls: 'ok', focus() { K.document.activeElement = okB; }, click() { clicked = 'ok'; } };
    const cpB = { cls: 'copy', focus() { K.document.activeElement = cpB; }, click() { clicked = 'copy'; } };
    const behind = { tag: 'INPUT' };
    const ov = { _closing: false, querySelectorAll: () => [cpB, okB] };
    K.document = { getElementById: () => ov, activeElement: behind };
    K._errpopClose = () => { closed++; };
    let e = mk('Enter'); K.k(e); assert.ok(closed === 1 && e.stopped && e.prevented, '뒤 입력칸에 포커스가 있어도 Enter = 확인 · 뒤로 안 샘');
    K.document.activeElement = cpB; e = mk('Enter'); K.k(e); assert.strictEqual(clicked, 'copy', '복사 단추에서 Enter = 복사');
    e = mk('Escape'); K.k(e); assert.ok(e.stopped && e.prevented && closed === 1, 'Esc 는 막기만(닫지 않음)');
    e = mk('a'); K.k(e); assert.ok(e.stopped && e.prevented, '글자도 뒤로 안 샘');
    e = mk('c', { metaKey: true }); K.k(e); assert.ok(e.stopped && !e.prevented, '⌘C 복사는 허용');
    K.document.activeElement = okB; e = mk('Tab'); K.k(e); assert.strictEqual(K.document.activeElement, cpB, 'Tab = 두 단추 사이');
    e = mk('Enter', { isComposing: true }); K.k(e); assert.ok(!e.stopped, '한글 조합 중 키는 건드리지 않는다');
    ov._closing = true; e = mk('Enter'); K.k(e); assert.ok(!e.stopped, '닫히는 중이면 손 떼기');
  }
  assert.ok(!/ov\.onclick|addEventListener\('click',e=>\{ if\(e\.target===ov/.test(open), '바깥 클릭으로 닫히지 않는다');
  assert.ok(!/setTimeout\([^)]*_errpopClose/.test(WD) && !/toastErr\._h/.test(WD), '시간이 지나도 저절로 닫히지 않는다');
  const err = wdFn('toastErr');
  assert.ok(/_ERRPOP_Q\.push\(parts\)/.test(err), '열린 동안 온 오류는 줄 세운다(놓치지 않게)');
  assert.ok(/const nx=_ERRPOP_Q\.shift\(\); if\(nx\) _errpopOpen\(nx\)/.test(wdFn('_errpopClose')));
  const cp = wdFn('_errpopCopy');
  assert.ok(/navigator\.clipboard/.test(cp) && /execCommand\('copy'\)/.test(cp) && /'코드: '\+p\.code/.test(cp) && /복사했어요/.test(cp));
  // 문장 나누기 — vm
  const c = {}; vm.createContext(c); vm.runInContext(wdFn('_errpopParts') + ';this.f=_errpopParts;', c);
  const P = (m) => JSON.parse(JSON.stringify(c.f(m)));
  assert.deepStrictEqual(P('편집 실패 — 이 줄을 찾지 못했어요. 새로고침한 뒤 다시 해 주세요. (row_not_found)'),
    { title: '편집 실패', text: '이 줄을 찾지 못했어요. 새로고침한 뒤 다시 해 주세요.', code: 'row_not_found', raw: '편집 실패 — 이 줄을 찾지 못했어요. 새로고침한 뒤 다시 해 주세요. (row_not_found)' });
  assert.deepStrictEqual(P('⚠ 삭제 실패').title, '삭제 실패');
  assert.deepStrictEqual(P('작업을 찾지 못했습니다'), { title: '작업을 찾지 못했습니다', text: '', code: '', raw: '작업을 찾지 못했습니다' });
  assert.deepStrictEqual(P('').title, '처리하지 못했어요');
  assert.deepStrictEqual(P('마감 실패 (weird_code)'), { title: '마감 실패', text: '', code: 'weird_code', raw: '마감 실패 (weird_code)' });
  // 알림 자리·층
  assert.ok(/\.toast\{position:fixed;top:50%;left:50%;transform:translate\(-50%,-50%\);[^}]*z-index:100500;/.test(WD), '성공 알림 가운데 · 창 위');
  assert.ok(/\.wdtoast\{position:fixed;left:50%;top:50%;transform:translate\(-50%,-50%\)[^\n]*z-index:100500;/.test(WD) && /\.wdtoast\.show\{opacity:1;transform:translate\(-50%,-50%\)\}/.test(WD), '안내 알림 가운데');
  const CC = fs.readFileSync(path.join(FE, 'js', 'campaign-cards.js'), 'utf8');
  assert.ok(/\.cae-toast\{position:fixed;left:50%;top:50%;transform:translate\(-50%,-50%\);/.test(CC), '공고 편집 알림 가운데');
  assert.ok(/if \(isErr && typeof window !== 'undefined' && typeof window\.toastErr === 'function'\) \{ window\.toastErr\(/.test(CC), '공고 편집 실패도 오류 창');
  for (const f of ['toast', '_toast']) assert.ok(/_toastSolo\(/.test(wdFn(f)), f + ' 가 다른 검은 알림을 내린다');
  assert.ok(/\['toast','wdtoast'\]\.forEach/.test(wdFn('_toastSolo')), '오류 창은 검은 알림이 내리지 않는다');
  const zs = (WD.match(/z-index:\s*(\d+)/g) || []).map(s => +s.replace(/\D/g, '')).filter(z => z !== 100500);
  assert.ok(Math.max(...zs) < 100500, '알림보다 위에 있는 층 없음 ' + Math.max(...zs));
});

t('④ showToast(m, true) 는 빨간 알림으로', () => {
  assert.ok(/W\.showToast = function \(m, isErr\) \{ if \(isErr === true \|\| isErr === 'error'\) toastErr\(/.test(WD));
});

t('⑤ 글로 적힌 실패 알림(「…실패」「…못했습니다」)도 빨간 알림 — 검은 성공 알림과 섞지 않는다', () => {
  const black = [];
  const re = /(?<![\w.])(_toast|toast)\(\s*'((?:[^'\\]|\\.)*)'\s*(,\s*\d+\s*)?\)/g; let m;
  while ((m = re.exec(WD))) if (/실패|못했|못 했|오류|거부|에러/.test(m[2]) && !/성공|완료|저장됨|복사했습니다/.test(m[2])) black.push(m[2].slice(0, 60));
  assert.deepStrictEqual(black, []);
  assert.ok(/const say=\(opt&&opt\.report\)\|\|\(\(kind,m\)=>\(kind==='fail'\|\|kind==='through'\?toastErr\(m\):toast\(m\)\)\);/.test(WD), '칸 저장 실패도 빨간 알림');
});
console.log(`\nworkdeskFriendlyErrors469: ${pass} passed`);
