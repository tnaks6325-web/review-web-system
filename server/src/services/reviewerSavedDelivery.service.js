'use strict';
/**
 * 저장된 배송정보 — 리뷰어(명의)당 「받는 분 · 연락처 · 주소」 한 묶음을 최대 5개 (결정 474).
 *
 * ★ 새 표를 만들지 않는다 — 결정 226 의 본계정 추가 배송지 표(reviewer_delivery_addresses, 97행)를 확장해 쓴다(사본 금지).
 *    migration 236 이 칸 3개(phone · scope_key · updated_at)와 source 허용값 'user' 를 더했다. 옛 97행은 scope_key='self'·phone='' 그대로 목록에 보인다.
 * ★ 명의별로 나눈다(결정 181 ④ — 다른 명의 주소를 섞지 않는다): scope_key = 'self'(본계정) | 'card:<명의 카드 번호>'(타계정).
 *    카드 번호를 못 구하는 타계정은 저장 자리가 없다(unavailable — 화면은 저장 버튼을 숨기고, 직접 입력은 그대로 된다).
 * ★ 명의 확인(profileHash·등록 주소 인정)이 읽는 것은 loadDeliveryAddresses 한 곳이고 거기는 source='fold' 만 읽는다 —
 *    사용자가 저장·고치기·지우기를 해도 명의 확인 증명이 낡아지거나 임의 주소가 「등록 주소」로 인정되지 않는다.
 * ★ 가림(*) 값은 저장하지 않는다(maskedText 단일 출처). 옛 줄에 가림이 남아 있으면 지우지 않고 읽을 때 needsFix 로 표시한다.
 * ★ 로그에 이름·연락처·주소 값을 남기지 않는다.
 */
const pool = require('../db/pool');
const maskedText = require('../utils/maskedText');
const { logger } = require('../utils/logger');

const MAX_SAVED = 5;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class SavedDeliveryError extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message);
    this.code = code;
    this.status = status;
    Object.assign(this, extra);
  }
}

// reviewerIdentityFold.addrKey 와 같은 규칙(같은 소유자·같은 주소·같은 받는 사람은 한 줄 — 옛 UNIQUE 색인이 이 키에 기댄다).
const addrKey = (v) => String(v == null ? '' : v).toLowerCase().replace(/[()\[\],./·]/g, ' ').replace(/\s+/g, ' ').trim();
const digits = (v) => String(v == null ? '' : v).replace(/\D/g, '');
const cleanText = (v) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();

/** 입력 검증 — 통과하면 정리된 값, 아니면 SavedDeliveryError. */
function validateInput(input) {
  const recipient = cleanText(input && input.recipient);
  const phone = digits(input && input.phone);
  const address = cleanText(input && input.address);
  if (!recipient || !phone || !address) {
    throw new SavedDeliveryError('SAVED_DELIVERY_FIELDS_REQUIRED', '받는 분·연락처·주소를 모두 채워 주세요.', 400);
  }
  const masked = maskedText.maskedReject({ recipient, phone: String(input && input.phone || ''), address });
  if (masked) throw new SavedDeliveryError(masked.code, masked.error, 400, { field: masked.field });
  if (recipient.length > 30) throw new SavedDeliveryError('SAVED_DELIVERY_INVALID', '받는 분 이름은 30자까지 적을 수 있어요.', 400, { field: 'recipient' });
  if (phone.length < 9 || phone.length > 12) throw new SavedDeliveryError('SAVED_DELIVERY_INVALID', '연락처를 확인해 주세요.', 400, { field: 'phone' });
  if (address.length < 5 || address.length > 300) throw new SavedDeliveryError('SAVED_DELIVERY_INVALID', '배송 주소를 확인해 주세요 (5~300자).', 400, { field: 'address' });
  return { recipient, phone, address, addressKey: addrKey(address) };
}

/** 줄을 화면으로 내보내는 모양 — 읽을 때 가림 여부를 판정한다(저장값은 바꾸지 않는다). */
function publicRow(row) {
  const recipient = String(row.recipient || '');
  const phone = String(row.phone || '');
  const address = String(row.address || '');
  const needsFix = maskedText.maskedFields({ recipient, phone, address });
  return { id: String(row.id), recipient, phone, address, needsFix, updatedAt: row.updated_at || row.created_at || null };
}

/** 이 소유자·이 명의 범위의 저장 목록 — 최근에 손댄 것 먼저. 표·칸이 아직 없으면(배포 순서) 빈 목록 + ready:false. */
async function listForScope(db, ownerId, scopeKey) {
  if (!UUID_RE.test(String(ownerId || '')) || !scopeKey) return { ready: !!scopeKey, items: [] };
  try {
    const { rows } = await db.query(
      `SELECT id, recipient, phone, address, created_at, updated_at
         FROM reviewer_delivery_addresses
        WHERE owner_reviewer_id = $1 AND scope_key = $2
        ORDER BY COALESCE(updated_at, created_at) DESC, id DESC`, [ownerId, scopeKey]);
    return { ready: true, items: rows.map(publicRow) };
  } catch (err) {
    if (err && ['42P01', '42703'].includes(err.code)) return { ready: false, items: [] };
    logger.warn(`[saved-delivery] 목록 조회 실패(빈 목록으로): ${err && err.code || ''}`);
    return { ready: false, items: [] };
  }
}

/** 명의 → 저장 범위. 본계정 'self' · 카드 번호가 있는 타계정 'card:<id>' · 그 밖은 null(저장 자리 없음). */
function scopeKeyOf(identity) {
  if (!identity) return null;
  if (identity.type === 'self') return 'self';
  return identity.cardId ? `card:${identity.cardId}` : null;
}

/** identityKey 로 이 소유자의 명의를 찾아 저장 범위를 정한다. 못 찾으면 404, 저장 자리가 없는 명의면 scopeKey=null. */
async function resolveScope(client, ownerId, identityKey) {
  const { loadOwnerProfile } = require('./reviewerOrderIdentity.service');
  const { identities } = await loadOwnerProfile(ownerId, client);
  const wanted = String(identityKey || '');
  let matches = identities.filter((item) => item.identityKey === wanted);
  if (!matches.length && wanted) matches = identities.filter((item) => item.legacyIdentityKey === wanted);
  if (matches.length !== 1) throw new SavedDeliveryError('IDENTITY_NOT_FOUND', '저장할 명의를 찾을 수 없습니다.', 404);
  const identity = matches[0];
  return { identity, scopeKey: scopeKeyOf(identity) };
}

async function withOwnerLock(ownerId, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // 같은 리뷰어의 동시 저장이 5개 상한을 함께 넘지 못하게 소유자 행을 잠근다(주소 [저장]·내정보 저장과 같은 잠금).
    await client.query('SELECT 1 FROM reviewers WHERE id = $1 FOR NO KEY UPDATE', [ownerId]);
    const out = await work(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    throw err;
  } finally { client.release(); }
}

function assertOwner(ownerId) {
  if (!UUID_RE.test(String(ownerId || ''))) throw new SavedDeliveryError('REVIEWER_AUTH_INVALID', '리뷰어 로그인이 필요합니다.', 401);
}
function assertScope(scopeKey) {
  if (!scopeKey) throw new SavedDeliveryError('SAVED_DELIVERY_UNAVAILABLE', '이 명의는 아직 저장할 수 없어요. 내 정보에서 확인해 주세요.', 409);
}
function mapDbError(err) {
  if (err && ['42P01', '42703'].includes(err.code)) {
    return new SavedDeliveryError('SAVED_DELIVERY_NOT_READY', '저장 기능을 준비 중이에요. 잠시 뒤 다시 시도해 주세요.', 503);
  }
  return err;
}

async function list(ownerId, identityKey) {
  assertOwner(ownerId);
  const { scopeKey } = await resolveScope(pool, ownerId, identityKey);
  const out = await listForScope(pool, ownerId, scopeKey);
  return { ok: true, ready: out.ready, available: !!scopeKey, max: MAX_SAVED, items: out.items };
}

async function create(ownerId, identityKey, input) {
  assertOwner(ownerId);
  const v = validateInput(input);
  try {
    return await withOwnerLock(ownerId, async (client) => {
      const { scopeKey } = await resolveScope(client, ownerId, identityKey);
      assertScope(scopeKey);
      const { rows: existing } = await client.query(
        `SELECT id, scope_key FROM reviewer_delivery_addresses
          WHERE owner_reviewer_id = $1 AND address_key = $2 AND recipient = $3`, [ownerId, v.addressKey, v.recipient]);
      if (existing.length && existing[0].scope_key !== scopeKey) {
        throw new SavedDeliveryError('SAVED_DELIVERY_DUPLICATE', '같은 받는 분·주소가 다른 명의에 이미 저장돼 있어요.', 409);
      }
      if (!existing.length) {
        const { rows: [cnt] } = await client.query(
          `SELECT COUNT(*)::int AS n FROM reviewer_delivery_addresses WHERE owner_reviewer_id = $1 AND scope_key = $2`, [ownerId, scopeKey]);
        if (cnt.n >= MAX_SAVED) {
          throw new SavedDeliveryError('SAVED_DELIVERY_FULL', `저장은 ${MAX_SAVED}개까지예요. 하나를 지운 뒤 저장해 주세요.`, 409, { max: MAX_SAVED });
        }
      }
      // 같은 받는 분·같은 주소는 한 줄 — 연락처만 새 값으로 갱신(옛 UNIQUE 색인 그대로 사용).
      //   옛 정리(fold) 줄은 주소 글자·출처를 그대로 둔다(명의 확인이 읽는 줄이라 모양을 바꾸지 않는다).
      const { rows: [row] } = await client.query(
        `INSERT INTO reviewer_delivery_addresses (owner_reviewer_id, recipient, phone, address, address_key, source, scope_key, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'user', $6, NOW())
         ON CONFLICT (owner_reviewer_id, address_key, recipient)
         DO UPDATE SET phone = EXCLUDED.phone, updated_at = NOW(),
                       address = CASE WHEN reviewer_delivery_addresses.source = 'user' THEN EXCLUDED.address ELSE reviewer_delivery_addresses.address END
         RETURNING id`, [ownerId, v.recipient, v.phone, v.address, v.addressKey, scopeKey]);
      const out = await listForScope(client, ownerId, scopeKey);
      return { ok: true, id: String(row.id), max: MAX_SAVED, items: out.items };
    });
  } catch (err) { throw mapDbError(err); }
}

async function update(ownerId, identityKey, id, input) {
  assertOwner(ownerId);
  const rowId = String(id || '');
  if (!/^[0-9]{1,18}$/.test(rowId)) throw new SavedDeliveryError('SAVED_DELIVERY_NOT_FOUND', '저장된 정보를 찾을 수 없어요.', 404);
  const v = validateInput(input);
  try {
    return await withOwnerLock(ownerId, async (client) => {
      const { scopeKey } = await resolveScope(client, ownerId, identityKey);
      assertScope(scopeKey);
      // ★ 소유자·범위 조건으로만 고친다 — 다른 리뷰어·다른 명의의 줄 번호로는 0행(404).
      let res;
      try {
        res = await client.query(
          `UPDATE reviewer_delivery_addresses
              SET recipient = $4, phone = $5, address = $6, address_key = $7, source = 'user', decision_id = NULL, updated_at = NOW()
            WHERE id = $1 AND owner_reviewer_id = $2 AND scope_key = $3
            RETURNING id`, [rowId, ownerId, scopeKey, v.recipient, v.phone, v.address, v.addressKey]);
      } catch (err) {
        if (err && err.code === '23505') throw new SavedDeliveryError('SAVED_DELIVERY_DUPLICATE', '같은 받는 분·주소가 이미 저장돼 있어요.', 409);
        throw err;
      }
      if (!res.rowCount) throw new SavedDeliveryError('SAVED_DELIVERY_NOT_FOUND', '저장된 정보를 찾을 수 없어요.', 404);
      const out = await listForScope(client, ownerId, scopeKey);
      return { ok: true, id: rowId, max: MAX_SAVED, items: out.items };
    });
  } catch (err) { throw mapDbError(err); }
}

async function remove(ownerId, identityKey, id) {
  assertOwner(ownerId);
  const rowId = String(id || '');
  if (!/^[0-9]{1,18}$/.test(rowId)) throw new SavedDeliveryError('SAVED_DELIVERY_NOT_FOUND', '저장된 정보를 찾을 수 없어요.', 404);
  try {
    return await withOwnerLock(ownerId, async (client) => {
      const { scopeKey } = await resolveScope(client, ownerId, identityKey);
      assertScope(scopeKey);
      const res = await client.query(
        `DELETE FROM reviewer_delivery_addresses WHERE id = $1 AND owner_reviewer_id = $2 AND scope_key = $3`, [rowId, ownerId, scopeKey]);
      if (!res.rowCount) throw new SavedDeliveryError('SAVED_DELIVERY_NOT_FOUND', '저장된 정보를 찾을 수 없어요.', 404);
      const out = await listForScope(client, ownerId, scopeKey);
      return { ok: true, max: MAX_SAVED, items: out.items };
    });
  } catch (err) { throw mapDbError(err); }
}

module.exports = { MAX_SAVED, scopeKeyOf, SavedDeliveryError, validateInput, listForScope, resolveScope, list, create, update, remove, publicRow, addrKey };
