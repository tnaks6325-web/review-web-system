'use strict';
// 결정 470 — 「옛 방식 공고 신청 창」(로그인 없이 이름·번호만으로 자리를 잡는 길)을 걷었다.
//   ① 서버: POST /api/campaign/:id/apply — 옛 방식(participation_mode 가 참(true)이 아님 = false·null) 공고는
//      **쓰기 전에** 410 {ok:false, code:'legacy_apply_removed'} 로 거절한다(자리·자동마감·시트 행 0).
//   ② 참여형 공고는 같은 입구로 종전 그대로 `_applyParticipation`(홀드 경로)에 들어간다.
//   ③ 화면: 공유 목록(recruit.html)·홈(index.html)에 로그인 없는 신청 창·인라인 신청칸·그 요청이 없다.
// 실행: node --require ./scripts/test-bootstrap.js tests/legacyApplyRemoved.test.js
// 구성: 실제 campaign 라우터를 실제 http 로 띄우고 DB 만 가짜(읽기만 대답 · 쓰기는 기록). git 기록에 기대지 않는다.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');

process.env.JWT_SECRET = 'legacy-apply-removed-test-secret';
delete process.env.REVIEWER_STATUS_BLOCK_MODE;

const express = require('express');
const pool = require('../src/db/pool');

const ROOT = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let passed = 0;
const failed = [];
const t = async (name, fn) => {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) {
    if (!process.env.LA_KEEP_GOING) throw e;
    failed.push(name); console.log('  ✗ ' + name + ' — ' + String(e.message).split('\n')[0].slice(0, 130));
  }
};

// ── 가짜 DB: 읽기(SELECT)만 대답하고, 쓰기·연결(connect)은 전부 기록한다 ─────────────────
const MSG = '이 공고는 더 이상 이 방식으로 신청받지 않아요. 담당자에게 문의해 주세요.';
let camps = {};
let writes = [];
let connects = 0;
const isWrite = (s) => /^\s*(INSERT|UPDATE|DELETE|CREATE|ALTER|BEGIN|COMMIT|ROLLBACK)\b/i.test(s) || /\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i.test(s);
pool.query = async (sql, params = []) => {
  const s = String(sql);
  if (/FROM recruit_campaigns WHERE id = \$1/i.test(s) && /^\s*SELECT \*/i.test(s)) return { rows: camps[params[0]] ? [camps[params[0]]] : [] };
  if (isWrite(s)) { writes.push(s.replace(/\s+/g, ' ').slice(0, 100)); return { rows: [{ current_slots: 1, max_slots: 1 }] }; }
  return { rows: [] };   // 정지 조회 등 그 밖의 읽기 = 빈 결과(정지 아님 · fail-open)
};
// 참여형 경로는 _applyParticipation 이 pool.connect 로 연결을 쥐고 시작한다 — 닿았다는 표시만 남기고 거기서 멈춘다.
pool.connect = async () => {
  connects++;
  return { query: async () => { throw new Error('PART_REACHED'); }, release() {} };
};

const baseCamp = (o = {}) => ({
  id: 'camp-x', title: '공고', status: 'active', participation_mode: false, max_slots: 3, current_slots: 0,
  archived_at: null, linked_sheet_id: 'sheet-1', linked_tab_name: '탭1', ...o,
});

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));
app.use('/api/campaign', require('../src/routes/campaign.routes'));
app.use((err, req, res, next) => res.status(500).json({ ok: false, error: 'HANDLER_ERROR ' + (err && err.message) }));
let server, base, ipSeq = 10;
function post(url, body) {
  return new Promise((resolve, reject) => {
    const r = http.request(base + url, { method: 'POST', headers: { 'X-Real-IP': '41.0.0.' + (++ipSeq % 250), 'Content-Type': 'application/json' } }, (res) => {
      let d = ''; res.on('data', (c) => d += c);
      res.on('end', () => { let j = null; try { j = JSON.parse(d); } catch (_) {} resolve({ status: res.statusCode, j, raw: d }); });
    });
    r.on('error', reject); r.write(JSON.stringify(body)); r.end();
  });
}
const reset = (c) => { camps = c; writes = []; connects = 0; };

(async () => {
  server = app.listen(0); await new Promise((r) => server.once('listening', r));
  base = 'http://127.0.0.1:' + server.address().port;

  console.log('\n[A] 서버 — 옛 방식 공고 신청은 쓰기 전에 410');
  for (const [label, mode] of [['participation_mode=false', false], ['participation_mode=null(옛 방식 취급)', null]]) {
    await t(`A1 ${label}: 410 + 쓰기 0 + 연결 0 + 고정 문구·코드`, async () => {
      reset({ 'camp-x': baseCamp({ participation_mode: mode }) });
      const r = await post('/api/campaign/camp-x/apply', { name: '홍길동', phone: '01012345678', inad: 'x' });
      assert.strictEqual(r.status, 410, r.raw);
      assert.deepStrictEqual(r.j, { ok: false, code: 'legacy_apply_removed', error: MSG });
      assert.deepStrictEqual(writes, [], '쓰기가 일어났다: ' + writes.join(' | '));
      assert.strictEqual(connects, 0);
    });
  }
  await t('A2 정원이 꽉 찬(3/3) 옛 공고도 자동 마감(UPDATE)을 하지 않는다 — 410 만', async () => {
    reset({ 'camp-x': baseCamp({ max_slots: 3, current_slots: 3 }) });
    const r = await post('/api/campaign/camp-x/apply', { name: '홍길동', phone: '01012345678' });
    assert.strictEqual(r.status, 410);
    assert.strictEqual(r.j.code, 'legacy_apply_removed');
    assert.deepStrictEqual(writes, []);
  });
  await t('A3 번호 형식이 엉터리(4자리)여도 자리를 잡지 못한다(예전엔 통과) — 410 · 쓰기 0', async () => {
    reset({ 'camp-x': baseCamp() });
    const r = await post('/api/campaign/camp-x/apply', { name: '아무개', phone: '1234' });
    assert.strictEqual(r.status, 410);
    assert.deepStrictEqual(writes, []);
  });
  await t('A4 마감(closed)된 옛 공고도 같은 410 — 쓰기 0', async () => {
    reset({ 'camp-x': baseCamp({ status: 'closed' }) });
    const r = await post('/api/campaign/camp-x/apply', { name: '홍길동', phone: '01012345678' });
    assert.strictEqual(r.status, 410);
    assert.deepStrictEqual(writes, []);
  });
  await t('A5 앞쪽 관문은 그대로 — 이름·연락처 빈칸 400 · 없는 공고 404 · 보관 공고 403 archived', async () => {
    reset({ 'camp-x': baseCamp(), 'camp-arch': baseCamp({ id: 'camp-arch', archived_at: '2026-01-01T00:00:00Z' }) });
    assert.strictEqual((await post('/api/campaign/camp-x/apply', { name: '', phone: '01012345678' })).status, 400);
    assert.strictEqual((await post('/api/campaign/camp-x/apply', { name: '가', phone: '' })).status, 400);
    assert.strictEqual((await post('/api/campaign/nope/apply', { name: '가', phone: '01012345678' })).status, 404);
    const a = await post('/api/campaign/camp-arch/apply', { name: '가', phone: '01012345678' });
    assert.strictEqual(a.status, 403); assert.strictEqual(a.j.reason, 'archived');
    assert.deepStrictEqual(writes, []);
  });

  console.log('\n[B] 서버 — 참여형 공고는 종전 그대로 참여 경로');
  await t('B1 참여형(participation_mode=true): 410 이 아니고 _applyParticipation(연결을 쥠)까지 간다', async () => {
    reset({ 'camp-p': baseCamp({ id: 'camp-p', participation_mode: true }) });
    const r = await post('/api/campaign/camp-p/apply', { name: '홍길동', phone: '01012345678' });
    assert.notStrictEqual(r.status, 410, r.raw);
    assert.ok(!(r.j && r.j.code === 'legacy_apply_removed'));
    assert.strictEqual(connects, 1, '참여 경로(pool.connect)에 닿지 않았다: ' + r.raw);
    assert.ok(/PART_REACHED/.test(r.raw), r.raw);
  });
  await t('B2 참여형의 입구 검증은 종전 그대로 — 번호 8자리 미만이면 참여 경로 안에서 400', async () => {
    reset({ 'camp-p': baseCamp({ id: 'camp-p', participation_mode: true }) });
    const r = await post('/api/campaign/camp-p/apply', { name: '홍길동', phone: '1234' });
    assert.strictEqual(r.status, 400);
    assert.strictEqual(r.j.error, '연락처를 정확히 입력해주세요.');
    assert.strictEqual(r.j.code, undefined);
  });

  console.log('\n[C] 서버 소스 — 옛 갈래가 쓰기 코드를 더는 갖고 있지 않다');
  await t('C1 /apply 처리부에 글자 비교 중복 판정·current_slots 증가·자동 마감·시트 행 추가가 없다', () => {
    const src = read('server/src/routes/campaign.routes.js').split('\u0000').join('');
    const i = src.indexOf("router.post('/:id/apply'");
    assert.ok(i > 0);
    const j = src.indexOf('\nrouter.', i + 10);
    const body = src.slice(i, j > 0 ? j : i + 6000);
    assert.ok(/legacy_apply_removed/.test(body) && /\b410\b/.test(body), '410 응답이 없다');
    assert.ok(!/INSERT INTO campaign_applications/.test(body), '옛 INSERT 가 남아 있다');
    assert.ok(!/current_slots = current_slots \+ 1/.test(body), '옛 슬롯 증가가 남아 있다');
    assert.ok(!/SET status = 'closed'/.test(body), '옛 자동 마감이 남아 있다');
    assert.ok(!/_addApplicationToSheet\(/.test(body), '옛 시트 행 추가 호출이 남아 있다');
    assert.ok(!/applicant_name = \$2 AND applicant_phone = \$3/.test(body), '옛 글자 비교 중복 판정이 남아 있다');
    // 410 은 참여형 분기(_applyParticipation) 뒤 = 참여형 줄에 끼어들지 않는다
    assert.ok(body.indexOf('_applyParticipation') < body.indexOf('legacy_apply_removed'));
  });

  console.log('\n[D] 화면 — 로그인 없는 신청 창·인라인 신청칸이 없다');
  await t('D1 공유 목록 recruit.html: 신청 창·열기/닫기/보내기·/apply 요청 없음', () => {
    const h = read('frontend/recruit.html');
    for (const w of ['rcApplyModal', 'rcApplyName', 'rcApplyPhone', 'rcApplyInad', 'rcApplySubmitBtn', 'openApplyModal', 'closeApplyModal', 'submitApplication', '_applyCampaignId']) {
      assert.ok(!h.includes(w), 'recruit.html 에 ' + w + ' 가 남아 있다');
    }
    assert.ok(!/\/apply\b/.test(h), 'recruit.html 이 /apply 를 부른다');
  });
  await t('D2 홈 index.html: 인라인 신청칸·열기/닫기/보내기·/apply 요청 없음', () => {
    const h = read('frontend/index.html');
    for (const w of ['rc-inline-form', 'rcForm_', 'rcName_', 'rcPhone_', 'submitInlineApply', 'openInlineApply', 'closeInlineApply', '_rcInlineForm']) {
      assert.ok(!h.includes(w), 'index.html 에 ' + w + ' 가 남아 있다');
    }
    assert.ok(!/campaign\/['"`]?\s*\+?\s*[^\n]{0,40}\/apply['"`]/.test(h), 'index.html 이 /apply 를 부른다');
    assert.ok(!/\/apply['"`]/.test(h), 'index.html 에 /apply 문자열이 남아 있다');
  });
  await t('D3 로그인 없이 신청을 보내는 화면은 참여형 공고 화면(campaign.html)뿐 — 나머지 프론트가 /api/campaign/:id/apply 를 안 부른다', () => {
    const callers = [];
    const walk = (dir) => {
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, f.name);
        if (f.isDirectory()) { if (!['docs', 'node_modules'].includes(f.name)) walk(p); continue; }
        if (!/\.(html|js)$/.test(f.name)) continue;
        if (/campaign\/['"`][^\n]{0,60}['"`]\s*\+?\s*['"`]?\/apply|campaign\/\$\{[^}]*\}\/apply/.test(fs.readFileSync(p, 'utf8'))) callers.push(path.relative(path.join(ROOT, 'frontend'), p));
      }
    };
    walk(path.join(ROOT, 'frontend'));
    assert.deepStrictEqual(callers, ['campaign.html']);
  });

  await new Promise((r) => server.close(r));
  console.log(`\n${failed.length ? '❌' : '✅'} legacyApplyRemoved: ${passed} cases passed${failed.length ? ', failed: ' + failed.join(' / ') : ''}`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('\n❌ ' + e.message); process.exit(1); });
