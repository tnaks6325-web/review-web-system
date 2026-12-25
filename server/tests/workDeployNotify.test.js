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
 *   [H] 작업별 받는 번호(결정 502 · migration 244) — 받는 사람 판정 · 이름 바꾸기/삭제 · 라우트 권한 · 버튼 주소 `&work=` 형식 · 화면
 *   [I] 광고주가 직접 넣는 받는 번호(결정 520) — 광고주 라우트(기본·작업별·켜고 끄기·브랜드 링크) · 직원 쓰기 403 · 직원 읽기는 가린 번호 · 입력 창 조건 · 화면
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

const HTML = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'frontend/workdesk.html'), 'utf8');
async function linkTarget(v) {   // `<열쇠>&k=<코드>` → 그 코드가 가리키는 (열쇠, 작업) — 결정 419 되찾기 그대로
  const m = String(v).match(/^([^&]+)&k=([A-Za-z0-9_-]{8,64})$/); if (!m) return null;
  const r = await require('../src/services/advertiserWorkLink.service').resolveWorkLink(m[2]);
  return r && { token: decodeURIComponent(m[1]), linkToken: r.token, sheetId: r.sheetId, tabName: r.tabName, len: 'https://review-web-system.pages.dev/workdesk#a='.length + v.length };
}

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
        if (/^\s*(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)\s/i.test(sql)) return { rows: [] };   // BEGIN 을 자동 커밋으로 흉내내므로 세이브포인트도 통과(탭 이름 바꾸기의 사진 표 SAVEPOINT — 결정 511)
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
  require('../src/services/advertiserWorkLink.service').__setPoolForTest(pool);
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
    assert.equal(c.variables['#{작업명}'], '테스트 작업(쿠팡) 표시명'); assert.equal(c.variables['#{오늘날짜}'], '2026년 12월 14일'); { const lt = await linkTarget(c.variables['#{업체접속코드}']); assert.ok(lt && lt.token === 'TOKEN-ADV1' && lt.linkToken === 'TOKEN-ADV1' && lt.sheetId === w.sheetId && lt.tabName === '테스트 작업(쿠팡)', JSON.stringify(lt)); assert.ok(lt.len <= 100, '버튼 주소 100자 이하'); }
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
  let server = http.createServer(app); await new Promise(r => server.listen(0, r));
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
    assert.equal(provider.calls[0].to, '01000001111'); { const lt = await linkTarget(provider.calls[0].variables['#{업체접속코드}']); assert.ok(lt && lt.sheetId === tw.sheetId && lt.tabName === tw.tabName, '시험 발송도 같은 주소 형식(단축 코드)'); }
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
  await ok('직원(관리자·마스터) 쓰기는 서버가 403 — 번호·켜고 끄기를 못 바꾼다(결정 520 · 이전에는 200) · 읽기는 가린 번호만', async () => {
    await svc.saveSettings({ advertiserId: 'ADV3', enabled: true, phone: '010-4444-5555', by: '업체' });
    for (const role of ['admin', 'master']) {
      const put = await call('PUT', '/advertiser-notify/ADV3', role, { enabled: false, phone: '010-9999-0000' });
      assert.equal(put.status, 403, role); assert.equal(put.body.code, 'advertiser_only');
    }
    assert.equal((await call('PUT', '/advertiser-notify/ADV3', null, { enabled: true })).status, 401);
    assert.equal((await call('PUT', '/advertiser-notify/ADV3', 'staff', { enabled: true })).status, 403);
    const st = await svc.getSettings('ADV3'); assert.equal(st.enabled, true); assert.equal(st.phone, '01044445555', '직원 요청이 값을 바꾸지 못했다');
    const get = await call('GET', '/advertiser-notify/ADV3', 'master');
    assert.equal(get.body.settings.enabled, true); assert.equal(get.body.settings.phoneMasked, '010-****-5555'); assert.equal(get.body.settings.hasPhone, true);
    assert.equal(get.body.templateReady, true); assert.ok(Array.isArray(get.body.recent));
    assert.ok(!/01044445555|010-4444-5555/.test(JSON.stringify(get.body)), '응답 어디에도 번호 원문이 없다');
  });

  /* ══ H. 작업별 받는 번호 (결정 502 · migration 244) ═══════════ */
  console.log('\n── H. 작업별 받는 번호 ──');
  const wphone = (w) => svc.getWorkPhone(pool, w.sheetId, w.tabName);
  const setAdv = (enabled, phone) => svc.saveSettings({ advertiserId: 'ADV1', enabled, phone, by: 't' });
  process.env.WORK_DEPLOY_NOTIFY_ENABLED = '1'; process.env.WORK_DEPLOY_TEMPLATE_ID = TPL;

  await ok('받는 사람 판정 — 작업별 번호만 / 기본 번호 / 업체 꺼짐 / 켜짐+기본 없음+작업별 있음 / 둘 다 없음', async () => {
    await fresh(); await q(`DELETE FROM trackb_work_notify_phones`);
    const a = await mkWork({ rows: [filled()] }), b = await mkWork({ rows: [filled()] });
    await setAdv(true, '010-1234-5678');
    const R = w => svc.resolveRecipient(pool, { advertiserId: 'ADV1', sheetId: w.sheetId, tabName: w.tabName });
    assert.deepEqual(await R(a), { enabled: true, phone: '01012345678', source: 'default', reason: '' });
    assert.equal((await svc.setWorkPhone({ advertiserId: 'ADV1', sheetId: a.sheetId, tabName: a.tabName, phone: '010-7777-0001', by: 't' })).ok, true);
    assert.deepEqual(await R(a), { enabled: true, phone: '01077770001', source: 'work', reason: '' }, '작업별 번호가 있으면 그 번호로만');
    assert.equal((await R(b)).source, 'default', '번호 없는 다른 작업은 기본 번호');
    await svc.saveSettings({ advertiserId: 'ADV1', enabled: false, phone: '010-1234-5678' });
    assert.deepEqual(await R(a), { enabled: false, phone: '', source: '', reason: 'disabled' }, '업체 꺼짐 = 작업별 번호가 있어도 안 감');
    assert.equal((await R(b)).reason, 'disabled');
    assert.equal((await svc.saveSettings({ advertiserId: 'ADV1', enabled: true, phone: '' })).ok, true, '기본 번호 비어 있어도 작업별 번호가 있으면 켤 수 있다');
    assert.deepEqual(await R(a), { enabled: true, phone: '01077770001', source: 'work', reason: '' });
    assert.deepEqual(await R(b), { enabled: true, phone: '', source: '', reason: 'no_phone' });
    await svc.setWorkPhone({ advertiserId: 'ADV1', sheetId: a.sheetId, tabName: a.tabName, phone: '' });
    assert.equal(await wphone(a), '', '비우면 삭제');
    assert.equal((await svc.saveSettings({ advertiserId: 'ADV1', enabled: true, phone: '' })).code, 'phone_required', '기본·작업별 번호가 하나도 없으면 켜지 못한다');
    await svc.setWorkPhone({ advertiserId: 'ADV1', sheetId: b.sheetId, tabName: b.tabName, phone: '01055550000' });
    await q(`UPDATE trackb_work_notify_phones SET phone='깨짐'`);
    await setAdv(true, '010-1234-5678');
    assert.equal((await R(b)).reason, 'no_phone', '깨진 작업별 번호는 기본 번호로 몰래 접지 않는다');
  });

  await ok('자동 점검 — 작업별 번호가 있는 작업은 그 번호로만(기본 번호로 안 감) · 장부에 마스킹 번호와 출처', async () => {
    await fresh(); await q(`DELETE FROM trackb_work_notify_phones`); await setAdv(true, '010-1234-5678');
    const a = await mkWork({ title: '작업A', rows: [filled()] }), b = await mkWork({ title: '작업B', rows: [filled()] });
    await svc.setWorkPhone({ advertiserId: 'ADV1', sheetId: a.sheetId, tabName: a.tabName, phone: '010-7777-0001' });
    const r = await svc.runSweep({ now: KST_NOW });
    assert.equal(r.accepted, 2);
    const to = Object.fromEntries(provider.calls.map(c => [c.variables['#{작업명}'], c.to]));
    assert.equal(to['작업A 표시명'], '01077770001'); assert.equal(to['작업B 표시명'], '01012345678');
    assert.equal(provider.calls.filter(c => c.to === '01012345678').length, 1, '작업A 는 기본 번호로 가지 않았다');
    const l = await ledger(); const la = l.find(x => x.sheet_id === a.sheetId), lb = l.find(x => x.sheet_id === b.sheetId);
    assert.equal(la.phone_masked, '010-****-0001'); assert.equal(la.recipient_source, 'work');
    assert.equal(lb.phone_masked, '010-****-5678'); assert.equal(lb.recipient_source, 'default');
    assert.ok(!JSON.stringify(l).includes('7777'), '전체 번호는 장부에 없다');
  });

  await ok('자동 점검 — 업체 꺼짐이면 작업별 번호가 있어도 0 · 켜짐+기본 없음+작업별만 → 그 작업만 · 둘 다 없으면 건너뜀(no_phone)', async () => {
    await fresh(); await q(`DELETE FROM trackb_work_notify_phones`); await setAdv(false, '010-1234-5678');
    const a = await mkWork({ rows: [filled()] }), b = await mkWork({ rows: [filled()] });
    await svc.setWorkPhone({ advertiserId: 'ADV1', sheetId: a.sheetId, tabName: a.tabName, phone: '010-7777-0001' });
    await svc.runSweep({ now: KST_NOW }); assert.equal(provider.calls.length, 0); assert.equal((await ledger()).length, 0);
    await setAdv(true, '');
    const r = await svc.runSweep({ now: KST_NOW });
    assert.equal(r.accepted, 1); assert.equal(r.held, 1); assert.equal(provider.calls[0].to, '01077770001');
    const l = await ledger(); const lb = l.find(x => x.sheet_id === b.sheetId);
    assert.equal(lb.state, 'skipped'); assert.equal(lb.reason, 'no_phone');
    await svc.setWorkPhone({ advertiserId: 'ADV1', sheetId: b.sheetId, tabName: b.tabName, phone: '010-7777-0002' });   // 건너뜀은 번호가 생기면 같은 날 다시 잡는다
    await svc.runSweep({ now: KST_NOW }); assert.equal(provider.calls.length, 2); assert.equal(provider.calls[1].to, '01077770002');
  });

  await ok('버튼 주소 변수 = `<열쇠>&k=<결정 419 단축 코드>` · 버튼 주소 100자 이하(솔라피 상한 실측) · 긴 한글·괄호 작업도 그 작업을 가리킴 · 같은 작업은 같은 코드', async () => {
    await fresh(); await q(`DELETE FROM trackb_work_notify_phones`); await setAdv(true, '010-1234-5678');
    const long = '337)10/20(쿠팡) 가&나=다#라 아주 긴 한글 작업 이름 '.repeat(4).trim();
    const w = await mkWork({ title: long, rows: [filled()] });
    await svc.runSweep({ now: KST_NOW });
    const v = provider.calls[0].variables['#{업체접속코드}'];
    assert.ok(/^TOKEN-ADV1&k=[A-Za-z0-9_-]{8,64}$/.test(v), v);
    const lt = await linkTarget(v); assert.ok(lt && lt.sheetId === w.sheetId && lt.tabName === w.tabName, JSON.stringify(lt));
    assert.ok(lt.len <= 100, '버튼 주소 ' + lt.len + '자');
    assert.equal(await svc.workLinkValue('TOKEN-ADV1', w.sheetId, w.tabName), v, '같은 (열쇠, 작업) = 같은 코드(이미 보낸 버튼이 안 죽는다)');
    assert.equal(await svc.workLinkValue('TOK', '', ''), 'TOK', '작업 좌표 없으면 열쇠만');
    // 단축 코드를 못 얻으면(표 없음 등) 열쇠만 — 발송은 막지 않는다
    const wl = require('../src/services/advertiserWorkLink.service'); const orig = wl.ensureWorkLink;
    wl.ensureWorkLink = async () => { throw Object.assign(new Error('x'), { code: '42P01' }); };
    try { assert.equal(await svc.workLinkValue('TOK', 'S', 'T'), 'TOK'); } finally { wl.ensureWorkLink = orig; }
    // 화면 쪽: `#a=<열쇠>&k=<코드>` 도 k 되찾기가 먼저 돈다(정규식 [#&]k= )
    assert.ok(/const advk=\(location\.hash\|\|''\)\.match\(\/\[#&\]k=/.test(HTML), 'workdesk boot 이 &k= 를 받는다');
  });

  await ok('직원용 작업별 번호 PUT 은 누가 불러도 403(저장되지 않음) · GET 은 가린 번호와 「실제로 가는 곳」', async () => {
    await fresh(); await q(`DELETE FROM trackb_work_notify_phones`); await setAdv(true, '010-1234-5678');
    const a = await mkWork({ title: '목록A', rows: [filled()] }), b = await mkWork({ title: '목록B', rows: [filled()] });
    const other = await mkWork({ adv: 'ADV2', rows: [filled()] });
    await svc.setWorkPhone({ advertiserId: 'ADV1', sheetId: a.sheetId, tabName: a.tabName, phone: '010-7777-0001', by: '업체' });
    const body = { sheetId: a.sheetId, tabName: a.tabName, phone: '010-0000-0000' };
    assert.equal((await call('PUT', '/advertiser-notify/ADV1/work', null, body)).status, 401);
    for (const role of ['staff', 'advertiser', 'admin', 'master']) assert.equal((await call('PUT', '/advertiser-notify/ADV1/work', role, body)).status, 403, role);
    assert.equal(await wphone(a), '01077770001', '직원 요청이 작업별 번호를 바꾸지 못했다');
    const g = await call('GET', '/advertiser-notify/ADV1', 'admin');
    const ga = g.body.works.find(x => x.tabName === a.tabName), gb = g.body.works.find(x => x.tabName === b.tabName);
    assert.equal(ga.hasOwn, true); assert.equal(ga.phoneMasked, '010-****-0001'); assert.deepEqual(ga.effective, { source: 'work', reason: '', phoneMasked: '010-****-0001' });
    assert.equal(gb.hasOwn, false); assert.equal(gb.phoneMasked, ''); assert.deepEqual(gb.effective, { source: 'default', reason: '', phoneMasked: '010-****-5678' });
    assert.ok(!g.body.works.some(x => x.sheetId === other.sheetId), '다른 업체 작업은 목록에 없다');
    assert.ok(!/0107777000|01012345678|010-1234-5678|010-7777-0001/.test(JSON.stringify(g.body)), '원문 번호 없음');
    assert.equal((await call('GET', '/advertiser-notify/ADV1', 'staff')).status, 403);
  });

  await ok('시험 발송 — 적은 번호로 가고(작업별 번호 무관) 링크는 고른 작업을 연다', async () => {
    await fresh(); await q(`DELETE FROM trackb_work_notify_phones`); await setAdv(true, '010-1234-5678');
    const w = await mkWork({ title: '시험작업', rows: [filled()] });
    await svc.setWorkPhone({ advertiserId: 'ADV1', sheetId: w.sheetId, tabName: w.tabName, phone: '010-7777-0001' });
    const r = await svc.sendTest({ advertiserId: 'ADV1', sheetId: w.sheetId, tabName: w.tabName, phone: '010-0000-9999', by: 't', now: KST_NOW });
    assert.equal(r.ok, true); assert.equal(provider.calls[0].to, '01000009999');
    assert.equal(provider.calls[0].variables['#{업체접속코드}'], await svc.workLinkValue('TOKEN-ADV1', w.sheetId, w.tabName));
  });

  await ok('탭 이름을 바꾸면 작업별 번호도 따라간다(기본 번호로 돌아가지 않는다) · 새 이름에 이미 줄이 있어도 이름 바꾸기가 막히지 않는다', async () => {
    await fresh(); await q(`DELETE FROM trackb_work_notify_phones`); await setAdv(true, '010-1234-5678');
    const w = await mkWork({ title: '옛이름B', rows: [filled()] });
    const { renameTabState } = require('../src/services/tabRename.service');
    const raw = await pool.connect();
    const client = { query: async (sql, p) => { try { return await raw.query(sql, p); } catch (e) { if (e && e.code === '42P01') return { rows: [], rowCount: 0 }; throw e; } } };
    await svc.setWorkPhone({ advertiserId: 'ADV1', sheetId: w.sheetId, tabName: '옛이름B', phone: '010-7777-0001' });
    await q(`INSERT INTO trackb_work_notify_phones (sheet_id, tab_name, phone) VALUES ($1,'새이름B','01099998888')`, [w.sheetId]);   // 충돌 잔재
    await renameTabState(client, { sheetId: w.sheetId, oldTabName: '옛이름B', newTabName: '새이름B', tabGid: 'G' + n });   // 던지지 않는다
    assert.equal(await svc.getWorkPhone(pool, w.sheetId, '새이름B'), '01099998888', '잔재는 덮어쓰지 않는다');
    await q(`DELETE FROM trackb_work_notify_phones WHERE tab_name='새이름B'`);
    await svc.setWorkPhone({ advertiserId: 'ADV1', sheetId: w.sheetId, tabName: '옛이름B', phone: '010-7777-0001' });
    await renameTabState(client, { sheetId: w.sheetId, oldTabName: '옛이름B', newTabName: '새이름C', tabGid: 'G' + n });
    assert.equal(await svc.getWorkPhone(pool, w.sheetId, '새이름C'), '01077770001');
    assert.equal(await svc.getWorkPhone(pool, w.sheetId, '옛이름B'), '');
  });

  await ok('작업을 지우면 작업별 번호도 함께 지운다 · 표에 업체 칸이 없다(업체 합치기 손댈 것 없음) · 마이그레이션은 더하기만 · 기동 필수', async () => {
    const del = require('../src/services/workTabDelete.service');
    assert.ok(del.DELETE_TABLES.includes('trackb_work_notify_phones'));
    assert.ok(!del.KEEP_TABLES.some(k => k.table === 'trackb_work_notify_phones'));
    const mig = fs.readFileSync(path.join(SERVER, 'migrations/244_work_deploy_notify_phone.sql'), 'utf8').replace(/--.*$/gm, '');
    assert.ok(!/advertiser_id/.test(mig.slice(0, mig.indexOf('ALTER TABLE'))), '작업별 번호 표에 업체 칸 없음');
    assert.ok(!/\b(DROP|DELETE|TRUNCATE|UPDATE)\b/i.test(mig), '더하기만');
    const idx = fs.readFileSync(path.join(SERVER, 'index.js'), 'utf8');
    assert.ok(/'trackb_work_notify_phones'/.test(idx) && /\['trackb_deploy_notify_sends', 'recipient_source'\]/.test(idx), '기동 필수 표·칸');
  });

  /* ══ I. 광고주가 직접 넣는 받는 번호 (결정 520) ═══════════════ */
  console.log('\n── I. 광고주 직접 입력 ──');
  const aclaims = (o) => jwt.sign({ name: '시험업체', role: 'advertiser', advertiser_id: 'ADV1', via: 'link', ...o }, 'test-secret', { expiresIn: '1h' });
  const callA = (method, p, claims, body) => new Promise((resolve, reject) => {
    const req = http.request({ port, method, path: '/api/trackb' + p, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + aclaims(claims || {}) } }, res => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => { let j = {}; try { j = JSON.parse(d); } catch (_) {} resolve({ status: res.statusCode, body: j }); });
    });
    req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  const resetAdv = async () => { await q(`DELETE FROM trackb_advertiser_prefs WHERE advertiser_id IN ('ADV1','ADV2')`); await q(`DELETE FROM trackb_work_notify_phones`); };
  const MY = '/my-deploy-notify';

  await ok('입력 창 조건 — 번호가 없을 때만(needsGate) · 직원·무토큰은 이 길을 못 쓴다', async () => {
    await fresh(); await resetAdv(); const w = await mkWork({ title: '게이트작업', rows: [filled()] });
    const g = await callA('GET', MY); assert.equal(g.status, 200);
    assert.equal(g.body.needsGate, true); assert.equal(g.body.hasDefault, false); assert.equal(g.body.enabled, false); assert.equal(g.body.brand, false);
    assert.equal(g.body.works.length, 1); assert.equal(g.body.works[0].tabName, w.tabName);
    for (const role of ['admin', 'master', 'staff']) assert.equal((await call('GET', MY, role)).status, 403, role);
    assert.equal((await call('GET', MY, null)).status, 401);
    for (const role of ['admin', 'master']) for (const [m, pth] of [['PUT', MY], ['PUT', MY + '/enabled'], ['PUT', MY + '/work'], ['PUT', MY + '/fill-missing']]) assert.equal((await call(m, pth, role, { phone: '010-1111-2222', enabled: true })).status, 403, role + pth);
  });
  await ok('기본 번호 저장 — 형식 오류 400 · 정상이면 자동으로 켜짐 · 바꾼 사람 기록 · 창이 사라진다 · 업체는 토큰에서만(본문의 업체는 무시)', async () => {
    await fresh(); await resetAdv(); await mkWork({ rows: [filled()] });
    assert.equal((await callA('PUT', MY, null, { phone: '123' })).body.code, 'bad_phone');
    assert.equal((await callA('PUT', MY, null, { phone: '' })).status, 400, '기본 번호는 비울 수 없다(필수)');
    const r = await callA('PUT', MY, null, { phone: '010 1234 5678', advertiserId: 'ADV2', advertiser_id: 'ADV2' });
    assert.equal(r.status, 200); assert.equal(r.body.needsGate, false); assert.equal(r.body.enabled, true, '번호를 넣으면 자동으로 켜짐');
    assert.equal(r.body.phone, '01012345678'); assert.equal(r.body.hasDefault, true);
    const st = await svc.getSettings('ADV1'); assert.equal(st.phone, '01012345678'); assert.equal(st.enabled, true); assert.equal(st.updatedBy, '광고주(링크)');
    assert.equal((await svc.getSettings('ADV2')).phone, '', '남의 업체에는 저장되지 않았다');
    await callA('PUT', MY, { via: undefined, name: '김대표' }, { phone: '010-5555-6666' });
    assert.equal((await svc.getSettings('ADV1')).updatedBy, '광고주(계정:김대표)');
  });
  await ok('끄기는 번호를 지우지 않고 창을 다시 띄우지 않는다 · 꺼진 채 번호를 바꿔도 꺼진 채 · 켜기는 번호가 있어야 · 받는 사람 판정(단일 출처)이 그대로 따른다', async () => {
    await fresh(); await resetAdv(); const w = await mkWork({ rows: [filled()] });
    await callA('PUT', MY, null, { phone: '010-1234-5678' });
    const off = await callA('PUT', MY + '/enabled', null, { enabled: false });
    assert.equal(off.body.enabled, false); assert.equal(off.body.needsGate, false); assert.equal(off.body.hasDefault, true); assert.equal(off.body.phone, '01012345678');
    assert.equal((await callA('GET', MY)).body.needsGate, false, '끈 뒤에도 창이 안 뜬다');
    assert.deepEqual(await svc.resolveRecipient(pool, { advertiserId: 'ADV1', sheetId: w.sheetId, tabName: w.tabName }), { enabled: false, phone: '', source: '', reason: 'disabled' });
    const chg = await callA('PUT', MY, null, { phone: '010-9999-0000' });
    assert.equal(chg.body.enabled, false, '꺼 둔 채 번호만 바꾸면 켜지지 않는다'); assert.equal(chg.body.phone, '01099990000');
    assert.equal((await callA('PUT', MY + '/enabled', null, { enabled: true })).body.enabled, true);
    assert.deepEqual(await svc.resolveRecipient(pool, { advertiserId: 'ADV1', sheetId: w.sheetId, tabName: w.tabName }), { enabled: true, phone: '01099990000', source: 'default', reason: '' });
    await resetAdv();
    const no = await callA('PUT', MY + '/enabled', null, { enabled: true }); assert.equal(no.status, 400); assert.equal(no.body.code, 'phone_required');
    assert.equal((await svc.getSettings('ADV1')).enabled, false, '번호 없이 켜지지 않는다');
  });
  await ok('작업별 번호 — 자기 작업만(남의 업체·없는 작업 403) · 지우면 기본 번호로 · 형식 오류 400', async () => {
    await fresh(); await resetAdv(); await callA('PUT', MY, null, { phone: '010-1234-5678' });
    const a = await mkWork({ title: '내작업A', rows: [filled()] }), other = await mkWork({ adv: 'ADV2', rows: [filled()] });
    const body = { sheetId: a.sheetId, tabName: a.tabName, phone: '010-7777-0001' };
    assert.equal((await callA('PUT', MY + '/work', null, { ...body, phone: '12' })).body.code, 'bad_phone');
    const ok1 = await callA('PUT', MY + '/work', null, body); assert.equal(ok1.status, 200);
    const wa = ok1.body.works.find(x => x.tabName === a.tabName); assert.equal(wa.phone, '01077770001'); assert.equal(wa.hasOwn, true); assert.equal(wa.effective.source, 'work');
    assert.equal(await wphone(a), '01077770001'); assert.equal((await q(`SELECT updated_by FROM trackb_work_notify_phones WHERE sheet_id=$1`, [a.sheetId])).rows[0].updated_by, '광고주(링크)');
    for (const t of [{ sheetId: other.sheetId, tabName: other.tabName }, { sheetId: 'NOPE', tabName: 'x' }]) assert.equal((await callA('PUT', MY + '/work', null, { ...t, phone: '010-0000-1111' })).status, 403);
    assert.equal(await wphone(other), '', '남의 업체 작업에는 저장되지 않았다');
    assert.equal((await callA('PUT', MY + '/work', { advertiser_id: 'ADV2' }, body)).status, 403, '다른 업체 토큰으로는 ADV1 작업에 못 쓴다');
    assert.equal(await wphone(a), '01077770001');
    const clr = await callA('PUT', MY + '/work', null, { ...body, phone: '' }); assert.equal(clr.status, 200);
    assert.equal(await wphone(a), ''); assert.equal(clr.body.works.find(x => x.tabName === a.tabName).effective.source, 'default');
    assert.ok(!clr.body.works.some(x => x.sheetId === other.sheetId), '다른 업체 작업은 목록에 없다');
  });
  await ok('브랜드 링크 — 보이는(배정된) 작업만 · 회사 기본 번호·스위치 못 바꿈(403) · 번호 원문 안 보임 · 입력 창은 번호 없는 배정 작업이 있을 때만 · 채우기는 번호 없는 배정 작업에만', async () => {
    await fresh(); await resetAdv();
    const bw1 = await mkWork({ title: '브랜드작업1', rows: [filled()] }), bw2 = await mkWork({ title: '브랜드작업2', rows: [filled()] }), ow = await mkWork({ title: '타브랜드작업', rows: [filled()] });
    await q(`INSERT INTO trackb_brands (id, advertiser_id, name, link_token) VALUES ('brd_a','ADV1','브랜드A','LT-A'),('brd_b','ADV1','브랜드B','LT-B')`);
    for (const w of [bw1, bw2]) await q(`INSERT INTO trackb_brand_tab_map (brand_id, advertiser_id, sheet_id, tab_name) VALUES ('brd_a','ADV1',$1,$2)`, [w.sheetId, w.tabName]);
    await q(`INSERT INTO trackb_brand_tab_map (brand_id, advertiser_id, sheet_id, tab_name) VALUES ('brd_b','ADV1',$1,$2)`, [ow.sheetId, ow.tabName]);
    const B = { brand_id: 'brd_a', via: 'brand-link', name: '브랜드A' };
    const g = await callA('GET', MY, B);
    assert.equal(g.body.brand, true); assert.equal(g.body.canEditDefault, false); assert.equal(g.body.canToggle, false);
    assert.deepEqual(g.body.works.map(x => x.tabName).sort(), ['브랜드작업1', '브랜드작업2'], '배정된 작업만');
    assert.equal(g.body.needsGate, true, '배정 작업에 받는 번호가 없다');
    assert.equal((await callA('PUT', MY, B, { phone: '010-1111-2222' })).status, 403); assert.equal((await callA('PUT', MY + '/enabled', B, { enabled: true })).status, 403);
    assert.equal((await svc.getSettings('ADV1')).phone, '', '회사 기본 번호는 그대로');
    assert.equal((await callA('PUT', MY + '/work', B, { sheetId: ow.sheetId, tabName: ow.tabName, phone: '010-3333-4444' })).status, 403, '다른 브랜드 작업은 못 씀');
    assert.equal(await wphone(ow), '');
    await svc.setWorkPhone({ advertiserId: 'ADV1', sheetId: bw1.sheetId, tabName: bw1.tabName, phone: '010-8888-0001', by: '먼저' });
    const fill = await callA('PUT', MY + '/fill-missing', B, { phone: '010-4444-5555' }); assert.equal(fill.status, 200);
    assert.equal(await wphone(bw1), '01088880001', '이미 번호가 있는 작업은 건드리지 않는다'); assert.equal(await wphone(bw2), '01044445555'); assert.equal(await wphone(ow), '');
    assert.equal(fill.body.needsGate, false);
    assert.ok(!/01088880001|01044445555|010-8888-0001|010-4444-5555/.test(JSON.stringify(fill.body)), '브랜드 응답에 번호 원문 없음');
    assert.equal(fill.body.works.find(x => x.tabName === '브랜드작업1').phoneMasked, '010-****-0001');
    assert.equal((await q(`SELECT updated_by FROM trackb_work_notify_phones WHERE sheet_id=$1`, [bw2.sheetId])).rows[0].updated_by, '광고주(브랜드링크:브랜드A)');
    assert.equal((await callA('PUT', MY + '/fill-missing', null, { phone: '010-1111-2222' })).status, 403, '업체 접속은 채우기 길을 못 씀');
    // 회사 기본 번호가 생기면 브랜드 입력 창은 없다
    await q(`DELETE FROM trackb_work_notify_phones`); await callA('PUT', MY, null, { phone: '010-1234-5678' });
    assert.equal((await callA('GET', MY, B)).body.needsGate, false);
  });
  await ok('브랜드 채우기 — 읽은 뒤 쓰는 사이 다른 세션이 넣은 작업별 번호를 덮지 않는다(쓰는 순간 «없을 때만» · 리뷰 지적 P2)', async () => {
    await fresh(); await resetAdv();
    const w1 = await mkWork({ title: '경합작업1', rows: [filled()] }), w2 = await mkWork({ title: '경합작업2', rows: [filled()] });
    // 두 작업 모두 번호 없음을 읽은 뒤, 첫 쓰기 직전에 다른 세션이 w1 에 번호를 넣는다
    let raced = false;
    const db = { query: async (sql, prm) => {
      if (!raced && /INSERT INTO trackb_work_notify_phones/.test(sql)) { raced = true; await q(`INSERT INTO trackb_work_notify_phones (sheet_id, tab_name, phone, updated_by, updated_at) VALUES ($1,$2,'01099990000','다른세션',NOW())`, [prm[0], prm[1]]); }
      return q(sql, prm);
    } };
    const r = await svc.advertiserFillMissing({ advertiserId: 'ADV1', phone: '010-4444-5555', by: '브랜드' }, db);
    assert.equal(raced, true);
    const ph = async w => (await q(`SELECT phone FROM trackb_work_notify_phones WHERE sheet_id=$1 AND tab_name=$2`, [w.sheetId, w.tabName])).rows.map(x => x.phone);
    const got = [...(await ph(w1)), ...(await ph(w2))];
    assert.ok(got.includes('01099990000'), '먼저 들어온 다른 세션 번호가 남는다');
    assert.equal(got.filter(x => x === '01044445555').length, 1, '채우기는 빈 작업 하나에만');
    assert.equal(r.filled, 1, '실제로 넣은 것만 센다');
    // 일반 저장(광고주 본인 작업별 저장)은 종전대로 덮어쓴다
    await svc.setWorkPhone({ advertiserId: 'ADV1', sheetId: w1.sheetId, tabName: w1.tabName, phone: '010-1212-3434', by: '본인' });
    assert.deepEqual(await ph(w1), ['01012123434']);
  });
  await ok('엔드투엔드 — 광고주가 번호를 넣으면 자동 점검이 그 번호로 한 번 보낸다(단일 출처 resolveRecipient)', async () => {
    await fresh(); await resetAdv(); reset(); process.env.WORK_DEPLOY_NOTIFY_ENABLED = '1'; process.env.WORK_DEPLOY_TEMPLATE_ID = TPL;
    await mkWork({ title: '끝난작업', rows: [filled(), filled()] });
    await svc.runSweep({ now: KST_NOW }); assert.equal(provider.calls.length, 0, '번호 전에는 안 감');
    await callA('PUT', MY, null, { phone: '010-6666-7777' });
    await q(`DELETE FROM trackb_deploy_notify_sends`);
    await svc.runSweep({ now: KST_NOW }); assert.equal(provider.calls.length, 1); assert.equal(provider.calls[0].to, '01066667777');
  });
  await ok('직원 읽기 응답(staffView)은 번호 원문이 없다 · 광고주 소비처는 이 파일의 advertiser* 함수뿐 — 직원 라우트 본문에 쓰기 함수 호출이 없다', async () => {
    const rs = fs.readFileSync(path.join(SERVER, 'src/routes/trackB.routes.js'), 'utf8');
    const a = rs.indexOf("router.get('/advertiser-notify/:advertiserId'"), b = rs.indexOf('// ── 광고주 본인 설정(결정 520)');
    const staffBlk = rs.slice(a, b);
    assert.ok(a > 0 && b > a);
    assert.ok(!/saveSettings|setWorkPhone|advertiserSet|advertiserFill/.test(staffBlk.replace(/\/\/.*$/gm, '')), '직원 구간에 쓰기 함수 호출 없음');
    assert.ok(/router\.put\('\/advertiser-notify\/:advertiserId', authMiddleware, _DEPLOY_NOTIFY_STAFF_WRITE_BLOCK\)/.test(staffBlk) && /router\.put\('\/advertiser-notify\/:advertiserId\/work', authMiddleware, _DEPLOY_NOTIFY_STAFF_WRITE_BLOCK\)/.test(staffBlk));
    const my = rs.slice(b, rs.indexOf("router.post('/advertiser-notify/:advertiserId/test'"));
    assert.ok(/advertiser_id\) \|\| ''\)\.trim\(\)/.test(my) && !/req\.(body|params|query)\.advertiser/i.test(my) && !/\(req\.body \|\| \{\}\)\.advertiser/i.test(my), '업체는 토큰에서만');
    assert.ok(/_ensureThreadScope\(req, sheetId, tabName\)/.test(my) && /_ensureThreadScope\(req, w\.sheetId, w\.tabName\)/.test(my), '작업별 쓰기·목록 모두 스레드와 같은 스코프 게이트');
    const view = await svc.staffView('ADV1'); assert.ok(!/\d{8}/.test(JSON.stringify(view).replace(/\d{4}-\d{2}-\d{2}/g, '')), '숫자 8자리 이상 없음(원문 번호 없음)');
  });
  if (server) server.close();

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
  const html = HTML;
  const vm = require('vm');
  function fnSrc(name) {
    const m = new RegExp('(?:async )?function ' + name + '\\(').exec(html); assert.ok(m, '없음: ' + name);
    let i = html.indexOf('{', m.index), d = 0;
    for (; i < html.length; i++) { if (html[i] === '{') d++; else if (html[i] === '}' && --d === 0) return html.slice(m.index, i + 1); }
    assert.fail('닫히지 않음: ' + name);
  }
  await ok('로그아웃 — 앞 업체 알림 상태·창을 지우고 늦게 온 앞 세션 응답은 버린다(같은 탭 다른 업체 로그인 · 리뷰 지적 P1)', async () => {
    assert.ok(/function logout\(\)\{\n[^\n]*\n\s*if\(typeof _advNtReset==='function'\) _advNtReset\(\);/.test(html), 'logout 이 _advNtReset 을 부른다');
    let removed = 0, resolveGet;
    const ctx = vm.createContext({ STATE: { role: 'advertiser' }, setTimeout: () => 0,
      document: { getElementById: id => id === 'advNtOv' ? { remove: () => { removed++; } } : null },
      api: () => new Promise(r => { resolveGet = r; }) });
    vm.runInContext("let _advNt={data:null,failed:false,loading:false,busy:false,msg:'',wmsg:'',open:'',tries:0,gen:0};\n" + ['_advNtReset', '_advNtBoot', '_advNtPut'].map(fnSrc).join('\n') + '\nfunction _advNtBtnSync(){}\nfunction _advNtOpen(k){ globalThis.__opened=k; }', ctx);
    vm.runInContext("_advNt.data={ok:true,needsGate:false,works:[{phone:'01011112222'}]};_advNt.open='panel';", ctx);
    const p = vm.runInContext('_advNtBoot(true)', ctx);
    vm.runInContext('_advNtReset()', ctx);
    assert.equal(removed, 1, '창을 지운다'); assert.equal(vm.runInContext('_advNt.data', ctx), null, '앞 업체 번호·작업 목록을 지운다');
    resolveGet({ ok: true, needsGate: true, works: [] }); await p;
    assert.equal(vm.runInContext('_advNt.data', ctx), null, '늦게 온 앞 세션 응답은 버린다'); assert.equal(ctx.__opened, undefined, '앞 세션 응답으로 입력 창을 띄우지 않는다');
    const p2 = vm.runInContext("_advNtPut('',{phone:'010'})", ctx); vm.runInContext('_advNtReset()', ctx); resolveGet({ ok: true, needsGate: false });
    assert.equal((await p2).stale, true); assert.equal(vm.runInContext('_advNt.data', ctx), null);
    assert.equal((html.match(/if\(r&&r\.stale\) return;/g) || []).length, 4, '저장 네 곳 모두 로그아웃 뒤 응답은 아무것도 안 한다');
  });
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
  await ok('입력 중 자동 서식 000-0000-0000 — 가로바 없이 쳐도 채워지고 · 11자리 넘게 안 받고 · 커서는 숫자 기준으로 유지 · 번호 칸 4곳 모두 연결', async () => {
    const ctx = vm.createContext({}); vm.runInContext(fnSrc('_ovmNotifyPhoneLive') + fnSrc('_ovmNotifyPhoneInput'), ctx);
    const live = v => vm.runInContext(`_ovmNotifyPhoneLive(${JSON.stringify(v)})`, ctx);
    assert.equal(live('010'), '010'); assert.equal(live('0101'), '010-1'); assert.equal(live('0101234'), '010-1234');
    assert.equal(live('01012345'), '010-1234-5'); assert.equal(live('01012345678'), '010-1234-5678');
    assert.equal(live('010-1234-5678'), '010-1234-5678'); assert.equal(live('010123456789'), '010-1234-5678'); assert.equal(live('010 12a34'), '010-1234');
    // 가운데에 숫자를 끼워 넣어도 커서가 그 숫자 바로 뒤에 남는다
    const el = { value: '010-1234-567', selectionStart: 5, set: null, setSelectionRange(a) { this.set = a; } };
    el.value = '010-19234-567'; el.selectionStart = 6;   // '1' 뒤에 '9' 입력
    ctx.el = el; vm.runInContext('_ovmNotifyPhoneInput(el)', ctx);
    assert.equal(el.value, '010-1923-4567'); assert.equal(el.set, 6);
    assert.equal((html.match(/maxlength="13" oninput="_ovmNotifyPhoneInput\(this\)"/g) || []).length, 4, '직원 시험 발송 칸 1 + 광고주 입력 창 · 기본 번호 · 작업별 번호 칸 3');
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

  await ok('직원 서랍 화면은 읽기 전용 — 번호 입력 칸·저장·스위치 없음 · 가린 번호 · 가는 곳 문구 · 시험 발송 칸만 남는다', async () => {
    const ctx = vm.createContext({ esc: s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])), _ovmNotifyState: null });
    vm.runInContext(['_ovmNotifyPhoneOk', '_ovmNotifyFmtPhone', '_ovmNotifyMask', '_ovmNotifyWhere', '_ovmNotifyHtml'].map(fnSrc).join('\n') + '\nconst _OVM_NT_STATE={};const _OVM_NT_REASON={};', ctx);
    const eff = { work: { source: 'work', phoneMasked: '010-****-0001', reason: '' }, def: { source: 'default', phoneMasked: '010-****-5678', reason: '' }, off: { source: '', phoneMasked: '', reason: 'disabled' }, none: { source: '', phoneMasked: '', reason: 'no_phone' } };
    const state = (e1, e2, on = true, hasPhone = true) => ({ advId: 'A', loading: false, err: '', settings: { enabled: on, hasPhone, phoneMasked: hasPhone ? '010-****-5678' : '' }, recent: [], templateReady: true, sweepOn: true, worksFromServer: true, msg: '',
      works: [{ sheetId: 'S', tabName: 'T1', title: '작업 하나(쿠팡)', hasOwn: true, phoneMasked: '010-****-0001', effective: e1 }, { sheetId: 'S', tabName: 'T2', title: '작업 둘', hasOwn: false, phoneMasked: '', effective: e2 }] });
    ctx._ovmNotifyState = state(eff.work, eff.def);
    const h = vm.runInContext("_ovmNotifyHtml({id:'A'})", ctx);
    assert.ok(!/id="ovmNtPhone"|data-ntw|ovmNtSave|_ovmNotifySave|_ovmNotifyToggle|_ovmNotifyWorkSave|class="tgl/.test(h), '번호 입력·저장·스위치 없음');
    assert.equal((h.match(/<input/g) || []).length, 1, '입력 칸은 시험 발송 번호 하나');
    assert.ok(h.includes('id="ovmNtTestPhone"') && h.includes('onclick="_ovmNotifyTest()"'));
    assert.ok(h.includes('010-****-5678') && h.includes('010-****-0001') && h.includes('보내는 곳 010-****-0001 · 작업별 번호') && h.includes('보내는 곳 010-****-5678 · 기본 번호'));
    assert.ok(h.includes('업체가 광고주 화면에서 직접') && h.includes('직원은 바꿀 수 없고'));
    ctx._ovmNotifyState = state(eff.off, eff.off, false);
    assert.ok(vm.runInContext("_ovmNotifyHtml({id:'A'})", ctx).includes('보내지 않음 · 업체가 알림을 꺼 둠'));
    ctx._ovmNotifyState = state(eff.none, eff.none, true, false); ctx._ovmNotifyState.works.forEach(w => { w.hasOwn = false; });
    const hn = vm.runInContext("_ovmNotifyHtml({id:'A'})", ctx);
    assert.ok(hn.includes('보내지 않음 · 업체가 아직 번호를 넣지 않음') && hn.includes('이 업체는 아직 번호를 넣지 않아 알림이 나가지 않습니다') && hn.includes('아직 없음'));
    // 옛 서버(원문 번호)여도 화면은 가려서만 그린다
    const ca = vm.createContext({ _ovmNotifyState: { works: [] } }); vm.runInContext(fnSrc('_ovmNotifyMask') + fnSrc('_ovmNotifyApplyWorks'), ca);
    ca._r = { works: [{ sheetId: 'S', tabName: 'T', phone: '01077770001', effective: { source: 'work', phone: '01077770001', reason: '' } }] };
    vm.runInContext('_ovmNotifyApplyWorks(_r)', ca);
    assert.equal(ca._ovmNotifyState.works[0].phoneMasked, '010-****-0001'); assert.equal(ca._ovmNotifyState.works[0].effective.phoneMasked, '010-****-0001');
    assert.ok(!/01077770001/.test(JSON.stringify(ca._ovmNotifyState.works)), '원문이 상태에 남지 않는다');
    assert.ok(!/async function _ovmNotifySave|async function _ovmNotifyWorkSave|function _ovmNotifyToggle|advertiser-notify\/'\+encodeURIComponent\([a-z.]+\)(\+'\/work')?,\{method:'PUT'/.test(html), '직원 화면에 쓰기 호출이 없다');
  });
  await ok('★ 버튼 변수 `<열쇠>&k=<코드>` → 화면 boot 의 k 되찾기가 서버 좌표로 `_advWorkLinkUrl`(결정 419) 주소를 다시 만든다(드리프트 가드)', async () => {
    const i = html.indexOf("const advk=(location.hash||'').match("), j = html.indexOf('const advm=', i);
    assert.ok(i > 0 && j > i, 'boot 의 k 처리 블록');
    const blk = html.slice(i, j);
    assert.ok(/\/\[#&\]k=\(\[A-Za-z0-9_-\]\{8,64\}\)\(\?:&\|\$\)\//.test(blk), '`&k=` 도 받는 정규식');
    assert.ok(/advertiser-work-link\/resolve/.test(blk) && /_advWorkLinkUrl\(rk\.token,w\)/.test(blk), '서버 되찾기 → 419 주소로 바꿔 기존 교환·작업 열기');
    for (const tok of ['abc123', 'Ab-_9xYz0123456789AbCdEfGhIjKlMn']) assert.ok(/^[A-Za-z0-9_-]+$/.test(encodeURIComponent(tok)));
  });
  await ok('옛 화면 + 새 서버·새 화면 + 옛 서버 — 화면이 works 없으면 종전 목록으로 접는다 · 서버 GET 은 기존 필드를 그대로 둔다', async () => {
    assert.ok(/if\(r&&Array\.isArray\(r\.works\)\)/.test(html));
    const rs = fs.readFileSync(path.join(SERVER, 'src/routes/trackB.routes.js'), 'utf8');
    assert.ok(/res\.json\(\{ ok: true, settings: view\.settings, recent, works: view\.works,\s*\n\s*templateReady/.test(rs));
  });

  await ok('화면: 입력 창은 닫기·Esc·바깥 클릭이 없고(로그아웃만) · 설정창만 닫힘 규칙을 등록 · 설정 조회가 실패해도 화면을 막지 않는다(fail-open) · 입력 창 조건은 서버 needsGate 하나', async () => {
    const gateFn = fnSrc('_advNtGateHtml');
    assert.ok(!/_advNtClose|aria-label="닫기"/.test(gateFn) && /logout\(\)/.test(gateFn) && /저장하고 시작/.test(gateFn));
    assert.ok(/그날 체험단 투입이 모두 끝나면 카카오 알림톡을 1통/.test(gateFn) && /버튼을 누르면 그 작업 화면이 바로 열립니다/.test(gateFn) && /동의한 것으로 봅니다/.test(gateFn) && /알림 설정/.test(gateFn));
    const openFn = fnSrc('_advNtOpen');
    assert.ok(/if\(kind==='panel'\) _ovCloseRule\(/.test(openFn), '설정창만 닫힘 규칙 등록');
    assert.ok(/if\(_advNt\.open==='gate'&&_advNt\.data&&_advNt\.data\.needsGate\) return;/.test(fnSrc('_advNtClose')), '입력 창은 번호가 있어야만 닫힌다');
    const calls = []; const store = {};
    const mk = (apiImpl) => { const ctx = vm.createContext({ STATE: { role: 'advertiser' }, $: () => ({ textContent: '' }), api: apiImpl, setTimeout: () => 0, toast() {}, document: { getElementById: () => null, createElement: () => ({ setAttribute() {}, querySelector: () => null, remove() {} }), body: { appendChild() {} } }, _ovCloseRule() {}, esc: x => x });
      vm.runInContext('let _advNt={data:null,failed:false,loading:false,busy:false,msg:"",wmsg:"",open:"",tries:0};\n' + ['_advNtBtnSync', '_advNtBoot'].map(fnSrc).join('\n') + '\nfunction _advNtOpen(k){ globalThis.__opened=k; }', ctx); return ctx; };
    let c = mk(async () => { throw new Error('404'); }); await vm.runInContext('_advNtBoot()', c);
    assert.equal(vm.runInContext('_advNt.failed', c), true); assert.equal(c.__opened, undefined, '조회 실패 = 창을 띄우지 않는다(화면을 영영 막지 않는다)');
    c = mk(async () => ({ ok: true, needsGate: true, works: [] })); await vm.runInContext('_advNtBoot()', c); assert.equal(c.__opened, 'gate');
    c = mk(async () => ({ ok: true, needsGate: false, enabled: false, works: [] })); await vm.runInContext('_advNtBoot()', c); assert.equal(c.__opened, undefined, '번호가 있으면(꺼 둔 경우 포함) 창이 안 뜬다');
    c = mk(async () => ({ ok: true, settings: {} })); await vm.runInContext('_advNtBoot()', c); assert.equal(vm.runInContext('_advNt.failed', c), true, '옛 서버 응답(needsGate 없음)은 실패로 접고 막지 않는다');
  });

  console.log(`\n${passed} passed`);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
