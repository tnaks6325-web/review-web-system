'use strict';
const crypto = require('crypto');
/**
 * 리뷰비 입금 M2 — 이체결과 파일 반영
 *
 *  흐름 = ① 결과 파일 업로드 → ② 해석(`utils/paymentResultParse`) → ③ 회차 건과 짝 맞추기
 *        → ④ **사람이 확인 화면에서 [이대로 반영]** → ⑤ 성공 건만 입금 기록.
 *
 * ★★ 미리보기(preview)는 입금·실패 상태를 바꾸지 않고, 마스킹된 확인 이력만 남긴다.
 * ★★ 반영은 **서버가 파일을 다시 해석·재매칭**한다 — 화면이 보낸 결과 목록을 믿지 않는다
 *    (낡은 화면·조작 요청이 그대로 "입금완료"가 되면 되돌릴 수 없다).
 * ★★ 입금 기록은 `paymentApply.service` **한 벌**(수동 처리와 같은 함수) —
 *    `review_index PAID` + `payment_records` + 무시트 작업표 칸 / 시트 칸·큐.
 * ★ 입금칸에 찍는 시각은 **결과 파일의 실제 이체시점**(사용자 확정 ④) — '지금'이 아니다.
 *
 * ★★ 멱등·이중입금 방지(완화 금지)
 *   · 처리 대상은 **`pending` 항목뿐**. 이미 `paid` 인 건은 어떤 파일을 다시 올려도 건드리지 않는다
 *     → 같은 파일을 두 번 올려도 두 번 입금되지 않는다.
 *   · 결과 파일에 없는 건은 **`pending` 그대로 둔다**(실패로 내리지 않는다). 실패로 내리면 그 행이
 *     부분유니크에서 빠져 다음 회차에 다시 담기는데, 실제로는 이체가 됐고 파일만 부분적일 수 있어
 *     **이중입금**이 된다. 그래서 "결과 없음"은 화면이 고지하고 사람이 파일을 다시 받아 올린다
 *     (재반영은 열려 있다 — 위의 pending-only 규칙이 그것을 안전하게 만든다).
 *   · 은행이 실패로 답한 건만 `failed` → 부분유니크에서 빠져 **다음 회차에 다시 담긴다**(재이체 경로).
 */

/* ★ 테스트에서 실제 실행이 가능하도록 pool 을 지연 해석한다(레포 관용구 `__setPoolForTest`). */
let _pool;
function _db() { if (!_pool) _pool = require('../db/pool'); return _pool; }
function __setPoolForTest(p) { _pool = p || null; }
const { logger } = require('../utils/logger');
const { formatDepositStamp } = require('../utils/depositStamp');
const { loadSheetAoa } = require('../utils/spreadsheetLoad');
const { parseResultAoa, matchResults, digitsOnly, parseTransferAt } = require('../utils/paymentResultParse');
const { extractAmountNumber } = require('../utils/paymentAmount');
const { loadWorkboardAmounts, workboardAmountKey } = require('./paymentWorkboardAmount.service');
let paymentApply = require('./paymentApply.service');
const { recordDeposits } = paymentApply;
function __setPaymentApplyForTest(v) { paymentApply = v || require('./paymentApply.service'); }
const { rebuildLedgers } = require('./sheetlessLedger.service');
const paymentProof = require('./paymentProof.service');
const paymentExternalWork = require('./paymentExternalWork.service');   // 결정 317 — 리뷰웹 밖 작업 표시(미확인에서 뺀다)

const MAX_BASE64 = 16 * 1024 * 1024;   // base64 는 원본의 약 1.34배 — 12MB 파일까지 수용

class ResultError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

function decideAutoApply({ summary, duplicateApplied = false }) {
  const s = summary || {};
  const items = Number(s.items) || 0;
  const matched = Number(s.matched) || 0;
  const matchRate = items ? matched / items : 0;
  const blockers = [];
  if (!items) blockers.push('no_pending_items');
  /* 일치율은 파일 완전성 확인 정보일 뿐 반영 게이트가 아니다. 계좌+금액으로
     정확히 짝지어진 이체 결과는 일부 파일이어도 안전하게 기록할 수 있다.
     파일에 없는 대상은 applyResultFile 에서 pending 으로 그대로 남는다. */
  else if (!matched) blockers.push('no_matched_results');
  /* 회차 밖 행은 파일에 그대로 보여 주되, 이 회차의 매칭 성공 건을 막지는 않는다.
     실제 반영 대상은 pairs 로 짝지어진 행뿐이므로 밖의 행이 다른 회차에 섞여도
     이 회차의 입금일을 누락시키지 않는다. */
  if (duplicateApplied) blockers.push('duplicate_file');
  return { allowed: blockers.length === 0, matchRate, blockers };
}

/**
 * 결과 파일이 그 대량이체의 「전체 결과」인가 「일부만 담긴 파일」인가 — 판정 단일 출처(결정 482).
 *   전체(full)  = 맞는 줄이 파일 줄의 절반 초과 · 또는 그 대량이체 대상의 절반 초과(2줄 이상) — 결정 309·317 기준 그대로.
 *                 파일에 없는 대상 = 계좌 오류로 은행이 뺀 사람 = 이체 실패(종전 그대로).
 *   일부(partial) = 맞는 줄이 1줄 이상이지만 위 둘 다 못 넘음 — 직원이 블로그 등 밖의 줄에 리뷰웹 사람 몇 명만 섞어 보낸 파일.
 *                 ★ 맞는 사람만 결과대로 적고, 파일에 없는 대상은 실패로 바꾸지 않고 처리 전(pending)으로 둔다(실패 안내도 없음).
 * @param {{ matched:number, fileRows:number, batchTotal:number }} c  맞는 줄 수 · 파일의 계좌+금액 줄 수 · 그 대량이체의 취소 안 된 대상 수
 */
function resultFileCoverage({ matched, fileRows, batchTotal }) {
  const n = Number(matched) || 0;
  if (n <= 0) return 'none';
  const coversFile = n * 2 > (Number(fileRows) || 0);
  const coversBatch = n >= 2 && n * 2 > (Number(batchTotal) || 0);
  return (coversFile || coversBatch) ? 'full' : 'partial';
}

/** 파일 줄(계좌+금액이 있는 줄)과 대상 목록을 계좌 숫자+금액으로 1:1 소비해 맞는 줄 수를 센다(줄 순서 무관 · 결정 186). */
function _countKeyOverlap(fileRows, items) {
  const have = new Map();
  for (const it of items) {
    const k = `${digitsOnly(it.bankAccount != null ? it.bankAccount : it.bank_account)}|${Number(it.amount) || 0}`;
    have.set(k, (have.get(k) || 0) + 1);
  }
  let n = 0;
  for (const r of fileRows) {
    const k = `${digitsOnly(r.accountDigits)}|${Number(r.amount) || 0}`;
    if ((have.get(k) || 0) > 0) { have.set(k, have.get(k) - 1); n++; }
  }
  return n;
}

function _depositDateFromResultStamp(value) {
  const stamp = formatDepositStamp(value);
  return /^\d{1,2}\/\d{1,2} \d{2}:\d{2}$/.test(stamp) ? stamp : '';
}

function _depositDateFromPaidAt(value) {
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(d);
  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  return formatDepositStamp(`${p.month}/${p.day} ${p.hour === '24' ? '00' : p.hour}:${p.minute}`);
}

async function _saveBoardWriteOutcome({ batchId, outcome, stamp, by }) {
  await _db().query(
    `UPDATE payment_batches
        SET board_recorded_count = $2,
            board_queued_count = $3,
            board_skipped_count = $4,
            board_failed_count = $5,
            board_stamp = $6,
            board_recorded_at = NOW(),
            board_recorded_by = $7
      WHERE id = $1`,
    [batchId, outcome.recorded, outcome.queued, outcome.skipped, outcome.failed, stamp || '', by || 'payment']);
}

/**
 * 회차 단위 작업보드 입금칸 기록 — 결과 반영·소급 백필의 **공용 실행부**.
 *
 * ★★ **건별 장부 재생성 금지(완화 금지 — 2026-08-19 회차 #12 실사고)**
 *   종전 결과 반영 경로는 `markDepositCells` 를 기본값으로 불러, 한 건 쓸 때마다 그 탭 장부를
 *   통째로 다시 만들었다(`sheetlessStatus._writeCellAndRebuild`). 517건·20탭 회차에서 300~800행
 *   재생성이 **517번 직렬**로 돌아 커밋 뒤 루프가 **6번째에서 끊겼고**, 입금 원장은 517건인데
 *   작업보드 입금일은 **5건만** 남았다. 게다가 루프 끝의 `_saveBoardWriteOutcome` 에 도달하지
 *   못해 `board_*` 가 전부 0 → 화면은 "입금일 미기록"이라고만 말했다.
 *   → 쓰기는 모아서 하고 **탭당 1회만** 재생성한다(같은 회차 실측: 517건 약 40초).
 *
 * ★ 재생성은 **탭 단위로 격리**한다 — 한 탭이 실패해도 나머지 탭은 계속 간다. 값은 이미
 *   작업표(`campaign_participants.row_json`)에 있으므로 다음 재생성에 자동 반영된다.
 * ★ 무시트 판정은 `utils/sheetlessScope` 단일 출처(시트 기반 탭은 애초에 재생성 대상이 아니다).
 *   백필 경로처럼 호출부가 `sheetless` 를 이미 알고 있으면 그 값을 쓴다(조회 순증 0).
 * ★ 반환 모양은 종전과 동일하다(`recorded/queued/skipped/failed`) — 호출부가 자기 사유
 *   (날짜 없는 건 등)를 `skipped` 에 더한다.
 */
async function _rebuildTouchedLedgers(items, by) {
  const tabs = [...new Map((items || [])
    .map(x => [`${x.sheetId}\u0000${x.tabName}`, x])).values()];
  for (const tab of tabs) {
    if (!tab.sheetId || !tab.tabName) continue;
    try {
      if (tab.sheetless !== true) {
        const sheetless = await require('../utils/sheetlessScope').isSheetless(_db(), tab.sheetId, tab.tabName);
        if (!sheetless) continue;   // 시트 기반 탭 — 장부는 시트에서 만들어진다
      }
      await rebuildLedgers({ sheetId: tab.sheetId, tabName: tab.tabName, by: by || 'payment' });
    } catch (e) {
      logger.warn(`[paymentResult] 입금일 기록 후 장부 재생성 실패(값은 작업표에 남음) tab=${tab.tabName}: ${e.message}`);
    }
  }
}

async function _writeBoardDeposits(items, { by } = {}) {
  const list = Array.isArray(items) ? items : [];
  const writeResult = await paymentApply.markDepositCells(list,
    { by: by || 'payment', deferSheetlessRebuild: true }) || {};
  await _rebuildTouchedLedgers(list, by);
  const verification = await paymentApply.verifyDepositCells(list) || {};
  const queued = Number(writeResult.queued) || 0;
  const verificationMissing = Math.max(0, (Number(verification.missing) || 0) - queued);
  return {
    recorded: Number(verification.verified) || 0,
    queued,
    skipped: Number(writeResult.skipped) || 0,
    failed: (Number(writeResult.failed) || 0) + verificationMissing,
  };
}

/** DB 행 → 짝맞추기 입력 모양(파서는 DB 컬럼명을 모른다) */
/* 결정 292 — 리뷰비만 보낸 회차 항목인가(판정 = payment.service.isFeeOnlyItem 단일 출처 · 지연 require — 순환 방지).
   이런 건은 입금 칸(업체가 보낸 제품비 기록)·리뷰어 "페이백 완료"(review_index PAID)를 건드리지 않는다(paymentApply). */
function _feeOnly(it) { return require('./payment.service').isFeeOnlyItem(it); }

function _itemView(r) {
  return {
    id: r.id,
    sheetId: r.sheet_id, tabName: r.tab_name, rowIndex: r.row_index,
    reviewerName: r.reviewer_name || '', phone8: r.phone8 || '',
    bankName: r.bank_name || '', bankAccount: r.bank_account || '',
    accountHolder: r.account_holder || '',
    productPrice: Number(r.product_price || 0), reviewFee: Number(r.review_fee || 0),
    amount: Number(r.amount || 0),
    transferMemo: r.transfer_memo || '',
    isQna: r.is_qna === true,   // 결정 321 4단계 — isFeeOnlyItem 판정 재료
    zeroPricePurchase: r.zero_price_purchase === true,   // 결정 376 — 0원 구매 · 리뷰비만(isFeeOnlyItem 판정 재료)
    status: r.status, failReason: r.fail_reason || '', resultStatus: r.result_status || '',
    directKind: r.direct_kind || null,   // 결정 455 — 직접 추가 줄(수동 대조·입금 기록 대상이 아니다)
  };
}

/** 화면에 내려줄 건 정보 — ★ 계좌는 뒤 4자리만(확인 화면에 전체 계좌를 늘리지 않는다) */
function _pairView(p) {
  const it = p.item;
  return {
    itemId: it.id,
    reviewerName: it.reviewerName,
    tabName: it.tabName,
    rowIndex: it.rowIndex,
    amount: it.amount,
    accountTail: digitsOnly(it.bankAccount).slice(-4),
    bankName: it.bankName,
    holder: it.accountHolder,
    memo: it.transferMemo,
    status: it.status,
    /* ★ 이미 처리된 건(paid/failed)의 표시는 **항목 상태가 정한다** — 라벨링 2차가 결과 줄을
         붙여도 판정을 바꾸지 않는다(2차는 이체시각을 채우려고 붙이는 것뿐이다).
         이 분기가 없으면 실패로 확정된 건이 파일의 성공 줄과 짝지어져 '성공'으로 보인다. */
    outcome: it.status === 'paid' ? 'already_paid'
           : it.status === 'failed' ? 'not_in_file'
           : !p.result ? 'not_in_file'
           : (p.success ? 'success' : 'failed'),
    resultStatus: p.result ? p.result.statusRaw : '',
    transferredAt: p.result ? p.result.transferredStamp : '',
    resultSeq: p.result ? p.result.seq : null,
  };
}

/**
 * 파일을 해석하고 회차 건과 짝을 맞춘다(쓰기 0).
 * @returns {{batch, parse, pairs, view, unmatchedResults, orderAssigned, summary}}
 */
/**
 * 다른 회차 결과 파일을 이 회차에 올리는 것을 막는다(결정 293 — 2026-10 76회차에 78회차 파일이 올라가 가짜 '미확인' 251건).
 * 파일 줄의 계좌+금액이 이 회차와는 절반도 안 맞고, 앞뒤 14일 안의 다른 한 회차와 80% 이상 맞으면 거부한다.
 * ★ 두 회차를 한 번에 이체한 파일(각각 절반쯤 맞음)은 막지 않는다. 줄이 5개 미만이면 판단하지 않는다.
 */
async function _assertFileBelongsToBatch(b, items, fileRows) {
  const rows = (fileRows || []).filter(r => r && r.accountDigits);
  if (rows.length < 5) return;
  const keyOf = (acct, amount) => `${digitsOnly(acct)}|${Number(amount) || 0}`;
  const overlap = (list) => {
    const have = new Map();
    for (const it of list) { const k = keyOf(it.bankAccount != null ? it.bankAccount : it.bank_account, it.amount); have.set(k, (have.get(k) || 0) + 1); }
    let n = 0;
    for (const r of rows) { const k = keyOf(r.accountDigits, r.amount); if ((have.get(k) || 0) > 0) { have.set(k, have.get(k) - 1); n++; } }
    return n;
  };
  const mine = overlap(items);
  if (mine * 2 >= rows.length) return;
  const { rows: others } = await _db().query(
    `SELECT b.id, b.seq, i.bank_account, i.amount
       FROM payment_batches b JOIN payment_batch_items i ON i.batch_id = b.id
      WHERE b.id <> $1 AND b.bank = $2 AND b.status <> 'cancelled'
        AND b.created_at BETWEEN $3::timestamptz - INTERVAL '14 days' AND $3::timestamptz + INTERVAL '14 days'`,
    [b.id, b.bank, b.created_at]);
  const byBatch = new Map();
  for (const r of others) { if (!byBatch.has(r.id)) byBatch.set(r.id, { seq: r.seq, items: [] }); byBatch.get(r.id).items.push(r); }
  let best = null;
  for (const v of byBatch.values()) { const n = overlap(v.items); if (!best || n > best.n) best = { seq: v.seq, n }; }
  if (best && best.n * 5 >= rows.length * 4) {
    throw new ResultError('wrong_batch',
      `이 파일은 #${best.seq} 대량이체 결과로 보입니다(이 대량이체와 맞는 줄 ${mine}/${rows.length} · #${best.seq} 대량이체와 ${best.n}/${rows.length}). #${best.seq} 대량이체에 올려 주세요.`);
  }
}

async function _analyze(batchId, fileName, base64) {
  if (!batchId) throw new ResultError('bad_request', '대량이체를 지정해 주세요.');
  if (!base64) throw new ResultError('bad_request', '파일이 비어 있습니다.');
  if (String(base64).length > MAX_BASE64) throw new ResultError('too_large', '파일이 너무 큽니다(12MB 초과).');

  const { rows: [b] } = await _db().query(`SELECT * FROM payment_batches WHERE id = $1`, [batchId]);
  if (!b) throw new ResultError('not_found', '대량이체를 찾을 수 없습니다.');
  if (b.status === 'cancelled') throw new ResultError('cancelled', '취소된 대량이체입니다.');

  let buf;
  try { buf = Buffer.from(String(base64), 'base64'); }
  catch (_) { throw new ResultError('bad_file', '파일을 읽지 못했습니다.'); }

  const loaded = loadSheetAoa(buf, fileName || '');
  if (!loaded.ok) throw new ResultError('bad_file', loaded.error);

  const parse = parseResultAoa(loaded.aoa, { expectBank: b.bank });
  if (!parse.ok) throw new ResultError('parse_failed', parse.error);

  const { rows: itemRows } = await _db().query(
    `SELECT * FROM payment_batch_items WHERE batch_id = $1 ORDER BY created_at, id`, [batchId]);
  const items = itemRows.map(_itemView);
  await _assertFileBelongsToBatch(b, items, parse.rows);

  /* ★ 짝맞추기 대상은 **아직 처리되지 않은 건(pending)** 뿐 —
       이미 paid 인 건을 대상에 넣으면 같은 결과 줄을 두 번 소비해 뒤 건이 "결과 없음"이 된다. */
  const targets = items.filter(it => it.status === 'pending');
  const m = matchResults(targets, parse.rows);

  /* ★★ 2차는 **라벨링 전용**(반영 대상 아님) — 이미 처리된 건에도 결과 줄을 붙여 본다.
       왜: 반영이 끝난 뒤 같은 파일을 다시 올리면 pending 이 0 이라 파일의 **모든 줄이
       "짝 없음"** 이 되어 화면이 그것을 "미확인 이체"라고 불렀다(2026-08-19 회차 #12:
       실제 미확인은 1건인데 **518건**으로 표시). 미확인 행에는 [작업 검색·대조] → 승인
       경로가 붙어 있어, 이미 입금된 517건에 **이중 입금**을 낼 입구가 열려 있었다.
     ★★ **판별은 정보 일치(계좌 숫자 + 금액)뿐 — 줄 번호를 근거로 쓰지 않는다**(사용자 확정
       2026-08-19): 은행 다건이체는 **내려받은 순서대로 이체되지 않는 경우가 있어** 결과 파일의
       행 순서가 회차 순서와 다를 수 있다. `matchResults` 의 키가 이미 계좌+금액이라 순서가
       뒤바뀌어도 같은 결과가 나온다(실측: 파일을 역순으로 뒤집어도 미확인 1건 동일).
     ★ **1차에서 안 쓰인 줄만** 넘긴다 — 결과 줄은 1:1 로 소비되므로, 은행이 **진짜로 두 번**
       보낸 경우 두 번째 줄은 짝지을 항목이 남지 않아 **그대로 미확인으로 남는다**(실측 확인).
       즉 이 2차는 중복 이체를 숨기지 않는다. */
  const labeled = matchResults(items.filter(it => it.status !== 'pending'), m.unmatchedResults);
  const donePairs = labeled.pairs.map(p => ({ ...p, reason: 'already' }));

  /* 결정 482 — 이 파일이 이 대량이체의 전체 결과인가(파일에 없음 = 실패) · 일부만 담긴 파일인가(파일에 없음 = 그대로).
       대상 = 취소 안 된 모든 항목(완료 포함) · 파일 줄 = 계좌+금액이 있는 줄 — findBatchForResultFile 과 같은 셈. */
  const liveItems = items.filter(it => it.status !== 'cancelled');
  const fileKeyRows = (parse.rows || []).filter(r => r && r.accountDigits && Number(r.amount));
  const coverage = resultFileCoverage({
    matched: _countKeyOverlap(fileKeyRows, liveItems), fileRows: fileKeyRows.length, batchTotal: liveItems.length,
  });
  const partial = coverage === 'partial';

  return {
    batch: b,
    parse,
    format: loaded.format,
    pairs: m.pairs,
    view: [...m.pairs, ...donePairs].map(_pairView),
    /* 미확인 = **양쪽 어디에도 짝이 없는 줄**(1차 pending · 2차 라벨링). */
    unmatchedResults: labeled.unmatchedResults.map(r => ({
      seq: r.seq, accountTail: String(r.accountDigits || '').slice(-4),
      amount: r.amount, holder: r.holder, memo: r.memo || '',
      transferredAt: r.transferredStamp || '', status: r.statusRaw, success: r.success,
    })),
    orderAssigned: m.orderAssigned,
    summary: {
      ...m.summary,
      /* ★ 반영 판정 수치(matched/success/failed/notInFile)는 **1차 그대로** — 반영 대상은
           여전히 pending 뿐이다. 여기서 덮는 것은 "미확인" 집계 하나뿐이다. */
      unmatchedResults: labeled.unmatchedResults.length,
      alreadyPaid: items.filter(it => it.status === 'paid').length,
      alreadyFailed: items.filter(it => it.status === 'failed').length,
      /* 결정 482 — 일부만 담긴 파일이면 notInFile 은 「파일에 없음(그대로 둠)」이다(실패 아님). 화면은 이 표시로 말을 바꾼다. */
      partial,
    },
    partial,
    fileBuffer: buf,
  };
}

/** 결과 원문 없이도 관리자 확인 화면을 다시 그릴 수 있는 최소·마스킹 보관본. */
function _previewArchive(a) {
  return {
    version: 1,
    bank: a.batch.bank,
    batchSeq: Number(a.batch.seq),
    batchStatus: a.batch.status,
    format: a.format,
    fileRows: a.parse.rows.length,
    warnings: a.parse.warnings || [],
    items: a.view.map(({ itemId, resultSeq, outcome, tabName, reviewerName, amount, accountTail, holder, transferredAt, resultStatus }) =>
      ({ itemId, resultSeq, outcome, tabName, reviewerName, amount, accountTail, holder, transferredAt, resultStatus })),
    unmatchedResults: a.unmatchedResults,
    orderAssigned: a.orderAssigned,
    summary: a.summary,
  };
}

function _adminUnconfirmedAccountPreview(preview, rows) {
  if (!preview || !Array.isArray(preview.unmatchedResults)) return preview;
  const accountBySeq = new Map((rows || []).map(r => [Number(r.seq), String(r.accountDigits || '')]));
  return { ...preview, unmatchedResults: preview.unmatchedResults.map(r => ({
    ...r, accountNumber: accountBySeq.get(Number(r.seq)) || '',
  })) };
}

/** 미리보기는 입금·실패 상태를 전혀 바꾸지 않는다. 마스킹된 화면 보관본만 감사 이력에 남긴다. */
async function previewResultFile({ batchId, fileName, base64, by }) {
  await paymentProof.assertBatchNotHistoryOnly(_db(), batchId);
  const a = await _analyze(batchId, fileName, base64);
  const preview = _previewArchive(a);
  const fileBlob = Buffer.from(a.fileBuffer);
  const fileSha256 = crypto.createHash('sha256').update(fileBlob).digest('hex');
  const { rows: [stored] } = await _db().query(
    `INSERT INTO payment_result_uploads
       (batch_id, bank, file_name, file_format, row_count, matched, success_count, failed_count, applied, summary, uploaded_by, file_blob, file_sha256)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,FALSE,$9,$10,$11,$12)
     RETURNING id, uploaded_at`,
    [batchId, a.batch.bank, String(fileName || '').slice(0, 200), a.format,
      a.parse.rows.length, a.summary.matched, a.summary.success, a.summary.failed,
      JSON.stringify({ preview }), by || '', fileBlob, fileSha256]);
  return {
    ok: true,
    uploadId: stored && stored.id ? stored.id : null,
    canApply: (a.summary.success || 0) + (a.summary.failed || 0) > 0,
    fileName: String(fileName || ''),
    ..._adminUnconfirmedAccountPreview(preview, a.parse.rows),
  };
}

async function _hasAppliedFileSha256(fileSha256) {
  const { rows } = await _db().query(
    `SELECT id FROM payment_result_uploads
      WHERE file_sha256 = $1 AND applied = TRUE
      LIMIT 1`, [fileSha256]);
  return rows.length > 0;
}

async function _saveAutoApplyDecision(uploadId, autoApply) {
  if (!uploadId) return;
  await _db().query(
    `UPDATE payment_result_uploads
        SET summary = COALESCE(summary, '{}'::jsonb) || $2::jsonb
      WHERE id = $1`,
    [uploadId, JSON.stringify({ autoApply })]);
}

/**
 * 결과 파일 한 곳에 놓기(결정 309 · 사용자 확정 2026-10-30) — 대량이체를 고르지 않고 파일만 놓으면
 * 파일 줄의 계좌+금액으로 어느 대량이체 결과인지 찾는다(쓰기 0). 반영은 찾은 대량이체로 autoApplyResultFile 그대로.
 * ★ 모르면 반영하지 않는다(fail-closed): 은행 파일이 아님 · 어느 대량이체와도 절반 넘게 안 맞음 ·
 *   두 대량이체가 비슷하게 맞음(둘째가 첫째의 80% 이상) → 거부. 줄 번호·순서는 근거로 쓰지 않는다(결정 186 계좌+금액).
 * 후보 = 그 은행 · 취소 안 된 · 최근 45일 대량이체의 **모든** 대상(이미 완료된 사람 포함 — 통장으로 먼저 완료돼도 같은 파일을 찾는다).
 * ★ 파일의 가장 이른 이체 시각보다 뒤에 만든 대량이체는 후보가 아니다(Codex P1) — 옛 결과 파일의 같은 사람·같은 금액이
 *   새 대량이체에 다시 담겨 있어도 그 새 대량이체를 고르지 않는다(만들기 전에 이체될 수 없다). 시각이 없으면 이 조건은 건너뛴다.
 */
const RESULT_FIND_CLOCK_SLACK_MS = 10 * 60 * 1000;
const RESULT_FIND_DAYS = 45;
async function findBatchForResultFile({ fileName, base64 }) {
  if (!base64) throw new ResultError('bad_request', '파일이 비어 있습니다.');
  if (String(base64).length > MAX_BASE64) throw new ResultError('too_large', '파일이 너무 큽니다(12MB 초과).');
  let buf;
  try { buf = Buffer.from(String(base64), 'base64'); }
  catch (_) { throw new ResultError('bad_file', '파일을 읽지 못했습니다.'); }
  const loaded = loadSheetAoa(buf, fileName || '');
  if (!loaded.ok) throw new ResultError('bad_file', loaded.error);
  const parse = parseResultAoa(loaded.aoa, {});
  if (!parse.ok) throw new ResultError('parse_failed', parse.error);
  const rows = (parse.rows || []).filter(r => r && r.accountDigits && Number(r.amount));
  if (!rows.length) throw new ResultError('empty', '결과 파일에 계좌·금액이 있는 줄이 없습니다.');
  const times = rows.map(r => Date.parse(r.transferredAtIso || '')).filter(Number.isFinite);
  const createdBefore = times.length ? new Date(Math.min(...times) + RESULT_FIND_CLOCK_SLACK_MS).toISOString() : null;
  const { rows: cand } = await _db().query(
    `SELECT b.id, b.seq, b.status, i.bank_account, i.amount, i.status AS item_status
       FROM payment_batches b JOIN payment_batch_items i ON i.batch_id = b.id
      WHERE b.bank = $1 AND b.status <> 'cancelled' AND i.status <> 'cancelled'
        AND COALESCE(b.historical_key, '') NOT LIKE 'historical-fee:%'
        AND b.created_at >= NOW() - make_interval(days => $2)
        AND ($3::timestamptz IS NULL OR b.created_at <= $3::timestamptz)`,
    [parse.bank, RESULT_FIND_DAYS, createdBefore]);
  const byBatch = new Map();
  for (const r of cand) {
    if (!byBatch.has(r.id)) byBatch.set(r.id, { id: r.id, seq: r.seq, status: r.status, items: [], pendingItems: [] });
    const v = byBatch.get(r.id);
    v.items.push(r);
    if (r.item_status === 'pending') v.pendingItems.push(r);
  }
  const scored = [];
  for (const v of byBatch.values()) {
    const n = _countKeyOverlap(rows, v.items);
    if (n) scored.push({ id: v.id, seq: v.seq, status: v.status, pending: v.pendingItems.length, total: v.items.length, n,
      pendingN: _countKeyOverlap(rows, v.pendingItems) });
  }
  scored.sort((x, y) => y.n - x.n);
  const [best, second] = scored;
  /* 결정 317(방식 B) — 직원이 리뷰웹 밖 작업(블로그·예약자리뷰) 줄을 엑셀에 직접 넣어 같이 보내므로 파일 줄의 절반 넘게가
       리뷰웹 밖일 수 있다. 그래서 「파일 줄의 절반」 또는 「그 대량이체 대상의 절반」(2줄 이상) 중 하나만 넘으면 그 대량이체로 본다.
     결정 482(사용자 확정 2026-12-10) — 둘 다 못 넘어도 1줄 이상 맞으면 「일부만 담긴 파일」로 그 대량이체를 고른다.
       일부 파일은 반영 때 맞는 사람만 결과대로 적고 파일에 없는 대상은 실패로 바꾸지 않는다(_analyze 의 같은 판정).
       두 대량이체가 비슷하면 거부(아래)와 이체 시각 뒤에 만든 대량이체 제외(위)는 그대로다.
     ★ 일부 파일은 그 대량이체의 **처리 전(pending) 사람과 1줄 이상** 맞을 때만 고른다 — 이미 다 끝난 옛 대량이체에 우연히
       한 줄 맞은 블로그 파일을 붙이면 그 옛 대량이체에 가짜 「미확인 이체」가 생긴다(결정 293 #76←#78 과 같은 갈래). */
  let coverage = best ? resultFileCoverage({ matched: best.n, fileRows: rows.length, batchTotal: best.total }) : 'none';
  if (coverage === 'partial' && !(best.pendingN > 0)) coverage = 'none';
  if (!best || coverage === 'none') {
    const why = best
      ? `#${best.seq} 대량이체와 ${best.n}줄이 맞지만 그 사람들은 이미 처리됐습니다`
      : '리뷰웹 대량이체와 맞는 줄이 없습니다';
    throw new ResultError('no_batch', `어느 대량이체 결과인지 찾지 못했습니다(파일 ${rows.length}줄 중 ${why}). 최근 ${RESULT_FIND_DAYS}일 안에 만든(취소하지 않은) ${parse.bankLabel || ''} 대량이체의 결과 파일인지 확인해 주세요. 리뷰웹 밖에서만 보낸 이체라면 작업보드에서 입금일을 직접 적어 주세요.`);
  }
  if (second && second.n * 5 >= best.n * 4) {
    throw new ResultError('ambiguous', `#${best.seq}·#${second.seq} 두 대량이체에 비슷하게 맞아 어느 쪽 결과인지 정할 수 없습니다(${best.n}줄 · ${second.n}줄). 관리자에게 알려 주세요.`);
  }
  return { batchId: best.id, seq: best.seq, bank: parse.bank, bankLabel: parse.bankLabel || '', matchedRows: best.n, fileRows: rows.length, pending: best.pending,
    partial: coverage === 'partial' };
}

/** Store every upload for audit, but change payment state only when the
 * explicitly approved auto-apply policy says the file belongs to this batch. */
async function autoApplyResultFile({ batchId, fileName, base64, by, notifyFailed }) {
  await paymentProof.assertBatchNotHistoryOnly(_db(), batchId);
  const a = await _analyze(batchId, fileName, base64);
  const fileSha256 = crypto.createHash('sha256').update(a.fileBuffer).digest('hex');
  // Preserve the existing automatic-upload whole-file duplicate policy.
  // Explicit proof consumers additionally check exact rows under the SHA lock.
  const duplicateApplied = await _hasAppliedFileSha256(fileSha256);
  const autoApply = decideAutoApply({ summary: a.summary, duplicateApplied });
  const preview = await previewResultFile({ batchId, fileName, base64, by });
  await _saveAutoApplyDecision(preview.uploadId, autoApply);

  if (!autoApply.allowed) return { ...preview, canApply: false, autoApplied: false, autoApply };

  try {
    const applied = await applyResultFile({
      batchId, uploadId: preview.uploadId, by, notifyFailed, preventDuplicate: true,
    });
    return { ...preview, ...applied, canApply: false, autoApplied: true, autoApply };
  } catch (err) {
    // Another request can apply the same SHA after the first lookup.  Return
    // the safe duplicate warning instead of letting a second payment proceed.
    if (err instanceof ResultError && err.code === 'duplicate_file') {
      return {
        ...preview,
        canApply: false,
        autoApplied: false,
        autoApply: decideAutoApply({ summary: a.summary, duplicateApplied: true }),
      };
    }
    throw err;
  }
}

async function getLatestResultPreview(batchId) {
  if (!batchId) throw new ResultError('bad_request', '대량이체를 지정해 주세요.');
  const { rows: [row] } = await _db().query(
    `SELECT id, file_name, uploaded_at, applied, file_blob, file_blob IS NOT NULL AS has_file, summary
       FROM payment_result_uploads
      WHERE batch_id = $1 AND COALESCE(file_format, '') <> 'bank'   -- 통장 확정 기록(결정 293)은 파일 미리보기가 없다
      ORDER BY uploaded_at DESC, id DESC LIMIT 1`, [batchId]);
  const preview = row && row.summary && row.summary.preview;
  if (!preview || !Array.isArray(preview.items)) return { ok: true, found: false };
  let adminPreview = preview;
  try {
    const loaded = row.file_blob && loadSheetAoa(row.file_blob, row.file_name || '');
    const parsed = loaded && loaded.ok && parseResultAoa(loaded.aoa, { expectBank: preview.bank });
    if (parsed && parsed.ok) adminPreview = _adminUnconfirmedAccountPreview(preview, parsed.rows);
  } catch (_) { /* historical previews remain safely masked if the original cannot be parsed */ }
  const { rows: reviewedRows } = await _db().query(
    'SELECT result_seq FROM unconfirmed_transfer_reviews WHERE upload_id = $1', [row.id]);
  const reviewedSeqs = new Set(reviewedRows.map(x => Number(x.result_seq)));
  // 결정 317 — 「리뷰웹 밖 작업」으로 표시한 줄도 미확인에서 뺀다(같은 파일 내용 기준)
  for (const seq of await paymentExternalWork.markedSeqsForUpload(row.id, _db())) reviewedSeqs.add(seq);
  // 결정 550 — 중복입금 회수를 요청한 이체도 뺀다(취소하면 다시 보인다)
  // 조회 화면이라 실패하면 「빼지 않음」으로 넘긴다(대조·승인 경로의 같은 호출은 실패를 그대로 낸다).
  try {
    for (const seq of await _refundRequestedSeqs(row.id, row.file_blob, preview.unmatchedResults, _db())) reviewedSeqs.add(seq);
  } catch (e) { logger.warn(`[paymentResult] 회수 요청 이체 조회 실패 — 미확인 목록에서 빼지 않음: ${e.message}`); }
  adminPreview = { ...adminPreview,
    unmatchedResults: (adminPreview.unmatchedResults || []).filter(x => !reviewedSeqs.has(Number(x && x.seq))),
  };
  return {
    ok: true, found: true, persisted: true, uploadId: row.id,
    canApply: row.applied !== true && row.has_file === true
      && ((preview.summary && preview.summary.success) || 0) + ((preview.summary && preview.summary.failed) || 0) > 0,
    applied: row.applied === true,
    fileName: row.file_name || '', uploadedAt: row.uploaded_at || null,
    autoApply: row.summary && row.summary.autoApply ? row.summary.autoApply : undefined,
    ...adminPreview,
  };
}

/* ── 회차 밖(미확인) 이체의 작업 대조 ────────────────────────
   결과 파일에만 있는 행은 자동 입금 기록의 근거가 될 수 없다. 다만 관리자가
   통장표시(메모)로 작업을 선택하면, 서버가 그 작업의 참여자와 기존 입금 원장을
   다시 대조해 중복 이체 가능성을 보여 준다. 이 경로는 조회 전용이다. */
/** 이 결과 파일의 미확인 줄 가운데 중복입금 회수를 요청한 것(결정 550 · 읽기만). */
async function _refundRequestedSeqs(uploadId, fileBlob, unmatched, db) {
  const sha = fileBlob ? crypto.createHash('sha256').update(fileBlob).digest('hex') : '';
  const hidden = await require('../utils/paymentRefundHidden').hiddenResultSeqs([{ id: uploadId, sha, rows: unmatched }], db);
  return hidden.get(uploadId) || [];
}

function _unconfirmedMemo(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function _reconciliationName(value) {
  return String(value || '')
    .replace(/\([^)]*\)/g, '')
    .replace(/\s+/g, '')
    .trim();
}

/**
 * 계좌가 바뀐 실제 이체 결과는 자동 반영하지 않는다. 같은 회차의 결과파일 누락 실패 또는
 * 자동반영 전 pending 항목 중
 * 이름(괄호 설명 제외)과 금액이 정확히 하나만 맞을 때에만 관리자 확인용 후보로 제시한다.
 */
function findAccountMismatchCandidates({ transfers, items }) {
  const candidates = [];
  for (const transfer of (transfers || [])) {
    if (!transfer || transfer.success !== true || !transfer.seq || !(Number(transfer.amount) > 0)) continue;
    const holder = _reconciliationName(transfer.holder);
    if (!holder) continue;
    const matches = (items || []).filter(item =>
      item && (item.status === 'pending'
        || (item.status === 'failed' && String(item.failReason || '').includes('결과 파일에 해당 이체내역 없음')))
      && Number(item.amount) === Number(transfer.amount)
      && _reconciliationName(item.reviewerName) === holder);
    if (matches.length !== 1) continue;
    const item = matches[0];
    const expectedAccountTail = digitsOnly(item.bankAccount || item.accountTail || '').slice(-4);
    const resultAccountTail = String(transfer.accountTail || digitsOnly(transfer.accountDigits || '')).slice(-4);
    if (!expectedAccountTail || !resultAccountTail || expectedAccountTail === resultAccountTail) continue;
    candidates.push({
      resultSeq: Number(transfer.seq), itemId: item.id, reviewerName: item.reviewerName || '',
      amount: Number(transfer.amount), resultAccountTail, expectedAccountTail,
      transferredAt: transfer.transferredAt || '',
    });
  }
  return candidates;
}

function _sameTransferAccount(transfer, item) {
  const expected = digitsOnly(item && (item.bankAccount || item.accountTail) || '');
  const actual = digitsOnly(transfer && (transfer.accountDigits || transfer.accountNumber) || '');
  if (expected && actual) return expected === actual;
  const expectedTail = expected.slice(-4) || String(item && item.accountTail || '').slice(-4);
  const actualTail = actual.slice(-4) || String(transfer && transfer.accountTail || '').slice(-4);
  return !!expectedTail && expectedTail === actualTail;
}

/**
 * 회차 스냅샷 금액과는 다르지만, 현재 작업보드 표시 상품비(+회차 리뷰비)와 실제 이체금액이
 * 정확히 맞는 유일한 행만 관리자 금액조정 승인 후보로 올린다.
 */
function findAmountMismatchCandidates({ transfers, items }) {
  const candidates = [];
  for (const transfer of (transfers || [])) {
    if (!transfer || transfer.success !== true || !transfer.seq || !(Number(transfer.amount) > 0)) continue;
    const holder = _reconciliationName(transfer.holder);
    if (!holder) continue;
    const matches = (items || []).filter(item => {
      const currentProduct = Number(item && item.workboardAmount || 0);
      const currentAmount = currentProduct > 0 ? currentProduct + Number(item.reviewFee || 0) : 0;
      // 결정 292 — 리뷰비만 보내는 건은 금액 조정 후보로 잡지 않는다(제품비+리뷰비로 나갔다면 그건 조정이 아니라 과지급 — 미확인으로 남겨 사람이 본다)
      return item && !_feeOnly(item) && (item.status === 'pending'
          || (item.status === 'failed' && String(item.failReason || '').includes('결과 파일에 해당 이체내역 없음')))
        && Number(item.amount) !== Number(transfer.amount)
        && currentAmount === Number(transfer.amount)
        && _reconciliationName(item.accountHolder || item.reviewerName) === holder
        && _sameTransferAccount(transfer, item);
    });
    if (matches.length !== 1) continue;
    const item = matches[0];
    candidates.push({
      resultSeq: Number(transfer.seq), itemId: item.id, reviewerName: item.reviewerName || '',
      rowIndex: item.rowIndex, tabName: item.tabName || '',
      expectedAmount: Number(item.amount), workboardProductAmount: Number(item.workboardAmount),
      reviewFee: Number(item.reviewFee || 0), workboardAmount: Number(transfer.amount),
      actualAmount: Number(transfer.amount), accountTail: digitsOnly(item.bankAccount || item.accountTail || '').slice(-4),
      transferredAt: transfer.transferredAt || '',
    });
  }
  return candidates;
}

function _restoreStoredAccountDigits(upload, archivedTransfers) {
  if (!upload || !upload.file_blob) return archivedTransfers || [];
  try {
    const loaded = loadSheetAoa(upload.file_blob, upload.file_name || '');
    const parsed = loaded && loaded.ok && parseResultAoa(loaded.aoa, {});
    if (!parsed || !parsed.ok) return archivedTransfers || [];
    const bySeq = new Map(parsed.rows.map(row => [Number(row.seq), row]));
    return (archivedTransfers || []).map(row => ({
      ...row, accountDigits: String((bySeq.get(Number(row && row.seq)) || {}).accountDigits || ''),
    }));
  } catch (_) { return archivedTransfers || []; }
}

async function searchUnconfirmedWorkCandidates({ query }) {
  const q = String(query || '').trim();
  if (q.length < 2) throw new ResultError('bad_request', '작업명 두 글자 이상을 입력해 주세요.');
  const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
  const { rows } = await _db().query(
    `SELECT ri.sheet_id AS "sheetId", ri.tab_name AS "tabName",
            COALESCE(NULLIF(MAX(tc.display_name), ''), NULLIF(MAX(rc.title), ''), ri.tab_name) AS "label",
            COALESCE(NULLIF(MAX(rc.title), ''), '') AS "campaignTitle",
            COALESCE(NULLIF(MAX(rc.transfer_memo), ''), '') AS "depositName",
            BOOL_OR(LOWER(TRIM(COALESCE(rc.transfer_memo, ''))) = LOWER($2)) AS "recommended"
       FROM review_index ri
       LEFT JOIN tab_configs tc ON tc.sheet_id = ri.sheet_id AND tc.tab_name = ri.tab_name
       LEFT JOIN recruit_campaigns rc
         ON rc.linked_sheet_id = ri.sheet_id
        AND (rc.linked_tab_name = ri.tab_name OR (NULLIF(rc.linked_tab_gid, '') IS NOT NULL AND rc.linked_tab_gid = ri.tab_gid))
      WHERE ri.tab_name ILIKE $1 ESCAPE '\\'
         OR COALESCE(tc.display_name, '') ILIKE $1 ESCAPE '\\'
         OR COALESCE(rc.title, '') ILIKE $1 ESCAPE '\\'
         OR COALESCE(rc.transfer_memo, '') ILIKE $1 ESCAPE '\\'
      GROUP BY ri.sheet_id, ri.tab_name
      ORDER BY "recommended" DESC, "label", ri.tab_name
      LIMIT 30`, [like, q]);
  return { ok: true, candidates: rows.map(r => ({
    sheetId: r.sheetId, tabName: r.tabName, label: r.label || r.tabName,
    campaignTitle: r.campaignTitle || '', depositName: r.depositName || '', recommended: r.recommended === true,
  })) };
}

function _unconfirmedWorkboardAccount(rowJson) {
  if (!rowJson || typeof rowJson !== 'object') return '';
  const entry = Object.entries(rowJson).find(([key, value]) =>
    String(key || '').replace(/\s/g, '').includes('계좌번호') && String(value || '').trim());
  return entry ? digitsOnly(entry[1]) : '';
}

async function inspectUnconfirmedWorkMatch({ batchId, uploadId, memo, sheetId, tabName, db = _db() }) {
  const normalizedMemo = _unconfirmedMemo(memo);
  if (!batchId || !uploadId || !normalizedMemo || !sheetId || !tabName) {
    throw new ResultError('bad_request', '대량이체·결과파일·통장표시·작업을 모두 선택해 주세요.');
  }
  const { rows: [upload] } = await db.query(
    `SELECT summary, file_blob, file_name FROM payment_result_uploads WHERE id = $1 AND batch_id = $2`, [uploadId, batchId]);
  const outside = upload && upload.summary && upload.summary.preview && upload.summary.preview.unmatchedResults;
  if (!Array.isArray(outside)) throw new ResultError('not_found', '저장된 미확인 이체 결과를 찾을 수 없습니다.');
  const { rows: reviewedRows } = await db.query(
    'SELECT result_seq FROM unconfirmed_transfer_reviews WHERE upload_id = $1', [uploadId]);
  const reviewedSeqs = new Set(reviewedRows.map(x => Number(x.result_seq)));
  for (const seq of await paymentExternalWork.markedSeqsForUpload(uploadId, db)) reviewedSeqs.add(seq);   // 결정 317
  for (const seq of await _refundRequestedSeqs(uploadId, upload.file_blob, outside, db)) reviewedSeqs.add(seq);   // 결정 550
  const transfers = _restoreStoredAccountDigits(upload, outside)
    .filter(x => _unconfirmedMemo(x && x.memo) === normalizedMemo && !reviewedSeqs.has(Number(x && x.seq)));
  if (!transfers.length) throw new ResultError('not_found', '선택한 통장표시의 미확인 이체가 이 결과파일에 없습니다.');

  const holders = [...new Set(transfers.map(x => String(x && x.holder || '').trim()).filter(Boolean))];
  const { rows: participants } = holders.length ? await db.query(
    `SELECT ri.reviewer_name AS "reviewerName", ri.row_index AS "rowIndex", ri.row_json AS "rowJson",
            ri.is_submitted2 = 'PAID' OR EXISTS (
              SELECT 1 FROM payment_records pr
               WHERE pr.sheet_id = ri.sheet_id AND pr.tab_name = ri.tab_name AND pr.row_index = ri.row_index
            ) OR EXISTS (
              SELECT 1 FROM payment_batch_items pi
               WHERE pi.sheet_id = ri.sheet_id AND pi.tab_name = ri.tab_name AND pi.row_index = ri.row_index
                 AND pi.status = 'paid'
            ) AS "alreadyPaid"
       FROM review_index ri
      WHERE ri.sheet_id = $1 AND ri.tab_name = $2 AND ri.reviewer_name = ANY($3::text[])
      ORDER BY ri.reviewer_name, ri.row_index`, [sheetId, tabName, holders]) : [];
  // The selection is scoped to this work, but uniqueness must be checked against
  // every item in the batch to prevent same-name/same-amount cross-work matching.
  const { rows: batchItems } = await db.query(
    'SELECT * FROM payment_batch_items WHERE batch_id = $1', [batchId]);
  const selectedItemIds = new Set(batchItems
    .filter(x => x.sheet_id === sheetId && x.tab_name === tabName)
    .map(x => String(x.id)));
  const amountTargets = [
    ...participants.map(p => ({ sheetId, tabName, rowIndex: p.rowIndex, rowJson: p.rowJson })),
    ...batchItems.map(item => ({ sheetId: item.sheet_id, tabName: item.tab_name, rowIndex: item.row_index })),
  ];
  const displayedAmounts = await loadWorkboardAmounts(db, amountTargets);
  const batchItemViews = batchItems.map(row => ({
    ..._itemView(row),
    workboardAmount: Number((displayedAmounts.get(workboardAmountKey({
      sheetId: row.sheet_id, tabName: row.tab_name, rowIndex: row.row_index,
    })) || {}).amount || 0),
  }));
  const byName = new Map();
  for (const p of participants) {
    const key = String(p.reviewerName || '');
    const list = byName.get(key) || [];
    list.push(p); byName.set(key, list);
  }
  const results = transfers.map(t => {
    const matches = byName.get(String(t.holder || '').trim()) || [];
    const paid = matches.filter(m => m.alreadyPaid === true);
    const participant = matches.length === 1 ? matches[0] : null;
    const state = t.success !== true ? 'transfer_not_confirmed'
      : paid.length ? 'duplicate_payment'
      : matches.length === 1 ? 'candidate_unpaid'
      : matches.length ? 'ambiguous_participant' : 'participant_not_found';
    return {
      seq: t.seq, holder: t.holder || '', amount: t.amount, accountTail: t.accountTail || '', transferredAt: t.transferredAt || '',
      state, rowIndex: participant ? participant.rowIndex : null,
      workboardAmount: participant ? Number((displayedAmounts.get(workboardAmountKey({
        sheetId, tabName, rowIndex: participant.rowIndex,
      })) || {}).amount || extractAmountNumber(participant.rowJson)) : 0,
      workboardAccount: participant ? _unconfirmedWorkboardAccount(participant.rowJson) : '',
      participantCount: matches.length, alreadyPaidCount: paid.length,
    };
  });
  const duplicateResultSeqs = new Set(results
    .filter(result => result.state === 'duplicate_payment')
    .map(result => Number(result.seq)));
  const reconciliationCandidates = findAccountMismatchCandidates({ transfers, items: batchItemViews })
    .filter(x => selectedItemIds.has(String(x.itemId)) && !duplicateResultSeqs.has(Number(x.resultSeq)));
  const amountMismatchCandidates = findAmountMismatchCandidates({ transfers, items: batchItemViews })
    .filter(x => selectedItemIds.has(String(x.itemId)) && !duplicateResultSeqs.has(Number(x.resultSeq)));
  const amountMismatchSeqs = new Set(amountMismatchCandidates.map(x => Number(x.resultSeq)));
  const accountMismatchSeqs = new Set(reconciliationCandidates.map(x => Number(x.resultSeq)));
  // 전용 승인 경로를 우회해 일반 미확인 승인으로 처리하면 원래 회차 항목이 실패로 남는다.
  // 서버 판정 자체를 분리해 직접 API 호출도 전용 감사 경로만 통과하게 한다.
  for (const result of results) {
    if (result.state === 'candidate_unpaid' && amountMismatchSeqs.has(Number(result.seq))) {
      result.state = 'amount_mismatch_candidate';
    } else if (result.state === 'candidate_unpaid' && accountMismatchSeqs.has(Number(result.seq))) {
      result.state = 'account_mismatch_candidate';
    }
  }
  return {
    ok: true,
    work: { sheetId, tabName }, memo: normalizedMemo,
    results,
    reconciliationCandidates,
    amountMismatchCandidates,
    summary: {
      duplicatePayment: results.filter(x => x.state === 'duplicate_payment').length,
      candidateUnpaid: results.filter(x => x.state === 'candidate_unpaid').length,
      amountMismatch: results.filter(x => x.state === 'amount_mismatch_candidate').length,
      accountMismatch: results.filter(x => x.state === 'account_mismatch_candidate').length,
      ambiguous: results.filter(x => x.state === 'ambiguous_participant').length,
      notFound: results.filter(x => x.state === 'participant_not_found').length,
      transferNotConfirmed: results.filter(x => x.state === 'transfer_not_confirmed').length,
    },
  };
}

const DUPLICATE_CASE_STATUSES = new Set(['PENDING', 'RECOVERY_REQUESTED', 'REFUND_REQUESTED', 'RECOVERED', 'REFUNDED', 'CLOSED']);
const DUPLICATE_CASE_TYPES = new Set(['RECOVERY', 'REFUND']);

function _reviewText(value, limit = 500) {
  return String(value || '').trim().slice(0, limit);
}

function _reviewDate(value) {
  if (!value) return null;
  const normalized = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) throw new ResultError('bad_request', '처리 기한은 YYYY-MM-DD 형식으로 입력해 주세요.');
  return normalized;
}

function _reviewUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || '').trim());
}

async function reviewUnconfirmedTransfer({ batchId, uploadId, memo, sheetId, tabName, resultSeq, action, note, caseInfo, by }) {
  const normalizedAction = String(action || '').trim().toUpperCase();
  if (!['APPROVE', 'DUPLICATE'].includes(normalizedAction) || !Number.isInteger(Number(resultSeq))) {
    throw new ResultError('bad_request', '이체 결과와 처리 조치를 확인해 주세요.');
  }
  const client = await _db().connect();
  let approvedDepositItem = null;
  let response;
  try {
    await client.query('BEGIN');
    await paymentProof.assertBatchNotHistoryOnly(client, batchId);
    const proof = await paymentProof.lockUploadProof(client, { uploadId, batchId });
    await paymentProof.lockFileProof(client, proof.sha);
    await paymentProof.assertProofUnused(client, { ...proof, resultSeq: Number(resultSeq) });
    const { rows: [batch] } = await client.query('SELECT id, status, historical_key FROM payment_batches WHERE id = $1 FOR UPDATE', [batchId]);
    if (!batch) throw new ResultError('not_found', '대량이체를 찾을 수 없습니다.');
    if (paymentProof.isHistoryOnlyKey(batch.historical_key)) throw new ResultError('history_only', '과거 입금 기록은 결과를 처리할 수 없습니다.');
    if (batch.status === 'cancelled') throw new ResultError('cancelled', '취소된 대량이체는 대조할 수 없습니다.');
    const match = await inspectUnconfirmedWorkMatch({ batchId, uploadId, memo, sheetId, tabName, db: client });
    const result = match.results.find(x => Number(x.seq) === Number(resultSeq));
    if (!result) throw new ResultError('not_found', '선택한 이체 결과를 찾을 수 없습니다.');
    const allowed = normalizedAction === 'APPROVE' ? result.state === 'candidate_unpaid' : result.state === 'duplicate_payment';
    if (!allowed) throw new ResultError('not_eligible', '현재 판정에서는 선택한 조치를 실행할 수 없습니다.');

    const decision = normalizedAction === 'APPROVE' ? 'APPROVED' : 'DUPLICATE_CASE_OPENED';
    const { rows: [review] } = await client.query(
      `INSERT INTO unconfirmed_transfer_reviews
        (batch_id, upload_id, result_seq, memo, sheet_id, tab_name, participant_row_index, decision, review_note, reviewed_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (upload_id, result_seq) DO NOTHING
       RETURNING *`,
      [batchId, uploadId, Number(resultSeq), match.memo, sheetId, tabName, result.rowIndex, decision, _reviewText(note), _reviewText(by, 100)]);
    if (!review) throw new ResultError('already_reviewed', '이 이체 결과는 이미 처리되었습니다. 새로고침 후 확인해 주세요.');

    if (normalizedAction === 'APPROVE') {
      const paidAt = parseTransferAt(result.transferredAt || '');
      if (!paidAt || !paidAt.stamp) {
        throw new ResultError('missing_transfer_time', '은행 이체시각이 없어 입금일을 기록할 수 없습니다. 결과 파일을 확인해 주세요.');
      }
      /* 결정 292 — 회차 밖 이체를 승인하는 경로라 항목 박제가 없다 → 지금 그 작업의 입금 방식으로 정한다(잠금 읽기).
           제품비 업체 작업이면 우리가 보낸 돈은 리뷰비뿐이므로 입금 칸·페이백 완료 표시를 건드리지 않는다. */
      /* ★ 레드팀 — 회차 밖 이체는 "그 돈이 제품비였는지 리뷰비였는지"를 시스템이 알 수 없다(지금 방식으로 추정하면
           우리 입금 시절 이체를 리뷰비로 적어 업체가 제품비를 또 보내거나, 그 반대가 된다). 제품비 업체 작업에서는 승인하지 않고
           중복·수동 검토로 보낸다(fail-closed). */
      const approvedMode = await require('./payment.service').payoutModeLocked(client, sheetId, tabName);
      if (approvedMode === 'split') {
        throw new ResultError('split_payout_unconfirmed', '제품비 업체 · 리뷰비 우리 작업이라 기록 없는 이체를 입금으로 승인할 수 없습니다 — 그 돈이 제품비인지 리뷰비인지 확인한 뒤 [중복·후속관리]로 처리해 주세요.');
      }
      approvedDepositItem = {
        sheetId, tabName, rowIndex: result.rowIndex,
        reviewerName: result.holder || '', amount: String(result.amount || ''),
        paidAt: paidAt.iso, stamp: paidAt.stamp,
      };
      const recorded = await recordDeposits(client, [approvedDepositItem], { by: by || '' });
      if (recorded !== 1) {
        throw new ResultError('already_paid', '참여자의 입금 기록이 이미 존재하거나 변경할 수 없습니다. 새로고침 후 확인해 주세요.');
      }
    }

    let duplicateCase = null;
    if (normalizedAction === 'DUPLICATE') {
      const resolutionType = String(caseInfo && caseInfo.resolutionType || 'RECOVERY').trim().toUpperCase();
      if (!DUPLICATE_CASE_TYPES.has(resolutionType)) throw new ResultError('bad_request', '회수 또는 환불 조치 유형을 선택해 주세요.');
      const caseStatus = resolutionType === 'REFUND' ? 'REFUND_REQUESTED' : 'RECOVERY_REQUESTED';
      const { rows: [created] } = await client.query(
        `INSERT INTO duplicate_payment_cases
          (review_id, case_status, owner_name, due_at, resolution_type, memo, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$7)
         RETURNING *`,
        [review.id, caseStatus, _reviewText(caseInfo && caseInfo.ownerName, 100), _reviewDate(caseInfo && caseInfo.dueAt),
          resolutionType, _reviewText(caseInfo && caseInfo.memo), _reviewText(by, 100)]);
      duplicateCase = created;
      await client.query(
        `INSERT INTO duplicate_payment_case_events (case_id, event_type, after_status, note, changed_by)
         VALUES ($1, 'CREATED', $2, $3, $4)`,
        [created.id, caseStatus, _reviewText(caseInfo && caseInfo.memo), _reviewText(by, 100)]);
    }
    await client.query('COMMIT');
    response = { ok: true, review: { id: review.id, decision: review.decision, resultSeq: review.result_seq }, duplicateCase };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally { client.release(); }

  if (approvedDepositItem) {
    try {
      const boardItems = approvedDepositItem.stamp ? [approvedDepositItem] : [];
      const write = await paymentApply.markDepositCells(boardItems, { by: by || 'payment' }) || {};
      const verify = await paymentApply.verifyDepositCells(boardItems) || {};
      const queued = Number(write.queued) || 0;
      response.board = {
        recorded: Number(verify.verified) || 0,
        queued,
        skipped: (Number(write.skipped) || 0) + (approvedDepositItem.stamp ? 0 : 1),
        failed: (Number(write.failed) || 0) + Math.max(0, (Number(verify.missing) || 0) - queued),
      };
    } catch (err) {
      logger.warn(`[paymentResult] 미확인 이체 승인 후 입금셀 기록 실패(${sheetId}/${tabName}/${resultSeq}): ${err.message}`);
      response.board = { recorded: 0, queued: 0, skipped: 0, failed: 1 };
    }
  }
  return response;
}

async function createDuplicatePaymentCase(input) {
  return reviewUnconfirmedTransfer({ ...input, action: 'DUPLICATE' });
}

async function updateDuplicatePaymentCase({ caseId, caseStatus, ownerName, dueAt, memo, by }) {
  const status = String(caseStatus || '').trim().toUpperCase();
  if (!_reviewUuid(caseId) || !DUPLICATE_CASE_STATUSES.has(status)) throw new ResultError('bad_request', '중복입금 후속관리 상태를 확인해 주세요.');
  const client = await _db().connect();
  try {
    await client.query('BEGIN');
    const { rows: [owner] } = await client.query(
      `SELECT b.historical_key FROM duplicate_payment_cases c
       JOIN unconfirmed_transfer_reviews r ON r.id = c.review_id
       JOIN payment_batches b ON b.id = r.batch_id WHERE c.id = $1 FOR UPDATE OF b`, [caseId]);
    if (owner && paymentProof.isHistoryOnlyKey(owner.historical_key)) {
      throw new ResultError('history_only', '과거 입금 기록에 연결된 후속 관리는 수정할 수 없습니다.');
    }
    const { rows: [current] } = await client.query('SELECT * FROM duplicate_payment_cases WHERE id = $1 FOR UPDATE', [caseId]);
    if (!current) throw new ResultError('not_found', '중복입금 후속관리 건을 찾을 수 없습니다.');
    const { rows: [updated] } = await client.query(
      `UPDATE duplicate_payment_cases
          SET case_status = $2, owner_name = $3, due_at = $4, memo = $5, updated_by = $6, updated_at = NOW()
        WHERE id = $1 RETURNING *`,
      [caseId, status, _reviewText(ownerName, 100), _reviewDate(dueAt), _reviewText(memo), _reviewText(by, 100)]);
    await client.query(
      `INSERT INTO duplicate_payment_case_events (case_id, event_type, before_status, after_status, note, changed_by)
       VALUES ($1, 'UPDATED', $2, $3, $4, $5)`,
      [caseId, current.case_status, status, _reviewText(memo), _reviewText(by, 100)]);
    await client.query('COMMIT');
    return { ok: true, duplicateCase: updated };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally { client.release(); }
}

async function listDuplicatePaymentCases({ batchId }) {
  if (!batchId) throw new ResultError('bad_request', '대량이체를 선택해 주세요.');
  const { rows } = await _db().query(
    `SELECT c.*, r.result_seq AS "resultSeq", r.memo AS "transferMemo", r.sheet_id AS "sheetId", r.tab_name AS "tabName",
            r.reviewed_at AS "reviewedAt", r.reviewed_by AS "reviewedBy"
       FROM duplicate_payment_cases c
       JOIN unconfirmed_transfer_reviews r ON r.id = c.review_id
      WHERE r.batch_id = $1
      ORDER BY CASE WHEN c.case_status = 'CLOSED' THEN 1 ELSE 0 END, c.due_at NULLS LAST, c.updated_at DESC`, [batchId]);
  return { ok: true, cases: rows };
}

async function reconcileAccountMismatch({ batchId, uploadId, itemId, resultSeq, by }) {
  if (!batchId || !uploadId || !itemId || !Number.isInteger(Number(resultSeq))) {
    throw new ResultError('bad_request', '대량이체·결과파일·대상 항목·결과 행을 모두 지정해 주세요.');
  }
  const client = await _db().connect();
  let paidItem;
  let transfer;
  try {
    await client.query('BEGIN');
    const proof = await paymentProof.lockUploadProof(client, { uploadId, batchId });
    await paymentProof.lockFileProof(client, proof.sha);
    await paymentProof.assertProofUnused(client, { ...proof, resultSeq: Number(resultSeq) });
    const { rows: [batch] } = await client.query('SELECT * FROM payment_batches WHERE id = $1 FOR UPDATE', [batchId]);
    if (!batch) throw new ResultError('not_found', '대량이체를 찾을 수 없습니다.');
    if (paymentProof.isHistoryOnlyKey(batch.historical_key)) throw new ResultError('history_only', '과거 입금 기록은 결과를 처리할 수 없습니다.');
    if (batch.status === 'cancelled') throw new ResultError('cancelled', '취소된 대량이체는 대조할 수 없습니다.');
    const { rows: [upload] } = await client.query(
      'SELECT summary FROM payment_result_uploads WHERE id = $1 AND batch_id = $2 FOR UPDATE', [uploadId, batchId]);
    const outside = upload && upload.summary && upload.summary.preview && upload.summary.preview.unmatchedResults;
    transfer = Array.isArray(outside) && outside.find(x => Number(x && x.seq) === Number(resultSeq));
    if (!transfer || transfer.success !== true) throw new ResultError('not_found', '저장된 이체완료 미확인 행을 찾을 수 없습니다.');
    // A name and amount can occur in multiple jobs in one batch.  Lock and assess
    // the complete batch, so a result row cannot be manually paired across jobs.
    const { rows: batchItems } = await client.query(
      'SELECT * FROM payment_batch_items WHERE batch_id = $1 FOR UPDATE', [batchId]);
    const row = batchItems.find(x => String(x.id) === String(itemId));
    if (!row) throw new ResultError('not_found', '대량이체 대상 항목을 찾을 수 없습니다.');
    const item = _itemView(row);
    // 결정 455 — 직접 추가 줄은 작업표 줄이 없어 이 수동 대조(입금 원장·작업보드 기록)로 처리하지 않는다
    if (item.directKind) throw new ResultError('not_eligible', '직접 추가 줄은 이 방법으로 대조할 수 없습니다 — 이체결과 파일 반영으로 처리됩니다.');
    const { rows: [paidState] } = await client.query(
      `SELECT ri.is_submitted2 AS "isSubmitted2",
              EXISTS (SELECT 1 FROM payment_records WHERE sheet_id = ri.sheet_id AND tab_name = ri.tab_name AND row_index = ri.row_index) AS "hasPaymentRecord",
              EXISTS (SELECT 1 FROM payment_batch_items WHERE sheet_id = ri.sheet_id AND tab_name = ri.tab_name AND row_index = ri.row_index AND status = 'paid') AS "hasPaidBatchItem"
         FROM review_index ri
        WHERE ri.sheet_id = $1 AND ri.tab_name = $2 AND ri.row_index = $3
        FOR UPDATE`,
      [item.sheetId, item.tabName, item.rowIndex]);
    // 결정 292 — 리뷰비만 보내는 건은 입금 표시(PAID)가 업체의 제품비 기록이라 "이미 입금"의 근거가 아니다(우리 원장·회차만 본다).
    if (!paidState || (!_feeOnly(item) && paidState.isSubmitted2 === 'PAID') || paidState.hasPaymentRecord || paidState.hasPaidBatchItem) {
      throw new ResultError('already_paid', '이미 입금 처리된 참여자는 수동 대조할 수 없습니다.');
    }
    const candidates = findAccountMismatchCandidates({ transfers: [transfer], items: batchItems.map(_itemView) });
    const candidate = candidates.find(x => x.itemId === item.id && x.resultSeq === Number(resultSeq));
    if (!candidate || candidates.length !== 1) throw new ResultError('not_eligible', '계좌 불일치 수동 대조 조건을 충족하지 않습니다.');
    const { rowCount: inserted } = await client.query(
      `INSERT INTO payment_account_mismatch_reconciliations
        (batch_id, upload_id, result_seq, batch_item_id, expected_account_tail, result_account_tail, amount, reconciled_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
      [batchId, uploadId, Number(resultSeq), itemId, candidate.expectedAccountTail,
        candidate.resultAccountTail, Number(transfer.amount), by || '']);
    if (!inserted) throw new ResultError('already_reconciled', '이 결과 행 또는 대상 항목은 이미 수동 대조되었습니다.');
    const parsedAt = parseTransferAt(transfer.transferredAt || '');
    const paidAt = parsedAt ? parsedAt.iso : null;
    const updated = await client.query(
      `UPDATE payment_batch_items
          SET status = 'paid', paid_at = COALESCE($2::timestamptz, NOW()), result_status = '관리자 확인: 계좌 불일치 이체완료',
              result_seq = $3, fail_reason = NULL
        WHERE id = $1 AND (status = 'pending' OR (status = 'failed' AND result_status = '결과 파일에 없음'))`,
      [itemId, paidAt, Number(resultSeq)]);
    if (!updated.rowCount) throw new ResultError('not_eligible', '대기 또는 결과 파일 누락 실패 처리된 미입금 항목만 대조할 수 있습니다.');
    const preview = (upload.summary && upload.summary.preview) || {};
    const oldSummary = preview.summary || {};
    const nextItems = Array.isArray(preview.items) ? preview.items.map(entry => {
      const isTarget = String(entry && entry.itemId || '') === String(itemId)
        || (!entry.itemId && entry && entry.outcome === 'not_in_file'
          && entry.reviewerName === item.reviewerName && Number(entry.amount) === Number(item.amount)
          && String(entry.accountTail || '') === digitsOnly(item.bankAccount).slice(-4));
      return isTarget ? { ...entry, outcome: 'success', status: 'paid', resultSeq: Number(resultSeq),
        transferredAt: transfer.transferredAt || entry.transferredAt || '', resultStatus: '관리자 확인: 계좌 불일치 이체완료' } : entry;
    }) : [];
    const nextPreview = { ...preview, items: nextItems,
      unmatchedResults: outside.filter(x => Number(x && x.seq) !== Number(resultSeq)),
      summary: { ...oldSummary, success: Number(oldSummary.success || 0) + 1,
        failed: Math.max(0, Number(oldSummary.failed || 0) - 1),
        notInFile: Math.max(0, Number(oldSummary.notInFile || 0) - 1) } };
    await client.query(
      `UPDATE payment_result_uploads SET success_count = success_count + 1, failed_count = GREATEST(0, failed_count - 1),
          applied_count = applied_count + 1, summary = COALESCE(summary, '{}'::jsonb) || $2::jsonb WHERE id = $1`,
      [uploadId, JSON.stringify({ preview: nextPreview })]);
    paidItem = {
      sheetId: item.sheetId, tabName: item.tabName, rowIndex: item.rowIndex, reviewerName: item.reviewerName,
      amount: String(item.amount || ''), feeOnly: _feeOnly(item), depositColKey: null, gid: '', paidAt,
      stamp: _depositDateFromResultStamp(transfer.transferredAt || ''),
    };
    await recordDeposits(client, [paidItem], { by: by || '' });
    const { rows: [meta] } = await client.query(
      'SELECT submit_col2, tab_gid FROM review_index WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3',
      [paidItem.sheetId, paidItem.tabName, paidItem.rowIndex]);
    if (meta) { paidItem.depositColKey = meta.submit_col2 || null; paidItem.gid = meta.tab_gid || ''; }
    await client.query('COMMIT');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally { client.release(); }

  const boardItems = paidItem && paidItem.stamp ? [paidItem] : [];
  const write = await paymentApply.markDepositCells(boardItems, { by: by || 'payment' }) || {};
  const verify = await paymentApply.verifyDepositCells(boardItems) || {};
  const queued = Number(write.queued) || 0;
  const missing = Math.max(0, (Number(verify.missing) || 0) - queued);
  const outcome = { recorded: Number(verify.verified) || 0, queued,
    skipped: (Number(write.skipped) || 0) + (paidItem ? 1 - boardItems.length : 0),
    failed: (Number(write.failed) || 0) + missing };
  await _db().query(
    `UPDATE payment_batches SET board_recorded_count = COALESCE(board_recorded_count,0) + $2,
      board_queued_count = COALESCE(board_queued_count,0) + $3, board_skipped_count = COALESCE(board_skipped_count,0) + $4,
      board_failed_count = COALESCE(board_failed_count,0) + $5,
      board_stamp = CASE
        WHEN COALESCE(board_stamp, '') = '' THEN $6
        WHEN $6 = '' OR POSITION($6 IN board_stamp) > 0 THEN board_stamp
        ELSE board_stamp || ', ' || $6
      END,
      board_recorded_at = NOW(), board_recorded_by = $7 WHERE id = $1`,
    [batchId, outcome.recorded, outcome.queued, outcome.skipped, outcome.failed, paidItem.stamp || '', by || 'payment']);
  return { ok: true, itemId, resultSeq: Number(resultSeq), amount: Number(transfer.amount), board: outcome };
}

async function reconcileAmountMismatch({ batchId, uploadId, itemId, resultSeq, note, by }) {
  const reviewNote = _reviewText(note);
  if (!batchId || !uploadId || !itemId || !Number.isInteger(Number(resultSeq))) {
    throw new ResultError('bad_request', '대량이체·결과파일·대상 항목·결과 행을 모두 지정해 주세요.');
  }
  if (!reviewNote) throw new ResultError('bad_request', '금액 조정 승인 사유를 입력해 주세요.');
  const client = await _db().connect();
  let paidItem;
  let transfer;
  let candidate;
  try {
    await client.query('BEGIN');
    const proof = await paymentProof.lockUploadProof(client, { uploadId, batchId });
    await paymentProof.lockFileProof(client, proof.sha);
    await paymentProof.assertProofUnused(client, { ...proof, resultSeq: Number(resultSeq) });
    const { rows: [batch] } = await client.query('SELECT * FROM payment_batches WHERE id = $1 FOR UPDATE', [batchId]);
    if (!batch) throw new ResultError('not_found', '대량이체를 찾을 수 없습니다.');
    if (paymentProof.isHistoryOnlyKey(batch.historical_key)) throw new ResultError('history_only', '과거 입금 기록은 결과를 처리할 수 없습니다.');
    if (batch.status === 'cancelled') throw new ResultError('cancelled', '취소된 대량이체는 대조할 수 없습니다.');
    const { rows: [upload] } = await client.query(
      'SELECT summary, file_blob, file_name FROM payment_result_uploads WHERE id = $1 AND batch_id = $2 FOR UPDATE', [uploadId, batchId]);
    const outside = upload && upload.summary && upload.summary.preview && upload.summary.preview.unmatchedResults;
    const restored = _restoreStoredAccountDigits(upload, outside);
    transfer = Array.isArray(restored) && restored.find(x => Number(x && x.seq) === Number(resultSeq));
    if (!transfer || transfer.success !== true) throw new ResultError('not_found', '저장된 이체완료 미확인 행을 찾을 수 없습니다.');

    const { rows: batchItems } = await client.query(
      'SELECT * FROM payment_batch_items WHERE batch_id = $1 FOR UPDATE', [batchId]);
    const row = batchItems.find(x => String(x.id) === String(itemId));
    if (!row) throw new ResultError('not_found', '대량이체 대상 항목을 찾을 수 없습니다.');
    // 결정 455 — 직접 추가 줄은 작업표 줄이 없어 이 수동 대조(입금 원장·작업보드 기록)로 처리하지 않는다
    if (row.direct_kind) throw new ResultError('not_eligible', '직접 추가 줄은 이 방법으로 대조할 수 없습니다 — 이체결과 파일 반영으로 처리됩니다.');
    const displayedAmounts = await loadWorkboardAmounts(client, batchItems.map(item => ({
      sheetId: item.sheet_id, tabName: item.tab_name, rowIndex: item.row_index,
    })));
    const itemViews = batchItems.map(item => ({
      ..._itemView(item),
      workboardAmount: Number((displayedAmounts.get(workboardAmountKey({
        sheetId: item.sheet_id, tabName: item.tab_name, rowIndex: item.row_index,
      })) || {}).amount || 0),
    }));
    const item = itemViews.find(x => String(x.id) === String(itemId));

    const { rows: [paidState] } = await client.query(
      `SELECT ri.is_submitted2 AS "isSubmitted2",
              EXISTS (SELECT 1 FROM payment_records WHERE sheet_id = ri.sheet_id AND tab_name = ri.tab_name AND row_index = ri.row_index) AS "hasPaymentRecord",
              EXISTS (SELECT 1 FROM payment_batch_items WHERE sheet_id = ri.sheet_id AND tab_name = ri.tab_name AND row_index = ri.row_index AND status = 'paid') AS "hasPaidBatchItem"
         FROM review_index ri
        WHERE ri.sheet_id = $1 AND ri.tab_name = $2 AND ri.row_index = $3
        FOR UPDATE`,
      [item.sheetId, item.tabName, item.rowIndex]);
    // 결정 292 — 리뷰비만 보내는 건은 입금 표시(PAID)가 업체의 제품비 기록이라 "이미 입금"의 근거가 아니다(우리 원장·회차만 본다).
    if (!paidState || (!_feeOnly(item) && paidState.isSubmitted2 === 'PAID') || paidState.hasPaymentRecord || paidState.hasPaidBatchItem) {
      throw new ResultError('already_paid', '이미 입금 처리된 참여자는 금액 조정 승인할 수 없습니다.');
    }

    const candidates = findAmountMismatchCandidates({ transfers: [transfer], items: itemViews });
    candidate = candidates.find(x => String(x.itemId) === String(item.id) && x.resultSeq === Number(resultSeq));
    if (!candidate || candidates.length !== 1) {
      throw new ResultError('not_eligible', '현재 작업보드 금액·계좌·예금주와 정확히 일치하는 유일한 금액 조정 후보가 아닙니다.');
    }
    const { rowCount: inserted } = await client.query(
      `INSERT INTO payment_amount_mismatch_reconciliations
        (batch_id, upload_id, result_seq, batch_item_id, expected_amount, workboard_product_amount,
         review_fee, workboard_amount, actual_amount, review_note, reconciled_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
      [batchId, uploadId, Number(resultSeq), itemId, candidate.expectedAmount,
        candidate.workboardProductAmount, candidate.reviewFee, candidate.workboardAmount,
        candidate.actualAmount, reviewNote, by || '']);
    if (!inserted) throw new ResultError('already_reconciled', '이 결과 행 또는 대상 항목은 이미 금액 조정 승인되었습니다.');

    const parsedAt = parseTransferAt(transfer.transferredAt || '');
    const paidAt = parsedAt ? parsedAt.iso : null;
    const updated = await client.query(
      `UPDATE payment_batch_items
          SET status = 'paid', paid_at = COALESCE($2::timestamptz, NOW()), result_status = '관리자 확인: 금액 조정 이체완료',
              result_seq = $3, fail_reason = NULL
        WHERE id = $1 AND (status = 'pending' OR (status = 'failed' AND
              (result_status = '결과 파일에 없음' OR fail_reason LIKE '%결과 파일에 해당 이체내역 없음%')))`,
      [itemId, paidAt, Number(resultSeq)]);
    if (!updated.rowCount) throw new ResultError('not_eligible', '대기 또는 결과 파일 누락 실패 처리된 미입금 항목만 승인할 수 있습니다.');

    const preview = (upload.summary && upload.summary.preview) || {};
    const oldSummary = preview.summary || {};
    const nextItems = Array.isArray(preview.items) ? preview.items.map(entry => {
      const isTarget = String(entry && entry.itemId || '') === String(itemId)
        || (!entry.itemId && entry && entry.outcome === 'not_in_file'
          && entry.reviewerName === item.reviewerName && Number(entry.amount) === Number(item.amount)
          && String(entry.accountTail || '') === digitsOnly(item.bankAccount).slice(-4));
      return isTarget ? { ...entry, amount: candidate.actualAmount, expectedAmount: candidate.expectedAmount,
        workboardAmount: candidate.workboardAmount, outcome: 'success', status: 'paid', resultSeq: Number(resultSeq),
        transferredAt: transfer.transferredAt || entry.transferredAt || '', resultStatus: '관리자 확인: 금액 조정 이체완료' } : entry;
    }) : [];
    const nextPreview = { ...preview, items: nextItems,
      unmatchedResults: outside.filter(x => Number(x && x.seq) !== Number(resultSeq)),
      summary: { ...oldSummary, success: Number(oldSummary.success || 0) + 1,
        failed: Math.max(0, Number(oldSummary.failed || 0) - 1),
        notInFile: Math.max(0, Number(oldSummary.notInFile || 0) - 1) } };
    await client.query(
      `UPDATE payment_result_uploads SET success_count = success_count + 1, failed_count = GREATEST(0, failed_count - 1),
          applied_count = applied_count + 1, summary = COALESCE(summary, '{}'::jsonb) || $2::jsonb WHERE id = $1`,
      [uploadId, JSON.stringify({ preview: nextPreview })]);

    paidItem = {
      sheetId: item.sheetId, tabName: item.tabName, rowIndex: item.rowIndex, reviewerName: item.reviewerName,
      amount: String(candidate.actualAmount), feeOnly: _feeOnly(item), depositColKey: null, gid: '', paidAt,
      stamp: _depositDateFromResultStamp(transfer.transferredAt || ''),
    };
    await recordDeposits(client, [paidItem], { by: by || '' });
    const { rows: [meta] } = await client.query(
      'SELECT submit_col2, tab_gid FROM review_index WHERE sheet_id = $1 AND tab_name = $2 AND row_index = $3',
      [paidItem.sheetId, paidItem.tabName, paidItem.rowIndex]);
    if (meta) { paidItem.depositColKey = meta.submit_col2 || null; paidItem.gid = meta.tab_gid || ''; }
    await client.query('COMMIT');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally { client.release(); }

  const boardItems = paidItem && paidItem.stamp ? [paidItem] : [];
  const write = await paymentApply.markDepositCells(boardItems, { by: by || 'payment' }) || {};
  const verify = await paymentApply.verifyDepositCells(boardItems) || {};
  const queued = Number(write.queued) || 0;
  const outcome = { recorded: Number(verify.verified) || 0, queued,
    skipped: (Number(write.skipped) || 0) + (paidItem ? 1 - boardItems.length : 0),
    failed: (Number(write.failed) || 0) + Math.max(0, (Number(verify.missing) || 0) - queued) };
  await _db().query(
    `UPDATE payment_batches SET board_recorded_count = COALESCE(board_recorded_count,0) + $2,
      board_queued_count = COALESCE(board_queued_count,0) + $3, board_skipped_count = COALESCE(board_skipped_count,0) + $4,
      board_failed_count = COALESCE(board_failed_count,0) + $5,
      board_stamp = CASE
        WHEN COALESCE(board_stamp, '') = '' THEN $6
        WHEN $6 = '' OR POSITION($6 IN board_stamp) > 0 THEN board_stamp
        ELSE board_stamp || ', ' || $6
      END,
      board_recorded_at = NOW(), board_recorded_by = $7 WHERE id = $1`,
    [batchId, outcome.recorded, outcome.queued, outcome.skipped, outcome.failed, paidItem.stamp || '', by || 'payment']);
  return { ok: true, itemId, resultSeq: Number(resultSeq), expectedAmount: candidate.expectedAmount,
    workboardAmount: candidate.workboardAmount, actualAmount: candidate.actualAmount, board: outcome };
}

/* ★★ 실패 안내 문구는 **여기 한 곳**(사용자 확정 ⑤ "등록한 계좌 정보를 확인해 주세요").
     ★ 은행 응답 원문(`result_status`)을 리뷰어에게 그대로 보내지 않는다 — 내부 표기이고,
       "예금주불일치" 같은 문구가 그대로 나가면 리뷰어가 무엇을 고쳐야 하는지 오히려 헷갈린다. */
const FAIL_NOTICE =
  '리뷰비 이체가 처리되지 않았습니다.\n' +
  '등록하신 계좌 정보(은행 · 계좌번호 · 예금주)를 다시 확인해 주세요.\n' +
  '내정보에서 계좌를 수정하시면 다음 이체 때 수정하신 계좌로 다시 시도됩니다.';   // 결정 231 — 고친 계좌가 실제로 쓰인다

/** 실패 건에 1:1문의 안내 전송 + `notified_at` 기록. ★ 절대 throw 하지 않는다(반영은 이미 커밋됐다). */
async function _notifyFailures(items, by) {
  const csBridge = require('./csBridge.service');
  let n = 0;
  for (const it of items) {
    if (!it.phone8) continue;   // 연락처를 모르면 보낼 곳이 없다(조용히 건너뛰고 건수로 드러난다)
    try {
      const out = await csBridge.postAdminNotice({
        sheetId: it.sheetId, tabName: it.tabName, rowIndex: it.rowIndex,
        reviewerName: it.reviewerName, phone8: it.phone8,
        message: FAIL_NOTICE, by: by || '관리자',
      });
      if (!out) continue;
      await _db().query(`UPDATE payment_batch_items SET notified_at = NOW() WHERE id = $1`, [it.id]);
      n++;
    } catch (e) {
      logger.warn(`[paymentResult] 실패 안내 전송 실패(${it.tabName}/${it.rowIndex}): ${e.message}`);
    }
  }
  return n;
}

/**
 * 반영 — 성공 건만 입금 기록. **서버가 파일을 다시 해석한다.**
 * @param {boolean} [notifyFailed] false 면 실패 안내(1:1문의)를 보내지 않는다(기본 = 보냄).
 */
/**
 * 회차 확정 기록의 단일 경로 — 결과 파일 반영(applyResultFile)과 통장 확정(confirmBatchFromBank)이 함께 쓴다(결정 293).
 * ★ 둘이 따로 기록하면 입금 원장·작업보드 입금칸·실패 안내가 갈린다 — 반드시 이 함수 하나로만 쓴다.
 *   paid   : [{ item, paidAtIso, statusRaw, seq, stamp }]  → status='pending' 인 건만 paid(조건부 UPDATE · 이중입금 0)
 *   failed : [{ item, statusRaw, seq, reason }]            → status='pending' 인 건만 failed(안내는 아직 안 보낸 건만)
 *   markApplied : true 면 회차를 applied 로(남은 pending 이 있어도 — 결과 파일은 전건을 정한다)
 *                 'when_done' 이면 남은 pending 이 0 일 때만(통장 확정은 '확인 필요' 건을 남길 수 있다)
 *   recordUpload(client, { paidCount, failedCount, remaining }) : 같은 트랜잭션 안에서 결과 기록 한 줄을 남긴다
 */
async function _commitBatchOutcome({ batchId, by, notifyFailed, duplicateSha = null, paid = [], failed = [], markApplied = true, recordUpload }) {
  const paidItems = [];     // 배경 입금칸 기록 대상(성공 건)
  const failedItems = [];   // 실패 안내(1:1문의) 대상 — 아직 안내를 보내지 않은 건만
  let failedCount = 0;
  let remaining = 0;
  let directPaid = 0;   // 결정 455 — 직접 추가 줄로 paid 가 된 건수(입금 원장·작업보드는 안 씀)
  const client = await _db().connect();
  try {
    await client.query('BEGIN');
    await paymentProof.assertBatchNotHistoryOnly(client, batchId);

    if (duplicateSha) {
      // Same advisory namespace as every proof consumer. Lock SHA and exact
      // paid rows before the source batch lock to prevent cross-batch deadlocks.
      await paymentProof.lockFileProof(client, duplicateSha.sha);
      // 결과 파일 반영은 회차 항목에 실제 나간 돈을 적는 것이다 — 회수 요청(결정 550) 때문에 파일 전체가 막히지 않게 그 검사는 뺀다.
      await paymentProof.assertProofRowsUnused(client, {
        sha: duplicateSha.sha, uploadId: duplicateSha.uploadId, resultSeqs: paid.map(p=>p.seq), allowRefundRequested: true,
      });
    }

    // 회차 행 잠금 — 동시에 두 사람이 같은 회차에 파일을 올리거나 통장 확정이 겹치는 경합 차단
    const { rows: [b] } = await client.query(
      `SELECT * FROM payment_batches WHERE id = $1 FOR UPDATE`, [batchId]);
    if (!b) throw new ResultError('not_found', '대량이체를 찾을 수 없습니다.');
    if (paymentProof.isHistoryOnlyKey(b.historical_key)) throw new ResultError('history_only', '과거 입금 기록은 결과를 처리할 수 없습니다.');
    if (b.status === 'cancelled') throw new ResultError('cancelled', '취소된 대량이체입니다.');

    for (const p of paid) {
      const it = p.item;
      /* ★ 조건부 UPDATE — `status='pending'` 인 건만 바꾼다.
           잠금을 잡기 전에 다른 요청이 먼저 처리했다면 rowCount 0 으로 조용히 건너뛴다(이중입금 0). */
      const r = await client.query(
        `UPDATE payment_batch_items
            SET status = 'paid', paid_at = COALESCE($2::timestamptz, NOW()),
                result_status = $3, result_seq = $4, fail_reason = NULL
          WHERE id = $1 AND status = 'pending'
        RETURNING direct_kind`,
        [it.id, p.paidAtIso || null, p.statusRaw || '', p.seq == null ? null : p.seq]);
      if (!r.rowCount) continue;
      /* ★★ 결정 455 — 직접 추가 줄(리뷰웹 밖 작업·결제금액 차액·반품·보상)은 항목 상태만 바꾼다.
           입금 원장(recordDeposits)·작업보드 입금칸·「입금 완료」 표시는 **쓰지 않는다** — 그 줄은 작업표 줄이 아니고,
           차액·보상이 연결 줄을 「한 번 더 입금됨」으로 보이게 하면 입금 상태가 거짓이 된다(판정은 DB 가 돌려준 direct_kind). */
      if (r.rows[0] && r.rows[0].direct_kind) { directPaid++; continue; }
      paidItems.push({
        sheetId: it.sheetId, tabName: it.tabName, rowIndex: it.rowIndex,
        reviewerName: it.reviewerName, amount: String(it.amount || ''), feeOnly: _feeOnly(it),
        depositColKey: null, gid: '',
        stamp: p.stamp || '',
        paidAt: p.paidAtIso || null,
      });
    }

    for (const p of failed) {
      const it = p.item;
      const r = await client.query(
        `UPDATE payment_batch_items
            SET status = 'failed', result_status = $2, result_seq = $3, fail_reason = $4
          WHERE id = $1 AND status = 'pending'
        RETURNING notified_at, direct_kind`,
        [it.id, p.statusRaw || '', p.seq == null ? null : p.seq, p.reason || '이체 실패']);
      if (r.rowCount) failedCount++;
      // ★ 이미 안내를 보낸 건은 다시 보내지 않는다(재반영 시 도배 방지) · 직접 추가 줄은 리뷰어 문의 안내를 보내지 않는다(결정 455 — 직원이 다시 담는다)
      if (r.rowCount && !r.rows[0].notified_at && !r.rows[0].direct_kind) failedItems.push(it);
    }

    /* ★ 입금 기록(review_index PAID + payment_records)은 같은 트랜잭션 안에서 —
         회차 항목만 paid 로 바뀌고 원장이 안 남는 어긋난 상태를 만들지 않는다. */
    if (paidItems.length) await recordDeposits(client, paidItems, { by: by || '' });

    // 입금칸 열쇠(submit_col2)·gid 를 그 행의 검색 인덱스에서 채운다(시트 경로에 필요)
    if (paidItems.length) {
      const { rows: metaRows } = await client.query(
        `SELECT sheet_id, tab_name, row_index, submit_col2, tab_gid
           FROM review_index
          WHERE (sheet_id, tab_name, row_index) IN (${
            paidItems.map((_, i) => `($${i * 3 + 1}, $${i * 3 + 2}, $${i * 3 + 3})`).join(',')})`,
        paidItems.flatMap(x => [x.sheetId, x.tabName, x.rowIndex]));
      const metaMap = new Map(metaRows.map(r => [`${r.sheet_id}\u0000${r.tab_name}\u0000${r.row_index}`, r]));
      for (const x of paidItems) {
        const meta = metaMap.get(`${x.sheetId}\u0000${x.tabName}\u0000${x.rowIndex}`);
        if (meta) { x.depositColKey = meta.submit_col2 || null; x.gid = meta.tab_gid || ''; }
      }
    }

    ({ rows: [{ n: remaining }] } = await client.query(
      `SELECT COUNT(*)::int AS n FROM payment_batch_items WHERE batch_id = $1 AND status = 'pending'`,
      [batchId]));
    if (markApplied === true || (markApplied === 'when_done' && remaining === 0)) {
      await client.query(
        `UPDATE payment_batches SET status = 'applied', applied_at = NOW(), applied_by = $2 WHERE id = $1`,
        [batchId, by || '']);
    }

    if (recordUpload) await recordUpload(client, { paidCount: paidItems.length + directPaid, failedCount, remaining });

    await client.query('COMMIT');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }

  /* ★ 결과 반영은 반환 전에 작업보드 입금칸 쓰기 결과까지 확인한다.
       ★ 날짜는 건별 실제 이체일(item.stamp)만 사용한다. */
  const boardItems = paidItems.filter(x => x.stamp);
  const undatedPaid = paidItems.length - boardItems.length;
  const board = await _writeBoardDeposits(boardItems, { by: by || 'payment' });
  board.skipped += undatedPaid;
  const boardStamp = [...new Set(boardItems.map(x => x.stamp))].join(', ');
  await _saveBoardWriteOutcome({ batchId, outcome: board, stamp: boardStamp, by: by || 'payment' });

  // 실패 안내(1:1문의) — 기본 켬(사용자 확정 ⑤). 커밋 뒤에 보낸다(전송 실패가 반영을 되돌리지 않게).
  let notified = 0;
  if (notifyFailed !== false && failedItems.length) {
    notified = await _notifyFailures(failedItems, by).catch(e => {
      logger.warn(`[paymentResult] 실패 안내 전송 예외: ${e.message}`);
      return 0;
    });
  }
  return { paidItems, directPaid, failedCount, remaining, board, notified, notifyTargets: failedItems.length };
}

async function applyResultFile({ batchId, fileName, base64, uploadId, by, notifyFailed, preventDuplicate = false }) {
  await paymentProof.assertBatchNotHistoryOnly(_db(), batchId);
  let storedProof = null;
  if (uploadId) {
    storedProof = await paymentProof.lockUploadProof(_db(), { uploadId, batchId });
    const { rows: [stored] } = await _db().query(
      `SELECT id, file_name, file_blob, file_sha256, applied
         FROM payment_result_uploads
        WHERE id = $1 AND batch_id = $2`, [uploadId, batchId]);
    if (!stored || !stored.file_blob) throw new ResultError('not_stored', '저장된 결과 파일을 찾을 수 없습니다. 결과 파일을 다시 업로드해 주세요.');
    if (stored.applied) throw new ResultError('already_applied', '이미 이체결과가 반영된 파일입니다.');
    fileName = stored.file_name || fileName;
    base64 = Buffer.from(stored.file_blob).toString('base64');
  }
  const a = await _analyze(batchId, fileName, base64);
  const fileSha256 = crypto.createHash('sha256').update(a.fileBuffer).digest('hex');

  const success = a.pairs.filter(p => p.success);
  const failed  = a.pairs.filter(p => p.result && !p.success);
  // 결과 파일에 없는 회차 대상도 이번 이체에서 실패한 것으로 확정한다.
  // 해당 항목은 failed 가 되어 다음 이체 회차 후보에 다시 포함된다.
  // ★ 결정 482 — 단 **일부만 담긴 파일**(a.partial)이면 파일에 없는 대상은 손대지 않는다(pending 그대로 · 실패 안내 없음).
  //   직원이 몇 명만 골라 보낸 파일이라 「파일에 없음」이 「은행이 뺀 사람」이 아니다. 판정은 _analyze 한 곳(resultFileCoverage).
  const notInFileAll = a.pairs.filter(p => !p.result);
  const notInFile = a.partial ? [] : notInFileAll;
  if (!success.length && !failed.length && !notInFile.length) {
    throw new ResultError('empty', '이 대량이체에 반영할 결과가 없습니다(결과 파일과 짝지어진 건이 0건입니다).');
  }

  const fileUpload = async (client, { paidCount, remaining }) => {
    const applySummary = JSON.stringify({ apply: {
      warnings: a.parse.warnings || [], orderAssigned: a.orderAssigned,
      unmatchedResults: a.unmatchedResults.length, notInFile: a.summary.notInFile,
      remainingPending: remaining, partial: !!a.partial,
    } });
    if (uploadId) {
      await client.query(
        `UPDATE payment_result_uploads
            SET matched = $3, success_count = $4, failed_count = $5,
                applied = TRUE, applied_count = $6, applied_at = NOW(),
                summary = COALESCE(summary, '{}'::jsonb) || $7::jsonb
          WHERE id = $1 AND batch_id = $2`,
        [uploadId, batchId, a.summary.matched, paidCount, failed.length + notInFile.length, paidCount, applySummary]);
    } else {
      await client.query(
        `INSERT INTO payment_result_uploads
           (batch_id, bank, file_name, file_format, row_count, matched, success_count, failed_count, applied, applied_count, applied_at, summary, uploaded_by, file_blob, file_sha256)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,TRUE,$9,NOW(),$10,$11,$12,$13)`,
        [batchId, a.batch.bank, String(fileName || '').slice(0, 200), a.format,
         a.parse.rows.length, a.summary.matched, paidCount, failed.length + notInFile.length,
         paidCount, applySummary, by || '', a.fileBuffer, fileSha256]);
    }
  };

  const { paidItems, directPaid, board, notified, notifyTargets } = await _commitBatchOutcome({
    batchId, by, notifyFailed,
    duplicateSha: { sha: fileSha256, uploadId: storedProof && storedProof.uploadId || uploadId || null },
    paid: success.map(p => ({
      item: p.item, paidAtIso: p.result.transferredAtIso || null,
      statusRaw: p.result.statusRaw || '', seq: p.result.seq,
      stamp: _depositDateFromResultStamp(p.result.transferredStamp),
    })),
    failed: [
      ...failed.map(p => ({ item: p.item, statusRaw: p.result.statusRaw || '', seq: p.result.seq,
        reason: `이체 실패 — 은행 처리상태: ${p.result.statusRaw || '(빈 값)'}` })),
      // 결과 파일에 없는 회차 대상도 이번 이체에서 실패한 것으로 확정한다(다음 회차 후보로 돌아간다). 일부 파일이면 빈 목록(결정 482).
      ...notInFile.map(p => ({ item: p.item, statusRaw: '결과 파일에 없음', seq: null,
        reason: '이체 실패 — 결과 파일에 해당 이체내역 없음' })),
    ],
    // 결정 482 — 일부 파일은 남은 사람이 있으면 대량이체를 「반영완료」로 닫지 않는다(남은 사람의 결과 파일을 기다린다).
    markApplied: a.partial ? 'when_done' : true,
    recordUpload: fileUpload,
  });

  // 결정 550 — 회수 요청 중인 이체가 다른 줄의 정상 입금이 됐으면 알려 준다(반영은 막지 않는다 · 이미 커밋된 뒤라 실패해도 응답은 낸다).
  let refundRequested = [];
  try {
    refundRequested = await require('../utils/paymentRefundHidden').refundRequestedPaid(batchId, success.map(p => p.result.seq), _db());
  } catch (e) { logger.warn(`[paymentResult] 회수 요청 이체 확인 실패: ${e.message}`); }

  return {
    ok: true,
    uploadId: uploadId || null,
    refundRequestedPaid: refundRequested,
    notified,
    notifyTargets,
    applied: paidItems.length + (directPaid || 0),   // 결정 455 — 직접 추가 줄 성공도 반영 건수에 센다(입금칸 기록 대상은 아님)
    board,
    failed: failed.length + notInFile.length,
    notInFile: notInFile.length,
    partial: !!a.partial,
    /* 결정 482 — 일부 파일에서 그대로 둔(처리 전) 대상 수. 전체 파일이면 0(파일에 없음은 실패로 갔다). */
    leftPending: a.partial ? notInFileAll.length : 0,
    /* preview.unmatchedResults 는 화면에 표시할 행 배열이다. 자동반영 응답에서
       같은 이름에 숫자를 덮어쓰면 프런트가 배열로 렌더링하다 중단된다. */
    unmatchedResultCount: a.unmatchedResults.length,
    orderAssigned: a.orderAssigned,
    warnings: a.parse.warnings || [],
    summary: { ...a.summary, failed: failed.length + notInFile.length, notInFile: notInFile.length,
      leftPending: a.partial ? notInFileAll.length : 0 },
  };
}

/**
 * 과거 반영분의 회차 상태만 정합화한다. 입금 기록이나 항목 상태는 절대 다시 쓰지 않는다.
 */
async function markBatchApplied({ batchId, by }) {
  const client = await _db().connect();
  try {
    await client.query('BEGIN');
    const { rows: [batch] } = await client.query(
      'SELECT * FROM payment_batches WHERE id = $1 FOR UPDATE', [batchId]);
    if (!batch) throw new ResultError('not_found', '대량이체를 찾을 수 없습니다.');
    if (paymentProof.isHistoryOnlyKey(batch.historical_key)) throw new ResultError('history_only', '과거 입금 기록은 상태를 바꿀 수 없습니다.');
    if (batch.status === 'cancelled') throw new ResultError('cancelled', '취소된 대량이체는 적용완료로 처리할 수 없습니다.');

    const { rows: [{ n: appliedItems }] } = await client.query(
      `SELECT COUNT(*)::int AS n FROM payment_batch_items
        WHERE batch_id = $1 AND status IN ('paid', 'failed')`, [batchId]);
    if (appliedItems === 0) {
      throw new ResultError('no_applied_items', '이미 반영된 이체 결과가 없어 상태를 완료로 바꿀 수 없습니다.');
    }
    const { rows: [{ n: remainingPending }] } = await client.query(
      `SELECT COUNT(*)::int AS n FROM payment_batch_items WHERE batch_id = $1 AND status = 'pending'`,
      [batchId]);
    await client.query(
      `UPDATE payment_batches SET status = 'applied', applied_at = NOW(), applied_by = $2 WHERE id = $1`,
      [batchId, by || '']);
    await client.query('COMMIT');
    return { ok: true, appliedItems, remainingPending };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

/**
 * 이미 paid 로 확정된 회차 항목의 작업표 입금 칸만 다시 기록한다.
 * DB 입금 원장(payment_records)이나 항목 상태는 변경하지 않는다.
 */
async function backfillPaidDepositStamp({ batchId, by }) {

  const client = await _db().connect();
  let items = [];
  try {
    await client.query('BEGIN');
    const { rows: [batch] } = await client.query(
      'SELECT * FROM payment_batches WHERE id = $1 FOR UPDATE', [batchId]);
    if (!batch) throw new ResultError('not_found', '대량이체를 찾을 수 없습니다.');
    if (paymentProof.isHistoryOnlyKey(batch.historical_key)) throw new ResultError('history_only', '과거 입금 기록에는 입금일을 기록할 수 없습니다.');
    if (batch.status === 'cancelled') throw new ResultError('cancelled', '취소된 대량이체에는 입금일을 기록할 수 없습니다.');
    const { rows } = await client.query(
      `SELECT i.sheet_id, i.tab_name, i.row_index, i.paid_at, i.product_price, i.review_fee, i.amount, i.is_qna, i.zero_price_purchase,
              COALESCE(p.sheet_id, i.sheet_id) AS target_sheet_id,
              COALESCE(p.tab_name, i.tab_name) AS target_tab_name,
              COALESCE(p.submit_col2, target_r.submit_col2, r.submit_col2) AS submit_col2,
              COALESCE(p.tab_gid, target_r.tab_gid, r.tab_gid, rc.linked_tab_gid) AS tab_gid,
              COALESCE(p.seq, i.row_index) AS target_row_index,
              COALESCE(target_tc.sheetless, FALSE) AS sheetless
         FROM payment_batch_items i
         LEFT JOIN review_index r
           ON r.sheet_id = i.sheet_id AND r.tab_name = i.tab_name AND r.row_index = i.row_index
         -- A payment row keeps the tab identity at download time.  The board can
         -- be rebuilt or renamed before the result arrives, so prefer the live
         -- campaign link (gid first) when resolving the row to write back.
         LEFT JOIN recruit_campaigns rc ON rc.id = i.campaign_id
         LEFT JOIN LATERAL (
           SELECT cp.sheet_id, cp.tab_name, cp.seq, cp.submit_col2, cp.tab_gid
             FROM campaign_participants cp
            WHERE cp.deleted_at IS NULL AND cp.active = TRUE
              AND (
                (
                  cp.sheet_id = COALESCE(NULLIF(rc.linked_sheet_id, ''), i.sheet_id)
                  AND (
                    (NULLIF(rc.linked_tab_gid, '') IS NOT NULL AND cp.tab_gid = rc.linked_tab_gid)
                    OR (NULLIF(rc.linked_tab_gid, '') IS NULL
                        AND cp.tab_name = COALESCE(NULLIF(rc.linked_tab_name, ''), i.tab_name))
                  )
                )
                OR (cp.sheet_id = i.sheet_id AND cp.tab_name = i.tab_name)
              )
              AND (
                cp.seq = i.row_index
                OR (
                  COALESCE(i.phone8, '') <> '' AND cp.phone8 = i.phone8
                  AND 1 = (
                    SELECT COUNT(*)
                      FROM campaign_participants same_phone
                     WHERE same_phone.sheet_id = cp.sheet_id AND same_phone.tab_name = cp.tab_name
                       AND same_phone.phone8 = i.phone8 AND same_phone.deleted_at IS NULL
                       AND same_phone.active = TRUE
                  )
                )
              )
            ORDER BY
              (cp.sheet_id = COALESCE(NULLIF(rc.linked_sheet_id, ''), i.sheet_id)
                AND ((NULLIF(rc.linked_tab_gid, '') IS NOT NULL AND cp.tab_gid = rc.linked_tab_gid)
                  OR (NULLIF(rc.linked_tab_gid, '') IS NULL
                    AND cp.tab_name = COALESCE(NULLIF(rc.linked_tab_name, ''), i.tab_name)))) DESC,
              (cp.seq = i.row_index) DESC
            LIMIT 1
         ) p ON TRUE
         LEFT JOIN review_index target_r
           ON target_r.sheet_id = COALESCE(p.sheet_id, i.sheet_id)
          AND target_r.tab_name = COALESCE(p.tab_name, i.tab_name)
          AND target_r.row_index = COALESCE(p.seq, i.row_index)
         LEFT JOIN tab_configs target_tc
           ON target_tc.sheet_id = COALESCE(p.sheet_id, i.sheet_id)
          AND target_tc.tab_name = COALESCE(p.tab_name, i.tab_name)
        WHERE i.batch_id = $1 AND i.status = 'paid' AND i.direct_kind IS NULL   -- 결정 455 — 직접 추가 줄은 작업보드 입금칸에 쓰지 않는다
        ORDER BY i.created_at, i.id`, [batchId]);
    items = rows.map(r => ({
      sheetId: r.target_sheet_id, tabName: r.target_tab_name, rowIndex: r.target_row_index,
      depositColKey: r.submit_col2 || null, gid: r.tab_gid || '', sheetless: r.sheetless === true,
      stamp: _depositDateFromPaidAt(r.paid_at),
      feeOnly: _feeOnly(r),   // 결정 292 — 리뷰비만 보낸 건은 입금 칸에 다시 쓰지 않는다
    })).filter(x => x.sheetId && x.tabName && x.rowIndex);
    if (!items.length) throw new ResultError('no_paid_items', '입금일을 기록할 완료 항목이 없습니다.');
    await client.query('COMMIT');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }

  const datedItems = items.filter(x => x.stamp);
  const normalizedStamp = [...new Set(datedItems.map(x => x.stamp))].join(', ');
  const outcome = await _writeBoardDeposits(datedItems, { by: by || 'payment' });
  outcome.skipped += (items.length - datedItems.length);
  await _saveBoardWriteOutcome({ batchId, outcome, stamp: normalizedStamp, by: by || 'payment' });
  return { ok: true, candidates: items.length, stamp: normalizedStamp, verified: outcome.recorded, ...outcome };
}

/** 확인된 은행 실패만 pending 에서 failed 로 확정한다. 실패 안내는 별도 발송하지 않는다. */
async function confirmOutstandingFailures({ batchId, by }) {
  const client = await _db().connect();
  try {
    await client.query('BEGIN');
    const { rows: [batch] } = await client.query(
      'SELECT * FROM payment_batches WHERE id = $1 FOR UPDATE', [batchId]);
    if (!batch) throw new ResultError('not_found', '대량이체를 찾을 수 없습니다.');
    if (paymentProof.isHistoryOnlyKey(batch.historical_key)) throw new ResultError('history_only', '과거 입금 기록의 항목 상태는 바꿀 수 없습니다.');
    if (batch.status === 'cancelled') throw new ResultError('cancelled', '취소된 대량이체는 실패 처리할 수 없습니다.');
    const { rows: pending } = await client.query(
      `SELECT id FROM payment_batch_items
        WHERE batch_id = $1 AND status = 'pending' FOR UPDATE`, [batchId]);
    if (!pending.length) throw new ResultError('no_pending_items', '실패 처리할 대기 항목이 없습니다.');
    for (const item of pending) {
      await client.query(
        `UPDATE payment_batch_items
            SET status = 'failed', result_status = $2, fail_reason = $3
          WHERE id = $1 AND status = 'pending'`,
        [item.id, '관리자 확인: 이체 실패', '관리자 확인 이체 실패']);
    }
    await client.query('COMMIT');
    return { ok: true, failed: pending.length };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { previewResultFile, autoApplyResultFile, findBatchForResultFile, getLatestResultPreview, searchUnconfirmedWorkCandidates, inspectUnconfirmedWorkMatch, reviewUnconfirmedTransfer, createDuplicatePaymentCase, updateDuplicatePaymentCase, listDuplicatePaymentCases, findAccountMismatchCandidates, reconcileAccountMismatch, findAmountMismatchCandidates, reconcileAmountMismatch, applyResultFile, _commitBatchOutcome, markBatchApplied, backfillPaidDepositStamp, confirmOutstandingFailures, decideAutoApply, resultFileCoverage, ResultError, MAX_BASE64, FAIL_NOTICE, __setPoolForTest, __setPaymentApplyForTest, __assertFileBelongsToBatchForTest: _assertFileBelongsToBatch };
