'use strict';

/**
 * 블로그체험단 4단계 — 공고의 「블로그 가이드」 칸 저장 (결정 522 · migration 253).
 *
 * 결정 512 의 `saveBlogFastBonus` 와 같은 방식: **큰 INSERT/UPDATE 문장에 끼우지 않고 저장 직후 이 칸만 따로** 쓴다
 * (공고 INSERT·UPDATE 칸 목록을 고정한 기존 가드를 흔들지 않고, 칸이 아직 없는 배포 창에서도 공고 저장 자체는 죽지 않는다).
 *  · 안 보냄(undefined/null) = 유지 — 이 칸이 없는 화면·리뷰어앱 편집이 저장해도 안 지워진다
 *  · 비어 있는 값(모든 칸이 비었거나 점검 기준이 없고 메모도 없음) = 가이드 없음(NULL)으로 비움 · 객체 = 그 값으로 교체
 *  · **블로그 공고가 아니면 쓰지 않는다**(판정 = utils/workKind.resolveWorkKind 공고 > 탭 · 판정 불가 = 리뷰로 접혀 안 쓴다)
 *  · **연결(양방향) 공고 공유 칸(sharedFields)에 넣지 않는다** — 리뷰웹 전용 칸이다(인트라넷 수정이 진행 중 공고의 점검 기준을 조용히 바꾸면 안 된다).
 *
 * 검증(저장 400 사유)은 `utils/blogGuide.normalizeBlogGuide` 한 곳 — 핸들러는 **쓰기 전에** `parseRequest` 로 먼저 거른다(400 · 쓰기 0).
 */
const { logger } = require('../utils/logger');
const { resolveWorkKind } = require('../utils/workKind');
const { normalizeBlogGuide, readStoredGuide, guideItems } = require('../utils/blogGuide');

/** 핸들러 앞머리 검증 — 틀린 값은 400 으로 돌려 **저장 전에** 끝낸다. 안 보냈으면 {ok:true, provided:false}. */
function parseRequest(value) { return normalizeBlogGuide(value); }

/**
 * @returns {Promise<string|null>} null = 문제 없음(쓰지 않은 경우 포함) · 문장 = 응답 경고(화면이 「저장되지 않았다」고 말한다)
 */
async function saveBlogGuide(db, id, value, row) {
  const parsed = normalizeBlogGuide(value);
  if (!parsed.ok) return parsed.error;              // 핸들러가 먼저 거르므로 여기까지 오면 직접 호출 — 쓰지 않고 말한다
  if (!parsed.provided) return null;

  let kind = 'review';
  try {
    const campKind = row && row.work_kind;
    let tabKind = null;
    if (!String(campKind || '').trim() && row && row.linked_sheet_id && row.linked_tab_name) {
      tabKind = await require('./workKindContext.service').workKindForTab({ sheetId: row.linked_sheet_id, tabName: row.linked_tab_name });
    }
    kind = resolveWorkKind({ campaignKind: campKind, tabKind });
  } catch (_) { kind = 'review'; }
  if (kind !== 'blog') {
    // 블로그가 아닌 공고에 가이드가 오면 쓰지 않고 말한다(비우기 요청은 조용히 무시)
    return parsed.guide ? '블로그체험단 공고에서만 블로그 가이드를 쓸 수 있어요 — 저장하지 않았습니다.' : null;
  }

  try {
    await db.query('UPDATE recruit_campaigns SET blog_guide = $2::jsonb WHERE id = $1', [id, parsed.guide ? JSON.stringify(parsed.guide) : null]);
    if (row) row.blog_guide = parsed.guide;
    return null;
  } catch (e) {
    logger.warn(`[campaign] 블로그 가이드 저장 실패(${id}): ${e.message}`);
    return '블로그 가이드 저장 실패: ' + e.message;
  }
}

/** 공개 응답(공고 상세·목록)에 실을 모양 — 읽을 수 있는 가이드면 { items:[{key,text}], memo }, 아니면 null. 점검 기준 숫자·키워드 원본은 items 문장으로만 나간다. */
function publicView(value) {
  const s = readStoredGuide(value);
  if (s.state !== 'ok') return null;
  const items = guideItems(s.guide);
  if (!items.length && !s.guide.memo) return null;
  return { items, memo: s.guide.memo || '' };
}

/**
 * ★ 줄 → 소속 공고 · 가이드 해석 **단일 출처**(결정 522 · 자동 검토 반영) — 블로거에게 보이는 가이드(guideViewsForRows)·점검 기준(blogPostCheck.loadContext)·입금 보류(holdKeysForRows)가 모두 이 한 SQL 을 쓴다.
 *   공고 = 줄 주문의 신청 공고. **신청 공고가 있으면 그 공고만**(가이드가 NULL 이어도 다른 공고로 넘어가지 않는다) · 신청 공고가 없을 때만 그 작업에 연결된 가장 최근 공고.
 *   키 = `시트\u0000탭\u0000줄`(blogPostCheck.rowKey 와 같다). 값 = {campaignId, guide(저장된 원본), landingUrl}. 조회 실패는 던진다(호출부가 알아서 접는다).
 * @returns {Promise<Map<string,{campaignId:string, guide:any, landingUrl:string}>>}
 */
async function resolveGuideRows(db, rows) {
  const out = new Map();
  if (!rows || !rows.length) return out;
  const { rows: found } = await db.query(
    `/* blog_guide_resolve */
     SELECT t.sheet_id, t.tab_name, t.row_index,
            CASE WHEN ca.campaign_id IS NOT NULL THEN ca.campaign_id ELSE rc2.id END AS campaign_id,
            CASE WHEN ca.campaign_id IS NOT NULL THEN rc1.blog_guide ELSE rc2.blog_guide END AS guide,
            CASE WHEN ca.campaign_id IS NOT NULL THEN rc1.landing_url ELSE rc2.landing_url END AS landing_url
       FROM unnest($1::text[], $2::text[], $3::int[]) AS t(sheet_id, tab_name, row_index)
       LEFT JOIN campaign_participants cp
         ON cp.sheet_id = t.sheet_id AND cp.tab_name = t.tab_name AND cp.seq = t.row_index AND cp.active = TRUE AND cp.deleted_at IS NULL
       LEFT JOIN order_submissions os ON os.id = cp.order_submission_id AND os.deleted_at IS NULL
       LEFT JOIN campaign_applications ca ON ca.id = os.campaign_application_id
       LEFT JOIN recruit_campaigns rc1 ON rc1.id = ca.campaign_id
       LEFT JOIN LATERAL (SELECT r.id, r.blog_guide, r.landing_url FROM recruit_campaigns r WHERE r.linked_sheet_id = t.sheet_id AND r.linked_tab_name = t.tab_name
                           ORDER BY r.created_at DESC LIMIT 1) rc2 ON TRUE`,
    [rows.map(r => r.sheetId), rows.map(r => r.tabName), rows.map(r => Number(r.rowIndex))]);
  for (const f of found) {
    out.set([f.sheet_id, f.tab_name, f.row_index].join('\u0000'), { campaignId: f.campaign_id ? String(f.campaign_id) : '', guide: f.guide, landingUrl: f.landing_url || '' });
  }
  return out;
}

/** 블로거 리뷰 제출 창용 — 줄마다 그 줄 공고의 가이드 보기(문장 목록). 읽을 수 있는 가이드가 없으면 키 없음. 조회 실패는 던진다(호출부가 안내만 빼고 계속). */
async function guideViewsForRows(db, rows) {
  const out = new Map();
  const resolved = await resolveGuideRows(db, rows);
  for (const [k, v] of resolved) {
    const view = publicView(v.guide);
    if (view) out.set(k, view);
  }
  return out;
}

module.exports = { parseRequest, saveBlogGuide, publicView, resolveGuideRows, guideViewsForRows };
