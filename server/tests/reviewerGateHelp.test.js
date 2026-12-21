/**
 * reviewerGateHelp.test.js — 공고 카드 [⋯] 메뉴의 「타 공고 참여자 투입금지설정」 옆 [?] 도움말 그림 회귀가드 (결정 513)
 *
 * 고정하는 것:
 *   ① [?] 는 .pcmi 가 아니다 — 메뉴 캡처 리스너(.pcmi 클릭 = 닫기)·게이트 창 열기와 섞이지 않는다
 *   ② 그림 파일이 실제로 있다(없으면 [?] 가 막다른 길)
 *   ③ 실행: showHelp('gate') → body 직속 오버레이 1개 + 그 그림 · 메뉴 닫힘 · Esc/배경/✕ 로 닫힘
 *   ④ 그림을 못 불러오면 빈 화면이 아니라 실패 문구
 *   ⑤ 모르는 키는 아무것도 띄우지 않는다
 * 실행: node tests/reviewerGateHelp.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..');
const cc = fs.readFileSync(path.join(ROOT, 'frontend/js/campaign-cards.js'), 'utf8');
let pass = 0;
function ok(name, cond, extra) { assert.ok(cond, name + (extra !== undefined ? ' — ' + extra : '')); pass++; }

/* ① 정적 */
const gate = /const gateBtn = [\s\S]*?: '';/.exec(cc);
ok('gateBtn 블록을 찾는다', !!gate);
const g = gate[0];
ok('항목 글자·동작 그대로(🚫 타 공고 참여자 투입금지설정 · ReviewerGate.open)', /class="pcmi" onclick="\$\{stop\}ReviewerGate\.open\('\$\{id\}'\)"[^>]*>🚫 타 공고 참여자 투입금지설정<\/button>/.test(g));
ok('[?] 는 .pcmi 가 아닌 형제 버튼(.pchelp) · 같은 줄(.pcmrow)', /<div class="pcmrow"><button type="button" class="pcmi"[\s\S]*<\/button>`\s*\+\s*`<button type="button" class="pchelp" onclick="\$\{stop\}CampCards\.showHelp\('gate'\)"/.test(g) && !/class="pcmi pchelp|class="pchelp pcmi/.test(g));
ok('[?] onclick 에 외부 문자열 보간 없음(고정 키만)', !/showHelp\('\$\{/.test(g));
ok('CampCards 로 showHelp 를 내보낸다', /window\.CampCards = \{[^}]*\bshowHelp\b/.test(cc));

/* ② 그림 파일 */
const src = /gate: \{ src: '([^']+)'/.exec(cc);
ok('그림 주소가 /docs/help/ 아래', !!src && /^\/docs\/help\/[\w-]+\.png$/.test(src[1]), src && src[1]);
const file = path.join(ROOT, 'frontend', src[1]);
ok('그림 파일이 저장소에 있다', fs.existsSync(file) && fs.statSync(file).size > 10000, file);

/* ③~⑤ 실행 — 아주 작은 가짜 DOM */
function mkEl(tag) {
  const el = {
    tagName: String(tag).toUpperCase(), className: '', children: [], parent: null, attrs: {}, _lis: [],
    setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; },
    set innerHTML(v) { this._html = v; this.children = []; if (/pchelpx/.test(v)) { const x = mkEl('BUTTON'); x.className = 'pchelpx'; x.parent = el; this.children.push(x); } },
    get innerHTML() { return this._html || ''; },
    appendChild(c) { c.parent = el; this.children.push(c); return c; },
    remove() { if (this.parent) { const a = this.parent.children; a.splice(a.indexOf(this), 1); this.parent = null; } },
    replaceWith(n) { const a = this.parent.children; n.parent = this.parent; a[a.indexOf(this)] = n; this.parent = null; },
    addEventListener(t, fn) { this._lis.push({ t, fn }); },
    closest(sel) { const want = sel.replace(/^\./, ''); for (let c = el; c; c = c.parent) if ((c.className || '').split(/\s+/).includes(want)) return c; return null; },
  };
  return el;
}
const body = mkEl('BODY');
const docLis = [];
const doc = {
  body, createElement: mkEl,
  addEventListener(t, fn, cap) { docLis.push({ t, fn, cap }); },
  removeEventListener(t, fn) { const i = docLis.findIndex((l) => l.t === t && l.fn === fn); if (i >= 0) docLis.splice(i, 1); },
};
let menuClosed = 0, stylesInjected = 0;
const helpSrc = (() => { const a = cc.indexOf('  var _HELP_IMG = '); const b = cc.indexOf('  /**\n   * 공고 카드.', a); assert(a > 0 && b > a, '도움말 블록 추출 실패'); return cc.slice(a, b); })();
const sb = { document: doc, _closeMenu() { menuClosed++; }, _injectStyles() { stylesInjected++; } };
vm.createContext(sb);
vm.runInContext(helpSrc + '\n; this.__h = { showHelp, _closeHelp };', sb);
const H = sb.__h;
const overlays = () => body.children.filter((c) => c.className === 'pchelpov');
const keyEsc = () => docLis.filter((l) => l.t === 'keydown').forEach((l) => l.fn({ key: 'Escape', stopPropagation() {} }));

H.showHelp('nope');
ok('⑤ 모르는 키 = 아무것도 안 띄움(메뉴는 닫음)', overlays().length === 0 && menuClosed === 1);

H.showHelp('gate');
let ov = overlays()[0];
ok('③ body 직속 오버레이 1개', overlays().length === 1 && ov.attrs.role === 'dialog');
const img = ov.children.find((c) => c.tagName === 'IMG');
ok('③ 그 그림을 띄운다', img && img.src === src[1] && /투입금지설정/.test(img.alt));
ok('③ 메뉴는 닫히고 스타일은 주입', menuClosed === 2 && stylesInjected >= 1);
H.showHelp('gate');
ok('③ 두 번 눌러도 오버레이는 1개', overlays().length === 1);
keyEsc();
ok('③ Esc 로 닫히고 키 리스너도 풀린다', overlays().length === 0 && docLis.filter((l) => l.t === 'keydown').length === 0);

H.showHelp('gate'); ov = overlays()[0];
ov._lis.find((l) => l.t === 'click').fn({ target: ov.children.find((c) => c.tagName === 'IMG') });
ok('③ 그림 자체를 눌러도 안 닫힌다', overlays().length === 1);
ov._lis.find((l) => l.t === 'click').fn({ target: ov });
ok('③ 배경을 누르면 닫힌다', overlays().length === 0);
H.showHelp('gate'); ov = overlays()[0];
ov._lis.find((l) => l.t === 'click').fn({ target: ov.children.find((c) => c.className === 'pchelpx') });
ok('③ ✕ 로 닫힌다', overlays().length === 0);

H.showHelp('gate'); ov = overlays()[0];
ov.children.find((c) => c.tagName === 'IMG').onerror();
const fail = ov.children.find((c) => c.className === 'pchelpfail');
ok('④ 그림 실패 = 실패 문구(빈 화면 금지)', fail && /불러오지 못했습니다/.test(fail.textContent));
H._closeHelp();

console.log(`reviewerGateHelp: ${pass} passed`);
