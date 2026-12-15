/**
 * paymentReviewDateFold.test.js — 입금관리 ① 구매일 옆 「리뷰작성일」 ② 「오늘 확인할 것」 접기 (사용자 확정 2026-12-15)
 *   ① 리뷰작성일 = 작업표 「리뷰제출」 칸의 날짜(서버 listPaymentTargets → item.reviewDate · 표시 전용 · 조회 실패는 빈 값)
 *      화면 표기 = 「12 / 2 (수)」(구매일과 같은 모양) · 원문에 요일이 있으면 그 글자 그대로
 *   ② 접기 = 입금관리 자리만(홈 불변) · 접힌 줄에 제목 + 열린 건수 · 처음엔 펼침 · 이 브라우저(localStorage)가 기억
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const SRC = p => path.join(__dirname, '..', 'src', p);
const workdesk = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'workdesk.html'), 'utf8');
let pass = 0, fail = 0;
async function ta(name, fn) {
  try { await fn(); console.log('  ✓ ' + name); pass++; }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + e.message); fail++; }
}
function sourceOf(name) {
  let start = workdesk.indexOf('function ' + name + '(');
  assert.ok(start >= 0, name + ' must exist');
  let depth = 0; let started = false;
  for (let i = start; i < workdesk.length; i++) {
    if (workdesk[i] === '{') { depth++; started = true; }
    else if (workdesk[i] === '}' && started && --depth === 0) return workdesk.slice(start, i + 1);
  }
  throw new Error(name + ' is incomplete');
}
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function withStubPool(handler, run) {
  const poolPath = require.resolve(SRC('db/pool'));
  const mods = ['services/payment.service', 'services/trackB.service'].map(p => require.resolve(SRC(p)));
  const calls = [];
  const stub = {
    query: async (sql, params) => { calls.push({ sql, params }); return handler(sql, params) || { rows: [], rowCount: 0 }; },
    connect: async () => ({ query: stub.query, release() {} }),
  };
  const orig = require.cache[poolPath];
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: stub };
  mods.forEach(m => delete require.cache[m]);
  try { return await run(require(mods[0]), calls); }
  finally {
    mods.forEach(m => delete require.cache[m]);
    if (orig) require.cache[poolPath] = orig; else delete require.cache[poolPath];
  }
}

const ACCT = { bankName: '국민은행', bankAccount: '123456789', accountHolder: '김리뷰' };
function handler(opts = {}) {
  return (sql) => {
    if (/FROM review_index ri/.test(sql)) return { rows: [
      { sheetId: 'S1', tabName: '작업', rowIndex: 10, reviewerName: '가', phone8: '11112222', startDate: '12 / 2 (수)', productName: '', amountCells: { '결제금액': '10,000' } },
      { sheetId: 'S1', tabName: '작업', rowIndex: 11, reviewerName: '나', phone8: '11112222', startDate: '12/2', productName: '', amountCells: { '결제금액': '10,000' } },
      { sheetId: 'S1', tabName: '작업', rowIndex: 12, reviewerName: '다', phone8: '11112222', startDate: '12 / 3 (목)', productName: '', amountCells: { '결제금액': '10,000' } },
    ] };
    if (/review_index i\b/.test(sql) && /campaign_participants p/.test(sql)) {
      if (opts.cellThrow) throw new Error('cell boom');
      return { rows: opts.cells || [] };
    }
    if (/FROM tab_configs tc/.test(sql)) return { rows: [
      { sheetId: 'S1', tabName: '작업', tabGid: '777', label: '작업', transferBank: '케이뱅크', depositName: '망고', goodsCostType: '' },
    ] };
    if (/FROM reviewers WHERE phone8/.test(sql) && !/AS "subAccounts"/.test(sql))
      return { rows: [{ reviewerId: 'r1', phone8: '11112222', name: '김리뷰', ...ACCT }] };
    return { rows: [] };
  };
}

(async function main() {
  console.log('\n§1 서버 — 리뷰작성일');

  await ta('1a 「리뷰제출」 칸 글자(M/D HH:MM · 일련번호)가 날짜로 실린다 · 못 읽는 글자(O·완료)는 null', async () => {
    const cells = [
      { sheetId: 'S1', tabName: '작업', rowIndex: 10, cell: '12/9 14:03' },
      { sheetId: 'S1', tabName: '작업', rowIndex: 11, cell: 'O' },
      { sheetId: 'S1', tabName: '작업', rowIndex: 12, cell: '46000.5' },
    ];
    await withStubPool(handler({ cells }), async (svc) => {
      const r = await svc.listPaymentTargets();
      const by = Object.fromEntries(r.items.map(i => [i.rowIndex, i]));
      assert.ok(/^\d{4}-12-09$/.test(by[10].reviewDate), 'M/D HH:MM → ' + by[10].reviewDate);
      assert.strictEqual(by[11].reviewDate, null, '날짜가 아닌 표시는 null(억지로 만들지 않는다)');
      assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(by[12].reviewDate), '일련번호도 날짜로 읽는다');
      assert.ok(/^\d{4}-12-02$/.test(by[10].purchaseDate), '구매일도 같은 방식으로 날짜가 실린다');
    });
  });

  await ta('1b ★ fail-soft — 칸 조회가 터져도 입금 목록·금액·구매일은 그대로, 리뷰작성일만 비어 있다', async () => {
    await withStubPool(handler({ cellThrow: true }), async (svc) => {
      const r = await svc.listPaymentTargets();
      assert.strictEqual(r.items.length, 3);
      assert.ok(r.items.every(i => i.reviewDate === null));
      assert.ok(r.items.every(i => i.amount === 10000), '금액 불변');
    });
  });

  await ta('1c 후보 SQL 은 그대로 — 새 조회는 별도 질문 1개(표시 전용 · 쓰기 0)', async () => {
    await withStubPool(handler({ cells: [] }), async (svc, calls) => {
      await svc.listPaymentTargets();
      const q = calls.filter(c => /review_index i\b/.test(c.sql) && /campaign_participants p/.test(c.sql));
      assert.strictEqual(q.length, 1);
      assert.ok(!/\b(INSERT|UPDATE|DELETE)\b/i.test(q[0].sql), '읽기만');
    });
  });

  console.log('\n§2 화면 — 날짜 표기');
  const ctx = { esc };
  vm.createContext(ctx);
  vm.runInContext(sourceOf('_pmKDate'), ctx);

  await ta('2a ISO → 「12 / 2 (수)」 · 요일은 날짜에서 계산', () => {
    assert.strictEqual(ctx._pmKDate('2026-12-02', ''), '12 / 2 (수)');
    assert.strictEqual(ctx._pmKDate('2026-12-09', ''), '12 / 9 (수)');
    assert.strictEqual(ctx._pmKDate('2026-12-11', ''), '12 / 11 (금)');
  });
  await ta('2b 구매일 원문에 요일이 있으면 그 글자 그대로(종전 화면 불변) · 없으면 날짜로 채운다', () => {
    assert.strictEqual(ctx._pmKDate('2026-12-02', '12 / 2 (수)'), '12 / 2 (수)');
    assert.strictEqual(ctx._pmKDate('2026-12-02', '12/2(수)'), '12/2(수)');
    assert.strictEqual(ctx._pmKDate('2026-12-02', '12/2'), '12 / 2 (수)');
  });
  await ta('2c 날짜를 못 읽으면 원문 · 원문도 없으면 「-」(날짜를 지어내지 않는다)', () => {
    assert.strictEqual(ctx._pmKDate(null, '메모'), '메모');
    assert.strictEqual(ctx._pmKDate(null, ''), '-');
    assert.strictEqual(ctx._pmKDate('이상한값', ''), '-');
  });
  await ta('2d 표 머리글 순서 = 구매일 → 리뷰작성일 → 은행/계좌 · 칸 수 12(그룹 머리줄 12·보조줄 1+11)', () => {
    assert.match(workdesk, /<th>구매일<\/th><th>리뷰작성일<\/th><th>은행\/계좌<\/th>/);
    assert.match(workdesk, /class="pmgrp" data-pgh="\$\{i\}"><td colspan="12">/);
    assert.match(workdesk, /<td><\/td><td colspan="11">\$\{mmHtml\}<\/td>/);
    assert.match(workdesk, /_pmKDate\(it\.purchaseDate, it\.startDate\)[\s\S]{0,120}_pmKDate\(it\.reviewDate, ''\)/);
  });

  console.log('\n§3 화면 — 오늘 확인할 것 접기');
  const TCK_FNS = ['_tckPayFolded', '_tckFoldToggle', '_tckHtml', '_tckVisible', '_tckCardHtml', '_tckRowHtml', '_tckCompact', '_tckTitle', '_tckSub', '_tckNum', '_tckWhen', '_tckPaint', '_tckSheetRender', '_tckSheetClose'];
  const tckSrc = TCK_FNS.map(sourceOf).join('\n');
  function makeCtx(store) {
    const c = { STATE: {}, esc, document: { getElementById: () => null }, toast() {}, location: { pathname: '/workdesk' },
      localStorage: store ? { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } } : undefined };
    vm.createContext(c);
    vm.runInContext('var _TCK_MQ=null;\nconst TCK_CHOICES=[["direct","직접"],["unknown","모르겠음"]];\n' + tckSrc, c);
    c.STATE.tckItems = [
      { id: 1, status: 'open', manager: '만두', facts: { cluster: { date: '10/27', time: '12:41', rowCount: 3, total: 100 }, batch: { id: 'x', seq: 84 }, short: [{ amount: 1, failures: 1 }], shortUnknown: [], outside: [] }, lines: [{ key: 'short', text: '3명 빠짐' }], answers: {} },
      { id: 2, status: 'open', manager: '망고', facts: { cluster: { date: '10/27', time: '13:41', rowCount: 3, total: 100 }, batch: { id: 'y', seq: 85 }, short: [{ amount: 1, failures: 1 }], shortUnknown: [], outside: [] }, lines: [{ key: 'short', text: '2명 빠짐' }], answers: {} },
    ];
    return c;
  }

  await ta('3a 처음엔 펼침(기억 없음) · 입금관리 머리줄에 접기 단추 · 홈에는 단추 없음', () => {
    const c = makeCtx({});
    const pay = c._tckHtml('payment');
    assert.match(pay, /class="pmfold" title="접기\/펼치기" onclick="_tckFoldToggle\(\)">▾<\/button>/);
    assert.match(pay, /뺀 사람 고르기/, '펼친 상태는 종전 그대로 카드가 보인다');
    assert.doesNotMatch(c._tckHtml('home'), /_tckFoldToggle/, '홈은 접지 않는다');
  });

  await ta('3b 접으면 제목 + 열린 건수만 · 카드·담당자 단추는 사라진다 · 담당자 필터와 상관없이 전체 건수', () => {
    const c = makeCtx({});
    c.STATE.tckMgr = '만두';
    c.STATE.tckPayFold = true;
    const pay = c._tckHtml('payment');
    assert.match(pay, />▸<\/button><span class="tck-t">오늘 확인할 것<\/span><span class="tck-n">2<\/span>/);
    assert.doesNotMatch(pay, /뺀 사람 고르기|tck-card|tck-mgr/);
  });

  await ta('3c 접힌 상태에서 할 일이 없으면 「확인할 것 없음」 · 목록을 못 받았으면 「불러오지 못함」(0으로 꾸미지 않는다)', () => {
    const c = makeCtx({});
    c.STATE.tckPayFold = true;
    c.STATE.tckItems = [];
    assert.match(c._tckHtml('payment'), /확인할 것 없음/);
    c.STATE.tckItems = null;
    assert.match(c._tckHtml('payment'), /불러오지 못함/);
  });

  await ta('3d 단추를 누르면 뒤집히고 이 브라우저에 기억된다 · 새 화면(상태 초기화)에서도 접힌 채로 연다', () => {
    const store = {};
    const c = makeCtx(store);
    c._tckFoldToggle();
    assert.strictEqual(store.wd_tck_pay_fold_v1, '1');
    assert.match(c._tckHtml('payment'), /▸<\/button>/);
    const c2 = makeCtx(store);   // 새로고침 = 새 STATE
    assert.match(c2._tckHtml('payment'), /▸<\/button>/);
    c2._tckFoldToggle();
    assert.strictEqual(store.wd_tck_pay_fold_v1, '0');
    assert.match(c2._tckHtml('payment'), /▾<\/button>/);
  });

  await ta('3e 저장소를 못 쓰는 브라우저(없음/차단)에서도 터지지 않고 펼친 채로 동작', () => {
    const c = makeCtx(null);
    assert.match(c._tckHtml('payment'), /▾<\/button>/);
    c._tckFoldToggle();
    assert.match(c._tckHtml('payment'), /▸<\/button>/);
  });

  await ta('3f 접기는 표시 전용 — 항목·서버 호출을 건드리지 않는다(api·fetch 없음)', () => {
    for (const n of ['_tckPayFolded', '_tckFoldToggle']) assert.ok(!/api\(|fetch\(/.test(sourceOf(n)), n);
  });

  console.log(`\n결과: ${pass} pass / ${fail} fail`);
  process.exit(fail ? 1 : 0);
})();
