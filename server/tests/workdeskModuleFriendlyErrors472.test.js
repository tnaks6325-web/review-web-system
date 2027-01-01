'use strict';
/**
 * 결정 472(UI/UX 점검 2-나) — 작업보드가 싣는 직원 화면 모듈(설정·모집계획·모집공고·문의·수동제출·참여가능 리뷰어·
 * 작업오더 상세·미니 문의·공고 카드)의 실패 안내도 작업보드 한 벌(결정 469)로.
 *   ① 원문(e.message · r.error)을 「앞말: 원문」으로 그대로 붙이는 자리 0
 *   ② 문장 조립 한 벌 api.js apiFailText — 던진 오류 코드·HTTP 번호도 쉬운 말 · 대신 말 「저장 실패」 겹침 제거
 *   ③ 모듈 도우미는 apiFailText 를 부르고, 없으면(옛 화면·샌드박스) 「앞말 — 원문」
 *   ④ 실패는 오류 창(toastErr) — 모집계획 창의 아래쪽 알림·실패 alert 도
 *   ⑤ 캐시 꼬리표
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FE = path.resolve(__dirname, '..', '..', 'frontend');
const read = (p) => fs.readFileSync(path.join(FE, p), 'utf8');
const MODS = {
  'js/admin-settings.js': '_asFail', 'js/campaign-daily-plan.js': '_cdpFail', 'js/index-recruit.js': '_irFail',
  'js/cs-inquiry.js': '_csFail', 'js/manual-order.js': '_moFail', 'js/campaign-reviewer-gate.js': '_rgFail',
  'js/workdesk-cs-mini.js': '_mcFail', 'js/work-order-detail.js': '_wodFail', 'js/campaign-cards.js': '_ccFail',
};
const SRC = Object.fromEntries(Object.keys(MODS).map((f) => [f, read(f)]));
const API = read('api.js');
const WD = read('workdesk.html');

function cut(src, name) {
  const i = src.indexOf('function ' + name + '(');
  assert.ok(i >= 0, name + ' 없음');
  let d = 0, j = src.indexOf('{', i);
  for (; j < src.length; j++) { if (src[j] === '{') d++; else if (src[j] === '}' && --d === 0) break; }
  return src.slice(i, j + 1);
}
function apiCtx() {
  const a = API.indexOf('function apiFriendlyErrorMessage(');
  const c = {}; vm.createContext(c);
  vm.runInContext(API.slice(a, API.indexOf('function apiFailReason(')) + cut(API, 'apiFailReason') + cut(API, 'apiFailText') + ';this.T=apiFailText;', c);
  return c;
}

let passed = 0;
const t = (name, fn) => { fn(); passed++; console.log('  ✓ ' + name); };

t('① 원문을 「앞말: 원문」으로 붙여 띄우는 자리 0(알림·alert·상자)', () => {
  const bad = [];
  for (const [f, s] of Object.entries(SRC)) {
    s.split('\n').forEach((l, i) => {
      if (/^\s*(\/\/|\*)/.test(l)) return;
      const raw = /\b(?:e\d?|err|error)\.message\b/.test(l) || /\(\s*(?:data|r|out|out2)\s*&&\s*(?:data|r|out|out2)\.error\s*\)/.test(l);
      if (!raw) return;
      if (/(?:showToast|toast|_toast|alert|notify|_rfSaveBlocked|_igSay|_rcpSay)\(|innerHTML\s*=|textContent\s*=|\$\{/.test(l)) bad.push(f + ':' + (i + 1) + ' ' + l.trim().slice(0, 110));
    });
    assert.ok(!/'알 수 없는 오류'|\|\| '오류'\)|\|\| "서버 오류"/.test(s), f + ' — 「알 수 없는 오류」 같은 대신 말 대신 한 벌 문장');
  }
  assert.deepStrictEqual(bad, [], '원문 노출 자리');
});

t('② apiFailText 한 벌 — 던진 코드·HTTP 번호·통신·한국어·겹치는 대신 말', () => {
  const c = apiCtx();
  assert.strictEqual(c.T('저장 실패', new Error('row_not_found')), '저장 실패 — 이 줄을 찾지 못했어요. 새로고침한 뒤 다시 해 주세요. (row_not_found)');
  assert.strictEqual(c.T('저장 실패', new Error('HTTP 500')), '저장 실패 — 서버에 일시적인 문제가 있어요. 잠시 후 다시 시도해 주세요. (HTTP 500)');
  assert.strictEqual(c.T('저장 실패', new Error('HTTP 401')), '저장 실패 — 로그인이 끊겼어요. 다시 로그인한 뒤 해 주세요. (HTTP 401)');
  assert.strictEqual(c.T('저장 실패', new TypeError('Failed to fetch')), '저장 실패 — 인터넷 연결이 불안정해요. 잠시 후 다시 시도해 주세요.');
  assert.strictEqual(c.T('승인 실패', { ok: false, error: '', networkError: true }), '승인 실패 — 인터넷 연결이 불안정해요. 잠시 후 다시 시도해 주세요.');
  assert.strictEqual(c.T('저장 실패', { error: '이미 마감된 공고예요' }), '저장 실패 — 이미 마감된 공고예요');
  assert.strictEqual(c.T('배너 저장 실패', new Error('저장 실패')), '배너 저장 실패', '모듈의 대신 말 「저장 실패」는 이유로 겹쳐 쓰지 않는다');
  assert.strictEqual(c.T('불러오기 실패', new Error('업로드 실패'), '잠시 후 다시 해 주세요.'), '불러오기 실패 — 잠시 후 다시 해 주세요.');
  assert.strictEqual(c.T('', new Error('HTTP 404')), '찾지 못했어요. 새로고침한 뒤 다시 해 주세요. (HTTP 404)', '앞말 없이 상자 안 문장');
  assert.strictEqual(c.T('저장 실패', new Error('mystery_code')), '저장 실패 (mystery_code)', '모르는 코드는 지어내지 않는다');
  // 작업보드 _wdFail 도 같은 한 벌을 부른다(사본 없음)
  assert.ok(/function _wdFail\(prefix, src, fallbackReason\)\{\s*\/\/[^\n]*\n\s*if\(typeof apiFailText==='function'\) return apiFailText\(prefix, src, fallbackReason\);/.test(WD), '_wdFail → apiFailText');
});

t('③ 모듈 도우미 — apiFailText 를 부르고, 없으면 「앞말 — 원문」', () => {
  for (const [f, fn] of Object.entries(MODS)) {
    const s = SRC[f];
    const body = cut(s, fn);
    assert.ok(/if \(typeof apiFailText === 'function'\) return apiFailText\(p, src, fb\);/.test(body), f + ' 도우미가 한 벌을 부른다');
    const c1 = {}; vm.createContext(c1); vm.runInContext(body + ';this.f=' + fn + ';', c1);
    assert.strictEqual(c1.f('저장 실패', new Error('권한 없음')), '저장 실패 — 권한 없음', f + ' 한 벌이 없으면 원문을 같은 모양으로');
    assert.strictEqual(c1.f('', new Error('x')), 'x', f + ' 앞말 없으면 원문만');
    const c2 = {}; vm.createContext(c2); vm.runInContext(body + ';this.f=' + fn + ';', c2); c2.apiFailText = (p, src) => 'ONE:' + p;
    assert.strictEqual(c2.f('저장 실패', new Error('x')), 'ONE:저장 실패', f + ' 한 벌이 있으면 그것');
    assert.ok(s.split(fn + '(').length - 1 >= 2, f + ' 실제로 쓰인다');
  }
});

t('④ 실패는 오류 창 — 모집계획 창 알림은 작업보드 알림 한 벌 · 실패 alert 0', () => {
  const cdp = SRC['js/campaign-daily-plan.js'];
  assert.ok(/function _cdpErr\(m\) \{ if \(typeof window\.toastErr === 'function'\) return window\.toastErr/.test(cdp), '모집계획 실패 → 오류 창');
  assert.ok(/if \(typeof window\.toast === 'function' && window\.toast !== toast\) \{ try \{ window\.toast\(String\(msg == null \? '' : msg\), 2600\); return; \}/.test(cdp), '모집계획 알림 → 작업보드 알림(한가운데·하나만)');
  const blackFail = [];
  cdp.replace(/(?<![\w.])toast\(([^;]{0,240})/g, (m, a) => { if (/실패|못했|오류|거부|에러/.test(a) && !/^why === 'not_listed'/.test(a)) blackFail.push(a.slice(0, 80)); });
  assert.deepStrictEqual(blackFail, [], '모집계획 글로 적힌 실패가 검은 알림으로');
  assert.ok(/\(why === 'not_listed' \? toast : _cdpErr\)/.test(cdp), '안내(not_listed)만 검은 알림');
  for (const f of ['js/manual-order.js', 'js/campaign-reviewer-gate.js', 'js/work-order-detail.js', 'js/campaign-cards.js']) {
    const s = SRC[f];
    const alerts = (s.match(/(?<![\w.])alert\(([^;]{0,200})/g) || []).filter((a) => /실패|못했|오류|에러/.test(a) && !/function _\w+Err\(m\)/.test(a));
    assert.deepStrictEqual(alerts, [], f + ' 실패 alert → 오류 창');
    assert.ok(/function _\w+Err\(m\) \{ if \(typeof window(?:\.toastErr| !== 'undefined' && typeof window\.toastErr) === 'function'\) return window\.toastErr\(String\(m == null \? '' : m\)\); alert\(m\); \}/.test(s), f + ' 오류 창 · 없으면 alert');
  }
  // showToast(m,true|'error') 쪽(설정·모집공고·문의·미니 문의)은 작업보드 W.showToast 가 오류 창으로 보낸다(결정 469)
  assert.ok(/W\.showToast = function \(m, isErr\) \{ if \(isErr === true \|\| isErr === 'error'\) toastErr/.test(WD));
});

t('⑤ 캐시 꼬리표 — 바뀐 모듈을 새로 받게', () => {
  for (const m of ['admin-settings', 'campaign-daily-plan', 'index-recruit', 'manual-order', 'work-order-detail', 'campaign-cards']) {
    assert.ok(new RegExp('js/' + m + '\\.js\\?v=(?:20261209-failtext|20261214-feemix|20261216-gatename|20261216-rcpgate|20261218-bloggrade|20261218-purchasedate|20261221-blogfast|20261221-gatehelp|20261222-blogpilot|20261223-photounc|20261228-help|20261230-pubprice|20261223-blogguide|20261228-help|20261230-pubprice|20261225-oneday|20261231-nocap)').test(WD), 'workdesk ' + m);
  }
  for (const pg of ['campaign.html', 'index.html', 'recruit.html']) assert.ok(/js\/campaign-cards\.js\?v=(?:20261209-failtext|20261222-blogpilot|20261223-photounc|20261228-help)/.test(read(pg)), pg);
});

console.log('workdeskModuleFriendlyErrors472: ' + passed + ' passed');
