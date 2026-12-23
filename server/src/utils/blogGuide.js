'use strict';

/**
 * blogGuide.js — 블로그체험단 공고의 「블로그 가이드」 칸 **정규화·검증·문구 단일 출처** (결정 522 · migration 253).
 *
 * 가이드 칸 = 메인 키워드 · 서브 키워드(여러 개) · 최소 사진 수(기본 10) · 최소 글자 수(기본 1,000 · 공백 제외) · 동영상/움짤 필수 · 구매처 링크 필수 · 광고 표시 문구 필수 · 자유 메모.
 *   · 저장 모양(recruit_campaigns.blog_guide JSONB) = { v:1, mainKeyword, subKeywords:[…], minPhotos, minChars, requireVideo, requirePurchaseLink, requireAdMark, memo }
 *   · NULL(또는 비어 있는 값) = 가이드 없음 = **점검·입금 보류 없음 = 종전 그대로**.
 *   · 점검 기준(hasCriteria)이 하나도 없고 메모만 있으면 블로거에게 보여 주기만 하고 점검은 하지 않는다.
 * 검증(저장 400 사유)은 이 파일 한 곳 — 공고 저장 핸들러가 **쓰기 전에** normalizeBlogGuide 로 먼저 거른다.
 * 화면(블로거 3곳 · 1:1 안내)이 읽는 문구도 이 파일(guideItems · noticeTextKo) 한 곳 — 화면에 사본을 두지 않는다(서버가 문구를 실어 보낸다).
 * ★ 이 파일은 네트워크·DB·시계가 없는 순수 함수다(회귀가드가 전 조합을 시험한다).
 */

/** 광고(협찬) 표시 문구 목록 — **단일 출처**. 공백을 뺀 글자로 비교한다(normKw). 「체험단」「체험후기」만으로는 표시로 보지 않는다(공정위 지침). */
const AD_MARK_PHRASES = Object.freeze([
  '협찬', '소정의원고료', '원고료', '제공받', '지원받', '무상으로제공', '무상제공', '유료광고', '광고포함', '광고입니다', '대가를받', '대가로받',
]);
/** 화면·안내에 보이는 예시 문장(점검 통과 문구가 아니라 안내용 예) */
const AD_MARK_EXAMPLE = '소정의 원고료를 지급받아 작성했습니다';

const DEFAULTS = Object.freeze({ minPhotos: 10, minChars: 1000 });
const LIMITS = Object.freeze({ mainKeyword: 40, subKeyword: 30, subCount: 10, maxPhotos: 100, maxChars: 20000, memo: 500 });

/** 띄어쓰기·대소문자·보이지 않는 글자 차이는 같은 것으로 본다(키워드·광고 문구 비교용). */
function normKw(s) {
  return String(s == null ? '' : s).normalize('NFC').replace(/[\s\u00a0\u200b-\u200d\ufeff]+/g, '').toLowerCase();
}

const _isBlank = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
function _cleanText(v) { return String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/<[^>]*>/g, '').replace(/[ \t]+/g, ' ').trim(); }

function _int(v, name, min, max) {
  if (_isBlank(v)) return { ok: true, blank: true };
  const n = typeof v === 'number' ? v : (/^\s*\d+\s*$/.test(String(v)) ? Number(String(v).trim()) : NaN);
  if (!Number.isInteger(n) || n < min || n > max) return { ok: false, error: `${name}는 ${min}~${max.toLocaleString('en-US')} 사이의 정수로 입력해 주세요.` };
  return { ok: true, value: n };
}
function _bool(v, name) {
  if (_isBlank(v) || v === false || v === 0 || v === '0' || v === 'false') return { ok: true, value: false };
  if (v === true || v === 1 || v === '1' || v === 'true') return { ok: true, value: true };
  return { ok: false, error: `${name}는 켜짐/꺼짐으로만 보낼 수 있어요.` };
}

/** 서브 키워드 입력(배열 또는 쉼표·줄바꿈으로 나눈 글) → 정리된 배열. 같은 낱말(띄어쓰기·대소문자 차이)은 하나로. */
function _subList(v) {
  if (_isBlank(v)) return { ok: true, list: [] };
  let arr;
  if (Array.isArray(v)) arr = v;
  else if (typeof v === 'string') arr = v.split(/[,\n，、]/);
  else return { ok: false, error: '서브 키워드는 목록 또는 쉼표로 나눈 글로 보내 주세요.' };
  const out = []; const seen = new Set();
  for (const raw of arr) {
    if (raw != null && typeof raw !== 'string' && typeof raw !== 'number') return { ok: false, error: '서브 키워드는 글자로만 보낼 수 있어요.' };
    const t = _cleanText(raw);
    if (!t) continue;
    if (Array.from(t).length > LIMITS.subKeyword) return { ok: false, error: `서브 키워드는 하나당 ${LIMITS.subKeyword}자까지 입력할 수 있어요.` };
    const k = normKw(t);
    if (seen.has(k)) continue;
    seen.add(k); out.push(t);
  }
  if (out.length > LIMITS.subCount) return { ok: false, error: `서브 키워드는 ${LIMITS.subCount}개까지 입력할 수 있어요.` };
  return { ok: true, list: out };
}

/**
 * 공고 저장 요청의 `blog_guide` 값 → 검증·정리.
 *   · undefined/null = 안 보냄(유지) → { ok:true, provided:false }
 *   · 객체 = 그 값으로 교체. 모든 칸이 비어 있으면 가이드 없음(guide:null = NULL 로 비움)
 *   · 객체가 아닌 값·틀린 값 = { ok:false, error }(핸들러가 쓰기 전에 400)
 *   · 객체에 값이 하나라도 있는데 최소 사진 수·글자 수를 안 적었으면 기본 10 · 1,000 을 채운다(적은 0 은 0 = 점검 안 함).
 */
function normalizeBlogGuide(input) {
  if (input === undefined || input === null) return { ok: true, provided: false };
  if (typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: '블로그 가이드는 칸(키워드·사진 수·글자 수 …)을 담은 값으로 보내 주세요.' };

  const mainRaw = input.mainKeyword;
  if (mainRaw != null && typeof mainRaw !== 'string' && typeof mainRaw !== 'number') return { ok: false, error: '메인 키워드는 글자로만 보낼 수 있어요.' };
  const mainKeyword = _cleanText(mainRaw);
  if (Array.from(mainKeyword).length > LIMITS.mainKeyword) return { ok: false, error: `메인 키워드는 ${LIMITS.mainKeyword}자까지 입력할 수 있어요.` };
  const subs = _subList(input.subKeywords);
  if (!subs.ok) return subs;
  const photos = _int(input.minPhotos, '최소 사진 수', 0, LIMITS.maxPhotos);
  if (!photos.ok) return photos;
  const chars = _int(input.minChars, '최소 글자 수', 0, LIMITS.maxChars);
  if (!chars.ok) return chars;
  const video = _bool(input.requireVideo, '동영상/움짤 필수'); if (!video.ok) return video;
  const link = _bool(input.requirePurchaseLink, '구매처 링크 필수'); if (!link.ok) return link;
  const ad = _bool(input.requireAdMark, '광고 표시 문구 필수'); if (!ad.ok) return ad;
  if (input.memo != null && typeof input.memo !== 'string') return { ok: false, error: '메모는 글자로만 보낼 수 있어요.' };
  const memo = String(input.memo == null ? '' : input.memo).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/<[^>]*>/g, '').trim();
  if (Array.from(memo).length > LIMITS.memo) return { ok: false, error: `메모는 ${LIMITS.memo}자까지 입력할 수 있어요.` };

  const anything = mainKeyword || subs.list.length || !photos.blank || !chars.blank || video.value || link.value || ad.value || memo;
  if (!anything) return { ok: true, provided: true, guide: null };
  const guide = {
    v: 1,
    mainKeyword,
    subKeywords: subs.list,
    minPhotos: photos.blank ? DEFAULTS.minPhotos : photos.value,
    minChars: chars.blank ? DEFAULTS.minChars : chars.value,
    requireVideo: video.value,
    requirePurchaseLink: link.value,
    requireAdMark: ad.value,
    memo,
  };
  // 점검 기준도 메모도 없는 값(예: 사진 0 · 글자 0 만)은 가이드 없음으로 접는다 — 기준 없는 가이드가 입금을 막을 길이 없게.
  if (!hasCriteria(guide) && !guide.memo) return { ok: true, provided: true, guide: null };
  return { ok: true, provided: true, guide };
}

/** 저장된 값(DB JSONB) → { state:'none'|'ok'|'invalid', guide }. 못 읽는 값은 invalid(= 호출부가 점검을 「확인 필요」로 접는다 · 0 으로 접지 않는다). */
function readStoredGuide(value) {
  if (value === undefined || value === null) return { state: 'none', guide: null };
  let v = value;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch (_) { return { state: 'invalid', guide: null }; } }
  if (v === null) return { state: 'none', guide: null };
  const r = normalizeBlogGuide(v);
  if (!r.ok) return { state: 'invalid', guide: null };
  if (!r.guide) return { state: 'none', guide: null };
  return { state: 'ok', guide: r.guide };
}

/** 점검할 기준이 하나라도 있는가(메모만 있는 가이드는 false — 보여 주기만 한다). */
function hasCriteria(guide) {
  if (!guide || typeof guide !== 'object') return false;
  return !!(guide.mainKeyword || (Array.isArray(guide.subKeywords) && guide.subKeywords.length)
    || Number(guide.minPhotos) > 0 || Number(guide.minChars) > 0
    || guide.requireVideo === true || guide.requirePurchaseLink === true || guide.requireAdMark === true);
}

const _num = (n) => Number(n).toLocaleString('en-US');

/**
 * 블로거에게 보여 줄 가이드 항목 — [{ key, text }]. 공고 상세 · 리뷰 제출 창(체크리스트) · 승인 안내(1:1)가 같은 문구를 쓴다.
 * 키(key)는 점검 항목 키와 같다(blogPostCheck 의 items[].key) — 제출 창이 항목별 결과를 붙일 때 짝이 된다.
 */
function guideItems(guide) {
  if (!guide || typeof guide !== 'object') return [];
  const out = [];
  if (guide.mainKeyword) out.push({ key: 'mainKeyword', text: `메인 키워드 「${guide.mainKeyword}」를 글 제목에 넣어 주세요` });
  if (Array.isArray(guide.subKeywords) && guide.subKeywords.length) out.push({ key: 'subKeywords', text: `서브 키워드 ${guide.subKeywords.map(k => `「${k}」`).join(', ')}를 본문에 넣어 주세요` });
  if (Number(guide.minPhotos) > 0) out.push({ key: 'minPhotos', text: `사진 ${_num(guide.minPhotos)}장 이상` });
  if (Number(guide.minChars) > 0) out.push({ key: 'minChars', text: `글자 수 ${_num(guide.minChars)}자 이상(공백 제외)` });
  if (guide.requireVideo === true) out.push({ key: 'video', text: '동영상 또는 움짤을 1개 이상 넣어 주세요' });
  if (guide.requirePurchaseLink === true) out.push({ key: 'purchaseLink', text: '구매처(상품) 링크를 글에 넣어 주세요' });
  if (guide.requireAdMark === true) out.push({ key: 'adMark', text: `광고(협찬) 표시 문구를 글에 넣어 주세요 — 예: 「${AD_MARK_EXAMPLE}」` });
  return out;
}

/** 1:1 문의함 안내에 붙일 가이드 요약(승인 안내 · 수정 요청 안내). 가이드 없음 = 빈 글자(= 종전 안내 그대로). */
function noticeTextKo(guide) {
  if (!guide) return '';
  const items = guideItems(guide);
  const lines = items.map(i => '· ' + i.text);
  if (guide.memo) lines.push('· 메모: ' + guide.memo);
  if (!lines.length) return '';
  return '[블로그 가이드]\n' + lines.join('\n');
}

module.exports = { AD_MARK_PHRASES, AD_MARK_EXAMPLE, DEFAULTS, LIMITS, normKw, normalizeBlogGuide, readStoredGuide, hasCriteria, guideItems, noticeTextKo };
