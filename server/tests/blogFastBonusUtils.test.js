/**
 * blogFastBonusUtils.test.js — 블로그체험단 2단계(결정 512) → 5단계(결정 521: 「받았어요」 없음 · 구매 날짜 기준): 구간표 검증·날 세기·문구 **서버 단일 출처 + 화면 사본 전 조합 대조** + 공고 저장 서비스
 * 실행: node tests/blogFastBonusUtils.test.js
 *
 *  §1 서버 순수 함수(utils/blogFastBonus) — 검증 규칙(일수 1~30 정수·증가·금액 0~200000 정수·최대 5단계) · 저장값 읽기 · 날 세기 · 문구
 *  §2 화면 사본 대조 — 직원 화면(index-recruit.js `_rfBfbNormalize`·`_rfBfbNoticeLine`)·리뷰어 화면(js/blog-fast-bonus.js)이 서버와 **글자 그대로** 같다
 *  §3 공고 저장(blogFastBonus.service) — 미전송 = 쓰기 0(유지) · 블로그 공고만 쓴다 · 틀린 값 = 쓰기 0
 *  §4 신청 때 박제(snapshotTiers) — 구간표 없음/[] = 박제 안 함
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FRONT = path.join(__dirname, '..', '..', 'frontend');
const U = require('../src/utils/blogFastBonus');
let passed = 0;
function ok(name, cond, extra) { assert(cond, name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); passed++; console.log('  ✓ ' + name); }
const J = x => JSON.stringify(x);

(async () => {
console.log('\n§1 서버 순수 함수');
ok('최대 3차(사용자 확정 2026-12-21) · 일수 1~30 · 금액 0~200,000', U.MAX_TIERS === 3 && U.MIN_DAYS === 1 && U.MAX_DAYS === 30 && U.MAX_AMOUNT === 200000);
ok('미전송(undefined/null) = 유지', U.normalizeBlogFastBonus(undefined).provided === false && U.normalizeBlogFastBonus(null).provided === false);
ok('[] = 비움(추가금 없음)', J(U.normalizeBlogFastBonus([])) === J({ ok: true, provided: true, tiers: [] }));
ok('정상 2단계', J(U.normalizeBlogFastBonus([{ withinDays: 3, amount: 20000 }, { withinDays: 5, amount: 10000 }]).tiers) === J([{ withinDays: 3, amount: 20000 }, { withinDays: 5, amount: 10000 }]));
ok('글자 숫자("3","20000")도 정수로 받는다', U.normalizeBlogFastBonus([{ withinDays: '3', amount: '20000' }]).tiers[0].amount === 20000);
const BAD = [
  ['배열이 아님', {}, 'blog_fast_bonus_invalid'], ['글자', 'abc', 'blog_fast_bonus_invalid'], ['6단계', Array.from({ length: 6 }, (_, i) => ({ withinDays: i + 1, amount: 1 })), 'blog_fast_bonus_too_many'],
  ['일수 0', [{ withinDays: 0, amount: 1 }], 'blog_fast_bonus_days'], ['일수 31', [{ withinDays: 31, amount: 1 }], 'blog_fast_bonus_days'], ['일수 소수', [{ withinDays: 1.5, amount: 1 }], 'blog_fast_bonus_days'],
  ['일수 음수 글자', [{ withinDays: '-1', amount: 1 }], 'blog_fast_bonus_days'], ['일수 빈칸', [{ withinDays: '', amount: 1 }], 'blog_fast_bonus_days'], ['일수 1e1', [{ withinDays: '1e1', amount: 1 }], 'blog_fast_bonus_days'],
  ['금액 음수', [{ withinDays: 1, amount: -1 }], 'blog_fast_bonus_amount'], ['금액 200001', [{ withinDays: 1, amount: 200001 }], 'blog_fast_bonus_amount'], ['금액 소수', [{ withinDays: 1, amount: 10.5 }], 'blog_fast_bonus_amount'],
  ['금액 없음', [{ withinDays: 1 }], 'blog_fast_bonus_amount'], ['금액 NaN', [{ withinDays: 1, amount: NaN }], 'blog_fast_bonus_amount'],
  ['증가 아님(같음)', [{ withinDays: 3, amount: 1 }, { withinDays: 3, amount: 2 }], 'blog_fast_bonus_order'], ['증가 아님(감소)', [{ withinDays: 5, amount: 1 }, { withinDays: 3, amount: 2 }], 'blog_fast_bonus_order'],
  ['줄이 객체가 아님', [null], 'blog_fast_bonus_invalid'], ['줄이 배열', [[3, 1]], 'blog_fast_bonus_invalid'],
];
for (const [name, v, reason] of BAD) { const r = U.normalizeBlogFastBonus(v); ok(`거절: ${name} → ${reason} (400)`, r.ok === false && r.status === 400 && r.reason === reason && !!r.error, r); }
ok('경계: 일수 1·30, 금액 0·200000, 3차 모두 통과', U.normalizeBlogFastBonus([{ withinDays: 1, amount: 0 }, { withinDays: 2, amount: 200000 }, { withinDays: 30, amount: 1 }]).ok === true);
{ const r4 = U.normalizeBlogFastBonus([{ withinDays: 1, amount: 1 }, { withinDays: 2, amount: 1 }, { withinDays: 3, amount: 1 }, { withinDays: 4, amount: 1 }]); ok('★ 4차는 거절(blog_fast_bonus_too_many · 쓰기 전 400)', r4.ok === false && r4.status === 400 && r4.reason === 'blog_fast_bonus_too_many' && /최대 3차/.test(r4.error), r4); }

ok('저장값 읽기: NULL·[]·빈 글자 = none', ['none', 'none', 'none', 'none'].every((x, i) => U.readStoredTiers([null, undefined, [], ''][i]).state === x));
ok('저장값 읽기: JSON 글자도 읽는다', U.readStoredTiers('[{"withinDays":3,"amount":5}]').state === 'ok');
ok('★ 저장값 읽기: 깨진 글자·객체·규칙 위반 = invalid(0 으로 접지 않는다)', ['{x', '{"a":1}', 5, [{ withinDays: 9, amount: 1 }, { withinDays: 3, amount: 1 }]].every(v => U.readStoredTiers(v).state === 'invalid'));

ok('날 세기 기준: 같은 날 0 · 다음 날 1', U.daysBetweenYmd('2026-12-01', '2026-12-01') === 0 && U.daysBetweenYmd('2026-12-01', '2026-12-02') === 1);
ok('달·해 넘김(12/30→1/2 = 3일 · 윤년 2/28→3/1)', U.daysBetweenYmd('2026-12-30', '2027-01-02') === 3 && U.daysBetweenYmd('2028-02-28', '2028-03-01') === 2 && U.daysBetweenYmd('2027-02-28', '2027-03-01') === 1);
ok('없는 날짜(2/30)·형식 오류 = null', U.daysBetweenYmd('2026-02-30', '2026-03-01') === null && U.daysBetweenYmd('2026-1-1', '2026-01-02') === null && U.daysBetweenYmd(null, '2026-01-02') === null);
ok('kstYmd: UTC 15:00 = KST 다음 날 0시', U.kstYmd(new Date('2026-12-01T14:59:59Z')) === '2026-12-01' && U.kstYmd(new Date('2026-12-01T15:00:00Z')) === '2026-12-02');
ok('kstYmd: 못 읽는 값 = null', U.kstYmd('') === null && U.kstYmd(null) === null && U.kstYmd('엉터리') === null);
ok('addDaysYmd', U.addDaysYmd('2026-12-01', 3) === '2026-12-04' && U.addDaysYmd('2026-12-30', 3) === '2027-01-02');

// 서버 전 조합: 구매 날짜 × 포스팅 날(0~35일) × 구간표 3종 — 규칙(KST 날짜 차이 ≤ N, 가장 큰 금액)을 **독립 구현**으로 대조
const TABLES = [[{ withinDays: 3, amount: 20000 }, { withinDays: 5, amount: 10000 }], [{ withinDays: 1, amount: 100 }], [{ withinDays: 2, amount: 5000 }, { withinDays: 4, amount: 8000 }, { withinDays: 30, amount: 1 }]];
let combos = 0;
for (const tiers of TABLES) {
  for (const startMs of [Date.UTC(2026, 11, 1, 3), Date.UTC(2026, 11, 1, 14, 59, 59), Date.UTC(2026, 11, 1, 15, 0, 0), Date.UTC(2026, 11, 30, 20)]) {
    for (let add = 0; add <= 35 * 24; add += 7) {   // 7시간 간격 — 모든 시각대와 자정 경계를 지난다
      const d = new Date(startMs), p = new Date(startMs + add * 3600000);
      const kd = new Date(d.getTime() + 9 * 3600000), kp = new Date(p.getTime() + 9 * 3600000);
      const diff = Math.round((Date.UTC(kp.getUTCFullYear(), kp.getUTCMonth(), kp.getUTCDate()) - Date.UTC(kd.getUTCFullYear(), kd.getUTCMonth(), kd.getUTCDate())) / 86400000);
      const want = Math.max(0, ...tiers.filter(t => diff <= t.withinDays).map(t => t.amount));
      const got = U.evaluateBonus({ tiers, purchaseYmd: U.kstYmd(d), postedAt: p });   // 결정 521 — 기준일 = 구매 날짜(KST 날짜)
      assert.strictEqual(got.bonus, want, `조합 불일치 tiers=${J(tiers)} start=${d.toISOString()} +${add}h diff=${diff}`);
      combos++;
    }
  }
}
ok(`★ 날 세기 전 조합 ${combos}개가 독립 구현과 같다(KST 날짜 차이 ≤ N · 가장 큰 금액)`, combos > 500);

// 결정 521 — 기준일 단일 출처(purchaseYmdOf) · 기한 전날(eveYmd) · 구매 날짜를 모르면 0원으로 접지 않고 보류 사유
ok('★ purchaseYmdOf: 승인 때 정한 날이 우선 · 없으면 구매양식 제출일 KST · 둘 다 모르면 null', J(U.purchaseYmdOf({ assignedYmd: '2026-12-24', submittedAt: '2026-12-20T01:00:00Z' })) === J({ ymd: '2026-12-24', source: 'assigned' })
  && J(U.purchaseYmdOf({ assignedYmd: '', submittedAt: '2026-12-23T15:00:00Z' })) === J({ ymd: '2026-12-24', source: 'submitted' })
  && U.purchaseYmdOf({ assignedYmd: '', submittedAt: null }).ymd === null && U.purchaseYmdOf({ assignedYmd: '2026-02-30', submittedAt: null }).ymd === null && U.purchaseYmdOf().ymd === null);
{ const T = [{ withinDays: 3, amount: 20000 }, { withinDays: 5, amount: 10000 }];
  const miss = U.evaluateBonus({ tiers: T, purchaseYmd: null, postedAt: new Date('2026-12-26T01:00:00Z') });
  ok('★ 구매 날짜를 모르면 0원으로 접지 않고 blog_purchase_missing(보류)', miss.bonus === 0 && J(miss.issues) === J(['blog_purchase_missing']));
  ok('포스팅 시각을 모르면 blog_posted_missing · 포스팅이 구매 날짜보다 앞서면 blog_dates_inverted',
    J(U.evaluateBonus({ tiers: T, purchaseYmd: '2026-12-24', postedAt: null }).issues) === J(['blog_posted_missing']) && J(U.evaluateBonus({ tiers: T, purchaseYmd: '2026-12-24', postedAt: new Date('2026-12-23T10:00:00Z') }).issues) === J(['blog_dates_inverted']));
  ok('★★ 구매 다음 날이 1일째: 12/24 구매 → 12/27 23:59:59 KST 까지 3일 안(20,000) · 12/28 0시부터 5일 안(10,000) · 12/29 24시 지나면 0',
    U.evaluateBonus({ tiers: T, purchaseYmd: '2026-12-24', postedAt: new Date('2026-12-27T14:59:59Z') }).bonus === 20000
    && U.evaluateBonus({ tiers: T, purchaseYmd: '2026-12-24', postedAt: new Date('2026-12-27T15:00:00Z') }).bonus === 10000
    && U.evaluateBonus({ tiers: T, purchaseYmd: '2026-12-24', postedAt: new Date('2026-12-29T14:59:59Z') }).bonus === 10000
    && U.evaluateBonus({ tiers: T, purchaseYmd: '2026-12-24', postedAt: new Date('2026-12-29T15:00:00Z') }).bonus === 0);
  ok('구매한 날 당일 포스팅(0일)도 가장 빠른 구간', U.evaluateBonus({ tiers: T, purchaseYmd: '2026-12-24', postedAt: new Date('2026-12-24T03:00:00Z') }).bonus === 20000);
  ok('기한 전날(eveYmd) = 구매 날짜 + 일수 − 1 (12/24 구매 · 3일 → 12/26 · 1일 → 구매 당일)', U.eveYmd('2026-12-24', 3) === '2026-12-26' && U.eveYmd('2026-12-24', 1) === '2026-12-24' && U.eveYmd('2026-12-30', 5) === '2027-01-03' && U.eveYmd('x', 3) === null); }

ok('문구: 구간 2단계', U.tierSummaryKo([{ withinDays: 3, amount: 20000 }, { withinDays: 5, amount: 10000 }]) === '구매 다음 날부터 3일 안에 포스팅하면 +20,000원, 5일 안이면 +10,000원');
ok('문구: 구간 1단계 · 없음', U.tierSummaryKo([{ withinDays: 2, amount: 3000 }]) === '구매 다음 날부터 2일 안에 포스팅하면 +3,000원' && U.tierSummaryKo([]) === '');
ok('남은 기한 문구(12/1 구매 → 12월 4일(금)까지 올리면 +20,000원)', J(U.remainingLinesKo([{ withinDays: 3, amount: 20000 }, { withinDays: 5, amount: 10000 }], '2026-12-01', '2026-12-02')) === J(['12월 4일(금)까지 올리면 +20,000원', '12월 6일(일)까지 올리면 +10,000원']));
ok('남은 기한: 기한 당일 23:59:59 까지 보인다 · 다음 날부터 사라진다', U.remainingLinesKo([{ withinDays: 3, amount: 20000 }], '2026-12-01', '2026-12-04').length === 1 && U.remainingLinesKo([{ withinDays: 3, amount: 20000 }], '2026-12-01', '2026-12-05').length === 0);
ok('모집 안내문 한 줄 / 비면 빈 글자', U.noticeLineKo([{ withinDays: 3, amount: 20000 }]) === '빠른 포스팅 추가금: 구매 다음 날부터 3일 안에 포스팅하면 +20,000원 (원고료와 함께 한 번에 입금)' && U.noticeLineKo([]) === '');
ok('입금관리 칩 문구', U.bonusChipKo(20000, 3) === '빠른 포스팅 +20,000원(3일 안)' && U.bonusChipKo(0, null) === '');

console.log('\n§2 화면 사본 대조');
const IR = fs.readFileSync(path.join(FRONT, 'js/index-recruit.js'), 'utf8');
const from = IR.indexOf('const RF_BFB_MAX_TIERS'), to = IR.indexOf('function rfBfbAdd(');
const nlFrom = IR.indexOf('function _rfBfbNoticeLine'), nlTo = IR.indexOf('/** 모집 안내문 — 공고 값으로만 만든다');
ok('직원 화면 사본 구역을 찾았다', from > 0 && to > from && nlFrom > 0 && nlTo > nlFrom);
const sbS = { console }; vm.createContext(sbS); vm.runInContext(IR.slice(from, to) + '\n' + IR.slice(nlFrom, nlTo), sbS);
const FN = vm.runInContext('({ norm: _rfBfbNormalize, notice: _rfBfbNoticeLine })', sbS);
const INPUTS = [[], [{ withinDays: 3, amount: 20000 }], [{ withinDays: 3, amount: 20000 }, { withinDays: 5, amount: 10000 }], [{ withinDays: '3', amount: '20000' }], ...BAD.map(b => b[1]).filter(v => Array.isArray(v) || (v && typeof v === 'object') || typeof v === 'string'),
  [{ withinDays: 30, amount: 200000 }], [{ withinDays: 1, amount: 0 }], [{ withinDays: 2, amount: 1 }, { withinDays: 1, amount: 1 }], [{ withinDays: '', amount: '' }], [{ withinDays: ' 3 ', amount: ' 5 ' }]];
let n2 = 0;
for (const v of INPUTS) {
  const s = U.normalizeBlogFastBonus(v);
  if (!Array.isArray(v) && v && typeof v === 'object' && !Array.isArray(v)) { /* 객체 입력: 서버 = invalid, 화면 = 배열 아님 error — 문장이 같다 */ }
  const f = FN.norm(v);
  assert.strictEqual(f.ok, s.ok, '검증 결과 불일치 ' + J(v));
  if (s.ok) assert.strictEqual(J(f.tiers), J(s.tiers), '구간 불일치 ' + J(v)); else assert.strictEqual(f.error, s.error, '오류 문장 불일치 ' + J(v));
  n2++;
}
ok(`★★ 직원 화면 검증(_rfBfbNormalize) = 서버(normalizeBlogFastBonus) ${n2}개 입력에서 ok·구간·오류 문장이 글자 그대로 같다`, n2 > 25);
for (const v of INPUTS) {
  const s = U.normalizeBlogFastBonus(v);
  const want = s.ok && s.tiers.length ? U.noticeLineKo(s.tiers) : '';
  assert.strictEqual(FN.notice(v), want, '안내문 줄 불일치 ' + J(v));
}
ok('★★ 모집 안내문 한 줄(_rfBfbNoticeLine) = 서버 noticeLineKo(구간 없음·못 읽음 = 빈 글자)', true);

const sbF = { window: {}, console }; vm.createContext(sbF);
vm.runInContext(fs.readFileSync(path.join(FRONT, 'js/blog-fast-bonus.js'), 'utf8'), sbF);
const BF = sbF.window.BlogFastBonus;
ok('리뷰어 화면 모듈이 BlogFastBonus 로 노출된다', !!BF && typeof BF.summary === 'function');
let n3 = 0;
for (const tiers of TABLES.concat([[]])) {
  assert.strictEqual(BF.summary(tiers), U.tierSummaryKo(tiers), '요약 문구 불일치 ' + J(tiers)); n3++;
  for (const dv of ['2026-12-01', '2026-12-30', '2028-02-27']) {
    for (let k = 0; k <= 34; k++) {
      const today = U.addDaysYmd(dv, k);
      assert.strictEqual(J(BF.remaining(tiers, dv, today)), J(U.remainingLinesKo(tiers, dv, today)), `남은 기한 불일치 ${J(tiers)} ${dv} → ${today}`); n3++;
    }
  }
}
ok(`★★ 리뷰어 화면(blog-fast-bonus.js) 요약·남은 기한 문구 = 서버 ${n3}개 조합에서 글자 그대로 같다`, n3 > 300);
ok('날짜 도우미(addDays·daysBetween·ko)가 서버와 같다', BF.addDays('2026-12-30', 3) === U.addDaysYmd('2026-12-30', 3) && BF.daysBetween('2026-12-01', '2026-12-04') === 3 && BF.ko('2026-12-04') === '12월 4일(금)');
ok('못 읽는 구간표를 화면에 주면 안내 없음(빈 글자)', BF.summary(null) === '' && BF.summary([{ withinDays: 'x', amount: 1 }]) === '' && BF.remaining([{ withinDays: 'x' }], '2026-12-01', '2026-12-02').length === 0);
ok('★ 리뷰어 모듈에 지역 시간대 getter 가 없다(getHours·getDate·getDay·getMonth·getFullYear — UTC 계열만)', !/\.(getHours|getDate|getDay|getMonth|getFullYear|getTimezoneOffset)\(/.test(fs.readFileSync(path.join(FRONT, 'js/blog-fast-bonus.js'), 'utf8')));

console.log('\n§3 공고 저장 서비스');
const svc = require('../src/services/blogFastBonus.service');
function fakeDb() { const calls = []; return { calls, query: async (sql, p) => { calls.push({ sql, p }); return { rows: [], rowCount: 1 }; } }; }
{
  const d = fakeDb(); const row = { id: 'c1', work_kind: 'blog' };
  ok('미전송 = 쓰기 0(유지)', (await svc.saveBlogFastBonus(d, 'c1', undefined, row)) === null && d.calls.length === 0);
  ok('★ 블로그 공고: 구간표를 JSON 으로 쓴다(공고 칸 한 곳)', (await svc.saveBlogFastBonus(d, 'c1', [{ withinDays: 3, amount: 5 }], row)) === null && d.calls.length === 1 && /UPDATE recruit_campaigns SET blog_fast_bonus = \$2::jsonb WHERE id = \$1/.test(d.calls[0].sql) && d.calls[0].p[1] === J([{ withinDays: 3, amount: 5 }]));
  const d2 = fakeDb();
  ok('[] = 비우기 쓰기', (await svc.saveBlogFastBonus(d2, 'c1', [], { id: 'c1', work_kind: 'blog' })) === null && d2.calls.length === 1 && d2.calls[0].p[1] === '[]');
  const d3 = fakeDb();
  ok('★ 리뷰 공고에 구간표가 오면 쓰지 않고 말한다(경고 문장)', /블로그체험단 공고에서만/.test(await svc.saveBlogFastBonus(d3, 'c2', [{ withinDays: 3, amount: 5 }], { id: 'c2', work_kind: 'review' })) && d3.calls.length === 0);
  const d4 = fakeDb();
  ok('리뷰 공고에 [] (비우기)는 조용히 무시(쓰기 0 · 경고 없음)', (await svc.saveBlogFastBonus(d4, 'c2', [], { id: 'c2', work_kind: 'review' })) === null && d4.calls.length === 0);
  const d5 = fakeDb();
  ok('★ 틀린 값은 쓰기 0 · 경고 문장', typeof (await svc.saveBlogFastBonus(d5, 'c1', [{ withinDays: 99, amount: 1 }], { id: 'c1', work_kind: 'blog' })) === 'string' && d5.calls.length === 0);
  const d6 = { query: async () => { throw new Error('column does not exist'); } };
  ok('★ 칸이 아직 없는 배포 창: 저장이 던져도 공고 저장 전체는 죽지 않고 경고로 돌려준다', /저장 실패/.test(await svc.saveBlogFastBonus(d6, 'c1', [{ withinDays: 3, amount: 5 }], { id: 'c1', work_kind: 'blog' })));
  ok('요청 앞머리 검증 parseRequest = 서버 규칙(틀리면 400 · 쓰기 전)', svc.parseRequest([{ withinDays: 0, amount: 1 }]).status === 400 && svc.parseRequest(undefined).provided === false);
}
console.log('\n§4 신청 박제 재료');
ok('구간표 없음/[]/NULL/못 읽음 = 박제 안 함(null)', [null, undefined, [], '[]', '{x'].every(v => svc.snapshotTiers(v) === null));
ok('정상 구간표 = 그 표를 그대로 박제', J(svc.snapshotTiers([{ withinDays: 3, amount: 20000 }])) === J([{ withinDays: 3, amount: 20000 }]) && J(svc.snapshotTiers('[{"withinDays":3,"amount":1}]')) === J([{ withinDays: 3, amount: 1 }]));

console.log(`\n✅ blogFastBonusUtils — 통과 ${passed}`);
})().catch(e => { console.error('\n❌', e && e.stack || e); process.exit(1); });
