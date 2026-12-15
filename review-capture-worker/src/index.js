/**
 * review-capture-worker — 네이버 리뷰 공유 링크를 휴대폰 화면으로 열어 「그 리뷰 카드」 한 장만 찍고 값을 읽는다.
 *
 * 부르는 법(리뷰웹 서버만):  POST /  헤더 x-capture-token: <비밀 열쇠>   본문 {"url":"https://naver.me/…","deadlineMs":12000}
 * 돌려주는 것: {status, finalUrl, reviewId, data, image:{mime,base64}, ms}
 *   status = ok | private(리뷰어 홈 비공개) | not_found(안 열림·리뷰 카드 없음) | timeout(시간 한도) | blocked(네이버가 막은 징후) | bad_request
 *
 * 실측 근거(2026-12-14, 12링크 × 2회): 공개 11/11 성공 · 성공 세션 p50 6.2초 · 최대 10.1초 · 차단 징후 0.
 * 시간 한도 기본 12초 = 실측 최대(10.1초)에 약 20% 여유. 한도를 넘으면 브라우저를 닫고 timeout 으로 끝낸다(안 닫으면 요금이 샌다).
 */
import puppeteer from '@cloudflare/puppeteer';
import { parseStartUrl, navHostAllowed, reviewIdFromFinalUrl, tokenOk, clampDeadline, FINAL_HOST } from './guard.js';
import { PAGE_SCRIPT, WATCH_SRC } from './pageScript.js';

const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const MAX_CLIP_HEIGHT = 9000;   // CSS px — 아주 긴 카드가 응답을 부풀리지 않게

function json(o, status = 200) {
  return new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}

export async function captureReview(env, startUrl, deadlineMs, hooks = {}) {
  const t0 = Date.now();
  const left = () => Math.max(0, deadlineMs - (Date.now() - t0));
  const out = { status: 'not_found', finalUrl: null, reviewId: null, data: null, image: null, ms: 0, notes: [] };
  let browser = null;
  let aborted = false;
  const work = (async () => {
    browser = await (hooks.launch || ((e) => puppeteer.launch(e.BROWSER)))(env);
    if (aborted) { try { await browser.close(); } catch (_) { /* 이미 닫힘 */ } return; }
    const page = await browser.newPage();
    await page.setUserAgent(UA);
    await page.setExtraHTTPHeaders({ 'Accept-Language': 'ko-KR,ko;q=0.9' });
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await page.setRequestInterception(true);
    page.on('request', (r) => {
      try {
        if (r.isNavigationRequest() && r.frame() === page.mainFrame()) {
          const h = new URL(r.url()).hostname;
          if (!navHostAllowed(h)) { out.notes.push('blocked nav to ' + h); return r.abort(); }
        }
      } catch (_) { return r.abort(); }
      return r.continue();
    });
    let resp = null;
    try { resp = await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: Math.max(1000, left()) }); }
    catch (e) { out.notes.push('goto: ' + String(e).slice(0, 120)); return; }
    out.finalUrl = page.url();
    out.httpStatus = resp ? resp.status() : null;
    // 최종 주소 재검사 — m.place.naver.com 의 reviewfeed + 리뷰 id 가 아니면 여기서 끝(카드를 찾지 않는다)
    const rid = reviewIdFromFinalUrl(out.finalUrl);
    out.reviewId = rid;
    if (!rid) {
      const h = (() => { try { return new URL(out.finalUrl).hostname; } catch (_) { return ''; } })();
      out.notes.push('final url not a review feed (' + h + ')');
      if (h === FINAL_HOST) {
        const t = await page.evaluate('document.body?document.body.innerText.slice(0,3000):""').catch(() => '');
        if (/비공개 설정된 리뷰어/.test(t)) out.status = 'private';
      }
      return;
    }
    // 카드 · 비공개 · 차단 중 먼저 보이는 것 — 비공개면 25초 기다리지 않고 바로 끝낸다
    let seen = false;
    try {
      const hnd = await page.waitForFunction(WATCH_SRC + '(' + JSON.stringify(rid) + ')', { timeout: Math.max(500, left()), polling: 250 });
      seen = await hnd.jsonValue();
    } catch (_) { seen = false; }
    if (seen === 'private') { out.status = 'private'; return; }
    if (seen === 'blocked') { out.status = 'blocked'; return; }
    if (seen !== 'card') return;   // 시간 안에 카드가 안 나타남 — 바깥 경주가 timeout 으로 바꾼다
    const tImg = Date.now();
    const pendingImgs = await page.evaluate('(function(){' + PAGE_SCRIPT + '\nreturn waitImages(' + JSON.stringify(rid) + ',' + Math.min(3500, Math.max(500, left() - 1500)) + ')})()').catch(() => -1);
    out.notes.push('imgs pending ' + pendingImgs + ' after ' + (Date.now() - tImg) + 'ms');   // 진단용 — 0 이 아니면 사진이 덜 떴을 수 있다
    await page.evaluate('(function(){' + PAGE_SCRIPT + '\nreturn hideOverlays(' + JSON.stringify(rid) + ')})()').catch(() => {});
    await new Promise((r) => setTimeout(r, 600));
    try { out.notes.push('img ' + await page.evaluate('(function(){' + PAGE_SCRIPT + '\nreturn imgDiag(' + JSON.stringify(rid) + ')})()')); } catch (_) { /* 진단만 */ }
    out.data = await page.evaluate('(function(){' + PAGE_SCRIPT + '\nreturn extractCard(' + JSON.stringify(rid) + ')})()');
    const clip = await page.evaluate('(function(){' + PAGE_SCRIPT + '\nreturn cardClip(' + JSON.stringify(rid) + ')})()');
    const h = Math.min(MAX_CLIP_HEIGHT, Math.max(1, clip.height));
    const b64 = await page.screenshot({ clip: { x: clip.x, y: clip.y, width: clip.width, height: h }, captureBeyondViewport: true, type: 'jpeg', quality: 85, encoding: 'base64' });
    out.image = { mime: 'image/jpeg', base64: b64, width: Math.round(clip.width * 2), height: Math.round(h * 2), textTop: clip.textTop };
    out.status = (out.data && out.data.found) ? 'ok' : 'not_found';
  })();
  let timer;
  const timeout = new Promise((res) => { timer = setTimeout(() => res('timeout'), deadlineMs); });
  const done = work.then(() => 'done', (e) => { out.error = String(e).slice(0, 200); return 'error'; });
  const r = await Promise.race([done, timeout]);
  clearTimeout(timer);
  if (r === 'timeout') { aborted = true; out.status = 'timeout'; out.data = null; out.image = null; }
  // 비공개를 판정하지 못한 채 시간만 넘긴 경우 · 카드 못 찾은 경우의 정리: 시간이 남았는데 끝났다면 not_found 그대로
  if (r === 'done' && out.status === 'not_found' && left() <= 0) out.status = 'timeout';
  out.ms = Date.now() - t0;
  const closeIt = async () => { try { if (browser) await browser.close(); } catch (_) { /* 이미 닫힘 */ } };
  await closeIt();   // 시간이 넘었어도 곧바로 닫는다(남은 일은 닫히며 실패로 끝난다 · 열리는 중이던 브라우저는 aborted 가 닫는다)
  return out;
}

export default {
  async fetch(request, env) {
    if (request.method !== 'POST') return json({ status: 'bad_request', error: 'method' }, 405);
    if (!(await tokenOk(request.headers.get('x-capture-token'), env.CAPTURE_TOKEN))) return json({ status: 'bad_request', error: 'unauthorized' }, 401);
    let body = null;
    try { body = await request.json(); } catch (_) { return json({ status: 'bad_request', error: 'bad_json' }, 400); }
    const p = parseStartUrl(body && body.url);
    if (!p.ok) return json({ status: 'bad_request', error: p.reason }, 403);
    const res = await captureReview(env, p.url, clampDeadline(body.deadlineMs), {});
    return json(res);
  },
};
