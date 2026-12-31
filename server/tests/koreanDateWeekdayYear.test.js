/**
 * koreanDateWeekdayYear.test.js — 연도 없는 날짜의 해는 요일로 정한다 (결정 563).
 *
 * 사고: 작업표 구매일자(`M / D (요일)`)에는 연도가 없는데, 해를 "오늘에서 6개월 안"으로만 골라
 *   2027-01-01 부터 2026년 2~7월 날짜가 2027년으로 읽혔다(재번호·빈 줄 고르기가 뒤집힘).
 * 실행: node tests/koreanDateWeekdayYear.test.js
 * ★ 실행한 날짜에 기대지 않는다 — 앵커를 직접 넘기거나 시계를 가짜로 바꾼다.
 */
'use strict';

const assert = require('assert');
const { parseDateColumn, parseDateToken, isValidYmd, toIso } = require('../src/utils/koreanDate');

let failed = 0, n = 0;
async function t(name, fn) {
  n++;
  try { await fn(); console.log('  ✓ ' + name); }
  catch (e) { failed++; console.log('  ✗ ' + name + '\n      ' + String(e && e.message || e).split('\n').slice(0, 12).join('\n      ')); }
}

const DOW = ['일', '월', '화', '수', '목', '금', '토'];
const dowOf = (y, m, d) => new Date(Date.UTC(y, m - 1, d)).getUTCDay();
const label = iso => { const [y, m, d] = iso.split('-').map(Number); return `${m} / ${d} (${DOW[dowOf(y, m, d)]})`; };
const addDays = (iso, k) => new Date(Date.parse(iso + 'T00:00:00Z') + k * 86400000).toISOString().slice(0, 10);
const range = (from, to) => { const out = []; for (let d = from; d <= to; d = addDays(d, 1)) out.push(d); return out; };
const at = (y, m) => ({ fallbackAnchor: { y, m } });
const one = (raw, y, m) => parseDateColumn([raw], at(y, m))[0];
const nextMonth = ({ y, m }) => (m === 12 ? { y: y + 1, m: 1 } : { y, m: m + 1 });
function monthsFrom(y, m, y2, m2) {
  const out = [];
  for (let c = { y, m }; c.y * 12 + c.m <= y2 * 12 + m2; c = nextMonth(c)) out.push(c);
  return out;
}

/* 서비스가 읽는 시계(Date.now · new Date())를 KST 한낮으로 고정한다. */
const RealDate = Date;
async function withClock(kstDay, fn) {
  const now = RealDate.parse(kstDay + 'T12:00:00+09:00');
  global.Date = class extends RealDate {
    constructor(...a) { if (a.length === 0) super(now); else super(...a); }
    static now() { return now; }
  };
  try { return await fn(); } finally { global.Date = RealDate; }
}

(async () => {
  console.log('[1] 규칙');
  await t('요일이 맞는 해를 고른다 — 2027-01 에 읽는 7 / 22 (수) = 2026', () => {
    assert.strictEqual(one('7 / 22 (수)', 2027, 1), '2026-07-22');
  });
  await t('앵커가 없으면 요일이 있어도 null', () => {
    assert.deepStrictEqual(parseDateColumn(['7 / 22 (수)', '12/30']), [null, null]);
  });
  await t('찾는 범위 아래쪽 = 앵커 3년 전까지', () => {
    assert.strictEqual(one('7 / 22 (화)', 2027, 1), '2025-07-22');
    assert.strictEqual(one('7 / 22 (월)', 2027, 1), '2024-07-22');
    assert.strictEqual(one('7 / 22 (토)', 2027, 1), '2027-07-22', '2023년은 범위 밖 → 종전 추론');
  });
  await t('찾는 범위 위쪽 = 앵커 다음 해이되 11개월 뒤까지', () => {
    assert.strictEqual(one('2 / 1 (월)', 2026, 5), '2027-02-01', '9개월 뒤(종전 추론은 2026)');
    assert.strictEqual(one('12 / 15 (수)', 2027, 1), '2027-12-15', '11개월 뒤');
    assert.strictEqual(one('1 / 5 (수)', 2027, 1), '2027-01-05', '2028-01-05(수)는 12개월 뒤라 제외 → 종전 추론');
  });
  await t('2/29 — 실제로 있는 해만, 요일이 안 맞으면 null', () => {
    assert.strictEqual(one('2 / 29 (목)', 2027, 1), '2024-02-29');
    assert.strictEqual(one('2 / 29 (화)', 2027, 3), '2028-02-29');
    assert.strictEqual(one('2 / 29 (금)', 2027, 1), null);
  });
  await t('요일이 없으면 종전 6개월 추론 그대로', () => {
    assert.strictEqual(one('7/22', 2027, 1), '2027-07-22');
    assert.strictEqual(one('12/30', 2027, 1), '2026-12-30');
  });
  await t('괄호 안이 요일이 아니면 종전 추론', () => {
    assert.strictEqual(one('7 / 22 (마감)', 2027, 1), '2027-07-22');
    assert.strictEqual(one('7 / 22 (수요일)', 2027, 1), '2027-07-22');
  });
  await t('화면·시트의 실제 표기', () => {
    assert.strictEqual(one('8/19 (수)', 2027, 1), '2026-08-19');
    assert.strictEqual(one('7 / 23 (목)', 2027, 2), '2026-07-23');
    assert.strictEqual(one('7 / 23 ( 목 )', 2027, 2), '2026-07-23');
    assert.strictEqual(one('26.7.28(화)', 2027, 2), '2026-07-28');
  });
  await t('연도가 적힌 칸·일련번호는 그대로(요일이 틀려도 고치지 않는다)', () => {
    assert.deepStrictEqual(parseDateColumn(['26.7.28(금)', '2027-07-22 (월)', '46226'], at(2030, 1)),
      ['2026-07-28', '2027-07-22', '2026-07-23']);
    assert.deepStrictEqual(parseDateToken('7 / 23 (목)'), { y: null, m: 7, d: 23 }, '토큰 모양 불변(tabActivity 의존)');
  });
  await t('연도가 적힌 칸과 섞인 열 — 앵커는 가장 가까운 연도 칸', () => {
    assert.deepStrictEqual(parseDateColumn(['26.7.28(화)', '7 / 29 (수)', '12 / 30 (수)', '27.1.2', '1 / 4 (월)']),
      ['2026-07-28', '2026-07-29', '2026-12-30', '2027-01-02', '2027-01-04']);
  });

  console.log('[2] 요일의 해와 6개월 추론이 갈릴 때 — 같은 달의 「서로 다른 날」 수로 정한다');
  const july = ['2026-07-21', '2026-07-22', '2026-07-24'];
  await t('잘못 적은 요일 + 맞는 2026년 7월 3줄 — 2027년 1·3·7월에 읽어도 2026', () => {
    for (const m of [1, 3, 7]) {
      assert.deepStrictEqual(parseDateColumn([label(july[0]), label(july[1]), '7 / 23 (수)', label(july[2])], at(2027, m)),
        ['2026-07-21', '2026-07-22', '2026-07-23', '2026-07-24'], `2027-${m}`);
    }
  });
  await t('같은 오타가 한 날의 5줄에 반복돼도 2026(같은 날은 한 번만 센다)', () => {
    const col = [...july.map(label), ...Array(5).fill('7 / 23 (수)')];
    for (const m of [1, 3, 7]) {
      assert.deepStrictEqual(parseDateColumn(col, at(2027, m)), [...july, ...Array(5).fill('2026-07-23')], `2027-${m}`);
    }
  });
  await t('맞는 칸이 1개뿐이어도 6개월 추론이 맞으면 잘못 적은 칸은 추론 해', () => {
    assert.deepStrictEqual(parseDateColumn(['8/19 (수)', '8/25 (월)'], at(2027, 1)), ['2026-08-19', '2026-08-25']);
  });
  await t('하루짜리 작업(같은 표기 100줄)은 요일의 해', () => {
    const col = Array(100).fill(label('2026-07-22'));
    for (const a of monthsFrom(2026, 7, 2028, 12)) {
      assert.deepStrictEqual(parseDateColumn(col, { fallbackAnchor: a }), Array(100).fill('2026-07-22'), `${a.y}-${a.m}`);
    }
  });
  const aug2026 = range('2026-08-01', '2026-08-09');
  const aug2027 = ['2027-08-02', '2027-08-03'];
  await t('8월이 두 해(2026년 9일 + 2027년 2일) — 2026-12 ~ 2028-07 어느 달에 읽어도 각자의 해', () => {
    const want = [...aug2026, ...aug2027];
    for (const a of monthsFrom(2026, 12, 2028, 7)) {
      assert.deepStrictEqual(parseDateColumn(want.map(label), { fallbackAnchor: a }), want, `${a.y}-${a.m}`);
    }
  });
  await t('추론 해에 그 달 날이 하나라도 있으면, 다른 해의 날이 더 많아도 추론 해', () => {
    const col = [...july.map(label), label('2027-07-01'), '7 / 23 (수)'];
    assert.strictEqual(parseDateColumn(col, at(2027, 1))[4], '2027-07-23');
  });
  await t('추론 해에 날이 없으면 2일 이상인 해 중 가장 많은 해, 같으면 뒤의 해', () => {
    const tie = ['2024-07-01', '2024-07-02', '2026-07-21', '2026-07-22'].map(label);
    assert.strictEqual(parseDateColumn([...tie, '7 / 23 (수)'], at(2027, 1))[4], '2026-07-23');
    assert.strictEqual(parseDateColumn([...tie, label('2024-07-03'), '7 / 23 (수)'], at(2027, 1))[5], '2024-07-23');
  });
  await t('어느 해도 2일이 안 되고 추론 해에도 날이 없으면 요일의 해', () => {
    assert.deepStrictEqual(parseDateColumn(['7 / 22 (수)', '7 / 23 (수)'], at(2027, 1)), ['2026-07-22', '2025-07-23']);
    assert.strictEqual(one('7 / 23 (수)', 2026, 8), '2025-07-23', '혼자 있는 잘못 적은 요일도 그 요일의 해');
  });
  await t('고른 해에 없는 날(2/29)이면 요일의 해', () => {
    const col = ['2 / 29 (목)', label('2027-02-01'), label('2027-02-02')];
    assert.strictEqual(parseDateColumn(col, at(2027, 1))[0], '2024-02-29');
  });
  await t('다른 달의 날은 세지 않는다', () => {
    const col = ['7 / 22 (수)', label('2027-08-02'), label('2027-08-03')];
    assert.strictEqual(parseDateColumn(col, at(2027, 1))[0], '2026-07-22');
  });
  await t('알려진 한계 — 그 해의 그 달 날이 하나뿐인 칸은, 추론 해에 날이 있으면 요일이 맞아도 추론 해', () => {
    const col = [label('2026-08-03'), label('2027-08-03')];
    assert.deepStrictEqual(parseDateColumn(col, at(2027, 1)), ['2026-08-03', '2026-08-03'], '하나뿐인 앞날이 지난해로');
    assert.deepStrictEqual(parseDateColumn(col, at(2027, 3)), ['2027-08-03', '2027-08-03'], '하나뿐인 지난 날이 올해로');
  });
  await t('알려진 한계 — 같은 잘못된 해를 가리키는 오타가 서로 다른 두 날에 있으면 믿는다', () => {
    const col = [...july.map(label), '7 / 23 (수)', '7 / 30 (수)'];
    assert.deepStrictEqual(parseDateColumn(col, at(2027, 1)).slice(3), ['2025-07-23', '2025-07-30']);
  });
  await t('알려진 한계 — 맞는 칸이 1개뿐이고 추론도 틀리면 잘못 적은 칸은 요일의 해', () => {
    assert.deepStrictEqual(parseDateColumn(['8/19 (수)', '8/25 (월)'], at(2027, 3)), ['2026-08-19', '2025-08-25']);
  });

  console.log('[3] 요일은 찾는 범위 안에서 겹치지 않는다(모든 월·일)');
  const ANCHORS = [[2026, 1], [2026, 12], [2027, 1], [2027, 2], [2027, 12], [2028, 2], [2028, 3], [2029, 6]];
  await t('앵커 8종 × 366일 — 같은 요일인 해가 둘 이상 없고, 범위 안의 날은 그대로 읽힌다', () => {
    for (const [ay, am] of ANCHORS) {
      for (let m = 1; m <= 12; m++) {
        for (let d = 1; d <= 31; d++) {
          if (!isValidYmd(2000, m, d)) continue;
          const years = [];
          for (let y = ay + 1; y >= ay - 3; y--) {
            if (isValidYmd(y, m, d) && (y - ay) * 12 + (m - am) <= 11) years.push(y);
          }
          assert.strictEqual(new Set(years.map(y => dowOf(y, m, d))).size, years.length, `겹침 ${m}/${d} @${ay}-${am}`);
          for (const y of years) {
            const iso = toIso(y, m, d);
            assert.strictEqual(one(label(iso), ay, am), iso, `${label(iso)} @${ay}-${am}`);
          }
        }
      }
    }
  });

  console.log('[4] 실제 작업 모양');
  await t('300줄(2026-12-31 ~ 2027-02-28) — 2026-12-31 부터 2027-03-31 까지 매일 읽어도 같다', () => {
    const days = range('2026-12-31', '2027-02-28');
    const want = days.flatMap(d => Array(5).fill(d));
    assert.strictEqual(want.length, 300);
    const col = want.map(label);
    for (const day of range('2026-12-31', '2027-03-31')) {
      const [y, m] = day.split('-').map(Number);
      assert.deepStrictEqual(parseDateColumn(col, at(y, m)), want, day);
    }
  });
  await t('2026년 7·8월 작업 — 2028-12 까지 어느 달에 읽어도 2026', () => {
    const want = [...range('2026-07-01', '2026-07-31'), ...range('2026-08-01', '2026-08-09')];
    const col = want.map(label);
    for (const a of monthsFrom(2026, 7, 2028, 12)) {
      assert.deepStrictEqual(parseDateColumn(col, { fallbackAnchor: a }), want, `${a.y}-${a.m}`);
    }
  });

  console.log('[5] 재번호 — 2026년 7·8월 줄을 2027년에 다시 세어도 번호가 그대로');
  const R = require('../src/services/rowNumbering.service');
  const numbered = [
    // [구매일자, 채워짐, 번호] — 2026년 말 기준의 맞는 번호: 채워진 줄(날짜 순) → 지난 빈 줄(날짜 순)
    ['2026-07-22', true, 1], ['2026-07-23', true, 2], ['2026-08-03', true, 3], ['2026-08-04', true, 4],
    ['2026-07-24', false, 5], ['2026-08-05', false, 6],
  ].map(([iso, filled, no], i) => ({
    id: `00000000-0000-0000-0000-00000000000${i + 1}`, seq: i + 2, filled,
    submitted_at: filled ? `${iso}T01:00:00Z` : null,
    row_json: { '번호': String(no), '구매일자': label(iso), '수취인': filled ? '가' : '' },
  }));
  R.__setPoolForTest({ query: async sql => (/FROM tab_configs/i.test(sql) ? { rows: [{ sheetless: true }] }
    : /FROM campaign_participants p/i.test(sql) ? { rows: numbered } : { rows: [] }) });
  for (const day of ['2027-01-01', '2027-02-15', '2027-06-15']) {
    await t(`${day} — 바뀌는 번호 0`, () => withClock(day, async () => {
      const r = await R.renumberTab({ sheetId: 's', tabName: 't', dryRun: true });
      assert.strictEqual(r.ok, true);
      assert.deepStrictEqual(r.sample, []);
      assert.strictEqual(r.changed, 0);
    }));
  }

  console.log('[6] 빈 줄 고르기');
  const O = require('../src/services/sheetlessOrder.service');
  await t('2027-01 의 지난 7월 빈 줄은 앞날이 아니라 지난 줄', () => withClock('2027-01-01', async () => {
    const cands = [
      { id: 'jan', seq: 1, option_text: '', row_json: { '구매일자': label('2027-01-05') } },
      { id: 'jul', seq: 2, option_text: '', row_json: { '구매일자': label('2026-07-22') } },
    ];
    const client = { query: async (sql, params = []) => {
      const q = String(sql);
      if (/WHERE cp\.id = \$1/.test(q)) return { rows: cands.filter(x => x.id === params[0]) };
      if (/ORDER BY cp\.seq LIMIT/.test(q)) return { rows: cands };
      return { rows: [] };
    } };
    const r = await O.__pickOpenSlotForTest(client, {
      sheetId: 'S', tabName: 'T', workboardId: null, scheduledOptionKey: '',
      orderSubmissionId: '00000000-0000-0000-0000-000000000001', headers: ['번호', '구매일자'], where: 'WHERE 1=1',
    });
    assert.strictEqual(r.rows[0] && r.rows[0].id, 'jul');
  }));

  console.log('[7] 빈 줄 날짜 맞추기 — 적은 날짜를 다시 읽으면 같은 날');
  const D = require('../src/services/sheetlessDailyPlan.service');
  /* 메모리 작업표 — 실제 함수가 쓴 값이 다음 실행에 그대로 읽힌다. */
  function makeSheet(rows) {
    const table = rows.map((r, i) => ({
      id: `r${i}`, seq: i + 1, reviewer_name: r.filled ? '가' : '', recipient_name: '', phone8: '',
      order_submission_id: null, option_text: '', row_json: { '구매일자': r.raw },
    }));
    const client = { query: async (sql, params = []) => {
      const q = String(sql);
      if (/^\s*UPDATE campaign_participants/.test(q)) {
        for (let i = 0; i + 1 < params.length - 2; i += 2) table.find(x => x.id === params[i]).row_json['구매일자'] = params[i + 1];
        return { rows: [] };
      }
      if (/FROM campaign_participants\s+WHERE sheet_id=\$1/.test(q)) return { rows: table };
      return { rows: [] };
    } };
    const col = () => table.map(x => x.row_json['구매일자']);
    const run = async (days, today) => {
      const out = await D.relayWorktableToProjection({ client, sheetId: 's', tabName: 't', days, today });
      return { out, col: col() };
    };
    return { run, col };
  }
  const relay = (rows, days, today) => makeSheet(rows).run(days, today);
  const pastDates = [...range('2026-07-01', '2026-07-31'), ...range('2026-08-01', '2026-08-09')];
  const past2026 = pastDates.map(d => ({ raw: label(d), filled: true }));
  const empties = k => Array.from({ length: k }, () => ({ raw: '', filled: false }));
  const readBack = (col, today, last, want) => {
    const [y, m] = today.split('-').map(Number);
    const [ly, lm] = last.split('-').map(Number);
    const after = nextMonth({ y: ly, m: lm });   // 그 날짜가 지난 다음 달까지
    for (const a of monthsFrom(y, m, after.y, after.m)) {
      assert.deepStrictEqual(parseDateColumn(col, { fallbackAnchor: a }), want, `읽는 달 ${a.y}-${a.m}`);
    }
  };
  await t('7~11개월 뒤 날짜도 적고, 지날 때까지 매달 읽어도 같다(2026년 줄도 그대로)', async () => {
    const future = ['2027-09-01', '2027-10-05', '2027-11-30', '2027-12-01'];
    const { out, col } = await relay([...past2026, ...empties(future.length)],
      future.map(date => ({ date, quota: 1 })), '2027-01-01');
    assert.strictEqual(out.beyond, 0);
    assert.strictEqual(out.shortage, 0);
    readBack(col, '2027-01-01', '2027-12-01', [...pastDates, ...future]);
  });
  await t('12개월 이상 뒤는 적지 않고 beyond 로 센다', async () => {
    const { out, col } = await relay(empties(2), [{ date: '2028-01-05', quota: 2 }], '2027-01-01');
    assert.strictEqual(out.beyond, 2);
    assert.deepStrictEqual(col, ['', '']);
  });
  await t('모든 쓰는 달 × 11개월 앞까지의 모든 날 — 지날 때까지 매달 읽어도 같다(같은 달의 다른 해 줄이 없을 때)', () => {
    for (const w of monthsFrom(2027, 1, 2028, 12)) {
      const end = new Date(Date.UTC(w.y, w.m - 1 + 12, 0)).toISOString().slice(0, 10);
      for (const date of range(toIso(w.y, w.m, 1), end)) {
        const [ty, tm] = date.split('-').map(Number);
        for (const a of monthsFrom(w.y, w.m, ty + (tm === 12 ? 1 : 0), (tm % 12) + 1)) {
          const got = one(label(date), a.y, a.m);
          if (got !== date) assert.fail(`${date} 를 ${w.y}-${w.m} 에 적고 ${a.y}-${a.m} 에 읽으니 ${got}`);
        }
      }
    }
  });
  const augRows = aug2026.map(d => ({ raw: label(d), filled: true }));
  const days2027 = aug2027.map(date => ({ date, quota: 1 }));
  await t('8월 9일(2026)이 있는 표에 2027년 8월 2일을 적고 — 지날 때까지 매달 같고, 다시 돌려도 옮기지 않는다', async () => {
    const sheet = makeSheet([...augRows, ...empties(2)]);
    const first = await sheet.run(days2027, '2027-01-01');
    assert.strictEqual(first.out.beyond, 0);
    assert.strictEqual(first.out.moved, 2);
    for (const a of monthsFrom(2027, 1, 2028, 7)) {
      assert.deepStrictEqual(parseDateColumn(first.col, { fallbackAnchor: a }), [...aug2026, ...aug2027], `읽는 달 ${a.y}-${a.m}`);
    }
    for (const a of monthsFrom(2027, 1, 2027, 7)) {
      const { out } = await sheet.run(days2027, toIso(a.y, a.m, 1));
      assert.deepStrictEqual([out.moved, out.cleared, out.shortage, out.beyond], [0, 0, 0, 0], `${a.y}-${a.m}`);
    }
  });
  /* 남은 한계 — 같은 달이 다른 해에 속한 열의 「하루뿐인 먼 날」(추론 해와 다른 7~11개월 뒤). */
  const oneFarDay = [{ date: '2027-08-03', quota: 1 }];
  const far = label('2027-08-03');
  await t('알려진 한계 — 하루뿐인 먼 날은 적히지만 지난해로 읽힌다 · 남는 빈 줄이 없으면 다시 옮기지 않는다', async () => {
    const sheet = makeSheet([...augRows, ...empties(2)]);
    const quota2 = [{ date: '2027-08-03', quota: 2 }];
    const first = await sheet.run(quota2, '2027-01-01');
    assert.strictEqual(first.out.beyond, 0, '한 칸 판정은 통과해 적힌다');
    assert.deepStrictEqual(first.col.slice(-2), [far, far]);
    assert.deepStrictEqual(parseDateColumn(first.col, at(2027, 1)).slice(-2), ['2026-08-03', '2026-08-03']);
    for (let k = 0; k < 3; k++) {
      const { out, col } = await sheet.run(quota2, '2027-01-01');
      assert.deepStrictEqual([out.moved, out.cleared], [0, 0]);
      assert.deepStrictEqual(col.slice(-2), [far, far]);
    }
  });
  await t('알려진 한계 — 남는 빈 줄이 있으면 실행할 때마다 두 줄 사이를 오가고, 6개월 안으로 들어오면 멈춘다', async () => {
    const sheet = makeSheet([...augRows, ...empties(2)]);
    const seen = [];
    for (let k = 0; k < 4; k++) {
      const { out, col } = await sheet.run(oneFarDay, '2027-01-01');
      seen.push({ tail: col.slice(-2), moved: out.moved, cleared: out.cleared });
    }
    assert.deepStrictEqual(seen, [
      { tail: [far, ''], moved: 1, cleared: 0 },
      { tail: ['', far], moved: 1, cleared: 1 },
      { tail: [far, ''], moved: 1, cleared: 1 },
      { tail: ['', far], moved: 1, cleared: 1 },
    ]);
    const settled = await sheet.run(oneFarDay, '2027-02-01');
    assert.deepStrictEqual([settled.out.moved, settled.out.cleared], [0, 0], '2027-02 부터는 요일의 해 = 추론 해');
    assert.deepStrictEqual(settled.col.slice(-2), ['', far]);
  });
  await t('알려진 한계 — 연도가 적힌 칸에서 12개월 넘게 뒤인 날은 그 칸 기준으로 읽힌다', async () => {
    const { col } = await relay([{ raw: '26.7.28(화)', filled: true }, ...empties(1)], [{ date: '2027-08-03', quota: 1 }], '2027-01-01');
    assert.strictEqual(col[1], label('2027-08-03'));
    assert.strictEqual(parseDateColumn(col, at(2027, 1))[1], '2026-08-03');
  });

  console.log(`\n${n - failed}/${n} 통과`);
  if (failed) process.exit(1);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
