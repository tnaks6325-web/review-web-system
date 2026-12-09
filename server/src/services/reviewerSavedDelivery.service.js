'use strict';
/**
 * 저장된 배송정보 — 리뷰어(명의)당 「받는 분 · 연락처 · 주소」 한 묶음을 최대 5개 (결정 475).
 *
 * ★ 새 표를 만들지 않는다 — 결정 226 의 본계정 추가 배송지 표(reviewer_delivery_addresses, 97행)를 확장해 쓴다(사본 금지).
 *    migration 236 이 칸 3개(phone · scope_key · updated_at)와 source 허용값 'user' 를 더했다. 옛 97행은 scope_key='self'·phone='' 그대로 목록에 보인다.
 * ★ 명의별로 나눈다(결정 181 ④ — 다른 명의 주소를 섞지 않는다): scope_key = 'self'(본계정) | 'card:<명의 카드 번호>'(타계정).
 *    카드 번호를 못 구하는 타계정은 저장 자리가 없다(unavailable — 화면은 저장 버튼을 숨기고, 직접 입력은 그대로 된다).
 * ★ 명의 확인(profileHash·등록 주소 인정)이 읽는 것은 loadDeliveryAddresses 한 곳이고 거기는 source='fold' 만 읽는다 —
 *    사용자가 저장·고치기·지우기를 해도 명의 확인 증명이 낡아지거나 임의 주소가 「등록 주소」로 인정되지 않는다.
 * ★★ fold 줄(명의 확인 근거)은 **고치지도 지우지도 않는다**(Codex P2 — 줄이 바뀌거나 사라지면 profileHash 가 달라져 이미 받은 승인이 IDENTITY_APPROVAL_STALE 로 거절된다):
 *    · 다른 값으로 고치기 = 옛 fold 줄은 그대로 두고 hidden_at 만 달아 목록에서 뺀 뒤 새 사용자 줄을 만든다.
 *    · 지우기 = hidden_at 만 단다(줄은 남는다). 숨긴 줄은 목록·5개 세기에서 빠지고, 같은 값으로 다시 저장하면 되살아난다.
 *    · 같은 받는 분·같은 주소로 연락처만 고치기 = fold 줄의 연락처 칸만 바꾼다(연락처는 profileHash 에 들어가지 않는다).
 *    · 사용자 줄(source='user')은 종전대로 제자리 고치기·진짜 지우기.
 * ★ 가림(*) 값은 저장하지 않는다(maskedText 단일 출처). 옛 줄에 가림이 남아 있으면 지우지 않고 읽을 때 needsFix 로 표시한다.
 * ★ 로그에 이름·연락처·주소 값을 남기지 않는다.
 * ★ 별명(label · 결정 480 · migration 238)은 화면 표시용 — 명의 확인 근거(profileHash)는 읽지 않는다. 그래서 fold 줄도 별명은 제자리에서 바꾼다.
 *    본문에 label 칸이 **없으면**(옛 화면·[＋ 저장]·지난 주문 [저장]) 있던 별명을 그대로 둔다 — 옛 화면이 고치기만 해도 별명이 지워지지 않게(배포 스큐).
 */
const pool = require('../db/pool');
const maskedText = require('../utils/maskedText');
const { logger } = require('../utils/logger');

const MAX_SAVED = 5;
const LABEL_MAX = 10;   // 결정 480 — 별명(구분용 · 휴대폰 한 줄)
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
  // 별명 — 칸이 없으면 null(있던 별명 유지) · 빈 글자면 지우기
  const hasLabel = !!input && Object.prototype.hasOwnProperty.call(input, 'label') && input.label != null;
  const label = hasLabel ? cleanText(input.label) : null;
  if (label && Array.from(label).length > LABEL_MAX) throw new SavedDeliveryError('SAVED_DELIVERY_INVALID', `별명은 ${LABEL_MAX}자까지 적을 수 있어요.`, 400, { field: 'label' });
  return { recipient, phone, address, addressKey: addrKey(address), label };
}

/** 줄을 화면으로 내보내는 모양 — 읽을 때 가림 여부를 판정한다(저장값은 바꾸지 않는다). */
function publicRow(row) {
  const recipient = String(row.recipient || '');
  const phone = String(row.phone || '');
  const address = String(row.address || '');
  const needsFix = maskedText.maskedFields({ recipient, phone, address });
  return { id: String(row.id), label: String(row.label || ''), recipient, phone, address, needsFix, updatedAt: row.updated_at || row.created_at || null };
}

/** 이 소유자·이 명의 범위의 저장 목록 — 최근에 손댄 것 먼저. 표·칸이 아직 없으면(배포 순서) 빈 목록 + ready:false. */
async function listForScope(db, ownerId, scopeKey) {
  if (!UUID_RE.test(String(ownerId || '')) || !scopeKey) return { ready: !!scopeKey, items: [] };
  try {
    const { rows } = await db.query(
      `SELECT id, label, recipient, phone, address, created_at, updated_at
         FROM reviewer_delivery_addresses
        WHERE owner_reviewer_id = $1 AND scope_key = $2 AND hidden_at IS NULL
        ORDER BY COALESCE(updated_at, created_at) DESC, id DESC`, [ownerId, scopeKey]);
    return { ready: true, items: rows.map(publicRow) };
  } catch (err) {
    if (err && ['42P01', '42703'].includes(err.code)) return { ready: false, items: [] };
    logger.warn(`[saved-delivery] 목록 조회 실패(빈 목록으로): ${err && err.code || ''}`);
    return { ready: false, items: [] };
  }
}

const phone8Of = (v) => digits(v).slice(-8);
/** 명의 → 저장 범위. 본계정 'self' · 카드 번호가 있는 타계정 'card:<id>' · 그 밖은 null(저장 자리 없음).
 *  ★ 본계정과 **같은 번호인 타계정**(같은 번호 타계정 정리 fold 의 대상 — 결정 226)은 저장 자리를 만들지 않는다 —
 *    정리가 그 칸을 지우면 card:<id> 범위의 줄이 본계정 목록·명의 확인에서 보이지 않는 고아가 된다(Codex P2).
 *    ownerPhone 을 모르면(null) 판정하지 않는다(종전 동작). 직접 입력은 그대로 된다 — 막다른 길 아님. */
function scopeKeyOf(identity, ownerPhone = null) {
  if (!identity) return null;
  if (identity.type === 'self') return 'self';
  if (ownerPhone && phone8Of(identity.phone).length === 8 && phone8Of(identity.phone) === phone8Of(ownerPhone)) return null;
  return identity.cardId ? `card:${identity.cardId}` : null;
}

/** identityKey 로 이 소유자의 명의를 찾아 저장 범위를 정한다. 못 찾으면 404, 저장 자리가 없는 명의면 scopeKey=null. */
async function resolveScope(client, ownerId, identityKey) {
  const { loadOwnerProfile } = require('./reviewerOrderIdentity.service');
  const { owner, identities } = await loadOwnerProfile(ownerId, client);
  const wanted = String(identityKey || '');
  let matches = identities.filter((item) => item.identityKey === wanted);
  if (!matches.length && wanted) matches = identities.filter((item) => item.legacyIdentityKey === wanted);
  if (matches.length !== 1) throw new SavedDeliveryError('IDENTITY_NOT_FOUND', '저장할 명의를 찾을 수 없습니다.', 404);
  const identity = matches[0];
  return { identity, scopeKey: scopeKeyOf(identity, owner && owner.phone) };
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
  return { ok: true, ready: out.ready, available: !!scopeKey, max: MAX_SAVED, labelMax: LABEL_MAX, items: out.items };
}

/* ── 범위 안 핵심 동작(트랜잭션·소유자 잠금은 호출자가 잡는다 — 시험이 최소 표로 바로 부른다) ─────────────── */

async function visibleCount(client, ownerId, scopeKey) {
  const { rows: [cnt] } = await client.query(
    `SELECT COUNT(*)::int AS n FROM reviewer_delivery_addresses WHERE owner_reviewer_id = $1 AND scope_key = $2 AND hidden_at IS NULL`, [ownerId, scopeKey]);
  return cnt.n;
}
const fullError = () => new SavedDeliveryError('SAVED_DELIVERY_FULL', `저장은 ${MAX_SAVED}개까지예요. 하나를 지운 뒤 저장해 주세요.`, 409, { max: MAX_SAVED });
const dupOtherScope = () => new SavedDeliveryError('SAVED_DELIVERY_DUPLICATE', '같은 받는 분·주소가 다른 명의에 이미 저장돼 있어요.', 409);
const dupSame = () => new SavedDeliveryError('SAVED_DELIVERY_DUPLICATE', '같은 받는 분·주소가 이미 저장돼 있어요.', 409);
const notFound = () => new SavedDeliveryError('SAVED_DELIVERY_NOT_FOUND', '저장된 정보를 찾을 수 없어요.', 404);

async function createInScope(client, ownerId, scopeKey, v) {
  const { rows: existing } = await client.query(
    `SELECT id, scope_key, hidden_at FROM reviewer_delivery_addresses
      WHERE owner_reviewer_id = $1 AND address_key = $2 AND recipient = $3`, [ownerId, v.addressKey, v.recipient]);
  if (existing.length && existing[0].scope_key !== scopeKey) throw dupOtherScope();
  // 이미 목록에 보이는 줄의 갱신이면 5개 상한에 걸리지 않는다 · 새 줄이거나 숨겼던 줄을 되살리는 것이면 보이는 줄 수를 센다.
  if ((!existing.length || existing[0].hidden_at) && (await visibleCount(client, ownerId, scopeKey)) >= MAX_SAVED) throw fullError();
  // 같은 받는 분·같은 주소는 한 줄 — 연락처만 새 값으로 갱신(옛 UNIQUE 색인 그대로 사용). 숨겼던 fold 줄이면 되살린다.
  //   옛 정리(fold) 줄은 주소 글자·출처를 그대로 둔다(명의 확인이 읽는 줄이라 모양을 바꾸지 않는다).
  const { rows: [row] } = await client.query(
    `INSERT INTO reviewer_delivery_addresses (owner_reviewer_id, recipient, phone, address, address_key, source, scope_key, updated_at, label)
     VALUES ($1, $2, $3, $4, $5, 'user', $6, NOW(), COALESCE($7::text, ''))
     ON CONFLICT (owner_reviewer_id, address_key, recipient)
     DO UPDATE SET phone = EXCLUDED.phone, updated_at = NOW(), hidden_at = NULL,
                   label = COALESCE($7::text, reviewer_delivery_addresses.label),
                   address = CASE WHEN reviewer_delivery_addresses.source = 'user' THEN EXCLUDED.address ELSE reviewer_delivery_addresses.address END
     RETURNING id`, [ownerId, v.recipient, v.phone, v.address, v.addressKey, scopeKey, v.label]);
  return { id: String(row.id) };
}

async function updateInScope(client, ownerId, scopeKey, rowId, v) {
  // ★ 소유자·범위 조건으로만 찾는다 — 다른 리뷰어·다른 명의의 줄 번호로는 없음(404). 숨긴 줄은 고칠 수 없다.
  const { rows: [row] } = await client.query(
    `SELECT id, recipient, address_key, source, label FROM reviewer_delivery_addresses
      WHERE id = $1 AND owner_reviewer_id = $2 AND scope_key = $3 AND hidden_at IS NULL FOR UPDATE`, [rowId, ownerId, scopeKey]);
  if (!row) throw notFound();
  const label = v.label == null ? String(row.label || '') : v.label;   // 칸이 없으면(옛 화면) 있던 별명 그대로
  if (row.source === 'user') {
    try {
      await client.query(
        `UPDATE reviewer_delivery_addresses
            SET recipient = $2, phone = $3, address = $4, address_key = $5, decision_id = NULL, updated_at = NOW(), label = $6
          WHERE id = $1`, [rowId, v.recipient, v.phone, v.address, v.addressKey, label]);
    } catch (err) {
      if (err && err.code === '23505') throw dupSame();
      throw err;
    }
    return { id: String(rowId) };
  }
  // fold 줄(명의 확인 근거) — 줄 자체는 건드리지 않는다.
  if (row.address_key === v.addressKey && row.recipient === v.recipient) {
    await client.query(`UPDATE reviewer_delivery_addresses SET phone = $2, label = $3, updated_at = NOW() WHERE id = $1`, [rowId, v.phone, label]);   // 연락처·별명은 승인 증명에 들어가지 않는다
    return { id: String(rowId) };
  }
  const { rows: [clash] } = await client.query(
    `SELECT id, scope_key, hidden_at FROM reviewer_delivery_addresses WHERE owner_reviewer_id = $1 AND address_key = $2 AND recipient = $3`, [ownerId, v.addressKey, v.recipient]);
  if (clash && (clash.scope_key !== scopeKey || !clash.hidden_at)) throw clash.scope_key !== scopeKey ? dupOtherScope() : dupSame();
  await client.query(`UPDATE reviewer_delivery_addresses SET hidden_at = NOW(), updated_at = NOW() WHERE id = $1`, [rowId]);   // 고친 값으로 대체 — 옛 fold 줄은 목록에서만 뺀다
  if (clash) {   // 같은 값의 숨긴 fold 줄이 이미 있으면 새 줄 대신 그 줄을 되살린다(유일 색인 · 보이는 줄 수는 그대로)
    await client.query(`UPDATE reviewer_delivery_addresses SET phone = $2, label = $3, hidden_at = NULL, updated_at = NOW() WHERE id = $1`, [clash.id, v.phone, label]);
    return { id: String(clash.id) };
  }
  const { rows: [created] } = await client.query(
    `INSERT INTO reviewer_delivery_addresses (owner_reviewer_id, recipient, phone, address, address_key, source, scope_key, updated_at, label)
     VALUES ($1, $2, $3, $4, $5, 'user', $6, NOW(), $7) RETURNING id`, [ownerId, v.recipient, v.phone, v.address, v.addressKey, scopeKey, label]);
  return { id: String(created.id) };
}

async function removeInScope(client, ownerId, scopeKey, rowId) {
  const { rows: [row] } = await client.query(
    `SELECT id, source FROM reviewer_delivery_addresses WHERE id = $1 AND owner_reviewer_id = $2 AND scope_key = $3 AND hidden_at IS NULL FOR UPDATE`, [rowId, ownerId, scopeKey]);
  if (!row) throw notFound();
  if (row.source === 'user') await client.query(`DELETE FROM reviewer_delivery_addresses WHERE id = $1`, [rowId]);
  else await client.query(`UPDATE reviewer_delivery_addresses SET hidden_at = NOW(), updated_at = NOW() WHERE id = $1`, [rowId]);   // fold 줄은 숨기기만 — 명의 확인 근거는 그대로
}

async function create(ownerId, identityKey, input) {
  assertOwner(ownerId);
  const v = validateInput(input);
  try {
    return await withOwnerLock(ownerId, async (client) => {
      const { scopeKey } = await resolveScope(client, ownerId, identityKey);
      assertScope(scopeKey);
      const { id } = await createInScope(client, ownerId, scopeKey, v);
      const out = await listForScope(client, ownerId, scopeKey);
      return { ok: true, id, max: MAX_SAVED, labelMax: LABEL_MAX, items: out.items };
    });
  } catch (err) { throw mapDbError(err); }
}

async function update(ownerId, identityKey, id, input) {
  assertOwner(ownerId);
  const rowId = String(id || '');
  if (!/^[0-9]{1,18}$/.test(rowId)) throw notFound();
  const v = validateInput(input);
  try {
    return await withOwnerLock(ownerId, async (client) => {
      const { scopeKey } = await resolveScope(client, ownerId, identityKey);
      assertScope(scopeKey);
      const { id: newId } = await updateInScope(client, ownerId, scopeKey, rowId, v);
      const out = await listForScope(client, ownerId, scopeKey);
      return { ok: true, id: newId, max: MAX_SAVED, labelMax: LABEL_MAX, items: out.items };
    });
  } catch (err) { throw mapDbError(err); }
}

async function remove(ownerId, identityKey, id) {
  assertOwner(ownerId);
  const rowId = String(id || '');
  if (!/^[0-9]{1,18}$/.test(rowId)) throw notFound();
  try {
    return await withOwnerLock(ownerId, async (client) => {
      const { scopeKey } = await resolveScope(client, ownerId, identityKey);
      assertScope(scopeKey);
      await removeInScope(client, ownerId, scopeKey, rowId);
      const out = await listForScope(client, ownerId, scopeKey);
      return { ok: true, max: MAX_SAVED, labelMax: LABEL_MAX, items: out.items };
    });
  } catch (err) { throw mapDbError(err); }
}

module.exports = { MAX_SAVED, LABEL_MAX, scopeKeyOf, SavedDeliveryError, validateInput, listForScope, resolveScope, list, create, update, remove, publicRow, addrKey,
  createInScope, updateInScope, removeInScope, visibleCount };
