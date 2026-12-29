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
    try { await db.exec(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { /* PGlite 에 없는 확장을 쓰는 몇 파일 */ }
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
    const [p] = await q(`INSERT INTO campaign_participants (sheet_id, tab_name, seq, reviewer_name, phone8) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [sheetId, tab, seq, name, `0000${pad(n)}${pad(seq)}`]);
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
       VALUES ($1,$2,$3,$4,$5,'가짜은행',$6,$7,$8,'가짜통장표시',$9,$10,$11) RETURNING id`,
      [batchId, s.sheetId, s.tab, s.seq, s.name, o.acct || s.acct, o.price || s.price, o.amount || s.price, status,
        status === 'paid' ? iso(o.at) : null, o.resultStatus || null]);
    return r.id;
  }
  async function upload(batchId, lines, o = {}) {
    const XLSX = require('@e965/xlsx');
    const aoa = [['처리결과', '이체일시', '입금계좌', '이체금액', '예금주', '통장 표시'],
      ...lines.map(l => [l.status || '이체완료', bankStamp(l.at), `가짜은행 ${l.acct}`, String(l.amount), '가짜예금주', '가짜표시'])];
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
    try { await svc.saveCompanyAccount({ bank: '가짜은행', account: '9000-0000-0000-01', holder: '가짜예금주', confirm: true, by: '가짜직원' }); }
    finally { console.log = orig; }
    assert.deepStrictEqual(await svc.getCompanyAccount(), { bank: '가짜은행', account: '90000000000001', holder: '가짜예금주' });
    const text = logs.join('\n');
    assert.ok(/0001/.test(text), '끝 4자리 기록');
    assert.ok(!text.includes('90000000000001') && !text.includes('가짜직원') && !text.includes('가짜예금주'), '로그에 전체 계좌·이름 금지: ' + text);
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
    assert.deepStrictEqual(L.person, { participantId: s1.id, name: s1.name, workLabel: s1.label, rowNo: 1, bankName: '가짜은행', accountTail: s1.acct.slice(-4), transferMemo: '가짜통장표시' });
    assert.strictEqual(L.unreadableFiles, 0);
    const byRow = await ro(() => svc.lookupTransfers({ sheetId: s1.sheetId, tabName: s1.tab, rowIndex: '1' }));
    assert.strictEqual(byRow.person.participantId, s1.id, '작업표 좌표로도 찾는다');
    r1 = (await create(s1, { firstKey: L.suggested.firstKey, secondKey: L.suggested.secondKey })).request;
    assert.strictEqual(r1.status, 'ready');
    assert.strictEqual(r1.recipientCheck, 'bank');
    assert.strictEqual(r1.recipientCheckedBy, null);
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
    assert.deepStrictEqual(L.suggested, { firstKey: L.transfers[0].key, secondKey: bk });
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
    const r2 = (await create(s1, { firstKey: f, secondKey: g })).request;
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
    await rejects(m(localInput(a + 60000)), 'manual_in_list');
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
    assert.deepStrictEqual(L.suggested, { firstKey: first, secondKey: second });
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
      return { r: (await create(s, { firstKey: f.key, secondKey: g.key })).request, c };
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

  await section('7-2) 목록 — 최신순 · 합계는 limit 과 무관 · status 검사', async () => {
    const all = await ro(() => svc.list({}));
    const [sum] = await q(`SELECT COUNT(*)::int AS c, COALESCE(SUM(amount),0)::int AS a FROM payment_refund_requests WHERE status IN ('ready','sent')`);
    assert.deepStrictEqual(all.summary, { waitingCount: sum.c, waitingAmount: sum.a });
    assert.ok(sum.c >= 2);
    const one = await svc.list({ limit: 1 });
    assert.strictEqual(one.items.length, 1);
    assert.deepStrictEqual(one.summary, all.summary);
    const times = all.items.map(i => Date.parse(i.createdAt));
    assert.deepStrictEqual(times, [...times].sort((a, b) => b - a));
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
    assert.deepStrictEqual(Object.keys(L.body).sort(), ['bankSyncedAt', 'existing', 'hiddenCount', 'ok', 'person', 'suggested', 'transfers', 'unreadableFiles']);
    assert.deepStrictEqual(Object.keys(L.body.transfers[0]).sort(), ['account', 'amount', 'at', 'key', 'reason', 'selectable', 'source', 'usedBy']);
    const one = await call('GET', R + '/' + r1.id, 'admin');
    assert.strictEqual(one.status, 200);
    assert.deepStrictEqual(Object.keys(one.body.request).sort(), ['accountTail', 'amount', 'bankName', 'cancelReason', 'cancelledAt', 'cancelledBy', 'createdAt', 'createdBy', 'first', 'id', 'link', 'message', 'name', 'recipientCheck', 'recipientCheckedAt', 'recipientCheckedBy', 'returnedAt', 'returnedBy', 'rowNo', 'second', 'sentAt', 'sentBy', 'status', 'transferMemo', 'workLabel']);
    const bad = await call('GET', R + '/not-a-uuid', 'admin');
    assert.deepStrictEqual([bad.status, bad.body.ok, bad.body.code, typeof bad.body.error], [404, false, 'not_found', 'string']);
    const sent = await call('POST', `${R}/${r1.id}/sent`, 'admin', {});
    assert.deepStrictEqual([sent.status, sent.body.ok, sent.body.request.status, sent.body.request.sentBy], [200, true, 'sent', 'admin-user']);
    const again = await call('POST', `${R}/${r1.id}/sent`, 'admin', {});
    assert.deepStrictEqual([again.status, again.body.code], [409, 'state_changed']);
    const dup = await call('POST', R, 'admin', { participantId: s1.id, firstKey: L.body.transfers[0].key, secondKey: L.body.transfers[1].key });
    assert.deepStrictEqual([dup.status, dup.body.code], [409, 'already_requested']);
    const acc = await call('GET', R + '-account', 'admin');
    assert.deepStrictEqual(acc.body, { ok: true, account: { bank: '가짜은행', account: '90000000000001', holder: '가짜예금주' } });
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
    assert.deepStrictEqual(Object.keys(open.body.first).sort(), ['amount', 'at']);
    assert.deepStrictEqual(Object.keys(open.body.second).sort(), ['amount', 'at']);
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

  /* ── 12) 읽기 전용 · 표 없음 ─────────────────────────────── */
  await section('12) 서비스가 읽기 전용 표에 쓰는 질의를 한 번도 내지 않았다 · 잠금 사용', async () => {
    const writes = sqlLog.filter(s => /\b(insert\s+into|update|delete\s+from)\s+(payment_batch_items|payment_batches|payment_records|campaign_participants|participant_edits|payment_bank_rows|payment_result_uploads)\b/i.test(s));
    assert.deepStrictEqual(writes, []);
    assert.ok(sqlLog.some(s => /pg_advisory_xact_lock/.test(s)));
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
