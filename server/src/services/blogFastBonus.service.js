'use strict';

/**
 * 블로그체험단 2단계 — 공고의 「빠른 포스팅 추가금」 구간표 저장 (결정 512 · migration 248).
 *
 * 결정 508 의 `saveMinBlogGrade` 와 같은 방식: **큰 INSERT/UPDATE 문장에 끼우지 않고 저장 직후 이 칸만 따로** 쓴다
 * (공고 INSERT·UPDATE 칸 목록을 고정한 기존 가드를 흔들지 않고, 칸이 아직 없는 배포 창에서도 공고 저장 자체는 죽지 않는다).
 *  · 안 보냄(undefined/null) = 유지 — 이 칸이 없는 화면·리뷰어앱 편집이 저장해도 안 지워진다
 *  · [] = 추가금 없음으로 비움 · 구간 배열 = 그 값으로 교체
 *  · **블로그 공고가 아니면 쓰지 않는다**(판정 = utils/workKind.resolveWorkKind 공고 > 탭 · 판정 불가 = 리뷰로 접혀 안 쓴다)
 *  · **연결(양방향) 공고 공유 칸(sharedFields)에 넣지 않는다** — 리뷰웹 전용 칸이다(결정 490 의 혼합 배송 리뷰비와 같은 이유:
 *    인트라넷 수정이 진행 중 공고의 금액을 조용히 바꾸면 안 된다 · 이미 참여한 분은 스냅샷이 지키지만 새 신청의 표가 바뀐다).
 *
 * 검증은 `utils/blogFastBonus.normalizeBlogFastBonus` 한 곳 — 핸들러는 **쓰기 전에** `parseRequest` 로 먼저 거른다(400 · 쓰기 0).
 */

const { logger } = require('../utils/logger');
const { resolveWorkKind } = require('../utils/workKind');
const { normalizeBlogFastBonus } = require('../utils/blogFastBonus');

/** 핸들러 앞머리 검증 — 틀린 값은 400 으로 돌려 **저장 전에** 끝낸다. 안 보냈으면 {ok:true, provided:false}. */
function parseRequest(value) { return normalizeBlogFastBonus(value); }

/**
 * @returns {Promise<string|null>} null = 문제 없음(쓰지 않은 경우 포함) · 문장 = 응답 경고(화면이 「저장되지 않았다」고 말한다)
 */
async function saveBlogFastBonus(db, id, value, row) {
  const parsed = normalizeBlogFastBonus(value);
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
    // 블로그가 아닌 공고에 구간표가 오면 쓰지 않고 말한다(빈 배열 = 비우기 요청은 조용히 무시)
    return parsed.tiers.length ? '블로그체험단 공고에서만 빠른 포스팅 추가금을 쓸 수 있어요 — 저장하지 않았습니다.' : null;
  }

  try {
    await db.query('UPDATE recruit_campaigns SET blog_fast_bonus = $2::jsonb WHERE id = $1', [id, JSON.stringify(parsed.tiers)]);
    if (row) row.blog_fast_bonus = parsed.tiers;
    return null;
  } catch (e) {
    logger.warn(`[campaign] 빠른 포스팅 추가금 저장 실패(${id}): ${e.message}`);
    return '빠른 포스팅 추가금 저장 실패: ' + e.message;
  }
}

/** 신청에 박제할 구간표 — 공고 칸을 읽어 규칙에 맞는 비지 않은 표면 그 표를, 아니면 null(= 박제 안 함 = 추가금 없음). */
function snapshotTiers(campaignValue) {
  const { readStoredTiers } = require('../utils/blogFastBonus');
  const r = readStoredTiers(campaignValue);
  return r.state === 'ok' ? r.tiers : null;
}

module.exports = { parseRequest, saveBlogFastBonus, snapshotTiers };
