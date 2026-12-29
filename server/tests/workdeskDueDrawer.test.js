/**
 * workdeskDueDrawer.test.js — 「입금기한」 창과 광고주 「입금 일정」 화면 회귀가드(결정 548).
 *
 * frontend/workdesk.html 의 실제 함수를 떼어 vm 에서 실행한다(서버·DB·브라우저 0).
 * 단언마다 「옛 동작」으로 바꾼 임시 문자열에서도 돌려, 거기서는 **단언 실패**가 나야 통과다(파일은 고치지 않는다).
 * 치환할 문장이 화면에서 사라지면 시험이 실패한다 — 화면을 고쳤으면 치환 문장도 함께 고친다.
 *
 * 실행: node tests/workdeskDueDrawer.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'workdesk.html'), 'utf8');
function fn(name) {
  let i = src.indexOf('function ' + name + '(');
  assert.ok(i >= 0, '화면에 함수가 없다: ' + name);
  if (src.slice(i - 6, i) === 'async ') i -= 6;
  let depth = 0;
  for (let k = src.indexOf('{', i); k < src.length; k++) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}') { depth--; if (!depth) return src.slice(i, k + 1); }
  }
  throw new Error('함수 끝을 못 찾음: ' + name);
}

/* 떼어 낸 함수 묶음 + 가짜 주변. swap = [[원래 문장, 옛 동작]] */
function load(names, stubs, swap = []) {
  let code = names.map(fn).join('\n');
  for (const [from, to] of swap) {
    assert.strictEqual(code.split(from).length, 2, '치환할 문장이 정확히 한 곳이어야 한다: ' + from);
    code = code.replace(from, () => to);
  }
  const box = { ...stubs };
  vm.createContext(box);
  vm.runInContext(code, box);
  return box;
}

let pass = 0, caught = 0;
/** make(swap) → 실행할 화면 · check(box) = 단언 · olds = [[이름, 원래 문장, 옛 동작]] */
async function guard(name, make, check, olds) {
  try {
    await check(make([]));
    for (const [label, from, to] of olds) {
      const box = make([[from, to]]);
      let err = null;
      try { await check(box); } catch (e) { err = e; }
      assert.ok(err, `옛 동작(${label})에서도 통과해 버린다`);
      if (err.code !== 'ERR_ASSERTION') throw new Error(`옛 동작(${label})이 단언이 아닌 오류로 깨졌다: ${err.message}`);
      caught++;
    }
    pass++;
    console.log(`  ✓ ${name} — 옛 동작 ${olds.map(o => o[0]).join(' · ')} 에서는 실패`);
  } catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.stack || e)); process.exitCode = 1; }
}

const same = (v) => String(v == null ? '' : v);
const plain = (v) => JSON.parse(JSON.stringify(v));   // vm 안에서 만든 객체를 비교할 수 있게

/* ── 광고주 화면 ── */
const contract = (tab, rest, dueDate, dueState) => ({ tabName: tab, settlement: { totalCost: rest + 1000, paidAmount: 1000, dueDate, dueState } });
const advStubs = () => ({ STATE: { advWork: {} }, esc: same, _awMoney: same, _awTabIdx: () => 0, _tabTip: () => '', _tabLabel: (it) => it.tabName, _awRowHtml: () => '' });
const listOf = (swap) => load(['_awSetlOn', '_awSetl', '_dueView', '_awListHtml'], advStubs(), swap);
const dueOf = (swap) => load(['_awSetlOn', '_awSetl', '_dueView', '_awDueHtml'], advStubs(), swap);
const head = (label) => `<span>입금액</span><span>${label}</span><span>남은 입금액</span>`;

/* ── 입금기한 창 ── */
const today = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const tomorrow = () => new Date(Date.now() + 9 * 3600e3 + 86400e3).toISOString().slice(0, 10);
const state = (over = {}) => ({ advId: 'adv1', busy: false, msg: '', mode: 'staff', payFirst: 0, paySecond: 15, canChangeMode: true,
  items: [{ sheetId: 'SH', tabName: '작업A', confirmedOn: '2026-01-12', dueSource: 'auto', dueDate: '2026-01-30' },
    { sheetId: 'SH', tabName: '작업B', confirmedOn: null, dueSource: null, dueDate: null }],
  d: { mode: 'staff', payFirst: 0, paySecond: 15, rows: {} }, open: {}, ...over });

function leaveBox(swap, S, answer) {
  const box = load(['_ovmDueDirty', '_ovmDueLeave'], { _ovmDue: S, _OV_DIRTY_ASK: 'ASK', asked: [], confirm: (m) => { box.asked.push(m); return answer; } }, swap);
  return box;
}
const dirtyState = (over) => state({ d: { mode: 'staff', payFirst: 0, paySecond: 15, rows: { 1: { confirmedOn: '2026-01-12' } } }, ...over });

const TODAY = '2026-12-29';   // 고정 — 「12월 3일은 과거 · 30일은 미래」가 실행하는 날에 따라 바뀌지 않게
const DATE_FNS = ['_ovmDueBad', '_ovmDueDateIn', '_ovmDueDate', '_ovmDueDateBack', '_ovmDueRow', '_ovmDueVals', '_ovmDueWhen', '_ovmDueDay', '_ovmDueBtns'];
function dateBox(swap, { S = state(), fixedToday = null } = {}) {
  const box = load(fixedToday ? DATE_FNS : [...DATE_FNS, '_ovmDueToday'], {
    _ovmDue: S, _ovmDueFoot: () => {}, _ovmDueRepaint: () => {}, document: { querySelector: () => null },
    errToasts: [], toastErr: (m) => box.errToasts.push(m), ...(fixedToday ? { _ovmDueToday: () => fixedToday } : {}),
  }, swap);
  return box;
}
const type = (box, i, key, value) => box._ovmDueDate(i, key, { value });
/* 칸에 들어가(focus) 값이 차례로 바뀌고(change) 떠난다(blur). 떠난 뒤 칸에 남은 값을 돌려준다. */
function visit(box, i, key, values) {
  const el = { value: '', isConnected: true };
  box._ovmDueDateIn(i, key);
  for (const v of values) { el.value = v; box._ovmDueDate(i, key, el); }
  box._ovmDueDateBack(i, key, el);
  return el.value;
}
const rows = (box) => plain(box._ovmDue.d.rows);

/* 저장 — api 응답이 오기 전에 meanwhile(box) 로 창 닫기·업체 바꾸기를 흉내 낸다 */
function saveBox(swap, { S = dirtyState(), response = null, meanwhile = null, popupUp = false } = {}) {
  const box = load(['_ovmDueDirty', '_ovmDueTake', '_ovmDueSave'], {
    _ovmDue: S, _ovmDrawer: 'due', STATE: { advCur: { id: 'adv1', name: '가짜업체' } },
    sent: [], errToasts: [], toasts: [], loads: [], paints: 0,
    document: { getElementById: (id) => (popupUp && id === 'toastErr' ? {} : null) },   // 오류 안내 창(#toastErr)
    api: async (url, opt) => { box.sent.push(JSON.parse(opt.body)); if (meanwhile) meanwhile(box); return response; },
    confirm: () => true, toast: (m) => box.toasts.push(m), toastErr: (m) => box.errToasts.push(m),
    _wdErr: (r, fallback) => (r && r.error) || fallback,
    _ovmDueRepaint: () => { box.paints++; }, _ovmDueLoad: (id) => box.loads.push(id), _homeSetlInvalidate: () => {},
  }, swap);
  return box;
}
const FAIL = { ok: false, error: '저장 실패' };
const closeDrawer = (box) => { box._ovmDrawer = null; };
const TOAST_IF_FAIL = 'if(!(r&&r.ok)) toastErr(';
const OK = { ok: true, mode: 'staff', payFirst: 0, paySecond: 15, canChangeMode: true, items: [] };

/* ── 창 열기·닫기·화면 이동 ── */
function fakeEl(html) {
  const on = new Set(['on']);
  return { innerHTML: html, classList: { add: (c) => on.add(c), remove: (c) => on.delete(c), contains: (c) => on.has(c) },
    setAttribute: () => {}, removeAttribute: () => {}, querySelector: () => null };
}
function drawerBox(swap, extra = []) {
  const panel = fakeEl('DUE'), scrim = fakeEl('');
  const box = load(['_ovmDueDirty', '_ovmDueLeave', '_ovmCloseDrawer', '_ovmOpenDrawer', ...extra], {
    _ovmDrawer: 'due', _ovmDTab: 'due', _ovmDue: dirtyState(), _OV_DIRTY_ASK: 'ASK',
    asked: [], confirm: (m) => { box.asked.push(m); return false; },   // 「취소」를 누른다
    STATE: { advCur: { id: 'adv1' }, role: 'master' }, $: (s) => ({ '#ovmDrawer': panel, '#ovmScrim': scrim })[s] || null,
    _ovmDrawerHtml: (tab) => 'HTML:' + tab, _ovmAfterAddMount: () => {}, _ovmNotifyLoad: () => {}, _ovmDueLoad: () => {},
    document: { querySelectorAll: () => [] }, renderHomeView: () => {}, renderOverviewView: () => {}, renderWorkdeskView: () => {},
    _measureChrome: () => {}, _navPush: () => {},
  }, swap);
  box.panel = panel; box.scrim = scrim;
  return box;
}
const untouched = (b) => {
  assert.strictEqual(b.asked.length, 1, '한 번 묻는다');
  assert.strictEqual(b._ovmDrawer, 'due');
  assert.strictEqual(b.panel.innerHTML, 'DUE');
  assert.ok(b.panel.classList.contains('on') && b.scrim.classList.contains('on'), '창과 뒤 가림막이 그대로');
  assert.deepStrictEqual(rows(b), { 1: { confirmedOn: '2026-01-12' } });
};
const closedSilently = (b) => {
  assert.strictEqual(b.asked.length, 0, '묻지 않는다');
  assert.strictEqual(b._ovmDrawer, null);
  assert.strictEqual(b.panel.innerHTML, '');
  assert.ok(!b.panel.classList.contains('on') && !b.scrim.classList.contains('on'));
};

/* ── 광고주 대시보드 — 화면 전체를 그려 「미입금 잔액」 아래 안내를 읽는다 ── */
const dashOf = (contracts) => (swap) => {
  const main = { innerHTML: '' };
  const box = load(['_awSetlOn', '_awSetl', '_dueView', '_awDueHtml', '_awUniqContracts', '_renderAdvDash'], {
    ...advStubs(), $: () => main, _awItems: () => contracts, _awDone: () => false,
    _awProgress: () => ({ target: 10, submitted: 0, percent: 0 }), _awDate: () => '', _isNoSheet: () => true,
    _awFilled: () => null, _wUnseen: () => 0, _awMD: same, _brandBadge: () => '', _awListHtml: () => '',
  }, swap);
  box.main = main;
  return box;
};
const unpaidNote = (b) => { b._renderAdvDash(); return b.main.innerHTML.match(/<div class="k">미입금 잔액<\/div>.*?<div class="s">([^<]*)<\/div>/)[1]; };

(async () => {
  console.log('workdeskDueDrawer');

  await guard('목록 머리글: 기한이 하나도 없으면 「입금일」', listOf,
    (b) => assert.ok(b._awListHtml([contract('가', 100), contract('나', 0, '2027-01-15', 'soon')]).includes(head('입금일'))),
    [['항상 새 머리글', "${hasDue?'입금일·기한':'입금일'}", '입금일·기한']]);

  await guard('목록 머리글: 하나라도 있으면 「입금일·기한」', listOf,
    (b) => assert.ok(b._awListHtml([contract('가', 100), contract('나', 100, '2027-01-15', 'ok')]).includes(head('입금일·기한'))),
    [['종전 머리글', "${hasDue?'입금일·기한':'입금일'}", '입금일'], ['전부 있어야 바뀜', 'list.some(', 'list.every(']]);

  await guard('목록 머리글: 그리는 줄만 보고 정한다(대시보드 「최근 작업」)', listOf,
    (b) => {
      const list = [contract('가', 100), contract('나', 100, '2027-01-15', 'ok')];
      assert.ok(b._awListHtml(list, 1).includes(head('입금일')), '안 그리는 줄의 기한은 세지 않는다');
      assert.ok(b._awListHtml(list, 2).includes(head('입금일·기한')));
    },
    [['안 보이는 줄까지 봄', 'list.some(', 'items.some(']]);

  await guard('입금 일정: 기한이 없거나 다 낸 작업뿐이면 빈 문자열', dueOf,
    (b) => { assert.strictEqual(b._awDueHtml([contract('가', 100), contract('나', 0, '2027-01-15', 'ok')]), ''); },
    [['빈 상자도 그림', "if(!by.size) return '';", ''], ['다 낸 것도 셈', '!(rest>0)', 'false']]);

  const three = () => [contract('뒤', 300, '2027-02-10', 'ok'), contract('앞1', 100, '2027-01-15', 'ok'), contract('앞2', 200, '2027-01-15', 'ok')];
  const groups = (b) => [...b._awDueHtml(three()).matchAll(/<span class="dd">([^<]*)<\/span>.*?<span class="dn">(\d+)건<\/span><span class="da">(\d+)원/g)].map(m => m.slice(1));
  await guard('입금 일정: 날짜별 한 묶음 · 빠른 날짜부터 · 묶음 합계', dueOf,
    (b) => assert.deepStrictEqual(groups(b), [['1월 15일(금)', '2', '300'], ['2월 10일(수)', '1', '300']]),
    [['묶지 않음', 'by.set(d.date,g)', 'by.set(d.date+it.tabName,g)'], ['늦은 날짜부터', 'a.d.date<b.d.date?-1:1', 'a.d.date<b.d.date?1:-1'], ['마지막 금액만', 'g.sum+=rest', 'g.sum=rest']]);

  await guard('입금 일정: 날짜가 둘 이상이면 전체 합계', dueOf,
    (b) => assert.ok(b._awDueHtml(three()).includes('<span class="sum">합계 600원</span>')),
    [['첫 묶음만 합산', 'gs.reduce((n,g)=>n+g.sum,0)', 'gs[0].sum']]);
  await guard('입금 일정: 날짜가 하나면 전체 합계 줄 없음', dueOf,
    (b) => assert.ok(!b._awDueHtml([contract('가', 100, '2027-01-15', 'ok')]).includes('합계')),
    [['항상 합계', 'gs.length>1?', 'true?']]);

  const badge = (b, st) => { const m = b._awDueHtml([contract('가', 100, '2027-01-15', st)]).match(/<span class="bb ([a-z]+)">([^<]*)<\/span>/); return m ? m.slice(1) : null; };
  for (const [st, want, line] of [['soon', ['warn', '기한 임박'], "soon:['warn','기한 임박'],"],
    ['checking', ['ok', '입금 확인 중'], "checking:['ok','입금 확인 중'],"], ['over', ['bad', '기한 지남'], "over:['bad','기한 지남']"]]) {
    await guard(`입금 일정: 상태 문구 「${want[1]}」`, dueOf, (b) => assert.deepStrictEqual(badge(b, st), want), [['문구 없음', line, '']]);
  }
  await guard('입금 일정: 여유 있는 기한에는 상태 문구 없음', dueOf, (b) => assert.strictEqual(badge(b, 'ok'), null),
    [['모두 임박 처리', 'const t=tag[g.d.state];', 'const t=tag[g.d.state]||tag.soon;']]);

  await guard('나가기: 고친 것이 없으면 묻지 않고 나간다', (swap) => leaveBox(swap, state(), false),
    (b) => { assert.strictEqual(b._ovmDueLeave(), true); assert.strictEqual(b.asked.length, 0); },
    [['항상 물음', '||!_ovmDueDirty(S)', '']]);

  await guard('나가기: 고친 것이 있으면 묻고, 취소하면 그대로 남는다', (swap) => leaveBox(swap, dirtyState(), false),
    (b) => {
      assert.strictEqual(b._ovmDueLeave(), false);
      assert.deepStrictEqual(plain(b.asked), ['ASK']);
      assert.ok(b._ovmDue, '고친 내용이 남아야 한다');
      assert.deepStrictEqual(rows(b), { 1: { confirmedOn: '2026-01-12' } });
    },
    [['묻지 않고 버림', 'if(!S||S.busy||!_ovmDueDirty(S)) return true;', 'return true;'],
      ['묻기 전에 버림', 'if(!confirm(_OV_DIRTY_ASK)) return false; _ovmDue=null;', '_ovmDue=null; if(!confirm(_OV_DIRTY_ASK)) return false;']]);

  await guard('나가기: 확인하면 고친 것을 버리고 나간다', (swap) => leaveBox(swap, dirtyState(), true),
    (b) => { assert.strictEqual(b._ovmDueLeave(), true); assert.strictEqual(b._ovmDue, null); },
    [['버리지 않음', '_ovmDue=null; return true;', 'return true;']]);

  await guard('나가기: 저장 중이면 묻지 않는다', (swap) => leaveBox(swap, dirtyState({ busy: true }), false),
    (b) => { assert.strictEqual(b._ovmDueLeave(), true); assert.strictEqual(b.asked.length, 0); },
    [['저장 중에도 물음', 'S.busy||', '']]);

  await guard('날짜 칸: 빈 값은 무시(확정 취소·지우기는 버튼으로만)', dateBox,
    (b) => { type(b, 0, 'confirmedOn', ''); type(b, 0, 'dueDate', ''); assert.deepStrictEqual(rows(b), {}); },
    [['바뀌는 대로 반영', 'if(!_ovmDueBad(k,el.value)) _ovmDueRow', '_ovmDueRow']]);

  await guard('날짜 칸: 연도를 덜 친 값은 무시', dateBox,
    (b) => { type(b, 0, 'confirmedOn', '0002-01-12'); type(b, 1, 'dueDate', '0202-03-02'); assert.deepStrictEqual(rows(b), {}); },
    [['빈 값만 거름', String.raw`!/^20\d\d-/.test(v)`, '!v']]);

  await guard('날짜 칸: 내일 이후 확정일은 무시', dateBox,
    (b) => { type(b, 1, 'confirmedOn', tomorrow()); assert.deepStrictEqual(rows(b), {}); },
    [['미래도 받음', "||(k==='confirmedOn'&&v>_ovmDueToday())", '']]);

  await guard('날짜 칸: 올바른 값은 반영(오늘 확정일 · 앞날 입금일)', dateBox,
    (b) => { type(b, 1, 'confirmedOn', today()); type(b, 0, 'dueDate', '2099-03-02'); assert.deepStrictEqual(rows(b), { 0: { dueDate: '2099-03-02' }, 1: { confirmedOn: today() } }); },
    [['반영하지 않음', '_ovmDueRow(i,k,el.value,true);', ';'], ['앞날 입금일까지 막음', "(k==='confirmedOn'&&v>_ovmDueToday())", 'v>_ovmDueToday()']]);

  const RESTORE = "_ovmDueRow(i,k,w.v,true); el.value=w.v||'';";   // 옛 동작 = 떠날 때 반영돼 있던(중간) 값을 칸에 되돌려 놓음
  const KEEP_MIDDLE = "el.value=_ovmDueVals(S,i)[k==='confirmedOn'?'conf':'man']||'';";
  const NO_MEMO = ['들어올 때 값을 기억하지 않음', 'S.was={i,k,v:', 'S.none={i,k,v:'];
  await guard('확정일 칸: 「12월 3일」이 반영된 뒤 미래 날짜로 끝나면 들어올 때 값으로 · 알림 한 번', (swap) => dateBox(swap, { fixedToday: TODAY }),
    (b) => {
      const el = { value: '', isConnected: true };
      b._ovmDueDateIn(0, 'confirmedOn');
      el.value = '2026-12-03'; b._ovmDueDate(0, 'confirmedOn', el);
      assert.deepStrictEqual(rows(b), { 0: { confirmedOn: '2026-12-03' } }, '치는 도중 3일이 먼저 반영된다');
      el.value = '2026-12-30'; b._ovmDueDate(0, 'confirmedOn', el);
      b._ovmDueDateBack(0, 'confirmedOn', el);
      assert.deepStrictEqual(rows(b), {}, '저장 목록에 3일이 남지 않는다');
      assert.strictEqual(el.value, '2026-01-12');
      assert.strictEqual(b.errToasts.length, 1);
    },
    [['중간값을 둠', RESTORE, KEEP_MIDDLE], ['알림 없음', 'if(future) toastErr(', 'if(false) toastErr('], NO_MEMO]);

  await guard('확정일 칸: 저장 전 고친 값에서 들어왔으면 그 값으로 돌아간다',
    (swap) => dateBox(swap, { fixedToday: TODAY, S: state({ d: { mode: 'staff', payFirst: 0, paySecond: 15, rows: { 1: { confirmedOn: '2026-12-20' } } } }) }),
    (b) => {
      assert.strictEqual(visit(b, 1, 'confirmedOn', ['2026-12-03', '2026-12-30']), '2026-12-20');
      assert.deepStrictEqual(rows(b), { 1: { confirmedOn: '2026-12-20' } });
    },
    [['중간값을 둠', RESTORE, KEEP_MIDDLE], ['저장돼 있던 값으로', 'v:_ovmDueVals(S,i)[', "v:({conf:S.items[i].confirmedOn,man:null})["]]);

  const manualItems = () => state({ items: [{ sheetId: 'SH', tabName: '작업A', confirmedOn: '2026-01-12', dueSource: 'manual', dueDate: '2027-01-20' },
    { sheetId: 'SH', tabName: '작업B', confirmedOn: null, dueSource: null, dueDate: null }] });
  await guard('입금일 칸: 중간값 뒤 빈 값으로 떠나면 들어올 때 값으로(알림 없음)', (swap) => dateBox(swap, { fixedToday: TODAY, S: manualItems() }),
    (b) => {
      assert.strictEqual(visit(b, 0, 'dueDate', ['2027-01-03', '']), '2027-01-20', '지정일이 있던 줄');
      assert.strictEqual(visit(b, 1, 'dueDate', ['2027-01-03', '']), '', '지정일이 없던 줄');
      assert.deepStrictEqual(rows(b), {});
      assert.strictEqual(b.errToasts.length, 0);
    },
    [['중간값을 둠', RESTORE, KEEP_MIDDLE], ['빈 값에도 알림', String.raw`const future=/^20\d\d-/.test(el.value);`, 'const future=true;'], NO_MEMO]);

  await guard('날짜 칸에 들어옴·바뀜·떠남이 연결돼 있다',
    (swap) => load(['_ovmDueRowHtml', '_ovmDueVals', '_ovmDueWhen', '_ovmDueDay', '_ovmDueBtns'], { _ovmDueToday: () => TODAY, esc: same, _awMoney: same }, swap),
    (b) => {
      const S = state({ open: { 0: true } }), html = b._ovmDueRowHtml(S, S.items[0], 0);
      for (const k of ['confirmedOn', 'dueDate']) {
        for (const [on, call] of [['onfocus', `_ovmDueDateIn(0,'${k}')`], ['onchange', `_ovmDueDate(0,'${k}',this)`], ['onblur', `_ovmDueDateBack(0,'${k}',this)`]])
          assert.ok(html.includes(`${on}="${call}"`), `${k} ${on}`);
      }
    },
    [['확정일 들어옴 없음', 'onfocus="_ovmDueDateIn(${i},\'confirmedOn\')"', ''], ['입금일 들어옴 없음', 'onfocus="_ovmDueDateIn(${i},\'dueDate\')"', '']]);

  for (const [label, meanwhile] of [['창을 닫은 뒤', closeDrawer], ['다른 업체 창을 연 뒤', (b) => { b._ovmDue = state({ advId: 'adv2' }); }]]) {
    await guard(`저장: ${label} 실패하면 알림이 뜬다`, (swap) => saveBox(swap, { response: FAIL, meanwhile }),
      async (b) => {
        await b._ovmDueSave();
        assert.strictEqual(b.errToasts.length, 1);
        assert.ok(b.errToasts[0].includes('가짜업체'));
        assert.ok(b.errToasts[0].includes('저장 실패') && b.errToasts[0].includes('다시 입력해 주세요'), '이유와 할 일: ' + b.errToasts[0]);
      },
      [['알림 없음', TOAST_IF_FAIL, 'if(false) toastErr('],
        ['이유 없이 「다시 저장」', ' — ${S.msg} 창을 닫아 입력한 내용은 남아 있지 않습니다. 다시 입력해 주세요.', '. 입금기한 창에서 다시 저장해 주세요.']]);
  }
  await guard('저장: 응답이 아예 없어도(연결 끊김) 창을 닫았으면 알림', (swap) => saveBox(swap, { response: null, meanwhile: closeDrawer }),
    async (b) => { await b._ovmDueSave(); assert.strictEqual(b.errToasts.length, 1); },
    [['알림 없음', TOAST_IF_FAIL, 'if(false) toastErr(']]);

  await guard('저장: 창이 열려 있으면 실패를 따로 알리지 않는다', (swap) => saveBox(swap, { response: FAIL }),
    async (b) => { await b._ovmDueSave(); assert.strictEqual(b.errToasts.length, 0); },
    [['열려 있어도 알림', "return _ovmDueRepaint();\n  if(!(r&&r.ok))", "_ovmDueRepaint();\n  if(!(r&&r.ok))"]]);

  await guard('저장: 창이 열려 있으면 창 안 문구가 바뀌고 고친 내용이 남는다', (swap) => saveBox(swap, { response: FAIL }),
    async (b) => {
      await b._ovmDueSave();
      assert.strictEqual(b._ovmDue.msg, '저장 실패');
      assert.strictEqual(b._ovmDue.busy, false);
      assert.deepStrictEqual(rows(b), { 1: { confirmedOn: '2026-01-12' } });
      assert.strictEqual(b.paints, 2, '저장 중 · 실패 문구');
    },
    [['문구 없음', "else S.msg=_wdErr(r,'저장하지 못했습니다. 잠시 후 다시 해 주세요.');", 'else {}']]);

  await guard('저장: 서버가 이유를 주지 않으면 「잠시 후 다시 해 주세요」', (swap) => saveBox(swap, { response: null }),
    async (b) => { await b._ovmDueSave(); assert.strictEqual(b._ovmDue.msg, '저장하지 못했습니다. 잠시 후 다시 해 주세요.'); },
    [['옛 문구', '잠시 후 다시 해 주세요.', '다시 눌러 주세요.']]);

  await guard('저장: 오류 안내가 떠 있으면 요청을 보내지 않는다', (swap) => saveBox(swap, { response: FAIL, popupUp: true }),
    async (b) => {
      await b._ovmDueSave();
      assert.strictEqual(b.sent.length, 0);
      assert.strictEqual(b._ovmDue.busy, false);
      assert.deepStrictEqual(rows(b), { 1: { confirmedOn: '2026-01-12' } });
    },
    [['떠 있어도 보냄', "||document.getElementById('toastErr')", '']]);

  const reopen = (S2) => (b) => { b._ovmDrawer = 'due'; b._ovmDue = S2; };   // 저장 중 닫고 같은 업체 창을 다시 연다
  await guard('저장 중 다시 연 같은 업체 창: 성공하면 새로 불러온다', (swap) => saveBox(swap, { response: OK, meanwhile: reopen(state()) }),
    async (b) => { await b._ovmDueSave(); assert.deepStrictEqual(plain(b.loads), ['adv1']); },
    [['다시 안 불러옴', '_ovmDueLoad(S.advId);', ';']]);

  await guard('저장 중 다시 연 같은 업체 창: 새로 고친 것이 있으면 덮지 않는다', (swap) => saveBox(swap, { response: OK, meanwhile: reopen(dirtyState()) }),
    async (b) => {
      await b._ovmDueSave();
      assert.deepStrictEqual(plain(b.loads), []);
      assert.deepStrictEqual(rows(b), { 1: { confirmedOn: '2026-01-12' } });
    },
    [['고친 것도 덮음', '&&!_ovmDueDirty(_ovmDue)', '']]);

  await guard('닫기: 고친 것이 있으면 묻고, 취소하면 창이 그대로', drawerBox,
    (b) => { b._ovmCloseDrawer(); untouched(b); },
    [['묻지 않고 닫음', "if(!silent&&_ovmDrawer==='due'&&!_ovmDueLeave()) return;", '']]);

  await guard('다른 탭(소유 작업): 고친 것이 있으면 묻고, 취소하면 창이 그대로', drawerBox,
    (b) => { b._ovmOpenDrawer('own'); untouched(b); },
    [['묻지 않고 넘어감', "if(_ovmDrawer==='due'&&!_ovmDueLeave()) return;", '']]);

  await guard('조용한 닫기 _ovmCloseDrawer(true): 묻지 않는다', drawerBox,
    (b) => { b._ovmCloseDrawer(true); closedSilently(b); },
    [['조용한 닫기도 물음', '!silent&&_ovmDrawer', '_ovmDrawer']]);

  await guard('화면 이동(switchView): 창을 조용히 닫는다', (swap) => drawerBox(swap, ['switchView']),
    (b) => {
      for (const view of ['home', 'overview', 'workdesk']) {
        b._ovmDrawer = 'due'; b.panel.innerHTML = 'DUE'; b.panel.classList.add('on'); b.scrim.classList.add('on');
        b.switchView(view);
        closedSilently(b);
      }
    },
    [['정리하지 않음', "if(typeof _ovmCloseDrawer==='function') _ovmCloseDrawer(true);", ''], ['묻는 닫기를 부름', '_ovmCloseDrawer(true)', '_ovmCloseDrawer()']]);

  const paid = contract('다', 0);
  await guard('대시보드 미입금 안내: 남은 계약 전부에 기한 = 「위 [입금 일정]」(다 낸 계약은 안 따진다)',
    dashOf([contract('가', 100, '2027-01-15', 'ok'), contract('나', 200, '2027-01-29', 'ok'), paid]),
    (b) => assert.strictEqual(unpaidNote(b), '2건 — 위 [입금 일정] 참조'),
    [['늘 확인 필요', "dueAll?'위 [입금 일정]':'아래 [확인 필요]'", "'아래 [확인 필요]'"], ['다 낸 계약에도 기한 요구', '!(rest>0)||!!_dueView', '!!_dueView']]);

  await guard('대시보드 미입금 안내: 일부만 기한 = 「아래 [확인 필요]」',
    dashOf([contract('가', 100, '2027-01-15', 'ok'), contract('나', 200)]),
    (b) => assert.strictEqual(unpaidNote(b), '2건 — 아래 [확인 필요] 참조'),
    [['일정이 있기만 하면 일정', "dueAll?'위", "dueHtml?'위"], ['하나만 있어도 전부로 봄', 'contracts.every(', 'contracts.some(']]);

  await guard('저장: 본문에는 고친 키만 — 확정만 했으면 설정 값이 없다(staff 403 방지)', (swap) => saveBox(swap, { response: FAIL }),
    async (b) => { await b._ovmDueSave(); assert.deepStrictEqual(b.sent, [{ advertiserId: 'adv1', changes: [{ sheetId: 'SH', tabName: '작업B', confirmedOn: '2026-01-12' }] }]); },
    [['설정을 늘 보냄', 'if(S.d[k]!==S[k]) body[k]=S.d[k];', 'body[k]=S.d[k];'],
      ['안 고친 날짜도 보냄', '...S.d.rows[i]', 'confirmedOn:null,dueDate:null,...S.d.rows[i]']]);

  await guard('저장: 고친 설정만 함께 보낸다', (swap) => saveBox(swap, { response: FAIL, S: state({ d: { mode: 'staff', payFirst: 25, paySecond: 15, rows: {} } }) }),
    async (b) => { await b._ovmDueSave(); assert.deepStrictEqual(b.sent, [{ advertiserId: 'adv1', changes: [], payFirst: 25 }]); },
    [['설정을 늘 보냄', 'if(S.d[k]!==S[k]) body[k]=S.d[k];', 'body[k]=S.d[k];']]);

  console.log(`\n${process.exitCode ? '❌' : '✅'} workdeskDueDrawer: ${pass} 통과 · 옛 동작 ${caught}가지에서 실패 확인`);
})().catch(e => { console.error(e); process.exit(1); });
