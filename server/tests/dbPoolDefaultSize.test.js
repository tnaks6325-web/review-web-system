/**
 * dbPoolDefaultSize.test.js — 연결 풀 기본값(결정 571): 프로덕션 50 · 개발 10 · DB_POOL_MAX 가 있으면 그 값.
 * 접속은 하지 않는다(풀 설정만 읽는다).
 */
const assert = require('assert');

const POOL = require.resolve('../src/db/pool');
const load = (env) => {
  delete require.cache[POOL];
  for (const k of ['NODE_ENV', 'DB_POOL_MAX', 'DATABASE_URL']) delete process.env[k];
  Object.assign(process.env, env);
  return require('../src/db/pool').options.max;
};

assert.strictEqual(load({ NODE_ENV: 'production' }), 50, '프로덕션 기본 50');
assert.strictEqual(load({ NODE_ENV: 'production', DB_POOL_MAX: '33' }), 33, 'DB_POOL_MAX 우선');
assert.strictEqual(load({ NODE_ENV: 'production', DB_POOL_MAX: '0' }), 50, '0·빈 값은 기본');
assert.strictEqual(load({ NODE_ENV: 'test' }), 10, '개발 10');
console.log('✅ dbPoolDefaultSize: 4개 통과');
