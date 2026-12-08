'use strict';
/**
 * 결정 474(UI/UX 점검 2번 마무리 · 사용자 확정 2026-12-09 「나1」) — 직원 화면 글자 + 직원에게 가는 알림 문장의
 * 「구매캡쳐 / 구매 캡처 / 구매 캡쳐 / 구매사진」 → 「구매캡처」(리뷰어 화면은 결정 467 에서 이미). 코드 주석은 대상이 아니다.
 * 같은 단추 짝의 「리뷰캡쳐」(작업보드 폴더 단추·브랜드 폴더 토글 설명)도 맞춤법만 「리뷰캡처」.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const OLD = /구매캡쳐|구매 캡처|구매 캡쳐|구매사진/;

// 주석을 걷어 낸 줄(문자열 안의 // 는 남긴다 — 줄 단위 근사: 줄 머리 주석 · 줄 끝 「 // 」 · 한 줄 /* */ · 여러 줄 /* */ 안)
function codeLines(src) {
  const out = []; let inBlock = null;   // 여러 줄 주석의 닫는 표시('*/' 또는 '-->')
  src.split('\n').forEach((raw, i) => {
    let l = raw;
    if (inBlock) { const e = l.indexOf(inBlock); if (e < 0) return; l = l.slice(e + inBlock.length); inBlock = null; }
    l = l.replace(/\/\*[\s\S]*?\*\//g, '').replace(/<!--[\s\S]*?-->/g, '');
    const s = l.indexOf('/*'), h = l.indexOf('<!--');
    if (h >= 0 && (s < 0 || h < s)) { l = l.slice(0, h); inBlock = '-->'; }
    else if (s >= 0) { l = l.slice(0, s); inBlock = '*/'; }
    if (/^\s*(\/\/|\*)/.test(l)) return;
    l = l.replace(/(^|[^:'"`\\])\/\/\s.*$/, '$1');
    out.push([i + 1, l]);
  });
  return out;
}
function walk(dir, acc) {
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, f.name);
    if (f.isDirectory()) { if (!/^(docs|mockups|node_modules|tests)$/.test(f.name)) walk(p, acc); }
    else if (/\.(js|html)$/.test(f.name)) acc.push(p);
  }
  return acc;
}

let passed = 0;
const t = (name, fn) => { fn(); passed++; console.log('  ✓ ' + name); };

t('① 직원 화면·서버 문장에 옛 표기 0(주석 제외)', () => {
  const files = walk(path.join(ROOT, 'frontend'), []).concat(walk(path.join(ROOT, 'server', 'src'), []));
  const bad = [];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    if (!OLD.test(src)) continue;
    for (const [n, l] of codeLines(src)) if (OLD.test(l)) bad.push(path.relative(ROOT, f) + ':' + n + ' ' + l.trim().slice(0, 90));
  }
  assert.deepStrictEqual(bad, []);
});

t('② 대표 자리 — 작업보드 폴더 단추 · 캡처 미첨부 · 직원 알림 문장', () => {
  const WD = fs.readFileSync(path.join(ROOT, 'frontend', 'workdesk.html'), 'utf8');
  assert.ok(WD.includes("b(it.captureFolderUrl,'buy','🛒','구매캡처')+b(it.folderUrl,'rev','📸','리뷰캡처')"), '폴더 단추 짝');
  assert.ok(WD.includes('<b>구매캡처 미첨부 정밀확인'), '캡처 미첨부 정밀확인');
  const WV = fs.readFileSync(path.join(ROOT, 'server', 'src', 'services', 'writtenVerify.service.js'), 'utf8');
  assert.ok(WV.includes('리뷰어가 구매양식을 제출했으나, 구매캡처를 첨부하지 않았습니다.'), '미첨부 알림 문장');
  const EL = fs.readFileSync(path.join(ROOT, 'server', 'src', 'services', 'reviewerEventLog.service.js'), 'utf8');
  assert.ok(EL.includes("action: '구매캡처 보완 필요.'"), '활동 기록 할 일');
  const CS = fs.readFileSync(path.join(ROOT, 'frontend', 'js', 'cs-inquiry.js'), 'utf8');
  assert.ok(CS.includes('>구매캡처 확인 · 보완 처리</button>'), '1:1 문의 단추');
});

console.log('staffCaptureTerm474: ' + passed + ' passed');
