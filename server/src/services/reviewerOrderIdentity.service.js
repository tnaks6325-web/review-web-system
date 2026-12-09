const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const pool = require('../db/pool');
const cards = require('./reviewerIdentityCards.service');
const { syncCardsAfterWrite } = cards;
const { addressSame, addressHeuristic, normAddress, isOwnerPhoneRecipient, isMaskedOwnerPhone } = require('./identity.service');
const { logger } = require('../utils/logger');

const maskedText = require('../utils/maskedText');   // 결정 475 — 가림 글자 판정 단일 출처
// 「별표 자리 맞추기」 정렬용 넓은 글자 집합(옛 판정 보존). ★ 제출·저장을 막는 판정에는 maskedText.hasMask 를 쓴다.
const MASK_RE = maskedText.LOOSE_CHAR_RE;
const MASK_RUN_RE = maskedText.LOOSE_RUN_RE;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PURPOSE_EXTRACT = 'reviewer_capture_extract';
const PURPOSE_MATCH_REVIEW = 'reviewer_identity_review';
const PURPOSE_APPROVAL = 'reviewer_identity_approval';
const PURPOSE_DELIVERY_MEMO = 'reviewer_capture_delivery_memo';
const PURPOSE_SECOND_CAPTURE = 'reviewer_capture_second';
const DELIVERY_MEMO_MAX = 200;

class ReviewerOrderIdentityError extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message);
    this.code = code;
    this.status = status;
    Object.assign(this, extra);
  }
}

function isEnabled() {
  return process.env.REVIEWER_CAPTURE_IDENTITY_ENABLED === 'true';
}

function digits(value) { return String(value || '').replace(/\D/g, ''); }
function phone8(value) { const d = digits(value); return d.length >= 8 ? d.slice(-8) : d; }
function cleanName(value) { return String(value || '').replace(/\s+/g, '').trim(); }
function cleanShoppingId(value) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200);
}
function asSubs(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') { try { return asSubs(JSON.parse(value)); } catch (_) { return []; } }
  return [];
}
function stableHash(value) {
  return crypto.createHash('sha256').update(String(value == null ? '' : value)).digest('hex');
}
function fieldsObject(value = {}) {
  return {
    recipient: String(value.recipient || '').trim(),
    phone: String(value.phone || '').trim(),
    address: String(value.address || '').trim(),
    orderNumber: String(value.orderNumber || value.orderNum || '').trim(),
    price: String(value.price || '').trim(),
    orderer: String(value.orderer || '').trim(),
    store: String(value.store || '').trim(),
  };
}
function fieldsHash(value) { return stableHash(JSON.stringify(fieldsObject(value))); }
function submissionIdentityHash(value = {}) {
  return stableHash(JSON.stringify({
    recipient: String(value.recipient || '').trim(),
    phone: String(value.phone || '').trim(),
    address: String(value.address || '').trim(),
  }));
}
function profileHash(identity) {
  const base = {
    identityKey: identity.identityKey,
    name: cleanName(identity.name),
    phone8: phone8(identity.phone),
    address: normAddress(identity.address),
  };
  // 결정 226 — 추가 배송지도 승인 근거이므로 승인 증명에 묶는다(그 사이 정리를 되돌려 주소가 없어지면 다시 확인 · Codex P2).
  //   추가 배송지가 없는 명의는 종전과 같은 해시(배포 순간 진행 중 승인을 깨지 않는다).
  const extras = Array.isArray(identity.deliveryAddresses) ? identity.deliveryAddresses : [];
  if (extras.length) base.deliveryAddresses = extras.map((a) => `${cleanName(a.recipient)}|${normAddress(a.address)}`).sort();
  return stableHash(JSON.stringify(base));
}
function hashImageBase64(base64) {
  const clean = String(base64 || '').replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
  return stableHash(clean);
}

function signScoped(payload, expiresIn) {
  return jwt.sign(payload, process.env.JWT_SECRET, {
    issuer: 'review-web-system', audience: 'reviewer-order-identity', expiresIn,
  });
}
function verifyScoped(token, purpose) {
  let payload;
  try {
    payload = jwt.verify(String(token || ''), process.env.JWT_SECRET, {
      issuer: 'review-web-system', audience: 'reviewer-order-identity',
    });
  } catch (err) {
    throw new ReviewerOrderIdentityError('IDENTITY_TOKEN_INVALID', err.name === 'TokenExpiredError'
      ? '명의 확인 시간이 만료되었습니다. 캡처를 다시 확인해주세요.'
      : '유효하지 않은 명의 확인 정보입니다.', 401);
  }
  if (!payload || payload.purpose !== purpose) {
    throw new ReviewerOrderIdentityError('IDENTITY_TOKEN_INVALID', '명의 확인 단계가 올바르지 않습니다.', 401);
  }
  return payload;
}

/** 명의 승인 서명에 묶인 첫 장 판독 지문(imageHash). 서명이 없거나 틀리면 ''(= 대조할 수 없음 · 던지지 않는다). 결제금액 부품이 지금 캡처의 것인지 가릴 때만 쓴다. */
function readApprovalImageHash(token) {
  try { return String(verifyScoped(token, PURPOSE_APPROVAL).imageHash || ''); } catch (_) { return ''; }
}

function issueExtractionProof({ imageHash, extracted, ok, errorCode = '' }) {
  const normalized = fieldsObject(extracted);
  const token = signScoped({
    purpose: PURPOSE_EXTRACT,
    imageHash: String(imageHash || ''),
    fieldsHash: fieldsHash(normalized),
    extractOk: !!ok,
    errorCode: String(errorCode || '').slice(0, 80),
  }, '15m');
  return { extractToken: token, imageHash: String(imageHash || ''), extractedFieldsHash: fieldsHash(normalized) };
}
/* 결정 245 — 캡처에서 AI 가 읽은 배송메세지를 서버 서명에 담아 돌려준다. 제출 때 이 서명에서만 글을 꺼내므로
   화면에서 글을 바꿔 보내도 원장에는 AI 가 읽은 글만 남는다. 명의 확인 검사(fieldsObject)와는 별개라
   새로고침하지 않은 옛 화면(서명 없음)도 막지 않는다 — 그 주문은 배송메세지가 빈칸으로 남을 뿐이다. */
function cleanDeliveryMemo(value) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, DELIVERY_MEMO_MAX);
}
/* ★ 서명은 **그 캡처에서 함께 읽은 주문번호**에 묶는다(Codex P2) — 다른 캡처의 서명을 다른 주문 제출에 붙이면
   주문번호가 달라 버려진다. 주문번호를 못 읽은 캡처는 서명을 내지 않는다(묶을 데가 없다 → 빈칸). */
const orderNoKey = (v) => String(v == null ? '' : v).replace(/[^0-9A-Za-z]/g, '').toUpperCase();
function issueDeliveryMemoProof(memo, orderNumber) {
  const text = cleanDeliveryMemo(memo);
  const order = orderNoKey(orderNumber);
  if (!text || !order) return '';
  return signScoped({ purpose: PURPOSE_DELIVERY_MEMO, memo: text, order }, '12h');
}
/** 서명이 없거나 틀리거나 만료됐거나 제출한 주문번호와 다르면 '' — 어떤 경우에도 제출을 막지 않는다(fail-open: 기록만 빈다). */
function readDeliveryMemoProof(token, orderNumber) {
  if (!token) return '';
  try {
    const p = verifyScoped(token, PURPOSE_DELIVERY_MEMO);
    const order = orderNoKey(orderNumber);
    if (!p.order || !order || p.order !== order) return '';
    return cleanDeliveryMemo(p.memo);
  } catch (_) { return ''; }
}
/* 결정 300 — 구매캡처 두 번째 장을 서버가 실제로 받아 판독했다는 서명(배송메세지를 읽었든 못 읽었든).
   필수 배송메세지가 확인되지 않은 주문의 「직원 확인 요청」은 이 서명이 있을 때만 받는다 — 화면 값(플래그)만으로는 못 건너뛴다.
   배송메세지 서명과 같은 규율: 그 장을 판독할 때 묶은 주문번호와 제출한 주문번호가 같아야 한다. */
function issueSecondCaptureProof(orderNumber, imageHash) {
  const order = orderNoKey(orderNumber);
  if (!order) return '';
  return signScoped({ purpose: PURPOSE_SECOND_CAPTURE, order, imageHash: String(imageHash || '') }, '12h');
}
/** 서명이 맞고 주문번호가 같으면 true. 없거나 틀리거나 만료면 false.
 *  firstImageHash(첫 장 지문 — 명의 승인 서명에서 꺼낸 값)를 주면 두 번째 장이 **같은 사진**일 때도 false (Codex P2 — 같은 캡처 두 장으로 건너뛰기). */
function readSecondCaptureProof(token, orderNumber, { firstImageHash = '' } = {}) {
  if (!token) return false;
  try {
    const p = verifyScoped(token, PURPOSE_SECOND_CAPTURE);
    const order = orderNoKey(orderNumber);
    if (!(p.order && order && p.order === order)) return false;
    if (firstImageHash && p.imageHash && String(p.imageHash) === String(firstImageHash)) return false;
    return true;
  } catch (_) { return false; }
}
function verifyExtractionProof(token, extracted) {
  const p = verifyScoped(token, PURPOSE_EXTRACT);
  if (p.fieldsHash !== fieldsHash(extracted)) {
    throw new ReviewerOrderIdentityError('EXTRACT_FIELDS_TAMPERED', 'AI 추출 결과가 변경되었습니다. 캡처를 다시 분석해주세요.', 409);
  }
  return p;
}

const _cardMissWarned = new Set();
function legacyIdentityKey(name, phone, index) {
  return `sub:${stableHash(`${cleanName(name)}|${phone8(phone)}|${Number(index)}`).slice(0, 24)}`;
}

async function loadOwnerProfile(ownerReviewerId, db = pool) {
  if (!UUID_RE.test(String(ownerReviewerId || ''))) throw new ReviewerOrderIdentityError('REVIEWER_AUTH_INVALID', '리뷰어 소유자 정보가 올바르지 않습니다.', 401);
  const { rows } = await db.query(
    `SELECT id, name, phone, phone8, address, bank_name, bank_account, account_holder,
            sub_accounts, shopping_id, reviewer_no
       FROM reviewers WHERE id = $1 LIMIT 1`, [ownerReviewerId]
  );
  if (rows.length !== 1) throw new ReviewerOrderIdentityError('REVIEWER_NOT_FOUND', '등록된 리뷰어 정보를 찾을 수 없습니다.', 404);
  const owner = rows[0];
  owner.sub_accounts = asSubs(owner.sub_accounts);
  let coded = [];
  try {
    coded = (await db.query(
      `SELECT id, member_no, current_name, current_phone, current_phone8, shopping_id
         FROM reviewer_identities
        WHERE owner_reviewer_id = $1 AND status = 'active'
        ORDER BY member_no`, [owner.id]
    )).rows;
  } catch (err) {
    if (!err || !['42P01', '42703'].includes(err.code)) throw err;
  }
  const byMember = new Map(coded.map((row) => [Number(row.member_no), row]));
  // ★ 조각 3-1(결정 178): 타계정의 이름표를 "칸 순번"이 아니라 **카드 번호**로 — 칸을 지우거나 순서를 바꿔도
  //   과거 구매 기록과의 짝이 끊기지 않는다. 짝이 확실한 칸만 카드 번호, 나머지는 옛 이름표(막지 않는다).
  let cardByIndex = new Map();
  let mergedByIndex = new Map();
  let selfCardId = null;   // 결정 221 — 본인도 카드 번호를 가진다(참여 기록의 카드 번호로 고르기 위해)
  if (cards.cardKeysEnabled()) {
    try {
      const active = await cards.loadActiveCards(db, owner.id);
      if (active) {
        const selfCards = active.filter((c) => c.kind === 'self' && c.status === 'active');
        if (selfCards.length === 1) selfCardId = String(selfCards[0].id);
        const mapped = cards.mapSubsToCards(owner, active);
        cardByIndex = mapped.byIndex;
        mergedByIndex = mapped.merged || new Map();
        const lagging = mapped.misses.filter((m) => m.reason === 'no_card' || m.reason === 'ambiguous_card');
        if (lagging.length && !_cardMissWarned.has(String(owner.id)) && _cardMissWarned.size < 500) {
          _cardMissWarned.add(String(owner.id));
          logger.warn(`[identity-cards] 카드 짝 못 찾음 → 옛 이름표 사용 owner=${owner.id} ${lagging.map((m) => `${m.index}:${m.reason}`).join(',')}`);
        }
      }
    } catch (err) {
      logger.warn(`[identity-cards] 카드 조회 실패 → 옛 이름표 사용: ${err.code || ''} ${err.message}`);
      cardByIndex = new Map();
    }
  }
  const identities = [];
  const selfCode = byMember.get(0);
  identities.push({
    identityKey: selfCode ? `identity:${selfCode.id}` : 'self',
    // ★ identityKey 는 그대로 둔다(승인 토큰·과거 주문 해시가 여기에 묶여 있다). 카드 번호는 따로 싣는다.
    cardId: selfCardId,
    participantIdentityId: selfCode && selfCode.id || null,
    memberNo: 0,
    type: 'self',
    name: selfCode && selfCode.current_name || owner.name || '',
    phone: selfCode && selfCode.current_phone || owner.phone || '',
    phone8: selfCode && selfCode.current_phone8 || owner.phone8 || phone8(owner.phone),
    address: owner.address || '',
    shoppingId: selfCode && selfCode.shopping_id || owner.shopping_id || '',
    bankName: owner.bank_name || '',
    bankAccount: owner.bank_account || '',
    accountHolder: owner.account_holder || '',
  });
  owner.sub_accounts.forEach((sub, index) => {
    const memberNo = index + 1;
    const code = byMember.get(memberNo);
    const legacyKey = legacyIdentityKey(sub.name, sub.phone, index);
    const cardId = cardByIndex.get(index) || null;
    identities.push({
      identityKey: code ? `identity:${code.id}` : (cardId ? `card:${cardId}` : legacyKey),
      legacyIdentityKey: legacyKey,
      cardId,
      // 조각 4: 담당자가 다른 명의로 합친 칸 — 목록에서 빼지 않는다(내정보가 순서로 짝짓는다). 참여 명의 고르기만 숨긴다.
      merged: mergedByIndex.has(index),
      mergedInto: mergedByIndex.get(index) || null,   // 결정 221 — 합쳐 들어간 카드 번호(접기 근거)
      participantIdentityId: code && code.id || null,
      memberNo,
      subIndex: index,
      type: 'sub',
      name: code && code.current_name || sub.name || '',
      phone: code && code.current_phone || sub.phone || '',
      phone8: code && code.current_phone8 || phone8(sub.phone),
      address: sub.address || '',
      shoppingId: code && code.shopping_id || sub.shoppingId || sub.shopping_id || '',
      bankName: sub.bankName || sub.bank_name || '',
      bankAccount: sub.bankAccount || sub.bank_account || '',
      accountHolder: sub.accountHolder || sub.account_holder || '',
    });
  });
  // 결정 226 — 같은 번호 타계정을 합치며 남긴 본계정 추가 배송지. 본계정 명의에만 붙는다(타계정 참여에는 섞지 않는다 · 181 ④).
  //   표가 없거나 조회가 실패하면 빈 목록(종전 동작).
  identities[0].deliveryAddresses = await require('./reviewerIdentityFold.service').loadDeliveryAddresses(db, owner.id);
  return { owner, identities };
}

function publicIdentity(identity, { includeBank = false } = {}) {
  const result = {
    identityKey: identity.identityKey,
    type: identity.type,
    merged: !!identity.merged,
    name: identity.name,
    phone: identity.phone,
    address: identity.address,
    shoppingId: identity.shoppingId || '',
  };
  if (includeBank) {
    result.bankName = identity.bankName || '';
    result.bankAccount = identity.bankAccount || '';
    result.accountHolder = identity.accountHolder || '';
  }
  return result;
}

function orderInfoSuggestionId({ recipient, phone, address }) {
  return stableHash(JSON.stringify({
    recipient: cleanName(recipient).toLowerCase(),
    phone: digits(phone),
    address: normAddress(address),
  }));
}

/**
 * 현재 참여 명의가 과거에 실제 제출한 수취인·연락처·주소 조합을 최대 3개 반환한다.
 *
 * 명의 검증을 통과하며 원장에 고정된 소유자 UUID+참여 명의 해시를 우선 사용한다.
 * 그 값이 없는 과거 주문은 소유자/참여자 UUID가 신청행에 모두 고정된 경우만 허용한다.
 * 전화번호만 남은 레거시 주문은 번호 재할당 시 타인의 주소가 노출될 수 있어 제외한다.
 */
async function loadOrderInfoSuggestions(context, db = pool) {
  const selectedIdentityHash = context?.selected?.identityKey
    ? stableHash(context.selected.identityKey)
    : '';
  // ★ 조각 3-1: 카드 번호로 옮기기 전의 과거 주문은 옛 이름표로 묶여 있다 — 둘 다 본다.
  const identityHashes = [selectedIdentityHash];
  const legacy = context?.selected?.legacyIdentityKey;
  if (selectedIdentityHash && legacy && legacy !== context.selected.identityKey) identityHashes.push(stableHash(legacy));
  const participantIdentityId = UUID_RE.test(String(context?.selected?.participantIdentityId || ''))
    ? context.selected.participantIdentityId
    : null;
  if (!UUID_RE.test(String(context?.owner?.id || '')) || !selectedIdentityHash) return [];

  const { rows } = await db.query(
    `WITH eligible_orders AS (
       SELECT os.id
         FROM order_submissions os
        WHERE os.owner_reviewer_id = $1::uuid
          AND os.participant_identity_key_hash = ANY($2::text[])
       UNION
       SELECT os.id
         FROM campaign_applications ca
         JOIN order_submissions os ON os.campaign_application_id = ca.id
        WHERE $3::uuid IS NOT NULL
          AND ca.owner_reviewer_id = $1::uuid
          AND ca.participant_identity_id = $3::uuid
     ), scoped AS (
       SELECT os.recipient, os.phone, os.address, os.submitted_at,
              LOWER(REGEXP_REPLACE(BTRIM(os.recipient), '\\s+', '', 'g')) AS recipient_key,
              REGEXP_REPLACE(os.phone, '\\D', '', 'g') AS phone_key,
              LOWER(BTRIM(REGEXP_REPLACE(
                TRANSLATE(BTRIM(os.address), '()[],./·', '        '), '\\s+', ' ', 'g'
              ))) AS address_key
         FROM eligible_orders eo
         JOIN order_submissions os ON os.id = eo.id
        WHERE os.deleted_at IS NULL
          AND os.source = 'order_submit'
          AND os.submitted_at >= NOW() - INTERVAL '365 days'
          AND NULLIF(BTRIM(os.recipient), '') IS NOT NULL
          AND LENGTH(REGEXP_REPLACE(COALESCE(os.phone, ''), '\\D', '', 'g')) BETWEEN 10 AND 11
          AND NULLIF(BTRIM(os.address), '') IS NOT NULL
          AND os.recipient !~ '${maskedText.LOOSE_SQL_CLASS}'
          AND os.address !~ '${maskedText.LOOSE_SQL_CLASS}'
     ), grouped AS (
       SELECT recipient_key, phone_key, address_key,
              COUNT(*)::int AS use_count,
              MAX(submitted_at) AS last_used_at,
              (ARRAY_AGG(recipient ORDER BY submitted_at DESC))[1] AS recipient,
              (ARRAY_AGG(phone ORDER BY submitted_at DESC))[1] AS phone,
              (ARRAY_AGG(address ORDER BY submitted_at DESC))[1] AS address
         FROM scoped
        GROUP BY recipient_key, phone_key, address_key
     )
     SELECT recipient, phone, address, use_count, last_used_at
       FROM grouped
      ORDER BY use_count DESC, last_used_at DESC
      LIMIT 3`,
    [context.owner.id, identityHashes, participantIdentityId]
  );
  return rows.map((row) => ({
    id: orderInfoSuggestionId(row),
    recipient: String(row.recipient || '').trim(),
    phone: String(row.phone || '').trim(),
    address: String(row.address || '').trim(),
    useCount: Number(row.use_count) || 1,
    lastUsedAt: row.last_used_at || null,
  }));
}

async function getSecureProfile(ownerReviewerId) {
  const { owner, identities } = await loadOwnerProfile(ownerReviewerId);
  return {
    ok: true,
    profile: {
      name: owner.name || '', phone: owner.phone || '', address: owner.address || '',
      bankName: owner.bank_name || '', bankAccount: owner.bank_account || '', accountHolder: owner.account_holder || '',
      identities: identities.map((identity) => publicIdentity(identity, { includeBank: true })),
    },
  };
}

async function saveShoppingId(ownerReviewerId, identityKey, shoppingId) {
  const value = cleanShoppingId(shoppingId);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // ★ 조각 2-2(결정 177): 읽기 전에 소유자 행을 잠근다 — 내정보 저장과 동시에 오면 한쪽이 사라졌다.
    if (UUID_RE.test(String(ownerReviewerId || ''))) {
      await client.query('SELECT 1 FROM reviewers WHERE id = $1 FOR NO KEY UPDATE', [ownerReviewerId]);
    }
    const { owner, identities } = await loadOwnerProfile(ownerReviewerId, client);
    // 새로고침 전 화면은 옛 이름표를 보낼 수 있다 — 옛 이름표로도 찾는다(조각 3-1).
    const wanted = String(identityKey || '');
    let matches = identities.filter((item) => item.identityKey === wanted);
    if (!matches.length && wanted) matches = identities.filter((item) => item.legacyIdentityKey === wanted);
    if (matches.length !== 1) throw new ReviewerOrderIdentityError('IDENTITY_NOT_FOUND', '저장할 명의를 찾을 수 없습니다.', 404);
    const selected = matches[0];
    if (selected.type === 'self') {
      await client.query('UPDATE reviewers SET shopping_id = $2 WHERE id = $1', [owner.id, value]);
    } else {
      const subs = asSubs(owner.sub_accounts);
      if (!subs[selected.subIndex]) throw new ReviewerOrderIdentityError('IDENTITY_CHANGED', '타계정 정보가 변경되었습니다. 화면을 새로고침해주세요.', 409);
      if (cleanName(subs[selected.subIndex].name) !== cleanName(selected.name)
          || phone8(subs[selected.subIndex].phone) !== phone8(selected.phone)) {
        throw new ReviewerOrderIdentityError('IDENTITY_CHANGED', '타계정 정보가 변경되었습니다. 화면을 새로고침해주세요.', 409);
      }
      subs[selected.subIndex] = { ...subs[selected.subIndex], shoppingId: value };
      await client.query('UPDATE reviewers SET sub_accounts = $2::jsonb WHERE id = $1', [owner.id, JSON.stringify(subs)]);
    }
    await syncCardsAfterWrite(client, owner.id, { source: 'shopping_id' });
    if (selected.participantIdentityId) {
      await client.query(
        'UPDATE reviewer_identities SET shopping_id = $2, updated_at = NOW() WHERE id = $1 AND owner_reviewer_id = $3',
        [selected.participantIdentityId, value, owner.id]
      );
    }
    await client.query('COMMIT');
    return { ok: true, identityKey: selected.identityKey, shoppingId: value };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    throw err;
  } finally { client.release(); }
}

function cleanAddress(value) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * 참여 직전 빈 주소 한 번 받기 (조각 5 · 결정 기록 181).
 * ★ 빈 칸일 때만 채운다 — 이미 있는 주소는 절대 덮지 않는다(이 경로는 "고치기"가 아니라 "처음 넣기").
 *   이미 있으면 저장하지 않고 filled:false 로 지금 주소를 돌려준다(화면은 그대로 참여를 이어간다).
 * ★ saveShoppingId 와 같은 규율: 읽기 전에 소유자 행을 잠그고, 저장 뒤 같은 트랜잭션에서 카드를 맞춘다.
 */
async function saveIdentityAddress(ownerReviewerId, identityKey, address) {
  const value = cleanAddress(address);
  if (value.length < 5 || value.length > 300) {
    throw new ReviewerOrderIdentityError('ADDRESS_INVALID', '배송 주소를 확인해주세요 (5~300자).', 400);
  }
  // 쇼핑몰이 가린(*) 주소는 명의 주소로 굳히지 않는다 — 가린 부분을 고친 뒤에만 저장.
  if (maskedText.hasMask(value, 'address')) {
    throw new ReviewerOrderIdentityError('ADDRESS_MASKED', maskedText.MASK_MESSAGE, 400);
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (UUID_RE.test(String(ownerReviewerId || ''))) {
      await client.query('SELECT 1 FROM reviewers WHERE id = $1 FOR NO KEY UPDATE', [ownerReviewerId]);
    }
    const { owner, identities } = await loadOwnerProfile(ownerReviewerId, client);
    const wanted = String(identityKey || '');
    let matches = identities.filter((item) => item.identityKey === wanted);
    if (!matches.length && wanted) matches = identities.filter((item) => item.legacyIdentityKey === wanted);
    if (matches.length !== 1) throw new ReviewerOrderIdentityError('IDENTITY_NOT_FOUND', '저장할 명의를 찾을 수 없습니다.', 404);
    const selected = matches[0];
    let filled = false;
    let current = '';
    if (selected.type === 'self') {
      current = String(owner.address || '').trim();
      if (!current) {
        // ★ 빈 칸 판단을 JS trim() 과 맞춘다 — BTRIM 은 공백만 지워 탭·줄바꿈만 든 주소를 "있음"으로 봐
        //   0행 갱신인데 filled:true 로 답했다(Codex P2). 실제로 바뀐 행이 있을 때만 filled.
        const upd = await client.query(
          "UPDATE reviewers SET address = $2 WHERE id = $1 AND COALESCE(address, '') ~ '^[[:space:]]*$'",
          [owner.id, value]
        );
        filled = upd.rowCount === 1;
      }
    } else {
      const subs = asSubs(owner.sub_accounts);
      const sub = subs[selected.subIndex];
      if (!sub || cleanName(sub.name) !== cleanName(selected.name) || phone8(sub.phone) !== phone8(selected.phone)) {
        throw new ReviewerOrderIdentityError('IDENTITY_CHANGED', '타계정 정보가 변경되었습니다. 화면을 새로고침해주세요.', 409);
      }
      current = String(sub.address || '').trim();
      if (!current) {
        subs[selected.subIndex] = { ...sub, address: value };
        await client.query('UPDATE reviewers SET sub_accounts = $2::jsonb WHERE id = $1', [owner.id, JSON.stringify(subs)]);
        filled = true;
      }
    }
    if (filled) await syncCardsAfterWrite(client, owner.id, { source: 'address_fill' });
    await client.query('COMMIT');
    return { ok: true, identityKey: selected.identityKey, address: filled ? value : current, filled };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    throw err;
  } finally { client.release(); }
}

// ★★ 결정 221 — 카드 번호가 없는 예전 참여를 이름·번호로 찾을 때도 **명의 카드와 같은 규칙**으로 후보를 접는다.
//   ① 본인과 이름(공백 무시)+번호 8자리가 같은 타계정 칸 = 본인(카드 planOwnerSync ①·mapSubsToCards same_as_self, 결정 176).
//      종전에는 이 칸이 별개 후보로 세어져 "하나로 확정할 수 없습니다"로 막혔다(인소민 건 — 참여 단계는 이미 본인 참여였다).
//   ② 담당자가 합친 명의(merged)는 **그 명의가 합쳐 들어간 카드가 후보에 함께 있을 때만** 뺀다 — 담당자가 이미
//      "같은 사람"으로 판단한 짝이다. 번호만 같은 다른 이름 후보까지 빼면 결정 174 ③ 위반이다(레드팀 4).
//   ★ 이름이 다른 명의를 추측으로 접지 않는다. 접고도 여럿이면 종전처럼 막는다.
function foldSameAsSelfAndMerged(candidates, identities) {
  const self = identities.find((item) => item.type === 'self');
  const selfSig = self && cleanName(self.name) && phone8(self.phone) ? `${cleanName(self.name)}|${phone8(self.phone)}` : '';
  let out = candidates;
  if (selfSig && out.some((item) => item.type === 'self')) {
    out = out.filter((item) => item.type === 'self' || `${cleanName(item.name)}|${phone8(item.phone)}` !== selfSig);
  }
  if (out.length > 1) {
    const cardIds = new Set(out.map((item) => item.cardId).filter(Boolean).map(String));
    out = out.filter((item) => !(item.merged && item.mergedInto && cardIds.has(String(item.mergedInto))));
  }
  return out;
}

async function resolveApplicationIdentity({ ownerReviewerId, applicationId, campaignId, holdToken }, db = pool) {
  const { owner, identities } = await loadOwnerProfile(ownerReviewerId, db);
  const appId = Number(applicationId);
  if (!Number.isSafeInteger(appId) || appId < 1 || !campaignId || !holdToken) {
    throw new ReviewerOrderIdentityError('PARTICIPATION_CONTEXT_REQUIRED', '유효한 참여 정보를 찾을 수 없습니다.', 400);
  }
  const { rows } = await db.query(
    `SELECT ca.id, ca.campaign_id, ca.applicant_name, ca.applicant_phone, ca.phone8,
            ca.owner_phone8, ca.owner_reviewer_id, ca.participant_identity_id, ca.participant_card_id,
            ca.status, ca.expires_at, rc.multi_account_mode
       FROM campaign_applications ca
       JOIN recruit_campaigns rc ON rc.id = ca.campaign_id
      WHERE ca.id = $1 AND ca.campaign_id = $2
        AND ca.hold_token = $3 AND ca.hold_token <> ''
      LIMIT 1`, [appId, String(campaignId), String(holdToken)]
  );
  if (rows.length !== 1) throw new ReviewerOrderIdentityError('PARTICIPATION_CONTEXT_INVALID', '참여 정보가 만료되었거나 일치하지 않습니다.', 403);
  const app = rows[0];
  if (app.owner_reviewer_id && String(app.owner_reviewer_id) !== String(owner.id)) {
    throw new ReviewerOrderIdentityError('PARTICIPATION_OWNER_MISMATCH', '다른 리뷰어의 참여 정보입니다.', 403);
  }
  if (app.owner_phone8 && phone8(app.owner_phone8) !== phone8(owner.phone8 || owner.phone)) {
    throw new ReviewerOrderIdentityError('PARTICIPATION_OWNER_MISMATCH', '참여 소유자 정보가 로그인과 일치하지 않습니다.', 403);
  }
  let candidates = [];
  if (app.participant_identity_id) {
    candidates = identities.filter((item) => String(item.participantIdentityId || '') === String(app.participant_identity_id));
  }
  // ★★ 결정 221(신원 기준 재정립 2단계) — 참여할 때 새긴 명의 카드 번호가 있으면 그 카드만 본다.
  //   이름·번호로 다시 추측하지 않는다. 카드가 지금 목록에 없으면(이름·번호 변경·합침) 아래 종전 방식으로 찾는다(막지 않는다).
  if (candidates.length && app.participant_card_id && candidates[0].cardId
      && String(candidates[0].cardId) !== String(app.participant_card_id)) {
    // 코드 명의와 카드가 서로 다른 사람을 가리키면 어느 쪽도 믿지 않는다(레드팀 11).
    throw new ReviewerOrderIdentityError('SELECTED_IDENTITY_AMBIGUOUS', '참여 시 선택한 명의를 하나로 확정할 수 없습니다. 내정보를 확인해주세요.', 409);
  }
  if (!candidates.length && app.participant_card_id) {
    // ★ 카드 번호는 고정 번호다 — 지금 값이 신청 당시와 달라도 카드를 버리고 이름·번호로 다시 추측하지 않는다(Codex P1).
    //   (타계정 카드는 이름·번호가 바뀌면 새 카드가 되므로 여기서 걸리는 카드는 같은 명의다. 연락처는 아래에서 신청 당시 값을 쓴다.)
    candidates = identities.filter((item) => item.cardId && String(item.cardId) === String(app.participant_card_id));
    if (candidates.length !== 1) candidates = [];
  }
  if (!candidates.length) {
    const appName = cleanName(app.applicant_name);
    const appPhone = phone8(app.phone8 || app.applicant_phone);
    candidates = identities.filter((item) => cleanName(item.name) === appName && phone8(item.phone) === appPhone);
    // 과거 신청 건은 현재 등록 연락처와 다를 수 있다. 이름이 한 명으로 확정되면
    // 신청 연락처가 달라도 그 명의를 사용하고, 동명이인은 기존처럼 차단한다.
    if (!candidates.length && appName) candidates = identities.filter((item) => cleanName(item.name) === appName);
    if (!candidates.length && appPhone) candidates = identities.filter((item) => phone8(item.phone) === appPhone);
  }
  if (candidates.length > 1) candidates = foldSameAsSelfAndMerged(candidates, identities);
  if (candidates.length !== 1) {
    throw new ReviewerOrderIdentityError('SELECTED_IDENTITY_AMBIGUOUS', '참여 시 선택한 명의를 하나로 확정할 수 없습니다. 내정보를 확인해주세요.', 409);
  }
  let selected = candidates[0];
  // ★★ 2026-10-05 — 「타계정 금지」 설정이 없어졌다(1인 1회 / 타계정 허용 두 가지). 1인 1회 공고도
  //   타계정 이름 참여를 허용하고 "한 사람 한 번"은 참여(apply) 단계가 지킨다. 그래서 여기서 막지 않는다.
  //   종전 차단은 참여는 통과시키고 제출에서 막아 결제한 리뷰어의 자리를 날렸다(같은 번호 타계정 박윤미 건).
  if (selected.type === 'sub') {
    const applicationPhone = String(app.applicant_phone || '').trim();
    selected = {
      ...selected,
      phone: applicationPhone || selected.phone,
      phone8: phone8(app.phone8 || applicationPhone || selected.phone),
    };
  }
  return { owner, identities, application: app, selected };
}

function maskedCompatible(rawValue, storedValue, mode) {
  const raw = String(rawValue || '').trim();
  const stored = String(storedValue || '').trim();
  if (!raw || !stored || !MASK_RE.test(raw)) return false;
  const norm = (value) => {
    if (mode === 'phone') return maskedText.keepWithMask(value, '0-9');
    if (mode === 'name') return String(value || '').replace(/\s+/g, '');
    return maskedText.keepWithMask(String(value || '').toLowerCase(), '0-9a-z가-힣');
  };
  const a = norm(raw), b = norm(stored);
  if (a.length === b.length) {
    for (let i = 0; i < a.length; i++) if (!MASK_RE.test(a[i]) && a[i] !== b[i]) return false;
    return [...a].some((ch) => !MASK_RE.test(ch));
  }
  const visible = a.split(MASK_RE).filter(Boolean);
  return visible.length > 0 && visible.every((part) => b.includes(part));
}

function nameVerdict(raw, stored) {
  const a = cleanName(raw), b = cleanName(stored);
  if (!a || !b) return { verdict: 'uncertain', reason: '이름 정보 없음' };
  if (a === b || maskedCompatible(a, b, 'name')) return { verdict: 'match', reason: MASK_RE.test(a) ? '가림 이름 일치' : '이름 일치' };
  return { verdict: 'mismatch', reason: '이름 불일치' };
}

// 쿠팡처럼 가운데 글자를 가린 이름은 OCR이 노출된 한 글자만 잘못 읽을 수 있다.
// 이름 전체가 다른 경우와 구분하기 위해 길이와 위치를 유지한 채, 노출 글자 하나만
// 다르고 하나 이상은 실제 저장 명의와 같은 경우만 "가림 이름 OCR 근접오류"로 본다.
function maskedNameOcrNearMiss(raw, stored) {
  const a = cleanName(raw), b = cleanName(stored);
  if (!a || !b || a.length !== b.length || !MASK_RE.test(a)) return false;
  let visible = 0, matches = 0, mismatches = 0;
  for (let i = 0; i < a.length; i++) {
    if (MASK_RE.test(a[i])) continue;
    visible += 1;
    if (a[i] === b[i]) matches += 1;
    else mismatches += 1;
  }
  return visible >= 2 && matches >= 1 && mismatches === 1;
}

// 가림 없이 노출된 이름은 "한 글자" 오인식(바뀜·빠짐·더해짐 1개)까지만 재확인 후보로 둔다.
// ★ 사용자 확정 2026-09-24(결정 1가): 이름이 통째로 다르면(김수만→박철수) 막는다. 종전에는 차이 폭을
//   제한하지 않아, 남의 주문 캡처도 저장된 내 이름을 고르면 통과됐다(보고서 원인 3).
function nameEditDistance(a, b) {
  const x = [...a], y = [...b];
  let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    const cur = [i];
    for (let j = 1; j <= y.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[y.length];
}
function plainNameOcrCorrectionCandidate(raw, stored) {
  const a = cleanName(raw), b = cleanName(stored);
  return !!a && !!b && !MASK_RE.test(a) && a !== b && nameEditDistance(a, b) <= 1;
}

function canReviewMaskedNameOcrCorrection(selectedScore, selected, competingIdentity) {
  if (competingIdentity || !selectedScore || !selected) return false;
  const rawName = selectedScore.fields.recipient || selectedScore.fields.orderer;
  const rawAddress = String(selectedScore.fields.address || '').trim();
  const hardUnitConflict = selectedScore.parts.address.verdict === 'mismatch'
    && /호수|동 불일치/.test(String(selectedScore.parts.address.reason || ''));
  return selectedScore.parts.name.verdict === 'mismatch'
    && maskedNameOcrNearMiss(rawName, selected.name)
    // 쿠팡 연락처·주소는 가림이 정상이다. 주소 문자열 유사도는 건물명 생략 때문에
    // 낮을 수 있으므로 실제 동·호수 충돌만 하드 차단하고 저장정보 선택으로 재확인한다.
    && !!rawAddress && !hardUnitConflict;
}

function canReviewPlainNameOcrCorrection(selectedScore, selected, competingIdentity) {
  if (!selectedScore || !selected) return false;
  const rawName = selectedScore.fields.recipient || selectedScore.fields.orderer;
  // ★ 캡처 이름이 다른 저장 명의의 이름과 **정확히 맞으면** 오인식이 아니라 그 명의의 주문이다.
  //   빼면 한 글자 차이 이름(김민수/김민우)의 다른 명의 캡처가 확인 단계로 풀린다(PR #1485 리뷰 P1).
  //   ★ 경쟁 명의가 있다는 것만으로 막지 말 것 — 같은 번호·주소를 쓰는 타계정 명의는 이름이 달라도
  //   두 칸이 맞아 경쟁자로 잡히므로, 본인 이름 한 글자 오인식의 정상 제출까지 막는다(PR #1486 리뷰 P1).
  if (competingIdentity && nameVerdict(rawName, competingIdentity.name).verdict === 'match') return false;
  return selectedScore.parts.name.verdict === 'mismatch'
    // 전체 이름 OCR 불일치는 주소나 다른 저장 명의와의 유사도만으로 즉시 막지 않는다.
    // 자동 승인은 금지하고, 아래 수동확인에서 현재 참여 명의 선택을 다시 검증한다.
    && plainNameOcrCorrectionCandidate(rawName, selected.name);
}
function phoneVerdict(raw, stored) {
  const a = String(raw || '').trim(), b = String(stored || '').trim();
  if (!a) return { verdict: 'contact', reason: '구매양식 연락처 정보 없음' };
  if (!b) return { verdict: 'contact', reason: '구매양식 연락처 사용' };
  if (digits(a) && phone8(a) === phone8(b)) return { verdict: 'match', reason: '연락처 일치' };
  if (maskedCompatible(a, b, 'phone')) return { verdict: 'match', reason: '가림 연락처 일치' };
  return { verdict: 'contact', reason: '구매양식 연락처 사용(등록 연락처와 달라도 허용)' };
}
function maskedAddressVerdict(raw, stored) {
  if (!raw || !stored) return { verdict: 'uncertain', score: 0, reason: '주소 정보 없음' };
  const rawNorm = normAddress(raw);
  const storedNorm = normAddress(stored);
  const visible = rawNorm.replace(MASK_RUN_RE, ' ').replace(/\s+/g, ' ').trim();
  const unitCheck = addressHeuristic(rawNorm.replace(MASK_RUN_RE, ' '), storedNorm);
  if (unitCheck.verdict === 'mismatch' && /호수|동 불일치/.test(unitCheck.reason)) return unitCheck;
  const tokens = visible.split(' ').filter((x) => x.length >= 2);
  const hits = tokens.filter((token) => storedNorm.includes(token));
  if (hits.length >= Math.min(2, tokens.length) && hits.length > 0) {
    return { verdict: 'match', score: tokens.length ? hits.length / tokens.length : 0, reason: '가림 주소의 노출 부분 일치' };
  }
  if (maskedCompatible(raw, stored, 'address')) return { verdict: 'match', score: 0.8, reason: '가림 주소 일치' };
  return { verdict: 'uncertain', score: 0, reason: '가림 주소의 노출 정보만으로 확정 어려움' };
}

async function scoreIdentity(extracted, identity, { useGemini = true } = {}) {
  const fields = fieldsObject(extracted);
  const name = nameVerdict(fields.recipient || fields.orderer, identity.name);
  const phone = phoneVerdict(fields.phone, identity.phone);
  let address;
  if (MASK_RE.test(fields.address)) address = maskedAddressVerdict(fields.address, identity.address);
  else address = await addressSame(fields.address, identity.address, { name: identity.name, phone: identity.phone, useGemini });
  const parts = { name, phone, address };
  // 연락처는 주문/배송 연락처이므로 같을 때만 보조 증거로 쓰고, 다르다는 이유로
  // 참여 명의를 거절하지 않는다. 이름·주소의 결정적 충돌은 계속 차단한다.
  const matches = Object.values(parts).filter((p) => p.verdict === 'match').length;
  const conflicts = Object.entries({ name, address })
    .filter(([, p]) => p.verdict === 'mismatch').map(([key, p]) => `${key}:${p.reason}`);
  const score = matches * 10 - conflicts.length * 20 + (address.score || 0);
  return { fields, parts, matches, conflicts, score };
}

function resolvedValue(raw, stored, mode, verdict) {
  const value = String(raw || '').trim();
  if (value && MASK_RE.test(value) && verdict === 'match'
      && (mode === 'address' || maskedCompatible(value, stored, mode))) return String(stored || '').trim();
  return value;
}

// 결정 226 — 본인 명의로 참여했고 받는 사람 이름만 다른 주문이 본인 번호로 왔는지.
//   'full'   = 가림 없는 전체 번호가 본인 번호와 같음 → 이름은 "받는 사람 이름만 다름"으로 맞춘다.
//   'masked' = 가린 번호의 보이는 자리가 본인 번호와 맞음 → 자동 승인하지 않고, 연락처를 내 번호로 채운 뒤
//              [내 주문이 맞습니다]로 확인받는다(manualConfirm 이 그 번호가 정말 본인 번호인지 다시 본다).
// ★ 레드팀 반영: 이름 한 글자 오인식 후보는 종전 보정 경로가 먼저다 · 가린 번호는 자리까지 맞아야 한다(isMaskedOwnerPhone).
// ★ 사용자 확정 2026-10-12 (나): 가린 번호 + 배송지가 등록 주소와 확실히 달라도 확인 단계로 둔다(막지 않음) —
//   문의 0건이 우선이다. 대신 delivery_address_changed 를 함께 남겨, 확인 때 수취인·연락처 가림을 실제 값으로 고치게 한다.
function ownerPhoneRecipientKind(selectedScore, selected) {
  if (!selected || selected.type !== 'self' || selectedScore.parts.name.verdict !== 'mismatch') return '';
  const rawName = selectedScore.fields.recipient || selectedScore.fields.orderer;
  if (plainNameOcrCorrectionCandidate(rawName, selected.name) || maskedNameOcrNearMiss(rawName, selected.name)) return '';
  const raw = String(selectedScore.fields.phone || '').trim();
  if (isOwnerPhoneRecipient(selected.phone || selected.phone8, raw)) return 'full';
  if (isMaskedOwnerPhone(selected.phone, raw)) return 'masked';
  return '';
}
function rescoreIdentity(score) {
  const { name, address } = score.parts;
  score.matches = Object.values(score.parts).filter((p) => p.verdict === 'match').length;
  score.conflicts = Object.entries({ name, address })
    .filter(([, p]) => p.verdict === 'mismatch').map(([key, p]) => `${key}:${p.reason}`);
  score.score = score.matches * 10 - score.conflicts.length * 20 + (address.score || 0);
}

async function evaluateSelectedIdentity(extracted, selected, allIdentities, options = {}) {
  const selectedScore = await scoreIdentity(extracted, selected, options);
  let status = 'REVIEW';
  const reasonCodes = [];
  // 결정 226 예외는 **캡처 증거**가 있을 때만 켠다(options.ownerPhoneRule) — 리뷰어가 적은 입력칸만으로는 켜지 않는다(레드팀 P0).
  const ownerPhone = options.ownerPhoneRule ? ownerPhoneRecipientKind(selectedScore, selected) : '';
  if (ownerPhone) {
    selectedScore.parts.name = ownerPhone === 'full'
      ? { verdict: 'match', reason: '본인 번호로 받은 주문(받는 사람 이름만 다름)' }
      : { verdict: 'uncertain', reason: '받는 사람 이름만 다름(내 번호인지 확인 필요)' };
    rescoreIdentity(selectedScore);
  }
  // 결정 226 — 본계정 추가 배송지(합친 타계정 주소). 본인 명의 참여이고 받는 사람이 본인으로 인정될 때(본인 이름 또는 본인 번호)
  //   등록 주소와 달라도 추가 배송지와 같으면 등록 주소로 본다 — "다른 배송지 확인" 단계를 거치지 않는다.
  const extraAddrs = (selected && selected.type === 'self' && Array.isArray(selected.deliveryAddresses) ? selected.deliveryAddresses : [])
    .filter((x) => x && String(x.address || '').trim());   // 휴리스틱은 전부 본다 — 비싼 AI 만 한 번으로 제한(Codex P2)
  let maskedAddressAmbiguous = false;
  const useExtra = (addr, v) => {
    selectedScore.parts.address = { verdict: 'match', score: (v && v.score) || 1, reason: '등록된 추가 배송지와 일치' };
    selectedScore.matchedAddress = addr;
    rescoreIdentity(selectedScore);
    reasonCodes.push('registered_delivery_address');
  };
  if (extraAddrs.length && (selectedScore.parts.name.verdict === 'match' || ownerPhone)) {
    const raw = selectedScore.fields.address;
    if (raw && MASK_RE.test(raw)) {
      // 가린 주소: 집 주소와 추가 배송지를 모두 대 보고 **정확히 하나**만 맞을 때만 그 주소로 펼친다(Codex P2 —
      //   가린 동·호수가 두 주소에 똑같이 맞으면 어느 쪽인지 모른다 → 확인 단계에서 실제 주소를 고르게 한다).
      // 같은 주소를 두 받는 사람이 쓰면 줄이 둘이다 — 주소로 합친 뒤 센다(Codex P2). 집 주소와 같은 추가 배송지는 집 주소로 본다.
      const seen = new Set();
      const cands = [{ address: selected.address, primary: true }, ...extraAddrs.map((x) => ({ address: x.address }))]
        .filter((c) => String(c.address || '').trim())
        .filter((c) => { const k = normAddress(c.address); if (seen.has(k)) return false; seen.add(k); return true; });
      const hits = cands.filter((c) => maskedAddressVerdict(raw, c.address).verdict === 'match');
      if (hits.length > 1) {
        maskedAddressAmbiguous = true;
        selectedScore.parts.address = { verdict: 'uncertain', score: 0, reason: '가린 주소가 등록 주소 여러 개와 맞음' };
        rescoreIdentity(selectedScore);
      } else if (hits.length === 1 && !hits[0].primary) {
        useExtra(hits[0].address, maskedAddressVerdict(raw, hits[0].address));
      }
    } else if (raw && selectedScore.parts.address.verdict !== 'match') {
      // AI 비교는 한 번만(Codex P2 — 추가 배송지가 많아도 요청 하나가 AI 호출을 수십 번 내지 않게): 휴리스틱으로 먼저 전부 본다.
      let hit = null; let firstUncertain = null;
      for (const extra of extraAddrs) {
        const h = addressHeuristic(raw, extra.address);
        if (h.verdict === 'match') { hit = { extra, v: h }; break; }
        if (h.verdict === 'uncertain' && !firstUncertain) firstUncertain = extra;
      }
      if (!hit && firstUncertain && options.useGemini) {
        const v = await addressSame(raw, firstUncertain.address, { name: selected.name, phone: selected.phone, useGemini: true });
        if (v && v.verdict === 'match') hit = { extra: firstUncertain, v };
      }
      if (hit) useExtra(hit.extra.address, hit.v);
    }
  }
  if (selectedScore.conflicts.length) {
    const addressConflict = selectedScore.parts.address.verdict === 'mismatch';
    // 배송지는 명의 자체가 아니다. 선택한 참여 명의의 이름이 맞으면 다른 동·호수도
    // 자동 승인 대신 주문 배송지를 직접 확인하게 한다. 다른 명의 경쟁검사는 유지한다.
    const deliveryAddressChanged = addressConflict
      && selectedScore.parts.name.verdict === 'match';
    status = deliveryAddressChanged || (!addressConflict && selectedScore.matches >= 2) ? 'REVIEW' : 'MISMATCH';
    reasonCodes.push(deliveryAddressChanged ? 'delivery_address_changed'
      : status === 'MISMATCH' ? 'selected_identity_conflict' : 'selected_identity_partial_conflict');
  } else if (selectedScore.matches >= 2) {
    status = 'MATCH';
  } else {
    reasonCodes.push('insufficient_independent_matches');
  }
  if (selectedScore.parts.phone.verdict === 'contact') {
    reasonCodes.push('delivery_contact_changed');
  }
  if (ownerPhone === 'full') reasonCodes.push('owner_phone_recipient');
  if (ownerPhone === 'masked') {
    // 가린 번호는 내 번호인지 확정할 수 없다 — 자동 승인도 차단도 하지 않고 확인 단계로 둔다.
    status = 'REVIEW';
    for (const code of ['selected_identity_conflict', 'selected_identity_partial_conflict', 'insufficient_independent_matches']) {
      const i = reasonCodes.indexOf(code);
      if (i >= 0) reasonCodes.splice(i, 1);
    }
    if (selectedScore.parts.address.verdict === 'mismatch' && !reasonCodes.includes('delivery_address_changed')) {
      reasonCodes.push('delivery_address_changed');
    }
    reasonCodes.push('owner_phone_recipient_masked');
  }

  let competingIdentity = null;
  for (const identity of allIdentities) {
    if (identity.identityKey === selected.identityKey) continue;
    // 결정 226 — 본인 번호 주문이면 본인 번호를 쓰는 다른 이름 칸(정리 전 잔여)은 경쟁 명의가 아니다.
    if (ownerPhone && phone8(identity.phone) && phone8(identity.phone) === phone8(selected.phone)) continue;
    const other = await scoreIdentity(extracted, identity, { useGemini: false });
    // 같은 소유자 안에서 이름이 같은 명의 = 같은 사람의 중복 등록(실사고 2026-09-24: 번호만 다른
    // 두 칸 중 주소 빈 칸으로 참여 → 주소 있는 칸이 "다른 명의"로 잡혀 차단). 차단하지 않고
    // 사유만 남긴다 — 참여 명의 확인은 선택 명의 자체의 판정(REVIEW/수동확인)이 맡는다.
    if (cleanName(identity.name) && cleanName(identity.name) === cleanName(selected.name)) {
      if (other.matches >= 2 && !reasonCodes.includes('duplicate_name_identity')) reasonCodes.push('duplicate_name_identity');
      continue;
    }
    if (other.matches >= 2 && other.score >= selectedScore.score) {
      competingIdentity = identity;
      // 선택 명의 자체도 독립 필드 2개 이상 명확히 맞으면 중복 저장정보 때문에 생긴
      // 애매 판정이다. 사용자가 허용한 수동확인 경로로 보낸다. 선택 명의가 부족하거나
      // 충돌하는데 다른 명의가 맞는 경우만 결정적 오명의로 차단한다.
      // 결정 226 — 가린 번호는 내 번호인지 확정이 아니다. 다른 저장 명의(이름·주소)와 맞으면 그 명의의 주문으로 보고
      //   종전대로 막는다(Codex P1) — 확인 단계로 두면 입력칸에 내 번호를 채운 확인에서 'full' 로 바뀌어 승인된다.
      if (ownerPhone === 'masked') {
        status = 'MISMATCH';
        const i = reasonCodes.indexOf('owner_phone_recipient_masked');
        if (i >= 0) reasonCodes.splice(i, 1);
        reasonCodes.push('other_owner_identity_matches');
      // 결정 226 — 본인 번호(전체) 주문은 다른 칸이 비슷해도 막지 않고 확인 단계로 둔다(번호가 사람을 정한다).
      } else if ((!selectedScore.conflicts.length && selectedScore.matches >= 2)
          || reasonCodes.includes('delivery_address_changed') || ownerPhone === 'full') {
        status = 'REVIEW';
        reasonCodes.push('multiple_identity_candidates');
      } else {
        status = 'MISMATCH';
        reasonCodes.push('other_owner_identity_matches');
      }
      break;
    }
  }
  const nameOcrCorrectionCode = canReviewMaskedNameOcrCorrection(selectedScore, selected, competingIdentity)
    ? 'masked_name_ocr_correction'
    : (options.allowPlainNameCorrection
      && canReviewPlainNameOcrCorrection(selectedScore, selected, competingIdentity)
      ? 'plain_name_ocr_correction' : '');
  if (nameOcrCorrectionCode) {
    status = 'REVIEW';
    for (const code of ['selected_identity_conflict', 'selected_identity_partial_conflict']) {
      const conflictIndex = reasonCodes.indexOf(code);
      if (conflictIndex >= 0) reasonCodes.splice(conflictIndex, 1);
    }
    reasonCodes.push(nameOcrCorrectionCode);
    selectedScore.parts.name = {
      ...selectedScore.parts.name,
      reason: nameOcrCorrectionCode === 'masked_name_ocr_correction'
        ? '가림 이름의 노출 글자 1개가 다르게 인식됨'
        : '이름 1글자가 다르게 인식됨',
    };
  }
  // 가린 주소가 등록 주소 여러 개에 맞으면 자동 승인하지 않는다 — 확인 단계에서 가림 없는 실제 주소를 고르게 한다.
  if (maskedAddressAmbiguous) {
    if (status === 'MATCH') status = 'REVIEW';
    reasonCodes.push('masked_address_ambiguous');
  }
  const resolved = {
    recipient: resolvedValue(selectedScore.fields.recipient || selectedScore.fields.orderer, selected.name, 'name', selectedScore.parts.name.verdict),
    phone: resolvedValue(selectedScore.fields.phone, selected.phone, 'phone', selectedScore.parts.phone.verdict),
    // 추가 배송지와 맞았으면 가림 주소를 그 주소로 펼친다(본계정 집 주소로 덮지 않는다 · Codex P1).
    address: resolvedValue(selectedScore.fields.address, selectedScore.matchedAddress || selected.address, 'address', selectedScore.parts.address.verdict),
  };
  return { status, reasonCodes, selectedScore, competingIdentity, resolved };
}

async function audit({ context, status, approvalMode, reasonCodes, imageHash = '', extractedHash = '' }) {
  try {
    await pool.query(
      `INSERT INTO reviewer_identity_match_audits
         (campaign_application_id, owner_reviewer_id, participant_identity_id,
          selected_identity_hash, image_hash, extracted_fields_hash, status, approval_mode, reason_codes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
      [context.application.id, context.owner.id, context.selected.participantIdentityId,
       stableHash(context.selected.identityKey), imageHash, extractedHash,
       status, approvalMode, JSON.stringify(reasonCodes || [])]
    );
  } catch (err) {
    logger.warn(`[reviewer-order-identity] 감사기록 실패: ${err.message}`);
  }
}

function contextArgs(body, reviewer) {
  return {
    ownerReviewerId: reviewer.ownerReviewerId,
    applicationId: body.campaignApplicationId || body.applicationId,
    campaignId: body.campaignId,
    holdToken: body.holdToken,
  };
}

async function getParticipationIdentityContext(body, reviewer) {
  const context = await resolveApplicationIdentity(contextArgs(body, reviewer));
  const savedIdentities = context.selected.type === 'sub'
    ? [context.selected]
    : context.identities;
  let orderInfoSuggestions = [];
  try {
    orderInfoSuggestions = await loadOrderInfoSuggestions(context);
  } catch (err) {
    // 추천은 입력 편의 기능이다. 조회 장애로 구매양식 자체를 막지 않는다.
    logger.warn(`[reviewer-order-identity] 주문정보 추천 조회 실패(숨김): ${err.message}`);
  }
  // 결정 475 — 저장된 배송정보(이 명의 몫). 읽기 실패·표 없음은 빈 목록 + ready:false(구매양식을 막지 않는다 · 화면은 저장 버튼만 숨긴다).
  let savedDelivery = { ready: false, available: false, max: 5, items: [] };
  try {
    const sd = require('./reviewerSavedDelivery.service');
    const scopeKey = sd.scopeKeyOf(context.selected, context.owner && context.owner.phone);
    const listed = await sd.listForScope(pool, context.owner.id, scopeKey);
    savedDelivery = { ready: listed.ready, available: !!scopeKey, max: sd.MAX_SAVED, labelMax: sd.LABEL_MAX, items: listed.items };
  } catch (err) {
    logger.warn(`[reviewer-order-identity] 저장된 배송정보 조회 실패(빈 목록): ${err && err.code || ''}`);
  }
  return {
    ok: true, enabled: isEnabled(), multiAccountMode: !!context.application.multi_account_mode,
    savedDelivery,
    selectedIdentity: publicIdentity(context.selected, { includeBank: true }),
    // 본계정으로 참여할 때만 — 「내 정보에서 선택」·주소 고르기에 본계정 주소와 함께 나온다.
    deliveryAddresses: context.selected.type === 'self'
      ? (context.selected.deliveryAddresses || []).map((a) => ({ id: a.id, recipient: a.recipient, address: a.address }))
      : [],
    savedIdentities: savedIdentities.map((identity) => publicIdentity(identity, { includeBank: true })),
    orderInfoSuggestions,
  };
}

async function matchCapture(body, reviewer) {
  const context = await resolveApplicationIdentity(contextArgs(body, reviewer));
  const extract = verifyExtractionProof(body.extractToken, body.extracted || {});
  if (!extract.extractOk) throw new ReviewerOrderIdentityError('AI_EXTRACT_FAILED', 'AI 분석에 실패했습니다. 수동 확인을 선택할 수 있습니다.', 409);
  const verdict = await evaluateSelectedIdentity(body.extracted || {}, context.selected, context.identities, {
    useGemini: true, allowPlainNameCorrection: true, ownerPhoneRule: true,
  });
  let approvalToken = '';
  let reviewToken = '';
  if (verdict.status === 'MATCH') {
    approvalToken = signScoped({
      purpose: PURPOSE_APPROVAL, mode: 'matched', ownerReviewerId: context.owner.id,
      applicationId: context.application.id, campaignId: context.application.campaign_id,
      selectedIdentityHash: stableHash(context.selected.identityKey), profileHash: profileHash(context.selected),
      imageHash: extract.imageHash, extractedFieldsHash: extract.fieldsHash,
      submissionIdentityHash: submissionIdentityHash(verdict.resolved),
    }, '20m');
  } else if (verdict.status === 'REVIEW') {
    const requiredSavedFields = verdict.reasonCodes.some((code) =>
      ['masked_name_ocr_correction', 'plain_name_ocr_correction'].includes(code))
      ? ['recipient', 'phone', 'address'].filter((field) =>
        field === 'recipient' || MASK_RE.test(String(verdict.selectedScore.fields[field] || '')))
      : [];
    reviewToken = signScoped({
      purpose: PURPOSE_MATCH_REVIEW, ownerReviewerId: context.owner.id,
      applicationId: context.application.id, campaignId: context.application.campaign_id,
      selectedIdentityHash: stableHash(context.selected.identityKey), profileHash: profileHash(context.selected),
      imageHash: extract.imageHash, extractedFieldsHash: extract.fieldsHash,
      submissionIdentityHash: submissionIdentityHash(verdict.resolved),
      reasonCodes: verdict.reasonCodes,
      requiredSavedFields,
    }, '15m');
  }
  await audit({ context, status: verdict.status, approvalMode: verdict.status === 'MATCH' ? 'matched' : 'pending',
    reasonCodes: verdict.reasonCodes.concat(verdict.selectedScore.conflicts), imageHash: extract.imageHash, extractedHash: extract.fieldsHash });
  return {
    ok: true, status: verdict.status, reasonCodes: verdict.reasonCodes,
    reasons: Object.values(verdict.selectedScore.parts).map((p) => p.reason),
    checks: Object.entries(verdict.selectedScore.parts).map(([key, part]) => ({
      field: key === 'name' ? 'recipient' : key,
      // 연락처 차이는 안내/수정 요구 대상이 아니다. 제출값 자체는 승인토큰에 계속 결속한다.
      status: key === 'phone' && part.verdict === 'contact' ? 'match' : part.verdict,
      reason: part.reason,
    })),
    selectedIdentity: publicIdentity(context.selected), resolved: verdict.resolved,
    approvalToken, reviewToken,
  };
}

async function manualConfirm(body, reviewer) {
  if (body.manualConfirmed !== true) throw new ReviewerOrderIdentityError('MANUAL_CONFIRM_REQUIRED', '수동 확인에 동의해야 합니다.', 400);
  const context = await resolveApplicationIdentity(contextArgs(body, reviewer));
  const mode = String(body.mode || 'review');
  let imageHash = '', extractedHash = '', boundHash = submissionIdentityHash(body.formFields || {});
  let reasonCodes = [];
  // 결정 226 — 입력칸 재검사에서 본인 번호 예외를 켤지: 캡처가 그 근거를 보였을 때만(review 토큰 사유 · 다시 검증한 캡처).
  let ownerPhoneEvidence = false;
  const OWNER_PHONE_CODES = ['owner_phone_recipient', 'owner_phone_recipient_masked'];
  if (mode === 'review') {
    const review = verifyScoped(body.reviewToken, PURPOSE_MATCH_REVIEW);
    if (String(review.ownerReviewerId) !== String(context.owner.id)
        || Number(review.applicationId) !== Number(context.application.id)
        || review.selectedIdentityHash !== stableHash(context.selected.identityKey)
        || review.profileHash !== profileHash(context.selected)) {
      throw new ReviewerOrderIdentityError('IDENTITY_CONTEXT_CHANGED', '선택 명의나 저장 정보가 변경되었습니다. 다시 분석해주세요.', 409);
    }
    imageHash = review.imageHash; extractedHash = review.extractedFieldsHash;
    boundHash = submissionIdentityHash(body.formFields || {});
    reasonCodes = Array.isArray(review.reasonCodes) ? review.reasonCodes : [];
    ownerPhoneEvidence = reasonCodes.some((code) => OWNER_PHONE_CODES.includes(code));
    if (reasonCodes.some((code) =>
      ['masked_name_ocr_correction', 'plain_name_ocr_correction'].includes(code))) {
      // ★ 결정 219 — "목록에서 골랐음" 기록(savedIdentitySelections)은 보지 않는다. 그 기록은 화면이
      //   임의로 보내는 값이라 막는 효과가 없고, 직접 적었거나 분석 결과가 덮어쓴 정직한 제출만 막았다
      //   (10-06~10-08 58회). 수취인은 **값**이 현재 참여 명의 이름과 같아야 한다(다른 이름은 계속 차단).
      //   가림이던 연락처·주소는 실제 값(가림 없음)이면 저장값과 달라도 받는다 — 다른 번호·다른 배송지 주문
      //   (사용자 확정 2026-10-10). 다른 배송지는 아래 공통 검사가 delivery_address_changed 로 남긴다.
      const requiredSavedFields = Array.isArray(review.requiredSavedFields)
        ? review.requiredSavedFields.filter((field) => ['recipient', 'phone', 'address'].includes(field)) : ['recipient'];
      if (!requiredSavedFields.includes('recipient')) requiredSavedFields.unshift('recipient');
      const selectedName = cleanName(context.selected.name);
      if (!selectedName || cleanName(body.formFields?.recipient) !== selectedName) {
        throw new ReviewerOrderIdentityError(
          'SAVED_IDENTITY_SELECTION_REQUIRED',
          `수취인을 참여 명의 이름(${String(context.selected.name || '').trim()})으로 정확히 적어주세요. 수취인 아래 [내 정보에서 선택]으로 채울 수도 있어요.`,
          409
        );
      }
      const maskedField = requiredSavedFields.find((field) => {
        if (field === 'recipient') return false;
        const value = String(body.formFields?.[field] || '').trim();
        if (!value || maskedText.hasMask(value, field)) return true;
        // 저장값과 달라도 받는 만큼 쓸 수 있는 값인지는 본다(Codex P2) — 연락처 9~12자리 · 주소 5~300자(ADDRESS_INVALID 와 같은 기준).
        if (field === 'phone') return digits(value).length < 9 || digits(value).length > 12;
        return value.length < 5 || value.length > 300;
      });
      if (maskedField) {
        throw new ReviewerOrderIdentityError(
          'IDENTITY_FIELDS_REQUIRED',
          // 결정 475 — 가림·빈칸은 한 문장으로(길이만 틀린 경우는 종전 문구).
          (() => {
            const left = String(body.formFields?.[maskedField] || '').trim();
            return (!left || maskedText.hasMask(left, maskedField)) ? maskedText.MASK_MESSAGE
              : `${maskedField === 'phone' ? '연락처' : '배송주소'}를 실제 정보로 정확히 적어주세요.`;
          })(),
          409
        );
      }
      reasonCodes.push('identity_value_confirmed');
    }
    if (reasonCodes.includes('owner_phone_recipient_masked')
        && !isOwnerPhoneRecipient(context.selected.phone || context.selected.phone8, body.formFields?.phone)) {
      // 결정 226 — 가린 번호로 온 다른 이름 주문은 연락처가 정말 내 번호일 때만 본인 주문으로 받는다.
      throw new ReviewerOrderIdentityError(
        'IDENTITY_FIELDS_REQUIRED',
        '받는 사람 이름이 내 이름과 달라요. 연락처를 내 정보에 등록한 내 번호로 채운 뒤 다시 눌러주세요(연락처 아래 [내 정보에서 선택]).',
        409
      );
    }
  } else if (mode === 'form_edit') {
    // 필드 수정은 기존 승인토큰을 제출에 그대로 재사용하지 않는다. 다만 그 토큰으로
    // 같은 캡처·같은 참여 명의가 이미 서버 확인을 통과했음을 증명한 뒤 수정값을 재검사한다.
    const extract = verifyExtractionProof(body.extractToken, body.extracted || {});
    const prior = verifyScoped(body.priorApprovalToken, PURPOSE_APPROVAL);
    const invalidPrior = String(prior.ownerReviewerId) !== String(context.owner.id)
      || Number(prior.applicationId) !== Number(context.application.id)
      || String(prior.campaignId) !== String(context.application.campaign_id)
      || prior.selectedIdentityHash !== stableHash(context.selected.identityKey)
      || prior.profileHash !== profileHash(context.selected)
      || prior.mode === 'no_capture'
      || prior.imageHash !== extract.imageHash
      || prior.extractedFieldsHash !== extract.fieldsHash;
    if (invalidPrior) {
      throw new ReviewerOrderIdentityError('IDENTITY_CONTEXT_CHANGED', '캡처 또는 선택 명의가 변경되었습니다. 다시 분석해주세요.', 409);
    }
    imageHash = extract.imageHash; extractedHash = extract.fieldsHash;
    reasonCodes = ['identity_fields_edited_after_approval'];
    const priorCapture = await evaluateSelectedIdentity(body.extracted || {}, context.selected, context.identities, {
      useGemini: false, ownerPhoneRule: true,
    });
    ownerPhoneEvidence = priorCapture.reasonCodes.some((code) => OWNER_PHONE_CODES.includes(code));
  } else if (mode === 'ai_error') {
    const extract = verifyExtractionProof(body.extractToken, body.extracted || {});
    if (extract.extractOk) throw new ReviewerOrderIdentityError('MANUAL_MODE_INVALID', 'AI 분석 성공 건은 명의 매칭 결과를 먼저 확인해주세요.', 409);
    imageHash = extract.imageHash; extractedHash = extract.fieldsHash; reasonCodes = ['ai_extract_failed'];
  } else if (mode === 'match_error') {
    // 캡처 추출은 끝났지만 주소 의미비교 등 명의 매칭 단계의 AI가 장애난 경우.
    // 클라이언트가 임의 필드를 만들어 우회하지 못하게 성공 추출증명을 다시 검증하고,
    // 아래 공통 결정적 불일치 검사(useGemini:false)를 통과한 건만 수동 확인시킨다.
    const extract = verifyExtractionProof(body.extractToken, body.extracted || {});
    if (!extract.extractOk) throw new ReviewerOrderIdentityError('MANUAL_MODE_INVALID', '캡처 추출에 실패한 건은 AI 분석 장애 확인 절차를 이용해주세요.', 409);
    imageHash = extract.imageHash; extractedHash = extract.fieldsHash; reasonCodes = ['identity_match_unavailable'];
    // ★ 캡처 자체도 결정적으로 재검사한다. 아래 공통 검사는 사용자가 보낸 입력칸(formFields)만 보므로,
    //   입력칸을 내 정보로 채우면 남의 주문 캡처도 통과했다(2026-09-24 실측 우회). 네트워크 오류로도
    //   이 경로에 들어오므로 악용이 아니어도 캡처 확인이 통째로 빠질 수 있었다.
    const captureCheck = await evaluateSelectedIdentity(body.extracted || {}, context.selected, context.identities, {
      useGemini: false, allowPlainNameCorrection: true, ownerPhoneRule: true,
    });
    ownerPhoneEvidence = captureCheck.reasonCodes.some((code) => OWNER_PHONE_CODES.includes(code));
    if (captureCheck.status === 'MISMATCH') {
      await audit({ context, status: 'MISMATCH', approvalMode: mode,
        reasonCodes: ['identity_match_unavailable', ...captureCheck.reasonCodes], imageHash, extractedHash });
      throw new ReviewerOrderIdentityError('IDENTITY_MISMATCH',
        '캡처의 주문자가 참여한 명의와 다릅니다. 참여한 명의로 구매한 주문의 캡처를 올려주세요.', 409);
    }
  } else if (mode === 'no_capture') {
    reasonCodes = ['no_capture_exception'];
  } else {
    throw new ReviewerOrderIdentityError('MANUAL_MODE_INVALID', '지원하지 않는 수동 확인 방식입니다.', 400);
  }

  const check = await evaluateSelectedIdentity(body.formFields || {}, context.selected, context.identities, {
    useGemini: false, ownerPhoneRule: ownerPhoneEvidence,
  });
  if (check.reasonCodes.includes('owner_phone_recipient_masked')) {
    // 입력칸 연락처가 아직 가림이면 본인 번호 예외로 승인하지 않는다(레드팀 P0) — 실제 번호를 채워야 한다.
    throw new ReviewerOrderIdentityError('IDENTITY_FIELDS_REQUIRED',
      '받는 사람 이름이 내 이름과 달라요. 연락처를 내 정보에 등록한 내 번호로 채운 뒤 다시 눌러주세요(연락처 아래 [내 정보에서 선택]).', 409);
  }
  // 결정 219 — 선택 기록이 아니라 값으로 판단한다(위 review 단계와 같은 기준).
  const explicitlyConfirmedPlainName = reasonCodes.includes('plain_name_ocr_correction')
    && !!cleanName(context.selected.name)
    && cleanName(body.formFields?.recipient) === cleanName(context.selected.name);
  if (explicitlyConfirmedPlainName) {
    const missingOrMasked = ['recipient', 'phone', 'address'].find((field) => {
      const value = String(body.formFields?.[field] || '').trim();
      return !value || maskedText.hasMask(value, field);
    });
    if (missingOrMasked) {
      throw new ReviewerOrderIdentityError('IDENTITY_FIELDS_REQUIRED', maskedText.MASK_MESSAGE, 409);
    }
  }
  if (check.status === 'MISMATCH' && !explicitlyConfirmedPlainName) {
    const details = Object.values(check.selectedScore.parts).filter((p) => p.verdict === 'mismatch').map((p) => p.reason);
    if (check.competingIdentity) details.push('다른 저장 명의와 일치');
    throw new ReviewerOrderIdentityError('IDENTITY_MISMATCH',
      `선택 명의의 주문인지 확인할 수 없습니다: ${details.join(' · ')}. 수취인과 연락처를 확인해주세요.`, 409);
  }
  if (check.reasonCodes.includes('masked_address_ambiguous')) {
    throw new ReviewerOrderIdentityError('IDENTITY_FIELDS_REQUIRED', '배송주소가 가려져 있어 어느 주소인지 알 수 없어요. 「내 정보에서 선택」으로 실제 배송주소를 골라주세요.', 409);
  }
  if (check.reasonCodes.includes('delivery_address_changed')
      && (maskedText.hasMask(check.selectedScore.fields.recipient, 'recipient') || maskedText.hasMask(check.selectedScore.fields.phone, 'phone'))) {
    throw new ReviewerOrderIdentityError('IDENTITY_FIELDS_REQUIRED', maskedText.MASK_MESSAGE, 409);
  }
  reasonCodes = [...new Set(reasonCodes.concat(check.reasonCodes))];
  boundHash = submissionIdentityHash(body.formFields || {});
  const approvalToken = signScoped({
    purpose: PURPOSE_APPROVAL, mode, ownerReviewerId: context.owner.id,
    applicationId: context.application.id, campaignId: context.application.campaign_id,
    selectedIdentityHash: stableHash(context.selected.identityKey), profileHash: profileHash(context.selected),
    imageHash, extractedFieldsHash: extractedHash, submissionIdentityHash: boundHash,
  }, '20m');
  await audit({ context, status: 'MANUAL_CONFIRMED', approvalMode: mode, reasonCodes, imageHash, extractedHash });
  return { ok: true, status: 'MANUAL_CONFIRMED', mode, approvalToken };
}

async function verifyApprovalForSubmission(body, reviewer, db = pool) {
  const context = await resolveApplicationIdentity(contextArgs(body, reviewer), db);
  const approval = verifyScoped(body.identityApprovalToken, PURPOSE_APPROVAL);
  const mismatch = String(approval.ownerReviewerId) !== String(context.owner.id)
    || Number(approval.applicationId) !== Number(context.application.id)
    || String(approval.campaignId) !== String(context.application.campaign_id)
    || approval.selectedIdentityHash !== stableHash(context.selected.identityKey)
    || approval.profileHash !== profileHash(context.selected)
    || approval.submissionIdentityHash !== submissionIdentityHash(body);
  if (mismatch) throw new ReviewerOrderIdentityError('IDENTITY_APPROVAL_STALE', '명의 확인 후 입력값 또는 저장 정보가 변경되었습니다. 다시 확인해주세요.', 409);
  return { context, approval };
}

/**
 * 조각 3-1(결정 178): 과거 구매 기록의 명의 이름표를 "칸 순번" 해시 → 카드 번호 해시로 옮긴다.
 * ★ 옛 해시가 **지금 목록의 같은 칸**(이름·번호·순번 모두 같음)과 맞을 때만 옮긴다 — 그래야 같은 사람이다.
 *   이미 순서가 바뀌어 맞는 칸이 없는 기록은 건드리지 않고 건수로 보고한다(추측 금지).
 * ★ dryRun 기본 · 소유자마다 한 트랜잭션 · 여러 번 돌려도 결과 같음.
 */
async function rebindLegacySubHashes({ db = pool, dryRun = true } = {}) {
  const selfHash = stableHash('self');
  const { rows } = await db.query(
    `SELECT owner_reviewer_id AS owner, participant_identity_key_hash AS hash, COUNT(*)::int AS n
       FROM order_submissions
      WHERE owner_reviewer_id IS NOT NULL AND NULLIF(participant_identity_key_hash, '') IS NOT NULL
        AND participant_identity_key_hash <> $1
      GROUP BY 1, 2`, [selfHash]);
  const byOwner = new Map();
  for (const r of rows) {
    const k = String(r.owner);
    if (!byOwner.has(k)) byOwner.set(k, []);
    byOwner.get(k).push(r);
  }
  const out = { ok: true, dryRun: !!dryRun, owners: byOwner.size, orders: 0, movable: 0, moved: 0,
    alreadyCard: 0, noMatch: 0, noCard: 0, failed: [] };
  for (const [ownerId, list] of byOwner) {
    let identities;
    try { ({ identities } = await loadOwnerProfile(ownerId, db)); }
    catch (err) { out.failed.push({ ownerId, code: err.code || 'load_failed' }); continue; }
    const cardHashes = new Set(identities.filter((i) => i.cardId).map((i) => stableHash(i.identityKey)));
    const plan = new Map(); // legacyHash -> cardHash
    for (const i of identities) {
      if (i.type !== 'sub' || !i.legacyIdentityKey) continue;
      const lh = stableHash(i.legacyIdentityKey);
      plan.set(lh, i.cardId ? stableHash(i.identityKey) : null);
    }
    const moves = [];
    for (const r of list) {
      out.orders += r.n;
      if (cardHashes.has(r.hash)) { out.alreadyCard += r.n; continue; }
      if (!plan.has(r.hash)) { out.noMatch += r.n; continue; }
      const to = plan.get(r.hash);
      if (!to) { out.noCard += r.n; continue; }
      out.movable += r.n;
      moves.push({ from: r.hash, to });
    }
    if (dryRun || !moves.length) continue;
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      for (const m of moves) {
        const u = await client.query(
          `UPDATE order_submissions SET participant_identity_key_hash = $3
            WHERE owner_reviewer_id = $1 AND participant_identity_key_hash = $2`, [ownerId, m.from, m.to]);
        out.moved += u.rowCount;
      }
      await client.query('COMMIT');
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
      out.failed.push({ ownerId, code: err.code || 'update_failed' });
    } finally { client.release(); }
  }
  logger.info(`[identity-cards] rebind dryRun=${out.dryRun} orders=${out.orders} movable=${out.movable} moved=${out.moved} already=${out.alreadyCard} noMatch=${out.noMatch} noCard=${out.noCard} failed=${out.failed.length}`);
  return out;
}

module.exports = {
  ReviewerOrderIdentityError,
  isEnabled,
  fieldsObject,
  fieldsHash,
  submissionIdentityHash,
  hashImageBase64,
  issueExtractionProof,
  readApprovalImageHash,
  verifyExtractionProof,
  issueDeliveryMemoProof,
  readDeliveryMemoProof,
  issueSecondCaptureProof,
  readSecondCaptureProof,
  loadOwnerProfile,
  getSecureProfile,
  saveShoppingId,
  saveIdentityAddress,
  resolveApplicationIdentity,
  maskedCompatible,
  maskedNameOcrNearMiss,
  plainNameOcrCorrectionCandidate,
  canReviewMaskedNameOcrCorrection,
  canReviewPlainNameOcrCorrection,
  evaluateSelectedIdentity,
  loadOrderInfoSuggestions,
  getParticipationIdentityContext,
  matchCapture,
  manualConfirm,
  verifyApprovalForSubmission,
  rebindLegacySubHashes,
  _test: { legacyIdentityKey, stableHash, profileHash },
};
