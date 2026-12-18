/**
 * blogGrade.service.js — 블로그체험단 「블덱스 등급 기록」과 「공고별 최소 등급」 (결정 508 · migration 245)
 *
 * ★ 기록 = 직원이 블덱스 화면(자체 지수)을 보고 적은 값이다. 서버는 블덱스·슈퍼멤버스를 부르지 않는다.
 * ★ 판정 단일 출처: 등급 순서·미달 = `utils/blogGrade` · 아이디 뽑기 = `utils/blogId`.
 * ★ 읽기는 전부 fail-soft(표·칸이 없거나 조회가 실패해도 승인 큐 응답을 막지 않는다 — 「등급 없음」으로 접는다).
 *   쓰기는 숨기지 않는다(실패를 호출부에 알린다).
 */
const { logger } = require('../utils/logger');
const { GRADES, gradeRank, normalizeGrade, normalizeMinGrade } = require('../utils/blogGrade');
const { extractBlogId } = require('../utils/blogId');
const { resolveWorkKind } = require('../utils/workKind');

/**
 * 신청 행들에 블로그 아이디와 그 아이디의 **최신** 등급 기록을 붙인다(제자리 수정).
 *  blog_id · blog_grade('' = 미확인) · blog_grade_checked_at(null) · blog_grade_checked_by('')
 * 같은 아이디가 여러 줄이어도 조회는 한 번. 조회 실패는 던지지 않는다 — 아이디는 붙고 등급만 비는다.
 */
async function annotateBlogGrades(db, rows) {
  const list = Array.isArray(rows) ? rows : [];
  const ids = new Set();
  for (const r of list) {
    r.blog_id = extractBlogId(r.blog_url);
    r.blog_grade = '';
    r.blog_grade_checked_at = null;
    r.blog_grade_checked_by = '';
    if (r.blog_id) ids.add(r.blog_id);
  }
  if (!ids.size) return list;
  let latest = new Map();
  try {
    const { rows: g } = await db.query(
      `SELECT DISTINCT ON (lower(blog_id)) lower(blog_id) AS blog_id, grade, checked_at, checked_by
         FROM reviewer_blog_grades
        WHERE lower(blog_id) = ANY($1::text[])
        ORDER BY lower(blog_id), checked_at DESC, id DESC`,
      [[...ids]]);
    latest = new Map(g.map(x => [String(x.blog_id).toLowerCase(), x]));
  } catch (e) {
    // 표가 아직 없거나(42P01) 일시 장애 — 등급만 비워 둔다(승인 큐는 그대로 뜬다)
    logger.warn(`[blogGrade] 등급 기록 조회 실패(등급 없음으로 표시): ${e.code || ''} ${e.message}`);
    return list;
  }
  for (const r of list) {
    const x = r.blog_id ? latest.get(r.blog_id) : null;
    if (!x) continue;
    const g = normalizeGrade(x.grade);
    if (!g) continue;                       // 저장 API 가 15단계만 받지만, 손으로 고친 값이 와도 미확인으로 접는다
    r.blog_grade = g;
    r.blog_grade_checked_at = x.checked_at || null;
    r.blog_grade_checked_by = String(x.checked_by || '');
  }
  return list;
}

/** 공고의 최소 등급. 기준 없음·칸 없음·조회 실패·15단계가 아닌 값 = ''(미달 판정을 하지 않는다). */
async function loadMinBlogGrade(db, campaignId) {
  try {
    const { rows } = await db.query('SELECT min_blog_grade FROM recruit_campaigns WHERE id = $1', [campaignId]);
    return normalizeGrade(rows[0] && rows[0].min_blog_grade) || '';
  } catch (e) {
    logger.warn(`[blogGrade] 공고 최소 등급 조회 실패(기준 없음으로 표시) camp=${campaignId}: ${e.code || ''} ${e.message}`);
    return '';
  }
}

/**
 * 등급 한 줄 기록. 요청 본문의 아이디는 받지 않는다 — **그 신청의 blog_url 에서 서버가 뽑는다.**
 * @returns {Promise<{ok:true, blog_id, grade, grade_rank, checked_at, checked_by} | {ok:false, status, reason?, error}>}
 *   아이디를 못 뽑는 주소(단축 주소·비네이버 등)는 거절한다 — 엉뚱한 키로 쌓으면 다른 사람의 등급으로 읽힌다.
 */
async function recordBlogGrade(db, { campaignId, applicationId, grade, checkedBy }) {
  const appId = parseInt(applicationId, 10);
  if (!appId) return { ok: false, status: 400, error: 'applicationId 필수' };
  const g = normalizeGrade(grade);
  if (!g) return { ok: false, status: 400, reason: 'bad_grade', error: `등급 값이 올바르지 않습니다. (${GRADES.join(' · ')} 중 하나)` };

  const { rows } = await db.query(
    `SELECT id, campaign_id, blog_url, phone8, owner_phone8, status FROM campaign_applications WHERE id = $1 AND campaign_id = $2`,
    [appId, campaignId]);
  if (!rows.length) return { ok: false, status: 404, error: '신청을 찾을 수 없습니다.' };
  const a = rows[0];
  const blogId = extractBlogId(a.blog_url);
  if (!blogId) {
    return { ok: false, status: 400, reason: 'no_blog_id',
      error: '이 신청의 블로그 주소에서 블로그 아이디를 읽지 못했어요. 등급은 기록하지 않고, 승인·반려는 그대로 할 수 있어요.' };
  }

  // 리뷰어 연결(참고용) — 같은 번호의 리뷰어가 딱 한 명일 때만. 모호하면 NULL(지어내지 않는다).
  let reviewerId = null;
  try {
    const { rows: rv } = await db.query('SELECT id FROM reviewers WHERE phone8 = $1 LIMIT 2', [String(a.phone8 || '')]);
    if (rv.length === 1) reviewerId = rv[0].id;
  } catch (e) { logger.warn(`[blogGrade] 리뷰어 연결 조회 실패(연결 없이 기록): ${e.message}`); }

  const by = String(checkedBy || 'admin').slice(0, 100);
  try {
    const { rows: ins } = await db.query(
      `INSERT INTO reviewer_blog_grades (blog_id, grade, grade_rank, source, reviewer_id, campaign_id, application_id, checked_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING checked_at`,
      [blogId, g, gradeRank(g), 'blogdex', reviewerId, String(campaignId), a.id, by]);
    return { ok: true, blog_id: blogId, grade: g, grade_rank: gradeRank(g), checked_at: ins[0] && ins[0].checked_at, checked_by: by };
  } catch (e) {
    if (e && e.code === '42P01') {
      logger.warn('[blogGrade] reviewer_blog_grades 표가 아직 없음 — migration 245 대기');
      return { ok: false, status: 503, reason: 'not_ready', error: '등급 기록 기능을 준비 중이에요. 1~2분 뒤 다시 눌러 주세요.' };
    }
    throw e;
  }
}

/**
 * 공고 최소 등급 저장 — **큰 INSERT/UPDATE 에 끼우지 않고 저장 직후 이 칸만 따로** 쓴다(결정 260 `_saveRequiredDeliveryMemo` 와 같은 이유).
 *  · undefined/null = 유지(이 칸이 없는 화면·리뷰어앱 편집이 저장해도 안 지워진다)
 *  · '' = 기준 없음 · 15단계 중 하나 = 그 값 · 그 밖 = 쓰지 않고 경고 문장
 *  · **블로그 공고가 아니면 건드리지 않는다**(판정 = utils/workKind.resolveWorkKind 공고 > 탭, 판정 불가 = 리뷰로 접혀 안 쓴다)
 * @returns {Promise<string|null>} null = 문제 없음(쓰지 않은 경우 포함) · 문장 = 응답 경고
 */
async function saveMinBlogGrade(db, id, value, row) {
  if (value === undefined || value === null) return null;
  const v = normalizeMinGrade(value);
  if (v === null) return '최소 블로그 등급 값이 올바르지 않아 저장하지 않았습니다 — 목록에서 다시 골라 주세요.';

  let kind = 'review';
  try {
    const campKind = row && row.work_kind;
    let tabKind = null;
    if (!String(campKind || '').trim() && row && row.linked_sheet_id && row.linked_tab_name) {
      tabKind = await require('./workKindContext.service').workKindForTab({ sheetId: row.linked_sheet_id, tabName: row.linked_tab_name });
    }
    kind = resolveWorkKind({ campaignKind: campKind, tabKind });
  } catch (_) { kind = 'review'; }
  if (kind !== 'blog') return null;

  try {
    await db.query('UPDATE recruit_campaigns SET min_blog_grade = $2 WHERE id = $1', [id, v]);
    if (row) row.min_blog_grade = v;
    return null;
  } catch (e) {
    logger.warn(`[campaign] 최소 블로그 등급 저장 실패(${id}): ${e.message}`);
    return '최소 블로그 등급 저장 실패: ' + e.message;
  }
}

module.exports = { annotateBlogGrades, loadMinBlogGrade, recordBlogGrade, saveMinBlogGrade };
