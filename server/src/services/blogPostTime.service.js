'use strict';

/**
 * blogPostTime.service.js — 직원 대행 제출용 「블로그 게시물의 등록 일시」 읽기 (결정 521) + 포스팅 점검용 사실 읽기(결정 522 · 같은 한 번의 GET).
 *
 * 한 문장: 직원이 대행 팝오버에서 포스팅 주소를 넣고 [일시 읽기]를 누르면, 서버가 **그 공개 게시물 한 건**을 한 번 읽어 등록 일시를 돌려준다.
 *   읽지 못하면(비공개·삭제·차단·시간 초과·주소 모양) 사유를 말하고 **직원이 직접 입력**하게 한다 — 이 길은 항상 열려 있다(막다른 길 금지).
 * ★ 읽기 남용 방지: ① 직원이 누를 때만(자동 호출·반복 점검 없음) ② 한 번에 게시물 한 건 · 읽는 주소는 PostView.naver 하나(robots.txt 허용 경로)
 *   ③ 시간 제한 6초 · 본문 1.5MB 까지만 ④ 같은 주소는 60초 안 재요청을 캐시로 답한다 ⑤ 같은 사람 분당 12건 · 서버 전체 동시 4건 상한 ⑥ 리다이렉트는 따라가지 않는다.
 * ★ 읽기 전용 · 저장 0 · 네이버에 아무것도 보내지 않는다(GET 하나 · 쿠키·로그인 없음).
 */
const { logger } = require('../utils/logger');
const nb = require('../utils/naverBlogPost');

const TIMEOUT_MS = 6000;
const MAX_BYTES = 1500000;
const CACHE_MS = 60000;
const PER_USER_PER_MIN = 12;
const MAX_INFLIGHT = 4;
const UA = 'Mozilla/5.0 (compatible; review-web-staff-check)';

const _cache = new Map();      // readUrl → { at, out }
const _hits = new Map();       // by → [ts…]
let _inflight = 0;
function __resetForTest() { _cache.clear(); _hits.clear(); _inflight = 0; }

const MSG = {
  badUrl: '네이버 블로그 게시물 주소(blog.naver.com/아이디/글번호)만 읽을 수 있어요. 등록 일시를 직접 입력해 주세요.',
  tooMany: '잠시 후 다시 눌러 주세요. 등록 일시를 직접 입력할 수도 있어요.',
  notReadable: '게시물에서 등록 일시를 읽지 못했어요(비공개이거나 지워진 글일 수 있어요). 블로그에서 보이는 등록 일시를 직접 입력해 주세요.',
  failed: '게시물을 읽지 못했어요(연결 오류·시간 초과). 등록 일시를 직접 입력해 주세요.',
};

function _limited(by) {
  const k = String(by || 'staff'); const now = Date.now();
  const arr = (_hits.get(k) || []).filter(t => now - t < 60000);
  if (arr.length >= PER_USER_PER_MIN) { _hits.set(k, arr); return true; }
  arr.push(now); _hits.set(k, arr); return false;
}

async function _readBody(res) {
  const reader = res.body && res.body.getReader ? res.body.getReader() : null;
  if (!reader) return (await res.text()).slice(0, MAX_BYTES);
  const chunks = []; let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value)); n += value.length;
    if (n >= MAX_BYTES) { try { await reader.cancel(); } catch (_) {} break; }
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * ★ 결정 522 — **한 번의 GET** 으로 읽은 게시물 화면에서 등록 일시와 점검 사실(제목·글자 수·사진·링크…)을 함께 뽑는다.
 *   등록 일시 읽기(readPostTime)와 포스팅 점검(readPostFacts)이 같은 읽기 길·같은 상한(6초·1.5MB·60초 캐시·사람당 분당 12건·동시 4건)을 쓴다 — 읽기 길을 둘로 나누지 않는다.
 * @returns {Promise<{ok:true, time:object|null, facts:object, readUrl:string, blogId:string}|{ok:false, reason:string, error:string}>}
 */
async function _readPage(url, { by = '', now = new Date(), fetchImpl = global.fetch } = {}) {
  const ref = nb.parsePostRef(url);
  if (!ref) return { ok: false, reason: 'bad_url', error: MSG.badUrl };
  const hit = _cache.get(ref.readUrl);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.out;
  if (_limited(by)) return { ok: false, reason: 'rate_limited', error: MSG.tooMany };
  if (_inflight >= MAX_INFLIGHT) return { ok: false, reason: 'busy', error: MSG.tooMany };
  _inflight++;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let out;
  try {
    const res = await fetchImpl(ref.readUrl, {
      method: 'GET', redirect: 'manual', signal: ctrl.signal,
      headers: { 'User-Agent': UA, 'Accept': 'text/html', 'Accept-Language': 'ko-KR,ko;q=0.9' },
    });
    if (res.status !== 200) {
      out = { ok: false, reason: 'http_' + res.status, error: MSG.notReadable };
    } else {
      const html = await _readBody(res);
      out = { ok: true, time: nb.parsePublishedAt(html, now), facts: require('../utils/blogPostCheck').extractPostFacts(html), readUrl: ref.readUrl, blogId: ref.blogId };
    }
  } catch (e) {
    logger.warn(`[blogPostTime] 게시물 읽기 실패(직접 입력으로 안내): ${e && e.name || ''} ${e && e.message || ''}`);
    out = { ok: false, reason: e && e.name === 'AbortError' ? 'timeout' : 'fetch_failed', error: MSG.failed };
  } finally {
    clearTimeout(timer); _inflight--;
  }
  _cache.set(ref.readUrl, { at: Date.now(), out });
  if (_cache.size > 200) _cache.delete(_cache.keys().next().value);
  return out;
}

/**
 * @param {string} url 직원이 넣은 포스팅 주소
 * @param {{by?:string, now?:Date, fetchImpl?:Function}} [opts]
 * @returns {Promise<{ok:true, postedAt:string, postedAtInput:string, approx:boolean, raw:string, blogId:string}|{ok:false, reason:string, error:string}>}
 */
async function readPostTime(url, opts = {}) {
  const r = await _readPage(url, opts);
  if (!r.ok) return r;
  const p = r.time;
  return p
    ? { ok: true, postedAt: p.date.toISOString(), postedAtInput: nb.toKstInputValue(p.date), approx: p.approx, raw: p.raw, blogId: r.blogId }
    : { ok: false, reason: 'not_found_in_page', error: MSG.notReadable };
}

/**
 * 결정 522 — 포스팅 점검용 읽기. 같은 한 번의 GET 에서 사실(facts)을 돌려준다. 못 읽으면 사유 코드(reason)를 말한다 — 호출부가 「확인 필요」로 접는다.
 * @returns {Promise<{ok:true, facts:object, readUrl:string, blogId:string}|{ok:false, reason:string, error:string, readUrl?:string}>}
 */
async function readPostFacts(url, opts = {}) {
  const r = await _readPage(url, opts);
  if (!r.ok) return r;
  if (!r.facts || r.facts.ok === false) return { ok: false, reason: (r.facts && r.facts.reason) || 'not_se_post', error: MSG.notReadable, readUrl: r.readUrl };
  return { ok: true, facts: r.facts, readUrl: r.readUrl, blogId: r.blogId };
}

module.exports = { readPostTime, readPostFacts, MSG, __resetForTest, TIMEOUT_MS, MAX_BYTES };
