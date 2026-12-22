'use strict';

/**
 * naverBlogPost.js — 네이버 블로그 게시물 주소 → 읽을 주소 · 게시물 화면의 「등록 일시」 읽기 순수 함수 (결정 521).
 *
 * 쓰는 곳 = 직원 대행 제출(작업보드 [📎 리뷰 대신 제출])의 「포스팅 일시 읽기」(서비스 `blogPostTime.service` 가 네트워크를 맡는다).
 * ★ 이 파일은 네트워크 0 · 시계 인자 필수 — 같은 입력이면 같은 결과(가드가 표본 HTML 로 시험한다).
 *
 * 읽기 허용 범위(네이버 robots.txt 확인 · 2026-12-22): 일반 User-agent 에 `/PostView.naver`·`/<아이디>/<글번호>` 는 막혀 있지 않다.
 *   `/post/`·`/PostList` 같은 금지 경로는 **절대 만들지 않는다** — 읽는 주소는 항상 `https://blog.naver.com/PostView.naver?blogId=<아이디>&logNo=<글번호>` 하나.
 * ★ 블로그 주소에서 아이디 뽑기 = `utils/blogId.extractBlogId` 단일 출처(복사 금지). naver.me 단축 주소·비네이버 주소는 아이디를 못 뽑으므로 읽지 않는다(직접 입력).
 */
const { extractBlogId } = require('./blogId');

const KST_MS = 9 * 3600 * 1000;
const LOG_NO_RE = /^\d{6,16}$/;

/**
 * 게시물 주소 → { blogId, logNo, readUrl } | null.
 * 받는 모양: blog.naver.com/<id>/<글번호> · m.blog.naver.com/<id>/<글번호> · …/PostView.naver?blogId=<id>&logNo=<글번호> · (스킴 없는 blog.naver.com/…)
 */
function parsePostRef(input) {
  if (typeof input !== 'string') return null;
  let s = input.trim();
  if (!s || s.length > 2000) return null;
  if (!/^https?:\/\//i.test(s)) {
    if (!/^(?:m\.)?blog\.naver\.com\//i.test(s)) return null;
    s = 'https://' + s;
  }
  let u;
  try { u = new URL(s); } catch (_) { return null; }
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (host !== 'blog.naver.com' && host !== 'm.blog.naver.com' && host !== 'www.blog.naver.com') return null;
  const blogId = extractBlogId(s);
  if (!blogId) return null;
  let logNo = u.searchParams.get('logNo') || '';
  if (!logNo) {
    const segs = u.pathname.split('/').filter(Boolean);
    // /<아이디>/<글번호> (PostView.naver 같은 점 든 조각은 아이디 자리가 아니다)
    if (segs.length >= 2 && !segs[0].includes('.')) logNo = segs[1];
  }
  if (!LOG_NO_RE.test(logNo)) return null;
  return { blogId, logNo, readUrl: `https://blog.naver.com/PostView.naver?blogId=${encodeURIComponent(blogId)}&logNo=${logNo}` };
}

const _pad = (n) => String(n).padStart(2, '0');
/** KST 벽시계 값 → Date. 달력에 없는 값은 null. */
function kstWallToDate(y, mo, d, h, mi) {
  const t = Date.UTC(y, mo - 1, d, h, mi) - KST_MS;
  const c = new Date(t + KST_MS);
  if (c.getUTCFullYear() !== y || c.getUTCMonth() !== mo - 1 || c.getUTCDate() !== d || c.getUTCHours() !== h || c.getUTCMinutes() !== mi) return null;
  return new Date(t);
}
/** Date → 'YYYY-MM-DDTHH:mm'(KST 벽시계 · 직원 화면 입력칸 값) */
function toKstInputValue(date) {
  const d = new Date(date.getTime() + KST_MS);
  return `${d.getUTCFullYear()}-${_pad(d.getUTCMonth() + 1)}-${_pad(d.getUTCDate())}T${_pad(d.getUTCHours())}:${_pad(d.getUTCMinutes())}`;
}

/**
 * 게시물 HTML → 등록 일시. 못 읽으면 null.
 *  · 절대 표기 「2026. 5. 19. 17:27」 → 그 시각(KST)
 *  · 상대 표기 「방금 전」「N분 전」「N시간 전」 → now − 값 (approx:true — 시 단위 어림이라 직원이 확인한다)
 * 읽는 자리 = 게시물 머리의 `se_publishDate` 칸 하나(본문 글에 같은 모양이 있어도 이 칸만 본다).
 * @returns {{date:Date, approx:boolean, raw:string}|null}
 */
function parsePublishedAt(html, now) {
  if (typeof html !== 'string' || !html) return null;
  const m = /class="[^"]*\bse_publishDate\b[^"]*"[^>]*>\s*([^<]{1,40}?)\s*</.exec(html);
  if (!m) return null;
  const raw = m[1].replace(/&nbsp;/g, ' ').trim();
  const abs = /^(\d{4})\.\s*(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{1,2}):(\d{2})$/.exec(raw);
  if (abs) {
    const date = kstWallToDate(+abs[1], +abs[2], +abs[3], +abs[4], +abs[5]);
    return date ? { date, approx: false, raw } : null;
  }
  const nowMs = (now instanceof Date ? now : new Date()).getTime();
  if (/^방금\s*전$/.test(raw)) return { date: new Date(nowMs), approx: true, raw };
  const rel = /^(\d{1,3})\s*(분|시간)\s*전$/.exec(raw);
  if (rel) {
    const n = +rel[1];
    const ms = rel[2] === '분' ? n * 60000 : n * 3600000;
    return { date: new Date(nowMs - ms), approx: true, raw };
  }
  return null;
}

/**
 * 직원이 입력한 일시 글자 → Date(KST 벽시계로 읽는다). 받는 모양: `2026-12-18T15:30` · `2026-12-18 15:30` · 시간대(Z·+09:00)가 붙은 ISO.
 * 못 읽으면 null.
 */
function parseKstDateTime(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  const w = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(s);
  if (w) return kstWallToDate(+w[1], +w[2], +w[3], +w[4], +w[5]);
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(s)) {
    const d = new Date(s);
    return Number.isFinite(d.getTime()) ? d : null;
  }
  return null;
}

module.exports = { parsePostRef, parsePublishedAt, parseKstDateTime, toKstInputValue, kstWallToDate };
