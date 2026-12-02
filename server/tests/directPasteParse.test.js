'use strict';
/**
 * 회귀가드 — 「리뷰웹 밖 작업」 붙여넣기 해석 (결정 455 · utils/directPasteParse.js · 순수 함수, DB 없음)
 *
 * 직원은 구글 시트에서 은행/계좌/예금주/이체금액 칸을 끌어 복사해 붙여 넣는다. 이 시험은 그 글을 어떻게 읽는지(가짜 이름·가짜 계좌)를 고정한다.
 *   §1 나누기 — TSV(머리글 있음/없음) · CRLF/CR · 빈 줄 · 따옴표 칸 · 공백 여러 칸 · 쉼표(천 단위 쉼표 보존) · 공백 한 칸
 *   §2 칸 알아맞히기 — 칸 순서가 달라도 모양으로 · 은행 별칭(표에 있는 것) · 하이픈 계좌 · 금액(쉼표·원) · 금액 칸 둘(상품값/리뷰비) · 모호하면 ambiguous
 *   §3 직원이 칸 역할을 고르면 그대로 · 같은 역할 둘이면 첫 칸만
 *   §4 줄 문제 — 은행 모름/비어 있음 · 계좌 모양 · 예금주 없음 · 금액 0/음수/소수/상한 초과 · 붙여넣은 글 안 중복 · 중복 확인(dupOk) 만 막지 않는다
 *   §5 한도 — 2,000줄 · 2,001줄은 분명한 말로 거부
 *   §6 직원이 고친 줄 다시 검사(revalidateRows)
 */
const assert = require('assert');
const P = require('../src/utils/directPasteParse');

let pass = 0, fail = 0;
function ta(name, fn) {
  try { fn(); console.log('  ✓ ' + name); pass++; }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.stack || e)); fail++; }
}
const simple = (r) => r.rows.map(x => [x.bankName, x.bankAccount, x.accountHolder, x.productAmount, x.feeAmount, x.problems.join('+')]);

console.log('\n▶ 붙여넣기 해석 회귀가드 (결정 455)\n');

ta('§1 TSV + 머리글 + CRLF + 빈 줄 — 머리글은 건너뛰고 빈 줄은 무시', () => {
  const r = P.parsePaste('은행\t계좌번호\t예금주\t이체금액\r\n국민은행\t110-123-456789\t가짜하나\t30,000\r\n\r\n   \r\n카카오뱅크\t3333123456789\t가짜둘\t24900원\r\n');
  assert.ok(r.ok); assert.strictEqual(r.delimiter, 'tab'); assert.strictEqual(r.headerSkipped, true);
  assert.deepStrictEqual(r.roles, ['bank', 'account', 'holder', 'product']);
  assert.deepStrictEqual(simple(r), [['국민은행', '110123456789', '가짜하나', 30000, 0, ''], ['카카오뱅크', '3333123456789', '가짜둘', 24900, 0, '']]);
  assert.strictEqual(r.total, 54900); assert.strictEqual(r.count, 2); assert.strictEqual(r.problemCount, 0); assert.strictEqual(r.ambiguous, false);
  // CR 만 쓰는 글(옛 맥)
  assert.strictEqual(P.parsePaste('국민은행\t110123456789\t가\t100\r신한은행\t110123456780\t나\t200').count, 2);
});

ta('§1b 머리글 없는 TSV · 앞뒤 공백 · 따옴표로 감싼 칸(구글 시트 복사)', () => {
  const r = P.parsePaste('"국민은행"\t"110-123-456789"\t" 가짜하나 "\t"30,000"\n신한\t110123456780\t가짜둘\t25000');
  assert.strictEqual(r.headerSkipped, false);
  assert.deepStrictEqual(simple(r), [['국민은행', '110123456789', '가짜하나', 30000, 0, ''], ['신한은행', '110123456780', '가짜둘', 25000, 0, '']]);
});

ta('§1c 칸 순서가 달라도 모양으로 읽는다(예금주·금액이 앞 · 은행이 뒤)', () => {
  const r = P.parsePaste('가짜하나\t30,000\t농협\t3021234567891\n가짜둘\t5000원\t기업\t110-123-456789\n가짜셋\t7,500\t우리\t1002-839-010303');
  assert.deepStrictEqual(r.roles, ['holder', 'product', 'bank', 'account']);
  assert.deepStrictEqual(simple(r), [['NH농협은행', '3021234567891', '가짜하나', 30000, 0, ''], ['기업은행', '110123456789', '가짜둘', 5000, 0, ''], ['우리은행', '1002839010303', '가짜셋', 7500, 0, '']]);
});

ta('§1d 쉼표로 나뉜 글 — 천 단위 쉼표(30,000 · 1,500,000)는 금액 하나로 다시 붙인다', () => {
  const r = P.parsePaste('국민은행,110-123-456789,가짜하나,30,000\n신한은행,110123456780,가짜둘,1,500,000\n우리은행,1002839010303,가짜셋,950원');
  assert.strictEqual(r.delimiter, 'comma');
  assert.deepStrictEqual(simple(r), [['국민은행', '110123456789', '가짜하나', 30000, 0, ''], ['신한은행', '110123456780', '가짜둘', 1500000, 0, 'amount_too_big'], ['우리은행', '1002839010303', '가짜셋', 950, 0, '']]);
});

ta('§1e 공백 여러 칸(스페이스 정렬) · 공백 한 칸(예금주에 공백이 있어도 한 칸) ', () => {
  const a = P.parsePaste('국민은행   110-123-456789   가짜하나   30000\n신한은행   110123456780   Kim Min   25000');
  assert.strictEqual(a.delimiter, 'spaces'); assert.deepStrictEqual(simple(a).map(x => [x[0], x[2], x[3]]), [['국민은행', '가짜하나', 30000], ['신한은행', 'Kim Min', 25000]]);
  const b = P.parsePaste('국민은행 110-123-456789 가짜하나 30000\n신한은행 110123456780 Kim Min 25000');
  assert.strictEqual(b.delimiter, 'space'); assert.deepStrictEqual(simple(b), simple(a));
});

ta('§2 은행 별칭 — 표에 있는 이름만 인정(국민·신한·농협·카뱅·케이뱅크·SC제일) · 모르는 이름은 bank_unknown(추측 금지)', () => {
  const r = P.parsePaste('KB국민\t110123456781\t가\t1000\n신한\t110123456782\t나\t1000\n농협\t110123456783\t다\t1000\n카뱅\t110123456784\t라\t1000\n케이뱅크\t110123456785\t마\t1000\nSC제일\t110123456786\t바\t1000\n국민은행이요\t110123456787\t사\t1000');
  assert.deepStrictEqual(r.rows.map(x => x.bankName), ['국민은행', '신한은행', 'NH농협은행', '카카오뱅크', '케이뱅크', 'SC제일은행', '국민은행이요']);
  assert.deepStrictEqual(r.rows.map(x => x.bankCode), ['004', '088', '011', '090', '089', '023', '']);
  assert.deepStrictEqual(r.rows.map(x => x.problems.join()), ['', '', '', '', '', '', 'bank_unknown']);
  assert.strictEqual(r.rows[6].bankName, '국민은행이요', '모르는 이름은 원문 그대로 보여 준다(고치도록)');
});

ta('§2b 은행 코드 칸(088 같은 3자리 0 시작) · 금액 「20」은 우리은행 코드로 읽지 않는다', () => {
  const r = P.parsePaste('088\t110123456789\t가짜\t30000');
  assert.deepStrictEqual(simple(r), [['신한은행', '110123456789', '가짜', 30000, 0, '']]);
  assert.strictEqual(P.looksBank('20'), false); assert.strictEqual(P.looksBank('020'), true); assert.strictEqual(P.looksAmount('20'), true);
});

ta('§2c 금액 칸이 둘 — 왼쪽 상품값 · 오른쪽 리뷰비(모호 표시) · 머리글이 말하면 그대로 · 칸이 하나면 상품값', () => {
  const r = P.parsePaste('국민은행\t110123456789\t가짜\t30000\t3000\n신한은행\t110123456780\t가짜2\t25,000\t3,000');
  assert.deepStrictEqual(r.roles, ['bank', 'account', 'holder', 'product', 'fee']); assert.strictEqual(r.ambiguous, true); assert.ok(r.notes.some(n => /금액 칸이 둘/.test(n)));
  assert.deepStrictEqual(simple(r).map(x => [x[3], x[4]]), [[30000, 3000], [25000, 3000]]); assert.strictEqual(r.total, 61000);
  const h = P.parsePaste('은행\t계좌\t예금주\t리뷰비\t상품값\n국민은행\t110123456789\t가짜\t3000\t30000\n신한은행\t110123456780\t가짜2\t3000\t25000');
  assert.deepStrictEqual(h.roles, ['bank', 'account', 'holder', 'fee', 'product']); assert.strictEqual(h.ambiguous, false);
  assert.deepStrictEqual(simple(h).map(x => [x[3], x[4]]), [[30000, 3000], [25000, 3000]]);
});

ta('§2d 은행 이름을 못 알아봐도 계좌 왼쪽 글자 칸을 은행으로(모호 표시 · 줄은 bank_unknown 으로 빨갛게)', () => {
  const r = P.parsePaste('없는은행\t110123456789\t가짜하나\t1000\n또없는은행\t110123456780\t가짜둘\t2000');
  assert.deepStrictEqual(r.roles, ['bank', 'account', 'holder', 'product']); assert.strictEqual(r.ambiguous, true);
  assert.deepStrictEqual(r.rows.map(x => x.problems), [['bank_unknown'], ['bank_unknown']]);
});

ta('§3 직원이 칸 역할을 고르면 그대로 쓴다(알아맞히지 않는다) · 같은 역할 두 칸이면 첫 칸만 · 쓰지 않음', () => {
  const txt = '국민은행\t110123456789\t가짜하나\t30000\t3000\n신한은행\t110123456780\t가짜둘\t25000\t3000';
  const r = P.parsePaste(txt, { roles: ['bank', 'account', 'holder', 'fee', 'skip'] });
  assert.deepStrictEqual(simple(r).map(x => [x[3], x[4]]), [[0, 30000], [0, 25000]], '리뷰비로 고른 칸만 금액');
  const dup = P.parsePaste(txt, { roles: ['bank', 'account', 'holder', 'product', 'product'] });
  assert.deepStrictEqual(dup.roles, ['bank', 'account', 'holder', 'product', 'skip']); assert.strictEqual(dup.ambiguous, true);
  const none = P.parsePaste(txt, { roles: ['skip', 'account', 'holder', 'product', 'skip'] });
  assert.strictEqual(none.ambiguous, true); assert.ok(none.notes.some(n => /은행 칸이 없습니다/.test(n)));
  assert.deepStrictEqual(none.rows.map(x => x.problems.includes('bank_missing')), [true, true]);
});

ta('§4 줄 문제 — 은행 없음 · 계좌 모양 · 예금주 없음 · 금액 0/음수/소수/글자/상한 초과', () => {
  const r = P.parsePaste([
    '국민은행\t110123456789\t가짜정상\t30000',
    '국민은행\t12345\t가짜짧음\t1000', '국민은행\t1101234567890123456\t가짜김\t1000', '국민은행\t11012345abc\t가짜글자\t1000',
    '국민은행\t110123456781\t\t1000', '\t110123456782\t가짜은행없음\t1000',
    '국민은행\t110123456783\t가짜영\t0', '국민은행\t110123456784\t가짜음수\t-500', '국민은행\t110123456785\t가짜소수\t1000.5', '국민은행\t110123456786\t가짜글금액\t삼만원',
    '국민은행\t110123456787\t가짜백만\t1000000', '국민은행\t110123456788\t가짜백만일\t1000001',
  ].join('\n'));
  const probs = r.rows.map(x => x.problems.join('+'));
  assert.deepStrictEqual(probs, ['', 'account_bad', 'account_bad', 'account_bad', 'holder_missing', 'bank_missing', 'amount_zero', 'amount_bad', 'amount_bad', 'amount_bad', '', 'amount_too_big']);
  assert.strictEqual(r.problemCount, 10);
  for (const code of ['bank_unknown', 'amount_zero', 'amount_bad', 'amount_too_big', 'dup_in_paste', 'dup_staged', 'dup_existing', 'holder_missing', 'account_bad']) assert.ok(P.PROBLEM_TEXT[code], code + ' 문구');
});

ta('§4b 붙여 넣은 글 안의 같은 줄(같은 은행·계좌·금액) — 처음 줄은 그대로 · 뒤 줄에 dup_in_paste · 계좌 하이픈/은행 별칭이 달라도 같은 줄 · 금액이 다르면 다른 줄', () => {
  const r = P.parsePaste('국민은행\t110123456789\t가짜\t30000\nKB국민\t110-123-456789\t가짜\t30,000\n국민은행\t110123456789\t가짜\t31000\n신한은행\t110123456789\t가짜\t30000');
  assert.deepStrictEqual(r.rows.map(x => x.problems), [[], ['dup_in_paste'], [], []]); assert.strictEqual(r.rows[1].dupOf, 1);
  // 확인(dupOk)한 중복만 막지 않는다 — 다른 문제는 계속 막는다
  assert.deepStrictEqual(P.blockingProblems({ problems: ['dup_in_paste'], dupOk: true }), []);
  assert.deepStrictEqual(P.blockingProblems({ problems: ['dup_in_paste'], dupOk: false }), ['dup_in_paste']);
  assert.deepStrictEqual(P.blockingProblems({ problems: ['dup_in_paste', 'amount_zero'], dupOk: true }), ['amount_zero']);
  assert.deepStrictEqual(P.blockingProblems({ problems: ['dup_existing', 'dup_staged'], dupOk: true }), []);
});

ta('§5 한도 — 2,000줄은 읽고 · 2,001줄은 분명한 말로 거부(50줄 제한 없음)', () => {
  const mk = n => Array.from({ length: n }, (_, i) => `국민은행\t${String(2000000000000 + i)}\t가짜${i}\t1000`).join('\n');
  assert.strictEqual(P.parsePaste(mk(51)).count, 51);
  const ok = P.parsePaste(mk(2000)); assert.ok(ok.ok); assert.strictEqual(ok.count, 2000); assert.strictEqual(ok.total, 2000000);
  const big = P.parsePaste(mk(2001)); assert.strictEqual(big.ok, false); assert.strictEqual(big.code, 'direct_too_many'); assert.match(big.error, /2,000줄/); assert.match(big.error, /2,001줄/);
  assert.strictEqual(P.MAX_PASTE_ROWS, 2000); assert.strictEqual(P.MAX_LINE_AMOUNT, 1000000);
});

ta('§5b 빈 글 · 머리글만 · 숫자 없는 글', () => {
  assert.strictEqual(P.parsePaste('').ok, false); assert.strictEqual(P.parsePaste('  \r\n \n').ok, false);
  const h = P.parsePaste('은행\t계좌\t예금주\t금액'); assert.strictEqual(h.ok, false); assert.match(h.error, /머리글만/);
});

ta('§6 직원이 고친 줄 다시 검사 — 은행 이름 바로잡으면 문제 해소 · 계좌·금액이 틀리면 다시 빨갛게 · 중복은 다시 표시', () => {
  const r = P.revalidateRows([
    { n: 1, bankName: '신한은행', bankAccount: '110123456780', accountHolder: '가짜둘', productAmount: 25000, feeAmount: 0 },
    { n: 2, bankName: '없는은행', bankAccount: '110123456781', accountHolder: '가짜셋', productAmount: 1000, feeAmount: 0 },
    { n: 3, bankName: '신한', bankAccount: '12', accountHolder: '', productAmount: 0, feeAmount: 0 },
    { n: 4, bankName: '신한은행', bankAccount: '110-1234-56780', accountHolder: '가짜둘', productAmount: 25000, feeAmount: 0, dupOk: true },
    { n: 5, bankName: '국민은행', bankAccount: '110123456782', accountHolder: '가짜다섯', productAmount: 20000, feeAmount: 5000 },
  ]);
  assert.deepStrictEqual(r.rows.map(x => x.problems), [[], ['bank_unknown'], ['account_bad', 'holder_missing', 'amount_zero'], ['dup_in_paste'], []]);
  assert.strictEqual(r.problemCount, 2, '확인한 중복(n=4)은 막지 않는다'); assert.strictEqual(r.rows[4].amount, 25000); assert.strictEqual(r.count, 5);
});

ta('§6b 표에 붙이는 칸 나누기(gridFromText) — 머리글을 뺀 줄 matrix 와 글자 그대로의 full · 칸 역할 · 한 줄짜리 머리글 모양도 거절하지 않는다 · 2,001줄 거절', () => {
  const g = P.gridFromText('은행\t계좌번호\t예금주\t이체금액\r\n국민은행\t110-123-456789\t가짜하나\t30,000\r\n\r\n신한\t110123456780\t가짜둘\t25000\r\n');
  assert.strictEqual(g.ok, true); assert.strictEqual(g.headerSkipped, true); assert.deepStrictEqual(g.roles, ['bank', 'account', 'holder', 'product']);
  assert.deepStrictEqual(g.matrix, [['국민은행', '110-123-456789', '가짜하나', '30,000'], ['신한', '110123456780', '가짜둘', '25000']]);
  assert.deepStrictEqual(g.full[0], ['은행', '계좌번호', '예금주', '이체금액']); assert.strictEqual(g.full.length, 3);
  const h = P.gridFromText('AA\tBB\nCC\tDD'); assert.strictEqual(h.ok, true); assert.deepStrictEqual(h.full, [['AA', 'BB'], ['CC', 'DD']], '표 중간에 붙이는 글은 한 줄도 버리지 않는다');
  const one = P.gridFromText('p\tq\tr'); assert.strictEqual(one.ok, true); assert.deepStrictEqual(one.full, [['p', 'q', 'r']]); assert.strictEqual(one.headerSkipped, false, '낱말 증거 없는 한 줄은 머리글이 아니다');
  const hd = P.gridFromText('은행\t계좌번호\t예금주\t이체금액'); assert.strictEqual(hd.ok, true); assert.deepStrictEqual(hd.matrix, []); assert.deepStrictEqual(hd.full, [['은행', '계좌번호', '예금주', '이체금액']], '머리글만 있는 글도 거절하지 않고 글자 그대로 놓을 수 있다');
  assert.strictEqual(P.gridFromText('   ').ok, false);
  const big = P.gridFromText(Array.from({ length: 2001 }, (_, i) => `국민은행\t${2000000000000 + i}\t가${i}\t1000`).join('\n'));
  assert.strictEqual(big.ok, false); assert.strictEqual(big.code, 'direct_too_many'); assert.match(big.error, /2,000줄/);
  assert.strictEqual(P.gridFromText(Array.from({ length: 2000 }, (_, i) => `국민은행\t${2000000000000 + i}\t가${i}\t1000`).join('\n')).ok, true);
  const q = P.gridFromText('국민은행\t"110123456789"\t"가짜, 하나"\t30000'); assert.deepStrictEqual(q.matrix[0], ['국민은행', '110123456789', '가짜, 하나', '30000']);
});

ta('§1c [리뷰 P4] 머리글은 **머리글 낱말이 있어야** 버린다 — 계좌·금액이 비었거나 글자인 첫 수취인 줄을 조용히 버리지 않는다(빨갛게 남아 담기를 막는다)', () => {
  const T = '국민은행\t\t홍길동\t\n신한은행\t110123456780\t김둘\t25000';
  const r = P.parsePaste(T); assert.strictEqual(r.ok, true); assert.strictEqual(r.headerSkipped, false);
  assert.strictEqual(r.rows.length, 2, '첫 줄을 버리지 않는다'); assert.deepStrictEqual(r.rows[0].problems.slice().sort(), ['account_missing', 'amount_zero'].sort()); assert.deepStrictEqual(r.rows[1].problems, []);
  assert.strictEqual(r.problemCount, 1);
  for (const first of ['국민은행\t없음\t홍길동\t미정', '국민은행\t계좌 미확인\t홍길동\t협의', '국민은행\t(확인중)\t이름\t금액미정']) {
    const x = P.parsePaste(first + '\n신한은행\t110123456780\t김둘\t25000'); assert.strictEqual(x.rows.length, 2, first); assert.strictEqual(x.headerSkipped, false, first); assert.ok(x.rows[0].problems.length > 0, first);
  }
  const g = P.gridFromText(T); assert.strictEqual(g.headerSkipped, false); assert.strictEqual(g.matrix.length, 2); assert.deepStrictEqual(g.matrix[0], ['국민은행', '', '홍길동', '']);
  // 진짜 머리글(낱말 둘 이상)은 그대로 건너뛴다 — 다양한 표기
  for (const h of ['은행\t계좌번호\t예금주\t이체금액', '은행명\t계좌\t예금주명\t금액(원)', 'Bank\tAccount\tName\tAmount', '입금은행\t입금계좌\t받는분\t입금액', '은행\t계좌번호\t예금주\t상품값\t리뷰비']) {
    const x = P.parsePaste(h + '\n국민은행\t110123456789\t가짜\t30000'); assert.strictEqual(x.headerSkipped, true, h); assert.strictEqual(x.rows.length, 1, h);
  }
  // 낱말이 하나뿐이면 머리글이 아니다(은행 이름 칸 「국민은행」 등)
  assert.strictEqual(P.parsePaste('국민은행\t\t\n신한은행\t110123456780\t김둘\t25000').headerSkipped, false);
  assert.strictEqual(P.parsePaste('계좌\t홍길동\n신한은행\t110123456780\t김둘\t25000').headerSkipped, false, '낱말 하나(계좌)만으로는 버리지 않는다');
});

ta('§7 소스 가드 — 은행 판정은 bankCodes.resolveBank · 계좌는 normalizeAccount 단일 출처(사본 표 없음)', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'utils', 'directPasteParse.js'), 'utf8');
  assert.ok(/require\('\.\/bankCodes'\)/.test(src) && /resolveBank\(/.test(src) && /normalizeAccount\(/.test(src));
  assert.ok(!/'004'|국민은행|ALIASES/.test(src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')), '은행 표 사본 없음');
});

console.log(`\n${fail ? '✗' : '✓'} 통과 ${pass} / 실패 ${fail}\n`);
process.exit(fail ? 1 : 0);
