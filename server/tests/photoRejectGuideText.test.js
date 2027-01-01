/**
 * photoRejectGuideText.test.js — 받은 사진 반려 리뷰어 화면 개선(결정 546)
 *  ① 반려 1:1 안내 문구 원문 · 안내가 말하는 버튼 이름이 index.html 에 실제로 있다(어긋나면 빨개진다)
 *  ② 반려 중 제출완료 카드 · 참여상품 정보 창 · 수정요청 창 안내(반려 중일 때만)
 *  ③ 받은 사진 [저장]·[모두 저장] 높이 44px
 * 실행: node tests/photoRejectGuideText.test.js — 외부 호출 0(소스 읽기 + vm). PB_SOFT=1 이면 실패를 전부 보여 준다(RED 확인용).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0;
const SOFT = process.env.PB_SOFT === '1'; const failed = [];
const t = (name, cond) => { if (SOFT && !cond) { failed.push(name); console.log('  ✗ ' + name); return; } assert(cond, name); pass++; console.log('  ✓ ' + name); };
const FRONT = path.join(__dirname, '..', '..', 'frontend');
const FE = p => fs.readFileSync(path.join(FRONT, p), 'utf8');
function grabFn(src, name) {
  const i = src.indexOf('function ' + name + '(');
  if (i < 0) throw new Error('함수를 찾지 못함: ' + name);
  let d = 0; const k = src.indexOf('{', i);
  for (let j = k; j < src.length; j++) { if (src[j] === '{') d++; else if (src[j] === '}') { d--; if (d === 0) return src.slice(i, j + 1); } }
  throw new Error('닫는 괄호 없음: ' + name);
}

const IM = require('../src/utils/inspectMessages');
const IDX = FE('index.html');
const PD = FE('js/photo-dist-reviewer.js');
const SEARCH = FE('search.html');

console.log('\n▶ 받은 사진 반려 — 리뷰어 화면 개선 (결정 546)\n');

console.log('① 반려 1:1 안내 문구');
const REJECT_TEXT = '업체에서 받으신 사진이 리뷰에 사용되지 않아 반려되었습니다.\n\n'
  + '받은 업체 사진을 넣어 리뷰를 다시 작성하신 뒤, 새 캡처를 수정요청으로 보내 주세요.\n\n'
  + '1. 리뷰내역 > 제출완료 > 이 작업 누르기\n'
  + '2. 제출 이미지 확인 · 수정요청 누르기\n'
  + '3. 이 이미지 교체 요청 누르기\n'
  + '4. 새 이미지 고르고 수정 요청 보내기\n\n'
  + '담당자가 확인해 반영하면 받은 사진을 다시 확인하고, 통과하면 리뷰비가 지급됩니다.\n\n'
  + '이미 받은 사진을 쓰셨다면 이 채팅으로 알려주세요.';
const RELEASE_TEXT = '받은 업체 사진 확인이 끝나 반려가 풀렸습니다.\n\n'
  + '리뷰비는 다시 지급 대상으로 돌아왔어요. 추가로 하실 일은 없습니다.\n\n'
  + '궁금한 점은 이 채팅으로 알려주세요.';
t('★ 반려 안내 문구 원문 = 실제 경로 4단계(조사.md 확정 문구)', IM.DEFAULTS.photo_unused === REJECT_TEXT);
t('★ 안내가 말하는 버튼·탭 이름이 화면에 실제로 있다(어긋나면 빨개진다) — 제출 이미지 확인 · 수정요청 / 이 이미지 교체 요청 / 수정 요청 보내기 / 제출완료 / 리뷰내역',
  ['제출 이미지 확인 · 수정요청', '이 이미지 교체 요청', '수정 요청 보내기', '제출완료', '리뷰내역'].every(w => IM.DEFAULTS.photo_unused.includes(w) && IDX.includes(w)));
t('★ 안내 문구에 시스템 내부 말(AI·자동·오류코드)이 없다 · 1000자 이하(1:1 문의 저장 한도)', !/AI|자동|code|오류/.test(IM.DEFAULTS.photo_unused + String(IM.DEFAULTS.photo_unused_release || '')) && IM.DEFAULTS.photo_unused.length <= 1000 && String(IM.DEFAULTS.photo_unused_release || '').length <= 1000 && !!IM.DEFAULTS.photo_unused_release);
t('★ 반려 해제 안내 종류 photo_unused_release 가 설정표(단일 출처)에 있다 — 직원이 설정에서 고칠 수 있고 원문이 확정 문구와 같다', IM.KEYS.includes('photo_unused_release') && IM.DEFAULTS.photo_unused_release === RELEASE_TEXT);
t('해제 안내는 줄 단위라 {reason} 자리표시자를 쓰지 않는다', !/\{reason\}/.test(IM.DEFAULTS.photo_unused_release));

console.log('② 반려 중 카드 · 정보 창 · 수정요청 창 (index.html)');
t('★ 카드 단건: 반려 중이면 초록 「제출완료」 대신 빨간 「반려 중」 · 「입금 보류 중」 칩 · 이유 한 줄 · [수정요청] 버튼', /item\.photoHold === true/.test(IDX) && />반려 중<\/span>/.test(IDX) && /입금 보류 중/.test(IDX) && /_reEditBtnHtml\(item, 'min-height:36px/.test(IDX));
t('★ 반려 이유 글은 한 곳(PHOTO_HOLD_LEAD)에서만 정한다 — 카드·정보 창·수정요청 창이 같은 문장', (IDX.match(/받은 업체 사진이 리뷰 캡처에 보이지 않아 반려됐어요\./g) || []).length === 1 && /PHOTO_HOLD_LEAD/.test(IDX));
t('★ 서버 표시가 없으면(옛 서버) 종전 카드 — photoHold 는 === true 로만 본다(truthy 금지)', !/item\.photoHold\s*(\?|&&|\)|\|\|)/.test(IDX.replace(/item\.photoHold === true/g, '')) && !/it\.photoHold\s*(\?|&&|\)|\|\|)/.test(IDX.replace(/it\.photoHold === true/g, '')));
t('다건 묶음 줄: 해당 줄 배지만 「반려 중 · 입금 보류」(빨강)', /반려 중 · 입금 보류/.test(IDX));
t('★ 참여상품 정보 창: 반려 중이면 이름 옆 「반려 중」 · 빨간 안내 박스 · [제출 이미지 확인 · 수정요청] 채움 버튼(먹색 — 결정 541 · 종전 파란 그라데이션)', /const holdOn = done && list\.length === 1 && it\.photoHold === true/.test(IDX) && /PHOTO_HOLD_PAY/.test(IDX) && /background:#1f1b16[^']*color:#fff[^']*\uD83D\uDDBC 제출 이미지 확인 · 수정요청|background:#1f1b16[\s\S]{0,200}제출 이미지 확인 · 수정요청/.test(IDX));
t('★ 수정요청 창 맨 위 순서 안내는 반려 중일 때만 — _reEditCtx.hold 일 때만 붙인다', /_reEditCtx && _reEditCtx\.hold\) html \+= _photoHoldStepsHtml\(\)/.test(IDX) && /hold: item\.photoHold === true/.test(IDX));
{
  const sb = { escHtml: s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])), out: null };
  vm.createContext(sb);
  try {
    vm.runInContext(IDX.match(/const PHOTO_HOLD_LEAD = [^\n]+\n/)[0] + IDX.match(/const PHOTO_HOLD_PAY\s*= [^\n]+\n/)[0] + grabFn(IDX, '_photoHoldStepsHtml') + ';out = _photoHoldStepsHtml()', sb);
  } catch (e) { sb.out = ''; }
  t('★ 수정요청 창 안내가 실제 순서를 말한다 — 이 이미지 교체 요청 → 새 이미지 선택 → 수정 요청 보내기 · 담당자 확인 한 줄', /반려됐어요/.test(sb.out) && /1\. 바꿀 이미지의 \[이 이미지 교체 요청\]/.test(sb.out) && /2\. 새 이미지 선택/.test(sb.out) && /3\. \[수정 요청 보내기\]/.test(sb.out) && /담당자가 확인해 반영하면/.test(sb.out));
}
t('★ 반려 안내 글의 버튼 이름이 수정요청 창 실제 버튼 글자와 같다(이 이미지 교체 요청 · 수정 요청 보내기)', /이 이미지 교체 요청/.test(IDX.replace(/\[이 이미지 교체 요청\]/g, '')) && /수정 요청 보내기/.test(IDX.replace(/\[수정 요청 보내기\]/g, '')));

console.log('③ 받은 사진 [저장] · [모두 저장] 높이');
const saveBtn = (PD.match(/<button type="button" data-pdsave=[^`]*?<\/button>/) || [''])[0];
const allBtn = (PD.match(/<button type="button" data-pdall=[^`]*?<\/button>/) || [''])[0];
t('★ [저장] 버튼이 min-height:44px(폰 터치 기준 44)', /min-height:44px/.test(saveBtn));
t('★ [모두 저장] 버튼도 min-height:44px — 둘 높이가 같다', /min-height:44px/.test(allBtn));
t('글자 크기·색·모서리는 그대로(저장 .78rem · 모두 저장 .88rem · 짙은 파랑 #1f4fa3(결정 541 · 종전 #0057b8) · 모서리 9px/13px)', /font-size:\.78rem/.test(saveBtn) && /border-radius:9px/.test(saveBtn) && /font-size:\.88rem/.test(allBtn) && /border-radius:13px/.test(allBtn) && /color:#1f4fa3/.test(saveBtn + allBtn));
t('★ 이 파일이 바뀌었으니 search.html 의 ?v= 태그도 바뀌었다(옛 파일 캐시 방지 — 종전 20261228-photosave-prefetch 가 아니다)', /js\/photo-dist-reviewer\.js\?v=(?!20261228-photosave-prefetch")[0-9a-z-]+"/.test(SEARCH));

console.log(failed.length ? `\n✗ 실패 ${failed.length}건` : `\n✅ ${pass}개 통과`);
if (failed.length) process.exit(1);
