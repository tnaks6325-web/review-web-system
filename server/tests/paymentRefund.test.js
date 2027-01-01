/**
 * paymentRefund.test.js — 중복입금 회수 요청 서버 회귀가드 (결정 550 · migration 263)
 * 실행: node --require ./scripts/test-bootstrap.js tests/paymentRefund.test.js
 *
 * 위험:
 *  ① 다른 작업의 정상 입금을 「중복」으로 골라 리뷰어에게 돈을 돌려 달라고 한다.
 *  ② 같은 이체가 파일 줄·통장 줄·대량이체 항목 세 모양으로 보여 「두 번 나갔다」가 된다.
 *  ③ 받는 분을 확인하지 못한 통장 기록만으로 링크가 만들어진다.
 *  ④ 같은 돈을 두 번 돌려 달라고 한다(두 번 누르기 · 두 직원 동시).
 *  ⑤ 로그인 없는 공개 응답에 전화번호·전체 계좌·내부 번호가 샌다.
 *  ⑥ 입금·지급 원장에 무언가를 쓴다.
 * ★ PGlite(저장소 migrations 그대로)에서 실제로 돌린다. 운영에 닿지 않는다(가짜 이름·가짜 계좌).
 */
'use strict';
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

process.env.JWT_SECRET = 'test-secret';
delete process.env.FRONTEND_URL;

const SERVER = path.join(__dirname, '..');
const DAY = 86400000;
const KST = 9 * 3600000;
const NOW = Date.now();

/* ── 시각 도우미(KST) ───────────────────────────────────────── */
const pad = n => String(n).padStart(2, '0');
// daysAgo 일 전의 KST hh:mm:ss 를 ms 로
function atKst(daysAgo, h, m, s = 0) {
  const d = new Date(NOW - daysAgo * DAY + KST);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, m, s) - KST;
}
const bankStamp = ms => { const d = new Date(ms + KST); return `${d.getUTCFullYear()}.${pad(d.getUTCMonth() + 1)}.${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`; };
const localInput = ms => new Date(ms + KST).toISOString().slice(0, 16);
const iso = ms => new Date(ms).toISOString();

/* ── DB · 가짜 연결(advisory lock 을 흉내) ──────────────────── */
async function openDb() {
  const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
  const db = new PGlite();
  const dir = path.join(SERVER, 'migrations');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    // pgcrypto 는 PGlite 에 없지만 gen_random_uuid 는 내장이다 — 선언 줄만 빼야 승인 기록 표(124) 등이 만들어진다.
    const sql = fs.readFileSync(path.join(dir, f), 'utf8').replace(/CREATE EXTENSION[^;]*pgcrypto[^;]*;/gi, '');
    try { await db.exec(sql); } catch (_) { /* PGlite 에 없는 확장을 쓰는 몇 파일 */ }
  }
  return db;
}

const sqlLog = [];
const locks = new Map();   // key → 앞사람이 풀 때까지의 promise
/* PGlite 는 접속이 하나라 진짜 동시 트랜잭션이 없다. connect() 가 주는 연결마다 advisory xact lock 을
   JS 로 흉내 낸다(같은 열쇠 = 앞 연결이 COMMIT/ROLLBACK 할 때까지 기다림). BEGIN/COMMIT 자체는 넘기지 않는다. */
function poolOf(db) {
  const query = async (sql, params) => {
    sqlLog.push(sql);
    const r = await db.query(sql, params || []);
    return { rows: r.rows, rowCount: r.affectedRows != null && r.affectedRows > 0 ? r.affectedRows : r.rows.length };
  };
  const connect = async () => {
    const held = [];
    const unlock = () => { while (held.length) held.pop()(); };
    return {
      async query(sql, params) {
        if (/^\s*(BEGIN|COMMIT|ROLLBACK)\b/i.test(sql)) { if (!/BEGIN/i.test(sql)) unlock(); return { rows: [], rowCount: 0 }; }
        if (/pg_advisory_xact_lock/i.test(sql)) {
          sqlLog.push(sql);
          const key = JSON.stringify(params || []);
          if (!held.some(h => h.key === key)) {
            while (locks.has(key)) await locks.get(key);
            let done;
            locks.set(key, new Promise(res => { done = res; }));
            const release = () => { locks.delete(key); done(); };
            release.key = key;
            held.push(release);
          }
          return { rows: [], rowCount: 0 };
        }
        return query(sql, params);
      },
      release() { unlock(); },
    };
  };
  return { query, connect, on() {}, end: async () => {} };
}

/* ── 시험 틀 ────────────────────────────────────────────────── */
let pass = 0;
const failures = [];
async function section(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { failures.push(name); console.log('  ✗ ' + name + '\n      ' + String(e && e.message || e).split('\n').slice(0, 6).join('\n      ')); }
}
async function rejects(p, code) {
  let err = null;
  try { await p; } catch (e) { err = e; }
  assert.ok(err, `거부돼야 하는데 통과함(기대 ${code})`);
  assert.strictEqual(err.code, code, `오류 코드: ${err.code} · ${err.message}`);
  return err;
}

(async () => {
  console.log('\n▶ 중복입금 회수 요청 서버 (결정 550)\n');
  const db = await openDb();
  const pool = poolOf(db);
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  const q = async (s, p) => (await db.query(s, p || [])).rows;   // 시험 준비·확인용(sqlLog 에 안 남긴다)

  let svc = null;
  try { svc = require('../src/services/paymentRefund.service'); }
  catch (e) { console.log('  ✗ 서비스를 불러오지 못함: ' + e.message.split('\n')[0]); process.exit(1); }

  /* ── 가짜 자료 ──────────────────────────────────────────── */
  let n = 0;
  async function scene(opts = {}) {
    n++;
    const sheetId = opts.sheetId || `FAKE_SHEET_${n}`;
    const tab = opts.tab || `가짜작업 ${n}`;
    const seq = opts.seq || 1;
    const name = opts.name || `가짜리뷰어${n}`;
    const acct = opts.acct || `90000000${pad(n)}01`;
    const price = opts.price || 15000;
    await q(`INSERT INTO tab_configs (sheet_id, tab_name, display_name) VALUES ($1,$2,$3) ON CONFLICT (sheet_id, tab_name) DO NOTHING`, [sheetId, tab, `${tab} 표시명`]);
    const [p] = await q(`INSERT INTO campaign_participants (sheet_id, tab_name, seq, reviewer_name, phone8, row_json, source) VALUES ($1,$2,$3,$4,$5,$6::jsonb,'manual') RETURNING id`,
      [sheetId, tab, seq, name, `0000${pad(n)}${pad(seq)}`, JSON.stringify(opts.boardNo == null ? {} : { '번호': String(opts.boardNo) })]);
    return { n, sheetId, tab, seq, name, acct, price, id: p.id, label: `${tab} 표시명` };
  }
  async function batch() {
    const [b] = await q(`INSERT INTO payment_batches (bank, created_by) VALUES ('kbank','test') RETURNING id`);
    return b.id;
  }
  async function item(s, batchId, o = {}) {
    const status = o.status || 'paid';
    const [r] = await q(
      `INSERT INTO payment_batch_items (batch_id, sheet_id, tab_name, row_index, reviewer_name, bank_name, bank_account, product_price, amount, transfer_memo, status, paid_at, result_status)
       VALUES ($1,$2,$3,$4,$5,'가짜은행',$6,$7,$8,$12,$9,$10,$11) RETURNING id`,
      [batchId, s.sheetId, s.tab, s.seq, s.name, o.acct || s.acct, o.price || s.price, o.amount || s.price, status,
        status === 'paid' ? iso(o.at) : null, o.resultStatus || null, o.memo === undefined ? '가짜통장표시' : o.memo]);
    return r.id;
  }
  async function upload(batchId, lines, o = {}) {
    const XLSX = require('@e965/xlsx');
    const aoa = [['처리결과', '이체일시', '입금계좌', '이체금액', '예금주', '통장 표시'],
      ...lines.map(l => [l.status || '이체완료', bankStamp(l.at), `가짜은행 ${l.acct}`, String(l.amount), '가짜예금주', l.memo === undefined ? '가짜통장표시' : l.memo])];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 's');
    // 같은 내용이라도 파일 sha 가 달라지게 만들 수 있는 꼬리 시트
    if (o.salt) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([[o.salt]]), 'x');
    const buf = o.broken ? Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, n]) : XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    await q(`INSERT INTO payment_result_uploads (batch_id, bank, file_name, file_format, file_blob, file_sha256, uploaded_at)
             VALUES ($1,'kbank','fake.xlsx',$2,$3,$4,$5)`, [batchId, o.format || 'xlsx', buf, sha, iso(o.uploadedAt || NOW)]);
    return sha;
  }
  let tidN = 0;
  async function bankRow(at, amount, kind = 'other_out') {
    const tid = `dt:${++tidN}:${amount}`;
    await q(`INSERT INTO payment_bank_rows (bank, tid, traded_at, amount, kind) VALUES ('kbank',$1,$2,$3,$4)`, [tid, iso(at), amount, kind]);
    return `bank:kbank:${tid}`;
  }

  const RO = ['payment_batch_items', 'payment_records', 'campaign_participants', 'participant_edits', 'payment_bank_rows', 'payment_batches', 'payment_result_uploads'];
  const snap = async () => {
    const out = {};
    for (const t of RO) out[t] = (await q(`SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) AS h FROM ${t} x`))[0].h;
    return out;
  };
  // 서비스 호출 전후로 읽기 전용 표가 그대로인지 확인한다.
  async function ro(fn) {
    const before = await snap();
    try { return await fn(); }
    finally { assert.deepStrictEqual(await snap(), before, '읽기 전용 표가 바뀌었다'); }
  }
  const look = s => ro(() => svc.lookupTransfers({ participantId: s.id }));
  const create = (s, b) => ro(() => svc.createRequest({ participantId: s.id, by: '가짜직원', ...b }));

  /* ── 11) 회사 계좌 미설정 ──────────────────────────────────── */
  const s1 = await scene();
  const b1 = await batch();
  const t1a = atKst(5, 9, 5), t1b = atKst(3, 14, 30);
  await item(s1, b1, { at: t1a });
  await upload(b1, [{ at: t1a, acct: s1.acct, amount: s1.price }, { at: t1b, acct: s1.acct, amount: s1.price }]);

  await section('11) 회사 계좌가 비어 있으면 만들기 거부(company_account_missing)', async () => {
    const L = await look(s1);
    const e = await rejects(create(s1, { firstKey: L.transfers[0].key, secondKey: L.transfers[1].key }), 'company_account_missing');
    assert.strictEqual(e.status, 409);
    assert.strictEqual((await q(`SELECT COUNT(*)::int AS c FROM payment_refund_requests`))[0].c, 0);
  });

  await section('회사 계좌 저장 — confirm 필수 · 숫자 10~16자리 · 로그에 끝 4자리만', async () => {
    await rejects(svc.saveCompanyAccount({ bank: '가짜은행', account: '90000000000001', holder: '가짜예금주', by: '가짜직원' }), 'confirm_required');
    await rejects(svc.saveCompanyAccount({ bank: '가짜은행', account: '123456789', holder: '가짜예금주', confirm: true }), 'invalid_account');
    await rejects(svc.saveCompanyAccount({ bank: '가짜은행', account: '12345678901234567', holder: '가짜예금주', confirm: true }), 'invalid_account');
    await rejects(svc.saveCompanyAccount({ bank: '가짜은행', account: '90000abc000001', holder: '가짜예금주', confirm: true }), 'invalid_account');
    await rejects(svc.saveCompanyAccount({ bank: '', account: '90000000000001', holder: '가짜예금주', confirm: true }), 'invalid_account');
    const logs = [];
    const orig = console.log;
    console.log = (...a) => logs.push(a.join(' '));
    for (const bad of ['90000000000001원', '9000 0000 0000 01.', '9000_0000_0000_01', '+90000000000001']) {
      await rejects(svc.saveCompanyAccount({ bank: '가짜은행', account: bad, holder: '가짜예금주', confirm: true }), 'invalid_account');
    }
    try { await svc.saveCompanyAccount({ bank: '가짜은행', account: '9000-0000-0000-01', holder: '가짜예금주', confirm: true, by: '가짜직원' }); }
    finally { console.log = orig; }
    assert.deepStrictEqual(await svc.getCompanyAccount(), { bank: '가짜은행', account: '90000000000001', holder: '가짜예금주' });
    const text = logs.join('\n');
    assert.ok(/0001/.test(text), '끝 4자리 기록');
    assert.ok(!text.includes('90000000000001') && !text.includes('가짜예금주'), '로그에 전체 계좌·예금주 금지: ' + text);
    // 누가·언제·이전 끝자리→새 끝자리가 남는다. 전체 계좌는 남기지 않는다.
    const rows = await q(`SELECT changed_by, from_tail, to_tail, changed_at IS NOT NULL AS at FROM payment_refund_account_changes ORDER BY id`);
    assert.deepStrictEqual(rows, [{ changed_by: '가짜직원', from_tail: '', to_tail: '0001', at: true }]);
  });

  /* ── 1) 파일 줄 2개 ──────────────────────────────────────── */
  let r1;
  await section('1) 파일 줄 2개 → 둘 다 match · suggested · 만들기 · recipient_check=bank', async () => {
    const L = await look(s1);
    assert.strictEqual(L.transfers.length, 2);
    assert.deepStrictEqual(L.transfers.map(t => [t.source, t.account, t.selectable, t.amount]), [['file', 'match', true, 15000], ['file', 'match', true, 15000]]);
    assert.deepStrictEqual(L.transfers.map(t => Date.parse(t.at)), [t1a, t1b]);
    assert.ok(L.transfers.every(t => /^file:[0-9a-f]{64}:\d+$/.test(t.key)));
    assert.deepStrictEqual(L.suggested, { firstKey: L.transfers[0].key, secondKey: L.transfers[1].key });
    // 작업표에 번호 칸이 없으면 줄 번호는 없다(안쪽 순번 seq 를 화면 번호처럼 내지 않는다).
    assert.deepStrictEqual(L.person, { participantId: s1.id, name: s1.name, workLabel: s1.label, rowNo: null, bankName: '가짜은행', accountTail: s1.acct.slice(-4), transferMemo: '가짜통장표시' });
    assert.deepStrictEqual(L.transfers.map(t => [t.needsConfirm, t.confirmReason, t.confirmText, t.memo]), [[false, null, null, '가짜통장표시'], [false, null, null, '가짜통장표시']]);
    assert.deepStrictEqual([L.returnRows, L.bankInFrom], [[], null]);
    assert.strictEqual(L.unreadableFiles, 0);
    const byRow = await ro(() => svc.lookupTransfers({ sheetId: s1.sheetId, tabName: s1.tab, rowIndex: '1' }));
    assert.strictEqual(byRow.person.participantId, s1.id, '작업표 좌표로도 찾는다');
    const no = await rejects(create(s1, { firstKey: L.suggested.firstKey, secondKey: L.suggested.secondKey }), 'recipient_unconfirmed');
    assert.strictEqual(no.confirmReason, 'always', '기록이 깨끗해도 직원 확인');
    r1 = (await create(s1, { firstKey: L.suggested.firstKey, secondKey: L.suggested.secondKey, recipientConfirmed: true })).request;
    assert.strictEqual(r1.status, 'ready');
    assert.strictEqual(r1.recipientCheck, 'bank');
    assert.deepStrictEqual([r1.recipientCheckedBy, !!r1.recipientCheckedAt], ['가짜직원', true]);
    assert.strictEqual(r1.amount, 15000);
    assert.deepStrictEqual([Date.parse(r1.first.at), Date.parse(r1.second.at)], [t1a, t1b]);
    assert.ok(/^https:\/\/review-web-system\.pages\.dev\/refund#t=[A-Za-z0-9_-]{32}$/.test(r1.link), r1.link);
    assert.ok(r1.message.includes(r1.link) && r1.message.includes('90000000000001'));
    const [row] = await q(`SELECT sheet_id, tab_name, row_index, second_amount, amount, created_by FROM payment_refund_requests WHERE id=$1`, [r1.id]);
    assert.deepStrictEqual(row, { sheet_id: s1.sheetId, tab_name: s1.tab, row_index: 1, second_amount: 15000, amount: 15000, created_by: '가짜직원' });
    const L2 = await look(s1);
    assert.strictEqual(L2.transfers[1].selectable, false, '이미 쓴 이체');
    assert.ok(L2.transfers[1].reason);
    assert.strictEqual(L2.suggested, null);
    assert.strictEqual(L2.existing.length, 1);
    assert.strictEqual(L2.existing[0].id, r1.id);
  });

  await section('입력 검사 — 같은 이체 · 순서 거꾸로 · 둘 다/둘 다 없음 · 모르는 키 · 없는 줄', async () => {
    const s = await scene(); const b = await batch(); const a = atKst(6, 10, 0), c = atKst(4, 10, 0);
    await item(s, b, { at: a });
    await upload(b, [{ at: a, acct: s.acct, amount: s.price }, { at: c, acct: s.acct, amount: s.price }]);
    const [f, g] = (await look(s)).transfers;
    await rejects(create(s, { firstKey: f.key, secondKey: f.key }), 'same_transfer');
    await rejects(create(s, { firstKey: g.key, secondKey: f.key }), 'order_invalid');
    await rejects(create(s, { firstKey: f.key }), 'invalid_input');
    await rejects(create(s, { firstKey: f.key, secondKey: g.key, manual: { at: localInput(c), amount: s.price } }), 'invalid_input');
    await rejects(create(s, { firstKey: 'file:nope:1', secondKey: g.key }), 'transfer_not_found');
    await rejects(create(s, { firstKey: f.key, secondKey: 'item:00000000-0000-0000-0000-000000000000' }), 'transfer_not_found');
    await rejects(svc.lookupTransfers({ participantId: '00000000-0000-0000-0000-000000000000' }), 'not_found');
    await rejects(svc.lookupTransfers({ participantId: 'abc' }), 'invalid_input');
    await rejects(svc.lookupTransfers({}), 'invalid_input');
  });

  /* ── 2) 파일 1 + 통장 1 ──────────────────────────────────── */
  await section('2) 파일 1 + 통장 출금 1 → 확인 없으면 recipient_unconfirmed · 있으면 staff 기록 · bulk_out 제외', async () => {
    const s = await scene({ price: 16100 }); const b = await batch(); const a = atKst(8, 11, 0), c = atKst(7, 11, 0);
    await item(s, b, { at: a });
    await upload(b, [{ at: a, acct: s.acct, amount: s.price }]);
    const bk = await bankRow(c, s.price);
    await bankRow(atKst(6, 11, 0), s.price, 'bulk_out');
    await bankRow(atKst(6, 12, 0), 999);
    const L = await look(s);
    assert.deepStrictEqual(L.transfers.map(t => [t.source, t.account, t.selectable]), [['file', 'match', true], ['bank', 'unknown', true]]);
    assert.strictEqual(L.transfers[1].key, bk);
    assert.deepStrictEqual([L.transfers[1].needsConfirm, L.transfers[1].confirmReason], [true, 'recipient']);
    assert.strictEqual(L.suggested, null, '받는 분을 모르는 이체는 자동 추천하지 않는다');
    const e = await rejects(create(s, { firstKey: L.transfers[0].key, secondKey: bk }), 'recipient_unconfirmed');
    assert.strictEqual(e.status, 409);
    await rejects(create(s, { firstKey: L.transfers[0].key, secondKey: bk, recipientConfirmed: 'true' }), 'recipient_unconfirmed');
    await rejects(create(s, { firstKey: bk, secondKey: L.transfers[0].key, recipientConfirmed: true }), 'first_not_matched');
    const r = (await create(s, { firstKey: L.transfers[0].key, secondKey: bk, recipientConfirmed: true })).request;
    assert.strictEqual(r.recipientCheck, 'staff');
    assert.strictEqual(r.recipientCheckedBy, '가짜직원');
    assert.ok(r.recipientCheckedAt);
  });

  /* ── 3) 다른 작업의 정상 지급 ────────────────────────────── */
  await section('3) 같은 계좌·금액이 다른 작업의 정상 지급 → selectable=false · 그 키로 만들기 거부', async () => {
    const mine = await scene({ price: 17200 }); const other = await scene({ acct: mine.acct, price: 17200, name: mine.name });
    const b = await batch(); const a = atKst(9, 9, 0), c = atKst(8, 9, 0);
    await item(mine, b, { at: a });
    await item(other, b, { at: c });
    await upload(b, [{ at: a, acct: mine.acct, amount: 17200 }, { at: c, acct: mine.acct, amount: 17200 }]);
    const L = await look(mine);
    assert.strictEqual(L.transfers.length, 2);
    assert.deepStrictEqual([L.transfers[1].selectable, L.transfers[1].usedBy], [false, other.label]);
    assert.ok(L.transfers[1].reason);
    assert.strictEqual(L.suggested, null);
    await rejects(create(mine, { firstKey: L.transfers[0].key, secondKey: L.transfers[1].key }), 'transfer_in_use');
    await rejects(create(mine, { firstKey: L.transfers[1].key, secondKey: L.transfers[0].key }), 'transfer_in_use');
    await rejects(create(mine, { firstKey: L.transfers[0].key, manual: { at: localInput(c), amount: 17200 }, recipientConfirmed: true }), 'transfer_in_use');
  });

  await section('3-2) 다른 작업 항목이 아직 「대기」여도 같은 파일·같은 대량이체면 고를 수 없다', async () => {
    const mine = await scene({ price: 17300 }); const other = await scene({ acct: mine.acct, price: 17300 });
    const b = await batch(); const a = atKst(9, 9, 0), c = atKst(9, 9, 10);
    await item(mine, b, { at: a });
    await item(other, b, { status: 'pending' });
    await upload(b, [{ at: a, acct: mine.acct, amount: 17300 }, { at: c, acct: mine.acct, amount: 17300 }]);
    const L = await look(mine);
    assert.deepStrictEqual(L.transfers.map(t => t.selectable), [true, false]);
    assert.strictEqual(L.transfers[1].usedBy, other.label);
  });

  await section('3-3) 파일 없이 다른 작업이 지급한 이체의 통장 줄 → 그 작업 것으로 표시', async () => {
    const mine = await scene({ price: 17400 }); const other = await scene({ acct: mine.acct, price: 17400 });
    const b = await batch(); const a = atKst(9, 9, 0), c = atKst(8, 9, 0);
    await item(mine, b, { at: a });
    await item(other, b, { at: c });
    await bankRow(c + 30000, 17400);
    const L = await look(mine);
    const bk = L.transfers.filter(t => t.source === 'bank');
    assert.strictEqual(bk.length, 1);
    assert.deepStrictEqual([bk[0].selectable, bk[0].usedBy], [false, other.label]);
  });

  /* ── 4) 합치기 ──────────────────────────────────────────── */
  await section('4) 같은 이체의 파일 줄 · 통장 줄 · 항목 = 하나 (두 번 받은 결과 파일 포함)', async () => {
    const s = await scene({ price: 18300 }); const b = await batch(); const a = atKst(10, 13, 0, 20);
    await item(s, b, { at: a + 50000 });
    await upload(b, [{ at: a, acct: s.acct, amount: 18300 }]);
    await upload(b, [{ at: a, acct: s.acct, amount: 18300 }], { salt: 'again' });
    await upload(b, [{ at: a, acct: s.acct, amount: 18300 }, { at: a + 3600000, acct: s.acct, amount: 18300, status: '이체실패' }], { salt: 'fail' });
    await bankRow(a + 100000, 18300);
    const L = await look(s);
    assert.deepStrictEqual(L.transfers.map(t => t.source), ['file']);
    assert.strictEqual(L.suggested, null);
  });

  await section('4-2) 한 파일 안의 똑같은 두 줄은 두 번의 이체 · 다시 받은 파일이 있어도 둘', async () => {
    const s = await scene({ price: 18400 }); const b = await batch(); const a = atKst(10, 13, 0);
    await item(s, b, { at: a });
    await upload(b, [{ at: a, acct: s.acct, amount: 18400 }, { at: a, acct: s.acct, amount: 18400 }]);
    await upload(b, [{ at: a, acct: s.acct, amount: 18400 }, { at: a, acct: s.acct, amount: 18400 }], { salt: 'again' });
    const L = await look(s);
    assert.strictEqual(L.transfers.length, 2);
    assert.strictEqual(new Set(L.transfers.map(t => t.key)).size, 2);
  });

  await section('4-3) 통장으로 확정한 항목(시각 = 통장 시각)은 같은 날 파일 줄과 하나', async () => {
    const s = await scene({ price: 18500 }); const b = await batch(); const a = atKst(10, 13, 0);
    await item(s, b, { at: a + 15 * 60000, resultStatus: '통장 확인' });
    await upload(b, [{ at: a, acct: s.acct, amount: 18500 }]);
    const L = await look(s);
    assert.deepStrictEqual(L.transfers.map(t => t.source), ['file']);
  });

  await section('4-4) 파일에 없는 지급 항목은 item: 후보 · 깨진 파일은 세고 계속 · 통장확정 파일(bank)은 읽지 않음', async () => {
    const s = await scene({ price: 18600 }); const b = await batch(); const a = atKst(12, 10, 0);
    const itemId = await item(s, b, { at: a });
    await upload(b, [], { broken: true });
    await upload(b, [{ at: a + 3600000, acct: s.acct, amount: 18600 }], { format: 'bank', salt: 'bankfmt' });
    const L = await look(s);
    assert.deepStrictEqual(L.transfers.map(t => [t.key, t.source, t.account]), [[`item:${itemId}`, 'item', 'match']]);
    assert.deepStrictEqual([L.transfers[0].needsConfirm, L.transfers[0].confirmReason], [true, 'no_file']);
    assert.strictEqual(L.unreadableFiles, 1);
  });

  await section('4-5) 항목이 없으면 지급 대상 질의가 쓰는 계좌를 기준으로', async () => {
    const s = await scene({ price: 18700 });
    await q(`INSERT INTO reviewers (name, phone, bank_name, bank_account, account_holder) VALUES ($1,$2,'가짜은행',$3,$1)`, [s.name, `010-0000-${pad(s.n)}${pad(s.seq)}`, s.acct]);
    await q(`INSERT INTO review_index (reviewer_name, sheet_id, tab_name, row_index, phone8, is_submitted) VALUES ($1,$2,$3,1,$4,TRUE)`, [s.name, s.sheetId, s.tab, `0000${pad(s.n)}${pad(s.seq)}`]);
    const a = atKst(5, 9, 0), c = atKst(4, 9, 0);
    await upload(null, [{ at: a, acct: s.acct, amount: 18700 }, { at: c, acct: s.acct, amount: 18700 }]);
    const L = await look(s);
    assert.strictEqual(L.person.accountTail, s.acct.slice(-4));
    assert.deepStrictEqual(L.transfers.map(t => t.account), ['match', 'match']);
  });

  /* ── 5) 두 번 만들기 ────────────────────────────────────── */
  await section('5) 같은 이체로 두 번 → already_requested · 취소 뒤에는 다시', async () => {
    const [f, g] = (await q(`SELECT first_key, second_key FROM payment_refund_requests WHERE id=$1`, [r1.id])).map(r => [r.first_key, r.second_key])[0];
    const e = await rejects(create(s1, { firstKey: f, secondKey: g }), 'already_requested');
    assert.strictEqual(e.status, 409);
    await ro(() => svc.cancel({ id: r1.id, reason: '시험 취소', by: '가짜직원' }));
    const r2 = (await create(s1, { firstKey: f, secondKey: g, recipientConfirmed: true })).request;
    assert.notStrictEqual(r2.id, r1.id);
    assert.notStrictEqual(r2.link, r1.link);
    r1 = r2;
  });

  await section('5-2) 동시에 두 요청(같은 이체 · 분이 다른 직접 적기) → 하나만', async () => {
    const s = await scene({ price: 19100 }); const b = await batch(); const a = atKst(5, 9, 0), c = atKst(4, 9, 0);
    await item(s, b, { at: a });
    await upload(b, [{ at: a, acct: s.acct, amount: 19100 }]);
    const f = (await look(s)).transfers[0].key;
    const mk = ms => svc.createRequest({ participantId: s.id, firstKey: f, manual: { at: localInput(ms), amount: 19100 }, recipientConfirmed: true, by: '가짜직원' });
    const out = await ro(() => Promise.allSettled([mk(c), mk(c + 60000)]));
    assert.deepStrictEqual(out.map(o => o.status).sort(), ['fulfilled', 'rejected']);
    assert.strictEqual(out.find(o => o.status === 'rejected').reason.code, 'already_requested');
    assert.strictEqual((await q(`SELECT COUNT(*)::int AS c FROM payment_refund_requests WHERE participant_id=$1`, [s.id]))[0].c, 1);
  });

  await section('5-3) 유니크 색인: 살아 있는 second_key 는 하나(표가 직접 막는다)', async () => {
    const ins = () => q(`INSERT INTO payment_refund_requests (token, participant_id, sheet_id, tab_name, row_index, first_key, first_paid_at, second_key, second_paid_at, second_amount, amount)
                         VALUES ($1, gen_random_uuid(), 'X','Y',1,'a',NOW(),'dup:key',NOW(),1,1)`, [crypto.randomBytes(12).toString('hex')]);
    await ins();
    await assert.rejects(ins(), /duplicate key|unique/i);
    await q(`DELETE FROM payment_refund_requests WHERE second_key='dup:key'`);
  });

  await section('5-4) 다른 모양의 키(파일 요청 뒤 통장 줄)도 같은 이체로 본다', async () => {
    const s = await scene({ price: 19200 }); const b = await batch(); const a = atKst(5, 9, 0), c = atKst(4, 9, 0);
    await item(s, b, { at: a });
    await upload(b, [{ at: a, acct: s.acct, amount: 19200 }]);
    const bk = await bankRow(c, 19200);
    const f = (await look(s)).transfers[0].key;
    await create(s, { firstKey: f, secondKey: bk, recipientConfirmed: true });
    await upload(b, [{ at: c + 40000, acct: s.acct, amount: 19200 }], { salt: 'late' });
    const L = await look(s);
    const late = L.transfers.find(t => t.key !== f);
    assert.strictEqual(late.source, 'file');
    assert.strictEqual(late.selectable, false);
    await rejects(create(s, { firstKey: f, secondKey: late.key }), 'already_requested');
  });

  /* ── 6) 직접 적기 ───────────────────────────────────────── */
  await section('6) manual — 확인 없음 / 미래 / 90일 / 처음보다 이전 / 금액 다름 / 형식 / 정상', async () => {
    const s = await scene({ price: 20500 }); const b = await batch(); const a = atKst(5, 9, 0);
    await item(s, b, { at: a });
    await upload(b, [{ at: a, acct: s.acct, amount: 20500 }]);
    const f = (await look(s)).transfers[0].key;
    const m = (at, amount = 20500, ok = true) => create(s, { firstKey: f, manual: { at, amount }, recipientConfirmed: ok });
    await rejects(m(localInput(atKst(4, 9, 0)), 20500, false), 'recipient_unconfirmed');
    await rejects(m(localInput(NOW + 2 * 3600000)), 'manual_future');
    await rejects(m(localInput(atKst(91, 9, 0))), 'manual_too_old');
    await rejects(m(localInput(atKst(6, 9, 0))), 'manual_before_first');
    await rejects(m(localInput(atKst(4, 9, 0)), 20000), 'manual_amount_mismatch');
    await rejects(m('2026-13-45T99:99'), 'manual_invalid');
    await rejects(m('2026-02-30T10:00'), 'manual_invalid');
    await rejects(m('어제'), 'manual_invalid');
    const at = atKst(4, 15, 7);
    const r = (await m(localInput(at))).request;
    assert.strictEqual(Date.parse(r.second.at), at, 'KST 로 읽는다');
    assert.strictEqual(r.recipientCheck, 'staff');
    const [row] = await q(`SELECT second_key FROM payment_refund_requests WHERE id=$1`, [r.id]);
    assert.strictEqual(row.second_key, `manual:${s.id}:${localInput(at)}:20500`);
  });

  /* ── 13) ~ 15) 실제 기록 모양 — 금액으로 목록 줄이기 · 같은 금액 ──── */
  await section('13) 이 줄 항목은 실패 하나뿐 · 다른 금액의 성공 줄 + 17일 뒤 통장 출금 → 그 금액 두 건만', async () => {
    const mine = await scene({ price: 9900 }); const b = await batch();
    await item(mine, b, { status: 'failed', price: 9500, amount: 9900, resultStatus: '결과 파일에 없음' });
    await q(`INSERT INTO reviewers (name, phone, bank_name, bank_account, account_holder) VALUES ($1,$2,'가짜은행',$3,$1)`, [mine.name, `010-0000-${pad(mine.n)}${pad(mine.seq)}`, mine.acct]);
    await q(`INSERT INTO review_index (reviewer_name, sheet_id, tab_name, row_index, phone8, is_submitted) VALUES ($1,$2,$3,1,$4,TRUE)`, [mine.name, mine.sheetId, mine.tab, `0000${pad(mine.n)}${pad(mine.seq)}`]);
    const a = atKst(20, 10, 0);
    const lines = [{ at: a, acct: mine.acct, amount: 12400 }];
    for (const [i, amount] of [22700, 8600, 39900].entries()) {   // 같은 계좌가 다른 작업에서 받은 정상 지급
      const other = await scene({ acct: mine.acct, price: amount, name: mine.name });
      const at = atKst(25 - i, 11, 0);
      await item(other, b, { at });
      lines.push({ at, acct: mine.acct, amount });
    }
    const sha = await upload(b, lines);
    const late = await bankRow(atKst(3, 10, 0), 12400);
    const unrelated = await bankRow(atKst(2, 9, 0), 39900);   // 금액만 같은 남의 이체
    await bankRow(atKst(2, 9, 30), 8600);

    const L = await look(mine);
    assert.deepStrictEqual(L.transfers.map(t => [t.amount, t.source, t.account, t.selectable]), [[12400, 'file', 'match', true], [12400, 'bank', 'unknown', true]]);
    assert.strictEqual(L.transfers[1].key, late);
    assert.strictEqual(L.hiddenCount, 3);
    assert.strictEqual(L.person.accountTail, mine.acct.slice(-4));
    const [first, second] = L.transfers.map(t => t.key);
    assert.strictEqual(L.suggested, null, '두 번째가 통장 줄이면 직원이 골라야 한다');
    // 화면에 없는 키는 만들기에서도 없는 이체다.
    await rejects(create(mine, { firstKey: first, secondKey: unrelated, recipientConfirmed: true }), 'transfer_not_found');
    await rejects(create(mine, { firstKey: `file:${sha}:2`, secondKey: second, recipientConfirmed: true }), 'transfer_not_found');
    await rejects(create(mine, { firstKey: first, secondKey: second }), 'recipient_unconfirmed');

    // 이 줄의 상품값(9,500)·항목 금액(9,900)은 파일에 없어도 통장에서 찾는다.
    const byPrice = await bankRow(atKst(1, 9, 0), 9500);
    const byItem = await bankRow(atKst(1, 9, 30), 9900);
    const L2 = await look(mine);
    assert.deepStrictEqual(L2.transfers.map(t => t.key), [first, second, byPrice, byItem]);

    const r = (await create(mine, { firstKey: first, secondKey: second, recipientConfirmed: true })).request;
    assert.deepStrictEqual([r.amount, r.recipientCheck, r.accountTail], [12400, 'staff', mine.acct.slice(-4)]);
  });

  await section('14) 같은 금액이 같은 날 4건 · 3건이 다른 줄 몫 → 이 줄 것 1건만 고를 수 있다', async () => {
    const mine = await scene({ price: 13300 }); const b = await batch(); const a = atKst(11, 9, 0);
    await item(mine, b, { at: a });
    const labels = [];
    for (let i = 1; i <= 3; i++) {
      const other = await scene({ acct: mine.acct, price: 13300 });
      await item(other, b, i < 3 ? { at: a + i * 1000 } : { status: 'pending' });
      labels.push(other.label);
    }
    await upload(b, [0, 1, 2, 3].map(i => ({ at: a + i * 1000, acct: mine.acct, amount: 13300 })));
    const L = await look(mine);
    assert.deepStrictEqual(L.transfers.map(t => t.selectable), [true, false, false, false]);
    assert.deepStrictEqual(L.transfers.slice(1).map(t => t.usedBy).sort(), labels.sort());
    assert.strictEqual(L.hiddenCount, 0, '같은 금액은 잠겨 있어도 보여 준다');
    assert.strictEqual(L.suggested, null);
    for (const t of L.transfers.slice(1)) await rejects(create(mine, { firstKey: L.transfers[0].key, secondKey: t.key }), 'transfer_in_use');
  });

  await section('15) 금액이 다른 두 이체 — suggested 없음 · 만들기 400 amount_mismatch', async () => {
    const s = await scene({ price: 14100 }); const b = await batch(); const a = atKst(6, 9, 0), c = atKst(5, 9, 0);
    await item(s, b, { at: a });
    await upload(b, [{ at: a, acct: s.acct, amount: 14100 }, { at: c, acct: s.acct, amount: 14500 }]);
    const L = await look(s);
    assert.deepStrictEqual(L.transfers.map(t => [t.amount, t.selectable]), [[14100, true], [14500, true]]);
    assert.strictEqual(L.suggested, null);
    const e = await rejects(create(s, { firstKey: L.transfers[0].key, secondKey: L.transfers[1].key }), 'amount_mismatch');
    assert.deepStrictEqual([e.status, e.message], [400, '두 이체의 금액이 같아야 합니다.']);
    assert.strictEqual((await q(`SELECT COUNT(*)::int AS c FROM payment_refund_requests WHERE participant_id=$1`, [s.id]))[0].c, 0);
  });

  /* ── 7) 상태 전이 ───────────────────────────────────────── */
  await section('7) 상태 전이 · state_changed · bankKey 검사/재사용 거부 · reopen', async () => {
    const mk = async price => {
      const s = await scene({ price }); const b = await batch(); const a = atKst(6, 9, 0), c = atKst(5, 9, 0);
      await item(s, b, { at: a });
      await upload(b, [{ at: a, acct: s.acct, amount: price }, { at: c, acct: s.acct, amount: price }]);
      const [f, g] = (await look(s)).transfers;
      return { r: (await create(s, { firstKey: f.key, secondKey: g.key, recipientConfirmed: true })).request, c };
    };
    const x = await mk(21000), y = await mk(21000);
    const id = x.r.id;
    const early = await bankRow(x.c - 60000, 21000, 'other_in');
    const wrongAmt = await bankRow(x.c + 3600000, 20999, 'other_in');
    const outRow = await bankRow(x.c + 3600000, 21000, 'other_out');
    const good = await bankRow(x.c + 7200000, 21000, 'other_in');
    const refundIn = await bankRow(x.c + 9000000, 21000, 'refund_in');

    const g = await ro(() => svc.getRequest(id));
    assert.deepStrictEqual(g.returnCandidates.map(c => c.key), [refundIn, good]);
    assert.deepStrictEqual(Object.keys(g.returnCandidates[0]).sort(), ['amount', 'at', 'bank', 'key']);

    await rejects(svc.reopen({ id, by: 'a' }), 'state_changed');
    const sent = (await ro(() => svc.markSent({ id, by: '가짜직원' }))).request;
    assert.deepStrictEqual([sent.status, sent.sentBy, !!sent.sentAt], ['sent', '가짜직원', true]);
    await rejects(svc.markSent({ id, by: 'a' }), 'state_changed');
    for (const bad of [early, wrongAmt, outRow, 'bank:kbank:none', 'junk']) await rejects(svc.markReturned({ id, bankKey: bad, by: 'a' }), 'return_row_invalid');
    const done = (await ro(() => svc.markReturned({ id, bankKey: good, by: '가짜직원' }))).request;
    assert.deepStrictEqual([done.status, done.returnedBy, !!done.returnedAt], ['returned', '가짜직원', true]);
    await rejects(svc.markReturned({ id, by: 'a' }), 'state_changed');
    await rejects(svc.cancel({ id, reason: '이유', by: 'a' }), 'state_changed');
    await rejects(svc.markReturned({ id: y.r.id, bankKey: good, by: 'a' }), 'bank_key_used');
    assert.deepStrictEqual((await svc.getRequest(y.r.id)).returnCandidates.map(c => c.key), [refundIn]);

    const re = (await ro(() => svc.reopen({ id, by: '가짜직원' }))).request;
    assert.deepStrictEqual([re.status, re.returnedAt, re.returnedBy], ['sent', null, null]);
    assert.strictEqual((await q(`SELECT returned_bank_key AS k FROM payment_refund_requests WHERE id=$1`, [id]))[0].k, null);

    await rejects(svc.cancel({ id, reason: '  ', by: 'a' }), 'reason_required');
    const can = (await ro(() => svc.cancel({ id, reason: '잘못 만듦', by: '가짜직원' }))).request;
    assert.deepStrictEqual([can.status, can.cancelReason, can.cancelledBy], ['cancelled', '잘못 만듦', '가짜직원']);
    for (const fn of [() => svc.markSent({ id }), () => svc.markReturned({ id }), () => svc.reopen({ id }), () => svc.cancel({ id, reason: 'x' })]) await rejects(fn(), 'state_changed');
    const direct = (await ro(() => svc.markReturned({ id: y.r.id, by: '가짜직원' }))).request;
    assert.strictEqual(direct.status, 'returned', 'ready 에서 바로 확인 가능');
    await rejects(svc.markSent({ id: '00000000-0000-0000-0000-000000000000' }), 'not_found');
    await rejects(svc.getRequest('nope'), 'not_found');
  });

  await section('7-2) 목록 — 합계는 limit 과 무관 · status 검사(순서는 30)', async () => {
    const all = await ro(() => svc.list({}));
    const [sum] = await q(`SELECT COUNT(*)::int AS c, COALESCE(SUM(amount),0)::int AS a FROM payment_refund_requests WHERE status IN ('ready','sent')`);
    assert.deepStrictEqual(all.summary, { waitingCount: sum.c, waitingAmount: sum.a });
    assert.ok(sum.c >= 2);
    const one = await svc.list({ limit: 1 });
    assert.deepStrictEqual(one.summary, all.summary);
    const done = await svc.list({ status: 'returned' });
    assert.ok(done.items.length && done.items.every(i => i.status === 'returned'));
    await rejects(svc.list({ status: 'bogus' }), 'invalid_input');
  });

  /* ── 8) 문구 ────────────────────────────────────────────── */
  await section('8) buildMessage 전체 문자열 · 오전/오후/정오/자정/빈 값 · 서버 시간대 무관', async () => {
    const req = {
      name: '가짜이름', workLabel: '가짜 작업', bankName: '가짜은행', accountTail: '0001', transferMemo: '가짜표시', amount: 15000,
      first: { at: '2026-12-01T00:05:00.000Z', amount: 15000 }, second: { at: '2026-12-03T05:30:00.000Z', amount: 1234000 },
    };
    req.amount = 1234000;
    const company = { bank: '가짜회사은행', account: '90000000000002', holder: '가짜회사' };
    const link = 'https://example.test/refund#t=abc';
    const want = [
      '가짜이름님, 인애드컴퍼니입니다.',
      '가짜 작업 상품값이 두 번 입금되어 연락드렸습니다.',
      '',
      '처음 입금 15,000원',
      '2026년 12월 1일(화) 오전 9:05',
      '',
      '중복 입금 1,234,000원',
      '2026년 12월 3일(목) 오후 2:30',
      '',
      '받으신 계좌: 가짜은행 끝자리 0001',
      '통장에 찍힌 이름: 가짜표시',
      '',
      '두 번째로 입금된 1,234,000원을 돌려주시면 됩니다.',
      '아래 링크에서 바로 보내실 수 있습니다.',
      'https://example.test/refund#t=abc',
      '',
      '직접 보내실 계좌',
      '가짜회사은행 90000000000002',
      '예금주 가짜회사',
      '',
      '번거롭게 해드려 죄송합니다.',
    ].join('\n');
    const before = process.env.TZ;
    const offsets = [];
    try {
      for (const tz of ['UTC', 'America/New_York', 'Asia/Seoul']) {
        process.env.TZ = tz;
        offsets.push(new Date('2026-12-01T00:00:00Z').getTimezoneOffset());
        assert.strictEqual(svc.buildMessage(req, company, link), want, tz);
        const edge = svc.buildMessage({ ...req, first: { at: '2026-12-01T15:00:00.000Z', amount: 1 }, second: { at: '2026-12-02T03:00:00.000Z', amount: 1 } }, company, link);
        assert.ok(edge.includes('2026년 12월 2일(수) 오전 12:00'), tz + ' 자정\n' + edge);
        assert.ok(edge.includes('2026년 12월 2일(수) 오후 12:00'), tz + ' 정오');
      }
    } finally { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; }
    assert.deepStrictEqual(offsets, [0, 300, -540], '시간대가 실제로 바뀌었다');
    assert.ok(!want.includes('안녕하세요'));
    assert.strictEqual(svc.buildMessage({ ...req, transferMemo: '' }, company, link), want.replace('\n통장에 찍힌 이름: 가짜표시', ''));
    assert.strictEqual(svc.buildMessage({ ...req, accountTail: '' }, company, link), want.replace('\n받으신 계좌: 가짜은행 끝자리 0001', ''));
    assert.strictEqual(svc.buildMessage(req, { bank: '', account: '', holder: '' }, link),
      want.replace('\n직접 보내실 계좌\n가짜회사은행 90000000000002\n예금주 가짜회사\n', ''));
  });

  /* ── 9) · 10) HTTP ──────────────────────────────────────── */
  const express = require('express');
  const jwt = require('jsonwebtoken');
  const app = express();
  app.use(require('cors')(require('../src/middleware/cors.middleware').corsOptions));
  app.use(express.json());
  app.use('/api/trackb', require('../src/routes/trackB.routes'));
  app.use('/api/refund', require('../src/routes/refundPublic.routes'));
  app.use((err, req, res, next) => res.status(500).json({ error: String(err && err.message) }));   // eslint-disable-line no-unused-vars
  const srv = app.listen(0, '127.0.0.1');
  await new Promise(res => srv.once('listening', res));
  // 뒤쪽 HTTP 시험(31)까지 5초 넘게 걸리면, 기본값(5초)에서는 서버가 닫는 중인 연결을 fetch 가 다시 써서 'fetch failed' 가 난다.
  srv.keepAliveTimeout = 10 * 60 * 1000;
  const base = `http://127.0.0.1:${srv.address().port}`;
  const tok = role => jwt.sign({ role, name: role + '-user', username: role + '-user', advertiserId: role === 'advertiser' ? 'ADV1' : undefined }, 'test-secret', { expiresIn: '1h' });
  const call = async (method, url, role, body, headers = {}) => {
    const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(role ? { Authorization: 'Bearer ' + tok(role) } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    let json = null;
    try { json = await res.json(); } catch (_) { /* 본문 없음 */ }
    return { status: res.status, body: json, headers: res.headers };
  };
  const R = '/api/trackb/payment/refund';

  await section('10) 권한 — 로그인 없음 401 · 광고주·일반 직원 403 · 관리자·마스터 200', async () => {
    const id = r1.id;
    const all = [['GET', R + '/lookup?participantId=' + s1.id], ['POST', R], ['GET', R], ['GET', R + '/' + id],
      ['POST', `${R}/${id}/sent`], ['POST', `${R}/${id}/returned`], ['POST', `${R}/${id}/cancel`], ['POST', `${R}/${id}/reopen`],
      ['GET', R + '-account'], ['POST', R + '-account']];
    const before = await q(`SELECT md5(string_agg(x::text,'|' ORDER BY x::text)) AS h FROM payment_refund_requests x`);
    for (const [m, u] of all) {
      const body = m === 'POST' ? { confirm: true, reason: 'x', bank: 'x', account: '90000000000009', holder: 'x' } : undefined;
      assert.strictEqual((await call(m, u, null, body)).status, 401, m + u);
      for (const role of ['advertiser', 'staff']) assert.strictEqual((await call(m, u, role, body)).status, 403, role + m + u);
    }
    assert.deepStrictEqual(await q(`SELECT md5(string_agg(x::text,'|' ORDER BY x::text)) AS h FROM payment_refund_requests x`), before);
    for (const role of ['admin', 'master']) assert.strictEqual((await call('GET', R, role)).status, 200, role);
  });

  await section('직원 HTTP — lookup 이 :id 보다 먼저 · 오류 모양 · id 검사 · 계좌 GET/POST', async () => {
    const L = await call('GET', R + '/lookup?participantId=' + s1.id, 'admin');
    assert.strictEqual(L.status, 200);
    assert.deepStrictEqual(Object.keys(L.body).sort(), ['bankInFrom', 'bankSyncedAt', 'existing', 'hiddenCount', 'ok', 'person', 'returnRows', 'suggested', 'transfers', 'unreadableFiles']);
    assert.deepStrictEqual(Object.keys(L.body.transfers[0]).sort(), ['account', 'accountTail', 'amount', 'at', 'bankName', 'confirmReason', 'confirmText', 'key', 'markedAs', 'memo', 'needsConfirm', 'reason', 'selectable', 'source', 'usedBy', 'usedByRowNo']);
    const one = await call('GET', R + '/' + r1.id, 'admin');
    assert.strictEqual(one.status, 200);
    assert.deepStrictEqual(Object.keys(one.body.request).sort(), ['accountTail', 'amount', 'bankName', 'cancelReason', 'cancelledAt', 'cancelledBy', 'conflict', 'createdAt','createdBy', 'first', 'id', 'link', 'message', 'name', 'recipientCheck', 'recipientCheckedAt', 'recipientCheckedBy', 'reopenedAt', 'reopenedBy', 'returnedAt', 'returnedBy', 'rowNo', 'second', 'sentAt', 'sentBy', 'status', 'transferMemo', 'workLabel']);
    assert.deepStrictEqual(Object.keys(one.body.request.first).sort(), ['accountTail', 'amount', 'at', 'bankName']);
    const bad = await call('GET', R + '/not-a-uuid', 'admin');
    assert.deepStrictEqual([bad.status, bad.body.ok, bad.body.code, typeof bad.body.error], [404, false, 'not_found', 'string']);
    const sent = await call('POST', `${R}/${r1.id}/sent`, 'admin', {});
    assert.deepStrictEqual([sent.status, sent.body.ok, sent.body.request.status, sent.body.request.sentBy], [200, true, 'sent', 'admin-user']);
    const again = await call('POST', `${R}/${r1.id}/sent`, 'admin', {});
    assert.deepStrictEqual([again.status, again.body.code], [409, 'state_changed']);
    const dup = await call('POST', R, 'admin', { participantId: s1.id, firstKey: L.body.transfers[0].key, secondKey: L.body.transfers[1].key });
    assert.deepStrictEqual([dup.status, dup.body.code, dup.body.requestId], [409, 'already_requested', r1.id]);
    const acc = await call('GET', R + '-account', 'admin');
    assert.deepStrictEqual(Object.keys(acc.body).sort(), ['account', 'lastChange', 'ok', 'sentCount']);
    assert.deepStrictEqual(acc.body.account, { bank: '가짜은행', account: '90000000000001', holder: '가짜예금주' });
    const noConfirm = await call('POST', R + '-account', 'admin', { bank: '가짜은행', account: '90000000000003', holder: '가짜예금주' });
    assert.deepStrictEqual([noConfirm.status, noConfirm.body.code], [400, 'confirm_required']);
  });

  const tokenOf = async id => (await q(`SELECT token FROM payment_refund_requests WHERE id=$1`, [id]))[0].token;
  const pub = (t, extra) => call('GET', '/api/refund', null, undefined, { ...(t == null ? {} : { 'x-refund-token': t }), ...extra });

  await section('9) 공개 응답 — 키 집합 고정 · returned/closed 에 회사 계좌 없음 · 404 · no-store', async () => {
    const t = await tokenOf(r1.id);
    const open = await pub(t);
    assert.strictEqual(open.status, 200);
    assert.strictEqual(open.headers.get('cache-control'), 'no-store');
    const KEYS = ['accountTail', 'amount', 'bankName', 'company', 'first', 'name', 'ok', 'returnedAt', 'second', 'state', 'transferMemo', 'workLabel'];
    assert.deepStrictEqual(Object.keys(open.body).sort(), KEYS);
    assert.deepStrictEqual(Object.keys(open.body.first).sort(), ['accountTail', 'amount', 'at', 'bankName']);
    assert.deepStrictEqual(Object.keys(open.body.second).sort(), ['accountTail', 'amount', 'at', 'bankName']);
    assert.deepStrictEqual(Object.keys(open.body.company).sort(), ['account', 'bank', 'holder']);
    assert.strictEqual(open.body.state, 'open');
    assert.strictEqual(open.body.accountTail, s1.acct.slice(-4));
    const text = JSON.stringify(open.body);
    for (const secret of [s1.acct, s1.sheetId, s1.id, r1.id, '가짜직원', 'admin-user', `0000${pad(s1.n)}${pad(s1.seq)}`, t]) assert.ok(!text.includes(secret), '샘: ' + secret);

    await svc.markReturned({ id: r1.id, by: '가짜직원' });
    const done = await pub(t);
    assert.strictEqual(done.body.state, 'returned');
    assert.deepStrictEqual(Object.keys(done.body).sort(), KEYS.filter(k => k !== 'company'));
    assert.ok(!JSON.stringify(done.body).includes('90000000000001'));
    await svc.reopen({ id: r1.id, by: 'a' });
    await svc.cancel({ id: r1.id, reason: '시험', by: 'a' });
    const closed = await pub(t);
    assert.deepStrictEqual(closed.body, { ok: true, state: 'closed' });
    assert.strictEqual(closed.headers.get('cache-control'), 'no-store');

    const shapes = [await pub(null), await pub(''), await pub('short'), await pub('!'.repeat(32)), await pub('A'.repeat(32))];
    for (const x of shapes) {
      assert.strictEqual(x.status, 404);
      assert.strictEqual(x.body.code, 'not_found');
      assert.strictEqual(x.body.ok, false);
      assert.deepStrictEqual(x.body, shapes[0].body);
      assert.strictEqual(x.headers.get('cache-control'), 'no-store');
    }
    assert.strictEqual((await call('GET', '/api/refund?t=' + t, null)).status, 404, '주소의 토큰은 받지 않는다');
    assert.ok((await call('POST', '/api/refund', null, {}, { 'x-refund-token': t })).status === 404, 'GET 만');
    const pre = await fetch(base + '/api/refund', { method: 'OPTIONS', headers: { Origin: 'https://abc.review-web-system.pages.dev', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'x-refund-token' } });
    assert.ok(/x-refund-token/i.test(pre.headers.get('access-control-allow-headers') || ''), '사전 확인 허용 헤더');
  });

  await section('9-2) 공개 주소는 분당 30회', async () => {
    let last = null, count = 0;
    for (let i = 0; i < 40; i++) {
      last = await pub('A'.repeat(32), { 'x-real-ip': '203.0.113.9' });
      if (last.status === 429) break;
      count++;
    }
    assert.deepStrictEqual([count, last.status, last.body.code], [30, 429, 'rate_limited']);
    assert.strictEqual(last.headers.get('cache-control'), 'no-store');
    assert.strictEqual((await pub('A'.repeat(32), { 'x-real-ip': '203.0.113.10' })).status, 404, '다른 주소는 따로');
  });

  /* ═══ 3차 — 이체의 주인 판정 ═════════════════════════════════ */
  const uploadIdOf = async sha => (await q(`SELECT id FROM payment_result_uploads WHERE file_sha256=$1 ORDER BY uploaded_at, id LIMIT 1`, [sha]))[0].id;
  const approve = async (batchId, sha, seq, s, decision = 'APPROVED') => q(
    `INSERT INTO unconfirmed_transfer_reviews (batch_id, upload_id, result_seq, sheet_id, tab_name, participant_row_index, decision) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [batchId, await uploadIdOf(sha), seq, s.sheetId, s.tab, s.seq, decision]);
  const external = (sha, seq, name, amount) => q(`INSERT INTO external_work_transfers (file_sha256, result_seq, work_name, amount) VALUES ($1,$2,$3,$4)`, [sha, seq, name, amount]);
  // 처음 입금(이 줄 항목) + 두 번째 성공 줄 하나
  const pairScene = async (price, opts = {}) => {
    const s = await scene({ price, ...opts }); const b = await batch(); const a = atKst(7, 9, 0), c = atKst(6, 9, 0);
    await item(s, b, { at: a });
    const sha = await upload(b, [{ at: a, acct: s.acct, amount: price }, { at: c, acct: s.acct, amount: price, memo: opts.memo2 }]);
    return { s, b, a, c, sha };
  };
  const keysOf = L => L.transfers.map(t => t.key);
  const flags = t => [t.selectable, t.needsConfirm, t.confirmReason];

  await section('16) 미확인 승인이 다른 줄로 간 이체는 잠근다(행 번호 함께) · 검토 건만 열린 것도 잠근다', async () => {
    for (const [price, decision] of [[31000, 'APPROVED'], [31100, 'DUPLICATE_CASE_OPENED']]) {
      const x = await pairScene(price);
      const other = await scene({ price, boardNo: 128 });
      await approve(x.b, x.sha, 2, other, decision);
      const L = await look(x.s);
      assert.deepStrictEqual(flags(L.transfers[1]), [false, false, null], decision);
      assert.deepStrictEqual([L.transfers[1].usedBy, L.transfers[1].usedByRowNo], [other.label, 128]);
      assert.strictEqual(L.suggested, null);
      await rejects(create(x.s, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1], recipientConfirmed: true }), 'transfer_in_use');
    }
  });

  await section('16-2) 승인이 바로 이 줄로 간 이체 = 이 줄의 입금 — 이체 자체는 확인 불필요, 두 이체의 표시가 다르면 쌍으로 확인', async () => {
    const x = await pairScene(31200, { memo2: '다른표시' });
    await approve(x.b, x.sha, 2, x.s);
    const L = await look(x.s);
    assert.deepStrictEqual(flags(L.transfers[1]), [true, false, null]);
    assert.strictEqual(L.suggested, null, '둘 중 하나가 이 줄로 정해진 이체여도 표시가 서로 다르면 추천하지 않는다');
    const e = await rejects(create(x.s, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1] }), 'recipient_unconfirmed');
    assert.strictEqual(e.confirmReason, 'memo_pair');
  });

  await section('16-3) 금액 불일치 수동 대조 — 다른 줄 것은 잠금 · 이 줄 것은 항목 하나와 합친다', async () => {
    const x = await pairScene(31300);
    const other = await scene({ price: 31300 });
    const otherItem = await item(other, x.b, { status: 'paid', at: atKst(2, 9, 0), acct: '91111111111111', amount: 30000, price: 30000 });
    await q(`INSERT INTO payment_amount_mismatch_reconciliations (batch_id, upload_id, result_seq, batch_item_id, expected_amount, workboard_product_amount, workboard_amount, actual_amount, review_note)
             VALUES ($1,$2,2,$3,30000,31300,31300,31300,'시험')`, [x.b, await uploadIdOf(x.sha), otherItem]);
    const L = await look(x.s);
    assert.deepStrictEqual([L.transfers[1].selectable, L.transfers[1].usedBy], [false, other.label]);
  });

  await section('16-4) 계좌 불일치 수동 대조가 이 줄로 간 것 — 고친 계좌의 이체도 찾고 항목과 두 번으로 세지 않는다', async () => {
    const s = await scene({ price: 31400 }); const b = await batch(); const a = atKst(7, 9, 0);
    const fixed = '92222222222222';
    const sha = await upload(b, [{ at: a, acct: fixed, amount: 31400 }]);
    const itemId = await item(s, b, { at: a });
    await q(`INSERT INTO payment_account_mismatch_reconciliations (batch_id, upload_id, result_seq, batch_item_id, expected_account_tail, result_account_tail, amount)
             VALUES ($1,$2,1,$3,$4,'2222',31400)`, [b, await uploadIdOf(sha), itemId, s.acct.slice(-4)]);
    const L = await look(s);
    assert.deepStrictEqual(L.transfers.map(t => [t.source, t.account, t.accountTail]), [['file', 'match', '2222']]);
  });

  await section('17) 「리뷰웹 밖 작업」 표시 = 잠그지 않고 직원 확인(external · markedAs) · 확인 없으면 거부 · staff', async () => {
    const x = await pairScene(32100);
    await external(x.sha, 2, '가짜 밖 작업', 32100);
    const L = await look(x.s);
    const t = L.transfers[1];
    assert.deepStrictEqual(flags(t), [true, true, 'external']);
    assert.deepStrictEqual([t.usedBy, t.markedAs], [null, '가짜 밖 작업']);
    assert.ok(t.confirmText.includes('가짜 밖 작업'));
    assert.strictEqual(L.suggested, null);
    await rejects(create(x.s, { firstKey: L.transfers[0].key, secondKey: t.key }), 'recipient_unconfirmed');
    const r = (await create(x.s, { firstKey: L.transfers[0].key, secondKey: t.key, recipientConfirmed: true })).request;
    assert.deepStrictEqual([r.recipientCheck, r.recipientCheckedBy], ['staff', '가짜직원']);
  });

  await section('17-3) 처음 입금 쪽만 확인이 필요해도 확인 없이는 만들지 않는다', async () => {
    const s = await scene({ price: 32200 }); const b = await batch(); const a = atKst(7, 9, 0), c = atKst(6, 9, 0);
    await item(s, b, { status: 'pending' });
    const sha = await upload(b, [{ at: a, acct: s.acct, amount: 32200 }, { at: c, acct: s.acct, amount: 32200 }]);
    await external(sha, 1, '가짜 밖 작업', 32200);
    const L = await look(s);
    assert.deepStrictEqual(L.transfers.map(t => t.needsConfirm), [true, false]);
    await rejects(create(s, { firstKey: L.transfers[0].key, secondKey: L.transfers[1].key }), 'recipient_unconfirmed');
    assert.strictEqual((await create(s, { firstKey: L.transfers[0].key, secondKey: L.transfers[1].key, recipientConfirmed: true })).request.recipientCheck, 'staff');
  });

  await section('18) 다른 줄의 실패·취소 항목 몫 = 잠그지 않고 직원 확인(other_failed)', async () => {
    for (const [price, status] of [[33000, 'failed'], [33100, 'cancelled']]) {
      const x = await pairScene(price);
      const other = await scene({ acct: x.s.acct, price });
      await item(other, x.b, { status });
      const L = await look(x.s);
      assert.deepStrictEqual(flags(L.transfers[1]), [true, true, 'other_failed'], status);
      assert.strictEqual(L.transfers[1].usedBy, null);
      assert.ok(L.transfers[1].confirmText.includes(other.label));
      assert.strictEqual(L.suggested, null);
      await rejects(create(x.s, { firstKey: L.transfers[0].key, secondKey: L.transfers[1].key }), 'recipient_unconfirmed');
    }
  });

  await section('19) 통장 표시가 이 줄과 다르면 memo · 같은 표시 두 건이 있으면 그 둘만 추천', async () => {
    const s = await scene({ price: 34000 }); const b = await batch(); const a = atKst(7, 9, 0), c = atKst(6, 9, 0), d = atKst(5, 9, 0);
    await item(s, b, { at: a });
    await upload(b, [{ at: a, acct: s.acct, amount: 34000 }, { at: c, acct: s.acct, amount: 34000, memo: '다른작업' }, { at: d, acct: s.acct, amount: 34000, memo: ' 가짜 통장표시 ' }]);
    const bk = await bankRow(atKst(4, 9, 0), 34000);
    const L = await look(s);
    assert.deepStrictEqual(L.transfers.map(t => [t.source, t.confirmReason]), [['file', null], ['file', 'memo'], ['file', null], ['bank', 'recipient']]);
    assert.strictEqual(L.transfers[1].memo, '다른작업');
    assert.deepStrictEqual(L.suggested, { firstKey: L.transfers[0].key, secondKey: L.transfers[2].key }, '다른 통장 줄이 섞여 있어도 추천한다');
    assert.deepStrictEqual([L.transfers[3].key, L.transfers[3].selectable, L.transfers[3].needsConfirm], [bk, true, true], '통장 줄은 목록에 있되 확인 필요');
    const e = await rejects(create(s, { firstKey: L.transfers[0].key, secondKey: L.transfers[1].key }), 'recipient_unconfirmed');
    assert.ok(e.confirmText.includes('다른작업'), e.confirmText);
  });

  await section('19-2) 이 줄의 통장 표시를 몰라도 두 이체의 표시가 서로 다르면 쌍으로 확인(memo_pair) — 이체 하나씩은 확인 불필요', async () => {
    const s = await scene({ price: 34100 }); const b = await batch(); const a = atKst(7, 9, 0), c = atKst(6, 9, 0);
    await item(s, b, { at: a, memo: null });
    await upload(b, [{ at: a, acct: s.acct, amount: 34100, memo: '아무거나' }, { at: c, acct: s.acct, amount: 34100, memo: '다른것' }]);
    const L = await look(s);
    assert.deepStrictEqual(L.transfers.map(t => t.needsConfirm), [false, false]);
    assert.strictEqual(L.suggested, null);
    const e = await rejects(create(s, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1] }), 'recipient_unconfirmed');
    assert.strictEqual(e.confirmReason, 'memo_pair');
    assert.ok(e.confirmText.includes('아무거나') && e.confirmText.includes('다른것'), e.confirmText);
    const r = (await create(s, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1], recipientConfirmed: true })).request;
    assert.strictEqual(r.recipientCheck, 'staff');
  });

  await section('19-3) 공백만 다른 표시는 같은 표시 · 한쪽 표시를 모르면(통장 줄) 쌍 검사를 건너뛴다', async () => {
    const s = await scene({ price: 34200 }); const b = await batch(); const a = atKst(7, 9, 0), c = atKst(6, 9, 0);
    await item(s, b, { at: a });
    await upload(b, [{ at: a, acct: s.acct, amount: 34200, memo: '가짜 통장표시' }, { at: c, acct: s.acct, amount: 34200 }]);
    const bk = await bankRow(atKst(5, 9, 0), 34200);
    const L = await look(s);
    assert.deepStrictEqual(L.suggested, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1] });
    const e = await rejects(create(s, { firstKey: keysOf(L)[0], secondKey: bk }), 'recipient_unconfirmed');
    assert.strictEqual(e.confirmReason, 'recipient');
  });

  await section('19-4) 결과 파일 두 줄은 빈 통장 표시도 값으로 비교한다 · 통장·직접 적기는 건너뛴다', async () => {
    for (const [price, m1, m2, shown] of [[34300, '', '다른작업', '없음 / 다른작업'], [34400, '다른작업', '', '다른작업 / 없음']]) {
      const s = await scene({ price }); const b = await batch(); const a = atKst(7, 9, 0), c = atKst(6, 9, 0);
      await item(s, b, { at: a, memo: '' });   // 이 줄의 표시를 몰라 이체 하나씩은 못 가린다
      await upload(b, [{ at: a, acct: s.acct, amount: price, memo: m1 }, { at: c, acct: s.acct, amount: price, memo: m2 }]);
      const L = await look(s);
      assert.deepStrictEqual(L.transfers.map(t => t.needsConfirm), [false, false]);
      assert.strictEqual(L.suggested, null, shown);
      const e = await rejects(create(s, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1] }), 'recipient_unconfirmed');
      assert.strictEqual(e.confirmReason, 'memo_pair');
      assert.ok(e.confirmText.includes(shown), e.confirmText);
    }
    const s = await scene({ price: 34500 }); const b = await batch(); const a = atKst(7, 9, 0), c = atKst(6, 9, 0);
    await item(s, b, { at: a, memo: '' });
    await upload(b, [{ at: a, acct: s.acct, amount: 34500, memo: '' }, { at: c, acct: s.acct, amount: 34500, memo: '' }]);
    const bk = await bankRow(atKst(5, 9, 0), 34500);
    const L = await look(s);
    assert.deepStrictEqual(L.suggested, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1] }, '둘 다 빈칸이면 같은 값');
    for (const second of [{ secondKey: bk }, { manual: { at: localInput(atKst(4, 9, 0)), amount: 34500 } }]) {
      const e = await rejects(create(s, { firstKey: keysOf(L)[0], ...second }), 'recipient_unconfirmed');
      assert.strictEqual(e.confirmReason, 'recipient');
      assert.ok(!e.confirmText.includes('서로 다릅니다'), e.confirmText);
    }
  });

  /* ═══ 같은 초 · 몇 초 간격 ═══════════════════════════════════ */
  await section('21) 몇 초 간격의 파일 줄은 서로 다른 이체 — 앞의 두 줄로 만든 뒤 세 번째도 만든다', async () => {
    const s = await scene({ price: 35000 }); const b = await batch(); const a = atKst(7, 9, 0);
    await item(s, b, { at: a });
    await upload(b, [0, 10000, 20000].map(d => ({ at: a + d, acct: s.acct, amount: 35000 })));
    const [f, g, h] = keysOf(await look(s));
    await create(s, { firstKey: f, secondKey: g, recipientConfirmed: true });
    const L = await look(s);
    assert.deepStrictEqual(L.transfers.map(t => t.selectable), [true, false, true]);
    const r = (await create(s, { firstKey: f, secondKey: h, recipientConfirmed: true })).request;
    assert.strictEqual(r.recipientCheck, 'bank');
  });

  await section('21-2) 같은 초의 두 줄 — 추천하고 만든다', async () => {
    const s = await scene({ price: 35100 }); const b = await batch(); const a = atKst(7, 9, 0);
    await item(s, b, { at: a });
    await upload(b, [{ at: a, acct: s.acct, amount: 35100 }, { at: a, acct: s.acct, amount: 35100 }]);
    const L = await look(s);
    assert.ok(L.suggested && L.suggested.firstKey !== L.suggested.secondKey);
    await create(s, { firstKey: L.suggested.firstKey, secondKey: L.suggested.secondKey, recipientConfirmed: true });
    await rejects(create(s, { firstKey: L.suggested.firstKey, secondKey: L.suggested.secondKey }), 'already_requested');
  });

  await section('21-3) 끝 4자리+이름이 같은 다른 참여자 — 파일 줄끼리는 막지 않는다', async () => {
    const x = await scene({ price: 35200, name: '가짜동명', acct: '93000000007777' });
    const y = await scene({ price: 35200, name: '가짜동명', acct: '94000000007777' });
    const b = await batch(); const a = atKst(7, 9, 0), c = atKst(6, 9, 0);
    await item(x, b, { at: a }); await item(y, b, { at: a + 30000 });
    await upload(b, [{ at: a, acct: x.acct, amount: 35200 }, { at: c, acct: x.acct, amount: 35200 },
      { at: a + 30000, acct: y.acct, amount: 35200 }, { at: c + 30000, acct: y.acct, amount: 35200 }]);
    const lx = await look(x); await create(x, { firstKey: keysOf(lx)[0], secondKey: keysOf(lx)[1], recipientConfirmed: true });
    const ly = await look(y);
    assert.deepStrictEqual(ly.transfers.map(t => t.selectable), [true, true]);
    await create(y, { firstKey: keysOf(ly)[0], secondKey: keysOf(ly)[1], recipientConfirmed: true });
  });

  /* ═══ 화면 줄 번호 · 줄을 모를 때 ═════════════════════════════ */
  await section('22) rowNo = 작업표 번호 칸(고친 값이 이긴다) · seq 가 아니다', async () => {
    const x = await pairScene(36000, { seq: 81, boardNo: 80 });
    const L = await look(x.s);
    assert.strictEqual(L.person.rowNo, 80);
    const r = (await create(x.s, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1], recipientConfirmed: true })).request;
    assert.strictEqual(r.rowNo, 80);
    await q(`INSERT INTO participant_edits (sheet_id, tab_name, anchor_type, anchor_value, field, kind, value_text, created_by) VALUES ($1,$2,'manual',$3,'col:번호','text','128','시험')`, [x.s.sheetId, x.s.tab, x.s.id]);
    assert.strictEqual((await look(x.s)).person.rowNo, 128);
    assert.strictEqual((await svc.getRequest(r.id)).request.rowNo, 128);
    // 목록은 줄 번호를 계산하지 않는다(작업마다 작업표를 다시 읽어 느려진다).
    assert.strictEqual((await svc.list({})).items.find(i => i.id === r.id).rowNo, null);
  });

  await section('23) 줄 없이 이름으로 — 하나면 그대로 · 여럿이면 choices · 없으면 not_found', async () => {
    const sheetId = 'FAKE_SHEET_NAMES', tab = '가짜 이름 작업';
    const one = await scene({ sheetId, tab, seq: 1, name: '가짜홀로', price: 36100 });
    const L = await ro(() => svc.lookupTransfers({ sheetId, tabName: tab, name: '가짜홀로' }));
    assert.strictEqual(L.person.participantId, one.id);
    const a = await scene({ sheetId, tab, seq: 2, name: '가짜둘', price: 36100, boardNo: 7 });
    const b = await scene({ sheetId, tab, seq: 3, name: '가짜둘', price: 36100, boardNo: 8 });
    const bid = await batch(); const at = atKst(4, 9, 0);
    await item(b, bid, { at });
    const [o] = await q(`INSERT INTO order_submissions (sheet_id, tab_name, order_num) VALUES ($1,$2,'FAKE-20260000123456') RETURNING id`, [sheetId, tab]);
    await q(`UPDATE campaign_participants SET order_submission_id=$2 WHERE id=$1`, [b.id, o.id]);
    const C = await ro(() => svc.lookupTransfers({ sheetId, tabName: tab, name: '가짜둘' }));
    assert.deepStrictEqual(C, { choices: [
      { participantId: a.id, rowNo: 7, name: '가짜둘', orderTail: '', paidAt: null },
      { participantId: b.id, rowNo: 8, name: '가짜둘', orderTail: '3456', paidAt: iso(at) },
    ] });
    await rejects(svc.lookupTransfers({ sheetId, tabName: tab, name: '가짜없음' }), 'not_found');
    await rejects(svc.lookupTransfers({ sheetId, tabName: tab }), 'invalid_input');
    const H = await call('GET', `${R}/lookup?sheetId=${sheetId}&tabName=${encodeURIComponent(tab)}&name=${encodeURIComponent('가짜둘')}`, 'admin');
    assert.deepStrictEqual([H.status, H.body.ok, H.body.choices.length], [200, true, 2]);
  });

  /* ═══ 기준 계좌 ═════════════════════════════════════════════ */
  await section('24) 이 줄 항목이 실패뿐이고 지금 등록 계좌가 없으면 실패 항목 계좌로 찾는다', async () => {
    const s = await scene({ price: 37000 }); const b = await batch(); const a = atKst(7, 9, 0), c = atKst(6, 9, 0);
    await item(s, b, { status: 'failed', resultStatus: '결과 파일에 없음' });
    await upload(b, [{ at: a, acct: s.acct, amount: 37000 }, { at: c, acct: s.acct, amount: 37000 }]);
    const L = await look(s);
    assert.strictEqual(L.person.accountTail, s.acct.slice(-4));
    assert.strictEqual(L.transfers.length, 2);
  });

  await section('24-2) 실패 뒤 다른 계좌로 다시 보낸 중복 — 두 계좌 다 찾고 account_differs · 끝자리를 각각 낸다', async () => {
    const s = await scene({ price: 37100 }); const b = await batch(); const a = atKst(7, 9, 0), c = atKst(6, 9, 0);
    const wrong = '95000000001234';
    await item(s, b, { status: 'failed', acct: wrong, resultStatus: '결과 파일에 없음' });
    await item(s, await batch(), { at: c });
    await upload(b, [{ at: a, acct: wrong, amount: 37100 }, { at: c, acct: s.acct, amount: 37100 }]);
    const L = await look(s);
    assert.deepStrictEqual(L.transfers.map(t => [t.accountTail, t.confirmReason]), [['1234', 'account_differs'], [s.acct.slice(-4), null]]);
    assert.strictEqual(L.suggested, null);
    await rejects(create(s, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1] }), 'recipient_unconfirmed');
    const r = (await create(s, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1], recipientConfirmed: true })).request;
    assert.deepStrictEqual([r.first.accountTail, r.second.accountTail, r.accountTail, r.recipientCheck], ['1234', s.acct.slice(-4), s.acct.slice(-4), 'staff']);
    assert.ok(r.message.includes('처음 입금: 가짜은행 끝자리 1234') && r.message.includes(`중복 입금: 가짜은행 끝자리 ${s.acct.slice(-4)}`), r.message);
  });

  /* ═══ 반대 방향 — 회수 요청 중인 이체는 다시 쓰지 않는다 ═══════ */
  const proof = require('../src/services/paymentProof.service');
  const external2 = require('../src/services/paymentExternalWork.service');
  const previewOf = async (sha, lines) => {
    const { parseTransferAt } = require('../src/utils/paymentResultParse');
    const unmatchedResults = lines.map(l => ({ seq: l.seq, accountTail: l.acct.slice(-4), amount: l.amount, holder: '가짜예금주',
      memo: '가짜통장표시', transferredAt: parseTransferAt(bankStamp(l.at)).stamp, status: '이체완료', success: true }));
    await q(`UPDATE payment_result_uploads SET summary=$2::jsonb WHERE file_sha256=$1`, [sha, JSON.stringify({ preview: { items: [], summary: {}, unmatchedResults } })]);
  };

  await section('25) 재사용 검사 — 회수 요청 중인 이체는 승인·밖 작업 표시 불가 · 취소하면 가능 · 표 없으면 통과', async () => {
    const x = await pairScene(38000);
    await previewOf(x.sha, [{ seq: 2, acct: x.s.acct, amount: 38000, at: x.c }]);
    const L = await look(x.s);
    const r = (await create(x.s, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1], recipientConfirmed: true })).request;
    const uploadId = await uploadIdOf(x.sha);
    const client = await pool.connect();
    const check = opts => proof.assertProofRowsUnused(client, { sha: x.sha, uploadId, resultSeqs: [2], ...opts });
    await assert.rejects(check(), e => e.code === 'proof_already_used');
    await check({ allowRefundRequested: true });   // 결과 파일 반영(대량이체 항목 지급 기록)은 막지 않는다
    await rejects(external2.markExternalWork({ batchId: x.b, uploadId, seqs: [2], workName: '가짜 밖 작업', by: 'a' }), 'proof_already_used');
    await q(`ALTER TABLE payment_refund_requests RENAME TO payment_refund_requests_off`);
    try { await check(); } finally { await q(`ALTER TABLE payment_refund_requests_off RENAME TO payment_refund_requests`); }
    await svc.cancel({ id: r.id, reason: '시험', by: 'a' });
    await check();
    client.release();
  });

  /* ═══ 미확인 이체 목록에서 빼기 ═══════════════════════════════ */
  const resultSvc = require('../src/services/paymentResult.service');
  const paymentSvc = require('../src/services/payment.service');
  const seqsIn = async b => (await resultSvc.getLatestResultPreview(b)).unmatchedResults.map(u => u.seq);
  const countIn = async b => (await paymentSvc.listBatches(200)).find(v => v.id === b).resultUnconfirmedCount;

  await section('26) 미확인 목록 — 회수 요청의 이체만(요청 하나에 한 줄) 빠지고 취소하면 돌아온다', async () => {
    const s = await scene({ price: 38100 }); const b = await batch(); const a = atKst(7, 9, 0), c = atKst(6, 9, 0);
    await item(s, b, { at: a });
    const lines = [{ at: c, acct: s.acct, amount: 38100 }, { at: c + 5000, acct: s.acct, amount: 38100 }, { at: a, acct: s.acct, amount: 38100 }];
    const sha = await upload(b, lines);
    await previewOf(sha, lines.map((l, i) => ({ ...l, seq: i + 1 })).slice(0, 2));
    assert.deepStrictEqual(await seqsIn(b), [1, 2]);
    const L = await look(s);
    const keyOf = seq => `file:${sha}:${seq}`;
    const r = (await create(s, { firstKey: keyOf(3), secondKey: keyOf(2), recipientConfirmed: true })).request;
    assert.ok(keysOf(L).includes(keyOf(2)));
    assert.deepStrictEqual(await seqsIn(b), [1], '같은 파일 줄만');
    const match = await resultSvc.inspectUnconfirmedWorkMatch({ batchId: b, uploadId: await uploadIdOf(sha), memo: '가짜통장표시', sheetId: s.sheetId, tabName: s.tab });
    assert.deepStrictEqual(match.results.map(x => x.seq), [1]);
    assert.strictEqual(await countIn(b), 1);
    await svc.cancel({ id: r.id, reason: '시험', by: 'a' });
    assert.deepStrictEqual(await seqsIn(b), [1, 2]);
    assert.strictEqual(await countIn(b), 2);
  });

  await section('26-2) 다른 파일·통장 줄로 만든 요청 — 끝자리·금액·2분 이내로 한 줄만 · 표 없으면 건너뛴다', async () => {
    const s = await scene({ price: 38200 }); const b = await batch(); const other = await batch(); const a = atKst(7, 9, 0), c = atKst(6, 9, 0);
    await item(s, b, { at: a });
    await upload(b, [{ at: a, acct: s.acct, amount: 38200 }]);
    const bk = await bankRow(c, 38200);
    const f = keysOf(await look(s))[0];
    await create(s, { firstKey: f, secondKey: bk, recipientConfirmed: true });
    const lines = [{ at: c + 30000, acct: s.acct, amount: 38200 }, { at: c + 60000, acct: s.acct, amount: 38200 }, { at: c + 3600000, acct: s.acct, amount: 38200 }];
    const sha = await upload(other, lines);
    await previewOf(sha, lines.map((l, i) => ({ ...l, seq: i + 1 })));
    assert.deepStrictEqual(await seqsIn(other), [2, 3]);
    await q(`ALTER TABLE payment_refund_requests RENAME TO payment_refund_requests_off`);
    try { assert.deepStrictEqual(await seqsIn(other), [1, 2, 3]); }
    finally { await q(`ALTER TABLE payment_refund_requests_off RENAME TO payment_refund_requests`); }
  });

  /* ═══ 그 밖 ═════════════════════════════════════════════════ */
  await section('27) returnRows — 이 줄 금액의, 가장 이른 후보 뒤 입금 최신 20건(이미 쓴 반환 제외) · bankInFrom', async () => {
    const x = await pairScene(39000);
    await bankRow(x.a - 3600000, 39000, 'other_in');         // 가장 이른 후보보다 앞
    await bankRow(x.c + 1000000, 38999, 'other_in');         // 다른 금액
    await bankRow(x.c + 1500000, 39000, 'bulk_out');         // 입금이 아님
    const used = await bankRow(x.c + 1700000, 39000, 'other_in');
    await q(`INSERT INTO payment_refund_requests (token, participant_id, sheet_id, tab_name, row_index, first_key, first_paid_at, second_key, second_paid_at, second_amount, amount, status, returned_bank_key)
             VALUES ($1, gen_random_uuid(), 'X','Y',1,'a',NOW(),$2,NOW(),39000,39000,'returned',$3)`, [crypto.randomBytes(24).toString('base64url'), 'used:' + used, used]);
    const rows = [];
    for (let i = 1; i <= 22; i++) rows.push(await bankRow(x.c + i * 3600000, 39000, i % 2 ? 'other_in' : 'refund_in'));
    const L = await look(x.s);
    assert.deepStrictEqual(L.returnRows.map(h => h.key), rows.slice(-20).reverse());
    assert.deepStrictEqual(Object.keys(L.returnRows[0]).sort(), ['amount', 'at', 'bank', 'key']);
    assert.ok(!('returnHints' in L));
    const [{ at }] = await q(`SELECT MAX(f) AS at FROM (SELECT MIN(traded_at) AS f FROM payment_bank_rows WHERE kind IN ('other_in','refund_in') GROUP BY bank) t`);
    assert.strictEqual(L.bankInFrom, new Date(at).toISOString());
    // 은행이 둘이면 늦게 시작한 쪽을 기준으로 한다(그 전에는 「기록 없음」이 아무 뜻도 없다).
    const late = atKst(1, 9, 0);
    await q(`INSERT INTO payment_bank_rows (bank, tid, traded_at, amount, kind) VALUES ('hana','dt:late:1',$1,1,'other_in')`, [iso(late)]);
    try { assert.strictEqual((await look(x.s)).bankInFrom, iso(late)); }
    finally { await q(`DELETE FROM payment_bank_rows WHERE tid = 'dt:late:1'`); }
  });

  await section('27-2) bankSyncedAt — 받기에 실패한 은행은 마지막으로 성공해 받은 시각 · 그것도 모르면 null', async () => {
    const x = await pairScene(39500);
    const t1 = atKst(1, 12, 0), t2 = atKst(2, 12, 0), t3 = atKst(9, 12, 0);
    const synced = async () => (await look(x.s)).bankSyncedAt;
    assert.strictEqual(await synced(), null, '받은 적이 없다');
    await q(`INSERT INTO payment_bank_sync (bank, last_synced_at, last_ok) VALUES ('kbank',$1,TRUE), ('hana',$2,TRUE)`, [iso(t1), iso(t2)]);
    try {
      assert.strictEqual(await synced(), iso(t2), '가장 뒤처진 은행');
      await q(`UPDATE payment_bank_sync SET last_ok = FALSE, last_synced_at = $1 WHERE bank = 'hana'`, [iso(atKst(0, 12, 0))]);   // 실패한 시도 시각
      assert.strictEqual(await synced(), null, '실패한 은행의 성공 기록이 없으면 모른다');
      await q(`INSERT INTO payment_bank_rows (bank, tid, traded_at, amount, kind, collected_at) VALUES ('hana','dt:sync:1',$1,1,'bulk_out',$1)`, [iso(t3)]);
      assert.strictEqual(await synced(), iso(t3));
    } finally {
      await q(`DELETE FROM payment_bank_sync`);
      await q(`DELETE FROM payment_bank_rows WHERE tid = 'dt:sync:1'`);
    }
  });

  await section('42) 기록이 깨끗해도 직원 확인 없이는 만들지 않는다 — true 만 · 확인한 직원·시각은 늘 남는다', async () => {
    const text = '같은 상품값이 이 분에게 두 번 나갔고, 처음 이체가 되돌아오지 않았는지 은행 앱에서 확인해 주세요.';
    const x = await pairScene(57000);
    const L = await look(x.s);
    assert.ok(L.suggested && L.transfers.every(t => !t.needsConfirm));
    const pair = { firstKey: L.suggested.firstKey, secondKey: L.suggested.secondKey };
    for (const value of [undefined, false, null, 'true', 1, {}]) {
      const e = await rejects(create(x.s, { ...pair, recipientConfirmed: value }), 'recipient_unconfirmed');
      assert.deepStrictEqual([e.status, e.confirmReason, e.confirmText], [409, 'always', text], String(value));
    }
    const H = await call('POST', R, 'admin', { participantId: x.s.id, ...pair });
    assert.deepStrictEqual([H.status, H.body.code, H.body.confirmReason, H.body.confirmText], [409, 'recipient_unconfirmed', 'always', text]);
    assert.strictEqual((await q(`SELECT COUNT(*)::int AS c FROM payment_refund_requests WHERE participant_id=$1`, [x.s.id]))[0].c, 0);
    const r = (await create(x.s, { ...pair, recipientConfirmed: true })).request;
    assert.deepStrictEqual([r.recipientCheck, r.recipientCheckedBy, !!r.recipientCheckedAt], ['bank', '가짜직원', true]);
  });

  /* ═══ 4차 — 2차 독립 검수 ════════════════════════════════════ */
  // 같은 작업의 다른 줄 — 지급·대기 없이 같은 금액의 실패만 남은 줄
  const failedRow = async (x, seq, opts = {}) => {
    const o = await scene({ sheetId: x.s.sheetId, tab: x.s.tab, seq, price: x.s.price, ...opts });
    await item(o, opts.batchId || await batch(), { status: opts.status || 'failed', acct: opts.acct });
    return o;
  };

  await section('35) sibling_failed — 회차가 달라도 · 추천하지 않고 줄 번호를 적어 직원 확인', async () => {
    const x = await pairScene(50000);
    await failedRow(x, 2, { boardNo: 12, acct: x.s.acct });   // 다른 대량이체
    const L = await look(x.s);
    assert.deepStrictEqual(flags(L.transfers[0]), [true, false, null], '이 줄의 항목으로 정해진 이체는 그대로');
    assert.deepStrictEqual(flags(L.transfers[1]), [true, true, 'sibling_failed']);
    assert.ok(L.transfers[1].confirmText.includes('12번') && L.transfers[1].confirmText.includes('그 줄에 다시 보낸 돈이 아닌지'), L.transfers[1].confirmText);
    assert.strictEqual(L.suggested, null);
    const e = await rejects(create(x.s, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1] }), 'recipient_unconfirmed');
    assert.strictEqual(e.confirmReason, 'sibling_failed');
    assert.ok(e.confirmText.includes('12번'));
    const r = (await create(x.s, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1], recipientConfirmed: true })).request;
    assert.strictEqual(r.recipientCheck, 'staff');
  });

  await section('35-2) sibling_failed — 그 줄의 실패 계좌가 이 이체 계좌와 달라도 · 이름 같은 줄 먼저 3개 + 「외 N줄」', async () => {
    const x = await pairScene(50100);
    await failedRow(x, 2, { boardNo: 21, acct: '98000000000021' });
    await failedRow(x, 3, { boardNo: 22, acct: '98000000000022' });
    await failedRow(x, 4, { boardNo: 23, acct: '98000000000023' });
    await failedRow(x, 5, { boardNo: 24, acct: '98000000000024', name: x.s.name });
    const L = await look(x.s);
    assert.deepStrictEqual(flags(L.transfers[1]), [true, true, 'sibling_failed']);
    assert.ok(L.transfers[1].confirmText.includes('24번, 21번, 22번 외 1줄'), L.transfers[1].confirmText);
  });

  await section('35-3) sibling_failed — 번호를 모르면 줄 수만', async () => {
    const x = await pairScene(50200);
    await failedRow(x, 2); await failedRow(x, 3);
    const t = (await look(x.s)).transfers[1];
    assert.ok(t.confirmText.includes('2줄') && !/\d번/.test(t.confirmText), t.confirmText);
  });

  await section('35-4) sibling_failed 아님(이름이 다른 줄) — 지급·대기가 있는 줄 · 삭제한 줄 · 다른 금액 · 취소뿐인 줄 · 다른 작업', async () => {
    const x = await pairScene(50300);
    const paid = await failedRow(x, 2); await item(paid, await batch(), { at: atKst(20, 9, 0), acct: '98000000000031', amount: 100, price: 100 });
    const pending = await failedRow(x, 3); await item(pending, await batch(), { status: 'pending', acct: '98000000000032', amount: 100, price: 100 });
    const gone = await failedRow(x, 4); await q(`UPDATE campaign_participants SET deleted_at = NOW() WHERE id = $1`, [gone.id]);
    const off = await failedRow(x, 5); await q(`UPDATE campaign_participants SET active = FALSE WHERE id = $1`, [off.id]);
    await failedRow(x, 6, { price: 999 });
    await failedRow(x, 7, { status: 'cancelled' });
    const other = await scene({ price: 50300 }); await item(other, await batch(), { status: 'failed' });
    const L = await look(x.s);
    assert.deepStrictEqual(flags(L.transfers[1]), [true, false, null]);
    assert.ok(L.suggested);
  });

  // 같은 작업·같은 이름의 다른 줄
  const sameName = async (x, seq, opts = {}) => {
    const o = await scene({ sheetId: x.s.sheetId, tab: x.s.tab, seq, price: x.s.price, name: x.s.name, ...opts });
    if (opts.status) await item(o, await batch(), { status: opts.status, acct: `98100000${seq}0${x.s.price}`, amount: opts.amount, price: opts.amount, at: atKst(20, 9, 0) });
    return o;
  };
  const unpaidText = where => `같은 분의 다른 줄(${where})에 입금 기록이 없습니다. 그 줄의 돈이 아닌지 확인해 주세요.`;

  await section('35-5) sibling_unpaid — 같은 이름의 다른 줄에 지급·대기가 없으면(항목 없음·취소뿐·다른 금액 실패) 직원 확인', async () => {
    for (const [price, opts] of [[50400, {}], [50500, { status: 'cancelled' }], [50600, { status: 'failed', amount: 100 }]]) {
      const x = await pairScene(price);
      await sameName(x, 2, { boardNo: 12, ...opts });
      const L = await look(x.s);
      assert.deepStrictEqual(flags(L.transfers[0]), [true, false, null], '이 줄의 항목으로 정해진 이체는 그대로');
      assert.deepStrictEqual(flags(L.transfers[1]), [true, true, 'sibling_unpaid'], String(opts.status));
      assert.strictEqual(L.transfers[1].confirmText, unpaidText('12번'));
      assert.strictEqual(L.suggested, null);
      const e = await rejects(create(x.s, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1] }), 'recipient_unconfirmed');
      assert.deepStrictEqual([e.confirmReason, e.confirmText], ['sibling_unpaid', unpaidText('12번')]);
      assert.strictEqual((await create(x.s, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1], recipientConfirmed: true })).request.recipientCheck, 'staff');
    }
  });

  await section('35-6) sibling_unpaid — 번호는 3개까지 · 모르면 줄 수 · 같은 금액 실패 줄이 있으면 두 안내를 함께', async () => {
    const x = await pairScene(50700);
    for (const [seq, boardNo] of [[2, 21], [3, 22], [4, 23], [5, 24]]) await sameName(x, seq, { boardNo });
    assert.strictEqual((await look(x.s)).transfers[1].confirmText, unpaidText('21번, 22번, 23번 외 1줄'));
    const y = await pairScene(50800);
    await sameName(y, 2); await sameName(y, 3);
    assert.strictEqual((await look(y.s)).transfers[1].confirmText, unpaidText('2줄'));
    const z = await pairScene(50900);
    await failedRow(z, 2, { boardNo: 31 });
    await sameName(z, 3, { boardNo: 32 });
    const t = (await look(z.s)).transfers[1];
    assert.strictEqual(t.confirmReason, 'sibling_failed');
    assert.ok(t.confirmText.includes('31번') && t.confirmText.endsWith(unpaidText('32번')), t.confirmText);
  });

  await section('35-7) sibling_unpaid 아님 — 지급·대기가 있는 줄 · 삭제·비활성 줄 · 다른 작업 · 이름이 빈 줄', async () => {
    const x = await pairScene(51400);
    await sameName(x, 2, { status: 'paid', amount: 100 });
    await sameName(x, 3, { status: 'pending', amount: 100 });
    const gone = await sameName(x, 4); await q(`UPDATE campaign_participants SET deleted_at = NOW() WHERE id = $1`, [gone.id]);
    const off = await sameName(x, 5); await q(`UPDATE campaign_participants SET active = FALSE WHERE id = $1`, [off.id]);
    await scene({ price: 51400, name: x.s.name });   // 다른 작업
    const L = await look(x.s);
    assert.deepStrictEqual(flags(L.transfers[1]), [true, false, null]);
    assert.ok(L.suggested);
    const blank = await pairScene(51500, { name: '   ' });
    await sameName(blank, 2);
    const B = await look(blank.s);
    assert.deepStrictEqual(flags(B.transfers[1]), [true, false, null], '이름이 빈 줄끼리는 비교하지 않는다');
    assert.ok(B.suggested);
  });

  await section('36) maybe_bounced — 두 이체 사이의 같은 금액 입금: 추천하지 않고, 고른 쌍으로 다시 판정', async () => {
    for (const [price, kind] of [[51000, 'other_in'], [51100, 'refund_in']]) {
      const x = await pairScene(price);
      await bankRow(x.a + 3600000, price, kind);
      const L = await look(x.s);
      assert.deepStrictEqual(L.transfers.map(t => t.needsConfirm), [false, false], '쌍의 성질이라 이체 하나씩은 그대로');
      assert.strictEqual(L.suggested, null, kind);
      const e = await rejects(create(x.s, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1] }), 'recipient_unconfirmed');
      assert.strictEqual(e.confirmReason, 'maybe_bounced');
      assert.ok(e.confirmText, kind);
      assert.strictEqual((await create(x.s, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1], recipientConfirmed: true })).request.recipientCheck, 'staff');
    }
  });

  await section('36-2) maybe_bounced — 직접 적기에도 · 거부 응답의 이유는 겹쳐서 모두', async () => {
    const x = await pairScene(51200);
    await bankRow(x.a + 3600000, 51200, 'other_in');
    const f = keysOf(await look(x.s))[0];
    const e = await rejects(create(x.s, { firstKey: f, manual: { at: localInput(atKst(5, 9, 0)), amount: 51200 } }), 'recipient_unconfirmed');
    assert.strictEqual(e.confirmReason, 'maybe_bounced');
    assert.ok(e.confirmText.includes('들어온') && e.confirmText.includes('받는 분이 기록에 없는'), e.confirmText);
  });

  await section('36-3) maybe_bounced 아님 — 이미 다른 요청의 반환으로 쓴 입금 · 두 이체 밖 · 다른 금액', async () => {
    const x = await pairScene(51300);
    const used = await bankRow(x.a + 3600000, 51300, 'other_in');
    await q(`INSERT INTO payment_refund_requests (token, participant_id, sheet_id, tab_name, row_index, first_key, first_paid_at, second_key, second_paid_at, second_amount, amount, status, returned_bank_key)
             VALUES ($1, gen_random_uuid(), 'X','Y',1,'a',NOW(),$2,NOW(),51300,51300,'returned',$3)`, [crypto.randomBytes(24).toString('base64url'), 'used:' + used, used]);
    await bankRow(x.a - 3600000, 51300, 'other_in');
    await bankRow(x.c + 3600000, 51300, 'other_in');
    await bankRow(x.a + 3600000, 51299, 'other_in');
    const L = await look(x.s);
    assert.ok(L.suggested);
    assert.strictEqual((await create(x.s, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1], recipientConfirmed: true })).request.recipientCheck, 'bank');
  });

  await section('37) 직접 적기 — 고른 처음 이체 자신은 「목록에 있음」 비교에서 뺀다 · 다른 이체의 2분 규칙은 그대로', async () => {
    const x = await pairScene(52000);
    const f = keysOf(await look(x.s))[0];
    const m = at => create(x.s, { firstKey: f, manual: { at: localInput(at), amount: 52000 }, recipientConfirmed: true });
    await rejects(m(x.c + 60000), 'manual_in_list');
    const r = (await m(x.a + 60000)).request;
    assert.strictEqual(Date.parse(r.second.at), x.a + 60000);
  });

  await section('38) 승인 기록에 줄 번호가 없으면 잠그지 않고 직원 확인', async () => {
    const x = await pairScene(53000);
    await approve(x.b, x.sha, 2, { sheetId: x.s.sheetId, tab: x.s.tab, seq: null }, 'DUPLICATE_CASE_OPENED');
    const L = await look(x.s);
    assert.deepStrictEqual(flags(L.transfers[1]), [true, true, 'owner_unknown']);
    assert.strictEqual(L.transfers[1].usedBy, null);
    assert.ok(L.transfers[1].confirmText.includes(x.s.label) && L.transfers[1].confirmText.includes('이 줄의 입금이 맞는지'), L.transfers[1].confirmText);
    assert.strictEqual(L.suggested, null);
    await rejects(create(x.s, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1] }), 'recipient_unconfirmed');
    assert.strictEqual((await create(x.s, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1], recipientConfirmed: true })).request.recipientCheck, 'staff');
  });

  /* 저장 직전(지문 잠금을 잡는 순간)에 다른 직원의 기록이 끼어드는 것을 흉내 낸다. */
  const during = async (sha, write, run) => {
    const connect = pool.connect;
    const seen = [];
    pool.connect = async () => {
      const client = await connect();
      let done = false;
      return { release: () => client.release(), query: async (sql, params) => {
        const r = await client.query(sql, params);
        if (/pg_advisory_xact_lock/.test(sql)) {
          seen.push(String(params && params[0]));
          if (!done && params && params[0] === sha) { done = true; await write(); }
        }
        return r;
      } };
    };
    try { return { out: await run(), seen }; } finally { pool.connect = connect; }
  };

  await section('39) 저장 트랜잭션에서 승인·수동 대조·밖 작업을 다시 본다 — 지문 → 참여자 → 계좌·금액 순으로 잠근다', async () => {
    const cases = [
      ['승인', 54000, async (x, other) => approve(x.b, x.sha, 2, other)],
      ['수동 대조', 54100, async (x, other, itemId) => q(
        `INSERT INTO payment_amount_mismatch_reconciliations (batch_id, upload_id, result_seq, batch_item_id, expected_amount, workboard_product_amount, workboard_amount, actual_amount, review_note)
         VALUES ($1,$2,2,$3,1,54100,54100,54100,'시험')`, [x.b, await uploadIdOf(x.sha), itemId])],
      ['밖 작업', 54200, async x => external(x.sha, 2, '가짜 밖 작업', 54200)],
    ];
    for (const [label, price, write] of cases) {
      const x = await pairScene(price);
      const other = await scene({ price });
      const itemId = await item(other, x.b, { at: atKst(2, 9, 0), acct: '91111111111111', amount: 1, price: 1 });
      const L = await look(x.s);
      const run = () => create(x.s, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1], recipientConfirmed: true }).then(() => 'created', e => e.code);
      const { out, seen } = await during(x.sha, () => write(x, other, itemId), run);
      assert.strictEqual(out, 'transfer_in_use', label);
      assert.deepStrictEqual(seen.map(k => k === x.sha ? 'sha' : k.split(':').slice(0, 2).join(':')), ['sha', 'payment_refund:p', 'payment_refund:t'], label);
      assert.strictEqual((await q(`SELECT COUNT(*)::int AS c FROM payment_refund_requests WHERE participant_id=$1`, [x.s.id]))[0].c, 0, label);
    }
  });

  await section('39-2) 다시 봐도 이 줄로 정해진 승인이면 만든다', async () => {
    const x = await pairScene(54300);
    const L = await look(x.s);
    const run = () => create(x.s, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1], recipientConfirmed: true }).then(() => 'created', e => e.code);
    assert.strictEqual((await during(x.sha, () => approve(x.b, x.sha, 2, x.s), run)).out, 'created');
  });

  /* ═══ 회수 요청 중인 이체가 다른 줄의 정상 입금이 될 때 ══════ */
  const applyFile = async (batchId, sha) => {
    const uploadId = (await q(`SELECT id FROM payment_result_uploads WHERE batch_id=$1 AND file_sha256=$2`, [batchId, sha]))[0].id;
    return resultSvc.applyResultFile({ batchId, uploadId, by: '가짜직원', notifyFailed: false });
  };

  await section('40) 결과 파일 반영 — 막지 않고 refundRequestedPaid · 요청은 conflict · 공개 링크는 closed', async () => {
    const x = await pairScene(55000);
    const L = await look(x.s);
    const r = (await create(x.s, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1], recipientConfirmed: true })).request;
    assert.strictEqual(r.conflict, false);
    const token = await tokenOf(r.id);
    assert.strictEqual((await svc.publicView(token)).state, 'open');
    // 다른 줄이 같은 계좌·금액의 대기 항목으로 담긴 대량이체에 그 파일 줄이 반영된다.
    const other = await scene({ acct: x.s.acct, price: 55000 });
    const b2 = await batch();
    await item(other, b2, { status: 'pending' });
    const sha = await upload(b2, [{ at: x.c, acct: x.s.acct, amount: 55000 }], { salt: 'b2' });
    const applied = await applyFile(b2, sha);
    assert.strictEqual(applied.applied, 1, '반영은 막지 않는다');
    assert.deepStrictEqual(applied.refundRequestedPaid, [{ seq: 1, amount: 55000, requestId: r.id }]);
    assert.strictEqual((await svc.getRequest(r.id)).request.conflict, true);
    assert.strictEqual((await svc.list({})).items.find(i => i.id === r.id).conflict, true);
    assert.deepStrictEqual(await svc.publicView(token), { state: 'closed' });
    await svc.markReturned({ id: r.id, by: 'a' });
    assert.strictEqual((await svc.publicView(token)).state, 'returned', '이미 돌려받은 것은 returned 그대로');
  });

  await section('40-2) 이 줄의 항목에 반영되거나 다른 이체가 반영되면 conflict 아님', async () => {
    // 이 줄에 지급 항목이 없어야 이 줄의 대기 항목을 둘 수 있다(한 줄에 살아 있는 항목은 하나).
    const s = await scene({ price: 55100 }); const b = await batch(); const a = atKst(7, 9, 0), c = atKst(6, 9, 0);
    await item(s, b, { status: 'failed' });
    await upload(b, [{ at: a, acct: s.acct, amount: 55100 }, { at: c, acct: s.acct, amount: 55100 }]);
    const x = { s, c };
    const L = await look(x.s);
    const r = (await create(x.s, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1], recipientConfirmed: true })).request;
    const mine = await batch();
    await item(x.s, mine, { status: 'pending' });
    const s1x = await upload(mine, [{ at: x.c, acct: x.s.acct, amount: 55100 }], { salt: 'mine' });
    assert.deepStrictEqual((await applyFile(mine, s1x)).refundRequestedPaid, []);
    const other = await scene({ acct: x.s.acct, price: 55100 });
    const b2 = await batch();
    await item(other, b2, { status: 'pending' });
    const s2x = await upload(b2, [{ at: x.c + 3600000, acct: x.s.acct, amount: 55100 }], { salt: 'later' });
    assert.deepStrictEqual((await applyFile(b2, s2x)).refundRequestedPaid, []);
    assert.strictEqual((await svc.getRequest(r.id)).request.conflict, false);
  });

  await section('40-3) 통장 줄로 만든 요청 — 2분 이내의 파일 반영이 다른 줄로 가면 conflict · 표 없으면 [] ', async () => {
    const s = await scene({ price: 55200 }); const b = await batch(); const a = atKst(7, 9, 0), c = atKst(6, 9, 0);
    await item(s, b, { at: a });
    await upload(b, [{ at: a, acct: s.acct, amount: 55200 }]);
    const bk = await bankRow(c, 55200);
    const f = keysOf(await look(s))[0];
    const r = (await create(s, { firstKey: f, secondKey: bk, recipientConfirmed: true })).request;
    const other = await scene({ acct: s.acct, price: 55200 });
    const b2 = await batch();
    await item(other, b2, { status: 'pending' });
    const sha = await upload(b2, [{ at: c + 30000, acct: s.acct, amount: 55200 }], { salt: 'bk' });
    assert.deepStrictEqual((await applyFile(b2, sha)).refundRequestedPaid, [{ seq: 1, amount: 55200, requestId: r.id }]);
    assert.strictEqual((await svc.getRequest(r.id)).request.conflict, true);
  });

  await section('40-4) 같은 파일의 같은 초 두 줄 — 다른 줄에 반영된 것은 그 줄 번호뿐, 남은 줄의 요청은 conflict 아님', async () => {
    const x = await pairScene(55300);
    const other = await scene({ acct: x.s.acct, price: 55300 });
    const b2 = await batch(); const d = atKst(5, 9, 0);
    await item(other, b2, { status: 'pending' });
    const sha = await upload(b2, [{ at: d, acct: x.s.acct, amount: 55300 }, { at: d, acct: x.s.acct, amount: 55300 }], { salt: 'two' });
    const r = (await create(x.s, { firstKey: keysOf(await look(x.s))[0], secondKey: `file:${sha}:2`, recipientConfirmed: true })).request;
    assert.deepStrictEqual((await applyFile(b2, sha)).refundRequestedPaid, []);
    assert.strictEqual((await svc.getRequest(r.id)).request.conflict, false);
    assert.strictEqual((await svc.publicView(await tokenOf(r.id))).state, 'open');
  });

  /* 통장 확인(하나은행)은 실제 경로를 탄다 — 대기 항목에 통장 출금 줄이 맞춰진 상태를 만들고 confirmBatchFromBank 를 부른다. */
  const bankSvc = require('../src/services/paymentBank.service');
  let hanaN = 0;
  async function bankConfirm(s, at) {
    const [b] = await q(`INSERT INTO payment_batches (bank, created_by, created_at) VALUES ('hana','test',$1) RETURNING id`, [iso(at - 3600000)]);
    const itemId = await item(s, b.id, { status: 'pending' });
    await q(`INSERT INTO payment_bank_rows (bank, tid, traded_at, amount, kind, matched_item_id) VALUES ('hana',$1,$2,$3,'bulk_out',$4)`,
      [`dt:h${++hanaN}`, iso(at), s.price, itemId]);
    const out = await bankSvc.confirmBatchFromBank({ batchId: b.id, by: '가짜직원', notifyFailed: false });
    assert.strictEqual(out.applied, 1, JSON.stringify(out));
    return b.id;
  }
  const otherRow = x => scene({ acct: x.s.acct, price: x.s.price });
  const requestOf = async (x, b) => (await create(x.s, { recipientConfirmed: true, ...b })).request;
  const fileRequest = async x => { const k = keysOf(await look(x.s)); return requestOf(x, { firstKey: k[0], secondKey: k[1] }); };
  const stateOf = async id => [(await svc.getRequest(id)).request.conflict, (await svc.publicView(await tokenOf(id))).state];

  await section('40-5) 파일 키 요청 뒤에 그 이체가 통장 확인으로 다른 줄의 지급이 되면 conflict · 공개 링크 closed', async () => {
    const x = await pairScene(55400);
    const r = await fileRequest(x);
    await svc.markSent({ id: r.id, by: '가짜직원' });
    assert.deepStrictEqual(await stateOf(r.id), [false, 'open']);
    const b = await bankConfirm(await otherRow(x), x.c + 30000);
    assert.deepStrictEqual(await stateOf(r.id), [true, 'closed']);
    assert.deepStrictEqual(await svc.publicView(await tokenOf(r.id)), { state: 'closed' }, '회사 계좌 없음');
    assert.strictEqual((await svc.list({})).items.find(i => i.id === r.id).conflict, true);
    // 요청을 만드는 동안 끼어든 확정(1분 안쪽)도 잡는다.
    await q(`UPDATE payment_result_uploads SET applied_at = (SELECT created_at FROM payment_refund_requests WHERE id=$2) - INTERVAL '30 seconds' WHERE batch_id=$1`, [b, r.id]);
    assert.deepStrictEqual(await stateOf(r.id), [true, 'closed']);
  });

  await section('40-6) 요청을 만들기 전에 이미 통장 확인된 다른 줄(자기 이체 따로)은 conflict 아님', async () => {
    const x = await pairScene(55500);
    const other = await otherRow(x);
    await upload(await batch(), [{ at: x.c + 7000, acct: x.s.acct, amount: 55500 }], { salt: 'own' });
    const b = await bankConfirm(other, x.c + 7000);
    // 확정은 요청보다 한참 전에 적힌 것으로 둔다.
    await q(`UPDATE payment_result_uploads SET applied_at = NOW() - INTERVAL '10 minutes' WHERE batch_id=$1`, [b]);
    const L = await look(x.s);
    const r = await requestOf(x, { firstKey: keysOf(L)[0], secondKey: `file:${x.sha}:2` });
    assert.deepStrictEqual(await stateOf(r.id), [false, 'open']);
  });

  await section('40-7) 다른 한국 날짜의 통장 확인은 conflict 아님 — 자정 경계(UTC 로는 같은 날) 포함', async () => {
    const x = await pairScene(55600);
    const r = await fileRequest(x);
    await bankConfirm(await otherRow(x), x.c + DAY);
    assert.deepStrictEqual(await stateOf(r.id), [false, 'open']);
    const s = await scene({ price: 55700 }); const b = await batch(); const a = atKst(7, 9, 0), c = atKst(6, 23, 59, 50);
    await item(s, b, { at: a });
    await upload(b, [{ at: a, acct: s.acct, amount: 55700 }, { at: c, acct: s.acct, amount: 55700 }]);
    const y = { s, c };
    const mid = await fileRequest(y);
    assert.strictEqual(iso(c).slice(0, 10), iso(c + 30000).slice(0, 10), '시험 전제: UTC 날짜는 같다');
    await bankConfirm(await otherRow(y), c + 30000);
    assert.deepStrictEqual(await stateOf(mid.id), [false, 'open']);
  });

  await section('40-8) 이 줄 자신이 통장 확인으로 지급되면 conflict 아님', async () => {
    const s = await scene({ price: 55800 }); const b = await batch(); const a = atKst(7, 9, 0), c = atKst(6, 9, 0);
    await item(s, b, { status: 'failed' });
    await upload(b, [{ at: a, acct: s.acct, amount: 55800 }, { at: c, acct: s.acct, amount: 55800 }]);
    const r = await fileRequest({ s });
    await bankConfirm(s, c + 30000);
    assert.deepStrictEqual(await stateOf(r.id), [false, 'open']);
  });

  await section('40-9) 통장 줄 키·직접 적기 요청도 같은 날 통장 확인(2분 밖)이면 conflict', async () => {
    for (const [price, second] of [[55900, async c => ({ secondKey: await bankRow(c, 55900) })], [56100, async c => ({ manual: { at: localInput(c), amount: 56100 } })]]) {
      const s = await scene({ price }); const b = await batch(); const a = atKst(7, 9, 0), c = atKst(6, 9, 0);
      await item(s, b, { at: a });
      await upload(b, [{ at: a, acct: s.acct, amount: price }]);
      const r = await requestOf({ s }, { firstKey: keysOf(await look(s))[0], ...(await second(c)) });
      await bankConfirm(await otherRow({ s }), c + 3600000);
      assert.deepStrictEqual(await stateOf(r.id), [true, 'closed'], String(price));
    }
  });

  await section('41) 미확인 목록에서 빼는 조회가 실패하면 「빼지 않음」(경고만) — 트랜잭션 안의 검사는 실패를 낸다', async () => {
    const s = await scene({ price: 56000 }); const b = await batch(); const a = atKst(7, 9, 0), c = atKst(6, 9, 0);
    await item(s, b, { at: a });
    const lines = [{ at: c, acct: s.acct, amount: 56000 }, { at: c + 5000, acct: s.acct, amount: 56000 }];
    const sha = await upload(b, lines);
    await previewOf(sha, lines.map((l, i) => ({ ...l, seq: i + 1 })));
    const hidden = require('../src/utils/paymentRefundHidden');
    const { logger } = require('../src/utils/logger');
    const real = hidden.hiddenResultSeqs, warn = logger.warn;
    const warned = [];
    hidden.hiddenResultSeqs = async () => { throw new Error('시험 실패'); };
    logger.warn = (...x) => { warned.push(x.join(' ')); return logger; };
    try {
      assert.deepStrictEqual(await seqsIn(b), [1, 2]);
      assert.strictEqual(await countIn(b), 2);
      await assert.rejects(resultSvc.inspectUnconfirmedWorkMatch({ batchId: b, uploadId: await uploadIdOf(sha), memo: '가짜통장표시', sheetId: s.sheetId, tabName: s.tab }), /시험 실패/);
    } finally { hidden.hiddenResultSeqs = real; logger.warn = warn; }
    assert.ok(warned.length >= 2, warned.join('\n'));
  });

  await section('28) already_requested 의 requestId 는 같은 참여자 것일 때만', async () => {
    const x = await scene({ price: 39100, name: '가짜같은', acct: '96000000005555' });
    const y = await scene({ price: 39100, name: '가짜같은', acct: '97000000005555' });
    const b = await batch(); const a = atKst(7, 9, 0), c = atKst(6, 9, 0);
    await item(x, b, { at: a }); await item(y, b, { at: a });
    await upload(b, [{ at: a, acct: x.acct, amount: 39100 }, { at: a, acct: y.acct, amount: 39100 }]);
    const bk = await bankRow(c, 39100);
    const lx = await look(x);
    const r = (await create(x, { firstKey: keysOf(lx)[0], secondKey: bk, recipientConfirmed: true })).request;
    const mine = await rejects(create(x, { firstKey: keysOf(lx)[0], secondKey: bk, recipientConfirmed: true }), 'already_requested');
    assert.strictEqual(mine.requestId, r.id);
    const ly = await look(y);
    const theirs = await rejects(create(y, { firstKey: keysOf(ly)[0], manual: { at: localInput(c), amount: 39100 }, recipientConfirmed: true }), 'already_requested');
    assert.strictEqual(theirs.requestId, undefined);
  });

  await section('29) reopen 은 누가·언제를 남긴다', async () => {
    const x = await pairScene(39200);
    const L = await look(x.s);
    const r = (await create(x.s, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1], recipientConfirmed: true })).request;
    await svc.markReturned({ id: r.id, by: '가짜직원' });
    const re = (await ro(() => svc.reopen({ id: r.id, by: '되돌린직원' }))).request;
    assert.deepStrictEqual([re.reopenedBy, !!re.reopenedAt, re.status], ['되돌린직원', true, 'sent']);
  });

  await section('30) 목록 — 미회수를 모두 먼저(limit 무관), 끝난 것은 최신순으로 limit 만큼', async () => {
    const all = await svc.list({});
    const waiting = all.items.filter(i => i.status === 'ready' || i.status === 'sent');
    assert.strictEqual(waiting.length, all.summary.waitingCount);
    assert.deepStrictEqual(all.items.slice(0, waiting.length), waiting, '미회수가 먼저');
    const one = await svc.list({ limit: 1 });
    assert.strictEqual(one.items.length, waiting.length + 1);
    const finished = all.items.slice(waiting.length).map(i => Date.parse(i.createdAt));
    assert.ok(finished.length >= 2);
    assert.deepStrictEqual(finished, [...finished].sort((a, b) => b - a));
    assert.strictEqual(one.items[waiting.length].id, all.items[waiting.length].id);
    assert.strictEqual((await svc.list({ status: 'cancelled', limit: 1 })).items.length, 1);
  });

  await section('31) 회사 계좌 — 보낸 건수 · 마지막 변경(누가·언제·끝자리)', async () => {
    const [sent] = await q(`SELECT COUNT(*)::int AS c FROM payment_refund_requests WHERE status='sent'`);
    const before = await call('GET', R + '-account', 'admin');
    assert.strictEqual(before.body.sentCount, sent.c);
    assert.ok(sent.c >= 1);
    const saved = await call('POST', R + '-account', 'admin', { bank: '가짜은행', account: '90000000000042', holder: '가짜예금주', confirm: true });
    assert.strictEqual(saved.status, 200);
    const after = await call('GET', R + '-account', 'admin');
    const c = after.body.lastChange;
    assert.deepStrictEqual([c.by, c.fromTail, c.toTail, Number.isFinite(Date.parse(c.at))], ['admin-user', '0001', '0042', true]);
    await svc.saveCompanyAccount({ bank: '가짜은행', account: '90000000000001', holder: '가짜예금주', confirm: true, by: '가짜직원' });
  });

  await section('32) 같은 이체로 12번 동시에 눌러도 요청은 하나', async () => {
    const x = await pairScene(39300);
    const L = await look(x.s);
    const out = await ro(() => Promise.allSettled(Array.from({ length: 12 }, () =>
      svc.createRequest({ participantId: x.s.id, firstKey: keysOf(L)[0], secondKey: keysOf(L)[1], recipientConfirmed: true, by: '가짜직원' }))));
    assert.strictEqual(out.filter(o => o.status === 'fulfilled').length, 1);
    assert.ok(out.filter(o => o.status === 'rejected').every(o => o.reason.code === 'already_requested'));
    assert.strictEqual((await q(`SELECT COUNT(*)::int AS c FROM payment_refund_requests WHERE participant_id=$1`, [x.s.id]))[0].c, 1);
  });

  await section('33) 오류 수집에 공개 링크 토큰 헤더를 싣지 않는다', async () => {
    const src = fs.readFileSync(path.join(SERVER, 'src', 'utils', 'sentry.js'), 'utf8');
    const fn = new Function(`${src.slice(src.indexOf('const SECRET_HEADERS'), src.indexOf('\n}', src.indexOf('function scrubSecretHeaders')) + 2)}; return scrubSecretHeaders;`)();
    const ev = fn({ request: { headers: { 'x-refund-token': 'A'.repeat(32), 'X-Refund-Token': 'B', host: 'h' } } });
    assert.deepStrictEqual(Object.keys(ev.request.headers).filter(k => /refund/i.test(k) && ev.request.headers[k] && !/filtered|redacted|\*/i.test(ev.request.headers[k])), []);
  });

  /* ── 12) 읽기 전용 · 표 없음 ─────────────────────────────── */
  await section('12) 서비스가 읽기 전용 표에 쓰지 않는다 · 저장은 잠금 셋을 잡은 뒤에 중복을 보고 넣는다', async () => {
    const x = await pairScene(39400);
    const L = await look(x.s);
    const from = sqlLog.length;
    await ro(() => create(x.s, { firstKey: keysOf(L)[0], secondKey: keysOf(L)[1], recipientConfirmed: true }));
    const run = sqlLog.slice(from);
    const writes = run.filter(s => /\b(insert\s+into|update|delete\s+from)\s+(payment_batch_items|payment_batches|payment_records|campaign_participants|participant_edits|payment_bank_rows|payment_result_uploads)\b/i.test(s));
    assert.deepStrictEqual(writes, []);
    const at = re => run.findIndex(s => re.test(s));
    const locks = run.map((s, i) => (/pg_advisory_xact_lock/.test(s) ? i : -1)).filter(i => i >= 0);
    const insert = at(/INSERT INTO payment_refund_requests/), dup = at(/second_key = ANY\(\$1::text\[\]\)\s+OR \(NOT/);
    assert.strictEqual(locks.length, 3, '지문 · 참여자 · 계좌·금액');
    assert.ok(dup > locks[2] && insert > dup, `잠금 ${locks} → 중복 확인 ${dup} → 넣기 ${insert}`);
    assert.ok(run.slice(locks[2] + 1, insert).some(s => /unconfirmed_transfer_reviews/.test(s)), '잠근 뒤에 승인 기록을 다시 읽는다');
  });

  await section('표가 없으면 503 not_ready (직원·공개)', async () => {
    await q(`ALTER TABLE payment_refund_requests RENAME TO payment_refund_requests_off`);
    try {
      const a = await call('GET', R, 'admin');
      assert.deepStrictEqual([a.status, a.body.code, typeof a.body.error], [503, 'not_ready', 'string']);
      const p = await pub('A'.repeat(32), { 'x-real-ip': '203.0.113.11' });
      assert.deepStrictEqual([p.status, p.body.code], [503, 'not_ready']);
    } finally { await q(`ALTER TABLE payment_refund_requests_off RENAME TO payment_refund_requests`); }
  });

  await section('migration 263 — 두 번 돌려도 안전(멱등) · 번호 하나', async () => {
    const files = fs.readdirSync(path.join(SERVER, 'migrations')).filter(f => /^263_/.test(f));
    assert.deepStrictEqual(files, ['263_payment_refund_requests.sql']);
    await db.exec(fs.readFileSync(path.join(SERVER, 'migrations', files[0]), 'utf8'));
  });

  srv.close();
  console.log(`\n${failures.length ? '❌' : '✅'} paymentRefund: ${pass}개 통과 · ${failures.length}개 실패\n`);
  process.exit(failures.length ? 1 : 0);
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });
