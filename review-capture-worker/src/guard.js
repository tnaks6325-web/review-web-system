/**
 * review-capture-worker — 입구 검사(순수 함수 · 시험이 직접 부른다).
 *
 * ★ 이 Worker 는 **리뷰웹 서버만** 부른다(비밀 열쇠) · 시작 주소는 naver.me / m.place.naver.com 둘뿐.
 *   (SSRF 방지: 임의 주소·사내망·다른 호스트로 브라우저가 가지 못하게 — 시작 주소 · 이동 중 문서 · 최종 주소 세 번 본다.)
 */

export const START_HOSTS = ['naver.me', 'm.place.naver.com'];
export const FINAL_HOST = 'm.place.naver.com';

/** 시작 주소 검사 — https · 계정/비밀번호 없음 · 기본 포트 · 허용 호스트 정확히 일치. */
export function parseStartUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch (_) { return { ok: false, reason: 'bad_url' }; }
  if (u.protocol !== 'https:') return { ok: false, reason: 'not_https' };
  if (u.username || u.password) return { ok: false, reason: 'credentials' };
  if (u.port && u.port !== '443') return { ok: false, reason: 'port' };
  if (!START_HOSTS.includes(u.hostname)) return { ok: false, reason: 'host_not_allowed' };
  return { ok: true, url: u.toString(), host: u.hostname };
}

/** 이동 중(리다이렉트) 문서 호스트 — naver.me 와 *.naver.com 만. 그 밖은 중단. */
export function navHostAllowed(host) {
  const h = String(host || '').toLowerCase();
  return h === 'naver.me' || h === 'naver.com' || h.endsWith('.naver.com');
}

/** 최종 주소가 「리뷰어의 리뷰 목록(reviewfeed) + 리뷰 id」인가 → 리뷰 id(24자리 16진수) 또는 null. */
export function reviewIdFromFinalUrl(finalUrl) {
  let u;
  try { u = new URL(String(finalUrl || '')); } catch (_) { return null; }
  if (u.protocol !== 'https:' || u.hostname !== FINAL_HOST) return null;
  if (!/^\/my\/[0-9a-f]{8,40}\/reviewfeed\/?$/i.test(u.pathname)) return null;
  const id = u.searchParams.get('reviewId') || '';
  return /^[0-9a-f]{24}$/i.test(id) ? id.toLowerCase() : null;
}

/** 길이가 달라도 같은 시간 — 둘 다 SHA-256 으로 접은 뒤 바이트 비교. */
export async function tokenOk(got, want) {
  const g = String(got || ''), w = String(want || '');
  if (!g || !w) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(g)),
    crypto.subtle.digest('SHA-256', enc.encode(w)),
  ]);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

/** 시간 한도(밀리초) — 모르면 12초 · 3~20초로 가둔다. */
export function clampDeadline(v, dflt = 12000) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return dflt;
  return Math.min(20000, Math.max(3000, Math.round(n)));
}
