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

const dateBox = (swap) => load(['_ovmDueDate', '_ovmDueToday', '_ovmDueRow', '_ovmDueVals', '_ovmDueWhen', '_ovmDueDay', '_ovmDueBtns'],
  { _ovmDue: state(), _ovmDueFoot: () => {}, _ovmDueRepaint: () => {}, document: { querySelector: () => null } }, swap);
const type = (box, i, key, value) => box._ovmDueDate(i, key, { value });
const rows = (box) => plain(box._ovmDue.d.rows);

/* 저장 — api 응답이 오기 전에 meanwhile(box) 로 창 닫기·업체 바꾸기를 흉내 낸다 */
function saveBox(swap, { S = dirtyState(), response = null, meanwhile = null } = {}) {
  const box = load(['_ovmDueDirty', '_ovmDueTake', '_ovmDueSave'], {
    _ovmDue: S, _ovmDrawer: 'due', STATE: { advCur: { id: 'adv1', name: '가짜업체' } },
    sent: [], errToasts: [], toasts: [], paints: 0,
    api: async (url, opt) => { box.sent.push(JSON.parse(opt.body)); if (meanwhile) meanwhile(box); return response; },
    confirm: () => true, toast: (m) => box.toasts.push(m), toastErr: (m) => box.errToasts.push(m),
    _wdErr: (r, fallback) => (r && r.error) || fallback,
    _ovmDueRepaint: () => { box.paints++; }, _ovmDueLoad: () => {}, _homeSetlInvalidate: () => {},
  }, swap);
  return box;
}
const FAIL = { ok: false, error: '저장 실패' };
const closeDrawer = (box) => { box._ovmDrawer = null; };
const TOAST_IF_FAIL = 'if(!(r&&r.ok)) toastErr(';

(async () => {
  console.log('workdeskDueDrawer');

  await guard('목록 머리글: 기한이 하나도 없으면 「입금일」', listOf,
    (b) => assert.ok(b._awListHtml([contract('가', 100), contract('나', 0, '2027-01-15', 'soon')]).includes(head('입금일'))),
    [['항상 새 머리글', "${hasDue?'입금일·기한':'입금일'}", '입금일·기한']]);

  await guard('목록 머리글: 하나라도 있으면 「입금일·기한」(보이는 줄 수를 줄여도)', listOf,
    (b) => assert.ok(b._awListHtml([contract('가', 100), contract('나', 100, '2027-01-15', 'ok')], 1).includes(head('입금일·기한'))),
    [['종전 머리글', "${hasDue?'입금일·기한':'입금일'}", '입금일'], ['전부 있어야 바뀜', 'items.some(', 'items.every(']]);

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

  const GUARD_LINE = String.raw`if(!/^20\d\d-/.test(v)||(k==='confirmedOn'&&v>_ovmDueToday())) return;`;
  await guard('날짜 칸: 빈 값은 무시(확정 취소·지우기는 버튼으로만)', dateBox,
    (b) => { type(b, 0, 'confirmedOn', ''); type(b, 0, 'dueDate', ''); assert.deepStrictEqual(rows(b), {}); },
    [['바뀌는 대로 반영', GUARD_LINE, '']]);

  await guard('날짜 칸: 연도를 덜 친 값은 무시', dateBox,
    (b) => { type(b, 0, 'confirmedOn', '0002-01-12'); type(b, 1, 'dueDate', '0202-03-02'); assert.deepStrictEqual(rows(b), {}); },
    [['빈 값만 거름', String.raw`!/^20\d\d-/.test(v)`, '!v']]);

  await guard('날짜 칸: 내일 이후 확정일은 무시', dateBox,
    (b) => { type(b, 1, 'confirmedOn', tomorrow()); assert.deepStrictEqual(rows(b), {}); },
    [['미래도 받음', "||(k==='confirmedOn'&&v>_ovmDueToday())", '']]);

  await guard('날짜 칸: 올바른 값은 반영(오늘 확정일 · 앞날 입금일)', dateBox,
    (b) => { type(b, 1, 'confirmedOn', today()); type(b, 0, 'dueDate', '2099-03-02'); assert.deepStrictEqual(rows(b), { 0: { dueDate: '2099-03-02' }, 1: { confirmedOn: today() } }); },
    [['반영하지 않음', '_ovmDueRow(i,k,v,true);', ''], ['앞날 입금일까지 막음', "(k==='confirmedOn'&&v>_ovmDueToday())", 'v>_ovmDueToday()']]);

  for (const [label, meanwhile] of [['창을 닫은 뒤', closeDrawer], ['다른 업체 창을 연 뒤', (b) => { b._ovmDue = state({ advId: 'adv2' }); }]]) {
    await guard(`저장: ${label} 실패하면 알림이 뜬다`, (swap) => saveBox(swap, { response: FAIL, meanwhile }),
      async (b) => { await b._ovmDueSave(); assert.strictEqual(b.errToasts.length, 1); assert.ok(b.errToasts[0].includes('가짜업체')); },
      [['알림 없음', TOAST_IF_FAIL, 'if(false) toastErr(']]);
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
    [['문구 없음', "else S.msg=_wdErr(r,'저장하지 못했습니다. 다시 눌러 주세요.');", 'else {}']]);

  await guard('저장: 본문에는 고친 키만 — 확정만 했으면 설정 값이 없다(staff 403 방지)', (swap) => saveBox(swap, { response: FAIL }),
    async (b) => { await b._ovmDueSave(); assert.deepStrictEqual(b.sent, [{ advertiserId: 'adv1', changes: [{ sheetId: 'SH', tabName: '작업B', confirmedOn: '2026-01-12' }] }]); },
    [['설정을 늘 보냄', 'if(S.d[k]!==S[k]) body[k]=S.d[k];', 'body[k]=S.d[k];'],
      ['안 고친 날짜도 보냄', '...S.d.rows[i]', 'confirmedOn:null,dueDate:null,...S.d.rows[i]']]);

  await guard('저장: 고친 설정만 함께 보낸다', (swap) => saveBox(swap, { response: FAIL, S: state({ d: { mode: 'staff', payFirst: 25, paySecond: 15, rows: {} } }) }),
    async (b) => { await b._ovmDueSave(); assert.deepStrictEqual(b.sent, [{ advertiserId: 'adv1', changes: [], payFirst: 25 }]); },
    [['설정을 늘 보냄', 'if(S.d[k]!==S[k]) body[k]=S.d[k];', 'body[k]=S.d[k];']]);

  console.log(`\n${process.exitCode ? '❌' : '✅'} workdeskDueDrawer: ${pass} 통과 · 옛 동작 ${caught}가지에서 실패 확인`);
})().catch(e => { console.error(e); process.exit(1); });
