'use strict';
// 결정 451 — Gemini 2.5 Flash 단종 대응 · 네이버 주문번호 자릿수 재확인.
// 실제 SDK·네트워크·운영 데이터 없음: @google/generative-ai 를 가짜로 바꿔 끼워 보낸 설정과 호출을 본다.
const assert = require('assert');
const path = require('path');

const SDK = require.resolve('@google/generative-ai');
const SVC = path.join(__dirname, '../src/services/gemini.service.js');

function load(env, replies) {
  const calls = [];
  const models = [];
  delete require.cache[SVC];
  require.cache[SDK] = { id: SDK, filename: SDK, loaded: true, exports: {
    GoogleGenerativeAI: class {
      getGenerativeModel(opts) {
        models.push(opts);
        return { generateContent: async (req) => {
          calls.push(req);
          const r = replies.shift();
          if (r instanceof Error) throw r;
          return { response: { text: () => (typeof r === 'string' ? r : JSON.stringify(r)) } };
        } };
      }
    } } };
  for (const k of ['GEMINI_MODEL', 'GEMINI_API_KEY', 'GEMINI_API_KEYS']) delete process.env[k];
  Object.assign(process.env, env);   // 키는 첫 호출 때 읽힌다 — 다음 load() 전까지 그대로 둔다
  const svc = require(SVC);
  return { svc, calls, models };
}

const IMG = Buffer.from('fake image ' + Math.random()).toString('base64');
const BASE = { orderNumber: '', recipient: '홍길동', phone: '010-1234-5678', address: '서울 중구 세종대로 1', price: '10,000',
  orderer: '', productName: '상품', productOption: '', orderDate: '2026.11.30', store: '네이버', deliveryMemo: '' };
let n = 0;
const ok = (name, cond, extra) => { assert.ok(cond, name + (extra ? ' :: ' + extra : '')); n++; console.log('  ✓', name); };

(async () => {
  console.log('[A] 모델·생성 설정');
  {
    const { svc, models } = load({ GEMINI_API_KEY: 'k' }, [{ ...BASE, orderNumber: '2026113012345678' }]);
    await svc.extractOrderFromImage(IMG, 'image/png');
    ok('기본 모델 = gemini-3.5-flash-lite', models[0].model === 'gemini-3.5-flash-lite', models[0].model);
    const gc = models[0].generationConfig;
    ok('3.x 설정: thinkingLevel minimal · thinkingBudget·temperature 없음(3.x 는 thinkingBudget 에 400)',
      gc.thinkingConfig && gc.thinkingConfig.thinkingLevel === 'minimal' && !('thinkingBudget' in gc.thinkingConfig) && !('temperature' in gc), JSON.stringify(gc));
    ok('JSON 강제 유지', gc.responseMimeType === 'application/json');
  }
  {
    const { svc, models } = load({ GEMINI_API_KEY: 'k', GEMINI_MODEL: 'gemini-2.5-flash' }, [{ ...BASE, orderNumber: '2026113012345678' }]);
    await svc.extractOrderFromImage(IMG, 'image/png');
    ok('환경변수에 남은 단종 이름(gemini-2.5-flash) → 3.5 Flash-Lite 로 바꿔 부름', models[0].model === 'gemini-3.5-flash-lite', models[0].model);
    const st = svc.getGeminiStatus();
    ok('상태 확인에 요청값·실제 모델 둘 다(키 값은 없음)', st.model === 'gemini-3.5-flash-lite' && st.requestedModel === 'gemini-2.5-flash' && !JSON.stringify(st).includes('"k"'));
  }
  {
    const { models, svc } = load({ GEMINI_API_KEY: 'k', GEMINI_MODEL: 'gemini-2.5-flash-lite' }, [{ ...BASE, orderNumber: '2026113012345678' }]);
    await svc.extractOrderFromImage(IMG, 'image/png');
    const gc = models[0].generationConfig;
    ok('단종 아닌 2.x 를 직접 고르면 종전 설정(thinkingBudget 0 · temperature 0)', models[0].model === 'gemini-2.5-flash-lite'
      && gc.thinkingConfig.thinkingBudget === 0 && gc.temperature === 0, JSON.stringify(gc));
  }

  console.log('[B] 네이버 주문번호 자릿수 재확인');
  {
    const { svc, calls } = load({ GEMINI_API_KEY: 'k' }, [{ ...BASE, orderNumber: '202610244146861' }, { orderNumber: '2026102444146861' }]);
    const r = await svc.extractOrderFromImage(IMG + 'b', 'image/png');
    ok('15자리 → 주문번호만 한 번 더 읽어 16자리로 교체', r.orderNumber === '2026102444146861' && calls.length === 2, r.orderNumber);
    const second = calls[1];
    ok('다시 읽기는 같은 이미지 + 주문번호 전용 지시', Array.isArray(second) && /주문번호/.test(second[0]) && second[1].inlineData && second[1].inlineData.data);
  }
  {
    const { svc, calls } = load({ GEMINI_API_KEY: 'k' }, [{ ...BASE, orderNumber: '20261111468779931' }, { orderNumber: '20261111468779931' }]);
    const r = await svc.extractOrderFromImage(IMG + 'c', 'image/png');
    ok('다시 읽어도 16자리가 아니면 처음 값 유지(fail-open)', r.orderNumber === '20261111468779931' && calls.length === 2);
  }
  {
    const { svc, calls } = load({ GEMINI_API_KEY: 'k' }, [{ ...BASE, orderNumber: '202610244146861' }, new Error('500 unavailable')]);
    const r = await svc.extractOrderFromImage(IMG + 'd', 'image/png');
    ok('다시 읽기 오류여도 판독 결과는 그대로 돌려준다', r.ok === true && r.orderNumber === '202610244146861' && calls.length === 2);
  }
  {
    const { svc, calls } = load({ GEMINI_API_KEY: 'k' }, [{ ...BASE, orderNumber: '2026102444146861' }]);
    await svc.extractOrderFromImage(IMG + 'e', 'image/png');
    ok('정상 16자리면 추가 호출 없음(비용 그대로)', calls.length === 1);
  }
  {
    const { svc, calls } = load({ GEMINI_API_KEY: 'k' }, [{ ...BASE, store: '쿠팡', orderNumber: '31000123456789' }]);
    await svc.extractOrderFromImage(IMG + 'f', 'image/png');
    ok('네이버가 아니면(쿠팡 14자리 등) 다시 읽지 않음', calls.length === 1);
  }
  {
    const { svc, calls } = load({ GEMINI_API_KEY: 'k' }, [{ ...BASE, store: '올리브영', orderNumber: 'Y2611110885460' }]);
    await svc.extractOrderFromImage(IMG + 'g', 'image/png');
    ok('올리브영 Y번호는 자릿수가 섞여 있어(Y+12·Y+13) 건드리지 않음', calls.length === 1);
  }

  console.log('[C] 이미지 종류 판별 — 깨진 JSON 한 번 다시 묻기');
  {
    const good = { kind: 'order_capture', confidence: 0.9, channel: 'naver', device: 'mobile' };
    const { svc, calls } = load({ GEMINI_API_KEY: 'k' }, ['{"kind":"order_capture","reason":"\\uZZ"}', good]);
    const r = await svc.classifySubmissionImage(IMG + 'h', 'image/png');
    ok('첫 응답 JSON 이 깨지면 한 번 다시 판별해 결과를 돌려준다', r.kind === 'order_capture' && calls.length === 2, JSON.stringify(r));
  }
  {
    const { svc, calls } = load({ GEMINI_API_KEY: 'k' }, ['{bad', '{bad again']);
    let threw = false;
    try { await svc.classifySubmissionImage(IMG + 'i', 'image/png'); } catch (_) { threw = true; }
    ok('다시 물어도 깨지면 종전처럼 오류(호출부 fail-open 그대로) · 최대 2번', threw && calls.length === 2);
  }

  console.log('[D] 프롬프트');
  {
    const src0 = require('fs').readFileSync(SVC, 'utf8');
    ok('네이버 주문완료 카드: 주문번호 아래 굵은 이름 = 받는 사람', /굵은 짧은 한글 이름\(오른쪽에 \[변경\] 버튼/.test(src0));
  }
  {
    const src = require('fs').readFileSync(SVC, 'utf8');
    ok('카카오 주문완료 화면: 「주문번호」가 없으면 「장바구니 번호」를 주문번호로', /장바구니 번호"만 있으면 그 번호를 orderNumber로 쓴다/.test(src));
    ok('캐시 접두 extract9 (옛 판독을 다시 쓰지 않음 — 결제금액 부품·판매가 할인/쿠폰 나눠 읽기·도로명 규칙으로 올림)', /const EXTRACT_CACHE_VERSION = 'extract9';/.test(src));
  }
  delete require.cache[SDK]; delete require.cache[SVC];
  console.log(`geminiModelMigration: ${n} checks passed`);
})().catch(e => { console.error(e); process.exit(1); });
