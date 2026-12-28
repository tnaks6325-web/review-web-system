/**
 * hubSummary.service.js — 허브 「광고주 요약 통로」 v1 (결정 542 · 계약 docs/plans/hub-advertiser-summary.md).
 *
 * 인트라넷 서버가 광고주 한 곳의 「리뷰웹 쪽 현황」을 읽는 **읽기 전용** 요약 하나를 만든다.
 * 돌려주는 것은 건수·날짜·상태 낱말뿐이다 — 이름·연락처·금액·접속 열쇠·자유 글은 SELECT 도 하지 않는다.
 *
 * ★ 판정은 새로 짜지 않는다(단일 출처 — 같은 숫자가 화면마다 갈리는 것을 막는다):
 *   - 마감 후보 = trackB.finishCandidate · 🏁 마감 = trackB.finishedTabsMap/isTabFinishedIn · 작업표 숫자 = trackB.tabStatsMap
 *   - 확인요청 건수 = trackB.openRequestCounts · 오늘(KST) = campaignState.kstTodayStr
 *   - 오더 → 공고 짝짓기 조건 = linkedRecruitQuota.LINKED_WO_ON(같은 정렬: 먼저 만든 살아 있는 공고)
 *   - 현재 계약(unkeyed) = 작업표의 살아 있는 정산 연결(trackb_settlement_links · sales_id 가 비지 않음) → 없으면 작업오더 칸(sales_id) — 작업 피드 works 와 같은 순서(결정 539).
 *   - 오더의 작업표 = 작업 피드(paybackLedgerFeed.works)와 **같은 문장**(workOrderTabs.js · 결정 452 · 539): 연결 표(trackb_work_order_links) 먼저 → 직접 연결(linked_tab_*), 같은 작업표는 한 번만(중복 제거는 여기서).
 *   - 작업표의 소유 업체 = trackB.ownedTabsForAdvertiser 의 규칙을 거꾸로(작업표 → 업체).
 * ★ 모르는 것을 0 으로 꾸미지 않는다 — 갈래 하나가 실패하면 그 칸만 null/빈 목록으로 두고 skipped 에 이름을 적는다(응답은 200).
 *   오더 목록 자체를 못 읽으면 던진다(입구가 500 — 빈 응답으로 꾸미지 않는다).
 * ★ 30초 프로세스 캐시(같은 번호). 일부 갈래가 실패한 응답은 담지 않는다.
 */
'use strict';

const { logger } = require('../utils/logger');
const { WORK_ORDER_TABS_SQL } = require('./workOrderTabs');

const CACHE_TTL_MS = 30 * 1000;
const CACHE_MAX = 500;
const EVENTS_MAX = 5;
const REPORTS_MAX = 5;
const SKIP_ORDER = ['works', 'contract_link', 'progress', 'start', 'review_due', 'slot', 'advertiser_link', 'advertiser_link_shared', 'deploy_notify'];
const KIND_RANK = { start: 0, slot: 1, review_due: 2 };

const _cache = new Map();   // 번호(소문자) → { at(ms), body }

/** 실제 단일 출처 함수들 — 지연 require(이 파일을 읽는 것만으로 큰 서비스를 끌어오지 않는다). 시험은 일부를 바꿔 끼울 수 있다. */
function defaultDeps() {
  const trackB = require('./trackB.service');
  return {
    finishedTabsMap: trackB.finishedTabsMap,
    isTabFinishedIn: trackB.isTabFinishedIn,
    tabStatsMap: trackB.tabStatsMap,
    finishCandidate: trackB.finishCandidate,
    openRequestCounts: trackB.openRequestCounts,
    kstTodayStr: require('./campaignState.service').kstTodayStr,
    LINKED_WO_ON: require('./linkedRecruitQuota.service').LINKED_WO_ON,
  };
}

const _k = (sheetId, tabName) => `${sheetId}\t${tabName}`;

/** 갈래 하나가 실패하면 경고 한 줄 — 갈래 이름 + 오류 이름(또는 코드) + 오류 글 앞 200자. 열쇠·SQL 값은 싣지 않는다(응답은 그대로). */
function warnBranch(name, e) {
  const kind = e && (e.code || e.name) ? String(e.code || e.name) : 'Error';
  const msg = String((e && e.message) || e || '').replace(/\s+/g, ' ').slice(0, 200);
  logger.warn(`[hubSummary] 갈래 실패 ${name}: ${kind} ${msg}`);
}

/* ── 읽기 한 곳씩 ───────────────────────────────────────── */

/** 그 광고주의 살아 있는 오더(삭제 안 된 것). 칸 = 번호·상태·계약번호가 비었는지·희망 시작일·작업표 삭제 여부 뿐. */
async function loadOrders(db, advertiserId) {
  // ★ 번호는 소문자 한 가지 모양으로만 찾는다(보강 3) — 캐시 열쇠와 같은 모양이라, 요청의 대소문자에 따라 답이 달라지지 않는다.
  //   저장된 번호가 소문자가 아니면 찾지 못한다(운영은 187건 전부 소문자 · 36자).
  const id = String(advertiserId).toLowerCase();
  const { rows } = await db.query(
    `/* hub:orders */
     SELECT w.id AS work_order_id, w.status,
            (COALESCE(BTRIM(w.sales_id), '') = '') AS unkeyed,
            to_char(w.start_date, 'YYYY-MM-DD') AS start_date,
            (w.tab_deleted_at IS NOT NULL) AS tab_deleted
       FROM work_orders w
      WHERE w.deleted_at IS NULL AND w.intranet_advertiser_id = $1
      ORDER BY w.created_at, w.id`, [id]);
  return rows;
}

/** 오더들의 작업표 — 연결 표 먼저(id 순) → 직접 연결, 같은 작업표는 한 번만. → Map(오더 번호 → [{sheet_id, tab_name}]) */
async function collectOrderTabs(db, woIds) {
  const out = new Map();
  if (!woIds.length) return out;
  // 공용 문장(사본 금지 · 결정 539) 맨 앞에 꼬리표만 붙인다 — 시험의 실패 주입·운영 문법 확인 도구가 이 꼬리표로 문장을 찾는다.
  const { rows } = await db.query('/* hub:tabs */\n' + WORK_ORDER_TABS_SQL, [woIds]);
  for (const t of rows) {
    if (!out.has(t.work_order_id)) out.set(t.work_order_id, []);
    const list = out.get(t.work_order_id);
    if (!list.some(x => x.sheet_id === t.sheet_id && x.tab_name === t.tab_name)) list.push({ sheet_id: t.sheet_id, tab_name: t.tab_name });
  }
  return out;
}

/** 살아 있는 정산 연결이 있는 작업표(sales_id 가 비지 않은 것) — 현재 계약 판정용. 읽는 것은 시트·탭 이름뿐이고 sales_id 는 비었는지만 본다(값 · 계약번호 · 견적 · 연결자는 고르지 않는다).
 *  → Set(`시트\t탭`) */
async function contractLinkedTabs(db, tabs) {
  const out = new Set();
  if (!tabs.length) return out;
  const { rows } = await db.query(
    `/* hub:contract_links */
     SELECT s.sheet_id, s.tab_name
       FROM trackb_settlement_links s
       JOIN unnest($1::text[], $2::text[]) AS t(sheet_id, tab_name) ON t.sheet_id = s.sheet_id AND t.tab_name = s.tab_name
      WHERE s.deleted_at IS NULL AND COALESCE(BTRIM(s.sales_id), '') <> ''`,
    [tabs.map(t => t.sheet_id), tabs.map(t => t.tab_name)]);
  for (const r of rows) out.add(_k(r.sheet_id, r.tab_name));
  return out;
}

/** 작업표의 옛 ⬛ 마감(is_closed)과 gid — 마감 판정이 이름으로 못 찾을 때 gid 로 다시 찾는다. → Map(`시트\t탭` → {gid, closed}) */
async function tabMeta(db, tabs) {
  const out = new Map();
  if (!tabs.length) return out;
  const { rows } = await db.query(
    `/* hub:tab_meta */
     SELECT tc.sheet_id, tc.tab_name, NULLIF(BTRIM(tc.tab_gid), '') AS tab_gid, COALESCE(tc.is_closed, FALSE) AS is_closed
       FROM tab_configs tc
      WHERE tc.sheet_id = ANY($1::text[]) AND tc.tab_name = ANY($2::text[])`,
    [[...new Set(tabs.map(t => t.sheet_id))], [...new Set(tabs.map(t => t.tab_name))]]);
  for (const r of rows) out.set(_k(r.sheet_id, r.tab_name), { gid: r.tab_gid || '', closed: r.is_closed === true });
  return out;
}

/** 오더 → 짝지어진 살아 있는 공고(먼저 만든 것) 한 건의 시작일. → Map(오더 번호 → {campaign_id, start_date|null}) */
async function liveCampaignStartDates(db, woIds, deps) {
  const out = new Map();
  if (!woIds.length) return out;
  const on = (deps || defaultDeps()).LINKED_WO_ON;
  const { rows } = await db.query(
    `/* hub:start */
     SELECT DISTINCT ON (w.id) w.id AS work_order_id, c.id AS campaign_id, to_char(c.start_date, 'YYYY-MM-DD') AS start_date
       FROM work_orders w
       JOIN recruit_campaigns c ON ${on}
      WHERE w.id = ANY($1::text[]) AND c.archived_at IS NULL
      ORDER BY w.id, c.created_at ASC NULLS LAST, c.id ASC`, [woIds]);
  for (const r of rows) out.set(r.work_order_id, { campaign_id: r.campaign_id, start_date: r.start_date || null });
  return out;
}

/** 작업표 → 소유 업체들. ownedTabsForAdvertiser 의 규칙을 거꾸로: 탭 지정 소유 > 시트 전체 소유(다른 업체가 탭 지정한 탭은 뺀다). → Map(`시트\t탭` → Set(업체 번호)) */
async function ownersOfTabs(db, tabs) {
  const out = new Map();
  if (!tabs.length) return out;
  const { rows } = await db.query(
    `/* hub:owners */
     WITH tabs AS (
       SELECT DISTINCT ON (rst.sheet_id, rst.tab_gid) rst.sheet_id, rst.tab_gid, rst.tab_name
         FROM raw_sheet_tabs rst
        WHERE rst.is_system_tab = FALSE AND rst.sheet_id = ANY($1::text[])
        ORDER BY rst.sheet_id, rst.tab_gid, rst.mirrored_at DESC
     )
     SELECT t.sheet_id, t.tab_name, ac.advertiser_id
       FROM tabs t
       JOIN advertiser_campaigns ac ON ac.sheet_id = t.sheet_id AND ac.deleted_at IS NULL
        AND (ac.tab_gid = t.tab_gid
             OR (ac.tab_gid IS NULL AND NOT EXISTS (
                   SELECT 1 FROM advertiser_campaigns x
                    WHERE x.deleted_at IS NULL AND x.sheet_id = t.sheet_id AND x.tab_gid = t.tab_gid
                      AND x.advertiser_id <> ac.advertiser_id)))
      WHERE t.tab_name = ANY($2::text[])`,
    [[...new Set(tabs.map(t => t.sheet_id))], [...new Set(tabs.map(t => t.tab_name))]]);
  const want = new Set(tabs.map(t => _k(t.sheet_id, t.tab_name)));
  for (const r of rows) {
    const key = _k(r.sheet_id, r.tab_name);
    if (!want.has(key)) continue;
    if (!out.has(key)) out.set(key, new Set());
    out.get(key).add(r.advertiser_id);
  }
  return out;
}

/** 업체 소유 작업표 전개(정방향) — ownedTabsForAdvertiser 와 같은 규칙: 탭 지정 소유 > 시트 전체 소유(다른 업체가 탭 지정한 탭은 뺀다).
 *  ownersOfTabs(작업표 → 업체)와 같은 규칙을 반대로 읽은 것 — 시험이 기존 함수의 (시트·탭) 집합과 같음을 고정한다. 결과 열 = ctabs(company_id, sheet_id, tab_name). */
const COMPANY_TABS_CTE = `WITH own AS (
       SELECT advertiser_id, sheet_id, tab_gid FROM advertiser_campaigns
        WHERE advertiser_id = ANY($1::text[]) AND deleted_at IS NULL
     ), tabs AS (
       SELECT DISTINCT ON (rst.sheet_id, rst.tab_gid) rst.sheet_id, rst.tab_gid, rst.tab_name
         FROM raw_sheet_tabs rst
        WHERE rst.is_system_tab = FALSE AND rst.sheet_id IN (SELECT o.sheet_id FROM own o)
        ORDER BY rst.sheet_id, rst.tab_gid, rst.mirrored_at DESC
     ), ctabs AS (
       SELECT o.advertiser_id AS company_id, t.sheet_id, t.tab_name
         FROM tabs t
         JOIN own o ON o.sheet_id = t.sheet_id
          AND (o.tab_gid = t.tab_gid
               OR (o.tab_gid IS NULL AND NOT EXISTS (
                     SELECT 1 FROM advertiser_campaigns x
                      WHERE x.deleted_at IS NULL AND x.sheet_id = t.sheet_id AND x.tab_gid = t.tab_gid
                        AND x.advertiser_id <> o.advertiser_id)))
     )`;

/** 업체들이 가진 작업표(정방향) → Map(업체 번호 → Set(`시트\t탭`)). */
async function tabsOfCompanies(db, companyIds) {
  const out = new Map();
  if (!companyIds.length) return out;
  const { rows } = await db.query(
    `/* hub:company_tabs */
     ${COMPANY_TABS_CTE}
     SELECT c.company_id, c.sheet_id, c.tab_name FROM ctabs c`, [companyIds]);
  for (const r of rows) {
    if (!out.has(r.company_id)) out.set(r.company_id, new Set());
    out.get(r.company_id).add(_k(r.sheet_id, r.tab_name));
  }
  return out;
}

/** 그 업체의 작업표에 「요청한 번호가 아닌 다른 광고주 번호」의 살아 있는 오더가 이어져 있나(연결 표 ∪ 직접 연결 칸). → Set(참인 업체 번호)
 *  번호가 빈 오더는 다른 광고주로 세지 않는다 · 대소문자·앞뒤 공백 무시 · 다른 광고주의 번호·개수는 읽지도 싣지도 않는다(참·거짓만). */
async function sharedCompanies(db, companyIds, requestedId) {
  if (!companyIds.length) return new Set();
  const { rows } = await db.query(
    `/* hub:shared */
     ${COMPANY_TABS_CTE}
     SELECT DISTINCT c.company_id FROM ctabs c
      WHERE EXISTS (SELECT 1 FROM trackb_work_order_links l JOIN work_orders w ON w.id = l.work_order_id
                     WHERE l.deleted_at IS NULL AND l.sheet_id = c.sheet_id AND l.tab_name = c.tab_name
                       AND w.deleted_at IS NULL AND BTRIM(COALESCE(w.intranet_advertiser_id, '')) <> ''
                       AND LOWER(BTRIM(w.intranet_advertiser_id)) <> LOWER(BTRIM($2::text)))
         OR EXISTS (SELECT 1 FROM work_orders w
                     WHERE w.deleted_at IS NULL AND NULLIF(w.linked_tab_sheet_id, '') = c.sheet_id AND NULLIF(w.linked_tab_name, '') = c.tab_name
                       AND BTRIM(COALESCE(w.intranet_advertiser_id, '')) <> ''
                       AND LOWER(BTRIM(w.intranet_advertiser_id)) <> LOWER(BTRIM($2::text)))`,
    [companyIds, String(requestedId)]);
  return new Set(rows.map(r => r.company_id));
}

/* ── 날짜 줄(events) ────────────────────────────────────── */

/** 같은 (날짜·종류·기준)은 한 줄로 합치고 · 날짜 → 종류 순으로 정렬하고 · 5개에서 자른다. */
function mergeEvents(list) {
  const m = new Map();
  for (const e of list) {
    const key = `${e.date}|${e.kind}|${e.basis || ''}`;
    const cur = m.get(key);
    if (cur) cur.count += e.count;
    else m.set(key, e.basis ? { date: e.date, kind: e.kind, basis: e.basis, count: e.count } : { date: e.date, kind: e.kind, count: e.count });
  }
  const all = [...m.values()].sort((a, b) =>
    a.date < b.date ? -1 : a.date > b.date ? 1
      : (KIND_RANK[a.kind] - KIND_RANK[b.kind]) || String(a.basis || '').localeCompare(String(b.basis || '')));
  return { events: all.slice(0, EVENTS_MAX), truncated: all.length > EVENTS_MAX };
}

/** 「아직 리뷰 안 낸 줄」 날짜별 건수 — 영수증 줄 + 예약 자리. 명세 5-4(보강 3).
 *  ★ 판정은 알림(reviewReminder)·리뷰어 「써야 하는 작업」이 쓰는 기존 판정을 **불러서** 쓴다 — 새로 조합하지 않는다:
 *    그 자리의 색인 줄(review_index · 같은 시트·탭 · 줄 번호 = 자리 번호)이 `is_submitted = FALSE AND reviewObligation.unfulfilledSql`(= canRemind)이고,
 *    `review_closed_targets`(미작성 종결)에 없을 것. 색인 줄이 없는 자리는 세지 않는다(알림도 보내지 않는다).
 *  ★ 마감일 = 알림이 읽는 것과 같은 칸 — 같은 시트·탭·줄 번호 · 취소 아님 · 영수증은 receipt_pool.review_deadline, 예약은 booking_slots.review_deadline
 *    (utils/reviewReminderPlan 의 PLAN_DEADLINE_SQL). 자리 한 줄은 EXISTS 로 한 번만 센다(색인 줄이 겹쳐도 두 번 세지 않는다).
 *  ★ 별칭: 조각 안쪽이 obligation · tc · cp · a · f · ri 를 쓰므로 바깥은 spot · hub_closed 로 부른다. */
async function reviewDueCounts(db, woIds, today) {
  const unfulfilled = require('./reviewObligation.service').unfulfilledSql('ri');
  const rest = `
        AND EXISTS (SELECT 1 FROM review_index ri
                     WHERE ri.sheet_id = spot.sheet_id AND ri.tab_name = spot.tab_name AND ri.row_index = spot.seq
                       AND ri.is_submitted = FALSE AND ${unfulfilled})
        AND NOT EXISTS (SELECT 1 FROM review_closed_targets hub_closed
                         WHERE hub_closed.sheet_id = spot.sheet_id AND hub_closed.tab_name = spot.tab_name AND hub_closed.row_index = spot.seq)`;
  const rcpt = await db.query(
    `/* hub:review_due_receipt */
     SELECT to_char(spot.review_deadline, 'YYYY-MM-DD') AS due_date, COUNT(*)::int AS n
       FROM receipt_pool spot
      WHERE spot.work_order_id = ANY($1::text[]) AND spot.status <> 'cancelled'
        AND spot.review_deadline >= $2::date AND spot.seq IS NOT NULL${rest}
      GROUP BY 1`, [woIds, today]);
  const book = await db.query(
    `/* hub:review_due_booking */
     SELECT to_char(spot.review_deadline, 'YYYY-MM-DD') AS due_date, COUNT(*)::int AS n
       FROM booking_slots spot
      WHERE spot.work_order_id = ANY($1::text[]) AND spot.status <> 'cancelled'
        AND spot.review_deadline >= $2::date AND spot.seq IS NOT NULL${rest}
      GROUP BY 1`, [woIds, today]);
  return [...rcpt.rows, ...book.rows].map(r => ({ date: r.due_date, kind: 'review_due', count: r.n }));
}

/** 열려 있는(status='open') 오늘 이후 자리 — Q&A 자리 + 예약 자리, 날짜별 건수. */
async function slotCounts(db, woIds, today) {
  const q = await db.query(
    `/* hub:slot_qna */
     SELECT to_char(q.slot_date, 'YYYY-MM-DD') AS slot_day, COUNT(*)::int AS n
       FROM qna_slots q
      WHERE q.work_order_id = ANY($1::text[]) AND q.status = 'open' AND q.slot_date >= $2::date
      GROUP BY 1`, [woIds, today]);
  const b = await db.query(
    `/* hub:slot_booking */
     SELECT to_char(b.slot_date, 'YYYY-MM-DD') AS slot_day, COUNT(*)::int AS n
       FROM booking_slots b
      WHERE b.work_order_id = ANY($1::text[]) AND b.status = 'open' AND b.slot_date >= $2::date
      GROUP BY 1`, [woIds, today]);
  return [...q.rows, ...b.rows].map(r => ({ date: r.slot_day, kind: 'slot', count: r.n }));
}

/* ── 보고서 줄(reports) ─────────────────────────────────── */

/** 업체 전용 링크 — 상태 · 발급일 · 마지막 열람일(KST 날짜). 접속 열쇠 칸은 읽지 않는다. 열람 최신 먼저. */
async function advertiserLinkLines(db, companyIds) {
  if (!companyIds.length) return [];
  const { rows } = await db.query(
    `/* hub:links */
     SELECT l.advertiser_id AS company_id, l.active,
            to_char((l.created_at AT TIME ZONE 'Asia/Seoul')::date, 'YYYY-MM-DD') AS issued_day,
            to_char((l.last_used_at AT TIME ZONE 'Asia/Seoul')::date, 'YYYY-MM-DD') AS seen_day
       FROM trackb_advertiser_links l
      WHERE l.advertiser_id = ANY($1::text[])`, [companyIds]);
  return rows
    .map(r => ({ company_id: r.company_id, kind: 'advertiser_link', status: r.active ? 'active' : 'inactive', issued_at: r.issued_day || null, seen_at: r.seen_day || null }))
    .sort((a, b) => {
      if (a.seen_at !== b.seen_at) { if (!a.seen_at) return 1; if (!b.seen_at) return -1; return a.seen_at < b.seen_at ? 1 : -1; }
      return String(b.issued_at || '').localeCompare(String(a.issued_at || ''));
    });
}

/** 「투입 완료」 알림톡(자동 · 접수됨) — 마지막 날짜 + 최근 30일 건수. 90일 안에 하나도 없으면 줄이 없다. */
async function deployNotifyLine(db, tabs, today) {
  if (!tabs.length) return null;
  const { rows } = await db.query(
    `/* hub:notify */
     SELECT to_char(MAX(s.day), 'YYYY-MM-DD') AS last_day,
            COUNT(*) FILTER (WHERE s.day >= ($3::date - 30))::int AS n30
       FROM trackb_deploy_notify_sends s
       JOIN unnest($1::text[], $2::text[]) AS t(sheet_id, tab_name) ON t.sheet_id = s.sheet_id AND t.tab_name = s.tab_name
      WHERE s.kind = 'auto' AND s.state = 'accepted' AND s.day >= ($3::date - 90) AND s.day <= $3::date`,
    [tabs.map(t => t.sheet_id), tabs.map(t => t.tab_name), today]);
  const r = rows[0];
  if (!r || !r.last_day) return null;
  return { kind: 'deploy_notify', status: 'accepted', date: r.last_day, count: r.n30 || 0 };
}

/* ── 요약 본체 ──────────────────────────────────────────── */

async function build(advertiserId, now, db, deps) {
  const today = deps.kstTodayStr(now);
  const base = { ok: true, schema: 1, system: 'review', generated_at: now.toISOString(), today_kst: today, advertiser_id: advertiserId };
  const orders = await loadOrders(db, advertiserId);                   // 못 읽으면 던진다(입구가 500)
  const live = orders.filter(o => !o.tab_deleted);                      // 작업표를 지운 오더는 어느 상자에도 세지 않는다
  if (!live.length) {                                                   // 살아 있는 오더가 1건도 없으면(작업표를 지운 오더만 남은 광고주 포함) 「없다」(보강 3)
    return { ...base, found: false, works: null, progress: null, events: [], reports: [], truncated: { events: false, reports: false }, skipped: [] };
  }

  const skipped = new Set();
  const skipAll = names => names.forEach(n => skipped.add(n));
  const liveIds = live.map(o => o.work_order_id);

  // 1) 작업표 수집 — 못 하면 그에 기대는 모든 갈래를 건너뛴다
  let tabsOf = null, allTabs = [];
  try {
    tabsOf = await collectOrderTabs(db, liveIds);
    allTabs = [...new Map([...tabsOf.values()].flat().map(t => [_k(t.sheet_id, t.tab_name), t])).values()];
  } catch (e) { tabsOf = null; warnBranch('tabs', e); }
  if (!tabsOf) {
    skipAll(SKIP_ORDER.filter(n => n !== 'advertiser_link_shared' && n !== 'contract_link'));   // 링크 줄이 없으니 shared 는 해당 없음 · works 가 통째로 null 이라 contract_link 도 해당 없음
    return finish(base, true, null, null, [], [], false, false, skipped);
  }

  // 2) 상자 가르기 — 마감 목록·작업표 메타를 못 읽거나 모르는 상태 낱말이 있으면 분류 불가
  let box = null;
  let finMap = null, meta = null;
  try {
    const fin = await deps.finishedTabsMap();
    if (fin && fin.ok === true) { finMap = fin.map; meta = await tabMeta(db, allTabs); }
    else warnBranch('box', new Error('finishedTabsMap ok:false'));
  } catch (e) { finMap = null; warnBranch('box', e); }
  const tabDone = t => {
    const m = meta && meta.get(_k(t.sheet_id, t.tab_name));
    return (m && m.closed === true) || deps.isTabFinishedIn(finMap, t.sheet_id, t.tab_name, m ? m.gid : '');
  };
  if (finMap && meta) {
    box = new Map();
    for (const o of live) {
      const tabs = tabsOf.get(o.work_order_id) || [];
      let b;
      if (o.status === 'submitted' || o.status === 'await_chatroom') b = 'waiting_accept';
      else if (o.status === 'rejected' || o.status === 'revision') b = 'returned';
      else if (o.status === 'done') b = 'finished';
      else if (o.status === 'reviewing' || o.status === 'published') b = !tabs.length ? 'setup' : (tabs.every(tabDone) ? 'finished' : 'running');
      else { box = null; warnBranch('box', new Error('알 수 없는 상태 낱말')); break; }
      box.set(o.work_order_id, b);
    }
  }

  let works = null, progress = null, events = [], eventsCut = false;
  if (!box) {
    skipAll(['works', 'progress', 'start', 'review_due', 'slot']);
  } else {
    const counts = { waiting_accept: 0, returned: 0, running: 0, setup: 0, finished: 0 };
    const noCell = [];                                                // 작업오더 칸이 빈 오더(끝나지 않은 것) — 현재 계약이 있는지 정산 연결로 다시 본다
    const running = [];
    for (const o of live) {
      const b = box.get(o.work_order_id);
      counts[b] += 1;
      if (o.unkeyed && b !== 'finished') noCell.push(o);
      if (b === 'running') running.push(o);
    }

    // 확인요청 — 끝나지 않은 오더의 작업표(그 안의 끝난 작업표도 포함)에 열려 있는 글. 끝난 오더의 것은 세지 않는다
    const openTabs = [...new Map(live.filter(o => box.get(o.work_order_id) !== 'finished')
      .flatMap(o => tabsOf.get(o.work_order_id) || []).map(t => [_k(t.sheet_id, t.tab_name), t])).values()];
    let openRequests = null;
    try {
      // 한 번에 하나씩(순서대로) — 끝나지 않은 작업표가 많아도 DB 연결을 한꺼번에 쓰지 않는다. 기존 함수 그대로 부르고 새 SQL 은 없다.
      let sum = 0;
      for (const t of openTabs) sum += Number(await deps.openRequestCounts({ sheetId: t.sheet_id, tabName: t.tab_name })) || 0;
      openRequests = sum;
    } catch (e) { openRequests = null; warnBranch('open_requests', e); }

    // 진행률 · 마감 후보 — 진행 중 오더의 안 끝난 작업표만. 숫자가 없는 작업표(작업표 설정 줄 없음)는 0 으로 더하지 않고
    //   unknown_tabs 개수로 드러낸다(실패가 아니다). tabStatsMap 자체가 실패일 때만 둘 다 null.
    let finishCandidate = 0, prog = { total: 0, submitted: 0, unknown_tabs: 0 };
    if (running.length) {
      let stats = null;
      try { stats = await deps.tabStatsMap(); } catch (e) { stats = null; warnBranch('progress', e); }
      if (!stats || stats.ok !== true) { if (stats) warnBranch('progress', new Error('tabStatsMap ok:false')); prog = null; finishCandidate = null; }
      else {
        const seen = new Set();
        for (const o of running) {
          let cand = false;
          for (const t of tabsOf.get(o.work_order_id) || []) {
            if (tabDone(t)) continue;
            const key = _k(t.sheet_id, t.tab_name);
            const st = stats.map[key];
            if (!st || st.total == null || st.submitted == null || !Number.isFinite(Number(st.total)) || !Number.isFinite(Number(st.submitted))) {
              if (!seen.has(key)) { seen.add(key); prog.unknown_tabs += 1; }
              continue;
            }
            if (deps.finishCandidate(st)) cand = true;
            if (!seen.has(key)) { seen.add(key); prog.total += Number(st.total); prog.submitted += Number(st.submitted); }
          }
          if (cand) finishCandidate += 1;
        }
      }
    }
    if (prog === null) skipped.add('progress'); else progress = prog;

    if (openRequests === null) { skipped.add('works'); }
    else {
      // unkeyed = 현재 계약이 없는 오더 수(결정 539): 작업표 하나라도 살아 있는 정산 연결이 있으면 계약 있음. 못 읽으면 칸으로 대신하지 않고 null.
      let unkeyed = 0;
      if (noCell.length) {
        try {
          const linked = await contractLinkedTabs(db, [...new Map(noCell.flatMap(o => tabsOf.get(o.work_order_id) || []).map(t => [_k(t.sheet_id, t.tab_name), t])).values()]);
          unkeyed = noCell.filter(o => !(tabsOf.get(o.work_order_id) || []).some(t => linked.has(_k(t.sheet_id, t.tab_name)))).length;
        } catch (e) { unkeyed = null; skipped.add('contract_link'); warnBranch('contract_link', e); }
      }
      works = {
        total: counts.waiting_accept + counts.returned + counts.running + counts.setup + counts.finished,
        in_progress: counts.waiting_accept + counts.running + counts.setup,
        waiting_accept: counts.waiting_accept, running: counts.running, setup: counts.setup, returned: counts.returned, finished: counts.finished,
        finish_candidate: finishCandidate,
        open_requests: openRequests,
        unkeyed,
      };
    }

    // 날짜 줄 — 끝나지 않은 오더만
    const notDone = live.filter(o => box.get(o.work_order_id) !== 'finished').map(o => o.work_order_id);
    const startIds = live.filter(o => ['waiting_accept', 'running', 'setup'].includes(box.get(o.work_order_id))).map(o => o.work_order_id);
    const list = [];
    if (notDone.length) {
      try {
        const camp = await liveCampaignStartDates(db, startIds, deps);
        const hope = new Map(live.map(o => [o.work_order_id, o.start_date]));
        const part = [];
        for (const id of startIds) {
          const c = camp.get(id);
          if (c) { if (c.start_date && c.start_date >= today) part.push({ date: c.start_date, kind: 'start', basis: 'campaign', count: 1 }); }
          else { const h = hope.get(id); if (h && h >= today) part.push({ date: h, kind: 'start', basis: 'order_hope', count: 1 }); }
        }
        list.push(...part);
      } catch (e) { skipped.add('start'); warnBranch('start', e); }
      try { list.push(...await reviewDueCounts(db, notDone, today)); } catch (e) { skipped.add('review_due'); warnBranch('review_due', e); }
      try { list.push(...await slotCounts(db, notDone, today)); } catch (e) { skipped.add('slot'); warnBranch('slot', e); }
    }
    const merged = mergeEvents(list);
    events = merged.events; eventsCut = merged.truncated;
  }

  // 3) 보고서 줄 — 작업표만 알면 된다(상자 분류와 무관)
  const reports = []; let reportsCut = false;
  const links = []; let notify = null;
  try {
    const owners = await ownersOfTabs(db, allTabs);
    const companies = [...new Set([...owners.values()].flatMap(s => [...s]))];
    links.push(...await advertiserLinkLines(db, companies));
    if (links.length) {
      // shared — 판정 조회가 실패하면 링크 줄은 두고 shared:null (이 응답은 캐시하지 않는다)
      let sharedSet = null;
      try { sharedSet = await sharedCompanies(db, [...new Set(links.map(l => l.company_id))], advertiserId); } catch (e) { skipped.add('advertiser_link_shared'); warnBranch('advertiser_link_shared', e); }
      for (const l of links) { l.shared = sharedSet ? sharedSet.has(l.company_id) : null; delete l.company_id; }
    }
  } catch (e) { skipped.add('advertiser_link'); links.length = 0; warnBranch('advertiser_link', e); }
  try { notify = await deployNotifyLine(db, allTabs, today); } catch (e) { skipped.add('deploy_notify'); warnBranch('deploy_notify', e); }
  const room = REPORTS_MAX - (notify ? 1 : 0);                           // 알림 줄을 먼저 남기고 링크 줄을 자른다
  reportsCut = links.length > room;
  reports.push(...links.slice(0, Math.max(0, room)));
  if (notify) reports.push(notify);

  return finish(base, true, works, progress, events, reports, eventsCut, reportsCut, skipped);
}

function finish(base, found, works, progress, events, reports, eventsCut, reportsCut, skipped) {
  return {
    ...base, found, works, progress, events, reports,
    truncated: { events: !!eventsCut, reports: !!reportsCut },
    skipped: SKIP_ORDER.filter(n => skipped.has(n)),
  };
}

/**
 * 광고주 한 곳의 요약. opts = { now, db, deps, cache } — 시험이 시계·DB·단일 출처 함수를 바꿔 끼울 수 있다.
 * cache:true(입구)면 같은 번호를 30초 동안 다시 계산하지 않는다.
 */
async function summarize(advertiserId, opts = {}) {
  const now = opts.now instanceof Date ? opts.now : new Date();
  const deps = { ...defaultDeps(), ...(opts.deps || {}) };
  const db = opts.db || require('../db/pool');
  const key = String(advertiserId).toLowerCase();
  if (opts.cache === true) {
    const hit = _cache.get(key);
    const age = hit ? now.getTime() - hit.at : -1;
    if (hit && age >= 0 && age < CACHE_TTL_MS) return { ...hit.body, advertiser_id: advertiserId };
  }
  const body = await build(advertiserId, now, db, deps);
  if (opts.cache === true && body.skipped.length === 0) {
    _cache.delete(key);
    while (_cache.size >= CACHE_MAX) _cache.delete(_cache.keys().next().value);
    _cache.set(key, { at: now.getTime(), body });
  }
  return body;
}

module.exports = {
  summarize, defaultDeps, CACHE_MAX, CACHE_TTL_MS,
  loadOrders, collectOrderTabs, ownersOfTabs, tabsOfCompanies, sharedCompanies, COMPANY_TABS_CTE, liveCampaignStartDates, reviewDueCounts, slotCounts,
  _resetCacheForTest() { _cache.clear(); },
  _cacheSize() { return _cache.size; },
};
