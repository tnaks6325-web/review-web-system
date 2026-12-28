/**
 * blogAlphaMark.test.js — 블로그체험단 2단계 정책 답(사용자 2026-12-21 ④): 블로거에게 원고료(리뷰비) 금액이 보이는 곳에서
 * **추가금 조건(구간표)이 있는 공고에만** 금액 옆에 강조색 「+α」. 합계 숫자는 바꾸지 않는다(표시만). (결정 512)
 * 실행: node tests/blogAlphaMark.test.js   (PGlite 구간은 시험 실행기가 PGLITE_MODULE 을 줄 때만)
 *
 *  A 공용 조각(js/blog-fast-bonus.js): hasTiers(구간표 판정) · alphaHtml(「+α」) · 강조색 대비(글자 ↔ 쓰이는 배경 4.5:1 이상) · 디자인 금지(↗·아바타·알약 나열)
 *  B 공고 카드(campaign-cards.js · vm 실행): 구간표 있는 공고만 · 직원(admin) 카드는 불변 · 옛 캐시(조각 없음)면 안 그림 · 금액이 없으면 안 그림
 *  C 서버: 「받을 예정 금액」 재료 — 구간표 유무 불리언(blogFastBonus)만 싣는다(구간표·금액·개인정보 없음) · 조회 실패 = 키 없음(옛 서버와 같은 모양)
 *  D 화면 전수(소스 고정): 리뷰어 홈 받을 예정 금액 줄 · 참여중 카드 리뷰비 배지 · 옛 방식 공고 카드 · 공고 목록(recruit) · 신청 화면 인기상품 표 · 스크립트 로드
 *  E 합계 불변: 요약 합계 숫자는 +α 때문에 바뀌지 않는다(textContent 숫자 그대로)
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SERVER = path.join(__dirname, '..');
const FRONT = path.join(SERVER, '..', 'frontend');
const readF = p => fs.readFileSync(path.join(FRONT, p), 'utf8');
const readS = p => fs.readFileSync(path.join(SERVER, 'src', p), 'utf8');
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://u:p@127.0.0.1:1/none';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-blog-alpha-secret';

let pass = 0;
const t = (name, cond, extra) => { assert(cond, name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); pass++; console.log('  ✓ ' + name); };
const TIERS = [{ withinDays: 3, amount: 20000 }, { withinDays: 5, amount: 10000 }];

function el() {
  return { style: {}, classList: { add() {}, remove() {}, contains: () => false, toggle() {} }, appendChild() {}, setAttribute() {}, removeAttribute() {}, addEventListener() {},
    getBoundingClientRect: () => ({}), querySelector: () => null, querySelectorAll: () => [], insertAdjacentHTML() {}, remove() {}, contains: () => true, innerHTML: '', textContent: '' };
}
function sandbox(withBfb) {
  const win = { location: { hostname: 'x' }, addEventListener() {}, sessionStorage: { getItem: () => null }, localStorage: { getItem: () => null }, confirm: () => true };
  const doc = { head: el(), body: el(), createElement: () => el(), getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
  const sb = { window: win, document: doc, console: { log() {}, warn() {}, error() {} }, setTimeout, fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }), API_BASE_URL: '' };
  sb.globalThis = sb; win.document = doc;
  vm.createContext(sb);
  if (withBfb) vm.runInContext(readF('js/blog-fast-bonus.js'), sb, { filename: 'blog-fast-bonus.js' });
  return sb;
}
const lum = hex => { const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4))); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

(async () => {
  console.log('\nA 공용 조각 blog-fast-bonus.js');
  const sbA = sandbox(true);
  const BFB = sbA.window.BlogFastBonus;
  t('BlogFastBonus 가 hasTiers · alphaHtml 을 내보낸다', BFB && typeof BFB.hasTiers === 'function' && typeof BFB.alphaHtml === 'function');
  t('★ hasTiers: 읽을 수 있는 구간표(배열 · JSON 글자)만 true', BFB.hasTiers(TIERS) === true && BFB.hasTiers(JSON.stringify(TIERS)) === true);
  for (const bad of [null, undefined, [], '[]', '', '{깨짐', {}, 123, [{ withinDays: 0, amount: 1 }], [{ withinDays: 3 }], [{ withinDays: 3, amount: -1 }]]) {
    t(`★ hasTiers(${JSON.stringify(bad)}) = false(구간표 없음·못 읽음은 +α 를 안 그린다)`, BFB.hasTiers(bad) === false);
  }
  const alpha = BFB.alphaHtml();
  t('★ alphaHtml: 「+α」 글자를 가진 span 하나(class bfb-alpha) · 설명(title)이 있다', /^<span class="bfb-alpha" title="[^"]+">\+α<\/span>$/.test(alpha), alpha);
  t('★ 금액(숫자)·구간표를 싣지 않는다(+α 는 표시일 뿐 — 약속 금액을 적지 않는다)', !/\d/.test(alpha.replace(/class="bfb-alpha"/, '')));
  t('★★ 디자인 금지: 대각선 화살표(↗ ↖ ↘ ↙ ➚)·이니셜 아바타·키워드 알약 나열이 없다', !/[↗↖↘↙➚➘]/.test(alpha + readF('js/blog-fast-bonus.js')) && !/avatar|아바타/i.test(readF('js/blog-fast-bonus.js')));
  const FG = BFB.ALPHA_COLOR;
  t('★ 강조색은 리뷰어 화면에 이미 있는 주황 계열(#B45309 — 「리뷰 미제출」「현금영수증 미제출」 글자색과 같은 값)', FG === '#B45309' && /#B45309/.test(readF('index.html')) && /#B45309/.test(readF('campaign.html')));
  const FG2 = BFB.ALPHA_COLOR_ON_BADGE;
  t('★ 옅은 초록 리뷰비 배지 위 글자색은 같은 계열의 진한 값(#92400E — 홈의 「검토중」 배지 글자색과 같은 값)', FG2 === '#92400E' && /#92400E/.test(readF('index.html')));
  const BGS = [['흰 바탕', FG, '#FFFFFF'], ['카드 배경', FG, '#FFFFFF'], ['옅은 주황(--warn-light)', FG, '#FEF3C7'], ['회색 바탕', FG, '#F1F3F6'], ['리뷰비 배지(--ok-light) 위(진한 글자)', FG2, '#D1FAE5']];
  for (const [k, fg, bg] of BGS) t(`★ 글자 대비 4.5:1 이상 — ${fg} ↔ ${k} ${bg} = ${contrast(fg, bg).toFixed(2)}`, contrast(fg, bg) >= 4.5, contrast(fg, bg));
  const css = readF('js/blog-fast-bonus.js');
  t('스타일은 한 번만 심는다(id 로 중복 방지) · 글자 두껍게 · 줄바꿈 안 됨 · 배지 위는 진한 글자', /bfbAlphaCss/.test(css) && /font-weight:\s*(?:700|800)/.test(css) && /white-space:\s*nowrap/.test(css) && /\.fee\.rev \.bfb-alpha\{color:/.test(css));
  t('스타일 심기가 실패해도(문서 없음·옛 브라우저) 던지지 않는다', (() => { const s = sandbox(false); s.document = undefined; s.window.document = undefined; vm.runInContext(readF('js/blog-fast-bonus.js'), s); return typeof s.window.BlogFastBonus.alphaHtml() === 'string'; })());

  console.log('\nB 공고 카드 campaign-cards.js (vm)');
  {
    const run = (withBfb) => {
      const sb = sandbox(withBfb);
      vm.runInContext(readF('js/campaign-cards.js'), sb, { filename: 'campaign-cards.js' });
      sb.window.CampCards.setServerNow('2026-12-21T02:00:00.000Z');
      return sb.window.CampCards;
    };
    const base = { id: 'b1', title: '블로그 공고', participation_mode: true, status: 'active', state: 'open', work_kind: 'blog', dailyQuota: 20, todayCount: 3, review_fee: 30000 };
    const CC = run(true);
    const withTiers = CC.cardHtml({ ...base, blog_fast_bonus: TIERS });
    const feeSpan = h => (h.match(/<span class="pt-fee">[\s\S]*?<\/span>(?:<span class="bfb-alpha"[\s\S]*?<\/span>)?/) || [''])[0];
    t('★★★ 구간표 있는 공고: 원고료 금액 옆에 「+α」 (💰 30,000원 +α)', /class="pt-fee">💰 30,000원<span class="bfb-alpha"[^>]*>\+α<\/span>/.test(withTiers) || /class="pt-fee">💰 30,000원[\s\S]{0,20}bfb-alpha/.test(withTiers), feeSpan(withTiers));
    const noTiers = CC.cardHtml({ ...base, blog_fast_bonus: [] });
    t('★★★ 구간표 없는 공고(빈 표)는 +α 가 없다', !/bfb-alpha/.test(noTiers) && /30,000원/.test(noTiers));
    t('★ blog_fast_bonus 키가 아예 없는 공고(옛 서버·리뷰체험단)도 +α 없음', !/bfb-alpha/.test(CC.cardHtml({ ...base })) && !/bfb-alpha/.test(CC.cardHtml({ ...base, work_kind: 'review' })));
    t('★ 금액이 없는 공고(원고료 0)는 +α 도 없다(붙일 금액이 없다)', !/bfb-alpha/.test(CC.cardHtml({ ...base, review_fee: 0, blog_fast_bonus: TIERS })));
    t('★ 직원(admin) 공고 카드는 종전 그대로(블로거 화면에만 표시)', !/bfb-alpha/.test(CC.cardHtml({ ...base, blog_fast_bonus: TIERS }, { admin: true })));
    const old = run(false);
    let oldHtml = '';
    try { oldHtml = old.cardHtml({ ...base, blog_fast_bonus: TIERS }); } catch (e) { oldHtml = 'THROW ' + e.message; }
    t('★★ 옛 캐시(blog-fast-bonus.js 가 안 읽힌 화면)에서도 카드는 던지지 않고 +α 만 빠진다', !/THROW/.test(oldHtml) && !/bfb-alpha/.test(oldHtml) && /30,000원/.test(oldHtml), oldHtml.slice(0, 60));
    t('★ 카드 합계·금액 글자는 그대로(30,000원) — +α 는 덧붙임', /💰 30,000원/.test(withTiers));
    const src = readF('js/campaign-cards.js');
    t('카드의 💰 금액 표시 두 곳(pt-fee)이 모두 같은 도우미를 지난다', (src.match(/\$\{_bfbAlpha\(c, admin, fee\)\}/g) || []).length === 2 && /function _bfbAlpha\(c, admin, fee\)/.test(src));
  }

  console.log('\nC 서버 — 받을 예정 금액 재료');
  {
    const bd = require('../src/services/blogDelivery.service');
    t('tierFlagKeysForRows 를 내보낸다', typeof bd.tierFlagKeysForRows === 'function');
    const bad = await bd.tierFlagKeysForRows({ query: async () => { throw new Error('db down'); } }, [{ sheetId: 'S', tabName: 'T', rowIndex: 1 }]);
    t('★★ 조회가 던지면 빈 집합(= 옛 서버와 같은 모양 · 금액 응답은 계속 나간다)', bad instanceof Set && bad.size === 0);
    t('★★ 주문 id 조회도 던지면 빈 집합', (await bd.tierFlagOrderIds({ query: async () => { throw new Error('db down'); } }, ['00000000-0000-4000-8000-000000000001'])).size === 0 && (await bd.tierFlagOrderIds({ query: async () => { throw new Error('호출되면 안 됨'); } }, [])).size === 0);
    t('행이 없으면 조회 0 · 빈 집합', (await bd.tierFlagKeysForRows({ query: async () => { throw new Error('호출되면 안 됨'); } }, [])).size === 0);
    if (process.env.PGLITE_MODULE) {
      const { PGlite } = require(process.env.PGLITE_MODULE);
      const extensions = {};
      const base = path.dirname(require.resolve(process.env.PGLITE_MODULE));
      const ext = n => require(require.resolve('@electric-sql/pglite/contrib/' + n, { paths: [base] }))[n];
      try { extensions.pgcrypto = ext('pgcrypto'); extensions.pg_trgm = ext('pg_trgm'); } catch (_) {}
      const db = new PGlite({ extensions });
      const dir = path.join(SERVER, 'migrations');
      for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) { try { await db.exec(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) {} }
      const pool = { query: (s, p) => db.query(s, p || []).then(r => ({ rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length })) };
      let seq = 700;
      const seed = async snap => {
        seq++;
        const { rows: [o] } = await db.query(`INSERT INTO order_submissions (sheet_id, tab_name, sheet_row, price, orderer, phone, bank, account, depositor, submitted_at, blog_fast_bonus_snapshot)
          VALUES ('campaign:camp_a','블로그가짜탭',$1,15900,'가짜','010-0000-0002','국민은행','1234567890','가짜',NOW(),$2::jsonb) RETURNING id`, [seq, snap == null ? null : JSON.stringify(snap)]);
        await db.query(`INSERT INTO campaign_participants (sheet_id, tab_name, seq, row_json, source, active, phone8, recipient_name, identity_key, order_submission_id)
          VALUES ('SHEET_A','블로그가짜탭',$1,'{}'::jsonb,'worktable',TRUE,'00000002','가짜',$2,$3)`, [seq, 'a:' + seq, o.id]);
        return { sheetId: 'SHEET_A', tabName: '블로그가짜탭', rowIndex: seq };
      };
      const withT = await seed(TIERS), empty = await seed([]), nul = await seed(null), broken = await seed({ 깨짐: true });
      const keys = await bd.tierFlagKeysForRows(pool, [withT, empty, nul, broken, { sheetId: 'X', tabName: 'Y', rowIndex: 1 }]);
      const K = r => [r.sheetId, r.tabName, r.rowIndex].join('||');
      t('★★★ 구간표를 읽을 수 있는 줄만 집합에 든다 · 키 모양 = 시트||탭||줄(받을 예정 금액 항목 키와 같다)', keys.size === 1 && keys.has(K(withT)), [...keys]);
      t('★ 구간표 [] · 없음 · 못 읽음 · 주문 연결 없는 줄은 들지 않는다(+α 안 그림)', !keys.has(K(empty)) && !keys.has(K(nul)) && !keys.has(K(broken)));
      const oid = async snap => (await db.query(`INSERT INTO order_submissions (sheet_id, tab_name, sheet_row, price, orderer, phone, bank, account, depositor, submitted_at, blog_fast_bonus_snapshot)
        VALUES ('campaign:camp_b','블로그가짜탭',${++seq},1,'가짜','010-0000-0003','국민은행','1','가짜',NOW(),$1::jsonb) RETURNING id`, [snap == null ? null : JSON.stringify(snap)])).rows[0].id;
      const [oT, oE, oN, oB] = [await oid(TIERS), await oid([]), await oid(null), await oid({ 깨짐: true })];
      const ids = await bd.tierFlagOrderIds(pool, [oT, oE, oN, oB]);
      t('★ 주문 id 집합: 구간표를 읽을 수 있는 주문만', ids.size === 1 && ids.has(oT), [...ids]);
    } else console.log('  SKIP PGlite 구간(PGLITE_MODULE 없음)');
    const route = readS('routes/reviewer.routes.js');
    const body = route.slice(route.indexOf("router.get('/review-earnings'"), route.indexOf("router.post('/cs/upload'"));
    t('★ 명단 줄: 구간표 있는 줄에만 blogFastBonus:true 를 싣는다(없으면 키 없음 — 모양 불변)', /tierFlagKeysForRows\(pool, riRows\)/.test(body) && /\.\.\.\(_bfbKeys\.has\(pk\) \? \{ blogFastBonus: true \} : \{\}\)/.test(body));
    t('★ 주문 원장 줄(order||…): 주문에 박제된 구간표로 같은 불리언(별도 읽기 전용 조회 — 큰 SELECT 에 칸을 끼우지 않는다)', /tierFlagOrderIds\(pool, sheetlessOrders\.map\(o => o\.id\)\)/.test(body) && /_bfbOrderIds\.has\(o\.id\)/.test(body) && !/blogSnap/.test(body));
    t('★ 받을 예정 합계에 든 줄(미제출 · 마감 전) 중 구간표 있는 건수만 totals.blogFastBonusCount(0 이면 키 없음)', /blogFastBonusCount/.test(body) && /\.\.\.\(bonusCount > 0 \? \{ blogFastBonusCount: bonusCount \} : \{\}\)/.test(body));
    t('★★ 합계 계산식은 건드리지 않는다(reviewTotal += reviewFee · productTotal 그대로)', /reviewTotal \+= reviewFee;/.test(body) && /grandTotal: productTotal \+ reviewTotal/.test(body));
    t('★★ 응답에 구간표·금액·개인정보를 싣지 않는다(blog_fast_bonus 칸 이름은 SELECT 의 불리언 계산에만)', !/blogFastBonus:\s*\{|blogTiers|tiers:/.test(body));
  }

  console.log('\nD 화면 전수(소스 고정)');
  {
    const IDX = readF('index.html'), REC = readF('recruit.html'), CAMP = readF('campaign.html');
    t('★ index.html · recruit.html 이 공용 조각(js/blog-fast-bonus.js)을 읽는다(campaign.html 은 이미)', /js\/blog-fast-bonus\.js\?v=/.test(IDX) && /js\/blog-fast-bonus\.js\?v=/.test(REC) && /js\/blog-fast-bonus\.js\?v=/.test(CAMP));
    t('★ 조각이 campaign-cards.js 보다 앞서 로드된다(카드가 그릴 때 이미 있다)', IDX.indexOf('js/blog-fast-bonus.js') < IDX.indexOf('js/campaign-cards.js') && REC.indexOf('js/blog-fast-bonus.js') < REC.indexOf('js/campaign-cards.js'));
    t('① 리뷰어 홈 「받을 예정 금액」 리뷰비 줄: 받을 예정(참여중) 탭 + 구간표 있는 건이 합계에 든 때만', /setH\('reRev', _wonComma\(t\.reviewTotal\) \+ \(!isDone && t\.blogFastBonusCount > 0 \? _bfbAlpha\(\) : ''\)\)/.test(IDX));
    t('② 리뷰어 홈 참여중 카드 리뷰비 배지: 서버가 준 blogFastBonus 불리언 + 참여중(미제출) 카드만', /리뷰비 \$\{_fnum\(shown\.reviewFee\)\}\$\{!isDone && fee\.blogFastBonus === true \? _bfbAlpha\(\) : ''\}/.test(IDX));
    t('③ 리뷰어 홈 옛 방식 공고 카드(rc-fee)', /리뷰비 \$\{fee\}\$\{_bfbAlphaFor\(c\)\}/.test(IDX));
    t('④ 공고 목록(recruit.html) 옛 방식 공고 카드(rc-fee)', /리뷰비 \$\{_esc\(fee\)\}\$\{_bfbAlphaFor\(c\)\}/.test(REC));
    t('⑤ 신청 화면(campaign.html) 인기상품 표의 리뷰비', /리뷰비 ' \+ Number\(x\.review_fee\)\.toLocaleString\(\) \+ '원' \+ _bfbAlphaFor\(x\)/.test(CAMP));
    t('⑥ 신청 화면 머리 카드 / 홈·공고 목록 참여형 카드 = CampCards.cardHtml 한 곳(B 에서 확인)', /CampCards\.cardHtml\(_cardData\)/.test(CAMP) && /CampCards\.cardHtml\(c\)/.test(IDX) && /CampCards\.cardHtml\(c\)/.test(REC));
    for (const [nm, src] of [['index.html', IDX], ['recruit.html', REC], ['campaign.html', CAMP]]) {
      t(`도우미가 조각 없음(옛 캐시)에도 던지지 않는다 — ${nm}`, /function _bfbAlphaFor\(c\)\{\s*return \(window\.BlogFastBonus && /.test(src));
    }
  }

  console.log('\nE 합계 숫자 불변 + 요약 줄 vm');
  {
    const IDX = readF('index.html');
    const from = IDX.indexOf('function renderReviewSummary'), to = IDX.indexOf('// ── ⑤ 구매 캡처 보완');
    const alphaFn = IDX.match(/function _bfbAlpha\(\)\{[\s\S]*?\n\}/) || IDX.match(/function _bfbAlpha\(\) \{[\s\S]*?\n\}/);
    t('요약 함수 · 도우미를 찾았다', from > 0 && to > from && !!alphaFn);
    const mk = (bfb) => {
      const els = {};
      const get = id => (els[id] = els[id] || { id, textContent: '', innerHTML: '', style: {}, classList: { toggle() {} } });
      const sb = { document: { getElementById: get }, window: bfb ? { BlogFastBonus: { alphaHtml: () => '<span class="bfb-alpha">+α</span>' } } : {}, _reviewSubTab: 'ing', _wonComma: n => Number(n).toLocaleString('ko-KR') + '원',
        _reviewEarnings: { totals: { count: 2, productTotal: 40000, reviewTotal: 60000, grandTotal: 100000, blogFastBonusCount: 1 }, doneTotals: { count: 1, productTotal: 1, reviewTotal: 2, grandTotal: 3, blogFastBonusCount: 1 } } };
      vm.createContext(sb);
      vm.runInContext((alphaFn ? alphaFn[0] : '') + '\n' + IDX.slice(from, to), sb);
      return { sb, els };
    };
    let { sb, els } = mk(true);
    sb.renderReviewSummary();
    t('★★★ 받을 예정 탭 + 구간표 있는 건 있음: 리뷰비 줄 = 「60,000원 +α」 · 합계(reTot)는 그대로 100,000원', /60,000원<span class="bfb-alpha">\+α<\/span>/.test(els.reRev.innerHTML) && els.reTot.textContent === '100,000원', els.reRev);
    sb._reviewEarnings.totals.blogFastBonusCount = 0; sb.renderReviewSummary();
    t('★ 구간표 있는 건이 0 이면 +α 없음(숫자만)', !/bfb-alpha/.test(els.reRev.innerHTML) && /60,000원/.test(els.reRev.textContent + els.reRev.innerHTML));
    delete sb._reviewEarnings.totals.blogFastBonusCount; sb.renderReviewSummary();
    t('★★ 옛 서버(필드 없음)도 +α 없음 · 숫자 그대로', !/bfb-alpha/.test(els.reRev.innerHTML));
    sb._reviewEarnings.totals.blogFastBonusCount = 1; sb._reviewSubTab = 'done'; sb.renderReviewSummary();
    t('★ 누적 금액(제출완료) 탭에는 +α 를 안 붙인다(이미 끝난 건 — 합계에 추가금이 섞여 있지 않다)', !/bfb-alpha/.test(els.reRev.innerHTML));
    ({ sb, els } = mk(false)); sb.renderReviewSummary();
    t('★★ 조각이 없는 옛 화면 캐시도 던지지 않고 숫자만', !/bfb-alpha/.test(els.reRev.innerHTML) && els.reTot.textContent === '100,000원');
  }

  console.log(`\n✅ blogAlphaMark — 통과 ${pass}`);
})().catch(e => { console.error('\n❌', e && e.stack || e); process.exit(1); });
