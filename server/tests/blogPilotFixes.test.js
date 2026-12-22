/**
 * blogPilotFixes.test.js — 블로그체험단 3단계 시범 운영에서 나온 결함 5건의 회귀가드 (결정 517 · migration 251)
 * 실행: node tests/blogPilotFixes.test.js   (PGlite 구간은 시험 실행기가 PGLITE_MODULE 을 줄 때만)
 *
 *  §1 D-1  블로그 공고는 시간 지정이 아니라 자유시간이 기본 — 오더의 구매시간이 비었거나 인트라넷 기본값(13:00 ~ 18:00)이면 「자유시간대」.
 *          직원이 오더에 일부러 적은 다른 시간은 그대로 · 리뷰/예약/영수증/Q&A 는 글자 하나 불변 · 신청 화면 문구는 블로그 흐름(승인 → 정해진 날 밤 12시)
 *  §2 H-1  입금이 끝난 블로그 건은 블로거 화면에 실제 입금 기록의 금액(추가금 포함) — 서버가 한 곳(입금 항목)에서 읽어 주고 화면은 그리기만
 *  §3 E-2  작업보드 [📎 리뷰 대신 제출] 에 포스팅 주소 칸(블로그 줄만 · 선택) — 본인 제출과 같은 검사·같은 칸 쓰기
 *  §4 X-1  migration 251 — 새 DB 에서도 제출 열 키워드 「리뷰」가 있다(있으면 아무 일 없음)
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SERVER = path.join(__dirname, '..');
const SRC = p => path.join(SERVER, 'src', p);
const FRONT = path.join(SERVER, '..', 'frontend');
const readF = p => fs.readFileSync(path.join(FRONT, p), 'utf8');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-blog-pilot-fixes-secret';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://u:***@127.0.0.1:1/none';

let pass = 0;
let softFail = 0;   // BPF_SOFT=1: 빨강 확인용 — 실패해도 멈추지 않고 전부 보여 준다(기본은 첫 실패에서 멈춤)
const t = (name, cond, extra) => {
  if (process.env.BPF_SOFT === '1' && !cond) { softFail++; console.log('  ✗ ' + name + (extra !== undefined ? ' — ' + JSON.stringify(extra).slice(0, 200) : '')); return; }
  assert(cond, name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); pass++; console.log('  ✓ ' + name);
};
const J = o => JSON.stringify(o);

const gen = require(path.join(SERVER, 'scripts/gen-wo-campaign-prefill.js'));
const generated = require(SRC('utils/woCampaignPrefill.generated.js'));
function frontPrefill() {
  const stub = new Proxy(function () {}, { get: (x, k) => (k === Symbol.toPrimitive ? () => '' : stub), apply: () => stub, construct: () => stub });
  const sandbox = { console, window: {}, document: stub, localStorage: stub, navigator: stub, URL, setTimeout, clearTimeout };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(gen.SRC, 'utf8'), sandbox);
  return sandbox.window._woCampaignPrefill;
}

(async () => {
  /* ═══ §1 D-1 ═══ */
  console.log('\n§1 D-1 블로그 공고 구매시간 기본 = 자유시간');
  {
    const front = frontPrefill();
    const run = (fn, o) => fn(JSON.parse(J(o)));
    for (const [label, fn] of [['화면 원본', front], ['서버 생성 사본', generated._woCampaignPrefill]]) {
      for (const dflt of ['13:00 ~ 18:00', '13:00~18:00', ' 13:00 ~ 18:00 ', '13:00 ~18:00']) {
        const p = run(fn, { title: 'b', work_kind: 'blog', purchase_time: dflt });
        t(`★★★ ${label}: 블로그 + 인트라넷 기본값 「${dflt}」 → 자유시간대(공고 모달 시간창이 열린다)`, p.purchase_time === '자유시간대' && p.time_range === '자유시간대', { pt: p.purchase_time, tr: p.time_range });
      }
      let p = run(fn, { title: 'b', work_kind: 'blog', purchase_time: '' });
      t(`${label}: 블로그 + 시간 비어 있음 → 자유시간대(공유 칸 비교와 모양이 같다)`, p.purchase_time === '자유시간대' && p.time_range === '자유시간대');
      p = run(fn, { title: 'b', work_kind: 'blog' });
      t(`${label}: 블로그 + 시간 칸 자체가 없음 → 자유시간대`, p.purchase_time === '자유시간대');
      for (const keep of ['자유시간대', '자율주문', '10:00 ~ 12:00', '14:00 ~ 18:00', '13:00 ~ 19:00']) {
        p = run(fn, { title: 'b', work_kind: 'blog', purchase_time: keep });
        t(`★★ ${label}: 블로그라도 직원이 일부러 적은 「${keep}」는 그대로(존중)`, p.purchase_time === keep && p.time_range === keep, { pt: p.purchase_time });
      }
      for (const kind of ['', 'review', 'qna', 'booking', 'receipt', '리뷰체험단', '네이버예약리뷰', '영수증리뷰']) {
        const o = { title: 'x', work_kind: kind, purchase_time: '13:00 ~ 18:00' };
        p = run(fn, o);
        t(`★★★ ${label}: 블로그가 아닌 종류(「${kind || '빈 값'}」)는 13:00 ~ 18:00 그대로 — 일반 공고 기본값 불변`, p.purchase_time === '13:00 ~ 18:00' && p.time_range === '13:00 ~ 18:00', { pt: p.purchase_time });
      }
      p = run(fn, { title: 'x', work_kind: 'review' });
      t(`${label}: 블로그가 아니고 시간이 없으면 종전대로 빈 글자`, p.purchase_time === '' && p.time_range === '');
      p = run(fn, { title: 'b', work_kind: '블로그체험단', purchase_time: '13:00 ~ 18:00' });
      t(`${label}: 한글 종류 표기(블로그체험단)도 블로그로 읽는다(서버 판정과 같은 규칙)`, p.purchase_time === '자유시간대');
    }
    // 공유 칸 비교(오더 → 공고)도 같은 값을 기대한다 — 기본(자유시간) 공고가 오더와 어긋남으로 뜨지 않는다
    const { projectOrderToCampaign } = require(SRC('utils/orderToCampaignProjection.js'));
    t('★ 연결 비교(projectOrderToCampaign): 블로그 오더의 구매시간 기대값 = 자유시간대 · 리뷰 오더는 13:00~18:00 그대로(비교용 표기: 공백 없음)',
      projectOrderToCampaign({ work_kind: 'blog', purchase_time: '13:00 ~ 18:00' }).time_range === '자유시간대'
      && projectOrderToCampaign({ work_kind: 'review', purchase_time: '13:00 ~ 18:00' }).time_range === '13:00~18:00');
    t('★ 생성 사본이 화면 원본과 같다(woCampaignPrefillGenerated 가드와 같은 검사)', fs.readFileSync(gen.OUT, 'utf8') === gen.generate());

    const WOD = readF('js/work-order-detail.js');
    t('프리필 한 곳에서만 분기 — 블로그 판정은 기존 _woIsBlogKind 를 쓴다(사본 판정 0)', /function _woPrefillPurchaseTime\(o\)[\s\S]{0,700}_woIsBlogKind\(o\.work_kind\)/.test(WOD));

    // 신청 화면 문구 — 블로그만 다르다
    const CAMP = readF('campaign.html'), CARDS = readF('js/campaign-cards.js');
    const BLOG_TXT = '신청하면 직원이 확인한 뒤 승인해 드려요. 승인되면 정해진 구매 날짜의 밤 12시까지 구매하고 구매양식을 제출해 주세요.';
    t('★★★ 블로그 신청 화면 문구: 「늦어도 18:00까지」 대신 승인 → 정해진 날 밤 12시까지', CAMP.includes(BLOG_TXT) && /isBlogCampaign\(\)[\s\S]{0,400}\?\s*'신청하면 직원이 확인한 뒤/.test(CAMP));
    t('★ 블로그 문구는 시간창 글자(closesAt · holdTtlText)를 쓰지 않는다', (() => { const a = CAMP.indexOf("신청하면 직원이 확인한 뒤"), b = CAMP.indexOf(": '지금 참여하면 '", a); return a > 0 && b > a && !/closesAt|ttl|cutoffAt/.test(CAMP.slice(a, b)); })());
    const OLD_TXT = "'지금 참여하면 ' + (c.cutoffAt ? '늦어도 ' + CampCards._fmtHM(c.closesAt) + '까지' : ttl + ' 안에') +\n    ' 구매와 구매양식 제출까지 완료해야 해요. 시간이 지나 자동 취소돼도 구매양식을 제출하지 않았다면 다시 참여할 수 있어요.\\n' +\n    '이 공고는 상품을 직접 구매(선결제)한 뒤 리뷰비와 함께 환급받는 방식이에요.'";
    t('★★★ 일반 리뷰 공고의 신청 문구는 한 글자도 안 바뀌었다(늦어도 hh:mm 까지 · 20분 안에 …)', CAMP.includes(OLD_TXT));
    t('★ 예약·영수증·Q&A 분기는 블로그 분기보다 앞(블로그가 이들 문구를 가로채지 않는다)', (() => { const r = CAMP.slice(CAMP.indexOf("$('preNotice').textContent")); const ix = n => r.indexOf(n); return ix('isReceiptCampaign()') >= 0 && ix('isReceiptCampaign()') < ix('isBookingCampaign()') && ix('isBookingCampaign()') < ix('isQnaCampaign()') && ix('isQnaCampaign()') < ix('isBlogCampaign()'); })());
    t('★★★ 카드 오버레이: 블로그는 「지금 신청 가능 / 오늘 신청마감까지」 · 그 밖 종류 글자 불변(구매/참여)',
      /c\.work_kind === 'blog' \? '지금 신청 가능'/.test(CARDS) && /'지금 구매 가능'/.test(CARDS) && /'지금 참여 가능'/.test(CARDS) && /'오늘 구매마감까지'/.test(CARDS) && /'오늘 신청마감까지'/.test(CARDS));
  }

  /* ═══ §2 H-1 ═══ */
  console.log('\n§2 H-1 입금 뒤 블로거 화면 = 실제 입금 기록 금액');
  {
    const bd = require(SRC('services/blogDelivery.service.js'));
    t('서비스가 paidAmountsForRows · paidView 를 내보낸다', typeof bd.paidAmountsForRows === 'function' && typeof bd.paidView === 'function');
    // 순수 계산 — 입금 기록 값 그대로, 추가금 = 기록 리뷰비 − 화면의 기본 리뷰비(양수일 때만 키)
    let v = bd.paidView({ productPrice: 12000, reviewFee: 50000, amount: 62000 }, 30000);
    t('★★★ B1: 입금 기록 12,000 + 50,000 = 62,000 · 추가금 20,000(기록 − 기본 원고료)', J(v) === J({ productPrice: 12000, reviewFee: 50000, amount: 62000, bonus: 20000 }), v);
    v = bd.paidView({ productPrice: 12000, reviewFee: 30000, amount: 42000 }, 30000);
    t('★ 추가금 없는 건(B3·B6): bonus 키가 없다 · 숫자는 기록 그대로 42,000', J(v) === J({ productPrice: 12000, reviewFee: 30000, amount: 42000 }), v);
    v = bd.paidView({ productPrice: 12000, reviewFee: 20000, amount: 32000 }, 30000);
    t('★ 기록이 기본보다 작아도 음수 추가금을 만들지 않는다(키 없음 · 기록 숫자 그대로)', !('bonus' in v) && v.reviewFee === 20000);
    t('기록이 없거나 숫자가 아니면 null(= 옛 숫자 그대로)', bd.paidView(null, 1) === null && bd.paidView({ productPrice: 'x', reviewFee: 1, amount: 1 }, 1) === null);

    // 조회 실패는 빈 맵(= 옛 숫자) · 입력 없으면 조회 0
    const failing = { query: async () => { throw new Error('db down'); } };
    const empty = await bd.paidAmountsForRows(failing, [{ sheetId: 'S', tabName: 'T', rowIndex: 1 }]);
    t('★ 조회 실패 = 빈 맵(화면은 옛 숫자 · 던지지 않는다)', empty instanceof Map && empty.size === 0);
    let calls = 0;
    const counting = { query: async () => { calls++; return { rows: [] }; } };
    await bd.paidAmountsForRows(counting, []);
    t('입력이 비면 조회 0', calls === 0);

    // 실제 SQL (PGlite)
    if (!process.env.PGLITE_MODULE) console.log('  SKIP PGlite 구간(PGLITE_MODULE 없음)');
    else {
      const { PGlite } = require(process.env.PGLITE_MODULE);
      const extensions = {};
      const base = path.dirname(require.resolve(process.env.PGLITE_MODULE));
      const ext = n => require(require.resolve('@electric-sql/pglite/contrib/' + n, { paths: [base] }))[n];
      try { extensions.pgcrypto = ext('pgcrypto'); extensions.pg_trgm = ext('pg_trgm'); } catch (_) {}
      const db = new PGlite({ extensions });
      const dir = path.join(SERVER, 'migrations');
      for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) { try { await db.exec(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) {} }
      const pool = { query: (s, p) => db.query(s, p || []).then(r => ({ rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length })) };
      const { rows: [b] } = await db.query(`INSERT INTO payment_batches (bank, status, item_count, total_amount) VALUES ('hana','applied',4,0) RETURNING id`);
      const item = async (row, pp, rf, amt, status) => db.query(
        `INSERT INTO payment_batch_items (batch_id, sheet_id, tab_name, row_index, product_price, review_fee, amount, status) VALUES ($1,'SHEET_P','블로그탭',$2,$3,$4,$5,$6)`, [b.id, row, pp, rf, amt, status]);
      await item(2, 12000, 50000, 62000, 'paid');
      await item(3, 12000, 40000, 52000, 'paid');
      await item(4, 12000, 30000, 42000, 'pending');
      await item(5, 12000, 30000, 42000, 'cancelled');
      const m = await bd.paidAmountsForRows(pool, [2, 3, 4, 5, 6].map(i => ({ sheetId: 'SHEET_P', tabName: '블로그탭', rowIndex: i })));
      const K = i => ['SHEET_P', '블로그탭', i].join('||');
      t('★★★ 실제 SQL: 입금 완료(paid) 줄만 기록 금액을 돌려준다 — B1 62,000 · B2 52,000', J(m.get(K(2))) === J({ productPrice: 12000, reviewFee: 50000, amount: 62000 }) && m.get(K(3)).amount === 52000, [...m.entries()]);
      t('★★★ 이체 대기(pending)·취소(cancelled)·기록 없음 줄은 안 돌려준다(입금 전 숫자 불변)', !m.has(K(4)) && !m.has(K(5)) && !m.has(K(6)) && m.size === 2);
    }

    // 배선(소스 고정) — 한 곳에서 읽고, 입금 완료 + 구간표 있는 블로그 줄에만
    const RR = fs.readFileSync(SRC('routes/reviewer.routes.js'), 'utf8');
    const body = RR.slice(RR.indexOf("router.get('/review-earnings'"), RR.indexOf("router.post('/cs/upload'"));
    t('★ review-earnings: 입금 기록 조회는 blogDelivery.paidAmountsForRows 한 곳 · 구간표 있는 줄의 입금 완료 건만 넘긴다',
      /paidAmountsForRows\(pool, riRows\.filter\(r => r\.isPaid && r\.isSubmitted && _bfbKeys\.has\(/.test(body));
    t('★ 줄 항목에 paid 가 실린다(입금 완료 건에만 · 키가 없으면 옛 모양)', /\.\.\.\(paidRec \? \{ paid: paidRec \} : \{\}\)/.test(body));
    t('★★★ 누적 합계(doneTotals)는 입금 기록 값으로 — 기록이 있으면 기록의 상품비·리뷰비, 없으면 종전 계산', /dReviewTotal \+= paidRec \? paidRec\.reviewFee : reviewFee;/.test(body) && /if \(paidRec\) dProductTotal \+= paidRec\.productPrice;/.test(body));
    t('★ 추가금 합계(blogBonusTotal)는 있을 때만 응답에 싣는다(없으면 doneTotals 모양 불변)', /\.\.\.\(dBonusTotal > 0 \? \{ blogBonusTotal: dBonusTotal \} : \{\}\)/.test(body));
    t('★★ 받을 예정(참여중) 합계 · 일반 리뷰 줄 계산은 그대로(totals 줄 · 합산 문장 불변)', /reviewTotal \+= reviewFee;\s*if \(price != null\) productTotal \+= price; else productUnknown\+\+;/.test(body));

    // 화면(vm) — 카드 줄 · 요약 노트
    const IDX = readF('index.html');
    const fnShown = IDX.match(/function _feeShown\(fee, isDone\)\s*\{[\s\S]*?\n\}/);
    t('화면 도우미 _feeShown 이 있다', !!fnShown);
    const sb = { _fnum: n => (Math.round(Number(n) || 0)).toLocaleString('ko-KR') };
    vm.createContext(sb); vm.runInContext(fnShown[0], sb);
    const shown = (fee, done) => JSON.parse(J(sb._feeShown(fee, done)));
    const paid = { productPrice: 12000, reviewFee: 50000, amount: 62000, bonus: 20000 };
    t('★★★ 제출완료 카드 + 입금 기록 = 상품비 12,000 · 리뷰비 50,000 · 추가금 20,000(서버가 준 값 그대로 · 화면 계산 0)', J(shown({ productPrice: 12000, reviewFee: 30000, paid }, true)) === J({ productPrice: 12000, reviewFee: 50000, bonus: 20000, paid: true }));
    t('★★ 참여중(받을 예정) 카드는 paid 가 있어도 기록을 쓰지 않는다(종전 숫자 + +α)', J(shown({ productPrice: 12000, reviewFee: 30000, paid }, false)) === J({ productPrice: 12000, reviewFee: 30000, bonus: 0, paid: false }));
    t('★ 입금 기록 없는 제출완료 카드(일반 리뷰·입금 전)는 종전 숫자 그대로', J(shown({ productPrice: 5000, reviewFee: 1000 }, true)) === J({ productPrice: 5000, reviewFee: 1000, bonus: 0, paid: false }));
    t('★★ 옛 서버(paid 키 없음) · 깨진 paid(객체 아님)도 종전 숫자', J(shown({ productPrice: 5000, reviewFee: 1000, paid: 'x' }, true)) === J({ productPrice: 5000, reviewFee: 1000, bonus: 0, paid: false }));
    t('카드 줄은 _feeShown 값으로 그린다(상품비·리뷰비) · 받을 예정 탭 +α 조건은 그대로', /const shown = _feeShown\(fee, isDone\);/.test(IDX) && /!isDone && fee\.blogFastBonus === true \? _bfbAlpha\(\)/.test(IDX) && /추가금 \$\{_fnum\(shown\.bonus\)\} 포함/.test(IDX));
    t('누적 요약 노트: 추가금이 포함돼 있으면 한 줄로 알려 준다(blogBonusTotal 있을 때만)', /t\.blogBonusTotal/.test(IDX.slice(IDX.indexOf('function renderReviewSummary'), IDX.indexOf('// ── ⑤ 구매 캡처 보완'))));
  }

  /* ═══ §3 E-2 ═══ */
  console.log('\n§3 E-2 직원 대행 제출 포스팅 주소 칸');
  {
    const { isPostUrl, POST_URL_HINT } = require(SRC('utils/blogPostUrl.js'));
    const svc = require(SRC('services/trackB.service.js'));
    const wkc = require(SRC('services/workKindContext.service.js'));
    const FID = 'FILE1234567890';
    const URL_OK = 'https://blog.naver.com/fakeblog1/2261224001';
    const mk = ({ sheetlessTab = true, memoOk = true, noColumn = false } = {}) => {
      const calls = [];
      const client = {
        async query(sql, params) {
          const q = String(sql).replace(/\s+/g, ' ');
          calls.push({ q, params });
          if (/^BEGIN|^ROLLBACK|^COMMIT/.test(q)) return { rows: [] };
          if (/SELECT order_submission_id, tab_gid FROM campaign_participants/.test(q)) return { rows: [{ order_submission_id: null, tab_gid: '' }] };
          if (/FROM campaign_participants WHERE id=\$1/.test(q)) return { rows: [{ id: 'p1', seq: 444, reviewer_name: '최은지', submit_col: '리뷰제출', is_submitted: false, source: 'manual', order_submission_id: null, identity_key: null, phone8: '0402', recipient_name: '최은지', option_text: null, row_json: {} }] };
          if (/SELECT is_submitted FROM review_index/.test(q)) return { rows: [{ is_submitted: false }] };
          if (/FROM review_submissions/.test(q)) return { rows: [{ file_id: FID }] };
          if (/FROM tab_configs\s+WHERE sheet_id/.test(q) || /SELECT COALESCE\(sheetless, FALSE\) AS s FROM tab_configs/.test(q)) return { rows: [{ s: sheetlessTab }] };
          if (/FROM raw_sheet_tabs/.test(q)) return { rows: [{ h: noColumn ? ['번호', '리뷰제출'] : ['번호', '블로그URL', '포스팅결과URL', '포스팅제출일', '리뷰제출'] }] };
          if (/jsonb_build_object\(\$4::text, \$5::text\)/.test(q)) return { rows: [], rowCount: memoOk ? 1 : 0 };   // 포스팅 주소 칸 기록
          if (/UPDATE campaign_participants/.test(q)) return { rows: [{ submit_value: '12/26 14:03' }], rowCount: 1 };
          return { rows: [], rowCount: 0 };
        },
        release() {},
      };
      return { calls, query: (...a) => client.query(...a), async connect() { return client; } };
    };
    const setKind = (blog, calls) => wkc.__setPoolForTest({ query: async () => { calls.push({ q: 'WORKKIND', params: [] }); return { rows: [{ tab_work_kind: blog ? 'blog' : 'review', camp_work_kind: null }] }; } });
    const submit = async (o, extra) => { const p = mk(o); svc.__setPoolForTest(p); setKind(o.blog !== false, p.calls); const out = await svc.manualWorkdeskReviewSubmit({ sheetId: 'sP' + Math.random(), tabName: 'T' + Math.random(), rowId: 'p1', fileIds: [FID], ...extra }); return { out, p }; };
    const memoWrite = p => p.calls.find(c => /jsonb_build_object\(\$4::text, \$5::text\)/.test(c.q));

    let r = await submit({}, { postUrl: URL_OK });
    t('★★★ 블로그 줄 + 주소 넣음: 같은 트랜잭션에서 포스팅결과URL 칸(본인 제출과 같은 markSheetlessMemo · 열은 memoColumn 이 고른다)에 쓴다',
      r.out.ok === true && !!memoWrite(r.p) && memoWrite(r.p).params[3] === '포스팅결과URL' && memoWrite(r.p).params[4] === URL_OK, memoWrite(r.p));
    const iBegin = r.p.calls.findIndex(c => /^BEGIN/.test(c.q)), iMemo = r.p.calls.findIndex(c => /jsonb_build_object\(\$4::text, \$5::text\)/.test(c.q)), iStamp = r.p.calls.findIndex(c => /blog_stamp_posted/.test(c.q)), iCommit = r.p.calls.findIndex(c => /^COMMIT/.test(c.q));
    t('  └ BEGIN < 포스팅 시각(stamp) < 주소 칸 쓰기 < COMMIT(완료와 같이 커밋/롤백)', iBegin >= 0 && iStamp > iBegin && iMemo > iStamp && iCommit > iMemo, { iBegin, iStamp, iMemo, iCommit });
    t('  └ 주소 앞뒤 공백은 털어서 쓴다', (await submit({}, { postUrl: '  ' + URL_OK + '  ' })).p.calls.find(c => /jsonb_build_object\(\$4::text, \$5::text\)/.test(c.q)).params[4] === URL_OK);
    r = await submit({}, {});
    t('★★★ 주소를 비워도 종전처럼 제출된다(주소 칸 쓰기 0 · 응답 ok)', r.out.ok === true && !memoWrite(r.p));
    r = await submit({}, { postUrl: '   ' });
    t('공백만 넣어도 비운 것으로 본다', r.out.ok === true && !memoWrite(r.p));
    for (const bad of ['그냥 글자', 'ftp://x.com/a', 'https://a', 'https://blog.naver.com/a b']) {
      r = await submit({}, { postUrl: bad });
      t(`★★ 틀린 주소 「${bad}」: 본인 제출과 같은 검사(isPostUrl)로 쓰기 전에 거절 — post_url_invalid · 제출·쓰기 0`, isPostUrl(bad) === false && r.out.ok === false && r.out.error === 'post_url_invalid' && r.out.message === POST_URL_HINT && !r.p.calls.some(c => /^(UPDATE|INSERT)/.test(c.q.trim()) || /^BEGIN/.test(c.q)), r.out);
    }
    r = await submit({ blog: false }, { postUrl: URL_OK });
    t('★★ 블로그가 아닌 줄: 주소를 보내도 읽지도 않는다(종전 제출 · 주소 칸 쓰기 0 · 거절 없음)', r.out.ok === true && !memoWrite(r.p));
    r = await submit({ blog: false }, { postUrl: '그냥 글자' });
    t('★ 블로그가 아닌 줄은 틀린 주소여도 거절하지 않는다(종전 모양)', r.out.ok === true);
    r = await submit({ noColumn: true }, { postUrl: URL_OK });
    t('★★★ 작업표에 주소 칸이 없으면 조용히 버리지 않는다 — post_url_write_failed 로 통째 취소(ROLLBACK)', r.out.ok === false && r.out.error === 'post_url_write_failed' && r.p.calls.some(c => /^ROLLBACK/.test(c.q)) && !r.p.calls.some(c => /^COMMIT/.test(c.q)), r.out);
    r = await submit({ memoOk: false }, { postUrl: URL_OK });
    t('★ 칸 쓰기가 0줄이면 통째 취소(제출만 되고 주소가 빠지는 상태 금지)', r.out.ok === false && r.out.error === 'post_url_write_failed');
    r = await submit({ sheetlessTab: false }, { postUrl: URL_OK });
    t('★ 무시트 탭이 아니면 같은 이유로 통째 취소(없는 칸에 쓴 척하지 않는다)', r.out.ok === false && r.out.error === 'post_url_write_failed');

    // 사전 확인 — 블로그 줄에만 blog:true
    const pre = async blog => { const p = mk({ blog }); svc.__setPoolForTest(p); setKind(blog, p.calls); return svc.manualWorkdeskReviewSubmit({ sheetId: 'sQ' + Math.random(), tabName: 'T' + Math.random(), rowId: 'p1', preflight: true }); };
    let out = await pre(true);
    t('★★★ 사전 확인: 블로그 줄이면 blog:true(직원 화면이 주소 칸을 그린다)', out.ok === true && out.blog === true, out);
    out = await pre(false);
    t('★★★ 블로그가 아닌 줄의 사전 확인에는 blog 키가 없다(응답 모양 불변 · 칸이 안 보인다)', out.ok === true && !('blog' in out), out);
    wkc.__setPoolForTest(null);

    // 포스팅제출일 — 커밋 뒤 본인 제출과 같은 함수로
    const SVC = fs.readFileSync(SRC('services/trackB.service.js'), 'utf8');
    const msFn = SVC.slice(SVC.indexOf('async function manualWorkdeskReviewSubmit(input'), SVC.indexOf('async function _isBlogTab'));
    /* ★★ 사용자 확정 2026-12-22 「포스팅제출일도 등록일로 맞춰줘」 — 대행 제출의 포스팅제출일 칸 = 블로그 게시물의 실제 등록일(직원이 읽기/입력한 일시의 KST 날짜).
       일시가 없을 때만(구간표 없는 줄에서 비운 경우) 종전처럼 KST 오늘. 추가금 판정(order_submissions.blog_posted_at)과 같은 값을 쓴다. */
    t('★ 커밋 뒤 포스팅제출일 칸: markSheetlessPostDate(본인 제출과 같은 실행부) · 날짜 = _manualPostDateText(등록 일시 → KST 날짜) · 실패는 경고만', /markSheetlessPostDate\(\{[^}]*date: _manualPostDateText\(postedAtForColumn\)/.test(msFn) && /catch/.test(msFn));
    t('★ 주소도 등록 일시도 없으면 포스팅제출일을 쓰지 않는다(둘 중 하나가 있을 때만)', /if \(out\.ok && !preflight && \(postUrl \|\| postedAtForColumn\)\)/.test(msFn));
    t('★ 트랜잭션이 고른 등록 일시(_postedAt)는 응답에서 떼어 낸다(응답 모양 불변)', /delete out\._postedAt/.test(msFn));
    {
      const f = svc.__manualPostDateText;
      const NOW = new Date('2026-12-27T05:00:00Z');   // KST 12/27 14:00
      t('★★ 등록 일시가 있으면 그 날(KST) — 12/26 22:10 KST 글을 12/27 에 대행 제출 → 2026-12-26', typeof f === 'function' && f(new Date('2026-12-26T13:10:00Z'), NOW) === '2026-12-26');
      t('  └ KST 자정 경계: 12/26 23:59:59 KST = UTC 14:59:59 → 2026-12-26 · 12/27 00:00 KST → 2026-12-27', f(new Date('2026-12-26T14:59:59Z'), NOW) === '2026-12-26' && f(new Date('2026-12-26T15:00:00Z'), NOW) === '2026-12-27');
      t('★ 등록 일시가 없거나 깨졌으면 종전처럼 KST 오늘', f(null, NOW) === '2026-12-27' && f(undefined, NOW) === '2026-12-27' && f(new Date('x'), NOW) === '2026-12-27');
    }

    // 라우트 · 화면
    const TR = fs.readFileSync(SRC('routes/trackB.routes.js'), 'utf8');
    const route = TR.slice(TR.indexOf("router.post('/workdesk/manual-review-submit'"), TR.indexOf('/* 작업보드 [🛒 구매캡처 교체]'));
    t('★ 라우트: postUrl 은 문자열일 때만 넘긴다(옛 화면은 안 보냄 = 종전)', /typeof postUrl === 'string'/.test(route) && /postUrl/.test(route));
    const WD = readF('workdesk.html');
    t('★ 팝오버 칸은 사전 확인이 blog:true 라고 한 줄에서만 그린다', /pre\.ok&&pre\.blog/.test(WD) && /id="wrpUrl"/.test(WD));
    t('★★★ 붙여넣기 가로채기가 주소 칸의 글자 붙여넣기를 막지 않는다(wrpUrl 이면 통과)', /e\.target&&e\.target\.id==='wrpUrl'/.test(WD));
    t('★ 주소는 업로드 전에 화면에서도 같은 규칙으로 검사한다(틀리면 파일을 올리지 않는다)', /_manualReviewPostUrlOk\(\)/.test(WD.slice(WD.indexOf('async function _manualReviewSubmit()'), WD.indexOf('async function _manualReviewDateOnly')))
      && WD.slice(WD.indexOf('async function _manualReviewSubmit()'), WD.indexOf('async function _manualReviewDateOnly')).indexOf('_manualReviewPostUrlOk()') < WD.slice(WD.indexOf('async function _manualReviewSubmit()'), WD.indexOf('async function _manualReviewDateOnly')).indexOf('review-upload'));
    t('★ 기존 캡처로 제출하는 길도 같은 검사를 지난다', /_manualReviewPostUrlOk\(\)/.test(WD.slice(WD.indexOf('async function _manualReviewSubmitExisting'), WD.indexOf('async function _manualReviewFinish'))));
    t('★ 제출 본문에는 블로그 줄 + 값 있을 때만 postUrl 을 싣는다', /\.\.\.\(_mrUrl\?\{postUrl:_mrUrl\}:\{\}\)/.test(WD));
    t('서버 거절 문구 2종이 화면 사전에 있다(코드 그대로 노출 금지)', /post_url_invalid:'/.test(WD) && /post_url_write_failed:'/.test(WD));
    // 화면 사본 = 서버 규칙(전 조합)
    const fnUrl = WD.match(/function _mrIsPostUrl\(v\)\{[\s\S]*?\n\}/);
    t('화면 검사 함수를 찾았다', !!fnUrl);
    const sb = {}; vm.createContext(sb); vm.runInContext(fnUrl[0], sb);
    const samples = ['', ' ', 'https://blog.naver.com/a/1', 'http://a.bc/x?y#z', 'https://naver.me/abcd', 'https://a', 'ftp://a.bc', 'https://a b.com', 'https://a.com/"x', 'https://a.com/<x>', '그냥', 'blog.naver.com/a', 'https://localhost/x', 'HTTPS://BLOG.NAVER.COM/a', 'https://.com', 'https://a.b'];
    t('★★ 화면 검사 = 서버 isPostUrl (전 ' + samples.length + '조합 같은 답)', samples.every(s => sb._mrIsPostUrl(s) === isPostUrl(s)), samples.filter(s => sb._mrIsPostUrl(s) !== isPostUrl(s)));
  }

  /* ═══ §4 X-1 ═══ */
  console.log('\n§4 X-1 리뷰 키워드 시드 (migration 251)');
  {
    const files = fs.readdirSync(path.join(SERVER, 'migrations')).filter(f => /^251_/.test(f));
    t('★ 251 번 파일은 하나뿐이다', files.length === 1, files);
    const mig = fs.readFileSync(path.join(SERVER, 'migrations', files[0]), 'utf8');
    t('★ 제출 키워드 「리뷰」를 넣는다 · 이미 있으면 아무 일 없음(ON CONFLICT (category, keyword) DO NOTHING)', /INSERT INTO index_keywords \(category, keyword\) VALUES\s*\('submit', '리뷰'\)\s*ON CONFLICT \(category, keyword\) DO NOTHING/.test(mig));
    t('★ 그 밖 행·칸을 건드리지 않는다(UPDATE/DELETE/ALTER/DROP 0)', !/\b(UPDATE|DELETE|ALTER|DROP|TRUNCATE)\b/i.test(mig.replace(/--.*$/gm, '')));
    const m006 = fs.readFileSync(path.join(SERVER, 'migrations', '006_index_keywords_and_unrecognized.sql'), 'utf8');
    t('유일키(category, keyword)가 실제로 있다(ON CONFLICT 대상)', /UNIQUE\(category, keyword\)/.test(m006));
    t('(근거) 006 은 제출 키워드 6개만 시드했고 「리뷰」는 없었다', !/\('submit', '리뷰'\)/.test(m006));
    if (process.env.PGLITE_MODULE) {
      const { PGlite } = require(process.env.PGLITE_MODULE);
      const db = new PGlite();
      await db.exec(m006);
      const n0 = (await db.query(`SELECT COUNT(*)::int AS n FROM index_keywords WHERE category='submit'`)).rows[0].n;
      t('새 DB(006 만): 제출 키워드 6개 · 「리뷰」 없음', n0 === 6 && (await db.query(`SELECT 1 FROM index_keywords WHERE category='submit' AND keyword='리뷰'`)).rows.length === 0);
      await db.exec(mig);
      const r1 = (await db.query(`SELECT keyword, active FROM index_keywords WHERE category='submit' AND keyword='리뷰'`)).rows;
      t('★★★ 251 적용 뒤: 「리뷰」 1행 · active', r1.length === 1 && r1[0].active === true && (await db.query(`SELECT COUNT(*)::int AS n FROM index_keywords WHERE category='submit'`)).rows[0].n === 7);
      await db.exec(mig);
      t('★ 두 번 돌려도 중복 0(7개 그대로)', (await db.query(`SELECT COUNT(*)::int AS n FROM index_keywords WHERE category='submit'`)).rows[0].n === 7);
      await db.exec(`UPDATE index_keywords SET active=FALSE WHERE category='submit' AND keyword='리뷰'`);
      await db.exec(mig);
      t('★ 운영자가 일부러 꺼 둔 「리뷰」는 켜지 않는다(이미 있으면 아무 일 없음)', (await db.query(`SELECT active FROM index_keywords WHERE category='submit' AND keyword='리뷰'`)).rows[0].active === false);
    } else console.log('  SKIP PGlite 구간(PGLITE_MODULE 없음)');
    const idx = fs.readFileSync(path.join(SERVER, '..', 'docs/decisions/INDEX.md'), 'utf8');
    t('INDEX 의 migration 색인 표에 251 줄이 있다(결정 표의 251번 항목과 구분)', /## migration 번호 색인[\s\S]*\n\| 251 \| \[제출 열 키워드/.test(idx));
  }

  console.log(`\n✅ blogPilotFixes — 통과 ${pass}`);
})().catch(e => { console.error('\n❌', e && e.stack || e); process.exit(1); });
