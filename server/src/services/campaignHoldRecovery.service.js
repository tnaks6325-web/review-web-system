const { normName, normPhone8 } = require('./identity.service');
const { isReceiptKind, isBookingKind } = require('../utils/workKind');

function parseSubAccounts(value) {
  let rows = value;
  if (typeof rows === 'string') {
    try { rows = JSON.parse(rows); } catch (_) { return []; }
  }
  return Array.isArray(rows) ? rows : [];
}

function sessionIdentityScope(owner, session) {
  if (!owner || !session) return null;
  const ownerPhone8 = normPhone8(owner.phone8 || owner.phone);
  const loginPhone8 = normPhone8(session.loginPhone8);
  const loginName = normName(session.loginName);
  if (ownerPhone8.length !== 8 || loginPhone8.length !== 8 || !loginName) return null;

  const identities = [];
  const seen = new Set();
  const add = (phone8, name, type) => {
    const p8 = normPhone8(phone8);
    const normalizedName = normName(name);
    const key = `${p8}\0${normalizedName}`;
    if (p8.length !== 8 || !normalizedName || seen.has(key)) return;
    seen.add(key);
    identities.push({ phone8: p8, name: normalizedName, displayName: String(name || '').trim(), type });
  };
  add(ownerPhone8, owner.name, 'self');
  // ★ 이름을 직접 고친 리뷰어(결정 483) — 고치기 전 이름으로 잡힌 진행 중 참여(applicant_name)도 같은 본인 명의로 되찾는다.
  //   지난 기록은 고치지 않으므로 옛 이름을 같은 번호의 본인 명의로 한 개 더 인정한다(로그인 이름은 지금 이름·옛 이름 어느 쪽이든 본인).
  add(ownerPhone8, owner.previous_name, 'self');
  for (const sub of parseSubAccounts(owner.sub_accounts)) add(sub && sub.phone, sub && sub.name, 'sub');

  if (session.loginKind === 'sub') {
    const sub = identities.find(item => item.type === 'sub' && item.phone8 === loginPhone8 && item.name === loginName);
    return sub ? { ownerPhone8, identities: [sub] } : null;
  }

  const self = identities.find(item => item.type === 'self' && item.phone8 === loginPhone8 && item.name === loginName);
  return self ? { ownerPhone8, identities } : null;
}

async function recoverActiveHolds(db, { campaignId, session }) {
  if (!db || !campaignId || !session || !session.ownerReviewerId) return { authorized: false, holds: [] };
  const { rows: owners } = await db.query(
    `SELECT id, name, phone, phone8, sub_accounts,
            to_jsonb(reviewers)->>'previous_name' AS previous_name   -- 칸(migration 239)이 아직 없어도 오류 없이 NULL
       FROM reviewers WHERE id = $1 LIMIT 1`,
    [session.ownerReviewerId]
  );
  if (owners.length !== 1) return { authorized: false, holds: [] };

  const scope = sessionIdentityScope(owners[0], session);
  if (!scope) return { authorized: false, holds: [] };
  const byPhone = new Map();
  for (const identity of scope.identities) {
    const list = byPhone.get(identity.phone8) || [];
    list.push(identity);
    byPhone.set(identity.phone8, list);
  }
  const phone8s = [...byPhone.keys()];
  const { rows } = await db.query(
    `SELECT id, status, expires_at, applied_at, option_key, hold_token, phone8,
            owner_phone8, applicant_name, turn_starts_at,
            (SELECT rc.work_kind FROM recruit_campaigns rc WHERE rc.id = campaign_applications.campaign_id) AS campaign_work_kind
       FROM campaign_applications
      WHERE campaign_id = $1
        AND phone8 = ANY($4::text[])
        AND hold_token IS NOT NULL AND hold_token <> ''
        AND (status = 'blog_pending' OR (status = 'applied' AND expires_at > NOW())
          OR (status = 'submitted'
              AND EXISTS (SELECT 1 FROM recruit_campaigns rck WHERE rck.id = campaign_applications.campaign_id AND rck.work_kind IN ('receipt', 'booking'))
              AND (order_submission_id IS NULL OR EXISTS (
                    SELECT 1 FROM order_submissions os_live
                     WHERE os_live.id = campaign_applications.order_submission_id AND os_live.deleted_at IS NULL))))
        AND (
          owner_reviewer_id = $2::uuid
          OR (owner_reviewer_id IS NULL AND owner_phone8 = $3)
        )
      ORDER BY CASE WHEN status = 'applied' THEN 0 WHEN status = 'submitted' THEN 2 ELSE 1 END, applied_at DESC`,
    [campaignId, session.ownerReviewerId, scope.ownerPhone8, phone8s]
  );

  const used = new Set();
  const holds = [];
  for (const row of rows) {
    // ★ 결정 455 — 참여 확정(submitted)은 영수증·예약 공고에서만 되찾는다(영수증 사진·예약 카드는 확정 뒤 며칠 이 화면에서만 본다).
    //   일반 공고의 확정 참여는 종전처럼 내려주지 않는다(종류를 모르면 = 내려주지 않음 · fail-closed). 신원 범위·명의당 1건은 위 그대로.
    const active = row.status === 'blog_pending'
      || (row.status === 'applied' && Number.isFinite(new Date(row.expires_at).getTime())
        && new Date(row.expires_at).getTime() > Date.now())
      || (row.status === 'submitted' && (isReceiptKind(row.campaign_work_kind) || isBookingKind(row.campaign_work_kind)));
    if (!active) continue;
    const phone8 = normPhone8(row.phone8);
    const applicantName = normName(row.applicant_name);
    const identity = (byPhone.get(phone8) || []).find(item => item.name === applicantName);
    if (!identity || used.has(phone8) || normName(row.applicant_name) !== identity.name) continue;
    const token = String(row.hold_token || '').trim();
    if (!token) continue;
    used.add(phone8);
    holds.push({
      applicationId: row.id,
      holdToken: token,
      phone8,
      ownerPhone8: scope.ownerPhone8,
      expiresAt: row.expires_at || null,
      optionKey: row.option_key || '',
      name: identity.displayName,
      isSub: identity.type === 'sub',
      status: row.status,
      // ★ 결정 356: 차례 줄 명의만 — 없으면(종전 홀드) 화면은 종전 동작
      startsAt: row.turn_starts_at || null,
      chainState: row.turn_starts_at ? (new Date(row.turn_starts_at).getTime() > Date.now() ? 'waiting' : 'running') : null,
    });
  }
  return { authorized: true, holds };
}

module.exports = { parseSubAccounts, sessionIdentityScope, recoverActiveHolds };
