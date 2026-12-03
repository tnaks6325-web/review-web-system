/**
 * directPasteParse.js — 「리뷰웹 밖 작업」 붙여넣기 해석 (결정 455 · 순수 함수 — DB·네트워크 0)
 *
 * 직원은 구글 시트(리뷰웹 밖 작업)에서 리뷰어를 걸러 은행 / 계좌 / 예금주 / 이체금액 칸을 끌어 복사해 붙여 넣는다.
 * 여기서는 그 글(TSV · 쉼표 · 공백 여러 칸)을 줄×칸으로 나누고, **칸의 모양**으로 어느 칸이 무엇인지 알아맞힌 뒤
 * 줄마다 문제를 찾는다. 돈을 보내는 판단이 아니다 — 서버가 담을 때(paymentDirectLines.parseDirectLine)에 한 번 더 전부 검증한다.
 *
 * ★ 은행 이름 판정은 `utils/bankCodes.resolveBank` 단일 출처(정확 일치 · 별칭 표 · 모르면 null — 추측 금지).
 * ★ 계좌는 `normalizeAccount` 단일 출처(숫자만).
 * ★ 문제가 있는 줄은 **고치거나 빼기 전에는 담기지 않는다** — 이 함수는 문제를 알려 주기만 한다(조용히 고치지 않는다).
 */
'use strict';

const { resolveBank, normalizeAccount } = require('./bankCodes');

const MAX_LINE_AMOUNT = 1000000;   // paymentDirectLines.MAX_LINE_AMOUNT 와 같은 값(그쪽이 서버 판정 · 순환 import 방지로 숫자만 맞춘다 — 시험이 같은 값인지 본다)
const MAX_PASTE_ROWS = 2000;       // 기술 상한(한 번에 담는 줄 수 — paymentDirectLines.MAX_LINES 와 같은 값)
const ROLES = Object.freeze(['bank', 'account', 'holder', 'product', 'fee', 'skip']);
const ROLE_LABEL = Object.freeze({ bank: '은행', account: '계좌', holder: '예금주', product: '금액(상품값)', fee: '리뷰비', skip: '쓰지 않음' });

const _cell = (v) => String(v == null ? '' : v).replace(/[\u00a0\u200b\ufeff]/g, ' ').trim();

/* ── 칸 모양 ───────────────────────────────────────────── */
const AMOUNT_RE = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*원?$/;
const ACCOUNT_RE = /^[\d\- ]+$/;

/** 계좌 모양 — 숫자·하이픈·공백뿐이고 숫자가 8~16자(쉼표 없음). 서버(parseDirectLine)의 8~16 판정과 같다. */
function looksAccount(s) {
  const t = _cell(s);
  if (!t || !ACCOUNT_RE.test(t)) return false;
  const d = normalizeAccount(t);
  return d.length >= 8 && d.length <= 16;
}
/** 금액 모양 — 쉼표 · 「원」 · 부호 · 소수점을 허용(틀린 값은 문제로 알린다). 계좌 모양이면 금액이 아니다. */
function looksAmount(s) {
  const t = _cell(s);
  if (!t || looksAccount(t)) return false;
  return AMOUNT_RE.test(t);
}
/** 은행 이름 모양 — resolveBank 가 아는 이름. 숫자만이면 3자리 0 시작(은행 코드)일 때만(금액 「20」을 우리은행으로 읽지 않는다). */
function looksBank(s) {
  const t = _cell(s);
  if (!t) return false;
  if (/^\d+$/.test(t)) return /^0\d\d$/.test(t) && !!resolveBank(t);
  if (/[\d,]+\s*원$/.test(t) || AMOUNT_RE.test(t)) return false;
  return !!resolveBank(t);
}
const looksText = (s) => { const t = _cell(s); return !!t && !looksAccount(t) && !looksAmount(t); };

/** 금액 글 → { ok, value, reason } — 정수(원)가 아니면 ok:false. */
function parseAmountCell(s) {
  const t = _cell(s);
  if (!t) return { ok: true, value: 0, blank: true };
  if (!AMOUNT_RE.test(t)) return { ok: false, value: NaN, reason: 'amount_bad' };
  const n = Number(t.replace(/[,\s원+]/g, ''));
  if (!Number.isFinite(n)) return { ok: false, value: NaN, reason: 'amount_bad' };
  if (!Number.isInteger(n)) return { ok: false, value: n, reason: 'amount_bad' };
  if (n < 0) return { ok: false, value: n, reason: 'amount_bad' };
  return { ok: true, value: n };
}

/* ── 줄·칸 나누기 ─────────────────────────────────────── */
const _isThousandHead = (t) => /^\d{1,3}$/.test(t);
const _isThousandTail = (t) => /^\d{3}원?$/.test(t);

/** 쉼표로 나눈 칸 중 「30」「000」처럼 천 단위 쉼표가 갈라 놓은 금액을 다시 붙인다. */
function _mergeThousands(parts) {
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    let cur = parts[i];
    if (_isThousandHead(cur.trim())) {
      let merged = cur.trim(), j = i;
      while (j + 1 < parts.length && _isThousandTail(parts[j + 1].trim())) { merged += ',' + parts[j + 1].trim(); j++; }
      if (j > i) { out.push(merged); i = j; continue; }
    }
    out.push(cur);
  }
  return out;
}

/** 글 전체 → { delimiter, matrix } — 빈 줄은 건너뛴다 · CRLF/CR/LF 모두 · 따옴표로 감싼 칸(구글 시트 복사) 벗기기. */
function splitText(text) {
  const raw = String(text == null ? '' : text).replace(/^\ufeff/, '');
  const lines = raw.split(/\r\n|\r|\n/).map(l => l.replace(/\u00a0/g, ' ')).filter(l => l.trim() !== '');
  const unq = (c) => { const t = c.trim(); return t.length >= 2 && t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1).replace(/""/g, '"').trim() : t; };
  let delimiter;
  if (lines.some(l => l.includes('\t'))) delimiter = 'tab';
  else if (lines.length && lines.filter(l => /\S {2,}\S/.test(l)).length * 2 >= lines.length) delimiter = 'spaces';
  else if (lines.some(l => l.includes(','))) delimiter = 'comma';
  else delimiter = 'space';
  const matrix = lines.map(l => {
    let parts;
    if (delimiter === 'tab') parts = l.split('\t');
    else if (delimiter === 'spaces') parts = l.trim().split(/ {2,}/);
    else if (delimiter === 'comma') parts = _mergeThousands(l.split(','));
    else {
      // 공백 한 칸으로만 나뉜 글 — 은행·계좌·금액이 아닌 이웃 낱말은 예금주 한 칸으로 합친다(예: Kim Min)
      const toks = l.trim().split(/\s+/); parts = [];
      for (const tk of toks) {
        const prev = parts[parts.length - 1];
        if (prev !== undefined && looksText(prev) && looksText(tk) && !looksBank(tk) && !looksBank(prev)) parts[parts.length - 1] = prev + ' ' + tk;
        else parts.push(tk);
      }
    }
    return parts.map(c => unq(c));
  });
  return { delimiter, matrix };
}

/* ── 머리글 ─────────────────────────────────────────────── */
const HEADER_ROLE = [
  ['bank', /은행|bank|금융기관/i], ['account', /계좌|account/i], ['holder', /예금주|받는\s*분|받는\s*사람|수취|성명|이름|name/i],
  ['fee', /리뷰비|수수료|리뷰/], ['product', /이체\s*금액|금액|상품|제품|입금액|amount/i],
];
const _headerRole = (h) => { const t = _cell(h); if (!t) return null; for (const [r, re] of HEADER_ROLE) if (re.test(t)) return r; return null; };

/** 머리글 낱말(칸 전체가 이 낱말일 때만 — 공백·괄호 속 설명은 뺀다). 「국민은행」「홍길동」 같은 수취인 값은 낱말이 아니다. */
const HEADER_WORDS = new Set([
  '은행', '은행명', '입금은행', '이체은행', '받는은행', '금융기관', 'bank', 'bankname',
  '계좌', '계좌번호', '입금계좌', '이체계좌', '입금계좌번호', 'account', 'accountnumber',
  '예금주', '예금주명', '받는분', '받는사람', '수취인', '수취인명', '성명', '이름', '리뷰어', 'name',
  '금액', '이체금액', '입금액', '송금액', '보낼금액', '상품값', '상품금액', '상품', '제품값', '리뷰비', '리뷰비용', '수수료', 'amount',
]);
const _headerWord = (c) => HEADER_WORDS.has(String(c || '').replace(/\([^)]*\)|（[^）]*）/g, '').replace(/\s+/g, '').toLowerCase());

/**
 * 첫 줄이 머리글인가 — **머리글 낱말이 칸 둘 이상**이고 계좌·금액 모양 칸이 없을 때만.
 * (계좌·금액이 비었거나 글자인 첫 수취인 줄을 머리글로 오해해 조용히 버리면 그 사람 돈이 빠진다 — 낱말 증거가 없으면 남겨 두고 검사에서 빨갛게 한다.)
 */
function isHeaderRow(row) {
  const cells = (row || []).map(_cell).filter(Boolean);
  if (cells.length < 2) return false;
  if (cells.some(c => looksAccount(c) || looksAmount(c))) return false;
  return cells.filter(_headerWord).length >= 2;
}

/* ── 칸 역할 알아맞히기 ───────────────────────────────── */
/**
 * @returns {{ roles: string[], ambiguous: boolean, notes: string[], columns: Array}}
 *   roles[i] = 칸 i 의 역할(ROLES). ambiguous = 직원이 눈으로 확인해야 하는 경우(칸 둘이 같은 모양 · 모양으로 못 정함 · 역할 빠짐).
 */
function detectColumns(matrix, headerRow) {
  const width = Math.max(0, ...matrix.map(r => r.length), headerRow ? headerRow.length : 0);
  const n = matrix.length || 1;
  const cols = [];
  for (let c = 0; c < width; c++) {
    let acct = 0, amt = 0, bank = 0, text = 0, blank = 0;
    for (const r of matrix) {
      const v = _cell(r[c]);
      if (!v) { blank++; continue; }
      if (looksAccount(v)) acct++;
      else if (/^\d+$/.test(v) && looksBank(v)) { text++; bank++; }   // 은행 코드 칸(088 같은 3자리 0 시작)
      else if (looksAmount(v)) amt++;
      else { text++; if (looksBank(v)) bank++; }
    }
    cols.push({ index: c, acct, amt, bank, text, blank, filled: n - blank, hint: headerRow ? _headerRole(headerRow[c]) : null });
  }
  const roles = new Array(width).fill('skip');
  const notes = [];
  let ambiguous = false;
  const ratio = (x, c) => (c.filled ? x / c.filled : 0);
  // ① 계좌 — 계좌 모양이 가장 많은 칸(60% 이상)
  const acctCols = cols.filter(c => ratio(c.acct, c) >= 0.6).sort((a, b) => b.acct - a.acct || a.index - b.index);
  if (acctCols.length) roles[acctCols[0].index] = 'account';
  if (acctCols.length > 1) { ambiguous = true; notes.push('계좌처럼 보이는 칸이 둘 이상입니다.'); }
  // ② 금액 — 금액 모양 칸(60% 이상) · 둘이면 왼쪽 = 상품값, 오른쪽 = 리뷰비(머리글이 말해 주면 그것)
  const amtCols = cols.filter(c => roles[c.index] === 'skip' && ratio(c.amt, c) >= 0.6).sort((a, b) => a.index - b.index);
  if (amtCols.length === 1) roles[amtCols[0].index] = amtCols[0].hint === 'fee' ? 'fee' : 'product';
  else if (amtCols.length >= 2) {
    const hinted = amtCols.map(c => c.hint);
    if (hinted[0] === 'fee' && hinted[1] === 'product') { roles[amtCols[0].index] = 'fee'; roles[amtCols[1].index] = 'product'; }
    else { roles[amtCols[0].index] = 'product'; roles[amtCols[1].index] = 'fee'; }
    if (!(hinted.includes('fee') && hinted.includes('product'))) { ambiguous = true; notes.push('금액 칸이 둘입니다 — 왼쪽을 상품값, 오른쪽을 리뷰비로 읽었습니다. 맞는지 확인해 주세요.'); }
    for (const c of amtCols.slice(2)) { ambiguous = true; notes.push('금액 칸이 셋 이상입니다 — 셋째부터는 쓰지 않습니다.'); }
  }
  // ③ 은행 — 은행 이름으로 읽히는 칸(50% 이상 · 가장 많은 칸)
  const bankCols = cols.filter(c => roles[c.index] === 'skip' && c.text > 0 && ratio(c.bank, c) >= 0.5).sort((a, b) => b.bank - a.bank || a.index - b.index);
  let bankIdx = -1;
  if (bankCols.length) {
    bankIdx = bankCols[0].index; roles[bankIdx] = 'bank';
    if (bankCols.length > 1) { ambiguous = true; notes.push('은행 이름처럼 보이는 칸이 둘 이상입니다.'); }
  }
  // ④ 글자 칸 — 은행이 이름으로 안 읽히면 계좌 바로 왼쪽 글자 칸을 은행으로, 나머지 글자 칸을 예금주로
  const textCols = cols.filter(c => roles[c.index] === 'skip' && ratio(c.text, c) >= 0.5);
  const acctIdx = roles.indexOf('account');
  if (bankIdx < 0 && textCols.length) {
    const left = textCols.filter(c => acctIdx < 0 || c.index < acctIdx).sort((a, b) => b.index - a.index)[0];
    if (textCols.length >= 2 && left) { bankIdx = left.index; roles[bankIdx] = 'bank'; ambiguous = true; notes.push('은행 이름을 알아보지 못해 계좌 왼쪽 칸을 은행으로 읽었습니다.'); }
    else if (cols.some(c => c.bank > 0 && c.index === textCols[0].index)) { /* 은행 이름이 일부만 읽힘 — 아래에서 예금주가 됨 */ }
  }
  const holderCands = cols.filter(c => roles[c.index] === 'skip' && ratio(c.text, c) >= 0.5);
  if (holderCands.length) {
    // 계좌 바로 오른쪽 글자 칸 → 없으면 가장 왼쪽
    const right = holderCands.filter(c => acctIdx >= 0 && c.index > acctIdx).sort((a, b) => a.index - b.index)[0];
    const pick = right || holderCands.sort((a, b) => a.index - b.index)[0];
    roles[pick.index] = 'holder';
    if (holderCands.length > 1) { ambiguous = true; notes.push('예금주로 보이는 글자 칸이 둘 이상입니다 — 나머지는 쓰지 않습니다.'); }
  }
  // ⑤ 머리글이 말해 주는 칸이 모양 판정과 다르면 알린다(모양을 따른다 — 머리글이 틀려도 돈이 엉뚱한 칸을 읽지 않게)
  for (const c of cols) if (c.hint && c.hint !== roles[c.index] && roles[c.index] !== 'skip' && !(c.hint === 'product' && roles[c.index] === 'fee')) { ambiguous = true; notes.push(`머리글 「${_cell(headerRow[c.index])}」과 칸 모양이 다릅니다 — 모양을 따랐습니다.`); }
  for (const need of ['bank', 'account', 'holder']) if (!roles.includes(need)) { ambiguous = true; notes.push(`${ROLE_LABEL[need]} 칸을 찾지 못했습니다 — 칸마다 역할을 골라 주세요.`); }
  if (!roles.includes('product') && !roles.includes('fee')) { ambiguous = true; notes.push('금액 칸을 찾지 못했습니다 — 칸마다 역할을 골라 주세요.'); }
  return { roles, ambiguous, notes, columns: cols.map(c => ({ index: c.index, role: roles[c.index], header: headerRow ? _cell(headerRow[c.index]) : '' })) };
}

/* ── 줄 해석 · 문제 찾기 ──────────────────────────────── */
const PROBLEM_TEXT = Object.freeze({
  bank_missing: '은행이 비어 있습니다',
  bank_unknown: '은행 이름을 알 수 없습니다(정식 이름·표에 있는 별칭만 인정)',
  account_missing: '계좌번호가 비어 있습니다',
  account_bad: '계좌번호는 숫자 8~16자리여야 합니다',
  holder_missing: '예금주가 비어 있습니다',
  amount_zero: '금액이 0원입니다',
  amount_bad: '금액은 0보다 큰 정수(원)여야 합니다',
  amount_too_big: `한 줄은 ${MAX_LINE_AMOUNT.toLocaleString('en-US')}원까지입니다`,
  dup_in_paste: '붙여 넣은 글 안에 같은 줄이 있습니다(같은 은행·계좌·금액)',
  dup_staged: '이미 목록에 담아 둔 같은 줄이 있습니다(같은 작업·계좌·금액)',
  dup_existing: '같은 작업·계좌·금액이 이미 다른 대량이체에 있습니다(대기·입금 완료)',
});

/**
 * 줄 하나(칸 배열 + 역할) → 해석된 줄. 문제는 problems(코드 배열)로 — 고치지 않는다.
 * 같은 칸에 역할이 둘 이상 겹치면 안 되는 점은 호출부(setRoles)가 막는다.
 */
function interpretRow(cells, roles) {
  const pick = (role) => { const i = roles.indexOf(role); return i >= 0 ? _cell(cells[i]) : ''; };
  const bankRaw = pick('bank'), accountRaw = pick('account'), holder = pick('holder').replace(/\s+/g, ' ');
  const productCell = pick('product'), feeCell = pick('fee');
  const problems = [];
  let bankName = bankRaw, bankCode = '';
  if (!bankRaw) problems.push('bank_missing');
  else { const b = /^\d+$/.test(bankRaw) && !/^0\d\d$/.test(bankRaw) ? null : resolveBank(bankRaw); if (b) { bankName = b.name; bankCode = b.code; } else problems.push('bank_unknown'); }
  const account = normalizeAccount(accountRaw);
  if (!accountRaw) problems.push('account_missing');
  else if (!ACCOUNT_RE.test(accountRaw) || account.length < 8 || account.length > 16) problems.push('account_bad');
  if (!holder) problems.push('holder_missing');
  const p = parseAmountCell(productCell), f = parseAmountCell(feeCell);
  let productAmount = p.ok ? p.value : 0, feeAmount = f.ok ? f.value : 0;
  if (!p.ok || !f.ok) problems.push('amount_bad');
  else {
    const total = productAmount + feeAmount;
    if (total === 0) problems.push('amount_zero');
    else if (total > MAX_LINE_AMOUNT) problems.push('amount_too_big');
  }
  return { bankRaw, bankName, bankCode, bankAccount: account, accountRaw, accountHolder: holder, productRaw: productCell, feeRaw: feeCell, productAmount, feeAmount, amount: (p.ok && f.ok) ? productAmount + feeAmount : 0, problems };
}

/** 줄 목록 안의 같은 줄(은행 코드 + 계좌 숫자 + 금액)을 표시한다 — 처음 나온 줄은 그대로 · 뒤에 나온 줄에 dup_in_paste. */
function markPasteDuplicates(rows) {
  const seen = new Map();
  for (const r of rows) {
    if (r.problems.some(p => p === 'bank_missing' || p === 'bank_unknown' || p === 'account_missing' || p === 'account_bad' || p === 'amount_bad' || p === 'amount_zero')) continue;
    const key = [r.bankCode, r.bankAccount, r.amount].join('|');
    if (seen.has(key)) { if (!r.problems.includes('dup_in_paste')) r.problems.push('dup_in_paste'); r.dupOf = seen.get(key); } else seen.set(key, r.n);
  }
  return rows;
}

/**
 * 글 한 덩이 → 미리보기 재료.
 * @param {string} text
 * @param {{ roles?: string[] }} [opt]  roles 를 주면(직원이 칸 역할을 고른 경우) 그대로 쓴다 — 알아맞히지 않는다.
 * @returns {{ ok, error?, delimiter, headerSkipped, header, roles, ambiguous, notes, columns, matrix, rows, count, total, problemCount }}
 */
function parsePaste(text, opt = {}) {
  const { delimiter, matrix: all } = splitText(text);
  if (!all.length) return { ok: false, error: '붙여 넣은 글이 비어 있습니다.', rows: [], count: 0, total: 0, problemCount: 0 };
  let header = null, matrix = all;
  if (isHeaderRow(all[0]) && all.length >= 1) { header = all[0]; matrix = all.slice(1); }
  if (!matrix.length) return { ok: false, error: '머리글만 있고 줄이 없습니다.', delimiter, headerSkipped: !!header, rows: [], count: 0, total: 0, problemCount: 0 };
  if (matrix.length > MAX_PASTE_ROWS) {
    return { ok: false, code: 'direct_too_many', error: `한 번에 ${MAX_PASTE_ROWS.toLocaleString('en-US')}줄까지 담을 수 있습니다 — 지금 ${matrix.length.toLocaleString('en-US')}줄입니다. 나눠서 붙여 넣어 주세요.`, rows: [], count: matrix.length, total: 0, problemCount: 0 };
  }
  const width = Math.max(...matrix.map(r => r.length), header ? header.length : 0);
  let det;
  if (Array.isArray(opt.roles) && opt.roles.length) {
    const roles = Array.from({ length: width }, (_, i) => ROLES.includes(opt.roles[i]) ? opt.roles[i] : 'skip');
    det = { roles, ambiguous: false, notes: [], columns: roles.map((r, i) => ({ index: i, role: r, header: header ? _cell(header[i]) : '' })) };
    // 같은 역할이 두 칸에 있으면(skip 제외) 첫 칸만 쓴다 — 두 번째는 쓰지 않는다
    const used = new Set();
    det.roles = det.roles.map(r => { if (r === 'skip') return r; if (used.has(r)) { det.ambiguous = true; det.notes.push(`「${ROLE_LABEL[r]}」 칸이 둘입니다 — 첫 칸만 읽습니다.`); return 'skip'; } used.add(r); return r; });
    det.columns = det.roles.map((r, i) => ({ index: i, role: r, header: header ? _cell(header[i]) : '' }));
    for (const need of ['bank', 'account', 'holder']) if (!det.roles.includes(need)) { det.ambiguous = true; det.notes.push(`${ROLE_LABEL[need]} 칸이 없습니다.`); }
    if (!det.roles.includes('product') && !det.roles.includes('fee')) { det.ambiguous = true; det.notes.push('금액 칸이 없습니다.'); }
  } else det = detectColumns(matrix, header);
  const rows = matrix.map((cells, i) => ({ n: i + 1, cells: Array.from({ length: width }, (_, c) => _cell(cells[c])), ...interpretRow(cells, det.roles) }));
  markPasteDuplicates(rows);
  const problemCount = rows.filter(r => blockingProblems(r).length).length;
  return { ok: true, delimiter, headerSkipped: !!header, header: header ? header.map(_cell) : null, roles: det.roles, ambiguous: det.ambiguous, notes: det.notes, columns: det.columns,
    rows, count: rows.length, total: rows.reduce((a, r) => a + (r.amount || 0), 0), problemCount };
}

/**
 * 표(그리드)에 붙여 넣을 칸 나누기 — 줄을 해석하지 않고 **칸 배열만** 돌려준다(어느 칸에 놓을지는 화면이 정한다).
 * 머리글 줄은 건너뛰고, 칸 역할은 알아맞혀 함께 돌려준다(화면은 빈 표에 처음 붙일 때만 그 역할을 쓴다).
 * @returns {{ ok, error?, code?, delimiter, headerSkipped, matrix: string[][], width, roles, ambiguous, notes, columns }}
 */
function gridFromText(text) {
  const { delimiter, matrix: all } = splitText(text);
  if (!all.length) return { ok: false, error: '붙여 넣은 글이 비어 있습니다.', matrix: [], width: 0 };
  let header = null, matrix = all;
  if (isHeaderRow(all[0])) { header = all[0]; matrix = all.slice(1); }
  if (!matrix.length) {   // 글자 한 줄이 머리글처럼 보여도 표에 붙일 때는 그대로 놓는다(표 중간에 붙이는 한 줄일 수 있다)
    const w0 = Math.max(...all.map(r => r.length));
    return { ok: true, delimiter, headerSkipped: false, matrix: [], full: all.map(r => Array.from({ length: w0 }, (_, c) => _cell(r[c]))), width: w0, roles: [], ambiguous: false, notes: [], columns: [], count: all.length };
  }
  if (matrix.length > MAX_PASTE_ROWS) {
    return { ok: false, code: 'direct_too_many', error: `한 번에 ${MAX_PASTE_ROWS.toLocaleString('en-US')}줄까지 담을 수 있습니다 — 지금 ${matrix.length.toLocaleString('en-US')}줄입니다. 나눠서 붙여 넣어 주세요.`, matrix: [], width: 0, count: matrix.length };
  }
  const width = Math.max(...matrix.map(r => r.length), header ? header.length : 0);
  const det = detectColumns(matrix, header);
  const pad = (r) => Array.from({ length: width }, (_, c) => _cell(r[c]));
  // matrix = 머리글을 뺀 줄(빈 표 첫 칸에 붙일 때) · full = 머리글 포함 그대로(표 중간에 붙일 때는 스프레드시트처럼 글자 그대로 놓는다)
  return { ok: true, delimiter, headerSkipped: !!header, matrix: matrix.map(pad), full: all.map(pad), width,
    roles: det.roles, ambiguous: det.ambiguous, notes: det.notes, columns: det.columns, count: matrix.length };
}

/** 직원이 표에서 고친 줄(구조화된 값)을 다시 해석한다 — 글 나누기 없이 같은 규칙으로. */
function revalidateRows(list) {
  const arr = Array.isArray(list) ? list : [];
  const rows = arr.map((x, i) => {
    const cells = [x.bankName ?? x.bankRaw ?? '', x.bankAccount ?? x.accountRaw ?? '', x.accountHolder ?? '', x.productAmount == null || x.productAmount === '' ? '' : String(x.productAmount), x.feeAmount == null || x.feeAmount === '' ? '' : String(x.feeAmount)];
    const out = interpretRow(cells, ['bank', 'account', 'holder', 'product', 'fee']);
    return { n: Number.isInteger(x.n) ? x.n : i + 1, cells, ...out, dupOk: x.dupOk === true };
  });
  markPasteDuplicates(rows);
  return { rows, count: rows.length, total: rows.reduce((a, r) => a + (r.amount || 0), 0), problemCount: rows.filter(r => blockingProblems(r).length).length };
}

const DUP_PROBLEMS = new Set(['dup_in_paste', 'dup_staged', 'dup_existing']);
/** 담기를 막는 문제 — 중복 문제는 직원이 「그래도 담기」로 확인한 줄(dupOk)이면 막지 않는다(그 밖의 문제는 항상 막는다). */
function blockingProblems(row) {
  const ps = (row && row.problems) || [];
  return row && row.dupOk === true ? ps.filter(p => !DUP_PROBLEMS.has(p)) : ps.slice();
}

module.exports = {
  DUP_PROBLEMS, blockingProblems,
  ROLES, ROLE_LABEL, PROBLEM_TEXT, MAX_PASTE_ROWS, MAX_LINE_AMOUNT,
  looksAccount, looksAmount, looksBank, parseAmountCell, splitText, isHeaderRow, detectColumns, interpretRow, markPasteDuplicates, parsePaste, gridFromText, revalidateRows,
};
