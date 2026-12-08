/**
 * manualMessageSend.test.js — 작업보드 문자·알림톡 직접 보내기(시안 A, 사용자 확정 2026-09-30).
 *  ① 문자: 발신 전용 안내 + 1:1 문의 주소 자동 첨부 · 같은 번호 한 번만 · 1:1 문의방에도 기록 · 발송 기록
 *  ② 알림톡: 다음 회차만 · 날짜 전(not_due)은 앞당겨 허용 · 기간 지남/3회 완료 등은 막고 사유
 *     · 자동 스위치가 꺼져 있어도 보낸다 · 원장 공유(sendOne)
 *  ③ 라우트: 내부 담당자 전원(광고주 차단) ④ 화면 배선
 * 실행: node tests/manualMessageSend.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
let passed = 0;
const ok = (label, cond) => { assert(cond, label); passed++; console.log('  ✓ ' + label); };

const pool = require('../src/db/pool');
const origQuery = pool.query;
const contact = require('../src/services/reviewerContact.service');
let _contacts = [];
contact.reviewerContactsForRows = async () => ({ items: _contacts });
const solapi = require('../src/services/solapi.service');
const csBridge = require('../src/services/csBridge.service');
const reminder = require('../src/services/reviewReminder.service');
const svc = require('../src/services/manualMessage.service');

const CPS = [
  { id: 'a', seq: 10, rowName: '김리뷰' }, { id: 'b', seq: 11, rowName: '양승호' },
  { id: 'c', seq: 12, rowName: '이중' }, { id: 'd', seq: 13, rowName: '없음' },
];
let logs = [];
const SETTINGS = new Map();
pool.query = async (sql, params) => {
  if (/FROM campaign_participants/.test(sql)) return { rows: CPS.filter(c => params[2].includes(c.id)) };
  if (/INSERT INTO manual_message_sends/.test(sql)) { logs.push(params); return { rowCount: 1 }; }
  if (/FROM app_settings WHERE key/.test(sql)) { const v = SETTINGS.get(params[0]); return { rows: v ? [{ value: v }] : [] }; }
  if (/INSERT INTO app_settings/.test(sql)) { SETTINGS.set(params[0], params[1]); return { rowCount: 1 }; }
  throw new Error('예상하지 못한 쿼리: ' + sql.slice(0, 80));
};
// 결정 366 — 문자 선점은 번호 잠금 트랜잭션 연결로 간다(BEGIN·잠금·같은 글 창 조회·COMMIT). 이 가드는 창 판정과 무관 —
// 창 조회는 0건, 나머지(선점 INSERT)는 위 정규식 db 로 넘긴다(검사 의미 불변: 발송 기록 1줄·누가·무엇을).
const origConnect = pool.connect;
pool.connect = async () => ({
  query: async (sql, params) => {
    if (/^\s*(BEGIN|COMMIT|ROLLBACK|SET LOCAL)/i.test(sql) || /pg_advisory_xact_lock/.test(sql)) return { rows: [], rowCount: 0 };
    if (/FROM manual_message_sends/.test(sql)) return { rows: [], rowCount: 0 };
    if (/INSERT INTO manual_message_sends/.test(sql)) { logs.push(params); return { rows: [{ id: 'row' + logs.length }], rowCount: 1 }; }
    return pool.query(sql, params);
  },
  release() {},
});

(async () => {
  console.log('\n▶ ① 문자');
  const full = svc.composeSms('리뷰 부탁드립니다');
  ok('발신 전용 안내와 1:1 문의 주소가 자동으로 붙는다', /발신 전용 번호라 답장을 확인할 수 없습니다/.test(full) && /review-web-system\.pages\.dev\/#cs$/.test(full));
  {
    const env = { REVIEW_WEB_HOME_URL: '' };
    const tpl = '[IA리뷰] 비타민젤리 리뷰 기한이 7일 남았습니다.\nhttps://review-web-system.pages.dev/#cs';
    ok('본문에 리뷰웹 주소가 있으면 안내 문구를 붙이지 않는다(단문 문안)', svc.composeSms(tpl, env) === tpl);
    // 결정 478 — 앞(https://)이 빠진 주소는 안드로이드 구글 메시지가 링크로 알아보지 못한다(에뮬레이터 실측)
    ok('[478] 끝에 붙는 주소는 https:// 로 시작한다', svc.homeLink(env) === 'https://review-web-system.pages.dev/#cs'
      && /\nhttps:\/\/review-web-system\.pages\.dev\/#cs$/.test(svc.composeSms('리뷰 부탁', env)));
    ok('[478] 직원이 앞 없이 쓴 우리 주소에 https:// 를 붙인다', svc.composeSms('확인 부탁\nreview-web-system.pages.dev/#cs', env)
      === '확인 부탁\nhttps://review-web-system.pages.dev/#cs');
    ok('[478] 이미 https:// · http:// 인 주소와 비슷한 다른 주소는 그대로', svc.linkifyHome('https://review-web-system.pages.dev/x', env) === 'https://review-web-system.pages.dev/x'
      && svc.linkifyHome('http://review-web-system.pages.dev', env) === 'http://review-web-system.pages.dev'
      && svc.linkifyHome('notreview-web-system.pages.dev a.review-web-system.pages.dev', env) === 'notreview-web-system.pages.dev a.review-web-system.pages.dev');
    ok('[478] 한 글에 두 번 쓴 주소 모두 · 대소문자 무시', svc.linkifyHome('A REVIEW-WEB-SYSTEM.PAGES.DEV b (review-web-system.pages.dev/#cs)', env)
      === 'A https://REVIEW-WEB-SYSTEM.PAGES.DEV b (https://review-web-system.pages.dev/#cs)');
    ok('주소 판정은 대소문자 무시', svc.hasHomeLink('REVIEW-WEB-SYSTEM.PAGES.DEV', env));
    ok('비슷한 주소는 우리 주소로 보지 않는다(호스트 경계)', !svc.hasHomeLink('notreview-web-system.pages.dev', env)
      && !svc.hasHomeLink('review-web-system.pages.dev.example.com', env) && svc.hasHomeLink('https://review-web-system.pages.dev/x', env));
    ok('주소가 없으면 종전대로 안내 문구를 붙인다', svc.composeSms('리뷰 부탁', env).includes('발신 전용'));
    ok('단문 문안(상품명 5자) = 87바이트로 단문 한도 안(결정 478 — https 주소 포함)', solapi.smsBytes(svc.composeSms(tpl, env)) === 87);
  }
  ok('주소는 설정으로 바꿀 수 있다', svc.homeLink({ REVIEW_WEB_HOME_URL: 'https://x.example/' }) === 'https://x.example/#cs'
    && svc.homeHost({ REVIEW_WEB_HOME_URL: 'https://x.example/' }) === 'x.example');
  ok('리뷰어 홈이 #cs 로 들어오면 1:1 문의 탭을 연다', /location\.hash === "#cs"[\s\S]{0,200}switchTab\("cs"\)/.test(read('frontend/index.html')));
  {
    // 결정 478 — 로그인 전에 링크로 들어온 리뷰어도 로그인 직후 그 탭이 열린다(종전: 마지막 탭/홈으로 덮임)
    const idx = read('frontend/index.html');
    const fn = idx.slice(idx.indexOf('function _applyEntryHashTab()'), idx.indexOf('document.addEventListener("DOMContentLoaded"', idx.indexOf('function _applyEntryHashTab()')));
    const login = idx.slice(idx.indexOf('async function doLogin()'), idx.indexOf('function _loginMsg('));
    ok('[478] 해시 탭 열기는 한 벌(첫 화면·로그인 직후 둘 다 같은 함수)', fn.length > 0 && /_applyEntryHashTab\(\);/.test(idx.slice(idx.indexOf('document.addEventListener("DOMContentLoaded"')))
      && /showHome\(user\);\s*_applyEntryHashTab\(\);/.test(login) && (idx.match(/location\.hash === "#cs"/g) || []).length === 1);
    const vm = require('vm'); const tabs = [];
    const S = { location: { hash: '#cs' }, switchTab: t => tabs.push(t), switchReviewSubTab: () => tabs.push('sub:done') };
    vm.runInNewContext(fn + '\n_applyEntryHashTab(); location.hash="#review"; _applyEntryHashTab(); location.hash=""; _applyEntryHashTab();', S);
    ok('[478] #cs → 문의 탭 · #review → 완료내역 · 해시 없음 → 그대로', tabs.join() === 'cs,sub:done,review');
  }

  _contacts = [
    { participantId: 'a', ok: true, name: '김리뷰', phoneFull: '01011112222', phone8: '11112222' },
    { participantId: 'b', ok: true, name: '김리뷰', phoneFull: '01011112222', phone8: '11112222', isSub: true },
    { participantId: 'c', ok: true, name: '이중', phoneFull: '', phone8: '33334444' },
    { participantId: 'd', ok: false, reason: '로그인 계정을 찾지 못했습니다' },
  ];
  const origManualPreview = reminder.manualPreview;
  reminder.manualPreview = async () => ({ byRow: new Map() });
  const origStatus = solapi.getSolapiStatus;
  solapi.getSolapiStatus = () => ({ configured: true, missing: [] });
  const sent = []; const rooms = [];
  const origSms = solapi.sendSms; const origNotice = csBridge.postAdminNotice;
  solapi.sendSms = async (a) => { sent.push(a); return { accepted: true, messageId: 'm1', type: 'LMS' }; };
  csBridge.postAdminNotice = async (a) => { rooms.push(a); return { threadId: 't1' }; };

  let billingCalls = 0; const origBilling = solapi.getAccountBilling;
  solapi.getAccountBilling = async () => { billingCalls++; return { available: true, prices: {}, spendable: 0 }; };
  let r = await svc.sendManualSms({ sheetId: 's', tabName: 't', ids: ['a', 'b', 'c', 'd'], text: '리뷰 부탁드립니다', by: '망고' });
  ok('실제 발송 경로는 단가를 다시 조회하지 않는다(단가 서버가 느려도 발송이 안 기다림)', billingCalls === 0);
  await svc.previewManualSend({ sheetId: 's', tabName: 't', ids: ['a'] });
  ok('미리보기는 단가를 조회한다', billingCalls === 1);
  solapi.getAccountBilling = origBilling;
  ok('★ 같은 번호라도 참여건(줄)마다 따로 보낸다(사장님 확정 2026-11-10 · 결정 366)', sent.length === 2 && sent.every(x => x.to === '01011112222'));
  ok('보낸 문자에 안내 문구가 붙어 있다', /발신 전용/.test(sent[0].text));
  ok('1:1 문의방에는 안내 없이 본문만 · 같은 번호(같은 문의방)는 한 번만 남긴다', rooms.length === 1 && rooms[0].message === '리뷰 부탁드립니다' && rooms[0].phone8 === '11112222' && rooms[0].by === '망고');
  const by = Object.fromEntries(r.results.map(x => [x.participantId, x]));
  ok('결과: 보냄/중복/번호 모호/대상 없음을 구분해 말한다',
    by.a.sent && by.a.roomOk && by.b.sent && by.b.roomOk && !by.b.merged && /전체 번호를 특정할 수 없습니다/.test(by.c.reason) && /로그인 계정/.test(by.d.reason));
  ok('발송 기록이 참여건마다 남는다(누가·무엇을)', logs.length === 2 && logs[0][0] === 'sms' && logs[0][13] === '망고' && /발신 전용/.test(logs[0][7]));

  r = await svc.sendManualSms({ sheetId: 's', tabName: 't', ids: ['a'], text: '   ' });
  ok('빈 내용은 거부', r.ok === false && /입력/.test(r.error));
  r = await svc.sendManualSms({ sheetId: 's', tabName: 't', ids: ['a'], text: '가'.repeat(1000) });
  ok('2000바이트 초과는 거부', r.ok === false && /너무 깁니다/.test(r.error));

  solapi.sendSms = async () => ({ accepted: false, reason: '잔액 부족' });
  rooms.length = 0;
  r = await svc.sendManualSms({ sheetId: 's', tabName: 't', ids: ['a'], text: '안내' });
  ok('문자 실패면 문의방에 남기지 않고 사유를 말한다', rooms.length === 0 && r.results[0].sent === false && /잔액 부족/.test(r.results[0].reason));
  ok('문자 바이트: 90 이하 SMS · 초과 LMS 기준', solapi.smsBytes('가'.repeat(45)) === 90 && solapi.smsBytes('a') === 1);

  console.log('\n▶ ② 알림톡(다음 회차)');
  const kst = s => new Date(s + '+09:00');
  const baseRow = { reviewIndexId: 'ri', sheetId: 's', tabName: 't', reviewerName: '김리뷰', productName: '상품',
    orderSubmissionId: 'o', orderPhone: '01011112222', orderedAt: kst('2026-09-01T12:00:00'),
    reviewStatus: 'pending', hasOpenAttempt: false };
  let candRows = [];
  const providerCalls = [];
  const db = { query: async (sql, params) => {
    if (/FROM review_index ri/.test(sql)) {
      ok('수동 발송은 기간 절을 끄고 그 줄만 읽는다', params[1] === null && params[2] === 's' && params[3] === 't' && Array.isArray(params[4]));
      return { rows: candRows };
    }
    if (/FROM review_reminder_deliveries[\s\S]*provider_status = 'accepted' AND provider_message_id IS NOT NULL/.test(sql)) return { rows: [] };
    if (/SELECT is_submitted FROM review_index/.test(sql)) return { rows: [{ is_submitted: false }] };
    if (/FROM review_closed_targets/.test(sql)) return { rows: [] };
    if (/deleted_at IS NOT NULL/.test(sql)) return { rows: [] };
    if (/INSERT INTO review_reminder_states/.test(sql)) return { rowCount: 1 };
    if (/COALESCE\(MAX\(attempt_no\)/.test(sql)) return { rows: [{ n: 1 }] };
    if (/INSERT INTO review_reminder_deliveries/.test(sql)) return { rows: [{ id: 'd1' }] };
    if (/UPDATE review_reminder_deliveries/.test(sql)) return { rowCount: 1 };
    return { rows: [], rowCount: 0 };
  } };
  const provider = { sendReviewAlimTalk: async (a) => { providerCalls.push(a); return { accepted: true, messageId: 'mx', statusCode: '2000' }; },
    getMessageStatus: async () => ({ complete: false }) };
  const obligation = require('../src/services/reviewObligation.service');
  const origFul = obligation.isFulfilled, origCan = obligation.canRemind;
  obligation.isFulfilled = async () => false; obligation.canRemind = async () => true;
  const R = reminder.createReviewReminderService({ db, provider });
  const envBefore = process.env.REVIEW_REMINDER_ENABLED;
  process.env.REVIEW_REMINDER_ENABLED = '0';
  Object.assign(process.env, { SOLAPI_API_KEY: 'k', SOLAPI_API_SECRET: 's', SOLAPI_PF_ID: 'p', SOLAPI_SENDER_NUMBER: '0212345678',
    SOLAPI_REVIEW_TEMPLATE_ID_1: 't1', SOLAPI_REVIEW_TEMPLATE_ID_2: 't2', SOLAPI_REVIEW_TEMPLATE_ID_3: 't3' });

  candRows = [
    { ...baseRow, rowIndex: 10, reminderCount: 0 },                                       // 구매 +3일: 날짜 전 → 앞당겨 허용
    { ...baseRow, rowIndex: 11, reminderCount: 3 },                                       // 3회 완료
    { ...baseRow, rowIndex: 12, reminderCount: 0, orderedAt: kst('2026-08-01T12:00:00') }, // 기간 지남
    { ...baseRow, rowIndex: 13, reminderCount: 1, hasOpenAttempt: true },                 // 결과 확인 중
  ];
  const pv = await R.manualPreview({ sheetId: 's', tabName: 't', rowIndexes: [10, 11, 12, 13], now: kst('2026-09-04T10:00:00') });
  ok('날짜가 안 된 1차는 앞당겨 보낼 수 있다', pv.byRow.get(10).ok && pv.byRow.get(10).reminderNo === 1);
  ok('3회 완료는 막는다', !pv.byRow.get(11).ok && /3회/.test(pv.byRow.get(11).reason));
  ok('기간(구매 후 14일)이 지나면 막고 문자를 권한다', !pv.byRow.get(12).ok && /문자로/.test(pv.byRow.get(12).reason));
  ok('앞 알림 결과 확인 중이면 막는다', !pv.byRow.get(13).ok && /확인/.test(pv.byRow.get(13).reason));

  const out = await R.sendManual({ sheetId: 's', tabName: 't', rowIndexes: [10, 11], now: kst('2026-09-04T10:00:00') });
  ok('자동 스위치가 꺼져 있어도 담당자 발송은 나간다', providerCalls.length === 1 && providerCalls[0].reminderNo === 1);
  ok('보낸 건은 자동 알림 원장(회차)과 같은 경로', out.results[0].sent === true && out.results[0].accepted === true);
  ok('막힌 건은 보내지 않고 사유', out.results[1].sent === false && /3회/.test(out.results[1].reason));

  obligation.isFulfilled = origFul; obligation.canRemind = origCan;
  if (envBefore == null) delete process.env.REVIEW_REMINDER_ENABLED; else process.env.REVIEW_REMINDER_ENABLED = envBefore;

  reminder.sendManual = async ({ rowIndexes }) => ({ ok: true, results: rowIndexes.map(i => ({ rowIndex: i, sent: true, accepted: i === 10, reminderNo: 2, reason: i === 10 ? '' : 'submitted_before_send', targetPhone: '01011112222' })) });
  logs = [];
  const at = await svc.sendManualAlimtalk({ sheetId: 's', tabName: 't', ids: ['a', 'b'], by: '만두' });
  ok('줄 → 표 순번으로 알림톡을 보낸다', at.results[0].sent && at.results[0].reminderNo === 2);
  ok('실패 사유를 사람 말로 바꾼다', /방금 리뷰를 제출/.test(at.results[1].reason));
  ok('알림톡도 발송 기록이 남는다', logs.length === 2 && logs[0][0] === 'alimtalk' && logs[0][9] === 2);

  reminder.manualPreview = origManualPreview; solapi.sendSms = origSms; csBridge.postAdminNotice = origNotice; solapi.getSolapiStatus = origStatus;

  console.log('\n▶ ③ 라우트');
  const tb = read('server/src/routes/trackB.routes.js');
  ok('미리보기·발송 모두 내부 담당자 전원(광고주 차단)',
    /router\.post\('\/workdesk\/manual-send\/preview', authMiddleware, internalMiddleware,/.test(tb)
    && /router\.post\('\/workdesk\/manual-send', authMiddleware, internalMiddleware,/.test(tb));
  ok('보낼 방식이 없으면 400', /보낼 방식\(sms\|alimtalk\)이 필요합니다/.test(tb));
  ok('발송 기록 표 마이그레이션', /CREATE TABLE IF NOT EXISTS manual_message_sends/.test(read('server/migrations/171_manual_message_sends.sql')));

  console.log('\n▶ ④ 화면');
  const wd = read('frontend/workdesk.html');
  ok('우클릭 메뉴에 한 줄 추가(여러 줄이면 인원수)', /row\('📨', msgN>1\?`\$\{msgN\}명에게 문자·알림톡`:'문자·알림톡 보내기', "openManualSend\(\)"/.test(wd));
  const setTab = wd.slice(wd.indexOf('function _msSetTab'), wd.indexOf('async function _msLoad('));
  ok('탭 전환이 입력칸을 다시 만들지 않는다(IME 보호)', !/innerHTML/.test(setTab.replace(/rs\.innerHTML=''/, '')) && /style\.display/.test(setTab));
  ok('팝오버는 body 직속 · Esc 로 닫힘 · 리스너 1회', /document\.body\.appendChild\(ov\);[\s\S]{0,700}_msLoad\(\)/.test(wd) && /window\._msKeyBound/.test(wd));
  ok('시스템 확인창(confirm)을 쓰지 않는다', !/confirm\(`\$\{n\}명에게/.test(wd));
  {
    const vm = require('vm');
    const blk = wd.slice(wd.indexOf('function _msBytes'), wd.indexOf('function openManualSend'))
      + wd.slice(wd.indexOf('function _msHasLink'), wd.indexOf('/* 리뷰 독촉 단문 문안'))
      + wd.slice(wd.indexOf('function _msPrice'), wd.indexOf('function _msConfirmBack'));
    const S = { esc: x => String(x), _MS: { footer: '', billing: { spendable: 30,
      prices: { ata: { unit: 13, vat: 14.3 }, sms: { unit: 18, vat: 19.8 }, lms: { unit: 45, vat: 49.5 } } } } };
    vm.runInNewContext(blk + '\nthis.h=_msConfirmHtml;', S);
    const ata = S.h(3, 'alimtalk', '');
    ok('확인 화면: 알림톡 1건당 부가세 포함 14.3원 · 별도 13원', /14\.3원/.test(ata) && /부가세 별도 13원/.test(ata));
    ok('확인 화면: 예상 합계 = 건당 × 인원', /42\.9원/.test(ata) && /3명/.test(ata));
    ok('확인 화면: 잔액이 모자라면 경고', /잔액이 예상 합계보다 적습니다/.test(ata));
    ok('문자는 길이로 단문/장문 단가를 고른다', /단문 문자\(SMS\)/.test(S.h(1, 'sms', '짧음')) && /19\.8원/.test(S.h(1, 'sms', '짧음'))
      && /장문 문자\(LMS\)/.test(S.h(1, 'sms', '가'.repeat(60))) && /49\.5원/.test(S.h(1, 'sms', '가'.repeat(60))));
    S._MS.billing = null;
    ok('단가를 못 받으면 금액을 지어내지 않는다', /단가를 불러오지 못했습니다/.test(S.h(1, 'alimtalk', '')) && !/\d원/.test(S.h(1, 'alimtalk', '').replace(/발송에 실패한/, '')));
  }
  {
    const blk = wd.slice(wd.indexOf('function openManualSend'), wd.indexOf('function _msSetTab'));
    ok('창 제목·탭에 이모지를 쓰지 않는다(바뀐 창 2026-10-01)', !/[\u{1F300}-\u{1FAFF}\u2709]/u.test(blk));
    ok('탭에 건당 금액 자리가 있다', /id="msPriceSms"/.test(blk) && /id="msPriceAta"/.test(blk));
    const btns = wd.slice(wd.indexOf('function _msPaintBtns'), wd.indexOf('async function _msSend()'));
    ok('확인 단계 버튼은 "N명에게 보내기"(금액은 영수증에만 · 사용자 확정)', /`\$\{n\}명에게 보내기`/.test(btns) && !/원 내고/.test(btns));
    ok('아래 줄에 합계를 처음부터 보여준다', /class="mssum"><b>\$\{_msWon\(pr\.vat\*n\)\}<\/b>/.test(btns));
    const css = wd.slice(wd.indexOf('#msOv{position:fixed'), wd.indexOf('#hbOv table.wbl-t'));
    ok('색 상자 겹침 없이 얇은 줄로 나눈다(연한 파란 상자 배경 없음)', !/#eff6ff|#bfdbfe|#f8fbff/.test(css));
  }
  ok('단가표: 종류별(알림톡·단문·장문) 부가세 포함 값을 싣는다', /prices: \['ata', 'sms', 'lms'\]/.test(read('server/src/services/solapi.service.js')));
  ok('문자 글자 수는 실제로 나갈 문장(_msFull)으로 센다 — 화면 3곳 모두', /_msBytes\(_msFull\(ta\.value\)\)/.test(wd)
    && /_msBytes\(_msFull\(txt\)\)>2000/.test(wd) && /_msBytes\(_msFull\(text\)\)>90/.test(wd) && !/\+\(_MS\.footer\|\|''\)\)/.test(wd.replace(/function _msFull[^\n]*/, '')));
  {
    const vm = require('vm');
    const blk = wd.slice(wd.indexOf('function _msHasLink'), wd.indexOf('function openManualSend'));
    const ta = { value: '', focus(){}, select(){}, setSelectionRange(a, b){ this.sel = [a, b]; } };
    const S = { _MS: { homeHost: 'review-web-system.pages.dev', homeLink: 'review-web-system.pages.dev/#cs', footer: '\n\n※ 발신 전용' },
      document: { getElementById: () => ta, execCommand: () => false }, _msPaintMeta(){} };
    vm.runInNewContext(blk + '\nthis.use=_msUseTpl;this.full=_msFull;this.T=_MS_TPL;', S);
    ok('문안 버튼은 1차·2차·최종 세 단계', S.T.length === 3 && S.T.map(t => t.label).join() === '1차,2차,최종');
    S.use(2);
    ok('문안을 넣으면 상품명 자리가 선택된다', ta.value.startsWith('[IA리뷰] ○○○○○ 오늘이') && ta.sel && ta.sel[1] - ta.sel[0] === 5);
    ok('문안에는 리뷰웹 주소가 들어가 안내 문구가 빠진다', S.full(ta.value) === ta.value && /pages\.dev\/#cs$/.test(ta.value));
    ok('화면도 호스트 경계를 본다(서버와 같은 판정)', !S.full('notreview-web-system.pages.dev').endsWith('notreview-web-system.pages.dev')
      && S.full('a\nreview-web-system.pages.dev/#cs') === 'a\nreview-web-system.pages.dev/#cs');
    ta.value = 'keep'; S._MS.homeLink = ''; S.use(0);
    ok('주소를 받기 전에는 문안을 넣지 않는다', ta.value === 'keep');
    S._MS.homeHost = '';
    ok('주소 재료를 못 받으면(구버전 서버) 안내 문구가 붙는 것으로 센다', S.full('x review-web-system.pages.dev').includes('발신 전용'));
  }
  {
    // 결정 478 — 새 서버(https 주소)에서는 화면도 서버(composeSms)와 같은 글로 센다 · 문안은 상품명 6자여도 단문
    const vm = require('vm');
    const ta = { value: '', focus(){}, select(){}, setSelectionRange(){} };
    const env = { REVIEW_WEB_HOME_URL: '' };
    const S = { _MS: { homeHost: svc.homeHost(env), homeLink: svc.homeLink(env), footer: svc.smsFooter(env), shortName: '가나다라마바' },
      document: { getElementById: () => ta, execCommand: () => false }, _msPaintMeta(){} };
    vm.runInNewContext(wd.slice(wd.indexOf('function _msBytes'), wd.indexOf('function openManualSend'))
      + '\nthis.use=_msUseTpl;this.full=_msFull;this.T=_MS_TPL;this.bytes=_msBytes;', S);
    const sizes = S.T.map((t, i) => { S.use(i); return [ta.value, S.bytes(S.full(ta.value))]; });
    ok('[478] 문안 3개 모두 https 주소로 끝나고 상품명 6자여도 90바이트 이하(줄바꿈 2바이트로 세도)',
      sizes.every(([v, n]) => /\nhttps:\/\/review-web-system\.pages\.dev\/#cs$/.test(v) && n + 1 <= 90 && solapi.smsBytes(svc.composeSms(v, env)) === n), sizes.map(x => x[1]));
    for (const txt of ['리뷰 부탁', '확인\nreview-web-system.pages.dev/#cs', 'A REVIEW-WEB-SYSTEM.PAGES.DEV b', 'notreview-web-system.pages.dev', 'https://review-web-system.pages.dev/x'])
      ok(`[478] 화면 글 = 서버가 보낼 글: ${JSON.stringify(txt).slice(0, 30)}`, S.full(txt) === svc.composeSms(txt, env));
  }
  ok('문안 버튼은 처음엔 잠겨 있고 주소와 추천(또는 5초)을 받은 뒤 연다', /data-tpl="\$\{i\}" disabled/.test(wd)
    && /const on=!!_MS\.homeLink&&!!_MS\.shortDone/.test(wd) && /setTimeout\(\(\)=>\{ if\(_MS===me\)\{ me\.shortDone=true/.test(wd));
  ok('늦게 온 추천은 다른 작업 창에 들어가지 않는다', /const me=_MS;[\s\S]{0,600}if\(_MS!==me\) return;/.test(wd));
  ok('늦게 온 추천이 빈 자리(○○○○○)를 채운다', /ta\.value\.includes\(_MS_PH\)\)\{ const at=ta\.value\.indexOf\(_MS_PH\);/.test(wd));
  ok('추천을 그대로 보낸 경우는 저장하지 않는다(고친 것만 기억)', /p!==_MS\.shortName&&_msBytes\(p\)<=12/.test(wd));
  ok('기억 실패는 조용히 버리지 않는다', /고친 상품명을 기억하지 못했습니다/.test(wd));
  ok('상품명 자리를 그대로 두면 보내기 버튼을 잠근다', /txt\.includes\(_MS_PH\)/.test(wd));

  console.log('\n▶ ⑤ 문안용 짧은 상품 이름(추천)');
  {
    let asked = 0; const ai = n => { asked++; return n.includes('유산균') ? '유산균' : '에셀라이트유산균프로'; };
    const A = { sheetId: 'S', tabName: 'T' };
    ok('이름 판정: 한글 6자(12바이트) 이내만', svc.normalizeShortName('마시는비타민') === '마시는비타민' && svc.normalizeShortName('수딩 선크림') === '수딩선크림' && svc.normalizeShortName('에셀라이트유산균') === '' && svc.normalizeShortName('○○○○○') === '');
    let r = await svc.productShortName({ ...A, productName: '[상품/옵션/금액]\n1. 에셀라이트 유산균 30포 (https://x.y/z)', suggest: ai });
    ok('처음에는 AI 가 추천한다', r.name === '유산균' && r.source === 'ai' && asked === 1);
    r = await svc.productShortName({ ...A, productName: '[상품/옵션/금액]\n1. 에셀라이트 유산균 30포 (https://x.y/z)', suggest: ai });
    ok('같은 상품명이면 저장된 추천을 다시 쓴다(AI 재호출 없음)', r.name === '유산균' && asked === 1);
    r = await svc.productShortName({ ...A, productName: '완전히 다른 긴 상품', suggest: ai });
    ok('추천이 12바이트를 넘으면 추천 없음(장문 방지)', r.name === '' && r.source === 'none' && asked === 2);
    ok('직원이 고친 이름 저장 — 긴 이름은 거부', !(await svc.saveShortName({ ...A, name: '에셀라이트유산균' })).ok);
    ok('직원이 고친 이름 저장', (await svc.saveShortName({ ...A, name: '유산균젤리', by: 'x' })).ok);
    r = await svc.productShortName({ ...A, productName: '아무거나', suggest: ai });
    ok('직원이 정한 이름이 AI 보다 우선', r.name === '유산균젤리' && r.source === 'manual' && asked === 2);
    ok('원문 조각으로 된 추천만 인정(예시를 되뇌거나 지어낸 이름은 버림)', svc.derivedFromSource('마시는비타민', '마시는 고함량 비타민')
      && svc.derivedFromSource('유아옷걸이', '아기 유아 어린이 옷걸이') && !svc.derivedFromSource('탈취제', '유산균 30포') && !svc.derivedFromSource('유산균젤리', '유산균 30포'));
    ok('작업마다 키가 따로(동시 저장이 서로를 지우지 않게)', [...SETTINGS.keys()].every(k => /^sms_short_name:S\|\|T$/.test(k)));
  }
  {
    const src = read('server/src/services/manualMessage.service.js');
    ok('AI 저장은 직원 이름(manual)을 덮지 않는다', /keepManual \? ` WHERE COALESCE\(app_settings\.value::jsonb->>'source', ''\) <> 'manual'`/.test(src) && /\{ keepManual: true \}/.test(src));
    const prevQ = pool.query; pool.query = async () => { throw new Error('db down'); };
    let asked = 0;
    const r = await svc.productShortName({ sheetId: 'S2', tabName: 'T', productName: '유산균', suggest: () => { asked++; return '유산균'; } });
    pool.query = prevQ;
    ok('저장된 이름을 못 읽으면 추천하지 않는다(fail-closed)', r.name === '' && asked === 0);
  }
  ok('라우트: 추천·저장 창구는 내부 담당자 전원', /router\.post\('\/workdesk\/sms-product-name', authMiddleware, internalMiddleware/.test(read('server/src/routes/trackB.routes.js')));
  ok('AI 프롬프트: 원문에 없는 단어를 지어내지 않는다', /에 없는 단어를 지어내지 마라/.test(read('server/src/services/gemini.service.js')));
  {
    const vm = require('vm');
    const blk = wd.slice(wd.indexOf('function _msHasLink'), wd.indexOf('function openManualSend'));
    const ta = { value: '', focus(){}, select(){}, setSelectionRange(a, b){ this.sel = [a, b]; } };
    const S = { _MS: { homeHost: 'review-web-system.pages.dev', homeLink: 'review-web-system.pages.dev/#cs', footer: '', shortName: '유산균', shortSource: 'ai' },
      document: { getElementById: () => ta, execCommand: () => false }, _msPaintMeta(){} };
    vm.runInNewContext(blk + '\nthis.use=_msUseTpl;this.prod=_msTplProduct;', S);
    S.use(1);
    ok('추천 상품명이 채워지고 그 자리가 선택된다', ta.value.startsWith('[IA리뷰] 유산균 리뷰 기한이 내일까지') && ta.sel[0] === 7 && ta.sel[1] === 10);
    ok('문안에서 고쳐 쓴 상품명을 읽어낸다', S.prod('[IA리뷰] 수딩선크림 리뷰 기한이 내일까지입니다.\nx') === '수딩선크림' && S.prod('직접 쓴 문자') === '');
  }
  ok('문안으로 보낸 상품명을 그 작업 이름으로 기억한다', /_msTplProduct\(text\)[\s\S]{0,300}save:true/.test(wd));
  console.log(`\n✅ manualMessageSend: ${passed}개 통과`);
  pool.query = origQuery; pool.connect = origConnect;
  process.exit(0);
})().catch(e => { console.error('❌', e.message); process.exit(1); });
