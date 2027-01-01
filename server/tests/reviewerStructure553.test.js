/**
 * 결정 553 — 리뷰어 화면 구조(전역 다듬기 6묶음). 배치만 바꾸고 동작·문구·저장은 그대로다.
 *
 *  ① 공고(참여 전): [참여하기]와 그 아래 안내 한 줄은 한 묶음(pre-cta)으로 화면 아래에 붙는다 — 단추·안내 칸은 하나씩, 누르면 하는 일은 그대로.
 *  ② 붙은 바: 아이폰 아래 안전 영역만큼 띄운다 · 마지막 카드를 가리지 않게 본문 아래를 비운다 · 선택 창(sheet)보다 아래 층 · 직원용 「리뷰어 화면 미리보기」(body.pv)도 리뷰어와 같은 모습(예외 없음).
 *  ③ 홈 공지: 카드·제목·본문 이름표 + [더보기](처음엔 숨김). 도우미가 없어도 소식은 그려진다(typeof 확인).
 *  ④ 홈 공지 접기는 「잘렸을 때만」: 안 잘리면 접는 표시도 [더보기]도 없다 · 재다가 실패하면 전부 편다(fail-open) · 펴고 접는다.
 *     ★ 고정 공지(rv-npin)는 길어도 접지 않는다 — 위에 세로로 늘 전문(사용자 확정 2026-12-31). 띠가 되는 것은 나머지 공지 묶음(rv-nrow)뿐.
 *  ⑤ 옆으로 넘기는 띠는 손가락 기기에서만(마우스만 있는 PC 는 옆으로 밀 길이 없다 · 알 수 없으면 세로 목록) · 접는 모양은 접는 표시(rv-nfold)가 있을 때만.
 *  ⑥ 종류 탭은 밑줄 탭 — 고른 탭을 채우지 않는다 · 누르는 높이 40px 은 화면 코드 그대로.
 *  ⑦ 받을 금액 합계: 순서만 바꾼다(칸·값 그대로).
 *  ⑧ 리뷰 제출 「주문 상세 정보를 불러오지 못했습니다」 안내는 보통 문단(굵은 글자가 따로 떨어지지 않는다) · 사람이 쓴 글 칸(.ig-value>span)으로 감싸지 않는다.
 *  ⑨ 잠금 안내 글의 줄바꿈 앞에는 띄어쓰기가 있다(한 줄 묶음에서는 줄바꿈을 숨기므로 낱말이 붙지 않게).
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FE = path.join(__dirname, '..', '..', 'frontend');
const read = (f) => fs.readFileSync(path.join(FE, f), 'utf8');
const noComment = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('  ✓ ' + name); };

const CAMP = read('campaign.html');
const IDX = read('index.html');
const RECRUIT = read('recruit.html');
const FRAME_RAW = read('css/reviewer-frame.css');
const FRAME = noComment(FRAME_RAW);
const SEARCH_APP = read('js/search-app.js');

/* 중괄호 짝을 맞춰 함수 본문을 꺼낸다 */
function grabFn(src, name) {
  const at = src.indexOf('function ' + name + '(');
  assert.ok(at >= 0, name + ' 없음');
  let i = src.indexOf('{', at), depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (!depth) return src.slice(at, i + 1); }
  }
  throw new Error(name + ' 끝을 못 찾음');
}
/* 선택자 하나의 선언 묶음(미디어 조건 안이든 밖이든 처음 것) */
function rule(css, sel) {
  const at = css.indexOf(sel + '{');
  assert.ok(at >= 0, '규칙 없음: ' + sel);
  return css.slice(at + sel.length + 1, css.indexOf('}', at));
}

console.log('▶ 결정 553 — 리뷰어 화면 구조');

test('① 공고(참여 전): 참여하기 + 안내 한 줄이 한 묶음(pre-cta) · 하나씩 · 하는 일 그대로', () => {
  const m = CAMP.match(/<div class="pre-cta" id="preCta">([\s\S]*?)\n {6}<\/div>/);
  assert.ok(m, 'pre-cta 묶음');
  assert.ok(/<button class="btn" id="joinBtn" onclick="onJoin\(\)">참여하기<\/button>/.test(m[1]), '참여하기 단추(하는 일 그대로)');
  assert.ok(/id="preFootNote"/.test(m[1]), '안내 한 줄');
  assert.strictEqual(CAMP.split('id="joinBtn"').length - 1, 1, '참여하기 단추는 하나');
  assert.strictEqual(CAMP.split('id="preFootNote"').length - 1, 1, '안내 칸은 하나');
  const pre = CAMP.slice(CAMP.indexOf('id="vPre"'));
  assert.ok(pre.indexOf('id="preCta"') > 0 && pre.indexOf('id="preCta"') < pre.indexOf('id="vJoined"'), '묶음은 참여 전 화면(vPre) 안');
});

test('② 붙은 바: 안전 영역 · 마지막 카드 안 가림 · 선택 창보다 아래 층 · 직원용 미리보기도 같은 모습', () => {
  const bar = rule(FRAME, 'html:root #vPre .pre-cta');
  assert.ok(/position:fixed/.test(bar) && /bottom:0/.test(bar), '아래에 붙는다');
  assert.ok(/env\(safe-area-inset-bottom\)/.test(bar), '아이폰 아래 안전 영역');
  assert.ok(/width:min\(600px,100%\)/.test(bar), 'PC 에서는 본문 폭(600px)만큼');
  assert.ok(/max-width:600px/.test(CAMP.match(/\.wrap\{[^}]*\}/)[0]), '본문 폭이 600px 이다(바 폭의 근거)');
  const z = +bar.match(/z-index:(\d+)/)[1];
  const sheetZ = +CAMP.match(/\.sheet-ovl\{[^}]*z-index:(\d+)/)[1];
  assert.ok(z < sheetZ, `바(${z})는 선택 창(${sheetZ})보다 아래 층`);
  const pad = rule(FRAME, 'html:root #vPre>.sec');
  assert.ok(/padding-bottom:calc\(\d+px \+ env\(safe-area-inset-bottom\)\)/.test(pad), '본문 아래를 비운다');
  /* 직원용 「리뷰어 화면 미리보기」(campaign.html?preview=1 · 새 탭 · body.pv)는 리뷰어가 실제로 보는 화면을 보여 주는 것 — 붙은 바에 미리보기 예외를 두지 않는다 */
  assert.ok(/document\.body\.classList\.add\('pv'\)/.test(CAMP), '직원용 미리보기 표시(body.pv)가 화면 코드에 있다');
  assert.ok(!/body\.pv[^{}]*(pre-cta|#vPre)/.test(FRAME) && !/body\.pv[^{}]*(pre-cta|#vPre)/.test(noComment(CAMP)), '미리보기 전용 예외 없음(리뷰어와 같은 모습)');
  assert.ok(+CAMP.match(/#pvBar\{[^}]*z-index:(\d+)/)[1] > z && /#pvBar\{position:sticky;top:0/.test(CAMP), '미리보기 띠는 위쪽(붙은 바와 자리가 다르다)');
});

test('③ 홈 공지: 이름표 + [더보기](처음엔 숨김) · 도우미가 없어도 소식은 그려진다', () => {
  const fn = grabFn(IDX, 'loadReviewerNoticesHome');
  assert.ok(/<div class="rv-ncard\$\{n\.pinned \? ' rv-npin' : ''\}"/.test(fn), '카드 이름표 + 고정 공지 표시(rv-npin — 서버가 준 pinned 그대로)');
  assert.ok(/<span class="rv-ptxt rv-ntitle"/.test(fn), '제목 이름표(사람이 쓴 글 칸 유지)');
  assert.ok(/<div class="rv-ptxt rv-nbody"/.test(fn), '본문 이름표(사람이 쓴 글 칸 유지)');
  assert.ok(/<button type="button" class="rv-nmore" hidden aria-expanded="false" onclick="_rvNoticeMore\(this\)">더보기<\/button>/.test(fn), '[더보기]는 처음엔 숨김');
  const calls = fn.match(/_rvNoticeStrip\(/g) || [];
  const guarded = fn.match(/if \(typeof _rvNoticeStrip === 'function'\) _rvNoticeStrip\(/g) || [];
  assert.ok(calls.length >= 3 && guarded.length === calls.length, `도우미 호출은 전부 typeof 확인 뒤(${guarded.length}/${calls.length})`);
  assert.ok(/window\._rvNoticeMore = _rvNoticeMore/.test(IDX), '[더보기]가 부르는 함수가 전역에 있다');
  assert.ok(/const rest = list\.filter\(n => !n\.pinned\);\s*wrap\.innerHTML = list\.filter\(n => n\.pinned\)\.map\(card\)\.join\(""\) \+ \(rest\.length \? '<div class="rv-nrow">' \+ rest\.map\(card\)\.join\(""\) \+ '<\/div>' : ''\);/.test(fn), '고정 공지는 묶음 밖(위) · 나머지는 한 줄 묶음(rv-nrow) 안');
});

/* ④ 가짜 화면 요소로 실제 함수를 돌린다 */
function fakeCard({ bodyCut = false, titleCut = false, open = false, noBody = false, pinned = false }) {
  const cls = new Set(['rv-ncard']); if (open) cls.add('rv-nopen'); if (pinned) cls.add('rv-npin');
  const classList = { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c), toggle: (c, on) => { (on === undefined ? !cls.has(c) : on) ? cls.add(c) : cls.delete(c); } };
  const btn = { hidden: true, textContent: '더보기', attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  /* 접는 표시가 있을 때만 잘린다(실제 화면과 같다) */
  const part = (cut) => ({ get scrollHeight() { return 100; }, get clientHeight() { return cut && cls.has('rv-nfold') ? 40 : 100; } });
  const body = noBody ? null : part(bodyCut), title = part(titleCut);
  const card = { classList, cls, btn, querySelector: (s) => (s === '.rv-nmore' ? btn : s === '.rv-nbody' ? body : s === '.rv-ntitle' ? title : null) };
  btn.closest = () => card;
  return card;
}
function fakeWrap(cards) {
  const mkCls = () => { const cls = new Set(); return { cls, classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c), toggle: (c, on) => { on ? cls.add(c) : cls.delete(c); } } }; };
  const sel = (list) => ({ querySelectorAll: (q) => (q === '.rv-ncard' ? list : q === '.rv-nfold' ? list.filter((c) => c.cls.has('rv-nfold')) : []),
    find: (q) => (q === '.rv-nopen' ? list.find((c) => c.cls.has('rv-nopen')) || null : q === '.rv-npin' ? list.find((c) => c.cls.has('rv-npin')) || null : null) });
  /* 실제 화면과 같다: 고정 카드는 칸 바로 아래, 나머지는 한 줄 묶음(rv-nrow) 안 — 나머지가 없으면 묶음도 없다 */
  const rest = cards.filter((c) => !c.cls.has('rv-npin'));
  let row = null;
  if (rest.length) { const a = sel(rest); row = { ...mkCls(), querySelectorAll: a.querySelectorAll, querySelector: a.find, scrollLeft: 0 }; rest.forEach((c) => { c.parentNode = row; }); }
  const all = sel(cards);
  const wrap = { ...mkCls(), row, querySelectorAll: all.querySelectorAll, querySelector: (q) => (q === '.rv-nrow' ? row : all.find(q)), stripOn: () => !!row && row.cls.has('rv-nstrip') };
  cards.filter((c) => c.cls.has('rv-npin')).forEach((c) => { c.parentNode = wrap; });
  return wrap;
}
function loadNoticeFns(touch = true) {
  const ctx = { window: touch === null ? {} : { matchMedia: (q) => { if (touch === 'throw') throw new Error('matchMedia 실패'); ctx.asked = q; return { matches: !!touch }; } }, ResizeObserver: undefined };
  vm.createContext(ctx);
  vm.runInContext('let _rvNoticeRO = null;\n' + grabFn(IDX, '_rvNoticeFit') + '\n' + grabFn(IDX, '_rvNoticeStrip') + '\n' + grabFn(IDX, '_rvNoticeMore') + '\nthis.fit=_rvNoticeFit;this.strip=_rvNoticeStrip;this.more=_rvNoticeMore;', ctx);
  return ctx;
}

test('④ 접기는 잘렸을 때만 · 실패하면 전부 편다 · 펴고 접는다', () => {
  const f = loadNoticeFns();
  const short = fakeCard({}), longB = fakeCard({ bodyCut: true }), longT = fakeCard({ titleCut: true, noBody: true });
  const wrap = fakeWrap([short, longB, longT]);
  f.strip(wrap, 3);
  assert.ok(wrap.stripOn() && !wrap.cls.has('rv-nstrip'), '2건 이상이면 띠 표시(묶음에 · 바깥 칸에는 아님)');
  assert.ok(!short.cls.has('rv-nfold') && short.btn.hidden === true, '안 잘리는 글: 접는 표시도 [더보기]도 없다');
  assert.ok(longB.cls.has('rv-nfold') && longB.btn.hidden === false, '본문이 잘리는 글: 접고 [더보기]');
  assert.ok(longT.cls.has('rv-nfold') && longT.btn.hidden === false, '제목만 잘려도 [더보기](본문이 없어도 죽지 않는다)');

  f.more(longB.btn);
  assert.ok(longB.cls.has('rv-nopen') && !longB.cls.has('rv-nfold'), '[더보기] → 편다');
  assert.strictEqual(longB.btn.textContent, '접기'); assert.strictEqual(longB.btn.attrs['aria-expanded'], 'true');
  assert.ok(wrap.row.cls.has('rv-nany-open'), '띠에서 하나를 펴면 나머지는 제 높이');
  /* 띠에서 편 카드는 화면 안으로(옆으로만) — 카드 왼쪽이 띠 안쪽 여백 자리에 오게 */
  { const g = loadNoticeFns(true); const c = fakeCard({ bodyCut: true }); const w = fakeWrap([fakeCard({}), c]); g.strip(w, 2);
    w.row.scrollLeft = 100; w.row.getBoundingClientRect = () => ({ left: 0 }); c.getBoundingClientRect = () => ({ left: 180 });
    g.getComputedStyle = () => ({ paddingLeft: '16px' }); g.more(c.btn);
    assert.strictEqual(w.row.scrollLeft, 100 + 180 - 0 - 16, '편 카드를 띠 왼쪽으로 데려온다');
    const before = w.row.scrollLeft; g.more(c.btn); assert.strictEqual(w.row.scrollLeft, before, '접을 때는 움직이지 않는다'); }
  f.fit(wrap);
  assert.ok(longB.cls.has('rv-nopen') && !longB.cls.has('rv-nfold') && longB.btn.hidden === false, '다시 재도 편 카드는 그대로(다시 접히지 않는다 · [접기]가 남는다)');
  f.more(longB.btn);
  assert.ok(!longB.cls.has('rv-nopen') && longB.cls.has('rv-nfold') && longB.btn.textContent === '더보기', '[접기] → 다시 접는다');
  assert.ok(!wrap.row.cls.has('rv-nany-open'));

  /* 고정 공지: 길어도 접지 않는다(접는 표시 없음 · [더보기] 없음) · 띠에 들어가지 않는다 — 같은 목록의 다른 긴 공지는 접고, 둘 이상이면 그것들만 띠 */
  { const g = loadNoticeFns(true); const pin = fakeCard({ bodyCut: true, titleCut: true, pinned: true }), o1 = fakeCard({ bodyCut: true }), o2 = fakeCard({}); const w = fakeWrap([pin, o1, o2]);
    g.strip(w, 3);
    assert.ok(!pin.cls.has('rv-nfold') && pin.btn.hidden === true, '고정 공지는 접지 않는다');
    assert.ok(pin.parentNode === w && w.row.querySelectorAll('.rv-ncard').length === 2, '고정 공지는 묶음 밖 · 나머지 2건이 묶음');
    assert.ok(w.stripOn(), '나머지가 2건이면 그것들만 띠');
    assert.ok(o1.cls.has('rv-nfold') && o1.btn.hidden === false, '고정하지 않은 긴 공지는 접는다');
    pin.cls.add('rv-nfold'); g.fit(w);
    assert.ok(!pin.cls.has('rv-nfold') && pin.btn.hidden === true, '접는 표시가 어쩌다 붙어도 다시 잴 때 뗀다');
    const w1 = fakeWrap([fakeCard({ bodyCut: true, pinned: true }), fakeCard({ bodyCut: true })]); g.strip(w1, 2);
    assert.ok(!w1.stripOn(), '고정 1 + 나머지 1 = 띠 아님(묶음에 1건뿐 — 전체 건수로 세지 않는다)');
    const sp = fakeCard({ bodyCut: true, pinned: true }); sp.cls.add('rv-nfold');   /* 묶음이 없어도(고정 공지뿐) 재는 단계까지 간다 — 붙어 있던 접는 표시를 뗀다 */
    const solo = fakeWrap([sp]); assert.doesNotThrow(() => g.strip(solo, 1));
    assert.ok(solo.row === null && solo.querySelectorAll('.rv-nfold').length === 0, '고정 공지뿐이면 묶음도 없고 전문'); }

  const one = fakeWrap([fakeCard({ bodyCut: true })]);
  f.strip(one, 1);
  assert.ok(!one.stripOn(), '1건이면 띠가 아니다');
  const none = fakeWrap([fakeCard({}), fakeCard({})]); none.row.cls.add('rv-nstrip');
  f.strip(none, 0);
  assert.ok(!none.stripOn(), '0건·실패면 띠 표시를 뗀다');
  assert.doesNotThrow(() => f.strip(fakeWrap([]), 0), '묶음이 없어도 죽지 않는다');

  /* 재다가 터지면: 접어 둔 것을 전부 편다 */
  const a = fakeCard({ bodyCut: true }), boom = fakeCard({});
  boom.querySelector = (s) => { if (s === '.rv-nmore') return boom.btn; throw new Error('측정 실패'); };
  const w2 = fakeWrap([a, boom]);
  assert.doesNotThrow(() => f.strip(w2, 2));
  assert.ok(!a.cls.has('rv-nfold') && !boom.cls.has('rv-nfold'), '실패하면 접는 표시가 하나도 남지 않는다(글 전부 보임)');
  assert.doesNotThrow(() => f.strip(null, 3), '칸이 없어도 죽지 않는다');
});

test('⑤ 띠는 손가락 기기에서만(알 수 없으면 세로 목록) · 접는 모양은 접는 표시가 있을 때만', () => {
  const three = () => fakeWrap([fakeCard({}), fakeCard({ bodyCut: true }), fakeCard({})]);
  const t = loadNoticeFns(true); const w1 = three(); t.strip(w1, 3);
  assert.ok(w1.stripOn(), '손가락 기기: 띠');
  assert.strictEqual(t.asked, '(hover:none),(pointer:coarse)', '손가락 기기 조건');
  const pc = loadNoticeFns(false); const w2 = three(); pc.strip(w2, 3);
  assert.ok(!w2.stripOn(), '마우스 PC: 세로 목록(옆으로 밀 길이 없다)');
  assert.ok(w2.querySelectorAll('.rv-nfold').length === 1, 'PC 에서도 긴 글 접기는 한다');
  for (const how of [null, 'throw']) { const f = loadNoticeFns(how); const w = three(); assert.doesNotThrow(() => f.strip(w, 3)); assert.ok(!w.stripOn(), '알 수 없으면 세로 목록(' + how + ')'); assert.ok(w.querySelectorAll('.rv-nfold').length === 1, '접기는 그대로'); }
  assert.ok(!/@media/.test(FRAME), '틀 파일에 화면 조건 묶음이 없다(띠 여부는 화면 코드 한 곳이 정한다)');
  assert.ok(/#reviewerNoticeList \.rv-nrow\.rv-nstrip\{[^}]*display:flex[^}]*overflow-x:auto/.test(FRAME), '띠 모양은 묶음(rv-nrow)에만');
  assert.ok(!/#reviewerNoticeList\.rv-nstrip/.test(FRAME), '바깥 칸 전체를 띠로 만드는 규칙은 없다(고정 공지가 띠에 끌려 들어간다)');
  const clamps = FRAME.match(/[^{}]*\{[^}]*-webkit-line-clamp[^}]*\}/g) || [];
  const mine = clamps.filter((r) => /rv-n(body|title)/.test(r));
  assert.ok(mine.length >= 2 && mine.every((r) => /\.rv-nfold /.test(r.split('{')[0])), '접는 모양은 rv-nfold 아래에서만(표시가 없으면 글 전부)');
  assert.ok(/min-height:40px/.test(rule(FRAME, 'html:root .rv-nmore')), '[더보기] 누르는 높이 40px');
});

test('⑥ 종류 탭은 밑줄 탭 · 누르는 높이는 화면 코드 그대로', () => {
  const on = rule(FRAME, 'html:root .rc-kt:is(.on,[aria-pressed="true"])');
  assert.ok(/border-bottom-color:var\(--t1\) !important/.test(on), '고른 탭 = 밑줄');
  assert.ok(!/background:var\(--t1\)/.test(on), '고른 탭을 채우지 않는다');
  const base = rule(FRAME, 'html:root .rc-kt');
  assert.ok(/background:none !important/.test(base) && /border-radius:0 !important/.test(base), '안 고른 탭도 칸 모양이 없다');
  assert.ok(!/min-height|height:/.test(base), '틀이 높이를 건드리지 않는다');
  assert.ok(/\.rc-kt\{[^}]*min-height:40px/.test(IDX), '누르는 높이 40px(홈)');
  assert.ok((RECRUIT.match(/class="rc-kt"[^>]*style="[^"]*min-height:40px/g) || []).length >= 3, '누르는 높이 40px(공유 목록 — 단추마다 직접 적혀 있다)');
});

test('⑦ 받을 금액 합계: 순서만 바꾼다(칸·값 그대로)', () => {
  assert.ok(/order:1/.test(rule(FRAME, 'html:root .sumcard>.sumtot')), '합계가 위');
  assert.ok(/order:3/.test(rule(FRAME, 'html:root .sumcard>.sumrow')), '내역은 그 아래');
  const card = IDX.slice(IDX.indexOf('id="reviewEarnings"'), IDX.indexOf('id="reviewEarnings"') + 1600);
  for (const id of ['reProd', 'reRev', 'reTot']) assert.ok(card.includes(`id="${id}"`), '값 칸 ' + id);
  assert.ok(card.indexOf('id="reProd"') < card.indexOf('id="reTot"'), '화면 코드의 순서는 그대로(읽어 주는 순서 = 내역 → 합계)');
});

test('⑧ 리뷰 제출 「주문 상세 정보를 불러오지 못했습니다」 안내는 보통 문단 · 사람이 쓴 글 칸으로 감싸지 않는다', () => {
  const at = SEARCH_APP.indexOf('⚠ 주문 상세 정보를 불러오지 못했습니다.');
  assert.ok(at > 0);
  const head = noComment(SEARCH_APP.slice(at - 420, at));
  assert.ok(/<div class="ig-value" style="display:block;[^"]*">` \+\s*`$/.test(head), '값 칸을 보통 문단으로(display:block) — 바로 안내 글이 온다(<span> 없음)');
});

test('⑨ 잠금 안내 글: 줄바꿈 앞에 띄어쓰기', () => {
  const brs = CAMP.match(/[^\n]{0,30}<br\/>참여 후에 확인할 수 있어요\./g) || [];
  assert.ok(brs.length >= 3, '잠금 안내 글 ' + brs.length);
  brs.forEach((s) => assert.ok(/ <br\/>참여 후에/.test(s), '띄어쓰기 없음: ' + s));
  assert.ok(/html:root #preLockBox \.s br\{display:none\}/.test(FRAME), '한 줄 묶음에서는 줄바꿈을 숨긴다');
});

console.log(`reviewerStructure553: ${passed} passed`);
