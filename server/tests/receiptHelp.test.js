/* 회귀가드 — 결정 544(2026-12-28): 영수증리뷰 규칙 도움말 [?].
   ① 그림 파일이 실제로 있다 ② 작업표 머리글 [?] 는 영수증 칸·참여 당일 제출 작업의 참여일자 칸에만, 업체 화면에는 없다
   ③ [?] 를 눌러도 열 선택·필터 메뉴가 열리지 않는다 ④ 칸 폭: 글자 옆 자리만 확보하고 이미 넓은 칸은 더 넓히지 않는다 */
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert');
const FE = path.join(__dirname, '../../frontend'), read = f => fs.readFileSync(path.join(FE, f), 'utf8');
const cards = read('js/campaign-cards.js'), wd = read('workdesk.html');

const map = vm.runInNewContext('(' + cards.match(/_HELP_IMG = (\{[\s\S]*?\} \});/)[1] + ')');
for (const k of ['gate', 'receiptSwap', 'receiptSameDay', 'receiptCarry']) {
  assert(map[k] && map[k].alt.length > 20, k + ' 설명 글'); assert(fs.statSync(path.join(FE, map[k].src)).size > 5000, k + ' 그림 파일');
}

const fn = n => { const i = wd.indexOf('function ' + n + '('); assert(i > 0, n); return wd.slice(i, wd.indexOf('\n', i)); };
const STATE = { role: 'admin', wd: { receiptPoolColumn: { header: '영수증' }, receiptSameDay: true } };
const ctx = vm.createContext({ STATE, Map, Math, Array, esc: String, _colLabel: h => h, _gridTextPx: t => String(t).length * 10, _GRID_HEAD_FONT: '', _GRID_BODY_FONT: '', _GRID_HEAD_PAD: 29, _GRID_CELL_PAD: 19,
  _REVIEW_LINK_COL: '#', gCellDisp: (r, h) => r[h] || '', _rpIsCol: h => h === '영수증', _RP_BTN_PX: 50, _rpHasProblem: () => false });
vm.runInContext(['_gridHelpKey', '_gridHelpHtml', '_gridAutoColumnWidths', '_colW'].map(fn).join('\n'), ctx);
const html = h => ctx._gridHelpHtml(h);
assert.match(html('영수증'), /showHelp\('receiptSwap'\)/); assert.match(html('참여일자'), /showHelp\('receiptSameDay'\)/); assert.strictEqual(html('수취인'), '');
const cols = [{ key: '영수증' }, { key: '참여일자' }, { key: '수취인' }], rows = { roster: [{ 영수증: '1번' }] };
const w = ctx._gridAutoColumnWidths(rows, cols);
assert.strictEqual(w.get('영수증'), 30 + 29 + 50, '이미 넓은 칸은 그대로'); assert.strictEqual(w.get('참여일자'), 40 + 29 + 24, '[?] 자리 확보'); assert.strictEqual(w.get('수취인'), 30 + 29);
STATE.wd = { receiptPoolColumn: { header: '영수증' } }; assert.strictEqual(html('참여일자'), '', '3일·5일 작업의 참여일자');
STATE.wd = {}; assert.strictEqual(html('영수증') + html('참여일자'), '', '다른 체험단');
STATE.wd = { receiptPoolColumn: { header: '영수증' }, receiptSameDay: true }; STATE.role = 'advertiser'; assert.strictEqual(html('영수증') + html('참여일자'), '', '업체 화면');

assert.match(wd, /\$\{_gridHelpHtml\(h\)\}/); assert.match(wd, /if\(e\.button!==0\|\|e\.target\.closest\('\.ghelp'\)\) return;/);
console.log('✅ receiptHelp: 그림 · 붙는 자리 · 업체 없음 · 열 선택 안 함 · 칸 폭');
