/**
 * Track B — 백그라운드 평행 트랙(리뷰웹시스템[3버전]의 그림자) 라우트.
 *
 * ★ 무영향·격리: 투영/대조/소유는 master 전용. 작업보드 표 열람은 리뷰어를 제외한 로그인 역할에
 *   열되, advertiser(광고주)는 PII 마스킹·읽기 전용으로 제한한다. 라이브 검색·주문·시트 흐름은 건드리지 않는다.
 *   되돌리기 = app.js 마운트 제거.
 */
const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const { authMiddleware, adminOrMasterMiddleware, masterOnlyMiddleware } = require('../middleware/auth.middleware');
const pool = require('../db/pool');
const imageEdge = require('../services/imageEdge.service');
const svc = require('../services/trackB.service');
const settlementDue = require('../services/settlementDue.service');   // 입금기한 창(결정 570)
const participants = require('../services/participants.service');
const authSvc = require('../services/auth.service');
const { advertiserLinkLimiter } = require('../middleware/rateLimit.middleware');
const { imageApiLimiter, productPageLimiter } = require('../middleware/rateLimit.middleware');
const sheetlessStatus = require('../services/sheetlessStatus.service');
const shareLinks = require('../services/shareLink.service');   // 작업보드·업체 공유 링크(131)
const { isTrackingField } = require('../utils/trackingColumn');   // 택배송장 열 판정 단일 출처(사본 금지)
const { addClient: addSseClient } = require('../utils/sse');
const shortLinkSvc = require('../services/shortLink.service');
const advWorkLinks = require('../services/advertiserWorkLink.service');   // 업체 작업 링크 단축 주소(229 · 결정 419)
// ★ 이 파일은 예전부터 `logger` 를 최상위 import 없이 써 왔다(review-inspect 목록 실패 경로) —
//   그 자리는 평소 안 타서 드러나지 않았을 뿐 ReferenceError 였다. 여기서 함께 바로잡는다.
const { logger } = require('../utils/logger');

router.use('/dual-purchase', require('./dualChannelStaffHttp.routes').createDualStaffPurchaseRouter());

function _by(req) { return String((req.admin && (req.admin.name || req.admin.role)) || 'admin').slice(0, 100); }
function _role(req) { return (req.admin && req.admin.role) || ''; }

// 작업보드 편집 스코프: 내부 역할(master/admin/staff)=전체 허용, advertiser/그외=차단.
async function _ensureEditScope(req, sheetId, tabName) {
  const role = _role(req);
  if (role === 'master' || role === 'admin' || role === 'staff') return { ok: true };
  return { ok: false, code: 403, error: '편집 권한이 없습니다.' };
}

// 작업표 셀 값 편집/붙여넣기는 내부 직원 모두에게 허용한다.
// 마감·정산처럼 작업의 상태나 금액을 바꾸는 기능은 위의 담당 작업 스코프를 계속 사용한다.
//
// ★★ 광고주(업체)는 **택배송장 열 한 칸만** 편집한다(사용자 확정 2026-08-19) — 배송 대행 작업의
//    송장 입력은 업체가 하는 일이라 그 칸만 열고 나머지 열은 종전대로 열람 전용으로 둔다.
//    ① 열 판정은 `utils/trackingColumn` 단일 출처(화면 사본은 회귀가드가 일치를 고정)
//    ② 탭 스코프는 스레드와 **같은 게이트**(`_ensureThreadScope` = canAccessTab + 브랜드 배정) —
//       여기서 스코프 규칙을 새로 쓰면 남의 업체 탭에 도달하는 경로가 하나 더 생긴다.
//    ③ field 가 없거나 송장 열이 아니면 종전대로 403(fail-closed).
async function _ensureWorkdeskCellEditScope(req, { sheetId, tabName, field } = {}) {
  const role = _role(req);
  if (role === 'master' || role === 'admin' || role === 'staff') return { ok: true };
  if (role === 'advertiser' && isTrackingField(field)) return await _ensureThreadScope(req, sheetId, tabName);
  return { ok: false, code: 403, error: '편집 권한이 없습니다.' };
}

// 스레드 스코프 가드: 내부 역할(master/admin/staff)=전체 · advertiser=소유 탭(양방향 협업) · reviewer 차단.
//   ★ (sheetId, tabName) 기준 canAccessTab(gid 신뢰 금지). 광고주 내부글 제외는 서비스(internal_only 필터)가 담당.
async function _ensureThreadScope(req, sheetId, tabName) {
  const role = _role(req);
  if (role === 'master' || role === 'admin' || role === 'staff') return { ok: true };
  if (role === 'advertiser') {
    const okc = await svc.canAccessTab({ role, staffName: (req.admin && req.admin.name) || null, advertiserId: (req.admin && req.admin.advertiser_id) || null, sheetId, tabName });
    if (!okc) return { ok: false, code: 403, error: '스코프 밖 탭(담당/소유 아님)' };
    // 094: 브랜드 링크 세션은 소유 탭 중에서도 **그 브랜드에 배정된 탭만**(타 브랜드 작업 도달 불가).
    if (role === 'advertiser' && req.admin && req.admin.brand_id) {
      const okb = await svc.brandTabAllowed({ brandId: req.admin.brand_id, advertiserId: req.admin.advertiser_id, sheetId, tabName });
      if (!okb) return { ok: false, code: 403, error: '스코프 밖 탭(브랜드 미배정)' };
    }
    return { ok: true };
  }
  return { ok: false, code: 403, error: '권한이 없습니다.' };
}

// (수동 그림자 투영 POST /project 는 2026-09-28 제거 — 결정 186 5번. 자동 투영 크론은 그대로.)

// ── parity 리포트(B ↔ A, 6차원×3버킷) — 내부 담당자(master/admin/staff) ──
//   관측 뷰의 [정밀] 버튼이 호출하는데 게이트가 더 좁으면 그 버튼이 dead-end 가 된다.
//   PII 등가: real/benign 샘플 phone8은 _mask 처리 + 동일 수치가 parity-all(adminOrMaster)로 기노출 → 신규 노출 0.
router.get('/parity', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName } = req.query;
    if (!sheetId || !tabName) return res.status(400).json({ ok: false, error: 'sheetId, tabName 필수' });
    res.json({ ok: true, ...(await svc.parityReport({ sheetId, tabName })) });
  } catch (err) { next(err); }
});

// ── 작업/소유 UI 공용: 활성 탭 목록 — adminOrMaster(그림자 콘솔 스코프) ──
//   participants/tabs 는 master 전용이라 admin이 소유 지정 화면의 시트 피커를 못 채운다.
//   Track B 콘솔은 adminOrMaster 이므로 같은 읽기전용 목록을 네임스페이스 내에서 재노출한다.
router.get('/tabs', authMiddleware, async (req, res, next) => {
  try {
    const role = _role(req);
    if (!['master', 'admin', 'staff', 'advertiser'].includes(role)) return res.status(403).json({ ok: false, error: '권한 없음' });
    // 작업보드의 표 열람·셀 범위 선택/합계는 리뷰어를 제외한 로그인 역할 모두에게 연다.
    // 광고주는 타 업체 작업도 목록에서 열 수 있지만, service의 advertiser 렌즈가 PII를 마스킹하고
    // 편집·정산·스레드 같은 별도 권한 기능은 기존 스코프를 그대로 유지한다.
    // 결정 281: 작업표 원장으로만 살아 있는 시트 기반 작업은 **보는 목록**에만 — 홈 작업목록(stats=1)·작업바(participantTabs=1).
    //   매개변수 없는 호출(모집공고 발행 대상 선택)·forMapping 에는 싣지 않는다(시트와 끊긴 탭이 공고 대상이 되면 주문이 실패).
    const includeParticipantTabs = req.query.forMapping !== '1' && (req.query.stats === '1' || req.query.participantTabs === '1');
    const tabs = await svc.scopedActiveTabs({ role, staffName: req.admin && req.admin.name, advertiserId: (req.admin && req.admin.advertiser_id) || null, limit: req.query.limit, forMapping: req.query.forMapping === '1', allStaff: role === 'staff', allWorkdesk: true, includeParticipantTabs });
    // ── 마감(전사 공통) 주석 + 작업목록 통계(?stats=1) ── migration 088 · PRD prd-workboard-worktabs.html
    //   ★ 스코프 단일 출처는 위 scopedActiveTabs 하나 — 여기서는 그 결과에 **주석만** 얹는다.
    //     서버가 마감 탭을 거르지 않는 이유 = 홈 "마감 보관함"이 같은 응답에서 마감분을 골라 그린다.
    //   ★ 광고주(외부)에게는 주석을 붙이지 않는다 — 마감자(직원 이름)·담당자·캠페인명은 내부 정보다.
    // ★ 목록이 상한에 닿았는지 알린다 — 마감 탭도 이 상한을 차지하므로(서버가 거르지 않는다) 마감이
    //   쌓이면 **진행 중 작업이 조용히 잘려 나간다**. 잘림을 숨기면 "목록이 짧은 게 작업이 적어서인지
    //   잘려서인지" 구분되지 않는다(투영 커버리지 truncated 선례).
    const lim = Math.min(Math.max(parseInt(req.query.limit, 10) || 500, 1), 2000);
    const out = { ok: true, count: tabs.length, tabs, truncated: tabs.length >= lim };
    if (role !== 'advertiser') {
      const fin = await svc.finishedTabsMap();
      // stats=1 은 홈 작업 목록 전용(담당자·인원/제출/입금). 실패해도 목록 자체는 그대로 뜬다(fail-soft).
      const stats = req.query.stats === '1' ? await svc.tabStatsMap() : null;
      // ★★ 조회 실패를 **응답에 실어** 프론트가 기존 주석을 덮지 않게 한다 — 빈 맵만 주면 프론트가
      //   "아무것도 마감 안 됨"으로 읽어 **마감 작업 전부가 작업보드로 되살아나고 보관함이 빈다**(무신호).
      // 연결된 모집공고 주석([공고] 버튼 재료) — 홈 작업 목록 전용(stats=1). 실패해도 목록은 뜬다.
      //   ★ 조회 실패를 빈 맵으로 접으면 화면이 "공고 없음"으로 읽어 **이미 있는 공고를 또 발행**한다.
      //   ★ fresh=1 = 공고를 방금 저장한 직후의 재조회(30초 캐시를 건너뛴다). 없으면 발행하고도
      //     한동안 [＋공고발행]이 그대로 남아 "저장이 안 된 것"으로 보인다.
      const camps = req.query.stats === '1' ? await svc.tabCampaignsMap({ force: req.query.fresh === '1' }) : null;
      // ★ 결정 254: 원본 오더가 인트라넷에서 삭제된 작업 주석(홈 작업 목록 전용 · 실패 = 주석 없음)
      const sod = req.query.stats === '1' ? await svc.sourceOrderDeletedMap() : null;
      // ★★ 결정 335: 홈 총건수 = 업체 화면과 같은 판정(tabRecruitTotalsFor — 공고 우선, 없으면 탭에 연결된 발주).
      //   이 응답의 탭만 넘긴다(스코프 단일 출처는 위 scopedActiveTabs). 실패 = 칸 미동봉 → 화면이 종전 경로로 접힌다.
      const rqm = req.query.stats === '1' ? await svc.tabRecruitTotalsFor(tabs) : null;
      if (rqm && !rqm.ok) out.recruitQuotaUnavailable = true;
      if (!fin.ok) out.finishedUnavailable = true;
      if (stats && !stats.ok) out.statsUnavailable = true;
      if (camps && !camps.ok) out.campaignsUnavailable = true;
      if (sod && !sod.ok) out.sourceOrderDeletedUnavailable = true;   // 결정 254: 실패를 알려 화면이 기존 표시를 덮지 않게
      for (const t of tabs) {
        // 이름 우선 → gid 폴백(운영 중 탭 리네임으로 마감이 조용히 풀리는 것 방지)
        const g = String(t.tabGid == null ? '' : t.tabGid).trim();
        const f = fin.map[`${t.sheetId}\t${t.tabName}`] || (g ? fin.map[`${t.sheetId}\tgid:${g}`] : null);
        if (f) { t.finished = true; t.finishedAt = f.finishedAt; t.finishedBy = f.finishedBy; }
        // ★ stats 맵은 전 탭 무스코프다 — 응답엔 **이 루프로 걸러진 탭의 값만** 실린다(맵 자체 전달 금지).
        if (stats && stats.map[`${t.sheetId}\t${t.tabName}`]) t.stats = stats.map[`${t.sheetId}\t${t.tabName}`];
        // ★ 공고 주석도 **이 루프로 걸러진 탭의 값만** 실린다(맵 자체 전달 금지 — stats 와 같은 규율).
        //   이름 우선 → gid 폴백(마감 주석과 같은 키 규칙). 한 탭에 여럿이면 그대로 배열로 내려보내
        //   화면이 생성일과 함께 보여주고 고르게 한다(사용자 확정).
        if (camps) {
          const c = camps.map[`${t.sheetId}\t${t.tabName}`] || (g ? camps.map[`${t.sheetId}\tgid:${g}`] : null);
          if (c && c.length) t.campaigns = c;
        }
        if (rqm && rqm.ok) {
          const v = rqm.map.get(`${t.sheetId}\t${t.tabName}`);
          // 키가 없을 수 없지만(넘긴 탭 전부를 돌려준다) 만약 없으면 모름 = null(0 으로 꾸미지 않는다).
          t.recruitQuota = v ? { total: v.total, source: v.source } : { total: null, source: 'none' };
        }
        if (sod) {
          const d = sod.map[`${t.sheetId}\t${t.tabName}`] || (g ? sod.map[`${t.sheetId}\tgid:${g}`] : null);
          if (d) t.sourceOrderDeleted = d;
        }
      }
    }
    res.json(out);
  } catch (err) { next(err); }
});

// 작업검색 전용 아카이브 목록. 활성 탭 목록과 섞지 않아 작업바/홈에는 되살리지 않고,
// 검색할 때만 내려준다. 아카이브에는 내부 운영 정보가 있으므로 외부 광고주·리뷰어는 차단한다.
router.get('/workdesk/archived-search', authMiddleware, async (req, res, next) => {
  try {
    const role = _role(req);
    if (!['master', 'admin', 'staff'].includes(role)) return res.status(403).json({ ok: false, error: '권한 없음' });
    const q = String(req.query.q || '').trim();
    if (!q) return res.json({ ok: true, tabs: [] });
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 200);
    const { rows } = await pool.query(
      `SELECT ima.sheet_id AS "sheetId", ima.tab_name AS "tabName", ima.tab_gid AS "tabGid",
              COALESCE(NULLIF(tc.display_name, ''), ima.tab_name) AS "displayName",
              COALESCE(ima.campaign_name, '') AS "campaignName",
              ima.archived_at AS "archivedAt", ima.archived_by AS "archivedBy"
         FROM index_master_archive ima
         LEFT JOIN tab_configs tc ON tc.sheet_id=ima.sheet_id AND tc.tab_name=ima.tab_name
        WHERE ima.tab_name ILIKE $1 OR ima.campaign_name ILIKE $1 OR tc.display_name ILIKE $1
        ORDER BY ima.archived_at DESC
        LIMIT $2`, [`%${q}%`, limit]);
    res.set('Cache-Control', 'private, no-store');
    res.json({ ok: true, tabs: rows.map(t => ({ ...t, archived: true })) });
  } catch (err) { next(err); }
});

// ── 마감 보관함 "예전 마감 작업" — 옛 관리자 대시보드 ⬛ 마감(tab_configs.is_closed) 목록 (결정 258) ──
//   ★ 읽기 전용 · 쓰기 0 — 옛 마감을 🏁(trackb_tab_finished)로 옮기지 않는다(결정 255: ⬛/🏁 을 섞지 않는다).
//     대부분 이미 보관(index_master_archive)돼 있어 열면 작업검색의 *마감 작업과 같은 읽기 전용 경로로 열린다.
//   ★ 권한·노출은 archived-search 와 같다(내부 운영 정보 — 광고주·리뷰어 차단). 담당 스코프는 두지 않는다(검색과 동일).
router.get('/workdesk/legacy-closed', authMiddleware, async (req, res, next) => {
  try {
    const role = _role(req);
    if (!['master', 'admin', 'staff'].includes(role)) return res.status(403).json({ ok: false, error: '권한 없음' });
    const { rows } = await pool.query(
      `SELECT tc.sheet_id AS "sheetId", tc.tab_name AS "tabName",
              COALESCE(NULLIF(ima.tab_gid, ''), tc.tab_gid) AS "tabGid",
              COALESCE(NULLIF(tc.display_name, ''), tc.tab_name) AS "displayName",
              COALESCE(NULLIF(ima.campaign_name, ''), tc.campaign_name, '') AS "campaignName",
              ima.archived_at AS "archivedAt", tc.updated_at AS "closedAt",
              (ima.sheet_id IS NOT NULL) AS "hasArchive"
         FROM tab_configs tc
         LEFT JOIN index_master_archive ima ON ima.sheet_id = tc.sheet_id AND ima.tab_name = tc.tab_name
        WHERE tc.is_closed
        ORDER BY COALESCE(ima.archived_at, tc.updated_at) DESC NULLS LAST, tc.tab_name
        LIMIT 2000`);
    res.set('Cache-Control', 'private, no-store');
    res.json({ ok: true, tabs: rows.map(t => ({ ...t, archived: true })) });
  } catch (err) { next(err); }
});

// ── 홈 [저장폴더] 현영 버튼 — [리뷰]/{현금영수증} 서브폴더 해석 ──────────────────────
//   현영 서브폴더는 업로드 시 즉석 생성되고 URL 이 어디에도 저장돼 있지 않다(리뷰·구매캡처와 다른 점).
//   ★ find-only — 여기서 폴더를 만들지 않는다(사용자 확정 Q2). 폴더 생성 경로는 업로드(review-upload)·
//     스마트빌드(reviewFolders) 단일 경로 유지 — 사본 경로를 두면 라벨·소유권 규칙이 갈라진다.
//   ★ fail-soft — 어떤 실패도 200 + 사유로 돌려준다(클릭 한 번에 500 을 보여줄 이유가 없다).
//   찾은 URL 은 불변이라 길게(10분), 미발견은 짧게(60초 — 그 사이 첫 현영 캡처가 올 수 있다) 캐시.
const _tabFolderCache = new Map();
const _tabFolderInfoCache = new Map();
router.get('/tab-folders', authMiddleware, internalMiddleware, async (req, res) => {
  const sheetId = String(req.query.sheetId || '').trim();
  const tabName = String(req.query.tabName || '').trim();
  if (!sheetId || !tabName) return res.json({ ok: false, error: 'sheetId·tabName이 필요합니다.' });
  // kind=info = 작업보드 상단 폴더 버튼용 **가산 분기** — 그 탭의 세 폴더 재료를 한 번에 알려준다.
  //   ★ 신규 엔드포인트 0(같은 라우트·같은 스코프 게이트) + Drive 무접촉(tab_configs 한 줄 조회).
  //   ★ 홈처럼 stats=1(review_index 전체 GROUP BY)을 붙이지 않는다 — 작업 탭을 열 때마다 무거운
  //     집계를 돌리는 것은 CLAUDE.md 가 못박은 금지선이다. 여기선 그 탭 한 줄만 읽는다.
  const wantInfo = String(req.query.kind || '') === 'info';
  const key = `${sheetId}\t${tabName}`;
  try {
    // staff는 작업보드 전체 운영 권한이므로 담당 여부와 무관하게 폴더를 연다.
    if (wantInfo) {
      const ih = _tabFolderInfoCache.get(key);
      if (ih && Date.now() - ih.at < 60000) return res.json({ ok: true, kind: 'info', ...ih.val });
    } else {
      const hit = _tabFolderCache.get(key);
      if (hit && Date.now() - hit.at < (hit.url ? 600000 : 60000)) {
        return res.json({ ok: !!hit.url, url: hit.url || null, error: hit.url ? undefined : hit.msg });
      }
    }
    const { cashReceiptSlotInfo, CR_MISCONFIG_NOTE } = require('../utils/captureSlots');
    const campaignCashReceipt = (await require('../services/cashReceiptContext.service')
      .cashReceiptRequiredForTab({ sheetId, tabName }).catch(() => null)) === true;
    if (wantInfo) {
      const r = await pool.query(
        `SELECT folder_url, capture_folder_url, capture_slots, income_type
           FROM tab_configs WHERE sheet_id = $1 AND tab_name = $2 LIMIT 1`, [sheetId, tabName]);
      const t = r.rows[0];
      if (!t) {
        /* ★★ 예전 ⬛ 보관 작업(옛 대시보드 /api/archive/* 가 tab_configs 를 지웠다 · migration 204) —
           보관 기록에 남긴 폴더 주소로 접는다. tab_configs 를 되살리지 않는다(결정 267: 주기 재생성이
           보관 명단을 되살린다). 현영 대상 여부는 등록행이 없어 **모른다** — cashReceipt 를 싣지 않는다
           (false 로 꾸미면 "대상 아님"이라 말하게 된다). 칸이 아직 없는 DB(배포 직후)는 종전 응답. */
        let a = null;
        try {
          const ar = await pool.query(
            `SELECT folder_url, capture_folder_url FROM index_master_archive
              WHERE sheet_id = $1 AND tab_name = $2 LIMIT 1`, [sheetId, tabName]);
          a = ar.rows[0] || null;
        } catch (_) { a = null; }
        if (a && (a.folder_url || a.capture_folder_url)) {
          const val = { folderUrl: a.folder_url || null, captureFolderUrl: a.capture_folder_url || null, archived: true };
          _tabFolderInfoCache.set(key, { at: Date.now(), val });
          return res.json({ ok: true, kind: 'info', ...val });
        }
        return res.json({ ok: false, kind: 'info',
          error: a ? '보관된 작업인데 폴더 주소 기록이 없습니다' : '등록되지 않은 탭입니다.' });
      }
      const cri = cashReceiptSlotInfo(t.capture_slots, t.income_type, campaignCashReceipt);
      const val = {
        folderUrl: t.folder_url || null,
        captureFolderUrl: t.capture_folder_url || null,
        cashReceipt: !!cri.slot,
        // 오설정(현영인데 슬롯 없음)일 때만 실린다 — 버튼 툴팁이 '대상 아님'으로 뭉개지 않게.
        ...(!cri.slot && cri.incomeSaysCashReceipt ? { cashReceiptNote: CR_MISCONFIG_NOTE } : {}),
      };
      _tabFolderInfoCache.set(key, { at: Date.now(), val });
      // ★ kind 를 되돌려준다 — 프론트가 **이 응답이 info 응답인지** 확인할 유일한 표식이다.
      //   구버전 백엔드는 kind 를 모르고 현영(receipt) 분기로 답하는데, 표식이 없으면 프론트가 그
      //   `{ok:true,url}` 을 info 로 오독해 "폴더 미생성"으로 위장한다(배포 스큐 실측 시나리오).
      return res.json({ ok: true, kind: 'info', ...val });
    }
    const { rows } = await pool.query(
      `SELECT folder_url, capture_slots, income_type FROM tab_configs WHERE sheet_id = $1 AND tab_name = $2 LIMIT 1`,
      [sheetId, tabName]);
    const tc = rows[0];
    if (!tc) return res.json({ ok: false, error: '등록되지 않은 탭입니다.' });
    // ★ 현영 대상 판정은 captureSlots.cashReceiptSlotInfo 단일 규칙 — 버튼 활성(홈·업체관리·작업보드)과
    //   이 허용 판정이 **같은 함수**여야 "눌리는데 거부"/"대상인데 안 눌림"이 생기지 않는다.
    const cr = cashReceiptSlotInfo(tc.capture_slots, tc.income_type, campaignCashReceipt);
    if (!cr.slot) {
      // ★ 사유를 구분한다 — 진행방식이 현영인데 슬롯에서 못 찾은 것과, 애초에 대상이 아닌 것은 다른 일이다
      //   ("대상 아님"으로 뭉개면 관리자가 무엇을 고쳐야 할지 알 수 없다).
      return res.json({ ok: false, error: cr.incomeSaysCashReceipt ? CR_MISCONFIG_NOTE : '현금영수증 발행 대상 작업이 아닙니다.' });
    }
    const driveService = require('../services/drive.service');   // 지연 require — 테스트가 이 라우터를 스텁 pool 로 실행할 때 Drive 스택 무부하
    // ★ 폴더 이름 = 그 슬롯의 **실제 라벨**(업로드가 그 라벨로 서브폴더를 만든다).
    //   종전 `slotLabel(...,'receipt')` 은 수동 슬롯 탭(key=slot2)에서 문자열 'receipt' 를 뒤졌다.
    const label = (cr.slot && cr.slot.label) || '현금영수증';
    const rootFolderId = process.env.AI_REVIEW_FOLDER_ID || process.env.DRIVE_ROOT_FOLDER_ID;
    // 업로드와 같은 비공개 전용 경로를 생성 없이 찾는다. [리뷰] 하위는 업체 공유 대상이라 보지 않는다.
    const found = await driveService.findReceiptFolderPath(rootFolderId, sheetId, tabName, label);
    if (!found) {
      const msg = '현영 캡처가 아직 없어 폴더가 만들어지지 않았습니다.';
      _tabFolderCache.set(key, { at: Date.now(), url: null, msg });
      return res.json({ ok: false, error: msg });
    }
    const url = found.webViewLink || `https://drive.google.com/drive/folders/${found.id}`;
    _tabFolderCache.set(key, { at: Date.now(), url });
    res.json({ ok: true, url });
  } catch (err) {
    logger.warn(`[trackB] tab-folders 해석 실패(${tabName}): ${err.message}`);
    res.json({ ok: false, error: '폴더 정보를 불러오지 못했습니다 — 잠시 후 다시 시도해 주세요.' });
  }
});

// 작업보드 쓰기는 입금대상의 자격·금액·입금상태를 바꿀 수 있다.
// 각 라우트를 별도로 열거하면 신규 편집 경로가 추가될 때 빠지므로, 성공한 쓰기 전체가
// 실행 중이던 입금대상 집계 세대를 폐기한다. 데이터를 바꾸지 않고 후속 조회만 새로 시작한다.
router.use('/workdesk', (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.once('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 300) _invalidatePaymentTargetFlights();
    });
  }
  next();
});

// ── 열린 작업 줄(개인별·순서 보존) — 작업보드 로그인 사용자 누구나(자기 것만) ──
//   ★ 즐겨찾기와 같은 골격이되 **별도 원장**: 즐겨찾기는 Set 으로 접혀 순서가 사라진다(migration 089 주석).
router.get('/workdesk/worktabs', authMiddleware, async (req, res, next) => {
  try {
    const r = await svc.getWorkdeskWorktabs(_by(req));
    // ★ 조회 실패를 고지한다 — 없으면 프론트가 빈 배열을 "저장된 줄 없음"으로 신뢰해 로컬을 덮고,
    //   다음 저장에서 서버 행이 통째로 대체된다(사용자 데이터 영구 삭제).
    res.json({ ok: true, tabs: r.tabs, ...(r.ok ? {} : { worktabsUnavailable: true }) });
  } catch (err) { next(err); }
});
router.post('/workdesk/worktabs', authMiddleware, async (req, res, next) => {
  try {
    const out = await svc.setWorkdeskWorktabs(_by(req), (req.body && req.body.tabs));
    res.status(out.ok ? 200 : 400).json(out);
  } catch (err) { next(err); }
});

// ── 작업 마감/복귀(전사 공통) — master/admin 전체 · staff 담당 탭만 · advertiser 차단 ──
//   ★ finish=true 는 body.inspected(리뷰폴더 마감자료 검수 확인) 없이는 서비스가 거부한다 —
//     확인창 체크를 우회한 요청을 서버가 막는다(프론트만 믿지 않는다).
router.post('/workdesk/tab-finish', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, tabGid, finish, inspected } = req.body || {};
    if (!sheetId || !tabName) return res.status(400).json({ ok: false, error: 'sheetId, tabName 필수' });
    const scope = await _ensureEditScope(req, sheetId, tabName);
    if (!scope.ok) return res.status(scope.code || 403).json({ ok: false, error: scope.error });
    // ★ 복귀는 명시적으로만 — `finish !== false` 로 두면 문자열 'false'·0 이 **마감으로** 해석된다.
    const wantFinish = !(finish === false || finish === 'false' || finish === 0 || finish === '0');
    const out = await svc.setTabFinished({
      sheetId, tabName, tabGid,
      finish: wantFinish, inspected: inspected === true, by: _by(req),
    });
    res.status(out.ok ? 200 : 400).json(out);
  } catch (err) { next(err); }
});

// ── 결정 232: 상품 모르는 주문의 구매 캡처를 AI 로 읽어 작업표 「상품」 칸 채우기 — adminOrMaster ──
//   mode 'preview' = 캡처 판독 + 상품 짝짓기 결과만(쓰기 0) · mode 'apply' = confirm:true + 사람이 본 picks 그대로 적기.
//   ★ AI 비용 때문에 크론 없이 사람이 필요할 때만. 전사 데이터 쓰기라 adminOrMaster 로 좁힌다.
router.post('/campaigns/:id/capture-product-fill', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  const fill = require('../services/captureProductFill.service');
  const cls = require('../services/captureClassify.service');
  try {
    const b = req.body || {};
    const campaignId = String(req.params.id || '');
    // ★ 결정 383 — 같은 버튼·같은 권한으로 옵션 없는 「택1」 공고의 작업보드 「분류」 칸을 채운다(빈 칸만 · 보관 공고 제외).
    const classify = b.target === 'classify';
    if (b.mode === 'apply') {
      if (b.confirm !== true) return res.status(400).json({ ok: false, code: 'confirm_required', error: '미리보기를 확인한 뒤 confirm:true 로 실행하세요.' });
      if (classify) return res.json(await cls.applyCaptureClassify({ campaignId, picks: b.picks, by: _by(req) }));
      return res.json(await fill.applyCaptureProducts({ campaignId, picks: b.picks, by: _by(req) }));
    }
    if (classify) return res.json(await cls.previewCaptureClassify({ campaignId, limit: b.limit, offset: b.offset }));
    return res.json(await fill.previewCaptureProducts({ campaignId, limit: b.limit, offset: b.offset }));
  } catch (err) {
    if (err && (err instanceof fill.CaptureFillError || err instanceof cls.ClassifyError || err.name === 'ProductColumnError' || err.constructor && err.constructor.name === 'ProductColumnError')) {
      return res.status(400).json({ ok: false, code: err.code, error: err.message });
    }
    next(err);
  }
});

// ── 작업 자동 마감(수동 실행·미리보기) — adminOrMaster ──────────────────────────────
//   평상시엔 크론이 돈다(10분). 이 라우트는 **진단·수동 실행** 창구다("왜 아직 안 넘어갔지?").
//   ★★ **`auto` 를 body 에서 받지 않는다** — 검수 확인 게이트를 우회하는 값은 서버 코드만
//     세운다(서비스가 내부에서 `auto:true`). 여기서 body 로 열면 그 게이트가 무의미해진다.
//   ★ 기본은 **미리보기(쓰기 0건)** — 실행은 `confirm:true` 를 명시해야 한다.
//   ★ 전사 상태라 스코프 없음(마감은 전 직원 공통) — 그래서 adminOrMaster 로 좁힌다.
router.post('/workdesk/auto-finish', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    const out = await svc.autoFinishEligibleTabs({
      dryRun: b.confirm !== true,
      by: `자동 마감(${_by(req) || '수동 실행'})`,
    });
    res.status(out.ok ? 200 : 400).json(out);
  } catch (err) { next(err); }
});

// ── 작업목록 즐겨찾기(로그인 계정별 개인화·영속) — 작업보드 로그인 사용자 누구나(자기 것만) ──
router.get('/workdesk/favorites', authMiddleware, async (req, res, next) => {
  try { res.json({ ok: true, favorites: await svc.getWorkdeskFavorites(_by(req)) }); }
  catch (err) { next(err); }
});
router.post('/workdesk/favorites', authMiddleware, async (req, res, next) => {
  try {
    const out = await svc.setWorkdeskFavorites(_by(req), (req.body && req.body.favorites));
    res.status(out.ok ? 200 : 400).json(out);
  } catch (err) { next(err); }
});

// ── 작업보드 업체목록 배치(로그인 계정별·순서 보존) ──
// 즐겨찾기는 집합이라 순서를 표현할 수 없다. 드래그 결과는 별도 배열 원장으로만 저장한다.
router.get('/workdesk/advertiser-order', authMiddleware, async (req, res, next) => {
  try { res.json(await svc.getWorkdeskAdvertiserOrder(_by(req))); }
  catch (err) { next(err); }
});
router.post('/workdesk/advertiser-order', authMiddleware, async (req, res, next) => {
  try {
    const out = await svc.setWorkdeskAdvertiserOrder(_by(req), req.body && req.body.advertiserKeys);
    res.status(out.ok ? 200 : 400).json(out);
  } catch (err) { next(err); }
});

// ── 관측 대시보드: 투영된 전 탭 롤업(카운트 대조 + 준비도) — 내부 담당자(master/admin/staff) ──
//   coverage = 투영완료/총작업 · 미투영 요약(읽기 전용). items 는 **투영된 탭만** 담으므로 미투영 탭은
//   목록에 아예 없다 → 분모를 따로 실어 보내야 화면이 "총 몇 개 중 몇 개"를 말할 수 있다.
//   ★ 부가 신호라 **fail-soft**: 커버리지 조회가 실패해도 관측 목록 자체는 그대로 뜬다(null = 화면 '?').
//     필드 부재(구버전 백엔드)와 null(조회 실패)을 프론트가 구분한다 — 배포 스큐 허위 정상 차단.
router.get('/overview', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const items = await svc.overview();
    // items 를 재료로 넘겨 "투영완료 = 이 목록에 뜨는 탭"을 구조적으로 보장(+ 중복 조회 제거).
    const coverage = await svc.projectionCoverage({ projectedTabs: items }).catch(e => {
      logger.warn(`[trackB] projectionCoverage 실패: ${e.message}`);
      return null;
    });
    res.json({ ok: true, items, coverage });
  } catch (err) { next(err); }
});
// ── 리뷰 사진 줄 재연결(2026-10-02 · migration 172 · 결정 186 별건) — adminOrMaster ──
//   시트 시절 줄 이동으로 옛 번호에 남은 리뷰 사진을 지금 그 사람의 줄로 다시 잇는다.
//   summary·preview = 쓰기 0 / apply = confirm:true + 화면이 본 (파일·출발·도착)이 다시 계산한 계획과 같아야.
const reviewPhotoRelink = require('../services/reviewPhotoRelink.service');
function _relinkFail(res, err, next) {
  if (err instanceof reviewPhotoRelink.RelinkError) return res.status(err.status || 400).json({ ok: false, code: err.code, error: err.message });
  return next(err);
}
router.get('/review-photo-relink/summary', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try { res.json(await reviewPhotoRelink.summary({ tier: req.query.tier === '2' ? 2 : 1 })); } catch (err) { _relinkFail(res, err, next); }
});
router.get('/review-photo-relink/preview', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try { res.json(await reviewPhotoRelink.preview({ sheetId: req.query.sheetId, tabName: req.query.tabName, tier: req.query.tier === '2' ? 2 : 1 })); }
  catch (err) { _relinkFail(res, err, next); }
});
router.post('/review-photo-relink/apply', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    res.json(await reviewPhotoRelink.apply({ sheetId: b.sheetId, tabName: b.tabName, items: b.items,
      confirm: b.confirm === true, by: _by(req), tier: b.tier === 2 ? 2 : 1 }));
  } catch (err) { _relinkFail(res, err, next); }
});
router.post('/review-photo-relink/revert', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    res.json(await reviewPhotoRelink.revert({ runId: b.runId, confirm: b.confirm === true, by: _by(req) }));
  } catch (err) { _relinkFail(res, err, next); }
});

// ── 명의 카드(migration 166 · 결정 기록 175~181) — adminOrMaster ──
//   (조각 1 의 일괄 카드 만들기 preview/apply 는 전원 카드 완료(3,365/3,365)로 2026-09-30 제거 — 결정 186 70번.
//    새 리뷰어·바뀐 명의는 아래 reconcile 이 10분 cron 으로 맞춘다.)
const identityCards = require('../services/reviewerIdentityCards.service');
// 조각 2-1: 카드 ↔ 리뷰어 정보(sub_accounts) 대조. drift = 쓰기 0(달라진 리뷰어 수만), reconcile = confirm:true 필수.
router.get('/identity-cards/drift', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try { res.json(await identityCards.reconcileCards({ dryRun: true })); } catch (err) {
    if (err && err.code === '42P01') return res.json({ ok: false, code: 'not_ready', error: '명의 카드 표(migration 166)가 아직 적용되지 않았습니다.' });
    next(err);
  }
});
router.post('/identity-cards/reconcile', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    if ((req.body || {}).confirm !== true) return res.status(400).json({ ok: false, code: 'confirm_required', error: 'drift 로 확인한 뒤 confirm:true 로 실행하세요.' });
    res.json(await identityCards.reconcileCards({ dryRun: false, by: (req.admin && req.admin.name) || '' }));
  } catch (err) {
    if (err && err.code === '42P01') return res.json({ ok: false, code: 'not_ready', error: '명의 카드 표(migration 166)가 아직 적용되지 않았습니다.' });
    next(err);
  }
});
// 조각 3-1(결정 178): 과거 구매 기록의 명의 이름표를 칸 순번 → 카드 번호로. preview = 쓰기 0, apply = confirm:true 필수.
router.get('/identity-cards/rebind-preview', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try { res.json(await require('../services/reviewerOrderIdentity.service').rebindLegacySubHashes({ dryRun: true })); }
  catch (err) { next(err); }
});
router.post('/identity-cards/rebind', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    if ((req.body || {}).confirm !== true) return res.status(400).json({ ok: false, code: 'confirm_required', error: 'rebind-preview 로 확인한 뒤 confirm:true 로 실행하세요.' });
    res.json(await require('../services/reviewerOrderIdentity.service').rebindLegacySubHashes({ dryRun: false }));
  } catch (err) { next(err); }
});
// 조각 4(결정 179): 등록리뷰어DB 명의 합치기 — 전부 internalMiddleware(등록리뷰어DB 와 같은 게이트 · 결정 527).
const identityMerge = require('../services/reviewerIdentityMerge.service');
function _imFail(res, err, next) {
  if (err && err.code === '42P01') return res.json({ ok: false, code: 'not_ready', error: '명의 합치기 표(migration 167)가 아직 적용되지 않았습니다.' });
  if (err instanceof identityMerge.IdentityMergeError) return res.status(err.status || 400).json({ ok: false, code: err.code, error: err.message });
  return next(err);
}
router.get('/identity-cards/merge-counts', authMiddleware, internalMiddleware, async (req, res, next) => {
  try { res.json(await identityMerge.counts()); } catch (err) { _imFail(res, err, next); }
});
router.get('/identity-cards/duplicates', authMiddleware, internalMiddleware, async (req, res, next) => {
  try { res.json(await identityMerge.listDuplicateGroups({ limit: req.query.limit, offset: req.query.offset })); } catch (err) { _imFail(res, err, next); }
});
router.get('/identity-cards/shared-phones', authMiddleware, internalMiddleware, async (req, res, next) => {
  try { res.json(await identityMerge.listSharedPhones({ limit: req.query.limit, offset: req.query.offset })); } catch (err) { _imFail(res, err, next); }
});
router.get('/identity-cards/decisions', authMiddleware, internalMiddleware, async (req, res, next) => {
  try { res.json(await identityMerge.listDecisions({ limit: req.query.limit })); } catch (err) { _imFail(res, err, next); }
});
router.post('/identity-cards/merge', authMiddleware, internalMiddleware, async (req, res, next) => {
  const b = req.body || {};
  try { res.json(await identityMerge.mergeGroup({ ownerId: b.ownerId, nameKey: b.nameKey, groupKey: b.groupKey, keepCardId: b.keepCardId, by: _by(req) })); }
  catch (err) { _imFail(res, err, next); }
});
router.post('/identity-cards/keep-separate', authMiddleware, internalMiddleware, async (req, res, next) => {
  const b = req.body || {};
  try { res.json(await identityMerge.keepSeparate({ ownerId: b.ownerId, nameKey: b.nameKey, groupKey: b.groupKey, memo: b.memo, by: _by(req) })); }
  catch (err) { _imFail(res, err, next); }
});
router.post('/identity-cards/shared-phone-ok', authMiddleware, internalMiddleware, async (req, res, next) => {
  const b = req.body || {};
  try { res.json(await identityMerge.confirmSharedPhone({ phone8: b.phone8, groupKey: b.groupKey, memo: b.memo, by: _by(req) })); }
  catch (err) { _imFail(res, err, next); }
});
router.post('/identity-cards/decision-undo', authMiddleware, internalMiddleware, async (req, res, next) => {
  const b = req.body || {};
  try { res.json(await identityMerge.undoDecision({ decisionId: b.decisionId, by: _by(req) })); } catch (err) { _imFail(res, err, next); }
});
/* (시트 데이터 반영 점검 /sheet-sync/* 9개 — 화면 sheet-sync-audit.html 과 함께 2026-09-29 제거 · 결정 186 77번.
   남아 있던 칸 보충 부품 sheetSlotSync.service 는 78번에서 함께 제거.) */

/* 탈 구글시트 전환 화면(W4 · C)은 전환 완료(150개 중 149개)로 2026-09-28 제거(결정 186 2번).
   (review-submit-time-backfill·_cutoverErr 는 결정 186 63번에서 제거.) */

/* (구글시트 주소로 작업 가져오기 /sheet-import/* 4개·sheetImport.service — 화면은 8/23 제거, 서버도 2026-09-30 제거 · 결정 186 79번.
   작업 등록 경로는 인트라넷 리뷰오더 → 작업오더 → 작업보드 하나다.) */

// ── 전체 정밀 계산(진짜 불일치 일괄) + 스냅샷 저장 — 내부 담당자(master/admin/staff) ──
router.post('/parity-all', authMiddleware, internalMiddleware, async (req, res, next) => {
  try { res.json({ ok: true, ...(await svc.parityAll({ store: true, source: 'manual' })) }); }
  catch (err) { next(err); }
});
// ── parity 추이(한 탭 스냅샷 이력) — 내부 담당자(master/admin/staff) ──
router.get('/parity-trend', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, limit } = req.query;
    if (!sheetId || !tabName) return res.status(400).json({ ok: false, error: 'sheetId, tabName 필수' });
    res.json({ ok: true, items: await svc.parityTrend({ sheetId, tabName, limit }) });
  } catch (err) { next(err); }
});

// (진실원천 전환 /source-of-truth* · write-back /writeback/* 는 2026-09-28 제거 — 결정 186 5번.)

// ── 작업오더(발주) 연동 — 수동 링크 + 작업세부 + 명단 골격 준비 — admin/master ──
//   ★ Track A 무접촉: 링크는 Track B 전용 테이블 trackb_work_order_links(051)에만 저장(work_orders는 읽기만).
//     work_orders.linked_tab_* 는 order.routes 승인 흐름이 읽어 분기하므로 절대 안 씀. 명단 골격은 manual 슬롯.
/* ★ 결정 409 — 네이버예약리뷰 오더에는 정규화한 예약 계약(매장·주소·예약 주소·돈 방식·날짜별 인원·리뷰 기한)을 붙인다.
     판정·정규화 = bookingCalendar.bookingSpecFromWorkOrder 단일 출처 — 발행 폼 프리필(_woCampaignPrefill)이 그대로 옮겨
     보여 준다(화면에 계약 해석 사본 0). 예약 아님·읽기 실패 = 키 없음(발행 폼은 「예약 정보를 못 읽었다」고 말한다).
     ★ 붙이는 곳 = 작업오더 목록(/work-orders/list) — 발행 폼 프리필의 원본 행이 오는 곳.
     ★ 결정 414 — 작업 카드 [공고 발행]의 /work-orders 는 요약 행이라, 거기에 `work_kind` 만 싣고(아래) 화면이 예약 오더면 이 목록의 원본 행으로
       프리필한다(같은 프리필 함수 · 같은 계약). 변환 = bookingCalendar.bookingSpecForScreen 단일 출처(공고 수정 창도 같은 함수). */
function _bookingSpecOf(row) {
  return require('../utils/bookingCalendar').bookingSpecForScreen(row);
}
const _withBookingSpec = (row) => {
  const b = _bookingSpecOf(row);
  // ★ 결정 434 — 영수증리뷰 오더에는 발행 폼 보기 전용 매장 정보(receipt_spec · 영수증 파일 번호 없음 — 장수만)를 같은 자리에서 붙인다.
  const r = require('../utils/receiptPool').receiptSpecForScreen(row);
  return { ...(b ? { booking_spec: b } : {}), ...(r ? { receipt_spec: r } : {}) };
};

router.get('/work-orders', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const managerRole = ['admin', 'master'].includes(String(req.admin?.role || '')) && await canEdit(req.admin)
      && String(process.env.BIDIR_HARD_OFF || '').trim() !== '1';
    const items = await svc.listWorkOrders({ sheetId: req.query.sheetId, tabName: req.query.tabName, limit: req.query.limit });
    res.json({ ok: true, items: items.map(row => ({ ...row, manager_edit_capable: managerRole && row.manager_edit_capable === true })) });
  }
  catch (err) { next(err); }
});
router.post('/work-order/link', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { workOrderId, sheetId, tabName, tabGid } = req.body || {};
    if (!workOrderId || !sheetId || !tabName) return res.status(400).json({ ok: false, error: 'workOrderId, sheetId, tabName 필수' });
    const out = await svc.linkWorkOrder({ workOrderId, sheetId, tabName, tabGid: tabGid || null, by: _by(req) });
    res.status(out.ok ? 200 : 404).json(out);
  } catch (err) { next(err); }
});
// (POST /work-order/unlink · /work-order/prepare-roster 는 2026-09-28 제거 — 결정 186 11번.
//  화면 버튼은 2026-08-23 결함(해제가 폴백에 가려 무효 · 명단 준비가 900000 대역 빈 줄 생성)으로 제거됐다.
//  진짜 해제 = 홈 [작업 삭제], 줄 생성 = 접수의 createWorktableSlots.)

// ── 소유 지정 UI 좌측: 업체 목록 + 소유수 — admin/master ──
// 내부인(master/admin/staff) 미들웨어 — 소유지정 초기매핑을 AE(staff)에게 개방하되 advertiser(외부)는 차단.
//   staff 쓰기(생성·소유 지정/해제)는 아래 라우트별 inad_pm 게이트로 "자기 담당 업체"에 한정.
function internalMiddleware(req, res, next) {
  const r = _role(req);
  if (r === 'master' || r === 'admin' || r === 'staff') return next();
  return res.status(403).json({ ok: false, error: '권한 없음' });
}

// 작업보드 구매제출 알림 — 인트라넷 SSO도 접근 가능한 Track B 경로에 두고 내부 직원만 허용한다.
// EventSource는 Authorization 헤더를 넣을 수 없어 authMiddleware의 ?token fallback을 그대로 쓴다.
// 광고주·리뷰어는 구매자 이름/수취인 정보가 섞인 전역 이벤트를 구독할 수 없다.
router.get('/events', authMiddleware, internalMiddleware, (req, res) => {
  const exp = Number(req.admin && req.admin.exp);
  // userRole = 로그인 등급(master/admin/staff) — 관리자 전용 이벤트(새 작업오더 도착, 결정 268)를 고르는 데만 쓴다.
  addSseClient(req, res, { role: 'workdesk', userRole: _role(req), expiresAt: Number.isFinite(exp) ? exp * 1000 : Date.now() });
});

router.get('/advertisers', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const items = await svc.listAdvertisersWithOwnership();
    // ?overview=1 — 업체관리 첫 화면(업체 미선택) 개요 표 재료를 같은 응답에 얹는다(신규 엔드포인트 0).
    //   ★ 로컬 DB만 집계(인트라넷 무접촉) · 실패 소스는 *Unavailable 플래그로 고지(0 으로 꾸미지 않는다).
    if (req.query.overview === '1') {
      const ov = await svc.advertiserOverview();
      if (ov && ov.ok) {
        for (const it of items) {
          const a = ov.byAdvertiser[it.id];
          if (a) {
            it.works = a.works; it.noMatch = a.noMatch; it.finishCand = a.finishCand;
            it.latestRequestAt = a.latestRequestAt || null;
          } else {
            it.works = 0; it.noMatch = 0; it.finishCand = 0; it.latestRequestAt = null;
          }   // 소유 탭이 0건인 업체(집계 대상 없음)
          // ★ 접속링크 상태(공개/폐기·마지막 접속)는 **내부인 전원**(AE 포함, 2026-08-19 사용자 확정) —
          //   링크 CRUD 라우트(/advertiser-link)가 이미 internalMiddleware 라, 목록만 admin 으로 좁히면
          //   서버는 허용하는데 화면만 '—' 인 비대칭이 된다(막다른 길). 게이트는 라우트 = 화면 1:1.
          //   ★ 토큰은 여기서 싣지 않는다(hasToken 만) — 복사는 누를 때 ensure 로 받아온다(데이터 최소화).
          //   null = 링크 미생성(여기서 만들지 않는다).
          it.link = ov.link[it.id] || null;
        }
      }
      return res.json({ ok: true, items, overview: ov ? {
        ok: !!ov.ok, statsUnavailable: !!ov.statsUnavailable, finishedUnavailable: !!ov.finishedUnavailable,
        contractsUnavailable: !!ov.contractsUnavailable, linksUnavailable: !!ov.linksUnavailable,
      } : { ok: false } });
    }
    res.json({ ok: true, items });
  } catch (err) { next(err); }
});

// ── Track B 업체(거래처) 생성 — 내부인. staff는 inad_pm=자기 로그인명 강제(서버 강제, 타 AE 명의 차단). ──
router.post('/advertisers', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { name, inad_pm } = req.body || {};
    const out = await svc.createAdvertiserScoped({ name, inadPm: inad_pm, role: _role(req), byName: (req.admin && req.admin.name) || '' });
    res.status(out.ok ? 200 : (out.code || 400)).json(out);
  } catch (err) { next(err); }
});

// ══════════════════════════════════════════════════════════════════════════
// 공유 링크(작업보드·업체) — 메신저로 "그 작업보드 주소"를 바로 전달 (migration 131)
//   ★★ 링크는 권한이 아니다(완화 금지): code 는 어디로 갈지만 말하고, 여는 사람은 평소와 똑같이
//      로그인 + 스코프 검증을 통과해야 한다. 그래서 카톡방에 굴러다녀도 담당 밖에는 열리지 않는다.
//   ★ 발급·되찾기 모두 internalMiddleware(광고주·리뷰어 도달 불가). 광고주에게는 058 전용 링크가 따로 있다.
// ══════════════════════════════════════════════════════════════════════════
router.post('/share-link', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { kind, sheetId, tabName, tabGid, advertiserId } = req.body || {};
    let out;
    if (kind === 'advertiser') out = await shareLinks.ensureAdvertiserShareLink({ advertiserId, by: _by(req) });
    else out = await shareLinks.ensureTabShareLink({ sheetId, tabName, tabGid, by: _by(req) });
    res.json({ ok: true, ...out });
  } catch (err) {
    if (shareLinks.notReady(err)) return res.status(200).json({ ok: false, code: 'not_ready', error: '공유 링크 기능이 아직 준비되지 않았습니다(마이그레이션 131 미적용).' });
    if (err && err.status === 400) return res.status(400).json({ ok: false, error: err.message });
    next(err);
  }
});

// ── 구매양식 링크(리뷰어용 단축링크) — 옛 관리자 대시보드 [🔗] 를 작업보드로 옮긴 것 (결정 268 · 사용자 확정 2026-10-21) ──
//   위 share-link(직원끼리 주고받는 작업보드 주소)와 **다르다**: 이 링크는 리뷰어가 로그인 뒤 구매양식을 내는 search.html 로 간다.
//   ★ 재료(gid·표시이름)는 서버가 tab_configs 에서 읽는다 — 화면이 보낸 값을 믿지 않는다. 코드 규칙은 shortLink.service 한 곳.
//   ★ 게이트는 작업보드 본문과 같은 _ensureEditScope(내부 직원=허용 · 광고주=차단) — 여기만 좁히면 막다른 길이 된다.
router.post('/form-link', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName } = req.body || {};
    const g = await _ensureEditScope(req, sheetId, tabName);
    if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    // 🏁 마감 판정 = 홈 작업 목록·보관함과 같은 단일 출처(이름 → gid 폴백). 조회 실패면 막지 않는다(화면 버튼이 이미 숨김).
    const isFinished = async (r) => {
      const fin = await svc.finishedTabsMap();
      return !!(fin.ok && svc.isTabFinishedIn(fin.map, r.sheet_id, r.tab_name, r.tab_gid));
    };
    const out = await shortLinkSvc.ensureTabFormLink({ sheetId, tabName, isFinished });
    if (!out.ok) return res.status(out.code || 400).json({ ok: false, error: out.error });
    res.json({ ok: true, code: out.code, reused: out.reused });
  } catch (err) { next(err); }
});

// 코드 → 대상 되찾기. ★ 작업 링크는 여기서 canAccessTab 을 통과해야 한다(담당 밖에는 탭 이름조차 안 준다).
router.get('/share-link/:code', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const row = await shareLinks.resolveShareLink(req.params.code);
    if (!row) return res.status(404).json({ ok: false, error: '링크를 찾을 수 없습니다. 주소가 잘렸거나 폐기된 링크일 수 있습니다.' });
    if (row.kind === 'tab') {
      // ★★ 게이트는 **작업보드 본문(`/workdesk`)과 같은 규칙**이어야 한다(사용자 확정 2026-08-19).
      //   내부 직원(master/admin/staff)은 이미 모든 작업보드를 열고 표까지 편집한다(`allowAllStaff`).
      //   여기서만 담당 스코프를 걸면 **작업 목록에는 보이는데 링크로는 안 열리는 막다른 길**이 된다.
      //   판정 사본을 만들지 않고 이 파일의 단일 출처 `_ensureEditScope`(내부=허용 · 광고주=차단)를 쓴다 —
      //   나중에 내부 범위를 좁히면 작업보드와 이 링크가 **함께** 좁아진다.
      const g = await _ensureEditScope(req, row.sheetId, row.tabName);
      if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
      shareLinks.touchShareLink(row.code);
      return res.json({ ok: true, kind: 'tab', sheetId: row.sheetId, tabName: row.tabName, tabGid: row.tabGid || '' });
    }
    if (!row.advertiserId) return res.status(404).json({ ok: false, error: '연결된 업체가 없습니다(삭제되었을 수 있습니다).' });
    shareLinks.touchShareLink(row.code);
    return res.json({ ok: true, kind: 'advertiser', advertiserId: row.advertiserId, advertiserName: row.advertiserName || '' });
  } catch (err) {
    if (shareLinks.notReady(err)) return res.status(200).json({ ok: false, code: 'not_ready', error: '공유 링크 기능이 아직 준비되지 않았습니다(마이그레이션 131 미적용).' });
    next(err);
  }
});

// ── 광고주 접속 링크(매직 링크) 관리 — 내부 담당자(master/admin/staff). 업체당 1토큰 발급/회전/폐기. ──
router.post('/advertiser-link', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { action, advertiserId } = req.body || {};
    if (action === 'get') return res.json({ ok: true, link: await svc.getAdvertiserLink(advertiserId) });
    if (action === 'ensure') return res.json({ ok: true, link: await svc.ensureAdvertiserLink({ advertiserId, by: _by(req) }) });
    /* ★ 결정 218: 작업보드 [🏢 광고주링크] — 소유 업체를 **서버가 지금** 작업 좌표로 정한다(advertiserForTab 단일 출처).
       화면에 캐시된 advertiserId 를 믿으면 업체 이관 뒤 옛 업체 링크(그 업체의 다른 작업·연락처 노출)를 복사한다(Codex 리뷰). */
    if (action === 'for-tab') {
      const { sheetId, tabName } = req.body || {};
      if (!sheetId || !tabName) return res.status(400).json({ ok: false, error: 'sheetId, tabName 필수' });
      const owner = await svc.advertiserForTab({ sheetId: String(sheetId), tabName: String(tabName) });
      if (!owner) return res.json({ ok: true, advertiser: null, link: null });
      const link = await svc.ensureAdvertiserLink({ advertiserId: owner.id, by: _by(req) });
      /* ★ 결정 419: 카톡에서 안 끊기는 단축 주소 코드도 함께 준다(살아 있는 링크일 때만).
         실패·표 없음(229 미적용)이면 shortCode 를 빼고 — 화면은 종전 긴 주소로 복사한다(fail-soft). */
      let shortCode;
      if (link && link.token && link.active !== false) {
        try { shortCode = (await advWorkLinks.ensureWorkLink({ token: link.token, sheetId, tabName, by: _by(req) })).code; }
        catch (e) { logger.warn(`[advertiser-work-link] 단축 주소 생략(긴 주소로 복사): ${e && e.message}`); }
      }
      return res.json({ ok: true, advertiser: owner, link, ...(shortCode ? { shortCode } : {}) });
    }
    if (action === 'generate') { const o = await svc.generateAdvertiserLink({ advertiserId, by: _by(req) }); return res.status(o.ok ? 200 : (o.code || 400)).json(o); }
    if (action === 'revoke') { const o = await svc.setAdvertiserLinkActive({ advertiserId, active: false, by: _by(req) }); return res.status(o.ok ? 200 : (o.code || 400)).json(o); }
    if (action === 'enable') { const o = await svc.setAdvertiserLinkActive({ advertiserId, active: true, by: _by(req) }); return res.status(o.ok ? 200 : (o.code || 400)).json(o); }
    // 이전 관리 화면 호환용: 요청값과 무관하게 전용 링크는 무로그인으로 유지한다.
    if (action === 'login-required') {
      const o = await svc.setAdvertiserLinkLoginRequired({ advertiserId, required: (req.body || {}).required, by: _by(req) });
      return res.status(o.ok ? 200 : (o.code || 400)).json(o);
    }
    return res.status(400).json({ ok: false, error: '알 수 없는 action: ' + action });
  } catch (err) { next(err); }
});

// ── 광고주 접속 링크 교환(공개·무인증) — 유효 토큰 → advertiser JWT(로그인 없이 진입). 레이트리밋. ──
router.post('/advertiser-link-login', advertiserLinkLimiter, async (req, res, next) => {
  try { res.json(await authSvc.loginByLinkToken((req.body || {}).token)); }
  catch (err) { next(err); }
});

// ── 업체 작업 단축 주소 되찾기(공개·무인증 · 결정 419) — `#k=<code>` → 원래의 접속 열쇠 + 작업 좌표.
//   ★★ 여기서 입장을 판정하지 않는다(사본 금지) — 화면이 돌려받은 열쇠로 위 교환을 그대로 탄다.
//      폐기·회전·업체 종료·합치기 별칭은 전부 그 교환(loginByLinkToken) 한 곳이 정한다.
//   ★ 교환과 같은 레이트리밋(IP당 분당 30회) — 코드 추측을 막는다.
router.post('/advertiser-work-link/resolve', advertiserLinkLimiter, async (req, res, next) => {
  try {
    const row = await advWorkLinks.resolveWorkLink((req.body || {}).code);
    if (!row) return res.status(404).json({ ok: false, code: 'not_found', error: '링크를 찾을 수 없습니다.' });
    res.json({ ok: true, token: row.token, work: { s: row.sheetId, t: row.tabName } });
  } catch (err) {
    if (advWorkLinks.notReady(err)) return res.status(404).json({ ok: false, code: 'not_found', error: '링크를 찾을 수 없습니다.' });
    next(err);
  }
});

// ── 광고주(거래처) 로그인 계정 관리 — master/admin. (옛 /api/admin/advertiser-users 는 2026-10-04 제거 — 결정 186 95번) 로직을
//   Track B 표면(/api/trackb/*)으로도 노출: 인트라넷 SSO 관리자 토큰(via:intranet)은 /api/admin/* 격리라
//   소유지정 UI에서 계정을 발급하려면 이 경로가 필요하다. 실제 CRUD는 auth.service 재사용(로직 단일). ──
router.post('/advertiser-account', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { action, name, pw, newPw, active, advertiserId } = req.body || {};
    if (action === 'add') return res.json(await authSvc.addAdvertiserUser(name, pw, advertiserId));
    if (action === 'edit') return res.json(await authSvc.editAdvertiserUser(name, newPw || pw, active));
    if (action === 'delete') return res.json(await authSvc.deleteAdvertiserUser(name));
    if (action === 'list') return res.json({ success: true, users: await authSvc.listAdvertiserUsers() });
    return res.status(400).json({ error: '알 수 없는 action: ' + action });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// ══ 업체 ↔ 인트라넷 광고주 연결 점검 · 업체 합치기 (2026-09-28 올곧은무역·어니스트캄) ══
//   ★ 전부 adminOrMaster — 업체 원장을 고치고(합치기는 옛 업체를 지운다) 접속 링크의 행선지를 바꾼다.
//   점검은 미리보기(쓰기 0), 고치기·합치기는 confirm:true 일 때만.
router.get('/advertisers/intranet-sync', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const out = await require('../services/advertiserIntranetSync.service').previewIntranetSync();
    res.status(out.ok ? 200 : (out.code || 400)).json(out);
  } catch (err) { next(err); }
});
router.post('/advertisers/intranet-sync', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    if (b.confirm !== true) return res.status(400).json({ ok: false, error: 'confirm:true 가 필요합니다(먼저 미리보기로 확인하세요).' });
    const out = await require('../services/advertiserIntranetSync.service')
      .applyIntranetSync({ kinds: b.kinds, ids: b.ids, expect: b.expect, by: _by(req) });
    res.status(out.ok ? 200 : (out.code || 400)).json(out);
  } catch (err) { next(err); }
});
// "다른 회사입니다" — 그 연결 제안을 다시 묻지 않는다(관리자 전용).
router.post('/advertisers/intranet-sync/dismiss', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    const out = await require('../services/advertiserIntranetSync.service')
      .dismissSuggest({ advertiserId: b.advertiserId, intranetId: b.intranetId, by: _by(req) });
    res.status(out.ok ? 200 : (out.code || 400)).json(out);
  } catch (err) { next(err); }
});
router.post('/advertisers/merge', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    const out = await require('../services/advertiserMerge.service')
      .mergeAdvertisers({ sourceId: b.sourceId, targetId: b.targetId, confirm: b.confirm === true, by: _by(req) });
    res.status(out.ok ? 200 : (out.code || 400)).json(out);
  } catch (err) { next(err); }
});

// ── 업체(거래처) 삭제(soft) — 내부 담당자(master/admin/staff). 포털 공유 원장이라 status='ended'로 숨김(가역)+소유 매핑 해제. ──
router.delete('/advertisers/:id', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const out = await svc.deleteAdvertiser({ advertiserId: req.params.id, by: _by(req) });
    res.status(out.ok ? 200 : (out.code || 400)).json(out);
  } catch (err) { next(err); }
});

// ── 인트라넷 광고주DB 자동완성 프록시(거래처명) — 내부인. 이름·담당자·대표자명·사업자등록번호 반환
//   (대표자·사업자번호는 사업자등록 공개정보 — 급여·근태 등 인트라넷 민감필드는 미노출). ──
router.get('/intranet/advertisers', authMiddleware, internalMiddleware, async (req, res, next) => {
  try { res.json(await svc.intranetAdvertisers({ q: req.query.q, limit: req.query.limit })); }
  catch (err) { next(err); }
});

// ── 인트라넷 사용자(AE) 자동완성 프록시 — 담당AE 매칭 전용. 이름·아이디·부서만(민감필드 미노출).
//   dept=AE 등 부서 필터 지원(담당AE 후보를 AE 부서로 제한). ──
router.get('/intranet/users', authMiddleware, internalMiddleware, async (req, res, next) => {
  try { res.json(await svc.intranetStaffUsers({ q: req.query.q, limit: req.query.limit, dept: req.query.dept })); }
  catch (err) { next(err); }
});

// ── 담당 AE(inad_pm) 매칭/변경 — 내부 담당자(master/admin/staff)(업체 생성 시 staff 는 여전히 자기지정 강제). ──
router.post('/advertisers/inad-pm', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { advertiserId, inadPm } = req.body || {};
    const out = await svc.setAdvertiserInadPm({ advertiserId, inadPm, by: _by(req) });
    res.status(out.ok ? 200 : (out.code || 400)).json(out);
  } catch (err) { next(err); }
});

// ── 업체 소유 시트의 전체 탭 나열(최신 관측순) — 내부인 ──
router.get('/ownership/tabs', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    if (!req.query.advertiserId) return res.status(400).json({ ok: false, error: 'advertiserId 필수' });
    // ★ 마감/통계 조회 실패는 **플래그로 고지**한다 — 조용히 빈 판정을 내려보내면 화면이 그것을
    //   "마감자료 검수 대기 0건"으로 읽어 실제 대기 건이 통째로 사라진다(088 무신호 규율).
    const own = await svc.ownedTabsForAdvertiser({ advertiserId: req.query.advertiserId, annotate: true });
    /* ★★ 저장폴더 링크는 **담당(inad_pm) 무관 내부인 전원**(사용자 확정 2026-08-24).
       종전에는 staff 가 담당 업체가 아니면 이 목록에서 폴더 URL·현영 판정을 비워 보냈는데,
       **폴더를 실제로 여는 통로(`GET /tab-folders`)는 이미 내부인 전원에게 열려 있어**
       ("staff는 작업보드 전체 운영 권한이므로 담당 여부와 무관하게 폴더를 연다") 버튼만 흐린
       반쪽 규칙이었다. 업체 지정·해제를 담당 무관으로 연 것과 같은 자리다.
       ★ 되돌리려면 `/tab-folders` 의 스코프와 **함께** 좁힌다(한쪽만 좁히면 이 상태로 되돌아온다).
       ★ 광고주·리뷰어는 이 라우트에 도달하지 못한다(internalMiddleware). */
    res.json({ ok: true, items: own.rows, statsUnavailable: own.statsUnavailable,
      finishedUnavailable: own.finishedUnavailable });
  } catch (err) { next(err); }
});

// ── 연결탭 정산 요약(견적서일·계산서일·입금액/총비용·입금일) — 내부인(광고주 미도달, 금액 포함). ──
//   링크된 탭만 인트라넷 프록시. 소유지정 패널이 탭 목록 렌더 후 비동기로 채움.
router.get('/ownership/settlement', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    if (!req.query.advertiserId) return res.status(400).json({ ok: false, error: 'advertiserId 필수' });
    res.json({ ok: true, items: await svc.settlementSummaryForAdvertiser({ advertiserId: req.query.advertiserId }) });
  } catch (err) { next(err); }
});

// ── 홈 작업목록 「업체 정산」 칸 — 계약이 매칭된 작업 전부의 정산(작업보드 정산 칸과 같은 모양) · 내부 직원 전용. ──
//   scope=run(진행 중) | fin(마감 보관함) · fresh=1 = 계약 매칭 직후 60초 저장분을 건너뛴다. 읽기 전용.
router.get('/home/settlement', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const items = await svc.homeSettlementSummary({ role: _role(req), staffName: req.admin && req.admin.name, scope: req.query.scope === 'fin' ? 'fin' : 'run', force: req.query.fresh === '1',
      // 홈 목록(/tabs?stats=1)과 같은 범위 — 참여자 탭까지 넣는 결정은 /tabs 처럼 경로가 한다(서비스 기본값은 끈 상태).
      includeParticipantTabs: true });
    res.json({ ok: true, items });
  } catch (err) { next(err); }
});

// ── 업체관리 › 입금기한 창(결정 570) — 내부인 전용. 방식·입금일 설정 변경은 서비스가 master/admin 으로 좁힌다. ──
router.get('/advertiser-due', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const advertiserId = typeof req.query.advertiserId === 'string' ? req.query.advertiserId : '';
    const out = await settlementDue.getAdvertiserDue({ advertiserId, role: _role(req) });
    res.status(out.ok ? 200 : (out.code || 400)).json(out);
  } catch (err) { next(err); }
});
router.post('/advertiser-due', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { advertiserId, mode, payFirst, paySecond, changes } = req.body || {};
    const out = await settlementDue.saveAdvertiserDue({ advertiserId, mode, payFirst, paySecond, changes, role: _role(req), by: _by(req) });
    res.status(out.ok ? 200 : (out.code || 400)).json(out);
  } catch (err) { next(err); }
});

// ── 업체용 뷰어 "내 작업 목록"(화면 A) — 광고주 본인 소유 탭 요약 배치. ──
//   ★ advertiserId 는 쿼리가 아니라 토큰(req.admin.advertiser_id)에서만 — 남의 업체 요약 도달 불가(IDOR 차단).
//   ★ 광고주 렌즈는 서비스(advertiserWorkSummary)가 강제 — 내부 필드(비고·담당·salesId)는 응답에 아예 없음.
//   내부인은 기존 /ownership/settlement(소유지정 뷰)를 쓰므로 이 경로는 advertiser 전용으로 좁힌다.
router.get('/my-work-summary', authMiddleware, async (req, res, next) => {
  try {
    if (_role(req) !== 'advertiser') return res.status(403).json({ ok: false, error: '광고주 전용 경로입니다.' });
    const advertiserId = (req.admin && req.admin.advertiser_id) || null;
    if (!advertiserId) return res.status(403).json({ ok: false, error: '업체 연결이 없는 계정입니다.' });
    // 094: 브랜드 링크 세션(brand_id 클레임)은 배정 탭만 + 브랜드 토글 렌즈. brandId 는 토큰에서만(IDOR 차단).
    res.json({ ok: true, ...(await svc.advertiserWorkSummary({ advertiserId, brandId: (req.admin && req.admin.brand_id) || null })) });
  } catch (err) { next(err); }
});

// ── 브랜드 분류·공유(094) — 광고주(대행사) 셀프서비스. 관리자 개입 0(사용자 확정). ──
//   게이트: role=advertiser + advertiser_id + **브랜드 세션 아님**(브랜드 링크는 열람 전용 — CRUD 도달 불가).
function _advSelf(req) {
  const a = req.admin || {};
  if (a.role !== 'advertiser' || !a.advertiser_id || a.brand_id) return null;
  return a.advertiser_id;
}
router.get('/brands', authMiddleware, async (req, res, next) => {
  try {
    const advertiserId = _advSelf(req);
    if (!advertiserId) return res.status(403).json({ ok: false, error: '업체(대행사) 전용 경로입니다.' });
    const o = await svc.brandsForAdvertiser({ advertiserId });
    res.status(o.ok ? 200 : (o.code || 400)).json(o);
  } catch (err) { next(err); }
});
/* 136: 작업(탭)별 브랜드 담당자 — 대행사가 브랜드사에게 보여줄 자기 쪽 담당자(최대 2명, 자유입력).
   ★ 게이트는 브랜드 CRUD 와 같은 `_advSelf` — **브랜드 링크 세션은 도달 불가**(열람 전용).
   ★ 대상 탭 소유 검증은 서비스가 한다(남의 작업에 담당자를 심을 수 없다). */
router.post('/brands/tab-manager', authMiddleware, async (req, res, next) => {
  try {
    const advertiserId = _advSelf(req);
    if (!advertiserId) return res.status(403).json({ ok: false, error: '업체(대행사) 전용 경로입니다.' });
    const { sheetId, tabName, names } = req.body || {};
    const o = await svc.setTabBrandManagers({
      advertiserId, sheetId, tabName, names,
      actor: (req.admin && req.admin.name) || null,
    });
    res.status(o.ok ? 200 : (o.code || 400)).json(o);
  } catch (err) { next(err); }
});
router.post('/brands/create', authMiddleware, async (req, res, next) => {
  try {
    const advertiserId = _advSelf(req);
    if (!advertiserId) return res.status(403).json({ ok: false, error: '업체(대행사) 전용 경로입니다.' });
    const { name, color } = req.body || {};
    const o = await svc.createBrand({ advertiserId, name, color });
    res.status(o.ok ? 200 : (o.code || 400)).json(o);
  } catch (err) { next(err); }
});
router.post('/brands/update', authMiddleware, async (req, res, next) => {
  try {
    const advertiserId = _advSelf(req);
    if (!advertiserId) return res.status(403).json({ ok: false, error: '업체(대행사) 전용 경로입니다.' });
    const { brandId, action, name, color, on } = req.body || {};
    const o = await svc.updateBrand({ advertiserId, brandId, action, name, color, on });
    res.status(o.ok ? 200 : (o.code || 400)).json(o);
  } catch (err) { next(err); }
});
router.post('/brands/assign', authMiddleware, async (req, res, next) => {
  try {
    const advertiserId = _advSelf(req);
    if (!advertiserId) return res.status(403).json({ ok: false, error: '업체(대행사) 전용 경로입니다.' });
    const { brandId, tabs } = req.body || {};
    const o = await svc.assignBrandTabs({ advertiserId, brandId, tabs });
    res.status(o.ok ? 200 : (o.code || 400)).json(o);
  } catch (err) { next(err); }
});

// (POST /tab-memo — 연결탭 비고 저장은 2026-09-28 제거, 결정 186 58번. 호출 화면 0)

// ── 업체 소유 매핑(1:N) — 읽기=내부인 · 쓰기=admin/master 전체, staff는 자기 담당(inad_pm) 업체만 ──
router.get('/ownership', authMiddleware, internalMiddleware, async (req, res, next) => {
  try { res.json({ ok: true, items: await svc.listOwnership({ advertiserId: req.query.advertiserId, sheetId: req.query.sheetId }) }); }
  catch (err) { next(err); }
});
/* ★★ 업체 지정·해제는 **담당(inad_pm) 무관 내부 담당자 전원**(사용자 확정 2026-08-24).
   종전에는 staff 를 자기 담당 업체로 묶었는데, **이관(`/ownership/transfer`)은 이미 담당 무관**이라
   "옮기는 건 되는데 처음 지정하는 건 막히는" 비대칭이었다. 게다가 화면(업체 지정 팝업)은 전 업체를
   보여줘서 고르고 나서야 403 이 나는 막다른 길이었다.
   (담당 게이트를 쓰던 레거시 시트 전체 소유 펼치기 expand 와 _ownershipExpandAllowed 는 2026-09-28 제거 — 결정 186 29번(옛 시트 전체 소유 0건 확인).) */
router.post('/ownership', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { advertiserId, sheetId, tabGid } = req.body || {};
    if (!advertiserId || !sheetId) return res.status(400).json({ ok: false, error: 'advertiserId, sheetId 필수' });
    // ★ 담당(inad_pm) 게이트 없음 — 내부 담당자면 어느 업체에도 지정한다(사용자 확정 2026-08-24).
    //   되돌리기는 같은 화면의 [×] 해제·[이관]이라 막다른 길이 아니고, 광고주는 internalMiddleware 가 막는다.
    res.json({ ok: true, ...(await svc.setOwnership({ advertiserId, sheetId, tabGid: tabGid || null, by: _by(req) })) });
  } catch (err) { next(err); }
});
router.delete('/ownership', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { advertiserId, sheetId, tabGid } = req.body || {};
    if (!advertiserId || !sheetId) return res.status(400).json({ ok: false, error: 'advertiserId, sheetId 필수' });
    // ★ 해제도 지정과 같은 범위 — 지정만 열고 해제를 막으면 잘못 지정한 것을 되돌릴 수 없다.
    res.json({ ok: true, ...(await svc.removeOwnership({ advertiserId, sheetId, tabGid: tabGid || null })) });
  } catch (err) { next(err); }
});
// (POST /ownership/expand — 시트 전체 소유 펼치기는 2026-09-28 제거 — 결정 186 29번(옛 시트 전체 소유 0건 확인).)

// ── 작업(소유) 이관 — 시트 전체/특정 탭의 소유를 다른 거래처로. ★ 내부 담당자(master/admin/staff):
//    사용자 확정(2026-08)으로 AE 도 업체 간 재배치를 한다(광고주는 차단). 대상 검증은 서비스가
//    fail-closed 로 한다(업체 미존재 404 · 종료 거래처 거부 · 필수값 없으면 쓰기 0 + ROLLBACK). ──
router.post('/ownership/transfer', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabGid, toAdvertiserId } = req.body || {};
    const o = await svc.transferOwnership({ sheetId, tabGid: tabGid || null, toAdvertiserId, by: _by(req) });
    res.status(o.ok ? 200 : (o.code || 400)).json(o);
  } catch (err) { next(err); }
});

// ── 리뷰웹시스템[3버전] 데이터(읽기): 세부+명단+상태. 역할 렌즈(광고주는 소유 스코프+PII 마스킹) ──
/* 홈 작업목록에서 제출·입금 숫자를 눌렀을 때 뜨는 **아직 안 낸 사람** 목록.
   ★ **내부인 전용**(`internalMiddleware`) — 홈 작업목록 자체가 내부 화면이다(광고주는 전용 대시보드).
     그 위에 작업보드·스레드와 **같은 스코프 게이트**를 한 번 더 태운다(정책이 좁아지면 자동 반영).
   ★ 판정·명단은 서비스(`pendingParticipants` → `_closeoutRoster`)가 단독으로 갖는다 — 라우트는 배선만. */
router.get('/workdesk/pending', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const sheetId = String(req.query.sheetId || ''), tabName = String(req.query.tabName || '');
    if (!sheetId || !tabName) return res.status(400).json({ ok: false, error: 'sheetId, tabName 필수' });
    const scope = await _ensureThreadScope(req, sheetId, tabName);
    if (!scope.ok) return res.status(scope.code || 403).json({ ok: false, error: scope.error });
    const out = await svc.pendingParticipants({ sheetId, tabName, kind: String(req.query.kind || 'submit') });
    res.json(out);
  } catch (e) { next(e); }
});
/* 리뷰 점검(결정 297 마감 확인창 · 결정 298 [🔍 리뷰 점검]) — 읽기 전용.
   ★ 게이트 = `_ensureThreadScope`(내부인 전원 · 업체는 소유 탭 · 브랜드 링크는 배정 탭만 — 제출 이미지 `/workdesk/review-images` 와 같다).
   ★ 이름은 직원·업체 모두 그대로 보인다(사용자 확정 2026-10-27 "직원용 업체용 둘다 동일"). 연락처·파일ID 는 응답에 아예 없다.
   ★ 판정은 서비스(`finishInspectForTab`) 단독 — 라우트는 배선·렌즈만. */
router.get('/workdesk/finish-inspect', authMiddleware, async (req, res, next) => {
  try {
    const sheetId = String(req.query.sheetId || ''), tabName = String(req.query.tabName || '');
    if (!sheetId || !tabName) return res.status(400).json({ ok: false, error: 'sheetId, tabName 필수' });
    const scope = await _ensureThreadScope(req, sheetId, tabName);
    if (!scope.ok) return res.status(scope.code || 403).json({ ok: false, error: scope.error });
    res.set('Cache-Control', 'private, no-store');
    const role = _role(req);
    const out = await svc.finishInspectForTab({ sheetId, tabName });
    /* 처리 창구(리뷰검수)로 보낼 수 있나 — 리뷰검수 목록의 게이트(`_riScopeQuery`)와 같은 판정.
       담당 밖 AE 에게 링크를 주면 눌렀을 때 403 막다른 길이다(Codex P1). 업체는 항상 false. */
    out.canOpenInspect = role === 'master' || role === 'admin'
      || (role === 'staff' && await svc.canAccessTab({ role: 'staff', staffName: req.admin && req.admin.name, sheetId, tabName }).catch(() => false));
    res.json(out);
  } catch (e) { next(e); }
});

router.get('/workdesk', authMiddleware, async (req, res, next) => {
  try {
    // 역할 렌즈: 내부 직원 전체 작업표 · advertiser(소유 탭+마스킹). reviewer 차단.
    const role = _role(req);
    if (!['master', 'admin', 'staff', 'advertiser'].includes(role)) return res.status(403).json({ ok: false, error: '작업보드 열람 권한이 없습니다.' });
    const { sheetId, tabName, tabGid } = req.query;
    const archived = req.query.archived === '1';
    if (!sheetId || !tabName) return res.status(400).json({ ok: false, error: 'sheetId, tabName 필수' });
    if (archived && role === 'advertiser') return res.status(403).json({ ok: false, error: '마감 작업 열람 권한이 없습니다.' });
    const advertiserId = (req.admin && req.admin.advertiser_id) || null;
    // `/tabs`와 동일하게, 작업보드 표는 모든 비리뷰어 역할이 열람할 수 있다. PII 마스킹과
    // 쓰기 권한은 역할별 service 렌즈/각 write route에서 계속 분리한다.
    // ★ brandId 는 **토큰에서만**(IDOR 차단) — 작업 조건 카드의 담당 행이 세션 종류로 갈린다(136).
    const managerEditAllowed = ['master', 'admin'].includes(role) && await canEdit(req.admin);
    const out = await svc.workdeskTab({ sheetId, tabName, tabGid: tabGid || null, role, advertiserId, brandId: (req.admin && req.admin.brand_id) || null, staffName: (req.admin && req.admin.name) || null, allowAllStaff: role === 'staff', allowAllWorkdesk: true, archived, managerEditAllowed });
    if (out.denied) return res.status(403).json({ ok: false, error: '스코프 밖 작업(담당/소유 아님)' });
    // 인증된 작업표는 주문·셀 편집 직후에도 URL이 같으므로 어떤 캐시도 이전 합성 결과를 재사용하지 않는다.
    res.set('Cache-Control', 'private, no-store');
    res.json({ ok: true, ...out });
  } catch (err) { next(err); }
});

// Workboard label only: keep tab_name as the relational identity key.
router.post('/workdesk/title', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, displayName } = req.body || {};
    if (!sheetId || !tabName) return res.status(400).json({ ok: false, error: 'sheetId, tabName 필수' });
    const title = String(displayName == null ? '' : displayName).trim();
    if (!title || title.length > 120) return res.status(400).json({ ok: false, error: '작업명은 1~120자로 입력해 주세요.' });
    const g = await _ensureWorkdeskCellEditScope(req); if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    const out = await svc.setWorkdeskTitle({ sheetId, tabName, displayName: title });
    res.status(out.ok ? 200 : 400).json(out);
  } catch (err) { next(err); }
});

// ══ P2 정산 파이프라인 — 탭 ↔ 인트라넷 계약/견적 링크 + 프록시 스텝퍼 + 광고주 노출 토글. ══
//   ★ 인트라넷 D1 무접촉(HTTP GET 프록시만). 링크는 trackb_settlement_links 만 write.
// (GET /settlement/sales-search 는 2026-09-28 제거 — 결정 186 9번. 자유검색은 타 업체 계약 오부착 위험으로
//  계약 후보(contract-candidates)로 대체됐다. intranetSalesSearch 함수는 그쪽이 계속 쓴다.)
// 계약 매칭 후보 — 그 작업을 소유한 업체(광고주DB)의 계약만 + 작업명 유사도 추천.
//   ★ 게이트는 링크(POST /settlement/link)와 **같은 `_ensureEditScope`** — 후보를 보는 사람 = 매칭할 사람.
//     (계약 목록엔 업체명·계약금액이 실리므로 열람 범위를 링크 권한보다 넓히지 않는다.)
router.get('/settlement/contract-candidates', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, scope, q } = req.query;
    if (!sheetId || !tabName) return res.status(400).json({ ok: false, error: 'sheetId, tabName 필수' });
    const g = await _ensureEditScope(req, sheetId, tabName); if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    const out = await svc.contractCandidatesForTab({ sheetId, tabName, scope, q });
    res.status(out.ok ? 200 : (out.code || 502)).json(out);
  } catch (err) { next(err); }
});
router.post('/settlement/link', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, salesId, quoteId } = req.body || {};
    if (!sheetId || !tabName || !salesId) return res.status(400).json({ ok: false, error: 'sheetId, tabName, salesId 필수' });
    const g = await _ensureEditScope(req, sheetId, tabName); if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });   // 내부(master/admin/staff 담당)만 링크
    res.json(await svc.linkSettlement({ sheetId, tabName, salesId, quoteId, by: _by(req) }));
  } catch (err) { next(err); }
});
router.post('/settlement/unlink', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName } = req.body || {};
    if (!sheetId || !tabName) return res.status(400).json({ ok: false, error: 'sheetId, tabName 필수' });
    const g = await _ensureEditScope(req, sheetId, tabName); if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    res.json(await svc.unlinkSettlement({ sheetId, tabName }));
  } catch (err) { next(err); }
});
// 정산 스텝퍼 조회 — 역할 렌즈(광고주 소유 탭 + 노출토글 게이트는 서비스가 처리).
router.get('/workdesk/settlement', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName } = req.query;
    if (!sheetId || !tabName) return res.status(400).json({ ok: false, error: 'sheetId, tabName 필수' });
    const g = await _ensureThreadScope(req, sheetId, tabName); if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });   // 내부+광고주 소유 탭
    const out = await svc.settlementForTab({ sheetId, tabName, role: _role(req), advertiserId: (req.admin && req.admin.advertiser_id) || null, brandId: (req.admin && req.admin.brand_id) || null });
    res.json({ ok: true, ...out });
  } catch (err) { next(err); }
});
// 견적서 문서(버전 이력) — /workdesk/settlement 와 동일 게이트(_ensureThreadScope + 서비스 광고주 렌즈).
router.get('/workdesk/quote-doc', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName } = req.query;
    if (!sheetId || !tabName) return res.status(400).json({ ok: false, error: 'sheetId, tabName 필수' });
    const g = await _ensureThreadScope(req, sheetId, tabName); if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    const out = await svc.quoteDocForTab({ sheetId, tabName, role: _role(req), advertiserId: (req.admin && req.admin.advertiser_id) || null, brandId: (req.admin && req.admin.brand_id) || null });
    res.json({ ok: true, ...out });
  } catch (err) { next(err); }
});
// 계산서(전자세금계산서) 발행 요약 — 게이트 동일.
router.get('/workdesk/invoice-doc', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName } = req.query;
    if (!sheetId || !tabName) return res.status(400).json({ ok: false, error: 'sheetId, tabName 필수' });
    const g = await _ensureThreadScope(req, sheetId, tabName); if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    const out = await svc.invoiceDocForTab({ sheetId, tabName, role: _role(req), advertiserId: (req.admin && req.admin.advertiser_id) || null, brandId: (req.admin && req.admin.brand_id) || null });
    res.json({ ok: true, ...out });
  } catch (err) { next(err); }
});
// ── 행별 제출 이미지(파일ID) — 내부인 + 소유 광고주(_ensureThreadScope). ──
//   ★ 현금영수증은 master/admin/staff 에게만 반환한다. 업체 뷰어는 화면에서 숨기는 데 그치지 않고
//     응답 파일ID에서도 제외한다(외부 payload 경계).
router.get('/workdesk/review-images', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName } = req.query;
    if (!sheetId || !tabName) return res.status(400).json({ ok: false, error: 'sheetId, tabName 필수' });
    const g = await _ensureThreadScope(req, sheetId, tabName); if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    const includeReceipt = ['master', 'admin', 'staff'].includes(_role(req));
    const rows = await svc.reviewImagesForTab({ sheetId, tabName, includeReceipt });
    res.json({
      ok: true,
      receiptIncluded: includeReceipt,
      rows,
      // 결정 354 남은 화면 — 업체(광고주·브랜드 링크)는 일괄 서명 입구(/img/sign = 내부인 전용)를 못 쓴다.
      //   그래서 **위 스코프 판정을 통과한 이 rows 의 번호만** 서버가 서명해 싣는다(제출물 미리보기 = m).
      //   내부인은 화면이 보이는 사진만 일괄 서명으로 받으므로 싣지 않는다(응답 크기 불변). 열쇠 없으면 [].
      ...(!includeReceipt ? { edge: imageEdge.signedList(_reviewImageIds(rows), 'm') } : {}),
    });
  } catch (err) { next(err); }
});
/** review-images 응답 rows({seq:[{fileId,…}]}) 의 파일 번호만 — 서명 대상은 그 응답이 이미 내주는 번호뿐이다. */
function _reviewImageIds(rows) {
  const out = [];
  if (!rows || typeof rows !== 'object') return out;
  Object.keys(rows).forEach(k => {
    (Array.isArray(rows[k]) ? rows[k] : []).forEach(f => { if (f && f.fileId) out.push(String(f.fileId)); });
  });
  return [...new Set(out)];
}

router.post('/settlement/visibility', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { advertiserId, visible } = req.body || {};
    res.json(await svc.setSettlementVisible({ advertiserId, visible, by: _by(req) }));
  } catch (err) { next(err); }
});

// ══ 체험단 투입 완료 알림톡 받는 번호(결정 484 · 502 → 520) ══
//   ★★ 받는 번호는 **광고주(업체)가 광고주 화면에서 직접** 넣는다(결정 520). 우리 직원(관리자·마스터 포함)은 번호·스위치를 못 바꾼다 —
//   아래 직원용 `/advertiser-notify/*` 는 **읽기(가린 번호) + 시험 발송**만 남기고, 쓰기(PUT)는 서버가 누가 불러도 403 으로 막는다(화면만 숨기지 않는다).
//   시험 발송 = 담당자가 자기 번호를 적어 같은 템플릿 한 번(광고주 번호가 아니다).
const deployNotify = require('../services/workDeployNotify.service');
router.get('/advertiser-notify/:advertiserId', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const id = String(req.params.advertiserId || '');
    const [view, recent] = await Promise.all([deployNotify.staffView(id), deployNotify.recentSends(id, 10)]);
    res.json({ ok: true, settings: view.settings, recent, works: view.works,
      templateReady: !!String(process.env.WORK_DEPLOY_TEMPLATE_ID || '').trim(),
      sweepOn: process.env.WORK_DEPLOY_NOTIFY_ENABLED === '1' });
  } catch (err) { next(err); }
});
const _DEPLOY_NOTIFY_STAFF_WRITE_BLOCK = (req, res) => res.status(403).json({ ok: false, code: 'advertiser_only', error: '받는 번호와 알림 켜고 끄기는 업체(광고주)가 광고주 화면에서 직접 설정합니다. 직원은 바꿀 수 없습니다.' });
router.put('/advertiser-notify/:advertiserId', authMiddleware, _DEPLOY_NOTIFY_STAFF_WRITE_BLOCK);
router.put('/advertiser-notify/:advertiserId/work', authMiddleware, _DEPLOY_NOTIFY_STAFF_WRITE_BLOCK);

// ── 광고주 본인 설정(결정 520) — 광고주 토큰만 · 업체는 **토큰**에서만(본문·주소의 업체 번호는 읽지 않는다 = IDOR 차단) ──
//   작업별 쓰기·목록은 `_ensureThreadScope` 와 같은 게이트(canAccessTab + 브랜드 링크는 brandTabAllowed)를 그대로 태운다.
function _myNotifyCtx(req, res) {
  if (_role(req) !== 'advertiser') { res.status(403).json({ ok: false, error: '업체(광고주) 전용입니다.' }); return null; }
  const advertiserId = String((req.admin && req.admin.advertiser_id) || '').trim();
  if (!advertiserId) { res.status(403).json({ ok: false, error: '업체를 확인할 수 없습니다.' }); return null; }
  const brand = !!(req.admin && req.admin.brand_id);
  const nm = String((req.admin && req.admin.name) || '').slice(0, 40);
  const by = brand ? `광고주(브랜드링크:${nm})` : (req.admin && req.admin.via === 'link' ? '광고주(링크)' : `광고주(계정:${nm})`);
  const filter = async (w) => (await _ensureThreadScope(req, w.sheetId, w.tabName)).ok;
  return { advertiserId, brand, by, filter };
}
const _myNotifyView = (c) => deployNotify.advertiserView({ advertiserId: c.advertiserId, brand: c.brand, filter: c.filter });
router.get('/my-deploy-notify', authMiddleware, async (req, res, next) => {
  try {
    const c = _myNotifyCtx(req, res); if (!c) return;
    res.json({ ok: true, ...(await _myNotifyView(c)) });
  } catch (err) { next(err); }
});
// 기본 번호 — 업체 접속(링크·계정)만. 브랜드 링크는 회사 공통 번호를 못 바꾼다.
router.put('/my-deploy-notify', authMiddleware, async (req, res, next) => {
  try {
    const c = _myNotifyCtx(req, res); if (!c) return;
    if (c.brand) return res.status(403).json({ ok: false, code: 'brand_forbidden', error: '브랜드 열람 화면에서는 회사 공통 번호를 바꿀 수 없습니다.' });
    const r = await deployNotify.advertiserSetDefault({ advertiserId: c.advertiserId, phone: (req.body || {}).phone, by: c.by });
    if (!r.ok) return res.status(400).json(r);
    res.json({ ok: true, ...(await _myNotifyView(c)) });
  } catch (err) { next(err); }
});
router.put('/my-deploy-notify/enabled', authMiddleware, async (req, res, next) => {
  try {
    const c = _myNotifyCtx(req, res); if (!c) return;
    if (c.brand) return res.status(403).json({ ok: false, code: 'brand_forbidden', error: '브랜드 열람 화면에서는 알림을 켜고 끌 수 없습니다.' });
    const r = await deployNotify.advertiserSetEnabled({ advertiserId: c.advertiserId, enabled: (req.body || {}).enabled === true, by: c.by });
    if (!r.ok) return res.status(400).json(r);
    res.json({ ok: true, ...(await _myNotifyView(c)) });
  } catch (err) { next(err); }
});
router.put('/my-deploy-notify/work', authMiddleware, async (req, res, next) => {
  try {
    const c = _myNotifyCtx(req, res); if (!c) return;
    const { sheetId, tabName, phone } = req.body || {};
    if (!sheetId || !tabName) return res.status(400).json({ ok: false, code: 'work_required', error: '작업을 골라 주세요.' });
    const g = await _ensureThreadScope(req, sheetId, tabName); if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    const r = await deployNotify.advertiserSetWorkPhone({ advertiserId: c.advertiserId, sheetId, tabName, phone, by: c.by });
    if (!r.ok) return res.status(400).json(r);
    res.json({ ok: true, ...(await _myNotifyView(c)) });
  } catch (err) { next(err); }
});
// 브랜드 링크 입력 창 — 보이는 열린 작업 중 번호 없는 작업에만 작업별 번호로 채운다.
router.put('/my-deploy-notify/fill-missing', authMiddleware, async (req, res, next) => {
  try {
    const c = _myNotifyCtx(req, res); if (!c) return;
    if (!c.brand) return res.status(403).json({ ok: false, code: 'brand_only', error: '업체 접속 화면은 기본 번호를 넣어 주세요.' });
    const r = await deployNotify.advertiserFillMissing({ advertiserId: c.advertiserId, phone: (req.body || {}).phone, by: c.by, filter: c.filter });
    if (!r.ok) return res.status(400).json(r);
    res.json({ ok: true, ...(await _myNotifyView(c)) });
  } catch (err) { next(err); }
});
router.post('/advertiser-notify/:advertiserId/test', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, phone } = req.body || {};
    const r = await deployNotify.sendTest({ advertiserId: req.params.advertiserId, sheetId, tabName, phone, by: _by(req) });
    res.status(r.ok ? 200 : (r.code === 'too_soon' ? 429 : 400)).json(r);
  } catch (err) { next(err); }
});

// (P3 마감자료 POST /settlement/closeout · GET /settlement/closeout.csv 는 2026-09-28 제거 — 결정 186 9번.)

// ══ P1 탭 스레드(협업 코멘트 + 확인요청 + 내부 메모) — 역할 스코프(_ensureThreadScope). ══
//   광고주(외부)도 자기 소유 탭에 양방향 작성. 내부 전용 글(internal_only)은 서비스가 광고주 조회에서 제외.
router.get('/workdesk/thread', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName } = req.query;
    if (!sheetId || !tabName) return res.status(400).json({ ok: false, error: 'sheetId, tabName 필수' });
    const g = await _ensureThreadScope(req, sheetId, tabName); if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    const role = _role(req);
    const items = await svc.listThread({ sheetId, tabName, role });
    // 열람 마킹(미확인 배지 기준) — best-effort.
    await svc.markThreadSeen({ sheetId, tabName, role, name: (req.admin && req.admin.name) || '', advertiserId: (req.admin && req.admin.advertiser_id) || null }).catch(() => {});
    res.json({ ok: true, items, canInternal: role !== 'advertiser' });
  } catch (err) { next(err); }
});
router.post('/workdesk/thread', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, body, internalOnly, asRequest } = req.body || {};
    if (!sheetId || !tabName) return res.status(400).json({ ok: false, error: 'sheetId, tabName 필수' });
    const g = await _ensureThreadScope(req, sheetId, tabName); if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    const out = await svc.addThread({ sheetId, tabName, body, internalOnly, asRequest, role: _role(req), name: (req.admin && req.admin.name) || '' });
    res.status(out.ok ? 200 : (out.code || 400)).json(out);
  } catch (err) { next(err); }
});
router.post('/workdesk/thread/:id/status', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, status } = req.body || {};
    if (!sheetId || !tabName) return res.status(400).json({ ok: false, error: 'sheetId, tabName 필수' });
    const g = await _ensureThreadScope(req, sheetId, tabName); if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    const out = await svc.setRequestStatus({ id: req.params.id, sheetId, tabName, status, role: _role(req), name: (req.admin && req.admin.name) || '' });
    res.status(out.ok ? 200 : (out.code || 400)).json(out);
  } catch (err) { next(err); }
});
router.delete('/workdesk/thread/:id', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName } = req.body || {};
    if (!sheetId || !tabName) return res.status(400).json({ ok: false, error: 'sheetId, tabName 필수' });
    const g = await _ensureThreadScope(req, sheetId, tabName); if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    const out = await svc.deleteThread({ id: req.params.id, sheetId, tabName, role: _role(req), name: (req.admin && req.admin.name) || '' });
    res.status(out.ok ? 200 : (out.code || 400)).json(out);
  } catch (err) { next(err); }
});
// 미확인 배지(작업목록/헤더). body 없이 스코프 전체, 또는 tabs=[{sheetId,tabName}] 로 특정.
router.post('/workdesk/unseen', authMiddleware, async (req, res, next) => {
  try {
    const role = _role(req);
    if (!['master', 'admin', 'staff', 'advertiser'].includes(role)) return res.status(403).json({ ok: false, error: '권한 없음' });
    const tabs = Array.isArray(req.body && req.body.tabs) ? req.body.tabs.slice(0, 500) : null;
    const out = await svc.unseenCounts({ role, name: (req.admin && req.admin.name) || '', advertiserId: (req.admin && req.admin.advertiser_id) || null, tabs, allWorkdesk: role === 'staff' });
    res.json({ ok: true, ...out });
  } catch (err) { next(err); }
});

// ── 리뷰웹시스템[3버전] 셀 편집(오버레이) — 내부 직원 전체 · advertiser 차단. ──
//   rowId ∈ (sheetId,tabName) 재검증·앵커 산출·거부조건은 서비스가 수행.
router.post('/workdesk/edit', authMiddleware, async (req, res, next) => {
  try {
    await _workdeskEditCell(req, res, req.body || {});
  } catch (err) { next(err); }
});
/* 셀 한 칸 저장의 **유일한 본문** — 한 칸 저장(/workdesk/edit)과 묶음 저장(/workdesk/edit-batch, 결정 330)이
   둘 다 이것을 부른다(단일 출처). 권한 게이트·금액 정규화·editWorkdeskRow(잠금·충돌·participant_edits)·
   주문 원장 through-write·참여 기록 맞춤·응답 상태코드가 칸마다 똑같이 적용된다.
   res 는 진짜 응답(한 칸) 또는 칸별 결과를 받아 두는 대용품(묶음)이다. */
async function _workdeskEditCell(req, res, cell, opts = {}) {
  const { sheetId, tabName, rowId, field, value } = cell || {};
  if (!sheetId || !tabName || !rowId || !field) return res.status(400).json({ ok: false, error: 'sheetId, tabName, rowId, field 필수' });
  const g = await _ensureWorkdeskCellEditScope(req, { sheetId, tabName, field }); if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
  // 결제금액은 오버레이를 먼저 저장한 뒤 원장이 거절하면 화면/원장 금액이 갈라진다.
  // 표준 금액열은 저장 전에 동일한 정규화·검증을 태워 둘 중 하나만 바뀌는 상태를 막는다.
  const ledger = require('../services/orderLedger.service');
  const normalized = typeof field === 'string' && field.indexOf('col:') === 0
    ? await ledger.normalizeWorkdeskColumnValue({ sheetId, tabName, header: field.slice(4), value })
    : { isPrice: false, ok: true, value };
  const normalizedValue = normalized.value;
  if (normalized.isPrice && !normalized.ok) {
    return res.status(400).json({ ok: false, error: '결제금액은 0 이상의 원화 정수로 입력해 주세요.' });
  }
  const out = await svc.editWorkdeskRow({ sheetId, tabName, rowId, field, value: normalizedValue, by: _by(req) });
  // 그리드 셀 편집(col:<헤더>) 성공 → 실제 주문 원장(order_submissions)에도 through-write 시도.
  //   ★ editWorkdeskRow 트랜잭션 커밋 **뒤**, 별도 요청/락으로 수행 — 같은 tx 안에서 부르면
  //     campaign_participants 행을 두 번 잠가 데드락 위험이 있어 라우트 레벨에서 분리했다(레드팀 지적).
  //   ★ 광고주(advertiser)는 여기 도달하지 않는다(위 _ensureWorkdeskCellEditScope 가 role 무관 필드
  //     범위만 검사할 뿐이라, 신원 through-write 는 내부인 전용으로 한 번 더 좁힌다).
  let throughWrite = null;
  const role = _role(req);
  if (out.ok && out.orderSubmissionId && typeof field === 'string' && field.indexOf('col:') === 0 &&
      (role === 'master' || role === 'admin' || role === 'staff')) {
    try {
      throughWrite = await require('../services/orderLedger.service').syncCellToOrderIdentity({
        sheetId, tabName, header: field.slice(4), value: normalizedValue, oldValue: out.priorValue,
        orderSubmissionId: out.orderSubmissionId, by: _by(req),
      });
    } catch (e) {
      throughWrite = { attempted: true, ok: false, reason: 'exception', message: e.message };
    }
  }
  // ★ 결정 230 ③(가): 상품 칸을 고치면 그 리뷰어의 참여 기록(상품별 인원 세기)도 따라 바꾼다 — 커밋 뒤 별도 tx.
  //   주문 원장에는 되쓰지 않는다(결정 018). 실패해도 편집 결과는 그대로(무시 · 로그).
  let applicationSync = null;
  if (out.ok && (role === 'master' || role === 'admin' || role === 'staff')) {
    applicationSync = await require('../services/productMismatchVerify.service')
      .syncApplicationFromWorkboard({ sheetId, tabName, rowId, field, by: _by(req) })
      .catch(() => ({ synced: false, reason: 'exception' }));   // 편집은 이미 저장됨 — 응답을 실패로 바꾸지 않는다
  }
  // ★ 결정 479: 리뷰옵션 칸이면 그 줄의 진짜 기록(row_json → 장부)까지 맞춘다(무시트 전용 · 커밋 뒤 별도 tx).
  //   리뷰어 안내·캡처 검수가 줄 값을 읽기 때문이다. 실패해도 편집 결과는 그대로(응답을 실패로 바꾸지 않는다).
  let rowSync = null;
  if (out.ok && (role === 'master' || role === 'admin' || role === 'staff')) {
    rowSync = await svc.syncWorkdeskReviewOptionCell({ sheetId, tabName, rowId, field, by: _by(req), deferRebuild: !!opts.deferRebuild })
      .catch(() => ({ synced: false, reason: 'exception' }));
  }
  res.status(out.ok ? 200 : (out.error === 'concurrent_edit_conflict' ? 409 : 400)).json({ ...out, throughWrite, applicationSync, rowSync });
}
// ── 묶음 저장(결정 330) — 붙여넣기 수백 칸이 칸마다 요청 1개를 보내 직원별 요청 한도(분당 300)를 넘기고
//   넘친 칸이 조용히 원래 값으로 돌아가던 사고(2026-10-15 300칸 중 3칸 누락)를 막는다.
//   ★ 쓰기 규칙을 새로 만들지 않는다 — 칸마다 위 _workdeskEditCell 을 **차례로** 태운다(한 칸 저장과 같은 게이트·검증·기록).
//   ★ 칸별 독립: 한 칸 저장이 원래 칸마다 별도 트랜잭션이고 원장 반영은 커밋 뒤라 되돌릴 수 없으므로,
//     한 칸 실패가 나머지를 되돌리지 않는다. 칸별 결과(status + 한 칸 저장과 같은 응답 본문)를 순서대로 돌려준다.
const WORKDESK_EDIT_BATCH_MAX = 50;
router.post('/workdesk/edit-batch', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, cells } = req.body || {};
    if (!sheetId || !tabName || !Array.isArray(cells) || !cells.length) return res.status(400).json({ ok: false, error: 'sheetId, tabName, cells 필수' });
    if (cells.length > WORKDESK_EDIT_BATCH_MAX) return res.status(400).json({ ok: false, error: 'too_many_cells', max: WORKDESK_EDIT_BATCH_MAX });
    const results = [];
    for (const c of cells) {
      const cell = (c && typeof c === 'object') ? c : {};
      const cap = { code: 200, body: null, status(code) { this.code = code; return this; }, json(b) { this.body = b; return this; } };
      try {
        await _workdeskEditCell(req, cap, { sheetId, tabName, rowId: cell.rowId, field: cell.field, value: cell.value }, { deferRebuild: true });
      } catch (e) {
        console.error('[workdesk/edit-batch] 칸 저장 예외', e && e.message);
        cap.code = 500; cap.body = { ok: false, error: 'server_error' };
      }
      results.push({ rowId: cell.rowId, field: cell.field, status: cap.code, ...(cap.body || { ok: false, error: 'no_response' }) });
    }
    // ★ 결정 479: 리뷰옵션 칸을 여러 줄 붙여넣으면 칸마다가 아니라 여기서 장부를 한 번만 다시 만든다.
    if (results.some(r => r.rowSync && r.rowSync.synced === true)) {
      await svc.rebuildWorkdeskLedgersAfterSync({ sheetId, tabName, by: _by(req) }).catch(() => null);
    }
    const saved = results.filter(r => r.ok === true).length;
    res.json({ ok: true, saved, failed: results.length - saved, results });
  } catch (err) { next(err); }
});
router.post('/workdesk/revert', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, rowId, field } = req.body || {};
    if (!sheetId || !tabName || !rowId || !field) return res.status(400).json({ ok: false, error: 'sheetId, tabName, rowId, field 필수' });
    const g = await _ensureWorkdeskCellEditScope(req, { sheetId, tabName, field }); if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    const out = await svc.revertWorkdeskEdit({ sheetId, tabName, rowId, field, by: _by(req) });
    // ★ 결정 230 ③: 되돌리면 참여 기록도 지금 보이는 값(대개 처음 고른 상품)으로 돌아간다.
    const role = _role(req);
    let applicationSync = null;
    if (out && out.ok && (role === 'master' || role === 'admin' || role === 'staff')) {
      applicationSync = await require('../services/productMismatchVerify.service')
        .syncApplicationFromWorkboard({ sheetId, tabName, rowId, field, by: _by(req) })
        .catch(() => ({ synced: false, reason: 'exception' }));   // 편집은 이미 저장됨 — 응답을 실패로 바꾸지 않는다
    }
    // ★ 결정 479: 리뷰옵션 칸은 되돌린 뒤 남은 편집 값으로 그 줄의 진짜 기록도 맞춘다(남은 편집이 없으면 그대로).
    let rowSync = null;
    if (out && out.ok && (role === 'master' || role === 'admin' || role === 'staff')) {
      rowSync = await svc.syncWorkdeskReviewOptionCell({ sheetId, tabName, rowId, field, by: _by(req) })
        .catch(() => ({ synced: false, reason: 'exception' }));
    }
    res.json({ ...out, applicationSync, rowSync });
  } catch (err) { next(err); }
});

/* 수동 리뷰제출 사전 확인 — **쓰기 0**.
   ★ 화면이 캡처를 올리기 **전에** 부른다: 종전에는 업로드 뒤에 거부되어 **드라이브에는 파일이
     남고 제출만 실패**했다(2026-08-21 실사고 — 재시도마다 같은 줄에 캡처가 쌓였다).
   ★ 게이트는 실제 제출과 같은 함수를 지난다(사본 0). 그 줄에 **이미 올라온 리뷰 캡처**도 함께
     돌려줘, 새로 붙여넣지 않고 그것으로 제출을 끝낼 수 있게 한다(쌓인 파일이 곧 근거다).
   ★ 캡처 조회 실패는 fail-soft — 확인 결과 자체는 나가야 한다(붙여넣기 경로는 살아 있다). */
router.get('/workdesk/manual-review-precheck', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, rowId } = req.query || {};
    if (!sheetId || !tabName || !rowId) return res.status(400).json({ ok: false, error: 'sheetId, tabName, rowId 필수' });
    const out = await svc.manualWorkdeskReviewSubmit({ sheetId, tabName, rowId, preflight: true, by: _by(req) });
    let existing = [];
    if (out.ok && out.rowIndex != null) {
      try {
        const map = await svc.reviewImagesForTab({ sheetId, tabName });
        existing = (map[String(out.rowIndex)] || [])
          .filter(f => f && f.slot === 'review' && f.fileId)
          .map(f => ({ fileId: f.fileId, at: f.at || null }));
      } catch (_) { existing = []; }
    }
    res.json({ ...out, existing });
  } catch (err) { next(err); }
});
const _diagRoutes = require('./diag.routes');
// 작업보드 수동 캡처 전용 프록시. 인트라넷 토큰은 Track A 주소에 직접 접근할 수 없고,
// 이 Track B 권한 게이트를 통과한 요청에만 서버 내부 표식을 붙여 기존 업로드 핸들러를 재사용한다.
const _workdeskReviewUpload = _handler(_diagRoutes, 'reviewUpload');
router.post('/workdesk/review-upload', authMiddleware, internalMiddleware, imageApiLimiter, (req, res, next) => {
  req.trackBUploadAuthorized = true;
  return _workdeskReviewUpload(req, res, next);
});
// 관리자 수동 리뷰제출: 첨부가 기존 리뷰 업로드 원장에 실제로 연결된 경우에만 상태를 확정한다.
router.post('/workdesk/review-close', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, rowId, expectedRevision, confirm } = req.body || {};
    const out = await svc.closeWorkdeskReview({ sheetId, tabName, rowId, expectedRevision, confirm, by: _by(req) });
    res.json(out);
  } catch (err) {
    if (err.status === 409) return res.status(409).json({ ok: false, error: err.code, message: err.message });
    next(err);
  }
});
router.post('/workdesk/manual-review-submit', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, rowId, fileIds, postUrl, postedAt } = req.body || {};
    if (!sheetId || !tabName || !rowId || !Array.isArray(fileIds)) {
      return res.status(400).json({ ok: false, error: 'sheetId, tabName, rowId, fileIds 필수' });
    }
    // 결정 517 — 블로그 줄의 포스팅 주소(선택 · 문자열일 때만 넘긴다 — 옛 화면은 안 보낸다 = 종전). 블로그가 아니면 서비스가 읽지 않는다.
    const out = await svc.manualWorkdeskReviewSubmit({ sheetId, tabName, rowId, fileIds, ...(typeof postUrl === 'string' ? { postUrl } : {}), ...(typeof postedAt === 'string' ? { postedAt } : {}), by: _by(req) });
    res.status(out.ok ? 200 : (out.error === 'already_submitted' ? 409 : 400)).json(out);
  } catch (err) { next(err); }
});
/* ★ 결정 521 — 직원 대행 제출의 「일시 읽기」: 직원이 넣은 포스팅 주소의 **공개 게시물 한 건**을 서버가 한 번 읽어 등록 일시를 돌려준다(읽기 전용 · 저장 0).
   읽지 못하면 200 + ok:false + 사유 문장(직원이 직접 입력 — 막다른 길 아님). 남용 방지(시간 제한 · 분당 상한 · 같은 주소 60초 캐시)는 서비스가 맡는다. */
router.post('/workdesk/blog-post-time', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { postUrl } = req.body || {};
    if (typeof postUrl !== 'string' || !postUrl.trim()) return res.status(400).json({ ok: false, reason: 'bad_url', error: '포스팅 주소를 먼저 넣어 주세요.' });
    const out = await require('../services/blogPostTime.service').readPostTime(postUrl, { by: _by(req) });
    res.json(out);
  } catch (err) { next(err); }
});
/* ★★ 결정 522 — 블로그 「포스팅 점검」 직원 길(작업보드 줄의 점검 칸에서 연다): 상세 보기 · [다시 점검] · [수정 요청] · [확인 완료].
   내부 직원(master/admin/staff)만 — 광고주·리뷰어 차단(internalMiddleware). 워크데스크 SSO 토큰도 이 /api/trackb 아래로만 닿는다.
   · [다시 점검] = 공개 게시물 한 건 읽기(직원이 누를 때만 · 상한은 blogPostTime.service 가 맡는다) · 결과는 줄에 저장된다.
   · [수정 요청] = 사유(화면이 미달 항목으로 자동 채운 글 + 직원 메모)를 저장하고 블로거 1:1 문의함에 안내한다(알림톡 없음). 입금은 [확인 완료]까지 보류.
   · [확인 완료] = 점검이 틀려도 사람이 넘길 수 있다(누른 사람·시각 기록) — 막다른 길 금지. */
function _blogCheckKey(req) {
  const b = req.method === 'GET' ? (req.query || {}) : (req.body || {});
  const sheetId = String(b.sheetId || '').trim(), tabName = String(b.tabName || '').trim(), rowIndex = Number(b.rowIndex);
  if (!sheetId || !tabName || !Number.isInteger(rowIndex) || rowIndex < 1) return null;
  return { sheetId, tabName, rowIndex };
}
router.get('/workdesk/blog-check', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const k = _blogCheckKey(req);
    if (!k) return res.status(400).json({ ok: false, error: 'sheetId, tabName, rowIndex 필수' });
    res.set('Cache-Control', 'private, no-store');
    res.json(await require('../services/blogPostCheck.service').detailFor(k));
  } catch (err) { next(err); }
});
router.post('/workdesk/blog-check/recheck', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const k = _blogCheckKey(req);
    if (!k) return res.status(400).json({ ok: false, error: 'sheetId, tabName, rowIndex 필수' });
    const svcC = require('../services/blogPostCheck.service');
    const out = await svcC.recheck({ ...k, by: _by(req) });
    if (!out.ok) return res.status(out.status || 400).json({ ok: false, error: out.error });
    res.json({ ok: true, ...(await svcC.detailFor(k)) });
  } catch (err) { next(err); }
});
router.post('/workdesk/blog-check/request-fix', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const k = _blogCheckKey(req);
    if (!k) return res.status(400).json({ ok: false, error: 'sheetId, tabName, rowIndex 필수' });
    const svcC = require('../services/blogPostCheck.service');
    const out = await svcC.requestFix({ ...k, reason: (req.body || {}).reason, by: _by(req) });
    if (!out.ok) return res.status(out.status || 400).json({ ok: false, error: out.error });
    res.json({ ok: true, notified: out.notified, notifyReason: out.notifyReason, ...(await svcC.detailFor(k)) });
  } catch (err) { next(err); }
});
router.post('/workdesk/blog-check/confirm', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const k = _blogCheckKey(req);
    if (!k) return res.status(400).json({ ok: false, error: 'sheetId, tabName, rowIndex 필수' });
    const svcC = require('../services/blogPostCheck.service');
    const out = await svcC.confirm({ ...k, by: _by(req) });
    if (!out.ok) return res.status(out.status || 400).json({ ok: false, error: out.error });
    res.json({ ok: true, ...(await svcC.detailFor(k)) });
  } catch (err) { next(err); }
});
/* 작업보드 [🛒 구매캡처 교체] (사용자 확정 2026-09-30) — 내부 직원(AE 포함)만, 광고주 차단.
   ★ 조회(GET)는 쓰기 0 — 팝오버가 지금 붙어 있는 캡처를 보여 주고, 교체(POST)는 그 값을
     `expectFileId` 로 다시 보내 그 사이 바뀌었으면 거부된다(서비스가 업로드 전·확정 순간 두 번 본다). */
const _captureReplace = require('../services/purchaseCaptureReplace.service');
const _CAPTURE_REPLACE_STATUS = { bad_request: 400, not_image: 400, too_large: 413, row_not_found: 404,
  no_order: 409, order_mismatch: 409, ambiguous_order: 409, capture_changed: 409, drive_not_configured: 503 };
router.get('/workdesk/purchase-capture', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, rowId } = req.query || {};
    const out = await _captureReplace.previewReplace({ sheetId, tabName, rowId });
    res.status(out.ok ? 200 : (_CAPTURE_REPLACE_STATUS[out.error] || 400)).json(out);
  } catch (err) { next(err); }
});
router.post('/workdesk/purchase-capture/replace', authMiddleware, internalMiddleware, imageApiLimiter, async (req, res, next) => {
  try {
    const { sheetId, tabName, rowId, imageBase64, mimeType, expectFileId, captureIndex } = req.body || {};
    const out = await _captureReplace.replaceCapture({ sheetId, tabName, rowId, imageBase64, mimeType, expectFileId,
      captureIndex: Number(captureIndex) === 2 ? 2 : 1, by: _by(req) });   // 결정 288 — 2 = 두 번째 장
    res.status(out.ok ? 200 : (_CAPTURE_REPLACE_STATUS[out.error] || 400)).json(out);
  } catch (err) { next(err); }
});
/* 작업보드 [🖼 리뷰캡처 교체] (사용자 확정 2026-10-01) — 구매캡처 교체와 같은 게이트(내부 직원 · 광고주 차단).
   ★ 조회(GET)는 쓰기 0 — 그 줄의 리뷰캡처 목록. 교체(POST)는 고른 한 장(oldFileId)을 확정 순간에 다시 본다. */
const _reviewReplace = require('../services/reviewCaptureReplace.service');
const _REVIEW_REPLACE_STATUS = { bad_request: 400, not_image: 400, too_large: 413, row_not_found: 404,
  no_review: 409, capture_changed: 409, pending_edit_request: 409 };
router.get('/workdesk/review-capture', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, rowId } = req.query || {};
    const out = await _reviewReplace.previewReviewReplace({ sheetId, tabName, rowId });
    res.status(out.ok ? 200 : (_REVIEW_REPLACE_STATUS[out.error] || 400)).json(out);
  } catch (err) { next(err); }
});
router.post('/workdesk/review-capture/replace', authMiddleware, internalMiddleware, imageApiLimiter, async (req, res, next) => {
  try {
    const { sheetId, tabName, rowId, oldFileId, imageBase64, mimeType } = req.body || {};
    const out = await _reviewReplace.replaceReviewCapture({ sheetId, tabName, rowId, oldFileId, imageBase64, mimeType, by: _by(req) });
    res.status(out.ok ? 200 : (_REVIEW_REPLACE_STATUS[out.error] || 400)).json(out);
  } catch (err) { next(err); }
});
/* 결정 572 — 잘못 낸 리뷰 삭제. 게이트는 사진 교체와 같다(내부 직원 · 광고주 차단). GET 은 쓰기 0. */
const _reviewDeleteStatus = out => (out.ok ? 200 : ({ bad_request: 400, row_not_found: 404 }[out.error] || 409));
router.get('/workdesk/review-delete', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, rowId } = req.query || {};
    const out = await svc.previewWorkdeskReviewDelete({ sheetId, tabName, rowId });
    res.status(_reviewDeleteStatus(out)).json(out);
  } catch (err) { next(err); }
});
router.post('/workdesk/review-delete', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, rowId, expectFileIds } = req.body || {};
    const out = await svc.deleteWorkdeskReview({ sheetId, tabName, rowId, expectFileIds, by: _by(req) });
    res.status(_reviewDeleteStatus(out)).json(out);
  } catch (err) { next(err); }
});
// 구매일자 달력 편집(무시트 전용) — 그리드 오버레이(표시 전용)와 달리 row_json·원장까지 진짜로 쓴다.
//   시트 기반 탭은 409(화면은 종전 오버레이 경로 유지). 스코프는 셀 편집과 동일(내부 직원).
router.post('/workdesk/purchase-date', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, rowId, date } = req.body || {};
    if (!sheetId || !tabName || !rowId || !date) return res.status(400).json({ ok: false, error: 'sheetId, tabName, rowId, date 필수' });
    const g = await _ensureWorkdeskCellEditScope(req, { sheetId, tabName, field: 'col:구매일자' });
    if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    const out = await svc.setWorkdeskPurchaseDate({ sheetId, tabName, rowId, date, by: _by(req) });
    res.status(out.ok ? 200 : (out.error === 'not_sheetless' ? 409 : 400)).json(out);
  } catch (err) { next(err); }
});
/* 작업표 '주문자'·'수취인' 칸 편집(무시트 전용) — 2026-08-24: [이 셀 편집]이 원장·리뷰내역까지
   진짜로 반영한다(구매일자와 같은 패턴). 시트 기반 탭은 409(화면은 종전 오버레이 경로 유지).
   스코프는 셀 편집과 동일(내부 직원 — 광고주는 field 가 택배송장 열이 아니라 자동 403). */
router.post('/workdesk/identity-name', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, rowId, field, value } = req.body || {};
    if (!sheetId || !tabName || !rowId || !field || value == null) {
      return res.status(400).json({ ok: false, error: 'sheetId, tabName, rowId, field, value 필수' });
    }
    const g = await _ensureWorkdeskCellEditScope(req, { sheetId, tabName, field: 'col:' + (field === 'orderer' ? '주문자' : '수취인') });
    if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    const out = await svc.setWorkdeskIdentityField({ sheetId, tabName, rowId, field, value, by: _by(req) });
    res.status(out.ok ? 200 : (out.error === 'not_sheetless' ? 409 : 400)).json(out);
  } catch (err) { next(err); }
});
// 리뷰제출일 백필(무시트 전용 · adminOrMaster) — 외부모집 사후 등록 건처럼 캡처 원장이 없는 줄의
//   제출 표시를 명시 날짜로 기록한다(입금일 기록과 같은 성격). 증빙 게이트가 있는 [수동 리뷰제출]과 별개.
router.post('/workdesk/review-submit-date', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, rowId, value } = req.body || {};
    if (!sheetId || !tabName || !rowId) return res.status(400).json({ ok: false, error: 'sheetId, tabName, rowId 필수' });
    const out = await svc.backfillWorkdeskReviewSubmitDate({ sheetId, tabName, rowId, value, by: _by(req) });
    res.status(out.ok ? 200 : (out.error === 'not_sheetless' ? 409 : 400)).json(out);
  } catch (err) { next(err); }
});
/* 내부 담당자 수동 입금처리 (무시트 전용 · master/admin/staff) — 우클릭 [💰 입금수정].
   ★ 입금 칸은 직접 편집이 잠긴 상태 칸이라 값을 고칠 창구가 없었다. 여기가 그 유일한 창구다.
   ★ `date` 가 빈 값이면 **칸을 비운다**(입금 취소·오기입 정정) — 지운 값은 셀 편집기록에 남는다.
   ★ 내부 담당자에게 허용한다. 입금 표시는 정산·리뷰어 화면까지 바꾸므로 광고주는 기본 차단이다.
   ★★ 예외 = **업체 직접 입금 작업**(결정 247 · 사용자 확정 2026-10-14) — 그 작업을 **소유한 업체의 대표 링크**만.
      ① 브랜드 링크 세션은 열람 전용이라 막는다(사용자 확정 3번 권장) ② 탭 스코프는 스레드·송장 편집과 **같은 게이트**
      (`_ensureThreadScope` = canAccessTab + 브랜드 배정 — 작업보드 표는 모든 업체가 열람하므로 소유 판정이 필수)
      ③ 스위치 켜짐·우리 이체 회차 없음·업체가 넣은 값만 지우기는 서비스가 **같은 트랜잭션 안에서** 다시 본다. */
router.post('/workdesk/deposit-date', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, rowId, date } = req.body || {};
    const role = _role(req);
    let advertiser = false;
    if (role === 'advertiser') {
      if (req.admin && req.admin.brand_id) return res.status(403).json({ ok: false, error: '브랜드 링크는 열람 전용입니다.' });
      if (!sheetId || !tabName || !rowId) return res.status(400).json({ ok: false, error: 'sheetId, tabName, rowId 필수' });
      const g = await _ensureThreadScope(req, sheetId, tabName);
      if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
      // ★ 그리고 **지금 주인 업체**여야 한다(탭 지정 > 시트 전체 — 화면 노출과 같은 판정 · Codex 리뷰).
      const owner = await svc.advertiserForTab({ sheetId: String(sheetId), tabName: String(tabName) }).catch(() => null);
      if (!owner || String(owner.id) !== String((req.admin && req.admin.advertiser_id) || '')) {
        return res.status(403).json({ ok: false, error: '이 작업의 업체가 아닙니다.' });
      }
      advertiser = true;
    } else if (!['master', 'admin', 'staff'].includes(role)) {
      return res.status(403).json({ ok: false, error: '권한 없음' });
    }
    if (!sheetId || !tabName || !rowId) return res.status(400).json({ ok: false, error: 'sheetId, tabName, rowId 필수' });
    // 업체 기록은 편집기록에 "업체#<업체id>:<이름>" 으로 남는다 — **그 업체가** 넣은 값인지(고치기·지우기 허용) 판정의 근거다.
    //   ★ 업체 id 를 넣는다 — 한 작업에 업체가 여럿 연결되거나 이름이 같아도 남의 업체 기록을 고치지 못하게(리뷰 반영).
    const advertiserId = advertiser ? String((req.admin && req.admin.advertiser_id) || '') : '';
    if (advertiser && !advertiserId) return res.status(403).json({ ok: false, error: '업체 정보가 없는 세션입니다.' });
    const by = advertiser ? ('업체#' + advertiserId + ':' + String((req.admin && req.admin.name) || '')).slice(0, 100) : _by(req);
    const out = await svc.setWorkdeskDepositDate({ sheetId, tabName, rowId, date, by, advertiser, advertiserId });
    const code = out.ok ? 200
      : (out.error === 'not_sheetless' ? 409
        : (out.error === 'concurrent_edit_conflict' ? 409
          : (['advertiser_payout_off', 'our_payout', 'not_own_entry', 'review_not_submitted', 'not_payout_target'].includes(out.error) ? 403 : 400)));
    res.status(code).json(out);
  } catch (err) { next(err); }
});
/* 이 셀의 편집기록(읽기 전용) — 구글시트 셀 편집기록과 같은 성격의 인라인 팝업이 쓴다.
   ★ 스코프는 셀 편집과 **같은 게이트**(`_ensureWorkdeskCellEditScope`) — 업체(광고주)는 자기가
     입력하는 택배송장 칸의 기록만 볼 수 있고 다른 열의 편집 이력에는 닿지 못한다. */
router.get('/workdesk/cell-edits', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, rowId, field, limit } = req.query || {};
    if (!sheetId || !tabName || !rowId || !field) {
      return res.status(400).json({ ok: false, error: 'sheetId, tabName, rowId, field 필수' });
    }
    const g = await _ensureWorkdeskCellEditScope(req, { sheetId, tabName, field });
    if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    const out = await svc.listCellEdits({ sheetId, tabName, rowId, field, limit });
    res.status(out.ok ? 200 : 400).json(out);
  } catch (err) { next(err); }
});
router.post('/workdesk/hide', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, rowId, expectedRevision } = req.body || {};
    if (!sheetId || !tabName || !rowId) return res.status(400).json({ ok: false, error: 'sheetId, tabName, rowId 필수' });
    const g = await _ensureEditScope(req, sheetId, tabName); if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    // 구매기록이 붙은 행 삭제 = 주문 취소이므로 order-delete 와 같은 권한을 서버가 판정한다.
    const actorRole = _role(req) || 'staff';
    res.json(await svc.hideWorkdeskRow({ sheetId, tabName, rowId, by: _by(req), actorRole, expectedRevision }));
  } catch (err) { next(err); }
});
// 주문 행 삭제는 금액·정원·시트 주문값을 함께 바꾸므로 내부 담당자(master/admin/staff)만 실행한다(광고주 차단).
// 첫 호출은 영향만 계산하고, 실제 삭제는 화면 확인 후 confirm:true가 있어야 한다.
router.post('/workdesk/order-delete-preview', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, rowId } = req.body || {};
    if (!sheetId || !tabName || !rowId) return res.status(400).json({ ok: false, error: 'sheetId, tabName, rowId 필수' });
    const out = await svc.previewWorkdeskOrderDelete({ sheetId, tabName, rowId });
    res.status(out.ok ? 200 : 404).json(out);
  } catch (err) { next(err); }
});
router.post('/workdesk/order-delete', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, rowId, confirm } = req.body || {};
    if (!sheetId || !tabName || !rowId) return res.status(400).json({ ok: false, error: 'sheetId, tabName, rowId 필수' });
    if (confirm !== true) return res.status(400).json({ ok: false, code: 'need_confirm', error: '삭제 영향 확인 후 다시 실행해 주세요.' });
    const out = await svc.deleteWorkdeskOrderRow({ sheetId, tabName, rowId, by: _by(req) });
    res.status(out.ok ? 200 : (out.code === 'concurrent_cancel' || out.code === 'row_changed' || out.code === 'qna_slot_row' || out.code === 'booking_slot_row' || out.code === 'receipt_pool_row' ? 409 : 404)).json(out);
  } catch (err) { next(err); }
});
// ── 영수증리뷰 영수증 사진 보기(결정 420) — 내부 담당자만 · 작업보드 줄 번호로(파일 번호를 화면에 주지 않는다) ──
//   ★ 업체(광고주)는 못 본다(internalMiddleware) · 묶음에 없는 줄·비공개 영수증 목록 밖 파일 = 404(드라이브 읽기 0) · 캐시 금지.
//   ★ 판정 조회 실패 = 내주지 않음(fail-closed — 사진이 안 뜨는 것이 남의 결제 영수증이 새는 것보다 싸다).
router.get('/workdesk/receipt-image', authMiddleware, internalMiddleware, async (req, res) => {
  const sheetId = String(req.query.sheetId || '');
  const tabName = String(req.query.tabName || '');
  const seq = parseInt(req.query.seq, 10);
  if (!sheetId || !tabName || !Number.isInteger(seq)) return res.status(400).json({ ok: false, error: 'sheetId, tabName, seq 필수' });
  const rps = require('../services/receiptPool.service');
  let fileId = null;
  try {
    fileId = await rps.fileForRow(null, sheetId, tabName, seq);
    if (fileId && !await rps.isRegisteredReceiptFile(fileId)) fileId = null;
  } catch (e) {
    logger.warn(`[trackB] 영수증 사진 조회 실패 — 내주지 않음(fail-closed): ${e.message}`);
    res.set('Cache-Control', 'no-store');
    return res.status(503).json({ ok: false, error: '잠시 뒤 다시 시도해 주세요.' });
  }
  if (!fileId) { res.set('Cache-Control', 'no-store'); return res.status(404).json({ ok: false, error: '이 줄에는 영수증이 없습니다.' }); }
  return rps.sendReceiptImage(res, fileId);
});
// ── 영수증리뷰 [다른 영수증으로 바꾸기] · [이 영수증 쓰지 않기] · [다시 쓰기](결정 533) — 내부 직원만(작업보드 우클릭 줄 메뉴) ──
//   ★ 업체(광고주) 차단(internalMiddleware + _ensureEditScope) · 판정·실행은 receiptSwap.service 한 곳(리뷰어 [바꾸기]와 같은 실행부).
//   ★ 응답에 영수증 파일 번호를 싣지 않는다 · 새 영수증이 없으면 409(아무것도 안 바뀜).
router.post('/workdesk/receipt-swap', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, rowId, action, reason } = req.body || {};
    if (!sheetId || !tabName || !rowId) return res.status(400).json({ ok: false, error: 'sheetId, tabName, rowId 필수' });
    const g = await _ensureEditScope(req, sheetId, tabName); if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    const out = await require('../services/receiptSwap.service').staffAction({ sheetId: String(sheetId), tabName: String(tabName), rowId: String(rowId), action: String(action || ''), reason, actor: _by(req) });
    const { status, ...body } = out;
    res.status(out.ok ? 200 : (status || 409)).json(body);
  } catch (err) { next(err); }
});
// 번호 없는 주문행은 목표 인원 밖의 추가 참여자로 남기지 않고, 작업오더 목표 안의 빈 슬롯으로만 이동한다.
// 대상·빈 슬롯은 서버가 다시 검증하므로 클라이언트가 번호를 지정하거나 이미 채워진 행을 덮을 수 없다.
router.post('/workdesk/assign-unslotted-order', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, rowId, confirm } = req.body || {};
    if (!sheetId || !tabName || !rowId) return res.status(400).json({ ok: false, error: 'sheetId, tabName, rowId 필수' });
    if (confirm !== true) return res.status(400).json({ ok: false, error: 'need_confirm' });
    const out = await svc.assignUnslottedOrderToOpenSlot({ sheetId, tabName, rowId, by: _by(req) });
    const code = out.ok ? 200 : (out.error === 'no_open_slot' ? 409 : 400);
    res.status(code).json(out);
  } catch (err) { next(err); }
});

/* ★★ 번호 정리 **수동 창구는 제거됐다**(사용자 확정 2026-08-23) — 되살리지 말 것.
   번호는 이제 전부 자동으로 매겨진다: 주문이 들어올 때(`sheetlessOrder`)·줄을 내릴 때
   (`_hideParticipantInTx`·`sheetlessLedger`)는 그 자리에서, 놓친 것은 5분 스윕
   (`worktable_renumber_sweep`)이 메운다. 전수 점검 결과 수동 대상이 0건이라 창구만 없앴고,
   서비스(`rowNumbering.service`)는 그 자동 경로가 쓰므로 그대로 있다.
   옛 라우트: POST /worktable/renumber · GET /worktable/renumber-scan · POST /worktable/renumber-all */

// (POST /workdesk/test-auto-delete-cleanup — 8/15 자동 테스트 기록 전용 정리, 운영에 대상 없음 → 2026-09-28 제거 · 결정 186 65번)
/* ── 작업 로그 — 이 작업에 무슨 일이 있었나 (2026-08-23 사용자 확정 ⑥-㉮ 6종 전부) ──
   ★★ **읽기 전용 · 신규 저장소 0** — 이미 쌓이는 기록을 한 타임라인으로 모으기만 한다.
   ★ 게이트는 편집 이력과 **같은 `_ensureEditScope`**(master/admin 전체 · staff 담당 탭 ·
     광고주 차단) — 리뷰어 실명·연락처가 실리므로 열람 범위를 넓히지 않는다.
   ★ gid 는 서버가 `tab_configs` 에서 다시 구한다(낡은 화면이 남의 공고 정원 이력을 보지 않게). */
router.get('/workdesk/activity-log', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, kind, limit, before } = req.query;
    if (!sheetId || !tabName) return res.status(400).json({ ok: false, error: 'sheetId, tabName 필수' });
    const g = await _ensureEditScope(req, sheetId, tabName); if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    let gid = '', workboardId = null;
    try {
      const { rows } = await pool.query(
        'SELECT tab_gid, workboard_id FROM tab_configs WHERE sheet_id=$1 AND tab_name=$2 LIMIT 1', [sheetId, tabName]);
      gid = (rows[0] && rows[0].tab_gid) || '';
      workboardId = (rows[0] && rows[0].workboard_id) || null;
    } catch (_) { /* gid 미상 = 이름 매칭만(fail-soft) */ }
    const { tabActivityLog } = require('../services/tabActivityLog.service');
    res.json(await tabActivityLog({ sheetId, tabName, gid, workboardId, kind, limit, before }));
  } catch (err) { next(err); }
});

// ── 편집 이력(감사) — master/admin 전체 · staff 담당 탭만 ──
// (GET /workdesk/edits · POST /workdesk/add 는 2026-09-28 제거 — 결정 186 6번. 화면 호출 0:
//  편집 이력은 🗒 로그(tabActivityLog)가, 줄 추가는 수동 주문 흐름이 대신한다.)

// ── 커스텀 열(행별 자유메모) + 셀 배경색(migration 080) — master/admin 전체 · staff 담당 탭만 · advertiser 차단. ──
//   시트/write-back 무접촉(Track B 전용 오버레이) — _ensureEditScope 로 편집 스코프와 동일하게 가드.
router.post('/workdesk/custom-column', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, colName } = req.body || {};
    if (!sheetId || !tabName || !colName) return res.status(400).json({ ok: false, error: 'sheetId, tabName, colName 필수' });
    const g = await _ensureEditScope(req, sheetId, tabName); if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    res.json(await svc.addCustomColumn({ sheetId, tabName, colName, by: _by(req) }));
  } catch (err) { next(err); }
});
router.delete('/workdesk/custom-column', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, columnId } = req.body || {};
    if (!sheetId || !tabName || !columnId) return res.status(400).json({ ok: false, error: 'sheetId, tabName, columnId 필수' });
    const g = await _ensureEditScope(req, sheetId, tabName); if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    res.json(await svc.deleteCustomColumn({ sheetId, tabName, columnId }));
  } catch (err) { next(err); }
});
router.post('/workdesk/custom-value', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, rowId, columnId, value } = req.body || {};
    if (!sheetId || !tabName || !rowId || !columnId) return res.status(400).json({ ok: false, error: 'sheetId, tabName, rowId, columnId 필수' });
    const g = await _ensureEditScope(req, sheetId, tabName); if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    res.json(await svc.setCustomColumnValue({ sheetId, tabName, rowId, columnId, value, by: _by(req) }));
  } catch (err) { next(err); }
});
router.post('/workdesk/cell-color', authMiddleware, async (req, res, next) => {
  try {
    const { sheetId, tabName, cells, color } = req.body || {};
    if (!sheetId || !tabName) return res.status(400).json({ ok: false, error: 'sheetId, tabName 필수' });
    const g = await _ensureEditScope(req, sheetId, tabName); if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    res.json(await svc.setCellColors({ sheetId, tabName, cells, color, by: _by(req) }));
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════════════════════
// 리뷰어 비정상 로그(한글 자연어, migration 062) — 리뷰웹시스템[3버전] "리뷰어 로그" 창 + 관리자 중요알림 소스
//   내부인(master/admin/staff) 전용 — advertiser(외부) 차단. via:'intranet' 토큰도 /api/trackb/*
//   격리 범위 안이라 인트라넷 SSO 사용자가 리뷰웹시스템[3버전]에서 바로 열람 가능.
//   확인(resolve)은 서버 상태가 진실원본 — 어느 화면에서 확인해도 전 관리자 화면에서 사라진다.
// ═══════════════════════════════════════════════════════════
// ★ staff(AE) 스코프: 담당 업체(inad_pm) 탭의 로그만 열람 — 전 캠페인 리뷰어 PII 전역 열람 차단
//   (기존 선례와 동일: unseenCounts B2 봉합·advertiser 컬럼 최소화). master/admin은 전체.
async function _logScopeTabs(req) {
  if (_role(req) !== 'staff') return null;             // null = 전체
  const tabs = await svc.scopedActiveTabs({ role: 'staff', staffName: (req.admin && req.admin.name) || '' });
  return (tabs || []).map(t => ({ sheetId: t.sheetId, tabName: t.tabName }));
}

/* ══════════════════════════════════════════════════════════════
   작업오더 · 모집공고 — 리뷰웹시스템[3버전] 상단탭

   ★ **열람은 내부인 전원**(master/admin/staff — 광고주 차단). 작업오더 접수·수정·외부모집 수동제출·
     리뷰어 검색·공고 삭제는 편집 허용 명단(`utils/workdeskEditors.js` canEdit — master·AE staff·명단)만.
     작업오더 접수는 시트/탭을 tab_configs·campaigns 에 등록하는 단일 관문이라 보는 사람 전부에게 열 수 없다.
   ★★ 결정 380(사용자 확정 2026-11-18 · 선택 A): **모집공고** 수정·만들기·게시 상태·보관(+ 플래그·수동확정·
     블로그 승인/반려·취소확정·상품페이지 판독)은 리뷰어·업체를 뺀 **모든 내부 직원** — 판정 단일 출처 =
     `canEditCampaign`(campaignEditorMiddleware). 화면 버튼도 `/perm` 의 같은 판정(canEditCampaign)을 따른다.
   ★ 라우트는 **기존 서비스·핸들러를 그대로 호출**한다(로직 복제 금지) — 여기서는
     Track B 경로로 노출하면서 권한만 다시 씌운다. 리뷰웹시스템[3버전]은 /api/trackb/* 하고만
     통신하고 인트라넷 SSO 토큰도 그 경로로만 격리되기 때문이다.
   ══════════════════════════════════════════════════════════════ */
const wdEditors = require('../utils/workdeskEditors');
const { canEdit, canManageEditors, editorOnlyMiddleware, editorManagerMiddleware,
  canEditCampaign, campaignEditorMiddleware } = wdEditors;

// 이 계정이 편집 가능한지 — AE는 역할로 허용, admin은 기존 명단 판정(서버 게이트가 최종 방어)
router.get('/perm', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    res.json({
      ok: true,
      canEdit: await canEdit(req.admin),
      canEditCampaign: canEditCampaign(req.admin),   // 결정 380 — 모집공고 버튼은 이 값(명단과 무관)
      canManageEditors: canManageEditors(req.admin),
      role: _role(req),
      name: (req.admin && req.admin.name) || '',
    });
  } catch (err) { next(err); }
});

// ── 편집 허용명단 관리 — master/admin/확인된 AE(후보는 인트라넷 직원DB에서 고른다) ──
router.get('/workdesk-editors', authMiddleware, internalMiddleware, editorManagerMiddleware, async (req, res, next) => {
  try { res.json({ ok: true, items: await wdEditors.listEditors() }); } catch (err) { next(err); }
});
router.post('/workdesk-editors', authMiddleware, internalMiddleware, editorManagerMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    const out = await wdEditors.addEditor({ name: b.name, username: b.username, dept: b.dept, by: _by(req) });
    res.status(out.ok ? 200 : 400).json(out);
  } catch (err) { next(err); }
});
router.delete('/workdesk-editors/:id', authMiddleware, internalMiddleware, editorManagerMiddleware, async (req, res, next) => {
  try {
    const out = await wdEditors.removeEditor(req.params.id);
    res.status(out.ok ? 200 : 404).json(out);
  } catch (err) { next(err); }
});

// ── 작업오더 ────────────────────────────────────────────────
router.get('/work-orders/list', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const status = String(req.query.status || '').trim();
    const q = String(req.query.q || '').trim();
    const where = ['deleted_at IS NULL'];
    const params = [];
    if (status) { params.push(status); where.push(`status = $${params.length}`); }
    if (q) {
      params.push('%' + q + '%');
      where.push(`(title ILIKE $${params.length} OR created_by ILIKE $${params.length}`
        + ` OR COALESCE(manager_name,'') ILIKE $${params.length})`);
    }
    const { rows } = await pool.query(
      `SELECT wo.*,
              -- 결정 395: 보관 공고 작업도 담당자 변경 가능(완료만 닫음 — 저장 쪽 _managerEditProtection 과 같은 기준)
              (COALESCE(wo.source_review_order_id, '') <> '' AND wo.status <> 'done') AS manager_edit_capable
         FROM work_orders wo WHERE ${where.join(' AND ')} ORDER BY wo.created_at DESC LIMIT 300`, params);
    // 상태별 건수(배지) — 필터와 무관하게 전체 기준
    const { rows: c } = await pool.query(
      `SELECT status, COUNT(*)::int AS n FROM work_orders WHERE deleted_at IS NULL GROUP BY status`);
    const counts = {};
    for (const r of c) counts[r.status] = r.n;
    const managerRole = ['admin', 'master'].includes(String(req.admin?.role || '')) && await canEdit(req.admin)
      && String(process.env.BIDIR_HARD_OFF || '').trim() !== '1';
    res.json({ ok: true, data: rows.map(row => ({ ...row,
      manager_edit_capable: managerRole && !!row.manager_edit_capable,
      manager_base_version: Number(row.sync_version || 0),
      ..._withBookingSpec(row),
    })), counts, canEdit: await canEdit(req.admin) });
  } catch (err) { next(err); }
});

/** 편집 계열은 기존 라우터 모듈의 핸들러를 그대로 태운다(로직 복제 금지).
 *  ★ 결정 270: 예전 `_delegate` 는 옛 라우터 스택을 **경로 문자열로** 뒤져 마지막 핸들러를 꺼냈다 —
 *    그래서 옛 공개 경로 한 줄만 지워도 서버가 기동 시 throw 했다. 지금은 각 라우터 모듈이 내보내는
 *    `router.handlers.<이름>` 을 직접 가리킨다(옛 공개 경로 유무와 무관). 핸들러 앞의 원래 미들웨어
 *    (authMiddleware 등)는 예전과 똑같이 타지 않는다 — 여기선 Track B 게이트를 이미 통과했다.
 *  ★ 없는 이름이면 모듈 로드 시 바로 throw 한다(fail-closed — 조용히 undefined 핸들러로 뜨지 않게). */
function _handler(routerRef, name) {
  const fn = routerRef && routerRef.handlers && routerRef.handlers[name];
  if (typeof fn !== 'function') throw new Error(`[trackB] 위임 대상 핸들러를 찾지 못함: ${name}`);
  return fn;
}
/* ── 탭 설정(진행방식) 프록시 — 작업 조건 카드의 [현금영수증] 설정 창구 ────────────────
   ★★ 새 저장 경로를 만들지 않는다 — `tab_configs.income_type` 의 writer 는 `POST /api/tab/config`
     한 곳뿐이고, 그 값은 현금영수증 캡처 슬롯 판정(utils/captureSlots)의 규칙 축이다.
     사본을 두면 "작업보드에서 켰는데 리뷰어 화면엔 칸이 안 생긴다"가 된다.
   ★ Track B 경로에 두는 이유 = 인트라넷 SSO 토큰(via:'intranet')은 `/api/tab/*` 에 도달할 수 없다.
   ★ 게이트는 **내부인**(원본은 authMiddleware 만 — 광고주만 좁힌다. 탭 설정은 담당자 업무다). */
const _tabConfigRoutes = require('./tabconfig.routes');
const _tabConfigHandler = _handler(_tabConfigRoutes, 'tabConfigSave');
const { tabConfigWriteScopeMiddleware } = require('../middleware/tabConfigScope.middleware');
router.post('/tab/config', authMiddleware, internalMiddleware, tabConfigWriteScopeMiddleware, (req, res, next) =>
  _tabConfigHandler(req, res, next));

const _orderRoutes = require('./order.routes');
const _acceptHandler = _handler(_orderRoutes, 'orderAdminAccept');
const _statusHandler = _handler(_orderRoutes, 'orderAdminStatus');
const _updateHandler = _handler(_orderRoutes, 'orderAdminUpdate');
const _adminEditHandler = _handler(_orderRoutes, 'orderAdminEdit');
// (🧪 테스트 작업오더 프록시 POST /work-orders/submit 은 2026-09-28 제거 — 결정 186 17번. 연습은 테스트 서버에서.)

router.post('/work-orders/accept', authMiddleware, internalMiddleware, editorOnlyMiddleware, (req, res, next) =>
  _acceptHandler(req, res, next));
router.put('/work-orders/status', authMiddleware, internalMiddleware, editorOnlyMiddleware, (req, res, next) =>
  _statusHandler(req, res, next));
// 공고 저장 직후 work_orders.linked_campaign_id를 기록하는 역연결.
// 리뷰웹시스템[3버전]의 인트라넷 SSO 토큰은 /api/trackb/* 로만 허용되므로,
// 기존 /api/order/admin/update를 직접 호출하면 공고는 생성돼도 링크만 401로 실패했다.
// ★ 결정 380: 명단 밖 직원도 공고를 발행할 수 있으므로, **그 오더로 만든 공고(source_work_order_id = 오더 id)의
//   역연결 한 칸만** 공고 편집 권한으로 연다 — 메모·채팅방 등 다른 칸이 섞이거나, 다른 오더의 공고를 붙이거나,
//   확인 조회가 실패하면 종전 명단 게이트로 넘어간다(fail-closed). 오더당 살아 있는 공고 하나 검사(결정 246)는 핸들러가 그대로 한다.
async function workOrderLinkGate(req, res, next) {
  try { if (await canEdit(req.admin)) return next(); } catch (_) { /* 아래로 */ }
  try {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const keys = Object.keys(b);
    const woId = typeof b.id === 'string' ? b.id.trim() : '';
    const campId = typeof b.linked_campaign_id === 'string' ? b.linked_campaign_id.trim() : '';
    if (canEditCampaign(req.admin) && woId && campId
        && keys.every(k => k === 'id' || k === 'linked_campaign_id')) {
      const { rows } = await pool.query(
        `SELECT 1 AS ok FROM recruit_campaigns WHERE id = $1 AND NULLIF(source_work_order_id, '') = $2 LIMIT 1`,
        [campId, woId]);
      if (rows && rows.length) return next();
    }
  } catch (_) { /* fail-closed — 아래 명단 게이트가 403 */ }
  return editorOnlyMiddleware(req, res, next);
}
router.put('/work-orders/update', authMiddleware, internalMiddleware, workOrderLinkGate, (req, res, next) =>
  _updateHandler(req, res, next));
// 관리자 수동 수정 — 인트라넷 SSO 토큰(via:'intranet')은 /api/order/* 에 도달 불가라 여기로 위임.
// 편집은 접수·상태변경과 같은 2단 권한(내부인 열람 · AE 또는 편집 허용 admin).
router.put('/work-orders/edit', authMiddleware, internalMiddleware, editorOnlyMiddleware, (req, res, next) =>
  _adminEditHandler(req, res, next));

// ── 외부모집 구매양식 수동제출 ──────────────────────────────
//   원본 `/api/manual-order/*` 는 adminOrMaster 전용인데, 인트라넷 SSO 토큰(via:'intranet')은
//   authMiddleware 에서 `/api/trackb/*` 밖으로 나갈 수 없어 **작업보드에서 누르면 403**이었다
//   ("인트라넷 연동 계정은 리뷰웹시스템[3버전](Track B)에서만 사용할 수 있습니다" — 붙여넣은 양식이
//   서버에 닿지도 못하고 화면엔 '분해 실패'로 보인다). ⭐ 별표·설정 탭과 같은 재기준 누락 계열.
//   ★ 권한 = 접수·발행과 같은 2단(내부인 열람 · AE 또는 편집 허용 admin) — 이 창구는 리뷰어 등록·
//     주문 원장 기록·정원 차감·시트 쓰기를 일으키므로 보는 사람 전부에게 열지 않는다.
//   ★ 로직 복제 0 — 기존 핸들러를 그대로 태운다(원본 라우트·게이트는 무변경).
const _moRoutes = require('./manualOrder.routes');
const _moPreview = _handler(_moRoutes, 'manualOrderPreview');
const _moSubmit = _handler(_moRoutes, 'manualOrderSubmit');
const _moReviewerSearch = _handler(_moRoutes, 'manualOrderReviewerSearch');

// ── 사진 빠른 길 일괄 서명(결정 354 보강) ───────────────────────
//   원본 `POST /api/img/sign` 은 인트라넷 SSO 토큰(via:'intranet')이 authMiddleware 에서 403 으로 막혀
//   작업보드 사진이 전부 구글 썸네일로만 떴다(2026-11-09 운영 실측 · 같은 재기준 누락 계열).
//   ★ 로직 복제 0 — 같은 핸들러(허용 목록 통과 번호만 서명). 게이트는 내부인(광고주·리뷰어 토큰은 옛 길 그대로).
router.post('/img/sign', authMiddleware, internalMiddleware, require('./imageEdge.routes').signHandler);

router.post('/manual-order/preview', authMiddleware, internalMiddleware, editorOnlyMiddleware, (req, res, next) =>
  _moPreview(req, res, next));
router.post('/manual-order/submit', authMiddleware, internalMiddleware, editorOnlyMiddleware, (req, res, next) =>
  _moSubmit(req, res, next));
// 결정 349 — 동시진행 직원 대리 묶음 제출 · 수동제출 보통 주문 보완(같은 2단 권한 · 같은 핸들러 위임)
const _moDualSubmit = _handler(_moRoutes, 'manualOrderDualSubmit');
const _moDualComplete = _handler(_moRoutes, 'manualOrderDualComplete');
router.post('/manual-order/dual/submit', authMiddleware, internalMiddleware, editorOnlyMiddleware, (req, res, next) =>
  _moDualSubmit(req, res, next));
router.post('/manual-order/dual/complete', authMiddleware, internalMiddleware, editorOnlyMiddleware, (req, res, next) =>
  _moDualComplete(req, res, next));
// 결정 349 화면 — 보완 대상 목록(이름·전화 뒤 4자리·금액·줄 번호) — 개인정보 통로라 제출과 같은 2단 권한
const _moDualPending = _handler(_moRoutes, 'manualOrderDualPending');
router.get('/manual-order/dual/pending', authMiddleware, internalMiddleware, editorOnlyMiddleware, (req, res, next) =>
  _moDualPending(req, res, next));
// 결정 349 화면 후속 — 보완 목록 줄의 기존 구매캡처 사진(보완 목록에 뜨는 주문만) · 같은 2단 권한
const _moDualCompleteCapture = _handler(_moRoutes, 'manualOrderDualCompleteCapture');
router.get('/manual-order/dual/complete-capture/:orderSubmissionId', authMiddleware, internalMiddleware, editorOnlyMiddleware, (req, res, next) =>
  _moDualCompleteCapture(req, res, next));
// ★ 결정 348 — 줄마다 「기존 리뷰어 고르기」 검색. 리뷰어 이름·뒤 4자리를 보여 주는 개인정보 통로라
//   제출과 **같은 2단 권한**(내부 직원 + 편집 허용 명단)을 건다 — 읽기라고 열람 권한(internal)만 걸지 않는다.
router.get('/manual-order/reviewer-search', authMiddleware, internalMiddleware, editorOnlyMiddleware, (req, res, next) =>
  _moReviewerSearch(req, res, next));

// ── 모집공고 ────────────────────────────────────────────────
//   목록·상세·발행·수정·플래그·삭제·관제 — 전부 기존 campaign 라우트 핸들러에 위임한다.
//   ★ 카드는 프론트에서 **공용 렌더러(campaign-cards.js)** 로 그린다 — 관리자 대시보드와
//     같은 함수라 두 화면이 어긋날 수 없다(사본 금지 규율).
const _campRoutes = require('./campaign.routes');
const _campHandlers = {
  list: _handler(_campRoutes, 'adminList'),
  create: _handler(_campRoutes, 'adminCreate'),
  update: _handler(_campRoutes, 'adminUpdate'),
  flags: _handler(_campRoutes, 'adminFlags'),
  del: _handler(_campRoutes, 'adminDelete'),
  apps: _handler(_campRoutes, 'adminApplications'),
  activityLog: _handler(_campRoutes, 'adminActivityLog'),
  confirm: _handler(_campRoutes, 'adminConfirm'),
  status: _handler(_campRoutes, 'adminStatus'),     // 게시/마감 토글
  preview: _handler(_campRoutes, 'adminPreview'),   // 리뷰어 화면 미리보기
  detail: _handler(_campRoutes, 'detail'),                  // 수정 모달 프리필(관리자 = 전체 행)
  dismiss: _handler(_campRoutes, 'adminDismiss'),
  blogApprove: _handler(_campRoutes, 'adminBlogApprove'),   // 127 블로그 승인
  blogReject: _handler(_campRoutes, 'adminBlogReject'),     // 127 블로그 반려
  blogGrade: _handler(_campRoutes, 'adminBlogGrade'),       // 508 블로그 블덱스 등급 기록(승인과 같은 게이트)
  blogPurchaseDate: _handler(_campRoutes, 'adminBlogPurchaseDate'),       // 509 블로그 승인 뒤 구매 날짜 변경(승인과 같은 게이트)
  blogApprovalCancel: _handler(_campRoutes, 'adminBlogApprovalCancel'),   // 509 블로그 승인 취소(승인과 같은 게이트)
  archive: _handler(_campRoutes, 'adminArchive'),           // 130 보관/보관 해제
  optionMerge: _handler(_campRoutes, 'adminOptionMerge'), // 갈라진 선택지 합치기(이름 바꾸기 이전분)
  receiptEdit: _handler(_campRoutes, 'adminReceiptEdit'),   // ★ 결정 459 — 영수증 붙이기·빼기 반영(관리자 공고 수정 창)
  receiptImage: _handler(_campRoutes, 'adminReceiptImage'), // ★ 결정 459 — 영수증 썸네일(번호로 가리킴)
};
router.get('/campaigns/list', authMiddleware, internalMiddleware, async (req, res, next) => {
  // 편집 가능 여부를 함께 실어 준다 — 프론트가 버튼 노출을 정한다(서버 게이트가 최종 방어)
  //   canEdit = 명단 판정(종전 · 오더·수동제출) / canEditCampaign = 공고 판정(결정 380 · 내부 직원 전원)
  const _json = res.json.bind(res);
  try {
    const ce = await canEdit(req.admin);
    const cc = canEditCampaign(req.admin);
    res.json = (body) => _json(body && typeof body === 'object' ? { ...body, canEdit: ce, canEditCampaign: cc } : body);
  } catch (_) { /* 판정 실패는 canEdit 미표기 → 프론트는 읽기 전용으로 취급 */ }
  return _campHandlers.list(req, res, next);
});
router.get('/campaigns/:id/applications', authMiddleware, internalMiddleware, (req, res, next) =>
  _campHandlers.apps(req, res, next));
router.get('/campaigns/:id/activity-log', authMiddleware, internalMiddleware, (req, res, next) =>
  _campHandlers.activityLog(req, res, next));
/* 공고 상세(수정 모달 프리필) — 원본은 **무인증 공개** `GET /api/campaign/:id` 라 인트라넷 SSO 토큰으로
   불러도 401 이 아니라 **공개 화이트리스트 뷰**가 온다(토큰이 무시되므로). 그러면 수정 모달이 조용히
   빈 칸으로 열려 "저장했더니 값이 날아간" 것처럼 보인다. 여기서는 authMiddleware 를 태워 `req.admin` 을
   세운 뒤 같은 핸들러에 위임하므로 내부인은 **전체 행**을 받는다. */
/* ★★ 편집 권한자에게는 **전체 편집 페이로드**(전체 행 + 원본 옵션 + 리뷰비 구간)를 준다.
   원본 핸들러는 JWT role 이 admin/master 일 때만 전체 행을 주는데, `staff`(AE)도 편집한다.
   AE가 공개 화이트리스트 뷰를 받으면 **수정은 되면서** 폼이
   work_detail·연결탭·정원·옵션을 빈 기본값으로 채우고, 저장하면 기존 설정이 조용히
   지워진다(0·빈값·options:[]). 그래서 공고를 고칠 수 있으면(canEditCampaign — 결정 380) 신뢰 플래그를 세워 위임한다.
   ★ 판정 실패는 공개 뷰(fail-closed) — 모르면 더 주지 않는다. 편집은 서버 게이트가 막는다. */
// 공고 편집 상품 카드 「쇼핑몰에서 가져오기」(결정 277) — 확장 프로그램이 읽은 상품페이지 글 → AI 판독 결과(저장 없음).
//   공고를 고칠 수 있는 사람만(공고 편집 게이트와 같다 — 결정 380). 받은 글은 저장·로그하지 않는다. 원본 = 인트라넷 product-page-reader.
router.post('/campaigns/product-page/extract', authMiddleware, internalMiddleware, campaignEditorMiddleware, productPageLimiter, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const out = await require('../services/productPageReader.service').extractProductPage(req.body);
    return res.status(out.status).json(out.body);
  } catch (e) {
    logger.warn(`[product-page] 판독 실패: ${String(e && e.name || 'Error')}`);
    return res.status(500).json({ ok: false, error: '상품페이지를 읽지 못했습니다. 잠시 뒤 다시 시도해 주세요.' });
  }
});
router.get('/campaigns/:id', authMiddleware, internalMiddleware, async (req, res, next) => {
  try { if (canEditCampaign(req.admin)) req._trustedAdminView = true; } catch (_) { /* 공개 뷰로 수렴 */ }
  return _campHandlers.detail(req, res, next);
});
router.post('/campaigns/create', authMiddleware, internalMiddleware, campaignEditorMiddleware, (req, res, next) =>
  _campHandlers.create(req, res, next));
router.put('/campaigns/:id', authMiddleware, internalMiddleware, campaignEditorMiddleware, (req, res, next) =>
  _campHandlers.update(req, res, next));
/* ★★★ 결정 459 — 관리자 공고 수정 창(워크데스크 모달)의 영수증 사진 칸. 이 창은 `CAMPAIGN_ADMIN_API=/api/trackb/campaigns` 로 열린다 — 같은 핸들러를 이름으로 부른다(사본 0).
   · 반영·썸네일 = **관리자(master·admin)만**(직원은 칸을 보기만 — 서버가 상세 응답 admin_edit 로 알린다). 올리기는 아래 프록시(직원도 · 올리기만).
   · 반영은 되돌릴 수 없는 일이라 결정 380 의 「직원 전원」 편집 게이트보다 좁게 둔다(원본 `/api/campaign/admin/*` 와 같은 게이트). */
router.post('/campaigns/:id/receipts', authMiddleware, adminOrMasterMiddleware, (req, res, next) =>
  _campHandlers.receiptEdit(req, res, next));
router.get('/campaigns/:id/receipt-image', authMiddleware, adminOrMasterMiddleware, (req, res, next) =>
  _campHandlers.receiptImage(req, res, next));
/* 영수증 사진 올리기 프록시 — 인트라넷 SSO 토큰(via:'intranet')은 `/api/order/*` 에 직접 못 와서(그 입구가 SSO 토큰을 거절한다) 워크데스크에서는 올릴 수 없었다.
   ★ 로그인 확인(authMiddleware) + 내부 직원 + 편집 가능한 로그인 토큰을 여기서 마치고, 서버 안에서만 표시(`_trackbReceiptUploader`)를 붙여 같은 핸들러를 부른다 — 올리기 규칙(비공개 · 목록 기록 · 형식)은 원본 한 곳.
   ★ 공개 안내 사진 통로(guide-image)가 아니다(결정 420). */
router.post('/receipt-review-image', authMiddleware, internalMiddleware, campaignEditorMiddleware, (req, res, next) => {
  Object.defineProperty(req, '_trackbReceiptUploader', { value: true, enumerable: false, configurable: true });
  return _handler(_orderRoutes, 'receiptReviewImageUpload')(req, res, next);
});
router.post('/campaigns/:id/flags', authMiddleware, internalMiddleware, campaignEditorMiddleware, (req, res, next) =>
  _campHandlers.flags(req, res, next));
// 갈라진 선택지 합치기 — 참여 기록을 옮기고 마감 행을 지우는 데이터 정리라 관리자 전용(원본과 같은 게이트).
router.post('/campaigns/:id/options/merge', authMiddleware, adminOrMasterMiddleware, (req, res, next) =>
  _campHandlers.optionMerge(req, res, next));
// ★ 삭제는 되돌릴 수 없어 결정 380 범위 밖 — 종전 명단 게이트 그대로(작업보드 모집공고 탭에는 삭제 버튼이 없다).
router.delete('/campaigns/:id', authMiddleware, internalMiddleware, editorOnlyMiddleware, (req, res, next) =>
  _campHandlers.del(req, res, next));
router.post('/campaigns/:id/confirm', authMiddleware, internalMiddleware, campaignEditorMiddleware, (req, res, next) =>
  _campHandlers.confirm(req, res, next));
router.put('/campaigns/:id/status', authMiddleware, internalMiddleware, campaignEditorMiddleware, (req, res, next) =>
  _campHandlers.status(req, res, next));
// ★ 결정 551 — 게시 전 쿠팡 가격 확인(하루 한 번). 게시 상태와 같은 게이트 · 상태 라우트는 막지 않는다(화면이 이어 부른다).
router.get('/campaigns/:id/price-check', authMiddleware, internalMiddleware, campaignEditorMiddleware, async (req, res, next) => {
  try {
    const out = await require('../services/campaignPublishPriceCheck.service').getPriceCheck({ campaignId: req.params.id });
    res.status(out.status).json(out.body);
  } catch (err) { next(err); }
});
router.post('/campaigns/:id/price-check', authMiddleware, internalMiddleware, campaignEditorMiddleware, async (req, res, next) => {
  try {
    const out = await require('../services/campaignPublishPriceCheck.service')
      .answerPriceCheck({ campaignId: req.params.id, body: req.body, by: _by(req) });
    res.status(out.status).json(out.body);
  } catch (err) { next(err); }
});
router.get('/campaigns/:id/preview', authMiddleware, internalMiddleware, (req, res, next) =>
  _campHandlers.preview(req, res, next));
router.post('/campaigns/:id/dismiss', authMiddleware, internalMiddleware, campaignEditorMiddleware, (req, res, next) =>
  _campHandlers.dismiss(req, res, next));
// 127 블로그 승인제 — 승인/반려는 수동확정(confirm)과 같은 공고 편집 게이트(결정 380 — 내부 직원 전원).
router.post('/campaigns/:id/blog-approve', authMiddleware, internalMiddleware, campaignEditorMiddleware, (req, res, next) =>
  _campHandlers.blogApprove(req, res, next));
router.post('/campaigns/:id/blog-reject', authMiddleware, internalMiddleware, campaignEditorMiddleware, (req, res, next) =>
  _campHandlers.blogReject(req, res, next));
// 508 승인 큐의 블덱스 등급 기록 — 승인·반려와 같은 게이트(내부 직원 전원). 빠뜨리면 AE 는 버튼은 보이는데 403(막다른 길).
router.post('/campaigns/:id/blog-grade', authMiddleware, internalMiddleware, campaignEditorMiddleware, (req, res, next) =>
  _campHandlers.blogGrade(req, res, next));
router.post('/campaigns/:id/blog-purchase-date', authMiddleware, internalMiddleware, campaignEditorMiddleware, (req, res, next) =>
  _campHandlers.blogPurchaseDate(req, res, next));   // ★ 결정 509 — 승인 뒤 구매 날짜 변경(승인과 같은 게이트 — AE 막다른 길 금지)
router.post('/campaigns/:id/blog-approval-cancel', authMiddleware, internalMiddleware, campaignEditorMiddleware, (req, res, next) =>
  _campHandlers.blogApprovalCancel(req, res, next));   // ★ 결정 509 — 승인 취소(승인과 같은 게이트)
/* 130 보관/보관 해제 — **게시 토글·발행과 같은 공고 편집 게이트**(결정 380 — 리뷰어·업체를 뺀 내부 직원 전원).
   ★ 원본(`/api/campaign/admin/:id/archive`)은 adminOrMaster 이므로 이 경로가 더 넓다 —
     같은 파일의 status·create 프록시가 이미 그 계약이고, 보관은 **되돌릴 수 있고** 살아 있는 참여가
     있으면 서비스가 거부한다(fail-closed). 관리자 대시보드는 종전 adminOrMaster 경로를 쓴다. */
router.post('/campaigns/:id/archive', authMiddleware, internalMiddleware, campaignEditorMiddleware, (req, res, next) =>
  _campHandlers.archive(req, res, next));

// ── 날짜별 모집인원 조절 + 차수(095) ─────────────────────────
//   경로는 재기준 없이 양쪽 호스트 공용(리뷰어 게이트와 같은 판단): admin_token(관리자 대시보드)도
//   인트라넷 SSO admin 토큰(리뷰웹시스템[3버전])도 /api/trackb/* 에 그대로 닿는다.
//   전부 내부 담당자(master/admin/staff) — 사용자 확정(2026-08)으로 AE(staff)도 정원·총량을 조절한다(광고주는 차단).
//   스코프 토큰(via:'reviewer_campaign')은 authMiddleware 격리로 도달 자체가 불가.
function _cdpNotReady(res, err) {
  if (err && err.code === '42P01') {
    res.json({ ok: false, code: 'not_ready', error: '모집인원 조절 준비 전입니다(migration 095 미적용) — 배포 완료 후 다시 시도해주세요.' });
    return true;
  }
  return false;
}
function _cdpFail(res, err) {
  // 서비스가 code 를 실은 검증/게이트 오류는 400대로 — errorHandler 마스킹(500 위장) 방지.
  const codes = {
    // schedule_driven·schedule_unknown 은 시트 일정 공고 조절 허용(2026-08-07) 이후 savePlans 에서
    // 던지지 않는다 — 매핑만 남겨 둔다(다른 경로가 되살릴 때 500 위장되지 않게).
    not_found: 404, not_participation: 400, schedule_driven: 409, schedule_unknown: 503,
    empty: 400, too_many: 400, bad_date: 400, past_date: 400, bad_count: 400, dup_date: 400,
    below_used: 422, no_round: 400, below_confirmed: 422,
    over_total: 422,   // 총 모집 인원을 넘는 조절(사용자 확정 2026-08-19 — 조절은 총량 안에서만)
    quota_unknown: 503, // 연결 주문 원장을 모르면 증원만 중단(축소·해제는 서비스에서 허용)
    bad_carry: 400, carry_not_hold: 400,   // 098: 이월 반영 검증
    carry_stale: 409, carry_unknown: 503,  // 098: 잔량 경합·조회 실패(fail-closed — 코드리뷰 M2)
    worktable_slots_shortage: 409,
    worktable_default_missing: 409,
    worktable_projection_failed: 503,
    // 무시트 원장 전용 조작이 전환 전 대상에 닿으면 500으로 숨기지 말고 전환 상태를 안내한다.
    not_sheetless: 409,
    stale_client: 409,   // 배포 전 열어 둔 옛 조절 창의 여러 날 저장 — 새로고침 요청
    // ★ 결정 228: 순차진행 일정표 공고의 날짜별 인원 — 늘리기·상품 없는 날 막음 / 줄이기는 두 번 확인 뒤(confirmReduce)
    sequential_over: 422, sequential_no_product: 422, sequential_reduce_needs_confirm: 409,
    recruit_quota_qna_locked: 409,   // 결정 321: Q&A 자리표 탭은 접수 뒤 건수를 바꾸지 않는다(일정 끝 추가 모집으로)
    recruit_quota_booking_locked: 409,   // 결정 407: 예약리뷰 날짜별 인원은 업체가 정한 값 — 접수 뒤 건수를 바꾸지 않는다
    recruit_quota_receipt_locked: 409,   // 결정 420: 영수증리뷰 모집 인원 = 붙인 영수증 장수 — 접수 뒤 건수를 바꾸지 않는다
    // ★ 결정 379: Q&A 공고 — 날짜별 인원 저장 막음 · 조절 창 빈 자리 옮기기(qnaSlots.moveQnaSlots)
    qna_plan_set: 409,
    qna_move_stale: 409, qna_move_bad: 400, qna_move_empty: 400, qna_move_past: 422, qna_move_closed_day: 422,
    qna_move_today: 422, qna_move_no_room: 422, not_qna: 400, not_active: 409, changed: 409,
    qna_move_before_start: 422, qna_move_capacity_unknown: 409, qna_move_too_big: 400,   // PR #1839 리뷰 반영(Codex P2)
  };
  if (err && err.code && codes[err.code]) {
    res.status(codes[err.code]).json({ ok: false, code: err.code, error: err.message, ...(err.floor != null ? { floor: err.floor } : {}),
      ...(Array.isArray(err.reduce) ? { reduce: err.reduce } : {}) });
    return true;
  }
  return false;
}
/* (쉬는 날 시스템 인원 정리 POST /settings/closed-day-plan-cleanup — 운영 대상 0건·원인 수정 완료, 2026-09-28 제거 · 결정 186 61번) */
/* 시스템이 옮겨 적은 날짜별 계획 정리(결정 182 4단계 · 1회성 정리 도구).
   ★ 미리보기 기본(confirm!==true = 쓰기 0) · 내일 이후만 · 사람이 정한 값·오더 휴무일은 대상이 아니다 · 지운 값은 이력에.
   body: { confirm?, kinds?: ['worktable'|'rowDelete'], campaignIds?: [] } · ★ adminOrMaster — 여러 공고 일정을 한 번에 바꾼다. */
router.post('/settings/system-plan-cleanup', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    const { cleanupSystemPlans } = require('../services/systemPlanCleanup.service');
    res.json(await cleanupSystemPlans({ confirm: b.confirm === true, by: _by(req),
      kinds: Array.isArray(b.kinds) ? b.kinds.map(String) : undefined,
      campaignIds: Array.isArray(b.campaignIds) ? b.campaignIds.map(String).slice(0, 500) : undefined }));
  } catch (err) { if (!_cdpNotReady(res, err)) next(err); }
});
// ★★ 어제 모집 부족 인원 처리 팝업(사용자 확정 2026-10-02, migration 173·174) — 공고 담당자 + 작업오더 보낸 AE.
//   목록은 읽기 전용, 반영은 [📅 인원]과 같은 저장 경로(savePlans)를 탄다. 광고주·리뷰어 차단(internal).
router.get('/shortage-prompts', authMiddleware, internalMiddleware, async (req, res) => {
  try {
    const out = await require('../services/campaignShortage.service').listShortages(req.admin);
    res.json(out);
  } catch (e) {
    logger.warn('[shortage-prompts] 조회 실패(팝업 미표시): ' + e.message);
    res.json({ ok: false, items: [], error: '부족 인원 조회에 실패했습니다.' });
  }
});
router.post('/shortage-prompts/apply', authMiddleware, internalMiddleware, async (req, res) => {
  try {
    const out = await require('../services/campaignShortage.service').applyDecisions(req.admin, (req.body || {}).decisions, { date: (req.body || {}).date });
    res.json(out);
  } catch (e) {
    const status = ['empty', 'too_many', 'day_changed'].includes(e.code) ? 400 : 500;
    if (status === 500) logger.warn('[shortage-prompts/apply] 실패: ' + e.message);
    res.status(status).json({ ok: false, code: e.code || null, error: status === 400 ? e.message : '반영에 실패했습니다: ' + e.message });
  }
});

// ★★ 결정 227 — 공고 총원 ↔ 상품별 남은 자리 합 어긋남. 작업보드를 열 때마다 화면이 묻고, 어긋났으면 팝업으로 알린다
//   (사용자 확정 2026-10-12: 화면에 상시 줄을 차지하지 않는다). 내부 직원만(광고주·리뷰어 차단). 실패 = 팝업 미표시(fail-soft).
router.get('/campaigns/:id/quota-balance', authMiddleware, internalMiddleware, async (req, res) => {
  try {
    const quotaBalance = await require('../services/campaignQuotaBalance.service').loadQuotaBalance(pool, String(req.params.id));
    res.json({ ok: true, quotaBalance });
  } catch (e) {
    logger.warn('[quota-balance] 조회 실패(팝업 미표시): ' + e.message);
    res.json({ ok: false, quotaBalance: null });
  }
});
// ★★ 결정 228 — 순차진행 공고의 「정규 일정 끝」 팝업(공고 담당자 + 작업오더 보낸 AE). 목록은 읽기 전용,
//   [추가 모집] = 일정표에 이어 붙이기 기록 · [그대로 끝내기] = 공고 마감. 내부 직원만. 조회 실패 = 팝업 미표시.
router.get('/sequential-end-prompts', authMiddleware, internalMiddleware, async (req, res) => {
  try {
    res.json(await require('../services/campaignSequentialEnd.service').listSequentialEnds(req.admin));
  } catch (e) {
    logger.warn('[sequential-end-prompts] 조회 실패(팝업 미표시): ' + e.message);
    res.json({ ok: false, items: [], error: '정규 일정 끝 조회에 실패했습니다.' });
  }
});
router.post('/sequential-end-prompts/apply', authMiddleware, internalMiddleware, async (req, res) => {
  try {
    res.json(await require('../services/campaignSequentialEnd.service').applySequentialEnds(req.admin, (req.body || {}).decisions));
  } catch (e) {
    const status = ['empty', 'too_many'].includes(e.code) ? 400 : 500;
    if (status === 500) logger.warn('[sequential-end-prompts/apply] 실패: ' + e.message);
    res.status(status).json({ ok: false, code: e.code || null, error: status === 400 ? e.message : '반영에 실패했습니다: ' + e.message });
  }
});

/* ══ 결정 229 — 상품 품절 일시 멈춤 · 관리자 전원 품절 알림 ══════════════════════════════════════
   ★ 내부 직원(마스터·관리자·AE) 전원 — 사용자 확정("리뷰어를 제외한 관리자들 전체"). 광고주·리뷰어는 닿지 않는다.
   ★ 판정·쓰기는 전부 campaignOptionPause.service(단일 출처) — 화면은 그리기와 누른 것 전달만. */
router.get('/option-alerts', authMiddleware, internalMiddleware, async (req, res) => {
  try {
    res.json(await require('../services/campaignOptionPause.service').listOpenAlerts());
  } catch (e) {
    logger.warn('[option-alerts] 조회 실패(팝업 미표시): ' + e.message);
    res.json({ ok: false, items: [], error: '품절 알림 조회에 실패했습니다.' });
  }
});
router.post('/option-alerts/:id/resolve', authMiddleware, internalMiddleware, async (req, res) => {
  try {
    const out = await require('../services/campaignOptionPause.service')
      .resolveAlert({ id: req.params.id, action: String((req.body || {}).action || ''), by: _by(req) });
    res.status(out.ok ? 200 : (out.code || 400)).json(out);
  } catch (e) {
    logger.warn('[option-alerts/resolve] 실패: ' + e.message);
    res.status(500).json({ ok: false, error: '처리하지 못했습니다. 잠시 후 다시 시도해주세요.' });
  }
});
router.post('/campaigns/:id/option-pause', authMiddleware, internalMiddleware, async (req, res) => {
  try {
    const b = req.body || {};
    const out = await require('../services/campaignOptionPause.service')
      .setOptionPaused({ campaignId: String(req.params.id), optKey: b.optKey, op: b.paused === true ? 'pause' : (b.paused === false ? 'resume' : ''),
        whole: b.whole === true,   // 결정 259: 공고 전체(상품을 나누지 않은 공고) — 명시했을 때만
        by: _by(req) });
    res.status(out.ok ? 200 : (out.code || 400)).json(out);
  } catch (e) {
    logger.warn('[option-pause] 실패: ' + e.message);
    res.status(500).json({ ok: false, error: '처리하지 못했습니다. 잠시 후 다시 시도해주세요.' });
  }
});

/* ══ 결정 266 — 리뷰어 가격 신고 · 관리자 전원 팝업 · 금액 수정 이력 ═══════════════════════════════
   ★ 품절 알림과 같은 대상(내부 직원 전원 — 사용자 확정 "관리자가 수정") · 광고주·리뷰어는 닿지 않는다.
   ★ 판정·쓰기는 전부 campaignPriceReport.service(단일 출처) — 화면은 그리기와 누른 것 전달만. */
router.get('/price-alerts', authMiddleware, internalMiddleware, async (req, res) => {
  try {
    res.json(await require('../services/campaignPriceReport.service').listOpenAlerts());
  } catch (e) {
    logger.warn('[price-alerts] 조회 실패(팝업 미표시): ' + e.message);
    res.json({ ok: false, items: [], error: '가격 신고 알림 조회에 실패했습니다.' });
  }
});
router.post('/price-alerts/:id/resolve', authMiddleware, internalMiddleware, async (req, res) => {
  try {
    const b = req.body || {};
    const out = await require('../services/campaignPriceReport.service')
      .resolveAlert({ id: req.params.id, action: String(b.action || ''), amount: b.amount, by: _by(req) });
    res.status(out.ok ? 200 : (out.code || 400)).json(out);
  } catch (e) {
    logger.warn('[price-alerts/resolve] 실패: ' + e.message);
    res.status(500).json({ ok: false, error: '처리하지 못했습니다. 잠시 후 다시 시도해주세요.' });
  }
});

/* ★★ 결정 485(사용자 확정 Q6) — 영수증리뷰 공고의 날짜별 인원은 **참여 일정(receipt.schedule · 인트라넷 리뷰오더)이 정한다** — 이 조절 창(날짜별 계획·차수·상품 일건수)은 영수증 판정이 읽지 않아
   「저장했는데 효과 없음」 막다른 길이 된다 → 열기·미리보기·저장·상품 일건수를 모두 같은 문장으로 거절한다(쓰기 0). 판정 = receiptPool.service.isReceiptPoolCampaign 하나(조회 실패 = 영수증 취급 = 막음).
   ★ 다른 종류 공고는 이 줄을 지나도 아무것도 달라지지 않는다(false). */
async function _receiptPlanLocked(req, res) {
  let locked = false;
  try { locked = await require('../services/receiptPool.service').isReceiptPoolCampaign(String(req.params.id)); } catch (_) { locked = true; }
  if (!locked) return false;
  res.status(409).json({ ok: false, code: 'plan_receipt_locked', error: '영수증리뷰는 날짜별 참여 건수를 일정으로 정해요 — 일정은 인트라넷 리뷰오더에서 고쳐 주세요. 이 창에서는 바꿀 수 없어요.' });
  return true;
}
router.get('/campaigns/:id/daily-plan', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    if (await _receiptPlanLocked(req, res)) return;
    const { getPlanOverview } = require('../services/campaignPlan.service');
    res.json({ ok: true, ...(await getPlanOverview(String(req.params.id), { admin: req.admin })) });
  } catch (err) { if (!_cdpNotReady(res, err) && !_cdpFail(res, err)) next(err); }
});
router.post('/campaigns/:id/daily-plan', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    if (await _receiptPlanLocked(req, res)) return;
    const { savePlans, getPlanOverview } = require('../services/campaignPlan.service');
    const campaignId = String(req.params.id);
    const out = await savePlans(campaignId, req.body, _by(req));
    res.json({ ok: true, ...out, ...(await getPlanOverview(campaignId, { admin: req.admin })) });
  } catch (err) { if (!_cdpNotReady(res, err) && !_cdpFail(res, err)) next(err); }
});
/* 결정 379 — Q&A 공고 조절 창의 빈 자리 옮기기([−]/[＋] → [확정 저장]). 권한 = 조절 창 저장과 같은 내부 직원(internalMiddleware).
   판정·쓰기는 qnaSlots.moveQnaSlots 한 곳 · 응답에 조절 창 자료를 함께 싣는다(다시 읽기가 실패해도 반영은 됐다 — reload 로 알린다). */
router.post('/campaigns/:id/qna-move', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const campaignId = String(req.params.id);
    const b = req.body || {};
    const out = await require('../services/qnaSlots.service')
      .moveQnaSlots({ campaignId, days: b.days, total: b.total, actor: _by(req) });
    let ov = null;
    try { ov = await require('../services/campaignPlan.service').getPlanOverview(campaignId, { admin: req.admin }); }
    catch (e) { logger.warn(`[qna-move] 반영 뒤 다시 읽기 실패 camp=${campaignId}: ${e.message}`); }
    res.json({ ...(ov || {}), ...out, ok: true, reload: !ov });
  } catch (err) { if (!_cdpNotReady(res, err) && !_cdpFail(res, err)) next(err); }
});
/* 저장하지 않고 날짜별 예상 인원을 다시 계산(결정 182 — 조절 창이 바꾸는 즉시 보여준다). 쓰기 0건. */
router.post('/campaigns/:id/daily-plan/preview', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    if (await _receiptPlanLocked(req, res)) return;
    const { previewPlanProjection } = require('../services/campaignPlan.service');
    res.json({ ok: true, ...(await previewPlanProjection(String(req.params.id), req.body)) });
  } catch (err) { if (!_cdpNotReady(res, err) && !_cdpFail(res, err)) next(err); }
});
/* 결정 343 — 조절 창의 [상품 일건수 바꾸기] 팝업. 상품 일건수·공고 기본 일건수·(연결 공고면) 리뷰오더 일 진행 건수를 함께 바꾼다.
   권한 = 조절 창과 같은 내부 직원(사용자 확정 2026-11-06 「A」 — 차수·가격 고치기와 같은 급). 판정·쓰기는 campaignOptionDaily.service 한 곳. */
router.post('/campaigns/:id/option-daily', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    if (await _receiptPlanLocked(req, res)) return;
    const campaignId = String(req.params.id);
    const out = await require('../services/campaignOptionDaily.service')
      .changeOptionDaily({ campaignId, body: req.body, actor: _by(req) });
    if (out.status !== 200) return res.status(out.status).json(out.body);
    // 이미 저장됐다 — 다시 읽기가 실패해도 "실패"로 보이지 않게(화면이 창을 다시 연다)
    let ov = null;
    try { ov = await require('../services/campaignPlan.service').getPlanOverview(campaignId); }
    catch (e) { logger.warn(`[option-daily] 저장 뒤 다시 읽기 실패 camp=${campaignId}: ${e.message}`); }
    res.json({ ...(ov || {}), ...out.body, ok: true, reload: !ov });
  } catch (err) { if (!_cdpNotReady(res, err) && !_cdpFail(res, err)) next(err); }
});
// 공고 설정의 "모집이월 방식"과 [📅 인원] 팝업이 같은 저장값을 쓴다.
// 계획을 바로 펼칠 수 없는 수동 조절 상태에서도 선택을 잃지 않게 별도 저장한다.
router.put('/campaigns/:id/carry-strategy', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const campaignId = String(req.params.id);
    const carryStrategy = String((req.body || {}).carryStrategy || (req.body || {}).carry_strategy || '');
    if (!['next', 'spread', 'extend'].includes(carryStrategy)) {
      return res.status(400).json({ ok: false, code: 'bad_carry_strategy', error: '유효하지 않은 모집이월 방식입니다.' });
    }
    const { rows } = await pool.query(
      `UPDATE recruit_campaigns
          SET carry_strategy = $2, updated_at = NOW()
        WHERE id = $1
      RETURNING carry_strategy`,
      [campaignId, carryStrategy]
    );
    if (!rows.length) return res.status(404).json({ ok: false, code: 'not_found', error: '캠페인을 찾을 수 없습니다.' });
    // 결정 182 — 이월 방식이 바뀌면 날짜별 인원이 바뀐다 → 작업표 빈 줄 날짜도 따라간다(절대 throw 없음).
    const worktableRelay = await require('../services/campaignPlan.service').relayCampaignWorktable(campaignId, { by: _by(req) });
    res.json({ ok: true, carryStrategy: rows[0].carry_strategy, worktableRelay });
  } catch (err) { if (!_cdpNotReady(res, err) && !_cdpFail(res, err)) next(err); }
});
router.post('/campaigns/:id/rounds', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { addRound, getPlanOverview } = require('../services/campaignPlan.service');
    const campaignId = String(req.params.id);
    // ★ 7단계-②(사용자 확정 2026-10-20 ②): 리뷰오더와 맞춰지는 공고는 차수를 쓰지 않는다 — 옵션이 여럿이면 늘린 인원을 어느 옵션에 줄지
    //   정할 근거가 없다. 인원은 공고 창·리뷰오더의 인원 칸에서(오더·작업표 줄과 함께 맞춘다). 연결 판정 실패 = 막음(fail-closed).
    if (await require('../services/campaignSharedSave.service').bidirOrderLinked(campaignId)) {   // 스위치와 상관없이(인원은 공유 칸 · 검토 2026-10-21)
      return res.status(409).json({ ok: false, code: 'rounds_bidir_linked', error: '리뷰오더와 맞춰지는 공고라 차수를 쓰지 않습니다. 모집공고 편집 창이나 리뷰오더에서 인원을 바꿔 주세요.' });
    }
    // ★ 결정 321: Q&A 자리표 탭은 차수로 인원을 바꾸지 않는다 — 날짜별 자리(공개글 날)가 이미 깔렸다. 판정 실패 = 막음.
    if (await require('../services/qnaSlots.service').isQnaCampaign(campaignId)) {
      return res.status(409).json({ ok: false, code: 'rounds_qna_locked', error: 'Q&A 작업은 차수로 인원을 바꾸지 않습니다 — 일정이 끝날 때 「추가 모집」으로 늘려 주세요.' });
    }
    // ★ 결정 407: 예약리뷰도 같다 — 날짜별 인원은 업체가 정한 값이다(차수로 늘리면 날짜 없는 줄이 생긴다). 판정 실패 = 막음.
    if (await require('../services/bookingSlots.service').isBookingCampaign(campaignId)) {
      return res.status(409).json({ ok: false, code: 'rounds_booking_locked', error: '네이버예약리뷰 작업은 차수로 인원을 바꾸지 않습니다 — 날짜별 인원은 업체가 정한 값입니다.' });
    }
    // ★ 결정 420: 영수증리뷰도 같다 — 모집 인원은 붙인 영수증 장수다(차수로 늘리면 영수증 없는 줄이 생긴다). 판정 실패 = 막음.
    if (await require('../services/receiptPool.service').isReceiptPoolCampaign(campaignId)) {
      return res.status(409).json({ ok: false, code: 'rounds_receipt_locked', error: '영수증리뷰 작업은 차수로 인원을 바꾸지 않습니다 — 모집 인원은 붙인 영수증 장수입니다.' });
    }
    const out = await addRound(campaignId, req.body, _by(req));
    /* ★ 7단계 🔴2(2026-10-20): 차수로 총 인원이 바뀌면 관리자 공고 창과 같은 한 곳(syncCampaignRecruitTotal)으로 연결 작업오더의 총모집과
       작업표 줄 수도 맞춘다 — 종전에는 공고 총량만 바뀌고 작업오더·작업표 줄은 옛 인원으로 남았다. 차수는 이미 저장됐으므로 실패는 알리기만 한다. */
    try {
      out.quotaSync = await require('../services/linkedRecruitQuota.service').syncCampaignRecruitTotal({ campaignId, recruitTotal: out.newTotal });
    } catch (e) {
      logger.error(`[trackb/rounds] ${campaignId} 차수 뒤 작업오더 정원 동기화 실패: ${e.message}`);
      out.quotaSyncError = '차수는 저장됐지만 연결 작업오더·작업표 줄 수를 맞추지 못했습니다: ' + e.message;
    }
    // 결정 182 — 총 인원이 바뀌면 날짜별 인원·종료일이 바뀐다 → 작업표 빈 줄 날짜도 따라간다.
    out.worktableRelay = await require('../services/campaignPlan.service').relayCampaignWorktable(campaignId, { by: _by(req) });
    res.json({ ok: true, ...out, ...(await getPlanOverview(campaignId)) });
  } catch (err) { if (!_cdpNotReady(res, err) && !_cdpFail(res, err)) next(err); }
});
router.delete('/campaigns/:id/rounds', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { removeLastRound, getPlanOverview } = require('../services/campaignPlan.service');
    const campaignId = String(req.params.id);
    // ★ 7단계-②(사용자 확정 2026-10-20 ②): 리뷰오더와 맞춰지는 공고는 차수를 쓰지 않는다 — 옵션이 여럿이면 늘린 인원을 어느 옵션에 줄지
    //   정할 근거가 없다. 인원은 공고 창·리뷰오더의 인원 칸에서(오더·작업표 줄과 함께 맞춘다). 연결 판정 실패 = 막음(fail-closed).
    if (await require('../services/campaignSharedSave.service').bidirOrderLinked(campaignId)) {   // 스위치와 상관없이(인원은 공유 칸 · 검토 2026-10-21)
      return res.status(409).json({ ok: false, code: 'rounds_bidir_linked', error: '리뷰오더와 맞춰지는 공고라 차수를 쓰지 않습니다. 모집공고 편집 창이나 리뷰오더에서 인원을 바꿔 주세요.' });
    }
    // ★ 결정 321: Q&A 자리표 탭은 차수로 인원을 바꾸지 않는다 — 날짜별 자리(공개글 날)가 이미 깔렸다. 판정 실패 = 막음.
    if (await require('../services/qnaSlots.service').isQnaCampaign(campaignId)) {
      return res.status(409).json({ ok: false, code: 'rounds_qna_locked', error: 'Q&A 작업은 차수로 인원을 바꾸지 않습니다 — 일정이 끝날 때 「추가 모집」으로 늘려 주세요.' });
    }
    // ★ 결정 407: 예약리뷰도 같다 — 날짜별 인원은 업체가 정한 값이다(차수로 늘리면 날짜 없는 줄이 생긴다). 판정 실패 = 막음.
    if (await require('../services/bookingSlots.service').isBookingCampaign(campaignId)) {
      return res.status(409).json({ ok: false, code: 'rounds_booking_locked', error: '네이버예약리뷰 작업은 차수로 인원을 바꾸지 않습니다 — 날짜별 인원은 업체가 정한 값입니다.' });
    }
    // ★ 결정 420: 영수증리뷰도 같다 — 모집 인원은 붙인 영수증 장수다(차수로 늘리면 영수증 없는 줄이 생긴다). 판정 실패 = 막음.
    if (await require('../services/receiptPool.service').isReceiptPoolCampaign(campaignId)) {
      return res.status(409).json({ ok: false, code: 'rounds_receipt_locked', error: '영수증리뷰 작업은 차수로 인원을 바꾸지 않습니다 — 모집 인원은 붙인 영수증 장수입니다.' });
    }
    const out = await removeLastRound(campaignId, _by(req));
    /* ★ 7단계 🔴2(2026-10-20): 차수로 총 인원이 바뀌면 관리자 공고 창과 같은 한 곳(syncCampaignRecruitTotal)으로 연결 작업오더의 총모집과
       작업표 줄 수도 맞춘다 — 종전에는 공고 총량만 바뀌고 작업오더·작업표 줄은 옛 인원으로 남았다. 차수는 이미 저장됐으므로 실패는 알리기만 한다. */
    try {
      out.quotaSync = await require('../services/linkedRecruitQuota.service').syncCampaignRecruitTotal({ campaignId, recruitTotal: out.newTotal });
    } catch (e) {
      logger.error(`[trackb/rounds] ${campaignId} 차수 뒤 작업오더 정원 동기화 실패: ${e.message}`);
      out.quotaSyncError = '차수는 저장됐지만 연결 작업오더·작업표 줄 수를 맞추지 못했습니다: ' + e.message;
    }
    // 결정 182 — 총 인원이 바뀌면 날짜별 인원·종료일이 바뀐다 → 작업표 빈 줄 날짜도 따라간다.
    out.worktableRelay = await require('../services/campaignPlan.service').relayCampaignWorktable(campaignId, { by: _by(req) });
    res.json({ ok: true, ...out, ...(await getPlanOverview(campaignId)) });
  } catch (err) { if (!_cdpNotReady(res, err) && !_cdpFail(res, err)) next(err); }
});

/* ══════════════════════════════════════════════════════════════
   리뷰이미지 교체요청 — 리뷰웹시스템[3버전] 전용 탭 + C/S 대화창 카드

   ★ **AE(staff)도 담당 탭만** 처리할 수 있다(사용자 확정) — C/S 문의 탭은 여전히
     master/admin 전용이므로, AE 는 문의 본문을 보지 못한 채 이 경로로만 교체요청을 처리한다.
   ★ 로직 복제 0: 목록·승인·반려는 기존 reviewEdit 핸들러에 위임한다.
     승인은 Drive 파일 이동·review_index 갱신·C/S 자동통지까지 하는 무거운 흐름이라
     사본을 만들면 두 화면의 결과가 갈라진다.
   ★ 스코프는 두 겹: 목록은 결과 필터(staff), 승인/반려는 **위임 전에** 대상 행의
     (sheet, tab) 로 canAccessTab — 클라가 보낸 값을 신뢰하지 않는 기존 규율과 같다.
   ══════════════════════════════════════════════════════════════ */
const _reRoutes = require('./reviewEdit.routes');
const _reHandlers = {
  list: _handler(_reRoutes, 'reviewEditList'),
  approve: _handler(_reRoutes, 'reviewEditApprove'),
  reject: _handler(_reRoutes, 'reviewEditReject'),
};

/** 내부인(master/admin/staff)만 — 광고주·리뷰어 차단 */
function _reInternal(req, res, next) {
  const role = _role(req);
  if (role === 'master' || role === 'admin' || role === 'staff') return next();
  return res.status(403).json({ ok: false, error: '권한이 없습니다.' });
}

/** 이 요청 건이 내 스코프인가 — master/admin=전체, staff=담당 탭만.
 *  ★★ 절대 throw 하지 않는다 — Express 4 는 async 핸들러의 rejection 을 잡지 않아
 *    **응답이 영영 나가지 않는다**(클라이언트가 서버 타임아웃까지 대기). 실제 유발 경로:
 *    id 가 UUID 형식이 아니면 `WHERE id = $1` 이 22P02 로 실패한다(review_edit_requests.id 는 UUID).
 *    판정 불가는 전부 **거절**(fail-closed) — 모르면 열지 않는다. */
const _UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function _reCanTouch(req, id) {
  const rid = String(id || '');
  if (!_UUID_RE.test(rid)) return { ok: false, code: 400, error: '요청 id 형식이 올바르지 않습니다.' };
  try {
    const role = _role(req);
    const { rows } = await pool.query(
      'SELECT sheet_id, tab_name FROM review_edit_requests WHERE id = $1', [rid]
    );
    if (!rows.length) return { ok: false, code: 404, error: '요청을 찾을 수 없습니다.' };
    if (role === 'master' || role === 'admin') return { ok: true };
    const okc = await svc.canAccessTab({
      role: 'staff', staffName: req.admin && req.admin.name,
      sheetId: rows[0].sheet_id, tabName: rows[0].tab_name,
    });
    return okc ? { ok: true } : { ok: false, code: 403, error: '담당하지 않은 작업(스코프 밖)' };
  } catch (err) {
    return { ok: false, code: 503, error: '담당 범위를 확인하지 못했습니다. 잠시 후 다시 시도하세요.' };
  }
}

router.get('/review-edit/list', authMiddleware, _reInternal, async (req, res, next) => {
  const role = _role(req);
  if (role === 'master' || role === 'admin') return _reHandlers.list(req, res, next);
  // staff — 기존 핸들러의 결과를 담당 탭으로 거른다(쿼리 복제 없이 스코프만 적용)
  const _json = res.json.bind(res);
  res.json = (body) => {
    if (!body || !Array.isArray(body.requests)) return _json(body);
    // ★ 행마다 canAccessTab 을 부르면 최대 200행 × 2쿼리다 — **서로 다른 (시트,탭)당 1회**로 접는다.
    //   ★ 키를 문자열로 이어 붙였다가 쪼개지 않는다 — 탭명에 구분자가 들어가면 잘못 갈린다
    //     (슬래시양식 주소 병합과 같은 함정). 쌍을 그대로 들고 다닌다.
    const memo = new Map();
    const keyOf = (it) => JSON.stringify([it.sheet_id || it.sheetId, it.tab_name || it.tabName]);
    const uniq = new Map();
    body.requests.forEach((it) => {
      const k = keyOf(it);
      if (!uniq.has(k)) uniq.set(k, { sheetId: it.sheet_id || it.sheetId, tabName: it.tab_name || it.tabName });
    });
    Promise.all([...uniq.entries()].map(async ([k, p]) => {
      memo.set(k, await svc.canAccessTab({
        role: 'staff', staffName: req.admin && req.admin.name, sheetId: p.sheetId, tabName: p.tabName,
      }));
    })).then(() => {
      const keep = body.requests.filter(it => memo.get(keyOf(it)));
      // pendingCount 는 **대기 건수**라는 이름값을 지킨다 — status 필터가 approved 여도
      //   승인 건수를 대기 자리에 넣지 않는다(필드 의미가 어긋나면 나중 소비처가 오해한다).
      const pend = keep.filter(x => (x.status || 'pending') === 'pending').length;
      _json({ ...body, requests: keep, pendingCount: pend, scoped: true });
    }).catch(() => {
      // 스코프 판정 실패 = 넓게 보여주지 않는다(fail-closed)
      _json({ ok: false, error: '담당 범위를 확인하지 못했습니다.' });
    });
    return res;   // 원본 res.json 은 this 를 돌려준다 — 체이닝이 조용히 깨지지 않게
  };
  return _reHandlers.list(req, res, next);
});
router.post('/review-edit/approve', authMiddleware, _reInternal, async (req, res, next) => {
  const g = await _reCanTouch(req, (req.body || {}).id);
  if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
  return _reHandlers.approve(req, res, next);
});
router.post('/review-edit/reject', authMiddleware, _reInternal, async (req, res, next) => {
  const g = await _reCanTouch(req, (req.body || {}).id);
  if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
  return _reHandlers.reject(req, res, next);
});

/* ══════════════════════════════════════════════════════════════
   리뷰검수 — 리뷰웹시스템[3버전] 상단탭 (M3)

   ★ 권한은 **이미지 교체요청 탭과 같다**(`_reInternal`): master/admin 전체,
     staff(AE)는 담당 탭만, 광고주 차단. 검수 근거에 리뷰어 실명과 **리뷰 본문 OCR**이
     실려 광고주에게 열 수 있는 데이터가 아니다(등록리뷰어DB와 같은 판단).
   ★ Track B 경로에 두는 이유 = 인트라넷 SSO 토큰(via:'intranet')은 `/api/trackb/*` 로만
     격리돼 있어, 다른 마운트에 두면 SSO 관리자가 아예 못 쓴다.
   ══════════════════════════════════════════════════════════════ */
const _inspectSvc = require('../services/reviewInspect.service');

/** 이 파일이 내 스코프인가 — `_reCanTouch` 와 같은 규율(fail-closed, 절대 throw 안 함). */
async function _riCanTouch(req, fileId) {
  const fid = String(fileId || '');
  if (!fid || fid.length > 200) return { ok: false, code: 400, error: 'fileId 가 올바르지 않습니다.' };
  try {
    const role = _role(req);
    const sc = await _inspectSvc.inspectionScope(fid);
    if (!sc) return { ok: false, code: 404, error: '검수 기록을 찾을 수 없습니다.' };
    if (role === 'master' || role === 'admin') return { ok: true };
    const okc = await svc.canAccessTab({
      role: 'staff', staffName: req.admin && req.admin.name,
      sheetId: sc.sheet_id, tabName: sc.tab_name,
    });
    return okc ? { ok: true } : { ok: false, code: 403, error: '담당하지 않은 작업(스코프 밖)' };
  } catch (_) {
    return { ok: false, code: 503, error: '담당 범위를 확인하지 못했습니다. 잠시 후 다시 시도하세요.' };
  }
}

/** staff 는 (시트,탭)이 지정됐을 때 그 탭 접근권을 먼저 본다. 미지정이면 서비스가 스코프로 거른다. */
async function _riScopeQuery(req) {
  const role = _role(req);
  const sheetId = req.query.sheetId ? String(req.query.sheetId) : null;
  const tabName = req.query.tabName ? String(req.query.tabName) : null;
  if (role === 'master' || role === 'admin') return { ok: true, sheetId, tabName, scoped: false };
  if (sheetId && tabName) {
    const okc = await svc.canAccessTab({
      role: 'staff', staffName: req.admin && req.admin.name, sheetId, tabName,
    });
    return okc ? { ok: true, sheetId, tabName, scoped: true }
               : { ok: false, code: 403, error: '담당하지 않은 작업(스코프 밖)' };
  }
  // 탭 미지정 staff — 담당 탭 전체를 대상으로 한다(빈 목록이면 담당이 없다는 뜻)
  const tabs = await svc.scopedActiveTabs({ role: 'staff', staffName: (req.admin && req.admin.name) || '' });
  return { ok: true, sheetId: null, tabName: null, scoped: true, allow: tabs || [] };
}

/* 목록 상한 — 화면이 "최근 N건만 표시"라고 말할 수 있게 응답에 함께 싣는다. */
const _RI_LIST_LIMIT = 200;

router.get('/review-inspect/list', authMiddleware, _reInternal, async (req, res) => {
  try {
    const sc = await _riScopeQuery(req);
    if (!sc.ok) return res.status(sc.code).json({ ok: false, error: sc.error });
    const status = String(req.query.status || 'open');
    /* ★ staff + 탭 미지정 → 담당 탭 스코프를 **SQL 로 내린다**(종전에는 전체에서 뽑은 200건을
         라우트가 걸러 담당 건이 그 200건 밖이면 화면이 거의 비었고, 요약도 200 에서 잘렸다). */
    const tabs = (sc.scoped && !sc.tabName) ? (sc.allow || []) : undefined;
    const limit = _RI_LIST_LIMIT;
    const items = await _inspectSvc.listInspections({
      sheetId: sc.sheetId, tabName: sc.tabName, tabs, status, limit,
    });
    const summary = await _inspectSvc.inspectionSummary({ sheetId: sc.sheetId, tabName: sc.tabName, tabs });
    /* ★★ 오류유형별 건수는 **목록 상한과 무관한 전체 집계** — 화면이 세면 "불러온 200건"만
         세어져 3,334건짜리 화면에 `전체 유형 200` 이 뜬다(이번 신고의 원인).
       ★ fail-soft: 실패하면 필드를 **안 싣는다**(0 으로 꾸미지 않는다 — 화면이 종전 폴백으로
         "표시된 N건 기준"이라고 말한다). */
    let typeCounts = null;
    try {
      typeCounts = await _inspectSvc.inspectionTypeCounts({
        sheetId: sc.sheetId, tabName: sc.tabName, tabs, status,
      });
    } catch (e) { logger.warn(`[review-inspect] 유형 집계 실패(무시): ${e.message}`); }
    // ★ 이 작업의 리뷰타입을 **판정 근거값과 함께** 실어 보낸다 — 구매확정 작업인데
    //   "리뷰 화면이 아님" 불량이 나오는 이유가 화면 어디에도 안 보이던 실사고(2026-08-06) 대응.
    //   읽기 전용·fail-soft(실패 = 빈 배열 = 표시만 생략, 목록은 그대로 뜬다).
    let reviewTypes = [];
    try {
      reviewTypes = await require('../services/reviewTypeContext.service')
        .reviewTypeDetailsForTabs(items.map(it => ({ sheetId: it.sheet_id, tabName: it.tab_name })));
    } catch (_) { /* 표시 보조 — 목록을 죽이지 않는다 */ }
    /* ★ 결정 492 — 「자동 반려됨」 카드: 반려는 제출이 없어 검수 줄(review_inspections)이 없다 → 링크 확인 기록에서 끼운다.
         [의심＋불량] 목록(status=open)에서만 · 읽기 전용 · fail-soft(실패 = 카드만 안 보임, 목록은 그대로). 개수는 유형 집계에 더한다. */
    let linkRejects = [], linkRejectTotal = 0, linkRejectTruncated = false;
    if (status === 'open') {
      try {
        // ★ 카드는 상한(100)까지만 — **건수는 별도 COUNT**(전체)로 세고, 카드가 잘렸으면 truncated 에도 반영한다(길이를 건수로 더하지 않는다)
        const rs = await require('../services/reviewLinkCapture.service')
          .rejectListSummary(require('../db/pool'), { sheetId: sc.sheetId, tabName: sc.tabName, tabs });
        linkRejects = rs.cards; linkRejectTotal = rs.total; linkRejectTruncated = rs.truncated;
      } catch (e) { logger.warn(`[review-inspect] 링크 자동 반려 카드 조회 실패(무시): ${e.message}`); }
    }
    /* ★ 결정 516 — 「제공 사진 미사용(자동 반려)」·「제공 사진 확인 필요」 카드: 파일 검수 줄이 아니라 줄 단위 확인 기록에서 끼운다.
         [의심＋불량] 목록(status=open)에서만 · 읽기 전용 · fail-soft(실패 = 카드만 안 보임 — 입금 보류는 별도 단일 출처라 그대로 걸려 있다). */
    // ★ 새 카드를 아는 화면만(photoUse=1) 받는다 — 옛 화면(캐시)이 모르는 카드를 「이상 없음」 모양으로 그리지 않게(배포 어긋남 방지 · 결정 516).
    let photoCards = [], photoCounts = { rejected: 0, review: 0 };
    if (status === 'open' && String(req.query.photoUse || '') === '1') {
      try {
        const pu = await require('../services/photoUseCheck.service').listCards(require('../db/pool'), { sheetId: sc.sheetId, tabName: sc.tabName, tabs });
        photoCards = pu.cards.map(cd => ({
          photo_use: true, photo_check_id: cd.checkId, file_id: cd.captureFileIds[0] || '', sheet_id: cd.sheetId, tab_name: cd.tabName, row_index: cd.rowIndex,
          reviewer_name: cd.reviewerName, status: 'open', channel: null,
          checks: { photoUse: { state: cd.state, v1: cd.verdict1, v2: cd.verdict2, photoCount: cd.photoCount, captureCount: cd.captureFileIds.length, notified: cd.notified, notifyError: cd.notifyError } },
        }));
        photoCounts = { rejected: pu.rejected, review: pu.review };
      } catch (e) { logger.warn(`[review-inspect] 받은 사진 미사용 카드 조회 실패(무시): ${e.message}`); }
    }
    if (typeCounts && (photoCounts.rejected || photoCounts.review)) {
      typeCounts.photo_reject = (Number(typeCounts.photo_reject) || 0) + photoCounts.rejected;
      typeCounts.photo_review = (Number(typeCounts.photo_review) || 0) + photoCounts.review;
      typeCounts.total = (Number(typeCounts.total) || 0) + photoCounts.rejected + photoCounts.review;
    }
    if (typeCounts && linkRejectTotal) {
      typeCounts.link_reject = (Number(typeCounts.link_reject) || 0) + linkRejectTotal;
      typeCounts.total = (Number(typeCounts.total) || 0) + linkRejectTotal;
    }
    res.json({
      ok: true, items: (linkRejects.length || photoCards.length) ? items.concat(linkRejects, photoCards) : items, summary, openCount: summary.open, scoped: !!sc.scoped, reviewTypes,
      limit, truncated: items.length >= limit || linkRejectTruncated,
      ...(typeCounts ? { typeCounts } : {}),
    });
  } catch (err) {
    logger.warn(`[review-inspect] 목록 실패: ${err.message}`);
    res.status(500).json({ ok: false, error: '검수 목록을 불러오지 못했습니다.' });
  }
});

/* ★ 결정 492 — 자동 반려된 링크의 캡처 한 장(직원 카드 썸네일). 반려 건만(30일 뒤 비워짐) · 스코프는 그 작업 기준 · 캐시 금지. */
router.get('/review-link/:id/image', authMiddleware, _reInternal, async (req, res) => {
  try {
    const id = Number(req.params.id) || 0;
    const pool = require('../db/pool');
    const { rows } = await pool.query(`SELECT sheet_id, tab_name FROM review_link_checks WHERE id = $1 AND state = 'reject' LIMIT 1`, [id]);
    if (!rows.length) return res.status(404).send('not found');
    const role = _role(req);
    if (role !== 'master' && role !== 'admin') {
      const okc = await svc.canAccessTab({ role: 'staff', staffName: req.admin && req.admin.name, sheetId: rows[0].sheet_id, tabName: rows[0].tab_name });
      if (!okc) return res.status(403).send('forbidden');
    }
    const buf = await require('../services/reviewLinkCapture.service').captureImage(pool, id);
    if (!buf) return res.status(404).send('not found');
    res.set('Cache-Control', 'private, no-store').type('image/jpeg').send(buf);
  } catch (err) {
    logger.warn(`[review-link] 캡처 이미지 실패: ${err.message}`);
    res.status(500).send('error');
  }
});

/* 반려 안내를 보낼 수 있는 건인지 미리 확인 — 팝업이 열릴 때 1회.
   ★ 연락처(phone8)는 응답에 담지 않는다(가능 여부·사유만 — 화면에 PII 를 늘리지 않는다).
   ★ fail-soft: 확인 자체가 실패해도 팝업은 열려야 하므로 200 + canNotify:null(모름). */
router.get('/review-inspect/notify-check', authMiddleware, _reInternal, async (req, res) => {
  try {
    const fileId = String(req.query.fileId || '');
    const g = await _riCanTouch(req, fileId);
    if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    const r = await _inspectSvc.resolveReviewerPhone8(fileId);
    res.json({ ok: true, canNotify: !!r.phone8, via: r.via || null, reason: r.phone8 ? null : (r.error || null) });
  } catch (err) {
    res.json({ ok: true, canNotify: null });
  }
});

router.post('/review-inspect/resolve', authMiddleware, _reInternal, async (req, res) => {
  try {
    const fileId = String((req.body || {}).fileId || '');
    const g = await _riCanTouch(req, fileId);
    if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    // resolution: 'ok'(정상 = AI 오탐 — 학습 신호) | 'bad'(불량 맞음) | 미지정(옛 화면 호환)
    const by = (req.admin && req.admin.name) || '';
    const resolution = String((req.body || {}).resolution || '');
    const r = await _inspectSvc.resolveInspection({ fileId, by, resolution });
    // 불량 확인 + 사유가 오면 리뷰어 1:1 문의 채팅에 반려 안내 자동 전송(실패해도 확인은 유지 —
    // 결과를 notify 로 실어 화면이 "전송 실패"를 말하게 한다. 조용한 미전송 금지).
    let notify = null;
    const rejectMessage = String((req.body || {}).rejectMessage || '').trim();
    if (resolution === 'bad' && rejectMessage) {
      notify = await _inspectSvc.notifyInspectionReject({
        fileId, message: rejectMessage, by,
        card: (req.body || {}).card || { kind: 'reject' },   // 반려된 사진을 함께 보여준다
      });
    }
    res.json({ ok: true, ...r, notify });
  } catch (err) {
    res.status(500).json({ ok: false, error: '확인 처리에 실패했습니다.' });
  }
});

/* 수동 분류(이동) — "리뷰가 아니다 → 현금영수증/구매캡처로". 실행은 fileRoute.service
   재사용(사본 0 — 자동 이동과 같은 상태·같은 되돌리기). 현금영수증 이동은 기존 일반 검수의
   정상 결과를 폐기하고 영수증 전용 재검수를 즉시 실행한다. 다른 이동만 오제출 정상으로 종결한다. */
router.post('/review-inspect/route-manual', authMiddleware, _reInternal, async (req, res) => {
  try {
    const fileId = String((req.body || {}).fileId || '');
    const target = String((req.body || {}).target || '');
    const g = await _riCanTouch(req, fileId);
    if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    const by = (req.admin && req.admin.name) || '';
    const out = await require('../services/fileRoute.service').manualRoute({ fileId, target, by });
    if (!out.ok) return res.status(400).json(out);
    let reinspection = null;
    if (target === 'receipt') {
      try { reinspection = await _inspectSvc.reinspectReceiptFile({ fileId }); }
      catch (_) { reinspection = { ok: false, pending: true, error: '영수증 재검수를 대기열에 남겼습니다.' }; }
    } else {
      try { await _inspectSvc.resolveInspection({ fileId, by, resolution: 'ok' }); } catch (_) {}
    }
    // 이동 안내 — "옮겼다 + 리뷰 캡처가 아직 비어 있다"를 리뷰어가 알아야 다음 행동을 한다.
    let notify = null;
    const moveMessage = String((req.body || {}).rejectMessage || '').trim();
    if (moveMessage) {
      notify = await _inspectSvc.notifyInspectionReject({
        fileId, message: moveMessage, by,
        card: { kind: 'moved', to: target, ...(req.body || {}).card },
      });
    }
    let promote = null;
    try { promote = await _routePromoteSuggestion(out); } catch (_) {}
    res.json({ ...out, promote, notify, ...(target === 'receipt' ? { reinspection } : {}) });
  } catch (err) {
    res.status(500).json({ ok: false, error: '이동에 실패했습니다.' });
  }
});

/** 수동 분류한 실물의 예시 승격 제안 — 대상 슬롯이 판별 예시로 쓰이고 자리가 남을 때만.
 *  ★ 제안까지만(자동 등록 없음) — 등록은 프론트 confirm 을 거쳐 기존 samples POST(mode:'add')로. */
async function _routePromoteSuggestion({ to, sheetId, tabName } = {}) {
  const cap = _inspectSvc.SAMPLE_SLOT_CAP;
  if (to === 'order_capture') {
    const s = (await _inspectSvc.routeSampleSettings()).find(x => x.key === 'order_capture');
    if (s && (s.imageUrls || []).length < cap) return { kind: 'route', key: 'order_capture', label: s.label || '구매캡처(주문내역) 화면' };
    return null;
  }
  if (to === 'receipt') {
    const ch = (await _inspectSvc.loadTabExpectations({ sheetId, tabName })).expectedChannel;
    if (!ch) return null;
    const s = (await _inspectSvc.receiptSampleSettings()).find(x => x.key === ch);
    if (s && (s.imageUrls || []).length < cap) return { kind: 'receipt', key: ch, label: '현금영수증 · ' + (s.label || ch) };
    return null;
  }
  return null;   // review 대상은 PC/모바일 구분을 모른다 — 잘못된 슬롯 제안보다 무제안
}

/* 중복파일 수동 제거 — duplicate fail 근거가 있는 파일만(서버가 재검증), 나중 제출본을
   휴지통으로 보내고 검수 건은 불량 맞음(중복 제출)으로 종결(#562 확정 기본값).
   게이트 = 건별 확인과 동일(_riCanTouch — 내부인 + staff 담당 탭). */
router.post('/review-inspect/dedup-manual', authMiddleware, _reInternal, async (req, res) => {
  try {
    const fileId = String((req.body || {}).fileId || '');
    const g = await _riCanTouch(req, fileId);
    if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    const by = (req.admin && req.admin.name) || '';
    const out = await require('../services/fileRoute.service').dedupManual({ fileId, by });
    if (!out.ok) return res.status(400).json(out);
    try { await _inspectSvc.resolveInspection({ fileId, by, resolution: 'bad' }); } catch (_) {}
    // 리뷰어 안내 — 문구는 설정(설정 › 리뷰어 안내문구)에서 관리하고 화면이 보내기 전 수정할 수 있다.
    // ★ 제거는 이미 끝났다 — 전송 실패해도 되돌리지 않고 결과만 알린다(조용한 미전송 금지).
    let notify = null;
    const rejectMessage = String((req.body || {}).rejectMessage || '').trim();
    if (rejectMessage) {
      notify = await _inspectSvc.notifyInspectionReject({
        fileId, message: rejectMessage, by,
        card: { kind: 'duplicate', matchFileId: out.matchFileId || '', ...(req.body || {}).card },
      });
    }
    res.json({ ...out, notify });
  } catch (err) {
    res.status(500).json({ ok: false, error: '중복파일 제거에 실패했습니다.' });
  }
});

/* ── 리뷰어 안내문구(유형별) — 설정 화면에서 직접 편집 ─────────────────
   ★ 문구·유형 목록의 단일 출처는 utils/inspectMessages.js — 화면은 서버가 준 표를 그대로 그린다
     (프론트에 문구 사본을 두면 "설정에서 고쳤는데 나가는 문장은 그대로"가 된다).
   ★ 조회는 내부인(팝업 프리필에 필요), 저장은 adminOrMaster(전사 설정). */
router.get('/settings/inspect-messages', authMiddleware, internalMiddleware, async (req, res) => {
  try {
    const IM = require('../utils/inspectMessages');
    let saved = {};
    try {
      const { rows } = await pool.query('SELECT value FROM app_settings WHERE key = $1 LIMIT 1', [IM.SETTING_KEY]);
      if (rows[0] && rows[0].value) saved = JSON.parse(rows[0].value) || {};
    } catch (_) { /* 미설정·파싱 실패 = 기본 문구 */ }
    res.json({
      ok: true,
      kinds: IM.INSPECT_MSG_KINDS.map(k => ({ key: k.key, label: k.label, desc: k.desc, def: k.def })),
      messages: IM.merge(saved),
      maxLen: IM.MAX_LEN,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: '안내문구를 불러오지 못했습니다.' });
  }
});

router.post('/settings/inspect-messages', authMiddleware, adminOrMasterMiddleware, async (req, res) => {
  try {
    const IM = require('../utils/inspectMessages');
    // ★ 빈 값 = 그 유형만 기본 문구로 되돌리기(빈 메시지가 리뷰어에게 나가지 않는다).
    const clean = IM.normalize((req.body || {}).messages || {});
    await pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`,
      [IM.SETTING_KEY, JSON.stringify(clean)]
    );
    res.json({ ok: true, messages: IM.merge(clean) });
  } catch (err) {
    res.status(500).json({ ok: false, error: '저장에 실패했습니다.' });
  }
});

/* ★ 결정 222 — 명의 규칙 스위치(신원 기준 3-1). off = 끔 · observe = 막지 않고 "막았을 저장"만 기록.
   배포 없이 바로 바뀐다(서버가 30초마다 다시 읽음). 비상 시 환경변수 IDENTITY_RULES_MODE=off 가 이 값을 이긴다.
   ★ 마스터만 — 리뷰어 저장 규칙 전체를 바꾸는 스위치다. */
router.get('/settings/identity-rules-mode', authMiddleware, masterOnlyMiddleware, async (req, res) => {
  try {
    const IR = require('../services/identityRules.service');
    // ★ 관찰 기록을 못 읽으면 0건으로 꾸미지 않는다 — "확인 불가"로 알린다(0건으로 보이면 차단을 잘못 켤 수 있다 · Codex P2).
    let observations;
    try {
      const { rows } = await pool.query(
        `SELECT rule_code, COUNT(*)::int AS n FROM identity_rule_observations
          WHERE created_at > NOW() - INTERVAL '14 days' GROUP BY 1 ORDER BY 2 DESC`);
      observations = { available: true, last14d: rows };
    } catch (obsErr) {
      observations = { available: false, last14d: null, error: '관찰 기록을 읽지 못했습니다(확인 불가 — 0건이 아닙니다).' };
    }
    res.json({ ok: true, mode: await IR.getMode(), forced: !!process.env.IDENTITY_RULES_MODE, observations });
  } catch (err) {
    res.status(500).json({ ok: false, error: '명의 규칙 상태를 불러오지 못했습니다.' });
  }
});
router.post('/settings/identity-rules-mode', authMiddleware, masterOnlyMiddleware, async (req, res) => {
  try {
    const mode = String((req.body || {}).mode || '').trim();
    if (!['off', 'observe'].includes(mode)) return res.status(400).json({ ok: false, error: 'off 또는 observe 만 고를 수 있습니다.' });
    await pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`,
      [require('../services/identityRules.service').MODE_KEY, mode]);
    res.json({ ok: true, mode, note: '30초 안에 반영됩니다.' });
  } catch (err) {
    res.status(500).json({ ok: false, error: '저장에 실패했습니다.' });
  }
});

/* 자동분류 정확도 — 수동 분류(정답) vs AI 관측 계획 대조. 읽기 전용(설정탭 카드). */
router.get('/review-inspect/route-stats', authMiddleware, adminOrMasterMiddleware, async (req, res) => {
  try {
    const out = await require('../services/fileRoute.service').routeAccuracyStats({ days: req.query.days });
    res.json(out);
  } catch (err) {
    res.status(500).json({ ok: false, error: '통계를 불러오지 못했습니다.' });
  }
});

/* 상품명 의심 군집 — 같은 작업·기대후보·OCR 표기를 한 번만 판단한다.
   ★ 규칙이 이후 제출에도 적용되므로 조회·판정 모두 adminOrMaster 전용.
   ★ 건 전체 resolution 과 분리된 product_resolution 에 기록한다. */
router.get('/review-inspect/product-clusters', authMiddleware, adminOrMasterMiddleware, async (req, res) => {
  try {
    const sheetId = String(req.query.sheetId || '');
    const tabName = String(req.query.tabName || '');
    const out = await _inspectSvc.listProductClusters({
      sheetId: sheetId || null, tabName: tabName || null, limit: req.query.limit,
    });
    res.json({ ok: true, ...out });
  } catch (err) {
    logger.warn(`[review-inspect] 상품명 군집 조회 실패: ${err.message}`);
    res.status(500).json({ ok: false, error: '상품명 군집을 불러오지 못했습니다.' });
  }
});

router.post('/review-inspect/product-clusters/decide', authMiddleware, adminOrMasterMiddleware, async (req, res) => {
  try {
    const b = req.body || {};
    const fileId = String(b.fileId || '');
    const g = await _riCanTouch(req, fileId);
    if (!g.ok) return res.status(g.code).json({ ok: false, error: g.error });
    const out = await _inspectSvc.resolveProductCluster({
      fileId, verdict: String(b.verdict || ''), note: String(b.note || ''),
      by: (req.admin && req.admin.name) || '',
    });
    res.status(out.ok ? 200 : 400).json(out);
  } catch (err) {
    logger.warn(`[review-inspect] 상품명 군집 판단 실패: ${err.message}`);
    res.status(500).json({ ok: false, error: '상품명 군집 판단을 저장하지 못했습니다.' });
  }
});

/* 고신뢰 상품명 OCR 자동처리 — 먼저 dry-run으로 영향 건수를 확인하고 명시 확인값 후 실행한다.
   다른 상품으로 단정하는 자동 fail은 금지하고, 숫자 충돌 없는 96% 이상 유사 군집만 pass한다. */
router.post('/review-inspect/product-clusters/auto-resolve', authMiddleware, adminOrMasterMiddleware, async (req, res) => {
  try {
    const b = req.body || {};
    const out = await _inspectSvc.autoResolveProductClusters({
      sheetId: String(b.sheetId || '') || null,
      tabName: String(b.tabName || '') || null,
      dryRun: b.dryRun !== false,
      confirm: String(b.confirm || ''),
      snapshotToken: String(b.snapshotToken || ''),
      clusterKeys: Array.isArray(b.clusterKeys) ? b.clusterKeys : [],
      by: (req.admin && req.admin.name) || '',
    });
    res.status(out.ok ? 200 : 400).json(out);
  } catch (err) {
    logger.warn(`[review-inspect] 상품명 고신뢰 자동처리 실패: ${err.message}`);
    res.status(500).json({ ok: false, error: '상품명 고신뢰 자동처리에 실패했습니다.' });
  }
});

/* 확정 중복 자동처리 — 해시만 같은 건은 대상이 아니다.
   미리보기에서 양쪽 제출 완료·행 매핑을 확인하고, 실행 때 같은 쌍을 다시 잠근 뒤
   보존본/제거본의 Drive 상태까지 재검증한다. 실행 중 달라진 건은 삭제하지 않고 건너뛴다. */
router.post('/review-inspect/duplicates/auto-resolve', authMiddleware, adminOrMasterMiddleware, async (req, res) => {
  try {
    const b = req.body || {};
    const out = await require('../services/reviewDuplicateAuto.service').autoResolveConfirmedDuplicates({
      sheetId: String(b.sheetId || '') || null,
      tabName: String(b.tabName || '') || null,
      dryRun: b.dryRun !== false,
      confirm: String(b.confirm || ''),
      snapshotToken: String(b.snapshotToken || ''),
      pairs: Array.isArray(b.pairs) ? b.pairs : [],
      by: (req.admin && req.admin.name) || '',
    });
    res.status(out.ok ? 200 : 400).json(out);
  } catch (err) {
    logger.warn(`[review-inspect] 확정 중복 자동처리 실패: ${err.message}`);
    res.status(500).json({ ok: false, error: '확정 중복 자동처리에 실패했습니다.' });
  }
});

/* 일괄 확인 처리 — 그 탭의 미확인 의심·불량 전부를 한 번에 종결(대량 백로그용).
   ★ adminOrMaster — 대량 종결은 되돌리기 어렵다(건별 확인은 종전대로 staff 담당 탭 허용).
   ★ resolution 'ok' 면 상품명 의심 건의 캡처 표기를 그 탭 인정 별칭으로 함께 학습한다. */
router.post('/review-inspect/resolve-bulk', authMiddleware, adminOrMasterMiddleware, async (req, res) => {
  try {
    const b = req.body || {};
    const out = await _inspectSvc.resolveInspectionsBulk({
      sheetId: String(b.sheetId || ''), tabName: String(b.tabName || ''),
      resolution: String(b.resolution || 'ok'), by: (req.admin && req.admin.name) || '',
    });
    res.status(out.ok ? 200 : 400).json(out);
  } catch (err) {
    res.status(500).json({ ok: false, error: '일괄 확인 처리에 실패했습니다.' });
  }
});

/* 기대 상품명 — 이게 비어 있으면 상품명 대조가 통째로 건너뛴다(조건 ②가 죽는다) */
router.get('/review-inspect/product-names', authMiddleware, _reInternal, async (req, res) => {
  try {
    const sc = await _riScopeQuery(req);
    if (!sc.ok) return res.status(sc.code).json({ ok: false, error: sc.error });
    if (!sc.sheetId || !sc.tabName) return res.status(400).json({ ok: false, error: 'sheetId·tabName 이 필요합니다.' });
    res.json({ ok: true, ...(await _inspectSvc.productNameSettings({ sheetId: sc.sheetId, tabName: sc.tabName })) });
  } catch (err) {
    res.status(500).json({ ok: false, error: '기대 상품명을 불러오지 못했습니다.' });
  }
});

router.post('/review-inspect/product-names', authMiddleware, _reInternal, async (req, res) => {
  try {
    const b = req.body || {};
    const sheetId = String(b.sheetId || ''), tabName = String(b.tabName || '');
    if (!sheetId || !tabName) return res.status(400).json({ ok: false, error: 'sheetId·tabName 이 필요합니다.' });
    const role = _role(req);
    if (role !== 'master' && role !== 'admin') {
      const okc = await svc.canAccessTab({ role: 'staff', staffName: req.admin && req.admin.name, sheetId, tabName });
      if (!okc) return res.status(403).json({ ok: false, error: '담당하지 않은 작업(스코프 밖)' });
    }
    // text = 기대 상품명(수동) / aliases = 학습된 인정 별칭 — 각각 온 필드만 저장(미전송 = 유지)
    const out = { ok: true };
    if (b.text !== undefined) out.saved = await _inspectSvc.saveProductNames({ sheetId, tabName, text: b.text });
    if (b.aliases !== undefined) out.aliases = await _inspectSvc.saveProductAliases({ sheetId, tabName, text: b.aliases });
    res.json(out);
  } catch (err) {
    res.status(500).json({ ok: false, error: '저장에 실패했습니다.' });
  }
});

/* (검수 결과 CSV GET /review-inspect/export.csv 는 2026-09-28 제거 — 결정 186 13번. 화면 버튼은 2026-08-07 #595 에서 제거.) */

/* 판별 예시이미지 — 조회는 내부인, **저장은 adminOrMaster**(전사 설정이라 AE가 못 바꾼다)
   ★ 리뷰 예시(`kind:'review'`, 기본)와 현금영수증 예시(`kind:'receipt'`)가 **한 창구**를 쓴다 —
     둘 다 "AI 판정의 기준이 되는 예시"라 화면·권한·검증이 같아야 한다.
   ★ 기존 호출부(리뷰웹시스템[3버전] 리뷰검수 탭의 [🖼 판별 예시] 모달)는 kind 를 안 보내므로
     기본값이 review = **동작 불변**. */
router.get('/review-inspect/samples', authMiddleware, _reInternal, async (req, res) => {
  try {
    const [samples, receiptSamples, routeSamples] = await Promise.all([
      _inspectSvc.sampleSettings(),
      _inspectSvc.receiptSampleSettings(),
      _inspectSvc.routeSampleSettings(),   // 자동 분류(구매캡처·구매확정) 예시 — 구버전 프론트는 무시
    ]);
    res.json({ ok: true, samples, receiptSamples, routeSamples });
  } catch (err) {
    res.status(500).json({ ok: false, error: '예시이미지를 불러오지 못했습니다.' });
  }
});
router.post('/review-inspect/samples', authMiddleware, adminOrMasterMiddleware, async (req, res) => {
  try {
    const b = req.body || {};
    // mode: 'add'(누적) | 'remove'+index(개별 삭제) | 미지정(종전 = 교체/전체 제거)
    const op = { imageUrl: b.imageUrl, mode: b.mode, index: b.index };
    if (String(b.kind || '') === 'receipt') {
      const channel = String(b.channel || b.key || '');
      const urls = await _inspectSvc.saveReceiptSample({ channel, ...op });
      return res.json({ ok: true, kind: 'receipt', channel, imageUrls: urls, imageUrl: urls[0] || '' });
    }
    if (String(b.kind || '') === 'route') {
      // 자동 분류 예시(구매캡처·구매확정) — 슬롯 화이트리스트는 utils/routeSampleKinds 단일 출처
      const urls = await _inspectSvc.saveRouteSample({ key: String(b.key || ''), ...op });
      return res.json({ ok: true, kind: 'route', key: b.key, imageUrls: urls, imageUrl: urls[0] || '' });
    }
    const urls = await _inspectSvc.saveSample({ key: String(b.key || ''), ...op });
    res.json({ ok: true, key: b.key, imageUrls: urls, imageUrl: urls[0] || '' });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message || '저장에 실패했습니다.' });
  }
});

/* (POST /file-route/sweep — 오제출 소급 정리, 8/5 이후 실시간 자동 분류로 대체 → 2026-09-29 제거 · 결정 186 67번) */

/* 자동 이동 되돌리기 — capture_routed 알림 1건에서 파일을 원래 슬롯 폴더로 원복(adminOrMaster). */
router.post('/reviewer-logs/route-revert', authMiddleware, adminOrMasterMiddleware, async (req, res) => {
  try {
    const { revertRouteFromEvent } = require('../services/fileRoute.service');
    const out = await revertRouteFromEvent({ id: (req.body || {}).id, by: _by(req) });
    res.status(out.ok ? 200 : 400).json(out);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || '되돌리기에 실패했습니다.' });
  }
});

/* 소급 재검수 — 공고 리뷰타입을 뒤늦게 바꾼 탭(예: 구매확정 전환)의 옛 의심·불량 판정을
   초기화하고 새 기준으로 다시 매긴다(master/admin). resolved·pass 는 보존. */
router.post('/review-inspect/reinspect', authMiddleware, adminOrMasterMiddleware, async (req, res) => {
  try {
    const b = req.body || {};
    const out = await _inspectSvc.reinspectTab({
      sheetId: String(b.sheetId || ''), tabName: String(b.tabName || ''),
      // 유형별 일괄 재검수 — 화면이 고른 건들만(유형 판정은 화면 단일 출처)
      fileIds: Array.isArray(b.fileIds) ? b.fileIds : null,
      limit: b.limit,
    });
    res.status(out.ok ? 200 : 400).json(out);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || '재검수에 실패했습니다.' });
  }
});

/* (POST /review-inspect/sweep — 수동 스윕, 호출 화면 0·cron 과 [♻ 재검수]가 대신 → 2026-09-29 제거 · 결정 186 68번) */

/* ══════════════════════════════════════════════════════════════
   C/S 문의창구 — 리뷰웹시스템[3버전] 상단탭

   ★ **내부 담당자 전용**(`internalMiddleware`) — master/admin/AE(staff)가 리뷰어 C/S를 함께 처리한다.
     문의 본문에는 리뷰어 실명·연락처·주소·주문정보가 있으므로 외부 역할은 차단한다.
   ★ Track B 경로에 두는 이유: 인트라넷 SSO 토큰(`via:'intranet'`)은 authMiddleware가
     `/api/trackb/*` 로만 격리해 `/api/cs/*` 에 **도달 자체가 불가능**하다.
     로직은 한 줄도 베끼지 않고 기존 cs 라우트 핸들러에 그대로 위임한다.
   ══════════════════════════════════════════════════════════════ */
const _csRoutes = require('./cs.routes');
const _csHandlers = {
  threads:      _handler(_csRoutes, 'csThreads'),
  unread:       _handler(_csRoutes, 'csUnreadCount'),
  messages:     _handler(_csRoutes, 'csMessages'),
  orderContext: _handler(_csRoutes, 'csOrderContext'),
  reply:        _handler(_csRoutes, 'csReply'),
  upload:       _handler(_csRoutes, 'csUpload'),
  status:       _handler(_csRoutes, 'csStatus'),
  memo:         _handler(_csRoutes, 'csMemo'),
};
// 경로 모양은 `/api/cs/*` 와 1:1 — 프론트가 베이스 문자열만 갈아끼워 같은 모듈을 쓴다.
router.get('/cs/threads', authMiddleware, internalMiddleware, (req, res, next) =>
  _csHandlers.threads(req, res, next));
router.get('/cs/unread-count', authMiddleware, internalMiddleware, (req, res, next) =>
  _csHandlers.unread(req, res, next));
router.get('/cs/messages', authMiddleware, internalMiddleware, (req, res, next) =>
  _csHandlers.messages(req, res, next));
router.get('/cs/order-context', authMiddleware, internalMiddleware, (req, res, next) =>
  _csHandlers.orderContext(req, res, next));
router.post('/cs/reply', authMiddleware, internalMiddleware, (req, res, next) =>
  _csHandlers.reply(req, res, next));
router.post('/cs/upload', authMiddleware, internalMiddleware, (req, res, next) =>
  _csHandlers.upload(req, res, next));
router.post('/cs/status', authMiddleware, internalMiddleware, (req, res, next) =>
  _csHandlers.status(req, res, next));
router.post('/cs/memo', authMiddleware, internalMiddleware, (req, res, next) =>
  _csHandlers.memo(req, res, next));

/* ── 작업보드 → 리뷰어에게 메시지 (관리자가 문의방을 먼저 연다) ──────────────────────
   종전에는 **리뷰어가 먼저 문의를 보내야만** 방이 생겼다. 그런데 방을 여는 실행부는
   이미 있다(`csBridge.postAdminNotice` — 리뷰검수 반려·입금 실패 안내가 쓰는 그 함수).
   여기서는 **부르는 창구만** 연다: 로직 복제 0 · 마이그레이션 0 · 신규 저장소 0.

   ★ 게이트 = 내부인 전원(광고주 차단, 사용자 확정 2026-08-21). C/S 본문 조회 8경로도
     같은 내부 역할에 열어 AE가 보낸 뒤의 대화를 C/S 탭에서 이어서 처리한다.
   ★ 대상은 화면이 보낸 번호가 아니라 **서버가 줄에서 다시 도출**한다(`csRecipient` 단일 출처).
     낡은 화면·조작 요청이 남의 방을 여는 경로를 만들지 않는다. */
const _csRecipient = require('../services/csRecipient.service');
const _csBridge = require('../services/csBridge.service');
const _MSG_MAX = 1000;

function _msgIds(v) {
  const arr = Array.isArray(v) ? v : String(v || '').split(',');
  return [...new Set(arr.map(x => String(x || '').trim()).filter(Boolean))].slice(0, 200);
}

/* 작업보드 수동 발송 — 문자·알림톡(시안 A, 사용자 확정 2026-09-30).
   ★ 내부 담당자 전원(AE 포함) · 광고주 차단. 여러 줄 한 번에(최대 200). 실행부 = manualMessage.service. */
function _manualSendArgs(req) {
  const b = req.body || {};
  return { sheetId: String(b.sheetId || ''), tabName: String(b.tabName || ''),
    ids: Array.isArray(b.ids) ? b.ids : [], text: String(b.text || ''), kind: String(b.kind || ''),
    by: (req.admin && req.admin.name) || '담당자',
    // ★ 결정 364 — 화면이 「같은 줄 선택·방식·내용」마다 만든 다시 보내기 키. 응답만 못 받은 첫 발송 뒤 다시 보내도
    //   이미 보낸 사람에게는 공급자를 다시 부르지 않는다(사람마다 한 번). 없으면 종전 그대로.
    clientSendId: String(b.clientSendId || '') };
}
router.post('/workdesk/manual-send/preview', authMiddleware, internalMiddleware, async (req, res) => {
  try {
    const a = _manualSendArgs(req);
    if (!a.sheetId || !a.tabName || !a.ids.length) return res.status(400).json({ ok: false, error: 'sheetId, tabName, ids 가 필요합니다.' });
    res.json({ ok: true, ...(await require('../services/manualMessage.service').previewManualSend(a)) });
  } catch (e) {
    logger.warn(`[trackB] 수동 발송 미리보기 실패: ${e.message}`);
    res.status(500).json({ ok: false, error: '받는 사람을 확인하지 못했습니다.' });
  }
});
/* 문안용 짧은 상품 이름 — 추천(AI) 조회 · 직원이 고친 이름 저장. 실패는 "추천 없음"으로(문자 창을 막지 않는다). */
router.post('/workdesk/sms-product-name', authMiddleware, internalMiddleware, async (req, res) => {
  try {
    const b = req.body || {};
    const sheetId = String(b.sheetId || '').trim(), tabName = String(b.tabName || '').trim();
    if (!sheetId || !tabName) return res.status(400).json({ ok: false, error: 'sheetId, tabName 이 필요합니다.' });
    const svc = require('../services/manualMessage.service');
    if (b.save) {
      const out = await svc.saveShortName({ sheetId, tabName, name: b.name, by: req.admin && req.admin.name });
      return res.status(out.ok ? 200 : 400).json(out);
    }
    res.json({ ok: true, ...(await svc.productShortName({ sheetId, tabName, productName: b.productName, taskName: b.taskName })) });
  } catch (e) {
    logger.warn(`[trackB] 짧은 상품명 처리 실패: ${e.message}`);
    if (req.body && req.body.save) return res.status(500).json({ ok: false, error: '상품명을 저장하지 못했습니다' });
    res.json({ ok: true, name: '', source: 'none' });
  }
});
router.post('/workdesk/manual-send', authMiddleware, internalMiddleware, async (req, res) => {
  try {
    const a = _manualSendArgs(req);
    if (!a.sheetId || !a.tabName || !a.ids.length) return res.status(400).json({ ok: false, error: 'sheetId, tabName, ids 가 필요합니다.' });
    const svc = require('../services/manualMessage.service');
    const send = a.kind === 'sms' ? svc.sendManualSms : a.kind === 'alimtalk' ? svc.sendManualAlimtalk : null;
    if (send) { const out = await send(a); return res.status(out && out.code === svc.SEND_CONFLICT ? 409 : 200).json(out); }
    res.status(400).json({ ok: false, error: '보낼 방식(sms|alimtalk)이 필요합니다.' });
  } catch (e) {
    logger.warn(`[trackB] 수동 발송 실패: ${e.message}`);
    res.status(500).json({ ok: false, error: '발송에 실패했습니다.' });
  }
});

/* 작업보드 우클릭 "리뷰어 정보" + 이름 옆 카톡 표시(시안 C, 사용자 확정 2026-09-30).
   ★ 받는 사람 판정은 메시지 보내기와 같은 `resolveRecipients` 한 벌 · 쓰기 0건.
   ★ 광고주 차단(internalMiddleware) — 리뷰어 연락처·카톡 아이디는 내부 전용. */
router.post('/workdesk/reviewer-contacts', authMiddleware, internalMiddleware, async (req, res) => {
  try {
    const b = req.body || {};
    const sheetId = String(b.sheetId || '');
    const tabName = String(b.tabName || '');
    const ids = Array.isArray(b.ids) ? b.ids : [];
    if (!sheetId || !tabName || !ids.length) return res.status(400).json({ ok: false, error: 'sheetId, tabName, ids 가 필요합니다.' });
    const out = await require('../services/reviewerContact.service').reviewerContactsForRows({ sheetId, tabName, participantIds: ids });
    res.json({ ok: true, ...out });
  } catch (e) {
    logger.warn(`[trackB] 리뷰어 정보 조회 실패: ${e.message}`);
    res.status(500).json({ ok: false, error: '리뷰어 정보를 불러오지 못했습니다.' });
  }
});

// 미리보기 — **쓰기 0건**. 받는 사람이 누구인지 보내기 전에 화면이 말하기 위한 재료.
router.get('/cs/participant-recipients', authMiddleware, internalMiddleware, async (req, res) => {
  try {
    const sheetId = String(req.query.sheetId || '');
    const tabName = String(req.query.tabName || '');
    const ids = _msgIds(req.query.ids);
    if (!sheetId || !tabName || !ids.length) return res.status(400).json({ ok: false, error: 'sheetId, tabName, ids 가 필요합니다.' });
    const items = await _csRecipient.resolveRecipients({ sheetId, tabName, participantIds: ids });
    res.json({ ok: true, items, canOpenThread: _role(req) === 'master' || _role(req) === 'admin' });
  } catch (e) {
    if (/42P01|42703/.test(e.code || '')) return res.status(503).json({ ok: false, code: 'not_ready', error: '문의 저장소가 아직 준비되지 않았습니다.' });
    logger.warn(`[trackB] 수신자 미리보기 실패: ${e.message}`);
    res.status(500).json({ ok: false, error: '받는 사람을 확인하지 못했습니다.' });
  }
});

/* 첨부 업로드 — 실행부는 `/cs/upload` 와 **같은 핸들러**(Drive `[문의첨부]` 폴더 · 8MB · 프록시 URL).
   ★ 게이트만 내부인이다: 메시지를 보낼 수 있는 사람은 사진도 붙일 수 있어야 한다(막다른 길 금지).
     `/cs/upload`(관리자 C/S 대화창)는 종전 adminOrMaster 그대로 둔다. */
router.post('/cs/notify-upload', authMiddleware, internalMiddleware, (req, res, next) =>
  _csHandlers.upload(req, res, next));

// 전송 — 서버가 **그 자리에서 다시 판정**한 뒤 방을 열고 메시지를 남긴다.
router.post('/cs/notify-participants', authMiddleware, internalMiddleware, async (req, res) => {
  try {
    const b = req.body || {};
    const sheetId = String(b.sheetId || '');
    const tabName = String(b.tabName || '');
    const ids = _msgIds(b.participantIds);
    const content = String(b.content || '').trim();
    const imageUrls = require('../utils/csImageUrls').sanitizeCsImageUrls(b.imageUrls);
    const expect = (b.expect && typeof b.expect === 'object') ? b.expect : null;
    // ★ 결정 362 — 화면이 쓴 글마다 만든 키. 응답만 못 받은 첫 전송 뒤 [다시 보내기]면, 이미 받은 리뷰어 방에는
    //   새로 저장하지 않고(duplicate:true · 보낸 것으로 센다) 아직 못 받은 사람에게만 보낸다. 없으면 종전 그대로.
    const clientMsgId = String(b.clientMsgId || '');
    if (!sheetId || !tabName || !ids.length) return res.status(400).json({ ok: false, error: 'sheetId, tabName, participantIds 가 필요합니다.' });
    if (!content && !imageUrls.length) return res.status(400).json({ ok: false, error: '보낼 내용이 비어 있습니다.' });
    if (content.length > _MSG_MAX) return res.status(400).json({ ok: false, error: `내용은 ${_MSG_MAX}자까지 보낼 수 있습니다.` });

    const items = await _csRecipient.resolveRecipients({ sheetId, tabName, participantIds: ids });
    const by = (req.admin && req.admin.name) || '관리자';
    const sent = [], failed = [], merged = [];
    const seenPhone = new Map();   // 같은 본계정 = 같은 방 → 같은 내용을 두 번 보내지 않는다

    for (const it of items) {
      if (!it.ok) { failed.push({ participantId: it.participantId, rowName: it.rowName || '', reason: it.reason }); continue; }
      // ★ 미리보기 이후 그 줄의 주문이 취소·재배정돼 대상이 바뀌었으면 **보내지 않는다**(TOCTOU).
      if (expect && Object.prototype.hasOwnProperty.call(expect, it.participantId)
          && String(expect[it.participantId] || '') !== it.phone8) {
        failed.push({ participantId: it.participantId, rowName: it.rowName || '', reason: '받는 사람이 방금 바뀌었습니다 — 다시 확인해 주세요.' });
        continue;
      }
      const dup = seenPhone.get(it.phone8);
      if (dup) { merged.push({ participantId: it.participantId, rowName: it.rowName || '', name: it.name, withParticipantId: dup }); continue; }
      // ★ 실패 사유를 그대로 화면에 올린다 — "보내지 못했습니다" 한 줄로 뭉개면 담당자가 손쓸 수 없다.
      let why = '', whyCode = '';
      const out = await _csBridge.postAdminNotice({
        sheetId, tabName, rowIndex: it.seq,
        reviewerName: it.name || it.rowName, phone8: it.phone8, message: content, by, imageUrls, clientMsgId,
        onError: (e) => { whyCode = String((e && e.code) || ''); why = (e && (e.message || e.code)) ? `${e.message || ''}${e.code ? ` [${e.code}]` : ''}` : ''; },
      });
      if (!out) {
        failed.push({ participantId: it.participantId, rowName: it.rowName || '',
          reason: why ? `메시지 전송에 실패했습니다 — ${why}` : '메시지 전송에 실패했습니다.',
          ...(whyCode === 'cs_client_msg_conflict' ? { code: whyCode } : {}) });   // 화면이 키를 버리는 신호(가산)
        continue;
      }
      seenPhone.set(it.phone8, it.participantId);
      sent.push({ participantId: it.participantId, name: it.name, phone: it.phoneFull || '', phone8Tail: it.phone8.slice(-4), threadId: out.threadId, isSub: !!it.isSub,
        ...(out.duplicate ? { duplicate: true } : {}) });   // 이미 받은 방(다시 보내기) — 가산 표시, 화면은 보낸 것으로 센다
    }
    res.json({ ok: sent.length > 0, sent, failed, merged, total: items.length });
  } catch (e) {
    logger.warn(`[trackB] 리뷰어 메시지 전송 실패: ${e.message}`);
    res.status(500).json({ ok: false, error: '메시지 전송에 실패했습니다.' });
  }
});

/* ══════════════════════════════════════════════════════════════
   설정 — 리뷰웹시스템[3버전] 상단탭 (내 닉네임 · 회사 사업자번호(제공정보) · 리뷰어 소식·공지)

   ★ Track B 경로에 두는 이유 = C/S 문의와 같다: 인트라넷 SSO 토큰(`via:'intranet'`)은
     authMiddleware 가 `/api/trackb/*` 로만 격리하므로 `/api/admin/*`·`/api/tab/*`·
     `/api/reviewer/*` 에는 **도달 자체가 불가능**하다. 화면은 공유 모듈
     (js/admin-settings.js) 한 벌이고 프론트는 베이스 문자열만 갈아끼운다(사본 0).
   ★ 로직은 한 줄도 베끼지 않고 기존 핸들러에 위임한다.
   ★ 권한은 **원본 라우트와 1:1**로 다시 씌운다(느슨해지지 않게):
       · 내 닉네임      = 본인 것만 다루므로 내부인 전원(master/admin/staff). 광고주는 차단.
         (원본은 authMiddleware 만이지만 광고주 토큰까지 열 이유가 없어 internal 로 좁혔다)
       · 사업자번호·현영 이미지·리뷰어 공지 = adminOrMaster (원본과 동일).
   ★ `/guide-image` 원본은 무인증이지만 여기서는 adminOrMaster 로 좁힌다 —
     이 경로의 용도가 현영 발행방법 이미지 업로드 하나뿐이라 넓게 열 이유가 없다.
   ══════════════════════════════════════════════════════════════ */
const _adminRoutes = require('./admin.routes');
const _tabRoutes = require('./tabconfig.routes');
const _reviewerRoutes = require('./reviewer.routes');
const _setHandlers = {
  nicknameGet:  _handler(_adminRoutes, 'myNicknameGet'),
  nicknameSet:  _handler(_adminRoutes, 'myNicknameSet'),
  providerInfo: _handler(_tabRoutes, 'providerInfo'),
  businessNo:   _handler(_tabRoutes, 'companyBusinessNo'),
  cashGuide:    _handler(_tabRoutes, 'cashReceiptGuide'),
  guideImage:   _handler(_orderRoutes, 'guideImageUpload'),
  notices:      _handler(_reviewerRoutes, 'noticesAll'),
  noticeSave:   _handler(_reviewerRoutes, 'noticeSave'),
  noticeDelete: _handler(_reviewerRoutes, 'noticeDelete'),
  homeBanner:   _handler(_reviewerRoutes, 'homeBannerAll'),
  homeBannerSave: _handler(_reviewerRoutes, 'homeBannerSave'),
  // ★ 087: 리뷰타입 옛 값 정리 — 원본은 `/api/diag/review-type-cleanup`.
  //   인트라넷 SSO 토큰(via:'intranet')은 `/api/diag/*` 에 **도달 자체가 불가**라
  //   리뷰웹시스템[3버전]에서 이 정리를 부르려면 Track B 경로가 필요하다(로직 복제 0).
  reviewTypeCleanup: _handler(_diagRoutes, 'reviewTypeCleanup'),
  // ★ 065 후속: 담당자 실명(박세희·박은비) → 닉네임(만두·망고) 정리 — 원본은 `/api/diag/manager-cleanup`.
  //   같은 이유(인트라넷 SSO 토큰은 `/api/diag/*` 미도달)로 Track B 경로를 함께 연다.
  managerCleanup: _handler(_diagRoutes, 'managerCleanup'),
  deliveryTypeCleanup: _handler(_diagRoutes, 'deliveryTypeCleanup'),   // 135 — 옛 배송유형 표기 정리
};
router.get('/settings/my-nickname', authMiddleware, internalMiddleware, (req, res, next) =>
  _setHandlers.nicknameGet(req, res, next));
router.post('/settings/my-nickname', authMiddleware, internalMiddleware, (req, res, next) =>
  _setHandlers.nicknameSet(req, res, next));
router.get('/settings/provider-info', authMiddleware, adminOrMasterMiddleware, (req, res, next) =>
  _setHandlers.providerInfo(req, res, next));
router.post('/settings/company-business-no', authMiddleware, adminOrMasterMiddleware, (req, res, next) =>
  _setHandlers.businessNo(req, res, next));
router.post('/settings/cash-receipt-guide', authMiddleware, adminOrMasterMiddleware, (req, res, next) =>
  _setHandlers.cashGuide(req, res, next));
router.post('/settings/guide-image', authMiddleware, adminOrMasterMiddleware, (req, res, next) =>
  _setHandlers.guideImage(req, res, next));
router.get('/settings/notices', authMiddleware, adminOrMasterMiddleware, (req, res, next) =>
  _setHandlers.notices(req, res, next));
router.post('/settings/notices/save', authMiddleware, adminOrMasterMiddleware, (req, res, next) =>
  _setHandlers.noticeSave(req, res, next));
router.post('/settings/notices/delete', authMiddleware, adminOrMasterMiddleware, (req, res, next) =>
  _setHandlers.noticeDelete(req, res, next));
router.get('/settings/home-banner', authMiddleware, adminOrMasterMiddleware, (req, res, next) =>
  _setHandlers.homeBanner(req, res, next));
router.post('/settings/home-banner/save', authMiddleware, adminOrMasterMiddleware, (req, res, next) =>
  _setHandlers.homeBannerSave(req, res, next));
// ★ 087: 원본과 같은 권한(admin/master). dryRun 기본은 원본 핸들러가 판정한다.
router.post('/settings/review-type-cleanup', authMiddleware, adminOrMasterMiddleware, (req, res, next) =>
  _setHandlers.reviewTypeCleanup(req, res, next));
// ★ 065 후속: 원본과 같은 권한(admin/master). 기존 행을 건드리므로 dryRun 기본도 원본이 판정한다.
router.post('/settings/manager-cleanup', authMiddleware, adminOrMasterMiddleware, (req, res, next) =>
  _setHandlers.managerCleanup(req, res, next));
router.post('/settings/delivery-type-cleanup', authMiddleware, adminOrMasterMiddleware, (req, res, next) =>
  _setHandlers.deliveryTypeCleanup(req, res, next));

/* ── 직원 공지(로그인 팝업) — 옛 관리자 대시보드에서 작업보드로 이관 (결정 265 · 사용자 확정 2026-10-20) ──
   ★ 표·로직은 그대로다 — `admin_notices`·`admin_notice_reads` 와 `/api/admin/notices*` 핸들러에 위임한다(사본 0).
   ★ Track B 경로에 두는 이유 = 위 설정과 같다(인트라넷 SSO 토큰은 `/api/admin/*` 미도달).
   ★ 권한:
       · 팝업(안 읽은 공지 조회 · 읽음 기록) = 내부인 전원(master/admin/staff) — 원본은 authMiddleware 만이지만 광고주는 받을 이유가 없다.
       · 작성·수정·삭제·전체 목록 = adminOrMaster. 원본은 masterOnly 였으나 작업보드에는 마스터 로그인이 사실상 없다 —
         관리자 판정은 결정 257 과 같은 인트라넷 지정 관리자(verifyIntranetIdentity)를 따른다.
   ★ 화면 모듈(admin-settings.js)은 POST 두 개로 부른다 — 저장(id 있으면 수정)·삭제를 원본 PUT/DELETE 핸들러로 넘긴다. */
const _staffNotice = {
  unread: _handler(_adminRoutes, 'noticesUnread'),
  read:   _handler(_adminRoutes, 'noticesRead'),
  all:    _handler(_adminRoutes, 'noticesAll'),
  create: _handler(_adminRoutes, 'noticeCreate'),
  update: _handler(_adminRoutes, 'noticeUpdate'),
  remove: _handler(_adminRoutes, 'noticeDelete'),
};
function _staffNoticeId(req) {
  const id = req.body && req.body.id;
  if (id == null || id === '') return null;
  return /^\d{1,9}$/.test(String(id)) ? String(id) : undefined;
}
router.get('/staff-notices/unread', authMiddleware, internalMiddleware, (req, res, next) =>
  _staffNotice.unread(req, res, next));
router.post('/staff-notices/read', authMiddleware, internalMiddleware, (req, res, next) =>
  _staffNotice.read(req, res, next));
router.get('/settings/staff-notices', authMiddleware, adminOrMasterMiddleware, (req, res, next) =>
  _staffNotice.all(req, res, next));
router.post('/settings/staff-notices/save', authMiddleware, adminOrMasterMiddleware, (req, res, next) => {
  const id = _staffNoticeId(req);
  if (id === undefined) return res.status(400).json({ success: false, error: '공지 번호가 올바르지 않습니다.' });
  if (id === null) return _staffNotice.create(req, res, next);
  req.params = Object.assign({}, req.params, { id });
  return _staffNotice.update(req, res, next);
});
router.post('/settings/staff-notices/delete', authMiddleware, adminOrMasterMiddleware, (req, res, next) => {
  const id = _staffNoticeId(req);
  if (!id) return res.status(400).json({ success: false, error: '공지 번호가 올바르지 않습니다.' });
  req.params = Object.assign({}, req.params, { id });
  return _staffNotice.remove(req, res, next);
});

/* ══════════════════════════════════════════════════════════════
   시스템 오류로그 — 리뷰웹시스템[3버전] 「로그」 탭의 두 번째 서브탭

   ★ 데이터는 이미 쌓이고 있는 `error_logs`(마이그레이션 026/028) 그대로다.
     신규 테이블·신규 수집 경로 0 — 화면만 관리자 대시보드에서 작업보드로 옮긴다
     (사용자 확정 2026-08: 리뷰웹시스템[3버전]이 메인, 관리자 대시보드 폐기).
   ★ 로직은 한 줄도 베끼지 않고 기존 `/api/admin/error-logs*` 핸들러에 위임한다.
   ★ Track B 경로에 두는 이유 = C/S·설정과 같다: 인트라넷 SSO 토큰(`via:'intranet'`)은
     `/api/admin/*` 에 **도달 자체가 불가능**하다(authMiddleware 격리).
   ★ 권한은 원본과 1:1 로 **adminOrMaster** — 경로·스택·요청 컨텍스트가 실려
     AE 의 "담당 탭" 스코프로 나눌 수 있는 데이터가 아니다(등록리뷰어DB와 같은 판단).
   ★ 목록은 기본으로 **관리자 대시보드에서 난 오류를 제외**한다(utils/adminUiErrorFilter).
     프론트가 `includeAdminUi=1` 을 주면 그때만 포함 — 제외 건수는 응답이 함께 준다.
   ══════════════════════════════════════════════════════════════ */
const _errHandlers = {
  list:    _handler(_adminRoutes, 'errorLogsList'),
  detail:  _handler(_adminRoutes, 'errorLogDetail'),
  analyze: _handler(_adminRoutes, 'errorLogAnalyze'),
  status:  _handler(_adminRoutes, 'errorLogStatus'),
  resolve: _handler(_adminRoutes, 'errorLogResolve'),
};
router.get('/error-logs', authMiddleware, adminOrMasterMiddleware, (req, res, next) => {
  // ★ 기본 제외 = 이 화면의 정책. 원본 라우트는 opt-in(기본 미적용)이라 다른 소비처는 무영향.
  //   `includeAdminUi=1` 이면 원래대로 전부 보여준다(화면의 '제외분 포함해 보기').
  req.query = { ...req.query, excludeAdminUi: req.query.includeAdminUi ? '' : '1' };
  return _errHandlers.list(req, res, next);
});
router.get('/error-logs/detail', authMiddleware, adminOrMasterMiddleware, (req, res, next) =>
  _errHandlers.detail(req, res, next));
router.post('/error-logs/analyze', authMiddleware, adminOrMasterMiddleware, (req, res, next) =>
  _errHandlers.analyze(req, res, next));
router.post('/error-logs/status', authMiddleware, adminOrMasterMiddleware, (req, res, next) =>
  _errHandlers.status(req, res, next));
router.post('/error-logs/resolve', authMiddleware, adminOrMasterMiddleware, (req, res, next) =>
  _errHandlers.resolve(req, res, next));

/* ══════════════════════════════════════════════════════════════
   등록리뷰어DB — 리뷰웹시스템[3버전] 상단탭

   ★ **내부 직원 모두**(`internalMiddleware` — master/admin/staff). 광고주는 못 본다.
     종전에는 관리자 전용이었다. 주민번호 조회·삭제·번호 변경까지 AE 에게 여는 것을 알리고
     사용자가 「관리자와 똑같이」로 확정했다(결정 527 · 2026-12-23). 누가 했는지는 로그의 _by 로 남는다.
   ★ Track B 라우트에 두는 이유: 리뷰웹시스템[3버전]은 `/api/trackb/*` 하고만 통신하고,
     인트라넷 SSO 토큰(`via:'intranet'`)도 authMiddleware가 그 경로로만 격리한다.
     기존 `/api/reviewer/list`는 전 행을 한 번에 반환(검색·페이지 없음)이라 그대로 쓸 수 없다.
   ══════════════════════════════════════════════════════════════ */
router.get('/reviewers', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const status = String(req.query.status || '').trim();

    const where = [];
    const params = [];
    if (q) {
      // 이름 부분일치 또는 연락처 숫자 부분일치(하이픈 유무 무관).
      // ★ 자리표시자를 안 쓸 파라미터는 push 하지 않는다 — 숫자 없는 이름 검색에서
      //   "bind message supplies N parameters" 로 통째로 500 난다.
      // ★★ 숫자 부분일치는 4자리부터(2026-08-19 실측 사고): 'E2E블로거' 같은 혼합 검색어에서
      //   추출된 짧은 숫자('22')가 연락처·계좌 부분일치로 번져 **무관한 리뷰어 수십 명**이 결과에
      //   섞였고, 그 목록을 신뢰한 정리 스크립트가 실제 리뷰어를 오삭제했다(R2 백업으로 복구).
      //   작업보드 표 검색의 "4자리 이상 숫자만 비교" 규칙과 같은 기준 — 문서화된 용례
      //   '전화 뒤4자리 검색'은 그대로 살아 있다.
      const d = q.replace(/[^0-9]/g, '');
      const ors = [];
      params.push('%' + q + '%');
      const nameLikeParam = params.length;
      ors.push(`name ILIKE $${nameLikeParam}`);
      // 타계정 이름으로도 그 타계정을 등록한 본계정 행을 찾는다. JSON 배열이 아니었던
      // 구형/비정상 데이터도 빈 배열로 취급해 검색 자체가 500으로 깨지지 않게 한다.
      // 같은 본계정에 여러 타계정이 맞아도 EXISTS 이므로 본계정 행은 한 번만 나온다.
      ors.push(`EXISTS (
        SELECT 1
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(reviewers.sub_accounts)='array'
                                         THEN reviewers.sub_accounts ELSE '[]'::jsonb END) AS sub(value)
         WHERE COALESCE(sub.value->>'name', '') ILIKE $${nameLikeParam}
      )`);
      if (d.length >= 4) {
        params.push('%' + d + '%');
        ors.push(`REGEXP_REPLACE(phone,'[^0-9]','','g') LIKE $${params.length}`);
        // 등록 계좌번호 부분일치(블랙리뷰어 추적 — 이름·번호를 바꿔 재가입해도 계좌로 찾는다)
        params.push('%' + d + '%');
        ors.push(`REGEXP_REPLACE(COALESCE(bank_account,''),'[^0-9]','','g') LIKE $${params.length}`);
        // 결정 523 — 타계정 계좌 · 예전 구매양식에 쓴 계좌로도 찾는다(주문은 6자리부터 — 짧은 숫자가 무관한 사람으로 번지지 않게)
        const acctParam = params.length;
        ors.push(`EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(reviewers.sub_accounts)='array' THEN reviewers.sub_accounts ELSE '[]'::jsonb END) AS sa(value)
                           WHERE REGEXP_REPLACE(COALESCE(sa.value->>'bankAccount',''),'[^0-9]','','g') LIKE $${acctParam})`);
        if (d.length >= require('../services/accountBlock.service').ORDER_SEARCH_MIN) {
          ors.push(`reviewers.id IN (SELECT os.owner_reviewer_id FROM order_submissions os
                     WHERE os.deleted_at IS NULL AND os.owner_reviewer_id IS NOT NULL AND regexp_replace(COALESCE(os.account, ''), '[^0-9]', '', 'g') LIKE $${acctParam})`);
        }
      }
      where.push('(' + ors.join(' OR ') + ')');
    }
    if (status) { params.push(status); where.push(`status = $${params.length}`); }
    // ── 자동 블랙리뷰어 필터(091-2) ──
    //   blacklist/available = blacklist 테이블 EXISTS(가벼움).
    //   candidate(미작성 1건↑)/overdue(기한경과 1건↑)는 review_index 파생 서브쿼리 —
    //   ★ 판정은 본인 명의 phone8 기준(타계정 미작성건은 표의 건수 표시에만 합산 · 문서화된 한계).
    const flag = String(req.query.flag || '').trim();
    if (flag === 'blacklist' || flag === 'available') {
      const ex = `EXISTS (SELECT 1 FROM blacklist b WHERE RIGHT(REGEXP_REPLACE(b.phone,'[^0-9]','','g'), 8) = reviewers.phone8)`;
      where.push(flag === 'blacklist' ? ex : `NOT ${ex}`);
    } else if (flag === 'candidate' || flag === 'overdue') {
      const { getCriteria } = require('../services/reviewerGate.service');
      const c = await getCriteria();
      // ★ 결정 423 — 경과일수의 시작일 = utils/reviewClockStart 단일 출처(_reviewHistory 와 같은 식 · 기본 = 제출 시각 그대로 ·
      //   네이버예약리뷰 = 이용일 KST 0시 · 이용일 모름 = NULL = 세지 않음).
      const unsub = `NOT (ri.is_submitted = TRUE OR ri.review_file_id IS NOT NULL) AND clk.start_at IS NOT NULL`;
      let cond;
      if (flag === 'candidate') {          // 미작성(30일↑) 1건 이상
        params.push(String(c.nowriteDays));
        cond = `${unsub} AND clk.start_at < NOW() - ($${params.length} || ' days')::interval`;
      } else {                             // "기한경과만"(14일↑ ~ 30일 미만 — 미작성 승격분 제외)
        params.push(String(c.overdueDays));
        const pOver = params.length;
        params.push(String(c.nowriteDays));
        cond = `${unsub} AND clk.start_at < NOW() - ($${pOver} || ' days')::interval
                        AND clk.start_at >= NOW() - ($${params.length} || ' days')::interval`;
      }
      const { clockStartLateralSql } = require('../utils/reviewClockStart');
      where.push(`reviewers.phone8 IN (
        SELECT ri.phone8 FROM review_index ri
        LEFT JOIN order_submissions os ON os.sheet_id = ri.sheet_id AND os.tab_name = ri.tab_name
              AND os.sheet_row = ri.row_index AND os.deleted_at IS NULL
        JOIN LATERAL (${clockStartLateralSql({ alias: 'ri', submittedAt: 'os.submitted_at' })}) clk ON TRUE
        WHERE ${cond}
        GROUP BY ri.phone8)`);
    }
    const w = where.length ? 'WHERE ' + where.join(' AND ') : '';

    const { rows: cnt } = await pool.query(`SELECT COUNT(*)::int AS n FROM reviewers ${w}`, params);
    params.push(limit); params.push(offset);
    const { rows } = await pool.query(
      `SELECT id, name, phone, phone8, reviewer_no AS "reviewerNo", status, consent,
              income_type AS "incomeType", resident_num AS "residentNum",
              address, bank_name AS "bankName", bank_account AS "bankAccount",
              account_holder AS "accountHolder",
              COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(sub_accounts)='array'
                       THEN sub_accounts ELSE '[]'::jsonb END), 0) AS "subCount",
              sub_accounts AS "subAccounts",
              admin_memo AS "memo", registered_at AS "registeredAt"
         FROM reviewers ${w}
        ORDER BY registered_at DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`, params);

    // ── 정지 감사 칸(결정 450): 정지 행의 사유·담당자·시각 — 별도 fail-soft 조회(칸이 없어도·실패해도 목록은 산다) ──
    {
      const aud = await require('../services/reviewerSuspension.service').auditForSuspended(rows);
      rows.forEach((r) => {
        const a = aud.get(String(r.id));
        if (a) { r.statusReason = a.status_reason || null; r.statusChangedBy = a.status_changed_by || null; r.statusChangedAt = a.status_changed_at || null; }
      });
    }
    // 결정 523 — 차단된 계좌 표시(실패해도 목록은 산다 · 표시만 생략)
    try {
      const ab = await require('../services/accountBlock.service').blockedAmong(rows.map(r => r.bankAccount));
      if (ab.size) rows.forEach(r => { if (ab.has(String(r.bankAccount || '').replace(/[^0-9]/g, ''))) r.acctBlocked = true; });
    } catch (e) { logger.warn('[reviewers] 차단 계좌 표시 실패(fail-soft): ' + e.message); }
    // ── 자동 블랙리뷰어 주석(091-2): 누적참여(타계정 포함)·미작성/기한경과·블랙리스트 상태 ──
    //   페이지 행(≤200)만 배치 집계 — 저장 없음(컬럼 박제 금지, 조회 시 파생).
    //   ★ 실패는 fail-soft + statsUnavailable — 프론트가 '?' 표기(0·정상으로 꾸미지 않는다, 088 규율).
    let statsUnavailable = false;
    try {
      const { annotateReviewerRows } = require('../services/reviewerGate.service');
      const anns = await annotateReviewerRows(rows.map(r => ({
        phone8: r.phone8,
        subPhone8s: (Array.isArray(r.subAccounts) ? r.subAccounts : [])
          .map(s => String((s && s.phone) || '').replace(/[^0-9]/g, '').slice(-8))
          .filter(p => p.length === 8),
      })));
      rows.forEach((r, i) => {
        r.reviewStats = anns[i].stats;
        r.blCandidate = anns[i].candidate;
        r.blacklisted = anns[i].blacklisted;
      });
    } catch (e) {
      statsUnavailable = true;
      logger.warn('[reviewers] 블랙리뷰어 주석 집계 실패(fail-soft): ' + e.message);
    }
    res.json({ ok: true, items: rows, total: cnt[0].n, limit, offset, ...(statsUnavailable ? { statsUnavailable: true } : {}) });
  } catch (err) { next(err); }
});

/* 리뷰어 코드 기반 — Phase 1. 기존 phone8 판정·참여 흐름은 전혀 읽거나 쓰지 않는다.
   GET은 전역 충돌/비정상 하위계정을 찾아내기 위한 dry-run이고, POST는 환경변수 승인+명시 confirm
   없이는 절대 쓰지 않는다. 일괄 자동부여는 이 경로에 deliberately 두지 않는다. */
function _reviewerIdentityError(res, err, next) {
  const code = err && err.code;
  if (code === 'not_found') return res.status(404).json({ ok: false, code, error: err.message });
  if (['bad_id', 'bad_member_no', 'bad_name', 'bad_phone', 'invalid_identity_seed', 'no_change'].includes(code)) return res.status(400).json({ ok: false, code, error: err.message, issues: err.issues });
  if (['bootstrap_disabled', 'change_disabled', 'phone8_conflict', 'identity_seed_mismatch', 'identity_inactive', 'identity_not_found'].includes(code)) {
    return res.status(409).json({ ok: false, code, error: err.message, conflicts: err.conflicts });
  }
  return next(err);
}

router.get('/reviewers/identity-codes/dry-run', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const identitySvc = require('../services/reviewerIdentity.service');
    const out = await identitySvc.previewBootstrap();
    res.json({ ok: true, ...out });
  } catch (err) { _reviewerIdentityError(res, err, next); }
});

router.get('/reviewers/identity-codes/:id', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const identitySvc = require('../services/reviewerIdentity.service');
    res.json({ ok: true, ...(await identitySvc.listForOwner(String(req.params.id || '').trim())) });
  } catch (err) { _reviewerIdentityError(res, err, next); }
});

router.post('/reviewers/identity-codes/:id/bootstrap', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const reviewerId = String(req.params.id || '').trim();
    const identitySvc = require('../services/reviewerIdentity.service');
    if ((req.body || {}).confirm !== true) {
      const out = await identitySvc.previewBootstrap({ reviewerId });
      return res.json({ ok: false, needConfirm: true, ...out });
    }
    res.json({ ok: true, ...(await identitySvc.bootstrapOne({ reviewerId, by: _by(req) })) });
  } catch (err) { _reviewerIdentityError(res, err, next); }
});

// 코드가 있는 참여자만 이름·번호를 바꿀 수 있다. 최초 호출은 읽기 전용 미리보기이고,
// 실제 쓰기는 명시 confirm + 서버 환경승인 둘 다 필요하다.
router.post('/reviewers/identity-codes/:id/change', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const identitySvc = require('../services/reviewerIdentity.service');
    const reviewerId = String(req.params.id || '').trim();
    const b = req.body || {};
    if (b.confirm !== true) {
      return res.json({ ok: false, needConfirm: true, ...(await identitySvc.previewIdentityChange({
        reviewerId, memberNo: b.memberNo, name: b.name, phone: b.phone,
      })) });
    }
    res.json({ ok: true, ...(await identitySvc.applyIdentityChange({
      reviewerId, memberNo: b.memberNo, name: b.name, phone: b.phone, by: _by(req),
    })) });
  } catch (err) { _reviewerIdentityError(res, err, next); }
});

/* 리뷰어 홈 바로가기 — 내부 직원만 발급할 수 있는, 해당 탭 한정의 짧은 로그인 교환권.
   URL에 이름/번호를 그대로 싣거나 관리자 브라우저의 localStorage를 바꾸지 않는다. */
router.post('/reviewers/home-link', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const id = String((req.body && req.body.id) || '').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      return res.status(400).json({ ok: false, error: '리뷰어 id가 올바르지 않습니다.' });
    }
    // 관리자용 "홈 열기"는 참여 가능 여부와 별개로 **등록된 리뷰어**를 관찰하는 기능이다.
    // status는 구형 데이터에 여러 표현(NULL/활성/기타)이 섞여 있어 로그인 가능 여부 판정에 쓰지 않는다.
    // 발급 권한은 내부 직원, 교환 시에도 등록 레코드를 다시 확인하므로 임의 계정 발급은 불가하다.
    const { rows } = await pool.query(
      `SELECT name, phone8 FROM reviewers WHERE id = $1 LIMIT 1`, [id]
    );
    if (!rows.length) return res.status(404).json({ ok: false, error: '등록 리뷰어를 찾을 수 없습니다.' });
    const reviewer = rows[0];
    const ticket = jwt.sign(
      { scope: 'reviewer_home_admin', name: reviewer.name, phone8: reviewer.phone8 },
      process.env.JWT_SECRET,
      { expiresIn: '5m', issuer: 'review-web-system' }
    );
    logger.info(`[reviewers/home-link] ${_by(req)} — ${String(reviewer.phone8 || '').slice(-4)}`);
    res.json({ ok: true, ticket });
  } catch (err) { next(err); }
});

/* ══ 이용 현황(결정 527) — 조회 전용 · 내부 직원 모두(광고주 403) ══ */
router.get('/usage-dashboard', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    res.json({ ok: true, ...(await require('../services/usageDashboard.service').view()) });
  } catch (err) { next(err); }
});

/* ══ 계좌 차단(결정 523) — 등록리뷰어DB 와 같은 권한(내부 직원 · 결정 527). 입금 보류를 푸는 holds·decide 만 입금관리와 같은 admin/master ══ */
const _acctBlock = () => require('../services/accountBlock.service');
const _acctBlockRoute = fn => async (req, res, next) => {
  try { res.json({ ok: true, ...(await fn(req)) }); }
  catch (err) {
    if (err instanceof _acctBlock().AccountBlockError) return res.status(400).json({ ok: false, error: err.message });
    next(err);
  }
};
router.get('/account-blocks', authMiddleware, internalMiddleware, _acctBlockRoute(async () => ({ items: await _acctBlock().list() })));
router.get('/account-blocks/lookup', authMiddleware, internalMiddleware, _acctBlockRoute(req => _acctBlock().lookup(req.query.q)));
router.get('/account-blocks/one', authMiddleware, internalMiddleware, _acctBlockRoute(async req => ({ item: await _acctBlock().one(req.query.account) })));
router.get('/account-blocks/holds', authMiddleware, adminOrMasterMiddleware, _acctBlockRoute(async () => ({ items: await _acctBlock().listHolds() })));
router.post('/account-blocks', authMiddleware, internalMiddleware, _acctBlockRoute(async req => {
  const b = req.body || {};
  const item = await _acctBlock().save({ account: b.account, reason: b.reason, allow: b.allow, by: _by(req) });
  logger.info(`[account-blocks] ${_by(req)} — 저장 …${item.account.slice(-4)}`);
  return { item };
}));
router.post('/account-blocks/release', authMiddleware, internalMiddleware, _acctBlockRoute(async req => {
  const out = await _acctBlock().release({ account: (req.body || {}).account, by: _by(req) });
  logger.info(`[account-blocks] ${_by(req)} — 해제(보류 ${out.released}건)`);
  return out;
}));
router.post('/account-blocks/decide', authMiddleware, adminOrMasterMiddleware, _acctBlockRoute(async req => {
  const b = req.body || {};
  await _acctBlock().decide({ blockId: b.blockId, targetKey: b.targetKey, decision: b.decision, by: _by(req) });
  return {};
}));

/* 전역 블랙리스트 토글(등록리뷰어DB 참여설정 스위치) — 즉시 적용(사용자 확정: 확인창 없음).
   ★ 해제 = 다시 참여 가능(2026-10-01 사용자 확정) — 공고별 참여 불가까지 서비스가 함께 푼다.
   기존 blacklist 테이블 재사용 · 효력 = 공고별 [🚫 리뷰어] 팝업 상단 자동 표시(Q1=B —
   전 공고 자동 차단은 여전히 CAMPAIGN_REVIEWER_GATE_GLOBAL=1 옵트인 뒤에만). */
router.post('/reviewers/blacklist', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { setGlobalBlacklist } = require('../services/reviewerGate.service');
    const b = req.body || {};
    const out = await setGlobalBlacklist({ phone: b.phone, on: b.on === true, reason: b.reason, by: _by(req) });
    logger.info(`[reviewers/blacklist] ${_by(req)} — ${String(b.phone || '').slice(-4)} ${out.on ? '등록' : '해제'}`);
    // 해제는 공고별 참여 불가까지 함께 푼다(서비스 한 곳) — 푼 개수(campaignBlocksReleased)를 화면이 말한다.
    res.json({ ok: true, ...out });
  } catch (err) {
    if (/전화번호/.test(err && err.message)) return res.status(400).json({ ok: false, error: err.message });
    next(err);
  }
});

/* 리뷰어 「정지」/「정지 해제」(결정 450 · 사용자 확정 2026-12-01) — 직원이 고를 수 있는 값은 이 둘뿐이다(탈퇴 선택지 없음).
   정지하면 reviewers.status = '정지' → 로그인(448)뿐 아니라 참여·구매양식·리뷰 제출 입구가 **즉시** 막는다(로그인표가 유효해도).
   실행부 = reviewerSuspension.service.setReviewerSuspended(사유 필수 · 이전 값 보관 · 해제하면 복원 · 탈퇴 행 409 · 멱등).
   마이그레이션 233 전 = 200 {ok:false, code:'not_ready'}(reviewers/phone 과 같은 방식). 권한 = 블랙리스트와 같은 내부 직원(결정 527). */
router.post('/reviewers/status', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { setReviewerSuspended } = require('../services/reviewerSuspension.service');
    const b = req.body || {};
    const out = await setReviewerSuspended({ id: b.id, suspend: b.suspend, reason: b.reason, by: _by(req) });
    res.status(out.http).json(out.body);
  } catch (err) { next(err); }
});

// 관리자 메모만 수정(사용자 확정: 다른 필드는 조회 전용 — 정산·신원 필드를 여기서 고치지 않는다)
router.post('/reviewers/memo', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const id = String((req.body && req.body.id) || '').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      return res.status(400).json({ ok: false, error: 'id(UUID)가 필요합니다.' });
    }
    const memo = String((req.body && req.body.memo) || '').slice(0, 2000);
    const { rowCount } = await pool.query('UPDATE reviewers SET admin_memo = $2 WHERE id = $1', [id, memo]);
    if (!rowCount) return res.status(404).json({ ok: false, error: '해당 리뷰어를 찾을 수 없습니다.' });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

/* 로그인 번호 변경(승격 방식) — 내부 직원(결정 527). 판정·실행은 reviewerPhoneChange.service 단일 출처.
   ★ 2단: confirm 없이 부르면 **쓰기 0**으로 차단 사유(blockers)와 영향 건수만 돌려준다(needConfirm).
   ★ blockers 가 있으면 confirm 이어도 409 로 거부 — 전부 "그대로 두면 데이터가 어긋나는" 조건이라
     force 우회를 두지 않는다(유효 홀드는 10~15분 뒤 저절로 풀린다).
   ★ 리뷰어 화면(무인증 /api/reviewer/profile)에 두지 않는 이유: 그 경로는 이름+뒤8자리가 전부이고
     서버가 `WHERE phone8 = $1` 만 보므로, 번호 변경을 열면 뒤 8자리만 아는 제3자가 남의 계정을
     자기 번호로 가져갈 수 있다(주민번호·계좌·리뷰비까지). 그래서 직원 로그인 뒤에만 둔다. */
router.post('/reviewers/phone', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const svc = require('../services/reviewerPhoneChange.service');
    const b = req.body || {};
    const id = String(b.id || '').trim();
    if (b.confirm !== true) {
      const pre = await svc.previewPhoneChange({ id, newPhone: b.phone });
      return res.json({ ok: false, needConfirm: true, ...pre });
    }
    const out = await svc.applyPhoneChange({ id, newPhone: b.phone, by: _by(req) });
    if (!out.ok) return res.status(409).json(out);
    res.json(out);
  } catch (err) {
    const code = err && err.code;
    if (code === 'not_found') return res.status(404).json({ ok: false, code, error: err.message });
    if (code === 'bad_id' || code === 'bad_phone' || code === 'same_phone') {
      return res.status(400).json({ ok: false, code, error: err.message });
    }
    if (code === '42P01') {
      return res.json({ ok: false, code: 'not_ready', error: '번호 변경 준비 전입니다(migration 126 미적용) — 배포 완료 후 다시 시도해주세요.' });
    }
    next(err);
  }
});

/* 리뷰어 삭제(완전삭제) — master/admin(사용자 확정).
   ★★ **이력은 함께 지워지지 않는다.** 주문·참여·문의는 전부 `phone8`(연락처 뒤 8자리)로 매달려
     있고 `reviewers(id)` 를 FK 로 참조하는 테이블이 하나도 없다(001 스키마 확인). 그래서 이 행만
     사라지고 그 사람의 기록은 그대로 남는다 — 지운 결과가 "흔적 없이 사라짐"이 아니라
     **"등록만 취소됨"**(로그인·참여 게이트가 미등록으로 판정)이다. 관리자가 이걸 모르고 누르면
     "지웠는데 왜 로그에 남아 있냐"가 되므로 **건수를 먼저 보여준다**.
   ★ 2단 확인: force 없이 부르면 이력 건수만 세어 `needConfirm` 으로 돌려주고 **아무것도 지우지 않는다**
     (프론트가 그 숫자를 보여주고 다시 묻는다). 이력이 0이면 그 자리에서 바로 지운다.
   ★ 집계는 **fail-soft** — 옛 배포·테이블 부재로 카운트 쿼리가 실패해도 삭제 기능 자체가 죽지 않게
     하되, 세지 못한 사실을 `countsPartial` 로 알린다(0건으로 조용히 속이지 않는다). */
router.post('/reviewers/delete', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const id = String((req.body && req.body.id) || '').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      return res.status(400).json({ ok: false, error: 'id(UUID)가 필요합니다.' });
    }
    const force = (req.body && req.body.force) === true;

    const { rows: who } = await pool.query('SELECT id, name, phone, phone8 FROM reviewers WHERE id = $1', [id]);
    if (!who.length) return res.status(404).json({ ok: false, error: '해당 리뷰어를 찾을 수 없습니다.' });
    const r = who[0];
    const p8 = String(r.phone8 || '');

    // 코드 신원이 하나라도 있으면 DB FK에 맡겨 500으로 끝내지 않고, 관리자가 먼저 inactive/
    // separated 절차를 밟도록 명확히 막는다. 코드·별칭·제출 이력을 남긴 채 reviewer만 지우는 것은 금지.
    try {
      const linked = await pool.query(
        'SELECT 1 FROM reviewer_identities WHERE owner_reviewer_id = $1 LIMIT 1', [id]
      );
      if (linked.rows.length) {
        return res.status(409).json({ ok: false, code: 'identity_delete_blocked',
          error: '코드가 부여된 리뷰어는 삭제할 수 없습니다. 참여자를 비활성/분리한 뒤 별도 보존 절차로 처리해주세요.' });
      }
    } catch (identityErr) {
      if (!identityErr || identityErr.code !== '42P01') throw identityErr;
    }

    // 이력 집계(삭제 대상이 아니라 **경고 재료**). 쿼리 하나가 실패해도 나머지는 센다.
    const counts = { orders: 0, applications: 0, inquiries: 0 };
    let countsPartial = false;
    if (p8) {
      const probes = [
        // ★ order_submissions 에는 phone8 컬럼이 없다(전체 번호 `phone` 뿐) — 종전 `WHERE phone8 =` 는
        //   42703 으로 **항상** 실패해 확인창이 "구매양식 제출 0건"으로 조용히 속였다(진짜 PG 검증으로 발견).
        ['orders', `SELECT COUNT(*)::int AS n FROM order_submissions
                     WHERE RIGHT(regexp_replace(COALESCE(phone,''), '[^0-9]', '', 'g'), 8) = $1
                       AND deleted_at IS NULL`],
        ['applications', 'SELECT COUNT(*)::int AS n FROM campaign_applications WHERE phone8 = $1 OR owner_phone8 = $1'],
        ['inquiries', 'SELECT COUNT(*)::int AS n FROM cs_threads WHERE reviewer_phone8 = $1'],
      ];
      for (const [key, sql] of probes) {
        try { const { rows } = await pool.query(sql, [p8]); counts[key] = rows[0].n | 0; }
        catch (e) { countsPartial = true; logger.warn(`[reviewers/delete] ${key} 집계 실패: ${e.message}`); }
      }
    }
    const historyTotal = counts.orders + counts.applications + counts.inquiries;

    if (!force && (historyTotal > 0 || countsPartial)) {
      return res.json({
        ok: false, needConfirm: true, counts, countsPartial, historyTotal,
        reviewer: { id: r.id, name: r.name, phone: r.phone },
      });
    }

    /* ★ 계좌 변경 기록(reviewer_account_change_audit)이 이 리뷰어를 RESTRICT 로 붙잡는다 — 돈이 어디로
       갔는지 추적하는 기록이라 리뷰어를 지워도 남아야 한다(완화 금지). 종전에는 DELETE 가 23001 로 죽어
       화면에 "서버오류"만 떴다(2026-10-01 이미정 건, 누적 20회). 그 사유를 문장으로 말한다.
       ★ 재가입은 해결책이 아니다 — 공고별 차단·이력은 전화번호(phone8)에 매달려 있어 다시 가입해도 그대로다. */
    let rowCount;
    try {
      ({ rowCount } = await pool.query('DELETE FROM reviewers WHERE id = $1', [id]));
    } catch (delErr) {
      if (delErr && (delErr.code === '23001' || delErr.code === '23503')) {
        const audit = /reviewer_account_change_audit/.test(String(delErr.message || delErr.constraint || ''));
        return res.status(409).json({ ok: false, code: 'delete_blocked_by_history',
          error: audit
            ? '계좌 변경 기록이 있어 삭제할 수 없습니다(입금 추적을 위해 보존). 다시 가입할 필요도 없습니다 — 블랙리스트·공고별 차단은 이 화면에서 풀 수 있습니다.'
            : '이 리뷰어를 참조하는 보존 기록이 있어 삭제할 수 없습니다. 다시 가입할 필요는 없습니다 — 필요한 변경은 이 화면에서 하세요.' });
      }
      throw delErr;
    }
    if (!rowCount) return res.status(404).json({ ok: false, error: '해당 리뷰어를 찾을 수 없습니다.' });
    logger.warn(`[reviewers/delete] ${req.admin && req.admin.name} 가 리뷰어 삭제 — ${r.name}/${r.phone} (이력 ${historyTotal}건 잔존)`);
    res.json({ ok: true, deleted: 1, counts, historyTotal });
  } catch (err) { next(err); }
});

/* ══════════════════════════════════════════════════════════════
   모집공고별 참여가능 리뷰어 게이트 (블랙리스트 건별 관리, migration 091)
   ★ 전부 내부 담당자(master/admin/staff) — 사용자 확정(2026-08)으로 AE 도 공고별 참여 리뷰어를
     관리한다(광고주·리뷰어는 차단). 검색이 **계좌번호**까지 받지만 응답의 연락처·계좌는 뒤4자리만이고,
     PII 를 늘리지 않는다는 규율은 그대로다(전사 원장 조회인 등록리뷰어DB 는 여전히 adminOrMaster).
   ★ Track B 경로 하나로 관리자 대시보드(admin_token)·리뷰웹시스템[3버전](인트라넷 SSO)
     양쪽이 그대로 닿는다(리뷰타입 정리 RTC_EP와 같은 판단 — 호스트별 재기준 불필요).
   ★ 42P01(마이그레이션 미적용)은 not_ready 로 말한다 — /api/trackb/* 는 isAdminApi 밖이라
     그대로 올리면 마스킹된 200 "서버 오류"가 되어 원인을 알 길이 없다(088 규율).
   ══════════════════════════════════════════════════════════════ */
function _rgNotReady(res, err) {
  if (err && err.code === '42P01') {
    res.json({ ok: false, code: 'not_ready', error: '참여 리뷰어 게이트 준비 전입니다(migration 091 미적용) — 배포 완료 후 다시 시도해주세요.' });
    return true;
  }
  return false;
}

router.get('/campaigns/:id/reviewer-gate', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { listGates, getCriteria, listGlobalBlacklist } = require('../services/reviewerGate.service');
    const data = await listGates(String(req.params.id));
    // 전역 블랙리스트를 팝업 상단에 자동 표시(후속조치, Q1=B — 표시일 뿐 자동 차단 아님).
    // 조회 실패는 fail-soft(필드 미동봉 → 프론트가 구역을 안 그림 — 빈 배열로 "블랙 0명" 꾸미지 않는다).
    let globalBlacklist;
    try { globalBlacklist = await listGlobalBlacklist(String(req.params.id)); }
    catch (e) { logger.warn('[reviewer-gate] 블랙리스트 목록 실패(fail-soft): ' + e.message); }
    // 인트라넷 오더가 고른 「이전 오더」 안내(결정 500) — 조회 실패는 fail-soft(필드 미동봉 → 화면이 안내를 안 그린다 · 「없음」으로 꾸미지 않는다)
    let orderExclusion;
    try { orderExclusion = await require('../services/orderExclusion.service').describeForCampaign(String(req.params.id)); }
    catch (e) { logger.warn('[reviewer-gate] 오더 투입금지 안내 조회 실패(fail-soft): ' + e.message); }
    res.json({ ok: true, ...data, criteria: await getCriteria(), ...(globalBlacklist ? { globalBlacklist } : {}), ...(orderExclusion ? { orderExclusion } : {}) });
  } catch (err) { if (!_rgNotReady(res, err)) next(err); }
});

router.get('/campaigns/:id/reviewer-gate/search', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { searchReviewers } = require('../services/reviewerGate.service');
    res.json({ ok: true, ...(await searchReviewers(String(req.params.id), req.query.q)) });
  } catch (err) { if (!_rgNotReady(res, err)) next(err); }
});

// 인트라넷 오더의 선택에 맞춰 이 공고의 투입금지를 다시 맞춘다(결정 500) — 멱등 · 직원이 정한 차단·허용 예외는 건드리지 않는다.
router.post('/campaigns/:id/reviewer-gate/order-exclusion-sync', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const out = await require('../services/orderExclusion.service').syncCampaign(String(req.params.id));
    logger.info(`[reviewerGate] ${_by(req)} 가 공고 ${req.params.id} 를 오더 기준으로 다시 맞춤: +${out.added | 0} −${out.released | 0}`);
    res.status(out.ok ? 200 : 400).json(out);
  } catch (err) { if (!_rgNotReady(res, err)) next(err); }
});

// 다른 공고 참여자 불러오기(결정 498) — 읽기 전용 두 경로. 차단 저장은 아래 POST 한 길만 쓴다.
router.get('/campaigns/:id/reviewer-gate/import-sources', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { listImportSources, IMPORT_SOURCE_LIMIT } = require('../services/reviewerGate.service');
    res.json({ ok: true, items: await listImportSources(String(req.params.id), undefined, String(req.query.q || '')), limit: IMPORT_SOURCE_LIMIT });
  } catch (err) { if (!_rgNotReady(res, err)) next(err); }
});

router.get('/campaigns/:id/reviewer-gate/import/:sourceId', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { listImportParticipants } = require('../services/reviewerGate.service');
    const out = await listImportParticipants(String(req.params.id), String(req.params.sourceId));
    res.status(out.ok ? 200 : 400).json(out);
  } catch (err) { if (!_rgNotReady(res, err)) next(err); }
});

router.post('/campaigns/:id/reviewer-gate', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { applyGateChanges, listGates } = require('../services/reviewerGate.service');
    const campaignId = String(req.params.id);
    const { MAX_CHANGES } = require('../services/reviewerGate.service');
    const reqChanges = (req.body || {}).changes;
    // 한도 밖은 조용히 자르지 않는다 — 일부만 저장되고 화면은 성공으로 보이는 일을 막는다(결정 498)
    if (Array.isArray(reqChanges) && reqChanges.length > MAX_CHANGES) {
      return res.status(400).json({ ok: false, error: `한 번에 ${MAX_CHANGES}건까지만 저장할 수 있습니다(지금 ${reqChanges.length}건). 나눠서 저장해 주세요.` });
    }
    const out = await applyGateChanges(campaignId, reqChanges, _by(req));
    logger.info(`[reviewerGate] ${_by(req)} 가 공고 ${campaignId} 예외 ${out.applied.length}건 적용`);
    res.json({ ok: true, ...out, ...(await listGates(campaignId)) });
  } catch (err) { if (!_rgNotReady(res, err)) next(err); }
});

// 블랙리스트 관리기준(사용자 확정 Q4 — 판정 일수 별도 설정) : 설정탭 "블랙리스트 관리기준" 패널이 사용
router.get('/settings/reviewer-gate-criteria', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { getCriteria } = require('../services/reviewerGate.service');
    res.json({ ok: true, criteria: await getCriteria() });
  } catch (err) { next(err); }
});

router.post('/settings/reviewer-gate-criteria', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { saveCriteria } = require('../services/reviewerGate.service');
    res.json({ ok: true, criteria: await saveCriteria(req.body || {}) });
  } catch (err) { next(err); }
});

router.get('/reviewer-logs', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { listReviewerEvents, unresolvedCounts } = require('../services/reviewerEventLog.service');
    const { sheetId, tabName, severity, eventType, unresolved, limit, offset } = req.query || {};
    const scopeTabs = await _logScopeTabs(req);
    if (scopeTabs && !scopeTabs.length) return res.json({ ok: true, items: [], counts: { total: 0, critical: 0 } });
    const opts = {
      sheetId: sheetId || '', tabName: tabName || '', severity: severity || '', eventType: eventType || '',
      unresolvedOnly: unresolved === '1',
      limit: parseInt(limit, 10) || 100, offset: parseInt(offset, 10) || 0,
      scopeTabs,
    };
    res.json({ ok: true, items: await listReviewerEvents(opts), counts: await unresolvedCounts(scopeTabs) });
  } catch (err) { next(err); }
});

// 「이 알림은 사실 내가 취소한 건입니다」 1클릭 처리 — 주문을 취소로 확정해 재기록을 멈춘다.
//   (시트에서 행을 지우거나 값을 비운 것이 '의도된 취소'였을 때의 정식 경로.
//    시스템은 시트만 봐서는 의도를 알 수 없어 기본이 '재기록'이므로, 사람이 알려주는 이 신호가 필요하다.)
router.post('/reviewer-logs/cancel-order', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { cancelOrderFromEvent } = require('../services/reviewerEventLog.service');
    const out = await cancelOrderFromEvent({ id: (req.body || {}).id, by: _by(req) });
    res.status(out.ok ? 200 : 400).json(out);
  } catch (err) { next(err); }
});

// 확인(해결)은 전역 진실원본이라 admin/master 전용 — staff가 타 담당자의 미확인 중요알림을 지우지 못하게.
router.post('/reviewer-logs/resolve', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { resolveReviewerEvent } = require('../services/reviewerEventLog.service');
    const { id } = req.body || {};
    res.json(await resolveReviewerEvent(id, _by(req)));
  } catch (err) { next(err); }
});

// ══════════════════════════════════════════════════════════════════
// 작업표(worktable) — M1: 헤더 학습 리포트 (읽기 전용)
//   "작업표에 어떤 열이 고정으로 들어가고 어떤 열이 변칙인가"를 운영 중인 실제 탭 통계로 답한다.
//   ★ adminOrMaster — **전사 통계**라 AE의 "담당 탭" 스코프로 나눌 성격이 아니다
//     (등록리뷰어DB·C/S 문의와 같은 판단). 시트 재읽기 0, 상태 변경 0.
// ══════════════════════════════════════════════════════════════════
router.get('/worktable/header-stats', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { headerStats } = require('../services/worktable.service');
    const data = await headerStats({ limit: parseInt((req.query || {}).limit, 10) || 500 });
    res.json({ ok: true, data });
  } catch (err) { next(err); }
});

// 표준 열 템플릿 — 관리자가 확정하는 "우리 작업표의 기본 열"(M2 생성 미리보기의 기본값).
//   ★ 리포트는 통계를 보여줄 뿐이고 **무엇을 쓸지 정하는 건 사람**이라, 그 결정을 여기 못박는다.
//   ★ 전사 설정이라 adminOrMaster(AE 는 열람·수정 모두 불가 — 리포트와 같은 판단).
router.get('/worktable/template', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { getTemplate } = require('../services/worktable.service');
    res.json({ ok: true, data: await getTemplate() });
  } catch (err) { next(err); }
});
// (작업표 생성 미리보기 GET /worktable/plan 은 2026-09-28 제거 — 결정 186 40번. 창을 열 버튼이 8/22 부터 없었다.
//  실제 접수는 order.routes 가 work_orders 전체 행(SELECT *)으로 같은 buildWorktablePlan 을 부른다.)

// (작업표 시트 탭 생성 /worktable/create · 되돌리기 /worktable/delete · 시트 탭 삭제 /worktable/delete-tab 은
//  2026-09-28 제거 — 결정 186 10번. 화면 버튼은 2026-08-10 탈시트 때 제거, 접수가 시스템 작업표를 만든다.)

/* ── 🧹 줄 정리(은퇴) HTTP 창구는 제거됐다 (사용자 확정 2026-08-21 / main 2026-08-23) ──
   ★ 양쪽 갈래에서 각각 같은 결론에 도달해 지웠다 — 되살리지 말 것.
   왜: 원래 목적(이관 때 되살아난 옛 차수 줄 되돌리기)은 이관이 **자동으로** 처리하고
   (`sheetlessCutover` → `participants.retireInactiveImportRows`), 그 원인이던 탈시트
   이관 자체가 끝났다. 사람이 차수를 골라 줄을 내리는 화면·API 는 평시에 쓸 일이 없고,
   잘못 쓰면 리뷰어의 온전한 구매기록이 붙은 줄을 검색 명단에서 사라지게 한다.
   ★ 줄을 내리는 창구는 [행 삭제](실제 삭제 + 보충 슬롯) 와 [♻ 중복 정리] 둘이다.
   ★★ **서비스 함수 `sheetlessLedger.retireRows` 는 남아 있다** — 지우면 안 된다:
      · `dedupeRows`/`dedupeManual`(♻ 중복 정리)의 실행부
      · `rowNumbering.cleanupPairedBlanks`(🔢 번호 정리의 짝 빈 줄 정리)
      즉 지금은 **내부 공용 실행부**일 뿐 사용자 기능이 아니다.
   ⚠ 잔여 위험(문서화): 이관의 자동 은퇴는 fail-soft 라 실패해도 이관이 진행된다. 그때
      차수 단위로 되돌릴 창구가 없다(중복 정리는 주문 없는 줄을 조회조차 하지 않는다).
      그런 사고가 나면 DB 직접 조치 또는 이 창구 재도입을 검토할 것.
   옛 라우트: POST /worktable/retire-rows */

router.post('/worktable/dup-watch', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { watchDuplicateRows } = require('../services/worktableDupWatch.service');
    res.json(await watchDuplicateRows({ by: _by(req), record: false }));
  } catch (err) { next(err); }
});

/* ═══ 구매 캡처 ↔ 주문 연결 (감사 · 백필) ═══════════════════════════════════════
   Drive 엔 캡처가 있는데 링크(`capture_file_id`)만 비어 있는 주문을 찾아 이어 붙인다.
   ★ 리뷰어에게 다시 받을 필요가 없는 건들이다(이미 낸 증빙).
   ★ 경로가 /api/trackb/* 인 이유 = 인트라넷 SSO 토큰(via:'intranet')은 /api/diag/* 에 도달 불가.
   ★ 게이트는 원본 감사(/api/diag/no-capture-audit)와 같은 adminOrMaster — 넓히지 않는다
     (파일명·수취인 등 PII 가 실린다).
   ★ 아래 require 를 지우지 말 것 — 코드 다이어트(6a097320, 결정 186)에서 맨 위 require 가 함께 지워져
     두 경로가 "captureLinkBackfill is not defined" 로 500 이 났다(2026-11-10 발견 · 회귀가드 captureLinkRoutesRequire). */
const captureLinkBackfill = require('../services/captureLinkBackfill.service');
router.get('/capture-link/audit', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const r = await captureLinkBackfill.auditCaptureLinks({
      days: req.query.days, limit: req.query.limit, maxTabs: req.query.maxTabs,
      tabName: req.query.tabName, sheetId: req.query.sheetId,
    });
    res.json({ ok: true, ...r });
  } catch (err) { next(err); }
});

router.post('/capture-link/backfill', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    /* ★ dryRun 기본 · confirm !== true 면 서비스가 쓰기 0건으로 끝낸다(되돌리기 어려운 값이라
       미리보기 → 사람 확인 2단계). allowLow 는 "이름은 같은데 시각이 먼" 약한 신호까지 여는
       명시 옵션 — 기본은 닫혀 있다. */
    const r = await captureLinkBackfill.backfillCaptureLinks({
      days: b.days, limit: b.limit, maxTabs: b.maxTabs,
      /* ★ 시범 실행용 탭 좁히기 — 정확일치(서비스가 검증). 미지정이면 전 탭(종전 동작). */
      tabName: b.tabName, sheetId: b.sheetId,
      dryRun: b.dryRun !== false, confirm: b.confirm === true, allowLow: b.allowLow === true,
      by: _by(req),
    });
    res.json({ ok: true, ...r });
  } catch (err) { next(err); }
});

router.post('/worktable/rebuild-ledgers', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { rebuildLedgers, LedgerError } = require('../services/sheetlessLedger.service');
    const b = req.body || {};
    try {
      res.json(await rebuildLedgers({
        sheetId: b.sheetId, tabName: b.tabName, dryRun: b.dryRun !== false, by: `rebuild:${_by(req)}`,
      }));
    } catch (e) {
      if (e instanceof LedgerError) return res.status(400).json({ ok: false, code: e.code, error: e.message });
      if (e && (e.code === '42P01' || e.code === '42703')) {
        return res.status(400).json({ ok: false, code: 'not_ready', error: '스키마가 아직 준비되지 않았습니다.' });
      }
      throw e;
    }
  } catch (err) { next(err); }
});

/* ★★ 옵션 열 **수동 창구는 제거됐다**(사용자 확정 2026-08-23) — 되살리지 말 것.
   칸은 이제 자동으로 보장된다: 작업표 생성이 옵션 배분을 보고 덧붙이고(`worktablePlan`),
   공고 저장이 살아있는 옵션 2종 이상이면 연결 작업표에 칸을 보장한다(`campaign.routes`).
   ★ 실행부 `worktableOptionColumn.ensureOptionColumn` 은 **그 두 자동 경로가 쓴다** — 지우지 말 것.
   ⚠ 남은 갭: 공고 저장 훅은 *저장하는 순간에만* 돌아, 옵션 2종인데 칸이 없는 옛 작업이 남을 수 있다
     (실측 1건). 그 경우 그 공고를 한 번 저장하면 칸이 생긴다.
   옛 라우트: POST /worktable/option-column */

/* ══════════════════════════════════════════════════════════════════════════
   작업표 줄 ↔ 주문 링크 교정 — admin/master 전용 (일회성 복구, 2026-08-19)
   ★ 미리보기(dryRun 기본) → confirm:true 로 실행. 쓰기 표면은 링크 1칸(+중복정리가
     취소한 주문의 되돌리기)뿐이고, 한 건이라도 조건을 못 지키면 전부 되돌린다.
   ══════════════════════════════════════════════════════════════════════════ */
router.post('/worktable/repair-link', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { repairWorktableLinks, LinkRepairError } = require('../services/worktableLinkRepair.service');
    const b = req.body || {};
    try {
      res.json(await repairWorktableLinks({
        sheetId: b.sheetId, tabName: b.tabName, fixes: b.fixes,
        dryRun: b.dryRun !== false, confirm: b.confirm === true, by: `repair:${_by(req)}`,
      }));
    } catch (e) {
      if (e instanceof LinkRepairError) return res.status(400).json({ ok: false, code: e.code, error: e.message });
      if (e && (e.code === '42P01' || e.code === '42703')) {
        return res.status(400).json({ ok: false, code: 'not_ready', error: '스키마가 아직 준비되지 않았습니다.' });
      }
      throw e;
    }
  } catch (err) { next(err); }
});

/* ══════════════════════════════════════════════════════════════════════════
   작업(탭) 통째 삭제 — admin/master 전용 (사용자 확정 2026-08-19)
   ★★ 되돌릴 수 없다. 그래서 ① 미리보기(GET, 쓰기 0) → ② `confirm:true` 실행 2단계이고,
      ③ 돈 기록(입금 회차·원장·수기 표기·미확인 이체)이 걸린 작업은 **확인해도 거부**한다.
   ★ 게이트 = adminOrMaster — AE 에게는 화면에도 그리지 않는다(눌러도 403 인 버튼 금지).
   ══════════════════════════════════════════════════════════════════════════ */
/* ★ 결정 477(사용자 확정 2026-11-25): 작업 삭제는 내부 직원(master/admin/staff=AE) 모두 — AE 도 모든 작업을 지울 수 있다(관리자와 같다).
   ★★ 단 입금 기록이 걸린 작업은 관리자만 — AE 요청은 forcePayment 를 서버가 false 로 접는다(이중 송금 방지 · 화면 안내와 1:1). */
router.get('/work-tab/delete-preview', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { previewTaskDelete } = require('../services/workTabDelete.service');
    try {
      res.json(await previewTaskDelete({
        sheetId: String(req.query.sheetId || ''), tabName: String(req.query.tabName || ''),
      }));
    } catch (e) {
      if (e && e.code === 'bad_args') return res.status(400).json({ ok: false, error: e.message });
      if (e && (e.code === '42P01' || e.code === '42703')) {
        return res.status(400).json({ ok: false, code: 'not_ready', error: '스키마가 아직 준비되지 않았습니다.' });
      }
      throw e;
    }
  } catch (err) { next(err); }
});

router.post('/work-tab/delete', authMiddleware, internalMiddleware, async (req, res, next) => {
  try {
    const { deleteTask } = require('../services/workTabDelete.service');
    const b = req.body || {};
    try {
      const out = await deleteTask({
        sheetId: String(b.sheetId || ''), tabName: String(b.tabName || ''),
        // ★ 입금 기록까지 지우는 것은 **별도 확인**이다 — 일반 confirm 으로는 열리지 않는다.
        //   ★★ 결정 477: 그 확인은 관리자만 — AE(staff)가 보내면 무시해 payment_locked(409)로 막힌다.
        confirm: b.confirm === true, forcePayment: b.forcePayment === true && ['master', 'admin'].includes(_role(req)),
        // ★ 드라이브 폴더 삭제도 **별도 확인**이다 — 일반 confirm 으로는 열리지 않는다.
        deleteDrive: b.deleteDrive === true, by: _by(req),
      });
      // 검증 실패는 400대로 — errorHandler 의 500 마스킹에 사유가 묻히면 담당자가 손쓸 수 없다.
      if (!out.ok && (out.code === 'confirm_required' || out.code === 'payment_locked')) {
        return res.status(out.code === 'payment_locked' ? 409 : 400).json(out);
      }
      res.json(out);
    } catch (e) {
      if (e && e.code === 'bad_args') return res.status(400).json({ ok: false, error: e.message });
      if (e && (e.code === '42P01' || e.code === '42703')) {
        return res.status(400).json({ ok: false, code: 'not_ready', error: '스키마가 아직 준비되지 않았습니다.' });
      }
      throw e;
    }
  } catch (err) { next(err); }
});

/* 지워진 작업의 남은 공고 정리 — 미리보기(GET, 쓰기 0) → `confirm:true` 실행.
   ★ 작업 삭제가 공고까지 지우기 전에 지운 작업들의 잔재를 치우는 창구(같은 게이트: adminOrMaster). */
router.get('/work-tab/orphan-campaigns', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { findOrphanCampaigns } = require('../services/workTabDelete.service');
    try {
      res.json(await findOrphanCampaigns({ limit: req.query.limit }));
    } catch (e) {
      if (e && (e.code === '42P01' || e.code === '42703')) {
        return res.status(400).json({ ok: false, code: 'not_ready', error: '스키마가 아직 준비되지 않았습니다.' });
      }
      throw e;
    }
  } catch (err) { next(err); }
});

router.post('/work-tab/orphan-campaigns/delete', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { deleteOrphanCampaigns } = require('../services/workTabDelete.service');
    const b = req.body || {};
    const out = await deleteOrphanCampaigns({ ids: b.ids, confirm: b.confirm === true, by: _by(req) });
    if (!out.ok) return res.status(400).json(out);
    res.json(out);
  } catch (err) { next(err); }
});

/* 작업표 줄 "표에서 분리"(보관) — 129. **삭제가 아니다**(사용자 확정 2026-08-19 "표에서만 빼기").
   왜: 이체 근거가 걸려 지울 수 없는 중복 줄이 표에 남아 매일 눈에 걸린다. 지우면 그 줄의 입금
   표시가 표에서 빠져 **남길 줄이 미입금으로 보이고 다음 회차에 다시 담겨 이중 송금**이 난다.
   ★ 그래서 화면에서만 뺀다 — 장부 재생성·리뷰어 검색·입금대상 추출은 `deleted_at` 만 보므로 무접촉.
   ★ 게이트 = adminOrMaster(중복 정리와 같은 급) · 되돌리기는 `hold:false`.
   ★ GET 은 보관함 목록(읽기 전용) — 무엇을 되돌리는지 사람이 보고 판단한다. */
router.get('/worktable/held-rows', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { listHeldRows } = require('../services/participants.service');
    try {
      res.json({ ok: true, rows: await listHeldRows({
        sheetId: String(req.query.sheetId || ''), tabName: String(req.query.tabName || '') }) });
    } catch (e) {
      if (e && (e.code === '42P01' || e.code === '42703')) {
        return res.status(400).json({ ok: false, code: 'not_ready', error: '스키마가 아직 준비되지 않았습니다(migration 129).' });
      }
      if (/필수/.test(String(e && e.message))) return res.status(400).json({ ok: false, error: e.message });
      throw e;
    }
  } catch (err) { next(err); }
});

router.post('/worktable/hold-rows', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    const { holdRows } = require('../services/participants.service');
    try {
      res.json(await holdRows({
        sheetId: String(b.sheetId || ''), tabName: String(b.tabName || ''),
        seqs: b.seqs, hold: b.hold !== false, reason: b.reason, by: _by(req),
      }));
    } catch (e) {
      if (e && (e.code === '42P01' || e.code === '42703')) {
        return res.status(400).json({ ok: false, code: 'not_ready', error: '스키마가 아직 준비되지 않았습니다(migration 129).' });
      }
      if (/필수/.test(String(e && e.message))) return res.status(400).json({ ok: false, error: e.message });
      throw e;
    }
  } catch (err) { next(err); }
});

/* 작업보드 중복 줄 정리 — 2026-08-19 중복 반영 사고 수습용.
   ★ adminOrMaster — 줄을 내리고 주문을 취소하는 조작이라 되돌리기가 무겁다.
   ★ dryRun 기본 — 먼저 미리보기로 무엇이 지워지고 무엇이 보류되는지 본 뒤 실행한다.
   ★ 입금 회차(대기·완료)에 담긴 줄이 섞인 그룹은 서버가 **건드리지 않고 사유와 함께 보고**한다. */
router.post('/worktable/dedupe-rows', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { dedupeRows, LedgerError } = require('../services/sheetlessLedger.service');
    const b = req.body || {};
    try {
      res.json(await dedupeRows({
        sheetId: b.sheetId, tabName: b.tabName, dryRun: b.dryRun !== false, by: _by(req),
      }));
    } catch (e) {
      if (e instanceof LedgerError) return res.status(400).json({ ok: false, code: e.code, error: e.message });
      if (e && (e.code === '42P01' || e.code === '42703')) {
        return res.status(400).json({ ok: false, code: 'not_ready', error: '스키마가 아직 준비되지 않았습니다.' });
      }
      throw e;
    }
  } catch (err) { next(err); }
});

/* ⚠중복 진단에서 **그룹 하나를 사람이 직접** 정리한다 (2026-08-19 사용자 요청).
   왜: 자동 정리(`dedupeRows`)는 무링크·취소주문·주문번호 불일치 그룹을 **조회 대상에서조차 뺀다**.
   그 줄들이 표에 그대로 남아 광고주가 같은 사람을 여러 줄로 보고 혼동했다.
   ★ 게이트 = adminOrMaster — 줄을 내리고 주문을 취소하는 조작이라 `dedupe-rows` 와 같은 급.
   ★ dryRun 기본 — 값이 빠진 요청이 곧바로 실행되지 않는다(미리보기 → 확인 → 실행 2단계). */
router.post('/worktable/dedupe-manual', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { dedupeManual, LedgerError } = require('../services/sheetlessLedger.service');
    const b = req.body || {};
    try {
      res.json(await dedupeManual({
        sheetId: b.sheetId, tabName: b.tabName,
        keepSeq: b.keepSeq, removeSeqs: b.removeSeqs,
        cancelOrders: b.cancelOrders !== false, ackPending: b.ackPending === true,
        dryRun: b.dryRun !== false, by: _by(req),
      }));
    } catch (e) {
      if (e instanceof LedgerError) return res.status(400).json({ ok: false, code: e.code, error: e.message });
      if (e && (e.code === '42P01' || e.code === '42703')) {
        return res.status(400).json({ ok: false, code: 'not_ready', error: '스키마가 아직 준비되지 않았습니다.' });
      }
      throw e;
    }
  } catch (err) { next(err); }
});

/* ⚠중복(앵커 겹침) 진단 — **읽기 전용**. 그리드 배지 `중복 줄 N` 의 실체를 그룹별로 보여준다.
   왜: 배지(앵커 겹침 · 무링크 줄 포함)와 ♻ 정리(`dedupeRows` · 링크된 줄 + 주문번호/연락처 3개 일치)는
   보는 집합도 키도 달라 "중복 줄 116 · 정리 대상 0" 이 정상적으로 나온다(2026-08-19 장수산업).
   그 116줄이 무엇인지 볼 창구가 없으면 담당자가 원인을 엉뚱한 데서 찾는다.
   ★ 게이트 = adminOrMaster — 결과에 참여자 이름·연락처 뒤8·주문번호가 실린다(정리 도구와 같은 급).
     화면 버튼도 같은 조건에서만 그린다(눌러도 403 나는 죽은 버튼 금지).
   ★ 쓰기 0(dedupe 대조도 dryRun) · 시트/Drive 무접촉. */
router.get('/worktable/ambiguous-rows', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { ambiguousRowReport } = require('../services/trackB.service');
    try {
      res.json(await ambiguousRowReport({
        sheetId: String(req.query.sheetId || ''), tabName: String(req.query.tabName || ''),
      }));
    } catch (e) {
      if (e && (e.code === '42P01' || e.code === '42703')) {
        return res.status(400).json({ ok: false, code: 'not_ready', error: '스키마가 아직 준비되지 않았습니다.' });
      }
      if (/필수/.test(String(e && e.message))) return res.status(400).json({ ok: false, error: e.message });
      throw e;
    }
  } catch (err) { next(err); }
});

/* 작업보드 중복 줄 **일괄 점검** — 어느 작업에 중복이 남아 있는지 한 번에 본다.
   ★ 읽기 전용(모든 판정이 dryRun) · 정리 실행은 여전히 작업별 `dedupe-rows` 로만.
   ★ adminOrMaster — 정리와 같은 게이트(결과에 참여자 이름·연락처 뒤4가 실린다). */
router.post('/worktable/dedupe-scan', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { scanDuplicateRows } = require('../services/sheetlessLedger.service');
    const b = req.body || {};
    try {
      res.json(await scanDuplicateRows({ limit: b.limit, by: _by(req) }));
    } catch (e) {
      if (e && (e.code === '42P01' || e.code === '42703')) {
        return res.status(400).json({ ok: false, code: 'not_ready', error: '스키마가 아직 준비되지 않았습니다.' });
      }
      throw e;
    }
  } catch (err) { next(err); }
});

/* 블로거 사전등록(M5-2) — 공고 밖에서 섭외한 블로거를 그 작업의 표에 한 줄로 넣는다.
   ★ 게이트 = `_ensureEditScope`(master/admin 전체 · staff 담당 탭 · 광고주 차단) — 그리드 셀 편집과 같은 범위.
     명단 한 줄 추가는 정원·총량을 바꾸지 않는다(정원 조작은 adminOrMaster 유지).
   ★ 검증 실패는 400대로 매핑 — errorHandler 500 마스킹이면 담당자가 무엇을 고칠지 모른다. */
router.post('/worktable/add-blogger', authMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    const sheetId = String(b.sheetId || ''), tabName = String(b.tabName || '');
    const scope = await _ensureEditScope(req, sheetId, tabName);
    if (!scope.ok) return res.status(scope.code).json({ ok: false, error: scope.error });
    const { registerBlogger, BlogRegisterError } = require('../services/blogRegister.service');
    try {
      res.json(await registerBlogger({
        sheetId, tabName, name: b.name, phone: b.phone, blogUrl: b.blogUrl,
        dryRun: b.dryRun === true, by: _by(req),
      }));
    } catch (e) {
      if (e instanceof BlogRegisterError) return res.status(400).json({ ok: false, code: e.code, error: e.message });
      if (e && (e.code === '42P01' || e.code === '42703')) {
        return res.status(503).json({ ok: false, code: 'not_ready', error: '마이그레이션 적용 대기 중입니다(101).' });
      }
      throw e;
    }
  } catch (err) { next(err); }
});

/* 블로거 여러 명 한 번에(결정 328) — 직원이 직접 섭외한 블로거를 공고·승인 없이 표에 넣는다.
   ★ 권한·검증은 단건(add-blogger)과 같다(`_ensureEditScope` · 서비스 fail-closed). dryRun = 미리보기(쓰기 0).
   ★ 한 명이라도 거부되면 아무도 넣지 않는다 — 거부 사유에 몇 번째 줄인지 담겨 온다. */
router.post('/worktable/add-bloggers', authMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    const sheetId = String(b.sheetId || ''), tabName = String(b.tabName || '');
    const scope = await _ensureEditScope(req, sheetId, tabName);
    if (!scope.ok) return res.status(scope.code).json({ ok: false, error: scope.error });
    const { registerBloggers, BlogRegisterError } = require('../services/blogRegister.service');
    const lines = (Array.isArray(b.lines) ? b.lines : []).map(x => ({
      name: x && x.name, phone: x && x.phone, blogUrl: x && x.blogUrl }));
    try {
      res.json(await registerBloggers({ sheetId, tabName, lines, dryRun: b.dryRun === true, by: _by(req) }));
    } catch (e) {
      if (e instanceof BlogRegisterError) return res.status(400).json({ ok: false, code: e.code, error: e.message });
      if (e && (e.code === '42P01' || e.code === '42703')) {
        return res.status(503).json({ ok: false, code: 'not_ready', error: '마이그레이션 적용 대기 중입니다(101).' });
      }
      throw e;
    }
  } catch (err) { next(err); }
});

/* 표준 열 저장 — 8/23 전멸 사고 재발 방지 3종은 서비스가 판정한다(사본 금지).
   ★★ 거부 사유는 **여기서 400 으로 명시**해야 한다 — 이 경로는 `isAdminApi`(오류 마스킹 예외)
      목록에 없어서 그냥 throw 하면 `서버 오류가 발생했습니다.` 로 뭉개진다(무엇을 고칠지 모른다).
   ★ `confirmClear:true` = "정말 비운다"는 사람의 명시 확인. `restore` = 그 시점으로 되돌리기. */
router.post('/worktable/template', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const { saveTemplate, restoreTemplate } = require('../services/worktable.service');
    const b = req.body || {};
    try {
      const data = b.restore
        ? await restoreTemplate({ at: b.restore, by: _by(req) })
        : await saveTemplate({
          core: b.core, channels: b.channels,
          customChannels: b.customChannels, workTypes: b.workTypes,
          templateSheetId: b.templateSheetId, by: _by(req),
          confirmClear: b.confirmClear === true,
        });
      res.json({ ok: true, data });
    } catch (e) {
      const code = e && e.code;
      if (code === 'empty_core' || code === 'bad_at' || code === 'not_found') {
        return res.status(400).json({ ok: false, code, error: e.message, prevCoreCount: e.prevCoreCount });
      }
      if (code === 'read_failed') return res.status(503).json({ ok: false, code, error: e.message });
      throw e;
    }
  } catch (err) { next(err); }
});

/* ══════════════════════════════════════════════════════════════
   입금관리 — 리뷰비 입금 자동화 M1
     · 입금대상 추출 → 은행별 자동분류 → 다건이체 서식 다운로드 → 회차(잠금) 기록

   ★ 권한 = **master/admin 전용**(adminOrMaster). 계좌번호 전체가 화면·파일에 실리므로
     등록리뷰어DB 와 같은 규율로 AE(staff)·광고주에게 열지 않는다.
   ★ 이 블록의 쓰기 표면은 payment_batches / payment_batch_items 두 테이블뿐이다.
     시트·주문원장·review_index 는 읽기만 한다(시트 입금칸 기록은 M2).
   설계 문서: frontend/docs/prd-payment-transfer.html
   ══════════════════════════════════════════════════════════════ */
const paymentSvc = require('../services/payment.service');
const _bankNames = require('../services/bankNameOverride.service');

// 입금대상 집계는 읽기 전용이지만 여러 큰 원장을 함께 읽는다. 같은 조건의 요청이 이미
// 실행 중이면 그 Promise를 공유해 재클릭/새로고침이 동일 집계를 겹쳐 돌리지 않게 한다.
// 결과 캐시는 두지 않는다. 회차 생성·입금 반영 직후에는 반드시 최신 원장을 다시 읽어야 한다.
const _paymentTargetFlights = new Map();
const PAYMENT_TARGET_FLIGHT_MAX_MS = 55 * 1000;
let _paymentTargetGeneration = 0;
function _invalidatePaymentTargetFlights() { _paymentTargetGeneration += 1; }
function _sharedPaymentTargets(opts) {
  const key = JSON.stringify([_paymentTargetGeneration, opts.sheetId || '', opts.tabName || '', !!opts.includeFinished]);
  const active = _paymentTargetFlights.get(key);
  if (active) return active;
  let timer;
  const work = paymentSvc.listPaymentTargets(opts);
  const flight = Promise.race([work, new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('입금대상 집계 제한시간을 초과했습니다.');
      error.code = 'payment_target_timeout';
      reject(error);
    }, PAYMENT_TARGET_FLIGHT_MAX_MS);
  })]);
  _paymentTargetFlights.set(key, flight);
  flight.finally(() => {
    clearTimeout(timer);
    if (_paymentTargetFlights.get(key) === flight) _paymentTargetFlights.delete(key);
  }).catch(() => {});
  return flight;
}

// 결제 관련 쓰기가 성공하면, 그 전에 시작된 조회는 완료되더라도 후속 새로고침에 재사용하지 않는다.
// 진행 중 Promise를 취소해 DB 작업을 고아로 만들지 않고 세대만 분리한다.
router.use('/payment', (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.once('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 300) _invalidatePaymentTargetFlights();
    });
  }
  next();
});

// 오늘 입금해야 할 건 + 은행별 집계
router.get('/payment/targets', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const out = await _sharedPaymentTargets({
      sheetId: String(req.query.sheetId || '').trim() || undefined,
      tabName: String(req.query.tabName || '').trim() || undefined,
      includeFinished: String(req.query.includeFinished || '') === '1',
    });
    res.json({ ok: true, items: out.items, summary: out.summary,
      finishedExcluded: out.finishedExcluded || null, finishedUnavailable: !!out.finishedUnavailable,
      advertiserPaidExcluded: out.advertiserPaidExcluded || null,
      splitWorks: out.splitWorks || [] /* 결정 292 — 제품비 업체 · 리뷰비 우리 작업별 진행 */ });
  } catch (err) {
    if (err && err.code === 'payment_target_timeout') {
      return res.status(504).json({ ok: false, code: err.code, error: err.message });
    }
    next(err);
  }
});

// 회차 생성(= 다운로드 잠금). 파일은 아래 /file 로 따로 받는다 —
// 한 응답에 파일과 경고(skipped)를 같이 실을 수 없기 때문이다.
router.post('/payment/batch', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    const out = await paymentSvc.createBatch({
      bank: String(b.bank || '').trim(),
      rows: Array.isArray(b.rows) ? b.rows : [],
      directLines: Array.isArray(b.directLines) ? b.directLines : [],   // 결정 455 — 직접 추가 줄(케이뱅크만 · 서버가 다시 검증)
      by: _by(req),
    });
    // 같은 줄 중복은 「확인 후 다시」라서 409 — 화면이 확인창을 띄우고 allowDuplicate 를 실어 다시 보낸다
    res.status(out.ok ? 200 : (out.code === 'direct_duplicate' ? 409 : 400)).json(out);
  } catch (err) { next(err); }
});

/* 결정 455 — 「리뷰웹 밖 작업」 붙여넣기 미리보기(쓰기 0). text(+선택 roles) 또는 직원이 고친 rows 를 받아 줄마다 문제를 알려 준다. 담는 판단은 회차 만들 때 서버가 다시 한다. */
router.post('/payment/direct/paste-preview', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    if (typeof b.text === 'string' && b.text.length > 600000) return res.status(413).json({ ok: false, error: '붙여 넣은 글이 너무 깁니다.' });
    if (Array.isArray(b.rows) && b.rows.length > 2000) return res.status(400).json({ ok: false, code: 'direct_too_many', error: '한 번에 2,000줄까지 담을 수 있습니다.' });
    const out = await require('../services/paymentDirectLines.service').previewPaste({
      text: typeof b.text === 'string' ? b.text : undefined,
      roles: Array.isArray(b.roles) ? b.roles : undefined,
      rows: Array.isArray(b.rows) ? b.rows : undefined,
      workName: String(b.workName || ''),
      split: b.split === true,
    });
    res.status(out.ok ? 200 : 400).json(out);
  } catch (err) { next(err); }
});

/* ── 결정 455 — 직접 추가 줄 고르기 재료(읽기 전용 · 입금관리와 같은 adminOrMaster) ──
   works = 케이뱅크로 입금 완료된 줄이 있는 리뷰웹 작업 검색 · rows = 그 작업의 연결 가능한 리뷰어 줄(계좌는 뒤 4자리만)
   failed-items = 회차의 실패한 줄(다시 담기 재료). 쓰기 0. */
router.get('/payment/direct/works', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try { res.json({ ok: true, items: await require('../services/paymentDirectLines.service').searchDirectWorks({ q: String(req.query.q || ''), limit: parseInt(req.query.limit, 10) || 20 }) }); }
  catch (err) { next(err); }
});
router.get('/payment/direct/rows', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const sheetId = String(req.query.sheetId || '').trim(), tabName = String(req.query.tabName || '').trim();
    if (!sheetId || !tabName) return res.status(400).json({ ok: false, error: '작업을 먼저 골라 주세요.' });
    res.json({ ok: true, items: await require('../services/paymentDirectLines.service').listDirectRows({ sheetId, tabName, q: String(req.query.q || '') }) });
  } catch (err) { next(err); }
});
router.get('/payment/batch/:id/failed-items', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(req.params.id || ''))) return res.status(400).json({ ok: false, error: '대량이체 번호가 올바르지 않습니다.' });
    res.json({ ok: true, ...(await require('../services/paymentDirectLines.service').listFailedItems(req.params.id)) });
  } catch (err) { next(err); }
});

// 회차 목록 / 상세
router.get('/payment/batches', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try { res.json({ ok: true, items: await paymentSvc.listBatches(parseInt(req.query.limit, 10) || 50) }); }
  catch (err) { next(err); }
});
// 은행 서식 파일 — 재다운로드도 이력에 남는다(사용자 확정 규칙)
router.get('/payment/batch/:id/file', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  let client;
  try {
    // 동시진행: 회차 행 잠금보다 먼저 정렬된 lifecycle 잠금을 잡아야 한다(결정 108 순서 위에 얹음).
    // 발견은 트랜잭션 밖에서 읽기만 하고, 잠근 뒤 같은 출처인지 다시 확인한다.
    const dualLifecycle = require('../services/dualChannelLifecycle.service');
    const dualScope = await dualLifecycle.discoverDualScope(pool, [{ batchId: String(req.params.id) }]);
    client = await pool.connect();
    await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    await dualLifecycle.lockDualScopeInTx(client, dualScope);
    await dualLifecycle.assertDualProvenanceUnchanged(client, dualScope);
    // 같은 회차의 동시 최초 다운로드도 직렬화한다. 첫 요청이 검증·기록을 마칠 때까지
    // 다른 요청은 이 행 잠금 뒤에서 기다린다.
    const out = await paymentSvc.getBatch(req.params.id, { db: client, lock: true });
    if (!out) {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, error: '대량이체를 찾을 수 없습니다.' });
    }
    if (out.batch.historyOnly === true || String(out.batch.historicalKey || '').startsWith('historical-fee:')) {
      await client.query('ROLLBACK');
      return res.status(409).json({ ok: false, code: 'history_only',
        error: '과거 입금 기록은 이체 파일을 만들 수 없습니다.' });
    }
    if (out.batch.status === 'cancelled') {
      await client.query('ROLLBACK');
      return res.status(400).json({ ok: false, error: '취소된 대량이체는 내려받을 수 없습니다.' });
    }
    if (Number(out.batch.downloadCount || 0) === 0) {
      // 검증 대상 제출·검수 행을 잠근 채 파일 생성과 다운로드 기록까지 끝낸다.
      // 그 사이 영수증 반려·교체·재배정이 끼어 지급 근거가 바뀌지 않는다.
      const receiptCheck = await paymentSvc.checkBatchReceiptEligibility(out, { db: client, lock: true, lockedScope: dualScope });
      if (!receiptCheck.ok) {
        await client.query('ROLLBACK');
        // 결정 349 ④ — 동시진행 작업표의 묶음 아닌 항목은 영수증 문제가 아니다(사람이 할 일이 다르다).
        if (receiptCheck.blocked.some(x => (x.reasons || []).some(r => r === 'dual_bundle_incomplete' || r === 'dual_bundle_check_failed'))) {
          return res.status(409).json({ ok: false, code: 'dual_bundle_incomplete',
            error: '네이버·쿠팡 동시진행 작업인데 두 구매처가 묶이지 않은 주문이 들어 있습니다. 이 대량이체를 취소하고, 그 주문을 동시진행으로 보완한 뒤 새 대량이체를 만들어 주세요.',
            blocked: receiptCheck.blocked.map(x => ({ reviewerName: x.reviewerName })) });
        }
        // 결정 523 — 차단한 계좌로 나가는 항목
        if (receiptCheck.blocked.some(x => (x.reasons || []).includes('account_blocked'))) {
          return res.status(409).json({ ok: false, code: 'account_blocked',
            error: '차단된 계좌로 나가는 건이 들어 있습니다. 이 대량이체를 취소하고, 입금관리에서 그 건을 확인한 뒤 새 대량이체를 만들어 주세요.',
            blocked: receiptCheck.blocked.filter(x => (x.reasons || []).includes('account_blocked')).map(x => ({ reviewerName: x.reviewerName })) });
        }
        // 결정 516 — 받은 사진 미사용 자동 반려가 걸린 항목은 영수증 문제가 아니다(사람이 할 일이 다르다 — 반려를 풀거나 이 항목을 뺀다).
        if (receiptCheck.blocked.some(x => (x.reasons || []).includes('photo_unused_hold'))) {
          return res.status(409).json({ ok: false, code: 'photo_unused_hold',
            error: '받은 업체 사진을 쓰지 않아 반려 중인 리뷰가 들어 있습니다. 이 대량이체를 취소하고, 반려를 풀거나 그 건을 뺀 뒤 새 대량이체를 만들어 주세요.',
            blocked: receiptCheck.blocked.filter(x => (x.reasons || []).includes('photo_unused_hold')).map(x => ({ reviewerName: x.reviewerName })) });
        }
        return res.status(409).json({ ok: false, code: 'cash_receipt_not_verified',
          error: '대량이체 생성 후 현금영수증 상태가 변경되었습니다. 이 대량이체를 취소하고 검수 완료 후 새 대량이체를 만들어 주세요.',
          blocked: receiptCheck.blocked.map(x => ({ reviewerName: x.reviewerName })) });
      }
      const accountCheck = await paymentSvc.checkBatchAccountSnapshots(out, { db: client });
      if (!accountCheck.ok) {
        await client.query('ROLLBACK');
        return res.status(409).json({ ok: false, code: 'account_snapshot_changed',
          error: '대량이체 생성 후 등록 계좌가 변경되었습니다. 이 대량이체를 취소하고 최신 계좌로 새 대량이체를 만들어 주세요.',
          mismatches: accountCheck.mismatches.map(x => ({ reviewerName: x.reviewerName, accountTail: x.accountTail })) });
      }
    }
    const live = out.items.filter(i => i.status !== 'cancelled');
    const buf = await paymentSvc.buildWorkbook(out.batch.bank, live);
    await paymentSvc.markDownloaded(out.batch.id, _by(req), { db: client });
    await client.query('COMMIT');
    const name = paymentSvc.batchFileName(out.batch);
    // ★ 형식은 은행마다 다르다(하나 = .xls BIFF8) — MIME·확장자는 서비스 단일 출처를 그대로 쓴다.
    //   내용은 .xls 인데 이름만 .xlsx 로 나가면 은행 화면이 확장자만 보고 거부한다.
    const fmt = paymentSvc.batchFileFormat(out.batch.bank);
    res.setHeader('Content-Type', fmt.mime);
    // 한글 파일명 — RFC 5987(filename*)로 보내고 ASCII 폴백을 함께 준다
    res.setHeader('Content-Disposition',
      `attachment; filename="payment_${out.batch.seq}.${fmt.ext}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.send(buf);
  } catch (err) {
    if (client) try { await client.query('ROLLBACK'); } catch {}
    next(err);
  } finally {
    if (client) client.release();
  }
});

// 회차 취소 — 잠금 해제(항목이 다시 입금대상으로 돌아온다)
router.post('/payment/batch/:id/cancel', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const out = await paymentSvc.cancelBatch(req.params.id, _by(req));
    res.status(out.ok ? 200 : 400).json(out);
  } catch (err) { next(err); }
});

/* ── 보류 사유 보완 ─────────────────────────────────────────
   ★ 권한은 입금관리 화면과 같은 adminOrMaster — 계좌번호가 그대로 보이는 화면이고,
     이체은행은 "어느 통장에서 나가는가"라 되돌리기 쉬운 값이 아니다.
   ★ 검증 실패(PaymentFixError)는 **400대**로 내린다 — errorHandler 가 500 으로 마스킹하면
     화면이 사유를 못 보여주고 담당자가 무엇을 고쳐야 할지 알 수 없다. */
const _PAY_FIX_STATUS = {
  bad_target: 400, empty: 400, bad_bank: 400, bad_bank_name: 400, bad_reviewer: 400,
  campaign_mismatch: 409, tab_not_found: 404, reviewer_not_found: 404, sub_not_found: 404, sub_ambiguous: 409,
  // 결정 247 — 이체은행 업체입금을 고를 수 없는 작업(advertiserPayout.service)
  no_tab: 409, not_sheetless: 409, no_advertiser: 409,
};
function _payFix(res, err, next) {
  if (err && err.code && _PAY_FIX_STATUS[err.code]) {
    return res.status(_PAY_FIX_STATUS[err.code]).json({ ok: false, code: err.code, error: err.message });
  }
  // 42P01/42703 = 스키마 미적용 — /api/trackb/* 는 마스킹 대상이라 사유를 직접 실어 준다
  if (err && (err.code === '42P01' || err.code === '42703')) {
    return res.status(503).json({ ok: false, code: 'not_ready', error: '입금 설정 컬럼이 아직 준비되지 않았습니다(배포 직후일 수 있습니다).' });
  }
  return next(err);
}

/* ── 🏦 은행 이름 설정 — 정식 명칭 · 자동인식 표기 인라인 관리 ────────────────
   ★ 판정 단일 출처는 `utils/bankCodes.resolveBank` 그대로 — 여기서 바꾸는 것은
     그 표의 **내용**뿐이다(정확일치·모르면 null 규칙 불변).
   ★ adminOrMaster — 잘못 넣으면 **남의 계좌로 돈이 간다**(입금관리 화면과 같은 게이트).
   ★ 겹침(같은 표기가 두 은행)은 서버가 저장 자체를 막는다(유일한 하드블록). */
router.get('/payment/bank-names', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try { res.json(await _bankNames.bankNamesView()); }
  catch (err) { _payFix(res, err, next); }
});

router.post('/payment/bank-names', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    const out = await _bankNames.saveBankOverrides({
      payload: { banks: b.banks, extra: b.extra }, by: _by(req), rev: b.rev,
    });
    if (!out.ok) return res.status(out.code === 'stale' ? 409 : 400).json(out);
    logger.info(`[payment] 은행 표기 저장 by ${_by(req)} — 변경 ${out.changed}건`);
    res.json(out);
  } catch (err) { _payFix(res, err, next); }
});

// 작업 단위 — 이체은행 · 통장표시(저장하면 그 작업의 모든 행이 함께 풀린다)
router.post('/payment/transfer-setting', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    const out = await paymentSvc.saveTransferSetting({
      sheetId: b.sheetId, tabName: b.tabName, campaignId: b.campaignId || null,
      // ★ `reviewFee` 도 **undefined = 변경 없음** 계약 그대로 넘긴다(칸이 없는 화면이
      //   저장해도 리뷰비가 조용히 지워지지 않는다 — 옵션표·이체설정과 같은 원칙).
      bank: b.bank, memo: b.memo, reviewFee: b.reviewFee,
      disableAck: b.disableAck,   // 결정 247 — 업체입금을 끄는 저장은 화면 확인 표시가 있을 때만
    });
    logger.info(`[payment] 이체설정 저장 by ${_by(req)} — ${b.tabName} → ${out.target}/${out.bank || '자동'}` +
      (out.reviewFee !== undefined ? ` · 리뷰비 ${out.reviewFee == null ? '미설정' : out.reviewFee}` : ''));
    res.json(out);
  } catch (err) { _payFix(res, err, next); }
});

// 리뷰어 단위 — 은행명 · 계좌번호 · 예금주(그 리뷰어의 모든 행이 함께 풀린다)
router.post('/payment/reviewer-account', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    const out = await paymentSvc.saveReviewerAccount({
      reviewerId: b.reviewerId, subPhone8: b.subPhone8, subName: b.subName,
      bankName: b.bankName, bankAccount: b.bankAccount, accountHolder: b.accountHolder,
      by: _by(req),
    });
    logger.info(`[payment] 리뷰어 계좌 보완 by ${_by(req)} — ${out.target}`);
    res.json(out);
  } catch (err) { _payFix(res, err, next); }
});

/* ── M2: 이체결과 파일 반영 ─────────────────────────────────
   ★ 반영 입구는 result-auto-apply 하나 — 서버가 **파일을 다시 해석·재매칭**하고(화면이 보낸 목록 불신)
     승인된 자동 반영 조건·중복 파일 가드를 통과할 때만 입금 상태를 바꾼다. GET result-preview 는 저장된
     마스킹 미리보기 조회(쓰기 0). 옛 수동 입구(POST result-preview·result-apply·GET batch/:id)는
     부르는 화면이 없어 2026-09-30 코드 다이어트(결정 186 · 14번-①)로 제거 — 계산 함수는 그대로다.
   ★ 42P01(migration 100 미적용) = `not_ready` 로 사유를 말한다(마스킹된 200 방지 — 088 규율). */
const paymentResultSvc = require('../services/paymentResult.service');
const manualDepositRepairSvc = require('../services/manualDepositRepair.service');
const paymentResultArchiveSvc = require('../services/paymentResultArchive.service');
/* 결과 파일을 놓은 뒤 드라이브 보관을 한 번 당겨 둔다(결정 316) — 응답 뒤 · 실패해도 반영과 무관(cron 이 다시 한다). */
function _archiveSoon() { try { paymentResultArchiveSvc.kickSoon(); } catch (_) { /* 보관 실패는 반영과 무관 */ } }

function _resultErr(err, res, next) {
  if (err && err.code === '42P01') {
    return res.status(503).json({ ok: false, code: 'not_ready',
      error: '이체결과 반영 저장소가 아직 준비되지 않았습니다(마이그레이션 100 적용 후 다시 시도하세요).' });
  }
  if (err instanceof paymentResultSvc.ResultError) {
    const code = err.code === 'not_found' ? 404 : err.code === 'too_large' ? 413
      : ['history_only', 'proof_already_used', 'invalid_evidence'].includes(err.code) ? 409 : 400;
    return res.status(code).json({ ok: false, code: err.code, error: err.message });
  }
  if (err && ['history_only', 'proof_already_used', 'invalid_evidence'].includes(err.code)) {
    return res.status(409).json({ ok: false, code: err.code, error: err.message });
  }
  return next(err);
}

// 결과 원문을 다시 열지 않고, 업로드 당시 저장한 마스킹 미리보기만 확인한다.
// The server re-parses and re-matches the uploaded file.  Only the approved
// threshold and duplicate guards may trigger a payment-state change.
router.post('/payment/batch/:id/result-auto-apply', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    res.json(await paymentResultSvc.autoApplyResultFile({
      batchId: req.params.id, fileName: b.fileName, base64: b.base64 || b.file, by: _by(req),
      notifyFailed: b.notifyFailed !== false,
    }));
    _archiveSoon();
  } catch (err) { _resultErr(err, res, next); }
});

// 결과 파일 한 곳에 놓기(결정 309) — 대량이체를 고르지 않는다. 서버가 계좌+금액으로 대량이체를 찾고, 반영은 위와 같은 autoApplyResultFile.
//   이미 다 처리된 대량이체(통장으로 먼저 완료 등)도 같은 입구를 탄다 — 반영 대상이 없어 쓰지 않고(no_pending_items),
//   파일에 섞인 기록 없는 이체(미확인)는 그대로 보여 준다(Codex P2).
router.post('/payment/result-auto-apply', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    const base64 = b.base64 || b.file;
    const found = await paymentResultSvc.findBatchForResultFile({ fileName: b.fileName, base64 });
    const out = await paymentResultSvc.autoApplyResultFile({
      batchId: found.batchId, fileName: b.fileName, base64, by: _by(req), notifyFailed: b.notifyFailed !== false,
    });
    res.json({ ...out, found, alreadyDone: !found.pending });
    _archiveSoon();
  } catch (err) { _resultErr(err, res, next); }
});

// 홈의 회차에 결속된 입구 — 파일의 실제 회차를 읽기 전용으로 찾고 일치할 때만 기존 반영 엔진으로 전달한다.
router.post('/payment/batch/:id/home-result-auto-apply', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  const batchId = String(req.params.id || '');
  if (!_UUID_RE.test(batchId)) return res.status(400).json({ ok: false, code: 'bad_request', error: '대량이체 id 형식이 올바르지 않습니다.' });
  let payload;
  try {
    const b = req.body || {};
    const base64 = b.base64 || b.file;
    const found = await paymentResultSvc.findBatchForResultFile({ fileName: b.fileName, base64 });
    if (String(found.batchId).toLowerCase() !== batchId.toLowerCase()) {
      return res.status(409).json({ ok: false, code: 'wrong_batch', error: '이 파일은 선택한 대량이체의 결과가 아닙니다. 파일을 다시 확인해 주세요.' });
    }
    const out = await paymentResultSvc.autoApplyResultFile({
      batchId: found.batchId, fileName: b.fileName, base64, by: _by(req), notifyFailed: b.notifyFailed !== false,
    });
    // 이미 반영된 파일의 재시도도 알림만 다시 맞춘다(직전 입금 성공 뒤 알림 갱신 실패 복구).
    // true 는 호출 완료일 뿐, 내부 대조가 전부 끝났다는 뜻은 아니다.
    const opsRefresh = out.ok === true && (out.autoApplied === true || found.pending === 0)
      ? await _refreshOpsChecks(_by(req)) : null;
    payload = { ...out, found, alreadyDone: !found.pending, opsRefresh,
      ...(opsRefresh === false ? { opsWarning: '입금 결과는 유지됩니다. 홈 확인 목록을 갱신하지 못했으니 같은 파일로 다시 확인해 주세요.' } : {}),
    };
  } catch (err) { return _resultErr(err, res, next); }
  res.json(payload);
  _archiveSoon();
});

// 이체결과 파일 드라이브 보관 현황(결정 316) — 읽기만. 보관은 뒤에서(cron·kickSoon) 하고 반영과 무관하다.
router.get('/payment/result-archive', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try { res.json({ ok: true, ...(await paymentResultArchiveSvc.status()) }); }
  catch (err) {
    if (err && err.code === '42P01') return res.json({ ok: true, enabled: false, notReady: true });
    next(err);
  }
});

// 지난 결과 파일 들여오기(사용자 확정 2026-11-02) — 직원 드라이브에 쌓인 리뷰웹 이전 결과 파일을 같은 보관 폴더로. 보관 사본만(입금 기록 무관).
router.post('/payment/result-archive/import', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    res.json(await paymentResultArchiveSvc.importLegacyFile({ fileName: b.fileName, base64: b.base64 }));
  } catch (err) {
    if (err instanceof paymentResultArchiveSvc.ArchiveError) {
      const code = err.code === 'too_large' ? 413 : err.code === 'blocked' ? 409
        : ['disabled', 'no_folder', 'privacy_unknown'].includes(err.code) ? 503 : 400;
      return res.status(code).json({ ok: false, code: err.code, error: err.message });
    }
    if (err && err.code === '42P01') return res.status(503).json({ ok: false, code: 'not_ready', error: '보관 장부가 아직 준비되지 않았습니다.' });
    next(err);
  }
});

// ── 중복입금 회수 요청(결정 550) — 관리자·마스터만. 입금·지급 표는 읽기만 하고 payment_refund_requests 만 쓴다. ──
const paymentRefundSvc = require('../services/paymentRefund.service');
function _refundErr(err, res, next) {
  if (err && err.code === '42P01') {
    return res.status(503).json({ ok: false, code: 'not_ready', error: '중복입금 회수 저장소가 아직 준비되지 않았습니다(마이그레이션 263 적용 후 다시 시도하세요).' });
  }
  if (err instanceof paymentRefundSvc.RefundError) {
    return res.status(err.status).json({ ok: false, code: err.code, error: err.message, ...(err.requestId ? { requestId: err.requestId } : {}),
      ...(err.confirmReason ? { confirmReason: err.confirmReason, confirmText: err.confirmText } : {}) });
  }
  return _resultErr(err, res, next);
}
const _refund = run => async (req, res, next) => {
  try { res.set('Cache-Control', 'no-store').json({ ok: true, ...(await run(req)) }); }
  catch (err) { _refundErr(err, res, next); }
};
// 권한 두 개는 줄마다 글자 그대로 적는다 — paymentBatch 가드가 `/payment*` 선언을 그렇게 읽는다.
// 고정 경로(lookup)를 :id 보다 먼저 둔다.
router.get('/payment/refund/lookup', authMiddleware, adminOrMasterMiddleware, _refund(req => paymentRefundSvc.lookupTransfers({
  participantId: req.query.participantId, sheetId: req.query.sheetId, tabName: req.query.tabName, rowIndex: req.query.rowIndex, name: req.query.name })));
router.get('/payment/refund', authMiddleware, adminOrMasterMiddleware, _refund(req => paymentRefundSvc.list({ status: req.query.status, limit: req.query.limit })));
router.post('/payment/refund', authMiddleware, adminOrMasterMiddleware, _refund(req => {
  const b = req.body || {};
  return paymentRefundSvc.createRequest({ participantId: b.participantId, firstKey: b.firstKey, secondKey: b.secondKey,
    manual: b.manual, recipientConfirmed: b.recipientConfirmed, by: _by(req) });
}));
router.get('/payment/refund/:id', authMiddleware, adminOrMasterMiddleware, _refund(req => paymentRefundSvc.getRequest(req.params.id)));
router.post('/payment/refund/:id/sent', authMiddleware, adminOrMasterMiddleware, _refund(req => paymentRefundSvc.markSent({ id: req.params.id, by: _by(req) })));
router.post('/payment/refund/:id/returned', authMiddleware, adminOrMasterMiddleware, _refund(req => paymentRefundSvc.markReturned({ id: req.params.id, bankKey: (req.body || {}).bankKey, by: _by(req) })));
router.post('/payment/refund/:id/cancel', authMiddleware, adminOrMasterMiddleware, _refund(req => paymentRefundSvc.cancel({ id: req.params.id, reason: (req.body || {}).reason, by: _by(req) })));
router.post('/payment/refund/:id/reopen', authMiddleware, adminOrMasterMiddleware, _refund(req => paymentRefundSvc.reopen({ id: req.params.id, by: _by(req) })));
router.get('/payment/refund-account', authMiddleware, adminOrMasterMiddleware, _refund(() => paymentRefundSvc.getCompanyAccountInfo()));
router.post('/payment/refund-account', authMiddleware, adminOrMasterMiddleware, _refund(req => {
  const b = req.body || {};
  return paymentRefundSvc.saveCompanyAccount({ bank: b.bank, account: b.account, holder: b.holder, confirm: b.confirm, by: _by(req) });
}));

// ── 통장 자동 대조(결정 293 · 하나은행 결정 303) — 케이뱅크·하나은행 거래내역으로 회차를 확정한다. 기록은 결과 파일 반영과 같은 경로. ──
const paymentBankSvc = require('../services/paymentBank.service');
function _bankErr(err, res, next) {
  if (err && err.code === '42P01') {
    return res.status(503).json({ ok: false, code: 'not_ready', error: '통장 대조 저장소가 아직 준비되지 않았습니다(마이그레이션 203).' });
  }
  if (err instanceof paymentBankSvc.BankError) {
    return res.status(err.code === 'not_found' ? 404 : 400).json({ ok: false, code: err.code, error: err.message });
  }
  return _resultErr(err, res, next);
}
// 입금관리 맨 위 상품구입비 게이지(결정 296) — 인트라넷 리뷰 페이백 장부와 같은 숫자(합계만) · 쓰기 0
router.get('/payment/payback-gauge', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try { res.json(await svc.intranetPaybackGauge({ force: req.query.force === '1' })); } catch (err) { next(err); }
});
// 입금관리 「케이뱅크 미리 보낸 돈」(결정 452) — 인트라넷이 계산한 보내야 할 돈·작업별 남은 돈을 받아 그대로(읽기 전용 · 쓰기 0)
router.get('/payment/prefund', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try { res.json(await svc.intranetPaybackPrefund({ force: req.query.force === '1' })); } catch (err) { next(err); }
});
// 입금관리 「입금 대기」 만들기·취소(결정 452 · 2026-12-04 오후) — 저장은 인트라넷 한 곳. 리뷰웹은 검증해 전달만 한다(리뷰웹 DB 쓰기 0 · 금액 재계산 0).
router.post('/payment/prefund/pending', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    const r = await svc.intranetPaybackPendingCreate({ reqId: b.req_id, items: b.items, expectTotal: b.expect_total, actor: _by(req) });
    logger.info(`[payment] 입금 대기 만들기 by=${_by(req)} items=${Array.isArray(b.items) ? b.items.length : 0} → ${r.status}`);
    res.status(r.status).json(r.body);
  } catch (err) { next(err); }
});
router.post('/payment/prefund/pending/:id/cancel', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const r = await svc.intranetPaybackPendingCancel({ id: req.params.id, actor: _by(req) });
    logger.info(`[payment] 입금 대기 취소 by=${_by(req)} id=${String(req.params.id).slice(0, 80)} → ${r.status}`);
    res.status(r.status).json(r.body);
  } catch (err) { next(err); }
});
// 입금관리 맨 위: 통장 받은 상태 · 회차 밖으로 나간 돈 · 처리 안 된 회차별 대조(쓰기 0)
router.get('/payment/bank', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try { res.json(await paymentBankSvc.bankOverview()); } catch (err) { _bankErr(err, res, next); }
});
// 통장 받기(3분에 한 번 · force=버튼) + 깨끗한 회차 자동 확정 → 갱신된 개요
router.post('/payment/bank/sync', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const sync = await paymentBankSvc.syncBank({ by: _by(req), force: !!(req.body && req.body.force) });
    // 결정 302 — 통장을 받은 뒤 「오늘 확인할 것」을 맞춘다. 실패해도 통장 받기 응답은 그대로(fail-soft).
    // 결정 303 — 한 은행만 받았어도(다른 은행 실패) 받은 은행 몫은 맞춘다.
    if (sync && (sync.ok || sync.anyOk)) await _refreshOpsChecks(_by(req));
    res.json({ ...(await paymentBankSvc.bankOverview()), syncResult: sync });
  } catch (err) { _bankErr(err, res, next); }
});
// 한 회차의 대조 — '확인 필요' 금액의 사람 목록(실패자 고르기 화면)
router.get('/payment/batch/:id/bank', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const rec = await paymentBankSvc.inspectBatch(req.params.id);
    // 결정 302 — '확인 필요' 금액의 처리 전 줄에만 무료 힌트(우리 기록만 · 계좌번호는 싣지 않는다 · 실패 = 힌트 없음)
    const needAmounts = new Set((rec.amounts || []).filter(a => a.failures > 0).map(a => a.amount));
    const hintIds = (rec.items || []).filter(i => needAmounts.has(i.amount) && i.status === 'pending').map(i => i.id);
    const hints = await paymentBankSvc.itemHints(req.params.id, hintIds).catch(e => { logger.warn(`[payment] 고르기 힌트 실패: ${e.message}`); return {}; });
    const items = (rec.items || []).map(i => ({ id: i.id, reviewerName: i.reviewerName, tabName: i.tabName, amount: i.amount, status: i.status,
      hints: hints[String(i.id)] || [],
      ...(rec.mode === 'name' ? { matched: !!(rec.matched && rec.matched.has(String(i.id))) } : {}) }));   // 결정 317 — 통장 이름과 맞았나
    res.json({ ok: true, batchId: rec.batchId, seq: rec.seq, bank: rec.bank || null, state: rec.state, cluster: rec.cluster || null, outside: rec.outside || null,
      mixed: !!rec.mixed,   // 결정 317 — 리뷰웹 밖 줄이 섞인 묶음(통장으로 정하지 않음 · 결과 파일로)
      mode: rec.mode || 'amount', fileOnly: !!rec.fileOnly, needFile: !!rec.needFile,   // 결정 317 — 케이뱅크 = 결과 파일만 · 하나 = 이름
      amounts: (rec.amounts || []).map(({ paidTimes, ...x }) => x), items });
  } catch (err) { _bankErr(err, res, next); }
});
// 통장으로 확정 — 맞는 금액은 이체 완료, 고른 사람은 실패(고른 건수가 통장 부족 건수와 같아야 함)
router.post('/payment/batch/:id/bank-confirm', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    const out = await paymentBankSvc.confirmBatchFromBank({
      batchId: req.params.id, by: _by(req),
      failedItemIds: Array.isArray(b.failedItemIds) ? b.failedItemIds.map(String).slice(0, 500) : [],
      notifyFailed: b.notifyFailed !== false,
    });
    await _refreshOpsChecks(_by(req));   // 결정 302 — 뺀 사람을 고르면 그 「확인할 것」 줄이 바로 접힌다
    res.json(out);
  } catch (err) { _bankErr(err, res, next); }
});

/* ── 「오늘 확인할 것」 (결정 302) — 홈·입금관리가 같은 목록을 쓴다. 입금관리와 같은 권한(admin/master). ── */
const opsCheckSvc = require('../services/opsCheck.service');
const managerCheckSvc = require('../services/managerOpsCheck.service');
// Home-only manager questions: independent cursor and editor capability, never the payment bank list.
router.get('/ops-checks/managers', authMiddleware, adminOrMasterMiddleware, async (req,res,next)=>{
  try {
    const after=Number(req.query.after || 0);
    if(!Number.isSafeInteger(after)||after<0) return res.status(400).json({ok:false,error:'목록을 새로고침해 주세요.'});
    await managerCheckSvc.refresh(pool);
    const allowed=await require('../utils/workdeskEditors').canEdit(req.admin);
    res.json({ok:true,...await managerCheckSvc.list({db:pool,allowed,after})});
  } catch(err){next(err);}
});
router.post('/ops-checks/:id/manager-answer', authMiddleware, adminOrMasterMiddleware, async(req,res,next)=>{
  try {
    const id=Number(req.params.id), b=req.body||{};
    if(!Number.isSafeInteger(id)||id<=0) return res.status(400).json({ok:false,error:'잘못된 요청입니다.'});
    const item=await managerCheckSvc.answer({db:pool,id,choice:b.choice,baseVersion:b.baseVersion,admin:req.admin,by:_by(req)});
    res.json({ok:true,item});
  } catch(err){
    if(err instanceof opsCheckSvc.OpsCheckError) return res.status(err.status || (err.code==='forbidden'?403:err.code==='not_found'?404:err.code==='stale'?409:400)).json({ok:false,code:err.code,error:err.message});
    next(err);
  }
});
async function _refreshOpsChecks(by) {
  try { await opsCheckSvc.refreshBankChecks({ by }); return true; }
  catch (e) { logger.warn(`[opsCheck] 확인할 것 갱신 실패(통장·확정은 그대로): ${e.message}`); return false; }
}
// 결정 324 — 작업표 빈 줄이 없어 구매양식이 작업표에 못 들어간 주문(홈 전용 · 은행 목록·담당자 질문과 섞지 않는다).
const slotCheckSvc = require('../services/workboardSlotOpsCheck.service');
router.get('/ops-checks/slots', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const after = Number(req.query.after || 0);   // 담당자 질문과 같은 커서(50개씩 · 「더 보기」)
    if (!Number.isSafeInteger(after) || after < 0) return res.status(400).json({ ok: false, error: '목록을 새로고침해 주세요.' });
    await slotCheckSvc.refresh(pool);
    const allowed = await require('../utils/workdeskEditors').canEdit(req.admin);
    res.json({ ok: true, ...await slotCheckSvc.list({ db: pool, allowed, after }) });
  } catch (err) { next(err); }
});
router.post('/ops-checks/:id/slot-answer', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const id = Number(req.params.id), b = req.body || {};
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ ok: false, error: '잘못된 요청입니다.' });
    const item = await slotCheckSvc.answer({ db: pool, id, choice: String(b.choice || ''), admin: req.admin, by: _by(req) });
    res.json({ ok: true, item });
  } catch (err) {
    if (err instanceof opsCheckSvc.OpsCheckError) return res.status(err.status || (err.code === 'forbidden' ? 403 : err.code === 'not_found' ? 404 : 400)).json({ ok: false, code: err.code, error: err.message });
    next(err);
  }
});
router.get('/ops-checks', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try { res.json({ ok: true, items: await opsCheckSvc.listChecks({}) }); } catch (err) { next(err); }
});
router.post('/ops-checks/:id/answer', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ ok: false, error: '잘못된 요청입니다.' });
    const b = req.body || {};
    const item = await opsCheckSvc.answerCheck({ id, key: String(b.key || ''), choice: String(b.choice || ''), memo: b.memo, by: _by(req) });
    res.json({ ok: true, item });
  } catch (err) {
    if (err instanceof opsCheckSvc.OpsCheckError) return res.status(err.code === 'not_found' ? 404 : 400).json({ ok: false, code: err.code, error: err.message });
    next(err);
  }
});

router.get('/payment/batch/:id/result-preview', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try { res.json(await paymentResultSvc.getLatestResultPreview(req.params.id)); }
  catch (err) { _resultErr(err, res, next); }
});

// 회차 밖 이체는 절대 자동 입금 처리하지 않는다. 관리자가 통장표시로 작업을 찾고
// 선택한 뒤, 참여자·기존 입금 이력을 조회해 중복입금 가능성만 확인한다.
router.get('/payment/unconfirmed-work-search', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try { res.json(await paymentResultSvc.searchUnconfirmedWorkCandidates({ query: req.query.q })); }
  catch (err) { _resultErr(err, res, next); }
});

router.post('/payment/batch/:id/unconfirmed-work-inspect', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    res.json(await paymentResultSvc.inspectUnconfirmedWorkMatch({
      batchId: req.params.id, uploadId: b.uploadId, memo: b.memo,
      sheetId: b.sheetId, tabName: b.tabName,
    }));
  } catch (err) { _resultErr(err, res, next); }
});

router.post('/payment/batch/:id/unconfirmed-transfer-review', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    if (b.confirm !== true) return res.status(400).json({ ok: false, code: 'need_confirm', error: '이체 결과와 조치를 확인한 뒤 처리해 주세요.' });
    res.json(await paymentResultSvc.reviewUnconfirmedTransfer({
      batchId: req.params.id, uploadId: b.uploadId, memo: b.memo, sheetId: b.sheetId, tabName: b.tabName,
      resultSeq: b.resultSeq, action: b.action, note: b.note, caseInfo: b.caseInfo, by: _by(req),
    }));
  } catch (err) { _resultErr(err, res, next); }
});

/* 결정 317(방식 B) — 「리뷰웹 밖 작업」 표시. 블로그·예약자리뷰처럼 리뷰웹에 없는 작업을 같은 대량이체로 보낸 줄을
   미확인에서 빼는 **분류 기록**이다(입금 기록·작업보드는 건드리지 않는다). 같은 줄 두 번 쓰기 금지는 paymentProof 검사 그대로. */
const paymentExternalWorkSvc = require('../services/paymentExternalWork.service');
function _extErr(err, res, next) {
  if (err && err.code === '42P01') {
    return res.status(503).json({ ok: false, code: 'not_ready', error: '리뷰웹 밖 작업 저장소가 아직 준비되지 않았습니다(마이그레이션 208).' });
  }
  if (err instanceof paymentExternalWorkSvc.ExternalWorkError) {
    const code = err.code === 'not_found' ? 404 : ['not_unmatched', 'cancelled'].includes(err.code) ? 409 : 400;
    return res.status(code).json({ ok: false, code: err.code, error: err.message });
  }
  return _resultErr(err, res, next);
}
router.post('/payment/batch/:id/external-work', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    res.json(await paymentExternalWorkSvc.markExternalWork({
      batchId: req.params.id, uploadId: b.uploadId, seqs: b.seqs, workName: b.workName, by: _by(req),
    }));
  } catch (err) { _extErr(err, res, next); }
});
router.get('/payment/batch/:id/external-work', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try { res.json({ ok: true, items: await paymentExternalWorkSvc.listForUpload(String(req.query.uploadId || '')) }); }
  catch (err) { _extErr(err, res, next); }
});
router.delete('/payment/external-work/:markId', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try { res.json(await paymentExternalWorkSvc.unmarkExternalWork({ id: req.params.markId, by: _by(req) })); }
  catch (err) { _extErr(err, res, next); }
});
router.get('/payment/external-work/names', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try { res.json({ ok: true, names: await paymentExternalWorkSvc.recentWorkNames() }); }
  catch (err) { _extErr(err, res, next); }
});

router.get('/payment/batch/:id/duplicate-payment-cases', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try { res.json(await paymentResultSvc.listDuplicatePaymentCases({ batchId: req.params.id })); }
  catch (err) { _resultErr(err, res, next); }
});

router.patch('/payment/duplicate-payment-case/:caseId', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    res.json(await paymentResultSvc.updateDuplicatePaymentCase({
      caseId: req.params.caseId, caseStatus: b.caseStatus, ownerName: b.ownerName,
      dueAt: b.dueAt, memo: b.memo, by: _by(req),
    }));
  } catch (err) { _resultErr(err, res, next); }
});

// 계좌가 다른 실제 이체는 자동 처리하지 않는다. 저장된 결과 행과 회차 실패 항목을 서버에서 다시 대조하고,
// 관리자가 명시적으로 확인한 경우에만 감사 이력과 함께 입금 완료로 전환한다.
router.post('/payment/batch/:id/unconfirmed-reconcile', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    if (b.confirm !== true) return res.status(400).json({ ok: false, code: 'need_confirm', error: '계좌 불일치 이체를 확인한 뒤 반영해 주세요.' });
    res.json(await paymentResultSvc.reconcileAccountMismatch({
      batchId: req.params.id, uploadId: b.uploadId, itemId: b.itemId, resultSeq: b.resultSeq, by: _by(req),
    }));
  } catch (err) { _resultErr(err, res, next); }
});

// 회차 스냅샷과 실제 이체금액이 달라도, 현재 작업보드 표시금액(+리뷰비)·계좌·예금주가
// 유일하게 일치하고 관리자가 사유를 남긴 경우에만 입금완료로 전환한다.
router.post('/payment/batch/:id/amount-mismatch-reconcile', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    if (b.confirm !== true) return res.status(400).json({ ok: false, code: 'need_confirm', error: '세 금액과 승인 사유를 확인한 뒤 반영해 주세요.' });
    res.json(await paymentResultSvc.reconcileAmountMismatch({
      batchId: req.params.id, uploadId: b.uploadId, itemId: b.itemId,
      resultSeq: b.resultSeq, note: b.note, by: _by(req),
    }));
  } catch (err) { _resultErr(err, res, next); }
});

// 과거 방식으로 이미 반영된 회차의 상태만 정합화한다. 항목의 입금 기록은 다시 쓰지 않는다.
router.post('/payment/batch/:id/mark-applied', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    if ((req.body || {}).confirm !== true) {
      return res.status(400).json({ ok: false, code: 'need_confirm', error: '확인 후 적용완료 처리를 진행해 주세요.' });
    }
    res.json(await paymentResultSvc.markBatchApplied({ batchId: req.params.id, by: _by(req) }));
  } catch (err) { _resultErr(err, res, next); }
});

// 이미 입금 처리된 항목의 작업표 입금일만 다시 기록한다. 입금 원장·회차 상태는 건드리지 않는다.
router.post('/payment/batch/:id/deposit-date-backfill', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    res.json(await paymentResultSvc.backfillPaidDepositStamp({ batchId: req.params.id, by: _by(req) }));
  } catch (err) { _resultErr(err, res, next); }
});

// (POST /payment/repair/manual-811-deposit-dates·GET /manual-811-transfer-preview — 실행 완료된 1회용 복구, 2026-09-28 제거 · 결정 186 59번)

// "직원이 최초로 적은 입금일" 복원 — 원래 줄에 새기고, 번진 줄에서 지우고, 오버레이를 이력으로 내린다.
//   판정: 리뷰 제출된 줄이 정확히 1개일 때만 자동. 0개·2개 이상은 보류(사람이 고른다).
router.get('/payment/repair/deposit-overlay-fix', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    res.json(await manualDepositRepairSvc.previewOverlayFanoutFix({
      sheetId: String(req.query.sheetId || ''), tabName: String(req.query.tabName || ''),
    }));
  } catch (err) { next(err); }
});

router.post('/payment/repair/deposit-overlay-fix', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    if (b.confirm !== true) {
      return res.status(400).json({ ok: false, code: 'need_confirm', error: '복원 내용을 확인해 주세요.' });
    }
    res.json(await manualDepositRepairSvc.applyOverlayFanoutFix({
      sheetId: String(b.sheetId || ''), tabName: String(b.tabName || ''), by: _by(req),
      decisions: Array.isArray(b.decisions) ? b.decisions.slice(0, 500) : null,
    }));
  } catch (err) {
    if (err && err.code) return res.status(400).json({ ok: false, code: err.code, error: err.message });
    next(err);
  }
});

// 번진 입금일 정리 — 미리보기(읽기 전용) / 실행(confirm 필수).
//   판정: 그룹에 리뷰 제출된 줄이 정확히 1개일 때만 그 줄을 남기고 나머지에서 그 날짜를 회수한다.
//   0개·2개 이상은 보류(사람이 고른다) — 서버가 임의로 정하지 않는다.
router.get('/payment/repair/deposit-fanout-cleanup', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    res.json(await manualDepositRepairSvc.previewDepositFanoutCleanup({
      sheetId: String(req.query.sheetId || ''), tabName: String(req.query.tabName || ''),
      stamp: String(req.query.stamp || '8/11'),
    }));
  } catch (err) { next(err); }
});

router.post('/payment/repair/deposit-fanout-cleanup', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    if (b.confirm !== true) {
      return res.status(400).json({ ok: false, code: 'need_confirm', error: '정리 내용을 확인해 주세요.' });
    }
    res.json(await manualDepositRepairSvc.applyDepositFanoutCleanup({
      sheetId: String(b.sheetId || ''), tabName: String(b.tabName || ''),
      stamp: String(b.stamp || '8/11'), by: _by(req),
    }));
  } catch (err) {
    if (err && err.code) return res.status(400).json({ ok: false, code: err.code, error: err.message });
    next(err);
  }
});

// 입금일 오염 진단 — 읽기 전용(쓰기 쿼리 0). 어떤 것도 고치지 않고 세기만 한다.
//   ① 앵커가 여러 줄을 가리키는 수동 입금 마커 ② 리뷰 미작성인데 입금 기록 ③ 입금 원장 중복
router.get('/payment/repair/deposit-anomalies', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    res.json(await manualDepositRepairSvc.depositAnomalyReport({
      sheetId: String(req.query.sheetId || ''), tabName: String(req.query.tabName || ''),
    }));
  } catch (err) { next(err); }
});

// Admin-only, explicit support correction.  Accept visible workboard seq values
// so the operator can verify the source/destination rows before moving a date.
router.post('/payment/repair/move-deposit-date', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    if (b.confirm !== true) {
      return res.status(400).json({ ok: false, code: 'need_confirm', error: '입금일 이동 내용을 확인해 주세요.' });
    }
    res.json(await manualDepositRepairSvc.moveDepositDateBetweenRows({
      sheetId: String(b.sheetId || ''), tabName: String(b.tabName || ''),
      sourceSeqs: b.sourceSeqs, targetSeqs: b.targetSeqs, date: String(b.date || ''), by: _by(req),
    }));
  } catch (err) {
    if (err && err.code) return res.status(400).json({ ok: false, code: err.code, error: err.message });
    if (err) return res.status(500).json({ ok: false, code: 'manual_move_failed', error: err.message || '수동 입금일 이동에 실패했습니다.' });
    next(err);
  }
});

// 결과 파일 누락분이 실제 은행 실패로 확인된 경우에만, 대기 항목을 실패로 확정한다.
router.post('/payment/batch/:id/confirm-failures', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    if ((req.body || {}).confirm !== true) {
      return res.status(400).json({ ok: false, code: 'need_confirm', error: '확인 후 이체실패 처리를 진행해 주세요.' });
    }
    res.json(await paymentResultSvc.confirmOutstandingFailures({ batchId: req.params.id, by: _by(req) }));
  } catch (err) { _resultErr(err, res, next); }
});

// ═══════════════════════════════════════════════════════════
// 오더·공고 맞추기(결정 275 · 사용자 확정 2026-10-21 「C스타일 · 관리자 이상」)
//   GET  /api/trackb/bidir/reconcile          값이 다른(연결 전) 작업과 칸마다의 차이 — 읽기만
//   POST /api/trackb/bidir/reconcile/:woId    { picks:{칸 id:'order'|'campaign'}, fingerprint, dryRun?, opId? } → 맞추고 연결(dryRun = 해 보고 되돌림)
//   POST /api/trackb/bidir/reconcile/:woId/skip { skip:boolean } → 「따로 두기」(담당자 팝업이 더 묻지 않음 · 결정 284) — 값·연결은 그대로
// ★ 쓰기는 공유 저장 한 곳(applySharedPatch, origin 'reconcile') — 이 라우트는 전달만 한다.
// ═══════════════════════════════════════════════════════════
router.get('/bidir/reconcile', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    // 결정 312 — ?archived=1 = 마감(보관)된 공고 묶음(관리자 화면 전용 · 담당자 팝업은 기본 목록만 본다)
    const out = await require('../services/sharedReconcile.service').listReconcile(pool, { archived: req.query.archived === '1' });
    res.json({ ok: true, ...out });
  } catch (err) { next(err); }
});

router.post('/bidir/reconcile/:woId/skip', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const r = await require('../services/sharedReconcile.service').setReconcileSkip({
      workOrderId: String(req.params.woId || ''), skip: !!(req.body && req.body.skip === true),
      actor: (req.admin && req.admin.name) || '' });
    res.status(r.status).json(r.body);
  } catch (err) { next(err); }
});

router.post('/bidir/reconcile/:woId', authMiddleware, adminOrMasterMiddleware, async (req, res, next) => {
  try {
    const b = req.body || {};
    const picks = b.picks && typeof b.picks === 'object' && !Array.isArray(b.picks) ? b.picks : {};
    const r = await require('../services/sharedReconcile.service').reconcileSharedOrder({
      workOrderId: String(req.params.woId || ''), picks, fingerprint: String(b.fingerprint || ''), dryRun: b.dryRun === true, archived: b.archived === true,
      actor: (req.admin && req.admin.name) || '오더·공고 맞추기', opId: String(b.opId || '').slice(0, 80) });
    res.status(r.status).json(r.body);
  } catch (err) { next(err); }
});

module.exports = router;
