/* ══════════════════════════════════════════════════════════════
   인기상품 + 일반상품 함께 신청 — 공고 화면(campaign.html) 쪽 (결정 548)

   · 서버가 pairAvailable:true 를 준 인기 공고에서만 켜진다. 없으면(옛 서버·스위치 꺼짐) 모든 함수가 false/무동작 = 종전 화면 그대로.
   · 판정은 전부 서버가 한다(고를 수 있는 상품·자리·금액·짝 상태). 여기는 받은 값을 그리기만 한다. 모르는 금액은 지어내지 않는다.
   · campaign.html 의 전역(_camp·getSession·_campFetch·_sheetOpen…)을 그대로 쓴다 — 사본을 만들지 않는다.
   · V = 지금 보는 참여의 짝 상태(work-detail 의 pair) · 짝이 아니면 null
   ══════════════════════════════════════════════════════════════ */
(function (root) {
  'use strict';
  const el = id => document.getElementById(id);
  const esc = v => _escAttr(String(v == null ? '' : v));
  const won = n => Number(n).toLocaleString('ko-KR') + '원';
  const url = id => 'campaign.html?id=' + encodeURIComponent(id);
  const api = p => API_BASE_URL + '/api/campaign/' + p;
  const now = () => CampCards.serverNow();
  let V = null;

  /* ── 글자 도우미 ── */
  function short(n) {
    const full = String(n || '').trim();
    const s = full.replace(/\s*\d+(\.\d+)?\s*(ml|l|g|kg|개|병|매|입)(?![a-z가-힣]).*$/i, '').trim() || full;
    return s.length > 16 ? s.slice(0, 15).trim() + '…' : s;
  }
  function josa(w, a, b) {   // 받침이 있으면 a, 없으면 b. 한글로 끝나지 않으면 둘 다 적는다
    const c = String(w).charCodeAt(String(w).length - 1);
    if (!(c >= 0xAC00 && c <= 0xD7A3)) return w + a + '(' + b + ')';
    return w + ((c - 0xAC00) % 28 ? a : b);
  }
  function until(iso) { const t = Date.parse(iso || ''); if (!isFinite(t)) return ''; const d = new Date(t + 9 * 36e5); return (d.getUTCMonth() + 1) + '/' + d.getUTCDate() + ' ' + CampCards._fmtHM(iso); }

  /* ── 짝 기억(이 기기) — 1번을 낸 뒤 1번 공고를 다시 열어도 2번으로 이어 갈 길 ── */
  const memoKey = id => 'camp_pair_' + id;
  function memo() {
    try { const m = JSON.parse(localStorage.getItem(memoKey(CAMP_ID)) || 'null');
      if (m && m.popularId && Date.parse(m.expiresAt) > now()) return m;
      if (m) localStorage.removeItem(memoKey(CAMP_ID));
    } catch (_) {}
    return null;
  }
  function memoSet(id, m) { try { m ? localStorage.setItem(memoKey(id), JSON.stringify(m)) : localStorage.removeItem(memoKey(id)); } catch (_) {} }
  /** 다른 공고의 자리를 이 기기에 적거나 지운다(그 공고를 열면 이어서 뜬다) — 모양은 campaign.html setHold 와 같다 */
  function putHold(campId, h) {
    const k = 'camp_holds_' + campId; let m = {};
    try { m = JSON.parse(localStorage.getItem(k) || '{}') || {}; } catch (_) {}
    m[h.phone8] = h;
    try { localStorage.setItem(k, JSON.stringify(m)); localStorage.setItem('camp_active_' + campId, h.phone8); } catch (_) {}
  }
  function dropHold(campId, p8) {   // 살아 있는 자리였다면 그 공고를 열 때 서버에서 다시 받는다(recoverActiveHolds)
    const k = 'camp_holds_' + campId;
    if (!p8) return;
    try { const m = JSON.parse(localStorage.getItem(k) || '{}') || {}; delete m[p8]; Object.keys(m).length ? localStorage.setItem(k, JSON.stringify(m)) : localStorage.removeItem(k); } catch (_) {}
  }

  const isN = () => !!V && V.role === 'normal';
  const isP = () => !!V && V.role === 'popular';
  const active = () => !!V && (V.stage === 'normal' || V.stage === 'popular');
  /** 참여권이 있는 명의가 하나도 없음이 확인됐거나 로그인 전일 때만(모르면 종전 화면 — 참여권 있는 사람에게 잘못 안내하지 않는다) */
  const mode = () => !PREVIEW && !!(_camp && _camp.is_popular === true && _camp.pairAvailable === true) && (!getSession() || _popLockable());

  /* ── 1. 참여 전 ── */
  function notice(box) {
    if (!box || !mode()) return false;
    box.innerHTML = '<div class="wd-tt">인기 상품 — 일반상품과 함께 신청해요</div>' +
      '<ol class="pair-steps"><li>일반상품 하나를 고르면 두 자리를 같이 잡아 드려요.</li>' +
      '<li>' + holdTtlText() + ' 안에 일반상품을 먼저 사고 구매양식을 제출해요.</li>' +
      '<li>이어서 이 인기상품을 사고 구매양식을 제출하면 끝이에요.</li></ol>';
    return true;
  }
  /** [참여하기] 글자 — 마감 등 다른 이유로 잠겨 있으면 그 문구를 둔다. true = 종전 참여권 잠금을 하지 않는다 */
  function preButton(jb) {
    if (!jb || !mode()) return false;
    if (jb.disabled) return true;
    jb.textContent = '일반상품과 함께 신청하기';
    if (el('preNotice')) el('preNotice').textContent = '시간이 지나면 제출하지 않은 상품의 자리만 취소돼요.\n두 상품 모두 직접 구매(선결제)한 뒤 환급받는 방식이에요.';
    return true;
  }
  /** 1번을 낸 뒤 이 공고를 다시 보고 있을 때 — 아직 잡혀 있는 2번으로 가는 칸 */
  function resume(before) {
    const old = el('pairResume'); if (old) old.remove();
    const m = PREVIEW ? null : memo();
    if (!m || !m.done || !before || !before.parentNode) return;
    const d = document.createElement('div'); d.id = 'pairResume'; d.className = 'cardbx';
    d.innerHTML = '<div class="t">' + esc(short(m.popularName)) + ' 자리가 아직 잡혀 있어요</div><div class="s">' + CampCards._fmtHM(m.expiresAt) + '까지 구매하고 제출해 주세요.</div><button type="button" class="btn">이어서 구매하기</button>';
    d.querySelector('button').onclick = () => { location.href = url(m.popularId); };
    before.parentNode.insertBefore(d, before);
  }
  /** [참여하기]를 눌렀을 때. true = 함께 신청 창을 열었다(종전 길로 가지 않는다) */
  async function join() {
    if (PREVIEW || !(_camp && _camp.is_popular === true && _camp.pairAvailable === true) || !getSession()) return false;
    await loadPopCredit();
    if (!mode()) return false;
    await open();
    return true;
  }

  /* ── 2. 고르기 · 확인 창 ── */
  let D = null, sel = '', optN = '', optP = '', who = '', agree = false, busy = false;
  const sheet = () => el('pairSheet').querySelector('.sheet');
  const item = () => D.items.find(x => x.id === sel);
  function hide() { if (!busy) _sheetClose('pairSheet'); }
  function mount() {
    if (el('pairSheet')) return;
    const w = document.createElement('div');
    w.className = 'sheet-ovl'; w.id = 'pairSheet';
    w.innerHTML = '<div class="sheet" role="dialog" aria-modal="true" aria-labelledby="pairTitle"></div>';
    w.addEventListener('click', e => { if (e.target === w) hide(); });
    document.body.appendChild(w);
  }
  async function load() {
    try {
      const r = await _campFetch(api('pair/options?popularId=' + encodeURIComponent(CAMP_ID)), { headers: _getAuthHeaders(), cache: 'no-store' });
      if (r.ok && r.j && r.j.ok) return r.j;
      toast(_campTempFail(r) ? _CAMP_MSG_SERVER : _rvFail('', r.j, '일반상품을 불러오지 못했어요'), true);
    } catch (e) { toast(_campErrText(e), true); }
    return null;
  }
  async function open() {
    const jb = el('joinBtn'), txt = jb && jb.textContent;
    if (jb) { jb.disabled = true; jb.textContent = '일반상품을 불러오는 중이에요…'; }
    try {
      await loadSubs();
      if (_subsLoadError) { toast('명의 정보를 불러오지 못했습니다. 잠시 후 다시 시도해주세요', true); return; }
      const d = await load(); if (!d) return;
      if (!d.available) { toast('지금은 함께 신청할 수 없어요. 일반상품을 먼저 참여해 주세요'); openPopGate(); return; }
      D = d; sel = ''; optN = ''; agree = false; busy = false;
      optP = D.popular.options.length === 1 ? D.popular.options[0].key : '';
      const ok = accounts().find(a => !a.why); who = ok ? ok.p8 : _p8(getSession().phone8);
      mount(); drawPick(); _sheetOpen('pairSheet'); sheet().scrollTop = 0;
    } finally { if (jb) { jb.disabled = false; jb.textContent = txt; } }
  }
  /** 명의 목록 — 상태는 종전 명의 창과 같은 함수(_acctRows)에서. 참여권 0 은 여기서는 막는 이유가 아니다 */
  function accounts(n) {
    return _acctRows().map(r => ({ p8: r.phone8, name: r.name, phone: r.phone, isSub: r.type === 'sub',
      why: !(r.state === 'ok' || r.state === 'verify' || r.state === 'nocredit') ? _acctStateText(r)
        : (n && (n.lockedAccounts || []).includes(r.phone8)) ? '이 일반상품은 이미 참여했어요' : '' }));
  }
  const amountOf = (x, key) => { const v = x.options.length ? (x.options.find(o => o.key === key) || {}).amount : x.amount; return v > 0 ? Number(v) : null; };
  function rangeText(x) {
    const a = Number(x.amountMin), b = Number(x.amountMax);
    if (x.options.length && a > 0 && b > 0) return a === b ? won(a) : won(a) + '~' + won(b);
    return x.amount > 0 ? won(x.amount) : '';
  }
  function drawPick() {
    const rows = D.items.map(x => {
      const why = accounts(x).some(a => !a.why) ? '' : '이미 참여했어요';
      return '<button type="button" role="radio" aria-checked="' + (x.id === sel) + '" class="optrow' + (x.id === sel ? ' sel' : '') + (why ? ' dis' : '') + '" data-id="' + esc(x.id) + '"' + (why ? ' disabled' : '') + '><span class="radio"></span><span class="oi"><span class="nm">' + esc(x.name) + '</span><span class="sub">' +
        esc([x.channel, rangeText(x), x.reviewFee > 0 ? '리뷰비 ' + won(x.reviewFee) : ''].filter(Boolean).join(' · ')) + '</span></span>' +
        (why || x.left != null ? '<span class="obadge ' + (why ? 'soldout' : 'cur') + '">' + esc(why || '남은 자리 ' + x.left) + '</span>' : '') + '</button>';
    }).join('');
    sheet().innerHTML = '<h3 id="pairTitle">함께 살 일반상품을 골라 주세요</h3><p>고른 상품과 <b>' + esc(short(D.popular.name)) + '</b> 자리를 같이 잡아요.</p>' +
      (rows ? '<div role="radiogroup" aria-labelledby="pairTitle">' + rows + '</div>' : '<div class="pair-empty">지금 함께 신청할 수 있는 일반상품이 없어요.<br>일반 모집이 열리면 다시 와 주세요.</div>') +
      (rows ? '<button type="button" class="btn" id="pairNext"' + (sel ? '' : ' disabled') + '>다음</button>' : '') + '<button type="button" class="btn ghost" id="pairClose">취소</button>';
    sheet().querySelectorAll('.optrow').forEach(b => { b.onclick = () => {
      if (sel !== b.dataset.id) optN = '';
      sel = b.dataset.id;
      const x = item(); if (x.options.length === 1) optN = x.options[0].key;
      drawPick(); const f = sheet().querySelector('.optrow.sel'); if (f) f.focus({ preventScroll: true });
    }; });
    if (el('pairNext')) el('pairNext').onclick = () => { drawConfirm(); sheet().scrollTop = 0; };
    el('pairClose').onclick = hide;
  }
  /** @param err {html, go?, goText?} — go 가 있으면 [두 자리 함께 잡기] 대신 그 다음 행동 단추 */
  function drawConfirm(err) {
    const n = item(), P = D.popular, accs = accounts(n);
    if (!accs.some(a => a.p8 === who && !a.why)) { const f = accs.find(a => !a.why); if (f) who = f.p8; }
    const optSel = (id, x, cur) => !x.options.length ? '' : '<select id="' + id + '" aria-label="' + esc(x.name) + ' 옵션"><option value="">옵션을 골라 주세요</option>' +
      x.options.map(o => '<option value="' + esc(o.key) + '"' + (o.key === cur ? ' selected' : '') + '>' + esc(o.key) + (o.amount > 0 ? ' · ' + won(o.amount) : '') + '</option>').join('') + '</select>';
    const row = (o, x, id, cur) => '<div class="pair-item"><div class="o">' + o + '</div><div class="r"><span class="nm">' + esc(x.name) + '</span><span class="am" id="' + id + 'Am"></span></div>' + optSel(id, x, cur) + '</div>';
    sheet().innerHTML = '<h3 id="pairTitle">두 상품을 함께 신청할까요?</h3><p>신청하면 두 자리를 같이 잡고, 그때부터 ' + esc(D.ttlMin) + '분이 흘러요.</p>' +
      row('1. 먼저 구매', n, 'pairOptN', optN) + row('2. 1번을 제출한 뒤 구매', P, 'pairOptP', optP) +
      '<div class="pair-line" id="pairSum"></div>' +
      '<label class="pair-line pair-who">참여 명의 <select id="pairWho">' + accs.map(a => '<option value="' + esc(a.p8) + '"' + (a.p8 === who ? ' selected' : '') + (a.why ? ' disabled' : '') + '>' + esc(a.name) + (a.isSub ? ' (타계정)' : ' (본계정)') + (a.why ? ' · ' + esc(a.why) : '') + '</option>').join('') + '</select></label>' +
      '<button type="button" role="checkbox" aria-checked="' + agree + '" id="pairAgree" class="optrow' + (agree ? ' sel' : '') + '"><span class="chk"></span><span class="oi"><span class="nm">' + esc(D.ttlMin) + '분 안에 두 상품을 모두 구매하고 제출할게요</span></span></button>' +
      (err ? '<div class="li-msg" id="pairErr" role="alert">' + err.html + '</div>' : '') +
      '<button type="button" class="btn" id="pairGo"></button><button type="button" class="btn ghost" id="pairBack"></button>';
    const go = el('pairGo'), back = el('pairBack'), swap = !!(err && err.go);
    const sync = () => {
      const a = amountOf(n, optN), b = amountOf(P, optP), need = (n.options.length && !optN) || (P.options.length && !optP);
      el('pairOptNAm').textContent = a ? won(a) : ''; el('pairOptPAm').textContent = b ? won(b) : '';
      el('pairSum').innerHTML = a && b ? '두 상품 결제금액 <b>' + won(a + b) + '</b>' : '두 상품 결제금액 <span class="hint">' + (need ? '옵션을 고르면 보여요' : '신청하면 보여요') + '</span>';
      if (swap) return;
      const nobody = !accs.some(x => x.p8 === who && !x.why);
      go.disabled = busy || !!need || !agree || nobody;
      go.textContent = busy ? '자리를 잡는 중이에요…' : need ? '옵션을 먼저 골라 주세요' : '두 자리 함께 잡기';
      back.disabled = busy;
    };
    if (el('pairOptN')) el('pairOptN').onchange = e => { optN = e.target.value; sync(); };
    if (el('pairOptP')) el('pairOptP').onchange = e => { optP = e.target.value; sync(); };
    el('pairWho').onchange = e => { who = e.target.value; sync(); };
    el('pairAgree').onclick = () => { if (busy) return; agree = !agree; el('pairAgree').classList.toggle('sel', agree); el('pairAgree').setAttribute('aria-checked', String(agree)); sync(); };
    go.onclick = swap ? err.go : submit;
    if (swap) go.textContent = err.goText;
    back.textContent = swap ? '닫기' : '일반상품 다시 고르기';
    back.onclick = swap ? hide : () => { if (!busy) drawPick(); };
    sync();
    if (err) el('pairErr').scrollIntoView({ block: 'nearest' });
  }
  /** 응답만 못 받았을 수 있다 — 1번 공고에 내 자리가 잡혔는지 한 번 묻는다(다시 보내지 않는다 · 결정 397 과 같은 길) */
  async function recovered() {
    try {
      const r = await _campFetch(api(encodeURIComponent(sel) + '/my-active-holds'), { headers: _getAuthHeaders(), cache: 'no-store' }, { timeoutMs: 10000 });
      return !!(r.ok && r.j && r.j.ok && (r.j.holds || []).some(h => _p8(h.phone8) === who));
    } catch (_) { return false; }
  }
  const FULL = ['daily_done', 'soft_full', 'closed', 'cutoff', 'archived', 'campaign_paused', 'closing', 'not_open', 'option_soldout', 'option_today_done', 'option_unavailable', 'option_paused', 'option_waiting', 'option_invalid'];
  async function submit() {
    if (busy) return;
    const s = getSession(); if (!s) { hide(); return needLogin(onJoin); }
    const a = accounts(item()).find(x => x.p8 === who); if (!a || a.why) return;
    busy = true; drawConfirm();
    const body = { popularId: CAMP_ID, normalId: sel, name: s.name, phone: s.phone8 };
    if (optN) body.optionKey = optN;
    if (optP) body.popularOptionKey = optP;
    if (a.isSub) { body.subName = a.name; body.subPhone = a.phone; }
    let r = null, why = '';
    try {
      r = await _campFetch(api('pair/apply'), { method: 'POST', headers: { 'Content-Type': 'application/json', ..._getAuthHeaders() }, body: JSON.stringify(body) });
      if (_campTempFail(r)) why = _CAMP_MSG_SERVER;
    } catch (e) { why = _campErrText(e); }
    if (why) {
      const got = await recovered(); busy = false;
      if (got) { _sheetLeave(url(sel)); return; }
      return drawConfirm({ html: esc(why) });
    }
    busy = false;
    const j = r.j;
    if (!r.ok || !j.ok) return refused(j);
    const mk = x => ({ applicationId: x.applicationId, holdToken: x.holdToken, phone8: x.phone8, expiresAt: x.expiresAt || j.expiresAt, optionKey: x.optionKey || '',
      name: (x.participant && x.participant.name) || a.name, isSub: a.isSub, ownerPhone8: x.ownerPhone8 || s.phone8, startsAt: null, chainState: null });
    putHold(sel, mk(j.normal)); putHold(CAMP_ID, mk(j.popular));
    memoSet(sel, { popularId: CAMP_ID, popularName: D.popular.name, p8: j.normal.phone8, expiresAt: j.expiresAt });
    _sheetLeave(url(sel));
  }
  /** 거절 = 두 자리 모두 안 잡힘. 어느 쪽 때문인지와 다음 할 일을 말한다 */
  function refused(j) {
    const n = item(), nn = esc(short(n.name)), pn = esc(short(D.popular.name)), none = '<br>두 상품 모두 신청되지 않았어요.';
    if (j.reason === 'profile_missing') { hide(); renderMissing(j.missing || []); return; }
    if (j.reason === 'not_registered') { hide(); toast('리뷰어 등록 후 참여할 수 있어요'); setTimeout(goRegisterNew, 900); return; }
    if (j.reason === 'reviewer_blocked' && j.side !== 'normal') { hide(); _renderGateBlocked(j); return; }
    if (j.reason === 'hold_cap') return drawConfirm({ html: '이 명의로 참여 중인 상품이 있어 두 자리를 함께 잡을 수 없어요.<br>그 상품을 먼저 제출하거나 다른 명의를 골라 주세요.' });
    if (FULL.includes(j.reason) && j.side === 'popular') return drawConfirm({ html: '방금 <b>' + pn + '</b> 자리가 모두 찼어요.' + none + ' ' + nn + '만 참여하면 24시간 동안 쓸 수 있는 인기상품 참여권이 생겨요.',
      goText: short(n.name) + '만 참여하러 가기', go: () => goPopNormal(sel) });
    if (j.side === 'normal' && (FULL.includes(j.reason) || ['repurchase_window', 'one_per_person', 'duplicate_hold', 'reviewer_blocked', 'unsupported', 'not_normal'].includes(j.reason)))
      return drawConfirm({ html: (FULL.includes(j.reason) ? '방금 <b>' + nn + '</b> 자리가 모두 찼어요.' : '<b>' + nn + '</b>: ' + esc(_applyReasonText(j))) + none,
        goText: '다른 일반상품 고르기', go: async () => { const d = await load(); if (d && d.available) D = d; sel = ''; optN = ''; drawPick(); } });
    return drawConfirm({ html: esc(_applyReasonText(j)) + none });
  }

  /* ── 3. 참여 뒤 — 순서 칸 ── */
  /** 서버 응답(work-detail 정상·만료)의 짝 상태를 받는다. 짝이 아니면 null */
  let vp8 = '';
  function see(j, p8) { V = (j && j.pair && j.pair.normal && j.pair.popular) ? j.pair : null; vp8 = String(p8 || ''); return V; }
  /** 1번을 내기 전에 2번 공고를 열었다 → 1번으로. true = 처리함 */
  function locked(j) {
    if (!(j && j.reason === 'pair_locked' && j.normalId)) return false;
    location.replace(url(j.normalId)); return true;
  }
  function label() { if (active()) el('holdLabel').textContent = isN() ? '두 상품 제출까지' : '구매양식 제출까지'; }
  function drawBar() {
    let bar = el('pairBar'), note = el('pairNote'), lock = el('pairLock');
    const sec = el('vJoined').querySelector('.sec');
    if (!active()) { if (lock && lock.style.display !== 'none') sec.style.display = ''; [bar, note, lock].forEach(x => x && x.remove()); return; }
    if (!bar) {
      bar = document.createElement('div'); bar.id = 'pairBar'; bar.className = 'acct-tabs'; bar.setAttribute('role', 'tablist'); bar.setAttribute('aria-label', '구매 순서');
      note = document.createElement('div'); note.id = 'pairNote';
      lock = document.createElement('div'); lock.id = 'pairLock'; lock.style.display = 'none';
      el('acctTabs').before(bar, note); el('vJoined').appendChild(lock);
    }
    const n = isN(), open2 = lock.style.display !== 'none';
    const tab = (i, name, st, on, cls) => '<button type="button" role="tab" aria-selected="' + on + '" class="acct-tab ' + cls + (on ? ' on' : '') + '" data-i="' + i + '"><span class="n">' + i + '번</span><span class="nm">' + esc(short(name)) + '</span><span class="t">' + st + '</span></button>';
    bar.innerHTML = tab(1, V.normal.name, n ? '지금 구매' : '제출 완료', n && !open2, n ? '' : 'done') + tab(2, V.popular.name, n ? '자리 맡아 둠' : '지금 구매', !n || open2, n ? 'waiting' : '');
    const a = Number(V.normal.amount), b = Number(V.popular.amount);
    note.textContent = (n ? '1번을 제출하면 2번이 열려요' : '마지막 상품이에요') + (a > 0 && b > 0 ? ' · 두 상품 결제금액 ' + won(a + b) : '');
    lock.innerHTML = '<h2>' + esc(josa(short(V.popular.name), '은', '는')) + ' 아직 사지 마세요</h2><p>자리는 ' + CampCards._fmtHM(V.expiresAt) + '까지 맡아 두었어요.<br>' + esc(short(V.normal.name)) + ' 구매양식을 제출하면 여기서 바로 살 수 있어요.</p><button type="button" class="btn">1번으로 돌아가기</button>';
    const sw = v => { lock.style.display = v ? '' : 'none'; sec.style.display = v ? 'none' : ''; drawBar(); if (v) root.scrollTo(0, 0); };
    lock.querySelector('button').onclick = () => sw(false);
    bar.querySelectorAll('button').forEach(t => { t.onclick = () => { if (n) sw(t.dataset.i === '2'); else if (t.dataset.i === '1') toast(short(V.normal.name) + ' 구매양식은 이미 제출했어요'); }; });
  }
  let btnText = '';
  function joined() {
    const c = el('joinedCancelBtn');
    if (c && !btnText) btnText = c.textContent;
    drawBar();
    if (!active()) { if (c && btnText) c.textContent = btnText; resume(el('vJoined').querySelector('.sec').firstElementChild); return; }
    if (el('addSubBtn')) el('addSubBtn').style.display = 'none';
    if (c) c.textContent = isN() ? '두 상품 모두 참여 취소' : short(V.popular.name) + ' 참여 취소';
    el('joinedFootNote').textContent = isN() ? '취소하면 두 자리가 모두 다른 분께 넘어가요.' : '취소해도 ' + short(V.normal.name) + ' 참여는 그대로예요.';
  }

  /* ── 4. 1번 제출 뒤 · 모두 끝 ── */
  let tick = null;
  /** 이 명의의 1번이 제출됐다(여러 명의 탭 포함) — 기억해 두면 다음 화면에서 2번으로 이어 준다 */
  function submitted(p8) { const m = memo(); if (m && (!m.p8 || m.p8 === String(p8 || ''))) { m.done = true; memoSet(CAMP_ID, m); } }
  function done(pending) {
    clearInterval(tick);
    ['pairGoNext', 'pairLeft'].forEach(k => { const e = el(k); if (e) e.remove(); });
    const v = el('vDone'), sec = v.querySelector('.sec');
    if (pending || PREVIEW) return;
    if (isP()) {
      v.querySelector('h2').textContent = '두 상품 모두 참여 확정!';
      v.querySelector('p').innerHTML = esc(short(V.normal.name)) + ', ' + esc(short(V.popular.name)) + ' 구매양식이 모두 제출되었어요.<br/>진행 상황은 리뷰어 홈의 참여현황에서 확인할 수 있어요.';
      memoSet(V.normal.campaignId, null);
      return;
    }
    if (isN() && active() && !memo()) memoSet(CAMP_ID, { popularId: V.popular.campaignId, popularName: V.popular.name, p8: vp8, expiresAt: V.expiresAt });   // 다른 기기에서 신청하고 여기서 낸 경우
    if (isN() && V.stage !== 'normal' && V.stage !== 'popular') { memoSet(CAMP_ID, null); return; }
    const m = memo(); if (!m) return;
    if (isN()) { m.done = true; memoSet(CAMP_ID, m); }
    if (!m.done) return;
    ['popReturnBtn', 'doneNextBtn'].forEach(k => { const e = el(k); if (e) e.remove(); });
    const pn = short(m.popularName), home = sec.querySelector('.btn:not(#doneChatBtn)');
    v.querySelector('h2').textContent = '1번 제출 완료';
    v.querySelector('p').innerHTML = '이제 <b>' + esc(josa(pn, '을', '를')) + '</b> 사고 구매양식을 제출해 주세요.';
    const left = document.createElement('div'); left.id = 'pairLeft'; v.querySelector('p').after(left);
    const b = document.createElement('button'); b.type = 'button'; b.id = 'pairGoNext'; b.className = 'btn'; b.textContent = pn + ' 구매하러 가기';
    b.onclick = () => { location.href = url(m.popularId); };
    sec.insertBefore(b, sec.firstChild);
    [home, el('doneChatBtn')].forEach(x => x && x.classList.add('ghost'));   // 다음 할 일 단추 하나만 진하게
    const nn = V && isN() ? short(V.normal.name) : short((_camp && _camp.title) || '');
    const t = () => {
      const r = Date.parse(m.expiresAt) - now();
      if (r > 0) { left.textContent = '남은 시간 ' + _holdCdText(r); return; }
      clearInterval(tick); memoSet(CAMP_ID, null); dropHold(m.popularId, m.p8 || vp8);
      if (v.style.display !== 'none') { show('vExpired'); popularOver(m.popularId, pn, nn, null); }
    };
    t(); tick = setInterval(t, 500);
  }

  /* ── 5. 시간 초과 · 취소 ── */
  let overTo = '';
  function popularOver(pid, pn, nn, creditUntil) {
    const u = until(creditUntil);
    el('vExpired').classList.add('pair-over');
    el('vExpired').querySelector('h2').textContent = pn + ' 제한시간이 만료되었어요';
    el('expiredWhy').textContent = pn + ' 자리만 취소됐어요. ' + nn + ' 참여는 그대로 확정이에요.';
    el('expiredLead').textContent = '인기상품 참여권 1건이 ' + (u ? u + '까지 ' : '제출한 때부터 24시간 동안 ') + '남아 있어요.';
    el('expiredRejoinBtn').style.display = ''; el('expiredRejoinBtn').textContent = pn + ' 다시 참여하기';
    el('expiredBoughtText').textContent = '[' + pn + ' 다시 참여하기]로 새 구매양식을 열어 제출하세요. 자리가 없으면 운영자에게 문의해주세요.';
    overTo = url(pid);
  }
  /** 만료 화면 안내 — 다시 참여할 수 없는 상태(_expiredCanRejoin false)면 종전 문구를 그대로 둔다 */
  function expired() {
    if (!V) return;
    const P = V.popular, N = V.normal;
    if (isP() && N.status === 'submitted') {
      if (_expiredCanRejoin() === false) { el('expiredWhy').textContent = short(P.name) + ' 자리만 취소됐어요. ' + short(N.name) + ' 참여는 그대로 확정이에요.'; return; }
      return popularOver(P.campaignId, short(P.name), short(N.name), V.creditUntil);
    }
    memoSet(N.campaignId, null);
    el('vExpired').classList.add('pair-over');
    dropHold(isP() ? N.campaignId : P.campaignId, vp8);   // 두 자리가 함께 끝났다 — 다른 쪽 공고에서 만료 화면을 한 번 더 거치지 않게
    el('expiredWhy').textContent = '시간 안에 1번 구매양식이 제출되지 않아 두 상품 참여가 모두 취소되었어요.';
    el('expiredLead').textContent = '자리가 남아 있으면 오늘 다시 함께 신청할 수 있어요.';
    el('expiredRejoinBtn').style.display = ''; el('expiredRejoinBtn').textContent = '다시 함께 신청하기';
    el('expiredBoughtText').textContent = '[다시 함께 신청하기]로 새 구매양식을 열어 제출하세요. 자리가 없으면 운영자에게 문의해주세요.';
    overTo = url(P.campaignId);
  }
  /** [다시 참여하기] — 인기 공고로 가야 하는 경우면 true */
  function rejoin() { if (!overTo) return false; location.href = overTo; return true; }
  function cancelText() {
    if (!active()) return '';
    const u = until(V.creditUntil);
    return isN() ? '두 상품 참여를 모두 취소할까요?\n두 자리는 다른 분께 넘어가요. 이미 구매했다면 취소하지 말고 구매양식을 제출해 주세요.'
      : short(V.popular.name) + ' 참여만 취소할까요?\n' + short(V.normal.name) + ' 참여는 그대로 확정이고, 인기상품 참여권은 ' + (u ? u + '까지 ' : '제출한 때부터 24시간 동안 ') + '남아 있어요.';
  }
  /** 취소 성공 뒤 — 짝이면 인기 공고의 참여 전 화면으로. true = 처리함(다른 명의가 남아 있으면 종전 길) */
  function cancelled(h) {
    if (!active()) return false;
    const p8 = h && h.phone8, pid = V.popular.campaignId;
    dropHold(V.popular.campaignId, p8); dropHold(V.normal.campaignId, p8); memoSet(V.normal.campaignId, null);
    V = null;
    if (Object.keys(_allHolds()).length) return false;
    location.href = url(pid); return true;
  }

  root.CampPair = { notice, preButton, resume, join, hide, see, locked, label, joined, submitted, done, expired, rejoin, cancelText, cancelled,
    _t: { short, josa, until, refused, amountOf, rangeText, state: () => ({ V, D, sel, optN, optP, who, agree, busy }) } };
})(window);
