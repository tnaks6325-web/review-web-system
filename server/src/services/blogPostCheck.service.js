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
 *   공고·가이드 해석 = blogGuide.resolveGuideRows **한 곳**(보이는 가이드·입금 보류와 같은 해석). 구매처 주소 = 공고 랜딩 주소 + 선택지 상품 주소 + 줄의 상품 주소(도메인 비교용 — 개인정보 아님).
 */
async function loadContext(db, { sheetId, tabName, rowIndex }) {
  const key = rowKey(sheetId, tabName, rowIndex);
  const resolved = (await require('./blogGuide.service').resolveGuideRows(db, [{ sheetId, tabName, rowIndex }])).get(key) || { campaignId: '', guide: null, landingUrl: '' };
  const { rows } = await db.query(
    `SELECT cp.row_json AS "rowJson", ca.applicant_name AS "applicantName", ca.phone8 AS "phone8", ca.owner_phone8 AS "ownerPhone8", ca.campaign_id AS "appCampaignId", ri.product_url AS "rowProductUrl"
       FROM campaign_participants cp
       LEFT JOIN order_submissions os ON os.id = cp.order_submission_id AND os.deleted_at IS NULL
       LEFT JOIN campaign_applications ca ON ca.id = os.campaign_application_id
       LEFT JOIN review_index ri ON ri.sheet_id = cp.sheet_id AND ri.tab_name = cp.tab_name AND ri.row_index = cp.seq
      WHERE cp.sheet_id = $1 AND cp.tab_name = $2 AND cp.seq = $3 AND cp.deleted_at IS NULL AND cp.active = TRUE
      LIMIT 1`, [sheetId, tabName, Number(rowIndex)]);
  const r = rows[0] || null;
  const urls = [];
  if (resolved.landingUrl) urls.push(resolved.landingUrl);
  if (r && r.rowProductUrl) urls.push(r.rowProductUrl);
  if (resolved.campaignId) {
    const { rows: o } = await db.query(
      `SELECT product_url FROM campaign_options WHERE campaign_id = $1 AND COALESCE(product_url, '') <> ''`, [resolved.campaignId]);
    for (const x of o) urls.push(x.product_url);
  }
  return {
    campaignId: resolved.campaignId,
    guideState: guideLib.readStoredGuide(resolved.guide),
    purchaseHosts: check.hostsOfUrls(urls),
    app: r && r.appCampaignId ? { name: r.applicantName || '', phone8: r.phone8 || '', ownerPhone8: r.ownerPhone8 || '' } : null,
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

const _SEL_GEN = 'updated_at::text AS gen';   // 점검 세대표 = 줄이 마지막으로 「제출/점검 시작」으로 바뀐 시각(마이크로초 문자) — 겹친 점검이 서로의 결과를 덮지 못하게 한다

/**
 * 한 줄 점검 실행. **절대 던지지 않는다**(제출 성공을 되돌리지 않는다) — 실패하면 `{ok:false, reason}`.
 *   · 세대표(gen): 제출(블로거·대행)은 「점검 대기」 줄을 만들며 세대를 새로 매기고, 최종 결과는 **자기 세대가 아직 현재일 때만** 쓴다(옛 점검이 새 제출의 결과·주소를 덮지 못한다 → {stale:true}). 직원 확인 완료·수정 요청은 세대를 바꾸지 않는다.
 *   · 실패(맥락 조회 등)해도 블로거 제출·대행 제출 줄은 「점검 대기(확인 필요)」 줄을 best-effort 로 남긴다 — 가이드 없는 공고였는지 모르므로 보류가 안전하고, 직원이 [확인 완료]/[다시 점검]으로 푼다.
 * @param {{sheetId:string, tabName:string, rowIndex:number, postUrl?:string, source:'blogger'|'staff_submit'|'staff_recheck', by?:string, db?:object, readFacts?:Function, fetchImpl?:Function, now?:Date}} arg
 */
async function runCheck(arg) {
  const { sheetId, tabName, rowIndex, source = 'blogger', by = '', now = new Date() } = arg || {};
  const db = (arg && arg.db) || _pool();
  const readFacts = (arg && arg.readFacts) || _post().readPostFacts;
  const resubmit = source !== 'staff_recheck';   // 제출(블로거·대행)이면 새 제출 — 직원 확인 상태를 처음으로 되돌린다
  let postUrl = String((arg && arg.postUrl) || '').trim();
  try {
    if (!sheetId || !tabName || !rowIndex) return { ok: false, reason: 'bad_args' };
    const ctx = await loadContext(db, { sheetId, tabName, rowIndex });
    const { rows: prevRows } = await db.query(
      `SELECT id, review_state, post_url, ${_SEL_GEN} FROM blog_post_checks WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3`, [sheetId, tabName, Number(rowIndex)]);
    const prev = prevRows[0] || null;

    // 점검 기준이 없는 공고 = 점검 안 함. 이미 점검 줄이 있던 줄(가이드를 나중에 지움)은 통과로 접어 보류를 푼다(기록은 남긴다) — 새 제출이면 수정 요청·확인 상태도 처음으로.
    const gs = ctx.guideState;
    const guide = gs.state === 'ok' && guideLib.hasCriteria(gs.guide) ? gs.guide : null;
    if (gs.state !== 'invalid' && !guide) {
      if (!prev) return { ok: true, skipped: 'no_guide' };
      await db.query(
        `UPDATE blog_post_checks SET status='pass', fail_count=0, unknown_count=0, items='[]'::jsonb, read_reason='no_guide', guide_snapshot=NULL, source=$4, checked_at=NOW(), updated_at=NOW(),
                review_state=CASE WHEN $5::boolean THEN 'none' ELSE review_state END, request_reason=CASE WHEN $5::boolean THEN '' ELSE request_reason END
          WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3`, [sheetId, tabName, Number(rowIndex), source, resubmit]);
      await _log(db, { sheetId, tabName, rowIndex, kind: 'check', status: 'pass', detail: { reason: 'no_guide', resubmit }, actor: by });
      return { ok: true, skipped: 'no_guide_cleared' };
    }

    postUrl = postUrl || (prev && prev.post_url) || postUrlFromRowJson(ctx.rowJson);

    // 읽기 전에 줄부터 만든다(「점검 대기」 = 확인 필요로 보류) — 읽는 동안·서버가 중간에 죽어도 입금이 새지 않는다. 직원 재점검은 기존 결과를 지키고 줄만 보장한다.
    let gen;
    if (resubmit) {
      const { rows: up } = await db.query(
        `INSERT INTO blog_post_checks (sheet_id, tab_name, row_index, campaign_id, post_url, status, read_reason, guide_snapshot, source, review_state)
         VALUES ($1,$2,$3,$4,$5,'unknown','pending',$6::jsonb,$7,'none')
         ON CONFLICT (sheet_id, tab_name, row_index) DO UPDATE
           SET campaign_id=EXCLUDED.campaign_id, post_url=EXCLUDED.post_url, status='unknown', read_reason='pending', guide_snapshot=EXCLUDED.guide_snapshot,
               source=EXCLUDED.source, review_state='none', request_reason='', updated_at=clock_timestamp()
         RETURNING ${_SEL_GEN}`,
        [sheetId, tabName, Number(rowIndex), ctx.campaignId, postUrl || '', guide ? JSON.stringify(guide) : null, source]);
      gen = up[0].gen;
      if (prev && prev.review_state === 'requested') await _log(db, { sheetId, tabName, rowIndex, kind: 'resubmit', actor: by, detail: { postUrl } });
    } else if (!prev) {
      const { rows: up } = await db.query(
        `INSERT INTO blog_post_checks (sheet_id, tab_name, row_index, campaign_id, post_url, status, read_reason, guide_snapshot, source)
         VALUES ($1,$2,$3,$4,$5,'unknown','pending',$6::jsonb,$7) ON CONFLICT (sheet_id, tab_name, row_index) DO UPDATE SET updated_at=blog_post_checks.updated_at
         RETURNING ${_SEL_GEN}`,
        [sheetId, tabName, Number(rowIndex), ctx.campaignId, postUrl || '', guide ? JSON.stringify(guide) : null, source]);
      gen = up[0].gen;
    } else {
      gen = prev.gen;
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
    const { rowCount } = await db.query(
      `UPDATE blog_post_checks
          SET post_url=$4, read_url=$5, status=$6, fail_count=$7, unknown_count=$8, items=$9::jsonb, facts=$10::jsonb, read_reason=$11,
              guide_snapshot=$12::jsonb, source=$13, campaign_id=$14, checked_at=NOW(), updated_at=clock_timestamp()
        WHERE sheet_id=$1 AND tab_name=$2 AND row_index=$3 AND updated_at::text = $15`,
      [sheetId, tabName, Number(rowIndex), postUrl || '', readUrl, result.status, result.failCount, result.unknownCount,
        JSON.stringify(result.items), facts ? JSON.stringify(check.storableFacts(facts)) : null, readReason,
        guide ? JSON.stringify(guide) : null, source, ctx.campaignId, gen]);
    if (!rowCount) {   // 그 사이 더 새 제출/점검이 줄을 차지했다 — 이 결과는 낡았으니 버린다(새 제출의 점검이 줄의 결과를 정한다)
      await _log(db, { sheetId, tabName, rowIndex, kind: 'stale_dropped', status: result.status, actor: by, detail: { source, postUrl } });
      return { ok: true, stale: true };
    }
    await _log(db, { sheetId, tabName, rowIndex, kind: 'check', status: result.status, actor: by, detail: { source, readReason, fail: result.failCount, unknown: result.unknownCount, readUrl } });
    return { ok: true, status: result.status, failCount: result.failCount, unknownCount: result.unknownCount };
  } catch (e) {
    logger.warn(`[blogPostCheck] 점검 실패(제출은 그대로 · 줄은 확인 필요로 남김): ${e.code || ''} ${e.message}`);
    if (resubmit) {   // 제출이 일어났다는 사실만큼은 남긴다 — 가이드 없는 공고인지 확인하지 못한 채 입금이 새지 않게(이미 줄이 있으면 건드리지 않는다)
      try {
        await db.query(
          `INSERT INTO blog_post_checks (sheet_id, tab_name, row_index, campaign_id, post_url, status, read_reason, source)
           VALUES ($1,$2,$3,'',$4,'unknown','pending',$5) ON CONFLICT (sheet_id, tab_name, row_index) DO NOTHING`,
          [sheetId, tabName, Number(rowIndex), postUrl || '', source]);
      } catch (e2) { logger.warn(`[blogPostCheck] 점검 대기 줄 남기기도 실패(무해): ${e2.message}`); }
    }
    return { ok: false, reason: 'check_failed' };
  }
}

const _RETRY_MS = [5000, 30000];
/** 제출 직후 배경 실행(커밋 뒤 · 응답은 이미 나갔다). 던지지 않는다. 일시 실패(check_failed)는 몇 번 더 시도한다(프로세스가 죽으면 유실 — 그 줄은 「점검 전」 보류가 막는다). */
function kick(arg, attempt = 0) {
  const t = setImmediate(() => {
    runCheck(arg).then(out => {
      if (out && out.ok === false && out.reason === 'check_failed' && attempt < _RETRY_MS.length) {
        const r = setTimeout(() => kick(arg, attempt + 1), _RETRY_MS[attempt]); if (r && typeof r.unref === 'function') r.unref();
      }
    }).catch(() => {});
  });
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
    `UPDATE blog_post_checks SET review_state='requested', request_reason=$4, review_by=$5, review_at=NOW()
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

/** 직원 [확인 완료] — 점검이 틀려도 사람이 넘길 수 있다(누른 사람·시각 기록). 수정 요청 중인 줄도 풀 수 있다. 점검 기록이 없는 가이드 공고 줄(점검 전 · 유실)은 기록을 만들며 푼다(막다른 길 금지). 세대표(updated_at)는 건드리지 않는다. */
async function confirm({ sheetId, tabName, rowIndex, by, db = _pool() }) {
  let rec = await _get(db, { sheetId, tabName, rowIndex });
  if (!rec) {
    const ctx = await loadContext(db, { sheetId, tabName, rowIndex });
    if (!(ctx.guideState.state === 'ok' && guideLib.hasCriteria(ctx.guideState.guide)) && ctx.guideState.state !== 'invalid') return { ok: false, status: 404, error: '이 줄은 점검할 가이드가 없어 확인할 것이 없어요.' };
    await db.query(
      `INSERT INTO blog_post_checks (sheet_id, tab_name, row_index, campaign_id, status, read_reason, source, review_state, review_by, review_at)
       VALUES ($1,$2,$3,$4,'unknown','no_check','staff_confirm','confirmed',$5,NOW()) ON CONFLICT (sheet_id, tab_name, row_index) DO NOTHING`,
      [sheetId, tabName, Number(rowIndex), ctx.campaignId, String(by || '').slice(0, 60)]);
    await _log(db, { sheetId, tabName, rowIndex, kind: 'confirm', status: 'unknown', actor: by, detail: { noRecord: true } });
    return { ok: true, created: true };
  }
  if (rec.review_state === 'confirmed') return { ok: true, already: true };
  await db.query(
    `UPDATE blog_post_checks SET review_state='confirmed', review_by=$4, review_at=NOW()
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
 *   noRecordHoldSeqs = 제출했는데 점검 기록이 없는 가이드 공고 줄(점검 전 · 유실) — 입금 보류와 같은 판정(holdKeysForRows)에서 온 줄 번호.
 * @returns {Promise<null|{column:boolean, tabGuide:boolean, bySeq:Map<number,object>, noRecordHoldSeqs:Set<number>}>}
 */
async function viewsForTab(db, sheetId, tabName) {
  try {
    const { rows } = await db.query(`SELECT * FROM blog_post_checks WHERE sheet_id=$1 AND tab_name=$2`, [sheetId, tabName]);
    const { rows: g } = await db.query(
      `SELECT blog_guide FROM recruit_campaigns WHERE linked_sheet_id=$1 AND linked_tab_name=$2 AND blog_guide IS NOT NULL`, [sheetId, tabName]);
    const tabGuide = g.some(x => { const s = guideLib.readStoredGuide(x.blog_guide); return s.state === 'ok' && guideLib.hasCriteria(s.guide); });
    const bySeq = new Map();
    for (const r of rows) bySeq.set(Number(r.row_index), viewOf(r));
    const noRecordHoldSeqs = new Set();
    if (tabGuide || rows.length) {
      const { rows: sub } = await db.query(
        `SELECT seq FROM campaign_participants WHERE sheet_id=$1 AND tab_name=$2 AND active = TRUE AND deleted_at IS NULL AND is_submitted = TRUE`, [sheetId, tabName]);
      const keys = sub.map(x => ({ sheetId, tabName, rowIndex: Number(x.seq) })).filter(k => !bySeq.has(k.rowIndex));
      const held = await holdKeysForRows(db, keys);
      if (held === null) throw new Error('hold_keys_failed');
      for (const k of keys) if (held.has(rowKey(k.sheetId, k.tabName, k.rowIndex))) noRecordHoldSeqs.add(k.rowIndex);
    }
    return { column: tabGuide || rows.length > 0, tabGuide, bySeq, noRecordHoldSeqs };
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
 * ★ 입금 보류 재료 — 줄 목록 중 **보류인 줄**의 키 집합. 조회 실패 = null(호출부가 블로그 줄을 보류 — fail-closed). 판정은 isHold 한 곳.
 *   ① 점검 기록이 있는 줄 → isHold(기록)
 *   ② 점검 기록이 없는데 **제출을 마친 줄**이고 그 줄 공고에 점검 기준이 있는 가이드가 있으면 → 보류(점검 기록 유실·점검 전 — 가이드 없는 공고의 줄과 구별하는 유일한 근거는 공고 가이드다).
 *      공고 해석은 blogGuide.resolveGuideRows 한 곳(보이는 가이드·점검과 같은 해석 — 옛 공고 줄이 새 공고의 가이드 때문에 막히지 않는다).
 */
async function holdKeysForRows(db, rows) {
  const out = new Set();
  if (!rows || !rows.length) return out;
  try {
    const { rows: found } = await db.query(
      `/* blog_check_holds */
       SELECT t.sheet_id, t.tab_name, t.row_index, c.status, c.review_state, (c.id IS NOT NULL) AS has_check,
              COALESCE((SELECT TRUE FROM campaign_participants cp WHERE cp.sheet_id = t.sheet_id AND cp.tab_name = t.tab_name AND cp.seq = t.row_index
                           AND cp.active = TRUE AND cp.deleted_at IS NULL AND cp.is_submitted = TRUE LIMIT 1), FALSE) AS submitted
         FROM unnest($1::text[], $2::text[], $3::int[]) AS t(sheet_id, tab_name, row_index)
         LEFT JOIN blog_post_checks c ON c.sheet_id = t.sheet_id AND c.tab_name = t.tab_name AND c.row_index = t.row_index`,
      [rows.map(r => r.sheetId), rows.map(r => r.tabName), rows.map(r => Number(r.rowIndex))]);
    const noRec = [];
    for (const f of found) {
      if (f.has_check) { if (isHold(f)) out.add(rowKey(f.sheet_id, f.tab_name, f.row_index)); }
      else if (f.submitted) noRec.push({ sheetId: f.sheet_id, tabName: f.tab_name, rowIndex: Number(f.row_index) });
    }
    if (noRec.length) {
      const resolved = await require('./blogGuide.service').resolveGuideRows(db, noRec);
      for (const k of noRec) {
        const g = resolved.get(rowKey(k.sheetId, k.tabName, k.rowIndex));
        const st = guideLib.readStoredGuide(g ? g.guide : null);
        if ((st.state === 'ok' && guideLib.hasCriteria(st.guide)) || st.state === 'invalid') out.add(rowKey(k.sheetId, k.tabName, k.rowIndex));
      }
    }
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

/** ★ SQL 조각 **한 곳**: 그 줄에 직원 [수정 요청]이 걸려 있다(블로거 제출 대기·인증 내역 선택이 같은 근거를 쓴다). alias 는 sheet_id·tab_name·row_index 를 가진 표 이름. */
function fixRequestedSql(alias = 'ri') {
  return `EXISTS (SELECT 1 FROM blog_post_checks bpc WHERE bpc.sheet_id = ${alias}.sheet_id AND bpc.tab_name = ${alias}.tab_name AND bpc.row_index = ${alias}.row_index AND bpc.review_state = 'requested')`;
}
/**
 * ★ 결정 522 — 블로거 「리뷰 제출 대기」 판정에 쓰는 SQL 조각: **직원이 [수정 요청]한 줄은 제출 완료로 세지 않는다**(블로거가 같은 제출 창에서 주소/캡처를 다시 낼 수 있게).
 *   DB 의 제출 표시(review_index · 참여행)는 그대로다 — 입금·집계는 종전대로 「제출됨」이고, 블로거 화면에서만 다시 열린다. 직원 [확인 완료]·재제출이 되면 다시 닫힌다.
 *   점검 표(blog_post_checks)에 줄이 없는 줄(= 거의 전부)은 이 조각이 아무것도 바꾸지 않는다.
 */
function submittedExceptFixSql(expr, alias = 'ri') {
  return `(${expr} AND NOT ${fixRequestedSql(alias)})`;
}

module.exports = {
  isHold, labelOf, viewOf, rowKey, loadContext, postUrlFromRowJson, runCheck, kick, requestFix, confirm, recheck,
  viewsForTab, detailFor, holdKeysForRows, fixRequestsForRows, fixRequestedSql, submittedExceptFixSql, autoReasonLines, SENDER,
};
