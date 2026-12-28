/**
 * photo-dist-reviewer.js — 리뷰어 「받은 사진」 카드 (포토사진 분배 1단계 · 결정 511)
 *
 * 「리뷰 캡처 제출」 화면(search.html screenSubmit)에서, 리뷰를 쓸 차례가 된 포토리뷰 줄에만 카드가 얹힌다:
 *   ① 받은 사진이 있어요(보기 · 사진마다 [저장] · [사진 N장 모두 저장]) ② 사진 준비 중 — N일 남음(제출 잠금) ③ 기한이 지나 텍스트 리뷰로 작성해 주세요(제출 허용 · 텍스트 자율리뷰 자동 전환)
 * ★ 본인 줄에서만 보인다 — 서버 `POST /api/submit/photo-bundle` · `/photo-image`(리뷰어 세션 + 줄 소유 확인). 사진은 **헤더 인증 fetch → blob 주소**(공개 사진 통로·주소·파일 번호 없음).
 * ★ 서버가 `off`(사진을 안 쓰는 작업 · 스위치 꺼짐 · 읽기 실패 · 옛 서버 404)로 답하면 **아무것도 그리지 않는다** — 「사진 준비 중」으로 꾸미지 않는다(모르면 안 보임 · 제출 안 막음).
 * ★ 제출 잠금은 서버가 최종 방어(409 photo_waiting) — 여기서는 버튼·안내를 맞출 뿐이다.
 * ★ 한 줄만(다건 묶음 제출 화면은 카드 없음). 디자인: 기존 .pane-card·.notice-card 모양 그대로(↗ 화살표·이니셜 아바타·줄바꿈 알약 없음).
 */
(function (global) {
  'use strict';
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var st = { key: '', seq: 0, state: 'off', info: null, urls: [], timer: null, item: null };
  var keyOf = function (it) { return it ? [it.sheetId, it.tabName, it.rowIndex].join('|') : ''; };
  var host = function () { return document.getElementById('photoDistHost'); };
  var api = function (path, body) {
    return fetch((typeof API_BASE_URL !== 'undefined' ? API_BASE_URL : '') + path, { method: 'POST', cache: 'no-store', headers: Object.assign({ 'Content-Type': 'application/json' }, typeof _getAuthHeaders === 'function' ? _getAuthHeaders() : {}), body: JSON.stringify(body) });
  };
  function revoke() { st.urls.forEach(function (u) { try { URL.revokeObjectURL(u); } catch (_) {} }); st.urls = []; }
  function lockButtons(on) {
    ['btnSubmit', 'btnToReceipt'].forEach(function (id) { var b = document.getElementById(id); if (!b) return; if (on) { b.setAttribute('data-pdlock', '1'); b.disabled = true; } else if (b.getAttribute('data-pdlock') === '1') { b.removeAttribute('data-pdlock'); b.disabled = false; } });
  }
  function clear() { st.seq++; revoke(); clearTimeout(st.timer); st.state = 'off'; var h = host(); if (h) h.innerHTML = ''; lockButtons(false); }
  function wrap(inner) { return '<div class="pane-card pdcard" style="margin-bottom:10px">' + inner + '</div>'; }
  function render() {
    var h = host(); if (!h) return; var s = st.info || {};
    if (st.state === 'assigned') {
      var n = s.count || 0, tiles = '';
      for (var i = 1; i <= n; i++) tiles += '<div class="pdi" style="position:relative;min-width:0"><img data-pdn="' + i + '" alt="받은 사진 ' + i + '" style="width:100%;aspect-ratio:1/1;object-fit:cover;border-radius:10px;background:#F2F4F7;display:block"><span style="position:absolute;left:6px;top:6px;font-size:.69rem;font-weight:700;color:#fff;background:rgba(0,0,0,.55);border-radius:6px;padding:0 6px;line-height:18px">' + i + '</span><button type="button" data-pdsave="' + i + '" style="display:block;width:100%;margin-top:6px;font:inherit;font-size:.78rem;font-weight:600;color:#1f4fa3;background:#f4f1ea;border:0;border-radius:9px;padding:7px 0;cursor:pointer">저장</button></div>';
      h.innerHTML = wrap('<h2 style="margin:0 0 3px;font-size:1rem;font-weight:700;letter-spacing:0">받은 사진 ' + n + '장</h2><p class="sub" style="margin:0 0 12px;font-size:.8rem;line-height:1.5">이 사진으로 포토 리뷰를 작성해 주세요. 휴대폰에 저장해서 쓰시면 돼요.</p>' +
        '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(148px,1fr));gap:8px">' + tiles + '</div>' +
        '<button type="button" data-pdall="1" style="display:flex;align-items:center;justify-content:center;width:100%;font:inherit;font-size:.88rem;font-weight:700;color:#1f4fa3;background:#f4f1ea;border:0;border-radius:13px;padding:12px 16px;margin-top:10px;cursor:pointer">사진 ' + n + '장 모두 저장</button>' +
        '<p style="margin:8px 0 0;font-size:.74rem;color:#667085;line-height:1.5">사진을 길게 누르면 휴대폰 사진첩에 저장할 수도 있어요.</p>');
      lockButtons(false); loadThumbs(n);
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
    var t = st.item, my = st.seq, i = 1;
    var run = function () {
      if (my !== st.seq || i > n) return; var no = i++;
      api('/api/submit/photo-image', { sheetId: t.sheetId, tabName: t.tabName, rowIndex: t.rowIndex, no: no, thumb: true })
        .then(function (r) { if (!r.ok) throw new Error('x'); return r.blob(); })
        .then(function (b) { if (/json/i.test(b.type || '')) throw new Error('x'); if (my !== st.seq) return;   /* HTTP 200 으로 오는 오류 응답(JSON)은 사진이 아니다 */ var u = URL.createObjectURL(b); st.urls.push(u); var im = document.querySelector('#photoDistHost img[data-pdn="' + no + '"]'); if (im) im.src = u; })
        .catch(function () { /* 못 불러온 사진은 빈 칸 — [저장]을 누르면 다시 시도 */ }).then(run);
    };
    run(); run();
  }
  async function fetchFull(no) {
    var t = st.item; var r = await api('/api/submit/photo-image', { sheetId: t.sheetId, tabName: t.tabName, rowIndex: t.rowIndex, no: no, download: true });
    if (!r.ok) throw new Error('사진을 불러오지 못했어요');
    var b = await r.blob(); if (/json/i.test(b.type || '')) throw new Error('사진을 불러오지 못했어요');   // HTTP 200 으로 오는 오류 응답(JSON)을 사진 파일로 저장하지 않는다
    return b;
  }
  async function saveOne(no, btn) {
    var label = btn && btn.textContent; if (btn) { btn.disabled = true; btn.textContent = '저장 중…'; }
    try {
      var blob = await fetchFull(no), name = 'photo-' + no + '.jpg', file = null;
      try { file = new File([blob], name, { type: blob.type || 'image/jpeg' }); } catch (_) { file = null; }
      if (file && navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file] }); }   // 폰: 공유창에서 「사진 저장」
      else { var u = URL.createObjectURL(blob), a = document.createElement('a'); a.href = u; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(u); }, 4000); }
    } catch (e) { if (!(e && e.name === 'AbortError') && typeof showToast === 'function') showToast('사진을 저장하지 못했어요. 잠시 뒤 다시 눌러 주세요.', 'error'); }
    if (btn) { btn.disabled = false; btn.textContent = label || '저장'; }
  }
  async function saveAll(btn) {
    var n = (st.info && st.info.count) || 0, label = btn.textContent; btn.disabled = true; btn.textContent = '저장 중…';
    try {
      var files = [];
      for (var i = 1; i <= n; i++) { var b = await fetchFull(i); files.push(new File([b], 'photo-' + i + '.jpg', { type: b.type || 'image/jpeg' })); }
      if (navigator.canShare && navigator.canShare({ files: files })) await navigator.share({ files: files });
      else for (var j = 0; j < files.length; j++) { var u = URL.createObjectURL(files[j]), a = document.createElement('a'); a.href = u; a.download = files[j].name; document.body.appendChild(a); a.click(); a.remove(); setTimeout((function (x) { return function () { URL.revokeObjectURL(x); }; })(u), 4000); await new Promise(function (r) { setTimeout(r, 350); }); }
    } catch (e) { if (!(e && e.name === 'AbortError') && typeof showToast === 'function') showToast('사진을 모두 저장하지 못했어요. 사진마다 [저장]을 눌러 주세요.', 'error'); }
    btn.disabled = false; btn.textContent = label;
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
