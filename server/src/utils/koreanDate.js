/**
 * koreanDate.js — 시트에 실제로 쓰이는 한국식 날짜 표기를 'YYYY-MM-DD'로 정규화.
 *
 * 실측(어니스트캄 업무시트 '구매일자' 컬럼): 한 컬럼에 두 형식이 섞여 있다.
 *   '7 / 23 (목)'  — 연도 없음, 슬래시, 공백 포함
 *   '26.7.28(화)'  — 두 자리 연도, 점 구분
 * 그래서 토큰 파싱과 "연도 추론"을 분리한다. 연도 없는 표기의 앵커는 같은 컬럼에서 연도가
 * 확정된 가장 가까운 날짜(없으면 fallbackAnchor)이고, 해는 parseDateColumn 이 이렇게 정한다(결정 563).
 *   ① 6개월 추론(inferYear — 연말연초 12월↔1월 보정)을 먼저 구한다.
 *   ② 칸에 `(목)` 같은 요일이 있으면, 앵커 다음 해 ~ 3년 전 중 그 요일이 맞는 해(앵커에서 11개월 뒤까지)를
 *      찾는다. ★★ 요일이 먼저다 — 6개월 추론만 쓰면 해가 바뀐 뒤 지난해 2~7월이 올해로 읽힌다.
 *   ③ 그런 해가 없거나 ①과 같으면 ①.
 *   ④ 다르면 열 전체의 **같은 달**에서, 해마다 그 해의 요일이 적힌 **서로 다른 날** 수 days(해)를 센다
 *      (같은 날이 여러 줄이어도 1 — 한 날에 반복된 오타가 힘을 얻지 않는다).
 *      a. days(요일 해) ≥ 2 → 요일 해
 *      b. 아니고 days(①의 해) ≥ 1 → ①
 *      c. 아니고 다른 해의 days ≥ 2 → days 가 가장 많은 해(같으면 뒤의 해)
 *      d. 아니면 요일 해.   고른 해에 그 날짜가 없으면(2/29) 요일 해.
 *      ★ 알려진 한계: 그 해의 그 달 날이 **하나뿐인** 칸은 요일이 맞아도 b·c 로 다른 해가 될 수 있고,
 *        같은 잘못된 해를 가리키는 오타가 서로 다른 두 날에 있으면 a 로 믿는다.
 *   ★★ 빈 줄 날짜 맞추기(sheetlessDailyPlan)는 적는 범위(6개월)와 빈 줄을 손대는지·꺼내는 순서에
 *      요일을 뗀 종전 읽기를 **일부러** 쓴다(2/29 · 상품별 일정의 꺼내는 순서 — 결정 563).
 *      또 opts.peers 로 채운 줄만 넘긴다 — 빈 줄에 적고 비운 값이 어느 줄의 해도 바꾸지 않게.
 *
 * ★ 판정 실패는 항상 null(=날짜 아님)로 떨어뜨린다. 캠페인 일정 파생은 이 값이
 *   충분히 모였을 때만 활성화되므로, 못 읽는 표기가 섞여도 오작동이 아니라 미적용이 된다.
 */

/** 요일 괄호·꼬리 시각·한글 년월일을 제거해 숫자 구분자 형태로 정규화 */
function _stripDecor(raw) {
  return String(raw == null ? '' : raw)
    .replace(/\([^)]*\)/g, ' ')                      // (금) (화) 등 요일 괄호
    .replace(/\s*\d{1,2}:\d{2}(?::\d{2})?\s*$/, '')  // 뒤쪽 시각 HH:MM[:SS]
    .replace(/\s*[년월]\s*/g, '.')                    // 2026년 7월 → 2026.7.
    .replace(/\s*일\s*$/, '')                        // …24일 → …24
    .trim();
}

/** 실제 존재하는 날짜인지(2/30 같은 값 차단) */
function isValidYmd(y, m, d) {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function toIso(y, m, d) {
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/**
 * 한 칸을 토큰으로 파싱. 연도를 못 정하면 { y: null, m, d }로 반환(추론은 호출부).
 * 지원: YYYY-M-D / YYYY.M.D / YYYY/M/D, YY.M.D(2000+YY), M/D · M.D(연도 미상),
 *       '2026년 7월 24일', 구글시트 일련번호(40000~60000).
 */
function parseDateToken(raw) {
  const s = _stripDecor(raw);
  if (!s) return null;

  // 순수 숫자 = 구글시트 일련번호만 날짜로 인정(번호 컬럼 값이 날짜로 오인되지 않게 범위 제한)
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (n > 40000 && n < 60000) {
      const dt = new Date(Math.round((n - 25569) * 86400000));
      if (!isNaN(dt.getTime())) {
        return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
      }
    }
    return null;
  }

  const parts = s.split(/\s*[.\-/]\s*/).filter(p => p !== '');
  if (!parts.every(p => /^\d{1,4}$/.test(p))) return null;
  const nums = parts.map(Number);

  if (nums.length === 3) {
    const [a, b, c] = nums;
    const y = a >= 1000 ? a : (a <= 99 ? 2000 + a : null);   // '26.7.28' → 2026
    if (y === null) return null;
    return isValidYmd(y, b, c) ? { y, m: b, d: c } : null;
  }
  if (nums.length === 2) {
    const [m, d] = nums;
    // 연도 미상. 2000년(윤년)으로 월·일 범위만 검증 — 2/29도 살려둔다.
    return isValidYmd(2000, m, d) ? { y: null, m, d } : null;
  }
  return null;
}

/**
 * 연도 미상 토큰의 연도 추론. 앵커와 6개월 넘게 벌어지면 해가 바뀐 것으로 본다.
 * (앵커 1월 · 값 12월 → 전년 / 앵커 12월 · 값 1월 → 익년)
 */
function inferYear(m, d, anchor) {
  if (!anchor || !Number.isInteger(anchor.y)) return null;
  const diff = m - anchor.m;
  let y = anchor.y;
  if (diff > 6) y -= 1;
  else if (diff < -6) y += 1;
  return isValidYmd(y, m, d) ? y : null;
}

const _WEEKDAYS = '일월화수목금토';

/** 칸에 적힌 요일 괄호 `(목)` → 0(일)~6(토). 없으면 -1. */
function _writtenWeekday(raw) {
  const hit = /\(\s*([일월화수목금토])\s*\)/.exec(String(raw == null ? '' : raw));
  return hit ? _WEEKDAYS.indexOf(hit[1]) : -1;
}

/**
 * 그 월·일의 요일이 맞는 해. 앵커 다음 해 ~ 3년 전, 앵커 달에서 11개월 뒤까지만 본다.
 * ★ 이 범위 안에서는 같은 월·일의 요일이 겹치지 않는다(해는 많아야 하나).
 */
function _yearByWeekday(m, d, weekday, anchor) {
  if (weekday < 0 || !anchor || !Number.isInteger(anchor.y)) return null;
  for (let y = anchor.y + 1; y >= anchor.y - 3; y -= 1) {
    if (!isValidYmd(y, m, d)) continue;
    if ((y - anchor.y) * 12 + (m - anchor.m) > 11) continue;
    if (new Date(Date.UTC(y, m - 1, d)).getUTCDay() === weekday) return y;
  }
  return null;
}

/**
 * 요일의 해(byDay)와 6개월 추론 해(near)가 다를 때 고른다(머리말 ④).
 * @param {Map<number, Set<number>>} daysByYear  같은 달에서 해 → 그 해의 요일이 적힌 서로 다른 날(일)
 */
function _settleYear(token, near, byDay, daysByYear) {
  const days = y => (daysByYear.has(y) ? daysByYear.get(y).size : 0);
  if (days(byDay) >= 2) return byDay;
  let year = byDay;
  if (days(near) >= 1) {
    year = near;
  } else {
    let most = 1;   // 2일 이상인 해만 후보
    for (const [other, set] of daysByYear) {
      if (other === byDay || set.size < 2) continue;
      if (set.size > most || (set.size === most && other > year)) { year = other; most = set.size; }
    }
  }
  return isValidYmd(year, token.m, token.d) ? year : byDay;
}

/**
 * 한 컬럼(열) 전체를 정규화한다.
 *   1패스: 연도가 확정된 토큰을 앵커로 수집
 *   2패스: 연도 미상 토큰마다 "인덱스상 가장 가까운 앵커"로 6개월 추론 해와 요일 해를 구한다
 *   3패스: 둘이 다르면 같은 달의 서로 다른 날 수로 정한다(위 머리말 ④ · _settleYear)
 * 앵커가 하나도 없으면 opts.fallbackAnchor({y,m})로 추론한다(없으면 전부 null).
 *
 * @param {string[]} values  열의 셀 값들(빈 칸 포함, 순서 유지)
 * @param {{fallbackAnchor?:{y:number,m:number}, peers?:boolean[]}} [opts]
 *   peers = 다른 줄의 해를 정할 때 볼 줄(앵커·날 수). 빼면 전부. 빠진 줄도 **자기 값**은 읽고 센다.
 * @returns {(string|null)[]} 같은 길이의 'YYYY-MM-DD' | null 배열
 */
function parseDateColumn(values, opts = {}) {
  const toks = (values || []).map(parseDateToken);
  const isPeer = i => !opts.peers || !!opts.peers[i];
  const anchors = [];
  toks.forEach((t, i) => { if (t && t.y != null && isPeer(i)) anchors.push({ i, y: t.y, m: t.m }); });

  const guesses = toks.map((t, i) => {
    if (!t || t.y != null) return null;
    let best = null;
    let bestDist = Infinity;
    for (const a of anchors) {
      const dist = Math.abs(a.i - i);
      if (dist < bestDist) { bestDist = dist; best = a; }
    }
    if (!best) best = opts.fallbackAnchor || null;
    if (!best) return null;
    return { near: inferYear(t.m, t.d, best), byDay: _yearByWeekday(t.m, t.d, _writtenWeekday(values[i]), best) };
  });

  const dayMap = new Map();   // 월 → (요일이 가리키는 해 → 서로 다른 날)
  guesses.forEach((g, i) => {
    if (!g || g.byDay == null || !isPeer(i)) return;
    const { m, d } = toks[i];
    if (!dayMap.has(m)) dayMap.set(m, new Map());
    const byYear = dayMap.get(m);
    if (!byYear.has(g.byDay)) byYear.set(g.byDay, new Set());
    byYear.get(g.byDay).add(d);
  });

  return toks.map((t, i) => {
    if (!t) return null;
    if (t.y != null) return toIso(t.y, t.m, t.d);
    const g = guesses[i];
    if (!g) return null;
    if (g.byDay == null || g.byDay === g.near) return g.near ? toIso(g.near, t.m, t.d) : null;
    let byYear = dayMap.get(t.m);
    if (!isPeer(i)) {   // peers 에서 빠진 줄은 자기 날만 더해 센다
      byYear = new Map(byYear);
      byYear.set(g.byDay, new Set(byYear.get(g.byDay)).add(t.d));
    }
    const y = _settleYear(t, g.near, g.byDay, byYear);
    return y ? toIso(y, t.m, t.d) : null;
  });
}

module.exports = { parseDateToken, parseDateColumn, inferYear, isValidYmd, toIso };
