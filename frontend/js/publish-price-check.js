/**
 * publish-price-check.js — 게시할 때 쿠팡 가격 확인 창 (결정 551 · 사용자 확정 2026-12-30)
 *
 * 쿠팡 공고를 게시하기 직전에(카드 [게시] 스위치 · 모집공고 창에서 [모집중] 저장) 직원이 지금 쿠팡 가격을 한 번 보게 한다.
 *   [가격 같음, 게시] / [가격이 달라요] → 새 금액 → [금액 고치고 게시](공고 · 연결된 리뷰오더 금액 함께)
 * ★ 물을지 말지(쿠팡인가 · 오늘 이미 확인했나 · 공고마다 하루 한 번)와 금액 쓰기는 전부 서버(/campaigns/:id/price-check) — 화면은 묻고 전달만.
 * ★ 조회 실패·옛 서버 = 게시를 막지 않는다(그대로 게시하고 「따로 확인해 주세요」라고 말한다).
 * ★ 상품이 여럿이면 창 안에서 고치지 않고 모집공고 수정 창으로 보낸다(어느 상품인지 고르는 화면은 거기 한 벌).
 * ★ 닫기 규칙(바깥 클릭·Esc·입력 있으면 묻기)은 workdesk `_ovCloseRule` 한 벌.
 */
(function () {
  'use strict';
  var DIFF_WON = 500;        // 서버 COUPANG_CHANGE_WON 과 같은 기준 — 강조 표시에만 쓴다(판정 아님)
  var WAIT_MS = 6000;
  var HINT = '바로 게시돼요.';
  var S = null;              // 지금 열린 창 { items, title, thumb, linked, edit, val, err, busy, resolve, opts }

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function won(n) { return Number(n).toLocaleString('ko-KR') + '원'; }
  function num(v) { var s = String(v == null ? '' : v).replace(/[,\s원]/g, ''); return /^\d{1,7}$/.test(s) ? Number(s) : 0; }
  function httpUrl(u) { return /^https?:\/\/[^\s"'<>\\]+$/i.test(String(u || '')) ? String(u) : ''; }
  function reason(src, fb) { try { if (typeof apiFailReason === 'function') { var r = apiFailReason(src); if (r && r.text) return r.text; } } catch (_) { /* noop */ } return (src && src.error) || fb; }
  function isDiff(it) { return !!(it.recent && it.currentAmount && Math.abs(it.recent.amount - it.currentAmount) >= DIFF_WON); }

  async function call(id, body) {
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = ctl && !body ? setTimeout(function () { ctl.abort(); }, WAIT_MS) : null;   // 읽기만 시간 제한 — 금액 쓰기는 끊지 않는다(됐는지 모르게 된다)
    try {
      var res = await fetch(_campApi('/' + encodeURIComponent(id) + '/price-check'), {
        method: body ? 'POST' : 'GET',
        headers: Object.assign(body ? { 'Content-Type': 'application/json' } : {}, _getAuthHeaders()),
        body: body ? JSON.stringify(body) : undefined, signal: ctl ? ctl.signal : undefined });
      var j = await res.json().catch(function () { return null; });
      if (!j || j.ok !== true) return { ok: false, code: (j && j.code) || '', error: (j && j.error) || '' };
      return j;
    } catch (e) { return { ok: false, code: 'network', error: '' }; }
    finally { if (timer) clearTimeout(timer); }
  }

  function injectStyles() {
    if (document.getElementById('ppcStyles')) return;
    var st = document.createElement('style'); st.id = 'ppcStyles';
    st.textContent = [
      '#ppcOv .wbl-dlg{width:min(420px,100%);max-height:90vh;overflow:auto}',
      '#ppcOv .wbl-dh{font-size:15px;padding:14px 18px}',
      '#ppcOv .wbl-db{padding:14px 18px 16px;font-size:13px}',
      '#ppcOv .ppc-prod{display:flex;align-items:center;gap:12px;min-width:0}',
      '#ppcOv .ppc-th{flex:none;width:44px;height:44px;border-radius:8px;object-fit:cover;outline:1px solid rgba(0,0,0,.08);outline-offset:-1px}',
      '#ppcOv .ppc-name{flex:1;min-width:0;font-weight:600;line-height:1.4;word-break:keep-all;overflow-wrap:anywhere}',
      '#ppcOv .ppc-link{display:inline-flex;align-items:center;flex:none;height:28px;padding:0 11px;border-radius:7px;background:var(--card);border:1px solid var(--line2);color:var(--accent-deep);font-size:12px;font-weight:600;text-decoration:none;white-space:nowrap}',
      '#ppcOv .ppc-link:hover{background:var(--accent-soft)}',
      '#ppcOv .ppc-rows{margin-top:14px;border-top:1px solid var(--line)}',
      '#ppcOv .ppc-row{display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding:10px 0;border-bottom:1px solid var(--line)}',
      '#ppcOv .ppc-row .k{color:var(--muted)}#ppcOv .ppc-row .k small{font-size:11.5px;margin-left:6px}',
      '#ppcOv .ppc-row .v{font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap}',
      '#ppcOv .ppc-row.main .v{font-size:19px;font-weight:700}#ppcOv .ppc-row.diff .v{color:var(--warn)}',
      '#ppcOv .ppc-item{margin-top:14px;padding-top:12px;border-top:1px solid var(--line)}#ppcOv .ppc-item .ppc-rows{margin-top:8px}#ppcOv .ppc-item .ppc-row.main .v{font-size:15px}#ppcOv .ppc-item .ppc-row:last-child{border-bottom:0;padding-bottom:0}',
      '#ppcOv .ppc-warn{margin:12px 0 0;color:var(--warn);font-weight:600;line-height:1.5;word-break:keep-all}',
      '#ppcOv .ppc-new{display:flex;align-items:center;gap:8px;margin-top:14px}#ppcOv .ppc-new label{flex:1;font-weight:600}',
      '#ppcOv .ppc-new input{width:140px;height:32px;box-sizing:border-box;border:1px solid var(--line2);border-radius:7px;padding:0 10px;text-align:right;font:600 14px/1 var(--sans);font-variant-numeric:tabular-nums;color:var(--ink);background:var(--card)}',
      '#ppcOv .ppc-new input:focus{outline:2px solid var(--accent);outline-offset:1px}',
      '#ppcOv .ppc-hint{margin:8px 0 0;color:var(--muted);font-size:12px;line-height:1.5;word-break:keep-all}#ppcOv .ppc-hint.bad{color:var(--bad)}',
      '#ppcOv .wbl-df{padding:12px 16px}#ppcOv .wbl-df .sp{flex:1}',
      '#ppcOv .ppc-b{height:30px;padding:0 13px;border-radius:7px;border:1px solid var(--line2);background:var(--card);color:var(--ink);font:600 13px/1 var(--sans);cursor:pointer;white-space:nowrap}',
      '#ppcOv .ppc-b.pri{background:var(--accent);border-color:var(--accent);color:#fff}#ppcOv .ppc-b:disabled{opacity:.5;cursor:default}',
      '#ppcOv .ppc-b:focus-visible,#ppcOv .ppc-link:focus-visible{outline:2px solid var(--accent);outline-offset:2px}',
      '#ppcOv .ppc-b:active:not(:disabled){transform:scale(.97)}@media (prefers-reduced-motion:reduce){#ppcOv .ppc-b:active:not(:disabled){transform:none}}',
      '@media (max-width:768px){#ppcOv{place-items:end center;padding:0}#ppcOv .wbl-dlg{width:100%;border-radius:16px 16px 0 0}#ppcOv .ppc-link{height:36px}#ppcOv .ppc-b{height:44px;flex:1;padding:0 8px}#ppcOv .wbl-df .sp{display:none}#ppcOv .wbl-df{padding-bottom:calc(12px + env(safe-area-inset-bottom))}#ppcOv .ppc-new input{height:40px;font-size:16px}}',
    ].join('\n');
    document.head.appendChild(st);
  }

  function linkHtml(it) { var u = httpUrl(it.url); return u ? '<a class="ppc-link" href="' + esc(u) + '" target="_blank" rel="noopener">쿠팡에서 보기</a>' : ''; }
  function rowsHtml(it) {
    var r = it.recent;
    return '<div class="ppc-rows"><div class="ppc-row main"><span class="k">공고 금액</span><span class="v">' + (it.currentAmount ? esc(won(it.currentAmount)) : '모름') + '</span></div>' +
      (r ? '<div class="ppc-row' + (isDiff(it) ? ' diff' : '') + '"><span class="k">최근 구매 금액<small>' + esc(r.date) + ' · ' + (r.people | 0) + '명</small></span><span class="v">' + esc(won(r.amount)) + '</span></div>' : '') + '</div>';
  }
  function warnText() {
    var bad = S.items.filter(isDiff);
    if (!bad.length) return '';
    if (S.items.length > 1) return '최근 구매 금액이 공고와 다른 상품이 있어요. 지금 가격을 꼭 확인해 주세요.';
    var d = bad[0].recent.amount - bad[0].currentAmount;
    return '최근 구매는 공고보다 ' + won(Math.abs(d)) + (d > 0 ? ' 비쌌어요.' : ' 쌌어요.') + ' 지금 가격을 꼭 확인해 주세요.';
  }
  function hintText() { return (S.linked ? '공고와 리뷰오더 금액이 함께 바뀌고, ' : '공고 금액이 바뀌고, ') + HINT; }

  function draw() {
    injectStyles();
    var ov = document.getElementById('ppcOv');
    if (!ov) { ov = document.createElement('div'); ov.id = 'ppcOv'; ov.className = 'wbl-ov'; document.body.appendChild(ov); bind(ov); }
    var one = S.items.length === 1 ? S.items[0] : null, diff = S.items.some(isDiff), warn = warnText(), dis = S.busy ? ' disabled' : '';
    var th = /^(https:\/\/|\/)/i.test(String(S.thumb || '')) ? '<img class="ppc-th" alt="" src="' + esc(S.thumb) + '" onerror="this.remove()">' : '';
    var body = '<div class="ppc-prod">' + th + '<div class="ppc-name">' + esc(S.title) + '</div>' + (one ? linkHtml(one) : '') + '</div>' +
      (one ? rowsHtml(one) : S.items.map(function (it) {
        return '<div class="ppc-item"><div class="ppc-prod"><div class="ppc-name">' + esc(it.label || it.optKey || '상품') + '</div>' + linkHtml(it) + '</div>' + rowsHtml(it) + '</div>';
      }).join(''));
    if (S.edit) {
      body += '<div class="ppc-new"><label for="ppcIn">지금 쿠팡 가격</label><input id="ppcIn" inputmode="numeric" autocomplete="off" placeholder="예: ' + Number(isDiff(one) ? one.recent.amount : one.currentAmount).toLocaleString('ko-KR') + '" value="' + esc(S.val) + '"' + dis + '><span>원</span></div>' +
        '<p class="ppc-hint' + (S.err ? ' bad' : '') + '" role="status">' + esc(S.err || hintText()) + '</p>';
    } else {
      if (warn) body += '<p class="ppc-warn">' + esc(warn) + '</p>';
      if (S.err) body += '<p class="ppc-hint bad" role="alert">' + esc(S.err) + '</p>';
    }
    var foot = S.edit
      ? '<button type="button" class="ppc-b" data-a="back"' + dis + '>뒤로</button><span class="sp"></span><button type="button" class="ppc-b pri" data-a="fix"' + dis + '>' + (S.busy ? '고치는 중…' : '금액 고치고 게시') + '</button>'
      : '<button type="button" class="ppc-b" data-a="x"' + dis + '>취소</button><span class="sp"></span><button type="button" class="ppc-b' + (diff ? ' pri' : '') + '" data-a="edit"' + dis + '>가격이 달라요</button><button type="button" class="ppc-b' + (diff ? '' : ' pri') + '" data-a="same"' + dis + '>가격 같음, 게시</button>';
    ov.innerHTML = '<div class="wbl-dlg" role="dialog" aria-modal="true" aria-labelledby="ppcT"><div class="wbl-dh" id="ppcT">쿠팡 가격을 확인해 주세요</div><div class="wbl-db">' + body + '</div><div class="wbl-df">' + foot + '</div></div>';
    // ★ 저장 중에는 바깥 클릭·Esc 로 닫지 않는다 — 금액이 바뀌는 중에 창만 사라지면 됐는지 알 수 없다
    if (typeof _ovCloseRule === 'function') _ovCloseRule(ov, function () { if (S && !S.busy) finish({ act: 'cancel' }); }, { isDirty: function () { return !!(S && S.edit && S.val && !S.busy); } });
    var i = document.getElementById('ppcIn'); if (i && !S.busy) i.focus();
    fitToVisible();
  }

  /** 휴대폰 키보드가 뜨면 창을 보이는 영역에 맞춘다(아이폰 실측: 숫자를 치면 창이 밀려 [금액 고치고 게시]가 키보드 뒤로 숨는다). 키보드가 없으면 넣은 값을 지워 CSS 그대로. */
  function fitToVisible() {
    var ov = document.getElementById('ppcOv'), vv = window.visualViewport; if (!ov || !vv) return;
    var box = ov.querySelector('.wbl-dlg'), up = vv.height < window.innerHeight - 1 || vv.offsetTop > 0.5;
    ov.style.top = up ? vv.offsetTop + 'px' : ''; ov.style.height = up ? vv.height + 'px' : ''; ov.style.bottom = up ? 'auto' : '';
    if (box) box.style.maxHeight = up ? vv.height + 'px' : '';
  }
  if (window.visualViewport) ['resize', 'scroll'].forEach(function (t) { window.visualViewport.addEventListener(t, fitToVisible); });

  function finish(result) {
    var s = S; S = null;
    var ov = document.getElementById('ppcOv'); if (ov) ov.remove();
    if (s) s.resolve(result);
  }

  function bind(ov) {
    ov.addEventListener('input', function (e) {
      if (!S || !e.target || e.target.id !== 'ppcIn') return;
      var n = e.target.value.replace(/\D/g, '').slice(0, 7);
      e.target.value = S.val = n ? Number(n).toLocaleString('ko-KR') : '';
      if (S.err) { S.err = ''; var h = ov.querySelector('.ppc-hint'); if (h) { h.className = 'ppc-hint'; h.textContent = hintText(); } }
    });
    ov.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.isComposing && e.target && e.target.id === 'ppcIn') { e.preventDefault(); act('fix'); } });
    ov.addEventListener('click', function (e) { var b = e.target.closest ? e.target.closest('[data-a]') : null; if (b && !b.disabled) act(b.getAttribute('data-a')); });
  }

  async function act(a) {
    if (!S || S.busy) return;
    if (a === 'x') return finish({ act: 'cancel' });
    if (a === 'back') { S.edit = false; S.err = ''; S.val = ''; return draw(); }
    if (a === 'edit') {
      if (S.opts.form) return finish({ act: 'form' });
      if (S.items.length !== 1 || !S.items[0].editable) return finish({ act: 'modal' });
      S.edit = true; S.err = ''; return draw();
    }
    var s = S, r;
    if (a === 'same') {
      if (s.opts.form) return finish({ act: 'same' });
      s.busy = true; s.err = ''; draw();
      r = await call(s.opts.id, { action: 'same', seen: s.items.map(function (it) { return { optKey: it.optKey, amount: it.currentAmount }; }) });
      if (S !== s) return;
      s.busy = false;
      if (!r.ok && r.code === 'amount_changed') return reload(s, r.error);
      return finish({ act: 'same' });   // 기록만 실패 = 게시는 한다(다음 게시 때 한 번 더 물을 뿐)
    }
    if (a !== 'fix') return;
    var n = num(s.val), it = s.items[0];
    if (!n) { s.err = '쿠팡에 보이는 가격을 숫자로 적어 주세요.'; return draw(); }
    if (n === it.currentAmount) { s.err = '공고 금액과 같아요. 뒤로 가서 [가격 같음, 게시]를 눌러 주세요.'; return draw(); }
    s.busy = true; s.err = ''; draw();
    r = await call(s.opts.id, { action: 'edit', optKey: it.optKey, amount: n, seenAmount: it.currentAmount });
    if (S !== s) return;
    s.busy = false;
    if (r.ok) return finish({ act: 'edited', amount: n });
    if (r.code === 'amount_changed') return reload(s, r.error);
    s.err = reason(r, '금액을 고치지 못했어요. 잠시 후 다시 눌러 주세요.'); draw();
  }

  /** 창이 떠 있는 사이 다른 사람이 금액을 바꿨다 → 새 금액으로 다시 그리고 다시 묻는다. */
  async function reload(s, msg) {
    var j = await call(s.opts.id);
    if (S !== s) return;
    if (j.ok && Array.isArray(j.items) && j.items.length) { s.items = j.items; s.linked = !!j.linked; }
    s.edit = false; s.val = ''; s.err = msg || '그사이 공고 금액이 바뀌었어요. 금액을 다시 확인해 주세요.'; draw();
  }

  function ask(data, opts) {
    return new Promise(function (resolve) {
      if (S) finish({ act: 'cancel' });
      S = { items: data.items, title: data.title || '', thumb: data.thumbnailUrl || '', linked: !!data.linked, edit: false, val: '', err: '', busy: false, resolve: resolve, opts: opts };
      draw();
    });
  }

  var pending = {};
  /**
   * 카드 [게시] 스위치 — 게시해도 되는가.
   * @returns {Promise<{go:boolean, note:string}>} note = 게시 안내에 붙일 말
   */
  async function beforePublish(id) {
    if (pending[id]) return { go: false, note: '' };
    pending[id] = true;
    try {
      var j = await call(id);
      if (!j.ok) return { go: true, note: 'unchecked' };
      if (!j.needed || !Array.isArray(j.items) || !j.items.length) return { go: true, note: '' };
      var r = await ask(j, { id: id, form: false });
      if (r.act === 'modal') { if (typeof openRecruitModal === 'function') openRecruitModal(id); return { go: false, note: '' }; }
      return { go: r.act === 'same' || r.act === 'edited', note: r.act === 'edited' ? won(r.amount) : '' };
    } finally { delete pending[id]; }
  }

  /**
   * 모집공고 창 저장 — 게시 상태로 **바뀔 때만**. 금액은 창에 적힌 값으로 묻고, 최근 구매 금액만 서버에서 받는다.
   * @returns {Promise<{go:boolean, fix:boolean, record:(function(string):void)|null}>}
   */
  async function beforeSave(id, payload, wasActive) {
    var pass = { go: true, fix: false, record: null };
    var ch = String(payload.channel || '');   // 서버 판정과 같은 칸(공고 구매채널)
    if (payload.status !== 'active' || wasActive || payload.participation_mode !== true || !/쿠팡/.test(ch) || /\+/.test(ch)) return pass;
    var srv = id ? await call(id) : { ok: false };
    if (srv.ok && (srv.why === 'checked_today' || srv.why === 'disabled')) return pass;
    var known = {}; (srv.ok && srv.items || []).forEach(function (it) { known[it.optKey] = it; });
    var opts = (payload.options || []).filter(function (o) { return o && o.status !== 'closed'; });
    var items = opts.length ? opts.map(function (o) {
      return { optKey: o.optKey, label: [o.productName, o.optKey].filter(function (v, i, a) { return v && a.indexOf(v) === i; }).join(' '), url: httpUrl(o.productUrl) || httpUrl(o.optionUrl) || httpUrl(payload.landing_url) || (known[o.optKey] || {}).url, currentAmount: num(o.payAmount), recent: known[o.optKey] ? known[o.optKey].recent : null };
    }) : [{ optKey: '', label: '', url: httpUrl(payload.landing_url) || (known[''] || {}).url, currentAmount: wholePay(payload), recent: known[''] ? known[''].recent : null }];
    items = items.filter(function (it) { return it.currentAmount > 0; });
    if (!items.length) return pass;
    var r = await ask({ items: items, title: payload.title, thumbnailUrl: payload.thumbnail_url || (opts[0] && opts[0].thumbnailUrl) }, { id: id, form: true });
    if (r.act !== 'same') return { go: false, fix: r.act === 'form', record: null };
    return { go: true, fix: false, record: function (campId) { if (campId) call(campId, { action: 'same', seen: items.map(function (it) { return { optKey: it.optKey, amount: it.currentAmount }; }) }); } };
  }
  function wholePay(p) {
    var t = String((p.work_detail && p.work_detail.productLines) || ''), re = /결제금액\s*([\d,]+)\s*원/g, m, seen = {};
    while ((m = re.exec(t))) seen[num(m[1])] = 1;
    var k = Object.keys(seen).map(Number).filter(Boolean);
    return k.length === 1 ? k[0] : 0;
  }

  window.PublishPriceCheck = { beforePublish: beforePublish, beforeSave: beforeSave };
})();
