/**
 * campaignTopMarksNoOverlap.test.js — 카드 위쪽의 왼쪽 표시(리본·인기·관리자 버튼)와 오른쪽 배지는 서로 올라타지 않는다(결정 467 추기).
 *
 * 둘 다 있는 카드만 한 줄(.pt-top)로 묶고, 하나뿐이거나 없는 카드는 종전 모양 그대로다.
 * ★ 공용 카드 모듈(campaign-cards.js) 전체를 실행해 window.CampCards 로만 본다. CSS 는 원본 글자로 본다(실제 배치는 브라우저에서 확인).
 * 실행: node tests/campaignTopMarksNoOverlap.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');

let failed = 0, n = 0;
function ok(msg, cond, got) {
  n++;
  if (cond) { console.log(`  ✓ ${msg}`); return; }
  failed++; console.log(`  ✗ ${msg}${got === undefined ? '' : ' — 실제 ' + JSON.stringify(got)}`);
}

const src = read('../frontend/js/campaign-cards.js');
const el = () => ({ style: {}, appendChild() {}, setAttribute() {} });
const sb = { window: { addEventListener() {} }, console, setTimeout, API_BASE_URL: '',
  document: { head: el(), body: el(), createElement: el, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} } };
vm.createContext(sb);
vm.runInContext(src, sb);
const CC = sb.window.CampCards;
CC.setServerNow('2027-01-07T05:00:00.000Z');

const card = (id, o) => ({ id, title: id, participation_mode: true, status: 'active', daily_limit: 5, recruit_total: 100,
  stateReason: null, willResume: null, ...o });

const count = (html, re) => (html.match(re) || []).length;
const openTag = cls => new RegExp(`<div class="${cls}">`, 'g');

/* <div class="pt-top"> 안쪽 — div 짝을 세어 자기 닫는 태그까지 */
function inside(html) {
  const head = '<div class="pt-top">';
  const at = html.indexOf(head);
  if (at < 0) return '';
  const re = /<div\b|<\/div>/g;
  re.lastIndex = at + head.length;
  let depth = 1, m;
  while ((m = re.exec(html))) {
    depth += m[0] === '</div>' ? -1 : 1;
    if (!depth) return html.slice(at + head.length, m.index);
  }
  return '';
}

function wrapped(name, html) {
  const box = inside(html);
  const badges = box.indexOf('<div class="pt-badges">');
  const left = box.indexOf('<div class="pt-topleft">');
  ok(`${name} — pt-top 정확히 1개`, count(html, openTag('pt-top')) === 1, count(html, openTag('pt-top')));
  ok(`${name} — pt-top 안에 pt-badges 다음 pt-topleft`, badges >= 0 && left > badges, [badges, left]);
  ok(`${name} — 배지·왼쪽 표시는 카드에 하나씩(밖에 사본 없음)`,
    count(html, openTag('pt-badges')) === 1 && count(html, openTag('pt-topleft')) === 1,
    [count(html, openTag('pt-badges')), count(html, openTag('pt-topleft'))]);
}

const BASE = { channel: '네이버', delivery_type: '실배송' };
const KINDS = [
  ['qna', { ...BASE, work_kind: 'qna' }, 'Q&amp;A'],
  ['blog', { ...BASE, work_kind: 'blog' }, '블로그'],
  ['booking', { ...BASE, work_kind: 'booking' }, '네이버 예약'],
  ['receipt', { ...BASE, work_kind: 'receipt' }, '영수증리뷰'],
  ['review', BASE, '네이버'],
];
const STATES = [
  ['모집 종료', { state: 'closed' }, /pt-ribbon closedr">모집 종료</],
  ['오늘 마감(다시 여는 날 없음)', { state: 'daily_done' }, /pt-ribbon done">오늘 마감</],
  ['인기 · 모집 중', { state: 'open', cutoffAt: '2027-01-07T09:00:00.000Z', is_popular: true }, /class="pt-pop">🔥 인기!</],
];

console.log('\n[1] 왼쪽 표시와 배지가 함께 = 한 줄로 묶음');
for (const [kind, k, badgeText] of KINDS) {
  for (const [label, s, ribbon] of STATES) {
    const name = `${kind} · ${label}`;
    const html = CC.cardHtml(card(`${kind}-${s.state}`, { ...k, ...s }));
    wrapped(name, html);
    const box = inside(html);
    ok(`${name} — 배지 글자 「${badgeText}」 + 리본 글자`, box.includes(badgeText) && ribbon.test(box), [box.includes(badgeText), ribbon.test(box)]);
  }
}

console.log('\n[2] 하나뿐인 카드는 종전 모양');
for (const [kind, k] of KINDS) {
  const html = CC.cardHtml(card(`${kind}-open`, { ...k, state: 'open', cutoffAt: '2027-01-07T09:00:00.000Z' }));
  ok(`${kind} · 인기 아닌 모집 중 — pt-top 없음 · pt-badges 있음 · pt-topleft 없음`,
    !html.includes('class="pt-top"') && count(html, openTag('pt-badges')) === 1 && !html.includes('class="pt-topleft"'),
    [html.includes('class="pt-top"'), count(html, openTag('pt-badges')), html.includes('class="pt-topleft"')]);
}
{
  const html = CC.cardHtml(card('bare-closed', { state: 'closed' }));
  ok('채널·배송·종류 없는 모집 종료 — pt-top 없음 · pt-badges 없음 · pt-topleft 있음',
    !html.includes('class="pt-top"') && !html.includes('class="pt-badges"') && count(html, openTag('pt-topleft')) === 1,
    [html.includes('class="pt-top"'), html.includes('class="pt-badges"'), count(html, openTag('pt-topleft'))]);
}

console.log('\n[3] 관리자 카드도 같은 묶음');
for (const [kind, k] of KINDS) {
  const html = CC.cardHtml(card(`${kind}-admin`, { ...k, state: 'closed' }), { admin: true });
  wrapped(`관리자 · ${kind} · 모집 종료`, html);
  ok(`관리자 · ${kind} — 인기 설정 버튼도 pt-top 안`, inside(html).includes('pt-pop-toggle'));
}

console.log('\n[4] CSS 규칙');
const css = src.replace(/\/\*[\s\S]*?\*\//g, '');
/* 선택자가 정확히 같은 규칙들의 선언을 모은다(속성 순서·띄어쓰기 무관) */
const squash = s => s.trim().replace(/\s+/g, ' ');
function rule(selector) {
  const out = {};
  const re = /([^{}`;]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(css))) {
    if (squash(m[1]) !== selector) continue;
    for (const d of m[2].split(';')) {
      const i = d.indexOf(':');
      if (i > 0) out[d.slice(0, i).trim()] = d.slice(i + 1).trim();
    }
  }
  return out;
}
const has = (selector, want) => {
  const got = rule(selector);
  ok(`${selector} { ${Object.entries(want).map(([p, v]) => `${p}:${v}`).join(';')} }`,
    Object.entries(want).every(([p, v]) => got[p] === v), got);
};

has('.pcard .pt-top', { display: 'flex', 'flex-wrap': 'wrap' });
has('.pcard .pt-top .pt-topleft', { position: 'static', order: '-1' });
has('.pcard .pt-top .pt-badges', { position: 'static', 'min-width': 'min-content' });
has('.rc-view-row .pcard>:is(.pt-top,.pt-topleft,.pt-badges)', { position: 'static' });
{
  /* 행 보기 규칙 전부를 훑는다 — 표시를 다시 띄우거나(absolute) 묶음 상자를 없애면(contents) 서로·제목 위에 올라탄다 */
  const rowRules = [...css.matchAll(/([^{}`;]+)\{([^{}]*)\}/g)]
    .map(m => [squash(m[1]), m[2]]).filter(([s]) => s.includes('.rc-view-row'));
  /* 선택자 목록을 쉼표로 가르되 :is(...) 안의 쉼표는 두고, 각 선택자의 마지막 대상만 본다 */
  const targets = (sel, classes) => sel.split(/,(?![^()]*\))/).some(one => {
    const last = one.trim().split(/[\s>+~]+/).pop();
    return classes.some(c => new RegExp(`\\.${c}(?![\\w-])`).test(last));
  });
  ok('행 보기 — 규칙을 읽어냈다', rowRules.length > 10, rowRules.length);
  const contents = rowRules.filter(([s, d]) => targets(s, ['pt-top']) && /(^|;)\s*display\s*:\s*contents/.test(d)).map(r => r[0]);
  ok('행 보기 — pt-top 을 display:contents 로 만드는 규칙 없음', contents.length === 0, contents);
  const floating = rowRules.filter(([s, d]) => targets(s, ['pt-top', 'pt-topleft', 'pt-badges']) && /(^|;)\s*position\s*:\s*absolute/.test(d)).map(r => r[0]);
  ok('행 보기 — pt-top·pt-topleft·pt-badges 를 position:absolute 로 띄우는 규칙 없음', floating.length === 0, floating);
}

console.log('\n[5] 표시는 썸네일 밖 — 카드(article) 바로 아래, pthumb 다음 · pbody 앞');
/* article 안을 div 짝을 세며 걷고, 깊이 0(= article 의 직접 자식)에서 열리는 div 의 class 를 순서대로 모은다. 짝이 안 맞으면 빈 목록 */
function directDivs(html) {
  const open = /<article\b[^>]*>/.exec(html);
  if (!open) return [];
  const start = open.index + open[0].length;
  const body = html.slice(start, html.indexOf('</article>', start));
  const re = /<div\b([^>]*)>|<\/div>/g;
  const out = [];
  let depth = 0, m;
  while ((m = re.exec(body))) {
    if (m[0] === '</div>') { depth--; continue; }
    if (!depth) out.push(((/\sclass="([^"]*)"/.exec(m[1]) || [])[1] || '').split(' ')[0]);
    depth++;
  }
  return depth === 0 ? out : [];
}
const MARKS = ['pt-top', 'pt-topleft', 'pt-badges'];
function outsideThumb(name, html, mark) {
  const divs = directDivs(html);
  const thumb = divs.indexOf('pthumb'), body = divs.indexOf('pbody');
  const marks = divs.filter(c => MARKS.includes(c));
  const at = divs.indexOf(mark);
  ok(`${name} — ${mark} 가 article 의 직접 자식(pthumb 닫힌 뒤 · pbody 앞)`,
    marks.length === 1 && thumb >= 0 && at === thumb + 1 && body === at + 1, divs);
}
for (const [who, opts] of [['리뷰어', undefined], ['관리자', { admin: true }]]) {
  const make = (id, o) => CC.cardHtml(card(`m-${id}`, o), opts);
  outsideThumb(`${who} · 둘 다`, make('both', { ...BASE, state: 'closed' }), 'pt-top');
  outsideThumb(`${who} · 왼쪽 표시만`, make('left', { state: 'closed' }), 'pt-topleft');
  /* 관리자 카드는 인기 설정 버튼이 늘 왼쪽에 있어 배지만 있는 모양이 나오지 않는다 */
  if (!opts) outsideThumb(`${who} · 배지만`, make('badges', { ...BASE, state: 'open', cutoffAt: '2027-01-07T09:00:00.000Z' }), 'pt-badges');
}

console.log(failed ? `\ncampaignTopMarksNoOverlap: FAILED (${failed}/${n})` : `\ncampaignTopMarksNoOverlap: passed (${n})`);
process.exit(failed ? 1 : 0);
