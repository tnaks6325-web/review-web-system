'use strict';
const crypto = require('crypto');
/**
 * 리뷰비 입금 자동화 M1 — 입금대상 추출 · 은행별 분류 · 회차(다운로드) 기록
 *
 * 설계 문서: frontend/docs/prd-payment-transfer.html (v1.4)
 *
 * ★★ 이 서비스의 쓰기 표면은 payment_batches / payment_batch_items **두 테이블뿐**이다.
 *    review_index·order_submissions·recruit_campaigns·시트는 **읽기만** 한다.
 *    (시트 입금칸 기록은 M2 이며 이 파일에 없다 — 라이브 경로 무접촉)
 *
 * ★★ 확정 규칙(완화 금지)
 *   ① 이체 단위 = **건별(A안)**. 시트 행 1개 = 이체 1줄. 합산하지 않는다.
 *   ② 대상 = 리뷰 제출완료 ∧ (현금영수증 대상이면 영수증 제출완료) ∧ 미입금 ∧ **다운로드 이력 없음**.
 *      "다운로드 이력 있으면 무조건 제외"가 이중입금 방지의 핵심이고,
 *      DB 부분유니크(uq_payment_items_active)가 코드 실수까지 막는 최종 방어선이다.
 *   ③ 금액·통장표시·계좌는 **회차 생성 시점 값을 박제**한다(스냅샷). 나중에 규칙이
 *      바뀌어도 과거 표기가 흔들리지 않는다(기간별 리뷰비 사고와 같은 함정).
 *   ④ 판정 실패는 **추측하지 않는다** — 은행 미지정·계좌미비로 분류해 화면에 드러낸다
 *      (조용한 누락 금지).
 */

const { AsyncLocalStorage } = require('node:async_hooks');
const paymentDbContext = new AsyncLocalStorage();
const _db = () => paymentDbContext.getStore() || pool;
const pool = require('../db/pool');           // ★ 이 모듈은 pool 을 직접 export 한다(구조분해 금지)
const { syncCardsAfterWrite } = require('./reviewerIdentityCards.service');
const { logger } = require('../utils/logger'); // ★ 반대로 logger 는 { logger } 구조분해다
const { PAYMENT_COL_KEYWORDS } = require('./search.service');
const { resolveReviewFee, sheetDateToIso, toKstDate } = require('../utils/campaignFee');
const { resolveDeliveryReviewFee } = require('../utils/deliveryReviewFee');
const { resolveWorkKind } = require('../utils/workKind');   // 결정 321 4단계 — Q&A 입금(공고 > 탭 종류)
const { resolveBank, bankFormLabel, normalizeAccount, normalizeMemo } = require('../utils/bankCodes');
const _bankOv = require('./bankNameOverride.service');   // 화면에서 고친 은행 표기 → 판정 표에 적용
const { extractAmountNumber, isExplicitZeroAmountText, rowAmountIsExplicitZero, EXACT_KEYS: AMOUNT_EXACT_KEYS } = require('../utils/paymentAmount');
const { payAmountsFromWorkOrder } = require('../utils/workOrderPayAmounts');   // 결정 376 — 리뷰오더 1건당 금액(단일 출처)
const { loadWorkboardAmounts, loadWorkboardAmountPopulation, workboardAmountKey } = require('./paymentWorkboardAmount.service');
const { filterReceiptEligiblePaymentRows } = require('./paymentReceiptGate.service');
const paymentProof = require('./paymentProof.service');
// 시트 링크를 만들 수 있는지(= 진짜 구글시트가 있는지) 판정 — 접두 사본 금지
const { isVirtualSheetId } = require('./sheetlessAccept.service');
// 이름 정규화는 신원 판정(identity.service)과 **같은 함수**를 쓴다(사본 금지 — 판정이 갈리면 안 된다)
const { normName } = require('./identity.service');
// 담당자 판정 **단일 출처**(065 + 회차 #18) — payment.service·trackB.service(홈 목록)가
// 같은 함수를 부른다. 사본을 두면 "탭 담당자는 만두인데 공고 담당자는 빈칸"이 그대로 재발한다.
const { resolveWorkManager } = require('../utils/workManager');
const { BOOKING_NUMBER_HEADER } = require('../utils/worktablePlan');   // 결정 411 — 예약리뷰 예약내역(예약번호 칸) 머리글 단일 출처

const BANK_LABEL = { kbank: '케이뱅크', hana: '하나은행', manual: '수동 이력' };

function accountFingerprint(value) {
  const account = normalizeAccount(value);
  return account ? crypto.createHash('sha256').update(account).digest('hex') : '';
}
function snapshotFingerprint(bankName, account, holder) {
  return crypto.createHash('sha256').update([String(bankName || '').trim(), normalizeAccount(account), String(holder || '').trim()].join('\u0000')).digest('hex');
}

function compareAccountSnapshot(item, current) {
  const itemId = item && item.id;
  const reviewerId = item && (item.account_reviewer_id || item.accountReviewerId);
  const source = item && (item.account_source || item.accountSource);
  const subPhone8 = item && (item.account_sub_phone8 || item.accountSubPhone8 || '');
  const snapshotAccount = item && (item.bank_account || item.bankAccount);
  const savedFingerprint = item && (item.account_snapshot_fingerprint || item.accountSnapshotFingerprint)
    || snapshotFingerprint(item && (item.bank_name || item.bankName), snapshotAccount, item && (item.account_holder || item.accountHolder));
  if (!item || !reviewerId || !source || !savedFingerprint || !current) return { state: 'unverifiable', itemId };
  const sameIdentity = String(reviewerId) === String(current.reviewerId)
    && String(source) === (current.isSub ? 'sub' : 'self')
    && String(subPhone8) === (current.isSub ? String(current.subPhone8 || '') : '');
  if (!sameIdentity) return { state: 'mismatch', itemId };
  return savedFingerprint === snapshotFingerprint(current.bankName, current.bankAccount, current.accountHolder)
    ? { state: 'match', itemId } : { state: 'mismatch', itemId };
}

/** 작업오더 물건비 수취방식 → 이체 은행 (사용자 확정 규칙)
 *  현금이체 → 하나은행 / 수수료(세금계산서) → 케이뱅크 */
function bankFromGoodsCostType(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return null;
  if (/현금/.test(s)) return 'hana';
  if (/계산서|세금|수수료/.test(s)) return 'kbank';
  return null;
}

/** 리뷰오더 물건비에 「업체입금」(제품비를 업체가 보낸다)이라고 적혀 있나 (결정 369).
 *  ★ 이체은행이 우리 은행(케이뱅크·하나·자동)인데 이 값이 참이면 = 어긋남:
 *    업체 화면에 계좌가 안 보이고(업체가 못 보냄), 우리 입금관리는 제품비까지 보내려 한다(업체도 보내면 이중 입금).
 *    그래서 입금 대상은 보류(`order_goods_by_advertiser`)하고, 작업 조건 카드·모집공고 창이 같은 판정으로 경고한다.
 *  ★ 프론트(index-recruit.js `_rfOrderSaysAdv`)도 같은 정규식을 쓴다(회귀가드 paymentPayoutOrderMismatch). */
function goodsCostSaysAdvertiser(v) {
  return /업체\s*입금/.test(String(v == null ? '' : v));
}

/**
 * 어떤 표기로 저장돼 있든 `kbank` | `hana` 로 해석 — **판정 단일 출처**.
 *
 * ★★ 저장소가 둘이고 표기가 다르다:
 *    · `recruit_campaigns.transfer_bank` = 코드값(`kbank`/`hana`, 086 이 그렇게 저장)
 *    · `tab_configs.transfer_bank`       = **한글 라벨**(`케이뱅크`/`하나은행`) —
 *      관리자 대시보드 탭설정 팝오버가 예전부터 그 형식으로 저장해 왔고,
 *      그 화면이 `t.transferBank === '케이뱅크'` 로 **문자열을 그대로 비교**하므로
 *      형식을 바꾸면 남의 화면 배지가 조용히 죽는다(index-app.js).
 *
 * ★ 확실히 해석되는 값만 인정하고 **모르는 값은 null**(추측 금지) — 옛 자유입력이
 *   엉뚱한 은행으로 해석돼 남의 계좌로 송금되는 것보다 "미지정"이 낫다.
 */
function normalizeBankChoice(v) {
  const s = String(v == null ? '' : v).replace(/\s/g, '');
  if (!s) return null;
  if (s === 'kbank' || s === 'hana') return s;
  if (/^케이뱅크$|^케뱅$|^kbank$/i.test(s)) return 'kbank';
  if (/^하나은행$|^하나$|^KEB하나은행$|^KEB하나$|^hana$/i.test(s)) return 'hana';
  return null;
}

/** `tab_configs.transfer_bank` 에 **되돌려 쓸 때** 의 표기(= 기존 화면이 읽는 한글 라벨) */
function tabBankLabel(bank) { return BANK_LABEL[bank] || ''; }

/**
 * 한 작업의 **리뷰비·제품비가 나가는 은행** — 입금관리(listPaymentTargets)와 인트라넷 피드(works)가 같이 읽는 단일 출처.
 * 순서 = 제품비 업체(split)면 그 안의 은행 → 공고 이체은행 → 탭 이체은행 → 작업오더 물건비 자동판정(현금=하나 · 계산서/수수료=케이뱅크).
 * @returns {{mode:'ours'|'advertiser'|'split', bank:'kbank'|'hana'|null, bankSource:'campaign'|'tab'|'auto'|null}}
 *   mode 'advertiser'(업체입금)는 우리가 보내지 않는 작업이다 — 입금관리는 이 작업을 따로 보류하고, bank 는 위 순서의 값 그대로다.
 */
function resolveWorkBank({ campRaw, tabRaw, goodsCostType } = {}) {
  const payout = payoutModeFrom(campRaw, tabRaw);
  if (payout.mode === 'split') return { mode: 'split', bank: payout.bank, bankSource: payout.source };
  const campBank = normalizeBankChoice(campRaw);
  const tabBank = normalizeBankChoice(tabRaw);
  const autoBank = bankFromGoodsCostType(goodsCostType);
  const bank = campBank || tabBank || autoBank || null;
  return { mode: payout.mode, bank, bankSource: campBank ? 'campaign' : tabBank ? 'tab' : bank ? 'auto' : null };
}

/** 입금관리의 담당자는 `utils/workManager.resolveWorkManager` 를 그대로 부른다(사본 금지).
 *  판정 규칙·사고 경위는 그 함수의 문서를 참고 — 여기서 다시 적으면 두 문서가 갈린다. */

function _int(v) {
  const n = parseInt(String(v == null ? '' : v).replace(/[^0-9-]/g, ''), 10);
  return Number.isFinite(n) ? n : 0;
}

/** 그 건의 구매양식 계좌를 등록DB 계좌보다 먼저 쓰는가(사용자 확정 2026-09-21 · 기본 켬).
 *  ★ **호출 시점에 읽는다** — Railway 에서 `PAYMENT_FORM_ACCOUNT_FIRST=0` 만 넣으면
 *    재배포 없이 종전 동작(등록 계좌 우선)으로 즉시 되돌아간다. */
function _formAccountFirst() { return process.env.PAYMENT_FORM_ACCOUNT_FIRST !== '0'; }

/**
 * 「이 줄에 우리 입금 원장(payment_records)이 있어 다시 보내지 않는다」 — 입금 대상 목록과 인트라넷 피드(works.open_count)가 **같이 읽는** 단일 조건.
 *  · 원장은 줄을 잠근다(실제 입금 원장은 성공했는데 작업보드 표시·장부 재생성만 누락된 경우도 재지급 대상으로 살려내지 않는다).
 *  · 단, 관리자가 나중에 그 줄을 '미입금'으로 명시 정정(participant_edits is_paid=false · setWorkdeskDepositDateInTx)하면 **그 정정보다 이른 원장**만 푼다.
 *    정정 뒤에 새 입금 원장이 생기면 시각 비교로 다시 잠겨 중복 이체를 막는다.
 *  · ★ 결정 292 — ① 업체가 자기 입금 기록을 비운 것(created_by 업체#…)은 우리 원장을 푸는 정정이 아니다
 *    ② split 후보 작업에서는 이 예외를 쓰지 않는다 — 그 작업의 입금 칸은 업체 제품비 기록이라, 칸을 비워도 우리 리뷰비는 나간 돈이다.
 * @param {string} splitSql  그 줄의 작업이 split 인지 말하는 SQL 불리언 식(없으면 'FALSE'). 바깥 쿼리의 줄 별칭은 `ri`(sheet_id·tab_name·row_index).
 * 사본을 만들지 말 것 — 피드가 입금관리보다 적게 「남은 줄」을 세면 정정된 줄이 상계에서 빠진다(결정 452).
 */
function paymentRecordLockSql(splitSql = 'FALSE') {
  return `NOT EXISTS (
        SELECT 1
          FROM payment_records pr
         WHERE pr.sheet_id = ri.sheet_id AND pr.tab_name = ri.tab_name
           AND pr.row_index = ri.row_index
           AND (${splitSql} OR NOT EXISTS (
             SELECT 1
               FROM campaign_participants cp
               JOIN participant_edits pe
                 ON pe.sheet_id = cp.sheet_id AND pe.tab_name = cp.tab_name
                AND ((pe.anchor_type = 'order' AND cp.order_submission_id::text = pe.anchor_value)
                  OR (pe.anchor_type = 'manual' AND cp.id::text = pe.anchor_value)
                  OR (pe.anchor_type = 'identity' AND cp.identity_key = pe.anchor_value))
              WHERE cp.sheet_id = ri.sheet_id AND cp.tab_name = ri.tab_name
                AND cp.seq = ri.row_index AND cp.deleted_at IS NULL AND cp.active = TRUE
                AND pe.field = 'is_paid' AND pe.kind = 'bool' AND pe.value_bool = FALSE
                AND left(COALESCE(pe.created_by, ''), 3) <> '업체#'
                AND pe.reverted_at IS NULL AND pe.created_at > pr.paid_at)))`;
}

/* ══════════════════════════════════════════════════════════
   1) 입금대상 추출
   ══════════════════════════════════════════════════════════ */

/**
 * 입금 대상 **후보 조회 하나**만 JIT 를 끄고 돌린다(결정 562 · 결정 561 과 같은 이유 — 예상 비용이 부풀어 JIT 컴파일만 1.3초).
 * SET LOCAL 이라 이 트랜잭션에만 적용되고, 빌린 연결을 돌려준 뒤 다른 조회에는 남지 않는다(LOCAL 없는 SET 금지).
 * ★★ 호출자가 넘긴 연결(paymentDbContext)은 그대로 쓴다 — 잠금을 쥔 트랜잭션일 수 있어(동시진행 지급 직전 재확인),
 *    여기서 BEGIN·COMMIT 을 보내면 **호출자의 트랜잭션이 끝나 이중 지급 잠금이 풀린다**.
 */
async function _queryCandidates(sql, params) {
  const callerDb = paymentDbContext.getStore();
  if (callerDb) return callerDb.query(sql, params);
  const client = await pool.connect();
  let releaseError;
  try {
    await client.query('BEGIN READ ONLY');
    await client.query('SET LOCAL jit = off');
    const result = await client.query(sql, params);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (e) { releaseError = e; }
    throw err;
  } finally {
    client.release(releaseError);
  }
}

/**
 * 오늘 입금해야 할 건 목록.
 * @param {object} opts { sheetId?, tabName? } 특정 탭만 보고 싶을 때(선택)
 * @returns {{items:Array, summary:object}}
 */
async function listPaymentTargets(opts = {}) {
  // ★ 은행 표기 오버레이(화면에서 고친 정식명·자동인식 표기)를 판정 **전에** 적용한다.
  //   실패해도 throw 하지 않고 기본 표로 진행한다(fail-open — 조회 하나 때문에 입금대상이 통째로 죽지 않게).
  await _bankOv.ensureBankOverrides();
  const payPatterns = PAYMENT_COL_KEYWORDS.map(k => '%' + k + '%');
  // $1 = 입금열 키워드(미입금 판정) · $2 = 결제금액 정확일치 후보(상품비 폴백 필터)
  // ★ 선택 필터(sheetId·tabName)는 뒤에 push 되어 $3·$4 가 된다 — 자리표시자는 params.length 로 뽑으므로
  //   여기 순서만 지키면 어긋나지 않는다.
  const params = [payPatterns, AMOUNT_EXACT_KEYS];
  /* ★ 결정 292 — 제품비 업체 · 리뷰비 우리(split) 작업의 입금 칸·입금 표시는 **업체가 보낸 제품비 기록**이라
       우리 리뷰비의 "이미 입금됨" 근거가 아니다. 그래서 후보 작업(넓게)에서만 그 조건을 풀고, 행을 읽은 뒤 split 이 아니면
       아래 strictOk 로 원래 조건을 다시 건다.
       ★ 결정 318(사용자 정정 2026-11-02 "리뷰를 작성하고난 다음에 리뷰비") — 리뷰 제출·의무 대기 조건은 split 에서도 **풀지 않는다**
       (292 의 "리뷰 전 지급" 폐지). 우리 이중 지급 잠금(회차 pending/paid · 입금 원장 payment_records)·미작성 종결 제외도 **그대로**. */
  const accountsOnlyMode = opts.accountsForAllRows === true;
  const splitKeys = accountsOnlyMode ? [] : await _splitCandidateKeys();
  let inSplit = 'FALSE';
  if (splitKeys.length) { params.push(splitKeys); inSplit = `((ri.sheet_id || '||' || ri.tab_name) = ANY($${params.length}::text[]))`; }
  const relaxForSplit = c => (inSplit === 'FALSE' ? c : `(${c} OR ${inSplit})`);
  const strictConds = [];   // split 후보에서 풀어 준 조건 — 행 단위로 다시 계산해 split 이 아니면 걸러낸다
  // alt 가 있으면 split 후보에서도 **alt 를 만족할 때만** 푼다(통째로 풀지 않는다).
  const strict = (c, alt) => {
    strictConds.push(c);
    if (inSplit === 'FALSE' || !alt) return relaxForSplit(c);
    return `(${c} OR (${inSplit} AND ${alt}))`;
  };
  const where = [
    // ★ 결정 318 — split 에서도 리뷰 제출 뒤에만(strict 로 감싸지 말 것 — 감싸면 리뷰 전 리뷰비 지급이 되살아난다)
    'ri.is_submitted = TRUE',
    'ri.row_index IS NOT NULL',
    "COALESCE(ri.phone8,'') <> ''",
    // 알림톡 3회 성공 뒤 최종기한까지 미작성으로 종결된 작업은, 나중에 리뷰칸이 바뀌어도
    // 자동 입금대상으로 되살리지 않는다. 실제 제출 여부(is_submitted)와 종결 원장은 별개다.
    `NOT EXISTS (
        SELECT 1 FROM review_closed_targets rrs
         WHERE rrs.sheet_id = ri.sheet_id AND rrs.tab_name = ri.tab_name
           AND rrs.row_index = ri.row_index AND rrs.review_status = 'closed_no_review')`,
    `NOT EXISTS (SELECT 1 FROM reviewer_participations p WHERE p.sheet_id=ri.sheet_id AND p.tab_name=ri.tab_name
      AND p.row_index=ri.row_index AND p.lifecycle_status='active' AND p.review_obligation_status IN ('pending','unknown'))`,
    // 미입금 — search.service._isPaid 와 동일 규칙(SQL 판)
    /* ★ 결정 292 — split 작업에서도 입금 칸을 **통째로** 풀지 않는다(레드팀): 채워진 입금 칸이 **모두 업체가 넣은 값**
         (활성 편집기록이 `업체#…` 이고 지금 칸 값과 같다 = 업체가 보낸 제품비 기록)일 때만 "아직 우리 리뷰비 미지급"으로 본다.
         우리 직원이 [💰 입금수정]으로 적은 날짜(원장 없이 우리가 보낸 돈)는 그대로 "이미 입금" — 리뷰비를 또 보내지 않는다. */
    strict(`NOT (ri.is_submitted2 = 'PAID' OR EXISTS (
        SELECT 1 FROM jsonb_each_text(COALESCE(ri.row_json, '{}'::jsonb)) kv
         WHERE kv.key ILIKE ANY($1) AND btrim(kv.value) <> ''))`,
      `NOT EXISTS (
        SELECT 1 FROM jsonb_each_text(COALESCE(ri.row_json, '{}'::jsonb)) kv
         WHERE kv.key ILIKE ANY($1) AND btrim(kv.value) <> ''
           AND NOT EXISTS (
             SELECT 1 FROM campaign_participants cp
               JOIN participant_edits pe
                 ON pe.sheet_id = cp.sheet_id AND pe.tab_name = cp.tab_name
                AND ((pe.anchor_type = 'order' AND cp.order_submission_id::text = pe.anchor_value)
                  OR (pe.anchor_type = 'manual' AND cp.id::text = pe.anchor_value)
                  OR (pe.anchor_type = 'identity' AND cp.identity_key = pe.anchor_value))
              WHERE cp.sheet_id = ri.sheet_id AND cp.tab_name = ri.tab_name AND cp.seq = ri.row_index
                AND cp.deleted_at IS NULL AND cp.active = TRUE
                AND pe.field = 'col:' || kv.key AND pe.reverted_at IS NULL
                AND left(pe.created_by, 3) = '업체#' AND btrim(COALESCE(pe.value_text, '')) = btrim(kv.value)))`),
    // 작업보드에서 수동으로 `8/11`을 입력한 행은 실제 입금완료로 간주한다.
    // 대상 좌표는 아래 manual_paid CTE에서 한 번만 계산한다. 행별 상관 서브쿼리로
    // participant_edits 전체를 반복 조회하면 운영 데이터에서 같은 인덱스를 35만 회 이상 탄다.
    // ★ 결정 292 — split 에서도 풀지 않는다(수동 입금 표시 = 우리가 보낸 돈).
    `NOT EXISTS (
        SELECT 1 FROM manual_paid mp
         WHERE mp.sheet_id = ri.sheet_id AND mp.tab_name = ri.tab_name
           AND mp.row_index = ri.row_index)`,
    // ★ 다운로드 이력 잠금 — 살아있는 회차 항목이 있으면 제외
    // ★★ 결정 562 — 끝의 OFFSET 0 을 떼지 말 것: 줄마다 색인으로 찾게 붙잡는 표시다. 떼면 DB 가 조인으로 풀어
    //    회차 항목 표 전체를 수백 번 다시 훑는다(운영 실측 4.2초 → 1.4초). 제외 조건 자체는 그대로다.
    `NOT EXISTS (
        SELECT 1 FROM payment_batch_items pi
         WHERE pi.sheet_id = ri.sheet_id AND pi.tab_name = ri.tab_name
           AND pi.row_index = ri.row_index AND pi.status IN ('pending','paid')
        OFFSET 0)`,
    // 실제 입금 원장은 성공했는데 작업보드 표시·장부 재생성만 누락된 경우도 재지급 대상으로 살려내지 않는다.
    // 단, 관리자가 나중에 해당 행을 '미입금'으로 명시 정정(is_paid=false)한 경우에는 그 이전 원장만 풀어준다.
    // 정정 후 새 입금 원장이 생기면 시각 비교로 다시 잠겨 중복 이체를 막는다.
    // ★ 결정 292 — ① 업체가 자기 입금 기록을 비운 것(created_by 업체#…)은 우리 원장을 푸는 정정이 아니다
    //   ② split 후보 작업에서는 이 예외를 쓰지 않는다 — 그 작업의 입금 칸은 업체 제품비 기록이라, 칸을 비워도 우리 리뷰비는 나간 돈이다.
    paymentRecordLockSql(inSplit),
  ];
  /* ★ 결정 247(2026-10-15 사용자 요청 "업체입금이면 리뷰 등록 여부와 상관없이 계좌 상시 공개") — **업체 화면 계좌 전용 모드**.
       리뷰 제출·입금·회차·종결·현금영수증 같은 "지금 보낼 건인가" 조건을 모두 빼고, 그 작업의 **모든 참여 줄**의 송금 계좌만 계산한다.
       계좌 판정(양식 → 고친 계좌 → 직원이 고친 칸, 마지막 값 우선)은 아래 같은 코드를 그대로 탄다(사본 0).
       ★ 한 작업 지정이 필수다(sheetId+tabName) — 이 모드의 결과는 **이체 대상이 아니다**. 회차 만들기·입금관리는 이 모드를 쓰지 않는다. */
  const accountsOnly = accountsOnlyMode;
  if (accountsOnly) {
    if (!opts.sheetId || !opts.tabName) throw new Error('accountsForAllRows: sheetId·tabName 필수');
    where.length = 0;
    where.push('ri.row_index IS NOT NULL', "COALESCE(ri.phone8,'') <> ''", '$1::text[] IS NOT NULL');   // $1 은 다른 모드의 미입금 조건 자리(형 추론용)
  }
  if (opts.sheetId) { params.push(opts.sheetId); where.push(`ri.sheet_id = $${params.length}`); }
  if (opts.tabName) { params.push(opts.tabName); where.push(`ri.tab_name = $${params.length}`); }

  const pageSize = 2000;
  const resultLimit = accountsOnly ? 10000 : 2000;
  const limitParam = params.length + 1;
  const offsetParam = params.length + 2;
  const candidateSql =
    `WITH manual_paid AS MATERIALIZED (
       SELECT DISTINCT cp.sheet_id, cp.tab_name, cp.seq AS row_index
         FROM participant_edits pe
         JOIN campaign_participants cp
           ON cp.sheet_id = pe.sheet_id AND cp.tab_name = pe.tab_name
          AND ((pe.anchor_type = 'order' AND cp.order_submission_id::text = pe.anchor_value)
            OR (pe.anchor_type = 'manual' AND cp.id::text = pe.anchor_value)
            OR (pe.anchor_type = 'identity' AND cp.identity_key = pe.anchor_value))
        WHERE cp.deleted_at IS NULL AND cp.active = TRUE
          AND pe.field = 'col:입금' AND pe.kind = 'text' AND pe.reverted_at IS NULL
          AND btrim(pe.value_text) = '8/11'
     )
     SELECT ri.sheet_id AS "sheetId", ri.tab_name AS "tabName", ri.row_index AS "rowIndex",
            ri.reviewer_name AS "reviewerName", ri.phone8 AS "phone8",
            ri.start_date AS "startDate", ri.product_name AS "productName",
            -- 상품비 폴백 재료(주문 원장에 없는 행용). ★ row_json 을 통째로 끌어오지 않는다 —
            --   '금액' 이 든 칸만 남긴 작은 객체를 만들고 **최종 판정은 extractAmountNumber** 가 한다
            --   (SQL 에 판정 사본을 두면 레거시 화면과 금액이 갈린다).
            (SELECT jsonb_object_agg(kv.key, kv.value)
               FROM jsonb_each_text(COALESCE(ri.row_json, '{}'::jsonb)) kv
              WHERE replace(kv.key, ' ', '') LIKE '%금액%'
                 OR replace(kv.key, ' ', '') = ANY($2)) AS "amountCells",
            -- 혼합배송 리뷰비 판정은 배송구분 한 칸만 필요하다. 행 JSON 전체를 넘기지 않아
            -- 기존 입금 후보/작업보드 금액 조회의 작은-행 계약을 보존한다.
            COALESCE(ri.row_json->>'배송구분', '') AS "deliveryKind",
            -- 결정 292: split 후보 작업에서 풀어 준 조건을 그 행이 원래 통과하는가(아니면 split 일 때만 남긴다)
            ${inSplit === 'FALSE' || accountsOnly ? 'TRUE' : `(NOT ${inSplit} OR (${strictConds.join(' AND ')}))`} AS "strictOk"
      FROM review_index ri
      WHERE ${where.join(' AND ')}
      ORDER BY ri.sheet_id, ri.tab_name, ri.row_index
      LIMIT $${limitParam} OFFSET $${offsetParam}`;

  // 현금영수증 미제출 행을 제외한 뒤 2,000건을 채운다. LIMIT을 먼저 적용하면 앞쪽의
  // 미제출 행이 자리를 계속 차지해 뒤쪽 정상 지급 대상이 영구적으로 조회되지 않는다.
  const rows = [];
  let offset = 0;
  while (rows.length < resultLimit) {
    const { rows: pageRows } = await _queryCandidates(candidateSql, [...params, pageSize, offset]);
    if (!pageRows.length) break;
    const eligibleRows = accountsOnly ? pageRows : await filterReceiptEligiblePaymentRows(_db(), pageRows);
    rows.push(...eligibleRows.slice(0, resultLimit - rows.length));
    if (pageRows.length < pageSize) break;
    offset += pageRows.length;
  }
  if (!rows.length) return { items: [], summary: _summarize([]), splitWorks: [] };

  const sheetIds = [...new Set(rows.map(r => r.sheetId))];
  const tabNames = [...new Set(rows.map(r => r.tabName))];
  const phone8s = [...new Set(rows.map(r => r.phone8).filter(Boolean))];

  const [campMap, orderMap, acctMap, tabMap, workboardAmountMap, workboardPopulation, reviewCellMap] = await Promise.all([
    _loadCampaigns(sheetIds, tabNames),
    _loadOrderPrices(sheetIds, tabNames),
    _loadAccounts(phone8s),
    _loadTabMeta(sheetIds, tabNames),
    loadWorkboardAmounts(_db(), rows.map(r => ({
      // 금액 판정에는 이미 추린 금액 칸만 넘긴다. 배송구분은 위 SELECT의 단일 칸으로
      // 별도 사용하므로, 행 JSON 전체가 이 경로에 섞여 기존 금액 우선순위를 바꾸지 않는다.
      sheetId: r.sheetId, tabName: r.tabName, rowIndex: r.rowIndex, rowJson: r.amountCells,
    }))),
    loadWorkboardAmountPopulation(_db(), rows),
    _loadReviewSubmitCells(rows),
  ]);


  const nativeTargets=await require('./dualChannelReview.service').bundleTargetsForRows(_db(),rows);
  // Native bundle orders may live at campaign:* coordinates; preserve their original fee snapshot too.
  for(const target of nativeTargets.values()){
    const p=target.parent;
    orderMap[target.sheetId+'||'+target.tabName+'||'+target.rowIndex]={price:p.price,feeSnapshot:p.review_fee_snapshot,
      deliveryReviewFeeMixSnapshot:p.delivery_review_fee_mix_snapshot,orderDate:toKstDate(p.submitted_at),orderedAt:p.submitted_at||null,
      bank:p.bank||'',account:p.account||'',depositor:p.depositor||'',qtyTierAmount:null};
  }
  // 참여행/주문의 현재 소유자 링크는 행 연락처보다 먼저 쓴다. 레거시 제출 링크만 있는 행은
  // 현재 연락처가 등록 리뷰어 한 명에게 정확히 연결되면 현재 계좌를 우선한다.
  const ownerAcctMap = await _loadOwnerAccountsByRow(rows);
  // 좌표로 못 찾은 행만 — 모집공고 경유 주문은 원장 좌표가 `campaign:<공고ID>` 라 위 조회에 안 걸린다.
  const linkedFormMap = await _loadLinkedFormAccounts(
    rows.filter(r => !orderMap[r.sheetId + '||' + r.tabName + '||' + r.rowIndex]));
  // ★ 결정 289 ④ 보완 — 고른 구매수량 단계 금액도 같은 이유로 좌표 조회에 안 걸린다(단계 주문은 **전부** 공고 경유).
  //   경고를 줄이는 재료로만 쓴다 — 계좌·금액 판정에는 넣지 않는다(위 연결 계좌 조회와 분리).
  const linkedTierMap = await _loadLinkedQtyTierAmounts(
    rows.filter(r => !orderMap[r.sheetId + '||' + r.tabName + '||' + r.rowIndex]));
  /* ★ 결정 376 재료 — 작업표 줄에 연결된 주문의 금액(공고 경유 주문은 좌표 조회에 안 걸린다).
       「0원 구매 · 리뷰비만」을 **막는 쪽으로만** 쓴다(금액·계좌 판정에는 넣지 않는다). 조회 실패 = null = 전 건 보류(fail-closed). */
  const linkedOrderPrices = await _loadLinkedOrderPrices(rows);
  // ★ 결정 231 재료 — 이 줄에서 이미 이체 실패한 계좌 · 등록 계좌가 마지막으로 바뀐 시각(둘 다 실패해도 종전 동작)
  const failedAcctMap = await _loadFailedAccounts(rows);
  // ★ 결정 233 재료 — 직원이 작업보드에서 고친 은행·계좌번호·예금주(조회 실패 = 빈 결과 = 종전 동작)
  const wbAcctMap = await _loadWorkboardAccountEdits(rows);
  const acctChangeMap = await _loadAccountChangeTimes([
    ...Object.values(acctMap), ...Object.values(ownerAcctMap)].map(a => a && a.reviewerId).filter(Boolean));
  /* ★ 결정 292 — split 후보로 조건을 풀어 읽은 행 중 **실제 입금 방식이 split 이 아닌** 작업의 행은 원래 조건(미입금)을
       다시 건다(공고가 은행을 명시해 탭의 split 값이 무시되는 경우 등). 판정 = payoutModeFrom — 아래 금액·은행 계산과 같은 재료. */
  const _modeOf = key => payoutModeFrom(campMap[key] && campMap[key].transferBank, tabMap[key] && tabMap[key].transferBank);
  if (rows.some(r => r.strictOk === false)) {
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      if (r.strictOk === false && _modeOf(r.sheetId + '||' + r.tabName).mode !== 'split') rows.splice(i, 1);
    }
    if (!rows.length) return { items: [], summary: _summarize([]), splitWorks: [] };
  }
  // ★ 결정 247 재료 — 업체가 직접 입금하는 작업(이체은행 = 업체입금 · 판정 실패 = null = 전 건 보류 · fail-closed)
  const advPayoutTabs = await _classifyAdvertiserPayout(
    [...new Set(rows.map(r => r.sheetId + '||' + r.tabName))], campMap, tabMap);
  /* ★ 결정 411 재료 — 예약리뷰 작업의 매장 안내(환급형/무료체험형 · 1건 결제금액). 자리표가 있는 작업만 키가 생긴다.
       조회 실패 = null → 예약리뷰로 판정된 줄은 「확인 필요」 보류(fail-closed) · 예약 아닌 줄은 종전 그대로. */
  const _tabPairs = [...new Map(rows.map(r => [r.sheetId + '||' + r.tabName, { sheetId: r.sheetId, tabName: r.tabName }])).values()];
  const bookingPlaces = await require('./bookingSlots.service').placeInfoForTabs(_db(), _tabPairs);
  /* ★★ 결정 437 재료 — 영수증리뷰 작업의 매장 안내 + 영수증 자리(작업표 줄 번호). 영수증 묶음이 있는 작업만 키가 생긴다.
       조회 실패 = null → 종류 칸이 receipt 인 줄은 「확인 필요」 보류(fail-closed) · 영수증 아닌 줄은 종전 그대로. */
  const receiptSeats = await require('./receiptPool.service').payoutInfoForTabs(_db(), _tabPairs);
  /* ★★ 결정 516 재료 — 「받은 사진 미사용」 자동 반려(또는 직원 반려)가 걸려 있는 줄. 반려가 풀릴 때까지(리뷰어가 다시 내 통과 · 직원 [정상으로 되돌리기]) 리뷰비를 막는다.
       판정 단일 출처 = photoUseCheck.holdKeys 하나. 읽기 실패는 던진다 = 입금 목록이 안 뜬다(fail-closed — 반려 건에 돈이 새는 것보다 낫다). */
  const _photoHeld = await require('./photoUseCheck.service').holdKeys(_db(), rows.map(r => ({ sheetId: r.sheetId, tabName: r.tabName, rowIndex: r.rowIndex })));

  /* ★★ 결정 512 재료 — 블로그체험단 줄의 (구간표 스냅샷 · 받았어요 시각 · 포스팅 시각). **블로그 작업의 줄이 있을 때만** 읽는다(그 밖은 조회 0 · 금액 불변).
       조회 실패 = null → 블로그 줄은 `blog_bonus_unknown` 보류(fail-closed — 0 으로 접어 먼저 내보내면 박제돼 추가금을 못 준다). */
  const _isBlogKey = key => resolveWorkKind({ campaignKind: campMap[key] && campMap[key].workKind, tabKind: tabMap[key] && tabMap[key].workKind }) === 'blog';
  const _blogRows = rows.filter(r => _isBlogKey(r.sheetId + '||' + r.tabName));
  const blogInputs = _blogRows.length ? await require('./blogDelivery.service').payoutInputsForRows(_db(), _blogRows) : new Map();
  /* ★★ 결정 522 재료 — 블로그 줄의 「포스팅 자동 점검」 확인 전 보류. 미달·확인 필요이거나 직원이 수정 요청한 줄은 [확인 완료] 전까지 보류한다(판정 = blogPostCheck.isHold 한 곳).
       조회 실패 = null → 블로그 줄은 보류(fail-closed). 점검 줄이 없는 줄(가이드 없는 공고)은 보류 없음 = 종전 그대로. */
  const blogCheckHolds = _blogRows.length ? await require('./blogPostCheck.service').holdKeysForRows(_db(), _blogRows) : new Set();

  const items = rows.map(r => {
    const key = r.sheetId + '||' + r.tabName;
    const camp = campMap[key] || null;
    const tab = tabMap[key] || null;
    const ord = orderMap[key + '||' + r.rowIndex] || null;
    // 등록DB 계좌 해석 순서 = ① 현재 참여행/주문 소유자 → ② 현재 행 연락처 → ③ 레거시 제출 링크.
    const ownerAcct = ownerAcctMap[key + '||' + r.rowIndex] || null;
    const directAcct = acctMap[r.phone8] || null;
    // 같은 번호가 여러 등록 리뷰어에게 연결되면 현재 행 소유자를 확정할 수 없다.
    // 이때 오래된 제출 링크로 빠지면 과거 소유자에게 송금되므로 owner_link는 사용하지 않는다.
    const safeOwnerAcct = ownerAcct && ownerAcct.source === 'owner_link'
      && acctMap.ambiguousPhone8s.has(r.phone8) ? null : ownerAcct;
    const registeredAcct = safeOwnerAcct && safeOwnerAcct.source !== 'owner_link'
      ? safeOwnerAcct
      : directAcct || safeOwnerAcct || null;
    /* ★★★ 그 건의 구매양식 계좌가 이긴다 (사용자 확정 2026-09-21 — 종전 규율을 뒤집었다)
         왜: 종전에는 **등록DB 계좌가 언제나 이겨** 리뷰어가 양식에 적어 낸 계좌를 보지도 않았다.
         실사고(모기위키 439/440) — 타계정 "백운"(정재석의 타계정, 전용계좌 미등록) 건이 양식에
         김솔지 계좌를 적었는데 등록DB의 주인 계좌(정재석)로 나가, 김솔지는 2건 중 1건만 받았다.
         전수 점검 결과 같은 불일치가 **40건**(예금주까지 다른 건 23건 · 746,800원)이었고, 그중
         31건은 리뷰어가 **직접** 제출한 건이었다 = 양식에서 계좌를 바꿔 적어도 반영되지 않았다.
       ★ **다를 때 조용히 보내지 않는다** — 아래 `accountMismatch` 로 두 계좌를 화면에 함께 실어
         보내고, 담당자가 체크를 풀면 그 건만 보류된다(회차에 안 담긴다).
       ★ **반쪽 값은 인정하지 않는다** — `_orderAccount` 가 은행·계좌·예금주 셋이 다 있을 때만
         객체를 돌려준다(반쪽으로 이체 파일을 만들면 은행이 통째로 거부한다).
       ★ **`reviewerId` 는 만들지 않는다**(112 규율 유지) — 양식 계좌는 지목할 등록 리뷰어가 없어
         회차 스냅샷 대조에서 `unverifiable` 로 빠져야 다운로드가 막히지 않는다.
       ★ 되돌리기 = env `PAYMENT_FORM_ACCOUNT_FIRST=0` (코드 변경 0). */
    // ★ 계좌 근거로만 쓴다 — 상품비·리뷰비 스냅샷(`ord`)에는 섞지 않는다(금액 불변).
    const linkedForm = linkedFormMap[key + '||' + r.rowIndex] || null;
    const formAcct = _orderAccount(ord || linkedForm, r);
    const formFirst = _formAccountFirst() && !!formAcct;
    /* ★★★ 예외 — **리뷰어가 고친 계좌를 쓴다** (사용자 확정 2026-10-13 · 결정 231)
         왜(실사고 임혜정 고양이사료 18·간장 398): 9/25 양식에 계좌를 13자리로 잘못 적어 이체 실패 →
         10/8 내정보에서 고쳤지만 위 규칙이 **그 주문의 양식 계좌를 계속 이기게 해** 10/12 또 실패(간장은 4회).
         실패 안내문은 "내정보에서 고치면 다음 이체 때 다시 시도"라 리뷰어에게 막다른 길이었다.
       조건(셋 다): ① 등록 계좌가 온전하고 양식 계좌와 다르다 ② **예금주가 같다**(같은 사람이 고친 것 —
         157 사고처럼 예금주가 다른 경우는 양식이 계속 이긴다) ③ 양식 계좌가 **이 줄에서 이미 이체 실패**했거나,
         등록 계좌가 **그 주문 뒤에** 바뀌었다(`reviewer_account_change_audit` — DB 트리거가 모든 변경을 남긴다).
       ★ 타계정은 그 명의 항목의 변경만 본다(소유자 본계좌 변경으로 타계정 건을 바꾸지 않는다). */
    const regComplete = !!(registeredAcct && normalizeAccount(registeredAcct.bankAccount)
      && String(registeredAcct.bankName || '').trim() && String(registeredAcct.accountHolder || '').trim());
    const rowKey = key + '||' + r.rowIndex;
    const failedSet = failedAcctMap[rowKey] || null;
    const formFailed = !!(formFirst && failedSet && failedSet.has(normalizeAccount(formAcct.bankAccount)));
    // 양식 계좌가 정해진 시각 = **제출 시각만**(결정 233). ★ updated_at·last_edit_seq 는 쓰지 않는다(완화 금지) —
    // 둘 다 계좌가 아닌 칸(결제금액·주소·연락처·구매일자) 편집이나 미러·역동기화에도 바뀌어, 직원·고객이 고친 계좌가
    // 늘 "더 옛것"으로 밀렸다(실측: 이노크아든 70 의 8/20 직원 수정이 무시됨 · 리뷰 지적: 결제금액만 고쳐도 옛 계좌로 회귀).
    // 작업보드 셀 편집은 은행·계좌·예금주를 원장에 되쓰지 않으므로 양식 계좌 자체는 제출 뒤 바뀌지 않는다.
    const orderedAt = (ord && ord.orderedAt) || (linkedForm && linkedForm.orderedAt) || null;
    const regChangedAt = regComplete ? _acctChangedAt(acctChangeMap, registeredAcct, r.phone8) : null;
    const regChangedAfterOrder = !!(regChangedAt && orderedAt && new Date(regChangedAt).getTime() > new Date(orderedAt).getTime());
    const sameHolder = !!(formFirst && regComplete
      && _holderKey(formAcct.accountHolder) === _holderKey(registeredAcct.accountHolder));
    // ★ 이름으로만 찾은 타계정(번호 없음 — subPhone8 null)은 빼다: 회차 스냅샷이 'self' 로 박제돼
    //   다음 대조가 소유자 본계좌와 비교해 **회차 전체가 다운로드 불가**가 된다(리뷰 지적 — 기존 결함이 이 길로 열린다).
    // ★ 전용 계좌 없이 소유자 계좌를 물려 쓰는 타계정도 뺀다 — 소유자가 본계좌를 바꾸면 감사 트리거가 그 타계정에도
    //   변경 줄을 남겨(migration 125) "주문 뒤 변경"으로 잡히고, 타계정 건이 소유자의 새 계좌로 돌아간다(Codex P1).
    const regTargetable = !!registeredAcct
      && !(registeredAcct.isSub && (registeredAcct.subPhone8 === null || registeredAcct.inheritsOwner));
    // 은행·계좌번호를 **함께** 비교한다 — 계좌번호는 맞고 은행만 틀리게 적었다가 내정보에서 은행만 고친 경우도 잡는다(Codex P2)
    const _bankKey = _bankKeyOf;
    const regDiffersFull = !!(formFirst && regComplete && (
      normalizeAccount(formAcct.bankAccount) !== normalizeAccount(registeredAcct.bankAccount)
      || _bankKey(formAcct.bankName) !== _bankKey(registeredAcct.bankName)));
    const preferRegistered = !!(formFirst && regComplete && sameHolder && regTargetable && regDiffersFull
      && (formFailed || regChangedAfterOrder));
    const useForm = formFirst && !preferRegistered;
    const acctBase = useForm
      // 신원 추적 필드(누가 참여했나)는 **등록DB 기준을 유지**한다 — 계좌(어디로 보내나)와 별개다.
      ? { ...formAcct,
          ownerReviewerId: (registeredAcct && registeredAcct.ownerReviewerId) || null,
          participantIdentityId: (registeredAcct && registeredAcct.participantIdentityId) || null }
      : (registeredAcct || formAcct || null);
    /* 화면에 **말해야 하는 경우만** 재료를 싣는다(경고 전용 — 판정·보류는 하지 않는다).
       ★★ **두 계좌가 같으면 `null`** — 양식 계좌가 기본 경로가 되면서 `accountSource==='order'`
          가 대부분의 행에 붙는데, 그때마다 배지를 띄우면 **진짜 신호(불일치)가 묻힌다**(늑대소년).
       ★ 비교는 숫자만(`normalizeAccount`) — `725602-00-129824` ↔ `72560200129824` 를 다름으로 오판 금지.
       ★ `registered: null` = 등록된 계좌가 아예 없어 양식 계좌가 유일한 근거인 경우(112 의 2e). */
    const _mmForm = formAcct ? {
      bankName: formAcct.bankName || '',
      accountTail: normalizeAccount(formAcct.bankAccount).slice(-4),
      accountHolder: formAcct.accountHolder || '',
    } : null;
    const _mmReg = registeredAcct ? { bankName: registeredAcct.bankName || '',
      accountTail: normalizeAccount(registeredAcct.bankAccount).slice(-4),
      accountHolder: registeredAcct.accountHolder || '',
      name: registeredAcct.name || '', isSub: !!registeredAcct.isSub } : null;
    // `using` = 실제로 보내는 쪽('form' 양식 / 'registered' 리뷰어가 고친 등록 계좌) — 화면 안내 첫 줄이 이것으로 갈린다.
    const mismatchBase = preferRegistered
      ? { form: _mmForm, registered: _mmReg, holderDiffers: false, using: 'registered',
          reason: formFailed ? 'form_failed' : 'registered_changed' }
      : !useForm ? null
      : !registeredAcct
        ? { form: _mmForm, registered: null, holderDiffers: false, using: 'form' }
        : normalizeAccount(formAcct.bankAccount) !== normalizeAccount(registeredAcct.bankAccount)
          ? {
              form: _mmForm,
              registered: _mmReg,
              holderDiffers: String(formAcct.accountHolder || '').trim() !== String(registeredAcct.accountHolder || '').trim(),
              using: 'form',
            }
          : null;   // ← 같으면 아무 말도 하지 않는다

    /* ★★★ 직원이 작업보드에서 고친 계좌(은행·계좌번호·예금주 칸) — **마지막에 바뀐 값이 이긴다**
         (사용자 확정 2026-10-13 · 결정 233 "직원이든 고객이든 마지막에 적용된 값을 우선").
         왜(실사고): 이노크아든 70 — 8/20 직원이 작업보드에서 계좌를 고쳤는데 입금은 옛 계좌로 9번 더 나가 전부 실패.
         작업보드 셀 편집은 은행·계좌·예금주를 주문 원장에 되쓰지 않는다(orderLedger — 금전 오염 위험, 그대로 둔다).
         그래서 입금관리가 **작업보드에 보이는 값**을 직접 읽는다(결제금액을 작업보드 표시값으로 읽는 것과 같은 규율).
       ★ 고친 칸만 바꾸고 나머지는 지금 쓰는 근거(양식 → 등록)에서 채운다. 셋이 다 차야 인정(반쪽 거부).
       ★ 비교 시각 — 지금 고른 값이 정해진 때: 양식 = max(제출, 주문 기록 수정) · 등록 = 감사표 마지막 변경.
         직원 수정이 그보다 나중이면 직원 값. 고객이 그 뒤에 내정보를 또 고쳤다면(231 조건 충족 시) 고객 값.
       ★ 지목할 등록 리뷰어가 없으므로 `reviewerId` 를 만들지 않는다(157 — 스냅샷 대조 unverifiable).
       ★ 모호한 줄(같은 주문·신원이 여러 줄)은 쓰지 않는다 — 작업보드 오버레이와 같은 판단. */
    const wbEdit = wbAcctMap[rowKey] || null;
    // 지금 고른 값이 정해진 시각 — 이보다 **나중에 고친 칸만** 직원 값으로 바꾼다(칸마다 따로 — 옛 은행 칸 수정이
    // 더 최근의 고객 수정을 덮지 않게: 리뷰 지적).
    const chosenAt = preferRegistered ? regChangedAt : useForm ? orderedAt : (acctBase && acctBase === registeredAcct ? regChangedAt : orderedAt);
    const _newer = f => !!(wbEdit && wbEdit[f] && wbEdit[f].value
      && (!chosenAt || new Date(wbEdit[f].at).getTime() > new Date(chosenAt).getTime()));
    let staffAcct = null, staffAt = null;
    if (wbEdit && (_newer('bank') || _newer('account') || _newer('holder'))) {
      // ★ 안 고친 칸은 **지금 실제로 쓰는 계좌**(acctBase)에서 채운다 — 양식에서 채우면 예금주만 다시 적어도
      //   리뷰어가 고친 등록 계좌가 옛 양식 계좌로 되돌아간다(리뷰 지적).
      const base = acctBase || formAcct || registeredAcct || null;
      const pick = (f, baseVal) => _newer(f) ? wbEdit[f].value : baseVal;
      const sBank = String(pick('bank', base && base.bankName) || '').trim();
      const sAcct = normalizeAccount(pick('account', base && base.bankAccount) || '');
      const sHolder = String(pick('holder', base && base.accountHolder) || '').trim();
      for (const f of ['bank', 'account', 'holder']) if (_newer(f) && (!staffAt || new Date(wbEdit[f].at) > new Date(staffAt))) staffAt = wbEdit[f].at;
      if (sBank && sAcct && sHolder) staffAcct = { reviewerId: null, bankName: sBank, bankAccount: sAcct, accountHolder: sHolder,
        isSub: false, source: 'workboard', name: String(r.reviewerName || ''), ownerName: '',
        ownerReviewerId: (registeredAcct && registeredAcct.ownerReviewerId) || null,
        participantIdentityId: (registeredAcct && registeredAcct.participantIdentityId) || null };
    }
    const useStaff = !!(staffAcct && (!acctBase
      || normalizeAccount(staffAcct.bankAccount) !== normalizeAccount(acctBase.bankAccount)
      || _bankKeyOf(staffAcct.bankName) !== _bankKeyOf(acctBase.bankName)
      || _holderKey(staffAcct.accountHolder) !== _holderKey(acctBase.accountHolder)));
    const acct = useStaff ? staffAcct : acctBase;
    const acctMismatch = useStaff
      ? { using: 'workboard', editedAt: staffAt,
          staff: { bankName: staffAcct.bankName, accountTail: staffAcct.bankAccount.slice(-4), accountHolder: staffAcct.accountHolder },
          form: _mmForm, registered: _mmReg,
          // 예금주가 구매양식·등록 계좌 어느 쪽과도 다르면 빨간 경고(사람이 정한 값이라 따르되 한 번 더 보여준다)
          holderDiffers: ![formAcct, registeredAcct].filter(Boolean).some(a => _holderKey(a.accountHolder) === _holderKey(staffAcct.accountHolder)) }
      : mismatchBase;

    // 상품비 = 관리자가 현재 작업보드에서 확인하는 표시값.
    // ★ campaign_participants 물리값 + participant_edits 오버레이를 작업보드 표와 같은 규칙으로
    //   합성하고, 값이 없을 때만 주문 원장으로 폴백한다. 셀에서 18,950 -> 7,650으로 고쳤는데
    //   이체 파일은 옛 주문금액을 쓰는 두 진실원본 사고를 구조적으로 막는다.
    const orderPrice = ord ? _int(ord.price) : 0;
    const displayed = workboardAmountMap.get(workboardAmountKey(r)) || { amount: extractAmountNumber(r.amountCells), source: null };
    const workboardPrice = Number(displayed.amount) || 0;
    const productPrice = workboardPrice || orderPrice;
    const priceSource = workboardPrice ? (displayed.source || 'workboard') : (orderPrice ? 'order' : null);
    const priceMismatch = !!(workboardPrice && orderPrice && workboardPrice !== orderPrice);

    // 리뷰비 = 082 단일 출처(스냅샷 → 구간표 → 폴백). 판정 자체는 `resolveReviewFee` 가 한다.
    // ★ 폴백 순서만 이체은행·통장표시와 **같은 규율**로 넓혔다: 공고 값 → **탭 값**(128).
    //   공고가 없는 작업(옛 작업·외부모집)은 리뷰비를 넣을 칸이 아예 없어 상품비만 이체돼 왔다.
    // ★ 스냅샷·구간표는 여전히 최우선(완화 금지) — 탭 값은 그 뒤의 폴백일 뿐이다.
    // 표시용 날짜(결정 495) — 판정 실패는 null(화면이 원문 그대로/빈 표시). 억지로 날짜를 만들지 않는다.
    const purchaseDate = sheetDateToIso(r.startDate, camp ? camp.campStartDate : null);
    const reviewDate = sheetDateToIso(reviewCellMap.get(_reviewCellKey(r)) || '', purchaseDate || (camp ? camp.campStartDate : null));
    const tabFee = tab && tab.reviewFee != null ? tab.reviewFee : null;
    const campFee = camp && camp.reviewFee != null ? camp.reviewFee : null;
    const feeInfo = resolveReviewFee({
      snapshot: ord ? ord.feeSnapshot : null,
      schedules: camp ? camp.schedules : [],
      orderDate: ord ? ord.orderDate : null,
      sheetDate: camp ? sheetDateToIso(r.startDate, camp.campStartDate) : null,
      fallback: campFee != null ? campFee : (tabFee != null ? tabFee : 0),
    });
    // 혼합 배송은 작업표의 `배송구분` 행값이 기준이다. 한 작업 안에서도 실배송/빈박스가
    // 서로 다른 리뷰비를 받아야 하므로 공고 단일값으로 다시 접지 않는다. 과거에 이미
    // 고정된 주문 스냅샷은 최우선으로 보존한다.
    const deliveryKind = String(r.deliveryKind || '').trim();
    // 신청 시점의 유형별 스냅샷이 있으면 구간표의 단일 숫자 스냅샷보다 행별 금액이 우선한다.
    // 유형별 스냅샷이 없는 과거 주문은 기존 단일 스냅샷을 그대로 보존한다.
    const deliveryFeeMix = ord && ord.deliveryReviewFeeMixSnapshot != null
      ? ord.deliveryReviewFeeMixSnapshot
      : (ord && ord.feeSnapshot != null ? null : (camp && camp.deliveryReviewFeeMix));
    const deliveryFeeInfo = resolveDeliveryReviewFee(deliveryFeeMix, deliveryKind, feeInfo.fee);
    /* ★★ 결정 512 — 블로그체험단: 입금 한 줄 = 상품값 + 원고료 + 빠른 포스팅 추가금(한 번에). 판정 = blogPayoutOf 하나(저장된 날짜·박제 구간표만 읽는다 · NOW() 없음).
         추가금은 **리뷰비(fee)에 합친다** — 금액 식·회차 박제·합계·피드·이체 파일이 읽는 칸이 그대로라 한 번에 맞는다(별도 칸으로 갈라지는 곳 0).
         블로그가 아니거나 구간표가 없으면 bonus 0 · 입력을 읽지도 않는다(= 금액 불변). */
    const _blogInput = blogInputs === null ? null : (blogInputs.get(require('./blogDelivery.service').rowKey(r.sheetId, r.tabName, r.rowIndex)) || undefined);
    const blog = blogPayoutOf({
      isBlog: _isBlogKey(key), loadFailed: blogInputs === null, input: _blogInput,
      checkLoadFailed: blogCheckHolds === null,
      checkHeld: blogCheckHolds !== null && blogCheckHolds.has(require('./blogPostCheck.service').rowKey(r.sheetId, r.tabName, r.rowIndex)),
    });
    const fee = deliveryFeeInfo.fee + (blog ? blog.bonus : 0);
    // 이 금액이 **어디서 왔는지** — 화면이 "공고 값" / "탭 설정" 을 구분해 말한다(조용한 추정 금지).
    const feeSource = deliveryFeeInfo.source === 'delivery_mix' ? 'delivery_mix'
      : feeInfo.source === 'snapshot' ? 'snapshot'
      : feeInfo.source === 'schedule' ? 'schedule'
      : campFee != null ? 'campaign'
      : tabFee != null ? 'tab' : null;

    // 은행 우선순위 = 공고(사람이 정한 값) → **탭 설정** → 작업오더 물건비 자동판정.
    // ★ 탭 설정(`tab_configs.transfer_bank`)은 관리자 대시보드 탭설정에서 예전부터 채워 온 칸인데
    //   M1 이 그것을 안 봐서, 공고가 없는 옛 작업이 전부 '이체은행 미지정' 으로 잠겨 있었다.
    /* ★ 결정 292 — 제품비 업체 · 리뷰비 우리: 리뷰비를 보낼 은행이 이체은행 값에 들어 있다(공고 → 탭 순서 · 같은 판정).
       ★ 은행 판정 단일 출처 = resolveWorkBank (케이뱅크 미리 보내기 피드도 같은 함수를 읽는다 · 결정 452). */
    const payout = _modeOf(key);
    const goodsByAdvertiser = payout.mode === 'split';
    const { bank, bankSource } = resolveWorkBank({
      campRaw: camp && camp.transferBank, tabRaw: tab && tab.transferBank,
      goodsCostType: (camp && camp.goodsCostType) || (tab && tab.goodsCostType),
    });
    const bankAuto = bankSource === 'auto';

    const resolved = acct ? resolveBank(acct.bankName) : null;
    const account = acct ? normalizeAccount(acct.bankAccount) : '';
    // 통장표시도 같은 순서(공고 → 탭 `deposit_name`)
    const campMemo = normalizeMemo((camp && camp.transferMemo) || '');
    const tabMemo = normalizeMemo((tab && tab.depositName) || '');
    const memo = campMemo || tabMemo;
    const memoSource = campMemo ? 'campaign' : tabMemo ? 'tab' : null;
    /* ★ 결정 321 4단계(사용자 확정 2026-11-03) — Q&A체험단은 상품을 사지 않는다 → 이체 금액 = **참여비(리뷰비)만**.
         제품비 칸이 없어 0 이 정상이다(no_price 로 막지 않는다). 판정 = 공고 > 탭 종류(resolveWorkKind 단일 출처).
         모르면(종류 칸 없음) 리뷰로 본다 = 종전처럼 no_price 로 막힌다(보내지 않는 쪽). */
    const isQna = resolveWorkKind({ campaignKind: camp && camp.workKind, tabKind: tab && tab.workKind }) === 'qna';
    /* ★★ 결정 411 — 네이버예약리뷰: 환급형 = 결제금액(1건 금액 이하) + 리뷰비 · 무료체험형 = 리뷰비만. 판정 = bookingPayoutOf 하나.
         예약리뷰 여부 = 공고 > 탭 종류(resolveWorkKind) **또는** 그 작업에 자리표가 있음(종류 칸이 어긋나도 예약 규칙 쪽으로 — fail-closed). */
    const isBooking = !isQna && (resolveWorkKind({ campaignKind: camp && camp.workKind, tabKind: tab && tab.workKind }) === 'booking'
      || !!(bookingPlaces && bookingPlaces.has(key)));
    const booking = bookingPayoutOf({
      isBooking, place: bookingPlaces ? (bookingPlaces.get(key) || null) : null, payoutMode: payout.mode, productPrice,
      reservationNo: displayed.rowJson ? displayed.rowJson[BOOKING_NUMBER_HEADER] : '',
    });
    /* ★★ 결정 437 — 영수증리뷰: 리뷰비만(제품비 0). 결제금액 칸·주문 금액·영수증 금액을 **어디서도 읽지 않는다**(판정 = receiptPayoutOf 하나 ·
         그 함수는 금액 인자를 받지 않는다). 영수증리뷰 여부 = 공고 > 탭 종류(receipt) **또는** 그 작업에 영수증 묶음이 있음(종류 칸이 어긋나도
         영수증 규칙 쪽으로 — fail-closed). Q&A·예약리뷰가 먼저다. 모르면(묶음 조회 실패·오더 계약 못 읽음) 지급으로 접지 않고 보류한다. */
    const isReceipt = !isQna && !isBooking && (resolveWorkKind({ campaignKind: camp && camp.workKind, tabKind: tab && tab.workKind }) === 'receipt'
      || !!(receiptSeats && receiptSeats.has(key)));
    const receipt = receiptPayoutOf({
      isReceipt, seat: receiptSeats ? (receiptSeats.get(key) || null) : null, rowIndex: r.rowIndex, payoutMode: payout.mode,
    });
    const payPrice = booking ? booking.productPrice : receipt ? 0 : productPrice;   // 금액 식에 들어갈 제품비(예약리뷰만 다를 수 있다 · 영수증리뷰는 언제나 0)
    /* ★★ 결정 376(사용자 확정 2026-11-16 "결제금액 0원 작업은 리뷰비만 입금관리에 올라오게") — 일반(우리 은행) 작업에서
         리뷰어가 **0원에 구매**한 줄은 제품비 없이 리뷰비만 보낸다. 판정 = zeroPricePurchaseOf 하나(fail-closed — 모르면 보류).
         금액은 아래 식 그대로(productPrice 0 + 리뷰비) — 금액 식을 바꾸지 않는다. 회차 항목에 zero_price_purchase 로 박제(createBatch).
         ★ 예약리뷰는 이 판정을 타지 않는다(자기 규칙 bookingPayoutOf — 결정 411) · 영수증리뷰도 타지 않는다(receiptPayoutOf — 결정 437). */
    const zeroPricePurchase = !booking && !receipt && zeroPricePurchaseOf({
      payoutMode: payout.mode, isQna, productPrice,
      workboardAmountZero: rowAmountIsExplicitZero(displayed.rowJson || r.amountCells),
      orderPrices: linkedOrderPrices === null ? null
        : [...(ord ? [ord.price] : []), ...(linkedOrderPrices.get(key + '||' + r.rowIndex) || [])],
      workOrder: (camp && camp.workOrder) || (tab && tab.workOrder) || null,
      fee,
    });
    // ★ 결정 292 — 제품비는 업체가 보낸다 → 우리 이체 금액 = **리뷰비만**(회차에는 제품비 0 으로 박제 — createBatch).
    const amount = (goodsByAdvertiser || isQna) ? fee : payPrice + fee;

    const issues = [];      // 있으면 다운로드에서 제외(막는 사유)
    const warnings = [];    // 진행은 되지만 사람이 알아야 하는 것
    if (!bank) issues.push('no_bank');
    if (!acct) issues.push('no_reviewer');
    else {
      if (!resolved) issues.push('bank_unknown');
      if (!account) issues.push('no_account');
      if (!String(acct.accountHolder || '').trim()) issues.push('no_holder');
    }
    // split: 제품비 값이 없다 = 아직 구매(투입) 전 — 리뷰비도 구매가 끝난 줄에만 보낸다(사용자 확정 2026-10-26).
    // ★ 결정 411 — 예약리뷰는 이 줄 대신 bookingPayoutOf 의 사유(결제금액 없음·1건 금액 초과·예약내역 없음·설정 모름)를 싣는다.
    // ★ 결정 437 — 영수증리뷰는 제품비가 없는 것이 정상이다(no_price·not_purchased 로 막지 않는다) — 영수증 사유(이체은행·설정 모름·자리 아님)를 싣는다.
    if (!productPrice && !isQna && !zeroPricePurchase && !booking && !receipt) issues.push(goodsByAdvertiser ? 'not_purchased' : 'no_price');
    if (booking) for (const x of booking.issues) issues.push(x);
    if (blog) for (const x of blog.issues) issues.push(x);   // 결정 512 — 구간표가 있는데 날짜를 모르면 보류(0 으로 접지 않는다)
    if (receipt) for (const x of receipt.issues) issues.push(x);
    if (_photoHeld.has(require('./photoUseCheck.service').rowKey(r.sheetId, r.tabName, r.rowIndex))) issues.push('photo_unused_hold');   // 결정 516
    if (amount <= 0) issues.push(goodsByAdvertiser ? 'split_no_fee' : 'zero_amount');
    /* ★★ 결정 369 — 리뷰오더 물건비는 「업체입금」인데 이체은행이 우리 은행(케이뱅크·하나·자동)인 작업은 **보류**.
         그대로 두면 제품비까지 우리가 보낸다(업체도 보내면 이중 입금 · 2026-11-13 플라워민트·누룽칩 3차가 이 상태였다).
         이체은행을 「제품비 업체 · 리뷰비 …」나 「업체입금」으로 바꾸면 풀린다. 업체입금·제품비 업체 작업은 해당 없음. */
    if (payout.mode === 'ours' && goodsCostSaysAdvertiser((camp && camp.goodsCostType) || (tab && tab.goodsCostType))) {
      issues.push('order_goods_by_advertiser');
    }
    /* ★★ 업체 직접 입금 작업(결정 247 · 사용자 확정 2026-10-14) — 업체가 페이백을 보내므로 **우리는 보내지 않는다**.
         맨 앞 사유로 둔다(createBatch 가 issues[0] 을 건너뛴 사유로 말한다). 모르면(조회 실패) 보내지 않는다(fail-closed —
         업체도 보내고 우리도 보내면 되돌릴 수 없다). */
    if (advPayoutTabs === null) issues.unshift('advertiser_payout_unknown');
    else if (advPayoutTabs.paid.has(key)) issues.unshift('advertiser_pays');
    else if (advPayoutTabs.orphan.has(key)) issues.unshift('advertiser_pays_orphan');   // 보류로 목록에 남긴다(입금 주체 확인 필요)
    // 통장표시가 없어도 이체 자체는 되지만(양식상 필수 아님) 리뷰어가 무슨 돈인지 모른다 → 경고만.
    if (!memo) warnings.push('no_memo');
    /* ★ 양식 계좌 ≠ 등록DB 계좌 — **경고만**(사용자 확정 2026-09-21: 보류시키지 않는다).
       화면이 두 계좌를 나란히 보여주고, 담당자가 체크를 풀면 그 건만 회차에서 빠진다. */
    if (acctMismatch) warnings.push('account_form_override');
    // 결정 292 — 제품비 업체인데 연결된 업체가 없다: 리뷰비는 나가도 제품비를 보내고 적을 사람이 없다(경고 · 막지는 않는다)
    if (goodsByAdvertiser && advPayoutTabs && advPayoutTabs.splitOrphan.has(key)) warnings.push('split_no_advertiser');
    /* ★★ 이 줄에서 **이미 이체 실패한 계좌 그대로** 다시 보내려는 경우(사용자 확정 2026-10-13 · 결정 231) —
         같은 줄이 같은 계좌로 최대 10번까지 실패를 반복했다(계좌를 아무도 안 고쳤는데 매 회차 다시 담겼다).
       ★ 막지(issues) 않고 경고로 둔다 — 은행 쪽 일시 오류였을 수 있어 담당자가 체크하면 다시 담을 수 있어야 한다.
         화면이 이 경고가 붙은 줄을 **처음에 체크 해제** 상태로 둔다(사람이 확인 후 담는다). */
    const failedAgainCount = (failedSet && account) ? (failedSet.get(account) || 0) : 0;
    if (failedAgainCount > 0) warnings.push('failed_account');
    /* ★★ 리뷰비 0 = **리뷰비 없는 작업**이다 — 경고하지 않는다(사용자 확정 2026-08-24).
       종전에는 "근거(feeSource)를 못 찾으면" 경고했는데, 공고가 없는 옛 작업은 근거가 구조적으로
       없어 상시 경고로 뒤덮였다(실측: 보완 목록 37개 작업 대부분). 이 계정은 **상품비만 주는
       작업이 다수**라 0 이 정상값이고, 그 경고가 진짜 신호(계좌·은행 미비)를 묻었다.
       ★ 리뷰비를 정하고 싶으면 **작업보드 › 작업 조건 › 리뷰비**에서 설정한다(창구는 그대로 있다).
       ★ `no_review_fee` 는 이제 어디서도 만들지 않는다 — 라벨·화면 분기도 함께 걷어냈다. */

    return {
      sheetId: r.sheetId, tabName: r.tabName, rowIndex: r.rowIndex,
      tabLabel: (tab && tab.label) || r.tabName,
      // 시트 바로가기 — 아직 구글시트를 직접 열어 확인해야 하는 데이터가 있다(결제금액 칸 등).
      // ★ 무시트/미등록이면 빈 값 = 화면이 버튼을 비활성으로 두고 **사유를 말한다**(죽은 링크 금지).
      sheetUrl: tab ? tab.sheetUrl : '',
      sheetless: !!(tab && tab.sheetless),
      // 작업보드 바로가기 재료 — ★ 화면이 gid 를 추측하지 않게 서버가 실어 준다(리네임 대비).
      tabGid: tab ? (tab.tabGid || '') : '',
      manager: tab ? (tab.manager || '') : '',
      // 담당자를 어디서 읽었는지 — 'order' = 작업 화면과 같은 값 / 'tab' = 탭 설정 폴백
      managerSource: tab ? (tab.managerSource || null) : null,
      reviewerName: r.reviewerName || '', phone8: r.phone8 || '',
      ownerReviewerId: acct && acct.ownerReviewerId ? acct.ownerReviewerId : null,
      participantIdentityId: acct && acct.participantIdentityId ? acct.participantIdentityId : null,
      startDate: r.startDate || '', productName: r.productName || '',
      // 표시 전용(결정 495) — 구매일·리뷰작성일을 「12 / 2 (수)」로 그리는 재료. 판정·금액·다운로드에는 쓰지 않는다.
      purchaseDate, reviewDate,
      campaignId: camp ? camp.id : null,
      campaignTitle: camp ? camp.title : '',
      bank, bankAuto, bankSource, bankLabel: bank ? BANK_LABEL[bank] : '',
      bankName: acct ? (acct.bankName || '') : '',
      bankCode: resolved ? resolved.code : '',
      bankOfficial: resolved ? resolved.name : '',
      bankAccount: account,
      accountHolder: acct ? (acct.accountHolder || '') : '',
      isSub: acct ? !!acct.isSub : false,
      // 이 계좌로 이 줄이 이미 실패한 횟수(0 = 없음) — 화면이 "이전에 실패한 계좌 N회"를 말한다
      failedAccountCount: failedAgainCount,
      // 관리자가 본 송금 계좌의 지문 — 회차 만들 때 그대로인지 대조한다(결정 233)
      payoutFp: acct ? snapshotFingerprint(acct.bankName, account, acct.accountHolder) : '',
      // ★ 계좌 **명의**(누구 이름으로 등록된 계좌인가) — 시트의 이름 칸(`reviewerName`)은
      //   탭마다 주문자/수취인 중 무엇이 잡혔는지 달라 명의 판별에 쓸 수 없다.
      //   타계정이면 `accountOwner` 가 그 명의를 등록한 소유자(본계정) 이름.
      accountName: acct ? (acct.name || '') : '',
      accountOwner: acct ? (acct.ownerName || '') : '',
      // 계좌를 고칠 대상 지목 — ★ phone8 은 GENERATED·비유니크라 키로 쓰지 않는다(같은 뒤8자리 타인 행 오염).
      //   본계정은 reviewers.id, 타계정은 소유자 id + 그 명의 phone8.
      // ★ 폴백(소유자 링크)로 찾은 건은 그 명의가 `sub_accounts` 에 **실제로 등록돼 있을 때만**
      //   타계정으로 지목한다 — 없는 명의를 지목하면 보완 저장이 `sub_not_found` 로 죽는다.
      accountRef: acct && acct.reviewerId
        ? { reviewerId: acct.reviewerId,
            subPhone8: acct.isSub ? (acct.subPhone8 === undefined ? r.phone8 : acct.subPhone8) : null,
            // ★ 조각 2-2(결정 177): 같은 번호를 쓰는 타계정을 가르는 이름 — 타계정을 실제로 지목할 때만 싣는다
            ...(acct.isSub && (acct.subPhone8 === undefined ? r.phone8 : acct.subPhone8) ? { subName: acct.name || null } : {}) }
        : null,
      // 계좌를 어떻게 찾았는지 — self/sub(연락처 매칭) · owner_order/owner_link(소유자 링크 폴백)
      //   · order(그 건의 구매양식 계좌 — 2026-09-21 확정으로 **기본 경로**가 됐다)
      accountSource: acct ? (acct.source || (acct.isSub ? 'sub' : 'self')) : null,
      /* 양식 계좌로 보내는데 등록DB 계좌가 **다를 때만** 실린다(같거나 등록 계좌가 없으면 null).
         화면은 이 값을 **그리기만** 한다 — 판정 사본을 만들지 않는다. */
      accountMismatch: acctMismatch,
      // ★ 결정 437 — 영수증 줄은 금액 칸 옆 「수정값/원장」 딱지·금액 불일치 표시를 달지 않는다(금액은 0 인데 「작업보드 값을 적용했다」는 설명이 거짓이 된다)
      productPrice: payPrice, reviewFee: fee, amount, priceSource: receipt ? null : priceSource, feeSource, deliveryKind,
      // 결정 512 — 블로그 빠른 포스팅 추가금(원고료와 합쳐 reviewFee 에 들어 있다 · 화면 구성 표기용). 추가금이 있는 줄에만 키가 생긴다(그 밖은 모양 불변).
      ...(blog && blog.bonus > 0 ? { feeBonus: blog.bonus, feeBonusDays: blog.tierDays } : {}),
      // 결정 292 — 입금 방식(ours|advertiser|split). split = 제품비는 업체, 금액은 리뷰비만. 화면이 받은 값을 회차 만들 때 되돌려 대조한다.
      payoutMode: payout.mode, goodsByAdvertiser,
      isQna,   // 결정 321 4단계 — createBatch 가 회차 항목에 is_qna 로 박제(isFeeOnlyItem 에서 빠지는 근거)
      zeroPricePurchase,   // 결정 376 — 0원 구매 · 리뷰비만(createBatch 가 zero_price_purchase 로 박제 · isFeeOnlyItem 에서 빠지는 근거)
      // 결정 411 — 예약리뷰: 돈 방식(refund|free)·1건 결제금액(환급 상한 · 화면 보완 카드 안내용)·무료체험형 표시
      //   (bookingFree = createBatch 가 zero_price_purchase 로 박제 — 리뷰비만이 정상인 항목 · isFeeOnlyItem 에서 빠지는 근거)
      bookingPayMode: booking ? booking.payMode : null, bookingPayCap: booking ? booking.cap : null,
      bookingFree: !!(booking && booking.free),
      // 결정 437 — 영수증리뷰(리뷰비만 · 결제금액·주문 금액을 읽지 않음): createBatch 가 zero_price_purchase 로 박제 · isFeeOnlyItem 에서 빠지는 근거
      receiptFree: !!(receipt && receipt.free),
      workboardPrice, orderPrice, priceMismatch: receipt ? false : priceMismatch,
      qtyTierAmount: (ord && ord.qtyTierAmount) || linkedTierMap[key + '||' + r.rowIndex] || null,
      tabReviewFee: tabFee, campaignReviewFee: campFee,
      transferMemo: memo, memoSource,
      issues, warnings,
      payable: issues.length === 0,
    };
  });


  if(!accountsOnly){
    const review=require('./dualChannelReview.service');
    const payout=require('./dualChannelPayout.service');
    for(const it of items){
      const target=nativeTargets.get([it.sheetId,it.tabName,Number(it.rowIndex)].join('\u0000'));if(!target)continue;
      const result=await payout.evaluateOrderPayoutEligibility(_db(),{target,financialContext:async()=>financialFromPaymentItem(it)});
      it.orderSubmissionId=result.orderSubmissionId;it.eligibilityFingerprint=result.fingerprint;
      // 결정 376 — 동시진행 묶음 줄은 「0원 구매 · 리뷰비만」을 쓰지 않는다(묶음 금액은 이 판정이 정한다 · 종전 no_price 그대로)
      if (it.zeroPricePurchase) { it.zeroPricePurchase = false; it.issues = [...new Set([...it.issues, 'no_price'])]; }
      it.issues=[...new Set([...it.issues,...result.reasons])];it.payable=it.issues.length===0;
      it.productPrice=result.productPrice;it.reviewFee=result.reviewFee;it.amount=result.productPrice+result.reviewFee;
    }
    /* ★★ 결정 349 ④ — 동시진행 작업표의 묶음 아닌 줄(수동제출로 들어간 보통 주문 등)은 보통 주문으로 지급하지 않는다.
         판정 실패도 막는다(fail-closed). 묶음 줄은 위 동시진행 지급 판정이 본다. */
    const plainRows=items.filter(it=>!nativeTargets.has([it.sheetId,it.tabName,Number(it.rowIndex)].join('\u0000')));
    const incomplete=await payout.dualBundleIncompleteRows(_db(),plainRows);
    for(const it of plainRows){
      const reason=incomplete.get([it.sheetId,it.tabName,Number(it.rowIndex)].join('\u0000'));if(!reason)continue;
      it.issues=[...new Set([...it.issues,reason])];it.payable=false;
    }
  }
  /* ★★ 결정 523 — 차단한 계좌로 나가는 줄은 보류. 양식·등록·직원 수정 중 **실제로 보낼 계좌**가 정해진 뒤에 본다(제출 뒤 계좌를 바꿔도 걸린다).
       판정은 accountBlock.holdMap 한 곳 · 읽기 실패는 던진다(fail-closed). 계좌 열람 전용 모드(accountsOnly)는 이체 대상이 아니라 보지 않는다. */
  if (!accountsOnly) {
    const acctBlock = require('./accountBlock.service');
    const held = await acctBlock.holdMap(_db(), items);
    if (held.size) for (const it of items) {
      const h = held.get(acctBlock.rowKey(it.sheetId, it.tabName, it.rowIndex));
      if (h) { it.accountBlock = h; it.issues = [...new Set([...it.issues, 'account_blocked'])]; it.payable = false; }
    }
  }
  flagPriceOutliers(items, workboardPopulation);

  /* ★★ 마감(🏁)된 작업은 입금 대상에서 뺀다 (사용자 확정 2026-09-30 — "이미 종결된 작업은 관리할 필요 없다")
       왜: 마감은 작업보드·홈에서만 빠지고 입금관리에는 그대로 남아, 작년 작업 286건 등 끝난 작업의 보류가
       진짜 챙길 건을 가렸다(보류 331건 중 대부분).
     ★ 마감 판정은 trackB.service 한 곳(이름 → gid 폴백) — 사본 금지.
     ★ **조용히 빼지 않는다** — 뺀 건수(`finishedExcluded`)를 싣고 화면이 한 줄로 말하며 펼쳐 볼 수 있다.
     ★ **모르면 빼지 않는다(fail-open)** — 마감 조회가 실패하면 전부 보여주고 `finishedUnavailable` 로 알린다.
     ★ 회차 만들기(createBatch)는 `includeFinished:true` 로 부른다 — 사람이 펼쳐서 고른 건은 담을 수 있어야 한다. */
  let shown = items, finishedExcluded = null, finishedUnavailable = false;
  /* ★ 업체 직접 입금 작업(결정 247)은 입금관리 목록에서 뺀다 — 우리가 챙길 건이 아니다(보류 목록에 섞으면 진짜 보류를 가린다).
       ★ 조용히 빼지 않는다 — 뺀 건수(`advertiserPaidExcluded`)를 싣고 화면이 한 줄로 말한다.
       ★ 업체 계좌 열람(advertiserPayoutAccounts)·회차 만들기는 `includeAdvertiserPaid:true` 로 부른다(사유를 말하기 위해). */
  let advertiserPaidExcluded = null;
  if (!opts.includeAdvertiserPaid) {
    const out = items.filter(it => (it.issues || []).includes('advertiser_pays'));
    if (out.length) {
      const outSet = new Set(out);
      shown = shown.filter(it => !outSet.has(it));
      advertiserPaidExcluded = { rows: out.length, works: new Set(out.map(it => it.sheetId + '||' + it.tabName)).size };
    }
  }
  if (!opts.includeFinished) {
    const tb = require('./trackB.service');   // 지연 require — trackB.service 도 이 모듈을 부른다(순환 방지)
    const fin = await tb.finishedTabsMap();
    if (fin.ok) {
      const out = shown.filter(it => tb.isTabFinishedIn(fin.map, it.sheetId, it.tabName, it.tabGid));
      if (out.length) {
        const outSet = new Set(out);
        shown = shown.filter(it => !outSet.has(it));
        finishedExcluded = {
          rows: out.length,
          works: new Set(out.map(it => it.sheetId + '||' + it.tabName)).size,
          payable: out.filter(it => it.payable).length,
        };
      }
    } else {
      finishedUnavailable = true;
    }
  }
  return { items: shown, summary: _summarize(shown), finishedExcluded, finishedUnavailable, advertiserPaidExcluded,
    splitWorks: _splitWorks(shown) };
}

/** 결정 292 — 제품비 업체 · 리뷰비 우리 작업별 진행(화면 한 줄 안내 재료). 목록에 있는 줄 기준(이미 우리 회차에 담긴 줄은 없다). */
function _splitWorks(items) {
  const by = new Map();
  for (const it of items || []) {
    if (!it.goodsByAdvertiser) continue;
    const k = it.sheetId + '||' + it.tabName;
    if (!by.has(k)) by.set(k, { sheetId: it.sheetId, tabName: it.tabName, tabLabel: it.tabLabel || it.tabName,
      bank: it.bank, reviewFee: (Number(it.reviewFee) || 0) - (Number(it.feeBonus) || 0), rows: 0, payable: 0, notPurchased: 0, noAdvertiser: false });   // 결정 512 — 작업 리뷰비 안내에는 한 줄의 빠른 포스팅 추가금을 섞지 않는다(원고료만)
    const w = by.get(k);
    w.rows++;
    if ((it.warnings || []).includes('split_no_advertiser')) w.noAdvertiser = true;
    if (it.payable) w.payable++;
    if ((it.issues || []).includes('not_purchased')) w.notPurchased++;
  }
  return [...by.values()];
}

/**
 * 같은 작업에서 압도적으로 많이 쓰이는 금액과 크게 다른 단독값만 경고한다.
 * 옵션별 정상 금액을 자동으로 막지 않도록 경고 전용이며, 4건 이상/주금액 70% 이상/
 * 단독 1건/차이 5천원 이상/1.5배 이상을 모두 만족할 때만 표시한다. *
 * ★ 결정 289 ④(사용자 확정 2026-10-26 「가」): 리뷰어가 고른 구매수량 단계의 금액(`qtyTierAmount`)과 같은 금액은
 *   경고하지 않는다 — 1개 10,000원 사이에서 3개 30,000원을 정상 구매한 사람이 "금액 확인"으로 걸리지 않게.
 *   경고를 **줄이는 쪽만** 바꾼다(단계 금액과 다르다고 새로 경고하지 않는다).
 */
function flagPriceOutliers(items, referenceItems = items) {
  const groups = new Map();
  for (const item of (referenceItems || [])) {
    const key = String(item.sheetId || '') + '||' + String(item.tabName || '');
    if (!groups.has(key)) groups.set(key, []);
    if (Number(item.productPrice) > 0) groups.get(key).push(item);
  }
  const stats = new Map();
  for (const [key, group] of groups) {
    if (group.length < 4) continue;
    const counts = new Map();
    for (const item of group) counts.set(Number(item.productPrice), (counts.get(Number(item.productPrice)) || 0) + 1);
    const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    if (!ranked.length || (ranked[1] && ranked[0][1] === ranked[1][1])) continue;
    const [dominantAmount, dominantCount] = ranked[0];
    if (dominantCount < 3 || dominantCount / group.length < 0.7) continue;
    stats.set(key, { counts, dominantAmount, dominantCount, workCount: group.length });
  }
  for (const item of (items || [])) {
    const key = String(item.sheetId || '') + '||' + String(item.tabName || '');
    const stat = stats.get(key); if (!stat) continue;
    const candidate = Number(item.productPrice);
    if (candidate === stat.dominantAmount || stat.counts.get(candidate) !== 1) continue;
    if (item.qtyTierAmount && candidate === Number(item.qtyTierAmount)) continue;   // 고른 개수의 금액 = 정상(결정 289 ④)
    const difference = Math.abs(candidate - stat.dominantAmount);
    const ratio = Math.max(candidate, stat.dominantAmount) / Math.min(candidate, stat.dominantAmount);
    if (difference < 5000 || ratio < 1.5) continue;
    item.priceOutlier = { dominantAmount: stat.dominantAmount, dominantCount: stat.dominantCount,
      workCount: stat.workCount, difference, ratio };
    if (!Array.isArray(item.warnings)) item.warnings = [];
    if (!item.warnings.includes('price_outlier')) item.warnings.push('price_outlier');
  }
  return items;
}

function _summarize(items) {
  const s = {
    total: items.length, totalAmount: 0,
    kbank: 0, kbankAmount: 0, hana: 0, hanaAmount: 0,
    noBank: 0, noAccount: 0, blocked: 0, noMemo: 0, priceOutliers: 0,
  };
  for (const it of items) {
    if ((it.warnings || []).includes('price_outlier')) s.priceOutliers++;
    if (it.payable) {
      s.totalAmount += it.amount;
      if ((it.warnings || []).includes('no_memo')) s.noMemo++;
      if (it.bank === 'kbank') { s.kbank++; s.kbankAmount += it.amount; }
      else if (it.bank === 'hana') { s.hana++; s.hanaAmount += it.amount; }
    } else {
      s.blocked++;
      if (it.issues.includes('no_bank')) s.noBank++;
      if (it.issues.some(k => ['no_reviewer', 'bank_unknown', 'no_account', 'no_holder'].includes(k))) s.noAccount++;
    }
  }
  return s;
}

/** 탭별 연결 공고(이체설정·리뷰비·구간) + 작업오더 물건비 수취방식 */
async function _loadCampaigns(sheetIds, tabNames) {
  const map = {};
  if (!sheetIds.length) return map;
  const { rows } = await _db().query(
    `SELECT DISTINCT ON (c.linked_sheet_id, c.linked_tab_name)
            c.id, c.title, c.linked_sheet_id AS "sheetId", c.linked_tab_name AS "tabName",
            c.review_fee AS "reviewFee",
            c.delivery_review_fee_mix AS "deliveryReviewFeeMix",
            c.transfer_bank AS "transferBank", c.transfer_memo AS "transferMemo",
            to_char(c.start_date,'YYYY-MM-DD') AS "campStartDate",
            c.work_kind AS "workKind",
            wo.goods_cost_type AS "goodsCostType",
            wo.id AS "workOrderId", wo.pay_amount AS "workOrderPayAmount", wo.product_options_json AS "workOrderOptionsJson"
       FROM recruit_campaigns c
       LEFT JOIN LATERAL (
            SELECT w.goods_cost_type, w.id, w.pay_amount, w.product_options_json FROM work_orders w
             WHERE w.deleted_at IS NULL
               AND w.linked_tab_sheet_id = c.linked_sheet_id
               AND w.linked_tab_name = c.linked_tab_name
             ORDER BY w.created_at DESC LIMIT 1) wo ON TRUE
      WHERE c.linked_sheet_id = ANY($1) AND c.linked_tab_name = ANY($2)
      ORDER BY c.linked_sheet_id, c.linked_tab_name, c.created_at DESC`,
    [sheetIds, tabNames]
  );
  for (const c of rows) {
    map[c.sheetId + '||' + c.tabName] = {
      /* 0 을 NULL 로 접지 말 것 — "0원으로 정한 무상 작업"과 "값이 없는 공고"는 다르다.
         종전 COALESCE(...,0) + || 0 이 둘을 같은 값으로 만들어, 무상 작업 전건이
         no_review_fee 경고를 달았다(실측 2026-08-19 위프 800건 24/24). */
      id: c.id, title: c.title || '', reviewFee: (c.reviewFee == null ? null : Number(c.reviewFee)),
      deliveryReviewFeeMix: c.deliveryReviewFeeMix || [],
      transferBank: c.transferBank || null, transferMemo: c.transferMemo || '',
      campStartDate: c.campStartDate || null, goodsCostType: c.goodsCostType || '',
      workKind: c.workKind || '',   // 결정 321 4단계 — Q&A 판정 재료(공고 > 탭 · resolveWorkKind)
      workOrder: _workOrderPayOf(c),   // 결정 376 — 연결 리뷰오더 결제금액(없으면 null)
      schedules: [],
    };
  }
  // 기간별 리뷰비 구간(082) — 실패해도 기존 review_fee 로 계산된다(fail-soft)
  try {
    const ids = rows.map(r => r.id).filter(Boolean);
    if (ids.length) {
      const { rows: fs } = await _db().query(
        `SELECT campaign_id AS "campaignId", to_char(effective_from,'YYYY-MM-DD') AS "effectiveFrom",
                review_fee AS "reviewFee"
           FROM campaign_fee_schedules WHERE campaign_id = ANY($1) ORDER BY campaign_id, effective_from`,
        [ids]);
      const by = new Map();
      for (const f of fs) {
        if (!by.has(f.campaignId)) by.set(f.campaignId, []);
        by.get(f.campaignId).push({ effectiveFrom: f.effectiveFrom, reviewFee: f.reviewFee });
      }
      for (const k of Object.keys(map)) map[k].schedules = by.get(map[k].id) || [];
    }
  } catch (e) {
    logger.warn('[payment] 리뷰비 구간 조회 실패(기존 값 사용): ' + e.message);
    // 입금 대상 계산은 종전대로 공고 값으로 계속한다(fail-soft). 다만 **실패했다는 사실**은 피드가 볼 수 있게 남긴다(열거되지 않는 표식 — 키 목록·순회 불변).
    Object.defineProperty(map, 'schedulesFailed', { value: true, enumerable: false });
  }
  return map;
}

/** 결정 376 — LATERAL 로 읽은 연결 리뷰오더(가장 최근 1건)의 결제금액 재료. 리뷰오더가 없으면 null. */
function _workOrderPayOf(r) {
  if (!r || !r.workOrderId) return null;
  return { payAmount: r.workOrderPayAmount == null ? null : Number(r.workOrderPayAmount), optionsJson: r.workOrderOptionsJson == null ? null : r.workOrderOptionsJson };
}

/**
 * ★★ 결정 376 「0원 구매 · 리뷰비만」 판정 — **단일 출처**(사용자 확정 2026-11-16 "결제금액 0원 작업은 리뷰비만 입금관리에 올라오게").
 *
 * 일반(우리 은행) 작업인데 리뷰어가 0원에 구매한 줄은 돌려줄 제품값이 없다 → 리뷰비만 보낸다.
 * **전부 참일 때만** 참(하나라도 모르면 거짓 = 종전처럼 no_price 보류 · fail-closed):
 *   ① 입금 방식 = 우리(ours) — 제품비 업체(split)·업체입금은 자기 규칙(292·247) 그대로
 *   ② Q&A 아님 — Q&A 는 is_qna(321) 쪽 하나
 *   ③ 계산된 제품비 0
 *   ④ 작업표 결제금액 칸(정확일치 헤더 · 작업보드 표시값)이 **명시적 0**(빈칸·숫자 아님·음수는 거짓 — rowAmountIsExplicitZero)
 *   ⑤ 아는 주문 금액(좌표 주문·작업표 줄에 연결된 주문)이 전부 명시적 0 — 하나라도 > 0·모름이면 거짓 · 조회 실패(null)도 거짓
 *   ⑥ 연결 리뷰오더가 있고 결제금액(합계 pay_amount)이 0 이며 상품 구성(1건당 금액)에도 0 보다 큰 금액이 없다
 *   ⑦ 리뷰비 > 0(보낼 돈이 없으면 보류 — zero_amount)
 * ★ 이 판정은 **보류를 푸는 쪽**이다 — 조건을 느슨하게 만들지 말 것(실수로 0 을 적은 일반 작업이 리뷰비만 받고 끝난다).
 */
function zeroPricePurchaseOf({ payoutMode, isQna, productPrice, workboardAmountZero, orderPrices, workOrder, fee } = {}) {
  if (payoutMode !== 'ours' || isQna === true) return false;
  if (Number(productPrice) !== 0 || productPrice == null) return false;
  if (workboardAmountZero !== true) return false;
  if (!Array.isArray(orderPrices) || !orderPrices.every(p => isExplicitZeroAmountText(p))) return false;
  if (!workOrder || workOrder.payAmount == null || !Number.isFinite(Number(workOrder.payAmount)) || Number(workOrder.payAmount) !== 0) return false;
  // 상품 구성이 있으면 그 안의 1건당 금액도 0 이어야 한다(깨진 표 = 모름 = 거짓). 구성 칸이 비어 있으면 합계 0 만으로 본다.
  const oj = workOrder.optionsJson;
  if (oj != null && String(typeof oj === 'string' ? oj : JSON.stringify(oj)).trim() !== '') {
    if (typeof oj === 'string') { try { JSON.parse(oj); } catch (_) { return false; } }
    if (payAmountsFromWorkOrder(oj).distinct.length) return false;
  }
  const f = Number(fee);
  return fee != null && Number.isFinite(f) && f > 0;
}

/**
 * ★★ 결정 411 — 네이버예약리뷰(work_kind 'booking') 입금 판정 **단일 출처**(사용자 확정 2026-11-25
 *    「환급형 = 결제금액 + 리뷰비 · 무료체험형 = 리뷰비만 · 입금관리 담당자 목록에 정상으로」).
 *
 * 금액 식은 종전 그대로(`제품비 + 리뷰비`) — 여기서는 **제품비 자리에 무엇을 넣을지와 막을지만** 정한다.
 *   - 환급형(refund): 제품비 = 그 줄의 결제금액(리뷰어가 예약내역 때 적은 값 · 작업보드 표시값 → 주문 원장 · 종전 계산 그대로).
 *       ★ 오더의 1건 결제금액(`base.pay` — 예약내역 창구가 묻는 근거와 같은 `placeInfoForTab(s)`)보다 크면 `booking_pay_over`,
 *         비었으면 `booking_pay_missing` 으로 **담당자 확인**(보류). 상한으로 깎아 보내거나 0·상한으로 채워 보내지 않는다(추측 금지).
 *   - 무료체험형(free): 제품비 = 0(결제금액 칸·주문 금액은 보지 않는다 — 업체가 현장에서 무료 처리) → 리뷰비만.
 *       회차 항목에는 「0원 구매」 표시(zero_price_purchase)로 박제해 「리뷰비만 보낸 건」(split) 판정에서 뺀다(createBatch).
 *   - 공통: 예약내역(그 줄 「예약번호」 칸 · 작업보드 표시값)이 없으면 `booking_no_reservation`.
 *       리뷰 제출·계좌·제외·회차 잠금 등 나머지 조건은 종전 그대로(대상 SQL `ri.is_submitted` 등).
 *   - 예약 설정을 모름(자리표·오더 계약을 못 읽음 · 조회 실패 · 돈 방식 모름 · 환급형인데 1건 금액 0) = `booking_place_unknown`(fail-closed).
 *   - 이체은행이 「제품비 업체 · 리뷰비 …」(split)면 `booking_payout_mode` — 예약리뷰는 우리 은행에서 보낸다(결정 292 의
 *       「제품비 업체」 규칙과 섞지 않는다 · 작업 조건 › 이체은행을 바꾸면 풀린다). 업체입금(advertiser)은 종전처럼 목록에서 빠진다.
 * @returns {null | { payMode, cap, productPrice, free, issues: string[] }}  예약리뷰가 아니면 null(종전 규칙).
 */
function bookingPayoutOf({ isBooking, place, payoutMode, productPrice, reservationNo } = {}) {
  if (!isBooking) return null;
  const issues = [];
  if (payoutMode === 'split') issues.push('booking_payout_mode');
  if (!String(reservationNo == null ? '' : reservationNo).trim()) issues.push('booking_no_reservation');
  const price = Number(productPrice) > 0 ? Number(productPrice) : 0;
  const mode = place && place.payMode;
  if (mode === 'free') return { payMode: 'free', cap: 0, productPrice: 0, free: true, issues };
  const cap = place && Number.isInteger(Number(place.pay)) ? Number(place.pay) : 0;
  if (mode !== 'refund' || !(cap > 0)) {
    issues.push('booking_place_unknown');
    return { payMode: mode === 'refund' ? 'refund' : null, cap: cap > 0 ? cap : null, productPrice: price, free: false, issues };
  }
  if (!price) issues.push('booking_pay_missing');
  else if (price > cap) issues.push('booking_pay_over');
  return { payMode: 'refund', cap, productPrice: price, free: false, issues };
}

/**
 * ★★ 결정 437 — 영수증리뷰(work_kind 'receipt') 입금 판정 **단일 출처**(사용자 확정 「영수증리뷰 = 리뷰비만 입금 · 결제금액 없음 ·
 *    영수증에 찍힌 금액은 어디서도 확인하지 않는다」 · 2026-11-30 Q2 ① 영수증 자리가 아닌 줄 = 담당자 확인).
 *
 * 금액 식은 종전 그대로(`제품비 + 리뷰비`)인데 영수증리뷰의 제품비 자리는 **언제나 0** — 이 함수는 **금액 인자를 아예 받지 않는다**
 * (결제금액 칸·주문 금액·영수증 금액을 읽을 길이 없다 · 과지급 0). 여기서는 **막을지**만 정한다.
 *   - 이체은행이 「제품비 업체 · 리뷰비 …」(split)면 `receipt_payout_mode` — 영수증리뷰는 우리 은행에서 리뷰비를 보낸다
 *       (결정 292 「제품비 업체」 규칙과 섞지 않는다 · 작업 조건 › 이체은행을 바꾸면 풀린다). 업체입금은 종전처럼 목록에서 빠진다.
 *   - 영수증 안내(오더 계약의 매장·영수증)를 모름(계약 못 읽음 · 묶음 없음 · 조회 실패) = `receipt_place_unknown`(fail-closed).
 *   - 그 줄이 영수증 자리(receipt_pool.seq = 작업표 줄 번호)가 아님(직원이 손으로 넣은 줄 등) = `receipt_no_seat`(담당자 확인).
 *   - 리뷰 제출(대상 SQL `ri.is_submitted`)·계좌·종결·회차 잠금·업체입금 제외·현금영수증 게이트 등 나머지는 종전 그대로.
 *   - 회차 항목에는 「0원 구매」 표시(zero_price_purchase)로 박제해 「리뷰비만 보낸 건」(split) 판정에서 뺀다(createBatch).
 * @param {{ isReceipt:boolean, seat:{place:object|null, seatSeqs:Set<number>}|null, rowIndex:number|string, payoutMode:string }} arg
 * @returns {null | { productPrice:0, free:true, issues:string[] }}  영수증리뷰가 아니면 null(종전 규칙).
 */
function receiptPayoutOf({ isReceipt, seat, rowIndex, payoutMode } = {}) {
  if (!isReceipt) return null;
  const issues = [];
  if (payoutMode === 'split') issues.push('receipt_payout_mode');
  if (!seat || !seat.place) issues.push('receipt_place_unknown');
  else if (!(seat.seatSeqs instanceof Set) || !seat.seatSeqs.has(Number(rowIndex))) issues.push('receipt_no_seat');
  return { productPrice: 0, free: true, issues };
}

/**
 * ★★ 결정 512 → 521 — 블로그체험단 「빠른 포스팅 추가금」 판정 **단일 출처**(사용자 확정 2026-12-21 「상품값 + 원고료 + 추가금을 한 줄 한 번에」 · 2026-12-22 「받았어요」 단계 제거).
 *
 * 금액 식은 종전 그대로(`제품비 + 리뷰비`) — 여기서는 **리뷰비 자리에 더할 추가금(bonus)과 막을 사유**만 정한다(호출부가 `fee = 원고료 + bonus`).
 *   · 입력은 **저장된 값만**: 주문에 박제된 구간표(신청 때 박제 → 구매양식 확정 때 이관) · 구매 날짜(승인 때 정한 날 · 없으면 구매양식 제출일 KST) · 포스팅 시각
 *     (블로거 본인 = 완료 트랜잭션의 서버 시각 · 직원 대행 = 블로그 게시물의 실제 등록 일시). NOW() 를 쓰지 않는다
 *     (목록을 계산한 시점과 회차를 만드는 시점의 값이 같다 · 구간표를 나중에 고쳐도 지난 신청은 옛 표).
 *   · 날 세기 = KST 날짜 차이(포스팅일 − 구매 날짜) ≤ withinDays · 여러 구간이면 가장 큰 금액 · 구간 밖 0 (`utils/blogFastBonus.evaluateBonus`).
 *   · 구간표 없음(NULL·[]) = 추가금 0 · 사유 없음 · 입력의 날짜를 읽지도 않는다 → **금액이 종전과 1원도 다르지 않다**.
 *   · 구간표가 있는데(또는 못 읽는데) 날짜를 모르면 **0 으로 접지 않고 보류**한다: blog_purchase_missing · blog_posted_missing · blog_dates_inverted · blog_bonus_unknown.
 *     (먼저 내보내면 그 줄은 회차에 박제돼 나중에 추가금을 줄 길이 없다.)
 *   · 조회 실패(loadFailed)·주문 둘 이상(ambiguous)·못 읽는 구간표 = blog_bonus_unknown(fail-closed).
 *   · ★ 결정 521: 직원 대행도 같은 계산이다(포스팅 시각이 실제 등록 일시일 뿐) — 「대행이면 0원·보류 없음」 예외는 없어졌다.
 * @param {{isBlog:boolean, loadFailed?:boolean, input?:{snap:any, purchaseYmd:string|null, postedAt:Date|null, ambiguous?:boolean}}} arg
 *   input 이 없으면(주문 연결 없음 — 직접 추가한 블로거 등) 구간표를 알 길이 없으므로 추가금 없음.
 * @returns {null | { bonus:number, tierDays:number|null, issues:string[] }}  블로그가 아니면 null(종전 규칙).
 */
function _blogFastBonusOf({ isBlog, loadFailed, input } = {}) {
  if (!isBlog) return null;
  if (loadFailed === true) return { bonus: 0, tierDays: null, issues: ['blog_bonus_unknown'] };
  if (!input) return { bonus: 0, tierDays: null, issues: [] };
  if (input.ambiguous === true) return { bonus: 0, tierDays: null, issues: ['blog_bonus_unknown'] };
  const bf = require('../utils/blogFastBonus');
  const stored = bf.readStoredTiers(input.snap);
  if (stored.state === 'none') return { bonus: 0, tierDays: null, issues: [] };
  if (stored.state === 'invalid') return { bonus: 0, tierDays: null, issues: ['blog_bonus_unknown'] };
  const r = bf.evaluateBonus({ tiers: stored.tiers, purchaseYmd: input.purchaseYmd, postedAt: input.postedAt });
  return { bonus: r.bonus, tierDays: r.tierDays, issues: r.issues };
}

/**
 * ★★ 결정 522 — 블로그 입금 판정 **단일 출처**(결정 512 · 521 에 「포스팅 점검 확인 전 보류」 사유 하나를 더했다).
 *   · 위 `_blogFastBonusOf` = 추가금·날짜 판정(512 · 521 그대로 · 한 글자도 바꾸지 않았다)
 *   · `checkHeld` = 포스팅 자동 점검이 미달·확인 필요이거나 직원이 수정 요청한 줄이고 아직 [확인 완료] 전(판정 = blogPostCheck.isHold 한 곳) → `blog_post_check_hold`
 *   · `checkLoadFailed` = 점검 기록을 읽지 못함 → 같은 사유로 보류(fail-closed — 모르면 먼저 내보내지 않는다)
 *   · 점검 줄이 없는 줄(가이드가 없는 공고) = 사유 없음 = 종전 그대로. 구간표·주문 연결 유무와 상관없이 점검 보류는 따로 붙는다.
 */
function blogPayoutOf({ isBlog, loadFailed, input, checkHeld, checkLoadFailed } = {}) {
  const base = _blogFastBonusOf({ isBlog, loadFailed, input });
  if (!base) return null;
  if ((checkHeld === true || checkLoadFailed === true) && !base.issues.includes('blog_post_check_hold')) {
    return { ...base, issues: [...base.issues, 'blog_post_check_hold'] };
  }
  return base;
}

/**
 * 결정 376 재료 — 작업표 줄(활성 참여행)에 연결된 주문의 금액. Map(시트||탭||줄 → [price 원문…]).
 * ★ 막는 쪽으로만 쓴다(0원 구매 판정 ⑤). 연결 주문의 줄 번호 일치까지는 요구하지 않는다(넓게 보고 하나라도 > 0 이면 보류).
 * ★ 조회 실패 = null → 판정이 전 건 거짓(fail-closed — 금액을 모르면 리뷰비만 보내지 않는다).
 */
async function _loadLinkedOrderPrices(rows) {
  const out = new Map();
  if (!rows || !rows.length) return out;
  try {
    const { rows: found } = await _db().query(
      `/* zero_price_linked_orders */
       SELECT t.sheet_id AS "sheetId", t.tab_name AS "tabName", t.row_index AS "rowIndex", os.price AS "price"
         FROM unnest($1::text[], $2::text[], $3::int[]) AS t(sheet_id, tab_name, row_index)
         JOIN campaign_participants cp
           ON cp.sheet_id = t.sheet_id AND cp.tab_name = t.tab_name AND cp.seq = t.row_index
          AND cp.deleted_at IS NULL AND cp.active = TRUE
         JOIN order_submissions os ON os.id = cp.order_submission_id AND os.deleted_at IS NULL`,
      [rows.map(r => r.sheetId), rows.map(r => r.tabName), rows.map(r => Number(r.rowIndex))]);
    for (const f of found) {
      const k = f.sheetId + '||' + f.tabName + '||' + f.rowIndex;
      if (!out.has(k)) out.set(k, []);
      out.get(k).push(f.price == null ? null : String(f.price));
    }
    return out;
  } catch (e) {
    logger.warn('[payment] 연결 주문 금액 조회 실패(0원 구매 판정 보류): ' + e.message);
    return null;
  }
}

/** 행별 실제 결제금액(상품비) + 리뷰비 스냅샷 근거 — 주문 원장 */
async function _loadOrderPrices(sheetIds, tabNames) {
  const map = {};
  if (!sheetIds.length) return map;
  const { rows } = await _db().query(
    // ★ order_submissions 의 제출 시각 컬럼은 **submitted_at** 이다(created_at 이 아니다 — 001:179).
    //   틀리면 42703 으로 이 쿼리가 통째로 죽어 입금대상 화면이 서버오류가 된다.
    `SELECT sheet_id AS "sheetId", tab_name AS "tabName", sheet_row AS "sheetRow",
            price, review_fee_snapshot AS "feeSnapshot",
            delivery_review_fee_mix_snapshot AS "deliveryReviewFeeMixSnapshot", submitted_at AS "orderedAt",

            -- ★ 그 건의 구매양식으로 **리뷰어가 직접 적어 낸 계좌**(035). 등록 계좌를 못 찾을 때의
            --   마지막 근거다 — 이걸 안 보면 시트에 계좌가 멀쩡히 있는 건도 영구 보류된다.
            bank AS "bank", account AS "account", depositor AS "depositor",
            -- ★ 결정 289 ④: 리뷰어가 고른 구매수량 단계의 1인 결제금액(공고 참여 때 스냅샷) — 단독 금액 경고에서 뺀다
            qty_tier_amount AS "qtyTierAmount"
       FROM order_submissions
      WHERE deleted_at IS NULL AND sheet_row IS NOT NULL
        AND sheet_id = ANY($1) AND tab_name = ANY($2)`,
    [sheetIds, tabNames]
  );
  for (const o of rows) {
    map[o.sheetId + '||' + o.tabName + '||' + o.sheetRow] = {
      price: o.price, feeSnapshot: o.feeSnapshot, deliveryReviewFeeMixSnapshot: o.deliveryReviewFeeMixSnapshot,
      orderDate: toKstDate(o.orderedAt), orderedAt: o.orderedAt || null,
      bank: o.bank || '', account: o.account || '', depositor: o.depositor || '',
      qtyTierAmount: o.qtyTierAmount == null ? null : Number(o.qtyTierAmount),
    };
  }
  return map;
}

/**
 * 좌표로 못 찾은 행의 구매양식 계좌 — **작업표 줄의 주문 연결**(campaign_participants.order_submission_id)로 찾는다.
 *
 * ★★ 왜(실사고 2026-09-30 풍성에프엔비 간장 272 최하영): 모집공고를 거친 주문은 원장 좌표가
 *    `campaign:<공고ID>` 라 `_loadOrderPrices`(작업표 시트ID로 조회)에 **절대 안 걸린다**(그 탭 463건 중 424건).
 *    그래서 157 "구매양식 계좌가 이긴다" 가 이 주문들에는 적용되지 않았고, 번호가 두 리뷰어에게 겹쳐
 *    등록 계좌도 못 정한 건은 양식에 계좌가 멀쩡히 있는데 **"리뷰어 정보 없음"으로 매 회차 보류**됐다.
 * ★ 짝짓기 키 = 주문 id(좌표·이름 불변). 단 **주문의 줄 번호 = 그 작업표 줄 번호**일 때만 인정한다 —
 *    오염된 링크(남의 주문을 가리키는 줄)로 남의 계좌를 끌어오지 않는다(fail-closed).
 * ★ 계좌 3칸만 돌려준다 — 금액·스냅샷은 여기서 싣지 않는다(이 경로로 금액이 바뀌면 안 된다).
 * ★ 조회 실패는 빈 결과(종전 동작 그대로 — 입금대상 목록이 죽으면 안 된다).
 */
async function _loadLinkedFormAccounts(rows) {
  const out = {};
  if (!rows || !rows.length) return out;
  try {
    const { rows: found } = await _db().query(
      `SELECT t.sheet_id AS "sheetId", t.tab_name AS "tabName", t.row_index AS "rowIndex",
              os.bank AS "bank", os.account AS "account", os.depositor AS "depositor",
              os.submitted_at AS "orderedAt"
         FROM unnest($1::text[], $2::text[], $3::int[]) AS t(sheet_id, tab_name, row_index)
         JOIN campaign_participants cp
           ON cp.sheet_id = t.sheet_id AND cp.tab_name = t.tab_name AND cp.seq = t.row_index
          AND cp.deleted_at IS NULL AND cp.active = TRUE
         JOIN order_submissions os
           ON os.id = cp.order_submission_id AND os.deleted_at IS NULL
          AND os.sheet_row = cp.seq`,
      [rows.map(r => r.sheetId), rows.map(r => r.tabName), rows.map(r => r.rowIndex)]);
    for (const o of found) {
      const k = o.sheetId + '||' + o.tabName + '||' + o.rowIndex;
      if (out[k]) { out[k] = null; continue; }   // 한 줄에 둘 이상 = 모호 → 쓰지 않는다
      out[k] = { bank: o.bank || '', account: o.account || '', depositor: o.depositor || '',
                 orderedAt: o.orderedAt || null };
    }
  } catch (e) {
    try { require('../utils/logger').logger.warn(`[payment] 연결 주문 계좌 조회 실패(무시): ${e.message}`); } catch (_) {}
  }
  return out;
}

/**
 * 좌표로 못 찾은 행의 **고른 구매수량 단계 1인 금액**(결정 289 ④ 보완 · 2026-10-26 로컬 전과정 실테스트에서 발견).
 * ★ 왜: 단계 주문은 공고 참여로만 생기고 공고 경유 주문의 원장 좌표는 `campaign:<공고ID>` 라
 *   `_loadOrderPrices` 에 안 걸린다(운영 최근 7일 공고 경유 956건 전부) → 「고른 개수 금액이면 단독 금액 경고 제외」가
 *   한 건도 동작하지 않고 2개 19,000원 정상 구매에 '금액 확인'이 붙었다.
 * ★ 짝짓기는 `_loadLinkedFormAccounts` 와 같은 하드 링크(주문 id + 주문 줄 번호 = 작업표 줄 번호 · 둘 이상 = 모호 → 안 씀).
 * ★ 경고를 **줄이는** 재료로만 쓴다 — 이 값으로 이체금액·계좌가 바뀌지 않는다.
 * ★ 조회 실패 = 빈 결과(종전 동작 = 경고가 그대로 남는 쪽).
 */
async function _loadLinkedQtyTierAmounts(rows) {
  const out = {};
  if (!rows || !rows.length) return out;
  try {
    const { rows: found } = await _db().query(
      `SELECT t.sheet_id AS "sheetId", t.tab_name AS "tabName", t.row_index AS "rowIndex",
              os.qty_tier_amount AS "qtyTierAmount"
         FROM unnest($1::text[], $2::text[], $3::int[]) AS t(sheet_id, tab_name, row_index)
         JOIN campaign_participants cp
           ON cp.sheet_id = t.sheet_id AND cp.tab_name = t.tab_name AND cp.seq = t.row_index
          AND cp.deleted_at IS NULL AND cp.active = TRUE
         JOIN order_submissions os
           ON os.id = cp.order_submission_id AND os.deleted_at IS NULL
          AND os.sheet_row = cp.seq
        WHERE os.qty_tier_amount IS NOT NULL`,
      [rows.map(r => r.sheetId), rows.map(r => r.tabName), rows.map(r => r.rowIndex)]);
    const seen = new Set();
    for (const o of found) {
      const k = o.sheetId + '||' + o.tabName + '||' + o.rowIndex;
      if (seen.has(k)) { out[k] = null; continue; }   // 한 줄에 둘 이상 = 모호 → 쓰지 않는다
      seen.add(k);
      const v = Number(o.qtyTierAmount);
      out[k] = Number.isFinite(v) && v > 0 ? v : null;
    }
  } catch (e) {
    try { require('../utils/logger').logger.warn(`[payment] 연결 주문 구매수량 금액 조회 실패(무시): ${e.message}`); } catch (_) {}
  }
  return out;
}

/**
 * 이 줄에서 **이미 이체 실패한 계좌** → 실패 횟수 (결정 231).
 * ★ 취소된 회차는 세지 않는다. 계좌는 숫자만으로 비교(normalizeAccount).
 * ★ 조회 실패 = 빈 결과(종전 동작 그대로 — 입금대상 목록이 죽으면 안 된다).
 */
async function _loadFailedAccounts(rows) {
  const out = {};
  if (!rows || !rows.length) return out;
  try {
    const { rows: found } = await _db().query(
      `SELECT pi.sheet_id AS "sheetId", pi.tab_name AS "tabName", pi.row_index AS "rowIndex",
              pi.bank_account AS "account", count(*)::int AS "n"
         FROM unnest($1::text[], $2::text[], $3::int[]) AS t(sheet_id, tab_name, row_index)
         JOIN payment_batch_items pi
           ON pi.sheet_id = t.sheet_id AND pi.tab_name = t.tab_name AND pi.row_index = t.row_index
         JOIN payment_batches pb ON pb.id = pi.batch_id
        WHERE pi.status = 'failed' AND pb.status <> 'cancelled'
        GROUP BY 1, 2, 3, 4`,
      [rows.map(r => r.sheetId), rows.map(r => r.tabName), rows.map(r => r.rowIndex)]);
    for (const f of found) {
      const a = normalizeAccount(f.account || '');
      if (!a) continue;
      const k = f.sheetId + '||' + f.tabName + '||' + f.rowIndex;
      const m = out[k] || (out[k] = new Map());
      m.set(a, (m.get(a) || 0) + Number(f.n || 0));
    }
  } catch (e) {
    try { require('../utils/logger').logger.warn(`[payment] 실패 계좌 조회 실패(무시): ${e.message}`); } catch (_) {}
  }
  return out;
}

/**
 * 등록 계좌가 마지막으로 바뀐 시각 — `reviewer_account_change_audit`(DB 트리거가 본계좌·타계정 변경을 모두 남긴다).
 * 키 = `<reviewerId>|<sub_phone8 또는 ''>`. ★ 조회 실패 = 빈 결과(예외 조건이 안 켜질 뿐 = 종전 동작).
 */
async function _loadAccountChangeTimes(reviewerIds) {
  const out = {};
  // uuid 만 — 인덱스를 타도록 `reviewer_id = ANY(uuid[])` 로 묻는다(문자열 비교는 인덱스를 못 탄다)
  const ids = [...new Set((reviewerIds || []).map(String))]
    .filter(v => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v));
  if (!ids.length) return out;
  try {
    const { rows } = await _db().query(
      `SELECT reviewer_id::text AS "reviewerId", COALESCE(sub_phone8, '') AS "sub", max(changed_at) AS "at"
         FROM reviewer_account_change_audit
        WHERE reviewer_id = ANY($1::uuid[])
        GROUP BY 1, 2`, [ids]);
    for (const x of rows) out[x.reviewerId + '|' + x.sub] = x.at;
  } catch (e) {
    try { require('../utils/logger').logger.warn(`[payment] 계좌 변경 기록 조회 실패(무시): ${e.message}`); } catch (_) {}
  }
  return out;
}
/** 그 등록 계좌 자체의 마지막 변경 시각 — 타계정은 **그 명의 항목**만(소유자 본계좌 변경을 끌어오지 않는다) */
function _acctChangedAt(changeMap, reg, rowPhone8) {
  if (!reg || !reg.reviewerId) return null;
  const sub = reg.isSub ? String(reg.subPhone8 || rowPhone8 || '') : '';
  return changeMap[String(reg.reviewerId) + '|' + sub] || null;
}
/** 은행 비교 키 — 은행 코드(resolveBank), 모르는 표기는 공백 뺀 원문 */
function _bankKeyOf(name) { const b = resolveBank(name); return b ? b.code : String(name || '').replace(/\s+/g, ''); }

/**
 * 직원이 작업보드에서 고친 계좌 칸(결정 233) → 줄별 `{ bank?:{value,at}, account?:{value,at}, holder?:{value,at} }`.
 * ★ 앵커·모호 판단은 작업보드 오버레이(paymentWorkboardAmount)와 같은 규칙 — 그 줄의 살아있는 참여행 하나를 고르고
 *   주문 → 수동 → 신원 순으로 앵커를 정한다. 같은 주문·신원이 여러 줄이면 **쓰지 않는다**(남의 줄 값 오염 방지).
 * ★ 칸은 표준 이름(은행·은행명·계좌번호·계좌·예금주)만. 빈 값은 "수정 없음". 한 역할에 칸 둘이면 그 줄은 안 쓴다.
 * ★ 조회 실패 = 빈 결과(종전 동작 그대로 — 입금대상 목록이 죽으면 안 된다).
 */
async function _loadWorkboardAccountEdits(rows) {
  const out = {};
  if (!rows || !rows.length) return out;
  try {
    const { rows: found } = await _db().query(
      `WITH t AS (
         SELECT * FROM unnest($1::text[], $2::text[], $3::int[]) AS t(sheet_id, tab_name, row_index)
       ), sel AS (
         SELECT t.sheet_id, t.tab_name, t.row_index, cp.id, cp.order_submission_id, cp.source, cp.identity_key
           FROM t JOIN LATERAL (
             SELECT cp.id, cp.order_submission_id, cp.source, cp.identity_key
               FROM campaign_participants cp
              WHERE cp.sheet_id = t.sheet_id AND cp.tab_name = t.tab_name AND cp.seq = t.row_index
                AND cp.deleted_at IS NULL AND cp.active = TRUE
              ORDER BY cp.updated_at DESC, cp.id DESC LIMIT 1) cp ON TRUE
       ), anc AS (
         SELECT sel.*,
                CASE WHEN order_submission_id IS NOT NULL THEN 'order'
                     WHEN source = 'manual' THEN 'manual'
                     WHEN NULLIF(identity_key, '') IS NOT NULL THEN 'identity' ELSE 'manual' END AS atype,
                CASE WHEN order_submission_id IS NOT NULL THEN order_submission_id::text
                     WHEN source = 'manual' THEN id::text
                     WHEN NULLIF(identity_key, '') IS NOT NULL THEN identity_key ELSE id::text END AS aval,
                CASE WHEN order_submission_id IS NOT NULL THEN
                       (SELECT count(*) FROM campaign_participants x WHERE x.sheet_id = sel.sheet_id AND x.tab_name = sel.tab_name
                          AND x.order_submission_id = sel.order_submission_id AND x.deleted_at IS NULL AND x.active = TRUE) > 1
                     WHEN source IS DISTINCT FROM 'manual' AND NULLIF(identity_key, '') IS NOT NULL THEN
                       (SELECT count(*) FROM campaign_participants x WHERE x.sheet_id = sel.sheet_id AND x.tab_name = sel.tab_name
                          AND x.identity_key = sel.identity_key AND x.deleted_at IS NULL AND x.active = TRUE) > 1
                     ELSE FALSE END AS ambiguous
           FROM sel)
       -- 두 층: ① 지금 앵커(주문·신원·수동) ② 그 줄 자체(수동 앵커 = 참여행 id) — 수동 줄일 때 적은 편집이
       --   나중에 주문·신원에 연결돼도 작업보드는 계속 보여준다(paymentWorkboardAmount 와 같은 겹침 · 리뷰 지적).
       --   칸마다 ① 이 있으면 ①, 없으면 ②.
       SELECT DISTINCT ON (a.sheet_id, a.tab_name, a.row_index, lower(pe.field))
              a.sheet_id AS "sheetId", a.tab_name AS "tabName", a.row_index AS "rowIndex", a.ambiguous AS "ambiguous",
              lower(pe.field) AS "field", pe.value_text AS "value", pe.created_at AS "at"
         FROM anc a
         JOIN participant_edits pe
           ON pe.sheet_id = a.sheet_id AND pe.tab_name = a.tab_name
          AND ((pe.anchor_type = a.atype AND pe.anchor_value = a.aval)
            OR (pe.anchor_type = 'manual' AND pe.anchor_value = a.id::text))
          AND pe.reverted_at IS NULL AND pe.kind = 'text' AND pe.field LIKE 'col:%'
          AND lower(pe.field) IN ('col:은행', 'col:은행명', 'col:계좌번호', 'col:계좌', 'col:예금주', 'col:bank', 'col:account', 'col:depositor')
        ORDER BY a.sheet_id, a.tab_name, a.row_index, lower(pe.field),
                 (pe.anchor_type = a.atype AND pe.anchor_value = a.aval) DESC, pe.created_at DESC`,
      [rows.map(r => r.sheetId), rows.map(r => r.tabName), rows.map(r => r.rowIndex)]);
    if (!found.length) return out;
    // ★ 표준 작업표 칸 이름만 읽는다(정확히 일치) — 분류기로 넓게 잡으면 "계좌비고·계좌확인" 같은 메모 칸이
    //   계좌번호로 읽혀 메모 속 숫자가 송금 계좌가 된다(리뷰 지적).
    const ROLE = { 'col:은행': 'bank', 'col:은행명': 'bank', 'col:계좌번호': 'account', 'col:계좌': 'account', 'col:예금주': 'holder',
                   'col:bank': 'bank', 'col:account': 'account', 'col:depositor': 'holder' };
    // ★ 지금 작업보드에 **보이는 칸**만 — 이름을 바꾸거나 지운 칸에 남은 옛 편집은 화면에 안 보이니 송금에도 쓰지 않는다(리뷰 지적).
    //   칸 목록 = 작업보드 그리드와 같은 근원(raw_sheet_tabs.detected_headers). 못 읽으면 그 탭은 안 쓴다(fail-closed = 종전 동작).
    const tabs = [...new Set(found.map(f => f.sheetId + '\u0000' + f.tabName))];
    const headersByTab = new Map();
    // (orderLedger.tabDetectedHeaders 와 같은 조회 — 그 모듈은 풀을 처음 한 번 붙잡아 두므로 여기서는 이 서비스의 풀로 묻는다)
    const { rows: hdrRows } = await _db().query(
      `SELECT DISTINCT ON (sheet_id, tab_name) sheet_id AS "sheetId", tab_name AS "tabName", detected_headers AS "headers"
         FROM raw_sheet_tabs
        WHERE (sheet_id, tab_name) IN (SELECT * FROM unnest($1::text[], $2::text[]))
        ORDER BY sheet_id, tab_name`,
      [tabs.map(t => t.split('\u0000')[0]), tabs.map(t => t.split('\u0000')[1])]);
    for (const h of hdrRows) {
      headersByTab.set(h.sheetId + '\u0000' + h.tabName,
        new Set((Array.isArray(h.headers) ? h.headers : []).map(x => 'col:' + String(x == null ? '' : x).trim().toLowerCase())));
    }
    const skip = new Set();
    for (const f of found) {
      const k = f.sheetId + '||' + f.tabName + '||' + f.rowIndex;
      if (f.ambiguous) { skip.add(k); continue; }
      const visible = headersByTab.get(f.sheetId + '\u0000' + f.tabName);
      if (!visible || !visible.has(f.field)) continue;
      const key = ROLE[f.field];
      const v = String(f.value == null ? '' : f.value).trim();
      if (!key || !v) continue;
      if (key === 'account' && normalizeAccount(v).length < 6) continue;   // 숫자가 거의 없는 값은 계좌가 아니다
      const e = out[k] || (out[k] = {});
      if (e[key]) { skip.add(k); continue; }   // 한 역할에 칸 둘(은행·은행명 등) = 어느 쪽인지 모른다 → 그 줄은 안 쓴다
      e[key] = { value: v, at: f.at };
    }
    for (const k of skip) delete out[k];
  } catch (e) {
    try { require('../utils/logger').logger.warn(`[payment] 작업보드 계좌 수정 조회 실패(무시): ${e.message}`); } catch (_) {}
  }
  return out;
}

/** 예금주 비교 키 — 공백만 무시(이름 자체는 정확히 같아야 한다) */
function _holderKey(v) { return String(v || '').replace(/\s+/g, ''); }

/**
 * 그 건의 구매양식으로 제출된 계좌(order_submissions.bank/account/depositor).
 *
 * ★★ 등록리뷰어DB에 계좌가 없어도 **그 건 자체에는 리뷰어가 적어 낸 계좌가 있다**(작업보드 표에
 *    보이는 은행·계좌번호·예금주가 그 값이다). 이걸 안 보면 "시트엔 계좌가 멀쩡히 있는데
 *    입금관리는 리뷰어 정보 없음" 이 된다(실사고 2026-08-19 최영순7).
 * ★ **지목할 리뷰어가 없으므로 `reviewerId` 를 만들지 않는다** — 화면 계좌 보완 팝업의 대상이
 *   아니고(고칠 대상은 등록리뷰어DB다) 회차 스냅샷 대조에서도 가드 밖(unverifiable)이다.
 * ★ 세 값이 다 있어야 인정한다 — 반쪽 값으로 이체 파일을 만들면 은행이 통째로 거부한다.
 */
function _orderAccount(ord, row) {
  if (!ord) return null;
  const bankName = String(ord.bank || '').trim();
  const account = normalizeAccount(ord.account || '');
  const holder = String(ord.depositor || '').trim();
  if (!bankName || !account || !holder) return null;
  return {
    reviewerId: null, bankName, bankAccount: account, accountHolder: holder,
    isSub: false, source: 'order',
    name: String((row && row.reviewerName) || ''), ownerName: '',
  };
}

/**
 * phone8 → 계좌 정보.
 * ① 본계정(reviewers) ② 타계정(sub_accounts) — 타계정 전용계좌가 없으면 소유자 공통계좌.
 * ★ 본계정을 먼저 넣고 타계정으로 덮지 않는다(같은 번호가 양쪽에 있으면 본인이 우선).
 */
async function _loadAccounts(phone8s) {
  const map = {};
  Object.defineProperty(map, 'ambiguousPhone8s', { value: new Set(), enumerable: false });
  if (!phone8s.length) return map;
  const { rows: subs } = await _db().query(
    `SELECT RIGHT(regexp_replace(COALESCE(s->>'phone',''), '[^0-9]', '', 'g'), 8) AS "phone8",
            r.id                                                             AS "reviewerId",
            COALESCE(NULLIF(btrim(s->>'name'),''), '')                       AS "name",
            COALESCE(r.name, '')                                             AS "ownerName",
            COALESCE(NULLIF(btrim(s->>'bankName'),''),   r.bank_name)        AS "bankName",
            COALESCE(NULLIF(btrim(s->>'bankAccount'),''), r.bank_account)    AS "bankAccount",
            COALESCE(NULLIF(btrim(s->>'accountHolder'),''), r.account_holder) AS "accountHolder",
            (NULLIF(btrim(s->>'bankAccount'),'') IS NULL)                    AS "inheritsOwner"
       FROM reviewers r, jsonb_array_elements(
              CASE WHEN jsonb_typeof(r.sub_accounts) = 'array' THEN r.sub_accounts ELSE '[]'::jsonb END) s
      WHERE RIGHT(regexp_replace(COALESCE(s->>'phone',''), '[^0-9]', '', 'g'), 8) = ANY($1)`,
    [phone8s]
  );
  const subsByPhone = new Map();
  for (const s of subs) {
    if (!s.phone8) continue;
    if (!subsByPhone.has(s.phone8)) subsByPhone.set(s.phone8, []);
    subsByPhone.get(s.phone8).push(s);
  }
  for (const [p8, matches] of subsByPhone) {
    if (matches.length === 1) {
      const s = matches[0];
      // ★ 명의 이름(sub_accounts[].name)과 소유자 이름을 함께 싣는다 —
      //   같은 소유자가 본인 명의 + 타계정 명의로 여러 건 참여하면 화면이 "누구 계좌인지" 말할 수 없다(실사고).
      map[p8] = { reviewerId: s.reviewerId, bankName: s.bankName || '', bankAccount: s.bankAccount || '', accountHolder: s.accountHolder || '',
                  ownerReviewerId: s.reviewerId, participantIdentityId: null,
                  isSub: true, name: s.name || '', ownerName: s.ownerName || '',
                  // 전용 계좌가 비어 소유자 계좌를 물려 쓰는 타계정(결정 231 — 소유자 계좌 변경으로 이 건을 돌리지 않는다)
                  inheritsOwner: !!s.inheritsOwner };
    } else {
      map.ambiguousPhone8s.add(p8);
    }
  }
  const { rows: own } = await _db().query(
    `SELECT id AS "reviewerId", phone8, COALESCE(name,'') AS "name",
            bank_name AS "bankName", bank_account AS "bankAccount", account_holder AS "accountHolder"
       FROM reviewers WHERE phone8 = ANY($1)`,
    [phone8s]
  );
  const ownByPhone = new Map();
  for (const r of own) {
    if (!ownByPhone.has(r.phone8)) ownByPhone.set(r.phone8, []);
    ownByPhone.get(r.phone8).push(r);
  }
  // 현재 등록 번호가 유일해도 과거에 다른 소유자의 본/타계정 번호였다면 자동 선택하지 않는다.
  // 전화번호 변경 서비스는 세대에 따라 reviewer_phone_changes 또는 identity alias에 이력을 남긴다.
  const { rows: historicalPhoneRows } = await _db().query(
    `SELECT old_phone8 AS "phone8", reviewer_id AS "reviewerId"
       FROM reviewer_phone_changes
      WHERE old_phone8 = ANY($1::text[])
     UNION
     SELECT ria.phone8, ri.owner_reviewer_id AS "reviewerId"
       FROM reviewer_identity_aliases ria
       JOIN reviewer_identities ri ON ri.id = ria.identity_id
      WHERE ria.phone8 = ANY($1::text[])`,
    [phone8s]
  );
  const historicalByPhone = new Map();
  for (const row of historicalPhoneRows) {
    if (!historicalByPhone.has(row.phone8)) historicalByPhone.set(row.phone8, []);
    historicalByPhone.get(row.phone8).push(row);
  }
  for (const p8 of new Set([...subsByPhone.keys(), ...ownByPhone.keys()])) {
    const ownerIds = new Set([
      ...(subsByPhone.get(p8) || []).map(x => String(x.reviewerId)),
      ...(ownByPhone.get(p8) || []).map(x => String(x.reviewerId)),
      ...(historicalByPhone.get(p8) || []).map(x => String(x.reviewerId)),
    ]);
    if (ownerIds.size > 1) map.ambiguousPhone8s.add(p8);
  }
  for (const [p8, matches] of ownByPhone) {
    if (matches.length !== 1 || map.ambiguousPhone8s.has(p8)) {
      if (matches.length !== 1) map.ambiguousPhone8s.add(p8);
      delete map[p8];
      continue;
    }
    const r = matches[0];
    map[p8] = { reviewerId: r.reviewerId, bankName: r.bankName || '', bankAccount: r.bankAccount || '', accountHolder: r.accountHolder || '',
                ownerReviewerId: r.reviewerId, participantIdentityId: null,
                isSub: false, name: r.name || '', ownerName: r.name || '' };
  }
  for (const p8 of map.ambiguousPhone8s) delete map[p8];
  return map;
}

/**
 * 계좌를 phone8 으로 못 찾은 행 → **소유자(로그인 리뷰어) 링크**로 역조회.
 *
 * ★★ 왜 필요한가(실사고 2026-08-19 "김수만/명지수"): 타계정 매칭 키는 `sub_accounts[].phone`
 *    하나뿐이라, 소유자가 타계정을 **이름만** 등록했거나 번호를 다르게 적어 두면 그 참여 건이
 *    `리뷰어 정보 없음` 으로 **영구 보류**된다. 계좌(김수만)는 멀쩡히 있는데 지목할 길이 없었다.
 *
 * ★★ **이름으로 소유자를 추측하지 않는다(완화 금지)** — 동명이인 한 번이면 남의 계좌로 송금이다.
 *    근거는 그 행에 이미 박제된 **하드 링크 두 개**뿐:
 *      ① 참여 원장 `campaign_applications.owner_phone8`(주문 id 로 그 행에 결속 — 홀드 생성 시
 *         서버가 명의 검증을 거쳐 기록한 값이라 "이 명의는 이 소유자의 것"이 확정돼 있다)
 *      ② 제출 신원 링크 `participation_links.phone8`(= 로그인 phone8). 현재 행 연락처가 다른
 *         등록 리뷰어에게 정확히 연결되면 그 현재 계좌를 우선하고, 그렇지 않을 때만 링크 소유자의
 *         본계좌를 사용한다.
 * ★ ① 이 ② 를 이긴다(원장이 더 강한 근거).
 * ★ `reviewers.phone8` 은 GENERATED·비유니크 → **후보가 유일할 때만** 채택(모호 = 미채택).
 * ★ 조회 실패는 throw 하지 않는다 — 폴백이 죽어도 입금대상 목록은 종전대로 나온다.
 */
async function _loadOwnerAccountsByRow(rows) {
  const out = {};
  if (!rows.length) return out;
  const key = r => r.sheetId + '||' + r.tabName + '||' + r.rowIndex;
  const sheetIds = rows.map(r => r.sheetId);
  const tabNames = rows.map(r => r.tabName);
  const rowIdx = rows.map(r => r.rowIndex);
  const nameByRow = new Map(rows.map(r => [key(r), String(r.reviewerName || '')]));

  try {
    // 현재 작업표 참여행의 불변 소유자 UUID. 이 값이 있으면 행의 이름·연락처가 달라도
    // 등록리뷰어DB의 해당 소유자 계좌를 사용한다.
    const { rows: viaParticipant } = await _db().query(
      `SELECT t.sheet_id AS "sheetId", t.tab_name AS "tabName", t.row_index AS "rowIndex",
              cp.owner_reviewer_id AS "ownerReviewerId",
              cp.participant_identity_id AS "participantIdentityId", cp.phone8 AS "subPhone8"
         FROM unnest($1::text[], $2::text[], $3::int[]) AS t(sheet_id, tab_name, row_index)
         JOIN campaign_participants cp
           ON cp.sheet_id = t.sheet_id AND cp.tab_name = t.tab_name AND cp.seq = t.row_index
          AND cp.deleted_at IS NULL AND cp.active = TRUE
        WHERE cp.owner_reviewer_id IS NOT NULL`,
      [sheetIds, tabNames, rowIdx]);

    // 주문/신청 링크. 현재 참여행에 UUID가 아직 없는 과거 자료도 신청 시 기록한
    // owner_phone8로 유일한 등록 리뷰어를 찾을 수 있다.
    const { rows: viaOrder } = await _db().query(
      `SELECT t.sheet_id AS "sheetId", t.tab_name AS "tabName", t.row_index AS "rowIndex",
              COALESCE(os.owner_reviewer_id, ca.owner_reviewer_id) AS "ownerReviewerId",
              CASE WHEN os.owner_reviewer_id IS NULL OR os.owner_reviewer_id = ca.owner_reviewer_id
                   THEN COALESCE(os.participant_identity_id, ca.participant_identity_id)
                   ELSE os.participant_identity_id END AS "participantIdentityId",
              CASE WHEN os.owner_reviewer_id IS NULL THEN ca.owner_phone8 ELSE NULL END AS "ownerPhone8",
              CASE WHEN os.owner_reviewer_id IS NULL OR os.owner_reviewer_id = ca.owner_reviewer_id
                   THEN ca.phone8 ELSE NULL END AS "subPhone8"
         FROM unnest($1::text[], $2::text[], $3::int[]) AS t(sheet_id, tab_name, row_index)
         JOIN order_submissions os
           ON os.sheet_id = t.sheet_id AND os.tab_name = t.tab_name
          AND os.sheet_row = t.row_index AND os.deleted_at IS NULL
         LEFT JOIN LATERAL (
           SELECT app.owner_reviewer_id, app.participant_identity_id, app.owner_phone8, app.phone8
             FROM campaign_applications app
            WHERE app.id = os.campaign_application_id OR app.order_submission_id = os.id
            ORDER BY (app.id = os.campaign_application_id) DESC, app.applied_at DESC NULLS LAST
            LIMIT 1
         ) ca ON TRUE
        WHERE COALESCE(os.owner_reviewer_id, ca.owner_reviewer_id) IS NOT NULL
           OR (os.owner_reviewer_id IS NULL AND ca.owner_reviewer_id IS NULL
               AND COALESCE(ca.owner_phone8, '') <> '')`,
      [sheetIds, tabNames, rowIdx]);

    // 제출 시점에 확정한 로그인 소유자. 현재 참여행·주문 링크가 없는 레거시 행의 마지막 근거다.
    const { rows: viaLink } = await _db().query(
      `SELECT pl.sheet_id AS "sheetId", pl.tab_name AS "tabName", pl.row_index AS "rowIndex",
              pl.owner_reviewer_id AS "ownerReviewerId",
              pl.participant_identity_id AS "participantIdentityId", pl.phone8 AS "ownerPhone8"
         FROM participation_links pl
         JOIN unnest($1::text[], $2::text[], $3::int[]) AS t(sheet_id, tab_name, row_index)
           ON pl.sheet_id = t.sheet_id AND pl.tab_name = t.tab_name AND pl.row_index = t.row_index
        WHERE pl.owner_reviewer_id IS NOT NULL OR COALESCE(pl.phone8, '') <> ''`,
      [sheetIds, tabNames, rowIdx]);

    const links = [...viaParticipant, ...viaOrder, ...viaLink];
    const ownerIds = [...new Set(links.map(x => x.ownerReviewerId).filter(Boolean).map(String))];
    const ownerPhones = [...new Set(links.filter(x => !x.ownerReviewerId).map(x => x.ownerPhone8).filter(Boolean))];
    const participantIds = [...new Set(links.map(x => x.participantIdentityId).filter(Boolean).map(String))];
    if (!ownerIds.length && !ownerPhones.length) return out;

    const { rows: revs } = await _db().query(
      `SELECT id AS "reviewerId", phone8, COALESCE(name,'') AS "name",
              bank_name AS "bankName", bank_account AS "bankAccount", account_holder AS "accountHolder",
              CASE WHEN jsonb_typeof(sub_accounts) = 'array' THEN sub_accounts ELSE '[]'::jsonb END AS "subAccounts"
         FROM reviewers
        WHERE id = ANY($1::uuid[]) OR phone8 = ANY($2::text[])`, [ownerIds, ownerPhones]);
    const { rows: identityRows } = participantIds.length ? await _db().query(
      `SELECT id, owner_reviewer_id AS "ownerReviewerId", member_no AS "memberNo",
              current_name AS "currentName", current_phone8 AS "currentPhone8", status
         FROM reviewer_identities
        WHERE id = ANY($1::uuid[])`, [participantIds]) : { rows: [] };
    const { rows: historicalPhoneRows } = await _db().query(
      `SELECT old_phone8 AS "phone8", reviewer_id AS "reviewerId"
         FROM reviewer_phone_changes
        WHERE old_phone8 = ANY($1::text[])
       UNION
       SELECT ria.phone8, ri.owner_reviewer_id AS "reviewerId"
         FROM reviewer_identity_aliases ria
         JOIN reviewer_identities ri ON ri.id = ria.identity_id
        WHERE ria.phone8 = ANY($1::text[])`, [ownerPhones]);
    const historicalPhoneOwners = new Map();
    for (const row of historicalPhoneRows) {
      if (!historicalPhoneOwners.has(row.phone8)) historicalPhoneOwners.set(row.phone8, new Set());
      historicalPhoneOwners.get(row.phone8).add(String(row.reviewerId));
    }
    const byId = new Map(revs.map(r => [String(r.reviewerId), r]));
    const identityById = new Map(identityRows.map(r => [String(r.id), r]));
    const byPhone = new Map();
    for (const r of revs) {
      if (!byPhone.has(r.phone8)) byPhone.set(r.phone8, []);
      byPhone.get(r.phone8).push(r);
    }
    const resolveOwner = link => {
      if (link.ownerReviewerId) return byId.get(String(link.ownerReviewerId)) || null;
      const list = byPhone.get(link.ownerPhone8) || [];
      const historicalOwners = historicalPhoneOwners.get(link.ownerPhone8) || new Set();
      if (list.length === 1 && [...historicalOwners].some(id => id !== String(list[0].reviewerId))) return null;
      return list.length === 1 ? list[0] : null;
    };
    const pack = (owner, sub, source, link) => ({
      reviewerId: owner.reviewerId,
      ownerReviewerId: owner.reviewerId,
      participantIdentityId: link.participantIdentityId || null,
      bankName:      (sub && String(sub.bankName || '').trim())      || owner.bankName || '',
      bankAccount:   (sub && String(sub.bankAccount || '').trim())   || owner.bankAccount || '',
      accountHolder: (sub && String(sub.accountHolder || '').trim()) || owner.accountHolder || '',
      isSub: !!sub, source,
      inheritsOwner: !!sub && !String(sub.bankAccount || '').trim(),
      name: (sub && String(sub.name || '').trim()) || owner.name || '',
      ownerName: owner.name || '',
      // ★ 지목 대상 = 그 명의 항목이 실제로 등록돼 있을 때만 타계정, 아니면 소유자 본계좌.
      //   (등록돼 있지 않은 명의를 subPhone8 로 지목하면 보완 저장이 `sub_not_found` 로 죽는다)
      subPhone8: (sub && sub.__phone8) || null,
    });
    const findSub = (owner, { subPhone8, name }) => {
      const arr = Array.isArray(owner.subAccounts) ? owner.subAccounts : [];
      const p8 = String(subPhone8 || '').replace(/[^0-9]/g, '').slice(-8);
      for (const s of arr) {
        if (!s) continue;
        const sp8 = String(s.phone || '').replace(/[^0-9]/g, '').slice(-8);
        if (p8 && sp8 === p8) return { ...s, __phone8: sp8 };
      }
      const n = normName(name);
      if (!n) return null;
      const hits = arr.filter(s => s && normName(s.name) === n);
      // ★ 같은 이름이 두 개면 어느 명의인지 정할 수 없다 → 미채택
      if (hits.length !== 1) return null;
      const sp8 = String(hits[0].phone || '').replace(/[^0-9]/g, '').slice(-8);
      return { ...hits[0], __phone8: sp8 || null };
    };
    const resolveParticipant = (owner, link, name, allowLegacy = true) => {
      if (!link.participantIdentityId) {
        return { ok: true, sub: allowLegacy ? findSub(owner, { subPhone8: link.subPhone8, name }) : null };
      }
      const identity = identityById.get(String(link.participantIdentityId));
      if (!identity || String(identity.ownerReviewerId) !== String(owner.reviewerId)) return { ok: false, sub: null };
      if (identity.status !== 'active') return { ok: false, sub: null };
      const memberNo = Number(identity.memberNo);
      if (!Number.isSafeInteger(memberNo) || memberNo < 0) return { ok: false, sub: null };
      if (memberNo === 0) return { ok: true, sub: null };
      const arr = Array.isArray(owner.subAccounts) ? owner.subAccounts : [];
      const sub = arr[memberNo - 1];
      if (!sub) return { ok: false, sub: null };
      const sp8 = String(sub.phone || '').replace(/[^0-9]/g, '').slice(-8);
      // member_no는 부여 당시의 배열 위치다. 앞 타계정이 삭제되면 같은 위치가 다른 사람을
      // 가리킬 수 있으므로, 현재 코드 신원의 이름·번호와 둘 다 맞을 때만 그 계좌를 쓴다.
      if (String(sub.name || '').trim() !== String(identity.currentName || '').trim()
          || sp8 !== String(identity.currentPhone8 || '').replace(/[^0-9]/g, '').slice(-8)) {
        return { ok: false, sub: null };
      }
      return { ok: true, sub: { ...sub, __phone8: sp8 || null } };
    };

    // 제출 링크 → 주문/신청 → 현재 참여행 순서로 덮어쓴다. 현재 참여행이 최종 권위다.
    // 링크만 남은 과거 행은 참여자 이름·번호가 달라도 확정된 등록 소유자의 본계좌로 귀속한다.
    for (const x of viaLink) {
      const k = x.sheetId + '||' + x.tabName + '||' + x.rowIndex;
      if (out[k]) continue;
      const owner = resolveOwner(x);
      if (!owner) continue;
      const participant = resolveParticipant(owner, x, nameByRow.get(k), false);
      if (!participant.ok) { delete out[k]; continue; }
      out[k] = pack(owner, participant.sub, 'owner_link', x);
    }
    for (const x of viaOrder) {
      const k = x.sheetId + '||' + x.tabName + '||' + x.rowIndex;
      const owner = resolveOwner(x);
      if (!owner) continue;
      const participant = resolveParticipant(owner, x, nameByRow.get(k));
      if (!participant.ok) { delete out[k]; continue; }
      out[k] = pack(owner, participant.sub, 'owner_order', x);
    }
    for (const x of viaParticipant) {
      const k = x.sheetId + '||' + x.tabName + '||' + x.rowIndex;
      const owner = resolveOwner(x);
      if (!owner) continue;
      const participant = resolveParticipant(owner, x, nameByRow.get(k));
      if (!participant.ok) { delete out[k]; continue; }
      out[k] = pack(owner, participant.sub, 'owner_participant', x);
    }
  } catch (e) {
    logger.warn('[payment] 소유자 링크 계좌 폴백 실패(종전대로 보류): ' + e.message);
  }
  return out;
}

/* ══ 업체 직접 입금 작업 (결정 247 · 사용자 확정 2026-10-14 "모두 권장") ══════════════════════════════
 * 업체가 참여자 페이백을 직접 보내는 작업. 켜면 ① 우리 입금관리·이체 회차에서 빠지고 ② 그 작업을 소유한 업체(대표 링크)가
 * 작업보드에서 송금 계좌를 보고 입금일을 기록한다(trackB.service.workdeskTab · setWorkdeskDepositDate).
 * ★ 2026-10-15 — 업체 직접 입금 = **이체은행 선택지 「업체입금」**(아래 advertiserPaysFrom). 따로 둔 스위치(migration 189 칸)는 쓰지 않는다.
 */

/* ★ 업체입금 = 이체은행 선택지 하나(2026-10-15 사용자 요청 — 따로 둔 "입금 주체" 스위치를 없앴다).
 *   공고: `recruit_campaigns.transfer_bank='advertiser'` / 탭: `tab_configs.transfer_bank='업체입금'`(탭은 한글 라벨 관례).
 *   ★ normalizeBankChoice 는 그대로 kbank|hana 만 돌려준다 — 이체 파일 서식 판정이라 '업체입금'이 은행으로 새면 안 된다. */
const ADVERTISER_PAYOUT = 'advertiser';
const ADVERTISER_PAYOUT_LABEL = '업체입금';
function isAdvertiserPayoutChoice(v) {
  const s = String(v == null ? '' : v).replace(/\s/g, '').toLowerCase();
  return s === ADVERTISER_PAYOUT || s === ADVERTISER_PAYOUT_LABEL;
}
/** 그 작업이 업체 직접 입금인가 — **이체은행과 같은 순서**(공고에 사람이 정한 값 → 탭 설정). 공고가 하나/케이를 명시했으면 탭 값은 보지 않는다. */
function advertiserPaysFrom(campRaw, tabRaw) {
  if (isAdvertiserPayoutChoice(campRaw)) return true;
  if (normalizeBankChoice(campRaw)) return false;
  return isAdvertiserPayoutChoice(tabRaw);
}

/* ══ 제품비 업체 · 리뷰비 우리 (split · 사용자 요청 2026-10-26 · 결정 292) ══════════════════════════════
 * 구매대금(제품비) 페이백은 업체가 보내고 입금 칸에 입금일을 적는다(업체입금과 같은 창구) — 우리는 **리뷰비만** 보낸다.
 * ★ 저장소는 여전히 이체은행 하나(결정 247 완화 금지: 두 번째 스위치 금지) — 값에 리뷰비를 보낼 우리 은행이 함께 들어 있다.
 *   공고 `recruit_campaigns.transfer_bank` = 'split_kbank' | 'split_hana' / 탭 `tab_configs.transfer_bank` = 한글 라벨.
 * ★ normalizeBankChoice 는 그대로 kbank|hana 만 — split 값이 은행으로 읽히지 않는다(splitBankOf 로만 푼다). */
const SPLIT_PAYOUT = { kbank: 'split_kbank', hana: 'split_hana' };
const SPLIT_PAYOUT_LABEL = { kbank: '제품비업체·리뷰비케이뱅크', hana: '제품비업체·리뷰비하나은행' };
/** split 값(코드·라벨 어느 표기든) → 리뷰비를 보낼 은행 'kbank'|'hana' · 아니면 null */
function splitBankOf(v) {
  const s = String(v == null ? '' : v).replace(/\s/g, '').toLowerCase();
  if (!s) return null;
  for (const b of ['kbank', 'hana']) {
    if (s === SPLIT_PAYOUT[b] || s === SPLIT_PAYOUT_LABEL[b].toLowerCase()) return b;
  }
  return null;
}
/** SQL 후보 조회용 — 공백 제거·소문자로 맞춘 split 표기 전부 */
const SPLIT_PAYOUT_NORMS = [...Object.values(SPLIT_PAYOUT), ...Object.values(SPLIT_PAYOUT_LABEL)].map(v => v.toLowerCase());
/**
 * 입금 방식 판정 — **이체은행과 같은 순서**(공고에 사람이 정한 값 → 탭 설정). advertiserPaysFrom 과 같은 규칙의 확장판.
 * @returns {{mode:'ours'|'advertiser'|'split', bank:'kbank'|'hana'|null, source:'campaign'|'tab'|null}}
 *   bank = split 일 때 리뷰비를 보낼 은행(ours 의 은행은 기존 판정 — 여기서 정하지 않는다).
 */
function payoutModeFrom(campRaw, tabRaw) {
  if (isAdvertiserPayoutChoice(campRaw)) return { mode: 'advertiser', bank: null, source: 'campaign' };
  const cs = splitBankOf(campRaw);
  if (cs) return { mode: 'split', bank: cs, source: 'campaign' };
  if (normalizeBankChoice(campRaw)) return { mode: 'ours', bank: null, source: null };
  if (isAdvertiserPayoutChoice(tabRaw)) return { mode: 'advertiser', bank: null, source: 'tab' };
  const ts = splitBankOf(tabRaw);
  if (ts) return { mode: 'split', bank: ts, source: 'tab' };
  return { mode: 'ours', bank: null, source: null };
}
/** 이체은행 저장값(코드·라벨) → 화면 코드값('kbank'|'hana'|'advertiser'|'split_kbank'|'split_hana'|null) */
function transferBankCodeOf(v) {
  if (isAdvertiserPayoutChoice(v)) return ADVERTISER_PAYOUT;
  const sb = splitBankOf(v);
  if (sb) return SPLIT_PAYOUT[sb];
  return normalizeBankChoice(v);
}
/** 제품비를 업체가 보내는 작업인가(업체입금 · split) — 업체 계좌 공개·업체 입금일 기록·끄기 확인이 쓰는 판정 */
function advertiserGoodsFrom(campRaw, tabRaw) { return payoutModeFrom(campRaw, tabRaw).mode !== 'ours'; }
/** 회차 항목이 리뷰비만 보낸 건인가 — 회차에 제품비 0 · 금액 = 리뷰비로 박제된다(결정 292).
 *  보통 건은 제품비가 없으면 no_price 로 막혀 회차에 들어올 수 없으므로 이 모양은 split 에서만 나온다. */
function isFeeOnlyItem(it) {
  if (!it) return false;
  // 결정 321 4단계 — Q&A 항목은 모양이 같아도 「리뷰비만」이 아니다(받을 돈 전부 = 참여비 · 입금일·PAID 를 남긴다)
  if (it.isQna === true || it.is_qna === true) return false;
  // 결정 376 — 0원 구매 항목도 같다(제품값 0 이 정상 · 받을 돈 전부 = 리뷰비 · 입금일·PAID 를 남긴다)
  if (it.zeroPricePurchase === true || it.zero_price_purchase === true) return false;
  // 결정 411 — 예약리뷰 무료체험형(리뷰비만이 정상 · 회차 항목에는 zero_price_purchase 로 박제된다)
  if (it.bookingFree === true) return false;
  // 결정 437 — 영수증리뷰(리뷰비만이 정상 · 회차 항목에는 zero_price_purchase 로 박제된다)
  if (it.receiptFree === true) return false;
  const pp = Number(it.productPrice != null ? it.productPrice : it.product_price);
  const fee = Number(it.reviewFee != null ? it.reviewFee : it.review_fee);
  const amt = Number(it.amount);
  return pp === 0 && fee > 0 && amt === fee;
}
/** isFeeOnlyItem 의 SQL 판(payment_batch_items 별칭 없이 · 앞에 별칭을 붙여 쓰려면 feeOnlyItemSql('i')). */
function feeOnlyItemSql(alias = '') {
  const a = alias ? alias + '.' : '';
  return `(COALESCE(${a}product_price, 0) = 0 AND COALESCE(${a}review_fee, 0) > 0 AND ${a}amount = ${a}review_fee AND NOT COALESCE(${a}is_qna, FALSE) AND NOT COALESCE(${a}zero_price_purchase, FALSE))`;
}
/** split 일 수 있는 작업 키(시트||탭) 후보 — 대상 SQL 에서 "입금 칸" 조건을 풀어 줄 범위(리뷰 제출 조건은 풀지 않는다 — 결정 318).
 *  ★ 넓게 잡는다(공고 여럿·탭 값) — 최종 판정은 행을 읽은 뒤 payoutModeFrom 이 하고, split 이 아니면 원래 조건을 다시 건다.
 *  ★ 조회 실패 = 빈 목록 = 조건을 풀지 않는다(리뷰비가 늦게 나갈 뿐 잘못 나가지 않는 쪽). */
async function _splitCandidateKeys() {
  /* ★ Codex PR #1699 — 넓은 후보를 그대로 쓰면 공고가 은행을 명시해 split 이 아닌 작업의 리뷰 전 줄이 2,000건 상한을 먼저 채워
       (뒤에서 걸러지므로) 진짜 지급 대상이 목록에서 사라질 수 있다. 그래서 후보마다 **입금 대상 계산과 같은 공고**(그 탭의 가장 최근 공고 —
       _loadCampaigns 와 같은 순서)와 탭 값으로 payoutModeFrom 을 돌려 실제 split 작업만 돌려준다. */
  try {
    const { rows } = await _db().query(
      `WITH cand AS (
         SELECT linked_sheet_id AS sheet_id, linked_tab_name AS tab_name FROM recruit_campaigns
          WHERE linked_sheet_id IS NOT NULL AND linked_tab_name IS NOT NULL
            AND lower(regexp_replace(COALESCE(transfer_bank, ''), '[[:space:]]', '', 'g')) = ANY($1::text[])
         UNION
         SELECT sheet_id, tab_name FROM tab_configs
          WHERE lower(regexp_replace(COALESCE(transfer_bank, ''), '[[:space:]]', '', 'g')) = ANY($1::text[]))
       SELECT c.sheet_id || '||' || c.tab_name AS k,
              (SELECT rc.transfer_bank FROM recruit_campaigns rc
                WHERE rc.linked_sheet_id = c.sheet_id AND rc.linked_tab_name = c.tab_name
                ORDER BY rc.created_at DESC LIMIT 1) AS "campBank",
              (SELECT tbk.transfer_bank FROM tab_configs tbk
                WHERE tbk.sheet_id = c.sheet_id AND tbk.tab_name = c.tab_name LIMIT 1) AS "tabBank"
         FROM cand c`,
      [SPLIT_PAYOUT_NORMS]);
    return rows.filter(r => r.k && payoutModeFrom(r.campBank, r.tabBank).mode === 'split').map(r => r.k);
  } catch (e) {
    logger.warn('[payment] 제품비 업체 작업 후보 조회 실패(리뷰비 선지급 조건을 풀지 않음): ' + e.message);
    return [];
  }
}

/** 업체 직접 입금 작업 분류 — { paid: 지금 주인 업체가 있는 작업, orphan: 업체입금인데 주인 업체가 없는 작업 }.
 *  재료 = 대상 계산이 이미 읽은 그 공고(campMap)·탭 설정(tabMap) — 판정 사본 0.
 *  ★ 주인 = trackB.advertiserForTab(탭 지정 > 시트 전체 — 화면 노출·입금 기록과 같은 판정). 업체 연결을 지우면
 *    아무도 보내지 못하는데 우리 목록에서도 조용히 빠지는 막다른 길이 된다 → orphan 은 **보류로 목록에 남겨** 말한다.
 *  ★ 탭 설정 조회가 실패했으면(탭의 업체입금을 모른다) null = 전 건 보류(fail-closed — 업체도 보내고 우리도 보내면 되돌릴 수 없다). */
async function _classifyAdvertiserPayout(keys, campMap, tabMap) {
  // splitOrphan(결정 292) = 제품비 업체인데 주인 업체가 없는 작업 — 리뷰비는 보내도 되지만 제품비를 보낼 사람이 없다(경고로 말한다)
  const out = { paid: new Set(), orphan: new Set(), splitOrphan: new Set() };
  if (tabMap && tabMap.failed) return null;
  try {
    const tb = require('./trackB.service');   // 지연 require(순환 방지)
    for (const key of keys) {
      const camp = campMap[key] || null, tab = tabMap[key] || null;
      const mode = payoutModeFrom(camp && camp.transferBank, tab && tab.transferBank).mode;
      if (mode === 'ours') continue;
      const [sheetId, tabName] = key.split('||');
      const owner = await tb.advertiserForTab({ sheetId, tabName });
      if (mode === 'split') { if (!(owner && owner.id)) out.splitOrphan.add(key); continue; }
      (owner && owner.id ? out.paid : out.orphan).add(key);
    }
    return out;
  } catch (e) {
    logger.warn('[payment] 업체 직접 입금 판정 실패(전 건 보류): ' + e.message);
    return null;
  }
}

/** 잠금 안에서 다시 보는 업체 직접 입금 여부 — 대상 계산(_loadCampaigns)과 **같은 공고**(연결 탭의 가장 최근 공고)·탭 설정을
 *  FOR SHARE 로 읽는다(공고 수정·탭 이체설정 저장과 직렬화 — 바꾸는 중이면 끝난 뒤 값을 본다). */
async function advertiserPayoutLocked(client, sheetId, tabName) {
  return (await payoutModeLocked(client, sheetId, tabName)) === 'advertiser';
}
/** 잠금 안에서 다시 보는 입금 방식('ours'|'advertiser'|'split') — advertiserPayoutLocked 와 같은 공고·탭·FOR SHARE(결정 292). */
async function payoutModeLocked(client, sheetId, tabName) {
  const { rows: t } = await client.query(
    `SELECT transfer_bank FROM tab_configs WHERE sheet_id=$1 AND tab_name=$2 LIMIT 1 FOR SHARE`, [sheetId, tabName]);
  const { rows: c } = await client.query(
    `SELECT transfer_bank FROM recruit_campaigns WHERE linked_sheet_id=$1 AND linked_tab_name=$2
      ORDER BY created_at DESC LIMIT 1 FOR SHARE`, [sheetId, tabName]);
  return payoutModeFrom(c[0] && c[0].transfer_bank, t[0] && t[0].transfer_bank).mode;
}

/**
 * 업체 화면에 보여줄 송금 계좌 — **우리가 입금할 때 쓰는 바로 그 계좌**(listPaymentTargets 판정 단일 출처:
 * 구매양식 → 리뷰어가 고친 계좌 → 직원이 고친 계좌, 마지막 값 우선 · 결정 157·231·233). 시트에 처음 적힌 계좌를
 * 따로 읽으면 "고쳤는데 옛 계좌로 이체"(2026-10-13 사고)가 업체 쪽에서 다시 난다.
 * ★ 대상 = 그 작업의 **모든 참여 줄**(사용자 요청 2026-10-15 — 리뷰 등록·입금 여부와 상관없이 상시 공개 · 종전 "리뷰 제출 + 미입금만"을 바꿈).
 * @returns {Promise<Map<number,{bank:string,account:string,holder:string}>>} rowIndex(seq) → 계좌
 */
async function advertiserPayoutAccounts({ sheetId, tabName } = {}) {
  const map = new Map();
  if (!sheetId || !tabName) return map;
  const { items } = await listPaymentTargets({ sheetId, tabName, includeFinished: true, includeAdvertiserPaid: true, accountsForAllRows: true });
  for (const it of items || []) {
    if (it.sheetId !== sheetId || it.tabName !== tabName) continue;
    map.set(Number(it.rowIndex), {
      bank: it.bankOfficial || it.bankName || '',
      account: it.bankAccount || '',
      holder: it.accountHolder || '',
      phone8: it.phone8 || '',                          // 화면 줄과 명의까지 맞을 때만 싣는다(trackB.workdeskTab)
      failed: Number(it.failedAccountCount || 0) > 0,   // 결정 231 — 이 계좌로 이미 이체 실패
    });
  }
  return map;
}

/**
 * 탭 메타 — 표시명(리뷰어 노출 규칙과 동일, 시트제목 미사용) + **탭 단위 이체설정** + 작업오더 물건비.
 *
 * ★ 이체설정(`transfer_bank`·`deposit_name`)은 **이미 있는 컬럼**이다(001 스키마, 관리자 대시보드
 *   탭설정 팝오버가 채운다) — 마이그레이션 없이 그대로 읽는다.
 * ★ 작업오더 물건비를 **탭 기준**으로도 읽는 이유: `_loadCampaigns` 의 LATERAL 은 공고를 거치므로
 *   공고가 없는 작업은 자동판정까지 통째로 죽는다. 같은 조인이라 쿼리 순증은 0.
 */
/* 결정 495 — 리뷰작성일 재료 = 작업표 「리뷰제출」 칸 글자(리뷰어가 제출하면 서버가 KST `M/D HH:MM` 로 찍는 칸).
   칸 이름은 줄마다 `review_index.submit_col` 이 가리키고, 값은 작업보드 줄(campaign_participants.row_json)을 먼저·없으면 장부(review_index.row_json).
   ★ 표시 전용 + fail-soft — 조회가 실패해도 입금 목록은 그대로(빈 맵 = 화면이 「-」). 후보 SQL 에는 손대지 않는다. */
function _reviewCellKey(r) { return [String(r.sheetId), String(r.tabName), Number(r.rowIndex)].join('\t'); }
async function _loadReviewSubmitCells(rows) {
  const out = new Map();
  const targets = (rows || []).filter(r => r && r.sheetId && r.tabName && Number.isInteger(Number(r.rowIndex)))
    .map(r => ({ sheetId: String(r.sheetId), tabName: String(r.tabName), rowIndex: Number(r.rowIndex) }));
  if (!targets.length) return out;
  try {
    const { rows: got } = await _db().query(
      `WITH targets AS (
         SELECT * FROM jsonb_to_recordset($1::jsonb) AS x("sheetId" text, "tabName" text, "rowIndex" integer)
       )
       SELECT t."sheetId", t."tabName", t."rowIndex",
              COALESCE(NULLIF(btrim(cp.row_json ->> ix.submit_col), ''), NULLIF(btrim(ix.row_json ->> ix.submit_col), ''), '') AS "cell"
         FROM targets t
         LEFT JOIN LATERAL (
           SELECT i.submit_col, i.row_json FROM review_index i
            WHERE i.sheet_id = t."sheetId" AND i.tab_name = t."tabName" AND i.row_index = t."rowIndex"
            ORDER BY i.built_at DESC NULLS LAST LIMIT 1
         ) ix ON TRUE
         LEFT JOIN LATERAL (
           SELECT p.row_json FROM campaign_participants p
            WHERE p.sheet_id = t."sheetId" AND p.tab_name = t."tabName" AND p.seq = t."rowIndex"
              AND p.deleted_at IS NULL AND p.active = TRUE
            ORDER BY p.updated_at DESC, p.id DESC LIMIT 1
         ) cp ON TRUE`,
      [JSON.stringify(targets)]);
    for (const g of got || []) out.set(_reviewCellKey(g), String(g.cell || ''));
  } catch (e) {
    console.warn('[payment] 리뷰작성일 재료 조회 실패(표시만 비움):', e && e.message);
  }
  return out;
}

async function _loadTabMeta(sheetIds, tabNames) {
  const map = {};
  try {
    const { rows } = await _db().query(
      `SELECT tc.sheet_id AS "sheetId", tc.tab_name AS "tabName",
              COALESCE(NULLIF(btrim(tc.display_name),''), tc.tab_name) AS "label",
              tc.manager AS "manager",
              tc.transfer_bank AS "transferBank", tc.deposit_name AS "depositName",
              tc.review_fee AS "reviewFee",
              tc.tab_gid AS "tabGid", tc.sheetless AS "sheetless",
              tc.work_kind AS "workKind",
              wo.goods_cost_type AS "goodsCostType",
              wo.id AS "workOrderId", wo.pay_amount AS "workOrderPayAmount", wo.product_options_json AS "workOrderOptionsJson",
              -- ★ 담당자 판정 원천 = 인트라넷 작업담당(065) 하나뿐
              --   (담당AE 실명 칸은 여기서 읽지 않는다 — 065 이전 사고 자리)
              wo.work_manager AS "orderWorkManager"
         FROM tab_configs tc
         LEFT JOIN LATERAL (
              SELECT w.id, w.pay_amount, w.product_options_json, w.goods_cost_type, w.work_manager FROM work_orders w
               WHERE w.deleted_at IS NULL
                 AND w.linked_tab_sheet_id = tc.sheet_id
                 AND w.linked_tab_name = tc.tab_name
               ORDER BY w.created_at DESC LIMIT 1) wo ON TRUE
        WHERE tc.sheet_id = ANY($1) AND tc.tab_name = ANY($2)`,
      [sheetIds, tabNames]);
    for (const t of rows) {
      const mgr = resolveWorkManager({ orderWorkManager: t.orderWorkManager, tabManager: t.manager });
      map[t.sheetId + '||' + t.tabName] = {
        label: t.label, manager: mgr.manager, managerSource: mgr.managerSource,
        transferBank: t.transferBank || '', depositName: t.depositName || '',
        // ★ 리뷰비는 **NULL(미설정)과 0(무상 지정)을 구분**한다 — `|| 0` 으로 접으면
        //   미설정이 조용히 0원이 되어 공고 값이 있는데도 탭 폴백이 이긴 것처럼 보인다.
        reviewFee: (t.reviewFee == null || t.reviewFee === '') ? null : Number(t.reviewFee),
        goodsCostType: t.goodsCostType || '',
        workKind: t.workKind || '',
        workOrder: _workOrderPayOf(t),   // 결정 376 — 연결 리뷰오더 결제금액(없으면 null)
        sheetless: t.sheetless === true,
        tabGid: String(t.tabGid == null ? '' : t.tabGid),
        sheetUrl: tabSheetUrl({ sheetId: t.sheetId, tabGid: t.tabGid }),
      };
    }
  } catch (e) {
    logger.warn('[payment] 탭 메타 조회 실패(탭명 사용): ' + e.message);
    // 결정 247 — 탭 설정의 업체입금을 모르게 됐다는 표시(대상 계산이 전 건 보류로 접는다). 열거되지 않게 둔다.
    Object.defineProperty(map, 'failed', { value: true, enumerable: false });
  }
  return map;
}

/**
 * 그 탭을 여는 구글시트 링크(없으면 빈 문자열).
 *
 * ★★ **이관된 작업(sheetless)도 링크를 만든다 (사용자 확정 2026-08-10)** — 초도 보완에는
 *   아직 구글시트를 봐야 하는 값(결제금액 칸 등)이 있다. 시스템 표가 진실원본이라는 사실은
 *   **링크를 막는 근거가 아니라 경고문의 근거**다 → 화면이 "편집하지 말고 참고만" 팝업을
 *   띄운 뒤 연다(`sheetless` 플래그는 그 경고 조건으로만 쓴다).
 * ★★ **열 시트가 애초에 없는 경우만 빈 값** = 시스템이 만든 가상 시트ID(`wt_…`).
 *   구글 URL 로 조립하면 **죽은 링크**가 된다(반영 점검 `_gidOut` 과 같은 규율: 빈 링크 > 죽은 링크).
 *   판정은 `sheetlessAccept.isVirtualSheetId` 단일 출처(사본 금지) — 이 접두는 스코프 게이트가
 *   아니라 **표시용 판정**이라 여기 쓰는 것이 맞다(게이트는 여전히 `tab_configs.sheetless`).
 * ★ gid 를 알면 그 탭까지 열고, 모르면 시트만 연다("열리는데 엉뚱한 탭"보다 정직하다).
 */
function tabSheetUrl({ sheetId, tabGid }) {
  const id = String(sheetId == null ? '' : sheetId).trim();
  if (!id || isVirtualSheetId(id)) return '';
  const base = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(id)}/edit`;
  const gid = String(tabGid == null ? '' : tabGid).trim();
  return gid ? `${base}#gid=${encodeURIComponent(gid)}` : base;
}

/* ══════════════════════════════════════════════════════════
   2) 회차 생성 (= 다운로드 · 잠금)
   ══════════════════════════════════════════════════════════ */

/**
 * 선택한 건들을 한 회차로 묶어 잠근다.
 * @param {object} p { bank, rows:[{sheetId,tabName,rowIndex}], by }
 * @returns {{ok:boolean, batch?:object, items?:Array, error?:string, skipped?:Array}}
 *
 * ★ 단일 트랜잭션. 부분유니크(uq_payment_items_active) 위반(23505)은
 *   "그 사이 다른 담당자가 먼저 담았다"는 뜻이라 **그 건만 건너뛰고** 나머지는 진행한다
 *   (전체 실패로 만들면 매번 처음부터 다시 골라야 한다).
 */
async function createBatch({ bank, rows, by, directLines }) {
  if (!BANK_LABEL[bank]) return { ok: false, error: '이체 은행이 올바르지 않습니다.' };
  const want = Array.isArray(rows) ? rows : [];
  const wantDirect = Array.isArray(directLines) ? directLines : [];
  if (!want.length && !wantDirect.length) return { ok: false, error: '선택된 건이 없습니다.' };
  /* ★★ 결정 455 — 직접 추가 줄: 리뷰웹 밖 작업은 케이뱅크·하나은행, 결제금액 차액·반품·보상은 케이뱅크 회차에만.
       요청 모양은 여기서 한 번에 검증한다 — 하나라도 틀리면 회차를 만들지 않는다(보통 줄처럼 조용히 건너뛰지 않는다). */
  const directSvc = require('./paymentDirectLines.service');
  let direct = [];
  if (wantDirect.length) {
    // 결제금액 차액·반품·보상은 케이뱅크만(parseDirectLine 이 막는다) · 리뷰웹 밖 작업은 케이뱅크·하나은행 모두(인트라넷 선지급 줄 연결은 케이뱅크만)
    await _bankOv.ensureBankOverrides();   // 은행 이름 판정(resolveBank)이 화면에서 고친 표기를 보게
    try { direct = directSvc.parseDirectLines(wantDirect, { bank }); }
    catch (e) { if (e instanceof directSvc.DirectLineError) return { ok: false, code: e.code, error: e.message, directIndex: e.index }; throw e; }
  }

  // 화면 값은 신뢰하지 않는다 — 대상 목록을 서버에서 다시 계산해 교집합만 담는다.
  // ★ 마감 작업도 포함해 계산한다 — 화면에서 펼쳐 고른 건을 '대상 아님'으로 튕기지 않게.
  // ★ 업체 직접 입금 작업도 포함해 계산한다 — 담지 않되 '대상 아님'이 아니라 그 사유(advertiser_pays)로 말한다(결정 247).
  const fresh = want.length ? (await listPaymentTargets({ includeFinished: true, includeAdvertiserPaid: true })).items : [];
  const freshMap = new Map(fresh.map(it => [it.sheetId + '||' + it.tabName + '||' + it.rowIndex, it]));

  const picked = [];
  const skipped = [];
  for (const w of want) {
    const k = String(w.sheetId) + '||' + String(w.tabName) + '||' + String(w.rowIndex);
    const it = freshMap.get(k);
    if (!it) { skipped.push({ key: k, reason: 'not_target' }); continue; }
    if (!it.payable) { skipped.push({ key: k, reason: it.issues[0] || 'blocked' }); continue; }
    if (it.bank !== bank) { skipped.push({ key: k, reason: 'other_bank' }); continue; }
    /* ★★ 관리자가 화면에서 본 송금 계좌로 묶는다(결정 233 · Codex 보안 리뷰 P1) — 목록을 띄운 뒤 누군가 작업보드
         계좌 칸을 바꾸면, 다시 계산한 대상은 관리자가 **본 적 없는 계좌**가 된다. 화면이 보낸 지문(payoutFp)과 다르면
         회차를 통째로 만들지 않는다(fail-closed — 일부만 빼면 "받았다"고 착각한다). 지문이 없는 옛 화면은 종전대로. */
    if (w.payoutFp != null && String(w.payoutFp) !== String(it.payoutFp || '')) {
      skipped.push({ key: k, reason: 'account_changed' }); continue;
    }
    /* ★★ 결정 292 — 관리자가 본 입금 방식(=금액 구성)으로 묶는다. 화면을 띄운 뒤 누가 「제품비 업체」를 끄면 다시 계산한 금액은
         제품비+리뷰비가 되어, 업체도 제품비를 보내는데 우리도 보내게 된다(되돌릴 수 없다). 다르면 회차를 통째로 만들지 않는다. */
    // 지금 split 인 건은 화면 값이 **반드시** 있어야 한다 — 이 값을 모르는 옛 화면(캐시)은 리뷰비만 보는지 확인하지 못했다(레드팀).
    if ((w.payoutMode != null || it.payoutMode === 'split') && String(w.payoutMode == null ? '' : w.payoutMode) !== String(it.payoutMode || '')) {
      skipped.push({ key: k, reason: 'payout_mode_changed' }); continue;
    }
    /* ★★ 결정 512 — 관리자가 본 블로그 빠른 포스팅 추가금으로 묶는다. 화면을 띄운 뒤 구간표·날짜 기준이 달라져 다시 계산한 금액이 달라졌으면 회차를 통째로 만들지 않는다
         (일부만 빼면 「받았다」고 착각한다 · 이미 보낸 돈은 되돌릴 수 없다). 추가금이 있는 줄은 화면 값이 **반드시** 있어야 한다 — 이 값을 모르는 옛 화면(캐시)은
         금액 구성을 몰랐다. 추가금이 없는 줄(블로그 아닌 줄 포함)은 키를 안 보내도 그대로 통과(종전 동작). */
    {
      const itBonus = Number(it.feeBonus) || 0;
      if ((w.blogBonus != null || itBonus > 0) && Number(w.blogBonus == null ? 0 : w.blogBonus) !== itBonus) {
        skipped.push({ key: k, reason: 'blog_bonus_changed' }); continue;
      }
    }
    picked.push(it);
  }
  if (skipped.some(s => s.reason === 'blog_bonus_changed')) {
    return { ok: false, error: '화면을 연 뒤 블로그 빠른 포스팅 추가금이 달라진 건이 있습니다 — 새로고침해서 금액을 확인한 뒤 다시 받아 주세요.', skipped };
  }
  if (skipped.some(s => s.reason === 'account_changed')) {
    return { ok: false, error: '화면을 연 뒤 송금 계좌가 바뀐 건이 있습니다 — 새로고침해서 바뀐 계좌를 확인한 뒤 다시 받아 주세요.', skipped };
  }
  if (skipped.some(s => s.reason === 'payout_mode_changed')) {
    return { ok: false, error: '화면을 연 뒤 입금 방식(제품비를 누가 보내는지)이 바뀐 작업이 있습니다 — 새로고침해서 금액을 확인한 뒤 다시 받아 주세요.', skipped };
  }
  if (!picked.length && !direct.length) return { ok: false, error: '담을 수 있는 건이 없습니다.', skipped };

  const lifecycle=picked.some(it=>it.orderSubmissionId)?require('./dualChannelLifecycle.service'):null;
  const scope=lifecycle?await lifecycle.discoverDualScope(pool,picked.map(it=>({sheetId:it.sheetId,tabName:it.tabName}))):null;
  const client = await pool.connect();
  try {
    await client.query(scope?'BEGIN ISOLATION LEVEL SERIALIZABLE':'BEGIN');
    if(scope){await lifecycle.lockDualScopeInTx(client,scope);await lifecycle.assertDualProvenanceUnchanged(client,scope);}
    const { rows: [batch] } = await client.query(
      `INSERT INTO payment_batches (bank, created_by) VALUES ($1, $2) RETURNING *`, [bank, by || '']);

    const saved = [];
    for (const it of picked) {
      // 건별 SAVEPOINT — 23505(다른 담당자가 먼저 담음)는 그 건만 건너뛴다.
      await client.query('SAVEPOINT sp_item');
      try {

        if(it.orderSubmissionId){
          const result=await require('./dualChannelPayout.service').evaluateOrderPayoutEligibility(client,{target:it,lockedContext:{lock:true}});
          if(!result.eligible || result.fingerprint!==it.eligibilityFingerprint)throw Object.assign(new Error('입금 대상이 바뀌었습니다. 새로고침 후 다시 확인해 주세요.'),{code:'dual_eligibility_changed'});
        }
        // Serialize with manual closure; a stale payment list cannot enqueue a closed row.
        const { rows: lockRows } = await client.query(`SELECT id, row_json ->> COALESCE(submit_col2, '') AS "paidCell", submit_col2 AS "paidCol"
            FROM campaign_participants
          WHERE sheet_id=$1 AND tab_name=$2 AND seq=$3 AND active=TRUE AND deleted_at IS NULL FOR UPDATE`,
        [it.sheetId, it.tabName, it.rowIndex]);
        /* ★★ 결정 247 — 잠근 줄에서 **다시** 본다(대상 목록은 잠그기 전에 계산했다):
             ① 그 사이 업체 직접 입금으로 바뀐 작업 ② 작업표 입금 칸에 이미 날짜가 있는 줄(업체가 기록했는데 장부 재생성이
             밀려 review_index 가 아직 미입금인 경우 — 그대로 담으면 업체와 우리가 둘 다 보낸다). 걸리면 그 건만 건너뛴다. */
        // FOR SHARE — 공고 수정·탭 이체설정 저장과 직렬화한다(업체입금으로 바꾸는 중이면 끝난 뒤 값을 본다).
        const lateMode = await payoutModeLocked(client, it.sheetId, it.tabName);
        /* ★ 결정 292 — ③ 대상 계산 뒤 입금 방식이 바뀌었으면(제품비 업체 ↔ 우리) 금액 구성이 달라졌다 → 그 건만 건너뛴다.
             ④ split 의 입금 칸은 **업체가 보낸 제품비** 기록이라 우리 리뷰비의 "이미 입금" 근거가 아니다(그 검사를 건너뛴다). */
        const lockedPaid = lockRows[0] ? String(lockRows[0].paidCell == null ? '' : lockRows[0].paidCell).trim() : '';
        /* ★ Codex PR #1699 — split 이라도 잠근 뒤 입금 칸에 값이 있으면 **업체가 넣은 제품비 기록인지** 다시 본다(대상 SQL 과 같은 판정).
             목록 계산과 잠금 사이에 직원이 [💰 입금수정]으로 "이미 보낸 돈"을 적었으면 그 줄은 already_paid 로 건너뛴다. */
        let advEntered = false;
        if (lateMode === 'split' && lockedPaid) {
          const { rows: ae } = await client.query(
            `SELECT 1 FROM campaign_participants cp
               JOIN participant_edits pe
                 ON pe.sheet_id = cp.sheet_id AND pe.tab_name = cp.tab_name
                AND ((pe.anchor_type = 'order' AND cp.order_submission_id::text = pe.anchor_value)
                  OR (pe.anchor_type = 'manual' AND cp.id::text = pe.anchor_value)
                  OR (pe.anchor_type = 'identity' AND cp.identity_key = pe.anchor_value))
              WHERE cp.id = $1 AND pe.field = 'col:' || $2 AND pe.reverted_at IS NULL
                AND left(pe.created_by, 3) = '업체#' AND btrim(COALESCE(pe.value_text, '')) = $3 LIMIT 1`,
            [lockRows[0].id, String(lockRows[0].paidCol || ''), lockedPaid]);
          advEntered = ae.length > 0;
        }
        const lateReason = lateMode === 'advertiser' ? 'advertiser_pays'
          : lateMode !== (it.payoutMode || 'ours') ? 'payout_mode_changed'
          : (lockedPaid && !(lateMode === 'split' && advEntered)) ? 'already_paid' : '';
        if (lateReason) {
          await client.query('RELEASE SAVEPOINT sp_item');
          skipped.push({ key: it.sheetId + '||' + it.tabName + '||' + it.rowIndex, reason: lateReason });
          continue;
        }
        const closed = await client.query(`SELECT 1 FROM review_closed_targets
          WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3`, [it.sheetId, it.tabName, it.rowIndex]);
        if (closed.rows.length) {
          await client.query('RELEASE SAVEPOINT sp_item');
          skipped.push({ key: it.sheetId + '||' + it.tabName + '||' + it.rowIndex, reason: 'closed_no_review' });
          continue;
        }
        /* ★ 결정 572 — 대상 계산 뒤(잠그기 전)에 직원이 리뷰를 삭제했을 수 있다. 잠근 뒤 장부를 다시 읽어 **명시적 FALSE** 면 뺀다.
             장부 줄이 없으면 종전 동작. 삭제는 참여 줄을 잠그고 하므로 위 FOR UPDATE 와 줄을 선다.
             동시진행 주문 건은 위에서 잠근 채 자격을 다시 계산하고 삭제 대상도 아니다. */
        const { rows: reviewRows } = it.orderSubmissionId ? { rows: [] } : await client.query(`SELECT is_submitted FROM review_index
          WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3`, [it.sheetId, it.tabName, it.rowIndex]);
        if (reviewRows.some(r => r.is_submitted === false)) {
          await client.query('RELEASE SAVEPOINT sp_item');
          skipped.push({ key: it.sheetId + '||' + it.tabName + '||' + it.rowIndex, reason: 'review_removed' });
          continue;
        }
        const { rows: [row] } = await client.query(
          `INSERT INTO payment_batch_items
             (batch_id, sheet_id, tab_name, row_index, campaign_id, reviewer_name, phone8,
              owner_reviewer_id, participant_identity_id,
              bank_name, bank_code, bank_account, account_holder,
              account_reviewer_id, account_source, account_sub_phone8, account_fingerprint, account_snapshot_fingerprint,
              product_price, review_fee, amount, transfer_memo, is_qna, zero_price_purchase${it.orderSubmissionId?', order_submission_id, eligibility_fingerprint':''})
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24${it.orderSubmissionId?',$25,$26':''}) RETURNING *`,
          [batch.id, it.sheetId, it.tabName, it.rowIndex, it.campaignId, it.reviewerName, it.phone8,
           it.ownerReviewerId || null, it.participantIdentityId || null,
           it.bankName, it.bankCode, it.bankAccount, it.accountHolder,
           it.accountRef && it.accountRef.reviewerId || null,
           // ★ 'sub' 은 **등록된 명의**(subPhone8)를 가리킬 때만 — 없으면 값은 소유자 본계좌이므로
           //   'self' 로 박제해야 다음 대조(reconcileAccountSnapshots)가 같은 곳을 본다.
           it.accountRef ? (it.accountRef.subPhone8 ? 'sub' : 'self') : null,
           it.accountRef && it.accountRef.subPhone8 || null, accountFingerprint(it.bankAccount), snapshotFingerprint(it.bankName, it.bankAccount, it.accountHolder),
           // 결정 292 — 리뷰비만 보내는 건은 제품비 0 으로 박제(인트라넷 페이백 장부가 "돌려준 상품값"으로 읽지 않게 · isFeeOnlyItem 판별 근거)
           // 결정 321 4단계 — Q&A 는 제품비 0 · is_qna 표시(서버가 다시 계산한 대상값 — 화면 값을 믿지 않는다)
           // 결정 376 — 0원 구매 표시는 서버가 다시 계산한 값이고, 모양(제품비 0 · 금액 = 리뷰비)이 맞을 때만 박제(어긋나면 FALSE = 종전 판정)
           (it.goodsByAdvertiser || it.isQna) ? 0 : it.productPrice, it.reviewFee, it.amount, it.transferMemo, it.isQna === true,
           // 결정 411 — 예약리뷰 무료체험형도 같은 표시(리뷰어가 0원을 낸 방문 · 리뷰비만이 정상인 항목 — 판정은 bookingPayoutOf · 모양 확인은 그대로)
           // 결정 437 — 영수증리뷰도 같은 표시(매장 비용은 업체 부담 · 리뷰비만이 정상인 항목 — 판정은 receiptPayoutOf · 모양 확인은 그대로)
           (it.zeroPricePurchase === true || it.bookingFree === true || it.receiptFree === true) && Number(it.productPrice) === 0 && Number(it.amount) === Number(it.reviewFee),...(it.orderSubmissionId?[it.orderSubmissionId,it.eligibilityFingerprint]:[])]);
        await client.query('RELEASE SAVEPOINT sp_item');
        saved.push({ ...it, id: row.id, ...((it.goodsByAdvertiser || it.isQna) ? { productPrice: 0 } : {}) });
      } catch (e) {
        await client.query('ROLLBACK TO SAVEPOINT sp_item');
        if (e && e.code === '23505') skipped.push({ key: it.sheetId + '||' + it.tabName + '||' + it.rowIndex, reason: 'already_locked' });
        else throw e;
      }
    }
    /* ★★ 결정 455 — 직접 추가 줄은 보통 줄 뒤에 **같은 트랜잭션**으로 넣는다(줄 잠금·작업보드 입금칸은 건드리지 않는다).
         하나라도 거부되면(연결 줄이 입금 완료가 아님 · 같은 줄 중복 · 계좌 칸 직접 입력 …) 회차 전체를 되돌린다. */
    let directSaved = [];
    if (direct.length) {
      try { directSaved = await directSvc.insertDirectLines(client, batch.id, direct); }
      catch (e) {
        if (!(e instanceof directSvc.DirectLineError)) throw e;
        await client.query('ROLLBACK');
        return { ok: false, code: e.code, error: e.message, directIndex: e.index, ...(e.indexes ? { directIndexes: e.indexes } : {}), ...(e.needsConfirm ? { needsConfirm: true } : {}), skipped };
      }
    }
    if (!saved.length && !directSaved.length) {
      await client.query('ROLLBACK');
      return { ok: false, error: '담을 수 있는 건이 없습니다(이미 다른 대량이체에 포함).', skipped };
    }
    const total = saved.reduce((a, b) => a + b.amount, 0) + directSaved.reduce((a, b) => a + Number(b.amount), 0);
    const { rows: [updated] } = await client.query(
      `UPDATE payment_batches SET item_count = $2, total_amount = $3 WHERE id = $1 RETURNING *`,
      [batch.id, saved.length + directSaved.length, total]);
    await client.query('COMMIT');
    return { ok: true, batch: _batchView(updated), items: saved, skipped,
      directItems: directSaved.map(r => ({ id: r.id, kind: r.direct_kind, amount: Number(r.amount) })) };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

/** 회차 취소 — 잠금 해제(항목 cancelled). 이미 반영된 회차는 취소 불가. */
async function cancelBatch(batchId, by) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [b] } = await client.query(
      `SELECT * FROM payment_batches WHERE id = $1 FOR UPDATE`, [batchId]);
    if (!b) { await client.query('ROLLBACK'); return { ok: false, error: '대량이체를 찾을 수 없습니다.' }; }
    if (paymentProof.isHistoryOnlyKey(b.historical_key)) {
      await client.query('ROLLBACK');
      return { ok: false, code: 'history_only', error: '과거 입금 기록은 취소하거나 잠금을 풀 수 없습니다.' };
    }
    if (b.status === 'cancelled') { await client.query('ROLLBACK'); return { ok: false, error: '이미 취소된 대량이체입니다.' }; }
    if (b.status === 'applied') { await client.query('ROLLBACK'); return { ok: false, error: '이미 이체결과가 반영된 대량이체는 취소할 수 없습니다.' }; }
    // 입금 기록된 항목이 하나라도 있으면 취소 금지(M2 대비 안전장치)
    const { rows: [{ n }] } = await client.query(
      `SELECT COUNT(*)::int AS n FROM payment_batch_items WHERE batch_id = $1 AND status = 'paid'`, [batchId]);
    if (n > 0) { await client.query('ROLLBACK'); return { ok: false, error: '입금 완료된 건이 포함되어 취소할 수 없습니다.' }; }

    await client.query(
      `UPDATE payment_batch_items SET status = 'cancelled' WHERE batch_id = $1 AND status = 'pending'`, [batchId]);
    const { rows: [updated] } = await client.query(
      `UPDATE payment_batches SET status = 'cancelled', cancelled_at = NOW(), cancelled_by = $2
        WHERE id = $1 RETURNING *`, [batchId, by || '']);
    await client.query('COMMIT');
    return { ok: true, batch: _batchView(updated) };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

/** 회차 목록 */
async function listBatches(limit = 50) {
  const { rows } = await _db().query(
    `SELECT b.*,
            (SELECT COUNT(*)::int FROM payment_batch_items i WHERE i.batch_id = b.id AND i.status = 'paid')   AS paid_count,
            (SELECT COUNT(*)::int FROM payment_batch_items i WHERE i.batch_id = b.id AND i.status = 'failed') AS failed_count,
            (SELECT COUNT(*)::int FROM payment_batch_items i WHERE i.batch_id = b.id AND i.status = 'pending') AS pending_count,
            -- 결정 320 — 기록 전용(과거 이체) 회차는 만든 시각이 아니라 실제 이체 시각을 보여 준다(은행 증빙 시각 = 항목 paid_at)
            (SELECT MIN(i.paid_at) FROM payment_batch_items i WHERE i.batch_id = b.id AND i.status = 'paid') AS first_paid_at,
            ru.id AS result_upload_id, ru.file_name AS result_file_name, ru.row_count AS result_row_count,
            ru.success_count AS result_success_count, ru.failed_count AS result_failed_count,
            ru.applied_count AS result_applied_count, ru.applied AS result_applied,
            ru.uploaded_at AS result_uploaded_at, ru.applied_at AS result_applied_at,
            (ru.file_blob IS NOT NULL) AS result_has_file, ru.summary AS result_summary,
            -- 결정 317 — 이미 처리한 미확인 줄(작업 대조 승인·중복 · 「리뷰웹 밖 작업」 표시)은 미확인 건수에서 뺀다
            ARRAY(SELECT r.result_seq FROM unconfirmed_transfer_reviews r WHERE r.upload_id = ru.id
                  UNION SELECT e.result_seq FROM external_work_transfers e
                   WHERE e.file_sha256 = COALESCE(ru.file_sha256, encode(sha256(ru.file_blob), 'hex'))) AS result_resolved_seqs,
            COALESCE(ru.file_sha256, encode(sha256(ru.file_blob), 'hex')) AS result_sha,
            -- 결정 317 — 표시만 남은 대량이체도 되돌리기 창을 열 수 있게(Codex P2)
            (SELECT COUNT(*)::int FROM external_work_transfers e
              WHERE e.file_sha256 = COALESCE(ru.file_sha256, encode(sha256(ru.file_blob), 'hex'))) AS result_external_count
       FROM payment_batches b
       LEFT JOIN LATERAL (
         SELECT id, file_name, row_count, success_count, failed_count, applied_count, applied,
                uploaded_at, applied_at, file_blob, summary, file_sha256
           FROM payment_result_uploads WHERE batch_id = b.id
          -- 실제 반영 이력은 이후의 단순 미리보기보다 우선한다.
          ORDER BY (applied = TRUE) DESC, applied_at DESC NULLS LAST, uploaded_at DESC, id DESC LIMIT 1
       ) ru ON TRUE
       ORDER BY b.created_at DESC LIMIT $1`, [Math.min(200, Math.max(1, limit))]);
  // 결정 550 — 중복입금 회수를 요청한 이체도 미확인 건수에서 뺀다(읽기만 · 취소하면 다시 센다)
  // 이 조회가 실패해도 회차 목록은 연다 — 「빼지 않음」으로 넘기고 경고만 남긴다.
  let hidden = new Map();
  try {
    hidden = await require('../utils/paymentRefundHidden').hiddenResultSeqs(rows.map(r => ({
      id: r.result_upload_id, sha: r.result_sha,
      rows: r.result_summary && r.result_summary.preview && r.result_summary.preview.unmatchedResults,
    })), _db());
  } catch (e) { logger.warn(`[payment] 회수 요청 이체 조회 실패 — 미확인 건수에서 빼지 않음: ${e.message}`); }
  return rows.map(r => _batchView(hidden.has(r.result_upload_id)
    ? { ...r, result_resolved_seqs: [...(r.result_resolved_seqs || []), ...hidden.get(r.result_upload_id)] } : r));
}

/** 회차 상세(항목 포함) */
async function getBatch(batchId, { db = pool, lock = false } = {}) {
  const { rows: [b] } = await db.query(
    `SELECT * FROM payment_batches WHERE id = $1${lock ? ' FOR UPDATE' : ''}`,
    [batchId]
  );
  if (!b) return null;
  const { rows: items } = await db.query(
    `SELECT * FROM payment_batch_items WHERE batch_id = $1 ORDER BY created_at, id`, [batchId]);
  return { batch: _batchView(b), items };
}

/** 재다운로드 이력 기록(사용자 확정: 재다운로드도 이력에 남는다) */
async function markDownloaded(batchId, by, { db = pool } = {}) {
  const { rows: [batch] } = await db.query(
    `SELECT historical_key FROM payment_batches WHERE id = $1${db !== pool ? ' FOR UPDATE' : ''}`, [batchId]);
  if (batch && paymentProof.isHistoryOnlyKey(batch.historical_key)) {
    const error = new Error('과거 입금 기록은 이체 파일을 만들 수 없습니다.');
    error.code = 'history_only';
    throw error;
  }
  await db.query(
    `UPDATE payment_batches
        SET download_count = download_count + 1, last_downloaded_at = NOW(), last_downloaded_by = $2
      WHERE id = $1`, [batchId, by || '']);
}

async function checkBatchAccountSnapshots({ batch, items }, { db = pool } = {}) {
  const guarded = (items || []).filter(i => i.account_reviewer_id && i.account_source);
  if (!guarded.length) return { ok: true, mismatches: [], unverifiable: (items || []).length };
  const ids = [...new Set(guarded.map(i => String(i.account_reviewer_id)))];
  const { rows } = await db.query(
    `SELECT id AS "reviewerId", bank_name AS "bankName", bank_account AS "bankAccount", account_holder AS "accountHolder", sub_accounts AS "subAccounts"
       FROM reviewers WHERE id::text = ANY($1::text[])`, [ids]);
  const byId = new Map(rows.map(r => [String(r.reviewerId), r]));
  return reconcileAccountSnapshots(guarded, byId);
}

/** 최초 이체파일 생성 직전, 회차 생성 후 바뀐 영수증 검수 상태를 현재 원장으로 다시 확인한다. */
async function checkBatchReceiptEligibility({ items } = {}, { db = pool, lock = false, lockedScope } = {}) {
  const dual=await require('./dualChannelPayout.service').checkBatchDualEligibility({items},{db,lock,lockedScope});
  // ★ 결정 455 — 직접 추가 줄은 작업표 줄이 아니다(줄 번호 없음 · 현금영수증·동시진행 줄 판정 대상이 아님)
  const live = (items || []).filter(item => item.status !== 'cancelled' && !item.order_submission_id && !item.direct_kind);
  const coords = live.map(item => ({
    sheetId: item.sheet_id, tabName: item.tab_name, rowIndex: item.row_index,
  }));
  const eligible = await filterReceiptEligiblePaymentRows(db, coords, { lock });
  const allowed = new Set(eligible.map(item => `${item.sheetId}\u0000${item.tabName}\u0000${item.rowIndex}`));
  const blocked = live.filter(item => !allowed.has(`${item.sheet_id}\u0000${item.tab_name}\u0000${item.row_index}`));
  // ★★ 결정 349 ④ — 이미 만든 회차의 보통 항목이 동시진행 작업표 줄이면 다운로드에서도 막는다(판정 실패도 막음).
  const incomplete = await require('./dualChannelPayout.service').dualBundleIncompleteRows(db,
    live.map(item => ({ sheetId: item.sheet_id, tabName: item.tab_name, rowIndex: item.row_index })));
  const dualPlain = live.filter(item => incomplete.has(`${item.sheet_id}\u0000${item.tab_name}\u0000${Number(item.row_index)}`));
  /* ★★ 결정 516 — 회차를 만든 뒤에 자동 반려가 걸린 건도 첫 다운로드에서 막는다(판정 실패는 던져 막는다 = fail-closed). */
  const photoHeldKeys = await require('./photoUseCheck.service').holdKeys(db, live.map(item => ({ sheetId: item.sheet_id, tabName: item.tab_name, rowIndex: item.row_index })));
  const photoHeld = live.filter(item => photoHeldKeys.has(require('./photoUseCheck.service').rowKey(item.sheet_id, item.tab_name, item.row_index)));
  /* ★★ 결정 523 — 회차를 만든 뒤 차단·허용 취소가 된 계좌도 첫 다운로드에서 막는다(동시진행 묶음 줄 포함 · 직접 추가 줄은 직원이 적은 줄이라 제외). */
  const acctRows = (items || []).filter(item => item.status !== 'cancelled' && !item.direct_kind);
  const acctHeldMap = await require('./accountBlock.service').holdMap(db, acctRows.map(item => ({
    sheetId: item.sheet_id, tabName: item.tab_name, rowIndex: item.row_index, bankAccount: item.bank_account,
    ownerReviewerId: item.owner_reviewer_id })));   // 소유자 기록 없는 옛 줄 — 입금 목록이 찾은 소유자로 「계속 참여 허용」을 똑같이 인정한다
  const acctHeld = acctRows.filter(item => acctHeldMap.has(require('./accountBlock.service').rowKey(item.sheet_id, item.tab_name, item.row_index)));
  return {
    ok: blocked.length === 0 && dual.ok && dualPlain.length === 0 && photoHeld.length === 0 && acctHeld.length === 0,
    blocked: [...blocked.map(item => ({ itemId: item.id, reviewerName: item.reviewer_name || '' })),...dual.blocked,
      ...acctHeld.map(item => ({ itemId: item.id, reviewerName: item.reviewer_name || '', reasons: ['account_blocked'] })),
      ...photoHeld.map(item => ({ itemId: item.id, reviewerName: item.reviewer_name || '', reasons: ['photo_unused_hold'] })),
      ...dualPlain.map(item => ({ itemId: item.id, reviewerName: item.reviewer_name || '',
        reasons: [incomplete.get(`${item.sheet_id}\u0000${item.tab_name}\u0000${Number(item.row_index)}`)] }))],
  };
}

function reconcileAccountSnapshots(items, ownersById) {
  const mismatches = [];
  let unverifiable = 0;
  for (const item of items || []) {
    const owner = ownersById.get(String(item.account_reviewer_id));
    let current = null;
    if (owner && item.account_source === 'self') {
      current = { reviewerId: owner.reviewerId, isSub: false, bankName: owner.bankName || '', bankAccount: owner.bankAccount || '', accountHolder: owner.accountHolder || '' };
    } else if (owner && item.account_source === 'sub') {
      const subs = Array.isArray(owner.subAccounts) ? owner.subAccounts : [];
      const sub = subs.find(s => String((s && s.phone) || '').replace(/[^0-9]/g, '').slice(-8) === String(item.account_sub_phone8 || ''));
      if (sub) current = { reviewerId: owner.reviewerId, isSub: true, subPhone8: item.account_sub_phone8 || '', bankName: sub.bankName || owner.bankName || '', bankAccount: sub.bankAccount || owner.bankAccount || '', accountHolder: sub.accountHolder || owner.accountHolder || '' };
    }
    const comparison = compareAccountSnapshot(item, current);
    if (comparison.state !== 'match') mismatches.push({ itemId: item.id, reviewerName: item.reviewer_name || '', accountTail: String(item.bank_account || '').replace(/[^0-9]/g, '').slice(-4) });
    if (comparison.state === 'unverifiable') unverifiable++;
  }
  return { ok: mismatches.length === 0, mismatches, unverifiable };
}

function _batchView(b) {
  const preview = b.result_summary && b.result_summary.preview;
  const resolved = new Set((b.result_resolved_seqs || []).map(Number));
  const unmatched = (Array.isArray(preview && preview.unmatchedResults) ? preview.unmatchedResults : [])
    .filter(x => !resolved.has(Number(x && x.seq)));
  const paidCount = b.paid_count == null ? undefined : Number(b.paid_count);
  const failedCount = b.failed_count == null ? undefined : Number(b.failed_count);
  const itemCount = Number(b.item_count || 0);
  // 미확인 이체는 이 회차 밖 결과다. 회차 성공/실패 수에 섞지 않고 별도로 보여 준다.
  const resultSuccessCount = Math.min(itemCount, Math.max(Number(b.result_success_count || 0), Number(paidCount || 0)));
  // 결과 파일이 있으면 성공으로 매칭되지 않은 회차 항목은 이체실패(결과없음)로 처리한다.
  // 결정 293: 통장 확정은 '확인 필요' 건(pending)을 남길 수 있다 — 그건 실패가 아니다(실제 실패 수만).
  const resultSource = (b.result_summary && b.result_summary.source === 'bank') ? 'bank' : 'file';
  // 결정 482 — 일부만 담긴 결과 파일: 파일에 없는 사람은 실패가 아니라 처리 전(pending)이다 → 「업로드 − 성공 = 실패」로 세지 않는다.
  const resultPartial = !!(b.result_summary && ((b.result_summary.apply && b.result_summary.apply.partial === true)
    || (preview && preview.summary && preview.summary.partial === true)));
  const resultFailedCount = b.result_upload_id && resultSource === 'file' && !resultPartial
    ? Math.max(Number(b.result_failed_count || 0), Number(failedCount || 0), Math.max(0, itemCount - resultSuccessCount))
    : Math.max(Number(b.result_failed_count || 0), Number(failedCount || 0));
  return {
    id: b.id, seq: Number(b.seq), bank: b.bank, bankLabel: BANK_LABEL[b.bank] || b.bank,
    historicalKey: b.historical_key || '', historyOnly: paymentProof.isHistoryOnlyKey(b.historical_key),
    // 결정 320 — 기록 전용 회차의 실제 이체 시각(목록 조회에서만 채운다 · 없으면 null → 화면은 만든 시각)
    transferredAt: paymentProof.isHistoryOnlyKey(b.historical_key) && b.first_paid_at ? b.first_paid_at : null,
    status: b.status, itemCount: b.item_count, totalAmount: Number(b.total_amount || 0),
    createdBy: b.created_by || '', createdAt: b.created_at,
    downloadCount: b.download_count, lastDownloadedAt: b.last_downloaded_at,
    lastDownloadedBy: b.last_downloaded_by || '',
    cancelledAt: b.cancelled_at, cancelledBy: b.cancelled_by || '',
    paidCount,
    failedCount,
    pendingCount: b.pending_count == null ? undefined : Number(b.pending_count),
    resultUploadId: b.result_upload_id || '',
    resultSource,
    resultPartial,
    resultFileName: b.result_file_name || '',
    resultRowCount: b.result_row_count == null ? undefined : Number(b.result_row_count),
    resultSuccessCount,
    resultFailedCount,
    resultUnconfirmedCount: unmatched.length,
    resultExternalCount: Number(b.result_external_count || 0),   // 결정 317 — 리뷰웹 밖 작업으로 표시한 줄 수
    resultAppliedCount: Math.max(Number(b.result_applied_count || 0), Number(paidCount || 0)),
    resultApplied: b.result_applied === true,
    boardRecordedCount: Number(b.board_recorded_count || 0),
    boardQueuedCount: Number(b.board_queued_count || 0),
    boardSkippedCount: Number(b.board_skipped_count || 0),
    boardFailedCount: Number(b.board_failed_count || 0),
    boardStamp: b.board_stamp || '',
    boardRecordedAt: b.board_recorded_at || null,
  };
}

/* ══════════════════════════════════════════════════════════
   3) 은행 서식 엑셀 생성
   ══════════════════════════════════════════════════════════ */


/**
 * 은행별 다건이체 등록 서식.
 * ★ 헤더·열 순서는 각 은행 **공식 양식 그대로**다(케이뱅크는 공유받은 원본 양식 기준).
 *   임의로 바꾸면 은행 사이트가 파일을 거부한다.
 *
 * ★★ **파일 형식이 은행마다 다르다(완화 금지 — 2026-08-19 실측 사고)**
 *   · 케이뱅크 = **.xlsx**(OOXML) — 종전 그대로.
 *   · 하나은행 = **.xls(BIFF8 · OLE2)** — 하나 기업뱅킹 다건이체 업로드가 xlsx 를
 *     `해당 파일은 엑셀파일이 아닙니다. 다시 올려주십시오.` 로 **통째로 거부**했다.
 *     엑셀로 열어 다시 저장한 정상 xlsx 도 같은 거부였다 = 우리 파일이 깨진 게 아니라
 *     그쪽이 **구형 형식만 읽는다**. 하나가 돌려주는 이체결과 파일도 실측상 OLE2 .xls
 *     (`utils/paymentResultParse.js` 주석) — 같은 계열이다.
 *   되돌리기 = env `PAYMENT_HANA_XLS=0`(하나도 종전 xlsx 로 생성).
 *
 * ★ 형식·확장자·MIME 는 `BANK_FILE_FORMAT` **단일 출처**다 — 내용은 .xls 인데 파일명만
 *   .xlsx 로 나가면 은행 화면이 확장자만 보고 다시 거부한다(둘이 갈리면 안 된다).
 */
const BANK_FILE_FORMAT = {
  kbank: { kind: 'xlsx', ext: 'xlsx', sheet: '대량이체등록정보',
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  hana: { kind: 'xls', ext: 'xls', sheet: '다건이체',
    mime: 'application/vnd.ms-excel' },
};

/** 그 회차 파일의 형식(확장자·MIME) — 파일명·응답 헤더·본문 생성이 같은 값을 본다. */
function batchFileFormat(bank) {
  const f = BANK_FILE_FORMAT[bank] || BANK_FILE_FORMAT.kbank;
  if (bank === 'hana' && process.env.PAYMENT_HANA_XLS === '0') {
    return { ...f, kind: 'xlsx', ext: 'xlsx', mime: BANK_FILE_FORMAT.kbank.mime };
  }
  return f;
}

/**
 * OOXML(.xlsx) 직렬화 — 케이뱅크(+하나 킬스위치 복귀분).
 * ★★ 계좌·은행코드는 **문자열 셀 + 텍스트 서식(`@`)** 으로 나간다 —
 *    숫자로 해석되면 `0123…` 의 앞 0 이 날아가거나 긴 계좌가 지수표기(1.23E+12)로 바뀌어
 *    은행 업로드가 통째로 거부된다(담당자가 매번 `'0123` 처럼 손으로 고치던 지점).
 *    금액만 숫자 그대로 둔다(은행 양식이 수치를 요구).
 */
async function _writeXlsx(sheetName, rows, widths) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  wb.creator = 'review-web-system';
  const ws = wb.addWorksheet(sheetName);
  for (const r of rows) ws.addRow(r);
  ws.columns = widths.map(w => ({ width: w }));
  ws.eachRow((row, i) => {
    if (i === 1) return;
    row.eachCell(cell => { if (typeof cell.value === 'string') cell.numFmt = '@'; });
  });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/**
 * 구형 엑셀(.xls · BIFF8/OLE2) 직렬화 — 하나은행 전용.
 * ★ 문자열/숫자 구분과 텍스트 서식(`@`) 규칙은 xlsx 경로와 **같다**(계좌 앞 0 보존).
 * ★ SheetJS(`@e965/xlsx`)는 이미 이체결과 해석에 쓰는 의존성이라 신규 의존 0.
 */
function _writeXls(sheetName, rows, widths) {
  const XLSX = require('@e965/xlsx');
  const ws = XLSX.utils.aoa_to_sheet(rows);
  const range = XLSX.utils.decode_range(ws['!ref']);
  for (let R = 1; R <= range.e.r; R++) {           // 헤더(0행) 제외
    for (let C = range.s.c; C <= range.e.c; C++) {
      const cell = ws[XLSX.utils.encode_cell({ r: R, c: C })];
      if (cell && cell.t === 's') cell.z = '@';
    }
  }
  ws['!cols'] = widths.map(w => ({ wch: w }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  return Buffer.from(XLSX.write(wb, { bookType: 'biff8', type: 'buffer' }));
}

async function buildWorkbook(bank, items) {
  // ★ 서식에 찍히는 **정식 명칭**(`bankFormLabel`)이 오버레이 값이어야 한다 —
  //   화면에서 이름을 고쳐 놓고 파일엔 옛 이름이 나가면 은행이 거부한다.
  await _bankOv.ensureBankOverrides();
  const fmt = batchFileFormat(bank);
  /* ★ 결정 455 — 직접 추가 줄(리뷰웹 밖 작업 · 차액 · 보상)은 **항상 리뷰웹 줄 뒤**에 붙는다(직원이 손으로 아래에 붙이던 모양).
       안정 정렬이라 각 묶음 안의 순서는 그대로(직접 줄은 담은 순서 — created_at 을 1ms 씩 늦춰 넣는다). 케이뱅크·하나은행 모두 같은 규칙. */
  { const isDirect = (it) => !!(it && (it.direct_kind || it.directKind));
    items = [...items.filter(it => !isDirect(it)), ...items.filter(isDirect)]; }
  const rows = [];
  let widths;

  if (bank === 'kbank') {
    rows.push(['* 입금은행(코드/은행명/증권사명)', '* 입금계좌', '* 이체금액(원)', '받는분 통장표시 ', '예금주']);
    for (const it of items) {
      // ★ 리뷰어가 적은 원문('신한')이 아니라 **표준코드에서 파생한 정식명**('신한은행')을 쓴다.
      //   양식 가이드가 "형식에 맞는 은행/증권사명 혹은 코드만" 허용하므로 원문은 거부될 수 있다.
      // ★★ 케이뱅크가 이름을 인식 못 하는 기관(031 대구은행 — 2026-08-21 실측)은
      //   `bankFormLabel` 이 **코드**를 돌려준다. 판정은 `utils/bankCodes` 단일 출처이고
      //   여기에 예외 사본을 만들지 않는다.
      const code = String(it.bank_code || it.bankCode || '');
      rows.push([
        bankFormLabel(code) || code,
        // ★ 계좌는 마지막까지 `normalizeAccount` 단일 출처로 숫자만 남긴다 —
        //   옛 원장 스냅샷에 '-' 가 섞여 있어도 은행 서식에는 절대 나가지 않게(업로드 거부 방지).
        normalizeAccount(it.bank_account || it.bankAccount || ''),
        _int(it.amount),
        it.transfer_memo || it.transferMemo || '',
        it.account_holder || it.accountHolder || '',
      ]);
    }
    widths = [28, 20, 14, 18, 14];
  } else {
    rows.push(['입금은행코드', '입금계좌번호', '이체금액', '예상예금주', '보내는분 통장표시내용', '받는분 통장표시내용', 'CMS/모집인코드']);
    for (const it of items) {
      rows.push([
        String(it.bank_code || it.bankCode || ''),     // ★ 문자열 — '045'의 앞 0이 사라지면 안 됨
        normalizeAccount(it.bank_account || it.bankAccount || ''),   // ★ 위와 같은 이유(숫자만 · 앞 0 보존)
        _int(it.amount),
        it.account_holder || it.accountHolder || '',
        '',
        it.transfer_memo || it.transferMemo || '',
        '',
      ]);
    }
    widths = [14, 22, 14, 14, 20, 20, 16];
  }

  return fmt.kind === 'xls' ? _writeXls(fmt.sheet, rows, widths) : _writeXlsx(fmt.sheet, rows, widths);
}

/** 다운로드 파일명 — 예) 하나은행_다건이체_20260819_124.xls / 케이뱅크_…_124.xlsx */
function batchFileName(batch) {
  const d = new Date(batch.createdAt || Date.now());
  const kst = new Date(d.getTime() + 9 * 3600 * 1000);
  const ymd = kst.toISOString().slice(0, 10).replace(/-/g, '');
  return `${BANK_LABEL[batch.bank] || batch.bank}_다건이체_${ymd}_${batch.seq}.${batchFileFormat(batch.bank).ext}`;
}

/* ══════════════════════════════════════════════════════════
   4) 보류 사유 보완 (화면에서 그 자리에서 고치기)
   ──────────────────────────────────────────────────────────
   ★ 쓰기 표면은 딱 세 곳 — `recruit_campaigns`(이체설정 2칸) ·
     `tab_configs`(이체설정 2칸) · `reviewers`(계좌 3칸/타계정 배열).
     주문 원장·시트·회차 테이블은 여기서 건드리지 않는다.
   ══════════════════════════════════════════════════════════ */

class PaymentFixError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

/**
 * 작업 단위 이체설정 저장 → **그 작업의 보류가 한 번에 풀린다**.
 *
 * 저장처(사용자 확정): 연결 공고가 있으면 공고, 없으면 **탭 설정**.
 * ★ 공고 값이 탭 값을 이기므로(판정 순서와 같다) 공고가 있는데 탭에 쓰면 화면이 안 바뀐다 —
 *   그래서 대상 선택을 서버가 정한다(화면이 고른 저장처를 믿지 않는다).
 * ★ `campaignId` 는 **그 탭에 연결된 공고인지 재검증**한다 — 낡은 화면이 남의 공고 이체설정을
 *   덮는 것을 막는다(계약 오링크와 같은 규율).
 *
 * @param {{sheetId:string, tabName:string, campaignId?:string|null,
 *          bank?:string|null, memo?:string|null, reviewFee?:number|string|null}} p
 *        bank/memo/reviewFee 는 **undefined = 변경 없음**, `''`(또는 null) = 지움(자동/미설정으로 되돌림).
 * @returns {{ok:true, target:'campaign'|'tab', bank:string|null, memo:string, reviewFee:number|null}}
 */
async function saveTransferSetting({ sheetId, tabName, campaignId, bank, memo, reviewFee, disableAck }) {
  const sid = String(sheetId || '').trim();
  const tab = String(tabName || '').trim();
  if (!sid || !tab) throw new PaymentFixError('bad_target', '작업(시트·탭)이 지정되지 않았습니다.');

  const touchBank = bank !== undefined;
  const touchMemo = memo !== undefined;
  const touchFee = reviewFee !== undefined;
  if (!touchBank && !touchMemo && !touchFee) throw new PaymentFixError('empty', '변경할 값이 없습니다.');

  // 빈 값 = 지움(자동 판정으로 되돌림) / 모르는 표기는 거부(추측 저장 금지)
  let bankCode = null;
  if (touchBank && String(bank || '').trim() !== '') {
    if (isAdvertiserPayoutChoice(bank)) {
      bankCode = ADVERTISER_PAYOUT;   // 고를 수 있는 작업인지는 아래 공통 규칙(guardTransferBankWrite)이 본다
    } else if (splitBankOf(bank)) {
      bankCode = SPLIT_PAYOUT[splitBankOf(bank)];   // 결정 292 — 제품비 업체 · 리뷰비 우리(같은 공통 규칙이 본다)
    } else {
      bankCode = normalizeBankChoice(bank);
      if (!bankCode) throw new PaymentFixError('bad_bank', '이체은행은 케이뱅크·하나은행·업체입금·제품비 업체(리뷰비 케이/하나) 중에서만 지정할 수 있습니다.');
    }
  }
  const memoText = touchMemo ? normalizeMemo(String(memo || '')) : null;

  // 리뷰비 — 빈 값(''·null) = **미설정으로 되돌림**(0원 지정과 구분).
  // ★ 숫자가 아니거나 음수는 거부한다(추측 저장 금지 — 잘못 넣으면 리뷰어에게 잘못된 금액이 나간다).
  let feeVal = null;
  if (touchFee && !(reviewFee === null || String(reviewFee).trim() === '')) {
    const n = Number(String(reviewFee).replace(/[,\s]/g, ''));
    if (!Number.isFinite(n) || n < 0) throw new PaymentFixError('bad_fee', '리뷰비는 0 이상의 숫자로 입력해 주세요.');
    if (n > 10000000) throw new PaymentFixError('bad_fee', '리뷰비가 너무 큽니다(1천만원 이하).');
    feeVal = Math.floor(n);
  }

  // 공고 대상 검증 — 그 탭에 연결된 공고만 인정
  let campId = null;
  if (campaignId) {
    const { rows } = await _db().query(
      `SELECT id FROM recruit_campaigns
        WHERE id = $1 AND linked_sheet_id = $2 AND linked_tab_name = $3 LIMIT 1`,
      [String(campaignId), sid, tab]);
    if (!rows.length) throw new PaymentFixError('campaign_mismatch', '그 작업에 연결된 공고가 아닙니다. 화면을 새로고침해 주세요.');
    campId = rows[0].id;
  }

  /* 결정 247 — 이체은행 쓰기 공통 규칙(켜기 = 고를 수 있는 작업만 · 끄기 = 확인 표시가 있을 때만, 없으면 업체입금 유지). */
  let bankKept = null;
  let touchBankEff = touchBank;
  if (touchBank) {
    const { rows: curRows } = campId
      ? await _db().query('SELECT transfer_bank FROM recruit_campaigns WHERE id = $1', [campId])
      : await _db().query('SELECT transfer_bank FROM tab_configs WHERE sheet_id = $1 AND tab_name = $2 LIMIT 1', [sid, tab]);
    const g = await require('./advertiserPayout.service').guardTransferBankWrite({
      current: curRows[0] ? curRows[0].transfer_bank : null, incoming: bankCode || '', ack: disableAck, sheetId: sid, tabName: tab,
      slot: campId ? 'campaign' : 'tab', campaignId: campId });   // 실제 입금 방식(공고 → 탭)으로 판정(Codex PR #1699)
    if (g.action === 'reject') throw new PaymentFixError(g.error, g.message);
    if (g.action === 'keep') { touchBankEff = false; bankKept = g; }
  }

  if (campId && touchFee) {
    /* ★ 결정 275 5단계 — 리뷰오더와 맞춰지는(양방향 연결) 공고의 리뷰비는 공유 저장으로만 바뀐다(지난 참여 금액 고정과 함께).
       이 경로로 바꾸면 이미 참여한 분 금액까지 바뀌고 리뷰오더와 값이 갈라진다 — 바뀌는 값이면 거부한다(같은 값은 통과). */
    const { rows: feeRows } = await _db().query('SELECT review_fee FROM recruit_campaigns WHERE id = $1', [campId]);
    const curFee = feeRows[0] ? Number(feeRows[0].review_fee) || 0 : 0;
    if ((feeVal == null ? 0 : feeVal) !== curFee
        && await require('./campaignSharedSave.service').bidirLinkActive(campId)) {
      throw new PaymentFixError('bidir_linked_fee', '리뷰오더와 맞춰지는 공고라 여기서는 리뷰비를 바꿀 수 없습니다. 모집공고 편집 창이나 리뷰오더에서 바꿔 주세요.');
    }
  }

  if (campId) {
    // ★ 이 두 칸만 UPDATE — 공고의 다른 설정은 절대 건드리지 않는다(축약 폼 클로버 금지).
    // ★ 공고의 `review_fee` 는 **구간표(082)가 없을 때의 그 공고 금액**이다 — 구간이 있으면
    //   구간이 계속 이긴다(그 사실을 화면이 문장으로 말한다). 0 은 무상 지정이라 그대로 저장한다.
    await _db().query(
      `UPDATE recruit_campaigns
          SET transfer_bank = CASE WHEN $2::bool THEN $3::text ELSE transfer_bank END,
              transfer_memo = CASE WHEN $4::bool THEN $5::text ELSE transfer_memo END,
              review_fee    = CASE WHEN $6::bool THEN COALESCE($7::int, 0) ELSE review_fee END
        WHERE id = $1`,
      [campId, touchBankEff, bankCode, touchMemo, memoText, touchFee, feeVal]);
    return { ok: true, target: 'campaign', bank: bankKept ? transferBankCodeOf(bankKept.kept) : bankCode, memo: memoText || '', reviewFee: touchFee ? (feeVal == null ? 0 : feeVal) : undefined,
      ...(bankKept ? { transferBankKept: bankKept.kept, transferBankNotice: bankKept.notice } : {}) };
  }

  // 탭 설정 — ★ 표기는 **한글 라벨**(관리자 대시보드 탭설정이 그 형식을 그대로 비교해 배지를 그린다)
  // ★ 탭 리뷰비(128)는 **NULL = 미설정**을 유지한다(0 으로 접으면 공고 폴백과 구분이 사라진다).
  const { rowCount } = await _db().query(
    `UPDATE tab_configs
        SET transfer_bank = CASE WHEN $3::bool THEN $4::text ELSE transfer_bank END,
            deposit_name  = CASE WHEN $5::bool THEN $6::text ELSE deposit_name END,
            review_fee    = CASE WHEN $7::bool THEN $8::int ELSE review_fee END,
            updated_at    = NOW()
      WHERE sheet_id = $1 AND tab_name = $2`,
    [sid, tab, touchBankEff, bankCode === ADVERTISER_PAYOUT ? ADVERTISER_PAYOUT_LABEL
      : splitBankOf(bankCode) ? SPLIT_PAYOUT_LABEL[splitBankOf(bankCode)]
      : (bankCode ? tabBankLabel(bankCode) : ''), touchMemo, memoText, touchFee, feeVal]);
  if (!rowCount) throw new PaymentFixError('tab_not_found', '탭 설정이 없어 저장하지 못했습니다(작업오더 접수 전 탭일 수 있습니다).');
  return { ok: true, target: 'tab', bank: bankKept ? transferBankCodeOf(bankKept.kept) : bankCode, memo: memoText || '', reviewFee: touchFee ? feeVal : undefined,
    ...(bankKept ? { transferBankKept: bankKept.kept, transferBankNotice: bankKept.notice } : {}) };
}

/**
 * 리뷰어 계좌 저장 → **그 리뷰어의 보류가 한 번에 풀린다**.
 *
 * ★ 대상은 `reviewers.id`(UNIQUE) — phone8 은 GENERATED·비유니크라 키로 쓰면
 *   같은 뒤8자리 타인 계좌를 덮는다(외부모집 수동제출에서 이미 밟은 함정).
 * ★ 타계정(`subPhone8`)이면 소유자 행의 `sub_accounts` 배열에서 **그 명의 항목만** 갱신한다 —
 *   소유자 공통계좌를 덮지 않는다(타계정 전용계좌 규약 유지).
 * ★ 빈 값은 **덮지 않는다**(부분 보완 허용) — 지우려면 화면이 아니라 등록리뷰어DB에서.
 */
async function saveReviewerAccount({ reviewerId, subPhone8, subName, bankName, bankAccount, accountHolder, by }) {
  // ★ 아래 `resolveBank` 검증이 화면에서 방금 등록한 표기를 알아야 한다(안 그러면
  //   표기를 넣어 두고도 계좌 저장이 '인식불가'로 거부되는 막다른 길).
  await _bankOv.ensureBankOverrides();
  const id = String(reviewerId || '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new PaymentFixError('bad_reviewer', '리뷰어를 지목할 수 없습니다.');

  const bn = String(bankName == null ? '' : bankName).trim();
  const ba = normalizeAccount(bankAccount == null ? '' : bankAccount);
  const ah = String(accountHolder == null ? '' : accountHolder).trim();
  if (!bn && !ba && !ah) throw new PaymentFixError('empty', '입력한 값이 없습니다.');
  // 은행명은 이체 서식의 은행코드로 해석돼야 한다 — 못 읽는 이름이면 저장 시점에 막는다
  // (저장은 됐는데 다음 회차에도 '은행명 인식불가'로 남는 막다른 길 방지).
  if (bn && !resolveBank(bn)) throw new PaymentFixError('bad_bank_name', `'${bn}' 은행명을 인식할 수 없습니다. 정식 은행명으로 입력해 주세요(예: 국민은행 · 카카오뱅크).`);

  const sub = String(subPhone8 || '').replace(/[^0-9]/g, '');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.changed_by', $1, true)", [String(by || 'payment-workdesk')]);
    if (sub) {
      // 타계정 — 소유자 행의 배열에서 그 명의 항목만 병합
      const { rows } = await client.query(`SELECT sub_accounts FROM reviewers WHERE id = $1 FOR UPDATE`, [id]);
      if (!rows.length) throw new PaymentFixError('reviewer_not_found', '리뷰어를 찾지 못했습니다.');
      const arr = Array.isArray(rows[0].sub_accounts) ? rows[0].sub_accounts : [];
      // ★ 조각 2-2(결정 177): 여러 타계정이 같은 번호를 쓰면 번호만으로는 누구 칸인지 모른다(운영 17명).
      //   종전에는 **첫 번째** 칸에 저장해 다른 타계정의 계좌를 덮었다 → 이름으로 좁히고, 그래도 여럿이면 저장하지 않는다.
      const _nk = (v) => String(v || '').replace(/\s+/g, '');
      const byPhone = [];
      arr.forEach((s, i) => { if (String((s && s.phone) || '').replace(/[^0-9]/g, '').slice(-8) === sub) byPhone.push(i); });
      let cand = byPhone;
      if (byPhone.length > 1 && _nk(subName)) cand = byPhone.filter((i) => _nk(arr[i] && arr[i].name) === _nk(subName));
      if (!cand.length) throw new PaymentFixError('sub_not_found', '그 타계정을 찾지 못했습니다. 화면을 새로고침해 주세요.');
      if (cand.length > 1) throw new PaymentFixError('sub_ambiguous', '같은 번호를 쓰는 타계정이 여럿이라 누구 계좌인지 정할 수 없습니다. 등록리뷰어DB에서 직접 고쳐 주세요.');
      const target = cand[0];
      const next = arr.map((s, i) => (i !== target ? s
        : { ...s, ...(bn ? { bankName: bn } : {}), ...(ba ? { bankAccount: ba } : {}), ...(ah ? { accountHolder: ah } : {}) }));
      await client.query(`UPDATE reviewers SET sub_accounts = $2::jsonb WHERE id = $1`, [id, JSON.stringify(next)]);
      await syncCardsAfterWrite(client, id, { source: 'payment_account' });
      await client.query('COMMIT');
      return { ok: true, target: 'sub' };
    }

    const { rows: [existing] } = await client.query(`SELECT bank_name, bank_account FROM reviewers WHERE id = $1 FOR UPDATE`, [id]);
    if (!existing) throw new PaymentFixError('reviewer_not_found', '리뷰어를 찾지 못했습니다.');
    const { rowCount } = await client.query(
      `UPDATE reviewers
          SET bank_name      = CASE WHEN $2::text <> '' THEN $2::text ELSE bank_name END,
              bank_account   = CASE WHEN $3::text <> '' THEN $3::text ELSE bank_account END,
              account_holder = CASE WHEN $4::text <> '' THEN $4::text ELSE account_holder END
        WHERE id = $1`,
      [id, bn, ba, ah]);
    if (!rowCount) throw new PaymentFixError('reviewer_not_found', '리뷰어를 찾지 못했습니다.');
    await client.query('COMMIT');
    return { ok: true, target: 'self' };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* best effort */ }
    throw err;
  } finally {
    client.release();
  }
}

/** ★★ 은행 계산이 실제로 쓰는 그 공고를 그대로 돌려준다(사본 금지 — 코드리뷰 P1 지적 반영).
 *  한 탭에 공고가 여럿(차수 재발행)이면 `_loadCampaigns`(이체 계산의 유일한 진실원본)와
 *  **정확히 같은 규칙**(이름 일치 · created_at 최신 하나 · 상태 무관 · GID 폴백 없음)으로 고른다.
 *  워크보드의 「작업 조건」 카드가 이 함수로 은행을 그려야 "화면은 하나은행인데 이체 파일은
 *  케이뱅크" 같은 divergence 가 구조적으로 불가능해진다(사본을 두면 두 규칙이 각자 진화한다). */
async function campaignForTab(sheetId, tabName) {
  if (!sheetId || !tabName) return null;
  const map = await _loadCampaigns([sheetId], [tabName]);
  return map[sheetId + '||' + tabName] || null;
}

function financialFromPaymentItem(r){
 return {bankName:r.bankName,bankAccount:r.bankAccount,accountHolder:r.accountHolder,
   payoutMode:r.payoutMode,reviewFee:r.reviewFee,productPrice:r.productPrice,bank:r.bank,
   transferMemo:r.transferMemo,reasons:r.issues};
}
/** 작업(탭)들의 공고·탭 설정·리뷰오더 물건비 — 입금 대상 계산이 읽는 **그 로더 그대로**(케이뱅크 미리 보내기 피드가 은행·리뷰비를 같은 재료로 판정한다 · 결정 452).
 *  @returns {{campMap:object, tabMap:object, failed:boolean}} 키 = `sheetId||tabName` */
async function loadWorkPayoutMeta(db, sheetIds, tabNames) {
  return paymentDbContext.run(db, async () => {
    const [campMap, tabMap] = await Promise.all([_loadCampaigns(sheetIds, tabNames), _loadTabMeta(sheetIds, tabNames)]);
    // failed = 탭 설정 또는 리뷰비 구간표를 못 읽었다 — 입금 대상 계산은 fail-soft 로 계속하지만 피드는 이 값을 믿고 계획 금액을 만들면 안 된다.
    return { campMap, tabMap, failed: !!(tabMap.failed || campMap.schedulesFailed) };
  });
}

/** Reuse the complete production account precedence, fee and payout resolver, not a second policy. */
async function resolveDualFinancialContext(db, target) {
  return paymentDbContext.run(db, async () => {
    const {items} = await listPaymentTargets({sheetId:target.sheetId,tabName:target.tabName,
      accountsForAllRows:true,includeFinished:true,includeAdvertiserPaid:true});
    const found=items.filter(r=>Number(r.rowIndex)===Number(target.rowIndex));
    if(found.length!==1)return null;
    const r=found[0];
    return financialFromPaymentItem(r);
  });
}
module.exports = {
  resolveDualFinancialContext,
  campaignForTab,

  BANK_LABEL, bankFromGoodsCostType, goodsCostSaysAdvertiser, normalizeBankChoice, resolveWorkBank, loadWorkPayoutMeta, paymentRecordLockSql, tabBankLabel, tabSheetUrl,
  listPaymentTargets, createBatch, cancelBatch, listBatches, getBatch, markDownloaded,
  checkBatchReceiptEligibility,
  buildWorkbook, batchFileName, batchFileFormat,
  saveTransferSetting, saveReviewerAccount, checkBatchAccountSnapshots, reconcileAccountSnapshots,
  compareAccountSnapshot, accountFingerprint, snapshotFingerprint, resolveWorkManager, flagPriceOutliers, PaymentFixError,
  _acctChangedAt, _holderKey,
  advertiserPayoutAccounts, advertiserPayoutLocked, advertiserPaysFrom, isAdvertiserPayoutChoice,
  __splitCandidateKeysForTest: _splitCandidateKeys,
  payoutModeFrom, payoutModeLocked, advertiserGoodsFrom, splitBankOf, transferBankCodeOf, isFeeOnlyItem, feeOnlyItemSql, zeroPricePurchaseOf, bookingPayoutOf, receiptPayoutOf, blogPayoutOf, SPLIT_PAYOUT, SPLIT_PAYOUT_LABEL,
  ADVERTISER_PAYOUT, ADVERTISER_PAYOUT_LABEL, _classifyAdvertiserPayout,
  _loadLinkedQtyTierAmounts,
};
