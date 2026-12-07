/**
 * sampleGuideImageUrl.test.js — AI 판별 예시가 **새 모양 주소**(/api/order/guide-image/<id>)로 저장돼 있어도
 * 조용히 빠지지 않는다(2026-12 실측: 운영 예시 23장 중 16장이 guide-image 모양인데 `_fetchSample` 이
 * drive/image 모양만 알아봐 판별에 한 장도 못 붙었다).
 *
 * 무엇을 고정하나:
 *  ① 주소 모양 판정은 imageAllowlist.service 한 곳(proxyImageRef) — reviewInspect 에 정규식 사본을 두지 않는다.
 *  ② 두 모양 모두 **같은 안전 규칙**(사진 통로의 허용 목록·이체결과·영수증 거절 + 조회 실패 땐 image/* 만)을 통과해야 받는다.
 *  ③ 못 받은 예시는 그 예시만 빠지고 판정은 계속(fail-open) — 단 **조용히 빠지지 않고 로그를 남긴다**(같은 주소는 TTL 안에 1번).
 *  ④ 예시 구성이 바뀌면 키 목록(= 캐시 지문 sampleSig 재료)이 바뀐다 — 옛 캐시가 새 예시를 모른 채 히트하지 않는다.
 *
 * 실행: node tests/sampleGuideImageUrl.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
let n = 0;
const failed = [];
// 실패해도 끝까지 돌려 어디가 깨졌는지 한 번에 보인다(마지막에 비정상 종료)
const ok = (name, cond) => { if (cond) { n++; console.log('  ✓ ' + name); } else { failed.push(name); console.log('  ✗ ' + name); } };

/* drive.service 는 실 자격증명이 필요하다 — 받기 호출만 기록하는 스텁 */
const drivePath = require.resolve('../src/services/drive.service');
const _dl = [];
let _dlMime = 'image/png';
require.cache[drivePath] = {
  id: drivePath, filename: drivePath, loaded: true, exports: {
    downloadFile: async (id) => { _dl.push(id); return { buffer: Buffer.from('IMG:' + id), mimeType: _dlMime, name: id }; },
  },
};

const { logger } = require('../src/utils/logger');
const warns = [];
const _origWarn = logger.warn.bind(logger);
logger.warn = (m) => { warns.push(String(m)); };

const RI = require('../src/services/reviewInspect.service');
const AL = require('../src/services/imageAllowlist.service');

const ID = (c, i) => String(c).repeat(24) + String(i).padStart(2, '0');       // 26자 — [-\w]{20,}
const HOST = 'https://api.example.com';
const drv = (id) => `${HOST}/api/drive/image/${id}`;
const gde = (id) => `${HOST}/api/order/guide-image/${id}`;

/* 설정 표(app_settings)와 허용 목록 판정을 흉내내는 스텁 pool */
function settingsPool(map) {
  return { query: async (sql, params) => {
    if (/FROM app_settings WHERE key = ANY/.test(sql)) {
      return { rows: params[0].filter(k => map[k] != null).map(k => ({ key: k, value: map[k] })) };
    }
    return { rows: [] };
  } };
}
let _allow = {};   // id → { private, allowed }
let _allowQ = [];
function allowPool(throwIt) {
  return { query: async (sql, params) => {
    _allowQ.push({ sql, id: params[0] });
    if (throwIt) throw new Error('boom');
    return { rows: [_allow[params[0]] || { private: false, allowed: false }] };
  } };
}
function reset({ allow = {}, throwIt = false, mime = 'image/png' } = {}) {
  _allow = allow; _allowQ = []; _dl.length = 0; _dlMime = mime; warns.length = 0;
  AL.__resetCacheForTest(); AL.__setPoolForTest(allowPool(throwIt));
}
const okAllow = (...ids) => Object.fromEntries(ids.map(i => [i, { private: false, allowed: true }]));

(async () => {
  /* ═══ 1) 주소 모양 판정 — 단일 출처 ═══ */
  console.log('\n1) 주소 모양 판정(imageAllowlist 한 곳)');
  const a = ID('a', 1), b = ID('b', 2);
  ok('proxyImageRef 가 있다', typeof AL.proxyImageRef === 'function');
  const _ref = (u) => { try { return JSON.stringify(AL.proxyImageRef(u)); } catch (_) { return 'ERR'; } };
  ok('옛 모양(drive/image) → { kind:drive, id }',
    _ref(drv(a)) === JSON.stringify({ kind: 'drive', id: a }));
  ok('★ 새 모양(guide-image) → { kind:guide, id }',
    _ref(gde(b)) === JSON.stringify({ kind: 'guide', id: b }));
  ok('쿼리·해시가 붙어도 번호만 읽는다', (AL.proxyImageRef && AL.proxyImageRef(gde(b) + '?x=1#h') || {}).id === b);
  ok('모르는 모양·빈 값·번호 짧음 → null',
    _ref('https://x.example.com/a.png') === 'null'
    && _ref('') === 'null' && _ref(null) === 'null'
    && _ref(`${HOST}/api/order/guide-image/short`) === 'null'
    && _ref('https://drive.google.com/file/d/' + a + '/view') === 'null');
  const svc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'reviewInspect.service.js'), 'utf8');
  ok('★ reviewInspect 에 사진 통로 주소 정규식 사본이 없다(모양 판정은 imageAllowlist 한 곳)',
    !/api\\\/drive\\\/image/.test(svc) && !/api\\\/order\\\/guide-image/.test(svc));

  /* ═══ 2) 새 모양으로 저장된 예시가 실제로 붙는다 ═══ */
  console.log('\n2) 새 모양 예시가 붙는다');
  const o = [ID('c', 1), ID('c', 2), ID('c', 3), ID('c', 4), ID('c', 5)];
  // 운영 실물과 같은 모양: [옛 1장, 새 4장]
  const orderVal = JSON.stringify([drv(o[0]), gde(o[1]), gde(o[2]), gde(o[3]), gde(o[4])]);
  reset({ allow: okAllow(...o) });
  RI.__setPoolForTest(settingsPool({ route_sample_order_capture: orderVal }));
  let ex = await RI.loadOrderExtractionSamples();
  /* 사용자 결정 2026-12-07 — 주문정보 추출은 예시 1장(가장 최근 등록)만. 4장으로 늘렸더니 정확도 이득 없이
     요청 1.26→2.43MB · 비용 +68%(결정 465). 다른 읽기 경로(리뷰 판별·현금영수증·자동분류)는 상한 그대로. */
  ok('★★ 구매캡처 예시 5장(옛 1+새 4) → 주문추출에는 최근 등록 1장만 붙는다(상한 1)', ex.length === 1);
  ok('최근 등록 우선 — 맨 뒤(가장 최근) 새 모양 1장이 붙는다', ex.length === 1 && ex[0].data && ex[0].mimeType === 'image/png'
    && ex[0].data === Buffer.from('IMG:' + o[4]).toString('base64'));
  ok('★ 새 모양 번호도 드라이브 받기에 그대로 쓰인다', o.slice(1).every(id => _dl.includes(id)));
  const keysAfter = ex.map(s => s.key).join('|');
  ok('키에 주소 해시 접미가 붙는다', ex.length === 1 && /^extract_order_capture#[0-9a-f]{8}$/.test(ex[0].key));
  ok('★ 같은 구성을 다른 읽기 경로(자동분류)로 읽으면 상한 1에 걸리지 않고 5장 전부 읽는다(나머지 경로 불변)',
    (await RI.loadRouteSamples()).filter(s => s.kind === 'order_capture').length === 5);

  reset({ allow: okAllow(...o) });
  RI.__setPoolForTest(settingsPool({ route_sample_order_capture: JSON.stringify([drv(o[0])]) }));
  const exBefore = await RI.loadOrderExtractionSamples();
  ok('★ 예시 구성이 바뀌면 키 목록(= sampleSig 재료)이 바뀐다 — 옛 캐시 히트 방지',
    exBefore.length === 1 && exBefore.map(s => s.key).join('|') !== keysAfter);

  /* ═══ 3) 같은 안전 규칙 ═══ */
  console.log('\n3) 같은 안전 규칙');
  const g1 = ID('d', 1), g2 = ID('d', 2), g3 = ID('d', 3);
  reset({ allow: { [g1]: { private: false, allowed: false } } });
  RI.__setPoolForTest(settingsPool({ route_sample_order_capture: gde(g1) }));
  ex = await RI.loadOrderExtractionSamples();
  ok('★ 허용 목록에 없는 guide-image 번호는 드라이브를 읽지 않고 빠진다(통로 404 와 같은 판정)',
    ex.length === 0 && !_dl.includes(g1));
  ok('빠진 사실이 로그에 남는다(조용한 절단 금지)', warns.some(w => w.includes('예시') && w.includes(g1.slice(0, 8))) || warns.some(w => /허용 목록/.test(w)));

  reset({ allow: { [g2]: { private: true, allowed: true } } });
  RI.__setPoolForTest(settingsPool({ route_sample_order_capture: gde(g2) }));
  ok('★ 이체결과·영수증 거절 목록 번호는 어느 모양이든 받지 않는다', (await RI.loadOrderExtractionSamples()).length === 0 && !_dl.includes(g2));

  const d3 = ID('e', 3);
  reset({ allow: { [d3]: { private: true, allowed: true } } });
  RI.__setPoolForTest(settingsPool({ route_sample_order_capture: drv(d3) }));
  ok('★ 옛 모양(drive/image)도 같은 규칙 — 거절 목록이면 받지 않는다', (await RI.loadOrderExtractionSamples()).length === 0 && !_dl.includes(d3));

  /* 조회 실패 = fail-open 이되 사진(image/*)만 */
  const f1 = ID('f', 1), f2 = ID('f', 2);
  reset({ throwIt: true, mime: 'image/jpeg' });
  RI.__setPoolForTest(settingsPool({ route_sample_order_capture: gde(f1) }));
  ok('허용 판정 조회 실패 → 사진이면 받는다(fail-open)', (await RI.loadOrderExtractionSamples()).length === 1);
  reset({ throwIt: true, mime: 'text/csv' });
  RI.__setPoolForTest(settingsPool({ route_sample_order_capture: gde(f2) }));
  ok('★ 조회 실패 중에도 사진이 아닌 파일은 안 받는다', (await RI.loadOrderExtractionSamples()).length === 0);

  /* ═══ 4) 모르는 모양 = 그 예시만 빠지고 로그 ═══ */
  console.log('\n4) 모르는 주소 모양');
  const k1 = ID('h', 1);
  const weird = 'https://cdn.example.com/samples/unknown-' + ID('h', 9) + '.png';
  reset({ allow: okAllow(k1) });
  RI.__setPoolForTest(settingsPool({ route_sample_order_capture: JSON.stringify([weird, gde(k1)]) }));
  ex = await RI.loadOrderExtractionSamples();
  ok('★ 모르는 모양은 빠지고 알아보는 예시는 그대로 붙는다(판정 계속)', ex.length === 1 && _dl.length === 1 && _dl[0] === k1);
  ok('★ 모르는 모양으로 빠질 때 로그가 남는다', warns.some(w => /모르는 주소 모양|주소 모양/.test(w) && w.includes('unknown-')));
  const w1 = warns.length;
  await RI.loadOrderExtractionSamples();
  ok('같은 주소 경고는 반복 판정마다 쏟아내지 않는다(TTL 안 1번)', warns.length === w1);

  /* ═══ 5) 다른 읽기 경로도 같은 함수 ═══ */
  console.log('\n5) 리뷰·현금영수증·자동분류 읽기 경로');
  const r1 = ID('r', 1), r2 = ID('r', 2), r3 = ID('r', 3);
  reset({ allow: okAllow(r1, r2, r3) });
  RI.__setPoolForTest(settingsPool({
    review_inspect_sample_naver_mo: gde(r1),
    cash_receipt_sample_naver: gde(r2),
    route_sample_purchase_confirm: JSON.stringify([gde(r3)]),
  }));
  const rv = await RI.loadSamplesFor('naver');
  ok('★ 리뷰 예시(loadSamplesFor)가 새 모양을 붙인다', rv.length === 1 && rv[0].kind === 'review');
  const rc = await RI.loadReceiptSamplesFor('naver');
  ok('★ 현금영수증 예시(loadReceiptSamplesFor)가 새 모양을 붙인다', rc.length === 1 && rc[0].kind === 'receipt');
  const rt = await RI.loadRouteSamples();
  ok('★ 자동분류 예시(loadRouteSamples)가 새 모양을 붙인다', rt.length === 1);
  const sub = await RI.submissionSamples({ expectedChannel: 'naver', slotKey: 'review' });
  ok('★ 제출 판별 조립 단일 지점(submissionSamples)에 리뷰+자동분류 예시가 함께 실린다', sub.length === 2);

  RI.__setPoolForTest(null); AL.__setPoolForTest(null);
  logger.warn = _origWarn;
  console.log(`\n${n} passed, ${failed.length} failed`);
  assert.strictEqual(failed.length, 0, '실패: ' + failed.join(' / '));
})().catch(e => { logger.warn = _origWarn; console.error(e); process.exit(1); });
