'use strict';
/**
 * 결정 534(UI/UX 점검 2026-12-04 R-04) — 리뷰어 홈: 응답이 늦으면 「불러오는 중...」만 20~30초 도는 대신 6초 뒤
 * **같은 줄·같은 높이**로 「조금 늦어지고 있어요 · 다시 불러오기」. 칸: 모집공고 · 소식·공지 · 1:1문의(리뷰내역은 자기 15초 안내가 있어 제외).
 * 실물 도우미(_rhLoadingInner·_rhSlowPaint·_rhSlowStart·_rhSlowStop·_rhSlowRetry)를 잘라 가짜 시계로 돌리고, 네 칸의 배선을 본다.
 * 브라우저 실측(높이 불변·한 줄·누르는 자리)은 미리보기 캡처에서.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const IX = fs.readFileSync(path.resolve(__dirname, '..', '..', 'frontend', 'index.html'), 'utf8');
function cut(src, name) {
  const i = src.search(new RegExp('(async )?function ' + name + '\\('));
  if (i < 0) throw new Error(name + ' 없음');
  let d = 0, j = src.indexOf(') {', i) + 2;   // 기본값 매개변수(opts = {})의 중괄호를 건너뛴다
  for (; j < src.length; j++) { if (src[j] === '{') d++; else if (src[j] === '}' && --d === 0) break; }
  return src.slice(i, j + 1);
}
const fnSrc = (n) => cut(IX, n);

function sandbox() {
  const timers = []; const els = [];
  const ctx = {
    setTimeout: (f, ms) => { const t = { f, ms, done: false }; timers.push(t); return t; },
    clearTimeout: (t) => { if (t) t.done = true; },
    document: { querySelectorAll: (q) => els.filter((e) => q === '[data-rh-loading="' + e.key + '"]') },
  };
  vm.createContext(ctx);
  const head = IX.slice(IX.indexOf('var _RH_SLOW_MS'), IX.indexOf('function _rhLoadingInner('));
  vm.runInContext(head + ['_rhLoadingInner', '_rhSlowPaint', '_rhSlowStart', '_rhSlowLatest', '_rhBustTake', '_rhSlowStop', '_rhSlowRetry'].map(fnSrc).join('\n')
    + '\nthis.latest=_rhSlowLatest;this.bust=_rhBustTake;this.start=_rhSlowStart;this.stop=_rhSlowStop;this.retry=_rhSlowRetry;this.inner=_rhLoadingInner;this.MS=_RH_SLOW_MS;', ctx);
  const tick = () => timers.filter((t) => !t.done).forEach((t) => { t.done = true; t.f(); });
  const el = (key) => { const e = { key, innerHTML: ctx.inner(key) }; els.push(e); return e; };
  return { ctx, tick, el, timers };
}

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('  ✓ ' + name); };

test('① 6초 뒤 같은 줄이 「조금 늦어지고 있어요 · 다시 불러오기」 — 그 전엔 「불러오는 중...」', () => {
  const { ctx, tick, el, timers } = sandbox();
  assert.strictEqual(ctx.MS, 6000);
  const line = el('recruit');
  assert.ok(/불러오는 중\.\.\./.test(line.innerHTML));
  ctx.start('recruit', () => {});
  assert.strictEqual(timers[0].ms, 6000);
  tick();
  assert.ok(/조금 늦어지고 있어요 · <button type="button" class="rh-slow-retry" onclick="_rhSlowRetry\('recruit'\)">다시 불러오기<\/button>/.test(line.innerHTML), line.innerHTML);
  assert.ok(/fa-spin/.test(line.innerHTML), '돌아가는 표시는 그대로(아직 기다리는 중)');
});

test('② 제때 오면(끝 표시) 시계가 꺼져 늦음 글이 안 뜬다', () => {
  const { ctx, tick, el } = sandbox();
  const line = el('cs'); const t = ctx.start('cs', () => {}); ctx.stop('cs', t); tick();
  assert.ok(/불러오는 중/.test(line.innerHTML) && !/늦어지고/.test(line.innerHTML));
});

test('③ [다시 불러오기] — 「불러오는 중」으로 되돌리고 같은 칸을 다시 부른다 · 앞 요청의 마무리가 새 시계를 끄지 않는다', () => {
  const { ctx, tick, el } = sandbox();
  const line = el('notice'); let n = 0;
  const reload = () => { n++; return ctx.start('notice', reload); };
  const t1 = reload(); tick();
  assert.ok(/늦어지고/.test(line.innerHTML));
  ctx.retry('notice');
  assert.strictEqual(n, 2, '다시 불렀다');
  assert.ok(/불러오는 중/.test(line.innerHTML) && !/늦어지고/.test(line.innerHTML));
  assert.strictEqual(ctx.latest('notice', t1), false, '앞 요청이 늦게 끝나면 버린다(최신 부름만 그림)');
  ctx.stop('notice', t1);   // 앞(첫) 요청이 늦게 끝남 — 표가 달라 새 시계는 그대로
  tick();
  assert.ok(/늦어지고/.test(line.innerHTML), '두 번째도 늦으면 다시 안내');
});

test('③-2 [다시 불러오기]는 주소에 _r 를 한 번만 붙인다(멈춘 같은 주소 요청 뒤에 줄 서지 않게)', () => {
  const { ctx } = sandbox();
  let seen = null;
  const reload = () => { seen = ctx.bust('cs'); return ctx.start('cs', reload); };
  reload(); assert.strictEqual(seen, 0, '처음 부름엔 없음');
  ctx.retry('cs'); assert.ok(seen > 0, '다시 불러오기엔 _r');
  reload(); assert.strictEqual(seen, 0, '한 번 쓰고 지움');
});

test('④ 네 칸 배선 — 시작·끝(마무리)·자리 표시·그려진 줄', () => {
  const body = (n) => fnSrc(n);
  for (const [fn, key] of [['loadRecruitPreview', 'recruit'], ['loadReviewerNoticesHome', 'notice'], ['loadCsInbox', 'cs']]) {
    const b = body(fn);
    assert.ok(new RegExp("const slowT = _rhSlowStart\\('" + key + "', " + fn + '\\)').test(b), fn + ' 시작');
    assert.ok(new RegExp("finally \\{ _rhSlowStop\\('" + key + "', slowT\\); \\}").test(b), fn + ' 끝은 finally(실패·시간 초과도)');
    assert.ok(new RegExp("const bust = _rhBustTake\\('" + key + "'\\)").test(b), fn + ' _r');
    assert.strictEqual((b.match(new RegExp("if \\(!_rhSlowLatest\\('" + key + "', slowT\\)\\) return;", 'g')) || []).length, 2, fn + ' 성공·실패 둘 다 최신만');
  }
  assert.ok(/"\/api\/campaign\/list" \+ \(bust \? "\?_r=" \+ bust : ""\)/.test(body('loadRecruitPreview')));
  assert.ok(/"\/api\/reviewer\/notices" \+ \(bust \? "\?_r=" \+ bust : ""\)/.test(body('loadReviewerNoticesHome')));
  assert.ok(/bust \? \{ _r: bust \} : \{\}/.test(body('loadCsInbox')));
  for (const [id, key] of [['recruitPreviewList', 'recruit'], ['recruitPreviewList2', 'recruit'], ['csInboxList', 'cs'], ['reviewerNoticeList', 'notice']]) {
    assert.ok(new RegExp('id="' + id + '"[^>]*>\\s*<div class="empty-state"[^>]*data-rh-loading="' + key + '"').test(IX), id + ' 첫 화면 줄');
  }
  assert.ok(/data-rh-loading="cs">\$\{_rhLoadingInner\('cs'\)\}/.test(body('renderCsInbox')), '문의 목록 다시 그려도 늦음 글 유지');
});

test('⑤ 높이를 바꾸지 않는 모양 — 단추는 글자 모양(여백·테두리 0) · 누르는 자리는 ::after 로만 넓힘 · var(먼저 불려도 멈춤 없음)', () => {
  const css = (IX.match(/\.rh-slow-retry \{[^}]*\}/) || [''])[0];
  assert.ok(/border:0/.test(css) && /background:none/.test(css) && /padding:0/.test(css) && /margin:0/.test(css) && /font:inherit/.test(css) && /color:#1f4fa3/.test(css), css);   // 결정 541: 링크·상태 글자색(종전 #0066cc)
  assert.ok(/\.rh-slow-retry::after \{ content:''; position:absolute; inset:-10px -8px; \}/.test(IX));
  assert.ok(/var _rhSlow = \{\};/.test(IX));
});

console.log('reviewerHomeSlowNotice534: ' + passed + ' passed');
