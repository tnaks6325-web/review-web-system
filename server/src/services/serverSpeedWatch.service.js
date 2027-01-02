'use strict';
/**
 * 느린 서버 자리 감시 — 서버가 스스로 알아채고 문자 한 통 (결정 572)
 *
 * Railway 배포는 매번 어떤 서버 자리에 배정되고, 드물게(8일 30회 중 2회) 첫 분부터 다음 배포까지 DB 왕복이
 * 몇 배 느린 자리에 걸린다(결정 571). CPU·메모리는 낮아 신호가 안 되므로 `SELECT 1` 왕복 시간을 잰다.
 * 고치는 방법은 다시 배포해 자리를 옮기는 것뿐이라, 이 서비스는 알리기만 한다.
 *
 * ★ 표본 = 연결 하나를 빌려 SELECT 1 세 번 중 가장 빠른 값. 30초마다, 겹치지 않게, 빌리기가 밀려 있으면 더 줄 서지 않는다.
 * ★ 문자는 공급자 호출 앞에서 app_settings 한 줄을 조건부로 바꿔 「선점」한 프로세스만 보낸다.
 * ★ 받는 번호는 로그·오류·이상로그·DB 어디에도 남기지 않는다.
 * ★ 어떤 경우에도 크론·요청으로 예외를 던지지 않는다.
 */
const { performance } = require('perf_hooks');

const STATE_KEY = 'server_speed_alert';
const SAMPLE_EVERY_MS = 30_000;
const WARMUP_MS = 10 * 60_000;      // 배포 도구가 확인·재배포하는 시간 · 재시작 반복이 문자를 만들지 않게
const WINDOW_SIZE = 10;
const NEEDED = 8;
const DEFAULT_SLOW_MS = 15;
const OK_BELOW_MS = 10;
const BORROW_LIMIT_MS = 3_000;
const ANSWER_LIMIT_MS = 10_000;
const REMIND_AFTER_MS = 6 * 3600_000;
const RETRY_AFTER_MS = 30 * 60_000;
const DAILY_CAP = 3;
const HOUR_MS = 3600_000;
const KST_MS = 9 * 3600_000;
const SUBJECT = '리뷰웹 서버 알림';

const CLOSED = Object.freeze({
  open: false, kind: null, since: null, lastSentAt: null, day: null, sentToday: 0, retry: null, retryAt: null,
});

const kstDay = (ms) => new Date(ms + KST_MS).toISOString().slice(0, 10);
const iso = (ms) => new Date(ms).toISOString();
/** 로그에 나가는 바깥 문자열에서 전화번호로 보이는 숫자열을 지운다. */
const safe = (v) => String(v == null ? '' : v).replace(/\+?\d[\d\s.-]{6,}\d/g, '[번호]').slice(0, 120);

function alertText(type, ms) {
  if (type === 'slow') return `[리뷰웹] 서버가 평소보다 느립니다(조회 한 번 ${ms}ms, 평소 3ms 안팎). 사람이 몰리면 화면이 멈출 수 있어요. 클로드에게 "리뷰웹 서버 다시 배포해"라고 말해 주세요.`;
  if (type === 'blocked') return '[리뷰웹] 서버가 데이터베이스와 5분째 제대로 통신하지 못합니다. 화면이 안 열릴 수 있어요. 클로드에게 "리뷰웹 서버 확인해"라고 말해 주세요.';
  return '[리뷰웹] 서버 속도가 정상으로 돌아왔습니다. 하실 일은 없습니다.';
}

/** 한국 휴대폰 번호만(숫자·하이픈·공백) — 아니면 ''. */
function koreanMobile(raw) {
  const s = String(raw || '').trim();
  if (!/^[\d\s-]+$/.test(s)) return '';
  const digits = s.replace(/[\s-]/g, '');
  return /^01(0\d{8}|[16789]\d{7,8})$/.test(digits) ? digits : '';
}

function median(values) {
  if (!values.length) return null;
  const a = [...values].sort((x, y) => x - y);
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

/** 최근 10표본 판정. 'blocked' | 'slow' | 'ok' | null(애매 — 아무것도 하지 않는다). */
function judge(window, slowMs) {
  if (window.length < WINDOW_SIZE) return null;
  const count = (f) => window.filter(f).length;
  if (count((s) => s.blocked) >= NEEDED) return 'blocked';
  if (count((s) => s.blocked || s.ms >= slowMs) >= NEEDED) return 'slow';
  if (count((s) => !s.blocked && s.ms < OK_BELOW_MS) >= NEEDED) return 'ok';
  return null;
}

/** 문자에 적는 숫자 = 창의 중간값. 막힘이 대부분이라 잰 값의 중간이 기준 아래면 느린 값들의 중간. */
function reportedMs(window, slowMs) {
  const measured = window.filter((s) => !s.blocked).map((s) => s.ms);
  let v = median(measured);
  if (v != null && v < slowMs) v = median(measured.filter((x) => x >= slowMs));
  return v == null ? null : Math.round(v);
}

function parseState(raw) {
  try {
    const v = JSON.parse(raw);
    if (v && typeof v === 'object') return { ...CLOSED, ...v, open: v.open === true };
  } catch (_) { /* 깨진 값 = 닫힘 */ }
  return { ...CLOSED };
}

/**
 * 상태 + 판정 → 할 일. 순수 함수(DB 경로와 DB 불통 경로가 같은 규칙을 쓴다).
 * 반환 null = 할 일 없음. held = 하루 상한 때문에 문자는 안 보냄(changed 면 상태는 바꾼다).
 */
function decide(state, verdict, now) {
  const day = kstDay(now);
  const sentToday = state.day === day ? Number(state.sentToday) || 0 : 0;
  const bad = verdict !== 'ok';
  const retryDue = !!state.retry && now >= Date.parse(state.retryAt);
  const next = { ...state };
  let type = null;
  let opened = false;
  let changed = false;

  if (bad && !state.open) {
    type = verdict; opened = changed = true;
    Object.assign(next, { open: true, kind: verdict, since: iso(now) });
  } else if (bad) {
    if (state.kind === 'slow' && verdict === 'blocked') {
      type = 'blocked'; changed = true; next.kind = 'blocked';
    } else if (!(now - Date.parse(state.lastSentAt) < REMIND_AFTER_MS)
        || (retryDue && state.retry !== 'recovery')) {
      type = verdict;
    }
  } else if (state.open) {
    type = 'recovery'; changed = true;
    Object.assign(next, { open: false, kind: null, since: null });
  } else if (retryDue && state.retry === 'recovery') {
    type = 'recovery';
  }
  if (!type) return null;

  const held = sentToday >= DAILY_CAP;
  if (held) {
    if (changed) Object.assign(next, { retry: null, retryAt: null });
    return { type, held, opened, changed, next };
  }
  Object.assign(next, { lastSentAt: iso(now), day, sentToday: sentToday + 1, retry: null, retryAt: null });
  if (type !== 'recovery') next.kind = type;
  return { type, held, opened, changed: true, next };
}

function createWatcher(deps = {}) {
  const env = deps.env || process.env;
  const pool = deps.pool || require('../db/pool');
  const logger = deps.logger || require('../utils/logger').logger;
  const sendSms = deps.sendSms || ((m) => require('./solapi.service').sendSms(m));
  const logAbnormal = deps.logAbnormal || ((p) => require('./errorLog.service').logAbnormal(p));
  const clock = deps.clock || { now: Date.now, mono: () => performance.now(), setTimeout, clearTimeout };

  const slowMs = Number(env.SLOW_SERVER_DB_MS) > 0 ? Number(env.SLOW_SERVER_DB_MS) : DEFAULT_SLOW_MS;
  const phone = koreanMobile(env.SLOW_SERVER_ALERT_PHONE);
  // ★ 엄격 비교 — 값이 비었거나 PR·테스트 서버면 운영 번호를 상속해도 보내지 않고, 운영 상태 줄도 건드리지 않는다.
  const sending = env.RAILWAY_ENVIRONMENT_NAME === 'production' && !!phone;

  const startedAt = clock.now();
  const window = [];
  let hour = [];
  let hourStart = startedAt;
  let firstWindowLogged = false;
  let running = false;
  let borrowPending = false;
  let known = { ...CLOSED };          // 마지막으로 본(또는 내가 만든) 상태 — DB 불통일 때의 기준
  let unsynced = null;                // DB 불통 중 보낸 문자 { day, count }
  let fallbackNotBefore = 0;
  let stateFailing = false;
  let lastHeldLog = '';
  let lastQuietVerdict = null;

  const fail = (code) => Object.assign(new Error(code), { code });
  const release = (client, destroy) => {
    try { client.release(destroy ? true : undefined); } catch (_) { /* noop */ }
  };

  function withDeadline(promise, ms) {
    return new Promise((resolve, reject) => {
      const t = clock.setTimeout(() => reject(fail('SPEED_WATCH_NO_ANSWER')), ms);
      if (t && t.unref) t.unref();
      promise.then(
        (v) => { clock.clearTimeout(t); resolve(v); },
        (e) => { clock.clearTimeout(t); reject(e); },
      );
    });
  }

  /** 연결 빌리기 — 3초 넘으면 포기. 늦게 도착한 연결은 바로 돌려주고, 밀려 있는 동안은 새로 줄 서지 않는다. */
  function borrow() {
    if (borrowPending) return Promise.reject(fail('SPEED_WATCH_BORROW_PENDING'));
    borrowPending = true;
    return new Promise((resolve, reject) => {
      let gaveUp = false;
      const t = clock.setTimeout(() => { gaveUp = true; reject(fail('SPEED_WATCH_BORROW_SLOW')); }, BORROW_LIMIT_MS);
      if (t && t.unref) t.unref();
      Promise.resolve().then(() => pool.connect()).then(
        (client) => {
          borrowPending = false; clock.clearTimeout(t);
          if (gaveUp) release(client); else resolve(client);
        },
        (e) => { borrowPending = false; clock.clearTimeout(t); reject(e); },
      );
    });
  }

  async function withClient(fn) {
    const client = await borrow();
    try {
      const out = await withDeadline(Promise.resolve().then(() => fn(client)), ANSWER_LIMIT_MS);
      release(client);
      return out;
    } catch (e) {
      release(client, true);          // 답이 없거나 실패한 연결은 버린다
      throw e;
    }
  }

  async function sample() {
    let abandoned = false;
    try {
      const ms = await withClient(async (client) => {
        let best = Infinity;
        for (let i = 0; i < 3 && !abandoned; i++) {
          const t = clock.mono();
          await client.query('SELECT 1');
          best = Math.min(best, clock.mono() - t);
        }
        return best;
      });
      return { blocked: false, ms };
    } catch (_) {
      abandoned = true;
      return { blocked: true, ms: null };
    }
  }

  function statsLine(samples) {
    const measured = samples.filter((s) => !s.blocked).map((s) => s.ms);
    const fmt = (v) => (v == null ? '-' : Math.round(v));
    return `조회 1번 중간 ${fmt(median(measured))}ms · 최대 ${fmt(measured.length ? Math.max(...measured) : null)}ms`
      + ` · 막힘 ${samples.length - measured.length} (표본 ${samples.length})`;
  }

  async function readRaw(client) {
    const { rows } = await client.query('SELECT value FROM app_settings WHERE key = $1', [STATE_KEY]);
    return rows.length ? rows[0].value : undefined;     // undefined = 줄 없음
  }

  /** 읽은 값 그대로일 때만 바꾼다 — 두 프로세스 중 하나만 true. */
  async function swap(client, from, to) {
    const value = JSON.stringify(to);
    const { rows } = from === undefined
      ? await client.query(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
         ON CONFLICT (key) DO NOTHING RETURNING key`, [STATE_KEY, value])
      : await client.query(
        `UPDATE app_settings SET value = $2, updated_at = NOW()
          WHERE key = $1 AND value IS NOT DISTINCT FROM $3 RETURNING key`, [STATE_KEY, value, from]);
    return rows.length === 1;
  }

  function record(kind, ms) {
    const blocked = kind === 'blocked';
    try {
      Promise.resolve(logAbnormal({
        flow: 'db',
        step: blocked ? 'server_db_blocked' : 'server_slow',
        category: blocked ? 'db' : 'network',
        source: blocked ? 'db' : 'server',
        severity: blocked ? 'critical' : 'error',
        error: blocked ? '서버가 데이터베이스와 제대로 통신하지 못합니다' : `서버가 평소보다 느립니다(조회 한 번 ${ms}ms)`,
        context: { job: 'server_speed_watch', medianMs: ms, slowThresholdMs: slowMs },
      })).catch(() => {});
    } catch (_) { /* 기록 실패가 알림을 막지 않는다 */ }
  }

  function logHeld(type, now) {
    const key = `${kstDay(now)}:${type}`;
    if (key === lastHeldLog) return;
    lastHeldLog = key;
    logger.warn(`[ServerSpeed] 오늘 ${DAILY_CAP}건을 다 써서 문자를 보내지 않았습니다(${type})`);
  }

  /** 'sent' | 'rejected'(확실히 안 감) | 'unknown'(받았을 수 있음 — 다시 보내지 않는다) */
  async function deliver(type, ms) {
    let outcome;
    let detail = '';
    try {
      const r = await sendSms({ to: phone, text: alertText(type, ms), subject: SUBJECT });
      if (r && r.accepted) outcome = 'sent';
      else { outcome = r && r.statusCode ? 'rejected' : 'unknown'; detail = safe(r && r.statusCode); }
    } catch (e) {
      // 결정 484 와 같은 기준: HTTP 응답을 받음·설정 없음 = 확실한 실패, 시간 초과·끊김 = 모름.
      outcome = e && (e.status || e.code === 'SOLAPI_NOT_CONFIGURED') ? 'rejected' : 'unknown';
      detail = safe(e && (e.code || e.status || e.name));
    }
    const line = `[ServerSpeed] 문자(${type}) ${outcome === 'sent' ? '접수됨' : outcome === 'rejected' ? '거절됨 — 30분 뒤 이후 다시' : '결과 모름 — 다시 보내지 않음'}${detail ? ` [${detail}]` : ''}`;
    if (outcome === 'sent') logger.info(line); else logger.warn(line);
    return outcome;
  }

  /** DB 로 선점할 수 없을 때 — 프로세스 안에서만 6시간에 한 통. */
  async function sendWithoutStore(verdict, ms) {
    if (verdict === 'ok') return;
    const now = clock.now();
    if (now < fallbackNotBefore) return;
    const d = decide(known, verdict, now);
    if (!d) return;
    if (d.held) { logHeld(d.type, now); return; }
    known = d.next;
    const day = kstDay(now);
    unsynced = { day, count: (unsynced && unsynced.day === day ? unsynced.count : 0) + 1 };
    fallbackNotBefore = now + REMIND_AFTER_MS;
    if (await deliver(d.type, ms) === 'rejected') {
      fallbackNotBefore = now + RETRY_AFTER_MS;
      known = { ...known, retry: d.type, retryAt: iso(fallbackNotBefore) };
    }
  }

  /** 상태를 읽고 선점한다. 돌려주는 값 = 보낼 것(없으면 null). */
  async function claim(client, verdict, ms) {
    let raw = await readRaw(client);
    let state = parseState(raw);
    // DB 불통 중에 보낸 것을 먼저 적어 넣는다 — 안 그러면 같은 문자를 또 보내고 「정상」 문자가 안 나간다.
    if (unsynced) {
      if (!(Date.parse(state.lastSentAt) >= Date.parse(known.lastSentAt))) {
        const merged = {
          ...known,
          since: state.open ? state.since : known.since,
          sentToday: (state.day === unsynced.day ? Number(state.sentToday) || 0 : 0) + unsynced.count,
        };
        if (!(await swap(client, raw, merged))) return null;
        if (!state.open) record(merged.kind, ms);
        raw = JSON.stringify(merged); state = merged;
      }
      unsynced = null;
    }
    known = state;
    const now = clock.now();
    const d = decide(state, verdict, now);
    if (!d) return null;
    if (d.held) logHeld(d.type, now);
    if (!d.changed) return null;
    if (!(await swap(client, raw, d.next))) return null;   // 다른 프로세스가 먼저 — 다음 표본에서 다시 본다
    known = d.next;
    if (d.opened) record(verdict, ms);
    return d.held ? null : d;
  }

  async function act(verdict, ms) {
    let d;
    try {
      d = await withClient((client) => claim(client, verdict, ms));
      stateFailing = false;
    } catch (e) {
      if (!stateFailing) logger.warn(`[ServerSpeed] 알림 상태를 저장하지 못했습니다: ${safe(e && (e.code || e.message))}`);
      stateFailing = true;
      await sendWithoutStore(verdict, ms);
      return;
    }
    if (!d) return;
    if (await deliver(d.type, ms) !== 'rejected') return;
    // 선점(하루 건수)은 그대로 두고 다시 보낼 시각만 남긴다. 그 사이 상태가 바뀌었으면 버린다.
    const retried = { ...d.next, retry: d.type, retryAt: iso(clock.now() + RETRY_AFTER_MS) };
    try {
      if (await withClient((client) => swap(client, JSON.stringify(d.next), retried))) known = retried;
    } catch (e) {
      logger.warn(`[ServerSpeed] 다시 보낼 시각을 저장하지 못했습니다: ${safe(e && (e.code || e.message))}`);
    }
  }

  async function step() {
    const taken = await sample();
    const now = clock.now();
    hour.push(taken);
    if (now - hourStart >= HOUR_MS) {
      logger.info(`[ServerSpeed] ${statsLine(hour)}`);
      hour = []; hourStart = now;
    }
    if (now - startedAt < WARMUP_MS) return;
    window.push(taken);
    if (window.length > WINDOW_SIZE) window.shift();
    if (window.length < WINDOW_SIZE) return;
    if (!firstWindowLogged) {
      firstWindowLogged = true;
      logger.info(`[ServerSpeed] ${statsLine(window)} — 첫 판정 창`);
    }
    const verdict = judge(window, slowMs);
    if (!verdict) return;
    const ms = reportedMs(window, slowMs);
    if (!sending) {
      if (verdict !== lastQuietVerdict) logger.info(`[ServerSpeed] 판정 ${verdict} — 문자는 보내지 않습니다(운영이 아니거나 받을 번호 없음)`);
      lastQuietVerdict = verdict;
      return;
    }
    await act(verdict, ms);
  }

  async function tick() {
    if (running) return;
    running = true;
    try {
      await step();
    } catch (e) {
      try { logger.warn(`[ServerSpeed] 점검 실패(다음 주기에 다시): ${safe(e && e.message)}`); } catch (_) { /* noop */ }
    } finally {
      running = false;
    }
  }

  return { tick, sending, slowMs };
}

/** 크론에서 한 번 부른다. SLOW_SERVER_WATCH=0 이면 아무것도 만들지 않는다. */
function start(deps = {}) {
  const env = deps.env || process.env;
  const logger = deps.logger || require('../utils/logger').logger;
  if (env.SLOW_SERVER_WATCH === '0') {
    logger.info('[ServerSpeed] 꺼짐(SLOW_SERVER_WATCH=0)');
    return null;
  }
  const watcher = createWatcher(deps);
  const every = deps.setInterval || setInterval;
  const timer = every(() => { void watcher.tick(); }, SAMPLE_EVERY_MS);
  if (timer && timer.unref) timer.unref();
  logger.info(`[ServerSpeed] 감시 시작 — 문자 ${watcher.sending ? '켜짐' : '꺼짐'} · 느림 기준 ${watcher.slowMs}ms`);
  return watcher;
}

module.exports = { start, createWatcher, judge, decide, alertText, koreanMobile, STATE_KEY };
