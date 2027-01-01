/**
 * receiptSameDay.test.js — 영수증리뷰 「참여한 날 + N일」 → 「참여 당일 제출」(결정 532 · 사용자 확정 2026-12-25) 회귀가드
 * 실행: node tests/receiptSameDay.test.js   (고치기 전 RED 전부 보기: SD_SOFT=1)
 *
 * 무엇을 막나:
 *  ① 0일(참여 당일)이 「빈 값·거짓」으로 접혀 3일로 되돌아간다(`|| 3` · 숫자 거짓 판정) — 새 오더가 조용히 3일이 되거나, 반대로 칸 없는 옛 오더가 0일이 된다.
 *  ② 이미 만든 3일·5일 오더(운영에 진행 중 3건)의 동작이 바뀐다(마감일 · 응답 모양 · 작업표 칸).
 *  ③ 0일 안내가 날짜로 나온다 / 다음날 0시(KST) 「마감 지남」이 안 뜬다 / 제출이 막힌다.
 *  ④ 작업표에서 0일 작업의 「리뷰마감일」 칸이 보이거나, 참여 다음날까지 리뷰 없는 줄이 「미제출」로 안 보인다 · 3일 작업 표시가 바뀐다.
 *  ⑤ 접수 뒤 마감 일수 잠금(결정 438·444)이 풀린다.
 * ★ 실제 처리기(신청·참여 확정·참여 상세·작업보드)는 PGlite(저장소 migrations 그대로)에서 돌린다. 운영 DB·드라이브 접속 0.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let PGlite;
try { ({ PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite')); } catch (_) { console.log('⏭ PGlite 없음 — 건너뜀'); process.exit(0); }

const SERVER = path.join(__dirname, '..');
const ROOT = path.join(SERVER, '..');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-receipt-sameday-secret';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';

let pass = 0;
const softFails = [];
const t = (name, cond, extra) => {
  if (!cond && process.env.SD_SOFT === '1') { softFails.push(name); console.log('  ✗ ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 300) : '')); return; }
  assert.ok(cond, name + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 1200) : ''));
  pass++; console.log('  ✓ ' + name);
};
const S = p => fs.readFileSync(path.join(SERVER, p), 'utf8');
const F = p => fs.readFileSync(path.join(ROOT, 'frontend', p), 'utf8');

const DAY = 86400000;
const kstYmd = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
const ymdAdd = (ymd, n) => { const [y, m, d] = ymd.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const dayStart = (ymd) => new Date(ymd + 'T00:00:00+09:00').getTime();
const dayEnd = (ymd) => new Date(ymd + 'T23:59:59.999+09:00').getTime();
const NOW = Date.now();
const T0 = kstYmd(NOW);

const WO_TMPL = { core: ['번호', '구매일자', '주문번호', '수취인', 'id', '연락처', '주소', '은행', '계좌번호', '예금주', '결제금액', '리뷰', '입금', '비고'] };
const FID = (tag, n) => `fake_sd_${tag}_${String(n).padStart(4, '0')}_abcdefghijk`;

async function openDb() {
  const db = new PGlite();
  const dir = path.join(SERVER, 'migrations');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    try { await db.exec(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { /* PGlite 에 없는 확장 */ }
  }
  return db;
}
function poolOf(db) {
  const query = async (sql, params) => {
    const r = await db.query(sql, params || []);
    return { rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length };
  };
  return { query, connect: async () => ({ query, release() {} }), on() {}, end: async () => {} };
}
function fakeRes() {
  const res = { statusCode: 200, body: null, headers: {}, sent: null };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.send = b => { res.sent = b; return res; };
  res.set = (k, v) => { res.headers[k] = v; return res; };
  res.setHeader = res.set;
  return res;
}
function handlerOf(router, method, p) {
  const layer = router.stack.find(l => l.route && l.route.path === p && l.route.methods[method]);
  return layer && layer.route.stack[layer.route.stack.length - 1].handle;
}
function fnSlice(src, head) {
  const s = src.indexOf(head);
  assert(s >= 0, head + ' 를 찾지 못했습니다');
  const e = src.indexOf('\nfunction ', s + head.length);
  return src.slice(s, e < 0 ? undefined : e);
}

/* ── 1) 계약 판정(순수) ─────────────────────────────────────────── */
function contract() {
  console.log('\n1) 계약 — receipt.review_deadline_days: 0 허용 · 칸 없음 = 3 · 범위 밖 잠금');
  const rpu = require('../src/utils/receiptPool');
  const spec = (days, extra) => {
    const receipt = { place_address: '서울 가짜구 1', receipts: [1, 2].map(n => ({ file_id: FID('c', n) })), ...(days === undefined ? {} : { review_deadline_days: days }), ...(extra || {}) };
    return rpu.receiptReviewSpecFromWorkOrder({ work_kind: 'receipt', workboard_schema_version: 2, recruit_count: 2, pay_amount: 0,
      product_options_json: JSON.stringify([{ name: '가짜카페', url: 'https://map.naver.com/p/entry/place/1', option_schema_version: 2, product_mode: 'none', options: [], base: { pay: 0, count: 2, daily: 0, review_type_mix: [] }, receipt }]) });
  };
  const days = (d, ex) => { const r = spec(d, ex); return r.spec ? r.spec.reviewDeadlineDays : 'X'; };
  const codes = (d) => (spec(d).blockers || []).map(b => b.code);
  t('★★ 0(숫자) = 참여 당일 · 막지 않는다', days(0) === 0 && codes(0).length === 0, spec(0).blockers);
  t('★★ "0"(글자) = 참여 당일', days('0') === 0 && codes('0').length === 0);
  t('★ 3 · 5 · 30 = 그대로', days(3) === 3 && days(5) === 5 && days(30) === 30);
  t('★★★ 칸 없음 = 종전 3일(0 으로 접히지 않는다)', days(undefined) === 3 && days(null) === 3 && days('') === 3 && days('  ') === 3);
  t('★ 범위 밖(−1 · 31 · 1.5 · 글자)은 잠금 receipt_deadline_days', [-1, 31, 1.5, 'x', '0.5'].every(v => codes(v).includes('receipt_deadline_days')), [-1, 31, 1.5, 'x'].map(codes));
  t('잠금 문구가 0일을 안내한다(0~30)', /0~30/.test((spec(31).blockers.find(b => b.code === 'receipt_deadline_days') || {}).message || ''));
  t('★ 기본값 상수는 3 그대로(칸 없는 옛 오더의 뜻)', rpu.RECEIPT_REVIEW_DEFAULT_DEADLINE_DAYS === 3);
  // 접수 뒤 마감 일수 잠금(결정 438·444)은 그대로 — 0 ↔ 3 도 바꾸면 잠금
  const woOf = (d) => ({ work_kind: 'receipt', workboard_schema_version: 2, recruit_count: 2, pay_amount: 0,
    product_options_json: JSON.stringify([{ name: '가짜카페', url: 'https://map.naver.com/p/entry/place/1', option_schema_version: 2, product_mode: 'none', options: [], base: { pay: 0, count: 2, daily: 0, review_type_mix: [] },
      receipt: { place_address: '서울 가짜구 1', review_deadline_days: d, receipts: [1, 2].map(n => ({ file_id: FID('c', n) })) } }]) });
  const lockedOf = (cur, next) => rpu.receiptAppendDecision(woOf(cur), woOf(next)).locked;
  t('★★★ 접수 뒤 3일 → 0일(또는 0일 → 3일)로 바꾸는 저장은 잠금 review_deadline_days(438·444 불변)', lockedOf(3, 0).includes('review_deadline_days') && lockedOf(0, 3).includes('review_deadline_days') && lockedOf(5, 3).includes('review_deadline_days'), [lockedOf(3, 0), lockedOf(0, 3)]);
  t('★ 같은 값(0 → 0 · 3 → 3)은 잠금이 아니다', !lockedOf(0, 0).includes('review_deadline_days') && !lockedOf(3, 3).includes('review_deadline_days'));
  // 0 을 거짓으로 접는 코드가 없다 — 서버 전수
  const svc = S('src/services/receiptPool.service.js') + S('src/utils/receiptPool.js') + S('src/routes/submit.routes.js');
  t('★ 서버에 「reviewDeadlineDays || 」 · 「review_deadline_days || 」 접기가 없다', !/(reviewDeadlineDays|review_deadline_days)\s*\|\|/.test(svc) && !/!\s*(spec|place)\.reviewDeadlineDays/.test(svc));
  t('★ 마감 칸을 건드리거나 영수증 표에 제약을 거는 마이그레이션 0 — 영수증 표에 CHECK 제약이 없어 0 일(참여일 = 마감일)이 그대로 들어간다(230·232 「CHECK/FK 없음」)', !fs.readdirSync(path.join(SERVER, 'migrations')).some(f => /^25\d_|^2[6-9]\d_/.test(f) && (m => /review_deadline/.test(m) || (/receipt_pool/.test(m) && /\bCHECK\s*\(/i.test(m)))(S('migrations/' + f).replace(/--[^\n]*/g, ''))) && /CHECK\/FK 없음/.test(S('migrations/230_receipt_pool.sql')));
}

/* ── 2) 실제 처리기 — 0일 · 3일 · 5일 · 칸 없음 ──────────────────── */
async function flows() {
  console.log('\n2) 실제 처리기(PGlite) — 0일 접수 → 참여 → 마감일 = 참여일 → 표시 → 제출 길');
  const db = await openDb();
  const pool = poolOf(db);
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  const q = (s, p) => pool.query(s, p);
  const rp = require('../src/services/receiptPool.service');
  const drive = require('../src/services/drive.service');
  drive.downloadFile = async (id) => ({ buffer: Buffer.from('IMG:' + id), mimeType: 'image/jpeg', name: id });
  const acc = require('../src/services/sheetlessAccept.service');
  const wk = require('../src/utils/workKind');
  wk.NOT_READY_WORK_KINDS.length = 0;
  await q(`INSERT INTO app_settings (key, value) VALUES ('worktable_template', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(WO_TMPL)]);

  const tabs = {};
  async function makeTab(tag, days) {
    const TAB = `12월 가짜카페 ${tag}`, WO = 'wo_sd_' + tag, CAMP = 'camp_sd_' + tag, OPT = '가짜카페 ' + tag;
    const receipts = [1, 2].map(n => ({ file_id: FID(tag, n) }));
    const receipt = { place_address: '서울 가짜구 가짜로 1', receipts, ...(days === undefined ? {} : { review_deadline_days: days }) };
    const place = { name: OPT, url: 'https://map.naver.com/p/entry/place/0000000', option_schema_version: 2, product_mode: 'none', base: { pay: 0, count: 2, daily: 0, review_type_mix: [] }, options: [], receipt };
    const wo = { id: WO, title: TAB, work_kind: 'receipt', workboard_schema_version: 2, recruit_count: 2, review_fee: 5000, pay_amount: 0, start_date: null, product_options_json: JSON.stringify([place]) };
    await q(`INSERT INTO work_orders (id, title, work_kind, workboard_schema_version, recruit_count, review_fee, pay_amount, product_options_json, status) VALUES ($1, $2, 'receipt', 2, 2, 5000, 0, $3, 'published')`, [WO, TAB, wo.product_options_json]);
    for (const r of receipts) await rp.registerReceiptUpload(r.file_id, { source: 'upload:intranet', mimeType: 'image/jpeg' });
    const made = await acc.createSheetlessWorktable({ workOrder: wo, tabName: TAB, by: 'test' });
    const sheetId = made.sheetId;
    await q(`INSERT INTO tab_configs (sheet_id, tab_name, tab_gid, work_kind, sheetless, workboard_schema_version) VALUES ($1, $2, $3, 'receipt', TRUE, 2)`, [sheetId, TAB, made.gid]);
    await made.persist();
    await q(`INSERT INTO recruit_campaigns (id, title, status, participation_mode, linked_sheet_id, linked_tab_name, linked_tab_gid, work_kind, recruit_total, daily_limit, hold_ttl_min, multi_account_mode, review_fee)
             VALUES ($1, $2, 'active', TRUE, $3, $4, $5, 'receipt', 2, 2, 20, FALSE, 5000)`, [CAMP, OPT, sheetId, TAB, made.gid]);
    await q(`INSERT INTO campaign_options (campaign_id, opt_key, product_name, unit_kind, pay_amount, recruit_total, daily_limit, status, sort_order) VALUES ($1, $2, $2, 'product', 0, 2, 0, 'active', 0)`, [CAMP, OPT]);
    tabs[tag] = { TAB, WO, CAMP, OPT, sheetId, days };
  }
  await makeTab('d0', 0);
  await makeTab('d3', 3);
  await makeTab('d5', 5);
  await makeTab('dn', undefined);   // 칸 없음 = 옛 오더 모양

  const campaignRoutes = require('../src/routes/campaign.routes');
  const submitRoutes = require('../src/routes/submit.routes');
  const apply = handlerOf(campaignRoutes, 'post', '/:id/apply');
  const detailH = handlerOf(campaignRoutes, 'get', '/:id/work-detail');
  const publicDetail = handlerOf(campaignRoutes, 'get', '/:id');
  const joinH = handlerOf(submitRoutes, 'post', '/receipt');
  const call = async (h, { body = {}, params = {}, query = {}, headers = {} } = {}) => {
    const res = fakeRes(); let err = null;
    await h({ body, params, query, headers, ip: '127.0.0.1', get: () => '' }, res, e => { err = e; });
    if (err) throw err;
    return res;
  };
  const rs = require('../src/services/reviewerSession.service');
  const people = {};
  let ph = 10000000;
  for (const tag of Object.keys(tabs)) {
    const name = '가짜' + tag, phone8 = String(ph++), phone = '010' + phone8;
    await q(`INSERT INTO reviewers (name, phone, bank_name, bank_account, account_holder, address) VALUES ($1, $2, '가짜은행', $3, $1, '서울 가짜구')`, [name, phone, '000-' + phone8.slice(-4)]);
    const id = (await q('SELECT id FROM reviewers WHERE phone8 = $1', [phone8])).rows[0].id;
    people[tag] = { name, phone, p8: phone8, id, H: { 'x-reviewer-token': rs.issueReviewerSession({ ownerReviewerId: id, loginName: name, loginPhone8: phone8 }) } };
  }
  const label = ymd => rp.joinDatesFor(ymd, 0).joinedLabel;
  const expectedDeadline = { d0: T0, d3: ymdAdd(T0, 3), d5: ymdAdd(T0, 5), dn: ymdAdd(T0, 3) };
  const out = {};

  for (const tag of ['d0', 'd3', 'd5', 'dn']) {
    const tb = tabs[tag], p = people[tag];
    const pub = await call(publicDetail, { params: { id: tb.CAMP } });
    const rc = pub.body && pub.body.data && pub.body.data.receipt;
    const wantDays = tag === 'd0' ? 0 : tag === 'd5' ? 5 : 3;
    t(`[${tag}] 공고 상세(참여 전): reviewDeadlineDays = ${wantDays}${tag === 'd0' ? ' (0 이 3 으로 접히지 않는다)' : ''}`, rc && rc.reviewDeadlineDays === wantDays, rc);
    const ok = await call(apply, { params: { id: tb.CAMP }, body: { name: p.name, phone: p.phone, optionKey: tb.OPT }, headers: p.H });
    t(`[${tag}] 참여 신청 200 · 참여일 = 오늘(KST) · 리뷰마감일 = ${expectedDeadline[tag]}`, ok.statusCode === 200 && ok.body.ok && ok.body.receiptSeat
      && ok.body.receiptSeat.joinedDate === T0 && ok.body.receiptSeat.reviewDeadline === expectedDeadline[tag], ok.body);
    const app = ok.body;
    await q('UPDATE campaign_applications SET owner_reviewer_id = $2 WHERE id = $1', [app.applicationId, p.id]);
    const jb = { campaignId: tb.CAMP, campaignApplicationId: app.applicationId, holdToken: app.holdToken, holdPhone8: p.p8, loginPhone8: p.p8 };
    const j = await call(joinH, { body: jb, headers: p.H });
    t(`[${tag}] 참여 확정 200`, j.statusCode === 200 && j.body.ok === true, j.body);
    const poolRow = await rp.poolForApplication(pool, app.applicationId);
    t(`[${tag}] 영수증 줄에 새긴 값: 참여일 = ${T0} · 마감일 = ${expectedDeadline[tag]}${tag === 'd0' ? ' (같은 날 — 판정 재료로 유지)' : ''}`, poolRow.joined_date === T0 && poolRow.review_deadline === expectedDeadline[tag], poolRow);
    const cp = (await q(`SELECT row_json FROM campaign_participants WHERE sheet_id = $1 AND tab_name = $2 AND seq = $3`, [tb.sheetId, tb.TAB, poolRow.seq])).rows[0];
    t(`[${tag}] 작업표 칸 데이터는 그대로 적힌다: 참여일자 · 리뷰마감일 = ${expectedDeadline[tag]}`, cp.row_json['참여일자'] === label(T0) && cp.row_json['리뷰마감일'] === label(expectedDeadline[tag]), cp.row_json);
    const det = await call(detailH, { params: { id: tb.CAMP }, query: { phone8: p.p8, holdToken: app.holdToken } });
    const seat = det.body.receiptSeat;
    out[tag] = { app, p, poolRow, seat, tb, det };
    t(`[${tag}] 참여 상세: 마감 ${expectedDeadline[tag]} · 상태 ${tag === 'd0' ? 'today(오늘 마감)' : 'later'}`, seat && seat.reviewDeadline === expectedDeadline[tag]
      && seat.reviewDeadlineState === (tag === 'd0' ? 'today' : 'later') && seat.reviewDeadlineNotice === (tag === 'd0' ? '오늘 마감' : ''), seat);
    if (tag === 'd0') {
      t('★★ [d0] 참여 상세가 「참여 당일」임을 서버가 알린다(reviewSameDay: true) · 매장 안내 일수 0', seat.reviewSameDay === true && seat.place && seat.place.reviewDeadlineDays === 0, seat);
    } else {
      t(`★★★ [${tag}] 참여 상세에 reviewSameDay 키가 없다(옛 응답 모양 그대로)`, !('reviewSameDay' in seat) && seat.place.reviewDeadlineDays === wantDays, Object.keys(seat));
    }
  }

  console.log('\n3) 리뷰어 표시 — 다음날 0시(KST) 경계 · 막지 않음');
  {
    const o0 = out.d0, seat0 = (ms) => rp.reviewerSeatView(o0.poolRow, { placeName: 'x', placeAddress: '', placeUrl: '', reviewDeadlineDays: 0 }, new Date(ms));
    const a = seat0(dayStart(T0)), b = seat0(dayEnd(T0)), c = seat0(dayStart(ymdAdd(T0, 1)) - 1), d = seat0(dayStart(ymdAdd(T0, 1))), e = seat0(dayStart(ymdAdd(T0, 9)));
    t('★ 참여한 날 0:00 ~ 23:59:59(KST) = 오늘 마감(today)', [a, b, c].every(x => x.reviewDeadlineState === 'today' && x.reviewDeadlineNotice === '오늘 마감'), [a, b, c].map(x => x.reviewDeadlineState));
    t('★★★ 다음날 0:00(KST) 정각부터 마감 지남(overdue) + 안내 글자 「마감 지남」', d.reviewDeadlineState === 'overdue' && d.reviewDeadlineNotice === '마감 지남' && d.reviewSameDay === true, d);
    t('★ 며칠 지나도 계속 마감 지남', e.reviewDeadlineState === 'overdue' && e.reviewDeadlineNotice === '마감 지남');
    const o3 = out.d3, seat3 = (ms) => rp.reviewerSeatView(o3.poolRow, { placeName: 'x', reviewDeadlineDays: 3 }, new Date(ms));
    t('★★★ 3일 오더는 종전 그대로: 지난 뒤 안내 글자 없음 · reviewSameDay 키 없음 · 내일/오늘 마감 그대로', seat3(dayStart(ymdAdd(T0, 4))).reviewDeadlineNotice === '' && seat3(dayStart(ymdAdd(T0, 4))).reviewDeadlineState === 'overdue'
      && !('reviewSameDay' in seat3(dayStart(ymdAdd(T0, 4)))) && seat3(dayStart(ymdAdd(T0, 2))).reviewDeadlineNotice === '내일 마감' && seat3(dayStart(ymdAdd(T0, 3))).reviewDeadlineNotice === '오늘 마감');
    // 제출은 계속 받는다 — 마감일을 읽어 제출을 막는 서버 코드가 없다
    const sub = S('src/routes/submit.routes.js') + S('src/routes/imageEdge.routes.js') + S('src/services/search.service.js');
    t('★★★ 제출·업로드 처리기가 영수증 마감일(review_deadline)로 거절하지 않는다(422 그대로 막지 않음)', !/review_deadline\s*[<>]|reviewDeadline[A-Za-z]*\s*[<>]|overdue[\s\S]{0,80}(409|422|status\(4)/.test(sub.replace(/\/\*[\s\S]*?\*\//g, '')), null);
  }

  console.log('\n4) 담당자 작업표 — 0일 작업: 리뷰마감일 칸 숨김 신호 + 미제출 · 3일 작업 불변');
  {
    const trackB = require('../src/services/trackB.service');
    const board = (tag, role = 'master') => trackB.workdeskTab({ sheetId: tabs[tag].sheetId, tabName: tabs[tag].TAB, role, allowAllWorkdesk: true });
    const rowOf = (wd, tag) => (wd.roster || []).find(r => Number(r.seq) === out[tag].poolRow.seq);
    const w0 = await board('d0'), w3 = await board('d3'), w5 = await board('d5');
    t('★★ [d0] 내부 작업표 응답에 receiptSameDay: true · 오늘은 아직 미제출 아님(0명)', w0.receiptSameDay === true && w0.bookingReviewOverdue === 0 && rowOf(w0, 'd0') && !rowOf(w0, 'd0').bookingReviewOverdue, { s: w0.receiptSameDay, n: w0.bookingReviewOverdue });
    t('★★★ [d3·d5] 응답에 receiptSameDay 키가 없다(종전 응답 그대로 — 칸 안 숨김)', !('receiptSameDay' in w3) && !('receiptSameDay' in w5), [Object.keys(w3).includes('receiptSameDay'), Object.keys(w5).includes('receiptSameDay')]);
    const wa = await board('d0', 'advertiser').catch(() => null);
    t('★ 업체 화면에는 싣지 않는다', !wa || !('receiptSameDay' in wa), wa && wa.receiptSameDay);
    // 하루가 지난 것처럼 — 참여일·마감일을 어제로(작업표 칸도 함께)
    for (const tag of ['d0', 'd3']) {
      const o = out[tag]; const y = ymdAdd(T0, -1);
      const dl = tag === 'd0' ? y : ymdAdd(y, 3 - 3) /* d3: 마감 = 어제 */;
      await q(`UPDATE receipt_pool SET joined_date = $2::date, review_deadline = $3::date WHERE id = $1`, [o.poolRow.id, ymdAdd(T0, tag === 'd0' ? -1 : -4), dl]);
    }
    const w0b = await board('d0'), w3b = await board('d3');
    t('★★★ [d0] 참여 다음날(리뷰 없음) = 미제출 표시(bookingReviewOverdue) · 표 위 건수 1 · 같은 서버 판정(reviewDeadlineStateAt)', rowOf(w0b, 'd0') && rowOf(w0b, 'd0').bookingReviewOverdue === true && w0b.bookingReviewOverdue === 1 && w0b.receiptSameDay === true, { n: w0b.bookingReviewOverdue });
    t('★★ [d3] 3일 오더는 종전 「마감 지남」 그대로(같은 키 · receiptSameDay 없음)', rowOf(w3b, 'd3') && rowOf(w3b, 'd3').bookingReviewOverdue === true && w3b.bookingReviewOverdue === 1 && !('receiptSameDay' in w3b));
    // 칸 데이터 유지
    const keep = (await q(`SELECT review_deadline::text AS d FROM receipt_pool WHERE id = $1`, [out.d0.poolRow.id])).rows[0];
    t('★ receipt_pool.review_deadline 은 0일에도 채워져 있다(판정 재료 유지)', !!keep.d);
    // 조회 실패 = 칸을 숨기지 않는다(fail-open: 종전 표)
    const realQuery = pool.query;
    const placeSvc = require('../src/services/receiptPool.service');
    const origPlace = placeSvc.placeInfoForTab;
    placeSvc.placeInfoForTab = async () => { throw new Error('boom'); };
    let wf = null, werr = null;
    try { wf = await board('d0'); } catch (e) { werr = e; }
    placeSvc.placeInfoForTab = origPlace;
    t('★★ 매장 안내를 못 읽어도 작업표는 뜬다 · 칸 숨김 신호만 빠진다(fail-open = 종전 표)', !werr && wf && wf.receiptSameDay === undefined && Array.isArray(wf.roster), werr && werr.message);
  }
  await db.close();
}

/* ── 5) 화면 — 실제 함수 vm 실행 ─────────────────────────────────── */
function screens() {
  console.log('\n5) 화면(실제 함수 실행)');
  const CAMPH = F('campaign.html'), WD = F('workdesk.html'), RECRUIT = F('js/index-recruit.js');

  // 5-1 캠페인 화면 — 참여 전 안내 + 참여 후 카드
  {
    const mkEl = () => { const el = { style: {}, dataset: {}, textContent: '', innerHTML: '', classList: { toggle() {}, add() {}, remove() {} }, closest() { return mkEl(); }, querySelector() { return null; } }; return el; };
    const els = {};
    const sb = { $: (id) => (els[id] = els[id] || mkEl()), _escAttr: s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;'), PREVIEW: true, _holdTick: 0, _rcReviewB64: '', _appId: '',
      _bkShort: y => '짧은' + y, _qnaDateLabel: y => '날짜' + y, isReceiptCampaign: () => true, clearInterval() {}, _lkOn: () => false, _bkDraftFor: () => null, _lkInit() {}, _rcLoadImage() {}, _rcSwapHtml: () => '' /* 결정 533 바꾸기 줄 — 이 시험의 대상 아님 */, onReceiptJoin() {}, setInterval() {},
      _camp: null, _detail: null, getHold: () => null, document: {} };
    vm.createContext(sb);
    vm.runInContext(fnSlice(CAMPH, 'function renderReceiptPre(').replace(/\nasync function [\s\S]*$/, '') + '\n' + fnSlice(CAMPH, 'function renderReceiptCard('), sb);
    const pre = (days) => { sb._camp = { work_kind: 'receipt', receipt: { placeName: '가짜카페', placeAddress: '서울', reviewDeadlineDays: days, free: 2, total: 2 } }; els.rcPreBox = mkEl(); sb.renderReceiptPre(); return els.rcPreBox.innerHTML; };
    const p0 = pre(0), p3 = pre(3), pn = pre(undefined);
    t('★★ 참여 전 안내(0일): 날짜·「+ N일」 대신 「오늘 안에 리뷰를 써서 제출해 주세요」', /오늘 안에[^<]*리뷰를 써서 제출해 주세요/.test(p0) && !/참여한 날 \+/.test(p0) && !/일<\/b>/.test(p0), p0);
    t('★★★ 참여 전 안내(3일): 종전 문장 그대로', /리뷰는 <b>참여한 날 \+ 3일<\/b> 안에 올려 주세요\(기간 안 아무 날 방문\)\./.test(p3));
    t('★ 칸 없음(null) 안내 = 종전(일수 문장 없음)', !/참여한 날 \+/.test(pn) && !/오늘 안에/.test(pn));
    // 참여 전 「참여 안내」(renderPre 의 preNotice) — 실제 문장을 그대로 실행한다. 당일 제출인데 「기간 안에 편한 날」이 남아 위 안내와 어긋나던 것(운영 확인 2026-12-25)
    const at = CAMPH.indexOf("$('preNotice').textContent = isReceiptCampaign()");
    const stmt = CAMPH.slice(at, CAMPH.indexOf("환급받는 방식이에요.';\n  /*", at) + "환급받는 방식이에요.';".length);
    t('전제: 참여 안내 문장을 찾았다', at > 0 && /영수증 1장이 바로 정해져요/.test(stmt) && stmt.length < 4000, stmt.length);
    const intro = (receipt) => { els.preNotice = mkEl(); vm.runInContext('(function(c){ const ttl = "20분";\n' + stmt + '\n})', sb)({ work_kind: 'receipt', receipt }); return els.preNotice.textContent; };
    const OLD_INTRO = '참여하면 이 매장의 영수증 1장이 바로 정해져요. 기간 안에 편한 날 매장에 방문해 그 영수증으로 네이버 영수증 리뷰를 남기고 리뷰 캡처를 올려 주세요. 결제는 하지 않아요(업체 부담) — 리뷰를 올리면 리뷰비를 드려요.';
    t('★★★ 참여 안내(0일) = 「오늘 안에 매장에 방문해」 · 「기간 안에 편한 날」 없음 · 나머지 문장은 그대로', intro({ reviewDeadlineDays: 0 }) === OLD_INTRO.replace('기간 안에 편한 날 매장에 방문해', '오늘 안에 매장에 방문해'), intro({ reviewDeadlineDays: 0 }));
    t('★★★ 참여 안내(3일·5일·칸 없음·매장 정보 없음) = 종전 문장 글자 그대로', [{ reviewDeadlineDays: 3 }, { reviewDeadlineDays: 5 }, { reviewDeadlineDays: null }, {}, undefined, null].every(r => intro(r) === OLD_INTRO));
    const card = (b, joined = true) => { els.receiptBox = mkEl(); els.receiptBody = mkEl(); els.receiptTitle = mkEl(); els.holdLabel = mkEl(); els.holdCd = mkEl(); els.joinedFootNote = mkEl(); els.joinedCancelBtn = mkEl();
      sb.renderReceiptCard({ application: { id: 1, status: joined ? 'submitted' : 'applied' }, receiptSeat: { joined, receiptNo: 1, joinedDate: T0, place: { placeName: '가짜카페', placeAddress: '서울', placeUrl: '' }, ...b } }, {});
      return { html: els.receiptBody.innerHTML, label: els.holdLabel.textContent, cd: els.holdCd.textContent }; };
    const c0 = card({ reviewDeadline: T0, reviewDeadlineState: 'today', reviewDeadlineNotice: '오늘 마감', reviewSameDay: true });
    t('★★ 참여 후 카드(0일·당일): 띠 = 날짜 대신 「오늘까지」 · 본문 「오늘 안에 리뷰를 써서 제출해 주세요」 · 「~까지」 날짜 문장 없음', /오늘 안에[^<]*리뷰를 써서 제출해 주세요/.test(c0.html) && c0.cd === '오늘까지' && !/까지<\/div>|까지 </.test(c0.html.replace(/제출해 주세요/g, '')) && !c0.html.includes('날짜' + T0), c0);
    const c0o = card({ reviewDeadline: T0, reviewDeadlineState: 'overdue', reviewDeadlineNotice: '마감 지남', reviewSameDay: true });
    t('★★★ 참여 후 카드(0일·다음날): 「마감 지남」 표시 + 그래도 제출은 계속(리뷰 캡처 제출 버튼이 그대로 있다)', /마감 지남/.test(c0o.html + c0o.label) && /제출/.test(c0o.html) && /id="rcReviewBtn"/.test(c0o.html) && c0o.cd === '지남', c0o);
    t('★ 다음날 카드에는 「오늘 안에」가 남지 않는다(지난 기한과 앞뒤가 맞게)', !/오늘 안에/.test(c0o.html) && /매장에 방문/.test(c0o.html));
    const c3 = card({ reviewDeadline: ymdAdd(T0, 3), reviewDeadlineState: 'later', reviewDeadlineNotice: '' });
    t('★★★ 참여 후 카드(3일): 종전 그대로 — 「리뷰 마감 <날짜>까지」 문장 · 띠 날짜', c3.html.includes('리뷰 마감 <b>날짜' + ymdAdd(T0, 3) + '</b>까지') && c3.cd === '짧은' + ymdAdd(T0, 3) && c3.label === '리뷰 마감' && /리뷰 마감 전 편한 날/.test(c3.html), c3);
    t('★ 참여 후 카드(0일)도 「리뷰 캡처 제출」 입구가 있다(제출 안 막힘)', /onReceiptReviewSubmit\(\)/.test(c0.html));
  }

  // 5-2 작업표 — 칸 숨김 · 미제출 표시 · 3일 불변
  {
    const sb = { esc: s => String(s == null ? '' : s).replace(/</g, '&lt;'), STATE: { role: 'admin', wd: null }, _bcInsertCol: (c) => c, _pbInsertCol: (c) => c, _rlInsertCol: (c) => c, _FEE_DEPOSIT_COL: '__fd', _PURCHASE_QTY_COL: '__pq' };
    vm.createContext(sb);
    vm.runInContext([fnSlice(WD, 'function _gridSheetCols('), fnSlice(WD, 'function _bkOverdueCls('), fnSlice(WD, 'function _bkOverduePad('), fnSlice(WD, 'function _bkOverdueBar(')].join('\n'), sb);
    const H = ['번호', '참여일자', '상품', '영수증', '리뷰마감일', '수취인', '리뷰'];
    const keys = (wd) => sb._gridSheetCols(wd, H).map(c => c.key);
    t('★★★ 0일 작업(receiptSameDay): 「리뷰마감일」 칸을 그리지 않는다 · 다른 칸 순서 그대로', JSON.stringify(keys({ receiptSameDay: true })) === JSON.stringify(H.filter(h => h !== '리뷰마감일')), keys({ receiptSameDay: true }));
    t('★★★ 3일·5일 작업·옛 서버(키 없음): 칸 그대로(리뷰마감일 포함)', JSON.stringify(keys({})) === JSON.stringify(H) && JSON.stringify(keys(null)) === JSON.stringify(H) && JSON.stringify(keys({ bookingReviewOverdue: 2 })) === JSON.stringify(H));
    t('★ 0일 작업이 아니면 receiptSameDay 가 거짓·문자열이어도 칸을 숨기지 않는다(엄격 true 만)', keys({ receiptSameDay: 'true' }).includes('리뷰마감일') && keys({ receiptSameDay: false }).includes('리뷰마감일'));
    sb.STATE.wd = { receiptSameDay: true, bookingReviewOverdue: 1 };
    t('★★★ 0일 작업: 서버가 미제출로 표시한 줄 = 참여일자 칸에 미제출 모양(gbkover gbkunsub)', sb._bkOverdueCls({ bookingReviewOverdue: true }, '참여일자') === ' gbkover gbkunsub'
      && sb._bkOverdueCls({ bookingReviewOverdue: true }, '리뷰마감일') === '' && sb._bkOverdueCls({}, '참여일자') === '' && sb._bkOverdueCls(null, '참여일자') === '', sb._bkOverdueCls({ bookingReviewOverdue: true }, '참여일자'));
    t('  열 너비에 글자 자리(잘리지 않게)', sb._bkOverduePad({ bookingReviewOverdue: true }, '참여일자') > 40);
    const bar = sb._bkOverdueBar({ receiptSameDay: true, bookingReviewOverdue: 2 });
    t('★ 표 위 막대: 「리뷰 미제출 2명」(마감 지남 글자 아님)', /리뷰 미제출 <b>2<\/b>명/.test(bar) && !/마감 지남/.test(bar.replace(/title="[^"]*"/, '')), bar);
    sb.STATE.wd = { bookingReviewOverdue: 1 };
    t('★★★ 3일 작업은 종전: 리뷰마감일 칸에만 마감 지남 · 참여일자 칸 표시 없음 · 막대 「리뷰 마감 지남 N명」', sb._bkOverdueCls({ bookingReviewOverdue: true }, '리뷰마감일') === ' gbkover' && sb._bkOverdueCls({ bookingReviewOverdue: true }, '참여일자') === ''
      && /리뷰 마감 지남 <b>2<\/b>명/.test(sb._bkOverdueBar({ bookingReviewOverdue: 2 })));
    t('★ CSS: 미제출 글자는 CSS 로만(칸 값·복사·내려받기는 날짜 그대로) · 마감 지남 규칙은 그대로', /td\.gbkover::after\{content:'마감 지남'/.test(WD) && /td\.gbkover\.gbkunsub::after\{content:'미제출'/.test(WD));
    t('★ 엑셀 = 화면에 보이는 칸(STATE.gVCols)이라 0일 작업 엑셀에도 리뷰마감일 칸이 없다(참여일자와 같은 날이라 정보 손실 0)', /const cols=STATE\.gVCols\|\|\[\]/.test(WD.slice(WD.indexOf('function downloadWorkdeskXlsx('), WD.indexOf('function downloadWorkdeskXlsx(') + 300)));
  }

  // 5-3 공고 발행 폼 안내 카드 — 0 이 「|| 3」 으로 접히지 않는다
  {
    const sb = { e: s => String(s == null ? '' : s), _rfScheduleRow: () => '', _rcpEnabled: () => false };
    vm.createContext(sb);
    const body = fnSlice(RECRUIT, 'function _rfRenderReceiptCard(');
    vm.runInContext(body, sb);
    const render = (spec) => sb._rfRenderReceiptCard({ placeName: '가짜', placeAddress: '', placeUrl: '', total: 2, blockers: [], ...spec });
    const r0 = render({ reviewDeadlineDays: 0 }), r3 = render({ reviewDeadlineDays: 3 }), r5 = render({ reviewDeadlineDays: 5 }), rn = render({});
    t('★★ 발행 폼(0일): 「참여한 날 바로 제출」(참여한 날 + 3일 아님)', /참여한 날 바로 제출|참여 당일 제출/.test(r0) && !/참여한 날 \+ 3일/.test(r0), r0.slice(-400));
    t('★★★ 발행 폼(3일·5일·칸 없음=3): 종전 「참여한 날 + N일」', /참여한 날 \+ 3일/.test(r3) && /참여한 날 \+ 5일/.test(r5) && /참여한 날 \+ 3일/.test(rn));
  }
  t('★ 화면 사본: 0 을 먼저 따로 본다(「=== 0」) — 거짓 접기(`rc.reviewDeadlineDays ? …` 단독)가 없다', /rc\.reviewDeadlineDays === 0/.test(CAMPHSRC()) && /spec\.reviewDeadlineDays === 0/.test(RECRUIT) && !/\+ \(rc\.reviewDeadlineDays \?/.test(CAMPHSRC()), null);
}
function CAMPHSRC() { return F('campaign.html'); }

(async () => {
  console.log('\n▶ 영수증리뷰 참여 당일 제출 (결정 532)\n');
  contract();
  if (process.env.SD_SOFT === '1') { try { await flows(); } catch (e) { softFails.push('실제 처리기 흐름이 중간에 멈춤'); console.log('  ✗ 실제 처리기 흐름이 중간에 멈춤 :: ' + String(e && e.message).slice(0, 200)); } }
  else await flows();
  if (process.env.SD_SOFT === '1') { try { screens(); } catch (e) { softFails.push('화면 검사가 중간에 멈춤'); console.log('  ✗ 화면 검사가 중간에 멈춤 :: ' + String(e && e.message).slice(0, 300)); } }
  else screens();
  if (softFails.length) { console.log(`\n✗ ${softFails.length}개 실패 (soft) · ${pass}개 통과`); process.exit(1); }
  console.log(`\n✅ receiptSameDay: ${pass}개 통과\n`);
  process.exit(0);
})().catch(err => { console.error(err && err.stack ? err.stack : err); process.exit(1); });
