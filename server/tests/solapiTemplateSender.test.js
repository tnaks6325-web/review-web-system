'use strict';
/**
 * solapiTemplateSender.test.js — 일반 템플릿 알림톡(sendTemplateAlimTalk · 결정 484)은 독촉 템플릿 환경변수 없이도 동작하고,
 * 독촉(getSolapiStatus·sendReviewAlimTalk·sendSms)의 설정 판정은 그대로다.
 *   실행: node tests/solapiTemplateSender.test.js
 */
const assert = require('assert/strict');
const KEYS = ['SOLAPI_API_KEY', 'SOLAPI_API_SECRET', 'SOLAPI_PF_ID', 'SOLAPI_SENDER_NUMBER',
  'SOLAPI_REVIEW_TEMPLATE_ID_1', 'SOLAPI_REVIEW_TEMPLATE_ID_2', 'SOLAPI_REVIEW_TEMPLATE_ID_3'];
for (const k of KEYS) delete process.env[k];
const solapi = require('../src/services/solapi.service');

const okFetch = (calls) => async (url, init) => {
  calls.push({ url, init });
  return { ok: true, status: 200, text: async () => JSON.stringify({ messageList: [{ messageId: 'M1', statusCode: '2000' }], groupInfo: { groupId: 'G1' } }) };
};
let passed = 0;
const ok = async (name, f) => { await f(); passed++; console.log('  ✓ ' + name); };

(async () => {
  Object.assign(process.env, { SOLAPI_API_KEY: 'k', SOLAPI_API_SECRET: 's', SOLAPI_PF_ID: 'pf', SOLAPI_SENDER_NUMBER: '0212345678' });

  await ok('공급자 공통 설정만 있으면 일반 템플릿 알림톡이 나간다(독촉 템플릿 3개 없어도)', async () => {
    const calls = [];
    const r = await solapi.sendTemplateAlimTalk({ to: '010-1234-5678', templateId: 'TPL-X', variables: { a: 'b' } }, { fetchImpl: okFetch(calls) });
    assert.equal(r.accepted, true); assert.equal(calls.length, 1);
    assert.equal(JSON.parse(calls[0].init.body).messages[0].kakaoOptions.templateId, 'TPL-X');
  });

  await ok('독촉 설정 판정은 그대로 — 템플릿 3개가 없으면 configured=false · 누락 목록에 템플릿 포함', async () => {
    const st = solapi.getSolapiStatus();
    assert.equal(st.configured, false);
    assert.deepEqual(st.missing, ['SOLAPI_REVIEW_TEMPLATE_ID_1', 'SOLAPI_REVIEW_TEMPLATE_ID_2', 'SOLAPI_REVIEW_TEMPLATE_ID_3']);
  });

  await ok('독촉·문자 전송은 여전히 템플릿 설정이 없으면 요청 전에 막힌다(동작 불변)', async () => {
    const calls = [];
    await assert.rejects(() => solapi.sendSms({ to: '01012345678', text: 'hi' }, { fetchImpl: okFetch(calls) }), (e) => e.code === 'SOLAPI_NOT_CONFIGURED');
    assert.equal(calls.length, 0);
  });

  await ok('공통 설정(키·비밀·발신번호·채널)이 비면 일반 알림톡도 요청 전에 막힌다', async () => {
    delete process.env.SOLAPI_PF_ID;
    const calls = [];
    await assert.rejects(() => solapi.sendTemplateAlimTalk({ to: '01012345678', templateId: 'T' }, { fetchImpl: okFetch(calls) }),
      (e) => e.code === 'SOLAPI_NOT_CONFIGURED' && /SOLAPI_PF_ID/.test(e.message) && !/REVIEW_TEMPLATE/.test(e.message));
    assert.equal(calls.length, 0);
    process.env.SOLAPI_PF_ID = 'pf';
  });

  await ok('독촉 템플릿까지 모두 있으면 getSolapiStatus 는 configured=true', async () => {
    for (const i of [1, 2, 3]) process.env['SOLAPI_REVIEW_TEMPLATE_ID_' + i] = 'T' + i;
    assert.deepEqual(solapi.getSolapiStatus(), { configured: true, missing: [] });
    assert.deepEqual(solapi.getSolapiProviderStatus(), { configured: true, missing: [] });
  });

  console.log(`\n${passed} passed`);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
