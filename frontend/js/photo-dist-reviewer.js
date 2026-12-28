/**
 * photo-dist-reviewer.js — 리뷰어 「받은 사진」 카드 (포토사진 분배 1단계 · 결정 511)
 *
 * 「리뷰 캡처 제출」 화면(search.html screenSubmit)에서, 리뷰를 쓸 차례가 된 포토리뷰 줄에만 카드가 얹힌다:
 *   ① 받은 사진이 있어요(보기 · 사진마다 [저장] · [사진 N장 모두 저장]) ② 사진 준비 중 — N일 남음(제출 잠금) ③ 기한이 지나 텍스트 리뷰로 작성해 주세요(제출 허용 · 텍스트 자율리뷰 자동 전환)
 * ★ 본인 줄에서만 보인다 — 서버 `POST /api/submit/photo-bundle` · `/photo-image`(리뷰어 세션 + 줄 소유 확인). 사진은 **헤더 인증 fetch → blob 주소**(공개 사진 통로·주소·파일 번호 없음).
 * ★ 서버가 `off`(사진을 안 쓰는 작업 · 스위치 꺼짐 · 읽기 실패 · 옛 서버 404)로 답하면 **아무것도 그리지 않는다** — 「사진 준비 중」으로 꾸미지 않는다(모르면 안 보임 · 제출 안 막음).
 * ★ 제출 잠금은 서버가 최종 방어(409 photo_waiting) — 여기서는 버튼·안내를 맞출 뿐이다.
 * ★ 결정 545 — [저장]·[모두 저장]은 **클릭 처리 안에서 await 없이** navigator.share 를 부른다(탭 직후 허용 시간 안). 그래서 카드가 화면에 들어오면 원본을 **미리 받아** Blob/File 로 기억한다
 *   (받은 사진만 · 동시 2건 · 썸네일 뒤 · 누적 40MB 까지). 아직 못 받았으면 안내만 하고 받는 걸 이어 간다 — 받은 결과는 기억돼 다시 누르면 바로 공유창. 이 클릭 길에 await 를 끼우지 않는다.
 * ★ 한 줄만(다건 묶음 제출 화면은 카드 없음). 디자인: 기존 .pane-card·.notice-card 모양 그대로(↗ 화살표·이니셜 아바타·줄바꿈 알약 없음).
 */
(function (global) {
  'use strict';
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var st = { key: '', seq: 0, state: 'off', info: null, urls: [], timer: null, item: null, full: {}, active: 0, bytes: 0, visible: false, go: false, waited: false, thumbsLeft: 0, io: null, goTimer: null, errAt: 0 };
  var PRE_CAP = 2, PRE_BYTES = 40 * 1024 * 1024, PRE_WAIT = 3000;   // 미리 받기: 동시 2건 · 누적 40MB 까지(넘는 사진은 눌렀을 때) · 썸네일이 늦어도 3초 뒤엔 시작
  var MSG_PREP = '사진을 준비하고 있어요 — 잠시 뒤 다시 눌러 주세요', MSG_ONE = '사진을 저장하지 못했어요. 잠시 뒤 다시 눌러 주세요.', MSG_ALL = '사진을 모두 저장하지 못했어요. 사진마다 [저장]을 눌러 주세요.';
  var keyOf = function (it) { return it ? [it.sheetId, it.tabName, it.rowIndex].join('|') : ''; };
  var host = function () { return document.getElementById('photoDistHost'); };
  var api = function (path, body) {
    return fetch((typeof API_BASE_URL !== 'undefined' ? API_BASE_URL : '') + path, { method: 'POST', cache: 'no-store', headers: Object.assign({ 'Content-Type': 'application/json' }, typeof _getAuthHeaders === 'function' ? _getAuthHeaders() : {}), body: JSON.stringify(body) });
  };
  function revoke() { st.urls.forEach(function (u) { try { URL.revokeObjectURL(u); } catch (_) {} }); st.urls = []; }
  function lockButtons(on) {
    ['btnSubmit', 'btnToReceipt'].forEach(function (id) { var b = document.getElementById(id); if (!b) return; if (on) { b.setAttribute('data-pdlock', '1'); b.disabled = true; } else if (b.getAttribute('data-pdlock') === '1') { b.removeAttribute('data-pdlock'); b.disabled = false; } });
  }
  function dropFull() { clearTimeout(st.goTimer); if (st.io) { try { st.io.disconnect(); } catch (_) {} } st.io = null; st.full = {}; st.active = 0; st.bytes = 0; st.visible = false; st.go = false; st.thumbsLeft = 0; }   // 기억한 원본을 버린다(메모리)
  function clear() { st.seq++; revoke(); dropFull(); clearTimeout(st.timer); st.state = 'off'; var h = host(); if (h) h.innerHTML = ''; lockButtons(false); }
  function wrap(inner) { return '<div class="pane-card pdcard" style="margin-bottom:10px">' + inner + '</div>'; }
  function render() {
    var h = host(); if (!h) return; var s = st.info || {};
    if (st.state === 'assigned') {
      var n = s.count || 0, tiles = '';
      for (var i = 1; i <= n; i++) tiles += '<div class="pdi" style="position:relative;min-width:0"><img data-pdn="' + i + '" alt="받은 사진 ' + i + '" style="width:100%;aspect-ratio:1/1;object-fit:cover;border-radius:10px;background:#F2F4F7;display:block"><span style="position:absolute;left:6px;top:6px;font-size:.69rem;font-weight:700;color:#fff;background:rgba(0,0,0,.55);border-radius:6px;padding:0 6px;line-height:18px">' + i + '</span><button type="button" data-pdsave="' + i + '" style="display:block;width:100%;margin-top:6px;font:inherit;font-size:.78rem;font-weight:600;color:#1f4fa3;background:#f4f1ea;border:0;border-radius:9px;padding:0;min-height:44px;cursor:pointer">저장</button></div>';
      h.innerHTML = wrap('<h2 style="margin:0 0 3px;font-size:1rem;font-weight:700;letter-spacing:0">받은 사진 ' + n + '장</h2><p class="sub" style="margin:0 0 12px;font-size:.8rem;line-height:1.5">이 사진으로 포토 리뷰를 작성해 주세요. 휴대폰에 저장해서 쓰시면 돼요.</p>' +
        '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(148px,1fr));gap:8px">' + tiles + '</div>' +
        '<button type="button" data-pdall="1" style="display:flex;align-items:center;justify-content:center;width:100%;font:inherit;font-size:.88rem;font-weight:700;color:#1f4fa3;background:#f4f1ea;border:0;border-radius:13px;padding:0 16px;min-height:44px;margin-top:10px;cursor:pointer">사진 ' + n + '장 모두 저장</button>' +
        '<p style="margin:8px 0 0;font-size:.74rem;color:#667085;line-height:1.5">사진을 길게 누르면 휴대폰 사진첩에 저장할 수도 있어요.</p>');
      lockButtons(false); loadThumbs(n); watchVisible();
    } else if (st.state === 'waiting') {
      var wd = Math.max(1, s.waitDays || 3), left = Math.max(1, s.daysLeft || 1), done = Math.min(wd, Math.max(0, wd - left + 1)), bars = '';
      for (var k = 0; k < wd; k++) bars += '<span style="flex:1;height:6px;border-radius:3px;background:' + (k < done ? '#F59E0B' : '#F6E3A1') + '"></span>';
      h.innerHTML = '<div class="notice-card" style="display:block;background:#FFF7E8;border:1.5px solid #FCD34D;border-radius:14px;padding:14px;font-size:.87rem;color:#78350F;margin-bottom:10px"><strong style="display:block;font-weight:700;margin-bottom:4px;font-size:.95rem">사진 준비 중 — ' + left + '일 남음</strong><p style="margin:0;font-size:.8rem;line-height:1.55">업체에서 사진이 아직 도착하지 않았어요. 사진이 도착하면 이 화면에 바로 나타나요. 기다려도 오지 않으면 남은 날수가 지난 뒤 텍스트 리뷰로 작성하시면 돼요.</p><div style="display:flex;gap:4px;margin:10px 0 0">' + bars + '</div><p style="margin:6px 0 0;font-size:.74rem;color:#92400E;font-weight:600">' + wd + '일 중 ' + done + '일째 기다리는 중</p></div>';
      lockButtons(true);
    } else if (st.state === 'expired') {
      h.innerHTML = '<div class="notice-card info" style="display:block;background:#f4f1ea;border:1.5px solid rgba(31,27,22,.2);border-radius:14px;padding:14px;font-size:.87rem;color:#1f4fa3;margin-bottom:10px"><strong style="display:block;font-weight:700;margin-bottom:4px;font-size:.95rem">텍스트 리뷰로 작성해 주세요</strong><p style="margin:0;font-size:.8rem;line-height:1.55">업체 사진이 오지 않아 이번에는 텍스트 리뷰로 작성하면 돼요. 구매하신 상품을 써 보신 느낌을 글로 적어 주세요.</p></div>';
      lockButtons(false);
    } else { h.innerHTML = ''; lockButtons(false); }
  }
  function loadThumbs(n) {
    var t = st.item, my = st.seq, i = 1; st.thumbsLeft = n;
    var run = function () {
      if (my !== st.seq || i > n) return; var no = i++;
      api('/api/submit/photo-image', { sheetId: t.sheetId, tabName: t.tabName, rowIndex: t.rowIndex, no: no, thumb: true })
        .then(function (r) { if (!r.ok) throw new Error('x'); return r.blob(); })
        .then(function (b) { if (/json/i.test(b.type || '')) throw new Error('x'); if (my !== st.seq) return;   /* HTTP 200 으로 오는 오류 응답(JSON)은 사진이 아니다 */ var u = URL.createObjectURL(b); st.urls.push(u); var im = document.querySelector('#photoDistHost img[data-pdn="' + no + '"]'); if (im) im.src = u; })
        .catch(function () { /* 못 불러온 사진은 빈 칸 — [저장]을 누르면 다시 시도 */ }).then(function () { if (my === st.seq && --st.thumbsLeft <= 0) maybeGo(); }).then(run);
    };
    run(); run();
  }
  async function fetchFull(no) {
    var t = st.item; var r = await api('/api/submit/photo-image', { sheetId: t.sheetId, tabName: t.tabName, rowIndex: t.rowIndex, no: no, download: true });
    if (!r.ok) throw new Error('사진을 불러오지 못했어요');
    var b = await r.blob(); if (/json/i.test(b.type || '')) throw new Error('사진을 불러오지 못했어요');   // HTTP 200 으로 오는 오류 응답(JSON)을 사진 파일로 저장하지 않는다
    return b;
  }
  /* ── 결정 545 — 원본 미리 받기: 카드가 화면에 들어오면(+썸네일 뒤) 동시 2건으로 받아 Blob/File 로 기억한다 ── */
  function entryOf(no) { return st.full[no] || (st.full[no] = { no: no, state: 'idle', blob: null, file: null, p: null, told: '' }); }
  function toastErr(msg) { var now = Date.now(); if (now - st.errAt < 1500) return; st.errAt = now; if (typeof showToast === 'function') showToast(msg, 'error'); }
  function startFull(no) {
    var e = entryOf(no), my = st.seq;
    if (e.state === 'loading' || e.state === 'ready') return e;   // 같은 사진을 두 번 받지 않는다(진행 중이면 그 약속을 같이 쓴다)
    e.state = 'loading'; st.active++;
    e.p = fetchFull(no).then(function (b) {
      if (my !== st.seq) return;   // 카드가 지워졌거나 다른 줄로 바뀜 — 버린다
      e.blob = b; e.file = null; try { e.file = new File([b], 'photo-' + no + '.jpg', { type: b.type || 'image/jpeg' }); } catch (_) { e.file = null; }
      st.bytes += b.size || 0; e.state = 'ready'; e.told = '';
    }, function () {
      if (my !== st.seq) return;
      e.state = 'failed';   // 다음 클릭 때 다시 받는다
      if (e.told) { var all = e.told === 'all'; e.told = ''; toastErr(all ? MSG_ALL : MSG_ONE); }   // 「준비 중」 안내를 본 사람이 기다리는 중이었다 — 영영 기다리지 않게 알린다
    }).then(function () { if (my === st.seq) { st.active--; pump(); } });
    return e;
  }
  function pump() {
    if (!st.go) return; var n = (st.info && st.info.count) || 0;
    for (var i = 1; i <= n && st.active < PRE_CAP && st.bytes < PRE_BYTES; i++) { if (!st.full[i] || st.full[i].state === 'idle') startFull(i); }   // 실패한 사진은 여기서 다시 받지 않는다(눌렀을 때만)
  }
  function maybeGo() { if (st.visible && (st.thumbsLeft <= 0 || st.waited)) { st.go = true; pump(); } }
  function watchVisible() {
    var h = host(), my = st.seq; if (!h) return;
    var seen = function () { if (my !== st.seq || st.visible) return; st.visible = true; clearTimeout(st.goTimer); st.goTimer = setTimeout(function () { if (my === st.seq) { st.waited = true; maybeGo(); } }, PRE_WAIT); maybeGo(); };
    st.waited = false;
    if (typeof IntersectionObserver === 'function') { try { st.io = new IntersectionObserver(function (es) { for (var k = 0; k < es.length; k++) if (es[k].isIntersecting) { seen(); return; } }); st.io.observe(h); } catch (_) { seen(); } }
    else seen();
  }
  /** 받아 둔 사진을 공유창으로(폰) 또는 내려받기로. ★ 준비된 사진이면 이 함수는 await 없이 곧바로 navigator.share 를 부른다 — 클릭 처리 안에서 불러야 한다. */
  function deliver(es, btn, all) {
    var label = btn && btn.textContent; if (btn) { btn.disabled = true; btn.textContent = '저장 중…'; }
    var done = function () { if (btn) { btn.disabled = false; btn.textContent = label || (all ? '' : '저장'); } };
    var fail = function (e) { if (!(e && e.name === 'AbortError')) toastErr(all ? MSG_ALL : MSG_ONE); };   // 공유창을 닫은 것(AbortError)은 오류가 아니다
    var files = es.map(function (e) { return e.file; });
    try {
      if (files.every(Boolean) && navigator.canShare && navigator.canShare({ files: files })) { navigator.share({ files: files }).then(done, function (e) { fail(e); done(); }); return; }   // 폰: 공유창에서 「사진 저장」
      var chain = Promise.resolve();
      es.forEach(function (e) { chain = chain.then(function () { var u = URL.createObjectURL(e.blob), a = document.createElement('a'); a.href = u; a.download = 'photo-' + e.no + '.jpg'; document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(u); }, 4000); if (es.length > 1) return new Promise(function (r) { setTimeout(r, 350); }); }); });
      chain.then(done, function (e) { fail(e); done(); });
    } catch (e) { fail(e); done(); }
  }
  /** 공유로 파일을 보낼 수 있는 기기인가(사진을 받기 전에 알아보는 시험용 파일) */
  function canShareFiles() { try { return !!(navigator.canShare && navigator.canShare({ files: [new File([''], 'photo.jpg', { type: 'image/jpeg' })] })); } catch (_) { return false; } }
  /** 아직 못 받은 사진: 받기를 시작·재시도하고 안내만 한다(공유는 부르지 않는다 — 허용 시간이 지났다). 결과는 기억돼 다시 누르면 바로 저장된다. */
  function ask(es, kind) {
    es.forEach(function (e) { if (e.state !== 'ready') { e.told = kind; startFull(e.no); } });
    if (typeof showToast === 'function') showToast(MSG_PREP, 'info', 4500);
  }
  /** 공유로 파일을 못 보내는 기기(PC 등): 종전처럼 받는 걸 기다렸다가 내려받는다(받은 결과는 기억). */
  function legacy(es, btn, all) {
    var label = btn.textContent; btn.disabled = true; btn.textContent = '저장 중…';
    Promise.all(es.map(function (e) { return startFull(e.no).p; })).then(function () {
      btn.disabled = false; btn.textContent = label;
      if (es.every(function (e) { return e.state === 'ready'; })) deliver(es, null, all); else toastErr(all ? MSG_ALL : MSG_ONE);
    });
  }
  function saveOne(no, btn) {
    var e = entryOf(no);
    if (e.state === 'ready') { deliver([e], btn, false); return; }
    if (!canShareFiles()) { legacy([e], btn, false); return; }
    ask([e], 'one');
  }
  function saveAll(btn) {
    var n = (st.info && st.info.count) || 0, es = []; for (var i = 1; i <= n; i++) es.push(entryOf(i));
    if (!es.length) return;
    if (es.every(function (e) { return e.state === 'ready'; })) { deliver(es, btn, true); return; }
    if (!canShareFiles()) { legacy(es, btn, true); return; }
    ask(es, 'all');
  }
  async function load(items) {
    clear();
    var it = items && items.length === 1 ? items[0] : null;   // 한 줄만(다건 묶음은 카드 없음)
    if (!it || it.rowIndex == null || !it.sheetId || !it.tabName || it.isSubmitted || it.isOrderPending) return;
    var my = ++st.seq; st.key = keyOf(it); st.item = { sheetId: it.sheetId, tabName: it.tabName, rowIndex: it.rowIndex };
    try {
      var r = await api('/api/submit/photo-bundle', st.item);
      if (my !== st.seq) return;
      if (!r.ok) return;   // 옛 서버(404)·권한·오류 = 아무것도 그리지 않는다
      var j = await r.json(); if (my !== st.seq || !j || j.ok === false || j.error) return;   // HTTP 200 으로 오는 오류 응답(error 필드)도 카드로 그리지 않는다
      st.state = j.state || 'off'; st.info = j; render();
      if (st.state === 'waiting') { clearTimeout(st.timer); st.timer = setTimeout(function () { if (my === st.seq) load(items); }, 60000); }   // 기다리는 동안 1분마다 다시 본다(사진이 오면 바로 나타난다)
    } catch (_) { /* 읽기 실패 = 카드 없음 · 제출 안 막음 */ }
  }
  /** 이 줄이 지금 「사진 준비 중」으로 잠겼나(화면 쪽 안내용 — 서버가 최종 방어) */
  function blocked(item) { return st.state === 'waiting' && (!item || keyOf(item) === st.key); }
  function message() { return '업체 사진이 아직 도착하지 않았어요. 사진이 오면 바로 받을 수 있어요.'; }
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('[data-pdsave],[data-pdall]'); if (!b || !host() || !host().contains(b)) return;
    if (b.hasAttribute('data-pdall')) saveAll(b); else saveOne(Number(b.getAttribute('data-pdsave')), b);
  });
  global.PhotoDist = { load: load, clear: clear, blocked: blocked, message: message, _state: function () { return st; } };
})(window);
