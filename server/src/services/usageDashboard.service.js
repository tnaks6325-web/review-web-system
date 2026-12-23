'use strict';
/**
 * usageDashboard.service.js — 이용 현황(결정 527 · 사용자 확정 2026-12-23)
 *
 * 「공고가 너무 빨리 끝난다 · 소수가 다 가져가나 · 링크가 퍼졌나」를 보는 조회 전용 화면의 재료.
 *   ★ 읽기만 한다(SELECT 5개). 차단·제한 판정이 아니다 — 묶음은 가족일 수 있다.
 *   ★ 계좌번호는 관리자(admin/master)에게만 내려간다(view 에서 뺀다) — 화면은 직원 모두가 본다.
 *   ★ 화면을 열 때 계산하고 10분 재사용. 실패는 담아 두지 않는다(다음 요청이 다시 계산).
 * 사람 단위: 로그인 = owner_phone8(없으면 phone8) · 묶음 = 같은 계좌(숫자 10~16자리) 또는 같은 주소를 쓴 로그인.
 */
const _pool = () => require('../db/pool');

const TTL_MS = 10 * 60 * 1000;
const DAY = 86400e3, KST = 9 * 3600e3;
const LOOKBACK_DAYS = 100;             // 90일 순위 · 13주 그래프 · 최근 3개월 속도를 모두 덮는다
const BIG_DAY = 90;                    // 하루 참여가 이 이상인 공고 = 대형
const TOP = 50, WEEKS = 13, MONTHS = 6;
const ADDR_MIN = 18, ADDR_GROUP_MAX = 6;   // 짧은 주소·여럿이 쓰는 배송지는 같은 사람의 근거가 못 된다
const SHARE_MIN = 5;
const QUOTA_MIN = 5;
const DIST = [['1건', 1, 1], ['2~4건', 2, 4], ['5~9건', 5, 9], ['10~19건', 10, 19], ['20건 이상', 20, Infinity]];
const ZONES = [['0시에 여는 공고', 0, 60], ['오전 7시쯤 여는 공고', 415, 480], ['낮에 여는 공고', 540, 1080]];

const digits = col => `regexp_replace(COALESCE(${col}, ''), '[^0-9]', '', 'g')`;
const acct = col => `CASE WHEN length(${digits(col)}) BETWEEN 10 AND 16 THEN ${digits(col)} END`;
const addr = col => `CASE WHEN length(COALESCE(${col}, '')) >= ${ADDR_MIN} THEN md5(regexp_replace(${col}, '[[:space:]]+', '', 'g')) END`;
const p8 = col => `right(${digits(col)}, 8)`;

async function _load(db, now) {
  const since = new Date(now - LOOKBACK_DAYS * DAY);
  const q = async (sql, params) => (await db.query(sql, params)).rows;
  // 한 줄로 차례차례 — 접속을 여러 개 잡아 다른 화면을 기다리게 하지 않는다.
  const apps = await q(
    `/* usage_apps */
     SELECT a.campaign_id, a.phone8, COALESCE(NULLIF(a.owner_phone8, ''), a.phone8) AS own, a.applicant_name AS name,
            a.applied_at AS at, c.daily_limit
       FROM campaign_applications a JOIN recruit_campaigns c ON c.id = a.campaign_id
      WHERE a.submitted_at IS NOT NULL AND a.applied_at >= $1`, [since]);
  const plans = await q(
    `/* usage_plans */
     SELECT campaign_id, to_char(plan_date, 'YYYY-MM-DD') AS day, planned_count FROM campaign_daily_plans
      WHERE planned_count IS NOT NULL AND plan_date >= $1::date`, [since]);
  const people = await q(
    `/* usage_people */
     SELECT r.id::text AS id, r.name, r.phone8, r.registered_at AS at, ${acct('r.bank_account')} AS acct, ${addr('r.address')} AS addr
       FROM reviewers r`);
  const subs = await q(
    `/* usage_subs */
     SELECT r.phone8 AS own, ${p8("s.v->>'phone'")} AS phone8, ${acct("s.v->>'bankAccount'")} AS acct, ${addr("s.v->>'address'")} AS addr
       FROM reviewers r, LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.sub_accounts) = 'array' THEN r.sub_accounts ELSE '[]'::jsonb END) AS s(v)`);
  const orders = await q(
    `/* usage_orders */
     SELECT DISTINCT o.owner_reviewer_id::text AS rid, ${p8('o.phone')} AS phone8, ${acct('o.account')} AS acct, ${addr('o.address')} AS addr,
            to_char(o.submitted_at AT TIME ZONE 'Asia/Seoul', 'YYYY-MM') AS month
       FROM order_submissions o WHERE o.deleted_at IS NULL AND o.submitted_at IS NOT NULL`);
  return { apps, plans, people, subs, orders };
}

const _add = (map, k, v) => { let s = map.get(k); if (!s) map.set(k, s = new Set()); s.add(v); };
const _push = (map, k, v) => { const a = map.get(k); if (a) a.push(v); else map.set(k, [v]); };
const _median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const _sum = a => a.reduce((x, y) => x + y, 0);
const _day = ms => Math.floor((ms + KST) / DAY);                                  // 한국 날짜 번호
const _iso = day => new Date(day * DAY).toISOString().slice(0, 10);
const _md = day => _iso(day).slice(5).replace('-', '.');
const _monthOf = ms => new Date(ms + KST).toISOString().slice(0, 7);
function _months(now, n) {
  const d = new Date(now + KST), out = [];
  for (let i = n - 1; i >= 0; i--) out.push(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)).toISOString().slice(0, 7));
  return out;
}

/** 순수 계산 — 시각은 전부 한국 시간. */
function compute(raw, now) {
  const today = _day(now);
  const byId = new Map(), names = new Map(), subOwner = new Map();
  for (const r of raw.people) { byId.set(r.id, r.phone8); if (r.phone8) names.set(r.phone8, r.name || ''); }
  for (const s of raw.subs) if (s.phone8 && s.phone8.length === 8 && !names.has(s.phone8) && !subOwner.has(s.phone8)) subOwner.set(s.phone8, s.own);
  const ownerOf = o => (o.rid && byId.get(o.rid)) || (o.phone8 && o.phone8.length === 8 ? (names.has(o.phone8) ? o.phone8 : subOwner.get(o.phone8) || o.phone8) : null);

  /* ── 같은 계좌 · 같은 주소 묶음 ── */
  const byAcct = new Map(), byAddr = new Map(), firstMonth = new Map(), byMonth = new Map();
  const link = (own, x) => { if (!own) return; if (x.acct) _add(byAcct, x.acct, own); if (x.addr) _add(byAddr, x.addr, own); };
  for (const r of raw.people) link(r.phone8, r);
  for (const s of raw.subs) link(s.own, s);
  for (const o of raw.orders) {
    const own = ownerOf(o); if (!own) continue;
    link(own, o); _add(byMonth, o.month, own);
    const f = firstMonth.get(own); if (!f || o.month < f) firstMonth.set(own, o.month);
  }
  const par = new Map();
  const root = x => { if (!par.has(x)) par.set(x, x); while (par.get(x) !== x) { par.set(x, par.get(par.get(x))); x = par.get(x); } return x; };
  const addrSets = [...byAddr.values()].filter(s => s.size > 1 && s.size <= ADDR_GROUP_MAX), acctSets = [...byAcct.values()].filter(s => s.size > 1);
  for (const s of [...acctSets, ...addrSets]) { const [a, ...rest] = s; for (const b of rest) par.set(root(b), root(a)); }
  const why = new Map();
  for (const s of acctSets) _add(why, root([...s][0]), '같은 계좌');
  for (const s of addrSets) _add(why, root([...s][0]), '같은 주소');

  /* ── 참여(제출까지 끝낸 것만) ── */
  const apps = raw.apps.filter(a => a.own && a.at).map(a => {
    const t = new Date(a.at).getTime();
    if (!names.has(a.own)) names.set(a.own, a.name || '');
    return { c: a.campaign_id, p: a.phone8, own: a.own, t, day: _day(t), limit: a.daily_limit };
  });
  const campDays = new Map();
  for (const a of apps) _push(campDays, a.c + '|' + a.day, a);
  const isBig = a => campDays.get(a.c + '|' + a.day).length >= BIG_DAY;
  const person = own => ({ name: names.get(own) || '이름 없음', tail: String(own).slice(-4) });

  const pack = (days, noBig, grouped) => {
    const key = grouped ? a => root(a.own) : a => a.own;
    const rows = apps.filter(a => a.t >= now - days * DAY && !(noBig && isBig(a)));
    const g = new Map(); for (const a of rows) _push(g, key(a), a);
    const sorted = [...g.entries()].sort((x, y) => y[1].length - x[1].length || (x[0] < y[0] ? -1 : 1));
    const sizes = sorted.map(e => e[1].length);
    const topKeys = new Map(sorted.slice(0, TOP).map(e => [e[0], new Array(WEEKS).fill(0)]));
    for (const a of apps) { const w = topKeys.get(key(a)); const i = Math.floor((today - a.day) / 7); if (w && i >= 0 && i < WEEKS) w[WEEKS - 1 - i]++; }
    const top = sorted.slice(0, TOP).map(([k, list]) => {
      const n = new Map(), camps = new Map();
      for (const a of list) { n.set(a.own, (n.get(a.own) || 0) + 1); _add(camps, a.c, a.p); }
      return {
        members: [...n.entries()].sort((x, y) => y[1] - x[1]).map(([own, c]) => ({ ...person(own), n: c })),
        n: list.length, camps: camps.size, days: new Set(list.map(a => a.day)).size,
        maxIds: Math.max(...[...camps.values()].map(s => s.size)),
        why: n.size > 1 ? [...(why.get(root(k)) || [])].sort().join(' · ') : '',
        last: _md(Math.max(...list.map(a => a.day))), weeks: topKeys.get(k),
      };
    });
    return { n: rows.length, people: g.size, top10: _sum(sizes.slice(0, 10)), top50: _sum(sizes.slice(0, 50)),
      dist: DIST.map(([label, lo, hi]) => { const x = sizes.filter(s => s >= lo && s <= hi); return { label, people: x.length, n: _sum(x) }; }), top };
  };
  const views = {};
  for (const d of [7, 30, 90]) for (const b of [0, 1]) for (const g of [0, 1]) views[`${d}-${b}-${g}`] = pack(d, !!b, !!g);

  /* ── 주별 평일 하루 자리 ── (이번 주는 오늘까지) */
  const monday = today - ((new Date(today * DAY).getUTCDay() + 6) % 7);
  const weeks = [];
  for (let i = WEEKS - 1; i >= 0; i--) {
    const w0 = monday - i * 7, n = Math.min(5, today - w0 + 1); let normal = 0, big = 0;
    for (const list of campDays.values()) if (list[0].day >= w0 && list[0].day < w0 + n) { if (list.length >= BIG_DAY) big += list.length; else normal += list.length; }
    weeks.push({ from: _md(w0), normal: Math.round(normal / n), big: Math.round(big / n) });
  }

  /* ── 자리의 90%가 차는 데 걸린 시간 ── 정원을 다 채운 날만 · 첫 참여부터 */
  const plan = new Map(raw.plans.map(p => [p.campaign_id + '|' + p.day, Number(p.planned_count)]));
  const months3 = _months(now, 3), mins = new Map(), quotas = new Map();
  for (const list of campDays.values()) {
    const a = list[0], planned = plan.get(a.c + '|' + _iso(a.day)), quota = planned === undefined ? Number(a.limit) || 0 : planned;
    if (quota < QUOTA_MIN || list.length < quota) continue;
    const ts = list.map(x => x.t).sort((x, y) => x - y), start = ((ts[0] + KST) % DAY) / 60e3;
    const z = ZONES.find(x => start >= x[1] && start < x[2]); if (!z) continue;
    const k = z[0] + '|' + _monthOf(ts[0]);
    _push(mins, k, (ts[Math.ceil(quota * 0.9) - 1] - ts[0]) / 60e3); _push(quotas, k, quota);
  }
  const speed = { months: months3, rows: ZONES.map(([label]) => ({ label, cells: months3.map(m => {
    const v = mins.get(label + '|' + m) || [];
    return { min: v.length ? Math.round(_median(v)) : null, days: v.length, quota: v.length ? Math.round(_median(quotas.get(label + '|' + m))) : null };
  }) })) };

  /* ── 새로 들어온 사람 ── */
  const joins = _months(now, MONTHS).map(m => {
    const p = [...(byMonth.get(m) || [])];
    return { month: m, joined: raw.people.filter(r => r.at && _monthOf(new Date(r.at).getTime()) === m).length,
      firstPct: p.length ? Math.round(p.filter(x => firstMonth.get(x) === m).length / p.length * 100) : null };
  });

  /* ── 계좌 하나에 로그인 5개 이상 ── */
  const shared = [...byAcct.entries()].filter(e => e[1].size >= SHARE_MIN).map(([account, set]) => {
    const r90 = apps.filter(a => set.has(a.own) && a.t >= now - 90 * DAY), camps = new Map();
    for (const a of r90) _add(camps, a.c, a.p);
    return { account, members: [...set].sort().map(person), n30: r90.filter(a => a.t >= now - 30 * DAY).length, n90: r90.length,
      maxIds: camps.size ? Math.max(...[...camps.values()].map(s => s.size)) : 0 };
  }).sort((x, y) => y.n30 - x.n30 || y.n90 - x.n90 || y.members.length - x.members.length);

  return { asOf: new Date(now).toISOString(), views, weeks, speed, joins, shared };
}

let _cache = null, _inflight = null;
async function _snapshot(db) {
  if (_cache && Date.now() - _cache.at < TTL_MS) return _cache.data;
  if (_inflight) return _inflight;
  const at = Date.now();
  _inflight = _load(db || _pool(), at)
    .then(raw => { const data = compute(raw, at); _cache = { at, data }; return data; })
    .finally(() => { _inflight = null; });
  return _inflight;
}

/** 화면 응답 — 계좌번호는 admin=true 일 때만 들어간다. */
async function view({ admin = false } = {}, db) {
  const d = await _snapshot(db);
  return { ...d, shared: d.shared.map(({ account, ...s }) => (admin ? { ...s, account } : s)) };
}

module.exports = { view, compute, TTL_MS, __reset: () => { _cache = null; _inflight = null; } };
