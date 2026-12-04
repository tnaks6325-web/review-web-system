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
t('★ 반영 입구는 새 입구 /receipts 하나 · 본문 = append(파일) · remove(번호) · base_sync_version · op_id', /_campApi\("\/" \+ encodeURIComponent\(ctx\.id\) \+ "\/receipts"\)/.test(block) && /const ctx = \{ id: _recruitEditId, win: _rcpWin \}/.test(block) && /append:/.test(block) && /remove:/.test(block) && /base_sync_version/.test(block) && /op_id/.test(block));
t('★ 썸네일은 번호로 읽는다(?no=) — 파일 번호가 주소에 없다', /receipt-image\?no=/.test(block) && !/file_id/.test(block.slice(block.indexOf('function _rcpObserve'), block.indexOf('function _rcpLightbox'))));
t('★ 썸네일 blob 주소는 닫을 때·바뀔 때 푼다(revoke)', /revokeObjectURL/.test(block) && /function closeRecruitModal\(\) \{\n  _rcpWindowReset\(\);/.test(src) && /function _rcpWindowReset\(\) \{ _rcpWin\+\+; _rcpReset\(\); \}/.test(block));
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
// ═══ 창을 닫고 다른 공고를 연 뒤에 늦게 도착한 응답(Codex 리뷰 P2) — 새 창 화면을 건드리지 않는다 ═══
// 진짜 닫기·열기 함수(closeRecruitModal · openRecruitModal)는 통째로 못 돌려서, 둘이 하는 「영수증 칸 비우기」 한 줄을 같은 이름으로 부른다
//   (고치기 전 코드에는 _rcpWindowReset 이 없어 _rcpReset 으로 대신 — 종전 닫기·열기와 똑같이 한다 → 이 시험이 그 종전 동작에서 실패한다).
const grabOpt = name => (block.indexOf('function ' + name) >= 0 ? grab(name) : '');
const raceSrc = (n) => ['_rcpSay', '_rcpLockSave', '_rcpRefreshCounts', '_rcpApply', '_rcpPick', '_rcpUploadOne', '_rcpShrink', '_rcpWindowReset'].map(grabOpt).join('\n');
function raceCtx() {
  const els = {};
  const mk = id => (els[id] = els[id] || { id, value: '', innerHTML: '', textContent: '', style: {}, dataset: {}, disabled: false, className: '' });
  const pend = [];                                  // 늦게 도착시킬 요청들
  const c = { API_BASE_URL: 'https://api.example', _recruitEditId: 'A', URL: { revokeObjectURL() {}, createObjectURL() { return 'blob:x'; } }, console, Promise, JSON, Set, Map, Math, Date, setTimeout,
    window: { _rfReceiptSpec: null, _rfBidirBase: 30, createImageBitmap: null },
    document: { getElementById: id => mk(id), querySelectorAll: () => [], createElement: () => ({}) },
    _campApi: p => 'https://api.example/api/campaign/admin' + (p || ''), _getAuthHeaders: () => ({}), confirm: () => true, alert() {}, escHtml: x => String(x),
    _rfRenderReceiptCard: sp => 'CARD:' + (sp && sp.total), FileReader: class { readAsDataURL() { this.result = 'data:image/png;base64,AAAA'; setTimeout(() => this.onload && this.onload(), 0); } },
    fetch: (url, opt) => new Promise(res => pend.push({ url, opt, res })), __renders: 0, __els: els, __pend: pend };
  vm.createContext(c);
  vm.runInContext('const _RCP_MAX_BATCH = 50, _RCP_MAX_MB = 9.5, _RCP_MAX_SIDE = 2400, _RCP_MAX_PENDING = 100; let _rcp = null; let _rcpWin = 0; function _rcpRender() { __renders++; }\n' + ['_rcpEnabled', '_rcpUploadUrl', '_rcpReset', '_rcpState', '_rcpEditOk', '_rcpPending', '_rcpTotals', '_rcpHash'].map(grab).join('\n') + '\n' + raceSrc(), c);
  const closeAndOpen = (id, spec, base, total) => {   // 닫기(영수증 칸 비움) → 다른 공고 열기(전역 값을 새 공고 것으로)
    vm.runInContext(typeof c._rcpWindowReset === 'function' || /function _rcpWindowReset/.test(raceSrc()) ? '_rcpWindowReset()' : '_rcpReset()', c);
    c._recruitEditId = id; c.window._rfReceiptSpec = spec; c.window._rfBidirBase = base; mk('rf_recruit_total').value = String(total); mk('rf_booking_card').innerHTML = 'CARD:B'; c.window._recruitEditLoaded = { recruit_total: total, daily_limit: total };
  };
  return { c, els, mk, pend, closeAndOpen };
}
(async () => {
  const specA = spec({ total: 3 }), specB = spec({ total: 10, items: Array.from({ length: 10 }, (_, i) => ({ no: i + 1, taken: false })) });
  const okResp = body => ({ ok: true, status: 200, json: async () => body });
  // ① 반영 성공 응답이 늦게 도착 — B 의 총원·기준 버전·목록·카드를 덮지 않는다
  {
    const { c, els, mk, pend, closeAndOpen } = raceCtx(); c.window._rfReceiptSpec = specA; mk('rf_recruit_total').value = '3';
    vm.runInContext('(() => { const st = _rcpState(); st.rm.add(2); })()', c);
    const pr = vm.runInContext('_rcpApply()', c); await new Promise(r => setTimeout(r, 5));
    t('준비: A 의 [영수증 반영] 요청이 나갔고 아직 응답 전', pend.length === 1 && /\/camp.*|admin\/A\/receipts/.test(pend[0].url) && /A\/receipts$/.test(pend[0].url), pend.map(x => x.url));
    closeAndOpen('B', specB, 30, 10);
    pend[0].res(okResp({ ok: true, total: 2, items: [{ no: 1, taken: true }, { no: 3, taken: false }], sync_version: 6, notice: '반영' })); await pr;
    t('★★★ [P2] A 의 늦은 성공 응답이 B 의 영수증 칸 재료(window._rfReceiptSpec)를 덮지 않는다', c.window._rfReceiptSpec === specB, { total: c.window._rfReceiptSpec && c.window._rfReceiptSpec.total });
    t('★★★ [P2] B 의 기준 버전(30)이 A 응답의 6 으로 바뀌지 않는다', c.window._rfBidirBase === 30, c.window._rfBidirBase);
    t('★★★ [P2] B 의 총원 입력칸(10)·불러온 값이 A 응답의 2 로 바뀌지 않는다', mk('rf_recruit_total').value === '10' && c.window._recruitEditLoaded.recruit_total === 10, { v: mk('rf_recruit_total').value, L: c.window._recruitEditLoaded });
    t('★★★ [P2] B 의 카드(rf_booking_card)를 다시 그리지 않는다', mk('rf_booking_card').innerHTML === 'CARD:B', mk('rf_booking_card').innerHTML);
    const stB = vm.runInContext('_rcpState()', c);
    t('★ B 의 영수증 칸 상태에 A 의 안내 문구가 새지 않는다 · B 화면 저장 버튼 잠금은 풀린다', stB.msg === '' && stB.spec === specB && !stB.applying);
  }
  // ② 반영 오류 응답이 늦게 도착 — B 의 안내·반영 중 표시를 건드리지 않는다
  {
    const { c, mk, pend, closeAndOpen } = raceCtx(); c.window._rfReceiptSpec = specA;
    vm.runInContext('(() => { const st = _rcpState(); st.rm.add(2); })()', c);
    const pr = vm.runInContext('_rcpApply()', c); await new Promise(r => setTimeout(r, 5));
    closeAndOpen('B', specB, 30, 10);
    vm.runInContext('(() => { const st = _rcpState(); st.applying = true; })()', c);       // B 도 막 반영을 누른 상태
    pend[0].res({ ok: false, status: 409, json: async () => ({ ok: false, error: 'A 쪽 오류' }) }); await pr;
    const stB = vm.runInContext('_rcpState()', c);
    t('★★★ [P2] A 의 늦은 오류 응답이 B 의 안내 문구를 바꾸지 않는다', stB.msg === '', stB.msg);
    t('★★★ [P2] A 의 늦은 오류 응답이 B 의 「반영 중」 표시를 풀지 않는다(B 의 요청이 아직 진행 중)', stB.applying === true);
    t('B 의 값은 그대로(총원 10 · 기준 버전 30)', mk('rf_recruit_total').value === '10' && c.window._rfBidirBase === 30);
  }
  // ③ 사진 올리기 진행 — 창을 바꾼 뒤 끝나도 B 의 안내·목록을 건드리지 않는다
  {
    const { c, mk, pend, closeAndOpen } = raceCtx(); c.window._rfReceiptSpec = specA;
    const pr = vm.runInContext('_rcpPick([{ name: "a.png", size: 3, lastModified: 1, type: "image/png" }])', c); pr.catch(e => console.log('PICKERR', e && e.message)); await new Promise(r => setTimeout(r, 60));
    closeAndOpen('B', specB, 30, 10);
    const r0 = c.__renders;
    pend[0].res(okResp({ ok: true, id: 'fake_receipt_upload_0001_abcdefghij' })); await pr;
    const stB = vm.runInContext('_rcpState()', c);
    t('★★ A 의 사진 올리기가 늦게 끝나도 B 의 안내 문구·사진 목록에 새지 않는다', stB.msg === '' && stB.adds.length === 0, { msg: stB.msg, adds: stB.adds.length });
    t('★ 옛 창 올리기가 B 화면을 다시 그리지 않는다(그리기 호출 0)', c.__renders === r0, { before: r0, after: c.__renders });
  }
  // ④ 같은 창 안에서는 종전처럼 성공이 반영된다(대조)
  {
    const { c, mk, pend } = raceCtx(); c.window._rfReceiptSpec = specA; mk('rf_recruit_total').value = '3';
    vm.runInContext('(() => { const st = _rcpState(); st.rm.add(2); })()', c);
    const pr = vm.runInContext('_rcpApply()', c); await new Promise(r => setTimeout(r, 5));
    pend[0].res(okResp({ ok: true, total: 2, items: [{ no: 1, taken: true }, { no: 3, taken: false }], sync_version: 6 })); await pr;
    t('★ 대조: 창을 바꾸지 않았다면 반영 성공이 종전처럼 총원·기준 버전·카드에 반영된다', c.window._rfBidirBase === 6 && mk('rf_recruit_total').value === '2' && c.window._rfReceiptSpec.total === 2 && mk('rf_booking_card').innerHTML === 'CARD:2');
  }
  t('★ 정적: 닫기·열기가 둘 다 「영수증 칸 비움+세대 올림」 한 함수(_rcpWindowReset)를 부른다', /function closeRecruitModal\(\) \{\n  _rcpWindowReset\(\);/.test(src) && /_rcpWindowReset\(\);   \/\/ ★ 결정 459/.test(src));
  const h1 = await vm.runInContext('_rcpHash({ name: "a.jpg", size: 3, lastModified: 1 })', ctx);
  t('보안 연결이 아니면 지문 대신 이름·크기·수정시각으로 건너뜀', /^f:a\.jpg\|3\|1$/.test(h1), h1);
  console.log(`\n✅ ${pass}개 통과`);
})();
