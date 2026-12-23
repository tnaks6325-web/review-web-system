/**
 * blogPostCheckUtils.test.js — 블로그체험단 4단계(결정 522): 포스팅 자동 점검 판정 (순수 · 표본 HTML)
 * 실행: node tests/blogPostCheckUtils.test.js
 *   표본 HTML 은 네이버 스마트에디터 ONE 게시물 화면의 **구조만** 흉내 낸 것이다(2026-12-23 공개 글 2건으로 구조 확인 · 글·사진은 복사하지 않았다).
 */
const assert = require('assert');
const P = require('../src/utils/blogPostCheck');
const G = require('../src/utils/blogGuide');

let pass = 0;
const t = (name, cond, extra) => { assert(cond, name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); pass++; console.log('  ✓ ' + name); };
const J = o => JSON.stringify(o);

const textMod = (s, extra = '') => `<div class="se-component se-text se-l-default"><div class="se-component-content"><div class="se-section se-section-text"><div class="se-module se-module-text${extra}">` +
  `<p class="se-text-paragraph" style=""><span class="se-fs-"><!-- -->${s}<!-- --></span></p></div></div></div></div>`;
const img = (n, src) => `<div class="se-component se-image"><div class="se-component-content"><div class="se-module se-module-image"><a href="#" class="se-module-image-link __se_image_link" data-linkdata='{"src":"${src || 'https://postfiles.pstatic.net/a/' + n + '.jpg'}"}'><img src="${src || 'https://postfiles.pstatic.net/a/' + n + '.jpg'}" class="se-image-resource" alt="" /></a></div></div></div>`;
function page({ title = '[협찬] 휴그로 샴푸 후기', texts = ['안녕하세요'], images = 0, gifs = 0, videos = 0, links = [], ads = false, caption = '', sticker = 0, footer = true } = {}) {
  let body = '';
  for (const s of texts) body += textMod(s);
  for (let i = 0; i < images; i++) body += img(i);
  for (let i = 0; i < gifs; i++) body += img('g' + i, `https://postfiles.pstatic.net/a/g${i}.gif?type=w773`);
  for (let i = 0; i < videos; i++) body += '<div class="se-component se-video se-l-default"><div class="se-component-content"><div class="se-module se-module-video" id="SE-1"></div></div></div>';
  for (const l of links) body += textMod(`<a href="${l}" class="se-link" target="_blank">${l}</a>`);
  for (let i = 0; i < sticker; i++) body += '<div class="se-component se-sticker"><div class="se-module se-module-sticker"><a href="#" class="__se_sticker_link"><img src="https://storep-phinf.pstatic.net/x.png" class="se-sticker-image" /></a></div></div>';
  if (caption) body += `<div class="se-component se-image"><div class="se-module se-module-text se-caption"><p class="se-text-paragraph"><span>${caption}</span></p></div></div>`;
  if (ads) body += textMod('본 포스팅은 소정의 원고료를 제공받아 작성했습니다');
  return `<html><body><div class="se-viewer"><div class="se-component se-documentTitle"><div class="se-module se-module-text se-title-text"><p class="se-text-paragraph"><span><!-- -->${title}<!-- --></span></p></div></div>` +
    `<div class="blog2_container"><a href="https://blog.naver.com/someone">프로필</a><span class="se_publishDate pcol2">2026. 12. 23. 10:00</span></div>` +
    `<div class="se-main-container">${body}</div>` +
    (footer ? '<div class="post_footer_contents"><a href="https://blog.naver.com/related/1">관련글</a></div><div class="wrap_postcomment"></div>' : '') + '</div></body></html>';
}

console.log('\n▶ 포스팅 자동 점검 판정 (결정 522)\n');
console.log('① 읽기(표본 HTML)');
const f1 = P.extractPostFacts(page({ texts: ['가나다 라마바', '사아자\u200b차'], images: 3, links: ['https://smartstore.naver.com/x/products/1'], ads: true }));
t('제목 · 본문 글자 수(공백 제외) · 사진 수 · 링크 · 광고 문구', f1.ok && f1.title === '[협찬] 휴그로 샴푸 후기' && f1.charCount === (Array.from('가나다라마바사아자차').length + Array.from('https://smartstore.naver.com/x/products/1').length + Array.from('본 포스팅은 소정의 원고료를 제공받아 작성했습니다'.replace(/\s/g, '')).length)
  && f1.imageCount === 3 && J(f1.links) === J(['https://smartstore.naver.com/x/products/1']) && f1.adMarks.includes('소정의원고료') && f1.adMarks.includes('제공받'), f1);
t('★ 글자 수는 공백(띄어쓰기·줄바꿈·nbsp·보이지 않는 글자)을 뺀다 · 이모지는 한 글자', P.countChars('가 나\n다\u00a0라\u200b😀') === 5);
t('★ 제목·사진 설명(캡션)·스티커는 본문 글자·사진 수에 안 든다', (() => { const f = P.extractPostFacts(page({ title: '아주 긴 제목입니다', texts: ['abc'], caption: '캡션글자들', sticker: 4, images: 1 })); return f.charCount === 3 && f.imageCount === 1; })());
t('움짤(.gif 사진)과 동영상 칸을 센다 · 둘 다 사진 수에는 gif 사진이 든다', (() => { const f = P.extractPostFacts(page({ images: 2, gifs: 1, videos: 2 })); return f.imageCount === 3 && f.gifCount === 1 && f.videoCount === 2; })());
t('글 아래 관련글·공감 구역의 링크는 읽지 않는다(footer 앞에서 끊는다)', J(P.extractPostFacts(page({ links: ['https://a.example.com/x'] })).links) === J(['https://a.example.com/x']));
t('같은 링크는 한 번만 · 최대 100개', (() => { const f = P.extractPostFacts(page({ links: ['https://a.example.com/x', 'https://a.example.com/x'] })); return f.links.length === 1; })());
t('★ 못 읽는 글(옛 에디터·삭제·비공개·빈 화면)은 {ok:false} — 판정이 「확인 필요」로 접는다', P.extractPostFacts('<html>삭제되었거나 존재하지 않는 게시물입니다</html>').ok === false && P.extractPostFacts('').ok === false && P.extractPostFacts(null).ok === false && P.extractPostFacts('<div id="postViewArea">옛 에디터</div>').reason === 'not_se_post');
t('제목이 없는 화면은 제목 빈 글 → 메인 키워드는 unknown', (() => { const f = P.extractPostFacts(page({ title: '' })); return f.ok && f.title === ''; })());

console.log('② 판정 — 항목별');
const G7 = { mainKeyword: '휴그로', subKeywords: ['샴푸', '두피'], minPhotos: 3, minChars: 10, requireVideo: true, requirePurchaseLink: true, requireAdMark: true };
const good = P.extractPostFacts(page({ title: '휴 그로 후기', texts: ['샴푸와 두피 관리 후기입니다 정말 좋아요'], images: 3, videos: 1, links: ['https://m.smartstore.naver.com/x/products/9?a=1'], ads: true }));
const jg = P.judgeCheck({ guide: G7, facts: good, purchaseHosts: ['smartstore.naver.com'] });
t('★ 전부 맞으면 pass · 항목 7개 · 순서 고정', jg.status === 'pass' && jg.failCount === 0 && J(jg.items.map(i => i.key)) === J(G.guideItems(G7).map(i => i.key)), jg);
t('메인 키워드는 제목에서(띄어쓰기 달라도 같은 것) — 본문에만 있으면 미달', P.judgeCheck({ guide: { mainKeyword: '휴그로' }, facts: P.extractPostFacts(page({ title: '그냥 후기', texts: ['휴그로'] })) }).items[0].status === 'fail'
  && P.judgeCheck({ guide: { mainKeyword: '휴그로' }, facts: P.extractPostFacts(page({ title: '[협찬] 휴 그로 후기', texts: ['x'] })) }).items[0].status === 'ok'
  && P.judgeCheck({ guide: { mainKeyword: 'HuGro' }, facts: P.extractPostFacts(page({ title: 'hu gro 후기', texts: ['x'] })) }).items[0].status === 'ok');
t('서브 키워드는 본문에서 · 몇 개 들었는지(found/total)와 빠진 것을 남긴다', (() => {
  const j = P.judgeCheck({ guide: { subKeywords: ['샴푸', '두피', '탈모'] }, facts: P.extractPostFacts(page({ texts: ['샴푸 두피'] })) }).items[0];
  return j.status === 'fail' && j.actual.found === 2 && j.actual.total === 3 && J(j.actual.missing) === J(['탈모']); })());
t('★ 사진 수 경계: 기준 3 → 2장 미달 · 3장 통과 · 4장 통과', ['2', '3', '4'].map(n => P.judgeCheck({ guide: { minPhotos: 3 }, facts: P.extractPostFacts(page({ images: +n })) }).items[0].status).join() === 'fail,ok,ok');
t('★ 글자 수 경계(공백 제외): 기준 5 → 4자 미달 · 5자 통과', P.judgeCheck({ guide: { minChars: 5 }, facts: P.extractPostFacts(page({ texts: ['ab c d'] })) }).items[0].status === 'fail' && P.judgeCheck({ guide: { minChars: 5 }, facts: P.extractPostFacts(page({ texts: ['ab c de'] })) }).items[0].status === 'ok');
t('동영상 또는 움짤 중 하나면 통과 · 둘 다 없으면 미달', P.judgeCheck({ guide: { requireVideo: true }, facts: P.extractPostFacts(page({ gifs: 1 })) }).status === 'pass' && P.judgeCheck({ guide: { requireVideo: true }, facts: P.extractPostFacts(page({ images: 4 })) }).status === 'fail');
t('★ 광고 표시: 「협찬」「소정의 원고료」「제공받」 있으면 통과 · 「체험단」만이면 미달', P.judgeCheck({ guide: { requireAdMark: true }, facts: P.extractPostFacts(page({ title: '그냥', texts: ['체험단 후기'] })) }).status === 'fail'
  && P.judgeCheck({ guide: { requireAdMark: true }, facts: P.extractPostFacts(page({ title: '그냥', texts: ['업체로부터 제품을 제공 받아 작성'] })) }).status === 'pass');

console.log('③ 구매처 링크 = 도메인 일치');
t('호스트 일치: 같은 호스트 · 하위 주소 · www./m. 앞머리 무시', P.hostMatches('smartstore.naver.com', 'smartstore.naver.com') && P.hostMatches('m.smartstore.naver.com', 'smartstore.naver.com') && P.hostMatches('link.coupang.com', 'www.coupang.com') && P.hostMatches('www.coupang.com', 'coupang.com'));
t('★ 다른 곳은 불일치: blog.naver.com 은 smartstore.naver.com 이 아니다 · 이름이 비슷한 다른 도메인(evilcoupang.com)도 아니다', !P.hostMatches('blog.naver.com', 'smartstore.naver.com') && !P.hostMatches('evilcoupang.com', 'coupang.com') && !P.hostMatches('', 'a.com'));
const lk = (links, hosts) => P.judgeCheck({ guide: { requirePurchaseLink: true }, facts: P.extractPostFacts(page({ links })), purchaseHosts: hosts }).items[0];
t('링크가 하나도 없으면 미달(no_links)', lk([], ['smartstore.naver.com']).status === 'fail' && lk([], ['smartstore.naver.com']).note === 'no_links');
t('링크는 있는데 구매처와 다른 곳이면 미달', lk(['https://blog.naver.com/x/1'], ['smartstore.naver.com']).status === 'fail');
t('구매처와 같은 곳 링크가 있으면 통과', lk(['https://blog.naver.com/x/1', 'https://smartstore.naver.com/s/products/3'], ['smartstore.naver.com']).status === 'ok');
t('★ 공고에 구매처 주소가 없으면 도메인을 비교할 수 없다 = unknown(확인 필요) — 조용히 통과·미달로 접지 않는다', lk(['https://a.example.com/x'], []).status === 'unknown' && lk(['https://a.example.com/x'], []).note === 'no_purchase_host');
t('hostsOfUrls: 주소 글에서 호스트만(중복·깨진 주소 제외)', J(P.hostsOfUrls(['https://smartstore.naver.com/a', 'https://smartstore.naver.com/b', 'not a url', ''])) === J(['smartstore.naver.com']));

console.log('④ 전체 상태');
const bad = P.judgeCheck({ guide: G7, facts: P.extractPostFacts(page({ title: '다른 제목', texts: ['짧음'], images: 1 })), purchaseHosts: ['smartstore.naver.com'] });
t('★ 미달이 하나라도 있으면 fail · 미달 개수를 센다', bad.status === 'fail' && bad.failCount === bad.items.filter(i => i.status === 'fail').length && bad.failCount >= 5, bad.items.map(i => i.key + ':' + i.status));
t('★ 못 읽은 글 = 켜진 항목 전부 unknown · 전체 unknown(확인 필요) — 미달 0', (() => { const j = P.judgeCheck({ guide: G7, facts: null, readReason: 'timeout' }); return j.status === 'unknown' && j.failCount === 0 && j.unknownCount === 7 && j.items.every(i => i.status === 'unknown' && i.note === 'timeout'); })());
t('★ 미달이 있으면서 판정 못 한 항목도 있으면 fail(미달이 먼저)', P.judgeCheck({ guide: { requirePurchaseLink: true, minPhotos: 9 }, facts: P.extractPostFacts(page({ links: ['https://a.example.com'], images: 1 })), purchaseHosts: [] }).status === 'fail');
t('점검 기준이 없는 가이드(메모만) · 가이드 없음은 null — 점검 안 함', P.judgeCheck({ guide: { memo: 'x', minPhotos: 0, minChars: 0 }, facts: good }) === null && P.judgeCheck({ guide: null, facts: good }) === null);
t('끈 기준(사진 0 · 글자 0)은 항목에서 빠진다', J(P.activeKeys({ mainKeyword: 'a', minPhotos: 0, minChars: 0 })) === J(['mainKeyword']));
t('저장용 사실에는 본문 글을 남기지 않는다(숫자·목록만)', (() => { const s = P.storableFacts(good); return !('bodyText' in s) && !('ok' in s) && s.imageCount === 3; })());

console.log('⑤ 사람 말 문장(직원 상세 · 수정 요청 자동 채움)');
const L = j => j.items.map(P.itemLineKo).filter(Boolean);
t('★ 미달 문장: 사진 · 글자 · 키워드 · 동영상 · 링크 · 광고', (() => {
  const j = P.judgeCheck({ guide: { mainKeyword: '휴그로', subKeywords: ['탈모'], minPhotos: 10, minChars: 1000, requireVideo: true, requirePurchaseLink: true, requireAdMark: true }, facts: P.extractPostFacts(page({ title: '제목', texts: ['글'], images: 7 })), purchaseHosts: ['smartstore.naver.com'] });
  return J(L(j)) === J(['메인 키워드 「휴그로」가 제목에 없어요', '서브 키워드 1개 중 0개만 본문에 있어요 (빠진 것: 「탈모」)', '사진이 7장이에요 (10장 이상 필요)', '글자 수가 1자예요 (1,000자 이상 필요 · 공백 제외)', '동영상 또는 움짤이 없어요', '구매처 링크가 없어요 (글에 링크가 하나도 없어요)', '광고(협찬) 표시 문구가 없어요']); })());
t('통과 항목은 문장이 비어 있다 · 확인 필요 항목은 「직원이 직접 확인할게요」', P.itemLineKo({ status: 'ok' }) === '' && P.itemLineKo({ status: 'unknown', label: '사진 수' }) === '사진 수: 직원이 직접 확인할게요');
t('상세 글: 사진 12장 · 기준 10장 이상 / 글자 수 / 서브 키워드 개수', (() => { const j = P.judgeCheck({ guide: { subKeywords: ['샴푸', '탈모'], minPhotos: 10 }, facts: P.extractPostFacts(page({ texts: ['샴푸'], images: 12 })) }); return P.itemDetailKo(j.items[0]) === '1/2개 본문에 있음 · 빠진 것 「탈모」' && P.itemDetailKo(j.items[1]) === '12장 · 기준 10장 이상'; })());

/* 작업보드 점검 창 제목의 번호 = 표의 「번호」 칸(seq = 시트 행 아님) — 로컬 재시험에서 「가짜B2 3번 줄」(표 번호 2)로 엇갈렸다. */
{
  const WD = require('fs').readFileSync(require('path').join(__dirname, '../../frontend/workdesk.html'), 'utf8');
  const m = WD.match(/function _bcBoardNoText\(r\)\{[^\n]*\}/);
  t('★ 점검 창 제목 번호 함수가 있다(표의 「번호」 칸)', !!m);
  const f = new Function(m[0] + '; return _bcBoardNoText;')();
  t('  └ 표 번호 2 · 시트 행 3 → 「번호 2」(시트 행을 쓰지 않는다)', f({ seq: 3, rowJson: { '번호': '2', '참여자': '가짜B2' } }) === '번호 2');
  t('  └ 번호 칸이 비었으면 지어내지 않는다(빈 글자)', f({ seq: 3, rowJson: { '번호': '' } }) === '' && f({ seq: 3 }) === '');
  t('  └ 창 제목은 seq 를 「N번 줄」로 쓰지 않는다', !/\$\{esc\(String\(r\.seq\|\|''\)\)\}번 줄/.test(WD) && /포스팅 점검 · \$\{esc\(r\.name\|\|''\)\} <small>\$\{esc\(_bcBoardNoText\(r\)\)\}<\/small>/.test(WD));
}

console.log(`\n✅ blogPostCheckUtils — 통과 ${pass}`);
