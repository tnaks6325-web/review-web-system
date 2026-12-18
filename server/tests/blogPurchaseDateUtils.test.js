#!/usr/bin/env node
/**
 * 회귀가드 — 블로그체험단 승인 때 구매 날짜 지정 (순수 함수·migration·화면 사본 · 결정 509 · migration 246)
 * 실행: node tests/blogPurchaseDateUtils.test.js
 *
 *  §1 날짜 검증 — 형식 · 달력에 있는 날 · 오늘(KST) 이상 · 30일 이내 · 비어 있으면 「날짜 없음」(종전 24시간)
 *  §2 기한 = 배정일 KST 23:59:59 · 「N월 N일(요일)」 글자 · 배정일 전 판정(KST 날짜 기준)
 *  §3 1:1 안내문 3종(승인·날짜 변경·승인 취소) 어투
 *  §4 migration 246 = 칸 하나 더하기만 · REQUIRED_SCHEMA 등록
 *  §5 화면 사본(직원 화면·리뷰어 화면)은 서버와 글자 그대로·전 조합 대조
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const FRONT = path.join(ROOT, '..', 'frontend');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const readF = (p) => fs.readFileSync(path.join(FRONT, p), 'utf8');
let passed = 0;
function ok(name, cond, extra) { assert(cond, name + (extra ? ' — ' + extra : '')); passed++; console.log('  ✓ ' + name); }
function eq(a, b, name) { assert.deepStrictEqual(JSON.parse(JSON.stringify(a)), b, name); passed++; console.log('  ✓ ' + name); }

const U = require('../src/utils/blogPurchaseDate');

// 2026-12-18 금요일 KST 정오 = 03:00Z
const NOW = new Date('2026-12-18T03:00:00Z');

console.log('\n§1 날짜 검증');
eq(U.kstToday(new Date('2026-12-18T14:59:59Z')), '2026-12-18', 'KST 날짜: UTC 14:59:59 = 같은 날 23:59:59');
eq(U.kstToday(new Date('2026-12-18T15:00:00Z')), '2026-12-19', 'KST 날짜: UTC 15:00:00 = 다음 날 00:00:00');
for (const v of [undefined, null, '', '   ']) {
  eq(U.parsePurchaseDate(v, NOW), { ok: true, none: true }, `비어 있으면 「날짜 없음」(종전 24시간): ${JSON.stringify(v)}`);
}
eq(U.parsePurchaseDate('2026-12-20', NOW), { ok: true, date: '2026-12-20' }, '정상 날짜');
eq(U.parsePurchaseDate(' 2026-12-20 ', NOW), { ok: true, date: '2026-12-20' }, '앞뒤 공백은 지운다');
eq(U.parsePurchaseDate('2026-12-18', NOW), { ok: true, date: '2026-12-18' }, '오늘(KST)도 된다');
eq(U.parsePurchaseDate('2027-01-17', NOW), { ok: true, date: '2027-01-17' }, '오늘 + 30일 = 마지막 날');
for (const v of ['2026-12-2', '12/20', '2026/12/20', '2026-13-01', '2026-02-30', '2026-12-32', 'abc', '20261220', '2026-12-20T00:00', 20261220, {}, []]) {
  const r = U.parsePurchaseDate(v, NOW);
  ok(`형식·달력 오류 거절: ${JSON.stringify(v)}`, r.ok === false && r.status === 400 && r.reason === 'purchase_date_invalid' && /날짜/.test(r.error));
}
{
  const r = U.parsePurchaseDate('2026-12-17', NOW);
  ok('어제는 거절(purchase_date_past)', r.ok === false && r.status === 400 && r.reason === 'purchase_date_past' && /오늘/.test(r.error));
}
{
  const r = U.parsePurchaseDate('2027-01-18', NOW);
  ok('오늘 + 31일은 거절(purchase_date_far · 30일 안)', r.ok === false && r.status === 400 && r.reason === 'purchase_date_far' && /30일/.test(r.error));
}
{
  // KST 자정 직전·직후 경계: UTC 14:59 = 아직 18일 → 18일 가능, 15:00 = 19일 → 18일은 과거
  eq(U.parsePurchaseDate('2026-12-18', new Date('2026-12-18T14:59:59Z')).ok, true, '경계: KST 23:59:59 에는 오늘(18일)이 아직 된다');
  eq(U.parsePurchaseDate('2026-12-18', new Date('2026-12-18T15:00:00Z')).reason, 'purchase_date_past', '경계: KST 00:00:00 이 지나면 18일은 과거');
}
ok('30일 상한이 상수로 있다', U.PURCHASE_DATE_MAX_DAYS === 30);

console.log('\n§2 기한 · 글자 · 배정일 전 판정');
eq(U.purchaseDeadline('2026-12-20').toISOString(), '2026-12-20T14:59:59.000Z', '기한 = 배정일 KST 23:59:59 (= UTC 14:59:59)');
eq(U.purchaseDeadline('2026-12-31').toISOString(), '2026-12-31T14:59:59.000Z', '연말 기한');
eq(U.formatPurchaseDateKo('2026-12-20'), '12월 20일(일)', '「12월 20일(일)」');
eq(U.formatPurchaseDateKo('2027-01-05'), '1월 5일(화)', '앞 0 없음 · 요일');
eq(U.formatPurchaseDateKo('2026-12-19'), '12월 19일(토)', '토요일');
eq(U.formatPurchaseDateKo('엉터리'), '', '못 읽으면 빈 글자(지어내지 않는다)');
ok('배정일 전: 내일 날짜는 대기', U.isPurchaseWait('2026-12-19', NOW) === true);
ok('배정일 당일은 대기가 아니다', U.isPurchaseWait('2026-12-18', NOW) === false);
ok('배정일 당일 23:59 도 대기가 아니다', U.isPurchaseWait('2026-12-18', new Date('2026-12-18T14:59:00Z')) === false);
ok('날짜 없음(null)은 대기가 아니다 = 종전', U.isPurchaseWait(null, NOW) === false && U.isPurchaseWait('', NOW) === false);
ok('못 읽는 날짜는 대기가 아니다(모르면 막지 않는다 — 판정 불가를 막음으로 접지 않음)', U.isPurchaseWait('엉터리', NOW) === false);

console.log('\n§3 1:1 안내문(~습니다/~주세요)');
eq(U.approvedNotice('2026-12-20'), '신청이 승인되었습니다. 12월 20일(일)에 구매해 주세요. 그날 밤 12시까지 구매양식을 내야 합니다.', '승인 안내문');
eq(U.dateChangedNotice('2026-12-22'), '구매 날짜가 12월 22일(화)로 바뀌었습니다. 그날 밤 12시까지 구매양식을 내 주세요.', '날짜 변경 안내문');
eq(U.cancelledNotice('블로그 주소가 바뀌었어요'), '블로그체험단 승인이 취소되었습니다.\n사유: 블로그 주소가 바뀌었어요\n궁금한 점은 이 문의로 남겨 주세요.', '승인 취소 안내문');
ok('리뷰어가 보는 대기 안내(work-detail 오류 문장)에 날짜가 들어간다', /12월 20일\(일\)에 구매해 주세요/.test(U.waitError('2026-12-20')));

console.log('\n§4 migration 246 · REQUIRED_SCHEMA');
{
  const MIG = read('migrations/246_blog_purchase_date.sql');
  const live = MIG.split('\n').filter(l => !/^\s*--/.test(l)).join('\n');
  ok('칸 하나 더하기만(IF NOT EXISTS · DATE · NULL 허용 · 백필 0)', /ALTER TABLE campaign_applications\s+ADD COLUMN IF NOT EXISTS purchase_date DATE\s*;/.test(live) && !/\bUPDATE\b|\bDELETE\b|\bDROP\b|NOT NULL/i.test(live));
  const INDEX = read('index.js');
  ok('REQUIRED_SCHEMA: campaign_applications.purchase_date(칸이 없으면 부팅에서 막힌다 — 게이트가 조용히 풀리지 않게)', /\['campaign_applications',\s*'purchase_date'\]/.test(INDEX));
}

console.log('\n§5 화면 사본 = 서버');
{
  const IR = readF('js/index-recruit.js');
  const CAMP = readF('campaign.html');
  const pick = (src, startMark) => {
    const i = src.indexOf(startMark);
    assert(i >= 0, '표지 없음: ' + startMark);
    return i;
  };
  // 직원 화면 사본
  const a = pick(IR, '/* ═══ 📅 결정 509');
  const b = IR.indexOf('/** 🧩 관제 옵션별 현황표(061 3단계)');
  ok('직원 화면: 결정 509 구역이 승인 큐 구역 안에 있다', a > 0 && b > a);
  const sbS = { Date, Math, Number, String, Array, Object, RegExp, JSON, isNaN };
  vm.createContext(sbS);
  vm.runInContext(IR.slice(a, b), sbS);
  // 리뷰어 화면 사본
  const c = pick(CAMP, '/* ═══ 📅 결정 509');
  const d = CAMP.indexOf('*/', c);
  const e = CAMP.indexOf('function _bpdKo', c);
  ok('리뷰어 화면: 결정 509 사본 표지 + _bpdKo 가 있다', c > 0 && e > c);
  const sbR = { Date, Math, Number, String, Array, Object, RegExp, JSON, isNaN };
  vm.createContext(sbR);
  const koEnd = CAMP.indexOf('\n}\n', e) + 3;
  vm.runInContext(CAMP.slice(e, koEnd), sbR);

  const days = [];
  for (let k = -3; k <= 40; k++) days.push(new Date(NOW.getTime() + k * 86400000).toISOString().slice(0, 10));
  days.push('2026-02-29', '2028-02-29', '2026-12-31', '2027-01-01', '', 'x');
  let same = 0;
  for (const dstr of days) {
    assert.strictEqual(sbS._bpdKo(dstr), U.formatPurchaseDateKo(dstr), '직원 화면 글자: ' + dstr);
    assert.strictEqual(sbR._bpdKo(dstr), U.formatPurchaseDateKo(dstr), '리뷰어 화면 글자: ' + dstr);
    same++;
  }
  ok(`「N월 N일(요일)」 글자 ${same}개 날짜가 서버·직원 화면·리뷰어 화면 모두 같다`, same === days.length);
  let n = 0;
  for (const dstr of days.concat(['2026-12-20 ', ' 2026-12-20', '2026-13-01', undefined, null])) {
    for (const now of [NOW, new Date('2026-12-18T14:59:59Z'), new Date('2026-12-18T15:00:00Z')]) {
      const sv = U.parsePurchaseDate(dstr, now);
      const fr = JSON.parse(JSON.stringify(sbS._bpdCheck(dstr, now.getTime())));
      assert.strictEqual(fr.ok, sv.ok === true && !sv.none ? true : (sv.none ? false : false), `직원 화면 검증 결과(ok): ${dstr} @${now.toISOString()}`);
      if (sv.ok && !sv.none) assert.strictEqual(fr.date, sv.date);
      if (sv.ok === false) assert.strictEqual(fr.reason, sv.reason, `직원 화면 검증 사유: ${dstr} @${now.toISOString()}`);
      if (sv.none) assert.strictEqual(fr.reason, 'none', `직원 화면: 빈 값은 「날짜를 정해 주세요」(none): ${dstr}`);
      n++;
    }
  }
  ok(`날짜 검증 ${n}개 조합이 서버·직원 화면 같은 결과(형식·과거·30일·빈 값)`, n > 100);
  eq(sbS._bpdTodayKst(new Date('2026-12-18T15:00:00Z').getTime()), '2026-12-19', '직원 화면 KST 오늘');
  ok('직원 화면 30일 상한 상수가 서버와 같다', vm.runInContext('BPD_MAX_DAYS', sbS) === U.PURCHASE_DATE_MAX_DAYS);
}

console.log(`\n${passed} passed`);
