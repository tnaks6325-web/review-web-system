'use strict';
/**
 * workDeployNotify.test.js — 체험단 투입 완료 알림톡 회귀가드 (결정 484 · migration 242)
 *   실행: node tests/workDeployNotify.test.js   (PGlite + 저장소 migrations + 흉내 공급자 · 실제 서비스/라우트)
 *
 *   [A] 판정(judgeTabDay) — 전원 구매 / 한 명 빠짐 / 오늘 줄 0 / 취소+보충 / 예약 전원·일부 / Q&A·영수증·블로그 제외 / 업체 연결 없음
 *   [B] 자동 점검 — 한 번만(두 번·동시) / 스위치 꺼짐 = 공급자 0 / 번호·꺼짐·열쇠 없음 = 호출 0 + 건너뜀 / 건너뜀은 조건이 갖춰지면 다시 / 결과 모름·실패는 다시 안 보냄
 *   [C] 시험 발송 라우트 — 권한(직원·광고주 403) · 템플릿 없음 · 자동 한 번 자리를 쓰지 않음
 *   [D] 설정 저장 — 번호 검증 · 정산 노출 칸 불변
 *   [E] 지키는 규율(소스 정적 점검) — 선점이 공급자 호출보다 앞 · 스위치 · 장부 분류
 */
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');

const SERVER = path.join(__dirname, '..');
let passed = 0;
const ok = async (name, f) => { await f(); passed++; console.log('  ✓ ' + name); };

const KST_NOW = new Date('2026-12-14T01:00:00Z');   // KST 2026-12-14 10:00
const TODAY = '2026-12-14';
const DATE_LABEL = '12 / 14 (월)', OTHER_LABEL = '12 / 13 (일)';
const TPL = 'KA01TP-TEST-ID';

(async () => {
  const db = new PGlite();
  for (const f of fs.readdirSync(path.join(SERVER, 'migrations')).filter(n => n.endsWith('.sql')).sort()) {
    try { await db.exec(fs.readFileSync(path.join(SERVER, 'migrations', f), 'utf8')); } catch (_) { /* 확장 의존 표는 건너뛴다 */ }
  }
  const pool = {
    query: async (sql, params) => { const r = await db.query(sql, params || []); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; },
  };
  /* 풀 흉내 connect — pg_advisory_xact_lock(hashtext(키)) 를 같은 키끼리 줄 세워 흉내낸다(COMMIT·ROLLBACK·release 에서 풀림). BEGIN/COMMIT 은 자동 커밋으로 통과. */
  const lockQ = new Map(); let lockCalls = 0;
  pool.connect = async () => {
    const held = [];
    const rel = () => { while (held.length) held.pop()(); };
    return {
      query: async (sql, params) => {
        if (/^\s*(BEGIN|COMMIT|ROLLBACK)\s*$/i.test(sql)) { if (!/BEGIN/i.test(sql)) rel(); return { rows: [] }; }
        if (/pg_advisory_xact_lock\(hashtext\(\$1\)\)/.test(sql)) {
          lockCalls++; const key = String(params[0]);
          const prev = lockQ.get(key) || Promise.resolve();
          let done; const mine = new Promise(r => { done = r; });
          lockQ.set(key, prev.then(() => mine));
          await prev; held.push(done); return { rows: [] };
        }
        return pool.query(sql, params);
      },
      release: rel,
    };
  };
  require('../src/services/workDeployNotify.service').__setPoolForTest(pool);
  require('../src/services/trackB.service').__setPoolForTest(pool);
  const svc = require('../src/services/workDeployNotify.service');
  const q = (sql, p) => pool.query(sql, p);

  /* 흉내 공급자 — 호출을 센다. mode 로 결과를 바꾼다. */
  const provider = {
    calls: [], mode: 'ok', delay: 0,
    async sendTemplateAlimTalk(args) {
      this.calls.push(args);
      if (this.delay) await new Promise(r => setTimeout(r, this.delay));
      if (this.mode === 'timeout') { const e = new Error('SOLAPI_REQUEST_TIMEOUT'); e.code = 'SOLAPI_REQUEST_TIMEOUT'; throw e; }
      if (this.mode === 'http') { const e = new Error('SOLAPI_HTTP_400:bad'); e.status = 400; e.code = 'X'; throw e; }
      if (this.mode === 'reject') return { accepted: false, statusCode: '3000', reason: 'rejected' };
      return { accepted: true, messageId: 'M' + this.calls.length, statusCode: '2000', templateId: args.templateId };
    },
  };
  svc.__setProviderForTest(provider);
  const reset = () => { provider.calls.length = 0; provider.mode = 'ok'; provider.delay = 0; };

  /* ── 씨앗 데이터 ─────────────────────────────────────────── */
  let n = 0;
  async function mkWork({ adv = 'ADV1', title, kind = '', rows = [], closed = false, gid, link = true } = {}) {
    n++;
    const sheetId = 'SH' + n, tabName = title || ('작업' + n), tabGid = gid || ('G' + n);
    await q(`INSERT INTO raw_sheet_tabs (sheet_id, tab_gid, tab_name) VALUES ($1,$2,$3)`, [sheetId, tabGid, tabName]);
    await q(`INSERT INTO tab_configs (sheet_id, tab_name, work_kind, is_closed, display_name) VALUES ($1,$2,$3,$4,$5)`, [sheetId, tabName, kind, closed, tabName + ' 표시명']);
    if (link) await q(`INSERT INTO advertiser_campaigns (advertiser_id, sheet_id, tab_gid) VALUES ($1,$2,$3)`, [adv, sheetId, tabGid]);
    let seq = 0;
    for (const r of rows) {
      seq++;
      await q(`INSERT INTO campaign_participants (sheet_id, tab_name, seq, row_json, reviewer_name, recipient_name, phone8, deleted_at, active)
               VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9)`,
        [sheetId, tabName, seq, JSON.stringify({ '구매일자': r.date || DATE_LABEL }), r.name || '', r.rec || '', r.phone || '', r.deleted ? new Date() : null, r.active !== false]);
    }
    return { sheetId, tabName };
  }
  const filled = (extra = {}) => ({ name: '구매자', rec: '수취인', phone: '12345678', ...extra });
  const empty = (extra = {}) => ({ ...extra });

  await q(`INSERT INTO recruit_campaigns (id, title) VALUES ('C1','공고')`);
  await q(`INSERT INTO advertisers (id, name) VALUES ('ADV1','업체1'),('ADV2','업체2'),('ADV3','업체3')`);
  await q(`INSERT INTO trackb_advertiser_links (advertiser_id, token, active) VALUES ('ADV1','TOKEN-ADV1',TRUE),('ADV2','TOKEN-ADV2',FALSE)`);
  await svc.saveSettings({ advertiserId: 'ADV1', enabled: true, phone: '010-1234-5678', by: 'tester' });

  /* ══ A. 판정 ═══════════════════════════════════════════════ */
  console.log('\n── A. 판정 ──');
  const J = w => svc.judgeTabDay(pool, { ...w, day: TODAY });

  await ok('오늘 줄이 모두 구매 완료면 완료(일반 리뷰)', async () => {
    const w = await mkWork({ rows: [filled(), filled(), filled({ date: OTHER_LABEL })] });
    const r = await J(w);
    assert.equal(r.complete, true); assert.equal(r.kind, 'review'); assert.equal(r.total, 2); assert.equal(r.done, 2);
  });
  await ok('한 줄이라도 비어 있으면 완료 아님', async () => {
    const w = await mkWork({ rows: [filled(), empty(), filled()] });
    const r = await J(w);
    assert.equal(r.complete, false); assert.equal(r.reason, 'not_all_filled'); assert.equal(r.done, 2); assert.equal(r.total, 3);
  });
  await ok('오늘 날짜 줄이 하나도 없으면 완료 아님(지난 날만 찬 작업)', async () => {
    const w = await mkWork({ rows: [filled({ date: OTHER_LABEL }), filled({ date: OTHER_LABEL })] });
    const r = await J(w);
    assert.equal(r.complete, false); assert.equal(r.reason, 'no_rows_today');
  });
  await ok('줄 자체가 없는 작업 · 날짜 칸이 없는 작업 = 완료 아님', async () => {
    assert.equal((await J(await mkWork({ rows: [] }))).complete, false);
    const w = await mkWork({ rows: [filled()] });
    await q(`UPDATE campaign_participants SET row_json='{"메모":"x"}'::jsonb WHERE sheet_id=$1`, [w.sheetId]);
    const r = await J(w); assert.equal(r.complete, false); assert.equal(r.reason, 'no_date_column');
  });
  await ok('취소된 줄(지워짐)은 세지 않고, 보충된 빈 줄이 채워져야 완료', async () => {
    const w = await mkWork({ rows: [filled(), filled({ deleted: true }), empty()] });   // 지운 줄 + 같은 날 보충 빈 줄
    assert.equal((await J(w)).complete, false);
    await q(`UPDATE campaign_participants SET reviewer_name='새구매자' WHERE sheet_id=$1 AND seq=3`, [w.sheetId]);
    const r = await J(w); assert.equal(r.complete, true); assert.equal(r.total, 2);
  });
  await ok('비활성(active=false) 줄은 세지 않는다', async () => {
    const w = await mkWork({ rows: [filled(), empty({ active: false })] });
    assert.equal((await J(w)).complete, true);
  });
  await ok('공백만 있는 칸은 빈 칸', async () => {
    const w = await mkWork({ rows: [filled(), { name: '  ', rec: ' ', phone: '' }] });
    assert.equal((await J(w)).complete, false);
  });
  await ok('닫힌 작업 · 설정이 없는 탭 · 블로그 = 완료 아님', async () => {
    assert.equal((await J(await mkWork({ rows: [filled()], closed: true }))).reason, 'tab_closed');
    assert.equal((await J({ sheetId: 'NOPE', tabName: 'x' })).reason, 'no_tab_config');
    const b = await J(await mkWork({ rows: [filled()], kind: 'blog' }));
    assert.equal(b.complete, false); assert.equal(b.reason, 'kind_excluded');
  });
  await ok('Q&A 탭은 제외', async () => {
    const w = await mkWork({ rows: [filled()], kind: 'qna' });
    await q(`INSERT INTO qna_slots (work_order_id, sheet_id, tab_name, unit_key, unit_seq, slot_date) VALUES ('WO',$1,$2,'u',1,$3::date)`, [w.sheetId, w.tabName, TODAY]);
    const r = await J(w); assert.equal(r.complete, false); assert.equal(r.kind, 'qna');
  });
  await ok('영수증리뷰 탭은 제외', async () => {
    const w = await mkWork({ rows: [filled()] });
    await q(`INSERT INTO receipt_pool (work_order_id, sheet_id, tab_name, pool_seq, file_id) VALUES ('WO',$1,$2,1,'F')`, [w.sheetId, w.tabName]);
    const r = await J(w); assert.equal(r.complete, false); assert.equal(r.kind, 'receipt');
  });
  async function mkBooking(slots) {   // slots: [{date, status, reserved}]
    const w = await mkWork({ kind: 'booking', rows: [] });
    let i = 0;
    for (const s of slots) {
      i++;
      const { rows } = await q(`INSERT INTO booking_slots (work_order_id, sheet_id, tab_name, slot_date, date_seq, status) VALUES ('WO',$1,$2,$3::date,$4,$5) RETURNING id`,
        [w.sheetId, w.tabName, s.date || TODAY, i, s.status || 'open']);
      if (s.reserved) {
        await q(`INSERT INTO campaign_applications (campaign_id, applicant_name, status, submitted_at, booking_slot_id) VALUES ('C1','예약자','submitted',NOW(),$1)`, [rows[0].id]);
      }
      if (s.held) {
        await q(`INSERT INTO campaign_applications (campaign_id, applicant_name, status, expires_at, booking_slot_id) VALUES ('C1','신청중','applied',NOW() + INTERVAL '1 hour',$1)`, [rows[0].id]);
      }
    }
    return w;
  }
  await ok('예약리뷰 — 오늘 자리가 전부 예약 완료면 완료', async () => {
    const w = await mkBooking([{ reserved: true }, { reserved: true }, { date: '2026-12-20' }]);   // 다른 날 빈 자리는 무관
    const r = await J(w); assert.equal(r.complete, true); assert.equal(r.kind, 'booking'); assert.equal(r.total, 2);
  });
  await ok('예약리뷰 — 하나라도 비었거나 신청 중(제출 전)이면 완료 아님', async () => {
    assert.equal((await J(await mkBooking([{ reserved: true }, {}]))).complete, false);
    assert.equal((await J(await mkBooking([{ reserved: true }, { held: true }]))).complete, false);
  });
  await ok('예약리뷰 — 취소된 자리는 세지 않고, 오늘 자리가 없으면 완료 아님', async () => {
    assert.equal((await J(await mkBooking([{ reserved: true }, { status: 'cancelled' }]))).complete, true);
    assert.equal((await J(await mkBooking([{ date: '2026-12-20' }]))).complete, false);
    assert.equal((await J(await mkBooking([{ reserved: true, status: 'weird' }]))).complete, false);   // 모르는 자리 상태 = 완료 아님
  });
  await ok('판정 중 오류 = 완료 아님(던지지 않음)', async () => {
    const r = await svc.judgeTabDay({ query: async () => { throw new Error('boom'); } }, { sheetId: 'S', tabName: 'T', day: TODAY });
    assert.equal(r.complete, false); assert.equal(r.reason, 'error');
  });

  /* ══ B. 자동 점검 ══════════════════════════════════════════ */
  console.log('\n── B. 자동 점검 ──');
  const ledger = async () => (await q(`SELECT * FROM trackb_deploy_notify_sends WHERE kind='auto' ORDER BY id`)).rows;
  async function fresh() { await q(`DELETE FROM trackb_deploy_notify_sends`); await q(`DELETE FROM advertiser_campaigns`); reset(); }

  await ok('스위치 꺼짐 = 공급자 호출 0 · 장부 쓰기 0', async () => {
    await fresh(); await mkWork({ rows: [filled()] });
    delete process.env.WORK_DEPLOY_NOTIFY_ENABLED; process.env.WORK_DEPLOY_TEMPLATE_ID = TPL;
    const r = await svc.runSweep({ now: KST_NOW });
    assert.equal(r.skipped, 'disabled'); assert.equal(provider.calls.length, 0); assert.equal((await ledger()).length, 0);
    process.env.WORK_DEPLOY_NOTIFY_ENABLED = '0';
    await svc.runSweep({ now: KST_NOW }); assert.equal(provider.calls.length, 0);
  });
  process.env.WORK_DEPLOY_NOTIFY_ENABLED = '1';

  await ok('템플릿 번호가 없으면 아무것도 보내지 않고 장부도 안 남긴다(그날 자리를 태우지 않음)', async () => {
    await fresh(); await mkWork({ rows: [filled()] });
    delete process.env.WORK_DEPLOY_TEMPLATE_ID;
    const r = await svc.runSweep({ now: KST_NOW });
    assert.equal(r.skipped, 'no_template'); assert.equal(provider.calls.length, 0); assert.equal((await ledger()).length, 0);
    process.env.WORK_DEPLOY_TEMPLATE_ID = TPL;
  });

  await ok('완료된 작업에 한 번 보낸다 — 변수 3개 · 번호 · 템플릿 · 장부 accepted', async () => {
    await fresh(); const w = await mkWork({ title: '테스트 작업(쿠팡)', rows: [filled(), filled()] });
    const r = await svc.runSweep({ now: KST_NOW });
    assert.equal(r.accepted, 1); assert.equal(provider.calls.length, 1);
    const c = provider.calls[0];
    assert.equal(c.to, '01012345678'); assert.equal(c.templateId, TPL);
    assert.deepEqual(Object.keys(c.variables), ['#{작업명}', '#{오늘날짜}', '#{업체접속코드}']);
    assert.equal(c.variables['#{작업명}'], '테스트 작업(쿠팡) 표시명'); assert.equal(c.variables['#{오늘날짜}'], '2026년 12월 14일'); assert.equal(c.variables['#{업체접속코드}'], 'TOKEN-ADV1');
    const l = await ledger(); assert.equal(l.length, 1); assert.equal(l[0].state, 'accepted'); assert.equal(l[0].phone_masked, '010-****-5678'); assert.ok(!JSON.stringify(l[0]).includes('1234'));
    assert.equal(l[0].sheet_id, w.sheetId);
  });
  await ok('같은 날 다시 점검해도 다시 안 보낸다', async () => {
    await svc.runSweep({ now: KST_NOW }); await svc.runSweep({ now: new Date(KST_NOW.getTime() + 3600e3) });
    assert.equal(provider.calls.length, 1);
  });
  await ok('동시에 두 점검이 겹쳐도 한 번만 보낸다', async () => {
    await fresh(); await mkWork({ rows: [filled()] }); provider.delay = 30;
    const [a, b, c] = await Promise.all([svc.runSweep({ now: KST_NOW }), svc.runSweep({ now: KST_NOW }), svc.runSweep({ now: KST_NOW })]);
    assert.equal(provider.calls.length, 1, JSON.stringify([a, b, c])); assert.equal((await ledger()).length, 1);
  });
  await ok('다음 날은 새로 한 번 더(날짜별 한 번)', async () => {
    await q(`UPDATE campaign_participants SET row_json = jsonb_set(row_json,'{구매일자}','"12 / 15 (화)"')`);
    const before = provider.calls.length;
    await svc.runSweep({ now: new Date('2026-12-15T01:00:00Z') });
    assert.equal(provider.calls.length, before + 1); assert.equal((await ledger()).length, 2);
  });
  await ok('한국 날짜 기준 — 밤 11시 59분(KST)에도 오늘, UTC 로는 어제여도 그 날로 센다', async () => {
    await fresh(); await mkWork({ rows: [filled()] });
    await svc.runSweep({ now: new Date('2026-12-14T14:59:00Z') });   // KST 23:59
    assert.equal(provider.calls.length, 1); assert.equal((await ledger())[0].day.toISOString().slice(0, 10), TODAY);
  });
  await ok('일부만 찬 작업 · 업체 설정 꺼짐 · 업체와 연결 안 된 작업은 보내지 않는다', async () => {
    await fresh();
    await mkWork({ rows: [filled(), empty()] });                       // 일부만
    await mkWork({ adv: 'ADV3', rows: [filled()] });                   // ADV3 = 설정 없음(꺼짐)
    await mkWork({ rows: [filled()], link: false });                   // 연결 없음
    await svc.runSweep({ now: KST_NOW });
    assert.equal(provider.calls.length, 0); assert.equal((await ledger()).length, 0);
  });
  await ok('번호 없음 · 열쇠 폐기/없음 = 호출 0 + 건너뜀(사유) · 갖춰지면 같은 날 다시 보낸다', async () => {
    await fresh();
    await q(`INSERT INTO advertisers (id,name) VALUES ('ADV4','업체4') ON CONFLICT DO NOTHING`);
    await mkWork({ adv: 'ADV2', rows: [filled()] });                   // ADV2 열쇠 폐기됨
    await q(`INSERT INTO trackb_advertiser_prefs (advertiser_id, deploy_notify_enabled, notify_phone) VALUES ('ADV2',TRUE,'01099998888') ON CONFLICT (advertiser_id) DO UPDATE SET deploy_notify_enabled=TRUE, notify_phone='01099998888'`);
    await mkWork({ adv: 'ADV4', rows: [filled()] });                   // ADV4 열쇠 없음
    await q(`INSERT INTO trackb_advertiser_prefs (advertiser_id, deploy_notify_enabled, notify_phone) VALUES ('ADV4',TRUE,'01077776666')`);
    const w5 = await mkWork({ adv: 'ADV1', rows: [filled()] });
    await q(`UPDATE trackb_advertiser_prefs SET notify_phone='' WHERE advertiser_id='ADV1'`);   // 번호 비움(켜짐 유지 = 옛 상태)
    const r = await svc.runSweep({ now: KST_NOW });
    assert.equal(provider.calls.length, 0, '호출 0'); assert.equal(r.held, 3);
    const l = await ledger(); assert.deepEqual(l.map(x => x.state), ['skipped', 'skipped', 'skipped']);
    assert.deepEqual(l.map(x => x.reason).sort(), ['no_phone', 'no_token', 'no_token']);
    await svc.runSweep({ now: KST_NOW }); assert.equal((await ledger()).length, 3, '건너뜀 줄이 점검마다 늘지 않는다');
    // 번호를 다시 넣으면 같은 날 다시 보낸다
    await q(`UPDATE trackb_advertiser_prefs SET notify_phone='01012345678' WHERE advertiser_id='ADV1'`);
    await svc.runSweep({ now: KST_NOW });
    assert.equal(provider.calls.length, 1); assert.equal((await ledger()).find(x => x.sheet_id === w5.sheetId).state, 'accepted');
    await q(`UPDATE trackb_advertiser_links SET active=FALSE WHERE advertiser_id='ADV1'`); await q(`UPDATE trackb_advertiser_links SET active=TRUE WHERE advertiser_id='ADV1'`);
  });
  await ok('결과 모름(시간 초과)은 다시 보내지 않는다', async () => {
    await fresh(); await mkWork({ rows: [filled()] }); provider.mode = 'timeout';
    const r = await svc.runSweep({ now: KST_NOW }); assert.equal(r.unknown, 1);
    provider.mode = 'ok';
    await svc.runSweep({ now: KST_NOW }); await svc.runSweep({ now: KST_NOW });
    assert.equal(provider.calls.length, 1); assert.equal((await ledger())[0].state, 'unknown');
  });
  await ok('확실한 실패(공급자 거절)도 자동으로 다시 보내지 않는다 · 화면 목록에 실패로 남는다', async () => {
    await fresh(); await mkWork({ rows: [filled()] }); provider.mode = 'http';
    await svc.runSweep({ now: KST_NOW }); provider.mode = 'ok';
    await svc.runSweep({ now: KST_NOW });
    assert.equal(provider.calls.length, 1); assert.equal((await ledger())[0].state, 'failed');
    const rec = await svc.recentSends('ADV1', 5); assert.equal(rec[0].state, 'failed'); assert.ok(!('phone' in rec[0]));
    await fresh(); await mkWork({ rows: [filled()] }); provider.mode = 'reject';
    await svc.runSweep({ now: KST_NOW }); assert.equal((await ledger())[0].state, 'failed');
  });
  await ok('오래 pending 인 줄은 결과 모름으로 바꾸고 다시 보내지 않는다', async () => {
    await fresh(); const w = await mkWork({ rows: [filled()] });
    await q(`INSERT INTO trackb_deploy_notify_sends (kind, sheet_id, tab_name, day, advertiser_id, state, updated_at) VALUES ('auto',$1,$2,$3::date,'ADV1','pending', NOW() - INTERVAL '30 minutes')`, [w.sheetId, w.tabName, TODAY]);
    await svc.runSweep({ now: KST_NOW });
    assert.equal(provider.calls.length, 0); assert.equal((await ledger())[0].state, 'unknown');
  });
  await ok('한 작업에 판정 오류가 나도 다른 작업 점검은 계속된다(오류 = 안 보냄)', async () => {
    await fresh(); const bad = await mkWork({ rows: [filled()] }); await mkWork({ rows: [filled()] });
    await q(`UPDATE campaign_participants SET row_json='[1]'::jsonb WHERE sheet_id=$1`, [bad.sheetId]);
    await svc.runSweep({ now: KST_NOW });
    assert.equal(provider.calls.length, 1);
  });
  await ok('작업을 지워도 장부는 남고, 같은 작업·날짜는 다시 안 보낸다', async () => {
    const { KEEP_TABLES } = require('../src/services/workTabDelete.service');
    assert.ok(KEEP_TABLES.some(x => x.table === 'trackb_deploy_notify_sends'));
    await fresh(); const w = await mkWork({ rows: [filled()] });
    await svc.runSweep({ now: KST_NOW }); assert.equal(provider.calls.length, 1);
    await q(`DELETE FROM campaign_participants WHERE sheet_id=$1`, [w.sheetId]);
    await q(`INSERT INTO campaign_participants (sheet_id, tab_name, seq, row_json, reviewer_name) VALUES ($1,$2,1,'{"구매일자":"12 / 14 (월)"}'::jsonb,'다시')`, [w.sheetId, w.tabName]);
    await svc.runSweep({ now: KST_NOW }); assert.equal(provider.calls.length, 1);
  });

  /* ══ D. 설정 저장 ══════════════════════════════════════════ */
  console.log('\n── D. 설정 저장 ──');
  await ok('번호 형식 · 켜려면 번호 필요 · 번호 비우면 꺼짐', async () => {
    assert.equal(svc.normalizePhone('010-1234-5678'), '01012345678');
    assert.equal(svc.normalizePhone('+82 10 1234 5678'), '01012345678');
    assert.equal(svc.normalizePhone('02-123-4567'), null); assert.equal(svc.normalizePhone('0101234'), null); assert.equal(svc.normalizePhone(''), null);
    assert.equal((await svc.saveSettings({ advertiserId: 'ADV3', enabled: true, phone: '' })).code, 'phone_required');
    assert.equal((await svc.saveSettings({ advertiserId: 'ADV3', enabled: false, phone: '12345' })).code, 'bad_phone');
    assert.equal((await svc.saveSettings({ advertiserId: 'NOPE', enabled: false, phone: '' })).code, 'advertiser_not_found');
    assert.equal((await svc.saveSettings({ advertiserId: 'ADV3', enabled: true, phone: '010 9999 0000' })).ok, true);
    assert.deepEqual((await svc.getSettings('ADV3')).phone, '01099990000');
  });
  await ok('정산 노출 칸은 알림 설정을 저장해도 그대로', async () => {
    await q(`INSERT INTO trackb_advertiser_prefs (advertiser_id, settlement_visible) VALUES ('ADV9X', FALSE) ON CONFLICT DO NOTHING`);
    await q(`INSERT INTO advertisers (id,name) VALUES ('ADV9X','업체X')`);
    await svc.saveSettings({ advertiserId: 'ADV9X', enabled: true, phone: '01055556666' });
    assert.equal((await q(`SELECT settlement_visible FROM trackb_advertiser_prefs WHERE advertiser_id='ADV9X'`)).rows[0].settlement_visible, false);
    await svc.saveSettings({ advertiserId: 'ADV3', enabled: false, phone: '' });   // 새 행(없던 업체) 기본값
    assert.equal((await q(`SELECT settlement_visible FROM trackb_advertiser_prefs WHERE advertiser_id='ADV3'`)).rows[0].settlement_visible, true);
  });

  /* ══ C. 시험 발송 라우트 ═══════════════════════════════════ */
  console.log('\n── C. 시험 발송 라우트 ──');
  process.env.JWT_SECRET = 'test-secret';
  const express = require('express'); const jwt = require('jsonwebtoken'); const http = require('http');
  const app = express(); app.use(express.json());
  app.use('/api/trackb', require('../src/routes/trackB.routes'));
  const server = http.createServer(app); await new Promise(r => server.listen(0, r));
  const port = server.address().port;
  const tok = role => jwt.sign({ role, name: role + '-user', username: role + '-user', advertiserId: role === 'advertiser' ? 'ADV1' : undefined }, 'test-secret', { expiresIn: '1h' });
  const call = (method, p, role, body) => new Promise((resolve, reject) => {
    const req = http.request({ port, method, path: '/api/trackb' + p, headers: { 'content-type': 'application/json', ...(role ? { authorization: 'Bearer ' + tok(role) } : {}) } }, res => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => { let j = {}; try { j = JSON.parse(d); } catch (_) {} resolve({ status: res.statusCode, body: j }); });
    });
    req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  await fresh();
  const tw = await mkWork({ rows: [filled(), empty()] });   // 미완료 작업이라도 시험 발송은 된다

  await ok('로그인 없음 401 · 직원(staff)·광고주 403 — 호출 0', async () => {
    const b = { sheetId: tw.sheetId, tabName: tw.tabName, phone: '010-0000-1111' };
    assert.equal((await call('POST', '/advertiser-notify/ADV1/test', null, b)).status, 401);
    assert.equal((await call('POST', '/advertiser-notify/ADV1/test', 'staff', b)).status, 403);
    assert.equal((await call('POST', '/advertiser-notify/ADV1/test', 'advertiser', b)).status, 403);
    assert.equal((await call('PUT', '/advertiser-notify/ADV1', 'staff', { enabled: false })).status, 403);
    assert.equal((await call('GET', '/advertiser-notify/ADV1', 'staff')).status, 403);
    assert.equal(provider.calls.length, 0);
  });
  await ok('템플릿 번호가 없으면 시험 발송을 막고 이유를 말한다', async () => {
    delete process.env.WORK_DEPLOY_TEMPLATE_ID;
    const r = await call('POST', '/advertiser-notify/ADV1/test', 'admin', { sheetId: tw.sheetId, tabName: tw.tabName, phone: '010-0000-1111' });
    assert.equal(r.status, 400); assert.equal(r.body.code, 'no_template'); assert.equal(provider.calls.length, 0);
    process.env.WORK_DEPLOY_TEMPLATE_ID = TPL;
  });
  await ok('관리자 시험 발송 — 적은 번호로 한 번 · 자동 스위치 꺼져 있어도 동작 · 자동 한 번 자리를 쓰지 않음', async () => {
    delete process.env.WORK_DEPLOY_NOTIFY_ENABLED;
    const r = await call('POST', '/advertiser-notify/ADV1/test', 'admin', { sheetId: tw.sheetId, tabName: tw.tabName, phone: '010-0000-1111' });
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(provider.calls.length, 1);
    assert.equal(provider.calls[0].to, '01000001111'); assert.equal(provider.calls[0].variables['#{업체접속코드}'], 'TOKEN-ADV1');
    const rows = (await q(`SELECT kind, state, phone_masked FROM trackb_deploy_notify_sends`)).rows;
    assert.deepEqual(rows.map(x => x.kind), ['test']); assert.equal(rows[0].phone_masked, '010-****-1111');
    // 같은 번호 연타 막기
    assert.equal((await call('POST', '/advertiser-notify/ADV1/test', 'master', { sheetId: tw.sheetId, tabName: tw.tabName, phone: '010-0000-1111' })).status, 429);
    process.env.WORK_DEPLOY_NOTIFY_ENABLED = '1';
    // 자동 점검은 여전히 그 날 한 번 보낼 수 있다(시험이 자리를 쓰지 않았다)
    await q(`UPDATE campaign_participants SET reviewer_name='채움' WHERE sheet_id=$1`, [tw.sheetId]);
    await svc.runSweep({ now: KST_NOW });
    assert.equal(provider.calls.length, 2); assert.equal((await q(`SELECT 1 FROM trackb_deploy_notify_sends WHERE kind='auto'`)).rows.length, 1);
  });
  await ok('남의 업체 작업 · 번호 형식 오류 · 열쇠 폐기 업체는 시험 발송 거절', async () => {
    const other = await mkWork({ adv: 'ADV2', rows: [filled()] });
    const before = provider.calls.length;
    assert.equal((await call('POST', '/advertiser-notify/ADV1/test', 'admin', { sheetId: other.sheetId, tabName: other.tabName, phone: '01011112222' })).body.code, 'not_owned');
    assert.equal((await call('POST', '/advertiser-notify/ADV1/test', 'admin', { sheetId: tw.sheetId, tabName: tw.tabName, phone: '123' })).body.code, 'bad_phone');
    assert.equal((await call('POST', '/advertiser-notify/ADV2/test', 'admin', { sheetId: other.sheetId, tabName: other.tabName, phone: '01011112222' })).body.code, 'no_token');
    assert.equal(provider.calls.length, before);
  });
  await ok('설정 저장·조회 라우트(관리자) — 번호 검증 400', async () => {
    const put = await call('PUT', '/advertiser-notify/ADV3', 'admin', { enabled: true, phone: '010-4444-5555' });
    assert.equal(put.status, 200);
    const get = await call('GET', '/advertiser-notify/ADV3', 'master');
    assert.equal(get.body.settings.enabled, true); assert.equal(get.body.settings.phone, '01044445555'); assert.equal(get.body.templateReady, true); assert.ok(Array.isArray(get.body.recent));
    assert.equal((await call('PUT', '/advertiser-notify/ADV3', 'admin', { enabled: true, phone: '12' })).status, 400);
  });
  server.close();

  /* ══ E. 지키는 규율(정적) ══════════════════════════════════ */
  console.log('\n── E. 규율 ──');
  const src = fs.readFileSync(path.join(SERVER, 'src/services/workDeployNotify.service.js'), 'utf8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  await ok('★ 장부 선점(INSERT)이 공급자 호출보다 앞에 있다(완화 금지)', async () => {
    const send = code.slice(code.indexOf('async function _sendOne'));
    const ins = send.indexOf('INSERT INTO trackb_deploy_notify_sends'), call = send.indexOf('_callProvider(');
    assert.ok(ins > 0 && call > ins);
  });
  await ok('★ 점검 맨 앞에서 스위치를 먼저 확인한다 · 공급자는 스위치/선점 뒤에서만 부른다', async () => {
    const sweep = code.slice(code.indexOf('async function runSweep'), code.indexOf('async function _sendOne'));
    assert.ok(sweep.indexOf('SWEEP_ENABLED()') > 0 && sweep.indexOf('SWEEP_ENABLED()') < sweep.indexOf('db.query'));
    assert.ok(!/getProvider|sendTemplateAlimTalk/.test(sweep), '점검 본문은 공급자를 직접 부르지 않는다');
  });
  await ok('★ 크론은 스위치가 1 일 때만 등록하고 작업 잠금을 쓴다', async () => {
    const cron = fs.readFileSync(path.join(SERVER, 'src/jobs/cron.js'), 'utf8');
    const i = cron.indexOf("process.env.WORK_DEPLOY_NOTIFY_ENABLED === '1'");
    assert.ok(i > 0 && /withJobLock\('work_deploy_notify'/.test(cron.slice(i, i + 900)) && /Asia\/Seoul/.test(cron.slice(i, i + 1400)));
  });
  await ok('새 환경변수는 시험 러너가 자식 환경에서 비운다', async () => {
    const r = fs.readFileSync(path.join(SERVER, 'scripts/run-tests.js'), 'utf8');
    for (const k of ['WORK_DEPLOY_NOTIFY_ENABLED', 'WORK_DEPLOY_TEMPLATE_ID', 'WORK_DEPLOY_NOTIFY_CRON_SCHEDULE']) assert.ok(r.includes(`'${k}'`), k);
  });
  await ok('템플릿 번호를 코드에 박지 않는다(환경변수만)', async () => {
    assert.ok(!/KA01TP/.test(src)); assert.ok(/process\.env\.WORK_DEPLOY_TEMPLATE_ID/.test(src));
  });
  await ok('기동 필수 표·칸에 들어 있다', async () => {
    const idx = fs.readFileSync(path.join(SERVER, 'index.js'), 'utf8');
    assert.ok(/'trackb_deploy_notify_sends'/.test(idx) && /'deploy_notify_enabled'/.test(idx) && /'notify_phone'/.test(idx));
  });
  await ok('마이그레이션 242 은 더하기만(DROP·DELETE·UPDATE 없음)', async () => {
    const m = fs.readFileSync(path.join(SERVER, 'migrations/242_work_deploy_notify.sql'), 'utf8').replace(/--.*$/gm, '');
    assert.ok(!/\b(DROP|DELETE|TRUNCATE|UPDATE)\b/i.test(m));
  });


  /* ══ G. 코드리뷰 보완(PR #1955) ═════════════════════════════ */
  console.log('\n── G. 코드리뷰 보완 ──');
  await ok('[1] 작업보드에서 사람 칸을 편집해 채운 줄도 「찬 줄」로 센다(편집 오버레이)', async () => {
    await fresh();
    const w = await mkWork({ rows: [filled(), empty()] });
    const { rows: [blank] } = await q(`SELECT id FROM campaign_participants WHERE sheet_id=$1 AND seq=2`, [w.sheetId]);
    await q(`UPDATE campaign_participants SET source='manual' WHERE id=$1`, [blank.id]);
    let j = await svc.judgeTabDay(pool, { sheetId: w.sheetId, tabName: w.tabName, day: TODAY });
    assert.equal(j.complete, false, '편집 전 = 한 줄 비어 있음');
    await q(`INSERT INTO participant_edits (sheet_id, tab_name, anchor_type, anchor_value, field, kind, value_text, created_by)
             VALUES ($1,$2,'manual',$3,'reviewer_name','text','편집으로 적은 이름','staff')`, [w.sheetId, w.tabName, String(blank.id)]);
    j = await svc.judgeTabDay(pool, { sheetId: w.sheetId, tabName: w.tabName, day: TODAY });
    assert.equal(j.complete, true, JSON.stringify(j)); assert.equal(j.total, 2); assert.equal(j.done, 2);
    await q(`UPDATE participant_edits SET reverted_at=NOW()`);
    j = await svc.judgeTabDay(pool, { sheetId: w.sheetId, tabName: w.tabName, day: TODAY });
    assert.equal(j.complete, false, '되돌린 편집은 세지 않는다');
  });
  await ok('[3] 탭 이름을 바꾸면 발송 장부도 새 이름을 따라간다(같은 날 두 번째 발송 없음)', async () => {
    await fresh(); process.env.WORK_DEPLOY_NOTIFY_ENABLED = '1'; process.env.WORK_DEPLOY_TEMPLATE_ID = TPL;
    const w = await mkWork({ title: '옛이름작업', rows: [filled()] });
    await svc.runSweep({ now: KST_NOW });
    assert.equal(provider.calls.length, 1);
    const { renameTabState } = require('../src/services/tabRename.service');
    const raw = await pool.connect();   // 이 시험 DB 에 없는 곁가지 표(확장 의존)는 건너뛰고 실제 있는 표만 갱신한다
    const client = { query: async (sql, p) => { try { return await raw.query(sql, p); } catch (e) { if (e && e.code === '42P01') return { rows: [], rowCount: 0 }; throw e; } } };
    await renameTabState(client, { sheetId: w.sheetId, oldTabName: '옛이름작업', newTabName: '새이름작업', tabGid: 'G' + n });
    const l = await ledger();
    assert.equal(l.length, 1); assert.equal(l[0].tab_name, '새이름작업');
    await svc.runSweep({ now: KST_NOW });
    assert.equal(provider.calls.length, 1, '이름만 바꿨는데 같은 날 또 보냈다');
    assert.equal((await ledger()).length, 1);
  });
  await ok('[4] 시험 발송 — 같은 (작업, 번호) 동시 세 번 눌러도 공급자는 한 번만', async () => {
    await fresh(); process.env.WORK_DEPLOY_TEMPLATE_ID = TPL; delete process.env.WORK_DEPLOY_NOTIFY_ENABLED;
    const w = await mkWork({ rows: [filled()] });
    provider.delay = 30; const before = lockCalls;
    const args = { advertiserId: 'ADV1', sheetId: w.sheetId, tabName: w.tabName, phone: '010-9999-8888', by: 't', now: KST_NOW };
    const rs = await Promise.all([svc.sendTest(args), svc.sendTest(args), svc.sendTest(args)]);
    assert.equal(provider.calls.length, 1, JSON.stringify(rs));
    assert.equal(rs.filter(r => r.ok).length, 1); assert.equal(rs.filter(r => r.code === 'too_soon').length, 2);
    assert.ok(lockCalls > before, '장부 선점 전에 잠금을 잡는다');
    assert.equal((await q(`SELECT 1 FROM trackb_deploy_notify_sends WHERE kind='test'`)).rows.length, 1);
    const sv = fs.readFileSync(path.join(SERVER, 'src/services/workDeployNotify.service.js'), 'utf8');
    assert.ok(sv.indexOf('pg_advisory_xact_lock') > 0 && sv.indexOf('pg_advisory_xact_lock') < sv.indexOf('await _callProvider('));
  });

  /* ══ F. 화면(workdesk) ═════════════════════════════════════ */
  console.log('\n── F. 화면 ──');
  const html = fs.readFileSync(path.join(SERVER, '..', 'frontend/workdesk.html'), 'utf8');
  const vm = require('vm');
  function fnSrc(name) {
    const m = new RegExp('(?:async )?function ' + name + '\\(').exec(html); assert.ok(m, '없음: ' + name);
    let i = html.indexOf('{', m.index), d = 0;
    for (; i < html.length; i++) { if (html[i] === '{') d++; else if (html[i] === '}' && --d === 0) return html.slice(m.index, i + 1); }
    assert.fail('닫히지 않음: ' + name);
  }
  await ok('설정 단추·서랍 탭은 관리자·마스터에게만 — 직원(staff)에게는 안 보인다(서버 게이트와 1:1)', async () => {
    const ctx = vm.createContext({ STATE: { role: 'staff' } }); vm.runInContext(fnSrc('_ovmNotifyCan'), ctx);
    assert.equal(vm.runInContext('_ovmNotifyCan()', ctx), false);
    for (const role of ['admin', 'master']) { ctx.STATE.role = role; assert.equal(vm.runInContext('_ovmNotifyCan()', ctx), true); }
    ctx.STATE.role = 'advertiser'; assert.equal(vm.runInContext('_ovmNotifyCan()', ctx), false);
    assert.ok(/\$\{_ovmNotifyCan\(\)\?`<button class="btn ovm-setbtn" onclick="_ovmOpenDrawer\('notify'\)">/.test(html));
    assert.ok(/const keys=isAdmin\?\['link','acct','own'\]:\['own'\];[^\n]*\n\s*if\(_ovmNotifyCan\(\)\) keys\.push\('notify'\);/.test(html));
    assert.ok(require('../src/services/advertiserMerge.service').MERGE_TABLES.includes('trackb_deploy_notify_sends'), '업체 합치기가 발송 기록을 옮긴다');
  });
  await ok('번호 검사는 서버와 같은 규칙(한국 휴대폰) · 표기는 하이픈', async () => {
    const ctx = vm.createContext({}); vm.runInContext(fnSrc('_ovmNotifyPhoneOk') + fnSrc('_ovmNotifyFmtPhone'), ctx);
    for (const v of ['010-1234-5678', '01012345678', '010 123 4567']) assert.equal(vm.runInContext(`_ovmNotifyPhoneOk(${JSON.stringify(v)})`, ctx), true, v);
    for (const v of ['', '02-123-4567', '1234', '010-12']) assert.equal(vm.runInContext(`_ovmNotifyPhoneOk(${JSON.stringify(v)})`, ctx), false, v);
    assert.equal(vm.runInContext("_ovmNotifyFmtPhone('01012345678')", ctx), '010-1234-5678');
  });
  await ok('화면 마크업 규율 — 이모지·이니셜 아바타·작업명 문자열 보간 onclick 없음', async () => {
    const a = html.indexOf('function _ovmNotifyCan'), b = html.indexOf('// 소유 작업 목록(해제 버튼 포함)');
    const blk = html.slice(a, b).replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(a > 0 && b > a);
    assert.ok(!/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2190}-\u{21FF}]/u.test(blk.replace(/[✕]/g, '')), '이모지·화살표 아이콘 없음');
    assert.ok(!/class="ic"/.test(blk), '이니셜 아바타 없음');
    assert.ok(!/onclick="[^"]*\$\{esc\([^)]*tabName/.test(blk), '작업 이름을 onclick 에 넣지 않는다');
    assert.ok(/<select id="ovmNtWork">\$\{wopts\}/.test(blk) && /value="\$\{i\}"/.test(blk), '작업은 인덱스로 고른다');
  });

  console.log(`\n${passed} passed`);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
