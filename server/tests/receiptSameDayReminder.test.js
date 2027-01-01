'use strict';
/**
 * receiptSameDayReminder.test.js — 영수증리뷰 「참여 당일 제출」(0일 · 결정 532) 알림톡 회귀가드 (스키마·발송 규칙 변경 0)
 *
 * 무엇을 막나:
 *   0일 오더는 마감일 = 참여한 날이라 「마감 전날」(= 보내는 날)이 참여일보다 앞이다 → **자동 발송은 없어야 한다**
 *   (참여 당일 「리뷰가 아직 등록되지 않았습니다」를 보내지 않는다 — 결정 434 의 보수적 규칙 그대로). 새 자동 발송을 만들지 않는다.
 *   담당자 수동 발송은 마감일(= 참여한 날)부터 + 7일 끝까지 보낼 수 있다(「마감 전날」 앞당김 금지는 그대로).
 *   3일 이상 오더의 자동·수동 규칙은 그대로(대조군).
 * 어떻게: PGlite(저장소 migrations 그대로) + 실제 reviewReminder 서비스(가짜 공급자 — 실제 발송 0 · fetch 막음) + 시계 주입.
 * 실행: node tests/receiptSameDayReminder.test.js   (RED 전부 보기: DL_SOFT=1)
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let PGlite;
try { ({ PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite')); } catch (_) { console.log('⏭ PGlite 없음 — 건너뜀'); process.exit(0); }

for (const k of ['DATABASE_PUBLIC_URL']) delete process.env[k];
process.env.DATABASE_URL = 'postgres://u:***@127.0.0.1:1/none';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-receipt-day-before-secret';
Object.assign(process.env, {
  SOLAPI_API_KEY: 'test-key', SOLAPI_API_SECRET: 'test-secret', SOLAPI_PF_ID: 'test-pf', SOLAPI_SENDER_NUMBER: '0212345678',
  SOLAPI_REVIEW_TEMPLATE_ID_1: 'tpl-1', SOLAPI_REVIEW_TEMPLATE_ID_2: 'tpl-2', SOLAPI_REVIEW_TEMPLATE_ID_3: 'tpl-3',
  REVIEW_REMINDER_ENABLED: '1', REVIEW_REMINDER_DAILY_CAP: '500', REVIEW_REMINDER_CYCLE_LIMIT: '40',
});
delete process.env.REVIEW_REMINDER_SCHEDULE_DAYS;
globalThis.fetch = async () => { throw new Error('외부 호출 금지(테스트)'); };

const SERVER = path.resolve(__dirname, '..');
const SRC = p => require(path.join(SERVER, 'src', p));

let pass = 0;
const softFails = [];
const t = (name, cond, extra) => {
  if (!cond && process.env.DL_SOFT === '1') { softFails.push(name); console.log('  ✗ ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 400) : '')); return; }
  assert.ok(cond, name + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 1200) : ''));
  pass++; console.log('  ✓ ' + name);
};

const { logger } = SRC('utils/logger');
const warns = [];
logger.warn = (m) => warns.push(String(m));
logger.info = () => {};

const DAY = 86400000;
const NOW = Date.now();
const kstYmd = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
const TODAY = kstYmd(NOW);
const ymdAdd = (ymd, n) => { const [y, m, d] = ymd.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const V = (n) => ymdAdd(TODAY, n);
const dayStart = (ymd) => new Date(ymd + 'T00:00:00+09:00').getTime();
const dayEnd = (ymd) => new Date(ymd + 'T23:59:59.999+09:00').getTime();
const dotted = (ymd) => ymd.replace(/-/g, '.');
const ago = (d) => new Date(NOW - d * DAY).toISOString();

async function openDb() {
  const db = new PGlite();
  const dir = path.join(SERVER, 'migrations');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    try { await db.exec(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { /* PGlite 에 없는 확장을 쓰는 몇 파일 — 이 시험의 표와 무관 */ }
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

let phoneSeq = 30000000;
let poolSeq = 1;
const ROWS = {};
/** 한 줄 = 리뷰 색인 + 주문(참여 확정 장부) [+ 영수증 줄(참여일·마감일)] [+ 알림 상태]. */
async function addRow(q, key, { tab, row, subDays, joined, deadline, receipt = true, poolStatus = 'open', state }) {
  const phone8 = String(phoneSeq++);
  const ri = (await q(`INSERT INTO review_index (reviewer_name, sheet_id, tab_name, row_index, is_submitted, submit_col, row_json, phone8, product_name)
           VALUES ($1, 'S', $2, $3, FALSE, '리뷰', '{"리뷰":""}'::jsonb, $4, '가짜카페') RETURNING id`, ['리뷰어' + key, tab, row, phone8])).rows[0].id;
  const os = (await q(`INSERT INTO order_submissions (sheet_id, tab_name, sheet_row, phone, submitted_at) VALUES ('S', $1, $2, $3, $4) RETURNING id`,
    [tab, row, '010' + phone8, ago(subDays)])).rows[0].id;
  if (receipt) {
    const n = poolSeq++;
    await q(`INSERT INTO receipt_pool (work_order_id, sheet_id, tab_name, seq, pool_seq, file_id, status, joined_date, review_deadline)
             VALUES ('wo_rc', 'S', $1, $2, $3, $4, $5, $6::date, $7::date)`, [tab, row, n, 'fake_rc_' + n, poolStatus, joined || null, deadline || null]);
  }
  if (state) {
    await q(`INSERT INTO review_reminder_states (order_submission_id, review_index_id, sheet_id, tab_name, row_index, reviewer_name, phone8, product_name,
               review_deadline_at, reminder_count, last_reminded_at) VALUES ($1,$2,'S',$3,$4,$5,$6,'가짜카페',NOW(),$7,$8)`,
    [os, ri, tab, row, '리뷰어' + key, phone8, state.count, state.lastAgoH == null ? null : new Date(NOW - state.lastAgoH * 3600000).toISOString()]);
  }
  ROWS[key] = { tab, row, phone8, phone: '010' + phone8, joined, deadline, os };
}

(async () => {
  const db = await openDb();
  const pool = poolOf(db);
  const q = pool.query;
  const realPool = SRC('db/pool');
  realPool.query = q; realPool.connect = pool.connect;
  const plan = SRC('utils/reviewReminderPlan');

  await q(`INSERT INTO tab_configs (sheet_id, tab_name, work_kind) VALUES ('S','영수증탭','receipt')`);
  await addRow(q, 'z1', { tab: '영수증탭', row: 1, subDays: 0.2, joined: TODAY, deadline: TODAY });          // 0일 · 오늘 참여(마감 = 오늘)
  await addRow(q, 'z2', { tab: '영수증탭', row: 2, subDays: 1, joined: V(-1), deadline: V(-1) });            // 0일 · 어제 참여(마감 지남 1일)
  await addRow(q, 'z3', { tab: '영수증탭', row: 3, subDays: 7, joined: V(-7), deadline: V(-7) });            // 0일 · 7일 전(수동 마지막 날 안)
  await addRow(q, 'z4', { tab: '영수증탭', row: 4, subDays: 9, joined: V(-9), deadline: V(-9) });            // 0일 · 9일 전(수동도 기간 지남)
  await addRow(q, 'c3', { tab: '영수증탭', row: 5, subDays: 2, joined: V(-2), deadline: V(1) });             // 대조군: 3일 오더 · 내일 마감 → 오늘이 보내는 날 → 자동 1회
  const keyOf = x => Object.keys(ROWS).find(k => ROWS[k].tab === (x.tabName || (x.row && x.row.tabName)) && ROWS[k].row === Number(x.rowIndex != null ? x.rowIndex : x.row.rowIndex));
  const reminder = SRC('services/reviewReminder.service');
  const sent = [];
  const provider = {
    async sendReviewAlimTalk(m) { sent.push(m); return { accepted: true, messageId: 'msg-' + sent.length, groupId: 'g', statusCode: '2000', reason: '' }; },
    async getMessageStatus() { return { complete: true, success: true, statusCode: '4000', reason: '', dateReceived: new Date(NOW) }; },
  };
  const svc = reminder.createReviewReminderService({ db: pool, provider });
  const config = reminder.getReviewReminderConfig();
  const now = new Date(NOW);

  console.log('\n[0] 규칙 파일은 그대로 — 새 자동 발송을 만들지 않았다');
  const R = plan.PLAN_RULES.day_before_deadline_once;
  t('★ 영수증 방식 = 마감 전날 한 번 · 1차만 · 수동 +7일 · 참여일 이하면 자동 쉼(종전 값 그대로)', plan.reminderPlanOfKind('receipt') === 'day_before_deadline_once' && R.sendOffsetDays === 1 && R.maxSends === 1 && R.manualLateDays === 7 && R.autoAfterStartDay === true);
  const planSrc = fs.readFileSync(path.join(SERVER, 'src/utils/reviewReminderPlan.js'), 'utf8');
  t('★ 알림 계획 파일에 0일 전용 분기가 없다(같은 규칙이 0 을 자연히 처리)', !/reviewSameDay|sameDay|deadline_days\s*===\s*0/.test(planSrc));

  console.log('\n[1] 자동(dry-run) — 0일 줄은 한 통도 자동 대상이 아니다');
  const dry = await svc.run({ dryRun: true, now, limit: 500 });
  const due = dry.items.map(keyOf).filter(Boolean).sort();
  t('★★★ 자동 대상 = 대조군 c3 하나뿐 · z1~z4(0일) 0건', JSON.stringify(due) === JSON.stringify(['c3']), { due, skipped: dry.skipped });
  const cand = await svc.loadCandidates(Math.max(config.cycleLimit * 4, 100), config);
  t('★★ 후보 SQL 에도 0일 줄(z1~z4)이 없다(후보 상한을 먹지 않는다)', !cand.map(keyOf).some(k => ['z1', 'z2', 'z3', 'z4'].includes(k)), cand.map(keyOf));
  const n0 = sent.length;
  await svc.run({ dryRun: false, now: new Date(NOW + 1000) });
  t('★★★ 실제 자동 실행: 0일 줄에 알림톡이 한 통도 나가지 않는다 · 대조군은 한 통', !sent.some(m => ['z1', 'z2', 'z3', 'z4'].some(k => ROWS[k].phone === m.to)) && sent.slice(n0).filter(m => m.to === ROWS.c3.phone).length === 1, sent.map(m => m.to));

  console.log('\n[2] 시계 주입 — 어느 시각에도 자동으로 안 나간다(참여 당일 · 다음날 · 며칠 뒤)');
  const load1 = async (key) => (await svc.loadCandidates(10, config, { sheetId: 'S', tabName: ROWS[key].tab, rowIndexes: [ROWS[key].row] }))[0];
  const at = (row, ms, extra) => reminder._summarizePreview([{ ...row, ...(extra || {}) }], new Date(ms), config)[0];
  const z1 = await load1('z1');
  t('z1 줄을 읽었다 · 마감일 = 참여일 = 오늘', !!z1 && z1.planDeadline === TODAY && z1.planStart === TODAY, z1);
  let anyAuto = false;
  for (const ms of [dayStart(V(-1)), dayStart(TODAY), NOW, dayEnd(TODAY), dayStart(V(1)), dayStart(V(3)), dayEnd(V(7))]) {
    if (at(z1, ms).reason === null) anyAuto = true;
  }
  t('★★★ 어떤 시각에도 자동 사유가 「보냄」(null)이 아니다(0일 줄 = 자동 없음)', !anyAuto);
  const reasons = [dayStart(V(-1)), NOW, dayStart(V(1)), dayEnd(V(7))].map(ms => at(z1, ms).reason);
  t('★ 사유 = 보내는 날(마감 전날 = 참여 전날)이 이미 지났다/참여일 이하다 — 자동 안 보냄(receipt_*)', reasons.every(r => /^(receipt_(send_day_passed|send_day_is_join_day|schedule_passed|before_send_day)|visit_not_yet)$/.test(String(r))), reasons);

  console.log('\n[3] 담당자 수동 — 마감일(= 참여한 날)부터 + 7일 끝까지');
  const mp = await svc.manualPreview({ sheetId: 'S', tabName: '영수증탭', rowIndexes: [1, 2, 3, 4], now });
  const m = k => mp.byRow.get(ROWS[k].row);
  t('★★ z1(오늘 참여) = 수동 가능 · 1차 · #{제출기한} = 오늘(참여일)', m('z1') && m('z1').ok && m('z1').reminderNo === 1 && m('z1').deadline === dotted(TODAY), m('z1'));
  t('★★ z2(어제 참여) = 수동 가능', m('z2') && m('z2').ok && m('z2').deadline === dotted(V(-1)), m('z2'));
  t('★ z3(마감 + 7일째) = 수동 가능(마지막 날)', m('z3') && m('z3').ok, m('z3'));
  t('★★ z4(마감 + 9일) = 수동 막힘 · 문자 안내(기간 지남)', m('z4') && !m('z4').ok && /문자/.test(m('z4').reason), m('z4'));
  const nS = sent.length;
  const sm = await svc.sendManual({ sheetId: 'S', tabName: '영수증탭', rowIndexes: [1], now });
  t('★★ 수동 발송 z1 = 한 통 · 변수 #{제출기한} = 참여한 날(마감일)', sm.results[0] && sm.results[0].sent && sent.length === nS + 1 && sent[nS].variables['#{제출기한}'] === dotted(TODAY), sm.results);
  const sm2 = await svc.sendManual({ sheetId: 'S', tabName: '영수증탭', rowIndexes: [1], now: new Date(NOW + 60000) });
  t('★ 같은 줄을 다시 눌러도 두 번째는 안 나간다(한 번만)', sm2.results[0] && !sm2.results[0].sent && sent.length === nS + 1, sm2.results);

  if (softFails.length) { console.log(`\n✗ ${softFails.length} failed (soft)`); process.exit(1); }
  console.log(`\n✅ receiptSameDayReminder: ${pass}개 통과\n`);
  process.exit(0);
})().catch(err => { console.error(err && err.stack ? err.stack : err); process.exit(1); });
