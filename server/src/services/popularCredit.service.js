const POPULAR_CREDIT_VALIDITY_DAYS = 1;
const POPULAR_CREDIT_VALIDITY_MS = POPULAR_CREDIT_VALIDITY_DAYS * 24 * 60 * 60 * 1000;

function _time(value) {
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
}

// 같은 시각이면 id 순. 바로 구매 이벤트 id 는 'os:<번호>' 라 숫자 비교가 NaN 이 되지 않게 문자열로 폴백한다.
function _idOrder(a, b) {
  const na = Number(a || 0);
  const nb = Number(b || 0);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return String(a || '').localeCompare(String(b || ''));
}

function _emptyState() {
  return { normalDone: 0, popularUsed: 0, credits: 0, validityDays: POPULAR_CREDIT_VALIDITY_DAYS };
}

/**
 * 판정 시점의 최근 24시간 이력만 시간순으로 매칭한다. 기간 밖 일반 참여권은 소급해서
 * 제외하고, 기간 안의 인기 참여는 그보다 먼저 생긴 현재 유효 참여권부터 소진한다.
 * 명의별 큐 포인터를 한 번만 전진시키므로 계산량은 조회 행 수에 비례한다.
 *
 * ★★ 함께 신청(결정 548 · 완화 금지) — `pair_application_id` 가 있는 인기 사건은 **자기 짝 일반 건만** 쓴다.
 *   · 짝 일반이 사건에 있으면: 그 건을 예약(다른 인기 참여가 못 가져간다)하고 소진한다 — 순서·같은 시각 무관.
 *   · 아직 없으면(일반 구매양식 제출 전): 다른 참여권을 쓰지 않는다(0개 사용).
 *   · 인기 자리가 사건에 없으면(취소·만료): 짝 일반은 보통 참여권이다.
 */
function calculatePopularCreditMatches(events, evaluatedAt = new Date()) {
  const evaluatedAtMs = _time(evaluatedAt);
  if (evaluatedAtMs === null) throw new TypeError('evaluatedAt must be a valid date');
  const cutoffMs = evaluatedAtMs - POPULAR_CREDIT_VALIDITY_MS;

  const ordered = (Array.isArray(events) ? events : [])
    .map((event) => ({ ...event, phone8: String(event.phone8 || ''), eventAtMs: _time(event.event_at) }))
    .filter((event) => event.eventAtMs !== null && event.eventAtMs >= cutoffMs && event.eventAtMs <= evaluatedAtMs)
    .sort((a, b) => a.phone8.localeCompare(b.phone8)
      || a.eventAtMs - b.eventAtMs || _idOrder(a.id, b.id));

  const states = new Map();
  const queues = new Map();
  const matchedNormalIds = new Set();
  const matchedPopularIds = new Set();
  const matchedPairs = new Map(); // 표시 전용: 일반 이벤트 id → 실제 소비한 인기 이벤트 id (개인정보 없음)
  const popularEvents = [];
  const pendingPairPopularIds = new Set(); // 짝 일반 제출 전인 인기 자리(정상 상태 — 「확인 필요」에 세지 않는다)

  // 짝이 있는 일반 사건을 먼저 예약한다 — 시간순 큐와 따로 정해야 사건 순서에 답이 갈리지 않는다.
  const keyOf = (phone8, id) => `${phone8}|${String(id)}`;
  const isPaired = (event) => event.event_type === 'popular' && event.pair_application_id != null;
  const normalKeys = new Set(ordered.filter((e) => e.event_type === 'normal').map((e) => keyOf(e.phone8, e.id)));
  const reserved = new Map(); // 일반 사건 키 → 그것을 쓸 짝 인기 사건 id
  for (const event of ordered) {
    if (!isPaired(event)) continue;
    const key = keyOf(event.phone8, event.pair_application_id);
    if (normalKeys.has(key) && !reserved.has(key)) reserved.set(key, String(event.id));
  }

  for (const event of ordered) {
    if (!states.has(event.phone8)) states.set(event.phone8, _emptyState());
    if (!queues.has(event.phone8)) queues.set(event.phone8, { credits: [], next: 0 });
    const state = states.get(event.phone8);
    const queue = queues.get(event.phone8);

    if (event.event_type === 'normal') {
      if (!reserved.has(keyOf(event.phone8, event.id))) queue.credits.push(event);
      state.normalDone += 1;
      continue;
    }
    if (event.event_type !== 'popular') continue;

    popularEvents.push(event);
    if (isPaired(event)) {
      const key = keyOf(event.phone8, event.pair_application_id);
      if (reserved.get(key) !== String(event.id)) {
        if (event.pair_pending === true) pendingPairPopularIds.add(String(event.id));
        continue;
      }
      state.popularUsed += 1;
      matchedNormalIds.add(String(event.pair_application_id));
      matchedPopularIds.add(String(event.id));
      matchedPairs.set(String(event.pair_application_id), String(event.id));
      continue;
    }
    const credit = queue.credits[queue.next];
    if (!credit || credit.eventAtMs > event.eventAtMs) continue;
    queue.next += 1;
    state.popularUsed += 1;
    matchedNormalIds.add(String(credit.id));
    matchedPopularIds.add(String(event.id));
    matchedPairs.set(String(credit.id), String(event.id));
  }

  for (const state of states.values()) state.credits = Math.max(0, state.normalDone - state.popularUsed);
  return { states, matchedNormalIds, matchedPopularIds, matchedPairs, popularEvents, pendingPairPopularIds,
    evaluatedAt: new Date(evaluatedAtMs), cutoff: new Date(cutoffMs) };
}

function calculatePopularCreditState(events, evaluatedAt = new Date()) {
  const matches = calculatePopularCreditMatches(events, evaluatedAt);
  return matches.states.values().next().value || _emptyState();
}

// includeDirectPurchases: 공고 참여 없이 바로 낸 구매(결정 238)도 일반/인기 참여로 센다.
//   리뷰어 판정(참여 게이트·popular-status)만 켠다 — 관리자 집계·목적 라벨은 종전 그대로(후속 단계).
async function loadPopularCreditMatches(db, reviewerPhone8s = null, { evaluatedAt = new Date(), includeDirectPurchases = false } = {}) {
  const evaluatedAtMs = _time(evaluatedAt);
  if (evaluatedAtMs === null) throw new TypeError('evaluatedAt must be a valid date');
  const evaluatedAtDate = new Date(evaluatedAtMs);
  const cutoff = new Date(evaluatedAtMs - POPULAR_CREDIT_VALIDITY_MS);
  const scopedPhones = Array.isArray(reviewerPhone8s)
    ? [...new Set(reviewerPhone8s.map((value) => String(value || '')).filter(Boolean))]
    : null;
  if (scopedPhones && !scopedPhones.length) return calculatePopularCreditMatches([], evaluatedAtDate);
  const phoneClause = scopedPhones ? 'AND ca.phone8 = ANY($3::text[])' : '';
  const params = scopedPhones ? [cutoff, evaluatedAtDate, scopedPhones] : [cutoff, evaluatedAtDate];
  // ★★ 함께 신청(결정 548) — 짝 인기 자리의 사건 시각 = max(신청, 짝 일반 제출). 신청 시각 그대로 두면 인기 사건이 24시간 창
  //   밖으로 먼저 빠져 짝 일반의 참여권이 되살아난다. 창 조건도 같은 식을 쓴다(GREATEST 는 NULL 을 무시 = 짝 없으면 종전 그대로).
  const { rows } = await db.query(
    `SELECT ca.id, ca.phone8, ca.status,
            CASE WHEN COALESCE(ca.is_popular_snapshot, rc.is_popular) IS TRUE THEN 'popular' ELSE 'normal' END AS event_type,
            CASE WHEN COALESCE(ca.is_popular_snapshot, rc.is_popular) IS TRUE
                 THEN GREATEST(COALESCE(ca.applied_at, ca.submitted_at), pn.submitted_at) ELSE ca.submitted_at END AS event_at,
            ca.pair_application_id,
            (pn.status = 'applied' AND pn.expires_at > $2) AS pair_pending
       FROM campaign_applications ca
       JOIN recruit_campaigns rc ON rc.id = ca.campaign_id
       LEFT JOIN campaign_applications pn ON pn.id = ca.pair_application_id
      WHERE rc.participation_mode IS TRUE
        ${phoneClause}
        AND (
          (COALESCE(ca.is_popular_snapshot, rc.is_popular) IS NOT TRUE
            AND ca.status = 'submitted'
            AND ca.qna_slot_id IS NULL   -- ★ 결정 321(확정 4): Q&A 참여는 인기 참여권을 만들지 않는다(구매가 없다)
            AND ca.submitted_at BETWEEN $1 AND $2)
          OR
          (COALESCE(ca.is_popular_snapshot, rc.is_popular) IS TRUE
            AND (ca.status = 'submitted' OR ca.status = 'blog_pending'
              OR (ca.status = 'applied' AND ca.expires_at > $2))
            AND GREATEST(COALESCE(ca.applied_at, ca.submitted_at), pn.submitted_at) BETWEEN $1 AND $2)
        )
      ORDER BY ca.phone8, event_at, ca.id`, params);
  if (!includeDirectPurchases) return calculatePopularCreditMatches(rows, evaluatedAtDate);
  const { loadDirectPurchaseCreditEvents } = require('./directPurchaseParticipation.service');
  const direct = await loadDirectPurchaseCreditEvents(db, { phones: scopedPhones, from: cutoff, to: evaluatedAtDate });
  return calculatePopularCreditMatches(rows.concat(direct), evaluatedAtDate);
}

async function loadPopularCreditState(db, reviewerPhone8, options = {}) {
  const phone8 = String(reviewerPhone8 || '');
  const matches = await loadPopularCreditMatches(db, [phone8], { includeDirectPurchases: true, ...options });
  return matches.states.get(phone8) || _emptyState();
}

function canUsePopularCredit(state) {
  return Number(state && state.credits) >= 1;
}

module.exports = {
  POPULAR_CREDIT_VALIDITY_DAYS,
  calculatePopularCreditMatches,
  calculatePopularCreditState,
  loadPopularCreditMatches,
  loadPopularCreditState,
  canUsePopularCredit,
};
