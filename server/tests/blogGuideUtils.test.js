/**
 * blogGuideUtils.test.js — 블로그체험단 4단계(결정 522): 공고 「블로그 가이드」 칸 정규화·검증·문구 (순수)
 * 실행: node tests/blogGuideUtils.test.js
 */
const assert = require('assert');
const G = require('../src/utils/blogGuide');

let pass = 0;
const t = (name, cond, extra) => { assert(cond, name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); pass++; console.log('  ✓ ' + name); };
const J = o => JSON.stringify(o);
const N = G.normalizeBlogGuide;

console.log('\n▶ 블로그 가이드 칸 (결정 522)\n');
console.log('① 안 보냄·비움·교체');
t('안 보냄(undefined·null) = 유지(provided:false)', J(N(undefined)) === J({ ok: true, provided: false }) && J(N(null)) === J({ ok: true, provided: false }));
t('★ 빈 객체·빈 칸만 = 가이드 없음으로 비움(guide:null)', N({}).provided === true && N({}).guide === null
  && N({ mainKeyword: '  ', subKeywords: [], minPhotos: '', minChars: null, requireVideo: false, memo: '' }).guide === null);
t('★ 사진 0 · 글자 0 만(점검 기준도 메모도 없음) = 가이드 없음 — 기준 없는 가이드가 입금을 막을 길이 없다', N({ minPhotos: 0, minChars: 0 }).guide === null);
t('값이 하나라도 있으면 안 적은 최소 사진·글자 수는 기본 10 · 1,000', (() => { const g = N({ mainKeyword: '휴그로' }).guide; return g.minPhotos === 10 && g.minChars === 1000 && G.DEFAULTS.minPhotos === 10 && G.DEFAULTS.minChars === 1000; })());
t('적은 0 은 0(그 기준은 점검 안 함)', (() => { const g = N({ mainKeyword: 'a', minPhotos: 0, minChars: '0' }).guide; return g.minPhotos === 0 && g.minChars === 0; })());
t('저장 모양 고정(v:1 · 칸 이름)', J(Object.keys(N({ mainKeyword: 'a' }).guide)) === J(['v', 'mainKeyword', 'subKeywords', 'minPhotos', 'minChars', 'requireVideo', 'requirePurchaseLink', 'requireAdMark', 'memo']));
t('메모만 있으면 가이드는 있되 점검 기준은 없다(hasCriteria=false · 안내만)', (() => { const g = N({ memo: '첫 줄에 협찬 문구', minPhotos: 0, minChars: 0 }).guide; return !!g && G.hasCriteria(g) === false; })());

console.log('② 키워드');
t('서브 키워드: 쉼표·줄바꿈·배열 모두 받고 띄어쓰기·대소문자 중복은 하나로', J(N({ subKeywords: '휴그로, 샴푸\n  휴 그로 ,HUGRO,hugro' }).guide.subKeywords) === J(['휴그로', '샴푸', 'HUGRO']) && J(N({ subKeywords: ['a', ' A ', 'b'] }).guide.subKeywords) === J(['a', 'b']));
t('★ 400 사유: 메인 키워드 41자 · 서브 31자 · 서브 11개 · 메모 501자', !N({ mainKeyword: '가'.repeat(41) }).ok && !N({ subKeywords: ['가'.repeat(31)] }).ok
  && !N({ subKeywords: Array.from({ length: 11 }, (_, i) => 'k' + i) }).ok && !N({ memo: '가'.repeat(501) }).ok);
t('경계는 통과: 메인 40자 · 서브 30자 · 서브 10개 · 메모 500자', N({ mainKeyword: '가'.repeat(40) }).ok && N({ subKeywords: ['가'.repeat(30)] }).ok
  && N({ subKeywords: Array.from({ length: 10 }, (_, i) => 'k' + i) }).ok && N({ memo: '가'.repeat(500) }).ok);

console.log('③ 숫자·켜짐');
t('★ 사진 수 −1 · 101 · 1.5 · 글자 abc · 20001 은 거절(정수 0~100 · 0~20,000)', !N({ minPhotos: -1 }).ok && !N({ minPhotos: 101 }).ok && !N({ minPhotos: 1.5 }).ok && !N({ minChars: 'abc' }).ok && !N({ minChars: 20001 }).ok);
t('경계 통과: 사진 100 · 글자 20000 · 문자 숫자 "12"', N({ minPhotos: 100 }).ok && N({ minChars: 20000 }).ok && N({ minPhotos: '12' }).guide.minPhotos === 12);
t('켜짐 칸은 true/false 만(문자 "yes"·숫자 2 거절)', N({ requireVideo: true }).guide.requireVideo === true && !N({ requireVideo: 'yes' }).ok && !N({ requireAdMark: 2 }).ok);
t('객체가 아닌 값(문자·배열·숫자)은 거절', !N('x').ok && !N([]).ok && !N(5).ok);
t('HTML 꼬리표·제어문자는 글에서 뗀다(화면에 그대로 나가는 값)', (() => { const g = N({ mainKeyword: '<b>휴그로</b>\u0001', memo: '<script>x</script>안내' }).guide; return g.mainKeyword === '휴그로' && g.memo === 'x안내'; })());

console.log('④ 저장된 값 읽기');
t('readStoredGuide: null=none · 객체=ok · 깨진 값=invalid(0 으로 접지 않는다)', G.readStoredGuide(null).state === 'none' && G.readStoredGuide(undefined).state === 'none'
  && G.readStoredGuide({ mainKeyword: 'a' }).state === 'ok' && G.readStoredGuide({ minPhotos: -3, mainKeyword: 'a' }).state === 'invalid' && G.readStoredGuide('{bad').state === 'invalid' && G.readStoredGuide('{"mainKeyword":"a"}').state === 'ok');
t('빈 객체로 저장돼 있어도 none', G.readStoredGuide({}).state === 'none');

console.log('⑤ 블로거에게 보이는 문구(단일 출처)');
const full = N({ mainKeyword: '휴그로', subKeywords: ['샴푸', '두피'], minPhotos: 12, minChars: 1500, requireVideo: true, requirePurchaseLink: true, requireAdMark: true, memo: '첫 줄에 문구' }).guide;
const items = G.guideItems(full);
t('항목 키 7개가 점검 항목 키와 같다(제출 창이 결과를 붙일 때 짝)', J(items.map(i => i.key)) === J(['mainKeyword', 'subKeywords', 'minPhotos', 'minChars', 'video', 'purchaseLink', 'adMark']));
t('★ 문구 글자 그대로(체크리스트·상세·승인 안내가 같은 문장)', items[0].text === '메인 키워드 「휴그로」를 글 제목에 넣어 주세요' && items[1].text === '서브 키워드 「샴푸」, 「두피」를 본문에 넣어 주세요'
  && items[2].text === '사진 12장 이상' && items[3].text === '글자 수 1,500자 이상(공백 제외)' && items[4].text === '동영상 또는 움짤을 1개 이상 넣어 주세요'
  && items[5].text === '구매처(상품) 링크를 글에 넣어 주세요' && items[6].text.startsWith('광고(협찬) 표시 문구를 글에 넣어 주세요 — 예: 「') , items.map(i => i.text));
t('끈 기준은 문구에서 빠진다(사진 0 · 글자 0 · 켜짐 없음)', J(G.guideItems(N({ mainKeyword: 'a', minPhotos: 0, minChars: 0 }).guide).map(i => i.key)) === J(['mainKeyword']));
t('1:1 승인 안내 요약: 머리 [블로그 가이드] + 줄마다 · + 메모', G.noticeTextKo(full).startsWith('[블로그 가이드]\n· 메인 키워드 「휴그로」') && G.noticeTextKo(full).endsWith('· 메모: 첫 줄에 문구'));
t('★ 가이드 없음 = 빈 글자(종전 안내 그대로)', G.noticeTextKo(null) === '' && G.guideItems(null).length === 0 && G.noticeTextKo(N({ minPhotos: 0, minChars: 0 }).guide) === '');

console.log('⑥ 광고 표시 문구 목록(단일 출처)');
t('목록 = 공백 없는 글자 · 「협찬」「소정의 원고료」「제공받」 포함 · 「체험단」만으로는 표시로 보지 않는다', G.AD_MARK_PHRASES.includes('협찬') && G.AD_MARK_PHRASES.includes('소정의원고료') && G.AD_MARK_PHRASES.includes('제공받')
  && !G.AD_MARK_PHRASES.includes('체험단') && G.AD_MARK_PHRASES.every(p => p === G.normKw(p)));
t('normKw: 띄어쓰기·대소문자·보이지 않는 글자 차이는 같은 것', G.normKw(' 휴 그로\u200b ') === '휴그로' && G.normKw('HuGro') === 'hugro');

console.log(`\n✅ blogGuideUtils — 통과 ${pass}`);
