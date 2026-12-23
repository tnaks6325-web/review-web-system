'use strict';

/**
 * blogPostCheck.js — 제출된 블로그 포스팅 **자동 점검 판정 단일 출처** (결정 522).
 *
 * 두 순수 함수 — 네트워크·DB·시계 없음(회귀가드가 표본 HTML · 전 조합으로 시험한다):
 *   · extractPostFacts(html)  네이버 블로그 게시물 화면(PostView.naver · 스마트에디터 ONE) → 사실(제목 · 글자 수 · 사진 수 · 동영상/움짤 · 링크 · 광고 표시 문구)
 *   · judgeCheck({guide, facts, ...}) 가이드 + 사실 → 항목별 판정(ok/fail/unknown) + 전체 상태(pass/fail/unknown)
 *
 * ★ 판정 규칙(화면·보고에 그대로 쓴다)
 *   · 글자 수 = **본문 글자 수 · 공백 제외**(띄어쓰기·줄바꿈·보이지 않는 글자를 뺀 글자, 제목·사진 설명 제외, 해시태그 포함)
 *   · 사진 수 = 본문의 사진 개수(스티커·링크 미리보기 이미지 제외)
 *   · 동영상/움짤 = 동영상 칸 또는 .gif 사진이 1개 이상
 *   · 메인 키워드 = **제목**에 들어 있어야 한다 · 서브 키워드 = **본문**에 모두 들어 있어야 한다(몇 개 들었는지 표시) — 띄어쓰기·대소문자 차이는 같은 것
 *   · 구매처 링크 = 본문 속 링크 가운데 공고의 구매처/상품 주소와 **도메인이 같은** 것이 1개 이상(www.·m. 앞머리와 하위 주소는 같은 것으로)
 *   · 광고 표시 = 제목·본문에 blogGuide.AD_MARK_PHRASES 문구가 1개 이상(글 첫 부분 여부는 보지 않는다)
 *   · 전체 = 미달이 하나라도 있으면 fail · 없는데 판정 못 한 항목(글을 못 읽음 포함)이 있으면 unknown(확인 필요) · 전부 통과면 pass
 */
const { AD_MARK_PHRASES, normKw, hasCriteria } = require('./blogGuide');

const ZERO_WIDTH = /[\u200b-\u200d\ufeff]/g;

function _decode(s) {
  return String(s)
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#x27;|&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch (_) { return ''; } })
    .replace(/&#(\d+);/g, (_, d) => { try { return String.fromCodePoint(parseInt(d, 10)); } catch (_) { return ''; } });
}
function _plain(fragment) {
  return _decode(String(fragment).replace(/<!--[\s\S]*?-->/g, '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]*>/g, ''))
    .replace(ZERO_WIDTH, '');
}
/** 공백(띄어쓰기·줄바꿈·nbsp·보이지 않는 글자)을 뺀 글자 수(이모지 등은 한 글자로) */
function countChars(text) {
  return Array.from(String(text == null ? '' : text).replace(/[\s\u00a0]+/g, '').replace(ZERO_WIDTH, '')).length;
}

/** 게시물 본문 구역 — 스마트에디터 ONE 본문 상자부터 글 아래 공감·댓글 줄 전까지. 없으면 null(옛 에디터·삭제·비공개·구조 변경 = 못 읽음). */
function _bodySegment(html) {
  const start = html.indexOf('class="se-main-container"');
  if (start < 0) return null;
  const rest = html.slice(start);
  let end = rest.length;
  for (const m of ['class="post_footer_contents"', 'class="post-btn', 'class="wrap_postcomment']) {
    const i = rest.indexOf(m);
    if (i > 0 && i < end) end = i;
  }
  return rest.slice(0, end);
}

function _hostOf(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/\.$/, ''); } catch (_) { return ''; }
}

/**
 * 게시물 HTML → 사실. 못 읽으면 { ok:false, reason }.
 * @returns {{ok:true, title:string, charCount:number, imageCount:number, gifCount:number, videoCount:number, links:string[], adMarks:string[], bodyText:string}|{ok:false, reason:string}}
 *   bodyText 는 판정용 재료일 뿐 — 저장하지 않는다(facts 에서 호출부가 뺀다).
 */
function extractPostFacts(html) {
  if (typeof html !== 'string' || !html) return { ok: false, reason: 'empty' };
  const seg = _bodySegment(html);
  if (seg === null) return { ok: false, reason: 'not_se_post' };

  // 제목
  let title = '';
  const tm = /class="[^"]*\bse-title-text\b[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(html);
  if (tm) title = _plain(tm[1]).replace(/\s+/g, ' ').trim();

  // 본문 글(제목·사진 설명 제외)
  const texts = [];
  const re = /<div class="se-module se-module-text([^"]*)"[^>]*>([\s\S]*?)<\/div>/g;
  let m;
  while ((m = re.exec(seg))) {
    if (/\bse-caption\b|\bse-title-text\b/.test(m[1])) continue;
    texts.push(_plain(m[2]));
  }
  const bodyText = texts.join('\n');

  // 사진 · 움짤 · 동영상
  let imageCount = 0, gifCount = 0;
  const imgRe = /<img\b[^>]*>/gi;
  while ((m = imgRe.exec(seg))) {
    const tag = m[0];
    if (!/class="[^"]*\bse-image-resource\b/.test(tag)) continue;
    imageCount++;
    const src = (/\b(?:data-lazy-src|src)="([^"]*)"/.exec(tag) || [])[1] || '';
    if (/data-gif-url="[^"]+"/.test(tag) || /\.gif(?:[?#]|$)/i.test(_decode(src))) gifCount++;
  }
  let videoCount = (seg.match(/class="se-component se-video\b/g) || []).length;
  if (!videoCount) videoCount = (seg.match(/class="se-module se-module-video\b/g) || []).length;

  // 링크
  const links = []; const seen = new Set();
  const aRe = /<a\b[^>]*\bhref="([^"]+)"/gi;
  while ((m = aRe.exec(seg))) {
    const u = _decode(m[1]).trim();
    if (!/^https?:\/\//i.test(u) || seen.has(u)) continue;
    seen.add(u); links.push(u);
    if (links.length >= 100) break;
  }

  // 광고 표시 문구(제목 + 본문)
  const hay = normKw(title + '\n' + bodyText);
  const adMarks = AD_MARK_PHRASES.filter(p => hay.includes(p));

  return { ok: true, title, charCount: countChars(bodyText), imageCount, gifCount, videoCount, links, adMarks, bodyText };
}

/** 링크 주소가 기준 주소(구매처/상품)와 같은 곳인가 — 호스트가 같거나 하위 주소. www. · m. 앞머리는 무시. */
function hostMatches(linkHost, baseHost) {
  const strip = (h) => String(h || '').toLowerCase().replace(/^(?:www\.|m\.)/, '');
  const a = strip(linkHost), b = strip(baseHost);
  if (!a || !b) return false;
  return a === b || a.endsWith('.' + b);
}
function hostsOfUrls(urls) {
  const set = new Set();
  for (const u of (urls || [])) { const h = _hostOf(String(u || '').trim()); if (h && h.includes('.')) set.add(h); }
  return [...set];
}

const LABEL = Object.freeze({
  mainKeyword: '메인 키워드(제목)', subKeywords: '서브 키워드(본문)', minPhotos: '사진 수', minChars: '글자 수(공백 제외)',
  video: '동영상/움짤', purchaseLink: '구매처 링크', adMark: '광고 표시 문구',
});
const CRITERIA_KEYS = Object.freeze(['mainKeyword', 'subKeywords', 'minPhotos', 'minChars', 'video', 'purchaseLink', 'adMark']);

/** 가이드의 켜진 기준 목록(점검 순서 고정) */
function activeKeys(guide) {
  if (!guide) return [];
  const k = [];
  if (guide.mainKeyword) k.push('mainKeyword');
  if (Array.isArray(guide.subKeywords) && guide.subKeywords.length) k.push('subKeywords');
  if (Number(guide.minPhotos) > 0) k.push('minPhotos');
  if (Number(guide.minChars) > 0) k.push('minChars');
  if (guide.requireVideo === true) k.push('video');
  if (guide.requirePurchaseLink === true) k.push('purchaseLink');
  if (guide.requireAdMark === true) k.push('adMark');
  return k;
}

const _it = (key, status, expected, actual, note = '') => ({ key, label: LABEL[key], status, expected, actual, note });

/**
 * 판정 한 곳.
 * @param {{guide:object|null, facts:object|null, readReason?:string, purchaseHosts?:string[]}} arg
 *   facts 가 없으면(글을 못 읽음) 켜진 모든 항목이 unknown(확인 필요) 이다. guide 에 점검 기준이 없으면 null(= 점검 안 함).
 * @returns {null|{status:'pass'|'fail'|'unknown', failCount:number, unknownCount:number, items:object[]}}
 */
function judgeCheck({ guide, facts, readReason = '', purchaseHosts = [] } = {}) {
  if (!guide || !hasCriteria(guide)) return null;
  const keys = activeKeys(guide);
  const items = [];
  const readable = !!(facts && facts.ok !== false);
  for (const key of keys) {
    if (!readable) {
      items.push(_it(key, 'unknown', _expected(guide, key), null, readReason || 'unreadable'));
      continue;
    }
    items.push(_judgeOne(key, guide, facts, purchaseHosts));
  }
  const failCount = items.filter(i => i.status === 'fail').length;
  const unknownCount = items.filter(i => i.status === 'unknown').length;
  const status = failCount > 0 ? 'fail' : unknownCount > 0 ? 'unknown' : 'pass';
  return { status, failCount, unknownCount, items };
}

function _expected(guide, key) {
  switch (key) {
    case 'mainKeyword': return guide.mainKeyword;
    case 'subKeywords': return guide.subKeywords.slice();
    case 'minPhotos': return Number(guide.minPhotos);
    case 'minChars': return Number(guide.minChars);
    default: return true;
  }
}

function _judgeOne(key, guide, f, purchaseHosts) {
  switch (key) {
    case 'mainKeyword': {
      const hit = normKw(f.title).includes(normKw(guide.mainKeyword));
      return _it(key, f.title ? (hit ? 'ok' : 'fail') : 'unknown', guide.mainKeyword, f.title ? String(f.title).slice(0, 200) : null, f.title ? '' : 'no_title');
    }
    case 'subKeywords': {
      const body = normKw(f.bodyText);
      const missing = guide.subKeywords.filter(k => !body.includes(normKw(k)));
      const found = guide.subKeywords.length - missing.length;
      return _it(key, missing.length ? 'fail' : 'ok', guide.subKeywords.slice(), { found, total: guide.subKeywords.length, missing }, '');
    }
    case 'minPhotos':
      return _it(key, f.imageCount >= Number(guide.minPhotos) ? 'ok' : 'fail', Number(guide.minPhotos), f.imageCount);
    case 'minChars':
      return _it(key, f.charCount >= Number(guide.minChars) ? 'ok' : 'fail', Number(guide.minChars), f.charCount);
    case 'video': {
      const n = (f.videoCount || 0) + (f.gifCount || 0);
      return _it(key, n >= 1 ? 'ok' : 'fail', true, { video: f.videoCount || 0, gif: f.gifCount || 0 });
    }
    case 'purchaseLink': {
      const links = Array.isArray(f.links) ? f.links : [];
      const hosts = (purchaseHosts || []).filter(Boolean);
      if (!links.length) return _it(key, 'fail', hosts, { linkCount: 0, matched: [] }, 'no_links');
      if (!hosts.length) return _it(key, 'unknown', hosts, { linkCount: links.length, matched: [] }, 'no_purchase_host');
      const matched = links.filter(u => hosts.some(h => hostMatches(_hostOf(u), h)));
      return _it(key, matched.length ? 'ok' : 'fail', hosts, { linkCount: links.length, matched: matched.slice(0, 5) });
    }
    case 'adMark':
      return _it(key, (f.adMarks || []).length ? 'ok' : 'fail', true, { marks: (f.adMarks || []).slice() });
    default:
      return _it(key, 'unknown', null, null, 'unknown_key');
  }
}

const _n = (x) => Number(x).toLocaleString('en-US');
/** 항목 한 줄의 「측정값 / 기준」 글(직원 작업보드 상세 창) — 통과·미달·확인 필요 모두. */
function itemDetailKo(item) {
  if (!item) return '';
  const a = item.actual, e = item.expected;
  if (item.status === 'unknown') {
    if (item.note === 'no_purchase_host') return '공고에 구매처 주소가 없어 도메인을 비교하지 못했어요';
    if (item.note === 'no_title') return '제목을 읽지 못했어요';
    return '글을 읽지 못해 확인하지 못했어요';
  }
  switch (item.key) {
    case 'mainKeyword': return `제목 「${a == null ? '' : a}」 · 기준 「${e}」`;
    case 'subKeywords': return `${a.found}/${a.total}개 본문에 있음${a.missing && a.missing.length ? ' · 빠진 것 ' + a.missing.map(k => `「${k}」`).join(', ') : ''}`;
    case 'minPhotos': return `${_n(a)}장 · 기준 ${_n(e)}장 이상`;
    case 'minChars': return `${_n(a)}자 · 기준 ${_n(e)}자 이상(공백 제외)`;
    case 'video': return `동영상 ${a.video}개 · 움짤 ${a.gif}개`;
    case 'purchaseLink': return a.linkCount === 0 ? '글에 링크가 없어요' : `링크 ${a.linkCount}개 중 구매처와 같은 곳 ${a.matched.length}개`;
    case 'adMark': return (a.marks && a.marks.length) ? `표시 문구 있음(${a.marks.slice(0, 3).join(', ')})` : '표시 문구가 없어요';
    default: return '';
  }
}
/** 미달·확인 필요 항목을 블로거에게 말하는 한 문장(직원 수정 요청 사유 자동 채움 · 1:1 안내). 통과 항목은 빈 글자. */
function itemLineKo(item) {
  if (!item || item.status === 'ok') return '';
  const a = item.actual, e = item.expected;
  if (item.status === 'unknown') return `${item.label}: 직원이 직접 확인할게요`;
  switch (item.key) {
    case 'mainKeyword': return `메인 키워드 「${e}」가 제목에 없어요`;
    case 'subKeywords': return `서브 키워드 ${a.total}개 중 ${a.found}개만 본문에 있어요 (빠진 것: ${a.missing.map(k => `「${k}」`).join(', ')})`;
    case 'minPhotos': return `사진이 ${_n(a)}장이에요 (${_n(e)}장 이상 필요)`;
    case 'minChars': return `글자 수가 ${_n(a)}자예요 (${_n(e)}자 이상 필요 · 공백 제외)`;
    case 'video': return '동영상 또는 움짤이 없어요';
    case 'purchaseLink': return a.linkCount === 0 ? '구매처 링크가 없어요 (글에 링크가 하나도 없어요)' : '구매처 링크가 없어요 (공고의 구매처 주소와 같은 링크가 필요해요)';
    case 'adMark': return '광고(협찬) 표시 문구가 없어요';
    default: return `${item.label || item.key}: 확인이 필요해요`;
  }
}

/** 저장용 사실(본문 글은 빼고 숫자·목록만) */
function storableFacts(facts) {
  if (!facts || facts.ok === false) return null;
  const { bodyText, ok, ...rest } = facts;
  return rest;
}

module.exports = { extractPostFacts, judgeCheck, itemDetailKo, itemLineKo, hostMatches, hostsOfUrls, countChars, activeKeys, storableFacts, LABEL, CRITERIA_KEYS };
