'use strict';
const pool = require('../db/pool');

/* 결정 571 — 자리가 찼으면 바로 거절하지 않고 **연결 없이** 줄을 선다: 동시 4 · 최대 3초 · 대기 60까지.
   넘치면 종전과 같은 REVIEW_WARNING_BUSY. 조회 하나의 제한(시간·임시파일·JIT)은 아래 그대로. */
const settings = { slots: 4, waitMs: 3000, maxWaiting: 60 };
let active = 0;
const waiting = [];   // 먼저 온 순서
const busy = () => Object.assign(new Error('Review warning busy'), { code: 'REVIEW_WARNING_BUSY' });

function waitForSlot() {
  if (waiting.length >= settings.maxWaiting) return Promise.reject(busy());
  return new Promise((resolve, reject) => {
    const waiter = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { waiting.splice(waiting.indexOf(waiter), 1); reject(busy()); }, settings.waitMs);
    waiting.push(waiter);
  });
}
function giveSlot() {
  const next = waiting.shift();
  if (next) next();      // 자리를 그대로 넘긴다(active 불변)
  else active--;
}

// Optional warning/earnings reads must not exhaust the shared DB or its disk.
async function boundedReviewRead(read) {
  if (active < settings.slots) active++;
  else await waitForSlot();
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
    } finally { giveSlot(); }
  }
}
module.exports = { boundedReviewRead, settings, __waiting: () => waiting.length };
