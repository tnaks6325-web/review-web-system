'use strict';

/**
 * blogPostCheck.service.js — 제출된 블로그 포스팅 **자동 점검 · 직원 수정 요청 · 확인 완료 · 입금 보류 재료** (결정 522 · migration 253).
 *
 * 한 문장: 블로거가 포스팅 주소를 내면(또는 직원이 대행으로 내거나 [다시 점검]을 누르면) 서버가 그 공개 게시물 한 건을 읽어 가이드와 맞춰 보고,
 *   결과를 작업표 줄(`blog_post_checks`)에 남긴다. **제출은 절대 막지 않는다** — 점검이 못 읽거나 미달이어도 제출은 성공이고, 결과는 직원 작업보드 그 줄에 항상 보인다.
 *
 * ★ 판정은 `utils/blogPostCheck.judgeCheck` 한 곳 · 가이드 칸은 `utils/blogGuide` 한 곳 · **입금 보류 판정은 이 파일의 `isHold` 한 곳**(payment.service.blogPayoutOf 가 부른다 — 화면에서 다시 계산하지 않는다).
 * ★ 읽는 때는 ① 블로거 제출 직후(커밋 뒤 · 실패해도 제출 성공) ② 직원 대행 제출 직후 ③ 직원이 줄에서 [다시 점검] 누를 때 — **크론·일괄 읽기 없음**(읽기 길 = blogPostTime.service 한 곳 · 시간·크기·횟수 상한 포함).
 * ★ 잠금: 이 파일은 작업표·참여행·공고를 잠그지 않는다(자기 표 `blog_post_checks` 한 줄 upsert 뿐) — 탭 → 공고 → 참여 잠금 순서와 무관.
 */
const { logger } = require('../utils/logger');
const guideLib = require('../utils/blogGuide');
const check = require('../utils/blogPostCheck');

const _pool = () => require('../db/pool');
const _post = () => require('./blogPostTime.service');

const SENDER = '포스팅 점검';
const REASON_MAX = 1000;

/* ── 순수 판정 ────────────────────────────────────────────────────── */

/**
 * ★ 입금 보류 판정 **단일 출처**(결정 522 · 사용자 확정 4-1 + 부모 판단).
 *   점검이 미달(fail) · 확인 필요(unknown — 글을 못 읽음 포함)이거나 직원이 [수정 요청] 한 줄은 직원이 [확인 완료]를 누를 때까지 보류한다.
 *   통과(pass) 줄은 보류 없음 · 점검 줄이 없는 줄(가이드 없는 공고 · 점검 안 함)도 보류 없음 = 종전 그대로.
 * @param {{status:string, review_state?:string}|null|undefined} rec blog_post_checks 한 줄(없으면 보류 없음)
 */
function isHold(rec) {
  if (!rec) return false;
  const rs = rec.review_state || 'none';
  if (rs === 'confirmed') return false;
  if (rs === 'requested') return true;
  return rec.status === 'fail' || rec.status === 'unknown';
}

const rowKey = (sheetId, tabName, rowIndex) => [sheetId, tabName, Number(rowIndex)].join('\u0000');

/** 줄에 보이는 짧은 글 — 통과 / 미달 N / 확인 필요 (+ 수정 요청 · 확인 완료). 판정 값에서 서버가 한 번 만든다(화면은 그린다). */
function labelOf(rec) {
  const rs = rec.review_state || 'none';
  let base;
  if (rec.status === 'pass') base = '통과';
  else if (rec.status === 'fail') base = `미달 ${Number(rec.fail_count) || 0}`;
  else base = '확인 필요';
  if (rs === 'requested') return base + ' · 수정 요청';
  if (rs === 'confirmed') return base + ' · 확인 완료';
  return base;
}

function _itemsView(items) {
  return (Array.isArray(items) ? items : []).map(i => ({
    key: i.key, label: i.label, status: i.status, text: check.itemDetailKo(i), line: check.itemLineKo(i),
  }));
}

/** DB 한 줄 → 직원 화면용 보기(점검 항목은 사람 말로) */
function viewOf(rec) {
  const hold = isHold(rec);
  return {
    status: rec.status, label: labelOf(rec), hold,
    failCount: Number(rec.fail_count) || 0, unknownCount: Number(rec.unknown_count) || 0,
    reviewState: rec.review_state || 'none',
    checkedAt: rec.checked_at ? new Date(rec.checked_at).toISOString() : null,
    source: rec.source || '',
    postUrl: rec.post_url || '',
    readReason: rec.read_reason || '',
    pending: rec.read_reason === 'pending',
    requestReason: rec.request_reason || '',
    reviewBy: rec.review_by || '',
    reviewAt: rec.review_at ? new Date(rec.review_at).toISOString() : null,
    title: rec.facts && rec.facts.title ? String(rec.facts.title).slice(0, 200) : '',
    items: _itemsView(rec.items),
  };
}

/* ── 읽기 재료 ────────────────────────────────────────────────────── */

/**
 * 줄의 공고·가이드·구매처 주소·블로거(안내 받는 사람). 조회 실패는 던진다(호출부가 「확인 필요」로 접는다).
 *   공고 = 줄 주문의 신청 공고 → 없으면 그 탭에 연결된 가장 최근 공고. 구매처 주소 = 공고 랜딩 주소 + 선택지 상품 주소 + 줄의 상품 주소(도메인 비교용 — 개인정보 아님).
 */
async function loadContext(db, { sheetId, tabName, rowIndex }) {
  const { rows } = await db.query(
    `SELECT cp.row_json AS "rowJson", ca.campaign_id AS "campaignId", ca.applicant_name AS "applicantName",
            ca.phone8 AS "phone8", ca.owner_phone8 AS "ownerPhone8", ca.option_key AS "optionKey",
            rc.blog_guide AS "guide", rc.landing_url AS "landingUrl", rc.linked_sheet_id AS "linkedSheetId", rc.linked_tab_name AS "linkedTabName",
            ri.product_url AS "rowProductUrl"
       FROM campaign_participants cp
       LEFT JOIN order_submissions os ON os.id = cp.order_submission_id AND os.deleted_at IS NULL
       LEFT JOIN campaign_applications ca ON ca.id = os.campaign_application_id
       LEFT JOIN recruit_campaigns rc ON rc.id = ca.campaign_id
       LEFT JOIN review_index ri ON ri.sheet_id = cp.sheet_id AND ri.tab_name = cp.tab_name AND ri.row_index = cp.seq
      WHERE cp.sheet_id = $1 AND cp.tab_name = $2 AND cp.seq = $3 AND cp.deleted_at IS NULL AND cp.active = TRUE
      LIMIT 1`, [sheetId, tabName, Number(rowIndex)]);
  const r = rows[0] || null;
  let camp = r && r.campaignId ? { id: r.campaignId, guide: r.guide, landingUrl: r.landingUrl } : null;
  if (!camp) {
    const { rows: c } = await db.query(
      `SELECT id, blog_guide AS "guide", landing_url AS "landingUrl" FROM recruit_campaigns
        WHERE linked_sheet_id = $1 AND linked_tab_name = $2 ORDER BY created_at DESC LIMIT 1`, [sheetId, tabName]);
    if (c[0]) camp = c[0];
  }
  const urls = [];
  if (camp && camp.landingUrl) urls.push(camp.landingUrl);
  if (r && r.rowProductUrl) urls.push(r.rowProductUrl);
  if (camp && camp.id) {
    const { rows: o } = await db.query(
      `SELECT product_url FROM campaign_options WHERE campaign_id = $1 AND COALESCE(product_url, '') <> ''`, [camp.id]);
    for (const x of o) urls.push(x.product_url);
  }
  return {
    campaignId: camp ? String(camp.id) : '',
    guideState: guideLib.readStoredGuide(camp ? camp.guide : null),
    purchaseHosts: check.hostsOfUrls(urls),
    app: r && r.campaignId ? { name: r.applicantName || '', phone8: r.phone8 || '', ownerPhone8: r.ownerPhone8 || '' } : null,
    rowJson: r ? r.rowJson : null,
  };
}

/** 작업표 줄의 포스팅 주소 칸 값(재점검에서 저장된 주소가 없을 때) — 판정은 utils/blogPostUrl · 칸 고르기는 utils/memoColumn(단일 출처) */
function postUrlFromRowJson(rowJson) {
  if (!rowJson || typeof rowJson !== 'object') return '';
  const { isPostUrl, normalizePostUrl } = require('../utils/blogPostUrl');
  const { pickMemoColumnName } = require('../utils/memoColumn');
  const header = pickMemoColumnName(Object.keys(rowJson), { blog: true });
  const v = header ? normalizePostUrl(rowJson[header]) : '';
  return isPostUrl(v) ? v : '';
}

async function _log(db, { sheetId, tabName, rowIndex, kind, status = '', detail = null, actor = '' }) {
  try {
    await db.query(
      `INSERT INTO blog_post_check_log (sheet_id, tab_name, row_index, kind, status, detail, actor) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`,
      [sheetId, tabName, Number(rowIndex), kind, status, detail ? JSON.stringify(detail) : null, String(actor || '').slice(0, 60)]);
  } catch (e) { logger.warn(`[blogPostCheck] 기록 실패(무해): ${e.message}`); }
}

/* ── 점검 실행 ────────────────────────────────────────────────────── */

/**
 * 한 줄 점검 실행. **절대 던지지 않는다**(제출 성공을 되돌리지 않는다) — 실패하면 `{ok:false, reason}`.
 * @param {{sheetId:string, tabName:string, rowIndex:number, postUrl?:string, source:'blogger'|'staff_submit'|'staff_recheck', by?:string, db?:object, readFacts?:Function, fetchImpl?:Function, now?:Date}} arg
 */
async function runCheck(arg) {
  const { sheetId, tabName, rowIndex, source = 'blogger', by = '', now = new Date() } = arg || {};
  const db = (arg && arg.db) || _pool();
  const readFacts = (arg && arg.readFacts) || _post().readPostFacts;
  try {
    if (!sheetId || !tabName || !rowIndex) return { ok: false, reason: 'bad_args' };
    const ctx = await loadContext(db, { sheetId, tabName, rowIndex });
    const { rows: prevRows } = await db.query(
      `SELECT id, review_state, post_url FROM blog_post_checks WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3`, [sheetId, tabName, Number(rowIndex)]);
    const prev = prevRows[0] || null;

    // 점검 기준이 없는 공고 = 점검 안 함. 이미 점검 줄이 있던 줄(가이드를 나중에 지움)은 통과로 접어 보류를 푼다(기록은 남긴다).
    const gs = ctx.guideState;
    const guide = gs.state === 'ok' && guideLib.hasCriteria(gs.guide) ? gs.guide : null;
    if (gs.state !== 'invalid' && !guide) {
      if (!prev) return { ok: true, skipped: 'no_guide' };
      await db.query(
        `UPDATE blog_post_checks SET status='pass', fail_count=0, unknown_count=0, items='[]'::jsonb, read_reason='no_guide', guide_snapshot=NULL, source=$4, checked_at=NOW(), updated_at=NOW()
          WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3`, [sheetId, tabName, Number(rowIndex), source]);
      await _log(db, { sheetId, tabName, rowIndex, kind: 'check', status: 'pass', detail: { reason: 'no_guide' }, actor: by });
      return { ok: true, skipped: 'no_guide_cleared' };
    }

    let postUrl = String(arg.postUrl || '').trim() || (prev && prev.post_url) || postUrlFromRowJson(ctx.rowJson);
    const resubmit = source !== 'staff_recheck';   // 제출(블로거·대행)이면 새 제출 — 직원 확인 상태를 처음으로 되돌린다

    // 읽기 전에 줄부터 만든다(「점검 대기」 = 확인 필요로 보류) — 읽는 동안·서버가 중간에 죽어도 입금이 새지 않는다. 직원 재점검은 기존 결과를 지키고 줄만 보장한다.
    if (resubmit) {
      await db.query(
        `INSERT INTO blog_post_checks (sheet_id, tab_name, row_index, campaign_id, post_url, status, read_reason, guide_snapshot, source, review_state)
         VALUES ($1,$2,$3,$4,$5,'unknown','pending',$6::jsonb,$7,'none')
         ON CONFLICT (sheet_id, tab_name, row_index) DO UPDATE
           SET campaign_id=EXCLUDED.campaign_id, post_url=EXCLUDED.post_url, status='unknown', read_reason='pending', guide_snapshot=EXCLUDED.guide_snapshot,
               source=EXCLUDED.source, review_state='none', request_reason='', updated_at=NOW()`,
        [sheetId, tabName, Number(rowIndex), ctx.campaignId, postUrl || '', guide ? JSON.stringify(guide) : null, source]);
      if (prev && prev.review_state === 'requested') await _log(db, { sheetId, tabName, rowIndex, kind: 'resubmit', actor: by, detail: { postUrl } });
    } else if (!prev) {
      await db.query(
        `INSERT INTO blog_post_checks (sheet_id, tab_name, row_index, campaign_id, post_url, status, read_reason, guide_snapshot, source)
         VALUES ($1,$2,$3,$4,$5,'unknown','pending',$6::jsonb,$7) ON CONFLICT (sheet_id, tab_name, row_index) DO NOTHING`,
        [sheetId, tabName, Number(rowIndex), ctx.campaignId, postUrl || '', guide ? JSON.stringify(guide) : null, source]);
    }

    // 읽기 → 판정
    let result, facts = null, readUrl = '', readReason = '';
    if (gs.state === 'invalid') {
      result = { status: 'unknown', failCount: 0, unknownCount: 1, items: [{ key: 'guide', label: '가이드 칸', status: 'unknown', expected: null, actual: null, note: 'guide_invalid' }] };
      readReason = 'guide_invalid';
    } else if (!postUrl) {
      result = check.judgeCheck({ guide, facts: null, readReason: 'no_post_url' });
      readReason = 'no_post_url';
    } else {
      const rd = await readFacts(postUrl, { by: by || ('blogger:' + sheetId + ':' + rowIndex), now, ...(arg.fetchImpl ? { fetchImpl: arg.fetchImpl } : {}) });
      if (rd && rd.ok) {
        facts = rd.facts; readUrl = rd.readUrl || '';
        result = check.judgeCheck({ guide, facts, purchaseHosts: ctx.purchaseHosts });
      } else {
        readReason = (rd && rd.reason) || 'read_failed'; readUrl = (rd && rd.readUrl) || '';
        result = check.judgeCheck({ guide, facts: null, readReason });
      }
    }
    await db.query(
      `UPDATE blog_post_checks
          SET post_url=$4, read_url=$5, status=$6, fail_count=$7, unknown_count=$8, items=$9::jsonb, facts=$10::jsonb, read_reason=$11,
              guide_snapshot=$12::jsonb, source=$13, campaign_id=$14, checked_at=NOW(), updated_at=NOW()
        WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3`,
      [sheetId, tabName, Number(rowIndex), postUrl || '', readUrl, result.status, result.failCount, result.unknownCount,
        JSON.stringify(result.items), facts ? JSON.stringify(check.storableFacts(facts)) : null, readReason,
        guide ? JSON.stringify(guide) : null, source, ctx.campaignId]);
    await _log(db, { sheetId, tabName, rowIndex, kind: 'check', status: result.status, actor: by, detail: { source, readReason, fail: result.failCount, unknown: result.unknownCount, readUrl } });
    return { ok: true, status: result.status, failCount: result.failCount, unknownCount: result.unknownCount };
  } catch (e) {
    logger.warn(`[blogPostCheck] 점검 실패(제출은 그대로 · 줄은 확인 필요로 남음): ${e.code || ''} ${e.message}`);
    return { ok: false, reason: 'check_failed' };
  }
}

/** 제출 직후 배경 실행(커밋 뒤 · 응답은 이미 나갔다). 던지지 않는다. */
function kick(arg) {
  const t = setImmediate(() => { runCheck(arg).catch(() => {}); });
  if (t && typeof t.unref === 'function') t.unref();
}

/* ── 직원 동작 ────────────────────────────────────────────────────── */

async function _get(db, { sheetId, tabName, rowIndex }) {
  const { rows } = await db.query(`SELECT * FROM blog_post_checks WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3`, [sheetId, tabName, Number(rowIndex)]);
  return rows[0] || null;
}

/** 수정 요청 사유 자동 채움 = 미달·확인 필요 항목 문장들(직원 메모는 호출부가 덧붙인다) */
function autoReasonLines(rec) {
  return (Array.isArray(rec && rec.items) ? rec.items : []).map(check.itemLineKo).filter(Boolean);
}

/** 직원 [수정 요청] — 점검 줄이 있어야 한다. 사유 = 직원이 확정한 글(화면이 자동 채운 값 + 직원 메모) 그대로. 1:1 안내는 COMMIT 뒤 fail-soft. */
async function requestFix({ sheetId, tabName, rowIndex, reason, by, db = _pool(), notify = true }) {
  const rec = await _get(db, { sheetId, tabName, rowIndex });
  if (!rec) return { ok: false, status: 404, error: '이 줄은 아직 점검 결과가 없어요. 먼저 [다시 점검]을 눌러 주세요.' };
  const text = String(reason == null ? '' : reason).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/<[^>]*>/g, '').trim();
  if (!text) return { ok: false, status: 400, error: '수정 요청 사유를 적어 주세요.' };
  if (Array.from(text).length > REASON_MAX) return { ok: false, status: 400, error: `사유는 ${REASON_MAX}자까지 입력할 수 있어요.` };
  await db.query(
    `UPDATE blog_post_checks SET review_state='requested', request_reason=$4, review_by=$5, review_at=NOW(), updated_at=NOW()
      WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3`, [sheetId, tabName, Number(rowIndex), text, String(by || '').slice(0, 60)]);
  await _log(db, { sheetId, tabName, rowIndex, kind: 'request_fix', status: rec.status, actor: by, detail: { reason: text } });
  let notified = false, notifyReason = '';
  if (notify) {
    try {
      const ctx = await loadContext(db, { sheetId, tabName, rowIndex });
      const phone8 = String((ctx.app && (ctx.app.ownerPhone8 || ctx.app.phone8)) || '').replace(/\D/g, '').slice(-8);
      if (!ctx.app || phone8.length !== 8) notifyReason = 'no_recipient';
      else {
        const lines = text.split('\n').map(s => s.trim()).filter(Boolean);
        const msg = ['[포스팅 수정 요청]', '제출해 주신 블로그 포스팅에서 고쳐야 할 부분이 있어요.', ...lines.map(l => '· ' + l.replace(/^[·\-•]\s*/, '')),
          '글을 고친 뒤 리뷰 제출 화면에서 포스팅 주소(필요하면 캡처)를 다시 제출해 주세요. 빠른 포스팅 추가금 날짜는 처음 제출한 시각 그대로예요.'].join('\n');
        const r = await require('./csBridge.service').postAdminNotice({ sheetId, tabName, reviewerName: ctx.app.name, phone8, message: msg, by: SENDER });
        notified = !!r; if (!r) notifyReason = 'cs_post_failed';
      }
    } catch (e) { notifyReason = 'cs_exception'; logger.warn(`[blogPostCheck] 수정 요청 1:1 안내 실패(무해): ${e.message}`); }
  }
  return { ok: true, notified, notifyReason };
}

/** 직원 [확인 완료] — 점검이 틀려도 사람이 넘길 수 있다(누른 사람·시각 기록). 수정 요청 중인 줄도 풀 수 있다. */
async function confirm({ sheetId, tabName, rowIndex, by, db = _pool() }) {
  const rec = await _get(db, { sheetId, tabName, rowIndex });
  if (!rec) return { ok: false, status: 404, error: '이 줄은 점검 결과가 없어 확인할 것이 없어요.' };
  if (rec.review_state === 'confirmed') return { ok: true, already: true };
  await db.query(
    `UPDATE blog_post_checks SET review_state='confirmed', review_by=$4, review_at=NOW(), updated_at=NOW()
      WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3`, [sheetId, tabName, Number(rowIndex), String(by || '').slice(0, 60)]);
  await _log(db, { sheetId, tabName, rowIndex, kind: 'confirm', status: rec.status, actor: by });
  return { ok: true };
}

/** 직원 [다시 점검] */
async function recheck({ sheetId, tabName, rowIndex, by, ...rest }) {
  const out = await runCheck({ sheetId, tabName, rowIndex, source: 'staff_recheck', by, ...rest });
  if (!out.ok) return { ok: false, status: 500, error: '점검을 하지 못했어요. 잠시 뒤 다시 눌러 주세요.' };
  if (out.skipped === 'no_guide') return { ok: false, status: 409, error: '이 공고에는 점검할 블로그 가이드가 없어요.' };
  return { ok: true, ...out };
}

/* ── 읽기 보기 ────────────────────────────────────────────────────── */

/**
 * 직원 작업보드 — 이 작업의 줄별 점검 보기 + 칸을 그릴지(가이드가 있거나 점검 줄이 있을 때만). 조회 실패 = null(칸 안 그림 · 표는 뜬다).
 * @returns {Promise<null|{column:boolean, tabGuide:boolean, bySeq:Map<number,object>}>}
 */
async function viewsForTab(db, sheetId, tabName) {
  try {
    const { rows } = await db.query(`SELECT * FROM blog_post_checks WHERE sheet_id=$1 AND tab_name=$2`, [sheetId, tabName]);
    const { rows: g } = await db.query(
      `SELECT blog_guide FROM recruit_campaigns WHERE linked_sheet_id=$1 AND linked_tab_name=$2 AND blog_guide IS NOT NULL`, [sheetId, tabName]);
    const tabGuide = g.some(x => { const s = guideLib.readStoredGuide(x.blog_guide); return s.state === 'ok' && guideLib.hasCriteria(s.guide); });
    const bySeq = new Map();
    for (const r of rows) bySeq.set(Number(r.row_index), viewOf(r));
    return { column: tabGuide || rows.length > 0, tabGuide, bySeq };
  } catch (e) {
    logger.warn(`[blogPostCheck] 작업보드 점검 보기 조회 실패(칸만 빠짐): ${e.code || ''} ${e.message}`);
    return null;
  }
}

/** 상세 창용 한 줄(수정 요청 사유 자동 채움 포함) */
async function detailFor({ sheetId, tabName, rowIndex, db = _pool() }) {
  const rec = await _get(db, { sheetId, tabName, rowIndex });
  if (!rec) return { ok: true, view: null };
  const v = viewOf(rec);
  v.autoReason = autoReasonLines(rec).join('\n');
  const { rows: log } = await db.query(
    `SELECT kind, status, actor, created_at FROM blog_post_check_log WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3 ORDER BY id DESC LIMIT 10`, [sheetId, tabName, Number(rowIndex)]);
  v.history = log.map(l => ({ kind: l.kind, status: l.status, actor: l.actor, at: new Date(l.created_at).toISOString() }));
  return { ok: true, view: v };
}

/**
 * ★ 입금 보류 재료 — 줄 목록 중 **보류인 줄**의 키 집합. 조회 실패 = null(호출부가 블로그 줄을 보류 — fail-closed).
 *   판정은 isHold 한 곳.
 */
async function holdKeysForRows(db, rows) {
  const out = new Set();
  if (!rows || !rows.length) return out;
  try {
    const { rows: found } = await db.query(
      `/* blog_check_holds */
       SELECT c.sheet_id, c.tab_name, c.row_index, c.status, c.review_state
         FROM unnest($1::text[], $2::text[], $3::int[]) AS t(sheet_id, tab_name, row_index)
         JOIN blog_post_checks c ON c.sheet_id = t.sheet_id AND c.tab_name = t.tab_name AND c.row_index = t.row_index`,
      [rows.map(r => r.sheetId), rows.map(r => r.tabName), rows.map(r => Number(r.rowIndex))]);
    for (const f of found) if (isHold(f)) out.add(rowKey(f.sheet_id, f.tab_name, f.row_index));
    return out;
  } catch (e) {
    logger.warn(`[blogPostCheck] 입금 보류 재료 조회 실패(블로그 줄 보류): ${e.code || ''} ${e.message}`);
    return null;
  }
}

/**
 * 블로거 화면 — 수정 요청이 걸린 줄(리뷰 제출 창이 「수정 요청」과 사유를 그린다). 조회 실패·없음 = 빈 맵(= 종전 화면).
 * @returns {Promise<Map<string,{reason:string, at:string|null}>>} 키 = rowKey
 */
async function fixRequestsForRows(db, rows) {
  const out = new Map();
  if (!rows || !rows.length) return out;
  try {
    const { rows: found } = await db.query(
      `/* blog_fix_requests */
       SELECT c.sheet_id, c.tab_name, c.row_index, c.request_reason, c.review_at
         FROM unnest($1::text[], $2::text[], $3::int[]) AS t(sheet_id, tab_name, row_index)
         JOIN blog_post_checks c ON c.sheet_id = t.sheet_id AND c.tab_name = t.tab_name AND c.row_index = t.row_index
        WHERE c.review_state = 'requested'`,
      [rows.map(r => r.sheetId), rows.map(r => r.tabName), rows.map(r => Number(r.rowIndex))]);
    for (const f of found) out.set(rowKey(f.sheet_id, f.tab_name, f.row_index), { reason: f.request_reason || '', at: f.review_at ? new Date(f.review_at).toISOString() : null });
  } catch (e) {
    logger.warn(`[blogPostCheck] 수정 요청 표시 재료 조회 실패(화면은 종전대로): ${e.code || ''} ${e.message}`);
    return new Map();
  }
  return out;
}

/**
 * ★ 결정 522 — 블로거 「리뷰 제출 대기」 판정에 쓰는 SQL 조각: **직원이 [수정 요청]한 줄은 제출 완료로 세지 않는다**(블로거가 같은 제출 창에서 주소/캡처를 다시 낼 수 있게).
 *   DB 의 제출 표시(review_index · 참여행)는 그대로다 — 입금·집계는 종전대로 「제출됨」이고, 블로거 화면에서만 다시 열린다. 직원 [확인 완료]·재제출이 되면 다시 닫힌다.
 *   점검 표(blog_post_checks)에 줄이 없는 줄(= 거의 전부)은 이 조각이 아무것도 바꾸지 않는다.
 */
function submittedExceptFixSql(expr, alias = 'ri') {
  return `(${expr} AND NOT EXISTS (SELECT 1 FROM blog_post_checks bpc WHERE bpc.sheet_id = ${alias}.sheet_id AND bpc.tab_name = ${alias}.tab_name AND bpc.row_index = ${alias}.row_index AND bpc.review_state = 'requested'))`;
}

module.exports = {
  isHold, labelOf, viewOf, rowKey, loadContext, postUrlFromRowJson, runCheck, kick, requestFix, confirm, recheck,
  viewsForTab, detailFor, holdKeysForRows, fixRequestsForRows, submittedExceptFixSql, autoReasonLines, SENDER,
};
