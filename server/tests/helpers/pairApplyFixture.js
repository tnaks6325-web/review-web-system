/**
 * pairApplyFixture.js — 함께 신청(결정 548) 시험 공용 재료(가짜 이름·가짜 계좌만).
 * 저장소 migrations 를 그대로 올린 DB(PGlite 또는 진짜 PostgreSQL)에 작업표·공고·리뷰어를 만든다.
 */
const fs = require('fs');
const path = require('path');

const SERVER = path.join(__dirname, '..', '..');

async function applyMigrations(exec) {
  const dir = path.join(SERVER, 'migrations');
  const strip = s => s.replace(/CREATE EXTENSION[^;]*;/gi, '').replace(/CREATE INDEX[^;]*gin_trgm_ops[^;]*;/gi, '');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    const sql = fs.readFileSync(path.join(dir, f), 'utf8');
    try { await exec(sql); } catch (e) {
      try { await exec(strip(sql)); } catch (e2) { if (/^261_/.test(f)) throw e2; }
    }
  }
}

/* PGlite 는 연결 하나짜리다 — connect() 도 같은 연결을 준다. log 를 주면 문장을 순서대로 쌓는다. */
async function openPglite() {
  const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
  const db = new PGlite();
  await applyMigrations(sql => db.exec(sql));
  const state = { log: null, fail: null };
  const query = async (sql, params) => {
    if (state.log) state.log.push(String(sql));
    if (state.fail && state.fail.test(String(sql))) await db.query('SELECT 1/0');
    const r = await db.query(String(sql), params || []);
    return { rows: r.rows, rowCount: r.affectedRows != null && r.affectedRows > 0 ? r.affectedRows : r.rows.length };
  };
  const pool = { query, connect: async () => ({ query, release() {}, on() {}, removeListener() {} }), on() {}, end: async () => {} };
  return { db, pool, state };
}

/* src/db/pool 을 시험용 풀로 바꿔 끼운다 — 서비스·라우트를 require 하기 전에 부른다. */
function usePool(pool) {
  const pp = require.resolve(path.join(SERVER, 'src', 'db', 'pool'));
  require.cache[pp] = { id: pp, filename: pp, loaded: true, exports: pool };
}

function seeder(q) {
  let phoneSeq = 20000000;
  let campSeq = 0;
  const mkTab = async (sheetId, tabName) => {
    await q(`INSERT INTO tab_configs (sheet_id, tab_name, tab_gid, sheetless, manager, display_name)
             VALUES ($1, $2, '1', TRUE, '만두', $2)`, [sheetId, tabName]);
    await q(`INSERT INTO raw_sheet_tabs (sheet_id, tab_gid, tab_name, detected_headers) VALUES ($1, '1', $2, $3::jsonb)`,
      [sheetId, tabName, JSON.stringify(['번호', '은행', '계좌번호', '예금주', '결제금액'])]);
  };
  const mkCampaign = async (over = {}) => {
    const n = ++campSeq;
    const id = over.id || `camp_pair_${n}`;
    const row = {
      title: `가짜 공고 ${n}`, status: 'active', participation_mode: true,
      linked_sheet_id: `wt_pair_${n}`, linked_tab_name: `가짜 작업 ${n}`, linked_tab_gid: '1',
      recruit_total: 100, daily_limit: 100, hold_ttl_min: 20, multi_account_mode: false,
      review_fee: 3000, transfer_bank: 'kbank', transfer_memo: '가짜', is_popular: false,
      skip_weekends: false, channel: '쿠팡',
      work_detail: { payAmount: 15000, productLines: '- 가짜상품 / 결제금액 15,000원' },
      ...over, id,
    };
    if (row.linked_tab_name && !over.noTab) await mkTab(row.linked_sheet_id, row.linked_tab_name);
    delete row.noTab;
    const cols = Object.keys(row);
    await q(`INSERT INTO recruit_campaigns (${cols.join(', ')}) VALUES (${cols.map((c, i) => `$${i + 1}${c === 'work_detail' ? '::jsonb' : ''}`).join(', ')})`,
      cols.map(c => (c === 'work_detail' ? JSON.stringify(row[c]) : row[c])));
    return row;
  };
  const mkOption = async (campaignId, optKey, payAmount, over = {}) => {
    const row = { campaign_id: campaignId, opt_key: optKey, pay_amount: payAmount, recruit_total: 100, daily_limit: 100, status: 'active', ...over };
    const cols = Object.keys(row);
    await q(`INSERT INTO campaign_options (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, cols.map(c => row[c]));
  };
  const mkReviewer = async (name = '가짜리뷰어', { subs = [], consent = true } = {}) => {
    const phone = '010' + (++phoneSeq);
    const { rows } = await q(
      `INSERT INTO reviewers (name, phone, status, consent, bank_name, bank_account, account_holder, sub_accounts, kakao_id, shopping_id, address, resident_num, income_type)
       VALUES ($1, $2, 'active', $3, '국민은행', $4, $1, $5::jsonb, 'fake-kakao', 'fake-shop', '서울 가짜구 가짜로 1', '000000-0000000', '사업소득')
       RETURNING id::text AS id, phone8`,
      [name, phone, consent, '1000' + phoneSeq, JSON.stringify(subs)]);
    return { id: rows[0].id, phone8: rows[0].phone8, phone, name, subs };
  };
  return { mkTab, mkCampaign, mkOption, mkReviewer };
}

const subAccount = (name, phone) => ({ name, phone, bankName: '국민은행', bankAccount: '2000' + phone.slice(-8), accountHolder: name,
  kakaoId: 'fake-kakao', shoppingId: 'fake-shop', address: '서울 가짜구 가짜로 2', residentNum: '000000-0000000', incomeType: '사업소득' });

const fakeRes = () => {
  const r = { statusCode: 200, body: null, headersSent: false, headers: {} };
  r.status = c => { r.statusCode = c; return r; };
  r.json = b => { r.body = b; r.headersSent = true; return r; };
  r.set = r.setHeader = (k, v) => { r.headers[String(k).toLowerCase()] = v; return r; };
  return r;
};

/* 라우터에 등록된 마지막 처리기(미들웨어는 호출부가 req 로 흉내 낸다). */
const handlerOf = (router, method, p) => {
  const layer = router.stack.find(x => x.route && x.route.path === p && x.route.methods[method]);
  return layer && layer.route.stack[layer.route.stack.length - 1].handle;
};
const routeIndex = (router, method, p) => router.stack.findIndex(x => x.route && x.route.path === p && x.route.methods[method]);

module.exports = { applyMigrations, openPglite, usePool, seeder, subAccount, fakeRes, handlerOf, routeIndex };
