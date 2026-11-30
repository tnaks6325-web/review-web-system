'use strict';
// 결정 436 — 예전 호스팅의 설정 표(tables/app_settings)를 부르던 화면 코드를 지웠다(모집안내 점검 L6 · 사용자 선택 ①).
// 그 주소는 지금 서버에 없어 Cloudflare 가 리뷰어 홈 HTML 을 돌려주고 JSON 해석만 실패했다(헛요청 · 한 번도 보인 적 없음).
// 다시 살릴 때는 서버 공개 설정 조회(허용목록 — 결정 431 같은 정확 일치)부터 만들 것 — 이 옛 주소를 되살리지 않는다.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', '..', p), 'utf8');

test('결정 436: 화면 코드가 옛 설정 표 주소(tables/app_settings)를 부르지 않는다', () => {
  const files = ['frontend/recruit.html', 'frontend/js/index-recruit.js', 'frontend/index.html', 'frontend/workdesk.html', 'frontend/campaign.html'];
  for (const f of files) {
    const src = read(f).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.ok(!/fetch\(\s*[`"']tables\/app_settings/.test(src), f + ': 옛 설정 표 주소를 부름');
  }
});

test('결정 436: 공유 목록 — 하단 카톡 아이디 복사·입금 일정 띠·설정값 로드가 없다 · 제목은 고정값', () => {
  const h = read('frontend/recruit.html');
  assert.ok(!/function loadSettings\(/.test(h) && !/loadSettings\(\);/.test(h), 'loadSettings 남음');
  assert.ok(!/id="rcFooter"/.test(h) && !/function copyKakaoId\(/.test(h), '하단 띠·복사 함수 남음');
  // 결정 441(L2): 이름만 리뷰어 홈과 같은 「모집공고」로 — 제목이 HTML 고정값이라는 검사 의미는 불변
  assert.ok(/<title>모집공고[^<]*<\/title>/.test(h) && /id="rcPageTitle">모집공고</.test(h), '제목 고정값이 사라짐');
  assert.ok(/loadCampaigns\(\);/.test(h), '목록 불러오기 호출이 사라짐');
});

test('결정 436: 직원 화면 — 여는 단추 없는 「공통 설정 모달」 함수가 없다', () => {
  const j = read('frontend/js/index-recruit.js');
  assert.ok(!/function openRecruitSettingsModal\(/.test(j) && !/function saveRecruitSettings\(/.test(j));
});
