'use strict';
// 결정 473 — 가림(*) 판정 단일 출처. 서버 한 벌(utils/maskedText) · 화면 한 벌(frontend/js/masked-text.js) · 같은 답 · 사본 재발 금지.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const server = require('../src/utils/maskedText');
const front = require('../../frontend/js/masked-text');

const root = path.resolve(__dirname, '../..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

// 1) 판정 규칙
{
  const strict = ['*', '＊', '●', '○', '◯', '◉', '•'];
  for (const ch of strict) {
    for (const f of ['recipient', 'phone', 'address']) assert.strictEqual(server.hasMask('김' + ch + '수', f), true, `${ch} ${f}`);
  }
  // 연락처 = x X · 도 가림
  assert.strictEqual(server.hasMask('010-xxxx-1234', 'phone'), true);
  assert.strictEqual(server.hasMask('010-XXXX-1234', 'phone'), true);
  assert.strictEqual(server.hasMask('010-····-1234', 'phone'), true);
  assert.strictEqual(server.hasMask('···-9999', 'phone'), true);
  assert.strictEqual(server.hasMask('010-1234-5678', 'phone'), false);
  assert.strictEqual(server.hasMask('01012345678', 'phone'), false);
  // 이름·주소: 연달아 2개 이상일 때만
  assert.strictEqual(server.hasMask('서울 강남구 xx동 xxx호', 'address'), true);
  assert.strictEqual(server.hasMask('서울 강남구 ○○동', 'address'), true);
  assert.strictEqual(server.hasMask('김xx', 'recipient'), true);
  for (const ch of ['x', 'X', '·']) assert.strictEqual(server.hasMask('김' + ch + '수', 'recipient'), true, '한글 이름의 ' + ch);
  // ★ 실제 주소의 영문 x·가운뎃점은 정상(운영 읽기 집계 결정 473)
  assert.strictEqual(server.hasMask('서울 강남구 테헤란로 12 BOX타워 3층', 'address'), false);
  assert.strictEqual(server.hasMask('경기도 성남시 분당구 xo빌딩 301호', 'address'), false);
  assert.strictEqual(server.hasMask('광주·전남 혁신도시 101동 202호', 'address'), false);
  assert.strictEqual(server.hasMask('Alex Kim', 'recipient'), false);
  assert.strictEqual(server.hasMask('', 'address'), false);
  assert.strictEqual(server.hasMask(null, 'phone'), false);
  assert.strictEqual(server.hasMask(undefined, 'recipient'), false);
}

// 2) maskedReject — 한 문장·칸 이름
{
  assert.strictEqual(server.MASK_MESSAGE, '가려진(*) 글자를 실제 정보로 채워 주세요');
  assert.strictEqual(front.MESSAGE, server.MASK_MESSAGE);
  assert.strictEqual(server.maskedReject({ recipient: '김민수', phone: '010-1234-5678', address: '서울 강남 1' }), null);
  const r = server.maskedReject({ recipient: '김*수', phone: '010-****-5678', address: '서울 ***동' });
  assert.strictEqual(r.code, 'MASKED_INFO_REMAINS');
  assert.strictEqual(r.field, 'recipient');
  assert.deepStrictEqual(r.fields, ['recipient', 'phone', 'address']);
  assert.strictEqual(r.error, server.MASK_MESSAGE);
  assert.strictEqual(server.firstMaskedField({ recipient: '김민수', phone: '010-****-5678', address: 'x' }), 'phone');
}

// 3) 서버 한 벌 = 화면 한 벌 (같은 표본 · 같은 답)
{
  const samples = ['', '김민수', '김*수', '김＊수', '김●수', 'Alex', 'xx', 'x', 'X·', '010-1234-5678', '010-****-5678', '010-xxxx-1234', '···-9999',
    '서울 강남구 테헤란로 ***, ***동 ****호', '서울 BOX타워 3층', '광주·전남', '서울 xx동 12', '경기 ○○시', '부산 ◯◯구 1', '대전 ◉ 1', '제주 • 1', '서울 x동 2호', '서울 XX 3호', '김x수', '김·수', '김X수', 'Alex Kim'];
  for (const s of samples) for (const f of ['recipient', 'phone', 'address']) {
    assert.strictEqual(front.hasMask(s, f), server.hasMask(s, f), `${JSON.stringify(s)} ${f}`);
  }
  const v = { recipient: '김*수', phone: '010-1234-5678', address: '서울 xx동' };
  assert.deepStrictEqual(front.maskedFields(v), server.maskedFields(v));
  assert.strictEqual(front.firstMaskedField(v), server.firstMaskedField(v));
}

// 4) 사본 재발 금지 — 가림 글자 집합을 손으로 다시 적은 정규식이 단일 출처 밖에 남지 않는다
{
  const files = [
    'server/src/services/identity.service.js', 'server/src/services/reviewerOrderIdentity.service.js',
    'server/src/services/dualPurchaseSubmission.service.js', 'server/src/services/reviewerIdentityFold.service.js',
    'frontend/js/search-app.js', 'frontend/js/manual-order.js',
  ];
  for (const f of files) {
    const src = read(f);
    assert(!/\*＊●○◯◉•/.test(src), `${f}: 가림 글자 집합 사본 금지 — utils/maskedText 또는 MaskedText 를 쓴다`);
  }
  assert(/require\('\.\.\/utils\/maskedText'\)/.test(read('server/src/services/reviewerOrderIdentity.service.js')));
  assert(/require\('\.\.\/utils\/maskedText'\)/.test(read('server/src/services/identity.service.js')));
  assert(/require\('\.\.\/utils\/maskedText'\)/.test(read('server/src/services/dualPurchaseSubmission.service.js')));
  assert(/require\('\.\.\/utils\/maskedText'\)/.test(read('server/src/services/reviewerIdentityFold.service.js')));
  assert(/js\/masked-text\.js/.test(read('frontend/search.html')), 'search.html 이 masked-text.js 를 search-app.js 보다 먼저 싣는다');
  const html = read('frontend/search.html');
  assert(html.indexOf('js/masked-text.js') < html.indexOf('js/search-app.js'));
}
console.log('maskedTextSingleSource ok');
