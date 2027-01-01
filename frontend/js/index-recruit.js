/**
 * 공고 관리 API 베이스 — 화면마다 도달 가능한 경로가 다르다.
 *   · 관리자 대시보드 : /api/campaign/admin      (adminOrMaster)
 *   · 리뷰웹시스템[3버전]     : /api/trackb/campaigns    (내부인 열람 + 공고 편집 게이트 = 내부 직원 전원(결정 380), 같은 핸들러에 위임)
 * ★ 두 네임스페이스는 **경로 모양이 동일**해서 베이스 문자열만 갈아끼우면 된다 —
 *   이 파일을 포크하지 않고 두 화면이 같은 발행·수정 로직을 쓰는 유일한 방법.
 */
// 결정 472: 실패 문장은 api.js apiFailText 한 벌(「앞말 — 쉬운 이유 (원래 코드)」) — 없으면(검사 샌드박스 등) 「앞말 — 원문」
function _irFail(p, src, fb) {
  if (typeof apiFailText === 'function') return apiFailText(p, src, fb);
  var m = src == null ? '' : (typeof src === 'string' ? src : (src.message || src.error || '')); m = m || fb || '';
  return p ? p + (m ? ' — ' + m : '') : String(m);
}

function _campApi(path) {
  const configured = (typeof window !== 'undefined' && window.CAMPAIGN_ADMIN_API) || '';
  const onWorkdesk = typeof location !== 'undefined' && /^\/workdesk(?:\/|$)/.test(location.pathname || '');
  const base = configured || (onWorkdesk ? '/api/trackb/campaigns' : '/api/campaign/admin');
  return API_BASE_URL + base + (path || '');
}

/**
 * 작업오더에서 만든 공고의 역방향 링크를 저장한다.
 * 인트라넷 SSO로 열린 workdesk는 /api/trackb/* 만 접근 가능하므로,
 * 공고 API가 Track B를 쓰는 경우 같은 네임스페이스의 위임 경로를 사용한다.
 */
async function _linkPrefilledWorkOrder(orderId, campaignId) {
  const configured = (typeof window !== 'undefined' && window.CAMPAIGN_ADMIN_API) || '';
  const pathName = typeof location !== 'undefined' ? (location.pathname || '') : '';
  const onWorkdesk = /^\/workdesk(?:\.html)?(?:\/|$)/.test(pathName);
  const useTrackB = onWorkdesk || configured.indexOf('/api/trackb/') >= 0;
  const path = useTrackB ? '/api/trackb/work-orders/update' : '/api/order/admin/update';
  const res = await fetch(API_BASE_URL + path, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ..._getAuthHeaders() },
    body: JSON.stringify({ id: orderId, linked_campaign_id: campaignId }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.ok) {
    throw new Error(body.error || `작업오더 연결 실패 (HTTP ${res.status})`);
  }
  return body;
}

/* ═══════════════════════════════════════
   모집공고 관리 — 전역 상태
═══════════════════════════════════════ */
let _recruitEditId   = null;   // 수정 중인 공고 ID (null = 신규)
let _woPrefillOrderId = null;  // 작업오더에서 프리필로 열렸을 때 그 오더 id (저장 후 역연결용)
let _recruitBadges   = [];     // 현재 편집 중인 배지 목록
let _recruitTabList  = [];     // 인덱스 탭 목록 캐시 [{sheetId, tabName, displayName}]

/* ─── 탭 진입 시 자동 로드 — switchAdminTab 원본에 통합됨 ─── */

/* ═══════════════════════════════════════
   공고 목록 로드
═══════════════════════════════════════ */
/* 삭제 모드 상태 — 켰을 때만 카드를 고를 수 있다(평상시 카드에는 삭제 수단이 없음) */
/* ★ 130 보관함 보기 — 켜면 보관한 공고만 표시(끄면 보관하지 않은 공고만).
   서버가 두 갈래를 모두 거르므로(admin/list `?archived=1`) 화면은 상태만 들고 있는다. */
window._recruitArchivedView = false;
window._recruitDelMode = false;
window._recruitDelPicked = window._recruitDelPicked || new Set();
let _recruitLastList = [];

async function loadRecruitList() {
  const wrap = document.getElementById("recruitListWrap");
  /* ★ 목록 컨테이너가 없는 화면에서 열린 모달(리뷰웹시스템[3버전] 홈 작업목록 → [공고])이
     저장 후 이 함수를 부르면 여기서 TypeError 가 나고, saveRecruit 의 catch 가 그것을
     **"저장 오류"로 표시**한다 — 실제로는 저장에 성공했는데도. 그릴 곳이 없으면 조용히 넘긴다
     (그 화면의 갱신은 CAMP_ON_SAVED 훅이 담당). */
  if (!wrap) return;
  wrap.innerHTML = `<div style="padding:40px;text-align:center;color:var(--t3)"><i class="fas fa-circle-notch fa-spin"></i> 불러오는 중...</div>`;
  try {
    const res  = await fetch(_campApi("/list") + (window._recruitArchivedView ? "?archived=1" : ""), {
      headers: _getAuthHeaders()
    });
    const json = await res.json();
    /* ★ 결정 460: 서버가 실패를 돌려준 응답(ok:false·목록 칸 없음)을 「등록된 공고가 없습니다」로 그리지 않는다 —
       진짜 빈 목록(data: [])만 「없습니다」다(결정 430 공유 공고목록과 같은 규율). */
    if (!res.ok || !json || json.ok === false || !Array.isArray(json.data)) throw new Error("list_failed");
    const list = json.data;
    _recruitLastList = list;
    /* 보관 건수 — 목록에서 빠진 공고가 몇 건인지 말한다(조용히 사라지면 "공고가 없어졌다"가 된다).
       ★ null(구버전 백엔드·조회 실패)이면 버튼에 숫자를 붙이지 않는다(0 으로 위장 금지). */
    window._recruitArchivedCount = (typeof json.archivedCount === 'number') ? json.archivedCount : null;
    _syncArchiveBtn();
    if (json.serverNow && window.CampCards) CampCards.setServerNow(json.serverNow);
    if (list.length === 0) {
      wrap.innerHTML = window._recruitArchivedView
        ? `<div style="padding:40px;text-align:center;color:var(--t4);font-size:.85rem"><i class="fas fa-box-archive" style="font-size:1.5rem;display:block;margin-bottom:10px;opacity:.3"></i>보관한 공고가 없습니다.<br><small>끝난 공고는 카드 [⋯] → [📦 보관]으로 목록에서 내릴 수 있어요.</small></div>`
        : `<div style="padding:40px;text-align:center;color:var(--t4);font-size:.85rem"><i class="fas fa-bullhorn" style="font-size:1.5rem;display:block;margin-bottom:10px;opacity:.3"></i>등록된 공고가 없습니다.<br><small>우측 상단 [공고 등록] 버튼을 눌러 첫 공고를 작성해보세요.</small></div>`;
      return;
    }
    _renderRecruitCards(list);
  } catch(e) {
    // ★ 결정 460: 영어 오류 원문("Unexpected token '<'…"·"Failed to fetch") 대신 쉬운 안내 + [다시 시도].
    try { console.warn('[recruit list]', e); } catch (_) {}
    wrap.innerHTML = `<div style="padding:30px;text-align:center;color:var(--err)"><i class="fas fa-exclamation-circle"></i> 공고 목록을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.<br><button type="button" class="btn" style="margin-top:12px" onclick="loadRecruitList()">다시 시도</button></div>`;
  }
}
// workdesk.html is an inline runtime and can be evaluated before this file in a
// different script scope. Publish the shared loader explicitly so its refresh
// path never relies on an implicit global function binding.
window.loadRecruitList = loadRecruitList;

/* ═══════════════════════════════════════
   공고 카드 렌더 — 리뷰어 홈과 **같은 모듈**(campaign-cards.js)로 그린다.
   따로 만들면 두 화면이 계속 어긋나므로 단일 출처로 묶었다.
   관리자에게만 ⭐·게이지 분해(확정/진행중)·스펙 줄·액션 바가 더해진다.
═══════════════════════════════════════ */
function _renderRecruitCards(list) {
  const wrap = document.getElementById("recruitListWrap");
  if (!wrap) return;
  if (!window.CampCards) {   // 모듈 미로드 시 빈 화면 대신 안내(무음 실패 방지)
    wrap.innerHTML = `<div style="padding:30px;text-align:center;color:var(--err)">카드 모듈을 불러오지 못했습니다. 새로고침해 주세요.</div>`;
    return;
  }
  const del = window._recruitDelMode;
  window._recruitCardTitles = window._recruitCardTitles || {};
  const html = list.map(c => {
    window._recruitCardTitles[c.id] = c.title || "";
    (window._recruitCardRows = window._recruitCardRows || {})[c.id] = c;   // ★ 결정 508: 모집 안내문 복사 재료(공고 값)
    return CampCards.cardHtml(c, { admin: true, delMode: del, picked: window._recruitDelPicked.has(String(c.id)) });
  }).join("");
  wrap.innerHTML = `<div class="pcards-grid pc-admin">${html}</div>`;
  CampCards.initChipMarquee(wrap);        // 칩이 넘치는 줄만 좌우로 흐르게
  // 카운트다운(구매마감·오픈까지) 0 도달 시 목록 재조회 — 단 삭제 모드 중엔 보류(선택 유실 방지)
  CampCards.startTicker(() => { if (!window._recruitDelMode) loadRecruitList(); });
  _syncDelBar();
}

/**
 * 인기 ON/OFF 저장 직후의 화면 동기화.
 *
 * 목록 전체를 다시 요청하면 카드가 사라졌다 다시 그려져 토글 직후 화면이
 * "새로고침"되는 것처럼 보인다. 서버 저장이 성공한 뒤에는 현재 목록 캐시의
 * 해당 공고만 바꿔 공용 카드 렌더러로 즉시 다시 그린다. 다음 일반 목록 조회는
 * 서버값을 다시 기준으로 삼으므로 클라이언트 캐시가 장기 출처가 되지 않는다.
 */
function updateRecruitPopularity(campId, on) {
  const id = String(campId);
  const found = _recruitLastList.find(c => String(c.id) === id);
  if (!found) return false;
  found.is_popular = on === true;
  _renderRecruitCards(_recruitLastList);
  return true;
}
window.updateRecruitPopularity = updateRecruitPopularity;

/* 삭제 모드 토글 — 카드에서 삭제를 뺀 대신, 켰을 때만 선택·삭제할 수 있다 */
/* ★ 130 보관함 ↔ 일반 목록 전환. 삭제 모드가 켜져 있으면 끄고 전환한다
   (선택 표시가 화면과 어긋나는 상태를 애초에 만들지 않는다). */
function toggleRecruitArchivedView() {
  window._recruitArchivedView = !window._recruitArchivedView;
  if (window._recruitDelMode) {
    window._recruitDelMode = false;
    window._recruitDelPicked.clear();
    if (typeof _syncDelBar === 'function') _syncDelBar();
  }
  _syncArchiveBtn();
  loadRecruitList();
}
window.toggleRecruitArchivedView = toggleRecruitArchivedView;

/** 보관함 버튼 표기(있는 화면에서만) — 건수는 **서버가 준 값만** 쓴다. */
function _syncArchiveBtn() {
  const btn = document.getElementById("recruitArchiveBtn");
  if (!btn) return;
  const n = window._recruitArchivedCount;
  btn.textContent = window._recruitArchivedView
    ? "↩ 목록으로"
    : ("📦 보관함" + (typeof n === "number" && n > 0 ? " " + n : ""));
  btn.classList.toggle("on", !!window._recruitArchivedView);
}
window._syncArchiveBtn = _syncArchiveBtn;

function toggleRecruitDelMode() {
  window._recruitDelMode = !window._recruitDelMode;
  window._recruitDelPicked.clear();
  _renderRecruitCards(_recruitLastList);
}
function toggleRecruitDelPick(id) {
  const k = String(id);
  if (window._recruitDelPicked.has(k)) window._recruitDelPicked.delete(k);
  else window._recruitDelPicked.add(k);
  _renderRecruitCards(_recruitLastList);
}
/** 헤더의 삭제 모드 버튼·선택 개수 표시를 현재 상태에 맞춘다 */
function _syncDelBar() {
  const btn = document.getElementById("recruitDelModeBtn");
  const bar = document.getElementById("recruitDelBar");
  const cnt = window._recruitDelPicked.size;
  if (btn) {
    btn.textContent = window._recruitDelMode ? "✕ 삭제 모드 끄기" : "🗑 삭제 모드";
    btn.classList.toggle("on", window._recruitDelMode);
  }
  if (bar) {
    bar.style.display = window._recruitDelMode ? "" : "none";
    const lb = document.getElementById("recruitDelCount");
    const go = document.getElementById("recruitDelGo");
    if (lb) lb.textContent = cnt ? `${cnt}개 선택됨` : "삭제할 공고를 선택하세요";
    if (go) { go.disabled = cnt === 0; go.textContent = cnt ? `🗑 선택한 ${cnt}개 삭제` : "🗑 삭제"; }
  }
}
/** 선택한 공고 일괄 삭제 — 한 건이라도 실패하면 결과를 알리고 목록을 다시 읽는다 */
async function deleteRecruitPicked() {
  const ids = [...window._recruitDelPicked];
  if (!ids.length) return;
  const names = ids.map(id => window._recruitCardTitles[id] || id).slice(0, 5).join("\n· ");
  if (!confirm(`아래 ${ids.length}개 공고를 삭제합니다. 되돌릴 수 없습니다.\n\n· ${names}${ids.length > 5 ? `\n… 외 ${ids.length - 5}개` : ""}`)) return;
  let ok = 0; const fail = [];
  for (const id of ids) {
    try {
      const r = await fetch(_campApi(`/${encodeURIComponent(id)}`), {
        method: "DELETE", headers: _getAuthHeaders(),
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.ok !== false) ok++; else fail.push(window._recruitCardTitles[id] || id);
    } catch (_) { fail.push(window._recruitCardTitles[id] || id); }
  }
  window._recruitDelPicked.clear();
  window._recruitDelMode = false;
  showToast(fail.length ? `${ok}개 삭제 · ${fail.length}개 실패` : `${ok}개 공고를 삭제했습니다.`, fail.length ? "error" : "success");
  loadRecruitList();
}

/* 공고 카드 DOM 생성 (레거시 — 신규 렌더는 _renderRecruitCards) */
function _buildRecruitCard(c) {
  const statusLabel = {draft:"임시저장", active:"모집중", closed:"마감"}[c.status] || c.status;
  const channel = c.channel === "직접입력" ? (c.channel_custom || "직접입력") : (c.channel || "");
  const badges  = Array.isArray(c.badges) ? c.badges : (c.badges ? JSON.parse(c.badges) : []);
  const fee     = c.review_fee ? Number(c.review_fee).toLocaleString() + "원" : "";
  const linkedInfo = c.linked_tab_name
    ? `<span><i class="fas fa-link"></i> ${escHtml(c.linked_tab_name)}</span>`
    : `<span style="color:var(--t4)"><i class="fas fa-unlink"></i> 탭 미연결</span>`;

  const managerEmoji = c.manager === "만두" ? "🥟" : c.manager === "망고" ? "🥭" : "";
  const slotsInfo = c.max_slots > 0
    ? `<span><i class="fas fa-users"></i> ${c.current_slots || 0}/${c.max_slots}명</span>`
    : "";

  window._recruitCardTitles = window._recruitCardTitles || {};
  window._recruitCardTitles[c.id] = c.title || "";
  const div = document.createElement("div");
  div.className = `recruit-card status-${c.status || "draft"}`;
  div.style.position = "relative";
  // 인기상품만 남긴다. 별표 우선노출은 제거됐고, 인기 설정만 선행참여 게이트를 건다.
  const popOn = c.is_popular === true;
  const flagBtns = `
    <div style="position:absolute;top:10px;left:12px;display:flex;z-index:2">
      ${c.participation_mode ? `<button type="button" title="${popOn ? "인기 해제" : "인기 설정 — 리뷰어에게 [인기!] 배지가 붙고, 최근 1일 일반 모집 제출완료 1건당 인기 1건 참여 조건이 걸립니다"}"
        onclick="event.stopPropagation();toggleCampFlag('${escHtml(c.id)}','popular',${popOn ? "false" : "true"})"
        style="border:1px solid ${popOn ? "#FCA5A5" : "#E5E7EB"};cursor:pointer;background:${popOn ? "#FEE2E2" : "#F9FAFB"};color:${popOn ? "#B91C1C" : "#9CA3AF"};border-radius:8px;padding:4px 9px;font-size:.72rem;font-weight:700">🔥 ${popOn ? "ON" : "OFF"}</button>` : ""}
    </div>`;
  div.innerHTML = flagBtns + `
    <div class="recruit-card-header">
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
        <span class="recruit-status-badge ${c.status || "draft"}">${statusLabel}</span>
        ${c.participation_mode ? `<span style="padding:2px 9px;background:#D1FAE5;color:#065F46;border-radius:6px;font-size:.6875rem;font-weight:700">⚡ 참여형</span>` : ""}
        ${channel ? `<span style="padding:2px 9px;background:#FEF3C7;color:#92400E;border-radius:6px;font-size:.6875rem;font-weight:600">${escHtml(channel)}</span>` : ""}
        ${c.manager ? `<span style="padding:2px 8px;background:#F0FDF4;color:#166534;border-radius:6px;font-size:.6875rem;font-weight:600">${managerEmoji} ${escHtml(c.manager)}</span>` : ""}
      </div>
      <span class="recruit-card-title">${escHtml(c.title || "(제목 없음)")}</span>
    </div>
    <div class="recruit-card-meta">
      ${c.time_range   ? `<span><i class="fas fa-clock"></i> ${escHtml(c.time_range)}</span>` : ""}
      ${c.delivery_type ? `<span><i class="fas fa-truck"></i> ${escHtml(c.delivery_type)}</span>` : ""}
      ${fee            ? `<span><i class="fas fa-won-sign"></i> 리뷰비 ${fee}</span>` : ""}
      ${slotsInfo}
      ${linkedInfo}
    </div>
    ${badges.length ? `<div class="recruit-card-badges">${badges.map(b=>`<span class="recruit-card-badge">${escHtml(b)}</span>`).join("")}</div>` : ""}
    ${c.notes ? `<div style="font-size:.72rem;color:var(--t3);white-space:pre-line;overflow:hidden;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical">${escHtml(c.notes)}</div>` : ""}
    <div class="recruit-card-actions">
      <div class="recruit-actions-left">
        <button class="recruit-btn recruit-btn-edit" onclick="openRecruitModal('${escHtml(c.id)}')"><i class="fas fa-pen"></i> 수정</button>
        <button class="recruit-btn recruit-btn-del"  onclick="deleteRecruitPost('${escHtml(c.id)}', \`${escHtml(c.title||'')}\`)"><i class="fas fa-trash"></i> 삭제</button>
        ${c.participation_mode ? `<button class="recruit-btn" style="background:#EDE9FE;color:#5B21B6" onclick="openCampControlById('${escHtml(c.id)}')"><i class="fas fa-list-ul"></i> 로그</button>` : ""}
        ${c.participation_mode ? `<button class="recruit-btn" style="background:#E0F2FE;color:#075985" onclick="openReviewerPreview('${escHtml(c.id)}')" title="리뷰어가 실제 보는 참여 화면을 확인합니다 (마감된 공고도 가능 · 실제 참여로 기록되지 않음)"><i class="fas fa-eye"></i> 리뷰어 화면</button>` : ""}
      </div>
      ${_recruitToggleHtml(c)}
    </div>
  `;
  return div;
}

/* 인기상품 ON/OFF — 저장 성공 후 해당 카드만 즉시 반영한다. */
async function toggleCampFlag(campId, kind, on) {
  try {
    const body = { popular: on };
    const res = await fetch(_campApi(`/${encodeURIComponent(campId)}/flags`), {
      method: "POST",
      headers: { "Content-Type": "application/json", ..._getAuthHeaders() },
      body: JSON.stringify(body),
    });
    const j = await res.json();
    if (!res.ok || !j.ok) throw new Error(j.error || "HTTP " + res.status);
    updateRecruitPopularity(campId, on);
    showToast(on ? "🔥 인기 설정 — 최근 1일 일반 모집 제출완료 1건당 인기 1건 참여 조건이 적용됩니다" : "인기 설정을 해제했습니다",
      "success");
  } catch (e) {
    showToast(_irFail("설정 실패", e), "error");
  }
}

/* ═══════════════════════════════════════
   리뷰어 화면 미리보기 (관리자 전용 · 읽기 전용)
   · 마감된 공고를 포함해 리뷰어가 실제 보는 참여 화면(참여 전/작업가이드/제출완료)을 확인
   · 실제 참여(홀드)·주문을 만들지 않는다 — campaign.html?preview=1 이 서버의 관리자 전용
     preview 엔드포인트만 호출하고, 구매양식 iframe은 제출이 차단된다.
   · 새 탭은 sessionStorage를 공유하지 않으므로 관리자 토큰을 #tok= 프래그먼트로 넘긴다
     (프래그먼트는 서버 로그·Referer에 실리지 않고, 도착 즉시 주소창에서 제거된다).
═══════════════════════════════════════ */
function openReviewerPreview(campId) {
  const token = sessionStorage.getItem("admin_token") || "";
  if (!token) { showToast("관리자 로그인이 필요합니다.", "error"); return; }
  // 미리보기는 화면 코드가 자주 갱신되므로, 카드에서 새 창을 열 때는 현재 시뮬레이션 번들을
  // 확실히 받도록 버전 표식을 붙인다. 토큰은 기존처럼 fragment로만 전달한다.
  const url = "campaign.html?id=" + encodeURIComponent(campId) + "&preview=1&previewBuild=sim-20260814#tok=" + encodeURIComponent(token);
  // ★ noopener 미사용 의도: 새 탭이 sessionStorage를 이어받아야 토큰 폴백이 동작한다(프래그먼트가 떨어지는
  //   인앱 브라우저 대비). 팝업 차단 시 무반응이 되지 않도록 반환값을 확인해 안내한다.
  const w = window.open(url, "_blank");
  if (!w) showToast("팝업이 차단되었습니다. 브라우저에서 이 사이트의 팝업을 허용해주세요.", "error");
}

/* 게시/중단 토글 (임시저장↔모집중). 마감(closed) 카드는 토글 미표시 */
function _recruitToggleHtml(c) {
  const status = c.status || "draft";
  if (status === "closed") return "";
  const on = status === "active";
  return `
    <label class="recruit-toggle" title="${on ? "공고 게시중 — 끄면 임시저장(중단)" : "임시저장 — 켜면 공고 게시"}">
      <span class="recruit-toggle-label ${on ? "on" : "off"}">${on ? "게시중" : "중단"}</span>
      <input type="checkbox" ${on ? "checked" : ""} onchange="toggleRecruitPublish('${escHtml(c.id)}', this.checked, this)">
      <span class="recruit-toggle-slider"></span>
    </label>`;
}

/* 공고 게시/중단 토글 핸들러 — 켜면 active(모집중), 끄면 draft(임시저장) */
async function toggleRecruitPublish(id, checked, inputEl) {
  const newStatus = checked ? "active" : "draft";
  /* ★ 결정 551 — 쿠팡 공고는 게시 직전에 가격 확인 창(하루 한 번 · 물을지는 서버가 정한다). 모듈이 없거나 조회가 실패하면 종전대로 게시한다. */
  /* ★ 확인을 기다리는 동안 같은 공고의 스위치는 받지 않는다 — 켜자마자 끄면 「끔」이 먼저 가고 뒤늦은 「켬」이 이긴다(PR 2042 리뷰). */
  const waiting = toggleRecruitPublish._waiting || (toggleRecruitPublish._waiting = {});
  if (waiting[id]) return;
  let priceNote = "";
  if (checked && typeof window !== "undefined" && window.PublishPriceCheck) {
    waiting[id] = true;
    if (inputEl) inputEl.disabled = true;
    let pc;
    try { pc = await window.PublishPriceCheck.beforePublish(id); } finally { delete waiting[id]; }
    if (!pc.go) { if (inputEl) { inputEl.checked = false; inputEl.disabled = false; } return; }
    priceNote = pc.note;
  }
  const priceEdited = !!priceNote && priceNote !== "unchecked";
  if (inputEl) inputEl.disabled = true;
  try {
    const res = await fetch(_campApi("/" + encodeURIComponent(id) + "/status"), {
      method: "PUT",
      headers: { "Content-Type": "application/json", ..._getAuthHeaders() },
      body: JSON.stringify({ status: newStatus })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || ("HTTP " + res.status));
    }
    // ★ 이 서버는 실패도 HTTP 200 + { error } 로 답할 수 있다(saveRecruitPostImpl 과 같은 판정) — 본문으로 확인한다
    const saved = await res.json().catch(() => ({}));
    if (saved && (saved.ok === false || saved.error)) throw new Error(String(saved.error || "저장이 반영되지 않았습니다."));
    showToast(!checked ? "공고 게시를 중단했습니다."
      : priceEdited ? "금액을 " + priceNote + "으로 고치고 게시했습니다."
      : priceNote ? "공고를 게시했습니다. 쿠팡 가격은 따로 확인해 주세요." : "공고를 게시했습니다.", "success");
    loadRecruitList();
  } catch (e) {
    // 금액은 이미 바뀌었다 — 게시만 안 된 것을 사실대로 말하고 목록을 새 금액으로 다시 그린다
    showToast(_irFail(priceEdited ? "금액은 " + priceNote + "으로 고쳤지만 게시하지 못했습니다" : "상태 변경 실패", e), "error");
    if (priceEdited) loadRecruitList();
    if (inputEl) { inputEl.checked = !checked; inputEl.disabled = false; }
  }
}

/* ═══════════════════════════════════════
   인덱스 탭 옵션 로드 (2단계 드롭다운)
   1단계: 캠페인(시트) 선택
   2단계: 해당 캠페인의 탭 목록 표시
═══════════════════════════════════════ */
/* ★ 탭 목록 경로는 호스트가 재기준한다(`CAMPAIGN_ADMIN_API` 와 같은 장치).
   리뷰웹시스템[3버전]은 `/api/trackb/tabs` — 인트라넷 SSO 토큰(via:'intranet')은 `/api/trackb/*` 밖으로
   나갈 수 없어 그 경로가 **양쪽에서 닿는 유일한 목록**이다.
   폴백도 같은 경로다 — 옛 관리자 대시보드의 `/api/tab/dashboard` 는 2026-10-22 제거(결정 270). */
function _recruitTabsApi() {
  return (typeof window !== "undefined" && window.RECRUIT_TABS_API) || "/api/trackb/tabs";
}
let _rfTabsErr = null;   // 탭 목록 로드 실패 사유(성공 = null) — "0건"과 "못 불러옴"을 구분해 말하려고 남긴다
async function loadRecruitTabOptions() {
  try {
    /* ── API에서 직접 탭 목록을 가져옴 (DOM 의존 제거) ── */
    const token = sessionStorage.getItem("admin_token") || "";
    const res = await fetch(API_BASE_URL + _recruitTabsApi(), {
      headers: { Authorization: "Bearer " + token }
    });
    if (!res.ok) throw new Error("dashboard API " + res.status);
    const json = await res.json();
    const rows = json.tabs || json.data || [];

    const seen = new Set();
    _recruitTabList = [];
    rows.forEach(r => {
      const sid = r.sheetId || r.sheet_id || "";
      const tab = r.tabName || r.tab_name || "";
      const key = sid + "||" + tab;
      if (!sid || !tab || seen.has(key)) return;
      // ★ 결정 281: 보는 목록 전용 줄(시트와 끊긴 시트 기반 작업)은 공고 대상이 아니다 — 서버도 이 호출엔 안 싣지만 두 겹으로 막는다
      //   (골라 발행하면 주문이 sheet_tab_retired 로 실패한다).
      if (r.participantOnly === true) return;
      seen.add(key);
      // spreadsheetTitle = /api/trackb/tabs(리뷰웹시스템[3버전]) 의 시트 제목 필드 — 없으면 종전 폴백 그대로
      const sheetName = r.campaignName || r.campaign_name || r.tcCampaignName || r.spreadsheetTitle || sid.slice(-6);
      const display   = r.displayName  || r.display_name  || tab;
      const tabGid    = r.tabGid || r.tab_gid || "";
      _recruitTabList.push({ sheetId: sid, sheetName, tabName: tab, displayName: display, key, tabGid });
    });

    /* fallback: DOM에서 보완 (대시보드가 이미 렌더링됐으면 추가분 반영) */
    document.querySelectorAll("[data-tabkey]").forEach(el => {
      const key = el.dataset.tabkey || "";
      if (!key || seen.has(key)) return;
      seen.add(key);
      const [sid, tab] = key.split("||");
      const campBlock = el.closest(".dash-campaign-block");
      let sheetName = "";
      if (campBlock) {
        const refreshBtn = campBlock.querySelector(".btn-camp-refresh[data-campname]");
        if (refreshBtn) sheetName = refreshBtn.dataset.campname || "";
        if (!sheetName) {
          const nameEl = campBlock.querySelector(".dash-campaign-name");
          if (nameEl) sheetName = nameEl.textContent.trim();
        }
      }
      if (!sheetName) sheetName = sid ? sid.slice(-6) : "(알 수 없음)";
      const nameEl = el.querySelector(".dash-tab-link, a, span");
      const display = nameEl ? nameEl.textContent.trim() : tab;
      _recruitTabList.push({ sheetId: sid, sheetName, tabName: tab, displayName: display, key });
    });

    _rfTabsErr = null;
    _rfRepopulateLinkedSelects();
  } catch(e) {
    console.warn("[recruit] 탭 옵션 로드 실패:", e);
    _rfTabsErr = _irFail("", e, "불러오지 못했어요.");
    /* API 실패 시 DOM fallback */
    const rows = document.querySelectorAll("[data-tabkey]");
    const seen = new Set();
    _recruitTabList = [];
    rows.forEach(r => {
      const key = r.dataset.tabkey || "";
      if (!key || seen.has(key)) return;
      seen.add(key);
      const [sid, tab] = key.split("||");
      const campBlock = r.closest(".dash-campaign-block");
      let sheetName = "";
      if (campBlock) {
        const refreshBtn = campBlock.querySelector(".btn-camp-refresh[data-campname]");
        if (refreshBtn) sheetName = refreshBtn.dataset.campname || "";
        if (!sheetName) {
          const nameEl = campBlock.querySelector(".dash-campaign-name");
          if (nameEl) sheetName = nameEl.textContent.trim();
        }
      }
      if (!sheetName) sheetName = sid ? sid.slice(-6) : "(알 수 없음)";
      const nameEl = r.querySelector(".dash-tab-link, a, span");
      const display = nameEl ? nameEl.textContent.trim() : tab;
      _recruitTabList.push({ sheetId: sid, sheetName, tabName: tab, displayName: display, key });
    });
    // DOM 폴백이 실제로 건졌으면 실패로 취급하지 않는다(관리자 대시보드 경로)
    if (_recruitTabList.length) _rfTabsErr = null;
    _rfRepopulateLinkedSelects();
  }
  try { _rfRefreshLinkedTabNote(); } catch (_) {}   // 목록 상태가 바뀌면 안내도 다시 판단
}

/* ★★ 목록 갱신이 모달에 이미 골라 둔 연결 작업을 지우지 않게 한다 (2026-09-23 실사고).
   [⚙ 작업 시작 설정]은 모집공고 화면으로 옮기면서(renderCampaignsView — 목록을 await 없이 다시 받음)
   동시에 모달을 연다. 모달이 연결 작업을 고른 **뒤에** 그 요청이 끝나면 드롭다운이 통째로
   비워져, 저장이 "연결 안 함"(unlinked)으로 나가고 작업보드 표시명은
   「연결된 작업보드에서만 설정할 수 있습니다」로 거부됐다(표시명을 안 적었으면 공고가 연결 없이 저장된다).
   ⇒ 다시 채우는 순간의 선택을 기억했다가 목록에 있으면 되살린다. 목록에서 사라졌으면 빈 값이 맞다. */
function _rfRepopulateLinkedSelects() {
  const cur = document.getElementById("rf_linked_tab")?.value || "";
  _populateCampaignSelect();
  if (cur) {
    const i = cur.indexOf("||");
    if (i > 0) _restoreLinkedTab(cur.slice(0, i), cur.slice(i + 2));
  }
  _syncWorkboardDisplayNameInput();
}

/* 1단계: 캠페인(시트) 선택 드롭다운 구성 */
function _populateCampaignSelect(currentSheetId) {
  setTimeout(() => { if (window.RecruitModal?.refreshLinkedReferences) window.RecruitModal.refreshLinkedReferences(); }, 0);
  const sel = document.getElementById("rf_linked_campaign");
  if (!sel) return;
  /* 중복 없는 sheetId 목록 */
  const campaigns = [];
  const seen = new Set();
  _recruitTabList.forEach(t => {
    if (!seen.has(t.sheetId)) {
      seen.add(t.sheetId);
      campaigns.push({ sheetId: t.sheetId, sheetName: t.sheetName });
    }
  });
  sel.innerHTML = `<option value="">① 캠페인 선택</option>`;
  campaigns.forEach(c => {
    const opt = document.createElement("option");
    opt.value = c.sheetId;
    opt.textContent = c.sheetName || c.sheetId.slice(-6);
    if (currentSheetId && currentSheetId === c.sheetId) opt.selected = true;
    sel.appendChild(opt);
  });
  /* 탭 드롭다운 초기화 */
  const tabSel = document.getElementById("rf_linked_tab");
  if (tabSel) {
    tabSel.innerHTML = `<option value="">② 탭 선택 (캠페인 먼저 선택)</option>`;
    tabSel.disabled = true;
  }
  _syncWorkboardDisplayNameInput();   // 연결이 비면 표시명 칸도 함께 잠근다(잠금 상태가 남아 저장 거부되던 것 방지)
}

/* 캠페인 선택 시 → 해당 시트의 탭 목록 표시 */
function onLinkedCampaignChange(camSel) {
  setTimeout(() => { if (window.RecruitModal?.refreshLinkedReferences) window.RecruitModal.refreshLinkedReferences(); }, 0);
  const sid = camSel.value;
  const tabSel = document.getElementById("rf_linked_tab");
  const info   = document.getElementById("rf_linked_tab_info");
  if (info) info.style.display = "none";
  if (!tabSel) return;

  if (!sid) {
    tabSel.innerHTML = `<option value="">② 탭 선택 (캠페인 먼저 선택)</option>`;
    tabSel.disabled = true;
    _syncWorkboardDisplayNameInput();
    return;
  }
  /* 해당 sheetId의 탭만 필터링 */
  const tabs = _recruitTabList.filter(t => t.sheetId === sid);
  tabSel.innerHTML = `<option value="">탭 선택</option>`;
  tabs.forEach(t => {
    const opt = document.createElement("option");
    opt.value = t.key;
    opt.textContent = t.tabName + (t.displayName && t.displayName !== t.tabName ? ` (${t.displayName})` : "");
    tabSel.appendChild(opt);
  });
  tabSel.disabled = tabs.length === 0;
  if (tabs.length === 0) {
    tabSel.innerHTML = `<option value="">해당 캠페인에 탭 없음</option>`;
  }
  try { _rfRefreshLinkedTabNote(); } catch (_) {}   // 시트를 바꾸면 탭이 비므로 안내를 다시 판단
  _syncWorkboardDisplayNameInput();
}

/* 탭 선택 시 → 연결 정보 표시 */
function onLinkedTabChange(sel) {
  if (window.RecruitModal?.refreshLinkedReferences) window.RecruitModal.refreshLinkedReferences();
  if (typeof renderPartCheck === "function") renderPartCheck(); // 참여형 자동점검 즉시 갱신(N6)
  // 탭을 고르면 안내가 사라지고, 지우면 다시 뜬다(사람이 고른 값이 최우선)
  if (sel && sel.value) _rfLinkedMiss = null;
  try { _rfRefreshLinkedTabNote(); } catch (_) {}
  const info = document.getElementById("rf_linked_tab_info");
  const txt  = document.getElementById("rf_linked_tab_text");
  if (sel.value) {
    const t = _recruitTabList.find(x => x.key === sel.value);
    if (t) {
      // 연결 정보는 저장·검증에는 필요하지만 모집공고 편집 화면에는 노출하지 않는다.
      txt.textContent = "";
      info.style.display = "none";
      window._rfLinkedTabName = t.tabName;      // 현영 판정·시트 일정 조회 키
    }
  } else {
    info.style.display = "none";
    window._rfLinkedTabName = "";
  }
  refreshRecruitCashReceipt();   // 탭이 바뀌면 현금영수증 발행 여부 재판정(읽기 전용 표시)
  refreshOptColumnAudit();       // 탭이 바뀌면 옵션 칸 실태 재조회(자동점검 경고용)
  _syncWorkboardDisplayNameInput();
}

/* ═══════════════════════════════════════
   🔎 연결 탭 옵션 칸 실태 — 게시 전 자동점검 재료 (경고 전용, 차단 아님)

   시트의 '옵션' 칸은 ㉮ 상품옵션(리뷰어 선택값 기입) / ㉯ 작업옵션=리뷰형태('텍스트'·'포토리뷰'
   작업지시)의 두 종류인데, 공고 옵션명이 ㉯ 칸 값과 어긋난 채 게시되면 제출 때 사고가 났다.
   ★ 서버는 RAW 미러만 읽는다(시트 재읽기 0) · 실패는 조용히 생략(발행을 막지 않는다).
   ═══════════════════════════════════════ */
let _rfOptAudit = null;          // { ok, reason, columns:[{name, designated, values, distinctCount}] }
let _rfOptAuditKey = "";         // 중복 조회 방지(같은 탭 재조회 안 함)

async function refreshOptColumnAudit() {
  const sheetId = document.getElementById("rf_linked_campaign")?.value || "";
  const tabKey  = document.getElementById("rf_linked_tab")?.value || "";
  const tabMeta = _recruitTabList.find(x => x.key === tabKey);
  const gid     = (tabMeta && tabMeta.tabGid) ? String(tabMeta.tabGid) : "";
  const tabName = (tabMeta && tabMeta.tabName) || "";
  const key = sheetId + "||" + gid;
  if (!sheetId || !gid) { _rfOptAudit = null; _rfOptAuditKey = ""; renderPartCheck(); return; }
  if (key === _rfOptAuditKey) return;                 // 같은 탭 — 이미 받아둠
  _rfOptAuditKey = key;
  _rfOptAudit = null;
  try {
    const token = sessionStorage.getItem("admin_token") || "";
    const qs = `?sheetId=${encodeURIComponent(sheetId)}&gid=${encodeURIComponent(gid)}&tabName=${encodeURIComponent(tabName)}`;
    const res = await fetch(API_BASE_URL + "/api/tab/option-column-audit" + qs, {
      headers: { Authorization: "Bearer " + token },
    });
    const d = await res.json();
    // 탭을 그 사이 또 바꿨으면 늦게 온 응답은 버린다(경합 가드)
    if (_rfOptAuditKey !== key) return;
    _rfOptAudit = (d && d.ok) ? d : null;
  } catch (_) {
    _rfOptAudit = null;                                // fail-soft — 점검 항목만 생략
  }
  renderPartCheck();
}

/** 옵션표 옵션명 ↔ 연결 탭 옵션 칸 대조 → 자동점검 항목(0~2개). 경고만, 게시 차단 없음. */
function _optColumnCheckItems() {
  const a = _rfOptAudit;
  if (!a || !Array.isArray(a.columns) || !a.columns.length) return [];
  const optKeys = (typeof readOptRows === "function" ? readOptRows() : [])
    .filter(o => o.status !== "closed").map(o => o.optKey);
  if (!optKeys.length) return [];                      // 옵션 없는 단일상품 공고 — 대조할 것이 없다
  const items = [];

  // ㉮ 상품옵션으로 지정된 칸이 있으면 값 대조 — 불일치는 시트 기입·행매칭이 어긋난다는 신호
  const product = a.columns.filter(c => c.designated);
  for (const col of product) {
    const have = new Set((col.values || []).map(v => String(v).trim()));
    const miss = optKeys.filter(k => !have.has(k));
    if (miss.length) {
      items.push({
        warn: true,
        label: "옵션명 " + miss.length + "개가 시트 「" + escHtml(col.name) + "」 칸 값과 다릅니다 — "
             + escHtml(miss.slice(0, 3).join(", ")) + (miss.length > 3 ? " 외" : ""),
      });
    }
  }

  // ㉯ 미지정 칸 = 작업지시(리뷰형태)로 본다. 값이 이미 채워져 있으면 시스템은 그 칸을 건드리지 않는다.
  const work = a.columns.filter(c => !c.designated && (c.filledRows || 0) > 0);
  if (work.length && !product.length) {
    items.push({
      warn: false,
      label: "시트 「" + escHtml(work.map(c => c.name).join(", ")) + "」 칸은 작업지시(예: "
           + escHtml((work[0].values || []).slice(0, 2).join(", ") || "텍스트")
           + ")로 보입니다 — 공고 옵션명은 이 칸에 기입되지 않고 기존 값이 보존됩니다",
    });
  }
  return items;
}

/* 채널·담당자 버튼을 값으로 선택 — selectRfBtn(사용자 클릭)과 같은 결과를 만든다.
   버튼이 없는 값(예: 올리브영이 없는 구버전 화면)은 '직접입력'으로 흡수해 값을 잃지 않는다. */
/**
 * ★ 086: 이체은행 버튼 선택 복원. 값이 없거나 알 수 없으면 [자동](빈 값) 버튼을 고른다.
 *   _rfPickBtn 을 재사용하지 않는 이유 = 그쪽은 hidden id 를 channel/manager 로만 매핑하고
 *   '직접입력' 폴백이 붙어 있어, 은행처럼 값이 고정된 그룹에 쓰면 엉뚱한 분기를 탄다.
 */
/* 결정 369 — 리뷰오더 물건비에 「업체입금」(제품비를 업체가 보냄)이라고 적혀 있나.
 *   ★ 서버 payment.service.goodsCostSaysAdvertiser 와 같은 정규식(회귀가드가 둘을 대조한다).
 *   이체은행을 케이뱅크·하나은행으로 두면 업체에 계좌가 안 보이고 입금관리는 보류된다 → 안내 줄 + 저장 직전 확인. */
function _rfOrderSaysAdv(goodsCostType) { return /업체\s*입금/.test(String(goodsCostType == null ? "" : goodsCostType)); }
const RF_ORDER_ADV_HINT = v => `작업오더 물건비 "${v}" — [자동]으로 두면 업체가 작업에 연결될 때 「제품비 업체 · 리뷰비 케이뱅크」(리뷰비가 없으면 「업체입금」)로 자동 설정돼요. 케이뱅크·하나은행을 직접 고르면 업체 화면에 계좌가 안 보이고 입금관리에서 보류돼요.`;
const RF_ORDER_ADV_CONFIRM = "작업오더 물건비가 「업체입금」인데 이체은행을 우리 은행으로 저장합니다.\n\n· 업체 화면에 리뷰어 계좌가 보이지 않아 업체가 제품비를 보낼 수 없습니다\n· 우리 입금관리에서는 이 작업이 보류됩니다(제품비를 우리가 또 보내지 않게)\n· [자동]으로 두면 업체가 연결될 때 「제품비 업체 · 리뷰비 케이뱅크」(리뷰비가 없으면 「업체입금」)로 자동 설정됩니다\n\n그래도 우리 은행으로 저장할까요?";

/**
 * ★ 086: [자동]일 때 무슨 근거로 어느 은행이 되는지 화면에 보여준다.
 *   판정 규칙은 서버(payment.service.bankFromGoodsCostType)와 같아야 하므로 문자열도 같이 맞춘다.
 *   근거를 못 찾으면 기본 안내로 되돌린다(빈 값 = "모른다"를 숨기지 않는다).
 */
function _rfTransferHint(goodsCostType) {
  window._rfLastGoodsCost = goodsCostType;   // 업체입금에서 다른 은행으로 돌아갈 때 안내를 되살리는 재료
  const el = document.getElementById("rf_transfer_bank_hint");
  if (!el) {
    /* 결정 369 — 안내 줄이 없는 모양(설정 표 · 작업보드 모집공고 창)은 업체입금 전용 줄에 말한다.
       업체입금 계열을 이미 고른 상태면 그 안내(_rfAdvPayoutHint)가 우선이라 건드리지 않는다. */
    const adv = document.getElementById("rf_transfer_bank_adv");
    if (adv && !_rfIsGoodsAdv((document.getElementById("rf_transfer_bank") || {}).value || "")) {
      const on = _rfOrderSaysAdv(goodsCostType);
      adv.textContent = on ? RF_ORDER_ADV_HINT(String(goodsCostType).trim()) : "";
      adv.hidden = !on;
    }
    return;
  }
  const base = "현금이체 → 하나은행 · 수수료(세금계산서) → 케이뱅크";
  const v = String(goodsCostType || "").trim();
  if (!v) { el.textContent = base; el.style.color = "#8B94A1"; return; }
  if (_rfOrderSaysAdv(v)) { el.textContent = RF_ORDER_ADV_HINT(v); el.style.color = "#B3382E"; return; }   // 결정 369
  const bank = /현금/.test(v) ? "하나은행" : (/계산서|세금|수수료/.test(v) ? "케이뱅크" : "");
  if (!bank) { el.textContent = `작업오더 물건비 "${v}" — 은행을 정할 수 없어요. 직접 골라주세요`; el.style.color = "#B3382E"; return; }
  // 한글 조사 — 받침 있으면 '으로', 없으면 '로'("케이뱅크으로"가 되던 것)
  const last = bank.charCodeAt(bank.length - 1);
  const josa = (last >= 0xAC00 && last <= 0xD7A3 && (last - 0xAC00) % 28 !== 0) ? "으로" : "로";
  el.textContent = `작업오더 물건비 "${v}" → ${bank}${josa} 자동 분류돼요`;
  el.style.color = "#127A5E";
}

/* 결정 247 — 이체은행 「업체입금」 안내(작업보드 탭 설정 창의 _ADV_PAYOUT_NOTE_HTML 과 같은 말). */
const RF_ADV_PAYOUT_NOTE = "업체가 페이백을 직접 보냅니다 — 업체 작업보드에 참여한 모든 줄의 은행·계좌번호·예금주가 늘 보이고 업체가 입금일을 기록합니다. 우리 입금관리·이체 파일에서는 빠집니다. ⚠ 업체 링크는 로그인 없이 열려 링크를 가진 사람은 계좌를 봅니다.";
const RF_ADV_PAYOUT_OFF_CONFIRM = "이체은행을 업체입금에서 다른 값으로 바꿉니다.\n\n· 입금일이 기록되지 않은 줄이 바로 우리 입금관리 목록으로 돌아옵니다\n· 업체가 이미 보냈는데 날짜만 안 적은 줄이 있는지 먼저 업체에 확인해 주세요(그대로 보내면 이중 입금)\n· 업체 화면의 계좌 칸·입금일 기록은 바로 닫힙니다\n\n진행할까요?";
/* 결정 292 — 제품비 업체 · 리뷰비 우리(split_kbank|split_hana). 작업보드 탭 설정 창의 _SPLIT_PAYOUT_NOTE_HTML 과 같은 말. */
const RF_SPLIT_PAYOUT_NOTE = "제품비(구매대금 페이백)는 업체가 보내고 입금일을 기록합니다(업체입금과 같은 계좌 공개). 우리 입금관리에는 리뷰비만 잡힙니다 — 일반 작업처럼 리뷰를 제출한 줄부터, 고른 은행 서식으로. 이미 우리가 제품비까지 보낸 줄은 그대로 끝입니다.";
const _rfIsGoodsAdv = v => v === "advertiser" || v === "split_kbank" || v === "split_hana";
function _rfAdvPayoutHint(val) {
  // 안내 줄이 없는 모양(설정 표 레이아웃)은 업체입금일 때만 보이는 전용 줄을 쓴다.
  const note = val === "advertiser" ? RF_ADV_PAYOUT_NOTE : RF_SPLIT_PAYOUT_NOTE;
  const adv = document.getElementById("rf_transfer_bank_adv");
  if (adv) { adv.textContent = note; adv.hidden = !_rfIsGoodsAdv(val); }
  if (!_rfIsGoodsAdv(val)) { _rfTransferHint(window._rfLastGoodsCost); return; }
  const el = document.getElementById("rf_transfer_bank_hint");
  if (!el) return;
  el.textContent = note;
  el.style.color = "#B3382E";
}

function _rfPickTransferBank(val) {
  const box = document.getElementById("rf_transfer_bank_btns");
  if (!box) return false;
  const v = (val === "kbank" || val === "hana" || _rfIsGoodsAdv(val)) ? val : "";
  window._rfOrigTransferBank = v;   // 불러온 값 — 업체입금에서 바꿀 때 저장 직전 확인을 받는다
  const btn = box.querySelector(`.rchan-btn[data-val="${v}"]`);
  if (!btn) return false;
  selectRfBtn("transfer_bank", btn);
  return true;
}

function _rfPickBtn(group, val) {
  // ★ hidden id 는 늘 `rf_<group>` — 그룹이 늘 때마다 삼항을 덧대면 새 그룹이 조용히 빠진다
  //   (channel/manager 만 알던 옛 삼항을 일반화. 087 리뷰타입이 세 번째 그룹).
  const hidden = document.getElementById("rf_" + group);
  const btn = document.querySelector(`#rf_${group}_btns .rchan-btn[data-val="${val}"]`);
  if (btn) { selectRfBtn(group, btn); return true; }
  if (group !== "channel" || !hidden) return false;
  const custom = document.querySelector(`#rf_channel_btns .rchan-btn[data-val="직접입력"]`);
  if (!custom) return false;
  selectRfBtn("channel", custom);
  const ci = document.getElementById("rf_channel_custom");
  if (ci) ci.value = val;
  return true;
}

/* ═══════════════════════════════════════════════════════════════
   🔗 연결 탭 — "왜 비었는가" 안내 + 공고 제목 ↔ 탭명 유사도 추천
   ───────────────────────────────────────────────────────────────
   ★ 배경: 프리필은 그 탭이 **탭 목록에 있을 때만** 연결하고 없으면 일부러 빈칸으로
     둔다(잘못된 탭에 리뷰어 주문이 기록되는 것이 빈칸보다 나쁘다). 그런데 화면은
     그 사실을 말하지 않아 "작업오더에 시트가 있는데 왜 비어 있지?"가 됐다.
   ★ 추천은 **제안까지만, 확정은 사람이**(자동 선택 금지 — 계약 매칭·작업표 학습과 같은 규율).
     비슷한 게 없으면 **아무것도 추천하지 않는다**(빈 추천 > 틀린 추천).
   ★ 유사도는 프론트에서 계산한다 — 탭 목록·공고 제목이 모두 화면에 이미 있어
     서버 왕복이 필요 없다. 서버 `utils/contractMatch.js` 는 계약(업체·브랜드·금액)을
     재료로 쓰는 **다른 판정**이라 재사용 대상이 아니다(사본이 아니라 별개 규칙).
   ═══════════════════════════════════════════════════════════════ */
let _rfLinkedMiss = null;     // {source:'order'|'campaign', tabName, orderId?} — 못 찾은 탭
let _rfSugCache   = [];       // 추천 목록(onclick 은 인덱스만 넘긴다 — 탭명은 시트발 외부 문자열)
let _rfSugTimer   = null;
const _RF_SUG_MIN   = 0.45;   // 이 아래면 추천하지 않는다
const _RF_SUG_LIMIT = 3;

/** 매칭용 정규화 — 대괄호/괄호 안, 날짜(7/28·26.7.28), 용량·수량(150ml·300g·1개)은 잡음이라 뺀다 */
function _rfMatchNorm(s) {
  return String(s || "").toLowerCase()
    .replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
    .replace(/\d{1,4}\s*[/.]\s*\d{1,2}(\s*[/.]\s*\d{1,4})?/g, " ")
    .replace(/\d+\s*(ml|l|g|kg|개|매|세트|포|정|장|박스|차)/g, " ")
    .replace(/[^0-9a-z가-힣]+/g, " ")
    .replace(/\s+/g, " ").trim();
}
function _rfBigrams(s) {
  const t = String(s || "").replace(/\s+/g, "");
  const set = new Set();
  for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2));
  return set;
}
/** 0~1 점수. ★ 겹침계수(overlap)를 쓴다 — 탭명은 짧고 제목은 길어 Dice 는 늘 낮게 나온다. */
function _rfTabScore(titleNorm, tabNorm) {
  if (!titleNorm || !tabNorm) return 0;
  if (tabNorm.replace(/\s+/g, "").length < 3) return 0;   // 너무 짧은 탭명은 오탐만 만든다
  const A = _rfBigrams(tabNorm), B = _rfBigrams(titleNorm);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  A.forEach(g => { if (B.has(g)) inter++; });
  const overlap = inter / Math.min(A.size, B.size);
  const toks = tabNorm.split(" ").filter(t => t.length >= 2);
  const flat = titleNorm.replace(/\s+/g, "");
  const cover = toks.length ? toks.filter(t => flat.indexOf(t) > -1).length / toks.length : 0;
  return Math.max(overlap, cover);
}
/** 제목과 비슷한 탭 상위 N개(임계값 미만 제외, 동점은 목록 순서 유지) */
function _rfSuggestTabs(title, limit) {
  const tn = _rfMatchNorm(title);
  if (!tn) return [];
  return _recruitTabList
    .map((t, i) => ({ t, i, score: _rfTabScore(tn, _rfMatchNorm(t.tabName)) }))
    .filter(x => x.score >= _RF_SUG_MIN)
    .sort((a, b) => (b.score - a.score) || (a.i - b.i))
    .slice(0, limit || _RF_SUG_LIMIT)
    .map(x => ({ key: x.t.key, sheetId: x.t.sheetId, tabName: x.t.tabName,
                 sheetName: x.t.sheetName, score: x.score }));
}

/** 안내 박스 갱신 — 탭이 선택돼 있으면 숨긴다. ★ 이 함수는 노트 div 만 건드린다(입력칸 무접촉). */
function _rfRefreshLinkedTabNote() {
  const box = document.getElementById("rf_linked_tab_note");
  if (!box) return;
  const sel = document.getElementById("rf_linked_tab");
  if (sel && sel.value) { box.style.display = "none"; box.innerHTML = ""; _rfSugCache = []; return; }

  const title = (document.getElementById("rf_title")?.value || "").trim();
  _rfSugCache = _rfSuggestTabs(title, _RF_SUG_LIMIT);
  const miss = _rfLinkedMiss;
  const noTabs = !_recruitTabList.length;
  if (!miss && !noTabs && !_rfSugCache.length) { box.style.display = "none"; box.innerHTML = ""; return; }

  let html = "";
  /* ★★ 목록이 통째로 비면 "비슷한 탭이 없다"가 아니라 **고를 수가 없는 상태**다 —
     시트명부터 고르라고 하면 따를 수 없는 지시가 된다(실측 신고).
     못 불러온 것과 진짜 0건을 구분해 말하고, 다시 시도할 길을 준다. */
  if (noTabs) {
    html += _rfTabsErr
      ? `⚠ 시트·탭 목록을 <b>불러오지 못했어요</b> — 네트워크·권한 문제일 수 있어요.`
      : `⚠ 고를 수 있는 <b>작업 탭이 없어요</b> — 작업오더를 접수하면 목록에 나타납니다(접수 후 5분쯤).`;
    if (miss) html += `<br>이 공고에 저장된 탭: <span class="rf-ltwant">${escHtml(miss.tabName || "(이름 없음)")}</span>`;
    html += `<div class="rf-ltrow"><button type="button" class="rf-ltwo" onclick="rfReloadTabs(this)">↻ 다시 불러오기</button>`;
    if (miss && miss.orderId && typeof window.RECRUIT_OPEN_WORK_ORDER === "function") {
      html += `<button type="button" class="rf-ltwo" onclick="rfOpenLinkedWorkOrder()">작업오더 열기 →</button>`;
    }
    html += `</div>`;
    box.className = "rf-ltnote";
    box.innerHTML = html;
    box.style.display = "";
    return;
  }
  if (miss) {
    const where = miss.source === "order" ? "작업오더의" : "이 공고에 저장된";
    const why = miss.source === "order"
      ? "작업오더를 <b>아직 접수하지 않았거나</b>, 접수 직후라 아직 목록에 올라오지 않았을 수 있어요(접수 후 5분쯤)."
      : "탭 이름이 바뀌었거나 목록에서 빠졌을 수 있어요.";
    html += `⚠ ${where} 시트 탭 <span class="rf-ltwant">${escHtml(miss.tabName || "(이름 없음)")}</span> 을(를) 탭 목록에서 찾지 못했어요.<br>${why}`;
    if (miss.orderId && typeof window.RECRUIT_OPEN_WORK_ORDER === "function") {
      html += `<div class="rf-ltrow"><button type="button" class="rf-ltwo" onclick="rfOpenLinkedWorkOrder()">작업오더 열기 →</button></div>`;
    }
  } else {
    html += `공고 제목과 비슷한 탭을 찾았어요 — 맞는 탭을 골라주세요.`;
  }

  if (_rfSugCache.length) {
    html += `<div class="rf-ltrow"><span class="rf-ltcap">제목과 비슷한 탭</span>`;
    _rfSugCache.forEach((s, i) => {
      html += `<button type="button" class="rf-ltsug" onclick="rfPickSuggestedTab(${i})" title="${escHtml(s.sheetName + " > " + s.tabName)}">` +
              `<span class="nm">${escHtml(s.tabName)}</span>` +
              `<span class="pc">${Math.round(s.score * 100)}%</span>` +
              `<span class="sh">${escHtml(s.sheetName || "")}</span></button>`;
    });
    html += `</div>`;
  } else if (miss) {
    html += `<div class="rf-ltrow"><span class="rf-ltcap">제목과 비슷한 탭도 찾지 못했어요 — 위 ① 시트명부터 직접 골라주세요.</span></div>`;
  }
  box.className = "rf-ltnote" + (miss ? "" : " plain");
  box.innerHTML = html;
  box.style.display = "";
}

/** 추천 칩 클릭 — ★ 인덱스만 받는다(탭명을 onclick 문자열에 넣지 않는다) */
function rfPickSuggestedTab(i) {
  const s = _rfSugCache[i];
  if (!s) return;
  if (_restoreLinkedTab(s.sheetId, s.tabName)) _rfLinkedMiss = null;   // 사람이 골랐으면 사유 안내는 끝
  _rfRefreshLinkedTabNote();
}
/** [↻ 다시 불러오기] — 탭 목록을 다시 받고, 성공하면 저장돼 있던 탭을 자동으로 되살린다 */
async function rfReloadTabs(btn) {
  if (btn) { btn.disabled = true; btn.textContent = "불러오는 중…"; }
  try { await loadRecruitTabOptions(); } catch (_) {}
  const m = _rfLinkedMiss;
  if (m && m.sheetId && m.tabName && _restoreLinkedTab(m.sheetId, m.tabName)) _rfLinkedMiss = null;
  _rfRefreshLinkedTabNote();   // 여전히 비면 사유가 그대로 남는다(조용히 성공한 척하지 않는다)
}
/** [작업오더 열기] — 호스트가 훅을 등록한 화면에서만 버튼이 뜬다 */
function rfOpenLinkedWorkOrder() {
  const id = _rfLinkedMiss && _rfLinkedMiss.orderId;
  if (id && typeof window.RECRUIT_OPEN_WORK_ORDER === "function") window.RECRUIT_OPEN_WORK_ORDER(id);
}
/** 제목을 고치면 추천을 다시 계산한다 — ★ 노트 div 만 갱신(입력칸 재렌더 금지 = IME 보호) */
function _rfBindTitleSuggest() {
  const el = document.getElementById("rf_title");
  if (!el || el.dataset.ltBound === "1") return;
  el.dataset.ltBound = "1";
  el.addEventListener("input", () => {
    clearTimeout(_rfSugTimer);
    _rfSugTimer = setTimeout(_rfRefreshLinkedTabNote, 220);
  });
}

/* 작업오더가 넘겨준 연결 탭을 드롭다운에서 고른다.
   ★ gid 우선 — 탭 이름은 운영 중 바뀌지만 gid 는 그대로다(이름만 보면 리네임된 탭을 못 찾는다). */
function _prefillLinkedTab(prefill) {
  // 접수 전 오더는 linked_tab_*가 비어 있다 → 작업시트탭URL에서 시트ID·gid를 뽑아 대신 쓴다.
  //   (그 탭이 앞선 오더로 이미 등록돼 있으면 여기서 잡히고, 아니면 아래 목록 검사에서 걸러진다)
  let sid = prefill.linked_sheet_id || "";
  let gidFromUrl = "";
  if (!sid && prefill.work_sheet_url) {
    const sm = /\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/.exec(prefill.work_sheet_url);
    const gm = /[#?&]gid=(\d+)/.exec(prefill.work_sheet_url);
    if (sm && gm) { sid = sm[1]; gidFromUrl = gm[1]; }
  }
  /* ★ 못 찾았으면 **왜 비었는지**를 화면이 말하게 한다(조용한 빈칸 금지).
     기록만 하고 선택은 여전히 안 한다 — 잘못된 탭 연결이 빈칸보다 나쁘다는 규칙은 그대로. */
  const _miss = (name) => {
    _rfLinkedMiss = { source: "order", tabName: name || prefill.linked_tab_name || "",
                      sheetId: sid || prefill.linked_sheet_id || "", orderId: _woPrefillOrderId || null };
    return false;
  };
  if (!sid) return prefill.work_sheet_url || prefill.linked_tab_name ? _miss("") : false;
  const gid = String(prefill.linked_tab_gid || gidFromUrl || "");
  const byGid = gid && _recruitTabList.find(t => t.sheetId === sid && String(t.tabGid || "") === gid);
  const tabName = (byGid && byGid.tabName) || prefill.linked_tab_name || "";
  if (!tabName) return _miss("");
  // 목록에 없는 탭(아카이브·미등록)이면 선택하지 않는다 — 잘못된 탭이 걸리는 것보다 낫다
  if (!_recruitTabList.some(t => t.sheetId === sid && t.tabName === tabName)) return _miss(tabName);
  if (!_restoreLinkedTab(sid, tabName)) return _miss(tabName);
  _rfLinkedMiss = null;
  return true;
}

/* 수정 모달 열 때: 저장된 연결 탭 복원 */
/** @returns {boolean} 실제로 선택됐는지 — 목록에 없는 시트/탭이면 select 가 조용히 빈 값으로 남는다 */
function _restoreLinkedTab(linkedSheetId, linkedTabName) {
  if (!linkedSheetId || !linkedTabName) return false;
  _populateCampaignSelect(linkedSheetId);
  const camSel = document.getElementById("rf_linked_campaign");
  if (camSel) {
    camSel.value = linkedSheetId;
    onLinkedCampaignChange(camSel);
  }
  const key = linkedSheetId + "||" + linkedTabName;
  const tabSel = document.getElementById("rf_linked_tab");
  if (tabSel) {
    tabSel.value = key;
    onLinkedTabChange(tabSel);
    return tabSel.value === key;
  }
  return false;
}

/* ═══════════════════════════════════════
   ⚡ 참여형 캠페인 (M2) — 토글·자동점검·시간대 파서
═══════════════════════════════════════ */
/* ═══════════════════════════════════════
   종료일 · 현금영수증 (v4)
═══════════════════════════════════════ */
const _RF_DOW = ["일", "월", "화", "수", "목", "금", "토"];
function _rfDow(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v || ""));
  if (!m) return "";
  return "(" + _RF_DOW[new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).getUTCDay()] + ")";
}

/**
 * 시작일·종료일 옆 요일 표기 + 종료일 경고.
 * ★ 사용자 확정 ③: 시트 일정과 다르면 **경고만 띄우고 시트를 따른다**(입력값은 참고).
 *   시트 마감일은 서버가 구매일자 컬럼에서 파생하므로(063), 여기서는 마지막으로 조회한
 *   값(window._rfSheetEndDate)과 비교만 한다 — 없으면 경고 없음(조용한 무동작).
 */
function onRecruitDatesChange() {
  const sd = document.getElementById("rf_start_date");
  const dl = document.getElementById("rf_deadline");
  const sDay = document.getElementById("rf_start_day");
  const dDay = document.getElementById("rf_deadline_day");
  if (sDay && sd) sDay.textContent = _rfDow(sd.value);
  window.RecruitModal?.syncStartDateControl?.();
  _renderStartDateOriginNote();   // 날짜를 맞추면 대조 안내가 스스로 사라진다
  _renderStartDateBasisNote();    // 결정 279 — 고치면 「직접 정한 날로 저장합니다」
  if (dDay && dl) dDay.textContent = _rfDow(dl.value);
  const warn = document.getElementById("rf_deadline_warn");
  if (!warn || !dl) return;
  const sheetEnd = window._rfSheetEndDate || "";
  if (dl.value && sheetEnd && dl.value !== sheetEnd) {
    warn.style.display = "";
    warn.style.color = "#B45309";
    warn.innerHTML = "⚠ 시트 일정은 <b>" + escHtml(sheetEnd) + " " + _rfDow(sheetEnd) +
      "</b>까지입니다 — 실제 모집은 <b>시트를 따릅니다</b>(입력한 종료일은 참고용).";
  } else {
    warn.style.display = "none";
  }
}

/**
 * 연결 탭의 진행방식으로 현금영수증 발행 여부 표시(읽기 전용).
 * 진실원본은 tab_configs.income_type 하나 — 공고에서 바꾸지 않는다(이중 관리 방지).
 */
async function refreshRecruitCashReceipt() {
  const box = document.getElementById("rf_cashrcpt_ro");
  if (!box) return;
  const sheetId = document.getElementById("rf_linked_campaign")?.value || "";
  const tabName = window._rfLinkedTabName || "";
  if (!sheetId || !tabName) {
    box.style.color = "var(--t3)";
    box.textContent = "탭을 연결하면 진행방식에서 판정합니다";
    return;
  }
  try {
    const d = await gasGet({ action: "getProviderInfo", sheetId, tabName });
    const income = (d && d.incomeType) || "";
    if (income.includes("현영")) {
      box.style.color = "#0B7A5B";
      box.innerHTML = "<b>발행 필요</b> — 진행방식 “" + escHtml(income) + "”" +
        (d.companyBusinessNo ? " · 사업자번호 " + escHtml(d.companyBusinessNo) : "");
    } else {
      box.style.color = "var(--t3)";
      box.textContent = income ? ("발행 없음 — 진행방식 “" + income + "”") : "발행 없음";
    }
  } catch (_) {
    box.style.color = "var(--t3)";
    box.textContent = "진행방식을 불러오지 못했습니다";
  }
}

/* 상품 페이지를 새 탭에서 — 리뷰어 앱 모달의 [바로가기]와 동일 */
function openRecruitProductUrl() {
  const u = (document.getElementById("rf_product_url")?.value || "").trim();
  if (/^https?:\/\//i.test(u)) window.open(u, "_blank", "noopener");
  else showToast("열 수 있는 상품 URL이 없습니다.", "error");
}

/** 시간 표기에 "자유/자율"이 있으면 자율주문 — 구매시간을 비우고 안내한다.
 *  리뷰어 앱 모달(_caeIsAutoOrder/_caeToggleWindow)과 같은 규율. 관리자가 매번 손으로
 *  비우던 것을 자동화하되, **값을 지우는 건 사용자가 자율로 적었을 때만**이라 오작동 여지가 없다. */
let _rfActiveTimePickerField = "rf_window_start";
// 자유시간대로 잠시 전환해도 이 모달에서 이미 불러온/입력한 시간창은 보존한다.
// 저장값은 자유시간대가 우선이므로, 다시 시간 지정으로 바꿀 때만 이 값을 복원한다.
let _rfLastScheduledPurchaseWindow = { start: "", end: "" };

function _rfPadTime(value) {
  return String(value).padStart(2, "0");
}

function _rfTimeParts(fieldId) {
  const value = document.getElementById(fieldId || _rfActiveTimePickerField)?.value || "13:00";
  const [hour = "13", minute = "00"] = value.split(":");
  return { hour, minute };
}

function _isRecruitAutoOrder() {
  const toggle = document.getElementById("rf_free_time_toggle");
  if (toggle) return toggle.classList.contains("on");
  return /자유|자율/.test(document.getElementById("rf_time_range")?.value || "");
}

function rfSyncPurchaseTimeValue() {
  const start = document.getElementById("rf_window_start")?.value || "";
  const end = document.getElementById("rf_window_end")?.value || "";
  const free = _isRecruitAutoOrder();
  const range = document.getElementById("rf_time_range");
  const startButton = document.getElementById("rf_window_start_button");
  const endButton = document.getElementById("rf_window_end_button");
  if (range) range.value = free ? "자유시간대" : (start && end ? `${start} ~ ${end}` : "");
  if (startButton) startButton.textContent = start || "시작";
  if (endButton) endButton.textContent = end || "종료";
  if (typeof renderPartCheck === "function") renderPartCheck();
  if (typeof _onPreviewInput === "function") _onPreviewInput();
}

function rfRenderTimePicker() {
  const hourGrid = document.getElementById("rf_time_picker_hours");
  const minuteGrid = document.getElementById("rf_time_picker_minutes");
  const title = document.getElementById("rf_time_picker_title");
  if (!hourGrid || !minuteGrid) return;
  const { hour, minute } = _rfTimeParts();
  if (title) title.textContent = _rfActiveTimePickerField === "rf_window_start" ? "구매 시작 시간" : "구매 종료 시간";
  hourGrid.innerHTML = Array.from({ length: 24 }, (_, value) => {
    const time = _rfPadTime(value);
    return `<button type="button" data-time-hour="${time}" class="${time === hour ? "on" : ""}" onclick="rfSetTimePickerPart('hour','${time}')">${time}</button>`;
  }).join("");
  minuteGrid.innerHTML = Array.from({ length: 6 }, (_, value) => {
    const time = _rfPadTime(value * 10);
    return `<button type="button" data-time-minute="${time}" class="${time === minute ? "on" : ""}" onclick="rfSetTimePickerPart('minute','${time}')">${time}</button>`;
  }).join("");
}

function rfOpenTimePicker(fieldId) {
  if (_isRecruitAutoOrder()) return;
  _rfActiveTimePickerField = fieldId;
  const picker = document.getElementById("rf_time_picker");
  picker?.removeAttribute("hidden");
  // 시간 패널은 「구매 · 배송」 묶음(.rf-sync-sub)과 행 묶음(.row-form) 안에 떠 있는데, 둘 다
  // 둥근 테두리 때문에 overflow:hidden 이라 패널이 첫 줄(00~05시)만 보이고 나머지 시가 잘려
  // 고를 수 없었다(2026-11-06 신고 · 07시 오픈 작업). 모집 시작일 달력과 같은 방식으로
  // 열려 있는 동안만 잘라내기를 푼다 — 닫기는 rfCloseTimePicker 한 곳에서 되돌린다.
  _rfTimePickerClipHosts(picker).forEach(host => host.classList.add("calendar-open"));
  [["rf_window_start", "rf_window_start_button"], ["rf_window_end", "rf_window_end_button"]].forEach(([, buttonId]) => {
    document.getElementById(buttonId)?.setAttribute("aria-expanded", String(buttonId === `${fieldId}_button`));
  });
  rfRenderTimePicker();
}

function _rfTimePickerClipHosts(picker) {
  return [picker?.closest(".row-form"), picker?.closest(".rf-sync-sub")].filter(Boolean);
}

function rfCloseTimePicker() {
  const picker = document.getElementById("rf_time_picker");
  picker?.setAttribute("hidden", "");
  _rfTimePickerClipHosts(picker).forEach(host => host.classList.remove("calendar-open"));
  ["rf_window_start_button", "rf_window_end_button"].forEach(id => document.getElementById(id)?.setAttribute("aria-expanded", "false"));
}

function rfSetTimePickerPart(part, value) {
  const field = document.getElementById(_rfActiveTimePickerField);
  if (!field || _isRecruitAutoOrder()) return;
  const current = _rfTimeParts();
  // 분은 패널에서만 고르고 10분 단위 버튼만 제공한다. 기존 공고의 과거 값은 보존하되,
  // 새 선택은 반드시 이 규칙을 통과한다.
  field.value = part === "hour" ? `${value}:${current.minute}` : `${current.hour}:${value}`;
  rfRenderTimePicker();
  rfSyncPurchaseTimeValue();
}

function rfSetFreeTime(isFreeTime) {
  const toggle = document.getElementById("rf_free_time_toggle");
  const scheduled = document.getElementById("rf_scheduled_time_toggle");
  const range = document.getElementById("rf_time_range_control");
  if (!toggle || !range) return;
  toggle.classList.toggle("on", isFreeTime);
  toggle.setAttribute("aria-pressed", String(isFreeTime));
  toggle.classList.toggle("active", isFreeTime);
  if (scheduled) {
    scheduled.classList.toggle("active", !isFreeTime);
    scheduled.setAttribute("aria-pressed", String(!isFreeTime));
  }
  range.classList.toggle("is-disabled", isFreeTime);
  ["rf_window_start_button", "rf_window_end_button"].forEach(id => {
    const button = document.getElementById(id);
    if (button) button.disabled = isFreeTime;
  });
  if (isFreeTime) {
    const start = document.getElementById("rf_window_start")?.value || "";
    const end = document.getElementById("rf_window_end")?.value || "";
    if (start || end) _rfLastScheduledPurchaseWindow = { start, end };
    ["rf_window_start", "rf_window_end"].forEach(id => {
      const field = document.getElementById(id);
      if (field) field.value = "";
    });
    rfCloseTimePicker();
  } else {
    const startField = document.getElementById("rf_window_start");
    const endField = document.getElementById("rf_window_end");
    if (startField && !startField.value) startField.value = _rfLastScheduledPurchaseWindow.start || "";
    if (endField && !endField.value) endField.value = _rfLastScheduledPurchaseWindow.end || "";
  }
  rfSyncPurchaseTimeValue();
}

function rfApplyPurchaseTime({ timeRange = "", start = "", end = "" } = {}) {
  const text = String(timeRange || "").trim();
  const parsed = _parsePurchaseTime(text);
  const startValue = String(start || "").slice(0, 5) || parsed?.start || "";
  const endValue = String(end || "").slice(0, 5) || parsed?.end || "";
  if (/자유|자율/.test(text) || (!startValue && !endValue && !text)) {
    rfSetFreeTime(true);
    return;
  }
  const startField = document.getElementById("rf_window_start");
  const endField = document.getElementById("rf_window_end");
  if (startField) startField.value = startValue;
  if (endField) endField.value = endValue;
  _rfLastScheduledPurchaseWindow = { start: startValue, end: endValue };
  rfSetFreeTime(false);
  rfSyncPurchaseTimeValue();
}

function rfBindPurchaseTimePicker() {
  const modal = document.getElementById("recruitModal");
  if (!modal || modal.dataset.rfTimePickerBound === "1") return;
  modal.dataset.rfTimePickerBound = "1";
  modal.addEventListener("click", event => {
    const picker = document.getElementById("rf_time_picker");
    if (!picker || picker.hasAttribute("hidden")) return;
    if (picker.contains(event.target) || event.target.closest?.("[data-rf-time-trigger]")) return;
    rfCloseTimePicker();
  });
}

function onRecruitTimeRangeInput() {
  rfApplyPurchaseTime({ timeRange: document.getElementById("rf_time_range")?.value || "" });
}

/* ═══════════════════════════════════════
   공고 수정 모달 — 탭 전환
   미리보기가 오른쪽에 고정돼 있어, 어느 탭에서 고치든 결과가 바로 보인다.
═══════════════════════════════════════ */
function switchRecruitPane(name) {
  document.querySelectorAll("#recruitModal .rf-tab").forEach(t => {
    t.classList.toggle("on", t.dataset.pane === name);
  });
  document.querySelectorAll("#recruitModal .rf-pane").forEach(p => {
    p.classList.toggle("on", p.dataset.pane === name);
  });
  // 탭을 바꾸면 왼쪽 스크롤은 맨 위로(이전 탭의 스크롤 위치가 남으면 빈 화면처럼 보인다)
  const body = document.querySelector("#recruitModal .modal-body");
  if (body) body.scrollTop = 0;
}

/** 참여형이 꺼져 있으면 모집조건·작업내용 탭은 의미가 없다 — 비활성 + 열려 있으면 기본 탭으로 */
function _syncRecruitPaneGate(on) {
  let moved = false;
  document.querySelectorAll("#recruitModal .rf-tab").forEach(t => {
    if (t.dataset.pane !== "part" && t.dataset.pane !== "work") return;
    t.disabled = !on;
    t.title = on ? "" : "참여형 캠페인을 켜면 사용할 수 있습니다";
    if (!on && t.classList.contains("on")) moved = true;
  });
  if (moved) switchRecruitPane("basic");
}

function onParticipationToggle(on) {
  const sec = document.getElementById("rf_part_section");
  if (sec) sec.style.display = on ? "" : "none";
  // 옵션·작업내용은 탭 분리를 위해 참여형 섹션 밖 형제로 뒀다 — 같이 토글해야 한다
  const work = document.getElementById("rf_work_section");
  if (work) work.style.display = on ? "" : "none";
  /* v2(레일 배치 모달): 참여형 전용 카드·블록은 data-part-only 로 일괄 토글 —
     rf_part_section/rf_work_section 두 계약은 위에 그대로 두고(회귀가드), 나머지를 이걸로 덮는다.
     레거시(일반) 공고를 열면 전용 카드가 숨고 안내(rf_legacy_note)가 대신 뜬다. */
  document.querySelectorAll("#recruitModal [data-part-only]").forEach(el => { el.style.display = on ? "" : "none"; });
  const _legacyNote = document.getElementById("rf_legacy_note");
  if (_legacyNote) _legacyNote.style.display = on ? "none" : "";
  // 컴팩트 편집기는 입력 DOM을 이동하지 않는다. 상태 동기화만 수행한다.
  if (window.RecruitModal && RecruitModal.refreshStaticControls) RecruitModal.refreshStaticControls();
  if (window.RecruitModal && RecruitModal.refreshRail) RecruitModal.refreshRail();   // 레일 목차 동기화
  _syncRecruitPaneGate(on);
  if (on) {
    // 작업오더의 "2시~4시" 같은 진행시간 텍스트를 시각으로 프리필한다.
    // rfApplyPurchaseTime은 기존 hidden 필드와 카드 미리보기를 함께 동기화한다.
    const ws = document.getElementById("rf_window_start");
    const we = document.getElementById("rf_window_end");
    if (ws && we && !ws.value && !we.value) {
      rfApplyPurchaseTime({ timeRange: document.getElementById("rf_time_range")?.value || "" });
    } else {
      rfSyncPurchaseTimeValue();
    }
    renderPartCheck();
  }
}

/** 👥 타계정 참여(063) 토글 — 하위 설정(하루한도·타계정 제한시간) 표시. 끄면 기본 [불가] 그대로. */
/* (🧪 테스트 공고 프리셋 openTestCampaignModal 은 2026-09-28 제거 — 결정 186 18번. 8/19 숨김 토글 제거 뒤로
   이 프리셋 공고는 실제 리뷰어 목록에 떴다. 대량구매 검증은 테스트 서버에서 한다.) */

/* 모집이월 배치 방식 — 공고에 carry_strategy(next|spread|extend)로 저장하고
   서버 상태엔진이 실제 오늘 정원을 계산한다. carry_mode(auto|hold)는 보류 기능 전용이다. */
function rfCarrySet(mode, opts) {
  const m = ["next", "spread", "extend"].includes(mode) ? mode : "extend";
  const hid = document.getElementById("rf_carry_mode");
  if (hid) hid.value = "auto";
  const strategy = document.getElementById("rf_carry_strategy");
  if (strategy) strategy.value = m;
  ["next", "spread", "extend"].forEach(key => {
    const button = document.getElementById("rf_carry_" + key);
    if (button) button.classList.toggle("active", key === m);
  });
  const note = document.getElementById("rf_carry_strategy_note");
  if (note) note.textContent = m === "extend" ? "기본" : (m === "next" ? "다음날" : "분산");
}
window.rfCarrySet = rfCarrySet;

function onMultiAccountToggle(on) {
  const sec = document.getElementById("rf_multi_section");
  if (sec) {
    sec.hidden = !on;
    sec.style.display = on ? "" : "none";
  }
  renderPartCheck();
}

function rfSetInflowType(type, button, opts) {
  const value = type === "guide" ? "guide" : "link";
  // ★ 사람이 누른 순간부터는 사람이 정한 값 — 출처 안내를 지운다.
  //   (모달 오픈 말미의 동기화 호출은 `{silent:true}` 라 표식을 유지한다.)
  if (!(opts && opts.silent)) window._rfInflowOrigin = "";
  // ★ 결정 333 — 사람이 위 버튼을 누르면 **모든 상품에 적용**(상품마다 정한 값을 지운다 = 공고 전체 값을 따름)
  if (!(opts && opts.silent)) document.querySelectorAll("#rf_opt_rows .rf-gp").forEach(b => { b.dataset.inflow = ""; });
  const hidden = document.getElementById("rf_inflow_type_value");
  if (hidden) hidden.value = value;
  const root = document.getElementById("rf_inflow_type_ui");
  root?.querySelectorAll("button").forEach((el) => el.classList.toggle("active", el === button || el.dataset.inflow === value));
  _renderInflowOriginNote();
  syncRecruitProductMainUrl();
  if (typeof _rfRefreshCards === "function") _rfRefreshCards();
  if (typeof _optSummary === "function") _optSummary();   // 결정 333 — 가이드 경고는 유입방식에 따라 달라진다
}

/**
 * 유입방식 출처 안내 — 조용한 대체 금지.
 * 작업오더에서 불러왔을 때만 한 줄로 말한다(저장해야 공고에 굳는다).
 */
/**
 * 연결 작업오더 시작일 대조 안내 — 값은 바꾸지 않고 "다르다"고만 말한다.
 * ★ 경고(빨강)가 아니다 — 차수 재발행처럼 다른 것이 정상인 경우가 있고, 상시 경고가 되면
 *   진짜 신호가 묻힌다. 사람이 위 날짜를 고쳐 저장하면 그때 반영된다.
 * ★ 값이 같아지면 스스로 사라진다(날짜를 고치면 onRecruitDatesChange 가 다시 부른다).
 */
function _renderStartDateOriginNote() {
  const el = document.getElementById("rf_start_date");
  if (!el) return;
  const row = el.closest(".rf-hrow") || el.closest(".form-row") || el.parentNode;
  if (!row || !row.parentNode) return;
  let box = document.getElementById("rf_start_date_order_note");
  const wo = String(window._rfOrderStartDate || "");
  const cur = String(el.value || "").slice(0, 10);
  if (!wo || !cur || wo === cur) { if (box) box.remove(); return; }
  if (!box) {
    box = document.createElement("div");
    box.id = "rf_start_date_order_note";
    // ★ 행 **바깥**에 둔다 — 행에 날짜 피커 onclick 이 걸려 있어 안에 두면 안내를 누를 때마다 열린다.
    box.style.cssText = "margin:4px 0 0;padding:5px 7px;border-radius:6px;font-size:11px;font-weight:700;"
      + "line-height:1.5;background:#EFF6FF;color:#0066cc;border:1px solid #BFDBFE";
    row.parentNode.insertBefore(box, row.nextSibling);
  }
  // ★ 결정 279: 리뷰오더 시작일 = 희망 시작일 · 공고 시작일 = 실제 시작일(여기서 정함 · 안 정하면 첫 참여일)
  box.textContent = "리뷰오더의 희망 시작일은 " + wo + " 입니다 — 이 공고의 실제 시작일은 " + cur + " 입니다. "
    + "실제 시작일은 위 날짜에서 정합니다.";
}

function _renderInflowOriginNote() {
  const ui = document.getElementById("rf_inflow_type_ui");
  if (!ui || !ui.parentNode) return;
  let box = document.getElementById("rf_inflow_origin_note");
  if (window._rfInflowOrigin !== "order") { if (box) box.remove(); return; }
  if (!box) {
    box = document.createElement("div");
    box.id = "rf_inflow_origin_note";
    box.style.cssText = "margin-top:5px;padding:5px 7px;border-radius:6px;font-size:11px;font-weight:700;line-height:1.5;"
      + "background:#ECFDF5;color:#065F46;border:1px solid #6EE7B7";
    ui.parentNode.appendChild(box);
  }
  const v = document.getElementById("rf_inflow_type_value")?.value === "guide" ? "가이드유입" : "링크유입";
  box.textContent = "이 공고에는 유입방식이 저장되어 있지 않아 작업오더 값(" + v + ")을 불러왔습니다 — 저장하면 공고에 반영됩니다.";
}

/* 7번 — 발행 뒤 바뀐 작업오더의 안내성 값을, 공고에 저장된 값이 없을 때만 제안한다.
   ★ 공고 값은 사람이 정한 값이므로 절대 덮지 않는다. ★ work_detail을 서버에서 바꿔
   내려보내지 않는다(저장 전 자동 고정 방지). ★ 이미 쓰는 발행 프리필 조립기를 재사용한다. */
function _rfApplyOrderContentPrefill(order, wd) {
  order = order || {}; wd = wd || {};
  const text = v => String(v || '').trim();
  const hasImages = v => Array.isArray(v) && v.length > 0;
  const set = (id, value) => { const el = document.getElementById(id); if (el) el.value = value; };
  const applied = [];

  if (!text(document.getElementById('rf_landing_url')?.value) && text(order.productUrl)) {
    set('rf_product_url', text(order.productUrl));
    set('rf_landing_url', text(order.productUrl));
    applied.push('상품 URL');
  }
  if (!text(wd.reviewGuide) && !hasImages(wd.reviewGuideImages)
      && (text(order.reviewGuide) || hasImages(order.reviewGuideImages))) {
    set('rf_wd_review', text(order.reviewGuide));
    if (typeof _igSetList === 'function') _igSetList('review', order.reviewGuideImages || []);
    applied.push('리뷰 가이드');
  }
  if (!text(wd.specialNotes) && !hasImages(wd.specialNotesImages)
      && (text(order.specialNotes) || hasImages(order.specialNotesImages))) {
    set('rf_wd_notes', text(order.specialNotes));
    if (typeof _igSetList === 'function') _igSetList('notes', order.specialNotesImages || []);
    applied.push('특이사항');
  }
  if (!text(wd.inflowGuideHtml) && text(order.inflowHtml)) {
    const ta = document.getElementById('rf_wd_inflow');
    if (ta) {
      window._wdInflowRawHtml = order.inflowHtml;
      ta.value = typeof _igLoadInflowHtml === 'function' ? _igLoadInflowHtml(order.inflowHtml) : text(order.inflowGuide);
      ta.dataset.rawHtml = '1';
      ta.addEventListener('input', () => { ta.dataset.rawHtml = ''; }, { once: true });
      applied.push('유입 안내');
    }
  }
  if (typeof _igRenderAll === 'function') _igRenderAll();
  if (applied.length) {
    showToast('공고에 저장된 값이 없는 ' + applied.join('·') + '을 작업오더에서 불러왔습니다. 저장하면 공고에 반영됩니다.');
  }
  return applied;
}
window.rfSetInflowType = rfSetInflowType;

function rfToggleCashReceipt() {
  const input = document.getElementById("rf_cash_receipt_required");
  rfSetCashReceipt(!input?.checked);
}
function rfSetCashReceipt(on) {
  const input = document.getElementById("rf_cash_receipt_required");
  if (input) input.checked = !!on;
  const toggle = document.getElementById("rf_cashrcpt_toggle");
  const state = document.getElementById("rf_cash_receipt_state");
  const note = document.getElementById("rf_cash_receipt_note");
  toggle?.classList.toggle("on", !!on); toggle?.setAttribute("aria-pressed", String(!!on));
  if (state) state.textContent = on ? "발행 필요" : "발행 안 함";
  if (note) note.textContent = on ? "카드와 구매 안내에 자동 표기" : "참여자에게 미노출";
  syncRecruitAutomaticBadges();
}

function rfToggleChatRoom() {
  const input = document.getElementById("rf_chat_enabled");
  rfSetChatRoom(!input?.checked);
}
function rfSetChatRoom(on) {
  const enabled = !!on;
  const input = document.getElementById("rf_chat_enabled");
  const toggle = document.getElementById("rf_chat_toggle");
  const state = document.getElementById("rf_chat_state");
  const urlWrap = document.getElementById("rf_chat_url_wrap");
  if (input) input.checked = enabled;
  toggle?.classList.toggle("on", enabled);
  toggle?.setAttribute("aria-pressed", String(enabled));
  if (state) state.textContent = enabled ? "사용함" : "사용안함";
  if (urlWrap) urlWrap.hidden = !enabled;
}
window.rfToggleChatRoom = rfToggleChatRoom;
window.rfSetChatRoom = rfSetChatRoom;

/**
 * 회수·혼합 부속정보 채움(135) — 발행 프리필·수정 프리필 공용(사본 0).
 * ★ 값이 없으면 **비운다** — 이전에 열어 둔 공고의 값이 남으면 그대로 저장된다.
 */
function _rfFillDeliveryDetail(mix, courier, product, reviewFeeMix) {
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = (v === 0 || v) ? String(v) : ""; };
  let list = mix;
  if (typeof list === "string") { try { list = JSON.parse(list); } catch (_) { list = []; } }
  const pick = (kind) => {
    if (!Array.isArray(list)) return "";
    const hit = list.find(m => m && m.type === kind);
    return hit ? hit.quantity : "";
  };
  set("rf_delivery_real_count", pick("real"));
  set("rf_delivery_empty_count", pick("empty"));
  let feeList = reviewFeeMix;
  if (typeof feeList === "string") { try { feeList = JSON.parse(feeList); } catch (_) { feeList = []; } }
  const pickFee = (kind) => {
    if (!Array.isArray(feeList)) return "";
    const hit = feeList.find(m => m && m.type === kind);
    return hit && (hit.reviewFee ?? hit.review_fee ?? hit.fee);
  };
  set("rf_delivery_real_review_fee", pickFee("real"));
  set("rf_delivery_empty_review_fee", pickFee("empty"));
  set("rf_recall_courier", courier || "");
  set("rf_recall_product", product || "");
  if (window.rfSyncDeliveryDetail) window.rfSyncDeliveryDetail();
}

/**
 * 저장 payload 조각(135).
 * ★★ **입력칸이 있는 화면에서만 전송한다**(옵션표·리뷰타입과 같은 원칙) — 칸이 없는 화면이
 *   저장해도 서버 CASE 센티널이 "미전송=유지"로 읽어 설정이 조용히 안 지워진다.
 * ★ 기본형이 아니면 빈 값을 보내 남은 부속정보를 지운다(서버도 같은 판정을 한 번 더 한다).
 */
function _rfDeliveryDetailPayload() {
  const mixRow = document.getElementById("rf_delivery_mix_row");
  const feeRow = document.getElementById("rf_delivery_fee_row");
  const recallRow = document.getElementById("rf_recall_row");
  if (!mixRow && !recallRow) return {};          // 부속 칸 없는 화면 = 미전송
  const base = String(document.getElementById("rf_delivery_type")?.value || "").trim();
  const num = (id) => Math.max(0, Number(document.getElementById(id)?.value) || 0);
  const str = (id) => String(document.getElementById(id)?.value || "").trim();
  const realReviewFee = str("rf_delivery_real_review_fee");
  const emptyReviewFee = str("rf_delivery_empty_review_fee");
  // ★ 혼합이면 **비어 있어도 보낸다** — 안 보내면 서버가 "구 화면"으로 읽어 검사를 건너뛰고, 별표(필수)인데
  //   두 칸을 비운 채 저장돼 실배송·빈박스가 전부 한 칸 리뷰비(0원 포함)로 나갔다(2026-12-14 신고).
  //   빈 값은 0원으로 바꾸지 않고 그대로 보내 서버의 혼합 2종 검증이 저장을 막는다.
  //   혼합이 아닌데 값이 남아 있으면 비우라고 빈 배열을 보낸다(옛 값 잔류 방지).
  const hasDeliveryReviewFee = base === "혼합" || realReviewFee !== "" || emptyReviewFee !== "";
  return {
    delivery_type_mix: base === "혼합"
      ? [{ type: "real", quantity: num("rf_delivery_real_count") },
         { type: "empty", quantity: num("rf_delivery_empty_count") }]
      : [],
    ...(feeRow && hasDeliveryReviewFee ? {
      delivery_review_fee_mix: base === "혼합"
        ? [{ type: "real", reviewFee: realReviewFee },
           { type: "empty", reviewFee: emptyReviewFee }]
        : [],
    } : {}),
    recall_courier: base === "회수" ? str("rf_recall_courier") : "",
    recall_product: base === "회수" ? str("rf_recall_product") : "",
  };
}

window.rfToggleCashReceipt = rfToggleCashReceipt;
window.rfSetCashReceipt = rfSetCashReceipt;

function rfToggleFeeSchedule() {
  const input = document.getElementById("rf_fee_sched_on");
  onFeeScheduleToggle(!input?.checked);
}
window.rfToggleFeeSchedule = rfToggleFeeSchedule;

/* ═══ 구매캡처 결제금액 규칙(2026-12-07) — 배송비 조건(미설정/무료/유료+금액) · 사전 협의 쿠폰(미설정/없음/있음) ═══
   인트라넷 리뷰오더가 주 입력, 이 창은 보조 — 연결 공고는 양방향 공유 칸(필수 배송메세지와 같은 길). 값 의미·정규화는 서버 capturePayment 가 단일 출처. */
function rfSetShippingFeeType(type, button) {
  const t = type === "free" || type === "paid" ? type : "";
  const input = document.getElementById("rf_shipping_fee_type"); if (input) input.value = t;
  document.getElementById("rf_shipping_toggle")?.querySelectorAll("button").forEach((el) => el.classList.toggle("active", el.dataset.shipping === t));
  const fee = document.getElementById("rf_shipping_fee");
  if (fee) { fee.hidden = t !== "paid"; if (t !== "paid") fee.value = ""; }
}
window.rfSetShippingFeeType = rfSetShippingFeeType;
function rfSetAgreedCoupon(value, button) {
  const v = value === "none" || value === "has" ? value : "";
  const input = document.getElementById("rf_agreed_coupon"); if (input) input.value = v;
  document.getElementById("rf_coupon_toggle")?.querySelectorAll("button").forEach((el) => el.classList.toggle("active", el.dataset.coupon === v));
}
window.rfSetAgreedCoupon = rfSetAgreedCoupon;
/** 저장된 값(공고 행·오더 프리필)으로 세운다 — 값이 없으면 미설정. */
function rfApplyShippingCoupon(src) {
  const o = src || {};
  rfSetShippingFeeType(o.shipping_fee_type);
  const fee = document.getElementById("rf_shipping_fee");
  if (fee && o.shipping_fee_type === "paid") fee.value = /^\d{1,9}$/.test(String(o.shipping_fee == null ? "" : o.shipping_fee)) ? String(o.shipping_fee) : "";
  rfSetAgreedCoupon(o.agreed_coupon);
}
/** 저장 payload 조각 — 칸이 없는 화면은 빈 객체(= 미전송). 금액은 유료일 때만 싣고 아니면 '' . */
function rfShippingCouponPayload() {
  const typeEl = document.getElementById("rf_shipping_fee_type"), couponEl = document.getElementById("rf_agreed_coupon");
  const out = {};
  if (typeEl) {
    const t = typeEl.value === "free" || typeEl.value === "paid" ? typeEl.value : "";
    out.shipping_fee_type = t;
    out.shipping_fee = t === "paid" ? String((document.getElementById("rf_shipping_fee")?.value || "").replace(/[^0-9]/g, "")) : "";
  }
  if (couponEl) out.agreed_coupon = couponEl.value === "none" || couponEl.value === "has" ? couponEl.value : "";
  return out;
}
window.rfApplyShippingCoupon = rfApplyShippingCoupon;

function rfSetWeekendPolicy(skip, button) {
  const input = document.getElementById("rf_skip_weekends");
  if (input) input.checked = !!skip;
  const root = document.getElementById("rf_skip_weekends_toggle");
  root?.querySelectorAll("button").forEach((el) => el.classList.toggle("active", el === button || (skip ? el.dataset.weekend === "exclude" : el.dataset.weekend === "include")));
}
window.rfSetWeekendPolicy = rfSetWeekendPolicy;

function rfSetMultiAccount(on, button) {
  const input = document.getElementById("rf_multi_account");
  if (input) input.checked = !!on;
  const root = document.getElementById("rf_multi_account_toggle");
  root?.querySelectorAll("button").forEach((el) => el.classList.toggle("active", el === button || (on ? el.dataset.multi === "on" : el.dataset.multi === "off")));
  onMultiAccountToggle(!!on);
}
window.rfSetMultiAccount = rfSetMultiAccount;

function _rfIsReviewerScopedEditor() {
  try {
    const fullAdminToken = sessionStorage.getItem("admin_token") || localStorage.getItem("admin_token");
    return !fullAdminToken && !!sessionStorage.getItem("rapp_camp_edit_token");
  } catch (_) {
    return false;
  }
}

function _rfSyncRepurchaseEditorAccess() {
  const row = document.querySelector("#recruitModal .repurchase-row");
  if (!row) return;
  const hidden = _rfIsReviewerScopedEditor();
  row.hidden = hidden;
  row.style.display = hidden ? "none" : "";
}

function _rfRenderRepurchaseDays() {
  const valueEl = document.getElementById("rf_repurchase_days");
  const customEl = document.getElementById("rf_repurchase_custom_days");
  const customWrap = document.getElementById("rf_repurchase_custom_wrap");
  const help = document.getElementById("rf_repurchase_help");
  const raw = valueEl?.value ?? "";
  const days = Number(raw);
  const valid = raw !== "" && Number.isInteger(days) && days >= 0 && days <= 365;
  const presets = [0, 7, 14, 21];
  const custom = customWrap && !customWrap.hidden;
  document.querySelectorAll("#rf_repurchase_days_toggle button").forEach((el) => {
    const key = el.dataset.repurchaseDays;
    el.classList.toggle("active", custom ? key === "custom" : valid && key === String(days));
  });
  if (!help) return;
  help.classList.toggle("is-error", !valid || (custom && days < 1));
  if (!valid || (custom && days < 1)) {
    help.textContent = "1~365일 사이의 제한 기간을 입력해주세요.";
  } else if (days === 0) {
    help.textContent = "이 모집공고는 과거 구매 이력을 확인하지 않고 바로 재참여를 허용합니다.";
  } else {
    help.textContent = `구매양식 제출 시각부터 ${days}일 · 같은 작업과 참여자 전화번호 기준`;
  }
  if (custom && customEl && presets.includes(days)) customEl.value = raw;
}

function rfSetRepurchaseDays(value, button) {
  const valueEl = document.getElementById("rf_repurchase_days");
  const customEl = document.getElementById("rf_repurchase_custom_days");
  const customWrap = document.getElementById("rf_repurchase_custom_wrap");
  if (!valueEl || !customWrap) return;
  if (value === "custom") {
    customWrap.hidden = false;
    valueEl.value = "";
    if (customEl) { customEl.value = ""; setTimeout(() => customEl.focus(), 0); }
  } else {
    const days = Number(value);
    if (!Number.isInteger(days) || days < 0 || days > 365) return;
    valueEl.value = String(days);
    customWrap.hidden = [0, 7, 14, 21].includes(days);
    if (!customWrap.hidden && customEl) customEl.value = String(days);
  }
  if (button) {
    document.querySelectorAll("#rf_repurchase_days_toggle button")
      .forEach((el) => el.classList.toggle("active", el === button));
  }
  _rfRenderRepurchaseDays();
}

function rfSetRepurchaseCustomDays(input) {
  const valueEl = document.getElementById("rf_repurchase_days");
  if (valueEl) valueEl.value = String(input?.value || "").trim();
  _rfRenderRepurchaseDays();
}
window.rfSetRepurchaseDays = rfSetRepurchaseDays;
window.rfSetRepurchaseCustomDays = rfSetRepurchaseCustomDays;

/** 구매시간 글자 → {start:'HH:MM', end:'HH:MM'} (실패 시 null). 프리필용 — 최종 확정은 관리자 확인.
 *  ★★★ 24시간 보통의 한국시간(결정 381 · 완화 금지) — `07:00`·`7시` = 오전 7시, 오전/오후가 붙을 때만 오후로 읽는다.
 *  ★★★ 서버 사본 `server/src/utils/purchaseTimeWindow.js` 와 **본문 글자 그대로 같다**(가드 `inflowSourceEdit.test.js` ②). */
function _parsePurchaseTime(text) {
  // 숫자 바로 뒤가 날짜(일·월·년·「11/19」·「11.19」)면 시간이 아니다 · 「부터」는 시·:MM 이 붙은 숫자끼리만(PR #1841 리뷰)
  const P = (u) => '(?:(오전|오후|아침|새벽|저녁|밤|낮|a\\.?m\\.?|p\\.?m\\.?)\\s*)?(?:(정오|자정)|(\\d{1,2})(?!\\d|\\s*(?:일|월|년)|\\s*[/.]\\s*\\d)(?:\\s*:\\s*(\\d{2})|\\s*시(?:\\s*(\\d{1,2})\\s*분|\\s*(반))?)' + u + ')(?:\\s*(a\\.?m\\.?|p\\.?m\\.?)(?![a-z]))?';
  const m = new RegExp('(?:^|[^\\d/])' + P('?') + '[^\\d~\\-–—〜～]*?[~\\-–—〜～][^\\d]*?' + P('?')
    + '|(?:^|[^\\d/])' + P('') + '[^\\d~\\-–—〜～]*?부터[^\\d]*?' + P(''), 'i').exec(String(text || ''));
  if (!m) return null;
  const o = (m[2] || m[3]) ? 0 : 14;
  const kind = (w) => {
    const x = String(w || '').toLowerCase().replace(/\./g, '');
    if (!x) return '';
    if (x === 'am' || x === '오전' || x === '아침' || x === '새벽') return 'am';
    if (x === '낮') return 'day';
    return x === '밤' ? 'night' : 'pm';
  };
  const point = (i, inherit, from) => {
    if (m[i + 1]) return { h: m[i + 1] === '정오' ? 12 : 0, mi: 0, mer: '' };
    const own = kind(m[i] || m[i + 6]);
    const mer = own || inherit;
    let h = parseInt(m[i + 2], 10);
    const mi = m[i + 3] !== undefined ? parseInt(m[i + 3], 10) : (m[i + 4] !== undefined ? parseInt(m[i + 4], 10) : (m[i + 5] ? 30 : 0));
    // 물려받은 오전/오후: 끝 0시·00:00·24시 = 자정 그대로 · 끝 12시 = 시작 뒤에 오는 12시(정오, 아니면 자정)
    if (!own && mer && (h === 0 || h === 24)) return { h, mi, mer };
    if (!own && mer && h === 12) return { h: 12 * 60 + mi > from ? 12 : 24, mi, mer };
    if (mer === 'am') h = h === 12 ? 0 : (h <= 11 ? h : NaN);
    else if (mer === 'day') h = h === 12 ? 12 : (h >= 1 && h <= 6 ? h + 12 : NaN);
    else if (mer) h = h === 12 ? (mer === 'night' ? 0 : 12) : (h >= 1 && h <= 11 ? h + 12 : (h >= 13 ? h : NaN));
    return { h, mi, mer };
  };
  const a = point(1 + o, '', -1);
  const b = point(8 + o, a.mer, a.h * 60 + a.mi);
  if (b.h === 0 && b.mi === 0) b.h = 24;
  if (!(a.h >= 0 && a.h <= 23) || !(b.h >= 0 && b.h <= 24) || !(a.mi <= 59) || !(b.mi <= 59) || (b.h === 24 && b.mi > 0)
    || (b.h * 60 + b.mi) <= (a.h * 60 + a.mi)) return null;
  const pad = n => String(n).padStart(2, '0');
  return { start: `${pad(a.h)}:${pad(a.mi)}`, end: `${pad(b.h)}:${pad(b.mi)}` };
}

/** 유입가이드 HTML → 미리보기 평문 (원본은 _wdInflowRawHtml에 보존, 여긴 관리자 확인용)
 *  ★ 사진은 오른쪽 썸네일 스트립이 보여주므로 본문에 [이미지] 자리표시자·"※ 이미지 N장" 꼬리표를
 *    남기지 않는다(그 글자가 그대로 편집 대상이 되어 저장본에 섞이던 자리). */
function _htmlToPlainPreview(html) {
  return String(html)
    .replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li)>/gi, "\n")
    .replace(new RegExp("<" + "img" + "[^>]*>", "gi"), "")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n").trim();
}

/* ═══════════════════════════════════════════════════════════════════════
   🖼 작업내용 첨부 이미지 (유입가이드 · 리뷰가이드 · 특이사항)
   시안 = frontend/docs/design-workdetail-images.html (사용자 확정 2026-08-07)
   ─────────────────────────────────────────────────────────────────────
   ★ 세 칸이 **이 위젯 한 벌**을 쓴다 — 칸마다 사본을 두면 한쪽만 장수·용량 제한이
     풀리거나 한쪽만 붙여넣기가 안 되는 드리프트가 난다(1:1문의 첨부와 같은 규율).
   ★ 넣는 길 3가지(파일선택 · Ctrl+V · 드래그앤드롭)가 전부 `_igUpload` 한 함수로 수렴.
   ★ 저장 형태는 칸마다 다르다 —
       유입가이드 = inflowGuideHtml **안의 <img>**(기존 저장분 호환)
       리뷰가이드·특이사항 = **새 배열**(reviewGuideImages / specialNotesImages)
     평문 칸을 HTML로 승격하지 않는다(기존 저장분의 '<옵션>' 같은 꺾쇠가 태그로 오인돼 삭제된다).
   ★ 확대 팝업은 **body 직속**, onclick 에는 **인덱스만**(주소 문자열 보간 금지).
   ═══════════════════════════════════════════════════════════════════════ */
const _IG_MAX = 4;                 // 칸당 장수(사용자 확정) — 서버도 다시 센다
const _IG_MAX_MB = 5;              // 장당 용량(썸네일 업로드와 같은 값)
const _IG_FIELDS = { inflow: "유입가이드", review: "리뷰가이드", notes: "특이사항" };
const _IG_TA = { inflow: "rf_wd_inflow", review: "rf_wd_review", notes: "rf_wd_notes" };
// 우리 서버의 guide-image 프록시 주소만 — 서버 sanitizeGuideImages 와 같은 규칙
const _IG_URL_RE = /^https?:\/\/[^\s"'<>]+\/api\/order\/guide-image\/[-\w]{20,}$/;

/** 칸별 이미지 목록. item = {url, tok, src, state:'ok'|'up'|'bad', name} */
window._igState = { inflow: [], review: [], notes: [] };

const _igTok = u => { const m = String(u || "").match(/\/api\/order\/guide-image\/([-\w]{20,})$/); return m ? m[1] : ""; };
const _igOk = f => (window._igState[f] || []).filter(x => x.state === "ok");
const _igUrls = f => _igOk(f).map(x => x.url);
const _igBusy = () => Object.keys(_IG_FIELDS).some(f => (window._igState[f] || []).some(x => x.state === "up"));
const _igImgTags = f => _igOk(f).map(x => `<img src="${escHtml(x.url)}">`).join("");

/** 서버에서 받은 배열 → 위젯 상태(우리 프록시 주소만·중복 제거). ★ 상한 초과분은 자르지 않는다
 *  (조용히 자르면 관리자가 모르는 사이 사진이 사라진다 — 무엇을 뺄지는 사람이 고른다). */
function _igSetList(field, urls) {
  const seen = new Set(), out = [];
  (Array.isArray(urls) ? urls : []).forEach(u => {
    const s = String(u || "").trim();
    if (!_IG_URL_RE.test(s)) return;
    const tok = _igTok(s);
    if (!tok || seen.has(tok)) return;
    seen.add(tok);
    out.push({ url: s, tok, src: s, state: "ok", name: "" });
  });
  window._igState[field] = out;
}

/** 유입가이드 HTML → { textHtml(사진 뺀 나머지), urls(등장 순서) } */
function _igSplitInflow(html) {
  const urls = [];
  const textHtml = String(html || "").replace(new RegExp("<" + "img" + "\\b[^>]*>", "gi"), (tag) => {
    const m = tag.match(/src\s*=\s*["']([^"']+)["']/i);
    if (m && _IG_URL_RE.test(m[1].trim())) urls.push(m[1].trim());
    return "";
  });
  return { textHtml, urls };
}

/** 유입가이드 저장값 조립 — 글을 안 고쳤고 사진 구성도 그대로면 **원본 그대로**(바이트 동일) */
function _igComposeInflow() {
  const ta = document.getElementById("rf_wd_inflow");
  const useRaw = !!(ta && ta.dataset.rawHtml === "1" && window._wdInflowRawHtml);
  const toks = _igOk("inflow").map(x => x.tok).join(",");
  if (useRaw && toks === String(window._wdInflowOrigTokens || "")) return window._wdInflowRawHtml;
  const escT = s => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  let text;
  if (useRaw) {
    text = String(window._wdInflowTextHtml || "");
  } else {
    // 미리보기 아티팩트(옛 저장분에 굳어 있을 수 있는 [이미지]·꼬리표)를 걷어낸 평문
    const plain = String(ta ? ta.value : "")
      .replace(/\n*※ 이미지 \d+장 포함[^\n]*$/m, "").replace(/\[이미지\]/g, "")
      .replace(/\n{3,}/g, "\n\n").trim();
    text = escT(plain).replace(/\n/g, "<br>");
  }
  return text + _igImgTags("inflow");
}

/** 원본 유입가이드 HTML을 위젯에 싣는다(편집 프리필·작업오더 프리필 공통) */
function _igLoadInflowHtml(rawHtml) {
  const { textHtml, urls } = _igSplitInflow(rawHtml);
  _igSetList("inflow", urls);
  window._wdInflowTextHtml = textHtml;
  window._wdInflowOrigTokens = _igOk("inflow").map(x => x.tok).join(",");
  return textHtml;
}

/* ═══════════════════════════════════════════════════════════════════════
   🧭 선택지별 유입가이드 (migration 134) — 위 위젯을 "선택 단위 키"로 일반화

   복합 작업(상품A 옵션2 + 상품B 옵션없음)에서 리뷰어의 참여 선택지는 3가지이고,
   가이드유입이면 그 3가지가 **각각 다른 유입가이드**를 봐야 한다.
   ★★ 위젯은 `field` 문자열 하나로 DOM(rf_ig_<f>·rf_igm_<f>·rf_igf_<f>·본문 textarea)과
      상태(window._igState[f])를 찾으므로, 동적 키를 `_IG_FIELDS`/`_IG_TA` 에 등록하기만 하면
      **같은 코드가 그대로 돈다**(사본 0 — 한쪽만 장수·용량 제한이 풀리는 드리프트가 없다).
   ★ 키(u0,u1…)는 그 행이 살아 있는 동안만 유효 — 표를 다시 그리면 새로 발급하고 옛 키는 버린다.
   ★ 비우면 저장값도 빈 문자열 = 공고 공통 유입가이드로 접힌다(서버가 그렇게 읽는다).
   ═══════════════════════════════════════════════════════════════════════ */
const _UG_KEY_RE = /^u\d+$/;
let _ugSeq = 0;
function _ugNewKey() { return "u" + (_ugSeq++); }
function _ugRegister(key, label) {
  _IG_FIELDS[key] = label || "선택지 유입가이드";
  _IG_TA[key] = "rf_wd_" + key;
  if (!window._igState[key]) window._igState[key] = [];
}
function _ugDrop(key) {
  if (!key || !_UG_KEY_RE.test(key)) return;     // 고정 3칸(inflow/review/notes)은 절대 안 지운다
  delete _IG_FIELDS[key]; delete _IG_TA[key]; delete window._igState[key];
  const st = window._ugSt0;
  if (st) { delete st.doc[key]; delete st.ins[key]; delete st.caret[key]; }
}
/** 표를 통째로 다시 그리기 전에 — 사라진 행의 키가 `_igBusy`·`_igRenderAll` 에 남지 않게 */
function _ugDropAll() { Object.keys(_IG_FIELDS).forEach(k => { if (_UG_KEY_RE.test(k)) _ugDrop(k); }); }
function _ugDropBox(box) {
  if (!box) return;
  box.querySelectorAll(".rf-opt-row").forEach(r => _ugDrop(r.dataset.ig));
}

/* ═══════════════════════════════════════════════════════════════════════
   📍 결정 278(D4 「나」 · 사용자 확정 2026-10-22) — 선택지 가이드 = **글 칸 하나 + 그 사이 사진 줄**
   ─────────────────────────────────────────────────────────────────────
   글을 쓰다가 넣고 싶은 자리를 누르고 「여기에 사진 넣기」 → 그 줄에 사진이 끼어든다.
   사진 줄마다 위로·아래로·빼기. 저장은 새 칸 없이 **글 속 사진 자리**로(서버 `utils/guideCanon`):
     HTML = 글<br><img>(자리)<br>글 … + 맨 끝 사진들 <img>  ·  사진 목록 = 글 속 차례 그대로
   ★ 화면 모델 `_ugDoc[key]` = 글·사진이 번갈아 놓인 목록(T P T P … T — 글은 비어 있을 수 있다).
     사진 항목은 `_igState[key]` 의 그 객체 자체를 가리킨다 → 올리기·장수 제한·확대 보기는 위젯 한 벌 그대로(사본 0).
   ★ 글 칸에 타이핑할 때는 다시 그리지 않는다(한글 조합이 깨진다) — 사진을 넣고·옮기고·뺄 때만 다시 그린다.
   ★ 숨은 글칸(rf_wd_<key>)은 "글이 있나" 판정용 거울이다(배지·미리보기가 읽는다).
   ═══════════════════════════════════════════════════════════════════════ */
/** 칸별 편집 상태(처음 쓸 때 만든다) — doc: 글·사진 차례 · ins: 다음 사진이 들어갈 자리 {seg, at}(null = 맨 끝) · caret: 마지막으로 쓰던 글 칸 */
function _ugSt() { return window._ugSt0 || (window._ugSt0 = { doc: {}, ins: {}, caret: {} }); }

/** 글·사진 목록을 T P T … T 모양으로 — 붙은 글은 잇고, 붙은 사진 사이·양 끝에는 빈 글 칸 */
function _ugDocNorm(blocks) {
  const out = [];
  (blocks || []).forEach(b => {
    const last = out[out.length - 1];
    if (b.t === "text") {
      if (last && last.t === "text") last.v = [last.v, b.v].filter(x => x !== "").join("\n");
      else out.push({ t: "text", v: String(b.v || "") });
    } else {
      if (!last || last.t !== "text") out.push({ t: "text", v: "" });
      out.push(b);
    }
  });
  if (!out.length || out[out.length - 1].t !== "text") out.push({ t: "text", v: "" });
  return out;
}

/** 위젯 목록과 맞춘다 — 빠진 사진은 줄을 빼고 앞뒤 글을 잇고, 새 사진은 넣을 자리(없으면 끝)에. 목록 차례 = 글 속 차례. */
function _ugDocSync(key) {
  const list = window._igState[key] || (window._igState[key] = []);
  let doc = _ugDocNorm((_ugSt().doc[key] || []).filter(b => b.t !== "pic" || list.includes(b.item)));
  const inDoc = new Set(doc.filter(b => b.t === "pic").map(b => b.item));
  list.forEach(item => {
    if (inDoc.has(item)) return;
    inDoc.add(item);
    const at = _ugSt().ins[key];
    if (at && doc[at.seg] && doc[at.seg].t === "text") {
      const v = doc[at.seg].v, c = Math.max(0, Math.min(at.at, v.length));
      doc.splice(at.seg, 1, { t: "text", v: v.slice(0, c).replace(/\n$/, "") }, { t: "pic", item }, { t: "text", v: v.slice(c).replace(/^\n/, "") });
      _ugSt().ins[key] = { seg: at.seg + 2, at: 0 };          // 여러 장을 한 번에 넣으면 고른 차례대로 이어진다
    } else {
      doc.push({ t: "pic", item });
      doc = _ugDocNorm(doc);
    }
  });
  doc = _ugDocNorm(doc);
  _ugSt().doc[key] = doc;
  const order = doc.filter(b => b.t === "pic").map(b => b.item);
  list.splice(0, list.length, ...order);
  return doc;
}

/** 손댔는지 판정용 서명 — 글(앞뒤 공백 무시)과 사진(토큰)의 차례 */
function _ugSig(key) {
  return JSON.stringify((_ugSt().doc[key] || []).map(b => b.t === "text" ? b.v.trim() : "#" + (b.item.tok || b.item.src || ""))
    .filter(x => x !== ""));
}

/** 숨은 거울 글칸 = 글만 이어 붙인 것(배지·미리보기의 "글 있음" 판정용) */
function _ugMirror(key) {
  const ta = document.getElementById(_IG_TA[key]);
  if (ta) ta.value = (_ugSt().doc[key] || []).filter(b => b.t === "text" && b.v.trim()).map(b => b.v.trim()).join("\n");
}

function _ugAutoH(ta) {
  ta.style.height = "auto";
  ta.style.height = Math.max(ta.scrollHeight, 30) + "px";
}

/** 글·사진 줄을 그린다. 글은 value 로 넣는다(HTML 보간 0). */
function _ugDocRender(key) {
  const box = document.getElementById("rf_ugdoc_" + key);
  if (!box) return;
  const doc = _ugDocSync(key);
  let n = 0;
  box.innerHTML = doc.map((b, i) => {
    if (b.t === "text") {
      const ph = i === 0 ? "유입 경로, 검색어, 진입 순서를 적어주세요&#10;넣고 싶은 자리를 누른 뒤 「여기에 사진 넣기」 · 이미지를 붙여넣어도 됩니다." : "";
      return `<textarea class="ug-seg" data-seg="${i}" rows="1" placeholder="${ph}"></textarea>`;
    }
    n++;
    const im = b.item;
    const canUp = doc[i - 1].v.trim() !== "" || i >= 2;
    const canDown = doc[i + 1].v.trim() !== "" || i + 2 < doc.length;
    const st = im.state === "up" ? " up" : im.state === "bad" ? " bad" : "";
    const say = im.state === "up" ? "올리는 중…" : im.state === "bad" ? "올리지 못했어요 — 빼고 다시 넣어주세요" : "이 줄 자리에 사진이 보입니다";
    return `<div class="ug-pic${st}" data-pic="${i}">
        <button type="button" class="ug-pic-th" data-ugzoom="${i}" title="크게 보기"><img src="${escHtml(im.src || im.url)}" alt=""></button>
        <span class="ug-pic-tx"><b>사진 ${n}</b> <span>${say}</span></span>
        <button type="button" class="ug-btn" data-ugmv="-1" data-i="${i}"${canUp ? "" : " disabled"}>위로</button>
        <button type="button" class="ug-btn" data-ugmv="1" data-i="${i}"${canDown ? "" : " disabled"}>아래로</button>
        <button type="button" class="ug-btn del" data-ugdel="${i}">빼기</button>
      </div>`;
  }).join("");
  box.querySelectorAll("textarea.ug-seg").forEach(ta => { ta.value = doc[Number(ta.dataset.seg)].v; _ugAutoH(ta); });
  const wrap = box.closest(".rf-ug");
  if (wrap) wrap.querySelectorAll(".ug-ins,.ug-add").forEach(btn => {
    btn.disabled = n >= _IG_MAX;
    btn.title = n >= _IG_MAX ? `사진은 최대 ${_IG_MAX}장까지 넣을 수 있어요` : "";
  });
  _ugMirror(key);
  // 배지·안내줄도 같이 — 사진 올리기가 끝난 순간(_igUpload → _igRender → 여기)에도 "글 · 사진 N" 이 바로 맞는다
  const row = document.querySelector(`#rf_opt_rows .rf-opt-row[data-ig="${key}"]`);
  if (row) _ugMark(row);
}

/** 사진 줄 한 칸 옮기기 — 옆 글이 있으면 글 한 줄과 자리를 바꾸고, 바로 옆이 사진이면 둘을 바꾼다 */
function _ugMove(key, i, dir) {
  const doc = _ugSt().doc[key];
  if (!doc || !doc[i] || doc[i].t !== "pic") return false;
  const near = doc[i + dir], far = doc[i - dir];
  const nearV = near.v.replace(/\n+$/, "").replace(/^\n+/, "");
  if (nearV.trim() !== "") {
    const L = nearV.split("\n");
    const line = dir < 0 ? L.pop() : L.shift();
    near.v = L.join("\n");
    far.v = far.v.trim() === "" ? line : (dir < 0 ? line + "\n" + far.v : far.v + "\n" + line);
    return true;
  }
  const other = doc[i + 2 * dir];
  if (!other || other.t !== "pic") return false;
  const t = other.item; other.item = doc[i].item; doc[i].item = t;
  return true;
}

function _ugDocChanged(key) {
  _ugDocRender(key);
  if (typeof _onPreviewInput === "function") _onPreviewInput();
}

/** 넣을 자리 = 마지막으로 쓰던 글 칸의 커서(없으면 맨 끝) */
function _ugInsHere(key) {
  const box = document.getElementById("rf_ugdoc_" + key);
  const seg = _ugSt().caret[key];
  const ta = box && seg != null ? box.querySelector(`textarea.ug-seg[data-seg="${seg}"]`) : null;
  _ugSt().ins[key] = ta ? { seg: Number(seg), at: ta.selectionStart || 0 } : null;
}

/** 글·사진 칸 배선(멱등) — 클릭은 위임, 파일 입력은 addEventListener */
function _ugDocBind(key) {
  const box = document.getElementById("rf_ugdoc_" + key);
  const wrap = box && box.closest(".rf-ug");
  if (!box || !wrap || wrap.dataset.ugdocBound === "1") return;
  wrap.dataset.ugdocBound = "1";
  const file = wrap.querySelector("#rf_igf_" + key);
  const caret = (e) => { const ta = e.target.closest && e.target.closest("textarea.ug-seg"); if (ta) _ugSt().caret[key] = Number(ta.dataset.seg); };
  box.addEventListener("focusin", caret);
  box.addEventListener("input", (e) => {
    const ta = e.target.closest("textarea.ug-seg");
    if (!ta) return;
    const doc = _ugSt().doc[key];
    const b = doc && doc[Number(ta.dataset.seg)];
    if (b && b.t === "text") b.v = ta.value;
    _ugAutoH(ta);
    _ugMirror(key);
    const row = document.querySelector(`#rf_opt_rows .rf-opt-row[data-ig="${key}"]`);
    if (row) _ugMark(row);
    if (typeof _onPreviewInput === "function") _onPreviewInput();
    // 위로·아래로 가능 여부는 옆 글에 달렸다 — 버튼 상태만 고친다(글칸은 다시 그리지 않는다)
    box.querySelectorAll(".ug-pic").forEach(el => {
      const i = Number(el.dataset.pic);
      const up = el.querySelector('[data-ugmv="-1"]'), dn = el.querySelector('[data-ugmv="1"]');
      if (up) up.disabled = !(doc[i - 1].v.trim() !== "" || i >= 2);
      if (dn) dn.disabled = !(doc[i + 1].v.trim() !== "" || i + 2 < doc.length);
    });
  });
  wrap.addEventListener("click", (e) => {
    const mv = e.target.closest("[data-ugmv]");
    if (mv) { if (_ugMove(key, Number(mv.dataset.i), Number(mv.dataset.ugmv))) _ugDocChanged(key); return; }
    const del = e.target.closest("[data-ugdel]");
    if (del) {
      const b = (_ugSt().doc[key] || [])[Number(del.dataset.ugdel)];
      if (!b || b.t !== "pic") return;
      if (!confirm("이 사진을 가이드에서 뺄까요?")) return;
      const list = window._igState[key] || [];
      const at = list.indexOf(b.item);
      if (at >= 0) list.splice(at, 1);
      _ugDocChanged(key); _igSay(key, "사진을 뺐습니다.", "ok");
      return;
    }
    const zoom = e.target.closest("[data-ugzoom]");
    if (zoom) {
      const b = (_ugSt().doc[key] || [])[Number(zoom.dataset.ugzoom)];
      if (!b || b.t !== "pic") return;
      if (b.item.state === "up") { _igSay(key, "아직 올리는 중이에요.", "warn"); return; }
      if (b.item.state === "bad") { _igSay(key, "이 사진은 올리지 못했어요 — 빼고 다시 넣어주세요.", "bad"); return; }
      _igLbOpen(key, _igOk(key).indexOf(b.item));
      return;
    }
    if (e.target.closest("[data-ugins]")) { _ugInsHere(key); file?.click(); return; }
    if (e.target.closest("[data-ugadd]")) { _ugSt().ins[key] = null; file?.click(); return; }
  });
  // Ctrl+V — 이미지일 때만 가로챈다(글 붙여넣기는 기본 동작) · 그 커서 자리에 넣는다
  box.addEventListener("paste", (e) => {
    const ta = e.target.closest("textarea.ug-seg");
    const items = [...((e.clipboardData && e.clipboardData.items) || [])].filter(it => it.kind === "file" && /^image\//.test(it.type));
    if (!items.length) return;
    e.preventDefault();
    _ugSt().ins[key] = ta ? { seg: Number(ta.dataset.seg), at: ta.selectionStart || 0 } : null;
    (async () => { for (const it of items) { const f = it.getAsFile(); if (f) await _igUpload(key, f); } })();
  });
  // 파일 끌어다 놓기 — 글 칸 위에 놓으면 그 칸 끝, 그 밖이면 맨 끝
  const isFileDrag = e => [...((e.dataTransfer && e.dataTransfer.types) || [])].includes("Files");
  wrap.addEventListener("dragover", (e) => { if (!isFileDrag(e)) return; e.preventDefault(); wrap.classList.add("drag"); });
  wrap.addEventListener("dragleave", (e) => { if (!wrap.contains(e.relatedTarget)) wrap.classList.remove("drag"); });
  wrap.addEventListener("drop", (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault(); wrap.classList.remove("drag");
    const ta = e.target.closest && e.target.closest("textarea.ug-seg");
    _ugSt().ins[key] = ta ? { seg: Number(ta.dataset.seg), at: ta.value.length } : null;
    const files = [...((e.dataTransfer && e.dataTransfer.files) || [])];
    (async () => { for (const f of files) await _igUpload(key, f); })();
  });
}

/** 선택지 가이드 편집 블록(행 아래 접힘) — 파일 입력은 onclick 문자열 보간 없이 배선 */
function _ugBuild(key) {
  const box = document.createElement("div");
  box.className = "rf-ug";
  box.dataset.ug = key;
  // ★ 결정 278 — 글 칸 하나 안에 사진 줄이 끼어드는 모양(인트라넷 리뷰오더와 같은 규격)
  box.innerHTML =
    '<div class="rf-ug-h">가이드유입<span class="rf-ug-badge">없음</span><span class="rf-ug-max">사진 최대 ' + _IG_MAX + '장</span></div>' +
    '<div class="ug-doc" id="rf_ugdoc_' + key + '"></div>' +
    '<div class="ug-tools">' +
      '<button type="button" class="ug-ins" data-ugins="1">여기에 사진 넣기 <small>(글자 깜빡이는 자리)</small></button>' +
      '<button type="button" class="ug-add" data-ugadd="1">사진 끌어다 놓기 · 클릭해 고르기</button>' +
    '</div>' +
    '<textarea id="rf_wd_' + key + '" class="ug-mirror" hidden tabindex="-1" aria-hidden="true"></textarea>' +
    '<input type="file" id="rf_igf_' + key + '" accept="image/*" multiple class="ig-file">' +
    '<div class="ig-msg" id="rf_igm_' + key + '"></div>';
  const f = box.querySelector("#rf_igf_" + key);
  if (f) f.addEventListener("change", () => igPickFiles(key, f));
  return box;
}

/** HTML 조각 → 글(줄바꿈 유지 · 따옴표까지 풀어 준다 — 다시 저장할 때 &amp;quot; 로 두 번 감싸지 않게) */
function _ugHtmlText(h) {
  return String(h)
    .replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n").trim();
}

/** 저장값(HTML+배열) → 편집 상태. 사진은 HTML 속 자리 그대로, 목록에만 있는 사진은 맨 끝. 원본 HTML 은 보관했다가 미수정이면 되돌려준다. */
function _ugLoad(row, key, rawHtml, images) {
  const raw = String(rawHtml || "");
  const blocks = [], urls = [];
  const re = new RegExp("<" + "img" + "\\b[^>]*>", "gi");
  let last = 0, m;
  const addText = (h) => { const t = _ugHtmlText(h); if (t) blocks.push({ t: "text", v: t }); };
  while ((m = re.exec(raw))) {
    addText(raw.slice(last, m.index));
    last = re.lastIndex;
    const src = m[0].match(/src\s*=\s*["']([^"']+)["']/i);
    const u = src ? src[1].trim() : "";
    if (_IG_URL_RE.test(u)) { blocks.push({ t: "pic", url: u }); urls.push(u); }
  }
  addText(raw.slice(last));
  // 배열(inflow_guide_images)과 본문 <img> 를 합친다 — 중복 토큰은 `_igSetList` 가 접는다
  _igSetList(key, urls.concat(Array.isArray(images) ? images : []));
  const byTok = new Map(_igOk(key).map(x => [x.tok, x]));
  const used = new Set(), doc = [];
  blocks.forEach(b => {
    if (b.t === "text") { doc.push(b); return; }
    const it = byTok.get(_igTok(b.url));
    if (it && !used.has(it)) { used.add(it); doc.push({ t: "pic", item: it }); }
  });
  _igOk(key).forEach(it => { if (!used.has(it)) doc.push({ t: "pic", item: it }); });
  _ugSt().doc[key] = _ugDocNorm(doc);
  _ugSt().ins[key] = null;
  _ugMirror(key);
  row.dataset.ugRaw = raw;
  row.dataset.ugSig = _ugSig(key);
}

/** 편집 상태 → 저장값. 글도 사진 자리도 그대로면 **원본 HTML 바이트 그대로**(단락·링크 보존). */
function _ugCompose(row, key) {
  if (!key || !window._igState[key]) return { html: "", images: [] };
  _ugDocSync(key);
  const images = _igUrls(key);
  const raw = String(row.dataset.ugRaw || "");
  if (raw && _ugSig(key) === String(row.dataset.ugSig || "")) return { html: raw, images };
  const escT = s => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const segs = (_ugSt().doc[key] || []).filter(b => b.t === "pic" ? b.item.state === "ok" : b.v.trim() !== "");
  let lastText = -1;
  segs.forEach((b, i) => { if (b.t === "text") lastText = i; });
  const tagOf = b => `<img src="${escHtml(b.item.url)}">`;
  // 글 사이 사진 = 그 자리에(앞뒤 <br> — 인트라넷 주소 줄을 서버가 HTML 로 바꾼 모양과 같다) · 맨 끝 사진 = 끝에 이어 붙임(종전 모양)
  const inline = segs.slice(0, lastText + 1).map(b => b.t === "text" ? escT(b.v.trim()).replace(/\n/g, "<br>") : tagOf(b)).join("<br>");
  const tail = segs.slice(lastText + 1).map(tagOf).join("");
  if (!inline && !tail) return { html: "", images: [] };
  return { html: inline + tail, images };
}

/** 행 아래 안내줄(.rf-ug-cta)에 "가이드 있음/없음" 표시 — 접혀 있어도 설정 상태가 보이게 */
function _ugMark(row) {
  const key = row && row.dataset.ig;
  if (!key) return;
  const ta = document.getElementById(_IG_TA[key]);
  const n = _igOk(key).length;
  const has = !!(String(ta ? ta.value : "").trim() || n);
  row.classList.toggle("ug-has", has);
  const unitEl = row.closest(".rf-unit");
  if (unitEl) {
    unitEl.classList.toggle("ug-has", has);
    const badge = unitEl.querySelector(".rf-ug-badge");
    if (badge) badge.textContent = has ? (n ? (String(ta ? ta.value : "").trim() ? "글 · 사진 " + n : "사진 " + n) : "글") : "없음";
  }
  const cta = unitEl && unitEl.querySelector(".rf-ug-cta");
  if (!cta) return;
  cta.classList.toggle("has", has);
  cta.title = has ? "이 선택지 전용 유입가이드가 설정되어 있습니다 — 눌러서 확인·수정" : "이 선택지 전용 유입가이드 — 눌러서 안내글·사진 추가";
  const st = cta.querySelector(".rf-ug-cta-st");
  if (st) st.textContent = has ? ("설정됨" + (n ? " · 사진 " + n + "장" : "")) : "비어 있음(공고 공통 안내로 표시됨)";
}

/**
 * ★ DOM 에 붙은 **뒤에** 위젯을 살린다 — `_igBind`/`_igRender`/`_ugLoad` 는 전부
 *   `document.getElementById` 로 요소를 찾으므로 만들 때(detached) 부르면 조용히 no-op 이 된다.
 *   `_igBind` 는 멱등(strip.dataset.igBound)이라 여러 번 불러도 안전.
 */
function _ugAttachAll() {
  document.querySelectorAll("#rf_opt_rows .rf-opt-row").forEach(r => {
    const key = r.dataset.ig;
    if (!key) return;
    if (r._ugPending) { _ugLoad(r, key, r._ugPending.html, r._ugPending.images); r._ugPending = null; }
    _ugDocBind(key);
    _igRender(key);      // 선택지 칸은 글·사진 줄을 그린다(_igRender → _ugDocRender)
    _ugMark(r);
  });
}

/** 세 칸 초기화(모달 열 때)
 *  ★ 배선도 여기서 한 번 더 시도한다(멱등) — 리뷰웹시스템[3버전]은 모달을 **뷰를 열 때** 마운트하므로
 *    스크립트 로드 시점 배선만 두면 그 화면에서는 스트립이 통째로 죽는다. */
function _igResetAll() {
  if (typeof _ugDropAll === "function") _ugDropAll();   // 선택지별 가이드 키(u0…)도 함께 버린다
  window._igState = { inflow: [], review: [], notes: [] };
  window._wdInflowTextHtml = "";
  window._wdInflowOrigTokens = "";
  Object.keys(_IG_FIELDS).forEach(_igBind);
  _igRenderAll();
}
function _igRenderAll() { Object.keys(_IG_FIELDS).forEach(_igRender); }

let _igMsgTimer = {};
function _igSay(field, msg, kind) {
  const el = document.getElementById("rf_igm_" + field);
  if (!el) return;
  el.textContent = msg || "";
  el.className = "ig-msg " + (kind || "");
  clearTimeout(_igMsgTimer[field]);
  // 성공 안내는 잠시 뒤 지운다(경고·오류는 남긴다 — 사람이 조치해야 하는 상태다)
  if (kind === "ok") _igMsgTimer[field] = setTimeout(() => { if (el.textContent === msg) _igSay(field, ""); }, 2500);
}

function _igRender(field) {
  // 결정 278 — 선택지 칸은 스트립이 아니라 글·사진 줄(_ugDocRender)이 사진을 보여 준다(올리는 중·실패 표시 포함)
  if (_UG_KEY_RE.test(field) && document.getElementById("rf_ugdoc_" + field)) { _ugDocRender(field); return; }
  const strip = document.getElementById("rf_ig_" + field);
  if (!strip) return;
  const list = window._igState[field] || [];
  // canonical 3칸(유입·리뷰·특이) — 사진 뒤에 [추가] 타일. 선택지 칸은 위에서 글·사진 줄로 갈라졌다(결정 278).
  let h = "";
  if (!list.length) {
    h = `<button type="button" class="ig-empty" data-igadd="1">
           <span class="t1">＋ 사진 넣기</span><span class="t2">끌어다 놓기 · Ctrl+V<br>클릭</span></button>`;
  } else {
    list.forEach((im, i) => {
      const cls = "ig-thumb" + (im.state === "up" ? " up" : im.state === "bad" ? " bad" : "");
      // ★ onclick 없음(위임) · 넘기는 값은 인덱스뿐 — 주소·파일명을 속성에 보간하지 않는다
      h += `<button type="button" class="${cls}" data-igi="${i}" draggable="false" title="클릭하면 크게 보기">
              <img src="${escHtml(im.src || im.url)}" alt="">
              <span class="ig-g" data-iggrip="1" title="끌어서 순서 바꾸기">⠿</span>
              <span class="ig-n">${i + 1}</span>
              <span class="ig-x" data-igdel="${i}" title="이 사진 빼기">✕</span>
            </button>`;
    });
    if (list.length < _IG_MAX) {
      h += `<button type="button" class="ig-add" data-igadd="1" title="사진 추가">
              <span class="plus">＋</span><span>추가</span></button>`;
    }
  }
  strip.innerHTML = h;
  strip.classList.toggle("err", list.some(x => x.state === "bad"));
  if (list.length > _IG_MAX) {
    _igSay(field, `${_IG_MAX}장을 넘겼어요 — ${list.length - _IG_MAX}장을 빼주세요. (자동으로 지우지 않습니다)`, "warn");
  }
}

/** ★ 넣는 길 3가지가 전부 지나는 단 하나의 함수 */
async function _igUpload(field, file) {
  const list = window._igState[field] || (window._igState[field] = []);
  if (list.length >= _IG_MAX) { _igSay(field, `사진은 칸마다 최대 ${_IG_MAX}장까지 넣을 수 있어요 — 먼저 빼주세요.`, "warn"); return; }
  if (!/^image\//.test(file.type || "")) { _igSay(field, "사진 파일만 넣을 수 있어요.", "bad"); return; }
  if (file.size > _IG_MAX_MB * 1024 * 1024) { _igSay(field, `${_IG_MAX_MB}MB 이하 사진만 넣을 수 있어요.`, "bad"); return; }

  const dataUrl = await new Promise((res, rej) => {
    const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = rej; r.readAsDataURL(file);
  });
  const item = { url: "", tok: "", src: dataUrl, state: "up", name: file.name || "paste.png" };
  list.push(item);
  _igRender(field);
  _igSay(field, "사진을 올리는 중… 끝나면 저장할 수 있어요.", "warn");
  try {
    const resp = await fetch(API_BASE_URL + "/api/order/guide-image", {
      method: "POST",
      headers: { "Content-Type": "application/json", ..._getAuthHeaders() },
      body: JSON.stringify({ imageBase64: dataUrl.split(",")[1], mimeType: file.type || "image/png",
                             fileName: `wd_${field}_${Date.now()}` }),
    });
    const j = await resp.json();
    if (!resp.ok || !j.ok || !j.url || !_IG_URL_RE.test(String(j.url))) throw new Error(j.error || "업로드 실패");
    item.url = String(j.url); item.tok = _igTok(item.url); item.state = "ok";
    _igSay(field, _igBusy() ? "사진을 올리는 중…" : "사진이 추가되었습니다.", _igBusy() ? "warn" : "ok");
  } catch (e) {
    item.state = "bad";
    _igSay(field, _irFail("사진을 올리지 못했어요", e) + " · ✕로 빼고 다시 넣어주세요.", "bad");
  }
  _igRender(field);
  _onPreviewInput();
}

function igPickFiles(field, input) {
  const files = [...(input.files || [])];
  input.value = "";                                    // 같은 파일을 다시 고를 수 있게
  (async () => { for (const f of files) await _igUpload(field, f); })();
}

/* ── 확대 팝업 — body 직속 · 그 칸의 사진 안에서만 이동 · 끝에서 순환하지 않는다 ── */
let _igLbList = [], _igLbIdx = 0, _igLbField = "";
function _igLightboxEl() {
  let el = document.getElementById("igLightbox");
  if (el) return el;
  el = document.createElement("div");
  el.id = "igLightbox";
  el.tabIndex = -1;                                     // ★ 열 때 여기로 포커스를 옮긴다(방향키 확보)
  el.innerHTML =
    `<div class="iglb-wrap">
       <img id="igLbImg" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" alt="">
       <button type="button" class="iglb-close" title="닫기 (Esc)">✕</button>
     </div>
     <div class="iglb-bar">
       <button type="button" class="iglb-btn" data-iglb="-1" title="이전 (←)">‹</button>
       <span id="igLbCnt">1 / 1</span>
       <button type="button" class="iglb-btn" data-iglb="1" title="다음 (→)">›</button>
     </div>
     <div class="iglb-fld" id="igLbFld"></div>
     <div class="iglb-tip">← → 이동 · Esc 닫기 · 바깥을 눌러도 닫혀요</div>`;
  document.body.appendChild(el);                        // ★ body 직속(모달 스크롤 컨테이너 밖)
  el.addEventListener("click", (e) => {
    const step = e.target.closest("[data-iglb]");
    if (step) { _igLbStep(Number(step.getAttribute("data-iglb"))); return; }
    if (e.target === el || e.target.closest(".iglb-close")) _igLbClose();
  });
  return el;
}
let _igLbOpener = null;   // 닫을 때 포커스를 돌려줄 곳(원래 있던 자리)
function _igLbOpen(field, i) {
  _igLbList = _igOk(field);
  if (!_igLbList.length) return;
  _igLbField = field;
  _igLbIdx = Math.max(0, Math.min(i, _igLbList.length - 1));
  const el = _igLightboxEl();
  el.classList.add("on");
  /* ★★ 포커스를 팝업으로 가져온다 — 글을 쓰다가 썸네일을 누른 경우 포커스가 textarea 에
     남아 **방향키가 무시**됐다(실측: 텍스트칸 포커스 상태로 열면 ← → 가 안 먹음).
     닫을 때는 원래 자리로 돌려준다(작성 흐름이 끊기지 않게). */
  _igLbOpener = (document.activeElement && document.activeElement !== document.body) ? document.activeElement : null;
  try { el.focus({ preventScroll: true }); } catch (_) { try { el.focus(); } catch (_) {} }
  _igLbPaint();
}
function _igLbPaint() {
  const it = _igLbList[_igLbIdx]; if (!it) return;
  const el = _igLightboxEl();
  el.querySelector("#igLbImg").src = it.url || it.src;
  el.querySelector("#igLbCnt").textContent = `${_igLbIdx + 1} / ${_igLbList.length}`;
  el.querySelector("#igLbFld").textContent = _IG_FIELDS[_igLbField] || "";
  el.querySelectorAll("[data-iglb]").forEach(b => {
    b.disabled = Number(b.getAttribute("data-iglb")) < 0 ? _igLbIdx === 0 : _igLbIdx === _igLbList.length - 1;
  });
}
function _igLbStep(d) {
  const n = _igLbIdx + d;
  if (n < 0 || n >= _igLbList.length) return;          // 끝에서 순환하지 않는다
  _igLbIdx = n; _igLbPaint();
}
function _igLbClose() {
  const el = document.getElementById("igLightbox");
  if (el) { el.classList.remove("on"); const im = el.querySelector("#igLbImg"); if (im) im.removeAttribute("src"); }
  // 포커스를 원래 자리로(없어졌으면 그냥 둔다 — 엉뚱한 곳으로 옮기지 않는다)
  if (_igLbOpener && document.contains(_igLbOpener)) { try { _igLbOpener.focus({ preventScroll: true }); } catch (_) {} }
  _igLbOpener = null;
}

/* ── 배선: 스트립 클릭·붙여넣기·드래그 · 키 리스너는 최상위 1회 ── */
let _igDrag = { field: "", i: -1 };
function _igBind(field) {
  const strip = document.getElementById("rf_ig_" + field);
  const ta = document.getElementById(_IG_TA[field]);
  if (!strip || strip.dataset.igBound === "1") return;
  strip.dataset.igBound = "1";

  strip.addEventListener("click", (e) => {
    const del = e.target.closest("[data-igdel]");
    if (del) {
      e.stopPropagation();
      const i = Number(del.getAttribute("data-igdel"));
      if (confirm(`이 사진을 ${_IG_FIELDS[field]}에서 뺄까요?`)) {
        (window._igState[field] || []).splice(i, 1);
        _igRender(field); _igSay(field, "사진을 뺐습니다.", "ok"); _onPreviewInput();
      }
      return;
    }
    if (e.target.closest("[data-igadd]")) { document.getElementById("rf_igf_" + field)?.click(); return; }
    const th = e.target.closest("[data-igi]");
    if (!th) return;
    const i = Number(th.getAttribute("data-igi"));
    const im = (window._igState[field] || [])[i];
    if (!im) return;
    if (im.state === "bad") { _igSay(field, "이 사진은 업로드에 실패했어요 — ✕로 빼고 다시 넣어주세요.", "bad"); return; }
    if (im.state === "up") { _igSay(field, "아직 올리는 중이에요.", "warn"); return; }
    _igLbOpen(field, _igOk(field).indexOf(im));
  });

  // Ctrl+V — 이미지일 때만 가로챈다(텍스트 붙여넣기는 기본 동작 유지)
  const onPaste = (e) => {
    const items = [...((e.clipboardData && e.clipboardData.items) || [])]
      .filter(it => it.kind === "file" && /^image\//.test(it.type));
    if (!items.length) return;
    e.preventDefault();
    (async () => { for (const it of items) { const f = it.getAsFile(); if (f) await _igUpload(field, f); } })();
  };
  strip.addEventListener("paste", onPaste);
  if (ta) ta.addEventListener("paste", onPaste);

  // 바깥에서 온 파일 드래그 = 업로드 / 안에서 끄는 것 = 순서 변경 (dataTransfer 종류로 구분)
  const isFileDrag = e => [...((e.dataTransfer && e.dataTransfer.types) || [])].includes("Files");
  strip.addEventListener("dragover", (e) => {
    if (isFileDrag(e)) { e.preventDefault(); strip.classList.add("drag"); return; }
    if (_igDrag.field === field) { e.preventDefault(); _igMarkDrop(strip, e); }
  });
  strip.addEventListener("dragleave", (e) => { if (e.target === strip) { strip.classList.remove("drag"); _igClearMarks(strip); } });
  strip.addEventListener("drop", (e) => {
    if (isFileDrag(e)) {
      e.preventDefault(); strip.classList.remove("drag");
      const files = [...((e.dataTransfer && e.dataTransfer.files) || [])];
      (async () => { for (const f of files) await _igUpload(field, f); })();
      return;
    }
    if (_igDrag.field !== field) return;
    e.preventDefault();
    const t = _igDropTarget(e);
    _igClearMarks(strip);
    if (!t) return;
    const list = window._igState[field] || [];
    let to = t.i + (t.after ? 1 : 0);
    const from = _igDrag.i;
    if (to > from) to--;
    if (to === from || from < 0) return;
    list.splice(to, 0, list.splice(from, 1)[0]);
    _igRender(field); _igSay(field, "순서를 바꿨습니다 — 리뷰어에게 이 순서로 보입니다.", "ok"); _onPreviewInput();
  });

  // ⠿ 손잡이를 누른 동안에만 draggable(입력 텍스트 선택·클릭 확대와 무충돌)
  strip.addEventListener("mousedown", (e) => {
    const th = e.target.closest("[data-igi]");
    if (th) th.setAttribute("draggable", e.target.closest("[data-iggrip]") ? "true" : "false");
  });
  strip.addEventListener("dragstart", (e) => {
    const th = e.target.closest("[data-igi]");
    if (!th || th.getAttribute("draggable") !== "true") { e.preventDefault(); return; }
    _igDrag = { field, i: Number(th.getAttribute("data-igi")) };
    th.classList.add("dragging");
    // 'Files'가 아닌 커스텀 종류만 담는다 → 업로드 경로가 이 드래그에 반응하지 않는다
    try { e.dataTransfer.setData("application/x-ig-reorder", String(_igDrag.i)); } catch (_) {}
    e.dataTransfer.effectAllowed = "move";
  });
  strip.addEventListener("dragend", () => { _igDrag = { field: "", i: -1 }; _igClearMarks(strip); _igRender(field); });
}
function _igDropTarget(e) {
  const th = e.target.closest ? e.target.closest("[data-igi]") : null;
  if (!th) return null;
  const r = th.getBoundingClientRect();
  // 오른쪽 절반에 놓으면 그 뒤 — 항상 앞이면 끝자리로 옮길 수가 없다
  return { i: Number(th.getAttribute("data-igi")), after: (e.clientX - r.left) > r.width / 2 };
}
function _igMarkDrop(strip, e) {
  _igClearMarks(strip);
  const t = _igDropTarget(e); if (!t) return;
  const th = strip.querySelector(`[data-igi="${t.i}"]`);
  if (th) th.classList.add(t.after ? "dropR" : "dropL");
}
function _igClearMarks(strip) {
  strip.querySelectorAll("[data-igi]").forEach(n => n.classList.remove("dropL", "dropR", "dragging"));
}

/* 키 리스너는 최상위 1회 — 팝업을 열 때마다 걸면 겹쳐 쌓여 한 번 눌러 여러 장 건너뛴다 */
if (typeof window !== "undefined" && !window._igKeyBound) {
  window._igKeyBound = true;
  document.addEventListener("keydown", (e) => {
    const el = document.getElementById("igLightbox");
    if (!el || !el.classList.contains("on")) return;
    /* ★★ 팝업이 열려 있는 동안에는 **포커스가 어디에 있든** ← → Esc 를 받는다.
       종전엔 input/textarea 포커스면 무시했는데, 글을 쓰다가 썸네일을 누르면 포커스가
       그대로 남아 **방향키가 안 먹었다**(실측 재현). 화면 전체를 덮은 팝업이 열린 상태에서
       타이핑 중일 수는 없다 — 그리드 방향키(입력 중 미가로채기) 규율과는 상황이 다르다.
       브라우저 단축키(Ctrl/Alt/Cmd 조합)는 그대로 흘려보낸다. */
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.key === "Escape") { _igLbClose(); e.preventDefault(); }
    else if (e.key === "ArrowLeft") { _igLbStep(-1); e.preventDefault(); }
    else if (e.key === "ArrowRight") { _igLbStep(1); e.preventDefault(); }
  });
  window.igPickFiles = igPickFiles;
  Object.keys(_IG_FIELDS).forEach(_igBind);
}

function _syncSourceWorkOrderLinkUi() {
  const sourceMode = !!_woPrefillOrderId;
  const sheetRow = document.getElementById("rf_sheet_link_row");
  const sourceInfo = document.getElementById("rf_work_order_link_info");
  const headingNote = document.getElementById("rf_link_heading_note");
  if (sheetRow) sheetRow.style.display = sourceMode ? "none" : "";
  if (headingNote) headingNote.textContent = sourceMode
    ? "작업오더 작업표에 자동 연결됩니다"
    : "시트·탭이 없으면 공고가 동작하지 않습니다";
  if (sourceInfo) {
    sourceInfo.style.display = "none";
    sourceInfo.textContent = "";
  }
}

/** 게시 전 자동 점검 — 서버 활성화 게이트와 동일 3항목(빠지면 active 저장이 서버에서 거부됨) */
function participationCheckErrors() {
  const errs = [];
  const tabKey = document.getElementById("rf_linked_tab")?.value || "";
  const tabMeta = _recruitTabList.find(x => x.key === tabKey);
  // 시트 미연결 공고는 허용한다. 다만 연결을 선택했다면 탭 gid까지 완성되어야
  // 리네임·시트쓰기 대상이 엇갈리지 않는다.
  if (tabKey && !(tabMeta && tabMeta.tabGid)) errs.push("선택한 시트 탭의 gid를 확인해주세요");
  const manager = document.getElementById("rf_manager")?.value.trim() || "";
  const channel = document.getElementById("rf_channel")?.value.trim() || "";
  const startDate = document.getElementById("rf_start_date")?.value || "";
  // ★ 결정 409: 네이버예약리뷰는 구매채널·모집 시작일·하루 인원이 없다(날짜별 인원은 리뷰오더가 정하고 리뷰어가 날짜를 고른다)
  const _wkBooking = ["booking", "receipt"].includes(document.getElementById("rf_work_kind")?.value || "");   // ★ 결정 434: 영수증리뷰도 같다(매장 방문 · 남은 영수증이 정원)
  if (!manager) errs.push("담당자를 선택해주세요");
  if (!channel && !_wkBooking) errs.push("구매채널을 선택해주세요");
  if (!startDate && !_wkBooking) errs.push("모집 시작일을 입력해주세요");
  const ws = document.getElementById("rf_window_start")?.value || "";
  const we = document.getElementById("rf_window_end")?.value || "";
  // 자율주문(종일 오픈) = 양쪽 모두 비움 허용. 한쪽만 입력/역전은 오류(서버 게이트와 동일 규칙)
  if ((ws || we) && (!ws || !we || we <= ws)) errs.push("구매시간은 시작<종료로 입력하거나, 자율주문이면 양쪽 모두 비워주세요");
  const dl = Number(document.getElementById("rf_daily_limit")?.value || 0);
  // ★ 127: 블로그는 '그날 정원' 개념이 없다(구매일 미정·승인제) — 일건수 요구를 면제한다.
  //   저장 payload 가 총모집(무제한이면 9999)으로 자동 채우므로 서버 게이트도 통과한다.
  const _wkBlog = (document.getElementById("rf_work_kind")?.value || "") === "blog";
  if (!(dl >= 1) && !_wkBlog && !_wkBooking) errs.push("하루 진행 인원(1 이상)을 입력해주세요");
  return errs;
}
function renderPartCheck() {
  const box = document.getElementById("rf_part_check");
  if (!box) return;
  const errs = participationCheckErrors();
  const tabKey = document.getElementById("rf_linked_tab")?.value || "";
  const _ws = document.getElementById("rf_window_start")?.value || "";
  const _we = document.getElementById("rf_window_end")?.value || "";
  const items = [
    {
      label: tabKey ? "시트 탭 연결됨 (gid)" : "시트 탭 미연결 — 나중에 추가 가능",
      fail: errs.some(e => e.includes("gid")),
    },
    { label: (!_ws && !_we) ? "구매시간 미설정 = 자율주문(종일 오픈)" : "구매시간 입력됨 (시작 < 종료)",
      fail: errs.some(e => e.includes("구매시간")) },
    { label: "하루 진행 인원 입력됨", fail: errs.some(e => e.includes("하루 진행")) },
  ];
  // 👥 타계정 참여(063): 게이트가 아니라 "지금 이 설정으로 게시된다"는 확인 항목(항상 통과 = 초록)
  {
    const _ma = document.getElementById("rf_multi_account");
    if (_ma) {
      const _md = Number(document.getElementById("rf_multi_daily")?.value || 0);
      // ★ 0=무제한은 정책상 허용(PRD §09-5)이지만 "한 사람이 자리를 싹쓸이"할 수 있어 경고로 표시(비차단).
      items.push({
        label: _ma.checked
          ? (_md > 0
              ? ("타계정 참여: 가능 (명의당 1건 · 하루 " + _md + "계정)")
              : "타계정 참여: 가능 — 하루한도 무제한(한 사람이 여러 자리를 가져갈 수 있어요)")
          : "타계정 참여: 불가 (로그인 계정 1건만)",
        fail: false,
        warn: _ma.checked && !(_md > 0),
      });
    }
  }
  // 🔎 연결 탭 옵션 칸 대조(경고 전용 — 게시는 막지 않는다)
  try { (_optColumnCheckItems() || []).forEach(i => items.push(i)); } catch (_) { /* fail-soft */ }
  // ★ 3색: 실패(빨강, 게시 차단) / 경고(호박, 게시는 가능하나 운영 주의) / 통과(초록)
  box.innerHTML = items.map(i =>
    `<div style="display:flex;align-items:center;gap:7px;font-size:.74rem;font-weight:600;border-radius:8px;padding:6px 10px;
       ${i.fail ? "color:#B91C1C;background:#FEF2F2;border:1px solid #FECACA"
        : (i.warn ? "color:#92400E;background:#FFFBEB;border:1px solid #FCD34D"
                  : "color:#065F46;background:#ECFDF5;border:1px solid #6EE7B7")}">
       ${i.fail ? "✗" : (i.warn ? "⚠" : "✓")} ${i.label}</div>`).join("");
}

/* ═══════════════════════════════════════
   🧩 상품 옵션표 (061 3단계) — 옵션별 금액·정원·하루건수

   ★★ 작업 종류 2모드(2026-08-07 우레온 건): 'none' = 옵션 없는 작업(옵션명 칸 없음) /
      'opt' = 옵션 있는 작업(상품 그룹 + 옵션 행). **모드가 옵션 유무의 단일 출처**라
      `readOptRows`·`_readProdRows` 둘 다 모드를 보고 판단한다 — 숨은 칸에 값이 남아 있어도
      옵션으로 새어 나가지 않는다(옵션 없는 작업에서 상품명 조각이 옵션이 되던 사고의 구조적 차단).
   ═══════════════════════════════════════ */
/** 현재 진행상품 입력 모드 — 'none'(옵션 없는 작업) | 'opt'(옵션 있는 작업) */
function _prodMode() {
  if (typeof rfDualActive === "function" && rfDualActive()) return "none";
  /* ★★ 결정 277(사용자 확정 2026-10-22 「3.가」) — 공고 전체의 "옵션 없는/있는 작업" 스위치는 없다.
     상품 카드마다 옵션 있음·없음을 고르고(인트라넷 리뷰오더 상품 카드와 같다), 저장 모양(선택지 원장 유무)은
     **카드 구성에서 정해진다** — 작업오더 → 공고 자동 생성 규칙(`_woProductMode`)과 같은 규칙:
       · 살아 있는 상품 카드가 둘 이상이거나, 옵션 있는 상품이 있거나 → 'opt'(선택지 원장)
       · 옵션 없는 상품 하나 → 그 상품에 전용 유입가이드가 있으면 'opt', 없으면 'none'(원장 없이 공고 하나로)
       · ★ 선택지 원장이 살아 있던 공고는 'opt' 를 유지한다(손대지 않은 저장이 원장을 지우지 않게 — 종전 자동 판정과 같은 기준)
     ★ 마감 줄만 있는 카드는 세지 않는다(마감만 남은 공고 = 옵션 없는 공고 · 결정 029·042 — 정원은 공고 원장이 말한다). */
  const boxes = Array.from(document.querySelectorAll("#rf_opt_rows .rf-gp"));
  if (!boxes.length) {
    const el = document.getElementById("rf_prod_mode");
    return (el && el.value === "opt") ? "opt" : "none";
  }
  const live = boxes.filter(b => Array.from(b.querySelectorAll(".rf-opt-row")).some(r => r.dataset.status !== "closed"));
  if (!live.length) return "none";
  const allProduct = live.every(b => b.dataset.unit === "product");
  /* ★★ 원장 없이 상품 여러 줄로 저장된 옛 공고·구조화 옵션 없는 작업오더(부르는 쪽이 'none' 을 명시 = _rfForcedNone)는
     카드가 여럿이어도 'none' 이다 — 손대지 않은 저장이 상품 단위 원장을 새로 만들면 리뷰어 화면이 「옵션 고르기」로 바뀐다
     (코드 리뷰 실측: 종전 'none' 은 늘 [] 를 보냈다). 사람이 [+ 상품 추가]를 누르면 새 규칙으로 돌아간다(addOptRow). */
  if (live.length > 1 && !(window._rfForcedNone && allProduct)) return "opt";
  if (!allProduct) return "opt";
  if (window._rfLiveLedger) return "opt";
  for (const b of live) {
    const r = b.querySelector(".rf-opt-row");
    if (r && r.dataset.ig && typeof _ugCompose === "function") {
      const g = _ugCompose(r, r.dataset.ig);
      if (String(g.html || "").trim() || (Array.isArray(g.images) && g.images.length)) return "opt";
    }
  }
  return "none";
}
/** 모드 표시만 갱신(값 변환·재렌더 없음) */
function _applyProdModeUi(m) {
  const el = document.getElementById("rf_prod_mode"); if (el) el.value = m;
  const wrap = document.getElementById("rf_opt_wrap");
  if (wrap) { wrap.classList.toggle("rf-pm-opt", m === "opt"); wrap.classList.toggle("rf-pm-none", m !== "opt"); wrap.classList.add("rf-cards"); }
  // ★ 결정 214(Codex P2): 선택지 원장을 만들지 않는 구성(옵션 없는 상품 하나)에서는 상품 사진 줄을 숨긴다(올려도 버려지는 막다른 길 방지)
  document.querySelectorAll("#rf_opt_rows .rf-opt-thumb-line").forEach(l => { l.style.display = m === "opt" ? "flex" : "none"; });
  _rfRefreshCards();
}
/** 옵션 유무 선택 바로 아래 한 줄 안내. 진행상품 수가 아직 없으면 기본 1건으로 안내한다. */
function _renderProdModeHelp() {
  const el = document.getElementById("rf_prod_mode_help");
  if (!el) return;
  const mode = _prodMode();
  const productCount = Math.max(1, _readProdRows().filter(r => r.productName || r.payAmount).length);
  el.dataset.mode = mode;
  el.textContent = mode === "opt"
    ? "옵션을 추가하면 리뷰어가 참여 시 옵션을 직접 선택합니다(2개 이상일 때 선택창 노출)."
    : "옵션 없이 진행하는 작업 " + productCount + "건 — 리뷰어는 옵션 선택 없이 바로 참여합니다.";
}
/** 자동 판정 사유 문구(조용한 자동 선택 금지 — 왜 이 모드인지 화면이 말한다) */
function _setProdModeNote(txt) {
  const n = document.getElementById("rf_prod_mode_note");
  if (n) n.textContent = txt || "";
}
/**
 * 표 전체 렌더 — 모드에 맞는 모양으로 다시 그린다.
 * ★ 행 DOM(.rf-opt-row + 다섯 입력칸)은 두 모드 공통 — 'opt' 모드는 상품 그룹으로 감싸기만 한다.
 */
function _renderProdTable(rows) {
  const wrap = document.getElementById("rf_opt_rows");
  if (!wrap) return;
  _ugDropAll();                 // 표를 통째로 갈아치우므로 옛 선택지 가이드 키를 먼저 버린다
  wrap.innerHTML = "";
  const list = rows || [];
  // ★ 결정 277 — 언제나 상품 카드로 그린다(인트라넷 리뷰오더 상품 카드와 같은 모양).
  //   옵션 단위 줄은 같은 상품끼리 한 카드로 묶고, 상품 단위(옵션 없는 상품)는 그 자체가 카드 하나다.
  const groups = [];
  list.forEach(r => {
    const unit = (r.unitKind === "product" || r.unit_kind === "product") ? "product" : "option";
    const key = r.productName || "";
    const last = groups.length ? groups[groups.length - 1] : null;
    const g = (last && unit === "option" && last.unit === "option" && last.name === key) ? last : null;
    if (g) g.rows.push(r); else groups.push({ name: key, unit, rows: [r] });
  });
  if (!groups.length) groups.push({ name: "", unit: "product", rows: [{}] });   // 빈 공고 = 상품 카드 하나(인트라넷과 같다)
  groups.forEach(g => wrap.appendChild(_buildProdGroup(g)));
  _ugAttachAll();
  _markDupProductNames();
  _optSummary();
  _syncPreviewFromOptRows();
  _syncGroupTotals();
  _syncQuotaLockUi();
}
/**
 * 상품 그룹 — 머리(상품명 · [옵션 있음|옵션 없음] · 총인원 자동합계) + 행 + [＋ 옵션 추가]
 * ★★ 134 복합 작업: 한 작업 안에 **옵션 있는 상품과 옵션 없는 상품이 함께** 있을 수 있다.
 *    그룹의 `data-unit` 이 그 상품의 선택 단위를 정한다 —
 *      'option'  = 옵션 하나하나가 리뷰어의 선택지(종전 그대로)
 *      'product' = 그 상품 자체가 선택지 하나(옵션명 칸이 아예 없다)
 *    그래서 옵션 없는 상품도 자기 유입가이드·정원·금액을 가질 수 있다.
 */
function _buildProdGroup(g) {
  const box = document.createElement("div");
  box.className = "rf-gp rf-card";
  const unit0 = (g && g.unit === "product") ? "product" : "option";
  box.dataset.unit = unit0;
  box.classList.toggle("rf-gp-noopt", unit0 === "product");
  const rows0 = (g && g.rows && g.rows.length) ? g.rows : [{}];
  /* 상품 메인 주소(결정 277) — 옵션 없는 상품은 그 줄 주소가 곧 상품 주소. 옵션 있는 상품은 저장된 상품 주소(198 이후 줄)가 있을 때만
     "아는 값"(puKnown) — 모르는 채로 보내면 빈 값으로 지우게 되므로, 사람이 고치기 전에는 보내지 않는다(readOptRows). */
  const savedPu = rows0.map(r => r.productUrl ?? r.product_url).find(v => v !== undefined && v !== null && String(v).trim() !== "");
  const orderPu = (window._rfOrderProductUrls || {})[String(g && g.name || "").replace(/\|/g, "").trim()] || "";
  const firstUrl = String(rows0[0].optionUrl ?? rows0[0].option_url ?? rows0[0].url ?? "");
  const pu0 = unit0 === "product" ? String(savedPu || firstUrl || "") : String(savedPu || "");
  /* ★ 저장돼 있던 줄(savedOptKey)인데 상품 주소가 없으면(198 이전) 옵션 없는 상품이라도 "모름" — 사람이 고치기 전엔 null 로 보낸다
     (코드 리뷰 2026-10-22: 그 줄 주소를 상품 주소로 보내면 공고에만 다르게 적혀 있던 옛 주소가 리뷰오더 상품 주소를 덮을 수 있다). */
  const savedRow = rows0.some(r => String(r.savedOptKey || "").trim());
  box.dataset.puKnown = (savedPu || (unit0 === "product" && !savedRow)) ? "1" : "0";
  const head = document.createElement("div");
  head.className = "rf-gp-head";
  head.innerHTML =
    '<strong class="rf-card-no">상품</strong>' +
    '<span class="rf-gp-unit" role="group" aria-label="이 상품의 옵션 유무">' +
      '<button type="button" data-unit="product">옵션 없음</button>' +
      '<button type="button" data-unit="option">옵션 있음</button>' +
    '</span>' +
    // ★ 결정 333 — 이 상품의 유입방식(상품이 둘 이상일 때만 보인다 · 하나면 위 「유입 방식」이 곧 이 상품 값)
    '<span class="rf-gp-inflow" role="group" aria-label="이 상품의 유입방식">' +
      '<button type="button" data-inflow="guide">가이드유입</button>' +
      '<button type="button" data-inflow="link">링크유입</button>' +
    '</span>' +
    '<span class="rf-gp-total" title="옵션 모집인원 합계(자동)">–</span>' +
    '<span class="rf-card-sp"></span>' +
    '<button type="button" class="rf-gp-shop" title="열어 둔 쇼핑몰 상품 페이지에서 상품명·주소·금액·옵션을 읽어 옵니다">쇼핑몰에서 가져오기</button>' +
    '<button type="button" class="rf-gp-del" title="이 상품(옵션 전체) 삭제">삭제</button>';
  box.appendChild(head);
  // ★ 결정 333 — 줄에 저장된 유입방식(같은 상품의 줄은 같은 값). '' = 공고 전체 값을 따름.
  box.dataset.inflow = (rows0.map(r => _rfUnitInflow(r.inflowType ?? r.inflow_type)).find(Boolean)) || "";
  head.querySelectorAll(".rf-gp-inflow button").forEach(btn => {
    btn.onclick = () => {
      box.dataset.inflow = btn.dataset.inflow === "guide" ? "guide" : "link";
      _rfPaintCardInflows({ settle: true });
      _optSummary(); renderPartCheck(); _syncPreviewFromOptRows();
    };
  });
  const main = document.createElement("div");
  main.className = "rf-card-main";
  main.innerHTML =
    '<div class="rf-f"><span class="rf-f-l">상품명<b>*</b></span><input class="rform-input rf-gp-name" placeholder="상품명"></div>' +
    '<div class="rf-f"><span class="rf-f-l">상품 메인 URL<b>*</b></span><input class="rform-input rf-gp-url" type="url" inputmode="url" maxlength="2048" placeholder="https://..."></div>';
  box.appendChild(main);
  const nameEl = main.querySelector(".rf-gp-name");
  const urlEl = main.querySelector(".rf-gp-url");
  nameEl.value = (g && g.name) || "";
  urlEl.value = pu0;
  if (!pu0 && orderPu) { urlEl.value = orderPu; urlEl.title = "리뷰오더에 적힌 상품 주소입니다 — 고치면 저장됩니다"; }
  // 그룹 상품명 → 그 그룹의 모든 옵션 행 상품명(숨은 칸)에 반영 — 저장 원문·정원 파생이 따라온다
  nameEl.addEventListener("input", () => {
    box.querySelectorAll(".rf-opt-row .rf-opt-prod").forEach(i => { i.value = nameEl.value; });
    _optSummary(); renderPartCheck(); _syncPreviewFromOptRows();
    if (document.getElementById("rf_inflow_mixed_note")) _rfPaintCardInflows();   // 상품별 유입 안내의 상품 이름도 따라 바뀐다
  });
  // 상품 메인 주소 → 옵션 없는 상품이면 그 줄 주소(= 선택지 주소)도 같은 값 · 첫 상품이면 공고 상품 페이지(랜딩)도 같은 값
  let prevPu = urlEl.value;
  urlEl.addEventListener("input", () => {
    box.dataset.puKnown = "1";
    urlEl.title = "";
    if (box.dataset.unit === "product") box.querySelectorAll(".rf-opt-row .rf-opt-url").forEach(i => { i.value = urlEl.value; });
    // 옵션 주소가 상품 주소와 같던 줄(= 상품 주소를 따라가던 줄)은 함께 바뀐다 — 따로 적어 둔 옵션 주소는 그대로
    else box.querySelectorAll(".rf-opt-row .rf-opt-url").forEach(i => { if (String(i.value || "").trim() === String(prevPu || "").trim()) i.value = urlEl.value; });
    prevPu = urlEl.value;
    _rfSyncFirstCardUrl(box);
    _optSummary(); renderPartCheck(); _syncPreviewFromOptRows();
  });
  head.querySelector(".rf-gp-del").onclick = () => {
    if (typeof rfDualActive === "function" && rfDualActive()) return rfDualError("동시진행 상품을 지우는 전환은 지원하지 않습니다.");
    _ugDropBox(box);
    box.remove(); _optSummary(); renderPartCheck(); _syncPreviewFromOptRows(); _syncGroupTotals();
  };
  head.querySelector(".rf-gp-shop").onclick = () => {
    if (typeof rfImportFromShop === "function") rfImportFromShop(box);
    else if (typeof showToast === "function") showToast("쇼핑몰에서 가져오기를 불러오지 못했습니다 — 새로고침해 주세요.", true);
  };
  const body = document.createElement("div");
  body.className = "rf-gp-body";
  rows0.forEach(r => body.appendChild(_buildOptRowEl(Object.assign({}, r, { productName: (g && g.name) || "" }))));
  box.appendChild(body);
  if (unit0 === "product") body.querySelectorAll(".rf-opt-row .rf-opt-url").forEach(i => { i.value = urlEl.value; });
  const add = document.createElement("button");
  add.type = "button"; add.className = "rf-gp-add"; add.textContent = "+ 옵션 추가";
  add.onclick = () => {
    if (typeof rfDualActive === "function" && rfDualActive()) return rfDualError("동시진행에는 옵션을 추가할 수 없습니다.");
    body.appendChild(_buildOptRowEl({ productName: nameEl.value }));
    _ugAttachAll();
    _optSummary(); renderPartCheck(); _syncPreviewFromOptRows(); _syncGroupTotals();
  };
  box.appendChild(add);

  /** 옵션 유무 전환(사람이 누름) — 옵션을 없애는 방향일 때만 확인창(조용한 값 소실 금지) */
  const paintUnit = () => {
    const u = box.dataset.unit === "product" ? "product" : "option";
    box.classList.toggle("rf-gp-noopt", u === "product");
    head.querySelectorAll(".rf-gp-unit button").forEach(b => b.classList.toggle("on", b.dataset.unit === u));
  };
  head.querySelectorAll(".rf-gp-unit button").forEach(btn => {
    btn.onclick = () => {
      const u = btn.dataset.unit === "product" ? "product" : "option";
      if (typeof rfDualActive === "function" && rfDualActive()) return rfDualError("동시진행은 옵션 없는 상품 하나만 지원합니다.");
      if (box.dataset.unit === u) return;
      if (u === "product") {
        const rows = Array.from(box.querySelectorAll(".rf-opt-row"));
        const live = rows.filter(r => String(r.querySelector(".rf-opt-name").value || "").trim());
        if (live.length > 1 && !confirm(
          "이 상품의 옵션 " + live.length + "종을 하나로 합칩니다(옵션 없는 상품 = 선택지 1개).\n" +
          "첫 줄만 남고 나머지 줄의 금액·정원·전용 유입가이드는 사라집니다.\n\n계속할까요?")) return;
        // 첫 줄만 남긴다 — 남길 줄이 어느 것인지 사람이 보고 있는 순서 그대로
        rows.slice(1).forEach(r => { _ugDrop(r.dataset.ig); (r.closest(".rf-unit") || r).remove(); });
        const first = box.querySelector(".rf-opt-row");
        if (first) {
          first.querySelector(".rf-opt-name").value = "";   // 숨은 칸 잔여값이 옵션으로 새지 않게
          // 옵션 없는 상품의 선택지 주소 = 상품 메인 주소(비어 있으면 그 줄 주소를 상품 주소로 올린다)
          const fu = first.querySelector(".rf-opt-url");
          if (String(urlEl.value || "").trim()) fu.value = urlEl.value; else { urlEl.value = fu.value; _rfSyncFirstCardUrl(box); }
          box.dataset.puKnown = "1";
        }
      }
      // 옵션 없음 → 있음도 같다 — 사람이 이 카드를 직접 바꾸는 순간, 카드에 보이는 상품 주소를 아는 값으로 친다
      // (안 그러면 198 이전 줄에서 넘어온 주소가 저장 때 빠져 다시 열면 주소 칸이 빈다 — 5단계 전수 시험 실측 2026-10-22)
      if (u === "option" && String(urlEl.value || "").trim()) box.dataset.puKnown = "1";
      box.dataset.unit = u;
      paintUnit();
      _optSummary(); renderPartCheck(); _syncPreviewFromOptRows(); _syncGroupTotals();
    };
  });
  paintUnit();
  return box;
}
/** 상품 그룹 머리의 총인원(옵션인원 합계) 갱신 — 하나라도 0(무제한)이면 '무제한' */
function _syncGroupTotals() {
  document.querySelectorAll("#rf_opt_rows .rf-gp").forEach(box => {
    const el = box.querySelector(".rf-gp-total"); if (!el) return;
    const live = Array.from(box.querySelectorAll(".rf-opt-row")).filter(r => r.dataset.status !== "closed");
    const vals = live.map(r => Math.max(0, parseInt(r.querySelector(".rf-opt-rt").value, 10) || 0));
    el.textContent = !vals.length ? "–" : (vals.every(v => v > 0) ? vals.reduce((a, b) => a + b, 0) + "명" : "무제한");
  });
}

/** [＋ 상품 추가] — 옵션 없는 작업이면 상품 한 줄, 옵션 있는 작업이면 상품 그룹 하나를 더한다 */
function addOptRow(data) {
  if (typeof rfDualActive === "function" && rfDualActive()) return rfDualError("동시진행에는 상품을 더할 수 없습니다.");
  const wrap = document.getElementById("rf_opt_rows");
  if (!wrap) return;
  window._rfForcedNone = false;   // 사람이 상품을 더했다 — 이제 카드 구성 규칙(_prodMode)대로
  // ★ 결정 277 — [+ 상품 추가] = 상품 카드 하나(새 상품은 인트라넷처럼 「옵션 없음」으로 시작 · 카드에서 바꾼다)
  wrap.appendChild(_buildProdGroup({
    name: (data && (data.productName ?? data.product_name)) || "",
    unit: (data && (data.unitKind ?? data.unit_kind)) === "option" ? "option" : "product",
    rows: [data || {}],
  }));
  _ugAttachAll();
  _markDupProductNames();
  _optSummary();
  _syncPreviewFromOptRows();
  _syncGroupTotals();
}

/** 상품 카드 번호·삭제 버튼(카드가 하나면 숨김 — 인트라넷과 같다) · 유입방식 표시(링크유입이면 빈 가이드 칸을 접는다) */
function _rfRefreshCards() {
  const boxes = Array.from(document.querySelectorAll("#rf_opt_rows .rf-gp"));
  boxes.forEach((b, i) => {
    const no = b.querySelector(".rf-card-no"); if (no) no.textContent = "상품 " + (i + 1);
    const del = b.querySelector(".rf-gp-del"); if (del) del.hidden = boxes.length <= 1;
  });
  const wrap = document.getElementById("rf_opt_wrap");
  const inflow = document.getElementById("rf_inflow_type_value");
  if (wrap) {
    wrap.dataset.inflow = (inflow && inflow.value === "guide") ? "guide" : "link";
    wrap.classList.toggle("rf-multi", boxes.length > 1 && window._rfUnitInflowOk !== false);   // 상품이 둘 이상일 때만 상품별 유입 선택을 보인다
  }
  _rfPaintCardInflows();
  if (typeof rfDualPaint === "function") rfDualPaint();
}

/* ══ 결정 333 — 상품마다 유입방식 ═══════════════════════════════════════════════
   카드의 data-inflow = 사람이 그 상품에 정한 값('' = 공고 전체 값을 따름) · data-eff-inflow = 실제로 쓰는 값.
   저장 약속은 리뷰오더와 같다: 모두 같으면 공고 전체 값 하나(줄 값 ''), 다르면 공고 전체 'guide' + 줄마다 그 상품 값. */
function _rfUnitInflow(v) { return (v === "guide" || v === "link") ? v : ""; }
function _rfTopInflow() { return document.getElementById("rf_inflow_type_value")?.value === "guide" ? "guide" : "link"; }
function _rfInflowPlan() {
  const top = _rfTopInflow();
  const boxes = Array.from(document.querySelectorAll("#rf_opt_rows .rf-gp"));
  const effOf = b => (window._rfUnitInflowOk !== false && _rfUnitInflow(b.dataset.inflow)) || top;   // 카드 선택을 숨긴 창은 위 값만
  const kinds = new Set(boxes.map(effOf));
  const mixed = kinds.size > 1;
  return {
    mixed,
    campaign: mixed ? "guide" : (kinds.size ? [...kinds][0] : top),
    unitOf: b => (mixed && b) ? effOf(b) : "",
  };
}
/** 카드마다 실제 유입방식을 칠한다. settle = 사람이 카드를 눌렀다 — 모두 같아지면 그 값을 위 버튼으로 올리고 카드 값은 지운다(따름). */
function _rfPaintCardInflows(opts) {
  const boxes = Array.from(document.querySelectorAll("#rf_opt_rows .rf-gp"));
  // 상품이 하나뿐이면 카드 선택은 숨겨져 있다 — 그 값은 위 버튼으로 올린다(보이는 값과 저장되는 값이 갈리지 않게)
  // 상품을 지워 남은 카드가 모두 같아진 경우도 위 버튼으로 올린다 — 위 버튼이 저장될 값과 다르게 보이지 않게(Codex P2)
  if ((opts && opts.settle) || boxes.length <= 1 || boxes.some(b => _rfUnitInflow(b.dataset.inflow))) {
    const plan = _rfInflowPlan();
    if (!plan.mixed && boxes.length) {
      const hidden = document.getElementById("rf_inflow_type_value");
      // 「작업오더에서 불러온 값」 안내는 값이 실제로 바뀌었거나 사람이 눌렀을 때만 지운다(다시 그리기마다 지우면 안내가 사라진다 · 검토 지적)
      if (hidden && hidden.value !== plan.campaign) { hidden.value = plan.campaign; window._rfInflowOrigin = ""; }
      if (opts && opts.settle) window._rfInflowOrigin = "";
      boxes.forEach(b => { b.dataset.inflow = ""; });
    }
  }
  const top = _rfTopInflow();
  const plan = _rfInflowPlan();
  boxes.forEach(b => {
    const eff = _rfUnitInflow(b.dataset.inflow) || top;
    b.dataset.effInflow = eff;
    b.querySelectorAll(".rf-gp-inflow button").forEach(x => x.classList.toggle("on", x.dataset.inflow === eff));
  });
  const ui = document.getElementById("rf_inflow_type_ui");
  if (ui) ui.querySelectorAll("button").forEach(x => x.classList.toggle("active", !plan.mixed && x.dataset.inflow === top));
  let note = document.getElementById("rf_inflow_mixed_note");
  if (!plan.mixed) { if (note) note.remove(); return; }
  if (!note && ui) {
    // ★ 줄 **바깥** 아래에 둔다 — 버튼과 같은 칸에 넣으면 버튼이 밀려 찌그러진다(실측 캡처)
    const row = ui.closest(".form-row") || ui.parentNode;
    if (row && row.parentNode) {
      note = document.createElement("div");
      note.id = "rf_inflow_mixed_note";
      note.className = "rf-inflow-mixed";
      row.parentNode.insertBefore(note, row.nextSibling);
    }
  }
  if (note) {
    // 상품마다 한 줄 — 「21호 수건 가이드유입」(사용자 확정 2026-11-04 「1」)
    note.textContent = "";
    const head = document.createElement("div");
    head.textContent = "상품마다 유입방식이 다릅니다 — 위 버튼을 누르면 모든 상품이 그 방식으로 바뀝니다.";
    note.appendChild(head);
    boxes.forEach((b, i) => {
      const line = document.createElement("div");
      const nm = String(b.querySelector(".rf-gp-name")?.value || "").trim() || ("상품 " + (i + 1));
      line.textContent = nm + " " + (b.dataset.effInflow === "link" ? "링크유입" : "가이드유입");
      note.appendChild(line);
    });
  }
}

/** 첫 상품 카드의 메인 주소 = 공고 상품 페이지(랜딩) — 사람이 그 칸을 고쳤을 때만 옮긴다(불러온 값은 건드리지 않는다). */
function _rfSyncFirstCardUrl(box) {
  const first = document.querySelector("#rf_opt_rows .rf-gp");
  if (!first || first !== box) return;
  const v = String(box.querySelector(".rf-gp-url")?.value || "").trim();
  const main = document.getElementById("rf_product_url");
  if (main) { main.value = v; if (typeof syncRecruitProductMainUrl === "function") syncRecruitProductMainUrl(); }
}

/** ★★ 정원(총인원·일건수)은 **수정 화면에서도 고칠 수 있다** (사용자 확정 2026-08-19 오후).
 *  종전엔 이 두 칸을 읽기 전용으로 잠갔는데(작업오더 값 고정), 실제 운영에서는 초도 세팅이
 *  잘못 들어온 공고를 여기서 바로잡아야 했다 → **잠금을 풀고 경고만 남긴다**.
 *  ★ 대신 두 가지 안전장치는 그대로다: ① 프리필이 캠페인 원장 값을 첫 행에 싣는다
 *    ② **수정 모드에서는 표의 합계로 다시 만들지 않고 첫 행 값을 그대로 쓴다**
 *    (합계 규칙은 "하나라도 0이면 무제한"이라 상품 줄이 둘 이상이면 총량이 0 으로 리셋됐다 — 실사고).
 *  ★ 차수(물량 추가)가 있는 공고는 서버가 recruit_total 직접 수정을 무시한다(roundsLockRecruitTotal). */
function _rfQuotaNotice() { return !!_recruitEditId && _prodMode() !== "opt"; }

/** 경고 줄 — "함부로 고치지 말 것 · 조절은 [📅 인원]에서"를 문장으로 말한다(막지는 않는다) */
function _syncQuotaLockUi() {
  const box = document.getElementById("rf_quota_lock");
  if (!box) return;
  if (!_rfQuotaNotice()) { box.hidden = true; box.textContent = ""; _syncRecruitTotalCells(); return; }
  const num = (v) => Number(v || 0);
  const rt = num(document.getElementById("rf_recruit_total")?.value);
  const dl = num(document.getElementById("rf_daily_limit")?.value);
  const fmt = (v, zero) => (v > 0 ? v.toLocaleString() + "명" : zero);
  box.hidden = false;
  /* ★★ 차수 원장이 있으면 **서버가 총모집 전송값을 무시한다**(roundsLockRecruitTotal).
     종전에는 그 사실을 저장한 뒤에야 알 수 있어 "고쳐 저장했는데 다시 열면 그대로"가 됐다.
     ★ 모름(null — 구버전 백엔드·조회 실패)이면 **잠겼다고 말하지 않는다**(없는 잠금을 지어내지 않는다). */
  const lock = window._rfRoundsLock;
  const locked = !!(lock && lock.locked);
  box.innerHTML = locked
    ? '<b>🔒 이 공고의 총건수는 <u>차수 원장</u>이 관리합니다 — 여기서 고쳐도 저장되지 않습니다</b>' +
      '<span>지금 값 — 총 ' + fmt(rt, "무제한") + ' · 차수 ' + (Number(lock.count) || 0) + '건 · 합계 ' +
      ((Number(lock.total) || 0).toLocaleString()) + '명 · 기본 일건수 ' + fmt(dl, "미설정") + '</span>' +
      '<span>총건수를 바꾸려면 공고 카드의 <b>[📅 인원]</b> → <b>차수 추가/제거</b>로 하세요(일건수는 여기서 바꿀 수 있습니다).</span>'
    : '<b>⚠ 총건수과 일건수는 초기작업세팅값이므로 함부로 수정하지마세요, 필요시 모집인원조절 기능을 사용하세요</b>' +
      '<span>지금 값 — 총 ' + fmt(rt, "무제한") + ' · 기본 일건수 ' + fmt(dl, "미설정") + '</span>' +
      '<span>날짜별 조절은 공고 카드의 <b>[📅 인원]</b>(모집인원 조절)에서 — <b>총건수 안에서</b> 나눠 담습니다.</span>'
      /* ★ 상품 줄이 둘 이상이면 **첫 줄 총인원만** 저장된다 — 안 밝히면 둘째 줄에 친 값이 조용히 버려진다. */
      + (document.querySelectorAll("#rf_opt_rows .rf-opt-row").length > 1
          ? '<span>상품 줄이 여러 개예요 — <b>공고 총인원은 첫 줄 값</b>만 저장됩니다(둘째 줄부터의 총인원 칸은 반영되지 않습니다).</span>' : '');
  _syncRecruitTotalCells();
}

/**
 * 총인원 칸이 "고쳐도 저장되지 않는" 자리면 그 사실을 말한다.
 * ★★ 두 자리가 조용히 버려지고 있었다(2026-08-21 실측):
 *   ① 차수 원장이 있는 공고 — 서버가 총모집 전송값을 통째로 무시한다(roundsLockRecruitTotal).
 *   ② '옵션 없는 작업' 수정 모드에서 **첫 줄이 아닌 행**의 총인원 —
 *      캠페인 정원은 `_syncPreviewFromOptRows` 가 **첫 행 값**만 읽으므로 나머지 줄은 저장에 닿지 않는다.
 * ★★ **잠그지 않는다(readOnly 금지)** — 2026-08-19 사용자 확정("총인원·일건수는 수정 화면에서도
 *   고칠 수 있다, 경고 전용")을 되돌리지 않는다. 사유는 툴팁과 위 안내 문구가 말한다.
 * ★ 옵션 있는 작업(opt)은 대상이 아니다 — 옵션인원은 옵션 원장 값이고 합계가 캠페인 정원이 된다.
 */
function _recruitTotalCellHint(index) {
  if (!_rfQuotaNotice()) return "";
  const lock = window._rfRoundsLock;
  if (lock && lock.locked) return "차수 원장이 총건수를 관리합니다 — 여기서 고쳐도 저장되지 않습니다([📅 인원] → 차수 추가/제거)";
  if (index > 0) return "공고 총인원은 첫 줄 값입니다 — 이 칸에 적은 값은 저장되지 않습니다";
  return "";
}

function _syncRecruitTotalCells() {
  Array.from(document.querySelectorAll("#rf_opt_rows .rf-opt-row")).forEach((row, i) => {
    const el = row.querySelector(".rf-opt-rt");
    if (!el) return;
    const why = _recruitTotalCellHint(i);
    el.title = why || (_rfQuotaNotice()
      ? "초기 작업 세팅값입니다 — 함부로 수정하지 마세요. 날짜별 조절은 [📅 인원]에서 합니다"
      : "");
  });
}


/**
 * 행 하나 생성(두 모드 공통 DOM) — 붙이는 곳은 호출부가 정한다.
 * ★ 반환값은 **`.rf-unit` 껍데기**(행 + 접힌 선택지 가이드 블록) — 기존 셀렉터(`.rf-opt-row`)는
 *   전부 후손 조회라 그대로 동작한다. 삭제만 껍데기를 지운다(가이드가 고아로 남지 않게).
 */
/**
 * ★ 결정 214 — 선택지(상품)별 사진 줄. 순차진행 공고에서 이 상품이 "지금 모집 중"이면 리뷰어 화면의 대표 사진이 된다.
 * 비우면 공고 대표 사진을 그대로 쓴다. 주소 붙여넣기 또는 [올리기](공고 썸네일과 같은 업로드 창구).
 * 입력칸은 row._thumbEl 로 잇는다(readOptRows 가 읽는다 — 행 밖 줄이라 row.querySelector 로는 안 잡힌다).
 */
function _buildOptThumbLine(row, initial) {
  const line = document.createElement("div");
  line.className = "rf-opt-thumb-line";
  line.style.cssText = "display:flex;align-items:center;gap:6px;margin:4px 0 2px;font-size:.72rem;color:#6B7280;min-width:0";
  // 옵션 없는 작업 모드에서는 숨긴다(저장되지 않는다) — 모드 전환은 _applyProdModeUi 가 이어서 맞춘다
  if (typeof _prodMode === "function" && _prodMode() !== "opt") line.style.display = "none";
  line.innerHTML =
    '<span style="white-space:nowrap">🖼 상품 사진</span>' +
    '<img class="rf-opt-thumb-pv" alt="" style="width:28px;height:28px;object-fit:cover;border-radius:5px;border:1px solid #E5E7EB;display:none">' +
    '<input class="rform-input rf-opt-thumb" type="url" inputmode="url" maxlength="2048" ' +
      'placeholder="https://… 순차진행 때 이 상품이 모집 중이면 대표 사진으로 보여요(비우면 공고 사진)" ' +
      'style="flex:1;min-width:0;font-size:.72rem;padding:4px 6px">' +
    '<label title="사진 파일 올리기" style="cursor:pointer;margin:0;display:inline-flex;align-items:center;gap:4px;white-space:nowrap;' +
      'padding:4px 8px;border:1px solid #D1D5DB;border-radius:6px;background:#fff;color:#374151;font-size:.72rem;font-weight:600">' +
      '<i class="fas fa-upload"></i>올리기' +
      '<input type="file" accept="image/*" class="rf-opt-thumb-file" style="display:none"></label>';
  const input = line.querySelector(".rf-opt-thumb");
  const pv = line.querySelector(".rf-opt-thumb-pv");
  const file = line.querySelector(".rf-opt-thumb-file");
  row._thumbEl = input || null;
  if (!input || !pv || !file) return line;   // 화면 조각을 못 만든 환경(시험용 가짜 화면 등) — 사진 칸 없이 종전대로
  const sync = () => {
    const v = String(input.value || "").trim();
    const ok = /^https:\/\/[^\s"'<>]+$/i.test(v);
    pv.style.display = ok ? "" : "none";
    if (ok) pv.src = v; else pv.removeAttribute("src");
    input.style.borderColor = (v && !ok) ? "#EF4444" : "";
    input.title = (v && !ok) ? "https 로 시작하는 이미지 주소만 쓸 수 있어요" : "";
  };
  input.value = String(initial || "");
  input.addEventListener("input", sync);
  file.addEventListener("change", async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    const url = await _uploadImageToProxy(file, "optthumb_");
    if (url) { input.value = url; sync(); showToast("상품 사진이 올라갔어요. 저장하면 반영됩니다.", "success"); }
  });
  sync();
  return line;
}

function _buildOptRowEl(data) {
  const d = data || {};
  const status = (d.status === "closed") ? "closed" : "active";   // ★ 마감 상태 보존(리뷰 #1 — 저장 라운드트립에서 재활성화 방지)
  const unitEl = document.createElement("div");
  unitEl.className = "rf-unit";
  const row = document.createElement("div");
  row.className = "rf-opt-row";
  row.dataset.status = status;
  // ★★ 이름 바꾸기 추적 — 서버에서 불러온 선택지의 원래 이름. 저장 시 prevOptKey 로 보내
  //   서버가 "새 선택지 + 옛 것 마감" 대신 같은 선택지의 이름만 바꾼다(정원·참여 인원 유지).
  if (d.savedOptKey) row.dataset.origKey = String(d.savedOptKey);
  row.dataset.reviewTypeMix = JSON.stringify(Array.isArray(d.reviewTypeMix ?? d.review_type_mix) ? (d.reviewTypeMix ?? d.review_type_mix) : []);
  if (status === "closed") row.style.opacity = ".68";
  const lastBtn = status === "closed"
    ? '<button type="button" class="btn-icon-sm rf-opt-reopen" title="옵션 재개(다시 모집)" style="color:#1a7f37"><i class="fas fa-rotate-left"></i></button>'
    : '<button type="button" class="btn-icon-sm rf-opt-del" title="이 옵션 삭제" style="color:#c9302c"><i class="fas fa-times"></i></button>';
  // ★ 결정 277 — 칸마다 이름표(인트라넷 옵션 줄과 같은 이름 · 같은 순서). 옵션 없는 상품 카드는 URL·옵션 칸을 숨기고
  //   결제금액·모집인원·일건수만 보인다(그 줄의 주소는 카드의 상품 메인 URL 이 채운다). 칸의 class 는 그대로 — 저장·판정 함수 무변경.
  row.innerHTML =
    '<div class="rf-f rf-f-url"><span class="rf-f-l">옵션 URL<b>*</b></span><input class="rform-input rf-opt-url" type="url" inputmode="url" maxlength="2048" placeholder="https://..."></div>' +
    '<input class="rform-input rf-opt-prod" placeholder="상품명">' +
    '<div class="rf-f rf-f-name"><span class="rf-f-l">1차 옵션<b>*</b></span><input class="rform-input rf-opt-name" placeholder="예: 컬러 화이트 사이즈 105"></div>' +
    '<div class="rf-f"><span class="rf-f-l">결제금액</span><input class="rform-input rf-opt-pay" type="number" min="0" placeholder="10000"></div>' +
    '<div class="rf-f"><span class="rf-f-l">모집인원</span><input class="rform-input rf-opt-rt" type="number" min="0" placeholder="20"></div>' +
    '<div class="rf-f"><span class="rf-f-l">일건수</span><input class="rform-input rf-opt-dl" type="number" min="0" placeholder="5"></div>' +
    '<span class="rf-opt-hint">옵션이 없으면 이 결제금액·모집인원·일건수로 계산됩니다.</span>' +
    '<span class="rf-opt-acts"><button type="button" class="btn-icon-sm rf-opt-plus" title="옵션 추가">+</button>' + lastBtn + '</span>';
  /* ★ 결정 229: 품절로 잠시 멈춘 상품 — 여기서 저장해도 멈춤은 그대로다(멈춤은 상태와 따로 저장된다).
       다시 여는 곳을 말해 준다(작업보드 작업 조건 카드 · 품절 알림). 표시만 — 저장 값 무접촉. */
  if (status !== "closed" && (d.pausedAt || d.paused_at)) {
    row.title = "품절로 잠시 멈춘 상품입니다 — 다시 열기는 작업보드 「작업 조건」 카드나 품절 알림에서 합니다(여기서 저장해도 멈춤은 그대로예요).";
    const pb = document.createElement("span");
    pb.textContent = "일시 멈춤";
    pb.style.cssText = "font-size:.6875rem;font-weight:700;color:#B42318;background:#FDE4E1;border-radius:6px;padding:1px 6px;white-space:nowrap;align-self:center";
    row.querySelector(".rf-opt-acts").prepend(pb);
  }
  const rt = d.recruitTotal ?? d.recruit_total, dl = d.dailyLimit ?? d.daily_limit, pay = d.payAmount ?? d.pay_amount;
  // 상품명은 옵션 테이블에 없던 값 — 넘겨받지 않았으면 바로 위 행에서 따라온다(반복 입력 제거)
  row.querySelector(".rf-opt-prod").value = d.productName ?? d.product_name ?? _lastOptProductName();
  row.querySelector(".rf-opt-url").value = d.optionUrl ?? d.option_url ?? d.url ?? "";
  // ★ 상품 단위(옵션 없는 상품)는 키가 곧 상품명이므로 옵션명 칸을 비워 둔다
  //   (숨은 칸에 남은 값이 "상품명 - 옵션명" 원문·옵션 원장으로 새어 나가지 않게)
  row.querySelector(".rf-opt-name").value =
    ((d.unitKind ?? d.unit_kind) === "product") ? "" : (d.optKey ?? d.opt_key ?? "");
  row.querySelector(".rf-opt-pay").value  = pay ? pay : "";
  row.querySelector(".rf-opt-rt").value   = rt ? rt : "";     // 0/무제한은 빈칸으로
  row.querySelector(".rf-opt-dl").value   = dl ? dl : "";
  /* ★ 수정 모드에서는 편집은 열어 두되, 초기 세팅값임을 칸에서도 알린다(경고 전용) */
  if (_rfQuotaNotice()) {
    [".rf-opt-rt", ".rf-opt-dl"].forEach(sel => {
      const el = row.querySelector(sel);
      if (el) el.title = "초기 작업 세팅값입니다 — 함부로 수정하지 마세요. 날짜별 조절은 [📅 인원]에서 합니다";
    });
  }
  if (status === "closed") row.querySelector(".rf-opt-name").title = "마감된 옵션(참여자 보호로 유지) — 재개 버튼으로 다시 모집할 수 있어요";
  row.querySelectorAll("input").forEach(i => i.addEventListener("input", () => { _optSummary(); renderPartCheck(); _syncPreviewFromOptRows(); }));
  const dropUnit = () => {   // ★ 껍데기째 — 행만 지우면 선택지 가이드 블록이 고아로 남는다
    if (typeof rfDualActive === "function" && rfDualActive()) return rfDualError("동시진행 상품의 인원 줄은 삭제할 수 없습니다.");
    _ugDrop(row.dataset.ig);
    unitEl.remove(); _optSummary(); renderPartCheck(); _syncPreviewFromOptRows(); _syncGroupTotals();
  };
  const del = row.querySelector(".rf-opt-del");
  if (del) del.onclick = dropUnit;
  const plus = row.querySelector(".rf-opt-plus");
  if (plus) plus.onclick = () => {
    if (typeof rfDualActive === "function" && rfDualActive()) return rfDualError("동시진행에는 옵션을 추가할 수 없습니다.");
    const box = unitEl.closest(".rf-gp");
    const next = _buildOptRowEl({ productName: box ? String(box.querySelector(".rf-gp-name")?.value || "") : "" });
    if (unitEl.nextSibling) unitEl.parentNode.insertBefore(next, unitEl.nextSibling); else unitEl.parentNode.appendChild(next);
    _ugAttachAll();
    _optSummary(); renderPartCheck(); _syncPreviewFromOptRows(); _syncGroupTotals();
  };
  const reopen = row.querySelector(".rf-opt-reopen");
  if (reopen) reopen.onclick = () => {   // 마감 옵션 재개 → active + 삭제 버튼으로 교체(재개는 명시적 의도로만)
    row.dataset.status = "active"; row.style.opacity = "";
    reopen.outerHTML = '<button type="button" class="btn-icon-sm rf-opt-del" title="이 옵션 삭제" style="color:#c9302c"><i class="fas fa-times"></i></button>';
    row.querySelector(".rf-opt-del").onclick = dropUnit;
    row.querySelector(".rf-opt-name").title = "";
    _optSummary(); renderPartCheck(); _syncPreviewFromOptRows();
  };
  // 옵션인원이 바뀌면 상품 그룹 머리의 총인원(자동합계)도 따라온다
  const rtEl = row.querySelector(".rf-opt-rt");
  if (rtEl) rtEl.addEventListener("input", _syncGroupTotals);

  /* ── 🔗 이 선택지 전용 유입가이드(134) — 행 아래 **항상 보이는** 안내줄 + 눌러서 펼치는 패널
     ★ 종전엔 작은 아이콘(🧭) 하나뿐이라 클릭 대상인지 알아보기 어려웠다(2026-08-24 사용자 신고 —
     "옵션별 유입가이드에 대한 공간을 확보해줘"). 패널·저장 로직(`_ugBuild`/`_ugLoad`/`_ugCompose`)은
     한 글자도 안 바꾼다 — 바뀐 건 **입구를 찾기 쉽게** 만드는 것뿐이다(사본 0). */
  unitEl.appendChild(row);
  const thumbLine = _buildOptThumbLine(row, d.thumbnailUrl ?? d.thumbnail_url ?? "");   // ★ 결정 214: 상품 사진 — 줄 맨 아래(결정 277 카드: 가이드·조합 다음)
  const ugKey = _ugNewKey();
  row.dataset.ig = ugKey;
  _ugRegister(ugKey, "선택지 유입가이드");
  const cta = document.createElement("button");
  cta.type = "button";
  cta.className = "rf-ug-cta";
  cta.innerHTML =
    '<span class="rf-ug-cta-ic">🔗</span>' +
    '<span class="rf-ug-cta-tx">이 옵션 전용 유입가이드</span>' +
    '<span class="rf-ug-cta-st"></span>' +
    '<span class="rf-ug-cta-ar">▾</span>';
  unitEl.appendChild(cta);
  unitEl.appendChild(_ugBuild(ugKey));
  unitEl.classList.add("ug-on");   // ★ 결정 277 — 접지 않고 늘 펼쳐 둔다(인트라넷 상품 카드의 「가이드유입」 상자). 링크유입이면 빈 상자만 접힌다(CSS)
  // 값 주입은 DOM 에 붙은 뒤(`_ugAttachAll`) — 여기서 getElementById 를 부르면 조용히 no-op 이 된다
  row._ugPending = {
    html: d.inflowGuideHtml ?? d.inflow_guide_html ?? "",
    images: d.inflowGuideImages ?? d.inflow_guide_images ?? [],
  };
  cta.onclick = () => {
    unitEl.classList.toggle("ug-on");
    if (unitEl.classList.contains("ug-on")) { _igBind(ugKey); _igRender(ugKey); }
  };

  /* ── 🧩 이 선택지 리뷰 조합(2026-08-25) — 유입가이드 줄 바로 아래, **같은 규격**의 접이줄.
     리뷰타입이 '혼합'이고 옵션 원장을 만드는 모드(opt)일 때만 보인다(`syncRecruitReviewTypeMix`). */
  /* ★ `typeof` 가드 — 런타임엔 항상 있지만 **블록 단위 vm 추출 회귀가드**의 sandbox 에는
     이 함수들이 없어 가드가 없으면 그 테스트들이 ReferenceError 로 죽는다(레포 관용구). */
  if (typeof _mxBuild === "function") {
    const mxCta = document.createElement("button");
    mxCta.type = "button";
    mxCta.className = "rf-mx-cta";
    mxCta.innerHTML =
      '<span class="rf-ug-cta-ic">🧩</span>' +
      '<span class="rf-ug-cta-tx">이 옵션 리뷰 조합</span>' +
      '<span class="rf-ug-cta-st"></span>' +
      '<span class="rf-ug-cta-ar">▾</span>';
    unitEl.appendChild(mxCta);
    unitEl.appendChild(_mxBuild(row));
    mxCta.onclick = () => { unitEl.classList.toggle("mx-on"); };
    /* 인원이 바뀌면 기준값이 바뀐다 — 접이줄·균형바를 따라 갱신(패널은 다시 그리지 않는다) */
    const rtMx = row.querySelector(".rf-opt-rt");
    if (rtMx) rtMx.addEventListener("input", () => {
      _mxMark(row);
      if (typeof syncRecruitReviewTypeMix === "function") syncRecruitReviewTypeMix();
    });
    _mxMark(row);
  }
  unitEl.appendChild(thumbLine);
  return unitEl;
}

/** 마지막 행의 상품명 — 옵션을 추가할 때 자동으로 따라오게(같은 상품의 다른 옵션이 대부분) */
function _lastOptProductName() {
  const rows = document.querySelectorAll("#rf_opt_rows .rf-opt-row .rf-opt-prod");
  return rows.length ? (rows[rows.length - 1].value || "") : "";
}
/** 위 행과 같은 상품명은 흐리게 — 자동으로 따라온 값임을 알리되 수정은 자유 */
function _markDupProductNames() {
  let prev = null;
  document.querySelectorAll("#rf_opt_rows .rf-opt-row .rf-opt-prod").forEach(el => {
    el.classList.toggle("rf-dup", prev !== null && el.value === prev);
    prev = el.value;
  });
}

/**
 * 표 프리필 — 모드를 **먼저 자동 판정**한 뒤 그 모드로 그린다.
 * ★ 판정은 "살아있는 옵션이 있는가" 하나 — 서버 apply 게이트(`liveOptions`)와 같은 기준이라
 *   "화면은 옵션 공고인데 참여는 옵션을 안 받는"(또는 그 반대) 불일치가 생기지 않는다.
 * ★ 자동은 제안까지 — 사람이 스위치로 언제든 바꾼다.
 */
function renderOptRows(options, opts) {
  if (typeof rfDualRenderInput === "function" && rfDualRenderInput(options, opts)) return;
  const wrap = document.getElementById("rf_opt_rows");
  if (!wrap) return;
  const list = options || [];
  const live = list.filter(o => (o.optKey || o.opt_key) && (o.status || "active") !== "closed");
  const forced = opts && opts.mode;
  const m = forced || (live.length ? "opt" : "none");
  // ★ 결정 277 — 저장된 공고를 열 때 살아 있는 선택지 원장이 있으면 그 공고는 원장을 유지한다(_prodMode)
  if (opts && opts.saved) window._rfLiveLedger = live.length > 0;
  window._rfForcedNone = forced === "none";   // ★ 부르는 쪽이 'none' 을 명시한 표 — _prodMode 가 카드 수로 원장을 만들지 않게
  _applyProdModeUi(m);
  // 사유는 값이 있을 때만 — 빈 표(신규 공고)에 "자동 선택됨"이라 하면 정하지 않은 것을 정했다고 말하는 셈이다
  _setProdModeNote((forced || !list.length) ? "" : (live.length
    ? "옵션 " + live.length + "종이 확인되어 자동 선택됨"
    : "옵션 정보가 없어 자동 선택됨"));
  _renderProdTable(list.map(o => {
    const unitKind = (o.unitKind ?? o.unit_kind) === "product" ? "product" : "option";
    // 상품 단위는 키가 곧 상품명 — 원장에 product_name 이 비어 있어도(구버전 행) 키로 되살린다
    const productName = String(o.productName ?? o.product_name ?? "")
      || (unitKind === "product" ? String(o.optKey ?? o.opt_key ?? "") : "");
    // ★ 결정 277 — 부르는 쪽이 'none' 을 **명시**한 줄(원장 없는 공고·옵션 없는 작업오더)은 옵션 없는 상품 카드다.
    //   숨은 옵션명은 버린다(결정 042 — 옵션 없는 작업에서 옵션명 조각이 옵션이 되던 사고). 자동 판정 'none'(마감 줄만 남은 공고)은
    //   줄 종류를 그대로 둔다 — 마감 줄의 이름(opt_key)이 바뀌면 [↩ 재개]·참여 기록과 짝이 끊긴다.
    const unitDrawn = (forced === "none") ? "product" : unitKind;
    return {
      productName,
      unitKind: unitDrawn,
      productUrl:  o.productUrl ?? o.product_url ?? null,
      optionUrl:   o.optionUrl ?? o.option_url ?? o.url ?? "",
      optKey:      unitDrawn === "product" && forced === "none" ? "" : (o.optKey ?? o.opt_key ?? ""),
      savedOptKey: o.savedOptKey ?? "",
      payAmount:   o.payAmount ?? o.pay_amount ?? 0,
      recruitTotal: o.recruitTotal ?? o.recruit_total ?? 0,
      dailyLimit:  o.dailyLimit ?? o.daily_limit ?? 0,
      reviewTypeMix: o.reviewTypeMix ?? o.review_type_mix ?? [],
      inflowGuideHtml: o.inflowGuideHtml ?? o.inflow_guide_html ?? "",
      inflowGuideImages: o.inflowGuideImages ?? o.inflow_guide_images ?? [],
      thumbnailUrl: o.thumbnailUrl ?? o.thumbnail_url ?? "",   // ★ 결정 214
      inflowType:  _rfUnitInflow(o.inflowType ?? o.inflow_type),   // ★ 결정 333 — 줄 유입방식('' = 공고 전체 값)
      status:      o.status === "closed" ? "closed" : "active",
    };
  }));
}

/**
 * 편집 프리필 — 옵션 원장에는 **상품명이 없다**(campaign_options는 옵션 단위).
 * 그래서 작업내용 원문(productLines)을 분해해 옵션명으로 상품명을 되찾아 표를 채운다.
 * 옵션이 없는 단일상품 공고는 원문만으로 행을 만든다(표가 비어 보이지 않게).
 */
function renderOptRowsWithProduct(options, productLines, campaign) {
  if (typeof rfRestoreDualChannelProduct === "function" && campaign?.work_detail
      && Object.prototype.hasOwnProperty.call(campaign.work_detail, "dualChannelProduct")) {
    return rfRestoreDualChannelProduct(campaign.work_detail.dualChannelProduct, campaign);
  }
  const parsed = parseProductLinesToRows(productLines);
  const byOpt = new Map();
  parsed.forEach(r => { if (r.optKey) byOpt.set(r.optKey, r); });
  const opts = options || [];
  if (!opts.length) {
    // ★★ 옵션 원장이 비어 있으면 이 공고는 **확정적으로** 옵션 없는 공고다 —
    //   원문 분해(parseProductLinesToRows)가 상품명 속 하이픈·빗금을 옵션으로 쪼갰더라도
    //   그 추측을 옵션으로 승격시키지 않고 상품명으로 되붙인다(우레온 사고 경로 차단).
    const fallback = campaign || {};
    /* ★ 총인원·일건수는 캠페인 원장 값이다(상품 줄 수와 무관) — 종전엔 원문이 두 줄 이상이면
       0 으로 떨어져 화면이 '무제한'을 보여주고, 저장하면 그대로 리셋됐다. 첫 행에만 싣는다. */
    window._rfLiveLedger = false;
    renderOptRows(parsed.map((r, i) => ({
      /* ★ 옵션 없는 공고의 원문은 발행 폼이 **한 줄에 상품 하나**로 쓴다("상품명 - 결제금액 N원").
         그래서 한 덩어리 줄이 앞 줄 상품명을 이어받으면(inherited) 틀린다 — "린스" 가 "샴푸 린스" 가 되어
         손대지 않은 저장 한 번에 둘째 상품부터 이름이 바뀌었다(2026-10-22 실측). 같은 줄 조각만 되붙인다(결정 042).
         ★★ 결정 382 — 되붙일 땐 **그 줄 원문**(금액만 걷어낸 것)을 쓴다. 조각을 공백으로 이으면 구분자
         「/ - – | ·」가 지워져, 열고 그대로 저장만 해도 상품 줄이 바뀌었다(2026-11-18 세라모사이드).
         원문이 비는 줄(금액만 있는 줄)만 종전 규칙으로 접는다. */
      productName: r.lineName || ((r.inherited && r.optKey) ? r.optKey : [r.productName, r.optKey].filter(Boolean).join(" ")),
      optKey: "", payAmount: r.payAmount,
      // ★ 결정 277 — 원장 없는 공고의 상품 주소 = 공고 상품 페이지(랜딩) — 첫 카드에만(나머지는 모른다)
      optionUrl: i === 0 ? String(fallback.landing_url || "") : "",
      recruitTotal: i === 0 ? (fallback.recruit_total ?? 0) : 0,
      dailyLimit: i === 0 ? (fallback.daily_limit ?? 0) : 0,
    })), { mode: "none" });
    return;
  }
  const firstProd = parsed.length ? parsed[0].productName : "";
  /* ★★ **살아있는 옵션이 하나도 없으면(전부 마감) 정원은 표가 아니라 캠페인 원장이 말한다**
     (2026-08-23 실사고 — DB 총인원 200 인데 편집 화면은 공란, 고쳐 저장해도 다시 열면 공란):
     이 분기가 마감 옵션의 `recruitTotal: 0` 을 첫 행에 실었고, `_syncPreviewFromOptRows` 의
     `head = live[0] || rows[0]` 가 그 마감 행을 채택해 **프리필로 실린 원장 값을 0 으로 덮었다**.
     ★ 옵션 공고 판정은 이미 `liveOptions`(status!=='closed') 가 단일 출처인데(우레온 사고),
       이 프리필만 `opts.length`(마감 포함)로 분기해 화면이 갈렸다.
     ★ **마감 행 자체는 그대로 그린다** — [↩ 재개] 경로를 잃지 않는다.
     ★ **모르는 값은 건드리지 않는다** — 원장 값이 양수일 때만 싣는다(공개 화이트리스트 뷰·구버전 백엔드). */
  const hasLiveOpt = opts.some(o => (o.optKey || o.opt_key) && (o.status || "active") !== "closed");
  const campQuota = campaign || {};
  window._rfLiveLedger = hasLiveOpt;   // ★ 결정 277 — 원장이 살아 있던 공고는 원장을 유지한다(_prodMode)
  renderOptRows(opts.map((o, i) => {
    const key = o.optKey || o.opt_key || "";
    const hit = byOpt.get(key);
    // ★★ 134 복합 작업 — 저장된 상품명이 최우선이다.
    //   `byOpt` 는 **옵션 키가 있는 줄만** 담으므로 옵션 없는 상품(unit_kind='product')은
    //   여기서 절대 매칭되지 않는다. 그 갈래를 `firstProd` 로 접으면 두 번째 상품의 이름이
    //   **첫 상품 이름으로 덮여** 화면에 같은 이름의 그룹이 둘 생기고, 그대로 저장하면
    //   리뷰어 화면의 상품 묶음 머리가 남의 상품명이 된다(테섭 실측: 유산균 → 종합비타민).
    //   ★ 상품 단위는 opt_key 가 곧 상품명이므로 마지막 폴백으로 그것까지 본다.
    const saved = o.productName ?? o.product_name;
    const unit = String(o.unitKind ?? o.unit_kind ?? "");
    const row = { ...o, savedOptKey: key, productName: String(saved || "").trim()
      || (hit && hit.productName)
      || (unit === "product" ? key : "")
      || firstProd || "" };
    if (!hasLiveOpt && i === 0) {
      if (Number(campQuota.recruit_total) > 0) row.recruitTotal = Number(campQuota.recruit_total);
      if (Number(campQuota.daily_limit)   > 0) row.dailyLimit   = Number(campQuota.daily_limit);
    }
    return row;
  }));
}

/** 옵션표 → 저장 payload 배열(빈 옵션명 제거, '|' 정규화, 마감상태 보존)
 *  ★★ 모드가 옵션 유무의 단일 출처 — '옵션 없는 작업'이면 숨은 칸에 값이 남아 있어도 **무조건 빈 배열**.
 *     (서버는 빈 배열을 "옵션 정리"로 받아 참여자 없는 옵션은 삭제·있는 옵션은 마감 보존한다) */
function _rfHttpUrl(value) {
  const raw = String(value || "").trim();
  if (!raw || raw.length > 2048) return "";
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") ? parsed.href : "";
  } catch (_) {
    return "";
  }
}

/** 그룹(상품)의 선택 단위 — 'product' = 옵션 없는 상품 자체가 선택지 하나 */
function _rfGroupUnit(row) {
  const box = row && row.closest ? row.closest(".rf-gp") : null;
  return (box && box.dataset.unit === "product") ? "product" : "option";
}
/** 그 행이 속한 상품명 — 그룹 머리 우선(숨은 칸은 그 값의 사본일 뿐) */
function _rfRowProductName(row) {
  const box = row && row.closest ? row.closest(".rf-gp") : null;
  const el = box ? box.querySelector(".rf-gp-name") : (row && row.querySelector(".rf-opt-prod"));
  return String((el && el.value) || "").trim();
}

/**
 * 진행상품 표의 **선택 단위** 목록 — 리뷰어가 고르는 한 줄이 하나다.
 *  · 옵션 없는 상품 = 그 상품 자체가 선택지 하나(키가 곧 상품명)
 *  · 옵션 있는 상품 = 옵션 하나하나가 선택지
 * ★★ 저장(readOptRows)과 **리뷰 조합 입력**이 같은 목록을 봐야 한다 — 갈리면
 *   "화면엔 넣을 칸이 없는데 저장은 그 선택지의 조합을 요구"하는 막다른 길이 된다
 *   (2026-08-25 실사고: `_reviewMixRows` 는 옵션명 칸이 채워진 행만 세어, 옵션 없는
 *    상품 3개짜리 오더가 전역 카드 한 장만 받고 저장이 영구히 막혔다).
 * ★ 상품 단위 중복 제거는 **closed 걸러내기보다 먼저** — 순서를 바꾸면 첫 행이 마감일 때
 *   같은 상품의 둘째 행이 대신 선택되어 두 목록이 어긋난다.
 */
function _optUnitEntries(opts) {
  /* ★ 구조분해 기본값 시그니처를 쓰지 않는다 — 회귀가드의 함수 추출기가 첫 닫는 중괄호에서
     끊어 SyntaxError 를 낸다(실측). 인자는 안에서 푼다.
     ★ 이 주석에 백틱이나 중괄호 글자를 쓰지 말 것 — 같은 추출기가 또 끊긴다. */
  const activeOnly = !!(opts && opts.activeOnly);
  const out = [];
  const seenProductBox = new Set();
  document.querySelectorAll("#rf_opt_rows .rf-opt-row").forEach(r => {
    const productName = _rfRowProductName(r);
    const unitKind = _rfGroupUnit(r);
    let optKey;
    if (unitKind === "product") {
      // ★★ 옵션 없는 상품 = 선택지 하나 — **키가 곧 상품명**이라 이름이 없으면 만들 수 없다
      const box = r.closest(".rf-gp");
      if (!productName || seenProductBox.has(box)) return;
      seenProductBox.add(box);
      optKey = productName.replace(/\|/g, "").trim();
    } else {
      optKey = String(r.querySelector(".rf-opt-name")?.value || "").replace(/\|/g, "").trim();
      if (!optKey) return;                     // 옵션명 없는 행 = 단일상품 — 옵션 원장에는 넣지 않는다
    }
    const closed = r.dataset.status === "closed";
    if (activeOnly && closed) return;
    out.push({ row: r, optKey, unitKind, productName, closed });
  });
  return out;
}

function readOptRows() {
  const out = [];
  if (_prodMode() !== "opt") return out;
  const inflowPlan = _rfInflowPlan();
  _optUnitEntries().forEach(({ row: r, optKey, unitKind, productName }) => {
    const optionUrl = String(r.querySelector(".rf-opt-url")?.value || "").trim();
    const guide = _ugCompose(r, r.dataset.ig);
    out.push({
      // ★ 결정 333 — 상품마다 다를 때만 그 상품 값, 모두 같으면 ''(공고 전체 값을 따름 · 리뷰오더와 같은 약속)
      inflowType:    inflowPlan.unitOf(r.closest(".rf-gp")),
      optKey,
      prevOptKey:    String(r.dataset.origKey || ""),
      productName,
      unitKind,
      optionUrl,
      // ★ 결정 277: 상품 메인 주소(카드) — 모르는 값(198 이전 줄을 사람이 안 고침)은 null = 저장된 값 유지
      productUrl:    _rfRowProductUrl(r, unitKind),
      payAmount:     Math.max(0, parseInt(r.querySelector(".rf-opt-pay").value, 10) || 0),
      recruitTotal:  Math.max(0, parseInt(r.querySelector(".rf-opt-rt").value, 10) || 0),
      dailyLimit:    Math.max(0, parseInt(r.querySelector(".rf-opt-dl").value, 10) || 0),
      reviewTypeMix: typeof _readOptionReviewMix === "function" ? _readOptionReviewMix(r) : [],
      inflowGuideHtml: guide.html,
      inflowGuideImages: guide.images,
      // ★ 결정 214: 상품 사진(빈 값 = 공고 사진). 이 화면은 항상 보낸다 — 지운 것도 저장된다.
      thumbnailUrl:  String((r._thumbEl && r._thumbEl.value) || "").trim(),
      status:        r.dataset.status === "closed" ? "closed" : "active",   // ★ 마감상태 보존(리뷰 #1)
    });
  });
  return out;
}

/** 그 줄의 상품 메인 주소(결정 277) — 옵션 없는 상품 = 카드 주소(= 그 줄 주소) · 옵션 있는 상품 = 아는 값일 때만 카드 주소, 모르면 null */
function _rfRowProductUrl(row, unitKind) {
  const box = row && row.closest ? row.closest(".rf-gp") : null;
  if (!box) return null;
  const u = String(box.querySelector(".rf-gp-url")?.value || "").trim();
  if (box.dataset.puKnown !== "1") return null;
  if (unitKind === "product") return u || String(row.querySelector(".rf-opt-url")?.value || "").trim();
  return u;
}

/** 가이드유입 신규 공고는 실제 참여 가능한 모든 선택지에 안내가 있어야 한다.
 * 글 또는 사진만 있어도 유효하며, 마감 선택지는 리뷰어가 고를 수 없으므로 제외한다. */
function validateActiveUnitInflowGuides(inflowType) {
  // 옵션 없는 단일상품은 아직 선택지 원장을 만들지 않는다. 이 모드에 전용 가이드 입력을
  // 제공하지 않으면서 검증만 걸면 새 공고를 저장할 수 없으므로, 실제 저장 선택지가 있는
  // 옵션 모드에서만 이 검증을 적용한다.
  if (_prodMode() !== "opt") return "";
  const missing = [];
  _optUnitEntries({ activeOnly: true }).forEach(({ row, optKey, productName }) => {
    // ★ 결정 333 — 판정은 그 줄이 실제로 쓰는 유입방식(카드 값 → 없으면 공고 전체 값). 링크유입 상품은 가이드가 필요 없다(서버 guideMissingUnits 와 같은 규칙).
    const box = row.closest(".rf-gp");
    const eff = (box && box.dataset.effInflow) || (inflowType === "guide" ? "guide" : "link");
    if (eff !== "guide") return;
    const guide = _ugCompose(row, row.dataset.ig);
    if (String(guide.html || "").trim() || (Array.isArray(guide.images) && guide.images.length)) return;
    missing.push(optKey || productName || "이름 없는 선택지");
  });
  return missing.length
    ? "가이드유입은 모든 활성 상품·옵션에 유입가이드를 설정해야 합니다: " + missing.join(", ")
    : "";
}

/** 표의 모든 행(옵션명 없는 단일상품 포함) — 작업내용 원문·정원 합계 산출용
 *  ★ '옵션 없는 작업' 모드에서는 optKey 를 읽지 않는다 — 숨은 칸의 잔여값이
 *    작업내용 원문(`rf_wd_product`)에 "상품명 - 옵션명"으로 새어 나가는 것을 막는다. */
function _readProdRows() {
  const noOpt = _prodMode() !== "opt";
  return _readProdRowsRaw().map(r => (noOpt ? Object.assign({}, r, { optKey: "" }) : r));
}
/** DOM 그대로 읽기(모드 무시) — 모드 전환 시 값 이월용. 저장·파생은 반드시 `_readProdRows` 를 쓴다. */
function _readProdRowsRaw() {
  const out = [];
  document.querySelectorAll("#rf_opt_rows .rf-opt-row").forEach(r => {
    const productName = String(r.querySelector(".rf-opt-prod").value || "").trim();
    const optionUrl   = String(r.querySelector(".rf-opt-url")?.value || "").trim();
    // ★ 옵션 없는 상품 그룹의 행은 옵션명이 없다 — 숨은 칸 잔여값이 원문("상품명 - 옵션명")으로 새지 않게
    const optKey      = _rfGroupUnit(r) === "product"
      ? "" : String(r.querySelector(".rf-opt-name").value || "").replace(/\|/g, "").trim();
    const payAmount   = Math.max(0, parseInt(r.querySelector(".rf-opt-pay").value, 10) || 0);
    const recruitTotal = Math.max(0, parseInt(r.querySelector(".rf-opt-rt").value, 10) || 0);
    const dailyLimit   = Math.max(0, parseInt(r.querySelector(".rf-opt-dl").value, 10) || 0);
    if (!productName && !optKey && !payAmount) return;   // 완전 빈 행 제외
    out.push({ productName, optionUrl, optKey, payAmount, recruitTotal, dailyLimit,
               closed: r.dataset.status === "closed" });
  });
  return out;
}

/**
 * 표 → ① 작업내용 상품 원문(rf_wd_product) ② 캠페인 정원(rf_daily_limit·rf_recruit_total) 동기화.
 * 표가 진실원본이고 저 세 값은 파생이다 — 표를 고치면 리뷰어 화면·정원이 함께 따라온다.
 * 마감 옵션은 합계에서 제외(모집 가능한 자리만 센다).
 */
function _syncPreviewFromOptRows() {
  const rows = _readProdRows();
  const wd = document.getElementById("rf_wd_product");
  if (wd) {
    wd.value = rows.map(r => {
      const head = [r.productName, r.optKey].filter(Boolean).join(" - ");
      return r.payAmount ? (head ? head + " - 결제금액 " + r.payAmount.toLocaleString() + "원"
                                 : "결제금액 " + r.payAmount.toLocaleString() + "원") : head;
    }).filter(Boolean).join("\n");
  }
  const live = rows.filter(r => !r.closed);
  const rt = document.getElementById("rf_recruit_total");
  const dl = document.getElementById("rf_daily_limit");
  // 하나라도 0(무제한)이면 합계도 0(무제한) — 부분합이 상한처럼 보이면 조기 마감 사고가 난다
  /* ★★ 잠금 상태에서는 캠페인 정원을 표에서 다시 만들지 않는다 —
     옵션 없는 작업의 표는 상품 원문 파싱본이라 인원이 0으로 떨어질 수 있고,
     그 0 이 그대로 저장되면 총량이 '무제한'으로 리셋된다(이번 사고). */
  if (_rfQuotaNotice()) {
    /* ★★ 수정 모드(옵션 없는 작업) — 캠페인 정원은 **첫 행 칸이 곧 그 값**이다.
       합계 규칙("하나라도 0이면 무제한")을 쓰면 상품 줄이 둘 이상일 때 총량이 0(무제한)으로
       리셋된다(실사고). 사람이 첫 행에서 고친 값은 그대로 저장된다. */
    /* ★★ 표가 **한 줄도 없으면** 정원을 다시 만들지 않는다(2026-08-21 실측 버그):
       작업내용 상품 원문(productLines)이 빈 공고를 수정 화면에서 열면 표가 0행이 되어
       `head = {}` → 총인원·일건수가 **0 으로 덮이고**, 그대로 저장하면 정원이 통째로
       리셋됐다(실측: DB 500/30 인 공고가 화면에서 0/0). 프리필로 실린 원장 값을 지킨다. */
    const head = live[0] || rows[0] || null;
    if (head) {
      if (rt) rt.value = Number(head.recruitTotal) > 0 ? Number(head.recruitTotal) : 0;
      if (dl) dl.value = Number(head.dailyLimit)   > 0 ? Number(head.dailyLimit)   : 0;
    }
  } else {
    if (rt) rt.value = live.length && live.every(r => r.recruitTotal > 0) ? live.reduce((a, r) => a + r.recruitTotal, 0) : 0;
    if (dl) dl.value = live.length && live.every(r => r.dailyLimit > 0)   ? live.reduce((a, r) => a + r.dailyLimit, 0)   : 0;
  }
  if (typeof syncRecruitReviewTypeMix === "function") syncRecruitReviewTypeMix();
  syncRecruitProductMainUrl();
  _markDupProductNames();
  _optSummary();     // 프로그램으로 표를 바꿔도(작업오더 자동 적용 등) 요약이 따라오게
  _syncGroupTotals();
  _syncQuotaLockUi();   // 해제 상태에서 "저장하면 덮일 값"이 입력과 함께 따라오게
  if (typeof _renderPreview === "function") _renderPreview();
}

/** 상품메인 URL은 관리자가 편집하며 공고의 landing URL로 함께 저장한다. */
function syncRecruitProductMainUrl() {
  const input = document.getElementById("rf_product_url");
  const landing = document.getElementById("rf_landing_url");
  if (!input || !landing) return;
  landing.value = String(input.value || "").trim();
}

/**
 * 작업오더 상품정보 텍스트 → 표 행으로 자동 분해(사용자 확정 ②).
 * 실측 형식: "멀티싱글 - 결제금액 28,900원" / "상품명 / 옵션 / 26,900원" / "옵션명 28900"
 * 분해가 애매한 줄은 상품명 칸에 통째로 넣는다(값 유실 없이 관리자가 표에서 정리).
 */
function parseProductLinesToRows(text, fallbackProductName) {
  const lines = String(text || "").split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (!lines.length) return [];
  const rows = [];
  let lastProd = String(fallbackProductName || "").trim();
  for (const line of lines) {
    // 금액: "결제금액 28,900원" 우선, 없으면 줄 끝의 4자리 이상 숫자
    let pay = 0;
    const mPay = line.match(/결제금액\s*([\d,]+)\s*원?/);
    if (mPay) pay = parseInt(mPay[1].replace(/,/g, ""), 10) || 0;
    else {
      const mTail = line.match(/([\d,]{4,})\s*원/) || line.match(/([\d,]{4,})\s*$/);
      if (mTail) pay = parseInt(mTail[1].replace(/,/g, ""), 10) || 0;
    }
    // 금액 표현을 걷어낸 나머지를 구분자로 분해
    const rest = line
      .replace(/결제금액\s*[\d,]+\s*원?/g, "")
      .replace(/[\d,]{4,}\s*원/g, "")
      .replace(/[\s\-·/|]+$/, "")
      .trim();
    /* ★★ 결정 382 — 금액만 걷어낸 **그 줄 원문**(구분자 `/ - – | ·`·공백 그대로).
       옵션 없는 공고·오더는 아래 조각 분해(옵션 추측)를 쓰지 않고 이 값을 상품명으로 쓴다 —
       조각을 공백으로 되붙이면 「(피치 / 레몬 / 스트로베리)」가 열고 저장만 해도
       「(피치 레몬 스트로베리)」로 바뀌었다(2026-11-18 세라모사이드 공고 실측).
       ★ 「N원」은 결제금액 표기가 없을 때(그게 금액일 때)만 걷는다 — 「(2,000원 할인)」 같은 상품명 글자를 지키려고. */
    const lineName = (mPay
      ? line.replace(/\s*결제금액\s*[\d,]+\s*원?/g, "")
      : line.replace(/\s*[\d,]{4,}\s*원/g, ""))
      .replace(/^[\s\-–·/|]+|[\s\-–·/|]+$/g, "")
      .trim();
    const parts = rest.split(/\s*[-–/|·]\s*/).map(p => p.trim()).filter(Boolean);
    let productName = "", optKey = "", inherited = false;
    if (parts.length >= 2) { productName = parts[0]; optKey = parts.slice(1).join(" "); }
    else if (parts.length === 1) {
      // 한 덩어리 — 앞 줄에 상품명이 있으면 이건 옵션명일 가능성이 높다
      //   (inherited = 상품명을 앞 줄·오더 상품명에서 이어받았다는 표시 — 옵션 없는 공고 편집은 이 추측을 쓰지 않는다)
      if (lastProd) { productName = lastProd; optKey = parts[0]; inherited = true; }
      else { productName = parts[0]; }
    }
    // "옵션 없음" 류는 옵션명이 아니라 '옵션이 없다'는 서술 — 실제 옵션으로 저장되면
    // 리뷰어에게 선택지가 하나 뜨고 시트 옵션열에도 그 문구가 기입된다.
    if (/^(옵션\s*없음|없음|단일(상품)?|해당\s*없음|-|\.)$/.test(optKey)) optKey = "";
    // ★ 옵션명 자리에 상품명이 그대로(또는 접두로) 들어온 줄 — 이건 옵션이 아니라 상품명이다.
    //   opt_key 는 시트 옵션열에 그대로 기입되므로, 상품명이 섞이면 미리 적어둔 리뷰형태
    //   (텍스트/포토리뷰)가 상품명으로 덮인다.
    if (optKey && productName) {
      if (optKey === productName) optKey = "";
      else if (optKey.startsWith(productName)) {
        optKey = optKey.slice(productName.length).replace(/^[\s\-–/|·]+/, "").trim();
      }
    }
    if (!productName && !optKey && !pay) continue;
    if (productName) lastProd = productName;
    rows.push({ productName: productName || lastProd, optKey, payAmount: pay, inherited, lineName });
  }
  return rows;
}

/** 작업오더 상품정보를 표에 적용 — 옵션 배열(구조 신호)이 있으면 그대로, 없으면 텍스트를 분해.
 *  ★★ 옵션 배열이 없으면 그 오더는 **옵션 없는 작업**이다(구조 신호가 곧 사실) —
 *    텍스트 분해가 상품명 속 하이픈·빗금을 옵션처럼 쪼개도 옵션으로 승격시키지 않는다.
 *    (2026-08-07 우레온 건: 상품명 조각이 옵션명이 되어 공고가 잠겼다) */
function applyProductRowsFromOrder(prefill) {
  if (typeof rfRestoreDualChannelProduct === "function" && prefill
      && Object.prototype.hasOwnProperty.call(prefill, "dualChannelProduct")) {
    return rfRestoreDualChannelProduct(prefill.dualChannelProduct, prefill);
  }
  const wrap = document.getElementById("rf_opt_rows");
  if (!wrap) return;
  const p = prefill || {};
  // ★★ 134 — 작업오더가 "옵션 없음"을 **명시**한 경우도 신호다(빈 값 = 명시 없음 = 종전 추론).
  const sourceMode = p.productMode === "opt" ? "opt" : (p.productMode === "none" ? "none" : "");
  window._rfLiveLedger = false;   // 새 공고 — 저장된 원장이 없다(구성은 카드에서 정해진다 · _prodMode)
  const sourceOptions = (Array.isArray(p.options) ? p.options : []).map(o => ({
      productName: o.productName || p.product_name || "",
      // ★★ 134 — 선택 단위(옵션/옵션 없는 상품)와 그 선택지 전용 유입가이드를 **그대로 통과**시킨다.
      //   여기서 떨어뜨리면 복합 작업의 "상품B" 가 이름 없는 옵션 줄이 되어 저장조차 안 되고,
      //   인트라넷이 보낸 선택지별 가이드가 발행 단계에서 통째로 사라진다.
      unitKind: (o.unitKind ?? o.unit_kind) === "product" ? "product" : "option",
      inflowGuideHtml: o.inflowGuideHtml ?? o.inflow_guide_html ?? "",
      inflowGuideImages: o.inflowGuideImages ?? o.inflow_guide_images ?? [],
      optionUrl: o.optionUrl || o.option_url || o.url || "",
      productUrl: o.productUrl || o.product_url || null,   // ★ 결정 277 — 그 줄이 속한 상품의 메인 주소
      optKey: o.optKey || o.opt_key || "",
      payAmount: o.payAmount || o.pay_amount || 0,
      recruitTotal: o.recruitTotal || 0, dailyLimit: o.dailyLimit || 0,
      // 작업오더가 선택지 단위로 보낸 혼합 조합은 행 dataset의 진실원본이다.
      // 이 매핑에서 빼면 공고 생성 직후 모든 선택지가 "미입력"으로 초기화된다.
      reviewTypeMix: o.reviewTypeMix ?? o.review_type_mix ?? [],
      // ★ 결정 333 — 리뷰오더 상품별 유입방식(섞인 오더만 실린다 · 빼면 섞인 오더가 전부 공고 전체 값으로 발행된다)
      inflowType: _rfUnitInflow(o.inflowType ?? o.inflow_type),
    }));
  // 옵션 없는 단일 상품은 표가 모집공고의 정원 단일 출처다. 인트라넷이
  // 총인원·일건수를 상품 행이 아니라 오더 상단에 보낸 경우, 0인 행을 그대로
  // 그리면 `_syncPreviewFromOptRows()`가 방금 채운 총인원/일건수를 다시 0으로 덮는다.
  if (sourceOptions.length === 1) {
    sourceOptions[0].recruitTotal ||= Number(p.recruit_total) || 0;
    sourceOptions[0].dailyLimit ||= Number(p.daily_limit) || 0;
  }
  if (sourceMode) {
    renderOptRows(sourceOptions, { mode: sourceMode });
    _setProdModeNote("작업오더의 옵션 정보로 자동 선택됨");
    return;
  }
  if (sourceOptions.length) {
    renderOptRows(sourceOptions, { mode: "opt" });
    _setProdModeNote("작업오더의 옵션 정보로 자동 선택됨");
    return;
  }
  if (!p.wd_product) return;
  const rows = parseProductLinesToRows(p.wd_product, p.product_name);
  if (!rows.length) return;
  // 구조화 옵션이 없는 인트라넷 오더는 여기서 평문 상품행으로 내려온다.
  // 단일 상품일 때 총인원·일건수는 오더 상단 값이므로 그 행에 옮겨야
  // `_syncPreviewFromOptRows()`가 합계를 0(무제한)으로 재계산하지 않는다.
  if (rows.length === 1) {
    rows[0].recruitTotal ||= Number(p.recruit_total) || 0;
    rows[0].dailyLimit ||= Number(p.daily_limit) || 0;
  }
  renderOptRows(rows.map(r => ({
    // 쪼개진 조각은 상품명으로 되붙인다 — ★ 결정 382: 같은 줄이면 그 줄 원문(구분자 유지) ·
    //   한 덩어리 줄이 오더 상품명을 이어받은 경우(inherited)만 종전대로 「오더 상품명 + 줄」
    productName: (!r.inherited && r.lineName) || [r.productName, r.optKey].filter(Boolean).join(" "),
    optKey: "", payAmount: r.payAmount, recruitTotal: r.recruitTotal, dailyLimit: r.dailyLimit,
  })), { mode: "none" });
  _setProdModeNote("작업오더에 옵션이 없어 자동 선택됨");
}

/** 옵션표 요약·자동점검(정원합/하루합/중복). 반환: { dup, count } — 저장 시 중복 하드블록용 */
/** 옵션표 요약·자동점검(정원합/하루합/중복). 반환: { dup, count } — 저장 시 중복 하드블록용 */
function _optSummary() {
  _applyProdModeUi(_prodMode());   // ★ 결정 277 — 모드는 카드 구성에서 정해진다(스위치 없음)
  _renderProdModeHelp();
  const el = document.getElementById("rf_opt_summary");
  const opts = readOptRows();
  const names = opts.map(o => o.optKey.toLowerCase());
  const dup = names.some((n, i) => names.indexOf(n) !== i);
  if (!el) return { dup, count: opts.length };
  // ★★ 134 — "상품명이 없어 저장되지 않는다"는 사실은 **저장 대상이 0개일 때가 오히려 더 중요**하다.
  //   (그 줄 하나뿐이면 readOptRows()가 빈 배열이라 아래 요약문을 아예 못 만든다 →
  //    화면은 "상품을 추가하세요"만 말하고 이미 적어 둔 줄이 왜 빠졌는지 침묵한다 = 조용한 누락)
  const namelessProduct = Array.from(document.querySelectorAll("#rf_opt_rows .rf-gp"))
    .filter(b => b.dataset.unit === "product" && !String(b.querySelector(".rf-gp-name")?.value || "").trim()).length;
  const namelessMsg = namelessProduct
    ? "⚠ 옵션 없는 상품 " + namelessProduct + "개에 상품명이 없어 선택지로 저장되지 않습니다"
    : "";
  if (!opts.length) {
    // ★ 결정 277 — 옵션 없는 상품 하나(선택지 원장 없음)는 정상 구성이다 — "추가하세요" 가 아니라 그 사실을 말한다
    const oneProduct = _prodMode() !== "opt" && _readProdRows().some(r => r.productName || r.payAmount);
    el.innerHTML = namelessMsg || (oneProduct ? "옵션 없는 상품 1개 — 리뷰어는 옵션 선택 없이 바로 참여합니다." : (_prodMode() === "opt" ? "옵션을 추가하세요." : "상품을 추가하세요."));
    el.style.color = namelessMsg ? "#B45309" : "var(--t3)";
    return { dup, count: 0 };
  }
  const active = opts.filter(o => o.status !== "closed");
  const closedN = opts.length - active.length;
  const anyUnlimited = active.some(o => o.recruitTotal === 0);
  const rtSum = anyUnlimited ? 0 : active.reduce((a, o) => a + o.recruitTotal, 0);
  const allHaveDaily = active.length > 0 && active.every(o => o.dailyLimit > 0);  // 전부 하루한도 있을 때만 합계 비교(공유풀이라 부분캡은 합≠캠페인이 정상)
  const dlSum = active.reduce((a, o) => a + o.dailyLimit, 0);
  // ★ 캠페인 정원(rf_recruit_total·rf_daily_limit)은 이제 표에서 파생되는 값이라
  //   "총모집≠정원합" 같은 불일치 경고는 성립하지 않는다(항상 일치) → 합계만 알린다.
  // ★★ 134 복합 작업 — 옵션 단위와 상품 단위가 섞이면 "선택지"로 세어 말한다
  //   (리뷰어가 실제로 고르는 것의 개수 = campaign_options 행 수)
  const prodUnits = active.filter(o => o.unitKind === "product").length;
  const label = prodUnits
    ? "선택지 " + active.length + "개(옵션 " + (active.length - prodUnits) + " · 상품 " + prodUnits + ")"
    : "옵션 " + active.length + "종";
  const msgs = [label + (closedN ? "(+마감 " + closedN + ")" : "") + " · 정원합 " + (anyUnlimited ? "무제한" : rtSum + "명") + (allHaveDaily && dlSum ? (" · 하루합 " + dlSum + "건") : "")];
  if (dup) msgs.push("⚠ 옵션명 중복(저장 불가)");
  // 경고 전용 자동점검 — 게시를 막지 않는다(옵션 칸 자동점검과 같은 규율)
  if (namelessMsg) msgs.push(namelessMsg);
  // ★ 결정 333 — 가이드가 필요한 줄 = **그 줄이 실제로 쓰는 유입방식이 가이드유입**인 줄만(링크유입 줄은 가이드가 없어도 된다).
  //   줄 값('' = 공고 전체 값을 따름)은 readOptRows 가 섞였을 때만 싣는다 — 없으면 공고 전체 값(_rfInflowPlan().campaign).
  const campInflow = (typeof _rfInflowPlan === "function") ? _rfInflowPlan().campaign : "guide";
  const guideUnits = active.filter(o => (o.inflowType || campInflow) === "guide");
  const withGuide = guideUnits.filter(o => String(o.inflowGuideHtml || "").trim() || (Array.isArray(o.inflowGuideImages) && o.inflowGuideImages.length)).length;
  if (withGuide && withGuide < guideUnits.length) {
    msgs.push("⚠ 가이드유입 선택지 유입가이드가 " + withGuide + "/" + guideUnits.length + "개만 설정됨 — 이대로는 저장할 수 없습니다");
  }
  el.innerHTML = msgs.join(" · ");
  el.style.color = (msgs.length > 1) ? "#B45309" : "var(--t3)";
  return { dup, count: opts.length };
}

/* ═══════════════════════════════════════
   📅 기간별 리뷰비(082) — 구간표

   같은 캠페인이라도 7월 참여자는 1,000원, 8월 참여자는 1,500원처럼 날짜별로 금액이 다를 때 쓴다.
   ★ 구간 0개 = 기능 끔 = 위 '리뷰비' 한 값으로 **종전과 100% 동일** 동작(opt-in).
   ★ 종료일은 받지 않는다 — 시작일만 받으면 "다음 구간 시작 전날까지"가 자동이라
     빈틈(그날 금액 없음)·겹침(어느 쪽인지 모름)이 구조적으로 불가능하다.
   ★ 이미 참여한 건은 서버가 참여 시점 금액을 새겨 두므로(review_fee_snapshot)
     여기서 구간을 고쳐도 과거 참여자의 리뷰 내역·누적 합계는 바뀌지 않는다.
═══════════════════════════════════════ */
function _feeToday() {
  const d = new Date(Date.now() + 9 * 3600 * 1000);   // KST
  return d.toISOString().slice(0, 10);
}

/** 미리보기 카드용 "오늘 적용 리뷰비". 구간이 없거나 스위치가 꺼져 있으면 입력값 그대로. */
function _feePreviewToday(fallback) {
  try {
    if (!document.getElementById("rf_fee_rows")) return fallback;
    if (!document.getElementById("rf_fee_sched_on")?.checked) return fallback;
    const today = _feeToday();
    let cur = null;
    readFeeRows().forEach(r => { if (r.effectiveFrom <= today) cur = r; });
    return cur ? cur.reviewFee : fallback;
  } catch (_) { return fallback; }
}

function addFeeRow(data) {
  const wrap = document.getElementById("rf_fee_rows");
  if (!wrap) return;
  const d = data || {};
  const div = document.createElement("div");
  div.className = "rf-fee-row";
  div.innerHTML =
    '<input type="date" class="rform-input rf-fee-from" value="' + (d.effectiveFrom || d.effective_from || "") + '" oninput="renderFeeSchedule()">' +
    '<input type="number" min="0" step="100" class="rform-input rf-fee-amt" placeholder="예) 1000" value="' +
      (d.reviewFee != null ? d.reviewFee : (d.review_fee != null ? d.review_fee : "")) + '" oninput="renderFeeSchedule()">' +
    '<input type="text" class="rform-input rf-fee-memo" maxlength="200" placeholder="예) 8월 단가 인상" value="' +
      String(d.memo || "").replace(/"/g, "&quot;") + '">' +
    '<button type="button" class="rf-fee-del" title="구간 삭제" onclick="this.parentNode.remove();renderFeeSchedule()">×</button>';
  wrap.appendChild(div);
  renderFeeSchedule();
}

/** 구간 목록 렌더(프리필·초기화 공용). 구간이 있으면 스위치를 자동으로 켠다. */
function renderFeeRows(list) {
  const wrap = document.getElementById("rf_fee_rows");
  if (!wrap) return;
  wrap.innerHTML = "";
  const rows = Array.isArray(list) ? list : [];
  rows.forEach(r => addFeeRow(r));
  const sw = document.getElementById("rf_fee_sched_on");
  if (sw) { sw.checked = rows.length > 0; onFeeScheduleToggle(sw.checked); }
  renderFeeSchedule();
}

function onFeeScheduleToggle(on) {
  const input = document.getElementById("rf_fee_sched_on");
  if (input) input.checked = !!on;
  const toggle = document.getElementById("rf_fee_sched_toggle");
  const state = document.getElementById("feeScheduleState");
  toggle?.classList.toggle("on", !!on); toggle?.setAttribute("aria-pressed", String(!!on));
  if (state) state.textContent = on ? "사용" : "사용 안 함";
  const sec = document.getElementById("rf_fee_sched_section");
  if (sec) sec.style.display = on ? "" : "none";
  // 켤 때 비어 있으면 첫 줄을 오늘 날짜·현재 리뷰비로 깔아준다(빈 표를 마주하지 않게)
  if (on) {
    const wrap = document.getElementById("rf_fee_rows");
    if (wrap && !wrap.children.length) {
      addFeeRow({ effectiveFrom: _feeToday(), reviewFee: document.getElementById("rf_review_fee")?.value || "" });
    }
  }
  renderFeeSchedule();
}

/** 공고 창 시안 3차(결정 275 · 사용자 확정 2026-10-22): 「리뷰오더 고유 항목」·연결 표시줄·양방향 표시.
 *  info = 상세 응답의 orderInfo(연결 리뷰오더 · 없음 = null) · linked = 양방향으로 맞춰지는 공고(창을 연 시점 버전이 있음).
 *  ★ 모집 시작일은 리뷰오더 고유 값이라 연결 공고에서 보기 전용(사용자 확정 D5) — 연결 아닌 공고는 종전처럼 여기서 고친다. */
function _rfApplyOrderLink(info, linked, archivedGuide) {
  const box = document.querySelector("#recruitModal .rf-sync-box");
  if (box) box.dataset.linked = linked ? "1" : "0";
  const badge = document.getElementById("rf_sync_badge"); if (badge) badge.hidden = !linked;
  const bar = document.getElementById("rf_order_linkbar");
  /* ★ 결정 514 — 보관된 동시진행 공고: 글(리뷰가이드·특이사항·사진·구매처 유입가이드)만 고칠 수 있다.
     연결(linked) = 고친 글이 리뷰오더(인트라넷)에도 간다 · 아니면(local) 이 공고에만 저장된다(이유 한 줄). 서버가 준 표시가 없으면(옛 서버) 종전 그대로. */
  const ag = archivedGuide && typeof archivedGuide === "object" && (archivedGuide.mode === "linked" || archivedGuide.mode === "local") ? archivedGuide : null;
  if (bar && ag) {
    const what = "리뷰가이드·특이사항·사진·구매처 유입가이드 글만 고칠 수 있습니다";
    bar.innerHTML = ag.mode === "linked"
      ? `<span class="rf-linkstate">보관됨</span><span>${what}. 고친 글은 연결된 리뷰오더${info && info.title ? ` <b>${escHtml(info.title)}</b>` : ""}(인트라넷)에도 함께 반영됩니다.</span>`
      : `<span class="rf-linkstate off">보관됨</span><span>${what}. ${escHtml(String(ag.reason_text || ""))} 고친 글은 이 공고에만 저장되고 리뷰오더(인트라넷)에는 보내지 않습니다.</span>`;
    bar.hidden = false;
  } else if (bar) {
    if (info) {
      const at = info.syncedAt ? new Date(info.syncedAt) : null;
      const atText = at && !isNaN(at) ? `${at.getMonth() + 1}/${at.getDate()} ${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}` : "";
      bar.innerHTML = linked
        ? `<span class="rf-linkstate">연결됨</span><span>연결된 리뷰오더 <b>${escHtml(info.title || "")}</b></span>${atText ? `<small>마지막 맞춤 ${escHtml(atText)}</small>` : ""}`
        : `<span class="rf-linkstate off">연결 전</span><span>리뷰오더 <b>${escHtml(info.title || "")}</b> — 값이 서로 달라 아직 따로 돕니다. 작업오더 화면의 「오더·공고 다름」에서 맞춥니다.</span>`;
    } else bar.innerHTML = "";
    bar.hidden = !info;
  }
  const mRow = document.getElementById("rf_order_manager_row"), mVal = document.getElementById("rf_order_manager");
  if (mRow && mVal) { const m = String((info && info.manager) || "").trim(); mVal.textContent = m === "박은비" ? "박은비 (망고)" : m === "박세희" ? "박세희 (만두)" : m; mRow.hidden = !m; }
  const dRow = document.getElementById("rf_order_distribution_row"), dVal = document.getElementById("rf_order_distribution");
  if (dRow && dVal) { const d = String((info && info.distribution) || "").trim(); dVal.textContent = d === "sequential" ? "순차진행" : d ? "균등분산" : ""; dRow.hidden = !(linked && d); }
  const hint = document.getElementById("rf_order_own_hint");
  if (hint) hint.textContent = (ag || info) ? (linked || ag ? "리뷰오더에서 정한 값 · 모집 시작일만 여기서 정합니다" : "리뷰오더에서 정한 값 · 연결 전이라 여기서도 고칠 수 있음") : "연결된 리뷰오더가 없는 공고 — 여기서 정합니다";
  /* ★ 결정 279(사용자 확정 2026-10-23 「나」): 리뷰오더의 시작일은 희망 시작일 — 실제 시작일은 연결된 공고에서도 여기서 정한다.
     (종전 D5 는 잠갔지만 리뷰오더 쪽 시작일은 접수 뒤 고칠 수 없어, 연결 공고의 시작일을 아무도 못 고치는 막다른 길이었다.) */
  _renderStartDateBasisNote();
}

/** ★ 결정 389 — 공고 수정 창 「리뷰오더 고유 항목」 머리의 「원본 오더 삭제됨」(카드와 같은 조각 CampCards.sourceOrderDeletedHtml — 문구 사본 0).
 *  sod = 상세 응답의 sourceOrderDeleted({ deletedAt } · 서버가 직원 응답에만 싣는다). 없음(옛 서버·조회 실패·해당 없음) = 비우고 숨긴다. */
function _rfApplySourceOrderDeleted(sod, archivedAt) {
  const el = document.getElementById("rf_order_deleted");
  if (!el) return;
  const html = (sod && window.CampCards && typeof window.CampCards.sourceOrderDeletedHtml === "function")
    ? window.CampCards.sourceOrderDeletedHtml(sod, { archived: !!archivedAt }) : "";
  el.innerHTML = html;
  el.hidden = !html;
}

/** 결정 279 — 시작일 옆 한 줄: 누가 정한 날인가(사람 · 아직 안 정함 → 첫 참여일로 맞춤 · 첫 참여일로 맞춤). 값은 바꾸지 않는다. */
function _renderStartDateBasisNote() {
  const sRow = document.getElementById("rf_start_date_row");
  if (!sRow) return;
  let note = document.getElementById("rf_start_date_basis_note");
  const cur = String(document.getElementById("rf_start_date")?.value || "").slice(0, 10);
  let text = "";
  if (_recruitEditId) {
    const seen = window._rfStartSeen, basis = String(window._rfStartBasis || "");
    if (seen != null && cur !== seen) text = "직접 정한 날로 저장합니다";
    else if (basis === "pending") text = "아직 정하지 않음 — 첫 참여가 생긴 날로 자동으로 맞춥니다";
    else if (basis === "first_join") text = "첫 참여가 생긴 날로 자동으로 맞춘 날입니다";
  } else if (window._rfPrefillStart != null) {
    // 새 공고 — 비워 두거나 오더 희망 시작일 그대로면 서버가 'pending' 으로 저장한다(같은 규칙: campaign.routes INSERT)
    text = (!cur || cur === window._rfPrefillStart) ? "그대로 두면 첫 참여가 생긴 날로 자동으로 맞춥니다" : "직접 정한 날로 저장합니다";
  }
  if (!text) { if (note) note.remove(); return; }
  if (!note) {
    note = document.createElement("span"); note.id = "rf_start_date_basis_note"; note.className = "rf-readonly-note";
    sRow.querySelector(".form-control")?.appendChild(note);
  }
  note.textContent = text;
}

/** ★ 양방향 5단계(결정 275 · 사용자 확정 2026-10-20): 리뷰오더와 맞춰지는 공고는 기간별 리뷰비를 직접 고치지 않는다.
 *  리뷰비 칸만 바꾸면 서버가 "오늘부터 새 금액" 구간을 넣고 지난 참여 금액을 고정한다 — 표는 보기 전용으로 둔다.
 *  (저장도 기간표를 보내지 않는다 — 창을 연 뒤 생긴 구간을 옛 표로 지우지 않게.) 연결 아닌 공고는 종전 그대로. */
function _rfApplyFeeLinkLock() {
  const linked = !!(_recruitEditId && window._rfBidirBase);
  const sec = document.getElementById("rf_fee_sched_section");
  [document.getElementById("rf_fee_sched_on"), document.getElementById("rf_fee_sched_toggle")].forEach(el => { if (el) el.disabled = linked; });
  if (sec) sec.querySelectorAll("input,button").forEach(el => { el.disabled = linked; });
  let note = document.getElementById("rf_fee_link_note");
  if (linked && !note && sec && sec.parentNode) {
    note = document.createElement("div");
    note.id = "rf_fee_link_note";
    note.className = "rf-help";
    note.textContent = "리뷰오더와 맞춰지는 공고라 기간별 리뷰비는 직접 고칠 수 없습니다 — 리뷰비 칸만 바꾸면 오늘부터 새 금액이 저절로 들어가고, 이미 참여한 분은 참여할 때 금액 그대로입니다.";
    sec.parentNode.insertBefore(note, sec);
  }
  if (note) note.hidden = !linked;
}

/** ★ 양방향 5단계: 연결 공고에서 바뀌는 금액(리뷰비·옵션 금액·옵션 없는 공고의 상품 안내 금액) — 저장 전 확인창 목록. */
function _rfMoneyChanges(payload) {
  const loaded = window._recruitEditLoaded;
  if (!loaded || !payload) return [];
  const won = v => Number(v || 0).toLocaleString() + "원";
  const out = [];
  if (payload.review_fee !== undefined && Number(payload.review_fee || 0) !== Number(loaded.review_fee || 0)) out.push("리뷰비 " + won(loaded.review_fee) + " → " + won(payload.review_fee));
  if (Array.isArray(payload.options) && Array.isArray(window._recruitEditLoadedOpts)) {
    payload.options.forEach(o => {
      const was = window._recruitEditLoadedOpts.find(x => String(x.optKey ?? x.opt_key ?? "") === String(o.optKey || ""));
      if (was && Number(was.payAmount ?? was.pay_amount ?? 0) !== Number(o.payAmount || 0)) {
        out.push("결제금액(" + (o.optKey || o.productName) + ") " + won(was.payAmount ?? was.pay_amount) + " → " + won(o.payAmount));
      }
    });
  }
  if ((!Array.isArray(payload.options) || !payload.options.length) && payload.work_detail && typeof payload.work_detail === "object") {
    const amts = t => (String(t || "").match(/결제금액\s*([\d,]+)\s*원/g) || []).map(m => m.replace(/[^\d]/g, "")).sort().join(",");
    const before = amts((loaded.work_detail || {}).productLines), after = amts(payload.work_detail.productLines);
    if (before !== after) out.push("결제금액(상품 안내) " + (before || "없음") + " → " + (after || "없음"));
  }
  return out;
}

/** 양방향 7단계-② — 리뷰오더와 맞춰지는 공고의 인원 변경(총모집·일 진행 건수·옵션 인원). 작업표 줄·구매일 배치가 바뀐다. */
function _rfCountChanges(payload) {
  const loaded = window._recruitEditLoaded;
  const out = { lines: [], delta: 0, daily: false };
  if (!loaded || !payload) return out;
  const num = v => (v === undefined || v === null || String(v).trim() === "" || !Number.isFinite(Number(v))) ? null : Number(v);
  // 7단계-④ 리뷰오더와 맞춰지는 공고는 총모집에 마감 줄 인원(참여한 수)까지 든다 — 확인창 숫자도 저장 결과와 같게
  const closedRt = window._rfBidirBase && Array.isArray(payload.options)
    ? payload.options.filter(o => o && o.status === "closed").reduce((a, o) => a + (Number(o.recruitTotal ?? o.recruit_total) || 0), 0) : 0;
  const rtA = num(payload.recruit_total) === null ? null : num(payload.recruit_total) + closedRt, rtB = num(loaded.recruit_total);
  if (rtA !== null && rtB !== null && rtA !== rtB) { out.lines.push("총모집 " + rtB + "명 → " + rtA + "명"); out.delta = rtA - rtB; }
  const dlA = num(payload.daily_limit), dlB = num(loaded.daily_limit);
  if (dlA !== null && dlB !== null && dlA !== dlB) { out.lines.push("일 진행 건수 " + dlB + "건 → " + dlA + "건"); out.daily = true; }
  if (Array.isArray(payload.options) && Array.isArray(window._recruitEditLoadedOpts)) {
    payload.options.forEach(o => {
      const was = window._recruitEditLoadedOpts.find(x => String(x.optKey ?? x.opt_key ?? "") === String(o.optKey || ""));
      const a = num(o.recruitTotal ?? o.recruit_total), b = was ? num(was.recruitTotal ?? was.recruit_total) : null;
      if (a !== null && b !== null && a !== b) out.lines.push("인원(" + (o.optKey || o.productName) + ") " + b + "명 → " + a + "명");
    });
  }
  // 7단계-④ — 상품·옵션 더하기·지우기·다시 열기(이름을 바꾼 줄은 원래 이름(prevOptKey)으로 짝짓는다)
  if (Array.isArray(payload.options) && Array.isArray(window._recruitEditLoadedOpts)) {
    const keyOf = o => String((o && (o.optKey ?? o.opt_key)) || "");
    const was = window._recruitEditLoadedOpts;
    const kept = new Set(payload.options.flatMap(o => [keyOf(o), String(o.prevOptKey || "")]).filter(Boolean));
    was.forEach(w => {
      if (kept.has(keyOf(w)) || String(w.status || "active") === "closed") return;
      out.lines.push("삭제: " + keyOf(w) + " — 참여한 분이 있으면 지우지 않고 마감으로 남습니다");
      out.structure = true; out.structureLines = (out.structureLines || 0) + 1;
    });
    payload.options.forEach(o => {
      const w = was.find(x => keyOf(x) === keyOf(o) || (o.prevOptKey && keyOf(x) === String(o.prevOptKey)));
      const n = num(o.recruitTotal ?? o.recruit_total);
      if (!w) { out.lines.push("추가: " + keyOf(o) + (n !== null ? " (" + n + "명)" : "")); out.structure = true; out.structureLines = (out.structureLines || 0) + 1; }
      else if (String(w.status || "active") === "closed" && o.status === "active") { out.lines.push("다시 열기: " + keyOf(o) + (n !== null ? " (" + n + "명)" : "")); out.structure = true; out.structureLines = (out.structureLines || 0) + 1; }
    });
  }
  // 7단계-③ — 주말 제외(빈 줄 구매일이 다시 배치된다)
  if (typeof payload.skip_weekends === "boolean" && payload.skip_weekends !== (loaded.skip_weekends === true)) {
    out.lines.push(payload.skip_weekends ? "주말 포함 → 주말 제외" : "주말 제외 → 주말 포함");
    out.weekends = payload.skip_weekends ? "off" : "on";
  }
  return out;
}

/** 표 → 저장 payload 배열. 날짜·금액이 비면 그 줄은 제외(부분 입력 중 저장 방해 금지). */
function readFeeRows() {
  const out = [];
  document.querySelectorAll("#rf_fee_rows .rf-fee-row").forEach(r => {
    const from = String(r.querySelector(".rf-fee-from").value || "").trim();
    const amtRaw = r.querySelector(".rf-fee-amt").value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || amtRaw === "") return;
    out.push({
      effectiveFrom: from,
      reviewFee: Math.max(0, parseInt(amtRaw, 10) || 0),
      memo: String(r.querySelector(".rf-fee-memo").value || "").trim(),
    });
  });
  return out.sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? -1 : 1));
}

/** 요약 + 자동점검(경고 위주 — 하드블록은 '같은 날짜 중복' 하나뿐: 어느 금액인지 정할 수 없다) */
function renderFeeSchedule() {
  const wrap = document.getElementById("rf_fee_rows");
  if (!wrap) return { dup: false, count: 0 };
  const on = !!document.getElementById("rf_fee_sched_on")?.checked;
  const rows = readFeeRows();
  const today = _feeToday();

  // 오늘 적용 구간 표시(시작일 ≤ 오늘 중 가장 늦은 것) — 서버 판정과 같은 규칙
  let curFrom = null;
  rows.forEach(r => { if (r.effectiveFrom <= today) curFrom = r.effectiveFrom; });
  document.querySelectorAll("#rf_fee_rows .rf-fee-row").forEach(el => {
    const v = el.querySelector(".rf-fee-from").value;
    el.classList.toggle("rf-fee-now", !!curFrom && v === curFrom);
  });

  const froms = rows.map(r => r.effectiveFrom);
  const dup = froms.some((f, i) => froms.indexOf(f) !== i);
  const cur = curFrom ? rows.filter(r => r.effectiveFrom === curFrom).pop() : null;

  const sum = document.getElementById("rf_fee_summary");
  if (sum) {
    sum.innerHTML = !on || !rows.length ? ""
      : ("구간 " + rows.length + "개 · 오늘 적용 <b style='color:#1a7f37'>" +
         (cur ? Number(cur.reviewFee).toLocaleString() + "원" : "기본 리뷰비") + "</b>");
  }

  const chk = [];
  if (on) {
    if (dup) chk.push(["err", "같은 시작일이 두 번 있어요 — 어느 금액인지 정할 수 없습니다(저장 불가)"]);
    if (!rows.length) chk.push(["warn", "구간이 없어 위 <b>리뷰비</b> 한 값이 그대로 쓰입니다(현재 동작과 동일)"]);
    const startEl = document.getElementById("rf_start_date");
    const campStart = startEl && startEl.value;
    if (rows.length && campStart && rows[0].effectiveFrom > campStart) {
      chk.push(["warn", "첫 구간(" + rows[0].effectiveFrom + ")이 공고 시작일(" + campStart +
        ")보다 늦어요 — 그 사이 참여 건에는 기본 리뷰비가 적용됩니다"]);
    }
    if (rows.length && !dup) {
      chk.push(["ok", "참여한 날짜의 금액이 그 리뷰어에게 <b>영구 고정</b>됩니다 — 나중에 금액을 올려도 과거 참여자 화면은 안 바뀝니다"]);
    }
  }
  const box = document.getElementById("rf_fee_check");
  if (box) {
    box.innerHTML = chk.map(c =>
      '<div class="rf-fee-chk ' + c[0] + '">' + (c[0] === "ok" ? "✅" : c[0] === "warn" ? "⚠" : "⛔") +
      "<span>" + c[1] + "</span></div>").join("");
  }
  return { dup, count: rows.length };
}

/* ═══════════════════════════════════════
   모달 열기/닫기
═══════════════════════════════════════ */
/** 작업오더 프리필의 체험단 종류 → 발행 폼 값. blog·qna·booking·receipt 만 그대로 두고 나머지는 ''(= 리뷰, 종전 동작).
   ★ Q&A 를 여기서 지우면 Q&A 오더로 발행한 공고가 리뷰 공고로 저장된다(구매양식·리뷰 검수가 붙는다).
   ★ 네이버예약리뷰(결정 404)도 지우지 않는다 — 지우면 리뷰 공고로 조용히 저장되고, 지키면 서버가 「아직 준비 중」으로 거절한다.
   ★ 영수증리뷰(결정 418)도 같은 이유로 지우지 않는다(1단계 = 서버가 「준비 중」으로 거절). */
function _rfPrefillWorkKind(raw) {
  const v = String(raw || "").trim();
  return (v === "blog" || v === "qna" || v === "booking" || v === "receipt") ? v : "";
}

/* ═══ 127: 발행 모달 체험단 종류(work_kind) UI ═══
   블로그 공고면 리뷰타입 카드(별도 축 — 블로그엔 없음)를 숨기고 안내 배너를 띄운다.
   값은 hidden `rf_work_kind` 하나(작업오더 프리필·편집 로드가 채우고 저장 payload 가 읽는다).
   ★ 종류 자체를 모달에서 바꾸는 스위치는 두지 않는다 — 종류는 작업오더(인트라넷 첫 선택)가
     정하는 값이라, 발행 단계에서 뒤집으면 준비 행 기준·작업표 열 구성과 어긋난다. */
/** ★ 결정 508 — 「최소 블로그 등급」 선택지는 BLOG_GRADES 한 곳에서 채운다(마크업에 15단계 사본을 두지 않는다 · 한 번만) */
function _rfFillBlogGradeSelect() {
  const sel = document.getElementById("rf_min_blog_grade");
  if (!sel || sel.options.length > 1) return;
  BLOG_GRADES.forEach(g => { const o = document.createElement("option"); o.value = g; o.textContent = g; sel.appendChild(o); });
}
function _rfApplyWorkKindUi() {
  const _kind = document.getElementById("rf_work_kind")?.value || "";
  const isBlog = _kind === "blog";
  const noReviewType = isBlog || _kind === "qna" || _kind === "booking" || _kind === "receipt";   // Q&A체험단(결정 321)·네이버예약리뷰(결정 404)·영수증리뷰(결정 418)도 리뷰타입이 없다
  // 시안 3차: 맨 위 체험단 종류 탭(보기 전용 — 체험단 종류는 리뷰오더에서 정하고 접수 뒤 바꾸지 않는다)
  document.querySelectorAll("#rf_kind_tabs [data-kind]").forEach(t => t.classList.toggle("on", t.dataset.kind === (_kind || "review")));   // 모르는 종류는 아무 탭도 켜지 않는다 — 리뷰로 보이면 안 된다(Q&A 탭은 결정 321 3단계에서 추가)
  // 리뷰타입 UI(두 레이아웃 변형 모두) — 카드형은 .rf-hrow, 행형은 .rf-review-type-row
  document.querySelectorAll("#rf_review_type_btns").forEach(btns => {
    const row = btns.closest(".rf-hrow") || btns.closest(".rf-review-type-row") || btns.closest(".form-row");
    if (row) row.style.display = noReviewType ? "none" : "";
  });
  let note = document.getElementById("rf_blog_note");
  if (isBlog) {
    if (!note) {
      note = document.createElement("div");
      note.id = "rf_blog_note";
      note.style.cssText = "margin:6px 0 10px;padding:9px 12px;background:#FAF5FF;border:1px solid #C4B5FD;border-radius:9px;font-size:.76rem;color:#6D28D9;line-height:1.6";
      note.innerHTML = "📝 <b>블로그체험단 공고</b>입니다 — 블로거가 블로그 주소를 제출하면 관리자가 <b>승인/반려</b>하고, 승인할 때 <b>구매 날짜를 정해</b> 그날 밤 12시까지만 구매를 진행하게 합니다. 리뷰타입은 사용하지 않으며, 작업표에는 블로그URL·포스팅결과URL·포스팅제출일 열이 자동 포함됩니다.";
      const anchor = document.querySelector("#rf_review_type_btns");
      const host = anchor ? (anchor.closest(".rf-card") || anchor.closest(".rf-hrow") || anchor.parentElement) : null;
      if (host && host.parentElement) host.parentElement.insertBefore(note, host);
      else document.getElementById("recruitModalTitle")?.parentElement?.appendChild(note);
    }
    note.style.display = "";
  } else if (note) note.style.display = "none";
  { const _mgRow = document.getElementById("rf_min_blog_grade_row");   // ★ 결정 508 — 「최소 블로그 등급」은 블로그 공고에서만 보인다
    if (_mgRow) { _mgRow.style.display = isBlog ? "" : "none"; if (isBlog) _rfFillBlogGradeSelect(); } }
  { const _bfRow = document.getElementById("rf_blog_fast_bonus_row");   // ★ 결정 512 — 「빠른 포스팅 추가금」 구간표는 블로그 공고에서만 보이고, 이 공고의 리뷰비 칸 이름은 「원고료」다
    if (_bfRow) _bfRow.style.display = isBlog ? "" : "none"; }
  { const _bgRow = document.getElementById("rf_blog_guide_row"); if (_bgRow) _bgRow.style.display = isBlog ? "" : "none"; }   // ★ 결정 522 — 「블로그 가이드」는 블로그 공고에서만 보인다
  { const _fl = document.getElementById("rf_review_fee_label"); if (_fl) _fl.textContent = isBlog ? "원고료" : "리뷰비"; }
  // 결제금액 규칙(2026-12-07) — 배송비 조건·사전 협의 쿠폰은 구매하는 종류(리뷰·블로그)만: Q&A 는 구매하지 않는다(예약·영수증은 아래 _rfApplyBookingUi 가 숨긴다)
  ["rf_shipping_row", "rf_agreed_coupon_row"].forEach(id => { const el = document.getElementById(id); if (el) el.style.display = _kind === "qna" ? "none" : ""; });
  _rfApplyBookingUi(_kind === "booking" || _kind === "receipt", _kind);   // ★ 결정 434: 영수증리뷰도 같은 칸을 숨기고 안내 카드를 보인다
}

/* ═══ 📅 결정 409: 네이버예약리뷰 발행 폼 ═══
   ★ 예약 정보(매장·주소·네이버 예약 주소·돈 방식·날짜별 인원·리뷰 기한)는 **리뷰오더가 정한 값**이다 — 이 폼은 보기 전용 카드로만 보여 준다.
     재료 = 프리필의 booking(서버가 bookingSpecFromWorkOrder 로 정규화한 값 그대로 · 화면 해석 사본 0).
   ★ 상품 리뷰 전용 칸(구매채널·배송유형·배송 조합·회수·필수 배송메세지·주말 포함·유입 방식·상품 추가·상품메인 URL)은 숨긴다 —
     택배·옵션·구매수량 단계·주소·주문번호가 없는 작업이다(결정 404 확정 7). 리뷰타입 숨김은 위 noReviewType 이 한다.
   ★ 값을 지우지는 않는다(저장 payload 가 예약 공고에서 무시·정규화한다) — 종류가 바뀌면 그대로 다시 보인다. */
const _RF_BOOKING_HIDE_IDS = ["rf_channel_btns", "rf_delivery_toggle", "rf_delivery_type", "rf_delivery_mix_row", "rf_delivery_fee_row",
  "rf_recall_row", "rf_required_delivery_memo", "rf_shipping_row", "rf_agreed_coupon_row", "rf_skip_weekends_toggle", "rf_inflow_type_ui", "rf_product_main_url"];
function _rfApplyBookingUi(isBooking, kind) {
  _RF_BOOKING_HIDE_IDS.forEach(id => {
    const el = document.getElementById(id);
    const row = el ? (el.id.endsWith("_row") || el.classList.contains("form-row") ? el : (el.closest(".form-row") || el.closest(".rf-hrow"))) : null;
    if (!row) return;
    if (isBooking) { if (row._rfBkWasHidden === undefined) row._rfBkWasHidden = row.hidden; row.hidden = true; }
    else if (row._rfBkWasHidden !== undefined) { row.hidden = row._rfBkWasHidden; delete row._rfBkWasHidden; }
  });
  const add = document.getElementById("rf_opt_addbtn");
  if (add) { if (isBooking) { add.dataset.rfBk = "1"; add.hidden = true; } else if (add.dataset.rfBk) { delete add.dataset.rfBk; add.hidden = false; } }
  if (isBooking) { const sw = document.getElementById("rf_skip_weekends"); if (sw) sw.checked = false; }   // 날짜는 업체가 정했다 — 주말 신청 차단을 걸지 않는다
  let card = document.getElementById("rf_booking_card");
  if (!isBooking) { if (card) card.hidden = true; return; }
  if (!card) {
    card = document.createElement("div");
    card.id = "rf_booking_card";
    card.className = "rf-booking-card";
    card.style.cssText = "margin:6px 0 12px;padding:12px 14px;background:#F5F9FF;border:1px solid #BFD7FF;border-radius:10px;font-size:.8rem;color:#1F2937;line-height:1.6";
    const tabs = document.getElementById("rf_kind_tabs");
    if (tabs && tabs.parentElement) tabs.insertAdjacentElement("afterend", card);
    else document.getElementById("recruitModalTitle")?.parentElement?.appendChild(card);
  }
  card.hidden = false;
  card.innerHTML = kind === "receipt" ? _rfRenderReceiptCard(window._rfReceiptSpec || null) : _rfRenderBookingCard(window._rfBookingSpec || null);
  if (kind === "receipt") _rcpRender();   // ★ 결정 459 — 영수증 사진 칸(칸이 없는 화면은 아무 일도 안 한다)
}
/** 🧾 결정 434 — 영수증리뷰 안내 카드(보기 전용). 재료 = 프리필의 receipt(서버 receiptSpecForScreen · 영수증 파일 번호 없음). */
function _rfRenderReceiptCard(spec) {
  const e = v => (typeof escHtml === "function" ? escHtml(String(v == null ? "" : v)) : String(v == null ? "" : v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])));
  const head = '<div style="font-weight:700;color:#0F766E;margin-bottom:6px">🧾 영수증리뷰 · 리뷰오더에서 정한 매장 정보 <span style="font-weight:600;color:#64748B">(' + (_rcpEnabled(spec) ? "매장 정보는 보기 전용" : "보기 전용") + ')</span></div>';
  if (!spec) return head + '<div style="color:#B42318">매장 정보를 불러오지 못했습니다 — 리뷰오더의 매장·영수증 사진을 확인해 주세요.</div>';
  const row = (k, v) => `<div style="display:flex;gap:8px"><span style="flex:0 0 64px;color:#64748B">${k}</span><span style="flex:1;min-width:0;word-break:break-all">${v}</span></div>`;
  const url = String(spec.placeUrl || "");
  const link = /^https?:\/\//i.test(url)
    ? `<a href="${e(url)}" target="_blank" rel="noopener" style="color:#0F766E;font-weight:600;text-decoration:underline">네이버 플레이스 열기</a>`
    : '<span style="color:#64748B">플레이스 주소 없음</span>';
  const warn = (Array.isArray(spec.blockers) && spec.blockers.length)
    ? `<div style="margin-top:6px;color:#B42318">⚠ ${spec.blockers.map(e).join(" · ")}</div>` : "";
  return head
    + row("매장", `<b>${e(spec.placeName || "")}</b>`)
    + row("주소", e(spec.placeAddress || "—"))
    + row("플레이스", link)
    + row("돈 방식", "<b>결제 없음</b> — 매장 비용은 업체 부담 · 리뷰어는 리뷰비만 받음")
    + row("영수증", `<b>${Number(spec.total) || 0}장</b> = 모집 ${Number(spec.total) || 0}명 <span style="color:#64748B">(참여하는 순간 한 장씩 자동 배정)</span>`)
    + row("리뷰 기한", spec.reviewDeadlineDays === 0 ? "참여한 날 바로 제출(참여 당일)" : `참여한 날 + ${Number(spec.reviewDeadlineDays) || 3}일`)   // ★ 결정 532 — 명시된 0 = 참여 당일(`|| 3` 은 칸 없음·모름만)
    + _rfScheduleRow(spec, row)   // ★ 결정 485(Q6) — 참여 일정(읽기 전용 달력 · 고치는 입구 없음)
    + warn
    + (_rcpEnabled(spec) ? '<div id="rf_rcp_wrap" class="rcp-wrap"></div>' : "");   // ★ 결정 459 — 영수증 사진 칸(관리자 창 · 서버가 admin_edit 를 내렸을 때만)
}

/* ═══════════════════════════════════════════════════════════════════════════════════
   ★★★ 결정 485(사용자 확정 2026-12-14 Q6) — 영수증리뷰 **참여 일정 · 읽기 전용 달력**(관리자 공고 창).
   · 재료 = 서버가 준 receiptSpec.schedule([{date,count}]) · schedule_today(서버 한국 오늘) · schedule_taken({날짜:참여 수} — 오늘·지난 날만). 이 화면은 날짜·참여 수를 **새로 세지 않는다**(판정 사본 0).
   · ★ 고치는 입구가 없다 — 칸에 입력·단추·링크 0(div 만). 일정은 인트라넷 리뷰오더에서만 고친다(리뷰웹 어느 길로도 못 고침). 일정이 없으면(옛 오더·종전 동작) 칸 자체를 그리지 않는다.
   · 모양 = 시안 ⑥(사용자 「좋다」 확정): 일정 날 = 파란 칸 + 「N건」 · 오늘 = 파란 동그라미 숫자 + 「참여/한도」 · 지난 날 = 회색 + 자물쇠 + 「참여/한도」. 한 달 단위로 쌓아 보인다(월 이동 없음 — 읽기 전용이라 한눈에).
   · 결정 538(2026-12-28) — 못 채운 건수를 이어받는 날(schedule_carry) = 옅은 파랑 칸, 총 건수·남은 건수(schedule_total·schedule_left)도 서버 값 그대로. 칸이 없으면(끔·옛 서버·참여 수를 못 읽음) 종전 모양.
   ═══════════════════════════════════════════════════════════════════════════════════ */
function _rfSchedCss() {
  if (document.getElementById("rfSchedCss")) return;
  const st = document.createElement("style");
  st.id = "rfSchedCss";
  st.textContent = ".rsc{display:grid;gap:6px;max-width:420px;padding:8px;border:.5px solid #e5e7eb;border-radius:10px;background:#f7f8fa;font-size:13px;color:#1c1c1e}"
    + ".rsc-m{font-weight:600;font-size:13px}.rsc-g{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:2px;min-width:0}"
    + ".rsc-dow{text-align:center;font-size:11px;line-height:18px;color:#6b7280}.rsc-dow.s{color:#d92d20}.rsc-dow.t{color:#0066cc}"
    + ".rsc-b{height:38px}.rsc-c{position:relative;height:38px;min-width:0;border-radius:7px;background:#fff;box-shadow:0 0 0 .5px #d1d5db;display:flex;flex-direction:column;align-items:center;justify-content:center;font-variant-numeric:tabular-nums}"
    + ".rsc-c .n{display:grid;place-items:center;min-width:16px;height:16px;border-radius:8px;font-size:12px;line-height:16px;padding:0 2px}"
    + ".rsc-c .k{font-size:11px;font-weight:600;line-height:13px;white-space:nowrap}"
    + ".rsc-c.on{background:#007aff;color:#fff;box-shadow:0 1px 2px rgba(0,60,140,.35)}"
    + ".rsc-c.today .n{box-shadow:inset 0 0 0 1.5px #007aff;color:#0066cc;font-weight:600}.rsc-c.on.today .n{box-shadow:inset 0 0 0 1.5px rgba(255,255,255,.9);color:#fff}"
    + ".rsc-c.past{background:transparent;box-shadow:none;color:#6a6a6f}.rsc-c.past.on{background:#e8e8ed;color:#4b5563}"
    + ".rsc-c.carry{background:#eaf3ff;color:#0066cc;box-shadow:inset 0 0 0 1px #80bdff}.rsc-c.carry.past{background:#e8e8ed;color:#4b5563;box-shadow:none}.rsc-c.past.short .k{color:#ad2d00}"
    + ".rsc-c .lk{position:absolute;right:3px;top:3px;width:9px;height:9px;color:#6b7280}"
    + ".rsc-sum{font-size:13px;font-weight:600;font-variant-numeric:tabular-nums}.rsc-sum .t{color:#0066cc}"
    + ".rsc-note{margin:0;font-size:11px;line-height:1.45;color:#6b7280}.rsc-note b{color:#1c1c1e}"
    + "@media(max-width:480px){.rsc-c,.rsc-b{height:36px}}";
  document.head.appendChild(st);
}
function _rfScheduleRow(spec, row) {
  const list = spec && Array.isArray(spec.schedule) ? spec.schedule.filter(x => x && /^\d{4}-\d{2}-\d{2}$/.test(String(x.date)) && Number(x.count) > 0) : [];
  if (!list.length) return "";   // 일정 없음 = 종전 동작(칸을 그리지 않는다) · 옛 서버(칸 없음)도 같다
  _rfSchedCss();
  const today = /^\d{4}-\d{2}-\d{2}$/.test(String(spec.schedule_today || "")) ? String(spec.schedule_today) : "";
  const taken = spec.schedule_taken && typeof spec.schedule_taken === "object" ? spec.schedule_taken : null;   // null = 참여 수를 모름(건수만 보인다)
  const cnt = {}; list.forEach(x => { cnt[x.date] = Number(x.count); });
  const carry = taken && Array.isArray(spec.schedule_carry) ? spec.schedule_carry.filter(x => x && /^\d{4}-\d{2}-\d{2}$/.test(String(x.date)) && Number(x.count) > 0 && !cnt[x.date]) : null;   // null = 서버가 이어받기를 알려 주지 않음
  const ext = {}; (carry || []).forEach(x => { ext[x.date] = x; });
  const months = [...new Set(list.concat(carry || []).map(x => x.date.slice(0, 7)))].slice(0, 6);
  const more = list.filter(x => !months.includes(x.date.slice(0, 7)));
  const lock = '<svg class="lk" viewBox="0 0 12 12" aria-hidden="true"><rect x="2" y="5.2" width="8" height="5.6" rx="1.4" fill="currentColor"/><path d="M4 5.2V3.8a2 2 0 0 1 4 0v1.4" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>';
  const dow = ["일", "월", "화", "수", "목", "금", "토"];
  let cal = "";
  months.forEach(ym => {
    const [yy, mm] = ym.split("-").map(Number);
    const first = new Date(Date.UTC(yy, mm - 1, 1)).getUTCDay(), days = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
    let g = dow.map((d, i) => `<div class="rsc-dow${i === 0 ? " s" : i === 6 ? " t" : ""}">${d}</div>`).join("");
    for (let i = 0; i < first; i++) g += '<div class="rsc-b"></div>';
    for (let d = 1; d <= days; d++) {
      const ymd = `${ym}-${String(d).padStart(2, "0")}`, c = cnt[ymd];
      const past = !!today && ymd < today, isToday = !!today && ymd === today;
      const tk = taken && (past || isToday) && c ? (Number(taken[ymd]) || 0) : null;
      const e = ext[ymd];
      const k = c ? (tk !== null ? `${tk}/${c}` : `${c}건`) : e ? (past || isToday ? `${Number(e.taken) || 0}/${Number(e.count)}` : `+${Number(e.count)}건`) : "";
      g += `<div class="rsc-c${c ? " on" : ""}${past ? " past" : ""}${isToday ? " today" : ""}${e ? " carry" : ""}${past && tk !== null && tk < c ? " short" : ""}" title="${e ? `${yy}년 ${mm}월 ${d}일 · 모자란 건수를 자동으로 이어받는 날 · ${Number(e.count)}건` : c ? `${yy}년 ${mm}월 ${d}일 · 그날 ${c}건까지${tk !== null ? ` · 참여 ${tk}건` : ""}` : ""}"><span class="n">${d}</span>${k ? `<span class="k">${k}</span>` : ""}${past && c ? lock : ""}</div>`;
    }
    cal += `<div class="rsc-m">${yy}년 ${mm}월</div><div class="rsc-g">${g}</div>`;
  });
  const total = list.reduce((a, x) => a + Number(x.count), 0);
  const todayCap = today && cnt[today] ? cnt[today] : 0;
  const sum = (carry && Number.isFinite(Number(spec.schedule_total)) ? `총 ${Number(spec.schedule_total)}건 · 남은 ${Number(spec.schedule_left) || 0}건` : `합계 ${total}건 · ${list.length}일`) + (todayCap && taken ? ` <span class="t">· 오늘 참여 ${Number(taken[today]) || 0} / ${todayCap}</span>` : "");
  const tail = more.length ? `<div class="rsc-note">이 밖의 일정 ${more.length}일: ${more.map(x => `${x.date.slice(5).replace("-", "/")} ${x.count}건`).join(" · ")}</div>` : "";
  const html = `<div class="rsc" role="group" aria-label="참여 일정 (보기만)">${cal}<div class="rsc-sum">${sum}</div>${tail}`
    + '<p class="rsc-note"><b>일정은 인트라넷 리뷰오더에서 고쳐 주세요</b> · 보기만 · 건수가 차면 그날은 닫혀요.' + (carry ? ' 못 채운 건수는 마지막 날 다음 날부터 자동으로 이어받아요(주말 포함).' : '') + '</p></div>';
  // ★ 결정 544 — 이름 옆 [?] = 이어받기 설명 그림(서버가 이어받기를 알려 준 때만 · 그림 여는 곳은 공고 카드와 같은 CampCards.showHelp)
  const help = carry && typeof window !== "undefined" && window.CampCards && typeof window.CampCards.showHelp === "function" ? '<br><button type="button" class="ghelp" title="그림으로 설명 보기" aria-label="참여 일정 설명 보기" onclick="CampCards.showHelp(\'receiptCarry\')">?</button>' : "";
  return row("참여 일정" + help, html);
}

/* ═══════════════════════════════════════════════════════════════════════════════════
   ★★★ 결정 459 — 관리자 공고 수정 창의 영수증 사진 칸(붙이기·빼기·보기) + 따로 [영수증 반영]
   · 모양 = 기존 사진 칸(_igRender 의 .ig-thumb · .ig-n · .ig-x · .ig-add 클래스 그대로) — 다만 끌어서 순서 바꾸기 없음(영수증 번호 고정).
   · ★★ 올리기는 **비공개 통로(`/api/order/receipt-review-image` · 워크데스크는 그 프록시 `/api/trackb/receipt-review-image`) 만** — 공개 안내 사진 통로(guide-image · _igUpload)를 부르지 않는다(결정 420 · 완화 금지).
   · 보기 = 번호로 가리키는 읽기 입구(`/api/campaign/admin/:id/receipt-image?no=N`) → 헤더 인증 fetch → blob 주소(공개 주소·파일 번호 0). 닫으면 revoke.
   · 반영 = 창의 큰 [저장]과 **따로**(되돌릴 수 없는 일이라 전부-아니면-전무 한 번에). 서버 판정(`receiptSpec.admin_edit`)이 닫혀 있으면 칸은 보이되 잠긴다 — 판정 사본 없음.
   · 반영 직후 총원 입력칸·상품 표의 인원·기준 버전을 새로 맞춘다(안 맞추면 이어지는 큰 저장이 옛 총원을 보내 막다른 길).
   · 응답은 `res.ok && j.ok === true` 일 때만 성공(이 API 의 오류 처리기는 200 + {error} 를 줄 수 있다).
   ═══════════════════════════════════════════════════════════════════════════════════ */
const _RCP_MAX_BATCH = 50;            // 한 번에 고르는 장수
const _RCP_MAX_MB = 9.5;              // 한 장 최대 용량(서버 본문 한도 15MB ÷ base64 4/3)
const _RCP_MAX_SIDE = 2400;           // 긴 변 상한(인트라넷과 같은 값)
const _RCP_MAX_PENDING = 100;         // 한 번 반영에 붙일 수 있는 최대 장수(서버와 같은 값)
let _rcpWin = 0;                      // ★ 결정 459(Codex P2) — 창의 세대 번호: 공고 수정 창을 열거나 닫을 때마다 올라간다. 늦게 끝난 요청이 「이 창의 것인지」 가르는 기준.
let _rcp = null;                      // { spec, items, adds:[], rm:Set, urls:Map, hashes:Set, busy, applying, msg, kind }
function _rcpEnabled(spec) {
  // 서버가 admin_edit(열림 판정)를 내린 영수증 공고 수정 창에서만(옛 서버·영수증 아님 = 칸 없음). 두 호스트 모두 — 워크데스크 모달은 /api/trackb/campaigns, 관리자 경로는 /api/campaign/admin.
  return !!(spec && spec.admin_edit && typeof spec.admin_edit === "object" && _recruitEditId);
}
/** 올리기 입구 — 워크데스크(인트라넷 SSO 토큰)는 /api/order 에 직접 못 와서 Track B 프록시를 쓴다. 둘 다 같은 비공개 올리기 핸들러(결정 420) — 공개 안내 사진 통로가 아니다. */
function _rcpUploadUrl() { return API_BASE_URL + (/\/api\/trackb\//.test(_campApi("")) ? "/api/trackb/receipt-review-image" : "/api/order/receipt-review-image"); }
function _rcpReset() {
  if (_rcp) { _rcp.urls.forEach(u => { try { URL.revokeObjectURL(u); } catch (_) {} }); _rcp.adds.forEach(a => { if (a.src) { try { URL.revokeObjectURL(a.src); } catch (_) {} } }); if (_rcp.io) { try { _rcp.io.disconnect(); } catch (_) {} } }
  _rcp = null;
}
/** 창을 열거나 닫을 때 — 영수증 칸 상태를 비우고 세대 번호를 올린다(열 때·닫을 때 둘 다 같은 함수). */
function _rcpWindowReset() { _rcpWin++; _rcpReset(); }
function _rcpState() {
  const spec = window._rfReceiptSpec;
  if (!_rcp || _rcp.spec !== spec) {
    _rcpReset();
    _rcp = { spec, items: Array.isArray(spec && spec.items) ? spec.items.map(x => ({ no: Number(x.no), taken: x.taken === true })) : null,
      adds: [], rm: new Set(), urls: new Map(), loading: new Set(), queue: [], active: 0, hashes: new Set(), applying: false, msg: "", kind: "", seq: 0, io: null };
  }
  return _rcp;
}
function _rcpEditOk(st) { return !!(st.spec && st.spec.admin_edit && st.spec.admin_edit.ok === true && st.items); }
function _rcpPending(st = _rcpState()) { return st.rm.size > 0 || st.adds.some(a => a.state === "ok"); }
function _rcpSay(msg, kind) { const st = _rcpState(); st.msg = msg || ""; st.kind = kind || ""; const el = document.getElementById("rf_rcp_msg"); if (el) { el.textContent = st.msg; el.className = "ig-msg " + st.kind; } }
function _rcpTotals(st) {
  const cur = st.items ? st.items.length : 0, add = st.adds.filter(a => a.state === "ok").length, rm = st.rm.size;
  return { cur, add, rm, next: cur + add - rm };
}
function _rcpRender() {
  const wrap = document.getElementById("rf_rcp_wrap");
  if (!wrap) return;
  const spec = window._rfReceiptSpec;
  if (!_rcpEnabled(spec)) { wrap.innerHTML = ""; return; }
  const st = _rcpState();
  const e = v => escHtml(String(v == null ? "" : v));
  const ok = _rcpEditOk(st);
  const t = _rcpTotals(st);
  let h = '<div class="rcp-h"><b>🧾 영수증 사진</b> <span class="rcp-sub">' + (st.items ? (t.cur + "장" + (t.add || t.rm ? " → " + t.next + "장" : "")) : "") + '</span></div>';
  if (!st.items) {
    h += '<div class="rcp-note bad">영수증 사진 상태를 확인하지 못했어요 — 창을 닫고 다시 열어 주세요. (확인 전에는 붙이기·빼기를 잠가 둡니다)</div>';
  } else {
    if (!ok) h += '<div class="rcp-note">' + e((spec.admin_edit && spec.admin_edit.message) || "지금은 이 화면에서 영수증을 바꿀 수 없어요.") + '</div>';
    h += '<div class="rcp-grid" id="rf_rcp_grid">';
    st.items.forEach(it => {
      const gone = st.rm.has(it.no);
      h += '<div class="ig-thumb rcp-thumb' + (gone ? " rcp-rm" : "") + (it.taken ? " rcp-taken" : "") + '" data-rcpno="' + it.no + '" title="클릭하면 크게 보기">'
        + '<img alt="" data-rcpimg="' + it.no + '"' + (st.urls.get(it.no) ? ' src="' + e(st.urls.get(it.no)) + '"' : "") + '>'
        + '<span class="ig-n">' + it.no + '</span>'
        + (it.taken ? '<span class="rcp-chip">리뷰어에게 감</span>' : "")
        + (gone ? '<span class="rcp-chip rcp-chip-rm">뺄 예정</span>' : "")
        + (ok && !it.taken ? '<span class="ig-x" data-rcpx="' + it.no + '" title="' + (gone ? "빼기 취소" : "이 영수증 빼기") + '">' + (gone ? "↩" : "✕") + '</span>' : "")
        + '</div>';
    });
    st.adds.forEach(a => {
      if (a.state === "rej") return;                 // ★ 결정 501 — 글자 인식이 어려워 서버가 올리지 않은 사진은 격자에 넣지 않고 아래 「올리지 못한 사진」 목록에 이유와 함께 보인다
      h += '<div class="ig-thumb rcp-thumb rcp-new' + (a.state === "up" ? " up" : a.state === "bad" ? " bad" : "") + '" data-rcpnew="' + a.key + '" title="' + (a.state === "bad" ? "올리지 못했어요 — 클릭하면 다시 올려요" : "새로 붙일 사진") + '">'
        + '<img alt="" src="' + e(a.src) + '"' + (a.rotated ? ' style="transform:rotate(' + a.rotated + 'deg)"' : "") + '><span class="rcp-chip rcp-chip-new">새 사진</span>'
        + (a.rotated ? '<span class="rcp-chip rcp-chip-rot" title="옆으로 누워(또는 거꾸로) 찍힌 영수증이라 서버가 세워서 올렸어요 — 리뷰어는 세워진 사진을 받아요">자동으로 세웠어요</span>' : "")
        + (a.unchecked ? '<span class="rcp-chip rcp-chip-unk" title="글자 인식 검수를 하지 못했어요 — 사진은 올라갔어요(직접 확인해 주세요)">확인 못 함</span>' : "")
        + '<span class="ig-x" data-rcpnewx="' + a.key + '" title="이 사진 빼기">✕</span></div>';
    });
    if (ok) h += '<button type="button" class="ig-add" data-rcpadd="1" title="영수증 사진 추가"><span class="plus">＋</span><span>추가</span></button>';
    h += '</div>';
    h += '<input type="file" id="rf_rcp_file" class="ig-file" accept="image/*" multiple hidden>';
    h += '<div class="ig-msg ' + e(st.kind) + '" id="rf_rcp_msg">' + e(st.msg) + '</div>';
    /* ★★ 결정 501 — 올리기 입구가 「네이버 글자 인식으로 못 읽는 사진」이라며 돌려보낸 사진: 썸네일 + 사진마다 이유(서버 문장 그대로) + ✕ 로 지우기. 다시 올리기 버튼은 두지 않는다(같은 사진은 같은 답) */
    const rejs = st.adds.filter(a => a.state === "rej");
    if (rejs.length) {
      h += '<div class="rcp-rejects" role="alert"><div class="rcp-rej-h">올리지 못한 사진 ' + rejs.length + '장 — 영수증에 들어가지 않았어요</div>'
        + rejs.map(a => '<div class="rcp-rej" data-rcprej="' + a.key + '"><img alt="" src="' + e(a.src) + '"><div class="rcp-rej-t"><i>' + e(a.name) + '</i><span>' + e(a.reason) + '</span></div>'
          + '<button type="button" class="rcp-rej-x" data-rcprejx="' + a.key + '" title="이 사진 지우기" aria-label="이 사진 지우기">✕</button></div>').join('') + '</div>';
    }
    if (ok) {
      const busyUp = st.adds.some(a => a.state === "up");
      const can = _rcpPending(st) && !busyUp && !st.applying;
      h += '<div class="rcp-actions"><button type="button" class="rcp-apply" data-rcpapply="1"' + (can ? "" : " disabled") + '>'
        + (st.applying ? "반영하는 중…" : "영수증 반영" + (_rcpPending(st) ? " (" + (t.add ? "+" + t.add : "") + (t.add && t.rm ? " " : "") + (t.rm ? "−" + t.rm : "") + ")" : "")) + '</button>'
        + '<span class="rcp-help">창의 [저장]과 따로예요 — 사진은 여기서 [영수증 반영]을 눌러야 들어가고, 한 번 뺀 사진은 다시 붙일 수 없어요.</span></div>';
    }
  }
  wrap.innerHTML = h;
  _rcpBind();
  _rcpObserve();
}
function _rcpBind() {
  const card = document.getElementById("rf_booking_card");
  if (!card || card.dataset.rcpBound === "1") return;
  card.dataset.rcpBound = "1";
  card.addEventListener("click", ev => {
    const wrap = ev.target.closest && ev.target.closest("#rf_rcp_wrap"); if (!wrap) return;
    const st = _rcpState();
    const x = ev.target.closest("[data-rcpx]");
    if (x) { ev.stopPropagation(); _rcpToggleRemove(Number(x.getAttribute("data-rcpx"))); return; }
    const rx = ev.target.closest("[data-rcprejx]");
    if (rx) { ev.stopPropagation(); _rcpDropNew(Number(rx.getAttribute("data-rcprejx"))); return; }
    const nx = ev.target.closest("[data-rcpnewx]");
    if (nx) { ev.stopPropagation(); _rcpDropNew(Number(nx.getAttribute("data-rcpnewx"))); return; }
    if (ev.target.closest("[data-rcpadd]")) { document.getElementById("rf_rcp_file")?.click(); return; }
    if (ev.target.closest("[data-rcpapply]")) { _rcpApply(); return; }
    const nw = ev.target.closest("[data-rcpnew]");
    if (nw) { const a = st.adds.find(q => q.key === Number(nw.getAttribute("data-rcpnew"))); if (a && a.state === "bad") _rcpUploadOne(a, st); return; }
    const th = ev.target.closest("[data-rcpno]");
    if (th) _rcpLightbox(Number(th.getAttribute("data-rcpno")));
  });
  card.addEventListener("change", ev => {
    const inp = ev.target.closest && ev.target.closest("#rf_rcp_file"); if (!inp) return;
    const files = [...(inp.files || [])]; inp.value = "";
    _rcpPick(files);
  });
}
function _rcpToggleRemove(no) {
  const st = _rcpState();
  if (st.applying) return;
  const it = st.items && st.items.find(q => q.no === no);
  if (!it || it.taken) return;
  if (st.rm.has(no)) st.rm.delete(no);
  else {
    if (_rcpTotals(st).next <= 1) { _rcpSay("영수증은 한 장은 남아 있어야 해요.", "warn"); return; }
    st.rm.add(no);
  }
  _rcpSay(""); _rcpRender();
}
function _rcpDropNew(key) {
  const st = _rcpState(); if (st.applying) return;
  const i = st.adds.findIndex(a => a.key === key); if (i < 0) return;
  const a = st.adds[i]; if (a.src) { try { URL.revokeObjectURL(a.src); } catch (_) {} }
  if (a.hash) st.hashes.delete(a.hash);
  st.adds.splice(i, 1); _rcpRender();
}
/** 같은 사진 걸러내기 — 바이트 지문(SHA-256 · 이 화면 안에서만). 지문을 못 만들면(보안 연결 아님) 이름·크기·수정시각. */
async function _rcpHash(file) {
  try {
    if (window.crypto && crypto.subtle && file.arrayBuffer) {
      const buf = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
      return "h:" + [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
    }
  } catch (_) { /* 아래 대체 */ }
  return "f:" + [file.name, file.size, file.lastModified].join("|");
}
/** 긴 변 2,400px · JPEG 0.85 로 줄인다(영수증 글자가 읽히는 크기). 못 줄이는 형식(브라우저가 못 읽는 사진)은 원본 그대로 — 용량 한도는 아래에서 다시 본다. */
async function _rcpShrink(file) {
  try {
    if (!window.createImageBitmap) return file;
    const bmp = await createImageBitmap(file);
    const side = Math.max(bmp.width, bmp.height);
    if (side <= _RCP_MAX_SIDE && file.size <= 4 * 1024 * 1024) { try { bmp.close(); } catch (_) {} return file; }
    const k = Math.min(1, _RCP_MAX_SIDE / side);
    const cv = document.createElement("canvas"); cv.width = Math.max(1, Math.round(bmp.width * k)); cv.height = Math.max(1, Math.round(bmp.height * k));
    cv.getContext("2d").drawImage(bmp, 0, 0, cv.width, cv.height);
    try { bmp.close(); } catch (_) {}
    const blob = await new Promise(res => cv.toBlob(res, "image/jpeg", 0.85));
    return blob && blob.size < file.size ? new File([blob], (file.name || "receipt").replace(/\.[^.]+$/, "") + ".jpg", { type: "image/jpeg" }) : file;
  } catch (_) { return file; }
}
async function _rcpPick(files) {
  const st = _rcpState();
  if (st.applying || !_rcpEditOk(st)) return;
  let list = files.filter(f => /^image\//.test(f.type || ""));
  if (list.length < files.length) _rcpSay("사진 파일만 넣을 수 있어요.", "warn");
  if (list.length > _RCP_MAX_BATCH) { _rcpSay("한 번에 " + _RCP_MAX_BATCH + "장까지 넣을 수 있어요 — 앞의 " + _RCP_MAX_BATCH + "장만 넣었어요.", "warn"); list = list.slice(0, _RCP_MAX_BATCH); }
  const room = _RCP_MAX_PENDING - st.adds.length;
  if (list.length > room) { _rcpSay("한 번에 붙일 수 있는 영수증은 " + _RCP_MAX_PENDING + "장까지예요 — 먼저 [영수증 반영]을 눌러 주세요.", "warn"); list = list.slice(0, Math.max(0, room)); }
  let dup = 0, big = 0;
  const fresh = [];
  for (const f of list) {
    const hash = await _rcpHash(f);
    if (_rcp !== st) return;                      // ★ 창이 바뀜 — 옛 창의 일은 여기서 끝(새 창 화면·안내를 건드리지 않는다)
    if (st.hashes.has(hash)) { dup++; continue; }
    const oldRej = st.adds.findIndex(q => q.hash === hash && q.state === "rej");   // ★ 결정 501 — 거절된 사진을 다시 고르면 지난 거절 줄은 지우고 새로 올린다(서버는 같은 사진이면 바로 같은 답)
    if (oldRej >= 0) { const g = st.adds.splice(oldRej, 1)[0]; if (g.src) { try { URL.revokeObjectURL(g.src); } catch (_) {} } }
    st.hashes.add(hash);
    const small = await _rcpShrink(f);
    if (_rcp !== st) return;
    if (small.size > _RCP_MAX_MB * 1024 * 1024) { big++; st.hashes.delete(hash); continue; }
    const a = { key: ++st.seq, state: "up", file: small, hash, src: URL.createObjectURL(small), fileId: "", name: f.name || "receipt" };
    st.adds.push(a); fresh.push(a);
  }
  if (dup) _rcpSay("같은 사진 " + dup + "장은 건너뛰었어요." + (big ? " 너무 큰 사진 " + big + "장은 못 넣었어요(" + _RCP_MAX_MB + "MB 이하)." : ""), "warn");
  else if (big) _rcpSay("너무 큰 사진 " + big + "장은 못 넣었어요(" + _RCP_MAX_MB + "MB 이하).", "bad");
  else if (fresh.length) _rcpSay("사진을 올리는 중… 끝나면 [영수증 반영]을 눌러 주세요.", "warn");
  _rcpRender();
  // 동시 3장 — 장별로 실패하면 그 장만 [다시]
  let next = 0;
  const worker = async () => { while (next < fresh.length && _rcp === st) { const a = fresh[next++]; await _rcpUploadOne(a, st); } };
  await Promise.all([worker(), worker(), worker()]);
  if (_rcp !== st) return;                        // ★ 올리는 사이 창이 바뀜 — 안내·그리기 없음
  const bad = st.adds.filter(a => a.state === "bad").length;
  const rejN = fresh.filter(a => a.state === "rej").length, unkN = fresh.filter(a => a.state === "ok" && a.unchecked).length, rotN = fresh.filter(a => a.state === "ok" && a.rotated).length;   // ★ 결정 501 — 글자 인식 검수 결과(거절 · 확인 못 함)
  if (!rejN && !unkN && rotN) _rcpSay((bad ? bad + "장을 올리지 못했어요 — 그 사진을 눌러 다시 올리거나 ✕로 빼 주세요. " : "") + "옆으로 누운 사진 " + rotN + "장은 자동으로 세웠어요 — 사진을 올렸어요, [영수증 반영]을 눌러야 들어가요.", bad ? "bad" : "ok");
  else if (!rejN && !unkN) _rcpSay(bad ? bad + "장을 올리지 못했어요 — 그 사진을 눌러 다시 올리거나 ✕로 빼 주세요." : (fresh.length ? "사진을 올렸어요 — [영수증 반영]을 눌러야 들어가요." : st.msg), bad ? "bad" : "ok");
  else _rcpSay([rejN ? "글자 인식이 어려운 사진 " + rejN + "장은 올리지 않았어요 — 아래 이유를 보고 다시 찍어 주세요." : "", bad ? bad + "장을 올리지 못했어요 — 그 사진을 눌러 다시 올리거나 ✕로 빼 주세요." : "",
    unkN ? "글자 인식 검수를 하지 못한 사진 " + unkN + "장이 있어요 — 올라갔지만 직접 확인해 주세요." : "", rotN ? "옆으로 누운 사진 " + rotN + "장은 자동으로 세웠어요." : "", fresh.length - rejN ? "나머지는 올렸어요 — [영수증 반영]을 눌러야 들어가요." : ""].filter(Boolean).join(" "), (rejN || bad) ? "bad" : "warn");
  _rcpRender();
}
/** ★ 비공개 통로로만 올린다(결정 420). 성공 판정 = res.ok && j.ok === true && j.id. */
async function _rcpUploadOne(a, st) {
  a.state = "up"; if (_rcp === st) _rcpRender();
  try {
    const dataUrl = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = rej; r.readAsDataURL(a.file); });
    const resp = await fetch(_rcpUploadUrl(), {
      method: "POST", headers: { "Content-Type": "application/json", ..._getAuthHeaders() },
      body: JSON.stringify({ imageBase64: dataUrl.split(",")[1], mimeType: a.file.type || "image/jpeg", fileName: "admin_" + Date.now() + "_" + a.key }),
    });
    const j = await resp.json().catch(() => ({}));
    if (resp.status === 422 && j && j.code === "receipt_unreadable") {
      /* ★★ 결정 501 — 서버가 「네이버 글자 인식으로 못 읽는 사진」이라며 올리지 않았다(이유 = 서버 문장). 파일 번호가 없고 다시 올려도 같은 답이라 [다시 올리기] 대신 이유를 보인다. */
      a.state = "rej"; a.unchecked = false; a.rotated = 0; a.reason = String(j.error || "글자를 읽을 수 없는 사진이에요 — 영수증만 크게 다시 찍어 주세요"); a.fileId = "";
      if (a.hash) st.hashes.delete(a.hash);
    } else {
      if (!resp.ok || j.ok !== true || !j.id || typeof j.id !== "string") throw new Error(j.error || "업로드 실패");
      a.fileId = j.id; a.state = "ok"; a.unchecked = !!(j.ocr && j.ocr.status === "unchecked");
      a.rotated = j.ocr && [90, 180, 270].includes(Number(j.ocr.rotated)) ? Number(j.ocr.rotated) : 0;   // ★ 결정 501 — 서버가 옆으로 누운 영수증을 세워서 올렸다(썸네일도 같은 각도로 돌려 보인다 · 옛 서버는 값이 없어 0)
    }
  } catch (_) { a.state = "bad"; }
  if (_rcp === st) _rcpRender();                  // 옛 창의 올리기가 새 창 화면을 다시 그리지 않는다
}
/** 썸네일 — 보일 때만 읽는다(동시 4장 · 헤더 인증 fetch → blob 주소). 파일 번호는 주소에 없다(번호로 가리킨다). */
function _rcpObserve() {
  const st = _rcpState();
  const imgs = [...document.querySelectorAll("#rf_rcp_grid img[data-rcpimg]")].filter(im => !im.getAttribute("src"));
  if (!imgs.length) return;
  if (st.spec && st.spec.admin_edit && st.spec.admin_edit.reason === "role") return;   // 직원은 썸네일 입구(관리자 전용)를 못 연다 — 번호·표시만
  const want = no => { if (!st.urls.has(no) && !st.loading.has(no)) { st.loading.add(no); st.queue.push(no); _rcpPump(); } };
  if (typeof IntersectionObserver !== "function") { imgs.slice(0, 60).forEach(im => want(Number(im.getAttribute("data-rcpimg")))); return; }
  if (st.io) { try { st.io.disconnect(); } catch (_) {} }
  st.io = new IntersectionObserver(es => es.forEach(en => { if (en.isIntersecting) { want(Number(en.target.getAttribute("data-rcpimg"))); st.io.unobserve(en.target); } }), { rootMargin: "120px" });
  imgs.forEach(im => st.io.observe(im));
}
function _rcpPump() {
  const st = _rcpState();
  while (st.active < 4 && st.queue.length) {
    const no = st.queue.shift(); st.active++;
    (async () => {
      try {
        const r = await fetch(_campApi("/" + encodeURIComponent(_recruitEditId) + "/receipt-image?no=" + no), { headers: { ..._getAuthHeaders() } });
        if (r.ok && /^image\//.test(r.headers.get("content-type") || "")) {
          const url = URL.createObjectURL(await r.blob());
          if (_rcp === st) { st.urls.set(no, url); document.querySelectorAll('#rf_rcp_grid img[data-rcpimg="' + no + '"]').forEach(im => { im.src = url; }); } else URL.revokeObjectURL(url);
        }
      } catch (_) { /* 못 읽음 = 빈 칸(사진 번호만 보인다) */ }
      st.loading.delete(no); st.active--; _rcpPump();
    })();
  }
}
function _rcpLightbox(no) {
  const st = _rcpState();
  const list = (st.items || []).filter(it => st.urls.has(it.no)).map(it => ({ no: it.no, src: st.urls.get(it.no) }));
  const i = list.findIndex(q => q.no === no);
  if (i < 0) return;
  _igLbList = list; _igLbField = "__receipt"; _igLbIdx = i;
  const el = _igLightboxEl(); el.classList.add("on");
  _igLbOpener = (document.activeElement && document.activeElement !== document.body) ? document.activeElement : null;
  try { el.focus({ preventScroll: true }); } catch (_) { try { el.focus(); } catch (_) {} }
  _igLbPaint();
}
/** 큰 [저장] 앞 안전장치 — 반영 중이면 막고, 아직 안 누른 변경이 있으면 한 번 묻는다. false = 저장하지 않는다. */
function _rcpSaveGuard() {
  if (!_rcp || !_rcpEnabled(window._rfReceiptSpec)) return true;
  if (_rcp.applying) { alert("영수증을 반영하는 중이에요 — 끝난 뒤에 저장해 주세요."); return false; }
  if (_rcpPending(_rcp)) return confirm("영수증 사진 변경이 아직 반영되지 않았어요(창의 [저장]과 따로예요). 영수증은 반영하지 않고 이 창만 저장할까요?");
  return true;
}
function _rcpLockSave(on) { ["recruitSaveBtn", "recruitSaveBtnInline"].forEach(id => { const b = document.getElementById(id); if (b) { if (on) { b.dataset.rcpLock = "1"; b.disabled = true; } else if (b.dataset.rcpLock) { delete b.dataset.rcpLock; b.disabled = false; } } }); }
/** 반영 직후 — 총원 입력칸·상품 표의 인원·「불러온 값」·기준 버전을 새 값으로(이어지는 큰 저장이 옛 총원을 보내 막히지 않게). */
function _rcpRefreshCounts(oldTotal, newTotal, syncVersion) {
  if (Number(syncVersion) > 0) window._rfBidirBase = Number(syncVersion);
  const rows = [...document.querySelectorAll("#rf_opt_rows .rf-opt-row")].filter(r => r.dataset.status !== "closed");
  const head = rows[0];
  if (head) {
    const rt = head.querySelector(".rf-opt-rt"), dl = head.querySelector(".rf-opt-dl");
    if (rt) rt.value = String(newTotal);
    if (dl && Number(dl.value) === Number(oldTotal)) dl.value = String(newTotal);
  }
  try { if (typeof _syncPreviewFromOptRows === "function") _syncPreviewFromOptRows(); } catch (_) { /* 아래 직접 맞춤 */ }
  const rtIn = document.getElementById("rf_recruit_total"); if (rtIn) rtIn.value = String(newTotal);
  const dlIn = document.getElementById("rf_daily_limit"); if (dlIn && Number(dlIn.value) === Number(oldTotal)) dlIn.value = String(newTotal);
  const L = window._recruitEditLoaded;
  if (L) { if (Number(L.recruit_total) === Number(oldTotal)) L.recruit_total = newTotal; if (Number(L.daily_limit) === Number(oldTotal)) L.daily_limit = newTotal; }
  const LO = window._recruitEditLoadedOpts;
  if (Array.isArray(LO) && LO[0]) { const o = LO[0]; if (Number(o.recruitTotal ?? o.recruit_total) === Number(oldTotal)) { if ("recruitTotal" in o) o.recruitTotal = newTotal; if ("recruit_total" in o) o.recruit_total = newTotal; } if (Number(o.dailyLimit ?? o.daily_limit) === Number(oldTotal)) { if ("dailyLimit" in o) o.dailyLimit = newTotal; if ("daily_limit" in o) o.daily_limit = newTotal; } }
}
async function _rcpApply() {
  const st = _rcpState();
  if (st.applying || !_rcpEditOk(st) || !_rcpPending(st)) return;
  if (st.adds.some(a => a.state === "up")) { _rcpSay("아직 올리는 중인 사진이 있어요 — 끝난 뒤에 눌러 주세요.", "warn"); return; }
  const t = _rcpTotals(st);
  if (st.adds.some(a => a.state === "bad")) { if (!confirm("올리지 못한 사진 " + st.adds.filter(a => a.state === "bad").length + "장은 빼고 반영할까요?")) return; }
  if (!confirm("영수증 " + t.add + "장을 붙이고 " + t.rm + "장을 뺍니다 — 모집 인원 " + t.cur + "명 → " + t.next + "명.\n한 번 뺀 사진은 다시 붙일 수 없어요. 반영할까요?")) return;
  /* ★★ 결정 459(Codex P2) — 요청을 보내기 전에 「이 창」(공고 번호 + 창 세대)을 붙잡아 둔다. 응답이 오기 전에 창을 닫고 다른 공고를 열었으면(서버 반영은 이미 됐을 수 있다 —
     다시 열면 서버 값으로 보인다) 응답 뒤 처리 전부(성공·오류·마무리)가 새 창의 총원·기준 버전·영수증 목록·카드·안내·잠금을 건드리지 않는다. */
  const ctx = { id: _recruitEditId, win: _rcpWin };
  const alive = () => ctx.win === _rcpWin && ctx.id === _recruitEditId && _rcp === st;
  st.applying = true; _rcpLockSave(true); _rcpSay("반영하는 중…", "warn"); _rcpRender();
  const opId = "rcp-" + Date.now() + "-" + Math.random().toString(36).slice(2, 10);
  try {
    const res = await fetch(_campApi("/" + encodeURIComponent(ctx.id) + "/receipts"), {
      method: "POST", headers: { "Content-Type": "application/json", ..._getAuthHeaders() },
      body: JSON.stringify({ append: st.adds.filter(a => a.state === "ok").map(a => ({ file_id: a.fileId })), remove: [...st.rm].sort((x, y) => x - y),
        ...(window._rfBidirBase ? { base_sync_version: window._rfBidirBase } : {}), op_id: opId }),
    });
    const j = await res.json().catch(() => ({}));
    if (!alive()) return;                                    // 창이 바뀜 — 화면·전역 값은 그대로(finally 가 이 요청의 잠금만 푼다)
    if (!res.ok || j.ok !== true) throw new Error(j.error || ("반영하지 못했어요 (HTTP " + res.status + ")"));
    const spec = window._rfReceiptSpec;
    const total = Number(j.total) || 0;
    const items = Array.isArray(j.items) ? j.items.map(x => ({ no: Number(x.no), taken: x.taken === true })) : null;
    st.adds.forEach(a => { if (a.src) { try { URL.revokeObjectURL(a.src); } catch (_) {} } });
    const next = { ...spec, total, ...(items ? { items } : {}) };
    if (!items) delete next.items;
    window._rfReceiptSpec = next;           // 새 재료로 칸을 다시 세운다(_rcpState 가 spec 이 바뀐 것을 보고 새로 시작)
    _rcpRefreshCounts(t.cur, total, j.sync_version);
    const card = document.getElementById("rf_booking_card");
    if (card) { card.innerHTML = _rfRenderReceiptCard(window._rfReceiptSpec); }
    _rcpRender();
    _rcpSay(j.noop ? "이미 반영돼 있어요." : (j.notice || "영수증을 반영했어요.") + (items ? "" : " — 창을 닫고 다시 열면 사진 목록이 새로 보여요."), "ok");
  } catch (err) {
    if (alive()) { st.applying = false; _rcpSay(_irFail("", err), "bad"); _rcpRender(); }
  } finally {
    st.applying = false;                                       // 이 요청의 상태 객체(창이 바뀌었으면 이미 버려진 것)
    if (ctx.win === _rcpWin && ctx.id === _recruitEditId) { const cur = _rcp; if (cur) cur.applying = false; _rcpLockSave(false); _rcpRender(); }   // 같은 창(성공으로 칸 상태가 새로 세워진 경우 포함)
    else if (!(_rcp && _rcp.applying)) _rcpLockSave(false);   // 옛 창의 잠금만 푼다(새 창이 반영 중이면 그 잠금은 그대로)
  }
}
/** 「12/4 (금)」 — 작업보드 날짜 칸과 같은 표기. */
function _rfBkDay(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || "")); if (!m) return String(ymd || "");
  return `${+m[2]}/${+m[3]} (${"일월화수목금토"[new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).getUTCDay()]})`;
}
/** 예약 안내 카드 HTML(보기 전용). spec 없음 = 못 읽었다고 말한다(빈 카드로 꾸미지 않는다). */
function _rfRenderBookingCard(spec) {
  const e = v => (typeof escHtml === "function" ? escHtml(String(v == null ? "" : v)) : String(v == null ? "" : v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])));
  const head = '<div style="font-weight:700;color:#0066cc;margin-bottom:6px">📅 네이버예약리뷰 · 리뷰오더에서 정한 예약 정보 <span style="font-weight:600;color:#64748B">(보기 전용)</span></div>';
  if (!spec) return head + '<div style="color:#B42318">예약 정보를 불러오지 못했습니다 — 리뷰오더의 매장·날짜별 인원을 확인해 주세요.</div>';
  const free = spec.payMode === "free";
  const won = n => Number(n || 0).toLocaleString("ko-KR") + "원";
  const row = (k, v) => `<div style="display:flex;gap:8px"><span style="flex:0 0 64px;color:#64748B">${k}</span><span style="flex:1;min-width:0;word-break:break-all">${v}</span></div>`;
  const url = String(spec.bookingUrl || "");
  const link = /^https?:\/\//i.test(url)
    ? `<a href="${e(url)}" target="_blank" rel="noopener" style="color:#0066cc;font-weight:600;text-decoration:underline">네이버 예약 열기</a>`
    : '<span style="color:#B42318">예약 주소 없음</span>';
  const dates = (Array.isArray(spec.dates) ? spec.dates : []).map(d =>
    `<span style="display:inline-block;margin:2px 4px 2px 0;padding:2px 8px;border-radius:6px;background:#fff;border:1px solid #CBD5E1;white-space:nowrap">${e(_rfBkDay(d.date))} <b>${Number(d.count) || 0}명</b></span>`).join("");
  const warn = (Array.isArray(spec.blockers) && spec.blockers.length)
    ? `<div style="margin-top:6px;color:#B42318">⚠ ${spec.blockers.map(e).join(" · ")}</div>` : "";
  return head
    + row("매장", `<b>${e(spec.placeName || "")}</b>`)
    + row("주소", e(spec.placeAddress || "—"))
    + row("예약", link)
    + row("돈 방식", free ? "<b>무료체험형</b> — 리뷰어는 예약만 · 현장에서 업체가 무료 처리 · 리뷰비만 지급"
      : `<b>환급형</b> — 리뷰어가 예약·결제(1건 ${e(won(spec.pay))}) · 결제금액 환급 + 리뷰비`)
    + row("리뷰 기한", `이용일 + ${Number(spec.reviewDeadlineDays) || 3}일`)
    + row("날짜·인원", `${dates || "—"} <span style="color:#64748B">합 ${Number(spec.total) || 0}명</span>`)
    + warn;
}

function _ensureWorkboardDisplayNameInput() {
  let input = document.getElementById('rf_workboard_display_name');
  if (input) return input;
  const anchor = document.getElementById('rf_product_main_url') || document.getElementById('rf_opt_wrap');
  if (!anchor) return null;
  const row = document.createElement('div');
  row.className = 'form-row';
  row.id = 'rf_workboard_display_name_row';
  row.innerHTML = '<label class="form-label" for="rf_workboard_display_name">작업보드 표시명</label>' +
    '<div class="form-control"><input id="rf_workboard_display_name" type="text" maxlength="100" placeholder="연결된 작업보드에서만 설정할 수 있습니다.">' +
    '<span class="rf-help">작업보드의 상품 표기만 바뀌며 주문·리뷰어 이력의 실제 상품명은 유지됩니다.</span></div>';
  anchor.insertAdjacentElement('afterend', row);
  return document.getElementById('rf_workboard_display_name');
}

function _syncWorkboardDisplayNameInput() {
  const input = _ensureWorkboardDisplayNameInput();
  if (!input) return;
  const linked = !!document.getElementById('rf_linked_tab')?.value;
  input.disabled = !linked;
  input.placeholder = linked ? '예) 체크오 아르테미스 비타민 300정' : '연결된 작업보드에서만 설정할 수 있습니다.';
}

/** 양방향 4단계-2 — 공유 저장 결과 → 저장 안내 줄(덮인 값 먼저). */
function _rfSharedNoticeLines(shared) {
  const out = [];
  const ow = Array.isArray(shared && shared.overwritten) ? shared.overwritten : [];
  // 덮인 칸이 여럿이어도 한 줄 — 안내 상자는 3줄만 보여서 여러 줄이면 일부가 "외 N건" 에 숨는다.
  if (ow.length) out.push(`⚠ 리뷰오더에서 먼저 바뀐 칸을 지금 저장한 값으로 바꿨습니다 — ${ow.map(o => `${o.label}(먼저 바뀐 값: ${String(o.before || "").slice(0, 40)})`).join(" · ")}`);
  const sc = Array.isArray(shared && shared.changed) ? shared.changed : [];
  if (sc.length) out.push(`🔗 리뷰오더(인트라넷)에도 반영: ${sc.join(", ")}`);
  // ★ 결정 514 — 보관된 동시진행 공고를 오더와 못 맞춰 이 공고에만 저장한 경우(이유 한 줄)
  const ar = shared && shared.archived;
  if (ar && ar.mode === "local" && Array.isArray(shared.local_changed) && shared.local_changed.length) {
    out.push(`📌 이 공고에만 저장: ${shared.local_changed.join(", ")} — ${String(ar.reason_text || "")} 리뷰오더(인트라넷)에는 보내지 않았습니다.`);
  }
  return out;
}

async function openRecruitModal(id, prefill, woOrderId) {
  _recruitEditId = id || null;
  _woPrefillOrderId = (!id && woOrderId) ? woOrderId : null;
  _recruitBadges = [];
  window._recruitEditLoadFailed = false;
  window._recruitEditLoaded = null;   // ★ 064: 이전 편집의 로드값(sort_order 등)이 새 공고에 새는 것 방지
  window._recruitEditLoadedOpts = null;  // 저장 후 "바뀐 항목" 대조용 옵션표 원본(로드 실패 시 null=대조 안 함)
  window._recruitEditLoadedFees = null;
  window._rfBidirBase = null;   // ★ 양방향 4단계-2: 창을 연 시점의 리뷰오더 공유 버전(연결 공고만)
  window._rfArchivedGuide = null;   // ★ 결정 514: 보관된 동시진행 공고 표시(서버 archivedGuide · 없으면 종전 화면)
  window._rfUnitInflowOk = true;   // ★ 결정 333 — 상품 카드 유입 선택을 보여도 되나(새 공고 = 예 · 수정 창 = 서버가 알려 줄 때만)
  _rfApplyFeeLinkLock();        // ★ 5단계: 지난 공고의 보기 전용 잠금을 푼다
  _rfApplyOrderLink(null, false);   // 시안 3차: 지난 공고의 연결 표시·시작일 잠금을 지운다
  _rfApplySourceOrderDeleted(null, null);   // 결정 389: 지난 공고의 「원본 오더 삭제됨」 표시가 새 공고·다른 공고에 남지 않게
  window._rfOrderProductUrls = {};   // 결정 277: 연결 리뷰오더의 상품 메인 주소(보기용) — 새 공고·다른 공고에 남지 않게
  window._rfLiveLedger = false;
  window._rfForcedNone = false;
  _rfLastScheduledPurchaseWindow = { start: "", end: "" };
  if (typeof recruitSaveBlockClear === "function") recruitSaveBlockClear();  // 지난번 차단 사유 잔류 방지
  _rfLinkedMiss = null; _rfSugCache = [];   // 지난 공고의 "탭 못 찾음" 사유가 새 모달에 남지 않게(로드보다 먼저)
  window._rfBookingSpec = null;   // ★ 결정 409: 지난 공고의 예약 정보가 새 공고에 남지 않게(종류 초기화보다 먼저)
  window._rfReceiptSpec = null;   // ★ 결정 434: 영수증리뷰도 같다
  _rcpWindowReset();   // ★ 결정 459 — 지난 공고의 영수증 사진 칸 상태(blob 주소 포함)가 새 공고에 남지 않게
  { const _wk = document.getElementById("rf_work_kind"); if (_wk) _wk.value = ""; _rfApplyWorkKindUi(); }   // ★ 127: 종류 초기화(기본=리뷰)
  { const _mg = document.getElementById("rf_min_blog_grade"); if (_mg) _mg.value = ""; }   // ★ 결정 508: 최소 블로그 등급 초기화(기준 없음)
  rfBfbFill([]);   // ★ 결정 512: 지난 공고의 빠른 포스팅 추가금 구간이 새 공고에 남지 않게
  rfBgFill(null);   // ★ 결정 522: 지난 공고의 블로그 가이드가 새 공고에 남지 않게
  /* 저장 성공 시 버튼을 '✓ 저장됨'(비활성)으로 두고 모달을 닫으므로, 다시 열 때 되돌린다 */
  { const _sb = document.getElementById("recruitSaveBtn");
    if (_sb) { _sb.disabled = false; _sb.classList.remove("busy", "done"); _sb.innerHTML = '<i class="fas fa-save"></i> 저장'; } }

  /* ★★ 연결 탭 드롭다운은 `_recruitTabList` 에 의존한다 — 호스트가 채워 주지 않는 진입점이
     있으면 **시트 선택 자체가 불가능**하다(실측: 리뷰웹시스템[3버전] 모집공고 카드 [✏ 수정]은
     campaign-cards.js 가 openRecruitModal 을 직접 불러 목록이 통째로 비어 있었다 →
     gid 연결이 구조적으로 불가능했고, 자동점검만 "gid 가 필요해요"라고 했다).
     진입점마다 호스트를 고치면 **새 진입점이 생길 때 또 빠진다** → 모달이 자기 의존을 보장한다.
     이미 채워져 있으면 재요청하지 않으므로 기존 경로의 동작·요청 수는 그대로. */
  if (!_recruitTabList.length) { try { await loadRecruitTabOptions(); } catch (_) {} }

  const modal    = document.getElementById("recruitModal");
  const titleEl  = document.getElementById("recruitModalTitle");
  const workboardDisplayNameInput = _ensureWorkboardDisplayNameInput();
  _rfSyncRepurchaseEditorAccess();

  switchRecruitPane("basic");   // 열 때는 항상 첫 탭 — 지난번 탭이 남으면 어디를 보는지 헷갈린다

  /* 폼 초기화 */
  if (typeof rfResetDualChannelEditor === "function") rfResetDualChannelEditor();
  ["rf_title","rf_channel","rf_channel_custom","rf_time_range",
   "rf_review_fee","rf_notes","rf_chat_url","rf_sort_order","rf_max_slots"].forEach(i => {
    const el = document.getElementById(i);
    if (el) el.value = (i === "rf_sort_order" || i === "rf_max_slots") ? "0" : "";
  });
  document.getElementById("rf_delivery_type").value = "";
  // ★ 135: 회수·혼합 부속정보 초기화 — 남으면 다음 공고에 이전 값이 딸려간다.
  ["rf_delivery_real_count","rf_delivery_empty_count","rf_recall_courier","rf_recall_product",
   "rf_delivery_real_review_fee","rf_delivery_empty_review_fee"]
    .forEach(i => { const el = document.getElementById(i); if (el) el.value = ""; });
  if (window.rfSyncDeliveryDetail) window.rfSyncDeliveryDetail();
  document.getElementById("rf_status").value = "draft";
  if (window.RecruitModal?.syncStatusButtons) window.RecruitModal.syncStatusButtons();
  // 상품정보 가져오기 초기화
  ["rf_product_url","rf_thumbnail","rf_thumb_url","rf_product_name","rf_price"].forEach(i => { const el = document.getElementById(i); if (el) el.value = ""; });
  const _pp = document.getElementById("rf_product_preview"); if (_pp) _pp.style.display = "none";
  const _channelCustomWrap = document.getElementById("rf_channel_custom_wrap");
  if (_channelCustomWrap) _channelCustomWrap.hidden = true;
  const _channelCustom = document.getElementById("rf_channel_custom");
  if (_channelCustom) { _channelCustom.hidden = true; _channelCustom.style.display = "none"; }
  document.querySelectorAll(".rchan-btn").forEach(b => b.classList.remove("active"));
  /* ★ 버튼군의 hidden 값도 함께 되돌린다 — 강조만 지우면 지난 공고의 값(예 'mixed')이
     남아, 리뷰타입을 안 실은 신규 발행에서 혼합 입력칸이 빈 채로 켜져 저장이 막힌다.
     편집·작업오더 프리필은 이 뒤에서 다시 고르므로 기존 동작은 그대로다. */
  _rfPickBtn("review_type", "");
  _refreshBadgeWrap();
  document.getElementById("rf_linked_tab_info").style.display = "none";
  /* 🔗 연결 탭 안내·추천 초기화 — 지난번 공고의 사유가 새 모달에 남지 않게 */
  _rfLinkedMiss = null; _rfSugCache = [];
  { const _n = document.getElementById("rf_linked_tab_note"); if (_n) { _n.style.display = "none"; _n.innerHTML = ""; } }
  _populateCampaignSelect();   /* 1단계 캠페인 드롭다운 초기화 */
  if (workboardDisplayNameInput) workboardDisplayNameInput.value = '';
  _syncWorkboardDisplayNameInput();
  _syncSourceWorkOrderLinkUi();

  /* ⚡ 참여형(M2) 필드 초기화 */
  ["rf_start_date","rf_window_start","rf_window_end","rf_daily_limit","rf_recruit_total","rf_landing_url",
   "rf_wd_product","rf_wd_inflow","rf_wd_review","rf_wd_notes"].forEach(i => {
    const el = document.getElementById(i); if (el) el.value = "";
  });
  const _skipWeekendsEl = document.getElementById("rf_skip_weekends");
  if (_skipWeekendsEl) _skipWeekendsEl.checked = false;
  const _cashReceiptRequiredEl = document.getElementById("rf_cash_receipt_required"); if (_cashReceiptRequiredEl) _cashReceiptRequiredEl.checked = false; { const _rdmEl = document.getElementById("rf_required_delivery_memo"); if (_rdmEl) _rdmEl.value = ""; }   // 결정 260
  if (typeof rfApplyShippingCoupon === "function") rfApplyShippingCoupon({});   // 결제금액 규칙(2026-12-07) — 새 공고는 미설정으로 시작(지난 공고 값이 남지 않게)
  /* 결정 383: 분류 후보 — 지난 공고의 후보가 새 공고에 남아 저장되지 않게(Codex 리뷰 #1843: 주석 뒤에 붙어 실행되지 않았다) */
  { const _rfEl = document.getElementById("rf_classify_candidates"); if (_rfEl) _rfEl.value = ""; }
  rfSetChatRoom(false);
  // 혼합 리뷰 프리필은 동적으로 생성되는 입력칸의 진실원본이다. 새 모달을 열 때 이전 공고의
  // 수량이 섞이지 않도록 함께 초기화한다.
  window._rfGlobalReviewTypeMix = [];
  window._rfOrderReviewTypeMix = [];   // 모달을 새로 열면 지난 공고의 기준을 비운다
  window._rfInflowOrigin = '';   // 유입방식 출처(저장값/작업오더) — 지난 공고 안내 누수 방지
  window._rfMixOrigin = '';   // 혼합 조합 출처(저장값/작업오더/없음) — 지난 공고 안내 누수 방지
  window._rfOrderStartDate = '';  // 연결 작업오더 시작일(대조용) — 지난 공고 안내 누수 방지
  window._rfStartSeen = null; window._rfStartBasis = ''; window._rfPrefillStart = null;   // 결정 279 — 지난 공고 값 누수 방지
  window._rfRoundsLock = null;    // 차수 원장 잠금(모름=null) — 지난 공고 상태 누수 방지
  // ★ 카드는 렌더 캐시(signature)를 들고 재사용되는 DOM 이다 — 캐시를 비우지 않으면
  //   다음 공고를 열어도 이전 공고의 수량·기준값이 그대로 남아(early-return) 저장값이 안 보인다.
  resetRecruitReviewMixRender();
  syncRecruitReviewTypeMix();
  const _ttlEl = document.getElementById("rf_hold_ttl"); if (_ttlEl) _ttlEl.value = "20";   // ★ 결정 356(R1)
  const _bufEl = document.getElementById("rf_close_buffer"); if (_bufEl) _bufEl.value = "10";
  /* 모집이월 기본 = 종료일 뒤에 붙이기 */
  if (typeof rfCarrySet === "function" && document.getElementById("rf_carry_mode")) rfCarrySet("extend", { silent: true });
  /* 👥 타계정 참여(063) 초기화 — 신규 공고 기본 [불가] */
  const _maEl = document.getElementById("rf_multi_account");
  if (_maEl) { _maEl.checked = false; onMultiAccountToggle(false); }
  const _mdEl = document.getElementById("rf_multi_daily"); if (_mdEl) _mdEl.value = "1";
  const _stEl = document.getElementById("rf_sub_ttl"); if (_stEl) _stEl.value = "15";
  /* 🔁 공고별 재참여 제한(148) — 신규 기본 14일 */
  if (document.getElementById("rf_repurchase_days")) rfSetRepurchaseDays(14);
  /* ★ 결정 511 — 포토사진 분배 세 줄: 새 공고는 아직 사진을 올릴 곳(공고 번호)이 없어 숨긴다(공고를 만든 뒤 수정 창에서). 모듈이 없으면(옛 화면) 무동작. */
  if (typeof PhotoBundles !== "undefined") PhotoBundles.resetRow();
  /* ★ v2: 참여형이 기본 — 신규 공고는 항상 켜져 열린다(스위치 UI 제거·hidden 체크박스 유지).
     레거시(일반) 공고를 편집할 땐 아래 프리필의 else 분기가 다시 끈다. */
  const _partEl = document.getElementById("rf_participation");
  if (_partEl) { _partEl.checked = true; onParticipationToggle(true); }
  rfBindPurchaseTimePicker();
  rfApplyPurchaseTime();
  if (typeof renderOptRows === "function") renderOptRows([]);   // 🧩 옵션표 초기화(061)
  if (typeof renderFeeRows === "function") renderFeeRows([]);   // 📅 기간별 리뷰비 초기화(082) — 신규 공고는 항상 꺼짐
  window._wdInflowRawHtml = null;
  const _ivTa = document.getElementById("rf_wd_inflow"); if (_ivTa) _ivTa.dataset.rawHtml = "";
  _igResetAll();                 // 🖼 작업내용 첨부 이미지 3칸 초기화
  ["inflow", "review", "notes"].forEach(f => _igSay(f, ""));
  _syncCampThumbUrlPreview();
  const _tfi = document.getElementById("rf_thumb_file"); if (_tfi) _tfi.value = "";
  /* 💸 086 이체 설정 초기화 — 신규 공고 기본 [자동](작업오더 물건비 판정을 계속 따라간다) */
  _rfPickTransferBank("");
  { const _tm = document.getElementById("rf_transfer_memo"); if (_tm) _tm.value = ""; }
  _rfTransferHint(prefill && prefill.goods_cost_type);

  if (id) {
    titleEl.innerHTML = `<i class="fas fa-pen"></i> 모집공고 설정`;
    /* 기존 데이터 로드 */
    try {
      /* ★ 경로는 호스트가 재기준한다(_campApi) — 관리자 대시보드는 종전 그대로 무인증 공개
         `/api/campaign/:id`(admin JWT 면 전체 행), 리뷰웹시스템[3버전]은 `/api/trackb/campaigns/:id`.
         인트라넷 SSO 토큰은 원본 경로에서 **무시**되어 공개 화이트리스트 뷰가 오므로
         수정 모달이 조용히 빈 칸으로 열린다 — 같은 핸들러를 Track B 로 태워야 전체 행이 온다. */
      const _detailUrl = _campApi(`/${encodeURIComponent(id)}`);
      const res  = await fetch(_detailUrl, {
        headers: _getAuthHeaders()
      });
      const json = await res.json().catch(() => ({}));
      /*
       * 작업오더의 linked_campaign_id 는 과거에 발행했던 공고를 가리키는 참고값이다.
       * 공고를 삭제하면 작업오더 원본은 보존되지만 이 ID는 즉시 비어지지 않을 수 있다.
       * 그 상태에서 수정 모드만 열면, 아래의 초기화가 끝난 빈 폼이 그대로 남는다.
       *
       * 호출자가 작업오더 프리필을 함께 넘긴 경우에만 404를 신규 발행으로 전환한다.
       * 401/403/5xx를 '삭제'로 오인해 중복 공고를 만들지 않고, 기존 공고를 편집할 때도
       * 명시적으로 전달받은 작업오더 원본이 없으면 평소 오류 처리를 유지한다.
       */
      if (!res.ok) {
        if (res.status === 404 && prefill) {
          showToast("연결된 모집공고가 삭제되어 작업오더 값으로 새 공고를 준비했습니다.", "warning");
          return openRecruitModal(null, prefill, woOrderId);
        }
        throw new Error((json && json.error) || `공고 정보를 불러오지 못했습니다. (HTTP ${res.status})`);
      }
      const c = json.data || json;
      // 수정 모달에는 전체 편집 응답만 허용한다. 공개용 축약 응답으로 저장하면 기존 값이 빈값으로 덮인다.
      if (!Object.prototype.hasOwnProperty.call(c, "work_detail")) {
        throw new Error("편집용 전체 공고 정보를 받지 못했습니다. 저장할 수 없습니다.");
      }
      window._recruitEditLoaded = c;   // ★ 064: sort_order 등 "UI 없는 서버 ||0 강제 필드"의 로드값 보존용
      /* ★ 양방향 4단계-2(결정 275): 리뷰오더와 맞춰지는 공고면 창을 연 시점의 버전을 기억했다가 저장 때 그대로 보낸다.
         안 보내면 서버는 "옛 화면" 으로 보고, 공통 칸이 지금 값과 다르면 저장을 막는다(창을 연 뒤 인트라넷이 고친 값을 덮지 않게). */
      window._rfBidirBase = (json && json.bidir && Number(json.bidir.sync_version) > 0) ? Number(json.bidir.sync_version) : null;
      /* ★ 결정 333 — 연결 공고 저장에서 카드 유입방식을 리뷰오더로 옮기는 서버만 `unitInflow` 를 준다. 없으면(화면만 먼저 배포된 틈)
         카드 선택을 숨긴다 — 옛 서버는 줄 값을 버리고 공고 전체 값만 써 링크 상품이 가이드로 바뀐다(검토 지적). */
      window._rfUnitInflowOk = !!(json && json.unitInflow);
      /* ★ 차수 원장 잠금 — 서버가 총모집 전송값을 무시하는지 **열 때부터** 안다(null=모름). */
      window._rfRoundsLock = (json && json.roundsLock && typeof json.roundsLock === "object") ? json.roundsLock : null;
      window._recruitEditLoadedOpts = json.options || [];   // 저장 후 "바뀐 항목" 대조용(옵션표 원본)
      window._recruitEditLoadedFees = json.feeSchedules || [];
      document.getElementById("rf_title").value        = c.title || "";
      document.getElementById("rf_time_range").value   = c.time_range || "";
      document.getElementById("rf_review_fee").value   = c.review_fee || "";
      // 📅 082: 리뷰비 구간 프리필 — 구간이 있으면 스위치가 자동으로 켜진다(없으면 종전 화면 그대로)
      if (typeof renderFeeRows === "function") renderFeeRows(json.feeSchedules || []);
      _rfApplyFeeLinkLock();   // ★ 5단계: 리뷰오더와 맞춰지는 공고면 기간표 보기 전용
      window._rfArchivedGuide = (json && json.archivedGuide && typeof json.archivedGuide === "object") ? json.archivedGuide : null;   // ★ 결정 514
      _rfApplyOrderLink(json && json.orderInfo || null, !!window._rfBidirBase, window._rfArchivedGuide);   // 시안 3차: 고유 항목·연결 표시줄
      _rfApplySourceOrderDeleted(json && json.sourceOrderDeleted || null, c.archived_at || null);   // 결정 389: 원본 오더가 지워진 공고(직원 응답에만 오는 칸)
      window._rfOrderProductUrls = (json && json.orderInfo && json.orderInfo.productUrls && typeof json.orderInfo.productUrls === "object") ? json.orderInfo.productUrls : {};
      // The compact editor intentionally does not render the legacy public-note
      // textarea.  Treat it as an optional compatibility field so an older
      // campaign cannot abort loading before its product and guide values are
      // restored into the visible compact fields.
      { const notesEl = document.getElementById("rf_notes"); if (notesEl) notesEl.value = c.notes || ""; }
      document.getElementById("rf_chat_url").value     = c.chat_url || "";
      rfSetChatRoom(!!c.chat_url);
      // ★ 064: 노출 순서 UI 제거 — 요소가 남아있는 구버전 화면만 프리필(null-safe)
      { const _so = document.getElementById("rf_sort_order"); if (_so) _so.value = c.sort_order ?? 0; }
      document.getElementById("rf_max_slots").value    = c.max_slots ?? 0;
      document.getElementById("rf_status").value       = c.status || "draft";
      if (window.RecruitModal?.syncStatusButtons) window.RecruitModal.syncStatusButtons();
      document.getElementById("rf_delivery_type").value = c.delivery_type || "";
      /* ★ 135: 부속정보 프리필. 조합은 [{type,quantity}] 배열(서버 정규화값) 그대로 온다. */
      _rfFillDeliveryDetail(c.delivery_type_mix, c.recall_courier, c.recall_product, c.delivery_review_fee_mix);
      const _cashReceiptRequiredEl = document.getElementById("rf_cash_receipt_required"); if (_cashReceiptRequiredEl) _cashReceiptRequiredEl.checked = c.cash_receipt_required === true;
      /* 결정 260: 필수 배송메세지(예: 00) — 빈 값 = 확인 안 함 */
      { const _rdmEl = document.getElementById("rf_required_delivery_memo"); if (_rdmEl) _rdmEl.value = c.required_delivery_memo || ""; }
      rfApplyShippingCoupon(c);   // 결제금액 규칙(2026-12-07): 배송비 조건·금액·사전 협의 쿠폰 — 빈 값 = 미설정
      /* 결정 383: 분류 후보(옵션 없는 택1 공고 — 예: 피치, 레몬, 스트로베리) — 빈 값 = 사용 안 함 */
      { const _rfEl = document.getElementById("rf_classify_candidates"); if (_rfEl) _rfEl.value = c.classify_candidates || ""; }

      /* 담당자 */
      const mgrVal = c.manager || "";
      if (mgrVal) {
        document.getElementById("rf_manager").value = mgrVal;
        const mgrBtn = document.querySelector(`#rf_manager_btns .rchan-btn[data-val="${mgrVal}"]`);
        if (mgrBtn) mgrBtn.classList.add("active");
      }

      /* 채널 */
      const chanVal = c.channel || "";
      const chanBtn = document.querySelector(`#rf_channel_btns .rchan-btn[data-val="${chanVal}"]`);
      if (chanBtn) {
        // 클릭과 동일한 경로를 써야 직접입력 래퍼의 hidden 속성도 함께 풀린다.
        /* ★ 결정 514 — 저장된 동시진행 공고를 열 때는 「새 공고에서만 동시진행으로 바꿀 수 있다」 확인을 건너뛴다(그 확인은 사람이 채널을 바꿀 때만).
           종전엔 동시진행 공고 수정 창을 열 때마다 「동시진행은 새 공고의 옵션 없는 상품 하나만 지원합니다」 오류가 떴다. 상품 복원은 아래 rfRestoreDualChannelProduct. */
        const _dualLoad = chanVal === "네이버+쿠팡" && c.work_detail && typeof c.work_detail === "object"
          && Object.prototype.hasOwnProperty.call(c.work_detail, "dualChannelProduct");
        if (_dualLoad) window._rfDualChannelLoad = true;
        try { selectRfBtn("channel", chanBtn); } finally { window._rfDualChannelLoad = false; }
        if (chanVal === "직접입력") {
          document.getElementById("rf_channel_custom").value = c.channel_custom || "";
        }
      }

      /* 배지 */
      const rawBadges = c.badges;
      _recruitBadges = Array.isArray(rawBadges) ? [...rawBadges]
                     : (typeof rawBadges === "string" && rawBadges ? JSON.parse(rawBadges) : []);
      syncRecruitAutomaticBadges();
      _refreshBadgeWrap();

      /* 연결 탭 복원 */
      /* ★ 저장된 탭이 목록에 없으면(리네임·아카이브·미등록) select 가 조용히 비어 자동점검만
         "gid 가 필요해요"라고 한다 → 사유를 남겨 안내 박스가 설명하게 한다. */
      if (c.linked_tab_name && !_restoreLinkedTab(c.linked_sheet_id, c.linked_tab_name)) {
        _rfLinkedMiss = { source: "campaign", tabName: c.linked_tab_name,
                          sheetId: c.linked_sheet_id || "", orderId: null };
      }
      if (workboardDisplayNameInput) workboardDisplayNameInput.value = c.workboard_display_name || '';
      _syncWorkboardDisplayNameInput();

      /* ⚡ 참여형(M2) 필드 복원 */
      {
        const pe = document.getElementById("rf_participation");
        const preserveLegacyCampaign = c.participation_mode === false;
        if (pe) {
          pe.checked = !preserveLegacyCampaign;
          // 기존 공고도 새 편집 UI에서 값을 확인·수정할 수 있게 하되,
          // 저장 시 참여형 여부는 아래의 보존 규칙으로 그대로 둔다.
          onParticipationToggle(true);
        }
        const setV = (i, v) => { const el = document.getElementById(i); if (el && v != null && v !== "") el.value = v; };
        setV("rf_start_date", (c.start_date || "").slice(0, 10));
        window._rfStartSeen = (c.start_date || "").slice(0, 10);          // 결정 279 — 창을 열 때 본 값(같으면 서버가 「안 고침」으로 친다)
        window._rfStartBasis = String(c.start_date_basis || "");
        /* ★ 발행은 **스냅샷**이라 발행 뒤 작업오더 시작일이 바뀌어도 공고는 따라가지 않는다.
           그 사실을 확인할 창구가 없어 "오더는 8/19인데 공고는 8/12"가 원인 불명으로 보였다
           (2026-08-21 신고). → 값은 **덮지 않고** 다르면 사실만 한 줄로 말한다.
           ★ 시작일은 저장값이 항상 있어 유입방식·혼합 조합의 blank-only 폴백이 성립하지 않는다. */
        window._rfOrderStartDate = /^\d{4}-\d{2}-\d{2}$/.test(String(json.orderStartDate || ""))
          ? String(json.orderStartDate) : "";
        _renderStartDateOriginNote();
        const _skipWeekendsEl = document.getElementById("rf_skip_weekends");
        if (_skipWeekendsEl) _skipWeekendsEl.checked = c.skip_weekends === true;
        setV("rf_window_start", (c.window_start || "").slice(0, 5));
        setV("rf_window_end", (c.window_end || "").slice(0, 5));
        rfApplyPurchaseTime({
          timeRange: c.time_range || "",
          start: (c.window_start || "").slice(0, 5),
          end: (c.window_end || "").slice(0, 5)
        });
        setV("rf_daily_limit", c.daily_limit || "");
        setV("rf_recruit_total", c.recruit_total ?? "");
        setV("rf_landing_url", c.landing_url || "");
        setV("rf_product_url", c.landing_url || "");
        setV("rf_hold_ttl", c.hold_ttl_min ?? 20);
        setV("rf_close_buffer", c.close_buffer_min ?? 10);
        /* 모집이월 방식 복원 — 서버 저장 이전 공고는 현행 next로 열어 일정 변동을 막는다. */
        if (typeof rfCarrySet === "function") {
          const carryStrategy = ["next", "spread", "extend"].includes(c.carry_strategy)
            ? c.carry_strategy : "next";
          rfCarrySet(carryStrategy, { silent: true });
        }
        /* 👥 타계정 참여(063) 복원 */
        {
          const _ma = document.getElementById("rf_multi_account");
          if (_ma) { _ma.checked = c.multi_account_mode === true; onMultiAccountToggle(_ma.checked); }
          const _md = document.getElementById("rf_multi_daily"); if (_md) _md.value = c.multi_daily_limit ?? 0;
          const _st = document.getElementById("rf_sub_ttl"); if (_st) _st.value = c.sub_hold_ttl_min ?? 15;
        }
        /* 🔁 공고별 재참여 제한(148) 복원 — 컬럼 도입 전 응답은 종전 기본 14일 */
        if (document.getElementById("rf_repurchase_days")) {
          const _rd = Number(c.repurchase_days ?? 14);
          rfSetRepurchaseDays(Number.isInteger(_rd) && _rd >= 0 && _rd <= 365 ? _rd : 14);
        }
        /* 📷 결정 511 — 포토사진 분배 세 줄 복원(수정 창에서만 · 서버가 모르면 줄 숨김) */
        if (typeof PhotoBundles !== "undefined") PhotoBundles.mountRow(c, _recruitEditId);
        /* 🧪 085 리뷰어 미노출 복원 */
        {
          const _rh = document.getElementById("rf_reviewer_hidden");
          if (_rh) _rh.checked = c.reviewer_hidden === true;
        }
        /* ✅ 087 리뷰타입 복원 — 저장값(표준 key)이 없으면 [미지정]이 선택된다 */
        const savedReviewMix = Array.isArray(c.review_type_mix) ? c.review_type_mix : (() => {
          try { return JSON.parse(c.review_type_mix || '[]'); } catch (_) { return []; }
        })();
        /* ★★ 혼합 조합이 비어 있으면 **연결 작업오더의 조합**으로 채운다(2026-08-21 확정).
           `review_type_mix`(106)는 2026-08-20 에 생긴 컬럼이고 백필이 없어, 그 전에 발행된
           혼합 공고는 조합이 전부 0 으로 열리고 저장 검증(두 유형 이상)에 막힌다.
           ★ 저장값이 있으면 언제나 저장값이 이긴다 · 작업오더에도 없으면 빈 채로 두고
             아래 안내가 "직접 입력해달라"고 말한다(없는 값을 지어내지 않는다). */
        const orderReviewMix = Array.isArray(json.orderReviewTypeMix) ? json.orderReviewTypeMix : [];
        const _useOrderMix = !savedReviewMix.length && orderReviewMix.length > 0;
        window._rfMixOrigin = savedReviewMix.length ? '' : (_useOrderMix ? 'order' : 'empty');
        // 혼합 입력칸은 [혼합]을 선택할 때 동적으로 만들어진다. 먼저 진실원본을 채운 뒤
        // 버튼을 선택해야 저장된 구성(또는 작업오더 프리필)이 렌더링 첫 화면부터 보인다.
        window._rfOrderReviewTypeMix = orderReviewMix;   // 🧩 [자동 배분]의 기준(오더 조합)
        _setRecruitGlobalReviewTypeMix(_useOrderMix ? orderReviewMix : savedReviewMix);
        _rfPickBtn("review_type", _rfReviewTypeKey(c.review_type || ""));
        /* ★ 127: 체험단 종류 복원 — blog 면 리뷰타입 카드 숨김 + 안내 배너 */
        // ★ 결정 414: 예약 공고 수정 — 서버가 연결 오더 계약으로 붙인 보기 전용 예약 안내(없으면 카드가 「불러오지 못했습니다」라고 말한다)
        window._rfBookingSpec = (json && json.bookingSpec && typeof json.bookingSpec === "object") ? json.bookingSpec : null;
        window._rfReceiptSpec = (json && json.receiptSpec && typeof json.receiptSpec === "object") ? json.receiptSpec : null;   // ★ 결정 438 — 영수증 공고 수정: 연결 오더 계약의 보기 전용 매장 안내(없으면 카드가 「불러오지 못했습니다」)
        { const _wk = document.getElementById("rf_work_kind"); if (_wk) _wk.value = (c.work_kind === "blog") ? "blog" : (c.work_kind || ""); _rfApplyWorkKindUi(); }
        { const _mg = document.getElementById("rf_min_blog_grade"); if (_mg) { _rfFillBlogGradeSelect(); _mg.value = BLOG_GRADES.indexOf(c.min_blog_grade) >= 0 ? c.min_blog_grade : ""; } }   // ★ 결정 508: 최소 블로그 등급(관리자 상세만 준다)
        rfBfbFill(Array.isArray(c.blog_fast_bonus) ? c.blog_fast_bonus : []);   // ★ 결정 512: 빠른 포스팅 추가금 구간표(관리자 상세만 준다)
        rfBgFill(c.blog_guide);   // ★ 결정 522: 블로그 가이드(관리자 상세만 준다 · 없으면 꺼짐)
        /* 💸 086 이체 설정 복원 — 저장값 없으면 [자동] 버튼이 선택된다 */
        _rfPickTransferBank(c.transfer_bank || "");
        setV("rf_transfer_memo", c.transfer_memo || "");
        const wd = (typeof c.work_detail === "string") ? (() => { try { return JSON.parse(c.work_detail); } catch (_) { return {}; } })() : (c.work_detail || {});
        /* ★★ 유입방식 — 저장값이 없을 때만 **연결 작업오더**의 값으로 채운다(2026-08-21).
           종전엔 `wd.inflowType === "guide" ? "guide" : "link"` 라 **값이 없으면 무조건 링크유입**으로
           열렸고, 그대로 저장하면 그 link 가 `work_detail` 에 굳어 리뷰어 화면의 작업오더 폴백
           (`_lookupInflowType`)을 이긴다 → 가이드유입 공고에 [🔗 상품 페이지 열기]가 노출된다.
           ★ 저장값이 있으면(`link` 포함) **절대 덮지 않는다** — 사람이 정한 값이다.
           ★ 작업오더에도 없으면 종전 폴백(link) 그대로. */
        const _savedInflow = (wd.inflowType === "guide" || wd.inflowType === "link") ? wd.inflowType : "";
        const _orderInflow = (json.orderInflowType === "guide" || json.orderInflowType === "link") ? json.orderInflowType : "";
        window._rfInflowOrigin = (!_savedInflow && _orderInflow) ? "order" : "";
        const _inflowInput = document.getElementById("rf_inflow_type_value");
        if (_inflowInput) _inflowInput.value = _savedInflow || _orderInflow || "link";
        // 저장 시 escape+<br> 변환의 역변환(S3): <br>→개행, 엔티티 복원 → textarea에 평문으로
        const _fromHtml = s => String(s || "").replace(/<br\s*\/?>/gi, "\n").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
        setV("rf_wd_product", wd.productLines || "");
        setV("rf_deadline", c.deadline ? String(c.deadline).slice(0, 10) : "");   // 종료일(deadline)
        window._rfSheetEndDate = c.endDate || "";      // 시트 파생 마감일 — 다르면 경고(시트 우선)
        onRecruitDatesChange();
        // ★ M3 리뷰 #1: 저장본이 리치 HTML(<br> 외 태그 — 프리필 raw로 발행된 이미지 포함 가이드)이면
        //   편집모드도 raw 모드로 복원 — 아니면 "다른 필드만 고쳐 저장"해도 escape 경로가 태그를 문자로 게시(라운드트립 파괴)
        {
          const _rawInflow = String(wd.inflowGuideHtml || "");
          const _legacyRow = document.getElementById("rf_legacy_inflow_row");
          const _legacyBox = document.getElementById("rf_legacy_inflow");
          if (_legacyRow && _legacyBox) {
            _legacyRow.hidden = !_rawInflow;
            _legacyBox.innerHTML = _rawInflow;
          }
          const _inflowTa2 = document.getElementById("rf_wd_inflow");
          // 🖼 사진은 본문에서 떼어 오른쪽 썸네일로 — 남는 글만 textarea 로 들어간다
          const _inflowText = _igLoadInflowHtml(_rawInflow);
          if (_inflowTa2 && /<(?!br\s*\/?>)[a-z][^>]*>/i.test(_inflowText)) {
            window._wdInflowRawHtml = _rawInflow;
            _inflowTa2.value = _htmlToPlainPreview(_inflowText);
            _inflowTa2.dataset.rawHtml = "1";
            _inflowTa2.addEventListener("input", () => { _inflowTa2.dataset.rawHtml = ""; }, { once: true });
          } else {
            // 서식 없는 글 = 평문 편집(사진은 배열로 이미 분리돼 있어 그대로 보존된다)
            window._wdInflowRawHtml = _rawInflow;
            setV("rf_wd_inflow", _fromHtml(_inflowText));
          }
        }
        setV("rf_wd_review", wd.reviewGuide || "");
        setV("rf_wd_notes", wd.specialNotes || "");
        _igSetList("review", wd.reviewGuideImages);     // 🖼 리뷰가이드·특이사항 첨부(배열)
        _igSetList("notes", wd.specialNotesImages);
        _igRenderAll();
        /* ★ 7번: 저장값이 비어 있을 때만 연결 작업오더의 최신 안내성 값을 제안한다.
           공고 저장값은 위에서 먼저 복원됐고, 이 함수는 그것을 덮지 않는다. */
        const orderContent = json.orderCampaignContent || null;
        if (orderContent) {
          const orderPrefill = (typeof _woCampaignPrefill === 'function')
            ? _woCampaignPrefill({
              product_url: orderContent.productUrl, review_guide: orderContent.reviewGuide,
              special_notes: orderContent.specialNotes, inflow_guide: orderContent.inflowGuide,
              guide_images: orderContent.guideImages, inflow_type: orderContent.inflowType,
            }) : {};
          _rfApplyOrderContentPrefill({
            ...orderContent,
            reviewGuideImages: orderPrefill.wd_review_images,
            specialNotesImages: orderPrefill.wd_notes_images,
            // 평문 유입안내도 비워 두지 않는다. _igComposeInflow가 원문을 그대로 보존하므로
            // 저장 시 HTML 경로로 바꾸거나 내용을 잃지 않는다.
            inflowHtml: orderPrefill.wd_inflow_html || orderPrefill.wd_inflow_text || '',
          }, wd);
        }
        // 공고 저장값이 비었을 때만 작업오더(리뷰오더)의 썸네일을 제안한다 — 저장해야 공고에 반영된다.
        const _thumbV = c.thumbnail_url || (prefill && prefill.thumbnail_url) || "";
        setV("rf_thumbnail", _thumbV);
        setV("rf_thumb_url", _thumbV);
        _syncCampThumbUrlPreview();
        renderOptRowsWithProduct(json.options || [], wd.productLines, c);   // 🧩 옵션표 + 상품명 복원
        renderPartCheck();
      }
    } catch(e) {
      // ★ B1: 로드 실패 상태에서 저장하면 참여형 필드가 미복원 기본값으로 덮일 수 있음 → 저장 시 참여형 필드 미전송 플래그
      window._recruitEditLoadFailed = true;
      showToast(_irFail("공고 데이터를 불러오지 못했습니다", e), "error");
    }
  } else {
    titleEl.innerHTML = `<i class="fas fa-bullhorn"></i> 모집공고 설정`;
    /* ★ 작업오더 프리필 — 원장에 기록된 값은 공고 폼에도 표시하고 관리자가 최종 확인한다. */
    if (prefill) {
      if (prefill.title)        document.getElementById("rf_title").value = prefill.title;
      if (prefill.time_range)   document.getElementById("rf_time_range").value = prefill.time_range;
      if (prefill.max_slots)    document.getElementById("rf_max_slots").value = prefill.max_slots;
      if (prefill.review_fee != null && prefill.review_fee !== "") document.getElementById("rf_review_fee").value = prefill.review_fee;
      if (prefill.chat_url) {
        document.getElementById("rf_chat_url").value = prefill.chat_url;
        rfSetChatRoom(true);
      }
      if (prefill.notes) {
        const notesEl = document.getElementById("rf_notes");
        if (notesEl) notesEl.value = prefill.notes;
      }
      if (prefill.delivery_type) document.getElementById("rf_delivery_type").value = prefill.delivery_type;
      /* ★ 135: 작업오더의 회수·혼합 부속정보를 그대로 채운다(사람이 확인 후 저장). */
      _rfFillDeliveryDetail(prefill.delivery_type_mix, prefill.recall_courier, prefill.recall_product, prefill.delivery_review_fee_mix);
      if (prefill.product_url)  document.getElementById("rf_product_url").value = prefill.product_url;
      const prefillInflowType = document.getElementById("rf_inflow_type_value");
      if (prefillInflowType) prefillInflowType.value = prefill.inflowType === "guide" ? "guide" : "link";

      /* ★ 065: 구매채널(상품 URL 호스트 판정) · 담당자(작업담당 매핑) 자동 선택.
         값이 없으면(판정 불가·랜덤) 아무것도 건드리지 않아 기존처럼 빈 상태로 남는다. */
      if (prefill.channel) _rfPickBtn("channel", prefill.channel);
      if (prefill.manager) _rfPickBtn("manager", prefill.manager);
      /* ★ 087: 작업오더의 리뷰타입(한국어·혼합 문자열) → 표준 key 버튼.
         판정 불가값(실배송·빈박스 = 배송유형)은 ''로 떨어져 [미지정]이 된다 — 틀린 값보다 빈 값. */
      const prefillReviewMix = Array.isArray(prefill.review_type_mix) ? prefill.review_type_mix : (() => {
        try { return JSON.parse(prefill.review_type_mix || '[]'); } catch (_) { return []; }
      })();
      // 작업오더 혼합 수량도 동적 입력칸보다 먼저 보관해, [혼합] 선택 시 그대로 렌더한다.
      window._rfMixOrigin = prefillReviewMix.length ? 'order' : 'empty';
      window._rfOrderReviewTypeMix = prefillReviewMix;   // 🧩 [자동 배분]의 기준(오더 조합)
      _setRecruitGlobalReviewTypeMix(prefillReviewMix);
      if (prefill.review_type) _rfPickBtn("review_type", _rfReviewTypeKey(prefill.review_type));
      /* ★ 127: 작업오더의 체험단 종류 → 공고에 그대로 전파(blog 면 리뷰타입 카드 숨김) */
      window._rfBookingSpec = (prefill.booking && typeof prefill.booking === "object") ? prefill.booking : null;   // ★ 결정 409 — 보기 전용 예약 정보
      window._rfReceiptSpec = (prefill.receipt && typeof prefill.receipt === "object") ? prefill.receipt : null;   // ★ 결정 434 — 보기 전용 매장 정보
      { const _wk = document.getElementById("rf_work_kind"); if (_wk) _wk.value = _rfPrefillWorkKind(prefill.work_kind); _rfApplyWorkKindUi(); }

      /* ★ 065: 연결 탭 자동 선택 — 접수 시 확정된 탭(work_sheet_url 은 제출 필수).
         탭 리네임 대비로 gid 우선 재매칭 후 이름 폴백. 미접수 오더는 값이 없어 그대로 수동. */
      _prefillLinkedTab(prefill);

      /* ★ 상품정보 기본값 = 작업오더 입력값(상품명·결제금액) — 자동수집(fetchProductInfo) 성공 항목만 이후 덮어씀 */
      if (prefill.product_name || prefill.price) {
        const nEl = document.getElementById("rf_product_name"), pEl = document.getElementById("rf_price");
        if (nEl && prefill.product_name) nEl.value = prefill.product_name;
        if (pEl && prefill.price)        pEl.value = prefill.price;
      }
      /* ★ 상품확인용 URL이 있으면 자동수집 1회 시도 — 성공 항목만 덮어쓰고, 실패하면 위 기본값 유지 */
      // ★ 리뷰오더에서 정한 썸네일이 있으면 그대로 싣는다(사람이 고른 값 — 자동수집이 덮지 않는다).
      if (prefill.thumbnail_url) {
        ["rf_thumbnail", "rf_thumb_url"].forEach(i => { const el = document.getElementById(i); if (el) el.value = prefill.thumbnail_url; });
        _syncCampThumbUrlPreview();
      }
      if (prefill.product_url) setTimeout(() => { try { fetchProductInfo({ auto: true }); } catch (_) {} }, 0);

      /* ★ M3: 참여형 자동 프리필 — 작업오더 세부내용 → 발행 폼 스냅샷 (관리자는 확인·수정만) */
      if (prefill.participation && document.getElementById("rf_participation")) {
        const pe = document.getElementById("rf_participation");
        pe.checked = true; onParticipationToggle(true);
        const setV = (i, v) => { const el = document.getElementById(i); if (el && v != null && v !== "") el.value = v; };
        setV("rf_start_date", prefill.start_date);
        window._rfPrefillStart = String(prefill.start_date || "").slice(0, 10);   // 결정 279 — 오더 희망 시작일
        const _skipWeekendsEl = document.getElementById("rf_skip_weekends");
        if (_skipWeekendsEl) _skipWeekendsEl.checked = prefill.skip_weekends === true;
        setV("rf_required_delivery_memo", prefill.required_delivery_memo);   // 결정 287 — 오더의 필수 배송메세지
        rfApplyShippingCoupon(prefill);   // 결제금액 규칙(2026-12-07) — 오더의 배송비 조건·사전 협의 쿠폰
        setV("rf_daily_limit", prefill.daily_limit);
        setV("rf_recruit_total", prefill.recruit_total);
        rfApplyPurchaseTime({ timeRange: prefill.purchase_time || prefill.time_range || "" });
        setV("rf_landing_url", prefill.landing_url);
        setV("rf_wd_product", prefill.wd_product);
        setV("rf_wd_review", prefill.wd_review);
        setV("rf_wd_notes", prefill.wd_notes);
        // 작업오더의 guide_images는 리뷰가이드·특이사항 본문에 HTML로 섞지 않는다.
        // textarea는 글만, 이미지는 해당 칸의 썸네일 스트립으로 분리한다.
        _igSetList("review", prefill.wd_review_images);
        _igSetList("notes", prefill.wd_notes_images);
        const ta = document.getElementById("rf_wd_inflow");
        if (prefill.wd_inflow_html && ta) {
          /* 유입가이드 원본 HTML(서식) 보존: textarea엔 미리보기 텍스트만, 저장 시 미수정이면 원본 그대로
             (textarea 경유 escape가 서식을 파괴하는 것 방지 — 수정하는 순간 평문 모드로 전환).
             🖼 사진은 본문에서 떼어 오른쪽 썸네일로 옮기므로 글을 고쳐도 유지된다. */
          window._wdInflowRawHtml = prefill.wd_inflow_html;
          ta.value = _htmlToPlainPreview(_igLoadInflowHtml(prefill.wd_inflow_html));
          ta.dataset.rawHtml = "1";
          ta.addEventListener("input", () => { ta.dataset.rawHtml = ""; }, { once: true });
          _igRenderAll();
        } else if (prefill.wd_inflow_text) {
          setV("rf_wd_inflow", prefill.wd_inflow_text);
        }
        _igRenderAll();
        /* 🧩 작업오더 상품정보 → 진행상품 표: 옵션 배열이 있으면 그대로, 없으면 텍스트를 줄 단위로 분해 */
        applyProductRowsFromOrder(prefill);
        setV("rf_deadline", prefill.end_date || prefill.deadline);
        onRecruitDatesChange();
        renderPartCheck();
      }
    }
  }

  /* 읽기/쓰기 입력은 숨겨도, 승인 시안의 조작부는 항상 같은 현재 상태를 표시한다. */
  rfSetCashReceipt(!!document.getElementById("rf_cash_receipt_required")?.checked);
  onFeeScheduleToggle(!!document.getElementById("rf_fee_sched_on")?.checked);
  rfSetWeekendPolicy(!!document.getElementById("rf_skip_weekends")?.checked);
  rfSetMultiAccount(!!document.getElementById("rf_multi_account")?.checked);
  rfSetInflowType(document.getElementById("rf_inflow_type_value")?.value || "link", null, { silent: true });
  syncRecruitProductMainUrl();
  modal.classList.remove("hidden");
  modal.style.display = "";
  // 배경 작업 화면은 고정하고, 모집공고 모달의 중앙 편집 영역만 스크롤한다.
  // 닫을 때 클래스를 제거해 다른 화면의 스크롤 동작에는 영향을 남기지 않는다.
  document.body.classList.add("rf-recruit-modal-open");

  /* 미리보기 항상 자동 렌더링 */
  _previewOpen = true;
  _rfPvRetry();   // 결정 558 — 지난번에 휴대폰 틀을 못 세웠으면 이번에 다시 시도
  _renderPreview();
  _attachPreviewListeners();

  /* 🧹 4칸 정리 도우미(개선 ③·④) — 신규 프리필·기발행 스냅샷 모두 열리는 순간 같은 감지가 돈다 */
  try { renderRecruitFieldCleanup(); } catch (_) { /* 감지 실패가 모달을 막으면 안 된다 */ }

  /* 🔗 연결 탭이 비어 있으면 사유 + 제목 유사도 추천을 띄운다(선택돼 있으면 아무것도 안 뜬다) */
  try { _rfBindTitleSuggest(); _rfRefreshLinkedTabNote(); } catch (_) { /* 안내 실패가 모달을 막으면 안 된다 */ }

  /* 🚀 작업 시작 설정 줄 — 접수 직후 마무리할 칸만 짚는다(경고 전용, 저장을 막지 않는다) */
  try { _rfBindStartCheck(); renderRecruitStartCheck(); } catch (_) { /* 안내 실패가 모달을 막으면 안 된다 */ }
}

// 상품확인용 URL에서 썸네일/상품명/가격 가져오기 (OG/JSON-LD)
// opts.auto=true — 작업오더 프리필 직후 자동 1회 시도(조용한 실패 문구). 성공 "항목만" 덮어쓰고
// 실패·누락 항목은 기존 값(작업오더 기본값·직접 업로드 썸네일 등)을 유지한다.
async function fetchProductInfo(opts) {
  const auto = !!(opts && opts.auto);
  const url = (document.getElementById("rf_product_url").value || "").trim();
  if (!url) { if (!auto) showToast("상품 URL을 입력하세요.", true); return; }
  if (!/^https?:\/\//i.test(url)) { if (!auto) showToast("http(s):// 로 시작하는 URL을 입력하세요.", true); return; }
  showToast("상품 정보 가져오는 중...");
  try {
    const r = await gasPost({ action: "productPreview", url });
    const has = r && (r.thumbnail || r.name || r.price);
    const nEl = document.getElementById("rf_product_name");
    const pEl = document.getElementById("rf_price");
    if (has) {
      // ★ 리뷰 #10: 자동추출이 빈 값으로 직접 업로드 썸네일을 덮지 않게
      // 자동 1회 시도는 이미 채워진 썸네일(작업오더 지정·직접 업로드)을 덮지 않는다.
      const _hasThumb = !!(document.getElementById("rf_thumbnail")?.value || "").trim();
      if (r.thumbnail && !(auto && _hasThumb)) {
        document.getElementById("rf_thumbnail").value = r.thumbnail;
        const _thumbUrl = document.getElementById("rf_thumb_url");
        if (_thumbUrl) _thumbUrl.value = r.thumbnail;
        _syncCampThumbUrlPreview();
      }
      // ★ 성공 항목만 덮어씀 — 누락 항목은 작업오더 기본값 등 기존 값 유지
      if (r.name)  nEl.value = r.name;
      if (r.price) pEl.value = r.price;
      // 공고 제목이 비어 있으면 상품명으로 채움
      const t = document.getElementById("rf_title");
      if (t && !t.value.trim() && r.name) { t.value = r.name; _renderPreview && _renderPreview(); }
      showToast((r.mall || "") + " 상품정보를 가져왔습니다.");
    } else {
      // 기존 값(작업오더 기본값)이 있으면 값을 유지하고 안내합니다.
      const hasBase = !!((nEl && nEl.value) || (pEl && pEl.value));
      showToast(hasBase
        ? "상품정보 자동수집 실패 — 작업오더에 입력된 상품명/가격을 유지합니다."
        : ((r && r.hint) || "상품 정보를 가져오지 못했습니다. 수동 입력하세요."), true);
    }
  } catch (e) {
    const nEl = document.getElementById("rf_product_name");
    const pEl = document.getElementById("rf_price");
    const hasBase = !!((nEl && nEl.value) || (pEl && pEl.value));
    showToast(hasBase ? "상품정보 자동수집 실패 — 작업오더에 입력된 상품명/가격을 유지합니다." : _irFail("상품 정보를 가져오지 못했습니다", e, "수동으로 입력해 주세요."), true);
  }
}

function closeRecruitModal() {
  _rcpWindowReset();   // ★ 결정 459 — 칸 비움+창 세대
  const modal = document.getElementById("recruitModal");
  window.RecruitModal?.closeStartDateCalendar?.();
  modal.classList.add("hidden");
  modal.style.display = "none";
  document.body.classList.remove("rf-recruit-modal-open");
  _recruitEditId = null;
  _woPrefillOrderId = null;
}

/* ═══════════════════════════════════════
   채널/담당자 버튼 선택 (공통)
═══════════════════════════════════════ */
function selectRfBtn(group, btn) {
  if (group === 'channel' && typeof rfDualSelect === "function" && !rfDualSelect(btn.dataset.val)) return;
  /* 같은 그룹 버튼만 비활성화 */
  const container = btn.closest('#rf_channel_btns, #rf_manager_btns, #rf_transfer_bank_btns, #rf_review_type_btns');
  if (container) {
    container.querySelectorAll('button').forEach(b => b.classList.remove('active'));
  } else {
    /* fallback: data-group 속성으로 구분 */
    document.querySelectorAll(`.rchan-btn[data-group="${group}"]`).forEach(b => b.classList.remove('active'));
  }
  btn.classList.add('active');
  const val = btn.dataset.val;

  if (group === 'channel') {
    document.getElementById('rf_channel').value = val;
    const customInput = document.getElementById('rf_channel_custom');
    const customWrap = document.getElementById('rf_channel_custom_wrap');
    const isCustom = val === '직접입력';
    // 컴팩트 모달은 hidden 속성을 사용한다. style.display만 바꾸면 hidden의
    // !important 규칙에 막혀 작업오더에서 온 실제 채널명이 보이지 않는다.
    if (customWrap) customWrap.hidden = !isCustom;
    if (customInput) {
      customInput.hidden = !isCustom;
      customInput.style.display = isCustom ? '' : 'none';
      if (!isCustom) customInput.value = '';
    }
    syncRecruitAutomaticBadges();
  } else if (group === 'manager') {
    document.getElementById('rf_manager').value = val;
  } else if (group === 'transfer_bank') {
    /* ★ 086: 빈 값 = 자동(작업오더 물건비 판정). 서버에서 ''는 NULL 로 되돌아간다. */
    const el = document.getElementById('rf_transfer_bank');
    if (el) el.value = val || '';
    _rfAdvPayoutHint(val || '');   // 결정 247 — 업체입금이면 무엇이 바뀌는지·위험을 안내 줄에 말한다
  } else if (group === 'review_type') {
    /* ★ 087: 빈 값 = 미지정. 서버에서 ''는 NULL(해제)로 해석된다(CASE 센티널). */
    const el = document.getElementById('rf_review_type');
    if (el) el.value = val || '';
    syncRecruitReviewTypeMix();
    syncRecruitAutomaticBadges();
  }
}

const RF_REVIEW_MIX_TYPES = ['photo', 'text', 'confirm', 'star'];

/** 동적으로 렌더되는 혼합 입력칸의 프리필 원본. 유효 키·양수 수량만 보관한다. */
function _setRecruitGlobalReviewTypeMix(mix) {
  const byType = new Map();
  (Array.isArray(mix) ? mix : []).forEach((entry) => {
    const type = String(entry?.type || '');
    const quantity = Math.max(0, Math.floor(Number(entry?.quantity) || 0));
    if (RF_REVIEW_MIX_TYPES.includes(type) && quantity > 0) byType.set(type, quantity);
  });
  window._rfGlobalReviewTypeMix = RF_REVIEW_MIX_TYPES
    .filter((type) => byType.has(type))
    .map((type) => ({ type, quantity: byType.get(type) }));
}

/* 유형 라벨 한 곳 — 행 패널과 전역 카드가 같은 이름을 쓴다 */
const RF_MIX_LABEL = { photo: '포토', text: '텍스트', confirm: '구매확정', star: '별점' };

/**
 * 🧩 선택지 리뷰 조합 패널 — 유입가이드 패널(`_ugBuild`)과 **같은 규격**으로 행 아래에 접힌다.
 * ★ 값의 진실원본은 종전 그대로 `row.dataset.reviewTypeMix`(`_read/_writeOptionReviewMix`) —
 *   저장 경로(`readOptRows`)가 그 값을 그대로 싣는다(새 저장소 0).
 */
function _mxBuild(row) {
  const box = document.createElement('div');
  box.className = 'rf-mx';
  const head = document.createElement('div');
  head.className = 'rf-mx-h';
  const ttl = document.createElement('span');
  ttl.className = 'rf-mx-ttl';
  ttl.textContent = '리뷰 조합';
  const base = document.createElement('span');
  base.className = 'rf-mx-base';
  const auto = document.createElement('button');
  auto.type = 'button';
  auto.className = 'rf-mx-auto';
  auto.textContent = '자동 배분';
  auto.onclick = () => _mxAuto(row);
  head.append(ttl, base, auto);
  const grid = document.createElement('div');
  grid.className = 'rf-mx-grid';
  RF_REVIEW_MIX_TYPES.forEach((type) => {
    const label = document.createElement('label');
    const nm = document.createElement('span');
    nm.textContent = RF_MIX_LABEL[type];
    const inp = document.createElement('input');
    inp.type = 'number'; inp.min = '0'; inp.inputMode = 'numeric';
    inp.dataset.mxType = type;
    inp.value = String(_mixQuantity(_readOptionReviewMix(row), type));
    inp.addEventListener('focus', () => { if (inp.value === '0') inp.value = ''; });
    inp.addEventListener('input', () => {
      window._rfMixOrigin = '';       // 사람이 고친 순간부터는 사람이 정한 값
      _writeOptionReviewMix(row, RF_REVIEW_MIX_TYPES.map((k) => ({
        type: k,
        quantity: Number(grid.querySelector(`[data-mx-type="${k}"]`)?.value) || 0,
      })));
      /* ★ 패널을 다시 그리지 않는다 — 입력칸 DOM 을 새로 만들면 조합 중이던 숫자·커서를 잃는다.
         접이줄 글자와 균형바만 갈아끼운다(유입가이드 `_ugMark` 와 같은 규율). */
      _mxMark(row);
      if (typeof syncRecruitReviewTypeMix === 'function') syncRecruitReviewTypeMix();
    });
    label.append(nm, inp);
    grid.appendChild(label);
  });
  const bal = document.createElement('div');
  bal.className = 'rf-mx-bal';
  box.append(head, grid, bal);
  return box;
}

/** 작업오더 전체 조합 비율로 그 줄 인원을 나눠 담는다(제안까지 — 사람이 고칠 수 있다) */
function _mxAuto(row) {
  const q = Math.max(0, Number(row.querySelector('.rf-opt-rt')?.value) || 0);
  if (q <= 0) { if (typeof showToast === 'function') showToast('인원을 먼저 입력해주세요.'); return; }
  const src = (window._rfOrderReviewTypeMix || window._rfGlobalReviewTypeMix || []);
  const w = RF_REVIEW_MIX_TYPES.map((t) => {
    const hit = src.find((x) => x && x.type === t);
    return Math.max(0, Number(hit?.quantity) || 0);
  });
  const tot = w.reduce((a, b) => a + b, 0);
  if (!tot) { if (typeof showToast === 'function') showToast('기준이 될 작업오더 조합이 없습니다 — 직접 입력해주세요.'); return; }
  const raw = w.map((x) => q * x / tot);
  const base = raw.map(Math.floor);
  let rest = q - base.reduce((a, b) => a + b, 0);
  raw.map((v, i) => [v - base[i], i]).sort((a, b) => b[0] - a[0])
    .forEach(([, i], k) => { if (k < rest) base[i] += 1; });
  _writeOptionReviewMix(row, RF_REVIEW_MIX_TYPES.map((t, i) => ({ type: t, quantity: base[i] })));
  const box = row.closest('.rf-unit')?.querySelector('.rf-mx');
  if (box) RF_REVIEW_MIX_TYPES.forEach((t, i) => {
    const el = box.querySelector(`[data-mx-type="${t}"]`);
    if (el) el.value = String(base[i]);
  });
  _mxMark(row);
  if (typeof syncRecruitReviewTypeMix === 'function') syncRecruitReviewTypeMix();
}

/** 접이줄 글자 + 균형바 — 접혀 있어도 상태가 보이게(유입가이드 `_ugMark` 와 대칭) */
function _mxMark(row) {
  const unitEl = row && row.closest ? row.closest('.rf-unit') : null;
  if (!unitEl) return;
  const q = Math.max(0, Number(row.querySelector('.rf-opt-rt')?.value) || 0);
  const mix = _readOptionReviewMix(row);
  const v = _mixVerdict(_reviewMixKey(row), q, mix);
  const parts = RF_REVIEW_MIX_TYPES
    .filter((t) => _mixQuantity(mix, t) > 0)
    .map((t) => `${RF_MIX_LABEL[t]} ${_mixQuantity(mix, t)}`);
  const cta = unitEl.querySelector('.rf-mx-cta');
  if (cta) {
    cta.classList.toggle('ok', v.ok);
    cta.classList.toggle('ng', !v.ok && v.kind === 'bad');
    const st = cta.querySelector('.rf-ug-cta-st');
    if (st) st.textContent = v.ok ? `✓ ${parts.join(' · ')}` : (parts.length ? `⚠ ${parts.join(' · ')} — ${v.short}` : `⚠ ${v.short}`);
    cta.title = v.ok ? '이 선택지의 리뷰 조합이 인원과 맞습니다' : '눌러서 유형별 인원을 입력하세요';
  }
  const box = unitEl.querySelector('.rf-mx');
  if (box) {
    const base = box.querySelector('.rf-mx-base');
    if (base) base.textContent = q > 0 ? `기준 · 인원 ${q}명` : '인원 미입력';
    const bal = box.querySelector('.rf-mx-bal');
    if (bal) {
      bal.className = `rf-mx-bal ${v.ok ? 'ok' : (v.kind === 'warn' ? 'warn' : 'ng')}`;
      bal.textContent = v.ok ? `합계 ${v.sum}명 · 인원 ${q}명과 딱 맞습니다.` : `합계 ${v.sum}명 · ${v.short}${v.kind === 'bad' ? ' — 저장불가' : ''}`;
    }
  }
}
/** 표 전체 접이줄 갱신(인원·이름이 바뀌면 판정이 달라진다) */
function _mxMarkAll() {
  document.querySelectorAll('#rf_opt_rows .rf-opt-row').forEach((r) => _mxMark(r));
}

/* ★ 조합을 받을 줄 = 저장이 옵션으로 만드는 줄(활성분). `_optUnitEntries` 단일 출처. */
function _reviewMixRows() {
  return _optUnitEntries({ activeOnly: true }).map((e) => e.row);
}
/* 그 줄이 저장될 때의 키 — 서버 오류 문구가 이 이름으로 나오므로 화면도 같은 이름을 쓴다 */
function _reviewMixKey(row) {
  const hit = _optUnitEntries({ activeOnly: true }).find((e) => e.row === row);
  return hit ? hit.optKey : '';
}

function _readOptionReviewMix(row) {
  try {
    const parsed = JSON.parse(row?.dataset.reviewTypeMix || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function _writeOptionReviewMix(row, mix) {
  if (row) row.dataset.reviewTypeMix = JSON.stringify(RF_REVIEW_MIX_TYPES.map((type) => {
    const hit = (mix || []).find((entry) => entry?.type === type);
    return { type, quantity: Math.max(0, Math.floor(Number(hit?.quantity) || 0)) };
  }).filter((entry) => entry.quantity > 0));
}

function getRecruitOptionReviewTypeMix() {
  return _optUnitEntries({ activeOnly: true }).map(({ row, optKey }) => ({
    optKey,
    recruitTotal: Math.max(0, Number(row.querySelector('.rf-opt-rt')?.value) || 0),
    reviewTypeMix: _readOptionReviewMix(row),
  }));
}

function _isOptionReviewMix() {
  return _prodMode() === 'opt' && _reviewMixRows().length > 0;
}

function _mixQuantity(mix, type) {
  const hit = (mix || []).find((entry) => entry?.type === type);
  return Math.max(0, Math.floor(Number(hit?.quantity) || 0));
}

/**
 * 선택지 한 줄의 조합 판정 — **접이줄 표시·패널 균형바·저장 검증이 같은 함수**를 본다.
 * 사본을 두면 "줄은 초록인데 저장은 거부"가 된다.
 * `error` 문구는 서버(`validateOptionReviewTypeMix`)가 돌려주는 것과 같은 뜻으로 적는다.
 */
function _mixVerdict(optKey, quota, mix) {
  const list = Array.isArray(mix) ? mix : [];
  const sum = list.reduce((t, r) => t + (Number(r?.quantity) || 0), 0);
  const used = list.filter((r) => (Number(r?.quantity) || 0) > 0).length;
  const q = Math.max(0, Math.floor(Number(quota) || 0));
  const name = String(optKey || '').trim() || '이름 없음';
  if (q <= 0) return { ok: false, kind: 'warn', short: '인원을 먼저 입력해주세요.', error: `옵션 ${name}의 인원을 먼저 입력해주세요.`, sum };
  if (sum === 0)  return { ok: false, kind: 'bad', short: '미입력', error: `옵션 ${name}에 두 가지 이상 리뷰방식을 입력해주세요.`, sum };
  if (used < 2)   return { ok: false, kind: 'bad', short: '두 가지 이상 유형이 필요합니다', error: `옵션 ${name}에 두 가지 이상 리뷰방식을 입력해주세요.`, sum };
  if (sum !== q)  return { ok: false, kind: 'bad',
    short: sum > q ? `인원 ${q}명보다 ${sum - q}명 초과` : `인원 ${q}명보다 ${q - sum}명 부족`,
    error: `옵션 ${name}의 리뷰 조합 합계를 옵션인원 ${q}명과 일치시켜주세요.`, sum };
  return { ok: true, kind: 'ok', short: '', error: '', sum };
}

function _reviewMixTotalLabel(sum, expected, optionMode) {
  return optionMode
    ? `합계 ${sum}명 / 옵션인원 ${expected}명`
    : `합계 ${sum}명 / 총모집인원 ${expected}명`;
}

/** 이 카드가 맞춰야 하는 인원 — 전역(옵션 없는 작업)은 총모집인원, 옵션 모드는 그 옵션의 인원.
 *  ★ 기준값의 단일 출처다. 카드를 만든 시점 값(dataset.expected)을 그대로 재사용하면
 *    총인원이 바뀌거나 다른 공고를 열었을 때 "합계 0명 / 총모집인원 500명"처럼
 *    화면과 저장 검증(validateRecruitReviewTypeMix)이 서로 다른 기준을 말한다(실측 사고). */
function _reviewMixExpectedFor(rows, optionMode, index) {
  if (optionMode) return Math.max(0, Number(rows[index]?.querySelector('.rf-opt-rt')?.value) || 0);
  return Math.max(0, Number(document.getElementById('rf_recruit_total')?.value) || 0);
}

/** 혼합 카드의 렌더 캐시를 비운다 — 모달 DOM 은 페이지당 한 번만 마운트돼 재사용되므로
 *  캐시를 지우지 않으면 다음 공고를 열어도 이전 공고의 수량·기준값이 그대로 남는다. */
function resetRecruitReviewMixRender() {
  const root = document.getElementById('rf_review_mix_rows');
  if (!root) return;
  delete root.dataset.signature;
  root.innerHTML = '';
}

function renderRecruitOptionReviewMix() {
  const root = document.getElementById('rf_review_mix_rows');
  if (!root) return;
  const optionMode = _isOptionReviewMix();
  const rows = optionMode ? _reviewMixRows() : [];
  /* ★ 지문에 기준 인원을 포함한다 — 종전 전역 지문은 상수 'global' 이라
     총인원이 바뀌어도 카드가 다시 그려지지 않았다(기준값 고착). */
  const signature = optionMode
    ? rows.map((row, index) => `${index}:${row.querySelector('.rf-opt-name')?.value || ''}:${row.querySelector('.rf-opt-rt')?.value || 0}`).join('|')
    : `global:${_reviewMixExpectedFor(rows, optionMode, -1)}`;
  if (root.dataset.signature === signature) {
    root.querySelectorAll('[data-rf-review-mix-card]').forEach((box) => {
      const sum = Array.from(box.querySelectorAll('[data-mix-type]')).reduce((total, input) => total + (Number(input.value) || 0), 0);
      const expected = _reviewMixExpectedFor(rows, optionMode, Number(box.dataset.rfReviewMixCard));
      box.dataset.expected = String(expected);
      const total = box.querySelector('.mixed-review-total');
      if (total) {
        total.textContent = _reviewMixTotalLabel(sum, expected, optionMode);
        total.classList.toggle('is-invalid', sum !== expected);
      }
    });
    return;
  }
  root.dataset.signature = signature;
  root.innerHTML = '';

  const cards = optionMode ? rows.map((row, index) => ({
    row,
    index,
    label: String(row.querySelector('.rf-opt-name')?.value || '').trim() || '옵션명 입력 필요',
    expected: _reviewMixExpectedFor(rows, optionMode, index),
    mix: _readOptionReviewMix(row),
  })) : [{
    row: null,
    index: -1,
    label: '전체 모집',
    expected: _reviewMixExpectedFor(rows, optionMode, -1),
    mix: window._rfGlobalReviewTypeMix || [],
  }];

  cards.forEach((card) => {
    const box = document.createElement('div');
    box.className = 'mixed-review-card';
    box.dataset.rfReviewMixCard = String(card.index);
    box.dataset.expected = String(card.expected);
    const head = document.createElement('div');
    head.className = 'mixed-review-heading';
    const title = document.createElement('strong');
    title.textContent = card.label;
    const total = document.createElement('span');
    total.className = 'mixed-review-total';
    head.append(title, total);
    const grid = document.createElement('div');
    grid.className = 'mixed-review-grid';
    RF_REVIEW_MIX_TYPES.forEach((type) => {
      const label = document.createElement('label');
      const typeLabel = document.createElement('span');
      typeLabel.className = 'mixed-review-type-label';
      typeLabel.textContent = ({ photo: '포토', text: '텍스트', confirm: '구매확정', star: '별점' })[type];
      const input = document.createElement('input');
      input.type = 'number'; input.min = '0'; input.inputMode = 'numeric'; input.value = String(_mixQuantity(card.mix, type));
      input.dataset.mixType = type;
      input.addEventListener('focus', () => {
        if (input.value === '0') input.value = '';
      });
      input.addEventListener('input', () => {
        window._rfMixOrigin = '';   // 사람이 고친 순간부터는 사람이 정한 값 — 출처 안내를 지운다
        const next = RF_REVIEW_MIX_TYPES.map((key) => ({ type: key, quantity: Number(grid.querySelector(`[data-mix-type="${key}"]`)?.value) || 0 }));
        if (card.row) _writeOptionReviewMix(card.row, next);
        else window._rfGlobalReviewTypeMix = next.filter((entry) => entry.quantity > 0);
        syncRecruitReviewTypeMix();
      });
      label.append(typeLabel, input);
      grid.appendChild(label);
    });
    box.append(head, grid);
    root.appendChild(box);
    const sum = card.mix.reduce((totalValue, entry) => totalValue + (Number(entry.quantity) || 0), 0);
    total.textContent = _reviewMixTotalLabel(sum, card.expected, optionMode);
    total.classList.toggle('is-invalid', sum !== card.expected);
  });
}

/**
 * 혼합 조합의 출처 안내 — 조용한 대체 금지.
 *  · 'order' = 공고에 저장된 조합이 없어 **연결 작업오더 값을 불러왔다**(저장해야 반영된다)
 *  · 'empty' = 작업오더에도 조합이 없다 → 직접 입력해야 저장할 수 있다(저장 검증이 막는다)
 * ★ 사람이 숫자를 고치면 안내를 지운다 — 그 순간부터는 사람이 정한 값이다.
 */
function _renderReviewMixOriginNote() {
  const root = document.getElementById('rf_review_mix');
  if (!root) return;
  let box = document.getElementById('rf_review_mix_note');
  const origin = window._rfMixOrigin || '';
  if (!origin) { if (box) box.remove(); return; }
  if (!box) {
    box = document.createElement('div');
    box.id = 'rf_review_mix_note';
    box.style.cssText = 'margin-bottom:6px;padding:5px 7px;border-radius:6px;font-size:11px;font-weight:700;line-height:1.5';
    root.insertBefore(box, root.firstChild);
  }
  if (origin === 'order') {
    /* ★★ 합계가 총인원과 다르면 **저장이 막힌다**(validateRecruitReviewTypeMix) —
       그런데도 "저장하면 반영됩니다"라고 말하면 화면이 거짓말을 한다(실측: 작업오더 조합
       포토 70 + 텍스트 30 = 100건인데 총건수는 300건). 사실과 다음 행동을 말한다. */
    const _mix = (typeof getRecruitReviewTypeMix === 'function') ? getRecruitReviewTypeMix() : [];
    const _sum = _mix.reduce((t, r) => t + (Number(r.quantity) || 0), 0);
    const _exp = Math.max(0, Number(document.getElementById('rf_recruit_total')?.value) || 0);
    if (_exp > 0 && _sum !== _exp) {
      box.style.background = '#FFFBEB'; box.style.color = '#92400E'; box.style.border = '1px solid #FCD34D';
      box.textContent = '작업오더 조합(합계 ' + _sum.toLocaleString() + '건)이 총건수 '
        + _exp.toLocaleString() + '건과 달라 그대로 저장할 수 없습니다 — 총건수에 맞춰 조정해주세요.';
      return;
    }
    box.style.background = '#ECFDF5'; box.style.color = '#065F46'; box.style.border = '1px solid #6EE7B7';
    box.textContent = '작업오더에 적힌 리뷰 조합을 불러왔습니다 — 확인 후 저장하면 공고에 반영됩니다.';
  } else {
    box.style.background = '#FFFBEB'; box.style.color = '#92400E'; box.style.border = '1px solid #FCD34D';
    box.textContent = '이 공고에는 리뷰 조합이 저장되어 있지 않고 작업오더에도 없습니다 — 유형별 인원을 직접 입력해주세요.';
  }
}

function getRecruitReviewTypeMix() {
  if (_isOptionReviewMix()) {
    const sums = new Map();
    getRecruitOptionReviewTypeMix().forEach((option) => option.reviewTypeMix.forEach((entry) => {
      sums.set(entry.type, (sums.get(entry.type) || 0) + entry.quantity);
    }));
    return [...sums.entries()].map(([type, quantity]) => ({ type, quantity })).filter((entry) => entry.quantity > 0);
  }
  return RF_REVIEW_MIX_TYPES.map((type) => {
    const el = document.querySelector(`#rf_review_mix [data-mix-type="${type}"]`);
    return { type, quantity: Math.max(0, Math.floor(Number(el?.value) || 0)) };
  }).filter(({ quantity }) => quantity > 0);
}

/** 혼합을 선택한 경우에만 조합 행을 보인다. 선택별 설명문 대신 현재 조합을 직접 보여준다. */
function syncRecruitReviewTypeMix() {
  const root = document.getElementById('rf_review_mix');
  const composer = document.getElementById('rf_mixed_review_composer');
  const reviewType = document.getElementById('rf_review_type')?.value || '';
  if (!root) return [];
  const visible = reviewType === 'mixed';
  root.style.display = visible ? '' : 'none';
  if (composer) { composer.hidden = !visible; composer.classList.toggle('is-visible', visible); }
  /* ★ 접이줄은 **혼합 + 옵션 원장을 만드는 모드**일 때만 — 그 밖에서는 여기서 적어도
     `readOptRows` 가 빈 배열이라 저장되지 않는다(조용한 소실 금지, 유입가이드 줄과 같은 규율). */
  const optWrap = document.getElementById('rf_opt_wrap');
  const rowMode = visible && _isOptionReviewMix();
  if (optWrap) optWrap.classList.toggle('rf-mx-on', rowMode);
  if (rowMode) _mxMarkAll();
  /* 행별로 받는 동안에는 전역 카드를 그리지 않는다 — 두 곳에서 받으면 값이 갈린다 */
  if (visible && !rowMode) { renderRecruitOptionReviewMix(); _renderReviewMixOriginNote(); }
  else if (visible) { resetRecruitReviewMixRender(); _renderReviewMixOriginNote(); }
  const mix = getRecruitReviewTypeMix();
  const sum = mix.reduce((total, row) => total + row.quantity, 0);
  const expected = Math.max(0, Number(document.getElementById('rf_recruit_total')?.value) || 0);
  const totalEl = document.getElementById('rf_review_mix_total');
  if (totalEl && !_isOptionReviewMix()) {
    totalEl.textContent = `합계 ${sum}명 · 총인원 ${expected}명`;
    totalEl.style.color = reviewType === 'mixed' && sum !== expected ? 'var(--danger,#EF4444)' : 'var(--t3,#64748B)';
  }
  syncRecruitAutomaticBadges();
  return mix;
}

function validateRecruitReviewTypeMix() {
  const reviewType = document.getElementById('rf_review_type')?.value || '';
  if (reviewType !== 'mixed') return '';
  const mix = syncRecruitReviewTypeMix();
  if (_isOptionReviewMix()) {
    for (const option of getRecruitOptionReviewTypeMix()) {
      const v = _mixVerdict(option.optKey, option.recruitTotal, option.reviewTypeMix);
      if (!v.ok) return v.error;
    }
    return '';
  }
  const expected = Math.max(0, Number(document.getElementById('rf_recruit_total')?.value) || 0);
  const sum = mix.reduce((total, row) => total + row.quantity, 0);
  if (mix.length < 2) return '혼합 리뷰는 두 가지 이상 유형의 수량을 입력해주세요.';
  if (expected <= 0) return '혼합 리뷰는 총인원을 먼저 설정해주세요.';
  if (sum !== expected) return `리뷰 조합 합계(${sum}명)를 총인원(${expected}명)과 일치시켜주세요.`;
  return '';
}

/* 작업오더가 넘겨준 한국어 리뷰타입 → 표준 key.
   ★ 판정의 진짜 단일 출처는 서버 `utils/reviewType.js` 이고 저장 시 서버가 다시 정규화한다.
     여기 있는 건 **프리필로 어느 버튼을 누를지** 고르기 위한 최소 표다 —
     회귀가드가 이 라벨 목록이 서버 REVIEW_TYPES 와 같은지 고정한다(workManager 사본 규율). */
const RF_REVIEW_TYPE_LABELS = [
  ['photo', '포토'], ['text', '텍스트'], ['confirm', '구매확정'], ['star', '별점'], ['mixed', '혼합'],
];
function _rfReviewTypeKey(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  if (RF_REVIEW_TYPE_LABELS.some(([k]) => k === s)) return s;   // 이미 key
  if (/혼합|믹스/.test(s)) return 'mixed';                       // ★ 혼합 먼저(문자열에 '포토'가 함께 들어 있다)
  if (/구매\s*확정/.test(s)) return 'confirm';
  if (/포토|사진/.test(s)) return 'photo';
  if (/별점|평점/.test(s)) return 'star';
  if (/텍스트/.test(s)) return 'text';
  return '';                                                     // 실배송·빈박스 = 배송유형이지 리뷰타입이 아니다
}

function selectChannel(btn) { selectRfBtn('channel', btn); }  /* 하위 호환 */


/* ═══════════════════════════════════════
   🚀 작업 시작 설정 — 접수 직후 사람이 마무리해야 하는 칸만 짚는다
   (사용자 확정 2026-08-21: 접수하기 → 모집공고 두 단계로 합침)

   ★★ 판정은 이 함수 **한 곳**이고 재료는 화면의 그 칸 자체다 — 별도 상태를 두면
      "칩은 초록인데 저장하면 빈 값"으로 갈린다.
   ★★ **막지 않는다**(경고 전용) — 여기서 미입력을 세도 저장은 그대로 된다.
   ★★ **필수인데 비어 있는 칸만 그린다**(사용자 확정 2026-08-25) — '현금영수증 발행 안 함'·
      '다계정 미허용'·'안내배지 1개'·'팀채팅방'은 전부 **정상 값**이라 미설정으로 단정할 수 없고,
      그 값들을 줄에 늘어놓으면 정작 손봐야 하는 칸(입금명)이 그 사이에 묻힌다.
      → `required` 인 칸이 비었을 때만 칩을 그리고, 그런 칸이 없으면 **줄 자체를 감춘다**.
   ★★ **팀채팅방은 필수가 아니다**(사용자 확정 2026-08-25) — 저장(`saveRecruitPostImpl`)도 서버도
      이 값을 요구하지 않으므로 required 로 두면 "빨갛게 뜨는데 없어도 저장되는" 거짓 신호가 된다.
      폼의 `*` 표시와 왼쪽 레일 판정(`_railMark('link')`)에서도 **같이** 뺐다 — 한 곳만 빼면 화면이 갈린다.
   ★ 필수 여부의 단일 출처는 `RF_START_ITEMS[].required` — `miss` 를 손으로 적지 않는다.
   ★ 게시된 공고를 수정할 때는 뜨지 않는다(신규 발행 또는 게시 전 공고에서만).
═══════════════════════════════════════ */
const RF_START_ITEMS = [
  { k: "transfer_memo", label: "입금명",   el: "rf_transfer_memo", required: true },
  { k: "badges",        label: "안내배지", el: "rf_badge_input" },
  { k: "cash_receipt",  label: "현금영수증", el: "rf_cashrcpt_toggle" },
  { k: "multi_account", label: "참여 방식", el: "rf_multi_account_toggle" },
  { k: "chat_url",      label: "팀채팅방", el: "rf_chat_url" },   /* 필수 아님(2026-08-25) */
];

/** 각 항목의 현재 상태 — { k, label, value, miss } */
function _rfStartState() {
  const v = id => String(document.getElementById(id)?.value || "").trim();
  const memo = v("rf_transfer_memo");
  const chat = v("rf_chat_url");
  const cash = !!document.getElementById("rf_cash_receipt_required")?.checked;
  const multi = !!document.getElementById("rf_multi_account")?.checked;
  const nBadge = Array.isArray(_recruitBadges) ? _recruitBadges.length : 0;
  const req = k => !!(RF_START_ITEMS.find(x => x.k === k) || {}).required;   /* 필수 여부 단일 출처 */
  return [
    { k: "transfer_memo", label: "입금명",     value: memo || "미입력", miss: req("transfer_memo") && !memo },
    { k: "badges",        label: "안내배지",   value: nBadge ? (nBadge + "개") : "없음", miss: req("badges") && !nBadge },
    { k: "cash_receipt",  label: "현금영수증", value: cash ? "발행" : "발행 안 함", miss: false },
    { k: "multi_account", label: "참여 방식", value: multi ? "타계정 허용" : "1인 1회", miss: false },
    { k: "chat_url",      label: "팀채팅방",   value: chat ? "입력됨" : "미입력", miss: req("chat_url") && !chat },
  ];
}

/** 이 모달에서 줄을 보여줄 것인가 — 신규 발행이거나 아직 게시 전(draft)일 때만. */
function _rfStartVisible() {
  if (!_recruitEditId) return true;
  return String(document.getElementById("rf_status")?.value || "") !== "active";
}

function renderRecruitStartCheck() {
  const box = document.getElementById("rf_startcheck");
  if (!box) return;
  if (!_rfStartVisible()) { box.hidden = true; return; }
  const st = _rfStartState();
  /* ★ 필수인데 비어 있는 칸만 그린다 — 정상 값(발행 안 함·미허용·배지 N개·팀채팅방)은 표기하지 않는다.
     인덱스(i)는 그대로 넘겨야 rfStartGo 가 RF_START_ITEMS 의 그 칸을 찾는다(먼저 map 하고 거른다). */
  const miss = st.map((x, i) => ({ x, i })).filter(o => o.x.miss);
  if (!miss.length) { box.hidden = true; return; }   // 손볼 것이 없으면 줄 자체를 감춘다
  box.hidden = false;
  box.className = "rf-startcheck";
  box.innerHTML = miss.map(o => `<button type="button" class="scc miss" onclick="rfStartGo(${o.i})"`
    + ` title="${escHtml(o.x.label)} 칸으로 이동합니다">${escHtml(o.x.label)} <b>${escHtml(o.x.value)}</b></button>`).join("");
}

/** 칩 클릭 → 그 칸으로 스크롤 + 포커스. ★ onclick 은 **인덱스만**(외부 문자열 보간 0). */
function rfStartGo(i) {
  const it = RF_START_ITEMS[i];
  if (!it) return;
  const el = document.getElementById(it.el);
  if (!el) return;
  const row = el.closest(".form-row") || el;
  try { row.scrollIntoView({ block: "center", behavior: "smooth" }); } catch (_) { row.scrollIntoView(); }
  if (typeof el.focus === "function") { try { el.focus({ preventScroll: true }); } catch (_) { el.focus(); } }
}

/* 값이 바뀌면 줄도 따라간다 — 편집 영역에 **위임 1회**(입력칸 DOM 을 다시 만들지 않으므로
   한글 IME 조합이 깨지지 않는다). 토글 버튼은 click 으로도 들어온다. */
let _rfStartBound = false;
function _rfBindStartCheck() {
  if (_rfStartBound) return;
  const host = document.getElementById("recruitModal");
  if (!host) return;
  _rfStartBound = true;
  const refresh = () => { try { renderRecruitStartCheck(); } catch (_) {} };
  // 캡처 단계에서 받는다. 다른 편집기 핸들러가 bubble 단계에서 전파를 멈춰도
  // 상단의 안내가 화면의 실제 입력값보다 뒤처지지 않게 한다.
  host.addEventListener("input", refresh, true);
  host.addEventListener("change", refresh, true);
  // 입금명은 시작 점검의 유일한 필수 항목이다. 위임 이벤트와 별도로 직접
  // 연결해 IME 확정·브라우저 자동완성처럼 일반 input 흐름이 흔들리는 경우도 보완한다.
  const memoInput = document.getElementById("rf_transfer_memo");
  if (memoInput) {
    memoInput.addEventListener("input", refresh);
    memoInput.addEventListener("change", refresh);
    memoInput.addEventListener("compositionend", refresh);
  }
  host.addEventListener("click", () => setTimeout(refresh, 0));
}

/* ═══════════════════════════════════════
   배지 입력
═══════════════════════════════════════ */
function handleBadgeInput(e) {
  if (e.key === "Enter") {
    e.preventDefault();
    const inp = document.getElementById("rf_badge_input");
    const val = inp.value.trim();
    if (val && !_isRecruitAutomaticBadge(val) && !_isRetiredRecruitBadge(val) && !_recruitBadges.includes(val)) {
      _recruitBadges.push(val);
      _refreshBadgeWrap();
    }
    inp.value = "";
  }
}

/* 추천 배지 클릭 → 바로 추가 (중복 방지) */
function addPresetBadge(val) {
  if (!val || _isRecruitAutomaticBadge(val) || _isRetiredRecruitBadge(val) || _recruitBadges.includes(val)) return;
  _recruitBadges.push(val);
  _refreshBadgeWrap();
}

const AUTOMATIC_RECRUIT_BADGES = ['현영건', '로켓와우', '사진 5장+', '구매확정'];
const RETIRED_RECRUIT_BADGES = ['와우 필수', '포토리뷰'];
function _isRecruitAutomaticBadge(val) { return AUTOMATIC_RECRUIT_BADGES.includes(val); }
function _isRetiredRecruitBadge(val) { return RETIRED_RECRUIT_BADGES.includes(val); }

/* 배지는 입력값이 아니라 업무 규칙의 파생 결과다.
   - 현영건: 현금영수증 발행
   - 로켓와우: 쿠팡 채널
   - 사진 5장+: 포토가 포함된 리뷰 조합
   - 구매확정: 구매확정이 포함된 리뷰 조합
   예전에 수동으로 붙인 값과 폐기한 배지는 저장 시 함께 정리한다. */
function syncRecruitAutomaticBadges() {
  const required = !!document.getElementById("rf_cash_receipt_required")?.checked;
  const channel = document.getElementById('rf_channel')?.value || '';
  const reviewType = document.getElementById('rf_review_type')?.value || '';
  const next = _recruitBadges.filter((badge) => !_isRecruitAutomaticBadge(badge) && !_isRetiredRecruitBadge(badge));
  if (required) next.push('현영건');
  if (channel === '쿠팡') next.push('로켓와우');
  if (reviewType === 'photo') next.push('사진 5장+');
  if (reviewType === 'confirm') next.push('구매확정');
  const changed = next.length !== _recruitBadges.length || next.some((b, i) => b !== _recruitBadges[i]);
  _recruitBadges = next;
  if (changed) _refreshBadgeWrap();
}

function removeBadge(idx) {
  if (_isRecruitAutomaticBadge(_recruitBadges[idx])) return;
  _recruitBadges.splice(idx, 1);
  _refreshBadgeWrap();
}

function _refreshBadgeWrap() {
  const wrap = document.getElementById("rf_badges_wrap");
  const inp  = document.getElementById("rf_badge_input");
  /* 기존 칩만 제거 */
  wrap.querySelectorAll(".rbadge-chip").forEach(el => el.remove());
  _recruitBadges.forEach((b, i) => {
    const chip = document.createElement("span");
    chip.className = "rbadge-chip" + (_isRecruitAutomaticBadge(b) ? " automatic" : "");
    chip.innerHTML = _isRecruitAutomaticBadge(b)
      ? `${escHtml(b)}<small style="margin-left:4px;color:var(--t3,#64748B)">자동</small>`
      : `${escHtml(b)}<button type="button" onclick="removeBadge(${i})" title="삭제"><i class="fas fa-times"></i></button>`;
    wrap.insertBefore(chip, inp);
  });
}

/* ═══════════════════════════════════════
   ⚡ M3: 썸네일 직접 업로드 (유입가이드 이미지 인프라 재사용 — Drive+무인증 프록시)
═══════════════════════════════════════ */
/* URL을 붙여넣는 순간 저장될 값과 미리보기를 함께 갱신한다. 이전에는 [가져오기]를
   눌러 서버에 다시 저장하기 전까지 아무 변화가 없어, 유효한 쿠팡 CDN 주소도 확인할 수 없었다. */
function _syncCampThumbUrlPreview() {
  const input = document.getElementById("rf_thumb_url");
  const saved = document.getElementById("rf_thumbnail");
  const wrap = document.getElementById("rf_thumb_preview_wrap");
  const image = document.getElementById("rf_thumb_preview");
  const state = document.getElementById("rf_thumb_preview_state");
  if (!input || !saved || !wrap || !image) return;

  const url = input.value.trim();
  if (!url) {
    wrap.hidden = true;
    wrap.classList.remove("is-error");
    image.removeAttribute("src");
    return;
  }
  if (!/^https:\/\//i.test(url)) {
    wrap.hidden = false;
    wrap.classList.add("is-error");
    if (state) state.textContent = "https URL만 가능";
    image.removeAttribute("src");
    return;
  }

  // 직접 입력 URL도 확정 저장 시 카드가 같은 이미지를 쓰도록 저장 필드에 동기화한다.
  saved.value = url;
  wrap.hidden = false;
  wrap.classList.remove("is-error");
  if (state) state.textContent = "불러오는 중…";
  image.onload = function () {
    wrap.classList.remove("is-error");
    if (state) state.innerHTML = "미리<br>보기";
  };
  image.onerror = function () {
    wrap.classList.add("is-error");
    if (state) state.textContent = "이미지 확인 실패";
  };
  image.src = url;
  _onPreviewInput();
}

async function uploadCampThumb(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  try {
    await _uploadCampThumbFile(file);
  } finally {
    input.value = "";
  }
}

function _applyCampThumbUpload(url) {
  const saved = document.getElementById("rf_thumbnail");
  const input = document.getElementById("rf_thumb_url");
  const preview = document.getElementById("rf_thumb_preview");
  const wrap = document.getElementById("rf_thumb_preview_wrap");
  const state = document.getElementById("rf_thumb_preview_state");
  if (saved) saved.value = url;
  // 클립보드 이미지·파일 업로드 모두 서버에 저장된 실제 URL을 입력창에 남겨
  // 저장될 값을 관리자가 바로 확인할 수 있게 한다.
  if (input) input.value = url;
  if (preview) preview.src = url;
  if (wrap) { wrap.hidden = false; wrap.classList.remove("is-error"); }
  if (state) state.innerHTML = "미리<br>보기";
  _onPreviewInput();
}

/** 이미지 파일 → 우리 프록시 절대 URL(공고 썸네일·상품 사진 공용 업로드 창구). 실패 = '' + 알림. */
async function _uploadImageToProxy(file, prefix) {
  if (!file || !/^image\//i.test(file.type || "")) {
    showToast("이미지 파일만 등록할 수 있습니다.", "error");
    return "";
  }
  if (file.size > 5 * 1024 * 1024) {
    showToast("이미지는 5MB 이하로 올려주세요.", "error");
    return "";
  }
  showToast("사진 업로드 중...");
  try {
    const b64 = await new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(String(r.result).split(",")[1]);
      r.onerror = rej;
      r.readAsDataURL(file);
    });
    const resp = await fetch(API_BASE_URL + "/api/order/guide-image", {
      method: "POST",
      headers: { "Content-Type": "application/json", ..._getAuthHeaders() },
      body: JSON.stringify({ imageBase64: b64, mimeType: file.type || "image/jpeg", fileName: (prefix || "img_") + Date.now() }),
    });
    const j = await resp.json();
    if (!resp.ok || !j.ok || !j.url) throw new Error(j.error || "업로드 실패");
    // 절대 프록시 URL — 프론트(pages.dev)와 API(railway) 오리진이 달라 절대 URL이어야 카드에 뜬다
    return j.url;
  } catch (e) {
    showToast(_irFail("사진 업로드 실패", e), "error");
    return "";
  }
}

async function _uploadCampThumbFile(file) {
  const url = await _uploadImageToProxy(file, "campthumb_");
  if (!url) return false;
  _applyCampThumbUpload(url);
  showToast("썸네일이 업로드되었습니다.", "success");
  return true;
}

// 공고 썸네일 URL 입력창에서 Ctrl+V. 클립보드에 이미지가 있을 때만 가로채고,
// URL·텍스트는 브라우저의 기본 붙여넣기 뒤 input 이벤트가 처리하도록 둔다.
function _pasteCampThumbImage(e) {
  const item = Array.from((e.clipboardData && e.clipboardData.items) || [])
    .find(entry => entry.kind === "file" && /^image\//i.test(entry.type || ""));
  if (!item) return;
  const file = item.getAsFile();
  if (!file) return;
  e.preventDefault();
  _uploadCampThumbFile(file);
}

/* 쿠팡 봇차단 우회: 쿠팡 상품 HTML은 서버 fetch가 403이지만 이미지 CDN(coupangcdn.com)은 미차단.
   관리자가 브라우저에서 "이미지 주소 복사"한 CDN URL을 서버(guide-image imageUrl 분기)가 받아
   Drive 재저장 → 절대 프록시 URL. 허용 호스트 검증은 서버(utils/thumbFetch)가 강제. */
async function fetchCampThumbFromUrl() {
  const inp = document.getElementById("rf_thumb_url");
  const url = ((inp && inp.value) || "").trim();
  if (!url) { showToast("이미지 주소를 붙여넣으세요. (쿠팡 상품 이미지 우클릭 → 이미지 주소 복사)", "error"); return; }
  if (!/^https:\/\//i.test(url)) { showToast("https:// 로 시작하는 이미지 주소만 지원합니다.", "error"); return; }
  showToast("이미지 가져오는 중...");
  try {
    const resp = await fetch(API_BASE_URL + "/api/order/guide-image", {
      method: "POST",
      headers: { "Content-Type": "application/json", ..._getAuthHeaders() },
      body: JSON.stringify({ imageUrl: url, fileName: "campthumb_" + Date.now() }),
    });
    const j = await resp.json();
    if (!resp.ok || !j.ok || !j.url) throw new Error(j.error || "이미지 수집 실패");
    // 절대 프록시 URL — 프론트(pages.dev)와 API(railway) 오리진이 달라 절대 URL이어야 카드에 뜬다
    document.getElementById("rf_thumbnail").value = j.url;
    const pv = document.getElementById("rf_thumb_preview");
    const pvWrap = document.getElementById("rf_thumb_preview_wrap");
    if (pv) { pv.src = j.url; }
    if (pvWrap) { pvWrap.hidden = false; pvWrap.classList.remove("is-error"); }
    inp.value = "";
    showToast("썸네일이 등록되었습니다.", "success");
    _onPreviewInput();
  } catch (e) {
    showToast(_irFail("썸네일 수집 실패", e), "error");
  }
}

/* ═══════════════════════════════════════
   ⚡ M3: 모집공고 로그 — 공고별 신청현황(오늘 홀드/제출/만료) + 수동확정
═══════════════════════════════════════ */
/* 리뷰 #5: 제목을 onclick 템플릿 리터럴로 넘기지 않는다(백틱·\${ 주입 벡터) — id로만 열고 제목은 캐시 조회 */
window._recruitCardTitles = window._recruitCardTitles || {};
function openCampControlById(campId) {
  return openCampControl(campId, window._recruitCardTitles[campId] || campId);
}
let _ccCampId = null, _ccCampTitle = "", _ccMode = "log", _ccManageSeq = 0;
async function openCampControl(campId, title) {
  let ovl = document.getElementById("campControlOvl");
  if (!ovl) {
    ovl = document.createElement("div");
    ovl.id = "campControlOvl";
    ovl.style.cssText = "position:fixed;inset:0;z-index:100000;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;padding:16px";
    ovl.innerHTML = `<div class="tlbox cc-logbox" style="background:#fff;border-radius:16px;max-width:880px;width:100%;height:86vh;max-height:86vh;display:flex;flex-direction:column;overflow:hidden">
      <div style="display:flex;align-items:center;gap:10px;padding:14px 18px;border-bottom:1px solid #E5E7EB">
        <b style="font-size:.95rem" id="ccTitle"></b>
        <span class="tlsub" id="ccSub"></span>
        <span style="flex:1"></span>
        <span id="ccStats" style="display:none;font-size:.74rem;color:#4B5563;font-weight:600"></span>
        <button id="ccModeBtn" style="font-size:.72rem;font-weight:700;background:#fff;color:#4B5563;border:1px solid #D1D5DB;border-radius:8px;padding:5px 10px;cursor:pointer;white-space:nowrap"></button>
        <button id="ccMoBtn" title="카톡으로 모집한 외부 리뷰어의 구매양식을 대신 제출합니다" style="font-size:.72rem;font-weight:700;background:#E6FAF6;color:#0F766E;border:1px solid #9EE6D8;border-radius:8px;padding:5px 10px;cursor:pointer;white-space:nowrap">🧾 외부모집 수동제출</button>
        <button id="ccLinkBtn" title="리뷰어가 이 공고에 신청하는 주소를 복사합니다 — 오픈채팅에 붙여넣기" style="font-size:.72rem;font-weight:700;background:#fff;color:#4B5563;border:1px solid #D1D5DB;border-radius:8px;padding:5px 10px;cursor:pointer;white-space:nowrap">신청 링크 복사</button>
        <button id="ccNoticeBtn" title="블로그체험단 모집 글(제공·인원·진행 순서·신청 링크)을 복사합니다" style="display:none;font-size:.72rem;font-weight:700;background:#fff;color:#4B5563;border:1px solid #D1D5DB;border-radius:8px;padding:5px 10px;cursor:pointer;white-space:nowrap">모집 안내문 복사</button>
        <button onclick="document.getElementById('campControlOvl').remove()" style="background:none;border:none;font-size:1.1rem;cursor:pointer;color:#6a6a6f"><i class="fas fa-times"></i></button>
      </div>
      <div class="tltabs" id="ccLogTabs"></div>
      <div class="tlbd" id="ccBody"></div>
    </div>`;
    ovl.addEventListener("click", e => { if (e.target === ovl) ovl.remove(); });
    document.body.appendChild(ovl);
  }
  _ccCampId = campId;
  _ccCampTitle = title || campId;
  _ccMode = "log";
  // 🧾 외부모집 수동제출 — 오버레이는 1회만 만들고 재사용하므로 공고가 바뀔 때마다 핸들러를 다시 건다
  // 연결 탭 문맥 해석은 campaign-cards.js 한 곳에만 둔다(사본을 두면 화면마다 다른 탭에 쓴다).
  // 그 모듈이 없는 화면(admin-siand)에서는 **버튼을 숨긴다** — 눌러도 안 되는 버튼보다 없는 게 낫다.
  const _moBtn = document.getElementById("ccMoBtn");
  if (_moBtn) {
    const _moReady = !!(window.CampCards && CampCards.openManualOrder && window.ManualOrder);
    _moBtn.style.display = _moReady ? "" : "none";
    _moBtn.onclick = () => CampCards.openManualOrder(campId);
  }
  // ★ 결정 508 — [신청 링크 복사] · [모집 안내문 복사](블로그 공고만). 오버레이는 재사용되므로 공고가 바뀔 때마다 표시·핸들러를 다시 건다.
  const _lkBtn = document.getElementById("ccLinkBtn");
  if (_lkBtn) _lkBtn.onclick = () => campCopyApplyLink(campId);
  const _ntBtn = document.getElementById("ccNoticeBtn");
  if (_ntBtn) {
    _ntBtn.style.display = ((window._recruitCardRows || {})[campId] || {}).work_kind === "blog" ? "" : "none";
    _ntBtn.onclick = () => campCopyRecruitNotice(campId);
  }
  const modeBtn = document.getElementById("ccModeBtn");
  if (modeBtn) modeBtn.onclick = () => _ccSetMode(_ccMode === "log" ? "manage" : "log");
  await _ccSetMode("log");
}

/* 모집공고 로그는 작업보드와 같은 tabActivityLog 응답·유형·커서 규약을 사용한다.
   참여 확정/취소 같은 쓰기 기능은 없애지 않고 [참여 관리]로 분리한다. */
let _ccLogKind = "all", _ccLogQuery = "", _ccLogBusy = false, _ccLogItems = [], _ccLogSeen = null,
  _ccLogNext = null, _ccLogEnd = false, _ccLogPartial = false, _ccLogKinds = [], _ccLogFailed = [],
  _ccLogErr = "", _ccLogSeq = 0, _ccLogLoaded = 0, _ccLogUnlinked = false;

async function _ccSetMode(mode) {
  _ccMode = mode === "manage" ? "manage" : "log";
  ++_ccManageSeq; // 진행 중인 참여 관리 조회가 새 모드 화면을 뒤늦게 덮지 못하게 무효화
  const title = document.getElementById("ccTitle");
  const sub = document.getElementById("ccSub");
  const stats = document.getElementById("ccStats");
  const tabs = document.getElementById("ccLogTabs");
  const body = document.getElementById("ccBody");
  const btn = document.getElementById("ccModeBtn");
  if (title) title.textContent = _ccMode === "log" ? "🗒 작업 로그" : "👥 참여 관리";
  if (sub) { sub.textContent = _ccCampTitle; sub.title = _ccCampTitle; }
  if (stats) { stats.style.display = _ccMode === "manage" ? "" : "none"; if (_ccMode === "log") stats.textContent = ""; }
  if (tabs) tabs.style.display = _ccMode === "log" ? "flex" : "none";
  if (body) { body.className = _ccMode === "log" ? "tlbd" : "cc-manage-body"; body.innerHTML = '<div class="cc-empty">불러오는 중…</div>'; }
  if (btn) btn.textContent = _ccMode === "log" ? "참여 관리" : "작업 로그";
  if (_ccMode === "log") { _ccLogKind = "all"; _ccLogQuery = ""; await _ccLogLoad(); }
  else await _loadCampControl(_ccCampId);
}

function ccPickLogKind(kind) {
  if (_ccLogKind === kind) return;
  _ccLogKind = kind;
  _ccLogLoad();
}
function ccSearchLogs(value) {
  _ccLogQuery = String(value || "").trim().toLocaleLowerCase();
  _ccLogUpdateSearchCount();
  _ccLogPaintBody();
  if (_ccLogQuery) setTimeout(_ccLogAfterGrow, 0);
}
function _ccLogEsc(value) {
  return String(value == null ? "" : value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function _ccLogShown() {
  if (!_ccLogQuery) return _ccLogItems;
  return _ccLogItems.filter(e => [e.message, e.who, e.at, e.kind].join(" ").toLocaleLowerCase().includes(_ccLogQuery));
}
function _ccLogUpdateSearchCount() {
  const el = document.getElementById("ccLogSearchCount");
  if (el) el.textContent = _ccLogQuery ? `검색 ${_ccLogShown().length}건` : "";
}
function _ccLogOverdue(value) {
  let n = Math.max(0, Math.floor(Number(value) || 0));
  const d = Math.floor(n / 86400); n %= 86400;
  const h = Math.floor(n / 3600); n %= 3600;
  const m = Math.floor(n / 60), s = n % 60, out = [];
  if (d) out.push(`${d}일`); if (h) out.push(`${h}시간`); if (m) out.push(`${m}분`);
  if (s || !out.length) out.push(`${s}초`);
  return out.join(" ");
}
function _ccLogTs(value, seconds) {
  if (!value) return "";
  try {
    return new Date(value).toLocaleString("ko-KR", {
      timeZone: "Asia/Seoul", year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}),
    });
  } catch (_) { return String(value); }
}
function _ccLogStamp(event) {
  const who = event && event.who ? _ccLogEsc(event.who) : "";
  if (!event || event.kind !== "order" || !event.submittedAt) return who ? `<div class="tlwho">${who}</div>` : "";
  const late = event.submissionType === "late";
  const overdue = late ? (event.overdueSeconds == null ? "초과시간 확인 불가" : `${_ccLogOverdue(event.overdueSeconds)} 초과`) : "";
  return `<div class="tlstamp"><b>${late ? "주문제출시각" : "제출시각"}</b> ${_ccLogEsc(_ccLogTs(event.submittedAt, true))}`
    + (overdue ? ` · <b>${_ccLogEsc(overdue)}</b>` : "")
    + (who ? `<span class="tlwho"> · ${who}</span>` : "") + `</div>`;
}
function _ccLogEventHtml(event) {
  return `<div class="tlev k-${_ccLogEsc(event.kind)}"><div class="tltop"><span class="tlwhen">${_ccLogEsc(_ccLogTs(event.at, true))}</span>`
    + `<span class="tlmsg">${_ccLogEsc(event.message)}</span></div>${_ccLogStamp(event)}`
    + `</div>`;
}
async function _ccLogFetch(before) {
  let path = `/${encodeURIComponent(_ccCampId)}/activity-log?kind=${encodeURIComponent(_ccLogKind)}`;
  if (before) path += `&before=${encodeURIComponent(before)}`;
  const res = await fetch(_campApi(path), { headers: _getAuthHeaders() });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}
async function _ccLogLoad() {
  if (!_ccCampId || _ccMode !== "log") return;
  const seq = ++_ccLogSeq;
  _ccLogBusy = true; _ccLogItems = []; _ccLogSeen = Object.create(null); _ccLogNext = null;
  _ccLogEnd = false; _ccLogPartial = false; _ccLogKinds = []; _ccLogFailed = []; _ccLogErr = ""; _ccLogLoaded = 0; _ccLogUnlinked = false;
  _ccLogPaintTabs();
  const body = document.getElementById("ccBody");
  if (body) body.innerHTML = '<div class="cc-empty">불러오는 중…</div>';
  try {
    const result = await _ccLogFetch(null);
    if (seq !== _ccLogSeq || _ccMode !== "log") return;
    _ccLogKinds = result.kinds || _ccLogKinds;
    _ccLogFailed = result.failed || [];
    _ccLogUnlinked = result.unlinked === true;
    _ccLogTake(result);
    _ccLogBusy = false;
    _ccLogPaintTabs(); _ccLogPaintBody();
    const current = document.getElementById("ccBody"); if (current) current.scrollTop = 0;
    _ccLogAfterGrow();
  } catch (error) {
    if (seq !== _ccLogSeq || _ccMode !== "log") return;
    _ccLogBusy = false;
    if (body) body.innerHTML = `<div class="cc-empty cc-error">${_ccLogEsc(_irFail("로그를 불러오지 못했습니다", error))}<br><button class="cc-small-btn" onclick="_ccLogLoad()">다시 시도</button></div>`;
  }
}
async function _ccLogMore() {
  if (_ccLogBusy || _ccLogEnd || !_ccLogNext || _ccMode !== "log") return;
  const seq = _ccLogSeq;
  _ccLogBusy = true; _ccLogErr = ""; _ccLogPaintFoot();
  try {
    const result = await _ccLogFetch(_ccLogNext);
    if (seq !== _ccLogSeq || _ccMode !== "log") return;
    if (result.failed && result.failed.length) _ccLogFailed = result.failed;
    const added = _ccLogTake(result);
    _ccLogBusy = false;
    if (added.length) _ccLogAppend(added);
    _ccLogUpdateSearchCount(); _ccLogPaintWarn(); _ccLogPaintFoot();
    if (added.length) _ccLogAfterGrow();
  } catch (error) {
    if (seq !== _ccLogSeq || _ccMode !== "log") return;
    _ccLogBusy = false; _ccLogErr = _irFail("", error, "조회하지 못했어요."); _ccLogPaintFoot();
  }
}
function _ccLogTake(result) {
  const added = [];
  (result.items || []).forEach(event => {
    const key = event.id ? String(event.id) : `${event.kind}|${event.at}|${event.message}|${event.who || ""}`;
    if (_ccLogSeen[key]) return;
    _ccLogSeen[key] = 1; added.push(event); _ccLogItems.push(event);
  });
  _ccLogLoaded++;
  _ccLogNext = result.hasMore && result.nextBefore ? result.nextBefore : null;
  if (!_ccLogNext) { _ccLogEnd = true; if (result.hasMore || result.truncated) _ccLogPartial = true; }
  else if (!added.length && _ccLogLoaded > 1) { _ccLogEnd = true; _ccLogPartial = true; }
  return added;
}
function _ccLogPaintTabs() {
  const box = document.getElementById("ccLogTabs"); if (!box || _ccMode !== "log") return;
  const shown = _ccLogShown().length;
  box.innerHTML = `<div class="tltablist">` + [["all", "전체"]].concat((_ccLogKinds || []).map(k => [k.key, k.label]))
    .map(([key, label]) => `<button class="tltab${_ccLogKind === key ? " on" : ""}" onclick="ccPickLogKind('${key}')">${_ccLogEsc(label)}</button>`).join("")
    + `</div><label class="tlsearch"><input type="search" value="${_ccLogEsc(_ccLogQuery)}" oninput="ccSearchLogs(this.value)" placeholder="로그 검색" aria-label="모집공고 작업 로그 검색"></label>`
    + `<span class="tlsearchcount" id="ccLogSearchCount">${_ccLogQuery ? `검색 ${shown}건` : ""}</span>`;
}
function _ccLogPaintBody() {
  const body = document.getElementById("ccBody"); if (!body || _ccMode !== "log") return;
  if (_ccLogUnlinked) {
    body.innerHTML = '<div class="cc-empty">연결된 작업보드가 없어 작업 로그를 불러올 수 없습니다.<br><span>공고에 작업 탭을 연결하면 같은 로그가 표시됩니다.</span></div>';
    return;
  }
  const shown = _ccLogShown();
  body.innerHTML = `<div id="ccLogWarn"></div><div class="tl" id="ccLogList">${shown.map(_ccLogEventHtml).join("")}</div><div class="tlmore" id="ccLogFoot"></div>`;
  if (!shown.length) {
    const list = document.getElementById("ccLogList");
    if (list) list.outerHTML = `<div class="cc-empty" id="ccLogList">${_ccLogQuery ? "검색 결과가 없습니다." : (_ccLogKind === "all" ? "아직 기록이 없습니다." : "이 유형의 기록이 없습니다.")}</div>`;
  }
  _ccLogPaintWarn(); _ccLogPaintFoot();
  body.onscroll = () => { if (body.scrollTop + body.clientHeight >= body.scrollHeight - 240) _ccLogMore(); };
}
function _ccLogPaintWarn() {
  const warn = document.getElementById("ccLogWarn"); if (!warn) return;
  warn.innerHTML = _ccLogFailed.length ? `<div class="tlwarn">기록 ${_ccLogFailed.length}종을 불러오지 못했습니다 — 이 목록이 전부가 아닐 수 있어요.</div>` : "";
}
function _ccLogAppend(items) {
  const list = document.getElementById("ccLogList"); if (!list || !list.classList.contains("tl")) return _ccLogPaintBody();
  const shown = _ccLogQuery ? items.filter(e => [e.message, e.who, e.at, e.kind].join(" ").toLocaleLowerCase().includes(_ccLogQuery)) : items;
  if (shown.length) list.insertAdjacentHTML("beforeend", shown.map(_ccLogEventHtml).join(""));
}
function _ccLogPaintFoot() {
  const foot = document.getElementById("ccLogFoot"); if (!foot) return;
  if (_ccLogErr) { foot.innerHTML = `더 불러오지 못했습니다 — ${_ccLogEsc(_ccLogErr)} <button class="cc-small-btn" onclick="_ccLogMore()">다시 시도</button>`; return; }
  if (_ccLogBusy) { foot.textContent = "더 불러오는 중…"; return; }
  if (!_ccLogItems.length) { foot.textContent = ""; return; }
  const count = _ccLogQuery ? `검색 ${_ccLogShown().length}건 · ` : "";
  foot.innerHTML = _ccLogEnd
    ? (_ccLogPartial ? `${count}여기까지만 표시했습니다 · ${_ccLogItems.length}건 — 더 과거는 불러오지 못했습니다.` : `${count}이 작업의 처음까지 모두 불러왔습니다 · 총 ${_ccLogItems.length}건`)
    : `${count}아래로 내리면 더 과거를 불러옵니다 · 지금까지 ${_ccLogItems.length}건 <button class="cc-small-btn" onclick="_ccLogMore()">더 보기</button>`;
}
function _ccLogAfterGrow() {
  const body = document.getElementById("ccBody");
  if (!body || _ccLogEnd || _ccLogBusy || !_ccLogNext || _ccMode !== "log") return;
  if (body.scrollHeight <= body.clientHeight + 8) setTimeout(_ccLogMore, 0);
}

/* ═══ 📋 결정 508 — 신청 링크 · 모집 안내문 복사 + 블덱스 등급 도구 ═══
   ★ 블덱스(blogdex.space)·슈퍼멤버스(supermembers.co.kr)는 **링크로 새 창만 연다** — 화면도 서버도 그 사이트를 호출·수집하지 않는다
     (약관·허락 없음). 등급은 직원이 블덱스 화면의 「자체 지수」를 보고 고른 값을 기록할 뿐이다.
   ★ BLOG_GRADES = 서버 utils/blogGrade.GRADES 의 사본(블덱스 공식 순서 · 낮음→높음). 회귀가드(blogGradeUtils.test.js)가 글자 그대로 대조한다. */
const BLOG_GRADES = ["일반", "준최1", "준최2", "준최3", "준최4", "준최5", "준최6", "준최7", "최적1", "최적2", "최적3", "최적1+", "최적2+", "최적3+", "최적4+"];
/** 기록 등급이 최소 등급보다 낮은가. 기록이 없거나(미확인) 기준이 없거나 모르는 값이면 false — 등급 미확인은 막지 않는다. 서버 utils/blogGrade.isBelow 와 같은 판정. */
function _blogGradeIsBelow(grade, min) {
  const a = BLOG_GRADES.indexOf(grade), b = BLOG_GRADES.indexOf(min);
  return a >= 0 && b >= 0 && a < b;
}
const _BQ_BLOGDEX = "https://blogdex.space";
const _BQ_SUPERMEMBERS_URL = "https://www.supermembers.co.kr/rank";
/** [블덱스에서 보기] 주소 — 아이디가 있으면 그 블로그 상세, 없으면 조회 첫 화면 */
function _bqBlogdexUrl(blogId) {
  const id = String(blogId || "").trim();
  return id ? `${_BQ_BLOGDEX}/blog/${encodeURIComponent(id)}` : `${_BQ_BLOGDEX}/lookup`;
}
function _bqOpenWindow(url) { try { window.open(url, "_blank", "noopener"); } catch (_) { /* 팝업 차단 — 아무 일도 안 일어나는 것이 정직하다 */ } }
/** 클립보드 복사 — workdesk 의 `_copyText`(있으면 그것) → navigator.clipboard → 임시 입력칸 순. 성공 여부를 돌려준다. */
async function _bgCopy(text) {
  try { if (typeof _copyText === "function") return !!(await _copyText(text)); } catch (_) { /* 다음 방법 */ }
  try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; } } catch (_) { /* 다음 방법 */ }
  try {
    const ta = document.createElement("textarea"); ta.value = text; ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
    document.body.appendChild(ta); ta.select(); const done = document.execCommand("copy"); ta.remove(); return !!done;
  } catch (_) { return false; }
}
/** 리뷰어가 쓰는 공고 주소 형식 그대로(search-app 의 returnCamp 복귀·카드 제목 링크와 같다: `/campaign.html?id=<id>`) */
function _campApplyLink(id) { return location.origin + "/campaign.html?id=" + encodeURIComponent(id); }
async function campCopyApplyLink(id) {
  const url = _campApplyLink(id);
  if (await _bgCopy(url)) showToast("신청 링크를 복사했어요 — 오픈채팅에 붙여넣으세요", "success");
  else showToast("복사하지 못했어요. 직접 복사해 주세요: " + url, "error");
}
/* ═══ 결정 512 — 블로그 「빠른 포스팅 추가금」 구간표 입력 ═══
   공고에 [{withinDays:3, amount:20000}, {withinDays:5, amount:10000}] 처럼 여러 단계를 둔다(블로그 공고에서만 보인다 · 비우면 추가금 없음).
   ★ 검증 사본 — 서버 utils/blogFastBonus.normalizeBlogFastBonus 와 같은 규칙·같은 문장(일수 1~30 정수·앞 단계보다 큼·금액 0~200000 정수·최대 3차).
     회귀가드(blogFastBonusFront.test.js)가 이 함수와 서버를 전 조합 대조한다 — 사본을 따로 고치지 않는다. 서버가 최종 방어(쓰기 전 400). */
const RF_BFB_MAX_TIERS = 3, RF_BFB_MIN_DAYS = 1, RF_BFB_MAX_DAYS = 30, RF_BFB_MAX_AMOUNT = 200000;
function _rfBfbInt(v) {
  if (typeof v === "number") return Number.isInteger(v) ? v : NaN;
  if (typeof v === "string" && /^\d{1,9}$/.test(v.trim())) return Number(v.trim());
  return NaN;
}
/** @returns {{ok:true, tiers:Array}|{ok:false, error:string}} */
function _rfBfbNormalize(raw) {
  if (!Array.isArray(raw)) return { ok: false, error: "빠른 포스팅 추가금 구간표를 읽지 못했어요. 구간을 다시 입력해 주세요." };
  if (raw.length > RF_BFB_MAX_TIERS) return { ok: false, error: "빠른 포스팅 추가금은 최대 " + RF_BFB_MAX_TIERS + "차까지 둘 수 있어요." };
  const tiers = [];
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i];
    if (!r || typeof r !== "object" || Array.isArray(r)) return { ok: false, error: (i + 1) + "차 구간을 읽지 못했어요. 일수와 금액을 다시 입력해 주세요." };
    const days = _rfBfbInt(r.withinDays), amount = _rfBfbInt(r.amount);
    if (!Number.isInteger(days) || days < RF_BFB_MIN_DAYS || days > RF_BFB_MAX_DAYS) return { ok: false, error: (i + 1) + "차 일수는 " + RF_BFB_MIN_DAYS + "~" + RF_BFB_MAX_DAYS + " 사이의 정수로 적어 주세요." };
    if (!Number.isInteger(amount) || amount < 0 || amount > RF_BFB_MAX_AMOUNT) return { ok: false, error: (i + 1) + "차 금액은 0~" + RF_BFB_MAX_AMOUNT.toLocaleString("ko-KR") + "원 사이의 정수로 적어 주세요." };
    if (tiers.length && days <= tiers[tiers.length - 1].withinDays) return { ok: false, error: (i + 1) + "차 일수는 앞 차보다 커야 해요(" + tiers[tiers.length - 1].withinDays + "일보다 큰 값)." };
    tiers.push({ withinDays: days, amount });
  }
  return { ok: true, tiers };
}
function rfBfbAdd(d) {
  const wrap = document.getElementById("rf_bfb_rows");
  if (!wrap) return;
  if (wrap.children.length >= RF_BFB_MAX_TIERS) { const e = document.getElementById("rf_bfb_err"); if (e) e.textContent = "빠른 포스팅 추가금은 최대 " + RF_BFB_MAX_TIERS + "차까지 둘 수 있어요."; return; }
  const row = document.createElement("div");
  row.className = "rf-bfb-row";
  row.innerHTML = '<b class="rf-bfb-no"></b><span>구매 다음 날부터</span>'
    + '<input type="number" class="rform-input rf-bfb-days" min="1" max="30" step="1" placeholder="3" aria-label="며칠 안에" oninput="rfBfbTouch()">'
    + '<span>일 안에 포스팅하면 +</span>'
    + '<input type="number" class="rform-input rf-bfb-amt" min="0" max="200000" step="100" placeholder="20000" aria-label="추가금(원)" oninput="rfBfbTouch()">'
    + '<span>원</span>'
    + '<button type="button" title="이 단계 지우기" aria-label="이 단계 지우기" onclick="rfBfbRemove(this)">✕</button>';
  if (d && d.withinDays != null) row.querySelector(".rf-bfb-days").value = d.withinDays;
  if (d && d.amount != null) row.querySelector(".rf-bfb-amt").value = d.amount;
  wrap.appendChild(row);
  rfBfbTouch();
}
/* ═══ 결정 522 — 블로그 가이드 입력 칸(공고 발행·수정 창) ═══
   · 「쓴다」를 끄면 {} 를 보낸다(서버가 가이드 없음으로 비움 → 점검·보류 없음). 켜면 칸 값을 그대로 보낸다 — 틀린 값 판정은 서버(utils/blogGuide)가 한 곳에서 한다.
   · 화면은 숫자 범위만 먼저 거른다(네트워크 전 안내). 사진·글자 수를 비워 두면 서버 기본값(10장 · 1,000자)이 채워진다. */
function rfBgToggle() { const on = !!document.getElementById("rf_bg_on")?.checked; const f = document.getElementById("rf_bg_fields"); if (f) f.hidden = !on; rfBgTouch(); }
function rfBgFill(g) {
  const on = document.getElementById("rf_bg_on"); if (!on) return;
  const o = (g && typeof g === "object" && !Array.isArray(g)) ? g : null;
  on.checked = !!o && Object.keys(o).length > 0;
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v == null ? "" : v; };
  const chk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = v === true; };
  set("rf_bg_main", o && o.mainKeyword); set("rf_bg_subs", o && Array.isArray(o.subKeywords) ? o.subKeywords.join(", ") : "");
  set("rf_bg_photos", o && o.minPhotos); set("rf_bg_chars", o && o.minChars); set("rf_bg_memo", o && o.memo);
  chk("rf_bg_video", o && o.requireVideo); chk("rf_bg_link", o && o.requirePurchaseLink); chk("rf_bg_ad", o && o.requireAdMark);
  rfBgToggle();
}
/** @returns {{ok:true, guide:object|null}|{ok:false, error:string}} guide null = 이 화면에 입력 칸이 없다(미전송) */
function rfBgRead() {
  const on = document.getElementById("rf_bg_on");
  if (!on) return { ok: true, guide: null };
  if (!on.checked) return { ok: true, guide: {} };
  const v = id => (document.getElementById(id)?.value ?? "");
  const num = (id, max, label) => { const s = String(v(id)).trim(); if (s === "") return { ok: true, value: "" }; const n = Number(s); if (!Number.isInteger(n) || n < 0 || n > max) return { ok: false, error: label + "는 0~" + max.toLocaleString("ko-KR") + " 사이 정수로 입력해주세요." }; return { ok: true, value: n }; };
  const p = num("rf_bg_photos", 100, "사진 수"); if (!p.ok) return p;
  const c = num("rf_bg_chars", 20000, "글자 수"); if (!c.ok) return c;
  const subs = String(v("rf_bg_subs")).split(/[,\n]/).map(x => x.trim()).filter(Boolean);
  if (subs.length > 10) return { ok: false, error: "서브 키워드는 최대 10개까지 입력할 수 있어요." };
  if (String(v("rf_bg_main")).trim().length > 40) return { ok: false, error: "메인 키워드는 40자까지 입력할 수 있어요." };
  if (subs.some(x => Array.from(x).length > 30)) return { ok: false, error: "서브 키워드는 하나당 30자까지 입력할 수 있어요." };
  return { ok: true, guide: { mainKeyword: String(v("rf_bg_main")).trim(), subKeywords: subs, minPhotos: p.value, minChars: c.value,
    requireVideo: !!document.getElementById("rf_bg_video")?.checked, requirePurchaseLink: !!document.getElementById("rf_bg_link")?.checked, requireAdMark: !!document.getElementById("rf_bg_ad")?.checked, memo: String(v("rf_bg_memo")).trim() } };
}
function rfBgTouch() { const e = document.getElementById("rf_bg_err"); if (!e) return; const r = rfBgRead(); e.textContent = r.ok ? "" : r.error; }

/** 각 줄 왼쪽 「1차·2차·3차」 — 추가·삭제 뒤 위에서부터 다시 매긴다 */
function _rfBfbNumber() {
  document.querySelectorAll("#rf_bfb_rows .rf-bfb-row .rf-bfb-no").forEach((b, i) => { b.textContent = (i + 1) + "차"; });
}
function rfBfbRemove(btn) { if (btn && btn.parentNode) btn.parentNode.remove(); rfBfbTouch(); }
function rfBfbFill(tiers) {
  const wrap = document.getElementById("rf_bfb_rows");
  if (!wrap) return;
  wrap.innerHTML = "";
  (Array.isArray(tiers) ? tiers : []).forEach(t => rfBfbAdd(t));
  rfBfbTouch();
}
/** 입력 줄 → 구간표. 일수·금액을 둘 다 비운 줄은 건너뛴다(빈 줄) · 하나만 채웠으면 오류. @returns {{ok:true,tiers}|{ok:false,error}} */
function rfBfbRead() {
  const wrap = document.getElementById("rf_bfb_rows");
  if (!wrap) return { ok: true, tiers: null };   // 이 화면에 입력 칸이 없다 = 미전송(서버 유지)
  const raw = [];
  wrap.querySelectorAll(".rf-bfb-row").forEach(r => {
    const d = r.querySelector(".rf-bfb-days").value, a = r.querySelector(".rf-bfb-amt").value;
    if (String(d).trim() === "" && String(a).trim() === "") return;
    raw.push({ withinDays: d, amount: a });
  });
  return _rfBfbNormalize(raw);
}
function rfBfbTouch() {
  const e = document.getElementById("rf_bfb_err");
  if (!e) return;
  const r = rfBfbRead();
  e.textContent = r.ok ? "" : r.error;
  const add = document.getElementById("rf_bfb_add");
  const n = document.querySelectorAll("#rf_bfb_rows .rf-bfb-row").length;
  if (add) add.disabled = n >= RF_BFB_MAX_TIERS;
  _rfBfbNumber();
}

/** 결정 512 — 구간표 한 줄 문장(서버 utils/blogFastBonus.tierSummaryKo·noticeLineKo 의 화면 사본 · 가드가 전 조합 대조). 구간이 없거나 못 읽으면 빈 글자. */
function _rfBfbNoticeLine(tiers) {
  const r = _rfBfbNormalize(Array.isArray(tiers) ? tiers : []);
  if (!r.ok || !r.tiers.length) return "";
  const parts = r.tiers.map((t, i) => (i === 0
    ? "구매 다음 날부터 " + t.withinDays + "일 안에 포스팅하면 +" + t.amount.toLocaleString("ko-KR") + "원"
    : t.withinDays + "일 안이면 +" + t.amount.toLocaleString("ko-KR") + "원"));
  return "빠른 포스팅 추가금: " + parts.join(", ") + " (원고료와 함께 한 번에 입금)";
}
/** 모집 안내문 — 공고 값으로만 만든다(없는 값은 줄을 뺀다 · 이모지 없음). 원고료 = 공고의 리뷰비(review_fee) 칸. */
function _campRecruitNoticeText(c, url) {
  c = c || {};
  const fee = Number(c.review_fee) || 0;
  const total = Number(c.display_recruit_total) || Number(c.recruit_total) || 0;
  const min = BLOG_GRADES.indexOf(c.min_blog_grade) >= 0 ? c.min_blog_grade : "";
  const title = String(c.title || "").trim();
  const L = [];
  if (title) L.push(title, "");
  L.push(fee > 0 ? `제공: 상품값 환급 + 원고료 ${fee.toLocaleString("ko-KR")}원` : "제공: 상품값 환급");
  { /* ★ 결정 512 — 빠른 포스팅 추가금 구간표가 있으면 한 줄(없으면 줄을 빼 종전 글 그대로) · 문장 = 서버 utils/blogFastBonus.noticeLineKo 와 같다(가드가 대조) */
    const _bfn = _rfBfbNoticeLine(c.blog_fast_bonus);
    if (_bfn) L.push(_bfn); }
  if (total > 0) L.push(`모집 인원: ${total}명`);
  L.push("", "진행 순서",
    "1. 아래 링크에서 블로그 주소로 신청합니다.",
    "2. 선정되면 안내를 드립니다.",
    "3. 정해진 날에 제품을 구매합니다.",
    "4. 구매평과 블로그 포스팅을 올립니다.",
    fee > 0 ? "5. 상품값과 원고료를 입금해 드립니다." : "5. 상품값을 입금해 드립니다.");
  if (min) L.push("", `선정 기준: 블로그 등급 ${min} 이상 (블덱스 기준)`);
  L.push("", "신청 링크", url);
  return L.join("\n");
}
async function campCopyRecruitNotice(id) {
  let c = (window._recruitCardRows || {})[id] || null;
  if (!c) {   // 목록 캐시가 없으면(직접 열기) 공고 상세를 읽는다 — 빈 안내문을 복사하지 않는다
    try {
      const res = await fetch(_campApi("/" + encodeURIComponent(id)), { headers: _getAuthHeaders() });
      const j = await res.json().catch(() => ({}));
      if (!res.ok || !j.ok || !j.data) throw new Error(j.error || "HTTP " + res.status);
      c = j.data;
    } catch (e) { showToast(_irFail("공고 정보를 읽지 못했습니다", e), "error"); return; }
  }
  if (c.work_kind !== "blog") { showToast("블로그체험단 공고에서만 모집 안내문을 만들 수 있어요", "warning"); return; }
  if (await _bgCopy(_campRecruitNoticeText(c, _campApplyLink(id)))) showToast("모집 안내문을 복사했어요 — 오픈채팅에 붙여넣으세요", "success");
  else showToast("복사하지 못했어요 — 잠시 뒤 다시 눌러 주세요", "error");
}

/* ═══ 📝 127 블로그 승인제 — 관제 승인 대기 큐 ═══
   블로그 공고의 신청(blog_pending)을 목록으로 보여주고 그 자리에서 [승인]/[반려]한다.
   ★ 블로그 링크는 https 검증 후에만 <a> 로(신뢰 베이스 재구성 규율) · onclick 은 인덱스만.
   ★ 반려 사유는 브라우저 prompt 금지(레포 규율) — 행 안 인라인 입력칸으로 받는다.
   ★ 결정 508: 줄마다 블로그 아이디 · [블덱스에서 보기] · [슈퍼멤버스 순위] · 등급 기록, 공고 최소 등급 미달 표시·[등급 미달로 반려].
     미달이어도 [승인]은 막지 않는다(확인창 후 허용) · 등급 미확인도 막지 않는다. */
let _bqRows = [];          // 대기 행(원본 순서 보존 — onclick 인덱스의 근거)
let _bqAll = [];           // ★ 결정 509 — 이 공고의 신청 전체(「그날 이미 N명」 셈 재료)
const _bqDateVals = {};    // ★ 결정 509 — 줄(신청 번호)별로 고른 구매 날짜(등급 저장 등으로 줄이 다시 그려져도 입력을 지키지 않는다)
let _bqCampId = null;
let _bqMin = "";           // 이 공고의 최소 블로그 등급('' = 기준 없음)
function _bqEsc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
function _bqFmtT(iso) { return iso ? new Date(iso).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : ""; }
/** 등급 기록 시각(KST) — 「12/17 17:30」 */
function _bqFmtGradeT(iso) {
  const ms = Date.parse(iso); if (!isFinite(ms)) return "";
  const d = new Date(ms + 9 * 3600 * 1000), p2 = n => String(n).padStart(2, "0");
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
}
function _bqRowHtml(r, i) {
  const url = String(r.blog_url || "").trim();
  const safeUrl = /^https?:\/\/[^\s"'<>]+$/i.test(url) ? url : "";
  const link = safeUrl
    ? `<a href="${_bqEsc(safeUrl)}" target="_blank" rel="noopener" style="color:#0066cc;word-break:break-all;font-size:.74rem">${_bqEsc(safeUrl)}</a>`
    : `<span style="color:#6a6a6f;font-size:.72rem">블로그 주소 없음</span>`;
  const hasId = !!r.blog_id;
  const grade = BLOG_GRADES.indexOf(r.blog_grade) >= 0 ? r.blog_grade : "";
  const below = _blogGradeIsBelow(grade, _bqMin);
  const btn = "font-size:.6875rem;font-weight:600;background:#fff;color:#374151;border:1px solid #D1D5DB;border-radius:6px;padding:3px 8px;cursor:pointer;white-space:nowrap";
  const opts = `<option value="">등급 선택</option>` + BLOG_GRADES.map(g => `<option value="${_bqEsc(g)}"${g === grade ? " selected" : ""}>${_bqEsc(g)}</option>`).join("");
  const record = grade
    ? `<span style="font-size:.7rem;color:#374151">기록 <b>${_bqEsc(grade)}</b> · ${_bqFmtGradeT(r.blog_grade_checked_at)}${r.blog_grade_checked_by ? " · " + _bqEsc(r.blog_grade_checked_by) : ""}</span>`
    : `<span style="font-size:.7rem;font-weight:600;color:#B45309">등급 미확인</span>`;
  const gradeLine = hasId
    ? `<div style="margin-top:5px;display:flex;align-items:center;flex-wrap:wrap;gap:6px">
        <select id="bqGrade_${i}" aria-label="블덱스 등급" style="font-size:.72rem;border:1px solid #D1D5DB;border-radius:6px;padding:3px 6px">${opts}</select>
        <button type="button" onclick="campBlogGradeSave(${i})" style="${btn}">등급 저장</button>
        ${record}
      </div>`
    : `<div style="margin-top:5px;font-size:.7rem;color:#B45309">블로그 아이디를 읽지 못했어요 — 등급 기록은 할 수 없고, 승인·반려는 그대로 할 수 있어요. 블덱스 조회창에서 직접 찾아 보세요.</div>`;
  const lowBox = below
    ? `<div style="margin-top:6px;display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:6px 8px;background:#FEF2F2;border:1px solid #FECACA;border-radius:8px">
        <span style="font-size:.72rem;font-weight:700;color:#B91C1C">등급 미달 — 기록 ${_bqEsc(grade)} · 이번 최소 ${_bqEsc(_bqMin)}</span>
        <button type="button" onclick="campBlogRejectLow(${i})" style="font-size:.7rem;font-weight:700;background:#DC2626;color:#fff;border:none;border-radius:6px;padding:4px 10px;cursor:pointer;white-space:nowrap">등급 미달로 반려</button>
      </div>`
    : "";
  return `<div id="bqRow_${i}" data-bq="${i}" style="padding:9px 4px;border-bottom:1px solid #F3F4F6;font-size:.8rem${below ? ";background:#FFF7F7" : ""}">
      <div style="display:flex;align-items:center;flex-wrap:wrap;gap:8px">
        <b style="min-width:64px">${_bqEsc(r.applicant_name)}</b>
        <span style="color:#6a6a6f;font-size:.7rem">***${String(r.phone8 || "").replace(/\D/g, "").slice(-4)}</span>
        <span style="margin-left:auto;color:#6a6a6f;font-size:.6875rem">신청 ${_bqFmtT(r.applied_at)}</span>
        <span style="display:inline-flex;gap:6px;flex-shrink:0">
          <button onclick="campBlogApprove(${i})" style="font-size:.7rem;font-weight:700;background:#D1FAE5;color:#065F46;border:1px solid #86EFAC;border-radius:7px;padding:4px 9px;cursor:pointer;white-space:nowrap">✓ 승인</button>
          <button onclick="campBlogRejectOpen(${i})" style="font-size:.7rem;font-weight:700;background:#FEF2F2;color:#DC2626;border:1px solid #FECACA;border-radius:7px;padding:4px 9px;cursor:pointer;white-space:nowrap">✕ 반려</button>
        </span>
      </div>
      <div style="margin-top:4px">📝 ${link}</div>
      ${_bpdQueueDateRow(r, i)}
      <div style="margin-top:5px;display:flex;align-items:center;flex-wrap:wrap;gap:6px">
        <span style="font-size:.72rem;color:#4B5563">블로그 아이디 ${hasId ? `<b>${_bqEsc(r.blog_id)}</b>` : `<span style="color:#6a6a6f">읽지 못함</span>`}</span>
        <button type="button" onclick="campBlogdexOpen(${i})" style="${btn}">블덱스에서 보기</button>
        <button type="button" onclick="campSuperMembersOpen(${i})" style="${btn}" title="아이디를 복사하고 순위 조회 화면을 엽니다 — 검색칸에 붙여넣으세요">슈퍼멤버스 순위</button>
      </div>
      ${gradeLine}
      ${lowBox}
      <div id="bqRejectBox_${i}" style="display:none;margin-top:7px;padding:8px;background:#FFF7ED;border:1px solid #FED7AA;border-radius:8px">
        <textarea id="bqReason_${i}" rows="2" placeholder="반려 사유 (리뷰어에게 그대로 전달됩니다)" style="width:100%;box-sizing:border-box;font-size:.76rem;border:1px solid #E5E7EB;border-radius:6px;padding:6px"></textarea>
        <div style="display:flex;gap:6px;justify-content:flex-end;margin-top:6px">
          <button onclick="campBlogRejectOpen(${i})" style="font-size:.7rem;background:#F3F4F6;border:1px solid #E5E7EB;border-radius:6px;padding:4px 9px;cursor:pointer">취소</button>
          <button onclick="campBlogReject(${i})" style="font-size:.7rem;font-weight:700;background:#DC2626;color:#fff;border:none;border-radius:6px;padding:4px 10px;cursor:pointer">반려 확정</button>
        </div>
      </div>
    </div>`;
}
function _campBlogQueue(rows, campId, minGrade) {
  _bqRows = (rows || []).filter(r => r.status === "blog_pending")
    .sort((a, b) => new Date(a.applied_at) - new Date(b.applied_at));   // 오래 기다린 신청 먼저
  _bqCampId = campId;
  _bqAll = Array.isArray(rows) ? rows : [];
  _bqMin = BLOG_GRADES.indexOf(minGrade) >= 0 ? minGrade : "";
  if (!_bqRows.length) return "";
  const body = _bqRows.map((r, i) => _bqRowHtml(r, i)).join("");
  return `<div id="bqWrap" style="margin:2px 0 12px;border:1px solid #C4B5FD;border-radius:10px;padding:10px 12px;background:#FAF5FF">
    <div style="font-size:.76rem;font-weight:700;color:#6D28D9;margin-bottom:4px">📝 블로그 참여 신청 — 승인 대기 ${_bqRows.length}건${_bqMin ? ` <span style="margin-left:6px;font-size:.6875rem;background:#EDE9FE;border-radius:6px;padding:2px 7px"><b>최소 등급 ${_bqEsc(_bqMin)}</b></span>` : ""}</div>
    <div style="font-size:.6875rem;color:#6B7280;margin-bottom:4px">블로그를 확인하고 승인할 때 <b>구매 날짜</b>를 정해 주세요. 그 날 밤 12시까지 구매양식을 내야 하고, 그 전에는 구매양식이 열리지 않습니다. 승인한 사람만 모집 인원에 계수됩니다.</div>
    <div style="font-size:.6875rem;color:#6B7280;margin-bottom:4px">등급은 블덱스 화면의 「자체 지수」(네이버 공식 지수가 아닙니다)를 보고 골라 기록해 주세요.</div>
    ${body}
  </div>`;
}
function campBlogdexOpen(idx) {
  const r = _bqRows[idx]; if (!r) return;
  _bqOpenWindow(_bqBlogdexUrl(r.blog_id));
}
/** 슈퍼멤버스는 주소로 바로 열 수 없다 — 순위 조회 화면을 열고, 붙여넣을 아이디를 복사해 둔다(열기가 먼저: 팝업 차단 회피) */
async function campSuperMembersOpen(idx) {
  const r = _bqRows[idx]; if (!r) return;
  _bqOpenWindow(_BQ_SUPERMEMBERS_URL);
  if (!r.blog_id) return;
  if (await _bgCopy(r.blog_id)) showToast(`블로그 아이디 ${r.blog_id} 를 복사했어요 — 슈퍼멤버스 검색칸에 붙여넣으세요`, "success");
}
async function campBlogGradeSave(idx) {
  const r = _bqRows[idx]; if (!r || !_bqCampId || !r.blog_id) return;
  const sel = document.getElementById("bqGrade_" + idx);
  const grade = sel ? String(sel.value || "") : "";
  if (BLOG_GRADES.indexOf(grade) < 0) { showToast("저장할 등급을 선택해 주세요", "warning"); return; }
  try {
    const res = await fetch(_campApi(`/${encodeURIComponent(_bqCampId)}/blog-grade`), {
      method: "POST", headers: { "Content-Type": "application/json", ..._getAuthHeaders() },
      body: JSON.stringify({ applicationId: r.id, grade }),   // 아이디는 보내지 않는다 — 서버가 그 신청의 블로그 주소에서 읽는다
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.ok) throw new Error(j.error || "HTTP " + res.status);
    // 같은 블로그 아이디의 줄은 모두 새 기록으로 제자리 갱신(창 전체를 다시 읽지 않는다 — 다른 줄에 고른 값·입력 중인 사유 보존)
    _bqRows.forEach((x, k) => {
      if (!x.blog_id || x.blog_id !== r.blog_id) return;
      x.blog_grade = j.grade || grade; x.blog_grade_checked_at = j.checked_at || null; x.blog_grade_checked_by = j.checked_by || "";
      const el = document.getElementById("bqRow_" + k);
      if (el) el.outerHTML = _bqRowHtml(x, k);
    });
    showToast(`${r.blog_id} 등급을 ${j.grade || grade} 로 기록했어요`, "success");
  } catch (e) { showToast(_irFail("등급 저장 실패", e), "error"); }
}
async function campBlogApprove(idx) {
  const r = _bqRows[idx]; if (!r || !_bqCampId) return;
  // ★ 결정 509 — 승인할 때 구매 날짜를 정한다(필수). 날짜 없이는 승인하지 않는다(서버는 옛 화면 호환으로 날짜 없는 24시간 승인을 받지만, 이 화면은 보내지 않는다).
  const inp = document.getElementById("bqDate_" + idx);
  const chk = _bpdCheck(inp ? inp.value : "", Date.now());
  if (!chk.ok) { showToast(chk.reason === "none" ? "구매 날짜를 정해 주세요 — 그 날 밤 12시까지 구매양식을 내야 합니다" : chk.error, "warning"); return; }
  const ko = _bpdKo(chk.date), nSame = _bpdCountOn(_bqAll, chk.date, Date.now());
  const tail = `구매 날짜 ${ko} — 그날 밤 12시까지 구매양식을 내야 하고, 모집 인원에 지금 바로 계수됩니다.` + (nSame ? `\n(그날 이미 ${nSame}명이 배정돼 있어요)` : "");
  // 미달이어도 막지 않는다 — 확인창 후 허용. 등급 미확인·기준 없음은 종전 확인창 그대로(날짜 문구만 더한다).
  const msg = _blogGradeIsBelow(r.blog_grade, _bqMin)
    ? `최소 등급(${_bqMin})에 못 미칩니다. 그래도 승인할까요?\n\n${r.applicant_name} 님 · 기록된 등급 ${r.blog_grade}\n${tail}`
    : `${r.applicant_name} 님의 블로그 참여를 승인할까요?\n${tail}`;
  if (!confirm(msg)) return;
  try {
    const res = await fetch(_campApi(`/${encodeURIComponent(_bqCampId)}/blog-approve`), {
      method: "POST", headers: { "Content-Type": "application/json", ..._getAuthHeaders() },
      body: JSON.stringify({ applicationId: r.id, purchaseDate: chk.date }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.ok) throw new Error(j.error || "HTTP " + res.status);
    delete _bqDateVals[r.id];
    _bpdAckToast(j.already ? "already" : "approve", chk.date, j.purchaseDate);
    await _loadCampControl(_bqCampId);
    if (typeof loadRecruitList === "function") loadRecruitList();   // 카드 배지 갱신
  } catch (e) { showToast(_irFail("승인 실패", e), "error"); }
}
function campBlogRejectOpen(idx) {
  const box = document.getElementById("bqRejectBox_" + idx);
  if (box) box.style.display = box.style.display === "none" ? "" : "none";
}
/** 반려 호출 — 사유 입력 반려([반려 확정])와 등급 미달 자동 반려가 같은 기존 API 를 쓴다 */
async function _bqPostReject(r, reason) {
  try {
    const res = await fetch(_campApi(`/${encodeURIComponent(_bqCampId)}/blog-reject`), {
      method: "POST", headers: { "Content-Type": "application/json", ..._getAuthHeaders() },
      body: JSON.stringify({ applicationId: r.id, reason }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.ok) throw new Error(j.error || "HTTP " + res.status);
    showToast("반려했습니다 — 사유가 블로거에게 전달됐어요", "success");
    await _loadCampControl(_bqCampId);
    if (typeof loadRecruitList === "function") loadRecruitList();
  } catch (e) { showToast(_irFail("반려 실패", e), "error"); }
}
async function campBlogReject(idx) {
  const r = _bqRows[idx]; if (!r || !_bqCampId) return;
  const reason = (document.getElementById("bqReason_" + idx)?.value || "").trim();
  if (!reason) { showToast("반려 사유를 입력해주세요 (리뷰어에게 그대로 전달됩니다)", "warning"); return; }
  await _bqPostReject(r, reason);
}
/** [등급 미달로 반려] — 확인창 1회 + 자동 사유. 미달로 보이는 줄(기록 등급 < 최소 등급)에서만 동작한다. */
async function campBlogRejectLow(idx) {
  const r = _bqRows[idx]; if (!r || !_bqCampId) return;
  if (!_blogGradeIsBelow(r.blog_grade, _bqMin)) return;
  const reason = `블로그 등급이 이번 체험단 기준(최소 ${_bqMin})에 미치지 못해 이번에는 함께하기 어렵습니다. 다음 체험단에 다시 신청해 주세요.`;
  if (!confirm(`${r.applicant_name} 님을 등급 미달로 반려할까요?\n기록된 등급 ${r.blog_grade} · 이번 체험단 최소 ${_bqMin}\n\n리뷰어에게 이렇게 전달됩니다:\n${reason}`)) return;
  await _bqPostReject(r, reason);
}

/* ═══ 📅 결정 509 — 승인할 때 구매 날짜 지정 · 승인 뒤 날짜 변경 · 승인 취소 (사용자 확정 2026-12-18 · migration 246) ═══
   직원이 블로거마다 승인할 때 구매 날짜(배정일)를 정한다 — 그 날 KST 23:59:59 까지 구매양식을 내야 하고, 그 전에는 구매양식이 열리지 않는다(서버 게이트).
   · 날짜 입력은 인라인 date 칸(브라우저 prompt 금지) · 오늘 ~ 30일 · 비워 둔 채로는 승인되지 않는다(이 화면은 날짜 없는 24시간 승인을 보내지 않는다).
   · 「그날 이미 N명」 = 같은 날짜로 승인된 유효 홀드 + 구매양식을 낸 건(같은 날 몰림 확인용 표시 — 막지 않는다).
   · 승인 뒤: 미제출 승인 건에 [날짜 변경](날짜가 있는 건만) · [승인 취소](사유 필수) — 서버가 받는 줄에만 보인다(제출된 건·날짜 없는 건은 서버가 거절).
   · 응답의 purchaseDate 가 보낸 날짜와 다르면(옛 서버가 날짜를 무시하고 24시간으로 승인) 성공으로 꾸미지 않고 경고한다.
   ★ 날짜 검증·「N월 N일(요일)」 글자(_bpdCheck·_bpdKo)는 서버 utils/blogPurchaseDate 의 사본 — 회귀가드(blogPurchaseDateUtils)가 전 조합 대조한다. */
const BPD_MAX_DAYS = 30;
const _BPD_DOW = "일월화수목금토";
function _bpdTodayKst(nowMs) {
  const d = new Date(Number(nowMs) + 9 * 3600 * 1000), p2 = n => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`;
}
function _bpdDayMs(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s == null ? "" : s));
  if (!m) return NaN;
  const y = +m[1], mo = +m[2], d = +m[3], t = Date.UTC(y, mo - 1, d), c = new Date(t);
  return (c.getUTCFullYear() === y && c.getUTCMonth() === mo - 1 && c.getUTCDate() === d) ? t : NaN;
}
function _bpdMaxDate(nowMs) {
  const d = new Date(_bpdDayMs(_bpdTodayKst(nowMs)) + BPD_MAX_DAYS * 86400000), p2 = n => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`;
}
/** 「12월 20일(일)」 — 못 읽으면 빈 글자 */
function _bpdKo(date) {
  const t = _bpdDayMs(date); if (!isFinite(t)) return "";
  const d = new Date(t);
  return `${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일(${_BPD_DOW[d.getUTCDay()]})`;
}
/** 「12/20(일)」 — 줄 칩용 */
function _bpdShort(date) {
  const t = _bpdDayMs(date); if (!isFinite(t)) return "";
  const d = new Date(t);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}(${_BPD_DOW[d.getUTCDay()]})`;
}
/** 입력값 검사 — 서버 parsePurchaseDate 와 같은 규칙(빈 값은 reason 'none' = 「날짜를 정해 주세요」) */
function _bpdCheck(value, nowMs) {
  const bad = (reason, error) => ({ ok: false, reason, error });
  if (value === undefined || value === null) return bad("none", "구매 날짜를 정해 주세요.");
  if (typeof value !== "string") return bad("purchase_date_invalid", "구매 날짜를 읽지 못했어요. 날짜를 다시 골라 주세요.");
  const s = value.trim();
  if (!s) return bad("none", "구매 날짜를 정해 주세요.");
  const t = _bpdDayMs(s);
  if (!isFinite(t)) return bad("purchase_date_invalid", "구매 날짜를 읽지 못했어요. 날짜를 다시 골라 주세요.");
  const today = _bpdDayMs(_bpdTodayKst(nowMs));
  if (t < today) return bad("purchase_date_past", "구매 날짜는 오늘이나 앞으로의 날짜로 정해 주세요.");
  if (t > today + BPD_MAX_DAYS * 86400000) return bad("purchase_date_far", `구매 날짜는 오늘부터 ${BPD_MAX_DAYS}일 안에서 골라 주세요.`);
  return { ok: true, date: s };
}
/** 그날 이미 배정된 사람 수 — 유효 홀드(승인·미제출·기한 안) + 구매양식을 낸 건. 취소·만료·다른 날은 뺀다. */
function _bpdCountOn(rows, date, nowMs) {
  return (rows || []).filter(r => r && r.purchase_date === date
    && ((r.status === "applied" && Date.parse(r.expires_at) > nowMs) || r.status === "submitted")).length;
}
/** 날짜 칸 아래 한 줄 — 비면 빈 글자 · 틀리면 그 이유 · 맞으면 「12월 20일(일) · 그날 이미 N명」 */
function _bpdInfoText(value, nowMs, rows) {
  const c = _bpdCheck(value, nowMs);
  if (!c.ok) return c.reason === "none" ? "" : c.error;
  const n = _bpdCountOn(rows, c.date, nowMs);
  return `${_bpdKo(c.date)} · ` + (n ? `그날 이미 ${n}명` : "그날은 아직 아무도 없어요");
}
/** 승인 대기 줄의 날짜 입력 한 줄(값은 줄을 다시 그려도 유지) */
function _bpdQueueDateRow(r, i) {
  const now = Date.now(), v = _bqDateVals[r.id] || "";
  const info = v ? _bpdInfoText(v, now, _bqAll) : "";
  return `<div style="margin-top:6px;display:flex;align-items:center;flex-wrap:wrap;gap:6px">
        <label for="bqDate_${i}" style="font-size:.72rem;font-weight:700;color:#0066cc">구매 날짜</label>
        <input type="date" id="bqDate_${i}" min="${_bpdTodayKst(now)}" max="${_bpdMaxDate(now)}"${v ? ` value="${_bqEsc(v)}"` : ""} oninput="campBlogDateInput(${i})" onchange="campBlogDateInput(${i})" aria-label="구매 날짜" style="font-size:.74rem;border:1px solid #BFDBFE;border-radius:6px;padding:3px 6px">
        <span id="bqDateInfo_${i}" style="font-size:.7rem;color:#6B7280">${_bqEsc(info)}</span>
      </div>`;
}
function campBlogDateInput(idx) {
  const inp = document.getElementById("bqDate_" + idx); if (!inp) return;
  const r = _bqRows[idx], v = String(inp.value || "");
  if (r) _bqDateVals[r.id] = v;
  const info = document.getElementById("bqDateInfo_" + idx);
  if (info) info.textContent = _bpdInfoText(v, Date.now(), _bqAll);
}
/** 서버 응답의 날짜 확인 — 보낸 날짜와 같을 때만 「안내가 전송됐다」고 말한다(옛 서버는 날짜를 무시하고 24시간으로 승인한다) */
function _bpdAckToast(kind, want, got) {
  if (kind === "already") { showToast(`이미 승인된 건이에요${got ? " — 구매 날짜 " + _bpdKo(got) : ""}`, "warning"); return; }
  if (got === want) {
    showToast(kind === "change" ? `구매 날짜를 ${_bpdKo(want)}로 바꿨어요 — 블로거에게 안내가 전송됐어요` : `승인했습니다 — ${_bpdKo(want)} 구매로 블로거에게 안내가 전송됐어요`, "success");
  } else if (got === undefined || got === null || got === "") {
    showToast(`${kind === "change" ? "변경은" : "승인은"} 됐지만 서버가 구매 날짜를 받지 못했어요(옛 방식 24시간으로 처리) — 줄을 확인해 주세요`, "warning");
  } else {
    showToast(`${kind === "change" ? "변경은" : "승인은"} 됐지만 서버가 ${_bpdKo(got)}로 기록했어요(고른 날짜 ${_bpdKo(want)}) — 줄을 확인해 주세요`, "warning");
  }
}
/** 관제 줄 칩 — 승인된 줄의 구매 날짜 */
function _bpdChip(r, nowMs) {
  if (!r || !r.purchase_date) return "";
  const live = (r.status === "applied" && Date.parse(r.expires_at) > nowMs) || r.status === "submitted";
  if (!live) return "";
  return `<span style="font-size:.6875rem;font-weight:700;background:#EFF6FF;color:#0066cc;border-radius:6px;padding:2px 8px;white-space:nowrap">📅 구매 ${_bpdShort(r.purchase_date)}</span>`;
}
/** 관제 줄 버튼 — 서버가 받는 줄에만(승인된 · 기한 안 · 구매양식 미제출). 날짜 변경은 날짜가 있는 건만. */
function _bpdRowActions(r, nowMs) {
  const id = parseInt(r && r.id, 10);
  if (!id || r.status !== "applied" || !r.decided_at || r.order_submission_id) return "";
  if (!(Date.parse(r.expires_at) > nowMs)) return "";
  const btn = "font-size:.7rem;font-weight:700;border-radius:7px;padding:4px 9px;cursor:pointer;white-space:nowrap";
  const dateBtn = r.purchase_date ? `<button type="button" onclick="campBlogPdOpen(${id})" style="${btn};background:#EFF6FF;color:#0066cc;border:1px solid #BFDBFE">📅 날짜 변경</button>` : "";
  const min = _bpdTodayKst(nowMs), max = _bpdMaxDate(nowMs);
  const box = "display:none;flex-basis:100%;padding:8px;border-radius:8px;margin-top:2px";
  const dateBox = r.purchase_date ? `<div id="bpdBox_${id}" style="${box};background:#EFF6FF;border:1px solid #BFDBFE">
          <div style="font-size:.72rem;color:#374151;margin-bottom:5px">지금 구매 날짜 <b>${_bpdKo(r.purchase_date)}</b> → 새 날짜를 고르세요(그날 밤 12시까지 · 블로거에게 안내가 갑니다)</div>
          <div style="display:flex;align-items:center;flex-wrap:wrap;gap:6px">
            <input type="date" id="bpdDate_${id}" min="${min}" max="${max}" oninput="campBlogPdInput(${id})" aria-label="새 구매 날짜" style="font-size:.74rem;border:1px solid #BFDBFE;border-radius:6px;padding:3px 6px">
            <span id="bpdInfo_${id}" style="font-size:.7rem;color:#6B7280"></span>
            <button type="button" onclick="campBlogPdOpen(${id})" style="font-size:.7rem;background:#F3F4F6;border:1px solid #E5E7EB;border-radius:6px;padding:4px 9px;cursor:pointer">닫기</button>
            <button type="button" onclick="campBlogDateChange(${id})" style="font-size:.7rem;font-weight:700;background:#0066cc;color:#fff;border:none;border-radius:6px;padding:4px 10px;cursor:pointer">변경 확정</button>
          </div>
        </div>` : "";
  return `<span style="display:inline-flex;gap:6px;flex-shrink:0">${dateBtn}<button type="button" onclick="campBlogCancelOpen(${id})" style="${btn};background:#FEF2F2;color:#DC2626;border:1px solid #FECACA">✕ 승인 취소</button></span>
        ${dateBox}
        <div id="bpdCancelBox_${id}" style="${box};background:#FFF7ED;border:1px solid #FED7AA">
          <textarea id="bpdReason_${id}" rows="2" placeholder="승인 취소 사유 (블로거에게 그대로 전달됩니다)" style="width:100%;box-sizing:border-box;font-size:.76rem;border:1px solid #E5E7EB;border-radius:6px;padding:6px"></textarea>
          <div style="display:flex;gap:6px;justify-content:flex-end;margin-top:6px">
            <button type="button" onclick="campBlogCancelOpen(${id})" style="font-size:.7rem;background:#F3F4F6;border:1px solid #E5E7EB;border-radius:6px;padding:4px 9px;cursor:pointer">닫기</button>
            <button type="button" onclick="campBlogApprovalCancel(${id})" style="font-size:.7rem;font-weight:700;background:#DC2626;color:#fff;border:none;border-radius:6px;padding:4px 10px;cursor:pointer">승인 취소 확정</button>
          </div>
        </div>`;
}
function _bpdToggle(id, which) {
  const a = document.getElementById("bpdBox_" + id), c = document.getElementById("bpdCancelBox_" + id);
  const t = which === "date" ? a : c, o = which === "date" ? c : a;
  if (o) o.style.display = "none";
  if (t) t.style.display = t.style.display === "none" ? "" : "none";
}
function campBlogPdOpen(appId) { _bpdToggle(appId, "date"); }
function campBlogCancelOpen(appId) { _bpdToggle(appId, "cancel"); }
function campBlogPdInput(appId) {
  const inp = document.getElementById("bpdDate_" + appId), info = document.getElementById("bpdInfo_" + appId);
  if (!inp || !info) return;
  info.textContent = _bpdInfoText(String(inp.value || ""), Date.now(), _bqAll.filter(x => x && x.id !== appId));   // 자기 자신은 셈에서 뺀다
}
async function campBlogDateChange(appId) {
  if (!_bqCampId) return;
  const inp = document.getElementById("bpdDate_" + appId);
  const chk = _bpdCheck(inp ? inp.value : "", Date.now());
  if (!chk.ok) { showToast(chk.reason === "none" ? "바꿀 구매 날짜를 골라 주세요" : chk.error, "warning"); return; }
  try {
    const res = await fetch(_campApi(`/${encodeURIComponent(_bqCampId)}/blog-purchase-date`), {
      method: "POST", headers: { "Content-Type": "application/json", ..._getAuthHeaders() },
      body: JSON.stringify({ applicationId: appId, purchaseDate: chk.date }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.ok) throw new Error(j.error || "HTTP " + res.status);
    if (j.unchanged) showToast("지금과 같은 날짜예요 — 바뀐 것이 없어요", "warning");
    else _bpdAckToast("change", chk.date, j.purchaseDate);
    await _loadCampControl(_bqCampId);
    if (typeof loadRecruitList === "function") loadRecruitList();
  } catch (e) { showToast(_irFail("날짜 변경 실패", e), "error"); }
}
async function campBlogApprovalCancel(appId) {
  if (!_bqCampId) return;
  const reason = (document.getElementById("bpdReason_" + appId)?.value || "").trim();
  if (!reason) { showToast("취소 사유를 입력해 주세요 (블로거에게 그대로 전달됩니다)", "warning"); return; }
  try {
    const res = await fetch(_campApi(`/${encodeURIComponent(_bqCampId)}/blog-approval-cancel`), {
      method: "POST", headers: { "Content-Type": "application/json", ..._getAuthHeaders() },
      body: JSON.stringify({ applicationId: appId, reason }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.ok) throw new Error(j.error || "HTTP " + res.status);
    showToast(j.already ? "이미 취소된 건이에요" : "승인을 취소했습니다 — 사유가 블로거에게 전달됐어요", j.already ? "warning" : "success");
    await _loadCampControl(_bqCampId);
    if (typeof loadRecruitList === "function") loadRecruitList();   // 카드 배지·자리 숫자 갱신
  } catch (e) { showToast(_irFail("승인 취소 실패", e), "error"); }
}

/** 🧩 관제 옵션별 현황표(061 3단계): 옵션 뷰(정원·상태) + 신청행 기반 오늘 집계.
 *  옵션 미등록 캠페인은 빈 문자열(표 미노출). */
function _seqMDk(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || "")); if (!m) return String(iso || "");
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return (+m[2]) + "/" + (+m[3]) + "(" + "일월화수목금토"[d.getUTCDay()] + ")";
}
function _campOptionTable(options, rows, now, today, kstDay, directByOpt) {
  if (!options || !options.length) return "";
  const agg = {};
  (rows || []).forEach(r => {
    const k = r.option_key; if (!k) return;
    agg[k] = agg[k] || { todayHold: 0, todaySub: 0, cumSub: 0 };
    const isToday = r.applied_at && kstDay(Date.parse(r.applied_at)) === today;
    const holdValid = r.status === "applied" && r.expires_at && Date.parse(r.expires_at) > now;
    if (r.status === "submitted") agg[k].cumSub++;
    if (isToday && holdValid) agg[k].todayHold++;
    if (r.status === "submitted" && r.submitted_at && kstDay(Date.parse(r.submitted_at)) === today) agg[k].todaySub++;
  });
  const escT = s => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const stTxt = { open: ["진행중", "#065F46", "#D1FAE5"], soldout: ["마감", "#B91C1C", "#FEE2E2"], today_done: ["오늘마감", "#92400E", "#FEF3C7"], waiting: ["대기 · 앞 상품 마감 후", "#8A5A00", "#FFF1D6"], closed: ["마감", "#6B7280", "#F3F4F6"], paused: ["일시 멈춤 · 품절", "#B42318", "#FDE4E1"] };   // ★ 결정 229
  const th = t => `<th style="text-align:${t.a || "left"};font-weight:700;color:#6B7280;padding:5px 8px;border-bottom:1px solid #E5E7EB;white-space:nowrap">${t.l}</th>`;
  const td = (v, a) => `<td style="text-align:${a || "left"};padding:5px 8px;border-bottom:1px solid #F3F4F6;white-space:nowrap">${v}</td>`;
  const body = options.map(o => {
    const a = agg[o.optKey] || { todayHold: 0, todaySub: 0, cumSub: 0 };
    // ★ 결정 240: 바로 구매(그 상품으로 확정된 공고 밖 주문)도 오늘 제출·누적 확정에 넣고, 몇 건인지 옆에 적는다.
    const dx = (directByOpt && directByOpt[o.optKey]) || null;
    const dTxt = n => n ? ` <span style="color:#6B7280;font-size:.6875rem" title="바로 구매(공고 참여 없이 낸 주문)">(바로 ${n})</span>` : "";
    let s = stTxt[o.status] || stTxt.open;
    // ★ 결정 228: 날짜별 상품 일정표 공고는 대기 상품이 열리는 날을 말한다(없으면 정규 일정 뒤 추가 모집 결정 대기)
    if (o.seqDays && o.status === "waiting") s = [o.opensOn ? "대기 · " + _seqMDk(o.opensOn) + " 시작" : "대기 · 추가 모집 결정", s[1], s[2]];
    const rt = o.recruitTotal ? o.recruitTotal + "명" : "무제한";
    const pay = o.payAmount ? Number(o.payAmount).toLocaleString() + "원" : "-";
    return `<tr>${td("<b>" + escT(o.optKey) + "</b>")}${td(pay, "right")}${td(String(a.todayHold), "center")}${td(String(a.todaySub + (dx ? dx.today : 0)) + dTxt(dx && dx.today), "center")}${td(String(a.cumSub + (dx ? dx.n : 0)) + dTxt(dx && dx.n), "center")}${td(rt, "center")}${td(`<span style="font-size:.6875rem;font-weight:700;background:${s[2]};color:${s[1]};border-radius:6px;padding:2px 7px">${s[0]}</span>`, "center")}</tr>`;
  }).join("");
  return `<div style="margin:2px 0 12px">
    <div style="font-size:.74rem;font-weight:700;color:#5B21B6;margin-bottom:5px">🧩 옵션별 현황</div>
    <div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:.72rem">
      <thead><tr>${th({ l: "옵션" })}${th({ l: "금액", a: "right" })}${th({ l: "오늘 진행중", a: "center" })}${th({ l: "오늘 제출", a: "center" })}${th({ l: "누적 확정", a: "center" })}${th({ l: "정원", a: "center" })}${th({ l: "상태", a: "center" })}</tr></thead>
      <tbody>${body}</tbody>
    </table></div>
  </div>`;
}

/** 🛒 바로 구매 묶음(결정 241): 공고 참여 없이 구매양식 링크·담당자 수동제출로 들어온 구매 — 위 목록(공고 참여)에는 없다.
 *  재료 = 서버 directSummary.rows(정원 엔진과 같은 셈 · 한 구매 = 한 줄). 공유 작업은 나눌 수 없다고 말하고, 실패는 확인 못 함. */
function _campDirectTable(ds) {
  if (!ds) return "";
  const box = inner => `<div style="margin:2px 0 12px">
    <div style="font-size:.74rem;font-weight:700;color:#9A3412;margin-bottom:5px">🛒 바로 구매 — 공고 참여 없이 구매양식으로 들어온 구매</div>${inner}</div>`;
  const note = t => `<div style="font-size:.72rem;color:#6B7280;padding:6px 2px">${t}</div>`;
  if (!ds.countable) return ds.shared ? box(note("한 작업표에 공고가 여러 개라 어느 공고의 바로 구매인지 나눌 수 없습니다.")) : "";
  if (!Array.isArray(ds.rows)) return box(note("바로 구매 목록을 불러오지 못했습니다. 잠시 후 다시 열어 주세요."));
  if (!ds.rows.length) return box(note("바로 구매가 없습니다."));
  const escT = s => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const fmt = iso => iso ? new Date(iso).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
  const th = t => `<th style="text-align:${t.a || "left"};font-weight:700;color:#6B7280;padding:5px 8px;border-bottom:1px solid #E5E7EB;white-space:nowrap">${t.l}</th>`;
  const td = (v, a) => `<td style="text-align:${a || "left"};padding:5px 8px;border-bottom:1px solid #F3F4F6;white-space:nowrap">${v}</td>`;
  const src = { link: "구매양식 링크", manual: "담당자 수동제출" };
  const body = ds.rows.map(r => `<tr>${td(fmt(r.submittedAt))}${td("<b>" + escT(r.name || "(이름 없음)") + "</b>" + (r.popularPurpose ? ' ' + _campPurposeBadge(r.popularPurposeDetail, true) : "")
      + ((Array.isArray(r.ruleFlags) && r.ruleFlags.length) ? ' <span style="font-size:.6875rem;font-weight:700;background:#FEE2E2;color:#B91C1C;border-radius:6px;padding:1px 6px" title="공고 참여 규칙에 걸린 바로 구매 — 막지 않고 표시만 합니다(입금 여부는 담당자가 정합니다)">⚠ ' + escT(r.ruleFlags.join(" · ")) + '</span>' : ""))}${td(r.phone4 ? "***" + escT(r.phone4) : "")}${td(escT(r.product || "-"))}${td(r.rowSeq != null ? r.rowSeq + "행" : "-", "center")}${td(src[r.source] || escT(r.source), "center")}</tr>`).join("");
  const more = ds.rows.length < (Number(ds.totalDirect) || 0) ? note(`최근 ${ds.rows.length}건만 보입니다(전체 ${ds.totalDirect}건).`) : "";
  return box(`<div style="overflow-x:auto;max-height:320px;overflow-y:auto"><table style="width:100%;border-collapse:collapse;font-size:.72rem">
      <thead><tr>${th({ l: "구매양식 제출" })}${th({ l: "이름" })}${th({ l: "연락처" })}${th({ l: "상품" })}${th({ l: "작업표", a: "center" })}${th({ l: "경로", a: "center" })}</tr></thead>
      <tbody>${body}</tbody></table></div>${more}`);
}

let _campPurposeDetails = [];
let _campPurposeClose = null;

// 데이터는 메모리에 두고 마크업에는 숫자 인덱스만 넣는다(인라인 JS 데이터 보간 금지).
function _campPurposeBadge(detail, direct = false) {
  const index = _campPurposeDetails.push(detail || null) - 1;
  const style = direct
    ? "font-size:.6875rem;font-weight:700;background:#FFEDD5;color:#C2410C;border-radius:6px;padding:1px 6px"
    : "font-size:.6875rem;font-weight:700;background:#FFF7ED;color:#9A3412;border-radius:6px;padding:2px 8px;white-space:nowrap";
  return `<button type="button" data-camp-purpose="${index}" aria-haspopup="dialog" title="이 구매로 얻은 참여권이 이후 인기상품 참여에 실제로 쓰였습니다 · 상세 보기" style="${style};border:0;font-family:inherit;cursor:pointer">🔥 인기상품목적 참여건</button>`;
}

function _campPurposeContent(detail) {
  const esc = v => String(v == null || v === "" ? "미확인" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const note = `<p style="margin:14px 0 0;color:#6B7280;font-size:.72rem;line-height:1.6">구매 기록 기준입니다. 구매양식·참여 신청에 기록된 선택값이며, 구매캡처 속 상품·옵션·수량과 같은지는 별도 확인이 필요합니다.</p>`;
  if (!detail || detail.status !== "ok" || !detail.purchase) return `<p role="status" style="margin:0;color:#9A3412;line-height:1.6">상세를 불러오지 못했습니다. 목록을 다시 열어 확인해 주세요.</p>${note}`;
  const p = detail.purchase;
  const date = p.submittedAt ? new Date(p.submittedAt) : null;
  const stamp = date && Number.isFinite(date.getTime()) ? date.toLocaleString("ko-KR", { timeZone: "Asia/Seoul", year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" }) : null;
  const field = (label, value) => `<div style="margin-top:12px"><div style="font-size:.7rem;font-weight:600;color:#6B7280;margin-bottom:4px">${label}</div><div style="font-size:.83rem;line-height:1.55;overflow-wrap:anywhere;white-space:pre-wrap">${esc(value)}</div></div>`;
  const qty = Number.isInteger(p.quantity) && p.quantity > 0 ? `${p.quantity}개` : null;
  const popularLabel = [detail.popularProduct, detail.popularOption].filter((v, i, all) => v && all.indexOf(v) === i).join(' · ');
  return `<div style="font-size:.72rem;font-weight:700;color:#9A3412">비인기 상품 구매 기록</div>`
    + field("상품명", p.product) + field("옵션", p.option) + field("고른 수량", qty) + field("구매양식 제출시각 (한국시간)", stamp)
    + `<div style="border-top:1px solid #E5E7EB;margin-top:16px;padding-top:2px">${field("실제 연결된 인기 상품", popularLabel)}</div>${note}`;
}

function _campBindPurposeButtons(root) {
  root.querySelectorAll('[data-camp-purpose]').forEach(button => button.addEventListener('click', () => {
    _campOpenPurposeDetail(Number(button.dataset.campPurpose), button);
  }));
}

function _campOpenPurposeDetail(index, trigger) {
  if (!Number.isInteger(index) || index < 0 || index >= _campPurposeDetails.length) return;
  if (_campPurposeClose) _campPurposeClose();
  const previousFocus = trigger || document.activeElement;
  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483000;background:rgba(15,23,42,.42);display:flex;align-items:center;justify-content:center;padding:20px;box-sizing:border-box';
  overlay.innerHTML = `<section role="dialog" aria-modal="true" aria-labelledby="campPurposeTitle" style="box-sizing:border-box;width:420px;max-width:100%;max-height:calc(100dvh - 40px);overflow:auto;background:#fff;border:1px solid #E5E7EB;border-radius:16px;box-shadow:0 20px 60px rgba(15,23,42,.22);padding:20px;color:#1F2937">
    <div style="display:flex;align-items:center;gap:12px;justify-content:space-between;margin-bottom:16px"><h3 id="campPurposeTitle" style="margin:0;font-size:.95rem">🔥 인기상품목적 구매 상세</h3><button type="button" aria-label="닫기" style="border:1px solid #E5E7EB;background:#fff;border-radius:7px;padding:5px 9px;color:#6B7280;font:inherit;cursor:pointer">닫기</button></div>
    ${_campPurposeContent(_campPurposeDetails[index])}</section>`;
  const closeButton = overlay.querySelector('button');
  const previousOverflow = document.body.style.overflow;
  const close = () => {
    overlay.remove();
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('focusin', onFocus, true);
    document.body.style.overflow = previousOverflow;
    _campPurposeClose = null;
    if (previousFocus && previousFocus.isConnected) previousFocus.focus();
  };
  const onKey = e => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(); }
    // 상세 안의 유일한 조작은 닫기. Tab/Shift+Tab 모두 배경으로 빠지지 않는다.
    else if (e.key === 'Tab') { e.preventDefault(); e.stopImmediatePropagation(); closeButton.focus(); }
  };
  const onFocus = e => { if (!overlay.contains(e.target)) closeButton.focus(); };
  closeButton.addEventListener('click', close);
  overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
  document.body.appendChild(overlay);
  document.body.style.overflow = 'hidden';
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('focusin', onFocus, true);
  _campPurposeClose = close;
  closeButton.focus();
}

/** 👥 소유자별 묶음표(063 3단계): 타계정 건이 있는 소유자만 노출(본계정 단독 참여자는 기존 목록으로 충분).
 *  묶음 키 = owner_phone8(서버 파생). 이름은 그 소유자의 본계정 행(phone8===owner_phone8)에서 취하고,
 *  없으면(타계정만 참여) 뒤4자리로 표기. 옵션표와 동일한 표 문법. */
function _campOwnerTable(rows, now) {
  const groups = {};
  (rows || []).forEach(r => {
    const owner = String(r.owner_phone8 || "");
    if (!owner) return;                       // 레거시 행(귀속 없음) — 묶음 대상 아님
    const g = groups[owner] || (groups[owner] = { owner, selfName: "", total: 0, sub: 0, hold: 0, submitted: 0 });
    const isSub = String(r.phone8) !== owner;
    if (!isSub && r.applicant_name) g.selfName = r.applicant_name;
    g.total++;
    if (isSub) g.sub++;
    if (r.status === "applied" && r.expires_at && Date.parse(r.expires_at) > now) g.hold++;
    if (r.status === "submitted") g.submitted++;
  });
  const list = Object.values(groups).filter(g => g.sub > 0).sort((a, b) => b.total - a.total);
  if (!list.length) return "";
  const escT = s => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const th = t => `<th style="text-align:${t.a || "left"};font-weight:700;color:#6B7280;padding:5px 8px;border-bottom:1px solid #E5E7EB;white-space:nowrap">${t.l}</th>`;
  const td = (v, a) => `<td style="text-align:${a || "left"};padding:5px 8px;border-bottom:1px solid #F3F4F6;white-space:nowrap">${v}</td>`;
  const body = list.map(g => {
    const who = g.selfName ? escT(g.selfName) : "(타계정만)";
    return `<tr>${td(`<b>${who}</b> <span style="color:#6a6a6f;font-size:.6875rem">***${g.owner.slice(-4)}</span>`)}${td(String(g.total), "center")}${td(String(g.sub), "center")}${td(String(g.hold), "center")}${td(String(g.submitted), "center")}</tr>`;
  }).join("");
  return `<div style="margin:2px 0 12px">
    <div style="font-size:.74rem;font-weight:700;color:#7C3AED;margin-bottom:5px">👥 타계정 묶음 (본계정 기준)</div>
    <div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:.72rem">
      <thead><tr>${th({ l: "본계정" })}${th({ l: "총 건수", a: "center" })}${th({ l: "타계정 건", a: "center" })}${th({ l: "진행중", a: "center" })}${th({ l: "제출확정", a: "center" })}</tr></thead>
      <tbody>${body}</tbody>
    </table></div>
  </div>`;
}

/** 📋 대조 카드 어휘 단일 출처 — 무시트 작업(탈 구글시트)에는 "시트"라고 쓰지 않는다.
 *  ★★ 판정은 서버가 실어 준 `sheetInfo.sheetless` 하나다(ID 모양으로 추측하지 않는다 —
 *     이관된 작업은 진짜 시트 ID 를 그대로 쓰면서 무시트가 된다).
 *  ★ 필드가 아예 없으면(구버전 백엔드) 종전 어휘를 그대로 쓴다 — 모르는 것을 "작업표"로
 *    단정하면 시트 기반 작업에서 담당자가 시트를 보지 않게 된다(그게 더 위험한 오표시).
 *  ★ 어휘를 함수 하나에 모으는 이유: 종전엔 같은 카드 안에서 '시트 로스터'·'시트 행'·
 *    '시트 반영'이 제각기 하드코딩돼, 한 곳만 고치면 카드 안에서 말이 갈렸다. */
function _srcWords(sheetless) {
  return sheetless === true
    ? { src: '작업표', roster: '작업표 줄', rows: '작업표 줄', title: '작업표 대조',
        sched: '작업표 일정', dates: '작업표 날짜',
        // ★ 무시트는 큐를 타지 않는다 — 제출 경로가 작업표에 바로 쓰고, 실패분은 자동 인계(10분)가 메운다
        behind: '작업표 기록이 아직 안 됐거나(자동 인계 대기 — 최대 10분) 줄이 정리됐을 수 있습니다.',
        noMirror: '이 작업의 장부가 아직 만들어지지 않았습니다. 잠시 후 다시 확인하세요.' }
    : { src: '시트', roster: '시트 로스터', rows: '시트 행', title: '시트 대조',
        sched: '시트 일정', dates: '시트 날짜',
        behind: '시트 반영이 아직 안 됐거나(큐 대기) 로스터 행이 지워졌을 수 있습니다.',
        noMirror: '이 탭이 아직 미러링되지 않았습니다(최대 5분). 잠시 후 다시 확인하세요.' };
}

/** 확정으로 안 잡힌 줄 목록 — "몇 행의 누구"인지 바로 짚어준다.
 *  ★ 캠페인 정원은 '위치'가 아니라 '숫자'(총원 − 확정)로 계산된다. 이 목록은 그 차이가
 *    시트의 어느 줄에서 비롯됐는지 찾아주는 것이지, 시스템이 그 줄을 비었다고 보는 게 아니다. */
function _campUnmatchedRows(list, w, counts, diff) {
  if (!Array.isArray(list) || !list.length) return "";
  w = w || _srcWords(false);
  const esc = s => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  /* ★★ 한 덩어리로 보여주지 않는다 — 종류마다 **할 일이 다르다**.
       ㉮ 홀드 이력 있음(만료·취소·지각) = 만료·취소 목록에서 찾아 [수동확정]할 수 있는 유일한 갈래
       ㉯ 홀드 없음 + 주문 있음 = 공고를 거치지 않은 정상 제출 → **조치 불필요**(만료·취소 목록에 없다)
       ㉰ 홀드도 주문도 없음 = 직원이 직접 적은 줄인지 확인
     종전엔 셋을 섞어 놓고 전부 "[수동확정]하세요"라고 안내해, 목록에 없는 건을 찾게 만들었다. */
  const kindOf = u => (u.hasHold ? "hold" : (u.hasOrder ? "order" : "none"));
  const TONE = { hold: ["#FFFBEB", "#FDE68A", "#92400E"], order: ["#F9FAFB", "#E5E7EB", "#6B7280"], none: ["#FEF2F2", "#FECACA", "#B91C1C"] };
  const chip = u => {
    const t = TONE[kindOf(u)] || TONE.hold;
    return `<span style="display:inline-block;background:${t[0]};border:1px solid ${t[1]};color:${t[2]};border-radius:6px;padding:2px 7px;margin:2px 3px 0 0;font-size:.7rem">`
      + `<b>${u.row != null ? u.row + "행" : "행?"}</b> ${esc(u.name) || "(이름 없음)"}`
      + (u.noPhone ? ` <span style="color:#B45309">연락처 없음</span>` : ` <span style="color:#6a6a6f">***${esc(u.phone4)}</span>`)
      + `</span>`;
  };
  const items = list.slice(0, 30).map(chip).join("");
  /* ★ 건수는 **서버가 준 값만** 쓴다(목록은 30건 상한이라 화면에서 세면 항상 30에서 멈춘다).
     ★ 없으면(구버전 백엔드) 요약 줄 자체를 그리지 않는다 — 모르는 것을 0으로 꾸미지 않는다. */
  const c = counts && typeof counts.total === "number" ? counts : null;
  const line = (color, text) => `<div style="color:${color};font-size:.7rem">${text}</div>`;
  const summary = !c ? "" : ""
    + (c.hold > 0 ? line("#92400E", `· <b>${c.hold}건</b> — 참여 기록은 있는데 확정이 아닙니다(만료·취소·기구매). 만료·취소 목록에서 기구매(🛍) 건을 찾아 <b>[수동확정]</b>하세요.`) : "")
    + (c.orderOnly > 0 ? line("#6B7280", `· <b>${c.orderOnly}건</b> — 공고를 거치지 않고 구매양식만 들어온 줄입니다(외부모집·직접 제출). <b>조치 불필요</b> — 만료·취소 목록에는 없습니다.`) : "")
    + (c.neither > 0 ? line("#B91C1C", `· <b>${c.neither}건</b> — 참여 기록도 주문도 없습니다. 직원이 직접 입력한 줄인지 확인하세요.`) : "")
    /* ★ 머리줄의 "차이"는 **줄 수 − 확정 수**라는 산수라 그대로 두고, 대조로 풀린 만큼을
         여기서 밝힌다 — 두 숫자가 말없이 다르면 "왜 196인데 179만 나오나"가 된다. */
    + (typeof diff === "number" && diff > c.total
        ? line("#065F46", `· 나머지 <b>${diff - c.total}건</b>은 연락처가 달라도 <b>주문 기록·소유자 번호로 확정과 짝지어진</b> 줄입니다(타계정 참여·연락처 오타).`) : "");
  return `<div style="margin-top:5px">`
    + `<div style="font-size:.7rem;color:#92400E;font-weight:700;margin-bottom:2px">확정으로 안 잡힌 ${w.rows}${c ? ` ${c.total}건` : ""}</div>`
    + summary
    + `<div style="margin-top:4px">${items}</div>`
    + `<div style="color:#6a6a6f;font-size:.6875rem;margin-top:3px">명의 연락처·소유자 연락처·주문 기록 세 가지로 대조합니다. 셋 다 짝이 없는 줄만 여기 나옵니다(연락처가 비어 있는 행은 대조가 불가능해 항상 나옵니다).</div>`
    + `</div>`;
}

/** 📋 시트 대조 카드(관제) — 연결 탭의 로스터 행 수 vs 확정 수, 그리고 시트 일정 적용 여부·사유.
 *  ★ 관측 전용이다. 여기 표시된 값이 캠페인 상태를 바꾸지 않는다(자동 종료 없음). */
function _campSheetInfo(si) {
  if (!si) return "";
  const w = _srcWords(si.sheetless);
  const esc = s => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const box = (bg, bd, html) => `<div style="margin:2px 0 12px;background:${bg};border:1px solid ${bd};border-radius:10px;padding:10px 12px;font-size:.74rem;line-height:1.65">${html}</div>`;
  const md = d => { const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(d || ""); return m ? `${+m[1]}/${+m[2]}` : (d || ""); };

  const parts = [];
  // ① 로스터 대조 — 차이가 있으면 그 수만큼 "시트엔 있는데 확정이 아닌 자리"다
  if (si.rosterRows > 0) {
    const diff = Number(si.diff) || 0;
    parts.push(`<b>${w.roster}</b> ${si.rosterRows}행 · <b>확정</b> ${si.confirmed}건`
      + (diff > 0
        ? ` → <span style="color:#B45309;font-weight:700">차이 ${diff}건</span>`
          + `<div style="color:#6B7280;font-size:.7rem">${w.src}에는 자리가 있는데 확정으로 안 잡힌 건입니다. 아래에서 <b>종류별로</b> 할 일이 다릅니다.</div>`
          + _campUnmatchedRows(si.unmatched, w, si.unmatchedCounts, diff)
        : diff < 0
          ? ` → <span style="color:#B45309;font-weight:700">확정이 ${-diff}건 더 많음</span>`
            + `<div style="color:#6B7280;font-size:.7rem">${w.behind}</div>`
          : ` <span style="color:#065F46;font-weight:700">✓ 일치</span>`));
  }
  // ② 시트 일정 적용 여부 — 미적용이면 왜인지(하루 완결·미러 미도달 등)
  const s = si.schedule;
  if (s) {
    const why = {
      applied: null,
      // ★ 기준이 시스템표(기본)일 때 — 시트에 날짜가 있어도 정원·마감은 시스템 값이 정한다
      system_basis: `이 시스템은 <b>모집 인원 기준이 시스템표</b>입니다 — ${w.src}에 진행 날짜가 있어도 그날 정원·마감일은 <b>일 모집인원 · 날짜별 조절 · 총모집(차수)</b>이 정합니다(아래 날짜는 ${w.src} 현황 참고용).`,
      single_date: `${w.dates}가 <b>${esc(md(s.firstDate))} 하루</b>뿐이라 <b>${w.sched}이 적용되지 않습니다</b>(날짜 2종 이상일 때만 인식). 마감은 발행폼의 총 모집인원으로 판정됩니다.`,
      no_parsable_date: `날짜 컬럼의 값을 해석하지 못해 ${w.sched}이 적용되지 않습니다.`,
      low_parse_ratio: `날짜 컬럼에 해석 불가한 값이 많아 ${w.sched}이 적용되지 않습니다.`,
      no_date_column: "연결 탭에서 날짜 컬럼(구매일자·시작일 등)을 찾지 못했습니다.",
      no_mirror: w.noMirror,
      no_tab: "연결된 탭 정보가 없습니다.",
      error: `${w.sched} 조회 중 오류가 발생했습니다.`,
    }[s.reason];
    if (s.applied) {
      parts.push(`<b>${w.sched}</b> 적용 중 · ${esc(md(s.firstDate))} ~ ${esc(md(s.lastDate))} · 날짜 ${s.distinctDates}종 / ${s.totalDated}행`);
    } else if (s.reason === "system_basis") {
      // ★ 이건 이상 상황이 아니라 **정상 기준**이다 — 경고(노란 박스)로 몰지 않는다
      parts.push(`<b>모집 기준</b> 시스템표 · ${why}`
        + (s.distinctDates ? `<div style="color:#6B7280;font-size:.7rem">${w.dates}: ${esc(md(s.firstDate))} ~ ${esc(md(s.lastDate))} · ${s.distinctDates}종 / ${s.totalDated}행</div>` : ""));
    } else if (why) {
      parts.push(`<b>${w.sched}</b> <span style="color:#B45309;font-weight:700">미적용</span> — ${why}`
        + (s.distinctDates ? `<div style="color:#6B7280;font-size:.7rem">인식된 날짜: ${s.dates.map(d => esc(md(d.date)) + "(" + d.rows + "행)").join(" · ")}</div>` : ""));
    }
  }
  if (!parts.length) return "";
  // ★ `system_basis`(모집 기준이 시스템표)는 정상 상태라 경고 색으로 칠하지 않는다 —
  //   전 공고가 상시 노란 박스가 되면 진짜 불일치 신호가 묻힌다(늑대소년 방지).
  const warn = (Number(si.diff) || 0) !== 0 || (s && !s.applied && s.reason !== "system_basis");
  return box(warn ? "#FFFBEB" : "#F0FDF4", warn ? "#FDE68A" : "#BBF7D0",
    `<div style="font-weight:700;color:${warn ? "#92400E" : "#065F46"};margin-bottom:4px">📋 ${w.title} — ${esc(si.tabName)}</div>` + parts.join('<div style="height:6px"></div>'));
}

async function _loadCampControl(campId) {
  if (_ccMode !== "manage" || String(campId) !== String(_ccCampId)) return;
  const manageSeq = ++_ccManageSeq;
  const body = document.getElementById("ccBody");
  const stats = document.getElementById("ccStats");
  try {
    const res = await fetch(_campApi(`/${encodeURIComponent(campId)}/applications`), { headers: _getAuthHeaders() });
    const j = await res.json();
    if (!res.ok || !j.ok) throw new Error(j.error || "HTTP " + res.status);
    if (manageSeq !== _ccManageSeq || _ccMode !== "manage" || String(campId) !== String(_ccCampId)) return;
    const rows = j.data || [];
    _campPurposeDetails = [];
    // 오늘(KST) 집계 — 유효홀드는 시각 기준(만료시각 경과분은 만료로 분류)
    const now = Date.now();
    const kstDay = ms => new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 10);
    const today = kstDay(now);
    let holds = 0, subs = 0, exps = 0;
    // 127: blog_rejected 도 타임라인에 남긴다(반려 이력 확인). blog_pending 은 위 전용 큐가 담당.
    const items = rows.filter(r => ["applied", "submitted", "expired", "cancelled", "blog_rejected"].includes(r.status));
    items.forEach(r => {
      const isToday = r.applied_at && kstDay(Date.parse(r.applied_at)) === today;
      const holdValid = r.status === "applied" && r.expires_at && Date.parse(r.expires_at) > now;
      if (!isToday) return;
      if (holdValid) holds++;
      else if (r.status === "submitted") subs++;
      else if (r.status === "expired" || (r.status === "applied" && !holdValid)) exps++;
    });
    // 👥 타계정(063): 명의 phone8 ≠ 소유자 phone8 = 타계정 건. 오늘 타계정 건수도 함께 표기.
    const _isSubRow = r => !!(r.owner_phone8 && String(r.owner_phone8) !== String(r.phone8));
    const todaySubCnt = items.filter(r => r.applied_at && kstDay(Date.parse(r.applied_at)) === today && _isSubRow(r)).length;
    // ★ 결정 240: 바로 구매(공고 참여 없이 구매양식으로 낸 주문 · 제출 시각 기준)도 오늘·누적에 함께 말한다.
    const ds = j.directSummary || null;
    const directTxt = !ds ? "" : (ds.countable
      ? ` · 바로 구매 오늘 ${ds.todayDirect} / 누적 ${ds.totalDirect} (확정 합계 누적 ${ds.totalConfirmed})` + (ds.byOption ? "" : " · 상품별 바로 구매는 확인 못 함")
      : (ds.shared ? " · 바로 구매: 공유 작업이라 나눌 수 없음" : ""));
    if (stats) stats.textContent = `오늘 · 진행중 ${holds} / 제출 ${subs} / 만료 ${exps}` + (todaySubCnt ? ` / 타계정 ${todaySubCnt}` : "") + directTxt;
    // 📝 127 블로그 승인 대기 큐 — blog_pending 행이 있을 때만 표가 뜬다
    const blogQueueHtml = _campBlogQueue(rows, campId, j.minBlogGrade);   // ★ 결정 508: 공고 최소 등급(서버가 같이 준다)
    // 🧩 옵션별 현황표(061 3단계) — 옵션 등록 캠페인만
    const optTableHtml = _campOptionTable(j.options || [], items, now, today, kstDay, ds && ds.countable && ds.byOption ? ds.byOption : null);
    // 👥 타계정 묶음(063): 소유자별 건수 — "한 리뷰어가 실제 몇 건 진행 중인가"를 즉시 파악(사재기 관측)
    const ownerTableHtml = _campOwnerTable(items, now);
    const directTableHtml = _campDirectTable(ds);
    // 📋 시트 대조 — "시트엔 100행인데 확정 99" / "하루 완결이라 시트 일정 미적용"을 여기서 확인
    const sheetHtml = _campSheetInfo(j.sheetInfo);
    if (!items.length) {
      body.innerHTML = blogQueueHtml + sheetHtml + optTableHtml + directTableHtml + `<div style="padding:30px;text-align:center;color:#6a6a6f">공고 참여 이력이 없습니다.</div>`;
      _campBindPurposeButtons(body);
      return;
    }
    const chip = (bg, fg, tx) => `<span style="font-size:.6875rem;font-weight:700;background:${bg};color:${fg};border-radius:6px;padding:2px 8px;white-space:nowrap">${tx}</span>`;
    const fmtT = iso => iso ? new Date(iso).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
    const overdueT = sec => {
      let n = Math.max(0, Math.floor(Number(sec) || 0));
      const d = Math.floor(n / 86400); n %= 86400;
      const h = Math.floor(n / 3600); n %= 3600;
      const m = Math.floor(n / 60); const s = n % 60;
      return [d && `${d}일`, h && `${h}시간`, m && `${m}분`, (s || (!d && !h && !m)) && `${s}초`].filter(Boolean).join(" ");
    };
    // 126: 자동 정리 고지 — 화면이 무슨 일이 일어났는지 말한다(조용한 자동 처리 금지).
    const autoNote = items.some(r => r.dismissed_by === "auto")
      ? `<div style="margin:2px 0 8px;padding:7px 10px;background:#F9FAFB;border:1px solid #E5E7EB;border-radius:8px;font-size:.72rem;color:#4B5563">🚫 <b>미참여(자동)</b>·<b>취소 · 자동정리</b> = 구매시간이 만료됐거나 취소된 건 중 <b>연결된 구매 제출이 하나도 없어</b> 시스템이 정리한 건입니다. 나중에 구매 제출이 도착하면 자동으로 다시 목록에 올라옵니다. 실제 구매를 확인했다면 [✅ 구매확인]을 누르세요.</div>`
      : "";
    body.innerHTML = blogQueueHtml + sheetHtml + autoNote + optTableHtml + directTableHtml + ownerTableHtml + items.sort((a, b) => new Date(b.applied_at) - new Date(a.applied_at)).map(r => {
      const holdValid = r.status === "applied" && r.expires_at && Date.parse(r.expires_at) > now;
      const dismissed = !!r.dismissed_at;   // 취소확정(미참여) — 종료 마커
      // 126: 시스템이 정리한 건(주문 흔적 0인 만료)과 사람이 판단한 건을 **구분해서 표기**한다.
      //   같은 "취소확정"으로 뭉뚱그리면 누가 확정했는지 알 수 없다(조용한 자동 처리 금지).
      const autoDismissed = dismissed && r.dismissed_by === "auto";
      const hasOrder = !!r.order_submitted_at;
      const submissionType = hasOrder ? String(r.order_submission_type || "standard") : "";
      let st;
      if (r.status === "submitted" && submissionType === "late") st = chip("#EDE9FE", "#5B21B6", "🛍 기구매/지각 주문도착");
      else if (r.status === "submitted" && submissionType === "external") st = chip("#CCFBF1", "#0F766E", "✓ 외부모집 수동제출");
      else if (r.status === "submitted" && hasOrder) st = chip("#D1FAE5", "#065F46", "✓ 구매양식 제출");
      else if (r.status === "submitted") st = chip("#FEF3C7", "#92400E", "✓ 구매확인 수동확정");
      else if (holdValid) st = chip("#FEF3C7", "#92400E", "⏳ 진행중");
      //   자동 정리는 원래 상태를 밝혀 말한다 — 만료와 자발 취소는 사유가 다른데 한 라벨로 뭉치면 대조가 안 된다.
      else if (dismissed) st = chip("#E5E7EB", "#4B5563",
        autoDismissed ? (r.status === "cancelled" ? "🚫 취소 · 자동정리" : "🚫 미참여(자동)") : "🚫 취소확정");
      else if (r.status === "cancelled") st = chip("#F3F4F6", "#6B7280", "취소");
      else if (r.status === "blog_rejected") st = chip("#FEF3C7", "#92400E", "↩ 반려");
      else st = chip("#FEE2E2", "#B91C1C", "구매시간만료");
      const late = r.status !== "submitted" && submissionType === "late"
        ? chip("#EDE9FE", "#5B21B6", "🛍 기구매/지각 주문도착") : "";
      const orderStamp = !hasOrder ? "" : submissionType === "late"
        ? `<div style="flex-basis:100%;padding-left:72px;color:#5B21B6;font-size:.7rem"><b>주문제출시각</b> ${fmtT(r.order_submitted_at)}`
          + (r.order_overdue_seconds == null ? " · 초과시간 확인 불가" : ` · <b>${overdueT(r.order_overdue_seconds)} 초과</b>`) + `</div>`
        : `<div style="flex-basis:100%;padding-left:72px;color:${submissionType === "external" ? "#0F766E" : "#065F46"};font-size:.7rem"><b>제출시각</b> ${fmtT(r.order_submitted_at)}</div>`;
      // 단순 일반 참여가 아니라, 서버의 FIFO 크레딧 매칭에서 실제 인기상품 사용건과
      // 짝지어진 일반상품 제출만 별도로 표시한다.
      const popularPurpose = r.popular_purpose === true
        ? _campPurposeBadge(r.popular_purpose_detail) : "";
      // 👥 063: 명의 구분 — 타계정 건은 소유자(본계정) 뒤4자리를 함께 표기(묶음 추적)
      const acct = _isSubRow(r) ? chip("#F1EAFE", "#7C3AED", "타 · 본계정 ***" + String(r.owner_phone8).slice(-4)) : "";
      // ★ 리뷰 #4: 확정 버튼은 만료·취소 건만(서버 의도 = 기구매 구제 경로).
      //   진행중(applied)은 확정 시 주문 링크가 영구 결번되므로 버튼 미노출(정상 제출 경로로 확정되게 둠).
      //   취소확정(dismissed)된 건은 종료 처리라 버튼을 다시 띄우지 않는다("다시 알림 안 뜸").
      //   ★ 자동 취소확정(auto)된 건도 [구매확인]은 남긴다 — 시스템 주문 링크가 없는 실구매(외부 결제·수기 입력)를
      //     확정할 길이 막히면 막다른 길이 된다. 서버 confirm 은 dismissed_at 을 되돌리므로 그대로 통과한다.
      const canConfirm = (r.status === "expired" || r.status === "cancelled") && (!dismissed || autoDismissed);
      const canDismiss = (r.status === "expired" || r.status === "cancelled") && !dismissed;
      const escT = s => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      const cid = String(campId).replace(/[^a-z0-9_]/gi, "");
      const aid = parseInt(r.id, 10);
      // 구매확인 = 실제 구매 확인 → 자리 확정 / 취소확정(미참여) = 종료 처리(이후 숨김)
      const actions = (canConfirm || canDismiss) ? `<span style="display:inline-flex;gap:6px;flex-shrink:0">
          ${canConfirm ? `<button onclick="campManualConfirm('${cid}',${aid},${r.late_order_id ? 1 : 0})" title="구매 완료 확인 → 자리 확정(카운터·모집 잔여 즉시 반영)" style="font-size:.7rem;font-weight:700;background:#e8f1fe;color:#0066cc;border:1px solid #a6c8fb;border-radius:7px;padding:4px 9px;cursor:pointer;white-space:nowrap">✅ 구매확인</button>` : ""}
          ${canDismiss ? `<button onclick="campDismiss('${cid}',${aid})" title="미참여로 취소 확정 → 이후 로그·알림에서 숨김" style="font-size:.7rem;font-weight:700;background:#FEF2F2;color:#DC2626;border:1px solid #FECACA;border-radius:7px;padding:4px 9px;cursor:pointer;white-space:nowrap">🚫 취소확정<span style="font-weight:600;opacity:.72"> ·미참여</span></button>` : ""}
        </span>` : "";
      return `<div style="display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:9px 4px;border-bottom:1px solid #F3F4F6;font-size:.8rem">
        <b style="min-width:64px">${escT(r.applicant_name)}</b>
        <span style="color:#6a6a6f;font-size:.7rem">***${String(r.phone8 || "").replace(/\D/g, "").slice(-4)}</span>
        ${st}${_bpdChip(r, now)}${late}${popularPurpose}${acct}
        <span style="margin-left:auto;color:#6a6a6f;font-size:.6875rem">신청 ${fmtT(r.applied_at)}${r.status === "applied" && r.turn_starts_at && new Date(r.turn_starts_at) > new Date() ? " · 대기 " + fmtT(r.turn_starts_at) + " 시작" : ""}${r.expires_at ? " · 마감 " + fmtT(r.expires_at) : ""}</span>
        ${actions}
        ${_bpdRowActions(r, now)}
        ${orderStamp}
      </div>`;
    }).join("");
    _campBindPurposeButtons(body);
  } catch (e) {
    if (manageSeq !== _ccManageSeq || _ccMode !== "manage" || String(campId) !== String(_ccCampId)) return;
    body.innerHTML = `<div style="padding:24px;text-align:center;color:#DC2626">${String(_irFail("불러오기 실패", e)).replace(/</g, "&lt;")}</div>`;
  }
}

async function campManualConfirm(campId, appId, hasLate) {
  const msg = hasLate
    ? "이 신청을 수동 확정할까요?\n(만료 후 도착한 구매 제출이 있어요 — 카운터에 즉시 반영됩니다)"
    : "⚠ 연결된 구매 제출이 없는 신청이에요.\n실제 구매를 먼저 확인하셨나요? 확정하면 카운터·모집 잔여가 즉시 소진됩니다.";
  if (!confirm(msg)) return;
  try {
    const res = await fetch(_campApi(`/${encodeURIComponent(campId)}/confirm`), {
      method: "POST",
      headers: { "Content-Type": "application/json", ..._getAuthHeaders() },
      body: JSON.stringify({ applicationId: appId }),
    });
    const j = await res.json();
    if (!res.ok || !j.ok) throw new Error(j.error || "HTTP " + res.status);
    showToast(j.already ? "이미 구매확인된 신청입니다." : "구매확인되었습니다.", "success");
    await _loadCampControl(campId);
  } catch (e) {
    showToast(_irFail("구매확인 실패", e), "error");
  }
}

// 취소확정(미참여) — 만료·취소 건을 종료 처리. 이후 로그 버튼·지각 배지·만료 집계에서 숨겨진다.
async function campDismiss(campId, appId) {
  if (!confirm("이 참여를 '미참여'로 취소 확정할까요?\n확정하면 이후 로그·알림에서 숨겨집니다. (실제로 구매한 건이면 대신 [구매확인]을 누르세요.)")) return;
  try {
    const res = await fetch(_campApi(`/${encodeURIComponent(campId)}/dismiss`), {
      method: "POST",
      headers: { "Content-Type": "application/json", ..._getAuthHeaders() },
      body: JSON.stringify({ applicationId: appId }),
    });
    const j = await res.json();
    if (!res.ok || !j.ok) throw new Error(j.error || "HTTP " + res.status);
    showToast(j.already ? "이미 취소확정된 신청입니다." : "취소 확정되었습니다.", "success");
    await _loadCampControl(campId);
  } catch (e) {
    showToast(_irFail("취소확정 실패", e), "error");
  }
}

/* ═══════════════════════════════════════════════════════════════
   저장 후 안내 카드의 "바뀐 항목" 목록 재료
   ───────────────────────────────────────────────────────────────
   ★ 표시 보조일 뿐 **저장 여부를 가르지 않는다** — 여기서 무엇이 나오든
     저장은 그대로 진행된다(빈 목록이어도 카드는 뜬다).
   ★ 확실히 비교되는 필드만 센다. 모르는 필드는 목록에서 뺀다 —
     틀린 목록은 빈 목록보다 나쁘다(그래서 목록이 비면 카드가 항목을
     그리지 않고 중립 문구를 쓴다. "바뀐 내용 없음"이라고 단정하지 않는다).
   ★ 비교 대상은 **저장 직전 payload ↔ 모달을 열 때 서버에서 받은 값**.
     payload 에 없는 키(축약 화면이 미전송한 필드)는 애초에 비교하지 않는다.
═══════════════════════════════════════════════════════════════ */
const _RF_DIFF_FIELDS = [
  ["title",             "공고 제목"],
  ["manager",           "담당자"],
  ["channel",           "구매채널"],
  ["channel_custom",    "구매채널"],
  ["time_range",        "구매시간대"],
  ["delivery_type",     "배송유형"],
  ["required_delivery_memo", "필수 배송메세지"],   // 결정 260
  ["shipping_fee_type", "배송비 조건"], ["shipping_fee", "배송비 금액"], ["agreed_coupon", "사전 협의 쿠폰"],   // 결제금액 규칙(2026-12-07)
  ["classify_candidates", "분류 후보"],          // 결정 383
  ["review_fee",        "리뷰비"],
  ["notes",             "유의사항"],
  ["chat_url",          "카톡 팀채팅방"],
  ["linked_tab_name",   "연결 탭"],
  ["linked_sheet_id",   "연결 탭"],
  ["max_slots",         "모집인원"],
  ["status",            "상태"],
  ["deadline",          "종료일"],
  ["review_type",       "리뷰타입"],
  ["start_date",        "시작일"],
  ["window_start",      "구매시간"],
  ["window_end",        "구매시간"],
  ["daily_limit",       "하루 진행 인원"],
  ["recruit_total",     "총 모집인원"],
  ["hold_ttl_min",      "자리 유효시간"],
  ["close_buffer_min",  "마감 버퍼"],
  ["multi_account_mode","참여 방식"],
  ["multi_daily_limit", "타계정 하루한도"],
  ["sub_hold_ttl_min",  "타계정 자리 유효시간"],
  ["repurchase_days",   "재참여 제한"],
  ["skip_weekends",     "주말 포함 여부"],
  ["reviewer_hidden",   "리뷰어에게 숨김"],
  ["transfer_bank",     "이체은행"],
  ["transfer_memo",     "통장표시"],
  ["landing_url",       "상품 URL"],
  ["thumbnail_url",     "썸네일"],
  ["badges",            "배지"],
];
const _RF_DIFF_WORKDETAIL = [
  ["productLines",    "상품 정보"],
  ["inflowGuideHtml", "유입가이드"],
  ["reviewGuide",     "리뷰가이드"],
  ["specialNotes",    "특이사항"],
];

/** 값 정규화 — 서버가 준 형식(타임스탬프·'10:00:00'·숫자 문자열)과 폼 값의 표기 차이를 흡수 */
function _rfNormVal(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "boolean") return v ? "1" : "0";
  if (typeof v === "number")  return String(v);
  if (Array.isArray(v))       return v.map(_rfNormVal).join("|");
  if (typeof v === "object")  { try { return JSON.stringify(v); } catch(_) { return ""; } }
  let s = String(v).trim();
  const dm = s.match(/^(\d{4}-\d{2}-\d{2})[T ]/);   if (dm) return dm[1];   // 타임스탬프 → 날짜
  const tm = s.match(/^(\d{2}:\d{2}):\d{2}$/);      if (tm) return tm[1];   // '10:00:00' → '10:00'
  if (/^-?\d+\.0+$/.test(s)) s = s.replace(/\.0+$/, "");                    // numeric '1000.00' → '1000'
  return s;
}
/** ★ 빈 값과 0 은 같은 상태로 본다(실측 오탐) — 서버가 NULL 로 준 숫자 칸을 폼이 0 으로
 *  채워 되보내므로, 그대로 비교하면 **아무것도 안 고쳐도** "모집인원 바뀜"이 뜬다.
 *  0 ↔ 비움은 서버가 어차피 같은 값(0)으로 저장하므로 표시하지 않아도 거짓이 아니다. */
function _rfSame(a, b) {
  const x = _rfNormVal(a), y = _rfNormVal(b);
  if (x === y) return true;
  const blankish = v => v === "" || v === "0";
  return blankish(x) && blankish(y);
}
/** 옵션표/구간표는 서버(snake_case)와 폼(camelCase) 키가 달라 양쪽을 다 읽는다 */
function _rfNormOptRows(list) {
  return (Array.isArray(list) ? list : []).map(o => [
    String(o.optKey ?? o.opt_key ?? "").trim(),
    String(o.optionUrl ?? o.option_url ?? "").trim(),
    _rfNormVal(o.payAmount    ?? o.pay_amount    ?? 0),
    _rfNormVal(o.recruitTotal ?? o.recruit_total ?? 0),
    _rfNormVal(o.dailyLimit   ?? o.daily_limit   ?? 0),
  ].join("~")).sort().join("|");
}
function _rfNormFeeRows(list) {
  return (Array.isArray(list) ? list : []).map(r => [
    _rfNormVal(r.effectiveFrom ?? r.effective_from ?? ""),
    _rfNormVal(r.reviewFee     ?? r.review_fee     ?? 0),
  ].join("~")).sort().join("|");
}

/** 저장 직전 payload ↔ 로드값 대조 → 바뀐 항목 라벨(중복 제거, 화면 순서 유지) */
function _rfChangedLabels(payload) {
  const loaded = window._recruitEditLoaded;
  if (!loaded || window._recruitEditLoadFailed) return [];   // 모르면 목록을 만들지 않는다
  const out = [];
  const push = l => { if (l && out.indexOf(l) === -1) out.push(l); };

  _RF_DIFF_FIELDS.forEach(([k, label]) => {
    if (!(k in payload)) return;                              // 미전송 필드는 비교 대상 아님
    if (!_rfSame(payload[k], loaded[k])) push(label);
  });

  if (payload.work_detail && typeof payload.work_detail === "object") {
    const wd = loaded.work_detail || {};
    _RF_DIFF_WORKDETAIL.forEach(([k, label]) => {
      if (!_rfSame(payload.work_detail[k], wd[k])) push(label);
    });
  }
  if (Array.isArray(payload.options) && Array.isArray(window._recruitEditLoadedOpts)) {
    if (_rfNormOptRows(payload.options) !== _rfNormOptRows(window._recruitEditLoadedOpts)) push("진행상품·옵션");
  }
  if (Array.isArray(payload.fee_schedules) && Array.isArray(window._recruitEditLoadedFees)) {
    if (_rfNormFeeRows(payload.fee_schedules) !== _rfNormFeeRows(window._recruitEditLoadedFees)) push("기간별 리뷰비");
  }
  return out;
}

/** 저장 차단·실패 안내 — 모달 안쪽(토스트 금지: 덮개 아래로 깔려 안 보인다) */
/** 연결 탭을 "사람이 비웠는가" — 복원 실패·목록 미로드는 판단 불가로 보고 미전송(=기존 연결 유지).
 *  ★ 이 구분이 없으면 탭 리네임·아카이브·목록 조회 실패 때 저장 한 번에 시트 연결이 사라진다. */
function _rfExplicitUnlink() {
  if (!_recruitEditId) return true;                       // 신규 공고는 "연결 안 함"이 곧 의도
  const sel = document.getElementById("rf_linked_tab");
  if (!sel || sel.options.length <= 1 || !_recruitTabList.length) return false;   // 목록을 못 받았다
  if (_rfLinkedMiss && _rfLinkedMiss.source === "campaign") return false;         // 저장된 탭을 못 찾았다
  return true;
}

function _rfSaveBlocked(msg, opts) {
  // ★ 붙일 자리를 못 찾으면(레이아웃 변형) 조용히 삼키지 않는다 — 토스트로라도 사유를 말한다.
  const shown = (typeof recruitSaveBlock === "function")
    ? recruitSaveBlock(msg, (opts && opts.go) || undefined) : false;
  if (!shown) showToast(msg, "error");   // 구버전 모듈·렌더 실패 폴백
}
/** [점검 항목 보기 ↑] — 자동 점검 블록으로 스크롤 + 깜빡임 */
function _rfGoToCheck() {
  const body = document.querySelector("#recruitModal .modal-body");
  const target = document.getElementById("rf_part_check") || document.getElementById("rf_status");
  if (!target) return;
  try { target.scrollIntoView({ block: "center", behavior: "smooth" }); }
  catch (_) { if (body) body.scrollTop = body.scrollHeight; }
  target.classList.remove("rf-chk-blink");
  void target.offsetWidth;
  target.classList.add("rf-chk-blink");
  setTimeout(() => target.classList.remove("rf-chk-blink"), 2400);
}

/* ═══════════════════════════════════════
   공고 저장 (등록 / 수정)
═══════════════════════════════════════ */
async function saveRecruitPostImpl() {
  // Presence, not validity: incomplete/unknown dual settings must never fall through.
  // ★ 결정 341 출시 — 동시진행 표시(채널·편집기·거부된 후보·저장본)가 하나라도 있으면 편집기 값이
  //   완전할 때만 저장한다. 불완전·불명은 일반 저장으로 흘리지 않고 이유와 함께 네트워크 전에 막는다.
  let _rfDualProduct = null;
  if (document.getElementById("rf_channel")?.value === "네이버+쿠팡"
      || document.querySelector("#rf_opt_rows .rf-dual-editor") || window._rfDualRejected
      || window._recruitEditLoaded?.work_detail?.dualChannelProduct) {
    try { _rfDualProduct = rfDualSaveProduct(); }
    catch (e) {
      _rfSaveBlocked(_irFail("동시진행 공고를 저장할 수 없습니다", e, "두 구매처 입력을 확인해주세요."));
      return;
    }
  }
  if (_recruitEditId && window._recruitEditLoadFailed) {
    _rfSaveBlocked("기존 공고 정보를 완전히 불러오지 못해 저장을 차단했습니다. 새로고침 후 다시 시도해주세요.");
    return;
  }
  if (typeof recruitSaveBlockClear === "function") recruitSaveBlockClear();   // 지난 사유 지우고 시작
  syncRecruitAutomaticBadges();
  const title    = document.getElementById("rf_title").value.trim();
  const channel  = document.getElementById("rf_channel").value.trim();
  const manager  = document.getElementById("rf_manager").value.trim();
  const chatUrl  = document.getElementById("rf_chat_url").value.trim();
  const chatEnabled = !!document.getElementById("rf_chat_enabled")?.checked;
  if (!title)   { _rfSaveBlocked("공고 제목을 입력해주세요."); document.getElementById("rf_title").focus(); return; }
  if (!channel) { _rfSaveBlocked("구매채널을 선택해주세요."); return; }
  if (chatEnabled && !chatUrl) { _rfSaveBlocked("팀채팅방 URL을 입력해주세요."); document.getElementById("rf_chat_url").focus(); return; }

  // ★ 결정 512 — 블로그 공고의 빠른 포스팅 추가금 구간이 틀렸으면 네트워크 전에 막는다(서버도 쓰기 전 400 으로 다시 막는다).
  let _bfbTiers = null;
  if (document.getElementById("rf_work_kind")?.value === "blog") {
    const _bfr = rfBfbRead();
    if (!_bfr.ok) { _rfSaveBlocked(_bfr.error); return; }
    _bfbTiers = _bfr.tiers;
  }

  // ★ 결정 522 — 블로그 가이드 칸이 틀렸으면 네트워크 전에 막는다(서버도 쓰기 전 400 으로 다시 막는다).
  let _bgGuide = null;
  if (document.getElementById("rf_work_kind")?.value === "blog") {
    const _bgr = rfBgRead();
    if (!_bgr.ok) { _rfSaveBlocked(_bgr.error); return; }
    _bgGuide = _bgr.guide;
  }

  const tabKey      = document.getElementById("rf_linked_tab").value || "";
  const [sid, tab]  = tabKey ? tabKey.split("||") : ["", ""];
  const tabMeta     = _recruitTabList.find(x => x.key === tabKey);

  const payload = {
    title,
    manager,
    channel,
    channel_custom: document.getElementById("rf_channel_custom").value.trim(),
    time_range:     document.getElementById("rf_time_range").value.trim(),
    delivery_type:  document.getElementById("rf_delivery_type").value,
    // ★ 135: 회수·혼합 부속정보 — 부속 칸이 있는 화면에서만 실린다(빈 객체 = 미전송 = 서버 유지).
    ..._rfDeliveryDetailPayload(),
    cash_receipt_required: !!document.getElementById("rf_cash_receipt_required")?.checked,
    // ★ 결정 260: 필수 배송메세지 — 입력칸이 있는 화면에서만 싣는다(미전송 = 서버 유지 · 옛 화면이 저장해도 안 지워진다).
    ...(document.getElementById("rf_required_delivery_memo")
      ? { required_delivery_memo: document.getElementById("rf_required_delivery_memo").value.trim() } : {}),
    // ★ 결제금액 규칙(2026-12-07): 배송비 조건·금액·사전 협의 쿠폰 — 입력칸이 있는 화면에서만 싣는다(미전송 = 서버 유지 · 옛 화면이 저장해도 안 지워진다). 미설정도 '' 로 보낸다(되돌리기).
    ...rfShippingCouponPayload(),
    // ★ 결정 383: 분류 후보 — 입력칸이 있는 화면에서만 싣는다(미전송 = 서버 유지).
    ...(document.getElementById("rf_classify_candidates")
      ? { classify_candidates: document.getElementById("rf_classify_candidates").value.trim() } : {}),
    review_fee:     Number(document.getElementById("rf_review_fee").value) || 0,
    badges:         _recruitBadges,
    // ★ 유의사항(notes)은 **입력칸이 있는 화면에서만** 전송한다(옵션표·리뷰타입과 같은 원칙).
    //   지금 편집기에는 이 칸이 없는데 종전처럼 ''를 보내면 서버 COALESCE 가 '지움'으로 받아
    //   **저장할 때마다 유의사항이 조용히 삭제**된다 → 아래 조건부 전송으로 대체(미전송=유지).
    chat_url:       chatEnabled ? chatUrl : "",
    linked_sheet_id: sid,
    linked_tab_name: tab,
    linked_tab_gid:  (tabMeta && tabMeta.tabGid) || "",
    // 빈 연결은 "값 누락"이 아니라, 관리자가 명시적으로 시트 없이 저장한다는 뜻이다.
    // ★★ 단, "사람이 비운 것"과 "화면이 복원하지 못한 것"을 반드시 구분한다 —
    //    탭 목록 로드 실패·리네임·아카이브로 select 가 비었을 때 'unlinked' 를 보내면
    //    저장 한 번에 **시트 탭 연결(gid)이 조용히 끊긴다**. 모르면 미전송(=서버 COALESCE 유지).
    linked_tab_mode: tabKey ? "linked" : (_rfExplicitUnlink() ? "unlinked" : "keep"),
    max_slots:      Number(document.getElementById("rf_max_slots").value) || 0,
    status:         document.getElementById("rf_status").value,
    // 종료일 — 시트 일정과 다르면 화면에 경고가 뜨고 실제 모집은 시트를 따른다(참고값으로 보관)
    deadline:       document.getElementById("rf_deadline")?.value || null,
    // 노출 순서 UI는 제거됐다. 기존 데이터 호환을 위해 값만 보존해 전송한다.
    sort_order:     Number(document.getElementById("rf_sort_order")?.value ?? (window._recruitEditLoaded?.sort_order ?? 0)) || 0,
    // 작업오더 프리필로 만든 신규 공고면 정방향 링크(source_work_order_id) 즉시 기록 —
    // work-detail 유입방식 역조회의 보조키(주: linked_campaign_id). 편집 시엔 미전송=COALESCE 유지.
    source_work_order_id: (!_recruitEditId && _woPrefillOrderId) ? _woPrefillOrderId : undefined,
  };
  const workboardDisplayNameInput = document.getElementById('rf_workboard_display_name');
  // 연결값(tabKey)과 같은 근거로 보낸다 — 신규 공고인데 연결이 비면 서버가 거부하므로 싣지 않는다.
  if (workboardDisplayNameInput && !workboardDisplayNameInput.disabled && (tabKey || _recruitEditId)) {
    payload.workboard_display_name = workboardDisplayNameInput.value.trim();
  }

  /* 🔁 공고별 재참여 제한 — hidden 값은 프리셋/직접입력 UI의 단일 저장값이다. */
  {
    const _repurchaseEl = document.getElementById("rf_repurchase_days");
    if (_repurchaseEl && !_rfIsReviewerScopedEditor()) {
      const _rawDays = String(_repurchaseEl.value ?? "").trim();
      const _days = Number(_rawDays);
      if (_rawDays === "" || !Number.isInteger(_days) || _days < 0 || _days > 365) {
        _rfSaveBlocked("재참여 제한 기간은 제한 없음 또는 1~365일로 설정해주세요.");
        return;
      }
      payload.repurchase_days = _days;
    }
  }

  /* 유의사항 — 입력칸이 있는 화면에서만 전송(없으면 미전송 = 서버가 기존 값 유지) */
  {
    const _notesEl = document.getElementById("rf_notes");
    if (_notesEl) payload.notes = String(_notesEl.value || "").trim();
  }

  /* ✅ 087 리뷰타입 — ★ 버튼군 UI 가 있는 화면에서만 전송.
     미전송이면 서버 CASE 센티널이 기존값을 유지한다(옵션표·이체설정과 같은 원칙) —
     리뷰타입 칸이 없는 축약 화면에서 저장했다고 설정이 조용히 풀리면 안 된다.
     ''(미지정) 전송은 "해제"로 해석되는데, 그건 사람이 [미지정]을 누른 경우뿐이다. */
  if (document.getElementById("rf_review_type_btns")) {
    payload.review_type = document.getElementById("rf_review_type")?.value || "";
    payload.review_type_mix = getRecruitReviewTypeMix();
  }

  /* ★ 127 체험단 종류 — hidden 입력이 있는 화면에서만 전송(없으면 미전송 = 서버 CASE 유지).
     blog 인데 일건수가 비면 총모집(무제한이면 9999)으로 채운다 — 블로그는 '그날 정원' 개념이
     없어(구매일 미정·승인제) 활성화 게이트·daily_done 판정이 모집을 조용히 막으면 안 된다. */
  {
    const _wkEl = document.getElementById("rf_work_kind");
    if (_wkEl) {
      payload.work_kind = _wkEl.value || "";
      if (payload.work_kind === "blog") {   // ★ 결정 508: 최소 블로그 등급 — 블로그 공고 + 입력칸이 있는 화면에서만 싣는다(미전송 = 서버 유지 · ''=기준 없음)
        const _mgEl = document.getElementById("rf_min_blog_grade");
        if (_mgEl) payload.min_blog_grade = _mgEl.value;
        if (_bgGuide !== null) payload.blog_guide = _bgGuide;   // ★ 결정 522: 입력 칸이 있는 화면에서만 싣는다(미전송 = 서버 유지 · {} = 가이드 없음으로 비움)
        if (Array.isArray(_bfbTiers)) payload.blog_fast_bonus = _bfbTiers;   // ★ 결정 512: 입력 칸이 있는 화면에서만 싣는다(미전송 = 서버 유지 · [] = 추가금 없음으로 비움)
      }
      if (payload.work_kind === "blog" || payload.work_kind === "qna" || payload.work_kind === "booking" || payload.work_kind === "receipt") {
        payload.review_type = "";   // 별도 축 — 블로그·Q&A·네이버예약리뷰·영수증리뷰 공고에 리뷰타입을 싣지 않는다
        payload.review_type_mix = [];
        // ★ 일건수 정규화는 아래 참여형 블록이 payload.daily_limit 을 채운 **뒤**에 한다(순서 함정)
      }
    }
  }

  /* ⚡ 참여형(M2): 설정·작업내용 스냅샷 포함 + 게시 전 자동 점검(서버 게이트와 동일 3항목)
     ★ B1 가드: rf_participation 요소가 "존재하는 화면"에서만 전송 —
       참여형 UI가 없는 페이지(admin-siand.html 등)나 편집 로드 실패 시엔 미전송(undefined)
       → 서버 COALESCE가 기존값 유지 = 참여형 공고의 레거시 강등 사고 차단. */
  const partEl = document.getElementById("rf_participation");
  // 정원(총건수·일건수)을 미전송했는가 — 저장 안내가 사실대로 말한다(참여형 블록 밖에서 읽는다)
  let _quotaSkipped = false;
  if (partEl && !(window._recruitEditLoadFailed && _recruitEditId)) {
    const isPart = !!partEl.checked;
    const preserveLegacyCampaign = Boolean(_recruitEditId && window._recruitEditLoaded?.participation_mode === false);
    if (!preserveLegacyCampaign) payload.participation_mode = isPart;
    if (isPart || preserveLegacyCampaign) {
      if (isPart && payload.status === "active") {
        const errs = participationCheckErrors();
        if (errs.length) {
          renderPartCheck();
          _rfSaveBlocked("게시할 수 없습니다 — " + errs[0], { go: _rfGoToCheck });
          return;
        }
      }
      /* ★ 062: ""=서버에서 비움(자율주문 전환·시작일 제거), 값=설정 — null(유지)은 미전송 화면(admin-siand)만 */
      payload.start_date     = document.getElementById("rf_start_date")?.value || "";
      if (_recruitEditId && window._rfStartSeen != null) payload.start_date_seen = window._rfStartSeen;   // 결정 279
      payload.skip_weekends  = !!document.getElementById("rf_skip_weekends")?.checked;
      payload.window_start   = document.getElementById("rf_window_start").value || "";
      payload.window_end     = document.getElementById("rf_window_end").value || "";
      _syncPreviewFromOptRows();   // 표가 진실원본 — 저장 직전 파생값(상품 원문·정원) 최신화
      /* ★★ 총인원·일건수는 이 화면에서도 고칠 수 있다(사용자 확정) — 고친 값이 그대로 저장된다.
         0 리셋 방지는 위 파생(수정 모드 = 첫 행 값 그대로)과 프리필이 담당하고,
         차수 있는 공고의 총모집은 서버가 무시한다(roundsLockRecruitTotal). */
      {
        /* ★★ 로드값에 정원이 없으면(공개 화이트리스트 뷰·구버전 백엔드·로드 실패) **보내지 않는다** —
           화면이 모르는 값을 0 으로 보내면 서버가 그대로 저장해 총량이 '무제한'으로 리셋된다.
           미전송 = 서버 COALESCE 유지(옵션표·work_detail 과 같은 원칙). 신규 발행은 항상 보낸다. */
        const _loaded = window._recruitEditLoaded;
        const _quotaKnown = !_recruitEditId
          || (!window._recruitEditLoadFailed && _loaded
              && _loaded.recruit_total !== undefined && _loaded.daily_limit !== undefined);
        _quotaSkipped = !_quotaKnown;   // ★ 조용히 빼지 않는다 — 저장 안내가 사실을 말한다(아래 _changed)
        if (!_quotaKnown) { /* 미전송 = 서버 COALESCE 유지 */ } else {
        payload.daily_limit    = Number(document.getElementById("rf_daily_limit").value) || 0;
        payload.recruit_total  = Number(document.getElementById("rf_recruit_total").value) || 0;
        /* ★ 127: 블로그 공고의 일건수 정규화 — 표(진행상품)의 일건수가 비어도 총모집으로 채운다.
           블로그는 '그날 정원' 개념이 없어(구매일 미정·승인제) daily=0 이면 daily_done 판정이
           모집을 조용히 막는다. 서버 create 도 같은 정규화를 하지만(이중 방어) update 는 프론트가 담당. */
        if (payload.work_kind === "blog" && !(Number(payload.daily_limit) > 0)) {
          payload.daily_limit = (Number(payload.recruit_total) > 0) ? Number(payload.recruit_total) : 9999;
        }
        /* ★ 결정 409: 네이버예약리뷰도 「그날 정원」이 없다 — 열림/마감은 서버가 자리표의 남은 자리로 정한다.
           일건수가 비면 총모집으로 채워(블로그와 같은 정규화) 하루 인원 판정이 조용히 막지 않게 한다. */
        if ((payload.work_kind === "booking" || payload.work_kind === "receipt") && !(Number(payload.daily_limit) > 0)) {   // ★ 결정 434: 영수증리뷰도 같다
          payload.daily_limit = (Number(payload.recruit_total) > 0) ? Number(payload.recruit_total) : 9999;
        }
        }
      }
      const reviewMixError = validateRecruitReviewTypeMix();
      if (reviewMixError) { _rfSaveBlocked(reviewMixError); return; }
      payload.hold_ttl_min   = Number(document.getElementById("rf_hold_ttl").value) || 20;
      /* ⏸ 098 이월 반영 방식 — ★ 세그먼트 UI 있는 페이지에서만 전송(미전송=서버 COALESCE 유지) */
      if (document.getElementById("rf_carry_mode")) {
        payload.carry_mode = document.getElementById("rf_carry_mode").value === "hold" ? "hold" : "auto";
      }
      if (document.getElementById("rf_carry_strategy")) {
        const carryStrategy = document.getElementById("rf_carry_strategy").value;
        payload.carry_strategy = ["next", "spread", "extend"].includes(carryStrategy) ? carryStrategy : "extend";
      }
      /* 👥 타계정 참여(063) — ★ 토글 UI 있는 페이지에서만 전송(없으면 미전송=서버 COALESCE 기존값 유지,
         옵션표·work_detail과 동일 원칙: 축약 화면 저장이 설정을 조용히 끄지 않게) */
      if (document.getElementById("rf_multi_account")) {
        payload.multi_account_mode = !!document.getElementById("rf_multi_account").checked;
        payload.multi_daily_limit  = Math.max(0, parseInt(document.getElementById("rf_multi_daily")?.value, 10) || 0);
        payload.sub_hold_ttl_min   = Math.max(1, parseInt(document.getElementById("rf_sub_ttl")?.value, 10) || 15);
      }
      /* 🧪 085 리뷰어 미노출 — ★ 토글 UI 있는 페이지에서만 전송(미전송=서버 COALESCE 기존값 유지) */
      if (document.getElementById("rf_reviewer_hidden")) {
        payload.reviewer_hidden = !!document.getElementById("rf_reviewer_hidden").checked;
      }
      /* 💸 086 이체 설정 — ★ 같은 원칙(UI 있는 화면에서만 전송).
         빈 문자열은 서버에서 '자동으로 되돌리기'로 해석된다(CASE 센티널). */
      if (document.getElementById("rf_transfer_bank_btns")) {
        payload.transfer_bank = document.getElementById("rf_transfer_bank")?.value || "";
        // 결정 247 — 업체입금을 끄면 미기록 줄이 바로 우리 입금 목록으로 돌아온다 → 이중 입금 확인
        // 결정 292 — 제품비 업체(split)도 같다: 제품비를 업체가 보내던 작업을 우리 입금으로 돌릴 때만 확인
        if (_rfIsGoodsAdv(window._rfOrigTransferBank) && !_rfIsGoodsAdv(payload.transfer_bank)) {
          if (!confirm(RF_ADV_PAYOUT_OFF_CONFIRM)) { _rfSaveBlocked("이체은행 변경을 취소했습니다 — 저장하지 않았습니다."); return; }
          payload.transfer_bank_disable_ack = true;   // 서버는 이 표시가 있을 때만 업체입금을 끈다
        }
        // 결정 369 — 작업오더 물건비가 업체입금인데 우리 은행(케이뱅크·하나)을 명시로 고르면 저장 직전 확인(자동은 입금관리가 「미지정」으로 막는다)
        if (_rfOrderSaysAdv(window._rfLastGoodsCost) && (payload.transfer_bank === "kbank" || payload.transfer_bank === "hana")
            && window._rfOrigTransferBank !== payload.transfer_bank) {
          if (!confirm(RF_ORDER_ADV_CONFIRM)) { _rfSaveBlocked("이체은행을 다시 골라 주세요 — 저장하지 않았습니다."); return; }
        }
        payload.transfer_memo = (document.getElementById("rf_transfer_memo")?.value || "").trim();
      }
      const _cbRaw = document.getElementById("rf_close_buffer").value;
      payload.close_buffer_min = _cbRaw === "" ? 10 : Math.max(0, parseInt(_cbRaw, 10) || 0);
      payload.landing_url    = document.getElementById("rf_landing_url").value.trim();
      payload.thumbnail_url  = document.getElementById("rf_thumbnail")?.value || "";
      /* 🖼 업로드가 끝나기 전에 저장하면 그 사진이 조용히 빠진다 — 끝날 때까지 막는다 */
      // ★ 모달이 떠 있는 동안의 차단 사유는 토스트로 내보내지 않는다 —
      //   리뷰웹시스템[3버전]의 토스트(z-index 60)는 이 모달(5000+blur) 아래로 깔려 안 보인다.
      if (_igBusy()) { _rfSaveBlocked("사진 업로드가 끝나면 저장할 수 있어요."); return; }
      // 평문 입력 → HTML 저장: escape 후 개행만 <br> (S3 — sanitize가 '<옵션>' 같은 텍스트를 태그로 오인해 삭제하는 것 방지)
      // ★ M3: 작업오더 프리필/리치 저장본은 미수정 시 원본 그대로 전송(서식 보존 — 서버가 sanitize)
      // ★ 사진은 위젯(_igState)이 진실원본 — 글을 고쳐도 유지되고, 조립은 _igComposeInflow 한 곳.
      const _inflowTa = document.getElementById("rf_wd_inflow");
      const _useRawInflow = _inflowTa && _inflowTa.dataset.rawHtml === "1" && window._wdInflowRawHtml;
      // 원본이 리치 서식(줄바꿈 외 태그)이었는데 평문 모드로 전환됐다면 "서식이 사라진다"만 경고한다.
      // (종전 문구는 "이미지가 빠진다"였는데, 이제 사진은 보존되므로 사실이 아니다.)
      if (!_useRawInflow && /<(?!br\s*\/?>|img\b)[a-z][^>]*>/i.test(String(window._wdInflowTextHtml || ""))) {
        const _n = _igOk("inflow").length;
        if (!confirm(`유입가이드 글을 고치셨어요 — ${_n ? `사진 ${_n}장은 그대로 유지되고 ` : ""}글자만 다시 게시됩니다.\n원본에 있던 줄 서식·링크는 사라지고 사진은 글 아래로 모입니다. 계속할까요?`)) return;
      }
      payload.work_detail = {
        productLines:    document.getElementById("rf_wd_product").value.trim(),
        // 작업오더가 연결되지 않은 직접 등록 공고도 링크/가이드 유입을 정확히 재현할 수 있게 저장한다.
        // ★ 결정 333 — 상품마다 다르면 'guide'(리뷰오더와 같은 약속 · 'mixed' 같은 새 값은 쓰지 않는다), 모두 같으면 그 값
        inflowType:      _rfInflowPlan().campaign,
        // 공통 유입가이드는 신규 공고에서 생성하지 않는다. 레거시 값은 서버가 보존한다.
        reviewGuide:     document.getElementById("rf_wd_review").value.trim(),
        specialNotes:    document.getElementById("rf_wd_notes").value.trim(),
        /* 🖼 리뷰가이드·특이사항 첨부(평문 칸이라 배열로 따로) — 위젯 상태를 그대로 전송한다.
           스트립이 없는 화면에서도 프리필로 실린 값이 그대로 되돌아가 사진이 지워지지 않는다.
           (work_detail 은 통째 교체 저장이라 "미전송=유지"가 성립하지 않는다.) */
        reviewGuideImages: _igUrls("review"),
        specialNotesImages: _igUrls("notes"),
      };
      // 🧩 상품 옵션(061): 옵션표 전체를 교체 배열로 전송(빈 배열=옵션 없음). 중복 옵션명은 하드블록(서버 유니크).
      //   ★ 옵션표 UI가 있는 페이지에서만 전송 — 옵션표 없는 페이지(admin-siand 등)는 미전송(undefined)→
      //     서버가 기존 옵션 유지(옵션 소실 방지, work_detail 가드와 동일 원칙). (이 지점은 저장 버튼 비활성화 전)
      if (document.getElementById("rf_opt_rows")) {
        const _optChk = (typeof _optSummary === "function") ? _optSummary() : { dup: false };
        if (_optChk.dup) { renderPartCheck(); _rfSaveBlocked("옵션명이 중복됐어요 — 옵션명을 다르게 하거나 삭제해주세요.", { go: _rfGoToCheck }); return; }
        payload.options = readOptRows();
        /* ★ 옵션 URL 은 **값이 있는데 형식이 틀린 경우에만** 막는다.
           칸이 생기기 전(2026-08 편집기 개편 이전)에 만든 공고는 이 값이 전부 비어 있어,
           '필수'로 두면 **기존 공고의 수정 저장이 전부 차단**된다(빈 값 = 미입력이지 오류가 아니다). */
        const invalidOptionUrl = payload.options.find(option =>
          String(option.optionUrl || "").trim() && !_rfHttpUrl(option.optionUrl));
        if (invalidOptionUrl) { renderPartCheck(); _rfSaveBlocked("옵션 URL은 http:// 또는 https:// 주소로 입력해주세요.", { go: _rfGoToCheck }); return; }
        // ★ 결정 277 — 상품 메인 URL 도 같은 규칙(값이 있는데 형식이 틀리면 막는다). 서버는 틀린 주소를 빈 값으로 바꿔 저장된 주소를 지운다.
        const invalidProductUrl = Array.from(document.querySelectorAll("#rf_opt_rows .rf-gp-url"))
          .find(i => String(i.value || "").trim() && !_rfHttpUrl(i.value));
        if (invalidProductUrl) { renderPartCheck(); _rfSaveBlocked("상품 메인 URL은 http:// 또는 https:// 주소로 입력해주세요.", { go: _rfGoToCheck }); return; }
        const inflowGuideError = validateActiveUnitInflowGuides(_rfInflowPlan().campaign);
        if (inflowGuideError) { renderPartCheck(); _rfSaveBlocked(inflowGuideError, { go: _rfGoToCheck }); return; }
      }
    }
  }

  /* 📅 기간별 리뷰비(082) — ★ 구간표 UI가 있는 페이지에서만 전송(없으면 미전송=서버가 기존 구간 유지).
     옵션표·work_detail과 같은 원칙: 축약 화면의 저장이 설정을 조용히 지우지 않게 한다.
     스위치를 끄면 빈 배열을 보내 구간을 제거한다(= 기본 리뷰비 한 값으로 복귀). */
  //   ★ 양방향 5단계: 리뷰오더와 맞춰지는 공고는 보내지 않는다(보기 전용 · 리뷰비 칸이 구간을 만든다).
  if (document.getElementById("rf_fee_rows") && !(_recruitEditId && window._rfBidirBase)) {
    const _feeChk = renderFeeSchedule();
    if (_feeChk.dup) { _rfSaveBlocked("리뷰비 구간의 시작일이 중복됐어요 — 날짜를 다르게 하거나 삭제해주세요."); return; }
    payload.fee_schedules = document.getElementById("rf_fee_sched_on")?.checked ? readFeeRows() : [];
  }

  /* ★ 결정 341 출시 — 동시진행은 편집기 상품 하나를 work_detail.dualChannelProduct 로, 채널은 '네이버+쿠팡' 으로 보낸다
     (서버 dualChannelSettings.normalizeCampaignSettings 계약 · 선택지 표는 빈 배열). 어긋나면 보내지 않는다. */
  if (_rfDualProduct) {
    try { rfDualApplyToPayload(payload, _rfDualProduct); }
    catch (e) { _rfSaveBlocked(_irFail("동시진행 공고를 저장할 수 없습니다", e, "두 구매처 입력을 확인해주세요.")); return; }
  }

  /* ★ 양방향 5단계(사용자 확정 D3): 리뷰오더와 맞춰지는 공고의 결제금액·리뷰비는 리뷰어 화면과 리뷰오더까지 바로 바뀐다 — 저장 전에 확인받는다. */
  if (_recruitEditId && window._rfBidirBase) {
    const _money = _rfMoneyChanges(payload);
    // 7단계-② — 인원(총모집·일 진행 건수·옵션 인원)은 작업표 줄과 구매일 배치까지 바뀐다
    const _cnt = _rfCountChanges(payload);
    if (_money.length || _cnt.lines.length) {
      const _hasCnt = _cnt.lines.length - (_cnt.weekends ? 1 : 0) - (_cnt.structureLines || 0) > 0, _hasWk = !!_cnt.weekends;
      const _what = [_cnt.structure ? "상품·옵션" : "", _money.length ? "금액" : "", _hasCnt ? "인원" : "", _hasWk ? "주말 설정" : ""].filter(Boolean).join("·") + "을";
      const _notes = [];
      if (_money.length) _notes.push("결제금액을 바꾸면 리뷰어 화면 금액이 바로 바뀝니다. 이미 참여한 분은 참여할 때 금액으로 잘못구매를 판정합니다."
        + "\n리뷰비는 오늘부터 참여하는 분에게 새 금액이 적용되고, 이미 참여한 분은 참여할 때 금액 그대로입니다.");
      if (_cnt.structure) _notes.push("더한 상품·옵션은 리뷰어 화면에 바로 생깁니다. 이미 참여한 분이 있는 상품·옵션을 지우면 지우지 않고 마감으로 남고(인원 = 참여한 수), 그만큼 총모집에 남습니다.");
      if (_cnt.delta > 0) _notes.push("작업표에 빈 줄이 " + _cnt.delta + "줄 늘어납니다.");
      else if (_cnt.delta < 0) _notes.push("작업표의 빈 줄이 " + (-_cnt.delta) + "줄 정리됩니다. 이미 참여한 분의 줄은 지우지 않습니다(참여 인원보다 적게는 줄일 수 없습니다).");
      if (_cnt.daily) _notes.push("일 진행 건수를 바꾸면 작업표에서 아직 참여자가 없는 빈 줄의 구매일을 다시 배치합니다.");
      if (_cnt.weekends === "off") _notes.push("주말 제외로 바꾸면 오늘부터 주말·공휴일에는 모집이 닫히고, 작업표 빈 줄의 구매일이 다시 배치됩니다. 참여자가 채운 줄은 그대로이고, 날짜별로 직접 정해 둔 인원도 그대로입니다.");
      else if (_cnt.weekends === "on") _notes.push("주말 포함으로 바꾸면 주말·공휴일에도 모집이 열리고, 작업표 빈 줄의 구매일이 다시 배치됩니다. 참여자가 채운 줄은 그대로이고, 날짜별로 직접 정해 둔 인원도 그대로입니다.");
      if (!confirm(_what + " 바꿉니다 — 리뷰오더(인트라넷)에도 같이 바뀝니다.\n\n· " + [..._money, ..._cnt.lines].join("\n· ")
        + "\n\n" + _notes.join("\n") + "\n\n저장할까요?")) {
        _rfSaveBlocked((_cnt.lines.length ? "변경" : "금액 변경") + "을 취소했습니다 — 저장하지 않았습니다.");
        return;
      }
    }
  }

  /* ★ 결정 551 — 쿠팡 공고가 게시 상태로 바뀔 때만 가격을 한 번 확인받는다(창에 적힌 금액으로 · 하루 한 번). */
  let _priceCheck = null;
  if (payload.status === "active" && typeof window !== "undefined" && window.PublishPriceCheck) {
    _priceCheck = await window.PublishPriceCheck.beforeSave(_recruitEditId, payload,
      !!(_recruitEditId && window._recruitEditLoaded && window._recruitEditLoaded.status === "active"));
    if (!_priceCheck.go) {
      _rfSaveBlocked(_priceCheck.fix ? "결제금액을 지금 쿠팡 가격으로 고친 뒤 다시 저장해 주세요." : "게시를 취소했습니다. 저장하지 않았습니다.");
      const _pay = _priceCheck.fix ? document.querySelector("#rf_opt_rows .rf-opt-pay") : null;
      if (_pay) { try { _pay.scrollIntoView({ block: "center" }); } catch (_) {} _pay.focus(); }
      return;
    }
  }

  /* 저장 직전에 "무엇이 바뀌었나"를 계산해 둔다 — 모달을 닫은 뒤엔 폼 값을 읽을 수 없다 */
  const _changed = _recruitEditId ? _rfChangedLabels(payload) : [];

  const btn = document.getElementById("recruitSaveBtn");
  btn.disabled = true;
  btn.classList.add("busy");
  btn.innerHTML = '<span class="rf-spin"></span> 저장 중…';
  let _ok = false;   // 성공하면 버튼을 원복하지 않는다(✓ 저장됨 → 모달 닫힘으로 이어진다)

  if (_recruitEditId && window._rfBidirBase) payload.bidir_base_sync_version = window._rfBidirBase;
  // ★ 결정 514 — 보관된 동시진행 공고(연결)는 창을 연 시점 버전을 돌려보낸다(창을 연 뒤 인트라넷이 고친 글을 손대지 않은 칸으로 덮지 않게)
  else if (_recruitEditId && window._rfArchivedGuide && window._rfArchivedGuide.mode === "linked" && Number(window._rfArchivedGuide.sync_version) > 0) payload.bidir_base_sync_version = Number(window._rfArchivedGuide.sync_version);
  /* ★ 결정 514(리뷰 지적 1) — 보관된 동시진행 공고는 창을 연 시점의 글(사람이 본 값)을 함께 보낸다 — 서버는 이것과 다른 글만 「손댄 글」로 본다
     (창을 연 뒤 인트라넷이 고친 글을 손대지 않은 옛 화면 값으로 덮지 않게). 글 칸과 구매처 설정만 싣는다. */
  if (_recruitEditId && window._rfArchivedGuide && window._recruitEditLoaded && window._recruitEditLoaded.work_detail && typeof window._recruitEditLoaded.work_detail === "object") {
    const _ow = window._recruitEditLoaded.work_detail;
    payload.archived_open_guides = { work_detail: Object.fromEntries(["reviewGuide", "specialNotes", "reviewGuideImages", "specialNotesImages", "dualChannelProduct"]
      .filter(k => Object.prototype.hasOwnProperty.call(_ow, k)).map(k => [k, _ow[k]])) };
  }
  try {
    let res;
    if (_recruitEditId) {
      res = await fetch(_campApi(`/${_recruitEditId}`), {
        method: "PUT",
        headers: {"Content-Type":"application/json", ..._getAuthHeaders()},
        body: JSON.stringify(payload)
      });
    } else {
      res = await fetch(_campApi("/create"), {
        method: "POST",
        headers: {"Content-Type":"application/json", ..._getAuthHeaders()},
        body: JSON.stringify(payload)
      });
    }
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      // 공통 칸은 리뷰오더에 먼저 저장된 뒤 나머지가 실패한 경우 — 덮인 값 안내가 사라지지 않게 오류 문구에 붙인다.
      const _sl = errData && errData.shared ? _rfSharedNoticeLines(errData.shared) : [];
      throw new Error((errData.error || "저장 실패 (HTTP " + res.status + ")") + (_sl.length ? "\n" + _sl.join("\n") : ""));
    }
    const saved = await res.json().catch(() => ({}));
    /* ★★ **상태코드만으로 성공을 판정하지 않는다** (2026-08-23 실사고) —
       이 API 의 errorHandler 는 GAS 호환으로 **HTTP 200 + `{ error }`** 를 돌려준다
       (`server/src/middleware/error.middleware.js`: `res.status(200).json({ error })`).
       그래서 서버가 거부한 저장(예: "이미 참여자 또는 구매양식이 있는 작업보드 인원보다 낮게
       목표 인원을 설정할 수 없습니다")이 `res.ok === true` 로 통과해 **✓ 저장됨 → 모달 닫힘 →
       「공고 수정이 반영되었습니다」 + 변경 목록에 '총 모집인원'** 까지 표시됐다. 아무것도
       저장되지 않았는데 화면은 성공을 말하고, 다시 열면 옛 값이라 "저장해도 안 바뀐다"가 된다.
       ★ 성공 응답에는 항상 `data` 가 있고 실패 응답에는 `error` 만 있다 — **본문으로 판정한다**. */
    if (saved && (saved.ok === false || saved.error)) {
      throw new Error(String(saved.error || "저장이 반영되지 않았습니다."));
    }
    const newCampId = saved && saved.data && saved.data.id;
    if (_priceCheck && _priceCheck.record) _priceCheck.record(newCampId || _recruitEditId);   // 결정 551 — 오늘 확인함(기다리지 않는다 · 실패해도 다음 게시 때 한 번 더 물을 뿐)
    /* 결정 247 — 업체입금 저장 확인(배포 시차·유지 규칙). ① 업체입금을 고르고 저장했는데 그 값을 모르는 서버였다 → 저장 안 됨을 말한다
       ② 서버가 업체입금을 유지했다(확인 없이 끄는 저장 · 업체입금 작업에 새 공고) → 그 사실을 말한다. */
    if (saved && payload.transfer_bank === "advertiser" && !(saved.advertiserPayoutBank && saved.data && saved.data.transfer_bank === "advertiser")) {
      setTimeout(() => showToast("이체은행 「업체입금」이 저장되지 않았습니다 — 서버 업데이트 중일 수 있습니다. 잠시 뒤 다시 저장해 주세요.", "error"), 900);
    } else if (saved && /^split_/.test(String(payload.transfer_bank || "")) && !saved.transferBankKept
        && !(saved.splitPayoutBank && saved.data && saved.data.transfer_bank === payload.transfer_bank)) {
      // 결정 292 — 제품비 업체를 모르는 서버(배포 시차)는 그 값을 '자동'으로 저장한다 → 사실대로 말한다
      setTimeout(() => showToast("이체은행 「제품비 업체」가 저장되지 않았습니다 — 서버 업데이트 중일 수 있습니다. 잠시 뒤 다시 저장해 주세요.", "error"), 900);
    } else if (saved && saved.transferBankKept) {
      setTimeout(() => showToast(saved.transferBankNotice || "이체은행 업체입금은 그대로 두었습니다.", "error"), 900);
    }
    /* ★ 작업오더에서 프리필로 만든 신규 공고면 → 그 오더에 linked_campaign_id 역연결 */
    if (!_recruitEditId && _woPrefillOrderId && newCampId) {
      try {
        await _linkPrefilledWorkOrder(_woPrefillOrderId, newCampId);
      } catch (error) {
        console.warn('[recruit] work-order campaign link failed:', error);
        showToast("공고는 등록됐으나 작업오더 연결에 실패했습니다. 인박스에서 다시 연결해주세요.", "error");
      }
      try { if (typeof loadWorkOrders === "function") loadWorkOrders(); } catch(_) {}
    }
    _woPrefillOrderId = null;
    /* ★ 095(코드리뷰 M2): 차수 원장이 있는 공고는 총모집 전송값을 서버가 무시한다(차수 합계가
       진실원본). 조용히 무시하면 "총모집을 고쳤는데 안 바뀐다"가 버그로 오해되므로 고지한다 —
       토스트가 아니라 가운데 안내(campSaveFeedback)의 목록 첫 줄로(#604 토스트 예산 규율). */
    if (saved && saved.recruitTotalLocked === true) {
      _changed.unshift("⚠ 총모집은 차수 원장이 관리해 변경되지 않음 — [📅 인원]의 차수 추가/제거로");
    }
    /* ★ 2026-10-06: 총 건수를 늘려 "가득 차서 자동 마감"됐던 공고가 다시 열린 경우 — 조용히 바뀌지 않게 고지 */
    if (saved && saved.reopened === true) {
      _changed.unshift("✅ 모집을 다시 열었습니다 — 가득 차서 마감됐던 공고가 총 건수 증가로 모집중으로 돌아왔습니다");
    }
    if (_quotaSkipped) {
      _changed.unshift("⚠ 총건수·일건수는 건드리지 않았습니다 — 현재 값을 불러오지 못해 그대로 두었습니다");
    }
    /* ★ 결정 214(Codex P2 배포 시차): 화면이 먼저 배포되고 서버가 아직 옛 버전이면 상품 사진이 조용히 버려진다
       → 사진을 보냈는데 서버가 "상품 사진 저장을 안다"는 표시를 주지 않았으면 다시 저장하라고 알린다. */
    if (saved && saved.optionThumbnails !== true && Array.isArray(payload.options)
        && payload.options.some(o => o && o.thumbnailUrl)) {
      _changed.unshift("⚠ 상품 사진은 저장되지 않았습니다 — 서버 업데이트가 끝난 뒤(1~2분) 다시 저장해주세요");
    }
    /* ★ 결정 260: 필수 배송메세지 — 안 저장되면 "00 확인"이 조용히 꺼진다. 서버 경고 또는 서버가 이 칸을 모를 때(배포 시차) 알린다. */
    if (saved && (saved.requiredMemoWarning
        || (payload.required_delivery_memo && !(saved.data && Object.prototype.hasOwnProperty.call(saved.data, "required_delivery_memo"))))) {
      _changed.unshift("⚠ 필수 배송메세지가 저장되지 않았습니다 — 1~2분 뒤 다시 저장해주세요");
    }
    /* ★ 결정 512: 빠른 포스팅 추가금 — 안 저장되면 블로거가 본 약속과 다른 금액이 입금된다. 서버 경고 또는 서버가 이 칸을 모를 때(배포 시차)·저장값이 보낸 값과 다를 때 알린다. */
    if (saved && Array.isArray(payload.blog_fast_bonus)) {
      const _sentBfb = JSON.stringify(payload.blog_fast_bonus);
      const _gotBfb = JSON.stringify((saved.data && Array.isArray(saved.data.blog_fast_bonus)) ? saved.data.blog_fast_bonus : []);
      if (saved.blogFastBonusWarning || _sentBfb !== _gotBfb) _changed.unshift("⚠ 빠른 포스팅 추가금이 저장되지 않았습니다 — 1~2분 뒤 다시 저장해주세요");
    }
    /* ★ 결정 522: 블로그 가이드 — 안 저장되면 점검·보류 기준이 조용히 사라진다. 서버 경고 또는 서버가 이 칸을 모를 때(배포 시차)·저장값이 보낸 값과 다를 때 알린다. */
    if (saved && payload.blog_guide && Object.keys(payload.blog_guide).length) {
      const _got = saved.data && saved.data.blog_guide;
      if (saved.blogGuideWarning || !_got || typeof _got !== "object") _changed.unshift("⚠ 블로그 가이드가 저장되지 않았습니다 — 1~2분 뒤 다시 저장해주세요");
    }
    /* ★ 결정 511: 업체제공 이미지 사용·첨부기한 — 공고 저장이 끝난 뒤 따로 저장한다(공고 저장 문장은 건드리지 않는다). 실패해도 공고는 저장됐으니 안내만 올린다. */
    if (typeof PhotoBundles !== "undefined" && newCampId) {
      const _pbr = await PhotoBundles.saveSettings(newCampId);
      if (_pbr && _pbr.ok === false && _pbr.error) _changed.unshift("⚠ " + _pbr.error);
    }
    /* ★ 결정 508: 최소 블로그 등급 — 안 저장되면 승인 큐의 미달 표시가 조용히 꺼진다. 서버 경고 또는 서버가 이 칸을 모를 때(배포 시차) 알린다. */
    if (saved && (saved.minBlogGradeWarning
        || (payload.min_blog_grade && !(saved.data && Object.prototype.hasOwnProperty.call(saved.data, "min_blog_grade"))))) {
      _changed.unshift("⚠ 최소 블로그 등급이 저장되지 않았습니다 — 1~2분 뒤 다시 저장해주세요");
    }
    /* ★ 결정 383: 분류 후보 — 안 저장되면 작업보드 「분류」 칸이 조용히 안 채워진다. 서버가 이 칸을 모르면(배포 시차) 알린다.
       후보가 하나뿐이면 고를 것이 없어 채우지 않는다 — 그 자리에서 말한다(서버가 다듬은 값 기준). */
    if (saved && (saved.classifyWarning
        || (payload.classify_candidates && !(saved.data && Object.prototype.hasOwnProperty.call(saved.data, "classify_candidates"))))) {
      _changed.unshift("⚠ 분류 후보가 저장되지 않았습니다 — 1~2분 뒤 다시 저장해주세요");
    } else if (saved && saved.data && saved.data.classify_candidates && String(saved.data.classify_candidates).split(", ").length < 2) {
      _changed.unshift("⚠ 분류 후보는 두 개 이상 적어야 작업보드 「분류」 칸이 채워집니다");
    }

    /* ★ 양방향 4단계-2: 리뷰오더와 맞춰지는 칸을 고쳤으면 리뷰오더에도 갔다고 말하고, 창을 연 뒤 리뷰오더 쪽에서 먼저 바뀐 칸을
       지금 값으로 덮었으면 무엇을 덮었는지 보여준다(사용자 확정 2026-10-20 — 나중에 저장한 값 · 확인만).
       ★ 다른 안내를 다 넣은 **뒤에** 맨 위로 — 안내 상자는 3줄만 보여서 뒤에 끼면 "외 N건" 에 숨는다(검토 2026-10-20). */
    if (saved && saved.shared) _changed.unshift(..._rfSharedNoticeLines(saved.shared));
    /* ★ 7단계 🔴7(2026-10-20): 공고는 저장됐는데 옵션 표·기간별 리뷰비만 저장에 실패한 경우 — 서버가 경고를 실어 보내는데 화면이 버려
       "저장됨" 으로만 보였다. 맨 위에 올려 다시 저장하게 한다(반쪽 저장을 조용히 넘기지 않는다). */
    if (saved && saved.feeWarning) _changed.unshift("⚠ " + saved.feeWarning + " — 다시 저장해 주세요");
    if (saved && saved.optionsWarning) _changed.unshift("⚠ " + saved.optionsWarning + " — 공고는 저장됐지만 옵션 표는 옛 값입니다. 다시 저장해 주세요");
    // ★ 결정 050 개정: 새 공고에 블랙리스트 자동 차단이 실패했으면(공고는 만들어짐) 그 자리에서 할 일을 알린다
    if (saved && saved.blacklistWarning) _changed.unshift("⚠ " + saved.blacklistWarning);
    // ★ 결정 500: 인트라넷 오더의 「타 공고 참여자 투입금지설정」을 이 공고에 자동으로 걸지 못했으면(공고는 만들어짐) 그 자리에서 할 일을 알린다
    if (saved && saved.exclusionWarning) _changed.unshift("⚠ " + saved.exclusionWarning);
    /* ★ 결정 313: 인트라넷 오더로 만든 새 공고 — 발행 때 오더를 공고 값으로 자동 맞췄으면 그렇다고, 못 맞췄으면(값이 다른 채 연결 안 됨) 그 자리에서 알린다.
       판정·맞추기는 서버(bidirLink) — 화면은 말만 한다. 옛 서버(autoReconciled 없음)의 diverged 도 사실이므로 같은 ⚠ 를 띄운다. */
    if (saved && saved.bidirLink && !_recruitEditId) {
      const _bl = saved.bidirLink, _lb = Array.isArray(_bl.labels) ? _bl.labels.filter(Boolean) : [];
      const _lbTxt = _lb.length ? " (" + _lb.slice(0, 3).join(", ") + (_lb.length > 3 ? " 외 " + (_lb.length - 3) + "개" : "") + ")" : "";
      if (_bl.autoReconciled === true && _bl.state === "on") {
        _changed.unshift("✅ 인트라넷 리뷰오더도 이 공고 값으로 맞췄습니다" + _lbTxt + " — 이제 양쪽 수정이 서로 맞춰집니다");
      } else if (_bl.state === "diverged") {
        // 접수 뒤 못 바꾸는 칸(reconcile_blocked)은 맞추기 화면에서도 못 맞춘다 — 할 일을 하나만 말한다
        const _why = String(_bl.autoReason || "").replace(/[.。\s]+$/, "");
        _changed.unshift("⚠ 인트라넷 리뷰오더와 값이 달라 아직 연결되지 않았습니다" + _lbTxt + (_why ? " — " + _why : "")
          + (_bl.code === "reconcile_blocked" ? ". 개발 담당에게 알려 주세요" : ". 작업보드 「⚠ 오더·공고 다름」에서 맞춰 주세요"));
      }
    }
    /* ★ 버튼 ✓ → 모달 닫힘 → 화면 가운데 안내(시안 C 확정) 로 시선이 이어진다.
       안내 렌더러는 recruit-modal.js 한 벌 — 없으면(구버전 모듈) 종전 토스트로 폴백. */
    _ok = true;
    const _wasEdit = !!_recruitEditId;
    btn.disabled = true;
    btn.classList.remove("busy");
    btn.classList.add("done");
    btn.innerHTML = "✓ 저장됨";
    await new Promise(r => setTimeout(r, 400));
    closeRecruitModal();
    if (typeof campSaveFeedback === "function") {
      campSaveFeedback({ title: payload.title, changes: _changed, mode: _wasEdit ? "edit" : "create" });
    } else {
      showToast(_wasEdit ? "공고가 수정되었습니다." : "공고가 등록되었습니다.", "success");
    }
    loadRecruitList();
    /* ★ 목록 밖에서 열린 모달(홈 작업목록 팝업)이 자기 화면을 갱신할 수 있게 알린다.
       훅 미설정 = 관리자 대시보드 동작 불변(레포의 CS_ON_BADGE 와 같은 방식). */
    try { if (typeof window.CAMP_ON_SAVED === "function") window.CAMP_ON_SAVED(); } catch(_) {}
    /* ★★ 주말 포함/제외를 바꾸면 **날짜별 계획·작업표는 저절로 바뀌지 않는다**(설정은 그날
       신청을 막을 뿐이다) — 그래서 바뀐 그 자리에서 [📅 인원] 재배분안을 펼쳐 보여준다.
       ★ 여는 것까지가 자동이고 **반영은 사람이 [확정 저장]** 을 누를 때 일어난다(조용한
         자동수정 금지 — 이미 채워진 줄·오늘 확정분은 서버가 최종 방어한다).
       ★ 신규 발행은 대상 아님(계획이 아직 없다) · 모듈·참여형이 아니면 무동작(종전 그대로). */
    try {
      const _wkBefore = !!(window._recruitEditLoaded && window._recruitEditLoaded.skip_weekends === true);
      const _wkAfter = payload.skip_weekends === true;
      if (_wasEdit && newCampId && _wkBefore !== _wkAfter
          && !window._recruitEditLoadFailed
          && saved && saved.data && saved.data.participation_mode === true
          && window.CampaignDailyPlan && typeof window.CampaignDailyPlan.openWeekendRebalance === "function") {
        // 저장 안내(campSaveFeedback)를 먼저 읽히고 연다 — 조절 모달이 그 위를 덮는다(z-index)
        setTimeout(function () { window.CampaignDailyPlan.openWeekendRebalance(newCampId); }, 1200);
      }
    } catch (error) { console.warn('[recruit] weekend rebalance skipped:', error); }
  } catch(e) {
    /* ★ 실패는 자동으로 사라지지 않는다 — 모달을 열어 둔 채 사유를 남긴다.
       (토스트로 내보내면 모달 덮개 아래로 깔려 "아무 반응 없음"이 된다) */
    _rfSaveBlocked(_irFail("저장하지 못했습니다", e, "잠시 후 다시 시도해주세요"));
  } finally {
    if (!_ok) {
      btn.disabled = false;
      btn.classList.remove("busy", "done");
      btn.innerHTML = '<i class="fas fa-save"></i> 저장';
    }
  }
}

// The shared recruit modal invokes this action from inline controls in both
// admin.html and workdesk.html.  Expose it explicitly so the action remains
// callable even when the host page's script scope is isolated.
async function saveRecruitPost() {
  try {
    if (!_rcpSaveGuard()) return;   // ★ 결정 459 — 영수증 반영 중이면 막고 · 아직 안 누른 변경이 있으면 한 번 묻는다
    if (typeof recruitSaveBlockClear === "function") recruitSaveBlockClear();
    return await saveRecruitPostImpl();
  } catch (e) {
    _rfSaveBlocked(_irFail('저장 전 처리 중 오류가 발생했습니다', e));
    console.error('[recruit] save preflight failed', e);
  }
}
window.saveRecruitPost = saveRecruitPost;

/* ═══════════════════════════════════════
   공고 삭제
═══════════════════════════════════════ */
async function deleteRecruitPost(id, title) {
  if (!confirm(`"${title}" 공고를 삭제할까요?`)) return;
  try {
    const res = await fetch(_campApi(`/${id}`), {
      method: "DELETE",
      headers: _getAuthHeaders()
    });
    if (!res.ok) throw new Error("삭제 실패");
    showToast("공고가 삭제되었습니다.", "success");
    loadRecruitList();
  } catch(e) {
    showToast(_irFail("삭제 실패", e), "error");
  }
}

/* 결정 436: 「공통 설정 모달」(예전 호스팅 설정 표 tables/app_settings 읽기·쓰기)은 지웠다 — 여는 단추가 없고 그 주소도 지금 서버에 없다. */

/* ═══════════════════════════════════════
   실시간 미리보기 기능
═══════════════════════════════════════ */
let _previewOpen = true;
let _previewDebounce = null;

function toggleRecruitPreview() {
  /* 미리보기 항상 열림 — 호환성을 위해 빈 함수 유지 */
}

/* ─────────────────────────────────────────────────────────────────────────────
   결정 558 — 미리보기 = 휴대폰 틀 안의 리뷰어 화면 (전역 다듬기 8묶음)

   종전 미리보기는 같은 렌더러로 그리되 **직원 화면의 색·글꼴 안에서** 그려 리뷰어가 보는 모습(종이색·먹색)과 달랐다.
   이제 옆 칸의 작은 창(iframe#rf_preview_frame) 하나가 리뷰어 공고 화면(campaign.html)의 모양을 그대로 읽어
   폭 390 으로 그리고, 칸 폭에 맞춰 통째로 줄여 보인다. 그리는 코드는 그대로다 — 그릴 자리만 작은 창 안으로 옮긴다.

   ★ 리뷰어 화면의 모양을 여기 베껴 두지 않는다 — 배포된 campaign.html 의 머리(<head>)에서 <style>·모양 파일 링크를
     그때 읽는다(사본을 두면 리뷰어 화면을 고칠 때마다 어긋난다). 스크립트는 싣지 않는다.
   ★ 작은 창 안의 자리는 리뷰어 화면과 **같은 이름**을 쓴다(#preCard · #vJoined · .holdbar · #wdCards · #orderBox) —
     리뷰어 화면의 규칙이 그 이름에 걸려 있다.
   ★ fail-open — 틀이 2.5초 안에 서지 않거나(읽기 실패·느린 연결) 브라우저가 못 하면 옛 미리보기(#rf_preview_legacy)가
     그대로 보인다. 한 번 옛 미리보기로 간 창은 닫았다 다시 열 때까지 바꾸지 않는다(보는 중에 모양이 바뀌지 않게).
   ───────────────────────────────────────────────────────────────────────────── */
const _RFPV_W = 390;          // 리뷰어 휴대폰 폭
const _RFPV_WAIT_MS = 2500;   // 이만큼 기다려도 틀이 안 서면 옛 미리보기
const _RFPV_READ_MS = 15000;  // 리뷰어 화면 읽기가 이만큼 안 끝나면 끊는다(끝나지 않는 요청을 붙잡아 두면 창을 열 때마다 빈 틀을 2.5초씩 본다)
const _RFPV_LIB_CSS = ["campCardsCss", "cwd-style", "cwd-style-v18"];   // 카드·작업내용 렌더러가 머리에 넣는 모양(리뷰어 화면에서도 머리 맨 끝에 붙는다)
/* 작은 창 안에서만 쓰는 것 — 리뷰어 화면에 없는 것은 「구역 이름」과 「구매양식 자리」뿐이다.
   구역 이름은 직원이 읽는 글이라 줄여도 11px 로 보이게 한다(--rfpv-k = 줄인 비율).
   ★ 색을 글자로 적지 않는다 — 리뷰어 틀의 변수(--rv-faint · --rv-line)만 읽는다(틀 모양 파일이 머리에 있을 때만 세운다). */
const _RFPV_CSS = "html,body{min-height:0!important;height:auto!important;overflow:hidden!important}"
  + ".wrap{max-width:none!important;min-height:0!important;padding-bottom:14px!important}"
  + "#vJoined{min-height:0!important}#vJoined .holdbar{position:static!important}"
  + ".rfpv-note{margin:16px 16px 7px;font-size:calc(11px / var(--rfpv-k,1));font-weight:600;line-height:1.4;color:var(--rv-faint)}"
  + ".rfpv-note:first-child{margin-top:12px}"
  + ".rfpv-home{padding:0 16px}"
  // ★ 자식까지 막는다 — 카드 위쪽 표시(.pt-top>*)는 스스로 pointer-events:auto 라, 부모만 막으면 눌려서
  //   카드의 onclick(location.href='campaign.html?id=…')이 작은 창을 딴 주소로 보낸다(실측).
  + ".rfpv-nc,.rfpv-nc *{pointer-events:none!important}"
  + ".rfpv-nc :is(.peditchip,.pmochip,.pt-pop-toggle){display:none!important}"   // 관리자 로그인에만 붙는 단추(수정·수동제출·인기 켜기) — 리뷰어에게는 없다
  + ".rfpv-slot{border:1px dashed var(--rv-line);border-radius:10px;padding:16px 10px;text-align:center;font-size:calc(11px / var(--rfpv-k,1));line-height:1.4;color:var(--rv-faint)}";
const _RFPV_BODY = '<div class="wrap" id="rfpvRoot">'
  + '<div class="rfpv-note">홈 목록에서 보이는 모습</div>'
  + '<div class="rfpv-home rfpv-nc" inert><div class="rc-list rc-view-row"><div class="pcards-grid" id="rfpvRow"></div></div></div>'
  + '<div class="rfpv-note">공고를 열면 맨 위에 보이는 카드</div>'
  + '<div class="sec rfpv-nc" inert><div id="preCard"></div></div>'
  + '<div class="rfpv-note">참여한 뒤 보는 화면</div>'
  + '<div id="vJoined">'
  +   '<div class="holdbar" role="timer"><span class="l">구매양식 제출까지</span><span class="v" id="holdCd">20:00</span></div>'
  +   '<div class="sec"><div id="wdCards"></div>'
  +     '<div class="cardbx" id="orderBox" style="border-color:var(--p)"><div class="wd-tt" style="color:var(--p-dark)">🧾 구매양식 — 구매를 마친 뒤 여기서 바로 제출하세요</div>'
  +     '<div class="rfpv-slot">연결된 시트의 구매양식이 이 자리에 표시됩니다</div></div>'
  +   '</div>'
  + '</div></div>';
let _rfPvBaseP = null;        // 리뷰어 공고 화면 머리의 모양 — 한 번 읽어 다시 쓴다

/** 리뷰어 공고 화면(campaign.html)의 머리에서 모양만 꺼낸다. 틀 모양 파일이 안 보이면 다른 문서를 받은 것이라 버린다. */
function _rfPvBase() {
  if (_rfPvBaseP) return _rfPvBaseP;
  let ac = null, kill = 0;
  try { ac = new AbortController(); kill = setTimeout(() => ac.abort(), _RFPV_READ_MS); } catch (_) {}
  const p = fetch("campaign.html", ac ? { credentials: "same-origin", signal: ac.signal } : { credentials: "same-origin" })
    .then(r => { if (!r.ok) throw new Error("campaign.html " + r.status); return r.text(); })
    .then(html => {
      const doc = new DOMParser().parseFromString(html, "text/html");
      const parts = Array.from(doc.head.querySelectorAll('style, link[rel~="stylesheet"]')).map(n => n.outerHTML);
      if (!parts.some(x => /reviewer-frame\.css/.test(x))) throw new Error("리뷰어 화면 틀 모양 파일이 머리에 없음");
      return parts.join("\n");
    });
  _rfPvBaseP = p;
  p.then(() => clearTimeout(kill), () => { clearTimeout(kill); if (_rfPvBaseP === p) _rfPvBaseP = null; });   // 실패는 붙잡아 두지 않는다 — 다음에 창을 열 때 다시 읽는다
  return p;
}
function _rfPvSrcdoc(base) {
  const here = new URL(".", location.href).href.replace(/"/g, "%22");
  return '<!doctype html><html lang="ko"><head><meta charset="utf-8"><base href="' + here + '" target="_blank">'
    + base + '<style id="rfpvCss">' + _RFPV_CSS + '</style></head><body>' + _RFPV_BODY + '</body></html>';
}
/** 휴대폰 틀이 켜져 있으면 그 안의 문서, 아니면 null(= 옛 미리보기에 그린다). */
function _rfPvDoc() {
  const f = document.getElementById("rf_preview_frame");
  if (!f || f._rfpv !== "on") return null;
  let d = null;
  try { d = f.contentDocument; } catch (_) {}
  // 준비를 마친 바로 그 문서여야 한다 — 같은 srcdoc 이 다시 실리면(프레임 새로고침 등) 자리 이름은 있어도 속이 비고
  //   빌려준 이름·안쪽 크기 감시가 없는 새 문서다. 그런 문서는 load 감시가 다시 준비한다(_rfPvPrep).
  if (d && d === f._rfpvD && d.getElementById("rfpvRoot") && d.getElementById("wdCards")) return d;
  _rfPvLost(f);   // 켜 둔 작은 창이 우리 문서가 아니다(딴 주소로 넘어갔다) — 거기에 그리지 않고 옛 미리보기로 돌아간다
  return null;
}
/** 새로 실린 우리 문서를 쓸 수 있게 준비한다 — 문서가 실릴 때마다 한 번. */
function _rfPvPrep(frame, d) {
  try {   // 카드·사진의 onload/onerror 가 부르는 이름 — 작은 창에는 스크립트가 없으니 직원 화면 것을 빌려 준다
    const w = frame.contentWindow;
    ["CampCards", "CampWorkDetail", "DriveThumb"].forEach(n => { if (window[n] && !w[n]) w[n] = window[n]; });
    if (typeof w.ResizeObserver === "function") new w.ResizeObserver(_rfPvFitSoon).observe(d.getElementById("rfpvRoot"));   // 사진·글꼴이 늦게 와 길이가 바뀔 때
  } catch (_) {}
  try {   // 틀 안을 누른 뒤에는 글쇠가 작은 창으로 간다 — Esc 는 직원 화면으로 넘겨 종전처럼 맨 위 창이 받게 한다
    d.addEventListener("keydown", e => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
  } catch (_) {}
  frame._rfpvD = d;
}
/** 켜져 있던 틀을 내린다 — 옛 미리보기가 보인다. 창을 다시 열면 한 번 더 세운다(_rfPvRetry). */
function _rfPvLost(f) {
  f._rfpv = "off";
  f._rfpvD = null;
  try { f.srcdoc = ""; } catch (_) {}   // 넘어간 화면을 비운다 — 가려진 채 뒤에서 계속 돌지 않게
  const sec = document.getElementById("rf_preview_section"), host = document.getElementById("rf_preview_phone");
  if (sec) sec.classList.remove("rfpv-wait", "rfpv-on");
  if (host) host.hidden = true;
}
/** 렌더러가 직원 화면 머리에 넣은 모양을 작은 창 머리 맨 끝에도 넣는다(리뷰어 화면에서 붙는 자리와 같다). */
function _rfPvSyncLibCss(d) {
  _RFPV_LIB_CSS.forEach(id => {
    const src = document.getElementById(id);
    if (!src || d.getElementById(id)) return;
    const st = d.createElement("style"); st.id = id; st.textContent = src.textContent; d.head.appendChild(st);
  });
}
/** 작은 창의 높이를 내용에 맞추고, 칸 폭에 맞춰 줄인다. 옆 칸이 안 보일 때(좁은 창)는 건드리지 않는다. */
function _rfPvFit() {
  const host = document.getElementById("rf_preview_phone"), frame = document.getElementById("rf_preview_frame");
  const was = !!frame && frame._rfpv === "on";
  const d = _rfPvDoc();
  // 켜져 있던 틀이 우리 문서가 아닌 것을 여기서(크기 알림) 먼저 알았다 — 옛 미리보기에 지금 내용을 바로 그린다.
  //   (load 감시는 이미 꺼진 상태를 보고 지나가므로, 여기서 안 그리면 다음 입력까지 옛 내용이 남는다)
  if (was && !d) { _renderPreview(); return; }
  if (!host || !frame || !d) return;
  const root = d.getElementById("rfpvRoot"), screen = frame.parentElement;
  const k = Math.min(1, host.clientWidth / _RFPV_W);
  if (!root || !(k > 0)) return;
  d.documentElement.style.setProperty("--rfpv-k", String(k));
  // ★ 재기 전에 작은 창의 높이를 0 으로 — 리뷰어 화면에는 「화면 높이만큼은 차지한다」(100vh) 규칙이 있어,
  //   늘린 높이를 다시 재면 잴 때마다 길어진다(실측: 9만 px). 0 에서 재면 내용 길이만 나온다. 바로 아래에서 되돌린다.
  frame.style.height = "0px";
  const h = Math.ceil(root.getBoundingClientRect().height);
  if (!(h > 0)) { frame.style.height = (frame._rfpvH || 0) + "px"; return; }
  frame._rfpvH = h;
  frame.style.height = h + "px";
  screen.style.transform = "scale(" + k + ")";
  screen.style.height = h + "px";
  host.style.height = Math.ceil(h * k) + "px";
}
/** 크기 변화 알림에서 부른다 — 알림 안에서 바로 크기를 바꾸면 브라우저가 「ResizeObserver loop」 오류를 낸다(사파리 실측). 다음 그리기 때 한 번만 맞춘다. */
let _rfPvFitRaf = 0;
function _rfPvFitSoon() {
  if (_rfPvFitRaf) return;
  _rfPvFitRaf = requestAnimationFrame(() => { _rfPvFitRaf = 0; _rfPvFit(); });
}
/** 휴대폰 틀을 세운다(이미 섰거나 서는 중이면 아무것도 안 한다). 서면 그 안에 다시 그린다. */
function _rfPvEnsure() {
  const sec = document.getElementById("rf_preview_section"), host = document.getElementById("rf_preview_phone");
  const frame = document.getElementById("rf_preview_frame");
  if (!sec || !host || !frame || frame._rfpv) return;
  if (!sec.offsetParent) return;   // 옆 칸이 안 보일 때(창이 닫혀 있거나 좁은 화면)는 세우지 않는다 — 보일 때 다음 그리기가 세운다
  if (typeof fetch !== "function" || typeof DOMParser === "undefined" || !("srcdoc" in frame)) { frame._rfpv = "off"; return; }
  const tok = frame._rfpvTok = (frame._rfpvTok || 0) + 1;
  const mine = () => frame._rfpv === "wait" && frame._rfpvTok === tok;
  frame._rfpv = "wait";
  sec.classList.add("rfpv-wait"); host.hidden = false;
  let timer = 0;
  const fail = () => {
    if (!mine()) return;
    clearTimeout(timer);
    frame._rfpv = "off";
    sec.classList.remove("rfpv-wait"); host.hidden = true;   // 옛 미리보기는 기다리는 동안에도 그려 두었다 — 가림만 푼다
  };
  timer = setTimeout(fail, _RFPV_WAIT_MS);
  _rfPvBase().then(base => {
    if (!mine()) return;
    const onLoad = () => {
      if (!mine()) { frame.removeEventListener("load", onLoad); return; }
      let d = null;
      try { d = frame.contentDocument; } catch (_) {}
      // 빈 문서의 load(브라우저에 따라 늦게 온다)는 흘려보낸다 — 우리 문서가 끝내 안 오면 위의 시간 초과가 옛 미리보기로 보낸다
      if (!d || !d.getElementById("wdCards") || !d.getElementById("rfpvRoot")) return;
      frame.removeEventListener("load", onLoad);
      clearTimeout(timer);
      _rfPvPrep(frame, d);
      try {   // 옆 칸 폭이 바뀔 때 · 닫혔던 창이 다시 보일 때 — 틀을 다시 켜도 감시는 하나만
        if (!host._rfpvRO && typeof ResizeObserver === "function") { host._rfpvRO = new ResizeObserver(_rfPvFitSoon); host._rfpvRO.observe(host); }
      } catch (_) {}
      frame._rfpv = "on";
      sec.classList.remove("rfpv-wait"); sec.classList.add("rfpv-on");
      if (!frame._rfpvWatch) {   // 켜진 뒤 작은 창이 다시 load 됐을 때
        frame._rfpvWatch = true;
        frame.addEventListener("load", () => {
          if (frame._rfpv !== "on") return;
          let nd = null;
          try { nd = frame.contentDocument; } catch (_) {}
          if (nd && nd === frame._rfpvD) return;   // 준비해 둔 그 문서의 load — 할 일 없다
          // 같은 srcdoc 이 다시 실렸다(프레임 새로고침 · 늦게 온 앞 시도의 문서가 새 문서로 바뀜) — 속이 빈 새 문서다. 다시 준비하고 그린다.
          if (nd && nd.getElementById("rfpvRoot") && nd.getElementById("wdCards")) _rfPvPrep(frame, nd);
          // 우리 문서가 아니면(딴 주소) 아래 그리기의 _rfPvDoc 이 틀을 내리고 옛 미리보기에 그린다(다음 입력까지 딴 화면이 보이지 않게)
          _renderPreview();
        });
      }
      _renderPreview();
    };
    frame.addEventListener("load", onLoad);
    frame.srcdoc = _rfPvSrcdoc(base);
  }).catch(fail);
}
/** 창을 다시 열 때 — 지난번에 옛 미리보기로 갔던 창은 한 번 더 시도한다. */
function _rfPvRetry() {
  const f = document.getElementById("rf_preview_frame");
  if (f && f._rfpv === "off") f._rfpv = "";
}

/* 폼 값으로 미리보기 카드 렌더 */
/** 홈·목록 카드 미리보기 — 실제 카드(campaign-cards.js cardHtml)가 읽는 필드만 모은다.
 *  모형 카드를 새로 그리지 않고 **같은 렌더러**를 쓴다(리뷰어 화면과 어긋나지 않게).
 *  미리보기 카드는 보기만 한다 — 칸의 inert + 자식까지 pointer-events:none(js/recruit-modal.js · 결정 560).
 *  칸에만 pointer-events:none 을 주던 종전에는 카드 위쪽 표시가 눌려 직원 화면이 공고 화면으로 넘어갔다. */
function _buildCardPreviewData() {
  const v = id => (document.getElementById(id)?.value || "").trim();
  const status = v("rf_status") || "active";
  return {
    id: _recruitEditId || "preview",
    title: v("rf_title"),
    channel: v("rf_channel"),
    channel_custom: v("rf_channel_custom"),
    delivery_type: v("rf_delivery_type"),
    // 미리보기는 비어 있는 칸을 0원으로 보여주지 않는다(저장 때는 서버가 막는다) — 입력된 유형만 싣는다
    delivery_review_fee_mix: (_rfDeliveryDetailPayload().delivery_review_fee_mix || []).filter(r => r && String(r.reviewFee) !== ""),
    cashReceiptRequired: !!document.getElementById("rf_cash_receipt_required")?.checked,
    // ★ 082: 구간을 켰으면 카드 미리보기도 **오늘 적용 금액**을 보여준다(서버 목록 응답과 같은 규칙)
    review_fee: _feePreviewToday(Number(v("rf_review_fee")) || 0),
    time_range: v("rf_time_range"),
    badges: _recruitBadges.slice(),
    thumbnail_url: v("rf_thumbnail"),
    participation_mode: true,
    status,
    state: status === "closed" ? "closed" : "open",
  };
}
function _renderCardPreview() {
  if (!window.CampCards) return;
  // 결정 558 — 휴대폰 틀이 켜졌으면 그 안 두 자리(홈 목록 줄 · 공고 맨 위 카드)에, 아니면 옛 미리보기 한 자리에 같은 HTML 을 넣는다
  const d = _rfPvDoc();
  const els = (d ? [d.getElementById("rfpvRow"), d.getElementById("preCard")] : [document.getElementById("rf_preview_listcard")]).filter(Boolean);
  if (!els.length) return;
  const html = CampCards.cardHtml(_buildCardPreviewData(), { admin: false });
  els.forEach(el => { el.innerHTML = html; });
  if (d) {   // 공고 화면 맨 위 카드에는 [참여하기]가 없다(campaign.html renderPre 가 숨긴다 — 단추는 화면 아래 바에 있다 · 결정 553)
    const b = d.querySelector("#preCard .pcard .pbtn");
    if (b) b.style.display = "none";
  }
}

/**
 * 오른쪽 미리보기에 쓸 **첫 선택지 전용 유입가이드**(사용자 확정 2026-08-25).
 *
 * ★ 종전엔 selectedOption 을 넘기지 않아, 선택지별 가이드를 설정해 둔 공고인데도
 *   미리보기가 항상 "등록된 유입가이드가 없어요" 로 보였다(공통 칸을 비워 두는 것이 정상 운영).
 * ★★ 저장할 값과 **같은 조립 함수**(_ugCompose)를 쓴다 — 공통 가이드가 _igComposeInflow 를
 *   쓰는 것과 같은 규율이라, 미리보기와 저장본이 갈라질 수 없다.
 * ★ 마감 행은 건너뛴다(리뷰어가 고를 수 없는 선택지를 대표로 보여주지 않는다).
 * ★ 가이드가 비어 있으면 **넘기지 않는다** → 종전대로 공고 공통 가이드가 그려진다(무회귀).
 * ★ 옵션 카드는 showOption:false 라 안 그려진다 — 바뀌는 것은 유입가이드 한 칸뿐이고,
 *   어느 선택지의 안내인지는 관리자 미리보기 전용 배지로 식별한다.
 * ★ 선택지가 여럿이면 각각은 [리뷰어 화면] 전체 미리보기에서 옵션을 골라 확인한다.
 */
function _rfFirstUnitGuide() {
  if (typeof _prodMode === "function" && _prodMode() !== "opt") return null;
  const rows = Array.from(document.querySelectorAll("#rf_opt_rows .rf-opt-row"));
  for (const r of rows) {
    if (r.dataset.status === "closed") continue;
    const key = r.dataset.ig;
    if (!key) continue;
    const g = _ugCompose(r, key);
    const html = String((g && g.html) || "").trim();
    const imgs = (g && Array.isArray(g.images)) ? g.images : [];
    if (!html && !imgs.length) continue;
    const unitKind = _rfGroupUnit(r);
    const productName = _rfRowProductName(r);
    const optKey = (unitKind === "product"
      ? String(productName || "")
      : String(r.querySelector(".rf-opt-name")?.value || "")).replace(/\|/g, "").trim();
    if (!optKey) continue;
    // ★ 결정 333 — 상품마다 유입방식이 다를 때만 그 상품 값(카드 값은 섞였을 때만 남는다) · 아니면 '' = 종전 미리보기 그대로
    const box = r.closest ? r.closest(".rf-gp") : null;
    const inflowType = (box && box.dataset && box.dataset.inflow) ? String(box.dataset.effInflow || "") : "";
    return { optKey, productName, unitKind, inflowGuideHtml: html, inflowGuideImages: imgs, inflowType };
  }
  return null;
}

function _renderPreview() {
  // 결정 558 — 휴대폰 틀에 그리다 예외가 나면 틀을 내리고 옛 미리보기에 한 번 더 그린다(빈 틀이 옛 미리보기를 가린 채 남지 않게).
  //   옛 미리보기에 그리다 난 예외는 종전대로 그대로 던진다.
  if (!_renderPreview._in) {
    _renderPreview._in = true;
    try { return _renderPreview(); }
    catch (e) {
      const f = document.getElementById("rf_preview_frame");
      if (!f || f._rfpv !== "on") throw e;
      _rfPvLost(f);
      return _renderPreview();
    }
    finally { _renderPreview._in = false; }
  }
  _rfPvEnsure();          // 결정 558 — 휴대폰 틀을 세운다(서는 동안·실패하면 아래가 옛 미리보기에 그린다)
  const _pvDoc = _rfPvDoc();
  _renderCardPreview();   // 목록 카드는 CampWorkDetail 유무와 무관하게 항상 최신 반영
  if (_pvDoc) { _rfPvSyncLibCss(_pvDoc); _rfPvFit(); }
  const card = _pvDoc ? _pvDoc.getElementById("wdCards") : document.getElementById("rf_preview_card");
  if (!card || !window.CampWorkDetail) return;

  /* ★ 리뷰어가 참여 후 실제로 보는 화면을 그대로 그린다 — campaign.html과 같은 공용 렌더러
     (js/campaign-workdetail.js)를 쓰므로 미리보기와 실제 화면이 어긋날 수 없다.
     따로 만든 모형 카드는 실물과 계속 달라져서 제거했다. */
  const _v = (id) => { const e = document.getElementById(id); return e ? e.value.trim() : ""; };

  // 유입가이드: 저장할 값과 **같은 조립 함수**를 쓴다 — 미리보기와 실제 저장본이 갈라질 수 없다.
  const inflowHtml = ""; // 신규 미리보기는 선택지별 가이드만 표시한다.
  let dualPreview;
  if (typeof rfReadDualChannelProduct === "function"
      && ((typeof rfDualActive === "function" && rfDualActive()) || window._rfDualRejected)) {
    try { dualPreview = rfReadDualChannelProduct(); }
    catch (_) { dualPreview = null; } // 잘못된 입력을 일반 상품·0원 안내로 꾸미지 않는다.
  }

  // 시간 표기가 있으면 홀드 타이머 대신 실제 TTL을 보여준다(참여 후 화면의 상단 바)
  const ttlEl = _pvDoc ? _pvDoc.getElementById("holdCd") : document.getElementById("rf_prev_ttl");
  if (ttlEl) {
    const ttl = Number(_v("rf_hold_ttl")) || 20;
    // 결정 558 — 휴대폰 틀에서는 리뷰어 화면이 쓰는 글자 그대로(campaign.html _holdCdText: 「20 : 00」 · 한 시간부터 「1시간 30분」)
    ttlEl.textContent = !_pvDoc ? String(ttl).padStart(2, "0") + ":00"
      : ttl >= 60 ? Math.floor(ttl / 60) + "시간 " + String(Math.floor(ttl % 60)).padStart(2, "0") + "분"
      : String(Math.floor(ttl)).padStart(2, "0") + " : 00";
  }

  // 결정 558 — 리뷰어 화면 배치(v18)는 가이드를 접는 칸에 넣는다. 다시 그릴 때마다 접히면 쓰는 글을 볼 수 없으니,
  //   직원이 펼치거나 접어 둔 상태를 칸 이름(.cwd-fold-title — 요약 줄의 미리보기 글은 고칠 때마다 바뀐다)으로 기억했다가 되돌린다.
  const _pvFold = {};
  if (_pvDoc) card.querySelectorAll("details > summary .cwd-fold-title").forEach(x => { _pvFold[x.textContent] = x.closest("details").open; });
  CampWorkDetail.renderInto(card, {
    workDetail: {
      ...(dualPreview === undefined ? {} : { dualChannelProduct: dualPreview }),
      productLines:    _v("rf_wd_product"),
      inflowGuideHtml: inflowHtml,
      reviewGuide:     _v("rf_wd_review"),
      specialNotes:    _v("rf_wd_notes"),
      reviewGuideImages: _igUrls("review"),     // 🖼 첨부는 그 카드 안에(리뷰어 화면과 같은 렌더러)
      specialNotesImages: _igUrls("notes"),
    },
    landingUrl: _v("rf_landing_url"),
    requiredDeliveryMemo: _v("rf_required_delivery_memo"),   // ★ 결정 386: 리뷰어 화면과 같은 필수 배송메세지 카드
    inflowType: "",                 // 불명 = 랜딩 버튼 노출(실제 화면과 동일한 기본값)
    // ★ 선택지별 가이드를 설정한 공고는 첫 선택지 것을 보여준다(없으면 null = 공통 가이드 = 종전 동작)
    selectedOption: _rfFirstUnitGuide(),
  }, { showOption: false, showUnitGuideIdentity: true, apiBase: (typeof API_BASE_URL !== "undefined" ? API_BASE_URL : ""),
       // 결정 558 — 리뷰어 화면은 이 배치(v18: 상품 이름 줄 + 「작업 내용」 접는 칸)로 그린다(campaign.html). 휴대폰 틀에서는 같은 배치로.
       //   옛 미리보기(직원 화면 안)는 종전 배치 그대로 둔다.
       ...(_pvDoc ? { layout: "v18" } : {}) });
  if (_pvDoc) card.querySelectorAll("details > summary .cwd-fold-title").forEach(x => { if (x.textContent in _pvFold) x.closest("details").open = _pvFold[x.textContent]; });
  if (_pvDoc) { _rfPvSyncLibCss(_pvDoc); _rfPvFit(); }   // 결정 558 — 작업내용 모양을 작은 창에도 · 길이 다시 맞춤
  // 옛 미리보기는 직원 화면 안에 그린다 — 가이드 글 안의 링크(새 공고의 선택지별 가이드에는 target 없는 링크가 있을 수 있다)가
  //   같은 탭으로 열리면 쓰던 공고 창이 사라진다. 새 탭으로 연다. (휴대폰 틀은 <base target="_blank"> 가 한다)
  else card.querySelectorAll("a[href]").forEach(a => { if (a.target !== "_blank") { a.target = "_blank"; a.rel = "noopener noreferrer"; } });

  /* 전체 흐름(참여 전 → 작업가이드 → 제출완료)은 실제 리뷰어 페이지를 새 탭으로 —
     campaign.html?preview=1 경로 유지. 편집 중 + 참여형일 때만 노출. */
  const _pvBtn = document.getElementById("rf_preview_full");
  if (_pvBtn) {
    const _part = document.getElementById("rf_participation");
    _pvBtn.style.display = (_recruitEditId && _part && _part.checked) ? "" : "none";
    _pvBtn.onclick = () => openReviewerPreview(_recruitEditId);
  }
}

/* 입력 이벤트 리스너 (debounce) */
/* "참여 후 작업내용 화면"은 작업내용 필드가 바뀔 때, "홈·목록 카드"는 카드에 실제
   노출되는 필드(제목·채널·배송유형·리뷰비·구매시간대·상태)가 바뀔 때 다시 그린다.
   안내배지(_refreshBadgeWrap)·채널/담당자 버튼(selectRfBtn)·썸네일(upload/fetch)은
   이미 각자 _onPreviewInput()을 호출하도록 아래에서 감싼다. */
const _PREVIEW_INPUTS = ["rf_wd_product","rf_wd_inflow","rf_wd_review","rf_wd_notes","rf_landing_url","rf_hold_ttl",
  "rf_title","rf_channel_custom","rf_review_fee","rf_time_range",
  "rf_required_delivery_memo"];   // 결정 386 — 필수 배송메세지 카드(고치거나 지우면 바로 다시 그린다)
const _PREVIEW_SELECTS = ["rf_delivery_type","rf_status"];
const _PREVIEW_CHECKS = ["rf_cash_receipt_required"];

function _onPreviewInput() {
  if (!_previewOpen) return;
  clearTimeout(_previewDebounce);
  _previewDebounce = setTimeout(_renderPreview, 120);
}

function _attachPreviewListeners() {
  _PREVIEW_INPUTS.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("input", _onPreviewInput);
  });
  _PREVIEW_SELECTS.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("change", _onPreviewInput);
  });
  _PREVIEW_CHECKS.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("change", _onPreviewInput);
  });
  const thumbUrl = document.getElementById("rf_thumb_url");
  if (thumbUrl) {
    thumbUrl.addEventListener("input", _syncCampThumbUrlPreview);
    thumbUrl.addEventListener("paste", _pasteCampThumbImage);
  }
}

function _detachPreviewListeners() {
  _PREVIEW_INPUTS.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.removeEventListener("input", _onPreviewInput);
  });
  _PREVIEW_SELECTS.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.removeEventListener("change", _onPreviewInput);
  });
  _PREVIEW_CHECKS.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.removeEventListener("change", _onPreviewInput);
  });
  const thumbUrl = document.getElementById("rf_thumb_url");
  if (thumbUrl) {
    thumbUrl.removeEventListener("input", _syncCampThumbUrlPreview);
    thumbUrl.removeEventListener("paste", _pasteCampThumbImage);
  }
}

/* ═══════════════════════════════════════════════════════════════════════
   🧹 4칸 정리 도우미 (4칸 정리 개선 ③·④ — docs/모집공고_4칸정리_개선_와이어프레임.html)
   ─────────────────────────────────────────────────────────────────────
   감지는 자동·경고 전용(게시는 절대 막지 않는다), 정리는 항상 **전/후 미리보기 → 사람 [적용]**
   (조용한 자동수정 금지 — 슬래시양식 보정 배지와 같은 규율).
   ★ 판정 = "정리 함수를 돌려보고 달라지는가" — 정리 규칙의 단일 출처는
     work-order-detail.js(_woStripReviewMeta/_woPickSections)이고, 관리자 카드 배지
     (campaign-cards.js needsFieldCleanup)도 같은 함수를 쓴다(감지≠정리 드리프트 금지).
   ★ 유입가이드가 원본 HTML 모드(dataset.rawHtml='1' — 이미지 포함 보존)면 값 수정을
     제안하지 않는다 — textarea 를 고치는 순간 원본 서식·이미지가 빠진다(안내만).
   ═══════════════════════════════════════════════════════════════════════ */
const _CLEAN_MIX_RE = /(주소|연락처|폰번호|전화번호|입금|계좌|송금)/;
const _cleanEsc = s => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function _cleanNormText(v) {
  return String(v || "").replace(/\n{3,}/g, "\n\n").trim();
}
function _cleanReviewValue(v) {
  if (typeof _woStripReviewMeta !== "function" || typeof _woPickSections !== "function") return _cleanNormText(v);
  return _woStripReviewMeta(_woPickSections(String(v || ""), ["리뷰등록 가이드", "리뷰가이드", "리뷰 가이드"]));
}
/** 유의사항 원문 덤프 지문 — 카드 배지(_campNeedsFieldCleanup)와 같은 규칙 */
function _cleanNotesDirty(v) {
  const t = String(v || "");
  return /\[(유입방식|유입가이드|링크유입|리뷰등록 가이드|리뷰가이드)\]/.test(t)
    || /(?:쿠팡\s*)?상품번호\s*[:：]/.test(t) || /▶\s*옵션\s*[:：]\s*결제금액\s*◀/.test(t);
}
/** 유입가이드에서 진입 방법이 아닌 안내 조각(주소·연락처류) 추출 — 줄/'/' 구분 단위 */
function _cleanInflowSplit(v) {
  const keep = [], move = [];
  String(v || "").split(/\r?\n/).forEach(line => {
    if (!_CLEAN_MIX_RE.test(line)) { keep.push(line); return; }
    const parts = line.split("/");
    if (parts.length > 1) {
      const k = parts.filter(p => !_CLEAN_MIX_RE.test(p));
      const m = parts.filter(p => _CLEAN_MIX_RE.test(p));
      if (k.length) keep.push(k.map(s => s.trim()).join(" / "));
      move.push(...m.map(s => s.trim()).filter(Boolean));
    } else {
      move.push(line.trim());
    }
  });
  return { keep: keep.join("\n").replace(/\n{3,}/g, "\n\n").trim(), move: move.filter(Boolean) };
}

function renderRecruitFieldCleanup() {
  const $ = id => document.getElementById(id);
  const warnHtml = (msg, btnLabel, kind) =>
    `<div class="rf-clean-warn">⚠ ${msg}` +
    (btnLabel ? ` <button type="button" class="rchan-btn" onclick="rfCleanPreview('${kind}')">${btnLabel}</button>` : "") +
    `</div><div id="rf_clean_pv_${kind}"></div>`;

  // ① 리뷰가이드 — 정리해 보고 달라지면 오염(신규 프리필은 이미 깨끗해 no-op)
  const rv = $("rf_wd_review"), cR = $("rf_clean_review");
  if (rv && cR) {
    const cur = _cleanNormText(rv.value);
    cR.innerHTML = (cur && _cleanReviewValue(rv.value) !== cur)
      ? warnHtml("유입 메타·상품번호 줄이 섞여 있어요(리뷰어 화면 이중 표기)", "🧹 리뷰가이드만 남기기", "review")
      : "";
  }
  // ② 유의사항 — 공고 카드(참여 전 공개)에 내부 원문 지문
  const nt = $("rf_notes"), cN = $("rf_clean_notes");
  if (nt && cN) {
    cN.innerHTML = _cleanNotesDirty(nt.value)
      ? warnHtml("공고 카드에 <b>모두에게 공개</b>되는 칸이에요 — 내부 원문(섹션 라벨·상품번호)이 감지됐어요", "🧹 비우기", "notes")
      : "";
  }
  // ③ 유입가이드 — 진입 방법 외 안내 조각(원본 HTML 모드는 값 수정 제안 없음)
  const infl = $("rf_wd_inflow"), cI = $("rf_clean_inflow");
  if (infl && cI) {
    const rawMode = infl.dataset.rawHtml === "1";
    const { move } = _cleanInflowSplit(infl.value);
    if (!move.length) cI.innerHTML = "";
    else if (rawMode) cI.innerHTML = `<div class="rf-clean-warn">⚠ 주소·연락처류 안내가 섞인 것 같아요 — 원본 서식(이미지 포함) 공고라 자동 이동은 못 해요. 특이사항으로 옮기려면 직접 수정해주세요</div>`;
    else cI.innerHTML = warnHtml("진입 방법 외의 안내문이 섞인 것 같아요 — 참여자 주의사항이면 특이사항으로", "↘ 특이사항으로 이동", "inflow");
  }
}

/** 🧹 미리보기 — 무엇이 지워지고/옮겨지고 무엇이 남는지 보여준 뒤에만 [적용]이 가능하다 */
function rfCleanPreview(kind) {
  const pv = document.getElementById("rf_clean_pv_" + kind);
  if (!pv) return;
  const btns = `<div class="rf-cpv-btns"><button type="button" class="rchan-btn" onclick="document.getElementById('rf_clean_pv_${kind}').innerHTML=''">취소</button>` +
    `<button type="button" class="rchan-btn" style="background:var(--p,#007aff);border-color:var(--p,#007aff);color:#fff" onclick="rfCleanApply('${kind}')">적용</button></div>`;
  if (kind === "review") {
    const cur = _cleanNormText(document.getElementById("rf_wd_review").value);
    const cleaned = _cleanReviewValue(cur);
    const keptSet = new Set(cleaned.split("\n").map(s => s.trim()));
    const body = cur.split("\n").map(l =>
      (l.trim() && !keptSet.has(l.trim())) ? `<span class="cut">${_cleanEsc(l)}</span>` : `<span class="keep">${_cleanEsc(l)}</span>`
    ).join("\n");
    pv.innerHTML = `<div class="rf-clean-pv"><div class="rf-cpv-t">🧹 정리 미리보기 — 빨간 줄이 지워집니다. 확인 후 [적용]</div><pre>${body}</pre>${btns}</div>`;
  } else if (kind === "notes") {
    const cur = document.getElementById("rf_notes").value;
    pv.innerHTML = `<div class="rf-clean-pv"><div class="rf-cpv-t">🧹 비우기 미리보기 — 아래 내용이 전부 지워집니다(공개용 안내는 직접 작성)</div><pre><span class="cut">${_cleanEsc(cur)}</span></pre>${btns}</div>`;
  } else if (kind === "inflow") {
    const { keep, move } = _cleanInflowSplit(document.getElementById("rf_wd_inflow").value);
    pv.innerHTML = `<div class="rf-clean-pv"><div class="rf-cpv-t">↘ 이동 미리보기 — 확인 후 [적용]</div>` +
      `<div>유입가이드에 남는 내용</div><pre><span class="keep">${_cleanEsc(keep || "(비어 있음)")}</span></pre>` +
      `<div>특이사항으로 옮겨질 내용</div><pre><span class="cut">${_cleanEsc(move.join("\n"))}</span></pre>${btns}</div>`;
  }
}

function rfCleanApply(kind) {
  if (kind === "review") {
    const el = document.getElementById("rf_wd_review");
    el.value = _cleanReviewValue(el.value);
  } else if (kind === "notes") {
    document.getElementById("rf_notes").value = "";
  } else if (kind === "inflow") {
    const infl = document.getElementById("rf_wd_inflow");
    const nt = document.getElementById("rf_wd_notes");
    const { keep, move } = _cleanInflowSplit(infl.value);
    infl.value = keep;
    if (nt && move.length) nt.value = (nt.value ? nt.value.replace(/\s+$/, "") + "\n" : "") + move.join("\n");
  }
  renderRecruitFieldCleanup();   // 경고 재판정(정리됐으면 사라진다)
  _onPreviewInput();             // 우측 미리보기도 새 값으로
}
if (typeof window !== "undefined") {
  window.rfCleanPreview = rfCleanPreview;
  window.rfCleanApply = rfCleanApply;
}

/* 입력 중에도 감지 갱신(디바운스) — 모달 마운트가 스크립트보다 먼저라 로드 시점 바인딩 가능 */
let _cleanDebounce = null;
["rf_wd_review", "rf_wd_inflow", "rf_notes"].forEach(id => {
  const el = document.getElementById(id);
  if (el) el.addEventListener("input", () => {
    clearTimeout(_cleanDebounce);
    _cleanDebounce = setTimeout(() => { try { renderRecruitFieldCleanup(); } catch (_) {} }, 250);
  });
});

/* 배지/채널/담당자 변경 시에도 미리보기 갱신 */
const _origSelectRfBtn = selectRfBtn;
selectRfBtn = function(group, btn) {
  _origSelectRfBtn(group, btn);
  _onPreviewInput();
};

/* RF_DUAL_CHANNEL_EDITOR */
// Local-only editor. Keep this in the existing bundle so all modal hosts load it.
// The server save boundary remains closed until the entire dual flow is ready.
function rfDualActive() {
  return !!document.querySelector("#rf_opt_rows .rf-dual-editor");
}
function rfDualError(message) {
  let el = document.querySelector("#rf_opt_rows .rf-dual-error");
  if (!el && message) {
    if (typeof showToast === "function") showToast(message, true);
    const rows = document.getElementById("rf_opt_rows");
    if (rows) { el = document.createElement("div"); el.className = "rf-dual-error rf-dual-rejected"; el.setAttribute("role", "alert"); rows.appendChild(el); }
  }
  if (el) { el.textContent = message || ""; el.hidden = !message; }
  return false;
}
function rfDualInteger(value, label, min, max) {
  const n = typeof value === "string" && /^[0-9]+$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(label + "은 " + min + "~" + max + " 범위의 정수로 입력해주세요.");
  }
  return n;
}
function rfDualUrl(value, label, max) {
  if (typeof value !== "string") throw new Error(label + " 주소를 확인해주세요.");
  const raw = value.trim();
  if (/[\x00-\x1f\x7f]/.test(raw)) throw new Error(label + " 주소를 확인해주세요.");
  let u;
  try { u = new URL(raw); } catch (_) { throw new Error(label + " 주소를 확인해주세요."); }
  if (!/^https?:\/\//i.test(raw) || !["http:", "https:"].includes(u.protocol) || !u.hostname || u.username || u.password || raw.length > max) {
    throw new Error(label + "은 로그인 정보 없는 http/https 주소로 입력해주세요.");
  }
  return raw;
}
function rfDualKeys(value, allowed, label) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => !allowed.includes(k))) {
    throw new Error(label + "에 이 화면이 모르는 항목이 있습니다. 원본을 그대로 보존하고 편집을 중단합니다.");
  }
}
function rfDualNormalize(product) {
  if (!product || typeof product !== "object" || Array.isArray(product)) throw new Error("상품 하나가 필요합니다.");
  const p = JSON.parse(JSON.stringify(product));
  if (typeof p.name !== "string" || !p.name.replace(/\|/g, "").trim() || p.name.trim().length > 200) throw new Error("상품명을 200자 이하로 입력해주세요.");
  if (p.product_mode !== "none" || !Array.isArray(p.options) || p.options.length || Object.prototype.hasOwnProperty.call(p, "qty_tiers") || p.closed === true) {
    throw new Error("동시진행은 마감되지 않은 옵션 없는 상품 하나만 지원합니다. 옵션·수량 단계는 바꾸지 않습니다.");
  }
  if (!p.base || typeof p.base !== "object" || Array.isArray(p.base)) throw new Error("상품 기본값이 필요합니다.");
  rfDualKeys(p.channels, ["naver", "coupang"], "구매처 설정");
  ["naver", "coupang"].forEach(key => {
    const label = key === "naver" ? "네이버" : "쿠팡";
    const c = p.channels[key];
    rfDualKeys(c, ["url", "pay", "inflow_type", "guide"], label);
    c.url = rfDualUrl(c.url, label + " 상품", 2048);
    c.pay = rfDualInteger(c.pay, label + " 결제금액", 0, 100000000);
    if (!["guide", "link"].includes(c.inflow_type)) throw new Error(label + " 유입방식을 직접 선택해주세요.");
    if (!Object.prototype.hasOwnProperty.call(c, "guide") && c.inflow_type === "link") c.guide = { text: "", images: [] };
    rfDualKeys(c.guide, ["text", "images"], label + " 가이드");
    if (typeof c.guide.text !== "string" || !Array.isArray(c.guide.images) || c.guide.images.length > 4) throw new Error(label + " 가이드 글과 사진(최대 4장)을 확인해주세요.");
    c.guide.images = c.guide.images.map(url => rfDualUrl(url, label + " 가이드 사진", Infinity));
    if (c.inflow_type === "guide" && !c.guide.text.trim() && !c.guide.images.length) throw new Error(label + " 가이드유입에는 안내 글 또는 사진이 필요합니다.");
  });
  p.base.count = rfDualInteger(p.base.count, "모집인원(사람 수)", 1, 100000);
  if (Object.prototype.hasOwnProperty.call(p.base, "daily")) p.base.daily = rfDualInteger(p.base.daily, "일건수", 0, 100000);
  p.base.pay = rfDualInteger(p.base.pay, "합계 결제금액", 0, 100000000);
  if (p.base.pay !== p.channels.naver.pay + p.channels.coupang.pay) throw new Error("합계 결제금액이 두 구매처 금액과 다릅니다. 원본을 확인해주세요.");
  return p;
}
function rfReadDualChannelProduct() {
  if (window._rfDualRejected) throw new Error(window._rfDualRejectedMessage || "구매처 설정 원본을 확인해주세요.");
  const box = document.querySelector("#rf_opt_rows .rf-gp");
  if (!box || !box._rfDualSource) return null;
  const p = JSON.parse(JSON.stringify(box._rfDualSource));
  p.name = box.querySelector(".rf-gp-name").value;
  p.base.count = box.querySelector(".rf-opt-rt").value;
  const daily = box.querySelector(".rf-opt-dl").value;
  if (Object.prototype.hasOwnProperty.call(p.base, "daily") || (daily !== "" && String(daily) !== "0")) {
    p.base.daily = rfDualInteger(daily, "일건수", 0, 100000);
  }
  p.channels = {};
  ["naver", "coupang"].forEach(key => {
    const get = field => box.querySelector(".rf-dual-" + key + "-" + field).value;
    const images = get("images");
    p.channels[key] = { url: get("url"), pay: get("pay"), inflow_type: get("inflow"),
      guide: { text: get("text"), images: images === "" ? [] : images.split("\n") } };
  });
  p.base.pay = rfDualInteger(p.channels.naver.pay, "네이버 결제금액", 0, 100000000)
    + rfDualInteger(p.channels.coupang.pay, "쿠팡 결제금액", 0, 100000000);
  return rfDualNormalize(p);
}
/* 결정 341 출시 — 저장용 동시진행 상품. 편집기 값(rfReadDualChannelProduct → rfDualNormalize)만 쓰고,
   거부된 복원 후보가 남아 있거나 채널 표기가 어긋나면 이유와 함께 던진다(fail-closed). */
function rfDualSaveProduct() {
  if (window._rfDualRejected || window._rfDualRejectedMessage) {
    throw new Error(window._rfDualRejectedMessage || "구매처 설정 원본을 확인해주세요.");
  }
  const p = rfReadDualChannelProduct();
  if (!p) throw new Error("네이버·쿠팡 구매처 입력이 없습니다. 「네이버+쿠팡」을 다시 선택해 두 구매처를 입력해주세요.");
  const channel = document.getElementById("rf_channel");
  if (!channel || channel.value !== "네이버+쿠팡") throw new Error("구매채널이 「네이버+쿠팡」이 아닙니다. 창을 닫고 다시 열어주세요.");
  return p;
}
/* 서버가 기대하는 모양 그대로 싣는다: 상품 인원 = 총모집, 상품 일건수 = 일 진행 건수(0 = 미지정과 같은 뜻 · 결정 338). */
function rfDualApplyToPayload(payload, product) {
  const p = JSON.parse(JSON.stringify(product));
  if (!payload.work_detail || typeof payload.work_detail !== "object") throw new Error("작업 내용을 불러오지 못했습니다. 창을 닫고 다시 열어주세요.");
  if (payload.recruit_total !== undefined && Number(payload.recruit_total) !== p.base.count) {
    throw new Error("모집인원(" + payload.recruit_total + "명)이 상품 설정(" + p.base.count + "명)과 다릅니다. 상품 카드의 인원을 확인해주세요.");
  }
  if (payload.daily_limit !== undefined) {
    const daily = Number(payload.daily_limit) || 0;
    if ((p.base.daily ?? 0) !== daily) throw new Error("일 진행 건수가 상품 설정과 다릅니다. 상품 카드의 일건수를 확인해주세요.");
    p.base.daily = daily;
  }
  payload.channel = "네이버+쿠팡";
  payload.channel_custom = "";
  if (Object.prototype.hasOwnProperty.call(payload, "options")) payload.options = [];
  payload.work_detail.dualChannelProduct = p;
  return payload;
}
function rfDualSync() {
  const box = document.querySelector("#rf_opt_rows .rf-gp");
  if (!box || !box._rfDualSource) return;
  const summary = box.querySelector(".rf-dual-total");
  const preview = box.querySelector(".rf-dual-preview");
  try {
    const p = rfReadDualChannelProduct();
    box.querySelector(".rf-opt-pay").value = String(p.base.pay);
    summary.textContent = "1인 상품비 합계 " + p.base.pay.toLocaleString() + "원 · 모집 " + p.base.count + "명 · 리뷰비는 1인 1회";
    preview.textContent = [p.name, ...["naver", "coupang"].map(key => {
      const c = p.channels[key];
      return (key === "naver" ? "네이버" : "쿠팡") + " · " + c.pay.toLocaleString() + "원 · " + (c.inflow_type === "link" ? "링크유입" : "가이드유입") + "\n" + c.url + "\n" + c.guide.text + (c.guide.images.length ? "\n" + c.guide.images.join("\n") : "");
    })].join("\n\n");
    rfDualError(window._rfDualRejectedMessage || "");
    _syncPreviewFromOptRows();
  } catch (error) {
    box.querySelector(".rf-opt-pay").value = "";
    summary.textContent = "합계 확인 필요 — 입력 오류를 고쳐주세요";
    preview.textContent = "입력 내용을 확인하면 두 구매처 미리보기가 표시됩니다.";
    rfDualError(error.message);
  }
}
function rfDualBuild(box, p) {
  box.classList.add("rf-dual-card");
  const wrap = document.createElement("div"); wrap.className = "rf-dual-editor";
  const note = document.createElement("div"); note.className = "rf-dual-notice";
  note.textContent = "네이버+쿠팡 · 한 사람이 같은 상품을 네이버와 쿠팡에서 각각 구매합니다. 모집인원은 사람 수이며 리뷰비는 한 번만 적용합니다. 기존 공통 가이드는 그대로 보존됩니다.";
  wrap.appendChild(note);
  if (p.guide) {
    const legacy = document.createElement("pre"); legacy.className = "rf-dual-legacy";
    legacy.textContent = "기존 상품 가이드(보존 · 구매처별 가이드와 별개)\n" + JSON.stringify(p.guide, null, 2);
    wrap.appendChild(legacy);
  }
  ["naver", "coupang"].forEach(key => {
    const panel = document.createElement("div"); panel.className = "rf-dual-channel";
    const title = document.createElement("strong"); title.textContent = key === "naver" ? "네이버" : "쿠팡"; panel.appendChild(title);
    const c = p.channels[key];
    [["url", "상품 URL", "input", c.url], ["pay", "결제금액(원)", "input", c.pay],
      ["text", "유입가이드 글", "textarea", c.guide.text], ["images", "유입가이드 사진 주소(한 줄에 하나 · 최대 4장)", "textarea", c.guide.images.join("\n")]].forEach(item => {
      const label = document.createElement("label"); label.className = "rf-f";
      const text = document.createElement("span"); text.className = "rf-f-l"; text.textContent = item[1]; label.appendChild(text);
      const input = document.createElement(item[2]); input.className = "rform-input rf-dual-" + key + "-" + item[0];
      // Text inputs preserve invalid decimals/negative/unknown values for correction.
      if (item[2] === "input") input.type = "text";
      if (item[0] === "pay") input.inputMode = "numeric";
      input.value = String(item[3]); input.addEventListener("input", rfDualSync); label.appendChild(input); panel.appendChild(label);
    });
    const toggle = document.createElement("div"); toggle.className = "square-toggle";
    const value = document.createElement("input"); value.type = "hidden"; value.className = "rf-dual-" + key + "-inflow"; value.value = c.inflow_type;
    ["link", "guide"].forEach(kind => {
      const button = document.createElement("button"); button.type = "button"; button.textContent = kind === "link" ? "링크유입" : "가이드유입";
      button.dataset.inflow = kind; button.classList.toggle("active", kind === value.value);
      button.onclick = () => { value.value = kind; toggle.querySelectorAll("button").forEach(b => b.classList.toggle("active", b.dataset.inflow === kind)); rfDualSync(); };
      toggle.appendChild(button);
    });
    panel.appendChild(toggle); panel.appendChild(value); wrap.appendChild(panel);
  });
  [["div", "rf-dual-total"], ["div", "rf-dual-error"], ["pre", "rf-dual-preview"]].forEach(item => {
    const el = document.createElement(item[0]); el.className = item[1];
    if (item[1] === "rf-dual-error") el.setAttribute("role", "alert");
    wrap.appendChild(el);
  });
  box.appendChild(wrap);
  box.querySelector(".rf-opt-pay").readOnly = true;
  box.querySelector(".rf-gp-name").addEventListener("input", rfDualSync);
  box.querySelector(".rf-opt-rt").addEventListener("input", rfDualSync);
  box.querySelector(".rf-opt-dl").addEventListener("input", rfDualSync);
  rfDualPaint();
}
function rfDualPaint() {
  if (!rfDualActive()) return;
  const box = document.querySelector("#rf_opt_rows .rf-gp");
  box.querySelectorAll(".rf-gp-unit button").forEach(b => { b.disabled = true; });
  [".rf-gp-add", ".rf-gp-shop"].forEach(selector => { const el = box.querySelector(selector); if (el) el.disabled = true; });
  box.querySelectorAll(".rf-opt-acts button").forEach(button => { button.disabled = true; });
  const add = document.getElementById("rf_opt_addbtn"); if (add) add.disabled = true;
  const url = box.querySelector(".rf-gp-url"); if (url) url.readOnly = true;
  const urlRow = url && url.closest(".rf-f"); if (urlRow) urlRow.hidden = true;
  const inflowRow = document.getElementById("rf_inflow_type_ui")?.closest(".form-row");
  if (inflowRow) {
    if (inflowRow._rfDualWasHidden === undefined) inflowRow._rfDualWasHidden = inflowRow.hidden;
    inflowRow.hidden = true;
  }
}
function rfDualSelect(value) {
  if (value === "네이버+쿠팡" && window._rfDualChannelLoad === true) return true;   // 결정 514 — 저장된 동시진행 공고 열기(복원은 상품 칸이 한다)
  if (value !== "네이버+쿠팡") {
    if (rfDualActive() || window._rfDualRejected) return rfDualError("두 구매처 입력을 없애는 전환은 지원하지 않습니다. 새 공고에서 일반 구매채널을 선택해주세요.");
    return true;
  }
  if (rfDualActive()) return true;
  const workKind = String(document.getElementById("rf_work_kind")?.value || "").trim();
  if (workKind && workKind !== "review") {
    return rfDualError("이 작업 종류의 동시진행은 아직 지원하지 않습니다. 원래 설정은 그대로 두었습니다.");
  }
  if (typeof _woPrefillOrderId !== "undefined" && _woPrefillOrderId) {
    return rfDualError("기존 리뷰오더를 일반 상품에서 동시진행으로 바꾸지는 않습니다. 리뷰오더에 두 구매처 설정이 있는 새 공고만 불러올 수 있습니다.");
  }
  const boxes = Array.from(document.querySelectorAll("#rf_opt_rows .rf-gp"));
  if (_recruitEditId || window._rfLiveLedger || boxes.length !== 1 || boxes[0].dataset.unit !== "product" || boxes[0].querySelectorAll(".rf-opt-row").length !== 1) {
    return rfDualError("동시진행은 새 공고의 옵션 없는 상품 하나만 지원합니다. 기존 상품·옵션은 그대로 두었습니다.");
  }
  const box = boxes[0];
  const p = { option_schema_version: 2, product_mode: "none", name: box.querySelector(".rf-gp-name").value,
    url: box.querySelector(".rf-gp-url").value, base: {pay: 0, count: box.querySelector(".rf-opt-rt").value}, options: [], channels: {} };
  const row = box.querySelector(".rf-opt-row");
  const legacy = _ugCompose(row, row.dataset.ig);
  if (legacy.html || legacy.images.length) p.guide = { text: legacy.html, images: legacy.images.slice() };
  ["naver", "coupang"].forEach(key => { p.channels[key] = {url: "", pay: "", inflow_type: "link", guide: {text: "", images: []}}; });
  box._rfDualSource = p;
  rfDualBuild(box, p);
  rfDualSync();
  return true;
}
function rfRestoreDualChannelProduct(product, expectedContext) {
  let p;
  try {
    p = rfDualNormalize(product);
    // Only explicit top-level quotas constrain a product-only/local restore.
    [["recruit_total", "count", "모집인원", 1], ["daily_limit", "daily", "일건수", 0]].forEach(([key, field, label, min]) => {
      if (expectedContext && Object.prototype.hasOwnProperty.call(expectedContext, key)
          && rfDualInteger(expectedContext[key], label, min, 100000) !== (p.base[field] ?? 0)) {
        throw new Error(label + "이 상품 설정과 다릅니다. 원본을 확인해주세요.");
      }
    });
  }
  catch (error) {
    // A rejected candidate is not the source of an already mounted draft.
    const box = document.querySelector("#rf_opt_rows .rf-gp");
    window._rfDualRejected = !(rfDualActive() && box?._rfDualSource);
    window._rfDualRejectedSource = product; window._rfDualRejectedMessage = error.message;
    return rfDualError(error.message);
  }
  window._rfDualRestoring = true;
  try { renderOptRows([{ productName: p.name, optionUrl: p.url || "", payAmount: p.base.pay, recruitTotal: p.base.count, dailyLimit: p.base.daily ?? 0 }], { mode: "none" }); }
  finally { window._rfDualRestoring = false; }
  window._rfDualRejected = false; window._rfDualRejectedSource = null; window._rfDualRejectedMessage = "";
  const box = document.querySelector("#rf_opt_rows .rf-gp");
  if (Object.prototype.hasOwnProperty.call(p.base, "daily")) box.querySelector(".rf-opt-dl").value = String(p.base.daily);
  box._rfDualSource = p;
  rfDualBuild(box, p);
  const channel = document.getElementById("rf_channel"); if (channel) channel.value = "네이버+쿠팡";
  document.querySelectorAll("#rf_channel_btns button").forEach(b => b.classList.toggle("active", b.dataset.val === "네이버+쿠팡"));
  rfDualSync();
  return true;
}
function rfDualRenderInput(options, opts) {
  if (window._rfDualRestoring) return false;
  if (opts && Object.prototype.hasOwnProperty.call(opts, "dualChannelProduct")) { rfRestoreDualChannelProduct(opts.dualChannelProduct); return true; }
  if (Array.isArray(options) && options.some(p => p && Object.prototype.hasOwnProperty.call(p, "channels"))) {
    rfRestoreDualChannelProduct(options.length === 1 ? options[0] : options); return true;
  }
  if (rfDualActive() || window._rfDualRejected) { rfDualError("구매처별 입력을 보존하기 위해 일반 상품으로 바꾸지 않았습니다."); return true; }
  return false;
}
function rfResetDualChannelEditor() {
  window._rfDualRejected = false; window._rfDualRejectedSource = null; window._rfDualRejectedMessage = "";
  document.querySelectorAll("#rf_opt_rows .rf-gp").forEach(box => {
    delete box._rfDualSource; box.classList.remove("rf-dual-card");
    box.querySelectorAll(".rf-dual-editor").forEach(el => el.remove());
    box.querySelectorAll(".rf-gp-unit button").forEach(el => { el.disabled = false; });
    [".rf-gp-add", ".rf-gp-shop", ".rf-opt-pay", ".rf-gp-url"].forEach(selector => {
      const el = box.querySelector(selector); if (el) { el.disabled = false; el.readOnly = false; }
    });
    const urlRow = box.querySelector(".rf-gp-url")?.closest(".rf-f"); if (urlRow) urlRow.hidden = false;
  });
  const inflowRow = document.getElementById("rf_inflow_type_ui")?.closest(".form-row");
  if (inflowRow && inflowRow._rfDualWasHidden !== undefined) { inflowRow.hidden = inflowRow._rfDualWasHidden; delete inflowRow._rfDualWasHidden; }
  document.querySelectorAll("#rf_opt_rows .rf-dual-rejected").forEach(el => el.remove());
  const add = document.getElementById("rf_opt_addbtn"); if (add) add.disabled = false;
}
/* RF_DUAL_CHANNEL_EDITOR_END */

const _origRefreshBadgeWrap = _refreshBadgeWrap;
_refreshBadgeWrap = function() {
  _origRefreshBadgeWrap();
  _onPreviewInput();
};
