/**
 * receiptSwapFixture.js — 영수증 [다른 영수증으로 바꾸기] 시험 공용 준비물(결정 531).
 *   영수증 공고 한 벌(오더 · 영수증 N장 · 작업표 · 공고 · 옵션)과 가짜 리뷰어를 만든다. 가짜 이름·가짜 파일 번호만 쓴다 — 운영 DB·드라이브에 닿지 않는다.
 *   PGlite(receiptSwap.test.js)와 실제 PostgreSQL(receiptSwapNativePg.test.js)이 같이 쓴다.
 */
'use strict';

const TEMPLATE = { core: ['번호', '구매일자', '주문번호', '수취인', 'id', '연락처', '주소', '은행', '계좌번호', '예금주', '결제금액', '리뷰', '입금', '비고'] };
const DAY = 86400000;
const kstYmd = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);

let _set = 0, _file = 0, _person = 0;

/** 시험 안에서 만든 파일 번호 모양(가짜) — 응답·주소에 이 글자가 나오면 안 된다. */
const FILE_RE = /fake_rswap_/;
const FID = n => `fake_rswap_${String(n).padStart(5, '0')}_abcdefghijk`;

/**
 * 영수증 공고 한 벌.
 * @param {object} d  { q, rp, acc }  — q(sql, params) · receiptPool.service · sheetlessAccept.service
 * @param {object} o  { n: 영수증 장수, schedule: [{date,count}]|undefined, tag }
 */
async function makeSet({ q, rp, acc }, { n = 5, schedule, tag = '' } = {}) {
  _set++;
  const tab = `12월 가짜카페 영수증바꾸기 ${_set}${tag}`, wo = `wo_rswap_${_set}`, camp = `camp_rswap_${_set}`, opt = `가짜카페 바꾸기점 ${_set}`;
  const receipts = Array.from({ length: n }, () => ({ file_id: FID(++_file) }));
  const po = JSON.stringify([{ name: opt, url: 'https://map.naver.com/p/entry/place/0000001', option_schema_version: 2, product_mode: 'none',
    base: { pay: 0, count: n, daily: 0, review_type_mix: [] }, options: [],
    receipt: { review_deadline_days: 3, place_address: '서울 가짜구 가짜로 2', receipts, ...(schedule ? { schedule } : {}) } }]);
  await q(`INSERT INTO app_settings (key, value) VALUES ('worktable_template', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(TEMPLATE)]);
  await q(`INSERT INTO work_orders (id, title, work_kind, workboard_schema_version, recruit_count, review_fee, pay_amount, product_options_json, status)
           VALUES ($1, $2, 'receipt', 2, $3, 5000, 0, $4, 'published')`, [wo, tab, n, po]);
  for (const r of receipts) await rp.registerReceiptUpload(r.file_id, { source: 'upload:intranet', mimeType: 'image/jpeg' });
  const made = await acc.createSheetlessWorktable({ workOrder: { id: wo, title: tab, work_kind: 'receipt', workboard_schema_version: 2, recruit_count: n, review_fee: 5000, pay_amount: 0, start_date: null, product_options_json: po }, tabName: tab, by: 'test' });
  await q(`INSERT INTO tab_configs (sheet_id, tab_name, tab_gid, work_kind, sheetless, workboard_schema_version) VALUES ($1, $2, $3, 'receipt', TRUE, 2)`, [made.sheetId, tab, made.gid]);
  await made.persist();
  await q(`INSERT INTO recruit_campaigns (id, title, status, participation_mode, linked_sheet_id, linked_tab_name, linked_tab_gid, work_kind,
             recruit_total, daily_limit, hold_ttl_min, multi_account_mode, review_fee)
           VALUES ($1, $2, 'active', TRUE, $3, $4, $5, 'receipt', $6, $6, 20, FALSE, 5000)`, [camp, opt, made.sheetId, tab, made.gid, n]);
  await q(`INSERT INTO campaign_options (campaign_id, opt_key, product_name, unit_kind, pay_amount, recruit_total, daily_limit, status, sort_order)
           VALUES ($1, $2, $2, 'product', 0, $3, 0, 'active', 0)`, [camp, opt, n]);
  return { tab, wo, camp, opt, sheetId: made.sheetId, gid: made.gid, fileIds: receipts.map(r => r.file_id) };
}

/** 가짜 리뷰어 한 명 + 세션 머리말. */
async function makePerson({ q, rs }) {
  _person++;
  const name = '가짜바꾸기' + _person, ph = '0103' + String(_person).padStart(7, '0'), p8 = ph.slice(-8);
  const id = (await q(`INSERT INTO reviewers (name, phone, bank_name, bank_account, account_holder, address) VALUES ($1, $2, '가짜은행', $3, $1, '서울 가짜구') RETURNING id`, [name, ph, '000-' + p8])).rows[0].id;
  return { name, phone: ph, p8, id, H: { 'x-reviewer-token': rs.issueReviewerSession({ ownerReviewerId: id, loginName: name, loginPhone8: p8 }) } };
}

module.exports = { makeSet, makePerson, FID, FILE_RE, TEMPLATE, DAY, kstYmd };
