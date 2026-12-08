/**
 * ═══════════════════════════════════════════════════════════
 * identity.service.js — 구매양식 제출자 신원/유사도 검증
 *
 * 목적: 구매양식 제출값(캡처 AI 추출값 우선, 없으면 폼 입력값)을
 *       리뷰어 내정보(사용자명/전화/주소/계좌) 및 타계정(sub_accounts)과
 *       대조하여 "누구의 참여건인지" 판별한다.
 *
 * 판정 결과(status):
 *  - SELF          : 본인 정보와 일치 (이름+전화 일치, 주소/계좌 통과)
 *  - SUB           : 등록된 타계정과 일치
 *  - NEED_CONFIRM  : 이름+전화는 본인/타계정과 일치하지만 주소·계좌
 *                    유사도가 낮음 → 리뷰어 확인 후 제출(identityConfirmed)
 *  - NEED_SUB_REGISTER : 본인·타계정 어느 쪽과도 불일치(다른 사람 정보)
 *                    → "타계정으로 등록할까요?" 유도
 *
 * 주소 유사도: 휴리스틱(호수·동 숫자 + 문자 바이그램) 1차 →
 *              애매(uncertain)하면 Gemini 텍스트 판정(verifyAddressMatch) 보완.
 *              Gemini 실패 시 uncertain은 NEED_CONFIRM(소프트)로 처리 — 하드차단 없음.
 *
 * ★ fail-open 원칙: 이 모듈의 내부 오류가 주문 접수를 막아선 안 된다.
 *   호출부(submit.routes)는 try/catch로 감싸고 오류 시 통과시킨다.
 * ═══════════════════════════════════════════════════════════
 */
const { logger } = require('../utils/logger');

/* ── 정규화 헬퍼 ─────────────────────────────────────────── */

/** 이름 정규화: NFC(완성형) + 공백 제거 + trim (한글 이름 비교용)
 *  ★ 결정 448 리뷰 보강 — 로그인표 이름은 NFC 로 돌려주므로(utils/reviewerName) 저장된 NFD 이름과도 같은 이름으로 본다.
 *    글자 조합만 정리한다(표준 동등) — 다른 이름이 같아지지 않는다. 이름 비교의 단일 출처 — 사본 금지. */
function normName(s) {
  return String(s || '').normalize('NFC').replace(/\s+/g, '').trim();
}

/** 전화 정규화: 숫자만 남기고 뒤 8자리 */
function normPhone8(s) {
  return String(s || '').replace(/[^0-9]/g, '').slice(-8);
}

/** 계좌 정규화: 숫자만 */
function normAccount(s) {
  return String(s || '').replace(/[^0-9]/g, '');
}

/** 주소 정규화: 소문자, 특수문자→공백, 공백 압축 */
function normAddress(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[()\[\],./·]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/* ── 주소 유사도 (휴리스틱) ──────────────────────────────── */

/** 호수 추출: "728호" → "728" (없으면 '') */
function extractHo(addr) {
  const m = normAddress(addr).match(/(\d{1,5})\s*호(?![가-힣0-9])/);
  return m ? m[1] : '';
}

/** 동(건물동) 추출: "101동" → "101" — 숫자+동 형태만.
 *  ★ 법정동 끝 숫자 오탐 방지: "성수1동"의 '1'처럼 앞이 한글/숫자인 경우 제외 (lookbehind) */
function extractDong(addr) {
  const m = normAddress(addr).match(/(?<![가-힣0-9])(\d{1,4})\s*동(?![가-힣0-9])/);
  return m ? m[1] : '';
}

/** 문자열 바이그램 집합 (공백 제거 후) */
function _bigrams(s) {
  const t = String(s || '').replace(/\s+/g, '');
  const set = new Set();
  for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2));
  return set;
}

/** 바이그램 자카드 유사도 0~1 */
function bigramJaccard(a, b) {
  const A = _bigrams(a);
  const B = _bigrams(b);
  if (A.size === 0 && B.size === 0) return 1;
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / (A.size + B.size - inter);
}

/**
 * 주소 유사도 휴리스틱 판정.
 * @returns {{ verdict: 'match'|'uncertain'|'mismatch', score: number, reason: string }}
 *
 * 규칙:
 *  - 양쪽 다 호수가 있는데 다르면 → mismatch (다른 유닛)
 *  - 호수 일치 + 바이그램 유사도 ≥ 0.25 → match
 *    (예: "서면다인로얄팰리스 728호" ≈ "서면팰리스 728호" — 축약 표기 허용)
 *  - 호수 없이 바이그램 유사도 ≥ 0.6 → match
 *  - 바이그램 유사도 ≤ 0.12 (공통 특징 거의 없음) → mismatch
 *  - 그 외 → uncertain (Gemini 보완 대상: 도로명↔지번 완전 상이 표기 등)
 */
function addressHeuristic(a, b) {
  const na = normAddress(a);
  const nb = normAddress(b);
  if (!na || !nb) return { verdict: 'uncertain', score: 0, reason: '주소 없음' };
  if (na === nb) return { verdict: 'match', score: 1, reason: '완전 일치' };

  const hoA = extractHo(na), hoB = extractHo(nb);
  const dongA = extractDong(na), dongB = extractDong(nb);
  const sim = bigramJaccard(na, nb);

  // 호수 둘 다 존재 + 불일치 = 다른 유닛
  if (hoA && hoB && hoA !== hoB) {
    return { verdict: 'mismatch', score: sim, reason: `호수 불일치 (${hoA}호 ≠ ${hoB}호)` };
  }
  // 동 둘 다 존재 + 불일치 → 유닛 다름 (호수 일치여도 동이 다르면 다른 집)
  if (dongA && dongB && dongA !== dongB) {
    return { verdict: 'mismatch', score: sim, reason: `동 불일치 (${dongA}동 ≠ ${dongB}동)` };
  }
  // 호수 일치 → 건물명 축약 표기 허용 (낮은 임계값)
  if (hoA && hoB && hoA === hoB) {
    if (sim >= 0.25) return { verdict: 'match', score: sim, reason: `호수 일치 + 유사도 ${sim.toFixed(2)}` };
    return { verdict: 'uncertain', score: sim, reason: `호수 일치, 유사도 낮음 ${sim.toFixed(2)} (도로명↔지번 가능)` };
  }
  // 호수 정보 없는 일반 비교
  if (sim >= 0.6) return { verdict: 'match', score: sim, reason: `유사도 ${sim.toFixed(2)}` };
  if (sim <= 0.12) return { verdict: 'mismatch', score: sim, reason: `유사도 매우 낮음 ${sim.toFixed(2)}` };
  return { verdict: 'uncertain', score: sim, reason: `유사도 애매 ${sim.toFixed(2)}` };
}

/**
 * 주소 동일성 최종 판정 — 휴리스틱 1차, uncertain이면 Gemini 보완.
 * Gemini 실패/미설정 시 휴리스틱 verdict 그대로 반환(폴백).
 * @param {object} opts
 *   - useGemini: false면 휴리스틱만 사용 (제출 핫패스 — 지연/비결정성 차단, precheck 전용으로 Gemini 사용)
 * @returns {{ verdict: 'match'|'uncertain'|'mismatch', score, reason, geminiUsed: boolean }}
 */
async function addressSame(a, b, { name = '', phone = '', useGemini = true } = {}) {
  const h = addressHeuristic(a, b);
  if (h.verdict !== 'uncertain') return { ...h, geminiUsed: false };
  if (!useGemini) return { ...h, geminiUsed: false };

  // 애매 → Gemini 판정 (기존 nc모드 동일인 검증 프롬프트 재사용)
  try {
    const { verifyAddressMatch } = require('./gemini.service');
    const r = await verifyAddressMatch(
      { recipient: name, phone, address: a },
      { recipient: name, phone, address: b }
    );
    // A zero-confidence / parse-failed answer is not evidence of a different address.
    if (r && r.ok && r.confidence !== 0 && r.parseFailed !== true && typeof r.isSamePerson === 'boolean') {
      return {
        verdict: r.isSamePerson ? 'match' : 'mismatch',
        score: h.score,
        reason: `AI 판정: ${r.reason || (r.isSamePerson ? '동일 주소' : '다른 주소')}`,
        geminiUsed: true,
      };
    }
  } catch (err) {
    logger.warn(`[identity] Gemini 주소판정 실패(휴리스틱 폴백): ${err.message}`);
  }
  return { ...h, geminiUsed: false }; // uncertain 유지 → 호출부에서 NEED_CONFIRM 처리
}

/* ── 프로필 완비 체크 ────────────────────────────────────── */

/**
 * 내정보(사용자명/전화번호/주소/계좌) 완비 여부.
 * @param {object} reviewer — reviewers 행 (name, phone, phone8, address, bank_name, bank_account, account_holder)
 * @returns {string[]} 미등록 항목 라벨 배열 (빈 배열 = 완비)
 */
function profileMissing(reviewer) {
  const missing = [];
  if (!normName(reviewer?.name)) missing.push('사용자명');
  if (!normPhone8(reviewer?.phone || reviewer?.phone8)) missing.push('전화번호');
  if (!String(reviewer?.address || '').trim()) missing.push('주소');
  const hasBank = String(reviewer?.bank_name || '').trim()
    && String(reviewer?.bank_account || '').trim()
    && String(reviewer?.account_holder || '').trim();
  if (!hasBank) missing.push('계좌');
  return missing;
}

/**
 * 참여·제출 게이트용 내정보 완비 — 주소는 요구하지 않는다(조각 5 · 결정 기록 181, 사용자 확정 2026-09-26).
 * ★ 주소는 참여 뒤 구매양식에서 주문 캡처로 읽은 주소를 명의별로 [저장]해 채운다. 주문 칸의 배송주소는 제출 필수
 *   (FIELDS_REQUIRED)라 주소 없는 주문은 여전히 들어오지 않는다.
 * ★ profileMissing 자체는 바꾸지 않는다 — 내정보 화면의 "미등록" 표시는 4종 그대로.
 */
function participationProfileMissing(reviewer) {
  return profileMissing(reviewer).filter((label) => label !== '주소');
}

/** 소유자 sub_accounts에서 명의(이름 정확일치 + phone8 정확일치) 탐색 — 타계정 참여(063) apply 게이트용.
 *  resolveOrderIdentity의 SUB 매칭과 동일 정규화(normName/normPhone8) — apply·submit 판정 드리프트 금지.
 *  순수함수(DB/네트워크 없음). 문자열(이중 인코딩) sub_accounts도 벨트로 파싱.
 *  @returns {{index:number, sub:object}|null} */
function findSubAccount(subs, name, phone8) {
  const n = normName(name);
  const p8 = normPhone8(phone8);
  if (!n || p8.length !== 8) return null;
  let list = subs;
  if (typeof list === 'string') { try { list = JSON.parse(list); } catch (_) { return null; } }
  if (!Array.isArray(list)) return null;
  for (let i = 0; i < list.length; i++) {
    const s = list[i] || {};
    if (normName(s.name) === n && normPhone8(s.phone) === p8) return { index: i, sub: s };
  }
  return null;
}

/**
 * 결정 226 — 본인 등록번호로 받은 주문 = 본인 주문(받는 사람 이름만 다름). 사용자 확정 2026-10-12.
 * ★ 가림 없는 전체 번호(10자리 이상)가 본인 번호와 같을 때만 참이다 — 가림·자릿수 부족이면 false(닫힌 쪽).
 *   가린 번호는 구매양식 명의 확인이 "내 번호로 채움 → 확인"(reviewerOrderIdentity)으로 따로 다룬다.
 * ★ 구매양식의 두 판정(옛 판정 resolveOrderIdentity · 참여 명의 확인 evaluateSelectedIdentity)이 함께 쓴다 — 사본 금지.
 */
const { LOOSE_CHAR_RE: OWNER_PHONE_MASK_RE, keepWithMask } = require('../utils/maskedText');   // 결정 475 — 가림 글자 단일 출처
function isOwnerPhoneRecipient(ownerPhone, orderPhone) {
  const raw = String(orderPhone || '');
  if (!raw.trim() || OWNER_PHONE_MASK_RE.test(raw)) return false;
  const d = raw.replace(/\D/g, '');
  const own = normPhone8(ownerPhone);
  return d.length >= 10 && d.length <= 12 && own.length === 8 && d.slice(-8) === own;
}
/**
 * 결정 226 — 가린 번호가 본인 번호와 **자리까지** 맞는지(레드팀 P0: 느슨한 비교는 `010-****-****` 도 맞음으로 봤다).
 * ★ 가림 포함 길이가 본인 번호 전체 자릿수와 같고, 보이는 숫자는 같은 자리끼리 모두 같고,
 *   앞 3자리(010) 밖에서 보이는 숫자가 4개 이상일 때만 참. 그 밖은 false(닫힌 쪽 — 종전 판정).
 */
function isMaskedOwnerPhone(ownerPhone, orderPhone) {
  const raw = String(orderPhone || '');
  if (!OWNER_PHONE_MASK_RE.test(raw)) return false;
  const a = keepWithMask(raw, '0-9');
  const own = String(ownerPhone || '').replace(/\D/g, '');
  if (own.length < 10 || a.length !== own.length) return false;
  let visibleTail = 0;
  for (let i = 0; i < a.length; i++) {
    if (OWNER_PHONE_MASK_RE.test(a[i])) continue;
    if (a[i] !== own[i]) return false;
    if (i >= 3) visibleTail += 1;
  }
  return visibleTail >= 4;
}

/* ── 신원 판별 엔진 ─────────────────────────────────────── */

/**
 * 캡처 추출값과 폼 입력값 중 신원 대조에 쓸 값을 선택.
 * ★ 마스킹(`*` 포함)·비정상 추출값은 폼 값으로 폴백 —
 *   쇼핑몰 캡처의 "김*수"/"010-****-5678" 마스킹이 타계정 오판정을 유발하는 것 방지.
 */
function pickIdField(extracted, formValue, { isPhone = false } = {}) {
  const e = String(extracted || '').trim();
  if (!e || e.includes('*')) return String(formValue || '').trim();
  if (isPhone && normPhone8(e).length !== 8) return String(formValue || '').trim();
  return e;
}

/**
 * 주문 1건의 신원 판별.
 * @param {object} reviewer — reviewers 행 (+ sub_accounts 배열 파싱 완료)
 * @param {object} order — { recipient, phone, address, bank, account, depositor,
 *                           extractedRecipient?, extractedPhone?, extractedAddress? }
 * @param {object} opts
 *   - mode: 'precheck'(기본) | 'submit'
 *       precheck: 주소 애매(uncertain) → Gemini 보완, 여전히 애매하면 NEED_CONFIRM(사전 다이얼로그)
 *       submit  : Gemini 미사용(핫패스 지연/비결정성 차단), 애매(uncertain)는 통과 —
 *                 precheck에서 이미 다뤘거나 리뷰어가 확인한 상태이므로 mismatch만 잡는다
 *   - skipDetailChecks: true면 주소/계좌 대조 생략 (identityConfirmed 재제출 — 분류만 수행)
 * @returns {Promise<{status, subIndex, reasons: string[], identity: object}>}
 *   status: 'SELF' | 'SUB' | 'NEED_CONFIRM' | 'NEED_SUB_REGISTER'
 *   identity: 타계정 등록 유도용 파싱된 신원 { name, phone, address, bankName, bankAccount, accountHolder }
 */
/**
 * 결정 226 — 본인 명의 주문의 주소 대조: 등록 주소가 다르면 본계정 추가 배송지(합친 타계정 주소 · reviewer.deliveryAddresses)도 본다.
 * 호출자가 reviewer.deliveryAddresses 를 채운다(없으면 종전과 같다).
 */
async function _registeredAddressCheck(reviewer, idAddr, opts, addrBad) {
  const main = await addressSame(reviewer.address, idAddr, opts);
  if (!addrBad(main.verdict)) return main;
  const extras = (Array.isArray(reviewer.deliveryAddresses) ? reviewer.deliveryAddresses : [])
    .map((extra) => extra && (extra.address || extra)).filter((addr) => addr && typeof addr === 'string');
  // AI 비교는 한 번만(Codex P2 — 제출 전 대조는 주문 5건 × 추가 배송지 수만큼 AI 를 부를 수 있었다): 휴리스틱으로 먼저 전부 본다.
  let firstUncertain = null;
  for (const addr of extras) {
    const h = addressHeuristic(addr, idAddr);
    if (!addrBad(h.verdict)) return { ...h, reason: '등록된 추가 배송지와 일치' };
    if (h.verdict === 'uncertain' && !firstUncertain) firstUncertain = addr;
  }
  if (firstUncertain && opts.useGemini) {
    const v = await addressSame(firstUncertain, idAddr, opts);
    if (!addrBad(v.verdict)) return { ...v, reason: '등록된 추가 배송지와 일치' };
  }
  return main;
}

async function resolveOrderIdentity(reviewer, order, opts = {}) {
  const mode = opts.mode === 'submit' ? 'submit' : 'precheck';
  const useGemini = mode !== 'submit';
  const skipDetail = !!opts.skipDetailChecks;
  // 주소 판정 결과 → 불일치 취급 여부 (submit 모드는 uncertain 통과)
  const addrBad = v => (mode === 'submit' ? v === 'mismatch' : v !== 'match');

  // ★ 캡처 AI 추출값 우선, 단 마스킹(*)·비정상 값은 폼 입력값 폴백
  const pickedName  = pickIdField(order.extractedRecipient, order.recipient);
  const pickedPhone = pickIdField(order.extractedPhone, order.phone, { isPhone: true });
  const pickedAddr  = pickIdField(order.extractedAddress, order.address);
  const idName  = normName(pickedName);
  const idPhone = normPhone8(pickedPhone);
  const idAddr  = pickedAddr;
  const idAcct  = normAccount(order.account);
  const idHolder = normName(order.depositor);

  const identity = {
    name: pickedName,
    phone: pickedPhone,
    address: idAddr,
    bankName: order.bank || '',
    bankAccount: order.account || '',
    accountHolder: order.depositor || '',
  };

  const reasons = [];
  const selfName = normName(reviewer.name);
  const selfPhone = normPhone8(reviewer.phone || reviewer.phone8);
  const subs = Array.isArray(reviewer.sub_accounts) ? reviewer.sub_accounts : [];
  const sameNameCount = (idName && idName === selfName ? 1 : 0)
    + subs.filter((sub) => idName && idName === normName(sub && sub.name)).length;

  // ── 1) 본인 매칭 ──
  // 구매양식 연락처는 주문/배송 연락처다. 같은 이름의 등록 명의가 하나뿐이면
  // 등록 전화번호와 달라도 본인으로 분류하고 주소·계좌 검사는 그대로 유지한다.
  if (idName && idName === selfName
      && ((idPhone && idPhone === selfPhone) || sameNameCount === 1)) {
    if (skipDetail) return { status: 'SELF', subIndex: -1, reasons: [], identity };
    // 주소 대조
    const addrCheck = await _registeredAddressCheck(reviewer, idAddr, { name: identity.name, phone: identity.phone, useGemini }, addrBad);
    // 계좌 대조: 계좌번호 일치 또는 예금주=등록 예금주
    const acctOk = (idAcct && normAccount(reviewer.bank_account) === idAcct)
      || (idHolder && idHolder === normName(reviewer.account_holder));

    if (!addrBad(addrCheck.verdict) && acctOk) {
      return { status: 'SELF', subIndex: -1, reasons: [], identity };
    }
    if (addrBad(addrCheck.verdict)) reasons.push(`등록 주소와 상이: ${addrCheck.reason}`);
    if (!acctOk) reasons.push('등록 계좌(계좌번호/예금주)와 상이');
    if (reasons.length === 0) return { status: 'SELF', subIndex: -1, reasons: [], identity };
    return { status: 'NEED_CONFIRM', subIndex: -1, reasons, identity };
  }

  // ── 1b) 본인 번호로 받은 주문 = 본인 주문(받는 사람 이름만 다름) — 결정 226 ──
  // ★ 근거는 **캡처에서 읽은 번호**만 쓴다(레드팀 P1): 입력칸 번호는 본인 번호가 미리 채워져 있어 증거가 아니다.
  //   전체 번호가 본인 번호 · 또는 가린 번호가 본인 번호와 자리까지 맞고 입력칸이 본인 번호일 때만.
  // ★ 이름·번호가 정확히 맞는 타계정이 있으면 종전대로 그 타계정(2)으로 둔다(레드팀 P1 — 전용 계좌·빈칸 보강 유지).
  const _ownerPhone = reviewer.phone || reviewer.phone8;
  const _exPhone = String(order.extractedPhone || '').trim();
  // 가린 번호는 내 번호 확정이 아니다 — 받는 사람 이름이 저장된 타계정 이름이면 종전대로 그 타계정(아래 2)으로 본다(Codex P1).
  const maskedNamedSub = !!idName && subs.some((sub) => normName(sub && sub.name) === idName);
  const ownerPhoneOrder = isOwnerPhoneRecipient(_ownerPhone, _exPhone)
    || (!maskedNamedSub && isMaskedOwnerPhone(reviewer.phone, _exPhone) && isOwnerPhoneRecipient(_ownerPhone, order.phone));
  const exactSub = ownerPhoneOrder && idName
    && subs.some((sub) => normName(sub && sub.name) === idName && normPhone8(sub && sub.phone) === selfPhone);
  if (ownerPhoneOrder && !exactSub) {
    if (skipDetail) return { status: 'SELF', subIndex: -1, reasons: [], identity };
    const addrCheck = await _registeredAddressCheck(reviewer, idAddr, { name: identity.name, phone: identity.phone, useGemini }, addrBad);
    const acctOk = (idAcct && normAccount(reviewer.bank_account) === idAcct)
      || (idHolder && idHolder === normName(reviewer.account_holder));
    if (!addrBad(addrCheck.verdict) && acctOk) return { status: 'SELF', subIndex: -1, reasons: [], identity };
    if (addrBad(addrCheck.verdict)) reasons.push(`등록 주소와 상이: ${addrCheck.reason}`);
    if (!acctOk) reasons.push('등록 계좌(계좌번호/예금주)와 상이');
    if (reasons.length === 0) return { status: 'SELF', subIndex: -1, reasons: [], identity };
    return { status: 'NEED_CONFIRM', subIndex: -1, reasons, identity };
  }

  // ── 2) 타계정 매칭 ──
  const mainAcct = normAccount(reviewer.bank_account);
  const mainHolder = normName(reviewer.account_holder);
  let phoneOnlySubIndex = -1;
  for (let i = 0; i < subs.length; i++) {
    const sub = subs[i] || {};
    if (phoneOnlySubIndex < 0 && idPhone && idPhone === normPhone8(sub.phone)) {
      phoneOnlySubIndex = i;
    }
    if (idName && idName === normName(sub.name)
        && ((idPhone && idPhone === normPhone8(sub.phone)) || sameNameCount === 1)) {
      if (skipDetail) return { status: 'SUB', subIndex: i, reasons: [], identity };
      // 타계정에 주소/계좌가 등록돼 있으면 대조, 없으면 통과(자동 보강 대상)
      const subReasons = [];
      if (String(sub.address || '').trim() && idAddr) {
        const addrCheck = await addressSame(sub.address, idAddr, { name: identity.name, phone: identity.phone, useGemini });
        if (addrBad(addrCheck.verdict)) subReasons.push(`타계정 등록 주소와 상이: ${addrCheck.reason}`);
      }
      // 계좌: 타계정 전용계좌 또는 본인 공통계좌 어느 쪽이든 일치하면 통과
      //   (타계정 참여건의 리뷰비를 본인 계좌로 받는 흐름은 정상)
      const subAcct = normAccount(sub.bankAccount);
      const acctOkSub =
        (subAcct && idAcct && subAcct === idAcct)
        || (idHolder && idHolder === normName(sub.accountHolder))
        || (mainAcct && idAcct && mainAcct === idAcct)
        || (idHolder && mainHolder && idHolder === mainHolder);
      if (subAcct && idAcct && !acctOkSub) {
        subReasons.push('타계정 등록 계좌·본인 계좌 어느 쪽과도 상이');
      }
      if (subReasons.length > 0) {
        return { status: 'NEED_CONFIRM', subIndex: i, reasons: subReasons, identity };
      }
      return { status: 'SUB', subIndex: i, reasons: [], identity };
    }
  }

  // 연락처는 이미 이 리뷰어가 등록한 타계정인데 캡처 이름만 다른 경우, 새 타계정 등록을
  // 유도하면 같은 연락처를 배열에 두 번 넣으려다 저장 단계에서 막힌다. 등록된 연락처의
  // 소유 범위는 유지하되 이름 차이는 리뷰어가 명시적으로 확인하도록 분리한다.
  if (phoneOnlySubIndex >= 0) {
    const sub = subs[phoneOnlySubIndex] || {};
    if (skipDetail) {
      return { status: 'SUB', subIndex: phoneOnlySubIndex, reasons: [], identity };
    }
    const subReasons = [
      `등록된 타계정 이름(${String(sub.name || '').trim() || '-'})과 입력 이름(${pickedName || '-'})이 다름`,
    ];
    if (String(sub.address || '').trim() && idAddr) {
      const addrCheck = await addressSame(sub.address, idAddr, { name: identity.name, phone: identity.phone, useGemini });
      if (addrBad(addrCheck.verdict)) subReasons.push(`타계정 등록 주소와 상이: ${addrCheck.reason}`);
    }
    const subAcct = normAccount(sub.bankAccount);
    const acctOkSub =
      (subAcct && idAcct && subAcct === idAcct)
      || (idHolder && idHolder === normName(sub.accountHolder))
      || (mainAcct && idAcct && mainAcct === idAcct)
      || (idHolder && mainHolder && idHolder === mainHolder);
    if (subAcct && idAcct && !acctOkSub) {
      subReasons.push('타계정 등록 계좌·본인 계좌 어느 쪽과도 상이');
    }
    return {
      status: 'NEED_CONFIRM',
      subIndex: phoneOnlySubIndex,
      reasons: subReasons,
      identity,
    };
  }

  // ── 3) 어느 쪽과도 불일치 → 타계정 등록 유도 ──
  if (sameNameCount > 1) {
    reasons.push('같은 이름의 등록 명의가 여러 개라 참여 명의를 확정할 수 없음');
  } else {
    reasons.push('본인/타계정 정보와 일치하지 않음');
  }
  return { status: 'NEED_SUB_REGISTER', subIndex: -1, reasons, identity };
}

module.exports = {
  normName, normPhone8, normAccount, normAddress,
  extractHo, extractDong, bigramJaccard,
  addressHeuristic, addressSame, pickIdField,
  profileMissing, participationProfileMissing, resolveOrderIdentity, findSubAccount,
  isOwnerPhoneRecipient, isMaskedOwnerPhone,
};
