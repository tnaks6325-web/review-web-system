/**
 * blogId.js — 블로그 주소(blog_url)에서 **네이버 블로그 아이디**를 뽑는다 (결정 508).
 *
 * ★ 표시 보조일 뿐이다 — 아이디를 못 뽑아도(null) 승인·반려는 막지 않는다. 도메인을 제한하는 규칙이 아니다
 *   (블로그 주소 입력 형식 판정은 `utils/blogPostUrl.isPostUrl` 이 그대로 맡는다 — 어느 플랫폼이든 받는다).
 * 뽑는 것: blog.naver.com/<id>[/글번호] · m.blog.naver.com/<id> · …/PostView|PostList|BlogHome.naver?blogId=<id> · <id>.blog.me
 * 못 뽑는 것(null): naver.me 단축 주소 · 비네이버(티스토리 등) · 아이디 자리가 없는 주소 · 맨 글자(아이디만 입력)
 *   — 맨 글자는 받지 않는다: blog_url 은 http(s) 주소만 들어오고, 단어 하나는 오타·별명과 구별되지 않는다.
 * 결과는 소문자(네이버 아이디는 대소문자 구분이 없다).
 */
const ID_RE = /^[a-z0-9_-]{3,30}$/;
const RESERVED_SEGMENTS = new Set(['prologue', 'blogs', 'blog', 'section', 'search', 'my', 'api']);

function _validId(s) {
  const id = String(s || '').toLowerCase();
  return ID_RE.test(id) ? id : null;
}

function extractBlogId(input) {
  if (typeof input !== 'string') return null;
  let s = input.trim();
  if (!s || s.length > 2000) return null;
  if (!/^https?:\/\//i.test(s)) {
    // 스킴 없이 붙여 넣은 `blog.naver.com/아이디` 만 구제 — 맨 글자(아이디만)는 받지 않는다
    if (!/^(?:m\.)?blog\.naver\.com\//i.test(s) && !/^[a-z0-9-]+\.blog\.me(?:[/?#]|$)/i.test(s)) return null;
    s = 'https://' + s;
  }
  let u;
  try { u = new URL(s); } catch (_) { return null; }
  const host = u.hostname.toLowerCase().replace(/\.$/, '');

  // <id>.blog.me
  const me = /^([a-z0-9-]+)\.blog\.me$/.exec(host);
  if (me) return _validId(me[1]);

  if (host !== 'blog.naver.com' && host !== 'm.blog.naver.com' && host !== 'www.blog.naver.com') return null;

  // ?blogId=<id> (PostView·PostList·BlogHome·prologue 류)
  const q = u.searchParams.get('blogId');
  if (q) return _validId(q);

  // 첫 경로 조각 = 아이디(점이 든 조각은 PostView.naver 같은 페이지 이름이라 아이디가 아니다)
  const seg = u.pathname.split('/').filter(Boolean)[0];
  if (!seg || seg.includes('.')) return null;
  let dec;
  try { dec = decodeURIComponent(seg); } catch (_) { return null; }
  if (RESERVED_SEGMENTS.has(dec.toLowerCase())) return null;
  return _validId(dec);
}

module.exports = { extractBlogId };
