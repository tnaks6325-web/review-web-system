/**
 * applyAnswerReachesScreen.test.js — 신청의 답이 화면까지 닿는다(결정 571 후속 · 가짜 값만 · DB 불필요).
 * ① 대기열 한도는 화면이 기다리는 시간보다 짧다 — 두 파일에서 숫자를 읽는다.
 * ② 라우트에서 연결을 빌리다 실패해도 답이 나간다 — Express 4 는 async 처리기의 거절을 받지 않는다(정적 검사).
 * ③ ② 에서 고친 처리기를 실제로 불러 본다(연결이 늘 실패하는 가짜 풀).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-apply-answer';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';

const fx = require('./helpers/pairApplyFixture');

const SERVER = path.join(__dirname, '..');
const ROUTES = path.join(SERVER, 'src', 'routes');

let pass = 0;
let finished = false;
process.on('exit', (code) => { if (!finished && code === 0) { console.log('✗ 끝까지 실행되지 않았다'); process.exitCode = 1; } });
const fails = [];
const t = async (name, fn) => {
  try { await fn(); pass += 1; console.log('  ✓', name); }
  catch (e) { fails.push(name); console.log('  ✗', name, '\n     ', String(e.stack || e.message).split('\n').slice(0, 24).join('\n      ')); }
};

/* ── 정적 검사 도구 ─────────────────────────────────────────────────────── */
const WORD = /[A-Za-z_$0-9\u0080-\uffff]/;

/** 주석·문자열·정규식의 속을 지운다(길이·줄바꿈 유지) — 남은 괄호만 센다. */
function blank(src) {
  const out = src.split('');
  const wipe = (a, b) => { for (let k = a; k < b && k < out.length; k++) if (out[k] !== '\n') out[k] = ' '; };
  const holes = [];   // 템플릿 ${ 가 열린 중괄호 깊이
  let depth = 0, last = '', i = 0;
  while (i < src.length) {
    const c = src[i], d = src[i + 1];
    if (c === '/' && (d === '/' || d === '*')) {
      const at = d === '/' ? src.indexOf('\n', i) : src.indexOf('*/', i + 2);
      const end = at < 0 ? src.length : at + (d === '/' ? 0 : 2);
      wipe(i, end); i = end; continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
      wipe(i + 1, j); i = j + 1; last = 'x'; continue;
    }
    const closesHole = c === '}' && holes.length > 0 && holes[holes.length - 1] === depth;
    if (c === '`' || closesHole) {
      if (closesHole) { holes.pop(); wipe(i, i + 1); }
      let j = i + 1;
      while (j < src.length && src[j] !== '`' && !(src[j] === '$' && src[j + 1] === '{')) j += src[j] === '\\' ? 2 : 1;
      wipe(i + 1, j);
      if (src[j] === '$') { wipe(j, j + 2); holes.push(depth); i = j + 2; last = '('; }
      else { i = j + 1; last = 'x'; }
      continue;
    }
    if (c === '/' && (last === '' || /^[(,=:[!&|?{};+\-*%<>^~}]$/.test(last) || /^(return|typeof|case|in|of|new|delete|void|throw|else|do|await)$/.test(last))) {
      let j = i + 1, cls = false;
      while (j < src.length && src[j] !== '\n') {
        if (src[j] === '\\') { j += 2; continue; }
        if (cls) { if (src[j] === ']') cls = false; } else if (src[j] === '[') cls = true; else if (src[j] === '/') break;
        j++;
      }
      wipe(i + 1, j); i = j + 1; last = 'x'; continue;
    }
    if (WORD.test(c)) {
      let j = i + 1;
      while (j < src.length && WORD.test(src[j])) j++;
      last = src.slice(i, j); i = j; continue;
    }
    if (c === '{') depth++;
    if (c === '}') depth--;
    if (!/\s/.test(c)) last = c;
    i++;
  }
  return out.join('');
}

const closeOf = (code, open, a, b) => {
  let n = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === a) n++;
    else if (code[i] === b && --n === 0) return i;
  }
  return -1;
};

/** 중괄호 블록 목록 — try(거절을 삼키는 catch 가 있는지) / 이름 있는 함수 / 그 밖 */
function blocksOf(code) {
  const blocks = [], stack = [];
  for (let i = 0; i < code.length; i++) {
    if (code[i] === '{') stack.push(i);
    else if (code[i] === '}') { assert.ok(stack.length, '중괄호 짝'); blocks.push({ open: stack.pop(), close: i }); }
  }
  assert.strictEqual(stack.length, 0, '중괄호 짝');
  for (const b of blocks) {
    const before = code.slice(0, b.open).trimEnd();
    if (/\btry$/.test(before)) {
      const m = /^\s*catch\b\s*(\([^)]*\)\s*)?\{/.exec(code.slice(b.close + 1));
      if (m) {
        const from = b.close + m[0].length;
        // catch 가 다시 던지면 막은 것이 아니다(바깥 try 를 더 본다)
        b.catches = !/\bthrow\b/.test(code.slice(from, closeOf(code, from, '{', '}')));
      }
    } else if (before.endsWith(')')) {
      let n = 0, at = before.length - 1;
      for (; at >= 0; at--) {
        if (before[at] === ')') n++;
        else if (before[at] === '(' && --n === 0) break;
      }
      const fnm = /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)$/.exec(before.slice(0, at).trimEnd());
      if (fnm) b.name = fnm[1];
    }
  }
  return blocks;
}

/**
 * pos 에서 난 거절이 답 없이 새지 않는가.
 *  - 둘러싼 try 의 catch 가 삼키면 된다.
 *  - 이름 있는 함수 안이면 그 함수를 부르는 **모든** 자리가 `await` 이고 그 자리도 막혀 있어야 한다
 *    (`return helper()` 는 try 안이어도 catch 를 지나치지 않는다).
 */
function covered(code, blocks, pos, seen = new Set()) {
  const around = blocks.filter(b => b.open < pos && pos < b.close).sort((a, b) => b.open - a.open);
  for (const b of around) {
    if (b.catches) return true;
    if (!b.name) continue;
    if (seen.has(b.name)) return true;
    const uses = [...code.matchAll(new RegExp(`(?<![\\w$.])${b.name.replace(/\$/g, '\\$')}(?![\\w$])`, 'g'))]
      .map(m => m.index).filter(i => !/\bfunction\s*\*?\s*$/.test(code.slice(0, i)));
    const next = new Set([...seen, b.name]);
    return uses.length > 0 && uses.every(i => /\bawait\s+$/.test(code.slice(0, i))
      && /^\s*\(/.test(code.slice(i + b.name.length)) && covered(code, blocks, i, next));
  }
  return false;
}

/** 답 없이 매달릴 수 있는 `.connect()` 의 줄 번호 */
function hangingConnects(src) {
  const code = blank(src);
  const blocks = blocksOf(code);
  const bad = [];
  for (const m of code.matchAll(/\.\s*connect\s*\(\s*\)/g)) {
    const tail = code.slice(m.index + m[0].length);
    const handler = /^\s*\.\s*catch\s*\(/.exec(tail);
    if (handler) {   // 그 자리에서 받는다 — 다시 던지면 받은 것이 아니다
      const open = m.index + m[0].length + handler[0].length - 1;
      if (!/\bthrow\b/.test(code.slice(open, closeOf(code, open, '(', ')')))) continue;
    }
    if (!covered(code, blocks, m.index)) bad.push(code.slice(0, m.index).split('\n').length);
  }
  return bad;
}

const routeFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
  e.isDirectory() ? routeFiles(path.join(dir, e.name)) : /\.js$/.test(e.name) ? [path.join(dir, e.name)] : []);

(async () => {
  console.log('\n▶ 신청의 답이 화면까지 닿는다\n');

  // 3초 = 차례가 온 뒤의 몫(느린 서버: 문장당 40ms 에서 트랜잭션 약 2.6초)
  await t('★ 대기열 한도 + 3초 < 화면이 끊는 시간', () => {
    const read = (file, re) => {
      const m = re.exec(fs.readFileSync(path.join(SERVER, file), 'utf8'));
      assert.ok(m, `${file} 에서 숫자를 못 읽음`);
      return Number(m[1]);
    };
    const queueMs = read('src/services/applyQueue.service.js', /^\s*waitMs:\s*(\d+)/m);
    const screenMs = read('../frontend/campaign.html', /const _CAMP_FETCH_TIMEOUT_MS = (\d+);/);
    assert.ok(queueMs + 3000 < screenMs, `대기열 ${queueMs}ms + 3000 >= 화면 ${screenMs}ms`);
  });

  console.log('② 정적 검사');
  await t('검사 도구: 매달리는 모양을 잡고, 막힌 모양은 지나친다', () => {
    const flagged = (src) => hangingConnects(src).length;
    assert.strictEqual(flagged(`r.post('/a', async (req, res) => { const c = await pool.connect(); try { x(); } catch (e) { res.end(); } });`), 1);
    assert.strictEqual(flagged(`r.post('/a', async (q, s, n) => { try { const c = await pool.connect(); } finally { y(); } });`), 1);
    assert.strictEqual(flagged(`r.post('/a', async (q, s, n) => { try { const c = await pool.connect(); } catch (e) { throw e; } });`), 1);
    assert.strictEqual(flagged(`async function h() { const c = await pool.connect(); }\nr.post('/a', async (q, s, n) => { try { return h(); } catch (e) { n(e); } });`), 1);
    assert.strictEqual(flagged(`async function h() { const c = await pool.connect(); }\nr.post('/a', h);`), 1);
    assert.strictEqual(flagged(`r.post('/a', async (q, s, n) => { const c = await pool.connect().catch((e) => { throw e; }); });`), 1);
    assert.strictEqual(flagged(`r.post('/a', async (q, s, n) => { const c = await pool.connect().catch((e) => { n(e); }); });`), 0);
    assert.strictEqual(flagged(`r.post('/a', async (q, s, n) => { try { const c = await pool.connect(); } catch (e) { n(e); } });`), 0);
    assert.strictEqual(flagged(`async function h() { const c = await pool.connect(); }\nr.post('/a', async (q, s, n) => { try { await h(); } catch (e) { n(e); } });`), 0);
    assert.strictEqual(flagged("// await pool.connect();\nconst s = '}{ pool.connect()'; const re = /[{']/; const u = `}${a ? `{` : 1}`;"), 0);
  });
  await t('★ src/routes 에 답 없이 매달리는 연결 빌리기가 없다', () => {
    const found = routeFiles(ROUTES).flatMap(f => hangingConnects(fs.readFileSync(f, 'utf8'))
      .map(line => `${path.relative(ROUTES, f)}:${line}`));
    assert.deepStrictEqual(found, [], `try 밖의 pool.connect:\n${found.join('\n')}`);
  });

  console.log('③ 처리기를 실제로 부른다(연결 실패)');
  const DOWN = 'timeout exceeded when trying to connect';
  fx.usePool({
    query: async () => ({ rows: [], rowCount: 0 }),
    connect: async () => { throw new Error(DOWN); },
    on() {}, end: async () => {},
  });
  require('../src/utils/logger').logger.level = 'silent';
  const camp = require('../src/routes/campaign.routes');
  const edit = require('../src/routes/reviewEdit.routes');
  const tomorrow = new Date(Date.now() + 9 * 3600000 + 86400000).toISOString().slice(0, 10);
  const post = (router, p) => fx.handlerOf(router, 'post', p);
  const cases = [
    ['옵션 변경', post(camp, '/:id/change-option'), { phone8: '00000000', holdToken: 'fake', optionKey: '가짜' }],
    ['선택지 합치기', post(camp, '/admin/:id/options/merge'), { pairs: [{ from: '가', to: '나' }] }],
    ['수동 확정', post(camp, '/admin/:id/confirm'), { applicationId: 1 }],
    ['블로그 승인', post(camp, '/admin/:id/blog-approve'), { applicationId: 1 }],
    ['블로그 반려', post(camp, '/admin/:id/blog-reject'), { applicationId: 1, reason: '가짜 사유' }],
    ['구매 날짜 변경', post(camp, '/admin/:id/blog-purchase-date'), { applicationId: 1, purchaseDate: tomorrow }],
    ['승인 취소', post(camp, '/admin/:id/blog-approval-cancel'), { applicationId: 1, reason: '가짜 사유' }],
    ['취소 확정', post(camp, '/admin/:id/dismiss'), { applicationId: 1 }],
    ['리뷰 수정요청 취소', post(edit, '/cancel'), { phone8: '00000000', requestId: 1 }],
    ['리뷰 수정요청 반려', edit.handlers.reviewEditReject, { id: 1, note: '가짜 사유' }],
  ];
  for (const [name, handle, body] of cases) {
    await t(`★ ${name}: 거절이 새지 않고 next(err) 한 번`, async () => {
      const res = fx.fakeRes();
      const errors = [];
      await handle({ params: { id: 'camp_fake' }, body, query: {}, headers: {}, ip: '127.0.0.1', get: () => '' },
        res, (e) => { errors.push(e); });
      assert.strictEqual(res.body, null, `연결 전에 끝났다: ${JSON.stringify(res.body)}`);
      assert.deepStrictEqual(errors.map(e => e.message), [DOWN]);
    });
  }

  console.log(`\n통과 ${pass} · 실패 ${fails.length}`);
  finished = true;
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
