'use strict';
const pool = require('../db/pool');
let active = 0;

// Optional warning/earnings reads must not exhaust the shared DB or its disk.
async function boundedReviewRead(read) {
  if (active >= 2) throw Object.assign(new Error('Review warning busy'), { code: 'REVIEW_WARNING_BUSY' });
  active++;
  let client, inTransaction = false, releaseError;
  try {
    client = await pool.connect();
    inTransaction = true;
    // 결정 561 — JIT 끄기: 몇 ms 면 끝나는 조회인데 예상 비용이 부풀어 JIT 컴파일만 3초 넘게 걸려 1.5초 제한에 걸렸다.
    // SET LOCAL 이라 이 트랜잭션에만 적용되고 다른 조회에는 남지 않는다.
    await client.query("BEGIN READ ONLY; SET LOCAL statement_timeout = '1500ms'; SET LOCAL lock_timeout = '500ms'; SET LOCAL temp_file_limit = '64MB'; SET LOCAL max_parallel_workers_per_gather = 0; SET LOCAL jit = off");
    const result = await read(client);
    await client.query('COMMIT');
    inTransaction = false;
    return result;
  } finally {
    try {
      if (client) {
        if (inTransaction) {
          try { await client.query('ROLLBACK'); } catch (err) { releaseError = err; }
        }
        client.release(releaseError);
      }
    } finally { active--; }
  }
}
module.exports = { boundedReviewRead };
