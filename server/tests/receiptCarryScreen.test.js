/* 회귀가드 — 결정 538(2026-12-28): 관리자 공고 창의 읽기 전용 참여 일정에 「이어받는 날」이 서버 값 그대로 보인다.
   ① 이어받는 날 칸 · 총 건수/남은 건수 = 서버 값(화면이 새로 세지 않는다) ② 칸이 없으면(끔 · 옛 서버) 종전 모양 · 이어받는다고 말하지 않는다 ③ 여전히 고치는 입구 0 */
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert');
const src = fs.readFileSync(path.join(__dirname, '../../frontend/js/index-recruit.js'), 'utf8');
const a = src.indexOf('function _rfScheduleRow('), b = src.indexOf('\n}\n', a) + 3;
assert(a > 0 && b > a, '달력 함수를 찾는다');
const draw = vm.runInNewContext(`${src.slice(a, b)};_rfScheduleRow`, { _rfSchedCss() {} });
const D = n => `2026-12-${n}`, row = (_k, h) => h;
const base = { schedule: [[21, 3], [22, 7], [23, 4], [24, 3], [25, 3], [28, 4]].map(([d, count]) => ({ date: D(d), count })), schedule_today: D(29), schedule_taken: { [D(21)]: 2, [D(22)]: 7, [D(23)]: 4, [D(24)]: 3, [D(28)]: 3 } };
const cellOf = (h, n) => h.split('<div class="rsc-c').find(x => x.includes(`<span class="n">${n}</span>`));

const on = draw({ ...base, schedule_carry: [{ date: D(29), count: 1, taken: 0 }], schedule_total: 20, schedule_left: 1 }, row);
assert.match(on, /총 20건 · 남은 1건/); assert(!/합계 24건/.test(on), '미모집을 두 번 센 합계를 보이지 않는다');
assert.match(cellOf(on, 29), /^ today carry"/); assert.match(cellOf(on, 29), /<span class="k">0\/1<\/span>/);
assert.match(cellOf(on, 21), /short/); assert.doesNotMatch(cellOf(on, 22), /short/);
assert.match(on, /마지막 날 다음 날부터 자동으로 이어받아요/);
const next = draw({ ...base, schedule: [{ date: D(31), count: 2 }], schedule_today: D(31), schedule_taken: {}, schedule_carry: [{ date: '2027-01-01', count: 2, taken: 0 }], schedule_total: 2, schedule_left: 2 }, row);
assert.match(next, /2027년 1월/, '이어받는 날이 다음 달이면 그 달도 보인다'); assert.match(next, /\+2건/);
for (const off of [draw(base, row), draw({ ...base, schedule_taken: undefined, schedule_carry: [{ date: D(29), count: 1 }] }, row)]) {
  assert.match(off, /합계 24건 · 6일/); assert(!/carry|이어받/.test(off)); assert(!/넘어가지 않/.test(off));
}
assert(!/<(input|button|a|select)\b/.test(on), '고치는 입구 0');
// 결정 544 — 화면에는 도움말 [?] 하나만 더해진다(고치는 입구가 아니다 · 이어받기를 모르면 없다)
const labels = [], keep = (k, h) => { labels.push(k); return h; };
const drawWin = vm.runInNewContext(`${src.slice(a, b)};_rfScheduleRow`, { _rfSchedCss() {}, window: { CampCards: { showHelp() {} } } });
const helped = drawWin({ ...base, schedule_carry: [{ date: D(29), count: 1, taken: 0 }], schedule_total: 20, schedule_left: 1 }, keep);
assert.strictEqual(helped, on, '달력 내용은 그대로'); assert.strictEqual((labels[0].match(/<button/g) || []).length, 1); assert.match(labels[0], /CampCards\.showHelp\('receiptCarry'\)/);
drawWin(base, keep); assert.strictEqual(labels[1], '참여 일정', '이어받기 값이 없으면 도움말도 없다');
console.log('✅ receiptCarryScreen: 이어받는 날 표시 · 칸 없으면 종전 · 입구 0');
