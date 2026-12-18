#!/usr/bin/env node
/**
 * 회귀가드 — 블로그체험단 블덱스 등급 · 블로그 아이디 파서 (결정 508 · migration 245)
 * 실행: node tests/blogGradeUtils.test.js
 *
 *  §1 utils/blogGrade — 15단계 순서(블덱스 공식: 오른쪽으로 갈수록 좋은 블로그) · 정규화 · 미달 판정
 *  §2 utils/blogId — 네이버 블로그 주소에서 아이디만 뽑는다(표시 보조 · 도메인 제한이 아니다)
 *  §3 프론트 사본(index-recruit.js)이 서버 순서·판정과 글자 그대로 같다
 *  §4 migration 245 모양 · REQUIRED_SCHEMA · 새 표가 작업 삭제 분류 대상이 아님
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const FRONT = path.join(ROOT, '..', 'frontend');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const readF = (p) => fs.readFileSync(path.join(FRONT, p), 'utf8');

let passed = 0;
function ok(name, cond) { assert(cond, name); passed++; console.log('  ✓ ' + name); }
function eq(name, a, b) { assert.deepStrictEqual(a, b, name + ' — ' + JSON.stringify(a) + ' ≠ ' + JSON.stringify(b)); passed++; console.log('  ✓ ' + name); }

const OFFICIAL = ['일반', '준최1', '준최2', '준최3', '준최4', '준최5', '준최6', '준최7',
  '최적1', '최적2', '최적3', '최적1+', '최적2+', '최적3+', '최적4+'];

console.log('\n§1 blogGrade — 15단계');
const G = require('../src/utils/blogGrade');
eq('GRADES = 블덱스 공식 15단계 순서 그대로(낮음→높음)', G.GRADES, OFFICIAL);
ok('GRADES 는 얼려 있다(실수로 바뀌지 않는다)', Object.isFrozen(G.GRADES));
eq('rank: 일반=0 · 최적4+=14', [G.gradeRank('일반'), G.gradeRank('최적4+')], [0, 14]);
eq('rank: 모르는 값 = -1', [G.gradeRank('준최8'), G.gradeRank(''), G.gradeRank(null), G.gradeRank(undefined)], [-1, -1, -1, -1]);
eq('normalizeGrade: 앞뒤 공백·전각 플러스·가운데 공백', [G.normalizeGrade(' 준최4 '), G.normalizeGrade('최적1＋'), G.normalizeGrade('최적 2 +')], ['준최4', '최적1+', '최적2+']);
eq('normalizeGrade: 15단계가 아니면 null(저장 API 가 400 으로 거절하는 근거)', [G.normalizeGrade('준최8'), G.normalizeGrade(''), G.normalizeGrade('A'), G.normalizeGrade(null), G.normalizeGrade(5), G.normalizeGrade('최적5+')], [null, null, null, null, null, null]);
eq('normalizeMinGrade: 빈 값 = 기준 없음(\'\') · 15단계 = 그 값 · 나머지 = null', [G.normalizeMinGrade(''), G.normalizeMinGrade('  '), G.normalizeMinGrade('준최4'), G.normalizeMinGrade('쓰레기'), G.normalizeMinGrade(7)], ['', '', '준최4', null, null]);
ok('isBelow: 준최3 < 준최4', G.isBelow('준최3', '준최4') === true);
ok('isBelow: 같은 등급은 미달이 아니다', G.isBelow('준최4', '준최4') === false);
ok('isBelow: 더 높으면 미달 아님', G.isBelow('최적1', '준최4') === false);
ok('isBelow: 일반 < 준최1 · 최적3 < 최적1+ (+ 등급이 위)', G.isBelow('일반', '준최1') === true && G.isBelow('최적3', '최적1+') === true && G.isBelow('최적1+', '최적3') === false);
ok('★ isBelow: 기록 등급이 없거나 모르는 값이면 미달이 아니다(등급 미확인은 막지 않는다)', G.isBelow('', '준최4') === false && G.isBelow(null, '준최4') === false && G.isBelow('엉터리', '준최4') === false);
ok('★ isBelow: 기준이 없으면(\'\') 미달이 아니다', G.isBelow('일반', '') === false && G.isBelow('일반', null) === false && G.isBelow('일반', '엉터리') === false);

console.log('\n§2 blogId — 주소에서 아이디');
const { extractBlogId } = require('../src/utils/blogId');
const CASES = [
  ['https://blog.naver.com/abc_123', 'abc_123'],
  ['https://blog.naver.com/ABC123/223456789012', 'abc123'],
  ['https://blog.naver.com/abc123/', 'abc123'],
  ['http://blog.naver.com/abc123?Redirect=Log&logNo=1', 'abc123'],
  ['https://m.blog.naver.com/abc123', 'abc123'],
  ['https://m.blog.naver.com/abc123/22345', 'abc123'],
  ['https://blog.naver.com/PostView.naver?blogId=abc123&logNo=223', 'abc123'],
  ['https://blog.naver.com/PostView.nhn?blogId=abc123&logNo=223', 'abc123'],
  ['https://blog.naver.com/PostList.naver?blogId=abc123&categoryNo=1', 'abc123'],
  ['https://blog.naver.com/BlogHome.naver?blogId=abc123', 'abc123'],
  ['https://m.blog.naver.com/PostView.naver?blogId=abc123&logNo=1', 'abc123'],
  ['https://blog.naver.com/prologue/PrologueList.naver?blogId=abc123', 'abc123'],
  ['https://abc123.blog.me', 'abc123'],
  ['https://abc123.blog.me/2234', 'abc123'],
  ['blog.naver.com/abc123', 'abc123'],
  ['  https://blog.naver.com/abc123  ', 'abc123'],
  ['https://blog.naver.com/AbC_dEf', 'abc_def'],
  // 못 뽑는 것(= null · 승인·반려를 막지 않는다)
  ['https://naver.me/FabCd12', null],
  ['https://abc123.tistory.com/12', null],
  ['https://brunch.co.kr/@abc123', null],
  ['https://in.naver.com/abc123', null],
  ['https://blog.naver.com', null],
  ['https://blog.naver.com/', null],
  ['https://blog.naver.com/MyBlog.naver', null],
  ['https://blog.naver.com/PostView.naver?logNo=1', null],
  ['https://evil.com/blog.naver.com/abc123', null],
  ['https://blog.naver.com.evil.com/abc123', null],
  ['https://blog.naver.com/내블로그', null],
  ['https://blog.naver.com/abc%20', null],
  ['https://blog.naver.com/ab', null],
  ['abc123', null],            // 아이디만 입력 — 받지 않는다(blog_url 은 http(s) 주소만 들어오고, 맨 글자는 오타·별명과 구별이 안 된다)
  ['', null], [null, null], [undefined, null], [12345, null], [{}, null],
];
for (const [input, want] of CASES) eq(`extractBlogId(${JSON.stringify(input)})`, extractBlogId(input), want);
ok('긴 입력도 던지지 않고 null', extractBlogId('https://blog.naver.com/' + 'a'.repeat(5000)) === null);

console.log('\n§3 프론트 사본 ≡ 서버');
{
  const IR = readF('js/index-recruit.js');
  const m = IR.match(/const BLOG_GRADES = (\[[^\]]*\]);/);
  ok('index-recruit.js 에 BLOG_GRADES 배열이 있다', !!m);
  const front = vm.runInNewContext(m[1]);
  eq('BLOG_GRADES(프론트) ≡ 서버 GRADES (순서까지)', JSON.parse(JSON.stringify(front)), OFFICIAL);
  const fn = IR.match(/function _blogGradeIsBelow\([\s\S]*?\n}/);
  ok('index-recruit.js 에 _blogGradeIsBelow 가 있다', !!fn);
  const sb = { BLOG_GRADES: front };
  vm.createContext(sb); vm.runInContext(fn[0], sb);
  const vals = ['', null, undefined, '엉터리', ...OFFICIAL];
  let n = 0;
  for (const g of vals) for (const mn of vals) {
    assert.strictEqual(vm.runInContext('_blogGradeIsBelow', sb)(g, mn), G.isBelow(g, mn), `isBelow(${g},${mn}) 프론트≠서버`); n++;
  }
  ok(`_blogGradeIsBelow(프론트) ≡ isBelow(서버) — ${n}조합 전수`, n === vals.length * vals.length);
}

console.log('\n§4 migration 245 · REQUIRED_SCHEMA · 작업 삭제 분류');
{
  const MIG = read('migrations/245_blog_grade.sql');
  const live = MIG.split('\n').filter(l => !/^\s*--/.test(l)).join('\n');
  ok('recruit_campaigns.min_blog_grade TEXT NOT NULL DEFAULT \'\'(= 기준 없음) · 더하기만',
    /ALTER TABLE recruit_campaigns\s+ADD COLUMN IF NOT EXISTS min_blog_grade TEXT NOT NULL DEFAULT ''/.test(live));
  ok('reviewer_blog_grades 표(IF NOT EXISTS)', /CREATE TABLE IF NOT EXISTS reviewer_blog_grades\s*\(/.test(live));
  for (const col of ['id BIGSERIAL PRIMARY KEY', 'blog_id TEXT NOT NULL', 'grade TEXT NOT NULL', 'grade_rank INT NOT NULL',
    "source TEXT NOT NULL DEFAULT 'blogdex'", 'reviewer_id UUID', 'campaign_id TEXT', 'application_id INTEGER', 'checked_by TEXT',
    'checked_at TIMESTAMPTZ NOT NULL DEFAULT now\\(\\)']) {
    ok('칸: ' + col.replace(/\\/g, ''), new RegExp(col.replace(/ /g, '\\s+'), 'i').test(live));
  }
  ok('색인 (lower(blog_id), checked_at DESC)', /CREATE INDEX IF NOT EXISTS \w+\s+ON reviewer_blog_grades \(lower\(blog_id\), checked_at DESC\)/.test(live));
  ok('FK·CHECK·백필·삭제 없음', !/REFERENCES|CHECK\s*\(|\bUPDATE\b|\bDELETE\b|\bINSERT\b|DROP /i.test(live));
  ok('★ 이 표에는 sheet_id/tab_name/advertiser_id 칸을 두지 않는다(작업 삭제·업체 합치기 분류 대상이 되지 않게)',
    !/sheet_id|tab_name|advertiser_id/i.test(live.slice(live.indexOf('CREATE TABLE IF NOT EXISTS reviewer_blog_grades'))));
  ok('REQUIRED_SCHEMA: recruit_campaigns.min_blog_grade', /\['recruit_campaigns',\s*'min_blog_grade'\]/.test(read('index.js')));
  const WTD = read('src/services/workTabDelete.service.js');
  ok('workTabDelete DELETE_TABLES 에 새 표가 없다(작업을 지워도 블로거 등급 기록은 남는다 — 작업 소속이 아니라 블로그 아이디 소속)', !/reviewer_blog_grades/.test(WTD));
}

console.log(`\n✅ blogGradeUtils: ${passed}개 통과`);
