/**
 * 외부모집 구매양식 관리자 수동제출 서비스.
 *
 * 배경: 리뷰어 페이지로 참여하지 못하는 외부 리뷰어를 카톡으로 모집해 관리자가 구글시트에
 *   직접 수기 입력해 왔다. 그 수기 입력이 "유령 written"(DB=성공, 시트=없음) 사고의 유발 조건이었고,
 *   캠페인 모집 정원에도 안 잡히며, 외부 리뷰어는 시스템에 없어 리뷰캡쳐를 우리 경로로 못 냈다.
 *   → 관리자가 슬래시양식을 붙여넣으면 **리뷰어가 직접 제출한 것과 같은 길**로 접수한다.
 *
 * 설계 원칙
 *  1) 원장은 `createOrderLedgerEntry` **단일 진입점 재사용**. diag의 order-manual-add 처럼
 *     행배정 로직을 인라인 복제하지 않는다(이미 그쪽이 campaignHold 미처리로 드리프트했다).
 *  2) 리뷰어 등록은 `registerReviewer` 단일 경로 재사용(ON CONFLICT 3분기 멱등성 상속) +
 *     주소·계좌는 `handleReviewerProfile`로 **빈 칸만 백필**(기존 리뷰어 정보 덮어쓰기 금지).
 *  3) 참여형 캠페인이면 `campaign_applications` 행을 만들어 즉시 submitted → 정원 차감.
 *     잠금 계층은 기존과 동일: **recruit_campaigns 행 FOR UPDATE → 신청 행**.
 *  4) 건별 독립 처리 — 5건 중 1건이 실패해도 나머지는 접수된다(카톡 재수집 비용 회피).
 */

const pool = require('../db/pool');
const { logger } = require('../utils/logger');
const { createOrderLedgerEntry, markOrderQueued, markOrderMirrorFailed } = require('./orderLedger.service');
const { enqueue } = require('./syncQueue.service');
const { registerReviewer } = require('./reviewer.service');
const { findSubAccount } = require('./identity.service');
const { mutateSubAccounts } = require('./reviewerIdentityCards.service');
const { digits } = require('../utils/slashForm');
const purchaseSessions = require('./purchaseSubmissionSession.service');

/** 외부 대리제출 건의 출처 표시.
 *  ★ diag의 `order-manual-add`가 `order_submissions.source='manual'`을 쓰므로 그 값과 겹치면
 *    두 경로를 목록·집계에서 구분할 수 없다(별도 값으로 둔다). */
const SOURCE_EXTERNAL = 'admin_external';

const norm = s => String(s == null ? '' : s).replace(/\s+/g, '').toLowerCase();

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const KST_DAYS = ['일', '월', '화', '수', '목', '금', '토'];

/**
 * 시트 구매일자 칸에 넣을 오늘(KST) 표기 — 리뷰어 제출과 **같은 형식** `M / D (요일)`
 * (`search-app.js`가 보내는 값, 063 일정 파서가 읽는 값).
 *
 * ★★ 빈 문자열을 보내면 안 된다. `mapOrderToSheetRow`는 날짜·옵션 칸에 `''`를 반환하고
 *   `buildBatchUpdateData`는 `null`만 걸러내므로, 빈 값은 **그 칸을 지우는 쓰기**가 된다.
 *   로스터 행에는 구매일자가 미리 적혀 있고 063이 "그 날짜 칸의 값 개수"로 그날 정원을
 *   파생하므로, 한 건 제출할 때마다 그날 계획 물량이 1 줄어드는 이중 차감이 일어난다.
 */
function todayKstDateStr(now = new Date()) {
  const k = new Date(now.getTime() + KST_OFFSET_MS);
  return `${k.getUTCMonth() + 1} / ${k.getUTCDate()} (${KST_DAYS[k.getUTCDay()]})`;
}

// 옵션 칸 인덱스·기존값 되쓰기는 **원장(orderLedger)이 단일 출처**다.
//   사본을 두면 "리뷰어 제출은 보존하는데 수동제출은 지운다" 같은 드리프트가 난다.
const { optionColIndexes, existingOptionKeyAt } = require('./orderLedger.service');

/**
 * 리뷰어 등록·연결.
 *  - 본인 건(리뷰어 == 수취인): 그 명의로 등록/멱등 확인
 *  - 타계정 건(리뷰어 != 수취인): 소유자(리뷰어명)를 기존 리뷰어에서 찾아 연결하고,
 *    수취인을 그 리뷰어의 sub_accounts 에 등록. 소유자를 못 찾으면 명의(수취인) 기준 단독 등록 + 경고.
 * 전화가 11자리가 아니면 등록 자체가 불가(registerReviewer 계약) → 생략하고 경고만.
 * @returns {{registered:boolean, linkedOwner:string|null, warnings:string[], ownerPhone8:string|null}}
 */
async function ensureExternalReviewer(f, { db = pool, link = null } = {}) {
  const warnings = [];
  const phoneDigits = digits(f.phone);
  const p8 = phoneDigits.slice(-8);
  const isSub = !!f.isSubAccount;

  // ★ 결정 348 — 담당자가 고른 기존 리뷰어(existing). 서버가 방금 다시 읽은 행(resolveReviewerLink)만 받는다.
  //   수취인 번호 = 그 리뷰어 번호 → 본인 건(빈 칸만 채움) · 다르면 그 리뷰어의 타계정(이름 검색 대신 이 선택).
  if (link && link.mode === 'existing' && link.reviewer) {
    const sel = link.reviewer;
    if (String(sel.phone8 || '') === p8) return _fillSelectedSelf(sel, f, warnings, db);
    return _linkSubToOwner(sel, f, p8, warnings, db);
  }

  if (phoneDigits.length !== 11) {
    warnings.push('전화번호가 11자리가 아니어서 리뷰어 자동등록을 건너뜁니다');
    return { registered: false, linkedOwner: null, ownerPhone8: null, warnings };
  }

  // ── 타계정 건: 소유자(리뷰어명)를 기존 리뷰어에서 찾는다 ──
  // ★ 결정 348 — new(새로 등록)는 소유자 이름 검색을 건너뛰고 아래 명의 등록으로 간다(그 번호의 리뷰어를 새로 만든다).
  let owner = null;
  if (isSub && !(link && link.mode === 'new')) {
    const { rows } = await db.query(
      `SELECT id, name, phone, phone8, sub_accounts FROM reviewers
        WHERE REPLACE(LOWER(name), ' ', '') = $1 AND status <> 'inactive'
        ORDER BY registered_at ASC LIMIT 2`,
      [norm(f.reviewerName)]);
    if (rows.length === 1) owner = rows[0];
    else if (rows.length > 1) warnings.push(`'${f.reviewerName}' 이름의 리뷰어가 여러 명이라 소유자 연결을 건너뜁니다`);
    else warnings.push(`소유자 '${f.reviewerName}'을(를) 찾지 못해 수취인 명의로 단독 등록합니다`);
  }

  if (owner) return _linkSubToOwner(owner, f, p8, warnings, db);

  // ── 본인 건 or 소유자 미확인 → 명의(수취인) 기준 등록 ──
  const regName = String((isSub ? f.recipient : (f.reviewerName || f.recipient)) || '').trim();
  const reg = await registerReviewer({ name: regName, phone: phoneDigits, consent: true });
  if (!reg.ok && reg.reason === 'phone_registered_other_name') {
    // 결정 226 — 그 번호의 리뷰어가 이미 있다(이름만 다름). 같은 번호 타계정을 만들지 않고 그 리뷰어 주문으로 둔다.
    warnings.push(`이 번호는 이미 '${reg.registeredName}' 리뷰어의 번호라 그 리뷰어로 연결했습니다(받는 사람 '${regName}' · 같은 번호 타계정은 만들지 않음)`);
  } else if (!reg.ok) { warnings.push(`리뷰어 등록 실패: ${reg.error}`); return { registered: false, linkedOwner: null, ownerPhone8: null, warnings }; }
  if (reg.addedAsSubAccount) {
    warnings.push(`이 번호는 이미 '${reg.mainName}' 리뷰어의 번호라 타계정으로 추가되었습니다`);
  }

  // 주소·계좌 백필 — 등록 INSERT에는 없는 항목이라 여기서 채워야 내정보 4종이 완비되고,
  // 이후 리뷰어가 직접 로그인해 리뷰캡쳐를 제출할 수 있다.
  // ★ 반드시 "비어 있을 때만" 채운다. 기존 saveBankInfo/saveAddress 는 값이 있으면 덮어쓰므로 쓰지 않는다
  //   — 이미 등록된 리뷰어의 계좌를 카톡으로 받은 값으로 갈아치우면 정산 사고가 난다.
  // ★ 대상은 phone(UNIQUE)으로 지목한다. phone8은 GENERATED·비유니크라 동일 phone8 타인 행을 건드릴 수 있다.
  try {
    const _fillRes = await db.query(
      `UPDATE reviewers SET
         address        = CASE WHEN COALESCE(address,'')        = '' THEN $2 ELSE address END,
         bank_name      = CASE WHEN COALESCE(bank_name,'')      = '' THEN $3 ELSE bank_name END,
         bank_account   = CASE WHEN COALESCE(bank_account,'')   = '' THEN $4 ELSE bank_account END,
         account_holder = CASE WHEN COALESCE(account_holder,'') = '' THEN $5 ELSE account_holder END
       WHERE phone = $1
       RETURNING id`,
      [phoneDigits, f.address || '', f.bank || '', f.account || '', f.depositor || '']);
    // 결정 223 — 저장 뒤 카드 바로 맞추기. 트랜잭션 안(커넥션)이면 확정 전이라 건너뛴다(10분 거울이 맞춘다).
    if (typeof db.connect === 'function') {
      try { for (const row of (_fillRes && _fillRes.rows) || []) require('./reviewerIdentityCards.service').syncOwnerCardsSoon(row.id, { source: 'external_order' }); } catch (_) { /* noop */ }
    }
  } catch (e) { warnings.push('주소·계좌 저장 중 일부 실패(제출은 계속)'); }

  return { registered: true, linkedOwner: null, ownerPhone8: null, warnings };
}

const _tail4 = v => String(v == null ? '' : v).replace(/[^0-9]/g, '').slice(-4);
/** 계좌 비교 — 숫자만 · 둘 다 있고 다를 때만 true(한쪽이 비면 '다름'이 아니라 '모름'). */
const _acctDiffers = (a, b) => {
  const x = String(a == null ? '' : a).replace(/[^0-9]/g, ''), y = String(b == null ? '' : b).replace(/[^0-9]/g, '');
  return !!(x && y && x !== y);
};

/**
 * 수취인을 소유자의 타계정 명부(sub_accounts)에 붙인다 — 자동(이름 정확일치 1명) · 기존 고르기(결정 348) 공용.
 * ★ 사칭 차단·잠금 규율은 종전 그대로(사본 금지 — 두 경로가 한 함수를 탄다).
 * ★ 이미 있는 타계정 칸은 덮지 않는다 — 계좌가 다르면 경고만(결정 348).
 */
async function _linkSubToOwner(owner, f, p8, warnings, db) {
  // 수취인을 소유자의 타계정 명부에 등록(이미 있으면 그대로) — findSubAccount와 같은 정규화 사용
  let subs = owner.sub_accounts;
  if (typeof subs === 'string') { try { subs = JSON.parse(subs); } catch (_) { subs = []; } }
  if (!Array.isArray(subs)) subs = [];
  // ★ 사칭 차단(063과 같은 규율): 이미 리뷰어로 등록된 번호는 남의 타계정으로 붙이지 않는다.
  //   sub_accounts 는 소유 증명이 없는 자기신고 배열이고, 자동 경로의 소유자는 **붙여넣은 이름**만으로
  //   찾는다 — 카톡 양식의 이름 한 번 겹치면 실존 리뷰어의 신원이 남의 계정에 매달린다.
  //   (기존 고르기도 같은 판정 — 담당자가 소유자를 골랐어도 그 번호의 본계정 주인은 따로 있다.)
  const policy = String(process.env.CAMPAIGN_SUB_REGISTERED_POLICY || 'block').toLowerCase();
  let registeredElsewhere = false;
  if (policy !== 'allow') {
    try {
      const { rows: ex } = await db.query(
        `SELECT 1 FROM reviewers WHERE phone8 = $1 AND status <> 'inactive' LIMIT 1`, [p8]);
      registeredElsewhere = ex.length > 0;
    } catch (_) { /* 조회 실패는 기존 동작(연결 진행) */ }
  }
  if (registeredElsewhere && policy === 'block') {
    warnings.push(`'${f.recipient}'(***${p8.slice(-4)})은 이미 등록된 리뷰어라 '${owner.name}'의 타계정으로 연결하지 않았습니다`);
    return { registered: true, linkedOwner: null, ownerPhone8: null, warnings };
  }
  if (registeredElsewhere) warnings.push(`'${f.recipient}'은 이미 등록된 리뷰어입니다 — 타계정 연결을 확인하세요`);
  const had = findSubAccount(subs, f.recipient, p8);
  if (had && _acctDiffers(had.sub && had.sub.bankAccount, f.account)) {
    warnings.push(`'${owner.name}'의 타계정 '${f.recipient}'에 등록된 계좌(…${_tail4(had.sub.bankAccount)})와 붙여넣은 계좌(…${_tail4(f.account)})가 다릅니다 — 등록된 계좌를 그대로 둡니다`);
  }
  if (!had) {
    // ★ 조각 2-2(결정 177): 잠금 → 다시 읽기 → 그 사이 누가 먼저 넣었으면 건너뜀 → id 로 저장 · 카드 즉시 맞춤.
    const entry = {
      name: String(f.recipient || '').trim(),
      phone: f.phone,
      address: f.address || '',
      bankName: f.bank || '', bankAccount: f.account || '', accountHolder: f.depositor || '',
    };
    await mutateSubAccounts(owner.id, (cur) => {
      if (findSubAccount(cur, f.recipient, p8)) return null;
      cur.push(entry);
      return cur;
    }, { db: typeof db.connect === 'function' ? db : pool, source: 'external_order' });
  }
  return { registered: true, linkedOwner: owner.name, ownerPhone8: owner.phone8 || null, warnings };
}

/**
 * 결정 348 — 기존 리뷰어 고르기 · 본인 건: 그 리뷰어 행(id)의 **빈 칸만** 채운다(registerReviewer 안 부름 — 이미 있다).
 * ★ 계좌는 절대 덮지 않는다(정산 사고) — 등록된 계좌와 붙여넣은 계좌가 다르면 경고만.
 */
async function _fillSelectedSelf(sel, f, warnings, db) {
  const n = s => String(s == null ? '' : s).replace(/\s+/g, '');
  if (f.reviewerName && n(sel.name) !== n(f.reviewerName)) {
    warnings.push(`고른 리뷰어 '${sel.name}'과(와) 붙여넣은 리뷰어 이름 '${f.reviewerName}'이 다릅니다 — 고른 리뷰어로 연결했습니다`);
  }
  if (_acctDiffers(sel.bank_account, f.account)) {
    warnings.push(`'${sel.name}'의 등록된 계좌(…${_tail4(sel.bank_account)})와 붙여넣은 계좌(…${_tail4(f.account)})가 다릅니다 — 등록된 계좌를 그대로 둡니다`);
  }
  try {
    const _fillRes = await db.query(
      `UPDATE reviewers SET
         address        = CASE WHEN COALESCE(address,'')        = '' THEN $2 ELSE address END,
         bank_name      = CASE WHEN COALESCE(bank_name,'')      = '' THEN $3 ELSE bank_name END,
         bank_account   = CASE WHEN COALESCE(bank_account,'')   = '' THEN $4 ELSE bank_account END,
         account_holder = CASE WHEN COALESCE(account_holder,'') = '' THEN $5 ELSE account_holder END
       WHERE id = $1
       RETURNING id`,
      [sel.id, f.address || '', f.bank || '', f.account || '', f.depositor || '']);
    if (typeof db.connect === 'function') {
      try { for (const row of (_fillRes && _fillRes.rows) || []) require('./reviewerIdentityCards.service').syncOwnerCardsSoon(row.id, { source: 'external_order' }); } catch (_) { /* noop */ }
    }
  } catch (e) { warnings.push('주소·계좌 저장 중 일부 실패(제출은 계속)'); }
  return { registered: true, linkedOwner: null, ownerPhone8: null, linkedReviewer: sel.name, warnings };
}

const REVIEWER_LINK_MODES = new Set(['auto', 'existing', 'new']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 결정 348 — 줄마다 고른 리뷰어 연결을 **원장 기록 전에** 서버가 다시 확인한다(읽기만 · 거절이면 쓰기 0).
 *  - 값 없음·모르는 mode = auto(옛 화면 · 종전 그대로)
 *  - existing: 그 id 의 살아 있는 리뷰어를 다시 읽는다 — 없음·비활성·모양 틀림 = 거절(화면 값은 믿지 않는다)
 *  - new: 그 번호가 이미 리뷰어로 등록돼 있으면 거절 + 「기존 고르기로 바꿔 주세요」(이름 + 뒤 4자리만)
 * @returns {Promise<{ok:true, link:{mode, reviewer?}} | {ok:false, reason, error}>}
 */
async function resolveReviewerLink(db, raw, phoneDigits) {
  const mode = raw && REVIEWER_LINK_MODES.has(String(raw.mode)) ? String(raw.mode) : 'auto';
  if (mode === 'auto') return { ok: true, link: { mode } };
  if (mode === 'existing') {
    const id = String((raw && raw.reviewerId) || '').trim();
    if (!UUID_RE.test(id)) return { ok: false, reason: 'reviewer_link_invalid', error: '고른 리뷰어 정보가 올바르지 않습니다 — 리뷰어 연결 칸에서 다시 골라 주세요' };
    const { rows } = await db.query(
      `SELECT id, name, phone, phone8, sub_accounts, bank_account, status FROM reviewers WHERE id = $1`, [id]);
    if (!rows.length) return { ok: false, reason: 'reviewer_link_invalid', error: '고른 리뷰어를 찾을 수 없습니다(삭제됨) — 리뷰어 연결 칸에서 다시 골라 주세요' };
    if (rows[0].status === 'inactive') return { ok: false, reason: 'reviewer_link_invalid', error: `고른 리뷰어 '${rows[0].name}'은(는) 비활성 상태입니다 — 다른 리뷰어를 고르거나 자동으로 바꿔 주세요` };
    return { ok: true, link: { mode, reviewer: rows[0] } };
  }
  // new
  if (phoneDigits.length !== 11) return { ok: false, reason: 'reviewer_link_invalid', error: `전화번호가 11자리가 아니라 새로 등록할 수 없습니다(${phoneDigits.length}자리)` };
  const { rows } = await db.query(
    `SELECT name, phone FROM reviewers WHERE phone8 = $1 ORDER BY (status = 'inactive'), registered_at ASC LIMIT 1`, [phoneDigits.slice(-8)]);
  if (rows.length) {
    return { ok: false, reason: 'reviewer_already_registered',
      error: `이미 등록된 리뷰어 ${rows[0].name}(…${_tail4(rows[0].phone)}) — 기존 고르기로 바꿔 주세요` };
  }
  // ★ 다른 리뷰어의 타계정 명부에 이미 있는 번호도 「새로 등록」을 막는다(사용자 확정 2026-11-07) — 같은 사람이 두 명부에 갈린다.
  //   역조회 모양은 csRecipient(sub_accounts jsonb 배열의 phone 뒤 8자리)와 같다. 조회 실패는 막지 않는다(자동 경로와 같은 경고 흐름).
  const sub = await db.query(
    `SELECT r.name, r.phone FROM reviewers r,
            jsonb_array_elements(CASE WHEN jsonb_typeof(r.sub_accounts)='array' THEN r.sub_accounts ELSE '[]'::jsonb END) s
      WHERE RIGHT(regexp_replace(COALESCE(s->>'phone',''), '[^0-9]', '', 'g'), 8) = $1
      ORDER BY (r.status = 'inactive'), r.registered_at ASC LIMIT 1`, [phoneDigits.slice(-8)]).catch(() => ({ rows: [] }));
  if (sub.rows.length) {
    return { ok: false, reason: 'reviewer_already_registered',
      error: `${sub.rows[0].name}(…${_tail4(sub.rows[0].phone)})의 타계정으로 이미 등록된 번호입니다 — 기존 고르기로 ${sub.rows[0].name} 님을 골라 주세요` };
  }
  return { ok: true, link: { mode } };
}

const LINK_SEARCH_LIMIT = 20;
/**
 * 결정 348 — 수동제출 「리뷰어 연결」 검색. reviewerGate.searchReviewers 와 같은 모양(이름 부분일치 ∪ 전화 뒤자리 ∪ 계좌 숫자)이되
 *   이 창에 필요한 최소만 돌려준다: id · 이름 · 전화 뒤 4자리 · 계좌 뒤 4자리. 주소·phone8·전체 번호는 돌려주지 않는다.
 * ★ 검색어 2글자 미만은 DB 를 보지 않는다(한 글자로 전체 명단을 훑는 통로 차단) · 숫자 검색은 4자리 이상 · 최대 20명.
 * ★ LIKE 특수문자(% _ \)는 글자로 취급한다('%%' 로 전체를 훑지 못하게).
 * ★ 권한은 라우트가 맡는다(/api/trackb/manual-order/reviewer-search = 내부 직원 + 편집 허용 명단).
 */
async function searchReviewersForLink(q, db = pool) {
  const term = String(q == null ? '' : q).trim().slice(0, 40);
  if (Array.from(term.replace(/\s+/g, '')).length < 2) return { ok: true, items: [], hasMore: false, tooShort: true };
  const dg = term.replace(/[^0-9]/g, '');
  const likeEsc = s => s.replace(/[\\%_]/g, c => '\\' + c);
  const conds = [];
  const params = [];
  const nameTerm = term.replace(/[0-9\s-]/g, '');
  if (nameTerm) {
    params.push(`%${likeEsc(term)}%`);
    conds.push(`name ILIKE $${params.length} ESCAPE '\\'`);
  }
  if (dg.length >= 4) {
    params.push(`%${dg}`);
    conds.push(`REGEXP_REPLACE(phone,'[^0-9]','','g') LIKE $${params.length}`);
    params.push(`%${dg}%`);
    conds.push(`REGEXP_REPLACE(COALESCE(bank_account,''),'[^0-9]','','g') LIKE $${params.length}`);
  }
  if (!conds.length) return { ok: true, items: [], hasMore: false };
  params.push(term.replace(/\s+/g, '').toLowerCase());
  const exactAt = params.length;
  params.push(LINK_SEARCH_LIMIT + 1);
  const { rows } = await db.query(
    `SELECT id, name, phone, bank_account FROM reviewers
      WHERE status IS DISTINCT FROM 'inactive' AND (${conds.join(' OR ')})
      ORDER BY (REPLACE(LOWER(name), ' ', '') = $${exactAt}) DESC, registered_at DESC
      LIMIT $${params.length}`, params);
  const hasMore = rows.length > LINK_SEARCH_LIMIT;
  const items = rows.slice(0, LINK_SEARCH_LIMIT).map(r => ({
    id: r.id, name: r.name, phoneTail: _tail4(r.phone), accountTail: _tail4(r.bank_account),
  }));
  return { ok: true, items, hasMore };
}

/**
 * 오늘 남은 자리 — "일 정원(daily quota) 대비 몇 명 더 받을 수 있나".
 *
 * ★★ **판정 사본 금지** — 정원은 `computeCampaignState` 하나가 정한다(리뷰어 apply 게이트·카드
 *    게이지·[📅 인원] 이 보는 그 값). 여기서 `daily_limit` 을 직접 세면 066 이월·095 날짜별 조절·
 *    098 이월 보류·총량 clamp 를 모르는 두 번째 기준이 생겨 "화면은 15인데 서버는 20"으로 갈린다.
 *
 * ★ **모르면 막지 않는다(fail-soft)** — 조회 실패·판정 불가·무제한(quota<=0)은 `null` 을 돌려주고
 *   호출부는 종전대로 통과시킨다. 외부모집은 이미 약속된 구매라, 우리 오류로 접수를 막는 쪽이 나쁘다.
 *
 * @returns {Promise<{remaining:number, quota:number, todayCount:number}|null>}
 */
async function dailyRemainingForCampaign(db, campaignId, now = new Date()) {
  if (!campaignId) return null;
  try {
    const { rows } = await db.query('SELECT * FROM recruit_campaigns WHERE id = $1', [campaignId]);
    if (!rows.length || rows[0].participation_mode !== true) return null;
    const camp = rows[0];
    const { fetchCampaignCounts, computeCampaignState } = require('./campaignState.service');
    const { deriveSchedules, tabsOfCampaigns, scheduleFor } = require('./campaignSchedule.service');
    const counts = await fetchCampaignCounts(db, [campaignId], now);
    let stateCounts = counts.get(campaignId);
    if (camp.linked_sheet_id && camp.linked_tab_name) {
      try {
        const { todayFilledForTab } = require('./tabFilled.service');
        const filled = await todayFilledForTab(db, camp.linked_sheet_id, camp.linked_tab_name, now);
        if (filled != null) stateCounts = { ...(stateCounts || {}), tableTodayFilled: Math.max(0, Number(filled) || 0) };
      } catch (e) {
        logger.warn(`[manual-order] 작업표 오늘 채움 집계 실패(공고 신청 기준 유지) camp=${campaignId}: ${e.message}`);
      }
    }
    const sch = await deriveSchedules(db, tabsOfCampaigns([camp]), now);
    const st = computeCampaignState(camp, stateCounts, now, scheduleFor(sch, camp));
    const quota = Number(st.dailyQuota) || 0;
    if (quota <= 0) return null;                      // 무제한·정원 개념 없음 = 판정하지 않는다
    const todayCount = Number(st.todayCount) || 0;
    return { remaining: Math.max(0, quota - todayCount), quota, todayCount };
  } catch (e) {
    logger.warn(`[manual-order] 일 정원 판정 실패(통과 처리) camp=${campaignId}: ${e.message}`);
    return null;
  }
}

/**
 * 참여형 캠페인 신청 행 생성 → 즉시 확정(submitted). 정원 차감의 유일한 수단
 * (정원 = campaign_applications.status='submitted' 행 수).
 * 잠금 계층 준수: recruit_campaigns FOR UPDATE → 신청 행.
 * @returns {{ok:boolean, applicationId?:number, skipped?:string, error?:string}}
 */
async function confirmExternalApplication(client, {
  campaignId, name, phone, phone8, optionKey, orderSubmissionId, allowOverCapacity, targetApplicationId,
  sheetId, gid, tabName,
}) {
  const { rows: cRows } = await client.query(
    `SELECT id, participation_mode, is_popular, recruit_total, linked_sheet_id, linked_tab_gid, linked_tab_name, multi_account_mode
       FROM recruit_campaigns WHERE id = $1 FOR UPDATE`, [campaignId]);
  if (!cRows.length) return { ok: false, error: '캠페인을 찾을 수 없습니다' };
  if (!cRows[0].participation_mode) return { ok: false, skipped: 'not_participation' };

  // ★ 공고↔탭 결속 검증 — 리뷰어 홀드 확정과 같은 판정(tabMatchesCampaign).
  //   campaignId·sheetId·tabName이 각각 독립 입력이라, 화면이 낡았거나 문맥이 어긋나면
  //   "A 탭에 기록하면서 B 공고의 정원을 깎는" 일이 생긴다. 행은 이미 잠갔으니 비용 0.
  if (sheetId) {
    const { tabMatchesCampaign } = require('./campaignHold.service');
    if (!tabMatchesCampaign(cRows[0], sheetId, gid || '', tabName || '')) {
      return { ok: false, error: '이 공고에 연결된 작업 탭이 아니어서 정원을 반영하지 않았습니다' };
    }
  }

  let appId;
  const selectedId = parseInt(targetApplicationId, 10);
  let selectedApplication = null;
  if (selectedId) {
    const { rows: selected } = await client.query(
      `SELECT id, status,
              (status = 'applied' AND expires_at > NOW()) AS active_hold
         FROM campaign_applications
        WHERE id = $1 AND campaign_id = $2 AND phone8 = $3 FOR UPDATE`,
      [selectedId, campaignId, phone8]);
    if (!selected.length) return { ok: false, reason: 'application_target_invalid', error: '선택한 참여 신청을 찾을 수 없거나 연락처가 일치하지 않습니다' };
    if (!['applied', 'expired', 'cancelled'].includes(selected[0].status)) {
      return { ok: false, reason: 'application_target_invalid', error: '선택한 참여 신청은 확정할 수 있는 상태가 아닙니다' };
    }
    selectedApplication = selected[0];
  }

  // 정원 확인 — 외부모집은 이미 약속된 건이라 기본 허용하되, 초과 사실은 호출부에 알린다
  let capacityTotal = Number(cRows[0].recruit_total) || 0;
  let overCapacity = false;
  let capacityUsed = 0;
  let capacitySource = 'applications';
  let capacityUnknown = false;
  const hasLinkedOrderLedger = !!(cRows[0].linked_sheet_id && cRows[0].linked_tab_name);
  if (capacityTotal > 0 || hasLinkedOrderLedger) {
    const { rows: cnt } = await client.query(
      `SELECT COUNT(*)::int AS n FROM campaign_applications WHERE campaign_id = $1 AND status = 'submitted'`, [campaignId]);
    capacityUsed = Number(cnt[0] && cnt[0].n) || 0;
    // 연결 공고는 신규 참여·날짜계획과 같은 주문 원장 총량을 본다. 이 경로는 이미 구매된 건의
    // 사후 기록이므로 조회 실패나 초과여도 기록 자체는 버리지 않고 경고 재료만 반환한다.
    if (hasLinkedOrderLedger) {
      try {
        const { fetchCampaignCounts, totalQuotaUsage } = require('./campaignState.service');
        const { deriveSchedules, tabsOfCampaigns, scheduleFor } = require('./campaignSchedule.service');
        const now = new Date();
        const counts = (await fetchCampaignCounts(client, [campaignId])).get(campaignId) || null;
        // 일반 참여 게이트와 같은 일정 총량을 사용한다. 일정이 적용되지 않는 공고는 null로
        // 돌아와 공고/발주 총량으로 자연스럽게 폴백한다.
        const schedules = await deriveSchedules(client, tabsOfCampaigns(cRows), now);
        const usage = totalQuotaUsage(cRows[0], counts, scheduleFor(schedules, cRows[0]));
        capacityTotal = Number(usage.cap) || capacityTotal;
        capacityUnknown = !usage.known;
        // 이 함수가 호출될 때 주문 원장은 이미 만들어져 있어 usage.orders에 현재 주문도 포함된다.
        // 초과 여부는 "이 주문 직전" 소비량으로 판정해야 마지막 정상 주문을 초과로 오인하지 않는다.
        const currentOrder = orderSubmissionId && usage.source === 'order_ledger' ? 1 : 0;
        // 선택한 유효 홀드는 이미 소비량에 포함된 자리다. submitted 전환을 새 1건으로 오인해
        // 10/10의 마지막 정상 구매를 11번째 초과로 경고하지 않도록 그 홀드 하나만 제외한다.
        const selectedHold = selectedApplication && selectedApplication.active_hold ? 1 : 0;
        const ledgerBase = usage.source === 'order_ledger'
          ? Math.max(Number(usage.submitted) || 0, Math.max(0, (Number(usage.orders) || 0) - currentOrder))
          : (Number(usage.submitted) || 0);
        const usedBeforeThisConfirmation = ledgerBase
          + Math.max(0, (Number(usage.activeHolds) || 0) - selectedHold);
        capacityUsed = Math.max(capacityUsed, usedBeforeThisConfirmation);
        capacitySource = usage.source;
      } catch (e) {
        capacityUnknown = true;
        logger.warn(`[manual-order] 주문 원장 총량 확인 실패(외부구매 기록은 계속) camp=${campaignId}: ${e.message}`);
      }
    }
    if (capacityTotal > 0 && capacityUsed >= capacityTotal) {
      if (!allowOverCapacity) return { ok: false, error: `모집 정원(${capacityTotal}명)이 이미 찼습니다` };
      overCapacity = true;
    }
  }

  if (selectedId) {
    appId = selectedApplication.id;
    await client.query(
      `UPDATE campaign_applications
          SET status = 'submitted', submitted_at = NOW(), order_submission_id = $2, option_key = COALESCE($3, option_key)
        WHERE id = $1`, [appId, orderSubmissionId, optionKey || null]);
    // ★ 결정 356(R4): 담당자 확정도 끝남 — 살아 있던 홀드(진행·대기)였을 때만 뒤 명의를 앞으로(끝난 행 확정은 차례와 무관)
    if (selectedApplication.status === 'applied' && cRows[0].multi_account_mode === true) {
      await require('./campaignHoldChain.service').pullChainEarlierSafe(client, { campaignId, endedIds: [appId], cause: 'staff_confirm' });
    }
  } else {
    const { rows: candidates } = await client.query(
      `SELECT id FROM campaign_applications
        WHERE campaign_id = $1 AND phone8 = $2
          AND status IN ('applied', 'expired', 'cancelled')
        ORDER BY applied_at DESC LIMIT 2 FOR UPDATE`, [campaignId, phone8]);
    if (candidates.length) {
      return { ok: false, reason: 'application_selection_required',
        error: '기존 참여 신청이 있어 자동 확정하지 않았습니다. 해당 신청을 선택해 다시 제출해주세요' };
    }
    const ins = await client.query(
      `INSERT INTO campaign_applications
         (campaign_id, applicant_name, applicant_phone, phone8, status, applied_at, submitted_at, order_submission_id, option_key, is_popular_snapshot)
       VALUES ($1,$2,$3,$4,'submitted',NOW(),NOW(),$5,$6,$7)
       RETURNING id`,
      [campaignId, name, phone, phone8, orderSubmissionId, optionKey || null, cRows[0].is_popular === true]);
    appId = ins.rows[0].id;
  }

  /* 외부모집 수동제출도 일반 홀드 제출과 같은 불변 역링크를 남긴다. 신청 쪽
     order_submission_id가 취소 때 비워져도 모집공고 로그가 원래 제출시각·출처를 복구할 수 있다. */
  if (orderSubmissionId) {
    await client.query(
      `UPDATE order_submissions
          SET campaign_application_id = COALESCE(campaign_application_id, $2)
        WHERE id = $1::uuid`,
      [orderSubmissionId, appId]
    );
  }

  const { maybePersistClosed } = require('./campaignHold.service');
  await maybePersistClosed(client, campaignId);
  return { ok: true, applicationId: appId, overCapacity, capacityUsed, capacityTotal, capacitySource, capacityUnknown };
}

/**
 * 한 건 제출. 리뷰어 등록/연결 → 원장 기록 → (참여형이면) 정원 차감 → 시트 큐 등록.
 * @returns {{ok:boolean, orderSubmissionId?:string, sheetRow?:number, warnings:string[], error?:string, ...}}
 */
/**
 * ★ 결정 211: 작업보드(공고 없이 탭 단위)로 연 수동제출 창이 고를 **상품(선택지) 목록**.
 * 그 탭에 연결된 참여형 공고(보관·마감 아님, 살아 있는 선택지 보유)가 **하나로 정해질 때만** 돌려준다
 * (둘 이상이면 그중 active 하나, 그래도 못 정하면 null = 종전처럼 고르는 칸 없음).
 * 남은 자리는 공고 화면과 같은 판정(fetchOptionCounts + computeOptionView — 공고 밖 주문 포함, 결정 210).
 * ★ fail-open null — 목록을 못 그려도 접수는 종전대로 된다.
 * @returns {null | { campaignId, choices: [{optKey, productName, unitKind, recruitTotal, used, remaining, todayRemaining, status}] }}
 */
async function tabOptionChoices(db, { sheetId, tabName } = {}, now = new Date()) {
  if (!db || !sheetId || !tabName) return null;
  try {
    const { rows: camps } = await db.query(
      `SELECT rc.id, rc.status FROM recruit_campaigns rc
         LEFT JOIN tab_configs tc ON tc.sheet_id = $1 AND tc.tab_name = $2
        WHERE rc.participation_mode AND rc.archived_at IS NULL AND COALESCE(rc.status, '') <> 'closed'
          AND rc.linked_sheet_id = $1
          AND (rc.linked_tab_name = $2 OR (COALESCE(tc.tab_gid, '') <> '' AND rc.linked_tab_gid = tc.tab_gid))
          AND EXISTS (SELECT 1 FROM campaign_options o
                       WHERE o.campaign_id = rc.id AND COALESCE(o.status, 'active') <> 'closed')`,
      [sheetId, tabName]);
    let pick = camps.length === 1 ? camps[0] : null;
    if (!pick && camps.length > 1) {
      const act = camps.filter(c => c.status === 'active');
      if (act.length === 1) pick = act[0];
    }
    if (!pick) return null;
    const { rows: opts } = await db.query(
      `SELECT opt_key, product_name, unit_kind, recruit_total, daily_limit, status, paused_at
         FROM campaign_options WHERE campaign_id = $1 AND COALESCE(status, 'active') <> 'closed'
        ORDER BY sort_order, id`, [pick.id]);   // ★ 결정 229: 멈춤은 안내로만(수기 주문은 담당자 판단 — 막지 않는다)
    if (!opts.length) return null;
    const { fetchOptionCounts, computeOptionViews, fetchSequentialCampaignIds, sequentialFor } = require('./campaignState.service');
    const counts = await fetchOptionCounts(db, pick.id, now);
    /* ★ 결정 212: 공고 화면과 같은 목록 뷰(순차진행이면 선택지 일건수 미사용 · 뒤 선택지 waiting 표시).
       관리자 수기 주문은 순서 잠금과 무관하다 — 상태는 안내로만 쓰고 고르는 것을 막지 않는다. */
    const sequential = sequentialFor(await fetchSequentialCampaignIds(db, [pick.id]), pick.id);   // ★ 결정 228
    const views = computeOptionViews(opts, counts, null, { sequential });
    return {
      campaignId: pick.id,
      choices: opts.map((o, i) => {
        const v = views[i];
        return { optKey: o.opt_key, productName: v.productName, unitKind: v.unitKind,
                 recruitTotal: v.recruitTotal, used: v.used, remaining: v.remaining,
                 todayRemaining: v.todayRemaining, status: v.status };
      }),
    };
  } catch (e) {
    logger.warn(`[manual-order] 상품 목록 조회 실패(무시 — 고르는 칸 없이 종전대로): ${e.message}`);
    return null;
  }
}

/**
 * ★ 결정 344 — 수동제출 동시진행 판정(서비스 최종 방어 · 라우트 사전 판정 공용 · 사본 금지).
 *   판정 = 공용 lifecycle 발견기(discoverDualScope) 단일 출처 — 리뷰어 구매양식(submit.routes 결정 338)과 같은 함수.
 *   대상 = 작업표 좌표(sheetId/tabName/gid) + 들어온 공고 id(campaignId·optionCampaignId) 중 하나라도 동시진행이면 거절.
 *   ★★ fail-closed(판정 예외 = 거절): 리뷰어 경로는 라이브 핫패스라 판정 실패를 종전 경로로 접지만(fail-open),
 *     여기는 관리자가 대리로 넣는 돈 걸린 경로다 — 잘못 열리면 동시진행 공고에 한쪽 금액짜리 보통 주문이 생겨
 *     지급·정원이 어긋나고(운영 실사고 3건), 막히면 사람이 잠시 뒤 다시 누르면 된다. 그래서 반대로 접는다.
 * @returns {Promise<null|object>} null = 통과, 객체 = 그대로 돌려줄 거절 결과(쓰기 0)
 */
async function manualDualBlock(db, { sheetId, tabName, gid, campaignId, optionCampaignId } = {}) {
  const dual = require('../utils/dualPhase1');
  const targets = [];
  if (sheetId && tabName) targets.push({ sheetId: String(sheetId), tabName: String(tabName), tabGid: String(gid || '') });
  for (const id of [campaignId, optionCampaignId]) {
    if (id != null && String(id).trim()) targets.push({ campaignId: String(id) });
  }
  if (!targets.length) return null;
  try {
    const scope = await require('./dualChannelLifecycle.service').discoverDualScope(db, targets);
    return scope.campaignIds.length > 0 ? dual.manualDualUnsupportedResult() : null;
  } catch (e) {
    logger.warn(`[manual-order] 동시진행 판정 실패 → 거절(fail-closed): ${e.message}`);
    return dual.manualDualCheckFailedResult();
  }
}

/** ⓪ 중복 접수 방지(24시간 같은 연락처 · 같은 주문번호+연락처) — 외부모집 수동제출과 동시진행 직원 대리 묶음 제출(결정 349)이
 *  같은 판정을 쓴다(사본 금지). 막을 때는 결과 객체, 통과면 null. 조회 실패는 경고만 남기고 통과(종전 동작). */
async function externalDuplicateGuard(db, { sheetId, tabName, gid, campaignId, phone, orderNum, warnings = [] } = {}) {
  const p8 = digits(phone).slice(-8);
  try {
    const { rows: dupRows } = await db.query(
      `SELECT id, submitted_at FROM order_submissions
        WHERE sheet_id = $1 AND tab_name = $2 AND phone = $3
          AND deleted_at IS NULL AND submitted_at > NOW() - interval '24 hours'
        ORDER BY submitted_at DESC LIMIT 1`,
      [sheetId, tabName, phone || '']);
    if (dupRows.length) {
      return {
        ok: false, duplicate: true,
        error: `같은 연락처의 주문이 24시간 내에 이미 접수돼 있습니다 (제출 ${new Date(dupRows[0].submitted_at).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })})`,
      };
    }
  } catch (e) { warnings.push('중복 확인 실패(제출은 계속): ' + e.message); }

  // ⓪-0.5 같은 구매의 이중 등록 방지 (2026-09-30 모기위키 사고 — 결정 193).
  //   리뷰어가 앱(모집공고)으로 낸 주문은 `campaign:<공고ID>` 좌표에 저장돼 위 24시간 확인(작업표 좌표만 봄)에
  //   안 잡힌다. 그래서 앱으로 이미 참여한 사람을 외부모집으로 **같은 주문번호** 로 다시 등록하면 기록 2건·표 줄 1개가
  //   되어 총원 마감이 표보다 먼저 닫혔다. → 주문번호(6자리 이상) + 연락처 끝 8자리가 같은 살아 있는 기록을
  //   **이 작업표 좌표 + 이 작업표에 연결된 공고 좌표** 전체에서 찾는다(기간 무관 — 같은 구매는 언제 와도 같은 구매).
  //   ★ force(중복 경고 확인 후 재시도)로만 통과 — 기존 24시간 중복과 같은 계약.
  const onum = digits(orderNum || '');
  if (onum.length >= 6 && p8.length === 8) {
    try {
      const { rows: sameBuy } = await db.query(
        `SELECT os.submitted_at, (os.sheet_id LIKE 'campaign:%') AS via_app
           FROM order_submissions os
          WHERE os.deleted_at IS NULL
            AND os.dedup_key = $3
            AND RIGHT(regexp_replace(COALESCE(os.phone, ''), '[^0-9]', '', 'g'), 8) = $4
            AND ((os.sheet_id = $1 AND os.tab_name = $2)
              OR os.sheet_id = 'campaign:' || NULLIF($5, '')
              OR os.sheet_id IN (SELECT 'campaign:' || rc.id FROM recruit_campaigns rc
                                  WHERE rc.linked_sheet_id = $1
                                    AND (rc.linked_tab_name = $2
                                         -- 탭 이름이 바뀌어 공고의 연결 탭 이름이 옛 이름인 경우(gid 폴백 · 빈 gid 는 절 미발동)
                                         OR (NULLIF($6, '') IS NOT NULL AND NULLIF(rc.linked_tab_gid, '') = $6))))
          ORDER BY os.submitted_at DESC LIMIT 1`,
        [sheetId, tabName, 'num:' + onum, p8, campaignId ? String(campaignId) : '', gid ? String(gid) : '']);
      if (sameBuy.length) {
        const at = new Date(sameBuy[0].submitted_at).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' });
        return {
          ok: false, duplicate: true, sameOrderNum: true,
          error: `같은 주문번호·연락처로 이미 접수된 구매가 있습니다${sameBuy[0].via_app ? ' (리뷰어가 앱으로 직접 참여)' : ''} — 제출 ${at}. 다시 등록하면 한 구매가 두 명으로 세어집니다`,
        };
      }
    } catch (e) { warnings.push('같은 주문번호 확인 실패(제출은 계속): ' + e.message); }
  }
  return null;
}

async function submitExternalOrder({
  sheetId, tabName, gid, fields, campaignId, optionKey, targetApplicationId, adminName, allowOverCapacity = true, force = false,
  allowOverDaily = false, allowRepurchase = false,
  repurchaseDaysOverride,
  optionCampaignId = null,   // ★ 결정 211: 작업보드 경로(campaignId 없음)에서 고른 상품을 풀이할 연결 공고(정원 차감·신청 생성 없음)
  reviewerLink = null,       // ★ 결정 348: 줄마다 고른 리뷰어 연결 {mode:'auto'|'existing'|'new', reviewerId} — 없으면 auto(옛 화면)
}) {
  // ★ 결정 344 — 맨 앞(리뷰어 자동등록·원장·큐·작업표 쓰기보다 앞): 동시진행 작업표·공고면 쓰기 0건으로 거절(fail-closed).
  //   라우트 사전 판정을 건너뛴 직접 호출(낡은 화면·다른 입구)도 여기서 다시 걸린다.
  const dualBlocked = await manualDualBlock(pool, { sheetId, tabName, gid, campaignId, optionCampaignId });
  if (dualBlocked) return dualBlocked;
  const warnings = [];
  const f = fields || {};
  // ★ 결정 475 — 가림(*)이 남은 받는 분·연락처·주소는 직원 수동 제출도 받지 않는다(쓰기 0건 · 직원이 실제 값을 적으면 통과 — 막다른 길 아님).
  { const _masked = require('../utils/maskedText').maskedReject({ recipient: f.recipient, phone: f.phone, address: f.address });
    if (_masked) return { ok: false, code: _masked.code, field: _masked.field, error: _masked.error }; }
  const phoneDigits = digits(f.phone);
  const p8 = phoneDigits.slice(-8);
  if (phoneDigits.length < 10) {
    // phone8이 8자리 미만이면 검색·행배정·정원 키가 전부 어긋난다 → 접수 자체를 거부
    return { ok: false, error: `전화번호 자릿수가 이상합니다 (${phoneDigits.length}자리)` };
  }

  // ⓪-0 ★ 결정 348 — 고른 리뷰어 연결을 서버가 다시 확인한다(읽기만). 거절이면 이 줄은 쓰기 0.
  //   (동시진행 차단보다 뒤 · 리뷰어 등록/연결·원장 기록보다 앞 — 순서 계약은 종전 그대로)
  const linkCheck = await resolveReviewerLink(pool, reviewerLink, phoneDigits);
  if (!linkCheck.ok) return { ok: false, reason: linkCheck.reason, error: linkCheck.error, reviewerLinkApplied: (reviewerLink && reviewerLink.mode) || 'auto' };
  const link = linkCheck.link;

  // ⓪ 중복 접수 방지 — 재붙여넣기는 **예상되는 복구 동작**이다(결과 화면이 그렇게 안내하고,
  //    배치가 끊기면 무엇이 들어갔는지 모른다). 주문번호가 없는 건이 대부분이라 dedupKey가
  //    `osid:<uuid>` 폴백으로 매번 새 값이 되어 원장 자체로는 중복을 못 막는다.
  if (!force) {
    const dup = await externalDuplicateGuard(pool, { sheetId, tabName, gid, campaignId, phone: f.phone, orderNum: f.orderNum, warnings });
    if (dup) return dup;
  }

  // ⓪-1.5 재참여(재구매) 기간 제한 — **"같은 작업(탭)" 기준**(사용자 확정 2026-08-24). 위 24시간
  //     중복 체크는 사고 방지용이고, 이 기간 판정이 반복 참여 허용 여부의 단일 정책이다.
  //     이번에 문제된 사고(8/20 참여 → 4일 뒤 이 화면으로 같은 탭 재구매)는 캠페인 지정 없이
  //     등록될 때 ⓪-2가 통째로 비활성화되면서 통과됐다 — 그래서 여기서는 campaignId 유무와
  //     무관하게 항상 본다. 단일 출처 = utils/repurchaseGuard(리뷰어 셀프 참여와 공용).
  //     ★ 여기만 유일하게 확인 후 강제 통과(allowRepurchase)를 허용한다(관리자가 "다른 사람인데
  //     번호만 같다" 같은 사정을 판단해 넘길 수 있게 — 사용자 확정, 리뷰어 셀프 참여는 예외 없음).
  if (!allowRepurchase) {
    try {
      const { checkRepurchaseWindow, resolveCampaignRepurchaseDays } = require('../utils/repurchaseGuard');
      const effectiveRepurchaseDays = repurchaseDaysOverride === undefined
        ? await resolveCampaignRepurchaseDays(pool, campaignId)
        : repurchaseDaysOverride;
      const rw = await checkRepurchaseWindow(pool, {
        sheetId, tabName, campaignId, phone: f.phone, days: effectiveRepurchaseDays,
      });
      if (rw.blocked) {
        const dateStr = rw.availableFrom.toLocaleDateString('ko-KR', {
          timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', weekday: 'short',
        });
        return {
          ok: false, repurchaseBlocked: true, days: rw.days, availableFrom: rw.availableFrom,
          error: `이 작업은 최근 ${rw.days}일 안에 같은 연락처로 이미 참여한 이력이 있습니다 — ${dateStr} 이후 다시 가능합니다. 다른 사람인데 번호만 같다면 확인 후 강제로 등록할 수 있습니다.`,
        };
      }
    } catch (e) { warnings.push('재참여 기간 확인 실패(제출은 계속): ' + e.message); }
  } else {
    warnings.push('재참여 기간 제한을 넘겨 접수했습니다(관리자 확인됨)');
  }

  // ⓪-2 참여형이면 **원장 기록 전에** 확정할 기존 신청을 명시적으로 고른다 — 나중에 거절되면
  //     시트 행만 생기고 정원은 안 깎이는 어긋난 상태가 남는다.
  let selectedApplication = null;
  if (campaignId) {
    try {
      const selectedId = parseInt(targetApplicationId, 10);
      if (selectedId) {
        const { rows: selected } = await pool.query(
          `SELECT id, status, option_key FROM campaign_applications
            WHERE id = $1 AND campaign_id = $2 AND phone8 = $3`, [selectedId, campaignId, p8]);
        if (!selected.length || !['applied', 'expired', 'cancelled'].includes(selected[0].status)) {
          return { ok: false, reason: 'application_target_invalid', error: '선택한 참여 신청을 찾을 수 없거나 확정할 수 없는 상태입니다' };
        }
        selectedApplication = selected[0];
      } else {
        const { rows: existing } = await pool.query(
          `SELECT id FROM campaign_applications
            WHERE campaign_id = $1 AND phone8 = $2
              AND status IN ('applied', 'expired', 'cancelled') LIMIT 1`, [campaignId, p8]);
        if (existing.length) {
          return { ok: false, reason: 'application_selection_required',
            error: '기존 참여 신청이 있습니다. 확정할 신청을 선택해주세요' };
        }
      }
    } catch (e) { warnings.push('참여 이력 확인 실패(제출은 계속): ' + e.message); }
  }

  // ⓪-3 일 정원(오늘 몫) 게이트 — **원장 기록 전에** 본다(⓪-2 와 같은 이유: 뒤에서 거절하면
  //     시트 행만 생기고 정원은 안 깎이는 어긋난 상태가 남는다).
  //   ★★ **막지 않는다 — 확인만 받는다**(사용자 확정 2026-08-19 "나"안): 외부모집은 **이미 구매가
  //     끝난 건의 사후 등록**이라, 막으면 되돌릴 수 없는 구매가 시스템에 기록되지 않은 채 남는다
  //     (초과를 막는 것보다 기록이 비는 쪽이 훨씬 나쁘다). 확인은 '허가'가 아니라 '고지'다. 대신 `allowOverDaily` 없이 오면 초과 사실과 숫자를
  //     돌려주고, 담당자가 확인창에서 승인해 재전송하면 그대로 접수한다.
  //   ★ 종전에는 총 정원(`recruit_total`)만 봤고 일 정원은 **아예 보지 않아**, 오늘 몫이 찬 뒤에도
  //     아무 신호 없이 들어갔다(2026-08-19 실측: 정원 15인 두 공고에 각 +2, 확정 17).
  if (campaignId && !allowOverDaily) {
    const dq = await dailyRemainingForCampaign(pool, campaignId);
    if (dq && dq.remaining <= 0) {
      return {
        ok: false, overDaily: true, quota: dq,
        error: `오늘 모집인원(${dq.quota}명)이 이미 찼습니다 — 현재 ${dq.todayCount}명. 이미 구매가 끝난 건이므로 초과로 기록하려면 확인이 필요합니다`,
      };
    }
  }

  // ①-0 옵션 확정 — 화면 값 → 살아있는 홀드 → 공고에 옵션이 하나뿐이면 그것.
  //   (셋 다 아니면 배정 행의 기존 값을 되쓴다 — 아래 ② 뒤에서 처리)
  let resolvedOptKey = String(optionKey || '').trim();
  if (!resolvedOptKey && selectedApplication && selectedApplication.option_key) resolvedOptKey = selectedApplication.option_key;
  if (!resolvedOptKey && campaignId) {
    try {
      const { rows: h } = await pool.query(
        `SELECT option_key FROM campaign_applications
          WHERE campaign_id = $1 AND phone8 = $2 AND status = 'applied' AND expires_at > NOW()
          ORDER BY applied_at DESC LIMIT 1`, [campaignId, p8]);
      if (h.length && h[0].option_key) resolvedOptKey = h[0].option_key;
      if (!resolvedOptKey) {
        const { rows: o } = await pool.query(
          `SELECT opt_key FROM campaign_options WHERE campaign_id = $1 AND status = 'active'`, [campaignId]);
        if (o.length === 1) resolvedOptKey = o[0].opt_key;
        else if (o.length > 1) warnings.push(`옵션이 ${o.length}종이라 자동 선택하지 않았습니다 — 시트의 기존 옵션값을 유지합니다`);
      }
    } catch (e) { warnings.push('옵션 확인 실패(제출은 계속): ' + e.message); }
  }
  // ★★ 134 복합 작업: 고른 단위가 "옵션 없는 상품"이면 그 키는 상품명이라 시트 옵션 칸에 쓰지 않는다
  //   (리뷰어 제출 경로 submit.routes 와 같은 규율 — 8/3 상품명이 리뷰옵션 칸을 덮은 사고 재현 방지).
  //   빈 값 = "안 고름" = 배정 행의 기존 옵션값을 되쓴다(칸을 지우지 않는다).
  //   ★ 조회 실패는 종전 동작(그대로 사용) — fail-open.
  /* ★ 138 선택 상품 — 옵션 칸을 비우는 위 규율은 그대로 두고, 그 상품명을 **별개의 「상품」 칸**으로
     흘려보낸다(리뷰어 제출 경로와 같은 규율). 같은 왕복에서 읽으므로 쿼리 순증 0. */
  let resolvedProduct = '';
  const optionLookupCampaign = campaignId || optionCampaignId || null;
  if (resolvedOptKey && optionLookupCampaign) {
    try {
      const { rows: u } = await pool.query(
        `SELECT unit_kind, product_name FROM campaign_options WHERE campaign_id = $1 AND opt_key = $2 LIMIT 1`,
        [optionLookupCampaign, resolvedOptKey]);
      if (u.length) {
        resolvedProduct = String(u[0].product_name || '');
        if (String(u[0].unit_kind || '') === 'product') resolvedOptKey = '';
      } else if (!campaignId) {
        // ★ 작업보드 경로: 그 공고에 없는 이름은 쓰지 않는다(옵션 칸에 엉뚱한 값이 남지 않게 — 종전처럼 비움).
        resolvedOptKey = '';
      }
    } catch (_) { /* fail-open: 종전 동작 */ }
  }

  // ① 리뷰어 등록·연결 (실패해도 주문 접수는 계속 — 카톡으로 이미 약속된 구매다)
  let reviewerInfo = { registered: false, linkedOwner: null, ownerPhone8: null, warnings: [] };
  try { reviewerInfo = await ensureExternalReviewer(f, { link }); }
  catch (e) { warnings.push('리뷰어 등록 중 오류(제출은 계속): ' + e.message); }
  warnings.push(...reviewerInfo.warnings);

  // ② 원장 기록 — 리뷰어 직접 제출과 동일 경로
  const orderData = {
    orderer: f.recipient || '', recipient: f.recipient || '', userId: f.userId || '',
    phone: f.phone || '', address: f.address || '',
    bank: f.bank || '', account: f.account || '', depositor: f.depositor || '',
    price: f.price == null ? '' : String(f.price),
    // ★ 빈 값 금지 — 매퍼가 날짜 칸에 ''를 쓰면 로스터의 구매일자가 지워진다(위 주석 참조)
    dateStr: todayKstDateStr(), orderNum: f.orderNum || '',
    memo: `외부모집 수동제출${adminName ? ' · ' + adminName : ''}`,
    selectedOptKey: resolvedOptKey || '',
    selectedProduct: resolvedProduct || '',   // ★ 138 — 고른 상품은 「상품」 칸으로(옵션 칸과 별개)
  };
  let queuedWorkboardApply = false;
  try {
    const target = await require('./workboardQueueApply.service').resolveQueuedWorkboardTarget({ sheetId, tabName });
    queuedWorkboardApply = !!target.enabled;
  } catch (e) {
    logger.warn(`[manual-order] 작업보드 큐 대상 판정 실패 — 기존 경로 유지: ${e.message}`);
  }
  /* ★ 결정 213: 무시트 작업표는 **리뷰어 제출과 같은 길**로 줄을 고른다 — 원장이 옛 시트 방식으로
     "다음 빈 줄"을 먼저 잡으면(sheet_row_claims) 고른 상품과 상관없이 줄이 정해져, 5번 상품 주문이
     1번 상품 이름이 적힌 줄에 들어가고 그 이름이 그대로 남는다(e2e 실측). 원장은 시트 미러를 건너뛰고
     작업표 기록이 상품을 보고 빈 줄을 고른다(submit.routes 의 skipSheetMirrorForWrite 와 같은 판정).
     ★ 판정 실패 = 종전 경로(fail-open). */
  let isSl = queuedWorkboardApply;
  if (!queuedWorkboardApply) {
    try { isSl = await require('../utils/sheetlessScope').isSheetless(require('../db/pool'), sheetId, tabName); }
    catch (_) { isSl = false; }
  }
  const ledger = await createOrderLedgerEntry({
    sheetId, tabName, gid, orderData,
    slotRowNumber: null,
    loginPhone8: p8, loginName: f.recipient || '',
    skipSheetMirror: queuedWorkboardApply || isSl,
    deferSheetlessApply: queuedWorkboardApply,
    // 작업표의 정원 밖 완성 행 허용은 이 출처가 DB에 확정돼야만 가능하다.
    // 사후 best-effort UPDATE로 두면 일시 오류 때 정상 외부모집 건이 빈 슬롯 취급된다.
    source: SOURCE_EXTERNAL,
    // 신규 신청 행을 우리가 직접 만들어 확정하므로 홀드 문맥은 넘기지 않는다(이중 확정 방지)
  });

  // ★ C′: 옵션 칸 보호는 쓰기 시점(syncQueue blank-only 필터)이 담당한다. 시트에 적힌 값을
  //   원장(selected_opt_key)이나 신청(option_key)으로 역주입하지 않는다 —
  //   관리자 작업지시값이 "리뷰어가 고른 옵션"으로 굳어 정원·CS·정산이 오독한다.
  //   (역주입은 리뷰어 제출 경로와도 갈려 "수동제출만 다르게 동작"하는 드리프트를 만든다.)

  // ③ 참여형이면 정원 차감
  let application = null;
  if (campaignId) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const r = await confirmExternalApplication(client, {
        campaignId, name: f.recipient || '', phone: f.phone || '', phone8: p8,
        optionKey: resolvedOptKey, orderSubmissionId: ledger.orderSubmissionId, allowOverCapacity,
        targetApplicationId,
        sheetId, gid: ledger.tabGid || gid || '', tabName,
      });
      if (r.ok) {
        await client.query('COMMIT');
        application = r;
        if (r.overCapacity) warnings.push(`총 모집 ${r.capacityTotal}건을 넘어 ${r.capacityUsed + 1}번째 주문으로 기록했습니다`);
        if (r.capacityUnknown) warnings.push('주문 원장 총량을 확인하지 못했지만 이미 구매된 건이라 기록했습니다');
      }
      else { await client.query('ROLLBACK'); warnings.push(r.skipped ? '참여형 공고가 아니라 정원 차감은 건너뜁니다' : ('정원 반영 실패: ' + r.error)); }
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
      warnings.push('정원 반영 중 오류(주문은 접수됨): ' + e.message);
    } finally { client.release(); }
  }

  // ④ 반영 — 무시트 탭은 작업표에 바로 기록(큐 미경유) · 작업보드 큐 대상은 workboard_apply · 시트 기반 탭은 기록 안 함(결정 274)
  //   ★ 판정은 `sheetlessScope` 단일 출처. 실패 시 종전 경로(fail-open) — 큐 실행부가 최종 방어.
  let queued = false;
  let sheetlessDone = null;
  // resolveQueuedWorkboardTarget가 이미 sheetless+승인+연결을 확인한 새 경로는 두 번째 조회에
  // 의존하지 않는다. 이 조회가 일시 실패해도 주문이 큐 없이 pending으로 고립되면 안 된다.
  // (무시트 판정 isSl 은 원장 기록 전에 한 번만 한다 — 결정 213)
  if (queuedWorkboardApply) {
    try {
      await enqueue('workboard_apply', {
        sheetId, tabName, tabGid: ledger.tabGid || gid || '', orderSubmissionId: ledger.orderSubmissionId,
        loginPhone8: p8, loginName: f.recipient || '',
      });
      await markOrderQueued(ledger.orderSubmissionId);
      queued = true;
      try { require('../jobs/queuePump').kickQueuePump(); } catch (_) {}
    } catch (e) {
      await markOrderMirrorFailed(ledger.orderSubmissionId, e);
      warnings.push('작업보드 반영 예약 실패: ' + e.message);
    }
  } else if (isSl) {
    /* 외부모집은 원장 출처가 admin_external이고 수취인·연락처가 확정된 경우에만 작업표 서비스가
       정원 밖의 완성 행을 허용한다. 그래서 sheetRow가 없어도 호출해야 하며, 일반 경로에는 이
       서비스가 호출되지 않는다. */
    try {
      sheetlessDone = await require('./sheetlessOrder.service').writeOrderToWorktable({
        sheetId, tabName, tabGid: ledger.tabGid || gid || '',
        sheetRow: ledger.sheetRow, orderData, orderSubmissionId: ledger.orderSubmissionId,
        loginPhone8: p8, loginName: f.recipient || '',
      });
    } catch (e) { sheetlessDone = { ok: false, reason: 'exception', message: e.message }; }
    if (!sheetlessDone.ok) {
      // ★ 원장은 시트 미러를 건너뛰어 'written' 으로 시작한다 — 실패 상태를 남겨야 자동복구가 다시 쓴다(리뷰어 제출과 같은 처리).
      try { await markOrderMirrorFailed(ledger.orderSubmissionId, sheetlessDone.message || sheetlessDone.reason); }
      catch (statusErr) { logger.error(`[manual-order] 작업표 실패상태 저장 실패(원장 저장은 완료): ${statusErr.message}`); }
      warnings.push('작업표 기록 실패(자동복구 대상): ' + (sheetlessDone.message || sheetlessDone.reason));
    }
  }
  if (ledger.sheetRow && !sheetlessDone && !queuedWorkboardApply) {
    /* ★★ 결정 274 — 시트 기반 탭에는 시트 반영 큐(order_append)를 넣지 않는다(실행부 삭제 · 넣어도 영영 대기).
       주문 원장은 저장됐다 — 실패 상태로 남기고 경고로 알린다(리뷰어 제출 경로와 같은 처리). */
    try { await markOrderMirrorFailed(ledger.orderSubmissionId, 'sheet_tab_retired: 시트 기반 작업이라 작업보드에 자동 기록되지 않음(결정 274)'); }
    catch (statusErr) { logger.error(`[manual-order] 시트 탭 실패상태 저장 실패(원장 저장은 완료): ${statusErr.message}`); }
    warnings.push('시트 기반 작업이라 작업보드에 자동으로 적히지 않습니다 — 주문은 저장됐고 담당자 확인이 필요합니다');
  } else if (!ledger.sheetRow && !sheetlessDone && !queuedWorkboardApply) {
    warnings.push('빈 행을 찾지 못해 보류 — 시트 기반 작업이라 자동으로 적히지 않습니다(담당자 확인)');
  }

  logger.info(`[manual-order] 외부제출 tab=${tabName} name=${f.recipient} osid=${ledger.orderSubmissionId}`
    + (application ? ` app=${application.applicationId}` : '') + ` by=${adminName || '?'}`);
  // ★ 결정 242 — 공고 참여로 묶이지 않은 바로 구매면 응답 뒤에 규칙 위반을 판정해 표시만 남긴다(막지 않음).
  if (!application) require('./directPurchaseRules.service').judgeLater(ledger.orderSubmissionId, 'manual');

  let captureSession = null;
  try {
    captureSession = await purchaseSessions.issueForOrder({
      orderSubmissionId: ledger.orderSubmissionId,
      captureSheetId: sheetId,
      captureTabName: tabName,
      source: SOURCE_EXTERNAL,
    });
  } catch (e) {
    warnings.push('구매캡처 제출 세션 발급 실패: ' + e.message);
  }

  return {
    ok: true,
    orderSubmissionId: ledger.orderSubmissionId,
    captureSession,
    sheetRow: ledger.sheetRow || null,
    queued,
    reviewerRegistered: reviewerInfo.registered,
    linkedOwner: reviewerInfo.linkedOwner,
    linkedReviewer: reviewerInfo.linkedReviewer || null,   // ★ 결정 348: 기존 고르기 · 본인 건으로 연결한 리뷰어 이름
    reviewerLinkApplied: link.mode,                       // ★ 결정 348: 서버가 실제로 적용한 연결 방식(없으면 = 옛 서버 → 화면이 경고)
    applicationId: application ? application.applicationId : null,
    quotaCounted: !!application,
    worktableRow: worktableRowOf(sheetlessDone),   // ★ 결정 345 ⑦: 무시트 작업표에 바로 적힌 줄 번호(화면이 '자동복구 대기'로 잘못 말하지 않게)
    warnings,
  };
}

/** 결정 345 ⑦ — 무시트 작업표 기록 결과 → 화면에 보여 줄 줄 번호(적히지 않았으면 null).
 *  같은 구매가 이미 그 줄에 있으면(duplicate_row) 그 줄 번호 · 삭제·취소로 안 적힌 건·실패는 null(종전 문구). */
function worktableRowOf(done) {
  if (!done || !done.ok) return null;
  if (done.written === false && done.reason !== 'duplicate_row') return null;
  const n = Number(done.seq);
  return Number.isFinite(n) && n > 0 ? n : null;
}

module.exports = {
  tabOptionChoices,
  submitExternalOrder,
  manualDualBlock,
  externalDuplicateGuard,
  worktableRowOf,
  dailyRemainingForCampaign,
  ensureExternalReviewer,
  resolveReviewerLink,
  searchReviewersForLink,
  confirmExternalApplication,
  todayKstDateStr,
  existingOptionKeyAt,
  SOURCE_EXTERNAL,
};
