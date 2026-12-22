/**
 * workdeskCloseRule462.test.js — 결정 462 회귀가드
 * 실행: node tests/workdeskCloseRule462.test.js
 *
 * 리뷰웹시스템[3버전](직원 화면) 창 닫는 규칙 한 벌(_ovCloseRule):
 *  ① 바깥을 눌러 닫히는 창은 Esc 로도 닫힌다(맨 위 창 하나만)
 *  ② 사람이 그 창 칸에 직접 친·고른 내용이 있으면 바깥 클릭·Esc 모두 「닫을까요?」를 먼저 묻고, 「취소」면 창을 그대로 둔다
 *  ③ 검색칸·화면이 채운 값은 「입력함」으로 세지 않는다(계약 매칭 검색 뒤 바깥 클릭이 매번 묻지 않게)
 *  ④ 다른 처리가 같은 Esc 를 이미 썼거나 · 한글 조합 중이거나 · 이 창 위에 다른 창이 덮여 있으면 손대지 않는다
 *  ⑤ 바깥 클릭으로 일부러 안 닫히게 한 창({backdrop:false})은 바깥 클릭에 무반응, Esc 만
 *  ⑥ 직원 화면 창 18곳 + 공용 작업오더 창 3곳이 이 규칙을 탄다(종전 「바깥 클릭 = 바로 remove」 직결이 남지 않는다)
 * 를 **실제 함수를 vm 으로 꺼내 실행**해 고정한다.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..');
const WD = fs.readFileSync(path.join(ROOT, 'frontend', 'workdesk.html'), 'utf8');
const WOD = fs.readFileSync(path.join(ROOT, 'frontend', 'js', 'work-order-detail.js'), 'utf8');

let pass = 0;
function t(name, fn) { fn(); pass++; console.log('  ✓ ' + name); }

// 규칙 블록(상수·함수·Esc 리스너)을 통째로 잘라 온다
const A = WD.indexOf('const _OV_DIRTY_ASK=');
const B = WD.indexOf('/* ★ 결정 460: 화면을 불러오지 못했을 때의 한 벌');
assert.ok(A > 0 && B > A, '결정 462 창 닫기 규칙 블록(_OV_DIRTY_ASK … 결정 460 주석 앞)을 찾지 못했습니다');
const BLOCK = WD.slice(A, B);

function makeEnv() {
  const docH = {};
  let topHit = null;
  const confirms = [];
  let confirmAnswer = false;
  const ctx = {
    document: {
      addEventListener(type, fn) { (docH[type] = docH[type] || []).push(fn); },
      elementFromPoint() { return topHit; },
    },
    getComputedStyle(o) { return { display: o._display || 'flex', visibility: 'visible', zIndex: String(o._z == null ? 0 : o._z) }; },
    confirm(msg) { confirms.push(msg); return confirmAnswer; },
  };
  vm.createContext(ctx);
  vm.runInContext(BLOCK + '\n;this._ovCloseRule=_ovCloseRule;this._ovMark=_ovMark;this._OV_LIST=_OV_LIST;', ctx);
  function overlay(z) {
    const h = {};
    const o = {
      _z: z, isConnected: true, closed: 0, dirty: false,
      addEventListener(type, fn) { (h[type] = h[type] || []).push(fn); },
      querySelector(sel) { return sel === '[data-ov-dirty]' && o.dirty ? {} : null; },
      contains(x) { return x === o || (x && x.owner === o); },
      fire(type, ev) { (h[type] || []).forEach(fn => fn(ev)); },
    };
    return o;
  }
  function esc(extra) {
    const ev = Object.assign({ key: 'Escape', defaultPrevented: false, isComposing: false, keyCode: 27, prevented: false,
      preventDefault() { this.prevented = true; } }, extra || {});
    (docH.keydown || []).forEach(fn => fn(ev));
    return ev;
  }
  function input(target, trusted) {
    return { isTrusted: trusted !== false, target };
  }
  return { ctx, overlay, esc, input, confirms, setAnswer(v) { confirmAnswer = v; }, setTop(x) { topHit = x; } };
}
function inputEl(owner, attrs) {
  const a = Object.assign({}, attrs || {});
  return {
    owner, type: a.type || 'text', classList: { contains: c => (a.class || '').split(' ').includes(c) },
    getAttribute: k => (k in a ? a[k] : null), hasAttribute: k => k in a,
    setAttribute(k) { if (k === 'data-ov-dirty') owner.dirty = true; },
    matches: s => /input|textarea|select/.test(s) && (a.tag ? true : true),
  };
}

t('① 입력 없는 창 — 바깥 클릭은 묻지 않고 닫는다', () => {
  const E = makeEnv(); const ov = E.overlay(9000);
  E.ctx._ovCloseRule(ov, () => { ov.closed++; });
  ov.fire('click', { target: ov });
  assert.strictEqual(ov.closed, 1); assert.strictEqual(E.confirms.length, 0);
});
t('① 창 안쪽 클릭은 닫지 않는다', () => {
  const E = makeEnv(); const ov = E.overlay(9000);
  E.ctx._ovCloseRule(ov, () => { ov.closed++; });
  ov.fire('click', { target: { owner: ov } });
  assert.strictEqual(ov.closed, 0);
});
t('① Esc 로도 닫힌다(종전: 바깥 클릭만 됐다)', () => {
  const E = makeEnv(); const ov = E.overlay(9000);
  E.ctx._ovCloseRule(ov, () => { ov.closed++; }); E.setTop(ov);
  const ev = E.esc();
  assert.strictEqual(ov.closed, 1); assert.ok(ev.prevented, 'Esc 를 썼다고 표시해 다른 처리와 두 겹으로 닫히지 않게');
});
t('② 직접 입력한 내용이 있으면 바깥 클릭에 먼저 묻고, 「취소」면 그대로 둔다 · 「확인」이면 닫는다', () => {
  const E = makeEnv(); const ov = E.overlay(9000);
  E.ctx._ovCloseRule(ov, () => { ov.closed++; });
  E.ctx._ovMark(E.input(inputEl(ov)));
  assert.ok(ov.dirty, '사람이 친 칸은 「입력함」');
  E.setAnswer(false); ov.fire('click', { target: ov });
  assert.strictEqual(ov.closed, 0); assert.strictEqual(E.confirms.length, 1);
  assert.ok(/저장되지 않았어요/.test(E.confirms[0]) && /닫을까요/.test(E.confirms[0]), '쉬운 말 확인 문구');
  E.setAnswer(true); ov.fire('click', { target: ov });
  assert.strictEqual(ov.closed, 1);
});
t('② Esc 도 같은 확인을 거친다', () => {
  const E = makeEnv(); const ov = E.overlay(9000);
  E.ctx._ovCloseRule(ov, () => { ov.closed++; }); E.setTop(ov);
  ov.dirty = true; E.setAnswer(false); E.esc();
  assert.strictEqual(ov.closed, 0); assert.strictEqual(E.confirms.length, 1);
});
t('③ 검색칸·화면이 채운 값(isTrusted=false)은 「입력함」이 아니다', () => {
  const E = makeEnv(); const ov = E.overlay(9000);
  E.ctx._ovCloseRule(ov, () => {});
  E.ctx._ovMark(E.input(inputEl(ov, { class: 'ovsearch', placeholder: 'C-번호 / 업체명 / 작업명 검색…' })));
  E.ctx._ovMark(E.input(inputEl(ov, { type: 'search' })));
  E.ctx._ovMark(E.input(inputEl(ov), false));
  assert.strictEqual(ov.dirty, false);
});
t('④ 같은 Esc 를 다른 처리가 이미 썼거나 · 한글 조합 중이면 닫지 않는다', () => {
  const E = makeEnv(); const ov = E.overlay(9000);
  E.ctx._ovCloseRule(ov, () => { ov.closed++; }); E.setTop(ov);
  E.esc({ defaultPrevented: true }); E.esc({ isComposing: true }); E.esc({ keyCode: 229 });
  assert.strictEqual(ov.closed, 0);
});
t('④ 이 창 위에 다른 창(사진 크게 보기 등)이 덮여 있으면 Esc 는 그쪽 차례', () => {
  const E = makeEnv(); const ov = E.overlay(9000);
  E.ctx._ovCloseRule(ov, () => { ov.closed++; }); E.setTop({ owner: null });
  E.esc(); assert.strictEqual(ov.closed, 0);
});
t('④ 두 창이 겹치면 Esc 한 번에 위 창 하나만 — 두 번째에 아래 창', () => {
  const E = makeEnv(); const lo = E.overlay(9000), up = E.overlay(100000);
  E.ctx._ovCloseRule(lo, () => { lo.closed++; lo.isConnected = false; });
  E.ctx._ovCloseRule(up, () => { up.closed++; up.isConnected = false; });
  E.setTop(up); E.esc();
  assert.deepStrictEqual([up.closed, lo.closed], [1, 0]);
  E.setTop(lo); E.esc();
  assert.deepStrictEqual([up.closed, lo.closed], [1, 1]);
});
t('⑤ {backdrop:false} 창은 바깥 클릭에 무반응, Esc 만 닫는다', () => {
  const E = makeEnv(); const ov = E.overlay(10001);
  E.ctx._ovCloseRule(ov, () => { ov.closed++; }, { backdrop: false }); E.setTop(ov);
  ov.fire('click', { target: ov }); assert.strictEqual(ov.closed, 0);
  E.esc(); assert.strictEqual(ov.closed, 1);
});
t('⑤ 같은 창을 다시 등록해도 바깥 클릭 리스너가 겹쳐 쌓이지 않는다(한 번 클릭 = 한 번 닫기)', () => {
  const E = makeEnv(); const ov = E.overlay(9000);
  E.ctx._ovCloseRule(ov, () => { ov.closed++; }); E.ctx._ovCloseRule(ov, () => { ov.closed++; });
  ov.fire('click', { target: ov }); assert.strictEqual(ov.closed, 1);
});

t('⑦ (PR 1931 리뷰 ①) 버튼으로만 고른 값도 창이 알려 주면(isDirty) 바깥 클릭·Esc 모두 먼저 묻는다', () => {
  const E = makeEnv(); const ov = E.overlay(99998);
  let changed = false;
  E.ctx._ovCloseRule(ov, () => { ov.closed++; }, { isDirty: () => changed }); E.setTop(ov);
  E.esc(); assert.strictEqual(ov.closed, 1, '바꾼 게 없으면 묻지 않고 닫는다'); assert.strictEqual(E.confirms.length, 0);
  ov.closed = 0; changed = true; E.setAnswer(false);
  E.esc(); ov.fire('click', { target: ov });
  assert.strictEqual(ov.closed, 0); assert.strictEqual(E.confirms.length, 2);
});
t('⑦ isDirty 가 터져도 「바뀜」으로 접는다(묻는 쪽 — 내용 보호)', () => {
  const E = makeEnv(); const ov = E.overlay(9000);
  E.ctx._ovCloseRule(ov, () => { ov.closed++; }, { isDirty: () => { throw new Error('x'); } }); E.setAnswer(false);
  ov.fire('click', { target: ov }); assert.strictEqual(ov.closed, 0); assert.strictEqual(E.confirms.length, 1);
});
t('⑧ (PR 1931 리뷰 ②) 마우스로 닫혀 사라진 창을 Esc 없이도 놓아준다 — 새 창을 열거나 규칙으로 닫을 때 정리', () => {
  const E = makeEnv();
  for (let i = 0; i < 50; i++) { const o = E.overlay(9000); E.ctx._ovCloseRule(o, () => {}); o.isConnected = false; }
  assert.ok(E.ctx._OV_LIST.length <= 1, '등록 때 떨어져 나간 창을 비운다 — 남은 ' + E.ctx._OV_LIST.length);
  const a = E.overlay(9000); E.ctx._ovCloseRule(a, () => { a.isConnected = false; });
  a.fire('click', { target: a });
  assert.strictEqual(E.ctx._OV_LIST.length, 0, '규칙으로 닫은 창은 바로 놓아준다');
});
t('⑦ 관리자 수정 창은 실제 값 비교(readers vs initial)를 isDirty 로 넘긴다', () => {
  assert.ok(/_ovCloseRule\(ov, function \(\) \{ ov\.remove\(\); \}, \{ isDirty: function \(\) \{[\s\S]{0,200}readers\[f\]\(\) !== initial\[f\]/.test(WOD), '관리자 수정 isDirty');
});
t('⑥ 직원 화면 창 18곳이 규칙을 탄다', () => {
  const must = [
    "_ovCloseRule(ov,closeFinishModal)", "_ovCloseRule(ov,closeReviewCheck)", "_ovCloseRule(ov,_campPickerClose)",
    "_ovCloseRule(ov,_wbPlanPickerClose)", "_ovCloseRule(wrap,closeLinkModal)", "_ovCloseRule(o,()=>o.remove())",
    "_ovCloseRule(ov,closeReceiptPoolImage)", "_ovCloseRule(p,riRcClose,{backdrop:false})",
  ];
  for (const m of must) assert.ok(WD.includes(m), '규칙 미적용: ' + m);
  for (const id of ['shlov', 'pmanomalyov', 'pmovfixov', 'pmfanoutov', 'pmdepositmoveov', 'lgimgov', 'ncov', 'sysAiOv', 'trendov', 'woov']) {
    const i = WD.indexOf("id='" + id + "'"); assert.ok(i > 0, id);
    const seg = WD.slice(i, i + 260);
    assert.ok(/_ovCloseRule\(ov,\(\)=>ov\.remove\(\)\)/.test(seg), id + ' — 바깥 클릭 직결 대신 규칙');
  }
  const calls = (WD.match(/_ovCloseRule\(/g) || []).length - 1;   // 정의 1 빼고
  assert.ok(calls >= 18, '규칙 호출 ' + calls + '곳');
});
t('⑥ 종전 「바깥 클릭 = 곧바로 닫기」 직결이 이 창들에 남지 않는다', () => {
  for (const re of [/addEventListener\('click',e=>\{ ?if\(e\.target===(ov|o|wrap)\) ?(ov\.remove|o\.remove|closeFinishModal|closeReviewCheck|closeLinkModal|closeReceiptPoolImage)\(\)/,
    /ov\.onclick=\(?e\)?=>\{ if\(e\.target===ov\) _(campPickerClose|wbPlanPickerClose)\(\)/]) {
    assert.ok(!re.test(WD), '남은 직결: ' + (WD.match(re) || [])[0]);
  }
});
t('⑥ 공용 작업오더 창 3곳(관리자 수정·탭 고르기·업체 연결) — 규칙이 있으면 타고, 없는 화면은 종전대로', () => {
  const n = (WOD.match(/if \(typeof _ovCloseRule === "function"\) _ovCloseRule\(ov, function \(\) \{ ov\.remove\(\); \}(?:, \{ isDirty: [\s\S]{0,300}?\})?\);\n\s*else ov\.addEventListener\("click", function \(e\) \{ if \(e\.target === ov\) ov\.remove\(\); \}\);/g) || []).length;
  assert.strictEqual(n, 3);
  assert.ok(/js\/work-order-detail\.js\?v=(?:20261204-close-rule|20261207-macblue|20261209-failtext|20261214-feemix|20261222-blogpilot)/.test(WD), '캐시 꼬리표를 올려 새 파일을 받게');
});

console.log(`\nworkdeskCloseRule462: ${pass} passed`);
