/**
 * workdeskReviewOptionSync.test.js — 작업표 '리뷰옵션' 칸 편집 = 그 줄의 진짜 기록까지 (결정 479 · 2026-12-09)
 *
 * 배경(로컬 실측): 작업보드에서 리뷰옵션을 「포토 → 텍스트」로 고치면 표시용 오버레이에만 남아
 *   표에는 텍스트, 리뷰어 참여상품 안내·캡처 검수 리뷰타입은 포토 그대로였다. 게다가 주문 줄이면
 *   "주문 원장 반영 실패(role_not_syncable) — 다시 시도" 빨간 오류창이 떠 저장이 실패한 것처럼 보였다.
 *
 * 고정하는 것:
 *   A. 무시트 + 리뷰옵션 칸 = 잠근 뒤 **오버레이에서 읽은 지금 값**을 row_json 에 쓰고 장부를 다시 만든다
 *   B. 잠금 순서 = 탭(advisory) → 줄(FOR UPDATE) · 같은 tx 안에서 커밋
 *   C. 다른 칸·시트 기반 탭·남은 편집 없음·이미 같은 값 = 쓰기 0건
 *   D. 칸 판정 = reviewType.isReviewOptionHeader 단일 출처(사본 0)
 *   E. 라우트 배선 — 한 칸 저장(묶음 저장도 같은 본문)·실행취소 둘 다 커밋 뒤 이 함수를 부른다
 *   F. 프론트 — rowSync.synced 면 실행취소를 "원래 값 다시 저장"으로 기록 · role_not_syncable 은 오류창 없음
 *
 * 실행: node tests/workdeskReviewOptionSync.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const svc = require('../src/services/trackB.service');

function makePool(sc) {
  const q = [];
  const client = { query: (...args) => pool.query(...args), release() {} };
  const pool = {
    q, client,
    async connect() { return client; },
    async query(sql, params) {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      q.push({ s, params });
      if (/SELECT order_submission_id, tab_gid FROM campaign_participants/.test(s)) return { rows: [{ order_submission_id: sc.orderId || null, tab_gid: 'g1' }] };
      if (/SELECT to_jsonb\(o\) AS submission/.test(s)) return { rows: [{ submission: { id: sc.orderId } }] };
      if (/COALESCE\(sheetless, FALSE\) AS s FROM tab_configs/.test(s)) return { rows: [{ s: sc.sheetless !== false }] };
      if (/SELECT id, source, order_submission_id, identity_key, phone8, recipient_name, option_text, row_json FROM campaign_participants/.test(s))
        return { rows: sc.noRow ? [] : [{ id: params[0], source: 'worktable', order_submission_id: sc.orderId || null, identity_key: null,
          phone8: '', recipient_name: '', option_text: '', row_json: { 리뷰옵션: sc.rowValue == null ? '포토' : sc.rowValue } }] };
      if (/SELECT value_text FROM participant_edits/.test(s)) return { rows: sc.edit == null ? [] : [{ value_text: sc.edit }] };
      if (/UPDATE campaign_participants SET row_json/.test(s)) return { rowCount: 1, rows: [] };
      return { rows: [], rowCount: 0 };
    },
  };
  return pool;
}

let pass = 0;
async function t(name, fn) { await fn(); pass++; console.log('  ✓ ' + name); }

(async () => {
  let rebuilds = [];
  svc.__setLedgerRebuildForTest(async (a) => { rebuilds.push(a); return { ok: true }; });
  const base = { sheetId: 'S', tabName: 'T', rowId: 'row-1', field: 'col:리뷰옵션', by: 'm' };
  try {
    await t('A. 주문 줄 — 오버레이 값(텍스트)을 row_json 에 쓰고 장부를 다시 만든다', async () => {
      const pool = makePool({ orderId: 'os-1', edit: '텍스트' }); svc.__setPoolForTest(pool); rebuilds = [];
      const r = await svc.syncWorkdeskReviewOptionCell(base);
      assert.deepStrictEqual({ synced: r.synced, prior: r.prior, value: r.value, header: r.header },
        { synced: true, prior: '포토', value: '텍스트', header: '리뷰옵션' });
      const w = pool.q.find(x => /UPDATE campaign_participants SET row_json/.test(x.s));
      assert.deepStrictEqual(w.params, ['row-1', 'S', 'T', '리뷰옵션', '텍스트', 'm'], '쓰는 칸·값·줄을 고정');
      const ed = pool.q.find(x => /FROM participant_edits/.test(x.s));
      assert.deepStrictEqual(ed.params.slice(0, 6), ['S', 'T', 'col:리뷰옵션', 'order', 'os-1', 'row-1'], '주문 앵커 위 · 물리행 앵커 밑(읽는 쪽과 같은 순서)');
      assert.ok(/ORDER BY \(anchor_type=\$4 AND anchor_value=\$5\) DESC, created_at DESC/.test(ed.s));
      assert.strictEqual(rebuilds.length, 1, '장부(리뷰어·검수가 읽는 사본) 재생성');
    });

    await t('A″. deferRebuild(묶음 저장) = 줄은 쓰되 장부 재생성은 호출자에게 맡긴다', async () => {
      const pool = makePool({ orderId: 'os-1', edit: '텍스트' }); svc.__setPoolForTest(pool); rebuilds = [];
      const r = await svc.syncWorkdeskReviewOptionCell({ ...base, deferRebuild: true });
      assert.strictEqual(r.synced, true);
      assert.ok(pool.q.some(x => /UPDATE campaign_participants SET row_json/.test(x.s)));
      assert.strictEqual(rebuilds.length, 0);
      await svc.rebuildWorkdeskLedgersAfterSync({ sheetId: 'S', tabName: 'T', by: 'm' });
      assert.strictEqual(rebuilds.length, 1);
    });

    await t('B. 탭 잠금 → 줄 잠금 → 쓰기 → 커밋 순서', async () => {
      const pool = makePool({ orderId: 'os-1', edit: '텍스트' }); svc.__setPoolForTest(pool);
      await svc.syncWorkdeskReviewOptionCell(base);
      const i = re => pool.q.findIndex(x => re.test(x.s));
      assert.ok(i(/^BEGIN$/) < i(/pg_advisory_xact_lock/));
      assert.strictEqual(pool.q[i(/pg_advisory_xact_lock/)].params[0], 'sheetless_worktable:S:T');
      assert.ok(i(/pg_advisory_xact_lock/) < i(/FOR UPDATE/), '탭을 줄보다 먼저 잠근다');
      assert.ok(i(/FOR UPDATE/) < i(/UPDATE campaign_participants SET row_json/));
      assert.ok(i(/UPDATE campaign_participants SET row_json/) < i(/^COMMIT$/));
    });

    await t('A′. 빈 준비 줄(주문 없음)도 같은 규칙 — 물리행 앵커', async () => {
      const pool = makePool({ orderId: null, edit: '텍스트' }); svc.__setPoolForTest(pool);
      const r = await svc.syncWorkdeskReviewOptionCell(base);
      assert.strictEqual(r.synced, true);
      const ed = pool.q.find(x => /FROM participant_edits/.test(x.s));
      assert.deepStrictEqual(ed.params.slice(3, 6), ['manual', 'row-1', 'row-1']);
    });

    const noWrite = async (sc, input, reason) => {
      const pool = makePool(sc); svc.__setPoolForTest(pool); rebuilds = [];
      const r = await svc.syncWorkdeskReviewOptionCell({ ...base, ...input });
      assert.strictEqual(r.synced, false); assert.strictEqual(r.reason, reason);
      assert.ok(!pool.q.some(x => /UPDATE campaign_participants/.test(x.s)), reason + ' — 쓰기 0건');
      assert.strictEqual(rebuilds.length, 0, reason + ' — 장부 재생성 없음');
    };
    await t('C1. 다른 칸(비고·옵션)은 건드리지 않는다', async () => {
      await noWrite({ orderId: 'os-1', edit: 'x' }, { field: 'col:비고' }, 'not_review_option');
      await noWrite({ orderId: 'os-1', edit: 'x' }, { field: 'col:옵션' }, 'not_review_option');
    });
    await t('C2. 시트 기반 탭 = 종전 그대로(시트가 원본)', async () => {
      await noWrite({ orderId: 'os-1', edit: '텍스트', sheetless: false }, {}, 'not_sheetless');
    });
    await t('C3. 남은 편집 없음(되돌림 뒤) = 값을 지어내지 않는다', async () => {
      await noWrite({ orderId: 'os-1', edit: null }, {}, 'no_edit');
    });
    await t('C4. 이미 같은 값 = 쓰기 없음', async () => {
      await noWrite({ orderId: 'os-1', edit: '포토' }, {}, 'same');
    });
    await t('C5. 줄 없음 = 쓰기 없음', async () => {
      await noWrite({ orderId: 'os-1', edit: '텍스트', noRow: true }, {}, 'row_not_found');
    });

    const src = fs.readFileSync(path.resolve(__dirname, '../src/services/trackB.service.js'), 'utf8');
    const fnSrc = src.slice(src.indexOf('async function syncWorkdeskReviewOptionCell'), src.indexOf('async function _workdeskStoredHeadersInTx'));
    await t('D. 칸 판정 = isReviewOptionHeader 단일 출처(키워드 사본 없음)', async () => {
      assert.ok(/require\('\.\.\/utils\/reviewType'\)\.isReviewOptionHeader\(header\)/.test(fnSrc));
      assert.ok(!/['"]리뷰옵션['"]/.test(fnSrc), '함수 안에 칸 이름을 직접 박지 않는다');
    });

    const routes = fs.readFileSync(path.resolve(__dirname, '../src/routes/trackB.routes.js'), 'utf8');
    await t('E. 라우트 — 셀 저장 본문(한 칸·묶음 공용)과 실행취소가 커밋 뒤 동기화하고 응답에 싣는다', async () => {
      const cell = routes.slice(routes.indexOf('async function _workdeskEditCell'), routes.indexOf("router.post('/workdesk/edit-batch'"));
      assert.ok(cell.indexOf('svc.editWorkdeskRow') < cell.indexOf('svc.syncWorkdeskReviewOptionCell'), '편집 커밋 뒤');
      assert.ok(/json\(\{ \.\.\.out, throughWrite, applicationSync, rowSync \}\)/.test(cell));
      assert.ok(/syncWorkdeskReviewOptionCell\(\{[^}]*\}\)\s*\.catch\(/.test(cell), '실패해도 편집 응답을 실패로 바꾸지 않는다');
      const rv = routes.slice(routes.indexOf("router.post('/workdesk/revert'"), routes.indexOf("router.get('/workdesk/manual-review-precheck'"));
      assert.ok(rv.indexOf('svc.revertWorkdeskEdit') < rv.indexOf('svc.syncWorkdeskReviewOptionCell'));
      assert.ok(/res\.json\(\{ \.\.\.out, applicationSync, rowSync \}\)/.test(rv));
      const bt = routes.slice(routes.indexOf("router.post('/workdesk/edit-batch'"), routes.indexOf("router.post('/workdesk/revert'"));
      assert.ok(/_workdeskEditCell\(req, cap, \{[^}]*\}, \{ deferRebuild: true \}\)/.test(bt), '묶음 저장은 칸마다 장부를 다시 만들지 않는다');
      assert.ok(bt.indexOf('for (const c of cells)') < bt.indexOf('svc.rebuildWorkdeskLedgersAfterSync'), '끝에서 한 번');
      assert.ok(/deferRebuild: !!opts\.deferRebuild/.test(cell), '한 칸 저장은 종전처럼 즉시 재생성');
    });

    const html = fs.readFileSync(path.resolve(__dirname, '../../frontend/workdesk.html'), 'utf8');
    const cce = html.slice(html.indexOf('function commitCellEdit('), html.indexOf('// 커밋 후 이동(Enter=아래'));
    async function runCommit(resp, had) {
      const recorded = []; const errs = [];
      const row = { id: 'r1', cellEdits: had ? { 리뷰옵션: '구매확정' } : {}, rowJson: { 리뷰옵션: '포토' } };
      const ctx = {
        STATE: { cur: { sheetId: 'S', tabName: 'T' } }, _gridRowById: () => row, _paintGridCell() {},
        _beginCellUndoGroup: () => ({ pending: 0, entries: [] }), _finishCellUndoGroup() {},
        _recordCellUndo: (e) => recorded.push(e), _cellPendingWrites: new Map(),
        api: async () => resp, toast() {}, toastErr: (m) => errs.push(m), _wdFail: (m) => m,
        setTimeout() {}, reloadWorkdesk() {}, console,
      };
      vm.createContext(ctx); vm.runInContext(cce, ctx);
      await ctx.commitCellEdit('r1', 'col:리뷰옵션', '텍스트', null);
      return { recorded, errs };
    }
    await t('F1. rowSync.synced(처음 고친 칸) → 실행취소 = 원래 값(포토) 다시 저장', async () => {
      const { recorded } = await runCommit({ ok: true, rowSync: { synced: true, prior: '포토' } }, false);
      assert.strictEqual(recorded[0].had, true); assert.strictEqual(recorded[0].prev, '포토');
    });
    await t('F2. 동기화 없던 칸(구 서버·다른 칸)은 종전 그대로(revert 경로)', async () => {
      const { recorded } = await runCommit({ ok: true }, false);
      assert.strictEqual(recorded[0].had, false);
      const r2 = await runCommit({ ok: true, rowSync: { synced: true, prior: '포토' } }, true);
      assert.strictEqual(r2.recorded[0].prev, '구매확정', '이미 편집된 칸은 종전 prev(화면 값) 그대로');
    });
    await t('F3. role_not_syncable 은 오류창 없음 · 진짜 실패(tab_mismatch)는 그대로 오류창', async () => {
      const a = await runCommit({ ok: true, throughWrite: { attempted: true, ok: false, reason: 'role_not_syncable' } }, false);
      assert.strictEqual(a.errs.length, 0, JSON.stringify(a.errs));
      const b = await runCommit({ ok: true, throughWrite: { attempted: true, ok: false, reason: 'tab_mismatch' } }, false);
      assert.strictEqual(b.errs.length, 1); assert.ok(/tab_mismatch/.test(b.errs[0]));
    });
  } finally {
    svc.__setPoolForTest(null); svc.__setLedgerRebuildForTest(null);
  }
  console.log(`\n${pass} pass`);
})().catch(e => { console.error(e); process.exit(1); });
