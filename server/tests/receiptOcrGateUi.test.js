'use strict';
/**
 * receiptOcrGateUi.test.js — 결정 501 · 리뷰웹 관리자 공고 수정 창(index-recruit.js)의 영수증 사진 칸이
 *   서버의 「글자 인식 사전 검수」 답(422 거절 · 확인 못 함)을 사진마다 이유와 함께 보여 주는가.
 * 실행: node tests/receiptOcrGateUi.test.js   (외부 네트워크 0 — 진짜 함수를 vm 으로 잘라 가짜 fetch 로 돌린다)
 */
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const SERVER = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(SERVER, '..', 'frontend/js/index-recruit.js'), 'utf8');
const css = fs.readFileSync(path.join(SERVER, '..', 'frontend/js/recruit-modal.js'), 'utf8');
let pass = 0;
const t = (name, ok, extra) => { if (!ok) { console.error('  ✗ ' + name, extra === undefined ? '' : JSON.stringify(extra)); process.exitCode = 1; throw new Error('FAIL ' + name); } pass++; console.log('  ✓ ' + name); };

const grab = name => {
  const i = src.indexOf('function ' + name + '(');
  assert(i >= 0, name);
  let d = 0, j = src.indexOf('{', src.indexOf(')', i)); const s0 = j;
  for (; j < src.length; j++) { if (src[j] === '{') d++; else if (src[j] === '}') { d--; if (d === 0) break; } }
  return (src.slice(Math.max(0, i - 6), i) === 'async ' ? 'async ' : '') + src.slice(i, j + 1);
};
const REJECT = '영수증이 옆으로 누워 있어요 — 세워서 다시 올려 주세요';

function ctxOf(responses) {
  const els = {};
  const mk = id => (els[id] = els[id] || { id, value: '', innerHTML: '', textContent: '', style: {}, dataset: {}, disabled: false, className: '' });
  const calls = [];
  const c = { API_BASE_URL: 'https://api.example', _recruitEditId: 'A', URL: { revokeObjectURL() {}, createObjectURL() { return 'blob:x'; } }, console, Promise, JSON, Set, Map, Math, Date, setTimeout,
    window: { _rfReceiptSpec: null, _rfBidirBase: 30, createImageBitmap: null },
    IntersectionObserver: undefined,
    document: { getElementById: id => (id === 'rf_booking_card' ? null : mk(id)), querySelectorAll: () => [], createElement: () => ({}) },
    _campApi: p => 'https://api.example/api/campaign/admin' + (p || ''), _getAuthHeaders: () => ({}), confirm: () => true, alert() {}, escHtml: x => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    _rfRenderReceiptCard: () => '', _irFail: (a, e) => String(e && e.message || e),
    FileReader: class { readAsDataURL() { this.result = 'data:image/png;base64,AAAA'; setTimeout(() => this.onload && this.onload(), 0); } },
    fetch: async (url, opt) => { calls.push({ url, body: opt && opt.body ? JSON.parse(opt.body) : null }); const r = responses.shift(); return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body }; },
    __calls: calls, __els: els };
  vm.createContext(c);
  const names = ['_rcpEnabled', '_rcpUploadUrl', '_rcpReset', '_rcpState', '_rcpEditOk', '_rcpPending', '_rcpTotals', '_rcpHash', '_rcpSay', '_rcpShrink', '_rcpPick', '_rcpUploadOne', '_rcpRender', '_rcpBind', '_rcpObserve', '_rcpDropNew', '_rcpLockSave', '_rcpRefreshCounts', '_rcpApply'];
  vm.runInContext('const _RCP_MAX_BATCH = 50, _RCP_MAX_MB = 9.5, _RCP_MAX_SIDE = 2400, _RCP_MAX_PENDING = 100; let _rcp = null; let _rcpWin = 0;\n' + names.map(grab).join('\n'), c);
  c.window._rfReceiptSpec = { total: 3, items: [{ no: 1, taken: false }, { no: 2, taken: false }, { no: 3, taken: false }], admin_edit: { ok: true } };
  return { c, mk };
}
const file = (n, b) => ({ name: n, size: 3, lastModified: b, type: 'image/png', arrayBuffer: async () => new Uint8Array([b, 1, 2]).buffer });

(async () => {
  console.log('\n▶ 관리자 창 영수증 사진 칸 — 글자 인식 검수 결과 표시 (결정 501)\n');

  // ① 거절 1 + 통과 1 + 확인 못 함 1 을 한꺼번에
  {
    const { c, mk } = ctxOf([
      { status: 200, body: { ok: true, id: 'fake_receipt_upload_0001_abcdefghij', ocr: { status: 'ok' } } },
      { status: 422, body: { ok: false, code: 'receipt_unreadable', reason: 'rotated', error: REJECT, ocr: { status: 'rejected', reason: 'rotated', message: REJECT } } },
      { status: 200, body: { ok: true, id: 'fake_receipt_upload_0002_abcdefghij', ocr: { status: 'unchecked', reason: 'timeout', message: '글자 인식 검수를 하지 못했어요 — 사진은 올라갔어요' } } },
    ]);
    await vm.runInContext('_rcpPick', c)([file('good.jpg', 1), file('lying.jpg', 2), file('maybe.jpg', 3)]);
    const st = vm.runInContext('_rcpState()', c);
    const by = n => st.adds.find(a => a.name === n);
    t('통과 사진 = 종전대로 올라감(state ok · 파일 번호 있음 · 표시 없음)', by('good.jpg').state === 'ok' && !!by('good.jpg').fileId && !by('good.jpg').unchecked);
    t('★★ 거절 사진 = state rej · 서버 문장이 그대로 이유로 · 파일 번호 없음', by('lying.jpg').state === 'rej' && by('lying.jpg').reason === REJECT && by('lying.jpg').fileId === '', by('lying.jpg'));
    t('★ 확인 못 함 = 올라가고(state ok · 번호 있음) 표시만(unchecked)', by('maybe.jpg').state === 'ok' && !!by('maybe.jpg').fileId && by('maybe.jpg').unchecked === true);
    t('★ 거절 사진은 반영 대상이 아니다(합계 add 2 · 변경 있음) · 「올리지 못함(bad)」으로도 안 센다', vm.runInContext('_rcpTotals(_rcpState()).add', c) === 2 && st.adds.filter(a => a.state === 'bad').length === 0);
    const html = mk('rf_rcp_wrap').innerHTML;
    t('★★ 화면: 거절 사진마다 썸네일 + 이름 + 이유가 보인다(올리지 못한 사진 1장) · 이유 문장 그대로', /올리지 못한 사진 1장/.test(html) && html.includes(REJECT) && html.includes('lying.jpg') && /class="rcp-rej"[^>]*><img alt="" src="blob:x">/.test(html), html.slice(0, 1200));
    t('★ 거절 줄에는 [다시 올리기]가 없고 ✕(지우기)만 있다 · 같은 사진은 같은 답이라', /data-rcprejx=/.test(html) && !/다시 올려요|data-rcpretry/.test(html));
    t('★ 확인 못 함 사진에는 칩 「확인 못 함」이 붙는다 · 통과 사진엔 없다', (html.match(/rcp-chip-unk/g) || []).length === 1 && /확인 못 함/.test(html));
    t('격자(새 사진 칸)에는 통과 2장만 — 거절 사진은 격자에 안 들어간다', (html.match(/data-rcpnew="/g) || []).length === 2);
    const msg = mk('rf_rcp_msg');
    const say = vm.runInContext('_rcpState().msg', c);
    t('★ 끝 안내: 거절 1장 · 확인 못 함 1장 · 나머지 올림(빨간 경고)', /글자 인식이 어려운 사진 1장은 올리지 않았어요/.test(say) && /글자 인식 검수를 하지 못한 사진 1장/.test(say) && /\[영수증 반영\]/.test(say) && vm.runInContext('_rcpState().kind', c) === 'bad', say);
    // 반영 요청에는 올라간 2장만
    c.__calls.length = 0;
    c.fetch = async (url, opt) => { c.__calls.push({ url, body: JSON.parse(opt.body) }); return { ok: true, status: 200, json: async () => ({ ok: true, total: 5, items: [{ no: 1, taken: false }], sync_version: 7 }) }; };
    await vm.runInContext('_rcpApply', c)();
    t('★★ [영수증 반영]에는 올라간 2장의 파일 번호만 간다(거절 사진 0)', c.__calls.length === 1 && c.__calls[0].body.append.length === 2 && c.__calls[0].body.append.every(x => /^fake_receipt_upload_000[12]/.test(x.file_id)), c.__calls[0] && c.__calls[0].body);
  }
  // ② 지우기 + 같은 사진 다시 고르기
  {
    const { c, mk } = ctxOf([
      { status: 422, body: { ok: false, code: 'receipt_unreadable', reason: 'unreadable', error: '글자를 읽을 수 없어요 — 흔들리지 않게 영수증만 크게 다시 찍어 주세요' } },
      { status: 422, body: { ok: false, code: 'receipt_unreadable', reason: 'unreadable', error: '글자를 읽을 수 없어요 — 흔들리지 않게 영수증만 크게 다시 찍어 주세요' } },
    ]);
    await vm.runInContext('_rcpPick', c)([file('blur.jpg', 9)]);
    t('거절 1장 → 올리지 못한 사진 목록에 1줄', vm.runInContext('_rcpState().adds.length', c) === 1 && /올리지 못한 사진 1장/.test(mk('rf_rcp_wrap').innerHTML));
    await vm.runInContext('_rcpPick', c)([file('blur.jpg', 9)]);
    t('★ 같은 사진을 다시 고르면 「같은 사진 건너뜀」이 아니라 다시 올려 보고(서버가 같은 답), 목록은 1줄 그대로(중복 줄 없음)', vm.runInContext('_rcpState().adds.length', c) === 1 && c.__calls.length === 2 && !/같은 사진/.test(vm.runInContext('_rcpState().msg', c)));
    const key = vm.runInContext('_rcpState().adds[0].key', c);
    vm.runInContext('_rcpDropNew(' + key + ')', c);
    t('✕ 로 지우면 목록이 비고 칸 합계는 그대로(변경 없음)', vm.runInContext('_rcpState().adds.length', c) === 0 && vm.runInContext('_rcpPending()', c) === false && !/rcp-rejects/.test(mk('rf_rcp_wrap').innerHTML));
  }
  // ③ 옛 서버(422 가 아니거나 code 가 없는 실패) = 종전 그대로(bad · 다시 올리기)
  {
    const { c } = ctxOf([{ status: 500, body: { ok: false, error: '서버 오류' } }, { status: 422, body: { ok: false, error: '다른 422' } }]);
    await vm.runInContext('_rcpPick', c)([file('x.jpg', 5), file('y.jpg', 6)]);
    const st = vm.runInContext('_rcpState()', c);
    t('★ 옛 서버·다른 오류(code 없음)는 종전처럼 bad(눌러 다시 올리기) — 거절 칸으로 오분류하지 않는다', st.adds.every(a => a.state === 'bad'), st.adds.map(a => a.state));
    t('종전 안내 문구 그대로(올리지 못했어요 — 그 사진을 눌러 다시 올리거나 ✕로 빼 주세요)', /2장을 올리지 못했어요 — 그 사진을 눌러 다시 올리거나 ✕로 빼 주세요\./.test(st.msg), st.msg);
  }
  // ③-2 자동 세우기(ocr.rotated) — 서버가 눕거나 거꾸로 찍힌 영수증을 세워서 올렸다
  {
    const { c, mk } = ctxOf([
      { status: 200, body: { ok: true, id: 'fake_receipt_upload_0011_abcdefghij', ocr: { status: 'ok', rotated: 270 } } },
      { status: 200, body: { ok: true, id: 'fake_receipt_upload_0012_abcdefghij', ocr: { status: 'ok' } } },
      { status: 200, body: { ok: true, id: 'fake_receipt_upload_0013_abcdefghij', ocr: { status: 'ok', rotated: 45 } } },
    ]);
    await vm.runInContext('_rcpPick', c)([file('lying.jpg', 21), file('plain.jpg', 22), file('weird.jpg', 23)]);
    const st = vm.runInContext('_rcpState()', c);
    const by = n => st.adds.find(a => a.name === n);
    t('★ 세워서 올라간 사진 = state ok · rotated 270 · 일반 사진은 0 · 알 수 없는 각도(45)는 무시(0)', by('lying.jpg').state === 'ok' && by('lying.jpg').rotated === 270 && by('plain.jpg').rotated === 0 && by('weird.jpg').rotated === 0, st.adds.map(a => [a.name, a.rotated]));
    const html = mk('rf_rcp_wrap').innerHTML;
    t('★★ 화면: 세운 사진은 썸네일도 같은 각도로 돌려 보이고(transform:rotate(270deg)) 「자동으로 세웠어요」 표시가 1곳만', (html.match(/transform:rotate\(270deg\)/g) || []).length === 1 && (html.match(/>자동으로 세웠어요</g) || []).length === 1 && (html.match(/rcp-chip-rot/g) || []).length === 1, [(html.match(/자동으로 세웠어요/g) || []).length, (html.match(/rcp-chip-rot/g) || []).length]);
    t('★ 반영 대상은 종전과 같다(올라간 3장 · 번호 3개)', vm.runInContext('_rcpTotals(_rcpState()).add', c) === 3);
    const say = vm.runInContext('_rcpState().msg', c);
    t('끝 안내에 「옆으로 누운 사진 1장은 자동으로 세웠어요」 + [영수증 반영] 안내(초록 = ok)', /옆으로 누운 사진 1장은 자동으로 세웠어요/.test(say) && /\[영수증 반영\]/.test(say) && vm.runInContext('_rcpState().kind', c) === 'ok', say);
  }
  {
    const { c } = ctxOf([{ status: 200, body: { ok: true, id: 'fake_receipt_upload_0021_abcdefghij' } }]);   // 옛 서버(ocr 칸 없음)
    await vm.runInContext('_rcpPick', c)([file('old.jpg', 31)]);
    t('★ 옛 서버(ocr 칸 없음)는 표시 없이 종전 그대로(rotated 0 · 종전 안내)', vm.runInContext('_rcpState().adds[0].rotated', c) === 0 && /사진을 올렸어요 — \[영수증 반영\]을 눌러야 들어가요/.test(vm.runInContext('_rcpState().msg', c)));
  }
  // ④ 정적
  t('★ 클릭: [data-rcprejx] 가 지우기(_rcpDropNew)로 이어진다 · 거절 줄 알림 role=alert', /\[data-rcprejx\]/.test(src) && /data-rcprejx="' \+ a\.key/.test(src) && /class="rcp-rejects" role="alert"/.test(src));
  t('★ 스타일: 거절 줄은 기존 빨간 안내(#FCA5A5 · #FEF2F2 · #B42318)와 같은 색 · 글자 줄바꿈(overflow-wrap:anywhere) · 칩 확인 못 함은 기존 칩 클래스', /\.rcp-rej\{[^}]*#FCA5A5[^}]*#FEF2F2/.test(css) && /\.rcp-rej-t\{[^}]*overflow-wrap:anywhere/.test(css) && /\.rcp-chip-unk\{/.test(css));
  t('★ 스타일: 「자동으로 세웠어요」 칩(.rcp-chip-rot)은 칸 폭 안에서 잘리지 않게 폭 제한을 칸 전체로 · 아래쪽 · 기존 칩 클래스', /\.rcp-chip-rot\{[^}]*bottom:3px[^}]*max-width:calc\(100% - 4px\)/.test(css));
  t('★ 올리기 주소·성공 판정(res.ok && j.ok === true && j.id)은 종전 그대로', /if \(!resp\.ok \|\| j\.ok !== true \|\| !j\.id \|\| typeof j\.id !== "string"\) throw/.test(src));
  console.log(`\n✅ ${pass}개 통과\n`);
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });
