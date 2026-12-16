/**
 * 다른 공고 참여자 불러오기 — 실 PG (결정 498)
 *
 * 새 동시진행 공고에서 「어제 네이버 공고 참여자」를 참여 불가로 일괄 표시하기 위한 읽기 전용 조회.
 * ① 참여자 = 만료 전 홀드·제출완료·레거시 확정 ∪ 연결 작업표의 취소 안 된 주문. 만료·취소·삭제 주문은 뺀다
 * ② 같은 사람이 두 길로 들어와도 한 명 · 번호는 가려서 돌려준다(뒤 4자리)
 * ③ 이 공고에서 이미 차단·허용 예외인 사람은 상태(gateMode)를 달고 나온다 · 상태 없는 사람이 앞에 온다
 * ④ 읽기 전용 — 호출 전후 campaign_reviewer_gates 행 수 불변
 * ⑤ 자기 자신·없는 공고는 거절 · 목록에는 자기 자신이 없다
 * PGTEST_URL 이 없으면 건너뛴다(템플릿 복사 DB에서 돌린다).
 */
'use strict';
const assert = require('assert');

if (!process.env.PGTEST_URL) { console.log('reviewerGateImportPg: PGTEST_URL 없음 — 건너뜀'); process.exit(0); }
process.env.DATABASE_URL = process.env.PGTEST_URL;
const pool = require('../src/db/pool');
const svc = require('../src/services/reviewerGate.service');

const stamp = Date.now();
const SRC = `camp_imp_src_${stamp}`, NEW = `camp_imp_new_${stamp}`, EMPTY = `camp_imp_empty_${stamp}`;
const SHEET = `sheet_imp_${stamp}`, TAB = '9/15김치';
const ph = (n) => '010' + String(stamp + n).slice(-8);
const P = { sub: ph(1), applied: ph(2), expiredHold: ph(3), cancelled: ph(4), legacy: ph(5), manual: ph(6), both: ph(7), delOrder: ph(8), gated: ph(9), allowed: ph(10) };
const p8 = (k) => P[k].slice(-8);
let pass = 0;
async function t(name, fn) { await fn(); pass++; console.log('  ✓ ' + name); }
const gateCount = async () => (await pool.query('SELECT COUNT(*)::int n FROM campaign_reviewer_gates WHERE campaign_id = ANY($1)', [[SRC, NEW, EMPTY]])).rows[0].n;

(async () => {
  try {
    await pool.query(`INSERT INTO recruit_campaigns (id, title, status, linked_sheet_id, linked_tab_name) VALUES ($1,'가짜 네이버 김치','closed',$2,$3)`, [SRC, SHEET, TAB]);
    await pool.query(`INSERT INTO recruit_campaigns (id, title, status) VALUES ($1,'가짜 동시진행 김치','draft'), ($2,'가짜 빈 공고','draft')`, [NEW, EMPTY]);
    const app = (status, key, nameTxt, exp) => pool.query(
      `INSERT INTO campaign_applications (campaign_id, applicant_name, applicant_phone, phone8, status, expires_at, submitted_at)
       VALUES ($1,$2,$3,$4,$5, ${exp}, ${status === 'submitted' ? 'NOW()' : 'NULL'})`, [SRC, nameTxt, P[key], p8(key), status]);
    await app('submitted', 'sub', '제출자', 'NULL');
    await app('applied', 'applied', '홀드중', `NOW() + INTERVAL '10 minutes'`);
    await app('applied', 'expiredHold', '홀드만료', `NOW() - INTERVAL '10 minutes'`);
    await app('cancelled', 'cancelled', '취소자', 'NULL');
    await app('confirmed', 'legacy', '레거시', 'NULL');
    await app('submitted', 'both', '둘다', 'NULL');
    await app('submitted', 'gated', '이미차단', 'NULL');
    await app('submitted', 'allowed', '허용예외', 'NULL');
    const ord = (key, nameTxt, deleted) => pool.query(
      `INSERT INTO order_submissions (sheet_id, tab_name, orderer, phone, deleted_at) VALUES ($1,$2,$3,$4, ${deleted ? 'NOW()' : 'NULL'})`, [SHEET, TAB, nameTxt, P[key]]);
    await ord('manual', '수동제출', false);
    await ord('both', '둘다', false);
    await ord('delOrder', '삭제주문', true);
    await ord('sub', '제출자', false);
    await pool.query(`INSERT INTO order_submissions (sheet_id, tab_name, orderer, phone) VALUES ($1,'다른탭','남의작업',$2)`, [SHEET, ph(99)]);
    await pool.query(`INSERT INTO campaign_reviewer_gates (campaign_id, phone8, reviewer_name, mode, message_type, created_by) VALUES ($1,$2,'이미차단','block','closed','직원'), ($1,$3,'허용예외','allow',NULL,'직원')`, [NEW, p8('gated'), p8('allowed')]);

    console.log('\n[다른 공고 참여자 불러오기 · 실 PG]');
    const before = await gateCount();

    await t('① 참여자 = 제출·만료 전 홀드·레거시 ∪ 수동제출 · 만료 홀드·취소·삭제 주문·다른 탭은 뺀다', async () => {
      const r = await svc.listImportParticipants(NEW, SRC);
      assert.strictEqual(r.ok, true);
      const got = r.items.map(i => i.phone8).sort();
      const want = ['sub', 'applied', 'legacy', 'manual', 'both', 'gated', 'allowed'].map(p8).sort();
      assert.deepStrictEqual(got, want);
      assert.strictEqual(r.total, 7);
    });

    await t('② 두 길로 들어온 사람은 한 명 · 번호는 뒤 4자리만', async () => {
      const r = await svc.listImportParticipants(NEW, SRC);
      assert.strictEqual(r.items.filter(i => i.phone8 === p8('both')).length, 1);
      const it = r.items.find(i => i.phone8 === p8('sub'));
      assert.strictEqual(it.phoneMasked, '***-' + p8('sub').slice(-4));
      assert.ok(!JSON.stringify(r).includes(P.sub), '전체 번호가 응답에 없다');
      assert.strictEqual(it.name, '제출자');
    });

    await t('③ 이미 차단·허용 예외인 사람은 gateMode 를 달고 뒤로 간다 · counts', async () => {
      const r = await svc.listImportParticipants(NEW, SRC);
      const mode = (k) => r.items.find(i => i.phone8 === p8(k)).gateMode;
      assert.strictEqual(mode('gated'), 'block');
      assert.strictEqual(mode('allowed'), 'allow');
      assert.strictEqual(mode('sub'), '');
      assert.deepStrictEqual(r.items.slice(-2).map(i => i.gateMode).sort(), ['allow', 'block']);
      assert.deepStrictEqual(r.counts, { todo: 5, block: 1, allow: 1 });
      assert.strictEqual(r.capped, false);
    });

    await t('④ 읽기 전용 — 차단 표 행 수 불변', async () => {
      assert.strictEqual(await gateCount(), before);
    });

    await t('⑤ 자기 자신·없는 공고는 거절 · 참여자 없는 공고는 빈 목록', async () => {
      assert.strictEqual((await svc.listImportParticipants(NEW, NEW)).ok, false);
      assert.strictEqual((await svc.listImportParticipants(NEW, 'camp_없는공고')).ok, false);
      const e = await svc.listImportParticipants(NEW, EMPTY);
      assert.deepStrictEqual([e.ok, e.total, e.items.length], [true, 0, 0]);
    });

    await t('⑥ 공고 목록 — 자기 자신이 없고 참여 인원이 맞는다(만료·취소 제외)', async () => {
      const list = await svc.listImportSources(NEW);
      assert.ok(!list.some(c => c.id === NEW));
      const s = list.find(c => c.id === SRC);
      assert.ok(s, '원본 공고가 목록에 있다');
      assert.strictEqual(s.title, '가짜 네이버 김치');
      assert.strictEqual(s.joined, 7, '불러오기와 같은 7명(수동제출 포함) — 목록 숫자와 실제 불러오는 인원이 어긋나지 않는다');
      assert.strictEqual(s.joined, (await svc.listImportParticipants(NEW, SRC)).total);
    });

    await t('⑦ 한도 초과 — 상태 없는 사람이 먼저 · 적용해 상태가 생기면 다음 번에 나머지가 나온다', async () => {
      const BIG = `camp_imp_big_${stamp}`;
      await pool.query(`INSERT INTO recruit_campaigns (id, title, status) VALUES ($1,'가짜 대형','closed')`, [BIG]);
      await pool.query(
        `INSERT INTO campaign_applications (campaign_id, applicant_name, applicant_phone, phone8, status, submitted_at)
         SELECT $1, 'n'||g, '', LPAD((50000000+g)::text, 8, '0'), 'submitted', NOW() FROM generate_series(1, 230) g`, [BIG]);
      const r1 = await svc.listImportParticipants(NEW, BIG);
      assert.deepStrictEqual([r1.total, r1.items.length, r1.capped], [230, 200, true]);
      await svc.applyGateChanges(NEW, r1.items.map(i => ({ phone8: i.phone8, name: i.name, mode: 'block', messageType: 'closed' })), '테스트');
      const r2 = await svc.listImportParticipants(NEW, BIG);
      assert.deepStrictEqual([r2.counts.todo, r2.capped], [30, false]);
      assert.strictEqual(r2.items.slice(0, 30).every(i => i.gateMode === ''), true, '남은 30명이 앞에 온다');
      await pool.query('DELETE FROM campaign_reviewer_gates WHERE campaign_id=$1', [NEW]);
      await pool.query('DELETE FROM recruit_campaigns WHERE id=$1', [BIG]);
    });

    console.log(`\nreviewerGateImportPg: ${pass}/7 통과`);
  } finally {
    await pool.query('DELETE FROM campaign_reviewer_gates WHERE campaign_id = ANY($1)', [[SRC, NEW, EMPTY]]).catch(() => {});
    await pool.query('DELETE FROM order_submissions WHERE sheet_id = $1', [SHEET]).catch(() => {});
    await pool.query('DELETE FROM campaign_applications WHERE campaign_id = ANY($1)', [[SRC, NEW, EMPTY]]).catch(() => {});
    await pool.query('DELETE FROM recruit_campaigns WHERE id = ANY($1)', [[SRC, NEW, EMPTY]]).catch(() => {});
    await pool.end().catch(() => {});
  }
})().catch((e) => { console.error(e); process.exit(1); });
