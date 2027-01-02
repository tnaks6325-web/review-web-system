/**
 * 연결 작업오더 ↔ 모집공고 정원 동기화.
 *
 * 두 테이블의 총모집은 화면상 같은 업무 값을 뜻한다. 과거에는 공고 생성 시에만
 * work_orders.recruit_count를 프리필해서, 어느 한쪽을 나중에 고치면 반대쪽이
 * 조용히 남는 드리프트가 생겼다. 이 모듈만 두 방향 쓰기를 담당한다.
 */
const pool = require('../db/pool');

// Read-only preflight, before ANY existing L1/tab/row lock. Do not infer dual from
// request flags. Loading the lifecycle module is unnecessary for ordinary work.
async function _dualScopeForTargets(client, targets) {
  const { campaignHasDualChannels } = require('../utils/dualChannel');
  const campaigns = [];
  for (const t of targets) {
    let result;
    if (t.campaignId) result = await client.query('SELECT to_jsonb(c) AS campaign FROM recruit_campaigns c WHERE c.id=$1', [t.campaignId]);
    else if (t.workOrderId) result = await client.query(`SELECT to_jsonb(c) AS campaign FROM recruit_campaigns c
      WHERE c.source_work_order_id=$1 OR c.id=(SELECT linked_campaign_id FROM work_orders WHERE id=$1)`, [t.workOrderId]);
    else result = await client.query(`SELECT to_jsonb(c) AS campaign FROM recruit_campaigns c
      WHERE c.linked_sheet_id=$1 AND (c.linked_tab_name=$2 OR ($3<>'' AND c.linked_tab_gid=$3))`, [t.sheetId,t.tabName,t.tabGid || '']);
    campaigns.push(...result.rows.map(r => r.campaign));
  }
  // Slot helpers can lock other campaigns sharing the tab. Discover that entire
  // set NOW, not after L1/campaign/participant locks have already been acquired.
  const resolvedTargets = targets.slice();
  const tabs = new Map();
  for (const c of campaigns) if (c?.linked_sheet_id && c?.linked_tab_name) {
    const t = { sheetId: c.linked_sheet_id, tabName: c.linked_tab_name, tabGid: c.linked_tab_gid || '' };
    tabs.set(JSON.stringify(t), t);
  }
  for (const t of tabs.values()) {
    resolvedTargets.push(t);
    const { rows } = await client.query(`SELECT to_jsonb(c) AS campaign FROM recruit_campaigns c
      WHERE c.linked_sheet_id=$1 AND (c.linked_tab_name=$2 OR ($3<>'' AND c.linked_tab_gid=$3))`, [t.sheetId,t.tabName,t.tabGid]);
    campaigns.push(...rows.map(r => r.campaign));
  }
  if (!campaigns.some(campaignHasDualChannels)) return null;
  return require('./dualChannelLifecycle.service').discoverDualScope(client, resolvedTargets);
}

async function _prelockDualInTx(client, targets) {
  const scope = await _dualScopeForTargets(client, targets);
  if (scope) {
    const life = require('./dualChannelLifecycle.service');
    await life.lockDualScopeInTx(client, scope);
    await life.assertDualProvenanceUnchanged(client, scope);
  }
  return scope;
}

// InTx callers acquire lifecycle before entering this module's L1/tab/row layer.
// Never try to repair missing coverage by taking an upper lock after a lower one.
async function _assertDualPrelocked(client, targets, lockedScope) {
  const current = await _dualScopeForTargets(client, targets);
  if (current && (!lockedScope || current.campaignIds.some(id => !lockedScope.campaignIds?.includes(id)))) {
    throw quotaError('동시진행 작업을 먼저 잠근 뒤 다시 시도해 주세요.', 'dual_lifecycle_prelock_required');
  }
  if (lockedScope) await require('./dualChannelLifecycle.service').assertDualProvenanceUnchanged(client, lockedScope);
}


function quota(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

function quotaError(message, code = 'recruit_quota_invalid') {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * 화면에 보여줄 총정원만 결정한다. 레거시 공고의 recruit_total=0은 기존에는
 * "무제한"이라는 뜻이기도 했으므로 DB 값을 쓰거나 참여 판정을 바꾸지 않는다.
 * 연결 작업오더에 양수 모집인원이 있을 때에만 표시용 대체값으로 사용한다.
 */
function displayRecruitTotal(campaignTotal, workOrderTotal) {
  const campaign = quota(campaignTotal);
  if (campaign > 0) return { total: campaign, source: 'campaign' };
  const workOrder = quota(workOrderTotal);
  return workOrder > 0
    ? { total: workOrder, source: 'work_order' }
    : { total: 0, source: 'none' };
}

/** 작업보드 슬롯 증감량. 참여/주문 정보가 있는 행은 어떤 경우에도 제거 대상이 아니다. */
function worktableSlotDelta({ current = 0, protectedCount = 0, target = 0 } = {}) {
  const live = quota(current);
  const fixed = quota(protectedCount);
  const next = quota(target);
  if (next < fixed) {
    throw quotaError('이미 참여자 또는 구매양식이 있는 작업보드 인원보다 낮게 목표 인원을 설정할 수 없습니다.', 'recruit_quota_worktable_below_used');
  }
  return { target: next, add: Math.max(0, next - live), retire: Math.max(0, live - next) };
}

function _worktableSlotEmpty(row) {
  return !String(row.reviewer_name || '').trim()
    && !String(row.recipient_name || '').trim()
    && !String(row.phone8 || '').trim()
    && !row.order_submission_id;
}

/**
 * 연결된 무시트 작업표의 활성 슬롯 수를 목표 인원과 일치시킨다.
 * 호출자는 동일 트랜잭션에서 작업오더/공고 정원을 갱신하므로, 슬롯 축소 실패 시
 * 두 저장값도 함께 롤백된다. 투영 장부 재생성은 커밋 후 별도 수행한다.
 */
async function syncWorktableSlotsInTx(client, campaign, target, by = 'quota-sync', { preferRetireIds = null, protectIds = null } = {}) {
  if (!campaign || !campaign.linked_sheet_id || !campaign.linked_tab_name) return { synced: false, reason: 'no_worktable_link' };
  const { isSheetless } = require('../utils/sheetlessScope');
  if (!await isSheetless(client, campaign.linked_sheet_id, campaign.linked_tab_name)) return { synced: false, reason: 'not_sheetless' };
  // 작업표는 탭 단위의 물리 행이라 두 공고가 같은 활성 탭을 공유하면 현재 공고의
  // 정원만으로 줄 수를 맞출 수 없다. 그 상태에서 빈 행을 정리하면 다른 공고의
  // 준비 자리를 지울 수 있으므로, 탭 단위 목표를 별도로 만들기 전까지는 안전하게 건너뛴다.
  if (campaign.id) {
    const { rows: shared } = await client.query(
      `SELECT id FROM recruit_campaigns
        WHERE participation_mode AND status='active' AND archived_at IS NULL
          AND linked_sheet_id=$1 AND linked_tab_name=$2
        FOR UPDATE`,
      [campaign.linked_sheet_id, campaign.linked_tab_name]
    );
    if (shared.some(r => String(r.id) !== String(campaign.id))) {
      return { synced: false, reason: 'shared_worktable', sharedCampaignIds: shared.map(r => String(r.id)) };
    }
  }
  const { rows } = await client.query(
    `SELECT id, seq, tab_gid, reviewer_name, recipient_name, phone8, order_submission_id
       FROM campaign_participants
      WHERE sheet_id=$1 AND tab_name=$2 AND deleted_at IS NULL AND active=TRUE
      ORDER BY seq FOR UPDATE`, [campaign.linked_sheet_id, campaign.linked_tab_name]
  );
  const fixed = rows.filter(r => !_worktableSlotEmpty(r));
  const delta = worktableSlotDelta({ current: rows.length, protectedCount: fixed.length, target });
  await _assertQnaCalendarUnchanged(client, campaign, delta);
  if (delta.retire) {
    // 7단계-④: 지우거나 마감한 선택지의 빈 줄을 먼저 정리한다(preferRetireIds) — 나머지는 종전대로 뒤에서부터
    // ★ 결정 394: 사람 기록이 달린 빈 줄(protectIds)은 **맨 뒤 순위**로만 미룬다(막지 않는다 — 막으면 오늘 되는 인원 저장이
    //   recruit_quota_worktable_below_used 로 새로 막힌다). 넘기지 않으면 종전 순서 그대로.
    const prefer = id => (preferRetireIds && preferRetireIds.has(String(id)) ? 0 : (protectIds && protectIds.has(String(id)) ? 2 : 1));
    const ids = rows.filter(_worktableSlotEmpty).sort((a, b) => (prefer(a.id) - prefer(b.id)) || (Number(b.seq) - Number(a.seq))).slice(0, delta.retire).map(r => r.id);
    if (ids.length !== delta.retire) throw quotaError('줄일 수 있는 빈 작업보드 슬롯이 부족합니다.', 'recruit_quota_worktable_below_used');
    await client.query(
      `UPDATE campaign_participants
          SET deleted_at=NOW(), active=FALSE, updated_by=$2, updated_at=NOW()
        WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`,
      [ids, String(by).slice(0, 100)]
    );
  }
  if (delta.add) {
    // 은퇴한 행도 (sheet_id, tab_name, seq) 유니크키를 차지한다. 활성 행만 기준으로
    // 다시 1번부터 만들면 재증원 때 충돌하므로 탭 전체의 최댓값 뒤에만 추가한다.
    const { rows: seqRows } = await client.query(
      `SELECT COALESCE(MAX(seq), 0)::int AS max_seq FROM campaign_participants WHERE sheet_id=$1 AND tab_name=$2`,
      [campaign.linked_sheet_id, campaign.linked_tab_name]
    );
    // ★ 빈 표면 1번 줄(열 이름 줄 · 결정 098)을 비우고 2번부터 만든다 — 1번 줄은 검색 명단에서 빠진다.
    const maxSeq = Math.max(1, Number(seqRows[0] && seqRows[0].max_seq) || 0);
    const tabGid = rows.find(r => r.tab_gid != null)?.tab_gid || null;
    for (let i = 0; i < delta.add; i++) {
      await client.query(
        `INSERT INTO campaign_participants
           (sheet_id, tab_gid, tab_name, seq, row_json, workboard_id, source, updated_by, updated_at)
         VALUES ($1,$2,$3,$4,'{}'::jsonb,
           (SELECT tc.workboard_id FROM tab_configs tc
             JOIN workboards w ON w.id=tc.workboard_id AND w.state='active'
            WHERE tc.sheet_id=$1 AND tc.tab_name=$3 LIMIT 1),
           'worktable',$5,NOW())`,
        [campaign.linked_sheet_id, tabGid, campaign.linked_tab_name, maxSeq + i + 1, String(by).slice(0, 100)]
      );
    }
  }
  return { synced: true, ...delta, sheetId: campaign.linked_sheet_id, tabName: campaign.linked_tab_name };
}

/** 작업오더 저장 전의 fail-fast 검사. 실제 증감은 동기화 트랜잭션에서 한 번만 한다. */
/* ★★ Q&A체험단(결정 321 · 사용자 확정 2026-11-03) — 줄 = 날짜별 자리라 건수를 바꾸면 자리표와 어긋난다.
   접수 뒤 건수 변경은 막고(저장 전 확인 · 같은 트랜잭션의 정원 저장도 함께 롤백), 늘리려면 일정 끝 「추가 모집」으로 한다.
   ★ 확인(assert)과 실제 맞추기(sync) 두 곳이 이 함수 하나를 탄다 — 한쪽만 막으면 저장 뒤 실패가 된다. */
// 이름은 Q&A 시절 그대로 — 결정 407 부터 예약리뷰 자리표 탭도 같은 함수가 막는다(확인·맞추기 두 곳이 이것 하나를 탄다).
async function _assertQnaCalendarUnchanged(client, campaign, delta) {
  if (!(delta && (delta.retire || delta.add))) return;
  if (await require('./qnaSlots.service').isQnaTab(client, campaign.linked_sheet_id, campaign.linked_tab_name)) {
    throw quotaError('Q&A 작업은 접수 뒤 건수를 바꿀 수 없습니다 — 일정이 끝날 때 「추가 모집」으로 늘려 주세요.', 'recruit_quota_qna_locked');
  }
  /* ★★ 네이버예약리뷰(결정 407) — 줄 = 업체가 정한 날짜별 자리. 총 건수로 줄을 늘리거나 줄이면 날짜별 인원이 어긋난다
     (늘린 줄은 날짜가 없고, 줄인 줄은 그날 자리를 지운다). 판정 실패 = 예약 탭으로 본다(막음). */
  if (await require('./bookingSlots.service').isBookingTab(client, campaign.linked_sheet_id, campaign.linked_tab_name)) {
    throw quotaError('네이버예약리뷰 작업은 접수 뒤 건수를 바꿀 수 없습니다 — 날짜별 인원은 업체가 정한 값입니다.', 'recruit_quota_booking_locked');
  }
  /* ★★ 영수증리뷰(결정 420) — 줄 = AE 가 붙인 영수증 한 장. 총 건수로 줄을 늘리면 영수증 없는 자리가 생기고, 줄이면 영수증 자리가 지워진다.
     판정 실패 = 영수증 탭으로 본다(막음). */
  if (await require('./receiptPool.service').isReceiptPoolTab(client, campaign.linked_sheet_id, campaign.linked_tab_name)) {
    throw quotaError('영수증리뷰 작업은 접수 뒤 건수를 바꿀 수 없습니다 — 모집 인원은 붙인 영수증 장수입니다.', 'recruit_quota_receipt_locked');
  }
}

async function assertWorktableSlotsInTx(client, campaign, target) {
  if (!campaign || !campaign.linked_sheet_id || !campaign.linked_tab_name) return { checked: false, reason: 'no_worktable_link' };
  const { isSheetless } = require('../utils/sheetlessScope');
  if (!await isSheetless(client, campaign.linked_sheet_id, campaign.linked_tab_name)) return { checked: false, reason: 'not_sheetless' };
  if (campaign.id) {
    const { rows: shared } = await client.query(
      `SELECT id FROM recruit_campaigns
        WHERE participation_mode AND status='active' AND archived_at IS NULL
          AND linked_sheet_id=$1 AND linked_tab_name=$2
        FOR UPDATE`,
      [campaign.linked_sheet_id, campaign.linked_tab_name]
    );
    if (shared.some(r => String(r.id) !== String(campaign.id))) {
      return { checked: false, reason: 'shared_worktable', sharedCampaignIds: shared.map(r => String(r.id)) };
    }
  }
  const { rows } = await client.query(
    `SELECT reviewer_name, recipient_name, phone8, order_submission_id
       FROM campaign_participants
      WHERE sheet_id=$1 AND tab_name=$2 AND deleted_at IS NULL AND active=TRUE FOR UPDATE`,
    [campaign.linked_sheet_id, campaign.linked_tab_name]
  );
  const delta = worktableSlotDelta({ current: rows.length, protectedCount: rows.filter(r => !_worktableSlotEmpty(r)).length, target });
  await _assertQnaCalendarUnchanged(client, campaign, delta);
  return { checked: true, ...delta };
}

async function rebuildWorktableProjection(worktable, by, force = false) {
  if (!worktable || !worktable.synced || (!force && !worktable.add && !worktable.retire)) return worktable;
  const { rebuildLedgers } = require('./sheetlessLedger.service');
  const rebuilt = await rebuildLedgers({ sheetId: worktable.sheetId, tabName: worktable.tabName, by: String(by).slice(0, 100) });
  return { ...worktable, projection: { mirrorRows: rebuilt.mirrorRows, indexRows: rebuilt.indexRows } };
}

/**
 * 중복 줄 정리처럼 정원을 직접 바꾸지 않는 행 정리 뒤, 단일 연결 공고의 목표보다
 * 활성 작업표가 작아졌을 때 빈 슬롯만 보충한다. 여러 공고가 한 작업표를 공유하면
 * 어느 공고의 정원을 쓸지 추측하지 않고 건너뛴다.
 *
 * 이 함수는 초과 행을 줄이지 않는다. 삭제 작업의 후속 보충 전용이라 현재 행이 목표
 * 이상이면 그대로 둔다. 실제 campaign_participants 쓰기는 기존 정원 동기화 한 벌을 쓴다.
 */
async function replenishWorktableSlotsToLinkedQuota({ sheetId, tabName, by = 'quota-replenish' } = {}) {
  if (!sheetId || !tabName) return { synced: false, reason: 'bad_target', add: 0 };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const lockedScope = await _prelockDualInTx(client, [{ sheetId, tabName }]);
    const result = await replenishWorktableSlotsToLinkedQuotaInTx(client, { sheetId, tabName, by, lockedScope });
    await client.query(result.synced ? 'COMMIT' : 'ROLLBACK');
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    throw err;
  } finally { client.release(); }
}

/** Caller prelocks lifecycle; this core starts at the existing tab/row layer. */
async function replenishWorktableSlotsToLinkedQuotaInTx(client, { sheetId, tabName, by = 'quota-replenish', lockedScope } = {}) {
  if (!sheetId || !tabName) return { synced: false, reason: 'bad_target', add: 0 };
  await _assertDualPrelocked(client, [{ sheetId, tabName }], lockedScope);
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',
      [`sheetless_worktable:${sheetId}:${tabName}`]);
    const { rows } = await client.query(
      `SELECT rc.id, rc.linked_sheet_id, rc.linked_tab_name, rc.linked_tab_gid,
              rc.recruit_total, rc.status, rc.source_work_order_id,
              (
                SELECT w.recruit_count
                  FROM work_orders w
                 WHERE w.deleted_at IS NULL
                   AND (NULLIF(w.linked_campaign_id, '') = rc.id
                     OR NULLIF(rc.source_work_order_id, '') = w.id)
                 ORDER BY (NULLIF(w.linked_campaign_id, '') = rc.id) DESC, w.updated_at DESC
                 LIMIT 1
              ) AS work_order_recruit_total
         FROM recruit_campaigns rc
        WHERE rc.linked_sheet_id=$1 AND rc.linked_tab_name=$2
          AND rc.archived_at IS NULL
        ORDER BY rc.updated_at DESC
        FOR UPDATE OF rc`, [sheetId, tabName]
    );
    await _assertDualPrelocked(client, [{ sheetId, tabName }], lockedScope);
    const open = rows.filter(r => r.status === 'draft' || r.status === 'active');
    const tier = open.length ? open : rows;
    if (tier.length !== 1) {
      return { synced: false, reason: tier.length ? 'shared_worktable' : 'no_campaign', add: 0 };
    }
    const campaign = tier[0];
    const target = displayRecruitTotal(campaign.recruit_total, campaign.work_order_recruit_total).total;
    if (target <= 0) {
      return { synced: false, reason: 'no_positive_quota', add: 0 };
    }
    const { rows: liveRows } = await client.query(
      `SELECT COUNT(*)::int AS live
         FROM campaign_participants
        WHERE sheet_id=$1 AND tab_name=$2 AND deleted_at IS NULL AND active=TRUE`,
      [sheetId, tabName]
    );
    const live = Number(liveRows[0] && liveRows[0].live) || 0;
    // 초과 표는 이 보충 경로의 대상이 아니다. 보호 행이 목표보다 많아도 축소 판정에
    // 넣지 않으므로, 이미 존재하는 행을 건드리거나 오류로 보고하지 않는다.
    if (live >= target) {
      return { synced: false, reason: 'already_at_or_above_target', target, current: live, add: 0 };
    }
    const checked = await assertWorktableSlotsInTx(client, campaign, target);
    if (!checked.checked || checked.add <= 0) {
      return { ...checked, synced: false, reason: checked.reason || 'already_at_or_above_target', add: 0 };
    }
    const synced = await syncWorktableSlotsInTx(client, campaign, target, by);
    return synced;
}

// 과거의 빈 초과 슬롯만 정리한다. 수동 진단 API와 자동 복구 크론이 같은 경로를 사용한다.
// 잠금 뒤 기존 정원 동기화의 보호 규칙을 재사용하므로 참여·주문 행은 절대 은퇴하지 않는다.
async function cleanupOverflowEmptyWorktableSlots({ dryRun = true, limit = 200, by = 'overflow-cleanup' } = {}) {
  const cap = Math.min(Math.max(parseInt(limit, 10) || 200, 1), 1000);
  // renumberTab은 대형 비정상 표를 부분 번호정리하지 않도록 상한을 둔다. 초과 탭을
  // 먼저 줄이고 부분 번호만 재생성하면 중복 번호를 새로 만들 수 있으므로 자동 정리 대상에서 제외한다.
  const { MAX_RENUMBER_ROWS } = require('../utils/rowNumbering');
  const pendingBy = `overflow-cleanup-pending:${String(by).slice(0, 70)}`;
  const rebuiltBy = `overflow-cleanup-rebuilt:${String(by).slice(0, 70)}`;
  const { rows: campaigns } = await pool.query(
    `WITH candidates AS (
       SELECT rc.id, rc.linked_sheet_id, rc.linked_tab_name, rc.linked_tab_gid, rc.recruit_total, rc.updated_at,
              COUNT(cp.id) FILTER (WHERE cp.deleted_at IS NULL AND cp.active = TRUE) AS live_slots,
              COUNT(cp.id) FILTER (WHERE cp.deleted_at IS NULL AND cp.active = TRUE
                AND NULLIF(btrim(COALESCE(cp.reviewer_name, '')), '') IS NULL
                AND NULLIF(btrim(COALESCE(cp.recipient_name, '')), '') IS NULL
                AND NULLIF(btrim(COALESCE(cp.phone8, '')), '') IS NULL
                AND cp.order_submission_id IS NULL) AS empty_slots,
              BOOL_OR(cp.deleted_at IS NOT NULL AND cp.updated_by LIKE 'overflow-cleanup-pending:%') AS pending_projection
         FROM recruit_campaigns rc
         JOIN tab_configs tc ON tc.sheet_id = rc.linked_sheet_id AND tc.tab_name = rc.linked_tab_name
                            AND COALESCE(tc.sheetless, FALSE) = TRUE
         LEFT JOIN campaign_participants cp ON cp.sheet_id = rc.linked_sheet_id AND cp.tab_name = rc.linked_tab_name
        WHERE rc.participation_mode AND rc.status = 'active' AND rc.archived_at IS NULL
          AND COALESCE(rc.recruit_total, 0) > 0
          AND COALESCE(rc.recruit_total, 0) <= ${Number(MAX_RENUMBER_ROWS) || 5000}
          AND COALESCE(rc.linked_sheet_id, '') <> '' AND COALESCE(rc.linked_tab_name, '') <> ''
          AND NOT EXISTS (
            SELECT 1 FROM recruit_campaigns shared
             WHERE shared.id <> rc.id
               AND shared.participation_mode AND shared.status = 'active' AND shared.archived_at IS NULL
               AND shared.linked_sheet_id = rc.linked_sheet_id AND shared.linked_tab_name = rc.linked_tab_name
          )
       GROUP BY rc.id, rc.linked_sheet_id, rc.linked_tab_name, rc.linked_tab_gid, rc.recruit_total, rc.updated_at
     )
     SELECT id, linked_sheet_id, linked_tab_name, linked_tab_gid, recruit_total, pending_projection
       FROM candidates
      WHERE (live_slots > recruit_total AND empty_slots >= live_slots - recruit_total)
         OR COALESCE(pending_projection, FALSE)
      ORDER BY updated_at DESC LIMIT $1`, [cap]);
  const out = { ok: true, dryRun: !!dryRun, scanned: campaigns.length, retired: 0, skipped: 0, items: [] };
  for (let campaign of campaigns) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const lockedScope = await _prelockDualInTx(client, [{ campaignId: campaign.id }, {
        sheetId: campaign.linked_sheet_id, tabName: campaign.linked_tab_name,
      }]);
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',
        [`sheetless_worktable:${campaign.linked_sheet_id}:${campaign.linked_tab_name}`]);
      // Candidate totals/links are advisory only. Re-read under lifecycle + tab + campaign row locks.
      const { rows: current } = await client.query(`SELECT rc.* FROM recruit_campaigns rc
        WHERE rc.id=$1 AND rc.participation_mode AND rc.status='active'
          AND rc.archived_at IS NULL AND rc.recruit_total > 0 FOR UPDATE`, [campaign.id]);
      if (!current.length || current[0].linked_sheet_id !== campaign.linked_sheet_id
          || current[0].linked_tab_name !== campaign.linked_tab_name) {
        await client.query('ROLLBACK'); out.skipped++; continue;
      }
      campaign = { ...campaign, ...current[0] };
      await _assertDualPrelocked(client, [{ campaignId: campaign.id }, { sheetId: campaign.linked_sheet_id, tabName: campaign.linked_tab_name }], lockedScope);
      const checked = await assertWorktableSlotsInTx(client, campaign, campaign.recruit_total);
      const retryProjection = !!campaign.pending_projection;
      if (checked.checked && checked.target > Number(MAX_RENUMBER_ROWS)) {
        await client.query('ROLLBACK');
        out.skipped++;
        out.items.push({ campaignId: campaign.id, reason: 'renumber_limit', target: checked.target });
        continue;
      }
      if (!checked.checked || (!checked.retire && !retryProjection)) { await client.query('ROLLBACK'); out.skipped++; continue; }
      if (dryRun) {
        await client.query('ROLLBACK');
        out.items.push({ campaignId: campaign.id, sheetId: campaign.linked_sheet_id, tabName: campaign.linked_tab_name,
          target: checked.target, wouldRetire: checked.retire, wouldRebuildProjection: retryProjection || !!checked.retire });
        continue;
      }
      const changed = checked.retire
        ? await syncWorktableSlotsInTx(client, campaign, campaign.recruit_total, pendingBy)
        : { synced: true, add: 0, retire: 0, sheetId: campaign.linked_sheet_id, tabName: campaign.linked_tab_name, target: checked.target };
      if (checked.retire) await client.query('COMMIT');
      else await client.query('ROLLBACK');
      // 슬롯 은퇴 뒤 화면 번호는 DB seq와 별개로 활성 행 1..N 이어야 한다. 수동 버튼을
      // 누르지 않아도 자동 복구 한 번으로 행 수·마지막 번호·투영 원장을 함께 맞춘다.
      let numbering = null;
      if (checked.retire || retryProjection) {
        const { renumberTab } = require('./rowNumbering.service');
        numbering = await renumberTab({
          sheetId: campaign.linked_sheet_id,
          tabName: campaign.linked_tab_name,
          by: String(by).slice(0, 100),
          rebuild: false,
        });
      }
      const rebuilt = await rebuildWorktableProjection(changed, by, retryProjection);
      await pool.query(
        `UPDATE campaign_participants
            SET updated_by=$3, updated_at=NOW()
          WHERE sheet_id=$1 AND tab_name=$2 AND deleted_at IS NOT NULL
            AND updated_by LIKE 'overflow-cleanup-pending:%'`,
        [campaign.linked_sheet_id, campaign.linked_tab_name, rebuiltBy]
      );
      out.retired += changed.retire || 0;
      out.items.push({ campaignId: campaign.id, sheetId: campaign.linked_sheet_id, tabName: campaign.linked_tab_name,
        target: changed.target,
        retired: changed.retire || 0, numbering, projection: rebuilt.projection || null });
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      out.items.push({ campaignId: campaign.id, error: err.message, code: err.code || null });
    } finally { client.release(); }
  }
  return out;
}

/**
 * 그 공고에 연결된 작업오더 1건(읽기 전용).
 *
 * ★★ **짝짓기 규칙 단일 출처** — 역방향 링크(`work_orders.linked_campaign_id`) 우선 →
 *   정방향(`recruit_campaigns.source_work_order_id`), 같으면 최근 수정 오더. 067 백필·정원
 *   폴백·혼합 조합 프리필이 **같은 오더**를 봐야 "정원은 A 오더, 조합은 B 오더"가 안 생긴다.
 * ★ 소프트삭제된 오더는 근거가 아니다.
 * ★ 컬럼 이름은 화이트리스트 정규식으로 검증한다(문자열 조립 — 주입 차단).
 */
/* ★★ 짝짓기 SQL 조각 — 소비처가 늘어도 **규칙은 여기 한 곳**이다.
   역방향 링크(`work_orders.linked_campaign_id`) 우선 → 정방향(`recruit_campaigns.source_work_order_id`),
   같으면 최근 수정 오더. 067 백필·정원 폴백·혼합 조합·유입방식이 전부 이 조각을 태운다. */
const LINKED_WO_ON = `((NULLIF(w.linked_campaign_id, '') = c.id) OR (NULLIF(c.source_work_order_id, '') = w.id))`;
const LINKED_WO_ORDER = `(NULLIF(w.linked_campaign_id, '') = c.id) DESC, w.updated_at DESC`;

/* ★★ 결정 246 — 작업오더 하나에 살아 있는(보관 안 된) 모집공고는 하나. 공고 생성과 보관 해제가 같이 쓴다.
   ★ 짝짓기는 위 LINKED_WO_ON(역방향·정방향 둘 다) — 정방향만 보면 역방향으로만 이어진 옛 공고를 놓친다(Codex PR #1632).
   ★ 확인은 반드시 lockWorkOrderCampaigns 를 쥔 같은 트랜잭션 안에서 — 잠금 밖 확인은 동시 생성 둘 다 통과(완화 금지). */
const workOrderCampaignLockKey = (woId) => 'recruit_campaign_wo:' + String(woId || '').trim();
const _woIdList = (ids) => [...new Set((ids || []).map(x => String(x || '').trim()).filter(Boolean))].sort();

/** 같은 오더끼리 직렬화 — 여러 오더면 정렬 순서로 잡아 교착을 피한다. */
async function lockWorkOrderCampaigns(db, woIds) {
  for (const id of _woIdList(woIds)) {
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [workOrderCampaignLockKey(id)]);
  }
}

/** 그 오더(들)에 짝지어진 살아 있는 공고 1건(가장 먼저 만든 것) — 없으면 null. */
async function liveCampaignForWorkOrders(db, woIds, excludeCampaignId) {
  const ids = _woIdList(woIds);
  if (!ids.length) return null;
  const { rows } = await db.query(
    `SELECT c.id, c.title FROM recruit_campaigns c
      WHERE c.archived_at IS NULL AND c.id <> $2
        AND (NULLIF(c.source_work_order_id, '') = ANY($1::text[])
             OR EXISTS (SELECT 1 FROM work_orders w
                         WHERE w.id = ANY($1::text[]) AND w.deleted_at IS NULL AND ${LINKED_WO_ON}))
      ORDER BY c.created_at ASC NULLS LAST, c.id ASC LIMIT 1`,
    [ids, String(excludeCampaignId || '')]);
  return rows[0] || null;
}

/**
 * 작업오더의 역방향 링크(linked_campaign_id)를 **바꾸는** 쓰기 전 검사 — 같은 트랜잭션의 client 로 부른다.
 * ★ 결정 246: 역방향 링크도 짝짓기(LINKED_WO_ON)의 한쪽이라, 살아 있는 공고 A 와 짝인 오더를 B 로 돌리면
 *   잠금·확인 없이 A·B 둘 다 그 오더의 살아 있는 공고가 된다(Codex PR #1632).
 * ★ 값이 그대로(또는 빈 값 = 변경 없음)면 검사하지 않는다 — 상태 변경 등이 현재 값을 다시 보내도 막지 않게.
 * @returns {Promise<null|{status:number, body:object}>} null = 진행, 아니면 그대로 응답한다.
 */
/* ★★ 잠금 순서(2026-10-20 1단계 · 완화 금지): **L1 오더 단위 잠금(recruit_campaign_wo:) → 행 잠금**.
   반대 순서(행 → L1)가 한 곳이라도 남으면, L1 을 먼저 쥔 다른 저장과 서로 기다리며 교착(40P01)한다. */
async function guardWorkOrderLinkChange(client, woId, nextCampaignId) {
  const next = String(nextCampaignId == null ? '' : nextCampaignId).trim();
  if (!next || !woId) return null;
  const { rows: pre } = await client.query('SELECT linked_campaign_id FROM work_orders WHERE id = $1', [woId]);
  if (!pre.length) return null;
  if (String(pre[0].linked_campaign_id || '').trim() === next) {
    /* ★ 같은 값(=변경 없음): 종전처럼 **오더 행을 잠근 채** 진행한다(L1 없이 — 종전 계약 그대로).
       잠그지 않고 돌려보내면 그 사이 다른 저장이 연결을 바꾼 뒤 호출자의 UPDATE 가 옛 값을 되써
       그 변경이 조용히 사라진다(Codex PR #1660 P1). 잠근 뒤 값이 바뀌어 있으면 L1 을 행 잠금 뒤에
       잡게 되므로(교착 순서) 진행하지 않고 다시 시도하게 한다. */
    const { rows: locked } = await client.query('SELECT linked_campaign_id FROM work_orders WHERE id = $1 FOR UPDATE', [woId]);
    if (!locked.length || String(locked[0].linked_campaign_id || '').trim() === next) return null;
    return { status: 409, body: { ok: false, code: 'WORK_ORDER_LINK_CHANGED',
      error: '작업오더의 연결 공고가 방금 바뀌었습니다. 새로고침한 뒤 다시 시도해 주세요.' } };
  }
  await lockWorkOrderCampaigns(client, [woId]);                       // 바꾸는 경로 = L1 먼저 → 행 잠금
  const { rows } = await client.query('SELECT linked_campaign_id FROM work_orders WHERE id = $1 FOR UPDATE', [woId]);
  if (!rows.length || String(rows[0].linked_campaign_id || '').trim() === next) return null;
  const live = await liveCampaignForWorkOrders(client, [woId], next);
  if (!live) return null;
  return { status: 409, body: { ok: false, code: 'WORK_ORDER_CAMPAIGN_EXISTS', campaignId: live.id,
    error: `이 작업오더에는 살아 있는 모집공고 「${live.title || live.id}」가 이미 있습니다 — 그 공고를 보관하거나 삭제한 뒤에 연결을 바꾸세요.` } };
}

/** 그 공고에 짝지어진 오더 id 들(정방향 + 역방향). */
async function workOrderIdsForCampaign(db, campaignId) {
  const { rows } = await db.query(
    `SELECT NULLIF(c.source_work_order_id, '') AS id FROM recruit_campaigns c WHERE c.id = $1
     UNION
     SELECT w.id FROM recruit_campaigns c JOIN work_orders w ON ${LINKED_WO_ON}
      WHERE c.id = $1 AND w.deleted_at IS NULL`, [campaignId]);
  return _woIdList(rows.map(r => r.id));
}

/**
 * 공고들에 연결된 작업오더 일괄 조회 → Map(campaignId → 그 오더의 요청 컬럼).
 *
 * ★ 소프트삭제된 오더는 근거가 아니다.
 * ★ 컬럼 이름은 화이트리스트 정규식으로 검증한다(문자열 조립 — 주입 차단).
 * ★ `db` 를 받는다 — 잠금 트랜잭션의 client 로도 부를 수 있어야 한다(SAVEPOINT 격리는 호출부 몫).
 */
async function linkedWorkOrdersForCampaigns(db, ids, columns = ['recruit_count']) {
  const list = (Array.isArray(ids) ? ids : []).filter(Boolean).map(String);
  const safe = (Array.isArray(columns) ? columns : []).filter(c => /^[a-z_][a-z0-9_]*$/.test(String(c)));
  if (!list.length || !safe.length || !db || typeof db.query !== 'function') return new Map();
  const cols = safe.map(c => `w.${c}`).join(', ');
  const { rows } = await db.query(
    `SELECT DISTINCT ON (c.id) c.id AS campaign_id, ${cols}
       FROM recruit_campaigns c
       JOIN work_orders w ON ${LINKED_WO_ON}
      WHERE c.id = ANY($1) AND w.deleted_at IS NULL
      ORDER BY c.id, ${LINKED_WO_ORDER}`,
    [list]
  );
  const out = new Map();
  for (const r of rows) {
    const { campaign_id: cid, ...rest } = r;
    out.set(cid, rest);
  }
  return out;
}

/** 단건 — 배치와 **같은 규칙**을 태운다(사본 0). */
async function linkedWorkOrderForCampaign(campaign, columns = ['recruit_count'], db = pool) {
  if (!campaign || !campaign.id) return null;
  const m = await linkedWorkOrdersForCampaigns(db, [campaign.id], columns);
  return m.get(String(campaign.id)) || null;
}

/** 연결 작업오더의 모집인원으로 레거시 공고의 표시 총정원을 보완한다(읽기 전용). */
async function displayRecruitTotalForCampaign(campaign) {
  const primary = quota(campaign && campaign.recruit_total);
  if (primary > 0) return { total: primary, source: 'campaign' };
  if (!campaign || !campaign.id) return { total: 0, source: 'none' };
  const wo = await linkedWorkOrderForCampaign(campaign, ['recruit_count']);
  return displayRecruitTotal(primary, wo && wo.recruit_count);
}

/** 차수 공고에서는 뒤 차수를 보존하고 1차만 조절해 합계를 목표 정원과 일치시킨다. */
function firstRoundQuota(rounds, target) {
  const sorted = (Array.isArray(rounds) ? rounds : []).slice().sort((a, b) => Number(a.round_no) - Number(b.round_no));
  if (!sorted.length) return null;
  const later = sorted.slice(1).reduce((sum, row) => sum + quota(row.slot_count), 0);
  const first = quota(target) - later;
  if (first <= 0) throw quotaError('추가 차수 물량보다 낮게 목표 인원을 설정할 수 없습니다.', 'recruit_quota_round_conflict');
  return { roundNo: sorted[0].round_no, slotCount: first };
}

/** ★ 결정 488 — 옵션 행이 있는데 활성이 하나도 없어 인원을 나눌 곳이 없을 때의 거절 문구(영수증 길·일반 길 공통 · 인트라넷은 이 문구를 그대로 보여 준다). */
const NO_ACTIVE_OPTION_MESSAGE = '모집 중인 상품이 없어 인원을 나눌 수 없어요 — 공고의 상품 구성을 확인해 주세요.';

/**
 * ★★ 결정 488 — 연결 오더의 상품 구성이 「모든 상품이 명시적 옵션 없음(none)」인가(순수 판정 · 단일 출처).
 *   상품 JSON 이 비었거나 깨졌거나, 상품 중 하나라도 모드 키가 없거나 'opt' 이거나 옵션 배열이 비어 있지 않으면 false(= 못 푼다 · fail-closed).
 */
function productsAllOptionless(raw) {
  let list = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return false;
    try { list = JSON.parse(raw); } catch (_) { return false; }
  }
  if (!Array.isArray(list) || !list.length) return false;
  return list.every(p => p && typeof p === 'object' && !Array.isArray(p)
    && String(p.product_mode || '').trim() === 'none'
    && (p.options == null || (Array.isArray(p.options) && p.options.length === 0)));
}

/**
 * ★★★ 결정 488 — 「옵션 배분 단계를 건너뛰어도 되는 공고」 판정(단일 출처). 미리 검사(assertWorkOrderQuota)와 실제 맞추기
 *   (_syncWorkOrderRecruitTotalInTx)가 **이 함수 하나**를 쓴다(종전엔 실제 쪽에만 동시진행 예외가 있어 두 곳이 갈라졌다).
 *   풀리는 조건 = 공고 옵션 행 0건 AND (동시진행 OR 연결 오더 상품이 전부 명시적 none).
 *   ★ 옵션 행이 하나라도 있으면(전부 마감이어도) 여기서 false — 「옵션이 있어야 하는데 활성 0」은 종전대로 allocateOptionQuotas 가 거절한다(완화 금지).
 *   읽기 실패(상품 JSON 칸 없는 옛 스키마 포함)도 false. 호출부는 오더·공고 행을 이미 잠갔다.
 */
async function campaignIsOptionlessInTx(client, { campaignId, workOrderId, options }) {
  if (Array.isArray(options) && options.length) return false;
  const { rows: modeRows } = await client.query('SELECT to_jsonb(c) AS campaign FROM recruit_campaigns c WHERE c.id=$1', [campaignId]);
  if (require('../utils/dualChannel').campaignHasDualChannels(modeRows[0]?.campaign)) return true;
  if (!workOrderId) return false;
  await client.query('SAVEPOINT linked_recruit_optionless');
  try {
    const { rows } = await client.query('SELECT product_options_json FROM work_orders WHERE id=$1', [workOrderId]);
    await client.query('RELEASE SAVEPOINT linked_recruit_optionless');
    return productsAllOptionless(rows[0] && rows[0].product_options_json);
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT linked_recruit_optionless');
    if (err.code !== '42703') throw err;   // 상품 JSON 칸이 없는 환경 = 모른다 → 막힌 채
    return false;
  }
}

/** 테스트 가능하도록 DB 밖의 옵션 배분 규칙을 분리한다.
 * 닫힌 옵션은 기존 정원을 보존하고, 남은 정원을 활성 옵션의 기존 비율대로 배분한다.
 * 기존 비율이 모두 0이면 활성 옵션에 균등 배분한다. */
function allocateOptionQuotas(options, target, usedByKey = new Map()) {
  const rows = Array.isArray(options) ? options.slice() : [];
  const fixed = rows.filter(r => r.status === 'closed');
  const active = rows.filter(r => r.status !== 'closed');
  const fixedTotal = fixed.reduce((sum, r) => sum + quota(r.recruit_total), 0);
  const activeUsed = active.reduce((sum, r) => sum + quota(usedByKey.get(r.opt_key)), 0);
  const available = quota(target) - fixedTotal;
  if (available < activeUsed) {
    throw quotaError('이미 참여 또는 진행 중인 옵션 인원보다 낮게 정원을 설정할 수 없습니다.', 'recruit_quota_below_used');
  }
  if (!active.length) {
    if (quota(target) !== fixedTotal) throw quotaError(NO_ACTIVE_OPTION_MESSAGE, 'recruit_quota_no_active_option');
    return new Map();
  }
  const min = active.map(r => quota(usedByKey.get(r.opt_key)));
  const remain = available - activeUsed;
  const weights = active.map(r => quota(r.recruit_total));
  const weightTotal = weights.reduce((sum, v) => sum + v, 0);
  const raw = weights.map((weight, index) => weightTotal > 0 ? remain * weight / weightTotal : remain / active.length);
  const add = raw.map(v => Math.floor(v));
  let leftover = remain - add.reduce((sum, v) => sum + v, 0);
  raw.map((v, index) => ({ index, fraction: v - Math.floor(v) }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index)
    .forEach(({ index }) => { if (leftover > 0) { add[index] += 1; leftover -= 1; } });
  return new Map(active.map((r, index) => [r.opt_key, min[index] + add[index]]));
}

/**
 * ★★ 결정 228(레드팀 P0-2) — 순차진행 일정표 공고에서 총원이 바뀌어 상품별 정원을 다시 나눌 때, **일정이 이미 지나간 상품**
 *   (오늘 상품보다 순서가 앞선 상품)은 닫힌 상품처럼 정원을 그대로 둔다. 원래 정원 비율로 나누면 끝난 은갈치가 몫을 받아
 *   다시 열린다(30→25 실측: 은갈치 10→15). 일정표를 못 읽으면 그대로(종전 배분).
 */
async function _sequentialPastAsClosed(client, campaignId, options) {
  try {
    const { loadSequentialSchedule, kstTodayStr } = require('./campaignState.service');
    const sch = await loadSequentialSchedule(client, campaignId);
    if (!sch || !Array.isArray(sch.optionOrder)) return options;
    const today = kstTodayStr();
    const nextDay = sch.days.find(d => d.date >= today);
    const curIdx = nextDay ? sch.optionOrder.indexOf(nextDay.optKey) : sch.optionOrder.length;
    if (curIdx <= 0) return options;
    const past = new Set(sch.optionOrder.slice(0, curIdx));
    return options.map(o => (past.has(o.opt_key) && o.status !== 'closed') ? { ...o, status: 'closed' } : o);
  } catch (_) { return options; }
}

async function linkedWorkOrder(client, campaign) {
  const sourceId = String(campaign.source_work_order_id || '').trim();
  const { rows } = await client.query(
    `SELECT id, linked_campaign_id
       FROM work_orders
      WHERE deleted_at IS NULL
        AND ((linked_campaign_id = $1 AND $1 <> '') OR (id = $2 AND $2 <> ''))
      ORDER BY (linked_campaign_id = $1) DESC, updated_at DESC
      FOR UPDATE`,
    [campaign.id, sourceId]
  );
  const unique = [...new Map(rows.map(row => [row.id, row])).values()];
  if (unique.length > 1) {
    throw quotaError('연결된 작업오더가 둘 이상입니다. 연결을 정리한 뒤 다시 저장해주세요.', 'recruit_quota_link_conflict');
  }
  return unique[0] || null;
}

async function linkedCampaign(client, order) {
  const { rows } = await client.query(
    `SELECT id, source_work_order_id, linked_sheet_id, linked_tab_name
       FROM recruit_campaigns
      WHERE (id = $1 AND $1 <> '') OR source_work_order_id = $2
      ORDER BY (id = $1) DESC, updated_at DESC
      FOR UPDATE`,
    [String(order.linked_campaign_id || '').trim(), order.id]
  );
  const unique = [...new Map(rows.map(row => [row.id, row])).values()];
  if (unique.length > 1) {
    throw quotaError('연결된 모집공고가 둘 이상입니다. 연결을 정리한 뒤 다시 저장해주세요.', 'recruit_quota_link_conflict');
  }
  return unique[0] || null;
}

async function usedByOption(client, campaignId) {
  const { rows } = await client.query(
    `SELECT option_key, COUNT(*)::int AS used
       FROM campaign_applications
      WHERE campaign_id = $1 AND status IN ('applied', 'submitted') AND option_key IS NOT NULL
      GROUP BY option_key`,
    [campaignId]
  );
  const used = new Map(rows.map(row => [row.option_key, quota(row.used)]));
  // ★ 결정 239 — 바로 구매(정원 엔진이 그 상품에 귀속한 공고 밖 주문)도 그 상품이 쓴 자리다.
  //   조회 실패는 종전(공고 참여만) — 정원 엔진 자체가 fail-soft 로 귀속을 비운다.
  const { optionDirectOrders } = require('./quotaFloor.service');
  for (const [key, n] of await optionDirectOrders(client, campaignId)) used.set(key, (used.get(key) || 0) + n);
  return used;
}

/**
 * ★ 결정 239 — 총 정원 하한 = max(종전 공고 참여 수, 정원 엔진의 공고 참여 + 바로 구매).
 *   연결 작업표 주문을 모르면(조회 실패) 줄이기만 막는다 — 늘리기·그대로 저장은 종전대로 통과.
 */
async function _assertTotalFloor(client, campaignId, recruitTotal) {
  const { rows: used } = await client.query(
    `SELECT COUNT(*)::int AS used FROM campaign_applications WHERE campaign_id=$1 AND status IN ('applied','submitted')`, [campaignId]
  );
  const { campaignUsedFloor } = require('./quotaFloor.service');
  const f = await campaignUsedFloor(client, campaignId);
  if (!f.known) {
    // 지금 적용 중인 정원(공고 값, 0이면 연결 작업오더 값)과 비교한다 — 공고 값 0 인 작업오더 정원 공고도 줄이기를 막게(Codex PR #1625).
    //   호출 순서: 작업오더 저장 경로는 이 검사(assertWorkOrderQuota)를 작업오더 UPDATE 전에 부른다.
    const { rows: cur } = await client.query(
      `SELECT rc.recruit_total,
              (SELECT MAX(wo.recruit_count) FROM work_orders wo
                WHERE wo.deleted_at IS NULL
                  AND ((wo.linked_campaign_id = rc.id AND rc.id <> '') OR (wo.id = rc.source_work_order_id AND rc.source_work_order_id <> ''))) AS wo_total
         FROM recruit_campaigns rc WHERE rc.id=$1`, [campaignId]);
    const current = displayRecruitTotal(cur[0]?.recruit_total, cur[0]?.wo_total).total;
    if (quota(recruitTotal) < current) {
      throw quotaError('작업표 주문 기록을 확인하지 못해 정원을 줄일 수 없습니다. 잠시 후 다시 시도해주세요.', 'recruit_quota_unknown');
    }
  }
  const floor = Math.max(quota(used[0]?.used), f.total);
  if (quota(recruitTotal) < floor) {
    throw quotaError(`이미 참여 또는 진행 중인 인원(바로 구매 포함 ${floor}명)보다 낮게 정원을 설정할 수 없습니다.`, 'recruit_quota_below_used');
  }
}

async function assertWorkOrderQuota({ workOrderId, recruitTotal }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const lockedScope = await _prelockDualInTx(client, [{ workOrderId }]);
    await lockWorkOrderCampaigns(client, [workOrderId]);              // ★ L1 먼저(잠금 순서 · 2026-10-20)
    const { rows } = await client.query('SELECT id, linked_campaign_id FROM work_orders WHERE id=$1 FOR UPDATE', [workOrderId]);
    if (!rows.length) { await client.query('ROLLBACK'); return null; }
    const campaign = await linkedCampaign(client, rows[0]);
    if (!campaign) { await client.query('ROLLBACK'); return null; }
    await _assertDualPrelocked(client, [{ workOrderId }], lockedScope);
    await _assertTotalFloor(client, campaign.id, recruitTotal);
    await assertWorktableSlotsInTx(client, campaign, quota(recruitTotal));
    const { rows: options } = await client.query(
      `SELECT opt_key, recruit_total, status, sort_order FROM campaign_options WHERE campaign_id=$1 ORDER BY sort_order, id FOR UPDATE`, [campaign.id]
    );
    // 활성/마감 옵션의 하한도 미리 검사한다. 검사는 통과했는데 실제 작업오더만
    // 저장되고 옵션 동기화가 실패하는 반쪽 저장을 막는다.
    // ★ 결정 488 — 상품 구분이 없는 공고(옵션 행 0건 + 모든 상품 none · 동시진행)는 옵션 배분만 건너뛴다(아래 하한·회차·작업표는 그대로).
    if (!await campaignIsOptionlessInTx(client, { campaignId: campaign.id, workOrderId, options })) {
      allocateOptionQuotas(await _sequentialPastAsClosed(client, campaign.id, options), quota(recruitTotal), await usedByOption(client, campaign.id));
    }
    await client.query('SAVEPOINT linked_recruit_assert_rounds');
    try {
      const { rows: rounds } = await client.query(
        'SELECT round_no, slot_count FROM campaign_rounds WHERE campaign_id=$1 ORDER BY round_no FOR UPDATE', [campaign.id]
      );
      firstRoundQuota(rounds, quota(recruitTotal));
      await client.query('RELEASE SAVEPOINT linked_recruit_assert_rounds');
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT linked_recruit_assert_rounds');
      if (err.code !== '42P01') throw err;
    }
    await client.query('ROLLBACK');
    return { campaignId: campaign.id };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    throw err;
  } finally { client.release(); }
}

/** 공고 수정 화면도 UPDATE 전에 같은 작업보드 하한을 확인한다(반쪽 저장 방지). */
async function assertCampaignRecruitTotal({ campaignId, recruitTotal }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const lockedScope = await _prelockDualInTx(client, [{ campaignId }]);
    const { rows } = await client.query(
      'SELECT id, source_work_order_id, linked_sheet_id, linked_tab_name FROM recruit_campaigns WHERE id=$1 FOR UPDATE', [campaignId]
    );
    if (!rows.length) { await client.query('ROLLBACK'); return null; }
    const campaign = rows[0];
    await _assertDualPrelocked(client, [{ campaignId }], lockedScope);
    await _assertTotalFloor(client, campaign.id, recruitTotal);
    await assertWorktableSlotsInTx(client, campaign, quota(recruitTotal));
    await client.query('ROLLBACK');
    return { campaignId: campaign.id };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    throw err;
  } finally { client.release(); }
}

/**
 * ★★ `skipWorktable` = "이번 저장에서 총정원이 한 명도 안 바뀌었다"는 호출자의 확언.
 *   그때는 작업보드 슬롯 맞추기를 건너뛴다 — 초과 상태(채워진 줄 > 정원)인 작업은
 *   목표가 그대로여도 delta.retire 가 잡혀 `worktableSlotDelta`/빈 슬롯 부족 두 겹에서
 *   throw 하고, 그 throw 가 공고 저장 맨 끝에 있어 **저장은 이미 커밋됐는데 화면엔 실패**로
 *   보였다(2026-08-24 실측 13개 작업). ★ 줄이려는 조작은 종전대로 막는다(호출자가 값이
 *   달라졌을 때만 이 플래그를 끄므로 게이트는 그대로 산다). ★ 역방향 링크 백필
 *   (`work_orders.linked_campaign_id`)은 **건너뛰지 않는다** — 그것까지 빠지면 연결이
 *   조용히 비는 별개 사고가 된다.
 */
async function _syncCampaignRecruitTotalInTx(client, { campaignId, recruitTotal, skipWorktable = false, lockedScope }, lockedRow, preWoIds) {
    await _assertDualPrelocked(client, [{ campaignId }], lockedScope);
    const order = await linkedWorkOrder(client, lockedRow);
    if (!order) return { linked: false };
    if (!preWoIds.includes(order.id)) {   // 잠그기 전 읽은 짝과 다르다 = 그 사이 연결이 바뀌었다 → 그 오더의 L1 을 안 쥐었다
      throw quotaError('작업오더 연결이 방금 바뀌었습니다. 다시 저장해 주세요.', 'recruit_quota_link_changed');
    }
    const total = quota(recruitTotal);
    await client.query(
      `UPDATE work_orders SET linked_campaign_id=$2, recruit_count=$3, updated_at=NOW() WHERE id=$1`,
      [order.id, campaignId, total]
    );
    const worktable = skipWorktable
      ? { synced: false, reason: 'quota_unchanged' }
      : await syncWorktableSlotsInTx(client, lockedRow, total, 'campaign-quota-sync');
    return { linked: true, workOrderId: order.id, recruitTotal: total, worktable };
}

/** Caller must hold lifecycle first and enter before this L1/row layer. No Tx/projection ownership. */
async function syncCampaignRecruitTotalInTx(client, { campaignId, recruitTotal, skipWorktable = false, lockedScope }) {
    await _assertDualPrelocked(client, [{ campaignId }], lockedScope);
    // ★ L1 먼저(잠금 순서 · 2026-10-20) — 종전엔 공고 행 → 오더 행 순이라 오더 쪽 저장(오더 행 → 공고 행)과 반대였다.
    const preWoIds = await workOrderIdsForCampaign(client, campaignId);
    await lockWorkOrderCampaigns(client, preWoIds);
    const { rows } = await client.query('SELECT id, source_work_order_id, linked_sheet_id, linked_tab_name FROM recruit_campaigns WHERE id=$1 FOR UPDATE', [campaignId]);
    if (!rows.length) return { linked: false };
    return _syncCampaignRecruitTotalInTx(client, { campaignId, recruitTotal, skipWorktable, lockedScope }, rows[0], preWoIds);
}

async function syncCampaignRecruitTotal({ campaignId, recruitTotal, skipWorktable = false }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const lockedScope = await _prelockDualInTx(client, [{ campaignId }]);
    // ★ L1 먼저(잠금 순서 · 2026-10-20) — 종전엔 공고 행 → 오더 행 순이라 오더 쪽 저장(오더 행 → 공고 행)과 반대였다.
    const preWoIds = await workOrderIdsForCampaign(client, campaignId);
    await lockWorkOrderCampaigns(client, preWoIds);
    const { rows } = await client.query('SELECT id, source_work_order_id, linked_sheet_id, linked_tab_name FROM recruit_campaigns WHERE id=$1 FOR UPDATE', [campaignId]);
    if (!rows.length) { await client.query('ROLLBACK'); return { linked: false }; }
    const result = await _syncCampaignRecruitTotalInTx(client, { campaignId, recruitTotal, skipWorktable, lockedScope }, rows[0], preWoIds);
    if (!result.linked) { await client.query('ROLLBACK'); return result; }
    await client.query('COMMIT');
    return { ...result, worktable: await rebuildWorktableProjection(result.worktable, 'campaign-quota-sync') };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    throw err;
  } finally { client.release(); }
}

async function _syncWorkOrderRecruitTotalInTx(client, { workOrderId, recruitTotal, lockedScope }, lockedRow) {
    await _assertDualPrelocked(client, [{ workOrderId }], lockedScope);
    const campaign = await linkedCampaign(client, lockedRow);
    if (!campaign) return { linked: false };
    const total = quota(recruitTotal);
    await _assertTotalFloor(client, campaign.id, total);
    // 차수 원장이 있는 공고는 recruit_total만 쓰면 다음 공고 수정에서 차수 합계가 다시
    // 덮어쓴다. 1차를 목표-후속차수 합계로 갱신해 세 저장값을 같은 값으로 유지한다.
    let rounds = [];
    await client.query('SAVEPOINT linked_recruit_rounds');
    try {
      ({ rows: rounds } = await client.query(
        'SELECT round_no, slot_count FROM campaign_rounds WHERE campaign_id=$1 ORDER BY round_no FOR UPDATE', [campaign.id]
      ));
      await client.query('RELEASE SAVEPOINT linked_recruit_rounds');
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT linked_recruit_rounds');
      if (err.code !== '42P01') throw err; // 아직 095 마이그레이션 전인 환경은 기존 동작 유지
    }
    const firstRound = firstRoundQuota(rounds, total);
    if (firstRound) {
      await client.query(
        'UPDATE campaign_rounds SET slot_count=$3 WHERE campaign_id=$1 AND round_no=$2',
        [campaign.id, firstRound.roundNo, firstRound.slotCount]
      );
    }
    const { rows: options } = await client.query(
      `SELECT opt_key, recruit_total, status, sort_order FROM campaign_options WHERE campaign_id=$1 ORDER BY sort_order, id FOR UPDATE`, [campaign.id]
    );
    // ★ 결정 488 — 옵션 행이 없는 공고(동시진행 · 상품 모드 none: 리뷰·영수증·예약·Q&A)는 옵션 배분만 건너뛴다.
    //   미리 검사(assertWorkOrderQuota)와 같은 판정 함수 하나(campaignIsOptionlessInTx)를 쓴다. 그 밖(옵션이 있는데 활성 0 등)은 종전 거절.
    const optionless = await campaignIsOptionlessInTx(client, { campaignId: campaign.id, workOrderId, options });
    const nextOptions = optionless ? new Map()
      : allocateOptionQuotas(await _sequentialPastAsClosed(client, campaign.id, options), total, await usedByOption(client, campaign.id));
    for (const [optKey, optionTotal] of nextOptions) {
      await client.query('UPDATE campaign_options SET recruit_total=$3, updated_at=NOW() WHERE campaign_id=$1 AND opt_key=$2', [campaign.id, optKey, optionTotal]);
    }
    const worktable = await syncWorktableSlotsInTx(client, campaign, total, 'workorder-quota-sync');
    await client.query('UPDATE recruit_campaigns SET recruit_total=$2, updated_at=NOW() WHERE id=$1', [campaign.id, total]);
    return { linked: true, campaignId: campaign.id, recruitTotal: total, optionCount: nextOptions.size, worktable };
}

/** Caller must hold lifecycle first and enter before this L1/row layer. No Tx/projection ownership. */
async function syncWorkOrderRecruitTotalInTx(client, { workOrderId, recruitTotal, lockedScope }) {
    await _assertDualPrelocked(client, [{ workOrderId }], lockedScope);
    await lockWorkOrderCampaigns(client, [workOrderId]);              // ★ L1 먼저(잠금 순서 · 2026-10-20)
    const { rows } = await client.query('SELECT id, linked_campaign_id FROM work_orders WHERE id=$1 FOR UPDATE', [workOrderId]);
    if (!rows.length) return { linked: false };
    return _syncWorkOrderRecruitTotalInTx(client, { workOrderId, recruitTotal, lockedScope }, rows[0]);
}

async function syncWorkOrderRecruitTotal({ workOrderId, recruitTotal }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const lockedScope = await _prelockDualInTx(client, [{ workOrderId }]);
    await lockWorkOrderCampaigns(client, [workOrderId]);              // ★ L1 먼저(잠금 순서 · 2026-10-20)
    const { rows } = await client.query('SELECT id, linked_campaign_id FROM work_orders WHERE id=$1 FOR UPDATE', [workOrderId]);
    if (!rows.length) { await client.query('ROLLBACK'); return { linked: false }; }
    const result = await _syncWorkOrderRecruitTotalInTx(client, { workOrderId, recruitTotal, lockedScope }, rows[0]);
    if (!result.linked) { await client.query('ROLLBACK'); return result; }
    await client.query('COMMIT');
    const rebuilt = await rebuildWorktableProjection(result.worktable, 'workorder-quota-sync');
    /* ★ 결정 182 — 총 인원이 바뀌면 날짜별 예상 인원·종료일이 바뀐다 → 작업표 빈 줄 날짜도 따라간다.
       커밋 뒤·자기 트랜잭션(탭 잠금 순서 보존) · 절대 throw 없음(정원 동기화는 이미 끝났다). */
    const worktableRelay = await require('./campaignPlan.service')
      .relayCampaignWorktable(result.campaignId, { by: 'workorder-quota-sync' });
    return { ...result, worktable: rebuilt, worktableRelay };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    throw err;
  } finally { client.release(); }
}

module.exports = {
  quota,
  /* ★ 작업오더 → 연결 공고 짝짓기 단일 출처 — 금액 전파(160-2)도 같은 규칙을 써야
     "정원은 A 공고, 금액은 B 공고" 가 안 생긴다. */
  linkedCampaign,
  displayRecruitTotal,
  displayRecruitTotalForCampaign,
  linkedWorkOrderForCampaign,
  linkedWorkOrdersForCampaigns,
  workOrderCampaignLockKey,
  lockWorkOrderCampaigns,
  liveCampaignForWorkOrders,
  LINKED_WO_ON,   // 짝짓기 조건 단일 출처(오더·공고 맞추기 목록이 같은 규칙으로 공고를 찾는다)
  workOrderIdsForCampaign,
  guardWorkOrderLinkChange,
  worktableSlotDelta,
  syncWorktableSlotsInTx,
  // 양방향 7단계(결정 275): 공유 저장이 같은 트랜잭션에서 인원 하한·작업표 줄을 맞출 때 쓴다(규칙 사본 0)
  assertTotalFloorInTx: _assertTotalFloor,
  usedByOption,
  rebuildWorktableProjection,
  firstRoundQuota,
  allocateOptionQuotas,
  campaignIsOptionlessInTx,
  productsAllOptionless,
  NO_ACTIVE_OPTION_MESSAGE,
  assertWorkOrderQuota,
  assertCampaignRecruitTotal,
  syncCampaignRecruitTotal,
  syncWorkOrderRecruitTotal,
  syncCampaignRecruitTotalInTx,
  syncWorkOrderRecruitTotalInTx,
  // 공고 전용 작업표 자동 생성(campaignWorktable)이 같은 트랜잭션에서 빈 줄을 준비할 때 쓴다(규칙 사본 0)
  syncWorktableSlotsInTx,
  cleanupOverflowEmptyWorktableSlots,
  replenishWorktableSlotsToLinkedQuota,
  replenishWorktableSlotsToLinkedQuotaInTx,
};
