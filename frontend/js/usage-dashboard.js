/* usage-dashboard.js — 이용 현황(결정 527 · 사용자 확정 2026-12-23) · 조회 전용
   ★ 계산은 전부 서버(usageDashboard.service) — 화면은 고른 조건의 묶음을 꺼내 그리기만 한다.
   ★ 이름은 리뷰어가 적은 문자열이다: 항상 esc · onclick 에는 줄 번호만 넘긴다.
   ★ workdesk 의 api·esc·STATE·switchView 를 **부를 때** 쓴다(이 파일은 본문 스크립트보다 먼저 읽힌다). */
let _udSeq = 0;
const _udAdmin = () => STATE.role === 'admin' || STATE.role === 'master';
const _udN = n => Number(n || 0).toLocaleString('ko-KR');
const _udPct = (a, b) => b ? Math.round(a / b * 100) + '%' : '0%';
const _udMin = m => m == null ? '없음' : m < 60 ? m + '분' : Math.floor(m / 60) + '시간' + (m % 60 ? ' ' + m % 60 + '분' : '');
const _udMonth = m => Number(String(m).slice(5)) + '월';
const _udAsOf = iso => { const p = new Date(new Date(iso).getTime() + 9 * 3600e3).toISOString(); return p.slice(2, 10).replace(/-/g, '.') + ' ' + p.slice(11, 16); };
const _udOpt = () => STATE.udOpt || (STATE.udOpt = { days: 30, group: true, noBig: false });
const _udView = () => { const o = _udOpt(); return STATE.ud.views[`${o.days}-${o.noBig ? 1 : 0}-${o.group ? 1 : 0}`]; };

async function renderUsageView() {
  const seq = ++_udSeq, root = document.getElementById('viewroot');
  root.innerHTML = '<div class="ovwrap ud"><div id="udBody"><div class="empty">불러오는 중…</div></div></div>';
  let r; try { r = await api('/api/trackb/usage-dashboard'); } catch (_) { r = null; }
  const b = document.getElementById('udBody');
  if (seq !== _udSeq || !b) return;                 // 그 사이 다른 메뉴로 갔거나 다시 열었다
  if (!r || !r.ok || !r.views) { b.innerHTML = _wdLoadFailHtml('이용 현황을 불러오지 못했습니다.', 'renderUsageView()'); return; }
  STATE.ud = r;
  b.innerHTML = _udFrame(r);
  const ch = b.querySelector && b.querySelector('.ud-chart'); if (ch) ch.scrollLeft = ch.scrollWidth;   // 휴대폰: 최근 주가 먼저 보이게
  _udDraw();
}

function _udFrame(d) {
  const o = _udOpt(), ck = v => v ? ' checked' : '', last = d.speed.months[d.speed.months.length - 1];
  return `<div class="ud-bar"><h1>이용 현황</h1>
    <div class="ud-seg" id="udDays">${[7, 30, 90].map(n => `<button type="button" data-d="${n}" class="${n === o.days ? 'on' : ''}" aria-pressed="${n === o.days}" onclick="_udDays(${n})">${n}일</button>`).join('')}</div>
    <label class="ud-ck"><input type="checkbox"${ck(o.group)} onchange="_udSet('group',this.checked)">같은 계좌·주소는 한 묶음으로</label>
    <label class="ud-ck"><input type="checkbox"${ck(o.noBig)} onchange="_udSet('noBig',this.checked)">하루 90건 이상 대형 공고 빼기</label>
    <span class="ud-asof">${_udAsOf(d.asOf)} 기준</span></div>
  <div class="ud-card ud-kpi" id="udKpi"></div>
  <div class="ud-grid"><section class="ud-card"><div class="ud-hd"><h2>하루에 채워진 자리</h2><span>주별 평일 평균 · 기간 선택과 무관</span></div>
    <div class="ud-lg"><span><i></i>일반 공고</span><span><i class="big"></i>대형 공고</span></div><div class="ud-chart">${_udWeeks(d.weeks)}</div></section>
  <section class="ud-card"><div class="ud-hd"><h2>자리의 90%가 차는 데 걸린 시간</h2><span>정원을 다 채운 날의 중앙값</span></div>
    <div class="ud-scroll"><table class="ud-t"><thead><tr><th>공고</th>${d.speed.months.map(m => `<th class="r">${_udMonth(m)}</th>`).join('')}<th class="r">${_udMonth(last)} 하루 정원</th></tr></thead>
    <tbody>${d.speed.rows.map(s => { const q = s.cells[s.cells.length - 1].quota;
      return `<tr><td>${esc(s.label)}</td>${s.cells.map(c => `<td class="r${c.days < 5 ? ' g' : ' b'}" title="${c.days}일 기준">${_udMin(c.min)}</td>`).join('')}<td class="r">${q == null ? '없음' : _udN(q) + '명'}</td></tr>`; }).join('')}</tbody></table></div>
    <div class="ud-note">첫 참여 시각부터 잽니다. 5일 미만인 칸은 사례가 적어 흐리게 표시합니다.</div></section></div>
  <div class="ud-grid"><section class="ud-card"><div class="ud-hd"><h2>많이 참여한 순서</h2><span>상위 50 · 줄을 누르면 자세히</span></div>
    <div class="ud-scroll ud-people"><table class="ud-t"><thead><tr><th>순위</th><th>이름</th><th class="r">참여</th><th class="r">비중</th><th class="r">공고</th><th class="r">활동일</th><th class="r">한 공고 최다 명의</th><th>묶은 이유</th><th>마지막</th></tr></thead><tbody id="udTop"></tbody></table></div></section>
  <div class="ud-col"><section class="ud-card"><div class="ud-hd"><h2>몇 건씩 하나</h2><span>막대는 전체 참여에서 차지하는 비중</span></div><div class="ud-dist" id="udDist"></div></section>
    <section class="ud-card"><div class="ud-hd"><h2>새로 들어온 사람</h2><span>급증하면 링크가 퍼졌는지 의심</span></div>
    <div class="ud-scroll"><table class="ud-t"><thead><tr><th>월</th><th class="r">새 가입</th><th class="r">참여자 중 처음 온 사람</th></tr></thead>
    <tbody>${d.joins.map(j => `<tr><td>${_udMonth(j.month)}</td><td class="r b">${_udN(j.joined)}명</td><td class="r">${j.firstPct == null ? '없음' : j.firstPct + '%'}</td></tr>`).join('')}</tbody></table></div></section></div></div>
  ${_udShared(d.shared)}`;
}

function _udWeeks(w) {
  const max = Math.max(1, ...w.map(x => x.normal + x.big)), step = 620 / w.length;
  return `<svg viewBox="0 0 620 178" role="img" aria-label="주별 평일 하루 자리: ${w.map(x => x.from + ' ' + (x.normal + x.big) + '건').join(', ')}">${w.map((x, i) => {
    const X = i * step + 4, a = x.normal / max * 130, g = x.big / max * 130;
    return `<rect class="n" x="${X}" y="${154 - a}" width="34" height="${a}"/><rect class="big" x="${X}" y="${154 - a - g}" width="34" height="${g}"/><text class="v" x="${X + 17}" y="${148 - a - g}">${x.normal + x.big}</text><text x="${X + 17}" y="171">${x.from}</text>`;
  }).join('')}<line x1="0" x2="620" y1="154.5" y2="154.5"/></svg>`;
}

function _udShared(list) {
  const admin = _udAdmin();
  return `<section class="ud-card"><div class="ud-hd"><h2>계좌 하나에 로그인 5개 이상</h2><span>${list.length}개 · 최근 30일에 참여한 계좌 ${list.filter(s => s.n30).length}개</span></div>
    ${list.length ? `<div class="ud-scroll ud-share"><table class="ud-t"><thead><tr><th>로그인 수</th><th>이름</th><th class="r">최근 30일</th><th class="r">최근 90일</th><th class="r">한 공고 최다 명의</th>${admin ? '<th></th>' : ''}</tr></thead><tbody>${list.map((s, i) => {
      const nm = esc(s.members.map(m => m.name).join(', '));
      return `<tr><td>${s.members.length}개</td><td class="nm wide" title="${nm}">${nm}</td><td class="r b">${_udN(s.n30)}</td><td class="r">${_udN(s.n90)}</td><td class="r">${s.maxIds || '없음'}</td>${admin ? `<td class="r"><button type="button" class="ud-b" onclick="_udAccount(${i})">계좌 확인</button></td>` : ''}</tr>`; }).join('')}</tbody></table></div>` : '<div class="empty">해당하는 계좌가 없습니다</div>'}
    <div class="ud-note">가족일 수 있어 부정 참여로 확정한 목록이 아닙니다. 자동으로 차단하지 않습니다.</div></section>`;
}

function _udDraw() {
  const v = _udView(), o = _udOpt(), unit = o.group ? '묶음' : '명', w = STATE.ud.weeks, now = w[w.length - 1], prev = w[w.length - 2];
  document.getElementById('udKpi').innerHTML = [
    ['참여 완료', _udN(v.n) + '건', `최근 ${o.days}일`],
    ['참여한 사람', _udN(v.people) + unit, `평균 ${v.people ? (v.n / v.people).toFixed(1) : 0}건`],
    ['상위 10 비중', _udPct(v.top10, v.n), _udN(v.top10) + '건'],
    ['상위 50 비중', _udPct(v.top50, v.n), _udN(v.top50) + '건'],
    ['이번 주 평일 하루 자리', _udN(now.normal + now.big) + '건', `지난주 ${_udN(prev.normal + prev.big)}건`],
  ].map(x => `<div><small>${x[0]}</small><b>${x[1]}</b><i>${x[2]}</i></div>`).join('');
  document.getElementById('udDist').innerHTML = v.dist.map(x => `<div class="ud-dr"><span>${x.label}</span><div class="t"><div style="width:${v.n ? x.n / v.n * 100 : 0}%"></div></div><span><b>${_udN(x.people)}${unit}</b> · ${_udPct(x.n, v.n)}</span></div>`).join('');
  document.getElementById('udTop').innerHTML = v.top.map((t, i) => {
    const many = t.members.length > 1;
    return `<tr class="ud-row" tabindex="0" aria-expanded="false" onclick="_udToggle(${i},this)" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();_udToggle(${i},this)}"><td class="g">${i + 1}</td><td class="nm" title="${esc(t.members.map(m => `${m.name} ${m.n}건`).join(', '))}">${t.members.map(m => esc(m.name) + (many ? `<em>${m.n}</em>` : '')).join(', ')}</td><td class="r b">${_udN(t.n)}</td><td class="r g">${(t.n / v.n * 100).toFixed(1)}%</td><td class="r">${t.camps}</td><td class="r">${t.days}</td><td class="r">${t.maxIds}</td><td class="g">${t.why || '혼자'}</td><td class="g">${t.last}</td></tr>`;
  }).join('') || '<tr><td colspan="9" class="empty">이 기간에 끝낸 참여가 없습니다</td></tr>';
}

function _udToggle(i, row) {
  const open = row.getAttribute('aria-expanded') === 'true', body = row.parentElement;
  body.querySelectorAll('.ud-det').forEach(x => x.remove());
  body.querySelectorAll('.ud-row').forEach(x => x.setAttribute('aria-expanded', 'false'));
  if (open) return;
  row.setAttribute('aria-expanded', 'true');
  const t = _udView().top[i], max = Math.max(1, ...t.weeks);
  row.insertAdjacentHTML('afterend', `<tr class="ud-det"><td colspan="9"><div class="in"><div><p>최근 13주 참여 (가장 많은 주 ${Math.max(...t.weeks)}건)</p><svg viewBox="0 0 260 56" aria-hidden="true">${t.weeks.map((n, j) => { const h = Math.max(n / max * 54, 1); return `<rect class="${n ? 'n' : 'z'}" x="${j * 20}" y="${56 - h}" width="15" height="${h}" rx="2"/>`; }).join('')}</svg></div>
    <div><p>로그인별 · 전화번호 끝 4자리</p>${t.members.map((m, j) => `<div class="m"><span>${esc(m.name)} ${esc(m.tail)}</span><b>${_udN(m.n)}건</b>${_udAdmin() ? `<button type="button" class="ud-b" onclick="_udReviewer(${i},${j})">명단에서 보기</button>` : ''}</div>`).join('')}</div></div></td></tr>`);
}

function _udDays(n) {
  _udOpt().days = n;
  document.querySelectorAll('#udDays button').forEach(b => { const on = Number(b.dataset.d) === n; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
  _udDraw();
}
function _udSet(key, on) { _udOpt()[key] = on; _udDraw(); }
/* 아래 둘은 관리자만 — 등록리뷰어DB·계좌 차단 창이 관리자 전용이다(서버도 같은 권한) */
function _udAccount(i) { const s = STATE.ud.shared[i]; if (s && s.account) _abOpen(s.account); }
function _udReviewer(i, j) {
  const m = _udView().top[i].members[j]; if (!m) return;
  Object.assign(STATE, { rvq: m.name, rvStatus: '', rvFlag: '', rvIm: '', rvOffset: 0 });
  switchView('reviewers');
}
