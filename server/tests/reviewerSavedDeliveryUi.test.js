'use strict';
// 결정 475 — 구매양식 「저장된 배송정보」 화면 규율 + 가림(*) 안내 한 문장 + 제출 막기(공고·직접 링크 공통)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const front = path.resolve(__dirname, '../../frontend');
const app = fs.readFileSync(path.join(front, 'js/search-app.js'), 'utf8');
const css = fs.readFileSync(path.join(front, 'css/search.css'), 'utf8');
const MaskedText = require('../../frontend/js/masked-text');

let passed = 0;
function ok(label, cond) { assert.ok(cond, label); passed++; console.log('  ✓ ' + label); }
function fn(name) {
  const start = app.indexOf('function ' + name + '(');
  assert(start >= 0, name);
  const ends = ['\nfunction ', '\nasync function ', '\nconst ', '\nlet ', '\n/*'].map((x) => app.indexOf(x, start + 1)).filter((x) => x >= 0);
  return app.slice(start, Math.min(...ends));
}

// 1) 사라져야 할 것 — 옛 4종 문구 · 기기 숨기기 · 사본
ok('옛 가림 안내 문구 4종이 화면에 남아 있지 않다(한 문장으로 통일)', !/가림문자를 실제 정보로 바꿔주세요|\*수정필수|별표\(\*\) 포함 — 적용 후 직접 수정 필요|가려진 부분\(\*\)은 직접 고쳐야 해요|가려진 부분\(\*\)을 고치면 저장할 수 있어요|가려짐\(\*\)</.test(app));
ok('가림 안내 한 문장 = 가려진(*) 글자를 실제 정보로 채워 주세요', /가려진\(\*\) 글자를 실제 정보로 채워 주세요/.test(app) && MaskedText.MESSAGE === '가려진(*) 글자를 실제 정보로 채워 주세요');
ok('옛 「자주 쓰는 주문정보」(기기 localStorage 숨기기)·추가 배송지 고르기 폐기 — 저장된 배송정보 한 곳', !/rapp_order_info_dismissed_v1|_dismissedOrderInfoIds|_orderInfoSuggestions\b|자주 쓰는 주문정보<\/strong>/.test(app));
ok('화면에 가림 글자 집합을 손으로 다시 적은 정규식이 없다(MaskedText 한 곳)', !/\[\*＊●○◯◉•/.test(app));
ok('저장 목록은 서버 API 로만(기기 저장소 X)', /\/api\/reviewer\/saved-delivery/.test(app) && !/localStorage\.(set|get)Item\([^)]*saved.?delivery/i.test(app));

// 2) 화면 모양 규율 — 이니셜 동그라미·↗ 없음 · 낱말 줄바꿈 · 입력 16px
const sdCss = css.slice(css.indexOf('저장된 배송정보(결정 475)'), css.indexOf('가림(*)이 남은 칸 = 빨강') + 400);
ok('새 모양을 만들지 않았다 — 옛 줄·버튼 클래스(of-order-info-*) 재사용 · 이니셜 동그라미·↗ 아이콘 없음', /of-order-info-row of-sd-row/.test(app) && !/↗|border-radius:50%|initial/i.test(sdCss + fn('_sdRowEl')));
ok('낱말 단위 줄바꿈(word-break:keep-all) · 고치기 입력 16px(확대 없음) · 가림 칸 빨강', /word-break:keep-all;overflow-wrap:break-word/.test(sdCss) && /\.of-sd-input\{[^}]*font-size:16px/.test(sdCss) && /is-mask-need\{border-color:#dc2626/.test(sdCss));

// 3) 검증·후보 규칙(vm)
const ctx = { MaskedText, _SD_MASK_MSG: MaskedText.MESSAGE, _addrKey: (v) => String(v || '').replace(/[()\[\],./·]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase(),
  _savedDelivery: { ready: true, available: true, max: 5, items: [] }, _cardAiState: {}, _cardIdentityForm: () => ({}), _sdUi: {} };
ctx.window = ctx; vm.createContext(ctx);
for (const name of ['_sdMaskedFields', '_sdKey', '_sdValidate', '_sdState', '_sdCandidate']) vm.runInContext(fn(name), ctx);
const val = (v) => vm.runInContext('_sdValidate(' + JSON.stringify(v) + ')', ctx);
{
  const good = val({ recipient: '김민수', phone: '010-1234-5678', address: '서울 강남구 테헤란로 12' });
  ok('실제 값은 통과 · 연락처는 숫자만으로 정리', good.problem === '' && good.value.phone === '01012345678');
  ok('이름·연락처·주소 어느 칸이든 가림이 남으면 막고 그 칸 이름을 준다', val({ recipient: '김*수', phone: '010-1234-5678', address: '서울 강남구 12' }).field === 'recipient'
    && val({ recipient: '김민수', phone: '010-****-5678', address: '서울 강남구 12' }).field === 'phone'
    && val({ recipient: '김민수', phone: '010-1234-5678', address: '서울 ***동 12' }).field === 'address'
    && val({ recipient: '김*수', phone: '010-1234-5678', address: '서울 강남구 12' }).message === MaskedText.MESSAGE);
  ok('영문 건물명(BOX)은 가림이 아니다(오탐 없음)', val({ recipient: '김민수', phone: '010-1234-5678', address: '서울 강남구 BOX타워 3층' }).problem === '');
  ok('빈칸·자릿수·길이는 따로 안내', val({ recipient: '', phone: '010-1234-5678', address: '서울 강남구 12' }).problem === 'empty'
    && val({ recipient: '김민수', phone: '010-12', address: '서울 강남구 12' }).field === 'phone'
    && val({ recipient: '김민수', phone: '010-1234-5678', address: '서울' }).field === 'address');
}
{ // 「이 정보로 새로 저장할까요?」 — 별표를 채운 경우만 · 이미 있거나 거절·저장한 묶음은 다시 묻지 않음 · 5개 차면 안 묻는다
  const form = { recipient: '김민수', phone: '010-1234-5678', address: '서울 강남구 테헤란로 12' };
  const set = (o) => Object.assign(ctx, o);
  set({ _cardIdentityForm: () => form, _cardAiState: { c: { extracted: { recipient: '김*수', phone: '010-****-5678', address: '서울 ***동' } } }, _savedDelivery: { ready: true, available: true, max: 5, items: [] } });
  const cand = () => vm.runInContext("_sdCandidate('c')", ctx);
  ok('별표로 가려졌던 정보를 채웠고 목록에 없으면 한 번 묻는다', !!cand());
  set({ _cardAiState: { c: { extracted: { recipient: '김민수', phone: '010-1234-5678', address: '서울 강남구' } } } });
  ok('판독값에 별표가 없었으면 묻지 않는다(그 경우는 ＋ 버튼으로 직접 저장)', !cand());
  set({ _cardAiState: { c: { extracted: { recipient: '김*수', phone: '', address: '' } } } });
  const key = cand().key;
  vm.runInContext("_sdState('c').declined[" + JSON.stringify(key) + "] = true", ctx);
  ok('「안 해요」한 묶음은 다시 묻지 않는다', !cand());
  vm.runInContext("_sdState('c').declined = {}", ctx);
  set({ _savedDelivery: { ready: true, available: true, max: 5, items: [{ id: '1', recipient: '김민수', phone: '01012345678', address: '서울 강남구 테헤란로 12' }] } });
  ok('이미 저장된 묶음은 묻지 않는다', !cand());
  set({ _savedDelivery: { ready: true, available: true, max: 1, items: [{ id: '9', recipient: '다른', phone: '01099999999', address: '부산 1' }] } });
  ok('5개(상한)가 차면 묻지 않는다', !cand());
  set({ _savedDelivery: { ready: false, available: false, max: 5, items: [] } });
  ok('저장 자리가 없으면(옛 서버·카드 없는 명의) 묻지 않는다', !cand());
}

// 4) 배선
ok('줄을 누르면 세 칸만 채운다 — 자동 덮어쓰기 없음(맥락 불러오기·그리기에서 칸을 안 건드림)', !/_renderSavedDelivery\(\)[^}]*\.value\s*=/.test(fn('_renderSavedDelivery')) && /function _sdApply\(cid, id\)/.test(app));
ok('가림이 남은 줄은 「보완 필요」 + 누르면 칸을 빨갛게 하고 안내(채워야 제출)', /보완 필요/.test(fn('_sdRowEl')) && /needFix\.length/.test(fn('_sdApply')) && /is-mask-need/.test(fn('_syncMaskNotes')));
ok('5개가 차면 저장 버튼 대신 안내', /저장은 " \+ sd\.max \+ "개까지예요/.test(fn('_renderSavedDelivery')) && /＋ 지금 입력한 정보 저장/.test(fn('_renderSavedDelivery')));
ok('줄마다 [고치기]·[지우기](지우기는 한 번 더 확인) · 고치기는 그 자리에서', /"고치기"/.test(fn('_sdRowEl')) && /"지우기"/.test(fn('_sdRowEl')) && /지울까요\?/.test(fn('_sdRowEl')) && /function _sdEditEl/.test(app));
ok('제출 때 별표가 남으면 어느 길이든 막고 그 칸으로 이동(공고 구매양식·직접 링크 공통 — submitOrderForm)', /_hasIdentityMask\(el\.value, f\)/.test(app) && /showToast\(_SD_MASK_MSG, "warning"\)/.test(app));
ok('옛 서버(savedDelivery 없음)면 목록만 숨기고 직접 입력은 그대로(막다른 길 없음)', /data\.savedDelivery && typeof data\.savedDelivery === "object"/.test(app) && /const show = !!\(sd\.ready && sd\.available\)/.test(app));
ok('이름은 이 목록으로 바뀌지 않는다 — 내 정보 이름 칸·명의 선택에 손대지 않음(받는 분만)', !/identityKey\s*=\s*.*_sdApply/.test(app));
ok('「내 정보에서 선택」에서 추가 배송지·지난 주문 후보는 빠졌다(중복 UI 없음)', !/_activeIdentityContext\?\.deliveryAddresses/.test(app) && !/_orderInfoSuggestions/.test(app));
ok('search.html 이 masked-text.js 를 search-app.js 앞에 싣는다', fs.readFileSync(path.join(front, 'search.html'), 'utf8').indexOf('js/masked-text.js') < fs.readFileSync(path.join(front, 'search.html'), 'utf8').indexOf('js/search-app.js'));

// 5) 주문 카드가 여러 장일 때 — 한 카드의 조작이 다른 카드의 고치기 초안을 지우지 않는다(Codex P2 · 결정 475 보강)
//    실제 브라우저 확인: 카드 2장 흐름 4장면(rw-fake-masked/masked-two-cards.js) — 여기서는 구조를 고정한다.
ok('다시 그리기는 onlyCid 로 한 카드만 그릴 수 있다 · 초안을 적어 두는 함수와 편집기가 그 초안으로 시작한다', /function _renderSavedDelivery\(onlyCid\)/.test(app)
  && /\(onlyCid \? \[onlyCid\] : \(_orderCardIds \|\| \[\]\)\)/.test(fn('_renderSavedDelivery')) && /_sdCaptureDraft\(cid\)/.test(fn('_renderSavedDelivery'))
  && /_sdState\(cid\)\.draft/.test(fn('_sdEditEl')));
{
  const body = fn('_renderSavedDelivery') + fn('_sdRowEl') + fn('_sdEditEl') + fn('_sdRenderAsk') + fn('_sdSaveRecent') + fn('_sdSaveCurrent') + fn('_sdSaveEdit') + fn('_sdRemove');
  const bare = (body.match(/_renderSavedDelivery\(\)/g) || []).length;
  // 목록이 바뀌는 성공(저장·고치기·지우기 · 지난 주문 [저장])만 모든 카드를 다시 그린다 — 나머지(편집기 열기·취소·지우기 확인·저장 묻기·실패)는 그 카드만
  ok('한 카드의 상태 변화(고치기 열기·취소·지우기 확인·저장 묻기·실패)는 그 카드만 다시 그린다 — 모든 카드 다시 그리기는 성공(목록 변경) 네 곳뿐', bare === 4, 'bare=' + bare);
  ok('열기·취소·확인·묻기 호출은 카드 번호를 넘긴다', /_renderSavedDelivery\(cid\)/.test(fn('_sdRowEl')) && /_renderSavedDelivery\(cid\)/.test(fn('_sdEditEl')) && /_renderSavedDelivery\(cid\)/.test(fn('_sdRenderAsk')));
}
ok('목록에서 사라진 줄의 편집기·지우기 확인은 접는다(없는 줄을 그리지 않는다)', /st0\.editId && !sd\.items\.some/.test(fn('_renderSavedDelivery')) && /st0\.delId && !sd\.items\.some/.test(fn('_renderSavedDelivery')));
console.log(`\n${passed} passed`);
