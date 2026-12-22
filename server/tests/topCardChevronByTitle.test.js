/**
 * topCardChevronByTitle.test.js — 작업보드 상단 카드 제목줄: 접기/펼치기 화살표(∨)는 이름 바로 뒤 (결정 518)
 * 실행: node tests/topCardChevronByTitle.test.js
 *
 * 사용자 요청 2026-12-21: 「작업조건/진행현황/제출물 미리보기/C/S대화 접고펼치는 화살표를 우측끝이 아닌 이름오른쪽에」.
 * 종전: `.tp3hint{margin-left:auto}` 가 힌트+화살표를 오른쪽 끝으로 밀었다.
 * 이 가드가 막는 것(되돌리면 화살표가 다시 오른쪽 끝으로 간다):
 *  ① 제목줄 마크업 순서 — 이름 → 화살표 → (광고주 알림 배지) → 힌트 → 나머지(공고 N·요약 없음 배지 · rvsub · [전체보기]).
 *  ② 힌트가 오른쪽 끝으로 미는 `margin-left:auto` 가 없다(오른쪽 끝은 배지·rvsub·버튼이 각자 가진다).
 *  ③ C/S 머리줄은 힌트가 남는 자리를 먹어 [전체보기] 가 종전처럼 오른쪽 끝에 남는다.
 * ★ 접힘 회전 · 힌트 hover 표시 · 제목줄 높이(40px)는 이 가드가 건드리지 않는다(기존 workboardTopC 가드 + 픽셀 실측).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const FE = (p) => fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', p), 'utf8').replace(/\r\n/g, '\n');
const WD = FE('workdesk.html');
const CS = FE('js/workdesk-cs-mini.js');

let pass = 0, fail = 0;
const t = (name, cond, detail) => { if (cond) { pass++; console.log('  ✓', name); } else { fail++; console.log('  ✗', name, detail || ''); } };

const CHEV = '<span class="tp3chev">∨</span>';
const HINT = '<span class="tp3hint">접기/펼치기</span>';
// 제목줄 템플릿 전수(마크업 안 `topcardhd` 가 들어간 곳) — 6곳이어야 한다(작업 조건 2 · 진행 현황 · 제출물 미리보기 · 협업/댓글 · C/S)
const heads = [];
for (const [src, text] of [['workdesk.html', WD], ['workdesk-cs-mini.js', CS]]) {
  const re = /<div class="[^"]*topcardhd[^"]*"[^>]*onclick="_topToggle\(\)"[^>]*>([\s\S]*?)<\/div>/g;
  let m; while ((m = re.exec(text))) heads.push({ src, inner: m[1] });
}
console.log('A) 제목줄 마크업 순서');
t('제목줄 템플릿 6곳(작업 조건 2 · 진행 현황 · 제출물 미리보기 · 협업/댓글 · C/S)', heads.length === 6, 'found ' + heads.length);
for (const h of heads) {
  const name = h.inner.replace(/<[\s\S]*$/, '').trim();       // 이름 글자(첫 태그 앞까지)
  const afterName = h.inner.slice(h.inner.indexOf(name) + name.length);
  t(`「${name}」 이름 바로 뒤에 화살표(∨)`, afterName.startsWith(CHEV), afterName.slice(0, 60));
  const iChev = h.inner.indexOf(CHEV), iHint = h.inner.indexOf(HINT);
  const between = h.inner.slice(iChev + CHEV.length, iHint);
  t(`「${name}」 힌트는 화살표 뒤 — 사이엔 광고주 안 읽은 수 배지(rtbadge)만 올 수 있다`,
    iChev >= 0 && iHint > iChev && (between === '' || /^<span class="rtbadge"[^>]*><\/span>$/.test(between)), between);
  for (const tail of ['cndwarn', 'rvsub', '<button']) {
    const k = h.inner.indexOf(tail === '<button' ? tail : `class="${tail}"`);
    if (k >= 0) t(`「${name}」 ${tail} 는 힌트 뒤(기존 오른쪽 끝 요소 보존)`, k > iHint, `${k} <= ${iHint}`);
  }
}
const adv = heads.find((h) => h.inner.startsWith('협업/댓글'));
t('협업/댓글: 안 읽은 수 배지(rtbadge)는 화살표 바로 뒤 — 이름 곁에 남는다',
  !!adv && adv.inner.slice(adv.inner.indexOf(CHEV) + CHEV.length).startsWith('<span class="rtbadge"'), adv && adv.inner);

console.log('B) CSS');
const cssRule = (sel) => { const i = WD.indexOf(sel + '{'); return i < 0 ? null : WD.slice(i, WD.indexOf('}', i) + 1); };
const hintRule = cssRule('.tp3h .tp3hint');
t('.tp3h .tp3hint 규칙이 있다', !!hintRule);
t('힌트에 margin-left:auto 없음(오른쪽 끝으로 밀지 않는다)', !!hintRule && !/margin-left\s*:\s*auto/.test(hintRule), hintRule);
t('종전 보정 `.rvhd .tp3hint{margin-left:8px}` 폐기(rvsub 와 겹침 방지가 더는 필요 없다)', cssRule('.rvhd .tp3hint') === null);
const chevRule = cssRule('.tp3h .tp3chev');
t('화살표 간격: 이름과 작은 간격(음수 보정 허용 · auto 아님)', !!chevRule && !/margin-left\s*:\s*auto/.test(chevRule), chevRule);
t('접힘 회전 규칙 그대로', /\.tp3grid\.c3\.fold \.tp3chev\{transform:rotate\(-90deg\)\}/.test(WD));
t('C/S 머리줄: 힌트가 남는 자리를 먹어 [전체보기] 는 오른쪽 끝 (margin-right:auto)',
  /\.wdcsmini-head \.tp3hint\{[^}]*margin-right\s*:\s*auto/.test(WD));
t('오른쪽 끝 요소 보존: .rvsub 는 margin-left:auto 그대로(미리보기 안내는 오른쪽 끝)', /\.rvpane \.rvhd \.rvsub\{[^}]*margin-left:auto/.test(WD));
t('작업 조건 배지(.cndwarn)는 제목줄 안에서 힌트 바로 뒤(이름 곁) — 종전 이름 곁 자리 보존, 제목줄 밖 .cndwarn 규칙은 그대로',
  /\.tp3h \.cndwarn\{margin-left:0\}/.test(WD) && /\n\s*\.cndwarn\{margin-left:auto/.test(WD));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
