/**
 * campaignHold.service.js — 참여형 캠페인 홀드 확정·만료 스윕·closed 영속 (레드-블루-심판 최종안)
 *
 * 잠금 계층(고정): recruit_campaigns 행(FOR UPDATE) → campaign_applications 행.
 *   apply(campaign.routes)·주문확정(confirmHoldInTx)·수동확정(admin confirm) 모두 이 순서만 사용 → 교착 불가.
 *   스윕은 FOR UPDATE SKIP LOCKED — 확정 tx가 잡은 행은 건너뛴다(다음 분 재시도; 어차피 확정/취소 중).
 * ※ order_submissions.id = UUID (campaign_applications.order_submission_id/late_order_id도 UUID — 045, 심판 J1).
 */
const { logger } = require('../utils/logger');
const CONFIRMED_CALLER_PRELOCK = Symbol('confirmed-caller-prelock');

// These helpers can run AFTER an order/application lock. They MUST NOT acquire
// lifecycle here. A dual caller prelocks before its FIRST existing business lock
// and passes the server-discovered scope; missing/forged coverage fails closed.
async function _assertCallerLifecycle(q, campaignId, lockedScope) {
  const { rows } = await q.query('SELECT to_jsonb(c) AS campaign FROM recruit_campaigns c WHERE c.id=$1', [campaignId]);
  if (!require('../utils/dualChannel').campaignHasDualChannels(rows[0]?.campaign)) return;
  if (!lockedScope || !lockedScope.campaignIds?.includes(String(campaignId))) {
    const e = new Error('동시진행 작업을 먼저 잠근 뒤 다시 시도해 주세요.');
    e.code = 'dual_lifecycle_prelock_required'; throw e;
  }
  await require('./dualChannelLifecycle.service').assertDualProvenanceUnchanged(q, lockedScope);
}


// 처리지연 grace(사용자 유예 아님 — 유예 정책은 제거됨): 확정 UPDATE와 스윕이 같은 경계를 공유해
// "TTL 마지막 초 제출이 처리지연으로 expired" 경합 창을 제거한다.
// NaN 가드(코드리뷰 #6): env 비숫자면 make_interval(NaN)으로 확정·스윕 SQL이 전부 실패하므로 30 폴백.
const _grace = parseInt(process.env.CAMPAIGN_HOLD_GRACE_SEC || '30', 10);
const HOLD_GRACE_SEC = Number.isFinite(_grace) && _grace >= 0 ? _grace : 30;

// 만료·취소 줄 자동 취소확정(사용자 확정 2026-08-19): **주문이 하나도 없는 종료 건만** 시스템이 정리한다.
//   대상 상태 = 구매시간만료(expired) + 취소(cancelled — 리뷰어 자발 취소·주문취소로 반환된 자리).
//   둘 다 이미 자리를 반환한 종료 상태라 정원·유효홀드에는 영향이 없고, 남는 건 '목록 정리'뿐이다.
//   기구매(late_order_id) 건은 자동으로 자리를 확정하지 않는다 — 정원이 조용히 소진되고 총원 초과가 날 수 있어
//   지금처럼 관제 [제출확정]으로 사람이 확인한다(수동확정이 유일 구제 경로라는 기존 계약 유지).
// 킬스위치 CAMPAIGN_AUTO_DISMISS=0 = 종전 동작(전부 사람이 클릭).
const AUTO_DISMISS_ON = process.env.CAMPAIGN_AUTO_DISMISS !== '0';
// 사이클당 상한 — 배포 직후 쌓여 있던 백로그를 한 UPDATE 로 몰아치지 않는다(몇 분에 걸쳐 드레인 후 상시 0 수렴).
const _cap = parseInt(process.env.CAMPAIGN_AUTO_DISMISS_CAP || '500', 10);
const AUTO_DISMISS_CAP = Number.isFinite(_cap) && _cap > 0 ? _cap : 500;

/** gid 우선(탭 리네임 불변) → gid 없으면 정규화 이름 비교 (레드 #6) */
function tabMatchesCampaign(camp, sheetId, gid, tabName) {
  if (!camp || !camp.linked_sheet_id || String(camp.linked_sheet_id) !== String(sheetId || '')) return false;
  if (camp.linked_tab_gid && gid) return String(camp.linked_tab_gid) === String(gid);
  const norm = (s) => String(s || '').trim().normalize('NFC');
  return !!camp.linked_tab_name && norm(camp.linked_tab_name) === norm(tabName);
}

/**
 * 시트 일정(063)이 총 건수의 진실원천인 캠페인인지. 이런 캠페인은 마감을 **영속하지 않는다** —
 * status='closed'를 저장해 버리면 나중에 시트에 날짜를 추가해도 상태엔진의 status 게이트가
 * 재개를 막기 때문(자동 재개 보장). 판정 실패는 false(기존 동작 = 영속)로 폴백한다.
 */
async function _isScheduleDriven(q, campaignId) {
  try {
    const { rows } = await q.query(
      `SELECT linked_sheet_id, linked_tab_gid FROM recruit_campaigns
        WHERE id = $1 AND participation_mode LIMIT 1`, [campaignId]);
    const r = rows[0];
    if (!r || !r.linked_sheet_id || !r.linked_tab_gid) return false;
    const { deriveSchedules, scheduleFor } = require('./campaignSchedule.service');
    const m = await deriveSchedules(q, [{ sheetId: r.linked_sheet_id, tabGid: String(r.linked_tab_gid) }]);
    return !!scheduleFor(m, r);
  } catch (_) {
    return false;
  }
}

/**
 * ★★ 결정 434 — 영수증리뷰 공고인지. 이런 공고도 마감을 **영속하지 않는다** — 영수증이 다 나가 status='closed' 를 저장하면,
 * 리뷰 전에 줄 삭제·취소로 돌아온 영수증을 다음 참여자가 받지 못한다(사용자 확정 2026-11-27 「다시 준다」).
 * 남은 영수증 0 은 상태 엔진이 soft_full 로 보여 주고, 돌아오면 저절로 열린다.
 * ★ 판정 = receiptPool.isReceiptPoolTab(조회 실패 = 영수증 탭으로 본다 → 영속하지 않음 · 표시는 상태 엔진이 그대로 「가득」).
 */
async function _isReceiptCampaign(q, campaignId) {
  try {
    const { rows } = await q.query(`SELECT linked_sheet_id, linked_tab_name FROM recruit_campaigns WHERE id = $1 LIMIT 1`, [campaignId]);
    const r = rows[0];
    return await _isReceiptLinked(q, r && r.linked_sheet_id, r && r.linked_tab_name);
  } catch (_) {
    return false;
  }
}
/** 연결된 작업표가 영수증 탭인가 — 마감 영속 제외 판정 하나(maybePersistClosed · 매분 정리 백스톱 공용 · PR #1897 리뷰 ②).
 *  판정 = receiptPool.isReceiptPoolTab(SAVEPOINT 격리 · 조회 실패 = 영수증 탭으로 본다 → 영속하지 않음). 연결 없음 = false. */
async function _isReceiptLinked(q, sheetId, tabName) {
  if (!sheetId || !tabName) return false;
  return require('./receiptPool.service').isReceiptPoolTab(q, sheetId, tabName);
}

/** closed 영속 단일 헬퍼 — 자동확정·수동확정·스윕 백스톱 공용. 멱등(WHERE status='active'). */
async function maybePersistClosed(q, campaignId, opts = {}) {
  if (!opts[CONFIRMED_CALLER_PRELOCK]) await _assertCallerLifecycle(q, campaignId, opts.lockedScope);
  if (await _isScheduleDriven(q, campaignId)) return;
  if (await _isReceiptCampaign(q, campaignId)) return;   // ★ 결정 434 — 영수증 공고는 영속 마감 없음(돌아온 영수증을 다시 준다)
  await q.query(
    `UPDATE recruit_campaigns rc SET status = 'closed', updated_at = NOW()
      WHERE rc.id = $1 AND rc.participation_mode AND rc.status = 'active' AND rc.recruit_total > 0
        AND (SELECT COUNT(*) FROM campaign_applications ca
              WHERE ca.campaign_id = rc.id AND ca.status = 'submitted') >= rc.recruit_total`,
    [campaignId]
  );
}

/**
 * ★★ 총 건수를 늘리면 "가득 차서 자동 마감된" 공고만 다시 연다 — maybePersistClosed 의 짝(2026-10-06).
 *
 * 조건 셋이 모두 참일 때만 closed → active (WHERE 한 문장, 멱등):
 *   ① 지금 closed  ② 직전 총 건수(prevTotal)만큼 이미 확정(submitted)돼 있었다  ③ 새 총 건수 > 확정 수.
 * ② 가 "가득 차서 닫힌 것"과 "관리자가 수동으로 닫은 것"을 가른다 — 가득 차기 전에 수동으로 닫은 공고는
 *   확정 수 < 직전 총 건수라 풀리지 않는다(관리자 의도 존중).
 * ★ 판정 재료는 maybePersistClosed 와 같은 신청 확정 수 — 닫는 기준과 여는 기준이 어긋나지 않는다.
 * ★ 시트 일정 공고는 마감이 영속되지 않으므로 건드리지 않는다(_isScheduleDriven).
 * ★ 직전 총 건수가 0(무제한)이면 가득 차서 닫힌 적이 없다 → 무동작.
 * ★ 절대 throw 하지 않는다 — 다시 열기 실패가 총 건수 저장·차수 추가를 되돌리면 안 된다.
 *   트랜잭션 안에서 부르면(opts.savepoint) SAVEPOINT 로 격리한다(실패 쿼리 하나가 tx 전체를 abort 시키므로).
 * @returns {Promise<boolean>} 실제로 다시 열었으면 true
 */
async function maybeReopenAfterQuotaIncrease(q, campaignId, prevTotal, opts) {
  const prev = Number(prevTotal) || 0;
  if (!campaignId || prev <= 0) return false;
  const sp = !!(opts && opts.savepoint);
  try {
    if (sp) await q.query('SAVEPOINT reopen_after_quota');
    await _assertCallerLifecycle(q, campaignId, opts && opts.lockedScope);
    if (await _isScheduleDriven(q, campaignId)) {
      if (sp) await q.query('RELEASE SAVEPOINT reopen_after_quota');
      return false;
    }
    const r = await q.query(
      `UPDATE recruit_campaigns rc SET status = 'active', updated_at = NOW()
        WHERE rc.id = $1 AND rc.participation_mode AND rc.status = 'closed'
          AND rc.recruit_total > $2
          AND (SELECT COUNT(*) FROM campaign_applications ca
                WHERE ca.campaign_id = rc.id AND ca.status = 'submitted') >= $2
          AND (SELECT COUNT(*) FROM campaign_applications ca
                WHERE ca.campaign_id = rc.id AND ca.status = 'submitted') < rc.recruit_total`,
      [campaignId, prev]
    );
    if (sp) await q.query('RELEASE SAVEPOINT reopen_after_quota');
    const reopened = (r.rowCount || 0) > 0;
    if (reopened) logger.info(`[campaignHold] 총 건수 증량으로 모집 재개 camp=${campaignId} (직전 총 ${prev}건 가득 참 → 마감 해제)`);
    return reopened;
  } catch (e) {
    if (sp) { try { await q.query('ROLLBACK TO SAVEPOINT reopen_after_quota'); await q.query('RELEASE SAVEPOINT reopen_after_quota'); } catch (_) {} }
    logger.warn(`[campaignHold] 총 건수 증량 후 재개 판정 실패(저장은 유지) camp=${campaignId}: ${e.message}`);
    return false;
  }
}

/**
 * 타계정 홀드 ↔ 주문 연락처 드리프트 판정(순수함수, 방어 D3).
 *   자리는 "명의"로 소비되는데 시트행·입금·리뷰검색(/api/search 는 phone8 매칭)은 "주문 연락처"로 귀속된다
 *   → 불일치 = 리뷰 캡처 제출 불가 + 정산 오귀속인데, 종전엔 검증도 로그도 없었다(무신호).
 * ★ 오탐 0 설계: (a) 타계정 홀드(owner_phone8 존재 & 명의≠소유자)만 판정 —
 *   자기참여에서 배송용 다른 연락처를 쓰는 것은 정상 패턴이라 신호로 삼지 않는다.
 *   (b) 양쪽이 확실한 8자리일 때만 판정.
 * @returns {{kind:'sub_hold_self_order'|'sub_hold_other_order', orderP8:string}|null}
 */
function detectIdentityDrift(row, orderIdentity) {
  if (!row || !orderIdentity) return null;
  const d = (v) => String(v || '').replace(/\D/g, '').slice(-8);
  const holdP8 = d(row.phone8), ownerP8 = d(row.owner_phone8), orderP8 = d(orderIdentity.phone);
  if (holdP8.length !== 8 || orderP8.length !== 8 || holdP8 === orderP8) return null;
  if (ownerP8.length !== 8 || ownerP8 === holdP8) return null;   // 자기참여·레거시(owner NULL) = 무신호
  return { kind: orderP8 === ownerP8 ? 'sub_hold_self_order' : 'sub_hold_other_order', orderP8 };
}

/**
 * 주문 트랜잭션 안에서 홀드 확정. 반드시 orderLedger의 client 트랜잭션 내부에서 호출.
 * 반환: 'confirmed' | 'late' | 'tab_mismatch' | 'not_found' | 'invalid_params'
 *   — 어떤 반환값이든 주문 저장은 막지 않는다(호출측이 SAVEPOINT로 예외도 격리).
 */
async function confirmHoldInTx(client, { applicationId, campaignId, phone8, holdToken, orderSubmissionId, sheetId, gid, tabName, expectedOptKey, orderIdentity, skipTabBinding = false, lockedScope }) {
  const appId = parseInt(applicationId, 10);
  if (!appId || !campaignId || !holdToken || !phone8) return 'invalid_params';

  await _assertCallerLifecycle(client, campaignId, lockedScope);

  // 잠금 계층 1: 캠페인 행 — apply·수동확정과 동일 순서(교착 불가)
  const { rows: cRows } = await client.query('SELECT * FROM recruit_campaigns WHERE id = $1 FOR UPDATE', [campaignId]);
  if (!cRows.length || !cRows[0].participation_mode) return 'not_found';
  const camp = cRows[0];

  // provenance 링크: 확정 성패와 무관하게 기록 → 만료건은 스윕이 late_order_id 백필(관제 수동확정 목록 입력).
  //   ★ 소유권 검증을 통과한 신청에만 링크(코드리뷰 #1): applicationId는 클라이언트 입력(SERIAL 추측 가능)이라
  //     무검증 링크는 타인 신청 오염 → 스윕 백필 → 수동확정 오염으로 전파된다.
  // ★ 082: 참여 시점 리뷰비 스냅샷을 주문 원장에도 전파 — 리뷰 내역 화면은 (시트행 ↔ 주문)으로
  //   조회하므로 신청 행에만 있으면 닿지 않는다. COALESCE 로 **이미 있는 값은 안 덮는다**.
  //   (EXISTS → FROM 조인으로 바꿨을 뿐 소유권 검증 조건은 그대로다.)
  await client.query(
    `UPDATE order_submissions os
        SET campaign_application_id = ca.id,
            campaign_was_late = os.campaign_was_late
              OR ca.status IN ('expired','cancelled')
              OR (ca.expires_at IS NOT NULL
                  AND ca.expires_at <= NOW() - make_interval(secs => $6)),
            review_fee_snapshot = COALESCE(os.review_fee_snapshot, ca.review_fee_snapshot),
            delivery_review_fee_mix_snapshot = COALESCE(os.delivery_review_fee_mix_snapshot, ca.delivery_review_fee_mix_snapshot),
            -- ★ 결정 512: 블로그 빠른 포스팅 추가금 구간표(신청 때 박제)도 같은 자리에서 이관 — 이미 있는 값은 안 덮는다. 입금 계산(payment.service.blogPayoutOf)이 주문 쪽을 읽는다.
            blog_fast_bonus_snapshot = COALESCE(os.blog_fast_bonus_snapshot, ca.blog_fast_bonus_snapshot),
            -- ★ 101: 블로그 주소도 같은 자리에서 전파(시트/작업표 '블로그URL' 칸의 출처).
            --   COALESCE = **이미 있는 값은 안 덮는다** — 관리자가 사전등록해 둔 주소가 있으면 그것이 이긴다.
            blog_url = COALESCE(NULLIF(os.blog_url, ''), ca.blog_url),
            -- ★ 결정 289: 고른 구매수량·그 단계 1인 결제금액도 같은 자리에서 전파(이미 있는 값은 안 덮는다)
            purchase_qty = COALESCE(os.purchase_qty, ca.purchase_qty),
            qty_tier_amount = COALESCE(os.qty_tier_amount, ca.qty_tier_amount)
       FROM campaign_applications ca
      WHERE os.id = $1 AND os.campaign_application_id IS NULL
        AND ca.id = $2 AND ca.campaign_id = $3 AND ca.phone8 = $4
        AND ca.hold_token = $5 AND ca.hold_token <> ''`,
    [orderSubmissionId, appId, campaignId, phone8, holdToken, HOLD_GRACE_SEC]
  );

  // 탈시트 구매양식은 서버가 검증한 캠페인 홀드로만 진입한다.
  // 수동/레거시 경로는 기존 탭 결속 검증을 그대로 유지한다.
  if (!skipTabBinding && !tabMatchesCampaign(camp, sheetId, gid, tabName)) return 'tab_mismatch';

  const conf = await client.query(
    `UPDATE campaign_applications
        SET status = 'submitted', submitted_at = NOW(), order_submission_id = $2
      WHERE id = $1 AND campaign_id = $3 AND phone8 = $4
        AND hold_token = $5 AND hold_token IS NOT NULL AND hold_token <> ''
        AND status = 'applied'
        AND expires_at > NOW() - make_interval(secs => $6)
      RETURNING id, option_key, phone8, owner_phone8`,
    [appId, orderSubmissionId, campaignId, phone8, holdToken, HOLD_GRACE_SEC]
  );
  if (conf.rows.length) {
    // ★ 옵션 드리프트 관측(063 · 옵션권위 TOCTOU 백스톱): 시트기입 옵션(제출 시점 서버권위 스냅샷)과 확정 시점
    //   홀드 옵션이 다르면 경고만(주문·확정 비차단 — 시트=옛옵션·DB=새옵션을 관제가 대조할 신호).
    //   1차 방어는 UI 단일 iframe 재로드(옵션변경·명의전환 공통), 이것은 백스톱.
    //   옵션 없는 홀드(option_key NULL)는 비교 무의미(시트 옵션피커 클라값과 상시 상이) — 오탐 방지 위해 제외.
    const _dbOpt = conf.rows[0].option_key || '';
    if (_dbOpt && expectedOptKey !== undefined && expectedOptKey !== null && String(expectedOptKey || '') !== _dbOpt) {
      logger.warn(`[campaignHold] 옵션 드리프트 감지 app=${appId} 시트기입=${expectedOptKey || '∅'} 홀드=${_dbOpt} — 관제 대조 필요`);
    }
    // ★ 방어 D3: 명의 드리프트는 "경고만" — 주문 손실 0 계약(이미 결제한 리뷰어를 막지 않는다)을 지킨다.
    //   관제가 대조할 신호이며, 오귀속 정정은 수동확정/주문정정 기존 경로가 담당한다.
    const _drift = detectIdentityDrift(conf.rows[0], orderIdentity);
    if (_drift) {
      logger.warn(`[campaignHold] 명의 드리프트 감지 app=${appId} kind=${_drift.kind} ` +
        `홀드명의=***${String(conf.rows[0].phone8).slice(-4)} 주문연락처=***${_drift.orderP8.slice(-4)} — 관제 대조 필요`);
    }
    // Confirmation already validated before its own provenance writes. Rechecking an
    // application-target scope now would mistake OUR order link for concurrent drift.
    if (lockedScope) await maybePersistClosed(client, campaignId, { [CONFIRMED_CALLER_PRELOCK]: true });
    else await maybePersistClosed(client, campaignId);
    // ★ 결정 356: 제출 확정 = 이 명의 끝남 — 진행 중이었으면 다음 명의 시작, 대기 중(R3 미리 제출)이었으면 뒤 명의만 앞으로.
    //   자기 SAVEPOINT(hold_chain) · 던지지 않음 → 'confirmed' 는 무엇이 실패해도 그대로(RED-03). 차례 줄은 타계정 허용 공고에만 생긴다.
    if (camp.multi_account_mode === true) {
      await require('./campaignHoldChain.service').pullChainEarlierSafe(client, { campaignId, endedIds: [appId], cause: 'submit' });
    }
    return 'confirmed';
  }
  // 지각/스윕 선점/취소 후 제출: 자동확정 없음 — 관제 수동확정 대상 표기(레드 #5·#7의 구제경로 입력)
  const late = await client.query(
    `UPDATE campaign_applications SET late_order_id = $2
      WHERE id = $1 AND campaign_id = $3 AND phone8 = $4 AND hold_token = $5
        AND status IN ('expired','cancelled') AND late_order_id IS NULL
      RETURNING id`,
    [appId, orderSubmissionId, campaignId, phone8, holdToken]
  );
  /* 신청의 late_order_id는 주문 취소 때 다음 제출을 받을 수 있도록 비워진다.
     사건 당시의 지각 여부는 주문 원장에 따로 남겨 작업 로그의 과거가 바뀌지 않게 한다. */
  if (late.rows.length) {
    await client.query(
      `UPDATE order_submissions SET campaign_was_late = TRUE WHERE id = $1::uuid`,
      [orderSubmissionId]
    );
  }
  return 'late';
}

async function logIdentityBlockedExpiries(pool, ids) {
  try {
    const { rows } = await pool.query(
      `SELECT ca.id, ca.applicant_name, ca.phone8, rc.linked_sheet_id, rc.linked_tab_name, rc.linked_tab_gid,
              COUNT(a.*) FILTER (WHERE a.status = 'MISMATCH') AS blocked_tries
         FROM campaign_applications ca
         JOIN recruit_campaigns rc ON rc.id = ca.campaign_id
         JOIN reviewer_identity_match_audits a ON a.campaign_application_id = ca.id
        WHERE ca.id = ANY($1::int[])
        GROUP BY ca.id, rc.id
       HAVING bool_or(a.status = 'MISMATCH')
          AND NOT bool_or(a.status IN ('MATCH', 'MANUAL_CONFIRMED'))`, [ids]);
    if (!rows.length) return;
    const { logReviewerEvent } = require('./reviewerEventLog.service');
    for (const r of rows) {
      const who = r.applicant_name || '리뷰어';
      await logReviewerEvent({
        sheetId: r.linked_sheet_id || '', tabName: r.linked_tab_name || '', tabGid: r.linked_tab_gid || null,
        reviewerName: r.applicant_name || '', phone8: r.phone8 || '',
        eventType: 'identity_blocked_expired', severity: 'warn',
        message: `${who} 리뷰어가 구매캡처의 명의 확인에 막혀 구매양식을 내지 못하고 참여가 만료됐습니다.`,
        context: { applicationId: r.id, blockedTries: Number(r.blocked_tries) || 0 },
      }).catch((e) => logger.warn(`[campaignHold] 명의막힘 만료 로그 실패 app=${r.id}: ${e.message}`));
    }
  } catch (e) {
    // 감사 테이블 미적용(42P01) 등 — 알림은 부가 기능이라 만료 처리를 막지 않는다.
    logger.warn(`[campaignHold] 명의막힘 만료 조회 스킵: ${e.message}`);
  }
}

/**
 * Unlocked discovery only. Each dual campaign owns a separate lifecycle transaction;
 * never hold application rows while discovering/acquiring another campaign's lock.
 * Ordinary campaigns retain the existing autocommit/SKIP LOCKED path.
 */
async function sweepExpiredHolds(pool) {
  const { campaignHasDualChannels } = require('../utils/dualChannel');
  const { rows } = await pool.query('SELECT to_jsonb(rc) AS campaign FROM recruit_campaigns rc');
  const dualIds = rows.filter(r => campaignHasDualChannels(r.campaign)).map(r => String(r.campaign.id)).sort();
  const result = await sweepExpiredHoldsInTx(pool, { campaignIds: dualIds, exclude: true });
  if (result.expiredIds.length) await logIdentityBlockedExpiries(pool, result.expiredIds);
  for (const campaignId of dualIds) {
    const { withDualLifecycleInTx } = require('./dualChannelLifecycle.service');
    const part = await withDualLifecycleInTx({ db: pool, targets: [{ campaignId }], run: async client => {
      await client.query('SELECT id FROM recruit_campaigns WHERE id = $1 FOR UPDATE', [campaignId]);
      return sweepExpiredHoldsInTx(client, { campaignIds: [campaignId],
        dismissCap: Math.max(0, AUTO_DISMISS_CAP - result.autoDismissed) });
    } });
    if (part.expiredIds.length) await logIdentityBlockedExpiries(pool, part.expiredIds);
    for (const key of ['expired', 'autoDismissed', 'revived', 'closedPersisted']) result[key] += part[key];
  }
  const { expiredIds, ...counts } = result;
  return counts;
}

/**
 * Same-client core, no transaction ownership. Caller must prelock lifecycle and
 * campaign rows for included dual IDs; exclude=true is the ordinary-only path.
 * Recheck every original SQL predicate AFTER those locks, including closed backstop.
 */
async function sweepExpiredHoldsInTx(pool, { campaignIds, exclude = false, dismissCap = AUTO_DISMISS_CAP }) {
  const scope = (alias, param) => `${alias}campaign_id ${exclude ? '<> ALL' : '= ANY'}($${param}::text[])`;
  // ① grace 경과분만 만료(확정과 동일 경계 → 정시제출 경합 창 0). SKIP LOCKED = 확정 중 행 건너뜀(교착 0, 심판 J6).
  const exp = await pool.query(
    `UPDATE campaign_applications SET status = 'expired'
      WHERE id IN (
        SELECT id FROM campaign_applications
         WHERE status = 'applied' AND expires_at <= NOW() - make_interval(secs => $1)
           AND ${scope('', 2)}
         ORDER BY id
         FOR UPDATE SKIP LOCKED)
      RETURNING id`,
    [HOLD_GRACE_SEC, campaignIds]
  );
  // ①-2 명의 확인에 막혀 만료된 참여를 담당자 로그에 남긴다(보고서 원인 5 — 20일간 82건이 아무도
  //   모르게 만료됐다). 방금 만료된 id 만 보므로 같은 건이 두 번 쌓이지 않는다. 실패해도 스윕은 계속.
  // ② late 백필: 확정 못 한 주문의 provenance 링크가 있으면 관제 수동확정 목록에 노출
  await pool.query(
    `UPDATE campaign_applications a SET late_order_id = o.id
       FROM order_submissions o
      WHERE o.campaign_application_id = a.id AND o.deleted_at IS NULL
        AND a.status = 'expired' AND a.late_order_id IS NULL AND ${scope('a.', 1)}`, [campaignIds]
  );
  // ③ 되살리기 — 자동 취소확정한 뒤에 주문이 붙은 건은 다시 관제 목록으로 올린다.
  //   ★ 만료 직후 도착 주문은 confirmHoldInTx 의 late 경로가 status IN ('expired','cancelled') 조건으로
  //     late_order_id 를 채우므로, 이미 dismissed 여도 링크는 남는다. 이 단계가 없으면 그 줄이
  //     "취소확정"으로 가려져 **결제한 리뷰어가 조용히 누락된다**(자동화가 만드는 유일한 새 위험).
  //   ★ 되살리는 것은 시스템이 확정한 건('auto')뿐 — 사람이 미참여로 판단한 건은 되돌리지 않는다.
  //   ★ ② late 백필 **뒤**에 둔다(같은 사이클에서 방금 붙은 링크까지 본다).
  let revived = 0, autoDismissed = 0;
  if (AUTO_DISMISS_ON) {
    try {
      if (!exclude) await pool.query('SAVEPOINT hold_sweep_optional');
      const rev = await pool.query(
        `UPDATE campaign_applications a
            SET dismissed_at = NULL, dismissed_by = NULL
          WHERE a.dismissed_by = 'auto' AND a.dismissed_at IS NOT NULL AND ${scope('a.', 1)}
            AND (a.late_order_id IS NOT NULL OR a.order_submission_id IS NOT NULL
                 OR EXISTS (SELECT 1 FROM order_submissions o
                             WHERE o.campaign_application_id = a.id AND o.deleted_at IS NULL))
          RETURNING a.id`, [campaignIds]
      );
      revived = rev.rowCount;
      if (!exclude) {
        await pool.query('RELEASE SAVEPOINT hold_sweep_optional');
        await pool.query('SAVEPOINT hold_sweep_optional');
      }
      if (revived) logger.info(`[campaignHold] 자동 취소확정 되살림(기구매 도착): ${rev.rows.map(r => r.id).join(',')}`);

      // ④ 자동 취소확정 — (만료 | 취소) && 주문 흔적 0. 상태는 그대로 두고 마커만 붙인다.
      //   ★ status 는 손대지 않는다(만료는 'expired' 그대로) = ② late 백필이 status='expired' 조건이라,
      //     'cancelled' 로 바꾸면 뒤늦게 도착한 주문의 링크 백필 경로가 끊긴다.
      //     취소(cancelled) 줄에는 그 백필이 원래 닿지 않지만, 되살리기가 주문 원장 역참조(EXISTS)도
      //     보므로 링크 컬럼 없이도 감지된다 — 그래서 백필 조건을 넓히지 않았다(지각 배지 노이즈 방지).
      //   ★ quota/유효홀드는 시각 기준이라 이 마커는 정원·상태 계산에 일절 영향 없다(078 규율).
      const dis = dismissCap > 0 ? await pool.query(
        `UPDATE campaign_applications SET dismissed_at = NOW(), dismissed_by = 'auto'
          WHERE id IN (
            SELECT a.id FROM campaign_applications a
             WHERE a.status IN ('expired', 'cancelled') AND a.dismissed_at IS NULL AND ${scope('a.', 2)}
               AND a.late_order_id IS NULL AND a.order_submission_id IS NULL
               AND NOT EXISTS (SELECT 1 FROM order_submissions o
                                WHERE o.campaign_application_id = a.id AND o.deleted_at IS NULL)
             ORDER BY a.id
             LIMIT $1
             FOR UPDATE SKIP LOCKED)
          RETURNING id`,
        [dismissCap, campaignIds]
      ) : { rowCount: 0 };
      autoDismissed = dis.rowCount;
      if (!exclude) await pool.query('RELEASE SAVEPOINT hold_sweep_optional');
    } catch (e) {
      if (!exclude) {
        await pool.query('ROLLBACK TO SAVEPOINT hold_sweep_optional');
        await pool.query('RELEASE SAVEPOINT hold_sweep_optional');
      }
      // fail-soft: 자동 정리가 실패해도 만료 마킹·late 백필·closed 백스톱은 그대로 굴러가야 한다.
      logger.warn(`[campaignHold] 자동 취소확정 스킵: ${e.message}`);
    }
  }

  // ③ closed 영속 백스톱(soft_full 영구표류 방지). ★ 후보를 먼저 뽑고 시트 일정 캠페인은 제외 —
  //    영속하면 시트에 날짜를 추가해도 재개되지 않기 때문(063 자동 재개 보장).
  const cand = await pool.query(
    `SELECT rc.id, rc.linked_sheet_id, rc.linked_tab_gid, rc.linked_tab_name FROM recruit_campaigns rc
      WHERE rc.participation_mode AND rc.status = 'active' AND rc.recruit_total > 0
        AND rc.id ${exclude ? '<> ALL' : '= ANY'}($1::text[])
        AND (SELECT COUNT(*) FROM campaign_applications ca
              WHERE ca.campaign_id = rc.id AND ca.status = 'submitted') >= rc.recruit_total`, [campaignIds]
  );
  let ids = cand.rows.map(r => r.id);
  if (ids.length) {
    try {
      const { deriveSchedules, scheduleFor } = require('./campaignSchedule.service');
      const tabs = cand.rows
        .filter(r => r.linked_sheet_id && r.linked_tab_gid)
        .map(r => ({ sheetId: r.linked_sheet_id, tabGid: String(r.linked_tab_gid) }));
      const m = await deriveSchedules(pool, tabs);
      ids = cand.rows.filter(r => !scheduleFor(m, r)).map(r => r.id);
    } catch (_) { /* 판정 실패 = 기존 동작(전부 영속)으로 폴백 */ }
  }
  /* ★★ 결정 434(PR #1897 리뷰 ②) — 영수증리뷰 공고도 제외한다(maybePersistClosed 와 같은 판정 `_isReceiptLinked`).
       여기서 닫으면 maybePersistClosed 의 제외가 다음 분까지만 미뤄질 뿐 — 영수증이 다 나간 공고가 closed 로 굳어,
       리뷰 전 취소·줄 삭제로 돌아온 영수증을 다음 참여자가 받지 못한다(상태 엔진의 status 게이트). 남은 0장은 상태 엔진이 soft_full 로 보여 준다.
       ★ 후보(정원만큼 확정된 활성 공고)에만 묻는다 · 판정 실패 = 영수증으로 본다(영속하지 않음 — 표시는 상태 엔진이 그대로 「가득」). */
  if (ids.length) {
    const keep = [];
    for (const r of cand.rows) {
      if (!ids.includes(r.id)) continue;
      if (await _isReceiptLinked(pool, r.linked_sheet_id, r.linked_tab_name)) continue;
      keep.push(r.id);
    }
    ids = keep;
  }
  let closedCount = 0;
  if (ids.length) {
    const closed = await pool.query(
      `UPDATE recruit_campaigns SET status = 'closed', updated_at = NOW()
        WHERE id = ANY($1) AND status = 'active' AND recruit_total > 0
          AND (SELECT COUNT(*) FROM campaign_applications ca
                WHERE ca.campaign_id = recruit_campaigns.id AND ca.status = 'submitted') >= recruit_total
        RETURNING id`, [ids]);
    closedCount = closed.rowCount;
    if (closedCount) logger.info(`[campaignHold] closed 영속(백스톱): ${closed.rows.map(r => r.id).join(',')}`);
  }
  return { expired: exp.rowCount, autoDismissed, revived, closedPersisted: closedCount, expiredIds: exp.rows.map(r => r.id) };
}

module.exports = { HOLD_GRACE_SEC, tabMatchesCampaign, maybePersistClosed, maybeReopenAfterQuotaIncrease, confirmHoldInTx, detectIdentityDrift, sweepExpiredHolds, logIdentityBlockedExpiries };
