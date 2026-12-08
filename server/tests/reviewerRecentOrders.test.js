'use strict';
// 결정 475 보강 — 저장 목록 아래 「지난 주문에서 가져오기」(옛 「자주 쓰는 주문정보」의 서버 데이터·제외 규칙 그대로)
//  · 저장 목록이 비어 있는 대부분의 리뷰어(저장 97명 / 최근 주문 1,419명)가 배포 직후에도 한 번에 채울 수 있어야 한다
//  · 저장 목록과 겹치는 것·가림(*) 있는 것은 빼고 최대 3개 · 줄마다 [저장](5개 차면 숨김) · 기기 숨기기(localStorage) 부활 금지
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const front = path.resolve(__dirname, '../../frontend');
const app = fs.readFileSync(path.join(front, 'js/search-app.js'), 'utf8');
const css = fs.readFileSync(path.join(front, 'css/search.css'), 'utf8');
const MaskedText = require('../../frontend/js/masked-text');
const srv = fs.readFileSync(path.resolve(__dirname, '../src/services/reviewerOrderIdentity.service.js'), 'utf8');

let passed = 0;
function ok(label, cond) { assert.ok(cond, label); passed++; console.log('  ✓ ' + label); }
function fn(name) {
  const start = app.indexOf('function ' + name + '(');
  assert(start >= 0, '함수 없음: ' + name);
  const ends = ['\nfunction ', '\nasync function ', '\nconst ', '\nlet ', '\n/*'].map((x) => app.indexOf(x, start + 1)).filter((x) => x >= 0);
  return app.slice(start, Math.min(...ends));
}

// 1) 서버 데이터·제외 규칙은 그대로(옛 화면이 읽는 orderInfoSuggestions)
ok('서버는 옛 추천 3개(가림 제외 LOOSE 판정)를 그대로 내려 준다', /orderInfoSuggestions/.test(srv) && /LOOSE_SQL_CLASS/.test(srv) && /LIMIT 3/.test(srv));

// 2) 화면: 칸·상태·그리기
ok('지난 주문은 서버 응답(orderInfoSuggestions)에서만 읽는다 — 기기 저장소 숨기기 부활 금지', /_recentOrders\s*=\s*Array\.isArray\(data\.orderInfoSuggestions\)/.test(app)
  && !/rapp_order_info_dismissed_v1|_dismissedOrderInfoIds|localStorage[^;\n]*(recent|suggest)/i.test(app));
ok('저장 목록 아래에 「지난 주문에서 가져오기」 구획이 있다', /_recentOrdersMarkup\(cid\)/.test(app) && /지난 주문에서 가져오기/.test(app));
ok('줄마다 「지난 주문」 표시 · [저장] 버튼', /지난 주문<\/|"지난 주문"/.test(fn('_sdRecentRowEl')) && /_sdButton\("저장"/.test(fn('_sdRecentRowEl')));
ok('[저장]은 저장 자리가 있고 5개가 안 찼을 때만 — 차면 숨김', /_sdRecentCanSave\(\)/.test(fn('_sdRecentRowEl')) && /items\.length < _savedDelivery\.max/.test(fn('_sdRecentCanSave')));
ok('줄을 누르면 칸이 채워진다 — 저장 줄과 같은 채움 함수(_sdApply) 한 벌', /_sdApply\(cid, item\.id\)/.test(fn('_sdRecentRowEl')) && /_recentOrders\.find/.test(fn('_sdApply')));
ok('줄 모양은 저장 줄과 같은 관용(of-order-info-row of-sd-row) · 새 디자인·이니셜·↗ 없음', /of-order-info-row of-sd-row of-sd-recent-row/.test(fn('_sdRecentRowEl')) && !/↗|border-radius:50%/.test(fn('_sdRecentRowEl')));
ok('낱말 단위 줄바꿈 CSS', /\.of-sd-recent[^{]*\{[^}]*word-break:keep-all/.test(css) || /\.of-sd-recent-tag/.test(css));
ok('그리기는 저장 목록 그리기와 같은 자리에서 불린다(저장·지우기 뒤에도 겹침 제외가 다시 계산됨)', /_renderRecentOrders\(onlyCid\)/.test(fn("_renderSavedDelivery")));

// 3) 후보 규칙(vm)
const ctx = { MaskedText, _SD_MASK_MSG: MaskedText.MESSAGE, _addrKey: (v) => String(v || '').replace(/[()\[\],./·]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase(),
  _savedDelivery: { ready: true, available: true, max: 5, items: [] }, _recentOrders: [] };
ctx.window = ctx; vm.createContext(ctx);
for (const name of ['_sdMaskedFields', '_sdKey', '_sdRecentItems', '_sdRecentCanSave']) vm.runInContext(fn(name), ctx);
const R = (id, rec, ph, ad) => ({ id, recipient: rec, phone: ph, address: ad, useCount: 1 });
const items = () => JSON.parse(JSON.stringify(vm.runInContext('_sdRecentItems()', ctx))).map((x) => x.id);
const set = (saved, recent, max) => Object.assign(ctx, { _savedDelivery: { ready: true, available: true, max: max || 5, items: saved }, _recentOrders: recent });
const A = R('a', '김민수', '010-1111-2222', '서울 강남구 테헤란로 12'), B = R('b', '김민수', '010-3333-4444', '서울 서초구 서초대로 5'),
  C = R('c', '최가족', '010-5555-6666', '부산 해운대구 센텀로 45'), D = R('d', '박동료', '010-7777-8888', '대전 유성구 대학로 99');
set([], [A, B, C]); ok('저장 0개 + 지난 주문 3개 → 3개', items().join() === 'a,b,c');
set([{ id: '1', recipient: '김민수', phone: '01011112222', address: '서울 강남구 테헤란로 12' }], [A, B, C]);
ok('저장 목록과 겹치는 것(받는 분·연락처·주소 같음 — 연락처 모양·주소 기호 달라도)은 뺀다 → 2개', items().join() === 'b,c');
set([], [A, B, C, D]); ok('최대 3개', items().length === 3);
set([], [R('m', '김*수', '010-1111-2222', '서울 강남구 1'), R('n', '김민수', '010-****-2222', '서울 강남구 1'), R('o', '김민수', '010-1111-2222', '서울 ***동 1'), B]);
ok('가림(*)이 든 지난 주문은 줄로 만들지 않는다(안전망 — 서버도 이미 뺌)', items().join() === 'b');
set([], [A], 5); ok('저장 자리 있고 안 찼으면 [저장] 보임', vm.runInContext('_sdRecentCanSave()', ctx) === true);
set([1, 2, 3, 4, 5].map((n) => ({ id: 's' + n, recipient: 'x' + n, phone: '0100000000' + n, address: '주소 ' + n })), [A], 5);
ok('5개가 차면 [저장] 숨김(채우기는 그대로)', vm.runInContext('_sdRecentCanSave()', ctx) === false && items().join() === 'a');
Object.assign(ctx, { _savedDelivery: { ready: false, available: false, max: 5, items: [] }, _recentOrders: [A] });
ok('저장 자리가 없으면(옛 서버·카드 없는 타계정) 지난 주문 채우기만 — [저장] 없음, 줄은 그대로(옛 기능 유지)', vm.runInContext('_sdRecentCanSave()', ctx) === false && items().join() === 'a');
ok('지난 주문이 없으면 구획 숨김', (set([], []), items().length === 0));
console.log(`\n${passed} passed`);
