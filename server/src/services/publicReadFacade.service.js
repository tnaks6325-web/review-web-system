'use strict';
/**
 * publicReadFacade — 로그인 없는 공고 화면이 쓰는 읽기 전용 창구(결정 571).
 * 같은 문장·같은 값이 동시에 들어오면 DB 에는 한 번만 묻고, 결과는 길어야 1초 다시 쓴다.
 *
 * ★ 완화 금지
 *  - 개인 것(참여 신청·열쇠·구매 날짜·주문)을 읽는 문장은 여기로 보내지 않는다.
 *  - 참여 신청·주문·관리자 화면은 쓰지 않는다.
 *  - 실패는 담아 두지 않는다 · 부르는 쪽마다 결과 사본을 준다 · 개수 상한.
 *  - 시작한 지 3초가 넘도록 안 끝난 읽기에는 올라타지 않는다(멈춘 읽기 하나가 뒤 사람을 다 붙잡지 않게 · 새 읽기는 열쇠당 3초에 한 번까지).
 *    밀려난 읽기는 늦게 끝나거나 실패해도 새 항목을 덮거나 지우지 않는다.
 *  - `release`·`connect` 를 두지 않는다(부가 재료 로더가 「풀」로 본다).
 *
 * 상태·now·serverNow 는 부르는 쪽이 요청마다 계산한다 — 여기 담기는 것은 DB 가 준 줄뿐이다.
 * 값에 지금 시각이 밀리초로 들어가는 문장은 열쇠가 요청마다 달라져 **나눠 쓰지 않는다**(값을 반올림하지 않는다).
 */
const pool = require('../db/pool');

const settings = { ttlMs: 1000, joinMs: 3000, maxEntries: 500 };
const entries = new Map();   // 문장+값 → { at, done, promise }

const READ = /^\s*(SELECT|WITH)\b/i;
const WRITE = /\b(INSERT\s+INTO|DELETE\s+FROM|UPDATE\s+[\w."]+(\s+(AS\s+)?\w+)?\s+SET|FOR\s+(NO\s+KEY\s+)?UPDATE|FOR\s+(KEY\s+)?SHARE|nextval\s*\()/i;

const copy = (r) => ({ rows: structuredClone(r.rows), rowCount: r.rowCount });

function query(text, params) {
  // 읽기가 아닌 것은 나눠 쓰지 않고 그대로 보낸다.
  if (typeof text !== 'string' || !READ.test(text) || WRITE.test(text)) return pool.query(text, params);
  const key = text + '\u0000' + JSON.stringify(params === undefined ? null : params);
  let entry = entries.get(key);
  const age = entry ? Date.now() - entry.at : 0;
  if (!entry || (entry.done ? age >= settings.ttlMs : age > settings.joinMs)) {
    const made = { at: Date.now(), done: false, promise: null };   // at = 묻기 시작한 때(1초는 여기서부터)
    made.promise = Promise.resolve(pool.query(text, params)).then(
      (r) => { made.done = true; return r; },
      (e) => { if (entries.get(key) === made) entries.delete(key); throw e; });
    entries.delete(key);
    entries.set(key, made);
    while (entries.size > settings.maxEntries) entries.delete(entries.keys().next().value);
    entry = made;
  }
  return entry.promise.then(copy);
}

module.exports = { query, settings, __reset: () => entries.clear(), __size: () => entries.size };
