const fs = require('fs');
const path = require('path');
const assert = require('assert');

const recruitJs = fs.readFileSync(path.join(__dirname, '../../frontend/js/index-recruit.js'), 'utf8');
const modalJs = fs.readFileSync(path.join(__dirname, '../../frontend/js/recruit-modal.js'), 'utf8');
// 옛 관리자 대시보드 폐기(결정 267) — admin.html 은 이동 정류장이라 화면 로드 검사는 workdesk 만 본다.
const workdeskHtml = fs.readFileSync(path.join(__dirname, '../../frontend/workdesk.html'), 'utf8');

assert.match(recruitJs, /thumbUrl\.addEventListener\("paste", _pasteCampThumbImage\)/,
  '썸네일 URL 입력창에 이미지 붙여넣기 핸들러를 연결해야 합니다.');
assert.match(recruitJs, /entry\.kind === "file" && \/\^image\\\//,
  '클립보드의 이미지 파일만 업로드 대상으로 골라야 합니다.');
assert.match(recruitJs, /if \(!item\) return;[\s\S]*?e\.preventDefault\(\);/,
  '텍스트 붙여넣기는 유지하고 이미지가 있을 때만 기본 동작을 막아야 합니다.');
assert.match(recruitJs, /_uploadCampThumbFile\(file\)/,
  '붙여넣은 이미지는 파일 선택과 같은 업로드 경로를 사용해야 합니다.');
assert.match(recruitJs, /if \(input\) input\.value = url;/,
  '업로드된 이미지 URL을 썸네일 URL 입력창에 표시해야 합니다.');
assert.match(recruitJs, /5 \* 1024 \* 1024/,
  '붙여넣기 업로드에도 5MB 제한을 유지해야 합니다.');
assert.match(modalJs, /복사한 이미지를 입력창에 Ctrl\+V 하세요/,
  '모집공고 설정에 이미지 붙여넣기 안내를 표시해야 합니다.');
for (const [name, html] of [['workdesk', workdeskHtml]]) {   // (admin-siand.html 은 결정 186 44번에서 제거)
  // 결정 228·229·260·277·278·279: 이후 버전(20261012-seqdays · 20261012-optpause · 20261022-namefix · 20261022-cards · 20261022-d4 · 20261023-start · 20261024-reqmemo · 20261104-inflow(결정 333))도 썸네일 붙여넣기 동작을 그대로 담는다 — 검사 의미 불변(그 동작이 든 버전을 부르는가)
  assert.match(html, /index-recruit\.js\?v=(?:20260914-recruit-thumb-paste|20261012-seqdays|20261012-optpause|20261022-namefix|20261022-cards|20261022-d4|20261023-start|20261024-reqmemo|20261104-inflow|20261105-dual-editor|20261113-payout-order|20261118-product-line-keep|20261120-sod|20261128-deadsettings|20261207-macblue|20261209-failtext|20261214-feemix|20261216-gatename|20261216-rcpgate|20261218-bloggrade|20261218-purchasedate|20261221-blogfast|20261223-blogguide|20261228-help|20261230-pubprice)/,
    `${name} 화면은 새 썸네일 동작이 든 index-recruit.js 버전을 불러야 합니다.`);
}
for (const [name, html] of [['workdesk', workdeskHtml]]) {
  assert.match(html, /recruit-modal\.js\?v=(?:20260916-direct-delivery|20261022-cards|20261022-d4|20261024-reqmemo|20261103-qna|20261104-inflow|20261105-dual-editor|20261120-sod|20261207-macblue|20261214-feemix|20261216-gatename|20261216-rcpgate|20261218-bloggrade|20261221-blogfast|20261223-blogguide|20261228-help)/   /* 결정 338: 새 버전도 같은 붙여넣기 안내를 담는다(검사 의미 불변). */,
    `${name} 화면은 새 붙여넣기 안내가 든 recruit-modal.js 버전을 불러야 합니다.`);
}

console.log('\n✅ recruitThumbnailPaste: 9개 통과');
