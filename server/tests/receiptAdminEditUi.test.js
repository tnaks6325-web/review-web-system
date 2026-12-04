/**
 * 결정 459 — 관리자 공고 수정 창 영수증 사진 칸(index-recruit.js) 화면 계약.
 *  ★ 영수증 사진은 **비공개 통로**로만 올린다(공개 guide-image 통로·_igUpload 재사용 금지 — 결정 420)
 *  ★ 성공 판정 = res.ok && j.ok === true (200 + {error} 함정) · 파일 번호는 화면에 없다(번호로 가리킴)
 *  ★ 반영은 큰 [저장]과 따로 · 반영 직후 총원·기준 버전 갱신 · 트랙B(워크데스크) 화면에서는 칸이 안 뜬다
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
let pass = 0;
const t = (name, cond, extra) => { assert(cond, name + (extra !== undefined ? ' — ' + JSON.stringify(extra).slice(0, 300) : '')); pass++; console.log('  ✓ ' + name); };
const FE = p => fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', p), 'utf8');
const src = FE('js/index-recruit.js');
const a = src.indexOf('const _RCP_MAX_BATCH'), b = src.indexOf('/** 「12/4 (금)」');
assert(a > 0 && b > a, '영수증 사진 칸 블록');
const block = src.slice(a, b);
console.log('\n▶ 결정 459 — 영수증 사진 칸 화면 계약\n');

t('★★★ 영수증 올리기는 비공개 통로(/api/order/receipt-review-image · 워크데스크는 그 프록시 /api/trackb/receipt-review-image)만 쓴다', /\/api\/order\/receipt-review-image/.test(block) && /\/api\/trackb\/receipt-review-image/.test(block) && /fetch\(_rcpUploadUrl\(\)/.test(block));
t('★★★ 영수증 칸이 공개 안내 사진 통로(guide-image)·_igUpload·_IG_MAX 를 부르지 않는다(결정 420 완화 금지)', !/guide-image|_igUpload\s*\(|_IG_MAX\b|_IG_URL_RE|igPickFiles/.test(block.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')));
t('★ 성공 판정은 res.ok && j.ok === true(200 + {error} 로 새지 않음) — 올리기·반영 둘 다', (block.match(/j\.ok !== true/g) || []).length >= 2 && /!resp\.ok \|\| j\.ok !== true/.test(block) && /!res\.ok \|\| j\.ok !== true/.test(block));
t('★ 반영 입구는 새 입구 /receipts 하나 · 본문 = append(파일) · remove(번호) · base_sync_version · op_id', /_campApi\("\/" \+ encodeURIComponent\(_recruitEditId\) \+ "\/receipts"\)/.test(block) && /append:/.test(block) && /remove:/.test(block) && /base_sync_version/.test(block) && /op_id/.test(block));
t('★ 썸네일은 번호로 읽는다(?no=) — 파일 번호가 주소에 없다', /receipt-image\?no=/.test(block) && !/file_id/.test(block.slice(block.indexOf('function _rcpObserve'), block.indexOf('function _rcpLightbox'))));
t('★ 썸네일 blob 주소는 닫을 때·바뀔 때 푼다(revoke)', /revokeObjectURL/.test(block) && /function closeRecruitModal\(\) \{\n  if \(typeof _rcpReset === "function"\) _rcpReset\(\)/.test(src));
t('★ 큰 [저장] 앞 안전장치(반영 중 막음 · 미반영 변경 확인)가 saveRecruitPost 에 있다', /async function saveRecruitPost\(\) \{\n  try \{\n    if \(!_rcpSaveGuard\(\)\) return;/.test(src));
t('★ 반영 직후 총원 입력칸(rf_recruit_total)·상품 표 인원·기준 버전(_rfBidirBase)을 새로 맞춘다', /window\._rfBidirBase = Number\(syncVersion\)/.test(block) && /rf_recruit_total/.test(block) && /\.rf-opt-rt/.test(block) && /_recruitEditLoaded/.test(block));
t('★ 한 번에 50장 · 한 장 9.5MB · 긴 변 2,400px 상수', /_RCP_MAX_BATCH = 50/.test(block) && /_RCP_MAX_MB = 9\.5/.test(block) && /_RCP_MAX_SIDE = 2400/.test(block) && /image\/jpeg", 0\.85/.test(block));
t('★ 같은 사진은 바이트 지문(SHA-256)으로 이 화면 안에서만 거른다', /crypto\.subtle\.digest\("SHA-256"/.test(block));
t('★ 끌어서 순서 바꾸기(⠿ ig-g) 없음 · 동시 업로드 3 · 동시 썸네일 4', !/ig-g|data-iggrip/.test(block) && /worker\(\), worker\(\), worker\(\)/.test(block) && /st\.active < 4/.test(block));
t('★ 새 문구 — 확인창·안내가 요구한 말 그대로', /한 번 뺀 사진은 다시 붙일 수 없어요\. 반영할까요\?/.test(block) && /리뷰어에게 감/.test(block) && /창의 \[저장\]과 따로예요/.test(block));

// 순수 판정 함수를 vm 으로 잘라 실행
const grab = name => { const i = block.indexOf('function ' + name); assert(i >= 0, name); let d = 0, j = block.indexOf('{', i); const s0 = j; for (; j < block.length; j++) { if (block[j] === '{') d++; else if (block[j] === '}') { d--; if (d === 0) break; } } return (block.slice(Math.max(0, i - 6), i) === 'async ' ? 'async ' : '') + block.slice(i, j + 1); };
const ctx = { API_BASE_URL: 'https://api.example', _recruitEditId: 'camp_x', window: { _rfReceiptSpec: null }, URL: { revokeObjectURL() {}, createObjectURL() { return 'blob:x'; } }, document: { getElementById: () => null }, _campApi: p => 'https://api.example/api/campaign/admin' + (p || ''), escHtml: s => s };
vm.createContext(ctx);
vm.runInContext('let _rcp = null;\n' + ['_rcpEnabled', '_rcpUploadUrl', '_rcpReset', '_rcpState', '_rcpEditOk', '_rcpPending', '_rcpTotals', '_rcpHash'].map(grab).join('\n'), ctx);
const spec = (o = {}) => ({ total: 3, items: [{ no: 1, taken: true }, { no: 2, taken: false }, { no: 3, taken: false }], admin_edit: { ok: true }, ...o });
ctx.window._rfReceiptSpec = spec();
t('관리자 화면 + admin_edit 있음 → 칸이 뜬다', vm.runInContext('_rcpEnabled(window._rfReceiptSpec)', ctx) === true);
t('admin_edit 가 없으면(옛 서버·영수증 아님) 칸이 안 뜬다', vm.runInContext('_rcpEnabled({total:3})', ctx) === false);
ctx._campApi = p => 'https://api.example/api/trackb/campaigns' + (p || '');
t('★ 워크데스크(트랙B 경로)에서도 칸이 뜬다(이 창은 거기서 열린다) · 올리기는 트랙B 프록시로', vm.runInContext('_rcpEnabled(window._rfReceiptSpec)', ctx) === true && /\/api\/trackb\/receipt-review-image$/.test(vm.runInContext('_rcpUploadUrl()', ctx)));
ctx._campApi = p => 'https://api.example/api/campaign/admin' + (p || '');
t('관리자 경로에서는 올리기가 /api/order 직접 입구', /\/api\/order\/receipt-review-image$/.test(vm.runInContext('_rcpUploadUrl()', ctx)));
t('★ admin_edit.ok=false 이면 잠김(_rcpEditOk false) · items 없음(조회 실패)도 잠김', vm.runInContext('(() => { window._rfReceiptSpec = ' + JSON.stringify(spec({ admin_edit: { ok: false, reason: 'switch_off' } })) + '; const a = _rcpEditOk(_rcpState()); window._rfReceiptSpec = ' + JSON.stringify({ total: 3, admin_edit: { ok: true } }) + '; return [a, _rcpEditOk(_rcpState())]; })()', ctx).join() === 'false,false');
ctx.window._rfReceiptSpec = spec();
const stt = vm.runInContext('(() => { const st = _rcpState(); st.rm.add(2); st.adds.push({ state: "ok" }, { state: "bad" }); return { t: _rcpTotals(st), p: _rcpPending(st), editOk: _rcpEditOk(st) }; })()', ctx);
t('합계 = 지금 3 + 붙임 1(올린 것만) − 뺌 1 = 3 · 변경 있음 · 열림', stt.t.cur === 3 && stt.t.add === 1 && stt.t.rm === 1 && stt.t.next === 3 && stt.p === true && stt.editOk === true, stt);
(async () => {
  const h1 = await vm.runInContext('_rcpHash({ name: "a.jpg", size: 3, lastModified: 1 })', ctx);
  t('보안 연결이 아니면 지문 대신 이름·크기·수정시각으로 건너뜀', /^f:a\.jpg\|3\|1$/.test(h1), h1);
  console.log(`\n✅ ${pass}개 통과`);
})();
