/**
 * receiptPool.js — 영수증리뷰(결정 418·420) **오더 입력 계약** 정규화 + **영수증 묶음**(영수증 한 장 = 리뷰어 한 명 자리) 생성 — 순수 함수(DB 없음).
 *
 * 영수증리뷰 = 리뷰어가 매장에 가서(비용은 업체 부담) 참여할 때 받은 **영수증 사진 한 장**으로 네이버 영수증 리뷰를 남긴다.
 * 입금은 리뷰비만 · 방문 날짜는 고르지 않는다(기간 안 자유 방문 · 마감 = 참여한 날 + N일) · 영수증 금액은 보지 않는다.
 *
 * ★★ 오더 입력 계약(단일 출처 — 인트라넷 7단계가 이 모양으로 보낸다 · v2 상품 원본 안에 둔다):
 *   work_orders.work_kind = 'receipt' · workboard_schema_version = 2 · recruit_count = 영수증 장수 · pay_amount = 0 · review_fee = 리뷰비
 *   product_options_json = [{                       ← 매장 하나 = 상품 하나(오더 하나 = 매장 하나)
 *     name: '<매장 이름>', url: '<네이버 플레이스 주소>', option_schema_version: 2, product_mode: 'none', options: [],
 *     base: { pay: 0, count: <영수증 장수>, daily: 0, review_type_mix: [] },
 *     receipt: {
 *       review_deadline_days: 0,                      ← 리뷰 마감 = 참여한 날 + N일(달력 날 · 0~30 · 없으면 3). ★ 0 = 참여 당일 제출(결정 532 · 2026-12-25 — 새 오더의 기본). 칸이 없는 옛 오더는 종전 3일 그대로.
 *       place_address: '<매장 주소>',                 ← 안내용(선택)
 *       receipts: [{ file_id: '<드라이브 파일 번호>' }, …]   ← AE 가 붙인 순서 = 영수증 번호(1..N) · 한 장 = 한 자리
 *     }
 *   }]
 *   - 매장 이름·주소 링크는 **상품 이름·상품 주소 칸을 그대로 쓴다**(따로 두면 두 값이 갈린다 · 작업표 「상품」 칸·공고 상품 주소가 같은 값).
 *   - 영수증 사진은 `POST /api/order/receipt-review-image` 로 **먼저 올려** 받은 파일 번호만 쓴다(비공개 — 공개 주소 없음 ·
 *     접수 때 비공개 목록 `receipt_review_files` 에 없는 번호가 섞이면 묶음을 깔지 않는다 · receiptPool.service).
 *   - 같은 키 이름 `receipt` 가 캡처 칸 키(현금영수증)에도 있지만 **다른 축**이다 — 이 키는 상품 원본 안의 영수증리뷰 설정이고,
 *     현금영수증 칸·안내(captureSlots·cashReceiptContext)는 이 값을 읽지 않는다(결정 418 「현금영수증과 섞지 않는다」).
 *
 * ★ 잠금(blocker)은 「그대로 깔면 반드시 틀린 묶음」만 — 고쳐서 다시 보내면 된다(조용히 고쳐 깔지 않는다).
 * ★ 영수증을 펼치기 **전에** 장수 상한을 본다(큰 오타로 서버가 멈추지 않게 — Q&A `qna_too_many` · 예약 `booking_too_many` 와 같은 규율).
 * ★ 작업표에는 파일 번호를 싣지 않는다 — 「영수증」 칸은 `N번` 표기만(작업표·장부는 업체 화면에도 나간다).
 */
'use strict';

const { selectionKey } = require('../services/productOptions.service');
const receiptSchedule = require('./receiptSchedule');   // 결정 485 — 참여 일정(receipt.schedule) 모양·변경 판정 단일 출처

/* ★ 칸이 **없을 때**의 뜻 = 3일(종전 · 바꾸지 않는다 — 옛 오더·옛 인트라넷이 조용히 0 일로 바뀌면 안 된다).
   ★ 0 = 참여 당일 제출(결정 532) — **명시된** 0 만 0 이다. 0 을 빈 값·거짓으로 접어 `|| 3` 으로 되돌리지 말 것(숫자 0 은 거짓). */
const RECEIPT_REVIEW_DEFAULT_DEADLINE_DAYS = 3;
const RECEIPT_REVIEW_SAME_DAY = 0;
const RECEIPT_REVIEW_MAX_DEADLINE_DAYS = 30;
const MAX_RECEIPTS = 2000;   // worktablePlan.MAX_ROWS 와 같은 값(한 작업의 줄 상한)
// 드라이브 파일 번호 모양 — 결정 352 사진 통로(`/^[-\w]{20,}$/`)와 같은 모양 + 길이 상한.
const RECEIPT_FILE_ID_RE = /^[-\w]{20,200}$/;

function isReceiptFileId(v) { return typeof v === 'string' && RECEIPT_FILE_ID_RE.test(v); }

/** 정수 글자/숫자만 받는다(소수·빈 값·글자 = null). */
function _strictInt(v) {
  if (typeof v === 'number') return Number.isInteger(v) ? v : null;
  const s = String(v == null ? '' : v).trim();
  return /^-?\d+$/.test(s) ? parseInt(s, 10) : null;
}

function _parseProducts(wo) {
  const raw = wo && wo.product_options_json;
  if (Array.isArray(raw)) return raw;
  try { const v = JSON.parse(raw || '[]'); return Array.isArray(v) ? v : null; } catch (_) { return null; }
}

function _hasQtyTiers(p) {
  const t = p && p.qty_tiers;
  if (!t) return false;
  if (typeof t !== 'object') return true;
  return Array.isArray(t.rows) ? t.rows.length > 0 : Object.keys(t).length > 0;
}

/** 작업표 「영수증」 칸 표기 — 영수증 번호만(파일 번호는 싣지 않는다). */
function receiptPoolLabel(poolSeq) { return `${Number(poolSeq)}번`; }

/**
 * 작업오더 → 영수증리뷰 계약(정규화) + 잠금.
 * @returns {{ spec: object|null, blockers: Array<{code,message}> }}
 *   spec = { placeName, placeUrl, placeAddress, unitKey, receipts:[{poolSeq,fileId}], total, reviewDeadlineDays }
 */
function receiptReviewSpecFromWorkOrder(wo = {}) {
  const blockers = [];
  const block = (code, message) => blockers.push({ code, message });
  if (Number(wo && wo.workboard_schema_version) !== 2) block('receipt_requires_v2', '영수증리뷰는 새 리뷰오더 형식(상품·옵션 단계형)으로만 만들 수 있습니다.');

  const products = _parseProducts(wo);
  const live = Array.isArray(products) ? products.filter(p => p && typeof p === 'object' && !p.closed) : [];
  const p = live.length === 1 ? live[0] : null;
  if (!p || String(p.product_mode || '').trim() === 'opt' || (Array.isArray(p.options) && p.options.length)) {
    block('receipt_one_place', '영수증리뷰 오더는 매장 하나(옵션 없는 상품 하나)여야 합니다.');
    return { spec: null, blockers };
  }
  const placeName = String(p.name || '').trim();
  if (!placeName) block('receipt_place_name', '매장 이름이 비어 있습니다.');
  if (_hasQtyTiers(p)) block('receipt_no_qty_tiers', '영수증리뷰는 구매수량 단계를 쓰지 않습니다.');

  const r = p.receipt && typeof p.receipt === 'object' && !Array.isArray(p.receipt) ? p.receipt : null;
  if (!r) {
    block('receipt_no_spec', '영수증리뷰 설정(영수증 사진 · 리뷰 마감)이 없습니다.');
    return { spec: null, blockers };
  }

  const raw = Array.isArray(r.receipts) ? r.receipts : [];
  if (!raw.length) {
    block('receipt_no_files', '붙인 영수증 사진이 없습니다 — 영수증 한 장이 리뷰어 한 명 자리입니다.');
    return { spec: null, blockers };
  }
  if (raw.length > MAX_RECEIPTS) {
    block('receipt_too_many', `영수증이 ${raw.length}장으로 한 작업의 상한(${MAX_RECEIPTS}장)을 넘습니다.`);
    return { spec: null, blockers };
  }
  const receipts = [];
  const seen = new Set();
  let invalid = 0, dup = 0;
  for (const item of raw) {
    const fileId = item && typeof item === 'object' && !Array.isArray(item) && typeof item.file_id === 'string' ? item.file_id.trim() : '';
    if (!isReceiptFileId(fileId)) { invalid++; continue; }
    if (seen.has(fileId)) { dup++; continue; }
    seen.add(fileId);
    receipts.push({ poolSeq: receipts.length + 1, fileId });
  }
  if (invalid) block('receipt_file_invalid', `영수증 ${invalid}장의 파일 번호가 올바르지 않습니다 — 영수증 사진을 다시 올려 주세요.`);
  if (dup) block('receipt_file_duplicate', `같은 영수증 사진이 ${dup}번 더 붙어 있습니다 — 영수증 한 장은 리뷰어 한 명에게만 갑니다.`);
  const total = raw.length;

  const woTotal = _strictInt(wo && wo.recruit_count);
  const baseCount = p.base && p.base.count != null && String(p.base.count).trim() !== '' ? _strictInt(p.base.count) : null;
  if ((woTotal || 0) !== total || (baseCount != null && baseCount !== total)) {
    block('receipt_total_mismatch', `모집 인원 ${woTotal || 0}명(상품 인원 ${baseCount == null ? '-' : baseCount}명)과 영수증 ${total}장이 다릅니다 — 모집 인원은 영수증 장수를 따릅니다(리뷰오더를 다시 저장하면 장수로 맞춰집니다 · 결정 420 Q2).`);
  }

  const pay = _strictInt(p.base && p.base.pay) || 0;
  const payTotal = _strictInt(wo && wo.pay_amount) || 0;
  if (pay > 0 || payTotal > 0) block('receipt_has_pay', '영수증리뷰는 결제금액이 0이어야 합니다(매장 비용은 업체 부담 · 리뷰비만 입금).');

  let reviewDeadlineDays = RECEIPT_REVIEW_DEFAULT_DEADLINE_DAYS;
  if (r.review_deadline_days != null && String(r.review_deadline_days).trim() !== '') {
    const n = _strictInt(r.review_deadline_days);
    if (n == null || n < RECEIPT_REVIEW_SAME_DAY || n > RECEIPT_REVIEW_MAX_DEADLINE_DAYS) block('receipt_deadline_days', `리뷰 마감은 참여한 날부터 ${RECEIPT_REVIEW_SAME_DAY}~${RECEIPT_REVIEW_MAX_DEADLINE_DAYS}일이어야 합니다(0 = 참여한 날 바로 제출).`);
    else reviewDeadlineDays = n;
  }

  /* ★ 결정 485 — 참여 일정(선택). 키 없음·빈 배열 = 일정 없음(종전 동작) · 모양이 틀리면 잠금(고쳐서 다시 보낸다 — 조용히 고쳐 깔지 않는다). */
  const sc = receiptSchedule.normalizeSchedule(r.schedule);
  for (const b of sc.blockers) block(b.code, b.message);

  return {
    spec: {
      placeName,
      placeUrl: String(p.url || (wo && wo.product_url) || '').trim(),
      placeAddress: String(r.place_address == null ? '' : r.place_address).trim(),
      unitKey: selectionKey(placeName, '', ''),
      receipts, total, reviewDeadlineDays,
      schedule: sc.list,
    },
    blockers,
  };
}

/**
 * 영수증 묶음 생성 — 받은 순서 그대로 한 장 = 한 자리. 같은 계약이면 언제나 같은 seq(재접수·복구가 같은 표).
 * ★ 날짜를 만들지 않는다 — 참여일자·리뷰마감일은 리뷰어가 참여할 때(3단계) 채워진다.
 * @param {object} spec  receiptReviewSpecFromWorkOrder().spec
 * @returns {{ slots: Array<{seq,poolSeq,fileId,unitKey,placeName,label}>, total: number, blockers: Array }}
 */
function buildReceiptPool(spec, { startSeq = 1 } = {}) {
  if (!spec || !Array.isArray(spec.receipts) || !spec.receipts.length) {
    return { slots: [], total: 0, blockers: [{ code: 'receipt_no_files', message: '붙인 영수증 사진이 없습니다.' }] };
  }
  if (spec.receipts.length > MAX_RECEIPTS) {
    return { slots: [], total: 0, blockers: [{ code: 'receipt_too_many', message: `영수증이 상한(${MAX_RECEIPTS}장)을 넘습니다.` }] };
  }
  const slots = spec.receipts.map((rc, i) => ({
    seq: startSeq + i,
    poolSeq: rc.poolSeq,
    fileId: rc.fileId,
    unitKey: spec.unitKey, placeName: spec.placeName,
    label: receiptPoolLabel(rc.poolSeq),
  }));
  return { slots, total: slots.length, blockers: [] };
}

/**
 * ★★ 모집 인원 = 영수증 장수 자동 맞춤(결정 420 사용자 확정 Q2 · 2026-11-25) — 저장 입구가 **저장 전에** 부른다(단일 출처).
 *   AE 가 총모집과 다른 장수의 영수증을 붙이면 거절하지 않고 총모집(`recruit_count`)·상품 인원(`base.count`)을 장수로 맞춘다
 *   → 이 두 값을 읽는 모든 곳(작업표 계획·공고 프리필·모집 상한·입금·이상로그)이 같은 수를 본다.
 * ★ 영수증 오더가 아니면 손대지 않는다(`applied:false`).
 * ★★ fail-closed — 맞출 근거가 확실할 때만 맞춘다: 살아 있는 상품이 정확히 하나 · 옵션 없음 · `receipt.receipts` 가 1..MAX 장인 목록.
 *   그 밖(영수증 없음·목록 아님·상한 초과·매장 둘·형식 깨짐)은 받은 그대로 둔다 → 계약 판정이 `receipt_no_files` 등으로 막는다
 *   (0명으로 접거나 고쳐 깔지 않는다). 장수 = 받은 줄 수(= 계약 판정의 `total`) — 틀린 번호·중복은 계약 판정이 따로 막는다.
 * ★ 계약 판정의 `receipt_total_mismatch` 는 남긴다(방어선 두 겹) — 이 맞춤을 건너뛴 값(DB 직접·새 저장 경로)이면 계획이 멈춘다.
 * @param {string} workKind  오더 종류(라벨·코드)
 * @param {string|Array} raw  상품 원본(product_options_json)
 * @returns {{ applied:false } | { applied:true, count:number, json:string, requested:{ baseCount:any } }}
 */
function receiptRecruitFollow(workKind, raw) {
  const none = { applied: false };
  if (!require('./workKind').isReceiptKind(workKind)) return none;
  let list;
  if (Array.isArray(raw)) list = raw;
  else { try { list = JSON.parse(raw || ''); } catch (_) { return none; } }
  if (!Array.isArray(list)) return none;
  const liveIdx = list.map((p, i) => (p && typeof p === 'object' && !Array.isArray(p) && !p.closed ? i : -1)).filter(i => i >= 0);
  if (liveIdx.length !== 1) return none;
  const p = list[liveIdx[0]];
  if (String(p.product_mode || '').trim() === 'opt' || (Array.isArray(p.options) && p.options.length)) return none;
  const r = p.receipt;
  if (!r || typeof r !== 'object' || Array.isArray(r) || !Array.isArray(r.receipts)) return none;
  const count = r.receipts.length;
  if (count < 1 || count > MAX_RECEIPTS) return none;
  const base = p.base && typeof p.base === 'object' && !Array.isArray(p.base) ? p.base : null;
  const requested = { baseCount: base && base.count != null ? base.count : null };
  // 이미 같은 수면 원문 글자 그대로(잠금 비교·양방향 지문 바이트 불변)
  if (base && _strictInt(base.count) === count && typeof raw === 'string') return { applied: true, count, json: raw, requested };
  const next = list.slice();
  next[liveIdx[0]] = { ...p, base: { ...(base || {}), count } };
  return { applied: true, count, json: JSON.stringify(next), requested };
}

/** receipt 설정에서 「영수증 목록·마감 일수·매장 주소」를 뺀 나머지 모양(글자 비교용) — 모르는 키가 접수 뒤에 조용히 바뀌지 않게 한다. 못 읽으면 null. */
function _receiptRest(wo, ignoreSchedule = false) {
  const products = _parseProducts(wo);
  const live = Array.isArray(products) ? products.filter(p => p && typeof p === 'object' && !p.closed) : [];
  const r = live.length === 1 && live[0].receipt && typeof live[0].receipt === 'object' && !Array.isArray(live[0].receipt) ? live[0].receipt : null;
  if (!r) return null;
  const rest = {};
  /* ★ 결정 485 — 일정(schedule)은 「일정을 고칠 수 있는 입구」(원본 수정·인트라넷 공유 저장)에서만 이 비교에서 뺀다(그 입구는 아래 일정 판정이 따로 본다).
     그 밖의 입구(옛 수정·관리자 수정·영수증 붙이기)는 일정이 바뀌면 종전처럼 receipt_shape 잠금 — 리뷰웹 어느 길로도 일정을 고치지 못한다(사용자 확정 Q6). */
  for (const k of Object.keys(r).sort()) if (!['receipts', 'review_deadline_days'].includes(k) && !RECEIPT_EDITABLE_AFTER_ACCEPT_KEYS.includes(k) && !(ignoreSchedule && k === 'schedule')) rest[k] = r[k];
  return JSON.stringify(rest);
}
/**
 * ★★ 접수 뒤 영수증 덧붙이기 판정(결정 420 사용자 확정 Q3 · 2026-11-25) — 이전 오더 → 새 오더(둘 다 저장 입구 맞춤 뒤 값).
 *   허용 = **뒤에 덧붙이기만**(모집 인원 = 이전 장수 + 덧붙인 장수). 이미 있는 영수증을 빼기·바꾸기·순서 바꾸기 = 잠금
 *   (`receipts_removed` — 영수증 번호 = 이미 깔린 작업표 줄 · 3단계부터는 리뷰어에게 간 자리일 수 있다. 아직 안 간 영수증 빼기는
 *   배정 상태를 아는 3단계 이후 사용자와 다시 정한다). 매장 이름·리뷰 마감 일수도 접수 뒤 잠금(묶음·안내와 갈린다).
 * ★★ fail-closed — 어느 한쪽 계약을 못 읽으면 덧붙이지 않고 `receipt_shape` 잠금 · 잠금/새 사유가 하나라도 있으면 `append` 는 빈 목록.
 * ★ 새로 깨진 사유만 `invalid`(이미 있던 사유로 글 칸 수정까지 막지 않는다 — 예약 414 와 같은 규율).
 * ★ 2단계 = 판정만. 실제 줄·묶음 덧붙이기(같은 트랜잭션 · 유일 색인)는 안전핀을 푸는 단계가 원본 수정 경로에 잇는다.
 * @returns {{ append: Array<{poolSeq,fileId}>, locked: string[], invalid: string[], fromTotal: number|null, toTotal: number|null }}
 */
function receiptAppendDecision(cur = {}, next = {}, opts = {}) {
  const a = receiptReviewSpecFromWorkOrder(cur || {});
  const z = receiptReviewSpecFromWorkOrder(next || {});
  const locked = [];
  let append = [];
  let remove = [];
  let scheduleLock = null;   // 결정 485 — 일정 변경이 잠겼으면 { reason, date, taken, error }(원본 수정·공유 저장이 전용 409 로 돌려준다)
  const sched = opts && opts.schedule && typeof opts.schedule === 'object' ? opts.schedule : null;   // { today, takenToday } — 일정을 고칠 수 있는 입구만 넘긴다
  if (!a.spec || !z.spec) {
    // ★ 한쪽 계약을 못 읽음 — 비교 근거가 없다. 상품 구성이 조금이라도 다르면(또는 새 쪽을 못 읽으면) 잠금(fail-closed).
    //   양쪽이 글자 그대로 같으면(글 칸만 고치는 저장) 막지 않는다 — 이미 깨진 오더의 가이드 수정까지 영영 막는 막다른 길 방지(예약 414 와 같다).
    const canonJ = v => { try { return JSON.stringify(typeof v === 'string' ? JSON.parse(v || '[]') : (v || [])); } catch (_) { return String(v); } };
    if (!z.spec || canonJ(cur && cur.product_options_json) !== canonJ(next && next.product_options_json)) locked.push('receipt_shape');
  } else {
    if (a.spec.placeName !== z.spec.placeName) locked.push('place_name');
    if (a.spec.reviewDeadlineDays !== z.spec.reviewDeadlineDays) locked.push('review_deadline_days');
    if (_receiptRest(cur, !!sched) !== _receiptRest(next, !!sched)) locked.push('receipt_shape');   // 영수증 설정 안의 모르는 키(안내용 칸 밖)가 바뀜
    if (sched && !(z.blockers || []).some(b => /^receipt_schedule_/.test(b.code))) {   // 새 일정이 모양부터 틀렸으면 그 사유(invalid)만 말한다
      const d = receiptSchedule.scheduleChangeDecision(a.spec.schedule, z.spec.schedule, sched);
      if (!d.ok) { scheduleLock = d; locked.push('schedule'); }
    }
    const aIds = a.spec.receipts.map(x => x.fileId);
    const zIds = z.spec.receipts.map(x => x.fileId);
    /* ★★ 결정 444(6b · 사용자 확정 Q6 ② + Opus D7) — 새 목록 = 「남기는 영수증(이전 목록의 순서 그대로인 부분 목록)」 + 「뒤에 덧붙이는 새 사진」.
         · 남기지 않는 영수증(빼기)은 전부 **아직 아무에게도 안 간 것**이어야 한다 — 「어느 것이 안 갔나」는 이 순수 함수가 모른다: 호출자가
           `opts.unassignedFileIds`(배열/Set)로 넘긴다(후보일 뿐 — 실행부가 잠근 뒤 다시 읽는다 · 결정 444).
           넘기지 않음(undefined) = 빼기 잠금 · null = 못 알아냄(조회 실패) → 잠금(fail-closed).
         · 새 사진이 가운데에 끼거나(순서 바꾸기·바꿔치기) 남기는 영수증의 순서가 바뀌면 잠금(`receipts_removed`).
         · 빼기와 덧붙이기를 한 요청에 섞어도 한 판정이다(한 트랜잭션으로 같이 반영 · 하나라도 안 되면 전부 안 됨).
         · 전부 빼도 새 사진이 같이 오면(= 안 간 영수증을 전부 새 사진으로 갈아 끼움) 같은 규칙이다 — 영수증 0장이 되는 목록은 계약이 막는다(`receipt_no_files`). */
    const aSet = new Set(aIds);
    let split = zIds.findIndex(id => !aSet.has(id));
    if (split < 0) split = zIds.length;
    const kept = zIds.slice(0, split);
    const tailIsAllNew = zIds.slice(split).every(id => !aSet.has(id));
    let k = 0; for (const id of aIds) if (k < kept.length && kept[k] === id) k++;
    const keptInOrder = k === kept.length;   // 남기는 영수증 = 이전 목록의 순서 그대로인 부분 목록
    const keptSet = new Set(kept);
    const gone = a.spec.receipts.filter(x => !keptSet.has(x.fileId));
    if (tailIsAllNew && keptInOrder) {
      const free = opts && opts.unassignedFileIds != null ? new Set(Array.from(opts.unassignedFileIds)) : null;
      if (!gone.length) {
        append = z.spec.receipts.slice(split).map(x => ({ poolSeq: x.poolSeq, fileId: x.fileId }));
      } else if (free && gone.every(x => free.has(x.fileId))) {
        remove = gone.map(x => ({ poolSeq: x.poolSeq, fileId: x.fileId }));
        append = z.spec.receipts.slice(split).map(x => ({ poolSeq: x.poolSeq, fileId: x.fileId }));
      } else locked.push('receipts_removed');
    } else locked.push('receipts_removed');
    if ((_strictInt(next && next.recruit_count) || 0) !== a.spec.total + append.length - remove.length) locked.push('total');
  }
  const had = new Set((a.blockers || []).map(b => b.code));
  const invalid = (z.blockers || []).filter(b => !had.has(b.code)).map(b => b.message);
  if (locked.length || invalid.length) { append = []; remove = []; }
  return { append, remove, locked: [...new Set(locked)], invalid, scheduleLock, fromTotal: a.spec ? a.spec.total : null, toTotal: z.spec ? z.spec.total : null };
}

/* ═══ 결정 438 — 접수 뒤 잠금 표(7단계 인트라넷이 **이 표 그대로** 잠근다) ═══
   판정 = `receiptAppendDecision`(단일 출처) · 칸 이름표·문구 = 아래 둘(사본 금지). 예약 `bookingCalendar.BOOKING_LOCK_LABELS`·`bookingLockMessage` 의 짝. */
/** 영수증 설정(receipt) 안에서 접수 뒤에도 고칠 수 있는 키 — 안내용 칸만. 넓히지 말 것(완화 금지). */
const RECEIPT_EDITABLE_AFTER_ACCEPT_KEYS = Object.freeze(['place_address']);
const RECEIPT_LOCK_LABELS = Object.freeze({
  place_name: '매장 이름', review_deadline_days: '리뷰 마감(참여한 날 + N일 · 0 = 참여한 날 바로 제출)', receipts_removed: '이미 붙인 영수증(바꾸기·순서·이미 받은 분이 있는 영수증 빼기)',
  receipt_shape: '매장 구성(매장 하나 · 옵션 없음)', total: '총 모집인원(영수증 장수)',
  schedule: '참여 일정(지난 날·오늘 이미 참여한 수 아래)',   // 결정 485
});
const RECEIPT_OPEN_FIELDS_TEXT = '매장 주소·네이버 플레이스 링크·리뷰비·가이드·특이사항은 고칠 수 있습니다.';
/**
 * ★★ 결정 444(6b) — 영수증 덧붙이기·빼기 실행의 사람이 읽는 문구(인트라넷이 실패 사유·성공 안내로 그대로 보여 준다). 한곳에 둔다(사본 금지).
 *   ★ 「추가 모집」이라는 말을 쓰지 않는다(인트라넷 실패 안내가 Q&A 안내로 바꿔 보인다) · 파일 번호를 싣지 않는다.
 */
const RECEIPT_EDIT_MESSAGES = Object.freeze({
  file_removed_before: '한 번 뺀 영수증 사진은 다시 붙일 수 없어요 — 다른 사진으로 붙여 주세요',
  remove_assigned: '빼려는 영수증 중 방금 리뷰어에게 간 것이 있어 이번 저장은 아무것도 바꾸지 않았습니다. 영수증 목록을 다시 확인한 뒤 저장해 주세요.',
  source_changed: '다른 수정이 먼저 반영돼 이번 저장은 아무것도 바꾸지 않았습니다. 수정 창을 닫고 다시 열어 주세요.',
  table_mismatch: '작업표의 줄 수가 영수증 장수와 맞지 않아 이번 저장은 아무것도 바꾸지 않았습니다 — 리뷰웹시스템 담당자에게 알려 주세요.',
  no_active_product: '모집 중인 상품이 없어 인원을 나눌 수 없어요 — 공고의 상품 구성을 확인해 주세요. 이번 저장은 아무것도 바꾸지 않았습니다.',
  pool_missing: '이 오더의 영수증 묶음을 찾지 못해 이번 저장은 아무것도 바꾸지 않았습니다 — 리뷰웹시스템 담당자에게 알려 주세요.',
  plan_failed: '영수증 작업표 줄을 만들지 못해 이번 저장은 아무것도 바꾸지 않았습니다 — 리뷰웹시스템 담당자에게 알려 주세요.',
  with_manager: '작업담당을 바꾸는 저장과 영수증을 더 붙이거나 빼는 저장은 따로 해 주세요 — 이번 저장은 아무것도 바꾸지 않았습니다.',
});
/** 덧붙이기·빼기 성공 안내(사람이 읽는 한 줄 · 인트라넷 응답 `notice`). */
function receiptEditNotice({ appended = 0, removed = 0, from = 0, to = 0 } = {}) {
  const what = appended && removed ? `영수증 ${appended}장을 더 붙였고 ${removed}장을 뺐습니다`
    : appended ? `영수증 ${appended}장을 더 붙였습니다` : removed ? `영수증 ${removed}장을 뺐습니다` : '영수증은 그대로입니다';
  return `${what} — 모집 인원 ${from}명 → ${to}명`;
}
/* ═══ 결정 459 — 관리자 공고 수정 창의 영수증 붙이기·빼기: 열림 판정(단일 출처) · 문구 ═══
   영수증 목록의 진실원본은 리뷰웹이다 — 관리자가 붙이거나 뺀 목록을 인트라넷이 **따라올 수 있을 때만** 연다
   (연결 on + 인트라넷→리뷰웹 apply + 리뷰웹→인트라넷 push on + 스위치 receipt_admin_edit on · 비상정지 아님 · 인트라넷 원본 있음).
   화면(공고 상세 응답 receiptSpec.admin_edit)과 반영 입구(POST /campaign/admin/:id/receipts)가 **이 함수 하나**를 부른다(사본 금지). */
const RECEIPT_ADMIN_MESSAGES = Object.freeze({
  switch_off: '영수증 붙이기·빼기는 아직 이 화면에서 쓸 수 없어요 — 인트라넷 리뷰오더의 「원본 수정」에서 바꿔 주세요.',
  link_required: '이 작업은 인트라넷 리뷰오더와 연결돼 있지 않거나 연결 동기화가 꺼져 있어, 여기서 영수증을 바꿀 수 없어요 — 인트라넷 리뷰오더의 「원본 수정」에서 바꿔 주세요.',
  no_source: '이 작업은 인트라넷에 원본 리뷰오더가 없어 영수증을 바꿀 수 없어요.',
  not_receipt: '영수증리뷰 작업이 아니라 영수증을 바꿀 수 없어요.',
  role: '영수증 붙이기·빼기는 관리자만 할 수 있어요 — 관리자에게 요청해 주세요.',
  not_accepted: '아직 접수되지 않은 작업이라 영수증을 바꿀 수 없어요 — 접수 전에는 리뷰오더에서 바꿔 주세요.',
  window_outdated: '이 수정 창은 옛 화면이라 영수증을 바꾸는 저장을 받지 않았습니다 — 페이지를 새로고침한 뒤 다시 열어 주세요.',
  stale: '영수증 목록이 그 사이 바뀌었어요 — 창을 닫고 다시 열어 주세요. 아무것도 바꾸지 않았습니다.',
  no_files: '영수증을 전부 뺄 수는 없어요 — 한 장은 남아 있어야 해요.',
  unknown_no: '없는 영수증 번호예요 — 창을 닫고 다시 열어 주세요. 아무것도 바꾸지 않았습니다.',
  bad_request: '영수증 요청이 올바르지 않아요.',
  unregistered: '올리지 않은 사진이 섞여 있어요 — 사진을 다시 올려 주세요.',
  duplicate: '같은 영수증 사진이 두 번 들어 있어요.',
  too_many_append: '한 번에 붙일 수 있는 영수증은 100장까지예요.',
  read_failed: '영수증 상태를 확인하지 못해 아무것도 바꾸지 않았습니다 — 잠시 뒤 다시 시도해 주세요.',
  campaign_not_live: '진행 중인 공고가 아니라 영수증을 바꿀 수 없어요.',
});
/**
 * @param {{ wo: object|null, sw: object|null, accepted?: boolean, role?: string }} p  role = 로그인 등급(주면 admin·master 만 연다 — 직원은 보기만) · wo = 연결 작업오더 행 · sw = readBidirSwitch 결과 · accepted = 접수돼 영수증 묶음이 깔렸나
 * @returns {{ ok: true } | { ok: false, code: string, reason: string, status: number, error: string }}
 *   ★ fail-closed — 스위치·연결 상태를 모르면(sw 없음) 닫힘.
 */
function receiptAdminEditGate({ wo, sw, accepted = true, role } = {}) {
  const M = RECEIPT_ADMIN_MESSAGES;
  const no = (code, reason, error, status = 409) => ({ ok: false, code, reason, status, error });
  if (role !== undefined && !['admin', 'master'].includes(role)) return no('receipt_admin_forbidden', 'role', M.role, 403);
  if (!wo) return no('receipt_admin_link_required', 'no_order', M.link_required);
  if (require('./workKind').normalizeWorkKind(wo.work_kind) !== 'receipt') return no('receipt_admin_not_receipt', 'not_receipt', M.not_receipt);
  if (!sw || typeof sw !== 'object') return no('receipt_admin_edit_off', 'switch_unknown', M.switch_off);
  if (sw.hardOff === true) return no('receipt_admin_link_required', 'bidir_off', M.link_required, 503);
  if (sw.receipt_admin_edit !== 'on') return no('receipt_admin_edit_off', 'switch_off', M.switch_off);
  if (!String(wo.source_review_order_id || '').trim()) return no('receipt_admin_link_required', 'no_source', M.no_source);
  if (wo.bidir_state !== 'on') return no('receipt_admin_link_required', 'not_linked', M.link_required);
  if (sw.in2rw !== 'apply' || sw.push !== 'on') return no('receipt_admin_link_required', 'sync_off', M.link_required);
  if (!accepted) return no('receipt_admin_not_accepted', 'not_accepted', M.not_accepted);
  return { ok: true };
}

/**
 * 접수 뒤 잠금 409 문구 — 인트라넷이 실패 사유로 그대로 보여 준다.
 * ★ 「추가 모집」이라는 말을 쓰지 않는다 — 인트라넷 실패 안내(reviewOrderDeliveryFailMessage)가 그 말을 보면 Q&A 안내로 바꿔 보여 준다.
 *   「새 리뷰오더」가 있으면 인트라넷이 새 리뷰오더 안내를 고른다.
 * @param {{locked?:string[], invalid?:string[], topLabels?:string[], pending?:boolean}} p  pending = 덧붙이기·빼기 저장인데 이 길에서는 실행하지 않음(옛 수정·관리자 수정 — 인트라넷 원본 수정만 실행한다 · 결정 444 6b-2: 양방향 연결 오더도 원본 수정이면 실행)
 */
function receiptLockMessage({ locked = [], invalid = [], topLabels = [], pending = false } = {}) {
  if (pending) {
    return '영수증을 더 붙이거나 빼는 저장은 이 길에서는 받지 않아 이번 저장은 반영하지 않았습니다 — 인트라넷 리뷰오더의 「원본 수정」으로 저장해 주세요. '
      + `영수증을 바꾸려면 새 리뷰오더로 접수해 주세요. ${RECEIPT_OPEN_FIELDS_TEXT}`;
  }
  const names = [...new Set([...topLabels, ...locked.map(k => RECEIPT_LOCK_LABELS[k] || k)])];
  if (names.length) {
    return `영수증리뷰 작업은 접수 뒤 이 칸을 바꿀 수 없습니다: ${names.join(', ')} — 영수증 자리가 이 값으로 이미 깔렸습니다. `
      + '원래 값으로 되돌려 저장해 주세요. '
      + '영수증은 뒤에 더 붙일 수 있고, 아직 아무에게도 안 간 영수증만 뺄 수 있습니다. '
      + '매장 이름·리뷰 마감 날수를 바꾸거나, 영수증 순서를 바꾸거나, 이미 리뷰어에게 간 영수증을 빼려면 새 리뷰오더로 접수해 주세요. '
      + RECEIPT_OPEN_FIELDS_TEXT;
  }
  return `영수증리뷰 설정이 맞지 않아 저장하지 않았습니다 — ${invalid.join(' ')} 고쳐서 다시 저장해 주세요. `
    + '매장·영수증을 바꿔야 한다면 새 리뷰오더로 접수해 주세요(리뷰웹시스템 작업보드에서도 바꿀 수 없습니다).';
}

/**
 * 화면 응답용 — 상품 원본 글(product_options_json)에서 영수증 파일 번호를 지운다(장수·순서는 남긴다: `{ no: N }`).
 * ★ 작업보드 응답(workdeskTab `detail`)은 업체(광고주) 화면에도 나간다 — 파일 번호가 실리면 비공개 사진의 열쇠가 퍼진다.
 * ★ 영수증 목록이 없는 글은 **받은 값 그대로** 돌려준다(리뷰·블로그·Q&A·예약 오더 응답 바이트 불변).
 */
/**
 * ★ 결정 434 — 발행 폼 보기 전용 카드용 계약(작업오더 목록 프리필). **영수증 파일 번호를 싣지 않는다**(장수만).
 * 영수증리뷰가 아니거나 못 읽으면 undefined(키 없음 — 화면은 「불러오지 못했다」고 말한다).
 */
function receiptSpecForScreen(row) {
  try {
    if (!row || String(row.work_kind || '').trim() !== 'receipt') return undefined;
    const { spec, blockers } = receiptReviewSpecFromWorkOrder(row);
    if (!spec) return undefined;
    return { placeName: spec.placeName, placeAddress: spec.placeAddress, placeUrl: spec.placeUrl,
      total: spec.total, reviewDeadlineDays: spec.reviewDeadlineDays, blockers: (blockers || []).map(b => b.message),
      ...(spec.schedule && spec.schedule.length ? { schedule: spec.schedule } : {}) };   // 결정 485 — 일정이 있을 때만 키가 생긴다(없으면 응답 바이트 불변)
  } catch (_) { return undefined; }
}

function redactReceiptFileIds(raw) {
  if (raw == null) return raw;
  const text = typeof raw === 'string' ? raw : null;
  if (text != null && !text.includes('"receipts"')) return raw;
  let list;
  try { list = text != null ? JSON.parse(text) : raw; } catch (_) { return raw; }
  if (!Array.isArray(list)) return raw;
  let changed = false;
  const out = list.map(p => {
    if (!p || typeof p !== 'object' || !p.receipt || typeof p.receipt !== 'object' || !Array.isArray(p.receipt.receipts)) return p;
    changed = true;
    return { ...p, receipt: { ...p.receipt, receipts: p.receipt.receipts.map((_, i) => ({ no: i + 1 })) } };
  });
  if (!changed) return raw;
  return text != null ? JSON.stringify(out) : out;
}

/** 결정 459(설계서 H1) — 영수증 목록의 비교 키(오더 상품 JSON 의 영수증 파일 번호들 · 순서 그대로). 읽지 못하면 null(= 비교하지 않는다 · 같다고도 다르다고도 꾸미지 않음). */
function receiptListKey(productOptionsJson) {
  try {
    const arr = typeof productOptionsJson === 'string' ? JSON.parse(productOptionsJson) : productOptionsJson;
    if (!Array.isArray(arr)) return null;
    const out = [];
    for (const p of arr) {
      const list = p && p.receipt && Array.isArray(p.receipt.receipts) ? p.receipt.receipts : null;
      if (list) for (const r of list) out.push(String((r && r.file_id) || ''));
    }
    return out.join('\u0001');
  } catch (_) { return null; }
}

module.exports = {
  receiptListKey,
  redactReceiptFileIds, receiptSpecForScreen,   // receiptSpecForScreen = 결정 434 발행 폼 카드(파일 번호 없음)
  receiptRecruitFollow, receiptAppendDecision,   // 결정 420 사용자 확정 Q2·Q3(2026-11-25)
  RECEIPT_EDITABLE_AFTER_ACCEPT_KEYS, RECEIPT_LOCK_LABELS, receiptLockMessage,   // 결정 438 — 접수 뒤 잠금 표·문구
  RECEIPT_EDIT_MESSAGES, receiptEditNotice,   // 결정 444 — 덧붙이기·빼기 실행 문구
  RECEIPT_ADMIN_MESSAGES, receiptAdminEditGate,   // 결정 459 — 관리자 공고 수정 창 영수증 붙이기·빼기
  receiptReviewSpecFromWorkOrder, buildReceiptPool, receiptPoolLabel, isReceiptFileId,
  RECEIPT_REVIEW_DEFAULT_DEADLINE_DAYS, RECEIPT_REVIEW_SAME_DAY, RECEIPT_REVIEW_MAX_DEADLINE_DAYS, MAX_RECEIPTS, RECEIPT_FILE_ID_RE,
};
