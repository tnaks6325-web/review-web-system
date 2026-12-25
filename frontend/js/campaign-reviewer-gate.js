/* ══════════════════════════════════════════════════════════════════════════
   campaign-reviewer-gate.js — 모집공고별 참여가능 리뷰어 관리(블랙리스트 건별) 공유 모달
   (migration 091 · 시안 frontend/docs/design-campaign-reviewer-gate.html)

   관리자 대시보드(admin.html)·리뷰웹시스템[3버전](workdesk.html)이 **이 한 벌**을 쓴다
   (모달 사본을 두면 두 화면이 계속 어긋난다 — recruit-modal.js와 같은 규율).

   ★ 2000여명 전체 로드 금지: 기본 화면 = 이 공고의 예외 목록(저장된 행만),
     나머지는 검색(이름/전화 뒤4자리/계좌번호)으로만 부른다(서버 LIMIT 50).
   ★ 체크박스 = 참여가능 / 해제 = 이 공고 참여불가(deny-list). 변경된 사람만 저장.
   ★ onclick 에는 배열 인덱스만 넘긴다 — 리뷰어 이름은 외부 문자열(XSS 규율).
   ★ 경로는 /api/trackb/* 하나 — admin_token·인트라넷 SSO 양쪽에서 그대로 닿는다
     (호스트별 재기준 불필요, 리뷰타입 정리와 같은 판단).
   ══════════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  var MAX_APPLY = 200;                        // 서버 applyGateChanges 한 번의 한도(MAX_CHANGES)와 같다
  var EP = '/api/trackb/campaigns/';           // + <id>/reviewer-gate[...]
  var S = { seq: 0, campId: null, title: '', items: [], staged: {}, data: null, msgType: 'closed', histOpen: false,
            src: _newSrc(),
            orderEx: null, orderExMsg: '', orderExBusy: false };

  // 「다른 공고 참여자 불러오기」 상태 — q=입력한 글자 · found=서버 검색 결과(foundQ 의 결과) · view=지금 그려진 목록(누른 순번의 기준) · hi=키보드로 짚은 줄
  function _newSrc() {
    return { open: false, list: null, sel: '', selTitle: '', msg: '', busy: false,
             q: '', found: null, foundQ: '', findErr: '', finding: false, limit: 0, show: false, view: [], hi: -1, n: 0, timer: null };
  }

  function _apiBase() {
    return (typeof API_BASE_URL !== 'undefined' && API_BASE_URL) ? API_BASE_URL : '';
  }
  function _headers() {
    var token = sessionStorage.getItem('admin_token') || localStorage.getItem('admin_token');
    var h = { 'Content-Type': 'application/json' };
    if (token) h['Authorization'] = 'Bearer ' + token;
    return h;
  }
  // 결정 472: 실패 문장은 api.js apiFailText 한 벌(「앞말 — 쉬운 이유 (원래 코드)」) — 없으면(검사 샌드박스 등) 「앞말 — 원문」
  function _rgFail(p, src, fb) {
    if (typeof apiFailText === 'function') return apiFailText(p, src, fb);
    var m = src == null ? '' : (typeof src === 'string' ? src : (src.message || src.error || '')); m = m || fb || '';
    return p ? p + (m ? ' — ' + m : '') : String(m);
  }
  // 결정 472: 실패는 작업보드 오류 창([확인]을 눌러야 닫힘 · [오류 내용 복사]) — 없는 화면은 종전 alert
  function _rgErr(m) { if (typeof window.toastErr === 'function') return window.toastErr(String(m == null ? '' : m)); alert(m); }
  function _esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  async function _get(path) {
    var r = await fetch(_apiBase() + path, { headers: _headers() });
    var j = await r.json().catch(function () { return null; });
    if (!j) throw new Error('HTTP ' + r.status);
    return j;
  }
  async function _post(path, body) {
    var r = await fetch(_apiBase() + path, { method: 'POST', headers: _headers(), body: JSON.stringify(body || {}) });
    var j = await r.json().catch(function () { return null; });
    if (!j) throw new Error('HTTP ' + r.status);
    return j;
  }

  /* ── 마운트(항상 body 직속 — 뷰 스크롤 컨테이너에 넣으면 오버레이가 흐름에 섞인다) ── */
  var CSS = ''
    + '#rgModal{position:fixed;inset:0;z-index:10050;display:flex;align-items:center;justify-content:center;background:rgba(15,23,42,.55)}'
    + '#rgModal .rg-box{background:var(--card,#fff);color:var(--t1,#1f2937);width:min(960px,94vw);max-height:92vh;display:flex;flex-direction:column;border-radius:14px;box-shadow:0 18px 60px rgba(0,0,0,.28);overflow:hidden}'
    + '#rgModal .rg-hd{display:flex;align-items:center;gap:10px;padding:13px 18px;border-bottom:1px solid var(--border,#e5e7eb);background:var(--bg2,#f9fafb);font-weight:700;font-size:.85rem}'
    + '#rgModal .rg-x{margin-left:auto;border:0;background:none;font-size:1.05rem;cursor:pointer;color:var(--t3,#9ca3af)}'
    + '#rgModal .rg-bd{padding:14px 18px;overflow:auto;font-size:.8rem}'
    + '#rgModal .rg-sum{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px}'
    + '#rgModal .rg-cell{background:var(--bg2,#f9fafb);border:1px solid var(--border,#e5e7eb);border-radius:10px;padding:6px 12px;font-size:.6875rem;color:var(--t3,#6b7280)}'
    + '#rgModal .rg-cell b{display:block;font-size:.95rem;color:var(--t1,#111827)}'
    + '#rgModal .rg-cell.red b{color:#dc2626}'
    + '#rgModal .rg-srch{display:flex;gap:8px;margin-bottom:10px}'
    + '#rgModal .rg-srch input{flex:1;border:1px solid var(--border,#d1d5db);border-radius:8px;padding:8px 12px;font-size:.78rem;background:var(--card,#fff);color:var(--t1,#111827)}'
    + '#rgModal .rg-btn{border:1px solid var(--border,#d1d5db);background:var(--card,#fff);color:var(--t1,#374151);border-radius:8px;padding:7px 13px;font-size:.74rem;font-weight:600;cursor:pointer}'
    + '#rgModal .rg-btn.pri{background:#10b981;border-color:#10b981;color:#fff}'
    + '#rgModal .rg-btn[disabled]{opacity:.45;cursor:default}'
    + '#rgModal table{width:100%;border-collapse:collapse;font-size:.76rem}'
    + '#rgModal th{background:var(--bg2,#f9fafb);color:var(--t3,#6b7280);font-size:.6875rem;text-align:left;padding:7px 8px;border-bottom:2px solid var(--border,#e5e7eb);white-space:nowrap}'
    + '#rgModal td{padding:8px;border-bottom:1px solid var(--border,#f1f5f9);vertical-align:middle}'
    + '#rgModal tr.rg-off td{background:rgba(254,226,226,.35)}'
    + '#rgModal .rg-bdg{display:inline-block;border-radius:6px;padding:2px 7px;font-size:.6875rem;font-weight:700}'
    + '#rgModal .rg-ok{background:#dcfce7;color:#15803d}#rgModal .rg-blk{background:#fee2e2;color:#b91c1c}'
    + '#rgModal .rg-gbl{background:#111827;color:#fff}#rgModal .rg-wr{background:#fef3c7;color:#b45309}'
    + '#rgModal .rg-gr{background:#f3f4f6;color:#6b7280}'
    + '#rgModal .rg-split{display:flex;gap:14px;align-items:flex-start}'
    + '#rgModal .rg-l{flex:1.8;min-width:0}#rgModal .rg-r{flex:1;min-width:230px}'
    + '#rgModal .rg-panel{background:var(--bg2,#f9fafb);border:1px solid var(--border,#e5e7eb);border-radius:10px;padding:10px 12px;margin-bottom:10px}'
    + '#rgModal .rg-radio{display:flex;gap:8px;align-items:flex-start;padding:8px 10px;border:1.5px solid var(--border,#e5e7eb);border-radius:8px;margin-bottom:8px;background:var(--card,#fff);cursor:pointer}'
    + '#rgModal .rg-radio.on{border-color:#10b981;background:rgba(240,253,244,.7)}'
    + '#rgModal .rg-radio b{display:block;font-size:.74rem}#rgModal .rg-radio small{color:var(--t3,#6b7280);font-size:.6875rem;line-height:1.45}'
    + '#rgModal .rg-src{position:relative;flex:1;min-width:0}'
    + '#rgModal .rg-src input{width:100%;box-sizing:border-box;padding-right:30px}'
    + '#rgModal .rg-src:after{content:"";position:absolute;right:13px;top:50%;width:6px;height:6px;margin-top:-5px;border:solid var(--t3,#6b7280);border-width:0 1.5px 1.5px 0;transform:rotate(45deg);pointer-events:none}'
    + '#rgModal .rg-src-list{position:absolute;left:0;right:0;top:calc(100% + 4px);z-index:5;max-height:300px;overflow:auto;background:var(--card,#fff);border:1px solid var(--border,#d1d5db);border-radius:8px;box-shadow:0 10px 30px rgba(0,0,0,.18);padding:4px}'
    + '#rgModal .rg-src-item{padding:7px 10px;border-radius:6px;font-size:.78rem;line-height:1.4;cursor:pointer;word-break:break-all}'
    + '#rgModal .rg-src-item.on{background:#007aff;color:#fff}'
    + '#rgModal .rg-src-foot{padding:7px 10px;font-size:.7rem;color:var(--t3,#6b7280)}'
    + '#rgModal .rg-note{font-size:.6875rem;color:var(--t3,#9ca3af);margin-top:6px;line-height:1.5}';

  function _mount() {
    if (document.getElementById('rgModal')) return;
    if (!document.getElementById('rgModalCss')) {
      var st = document.createElement('style'); st.id = 'rgModalCss'; st.textContent = CSS;
      document.head.appendChild(st);
    }
    var d = document.createElement('div');
    d.id = 'rgModal'; d.style.display = 'none';
    d.innerHTML = '<div class="rg-box"><div class="rg-hd">🚫 <span id="rgTitle"></span>'
      + '<button type="button" class="rg-x" onclick="ReviewerGate.close()">✕</button></div>'
      + '<div class="rg-bd" id="rgBody"></div></div>';
    d.addEventListener('click', function (e) { if (e.target === d) close(); });
    document.body.appendChild(d);
  }

  /* ── 열기/닫기 ── */
  async function open(campId, title) {
    _mount();
    S.campId = campId; S.seq++;     // 창을 새로 열 때마다 번호가 바뀐다 — 늦게 온 옛 응답을 버리는 기준(결정 498)
    S.title = title || (window._recruitCardTitles && window._recruitCardTitles[campId]) || campId;
    S.items = []; S.staged = {}; S.data = null; S.msgType = 'closed'; S.histOpen = false;
    clearTimeout(S.src.timer); S.src = _newSrc();
    S.orderEx = null; S.orderExMsg = ''; S.orderExBusy = false;
    document.getElementById('rgTitle').textContent = '타 공고 참여자 투입금지설정 — ' + S.title;
    document.getElementById('rgModal').style.display = 'flex';
    document.getElementById('rgBody').innerHTML = '<div style="padding:30px;text-align:center;color:#9ca3af">불러오는 중…</div>';
    try {
      var j = await _get(EP + encodeURIComponent(campId) + '/reviewer-gate');
      if (!j.ok) throw new Error(j.error || '조회 실패');
      S.data = j;
      S.orderEx = (j.orderExclusion && Array.isArray(j.orderExclusion.sourceOrders) && j.orderExclusion.sourceOrders.length) ? j.orderExclusion : null;   // 인트라넷 오더가 정한 이전 오더(결정 500)
      // 기본 화면 = 저장된 예외만 표에 올린다(전체 리뷰어 미로드)
      S.items = (j.blocks || []).concat(j.allows || []).map(function (r) {
        return { name: r.reviewer_name || '', phone8: r.phone8, phoneMasked: '***-' + String(r.phone8 || '').slice(-4),
                 accountTail: '', inGlobalBlacklist: false,
                 gate: { mode: r.mode, messageType: r.message_type }, history: null };
      });
      // ★ 전역 블랙리스트 자동 표시(Q1=B, 후속조치): 검색 없이 맨 위에 나타난다.
      //   전역 자동 차단은 꺼져 있으므로(옵트인) 기본은 참여가능 — 이 공고에서 차단하려면
      //   체크 해제 또는 [블랙리스트 모두 차단]. 이미 예외 행이 있는 사람은 그 행에 상태만 합친다.
      //   서버가 필드를 아예 안 실었으면(조회 실패·구버전) 구역을 그리지 않는다 — "블랙 0명" 위장 금지.
      if (Array.isArray(j.globalBlacklist)) {
        var byP8 = {};
        S.items.forEach(function (it, i) { byP8[it.phone8] = i; });
        var front = [];
        j.globalBlacklist.forEach(function (g) {
          if (byP8[g.phone8] != null) {
            var it = S.items[byP8[g.phone8]];
            it.inGlobalBlacklist = true;
            if (!it.history) it.history = g.history || null;
            if (!it.name) it.name = g.name || '';
          } else {
            front.push({ name: g.name || '', phone8: g.phone8, phoneMasked: g.phoneMasked || '',
                         accountTail: '', inGlobalBlacklist: true, gate: null, history: g.history || null });
          }
        });
        S.items = front.concat(S.items);   // 블랙리스트가 항상 위(사용자 확정 후속조치)
      }
      render();
    } catch (e) {
      // ★ 로딩 자리표시자를 깐 화면은 어떤 예외에도 종결시킨다(무한로딩 금지)
      document.getElementById('rgBody').innerHTML =
        '<div style="padding:24px;text-align:center;color:#b91c1c">' + _esc(_rgFail('불러오지 못했습니다', e))
        + '<br><br><button type="button" class="rg-btn" onclick="ReviewerGate.open(\'' + _esc(campId) + '\')">다시 시도</button></div>';
    }
  }
  function close() {
    var d = document.getElementById('rgModal');
    if (d) d.style.display = 'none';
  }

  /* ── 상태 계산: 체크 = 참여가능 ── */
  function _isChecked(it) {
    var st = S.staged[it.phone8];
    if (st) return st.mode !== 'block';
    return !(it.gate && it.gate.mode === 'block');
  }
  function _stagedCount() { return Object.keys(S.staged).length; }

  function _rowBadges(it) {
    var st = S.staged[it.phone8];
    var mode = st ? st.mode : (it.gate && it.gate.mode) || '';
    var mt = st ? st.messageType : (it.gate && (it.gate.messageType || it.gate.message_type)) || '';
    var out = '';
    if (mode === 'block') out += '<span class="rg-bdg rg-blk">차단' + (mt === 'policy' ? ' · 사유 고지' : ' · 마감 위장') + (st ? ' (변경)' : '') + '</span>';
    else if (mode === 'allow') out += '<span class="rg-bdg rg-ok">허용 예외' + (st ? ' (변경)' : '') + '</span>';
    else if (st && st.mode === 'clear') out += '<span class="rg-bdg rg-gr">기본으로 되돌림</span>';
    else out += '<span class="rg-bdg rg-gr">기본(참여가능)</span>';
    return out;
  }

  /* ── 렌더 ── */
  function render() {
    var d = S.data || {};
    var counts = d.counts || { block: 0, allow: 0 };
    var rows = S.items.map(function (it, i) {
      var checked = _isChecked(it);
      var hist = it.history
        ? '<span style="' + (it.history.level === 'bad' ? 'color:#dc2626;font-weight:600' : it.history.level === 'warn' ? 'color:#b45309;font-weight:600' : it.history.level === 'unknown' ? 'color:#9ca3af' : '') + '">' + _esc(it.history.label) + '</span>'
        : '<span style="color:#c4c9d4">—</span>';
      return '<tr class="' + (checked ? '' : 'rg-off') + '">'
        + '<td><input type="checkbox" ' + (checked ? 'checked' : '') + ' onclick="ReviewerGate._toggle(' + i + ')"></td>'
        + '<td><b>' + _esc(it.name || '(이름 없음)') + '</b></td>'
        + '<td>' + _esc(it.phoneMasked || '') + '</td>'
        + '<td>' + _esc(it.accountTail || '') + '</td>'
        + '<td>' + hist + '</td>'
        + '<td>' + (it.inGlobalBlacklist ? '<span class="rg-bdg rg-gbl">블랙리스트</span>' : '<span class="rg-bdg rg-ok">정상</span>') + '</td>'
        + '<td>' + _rowBadges(it) + '</td></tr>';
    }).join('');

    var histRows = (d.history || []).slice(0, 100).map(function (r) {
      var when = r.created_at ? new Date(r.created_at).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
      var what = r.released_at
        ? (r.mode === 'block' ? '차단 해제' : '허용 해제')
        : (r.mode === 'block' ? '차단 (' + (r.message_type === 'policy' ? '사유 고지' : '마감 위장') + ')' : '허용 예외');
      return '<tr><td>' + _esc(when) + '</td><td>' + _esc(r.reviewer_name || '') + ' (***-' + _esc(String(r.phone8 || '').slice(-4)) + ')</td>'
        + '<td>' + _esc(what) + '</td><td>' + _esc(r.released_at ? (r.released_by || '') : (r.created_by || '')) + '</td></tr>';
    }).join('');

    document.getElementById('rgBody').innerHTML =
      '<div class="rg-sum">'
      + '<div class="rg-cell">기본 상태<b style="color:#15803d">전원 참여가능</b>차단한 사람만 예외 저장</div>'
      + '<div class="rg-cell red">이 공고 차단<b>' + (counts.block | 0) + '명</b></div>'
      + '<div class="rg-cell">허용 예외<b>' + (counts.allow | 0) + '명</b>블랙리스트지만 이 공고는 허용</div>'
      + (Array.isArray(d.globalBlacklist)
          ? '<div class="rg-cell" style="border-color:#fca5a5">전역 블랙리스트<b style="color:#b91c1c">' + d.globalBlacklist.length + '명</b>아래 표 맨 위에 표시됨</div>'
            + '<div class="rg-cell" style="margin-left:auto;display:flex;align-items:center"><button type="button" class="rg-btn" style="border-color:#fca5a5;color:#b91c1c" onclick="ReviewerGate._blockAll()">🚫 블랙리스트 모두 차단</button></div>'
          : '<div class="rg-cell" style="margin-left:auto;border-color:#fcd34d;color:#b45309">전역 블랙리스트 조회 실패 — 표시 안 됨</div>')
      + '</div>'
      + _orderExHtml()
      + '<div class="rg-srch"><input id="rgQ" placeholder="이름 / 전화번호 뒤 4자리 / 등록 계좌번호 검색 (검색된 사람만 표에 추가됩니다)" onkeydown="if(event.key===\'Enter\')ReviewerGate._search()">'
      + '<button type="button" class="rg-btn" onclick="ReviewerGate._search()">🔍 검색</button></div>'
      + _srcHtml()
      + '<div class="rg-split"><div class="rg-l">'
      + '<table><tr><th style="width:30px">✓</th><th>이름</th><th>연락처</th><th>계좌</th><th>이전 리뷰</th><th>전역 상태</th><th>이 공고</th></tr>'
      + (rows || '<tr><td colspan="7" style="text-align:center;color:#9ca3af;padding:18px">예외 없음 — 검색으로 리뷰어를 찾아 체크를 해제하면 이 공고에서 차단됩니다</td></tr>')
      + '</table>'
      + '<div class="rg-note" id="rgMore"></div>'
      + '<div class="rg-note">체크 = 참여가능 / 해제 = 이 공고 참여불가 · <b>변경된 사람만 저장</b>됩니다. 차단은 새 참여 신청만 막고, 이미 잡힌 자리·제출완료 건은 유지됩니다.</div>'
      + '</div><div class="rg-r">'
      + '<div class="rg-panel"><div style="font-weight:700;font-size:.7rem;margin-bottom:8px">🔔 차단 시 안내 메시지 (이번에 해제한 인원에 적용)</div>'
      + '<div class="rg-radio' + (S.msgType === 'closed' ? ' on' : '') + '" onclick="ReviewerGate._msg(\'closed\')"><span>' + (S.msgType === 'closed' ? '🟢' : '⚪') + '</span><span><b>공고가 마감되었습니다</b><small>마감 위장 — 차단 사실을 드러내지 않습니다. [참여하기] 시점에 실제 마감 화면과 동일하게 보입니다.</small></span></div>'
      + '<div class="rg-radio' + (S.msgType === 'policy' ? ' on' : '') + '" onclick="ReviewerGate._msg(\'policy\')"><span>' + (S.msgType === 'policy' ? '🟢' : '⚪') + '</span><span><b>이전 리뷰 미작성 &amp; 리뷰 기한 경과</b><small>"이전 리뷰 미작성 또는 리뷰 기한 경과로 인해 공고 참여가 불가합니다." — 사유 고지형.</small></span></div></div>'
      + '<div class="rg-panel" style="font-size:.6875rem;color:#6b7280;line-height:1.55">블랙리스트 리뷰어도 체크하면 <b>이 공고만 허용</b>됩니다(건별 관리).<br>판정 기준(미작성/기한 경과 일수)은 설정탭 <b>블랙리스트 관리기준</b>에서 바꿉니다.</div>'
      + '<div style="display:flex;gap:8px;justify-content:flex-end">'
      + '<button type="button" class="rg-btn" onclick="ReviewerGate.close()">닫기</button>'
      + '<button type="button" class="rg-btn pri" ' + ((_stagedCount() && !S.orderExBusy) ? '' : 'disabled') + ' onclick="ReviewerGate._apply()">선택 적용 (변경 ' + _stagedCount() + '건)</button>'
      + '</div></div></div>'
      + '<div style="margin-top:14px"><button type="button" class="rg-btn" onclick="ReviewerGate._hist()">' + (S.histOpen ? '▾' : '▸') + ' 관리 이력</button>'
      + (S.histOpen ? '<table style="margin-top:8px"><tr><th>일시</th><th>리뷰어</th><th>변경</th><th>처리자</th></tr>' + (histRows || '<tr><td colspan="4" style="text-align:center;color:#9ca3af;padding:12px">이력 없음</td></tr>') + '</table>' : '')
      + '</div>';
  }

  /* ── 액션(전부 인덱스/내부 상태 기반 — 외부 문자열 onclick 보간 금지) ── */
  function _toggle(i) {
    if (S.orderExBusy) return;                           // 다시 맞추는 동안은 고치지 못하게 — 끝나면 창을 다시 읽어 저장 전 변경이 사라진다
    var it = S.items[i]; if (!it) return;
    var checked = _isChecked(it);
    if (checked) {
      // 참여가능 → 차단 스테이징(현재 선택된 메시지 유형)
      S.staged[it.phone8] = { phone8: it.phone8, name: it.name, mode: 'block', messageType: S.msgType };
    } else {
      var curMode = it.gate && it.gate.mode;
      if (S.staged[it.phone8] && !curMode) delete S.staged[it.phone8];                    // 방금 스테이징한 차단 취소
      else if (it.inGlobalBlacklist) S.staged[it.phone8] = { phone8: it.phone8, name: it.name, mode: 'allow' }; // 블랙리스트 → 건별 허용
      else S.staged[it.phone8] = { phone8: it.phone8, name: it.name, mode: 'clear' };     // 저장된 차단 해제
    }
    render();
  }
  function _msg(t) { S.msgType = t === 'policy' ? 'policy' : 'closed'; render(); }
  function _hist() { S.histOpen = !S.histOpen; render(); }

  async function _search() {
    if (S.orderExBusy) return;
    var q = (document.getElementById('rgQ') || {}).value || '';
    if (!q.trim()) return;
    var seq = S.seq;
    try {
      var j = await _get(EP + encodeURIComponent(S.campId) + '/reviewer-gate/search?q=' + encodeURIComponent(q));
      if (!j.ok) throw new Error(j.error || '검색 실패');
      if (seq !== S.seq) return;                          // 옛 창의 검색 결과는 버린다
      // 기존 표에 병합(같은 phone8은 검색 결과로 갱신 — 이력·전역 상태가 더 풍부)
      var byP8 = {};
      S.items.forEach(function (it, i) { byP8[it.phone8] = i; });
      (j.items || []).forEach(function (it) {
        if (byP8[it.phone8] != null) S.items[byP8[it.phone8]] = it;
        else S.items.push(it);
      });
      render();
      var more = document.getElementById('rgMore');
      if (more) more.textContent = j.hasMore ? '⚠ 결과가 50건을 넘습니다 — 검색어를 좁혀주세요(전체를 불러오지 않습니다)' : ('검색 결과 ' + (j.total | 0) + '건을 표에 추가했습니다');
    } catch (e) { _rgErr(_rgFail('검색 실패', e)); }
  }


  /* ── 다른 공고 참여자 불러오기(결정 498) — 읽기 전용 조회 후 「차단 표시」만 한다.
     ★ 저장은 종전 [선택 적용] 한 길 — 여기서는 S.staged 에 올릴 뿐이다(서버 쓰기 0).
     ★ 사람이 정한 상태는 덮지 않는다: 허용 예외(allow)·이미 차단·이번 창에서 직접 건드린 사람은 그대로 둔다. */
  function _srcHtml() {
    var o = S.src;
    var head = '<div class="rg-srch"><button type="button" class="rg-btn" onclick="ReviewerGate._srcToggle()">'
      + (o.open ? '▾' : '▸') + ' 다른 공고 참여자 불러오기</button>'
      + '<span class="rg-note" style="align-self:center;margin:0">이미 구매한 사람이 이 공고에 다시 들어오지 못하게 할 때</span></div>';
    if (!o.open) return head;
    var ph = o.busy && !o.list ? '불러오는 중…' : !o.list ? '공고 목록을 불러오지 못했습니다'
      : !o.list.length ? '불러올 다른 공고가 없습니다' : '공고를 고르거나 이름을 입력해 검색하세요';
    var off = o.busy || !o.list || !o.list.length;
    return head + '<div class="rg-srch"><div class="rg-src"><input id="rgSrcQ" type="text" autocomplete="off" role="combobox" aria-label="다른 공고 검색" aria-controls="rgSrcList" aria-expanded="false" placeholder="' + ph + '" value="' + _esc(o.sel ? o.selTitle : o.q) + '"' + (off ? ' disabled' : '')
      + ' oninput="ReviewerGate._srcInput(this.value)" onfocus="ReviewerGate._srcShow(true)" onclick="ReviewerGate._srcShow(true)" onblur="ReviewerGate._srcShow(false)" onkeydown="ReviewerGate._srcKey(event)">'
      + '<div id="rgSrcList" class="rg-src-list" role="listbox" style="display:none" onmousedown="event.preventDefault()"></div></div>'
      + '<button type="button" id="rgSrcBtn" class="rg-btn" ' + (o.sel && !o.busy ? '' : 'disabled') + ' onclick="ReviewerGate._srcLoad()">' + (o.busy && o.list ? '불러오는 중…' : '참여자를 차단으로 표시') + '</button></div>'
      + (o.msg ? '<div class="rg-note" style="margin:-4px 0 10px;color:var(--t1,#374151)">' + _esc(o.msg) + '</div>' : '');
  }

  /* ── 공고 이름 타이핑 검색(결정 519) ──
     ★ 타이핑 중에는 목록(#rgSrcList)만 바꾼다 — render() 로 창을 다시 그리면 입력칸이 갈려 한글 조합이 끊긴다.
     ★ 받아 둔 최근 목록은 바로 걸러 보이고, 잠깐 뒤 서버가 전체 공고에서 찾은 결과로 바꾼다.
     ★ 서버 결과도 같은 규칙으로 한 번 더 거른다 — 검색을 모르는 옛 서버는 최근 목록을 그대로 주기 때문.
     ★ 글자를 고치면 고른 공고를 푼다 — 칸에 보이는 이름과 실제로 불러올 공고가 달라지지 않게. */
  function _srcWords(q) { return String(q || '').toLowerCase().split(/\s+/).filter(Boolean); }
  function _srcMatch(c, words) {
    var name = String(c.title || '').toLowerCase().replace(/\s+/g, '');
    return words.every(function (w) { return name.indexOf(w) >= 0; });
  }
  function _srcPaint() {
    var o = S.src, box = document.getElementById('rgSrcList'), inp = document.getElementById('rgSrcQ');
    if (!box) return;
    var words = o.sel ? [] : _srcWords(o.q);
    var fromServer = words.length && o.found && o.foundQ === o.q;
    var all = fromServer ? o.found : (o.list || []);
    o.view = words.length ? all.filter(function (c) { return _srcMatch(c, words); }) : all;
    if (o.hi >= o.view.length) o.hi = o.view.length - 1;
    var foot = '';
    if (words.length && o.findErr) foot = o.findErr;
    else if (words.length && o.finding) foot = '찾는 중…';
    else if (!o.view.length) foot = '검색된 공고가 없습니다';
    else if (o.limit && all.length >= o.limit) foot = words.length
      ? '최근 ' + o.limit + '개까지만 보입니다. 이름을 더 입력해 좁혀 주세요.'
      : '최근 공고 ' + o.limit + '개입니다. 더 오래된 공고는 이름을 입력해 찾으세요.';
    box.innerHTML = o.view.map(function (c, i) {
      return '<div class="rg-src-item' + (i === o.hi ? ' on' : '') + '" role="option" aria-selected="' + (i === o.hi) + '" onmousemove="ReviewerGate._srcHi(' + i + ')" onclick="ReviewerGate._srcPick(' + i + ')">'
        + _esc(c.title || c.id) + ' · 참여 ' + (c.joined | 0) + '명</div>';
    }).join('') + (foot ? '<div class="rg-src-foot">' + _esc(foot) + '</div>' : '');
    box.style.display = o.show ? 'block' : 'none';
    if (inp) inp.setAttribute('aria-expanded', o.show ? 'true' : 'false');
  }
  function _srcShow(on) {
    var inp = document.getElementById('rgSrcQ');
    if (on && S.src.sel && inp) {                          // 고른 이름 뒤에 글자가 붙지 않게 전체를 잡는다
      inp.select();
      setTimeout(function () { if (S.src.sel && document.getElementById('rgSrcQ') === inp && document.activeElement === inp) inp.select(); }, 0);   // 사파리는 클릭 처리가 끝난 뒤 선택을 풀어 버려 한 번 더 잡는다
    }
    if (S.src.show === !!on) return;
    S.src.show = !!on; S.src.hi = (on && !S.src.sel && _srcWords(S.src.q).length) ? 0 : -1;
    _srcPaint();
  }
  function _srcHi(i, scroll) {
    var o = S.src, box = document.getElementById('rgSrcList');
    if (!box || o.hi === i) return;
    o.hi = i;
    var rows = box.querySelectorAll('.rg-src-item');
    for (var k = 0; k < rows.length; k++) { rows[k].classList.toggle('on', k === i); rows[k].setAttribute('aria-selected', String(k === i)); }
    if (scroll && rows[i]) {                               // 목록 안에서만 굴린다(창은 움직이지 않는다)
      var r = rows[i];
      if (r.offsetTop < box.scrollTop) box.scrollTop = r.offsetTop - 4;
      else if (r.offsetTop + r.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = r.offsetTop + r.offsetHeight - box.clientHeight + 4;
    }
  }
  function _srcInput(v) {
    var o = S.src, seq = S.seq, n = ++o.n;                // 글자가 바뀌면 앞선 검색의 응답은 버린다
    clearTimeout(o.timer);
    o.q = String(v || ''); o.sel = ''; o.selTitle = ''; o.findErr = ''; o.show = true;
    var words = _srcWords(o.q);
    o.hi = words.length ? 0 : -1; o.finding = !!words.length;
    var btn = document.getElementById('rgSrcBtn'); if (btn) btn.disabled = true;
    _srcPaint();
    if (!words.length) return;
    o.timer = setTimeout(async function () {
      var q = o.q, found = null, err = '';
      try {
        var j = await _get(EP + encodeURIComponent(S.campId) + '/reviewer-gate/import-sources?q=' + encodeURIComponent(q));
        if (!j.ok) throw new Error(j.error || '조회 실패');
        found = j.items || [];
      } catch (e) { err = _rgFail('검색하지 못했습니다', e); }
      if (seq !== S.seq || n !== o.n) return;             // 창이 바뀌었거나 그 사이 글자를 더 쳤다 — 옛 응답은 버린다
      o.finding = false; o.findErr = err;
      if (found) { o.found = found; o.foundQ = q; }
      if (o.hi < 0) o.hi = 0;                             // 받아 둔 목록에 없던 공고가 이제 왔으면 맨 위를 짚는다(Enter 로 바로 고르게) — 비어 있으면 _srcPaint 가 되돌린다
      _srcPaint();
    }, 250);
  }
  function _srcKey(e) {
    if (e.isComposing || e.keyCode === 229) return;        // 한글 조합 중의 Enter·화살표는 글자 확정용이다
    var o = S.src, last = o.view.length - 1;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!o.show) { _srcShow(true); return; }
      if (last >= 0) _srcHi(e.key === 'ArrowDown' ? Math.min(last, o.hi + 1) : Math.max(0, o.hi - 1), true);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (o.show && o.hi >= 0) _srcPick(o.hi);
    } else if (e.key === 'Escape' && o.show) { e.preventDefault(); e.stopPropagation(); _srcShow(false); }
  }
  async function _srcToggle() {
    S.src.open = !S.src.open;
    render();
    if (S.src.open && !S.src.list) {
      var seq = S.seq, src = S.src;                       // 이 창·이 공고 기준으로만 결과를 받는다
      src.busy = true; render();
      try {
        var j = await _get(EP + encodeURIComponent(S.campId) + '/reviewer-gate/import-sources');
        if (!j.ok) throw new Error(j.error || '조회 실패');
        if (seq !== S.seq) return;                        // 그 사이 창이 닫혔거나 다른 공고로 열림 — 옛 응답은 버린다
        src.list = j.items || []; src.limit = j.limit | 0;
      } catch (e) { if (seq !== S.seq) return; src.msg = _rgFail('공고 목록을 불러오지 못했습니다', e); }
      src.busy = false; render();
    }
  }
  function _srcPick(i) {                                   // 화면에 그려진 목록의 순번만 받는다(외부 문자열 onclick 보간 금지)
    var o = S.src, c = o.view[i];
    if (!c || o.busy) return;
    clearTimeout(o.timer); o.n++;                          // 고른 뒤 도착하는 검색 응답이 목록을 다시 열지 않게
    o.sel = c.id; o.selTitle = c.title || c.id; o.q = ''; o.finding = false; o.findErr = ''; o.show = false; o.hi = -1; o.msg = '';
    render();
    var btn = document.getElementById('rgSrcBtn'); if (btn) btn.focus();
  }
  async function _srcLoad() {
    var o = S.src, seq = S.seq;
    if (!o.sel || o.busy || S.orderExBusy) return;
    o.busy = true; o.msg = ''; render();
    try {
      var j = await _get(EP + encodeURIComponent(S.campId) + '/reviewer-gate/import/' + encodeURIComponent(o.sel));
      if (!j.ok) throw new Error(j.error || '조회 실패');
      if (seq !== S.seq) return;                          // 그 사이 창이 닫혔거나 다른 공고로 열림 — 옛 응답은 버린다(남의 공고에 섞이지 않게)
      var byP8 = {};
      S.items.forEach(function (it, i) { byP8[it.phone8] = i; });
      var marked = 0, kept = 0, over = 0;
      (j.items || []).forEach(function (r) {
        var idx = byP8[r.phone8];
        var it;
        if (idx == null) {
          it = { name: r.name || '', phone8: r.phone8, phoneMasked: r.phoneMasked || '', accountTail: '', inGlobalBlacklist: false,
                 gate: r.gateMode ? { mode: r.gateMode, messageType: '' } : null, history: null };
          S.items.push(it); byP8[r.phone8] = S.items.length - 1;
        } else { it = S.items[idx]; if (!it.name) it.name = r.name || ''; }
        var cur = S.staged[r.phone8] ? S.staged[r.phone8].mode : ((it.gate && it.gate.mode) || r.gateMode || '');
        if (cur) { kept++; return; }                       // 이미 차단·허용 예외·이번 창에서 직접 바꾼 사람 = 그대로
        if (_stagedCount() >= MAX_APPLY) { over++; return; }   // 저장 한 번의 한도 — 넘는 사람은 표시하지 않고 알린다(조용히 잘리지 않게)
        S.staged[r.phone8] = { phone8: r.phone8, name: it.name, mode: 'block', messageType: S.msgType };
        marked++;
      });
      var msg;
      if (!(j.items || []).length) msg = '그 공고에는 불러올 참여자가 없습니다.';
      else if (marked) {
        msg = '참여자 ' + (j.total | 0) + '명 중 ' + marked + '명을 차단으로 표시했습니다'
          + (kept ? ' (이미 차단·허용 예외로 정해진 ' + kept + '명은 그대로)' : '') + '. 아직 저장 전입니다 — 아래 [선택 적용]을 눌러야 저장됩니다.';
      } else if (over) msg = '저장할 변경이 이미 ' + MAX_APPLY + '건이라 더 표시하지 않았습니다 — 먼저 [선택 적용]으로 저장한 뒤 다시 불러와 주세요.';
      else msg = '참여자 ' + (j.total | 0) + '명 모두 이미 차단·허용 예외로 정해져 있어 새로 표시할 사람이 없습니다.';
      if (marked && (over || j.capped)) msg += ' ⚠ 한 번에 저장할 수 있는 ' + MAX_APPLY + '명을 넘는 사람은 표시하지 않았습니다 — [선택 적용]으로 저장한 뒤 다시 불러오면 나머지가 이어서 나옵니다.';
      o.msg = msg;
    } catch (e) { if (seq !== S.seq) return; o.msg = _rgFail('참여자를 불러오지 못했습니다', e); }
    o.busy = false; render();
  }

  /* ── 인트라넷 오더가 정한 「타 공고 참여자 투입금지」 안내 + [오더 기준으로 다시 맞추기](결정 500) ──
     ★ 자동 차단은 공고를 만들 때·오더를 고칠 때 걸린다. 이전 공고에 새 참여자가 들어왔거나 자동 설정이 실패했으면 여기서 다시 맞춘다.
     ★ 직원이 정한 차단·허용 예외는 건드리지 않는다(서버 규칙). */
  function _orderExHtml() {
    var o = S.orderEx;
    if (!o) return '';
    var list = (o.sourceOrders || []).map(function (x) {
      return '<b>' + _esc(x.title || '(제목 없음)') + '</b>' + (x.hasCampaign ? '' : ' <span style="color:#b45309">(아직 공고가 없어 막을 참여자 없음)</span>');
    }).join(' · ');
    return '<div class="rg-note" style="margin:0 0 10px;padding:9px 12px;border:1px solid var(--border,#e5e7eb);border-radius:10px;background:var(--bg2,#f9fafb);color:var(--t1,#374151);font-size:.74rem">'
      + '인트라넷 오더에서 정한 투입금지 — 아래 오더의 참여자는 이 공고에 자동으로 참여 불가입니다.<br>' + list
      + '<div style="margin-top:7px"><button type="button" class="rg-btn" ' + (S.orderExBusy ? 'disabled' : '') + ' onclick="ReviewerGate._orderSync()">' + (S.orderExBusy ? '맞추는 중…' : '오더 기준으로 다시 맞추기') + '</button>'
      + (S.orderExMsg ? ' <span style="margin-left:8px">' + _esc(S.orderExMsg) + '</span>' : '') + '</div></div>';
  }
  async function _orderSync() {
    if (S.orderExBusy) return;
    if (_stagedCount()) { _rgErr('저장하지 않은 변경이 있습니다. [선택 적용]으로 먼저 저장한 뒤 맞춰 주세요.'); return; }   // 다시 읽으면 저장 전 변경이 사라진다
    var seq = S.seq, campId = S.campId;
    S.orderExBusy = true; S.orderExMsg = ''; render();
    try {
      var j = await _post(EP + encodeURIComponent(campId) + '/reviewer-gate/order-exclusion-sync', {});
      if (!j.ok) throw new Error(j.error || '맞추기 실패');
      if (seq !== S.seq) return;                          // 그 사이 창이 바뀜 — 옛 응답은 버린다
      S.orderExBusy = false;
      await open(campId, S.title);                       // 서버 상태로 표를 다시 읽는다
      S.orderExMsg = '새로 ' + (j.added | 0) + '명을 차단했고 ' + (j.released | 0) + '명을 풀었습니다.';
      render();
    } catch (e) {
      if (seq !== S.seq) return;
      S.orderExBusy = false; S.orderExMsg = _rgFail('맞추지 못했습니다', e); render();
    }
  }

  async function _apply() {
    if (S.orderExBusy) return;
    var changes = Object.keys(S.staged).map(function (k) { return S.staged[k]; });
    if (!changes.length) return;
    if (changes.length > MAX_APPLY) {                   // 서버는 한도 밖을 조용히 자르므로, 저장하지 않고 변경은 그대로 둔다
      _rgErr('한 번에 ' + MAX_APPLY + '건까지만 저장할 수 있습니다(지금 ' + changes.length + '건). 일부를 체크로 되돌려 ' + MAX_APPLY + '건 이하로 줄인 뒤 저장해 주세요.');
      return;
    }
    var lines = changes.map(function (c) {
      var what = c.mode === 'block' ? ('차단 (' + (c.messageType === 'policy' ? '사유 고지' : '마감 위장') + ')')
        : c.mode === 'allow' ? '허용 예외' : '기본으로 되돌림';
      return '· ' + (c.name || '') + ' (***-' + String(c.phone8).slice(-4) + ') → ' + what;
    });
    if (!confirm('아래 변경을 적용할까요?\n\n' + lines.join('\n') + '\n\n차단은 새 참여 신청만 막습니다(이미 잡힌 자리·제출완료 유지).')) return;
    try {
      var j = await _post(EP + encodeURIComponent(S.campId) + '/reviewer-gate', { changes: changes });
      if (!j.ok) throw new Error(j.error || '저장 실패');
      S.staged = {};
      S.data = j;
      // 표의 게이트 상태를 서버 결과로 재동기화
      var act = {};
      (j.blocks || []).concat(j.allows || []).forEach(function (r) { act[r.phone8] = { mode: r.mode, messageType: r.message_type }; });
      S.items.forEach(function (it) { it.gate = act[it.phone8] || null; });
      render();
      alert('적용했습니다 (차단 ' + ((j.counts || {}).block | 0) + '명 · 허용 예외 ' + ((j.counts || {}).allow | 0) + '명)');
    } catch (e) { _rgErr(_rgFail('저장 실패', e)); }
  }

  /* [블랙리스트 모두 차단] — 전역 블랙리스트 중 아직 차단/허용 예외가 아닌 인원을 일괄 스테이징.
     ★ 사람이 명시한 허용 예외(allow)는 덮지 않는다(건별 허용은 의도된 결정 — 조용한 되돌림 금지).
     저장은 여전히 [선택 적용] confirm 경유(즉시 서버 반영 아님). */
  function _blockAll() {
    if (S.orderExBusy) return;
    var n = 0;
    S.items.forEach(function (it) {
      if (!it.inGlobalBlacklist) return;
      var st = S.staged[it.phone8];
      var mode = st ? st.mode : (it.gate && it.gate.mode) || '';
      if (mode === 'block' || mode === 'allow') return;
      S.staged[it.phone8] = { phone8: it.phone8, name: it.name, mode: 'block', messageType: S.msgType };
      n++;
    });
    if (!n) { alert('추가로 차단할 블랙리스트 인원이 없습니다(이미 차단됐거나 허용 예외로 지정됨).'); return; }
    render();
  }

  window.ReviewerGate = { open: open, close: close, _toggle: _toggle, _msg: _msg, _hist: _hist, _search: _search, _apply: _apply, _blockAll: _blockAll,
                          _srcToggle: _srcToggle, _srcPick: _srcPick, _srcLoad: _srcLoad, _srcInput: _srcInput, _srcShow: _srcShow, _srcHi: _srcHi, _srcKey: _srcKey, _orderSync: _orderSync };
})();
