/**
 * workTabDelete.test.js — 회귀가드: 작업(탭) 통째 삭제 (admin/master 전용)
 * 실행: node tests/workTabDelete.test.js
 *
 * 이 기능은 **되돌릴 수 없다**. 그래서 이 가드가 고정하는 것 다섯.
 *  A. **표 분류 전수** — (sheet_id, tab_name) 을 가진 표는 전부 DELETE_TABLES ∪ MONEY_TABLES ∪
 *     KEEP_TABLES 에 있어야 한다. 새 표가 생겼는데 분류가 없으면 여기서 빨개진다("지워야 하는데
 *     남는" 잔재도, "지우면 안 되는데 지워지는" 사고도 이 자리에서 막는다).
 *     KEEP_TABLES = 작업이 사라진 뒤에도 **일부러 남기는** 표(묘비 134). 세 목록은 서로 겹치지
 *     않고, KEEP 에 있는 표 이름은 삭제 경로 어디에서도 DELETE 대상이 되지 않는다.
 *  B. **돈 기록은 두 번째 확인으로만 지워진다**(사용자 확정 2026-08-19) — 일반 요청은 **쓰기 0건**으로
 *     거부하고, `forcePayment:true` 일 때만 함께 지운다. 지울 때는 **대조 이력(119, RESTRICT)을
 *     먼저** 지워야 FK 로 튕기지 않고, **회차(payment_batches) 자체는 남긴다**(한 회차가 여러 작업).
 *  C. **확인 없이는 아무것도 안 지운다** — confirm !== true 면 DELETE 쿼리 0.
 *  D. **곁다리 정리의 방향** — 작업오더는 링크만 해제(삭제 금지) · 공고는 보관(삭제 금지) ·
 *     업체 소유는 gid 를 모르면 손대지 않는다 · 시트 등록행은 남은 탭이 없을 때만.
 *  E. **게이트·화면 배선** — 라우터는 adminOrMaster, 화면 버튼은 master/admin 에만, onclick 은 인덱스만.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const read = p => fs.readFileSync(path.join(__dirname, '..', '..', p), 'utf8');
const readSrv = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

let passed = 0;
const ok = (name, cond, extra) => { assert(cond, name + (extra ? ' — ' + extra : '')); passed++; console.log('  ✓ ' + name); };

const svc = require('../src/services/workTabDelete.service');
const { DELETE_TABLES, MONEY_TABLES, KEEP_TABLES } = svc;

/* ── A. 표 분류 전수 ─────────────────────────────────────────────────────── */
console.log('\n[A] (sheet_id, tab_name) 표 전수 분류');
{
  const dir = path.join(__dirname, '..', 'migrations');
  const sql = fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort()
    .map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  const found = new Set();
  const re = /CREATE TABLE IF NOT EXISTS (\w+)\s*\(([\s\S]*?)\n\);/g;
  let m;
  while ((m = re.exec(sql))) {
    const cols = m[2].split('\n').map(s => s.trim());
    if (cols.some(c => /^sheet_id\b/.test(c)) && cols.some(c => /^tab_name\b/.test(c))) found.add(m[1]);
  }
  ok('마이그레이션에서 표를 찾는다', found.size >= 30, String(found.size));
  const keep = KEEP_TABLES.map(x => x.table);
  const classified = new Set([...DELETE_TABLES, ...MONEY_TABLES.map(x => x.table), ...keep]);
  const unclassified = [...found].filter(t => !classified.has(t));
  ok('★ 분류 없는 표가 없다(새 표가 생기면 여기서 잡힌다)', unclassified.length === 0, unclassified.join(','));
  const ghost = [...classified].filter(t => !found.has(t));
  ok('★ 존재하지 않는 표를 지우려 하지 않는다', ghost.length === 0, ghost.join(','));

  /* ── 세 번째 분류(남기는 표)가 도피처가 되지 않게 못을 박는다 ──
     "분류 없음"을 없애려고 KEEP 에 던져 넣으면 가드는 초록인데 잔재는 남는다.
     그래서 ① 겹침 금지 ② 사유 필수 ③ 삭제 경로가 진짜로 안 건드리는지까지 본다. */
  ok('★ 남기는 표는 삭제·돈 목록과 겹치지 않는다(분류는 하나뿐)',
    !keep.some(t => DELETE_TABLES.includes(t) || MONEY_TABLES.some(m2 => m2.table === t)));
  ok('★ 남기는 표마다 "왜 남기는가"가 적혀 있다(빈 도피처 금지)',
    KEEP_TABLES.length > 0 && KEEP_TABLES.every(x => x.table && String(x.why || '').trim().length >= 10));
  {
    const src = readSrv('src/services/workTabDelete.service.js');
    const bad = keep.filter(t => new RegExp('DELETE FROM ' + t + '\\b').test(src));
    ok('★★ 남기는 표를 지우는 문장이 코드에 없다', bad.length === 0, bad.join(','));
  }
  ok('★ 묘비는 남기는 쪽이다(작업이 사라진 뒤에야 쓸모가 생긴다)',
    keep.includes('orphan_capture_tombstones'));
  /* ── 묘비 기록 계약(결정 064) — 2026-10-22 orphanCaptureCleanup.test.js 에서 옮김(결정 272) ──
     고아 캡처 정리 창구·서비스는 지웠지만 작업 삭제가 묘비를 남기는 코드는 살아 있다.
     그 코드가 작업 삭제를 망가뜨리지 않게 지키던 단언은 의미 그대로 여기서 계속 본다. */
  {
    const src2 = readSrv('src/services/workTabDelete.service.js');
    const del = src2.slice(src2.indexOf('async function deleteTask'),
      src2.indexOf('async function findOrphanCampaigns'));
    /* ⚠ `/SAVEPOINT orphan_tomb/` 만 보면 ROLLBACK·RELEASE 줄에도 걸려 생성문을 지워도 초록이다.
         생성문 자체와 **순서**를 고정한다. */
    const iSp  = del.indexOf("query('SAVEPOINT orphan_tomb')");
    const iIns = del.indexOf('INSERT INTO orphan_capture_tombstones');
    ok('★★★ 묘비: 세이브포인트를 실제로 만든다', iSp > 0);
    ok('★★★ 묘비: 세이브포인트가 INSERT 보다 앞(뒤면 감싼 게 아니다)', iSp > 0 && iIns > 0 && iSp < iIns);
    ok('★★ 묘비: 실패하면 catch 안에서 되돌린다(아니면 뒤 DELETE 가 25P02 로 죽어 작업 삭제 전체가 롤백)',
      /catch \(tombErr\) \{[\s\S]{0,300}ROLLBACK TO SAVEPOINT orphan_tomb/.test(del));
    ok('★ 묘비: 성공하면 해제한다', /RELEASE SAVEPOINT orphan_tomb/.test(del));
    ok('★★ 묘비 기록이 DELETE_TABLES 루프보다 앞(뒤면 읽을 원장이 없다)',
      iIns > 0 && iIns < del.indexOf('for (const t of DELETE_TABLES)'));
    ok('★ 묘비 실패가 삭제를 막지 않는다(fail-soft)', /캡처 묘비 기록 실패\(삭제는 계속\)/.test(src2));
    ok('★ 묘비 재실행 안전(같은 파일 두 번 안 남긴다)', /ON CONFLICT \(file_id\) DO NOTHING/.test(src2));
    ok('★ 이미 휴지통 처리된 파일은 묘비에 안 남긴다', /slot_key,''\) <> 'trashed'/.test(src2));
    const mig = readSrv('migrations/134_orphan_capture_tombstones.sql');
    ok('묘비 표 마이그레이션 존속(file_id 유니크)',
      /CREATE TABLE IF NOT EXISTS orphan_capture_tombstones/.test(mig) && /uq_orphan_tombstone_file/.test(mig));
  }
  ok('삭제 목록에 중복이 없다', new Set(DELETE_TABLES).size === DELETE_TABLES.length);
  ok('★ 등록행(tab_configs)이 마지막(자식 → 부모 순서 계약)',
    DELETE_TABLES[DELETE_TABLES.length - 1] === 'tab_configs');
  ok('★ 돈 표는 삭제 목록에 없다(분류 겹침 금지)',
    !MONEY_TABLES.some(m2 => DELETE_TABLES.includes(m2.table)));
  for (const need of ['payment_batch_items', 'payment_records', 'manual_payment_marks', 'unconfirmed_transfer_reviews']) {
    ok(`돈 표 ${need} 는 보호 목록에 있다(완화 금지)`, MONEY_TABLES.some(x => x.table === need));
  }
}

/* ── 스텁 pool ──────────────────────────────────────────────────────────── */
function stubPool(handler) {
  const log = [];
  const client = {
    query: async (text, params) => { log.push({ text: String(text), params }); return handler(String(text), params) || { rows: [], rowCount: 0 }; },
    release() { this.released = true; },
  };
  const pool = {
    log, client,
    query: (t, p) => client.query(t, p),
    connect: async () => client,
  };
  return pool;
}
const countDeletes = log => log.filter(q => /^\s*DELETE\s+FROM/i.test(q.text)).length;
const countWrites = log => log.filter(q => /^\s*(DELETE|UPDATE|INSERT)\b/i.test(q.text)).length;

/* ── B. 돈 기록이 있으면 쓰기 0 ────────────────────────────────────────── */
console.log('\n[B] 입금 기록 — 기본 거부(쓰기 0건) · 두 번째 확인으로만 삭제');
(async () => {
  {
    const pool = stubPool((text) => {
      if (/FROM payment_batch_items/.test(text)) return { rows: [{ n: 3 }] };
      if (/COUNT\(\*\)::int AS n/.test(text)) return { rows: [{ n: 0 }] };
      return { rows: [], rowCount: 0 };
    });
    const out = await svc.deleteTask({ sheetId: 'S', tabName: 'T', confirm: true, pool });
    ok('★ forcePayment 없으면 payment_locked 로 거부', out.ok === false && out.code === 'payment_locked');
    ok('★ 무엇이 걸렸는지 말한다', Array.isArray(out.money) && out.money[0].count === 3);
    ok('★ DELETE 를 한 번도 실행하지 않았다', countDeletes(pool.log) === 0);
    ok('★ 어떤 쓰기도 없다', countWrites(pool.log) === 0);
    ok('ROLLBACK 으로 끝난다', pool.log.some(q => /ROLLBACK/.test(q.text)));
    ok('커넥션을 반납한다', pool.client.released === true);
  }
  {
    // 두 번째 확인(forcePayment) — 돈 기록까지 함께 지운다
    const pool = stubPool((text) => {
      if (/FROM payment_batch_items WHERE/.test(text) && /COUNT/.test(text)) return { rows: [{ n: 2 }] };
      if (/FROM payment_records WHERE/.test(text) && /COUNT/.test(text)) return { rows: [{ n: 1 }] };
      if (/COUNT\(\*\)::int AS n/.test(text)) return { rows: [{ n: 0 }] };
      if (/COALESCE\(NULLIF\(tc\.tab_gid/.test(text)) return { rows: [{ gid: '9' }] };
      return { rows: [], rowCount: 1 };
    });
    const out = await svc.deleteTask({ sheetId: 'S', tabName: 'T', confirm: true, forcePayment: true, by: '만두', pool });
    ok('★ forcePayment:true 면 삭제된다', out.ok === true, JSON.stringify(out && out.code));
    for (const m of MONEY_TABLES) {
      assert(pool.log.some(q => new RegExp(`DELETE FROM ${m.table} WHERE sheet_id=\\$1 AND tab_name=\\$2`).test(q.text)),
        `돈 표 ${m.table} 를 지우지 않았다`);
    }
    passed++; console.log('  ✓ 돈 표 4종도 (sheet_id, tab_name) 으로 지운다');
    const iRec = pool.log.findIndex(q => /DELETE FROM payment_account_mismatch_reconciliations/.test(q.text));
    const iItem = pool.log.findIndex(q => /DELETE FROM payment_batch_items/.test(q.text));
    ok('★ 대조 이력(119, RESTRICT)을 회차 항목보다 **먼저** 지운다', iRec >= 0 && iRec < iItem, `rec=${iRec} item=${iItem}`);
    ok('★ 입금 회차(payment_batches) 자체는 지우지 않는다(한 회차가 여러 작업에 걸린다)',
      !pool.log.some(q => /DELETE FROM payment_batches/i.test(q.text)));
    ok('무엇을 지웠는지 응답이 말한다', Array.isArray(out.paymentDeleted) && out.paymentDeleted.length === 2);
    ok('COMMIT 으로 끝난다', pool.log.some(q => /COMMIT/.test(q.text)));
  }
  {
    // 돈 기록이 없으면 forcePayment 를 줘도 돈 표를 건드리지 않는다
    const pool = stubPool((text) => {
      if (/COUNT\(\*\)::int AS n/.test(text)) return { rows: [{ n: 0 }] };
      if (/COALESCE\(NULLIF\(tc\.tab_gid/.test(text)) return { rows: [{ gid: '' }] };
      return { rows: [], rowCount: 0 };
    });
    const out = await svc.deleteTask({ sheetId: 'S', tabName: 'T', confirm: true, forcePayment: true, pool });
    ok('★ 걸린 돈 기록이 없으면 돈 표에는 손대지 않는다',
      out.ok === true && !pool.log.some(q => /DELETE FROM payment_(batch_items|records)/.test(q.text))
      && !pool.log.some(q => /DELETE FROM payment_account_mismatch_reconciliations/.test(q.text)));
  }

  /* ── C. 확인 없이는 아무것도 안 지운다 ──────────────────────────────── */
  console.log('\n[C] 확인(confirm) 게이트');
  {
    const pool = stubPool(() => ({ rows: [{ n: 0 }], rowCount: 0 }));
    const out = await svc.deleteTask({ sheetId: 'S', tabName: 'T', pool });
    ok('confirm 없으면 confirm_required', out.ok === false && out.code === 'confirm_required');
    ok('★ 쿼리를 한 번도 안 보낸다', pool.log.length === 0);
    const out2 = await svc.deleteTask({ sheetId: 'S', tabName: 'T', confirm: 'true', pool });
    ok('★ 문자열 "true" 는 확인이 아니다(느슨한 비교 금지)', out2.ok === false && out2.code === 'confirm_required');
  }

  /* ── D. 정상 경로 · 곁다리 정리의 방향 ─────────────────────────────── */
  console.log('\n[D] 정상 삭제 — 표별 DELETE · 링크 해제 · 공고 보관');
  {
    const pool = stubPool((text) => {
      if (/COUNT\(\*\)::int AS n/.test(text)) return { rows: [{ n: 0 }] };
      if (/COALESCE\(NULLIF\(tc\.tab_gid/.test(text)) return { rows: [{ gid: '123' }] };
      // ★ 좁은 조건을 먼저(스텁 매칭 순서 함정 — 넓은 DELETE 분기가 가로챈다)
      if (/^\s*DELETE\s+FROM recruit_campaigns/i.test(text)) return { rows: [], rowCount: 1 };
      if (/^\s*DELETE\s+FROM/i.test(text)) return { rows: [], rowCount: 2 };
      if (/^\s*UPDATE\s+work_orders/i.test(text)) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const out = await svc.deleteTask({ sheetId: 'S', tabName: 'T', confirm: true, by: '만두', pool });
    ok('ok', out.ok === true, JSON.stringify(out));
    for (const tbl of DELETE_TABLES) {
      assert(pool.log.some(q => new RegExp(`DELETE FROM ${tbl} WHERE sheet_id=\\$1 AND tab_name=\\$2`).test(q.text)),
        `표 ${tbl} 를 지우지 않았다`);
    }
    passed++; console.log(`  ✓ 분류된 ${DELETE_TABLES.length}개 표를 모두 (sheet_id, tab_name) 으로 지운다`);
    ok('★ 작업오더는 링크만 해제한다(오더 삭제 금지 — 다시 접수할 수 있어야 한다)',
      pool.log.some(q => /UPDATE work_orders SET linked_tab_sheet_id=''/.test(q.text))
      && !pool.log.some(q => /DELETE FROM work_orders/i.test(q.text)));
    ok('★ 모집공고도 함께 삭제한다(사용자 확정 — 갈 곳 없는 공고를 남기지 않는다)',
      pool.log.some(q => /DELETE FROM recruit_campaigns[\s\S]*linked_sheet_id=\$1/.test(q.text))
      && !pool.log.some(q => /UPDATE recruit_campaigns SET archived_at/.test(q.text)));
    ok('업체 소유는 탭 지정(gid) 행만', pool.log.some(q => /DELETE FROM advertiser_campaigns[\s\S]*tab_gid=\$2/.test(q.text)));
    ok('★ 시트 등록행(campaigns)은 남은 탭이 없을 때만',
      pool.log.some(q => /DELETE FROM campaigns[\s\S]*NOT EXISTS[\s\S]*tab_configs/.test(q.text)));
    ok('★ 동시 삭제·동시 주문을 잠근다(advisory lock)',
      pool.log.some(q => /pg_advisory_xact_lock/.test(q.text)));
    ok('gid 는 표를 지우기 전에 읽는다(지운 뒤에는 알 수 없다)',
      pool.log.findIndex(q => /COALESCE\(NULLIF\(tc\.tab_gid/.test(q.text)) < pool.log.findIndex(q => /^\s*DELETE FROM/i.test(q.text)));
    ok('COMMIT 으로 끝난다', pool.log.some(q => /COMMIT/.test(q.text)));
    ok('결과가 건수를 사실대로 말한다', out.campaignsDeleted === 1 && out.workOrdersUnlinked === 1 && out.totalRows > 0);
  }
  {
    // gid 를 모르면 업체 소유는 건드리지 않는다(빈 값 매칭 = 남의 탭·시트 전체 소유 삭제)
    const pool = stubPool((text) => {
      if (/COUNT\(\*\)::int AS n/.test(text)) return { rows: [{ n: 0 }] };
      if (/COALESCE\(NULLIF\(tc\.tab_gid/.test(text)) return { rows: [{ gid: null }] };
      return { rows: [], rowCount: 0 };
    });
    const out = await svc.deleteTask({ sheetId: 'S', tabName: 'T', confirm: true, pool });
    ok('★ gid 미상이면 advertiser_campaigns 를 건드리지 않는다',
      out.ok === true && !pool.log.some(q => /DELETE FROM advertiser_campaigns/i.test(q.text)));
  }

  /* ── 미리보기는 읽기 전용 ─────────────────────────────────────────── */
  console.log('\n[E] 미리보기 — 쓰기 0건');
  {
    const pool = stubPool((text) => {
      if (/FROM tab_configs tc WHERE/.test(text)) return { rows: [{ sheetId: 'S', tabName: 'T', displayName: 'T', sheetless: true }] };
      if (/COUNT\(\*\)::int AS n/.test(text)) return { rows: [{ n: 1 }] };
      if (/AS "boardRows"/.test(text)) return { rows: [{ boardRows: 0, participants: 0, orders: 0, reviewFiles: 0, roster: 0 }] };
      return { rows: [] };
    });
    const p = await svc.previewTaskDelete({ sheetId: 'S', tabName: 'T', pool });
    ok('ok', p.ok === true);
    ok('★ 쓰기 쿼리 0건', countWrites(pool.log) === 0);
    ok('돈 기록이 있으면 blocked 로 알린다', p.blocked === true && p.money.length === MONEY_TABLES.length);
    ok('지워질 표·행 수를 돌려준다', p.totalRows === DELETE_TABLES.length && p.tables.length === DELETE_TABLES.length);
  }
  {
    const pool = stubPool(() => ({ rows: [] }));
    let threw = null;
    try { await svc.previewTaskDelete({ sheetId: '', tabName: 'T', pool }); } catch (e) { threw = e; }
    ok('빈 인자는 bad_args', threw && threw.code === 'bad_args');
  }

  /* ── F. 구글시트 무접촉 ───────────────────────────────────────────── */
  console.log('\n[F] 시트 무접촉 · 라우터 · 화면 배선');
  {
    const src = readSrv('src/services/workTabDelete.service.js');
    /* ⚠ 2026-08-21 사용자 확정으로 **드라이브는 이 축에서 빠졌다** — 작업을 지울 때 그 작업의
       캡처 폴더도 함께 치운다(별도 체크 · 휴지통만 · 공유 폴더 건너뜀은 아래 절이 고정한다).
       **구글시트 무접촉은 그대로** — 시트 탭 삭제는 여전히 이 기능의 일이 아니다. */
    ok('★ 시트 API 를 부르지 않는다(사용자 확정 — 시트 탭 삭제는 이 기능의 일이 아니다)',
      !/sheets\.service|getSpreadsheetMeta|batchUpdate|writeSheet\(|clearSheetValues/.test(src));
    ok('★ 큐에 넣지 않는다(시트 쓰기 경로 0)', !/enqueue\(/.test(src));
    // ★ 결정 332: 종류 변경 판정(kindChangeReasons)도 같은 함수를 탄다 · 결정 387: 오더 삭제 영향 예측(predictCleanup)도 —
    //   호출 4곳(미리보기·실행·종류 변경·삭제 영향 예측) + 정의 1
    ok('돈 집계는 한 함수(_moneyRows) — 미리보기·실행·종류 변경·삭제 영향 예측이 같은 판정',
      (src.match(/function _moneyRows/g) || []).length === 1
      && (src.match(/_moneyRows\(/g) || []).length === 5);
  }
  {
    const router = require('../src/routes/trackB.routes');
    for (const [method, p] of [['get', '/work-tab/delete-preview'], ['post', '/work-tab/delete']]) {
      const layer = (router.stack || []).find(l => l.route && l.route.path === p);
      ok(`${method.toUpperCase()} ${p} 등록`, !!layer && !!layer.route.methods[method]);
      const names = layer.route.stack.map(s => s.name);
      ok(`${p} — authMiddleware 를 먼저 탄다`, names[0] === 'authMiddleware', names.join(','));
      // ★ 결정 428(사용자 확정 2026-11-25): AE(staff)도 작업 삭제 — 게이트는 내부 직원(internalMiddleware) · 광고주는 여전히 차단.
      ok(`${p} — 내부 직원 게이트(internalMiddleware · 광고주 차단)`, names.includes('internalMiddleware'), names.join(','));
      ok(`${p} — editorOnly 등 다른 게이트로 바꾸지 않았다`, !names.some(n => /editorOnly/i.test(n)));
    }
    const src = readSrv('src/routes/trackB.routes.js');
    const i = src.indexOf("router.post('/work-tab/delete'");
    const body = src.slice(i, src.indexOf('\nrouter.', i + 10));
    ok('★ confirm 은 엄격 비교로 서버에서 다시 판정한다', /confirm:\s*b\.confirm\s*===\s*true/.test(body));
    ok('★★ 입금 기록까지 지우는 확인(forcePayment)은 관리자만 — AE 가 보내도 접힌다(결정 428)',
      /forcePayment:\s*b\.forcePayment\s*===\s*true\s*&&\s*\['master',\s*'admin'\]\.includes\(_role\(req\)\)/.test(body));
    ok('거부 사유는 400대로(500 마스킹에 묻히지 않는다)', /payment_locked[\s\S]{0,120}status\(/.test(body));
  }
  {
    const WD = read('frontend/workdesk.html');
    ok('★ 버튼은 내부 직원(master/admin/staff)에만(서버 internalMiddleware 와 1:1 — 결정 428)',
      /function _taskDelAllowed\(\)\{\s*return STATE\.role==='master'\|\|STATE\.role==='admin'\|\|STATE\.role==='staff';/.test(WD));
    ok('★★ 입금 기록이 걸린 작업은 AE 화면에 삭제 버튼 없이 사유만(서버 forcePayment 접기와 1:1)',
      /if\(j\.blocked && !_taskDelAdmin\(\)\)\{[\s\S]{0,1200}관리자만[\s\S]{0,400}_tdClose\(\)">닫기<\/button><\/div>`\);\s*return;/.test(WD));
    ok('[⋯] 셀은 _taskDelAllowed 를 본다', /_taskMoreCell\(i\)\{[\s\S]{0,200}_taskDelAllowed\(\)/.test(WD));
    ok('행에 [⋯] 칸이 붙어 있다', /\$\{tdFinish\}\$\{_taskMoreCell\(i\)\}/.test(WD));
    ok('★ onclick 은 인덱스만(시트발 탭명 보간 금지)',
      /openTaskMenu\(\$\{i\},this\)/.test(WD) && !/openTaskMenu\('/.test(WD)
      && /openTaskDelete\(\$\{i\}\)/.test(WD) && !/openTaskDelete\('/.test(WD));
    ok('★ 메뉴는 body 직속(표는 가로 스크롤 컨테이너라 안에 그리면 잘린다)',
      /id='tmMenu'[\s\S]{0,200}document\.body\.appendChild\(m\)/.test(WD));
    ok('★ 바깥 클릭 닫기는 캡처 단계(항목 onclick 의 stopPropagation 을 넘어야 한다)',
      /document\.addEventListener\('click',[\s\S]{0,160}_closeTaskMenu\(\);\s*\},true\)/.test(WD));
    ok('★ 전역 리스너는 1회만(열 때마다 걸면 겹쳐 쌓인다)', /_tmBound=true/.test(WD)
      && (WD.match(/_tmBound=true/g) || []).length === 1);
    ok('★ 실행 전 미리보기를 먼저 부른다', /openTaskDelete[\s\S]{0,900}work-tab\/delete-preview/.test(WD));
    ok('★ 확인 체크 전에는 실행 버튼이 잠겨 있다', /id="tdGo" disabled/.test(WD));
    ok('★ 되돌릴 수 없음을 문장으로 말한다', /영구히 삭제/.test(WD) && /되돌릴 수 없습니다/.test(WD));
    ok('★ 입금 기록이 걸리면 사유와 대안([🏁 마감])을 말한다',
      /입금 기록이 걸려 있습니다/.test(WD) && /이중 송금/.test(WD) && /\[🏁 마감\]/.test(WD));
    ok('★ 입금 기록 삭제는 **별도 버튼 + 별도 체크**로만(일반 삭제 버튼으로는 안 열린다)',
      /_tdGo\(true\)/.test(WD) && /입금 기록까지 삭제/.test(WD) && /id="tdOk"[\s\S]{0,400}_tdGo\(true\)/.test(WD));
    ok('★ 일반 경로는 forcePayment 없이 보낸다', /forcePayment:forcePayment===true/.test(WD));
    ok('★ 미리보기 이후 입금이 생기면(TOCTOU) 확인 화면을 다시 그린다',
      /payment_locked[\s\S]{0,160}openTaskDelete\(i\)/.test(WD));
    ok('★ 미리보기 실패는 "삭제 가능"으로 위장하지 않는다',
      /확인하지 못한 상태로는 지우지 않습니다/.test(WD));
    ok('★ 화면이 "공고도 함께 삭제된다"를 말한다(조용한 파괴 금지)',
      /모집공고 \$\{\(j\.campaigns\|\|\[\]\)\.length\}건<\/b>도 <b>함께 삭제<\/b>/.test(WD));
    /* ⚠ 고정 길이 창(_tdGo…{0,1200})으로 보면 그 사이에 줄이 늘어나는 순간 조용히 빨개진다
       (드라이브 결과 고지가 들어오며 밟았다). 함수 본문을 잘라서 본다. */
    const _tdGoBody = (() => { const i = WD.indexOf('async function _tdGo('); const j = WD.indexOf('\nfunction ', i); return i < 0 ? '' : WD.slice(i, j < 0 ? i + 4000 : j); })();
    ok('삭제 후 목록을 다시 읽는다', /loadTabs\(\)/.test(_tdGoBody));
    ok('확인창은 바깥 클릭으로 닫히지 않는다(실수 클릭 보호)', /_tdShell[\s\S]{0,600}바깥 클릭으로 닫지 않는다/.test(WD));
  }

  /* ── G. 지워진 작업의 남은 공고 정리 ─────────────────────────────── */
  console.log('\n[G] 지워진 작업의 남은 공고 정리');
  {
    const src = readSrv('src/services/workTabDelete.service.js');
    const i = src.indexOf('const ORPHAN_CAMPAIGN_WHERE');
    const where = src.slice(i, src.indexOf('`;', i));
    ok('★ 연결 시트·탭이 **둘 다 적힌** 공고만(빈 값 매칭은 멀쩡한 미연결 공고를 지운다)',
      /COALESCE\(rc\.linked_sheet_id,''\) <> ''/.test(where) && /COALESCE\(rc\.linked_tab_name,''\) <> ''/.test(where));
    for (const tbl of ['tab_configs', 'index_master', 'raw_sheet_tabs']) {
      ok(`★ ${tbl} 에 없을 때만(하나라도 있으면 그 작업은 살아 있다)`,
        new RegExp(`NOT EXISTS \\(SELECT 1 FROM ${tbl}`).test(where));
    }
    ok('★ 리네임 대비 gid 로도 찾는다(리네임을 삭제로 오인하지 않는다)',
      (where.match(/linked_tab_gid/g) || []).length >= 3);
    ok('판정 SQL 은 한 곳(목록·삭제가 같은 조건을 쓴다)',
      (src.match(/ORPHAN_CAMPAIGN_WHERE/g) || []).length === 3);
  }
  {
    const pool = stubPool(() => ({ rows: [], rowCount: 0 }));
    const out = await svc.deleteOrphanCampaigns({ ids: ['c1'], pool });
    ok('confirm 없으면 거부 · 쿼리 0', out.code === 'confirm_required' && pool.log.length === 0);
    const out2 = await svc.deleteOrphanCampaigns({ ids: [], confirm: true, pool });
    ok('고른 것이 없으면 거부 · 쿼리 0', out2.code === 'empty' && pool.log.length === 0);
  }
  {
    const pool = stubPool((text) => {
      if (/^\s*DELETE FROM recruit_campaigns/.test(text)) return { rows: [{ id: 'c1', title: '고아공고' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const out = await svc.deleteOrphanCampaigns({ ids: ['c1', 'c2'], confirm: true, by: '만두', pool });
    ok('★ 실행도 같은 조건으로 다시 판정한다(낡은 화면 방어)',
      pool.log.some(q => /DELETE FROM recruit_campaigns[\s\S]*NOT EXISTS \(SELECT 1 FROM tab_configs/.test(q.text)));
    ok('★ 지우지 못한 건은 건너뛴 것으로 사실대로 보고한다',
      out.ok === true && out.deleted === 1 && out.skipped === 1 && out.skippedIds[0] === 'c2');
    ok('★ 공고 외의 표는 건드리지 않는다(참여 신청 등은 FK CASCADE 가 처리)',
      !pool.log.some(q => /DELETE FROM (?!recruit_campaigns)/i.test(q.text)));
    ok('COMMIT 으로 끝난다', pool.log.some(q => /COMMIT/.test(q.text)));
  }
  {
    const pool = stubPool(() => ({ rows: [], rowCount: 0 }));
    const list = await svc.findOrphanCampaigns({ pool });
    ok('★ 목록은 읽기 전용(쓰기 0건)', list.ok === true && countWrites(pool.log) === 0);
  }
  {
    const router = require('../src/routes/trackB.routes');
    for (const [method, p2] of [['get', '/work-tab/orphan-campaigns'], ['post', '/work-tab/orphan-campaigns/delete']]) {
      const layer = (router.stack || []).find(l => l.route && l.route.path === p2);
      ok(`${method.toUpperCase()} ${p2} 등록`, !!layer && !!layer.route.methods[method]);
      const names = layer.route.stack.map(s2 => s2.name);
      ok(`${p2} — authMiddleware + adminOrMaster`, names[0] === 'authMiddleware' && names.some(n => /adminOrMaster/i.test(n)));
    }
    const WD = read('frontend/workdesk.html');
    ok('★ 버튼은 master/admin 에만(서버 게이트와 1:1)',
      /_taskDelAdmin\(\)\?'<button[^']*openOrphanCampaigns\(\)/.test(WD)
      && /function _taskDelAdmin\(\)\{\s*return STATE\.role==='master'\|\|STATE\.role==='admin';/.test(WD));
    ok('★ 확인 체크 전에는 실행 버튼이 잠겨 있다', /id="ocGo" disabled/.test(WD));
    ok('★ 미리보기 실패를 "정리 가능"으로 위장하지 않는다',
      /확인하지 못한 상태로는 지우지 않습니다[\s\S]{0,900}openOrphanCampaigns\(\)/.test(WD));
    ok('★ 부분 결과를 완료로 꾸미지 않는다(건너뛴 건수를 말한다)',
      /건은 작업이 살아 있어 건너뜀/.test(WD));
    ok('정리 후 공고 목록을 다시 읽는다', /_ocGo[\s\S]{0,1200}loadRecruitList\(\)/.test(WD));
  }

  /* ── 구글 드라이브 폴더 삭제 (사용자 확정 2026-08-21) ─────────────────────── */
  {
    const SRC = read('server/src/services/workTabDelete.service.js');
    ok('★★ 휴지통만 — 영구삭제 API 를 쓰지 않는다(30일 복구창)',
      /trashFiles/.test(SRC) && !/files\.delete|permanently|emptyTrash/i.test(SRC));
    /* ★ 순서 단언은 **deleteTask 본문**으로 잘라서 본다 — 파일 전체로 보면 미리보기 쪽의
       같은 문자열(`for (const t of DELETE_TABLES)`)이 먼저 걸려 항상 참이 된다(실측). */
    const DEL = (() => { const i = SRC.indexOf('async function deleteTask('); return i < 0 ? '' : SRC.slice(i); })();
    ok('★ 좌표는 지우기 전에 읽는다(tab_configs 가 사라지면 어느 폴더인지 알 수 없다)',
      DEL.indexOf('_tabDriveFolders((t, p) => client.query') >= 0
      && DEL.indexOf('_tabDriveFolders((t, p) => client.query') < DEL.indexOf('for (const t of DELETE_TABLES)'));
    ok('★ Drive 는 커밋 뒤에만 건드린다(게이트를 다 통과한 뒤 외부 저장을 손댄다)',
      DEL.indexOf("await client.query('COMMIT')") >= 0
      && DEL.indexOf("await client.query('COMMIT')") < DEL.indexOf('_trashDriveFolders(driveTargets'));
    ok('★ 대상은 그 탭의 두 폴더뿐(리뷰·구매캡처) — 다른 폴더는 건드리지 않는다',
      /folder_url', label: '리뷰 캡처 폴더'/.test(SRC) && /capture_folder_url', label: '구매 캡처 폴더'/.test(SRC));

    // 스텁 drive/pool 로 실제 실행 — 무접촉·휴지통·공유 건너뛰기 세 갈래
    const REV = 'https://drive.google.com/drive/folders/1AAAAAAAAAAAAAAAAAAAA';
    const CAP = 'https://drive.google.com/drive/folders/1BBBBBBBBBBBBBBBBBBBB';
    const trashed = [];
    require.cache[require.resolve('../src/services/drive.service')] = { id: 'd', filename: 'd', loaded: true, exports: {
      extractFolderIdFromUrl: u => { const m = String(u || '').match(/\/folders\/([a-zA-Z0-9_-]{10,})/); return m ? m[1] : null; },
      getFolderMeta: async id => ({ id, name: '폴더' }),
      inspectFolder: async () => ({ fileCount: 512, subfolders: [] }),
      trashFiles: async list => { trashed.push(...list.map(x => x.id)); return { success: list.length, failed: 0, errors: [] }; },
    } };
    delete require.cache[require.resolve('../src/services/workTabDelete.service')];
    const svc2 = require('../src/services/workTabDelete.service');
    const mkPool = shared => {
      const q = async (sql) => {
        const t = String(sql).replace(/\s+/g, ' ');
        if (/SELECT folder_url AS review/.test(t)) return { rows: [{ review: REV, capture: CAP }] };
        if (/FROM tab_configs WHERE NOT \(sheet_id/.test(t)) return { rows: shared ? [{ sheetId: 's2', tabName: '다른작업' }] : [] };
        if (/FROM tab_configs tc WHERE/.test(t)) return { rows: [{ sheetId: 's', tabName: 'T', displayName: 'T' }] };
        if (/COUNT\(\*\)::int AS n FROM/.test(t)) return { rows: [{ n: 0 }] };
        if (/boardRows/.test(t)) return { rows: [{ boardRows: 1 }] };
        return { rows: [], rowCount: 0 };
      };
      return { query: q, connect: async () => ({ query: q, release() {} }) };
    };
    const pv = await svc2.previewTaskDelete({ sheetId: 's', tabName: 'T', pool: mkPool(false) });
    ok('미리보기가 폴더 이름·이미지 수를 말한다(무엇이 사라지는지 보고 누른다)',
      pv.drive.folders.length === 2 && pv.drive.folders[0].files === 512);
    const pvS = await svc2.previewTaskDelete({ sheetId: 's', tabName: 'T', pool: mkPool(true) });
    ok('다른 작업도 쓰는 폴더는 미리보기가 먼저 알린다',
      (pvS.drive.folders[0].sharedWith || []).length === 1);

    const r1 = await svc2.deleteTask({ sheetId: 's', tabName: 'T', confirm: true, pool: mkPool(false) });
    ok('★★ 체크하지 않으면 드라이브 무접촉(기존 동작 100%)', r1.driveTrashed.length === 0 && trashed.length === 0);
    const r2 = await svc2.deleteTask({ sheetId: 's', tabName: 'T', confirm: true, deleteDrive: true, pool: mkPool(false) });
    ok('체크하면 두 폴더가 휴지통으로', r2.driveTrashed.filter(x => x.ok).length === 2 && trashed.length === 2);
    const r3 = await svc2.deleteTask({ sheetId: 's', tabName: 'T', confirm: true, deleteDrive: true, pool: mkPool(true) });
    ok('★★ 공유 폴더는 건너뛰고 사유를 남긴다(남의 작업 캡처를 지우지 않는다)',
      r3.driveTrashed.every(x => x.skipped === 'shared') && trashed.length === 2);
    const r4 = await svc2.deleteTask({ sheetId: 's', tabName: 'T', confirm: false, deleteDrive: true, pool: mkPool(false) });
    ok('★ 확인 없이는 드라이브도 안 건드린다', r4.ok === false && trashed.length === 2);

    const WD2 = read('frontend/workdesk.html');
    ok('★ 드라이브 삭제는 **별도 체크**(입금 기록 삭제와 같은 규율)', /id="tdDrive"/.test(WD2));
    ok('★★ 화면이 "휴지통으로" 라고 정확히 말한다(영구삭제로 오인 금지)',
      /휴지통으로<\/b> 보냅니다[\s\S]{0,200}30일 안에는/.test(WD2));
    ok('★ 체크한 값만 서버로 간다(기본은 끔)', /deleteDrive:!!\(dvChk&&dvChk\.checked\)/.test(WD2));
    ok('★ 못 치운 폴더는 조용히 넘기지 않고 사유·링크를 보여 준다',
      /드라이브 폴더 일부를 치우지 못했습니다/.test(WD2));
  }

  console.log(`\n✅ workTabDelete — ${passed} 케이스 통과`);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
