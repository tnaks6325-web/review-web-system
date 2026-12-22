/**
 * campaignM3Guards.test.js — M3(프리필 자동화·관제 위젯·썸네일 업로드) 회귀가드 (소스 grep)
 * 실행: node tests/campaignM3Guards.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const readF = (p) => fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', p), 'utf8');

// 프리필 헬퍼는 공유 모듈(js/work-order-detail.js)로 이관 — 두 파일을 합쳐서 본다
// 옛 관리자 대시보드 폐기(결정 267) — index-app.js 삭제. 작업오더 상세·발행 프리필은 공유 모듈(work-order-detail.js) 한 벌.
const app = readF('js/work-order-detail.js');
const recjs = readF('js/index-recruit.js');
const modaljs = readF('js/recruit-modal.js');   // 공유 모달 마크업(미리보기 카드 부재 확인용)
const adm = readF('js/recruit-modal.js');   // 옛 관리자 대시보드 폐기(결정 267) — 공고 모달 마크업은 recruit-modal.js 한 벌

let passed = 0;
function ok(name, cond) { assert(cond, name); passed++; console.log('  ✓ ' + name); }

// ── 작업오더 → 발행 자동 프리필 ──
ok('prefill: participation 플래그 포함', /participation:\s*true/.test(app));
ok('prefill: 일일건수·총모집·구매시간대 복사', /daily_limit:\s*o\.daily_count/.test(app) && /recruit_total:\s*o\.recruit_count/.test(app) && /purchase_time:\s*(?:o\.purchase_time|_woPrefillPurchaseTime\(o\))/.test(app));
ok('prefill: 유입가이드 원본 HTML 보존(wd_inflow_html)', /wd_inflow_html:[\s\S]{0,400}o\.inflow_guide/.test(app));
ok('prefill: 평문 가이드의 첨부이미지 URL → 실제 <img> 변환(_woPlainGuideToHtml)', /function _woPlainGuideToHtml/.test(app) && /_woPlainGuideToHtml\(o\.inflow_guide\)/.test(app));
ok('변환: guide-image 프록시·Drive URL을 <img>로, 일반 URL은 <a>로', /api\\\/order\\\/guide-image\\\/\[-\\w\]\{20,\}/.test(app) && /drive\.google\.com\/thumbnail\?id=/.test(app));
ok('변환: 이미지 없으면 ""(평문 경로 유지 — 동작 불변)', /return hasImg \? html : "";/.test(app));
ok('변환: 메타 라인 제거(_woCleanGuide 재사용)', /_woCleanGuide\(raw\)/.test(app));
ok('prefill: 링크유입이면 landing_url = 유입링크 우선', /_woGuideUrls\(o\.inflow_guide\)\[0\]/.test(app));
ok('modal: 프리필 소비 시 참여형 토글 자동 ON + 시간대 파서', /prefill\.participation && document\.getElementById\("rf_participation"\)/.test(recjs) && /rfApplyPurchaseTime\(\{ timeRange: prefill\.purchase_time/.test(recjs));
// ⚠ 배선 형태 갱신(작업내용 첨부 이미지 도입) — 조립이 _igComposeInflow 한 곳으로 모였다.
//   검사 의미는 불변: "글을 안 고쳤으면 원본 HTML 그대로 · 고치면 평문 전환".
ok('modal: 선택지 유입가이드 원본 HTML은 미수정 시 그대로 전송(수정하면 평문 전환)',
  /function _ugCompose\(row, key\)/.test(recjs)
  && /return \{ html: raw, images \}/.test(recjs)
  && /inflowGuideHtml: guide\.html/.test(recjs));
ok('modal: 미리보기 변환(_htmlToPlainPreview) 존재', /function _htmlToPlainPreview/.test(recjs));

// ── 상품정보 기본값(작업오더) + 자동수집 성공 항목만 덮어쓰기 ──
ok('prefill: 작업오더 첫 상품명·결제금액 헬퍼(_woFirstProductInfo)', /function _woFirstProductInfo/.test(app) && /product_options_json/.test(app));
ok('prefill: product_name/price 프리필 전달', /_woFirstProductInfo\(o\)/.test(app) && /product_name:\s+_pi\.name/.test(app));
ok('prefill: 공고 제목 = 상품명 우선(업체명·건수 미노출), 오더 제목 폴백', /title:\s+_pi\.name \|\| o\.title/.test(app));
// ★ 규칙 = **공유 모달이 상품 미리보기 카드를 그리지 않는다**. index-recruit.js 에 남은 참조는
//   구형 화면(admin-siand.html)에 아직 있는 그 요소를 **숨기는 초기화**뿐이라 규칙 위반이 아니다
//   (문자열 존재만 금지하면 그 정리 코드까지 잡아 멀쩡한 상태를 회귀로 신고한다).
ok('modal: 작업오더 상품명·가격은 저장값으로만 유지(편집 화면 미리보기 제거)',
  /prefill\.product_name \|\| prefill\.price/.test(recjs)
  && !/id="rf_product_preview"|rf_pp_name|rf_pp_price/.test(modaljs)
  && (recjs.match(/rf_product_preview/g) || []).length <= 1
  && /rf_product_preview"\); if \(_pp\) _pp\.style\.display = "none"/.test(recjs));
ok('modal: 프리필 시 자동수집 1회 시도', /fetchProductInfo\(\{ auto: true \}\)/.test(recjs));
ok('fetch: 성공 항목만 덮어씀(누락 항목은 기존 값 유지)', /if \(r\.name\)\s+nEl\.value = r\.name;/.test(recjs) && /if \(r\.price\) pEl\.value = r\.price;/.test(recjs));
ok('fetch: 실패 시 작업오더 기본값 유지', /작업오더에 입력된 상품명\/가격을 유지합니다/.test(recjs));

// ── 시작일(062): 작업오더 start_date → 발행폼 → 시작일 전 오픈예정 ──
const routes = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'campaign.routes.js'), 'utf8');
const stateSvc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'campaignState.service.js'), 'utf8');
const cards = readF('js/campaign-cards.js');
ok('시작일: 프리필 전달(작업오더 start_date → rf_start_date)', /start_date:\s+\(o\.start_date \|\| ""\)\.slice\(0, 10\)/.test(app) && /setV\("rf_start_date", prefill\.start_date\)/.test(recjs));
ok('시작일: 발행폼 입력·저장(""=제거 센티널)·편집 프리필', /rf_start_date/.test(adm) && /payload\.start_date\s+=/.test(recjs) && /setV\("rf_start_date", \(c\.start_date/.test(recjs));
ok('시작일: 서버 상태엔진 날짜 preopen(KST 오늘 < 시작일)', /todayStr < sd/.test(stateSvc) && /kstTodayStr\(now\)/.test(stateSvc));
ok('시작일: UPDATE는 CASE 센티널(null=유지·\'\'=제거) — COALESCE 비움불가 갭 봉합', /start_date = CASE WHEN \$32::text IS NULL/.test(routes));
ok('시간창: UPDATE ""=비움(자율주문 전환) + auto_order 강제 비움(인라인 편집기 갭 봉합)', /window_start = CASE WHEN \$25::text IS NULL/.test(routes) && /auto_order === true\) \? '' : window_start/.test(routes));
ok('카드: D-일수 카운트다운 + 날짜 인지 오픈 라벨', /'D-' \+ days/.test(cards) && /function _fmtOpenLabel/.test(cards));

// ── 모집공고 로그 위젯 ──
ok('로그: 참여형 카드에만 로그 버튼', /c\.participation_mode \? .*openCampControl/.test(recjs)
  && /fa-list-ul[\s\S]{0,80}로그/.test(recjs) && /🧾 로그/.test(cards) && !/📡 관제/.test(cards));
ok('로그: 기본 화면은 작업보드형 작업 로그', /await _ccSetMode\("log"\)/.test(recjs)
  && /_ccMode === "log" \? "🗒 작업 로그"/.test(recjs)
  && /activity-log\?kind=/.test(recjs) && /ccSearchLogs/.test(recjs));
ok('로그: 작업보드와 같은 집계 서비스를 단일 출처로 사용', /tabActivityLog\(\{/.test(routes)
  && /linked_sheet_id, linked_tab_name, linked_tab_gid/.test(routes)
  && /LOG_KINDS\.filter\(k => k\.key !== 'inspect'\)/.test(routes));
ok('로그: 유형 탭·커서형 과거 이력·부분 실패 안내를 지원', /result\.kinds/.test(recjs)
  && /result\.nextBefore/.test(recjs) && /before=/.test(recjs) && /ccLogWarn/.test(recjs));
ok('로그: 기존 구매확인·취소확정은 참여 관리로 보존', /"👥 참여 관리"/.test(recjs)
  && /else await _loadCampControl\(_ccCampId\)/.test(recjs));
ok('로그: 늦게 끝난 참여 관리 조회가 작업 로그 화면을 덮지 않는다', /_ccManageSeq/.test(recjs)
  && /manageSeq !== _ccManageSeq \|\| _ccMode !== "manage"/.test(recjs)
  && /String\(campId\) !== String\(_ccCampId\)/.test(recjs));
ok('로그: 작업 로그 실패 응답도 참여 관리 전환 뒤 화면을 덮지 않는다',
  (recjs.match(/seq !== _ccLogSeq \|\| _ccMode !== "log"/g) || []).length >= 4);
ok('로그: 제출 정보와 리뷰어 정보를 한 줄에 합쳐 기록당 최대 2단',
  /<span class="tlwho"> · \$\{who\}<\/span>/.test(recjs)
  && !/event\.who \? `<div class="tlwho">/.test(recjs));
ok('관제: 오늘 집계는 KST + 유효홀드 시각 기준', /kstDay/.test(recjs) && /Date\.parse\(r\.expires_at\) > now/.test(recjs));
ok('관제: 수동확정 → POST admin/:id/confirm', /\/confirm`/.test(recjs) && /applicationId: appId/.test(recjs));
ok('관제: 수동확정은 만료·취소 건만(진행중 확정 = 주문링크 결번 방지, 리뷰 #4)', /canConfirm = \(r\.status === "expired" \|\| r\.status === "cancelled"\)/.test(recjs));
ok('관제: 무주문 확정은 강한 경고 분기', /연결된 구매 제출이 없는 신청/.test(recjs));
ok('로그: 일반·외부모집·지각 제출을 주문 원장 기준으로 구분',
  /order_submission_type/.test(routes) && /r\.order_source === 'admin_external'/.test(routes)
  && /기구매\/지각 주문도착/.test(recjs) && /외부모집 수동제출/.test(recjs) && /구매양식 제출/.test(recjs));
ok('로그: 실제 제출시각과 지각 초과시간을 표시',
  /order_submitted_at/.test(routes) && /order_overdue_seconds/.test(routes)
  && /<b>주문제출시각<\/b>/.test(recjs) && /<b>제출시각<\/b>/.test(recjs)
  && /overdueT\(r\.order_overdue_seconds\)/.test(recjs));
ok('로그: 주문 취소 뒤에도 신청 FK로 마지막 주문 출처를 복구',
  /os\.campaign_application_id = ca\.id/.test(routes) && /ORDER BY os\.submitted_at DESC/.test(routes));
// ── 확정 분리: 수동확정 → 구매확인 / 취소확정(미참여) ──
ok('관제: 만료 배지 문구 = "구매시간만료"', /chip\("#FEE2E2", "#B91C1C", "구매시간만료"\)/.test(recjs));
ok('로그: 구매확인·취소확정 두 버튼으로 분리', /✅ 구매확인/.test(recjs) && /🚫 취소확정/.test(recjs));
ok('로그: 주문 없는 운영자 확정은 구매양식 제출로 꾸미지 않는다',
  /r\.status === "submitted" && hasOrder/.test(recjs) && /구매확인 수동확정/.test(recjs));
ok('관제: 취소확정 → POST admin/:id/dismiss + campDismiss()', /\/dismiss`/.test(recjs) && /function campDismiss/.test(recjs));
ok('관제: 취소확정(dismissed)된 건은 버튼 미노출(다시 알림 안 뜸)',
  /const dismissed = !!r\.dismissed_at/.test(recjs) && /&& !dismissed/.test(recjs));

// ── 썸네일 업로드 ──
ok('썸네일: guide-image 인프라 재사용(신규 업로드 API 없음)', /\/api\/order\/guide-image/.test(recjs));
ok('썸네일: 절대 프록시 URL 저장(교차 오리진 카드 표시)', /rf_thumbnail"\)\.value = j\.url/.test(recjs));
ok('썸네일: 5MB 상한', /5 \* 1024 \* 1024/.test(recjs));
ok('공고 모달(recruit-modal.js): 파일 입력·미리보기 존재', /rf_thumb_file/.test(adm) && /rf_thumb_preview/.test(adm));

console.log(`\n✅ campaignM3Guards: ${passed}개 통과`);
