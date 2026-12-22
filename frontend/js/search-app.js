/* ══════════════════════════════════════════
   app.js v4 [인라인]
══════════════════════════════════════════ */

/* ── 숨김/표시 헬퍼 ── */
function hide(idOrEl) {
  const el = typeof idOrEl === "string" ? document.getElementById(idOrEl) : idOrEl;
  if (!el) return;
  el.classList.add("hidden");
  el.style.display = "none";
}
function show(idOrEl, displayType) {
  const el = typeof idOrEl === "string" ? document.getElementById(idOrEl) : idOrEl;
  if (!el) return;
  el.classList.remove("hidden");
  el.style.display = displayType || "";
}

/* ── 전역 상태 ── */
// ★ 다건 리뷰 제출 상태
// selectedRows: item 배열 (1건이면 길이 1)
// filesByIdx:   { [idx]: File[] }  — 슬롯별 파일 목록
// memoByIdx:    { [idx]: string }  — 슬롯별 메모 (기존 단건 memoTxt와 별도)
// ★ 파일 맨 앞에 둔다 — showScreen 이 스크립트를 읽는 도중에 불려도 선언 전 접근 오류(TDZ)가 나지 않게.
let _preSubmitGen = 0;   // ★ 결정 406 후속(PR #1870 리뷰) — 화면 전환·제출 단계 이동·처음으로 때마다 +1: 기다린 제출이 다른 주문에 이어 붙지 않게
const S = { selectedRow: null, selectedRows: [], filesByIdx: {}, memoByIdx: {}, files: [], step: 1, receiptStepMode: false };
const REVIEWER_AUTH_KEY  = "rapp_reviewer_auth";  // ★ 리뷰어 로그인 세션 키

/* ═══ M2 참여형 임베드 모드 (?embed=1) — campaign.html iframe 안에서 열릴 때 ═══
   전부 가산적: embed 파라미터가 없으면 기존 구매양식 동작에 어떤 영향도 없다. */
const _EMBED_CTX = (() => {
  try {
    const q = new URLSearchParams(location.search);
    if (q.get("embed") !== "1") return null;
    return {
      app: q.get("app") || "",            // campaign_applications.id (홀드)
      campId: q.get("campId") || "",
      holdToken: q.get("holdToken") || "",
      holdPhone8: q.get("holdPhone8") || "",
      optionKey: q.get("optionKey") || "", // ★ 061: 참여 시 고른 옵션(잠금표시). 서버가 최종 권위.
      // ★ 결정 289 ③-다: 참여할 때 고른 구매수량·그 단계 1인 결제금액(표시용 — 판정은 서버가 신청 기록으로 한다)
      qty: Math.max(0, Math.floor(Number(q.get("qty")) || 0)),
      qtyAmt: Math.max(0, Math.floor(Number(q.get("qtyAmt")) || 0)),
      // ★ 관리자 미리보기(읽기전용): campaign.html?preview=1 이 iframe에만 실어 보낸다.
      //   리뷰어 진입 URL에는 이 파라미터가 없으므로 항상 false = 제출 동작 불변.
      preview: q.get("preview") === "1",
    };
  } catch (_) { return null; }
})();
/** 미리보기(제출 차단) 단일 판정 — embed 컨텍스트 안에서만 참이 될 수 있다. */
const _PREVIEW_MODE = !!(_EMBED_CTX && _EMBED_CTX.preview);
let _activeIdentityContext = null;
let _dualPurchaseController = null;
let _dualPurchaseLoading = false;
async function _initDualChannelPurchase() {
  _dualPurchaseLoading = true;
  const host = document.getElementById('ofOrderCardsWrap');
  host.innerHTML = '<p role="status">두 구매처의 조건을 확인하고 있습니다…</p>';
  const submit = document.getElementById('btnOrderFormSubmit');
  if(submit) submit.style.display='none';
  const add = document.getElementById('btnAddOrderCard');
  if(add) add.style.display='none';
  try {
    if(!window.DualChannelPurchase) await new Promise((resolve,reject)=>{const s=document.createElement('script');s.src='/js/dual-channel-purchase.js?v=5';s.onload=resolve;s.onerror=reject;document.head.appendChild(s);});
    const loadDetail=async()=>{
      let response,detail;
      try{response=await fetch(API_BASE_URL+'/api/campaign/'+encodeURIComponent(_EMBED_CTX.campId)+'/work-detail?phone8='+encodeURIComponent(_EMBED_CTX.holdPhone8)+'&holdToken='+encodeURIComponent(_EMBED_CTX.holdToken),{headers:_getAuthHeaders(),cache:'no-store'});detail=await response.json();}
      catch(_){throw Error('현재 참여 정보를 불러오지 못했습니다. 인터넷 연결을 확인하고 다시 시도해주세요.');}
      if(!response.ok || !detail.ok || !DualChannelPurchase.product(detail)) throw Error('동시진행 조건을 확인하지 못했습니다. 준비 중이거나 정보가 바뀌었습니다. 새로고침해주세요.');
      if(String(detail.application?.id)!==String(_EMBED_CTX.app)) throw Error('참여 정보가 바뀌었습니다. 공고에서 다시 열어주세요.');
      return detail;
    };
    const detail=await loadDetail();
    _dualPurchaseController=DualChannelPurchase.mount(host,detail,{campaignId:_EMBED_CTX.campId,campaignApplicationId:_EMBED_CTX.app,campaignHoldToken:_EMBED_CTX.holdToken},DualChannelPurchase.apiRequest(API_BASE_URL,_getAuthHeaders),result=>_embedPost({type:'order-submitted',campaignHold:result.campaignHold}),{loadServerState:async()=>(await loadDetail()).dualPurchaseDraft});
  } catch(e) { host.textContent=_rvFail('', e, '동시진행 준비 중입니다. 새로고침해주세요.'); }
  finally { _dualPurchaseLoading=false; }
}
let _identityContextPromise = null;
// 결정 475 — 저장된 배송정보(받는 분·연락처·주소 묶음, 명의당 최대 5개 · 서버 저장). 옛 「자주 쓰는 주문정보」(지난 주문 3개 계산 · 숨기기는 이 기기 localStorage)를 이것 하나로 합쳤다.
let _savedDelivery = { ready: false, available: false, max: 5, labelMax: 0, items: [] };   // labelMax — 결정 480 별명 상한(옛 서버면 0 = 별명 칸 없음)
// 결정 475 보강 — 「지난 주문에서 가져오기」: 옛 「자주 쓰는 주문정보」의 서버 데이터(최근 주문 3개 · 가림 제외) 그대로. 숨기기(기기 저장소)는 되살리지 않는다.
let _recentOrders = [];

function _reviewerIdentityRequestBody(extra) {
  return Object.assign({
    campaignId: _EMBED_CTX?.campId || "",
    campaignApplicationId: _EMBED_CTX?.app || "",
    holdToken: _EMBED_CTX?.holdToken || "",
  }, extra || {});
}

async function _loadOrderIdentityContext() {
  if (!_EMBED_CTX || _PREVIEW_MODE || !_EMBED_CTX.app) return null;
  if (_identityContextPromise) return _identityContextPromise;
  _identityContextPromise = (async () => {
    // 결정 398: 끊김·무응답·HTML 502 도 시간 제한 + 쉬운 한국어로(맨 fetch 는 'Failed to fetch'·무한 대기를 남겼다).
    const { response, data, error } = await _ofPostJson("/api/reviewer/order-identity-context", _reviewerIdentityRequestBody());
    if (error) throw new Error(error);
    if (!response.ok || !data?.ok) throw new Error(_ofFriendlyErr(data?.error, "참여 명의를 확인하지 못했습니다."));
    _activeIdentityContext = data;
    // 옛 서버(savedDelivery 없음)면 저장 목록은 숨기고 직접 입력만 된다(막다른 길 아님).
    _savedDelivery = (data.savedDelivery && typeof data.savedDelivery === "object")
      ? { ready: !!data.savedDelivery.ready, available: !!data.savedDelivery.available, max: Number(data.savedDelivery.max) || 5, labelMax: Number(data.savedDelivery.labelMax) || 0, items: Array.isArray(data.savedDelivery.items) ? data.savedDelivery.items : [] }
      : { ready: false, available: false, max: 5, labelMax: 0, items: [] };
    _recentOrders = Array.isArray(data.orderInfoSuggestions) ? data.orderInfoSuggestions : [];
    const identity = data.selectedIdentity || {};
    (_orderCardIds || []).forEach((cid) => {
      const idEl = document.getElementById(cid + "_userId");
      // ★ 결정 427 (가) — 저장된 아이디는 빈 칸만 채운다. 새로고침 전에 리뷰어가 친 값(초안)이 있으면 그 값이 이긴다
      //   (종전: 이 응답이 초안 복원(300ms 뒤)보다 먼저 오면 저장된 아이디가 먼저 들어가 「빈 칸만 채우는」 복원이 건너뛰었다).
      if (idEl && !idEl.value) idEl.value = (typeof _embedDraftValue === "function" ? _embedDraftValue(idEl.id) : "") || identity.shoppingId || "";
      if (idEl) idEl.dataset.savedValue = identity.shoppingId || "";
      const who = document.getElementById(cid + "_identityWho");
      if (who) {
        const identityName = identity.name || "선택 명의";
        const identityKind = identity.type === "sub" ? "타계정" : "본계정";
        const phoneDigits = String(identity.phone || "").replace(/[^0-9]/g, "");
        const maskedPhone = phoneDigits ? "***" + phoneDigits.slice(-4) : "";
        // 개편 1단계(시안 v18): 두 줄 — ① 현재 참여 명의 · 이름 · 본계정 ***0000 · (오른쪽) 상태  ② AI 대조 문구
        who.innerHTML = '<span class="of-identity-kicker">현재 참여 명의</span>'
          + '<strong class="of-identity-name">' + _safeText(identityName) + '</strong>'
          + '<span class="of-identity-kind">' + identityKind + (maskedPhone ? ' ' + _safeText(maskedPhone) : '') + '</span>'
          + '<span class="of-identity-flag" aria-live="polite"></span>'
          + '<span class="of-identity-help"></span>';
        who.setAttribute("aria-label", "현재 참여 명의 " + identityName + " " + identityKind);
        who.hidden = false;
        _renderIdentityHead(cid);
      }
    });
    _renderSavedOrderInfoPickers();
    _renderSavedDelivery();
    _renderAddressTools();
    return data;
  })().catch((err) => { _identityContextPromise = null; throw err; });
  return _identityContextPromise;
}

function _invalidateIdentityApproval(cid) {
  const st = _cardAiState[cid]; if (!st) return;
  // 자동/수동 확인이 끝난 뒤 사용자가 수취인·연락처·주소를 수정하면 기존 토큰은
  // 제출에 쓸 수 없지만, 같은 캡처가 이미 서버 확인을 통과했다는 증명은 재확인에 필요하다.
  // 이를 버리면 MATCH → 필드수정 상태에서 수동확인 버튼도 없는 교착상태가 된다.
  if (st.approvalToken) st.priorApprovalToken = st.approvalToken;
  st.approvalToken = "";
  const box = document.getElementById(cid + "_identityStatus");
  if (box && (st.extracted || st.priorApprovalToken)) {
    if (st.priorApprovalToken) _renderIdentityMatchState(cid, "REVIEW", ["수정한 정보로 명의를 다시 확인해주세요."], true);
    else if (st.reviewToken) _renderIdentityMatchState(cid, "REVIEW", ["수정한 정보를 직접 확인해주세요."], true);
    else if (st.matchError && st.extractToken) _renderIdentityMatchState(cid, "ERROR", ["수정한 정보를 직접 확인해주세요."], true);
    else _renderIdentityMatchState(cid, "REVIEW", ["입력 정보가 변경되었습니다. 캡처를 다시 분석해주세요."], false);
  }
}

function _clearSavedIdentitySelection(cid, field) {
  const st = _cardAiState[cid];
  if (st?.savedIdentitySelections && field) delete st.savedIdentitySelections[field];
}

// "골랐음" 기록을 비울 때 목록 칸 글자도 함께 되돌린다. 글자만 남으면 리뷰어는 골랐다고 보지만
// 서버는 선택이 없다고 409 SAVED_IDENTITY_SELECTION_REQUIRED 를 냈다(결정 207). 결정 219 부터 서버는 기록이 아니라 값으로 확인한다.
function _resetSavedIdentityPickerLabels(cid) {
  ["recipient", "phone", "address"].forEach((field) => {
    const wrap = document.getElementById(cid + "_" + field + "SavedInfo");
    const trigger = wrap?.querySelector(".of-saved-info-trigger");
    const triggerLabel = trigger?.querySelector(".of-saved-info-trigger-label");
    if (!triggerLabel || trigger.disabled) return;
    triggerLabel.textContent = "내정보에서 선택";
  });
}

function _savedIdentitySelections(cid) {
  const selected = _cardAiState[cid]?.savedIdentitySelections || {};
  return {
    recipient: String(selected.recipient || ""),
    phone: String(selected.phone || ""),
    address: String(selected.address || ""),
  };
}

function _selectShoppingIdSave(cid) {
  const selected = document.getElementById(cid + "_saveIdChk");
  if (!selected || !selected.checked) return;
  (_orderCardIds || []).forEach((otherCid) => {
    if (otherCid === cid) return;
    const other = document.getElementById(otherCid + "_saveIdChk");
    if (other) other.checked = false;
  });
}

const _SAVED_ORDER_INFO_FIELDS = Object.freeze({
  userId: { key: "shoppingId", label: "아이디", emptyLabel: "저장된 아이디 없음" },
  recipient: { key: "name", label: "수취인", emptyLabel: "저장된 수취인 없음" },
  phone: { key: "phone", label: "연락처", emptyLabel: "저장된 연락처 없음" },
  address: { key: "address", label: "배송주소", emptyLabel: "저장된 주소 없음" },
});

function _savedOrderInfoMarkup(cid, field) {
  const label = _SAVED_ORDER_INFO_FIELDS[field]?.label || "내정보";
  const menuId = cid + "_" + field + "SavedInfoMenu";
  return '<div class="of-saved-info" id="' + cid + '_' + field + 'SavedInfo" hidden>'
    + '<button type="button" class="of-saved-info-trigger" data-cid="' + cid + '" data-field="' + field + '" '
    + 'aria-label="' + label + ' 내정보에서 선택" aria-expanded="false" aria-controls="' + menuId + '">'
    + '<span class="of-saved-info-trigger-label">내정보에서 선택</span><span class="of-saved-info-chevron" aria-hidden="true">⌄</span></button>'
    + '<div class="of-saved-info-menu" id="' + menuId + '" aria-label="' + label + ' 저장 정보 목록" hidden></div>'
    + '</div>';
}

function _savedDeliveryMarkup(cid) {
  const listId = cid + "_savedDeliveryList";
  return '<section class="of-order-info-suggestions of-sd" id="' + cid + '_savedDelivery" hidden>'
    + '<button type="button" class="of-order-info-heading" onclick="_toggleSavedDelivery(\'' + cid + '\')" '
    + 'aria-expanded="true" aria-controls="' + listId + '">'
    + '<span class="of-order-info-heading-main"><i class="fas fa-thumbtack" aria-hidden="true"></i>'
    + '<strong>저장된 배송정보</strong><span class="of-order-info-count"></span></span>'
    + '<span class="of-order-info-heading-help">누르면 받는 분·연락처·주소가 함께 입력돼요</span>'
    + '<i class="fas fa-chevron-up of-order-info-chevron" aria-hidden="true"></i></button>'
    + '<div class="of-order-info-list" id="' + listId + '"></div>'
    + '<div class="of-sd-foot" id="' + cid + '_savedDeliveryFoot"></div>'
    + '</section>';
}

function _recentOrdersMarkup(cid) {
  return '<section class="of-order-info-suggestions of-sd of-sd-recent" id="' + cid + '_recentOrders" hidden>'
    + '<div class="of-sd-recent-head"><span class="of-order-info-heading-main"><i class="fas fa-clock-rotate-left" aria-hidden="true"></i>'
    + '<strong>지난 주문에서 가져오기</strong><span class="of-order-info-count"></span></span>'
    + '<span class="of-order-info-heading-help">누르면 받는 분·연락처·주소가 함께 입력돼요</span></div>'
    + '<div class="of-order-info-list" id="' + cid + '_recentOrdersList"></div>'
    + '</section>';
}

function _savedBankAccountMarkup() {
  return '<div class="of-saved-info" id="of_bankSavedInfo" hidden>'
    + '<button type="button" class="of-saved-info-trigger" aria-label="저장된 계좌 선택" '
    + 'aria-expanded="false" aria-controls="of_bankSavedInfoMenu">'
    + '<span class="of-saved-info-trigger-label">저장된 계좌에서 선택</span><span class="of-saved-info-chevron" aria-hidden="true">⌄</span></button>'
    + '<div class="of-saved-info-menu" id="of_bankSavedInfoMenu" aria-label="저장된 계좌 목록" hidden></div>'
    + '</div>';
}

function _closeSavedInfoDropdowns(exceptWrap) {
  document.querySelectorAll(".of-saved-info.is-open").forEach((wrap) => {
    if (wrap === exceptWrap) return;
    wrap.classList.remove("is-open");
    const trigger = wrap.querySelector(".of-saved-info-trigger");
    const menu = wrap.querySelector(".of-saved-info-menu");
    if (trigger) trigger.setAttribute("aria-expanded", "false");
    if (menu) menu.hidden = true;
  });
}

function _toggleSavedInfoDropdown(trigger) {
  if (!trigger || trigger.disabled) return;
  const wrap = trigger.closest(".of-saved-info");
  const menu = wrap?.querySelector(".of-saved-info-menu");
  if (!wrap || !menu) return;
  const opening = !wrap.classList.contains("is-open");
  _closeSavedInfoDropdowns(opening ? wrap : null);
  wrap.classList.toggle("is-open", opening);
  trigger.setAttribute("aria-expanded", String(opening));
  menu.hidden = !opening;
  if (opening) {
    _ofMarkCurrentOption(trigger, menu);
    _ofPlaceMenu(trigger, menu);
    menu.querySelector(".of-saved-info-option")?.focus({ preventScroll: true });
  }
}

/* 개편 1단계(시안 v17) — "내 정보에서 선택" 목록은 화면 좌우 폭(양쪽 8px)을 넘지 않게 화면 기준으로 띄운다.
 *  구매양식이 공고 화면의 틀(iframe) 안에 있으면 틀이 내용 높이만큼 늘어나 있어 틀 안 창 높이로는 "보이는 아래 공간"을
 *  알 수 없다 → 같은 출처인 부모 화면에서 틀 위치·보이는 높이를 읽어 위/아래를 정한다. 못 읽으면 아래로 연다.
 *
 * ★ 결정 399 — 「틀 안에서 지금 리뷰어에게 보이는 자리」의 **단일 출처**(옛 _pmvPlace 의 parent.innerHeight 사본 폐기).
 *   돌려주는 값 = 틀 안 화면 좌표(position:fixed 기준)의 { top, bottom, framed }.
 *   · 보이는 영역 = 부모의 visualViewport(키보드가 뜨면 줄어든다). 그 윗변을 부모 getBoundingClientRect 좌표로 옮길 때
 *     `문서 윗변(rect) + visualViewport.pageTop` 을 쓴다 — 안드로이드(rect 가 화면 틀 기준 → offsetTop 이 된다)와
 *     아이폰(rect 가 보이는 영역 기준 → 0 이 된다, 결정 393 측정 함정) 어느 쪽이든 같은 식으로 맞는다(기기 판별 없음).
 *   · 부모 화면 위에 붙어 있는 줄(머리 · 남은 시간 · 명의 탭 · 관리자 미리보기 줄)이 가리는 만큼 윗변을 내린다.
 *     줄을 못 찾으면(다른 부모 화면) 가림 0 — 종전과 같다. 보이는 높이의 절반을 넘게 내리지는 않는다.
 *   · 틀이 화면 밖이면(위·아래로 지나감) 가까운 끝에 최소 120px 자리를 준다 — "모른다"를 빈 자리로 만들지 않는다.
 *   · 틀이 아니면(직접 링크) 종전 그대로: top 0 · bottom = visualViewport 높이(없으면 innerHeight) · framed=false. */
const _OF_PARENT_TOP_BARS = "#pvBar, .hd, .holdbar, .acct-tabs";
function _ofVisibleBand() {
  let top = 0, bottom = window.innerHeight, framed = false;
  try {
    if (window.parent !== window && window.frameElement) {
      const pw = window.parent, fe = window.frameElement, pd = pw.document;
      const fr = fe.getBoundingClientRect();
      const ft = fr.top + (fe.clientTop || 0);
      const vv = pw.visualViewport;
      let visTop = 0, visBottom = pw.innerHeight;
      if (vv && Number.isFinite(vv.height) && vv.height > 0) {
        const docTop = pd.documentElement.getBoundingClientRect().top;
        const pageTop = Number.isFinite(vv.pageTop) ? vv.pageTop : ((pw.scrollY || 0) + (vv.offsetTop || 0));
        visTop = docTop + pageTop;
        if (!Number.isFinite(visTop) || Math.abs(visTop) > (pw.innerHeight || vv.height)) visTop = 0;
        visBottom = visTop + vv.height;
      }
      let cover = visTop;
      pd.querySelectorAll(_OF_PARENT_TOP_BARS).forEach((el) => {
        const r = el.getBoundingClientRect();
        if (r.height > 0 && r.bottom > visTop && r.top < visBottom) cover = Math.max(cover, r.bottom);
      });
      cover = Math.min(cover, visTop + (visBottom - visTop) / 2);
      const H = window.innerHeight, MIN = 120;
      top = Math.min(H, Math.max(0, cover - ft));
      bottom = Math.min(H, Math.max(0, visBottom - ft));
      if (bottom - top < MIN) {
        if (bottom < MIN) { top = 0; bottom = Math.min(H, MIN); }
        else top = Math.max(0, bottom - MIN);
      }
      framed = true;
    } else if (window.visualViewport) bottom = window.visualViewport.height;
  } catch (_) { top = 0; bottom = window.innerHeight; framed = false; }
  return { top, bottom, framed };
}

/* ★ 결정 399 — 틀(iframe) 안의 화면 고정 창·토스트를 「지금 보이는 자리」에 놓는다(점검 2026-11-21 M1).
 *   공고 화면의 틀은 내용 높이만큼 길어서 position:fixed 는 틀 전체 기준이다 → 가운데 정렬 창은 화면 밖(위)에,
 *   아래 붙는 토스트는 틀 맨 아래(화면 밖)에 그려졌다. 덮개(어두운 막)는 그대로 틀 전체를 덮고, **안쪽 여백**만
 *   보이는 자리 위·아래로 늘려 창이 그 사이에서 원래 정렬(가운데 · 폰 아래 붙는 창은 아래 끝)대로 놓이게 한다.
 *   창 모양(색·크기·문구)은 그대로, 위치만 바뀐다. 열려 있는 동안 부모 화면 스크롤·크기 변화(키보드)마다 다시 놓는다.
 *   ★ 틀이 아니면(직접 링크) 아무것도 하지 않는다 — 화면이 종전과 똑같다. */
function _ofFrameApply(el) {
  if (!el || !el.isConnected) return;
  const band = _ofVisibleBand();
  const H = window.innerHeight;
  if (el.getAttribute("data-of-framed") === "toast") {
    if (!band.framed) return;
    // ★ 결정 473 — 알림은 「지금 보이는 자리」의 한가운데(모든 알림 화면 한가운데 · 사용자 확정 2026-12-08). 상자 가운데를 맞춘다(CSS translate -50%).
    el.style.setProperty("top", Math.round((band.top + band.bottom) / 2) + "px", "important");
    el.style.setProperty("bottom", "auto", "important");
    return;
  }
  const card = el.firstElementChild;
  if (!band.framed) {   // 틀 밖(다른 출처 부모)을 못 읽으면 창 쪽으로 화면을 한 번 옮긴다(옛 _pmvPlace 동작)
    if (card && !el._ofScrolled) { el._ofScrolled = true; try { card.scrollIntoView({ block: "center" }); } catch (_) {} }
    return;
  }
  if (el.dataset.ofPad == null) {
    const cs = getComputedStyle(el);
    el.dataset.ofPad = (parseFloat(cs.paddingTop) || 0) + "," + (parseFloat(cs.paddingBottom) || 0);
  }
  const [pt, pb] = el.dataset.ofPad.split(",").map(Number);
  el.style.setProperty("padding-top", Math.round(band.top + pt) + "px", "important");
  el.style.setProperty("padding-bottom", Math.round(Math.max(0, H - band.bottom) + pb) + "px", "important");
  if (card) {
    card.style.setProperty("max-height", Math.max(160, Math.round(band.bottom - band.top - pt - pb)) + "px", "important");
    if (getComputedStyle(card).overflowY === "visible") card.style.overflowY = "auto";
  }
}
function _ofFrameIsOpen(el) {
  if (!el || !el.isConnected) return false;
  if (el.getAttribute("data-of-framed") === "toast") return el.childElementCount > 0;
  return getComputedStyle(el).display !== "none";
}
let _ofFrameWatching = null;
function _ofFrameReplaceAll() {
  let open = 0;
  document.querySelectorAll("[data-of-framed]").forEach((el) => { if (_ofFrameIsOpen(el)) { open++; try { _ofFrameApply(el); } catch (_) {} } });
  if (!open) _ofFrameUnwatch();
}
function _ofFrameUnwatch() {
  const w = _ofFrameWatching; if (!w) return;
  _ofFrameWatching = null;
  try { w.targets.forEach(([t, ev]) => t.removeEventListener(ev, w.fn)); } catch (_) {}
}
function _ofFrameWatch() {
  if (_ofFrameWatching || window.parent === window) return;
  let raf = 0;
  const fn = () => { if (raf) return; raf = requestAnimationFrame(() => { raf = 0; _ofFrameReplaceAll(); }); };
  const targets = [[window, "resize"]];
  try {
    const pw = window.parent;
    pw.addEventListener("scroll", fn, { passive: true }); targets.push([pw, "scroll"]);
    pw.addEventListener("resize", fn); targets.push([pw, "resize"]);
    if (pw.visualViewport) {
      pw.visualViewport.addEventListener("resize", fn); targets.push([pw.visualViewport, "resize"]);
      pw.visualViewport.addEventListener("scroll", fn); targets.push([pw.visualViewport, "scroll"]);
    }
  } catch (_) { /* 다른 출처 부모 — 틀 크기 변화만 본다 */ }
  window.addEventListener("resize", fn);
  _ofFrameWatching = { fn, targets };
}
/** 화면 고정 창(덮개 div)을 열었을 때 부른다. 틀 안이면 보이는 자리에 놓고 닫힐 때까지 따라가게 한다. 틀 밖이면 무동작. */
function _ofFramePlace(ov) {
  if (!ov || window.parent === window) return false;
  try {
    ov.setAttribute("data-of-framed", "overlay");
    _ofFrameApply(ov);
    _ofFrameWatch();
  } catch (_) { /* 위치를 못 정해도 창은 뜬다 */ }
  return true;
}
/** 토스트 상자(#toastContainer)를 토스트를 띄울 때마다 보이는 자리 아래 끝에 맞춘다. 틀 밖이면 무동작. */
function _ofFramePlaceToast(c) {
  if (!c || window.parent === window) return false;
  try {
    c.setAttribute("data-of-framed", "toast");
    _ofFrameApply(c);
    _ofFrameWatch();
  } catch (_) {}
  return true;
}
function _ofPlaceMenu(trigger, menu) {
  const vw = Math.min(document.documentElement.clientWidth || window.innerWidth, window.innerWidth);
  const width = Math.max(200, Math.min(vw - 16, 340));
  const r = trigger.getBoundingClientRect();
  menu.classList.add("is-floating");
  menu.style.width = width + "px";
  menu.style.left = Math.max(8, Math.min(r.left, vw - 8 - width)) + "px";
  menu.style.maxHeight = "";
  const band = _ofVisibleBand();
  const want = Math.min(menu.scrollHeight, 280);
  const below = band.bottom - r.bottom - 8, above = r.top - band.top - 8;
  const up = below < Math.min(want, 180) && above > below;
  const room = Math.max(120, Math.min(280, (up ? above : below) - 3));
  menu.style.maxHeight = room + "px";
  const h = Math.min(want, room);
  menu.style.top = (up ? r.top - 3 - h : r.bottom + 3) + "px";
  menu.classList.toggle("is-up", up);
}
function _ofMarkCurrentOption(trigger, menu) {
  const field = trigger.dataset.field, cid = trigger.dataset.cid;
  const el = field && cid ? document.getElementById(cid + "_" + field) : null;
  const cur = el ? String(el.value || "").replace(/[\s-]/g, "") : "";
  menu.querySelectorAll(".of-saved-info-option").forEach((o) => {
    const v = String(o.querySelector(".of-saved-info-option-help")?.textContent || "").replace(/[\s-]/g, "");
    o.classList.toggle("is-current", !!cur && v === cur);
  });
}
window.addEventListener("scroll", () => { if (document.querySelector(".of-saved-info.is-open")) _closeSavedInfoDropdowns(); }, { passive: true });
// 틀(iframe)은 내용이 바뀔 때마다 높이가 다시 맞춰져 resize 가 자주 온다 — 폭이 바뀔 때만 닫는다.
let _ofMenuVw = window.innerWidth;
window.addEventListener("resize", () => {
  if (window.innerWidth === _ofMenuVw) return;
  _ofMenuVw = window.innerWidth;
  if (document.querySelector(".of-saved-info.is-open")) _closeSavedInfoDropdowns();
});

document.addEventListener("click", (event) => {
  const trigger = event.target.closest(".of-saved-info-trigger");
  if (trigger) { _toggleSavedInfoDropdown(trigger); return; }
  if (!event.target.closest(".of-saved-info")) _closeSavedInfoDropdowns();
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  const openWrap = document.querySelector(".of-saved-info.is-open");
  const trigger = openWrap?.querySelector(".of-saved-info-trigger");
  _closeSavedInfoDropdowns();
  trigger?.focus({ preventScroll: true });
});

function _scopedSavedOrderIdentities() {
  const selected = _activeIdentityContext?.selectedIdentity || null;
  let identities = Array.isArray(_activeIdentityContext?.savedIdentities)
    ? _activeIdentityContext.savedIdentities.filter(Boolean)
    : (selected ? [selected] : []);
  if (selected?.type === "sub") {
    identities = identities.filter((item) => item.identityKey === selected.identityKey);
    if (!identities.length) identities = [selected];
  }
  // ★ 결정 475 — 본계정 「추가 배송지」는 저장된 배송정보 목록(한 곳)으로 합쳤다. 「내 정보에서 선택」에는 이 명의의 내 정보만 남는다.
  return identities;
}

function _restoreSavedInfoInputHandler(el, cid, field, locked) {
  if (!el || locked) return;
  if (field === "userId") el.oninput = () => _ofClearError(cid + "_userId");
  else if (field === "recipient") el.oninput = () => {
    _clearSavedIdentitySelection(cid, "recipient");
    _ofClearError(cid + "_recipient"); _invalidateIdentityApproval(cid);
  };
  else if (field === "phone") el.oninput = function () {
    _clearSavedIdentitySelection(cid, "phone");
    formatPhoneInput(this); _ofClearError(cid + "_phone"); _invalidateIdentityApproval(cid);
  };
  else if (field === "address") el.oninput = () => {
    _clearSavedIdentitySelection(cid, "address");
    _ofClearError(cid + "_address"); _invalidateIdentityApproval(cid);
    _syncAddressTools(cid, true);
  };
}

function _renderSavedOrderInfoPickers() {
  const identities = _scopedSavedOrderIdentities();
  (_orderCardIds || []).forEach((cid) => {
    Object.entries(_SAVED_ORDER_INFO_FIELDS).forEach(([field, spec]) => {
      const wrap = document.getElementById(cid + "_" + field + "SavedInfo");
      const trigger = wrap?.querySelector(".of-saved-info-trigger");
      const triggerLabel = trigger?.querySelector(".of-saved-info-trigger-label");
      const menu = wrap?.querySelector(".of-saved-info-menu");
      if (!wrap || !trigger || !triggerLabel || !menu) return;
      const available = identities.filter((item) => String(item?.[spec.key] || "").trim());
      menu.replaceChildren();
      if (available.length) {
        const head = document.createElement("div");
        head.className = "of-saved-info-menu-head";
        const ownerName = String(_activeIdentityContext?.selectedIdentity?.name || "").trim();
        head.textContent = spec.label + " · " + (ownerName ? ownerName + " 명의 정보" : "내정보");
        menu.appendChild(head);
      }
      available.forEach((item) => {
        const option = document.createElement("button");
        option.type = "button";
        option.className = "of-saved-info-option";
        option.dataset.cid = cid;
        option.dataset.field = field;
        option.dataset.savedIdentityKey = item.identityKey;
        // 개편 1단계(시안 v17): 두 줄 — 이름·구분 / 값(긴 주소는 줄바꿈)
        const kind = item.type === "sub" ? "타계정" : "본계정";
        const optTitle = document.createElement("span");
        optTitle.className = "of-saved-info-option-title";
        optTitle.textContent = (item.name || "저장 정보") + " · " + kind
          + (field !== "userId" && _hasIdentityMask(item[spec.key], field) ? " · 보완 필요" : "");   // 결정 475 — 별표째 저장된 값은 지우지 않고 표시
        const optHelp = document.createElement("span");
        optHelp.className = "of-saved-info-option-help";
        optHelp.textContent = field === "phone"
          ? String(item[spec.key]).replace(/^(01\d)(\d{3,4})(\d{4})$/, "$1-$2-$3") : String(item[spec.key]);
        option.append(optTitle, optHelp);
        option.setAttribute("aria-label", (item.name || "저장 정보") + " · " + kind + " — " + item[spec.key]);
        option.addEventListener("click", () => { window._applySavedOrderInfo(option); _syncMaskNotes(cid); });
        menu.appendChild(option);
      });
      triggerLabel.textContent = available.length ? "내정보에서 선택" : spec.emptyLabel;
      trigger.disabled = available.length === 0;
      wrap.classList.remove("is-open");
      trigger.setAttribute("aria-expanded", "false");
      menu.hidden = true;
      wrap.hidden = false;
      if (field === "phone") {
        const phoneEl = document.getElementById(cid + "_phone");
        if (phoneEl) {
          phoneEl.readOnly = false;
          phoneEl.classList.remove("of-participant-phone");
          phoneEl.removeAttribute("aria-readonly");
          _restoreSavedInfoInputHandler(phoneEl, cid, field, false);
        }
      }
    });
  });
  _renderSavedBankAccountPicker();
}

/* ═══ 조각 5: 배송주소 — 캡처 주소를 명의 주소로 [저장] · 저장 주소 고르기 (결정 기록 181) ═══
   ★ 명의 주소는 참여 전에 묻지 않는다. 구매양식에서 캡처로 읽은(또는 고친) 주소를 [저장]으로 그 명의에 넣는다.
     [저장]은 그 명의에 저장된 주소가 없을 때만 보이고, 서버도 빈 칸만 채운다(이미 있는 주소는 덮지 않는다).
   ★ 저장하면 명의 확인(캡처 대조)을 자동으로 다시 돌린다 — 저장 주소가 승인 증명에 묶여 있어서
     그대로 두면 제출이 "저장 정보가 변경되었습니다"로 거절된다(사용자 확정 2026-09-26 1나).
   ★ 고르는 주소 = 이 참여 명의의 저장 주소 + 이 명의로 지난 주문에 쓴 주소(최대 3개). 다른 명의 주소는 섞지 않는다(2가).
     1개면 칸 위 칩 [적용], 2개 이상이면 칸 아래 한 줄 드롭다운(펼쳐도 아래 내용을 밀어낸다 — iframe 잘림 방지). */
const _addrUi = {};
function _addrState(cid) { return _addrUi[cid] || (_addrUi[cid] = { applied: null, open: false, saving: false, saved: false, aiValue: null }); }
function _addrKey(v) { return String(v || "").replace(/[()\[\],./·]/g, " ").replace(/\s+/g, " ").trim().toLowerCase(); }
function _addrSelected() { return (_activeIdentityContext && _activeIdentityContext.selectedIdentity) || null; }

/** 이 참여 명의가 고를 수 있는 주소 — 이 명의의 내 정보에 등록된 주소 하나(가림(*) 주소는 뺀다).
 *  ★ 결정 475 — 지난 주문 주소·추가 배송지는 「저장된 배송정보」 목록(받는 분·연락처·주소 묶음) 한 곳으로 합쳤다(중복 UI 금지).
 *  다른 명의 주소는 여전히 섞지 않는다(결정 181 ④ — 저장 목록도 명의별로 나뉜다). */
function _addressChoices() {
  const sel = _addrSelected(); if (!sel) return [];
  const value = String(sel.address || "").trim();
  if (!value || _hasIdentityMask(value, "address")) return [];
  return [{ address: value, saved: true, uses: 0 }];
}
function _addressChoiceMeta(c) {
  return (c.saved ? "저장 주소" : "") + (c.saved && c.uses ? " · " : "") + (c.uses ? "주문 " + c.uses + "번 사용" : "");
}

function _addressChipMarkup(cid) {
  return `<div class="of-addr-chip" id="${cid}_addrChip" hidden></div>`;
}
function _addressToolsMarkup(cid) {
  return `<div class="of-addr-help" id="${cid}_addrHelp" hidden></div>`
    + `<div class="of-addr-pick" id="${cid}_addrPick" hidden></div>`
    + `<div class="of-addr-save" id="${cid}_addrSave" hidden>`
    + `<span class="of-addr-save-text" id="${cid}_addrSaveText"></span>`
    + `<button type="button" class="of-addr-save-btn" id="${cid}_addrSaveBtn" onclick="_saveCardAddress('${cid}')">저장</button></div>`;
}

function _renderAddressTools() { (_orderCardIds || []).forEach((cid) => _syncAddressTools(cid, false)); }

/** 주소 칸 주변(칩·드롭다운·참고 문구·[저장])을 지금 값에 맞춰 다시 그린다. fromInput = 사용자가 칸을 고쳤다. */
function _syncAddressTools(cid, fromInput) {
  const ta = document.getElementById(cid + "_address"); if (!ta) return;
  const ui = _addrState(cid);
  const sel = _addrSelected();
  const value = String(ta.value || "").trim();
  const masked = _hasIdentityMask(value, "address");
  const name = (sel && sel.name) || "이";
  const choices = sel ? _addressChoices() : [];
  const appliedIdx = choices.findIndex((c) => value && _addrKey(c.address) === _addrKey(value));
  if (fromInput) ui.open = false;

  // 저장 행 — 그 명의에 저장된 주소가 없을 때만(저장 직후엔 "저장됨"으로 남는다)
  const saveRow = document.getElementById(cid + "_addrSave");
  const showSave = !!sel && !!sel.identityKey && (ui.saved || !String(sel.address || "").trim());
  if (saveRow) {
    saveRow.hidden = !showSave;
    const txt = document.getElementById(cid + "_addrSaveText");
    const btn = document.getElementById(cid + "_addrSaveBtn");
    if (showSave && txt && btn) {
      saveRow.classList.toggle("is-done", ui.saved);
      saveRow.classList.toggle("is-off", !ui.saved && (masked || value.length < 5));
      if (ui.saved) {
        txt.textContent = (ui.savedName || name) + " 명의 주소로 저장됐어요";
        btn.innerHTML = "✓ 저장됨"; btn.disabled = true; btn.className = "of-addr-save-btn is-done";
      } else {
        txt.textContent = "이 주소를 " + name + " 명의 주소로";
        btn.innerHTML = ui.saving ? '<span class="of-addr-spin" aria-hidden="true"></span>' : "저장";
        btn.setAttribute("aria-label", ui.saving ? "저장 중" : "저장");
        btn.disabled = ui.saving || masked || value.length < 5;
        btn.className = "of-addr-save-btn" + (ui.saving ? " is-busy" : "");
      }
    }
  }

  // 참고 문구 — 배지가 아니라 일반 참고 텍스트
  const help = document.getElementById(cid + "_addrHelp");
  if (help) {
    let msg = ""; let warn = false;
    if (value && masked) { msg = "* " + _SD_MASK_MSG; warn = true; }   // 결정 475 — 가림 안내는 한 문장
    else if (ui.aiValue != null && value) msg = _addrKey(value) === _addrKey(ui.aiValue) ? "* AI 자동추출 주소 · 오탈자는 직접 수정 가능" : "* 직접 수정한 주소";
    help.textContent = msg; help.hidden = !msg; help.classList.toggle("is-warn", warn);
  }

  // 1개 = 칸 위 칩 [적용]
  const chip = document.getElementById(cid + "_addrChip");
  if (chip) {
    if (choices.length === 1) {
      const c = choices[0]; const on = appliedIdx === 0;
      const head = (on ? "✓ " : "") + name + (c.saved ? " 저장 주소" : " 지난 주문 주소") + (on ? " 적용됨" : "");
      chip.className = "of-addr-chip" + (on ? " is-on" : "");
      chip.innerHTML = '<div class="of-addr-chip-ad"><b></b><span></span></div>'
        + (on ? "" : '<button type="button" class="of-addr-chip-btn" onclick="_applyAddressChoice(\'' + cid + '\',0)">적용</button>');
      chip.querySelector("b").textContent = head;
      chip.querySelector("span").textContent = c.address;
      chip.hidden = false;
    } else { chip.hidden = true; chip.innerHTML = ""; }
  }

  // 2개 이상 = 칸 아래 한 줄 드롭다운
  const pick = document.getElementById(cid + "_addrPick");
  if (pick) {
    if (choices.length >= 2) {
      const label = appliedIdx >= 0
        ? "✓ " + name + " 주소 " + (appliedIdx + 1) + "번째 적용됨 · 바꾸기"
        : name + " 주소 " + choices.length + "개 중 선택";
      pick.className = "of-addr-pick" + (ui.open ? " is-open" : "");
      pick.innerHTML = '<button type="button" class="of-addr-pick-btn" aria-haspopup="listbox" aria-expanded="' + (ui.open ? "true" : "false")
        + '" onclick="_toggleAddressPick(\'' + cid + '\')"><span class="of-addr-pick-pin" aria-hidden="true">📍</span><span class="of-addr-pick-label"></span><span class="of-addr-pick-car" aria-hidden="true">▾</span></button>'
        + (ui.open ? '<div class="of-addr-pick-menu" role="listbox"></div>' : "");
      pick.querySelector(".of-addr-pick-label").textContent = label;
      const menu = pick.querySelector(".of-addr-pick-menu");
      if (menu) choices.forEach((c, i) => {
        const opt = document.createElement("button");
        opt.type = "button"; opt.className = "of-addr-pick-opt" + (i === appliedIdx ? " is-on" : "");
        opt.setAttribute("role", "option"); opt.setAttribute("aria-selected", i === appliedIdx ? "true" : "false");
        const ad = document.createElement("span"); ad.className = "of-addr-pick-ad"; ad.textContent = c.address;
        const meta = document.createElement("small"); meta.textContent = _addressChoiceMeta(c); ad.appendChild(meta);
        const ck = document.createElement("span"); ck.className = "of-addr-pick-ck"; ck.setAttribute("aria-hidden", "true"); ck.textContent = i === appliedIdx ? "✓" : "";
        opt.appendChild(ad); opt.appendChild(ck);
        opt.addEventListener("click", () => window._applyAddressChoice(cid, i));
        menu.appendChild(opt);
      });
      pick.hidden = false;
    } else { pick.hidden = true; pick.innerHTML = ""; ui.open = false; }
  }
}

window._toggleAddressPick = function (cid) {
  const ui = _addrState(cid); ui.open = !ui.open;
  Object.keys(_addrUi).forEach((k) => { if (k !== cid) _addrUi[k].open = false; });
  _syncAddressTools(cid, false);
};
document.addEventListener("click", (e) => {
  // ★ 드롭다운 버튼을 누르면 그 자리에서 다시 그려 원래 버튼은 문서에서 떨어져 나간다 — 떨어진 버튼을
  //   "바깥 클릭"으로 보면 열자마자 닫힌다(테스트 서버 실측 2026-09-26). 문서에 붙어 있는 대상만 판단한다.
  if (!e.target || !e.target.isConnected) return;
  if (e.target.closest && e.target.closest(".of-addr-pick")) return;
  Object.keys(_addrUi).forEach((cid) => { if (_addrUi[cid].open) { _addrUi[cid].open = false; _syncAddressTools(cid, false); } });
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  Object.keys(_addrUi).forEach((cid) => { if (_addrUi[cid].open) { _addrUi[cid].open = false; _syncAddressTools(cid, false); } });
});

/** 칩·드롭다운에서 주소를 골라 칸에 채운다. 저장 주소를 고른 경우만 "명의 저장정보 선택"으로 기록한다. */
window._applyAddressChoice = function (cid, idx) {
  const c = _addressChoices()[idx];
  const ta = document.getElementById(cid + "_address");
  const sel = _addrSelected();
  if (!c || !ta || !sel) return;
  ta.value = c.address;
  ta.classList.remove("ai-filled", "ai-filled-asterisk", "ai-locked");
  ta.style.paddingRight = "";
  ta.parentElement?.querySelector(".ai-lock-badge")?.remove();
  const st = _cardAiState[cid];
  if (st) {
    st.savedIdentitySelections = st.savedIdentitySelections || {};
    if (c.saved) st.savedIdentitySelections.address = sel.identityKey;
    else delete st.savedIdentitySelections.address;
  }
  const ui = _addrState(cid); ui.open = false; ui.aiValue = null;
  _ofClearError(cid + "_address");
  _invalidateIdentityApproval(cid);
  _syncAddressTools(cid, false);
  _embedSaveForm();
  _syncSubmissionIdentityAction();
};

/** [저장] — 그 칸의 주소를 이 참여 명의 주소로 저장(빈 칸만) → 명의 확인을 다시 돌린다. */
window._saveCardAddress = async function (cid) {
  const ui = _addrState(cid);
  const sel = _addrSelected();
  const ta = document.getElementById(cid + "_address");
  if (ui.saving || ui.saved || !sel || !sel.identityKey || !ta) return;
  const value = String(ta.value || "").replace(/\s+/g, " ").trim();
  if (value.length < 5 || _hasIdentityMask(value, "address")) { showToast("배송 주소를 확인해주세요", "error"); return; }
  ui.saving = true; _syncAddressTools(cid, false);
  try {
    const res = await fetch(API_BASE_URL + "/api/reviewer/profile/identities/" + encodeURIComponent(sel.identityKey) + "/address", {
      method: "PATCH", headers: { "Content-Type": "application/json", ..._getAuthHeaders() },
      body: JSON.stringify({ address: value }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data || !data.ok) throw new Error((data && data.error) || "주소를 저장하지 못했어요. 다시 눌러주세요.");
    const stored = String(data.address || value).trim();
    sel.address = stored;
    (_activeIdentityContext?.savedIdentities || []).forEach((x) => { if (x && x.identityKey === sel.identityKey) x.address = stored; });
    ui.saving = false; ui.saved = true; ui.savedName = sel.name || "";
    _syncAddressTools(cid, false);
    if (data.filled === false) showToast("이미 저장된 주소가 있어요");
  } catch (err) {
    ui.saving = false; _syncAddressTools(cid, false);
    showToast(_rvFail("주소를 저장하지 못했어요", err, "다시 눌러주세요."), "error");
    return;
  }
  await _recheckCardIdentity(cid);
};

/**
 * 명의 저장 정보가 바뀐 뒤 명의 확인을 다시 돌린다(같은 캡처 · 같은 추출 증명 — AI 재추출 없음).
 * ★ 사용자가 고친 주소는 지킨다 — 다시 맞춰 보는 과정이 칸을 캡처 값으로 되돌리면 되살리고, 고친 값 확인 단계로 넘긴다.
 * ★ 캡처가 아직 없으면 명의 정보만 새로 받는다(확인할 것이 없다).
 */
async function _recheckCardIdentity(cid) {
  _identityContextPromise = null;
  try { await _loadOrderIdentityContext(); } catch (_) { /* 아래 대조가 다시 시도한다 */ }
  const st = _cardAiState[cid];
  if (!st || !st.extractToken || !st.proofExtracted) { _syncSubmissionIdentityAction(); return; }
  const ta = document.getElementById(cid + "_address");
  const typed = ta ? ta.value : "";
  const requestId = st.analysisRequestId;
  st.extracted = { ...st.proofExtracted };
  st.approvalToken = ""; st.priorApprovalToken = ""; st.reviewToken = ""; st.matchError = false;
  st.identityBusy = true;
  _renderIdentityMatchState(cid, "REVIEW", ["저장한 정보로 명의를 다시 확인하고 있어요."], false);
  try { await _matchCardIdentity(cid, requestId); }
  finally { if (st.analysisRequestId === requestId) st.identityBusy = false; }
  if (st.analysisRequestId !== requestId) return;
  if (ta && _addrKey(ta.value) !== _addrKey(typed)) {
    ta.value = typed;
    _invalidateIdentityApproval(cid);
  }
  _syncAddressTools(cid, false);
  _renderIdentityMatchState(cid, st.identityStatus || "ERROR", st.identityReasons || [], !!st.identityCanManual);
}

function _renderSavedBankAccountPicker() {
  const wrap = document.getElementById("of_bankSavedInfo");
  const trigger = wrap?.querySelector(".of-saved-info-trigger");
  const triggerLabel = trigger?.querySelector(".of-saved-info-trigger-label");
  const menu = wrap?.querySelector(".of-saved-info-menu");
  if (!wrap || !trigger || !triggerLabel || !menu) return;
  const available = _scopedSavedOrderIdentities().filter((item) =>
    [item?.bankName, item?.bankAccount, item?.accountHolder]
      .every((value) => String(value || "").trim()));
  menu.replaceChildren();
  available.forEach((item) => {
    const option = document.createElement("button");
    option.type = "button";
    option.className = "of-saved-info-option of-saved-bank-option";
    option.dataset.savedIdentityKey = item.identityKey;
    const title = document.createElement("span");
    title.className = "of-saved-info-option-title";
    title.textContent = [item.accountHolder || item.name, item.bankName, item.bankAccount].join(" · ");
    const help = document.createElement("span");
    help.className = "of-saved-info-option-help";
    help.textContent = "은행·계좌·예금주를 한 번에 적용";
    option.append(title, help);
    option.addEventListener("click", () => window._applySavedBankAccount(option));
    menu.appendChild(option);
  });
  triggerLabel.textContent = available.length ? "저장된 계좌에서 선택" : "저장된 계좌 없음";
  trigger.disabled = available.length === 0;
  wrap.classList.remove("is-open");
  trigger.setAttribute("aria-expanded", "false");
  menu.hidden = true;
  wrap.hidden = false;
}

window._applySavedBankAccount = function (option) {
  const identityKey = option?.dataset?.savedIdentityKey;
  if (!identityKey) return;
  const identity = _scopedSavedOrderIdentities().find((item) => item.identityKey === identityKey);
  if (!identity) return;
  const fields = [
    ["of_bank", identity.bankName],
    ["of_account", identity.bankAccount],
    ["of_depositor", identity.accountHolder],
  ];
  if (fields.some(([id, value]) => !document.getElementById(id) || !String(value || "").trim())) {
    return;
  }
  fields.forEach(([id, value]) => {
    const input = document.getElementById(id);
    input.value = String(value).trim();
    input.classList.remove("ai-filled", "ai-filled-asterisk", "ai-locked");
    _ofClearError(id);
  });
  (_orderCardIds || []).slice(1).forEach((cid) => {
    if (document.getElementById(cid + "_sameChk")?.checked) _syncSharedInfoToCard(cid);
  });
  const wrap = option.closest(".of-saved-info");
  const triggerLabel = wrap?.querySelector(".of-saved-info-trigger-label");
  if (triggerLabel) triggerLabel.textContent = [identity.accountHolder || identity.name, identity.bankName, identity.bankAccount].join(" · ");
  _closeSavedInfoDropdowns();
  _embedSaveForm();
  showToast((identity.accountHolder || identity.name || "선택한") + "님의 계좌 정보를 적용했습니다.", "success");
};

/** 칸 값이 저장값과 정규화 후 같은가 — 서버 manualConfirm 의 비교(phone8 · normAddress)와 같은 기준. */
function _sameSavedIdentityValue(field, current, saved) {
  const a = String(current || "").trim();
  const b = String(saved || "").trim();
  if (!a || !b || _hasIdentityMask(a, field)) return false;
  if (field === "phone") {
    const d8 = (v) => { const d = v.replace(/\D/g, ""); return d.length >= 8 ? d.slice(-8) : d; };
    return d8(a).length === 8 && d8(a) === d8(b);
  }
  if (field === "address") return _addrKey(a) === _addrKey(b);
  return false;
}

window._applySavedOrderInfo = function (option) {
  const cid = option?.dataset?.cid;
  const field = option?.dataset?.field;
  const identityKey = option?.dataset?.savedIdentityKey;
  const spec = _SAVED_ORDER_INFO_FIELDS[field];
  if (!cid || !spec || !identityKey) return;
  const selected = _activeIdentityContext?.selectedIdentity || null;
  let identity = _scopedSavedOrderIdentities().find((item) => item.identityKey === identityKey);
  const input = document.getElementById(cid + "_" + field);
  const value = String(identity?.[spec.key] || "").trim();
  if (!input || !value) return;

  const appliedFields = [];
  const applyIdentityField = (targetField, targetValue) => {
    const target = document.getElementById(cid + "_" + targetField);
    const cleanValue = String(targetValue || "").trim();
    if (!target || !cleanValue) return;
    target.value = cleanValue;
    if (targetField === "phone") formatPhoneInput(target);
    target.classList.remove("ai-filled", "ai-filled-asterisk", "ai-locked", "of-participant-phone");
    target.readOnly = false;
    target.removeAttribute("tabindex");
    target.removeAttribute("aria-readonly");
    target.style.paddingRight = "";
    target.parentElement?.querySelector(".ai-lock-badge")?.remove();
    _restoreSavedInfoInputHandler(target, cid, targetField, false);
    _ofClearError(cid + "_" + targetField);
    appliedFields.push(targetField);
  };
  applyIdentityField(field, value);
  // 쿠팡은 연락처·주소도 가려서 보여준다. 수취인 저장정보를 선택하면 같은 명의의
  // 가림/빈 연락처와 주소만 함께 보완하고, 사용자가 이미 적은 완전한 배송정보는 건드리지 않는다.
  if (field === "recipient") {
    for (const [relatedField, key] of [["phone", "phone"], ["address", "address"]]) {
      const related = document.getElementById(cid + "_" + relatedField);
      if (related && (!String(related.value || "").trim() || _hasIdentityMask(related.value, relatedField))) {
        applyIdentityField(relatedField, identity?.[key]);
      } else if (related && _sameSavedIdentityValue(relatedField, related.value, identity?.[key])) {
        // 이미 같은 명의 저장값과 똑같이 적혀 있으면 값은 그대로 두고 "골랐음"만 함께 기록한다.
        appliedFields.push(relatedField);
      }
    }
  }
  if (["recipient", "phone", "address"].includes(field)) {
    _invalidateIdentityApproval(cid);
    const st = _cardAiState[cid];
    if (st) {
      st.savedIdentitySelections = st.savedIdentitySelections || {};
      appliedFields.forEach((appliedField) => { st.savedIdentitySelections[appliedField] = identity.identityKey; });
    }
  }
  if (field === "userId" && selected && identity.identityKey !== selected.identityKey) {
    const saveChk = document.getElementById(cid + "_saveIdChk");
    if (saveChk) saveChk.checked = false;
  }
  const wrap = option.closest(".of-saved-info");
  const triggerLabel = wrap?.querySelector(".of-saved-info-trigger-label");
  if (triggerLabel) triggerLabel.textContent = option.textContent;
  _closeSavedInfoDropdowns();
  if (appliedFields.includes("address")) { _addrState(cid).aiValue = null; _syncAddressTools(cid, false); }
  _embedSaveForm();
  _syncSubmissionIdentityAction();
  showToast((identity.name || "선택한") + "님의 " + (appliedFields.length > 1
    ? "수취인과 가림 처리된 연락처·배송주소를 적용했습니다."
    : spec.label + "를 적용했습니다."), "success");
};

/* ═══ 저장된 배송정보 (결정 475 · 사용자 확정 2026-12-08) ═══
   「받는 분 · 연락처 · 주소」 한 묶음을 이 명의(리뷰어 계정)에 서버로 최대 5개 저장해 두고, 구매양식 안에서 바로 고르기·고치기·지우기 한다.
   ★ 옛 「자주 쓰는 주문정보」(지난 주문에서 계산한 3개 · 숨기기는 이 기기 localStorage)와 「추가 배송지」 고르기·주소 후보를 이것 하나로 합쳤다(중복 UI 금지).
   ★ 줄을 누르면 세 칸을 채울 뿐 — 자동으로 덮어쓰지 않는다. 가림(*)이 남은 줄은 「보완 필요」 + 누르면 별표 칸이 빨갛게 되고 채워야 제출된다.
   ★ 이름은 이 목록으로 바뀌지 않는다 — 리뷰어 본인 이름(명의)은 내 정보에서만(결정 174·221). 여기 「받는 분」은 배송받는 분이다. */
const _SD_MASK_MSG = (typeof MaskedText !== "undefined" && MaskedText.MESSAGE) || "가려진(*) 글자를 실제 정보로 채워 주세요";
const _sdUi = {};
function _sdState(cid) { return _sdUi[cid] || (_sdUi[cid] = { editId: null, delId: null, busy: false, declined: {}, saved: {}, draft: null }); }
function _sdIdentityKey() { return String(_activeIdentityContext?.selectedIdentity?.identityKey || ""); }
function _sdMaskedFields(v) {
  return (typeof MaskedText !== "undefined") ? MaskedText.maskedFields(v) : [];
}
function _sdPhoneShown(p) { return typeof fmtPhone === "function" ? fmtPhone(p || "") : String(p || ""); }
function _sdKey(v) {
  return [String(v.recipient || "").replace(/\s+/g, "").toLowerCase(), String(v.phone || "").replace(/\D/g, ""), _addrKey(v.address)].join("|");
}
/** 칸 값 → 저장 후보. 가림·빈칸·길이가 안 맞으면 { problem: "mask" | "empty" | "invalid", field } */
function _sdValidate(v) {
  const rec = String(v.recipient || "").trim(), ph = String(v.phone || "").trim(), ad = String(v.address || "").trim();
  const masked = _sdMaskedFields({ recipient: rec, phone: ph, address: ad });
  if (masked.length) return { problem: "mask", field: masked[0], message: _SD_MASK_MSG };
  if (!rec) return { problem: "empty", field: "recipient", message: "받는 분을 적어 주세요." };
  const d = ph.replace(/\D/g, "");
  if (d.length < 9 || d.length > 12) return { problem: "invalid", field: "phone", message: "연락처를 확인해 주세요." };
  if (ad.length < 5 || ad.length > 300) return { problem: "invalid", field: "address", message: "배송 주소를 확인해 주세요 (5~300자)." };
  const value = { recipient: rec, phone: d, address: ad };
  // 별명(결정 480) — 별명 칸이 있을 때만 보낸다(칸이 없으면 서버가 있던 별명을 그대로 둔다 · 빈 글자 = 지우기)
  if (v.label !== undefined && _savedDelivery.labelMax > 0) {
    const lb = String(v.label || "").replace(/\s+/g, " ").trim();
    if (Array.from(lb).length > _savedDelivery.labelMax) return { problem: "invalid", field: "label", message: "별명은 " + _savedDelivery.labelMax + "자까지 적을 수 있어요." };
    value.label = lb;
  }
  return { problem: "", value };
}
function _toggleSavedDelivery(cid) {
  const wrap = document.getElementById(cid + "_savedDelivery");
  const heading = wrap?.querySelector(".of-order-info-heading");
  const list = wrap?.querySelector(".of-order-info-list");
  if (!wrap || !heading || !list) return;
  const willOpen = list.hidden;
  list.hidden = !willOpen;
  const foot = document.getElementById(cid + "_savedDeliveryFoot"); if (foot) foot.hidden = !willOpen;
  wrap.classList.toggle("is-collapsed", !willOpen);
  heading.setAttribute("aria-expanded", String(willOpen));
}
function _sdButton(text, cls, onClick, label) {
  const b = document.createElement("button");
  b.type = "button"; b.className = "of-sd-btn" + (cls ? " " + cls : ""); b.textContent = text;
  if (label) b.setAttribute("aria-label", label);
  b.addEventListener("click", onClick);
  return b;
}
function _sdRowEl(cid, item) {
  const st = _sdState(cid);
  if (st.editId === item.id) return _sdEditEl(cid, item);
  const row = document.createElement("div");
  row.className = "of-order-info-row of-sd-row" + (Array.isArray(item.needsFix) && item.needsFix.length ? " is-need-fix" : "");
  row.dataset.sdId = item.id;
  const apply = document.createElement("button");
  apply.type = "button"; apply.className = "of-order-info-apply";
  apply.setAttribute("aria-label", (item.label ? item.label + " · " : "") + (item.recipient || "저장된") + " 배송정보 입력");
  const top = document.createElement("span"); top.className = "of-order-info-top";
  if (item.label) {   // 결정 480 — 줄 맨 앞 별명 이름표(한 가지 색 · 글자만 진하게)
    const lb = document.createElement("span"); lb.className = "of-sd-label"; lb.textContent = item.label; top.appendChild(lb);
  }
  const rec = document.createElement("strong"); rec.textContent = item.recipient || "받는 분 없음";
  const ph = document.createElement("span"); ph.textContent = item.phone ? _sdPhoneShown(item.phone) : "연락처 없음";
  top.append(rec, ph);
  if (Array.isArray(item.needsFix) && item.needsFix.length) {
    const fix = document.createElement("span"); fix.className = "of-sd-fix"; fix.textContent = "보완 필요"; top.appendChild(fix);
  }
  const addr = document.createElement("span"); addr.className = "of-order-info-address"; addr.textContent = item.address || "";
  apply.append(top, addr);
  apply.addEventListener("click", () => _sdApply(cid, item.id));
  const actions = document.createElement("div"); actions.className = "of-sd-actions";
  if (st.delId === item.id) {
    const ask = document.createElement("span"); ask.className = "of-sd-ask"; ask.textContent = "지울까요?";
    actions.append(ask,
      _sdButton("지우기", "is-del", () => _sdRemove(cid, item.id), (item.recipient || "") + " 배송정보 지우기 확인"),
      _sdButton("취소", "", () => { st.delId = null; _renderSavedDelivery(cid); }));
  } else {
    actions.append(
      _sdButton("고치기", "", () => { st.editId = item.id; st.delId = null; _renderSavedDelivery(cid); _sdFocusEdit(cid); }, (item.recipient || "") + " 배송정보 고치기"),
      _sdButton("지우기", "is-del", () => { st.delId = item.id; st.editId = null; _renderSavedDelivery(cid); }, (item.recipient || "") + " 배송정보 지우기"));
  }
  row.append(apply, actions);
  return row;
}
function _sdEditEl(cid, item) {
  const box = document.createElement("div");
  box.className = "of-sd-edit"; box.dataset.sdId = item.id;
  const dr = (_sdState(cid).draft && _sdState(cid).draft.id === item.id) ? _sdState(cid).draft : null;   // 다시 그려도 치던 글자는 그대로
  const mk = (field, label, tag, value, extra) => {
    const wrap = document.createElement("label"); wrap.className = "of-sd-edit-field";
    const cap = document.createElement("span"); cap.className = "of-sd-edit-label"; cap.textContent = label;
    const el = document.createElement(tag);
    el.className = "of-input of-sd-input"; el.dataset.sdField = field; el.value = value || "";
    if (tag === "input") el.type = extra.type;
    if (extra.inputmode) el.setAttribute("inputmode", extra.inputmode);
    if (extra.rows) el.rows = extra.rows;
    if (extra.maxLength) el.maxLength = extra.maxLength;
    if (extra.placeholder) el.placeholder = extra.placeholder;
    el.setAttribute("autocomplete", "off");
    el.addEventListener("input", () => { box.querySelector(".of-sd-edit-msg").textContent = ""; _sdMarkEdit(box); });
    el.addEventListener("focus", () => { try { _ofReveal(el); if (window.parent !== window) window.parent.postMessage({ type: "purchase-field-focus", top: el.getBoundingClientRect().top + window.scrollY }, location.origin); } catch (_) { /* noop */ } });
    wrap.append(cap, el);
    return wrap;
  };
  // 별명(결정 480) — 서버가 상한(labelMax)을 알려 줄 때만 칸을 보인다(옛 서버면 저장이 안 되므로 칸을 숨김)
  if (_savedDelivery.labelMax > 0) box.append(mk("label", "별명 (선택)", "input", dr ? dr.label : item.label, { type: "text", maxLength: _savedDelivery.labelMax, placeholder: "예: 집, 회사, 부모님댁" }));
  box.append(
    mk("recipient", "받는 분", "input", dr ? dr.recipient : item.recipient, { type: "text" }),
    mk("phone", "연락처", "input", dr ? dr.phone : (item.phone ? _sdPhoneShown(item.phone) : ""), { type: "tel", inputmode: "tel" }),
    mk("address", "주소", "textarea", dr ? dr.address : item.address, { rows: 2 }));
  const msg = document.createElement("div"); msg.className = "of-sd-edit-msg"; msg.setAttribute("role", "alert"); box.appendChild(msg);
  const btns = document.createElement("div"); btns.className = "of-sd-edit-btns";
  btns.append(
    _sdButton("저장", "is-primary", () => _sdSaveEdit(cid, item.id, box)),
    _sdButton("취소", "", () => { _sdState(cid).editId = null; _renderSavedDelivery(cid); }));
  box.appendChild(btns);
  _sdMarkEdit(box);
  if (Array.isArray(item.needsFix) && item.needsFix.length) msg.textContent = _SD_MASK_MSG;
  return box;
}
/** 고치기 칸 — 가림(*)이 남은 칸을 빨갛게. */
function _sdMarkEdit(box) {
  const get = (f) => box.querySelector('[data-sd-field="' + f + '"]');
  const masked = _sdMaskedFields({ recipient: get("recipient")?.value, phone: get("phone")?.value, address: get("address")?.value });
  ["recipient", "phone", "address"].forEach((f) => get(f)?.classList.toggle("is-mask-need", masked.includes(f)));
}
function _sdFocusEdit(cid) {
  const el = document.querySelector("#" + cid + "_savedDeliveryList .of-sd-edit [data-sd-field]");
  if (!el) return;
  const masked = document.querySelector("#" + cid + "_savedDeliveryList .of-sd-edit .is-mask-need");
  const target = masked || el;
  try { target.focus({ preventScroll: true }); _ofReveal(target).scrollIntoView({ behavior: "smooth", block: "center" }); } catch (_) { /* noop */ }
}
function _sdSetBusy(cid, busy) { _sdState(cid).busy = busy; document.querySelectorAll("#" + cid + "_savedDelivery .of-sd-btn").forEach((b) => { b.disabled = busy; }); }

/** 목록 다시 그리기 — 서버 목록(_savedDelivery.items)이 유일한 출처. 표 준비 전·저장 자리 없음이면 숨긴다(직접 입력은 그대로). */
/** 고치기 칸에서 치던 글자를 상태에 적어 둔다 — 다시 그려도 사라지지 않게(Codex P2: 다른 카드의 조작이 이 카드의 초안을 지우면 안 된다). */
function _sdCaptureDraft(cid) {
  const st = _sdState(cid);
  const box = document.querySelector("#" + cid + "_savedDeliveryList .of-sd-edit");
  if (!st.editId || !box || box.dataset.sdId !== st.editId) { st.draft = null; return; }
  const get = (f) => box.querySelector('[data-sd-field="' + f + '"]')?.value || "";
  st.draft = { id: st.editId, label: get("label"), recipient: get("recipient"), phone: get("phone"), address: get("address") };
}
/** 목록 다시 그리기 — onlyCid 가 있으면 그 카드만(편집기 열기·지우기 확인·저장 묻기 같은 한 카드의 상태 변화), 없으면 모든 카드(목록 자체가 바뀜 — 열려 있는 편집기의 초안은 보존). */
function _renderSavedDelivery(onlyCid) {
  (onlyCid ? [onlyCid] : (_orderCardIds || [])).forEach((cid) => {
    const wrap = document.getElementById(cid + "_savedDelivery");
    const list = document.getElementById(cid + "_savedDeliveryList");
    const foot = document.getElementById(cid + "_savedDeliveryFoot");
    const count = wrap?.querySelector(".of-order-info-count");
    if (!wrap || !list || !foot || !count) return;
    const sd = _savedDelivery;
    _sdCaptureDraft(cid);
    { const st0 = _sdState(cid);   // 목록에서 사라진 줄의 편집기·지우기 확인은 접는다
      if (st0.editId && !sd.items.some((x) => x.id === st0.editId)) { st0.editId = null; st0.draft = null; }
      if (st0.delId && !sd.items.some((x) => x.id === st0.delId)) st0.delId = null; }
    const show = !!(sd.ready && sd.available);
    wrap.hidden = !show;
    list.replaceChildren(); foot.replaceChildren();
    if (!show) return;
    count.textContent = sd.items.length + "/" + sd.max;
    if (!sd.items.length) {
      const empty = document.createElement("div"); empty.className = "of-sd-empty";
      empty.textContent = "아직 저장된 배송정보가 없어요. 아래 버튼으로 지금 입력한 정보를 저장해 두면 다음에 눌러서 바로 쓸 수 있어요.";
      list.appendChild(empty);
    }
    sd.items.forEach((item) => list.appendChild(_sdRowEl(cid, item)));
    const st = _sdState(cid);
    if (sd.items.length >= sd.max) {
      const full = document.createElement("div"); full.className = "of-sd-full";
      full.textContent = "저장은 " + sd.max + "개까지예요. 줄 하나를 지우면 새로 저장할 수 있어요.";
      foot.appendChild(full);
    } else {
      foot.appendChild(_sdButton("＋ 지금 입력한 정보 저장", "of-sd-add", () => _sdSaveCurrent(cid)));
    }
    const ask = _sdCandidate(cid);
    if (ask) {
      const prompt = document.createElement("div"); prompt.className = "of-sd-prompt"; prompt.dataset.sdAsk = ask.key;
      const t = document.createElement("span"); t.className = "of-sd-prompt-text"; t.textContent = "이 정보로 새로 저장할까요?";
      prompt.append(t,
        _sdButton("저장", "is-primary", () => _sdSaveCurrent(cid, true)),
        _sdButton("안 해요", "", () => { st.declined[ask.key] = true; _renderSavedDelivery(cid); }));
      foot.appendChild(prompt);
    }
    if (st.busy) foot.querySelectorAll(".of-sd-btn").forEach((b) => { b.disabled = true; });
  });
  _renderRecentOrders(onlyCid);   // 저장·지우기 뒤에는 겹침 제외를 다시 계산한다
}

/** 지난 주문 줄 후보 — 저장 목록과 겹치는 것(받는 분·연락처·주소 같음)과 가림(*)이 든 것은 뺀다. 서버가 이미 가림을 빼지만 안전망으로 한 번 더. 최대 3개. */
function _sdRecentItems() {
  const have = new Set((_savedDelivery.items || []).map((x) => _sdKey(x)));
  return (_recentOrders || []).filter((x) => x && x.id && String(x.recipient || "").trim() && String(x.address || "").trim()
    && !_sdMaskedFields({ recipient: x.recipient, phone: x.phone, address: x.address }).length && !have.has(_sdKey(x))).slice(0, 3);
}
/** [저장]은 저장 자리(명의 카드)가 있고 5개가 안 찼을 때만 — 차면 숨긴다. */
function _sdRecentCanSave() {
  return !!(_savedDelivery.ready && _savedDelivery.available && _savedDelivery.items.length < _savedDelivery.max);
}
function _sdRecentRowEl(cid, item) {
  const row = document.createElement("div");
  row.className = "of-order-info-row of-sd-row of-sd-recent-row";
  const apply = document.createElement("button");
  apply.type = "button"; apply.className = "of-order-info-apply";
  apply.setAttribute("aria-label", (item.recipient || "") + " 지난 주문 정보 입력");
  const top = document.createElement("span"); top.className = "of-order-info-top";
  const rec = document.createElement("strong"); rec.textContent = item.recipient || "받는 분 없음";
  const ph = document.createElement("span"); ph.textContent = item.phone ? _sdPhoneShown(item.phone) : "연락처 없음";
  const tag = document.createElement("span"); tag.className = "of-sd-recent-tag"; tag.textContent = "지난 주문";
  top.append(rec, ph, tag);
  const addr = document.createElement("span"); addr.className = "of-order-info-address"; addr.textContent = item.address || "";
  apply.append(top, addr);
  apply.addEventListener("click", () => _sdApply(cid, item.id));
  row.appendChild(apply);
  if (_sdRecentCanSave()) {
    const actions = document.createElement("div"); actions.className = "of-sd-actions";
    actions.appendChild(_sdButton("저장", "", () => _sdSaveRecent(cid, item), (item.recipient || "") + " 지난 주문 정보를 저장 목록에 저장"));
    row.appendChild(actions);
  } else { row.classList.add("of-sd-recent-nosave"); }
  return row;
}
function _renderRecentOrders(onlyCid) {
  const list = _sdRecentItems();
  (onlyCid ? [onlyCid] : (_orderCardIds || [])).forEach((cid) => {
    const wrap = document.getElementById(cid + "_recentOrders");
    const box = document.getElementById(cid + "_recentOrdersList");
    const count = wrap?.querySelector(".of-order-info-count");
    if (!wrap || !box || !count) return;
    box.replaceChildren();
    count.textContent = list.length ? list.length + "개" : "";
    wrap.hidden = list.length === 0;
    list.forEach((item) => box.appendChild(_sdRecentRowEl(cid, item)));
  });
}
async function _sdSaveRecent(cid, item) {
  const st = _sdState(cid); if (st.busy) return;
  const v = _sdValidate({ recipient: item.recipient, phone: item.phone, address: item.address });
  if (v.problem) { showToast(v.message, v.problem === "mask" ? "warning" : "error"); return; }
  _sdSetBusy(cid, true);
  const r = await _sdCall("POST", "", v.value);
  _sdSetBusy(cid, false);
  if (!r.ok) { showToast(r.error, "error"); _renderSavedDelivery(cid); return; }
  st.saved[_sdKey(v.value)] = true;
  _renderSavedDelivery();
  showToast("저장 목록에 넣었어요. 다음에도 눌러서 바로 쓸 수 있어요.", "success");
}

/** 줄을 누르면 세 칸을 채운다(자동 덮어쓰기 없음 — 누른 것만). 가림(*)이 남은 줄이면 그 칸을 빨갛게 하고 채우라고 알린다. */
function _sdApply(cid, id) {
  const item = _savedDelivery.items.find((x) => x.id === id) || _recentOrders.find((x) => x && x.id === id);
  if (!item) return;
  const pairs = [["recipient", item.recipient], ["phone", item.phone], ["address", item.address]];
  const missing = [];
  for (const [field, raw] of pairs) {
    const input = document.getElementById(cid + "_" + field);
    const value = String(raw || "").trim();
    if (!input) continue;
    if (!value) { missing.push(field); continue; }
    input.value = value;
    // 가림(*)이 든 연락처는 모양을 다듬지 않는다 — 다듬기는 숫자만 남겨 별표를 지워 「보완 필요」 표시가 사라진다.
    if (field === "phone" && !_hasIdentityMask(value, "phone")) formatPhoneInput(input);
    input.classList.remove("ai-filled", "ai-filled-asterisk", "ai-locked", "of-participant-phone");
    input.readOnly = false;
    input.removeAttribute("tabindex");
    input.removeAttribute("aria-readonly");
    input.style.paddingRight = "";
    input.parentElement?.querySelector(".ai-lock-badge")?.remove();
    _restoreSavedInfoInputHandler(input, cid, field, false);
    _ofClearError(cid + "_" + field);
    if (field === "address") _ofAutosize(input);
  }
  _clearSavedIdentitySelection(cid, "recipient"); _clearSavedIdentitySelection(cid, "phone"); _clearSavedIdentitySelection(cid, "address");
  _invalidateIdentityApproval(cid);
  _addrState(cid).aiValue = null; _syncAddressTools(cid, false);
  _syncMaskNotes(cid);
  _embedSaveForm();
  _syncSubmissionIdentityAction();
  const needFix = _sdMaskedFields({ recipient: item.recipient, phone: item.phone, address: item.address });
  if (needFix.length) {
    showToast(_SD_MASK_MSG, "warning");
    const el = document.getElementById(cid + "_" + needFix[0]);
    if (el) { try { _ofReveal(el).scrollIntoView({ behavior: "smooth", block: "center" }); el.focus({ preventScroll: true }); } catch (_) { /* noop */ } }
  } else if (missing.length) {
    showToast("연락처는 저장돼 있지 않아요. 직접 적어 주세요.", "info");
  } else {
    showToast("받는 분·연락처·주소를 함께 입력했습니다.", "success");
  }
  _sdRenderAsk(cid);
}

/** 서버 호출 한 벌 — 성공하면 서버가 돌려준 목록이 새 목록. 실패 문구는 서버 한국어 그대로. */
async function _sdCall(method, path, body) {
  const { response, data, error } = await _ofPostJson("/api/reviewer/saved-delivery" + path, Object.assign({ identityKey: _sdIdentityKey() }, body || {}), 15000, method);
  if (error) return { ok: false, error };
  if (!response.ok || !data || data.ok === false) return { ok: false, error: _ofFriendlyErr(data?.error, "저장하지 못했어요. 잠시 뒤 다시 시도해 주세요."), code: data && data.code, field: data && data.field };
  if (Array.isArray(data.items)) _savedDelivery = Object.assign({}, _savedDelivery, { items: data.items, max: Number(data.max) || _savedDelivery.max, labelMax: Number(data.labelMax) || _savedDelivery.labelMax, ready: true, available: true });
  return { ok: true, data };
}
async function _sdSaveCurrent(cid, fromPrompt) {
  const st = _sdState(cid); if (st.busy) return;
  const form = _cardIdentityForm(cid);
  const v = _sdValidate(form);
  if (v.problem) {
    showToast(v.message, v.problem === "mask" ? "warning" : "error");
    const el = document.getElementById(cid + "_" + v.field);
    if (el) { _syncMaskNotes(cid); try { _ofReveal(el).scrollIntoView({ behavior: "smooth", block: "center" }); el.focus({ preventScroll: true }); } catch (_) { /* noop */ } }
    return;
  }
  const key = _sdKey(v.value);
  if (_savedDelivery.items.some((x) => _sdKey(x) === key)) { showToast("이미 저장돼 있어요.", "info"); _renderSavedDelivery(cid); return; }
  _sdSetBusy(cid, true);
  const r = await _sdCall("POST", "", v.value);
  _sdSetBusy(cid, false);
  if (!r.ok) { showToast(r.error, "error"); _renderSavedDelivery(cid); return; }
  st.saved[key] = true;
  _renderSavedDelivery();
  showToast("저장했어요. 다음에도 눌러서 바로 쓸 수 있어요.", "success");
}
async function _sdSaveEdit(cid, id, box) {
  const st = _sdState(cid); if (st.busy) return;
  const get = (f) => box.querySelector('[data-sd-field="' + f + '"]')?.value || "";
  const labelEl = box.querySelector('[data-sd-field="label"]');
  const v = _sdValidate({ recipient: get("recipient"), phone: get("phone"), address: get("address"), label: labelEl ? labelEl.value : undefined });
  const msg = box.querySelector(".of-sd-edit-msg");
  if (v.problem) { msg.textContent = v.message; _sdMarkEdit(box); try { box.querySelector('[data-sd-field="' + v.field + '"]')?.focus({ preventScroll: true }); } catch (_) { /* noop */ } return; }
  _sdSetBusy(cid, true);
  const r = await _sdCall("PATCH", "/" + encodeURIComponent(id), v.value);
  _sdSetBusy(cid, false);
  if (!r.ok) { msg.textContent = r.error; return; }
  st.editId = null;
  _renderSavedDelivery();
  showToast("고쳐서 저장했어요.", "success");
}
async function _sdRemove(cid, id) {
  const st = _sdState(cid); if (st.busy) return;
  _sdSetBusy(cid, true);
  const r = await _sdCall("DELETE", "/" + encodeURIComponent(id), {});
  _sdSetBusy(cid, false);
  st.delId = null;
  if (!r.ok) { showToast(r.error, "error"); _renderSavedDelivery(cid); return; }
  _renderSavedDelivery();
  showToast("지웠어요.", "success");
}

/** 「이 정보로 새로 저장할까요?」 — 별표로 가려졌던 정보를 리뷰어가 실제 값으로 채웠고 저장 목록에 없을 때만, 같은 묶음에 대해 한 번만 묻는다. */
function _sdCandidate(cid) {
  if (!(_savedDelivery.ready && _savedDelivery.available) || _savedDelivery.items.length >= _savedDelivery.max) return null;
  const ai = _cardAiState[cid]?.extracted;
  if (!ai || !_sdMaskedFields({ recipient: ai.recipient, phone: ai.phone, address: ai.address }).length) return null;
  const v = _sdValidate(_cardIdentityForm(cid));
  if (v.problem) return null;
  const key = _sdKey(v.value);
  const st = _sdState(cid);
  if (st.declined[key] || st.saved[key] || _savedDelivery.items.some((x) => _sdKey(x) === key)) return null;
  return { key, value: v.value };
}
function _sdRenderAsk(cid) {
  const foot = document.getElementById(cid + "_savedDeliveryFoot");
  if (!foot) return;
  if (_sdState(cid).editId || _sdState(cid).delId || _sdState(cid).busy) return;   // 고치는 중·지우는 중에는 다시 그리지 않는다(친 글자가 사라지지 않게)
  const cur = foot.querySelector(".of-sd-prompt");
  const ask = _sdCandidate(cid);
  if ((cur && cur.dataset.sdAsk) === (ask && ask.key)) return;   // 바뀐 것 없음 — 다시 그리지 않는다(입력 중 깜박임 방지)
  _renderSavedDelivery(cid);   // 이 카드만 — 다른 카드에서 치던 고치기 초안을 건드리지 않는다
}

function _embedPost(msg) {
  if (_EMBED_CTX && window.parent !== window) {
    try { window.parent.postMessage(msg, location.origin); } catch (_) { /* noop */ }
  }
}
// 미리보기는 입력값 저장/복원 안 함(관리자 시연 입력이 리뷰어 세션 저장소에 남지 않게)
const _EMBED_FORM_KEY = (_EMBED_CTX && !_EMBED_CTX.preview && _EMBED_CTX.app) ? ("embedForm_" + _EMBED_CTX.app) : "";
/* ★ 입력값 초안은 **칸 아이디(id)** 로 저장·복원한다(결정 046 의 위치 밀림을 단건에도 적용).
 *   옛 방식(`_EMBED_FORM_KEY` = 화면 순서 배열)은 칸 순서·위치가 바뀌는 배포 순간 옛 초안을 **엉뚱한 칸**에 넣는다
 *   (예: 결제금액 값이 계좌 칸으로). 그래서 새 초안은 `_EMBED_FORM_KEY + ":id"` 에 `{아이디: 값}` 으로 둔다.
 *   - 아이디가 없는 칸·파일 칸은 저장하지 않는다(어디로 돌아갈지 모르는 값은 버린다).
 *   - 옛 위치 초안은 **화면 배치 번호 `_EMBED_FORM_LAYOUT` 이 1일 때만** 한 번 읽어 옮긴 뒤 지운다.
 *     ★★ 구매양식 칸의 순서·위치·개수를 바꾸는 변경은 이 번호를 올린다 — 그러면 옛 위치 초안은 읽지 않고 버린다. */
const _EMBED_FORM_LAYOUT = 2;   // 2 = 개편 1단계(2026-11-07): 결제금액·아이디 저장 칸을 「주문 정보」 구획 안으로 옮김
const _EMBED_FORM_ID_KEY = _EMBED_FORM_KEY ? (_EMBED_FORM_KEY + ":id") : "";
function _embedFormFields(scr) {
  return [...scr.querySelectorAll("input, select, textarea")].filter(el => el.type !== "file");
}
/** 외부 쇼핑몰(쿠팡 앱 전환 등) 복귀 시 브라우저가 iframe을 리로드해도 입력값이 살아나도록 저장/복원 */
function _embedSaveForm() {
  if (!_EMBED_CTX || !_EMBED_FORM_ID_KEY) return;
  if (new URLSearchParams(location.search).get('dual')==='1') return; // dedicated keyed input draft, never positional legacy restoration
  if (_BATCH) return;   // ★ 배치는 명의(phone8) 앵커로 따로 저장한다 — 위치 기반은 카드 수가 변하면 밀린다
  try {
    const scr = document.getElementById("screenOrderForm");
    if (!scr) return;
    const fields = {};
    _embedFormFields(scr).forEach(el => {
      if (!el.id) return;
      fields[el.id] = (el.type === "checkbox" || el.type === "radio") ? (el.checked ? "1" : "") : (el.value || "");
    });
    const draft = { layout: _EMBED_FORM_LAYOUT, fields };
    // ★ 결정 427 — 사진은 담지 않는다. 「몇 번째 주문의 몇 장째에 사진이 있었다」만(다시 열 때 안내용) · 없으면 칸 자체를 두지 않는다.
    try { const ph = typeof _ofPhMarkList === "function" ? _ofPhMarkList() : []; if (ph.length) { draft.photos = ph; draft.photosAt = Date.now(); } } catch (_) {}
    sessionStorage.setItem(_EMBED_FORM_ID_KEY, JSON.stringify(draft));
    sessionStorage.removeItem(_EMBED_FORM_KEY);   // 옛 위치 초안은 새 초안이 생기는 순간 필요 없다
  } catch (_) { /* noop */ }
}
function _embedFillField(el, v) {
  if (v === undefined || v === null || v === "" || el.value) return; // 이미 값 있으면 미덮어씀
  if (el.type === "checkbox" || el.type === "radio") { if (v === "1") el.checked = true; }
  else el.value = v;
}
function _embedRestoreForm() {
  if (!_EMBED_CTX || !_EMBED_FORM_ID_KEY) return;
  if (new URLSearchParams(location.search).get('dual')==='1') return;
  if (_BATCH) return;   // ★ 위치 복원이 배치 카드를 밀어 채우면 "남의 명의 주문"이 된다(_batchRestoreForm 이 담당)
  try {
    const scr = document.getElementById("screenOrderForm");
    if (!scr) return;
    const els = _embedFormFields(scr);
    let saved = null;
    try { saved = JSON.parse(sessionStorage.getItem(_EMBED_FORM_ID_KEY) || "null"); } catch (_) { saved = null; }
    if (saved && saved.fields && typeof saved.fields === "object") {
      els.forEach(el => {
        try { if (el.id && Object.prototype.hasOwnProperty.call(saved.fields, el.id)) _embedFillField(el, saved.fields[el.id]); }
        catch (_) { /* 개별 요소 실패가 나머지 복원을 막지 않게 */ }
      });
      return;
    }
    // 옛 위치 초안(배포 직전에 쓰던 탭): 화면 배치가 그때와 같을 때만 위치대로 옮긴다.
    const raw = sessionStorage.getItem(_EMBED_FORM_KEY);
    if (!raw) return;
    sessionStorage.removeItem(_EMBED_FORM_KEY);
    if (_EMBED_FORM_LAYOUT !== 1) return;
    const vals = JSON.parse(raw);
    if (!Array.isArray(vals) || vals.length !== els.length) return;   // 칸 개수가 다르면 위치가 어긋난 것 — 버린다
    els.forEach((el, i) => {
      try { _embedFillField(el, vals[i]); } catch (_) { /* noop */ }
    });
    _embedSaveForm();   // 옮긴 값은 바로 아이디 초안으로 남긴다
  } catch (_) { /* noop */ }
}
/** ★ 결정 427 (가) — 초안에 적힌 그 칸의 값(없으면 ""). 명의의 저장된 기본값(쇼핑몰 아이디)이 리뷰어가 친 값을 덮지 않게
 *   `_loadOrderIdentityContext` 가 빈 칸을 채우기 전에 먼저 본다. 복원(_embedRestoreForm)과 같은 조건에서만 읽는다. */
function _embedDraftValue(id) {
  if (!id || !_EMBED_CTX || !_EMBED_FORM_ID_KEY) return "";
  if (new URLSearchParams(location.search).get('dual')==='1' || _BATCH) return "";
  try {
    const saved = JSON.parse(sessionStorage.getItem(_EMBED_FORM_ID_KEY) || "null");
    const v = saved && saved.fields && typeof saved.fields === "object" ? saved.fields[id] : "";
    return typeof v === "string" ? v : "";
  } catch (_) { return ""; }
}

/* ══════════════════════════════════════════════════════════════
   ★ 결정 427 — 구매양식: 넣은 사진은 새로고침을 넘지 못한다(C안 — 사진은 휴대폰에도 서버에도 따로 보관하지 않는다)
   ────────────────────────────────────────────────────────────
   - 사진이 들어 있는 동안만 떠나기 전 브라우저 확인(beforeunload). 직접 링크 = 이 화면이 · 공고 틀 안 = 부모(공고 화면)가 묻는다
     (틀 안에서 걸면 옵션·개수를 바꿀 때·만료로 틀을 비울 때도 물어 막다른 길이 된다 — campaign.html `_framePhotosSync`).
   - 다시 열렸을 때 사진이 있었으면 「새로고침해서 넣은 사진이 지워졌어요. 1번째 주문의 구매캡처(1장째)를 다시 넣어 주세요.」를
     사진 칸 바로 위(+ 토스트 한 번)에. 다시 넣으면 그 칸은 문구에서 빠지고, 다 넣거나 제출하면 사라진다.
   - 표시: 공고 틀 = 기존 초안(embedForm_<app>:id)의 photos 칸 · 직접 링크 = orderFormPhotos_<시트>:<탭> (같은 탭 sessionStorage).
     담는 것은 「몇 번째 주문의 몇 장째」뿐 — 사진·이름·번호는 담지 않는다. 직접 링크는 이 표시만 둔다(입력값 초안은 만들지 않는다).
   - 안내를 띄울 때 횟수 기록 한 번(POST /api/reviewer/ui-event · 개인정보 0 · 기다리지 않고 실패는 삼킨다).
   - 모두 예외를 안에서 삼킨다 — 표시·기록이 막혀도 첨부·제출은 종전 그대로(fail-open). 상태는 window._ofPh (맨 위 const/let 0).
   ══════════════════════════════════════════════════════════════ */
function _ofPhState() {
  const w = typeof window !== "undefined" ? window : null;
  if (!w) return { pending: [], done: false };
  return w._ofPh || (w._ofPh = { pending: [], done: false, noticed: false });
}
/** 직접 링크 표시 칸 이름 — 그 양식(시트·탭)별. 공고 틀·관리자 미리보기는 "" (틀은 기존 초안을 쓴다). */
function _ofPhDirectKey() {
  if (_EMBED_CTX) return "";
  const c = (typeof window !== "undefined" && window._orderFormCtx) || {};
  if (!c.sheetId) return "";
  return "orderFormPhotos_" + c.sheetId + ":" + (c.tabName || "") + (c.ncMode ? ":nc" : "");
}
function _ofPhCardLabel(cid) {
  try {
    const el = document.getElementById(cid);
    const b = el && el.querySelector ? el.querySelector(".ofc-badge-num") : null;
    const s = String((b && b.textContent) || "").replace(/^[^0-9A-Za-z가-힣]+/, "").trim();
    if (/^[0-9A-Za-z가-힣 ]{1,24}$/.test(s)) return s;
  } catch (_) {}
  const i = (_orderCardIds || []).indexOf(cid);
  return (i >= 0 ? i + 1 : 1) + "번째 주문";
}
/** 지금 화면에 들어 있는 사진 — [{ c: 카드, o: "1번째 주문", s: [1, 2] }] (1 = 구매캡처 1장째 · 2 = 배송메세지 사진 2장째) */
function _ofPhNow() {
  const out = [];
  (_orderCardIds || []).forEach((cid) => {
    const st = (_cardAiState || {})[cid] || {};
    const th = document.getElementById(cid + "_imgThumb");
    const src = th ? String((typeof th.getAttribute === "function" ? th.getAttribute("src") : th.src) || "") : "";
    const s = [];
    if (st.lastBase64 || src.startsWith("data:")) s.push(1);
    if (st.img2 && st.img2.dataUrl) s.push(2);
    if (s.length) out.push({ c: cid, o: _ofPhCardLabel(cid), s });
  });
  return out;
}
/** 표시 칸에 남길 목록 = 지금 들어 있는 사진 + 지난번에 지워져 아직 다시 넣지 않은 사진. */
function _ofPhMarkList() {
  const now = _ofPhNow();
  const out = now.map((x) => ({ c: x.c, o: x.o, s: x.s.slice() }));
  (_ofPhState().pending || []).forEach((p) => {
    const cur = out.find((x) => x.c === p.c);
    if (!cur) { out.push({ c: p.c, o: p.o, s: p.s.slice() }); return; }
    p.s.forEach((n) => { if (!cur.s.includes(n)) cur.s.push(n); });
    cur.s.sort();
  });
  return out;
}
function _ofPhClean(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 10).map((x) => {
    const c = String((x && x.c) || "");
    const o = String((x && x.o) || "");
    const s = (Array.isArray(x && x.s) ? x.s : []).map(Number).filter((n, i, a) => (n === 1 || n === 2) && a.indexOf(n) === i).sort();
    return (/^[\w-]{1,24}$/.test(c) && /^[0-9A-Za-z가-힣 ]{1,24}$/.test(o) && s.length) ? { c, o, s } : null;
  }).filter(Boolean);
}
/** 지난번 표시 읽기 — 3시간 넘었거나 깨졌으면 없음. */
function _ofPhReadMark() {
  try {
    let rec = null;
    if (_EMBED_CTX) {
      if (!_EMBED_FORM_ID_KEY) return [];
      const d = JSON.parse(sessionStorage.getItem(_EMBED_FORM_ID_KEY) || "null");
      rec = d ? { at: d.photosAt, photos: d.photos } : null;
    } else {
      const k = _ofPhDirectKey(); if (!k) return [];
      rec = JSON.parse(sessionStorage.getItem(k) || "null");
    }
    if (!rec || !Array.isArray(rec.photos)) return [];
    const age = Date.now() - Number(rec.at || 0);
    if (!(age >= 0 && age < 3 * 60 * 60 * 1000)) return [];
    return _ofPhClean(rec.photos);
  } catch (_) { return []; }
}
function _ofPhSave() {
  try {
    if (_EMBED_CTX) { _embedSaveForm(); return; }   // 공고 틀 = 기존 초안에 함께(_embedSaveForm 이 photos 칸을 붙인다)
    const k = _ofPhDirectKey(); if (!k) return;
    const list = _ofPhMarkList();
    if (list.length) sessionStorage.setItem(k, JSON.stringify({ v: 1, at: Date.now(), photos: list }));
    else sessionStorage.removeItem(k);
  } catch (_) {}
}
function _ofPhNoticeText(list) {
  const parts = list.map((x) => x.o + "의 " + x.s.map((n) => (n === 2 ? "배송메세지 사진(2장째)" : "구매캡처(1장째)")).join("·"));
  return (_EMBED_CTX ? "새로고침해서 넣은 사진이 지워졌어요. " : "새로고침해서 쓴 내용과 넣은 사진이 지워졌어요. ")
    // 조사는 괄호 앞 낱말에 맞춘다 — 「…사진(2장째)을」 · 「…구매캡처(1장째)를」
    + parts.join(" · ") + (((list[list.length - 1] || {}).s || []).slice(-1)[0] === 2 ? "을" : "를") + " 다시 넣어 주세요.";
}
/** 사진 칸 바로 위 안내(남은 것이 없으면 거둔다). first = 다시 열린 직후 한 번 — 토스트 + 횟수 기록. */
function _ofPhRenderNotice(first) {
  try {
    const st = _ofPhState();
    let box = document.getElementById("ofPhotoReattachNotice");
    const list = st.done ? [] : (st.pending || []);
    if (!list.length) { if (box && box.parentNode) box.parentNode.removeChild(box); return; }
    const at = list.map((p) => document.getElementById(p.c + "_imgZone")).find(Boolean) || document.getElementById("ofOrderCardsWrap");
    if (!at || !at.parentNode) return;
    if (!box) {
      box = document.createElement("div");
      box.id = "ofPhotoReattachNotice";
      box.setAttribute("role", "status");
      box.style.cssText = "margin:0 0 8px;padding:10px 12px;border:1.5px solid #FCD34D;border-radius:10px;background:#FFFBEB;color:#92400E;font-size:.8rem;line-height:1.55;font-weight:600;text-align:left";
    }
    if (box.parentNode !== at.parentNode || box.nextSibling !== at) at.parentNode.insertBefore(box, at);
    const text = _ofPhNoticeText(list);
    box.textContent = text;
    if (first && !st.noticed) {
      st.noticed = true;
      showToast(text, "warning", 6000);
      _ofPhCount(list);
    }
  } catch (_) {}
}
/** 횟수 기록 — 안내가 뜬 사실과 사진 칸 수만(이름·번호·사진·주문번호 없음). 기다리지 않는다 · 옛 서버(404)·끊김은 조용히. */
function _ofPhCount(list) {
  try {
    if (typeof fetch !== "function" || typeof API_BASE_URL === "undefined" || !API_BASE_URL) return;
    const slots = list.reduce((n, x) => n + x.s.length, 0);
    const p = fetch(API_BASE_URL + "/api/reviewer/ui-event", {
      method: "POST", keepalive: true, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "photo_reattach_notice", screen: _EMBED_CTX ? "campaign" : "direct", slots }),
    });
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch (_) {}
}
function _ofPhOnBeforeUnload(e) {
  const st = _ofPhState();
  if (st.done || !_ofPhNow().length) return;
  try { e.preventDefault(); e.returnValue = ""; } catch (_) {}
  return "";
}
/** 떠나기 전 확인 켜기/끄기 — 공고 틀 안이면 부모에게 「사진이 바뀌었다」만 알린다(부모가 _ofHasUnsentPhotos 로 다시 센다). */
function _ofPhArm(on) {
  try {
    const w = typeof window !== "undefined" ? window : null;
    if (!w || typeof w.addEventListener !== "function") return;
    if (_EMBED_CTX && w.parent !== w) { _embedPost({ type: "embed-photos", n: on ? 1 : 0 }); return; }
    if (on && !w._ofPhUnloadOn) { w.addEventListener("beforeunload", _ofPhOnBeforeUnload); w._ofPhUnloadOn = true; }
    if (!on && w._ofPhUnloadOn) { w.removeEventListener("beforeunload", _ofPhOnBeforeUnload); w._ofPhUnloadOn = false; }
  } catch (_) {}
}
/** 사진을 넣거나 뺄 때마다(첫 장·2장째·주문 카드 삭제). removedCid = 지운 카드(그 카드의 「다시 넣어 주세요」도 거둔다). */
function _ofPhChanged(removedCid) {
  try {
    if (_PREVIEW_MODE) return;
    const st = _ofPhState();
    if (st.done) return;
    const now = _ofPhNow();
    st.pending = (st.pending || []).filter((p) => p.c !== removedCid).map((p) => {
      const cur = now.find((x) => x.c === p.c);
      return cur ? { c: p.c, o: p.o, s: p.s.filter((n) => !cur.s.includes(n)) } : p;
    }).filter((p) => p.s.length);
    _ofPhSave();
    _ofPhArm(now.length > 0);
    _ofPhRenderNotice(false);
  } catch (_) {}
}
/** 구매양식을 연 직후(카드를 그린 뒤) — 지난번 표시가 있으면 안내 · 부모가 셀 수 있게 창구를 둔다. */
function _ofPhStart() {
  try {
    if (_PREVIEW_MODE) return;
    const w = typeof window !== "undefined" ? window : null; if (!w) return;
    const st = _ofPhState();
    st.done = false; st.noticed = false;
    st.pending = _ofPhReadMark();
    w._ofHasUnsentPhotos = () => { try { return !_ofPhState().done && _ofPhNow().length > 0; } catch (_) { return false; } };
    _ofPhArm(false);
    _ofPhRenderNotice(true);
  } catch (_) {}
}
/** 제출이 서버에 들어갔다(완료 화면) — 확인·안내·표시를 모두 거둔다. */
function _ofPhSubmitted() {
  try {
    const st = _ofPhState();
    st.done = true; st.pending = [];
    _ofPhArm(false);
    _ofPhRenderNotice(false);
    const k = _ofPhDirectKey(); if (k) sessionStorage.removeItem(k);
  } catch (_) {}
}
/** ★ 061 참여형 옵션 잠금: embed에 optionKey가 오면 시트 옵션 피커 대신 "참여한 옵션" 잠금표시.
 *   서버가 제출 시 홀드의 option_key로 최종 override하므로 화면값은 표시용(조작 무의미). */
function _lockEmbedOption() {
  if (!(_EMBED_CTX && _EMBED_CTX.optionKey)) return false;
  const key = _EMBED_CTX.optionKey;
  _selectedOptKey = key;
  window._preSelectedOptKey = key;
  _setOrdererDisabled(false);
  const wrap = document.getElementById("of_option_picker_wrap");
  if (wrap) {
    wrap.style.display = "";
    wrap.innerHTML =
      '<div class="of-option-picker-title"><i class="fas fa-lock"></i> 참여한 옵션</div>' +
      '<div style="display:flex;align-items:center;gap:8px;padding:10px 12px;border:1.5px solid #3182f6;border-radius:10px;background:#e8f1fe">' +
      '<b style="flex:1;font-size:.9rem">' + _safeText(key) + '</b>' +
      '<span style="font-size:.6rem;font-weight:800;background:#3182f6;color:#fff;border-radius:6px;padding:3px 8px">고정</span></div>' +
      '<div style="font-size:.62rem;color:#9CA3AF;margin-top:6px">옵션을 바꾸려면 위 참여 화면의 [옵션 변경]을 이용하세요.</div>';
  }
  return true;
}

/* ══════════════════════════════════════════════════════════════════════════
   일괄 제출 모드 (batch) — 타계정 여러 건을 한 화면에서 한 번에 제출
   ──────────────────────────────────────────────────────────────────────────
   전부 가산적: 아래 부팅 7조건이 모두 참일 때만 켜지고, 하나라도 어긋나면 null
   = 기존 단건 동작 100% 불변(fail-closed). 서버 계약(요청 1건 = 홀드 1건)도 그대로다 —
   카드마다 자기 홀드 문맥을 실어 기존 엔드포인트로 순차 전송한다.

   ★ 이 모드가 묶는 것은 "제출"이지 "구매"가 아니다. 홀드 TTL(본계정 30분·타계정 15분)은
     그대로이므로, 만료된 홀드는 카드에서 잠기고 페이로드에서도 빠진다.
   ══════════════════════════════════════════════════════════════════════════ */
let _BATCH = null;   // { holds:[], byCid:{}, byP8:{}, byApp:{}, files:{}, small:{}, done:{} }
const _BATCH_DONE_KEY = (_EMBED_CTX && !_EMBED_CTX.preview && _EMBED_CTX.campId) ? ("camp_batch_done_" + _EMBED_CTX.campId) : "";
function _batchSaveDone(d) { try { sessionStorage.setItem(_BATCH_DONE_KEY, JSON.stringify(d)); } catch (_) { /* noop */ } }

/**
 * 다계정 참여도 application 하나씩 별도 제출한다.
 *
 * 과거 배포본이 남긴 `batch=1` URL/세션을 열어도 이 함수가 항상 null을 돌려주므로,
 * A 명의 화면에서 B·C 명의의 주문 카드가 함께 생성될 수 없다.
 */
function _batchBoot() {
  return null;
}

/** 배치 카드 장식: 명의 헤더 · 만료 카운트다운 · 프리필 · sameChk 해제 · 삭제버튼 제거 */
function _batchDecorateCard(cid, h) {
  const card = document.getElementById(cid); if (!card) return;
  // ① 헤더를 명의 이름으로 — "2번째 주문"은 배치에서 의미가 없다
  const num = card.querySelector(".ofc-badge-num");
  if (num) num.textContent = (h.isSub ? "👥 " : "⭐ ") + (h.name || ("***" + String(h.phone8).slice(-4)));
  const hdr = card.querySelector(".ofc-header");
  if (hdr && !document.getElementById(cid + "_bTtl")) {
    const s = document.createElement("span");
    s.id = cid + "_bTtl";
    s.style.cssText = "margin-left:auto;font-size:.66rem;font-weight:800;color:#6B7280";
    hdr.appendChild(s);
  }
  // ② ★ 삭제 버튼 제거 — 카드가 사라지면 홀드↔카드 매핑이 어긋나 그 명의가 조용히 누락된다
  const rm = card.querySelector(".ofc-remove-btn"); if (rm) rm.remove();
  // ③ ★ "1번과 동일" 기본 해제 — 기본 체크면 2~5번 카드의 주문자가 1번 카드 값으로 잠긴다.
  //    서버 신원게이트는 orderer 를 검증하지 않으므로 잘못된 명의가 그대로 시트에 기록된다.
  const chk = document.getElementById(cid + "_sameChk");
  if (chk && chk.checked) { chk.checked = false; try { toggleSameInfo(cid); } catch (_) { /* noop */ } }
  const row = document.getElementById(cid + "_sameChkRow");
  if (row) {
    row.childNodes.forEach(n => { if (n.nodeType === 3 && n.textContent.trim()) n.textContent = " 1번 카드의 계좌정보와 동일하게 사용"; });
  }
  /* ④ 명의 프리필(빈 칸만 — 사용자가 이미 쓴 값은 절대 덮지 않는다)
     ★★ 배치는 카드마다 **그 명의 이름**이 주문자로 간다(서버는 값이 오면 그대로 쓴다) —
        그래서 "로그인한 본인 이름으로 자동 기록됩니다" 안내를 여기서는 감춘다.
        문구를 그대로 두면 화면이 거짓을 말한다(카드 머리의 명의 표기가 사실이다). */
  document.getElementById("ofOrderCardsWrap")?.classList.add("of-orderer-batch");
  const set = (sfx, v) => { const el = document.getElementById(cid + sfx); if (el && !el.value && v) el.value = v; };
  set("_recipient", h.name); set("_orderer", h.name);
  _batchTickCard(cid, h);
}

/** 만료 카운트다운 — 임박(3분 미만) 주황, 만료면 카드 잠금 */
function _batchTickCard(cid, h) {
  const el = document.getElementById(cid + "_bTtl"); if (!el) return;
  const end = Date.parse(h.expiresAt || "");
  const tick = () => {
    if (!document.getElementById(cid)) return;              // 카드가 사라졌으면 타이머 종료
    if (!end) { el.textContent = ""; return; }
    const r = end - Date.now();
    if (r <= 0) { el.textContent = "⛔ 시간 만료"; el.style.color = "#B91C1C"; _batchMarkExpired(cid); return; }
    el.textContent = "⏳ " + String(Math.floor(r / 60000)).padStart(2, "0") + ":" + String(Math.floor(r % 60000 / 1000)).padStart(2, "0");
    el.style.color = r < 180000 ? "#C2410C" : "#6B7280";
    setTimeout(tick, 1000);
  };
  tick();
}
function _batchMarkExpired(cid) {
  const c = document.getElementById(cid); if (!c) return;
  c.style.opacity = ".55"; c.dataset.batchExpired = "1";
}
function _batchMarkDone(cid) {
  const c = document.getElementById(cid); if (!c) return;
  c.dataset.batchDone = "1"; c.style.opacity = ".6";
  c.querySelectorAll("input,select,textarea,button").forEach(el => { el.disabled = true; });
  if (!c.querySelector(".batch-done-tag")) {
    const t = document.createElement("div");
    t.className = "batch-done-tag";
    t.style.cssText = "background:#ECFDF5;border:1px solid #A7F3D0;color:#065F46;font-weight:800;font-size:.74rem;padding:6px 10px;border-radius:8px;margin:6px 0";
    t.textContent = "✅ 제출 완료 — 다시 제출되지 않아요";
    c.insertBefore(t, c.firstChild);
  }
}

/** 카드 위 일괄 캡처 드롭존 (파일선택 / 드래그 / Ctrl+V).
 *  ★ 자동배정(순서 폴백)을 하지 않는다 — 관리자 화면(manual-order)에는 표를 눈으로 대조할 사람이
 *    있지만 리뷰어 화면에는 없다. 캡처가 남의 홀드로 가면 "남의 명의로 주문 접수"이고 서버는 이를
 *    막지 않는다(신원게이트는 "내 계정 중 하나인가"만 보므로 같은 소유자의 타계정끼리는 통과).
 *  대신 ⓐ 붙는 순서를 화면에 명시하고 ⓑ AI 가 읽은 수취인이 그 카드 명의와 다르면 카드를 표시해
 *  [○○ 카드로 옮기기] / [제가 확인했어요] 중 하나를 사람이 고르게 한다. */
function _batchMountDropzone() {
  const host = document.getElementById("ofOrderCardsWrap"); if (!host || !_BATCH) return;
  if (document.getElementById("batchDropZone")) return;
  const box = document.createElement("div");
  box.id = "batchDropZone";
  box.style.cssText = "border:2px dashed #93C5FD;background:#F8FBFF;border-radius:12px;padding:14px;margin-bottom:12px;text-align:center;cursor:pointer";
  box.innerHTML = '<div style="font-weight:800;font-size:.86rem;color:#1D4ED8">📸 구매캡처를 한 번에 올리세요</div>'
    + '<div style="font-size:.72rem;color:#6B7280;margin-top:4px">고른 순서대로 <b>위 카드부터</b> 들어가요. 사람이 다르면 카드에서 알려드려요.</div>'
    + '<input type="file" id="batchFiles" accept="image/*" multiple style="display:none">';
  host.parentNode.insertBefore(box, host);
  const inp = box.querySelector("#batchFiles");
  box.onclick = () => inp.click();
  inp.onchange = () => { const fs = [...(inp.files || [])]; inp.value = ""; _batchTakeFiles(fs); };
  box.addEventListener("dragover", e => { e.preventDefault(); box.style.background = "#EFF6FF"; });
  box.addEventListener("dragleave", () => { box.style.background = "#F8FBFF"; });
  box.addEventListener("drop", e => {
    e.preventDefault(); box.style.background = "#F8FBFF";
    _batchTakeFiles([...((e.dataTransfer && e.dataTransfer.files) || [])].filter(f => f.type && f.type.startsWith("image/")));
  });
  document.addEventListener("paste", e => {
    if (!_BATCH) return;
    if (!box.isConnected || !box.offsetParent) return;   // 이 칸이 안 보이는 화면(리뷰 제출 등)의 붙여넣기는 받지 않는다 — 숨은 카드로 새지 않게
    const imgs = [...((e.clipboardData && e.clipboardData.items) || [])]
      .filter(i => i.type && i.type.startsWith("image/")).map(i => i.getAsFile()).filter(Boolean);
    if (imgs.length) { e.preventDefault(); _batchTakeFiles(imgs); }   // 이미지일 때만 가로챔(텍스트 붙여넣기 보존)
  });
}

/** ★ 순차 처리 — 무인증 이미지 API 리미터는 IP당 10/분이라 병렬로 쏘면 바로 429가 난다.
 *  429로 AI 인식이 절반만 되면 나머지는 사람이 직접 입력해야 하므로 천천히 확실하게 보낸다. */
async function _batchTakeFiles(files) {
  if (!_BATCH || !files || !files.length) return;
  const empty = _orderCardIds.filter(cid => {
    const h = _BATCH.byCid[cid] || {};
    if (_BATCH.done[h.app]) return false;
    const c = document.getElementById(cid);
    if (c && c.dataset.batchExpired === "1") return false;
    return !String(document.getElementById(cid + "_imgThumb") && document.getElementById(cid + "_imgThumb").src || "").startsWith("data:");
  });
  if (!empty.length) { showToast("모든 카드에 이미 사진이 있어요. 바꾸려면 카드에서 사진을 지우고 다시 올려주세요.", "warning"); return; }
  const n = Math.min(files.length, empty.length);
  if (files.length > empty.length) showToast(`빈 카드 ${empty.length}장에만 넣었어요. 나머지는 카드에서 직접 올려주세요.`, "warning");
  for (let i = 0; i < n; i++) {
    await _processCardImgFile(files[i], empty[i]);   // ★ 기존 단일 경로 재사용(AI 적용 경로 사본 금지)
    await new Promise(r => setTimeout(r, 250));      // 리미터 보호
  }
}

/** 추출 수취인 ≠ 그 카드의 참여 명의 → 표시 + 사람 해소 유도.
 *  ★ 서버는 이 사고를 막지 않는다(같은 소유자의 타계정끼리는 신원게이트를 통과한다). 여기가 유일한 방어선이다. */
function _batchCheckIdentity(cid) {
  if (!_BATCH) return;
  const h = _BATCH.byCid[cid];
  const ex = (_cardAiState[cid] || {}).extracted;
  const card = document.getElementById(cid);
  if (!card || !h || !ex || !ex.recipient || !h.name) return;
  const n = s => String(s || "").replace(/\s+/g, "");
  const old = document.getElementById(cid + "_bWarn"); if (old) old.remove();
  if (n(ex.recipient) === n(h.name)) { delete card.dataset.batchMismatch; return; }
  card.dataset.batchMismatch = "1";
  const other = _BATCH.holds.find(x => n(x.name) === n(ex.recipient));
  const otherCid = other ? _BATCH.byP8[other.phone8] : "";
  const w = document.createElement("div");
  w.id = cid + "_bWarn";
  w.style.cssText = "background:#FFFBEB;border:1.5px solid #FCD34D;border-radius:10px;padding:10px;margin:8px 0;font-size:.78rem;text-align:left";
  w.innerHTML = "⚠️ 이 사진의 수취인은 <b>" + _safeText(ex.recipient) + "</b> 인데, 이 카드는 <b>" + _safeText(h.name) + "</b> 님의 참여예요."
    + '<div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap;align-items:center">'
    + (otherCid ? '<button type="button" onclick="_batchSwapCapture(\'' + cid + "','" + otherCid + '\')" style="padding:6px 10px;border:1.5px solid #3182f6;background:#EFF6FF;color:#1D4ED8;border-radius:8px;font-weight:800;cursor:pointer;font-family:inherit">' + _safeText(other.name) + " 카드로 옮기기</button>" : "")
    + '<label style="display:flex;align-items:center;gap:5px;cursor:pointer"><input type="checkbox" id="' + cid + '_xnameChk" onchange="_batchClearMismatch(\'' + cid + '\')"> 제가 확인했어요(그대로 제출)</label></div>';
  card.insertBefore(w, card.firstChild);
}
function _batchClearMismatch(cid) { const c = document.getElementById(cid); if (c) delete c.dataset.batchMismatch; }

/** 사용자가 명시적으로 누를 때만 두 카드의 캡처를 교환한다(자동 재배치 아님). */
async function _batchSwapCapture(a, b) {
  if (!_BATCH) return;
  const fa = _BATCH.files[a], fb = _BATCH.files[b];
  try { removeCardImg(a); } catch (_) { /* noop */ }
  try { removeCardImg(b); } catch (_) { /* noop */ }
  const wa = document.getElementById(a + "_bWarn"); if (wa) wa.remove();
  const wb = document.getElementById(b + "_bWarn"); if (wb) wb.remove();
  _BATCH.files[a] = fb; _BATCH.files[b] = fa;
  if (fb) await _processCardImgFile(fb, a);
  if (fa) await _processCardImgFile(fa, b);
}

/** 제출 직전 최종 게이트 — 확인받지 않은 명의 불일치가 남아 있으면 제출하지 않는다. */
function _batchIdentityGuard() {
  if (!_BATCH) return true;
  const bad = _orderCardIds.filter(cid => {
    const c = document.getElementById(cid);
    if (!c || c.dataset.batchMismatch !== "1" || c.dataset.batchDone === "1") return false;
    const chk = document.getElementById(cid + "_xnameChk");
    return !(chk && chk.checked);
  });
  if (!bad.length) return true;
  showToast("사진의 수취인과 참여 명의가 달라 보이는 카드가 있어요. 카드에서 확인해주세요.", "warning");
  const el = document.getElementById(bad[0]);
  if (el) _ofReveal(el).scrollIntoView({ behavior: "smooth", block: "center" });
  return false;
}

/** 배치는 "1번과 동일"을 기본 해제하므로, 제출 직전 **빈 계좌칸만** 1번 카드에서 채운다.
 *  (타계정 리뷰비를 본인 공통계좌로 받는 정상 흐름을 보존하면서 주문자는 건드리지 않는다) */
function _batchFillEmptyBankFromFirst() {
  if (!_BATCH) return;
  const src = { _bank: "of_bank", _account: "of_account", _depositor: "of_depositor" };
  _orderCardIds.forEach((cid, idx) => {
    if (idx === 0) return;
    Object.keys(src).forEach(sfx => {
      const t = document.getElementById(cid + sfx);
      const s = document.getElementById(src[sfx]);
      if (t && s && !t.value.trim() && s.value.trim()) t.value = s.value;
    });
  });
}

/** 배치 옵션 잠금 — 카드마다 옵션이 다를 수 있다.
 *  ★ 전역 피커를 숨기는 것만으로는 부족하다: `_selectedOptKey` 가 null 이면 submitOrderForm 이
 *    제출을 통째로 차단하므로 반드시 값을 세팅해야 한다(실제 값은 카드별로 payload 에 실린다). */
function _lockEmbedOptionBatch() {
  if (!_BATCH) return false;
  const keys = _BATCH.holds.map(h => h.optionKey).filter(Boolean);
  if (!keys.length) return false;                        // 옵션 없는 공고 = 기존 동작
  _selectedOptKey = keys[0];
  window._preSelectedOptKey = keys[0];
  _setOrdererDisabled(false);
  const wrap = document.getElementById("of_option_picker_wrap");
  if (wrap) {
    wrap.style.display = "";
    wrap.innerHTML = '<div class="of-option-picker-title"><i class="fas fa-lock"></i> 참여한 옵션</div>'
      + _BATCH.holds.map(h => '<div style="display:flex;gap:8px;align-items:center;padding:7px 10px;border:1.5px solid #3182f6;border-radius:9px;background:#e8f1fe;margin-bottom:5px">'
        + '<b style="flex:1;font-size:.84rem">' + _safeText(h.name || ("***" + String(h.phone8).slice(-4))) + "</b>"
        + '<span style="font-size:.78rem">' + _safeText(h.optionKey || "-") + "</span></div>").join("")
      + '<div style="font-size:.62rem;color:#9CA3AF;margin-top:4px">옵션 변경은 위 참여 화면에서 명의별로 할 수 있어요.</div>';
  }
  return true;
}

/* ── 배치 임시저장 · 복원 ─────────────────────────────────────────────────
   ★ 앵커는 명의 phone8 이다. 기존 `_embedSaveForm` 은 **배열 인덱스 위치**로 저장·복원하는데,
     배치는 홀드 1건이 만료되면 카드 수가 줄어 위치가 통째로 밀린다 → 2번 카드 자리에 3번 명의의
     수취인·주소가 들어가고 그대로 제출되면 "남의 명의 주문"이 된다.
   ★ 텍스트와 사진을 **다른 키**에 저장한다. 한 키에 담으면 사진 용량 초과가 텍스트 저장까지 죽여
     지금 되던 복원이 회귀한다. */
const _BFORM_KEY = (_EMBED_CTX && !_EMBED_CTX.preview && _EMBED_CTX.campId) ? ("embedBatchForm_" + _EMBED_CTX.campId) : "";
const _BCAP_KEY  = (_EMBED_CTX && !_EMBED_CTX.preview && _EMBED_CTX.campId) ? ("embedBatchCap_"  + _EMBED_CTX.campId) : "";
const _BSFX = ["_orderNumber", "_userId", "_recipient", "_phone", "_address", "_price", "_memo",
               "_orderer", "_bank", "_account", "_depositor", "_incomeName", "_residentNo"];
const _BCAP_BUDGET = 2500000;   // 저장할 축소본 총량 상한(문자 수) — 넘는 분은 dropped 로 정직하게 센다

/** 저장 후 되읽어 확인 — 조용한 실패가 복원 배너를 거짓말로 만든다. */
function _ssWrite(key, obj) {
  if (!key) return false;
  let s; try { s = JSON.stringify(obj); } catch (_) { return false; }
  try { sessionStorage.setItem(key, s); } catch (_) {
    try { sessionStorage.removeItem(key); } catch (_2) { /* noop */ }
    return false;
  }
  try { return sessionStorage.getItem(key) === s; } catch (_) { return false; }
}

function _batchSaveForm() {
  if (!_BATCH || !_BFORM_KEY) return;
  const out = {};
  _BATCH.holds.forEach(h => {
    const cid = _BATCH.byP8[h.phone8]; if (!cid) return;
    const f = {};
    _BSFX.forEach(sfx => { const el = document.getElementById(cid + sfx); if (el && el.value) f[sfx] = el.value; });
    const chk = document.getElementById(cid + "_sameChk"); if (chk) f._same = chk.checked ? "1" : "";
    out[h.phone8] = f;                                   // ★ p8 앵커 — 카드 수가 변해도 밀리지 않는다
  });
  _ssWrite(_BFORM_KEY, out);
}

/** 캡처 축소본 저장(첨부 시점에 만들어 둔 것만).
 *  ★ 못 담은 장수를 **저장 시점에 함께 기록**한다 — 복원 시점에는 "원래 몇 장이었는지"를 알 수 없어
 *    배너가 "전부 되살렸어요"라고 거짓말하게 된다. */
function _batchSaveCaps() {
  if (!_BATCH || !_BCAP_KEY) return;
  const items = {}; let used = 0, dropped = 0;
  _BATCH.holds.forEach(h => {
    const cid = _BATCH.byP8[h.phone8]; if (!cid) return;
    const small = _BATCH.small[cid];
    if (!small || !small.dataUrl) return;
    if (used + small.dataUrl.length > _BCAP_BUDGET) { dropped++; return; }
    used += small.dataUrl.length;
    items[h.phone8] = small;
  });
  // 저장 자체가 실패하면(용량·사파리 프라이빗 등) 담아둔 사진 전부가 복원 불가다 — 그대로 센다.
  if (!_ssWrite(_BCAP_KEY, { items, dropped })) {
    _ssWrite(_BCAP_KEY, { items: {}, dropped: dropped + Object.keys(items).length });
  }
}

/** dataURL → 축소 dataURL(가로 1080px 상한, JPEG 0.6). 첨부 시점에 **한 번만** 만든다. */
function _batchShrinkDataUrl(dataUrl) {
  // ★ 축소 규칙 단일 출처 = ImageShrink(js/image-shrink.js). 값(1080/0.6)은 종전 그대로 —
  //   여기는 sessionStorage 복원용 축소본이라 업로드 예산(1920/0.8)과 목적이 다르다.
  if (!window.ImageShrink) return Promise.resolve("");
  return window.ImageShrink.fromDataUrl(dataUrl, 1080, 0.6);
}

function _batchRestoreCaps() {
  const r = { ok: 0, dropped: 0 };
  if (!_BATCH || !_BCAP_KEY) return r;
  let saved = {}; try { saved = JSON.parse(sessionStorage.getItem(_BCAP_KEY) || "{}") || {}; } catch (_) { saved = {}; }
  const obj = saved.items || {};
  r.dropped = Number(saved.dropped) || 0;
  // 저장된 캡처가 있는 명의 중 이번 화면에 카드가 있는 것만 복원
  _BATCH.holds.forEach(h => {
    const cid = _BATCH.byP8[h.phone8]; if (!cid) return;
    const s = obj[h.phone8];
    if (!s || !s.dataUrl) return;
    const thumb = document.getElementById(cid + "_imgThumb");
    if (!thumb || String(thumb.src || "").startsWith("data:")) return;   // 이미 사진이 있으면 덮지 않음
    thumb.src = s.dataUrl;
    const prev = document.getElementById(cid + "_imgPreview"); if (prev) prev.style.display = "flex";
    const zone = document.getElementById(cid + "_imgZone"); if (zone) zone.style.display = "none";
    const lbl  = document.getElementById(cid + "_imgLabel"); if (lbl) lbl.textContent = "복원된 사진(축소본)";
    _BATCH.small[cid] = s;
    if (!_cardAiState[cid]) _cardAiState[cid] = { abortCtrl: null, countdownId: null, lastBase64: "", lastMime: "", extracted: null };
    _cardAiState[cid].lastBase64 = String(s.dataUrl).split(",")[1] || "";
    _cardAiState[cid].lastMime = "image/jpeg";
    if (s.extracted) _cardAiState[cid].extracted = s.extracted;
    _cardAiState[cid].priceParts = null;   // 복원된 사진은 금액 부품을 모른다 — 남아 있던 부품을 버린다
    r.ok++;
  });
  return r;
}

function _batchRestoreForm() {
  if (!_BATCH || !_BFORM_KEY) return { fields: 0, caps: 0, dropped: 0 };
  let obj = {}; try { obj = JSON.parse(sessionStorage.getItem(_BFORM_KEY) || "{}") || {}; } catch (_) { obj = {}; }
  let n = 0;
  Object.keys(obj).forEach(p8 => {
    const cid = _BATCH.byP8[p8]; if (!cid) return;        // 사라진 명의 값은 버린다(위치 밀림 금지)
    Object.keys(obj[p8] || {}).forEach(sfx => {
      if (sfx === "_same") return;
      const el = document.getElementById(cid + sfx);
      if (el && !el.value) { el.value = obj[p8][sfx]; n++; }
    });
    const want = obj[p8]._same === "1";
    const chk = document.getElementById(cid + "_sameChk");
    if (chk && chk.checked !== want) { chk.checked = want; try { toggleSameInfo(cid); } catch (_) { /* noop */ } }
  });
  const c = _batchRestoreCaps();
  return { fields: n, caps: c.ok, dropped: c.dropped };
}

function _batchClearDraft() {
  try { sessionStorage.removeItem(_BFORM_KEY); sessionStorage.removeItem(_BCAP_KEY); } catch (_) { /* noop */ }
}

/** 복원 배너 — 문구는 실제 복원된 수에서 파생한다(고정 문구 금지: 거짓말이 된다). */
function _batchRestoreFormWithBanner() {
  const r = _batchRestoreForm();
  if (!r.fields && !r.caps && !r.dropped) return;
  const host = document.getElementById("ofOrderCardsWrap");
  if (!host || document.getElementById("batchRestoreBanner")) return;
  const b = document.createElement("div");
  b.id = "batchRestoreBanner";
  b.style.cssText = "background:#ECFDF5;border:1.5px solid #6EE7B7;border-radius:12px;padding:12px 14px;margin-bottom:12px;font-size:.8rem;color:#065F46;text-align:left";
  b.innerHTML = '<b style="display:block;margin-bottom:3px">✍️ 작성하던 내용을 되살렸어요</b>'
    + "입력값 " + r.fields + "칸" + (r.caps ? " · 사진 " + r.caps + "장" : "")
    + (r.dropped ? ' <b style="color:#B91C1C">(사진 ' + r.dropped + "장은 용량 때문에 복원하지 못했어요 — 다시 첨부해주세요)</b>" : "")
    + '<div style="margin-top:8px"><button type="button" id="batchDraftReset" style="padding:6px 12px;border:1px solid #A7F3D0;background:#fff;color:#059669;border-radius:8px;font-weight:800;font-size:.74rem;cursor:pointer;font-family:inherit">새로 작성</button></div>';
  host.parentNode.insertBefore(b, host);
  const rs = document.getElementById("batchDraftReset");
  if (rs) rs.onclick = () => { _batchClearDraft(); location.reload(); };
}

let _embedHeightTimer = null;
function _activateEmbedMode() {
  if (!_EMBED_CTX) return;
  try {
    document.body.classList.add("embed-mode");
    if (!document.getElementById("embedModeCss")) {
      const st = document.createElement("style");
      st.id = "embedModeCss";
      // 부모(campaign.html)가 이미 헤더·타이머·안내를 제공 — iframe 안 중복 크롬 숨김
      st.textContent = `
        body.embed-mode .app-header{display:none!important}
        body.embed-mode #screenOrderForm{padding-top:4px!important}
        body.embed-mode{background:#fff!important}
        /* 관리자 미리보기: 버튼은 가상 제출을 위해 유지하고, 실제 저장이 없음을 명시한다. */
        body.embed-preview #screenOrderForm::before{content:"👁 관리자 미리보기 — 가상 제출만 진행되며 실제 기록은 남지 않습니다";
          display:block;background:#F5F3FF;color:#5B21B6;border:1.5px dashed #C4B5FD;border-radius:10px;
          padding:9px 12px;margin:6px 0 10px;font-size:.78rem;font-weight:700;text-align:center}
      `;
      document.head.appendChild(st);
    }
    if (_PREVIEW_MODE) document.body.classList.add("embed-preview");
    // 높이 보고(부모가 iframe height 자동 조정)
    clearInterval(_embedHeightTimer);
    _embedHeightTimer = setInterval(() => {
      _embedPost({ type: "embed-height", height: document.documentElement.scrollHeight });
    }, 700);
    // 입력값 자동 저장(외부 구매 복귀 리로드 대비) + 복원
    const scr = document.getElementById("screenOrderForm");
    if (scr && !scr._embedSaveBound) {
      scr._embedSaveBound = true;
      let t = null;
      const _save = () => { _embedSaveForm(); _batchSaveForm(); };
      scr.addEventListener("input", () => { clearTimeout(t); t = setTimeout(_save, 400); }, true);
      scr.addEventListener("change", () => { clearTimeout(t); t = setTimeout(_save, 400); }, true);
    }
    // 카드 렌더 직후 복원(빈 칸만 채움). 배치는 명의(phone8) 앵커 복원 + 배너를 따로 쓴다.
    setTimeout(() => { _embedRestoreForm(); _batchRestoreFormWithBanner(); }, 300);
  } catch (_) { /* noop */ }
}
const REVIEWER_AUTH_MS   = 12 * 60 * 60 * 1000;  // ★ 12시간 유지

/* ══════════════════════════════════════════════════════
   ★ 리뷰어 회원 인증 상태 관리
   ══════════════════════════════════════════════════════ */

// 현재 인증 상태: { name, verified(bool), registeredMember(bool), expAt }
let _authState = null;

/** 세션 복원 */
function _loadAuthSession() {
  return _getReviewerSession();
}

/** 세션 저장 (phone8 포함 → 동명이인 구분) */
function _saveAuthSession(name, verified, registeredMember, phone8, reviewerToken) {
  const obj = {
    name,
    verified,
    registeredMember,
    phone8: (phone8 || "").replace(/[^0-9]/g, ""), // 뒤 8자리 숫자만
    reviewerToken: reviewerToken || "",
    expAt: Date.now() + REVIEWER_AUTH_MS
  };
  // 명시적인 일반 로그인은 이 탭에 남은 관리자 홈 세션을 끝낸다.
  _prepareReviewerLocalSession();
  localStorage.setItem(REVIEWER_AUTH_KEY, JSON.stringify(obj));
  _authState = obj;
}

/** ★ 구매양식 최상단에 현재 로그인된 리뷰어 정보 표시
 *  세션(name/phone8/registeredMember)만 사용 — 연락처는 뒤 4자리만 노출 */
function _renderOrderFormReviewerInfo(auth) {
  const box = document.getElementById("orderFormReviewerInfo");
  if (!box) return;
  if (!auth || !auth.name) { box.style.display = "none"; return; }

  const nameEl  = document.getElementById("ofReviewerName");
  const phoneEl = document.getElementById("ofReviewerPhone");
  const badgeEl = document.getElementById("ofReviewerBadge");

  if (nameEl) nameEl.textContent = auth.name;

  const p8 = String(auth.phone8 || "").replace(/[^0-9]/g, "");
  if (phoneEl) {
    if (p8) { phoneEl.textContent = "연락처 ····-" + p8.slice(-4); phoneEl.style.display = ""; }
    else    { phoneEl.style.display = "none"; }
  }
  if (badgeEl) badgeEl.style.display = auth.registeredMember ? "" : "none";

  box.style.display = "";
}

/* ══════════════════════════════════════════════════════════════
   ★ 관리자 바이패스 모드
   ────────────────────────────────────────────────────────────
   - index.html 관리자 로그인 세션(sessionStorage)이 유효하면
     리뷰어 등록/로그인 없이 이름 검색만으로 조회 가능
   - phone8 필터 없이 이름 매칭 전체 결과 반환
   ══════════════════════════════════════════════════════════════ */

const ADMIN_BYPASS_KEY  = "rapp_admin_exp";   // index.html 과 동일한 키
const ADMIN_BYPASS_NAME = "rapp_admin_name";

/** 현재 세션에 유효한 관리자 로그인이 있는지 확인 */
function _isAdminSession() {
  try {
    const exp = Number(sessionStorage.getItem(ADMIN_BYPASS_KEY) || 0);
    return exp > Date.now();
  } catch(_) { return false; }
}

/** 관리자 이름 가져오기 */
function _getAdminSessionName() {
  try {
    return sessionStorage.getItem(ADMIN_BYPASS_NAME) || "관리자";
  } catch(_) { return "관리자"; }
}

/** 페이지 초기화 시 관리자 세션 감지 → 바이패스 화면 표시 */
function _checkAdminBypass() {
  if (!_isAdminSession()) return false;

  // 관리자 세션 유효 → authScreen 대신 adminBypassScreen 표시
  const authScreen    = document.getElementById("authScreen");
  const bypassScreen  = document.getElementById("adminBypassScreen");
  const bypassNameEl  = document.getElementById("adminBypassName");

  if (authScreen)   authScreen.style.display   = "none";
  if (bypassScreen) bypassScreen.style.display  = "";
  if (bypassNameEl) bypassNameEl.textContent    = _getAdminSessionName();

  return true;
}

/** 관리자 이름 검색 (phone8 필터 없이 전체 매칭) */
async function _doAdminSearch() {
  if (!_isAdminSession()) {
    // 세션 만료 → 일반 로그인 화면으로 전환
    const bypassScreen = document.getElementById("adminBypassScreen");
    const authScreen   = document.getElementById("authScreen");
    if (bypassScreen) bypassScreen.style.display = "none";
    if (authScreen)   authScreen.style.display   = "";
    showToast("관리자 세션이 만료됐습니다. 다시 로그인하세요.", "warning");
    return;
  }

  const q = (document.getElementById("adminSearchInput").value || "").trim();
  if (!q || q.length < 2) {
    showToast("이름을 2글자 이상 입력하세요.", "warning");
    document.getElementById("adminSearchInput").focus();
    return;
  }
  if (!APP_CONFIG.GAS_WEB_APP_URL) {
    showToast("GAS URL이 설정되지 않았습니다.", "error");
    return;
  }

  const btn = document.getElementById("btnAdminSearch");
  btn.disabled = true;
  btn.innerHTML = '<i class="fas fa-circle-notch fa-spin"></i>';

  // loggedInArea 표시 (결과 영역)
  const loggedInArea = document.getElementById("loggedInArea");
  if (loggedInArea) loggedInArea.style.display = "";

  // nameInput(레거시)에 이름 세팅 → doSearch() 가 읽어감
  const nameEl = document.getElementById("nameInput");
  if (nameEl) nameEl.value = q;

  // phone8 없이 검색 (관리자는 동명이인 구분 없이 전체 조회)
  hide("resultsSection");
  hide("noResultView");

  const qKey   = "__admin__" + q.toLowerCase();
  const cached = _getCachedSearch(qKey);
  if (cached) {
    cached.length === 0 ? _showNoResult(false) : renderResults(cached);
    btn.disabled  = false;
    btn.innerHTML = '<i class="fas fa-search"></i> 조회';
    return;
  }

  startProgress();
  try {
    // phone8 파라미터 없이 호출 → 동명이인 전체 결과
    const data    = await gasGet({ action: "searchAll", query: q });
    stopProgress();
    if (_searchFailed(data)) { _showSearchFail(data, _doAdminSearch); return; }   // ★ 결정 497 — 실패를 「참여 내역 없음」으로 접지 않고 캐시에도 넣지 않는다
    const results = data.results;
    _setCachedSearch(qKey, results);
    results.length === 0 ? _showNoResult(false) : renderResults(results);
  } catch(err) {
    stopProgress();
    _showSearchFail(err, _doAdminSearch);
  } finally {
    btn.disabled  = false;
    btn.innerHTML = '<i class="fas fa-search"></i> 조회';
  }
}

/** 로그아웃 */
function _logout() {
  _clearReviewerSession();
  _rvKeepDrop();   // ★ 결정 413 — 로그아웃하면 이어서 보기 칸도 지운다
  _authState = null;

  // ── 결과 영역 숨기기 ──
  hide("resultsSection");
  hide("noResultView");
  _clearSearchCache();

  // ── 로그인 완료 영역 숨기고 인증 화면 복원 ──
  const loggedInArea = document.getElementById("loggedInArea");
  const authScreen   = document.getElementById("authScreen");
  if (loggedInArea) loggedInArea.style.display = "none";
  if (authScreen)   authScreen.style.display   = "";

  // 로그인 탭으로 초기화
  _switchAuthTab("login");

  // 입력값 초기화
  const ni = document.getElementById("nameInput");
  if (ni) ni.value = "";
  const lp = document.getElementById("loginPhoneInput");
  if (lp) lp.value = "";

  // 레거시 DOM 안전 처리
  const phoneWrap = document.getElementById("phoneAuthWrap");
  if (phoneWrap) phoneWrap.style.display = "none";
  const phoneErr  = document.getElementById("phoneAuthErr");
  if (phoneErr)  phoneErr.classList.remove("show");
  const card = document.getElementById("searchCard");
  if (card) card.style.display = "none";
  const inviteCard = document.getElementById("regInviteCard");
  if (inviteCard) inviteCard.style.display = "";
}

/** 페이지 로드 시 세션 복원 → 자동 로그인 */
async function _restoreReviewerSession() {
  const session = _loadAuthSession();
  if (!session) {
    // ★ 결정 413 — 새로고침으로 「이어서 보기」 칸만 남은 채 로그인이 없으면 종전(새로고침 = 리뷰어 홈)처럼 홈으로.
    if (window._rvKeepOnly) { _rvKeepDrop(); window.location.replace("/"); return; }
    // 세션 없음 → 직접 제출 모드였어도 body 복원
    _revealBodyIfHidden();
    return;
  }

  _authState = session;

  // nameInput(레거시)에 이름 채우기
  const nameEl = document.getElementById("nameInput");
  if (nameEl) nameEl.value = session.name;

  _applyLoginUI(session.name);

  // ★ 직접 제출 모드: doSearch() 건너뛰고 바로 제출 화면 열기
  const directItems = _consumeDirectSubmitItems();
  if (directItems) {
    console.log("[DirectSubmit] 직접 제출 모드 — 검색 생략, 즉시 제출 화면 표시:", directItems.length, "건");
    try {
      openSubmitMulti(directItems);
      _rvDraftStart(window._rvKeepRestored);   // ★ 결정 413 — 새로고침이면 비고 되살림 · 사진 다시 넣기 안내
    } catch (e) {
      // 렌더 중 예외가 나도 body를 숨긴 채로 두지 않는다(백지 방지).
      console.error("[DirectSubmit] 제출 화면 렌더 실패:", e && e.message);
    } finally {
      _revealBodyIfHidden();
    }
    return;
  }
  // ★ 결정 413 — 새로고침으로 다시 열 대상이 다른 리뷰어 것·시간이 지난 것이면 종전처럼 리뷰어 홈으로.
  if (window._rvKeepRejected) { window.location.replace("/"); return; }

  // 일반 모드: 바로 결과 조회
  try {
    await doSearch();
  } catch(e) {
    console.warn("[restoreSession] 자동 검색 실패:", e.message);
  }

  _revealBodyIfHidden();
}

/**
 * ★ index.html에서 리뷰 카드 클릭 시 저장한 아이템을 소비(consume)하는 함수.
 *   sessionStorage의 'iad_direct_submit_items' 키(= 「방금 넘겨받음」 신호)를 읽고 즉시 삭제한다(옛 홈·새 홈 공통 계약 그대로).
 *   ★ 결정 413 — 넘겨받은 대상은 같은 탭의 「이어서 보기」 칸(iad_direct_submit_keep_v1 · 리뷰어 뒤 8자리 · 시각)으로 옮겨 두고,
 *     제출이 성공하거나 리뷰어가 스스로 나갈 때 지운다. 새로고침(넘겨받음 신호 없음)이면 그 칸을 읽되,
 *     같은 리뷰어·시간 안일 때만 같은 제출 화면을 다시 연다 — 아니면 지우고 종전처럼 리뷰어 홈(window._rvKeepRejected).
 *   아이템 배열 반환 또는 null.
 */
function _consumeDirectSubmitItems() {
  try {
    const raw = sessionStorage.getItem("iad_direct_submit_items");
    let items = null, kept = null;
    if (raw) {
      sessionStorage.removeItem("iad_direct_submit_items");
      _rvKeepDrop();   // 새로 넘겨받으면 지난 건은 버린다
      items = JSON.parse(raw);
    } else {
      kept = _rvKeepRead();
      if (!kept) { _rvKeepDrop(); window._rvKeepRejected = true; return null; }
      items = kept.items;
    }
    if (Array.isArray(items) && items.length > 0) {
      window._enteredFromDirectSubmit = true; // ★ 플래그: backToSearch() 시 홈으로 이동
      window._rvKeepRestored = kept;          // 새로고침으로 다시 연 경우만 — 비고·「사진 다시 넣기」 안내(_rvDraftStart)
      _rvKeepSave(items, kept);
      return items;
    }
    return null;
  } catch(e) {
    console.warn("[DirectSubmit] 직접 제출 아이템 파싱 실패:", e.message);
    return null;
  }
}

/* ══════════════════════════════════════════════════════════════
   ★ 결정 413 — 리뷰 제출 화면: 새로고침해도 같은 건 · 넣은 사진·쓴 비고를 말없이 버리지 않는다 · 휴대폰 [뒤로]
   ────────────────────────────────────────────────────────────
   - 이어서 보기 칸(sessionStorage iad_direct_submit_keep_v1) = { v:1, p8, at, items, memo:{one,byIdx,slot}, photos }.
     사진은 메모리에만 있어 새로고침을 넘지 못한다 — 다시 열면 「사진을 다시 넣어 주세요」만 알린다.
   - 떠나기 전 확인: 사진·비고가 있으면 위쪽 [←] · 휴대폰 [뒤로]에서 한 번 묻는다(이 화면의 confirm). 사진이 있을 때만
     브라우저 자체 확인(beforeunload — 새로고침·탭 닫기).
   - 휴대폰 [뒤로]는 리뷰어 홈 도우미(js/reviewer-sheet-back.js · RhSheetBack, 결정 372·403) 하나로: 사진·비고가 생기면
     「떠나기 확인」 칸 하나(rvLeaveGuard), 같은 사진 안내 창·일부만 제출된 완료 창은 그 위에 제 칸. 이 화면이 방문 기록을 직접 쌓거나 듣지 않는다(도우미만).
   - 떠날 때는 들어온 칸(리뷰어 홈)으로 되돌아간다(history.go) — 새 칸으로 홈을 열면 [뒤로]가 다시 제출 화면 → 홈으로 튕긴다.
   - 리뷰어 홈에서 넘어온 제출(_enteredFromDirectSubmit)·맨 위 창(틀 안 아님)에서만. 관리자 이름검색·구매양식은 종전 그대로.
   - 이 도우미들은 모두 예외를 안에서 삼킨다 — 저장·기록이 막혀도 제출은 종전처럼 된다(fail-open).
   ══════════════════════════════════════════════════════════════ */
function _rvWin() { return typeof window !== "undefined" ? window : null; }
function _rvKeepDrop() {
  try { sessionStorage.removeItem("iad_direct_submit_keep_v1"); } catch (_) {}
}
/** 이어서 보기 칸 읽기 — 같은 리뷰어(뒤 8자리)·마지막 손댄 지 3시간 안일 때만. 그 밖(다른 사람·만료·깨짐)은 null. */
function _rvKeepRead() {
  try {
    const k = JSON.parse(sessionStorage.getItem("iad_direct_submit_keep_v1") || "null");
    const me = String((_getReviewerSession() || {}).phone8 || "");
    if (!k || k.v !== 1 || !Array.isArray(k.items) || !k.items.length) return null;
    if (!me || String(k.p8 || "") !== me) return null;
    const age = Date.now() - Number(k.at || 0);
    if (!(age >= 0 && age < 3 * 60 * 60 * 1000)) return null;
    return k;
  } catch (_) { return null; }
}
function _rvKeepSave(items, prev) {
  try {
    const me = String((_getReviewerSession() || {}).phone8 || "");
    if (!me) return;   // 누구 것인지 모르면 남기지 않는다(새로고침 = 종전처럼 홈)
    const k = { v: 1, p8: me, at: Date.now(), items, memo: (prev && prev.memo) || {}, photos: 0 };
    sessionStorage.setItem("iad_direct_submit_keep_v1", JSON.stringify(k));
  } catch (_) {}
}
/** 칸의 비고·사진 수만 고쳐 쓴다(대상은 그대로). */
function _rvKeepPatch(memo, photos) {
  try {
    const k = JSON.parse(sessionStorage.getItem("iad_direct_submit_keep_v1") || "null");
    if (!k || k.v !== 1) return;
    k.memo = memo; k.photos = photos; k.at = Date.now();
    sessionStorage.setItem("iad_direct_submit_keep_v1", JSON.stringify(k));
  } catch (_) {}
}
function _rvDraftPhotoCount() {
  let n = 0;
  try {
    n += (S.files || []).length;
    Object.values(S.filesByIdx || {}).forEach(a => { n += (a || []).length; });
    Object.values(S.filesBySlot || {}).forEach(a => { n += (a || []).length; });
  } catch (_) {}
  return n;
}
function _rvDraftMemo() {
  const m = { one: "", byIdx: {}, slot: "" };
  try {
    const one = document.getElementById("memoTxt");
    if (one && !(S.selectedRows && S.selectedRows.length > 1) && !S.captureSlots) m.one = one.value || "";
    (S.selectedRows || []).forEach((_, i) => { const el = document.getElementById("mrMemo_" + i); if (el && el.value) m.byIdx[i] = el.value; });
    const cs = document.getElementById("csMemo");
    if (cs) m.slot = cs.value || "";
  } catch (_) {}
  return m;
}
function _rvMemoAny(m) {
  return !!(m && (String(m.one || "").trim() || String(m.slot || "").trim() || Object.values(m.byIdx || {}).some(v => String(v || "").trim())));
}
/** 지금 떠나면 사라질 것이 있나 — 제출을 다 마쳤으면(완료 창) 없음. */
function _rvDraftDirty() {
  const w = _rvWin(); const d = w && w._rvDraft;
  if (!d || d.done) return false;
  return _rvDraftPhotoCount() > 0 || _rvMemoAny(_rvDraftMemo());
}
function _rvBackOn() {
  const w = _rvWin();
  try { return !!(w && w._enteredFromDirectSubmit && w.parent === w && w.RhSheetBack && w._rvDraft); } catch (_) { return false; }
}
function _rvBackOpened(id, close) { try { if (_rvBackOn()) _rvWin().RhSheetBack.opened(id, close); } catch (_) {} }
function _rvBackClosed(id) { try { const w = _rvWin(); if (w && w.RhSheetBack) w.RhSheetBack.closed(id); } catch (_) {} }
function _rvBackDepth() {
  try { const w = _rvWin(); const n = w && w.RhSheetBack && typeof w.RhSheetBack.depth === "function" ? Number(w.RhSheetBack.depth()) : 0; return n > 0 ? n : 0; } catch (_) { return 0; }
}
function _rvOnBeforeUnload(e) {
  const w = _rvWin();
  if (!w || w._rvLeaving || !w._rvDraft || w._rvDraft.done || _rvDraftPhotoCount() === 0) return;
  try { e.preventDefault(); e.returnValue = ""; } catch (_) {}
  return "";
}
function _rvUnloadArm(on) {
  try {
    const w = _rvWin(); if (!w || typeof w.addEventListener !== "function") return;
    if (on && !w._rvUnloadOn) { w.addEventListener("beforeunload", _rvOnBeforeUnload); w._rvUnloadOn = true; }
    if (!on && w._rvUnloadOn) { w.removeEventListener("beforeunload", _rvOnBeforeUnload); w._rvUnloadOn = false; }
  } catch (_) {}
}
/** 사진·비고가 바뀔 때마다(미리보기 다시 그리기·비고 입력) — 칸 갱신 · 떠나기 확인 칸 · beforeunload. arm=false 면 칸은 세우지 않는다. */
function _rvDraftSync(arm) {
  try {
    const w = _rvWin(); const d = w && w._rvDraft;
    if (!d || w._rvLeaving) return;
    const photos = _rvDraftPhotoCount();
    const memo = _rvDraftMemo();
    if (!d.keepOff) _rvKeepPatch(memo, photos);
    _rvUnloadArm(!d.done && photos > 0);
    if (!d.done && (photos > 0 || _rvMemoAny(memo))) { if (arm !== false) _rvBackOpened("rvLeaveGuard", _rvOnBackLeave); }
    else _rvBackClosed("rvLeaveGuard");
  } catch (_) {}
}
/** 리뷰어 홈에서 넘어온 제출 화면을 연 직후 — 새로고침이면 비고를 되살리고 사진은 다시 넣어 달라고 알린다. */
function _rvDraftStart(kept) {
  try {
    const w = _rvWin(); if (!w || !w._enteredFromDirectSubmit) return;
    // ★ 결정 413 후속 — 이 문서가 어느 건의 제출 화면인지(이어서 보기 칸의 대상) 기억 — 「앞으로/뒤로」로 되살아날 때 대조한다.
    let itemsKey = "";
    try { const k0 = JSON.parse(sessionStorage.getItem("iad_direct_submit_keep_v1") || "null"); itemsKey = k0 && Array.isArray(k0.items) ? JSON.stringify(k0.items) : ""; } catch (_) {}
    w._rvDraft = { done: false, keepOff: false, itemsKey };
    w._rvLeaving = false;
    const m = kept && kept.memo;
    if (m) {
      const one = document.getElementById("memoTxt"); if (one && m.one) one.value = m.one;
      Object.keys(m.byIdx || {}).forEach(i => { const el = document.getElementById("mrMemo_" + i); if (el) el.value = m.byIdx[i]; });
      const cs = document.getElementById("csMemo"); if (cs && m.slot) cs.value = m.slot;
    }
    if (!w._rvDraftBound) {
      w._rvDraftBound = true;
      document.addEventListener("input", (e) => {
        const id = e && e.target && e.target.id || "";
        if (id === "memoTxt" || id === "csMemo" || /^mrMemo_\d+$/.test(id)) _rvDraftSync();
      }, true);
      // 떠난 화면이 「앞으로」로 저장된 채 되살아나면(이미 비운 칸) 홈으로 — 지난 사진이 남은 화면을 다시 보이지 않는다.
      //   ★ 결정 413 후속(아이폰 실기) — 떠난 적이 없어도, 이어서 보기 칸이 비었거나(제출·나가기로 끝난 건) 다른 건으로 바뀌었으면
      //   그 문서는 지난 화면이다 — 홈으로. (아이폰 사파리는 한참 전 제출 화면도 저장해 두었다가 [뒤로]에 그대로 되살린다.)
      w.addEventListener("pageshow", (e) => {
        if (!e || !e.persisted) return;
        let stale = !!w._rvLeaving;
        const d = w._rvDraft;
        if (!stale && d && !d.done) {
          let cur = "";
          try { const k = JSON.parse(sessionStorage.getItem("iad_direct_submit_keep_v1") || "null"); cur = k && Array.isArray(k.items) ? JSON.stringify(k.items) : ""; } catch (_) {}
          stale = !cur || (!!d.itemsKey && cur !== d.itemsKey);
        }
        if (stale) { try { w.location.replace("/"); } catch (_) {} }
      });
      w.addEventListener("pagehide", () => { if (w._rvLeaveTimer) { clearTimeout(w._rvLeaveTimer); w._rvLeaveTimer = null; } });
    }
    if (kept && Number(kept.photos) > 0) showToast("새로고침해서 넣은 사진이 지워졌어요. 사진을 다시 넣어 주세요.", "warning");
    _rvDraftSync(false);   // 칸 갱신만 — 떠나기 확인 칸은 리뷰어가 손댄 뒤에 세운다(손길 없이 쌓은 칸은 브라우저가 건너뛴다)
  } catch (_) {}
}
/** 떠나기 확인 — 이 화면의 confirm 한 번. true = 나간다. */
function _rvAskLeave() {
  const photos = _rvDraftPhotoCount() > 0;
  const memo = _rvMemoAny(_rvDraftMemo());
  const msg = photos && memo ? "넣은 사진과 쓴 비고가 지워져요. 나갈까요?"
    : photos ? "넣은 사진이 지워져요. 나갈까요?" : "쓴 비고가 지워져요. 나갈까요?";
  try { return confirm(msg); } catch (_) { return true; }
}
/** 제출 화면 정리 — 이어서 보기 칸·beforeunload 를 끈다(떠나기 확인 칸은 closeGuard 일 때만 되돌린다). */
function _rvDraftEnd(closeGuard) {
  try {
    const w = _rvWin(); if (!w) return;
    _rvKeepDrop();
    _rvUnloadArm(false);
    if (closeGuard) _rvBackClosed("rvLeaveGuard");
    w._rvDraft = null;
  } catch (_) {}
}
/** 제출이 서버에 들어갔다 — 새로고침으로 다시 열지 않는다. allDone 이면 떠날 때 묻지 않는다(완료 창). */
function _rvDraftSubmitted(allDone) {
  try {
    const w = _rvWin(); const d = w && w._rvDraft;
    _rvKeepDrop();
    if (!d) return;
    d.keepOff = true;
    if (allDone) { d.done = true; _rvUnloadArm(false); _rvBackClosed("rvLeaveGuard"); }
  } catch (_) {}
}
/** 리뷰어 홈으로 나가기 — 들어온 칸(홈)으로 되돌아간다. atBase = 떠나기 확인 칸이 이미 빠진 뒤(휴대폰 [뒤로]). */
function _rvLeaveHome(atBase) {
  const w = _rvWin(); if (!w) return;
  w._rvLeaving = true;
  _rvDraftEnd(false);
  let fromHome = false;
  try {
    const r = new URL(document.referrer || "", w.location.href);
    fromHome = !!document.referrer && r.origin === w.location.origin && /^\/(index(\.html)?)?$/.test(r.pathname);
  } catch (_) {}
  const steps = 1 + (atBase ? 0 : _rvBackDepth());
  try {
    if (fromHome && w.history && w.history.length > steps) {
      w.history.go(-steps);
      // 되돌아가지 못하고 이 문서에 남으면(기록이 예상과 다름) 홈을 연다 — 비운 제출 화면에 남지 않는다.
      w._rvLeaveTimer = setTimeout(() => { try { w.location.replace("/"); } catch (_) {} }, 4000);
      return;
    }
  } catch (_) {}
  try { w.location.replace("/"); } catch (_) { w.location.href = "/"; }
}
/** 위쪽 [←] — 사진·비고가 있으면 한 번 묻고 홈으로. */
function _rvLeaveAsk() {
  if (_rvDraftDirty() && !_rvAskLeave()) return;
  _rvLeaveHome(false);
}
/** 휴대폰 [뒤로]로 떠나기 확인 칸이 빠졌다(도우미가 부름 — 위에 열린 창은 도우미가 먼저 하나씩 닫는다). */
function _rvOnBackLeave() {
  const w = _rvWin(); if (!w || w._rvLeaving) return;
  if (!_rvDraftDirty() || _rvAskLeave()) { _rvLeaveHome(true); return; }
  _rvDraftSync();   // [취소] — 사진·비고 그대로, 확인 칸을 다시 세운다
}

/**
 * ★ 직접 제출 모드에서 body를 숨겼을 경우 다시 보이게 복원
 */
function _revealBodyIfHidden() {
  if (document.body.style.visibility === "hidden") {
    document.body.style.visibility = "";
    document.body.style.overflow = "";
  }
}

/** 로그인 상태 UI 적용 */
function _applyLoginUI(name) {
  // ── 인증 화면 숨기고 로그인 완료 영역 표시 ──
  const authScreen   = document.getElementById("authScreen");
  const loggedInArea = document.getElementById("loggedInArea");
  if (authScreen)   authScreen.style.display   = "none";
  if (loggedInArea) loggedInArea.style.display  = "";

  // 이름 표시
  const nameEl = document.getElementById("loginStateName");
  if (nameEl) nameEl.textContent = name;

  // 레거시 DOM 호환
  const bar = document.getElementById("loginStateBar");
  if (bar) bar.style.display = "flex";
  const card = document.getElementById("searchCard");
  if (card) card.style.display = "none";
  const inviteCard = document.getElementById("regInviteCard");
  if (inviteCard) inviteCard.style.display = "none";

  // ★ 인라인 프로필 자동 로드 (비동기)
  _loadInlineProfile();
}


/* ══════════════════════════════════════════════════════════════
   ★★★ 통합 로그인/등록 화면 JS (authScreen 기반) ★★★
   ────────────────────────────────────────────────────────────
   - _switchAuthTab(tab)  : 로그인 ↔ 등록 탭 전환
   - _doLoginDirect()     : 이름 + 전화번호 뒤 8자리로 로그인 (옛 _doLogin 조회식은 2026-10-05 제거 — 결정 186 106번)
   - _doRegister()        : 이름 + 전화번호로 신규 등록 → 자동 로그인
   - _clearLoginErr()     : 로그인 오류 메시지 지우기
   - _clearRegErr()       : 등록 오류 메시지 지우기
   ══════════════════════════════════════════════════════════════ */

/** 로그인 / 등록 탭 전환 */
function _switchAuthTab(tab) {
  const loginPanel    = document.getElementById("loginPanel");
  const registerPanel = document.getElementById("registerPanel");
  const tabLogin      = document.getElementById("tabBtnLogin");
  const tabReg        = document.getElementById("tabBtnRegister");
  if (!loginPanel || !registerPanel) return;

  if (tab === "login") {
    loginPanel.style.display    = "";
    registerPanel.style.display = "none";
    tabLogin.classList.add("active");
    tabReg.classList.remove("active");
    setTimeout(() => {
      const lp = document.getElementById("loginPhoneInput");
      if (lp) lp.focus();
    }, 100);
  } else {
    loginPanel.style.display    = "none";
    registerPanel.style.display = "";
    tabLogin.classList.remove("active");
    tabReg.classList.add("active");
    document.getElementById("regNameInline").focus();
  }
  // 오류 메시지 초기화
  _clearLoginErr();
  _clearRegErr();
}

/** 로그인 오류 숨기기 */
function _clearLoginErr() {
  const el = document.getElementById("loginErr");
  if (el) el.style.display = "none";
  _hideLoginBlocked();
}

/** 등록 오류 숨기기 */
function _clearRegErr() {
  const el = document.getElementById("regErrInline");
  if (el) el.style.display = "none";
}

/** 로그인 오류 표시 */
function _showLoginErr(msg) {
  const el    = document.getElementById("loginErr");
  const msgEl = document.getElementById("loginErrMsg");
  if (!el || !msgEl) return;
  msgEl.textContent = msg;
  el.style.display  = "flex";
}

/** 등록 오류 표시 */
function _showRegErr(msg) {
  const el    = document.getElementById("regErrInline");
  const msgEl = document.getElementById("regErrInlineMsg");
  if (!el || !msgEl) return;
  msgEl.textContent = msg;
  el.style.display  = "flex";
}

/* ── 로그인: phone8 입력 → 이름 조회 → 확인 → 로그인 ── */


/** ★ 이름+전화번호 동시 입력 → 바로 로그인 */
async function _doLoginDirect() {
  // ★ 결정 446(L2) — 이미 확인 중이면 무시(Enter 를 빠르게 두 번 눌러도 요청 1번)
  const _lb = document.getElementById("btnLoginLookup");
  if (_lb && _lb.disabled) return;
  const name   = (document.getElementById("loginNameInput") || {}).value?.trim() || "";
  // ★ 결정 446(M1) — 010 포함 11자리면 뒤 8자리(세 화면 한 함수 · api.js)
  const phone8 = normalizeReviewerPhone8(document.getElementById("loginPhoneInput").value || "");

  if (!name) {
    _showLoginErr("이름을 입력하세요.");
    document.getElementById("loginNameInput").focus();
    return;
  }
  if (phone8.length !== 8) {
    _showLoginErr("전화번호 뒤 8자리를 정확히 입력하세요.");
    document.getElementById("loginPhoneInput").focus();
    return;
  }
  if (!APP_CONFIG.GAS_WEB_APP_URL) {
    _showLoginErr("잠시 후 다시 시도해 주세요.");
    return;
  }

  const btn = document.getElementById("btnLoginLookup");
  btn.disabled = true;
  btn.innerHTML = '<i class="fas fa-circle-notch fa-spin"></i> 로그인 중...';
  _clearLoginErr();
  _hideLoginBlocked();

  try {
    const data = await gasGet({ action: "verifyReviewer", name, phone8 });

    // ★ 결정 448 L6 ② — 서버가 정지·탈퇴 리뷰어의 로그인을 거절하며 status 와 안내 문구(error)를 준다. 문구는 서버 한 곳(홈·공고 창과 같은 말) —
    //   서버가 문구를 안 주는 옛 응답일 때만 아래 대체 문구(서버와 같은 한국어).
    if (data.status === "정지" || data.status === "탈퇴") {
      _showLoginBlocked(
        data.error || (data.status === "탈퇴"
          ? "탈퇴한 계정입니다."
          : "이용이 제한된 계정입니다. 문의는 담당자에게 해 주세요.")
      );
      return;
    }

    if (!data.ok) {
      _showLoginErr(data.error || "이름 또는 전화번호가 일치하지 않습니다.");
      return;
    }

    // 성공
    _saveAuthSession(data.name || name, true, true, data.phone8 || phone8, data.reviewerToken);
    // ★ 결정 417 — 등록 화면(#register)의 로그인 탭: 옛 검색 화면을 그리지 않고(그리면 내정보 조회 등이 시작됐다 끊긴다)
    //   리뷰어 홈(또는 돌아갈 공고)으로. 구매양식 대기·틀 안·등록 화면이 아닌 진입은 _authDoneDest 가 null = 아래 종전 길.
    if (_authDoneLeave()) return;
    _applyLoginUI(data.name || name);
    const ni = document.getElementById("nameInput");
    if (ni) ni.value = data.name || name;

    // ★ Phase 5: 구매양식 대기 중이면 폼으로 복귀
    if (window._pendingOrderForm) {
      window._pendingOrderForm = false;
      window._slotAuth = { name: data.name || name, phone8: data.phone8 || phone8 };
      initOrderFormMode();
      return;
    }

    await doSearch();

  } catch (e) {
    // ★ 결정 446(M4) — 「오류: Failed to fetch」 같은 영어 개발자 말 대신 쉬운 한국어(결정 359 apiFriendlyErrorMessage)
    _showLoginErr(typeof apiFriendlyErrorMessage === "function" ? apiFriendlyErrorMessage(e, "일시적인 오류로 로그인하지 못했습니다. 잠시 후 다시 시도해 주세요.") : "일시적인 오류로 로그인하지 못했습니다. 잠시 후 다시 시도해 주세요.");
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<i class="fas fa-sign-in-alt"></i> 로그인';
  }
}


/** 정지 안내 표시 */
function _showLoginBlocked(msg) {
  const el = document.getElementById("loginBlockedNotice");
  const msgEl = document.getElementById("loginBlockedMsg");
  if (!el || !msgEl) return;
  msgEl.textContent = msg;
  el.classList.add("show");
}
function _hideLoginBlocked() {
  const el = document.getElementById("loginBlockedNotice");
  if (el) el.classList.remove("show");
}

/* ── 등록: 이름 + 전화번호 4자리×2 ── */
/* ── 등록 확인 모달 제어 ── */
let _pendingRegData = null; // 확인 대기 중인 등록 데이터

function _showRegConfirm(name, phone, kakaoId) {
  // 정보 채우기
  document.getElementById("rcName").textContent  = name;
  document.getElementById("rcPhone").textContent = (typeof fmtPhone==='function'?fmtPhone(phone):phone);
  const rcK = document.getElementById("rcKakao"); if (rcK) rcK.textContent = kakaoId || "—";
  // 모달 표시
  document.getElementById("regConfirmOverlay").classList.add("show");
  // 포커스 트랩
  setTimeout(() => {
    const btn = document.getElementById("rcBtnConfirm");
    if (btn) btn.focus();
  }, 100);
}

function _hideRegConfirm() {
  document.getElementById("regConfirmOverlay").classList.remove("show");
}

// "맞아요, 등록 진행" 클릭 → 실제 서버 전송
async function _confirmRegister() {
  if (!_pendingRegData) return;
  _hideRegConfirm();
  const { name, phone, p1, p2, kakaoId } = _pendingRegData;
  _pendingRegData = null;
  await _submitRegister(name, phone, p1, p2, kakaoId);
}

// "아니요, 처음부터 다시 입력" 클릭 → 폼 초기화 후 모달 닫기
function _cancelRegister() {
  _pendingRegData = null;
  _hideRegConfirm();
  // 폼 초기화
  document.getElementById("regNameInline").value    = "";
  document.getElementById("regPhone1Inline").value  = "";
  document.getElementById("regPhone2Inline").value  = "";
  { const k = document.getElementById("regKakaoInline"); if (k) k.value = ""; }
  document.getElementById("regConsentInline").checked = false;
  _clearRegErr();
  // 이름 입력 필드에 포커스
  setTimeout(() => document.getElementById("regNameInline").focus(), 150);
}

// ESC 키로 모달 닫기 (→ 다시 입력과 동일)
// 오버레이 배경 클릭 → 다시 입력
// ※ DOMContentLoaded 이후 바인딩 (하단 초기화 블록에서 호출)
function _bindRegConfirmEvents() {
  document.addEventListener("keydown", function(e) {
    if (e.key === "Escape" && document.getElementById("regConfirmOverlay").classList.contains("show")) {
      _cancelRegister();
    }
  });
  const overlay = document.getElementById("regConfirmOverlay");
  if (overlay) {
    overlay.addEventListener("click", function(e) {
      if (e.target === this) _cancelRegister();
    });
  }
}

async function _doRegister() {
  _clearRegErr();   // 결정 449 — 앞 시도의 빨간 안내(주민번호 13자리 등)가 고쳐 다시 눌렀는데 확인 창 뒤에 남지 않게
  const name   = (document.getElementById("regNameInline").value || "").trim();
  const p1     = (document.getElementById("regPhone1Inline").value || "").replace(/[^0-9]/g, "");
  const p2     = (document.getElementById("regPhone2Inline").value || "").replace(/[^0-9]/g, "");
  const agree  = document.getElementById("regConsentInline").checked;
  // 카카오톡 아이디 — 필수. 앞의 @ 는 떼고, 형식은 서버(utils/kakaoId.js)와 같은 규칙으로 먼저 알려 준다.
  const kakaoId = ((document.getElementById("regKakaoInline") || {}).value || "").trim().replace(/^@+/, "");

  if (!name || name.length < 2) {
    _showRegErr("이름을 2글자 이상 입력하세요.");
    document.getElementById("regNameInline").focus();
    return;
  }
  if (p1.length !== 4 || p2.length !== 4) {
    _showRegErr("전화번호를 정확히 입력하세요. (각 4자리)");
    document.getElementById(p1.length < 4 ? "regPhone1Inline" : "regPhone2Inline").focus();
    return;
  }
  if (!kakaoId) {
    _showRegErr("카카오톡 아이디를 입력하세요.");
    document.getElementById("regKakaoInline").focus();
    return;
  }
  if (!/^[A-Za-z0-9._-]{2,30}$/.test(kakaoId)) {
    _showRegErr("카카오톡 아이디는 영문·숫자·. _ - 로 2~30자입니다. (카톡 → 설정 → 프로필 관리에서 확인)");
    document.getElementById("regKakaoInline").focus();
    return;
  }
  // ★ 결정 449 M7 — 소득신고 정보는 선택이지만, 주민번호를 넣었다면 숫자 13자리여야 한다(서버 saveIncomeInfo 도 같은 규칙).
  //   6자리만 넣고 가입하면 「등록됨」처럼 보이는데 쓸 수 없는 값이 저장되던 것을 가입 전에 알려 준다.
  const regJuminDigits = ((document.getElementById("regJuminNoInline") || {}).value || "").replace(/[^0-9]/g, "");
  if (regJuminDigits && regJuminDigits.length !== 13) {
    _showRegErr("주민번호는 숫자 13자리로 입력해 주세요. (소득신고 정보는 비워 두고 나중에 내정보에서 넣어도 돼요.)");
    document.getElementById("regJuminNoInline").focus();
    return;
  }
  if (!agree) {
    _showRegErr("개인정보 수집·이용에 동의해주세요.");
    return;
  }
  if (!APP_CONFIG.GAS_WEB_APP_URL) {
    _showRegErr("잠시 후 다시 시도해 주세요.");
    return;
  }

  // ── 검증 통과 → 확인 모달 표시 ──
  const phone = "010" + p1 + p2;
  const phoneFmt = "010-" + p1 + "-" + p2;
  _pendingRegData = { name, phone, p1, p2, kakaoId };
  _showRegConfirm(name, phoneFmt, kakaoId);
}

// ★ 결정 449 M7 — 가입 때 넣은 소득신고 정보 저장. 성공이면 true, 서버 거절·끊김·12초 초과면 false(무한 대기 없음).
async function _saveRegisterIncome(phone8, incomeName, jumin) {
  const incP = { action: "saveIncomeInfo", phone8, incomeName, jumin };
  let timer = null;
  const work = (async () => {
    let r;
    try { r = await gasPost(incP); } catch (_) { r = await gasGet(incP); }
    return !!(r && r.ok);
  })().catch(() => false);
  const limit = new Promise((resolve) => { timer = setTimeout(() => resolve(false), 12000); });
  try { return await Promise.race([work, limit]); } finally { clearTimeout(timer); }
}

// ★ 결정 449 M7 — 저장 실패 안내: 화면 가운데 창을 **저절로 닫히지 않게**(duration 0) 띄우고, 확인을 누를 때까지 기다린다.
//   (토스트·콘솔은 가입 직후 화면이 바뀌면 지나가 버려 리뷰어가 다시 넣어야 하는지 모른다.)
function _regIncomeFailNotice() {
  showCenterAlert("소득 정보는 저장하지 못했어요 — 내정보에서 다시 넣어 주세요", 0);
  return new Promise((resolve) => {
    const t = setInterval(() => {
      if (!document.getElementById("_centerAlertOverlay")) { clearInterval(t); resolve(); }
    }, 250);
  });
}

// 실제 서버 전송 (확인 버튼 클릭 후 호출)
async function _submitRegister(name, phone, p1, p2, kakaoId) {
  const btn = document.getElementById("btnRegisterInline");
  btn.disabled  = true;
  btn.innerHTML = '<i class="fas fa-circle-notch fa-spin"></i> 등록 중...';
  _clearRegErr();

  try {
    let data;
    try {
      data = await gasPost({ action: "registerReviewer", name, phone, consent: "true", kakaoId });
    } catch (_) {
      data = await gasGet({ action: "registerReviewer", name, phone, consent: "true", kakaoId });
    }

    if (data && data.ok) {
      const regPhone8 = (p1 + p2).slice(-8);
      showToast("등록 완료! 자동 로그인합니다.", "success");
      const login = await gasGet({ action: "verifyReviewer", name, phone8: regPhone8 });
      if (!login?.ok || !login.reviewerToken) throw new Error(login?.error || "등록 후 로그인 세션을 발급하지 못했습니다.");
_saveAuthSession(login.name || name, true, true, login.phone8 || regPhone8, login.reviewerToken);

      // ★ 결정 449 M7 — 소득정보 저장이 **끝난 뒤에** 내정보를 그린다(종전엔 내정보 조회가 먼저 나가 방금 넣은 소득명의·주민번호가
      //   「미등록」으로 보였다). 실패는 콘솔이 아니라 확인을 누를 때까지 남는 안내로 알린다(곧 떠나는 길에서도 안내를 읽고 떠난다).
      const regIncomeNameInl = (document.getElementById("regIncomeNameInline")?.value || "").trim();
      const regJuminInl = (document.getElementById("regJuminNoInline")?.value || "").replace(/[^0-9]/g, "");
      let incomeFailed = false;
      if (regIncomeNameInl || regJuminInl) {
        incomeFailed = !(await _saveRegisterIncome(regPhone8, regIncomeNameInl, regJuminInl));
      }
      if (!_authDoneDest()) _applyLoginUI(name);   // ★ 결정 417 — 곧 떠날 화면이면 옛 검색 화면을 그리지 않는다(아래에서 홈·공고로)
      if (incomeFailed) await _regIncomeFailNotice();

      const ni = document.getElementById("nameInput");
      if (ni) ni.value = name;

      // ★ 결정 417 — 등록을 마치면 옛 검색 화면이 아니라 리뷰어 홈(또는 가입하러 떠나온 공고)으로.
      if (_authDoneDest()) {
        if (_authDoneLeave()) return;
      }
      await doSearch();
    } else if (data && (data.reason === "phone_registered_as_sub_account" || data.reason === "phone_registered_other_name")) {
      // 결정 226 C — 같은 번호는 이미 등록된 이름으로만 쓴다. 로그인 탭으로 옮겨 번호(·서버가 알려준 이름)를 채우고 안내를 그 탭에 띄운다
      //   (Codex P2 — 등록 탭에만 띄우면 탭을 옮기는 순간 안내가 지워진다).
      const _regMsg = data.error || (data.reason === "phone_registered_as_sub_account"
        ? "다른 리뷰어의 타계정으로 이미 등록된 번호입니다."
        : "이미 가입된 번호입니다. 로그인 탭에서 가입한 이름으로 로그인해주세요.");
      _switchAuthTab("login");
      const loginPhoneEl = document.getElementById("loginPhoneInput");
      if (loginPhoneEl) loginPhoneEl.value = p1 + p2;
      const loginNameEl = document.getElementById("loginNameInput");
      if (loginNameEl && data.registeredName) loginNameEl.value = data.registeredName;
      _showLoginErr(_regMsg);
    } else if (data && data.isDuplicate) {
      // 중복 전화번호 → 로그인 탭으로 자동 전환 + 전화번호 pre-fill
      _showRegErr("이미 등록된 전화번호입니다. 로그인 탭에서 로그인해주세요.");
      setTimeout(() => {
        _switchAuthTab("login");
        // 전화번호 8자리 pre-fill
        const loginPhoneEl = document.getElementById("loginPhoneInput");
        if (loginPhoneEl) {
          loginPhoneEl.value = p1 + p2;
        }
        // 이름 입력 필드에 포커스
        const loginNameEl = document.getElementById("loginNameInput");
        if (loginNameEl) loginNameEl.focus();
      }, 900);
    } else {
      _showRegErr((data && (data.error || data.message)) || "등록 중 오류가 발생했습니다.");
    }
  } catch (e) {
    _showRegErr(_rvFail("등록하지 못했어요", e));
  } finally {
    btn.disabled  = false;
    btn.innerHTML = '<i class="fas fa-user-plus"></i> 리뷰어 등록하기';
  }
}

/* ── GAS 워밍업 핑 ──────────────────────────────────────────
   페이지 로드 직후 GAS 인스턴스를 미리 깨워 콜드스타트 제거.
   fire-and-forget: 응답을 기다리지 않고 병렬 실행.
   action=indexStatus → doGet에 등록된 부작용 없는 경량 액션 사용.
   ──────────────────────────────────────────────────────────── */
function _warmUpGas() {
  // ★ [Node.js 이관] GAS 워밍업 대신 API 서버 헬스체크로 대체
  if (typeof API_BASE_URL === 'undefined' || !API_BASE_URL) return;
  fetch(API_BASE_URL + '/health', { method: 'GET', mode: 'cors' })
    .catch(() => {}); // 실패해도 무시
}

/* ── 초기화 ── */
document.addEventListener("DOMContentLoaded", () => {
  _warmUpGas(); // ★ 콜드스타트 방지: 가장 먼저 실행
  _bindRegConfirmEvents(); // 등록 확인 모달 이벤트 바인딩
  hideLoading();
  bindEnter();
  bindDragDrop();
  bindPasteUpload();
  // ★ mode=form / s= 파라미터 감지 → 구매양식 전용 화면 진입
  if (initOrderFormMode()) return; // 구매양식 모드이면 이후 일반 초기화 스킵

  // ★ 구 search.html 메인(screenSearch = "아이에이리뷰" 리뷰내역 화면)은 더 이상 리뷰어 홈이 아니다.
  //   리뷰어 홈은 index.html(=/)로 일원화 → 일반 진입은 무조건 메인으로 리다이렉트.
  //   예외(계속 search.html 사용): ① 리뷰어 등록(#register), ② 관리자 바이패스(이름검색),
  //   ③ index.html 리뷰카드에서 넘어온 직접 제출(iad_direct_submit_items).
  //      ★ 결정 413 — 또는 그 제출 화면을 새로고침(이어서 보기 칸 iad_direct_submit_keep_v1 — 같은 리뷰어·시간 안인지는 _consumeDirectSubmitItems 가 본다).
  //   (구매양식 form 모드는 위 initOrderFormMode()에서 이미 return 되어 여기 도달 안 함)
  const _hasAdminSession = (() => { try { const exp = Number(sessionStorage.getItem(ADMIN_BYPASS_KEY) || 0); return Date.now() < exp; } catch(_){return false;} })();
  const _isRegisterMode = location.hash === "#register";
  const _hasHandoff = (() => { try { return !!sessionStorage.getItem("iad_direct_submit_items"); } catch(_){return false;} })();
  const _hasKeep = (() => { try { return !!sessionStorage.getItem("iad_direct_submit_keep_v1"); } catch(_){return false;} })();
  const _hasDirectSubmit = _hasHandoff || _hasKeep;
  window._rvKeepOnly = !_hasHandoff && _hasKeep;
  if (!_hasAdminSession && !_isRegisterMode && !_hasDirectSubmit) {
    window.location.replace("/");
    return;
  }
  // ★ 결정 413 — 등록·관리자 화면은 이어서 보기 칸만으로 화면을 가리지 않는다(머리 스크립트가 숨겼으면 바로 보인다).
  if (window._rvKeepOnly && (_isRegisterMode || _hasAdminSession)) _revealBodyIfHidden();

  // 일반 모드: 검색 화면 활성화
  showScreen("screenSearch");

  // ★ #register 해시로 진입 시 등록 탭 자동 활성화
  if (_isRegisterMode) {
    _switchAuthTab("register");
  }
  // ★ GAS URL 자동 부트스트랩
  // BOOTSTRAP_GAS_URL이 없으면 localStorage → GAS PropertiesService 순서로 조회
  bootstrapGasUrl();

  // ★ Phase 1-2: 공지 배너 로드 (비동기, 실패 무시)
  _loadNoticeBanner();

  // ★ 관리자 세션 감지 → 바이패스 모드 (먼저 체크)
  // 단, #register 모드일 때는 등록 화면을 보여줘야 하므로 바이패스 스킵
  const isAdminMode = _isRegisterMode ? false : _checkAdminBypass();

  // ★ 리뷰어 로그인 세션 복원 (관리자 모드가 아닐 때만, #register 모드도 스킵)
  //   비동기 예외가 body 숨김을 남기지 않도록 catch에서 강제 노출(백지 방지).
  if (!isAdminMode && !_isRegisterMode) {
    Promise.resolve(_restoreReviewerSession()).catch((e) => {
      console.error("[restoreSession] 예외:", e && e.message);
      _revealBodyIfHidden();
    });
  }

  // ── 창 크기 변경 시 sticky 위치 재보정 ──
  window.addEventListener("resize", () => _fixStickyPositions());
});

/**
 * GAS URL 자동 로드 순서:
 * 1. BOOTSTRAP_GAS_URL 하드코딩값 → 있으면 즉시 사용
 * 2. localStorage 저장값 → 있으면 그 URL로 GAS getAppUrl 호출해서 최신값 확인
 * 3. 둘 다 없으면 gasNotSet 배너 표시
 */
async function bootstrapGasUrl() {
  // ★ [Node.js 이관] GAS URL 부트스트랩 → API_BASE_URL 헬스체크로 대체
  if (APP_CONFIG.GAS_WEB_APP_URL) {
    hide("gasNotSet");
    // 백그라운드로 API 서버 상태 확인 (GAS getAppUrl 대신)
    try {
      const res = await fetch((typeof API_BASE_URL !== 'undefined' ? API_BASE_URL : APP_CONFIG.GAS_WEB_APP_URL) + '/health');
      if (res.ok) {
        const json = await res.json();
        console.log("[bootstrap] API 서버 상태:", json.ok ? "정상" : "오류");
      }
    } catch (_) { /* 서버 연결 실패는 무시 */ }
    return;
  }
  // 2) URL이 전혀 없는 경우 → gasNotSet 배너 표시
  show("gasNotSet");
}

function bindEnter() {
  const el = document.getElementById("nameInput");
  if (el) el.addEventListener("keydown", e => { if (e.key === "Enter") doSearch(); });
}

/* ── 스크린 전환 ── */
// 화면별 타이틀 정의
const SCREEN_TITLES = {
  screenSearch:       "아이에이리뷰",
  screenSubmit:       "리뷰제출",
  screenOrderForm:    "구매양식"
};
function showScreen(id) {
  _preSubmitGen++;   // ★ 결정 406 후속 — 화면이 바뀌면 기다리던 제출은 무효
  _rvFailNoticeClear();   // ★ 결정 410
  document.querySelectorAll(".screen").forEach(s => {
    s.classList.remove("active");
    s.style.display = "none";
  });
  const target = document.getElementById(id);
  if (!target) return;
  target.classList.add("active");
  target.style.display = "flex";
  window.scrollTo({ top: 0, behavior: "instant" });

  // ── 화면별 타이틀 동적 변경 ──
  // ★ 구매양식 단축링크 진입 시(_pendingOrderForm) screenSearch 타이틀 덮어쓰기 방지
  if (id === "screenSearch" && window._pendingOrderForm) return;
  const title = SCREEN_TITLES[id];
  if (title) {
    document.title = title;
    // 각 화면 헤더 h1 업데이트
    const el = {
      screenSearch:    document.getElementById("searchTitle"),
      screenSubmit:    document.getElementById("submitTitle"),
      screenOrderForm: document.getElementById("orderFormTitle"),
    }[id];
    if (el) el.textContent = title;
  }
}

function backToSearch() {
  // ★ 직접 제출 모드(index.html에서 진입)인 경우 홈으로 돌아감
  //   ★ 결정 413 — 사진·비고가 있으면 한 번 묻고, 새 칸으로 홈을 열지 않고 들어온 칸(홈)으로 되돌아간다.
  if (window._enteredFromDirectSubmit) {
    _rvLeaveAsk();
    return;
  }
  S.selectedRow  = null;
  S.selectedRows = [];
  S.files        = [];
  S.filesByIdx   = {};
  S.memoByIdx    = {};
  renderPreviews();
  const memoEl = document.getElementById("memoTxt");
  if (memoEl) memoEl.value = "";
  // 다건 슬롯 제거
  const slotsWrap = document.getElementById("mrSlotsWrap");
  if (slotsWrap) slotsWrap.remove();
  const singleDrop = document.getElementById("dropZone");
  const singleMemo = document.querySelector(".memo-wrap");
  if (singleDrop) singleDrop.style.display = "";
  if (singleMemo) singleMemo.style.display = "";
  const pw = document.getElementById("mrProgressWrap");
  if (pw) pw.classList.remove("show");
  showScreen("screenSearch");
}

/* ── 검색 결과 클라이언트 캐시 ───────────────────────────────
   동일 검색어의 재요청을 GAS 호출 없이 즉시 반환.
   TTL: 5분 (페이지 이탈 시 자연 소멸).
   캐시 무효화: 리뷰 제출 성공 시 해당 검색어 캐시 삭제.
   ─────────────────────────────────────────────────────────── */
const _SEARCH_CACHE     = new Map(); // key: 검색어(소문자trim), value: { results, ts }
const _SEARCH_CACHE_TTL = 5 * 60 * 1000; // 5분

/** 캐시 저장 */
function _setCachedSearch(q, results) {
  _SEARCH_CACHE.set(q, { results, ts: Date.now() });
}
/** 캐시 조회 — 유효하면 results 배열 반환, 만료/없으면 null */
function _getCachedSearch(q) {
  const hit = _SEARCH_CACHE.get(q);
  if (!hit) return null;
  if (Date.now() - hit.ts > _SEARCH_CACHE_TTL) { _SEARCH_CACHE.delete(q); return null; }
  return hit.results;
}
/** 캐시 전체 초기화 (리뷰 제출 등 데이터 변경 시 호출) */
function _clearSearchCache() {
  _SEARCH_CACHE.clear();
}

/* ── 검색 ── */
async function doSearch() {
  const q     = document.getElementById("nameInput").value.trim();
  const phone8 = (_authState && _authState.phone8) ? _authState.phone8 : "";

  // ★ phone8이 있으면 이름 없이도 검색 가능 (인애드명 ≠ 수취인명 케이스)
  // 예) '황보미'로 등록했지만 수취인이 '강민석'인 경우 → phone8만으로 조회
  if (!phone8 && (!q || q.length < 2)) {
    showToast("이름을 2글자 이상 입력하세요.", "warning"); return;
  }
  if (!APP_CONFIG.GAS_WEB_APP_URL) {
    showToast("GAS URL을 먼저 설정해주세요.", "error"); return;
  }
  hide("resultsSection");
  hide("noResultView");
  hide("gasNotSet");

  // ★ Phase 1-2: 블랙리스트 체크 (이름이 있는 경우에만)
  const blBanner = document.getElementById("blacklistBanner");
  if (blBanner) blBanner.style.display = "none";
  if (q.length >= 2) {
    try {
      const blData = await gasGet({ action:"blacklist", action2:"check", name: q });
      if (blData && blData.isBlacklisted) {
        const reasonEl = document.getElementById("blacklistBannerReason");
        let reasonTxt = "관리자에게 문의하세요.";
        if (blData.reason) reasonTxt = "사유: " + blData.reason;
        if (blData.date)   reasonTxt += " (" + blData.date + ")";
        if (reasonEl) reasonEl.textContent = reasonTxt;
        if (blBanner) blBanner.style.display = "block";
        return; // 블랙리스트면 검색 차단
      }
    } catch(_) { /* 블랙리스트 체크 실패해도 검색은 계속 */ }
  }

  // ★ 캐시 HIT: phone8도 함께 일치 확인
  const qKey   = (q || "__phone__").toLowerCase() + (phone8 ? "|"+phone8 : "");
  const cached = _getCachedSearch(qKey);
  if (cached) {
    if (cached.length === 0) { _showNoResult(false); } else { renderResults(cached); }
    return;
  }

  startProgress();
  try {
    // ★ phone8을 함께 전달 → 동명이인 구분 + 인애드명≠수취인명 fallback
    const searchParams = { action: "searchAll", query: q };
    if (phone8) searchParams.phone8 = phone8;
    const data    = await gasGet(searchParams);
    stopProgress();
    // ★ 결정 497 — gasGet 은 끊김·시간 초과·서버 오류·로그인 만료에도 던지지 않고 {ok:false,error} 를 돌려준다.
    //   종전에는 results 가 없으니 빈 목록으로 보고 「아직 참여 내역이 없습니다」를 띄우고, 그 빈 결과를 5분 캐시에까지 넣었다(점검 2026-12-04).
    if (_searchFailed(data)) { _showSearchFail(data, doSearch); return; }
    const results    = data.results;
    const wasExpired = !!data.wasExpired; // ★ 인덱스 만료 후 재빌드 여부

    // ★ wasExpired 시 캐시 저장 안 함 (재빌드 직후라 재검색 유도)
    if (!wasExpired) _setCachedSearch(qKey, results);

    if (results.length === 0) {
      _showNoResult(wasExpired); // ★ 상황별 안내 분기
    } else {
      renderResults(results);
    }
  } catch (err) {
    stopProgress();
    _showSearchFail(err, doSearch);   // ★ 결정 497 — 개발자 말(「GAS URL을 확인…」·영어 원문) 대신 쉬운 말 한 벌
    if (!APP_CONFIG.GAS_WEB_APP_URL) show("gasNotSet");
  }
}

/* ★ 결정 497 — 참여 내역 검색 실패 = 「불러오지 못했어요」 + [다시 검색] (「아직 참여 내역이 없습니다」로 위장 금지 · 캐시 금지).
 *   gasGet 은 실패에도 던지지 않는다({ok:false, error, networkError|timeout|badResponse}) — 결과 배열이 없으면 실패다.
 *   문장 = _rvFail(결정 473 · 원래 코드 숨김) · 안내는 가운데 창(showToast error → apiErrorDialog) + 화면 자리에도 실패 표시. */
function _searchFailed(data) { return !data || typeof data !== "object" || data.ok === false || !Array.isArray(data.results); }
function _showSearchFail(src, retry) {
  cancelAutoRetry();
  const view = document.getElementById("noResultView");
  const msgEl = document.getElementById("noResultMsg");
  const subEl = document.getElementById("noResultSub");
  const notice = document.getElementById("indexRebuildNotice");
  const why = _rvFail("", src, "잠시 후 다시 시도해 주세요.");
  if (msgEl) msgEl.textContent = "참여 내역을 불러오지 못했어요";
  if (subEl) subEl.textContent = why;
  if (notice) notice.style.display = "none";
  const ic = view && view.querySelector(":scope > i");
  if (ic) ic.className = "fas fa-exclamation-circle";
  let btn = document.getElementById("searchFailRetry");
  if (!btn && view) {
    btn = document.createElement("button");
    btn.id = "searchFailRetry"; btn.type = "button"; btn.className = "btn-primary search-fail-retry";
    btn.innerHTML = '<i class="fas fa-redo" aria-hidden="true"></i> 다시 검색';
    btn.addEventListener("click", () => { _searchFailReset(); hide("noResultView"); (btn._retry || doSearch)(); });
    if (subEl) subEl.after(btn); else view.appendChild(btn);
  }
  if (btn) { btn.hidden = false; btn._retry = typeof retry === "function" ? retry : doSearch; }
  hide("resultsSection");
  show("noResultView");
  showToast(_rvFail("참여 내역을 불러오지 못했어요", src), "error");
}
/** 실패 표시를 걷는다(정상 「없음」·결과 화면으로 돌아갈 때) */
function _searchFailReset() {
  const btn = document.getElementById("searchFailRetry"); if (btn) btn.hidden = true;
  const ic = document.querySelector("#noResultView > i"); if (ic) ic.className = "fas fa-clipboard-list";
}

/* ── 인덱스 만료 안내 & 자동 재시도 ── */
let _autoRetryTimer = null;
let _autoRetryCount = 0;

/** ★ 타임아웃 시 전용 재시도 UI (인덱스 갱신 안내가 아닌 짧은 재시도) */
function _showTimeoutRetry() {
  const msgEl  = document.getElementById("noResultMsg");
  const subEl  = document.getElementById("noResultSub");
  const notice = document.getElementById("indexRebuildNotice");
  const retry  = document.getElementById("autoRetryNotice");

  cancelAutoRetry();

  if (msgEl) msgEl.textContent  = "서버 응답 대기 중...";
  if (subEl) subEl.textContent  = "서버가 잠시 바쁩니다. 곧 자동으로 다시 검색합니다.";
  if (notice) notice.style.display = "none"; // 인덱스 갱신 안내는 숨김
  if (retry)  retry.style.display  = "";
  show("noResultView");
  _startAutoRetry(5); // 5초 후 자동 재시도 (기존 20초→5초로 단축)
}

function _showNoResult(wasExpired) {
  _searchFailReset();   // ★ 결정 497 — 앞선 실패 표시(아이콘·[다시 검색])를 걷는다
  // 기본 메시지 초기화
  const msgEl  = document.getElementById("noResultMsg");
  const subEl  = document.getElementById("noResultSub");
  const notice = document.getElementById("indexRebuildNotice");
  const retry  = document.getElementById("autoRetryNotice");

  // 이전 타이머 취소
  cancelAutoRetry();

  if (wasExpired) {
    // 인덱스 재빌드 후 결과 없음 → 안내 + 자동 재시도
    if (msgEl) msgEl.textContent  = "인덱스를 새로 갱신했습니다";
    if (subEl) subEl.textContent  = "인덱스를 새로 만들었습니다. 잠시 후 자동으로 재검색됩니다.";
    if (notice) notice.style.display = "";
    if (retry)  retry.style.display  = "";
    _startAutoRetry(20); // 20초 카운트다운 후 자동 재시도
    showToast("🔄 동기화 완료. 20초 후 자동으로 다시 검색합니다.", "warning", 5000);
  } else {
    // 정상 인덱스, 진짜 결과 없음
    if (msgEl) msgEl.textContent  = "아직 참여 내역이 없습니다";
    if (subEl) subEl.textContent  = "신규 캠페인이 배정되면 이곳에 표시됩니다";
    if (notice) notice.style.display = "none";
    if (retry)  retry.style.display  = "none";
  }
  show("noResultView");
}

function _startAutoRetry(sec) {
  _autoRetryCount = sec;
  const cdEl = document.getElementById("autoRetryCountdown");
  if (cdEl) cdEl.textContent = sec;

  _autoRetryTimer = setInterval(() => {
    _autoRetryCount--;
    if (cdEl) cdEl.textContent = _autoRetryCount;
    if (_autoRetryCount <= 0) {
      cancelAutoRetry();
      doSearch(); // 자동 재시도
    }
  }, 1000);
}

function cancelAutoRetry() {
  if (_autoRetryTimer) {
    clearInterval(_autoRetryTimer);
    _autoRetryTimer = null;
  }
  const retry = document.getElementById("autoRetryNotice");
  if (retry) retry.style.display = "none";
}

/* ── 진행 애니메이션 ── */
let _progressTimer = null;
function startProgress() {
  const wrap = document.getElementById("searchProgress");
  const bar  = document.getElementById("progressBar");
  const txt  = document.getElementById("progressText");
  show(wrap, "block");
  bar.style.width = "0%";
  let pct = 0;
  _progressTimer = setInterval(() => {
    pct = pct < 70 ? pct + 5 : pct < 90 ? pct + 1 : pct;
    bar.style.width = pct + "%";
    const msgs = ["인덱스 검색 중...", "결과 취합 중...", "거의 다 됐어요...", "잠시만요..."];
    txt.textContent = msgs[Math.floor(pct / 25)] || "검색 중...";
  }, 150);
}
function stopProgress() {
  if (_progressTimer) { clearInterval(_progressTimer); _progressTimer = null; }
  const bar  = document.getElementById("progressBar");
  const wrap = document.getElementById("searchProgress");
  if (bar) bar.style.width = "100%";
  setTimeout(() => hide(wrap), 400);
}

/* ── 결과 렌더링 ── */

/**
 * item.row 에서 상품명·옵션 값을 추출해 표시용 문자열 반환
 * - "상품" 포함 헤더 → 상품명
 * - "옵션" / "option" 포함 헤더 → 옵션1, 옵션2, ... (순서대로)
 * 반환: { product: "젤리스틱", options: ["100포"] }  (없으면 빈문자/빈배열)
 */
function extractProductOption(row) {
  if (!row || typeof row !== "object") return { product: "", options: [] };
  const entries = Object.entries(row);
  let product = "";
  const options = [];
  // 상품 헤더: "상품" 포함 (단, "상품명"은 tcDisplayName과 중복이므로 표시 포함)
  for (const [k, v] of entries) {
    const kl = k.trim().toLowerCase();
    if (!kl || kl.startsWith("_")) continue;
    if (!product && kl.includes("상품")) {
      const val = String(v || "").trim();
      if (val) product = val;
    }
  }
  // 옵션 헤더: "옵션" 또는 "option" 포함 헤더를 원래 key 순서대로 수집
  for (const [k, v] of entries) {
    const kl = k.trim().toLowerCase();
    if (!kl || kl.startsWith("_")) continue;
    if (kl.includes("옵션") || kl.includes("option")) {
      const val = String(v || "").trim();
      if (val) options.push({ header: k.trim(), value: val });
    }
  }
  return { product, options };
}

function renderResults(results) {
  const section = document.getElementById("resultsSection");
  const list    = document.getElementById("resultsList");
  // 리뷰를 먼저 끝내고 영수증을 나중에 내는 정상 흐름도 검색 결과에서 다시 열려야 한다.
  const pending = results.filter(item => !item.isSubmitted || _isReceiptPendingItem(item));

  document.getElementById("resultsCount").textContent = `${pending.length}건`;
  list.innerHTML = "";

  if (pending.length === 0) {
    _showNoResult(false);
    hide(section);
    return;
  }

  // ★ C안: 같은 번호로 여러 이름(본계정+타계정)의 참여가 함께 조회되는 경우 안내
  //   (예: 같은 폰번호로 김정곤/정영민 2개 계정 → 두 이름 참여가 한 번에 표시됨)
  const _distinctNames = [...new Set(
    pending.map(i => (i.displayName || "").trim()).filter(Boolean)
  )];
  if (_distinctNames.length > 1) {
    const banner = document.createElement("div");
    banner.className = "result-multiname-notice";
    banner.style.cssText = "display:flex;align-items:flex-start;gap:8px;margin:0 0 10px;padding:10px 12px;background:#EFF6FF;border:1px solid #BFDBFE;border-radius:10px;font-size:.8rem;color:#1E40AF;line-height:1.5";
    banner.innerHTML =
      '<i class="fas fa-users" style="margin-top:2px;flex-shrink:0"></i>' +
      '<div>같은 전화번호로 <b>' + _distinctNames.length + '개 이름</b>의 참여가 함께 조회됩니다 — ' +
      _distinctNames.map(n => '<b>' + escHtml(n) + '</b>').join(", ") +
      '<br><span style="color:#3B82F6">본인 이름의 작업을 확인 후 제출하세요.</span></div>';
    list.appendChild(banner);
  }

  // ★ 다건 그룹핑: 【같은 이름 + 같은 인덱스(sheetId+tabName)】 기준으로만 묶기
  //   → 서로 다른 캠페인(탭)에 같은 이름이 있어도 절대 합치지 않음
  const groups = new Map(); // key: "displayName|sheetId|tabName" → items[]
  pending.forEach(item => {
    const name    = (item.displayName || "이름 없음").trim();
    const sid     = (item.sheetId     || "").trim();
    const tab     = (item.tabName     || "").trim();
    // 영수증만 남은 완료 행은 단건으로 연다. 미제출 다건 묶음과 합치면 슬롯×행 화면이 없어
    // 어느 참여 건의 영수증인지 고를 수 없다.
    const receiptSuffix = _isReceiptPendingItem(item) ? "\x00receipt\x00" + String(item.rowIndex) : "";
    const key     = name + "\x00" + sid + "\x00" + tab + receiptSuffix; // null구분자로 key 구성
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  });

  groups.forEach((items, groupKey) => {
    const name     = groupKey.split("\x00")[0]; // displayName 부분만 추출
    const isSingle = items.length === 1;

    if (isSingle) {
      // ── 단건: [날짜] [표시명/탭명] 옵션:옵션명 형식 ──
      const item = items[0];
      const roundBadge = item.round
        ? `<span style="display:inline-block;font-size:.6rem;font-weight:700;padding:1px 6px;border-radius:10px;background:#e8f1fe;color:#1b64da;border:1px solid #cce0fb;margin-left:4px;vertical-align:middle">${escHtml(item.round)}</span>`
        : "";

      // ★ 참여작업명: [날짜] [표시명(없으면 탭명)] [옵션:옵션명]
      const taskDate = item.startDate || "";
      const taskName = item.tcDisplayName || item.tabName || item.campaignName || "";
      const optionName = item.productName || "";
      const taskParts = [];
      if (taskDate) taskParts.push(taskDate);
      if (taskName) taskParts.push(taskName);
      if (optionName) taskParts.push(`옵션:${optionName}`);
      const taskLabel = taskParts.join(" ");

      const productHtml = taskLabel
        ? `<div class="result-name result-product-name">${escHtml(name)}${roundBadge}</div>
           <div class="result-product-label">${escHtml(taskLabel)}</div>`
        : `<div class="result-name result-product-name">${escHtml(name)}${roundBadge}</div>
           <div class="result-product-label result-product-empty">참여 작업 정보 없음</div>`;
      const card = document.createElement("div");
      const receiptPending = _isReceiptPendingItem(item);
      card.className = "result-card";
      card.innerHTML = `
        <div class="result-avatar"></div>
        <div class="result-body">${productHtml}</div>
        <div class="result-right">
          ${typeof _dlChipHtml === "function" ? _dlChipHtml(item) : ""}<span class="status-badge status-pending">${receiptPending ? '현금영수증 미제출' : '미제출'}</span>
          <i class="fas fa-chevron-right result-chevron"></i>
        </div>`;
      card.addEventListener("click", () => openSubmitMulti(items));
      list.appendChild(card);

    } else {
      // ── 다건: 그룹 카드 (같은 인덱스 내 다건 참여만 묶임) ──
      const groupCard = document.createElement("div");
      groupCard.className = "result-group-card";

      // ★ 그룹 헤더: [표시명/탭명]
      const campLabel = items[0].tcDisplayName || items[0].tabName || items[0].campaignName || "";

      // 각 항목 라인: [날짜] [표시명/탭명] 옵션:옵션명
      const itemLines = items.map((item) => {
        const taskDate = item.startDate || "";
        const taskName = item.tcDisplayName || item.tabName || item.campaignName || "";
        const optionName = item.productName || "";
        const roundTxt = item.round ? ` · ${item.round}` : "";
        const taskParts = [];
        if (taskDate) taskParts.push(taskDate);
        if (taskName) taskParts.push(taskName);
        if (optionName) taskParts.push(`옵션:${optionName}`);
        const taskLabel = taskParts.join(" ") || "작업 정보 없음";
        return `<div class="result-group-item">
          <i class="fas fa-box" style="color:var(--p);font-size:.72rem;flex-shrink:0"></i>
          <span class="result-group-item-label">${escHtml(taskLabel)}${escHtml(roundTxt)}</span>
          ${typeof _dlChipHtml === "function" ? _dlChipHtml(item) : ""}<span class="result-group-item-badge">미제출</span>
        </div>`;
      }).join("");

      groupCard.innerHTML = `
        <div class="result-group-header">
          <i class="fas fa-user-circle" style="font-size:1.4rem;color:var(--p);flex-shrink:0"></i>
          <div style="flex:1;min-width:0">
            <div class="result-group-name">${escHtml(name)}</div>
            ${campLabel ? `<div style="font-size:.68rem;color:var(--t3);margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escHtml(campLabel)}</div>` : ""}
          </div>
          <span class="result-group-badge"><i class="fas fa-layer-group"></i> ${items.length}건 동시제출</span>
          <i class="fas fa-chevron-right" style="color:var(--t3);font-size:.8rem;flex-shrink:0"></i>
        </div>
        <div class="result-group-items">${itemLines}</div>`;
      groupCard.addEventListener("click", () => openSubmitMulti(items));
      list.appendChild(groupCard);
    }
  });

  show(section);
}

/* ★ 결정 422 — 네이버예약리뷰 리뷰 마감 날·전날 안내(「오늘 마감」/「내일 마감」).
   글자·날짜 판정은 서버(search.service → bookingSlots.reviewerDeadlineView · 서버 KST) 한 곳 — 화면은 받은 글자를 그리기만 한다.
   ★ 표시만 — 마감이 지나도 제출은 그대로 열린다(사용자 확정 2026-11-25). 글자가 없으면(일반 리뷰·옛 서버) 아무것도 그리지 않는다. */
function _dlChipHtml(item) {
  const n = item && item.reviewDeadlineNotice;
  if (!n || (item && item.isSubmitted)) return "";
  return `<span class="dl-chip${item.reviewDeadlineState === "today" ? " today" : ""}">${escHtml(n)}</span>`;
}
/** 제출 화면 맨 위 한 줄 — 「[오늘 마감] 리뷰 마감 11/25 (수)」. 홈 카드에서 넘겨받은 서버 글자 그대로(휴대폰 시계로 다시 세지 않는다).
 *  여러 건을 함께 낼 때는 안내가 있는 건만 작업 이름과 함께. 안내가 하나도 없으면 아무것도 그리지 않는다(종전 화면). */
function _renderDeadlineNotice(items) {
  const old = document.getElementById("submitDeadlineNotice");
  if (old) old.remove();
  const step1 = document.getElementById("step1");
  const list = (Array.isArray(items) ? items : []).filter(it => it && it.reviewDeadlineNotice && !it.isSubmitted);
  if (!step1 || !list.length) return;
  const md = (ymd) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || "")); if (!m) return "";
    return (+m[2]) + "/" + (+m[3]) + " (" + "일월화수목금토"[new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).getUTCDay()] + ")";
  };
  const box = document.createElement("div");
  box.id = "submitDeadlineNotice";
  box.className = "dl-notice";
  box.innerHTML = list.map(it => {
    const d = md(it.reviewDeadline);
    const who = items.length > 1 ? ` <span class="dl-who">· ${escHtml(it.tcDisplayName || it.productName || "")}</span>` : "";
    return `<div class="dl-line">${_dlChipHtml(it)}<span>리뷰 마감${d ? " <b>" + escHtml(d) + "</b>" : ""}</span>${who}</div>`;
  }).join("");
  step1.insertBefore(box, step1.firstChild);
}

/* ── 리뷰 제출 화면 (다건 통합) ── */
/**
 * items: Item 배열 (1건이면 [item], 다건이면 [item1, item2, ...])
 * 공통 진입점(옛 단건 openSubmit 은 2026-10-05 제거 — 결정 186 106번)
 */
function _dualSlotsForItem(item) {
  const slots=item?.captureSlots;
  if(!item?.purchaseConditionSnapshot && !item?.purchase_condition_snapshot) return slots;
  if(!Array.isArray(slots) || !slots.some(s=>s.key==='review'&&s.channel==='naver'&&s.role==='review') || !slots.some(s=>s.key==='slot2'&&s.channel==='coupang'&&s.role==='review')) throw Error('두 구매처 리뷰 정보를 불러오지 못했습니다. 새로고침해주세요.');
  return slots;
}
function openSubmitMulti(items) {
  try {
    items.forEach(_dualSlotsForItem);
    // 묶음(다건) 화면은 옛 업로드·완료 경로뿐이다 — 동시진행 주문은 그 길로 보내지 않는다.
    if (items.length > 1 && items.some(_dualReviewItem)) throw Error('동시진행 작업은 다른 작업과 묶어서 제출할 수 없습니다. 담당자에게 문의해주세요.');
    // ★ 결정 512 — 블로그체험단은 「구매평 캡처」 칸이 있어 건마다 따로 제출한다(묶음 화면은 캡처 한 칸뿐 — 서버는 구매평 캡처가 없으면 거절한다).
    if (items.length > 1 && typeof _isBlogItem === 'function' && items.some(it => _isBlogItem(it) && !it.isSubmitted)) throw Error('블로그체험단은 구매평 캡처가 있어서 한 건씩 제출해 주세요. 하나만 골라 주세요.');
  } catch(e) { showToast(_rvFail('', e),'error'); return; }
  S.selectedRows = items;
  S.selectedRow  = items[0];          // 하위 호환
  S.filesByIdx   = {};
  S.memoByIdx    = {};
  S.files        = [];
  S.filesBySlot  = {};                 // 캡처 슬롯별 파일 (슬롯 모드)
  S.step         = 1;
  // ★ 결정 511 — 포토사진 분배 카드(받은 사진 · 사진 준비 중 · 직접 찍은 사진). 한 줄 제출에서만 · 모듈이 없거나 서버가 모르면 아무것도 안 그린다.
  try { if (window.PhotoDist && typeof window.PhotoDist.load === 'function') window.PhotoDist.load(items); } catch (_) {}

  // ── 캡처 슬롯 모드 판정 ──
  //   단일 행 + 탭에 다중 캡처 슬롯(capture_slots, 2개 이상)이 설정된 경우만 슬롯 모드.
  //   (다중 행 선택 시에는 기존 행별 슬롯 UI를 유지 — MVP는 슬롯×행 매트릭스 미지원)
  const cs0 = items[0] && Array.isArray(items[0].captureSlots) ? _dualSlotsForItem(items[0]) : null;
  S.captureSlots = (items.length === 1 && cs0 && cs0.length > 1) ? cs0 : null;
  const receiptSlot = S.captureSlots && S.captureSlots.find(_csIsReceiptSlot);
  S.receiptStepMode = !!receiptSlot;
  _setReceiptStepMode(S.receiptStepMode);

  // 헤더 타이틀 — [날짜] [표시명/탭명] 옵션:옵션명
  const firstForTitle = items[0];
  const subtitleParts = [];
  if (firstForTitle.startDate) subtitleParts.push(firstForTitle.startDate);
  const subtitleName = firstForTitle.tcDisplayName || firstForTitle.tabName || firstForTitle.campaignName || "";
  if (subtitleName) subtitleParts.push(subtitleName);
  if (firstForTitle.productName) subtitleParts.push(`옵션:${firstForTitle.productName}`);
  document.getElementById("submitTitle").textContent    = "리뷰 캡처 제출";
  document.getElementById("submitSubtitle").textContent = subtitleParts.join(" ") || "";

  // 상품 URL (첫 번째 항목 기준)
  const firstItem = items[0];
  const link = document.getElementById("productLink");
  if (firstItem.productUrl) {
    link.href = firstItem.productUrl;
    show(link, "inline-flex");
    const strip = document.getElementById("productStrip");
    if (strip) {
      const thumbWrap = strip.querySelector(".thumb-wrap");
      const labelEl   = strip.querySelector(".product-label");
      const nameEl    = document.getElementById("productName");
      if (thumbWrap) thumbWrap.style.display = "none";
      if (labelEl)   labelEl.style.display   = "none";
      if (nameEl)    nameEl.style.display     = "none";
      strip.style.display = "";
    }
  } else {
    hide(link);
    const strip = document.getElementById("productStrip");
    if (strip) strip.style.display = "none";
  }

  // ★ 내 제출 현황 — "어느 건에 무엇을 냈는지"를 모르는 상태에서 새로 내는 것이
  //   중복 제출의 주된 원인이었다(실측). 정보 확인 그리드보다 **먼저** 보여준다.
  _renderMySubmitStatus(items);

  // STEP1: 다건 정보 확인 그리드 렌더
  _renderMultiInfoGrid(items);
  // ★ 결정 422 — 네이버예약리뷰 리뷰 마감 날·전날이면 STEP1 맨 위에 「오늘 마감」/「내일 마감」 한 줄(표시만 · 맨 앞에 끼워 넣어 순서 무관)
  if (typeof _renderDeadlineNotice === "function") _renderDeadlineNotice(items);

  // STEP2: 다건 이미지 슬롯 렌더
  _renderMultiImageSlots(items);

  // 이미 제출 경고 (1건이라도 있으면 표시)
  const anyDone = items.some(it => it.isSubmitted);
  const doneBox  = document.getElementById("alreadyDoneBox");
  const btnStep2 = document.getElementById("btnToStep2");
  const submitted0 = new Set(Array.isArray(firstItem.submittedSlots) ? firstItem.submittedSlots : []);
  const receiptPending = !!(receiptSlot && !submitted0.has(receiptSlot.key));
  doneBox.classList.toggle("hidden", !anyDone);
  doneBox.style.display = anyDone ? "" : "none";
  // 리뷰가 끝난 뒤에도 미제출 현금영수증만 추가할 수 있어야 한다.
  btnStep2.disabled = items.every(it => it.isSubmitted) && !receiptPending;

  // STEP1 버튼 텍스트: 다건이면 "N건 모두 맞습니다"
  btnStep2.innerHTML = receiptPending && firstItem.isSubmitted
    ? `<i class="fas fa-receipt"></i> 현금영수증 제출로 이동`
    : items.length > 1
    ? `<i class="fas fa-check"></i> ${items.length}건 모두 맞습니다`
    : `<i class="fas fa-check"></i> 맞습니다`;

  goStep(1);
  showScreen("screenSubmit");
}

/**
 * 내 제출 현황 — 이 작업에서 내가 참여한 건들과 각 건에 낸 사진·제출일.
 * ★ 줄 번호는 쓰지 않는다(관리용 번호) — 화면의 참여 순번 ①②③ + 상품(옵션)으로 가리킨다.
 * ★ 서버 변경 없이 이미 받은 목록(items)만 쓴다. 제출한 건이 하나도 없으면 그리지 않는다
 *   (첫 참여자에게 빈 상자를 보여줄 이유가 없다).
 */
function _renderMySubmitStatus(items) {
  const host = document.getElementById("infoGrid");
  if (!host || !host.parentNode) return;
  const id = "mySubmitStatus";
  const old = document.getElementById(id);
  if (old) old.remove();
  const list = Array.isArray(items) ? items : [];
  if (!list.some(it => it && it.isSubmitted)) return;   // 낸 것이 없으면 안내가 필요 없다
  // 결정 354 — 응답이 실어 준 빠른 길 서명(reviewThumb)을 먼저 넣는다(없으면 종전 구글 썸네일 그대로)
  if (window.DriveThumb && DriveThumb.seed) DriveThumb.seed(list.map(it => it && it.reviewThumb));

  const rowHtml = list.map((it, i) => {
    const label = escHtml(it.tcDisplayName || it.productName || "상품명 없음");
    const { options } = extractProductOption(it.row || {});
    const opt = options.length ? ` (${escHtml(options.map(o => o.value).filter(Boolean).join("/"))})` : "";
    const done = !!it.isSubmitted;
    const when = done ? _dupWhen(it.reviewFileAt) : "";
    /* ★ 34×44 로 그리는 자리라 원본(중앙값 276KB)을 받을 이유가 없다 — CDN 썸네일(js/drive-thumb.js).
       모듈이 없으면 종전 원본으로 접는다(URL 규칙 사본 0). */
    const _tu = it.reviewFileId ? `${API_BASE_URL}/api/drive/image/${encodeURIComponent(it.reviewFileId)}` : '';
    const thumb = (done && it.reviewFileId)
      ? `<img${window.DriveThumb ? DriveThumb.attrs(it.reviewFileId, 400, _tu) : ` src="${_tu}"`} alt=""
           style="width:34px;height:44px;object-fit:cover;border-radius:5px;border:1px solid #E5E7EB;flex:none">`
      : `<div style="width:34px;height:44px;border-radius:5px;background:#F1F3F7;flex:none"></div>`;
    return `<div style="display:flex;align-items:center;gap:9px;padding:8px 10px;border-bottom:1px solid #EEF1F5">
      ${thumb}
      <div style="flex:1;min-width:0">
        <div style="font-size:.79rem;font-weight:700">${i + 1}. ${label}${opt}</div>
        <div style="font-size:.72rem;color:#6B7280">${done ? (when ? escHtml(when) + " 제출" : "제출완료") : "아직 제출 전"}</div>
      </div>
      <span style="flex:none;font-size:.68rem;font-weight:800;border-radius:999px;padding:2px 9px;${done
        ? "background:#E5F3EE;color:#127A5E" : "background:#F1F3F7;color:#68717E"}">${done ? "제출완료" : "대기"}</span>
    </div>`;
  }).join("");

  const box = document.createElement("div");
  box.id = id;
  box.style.cssText = "margin-bottom:12px;border:1px solid #E5E7EB;border-radius:12px;overflow:hidden;background:#fff";
  box.innerHTML =
    `<div style="padding:9px 11px;background:#F8FAFC;border-bottom:1px solid #E5E7EB;font-size:.8rem;font-weight:800">`
    + `내 제출 현황 <span style="font-weight:600;color:#6B7280">— 이 작업에 참여한 ${list.length}건</span></div>`
    + rowHtml
    + `<div style="padding:9px 11px;background:#F1FBF4;border-top:1px solid #C4E8CE;font-size:.73rem;color:#14532D;line-height:1.5">`
    + `<b>건마다 다른 리뷰가 필요해요.</b> 이미 낸 사진·글과 같은 것을 다시 올리면 확인 요청을 받게 됩니다.</div>`;
  host.parentNode.insertBefore(box, host);
}

/** STEP1: 다건 정보 확인 그리드 (각 항목별 섹션 구분) */
function _renderMultiInfoGrid(items) {
  const grid = document.getElementById("infoGrid");
  grid.innerHTML = "";

  if (items.length === 1) {
    // 단건: 기존 방식
    renderInfoGrid(items[0].row, items[0].tcDisplayName || "");
    // ★ 폴백: row_json 공백 등으로 정보확인이 텅 비면(백지) item 상단 필드로 최소 정보 + 안내 표시
    if (!_infoGridHasData(grid)) grid.appendChild(_buildInfoFallback(items[0]));
    return;
  }

  items.forEach((item, idx) => {
    // 섹션 헤더
    const productLabel = item.tcDisplayName || item.productName || "상품명 없음";
    const { options } = extractProductOption(item.row || {});
    const optTxt = options.length > 0 ? ` (${options.map(o=>o.value).filter(Boolean).join("/")})` : "";

    const secHeader = document.createElement("div");
    secHeader.className = "mr-info-section";
    secHeader.innerHTML = `<div class="mr-info-section-header">
      <div class="mr-info-section-num">${idx+1}</div>
      <div class="mr-info-section-title">${escHtml(productLabel)}${escHtml(optTxt)}</div>
    </div>`;
    // 내부에 infoGrid div 추가
    const innerGrid = document.createElement("div");
    innerGrid.className = "info-grid";
    innerGrid.style.border = "none";
    innerGrid.style.borderRadius = "0";
    secHeader.appendChild(innerGrid);
    grid.appendChild(secHeader);

    // 기존 renderInfoGrid 로직을 inner에 적용
    _renderInfoGridInto(innerGrid, item.row, item.tcDisplayName || "");
    // ★ 폴백: 이 항목 정보가 비면 item 상단 필드로 최소 정보 표시
    if (!_infoGridHasData(innerGrid)) innerGrid.appendChild(_buildInfoFallback(item));
  });
}

/** 기존 renderInfoGrid 로직을 특정 el에 주입 (재사용) */
function _renderInfoGridInto(gridEl, row, tabDisplayName) {
  gridEl.innerHTML = "";
  // ── 임시로 infoGrid를 교체해서 renderInfoGrid를 재활용 ──
  const orig = document.getElementById("infoGrid");
  const origParent = orig.parentNode;
  // gridEl을 실제 DOM infoGrid 위치에 임시로 넣어서 renderInfoGrid 재사용
  orig.id = "__infoGrid_bak";
  gridEl.id = "infoGrid";
  try {
    renderInfoGrid(row, tabDisplayName);
  } finally {
    // ★ renderInfoGrid가 어떤 이유로 throw해도 id를 반드시 원복
    //   (#infoGrid 소실 → 이후 getElementById("infoGrid") 연쇄 실패 방지)
    gridEl.id = "";
    orig.id = "infoGrid";
  }
}

/** 정보확인 그리드에 실제 데이터 행이 하나라도 렌더됐는지 (섹션헤더 제외, 실데이터만) */
function _infoGridHasData(gridEl) {
  if (!gridEl) return false;
  return gridEl.querySelector(".ig-row, .ig-row-pair") !== null;
}

/**
 * ★ row_json이 비어(정보확인 백지) 최소 정보도 못 그릴 때, item의 상단 필드로
 *   대체 정보 행 + 안내를 만든다. (이미지 제출 자체는 sheetId/tabName/rowIndex로 진행 가능하므로 막지 않음)
 *   반환: DocumentFragment (호출부에서 append)
 */
function _buildInfoFallback(item) {
  item = item || {};
  const esc = (typeof escHtml === "function") ? escHtml : (s) => String(s == null ? "" : s);
  const rows = [];
  const push = (label, val) => {
    const v = (val == null ? "" : String(val)).trim();
    if (v) rows.push(`<div class="ig-row"><div class="ig-label">${esc(label)}</div><div class="ig-value"><span>${esc(v)}</span></div></div>`);
  };
  push("상품/캠페인", item.tcDisplayName || item.displayNameTC || item.productName || item.campaignName || "");
  push("수취인", item.recipientName || item.displayName || "");
  push("진행일", item.startDate || "");
  rows.push(
    `<div class="ig-row" style="border:none">` +
    `<div class="ig-value" style="color:var(--t3);font-size:.78rem;line-height:1.55">` +
    `⚠️ 주문 상세 정보를 불러오지 못했습니다. <b>이미지 제출은 정상 진행</b>됩니다.<br>` +
    `정보가 계속 비어 보이면 새로고침하거나 담당자에게 문의해 주세요.` +
    `</div></div>`
  );
  const tmp = document.createElement("div");
  tmp.innerHTML = rows.join("");
  const frag = document.createDocumentFragment();
  while (tmp.firstChild) frag.appendChild(tmp.firstChild);
  return frag;
}

/** STEP2: 다건 이미지 슬롯 동적 생성 */
/* ═══ 블로그체험단(099 · M4-2 → 127 개정) — 결과물 = 리뷰 캡처 + 포스팅URL 둘 다 ═══
   사용자 확정(2026-08-19): 캡처와 포스팅URL 을 **함께** 제출해야 완료다 — M4-2 의
   "포스팅URL만 = 완료(사진 선택)" 확정을 뒤집었다(서버 /submit/review 가 최종 방어).
   ★ 판정은 서버가 실어 준 `item.workKind` 하나만 본다 — 탭명·상품명으로 추측하지 않는다
     (추측하면 리뷰체험단이 블로그로 오인돼 사진 없이 제출이 완료로 찍힌다).
   ★ 필드가 없으면(구버전 백엔드) false = 종전 동작 그대로. */
const _BLOG_POST_URL_HINT = '포스팅URL을 입력해주세요 (http:// 또는 https:// 로 시작하는 주소)';
const _BLOG_MEMO_PLACEHOLDER = '포스팅URL (필수) — https:// 로 시작하는 주소';

function _isBlogItem(item) { return !!(item && item.workKind === 'blog'); }

/* ★ 서버 `utils/blogPostUrl.isPostUrl` 의 최소 사본 — 입력 즉시 안내하려면 화면에도 규칙이 필요하다.
   **최종 판정은 언제나 서버**이고, 회귀가드가 두 구현의 일치를 고정한다(workManager 사본 규율). */
function _isPostUrl(v) {
  const t = String(v == null ? '' : v).trim();
  if (!t) return false;
  if (/[\s"'<>]/.test(t)) return false;
  if (!/^https?:\/\//i.test(t)) return false;
  const host = t.replace(/^https?:\/\//i, '').split(/[/?#]/)[0];
  return host.includes('.') && host.length > 3;
}

/* memo 입력칸을 그 작업 종류에 맞게 바꾼다 — 단건·다건·슬롯 **세 렌더 지점이 같은 함수**를 쓴다.
   사본을 두면 한쪽만 "비고" 문구로 남아 블로거가 무엇을 넣어야 하는지 모른 채 제출한다. */
function _applyBlogMemoUi(el, item) {
  if (!el) return;
  if (el.dataset.memoPh == null) el.dataset.memoPh = el.placeholder || '';
  const blog = _isBlogItem(item);
  const hintId = el.id + '_blogHint';
  const old = document.getElementById(hintId);
  if (old) old.remove();
  el.placeholder = blog ? _BLOG_MEMO_PLACEHOLDER : el.dataset.memoPh;
  if (!blog) { el.removeAttribute('inputmode'); return; }   // 리뷰체험단은 종전 문구 그대로
  el.setAttribute('inputmode', 'url');
  if (!el.parentNode) return;
  const h = document.createElement('div');
  h.id = hintId;
  h.style.cssText = 'font-size:.74rem;color:#1D4ED8;margin:6px 2px 0;line-height:1.5';
  // 결정 512 — 구매평 캡처 칸(blogbuy)이 있는 줄은 세 가지를 함께 낸다고 말한다(칸이 없는 옛 줄은 종전 문구 그대로)
  const _hasBuy = !!(item && Array.isArray(item.captureSlots) && item.captureSlots.some(s => s && s.key === 'blogbuy'));
  h.textContent = _hasBuy
    ? '📝 블로그체험단이에요 — 포스팅 캡처·구매평 캡처와 포스팅URL을 함께 제출해주세요.'
    : '📝 블로그체험단이에요 — 리뷰 캡처(포스팅 화면)와 포스팅URL을 함께 제출해주세요.';
  el.parentNode.insertBefore(h, el.nextSibling);
}

/* ═══ 결정 512 — 블로그체험단 「받았어요」 + 빠른 포스팅 추가금 안내 ═══
   구간표가 있는 신청(서버가 `item.blogFastBonus` 를 실어 준다)만 보인다 — 구간표가 없는 공고·옛 줄은 이 칸이 없다(종전 화면 그대로).
   · [받았어요] = 상품을 받은 날을 **서버 시각으로 한 번만** 남긴다(누르면 고칠 수 없다 → 한 번 더 묻는다). 누르기 전에는 포스팅을 제출할 수 없다(서버 409 · 아래 제출 함수도 먼저 막는다).
   · 문장·날짜 계산은 공용 모듈(js/blog-fast-bonus.js) 한 곳 — 서버 utils/blogFastBonus 와 가드가 글자 그대로 대조한다.
   · 오늘 날짜는 서버가 준 값(`today` · KST)만 쓴다(휴대폰 시계를 믿지 않는다). */
function _bfbItem(item) {
  return !!(item && item.workKind === "blog" && !item.isSubmitted && item.blogFastBonus
    && Array.isArray(item.blogFastBonus.tiers) && item.blogFastBonus.tiers.length && window.BlogFastBonus);
}
function _bfbBoxHtml(item) {
  const b = item.blogFastBonus;
  const BF = window.BlogFastBonus;
  const sum = BF.summary(b.tiers);
  let h = '<div style="font-weight:800;font-size:.84rem;color:#9A3412;margin-bottom:4px">⚡ 빠른 포스팅 추가금</div>'
    + '<div style="font-size:.8rem;color:#7C2D12;line-height:1.55">' + escHtml(sum) + '</div>';
  if (b.deliveredYmd) {
    const left = BF.remaining(b.tiers, b.deliveredYmd, b.today);
    h += '<div style="margin-top:8px;font-size:.8rem;color:#065F46;font-weight:700">✓ ' + escHtml(BF.ko(b.deliveredYmd)) + '에 상품을 받았다고 남겼어요</div>'
      + '<div style="margin-top:4px;font-size:.8rem;color:#7C2D12;line-height:1.6">'
      + (left.length ? left.map(escHtml).join("<br>") : "추가금 기한이 지났어요 — 지금 올려도 원고료는 그대로 받아요")
      + '</div>';
  } else if (b.confirming) {
    h += '<div style="margin-top:8px;font-size:.8rem;color:#7C2D12;line-height:1.6">정말 상품을 받으셨나요?<br>누르면 <b>오늘(' + escHtml(BF.ko(b.today)) + ')</b>이 받은 날로 남고, 나중에 고칠 수 없어요.</div>'
      + '<div style="display:flex;gap:8px;margin-top:8px">'
      + '<button type="button" id="bfbYes" onclick="_bfbPress()" style="flex:1;padding:9px 10px;border:0;border-radius:8px;background:#EA580C;color:#fff;font-weight:800;font-size:.84rem">네, 받았어요</button>'
      + '<button type="button" id="bfbNo" onclick="_bfbAsk(false)" style="flex:1;padding:9px 10px;border:1px solid #FDBA74;border-radius:8px;background:#fff;color:#9A3412;font-weight:700;font-size:.84rem">아직이에요</button>'
      + '</div>';
  } else {
    h += '<div style="margin-top:8px;font-size:.8rem;color:#7C2D12;line-height:1.6">상품을 받으면 아래 <b>[받았어요]</b>를 눌러 주세요. 누른 날 다음 날부터 날짜를 세요.<br>누르기 전에는 포스팅을 제출할 수 없어요.</div>'
      + '<button type="button" id="bfbBtn" onclick="_bfbAsk(true)" style="width:100%;margin-top:8px;padding:10px 12px;border:0;border-radius:8px;background:#EA580C;color:#fff;font-weight:800;font-size:.9rem">받았어요</button>';
  }
  h += '<div id="bfbErr" role="alert" style="margin-top:6px;font-size:.78rem;color:#DC2626;font-weight:700"></div>';
  return h;
}
function _bfbBox(item) {
  const box = document.createElement("div");
  box.id = "bfbBox";
  box.style.cssText = "margin:0 0 12px;padding:12px 14px;border-radius:10px;background:#FFF7ED;border:1px solid #FED7AA;text-align:left";
  window._bfbItemRef = item;
  box.innerHTML = _bfbBoxHtml(item);
  return box;
}
function _bfbRefresh(item) {
  const box = document.getElementById("bfbBox");
  if (box && _bfbItem(item)) box.innerHTML = _bfbBoxHtml(item);
}
function _bfbAsk(on) {
  const item = window._bfbItemRef;
  if (!_bfbItem(item)) return;
  item.blogFastBonus.confirming = !!on;
  _bfbRefresh(item);
}
let _bfbBusy = false;
async function _bfbPress() {
  const item = window._bfbItemRef;
  if (!_bfbItem(item) || _bfbBusy) return;
  _bfbBusy = true;
  const yes = document.getElementById("bfbYes"); if (yes) { yes.disabled = true; yes.textContent = "남기는 중…"; }
  try {
    const r = await _ofPostJson("/api/submit/blog-delivered", { sheetId: item.sheetId, tabName: item.tabName, rowIndex: item.rowIndex }, 20000);
    const d = r.data;
    if (d && d.ok && d.deliveredYmd) {
      item.blogFastBonus.deliveredAt = d.deliveredAt || "";
      item.blogFastBonus.deliveredYmd = d.deliveredYmd;
      item.blogFastBonus.confirming = false;
      _bfbRefresh(item);
      showToast("받은 날을 남겼어요", "success");
      return;
    }
    item.blogFastBonus.confirming = false;
    _bfbRefresh(item);
    const err = document.getElementById("bfbErr");
    if (err) err.textContent = r.error || (d && d.error) || "받은 날을 남기지 못했어요. 잠시 후 다시 눌러 주세요.";
  } finally { _bfbBusy = false; }
}

function _renderMultiImageSlots(items) {
  const step2Pane = document.getElementById("step2");
  const paneCard  = step2Pane.querySelector(":scope > .pane-card");   // ★ 결정 511 — 직계만(2단계 맨 위 사진 카드 자리 #photoDistHost 안의 .pane-card 를 잘못 집지 않게)

  // 기존 슬롯 영역 초기화
  let slotsWrap = document.getElementById("mrSlotsWrap");
  if (slotsWrap) slotsWrap.remove();
  let csWrap = document.getElementById("csSlotsWrap");
  if (csWrap) csWrap.remove();
  const receiptHost = document.getElementById("csReceiptHost");
  if (receiptHost) receiptHost.innerHTML = "";
  // 기존 단건 dropZone / memoWrap 가시성 제어
  const singleDrop  = document.getElementById("dropZone");
  const singleMemo  = document.querySelector(".memo-wrap");
  const progressWrap = document.getElementById("mrProgressWrap");

  // ── 캡처 슬롯 모드 (단일 행 + 다중 캡처 슬롯) ──
  if (S.captureSlots) {
    if (singleDrop) singleDrop.style.display = "none";
    if (singleMemo) singleMemo.style.display = "none";
    _renderCaptureSlots(items[0], S.captureSlots, paneCard);
    return;
  }

  if (items.length === 1) {
    // 단건: 기존 UI 그대로
    if (singleDrop) singleDrop.style.display = "";
    if (singleMemo) singleMemo.style.display = "";
    if (progressWrap) progressWrap.classList.remove("show");
    // ★ blog 탭이면 비고 칸을 포스팅URL 전용으로(리뷰체험단은 문구 불변 = 무회귀)
    _applyBlogMemoUi(document.getElementById("memoTxt"), items[0]);
    return;
  }

  // 다건: 기존 단건 UI 숨기고 다건 슬롯 생성
  S.mrDoneKeys = new Set();   // ★ 결정 410 — 새로 고른 묶음은 「앞서 제출된 건」이 없다
  if (singleDrop) singleDrop.style.display = "none";
  if (singleMemo) singleMemo.style.display = "none";

  slotsWrap = document.createElement("div");
  slotsWrap.id = "mrSlotsWrap";
  slotsWrap.style.marginBottom = "14px";

  items.forEach((item, idx) => {
    const productLabel = item.tcDisplayName || item.productName || "상품명 없음";
    const { options } = extractProductOption(item.row || {});
    const optTxt = options.length > 0 ? ` (${options.map(o=>o.value).filter(Boolean).join("/")})` : "";

    const slot = document.createElement("div");
    slot.className = "mr-slot";
    slot.id = `mrSlot_${idx}`;
    slot.innerHTML = `
      <div class="mr-slot-header">
        <div class="mr-slot-num">${idx+1}</div>
        <div class="mr-slot-title">${escHtml(productLabel)}${escHtml(optTxt)}</div>
        <span class="mr-slot-status wait" id="mrSlotStatus_${idx}">대기</span>
      </div>
      <div class="mr-slot-dropzone" id="mrDz_${idx}" onclick="_zoneTap(event,this)"
           ondragover="event.preventDefault();this.classList.add('drag-over')"
           ondragleave="this.classList.remove('drag-over')"
           ondrop="_mrOnDrop(event,${idx})">
        <input type="file" accept="image/*" multiple id="mrFile_${idx}"
               onchange="_mrOnFilesSelected(this,${idx})">
        <div class="mr-slot-dz-hint" id="mrDzHint_${idx}">
          <i class="fas fa-cloud-upload-alt"></i>
          <span>클릭 또는 드래그 · JPG/PNG/WebP</span>
        </div>
        <div class="mr-slot-preview hidden" id="mrPreview_${idx}"></div>
        ${_dzSplitHtml()}
      </div>
      <textarea class="mr-slot-memo" id="mrMemo_${idx}" rows="1"
                placeholder="비고 - 블로그체험단인 경우 포스팅URL (선택)" style="margin-top:8px"></textarea>`;
    slotsWrap.appendChild(slot);
    // ★ 다건은 행마다 작업이 다를 수 있다 — 그 행의 종류로 각각 판정한다(일괄 적용 금지)
    _applyBlogMemoUi(slot.querySelector(`#mrMemo_${idx}`), item);
  });

  // step-nav 앞에 삽입
  const stepNav = paneCard.querySelector(".step-nav");
  paneCard.insertBefore(slotsWrap, stepNav);
}

/* ─── 캡처 슬롯 모드: 단일 행에 여러 종류(리뷰/현금영수증 등) 캡처 제출 ─── */
/**
 * item: 선택된 단일 행
 * slots: [{key,label}, ...] (2개 이상)
 * paneCard: step2 .pane-card
 */
function _renderCaptureSlots(item, slots, paneCard) {
  const submitted = new Set(Array.isArray(item.submittedSlots) ? item.submittedSlots : []);

  const wrap = document.createElement("div");
  wrap.id = "csSlotsWrap";
  wrap.style.marginBottom = "14px";
  if (typeof _bfbItem === "function" && _bfbItem(item)) wrap.appendChild(_bfbBox(item));   // ★ 결정 512 — 블로그 빠른 포스팅 추가금 안내 + [받았어요] (구간표가 있는 신청만)

  let reviewIndex = 0;
  let receiptIndex = 0;
  slots.forEach((slot) => {
    const isDone = submitted.has(slot.key);
    const isReceipt = _csIsReceiptSlot(slot);
    // ★ D안(사용자 확정 2026-08-05): required:false 슬롯(현금영수증)은 **선택** —
    //   발행확정(배송완료·구매확정 후 0~3일) 전에는 캡처가 존재할 수 없어 완료 판정에서 빠진다.
    //   서버(requiredSlotKeys)가 같은 플래그로 판정하므로 여기는 표시만 맞춘다.
    const optional = slot.required === false;
    const statusHtml = isDone
      ? `<span class="mr-slot-status ok" id="csStatus_${slot.key}">✓ 제출됨</span>`
      : `<span class="mr-slot-status wait" id="csStatus_${slot.key}">${optional ? '선택' : '대기'}</span>`;
    const optionalHint = (optional && !isDone)
      ? `<div style="font-size:.72rem;color:#B45309;margin:6px 2px 0;line-height:1.5">🧾 현금영수증은 발행 확정(배송완료·구매확정 후 0~3일) 뒤에 제출해도 돼요 — 지금 없어도 제출할 수 있어요.</div>`
      : '';
    const slotEl = document.createElement("div");
    slotEl.className = "mr-slot";
    slotEl.id = `csSlot_${slot.key}`;
    if (isDone) slotEl.dataset.submitted = "1";   // 붙여넣기 기본 대상(비어 있는 첫 칸)에서 이미 제출한 칸은 건너뛴다(결정 263)
    slotEl.innerHTML = `
      <div class="mr-slot-header">
        <div class="mr-slot-num">${isReceipt ? ++receiptIndex : ++reviewIndex}</div>
        <div class="mr-slot-title">${escHtml(slot.label || slot.key)}${optional ? ' <span style="font-size:.72rem;color:#B45309;font-weight:700">(선택 · 발행 확정 후 제출)</span>' : ''}${isDone ? ' <span style="font-size:.72rem;color:#16a34a;font-weight:600">(이미 제출 — 다시 올리면 교체)</span>' : ''}</div>
        ${statusHtml}
      </div>
      <div class="mr-slot-dropzone" id="csDz_${slot.key}" onclick="_zoneTap(event,this)"
           ondragover="event.preventDefault();this.classList.add('drag-over')"
           ondragleave="this.classList.remove('drag-over')"
           ondrop="_csOnDrop(event,'${slot.key}')">
        <input type="file" accept="image/*" multiple id="csFile_${slot.key}"
               onchange="_csOnFilesSelected(this,'${slot.key}')">
        <div class="mr-slot-dz-hint" id="csDzHint_${slot.key}">
          <i class="fas fa-cloud-upload-alt"></i>
          <span>클릭 또는 드래그 · JPG/PNG/WebP</span>
        </div>
        <div class="mr-slot-preview hidden" id="csPreview_${slot.key}"></div>
        ${_dzSplitHtml()}
      </div>
      ${optionalHint}
      <div id="csGuide_${slot.key}"></div>`;
    const receiptHost = document.getElementById("csReceiptHost");
    if (isReceipt && receiptHost) receiptHost.appendChild(slotEl);
    else wrap.appendChild(slotEl);
  });

  // ★ D안 ③: 현금영수증 슬롯이 있으면 발행방법 이미지를 "다시 보기"로 재안내(결제 후 재확인 시점).
  //   fail-soft — 조회 실패·미등록이면 아무것도 안 그린다(제출 흐름 무영향).
  const receiptSlot = slots.find(_csIsReceiptSlot);
  if (receiptSlot) _csLoadCrGuides(item, receiptSlot.key);

  // 공통 비고 입력 (행 1개이므로 단일 메모)
  const memoEl = document.createElement("textarea");
  memoEl.className = "mr-slot-memo";
  memoEl.id = "csMemo";
  memoEl.rows = 1;
  memoEl.placeholder = "비고 - 블로그체험단인 경우 포스팅URL (선택)";
  memoEl.style.marginTop = "4px";
  wrap.appendChild(memoEl);
  _applyBlogMemoUi(memoEl, item);

  const stepNav = paneCard.querySelector(".step-nav");
  paneCard.insertBefore(wrap, stepNav);
  _updateReceiptStepActions();
}

/* ★ D안 ③ — 현금영수증 슬롯 아래 "발행방법 다시 보기" (접이식).
 *   이미지·라벨은 서버 provider-info의 cashReceiptGuideList(채널 표 단일 출처) 그대로 —
 *   프론트에 채널 사본을 두지 않는다. 등록된 이미지가 없거나 조회 실패 = 아무것도 안 그림. */
function _csIsReceiptSlot(slot) {
  if(slot?.role) return slot.role==='receipt';
  return !!(slot && (slot.key === 'receipt' || /현금영수증|현영|지출증빙/.test(String(slot.label || ''))));
}

function _isReceiptPendingItem(item) {
  if (!item || !item.isSubmitted) return false;
  if (item.cashReceiptPending === true) return true;
  const receiptSlot = Array.isArray(item.captureSlots) ? item.captureSlots.find(_csIsReceiptSlot) : null;
  if (!receiptSlot) return false;
  const submitted = new Set(Array.isArray(item.submittedSlots) ? item.submittedSlots : []);
  return !submitted.has(receiptSlot.key);
}

async function _csLoadCrGuides(item, receiptSlotKey = 'receipt') {
  try {
    const data = await gasGet({ action: 'getProviderInfo', sheetId: item.sheetId, tabName: item.tabName });
    // https 절대 URL만 <img src>로(저장 라우트도 같은 제약) + 따옴표 포함 값은 버림(속성 breakout 방지)
    const list = ((data && data.ok && Array.isArray(data.cashReceiptGuideList)) ? data.cashReceiptGuideList : [])
      .filter(g => g && /^https:\/\/[^"'<>\s]+$/.test(String(g.imageUrl || '')));
    const box = document.getElementById('csGuide_' + receiptSlotKey);
    if (!box || !list.length) return;
    const bizNo = String((data && data.companyBusinessNo) || '').trim();
    box.innerHTML = `
      <details style="margin-top:8px;border:1.5px solid #FDBA74;border-radius:10px;background:#FFF7ED;padding:8px 12px">
        <summary style="cursor:pointer;font-size:.8rem;font-weight:800;color:#B45309">🧾 발행방법 다시 보기 — 아직 발행 전이라면 확인하세요</summary>
        ${bizNo ? `<div style="font-size:.8rem;color:#1F2937;margin-top:6px">지출증빙 · 사업자번호 <b style="color:#B45309">${_safeText(bizNo)}</b></div>` : ''}
        ${list.map(g => `
          <div style="margin-top:8px">
            <div style="font-size:.72rem;font-weight:700;color:#92400E">${_safeText(g.label || g.key)}</div>
            <img src="${_safeText(g.imageUrl)}" alt="현금영수증 발행방법" loading="lazy"
                 style="max-width:100%;border-radius:8px;margin-top:4px;border:1px solid #FDE68A">
          </div>`).join('')}
      </details>`;
  } catch (e) { /* fail-soft — 재안내는 보조 정보라 제출 흐름을 막지 않는다 */ }
}

async function _csAddFiles(slotKey, newFiles) {
  if (!S.filesBySlot[slotKey]) S.filesBySlot[slotKey] = [];
  await _reviewPhotoAdd(S.filesBySlot[slotKey], newFiles);   // ★ 결정 408: 받는 규칙 단일 출처
  _csRenderPreview(slotKey);
  _updateReceiptStepActions();
  // 1차 필터 — 미리보기는 먼저 그리고(사용자가 기다리지 않게) 판별은 뒤따라 붙인다
  _preCheckFiles('slot:' + slotKey, 'csSlot_' + slotKey, S.filesBySlot[slotKey],
    { ..._preCtx(0), slotKey });
}
/* AI 검수 경고 — 슬롯 카드 안에 인라인 표시(제출은 계속 가능)
   sure=true(AI가 확실히 아니라고 판정)면 담당자에게도 알림이 갔다는 사실을 함께 알린다.
   숨기면 리뷰어는 "경고 무시하고 제출"의 결과를 모른 채 넘어간다 — 재첨부 유도가 목적. */
function _csShowVerdict(slotKey, message, sure) {
  const slotEl = document.getElementById("csSlot_" + slotKey);
  if (!slotEl) return;
  let el = document.getElementById("csVerdict_" + slotKey);
  if (!el) {
    el = document.createElement("div");
    el.id = "csVerdict_" + slotKey;
    el.style.cssText = "margin-top:8px;padding:9px 11px;border-radius:9px;background:#FEF0F0;" +
      "border:1px solid #F7BDBD;color:#B42318;font-size:.78rem;font-weight:600;line-height:1.5";
    slotEl.appendChild(el);
  }
  el.innerHTML = "⚠ " + escHtml(message) +
    '<div style="font-size:.72rem;font-weight:500;margin-top:4px;color:#8A93A3">' +
    "다시 첨부하면 교체됩니다. 맞게 올리셨다면 그대로 제출하셔도 됩니다." +
    (sure ? "<br>확인이 필요해 담당자에게도 함께 전달했어요." : "") + "</div>";
}
function _csClearVerdict(slotKey) {
  const el = document.getElementById("csVerdict_" + slotKey);
  if (el) el.remove();
}
/* 자동 분류(파일 라우팅) 안내 — 파일이 다른 칸으로 옮겨졌을 때의 파란 정보 블록.
   경고(_csShowVerdict)와 별개 요소 — 반려/이동/경고가 한 자리에서 뒤섞이지 않게. */
function _csShowRouteNotice(slotKey, message) {
  const slotEl = document.getElementById("csSlot_" + slotKey);
  if (!slotEl) return;
  let el = document.getElementById("csRoute_" + slotKey);
  if (!el) {
    el = document.createElement("div");
    el.id = "csRoute_" + slotKey;
    el.style.cssText = "margin-top:8px;padding:9px 11px;border-radius:9px;background:#EFF6FF;" +
      "border:1px solid #BFDBFE;color:#1E40AF;font-size:.78rem;font-weight:600;line-height:1.5";
    slotEl.appendChild(el);
  }
  el.innerHTML = "ℹ️ " + escHtml(message) +
    '<div style="font-size:.72rem;font-weight:500;margin-top:4px;color:#8A93A3">' +
    "잘못 옮겨졌다면 담당자에게 알려주세요 — 원위치로 되돌릴 수 있어요.</div>";
}
function _csClearRouteNotice(slotKey) {
  const el = document.getElementById("csRoute_" + slotKey);
  if (el) el.remove();
}

function _csOnFilesSelected(input, slotKey) {
  const files = Array.from(input.files || []);
  _csAddFiles(slotKey, files);
  input.value = "";
}
function _csOnDrop(e, slotKey) {
  e.preventDefault();
  const dz = document.getElementById("csDz_" + slotKey);
  if (dz) dz.classList.remove("drag-over");
  const files = Array.from(e.dataTransfer?.files || []);   // ★ 결정 408: 형식 안내는 _reviewPhotoAdd
  _csAddFiles(slotKey, files);
}
function _csRemoveFile(slotKey, fileIdx) {
  _rvFailNoticeClear();   // 결정 410
  if (S.filesBySlot[slotKey]) S.filesBySlot[slotKey].splice(fileIdx, 1);
  _csRenderPreview(slotKey);
  _updateReceiptStepActions();
  _preCheckFiles('slot:' + slotKey, 'csSlot_' + slotKey, S.filesBySlot[slotKey],
    { ..._preCtx(0), slotKey });
}
function _csRenderPreview(slotKey) {
  _rvDraftSync();   // ★ 결정 413
  const files = S.filesBySlot[slotKey] || [];
  const hint    = document.getElementById("csDzHint_" + slotKey);
  const preview = document.getElementById("csPreview_" + slotKey);
  const status  = document.getElementById("csStatus_" + slotKey);
  if (!preview) return;
  if (files.length === 0) {
    preview.innerHTML = "";
    preview.classList.add("hidden");
    if (hint) hint.style.display = "";
    const slot = (S.captureSlots || []).find(s => s.key === slotKey);
    if (status) { status.textContent = slot?.required === false ? "선택" : "대기"; status.className = "mr-slot-status wait"; }
    return;
  }
  if (hint) hint.style.display = "none";
  preview.classList.remove("hidden");
  preview.innerHTML = files.map((fo, fi) => {
    return `<div class="mr-slot-thumb">
      <img src="data:${fo.type};base64,${fo.b64}" alt="">
      <button class="mr-remove" onclick="_csRemoveFile('${slotKey}',${fi})" title="삭제">
        <i class="fas fa-times"></i>
      </button>
    </div>`;
  }).join("");
  if (status) { status.textContent = `${files.length}장`; status.className = "mr-slot-status ok"; }
}

/* ══════════════════════════════════════════════════════════════════
 * 1차 필터(M0) — 캡처를 **첨부하는 순간** 리뷰 화면인지·어느 채널인지 판별한다.
 *
 * 왜 여기인가: 제출 버튼을 누르면 Drive 업로드와 제출 기록이 한꺼번에 끝나므로,
 *   그 뒤에 잘못을 알아도 교체요청 → 리뷰어 재제출이라는 왕복이 생긴다.
 *   첨부 직후에는 **아직 아무것도 저장되지 않아** 파일만 바꾸면 끝난다.
 *
 * ★★ 완화 금지
 *   ① AI 잠금은 "리뷰 화면이 아님"이 확실할 때뿐이다. 서버가 반영 완료까지 확인한
 *      동일 캡처는 별도 확정 규칙으로 잠그며 우회할 수 없다.
 *   ② 판정 실패·네트워크 오류·AI 미설정은 **아무것도 표시하지 않고 통과**.
 *   ③ 같은 자리에서 2번 잠기면 "제가 올린 게 맞습니다" 우회가 열린다 —
 *      오판으로 리뷰어가 제출 자체를 못 하는 상태(참여 소각)를 만들지 않는다.
 * ════════════════════════════════════════════════════════════════ */
const _PRE_BLOCK_LIMIT = 2;          // 이 횟수만큼 잠기면 우회 체크 노출
const _preState = {};                // scope → { blocked, duplicateBlocked, checking, count, overridden, message, verdict }

/** 판별에 필요한 행 컨텍스트(시트·탭). 세 첨부 경로가 같은 출처를 본다. */
function _preCtx(idx) {
  const rows = (S.selectedRows && S.selectedRows.length) ? S.selectedRows : (S.selectedRow ? [S.selectedRow] : []);
  const it = rows[idx || 0] || rows[0] || {};
  /* ★★★ 로그인 세션은 **이 자리에서 다시 읽는다**(`_loadAuthSession` 단일 출처).
     — 종전엔 `authSession` 을 맨몸으로 참조했는데 그 이름은 구매양식 모드 함수의
       **지역 변수**(`let authSession`)라 여기서는 존재하지 않는다 → 호출할 때마다
       ReferenceError. 첨부 경로 3곳(`addFiles`·`_mrAddFiles`·`_csAddFiles`)이
       `_preCheckFiles(..., { ..._preCtx(idx) })` 로 부르므로 **인자 평가 단계에서** 터졌고,
       그 셋은 전부 async 인데 호출부가 await·catch 를 하지 않아 rejected promise 가
       조용히 사라졌다 ⇒ 파일 첨부·미리보기는 그 앞에서 이미 끝나 **화면은 정상으로 보이는데
       1차 필터만 배포 이래 한 번도 실행되지 않았다**(2026-08-06 ~ 2026-09-22, 서버 요청 0건).
     ★ 다른 함수의 지역 변수에 기대지 않는다 — 리뷰검수 화면의 프리변수 무한로딩과 같은 계열.
     ★ 세션 조회가 실패해도 판정은 계속한다(fail-open) — 이름·연락처는 중복 대조용 보조값이다. */
  let au = {};
  try { au = _loadAuthSession() || {}; } catch (_) { au = {}; }
  // ★ 줄 번호·이름·연락처를 함께 보낸다 — 서버가 "이 리뷰어가 **다른 건에** 이미 낸 사진인지"를
  //   첨부 즉시 대조하기 위한 최소 정보다(같은 건 재첨부는 중복으로 치지 않으므로 줄 번호가 필요).
  return {
    sheetId: it.sheetId || '', tabName: it.tabName || '',
    rowIndex: (it.rowIndex != null ? it.rowIndex : null),
    reviewerName: it.name || au.name || '',
    phone8: au.phone8 || '',
  };
}

function _preGet(scope) {
  if (!_preState[scope]) _preState[scope] = { blocked: false, duplicateBlocked: false, checking: false, count: 0, overridden: false, message: '', verdict: '' };
  return _preState[scope];
}
function _preReset(scope) { delete _preState[scope]; }
/** 중복 확인 중이거나 잠긴 슬롯이 하나라도 있으면 제출을 막는다. 확정 중복은 우회할 수 없다. */
function _preHasBlock() {
  return Object.values(_preState).some(s => s.checking || s.duplicateBlocked || (s.blocked && !s.overridden));
}
function _preBlockedMessage() {
  const states = Object.values(_preState);
  if (states.some(s => s.checking)) return '사진을 확인하고 있어요. 잠시만 기다려 주세요.';
  if (states.some(s => s.duplicateBlocked)) return '이미 제출했던 사진이에요';
  const s = states.find(x => x.blocked && !x.overridden);
  return s ? s.message : '';
}
function _preOverride(scope) {
  const s = _preGet(scope);
  if (s.duplicateBlocked) return;
  s.overridden = true;
  _preRender(scope);
}

/** 판정 결과를 앵커 요소 아래에 그린다. 앵커가 없으면 조용히 넘어간다. */
/* ── 첨부 즉시 "이미 낸 사진" 안내 ──────────────────────────────────
 * ★★ 사진이 저장되기 **전**이라 리뷰어가 사진만 바꾸면 끝나는 유일한 시점이다.
 * ★ 알려주기만 하고 **막지 않는다**(사용자 확정 ①) — 우리가 잘못 알아봤을 때 정상 리뷰어가
 *   제출을 못 하게 되는 쪽이 더 큰 피해다(1차 필터의 fail-open 규율과 같다).
 * ★ 줄 번호는 리뷰어 화면에 쓰지 않는다(관리용 번호) — 같은 작업이면 화면의 참여 순번(①②③)으로,
 *   못 찾으면 "다른 건"으로 가리키고, 다른 작업이면 작업명 없이 "다른 작업"이라고만 한다.
 */
function _dupWhen(iso) {
  try {
    const d = new Date(iso);
    if (isNaN(d)) return '';
    const kst = new Date(d.toLocaleString('en-US', { timeZone: 'Asia/Seoul' }));
    const day = ['일','월','화','수','목','금','토'][kst.getDay()];
    return `${kst.getMonth() + 1}/${kst.getDate()}(${day})`;
  } catch (_) { return ''; }
}
function _duplicateHistoryLine(d) {
  const when = _dupWhen(d && d.submittedAt);
  const recipient = String((d && d.recipientName) || '이전 수취인').trim();
  return `${when ? when + ' ' : ''}${recipient} 참여건에 제출된 리뷰캡처 입니다.`;
}
function _showDuplicateBlockModal(d, anchor) {
  const old = document.getElementById('_reviewDuplicateBlockModal');
  if (old) old.remove();
  const overlay = document.createElement('div');
  overlay.id = '_reviewDuplicateBlockModal';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-labelledby', '_reviewDuplicateBlockTitle');
  overlay.style.cssText = 'position:fixed;inset:0;z-index:100000;background:rgba(17,25,39,.52);display:flex;align-items:center;justify-content:center;padding:18px;backdrop-filter:blur(2px)';
  overlay.innerHTML = `<div style="width:min(390px,100%);background:#fff;border-radius:18px;padding:22px 20px;box-shadow:0 24px 70px rgba(0,0,0,.28)">
    <div style="width:44px;height:44px;border-radius:14px;background:#FFF1F0;color:#C7372F;display:grid;place-items:center;font-size:23px;font-weight:900;margin-bottom:14px">!</div>
    <h3 id="_reviewDuplicateBlockTitle" style="font-size:18px;letter-spacing:-.025em;margin:0 0 8px;color:#17202E">이미 제출했던 사진이에요</h3>
    <p style="font-size:13px;color:#596477;margin:0 0 16px">이 사진은 다른 참여 건의 리뷰로 이미 제출됐어요.</p>
    <div style="padding:11px;border-radius:10px;background:#F7F8FA;font-size:11px;color:#657083;margin-bottom:15px">${escHtml(_duplicateHistoryLine(d))}</div>
    <button type="button" style="width:100%;border:0;border-radius:11px;background:#246BFD;color:#fff;font-weight:800;padding:12px;cursor:pointer">다른 사진 선택</button>
  </div>`;
  overlay.querySelector('button').addEventListener('click', () => {
    overlay.remove();
    _rvBackClosed('_reviewDuplicateBlockModal');   // ★ 결정 413 — 단추로 닫으면 쌓아 둔 칸을 되돌린다
    const fileInput = anchor && (anchor.matches?.('input[type="file"]')
      ? anchor : anchor.querySelector?.('input[type="file"]'));
    if (fileInput && typeof fileInput.click === 'function') fileInput.click();
    else if (anchor && typeof anchor.click === 'function') anchor.click();
  });
  document.body.appendChild(overlay);
  _ofFramePlace(overlay);   // ★ 결정 399
  // ★ 결정 413 — 휴대폰 [뒤로] = 이 창만 닫기([다른 사진 선택]과 달리 사진 고르기는 열지 않는다 · 넣은 사진 그대로)
  _rvBackOpened('_reviewDuplicateBlockModal', () => { const o = document.getElementById('_reviewDuplicateBlockModal'); if (o) o.remove(); });
}
function _preRenderDup(scope, anchor) {
  const s = _preGet(scope);
  const id = 'dup_' + scope.replace(/[^A-Za-z0-9_]/g, '_');
  let el = document.getElementById(id);
  const d = s.dup;
  if (!d) { if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement('div');
    el.id = id;
    el.addEventListener('click', (e) => e.stopPropagation());   // 드롭존 파일창이 같이 열리지 않게
    anchor.appendChild(el);
  }
  if (d.t && window.DriveThumb && DriveThumb.seed) DriveThumb.seed([d.t]);   // 결정 354 — 응답의 빠른 길 서명(없으면 종전)
  const _du = d.fileId ? `${API_BASE_URL}/api/drive/image/${encodeURIComponent(d.fileId)}` : '';
  const thumb = d.fileId
    ? `<img${window.DriveThumb ? DriveThumb.attrs(d.fileId, 400, _du) : ` src="${_du}"`} alt="앞서 제출한 리뷰 캡처"
         style="width:44px;height:58px;object-fit:cover;border-radius:6px;border:1px solid #E1E6EE;flex:none">` : '';
  el.style.cssText = 'margin-top:8px;padding:10px 12px;border-radius:9px;background:#FEF3F2;'
    + 'border:1px solid #F3C8C4;color:#B42318;font-size:.78rem;font-weight:700;line-height:1.5';
  el.innerHTML =
    '이미 제출했던 사진이에요'
    + '<div style="font-weight:500;margin-top:4px;color:#7F1D1D">이 사진은 다른 참여 건의 리뷰로 이미 제출됐어요.</div>'
    + `<div style="font-weight:500;font-size:.72rem;margin-top:7px;padding:8px 9px;border-radius:7px;background:#F7F8FA;color:#657083">${escHtml(_duplicateHistoryLine(d))}</div>`
    + (thumb ? `<div style="display:flex;gap:8px;align-items:center;margin-top:8px">${thumb}<span style="font-size:.72rem;font-weight:500;color:#7F1D1D">앞서 제출한 사진</span></div>` : '');
}

function _preRender(scope, anchorId) {
  const s = _preGet(scope);
  const anchor = document.getElementById(anchorId || s._anchorId || '');
  if (anchorId) s._anchorId = anchorId;
  if (!anchor) return;
  const id = 'pre_' + scope.replace(/[^A-Za-z0-9_]/g, '_');
  let el = document.getElementById(id);
  // ★ 중복 안내는 형식 판정과 독립 — 형식이 '통과'여도(=verdict pass/skip) 떠야 한다.
  _preRenderDup(scope, anchor);
  if (!s.verdict || s.verdict === 'skip') { if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement('div');
    el.id = id;
    // ★ 앵커(드롭존)에 onclick 으로 파일 선택창이 걸려 있다 — 안내문·우회 체크를 누를 때
    //   파일 선택창이 같이 열리면 우회 체크를 아예 켤 수 없다.
    el.addEventListener('click', (e) => e.stopPropagation());
    anchor.appendChild(el);
  }
  const blocking = s.blocked && !s.overridden;
  const tone = blocking ? { bg: '#FEF0F0', bd: '#F7BDBD', fg: '#B42318' }
             : s.verdict === 'warn' ? { bg: '#FDF6E3', bd: '#EBD9A6', fg: '#8A5A0B' }
             : { bg: '#EDF7F2', bd: '#B8DFCB', fg: '#0E6B45' };
  el.style.cssText = `margin-top:8px;padding:9px 11px;border-radius:9px;background:${tone.bg};`
    + `border:1px solid ${tone.bd};color:${tone.fg};font-size:.78rem;font-weight:600;line-height:1.5`;

  let html = (s.verdict === 'pass' ? '✓ ' : '⚠ ') + escHtml(s.message);
  if (blocking) {
    html += '<div style="font-size:.72rem;font-weight:500;margin-top:4px;color:#8A93A3">'
          + '파일을 다시 골라주세요. 이 상태로는 제출되지 않습니다.</div>';
    if (s.count >= _PRE_BLOCK_LIMIT) {
      // ★ 우회로 — 이걸 없애면 AI 오판 시 리뷰어가 제출을 영영 못 한다.
      html += `<label style="display:flex;align-items:center;gap:6px;margin-top:7px;font-size:.74rem;font-weight:600;cursor:pointer">`
            + `<input type="checkbox" onchange="_preOverride('${scope}')" style="width:14px;height:14px">`
            + `제가 올린 게 맞습니다 — 이대로 제출할게요</label>`
            + '<div style="font-size:.7rem;font-weight:500;margin-top:3px;color:#8A93A3">'
            + '확인이 필요해 담당자에게도 함께 전달됩니다.</div>';
    }
  } else if (s.overridden) {
    html = '✓ 확인하셨습니다 — 이대로 제출됩니다.';
    el.style.background = '#F3F4F6'; el.style.borderColor = '#D9DCE1'; el.style.color = '#4B5563';
  } else if (s.verdict === 'warn') {
    html += '<div style="font-size:.72rem;font-weight:500;margin-top:4px;color:#8A93A3">'
          + '맞게 올리셨다면 그대로 제출하셔도 됩니다.</div>';
  }
  el.innerHTML = html;
}

/* ★★ 결정 406 — 1차 필터(사전확인)는 「영원히 기다리지」 않고, 같은 사진을 두 번 묻지 않는다.
 *   ① 시간 제한 `_PRE_TIMEOUT_MS`(20초 · 본문 읽기까지 · 결정 398 `_ofPostJson` 한 벌) — 무응답이면 `checking` 이
 *      영영 남아 `_preHasBlock()` 이 [제출하기]를 영구히 막았다(점검 2026-11-24 H1).
 *   ② 끊김·시간 초과·429·5xx = **무판정 통과(null)** — 종전 fail-open 그대로(결정 117·169). 중복은 업로드 때
 *      서버가 Drive 저장 **전에** 다시 막는다(`diag.routes` review-upload `findOwnDuplicate`).
 *   ③ 받은 판정은 사진 내용(b64) + 판정 문맥(작업·줄·칸·이름·번호)별로 기억한다(`_preCache`) — 사진을 넣고 뺄 때마다
 *      그 칸 사진 전부를 다시 물어 1+2+3+4 = 10번이 되던 것(H2). **서버 판정(ok:true)만** 기억하고 null 은 기억하지
 *      않는다(다음 첨부 때 다시 묻는다 — 「모른다」를 「통과」로 굳히지 않는다). 진행 중인 질문도 같이 쓴다. */
const _PRE_TIMEOUT_MS = 20000;
const _PRE_CACHE_MAX = 24;           // 사진 내용 기준 최근 24장(지운 사진을 다시 넣는 경우까지)
const _preCache = new Map();         // b64 → Map(ctxKey → Promise<판정|null>)
function _preCacheCtxKey(fileObj, ctx) {
  return [ctx.sheetId, ctx.tabName, ctx.rowIndex, ctx.slotKey || 'review', ctx.reviewerName, ctx.phone8,
    fileObj.type || 'image/jpeg'].map(v => (v == null ? '' : String(v))).join('\u0001');
}
/** 사진 1장의 판정 — 이미 물어본(또는 묻는 중인) 같은 사진·같은 문맥이면 다시 묻지 않는다. */
function _preCheckCached(fileObj, ctx) {
  const b64 = fileObj && fileObj.b64;
  if (!b64) return _preCheckOne(fileObj || {}, ctx);
  const ck = _preCacheCtxKey(fileObj, ctx);
  let byCtx = _preCache.get(b64);
  if (byCtx && byCtx.has(ck)) return byCtx.get(ck);
  if (!byCtx) {
    byCtx = new Map();
    _preCache.set(b64, byCtx);
    while (_preCache.size > _PRE_CACHE_MAX) _preCache.delete(_preCache.keys().next().value);
  }
  const p = Promise.resolve(_preCheckOne(fileObj, ctx)).catch(() => null).then(r => {
    if (!r) {   // 판정을 못 받았으면 기억하지 않는다 — 다음에 다시 묻는다
      const m = _preCache.get(b64);
      if (m && m.get(ck) === p) { m.delete(ck); if (!m.size) _preCache.delete(b64); }
    }
    return r;
  });
  byCtx.set(ck, p);
  return p;
}

/**
 * 파일 1장을 서버에 물어본다. 실패는 전부 '통과'로 흡수한다.
 * ★ 결정 406: 시간 제한 20초(`_ofPostJson`) — 무응답도 null(통과)로 끝난다.
 * @returns {Promise<{verdict:string,message:string,blocked:boolean}|null>}
 */
async function _preCheckOne(fileObj, ctx) {
  try {
    const { response, data, error } = await _ofPostJson('/api/image/review-precheck', {
      base64: fileObj.b64, mimeType: fileObj.type || 'image/jpeg',
      sheetId: ctx.sheetId, tabName: ctx.tabName, slotKey: ctx.slotKey || 'review',
      rowIndex: ctx.rowIndex, reviewerName: ctx.reviewerName, phone8: ctx.phone8,
    }, _PRE_TIMEOUT_MS);
    if (error || !response || !response.ok) return null;   // 끊김·시간 초과·429·5xx = 무판정 통과
    return (data && data.ok) ? data : null;
  } catch (_) { return null; }   // 네트워크 실패 = 무판정 통과
}

/* ★★ 결정 406 — 「확인 중」에 누른 [제출하기]는 확인이 끝나면 **이어서** 제출한다(다시 누르게 하지 않는다).
 *   기다림은 `_PRE_SUBMIT_WAIT_MS` 까지만 — 그 안에 안 끝난 확인은 「확인 못 함」(통과)으로 접고 제출을 계속한다
 *   (서버가 업로드 때 중복을 다시 막는다). 기다리는 동안 버튼은 「사진 확인 중…」으로 잠근다(두 번 제출 방지).
 *   @returns {Promise<boolean>} false = 이미 다른 누름이 기다리는 중(이 누름은 아무것도 하지 않는다) */
const _PRE_SUBMIT_WAIT_MS = 25000;
let _preSubmitWaiting = false;
function _preIsChecking() { return Object.values(_preState).some(s => s && s.checking); }
async function _preAwaitChecks(btn) {
  if (!_preIsChecking()) return true;
  if (_preSubmitWaiting) return false;
  _preSubmitWaiting = true;
  const gen0 = _preSubmitGen, row0 = S.selectedRow, rows0 = S.selectedRows, slots0 = S.captureSlots;
  const prevHtml = btn ? btn.innerHTML : '';
  const prevDisabled = btn ? !!btn.disabled : false;
  if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fas fa-circle-notch fa-spin"></i> 사진 확인 중…'; }
  try {
    const until = Date.now() + _PRE_SUBMIT_WAIT_MS;
    while (_preIsChecking() && Date.now() < until) await new Promise(r => setTimeout(r, 200));
    if (_preIsChecking()) {
      console.warn('[precheck] 확인이 제때 끝나지 않아 건너뜀(통과 처리)');
      for (const [scope, s] of Object.entries(_preState)) {
        if (!s || !s.checking) continue;
        s.checking = false;
        try { _preRender(scope); } catch (_) { /* 화면 정리 실패도 제출은 막지 않는다 */ }
      }
    }
  } finally {
    if (btn) { btn.disabled = prevDisabled; btn.innerHTML = prevHtml; }
    _preSubmitWaiting = false;
  }
  // ★ 결정 406 후속(PR #1870 리뷰) — 기다리는 사이 [이전]으로 나가 다른 주문을 골랐거나 화면을 다시 열었으면
  //   기다린 제출을 이어 하지 않는다(새 주문의 사진이 처음 주문으로 올라가는 것을 막는다).
  if (_preSubmitGen !== gen0 || S.selectedRow !== row0 || S.selectedRows !== rows0 || S.captureSlots !== slots0) {
    showToast("주문 선택이 바뀌어 제출을 멈췄어요. 확인 후 [제출하기]를 다시 눌러 주세요.", "warning");
    return false;
  }
  return true;
}

/**
 * 첨부된 파일들을 판별해 상태를 갱신한다. 세 첨부 경로(단일·다건·슬롯)가 모두 이걸 부른다.
 * ★ 미리보기 모드(관리자)에서는 돌리지 않는다 — 제출 자체가 막혀 있어 의미가 없다.
 */
/**
 * ★★★ 1차 필터는 **어떤 예외에도 조용히 사라지지 않는다**.
 *   호출부 6곳이 `await` 도 `.catch()` 도 하지 않으므로(첨부 직후 비차단 실행),
 *   안에서 던진 예외는 아무도 받지 않는 rejected promise 가 되어 **화면은 정상인데
 *   판정만 영영 안 도는** 상태를 만든다(2026-08-06 `_preCtx` 프리변수 사고가 정확히 이것).
 * ★★ 특히 `checking:true` 가 남으면 `_preHasBlock()` 이 **제출을 영구 차단**한다 —
 *   그래서 실패 시 반드시 그 플래그를 내리고 화면을 종결한다(fail-open: 판정만 생략).
 */
async function _preCheckFiles(scope, anchorId, fileObjs, ctx) {
  try {
    return await _preCheckFilesInner(scope, anchorId, fileObjs, ctx);
  } catch (e) {
    console.warn('[precheck] 판정 실패(통과 처리):', (e && e.message) || e);
    try {
      const s = _preGet(scope);
      s.checking = false;
      _preRender(scope, anchorId);
    } catch (_) { /* 화면 정리까지 실패해도 첨부·제출은 막지 않는다 */ }
  }
}

async function _preCheckFilesInner(scope, anchorId, fileObjs, ctx) {
  const s = _preGet(scope);
  s._anchorId = anchorId;
  if (_PREVIEW_MODE || !Array.isArray(fileObjs) || fileObjs.length === 0) {
    _preReset(scope); _preRender(scope, anchorId); return;
  }
  // 비동기 판정 중 제출 클릭과 오래된 응답 덮어쓰기를 막는다.
  const requestId = (s.requestId || 0) + 1;
  s.requestId = requestId;
  s.checking = true;
  // 여러 장이면 가장 나쁜 판정을 그 슬롯의 상태로 삼는다(한 장이라도 이상하면 확인이 필요하다)
  // ★ 결정 406: 이미 판정을 받은 사진은 다시 묻지 않는다(`_preCheckCached`) — 새로 넣은 사진만 서버로 간다.
  const results = await Promise.all(fileObjs.slice(0, 5).map(fo => _preCheckCached(fo, ctx)));
  if (!_preState[scope] || _preState[scope].requestId !== requestId) return;
  const rank = { block: 3, warn: 2, pass: 1, skip: 0 };
  let worst = null;
  for (const r of results) {
    if (!r || !r.verdict) continue;
    if (!worst || (rank[r.verdict] || 0) > (rank[worst.verdict] || 0)) worst = r;
  }
  // ★ 서버에서 실제 제출 완료까지 확인한 중복은 AI 형식 판정과 무관하게 즉시 차단한다.
  cur_dup: {
    const d = (results.find(r => r && r.duplicate) || {}).duplicate || null;
    const cur = _preGet(scope);
    cur.dup = d;
    cur.duplicateBlocked = !!d;
    cur.checking = false;
    const modalKey = d ? `${d.fileId || ''}:${d.submittedAt || ''}` : '';
    if (d && cur.duplicateModalKey !== modalKey) {
      cur.duplicateModalKey = modalKey;
      _showDuplicateBlockModal(d, document.getElementById(anchorId));
    }
  }
  const cur = _preGet(scope);
  if (!worst) { cur.verdict = ''; cur.blocked = false; cur.message = ''; _preRender(scope, anchorId); return; }

  const wasBlocked = cur.blocked;
  cur.verdict = worst.verdict;
  cur.message = worst.message || '';
  cur.blocked = !!worst.blocked;
  // 새로 잠긴 경우에만 카운트를 올린다(같은 상태 재렌더로 우회 체크가 앞당겨지지 않게)
  if (cur.blocked && !wasBlocked) cur.count += 1;
  if (!cur.blocked) cur.overridden = false;   // 정상 파일로 바꾸면 우회 표시도 걷는다
  _preRender(scope, anchorId);
}

/* ─── 다건 슬롯 파일 핸들러 ─── */
function _mrOnFilesSelected(input, idx) {
  const files = Array.from(input.files || []);
  _mrAddFiles(idx, files);
  input.value = "";
}
function _mrOnDrop(e, idx) {
  e.preventDefault();
  const dz = document.getElementById("mrDz_" + idx);
  if (dz) dz.classList.remove("drag-over");
  const files = Array.from(e.dataTransfer?.files || []);   // ★ 결정 408: 형식 안내는 _reviewPhotoAdd
  _mrAddFiles(idx, files);
}

/**
 * ★ 개선: 다건 슬롯도 즉시 Base64 변환 저장
 */
async function _mrAddFiles(idx, newFiles) {
  if (!S.filesByIdx[idx]) S.filesByIdx[idx] = [];
  await _reviewPhotoAdd(S.filesByIdx[idx], newFiles);   // ★ 결정 408: 받는 규칙 단일 출처
  _mrRenderPreview(idx);
  _preCheckFiles('idx:' + idx, 'mrSlot_' + idx, S.filesByIdx[idx],
    { ..._preCtx(idx), slotKey: 'review' });
}
function _mrRemoveFile(idx, fileIdx) {
  _rvFailNoticeClear();   // 결정 410
  if (S.filesByIdx[idx]) S.filesByIdx[idx].splice(fileIdx, 1);
  _mrRenderPreview(idx);
  _preCheckFiles('idx:' + idx, 'mrSlot_' + idx, S.filesByIdx[idx],
    { ..._preCtx(idx), slotKey: 'review' });
}
function _mrRenderPreview(idx) {
  _rvDraftSync();   // ★ 결정 413
  const files = S.filesByIdx[idx] || [];
  const hint    = document.getElementById("mrDzHint_" + idx);
  const preview = document.getElementById("mrPreview_" + idx);
  const status  = document.getElementById("mrSlotStatus_" + idx);
  if (!preview) return;
  if (files.length === 0) {
    preview.innerHTML = "";
    preview.classList.add("hidden");
    if (hint) hint.style.display = "";
    if (status) { status.textContent = "대기"; status.className = "mr-slot-status wait"; }
    return;
  }
  if (hint) hint.style.display = "none";
  preview.classList.remove("hidden");
  // ★ b64 데이터URL로 미리보기 (File 참조 불필요)
  preview.innerHTML = files.map((fo, fi) => {
    return `<div class="mr-slot-thumb">
      <img src="data:${fo.type};base64,${fo.b64}" alt="">
      <button class="mr-remove" onclick="_mrRemoveFile(${idx},${fi})" title="삭제">
        <i class="fas fa-times"></i>
      </button>
    </div>`;
  }).join("");
  if (status) { status.textContent = `${files.length}장`; status.className = "mr-slot-status ok"; }
}


/* _openSubmitLegacy 제거됨 — openSubmit은 openSubmitMulti([item]) 래퍼로 대체 */

/* ── 현금영수증 대상 작업만 리뷰/영수증 제출을 3단계로 분리 ── */
function _setReceiptStepMode(on) {
  const enabled = !!on;
  const sl3 = document.getElementById("sl3");
  const step3 = document.getElementById("step3");
  const btnSubmit = document.getElementById("btnSubmit");
  const btnToReceipt = document.getElementById("btnToReceipt");
  if (sl3) sl3.classList.toggle("hidden", !enabled);
  if (!enabled && step3) step3.classList.remove("active");
  if (btnSubmit) btnSubmit.classList.toggle("hidden", enabled);
  if (btnToReceipt) btnToReceipt.classList.toggle("hidden", !enabled);
}

function _csRequiredReviewSlots(item) {
  if (!S.captureSlots) return [];
  if (item?.isSubmitted) return [];
  const submitted = new Set(Array.isArray(item?.submittedSlots) ? item.submittedSlots : []);
  return S.captureSlots.filter(slot =>
    !_csIsReceiptSlot(slot)
    && slot.required !== false
    && !submitted.has(slot.key)
    && !(S.filesBySlot[slot.key] || []).length
  );
}

function _updateReceiptStepActions() {
  if (!S.receiptStepMode || !S.captureSlots) return;
  const item = (S.selectedRows && S.selectedRows[0]) || S.selectedRow || {};
  const receiptSlot = S.captureSlots.find(_csIsReceiptSlot);
  const hasReceiptFile = !!(receiptSlot && (S.filesBySlot[receiptSlot.key] || []).length);
  const btnSubmitReceipt = document.getElementById("btnSubmitReceipt");
  const btnSkipReceipt = document.getElementById("btnSkipReceipt");
  if (btnSubmitReceipt) btnSubmitReceipt.disabled = !hasReceiptFile;
  if (btnSkipReceipt) {
    btnSkipReceipt.classList.toggle("hidden", hasReceiptFile);
    btnSkipReceipt.innerHTML = '<i class="fas fa-clock"></i> 나중에 제출';
  }
  const btnToReceipt = document.getElementById("btnToReceipt");
  const hasReviewFiles = (S.captureSlots || []).some(slot =>
    !_csIsReceiptSlot(slot) && (S.filesBySlot[slot.key] || []).length > 0
  );
  if (btnToReceipt) btnToReceipt.innerHTML = item.isSubmitted && !hasReviewFiles
    ? '다음: 현금영수증 <i class="fas fa-arrow-right"></i>'
    : '<i class="fas fa-paper-plane"></i> 리뷰 제출 후 다음';
}

function _submitReviewThenReceipt() {
  const item = (S.selectedRows && S.selectedRows[0]) || S.selectedRow || {};
  const missing = _csRequiredReviewSlots(item);
  if (missing.length) {
    const labels = missing.map(s => s.label || s.key).join(", ");
    showToast(`${labels} 이미지를 먼저 선택해 주세요.`, "warning");
    return;
  }
  const hasReviewFiles = (S.captureSlots || []).some(slot =>
    !_csIsReceiptSlot(slot) && (S.filesBySlot[slot.key] || []).length > 0
  );
  // 이미 완료된 행의 재진입은 리뷰를 다시 제출하지 않고 영수증 단계만 연다.
  // 블로그 포스팅 URL도 새 리뷰 제출이 아니므로 이 분기 뒤에서만 검사한다.
  if (item.isSubmitted && !hasReviewFiles) {
    goStep(3);
    return;
  }
  if (_isBlogItem(item) && !_isPostUrl(document.getElementById("csMemo")?.value || "")) {
    showToast(_BLOG_POST_URL_HINT, "warning");
    return;
  }
  S.slotSubmitTrigger = "reviewThenReceipt";
  submitReview();
}

function _skipReceiptStep() {
  const item = (S.selectedRows && S.selectedRows[0]) || S.selectedRow || {};
  if (item.isSubmitted) {
    showToast("현금영수증은 발행 확정 후 따로 제출할 수 있어요.", "success");
    resetApp();
    return;
  }
  showToast("리뷰 제출을 먼저 완료해 주세요.", "warning");
  goStep(2);
}

/* ── STEP 이동 ── */
function goStep(n) {
  _preSubmitGen++;   // ★ 결정 406 후속 — 단계가 바뀌면 기다리던 제출은 무효
  _rvFailNoticeClear();   // ★ 결정 410 — 단계가 바뀌면 지난 실패 안내도 지운다
  const steps = S.receiptStepMode ? [1, 2, 3] : [1, 2];
  if (!steps.includes(n)) n = 1;
  steps.forEach(i => {
    document.getElementById(`step${i}`).classList.toggle("active", i === n);
    const sl = document.getElementById(`sl${i}`);
    sl.classList.remove("active", "done");
    if (i < n)        sl.classList.add("done");
    else if (i === n) sl.classList.add("active");
  });
  if (!S.receiptStepMode) {
    document.getElementById("step3")?.classList.remove("active");
    document.getElementById("stepFill").style.width = n === 1 ? "25%" : "100%";
  } else {
    document.getElementById("stepFill").style.width = n === 1 ? "33%" : n === 2 ? "66%" : "100%";
  }
  S.step = n;
  // STEP2 진입 시 제출 버튼 텍스트 업데이트
  if (n === 2) {
    const cnt = S.selectedRows && S.selectedRows.length > 1 ? S.selectedRows.length : 0;
    const btn = document.getElementById("btnSubmit");
    if (btn) btn.innerHTML = cnt > 1
      ? `<i class="fas fa-paper-plane"></i> ${cnt}건 모두 제출하기`
      : '<i class="fas fa-paper-plane"></i> 제출하기';
  }
  if (n === 3) _updateReceiptStepActions();
  _pastePaint();   // 단계가 바뀌면 붙여넣기 대상 칸 표시도 그 단계 기준으로
  window.scrollTo({ top: 0, behavior: "smooth" });
}

/* ── 정보 그리드 ── */
function renderInfoGrid(row, tabDisplayName) {
  const grid = document.getElementById("infoGrid");
  grid.innerHTML = "";

  // ★ 방어: row가 null/undefined/비객체여도 throw하지 않음(백지·예외 방지).
  //   빈 객체로 취급 → 실제 폴백 표시는 상위(_renderMultiInfoGrid)에서 담당.
  if (!row || typeof row !== "object") row = {};
  if (typeof tabDisplayName !== "string") tabDisplayName = tabDisplayName == null ? "" : String(tabDisplayName);

  // ── 전화번호 마스킹: 010-1234-5678 → 010-****-5678
  function maskPhone(val) {
    const s = String(val).trim();
    const m1 = s.match(/^(\d{2,3})[-.\s]?(\d{3,4})[-.\s]?(\d{4})$/);
    if (m1) return m1[1] + "-****-" + m1[3];
    const m2 = s.match(/^(\d{3})(\d{4})(\d{4})$/);
    if (m2) return m2[1] + "-****-" + m2[3];
    return s;
  }

  // ── row 키 정규화 맵 (소문자 trim)
  const rowLower = {};
  Object.entries(row).forEach(([k, v]) => { rowLower[k.trim().toLowerCase()] = v; });
  const rowLowerKeys = Object.keys(rowLower);

  /**
   * keys 배열에서 값 찾기
   * 1단계: 정확 일치
   * 2단계: 소문자 정확 일치
   * 3단계: 부분 포함 일치 (예: "쿠팡id", "네이버ID")
   */
  function findVal(keys) {
    for (const k of keys) {
      const v = row[k];
      if (v !== undefined && v !== null && String(v).trim() !== "") return v;
    }
    for (const k of keys) {
      const v = rowLower[k.trim().toLowerCase()];
      if (v !== undefined && v !== null && String(v).trim() !== "") return v;
    }
    for (const k of keys) {
      const kLow = k.trim().toLowerCase();
      for (const rk of rowLowerKeys) {
        if (rk.includes(kLow)) {
          const v = rowLower[rk];
          if (v !== undefined && v !== null && String(v).trim() !== "") return v;
        }
      }
    }
    return undefined;
  }

  /**
   * 결제금액: 헤더에 "결제" 또는 "금액" 이 포함된 키를 찾아 반환
   * (정확 일치 우선 → 부분 포함 순)
   */
  function findPaymentVal() {
    const keywords = ["결제", "금액"];
    // 내부 skip 키 제외
    const skipKeys = new Set(["_rowIndex","_sheetId","_gid","_submitCol","_tabName","_campaignName"]);
    for (const rk of rowLowerKeys) {
      if (skipKeys.has(rk)) continue;
      for (const kw of keywords) {
        if (rk.includes(kw)) {
          const v = rowLower[rk];
          if (v !== undefined && v !== null && String(v).trim() !== "") return String(v).trim();
        }
      }
    }
    return undefined;
  }

  // ── 헬퍼: 일반 단일 행 생성
  function makeRow(label, value, extraClass) {
    const el = document.createElement("div");
    el.className = "ig-row" + (extraClass ? " " + extraClass : "");
    el.innerHTML = `<div class="ig-label">${escHtml(label)}</div><div class="ig-value"><span>${escHtml(String(value))}</span></div>`;
    return el;
  }

  // ── 헬퍼: 한 행에 2칸 표시 (페어 행)
  function makePairRow(labelA, valA, labelB, valB, maskFnA, maskFnB) {
    const dispA = valA ? (maskFnA ? maskFnA(valA) : String(valA)) : null;
    const dispB = valB ? (maskFnB ? maskFnB(valB) : String(valB)) : null;
    if (!dispA && !dispB) return null;

    const el = document.createElement("div");
    el.className = "ig-row-pair";

    // 왼쪽 칸
    const cellA = document.createElement("div");
    cellA.className = "ig-pair-cell";
    if (dispA) {
      cellA.innerHTML = `<div class="ig-label">${escHtml(labelA)}</div><div class="ig-value"><span>${escHtml(dispA)}</span></div>`;
    } else {
      cellA.innerHTML = `<div class="ig-label">${escHtml(labelA)}</div><div class="ig-value" style="color:var(--t3);font-size:.8rem"><span>-</span></div>`;
    }

    // 오른쪽 칸
    const cellB = document.createElement("div");
    cellB.className = "ig-pair-cell";
    if (dispB) {
      cellB.innerHTML = `<div class="ig-label">${escHtml(labelB)}</div><div class="ig-value"><span>${escHtml(dispB)}</span></div>`;
    } else {
      cellB.innerHTML = `<div class="ig-label">${escHtml(labelB)}</div><div class="ig-value" style="color:var(--t3);font-size:.8rem"><span>-</span></div>`;
    }

    el.appendChild(cellA);
    el.appendChild(cellB);
    return el;
  }

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // 표시 순서:
  //  1. 상품명 (세부목록 displayName)
  //  1-1. 상품 컬럼값 (시트 "상품" 헤더) — displayName과 다를 때
  //  1-2. 옵션 (시트 "옵션"/"옵션1"/"옵션2"... 헤더) — 있을 때만
  //  2. 결제금액
  //  3. 주문자 / 수취인
  //  4. 아이디 / 전화번호
  //  5. 예금주
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  let hasAny = false;

  // 1. 상품명 (세부목록 displayName)
  if (tabDisplayName && tabDisplayName.trim()) {
    grid.appendChild(makeRow("상품명", tabDisplayName.trim(), "ig-row-product"));
    hasAny = true;
  }

  // 1-1. 시트 상품 컬럼 (헤더에 "상품" 포함)
  const { product: sheetProduct, options: sheetOptions } = extractProductOption(row);
  if (sheetProduct) {
    // displayName과 같으면 중복 표시 생략
    if (sheetProduct !== tabDisplayName.trim()) {
      grid.appendChild(makeRow("상품", sheetProduct, "ig-row-product"));
      hasAny = true;
    }
  }

  // 1-2. 옵션 (있을 때만, 헤더명과 값을 함께 표시)
  if (sheetOptions.length > 0) {
    sheetOptions.forEach(opt => {
      grid.appendChild(makeRow(opt.header, opt.value, "ig-row-option"));
    });
    hasAny = true;
  }

  // 2. 결제금액
  const paymentVal = findPaymentVal();
  if (paymentVal) {
    grid.appendChild(makeRow("결제금액", paymentVal, "ig-row-price"));
    hasAny = true;
  }

  // 3. 주문자 / 수취인 (페어)
  const ordererVal   = findVal(APP_CONFIG.COL_ALIASES.orderer);
  const recipientVal = findVal(APP_CONFIG.COL_ALIASES.recipient);
  if (ordererVal || recipientVal) {
    const pairRow = makePairRow("주문자", ordererVal, "수취인", recipientVal);
    if (pairRow) { grid.appendChild(pairRow); hasAny = true; }
  }

  // 4. 아이디 / 전화번호 (페어)
  const userIdVal = findVal(APP_CONFIG.COL_ALIASES.userId);
  const phoneVal  = findVal(APP_CONFIG.COL_ALIASES.phone);
  if (userIdVal || phoneVal) {
    const pairRow = makePairRow("아이디", userIdVal, "전화번호", phoneVal, null, maskPhone);
    if (pairRow) { grid.appendChild(pairRow); hasAny = true; }
  }

  // 5. 예금주
  const depositorVal = findVal(APP_CONFIG.COL_ALIASES.depositor);
  if (depositorVal) {
    grid.appendChild(makeRow("예금주", depositorVal));
    hasAny = true;
  }

  // 데이터가 전혀 없으면 폴백: row의 모든 비어있지 않은 필드 표시
  if (!hasAny) {
    const skip = new Set(["_rowIndex","_sheetId","_gid","_submitCol","_tabName","_campaignName"]);
    Object.entries(row).forEach(([k, v]) => {
      if (skip.has(k) || !v || !String(v).trim()) return;
      grid.appendChild(makeRow(k, String(v)));
    });
  }
}

/* ── 파일 업로드 ── */
function bindDragDrop() {
  const zone = document.getElementById("dropZone");
  if (!zone) return;
  zone.addEventListener("dragover",  e => { e.preventDefault(); zone.classList.add("drag-over"); });
  zone.addEventListener("dragleave", () => zone.classList.remove("drag-over"));
  zone.addEventListener("drop", e => {
    e.preventDefault(); zone.classList.remove("drag-over");
    addFiles(Array.from(e.dataTransfer.files));   // ★ 결정 408: 형식은 넣는 함수가 보고 안내한다(말없이 버리지 않는다)
  });
}
function onFilesSelected(e) { addFiles(Array.from(e.target.files)); e.target.value = ""; }

/* ── 사진 칸 3분할(PC): 왼쪽 Ctrl+V 붙여넣기 · 가운데 끌어다 놓기 · 오른쪽 파일 추가 (2026-10-20) ──
 *  사용자 요청: "저장 없이 Ctrl+V 로 바로 붙여넣기 · 어딜 누르고 붙여넣어야 하는지 불분명 · 선택했다는 시각적 표시 ·
 *  클릭 시 바로 파일탐색기를 열지 말 것 · 영역을 3분할(좌 Ctrl+V / 중앙 끌어다놓기 / 우 파일추가)".
 *  ★ PC(마우스)만 3분할을 보인다 — 휴대폰은 Ctrl+V·끌어다 놓기가 없어 종전대로 누르면 바로 사진 고르기(화면 불변).
 *  ★ 넣는 길은 클릭·드래그와 같은 addFiles / _mrAddFiles / _csAddFiles — 형식·크기(_reviewPhotoAdd · 결정 408)·AI 사전확인 사본 0.
 *  ★ 선택된 칸 = 마지막으로 누른 칸 · 아직 안 눌렀으면 비어 있는 첫 칸. 실선 파란 테두리 + 왼쪽 칸 "✓ 선택됨"(css .paste-target).
 *  ★ 파일 탐색기는 오른쪽 [파일 추가]만 연다. 칸의 다른 곳을 누르면 그 칸을 선택만 한다.
 *  ★ Ctrl+V 는 화면 어디서나 → 선택된 칸. 클립보드에 사진이 없으면 가로채지 않는다(비고란 글자 붙여넣기 그대로).
 *  ★ 지금 보이는 단계 화면의 보이는 칸에서만 받는다 — 구매양식 일괄 캡처(_batchMountDropzone)와 겹쳐 받지 않는다. */
const _PASTE_ZONE_SEL = "#dropZone, .mr-slot-dropzone";
let _pasteZoneId = "";
function _isPcPointer() {
  try { return window.matchMedia("(hover:hover) and (pointer:fine)").matches; } catch (_) { return false; }
}
function _pasteZones() {
  const pane = document.querySelector(".step-pane.active");
  if (!pane || !pane.offsetParent) return [];
  return [...pane.querySelectorAll(_PASTE_ZONE_SEL)].filter(z => z.id && z.offsetParent);
}
function _pasteZoneFiles(z) {
  if (z.id === "dropZone") return S.files || [];
  let m = z.id.match(/^mrDz_(\d+)$/); if (m) return (S.filesByIdx && S.filesByIdx[m[1]]) || [];
  m = z.id.match(/^csDz_(.+)$/);     if (m) return (S.filesBySlot && S.filesBySlot[m[1]]) || [];
  return [];
}
/** 사용자가 누른 칸이 먼저 · 아니면 "비어 있는 첫 칸"(이미 제출한 칸은 비어 보여도 건너뛴다 — 덮어쓰기 방지).
 *  ★ 자동으로 고른 칸은 _pasteZoneId 에 적지 않는다 — 적으면 한 칸이 찬 뒤에도 같은 칸에 계속 쌓인다(누른 칸만 기억). */
function _pasteTargetZone() {
  const zones = _pasteZones(); if (!zones.length) return null;
  const done = z => { const sl = z.closest && z.closest(".mr-slot"); return !!(sl && sl.dataset.submitted === "1"); };
  return zones.find(z => z.id === _pasteZoneId) || zones.find(z => !_pasteZoneFiles(z).length && !done(z))
    || zones.find(z => !done(z)) || zones[0];
}
function _pastePaint() {
  const t = _pasteTargetZone();
  document.querySelectorAll(".paste-target").forEach(z => { if (z !== t) z.classList.remove("paste-target"); });
  if (t && !t.classList.contains("paste-target")) t.classList.add("paste-target");
}
function _pasteZoneLabel(z) {
  if (z.id === "dropZone") return "리뷰 캡처";
  const slot = z.closest(".mr-slot");
  const num = slot && slot.querySelector(".mr-slot-num"), tt = slot && slot.querySelector(".mr-slot-title");
  const title = tt ? String((tt.firstChild && tt.firstChild.textContent) || tt.textContent || "").trim() : "";
  return (num ? num.textContent.trim() + "번 " : "") + (title || "사진");
}
function _zonePickerInput(z) {
  if (z.id === "dropZone") return document.getElementById("imgInput");
  let m = z.id.match(/^mrDz_(\d+)$/); if (m) return document.getElementById("mrFile_" + m[1]);
  m = z.id.match(/^csDz_(.+)$/);     if (m) return document.getElementById("csFile_" + m[1]);
  return null;
}
/** 3분할 막대(PC 전용 — css 가 휴대폰에서 숨긴다). 칸마다 하나씩, 미리보기 뒤에 둔다(사진이 있으면 한 줄로 줄어든다). */
function _dzSplitHtml() {
  return '<div class="dz-split">'
    + '<button type="button" class="ds-cell ds-paste" data-act="paste"><i class="fas fa-paste"></i><b>Ctrl+V</b><span class="ds-sub">캡처 후 붙여넣기</span></button>'
    + '<div class="ds-cell ds-drop"><i class="fas fa-hand-pointer"></i><b>끌어다 놓기</b><span class="ds-sub">사진을 여기로</span></div>'
    + '<button type="button" class="ds-cell ds-file" data-act="file"><i class="fas fa-folder-open"></i><b>파일 추가</b><span class="ds-sub">내 PC에서 고르기</span></button>'
    + '</div>';
}
/** 사진 칸을 눌렀을 때. PC = 3분할(왼쪽 붙여넣기 · 오른쪽 파일 추가 · 그 밖은 선택만) / 휴대폰 = 종전대로 바로 사진 고르기. */
function _zoneTap(e, z) {
  if (!z) return;
  const cell = e && e.target && e.target.closest && e.target.closest(".ds-cell");
  if (!cell && e && e.target && e.target.closest && e.target.closest("button")) return;   // 사진 삭제(×) 등은 각자 처리
  if (!_isPcPointer()) {
    if (e && e.target && e.target.tagName === "INPUT") return;   // 칸을 덮은 파일 입력을 직접 누른 경우 = 브라우저가 이미 연다
    const inp = _zonePickerInput(z); if (inp) inp.click();
    return;
  }
  _pasteZoneId = z.id; _pastePaint();
  const act = cell && cell.dataset.act;
  if (act === "file") { const inp = _zonePickerInput(z); if (inp) inp.click(); }
  else if (act === "paste") _zonePasteFromClipboard(z);
}
/** 왼쪽 [Ctrl+V] 칸을 눌렀을 때 — 그 칸을 선택하고 클립보드 사진을 바로 읽어 넣는다.
 *  못 읽으면(권한 거절·미지원·사진 없음) 이유와 "키보드 Ctrl+V" 를 안내 — 칸은 이미 선택돼 있어 Ctrl+V 가 그리로 간다. */
async function _zonePasteFromClipboard(z) {
  const KEY_HINT = "키보드에서 Ctrl+V 를 눌러주세요 — 선택한 칸에 들어갑니다.";
  if (!(navigator.clipboard && navigator.clipboard.read)) { showToast("이 브라우저는 눌러서 붙여넣기를 못 해요. " + KEY_HINT, "info", 5000); return; }
  let items;
  try { items = await navigator.clipboard.read(); }
  catch (_) { showToast("브라우저가 클립보드 읽기를 막았어요. " + KEY_HINT, "warning", 5000); return; }
  const blobs = [];
  for (const it of items || []) {
    const ty = (it.types || []).find(t => t.startsWith("image/"));
    if (ty) { try { blobs.push(await it.getType(ty)); } catch (_) {} }
  }
  if (!blobs.length) { showToast("클립보드에 사진이 없어요. 먼저 화면을 캡처(Win+Shift+S)한 뒤 Ctrl+V 를 누르거나 다시 눌러주세요.", "warning", 5000); return; }
  _pasteInto(z, blobs);
}
/** 붙여넣은 사진(클립보드 Blob/File)을 그 칸에 넣는다 — 클릭·드래그와 같은 함수로.
 *  ★ 성공 안내는 실제로 받아들여진 장수만(크기·형식 불가·읽기 실패는 넣는 함수 _reviewPhotoAdd 가 오류 안내). */
async function _pasteInto(z, imgs) {
  // 클립보드 사진은 이름이 없거나 모두 image.png 라 구분되게 다시 붙인다(내용은 그대로)
  const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, "");
  const files = imgs.map((f, k) => {
    const ext = String((f.type || "image/png").split("/")[1] || "png").replace("jpeg", "jpg");
    try { return new File([f], `붙여넣기_${stamp}${imgs.length > 1 ? "_" + (k + 1) : ""}.${ext}`, { type: f.type || "image/png" }); } catch (_) { return f; }
  });
  const before = _pasteZoneFiles(z).length;
  let m;
  if (z.id === "dropZone") await addFiles(files);
  else if ((m = z.id.match(/^mrDz_(\d+)$/))) await _mrAddFiles(Number(m[1]), files);
  else if ((m = z.id.match(/^csDz_(.+)$/))) await _csAddFiles(m[1], files);
  else return;
  const took = _pasteZoneFiles(z).length - before;
  if (took > 0) showToast(`붙여넣은 사진 ${took}장을 「${_pasteZoneLabel(z)}」 칸에 넣었어요`, "success");
  _pastePaint();
}
function bindPasteUpload() {
  // 칸이 새로 그려지거나(다건·슬롯 전환) 사진이 들어가 "비어 있는 첫 칸"이 바뀌면 표시를 다시 맞춘다
  let raf = 0;
  new MutationObserver(() => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; _pastePaint(); }); })
    .observe(document.body, { childList: true, subtree: true });
  document.addEventListener("paste", e => {
    if (!_pasteZones().length) return;
    const imgs = [...((e.clipboardData && e.clipboardData.items) || [])]
      .filter(i => i.kind === "file" && i.type && i.type.startsWith("image/")).map(i => i.getAsFile()).filter(Boolean);
    if (!imgs.length) return;                 // 사진이 아니면 그대로(글자 붙여넣기 보존)
    e.preventDefault();
    const z = _pasteTargetZone(); if (!z) return;
    _pasteInto(z, imgs);
  });
}

/**
 * ★ 개선: 파일 선택 즉시 Base64 변환 후 { file, b64, size, type, name } 객체로 저장
 *   → submitReview() 시점에 File 참조가 만료되는 Android WebView 문제 방지
 */
async function addFiles(files) {
  // ★ 결정 408: 받는 규칙(형식·한 장·합계)은 _reviewPhotoAdd 한 곳 — 줄인 뒤(보낼 크기)로 판정한다.
  await _reviewPhotoAdd(S.files, files);
  renderPreviews();
  _preCheckFiles('single', 'dropZone', S.files, { ..._preCtx(0), slotKey: 'review' });
}
function removeFile(i) {
  _rvFailNoticeClear();   // 결정 410
  S.files.splice(i, 1);
  renderPreviews();
  _preCheckFiles('single', 'dropZone', S.files, { ..._preCtx(0), slotKey: 'review' });
}
function renderPreviews() {
  _rvDraftSync();   // ★ 결정 413 — 사진이 바뀌면 이어서 보기 칸·떠나기 확인·beforeunload 를 맞춘다
  const ph   = document.getElementById("dzPlaceholder");
  const prev = document.getElementById("dzPreview");
  if (!ph || !prev) return;
  if (S.files.length === 0) { ph.style.display = ""; hide(prev); prev.innerHTML = ""; return; }
  ph.style.display = "none"; show(prev); prev.innerHTML = "";
  S.files.forEach((fo, i) => {
    const item = document.createElement("div"); item.className = "prev-item";
    const img  = document.createElement("img");
    // ★ b64 데이터URL로 미리보기 (File 참조 불필요)
    img.src = `data:${fo.type};base64,${fo.b64}`;
    const del = document.createElement("button"); del.className = "prev-del";
    del.innerHTML = '<i class="fas fa-times"></i>';
    del.onclick = e => { e.stopPropagation(); removeFile(i); };
    item.append(img, del); prev.appendChild(item);
  });
  const add = document.createElement("div"); add.className = "prev-add";
  add.innerHTML = '<i class="fas fa-plus"></i><span>추가</span>';
  add.onclick = e => { e.stopPropagation(); document.getElementById("imgInput").click(); };   // 휴대폰 전용(PC 는 3분할 [파일 추가] — css 로 숨김)
  prev.appendChild(add);
}

/* ── 동시진행 리뷰 증빙 — 서버가 준 captureSlots(channel+role)·evidenceRevision 만 따른다 ──
   화면이 역할을 추측하지 않는다. 정보가 없으면 옛 단일 리뷰 경로로 돌리지 않고 새로고침을 안내한다. */
function _dualReviewItem(item) {
  return !!(item && (item.purchaseConditionSnapshot || item.purchase_condition_snapshot));
}
function _dualReviewSlotsReady(slots) {
  return Array.isArray(slots) && slots.length > 0 && slots.every(s => s && typeof s.key === 'string' && s.key
    && (s.channel === 'naver' || s.channel === 'coupang') && (s.role === 'review' || s.role === 'receipt')
    && Number.isSafeInteger(s.evidenceRevision) && s.evidenceRevision >= 0);
}
async function _dualReviewPost(path, body, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetch(API_BASE_URL + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ..._getAuthHeaders() }, body: JSON.stringify(body), signal: controller.signal });
  } catch (e) {
    // ★ 결정 457 — 끊김·시간 초과는 공용 문구(인터넷 연결 · 오래 걸림)가 말한다
    throw Object.assign(new Error('연결을 확인하지 못했습니다. 잠시 후 다시 시도해주세요.'), { _transport: true, timeout: !!(e && e.name === 'AbortError') });
  } finally { clearTimeout(timer); }
  let data = null;
  try { data = await response.json(); } catch (_) { data = null; }
  if (!response.ok || !data || data.ok !== true) throw _dualReviewFailure(response.status, data);
  return data;
}
/** ★ 결정 457(M3) — 동시진행 리뷰의 거절을 쉬운 한국어로(서버 응답은 그대로 · 문구 표는 여기 한 곳).
 *  서버가 4xx 로 거절하면 영문 코드(`duplicate_evidence` …)를 error 로 보낸다. 413·429·5xx·끊김은 공용 문구(_rvFailReason)가 맡도록 상태 코드만 붙이고,
 *  다시 눌러도 같은 거절인 것은 closed(= 「다시 눌러」 꼬리를 붙이지 않음). 「새로고침」은 권하지 않는다(넣은 사진이 지워진다). */
function _dualReviewFailure(status, data) {
  const STALE = ["이 화면의 정보가 오래됐어요. 리뷰내역에서 이 건을 다시 열어 주세요 (넣은 사진은 다시 넣어야 할 수 있어요).", true];
  const ASK = ["이 건은 지금 이 화면에서 제출할 수 없어요. 담당자에게 문의해 주세요.", true];
  const NOT_READY = "동시진행 리뷰 제출이 아직 준비 중이에요. 잠시 후 다시 시도해 주세요.";
  const T = {
    duplicate_evidence: ["이미 낸 사진과 같아요. 다른 사진으로 바꾼 뒤 다시 제출해 주세요.", false],
    review_image_invalid: ["사진을 읽을 수 없어요. 다른 사진으로 바꾼 뒤 다시 제출해 주세요.", false],
    review_board_write_failed: ["제출 기록을 남기지 못했어요. 잠시 후 다시 눌러 주세요.", false],
    dual_channel_not_ready: [NOT_READY, false],
    review_revision_changed: STALE, review_scope_changed_retry: STALE, review_file_changed: STALE, review_upload_proof_invalid: STALE, order_target_changed: STALE,
    order_cancelled: ["취소된 주문이에요. 이 건은 리뷰를 낼 수 없어요. 궁금한 점은 담당자에게 문의해 주세요.", true],
    reviewer_auth_required: ["로그인이 풀렸어요. 리뷰어 홈에서 다시 로그인한 뒤 이 건을 다시 열어 주세요.", true],
    review_owner_changed: ASK, dual_slot_invalid: ASK, dual_order_required: ASK, order_target_ambiguous: ASK, review_scope_incomplete: ASK,
    review_folder_missing: ASK, dual_body_invalid: ASK, staff_actor_required: ASK,
  };
  const code = data && typeof data.code === "string" ? data.code : "";
  const serverText = data && typeof data.error === "string" ? data.error.trim() : "";
  const korean = /[가-힣]/.test(serverText);
  let text = "", closed = false, friendly = false;
  if (T[code]) { text = T[code][0]; closed = T[code][1]; friendly = true; }
  else if (status === 404) { text = NOT_READY; friendly = true; }   // 경로 자체가 없다 = 정말 아직 준비 중
  else if (status === 401 || status === 403) { text = korean ? serverText : "로그인이 풀렸어요. 리뷰어 홈에서 다시 로그인한 뒤 이 건을 다시 열어 주세요."; closed = true; friendly = true; }
  else if (status === 413 || status === 429 || status >= 500 || !data) { /* 공용 문구(_rvFailReason)가 상태 코드로 말한다 */ }
  else if (korean) { text = serverText; friendly = true; }   // 서버가 한국어로 말한 4xx 는 그대로
  else { text = ASK[0]; closed = true; friendly = true; }   // 모르는 영문 코드 = 다시 눌러도 안 되는 거절
  return Object.assign(new Error(text || serverText || "dual review failed"), {
    status, _httpStatus: status, code, badResponse: !data, rvFriendly: friendly, rvClosed: closed,
  });
}
function _dualReviewTarget(item) {
  return { orderSubmissionId: item.orderSubmissionId, sheetId: item.sheetId, tabName: item.tabName, rowIndex: item.rowIndex };
}
// 사진 한 장 = review-stage 한 번. 서버가 돌려준 revision 을 다음 사진의 expectedRevision 으로 잇는다.
async function _dualReviewStageSlot(item, slot, files, tokens) {
  for (const fo of files) {
    if (fo._dualReviewToken) { tokens.push(fo._dualReviewToken); continue; }   // 재시도 — 이미 보관된 사진은 다시 올리지 않는다
    if (!fo.b64) throw new Error("이미지 데이터가 없습니다. 다시 선택해주세요.");
    const expectedRevision = slot.evidenceRevision;
    const staged = await _dualReviewPost('/api/image/dual/review-stage', { ..._dualReviewTarget(item),
      slotKey: slot.key, imageBase64: fo.b64, mimeType: fo.type || "image/jpeg", expectedRevision }, 180000);
    if (staged.slotKey !== slot.key || staged.channel !== slot.channel || staged.role !== slot.role
      || staged.revision !== expectedRevision + 1 || typeof staged.uploadToken !== 'string' || !staged.uploadToken) {
      throw _dualReviewFailure(409, { code: 'review_revision_changed' });   // ★ 결정 457 — 서버가 준 번호가 어긋남 = 화면 정보가 낡음(새로고침을 권하지 않는다)
    }
    slot.evidenceRevision = staged.revision;
    fo._dualReviewToken = staged.uploadToken;
    tokens.push(staged.uploadToken);
  }
}

/* ── 캡처 슬롯 모드 제출 (단일 행에 리뷰/현금영수증 등 여러 종류 캡처) ── */
/* ★ 결정 410 — 리뷰 제출 실패는 **화면에 남긴다**(점검 2026-11-24 M2) · 실패 문구는 **한 벌**(M3) · 여러 건 일부 실패는 **어느 건인지**(L4).
 *   종전: 실패 안내가 3.5초 토스트 하나뿐 → 사진은 그대로·버튼은 「제출하기」라 화면이 누르기 전과 같아 「제출됐나?」 헷갈렸다.
 *         문구는 「모든 제출에 실패했습니다: 1번 오류: 서버 응답 파싱 실패 (HTTP 502)」처럼 개발자 말 · 업로드 끊김은 토스트 2개.
 *   이제: [제출하기] 바로 위 빨간 상자(_rvFailNoticeShow)가 다음 제출·사진 넣기/빼기·단계 이동 때까지 남는다. 사진·비고는 그대로.
 *         문구는 _rvFailReason 한 곳 — 쉬운 한국어로 바꾸는 바탕은 api.js apiFriendlyErrorMessage(결정 359, _ofFriendlyErr 경유). */
function _rvFailReason(x, fallback) {
  const o = x && typeof x === "object" ? x : { message: String(x == null ? "" : x) };
  if (o.rvFriendly) return o.message;   // 이미 바꾼 문구(_rvFailErr)
  const st = Number(o._httpStatus || o.httpStatus) || 0;
  if (o.code === "REVIEW_CLOSED_NO_REVIEW") return "리뷰 제출 기한이 지나 마감된 건이에요. 궁금한 점은 담당자에게 문의해 주세요.";
  if (o.cancelled || o.rvCancelled) return "사진 올리기를 멈췄어요. 다시 눌러 주세요.";   // ★ 결정 461 — 리뷰어가 [멈추고 다시 하기]를 누름(인터넷 탓으로 말하지 않는다)
  if (st === 413) return "사진 용량이 너무 커서 보내지 못했어요. 사진 수를 줄여 다시 제출해 주세요.";
  if (st === 429) return "사진 올리기 요청이 잠시 많았어요. 1분 뒤 [제출하기]를 다시 눌러 주세요.";
  if (o._transport && o.timeout) return "사진을 올리는 데 시간이 너무 오래 걸렸어요. 인터넷 연결이 좋은 곳에서 다시 눌러 주세요.";
  if (o._transport) return "인터넷 연결이 불안정해요. 연결을 확인하고 다시 눌러 주세요.";
  if (st >= 500 || o.badResponse) return "서버에 일시적인 문제가 있어요. 잠시 후 다시 눌러 주세요.";
  // 옛 api.js 가 캐시에 남아 바탕 함수가 없으면 _ofFriendlyErr 는 기본 문구만 준다 — 서버가 준 한국어 사유는 가리지 않는다.
  const raw = String(o.message != null && o.message !== "" ? o.message : (o.error || "")).trim();
  if (typeof apiFriendlyErrorMessage !== "function" && /[가-힣]/.test(raw)) return raw;
  return _ofFriendlyErr(o, fallback || "제출하지 못했어요. 잠시 후 다시 눌러 주세요.");
}
/** ★ 결정 456(L4) — 칸 이름 뒤에 붙는 「이/가」: 마지막 글자 받침으로 고른다(한글이 아니면 「이(가)」). */
function _rvJosa(word, withBatchim, without) {
  const c = String(word || "").trim().slice(-1).charCodeAt(0);
  if (!(c >= 0xAC00 && c <= 0xD7A3)) return withBatchim + "(" + without + ")";
  return (c - 0xAC00) % 28 ? withBatchim : without;
}
/** 실패 결과(업로드·기록 응답 또는 예외)를 쉬운 문구의 Error 로 — catch 에서 다시 바꾸지 않는다. */
function _rvFailErr(x, fallback) {
  const e = new Error(_rvFailReason(x, fallback));
  e.rvFriendly = true;
  e.rvClosed = !!(x && typeof x === "object" && (x.code === "REVIEW_CLOSED_NO_REVIEW" || x.rvClosed));   // 마감 = 다시 눌러도 안 된다
  e.rvCancelled = !!(x && typeof x === "object" && (x.cancelled || x.rvCancelled));   // 결정 461 — 리뷰어가 멈춤 = 남은 업로드도 멈춘다
  return e;
}
/** 여러 건 화면에서 그 건을 가리키는 말 — 「2번 ○○상품(옵션)」 */
function _rvItemLabel(item, idx) {
  const it = item || {};
  const name = String(it.tcDisplayName || it.productName || "").trim();
  let opt = "";
  try {
    const { options } = extractProductOption(it.row || {});
    const v = (options || []).map(o => o.value).filter(Boolean).join("/");
    if (v) opt = ` (${v})`;
  } catch (_) {}
  return `${idx + 1}번${name ? " " + name : ""}${opt}`;
}
function _rvItemKey(item) {
  const it = item || {};
  return [it.sheetId || "", it.tabName || "", it.rowIndex == null ? "" : it.rowIndex].join("|");
}
/** 남는 실패 안내 지우기 — 다음 제출·사진 넣기/빼기·단계/화면 이동 때. */
function _rvFailNoticeClear() {
  const el = document.getElementById("rvSubmitFailNotice");
  if (el && typeof el.remove === "function") el.remove();
}
/** [제출하기] 바로 위에 남는 빨간 안내(결정 410). 모양은 첨부 칸의 「이미 제출했던 사진」 상자(_preRenderDup)와 같다. */
function _rvFailNoticeShow(btn, title, lines, tail) {
  _rvFailNoticeClear();
  if (!btn || typeof document.createElement !== "function") return null;
  const nav = typeof btn.closest === "function" ? btn.closest(".step-nav") : null;
  const before = nav || btn;
  const host = before && before.parentNode;
  if (!host || typeof host.insertBefore !== "function") return null;
  const el = document.createElement("div");
  el.id = "rvSubmitFailNotice";
  el.className = "rv-fail-notice";
  if (el.setAttribute) { el.setAttribute("role", "alert"); el.setAttribute("aria-live", "assertive"); }
  el.style.cssText = "margin-top:14px;padding:10px 12px;border-radius:9px;background:#FEF3F2;"
    + "border:1px solid #F3C8C4;color:#B42318;font-size:.78rem;font-weight:700;line-height:1.5;word-break:keep-all";
  el.innerHTML = `<i class="fas fa-circle-exclamation"></i> ${escHtml(title)}`
    + (lines || []).filter(Boolean).map(l => `<div style="font-weight:500;margin-top:4px;color:#7F1D1D">${escHtml(l)}</div>`).join("")
    + (tail ? `<div style="font-weight:500;font-size:.72rem;margin-top:7px;padding:8px 9px;border-radius:7px;background:#F7F8FA;color:#657083">${escHtml(tail)}</div>` : "");
  host.insertBefore(el, before);
  try { if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "nearest", behavior: "smooth" }); } catch (_) {}
  return el;
}
/** 완료 창 제목·[실패한 건 다시 내기] 단추 — 일부만 제출됐을 때만 바꾼다(그 밖엔 종전 모양 「제출 완료!」 · 단추 1개). */
function _rvSuccessModalPrep(partialLeft, headingOnly) {
  const modal = document.getElementById("successModal");
  if (!modal || typeof modal.querySelector !== "function") return;
  const h2 = modal.querySelector("h2");
  if (h2) h2.textContent = partialLeft > 0 ? "일부만 제출됐어요" : "제출 완료!";
  // 일부 실패에 초록 확인 표시를 그대로 두면 「다 됐다」로 읽힌다 — 주황 느낌표로 바꾸고, 전부 성공이면 원래대로.
  const circle = modal.querySelector(".success-circle");
  if (circle) {
    circle.style.background = partialLeft > 0 ? "#fff4e5" : "";
    circle.style.color = partialLeft > 0 ? "#d97706" : "";
    const ic = circle.querySelector("i");
    if (ic) ic.className = partialLeft > 0 ? "fas fa-exclamation" : "fas fa-check";
  }
  if (headingOnly) return;   // ★ 결정 456(L4) — 동시진행 칸 부분 제출: 머리글·아이콘만 바꾼다(「닫고 실패한 N건 다시 내기」 단추는 여러 건 화면 것이다)
  let rb = document.getElementById("btnSuccessRetryFailed");
  if (!partialLeft) { if (rb && typeof rb.remove === "function") rb.remove(); return; }
  const box = modal.querySelector(".modal-box");
  if (!rb && box && typeof document.createElement === "function") {
    rb = document.createElement("button");
    rb.id = "btnSuccessRetryFailed";
    rb.type = "button";
    rb.className = "btn-ghost full-width";
    rb.style.cssText = "width:100%;justify-content:center;margin-top:8px";
    rb.addEventListener("click", _rvCloseForRetry);
    box.appendChild(rb);
  }
  if (rb) rb.innerHTML = `<i class="fas fa-redo"></i> 닫고 실패한 ${partialLeft}건 다시 내기`;
}
/** 실패 안내 끝줄 — 사진·비고가 그대로라는 것 + (이유가 할 일을 말하지 않을 때만) 다시 누르라는 말. 마감(다시 눌러도 안 됨)이면 없음. */
function _rvRetryTail(btn, closed, reason) {
  if (closed) return "";
  if (/다시 (눌러|제출해|선택|넣어|시도해)/.test(String(reason || ""))) return "넣은 사진과 비고는 그대로 있어요.";
  const which = btn && btn.id === "btnSubmit" ? "[제출하기]를" : "아래 버튼을";
  return `넣은 사진과 비고는 그대로 있어요. 확인한 뒤 ${which} 다시 눌러 주세요.`;
}
/** 완료 창을 닫고 제출 화면으로 — 실패한 건의 사진·비고는 그대로 있고, 제출된 건은 다시 올리지 않는다(S.mrDoneKeys). */
function _rvCloseForRetry() {
  hide("successModal");
  _rvBackClosed("successModal");   // ★ 결정 413 — 뒤로가기로 닫혔으면 도우미가 이미 뺐다(두 번 되돌리지 않음)
  _rvSuccessModalPrep(0);
  const n = document.getElementById("rvSubmitFailNotice");
  try { if (n && typeof n.scrollIntoView === "function") n.scrollIntoView({ block: "center", behavior: "smooth" }); } catch (_) {}
}

async function _submitReviewSlots(item) {
  _rvFailNoticeClear();   // ★ 결정 410 — 다음 제출을 누르면 지난 실패 안내를 지운다
  _rvSuccessModalPrep(0);
  const slots = S.captureSlots || [];
  const submitted = new Set(Array.isArray(item.submittedSlots) ? item.submittedSlots : []);
  const slotSubmitTrigger = S.slotSubmitTrigger;
  S.slotSubmitTrigger = null;
  const dualReview = _dualReviewItem(item);
  if (dualReview && !_dualReviewSlotsReady(slots)) {
    showToast("두 구매처 리뷰 정보를 불러오지 못했어요. 리뷰내역에서 이 건을 다시 열어 주세요.", "error");   // ★ 결정 457 — 새로고침을 권하지 않는다(넣은 사진이 지워진다)
    return;
  }

  /* ★ 결정 512 — 구간표가 있는 블로그 신청은 [받았어요]를 누르기 전에 포스팅을 낼 수 없다(서버도 409 로 막는다 — 여기서 먼저 알려 첨부를 올리기 전에 끝낸다). */
  if (typeof _bfbItem === "function" && _bfbItem(item) && !item.blogFastBonus.deliveredYmd) {
    showToast("먼저 [받았어요]를 눌러 주세요. 상품을 받은 날을 남긴 뒤에 포스팅을 제출할 수 있어요.", "warning");
    try { const bx = document.getElementById("bfbBox"); if (bx && typeof bx.scrollIntoView === "function") bx.scrollIntoView({ block: "center", behavior: "smooth" }); } catch (_) {}
    return;
  }

  const btn = slotSubmitTrigger === "reviewThenReceipt"
    ? document.getElementById("btnToReceipt")
    : (S.receiptStepMode && S.step === 3)
    ? document.getElementById("btnSubmitReceipt")
    : document.getElementById("btnSubmit");
  // ★ 결정 406: 사진 확인이 아직 도는 중이면 끝날 때까지(최대 25초) 기다렸다가 **이어서** 제출한다.
  //   아래 검사(올릴 칸·블로그 URL·용량)는 기다린 **뒤의** 사진 상태로 한다.
  if (!(await _preAwaitChecks(btn))) return;

  // 2단계에서는 리뷰만, 3단계에서는 현금영수증만 업로드한다.
  const slotsToUpload = slots.filter(s =>
    (S.filesBySlot[s.key] || []).length > 0
    && (slotSubmitTrigger === "reviewThenReceipt" ? !_csIsReceiptSlot(s) : true)
  );

  const requiredReviewKeys = slots
    .filter(s => !_csIsReceiptSlot(s) && s.required !== false)
    .map(s => s.key);
  const reviewWasComplete = !!item.isSubmitted || requiredReviewKeys.every(k => submitted.has(k));
  // 완료된 작업의 재진입은 작업 종류와 무관하게 영수증 파일만 추가한다. 블로그도 여기서
  // 포스팅 URL을 다시 요구하거나 submitReview를 재호출하면 기존 완료 시각·메모가 덮인다.
  const receiptOnlyAfterComplete = reviewWasComplete
    && slotsToUpload.length > 0
    && slotsToUpload.every(_csIsReceiptSlot);

  /* ★ 127(사용자 확정 2026-08-19): 블로그도 **캡처 + 포스팅URL 둘 다** 필수 — M4-2 의
     "캡처 0장 허용"을 뒤집었다. 이미 제출한 슬롯이 있는 재제출(URL 만 고침)은 캡처 재첨부 불요. */
  const _blogSlot = _isBlogItem(item);
  if (_blogSlot && !receiptOnlyAfterComplete
      && !_isPostUrl(document.getElementById("csMemo")?.value || "")) {
    showToast(_BLOG_POST_URL_HINT, "warning");
    return;
  }
  if (slotsToUpload.length === 0 && !(_blogSlot && submitted.size > 0)) {
    showToast("제출할 캡처 이미지를 1장 이상 첨부해주세요.", "warning");
    return;
  }

  // ★ 1차 필터에 잠긴 슬롯이 남아 있으면 제출하지 않는다(우회 체크한 것은 통과).
  if (_preHasBlock()) {
    showToast(_preBlockedMessage() || "리뷰 화면이 아닌 것 같아요. 파일을 다시 골라주세요.", "warning");
    return;
  }

  // ★ 결정 408: 크기는 **보낼(줄인 뒤) 사진**으로, 실제로 한 번에 보내는 단위(칸마다 업로드 1번)로 본다.
  //   종전 = 원본 크기 합 15MB(칸 전체) — 스크린숏 몇 장으로 막혔다. 올리기 전에 전부 본다.
  for (const slot of slotsToUpload) {
    const big = _reviewPhotoSendCheck(S.filesBySlot[slot.key] || [], `「${slot.label || slot.key}」 칸의 `);
    if (big) { showToast(big, "warning"); return; }
  }

  if (!btn) return;
  btn.disabled = true;

  const reviewerName = item.recipientName || item.displayName || "이름없음";
  const { options: rowOpts } = extractProductOption(item.row || {});
  const optionFolderName = rowOpts.map(o => o.value).filter(Boolean).join(" ").trim();
  const memo = document.getElementById("csMemo")?.value.trim() || "";

  const uploadErrors = [];
  const uploadReasons = [];   // 결정 410 — 칸 이름 없는 이유만(칸이 하나일 때 안내)
  const slotOutcome = {};   // 자동 분류 결과: { stayed(그 칸에 남은 파일 있음), movedTo:[대상 슬롯키] }
  let replacedCurrent = false;
  let reviewUploadBatchId = null;
  const dualUploadTokens = [];
  let dualDone = null;
  try {
    // ── 슬롯별 업로드 (슬롯당 1회 호출, slotKey 전달) ──
    for (const slot of slotsToUpload) {
      const files = S.filesBySlot[slot.key] || [];
      const status = document.getElementById("csStatus_" + slot.key);
      if (status) { status.textContent = "업로드 중..."; status.className = "mr-slot-status wait"; }
      showLoading(`${slot.label || slot.key} 업로드 중...`);
      btn.innerHTML = `<i class="fas fa-circle-notch fa-spin"></i> ${escHtml(slot.label || slot.key)} 업로드 중...`;
      try {
        if (dualReview) {
          await _dualReviewStageSlot(item, slot, files, dualUploadTokens);
          slotOutcome[slot.key] = { stayed: true, movedTo: [] };
          _csClearRouteNotice(slot.key);
          _csClearVerdict(slot.key);
          if (status) { status.textContent = "✓ 업로드됨"; status.className = "mr-slot-status ok"; }
          continue;
        }
        const fileData = files.map(fo => fo.b64);
        if (fileData.some(b => !b)) throw new Error("이미지 데이터가 없습니다. 다시 선택해주세요.");
        const upRes = await gasPostUpload({
          action:           "uploadReviewImage",
          sheetId:          item.sheetId,
          tabName:          item.tabName,
          gid:              item.gid,
          rowIndex:         item.rowIndex,
          reviewerName,
          submitCol:        item.submitCol,
          campaignName:     item.campaignName,
          optionFolderName,
          memo,
          slotKey:          slot.key,
          files: fileData.map((b64, fi) => ({
            name:     reviewerName + "_" + (fi + 1),
            mimeType: files[fi].type || "image/jpeg",
            data:     b64,
          }))
        }, 180000, { quiet: true, cancelAfterMs: 20000 });   // ★ 결정 410 — 실패는 이 화면이 한 번만 알린다 · 결정 461 — 20초 넘으면 [멈추고 다시 하기]
        replacedCurrent = replacedCurrent || !!(upRes && upRes.replacedCurrent);
        if (!upRes || (!upRes.ok && !upRes.success)) {
          // 전부 중복 반려로 실패한 경우 — 그 슬롯에 빨간 안내를 남기고 실패로 처리
          const rj0 = upRes && Array.isArray(upRes.files) ? upRes.files.find(r => r && r.rejected) : null;
          if (rj0) {
            slotOutcome[slot.key] = { stayed: false, movedTo: [] };
            _csShowVerdict(slot.key, rj0.message || "이미 제출된 파일과 같아 등록되지 않았어요.", true);
            if (rj0.duplicate) _showDuplicateBlockModal(rj0.duplicate, document.getElementById('csSlot_' + slot.key));
          }
          throw _rvFailErr(upRes, "사진을 올리지 못했어요. 잠시 후 다시 눌러 주세요.");
        }
        /* ★ AI 검수 결과(3단계) — 슬롯 형식이 다르면 그 자리에 경고를 띄우고 재첨부를 권한다.
           업로드는 이미 끝났고 제출도 막지 않는다(오탐으로 정당한 제출이 차단되는 쪽이 더 나쁘다).
           다시 올리면 교체되고, 그대로 두면 관리자 알림에 남아 사람이 확인한다.
           ★ 자동 분류: routed(다른 칸으로 이동) / rejected(중복 반려)가 오면 그 사실을
             그 슬롯 자리에 안내한다 — 이동으로 비워진 필수 칸은 아래 완료 판정에서 미충족. */
        const flist = upRes.files || [];
        const rejectedF = flist.filter(r => r && r.rejected);
        const routedF = flist.filter(r => r && r.routed);
        const stayed = flist.some(r => r && r.fileId && !r.routed);
        const suppliedReview = (slot.key === 'review' && stayed)
          || routedF.some(r => r.routed && r.routed.to === 'review');
        if (suppliedReview && upRes.uploadBatchId) reviewUploadBatchId = upRes.uploadBatchId;
        slotOutcome[slot.key] = { stayed, movedTo: routedF.map(r => r.routed.to) };
        const bad = flist.find(r => r && r.verdict && r.verdict.status === "mismatch" && !r.routed && !r.rejected);
        if (rejectedF.length) {
          _csClearRouteNotice(slot.key);
          _csShowVerdict(slot.key, rejectedF[0].message || "이미 제출된 파일과 같아 등록되지 않았어요.", true);
        } else if (routedF.length) {
          _csClearVerdict(slot.key);
          _csShowRouteNotice(slot.key, routedF[0].routed.message || "첨부하신 이미지가 다른 종류로 확인되어 옮겨 드렸어요.");
        } else if (bad) {
          _csClearRouteNotice(slot.key);
          _csShowVerdict(slot.key, bad.verdict.message, bad.verdict.sure);
        } else {
          // ★ 첨부 즉시 경고를 지나쳐 제출된 "앞서 낸 사진과 같은 사진" — 저장은 됐으니
          //   반려가 아니라 안내다(파일을 지우지 않는다). 담당자 확인 대상임을 그 자리에서 알린다.
          const dupN = flist.find(r => r && r.duplicateNotice);
          _csClearRouteNotice(slot.key);
          if (dupN) _csShowVerdict(slot.key, dupN.duplicateNotice, false);
          else _csClearVerdict(slot.key);
        }
        if (status) {
          status.textContent = !stayed && rejectedF.length ? "⛔ 반려됨"
            : !stayed && routedF.length ? "↪ 다른 칸으로 이동"
            : bad ? "⚠ 확인 필요" : "✓ 업로드됨";
          status.className = (bad || !stayed) ? "mr-slot-status wait" : "mr-slot-status ok";
        }
      } catch (slotErr) {
        const why = _rvFailReason(slotErr, "사진을 올리지 못했어요. 잠시 후 다시 눌러 주세요.");
        uploadReasons.push(why);
        uploadErrors.push(`${slot.label || slot.key}: ${why}`);
        if (slotErr && slotErr.rvClosed) uploadErrors.closed = true;
        if (status) { status.textContent = "✗ 실패"; status.className = "mr-slot-status wait"; }
        if (slotErr && slotErr.rvCancelled) { uploadErrors.cancelled = why; break; }   // ★ 결정 461 — 멈춤 = 남은 칸도 올리지 않는다
      }
    }

    // ★ 결정 461 — 리뷰어가 [멈추고 다시 하기]를 눌렀으면 제출 기록을 남기지 않고 멈춘다(앞 칸이 올라갔어도 — 다시 누르면 전부 다시 올린다).
    if (uploadErrors.cancelled) {
      hideLoading();
      _rvFailNoticeShow(btn, "제출을 멈췄어요", [uploadErrors.cancelled], _rvRetryTail(btn, false, uploadErrors.cancelled));
      return;
    }

    // ★ `slotsToUpload` 가 0건(blog 의 URL-only 제출)이면 0===0 이 참이 되어
    //   **아무 오류도 없는데 "업로드 실패"로 돌아간다** — 올린 게 있을 때만 판정한다.
    if (slotsToUpload.length > 0 && uploadErrors.length === slotsToUpload.length) {
      hideLoading();
      // ★ 결정 410 — 3.5초 토스트 대신 [제출하기] 위에 남는 안내(칸이 하나면 「칸이름:」 없이 이유만)
      _rvFailNoticeShow(btn, "제출되지 않았어요",
        slotsToUpload.length === 1 ? uploadReasons : uploadErrors,
        _rvRetryTail(btn, uploadErrors.closed, uploadReasons.length === 1 ? uploadReasons[0] : ""));
      return;
    }

    // 이미 리뷰가 끝난 건에 현금영수증만 추가하면 원래 리뷰 완료 시각을 다시 쓰지 않는다.
    let result;
    if (dualReview) {
      // 완료 판정은 서버(두 리뷰 모두 확인)가 한다 — 영수증만 추가해도 완료 시각을 다시 쓰지 않는다.
      dualDone = await _dualReviewPost('/api/image/dual/review-complete', { ..._dualReviewTarget(item), uploadTokens: dualUploadTokens }, 60000);
      if (typeof dualDone.complete !== 'boolean' || !Array.isArray(dualDone.submittedSlots)) throw Object.assign(new Error("리뷰 제출이 끝났는지 확인하지 못했어요. 리뷰내역에서 이 건의 상태를 확인해 주세요."), { rvFriendly: true, rvClosed: true });   // ★ 결정 457 — 새로고침을 권하지 않는다
      const doneKeys = new Set(dualDone.submittedSlots);
      result = { success: true, ok: true, complete: dualDone.complete,
        missingSlots: slots.filter(s => s.role === 'review' && !doneKeys.has(s.key)).map(s => s.key) };
    } else if (receiptOnlyAfterComplete) {
      result = { success: true, ok: true, complete: true, missingSlots: [] };
    } else {
      const now = new Date();
      const submitTimeValue = `${now.getMonth()+1}/${now.getDate()} ${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}`;
      result = await gasPost({
        action:       "submitReview",
        sheetId:      item.sheetId,
        tabName:      item.tabName,
        gid:          item.gid,
        rowIndex:     item.rowIndex,
        reviewerName,
        submitCol:    item.submitCol,
        value:        submitTimeValue,
        campaignName: item.campaignName,
        memo,
        uploadBatchId: reviewUploadBatchId,
      }, 30000);
    }
    hideLoading();

    if (result && result.code === "blog_delivery_required" && typeof _bfbItem === "function" && _bfbItem(item)) {   // ★ 결정 512 — 서버가 「받았어요 먼저」로 돌려보냈다: 안내 칸을 다시 그려 버튼을 보인다(올린 첨부·입력은 그대로)
      item.blogFastBonus.deliveredAt = null; item.blogFastBonus.deliveredYmd = null; item.blogFastBonus.confirming = false;
      _bfbRefresh(item);
    }
    if (!result || (!result.success && !result.ok)) {
      throw _rvFailErr(result, "제출 기록을 남기지 못했어요. 잠시 후 다시 눌러 주세요.");
    }

    _clearSearchCache();

    // 이번 제출 후 충족된 슬롯 = 기존 제출 + 이번 업로드 성공
    //   ★ 자동 분류로 파일이 옮겨진/반려된 슬롯은 "남은 파일이 있을 때만" 충족으로 센다.
    //     서버 result.complete(원장 기준)가 최종 판정이고, 이 계산은 표시 폴백이다.
    const justUploaded = new Set(slotsToUpload
      .filter(s => !uploadErrors.some(e => e.startsWith((s.label || s.key) + ":")))
      .filter(s => !slotOutcome[s.key] || slotOutcome[s.key].stayed)
      .map(s => s.key));
    // 자동 이동으로 채워진 대상 슬롯도 충족으로 계산(예: 리뷰 칸 파일이 현금영수증 칸으로)
    Object.keys(slotOutcome).forEach(k => (slotOutcome[k].movedTo || []).forEach(mk => {
      if (slots.some(s => s.key === mk)) justUploaded.add(mk);
    }));
    const coveredKeys = dualDone ? new Set(dualDone.submittedSlots) : new Set([...submitted, ...justUploaded]);
    const receiptStored = slots
      .filter(_csIsReceiptSlot)
      .some(s => justUploaded.has(s.key));
    if (receiptOnlyAfterComplete && !receiptStored) {
      showToast("현금영수증 칸에 저장되지 않았습니다. 화면 안내를 확인하고 다시 첨부해 주세요.", "warning", 5000);
      return;
    }
    const complete = (typeof result.complete === 'boolean')
      ? result.complete
      : slots.filter(s => s.required !== false).every(s => coveredKeys.has(s.key));
    const missing = Array.isArray(result.missingSlots) && result.missingSlots.length
      ? result.missingSlots
      : slots.filter(s => s.required !== false && !coveredKeys.has(s.key)).map(s => s.key);

    const slotLabel = k => (slots.find(s => s.key === k)?.label) || k;
    if (slotSubmitTrigger === "reviewThenReceipt" && complete) {
      item.isSubmitted = true;
      item.submittedSlots = Array.from(coveredKeys);
      slotsToUpload.forEach(slot => {
        S.filesBySlot[slot.key] = [];
        const status = document.getElementById("csStatus_" + slot.key);
        if (status) { status.textContent = "✓ 제출됨"; status.className = "mr-slot-status ok"; }
      });
      showToast("리뷰 제출이 완료되었습니다.", "success");
      _rvDraftSubmitted(false);   // ★ 결정 413 — 제출된 건은 새로고침으로 다시 열지 않는다(영수증 칸 사진은 계속 지킨다)
      goStep(3);
      return;
    }
    if (complete) {
      const doneList = slots.map(s => coveredKeys.has(s.key)
        ? `${escHtml(s.label || s.key)} ✓`
        : `${escHtml(s.label || s.key)} <span style="color:#B45309">나중에 제출</span>`
      ).join(" / ");
      document.getElementById("successMessage").innerHTML = receiptOnlyAfterComplete
        ? `<strong>${escHtml(reviewerName)}</strong>님의 현금영수증이 제출되었습니다.<br>`
          + '<span style="font-size:.82rem;color:#16a34a">기존 리뷰 완료 시각은 변경하지 않았습니다.</span>'
        : replacedCurrent
        ? '현재 건의 제출물을 교체했습니다.'
        : `<strong>${escHtml(reviewerName)}</strong>님의 리뷰가 제출되었습니다 😊<br>`
          + `<span style="font-size:.82rem;color:#16a34a">${doneList}</span>`;
      _rvDraftSubmitted(true);   // ★ 결정 413
      show("successModal", "flex");
    } else {
      const doneList = slots.map(s =>
        coveredKeys.has(s.key) ? `${escHtml(s.label || s.key)} ✓` : `${escHtml(s.label || s.key)} <span style="color:#DC2626">미제출</span>`
      ).join(" / ");
      const missLabels = missing.map(slotLabel).map(escHtml).join(", ");
      if (dualReview) {
        // ★ 결정 456(L4) — 동시진행: 큰 글씨 「제출 완료!」가 아니라 「일부만 제출됐어요」(주황 느낌표) · 「을(를)」 대신 칸 이름에 맞춘 이/가 · 어떻게 보완하는지 한 줄
        const missRaw = missing.map(slotLabel);
        _rvSuccessModalPrep(missRaw.length || 1, true);
        document.getElementById("successMessage").innerHTML =
          `올린 캡처는 저장됐어요.<br><span style="font-size:.82rem">${doneList}</span>`
          + `<br><span style="font-size:.82rem;color:#DC2626">아직 ${missLabels}${_rvJosa(missRaw[missRaw.length - 1], "이", "가")} 안 올라갔어요. 리뷰내역에서 이 건을 다시 열어 올려 주세요.</span>`;
      } else
      document.getElementById("successMessage").innerHTML =
        `일부 캡처가 제출되었습니다.<br><span style="font-size:.82rem">${doneList}</span>`
        + `<br><span style="font-size:.82rem;color:#DC2626">${missLabels} 을(를) 보완 제출하면 완료됩니다.</span>`;
      _rvDraftSubmitted(true);   // ★ 결정 413 — 올린 칸은 비웠다(남은 칸은 리뷰 내역에서 보완 제출)
      show("successModal", "flex");
    }
    if (uploadErrors.length > 0) {
      // ★ 결정 410 — 완료 창 안에서 어느 칸을 못 올렸는지·무엇을 하면 되는지(종전: 창 뒤 5초 토스트 「일부 업로드 실패」)
      const sm = document.getElementById("successMessage");
      if (sm) sm.innerHTML += `<br><span style="font-size:.82rem;color:#DC2626">올리지 못한 칸 — ${uploadErrors.map(escHtml).join(" / ")}</span>`
        + `<br><span style="font-size:.78rem;color:#7F1D1D">리뷰내역에서 이 건을 다시 열어 그 칸을 다시 제출해 주세요.</span>`;
    }
  } catch (err) {
    hideLoading();
    const why = _rvFailReason(err, "제출하지 못했어요. 잠시 후 다시 눌러 주세요.");
    _rvFailNoticeShow(btn, "제출되지 않았어요", [why], _rvRetryTail(btn, err && err.rvClosed, why));
    console.error("[submitReviewSlots] 오류:", err);
  } finally {
    btn.disabled = false;
    btn.innerHTML = btn.id === "btnSubmitReceipt"
      ? '<i class="fas fa-receipt"></i> 현금영수증 제출하기'
      : btn.id === "btnToReceipt"
      ? '<i class="fas fa-paper-plane"></i> 리뷰 제출 후 다음'
      : '<i class="fas fa-paper-plane"></i> 제출하기';
    _updateReceiptStepActions();
  }
}

/* ── 리뷰 제출 ── */
async function submitReview() {
  _rvFailNoticeClear();   // ★ 결정 410 — 다음 제출을 누르면 지난 실패 안내를 지운다
  _rvSuccessModalPrep(0);
  const items = S.selectedRows && S.selectedRows.length > 0 ? S.selectedRows : (S.selectedRow ? [S.selectedRow] : []);
  if (!items.length) { showToast("주문 정보를 다시 확인해주세요.", "error"); return; }
  if (!APP_CONFIG.GAS_WEB_APP_URL) { showToast("GAS URL을 설정해주세요.", "error"); return; }

  // ── 캡처 슬롯 모드 (단일 행, 여러 종류 캡처) → 전용 핸들러 ──
  if (S.captureSlots) { return _submitReviewSlots(items[0]); }

  // ★ 결정 406: 사진 확인이 아직 도는 중이면 끝날 때까지(최대 25초) 기다렸다가 **이어서** 제출한다.
  if (!(await _preAwaitChecks(document.getElementById("btnSubmit")))) return;
  // ★ 1차 필터에 잠긴 첨부가 남아 있으면 제출하지 않는다(우회 체크한 것은 통과).
  if (_preHasBlock()) {
    showToast(_preBlockedMessage() || "리뷰 화면이 아닌 것 같아요. 파일을 다시 골라주세요.", "warning");
    return;
  }

  const isMulti = items.length > 1;

  /* ── 파일 유효성 검사 ──
     ★ 127(사용자 확정 2026-08-19): 블로그도 **캡처 + 포스팅URL 둘 다** 필수 — M4-2 의
       "사진 0장 허용"을 뒤집었다. URL 형식 검증도 그 자리에서(서버가 최종 방어).
     ★ 판정은 행마다(다건은 서로 다른 작업일 수 있다). 리뷰체험단 규칙은 종전 그대로. */
  // ★ 결정 410 후속(PR #1874 리뷰) — 앞서 제출된 건은 제출 전 확인(빈 사진·블로그 주소·크기)에서도 뺀다.
  //   안 빼면 다시 내기 전에 제출된 건의 사진을 빼기만 해도 실패한 건을 다시 낼 수 없다(막다른 길).
  const _rvDone = (it) => !!(S.mrDoneKeys && S.mrDoneKeys.has(_rvItemKey(it)));
  if (isMulti) {
    const badUrl = [];
    const emptySlots = [];
    const pending = items.filter((it) => !_rvDone(it)).length;
    items.forEach((it, idx) => {
      if (_rvDone(it)) return;
      if (_isBlogItem(it)) {
        const m = document.getElementById("mrMemo_" + idx)?.value.trim() || "";
        if (!_isPostUrl(m)) badUrl.push(idx + 1);
      }
      if ((S.filesByIdx[idx] || []).length === 0) emptySlots.push(idx + 1);
    });
    if (badUrl.length) {
      showToast(`${badUrl.join(", ")}번: ${_BLOG_POST_URL_HINT}`, "warning"); return;
    }
    if (emptySlots.length && emptySlots.length === pending) {
      showToast("각 리뷰마다 이미지를 1장 이상 첨부해주세요.", "warning"); return;
    }
    if (emptySlots.length > 0) {
      showToast(`${emptySlots.length}개 항목에 이미지가 없습니다. (${emptySlots.join(", ")}번)`, "warning"); return;
    }
  } else if (_isBlogItem(items[0])) {
    const m = document.getElementById("memoTxt")?.value.trim() || "";
    if (!_isPostUrl(m)) { showToast(_BLOG_POST_URL_HINT, "warning"); return; }
    if (S.files.length === 0) { showToast("리뷰 캡처(포스팅 화면)를 1장 이상 첨부해주세요.", "warning"); return; }
  } else {
    if (S.files.length === 0) { showToast("이미지를 1장 이상 첨부해주세요.", "warning"); return; }
  }

  // ★ 결정 408: 크기는 **보낼(줄인 뒤) 사진**으로 — 건마다 업로드 1번이라 건마다 본다. 올리기 전에 전부 본다
  //   (종전엔 원본 크기 합 15MB 를 업로드 반복 안에서 던져 「모든 제출에 실패했습니다: 1번 오류:」로 나왔다).
  for (let idx = 0; idx < items.length; idx++) {
    if (isMulti && _rvDone(items[idx])) continue;
    const big = _reviewPhotoSendCheck(isMulti ? (S.filesByIdx[idx] || []) : S.files, isMulti ? `${idx + 1}번 리뷰의 ` : '');
    if (big) { showToast(big, "warning"); return; }
  }

  const btn = document.getElementById("btnSubmit");
  btn.disabled = true;
  const progressWrap = document.getElementById("mrProgressWrap");
  const progressFill = document.getElementById("mrProgressFill");
  const progressLabel = document.getElementById("mrProgressLabel");
  if (isMulti && progressWrap) progressWrap.classList.add("show");

  let successCount = 0;
  let alreadyDone = 0;
  const errors = [];   // 결정 410 — { label, reason, closed } (종전 「1번 오류: …」 문자열)
  let replacedCurrent = false;
  // ★ 결정 410(L4) — 여러 건 중 앞서 제출된 건은 다시 올리지 않는다([닫고 실패한 건 다시 내기] 뒤 다시 누름).
  if (!S.mrDoneKeys) S.mrDoneKeys = new Set();

  try {
    for (let idx = 0; idx < items.length; idx++) {
      const item  = items[idx];
      if (isMulti && S.mrDoneKeys.has(_rvItemKey(item))) { alreadyDone++; continue; }
      const files = isMulti ? (S.filesByIdx[idx] || []) : S.files;
      const memo  = isMulti
        ? (document.getElementById("mrMemo_" + idx)?.value.trim() || "")
        : document.getElementById("memoTxt").value.trim();

      if (isMulti) {
        const pct = Math.round((idx / items.length) * 100);
        if (progressFill)  progressFill.style.width  = pct + "%";
        if (progressLabel) progressLabel.textContent  = `${idx + 1} / ${items.length} 제출 중...`;
        btn.innerHTML = `<i class="fas fa-circle-notch fa-spin"></i> ${idx+1}/${items.length} 제출 중...`;
      } else {
        btn.innerHTML = '<i class="fas fa-circle-notch fa-spin"></i> 제출 중...';
      }

      try {
        let reviewUploadBatchId = null;
        // ★ 파일명에 사용할 이름: 수취인명 우선, 없으면 reviewer_name fallback
        //   (업로드를 건너뛰는 blog 건도 Step 2 제출 기록에 쓴다 → 블록 밖에 둔다)
        const reviewerName = item.recipientName || item.displayName || "이름없음";

        /* ★★ 블로그체험단은 사진 없이 제출될 수 있다 — 업로드 호출 자체를 건너뛴다.
           빈 files 로 gasPostUpload 를 부르면 Drive 에 빈 폴더·빈 요청이 생기고,
           `_rtStayed` 판정(라우팅 결과 확인)이 "남은 파일 0"으로 읽혀 정상 제출을 막는다. */
        if (files.length === 0) {
          showLoading(isMulti ? `(${idx+1}/${items.length}) 제출 중...` : "제출 중...");
        } else {
          // ★ 크기 검사는 반복 앞(_reviewPhotoSendCheck · 결정 408)에서 끝났다 — 여기서 원본 크기로 다시 막지 않는다.

          // ★ 이미 선택 시점에 Base64 변환 완료 → 별도 변환 불필요
          const fileData = files.map(fo => fo.b64);
          if (fileData.some(b => !b)) {
            throw new Error("이미지 데이터가 없습니다. 이미지를 다시 선택해주세요.");
          }

          showLoading(isMulti ? `(${idx+1}/${items.length}) 업로드 중...` : "업로드 중... (잠시 기다려주세요)");

          const { options: rowOpts } = extractProductOption(item.row || {});
          const optionFolderName = rowOpts.map(o => o.value).filter(Boolean).join(" ").trim();

          // ── Step 1: 이미지를 구글 드라이브에 업로드 ──
          // ★ 모바일 네트워크에서 Base64 이미지 업로드는 시간이 오래 걸림 → 타임아웃 180초
          const uploadResult = await gasPostUpload({
            action:           "uploadReviewImage",
            sheetId:          item.sheetId,
            tabName:          item.tabName,
            gid:              item.gid,
            rowIndex:         item.rowIndex,
            reviewerName,
            submitCol:        item.submitCol,
            campaignName:     item.campaignName,
            optionFolderName,
            memo,
            files: fileData.map((b64, fi) => ({
              name:     reviewerName + "_" + (fi + 1),
              mimeType: files[fi].type || "image/jpeg",
              data:     b64,
            }))
          }, 180000, { quiet: true, cancelAfterMs: 20000 });   // ★ 결정 410 — 실패는 이 화면이 한 번만 알린다 · 결정 461 — 20초 넘으면 [멈추고 다시 하기]
          replacedCurrent = replacedCurrent || !!(uploadResult && uploadResult.replacedCurrent);
          if (uploadResult && uploadResult.uploadBatchId) reviewUploadBatchId = uploadResult.uploadBatchId;

          if (!uploadResult || (!uploadResult.ok && !uploadResult.success)) {
            const _rj0 = uploadResult && Array.isArray(uploadResult.files)
              ? uploadResult.files.find(r => r && r.rejected && r.duplicate) : null;
            if (_rj0) {
              const _anchor = document.getElementById(isMulti ? 'mrSlot_' + idx : 'dropZone');
              _showDuplicateBlockModal(_rj0.duplicate, _anchor);
            }
            throw _rvFailErr(uploadResult, "사진을 올리지 못했어요. 잠시 후 다시 눌러 주세요.");
          }

          // ── 자동 분류(파일 라우팅) 결과 반영: 리뷰 칸에 남은 파일이 없으면 제출을 기록하지 않는다 ──
          //   (전부 다른 폴더로 이동/중복 반려됐는데 제출 완료로 찍히면 "리뷰 캡처 0장에 완료"가 된다)
          const _rtFiles = uploadResult.files || [];
          const _rtStayed = _rtFiles.some(r => r && r.fileId && !r.routed);
          if (!_rtStayed && _rtFiles.length) {
            const _rj = _rtFiles.find(r => r && r.rejected);
            const _mv = _rtFiles.find(r => r && r.routed);
            if (_rj && _rj.duplicate) {
              const _anchor = document.getElementById(isMulti ? 'mrSlot_' + idx : 'dropZone');
              _showDuplicateBlockModal(_rj.duplicate, _anchor);
            }
            throw new Error(_rj ? (_rj.message || "이미 제출된 파일과 같아 등록되지 않았어요.")
              : _mv ? ((_mv.routed && _mv.routed.message) || "첨부한 이미지가 리뷰 캡처가 아닌 것으로 확인되어 옮겨졌어요. 리뷰 캡처를 다시 첨부해주세요.")
              : "사진을 올리지 못했어요. 잠시 후 다시 눌러 주세요.");
          }
          const _rtMoved = _rtFiles.filter(r => r && r.routed).length;
          const _rtRejected = _rtFiles.filter(r => r && r.rejected).length;
          if (_rtMoved || _rtRejected) {
            showToast((_rtMoved ? `${_rtMoved}장은 다른 종류의 캡처로 확인되어 해당 폴더로 옮겼어요. ` : "")
              + (_rtRejected ? `${_rtRejected}장은 이미 제출된 파일과 같아 등록되지 않았어요.` : ""), "warning", 6000);
        }
        }   // ── 업로드 블록 끝(files.length > 0) ──

        // ── Step 2: 시트에 제출 시점 기록 ──
        const now = new Date();
        const submitTimeValue = `${now.getMonth()+1}/${now.getDate()} ${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}`;

        const result = await gasPost({
          action:           "submitReview",
          sheetId:          item.sheetId,
          tabName:          item.tabName,
          gid:              item.gid,
          rowIndex:         item.rowIndex,
          reviewerName,
          submitCol:        item.submitCol,
          value:            submitTimeValue,
          campaignName:     item.campaignName,
          memo,
          uploadBatchId:    reviewUploadBatchId,
        }, 30000);

        hideLoading();
        if (result && (result.success || result.ok)) {
          successCount++;
          if (isMulti) S.mrDoneKeys.add(_rvItemKey(item));
          // 슬롯 상태 표시
          if (isMulti) {
            const slotStatus = document.getElementById("mrSlotStatus_" + idx);
            if (slotStatus) { slotStatus.textContent = "✓ 완료"; slotStatus.className = "mr-slot-status ok"; }
          }
        } else {
          throw _rvFailErr(result, "제출 기록을 남기지 못했어요. 잠시 후 다시 눌러 주세요.");
        }
      } catch (itemErr) {
        hideLoading();
        errors.push({ label: _rvItemLabel(item, idx),
          reason: _rvFailReason(itemErr, "제출하지 못했어요. 잠시 후 다시 눌러 주세요."), closed: !!(itemErr && itemErr.rvClosed),
          cancelled: !!(itemErr && itemErr.rvCancelled) });   // 결정 461 — 멈춤은 제목도 「제출을 멈췄어요」
        console.error(`[submitReview] ${idx+1}번 실패:`, itemErr);
        if (isMulti) {
          const slotStatus = document.getElementById("mrSlotStatus_" + idx);
          if (slotStatus) { slotStatus.textContent = "✗ 실패"; slotStatus.className = "mr-slot-status wait"; }
        }
        // ★ 결정 461 — 리뷰어가 [멈추고 다시 하기]를 눌렀으면 남은 건도 올리지 않는다(아직 안 낸 건은 「다시 내기」 대상으로 남는다)
        if (itemErr && itemErr.rvCancelled) {
          for (let j = idx + 1; j < items.length; j++) {
            if (isMulti && S.mrDoneKeys && S.mrDoneKeys.has(_rvItemKey(items[j]))) continue;
            errors.push({ label: _rvItemLabel(items[j], j), reason: "멈춰서 아직 내지 않았어요. 다시 눌러 주세요.", closed: false });
          }
          break;
        }
      }
    } // end for loop

    // 진행 바 완료
    if (isMulti && progressFill)  progressFill.style.width  = "100%";
    if (isMulti && progressLabel) progressLabel.textContent  = `완료: ${successCount + alreadyDone}/${items.length}건`;

    const btnNow = document.getElementById("btnSubmit") || btn;
    const retryable = errors.filter(e => !e.closed).length;
    const allClosed = errors.length > 0 && retryable === 0;
    if (successCount > 0 || (alreadyDone > 0 && errors.length === 0)) {
      _clearSearchCache();
      const reviewerName = items[0].displayName || "이름없음";
      // ★ 결정 410(L4) — 일부 실패면 어느 건이 왜 안 됐는지·무엇을 하면 되는지(종전: 「1건 실패 (콘솔 확인)」)
      const failBox = errors.length > 0
        ? `<div style="margin-top:12px;padding:10px 12px;border-radius:9px;background:#FEF3F2;border:1px solid #F3C8C4;color:#B42318;font-size:.78rem;font-weight:700;line-height:1.5;text-align:left;word-break:keep-all">`
          + `제출되지 않은 건 ${errors.length}건`
          + errors.map(e => `<div style="font-weight:500;margin-top:4px;color:#7F1D1D">${escHtml(e.label)}: ${escHtml(e.reason)}</div>`).join("")
          + (retryable > 0
            ? `<div style="font-weight:500;font-size:.72rem;margin-top:7px;color:#657083">아래 [닫고 실패한 ${retryable}건 다시 내기]를 누르면 그 건만 다시 제출해요. 제출된 건은 다시 올리지 않아요.</div>`
            : "")
          + `</div>`
        : "";
      const successMsg = isMulti
        ? `<strong>${escHtml(reviewerName)}</strong>님의 리뷰 <b>${successCount || alreadyDone}건</b>이 제출되었습니다 😊` + failBox
        : (replacedCurrent
            ? '현재 건의 리뷰 캡처를 교체하였습니다.'
            : `<strong>${escHtml(reviewerName)}</strong>님의 리뷰가 제출되었습니다 😊`);
      document.getElementById("successMessage").innerHTML = successMsg;
      if (isMulti && errors.length > 0) {
        _rvFailNoticeShow(btnNow, `${errors.length}건은 제출되지 않았어요`, errors.map(e => `${e.label}: ${e.reason}`),
          retryable > 0 ? "넣은 사진과 비고는 그대로 있어요. 제출된 건은 다시 올리지 않으니, 확인한 뒤 아래 버튼을 다시 눌러 주세요." : "");
      }
      _rvSuccessModalPrep(isMulti ? retryable : 0);
      // ★ 결정 413 — 제출된 건은 새로고침으로 다시 열지 않는다 · 다 끝났으면 떠날 때 묻지 않는다 ·
      //   일부만 됐으면 완료 창에 제 칸(휴대폰 [뒤로] = [닫고 실패한 건 다시 내기]와 같이 창만 닫기)
      _rvDraftSubmitted(!(isMulti && retryable > 0));
      show("successModal", "flex");
      if (isMulti && retryable > 0) _rvBackOpened("successModal", _rvCloseForRetry);
    } else {
      // ★ 결정 410 — 모두 실패: 3.5초 토스트 대신 [제출하기] 위에 남는 안내 · 한 건이면 「1번」·「모든」 없이
      _rvFailNoticeShow(btnNow, isMulti ? "리뷰가 제출되지 않았어요" : (errors[0] && errors[0].cancelled ? "제출을 멈췄어요" : "제출되지 않았어요"),
        isMulti ? errors.map(e => `${e.label}: ${e.reason}`) : errors.map(e => e.reason),
        isMulti ? (allClosed ? "" : "넣은 사진과 비고는 그대로 있어요. 확인한 뒤 아래 버튼을 다시 눌러 주세요.") : _rvRetryTail(btnNow, allClosed, errors[0] && errors[0].reason));
    }

  } catch (err) {
    hideLoading();
    const why = _rvFailReason(err, "제출하지 못했어요. 잠시 후 다시 눌러 주세요.");
    _rvFailNoticeShow(btn, "제출되지 않았어요", [why], _rvRetryTail(btn, err && err.rvClosed, why));
    console.error("[submitReview] 전체 오류:", err);
  } finally {
    btn.disabled = false;
    // ★ 결정 410(L4) — 일부만 제출됐으면 남은 건만 다시 낸다는 것을 버튼에 적는다
    const left = isMulti && S.mrDoneKeys ? items.filter(it => !S.mrDoneKeys.has(_rvItemKey(it))).length : 0;
    btn.innerHTML = isMulti
      ? (left > 0 && left < items.length
        ? `<i class="fas fa-redo"></i> 실패한 ${left}건 다시 제출하기`
        : `<i class="fas fa-paper-plane"></i> ${items.length}건 제출하기`)
      : '<i class="fas fa-paper-plane"></i> 제출하기';
    if (isMulti && progressWrap) setTimeout(() => progressWrap.classList.remove("show"), 2000);
  }
}

function resetApp() {
  _rvDraftEnd(true);   // ★ 결정 413 — 처음으로 = 이어서 보기 칸·떠나기 확인을 끈다
  _preSubmitGen++;
  _rvFailNoticeClear();   // 결정 410
  S.mrDoneKeys = new Set();
  hide("successModal");
  S.files = []; S.selectedRow = null; S.selectedRows = []; S.filesByIdx = {}; S.memoByIdx = {};
  S.filesBySlot = {}; S.captureSlots = null; S.receiptStepMode = false; S.slotSubmitTrigger = null;
  _setReceiptStepMode(false);
  // ★ 1차 필터 상태도 함께 비운다 — 남겨두면 다음 제출이 지난 판정 때문에 잠긴다.
  Object.keys(_preState).forEach(k => delete _preState[k]);
  _preCache.clear();   // 결정 406 — 기억한 판정도 비운다(다음 제출은 새로 묻는다)
  const nameEl = document.getElementById("nameInput");
  const memoEl = document.getElementById("memoTxt");
  if (nameEl) nameEl.value = "";
  if (memoEl) memoEl.value = "";
  hide("resultsSection");
  hide("noResultView");
  renderPreviews();
  // 다건 슬롯 제거
  const slotsWrap = document.getElementById("mrSlotsWrap");
  if (slotsWrap) slotsWrap.remove();
  const csWrap = document.getElementById("csSlotsWrap");
  if (csWrap) csWrap.remove();
  const receiptHost = document.getElementById("csReceiptHost");
  if (receiptHost) receiptHost.innerHTML = "";
  const singleDrop = document.getElementById("dropZone");
  const singleMemo = document.querySelector(".memo-wrap");
  if (singleDrop) singleDrop.style.display = "";
  if (singleMemo) singleMemo.style.display = "";
  const pw = document.getElementById("mrProgressWrap");
  if (pw) pw.classList.remove("show");
  showScreen("screenSearch");
}

function clearAdminSession() {}

/* ── GAS URL 설정 모달 (비밀번호 인증) ── */
const GAS_URL_PW = "rhakdnjdy1!"; // 설정 접근 비밀번호

function closeGasUrlModal() {
  hide("gasUrlModal");
}
function saveGasUrl() {
  const url   = document.getElementById("gasUrlInput").value.trim();
  const errEl = document.getElementById("gasUrlError");
  hide(errEl);
  if (!url) {
    errEl.textContent = "URL을 입력해주세요.";
    show(errEl);
    return;
  }
  if (!url.includes("script.google.com/macros/s/")) {
    errEl.textContent = "올바른 GAS 배포 URL 형식이 아닙니다. (/macros/s/.../exec)";
    show(errEl);
    return;
  }
  // ── 변경 이력 기록 ──
  _addGasUrlHistory(url);
  saveConfig({ GAS_WEB_APP_URL: url });
  APP_CONFIG.GAS_WEB_APP_URL = url;
  // ★ GAS PropertiesService에도 저장 → 다른 접속자에게 자동 반영
  _saveAppUrlToGas(url);
  closeGasUrlModal();
  hide("gasNotSet");
  showToast("GAS URL이 저장되었습니다. 다른 접속자에게도 자동 반영됩니다.", "success");
}

/* ── GAS URL 변경 이력 관리 ── */
const GAS_URL_HISTORY_KEY = "rapp_url_history";
const GAS_URL_HISTORY_MAX = 10; // 최대 보관 건수

/** 이력 배열 반환 (최신순) */
function _loadGasUrlHistory() {
  try {
    const raw = localStorage.getItem(GAS_URL_HISTORY_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch (_) { return []; }
}

/** URL 저장 시 이력에 추가 */
function _addGasUrlHistory(url) {
  const list = _loadGasUrlHistory();
  // 버전 번호: 현재 이력 중 같은 URL의 최대 버전 + 1, 없으면 전체 최대 버전 + 1
  const allVersions = list.map(h => h.version || 0);
  const nextVersion = (allVersions.length ? Math.max(...allVersions) : 0) + 1;

  // 동일 URL이 최신 항목이면 중복 추가 안 함
  if (list.length && list[0].url === url) return;

  const entry = {
    version:   nextVersion,
    url:       url,
    savedAt:   Date.now()  // ms timestamp
  };
  list.unshift(entry); // 최신을 앞에
  if (list.length > GAS_URL_HISTORY_MAX) list.splice(GAS_URL_HISTORY_MAX);
  try { localStorage.setItem(GAS_URL_HISTORY_KEY, JSON.stringify(list)); } catch (_) {}
}


/** GAS PropertiesService에 URL 저장 (백그라운드, 비동기) */
async function _saveAppUrlToGas(url) {
  try {
    const pw = GAS_URL_PW; // 설정 비밀번호 (기존 상수 그대로 사용)
    const res = await fetch(`${url}?action=saveAppUrl&url=${encodeURIComponent(url)}&pw=${encodeURIComponent(pw)}`, { redirect: "follow" });
    if (res.ok) {
      const json = await res.json();
      if (json.ok) console.log("[GAS] URL PropertiesService 저장 완료");
      else console.warn("[GAS] URL 저장 실패:", json.error);
    }
  } catch (e) {
    console.warn("[GAS] URL 저장 오류 (무시):", e.message);
  }
}


// ═══════════════════════════════════════════════════════
// 컬럼 리사이즈 시스템
// ═══════════════════════════════════════════════════════

/** 컬럼 정의 (index 0=마감CB, 1=탭명, ... 18=⚙)
 *  closedcb: 기본 0px, 모드 진입 시 JS에서 28px로 전환
 */
const DASH_COL_DEFS = [
  { key: 'closedcb', varName: '--dc-closedcb', label: '마감',       minPx: 20,  default: 0,  isCb: true       },
  { key: 'tabname',  varName: '--dc-tabname',  label: '탭명',       minPx: 60,  default: 120                 },
  { key: 'capture',  varName: '--dc-capture',  label: '캡처폴더',   minPx: 40,  default: 70                  },
  { key: 'folder',   varName: '--dc-folder',   label: '리뷰폴더',   minPx: 40,  default: 70                  },
  { key: 'round',    varName: '--dc-round',    label: '차수',       minPx: 28,  default: 70                  },
  { key: 'date',     varName: '--dc-date',     label: '시작일',     minPx: 40,  default: 70                  },
  { key: 'product',  varName: '--dc-product',  label: '상품명',     minPx: 60,  default: 70                  },
  { key: 'time',     varName: '--dc-time',     label: '주문시간대', minPx: 50,  default: 70                  },
  { key: 'review',   varName: '--dc-review',   label: '리뷰타입',   minPx: 40,  default: 70                  },
  { key: 'formlink', varName: '--dc-formlink', label: '폼링크',     minPx: 28,  default: 70                  },
  { key: 'manager',  varName: '--dc-manager',  label: '담당',       minPx: 28,  default: 70                  },
  { key: 'bar',      varName: '--dc-bar',      label: '진행률',     minPx: 80,  default: 70                  },
  { key: 'nums',     varName: '--dc-nums',     label: '리뷰',       minPx: 40,  default: 70                  },
  { key: 'payment',  varName: '--dc-payment',  label: '입금',       minPx: 28,  default: 70                  },
  { key: 'taekhap',  varName: '--dc-taekhap',  label: '택대',       minPx: 28,  default: 70                  },
  { key: 'memo',     varName: '--dc-memo',     label: '비고',       minPx: 40,  default: 70                  },
  { key: 'info',     varName: '--dc-info',     label: '⚙',         minPx: 28,  default: 70                  },
];
const COL_WIDTH_LS_KEY = 'dashColWidths_v1';


/** localStorage에서 저장된 너비 로드 후 CSS 변수 적용 (CB 컬럼 제외 - 모드 토글이 관리) */
function loadColWidths() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(COL_WIDTH_LS_KEY) || '{}'); } catch(_) {}
  const root = document.documentElement;
  let applied = 0;
  DASH_COL_DEFS.forEach(col => {
    if (col.isCb) return; // CB 컬럼은 모드 토글이 관리
    const w = saved[col.key];
    if (w && Number.isFinite(w) && w >= col.minPx) {
      root.style.setProperty(col.varName, w + 'px');
      applied++;
    }
  });
  // 저장값이 없는 경우(최초 접속 등)에도 기본값은 CSS :root에 이미 정의되어 있으므로 무방
  return applied; // 디버그용
}


/* ══════════════════════════════════════════════
   엑셀 스타일 컬럼 드래그 리사이즈 시스템
   ══════════════════════════════════════════════ */


// 페이지 로드 시 저장된 너비 즉시 적용 (레이아웃 완료 후 tabname 너비 계산)
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => { loadColWidths(); });
} else {
  // 이미 파싱 완료 상태면 requestAnimationFrame으로 1프레임 뒤 실행 (레이아웃 반영)
  requestAnimationFrame(() => { loadColWidths(); });
}
// (창 크기 변경 시 특별한 재계산 불필요 - 각 컬럼이 독립 고정px로 관리됨)


// ═══════════════════════════════════════════════════════════
// ★ 마감 처리 — 베이스시트 is_closed 컬럼 기반
//   마감된 탭은 동기화 시 완전히 제외 (검색 불가)
//   마감된 탭은 인덱스에서 행 자체를 제외함
// ═══════════════════════════════════════════════════════════


// ── 관리자 화면 sticky 위치 전체 보정 ──
// app-header 높이를 측정해 section-header · col-header 순으로 top 값을 확정
function _fixStickyPositions() {
  requestAnimationFrame(() => {
    const appHdr     = document.querySelector("#screenAdmin .app-header");
    const sectionHdr = document.querySelector("#tabDashboard .admin-section-header");
    const colHdr     = document.getElementById("dashColHeader");

    const appH = appHdr ? appHdr.offsetHeight : 72;

    // ① section-header → app-header 바로 아래
    if (sectionHdr) sectionHdr.style.top = appH + "px";

    // ② col-header → app-header + section-header 바로 아래
    if (colHdr) {
      const sectionH = sectionHdr ? sectionHdr.offsetHeight : 46;
      colHdr.style.top = (appH + sectionH) + "px";
    }
  });
}


// ═══════════════════════════════════════════════════════
// ★ 빠른 인라인 편집 (빈 셀 클릭 시)
// ═══════════════════════════════════════════════════════
let _qePopup = null; // 현재 열려있는 팝업

function _closeQePopup() {
  if (_qePopup) { _qePopup.remove(); _qePopup = null; }
}

// 팝업 외부 클릭 시 닫기
document.addEventListener("click", function(e) {
  if (_qePopup && !_qePopup.contains(e.target)) _closeQePopup();
}, true);

// ═══════════════════════════════════════════════════════
// 구매양식 폼링크 생성 & 제출 (mode=form)
// ═══════════════════════════════════════════════════════


/**
 * ★ 결정 243 — 인기 공고 구매양식을 "참여하기" 없이 열었을 때 참여권 안내(사용자 확정 2026-10-14 "1.나").
 *   참여권이 없으면 양식 위에 안내 창: [참여하러 가기](공고 상세) / [이미 구매했어요 — 그래도 제출하기](창 닫기).
 *   ★ 막지 않는다 — 이미 결제한 사람의 기록이 사라지지 않게. 그렇게 낸 구매는 서버가 규칙 위반으로 표시한다(결정 242).
 *   ★ 모양은 이 화면의 기존 확인 창(상품 확인 창 · modal-overlay/modal-box/modal-actions)과 같은 문법 — 새 스타일을 만들지 않는다.
 *   ★ 주문 카드를 여러 장 내면 카드마다 참여권 1장이 든다 — 제출할 때 카드 수 > 남은 참여권이면 한 번 더 안내한다(Codex PR #1629).
 *   ★ 다건(홀드 일괄) 제출·조회 실패·옛 서버(404)는 아무것도 하지 않는다.
 */
let _POPULAR_GATE = null;   // { campaignId, title, credits, acked } — 인기 공고 양식일 때만
// ★ 결정 252: 정원이 찬 상품 재료 { campaignId, title, fullProducts:[양식 표기], singleFull, singleName, blocking, acked:{표기:true} }
//   blocking = 접수 거절(사용자 확정 2026-10-15 "모집이 끝났다면 수용하지 않게 · 이미 샀다면 그대로 제출하지 못하도록").
//   서버 스위치로 거절을 끄면 blocking:false = 안내만(그래도 제출하기 · 결정 252 1차 동작).
let _OPTION_FULL = null;

/** 정원이 찬 상품 창(결정 243 과 같은 모양).
 *  blocking = 접수할 수 없다고 알리고 [닫기 · 다른 상품 고르기] / [참여 가능한 상품 보기]만 준다(그래도 제출하기 없음).
 *  돌려주는 값: true = 닫음(계속 이 화면) · false = 공고로 감 · "busy" = 다른 창이 떠 있어 이번엔 띄우지 못함. */
function _optionFullModal(info, name, partial = null) {
  return new Promise((resolve) => {
    if (document.getElementById("ofOptionFull") || document.getElementById("ofPopularGate")) { resolve("busy"); return; }
    const esc = t => String(t || "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    const block = info.blocking !== false;
    const multi = typeof _ofpActive === "function" && _ofpActive();
    const ov = document.createElement("div");
    ov.id = "ofOptionFull";
    ov.className = "modal-overlay";
    ov.setAttribute("role", "dialog"); ov.setAttribute("aria-modal", "true"); ov.setAttribute("aria-labelledby", "ofOptionFullTitle");
    ov.innerHTML = '<div class="modal-box"><div class="modal-header"><h3 id="ofOptionFullTitle">'
      + (block ? '모집이 끝나 접수할 수 없어요' : '이 상품은 모집이 끝났어요') + '</h3></div>'
      + '<div class="modal-body">'
      + '<p><b>' + esc(name) + '</b></p>'
      + (block
        ? '<p>모집이 끝난 상품이라 접수할 수 없어요. <b>이미 결제했다면 쿠팡에서 주문을 취소해 주세요.</b></p>'
          + '<p style="font-size:.8rem;opacity:.8">아직 사지 않았다면 사지 말고, 공고에서 참여할 수 있는 상품을 확인해 주세요.</p>'
        : '<p>이 상품은 정원이 다 찼어요. <b>아직 사지 않았다면</b> 사지 말고, 공고에서 참여할 수 있는 상품을 확인해 주세요.</p>'
          + '<p style="font-size:.8rem;opacity:.8">이미 샀다면 그대로 제출하세요. 접수는 되지만, 정원이 찬 뒤 산 구매로 표시되어 담당자가 확인한 뒤 처리해요.</p>')
      + (partial ? '<p><b>' + esc(partial.join(", ")) + '번째 주문</b>은 접수되지 않아요. 나머지 주문만 낼 수 있어요.</p>' : '')
      + '<div class="modal-actions"><button type="button" class="btn-ghost" data-of-continue>'
      + (block ? (multi ? '다른 상품 고르기' : '닫기') : '이미 구매했어요 — 그래도 제출하기') + '</button>'
      + (partial ? '<button type="button" class="btn-ghost" data-of-rest>나머지 주문만 제출</button>' : '')
      + '<a class="btn-primary" data-of-go style="text-decoration:none;text-align:center" href="campaign.html?id=' + encodeURIComponent(info.campaignId) + '">참여 가능한 상품 보기</a></div>'
      + '</div></div>';
    const finish = (v) => { try { ov.remove(); } catch (_) {} document.removeEventListener("keydown", onKey); resolve(v); };
    const onKey = (e) => { if (e.key === "Escape") finish(true); };
    ov.addEventListener("click", (e) => {
      if (e.target.closest("[data-of-continue]")) finish(true);
      else if (e.target.closest("[data-of-rest]")) finish("rest");
      else if (e.target.closest("[data-of-go]")) finish(false);
    });
    document.addEventListener("keydown", onKey);
    document.body.appendChild(ov);
    _ofFramePlace(ov);   // ★ 결정 399
    const c = ov.querySelector("[data-of-continue]"); if (c) { try { c.focus(); } catch (_) {} }
  });
}

/** 이 양식 표기가 정원 찬 상품인가(화면 표시·고를 때·제출 직전 공용). */
function _optionFullIs(label) {
  const g = (typeof _OPTION_FULL !== "undefined") ? _OPTION_FULL : null;
  return !!(g && label && Array.isArray(g.fullProducts) && g.fullProducts.indexOf(label) >= 0);
}

/** 고른(또는 캡처로 골라 둔) 상품이 정원이 찼으면 알린다. 거절 모드는 고를 때마다 · 안내 모드는 상품마다 한 번. */
function _optionFullOnPick(label) {
  const g = _OPTION_FULL;
  if (!_optionFullIs(label)) return;
  if (g.blocking !== false) { _optionFullModal(g, label); return; }   // 못 띄우면(busy) 제출 직전에 다시 막는다
  if (g.acked[label]) return;
  g.acked[label] = true;
  // 다른 안내 창 때문에 못 띄웠으면 "안내함"을 되돌린다 — 제출 직전 확인에서 다시 묻는다(코드리뷰)
  _optionFullModal(g, label).then(v => { if (v === "busy") delete g.acked[label]; });
}

let _OPTION_FULL_SRC = null;   // { sheetId, tabName, gid, token } — 제출 직전 다시 받아 오기용
let _OPTION_FULL_PENDING = null;   // 양식을 열 때 보낸 첫 요청(제출이 그보다 빠르면 기다린다 — Codex PR #1641)

/** 정원 찬 상품 재료를 다시 받아 온다(실패하면 지금 값 그대로). 처음엔 없던 찬 상품도 새로 잡는다. */
async function _optionFullRefresh() {
  try {
    if (_OPTION_FULL_PENDING) { try { await _OPTION_FULL_PENDING; } catch (_) {} }
    const src = _OPTION_FULL_SRC; if (!src) return;
    if (typeof window !== "undefined" && window._ncMode) return;
    if (typeof _BATCH !== "undefined" && _BATCH && Array.isArray(_BATCH.holds) && _BATCH.holds.length) return;   // 홀드 일괄 제출은 대상 아님
    const base = (typeof API_BASE_URL !== "undefined" && API_BASE_URL) ? API_BASE_URL : "";
    const r = await fetch(base + "/api/campaign/order-form-gate?sheetId=" + encodeURIComponent(src.sheetId || "")
      + "&tabName=" + encodeURIComponent(src.tabName || "") + "&gid=" + encodeURIComponent(src.gid || ""),
      { headers: { "X-Reviewer-Token": src.token } });
    if (!r.ok) return;
    const j = await r.json();
    const of = j && j.optionFull;
    if (!of || !of.campaignId || !Array.isArray(of.fullProducts)) { _OPTION_FULL = null; return; }   // 이제 찬 상품 없음
    const prev = _OPTION_FULL;
    _OPTION_FULL = { campaignId: of.campaignId, title: of.title || "", fullProducts: of.fullProducts.map(x => String(x || "")),
      singleFull: of.singleFull === true, singleName: String(of.singleName || ""), blocking: of.blocking === true,
      acked: (prev && prev.acked) || {}, singleAcked: !!(prev && prev.singleAcked) };
    if (typeof _ofpActive === "function" && _ofpActive()) _orderCardIds.forEach(_ofpRender);
  } catch (_) { /* 지금 값 그대로 */ }
}

/** 제출 직전 확인. true = 제출 · "go" = 공고로 감 · "stop" = 이 화면에 머묾(제출 안 함).
 *  거절 모드: 정원 찬 상품을 고른 카드가 있거나 상품 하나짜리 양식의 그 상품이 찼으면 **제출하지 않는다**(서버도 같은 판정으로 거절한다). */
async function _optionFullBeforeSubmit() {
  try {
    await _optionFullRefresh();   // 첫 요청을 기다리고, 열어 둔 사이 찬 상품·늘어난 정원을 다시 받아 온다(Codex PR #1641)
    const g = _OPTION_FULL;
    if (!g) return true;
    const picks = (typeof _ofpActive === "function" && _ofpActive())
      ? _orderCardIds.map(c => _OFP.pick[c] || "").filter(Boolean) : [];
    if (g.blocking !== false) {
      const g2 = _OPTION_FULL;
      if (!g2) return true;
      const hitCards = picks.map((label, k) => _optionFullIs(label) ? k + 1 : 0).filter(Boolean);
      const hit = (hitCards.length ? picks[hitCards[0] - 1] : "") || (g2.singleFull ? (g2.singleName || g2.title || "") : "");
      if (!hit) return true;
      // 여러 장 중 일부만 찬 상품이면 나머지는 낼 수 있게(서버가 카드마다 거절한다) — 1번 카드는 지울 수 없어 막다른 길이 된다(코드리뷰)
      const partial = (!g2.singleFull && hitCards.length && hitCards.length < picks.length) ? hitCards : null;
      const v = await _optionFullModal(g2, hit, partial);
      if (v === "rest" && partial) return true;
      return v === false ? "go" : "stop";
    }
    for (const label of picks) {
      if (g.fullProducts.indexOf(label) < 0 || g.acked[label]) continue;
      g.acked[label] = true;
      const v = await _optionFullModal(g, label);
      if (v === "busy") { delete g.acked[label]; continue; }
      if (!v) return "go";
    }
    if (g.singleFull && !g.singleAcked) {
      g.singleAcked = true;
      const v = await _optionFullModal(g, g.singleName || g.title || "");
      if (v === "busy") g.singleAcked = false;
      else if (!v) return "go";
    }
    return true;
  } catch (_) { return true; }
}
function _popularGateModal(info, { cards = 1 } = {}) {
  return new Promise((resolve) => {
    if (document.getElementById("ofPopularGate")) { resolve(true); return; }
    const esc = t => String(t || "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    const credits = Math.max(0, Number(info.credits) || 0);
    const lead = credits <= 0
      ? "지금 계정에는 쓸 수 있는 참여권이 없어요."
      : "남은 참여권은 " + credits + "장인데 주문을 " + cards + "건 내려고 해요. 주문 1건마다 참여권 1장이 들어요.";
    const ov = document.createElement("div");
    ov.id = "ofPopularGate";
    ov.className = "modal-overlay";
    ov.setAttribute("role", "dialog"); ov.setAttribute("aria-modal", "true"); ov.setAttribute("aria-labelledby", "ofPopularTitle");
    ov.innerHTML = '<div class="modal-box"><div class="modal-header"><h3 id="ofPopularTitle">인기 공고는 참여권이 있어야 해요</h3></div>'
      + '<div class="modal-body">'
      + '<p>' + esc(info.title) + '</p>'
      + '<p>이 공고는 최근 1일 안에 일반 공고 구매를 제출한 참여권이 있어야 참여할 수 있어요. ' + esc(lead) + '</p>'
      + '<p><b>아직 사지 않았다면</b> 공고에서 [참여하기]로 참여 가능 여부를 먼저 확인해 주세요.</p>'
      + '<p style="font-size:.8rem;opacity:.8">그래도 제출하면 접수는 되지만, 참여권 없이 산 구매로 표시되어 담당자가 확인한 뒤 처리해요.</p>'
      + '<div class="modal-actions"><button type="button" class="btn-ghost" data-pg-continue>이미 구매했어요 — 그래도 제출하기</button>'
      + '<a class="btn-primary" data-pg-go style="text-decoration:none;text-align:center" href="campaign.html?id=' + encodeURIComponent(info.campaignId) + '">참여하러 가기</a></div>'
      + '</div></div>';
    const finish = (v) => { try { ov.remove(); } catch (_) {} document.removeEventListener("keydown", onKey); resolve(v); };
    const onKey = (e) => { if (e.key === "Escape") finish(true); };
    ov.addEventListener("click", (e) => {
      if (e.target.closest("[data-pg-continue]")) { info.acked = Math.max(Number(info.acked) || 0, cards); finish(true); }
      else if (e.target.closest("[data-pg-go]")) finish(false);
    });
    document.addEventListener("keydown", onKey);
    document.body.appendChild(ov);
    _ofFramePlace(ov);   // ★ 결정 399
    const c = ov.querySelector("[data-pg-continue]"); if (c) { try { c.focus(); } catch (_) {} }
  });
}

async function _orderFormPopularGate({ sheetId, tabName, gid, token }) {
  _OPTION_FULL_SRC = { sheetId, tabName, gid, token };   // 첫 요청이 실패해도 제출 직전에 다시 받아 올 수 있게
  try {
    if (typeof _BATCH !== "undefined" && _BATCH && Array.isArray(_BATCH.holds) && _BATCH.holds.length) return;
    const base = (typeof API_BASE_URL !== "undefined" && API_BASE_URL) ? API_BASE_URL : "";
    const r = await fetch(base + "/api/campaign/order-form-gate?sheetId=" + encodeURIComponent(sheetId || "")
      + "&tabName=" + encodeURIComponent(tabName || "") + "&gid=" + encodeURIComponent(gid || ""),
      { headers: { "X-Reviewer-Token": token } });
    if (!r.ok) return;
    const j = await r.json();
    if (!j) return;
    // ★ 결정 252: 정원 찬 상품 안내 재료(인기 여부와 무관). 옛 서버는 이 필드가 없다 = 안내 없음.
    const of = (typeof window !== "undefined" && window._ncMode) ? null : j.optionFull;   // 네이버+쿠팡 모드는 대상 아님(서버도 같음)
    _OPTION_FULL = (of && of.campaignId && Array.isArray(of.fullProducts))
      ? { campaignId: of.campaignId, title: of.title || "", fullProducts: of.fullProducts.map(x => String(x || "")),
          singleFull: of.singleFull === true, singleName: String(of.singleName || ""), blocking: of.blocking === true, acked: {} }
      : null;
    if (_OPTION_FULL && typeof _ofpActive === "function" && _ofpActive()) _orderCardIds.forEach(_ofpRender);   // "모집 끝" 표시
    if (j.popular && j.campaignId) {
      _POPULAR_GATE = { campaignId: j.campaignId, title: j.title || "", credits: Math.max(0, Number(j.credits) || 0), acked: 0 };
      if (_POPULAR_GATE.credits <= 0 && !(await _popularGateModal(_POPULAR_GATE, { cards: 1 }))) return;
    }
    // 상품 고르기가 없는 양식(상품 하나) — 그 상품이 찼으면 열 때 바로 안내
    if (_OPTION_FULL && _OPTION_FULL.singleFull) {
      const g = _OPTION_FULL;
      g.singleAcked = true;
      _optionFullModal(g, g.singleName || g.title).then(v => { if (v === "busy") g.singleAcked = false; });
    }
    // 응답 전에 이미 골라 둔 상품(캡처 자동 선택 등)도 확인
    if (_OPTION_FULL && typeof _ofpActive === "function" && _ofpActive()) _orderCardIds.forEach(c => _optionFullOnPick(_OFP.pick[c]));
  } catch (_) { /* 안내일 뿐 — 실패는 조용히 지나간다 */ }
}

/** 제출 직전: 인기 공고 양식에서 주문 카드 수가 남은 참여권보다 많고 아직 안내하지 않았으면 한 번 안내. false = 참여하러 감(제출 중단). */
async function _popularGateBeforeSubmit() {
  try {
    const g = _POPULAR_GATE;
    if (!g) return true;
    const cards = Math.max(1, (typeof _orderCardIds !== "undefined" && Array.isArray(_orderCardIds)) ? _orderCardIds.length : 1);
    if (cards <= g.credits || cards <= (Number(g.acked) || 0)) return true;
    return await _popularGateModal(g, { cards });
  } catch (_) { return true; }
}

/**
 * 페이지 로드 시 URL 파라미터에 mode=form 이 있으면
 * 구매양식 전용 화면을 표시하고 true 반환 (일반 초기화 스킵)
 */
/* ★ 결정 461 — 구매양식 단축링크(?r=코드)를 열지 못했을 때의 안내 화면.
   종전: 영어 섞인 알림창(alert) 뒤에 **모든 화면이 숨겨진 빈 화면**만 남았다(나갈 길 없음).
   kind = "invalid"(서버가 그런 코드 없음이라고 답함 → 새 링크를 받아야 한다)
        | "transient"(연결 끊김·15초 초과·서버 오류 → [다시 시도]).
   ★ 어느 쪽이든 [홈으로 가기]가 있다(막다른 길 금지). 문구에 서버 원문·영어를 싣지 않는다. */
function _shortLinkFailHide() { const el = document.getElementById("shortLinkFail"); if (el) el.remove(); }
function _shortLinkFailShow(kind) {
  _shortLinkFailHide();
  const invalid = kind === "invalid";
  const ov = document.createElement("div");
  ov.id = "shortLinkFail";
  ov.setAttribute("role", "alert");
  ov.style.cssText = "position:fixed;inset:0;z-index:9998;background:#fff;display:flex;align-items:center;justify-content:center;padding:24px";
  ov.innerHTML =
    '<div style="max-width:340px;width:100%;text-align:center">' +
      '<div style="font-size:2rem;margin-bottom:10px" aria-hidden="true">' + (invalid ? "🔗" : "📡") + '</div>' +
      '<div style="font-size:1.05rem;font-weight:700;color:#1d1d1f;margin-bottom:8px">' + (invalid ? "링크를 열 수 없어요" : "링크를 확인하지 못했어요") + '</div>' +
      '<div style="font-size:.9rem;line-height:1.6;color:#515154;margin-bottom:20px">' +
        (invalid ? "잘못됐거나 더 이상 쓸 수 없는 링크예요.<br>담당자에게 새 링크를 받아 주세요."
                 : "인터넷 연결을 확인한 뒤<br>다시 시도해 주세요.") + '</div>' +
      '<div style="display:flex;flex-direction:column;gap:8px">' +
        (invalid ? "" : '<button type="button" class="btn-primary" id="shortLinkRetry" style="width:100%">다시 시도</button>') +
        '<button type="button" class="' + (invalid ? "btn-primary" : "btn-ghost") + '" id="shortLinkHome" style="width:100%;justify-content:center">홈으로 가기</button>' +
      '</div>' +
    '</div>';
  document.body.appendChild(ov);
  _ofFramePlace(ov);   // 화면 고정 창 공용 규칙(틀 안이면 보이는 자리에 · 틀 밖이면 무동작)
  const retry = document.getElementById("shortLinkRetry");
  if (retry) retry.onclick = () => { _shortLinkFailHide(); initOrderFormMode(); };
  document.getElementById("shortLinkHome").onclick = () => { location.href = "/"; };
}

function initOrderFormMode() {
  const params = new URLSearchParams(location.search);

  // ★ 단축 URL 처리: ?r=CODE → 서버 API resolveShort → 파라미터 복원 후 폼 진입
  const shortCode = params.get("r") || "";
  if (shortCode) {
    // 즉시 모든 화면 숨기고 로딩 표시
    document.querySelectorAll(".screen").forEach(s => { s.classList.remove("active"); s.style.display = "none"; });
    const loadingEl = document.getElementById("loadingOverlay");
    const loadingTxt = document.getElementById("loadingText");
    if (loadingEl) { if (loadingTxt) loadingTxt.textContent = "링크 확인 중..."; loadingEl.style.display = "flex"; }

    // ★ 서버 API 우선 → GAS JSONP 폴백
    const apiBase = (typeof API_BASE_URL !== 'undefined' && API_BASE_URL) ? API_BASE_URL : null;

    const resolveViaApi = async () => {
      if (apiBase) {
        // ★ 결정 461: 15초 제한 · 서버 오류(5xx·JSON 아님)는 「잠깐 문제」로 던진다 — 「없는 링크」와 가른다.
        const ctl = (typeof AbortController === 'function') ? new AbortController() : null;
        const tm = ctl ? setTimeout(() => { try { ctl.abort(); } catch (_) {} }, 15000) : null;
        try {
          const resp = await fetch(apiBase + '/api/short/resolve?code=' + encodeURIComponent(shortCode), ctl ? { signal: ctl.signal } : undefined);
          if (!resp.ok) throw new Error('short_resolve_http_' + resp.status);
          return await resp.json();
        } finally { if (tm) clearTimeout(tm); }
      }
      // GAS 폴백 (JSONP)
      const savedUrl = (() => { try { return JSON.parse(localStorage.getItem("reviewAppConfig") || "{}").GAS_WEB_APP_URL || ""; } catch(_){ return ""; } })();
      const gasUrl = BOOTSTRAP_GAS_URL || savedUrl || "";
      if (!gasUrl) throw new Error("API URL이 설정되지 않았습니다.");
      return await _jsonpGet(gasUrl + "?action=resolveShort&code=" + encodeURIComponent(shortCode), 10000);
    };

    _shortLinkFailHide();
    resolveViaApi()
      .then(data => {
        if (loadingEl) loadingEl.style.display = "none";
        if (!data || !data.success) {
          // ★ 결정 461: 알림창 뒤 빈 화면 대신 화면 안 안내 — 서버가 「그런 코드 없음」이라고 답한 경우
          _shortLinkFailShow("invalid");
          return;
        }
        // 옵션 유무 상관없이 → 복원된 파라미터로 URL 교체 후 폼 진입
        const newParams = new URLSearchParams({ s: data.s || "", g: data.g || "", t: data.t || "", d: data.d || "", rd: data.rd || "" });
        [...newParams.keys()].forEach(k => { if (!newParams.get(k)) newParams.delete(k); });
        const newUrl = location.pathname + "?" + newParams.toString();
        history.replaceState(null, "", newUrl);
        // 재귀 호출 (복원된 파라미터로 폼 진입)
        initOrderFormMode();
      }, () => {
        // ★ 두 번째 인자로 받는다 — 링크 확인 실패만 이 안내로 간다(폼 진입 중 오류를 「링크 확인 실패」로 잘못 말하지 않게)
        if (loadingEl) loadingEl.style.display = "none";
        // ★ 결정 461: 연결 끊김·시간 초과·서버 오류 — 영어 원문 알림 + 빈 화면 대신 [다시 시도]가 있는 안내
        _shortLinkFailShow("transient");
      });
    return true; // 비동기 처리 중 — 일반 초기화 스킵
  }

  // ★ 단축키(s/g/t/d/rd) 또는 구버전 긴키(sheetId/gid/tabName/displayName) 모두 지원
  const sheetId     = params.get("s")  || params.get("sheetId")     || "";
  const gid         = params.get("g")  || params.get("gid")         || "";
  const tabName     = params.get("t")  || params.get("tabName")     || "";
  const displayName = params.get("d")  || params.get("displayName") || "";
  const round       = params.get("rd") || params.get("round")       || "";
  // ★ 네이버+쿠팡 동시작업 모드 플래그 (&nc=1)
  const ncMode      = params.get("nc") === "1";
  // ★ v9.14: 진행방식 파라미터 (&ic=현금|사업자현영|소득신고)
  const incomeType  = decodeURIComponent(params.get("ic") || "");

  // 진입 조건: 단축키(s) 또는 mode=form 파라미터가 있을 때
  const isFormMode = !!sheetId || !!_EMBED_CTX || params.get("mode") === "form";
  if (!isFormMode) return false;

  // ★ 즉시 모든 화면 숨김 — screenSearch가 잠깐 보이는 현상 방지
  document.querySelectorAll(".screen").forEach(s => {
    s.classList.remove("active");
    s.style.display = "none";
  });

  // GAS URL 확보 순서:
  // 1) URL 파라미터 gasUrl (구버전 링크 하위 호환용)
  // 2) BOOTSTRAP_GAS_URL (하드코딩 — 가장 신뢰할 수 있는 값)
  // 3) localStorage 저장값
  const gasUrlParam = params.get("gasUrl") || "";
  const savedUrl    = (() => { try { return JSON.parse(localStorage.getItem("reviewAppConfig") || "{}").GAS_WEB_APP_URL || ""; } catch(_){ return ""; } })();
  const resolvedGasUrl = gasUrlParam || BOOTSTRAP_GAS_URL || savedUrl || "";
  if (resolvedGasUrl) APP_CONFIG.GAS_WEB_APP_URL = resolvedGasUrl;

  // 전역에 폼 컨텍스트 저장 (sheetUrl, round, ncMode 포함)
  const _sheetUrl = sheetId ? "https://docs.google.com/spreadsheets/d/" + sheetId + "/edit" : "";
  window._orderFormCtx = { sheetId, gid, tabName, displayName, round, sheetUrl: _sheetUrl, ncMode, incomeType };
  window._ncMode = ncMode; // 전역 플래그
  window._incomeType = incomeType; // ★ v9.14: 진행방식 전역 플래그

  // ★★★ Phase 5: 구매양식 제출 시 리뷰어 로그인 강제 ★★★
  let authSession = _loadAuthSession();
  // ★ 관리자 미리보기: 리뷰어 세션이 없어도 폼 화면을 그대로 보여준다(제출은 아래에서 차단).
  //   ★ 세션이 "있어도" 무조건 자리표시자로 대체한다 — 관리자 브라우저에 남아 있던 리뷰어 세션으로
  //     계좌번호·예금주·실명이 자동 입력되어 화면공유·스크린샷에 타인 PII가 노출되는 것을 막는다.
  //   리뷰어 진입(preview 없음)에는 이 분기가 도달하지 않아 로그인 강제가 그대로 유지된다.
  if (_PREVIEW_MODE) {
    authSession = { name: "미리보기", phone8: "" };
  }
  if (!authSession || !authSession.name) {
    // 로그인 안 된 상태 → 로그인 화면 표시 후 완료 시 폼으로 복귀
    window._pendingOrderForm = true; // 로그인 완료 후 폼 진입 플래그

    // ★ 구매양식 단축링크 진입 시 헤더 텍스트를 캠페인 정보로 교체 (showScreen 전에 설정)
    const _formLabel = displayName || tabName || "";
    const _searchTitleEl = document.getElementById("searchTitle");
    const _searchDescEl  = document.getElementById("searchHeaderDesc");
    if (_searchTitleEl) _searchTitleEl.textContent = _formLabel || "구매양식 제출";
    if (_searchDescEl)  _searchDescEl.textContent  = "로그인 한뒤에 구매양식폼을 입력/제출하세요";
    document.title = _formLabel ? `${_formLabel} — 구매양식` : "구매양식 제출";

    showScreen("screenSearch"); // 로그인 UI가 있는 검색 화면 (★ _pendingOrderForm=true이므로 타이틀 덮어쓰기 안됨)

    _switchAuthTab("login");
    // ★ 임베드(M2): iframe 안 2차 로그인 대신 부모(campaign.html)의 본인확인 바텀시트에 위임
    //   (부모가 세션 저장 후 iframe을 리로드 — 자체 로그인 화면은 폴백으로 유지)
    _embedPost({ type: "embed-need-login" });
    showToast("구매양식 제출을 위해 먼저 로그인해주세요.", "info");
    return true; // 일반 초기화 스킵
  }
  // 로그인 완료 상태 → 슬롯 매칭 정보 전역 저장
  window._slotAuth = { name: authSession.name, phone8: authSession.phone8 || "", reviewerToken: authSession.reviewerToken || "" };

  // 헤더 제목 설정: "상품명의 구매양식 제출"
  const titleEl    = document.getElementById("orderFormTitle");
  const subtitleEl = document.getElementById("orderFormSubtitle");
  const productEl  = document.getElementById("orderFormProductName");

  const titleText = displayName
    ? `${displayName}의 구매양식 제출`
    : "구매양식 제출";
  if (titleEl)    titleEl.textContent    = titleText;
  if (subtitleEl) subtitleEl.textContent = tabName || "";
  if (productEl)  productEl.textContent  = displayName || "상품명 정보 없음";

  // ★ 로그인된 리뷰어 정보 배너 표시 (최상단)
  _renderOrderFormReviewerInfo(authSession);

  // 페이지 title도 변경
  document.title = titleText;

  // 구매양식 화면 표시 — title/h1은 이미 위에서 설정했으므로 showScreen의 title 덮어쓰기 방지
  showScreen("screenOrderForm");
  // showScreen이 title을 "구매양식"으로 덮어쓰므로 다시 올바른 title로 복원
  document.title = titleText;
  if (titleEl) titleEl.textContent = titleText;

  // ★ 임베드(M2): 크롬 숨김 + 높이 보고 + 입력값 저장/복원 활성화
  if (_EMBED_CTX) _activateEmbedMode();
  if (_EMBED_CTX && !_PREVIEW_MODE && params.get('dual') === '1') {
    _initDualChannelPurchase();
    return true;
  }

  // ★ 결정 243: "참여하기" 없이 연 구매양식이 인기 공고면 참여권을 먼저 확인(없으면 안내 · 막지 않음).
  //   양식은 그대로 뜨고 안내 창만 위에 얹는다(판정은 서버 단일 출처 · 실패는 조용히 지나감).
  if (!(_EMBED_CTX && _EMBED_CTX.app) && !_PREVIEW_MODE && authSession && authSession.reviewerToken) {
    _OPTION_FULL_PENDING = _orderFormPopularGate({ sheetId, tabName, gid, token: authSession.reviewerToken });
  }

  // ── 다건 카드 초기화: 기존 카드 제거 후 첫 번째 카드 생성 ──
  _orderCardIds = [];
  const identityActionPanel = document.getElementById("orderIdentityAction");
  if (identityActionPanel) { identityActionPanel.style.display = "none"; identityActionPanel.dataset.cid = ""; identityActionPanel.innerHTML = ""; }
  _cardAiState  = {};
  _cardSeq      = 0;
  const wrapEl = document.getElementById("ofOrderCardsWrap");
  if (wrapEl) wrapEl.innerHTML = "";

  if (ncMode) {
    // ── 네이버+쿠팡 모드: 카드 2장 고정 ──
    _initNcMode();
    // 추가/삭제 버튼 숨김
    const addBtnEl = document.getElementById("btnAddOrderCard");
    if (addBtnEl) addBtnEl.style.display = "none";
  } else {
    // ★ 일괄 제출(batch): 유효 홀드 수만큼 카드를 만들고 카드↔홀드를 결속한다.
    //   부팅 조건이 하나라도 어긋나면 _batchBoot 가 null → 아래 단건 경로(기존과 동일).
    _BATCH = _batchBoot();
    if (_BATCH) {
      _BATCH.holds.forEach(h => {
        addOrderCard();
        const cid = _orderCardIds[_orderCardIds.length - 1];
        _BATCH.byCid[cid] = h; _BATCH.byP8[h.phone8] = cid; _BATCH.byApp[h.app] = cid;
        _batchDecorateCard(cid, h);
        if (_BATCH.done[h.app]) _batchMarkDone(cid);      // 새로고침해도 제출완료 카드는 잠긴 채로
      });
      _batchMountDropzone();
      _embedPost({ type: "batch-mode", active: true, count: _BATCH.holds.length });
    } else {
      addOrderCard(); // 첫 번째 카드 추가
      if (_EMBED_CTX) _embedPost({ type: "batch-mode", active: false });
    }
    _updateCardCountBadge();
    // 추가 버튼 표시 (★ 참여형 embed는 참여 1건=제출 1건이라 카드 추가 숨김)
    const addBtnEl2 = document.getElementById("btnAddOrderCard");
    if (addBtnEl2) addBtnEl2.style.display = _EMBED_CTX ? "none" : "";
  }

  // ★ 061 참여형 옵션 잠금: campaign.html에서 고른 옵션이 오면 즉시 잠금표시(피커 렌더 전에 확정)
  //   배치는 명의마다 옵션이 다를 수 있어 전용 잠금(_lockEmbedOptionBatch)을 쓴다.
  if (_BATCH) _lockEmbedOptionBatch();
  else if (_EMBED_CTX && _EMBED_CTX.optionKey) _lockEmbedOption();

  // ★ 주문자·아이디 입력란을 즉시 활성화 (GAS 응답 대기 중에도 직접 입력 가능하도록)
  _setOrdererDisabled(false);
  const _uidInput = document.getElementById("of_userId");
  if (_uidInput) _uidInput.disabled = false;

  // ★ 결정 473 — 아래 비동기 안내(제공정보·상품 고르기·옵션·내정보 안내)는 폼 위쪽·첫 구획 안에 끼어들어 구매캡처·주문정보 구획을 통째로 밀었다
  //   (실측: 느린 망 0.10 — 제공정보 +93px · 상품 고르기 +92px). 응답이 정리될 때까지만 폼 본문을 가린다(_ofSettleHold). 요청 수·순서 불변.
  const _ofSettle = [];

  // ── 인애드명단 자동완성 목록 비동기 로드 (화면 표시와 병렬)
  _loadInaedList(sheetId, gid, tabName, round);

  // ★ 옵션 데이터 비동기 로드 (화면 표시와 병렬)
  _ofSettle.push(_loadReviewerOptionData(sheetId, tabName, gid, round));

  // ★ 2026-10-02 B안: 상품이 여럿인 작업이면 「구매한 상품」 선택지를 받아 카드마다 그린다
  _ofSettle.push(_ofpLoad(sheetId, tabName));

  // ★ 제공정보 추가안내(진행방식/사업자번호/특이사항) 비동기 로드
  _ofSettle.push(_loadProviderInfo(sheetId, tabName, incomeType));

  // ★ v9.14: 소득신고 섹션 초기화 (비동기, 병렬 로드)
  if (incomeType === "소득신고") {
    _loadReviewerProfileForForm().catch(e => {
      console.warn("[income section init]", e.message);
      _initIncomeSection(incomeType, null);
    });
  }

  // ★ 저장된 계좌정보 자동완성 (모든 탭 공통 — 계좌 오타 방지)
  //   ★ 관리자 미리보기 제외: 이 함수는 localStorage의 리뷰어 세션을 직접 읽으므로,
  //     관리자 브라우저에 남아 있던 세션의 계좌번호·예금주가 미리보기 화면에 찍힐 수 있다(PII 노출).
  if (!_PREVIEW_MODE) {
    if (_EMBED_CTX) {
      // ★ 결정 491 — 이 응답이 오면 「저장된 배송정보」·「지난 주문」·주소 칩·「내정보에서 선택」이 수취인 아래·주소 칸 위에 한꺼번에 끼어든다.
      //   가림 목록에 없으면 다른 안내보다 늦게 올 때 가림이 풀린 뒤 끼어들어 주소 칸 아래 전체를 밀었다(가짜 서버 재현: +1.5초 → 틀 안 CLS 0.49).
      _ofSettle.push(_ofLoadIdentityContext());
    }
    _prefillBankFromProfile().catch(e => console.warn("[bank prefill]", e.message));

    // ★ 내정보(사용자명/전화/주소/계좌) 미등록 안내 배너 (비차단 — 제출 시 차단)
    _ofSettle.push(_precheckProfileGateOnEntry(window._slotAuth || {}));
  }
  _ofSettleHold(_ofSettle);

  // ★ 결정 427 — 새로고침 전에 사진이 있었으면 어느 사진을 다시 넣을지 사진 칸 위에 알린다(카드를 그린 뒤 · 초안 저장보다 먼저 읽는다)
  if (typeof _ofPhStart === "function") _ofPhStart();

  return true;
}

/** ★ 결정 491 — 참여 명의 응답(_loadOrderIdentityContext)을 부르고, 실패해도 던지지 않고(종전 토스트 그대로) 끝나는 약속을 돌려준다.
 *  폼 본문 가림(_ofSettleHold)이 이 약속까지 기다리게 하려는 것 — 요청은 종전과 같은 한 번(메모이즈된 _identityContextPromise). */
function _ofLoadIdentityContext() {
  return _loadOrderIdentityContext().catch(e => {
    showToast(_rvFail("", e, "참여 명의를 확인하지 못했습니다."), "error");
  });
}

/** ★ 결정 473 — 구매양식 본문(#screenOrderForm main)을 안내 응답들이 정리될 때까지만(최대 2.5초) 가려 둔다 — 자리·높이는 그대로(visibility).
 *  응답 실패·시간 초과·도우미(js/layout-settle.js) 없음 = 그냥 보인다. 최종 화면 불변. */
function _ofSettleHold(promises) {
  try {
    const main = document.querySelector("#screenOrderForm > main.screen-body");
    if (main && window.RhSettle && typeof window.RhSettle.holdUntil === "function") window.RhSettle.holdUntil(main, promises, 2500);
  } catch (_) { /* 가리지 못해도 폼은 종전대로 */ }
}

/** 저장된 리뷰어 계좌정보를 구매양식 1번 카드에 자동완성 (빈 칸만) */
async function _prefillBankFromProfile() {
  const bankEl   = document.getElementById("of_bank");
  const acctEl   = document.getElementById("of_account");
  const holderEl = document.getElementById("of_depositor");
  if (!bankEl && !acctEl && !holderEl) return;

  const isEmpty = el => el && !el.value.trim();

  let profile = window._reviewerProfile;
  if (!profile || (!profile.bankAccount && !profile.bankName)) {
    const auth = _getReviewerSession();
    if (!auth) return;
    const name = auth.name || "", phone8 = auth.phone8 || "";
    if (!name || !phone8) return;
    const seq = ++_reviewerProfileReqSeq;
    try {
      const res = await gasGet({ action: "getReviewerProfile", name, phone8 });
      if (res?.ok && res.profile) {
        // ★ 결정 358 후속 2(W8) — 서버가 준 전체 내 정보(타계정 목록 포함)라 found:true(받은 목록 = 저장 기준).
        //   단 더 나중에 시작한 요청의 응답이 이미 들어와 있으면 공유 프로필은 그대로 두고(늦은 옛 응답이 기준·화면을 덮지 않게)
        //   빈 칸 채우기만 이 응답으로 한다.
        if (_claimReviewerProfileSeq(seq)) {
          profile = _receivedReviewerProfile(res, window._reviewerProfile);
          window._reviewerProfile = profile;
        } else {
          profile = window._reviewerProfile?.found === true ? window._reviewerProfile : res.profile;
        }
      }
    } catch(_) { return; }
  }
  if (!profile) return;

  if (isEmpty(bankEl)   && profile.bankName)      bankEl.value   = profile.bankName;
  if (isEmpty(acctEl)   && profile.bankAccount)   acctEl.value   = profile.bankAccount;
  if (isEmpty(holderEl) && profile.accountHolder) holderEl.value = profile.accountHolder;
}


/** textContent 대신 innerHTML에 쓸 안전 문자열 반환 */
function _safeText(s) {
  return String(s || "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
}


// 전역 자동완성 데이터
let _inaedNames      = [];   // GAS에서 받아온 전체 목록 [{ name, date, options, rowIndex }]
let _acActiveIdx     = -1;   // 키보드 선택 인덱스
let _acBlurTimer     = null; // blur 딜레이 타이머
let _optionHeaders   = [];   // 옵션 헤더명 목록 (최대 3개)
let _memoHeader      = "";   // 비고 헤더명
let _orderNumHeader  = "";   // 주문번호 헤더명 (없으면 "")
let _selectedOptKey  = null; // 선택된 옵션 키 (null = 옵션 없음 or 미선택)
let _reviewerSelectedOptions = null; // ★ reviewer-options API 기반 드롭다운 선택값 { "상품명": "값", ... }
let _reviewerDistinctValues = null;  // ★ reviewer-options distinctValues { "옵션컬럼": ["값1","값2"] } — 노란 옵션 피커에서 선택
let _reviewerOptionColNames = [];    // ★ 옵션 컬럼명 순서

/** ★ 리뷰어 옵션 드롭다운 변경 핸들러 (window에 바인딩) */
window._onReviewerOptChange = function(colName, value) {
  if (_reviewerSelectedOptions) {
    _reviewerSelectedOptions[colName] = value;
    console.log('[옵션] 드롭다운 선택:', colName, '→', value, '| 전체:', JSON.stringify(_reviewerSelectedOptions));
  }
};

/** ★ 리뷰어 옵션 카드 선택 핸들러 */
window._onReviewerOptCardSelect = function(colName, value, btnEl) {
  if (!_reviewerSelectedOptions) return;
  // 같은 컬럼의 모든 카드 버튼 초기화
  const parent = btnEl.parentElement;
  if (parent) {
    parent.querySelectorAll('button').forEach(function(b) {
      b.style.border = '1.5px solid #DCE0E8';
      b.style.background = '#fff';
      b.style.boxShadow = 'none';
      // 내부 텍스트 색상 원복
      var d = b.querySelector('div');
      if (d) d.style.color = '#374151';
    });
  }
  // 선택된 카드 강조
  btnEl.style.border = '2px solid #3182f6';
  btnEl.style.background = '#f2f7ff';
  btnEl.style.boxShadow = '0 0 0 3px rgba(49,130,246,.12)';
  var innerDiv = btnEl.querySelector('div');
  if (innerDiv) innerDiv.style.color = '#1b64da';

  _reviewerSelectedOptions[colName] = value;
  console.log('[옵션] 카드 선택:', colName, '→', value, '| 전체:', JSON.stringify(_reviewerSelectedOptions));
};

/** ★ 드롭다운 선택값을 selectedOptKey 형태로 빌드
 *  기존 시스템 호환: "값1|값2|..." (파이프 구분) — 옵션 피커와 동일 형식
 *  1개 옵션이면: "인디아드 전문가용 ..." 
 *  여러 옵션이면: "인디아드...|블랙" */
function _buildReviewerOptKey() {
  if (!_reviewerSelectedOptions) return '';
  const vals = Object.values(_reviewerSelectedOptions).filter(v => v);
  if (vals.length === 0) return '';
  return vals.join('|');
}

/** 제공정보 추가안내 로드 (구매양식 화면 "제공정보" 카드)
 *  - 진행방식 안내문 + 회사 사업자번호(사업자현영시 현금영수증 안내) + 특이사항/메모
 *  - 표시할 내용이 없으면 영역 미노출
 *  @param {string} sheetId
 *  @param {string} tabName
 *  @param {string} urlIncomeType  URL(ic) 파라미터로 받은 진행방식 (서버값 없을 때 폴백)
 */
async function _loadProviderInfo(sheetId, tabName, urlIncomeType) {
  const box = document.getElementById('orderFormProviderInfo');
  if (!box) return;
  try {
    const data = await gasGet({ action: 'getProviderInfo', sheetId, tabName });
    if (!data || !data.ok) { box.style.display = 'none'; return; }

    const memo        = String(data.providerMemo || '').trim();
    const incomeType  = String(data.incomeType || urlIncomeType || '').trim();
    const businessNo  = String(data.companyBusinessNo || '').trim();
    // 사업자현영(=현영) 진행방식 + 회사 사업자번호 등록되어 있을 때만 현금영수증 안내 표시
    const showBiz = /현영/.test(incomeType) && !!businessNo;

    let html = '';

    // ① 사업자현영 현금영수증 안내 (지출증빙)
    if (showBiz) {
      html += '<div style="padding:10px 12px;background:#FFFBEB;border:1.5px solid #FCD34D;border-radius:10px;margin-bottom:8px">'
            + '<div style="font-size:.68rem;font-weight:700;color:#92400E;margin-bottom:5px;letter-spacing:.03em">'
            + '<i class="fas fa-receipt" style="margin-right:4px"></i>사업자현영 · 지출증빙 안내</div>'
            + '<div style="font-size:.85rem;font-weight:700;color:#1F2937;line-height:1.5">'
            + '사업자번호 <span style="color:#B45309">' + _safeText(businessNo) + '</span></div>'
            + '<div style="font-size:.78rem;color:#92400E;line-height:1.5;margin-top:3px">'
            + '지출증빙용 <b>현금영수증 발행 필수</b></div>'
            + '</div>';
    }

    // ② 제공정보 메모 (진행방식 안내·특이사항 통합 자유 텍스트)
    if (memo) {
      html += '<div style="padding:10px 12px;background:#F8FAFC;border:1.5px solid #E2E8F0;border-radius:10px">'
            + '<div style="font-size:.68rem;font-weight:700;color:#475569;margin-bottom:5px;letter-spacing:.03em">'
            + '<i class="fas fa-circle-info" style="margin-right:4px"></i>추가 안내</div>'
            + '<div style="font-size:.84rem;color:#1F2937;line-height:1.6;word-break:break-word">'
            + _linkifyMemo(memo)
            + '</div></div>';
    }

    if (!html) { box.style.display = 'none'; return; }
    box.innerHTML = html;
    box.style.display = 'block';
  } catch (e) {
    console.warn('[providerInfo]', e.message);
    box.style.display = 'none';
  }
}

/** 메모 텍스트를 안전하게 escape + 줄바꿈 보존 + http(s) URL 링크화
 *  ★ URL 매칭 시 따옴표·꺾쇠를 제외하여 href 속성 이스케이프(breakout) XSS 방지.
 *    _safeText는 &<>만 이스케이프하므로 URL에 "가 남으면 속성을 깨고 나갈 수 있어 문자클래스에서 제외한다. */
function _linkifyMemo(text) {
  const esc = _safeText(text);
  const linked = esc.replace(/(https?:\/\/[^\s<>"']+)/g, function(url) {
    return '<a href="' + url + '" target="_blank" rel="noopener" style="color:#1b64da;text-decoration:underline;word-break:break-all">' + url + '</a>';
  });
  return linked.replace(/\n/g, '<br>');
}

/** 리뷰어 옵션 데이터 비동기 로드 (구매양식 화면)
 *  ★ 로그인 여부 무관하게 호출:
 *    - 로그인 상태 → name 포함 API 호출 → 실제 옵션 값 표시
 *    - 비로그인 상태 → name 없이 API 호출 → 옵션 컬럼 헤더만 표시 */
async function _loadReviewerOptionData(sheetId, tabName, gid, round) {
  try {
    // ★ 리뷰어 세션 활용 (이름으로 시트 행 매칭)
    const auth = _loadAuthSession();
    const reviewerName = (auth && auth.name) ? auth.name : '';

    const params = { action:'getReviewerOptions', sheetId, tabName };
    if (reviewerName) params.name = reviewerName;
    if (gid) params.gid = gid;
    if (round) params.round = round;

    const data = await gasGet(params);

    // ★ 파란 "내 옵션 정보" 블록은 제거 — 옵션 선택은 노란 "본인의 옵션을 선택해주세요" 블록 1곳으로 통합한다.
    const infoEl = document.getElementById('orderFormOptionInfo');
    if (infoEl) infoEl.style.display = 'none';

    if (!data || !data.ok) {
      _reviewerDistinctValues = null;
      _reviewerOptionColNames = [];
      return;
    }

    // ★ 이름 매칭 0건 + distinctValues 존재 → 시트 옵션 컬럼의 고유값을
    //   노란 옵션 피커에서 직접 선택하도록 저장 (예: 937,000원 짜리 / 906,000원 짜리).
    //   (이름 매칭 성공 시엔 optionLabels가 오므로 distinct 선택을 쓰지 않고 인애드 기반 흐름 유지)
    const matchedZero = data.headersOnly || !data.optionLabels || data.optionLabels.length === 0;
    if (matchedZero && !data.headersOnly && data.distinctValues
        && Object.keys(data.distinctValues).length > 0) {
      _reviewerDistinctValues = data.distinctValues;
      _reviewerOptionColNames = data.optionColumns || [];
      console.log('[옵션] reviewer-options distinctValues 수신 → 노란 옵션 피커에서 선택:', _reviewerDistinctValues);
    } else {
      _reviewerDistinctValues = null;
      _reviewerOptionColNames = [];
    }

    // 인애드명단 로드와 병렬이므로, 어느 쪽이 늦게 끝나도 피커가 최신 데이터로 렌더되도록 재호출
    _renderOptionPicker();
  } catch (err) {
    console.warn('[옵션] 리뷰어 옵션 로드 실패:', err.message);
  }
}

/** 인애드명단 후보 — 2026-10-05 제거(결정 186 107번).
 *  옛 구글시트 명단을 무인증으로 읽어 시트 없이 운영하는 작업에도 전환 전 이름이 후보로 떴다.
 *  이제 모든 작업이 "후보 0건" 경로 = 주문자 칸을 감추고 서버가 로그인한 본인 이름으로 기록한다. */
function _loadInaedList() {
  _setOrdererDisabled(false);
  _applyOrdererPicker();
}

/** 비고·주문번호 입력란을 동적으로 표시/숨김 */
function _renderDynamicFields() {
  // 비고 입력란: 항상 표시 (카드별 ID로 변경됨, 시트에 비고 헤더 있으면 라벨명 반영)
  // 1번 카드의 memo 라벨 업데이트
  const firstCardMemoLabel = document.getElementById("ofc0_memo_label");
  if (firstCardMemoLabel && _memoHeader) firstCardMemoLabel.textContent = _memoHeader;

  // 옵션 피커 렌더링
  _renderOptionPicker();
}

/** ★ reviewer-options distinctValues를 노란 옵션 피커에 렌더 (단일 옵션 선택 블록)
 *  - 옵션 컬럼별 고유값을 카드로 표시, 값이 1개면 자동 확정
 *  - 선택 결과를 _selectedOptKey(파이프 키)로 빌드하여 제출 시 사용
 *  - 렌더 성공 시 true 반환(인애드 기반 피커는 건너뜀) */
function _renderPickerFromDistinct(pickerWrap, tabsEl) {
  const colNames = (_reviewerOptionColNames || []).filter(c => (_reviewerDistinctValues[c] || []).length > 0);
  if (colNames.length === 0) return false;

  // 이미 distinct 카드가 렌더되어 있으면 사용자의 선택 상태를 보존 (중복 렌더 방지)
  if (tabsEl.querySelector('[data-distcol]')) { pickerWrap.style.display = ""; return true; }

  _reviewerSelectedOptions = {};
  let html = '';
  let needSelect = false;
  for (const colName of colNames) {
    const values = _reviewerDistinctValues[colName] || [];
    _reviewerSelectedOptions[colName] = values.length === 1 ? values[0] : '';

    html += '<div style="margin-bottom:8px">';
    if (colNames.length > 1) {
      html += '<div style="font-size:.73rem;font-weight:700;color:#3182f6;margin-bottom:4px">' + _safeText(colName) + '</div>';
    }
    if (values.length === 1) {
      // 값 1개: 선택 불필요, 확정 표시 + 자동 선택
      html += '<div style="padding:10px 12px;border:1.5px solid #6fa6f5;border-radius:10px;'
            + 'background:#e8f1fe;font-size:.85rem;font-weight:700;color:#1F2937">'
            + '<i class="fas fa-check-circle" style="color:#3182f6;margin-right:5px"></i>'
            + _safeText(values[0]) + '</div>';
    } else {
      // 값 2개 이상: 카드 선택 (선택 필수)
      needSelect = true;
      html += '<div style="display:flex;flex-wrap:wrap;gap:6px">';
      for (let vi = 0; vi < values.length; vi++) {
        const v = values[vi];
        const safeCol = _safeText(colName).replace(/'/g, "\\'");
        const safeVal = _safeText(v).replace(/'/g, "\\'");
        html += '<button type="button" data-distcol="' + _safeText(colName) + '" '
              + 'onclick="window._onPickerDistinctSelect(\'' + safeCol + '\',\'' + safeVal + '\',this)" '
              + 'style="flex:1 1 calc(50% - 3px);min-width:0;padding:10px 12px;border:1.5px solid #DCE0E8;'
              + 'border-radius:10px;background:#fff;cursor:pointer;text-align:left;transition:all .15s;'
              + 'font-size:.85rem;font-weight:600;color:#374151;word-break:break-word">'
              + _safeText(v) + '</button>';
      }
      html += '</div>';
    }
    html += '</div>';
  }

  tabsEl.innerHTML = html;
  pickerWrap.style.display = "";
  // 모두 자동선택(단일값)이면 즉시 확정, 미선택 카드가 있으면 선택 강제(null)
  _selectedOptKey = needSelect ? null : _buildReviewerOptKey();
  window._preSelectedOptKey = _selectedOptKey || null;
  _setOrdererDisabled(false);
  console.log('[옵션] ★ distinct 옵션 피커 렌더:', colNames, needSelect ? '(선택 필요)' : '(자동확정: ' + _selectedOptKey + ')');
  return true;
}

/** ★ distinct 옵션 카드 선택 핸들러 (window 바인딩) */
window._onPickerDistinctSelect = function(colName, value, btnEl) {
  if (!_reviewerSelectedOptions) _reviewerSelectedOptions = {};
  // 같은 컬럼 카드 스타일 초기화 후 선택 카드만 강조
  const tabsEl = document.getElementById('of_option_tabs');
  if (tabsEl) {
    tabsEl.querySelectorAll('button[data-distcol]').forEach(b => {
      if (b.getAttribute('data-distcol') !== colName) return;
      b.style.border = '1.5px solid #DCE0E8';
      b.style.background = '#fff';
      b.style.color = '#374151';
    });
  }
  btnEl.style.border = '1.5px solid #3182f6';
  btnEl.style.background = '#f2f7ff';
  btnEl.style.color = '#1b64da';

  _reviewerSelectedOptions[colName] = value;
  const allChosen = Object.values(_reviewerSelectedOptions).every(v => v);
  _selectedOptKey = allChosen ? _buildReviewerOptKey() : null;
  window._preSelectedOptKey = _selectedOptKey || null;
  console.log('[옵션] 피커 선택:', colName, '→', value, '| key:', _selectedOptKey);
};

/** ── 옵션 먼저 선택 UI ──
 *  _inaedNames 중 options[] 값이 존재하는 고유 옵션 목록을 추출하여
 *  옵션 버튼으로 표시한다. 옵션이 1개 이하이면 피커를 숨긴다.
 */
function _renderOptionPicker() {
  // ★ 061 참여형 옵션 잠금: campaign.html에서 고른 옵션이 오면 시트 피커 대신 잠금표시(피커 무시)
  //   배치는 명의별 옵션을 한꺼번에 잠금표시한다(옵션 없는 배치 공고는 아래 일반 피커로 진행).
  if (_BATCH && _lockEmbedOptionBatch()) return;
  if (!_BATCH && _EMBED_CTX && _EMBED_CTX.optionKey) { _lockEmbedOption(); return; }
  const pickerWrap = document.getElementById("of_option_picker_wrap");
  const tabsEl     = document.getElementById("of_option_tabs");
  if (!pickerWrap || !tabsEl) return;

  // ★ reviewer-options distinctValues가 있으면 이를 단일 옵션 선택 블록으로 사용한다.
  //   (이름 미배정 양식: 시트 옵션 컬럼의 실제 고유값으로 선택 → 선택한 옵션 행에 정확히 누적)
  if (_reviewerDistinctValues && Object.keys(_reviewerDistinctValues).length > 0) {
    if (_renderPickerFromDistinct(pickerWrap, tabsEl)) return;
  }
  // 인애드명단 기반 경로에서는 distinct 선택값을 쓰지 않는다.
  _reviewerSelectedOptions = null;

  // 각 항목의 options[0] (첫 번째 옵션 컬럼 값)으로 고유 옵션 키 추출
  // 옵션 헤더가 없거나 options 배열이 모두 빈 경우 피커 숨김
  const hasOptions = _optionHeaders.length > 0 &&
    _inaedNames.some(item => (item.options || []).some(v => v && v.trim()));

  if (!hasOptions) {
    pickerWrap.style.display = "none";
    // preSelected가 없을 때만 초기화
    if (!window._preSelectedOptKey) _selectedOptKey = null;
    _setOrdererDisabled(false);
    return;
  }

  // 옵션 컬럼별로 고유 값 수집
  // key  : "블랙|유선|체리축" (파이프 구분 — 매칭용)
  // label: "블랙 | 유선 | 체리축" (표시용)
  // cols : [{header,value},...] (배지 표시용)
  const optMap = new Map(); // key -> { label, cols, count }
  _inaedNames.forEach(item => {
    const opts = item.options || [];
    const entries = _optionHeaders.length > 0
      ? opts.map((v, i) => ({ header: _optionHeaders[i] || ("옵션"+(i+1)), value: (v||"").trim() })).filter(e => e.value)
      : opts.map((v,i) => ({ header: "옵션"+(i+1), value: (v||"").trim() })).filter(e => e.value);
    const key = entries.map(e => e.value).join("|");
    if (!key) return;
    if (!optMap.has(key)) {
      const label = entries.map(e => e.value).join(" | ");
      optMap.set(key, { label, cols: entries, count: 0 });
    }
    optMap.get(key).count++;
  });

  // 옵션이 1가지뿐이면 자동 선택 + 확정 표시 (선택 UI 대신 확인 배지)
  if (optMap.size <= 1) {
    if (optMap.size === 1) {
      _selectedOptKey = [...optMap.keys()][0];
      const { label, cols } = [...optMap.values()][0];
      // ★ 옵션 확정 표시: 사용자가 어떤 옵션인지 확인 가능하도록
      pickerWrap.style.display = "";
      tabsEl.innerHTML = "";
      const infoDiv = document.createElement("div");
      infoDiv.style.cssText = "padding:10px 14px;border:1.5px solid #6fa6f5;border-radius:10px;background:#e8f1fe;display:flex;align-items:center;gap:8px;flex-wrap:wrap";
      const icon = document.createElement("i");
      icon.className = "fas fa-check-circle";
      icon.style.cssText = "color:#3182f6;font-size:1.1rem";
      infoDiv.appendChild(icon);
      cols.forEach(({ header, value }) => {
        const badge = document.createElement("span");
        badge.style.cssText = "display:inline-flex;align-items:center;gap:4px;padding:3px 10px;border-radius:6px;background:#fff;border:1px solid #a6c8fb;font-size:.82rem";
        badge.innerHTML = '<span style="color:#6B7280;font-weight:500">' + _safeText(header) + '</span><span style="color:#1F2937;font-weight:700">' + _safeText(value) + '</span>';
        infoDiv.appendChild(badge);
      });
      tabsEl.appendChild(infoDiv);
    } else {
      pickerWrap.style.display = "none";
      if (!window._preSelectedOptKey) _selectedOptKey = null;
    }
    _setOrdererDisabled(false);
    return;
  }

  // 옵션이 2가지 이상 → 피커 표시 (createElement 방식으로 안전하게 렌더링)
  pickerWrap.style.display = "";
  // _selectedOptKey 초기화: preSelected 없으면 null (첫 렌더 후 첫 번째 버튼 자동선택)
  if (!window._preSelectedOptKey) {
    _selectedOptKey = null;
    // 주문자는 활성화 유지 (이전 화면 없으므로 막을 필요 없음)
    _setOrdererDisabled(false);
  }

  tabsEl.innerHTML = "";  // 기존 버튼 초기화
  let idx = 1;
  optMap.forEach(({ label, cols, count }, key) => {
    const btn = document.createElement("button");
    btn.className = "of-opt-tab";
    btn.type = "button";
    btn.dataset.optkey = key;

    // 번호
    const numSpan = document.createElement("span");
    numSpan.className = "of-opt-tab-num";
    numSpan.textContent = idx;
    btn.appendChild(numSpan);

    // 옵션명 (배지 or 텍스트)
    const nameSpan = document.createElement("span");
    nameSpan.className = "of-opt-tab-name";
    nameSpan.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;gap:2px";
    if (cols.length > 1) {
      cols.forEach(e => {
        const badge = document.createElement("span");
        badge.className = "opt-sel-badge";
        badge.style.cssText = "margin:1px 2px";
        badge.innerHTML =
          '<span class="opt-sel-badge-hd">' + _safeText(e.header) + '</span>' +
          '<span class="opt-sel-badge-val">' + _safeText(e.value)  + '</span>';
        nameSpan.appendChild(badge);
      });
    } else {
      const txt = document.createElement("span");
      txt.style.cssText = "font-size:.85rem;font-weight:600;color:#1F2937";
      txt.textContent = label;
      nameSpan.appendChild(txt);
    }
    btn.appendChild(nameSpan);

    // 인원수
    const cntSpan = document.createElement("span");
    cntSpan.className = "of-opt-tab-count";
    cntSpan.textContent = count + "명";
    btn.appendChild(cntSpan);

    // 클릭 이벤트 — 클로저로 key 캡처
    btn.addEventListener("click", (function(k){ return function(){ selectOptionKey(k); }; })(key));

    tabsEl.appendChild(btn);
    idx++;
  });

  // 선택할 키 결정: preSelected가 있으면 그 키, 없으면 첫 번째 옵션 자동 선택
  const allBtns = tabsEl.querySelectorAll(".of-opt-tab");
  const targetKey = window._preSelectedOptKey || (allBtns.length > 0 ? allBtns[0].dataset.optkey : null);
  if (targetKey) {
    let matched = false;
    allBtns.forEach(btn => {
      if (btn.dataset.optkey === targetKey) { btn.classList.add("selected"); matched = true; }
      else btn.classList.remove("selected");
    });
    if (!matched && allBtns.length > 0) allBtns[0].classList.add("selected");
    _selectedOptKey = targetKey;
    window._preSelectedOptKey = targetKey;
    _setOrdererDisabled(false);
  }
}

/** 옵션 선택 처리 (구매양식 내 피커 버튼 클릭) */
function selectOptionKey(key) {
  _selectedOptKey = key;
  window._preSelectedOptKey = key; // 동기화

  // 버튼 UI 업데이트
  const tabs = document.querySelectorAll("#of_option_tabs .of-opt-tab");
  tabs.forEach(btn => {
    btn.classList.toggle("selected", btn.dataset.optkey === key);
  });

  // 주문자 입력 활성화
  _setOrdererDisabled(false);

  // 주문자 input 초기화 및 포커스
  const input = document.getElementById("of_orderer");
  if (input) {
    input.value = "";
    setTimeout(() => input.focus(), 50);
  }
  // 옵션 표시 영역 초기화
  const optWrap = document.getElementById("of_options_wrap");
  if (optWrap) optWrap.style.display = "none";

  // 드롭다운 바로 열기
  const candidates = _filterInaed("");
  _renderAcList(candidates, "");
}

/* ★★ 주문자 칸 노출 판정 — 인애드명단 후보가 있을 때만 보여준다 (사용자 확정 2026-08-24)
   ────────────────────────────────────────────────────────────────────────
   그 명단이 있는 탭에서는 "명단에서 내 이름 고르기"가 **행 배정·옵션 잠금의 진입점**이다
   (서버 `buildCandidateRows` 가 인애드 열 값 == 제출 주문자인 행을 우선 배정한다).
   후보가 0건이면(무시트 작업표 = 현 운영 대부분) 칸을 감추고 서버가 로그인 이름으로 채운다.
   ★ 판정은 이 함수 하나 — 화면·검증이 같은 값을 본다(따로 세면 "안 보이는데 필수"가 된다). */
function _ordererPickerOn() {
  return !!document.getElementById("ofOrderCardsWrap")?.classList.contains("of-orderer-on");
}
function _applyOrdererPicker() {
  const wrap = document.getElementById("ofOrderCardsWrap");
  if (!wrap) return;
  wrap.classList.toggle("of-orderer-on", (_inaedNames || []).length > 0);
}

/** 주문자 입력란 비활성/활성 토글 */
function _setOrdererDisabled(disabled) {
  const wrap = document.querySelector(".of-autocomplete-wrap");
  const input = document.getElementById("of_orderer");
  if (wrap) wrap.classList.toggle("of-orderer-disabled", disabled);
  if (input) {
    input.disabled = disabled;
    input.placeholder = disabled ? "위에서 옵션을 먼저 선택해주세요" : "자신외 선택금지, 없으면 직접입력";
  }
}

/** 옵션 배열 → 파이프 키 변환 ("블랙|유선|체리축") */
function _optionsToKey(options) {
  return (options || []).map(v => (v || "").trim()).filter(Boolean).join("|");
}

/** 입력값에 맞는 후보 필터링 (옵션 선택 시 해당 옵션 항목만) */
function _filterInaed(query) {
  let pool = _inaedNames;

  // 선택된 옵션 키가 있으면 해당 옵션 항목만 필터 (파이프 키 기준)
  if (_selectedOptKey !== null) {
    pool = _inaedNames.filter(item => _optionsToKey(item.options) === _selectedOptKey);
  }

  if (!query) return pool.slice(0, 30);
  const q = query.toLowerCase();
  return pool.filter(item => {
    const n = typeof item === "string" ? item : (item.name || "");
    return n.toLowerCase().includes(q);
  }).slice(0, 30);
}

/** 이름 안에서 검색어 부분을 <b> 태그로 강조 */
function _highlightMatch(text, query) {
  if (!query) return escHtml(text);
  const idx = text.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) return escHtml(text);
  return escHtml(text.slice(0, idx))
    + `<span class="of-ac-highlight">${escHtml(text.slice(idx, idx + query.length))}</span>`
    + escHtml(text.slice(idx + query.length));
}

/** 드롭다운 렌더링 */
function _renderAcList(items, query) {
  const listEl = document.getElementById("of_orderer_list");
  if (!listEl) return;
  if (!items.length) {
    listEl.innerHTML = `<div class="of-ac-empty">일치하는 이름이 없습니다</div>`;
  } else {
    listEl.innerHTML = items.map((item, i) => {
      // item 은 { name, date, options } 또는 구버전 문자열 호환
      const name = typeof item === "string" ? item : (item.name || "");
      const date = typeof item === "string" ? "" : (item.date || "");
      const opts = typeof item === "string" ? [] : (item.options || []);
      const nameHtml = _highlightMatch(name, query);
      const dateHtml = date
        ? `<span class="ac-date">${escHtml(date)}</span>`
        : "";
      // 옵션이 없거나 이미 옵션 선택 완료 시 배지 숨김
      const optKey = _optionsToKey(opts);
      // 드롭다운 배지: 옵션 미선택 시 표시 (다중옵션이면 배지 열별로 분리)
      const optBadge = (_selectedOptKey === null && optKey)
        ? `<span class="ac-opt-badge" title="${escHtml(optKey)}">${escHtml(optKey)}</span>`
        : "";
      return `<div class="of-ac-item" data-idx="${i}" data-name="${escHtml(name)}" onmousedown="selectAcItem('${escHtml(name)}')">`
        + dateHtml
        + `<i class="fas fa-user ac-icon"></i>`
        + `<span>${nameHtml}</span>`
        + optBadge
        + `</div>`;
    }).join("");
  }
  _acActiveIdx = -1;
  listEl.classList.add("open");
}

/** 드롭다운 닫기 */
function _closeAcList() {
  const listEl = document.getElementById("of_orderer_list");
  if (listEl) listEl.classList.remove("open");
  _acActiveIdx = -1;
}

/** 자동완성 항목 선택 */
function selectAcItem(name) {
  const input = document.getElementById("of_orderer");
  if (input) {
    input.value = name;
    input.dispatchEvent(new Event("input"));
  }
  _closeAcList();

  // ── 선택된 이름에 매핑되는 옵션 표시 (파이프 키 기준)
  let pool = _inaedNames;
  if (_selectedOptKey !== null) {
    pool = _inaedNames.filter(item => _optionsToKey(item.options) === _selectedOptKey);
  }
  const matched = pool.find(item => {
    const n = typeof item === "string" ? item : (item.name || "");
    return n === name;
  });
  _showSelectedOptions(matched ? (matched.options || []) : []);

  // 다음 필드(아이디)로 포커스 이동
  const next = document.getElementById("of_userId");
  if (next) next.focus();
}

/** oninput 핸들러 */
function onOrdererInput(el) {
  const q = el.value.trim();
  if (_inaedNames.length === 0) {
    // 아직 목록 로딩 전이면 드롭다운 숨김
    _closeAcList();
    return;
  }
  // ★ 빈 값이면 전체 목록 표시 (키보드 올라온 후이므로 OK)
  const candidates = _filterInaed(q);
  if (candidates.length > 0 || q) {
    _renderAcList(candidates, q);
  } else {
    _closeAcList();
  }
}

/** onfocus 핸들러 — 모바일 키보드 우선 (드롭다운은 입력 시에만 표시) */
function onOrdererFocus() {
  if (_acBlurTimer) { clearTimeout(_acBlurTimer); _acBlurTimer = null; }
  // ★ 모바일 키보드가 먼저 올라오도록 포커스 시에는 드롭다운 열지 않음
  // 이미 값이 있을 때만 필터링된 목록 표시
  const q = (document.getElementById("of_orderer")?.value || "").trim();
  if (q.length > 0) {
    const candidates = _filterInaed(q);
    if (candidates.length > 0) _renderAcList(candidates, q);
  }
}

/** onblur 핸들러 — 클릭 이벤트보다 늦게 닫히도록 딜레이 */
function onOrdererBlur() {
  _acBlurTimer = setTimeout(() => { _closeAcList(); }, 200);
}

/** onkeydown 핸들러 (화살표 키 / Enter / Escape) */
function onOrdererKeydown(e) {
  const listEl = document.getElementById("of_orderer_list");
  if (!listEl || !listEl.classList.contains("open")) return;
  const items = listEl.querySelectorAll(".of-ac-item");
  if (!items.length) return;

  if (e.key === "ArrowDown") {
    e.preventDefault();
    _acActiveIdx = Math.min(_acActiveIdx + 1, items.length - 1);
    _updateAcActive(items);
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    _acActiveIdx = Math.max(_acActiveIdx - 1, 0);
    _updateAcActive(items);
  } else if (e.key === "Enter") {
    if (_acActiveIdx >= 0 && items[_acActiveIdx]) {
      e.preventDefault();
      selectAcItem(items[_acActiveIdx].dataset.name);
    }
  } else if (e.key === "Escape") {
    _closeAcList();
  }
}

function _updateAcActive(items) {
  items.forEach((el, i) => el.classList.toggle("active", i === _acActiveIdx));
  if (_acActiveIdx >= 0) items[_acActiveIdx].scrollIntoView({ block: "nearest" });
}

/* ══════════════════════════════════════════════════════════
   은행 자동완성 로직
══════════════════════════════════════════════════════════ */

const BANK_LIST = [
  "국민","기업","신한","우리","KEB하나","농협",
  "케이뱅크","카카오뱅크","토스뱅크","새마을금고",
  "SC제일","우체국","신협","수협","대구아이엠뱅크",
  "부산","광주","전북","경남","저축은행","한국씨티","산업"
];

let _bankActiveIdx = -1;
let _bankBlurTimer = null;

function _closeBankList() {
  const el = document.getElementById("of_bank_list");
  if (el) { el.innerHTML = ""; el.classList.remove("open"); }
  _bankActiveIdx = -1;
}

function _renderBankList(items) {
  const listEl = document.getElementById("of_bank_list");
  if (!listEl) return;
  if (!items.length) { _closeBankList(); return; }
  const q = (document.getElementById("of_bank")?.value || "").trim();
  listEl.innerHTML = items.map((name, i) =>
    `<div class="of-ac-item" role="option" data-name="${escHtml(name)}"
      onmousedown="selectBankItem('${escHtml(name)}')">${_highlightMatch(name, q)}</div>`
  ).join("");
  listEl.classList.add("open");
  _bankActiveIdx = -1;
}

function onBankInput(input) {
  clearTimeout(_bankBlurTimer);
  const q = input.value.trim();
  if (!q) { _renderBankList(BANK_LIST); return; }
  const filtered = BANK_LIST.filter(b => b.includes(q));
  _renderBankList(filtered);
}

function onBankFocus() {
  clearTimeout(_bankBlurTimer);
  const q = (document.getElementById("of_bank")?.value || "").trim();
  const filtered = q ? BANK_LIST.filter(b => b.includes(q)) : BANK_LIST;
  _renderBankList(filtered);
}

function onBankBlur() {
  _bankBlurTimer = setTimeout(() => { _closeBankList(); }, 200);
}

function onBankKeydown(e) {
  const listEl = document.getElementById("of_bank_list");
  if (!listEl || !listEl.classList.contains("open")) return;
  const items = listEl.querySelectorAll(".of-ac-item");
  if (!items.length) return;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    _bankActiveIdx = Math.min(_bankActiveIdx + 1, items.length - 1);
    items.forEach((el, i) => el.classList.toggle("active", i === _bankActiveIdx));
    if (_bankActiveIdx >= 0) items[_bankActiveIdx].scrollIntoView({ block: "nearest" });
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    _bankActiveIdx = Math.max(_bankActiveIdx - 1, 0);
    items.forEach((el, i) => el.classList.toggle("active", i === _bankActiveIdx));
    if (_bankActiveIdx >= 0) items[_bankActiveIdx].scrollIntoView({ block: "nearest" });
  } else if (e.key === "Enter") {
    if (_bankActiveIdx >= 0 && items[_bankActiveIdx]) {
      e.preventDefault();
      selectBankItem(items[_bankActiveIdx].dataset.name);
    }
  } else if (e.key === "Escape") {
    _closeBankList();
  }
}

function selectBankItem(name) {
  const input = document.getElementById("of_bank");
  if (input) { input.value = name; input.focus(); }
  _closeBankList();
}


/* ══════════════════════════════════════════════════════
   네이버+쿠팡 동시작업 모드 (nc=1)
   ══════════════════════════════════════════════════════ */

/** nc 모드 초기화: 네이버(1번) + 쿠팡(2번) 카드 2장 고정 생성 */
function _initNcMode() {
  window._ncVerifyPassed = false;
  window._ncAddrToastShown = false;

  // 1번 카드: 네이버 (일반 카드와 동일하나 라벨 변경)
  const cid0 = _newCardId();
  _orderCardIds.push(cid0);
  _cardAiState[cid0] = { abortCtrl:null, countdownId:null, lastBase64:"", lastMime:"", extracted:null };
  const wrap = document.getElementById("ofOrderCardsWrap");
  const t0 = document.createElement("div");
  t0.innerHTML = _buildOrderCardHtml(cid0, 0, "naver");
  wrap.appendChild(t0.firstElementChild);

  // 2번 카드: 쿠팡 전용
  const cid1 = _newCardId();
  _orderCardIds.push(cid1);
  _cardAiState[cid1] = { abortCtrl:null, countdownId:null, lastBase64:"", lastMime:"", extracted:null };
  const t1 = document.createElement("div");
  t1.innerHTML = _buildCoupangCardHtml(cid1);
  wrap.appendChild(t1.firstElementChild);

  // 제목에 (네이버+쿠팡) 표기
  const titleEl = document.getElementById("orderFormTitle");
  if (titleEl) { const base = titleEl.textContent.replace(/\s*\(다건\)$/,""); titleEl.textContent = base + " (네이버+쿠팡)"; }
  document.title = document.title.replace(/\s*\(다건\)$/,"") + " (네이버+쿠팡)";

  // 쿠팡 카드가 뷰포트에 들어올 때 1회 토스트 표시 (IntersectionObserver)
  setTimeout(() => {
    const coupangCard = document.getElementById(cid1);
    if (coupangCard && 'IntersectionObserver' in window && !window._ncAddrToastShown) {
      const obs = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
          if (entry.isIntersecting && !window._ncAddrToastShown) {
            window._ncAddrToastShown = true;
            showToast("📦 쿠팡 주문 시 네이버와 동일한 배송주소를 사용해주세요!", "warning", 5000);
            obs.disconnect();
          }
        });
      }, { threshold: 0.3 });
      obs.observe(coupangCard);
    }
  }, 500);
}

/** 쿠팡 전용 카드 HTML 생성 */
function _buildCoupangCardHtml(cid) {
  return `
  <div class="of-order-card card-coupang nc-card-coupang" id="${cid}">
    <div class="ofc-header">
      <span class="ofc-badge badge-coupang">
        <i class="fas fa-shopping-cart" style="font-size:.68rem"></i>
        <span class="ofc-badge-num">📦 쿠팡 주문</span>
      </span>
    </div>

    <!-- 배송지 통일 안내 (쿠팡 카드 상단 고정) -->
    <div class="nc-addr-notice">
      <i class="fas fa-map-marker-alt" style="margin-right:5px;color:#EF4444"></i>
      <b>배송지 통일 필수!</b> 쿠팡 주문 시 <u>네이버와 동일한 배송주소</u>로 주문해 주세요.
    </div>

    <!-- AI 캡처 추출 섹션 -->
    <div class="ofc-ai-section">
      <div class="ofc-ai-section-title">쿠팡 구매캡처 <span class="of-req">필수</span></div>
      <div class="of-img-zone" id="${cid}_imgZone"
           ondragover="event.preventDefault();this.classList.add('drag-over')"
           ondragleave="this.classList.remove('drag-over')"
           ondrop="onCardImgDrop(event,'${cid}')">
        <input type="file" accept="image/*" multiple id="${cid}_imgInput" onchange="onCardImgSelected(this,'${cid}')">
        <span class="oiz-icon">📷</span>
        <div class="oiz-title" style="font-size:.82rem">주문완료 화면을 캡처해 올려주세요</div>
        <div class="oiz-sub">구매 확인·리뷰비 정산의 <b>증빙 자료</b>입니다 · 동일인 자동 검증</div>
        <div class="oiz-sub" style="margin-top:3px;color:#3182f6">💡 올리시면 주문번호·결제금액이 자동 입력됩니다</div>
        <div class="oiz-sub" style="margin-top:3px">📷 한 화면에 다 안 담기면 <b>두 장을 한 번에</b> 골라 주세요(최대 2장 · 배송메세지까지)</div>
      </div>
      <div class="of-img-preview" id="${cid}_imgPreview" style="display:none;align-items:center;gap:10px;margin-bottom:8px">
        <div style="position:relative;flex-shrink:0">
          <img id="${cid}_imgThumb" src="" alt="쿠팡캡처" style="width:72px;height:72px;object-fit:cover;border-radius:8px;border:1.5px solid #FEE2E2">
          <button class="oip-remove" onclick="removeCardImg('${cid}')" title="이미지 제거"><i class="fas fa-times"></i></button>
        </div>
        <span id="${cid}_imgLabel" style="font-size:.75rem;color:#6B7280">이미지 첨부됨</span>
      </div>
      <!-- ★ 결정 288: 구매캡처 2장째(선택) — 아이폰 등은 구매내역이 한 화면에 다 안 담긴다(배송메세지 잘림).
           사진 칸에서 두 장을 한 번에 고르면 둘째 장이 여기 보인다(별도 추가 버튼 없음 · 사용자 요청 2026-10-16). -->
      <!-- ★ 결정 300: 필수 배송메세지가 확인되지 않아 막힌 주문 칸에만 보인다(평소엔 숨김 · 결정 288 의 "두 장 한 번에" 그대로). -->
      <div id="${cid}_img2Add" style="display:none;flex-direction:column;gap:8px;margin:0 0 8px;padding:10px 12px;border:1.5px solid #FCA5A5;border-radius:10px;background:#FEF2F2">
        <div style="font-size:.78rem;line-height:1.5;color:#991B1B">배송메세지가 확인되지 않았어요. 배송지와 배송메세지가 보이는 화면을 찍어 두 번째 사진으로 추가해 주세요.</div>
        <label style="display:inline-flex;align-items:center;justify-content:center;gap:6px;align-self:flex-start;padding:8px 14px;border-radius:8px;background:#DC2626;color:#fff;font-size:.8rem;font-weight:600;cursor:pointer">
          <i class="fas fa-plus"></i> 배송메세지 사진 추가
          <input type="file" accept="image/*" style="display:none" onchange="onCardImg2AddSelected(this,'${cid}')">
        </label>
      </div>
      <div class="of-img2" id="${cid}_img2Box" style="display:none;margin:-2px 0 8px">
        <div class="of-img-preview" id="${cid}_img2Preview" style="display:none;align-items:center;gap:10px">
          <div style="position:relative;flex-shrink:0">
            <img id="${cid}_img2Thumb" src="" alt="구매캡처 2장째" style="width:72px;height:72px;object-fit:cover;border-radius:8px;border:1.5px solid #FEE2E2">
            <button class="oip-remove" onclick="removeCardImg2('${cid}')" title="2장째 제거"><i class="fas fa-times"></i></button>
          </div>
          <span id="${cid}_img2Label" style="font-size:.75rem;color:#6B7280">2장째 첨부됨</span>
        </div>
      </div>
      <div class="ofc-ai-loading" id="${cid}_aiLoading">
        <i class="fas fa-circle-notch fa-spin" style="flex-shrink:0"></i>
        <div style="flex:1;min-width:0">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
            <span>AI가 쿠팡 주문 정보를 분석하고 있습니다…</span>
            <span id="${cid}_aiCountdown" style="font-size:.9rem;font-weight:800;color:#3182f6;flex-shrink:0;min-width:18px;text-align:right"></span>
          </div>
          <div style="margin-top:5px;background:#cce0fb;border-radius:99px;height:3px;overflow:hidden">
            <div id="${cid}_aiBar" style="height:100%;background:#3182f6;width:100%;transition:width 1s linear;border-radius:99px"></div>
          </div>
        </div>
      </div>
      <div class="ofc-ai-result" id="${cid}_aiResult">
        <div class="of-ai-result-title"><i class="fas fa-magic"></i> AI 추출 결과 — 확인 후 적용하세요</div>
        <div class="of-ai-field"><span class="aif-label">주문번호</span><span class="aif-val" id="${cid}_aiOrder">-</span></div>
        <div class="of-ai-field"><span class="aif-label">수취인</span><span class="aif-val" id="${cid}_aiRecipient">-</span></div>
        <div class="of-ai-field"><span class="aif-label">전화번호</span><span class="aif-val" id="${cid}_aiPhone">-</span></div>
        <div class="of-ai-field"><span class="aif-label">주소</span><span class="aif-val" id="${cid}_aiAddress">-</span></div>
        <div class="of-ai-field"><span class="aif-label">결제금액</span><span class="aif-val" id="${cid}_aiPrice">-</span></div>
        <!-- ★ 별표 경고 배너 (쿠팡 캡처 등 *가 탐지될 때 표시) -->
        <div id="${cid}_asteriskWarn" style="display:none;margin:8px 0 6px;padding:9px 11px;background:#FEF2F2;border:1.5px solid #FCA5A5;border-radius:8px;font-size:.76rem;color:#991B1B;line-height:1.6">
          <i class="fas fa-exclamation-triangle" style="margin-right:5px;color:#EF4444"></i>
          <b>가려진(*) 글자를 실제 정보로 채워 주세요</b>
        </div>
        <button class="of-ai-apply-btn" id="${cid}_aiApplyBtn" onclick="applyCardAiResult('${cid}')">
          <i class="fas fa-check-circle"></i> 위 정보를 입력칸에 적용하기
        </button>
      </div>
      <div class="ofc-ai-error" id="${cid}_aiError">
        <div style="display:flex;align-items:flex-start;gap:5px;margin-bottom:5px">
          <i class="fas fa-exclamation-circle" style="margin-top:1px;flex-shrink:0;color:#DC2626"></i>
          <span id="${cid}_aiErrorMsg"></span>
        </div>
        <button id="${cid}_aiRetryBtn" onclick="_retryCardAi('${cid}')" style="display:none;padding:4px 12px;background:#DC2626;color:#fff;border:none;border-radius:6px;font-size:.74rem;font-weight:700;cursor:pointer;width:100%">
          <i class="fas fa-redo" style="margin-right:3px"></i>다시 분석하기
        </button>
      </div>
    </div>

    <!-- 동일인 검증 결과 (AI 검증 후 표시) -->
    <div id="${cid}_ncVerify" class="nc-verify-box" style="display:none"></div>

    <!-- 쿠팡 전용 입력 필드 (3개만) -->
    <div style="font-size:.68rem;font-weight:700;color:var(--t3);margin-bottom:10px;letter-spacing:.04em">✏️ 쿠팡 주문 정보를 입력해주세요 <span style="color:#EF4444">(3개 필드)</span></div>

    <!-- 쿠팡 주문번호 -->
    <div class="of-field">
      <label class="of-label of-label-required" for="${cid}_orderNumber">쿠팡 주문번호</label>
      <input id="${cid}_orderNumber" class="of-input" type="text" placeholder="캡처 분석 후 자동기입" oninput="_ofClearError('${cid}_orderNumber')">
    </div>
    <div class="of-error-msg" id="${cid}_orderNumber_err"><i class="fas fa-exclamation-circle"></i> 쿠팡 주문번호는 필수 입력 항목입니다.</div>

    <!-- 쿠팡 아이디 -->
    <div class="of-field">
      <label class="of-label of-label-required" for="${cid}_userId">쿠팡 아이디</label>
      <input id="${cid}_userId" class="of-input" type="text" placeholder="쿠팡 로그인 아이디" oninput="_ofClearError('${cid}_userId')">
    </div>
    <div class="of-error-msg" id="${cid}_userId_err"><i class="fas fa-exclamation-circle"></i> 쿠팡 아이디는 필수 입력 항목입니다.</div>

    <!-- 쿠팡 결제금액 -->
    <div class="of-field">
      <label class="of-label of-label-required" for="${cid}_price">쿠팡 결제금액</label>
      <input id="${cid}_price" class="of-input" type="text" placeholder="쿠팡 결제금액 (예: 47,000)"
        oninput="formatPriceInput(this);this.classList.remove('ai-filled');this.dataset.userEdited='1';_ofClearError('${cid}_price')" inputmode="numeric">
    </div>
    <div class="of-error-msg" id="${cid}_price_err"><i class="fas fa-exclamation-circle"></i> 쿠팡 결제금액은 필수 입력 항목입니다.</div>

    <!-- 동일인 검증 실패 시 수동 확인 체크박스 -->
    <div id="${cid}_manualCheck" class="nc-manual-check" style="display:none">
      <label style="display:flex;align-items:flex-start;gap:8px;cursor:pointer">
        <input type="checkbox" id="${cid}_manualChk" onchange="_onManualCheckChange('${cid}')" style="margin-top:2px;flex-shrink:0">
        <span style="font-size:.82rem;line-height:1.5">
          <b>🔍 수동 확인 완료:</b> 네이버와 쿠팡 배송지가 동일함을 직접 확인했습니다.<br>
          <span style="color:#6B7280;font-size:.76rem">(체크 후 제출 가능)</span>
        </span>
      </label>
    </div>

    <div style="font-size:.7rem;color:var(--t3);padding:6px 8px;background:var(--bg);border-radius:6px;border:1px solid var(--border);margin-top:8px">
      <i class="fas fa-info-circle" style="color:#6B7280;margin-right:3px"></i>날짜·주문자·은행·예금주는 네이버 정보를 기준으로 자동 입력됩니다.
    </div>
  </div>`;
}

/** 네이버 카드의 입력값 기준점 반환 (검증에 사용) */
function _getNaverFields() {
  const cid0 = _orderCardIds[0];
  if (!cid0) return {};
  const gv = id => (document.getElementById(id)?.value || "").trim();
  return {
    recipient: gv(cid0 + "_recipient"),
    phone:     gv(cid0 + "_phone"),
    address:   gv(cid0 + "_address")
  };
}

/** 쿠팡 캡처 업로드 시 AI 검증 결과 처리 */
async function _ncVerifyIdentity(cid, extracted) {
  const naver = _getNaverFields();
  const verifyEl = document.getElementById(cid + "_ncVerify");
  const manualEl = document.getElementById(cid + "_manualCheck");
  if (!verifyEl) return;

  // 네이버 정보가 없으면 검증 불가
  if (!naver.recipient && !naver.phone && !naver.address) {
    verifyEl.className = "nc-verify-box nc-verify-warn";
    verifyEl.style.display = "";
    verifyEl.innerHTML = `<i class="fas fa-exclamation-triangle"></i> <b>검증 불가:</b> 네이버 카드에 수취인·연락처·주소를 먼저 입력해주세요.`;
    return;
  }

  // 간단한 프론트엔드 비교 먼저 시도 (수취인·전화번호)
  const coupang = extracted;
  let matchCount = 0;
  let matchInfo = [];

  const normalize = s => (s||"").replace(/[\s\-()]/g,"").toLowerCase();

  if (naver.recipient && coupang.recipient && normalize(naver.recipient) === normalize(coupang.recipient)) {
    matchCount++; matchInfo.push("수취인 일치");
  }
  if (naver.phone && coupang.phone && normalize(naver.phone) === normalize(coupang.phone)) {
    matchCount++; matchInfo.push("전화번호 일치");
  }

  // 주소: 부분 일치 검사 (동/호수 핵심 부분)
  if (naver.address && coupang.address) {
    const na = normalize(naver.address);
    const ca = normalize(coupang.address);
    // 30자 이상이면 첫 30자로 비교 (도로명주소 vs 지번주소 차이 허용)
    const naShort = na.slice(0,30), caShort = ca.slice(0,30);
    if (na === ca || naShort === caShort || na.includes(ca.slice(0,20)) || ca.includes(na.slice(0,20))) {
      matchCount++; matchInfo.push("주소 부분일치");
    }
  }

  if (matchCount >= 2) {
    // 검증 통과
    verifyEl.className = "nc-verify-box nc-verify-ok";
    verifyEl.style.display = "";
    verifyEl.innerHTML = `<i class="fas fa-check-circle"></i> <b>동일인 확인 완료</b> (${matchInfo.join(", ")})`;
    if (manualEl) manualEl.style.display = "none";
    window._ncVerifyPassed = true;
  } else if (matchCount === 1) {
    // AI (GAS Gemini) 비교 요청
    verifyEl.className = "nc-verify-box nc-verify-checking";
    verifyEl.style.display = "";
    verifyEl.innerHTML = `<i class="fas fa-circle-notch fa-spin"></i> AI로 주소를 비교하는 중…`;
    await _ncGeminiVerify(cid, naver, coupang);
  } else {
    // 불일치 → 수동 확인 모드
    verifyEl.className = "nc-verify-box nc-verify-fail";
    verifyEl.style.display = "";
    verifyEl.innerHTML = `<i class="fas fa-times-circle"></i> <b>배송지 불일치 감지</b><br><span style="font-size:.78rem">네이버와 쿠팡의 수취인·전화번호가 다릅니다. 아래 체크박스를 확인 후 제출하세요.</span>`;
    if (manualEl) manualEl.style.display = "";
    window._ncVerifyPassed = false;
  }
}

/** GAS Gemini로 주소 비교 */
async function _ncGeminiVerify(cid, naver, coupang) {
  const verifyEl = document.getElementById(cid + "_ncVerify");
  const manualEl = document.getElementById(cid + "_manualCheck");
  const gasUrl = APP_CONFIG.GAS_WEB_APP_URL;
  if (!gasUrl) {
    _ncShowManualCheck(cid, "GAS URL 없음 — 수동 확인 필요"); return;
  }
  try {
    const payload = {
      action: "verifyAddressMatch",
      naverRecipient: naver.recipient, naverPhone: naver.phone, naverAddress: naver.address,
      coupangRecipient: coupang.recipient, coupangPhone: coupang.phone, coupangAddress: coupang.address
    };
    let res = null;
    try { res = await gasPost(payload); } catch(e){ try { res = await gasGet(payload); } catch(e2){} }
    if (res?.ok && res.isSamePerson === true) {
      if (verifyEl) { verifyEl.className="nc-verify-box nc-verify-ok"; verifyEl.innerHTML=`<i class="fas fa-check-circle"></i> <b>AI 주소 비교: 동일인 확인</b> — ${escHtml(res.reason||"")}`; }
      if (manualEl) manualEl.style.display="none";
      window._ncVerifyPassed = true;
    } else if (res?.ok && res.isSamePerson === false) {
      if (verifyEl) { verifyEl.className="nc-verify-box nc-verify-fail"; verifyEl.innerHTML=`<i class="fas fa-times-circle"></i> <b>AI 주소 비교: 불일치</b> — ${escHtml(res.reason||"")}<br><span style="font-size:.78rem">아래 체크박스를 확인 후 제출하세요.</span>`; }
      if (manualEl) manualEl.style.display="";
      window._ncVerifyPassed = false;
    } else {
      // AI 비교 실패 → 수동 확인
      _ncShowManualCheck(cid, "AI 주소 비교 실패 — 수동 확인 필요");
    }
  } catch(err) {
    _ncShowManualCheck(cid, "AI 비교 오류: " + err.message);
  }
}

function _ncShowManualCheck(cid, reason) {
  const verifyEl = document.getElementById(cid + "_ncVerify");
  const manualEl = document.getElementById(cid + "_manualCheck");
  if (verifyEl) { verifyEl.className="nc-verify-box nc-verify-warn"; verifyEl.style.display=""; verifyEl.innerHTML=`<i class="fas fa-exclamation-triangle"></i> ${escHtml(reason)}`; }
  if (manualEl) manualEl.style.display="";
  window._ncVerifyPassed = false;
}

function _onManualCheckChange(cid) {
  const chk = document.getElementById(cid + "_manualChk");
  if (chk?.checked) { window._ncVerifyPassed = true; }
  else { window._ncVerifyPassed = false; }
}

/* ══════════════════════════════════════════════════════
   다건(多件) 구매양식 — 주문카드 관리 시스템
   ══════════════════════════════════════════════════════ */

const MAX_ORDER_CARDS = 5;
// 카드별 AI 상태 저장: { abortCtrl, countdownId, lastBase64, lastMime, extracted }
let _cardAiState = {};
// 현재 카드 목록 (DOM 순서 동기화)
let _orderCardIds = []; // e.g. ["oc_0","oc_1",...]

/** ── 카드 고유 ID 생성 ── */
let _cardSeq = 0;
function _newCardId() { return "oc_" + (_cardSeq++); }

/** ── 카운트 배지 업데이트 ── */
function _updateCardCountBadge() {
  const cnt = _orderCardIds.length;
  const badge = document.getElementById("addCardCountBadge");
  if (badge) badge.textContent = cnt + " / " + MAX_ORDER_CARDS;
  const addBtn = document.getElementById("btnAddOrderCard");
  if (addBtn) addBtn.disabled = (cnt >= MAX_ORDER_CARDS);
  // 다건 표시: 카드 2개 이상이면 제목에 (다건) 표기
  const titleEl = document.getElementById("orderFormTitle");
  if (titleEl) {
    const base = titleEl.textContent.replace(/\s*\(다건\)$/, "");
    titleEl.textContent = cnt > 1 ? base + " (다건)" : base;
  }
}

/** ── 선택된 주문자의 옵션 표시 (읽기 전용) ── */
function _showSelectedOptions(optionValues) {
  const wrap = document.getElementById("of_options_wrap");
  if (!wrap) return;
  const hasOption = _optionHeaders.length > 0 && optionValues.some(v => v && v.trim());
  if (!hasOption) { wrap.style.display = "none"; return; }
  const rows = _optionHeaders.map((header, i) => {
    const val = (optionValues[i] || "").trim();
    if (!header) return "";
    return `<div class="of-option-row">
      <span class="of-option-label">${escHtml(header)}</span>
      <span class="of-option-val">${val ? escHtml(val) : '<span style="color:#9CA3AF">없음</span>'}</span>
    </div>`;
  }).join("");
  document.getElementById("of_options_body").innerHTML = rows;
  wrap.style.display = "";
}

/** ── 주문카드 HTML 생성 (type: undefined=일반, "naver"=네이버+쿠팡 모드의 1번 카드) ── */
function _buildOrderCardHtml(cid, idx, type) {
  const isFirst = (idx === 0);
  const isNaverCard = (type === "naver");
  const badgeClass = isFirst ? (isNaverCard ? "ofc-badge badge-naver" : "ofc-badge") : "ofc-badge badge-extra";
  const cardClass  = isFirst ? (isNaverCard ? "of-order-card card-first card-naver" : "of-order-card card-first") : "of-order-card card-extra";
  const label      = isNaverCard ? "🛒 네이버쇼핑 주문" : (isFirst ? "1번째 주문" : (idx + 1) + "번째 주문");

  // 공유 체크박스는 카드 하단에 직접 삽입

  // 잠김 필드 클래스 (2번째~는 기본 잠금)
  const lockClass = isFirst ? "" : "ofc-same-fields-locked";

  return `
  <div class="${cardClass}" id="${cid}">
    <div class="ofc-header">
      <span class="${badgeClass}">
        <i class="fas fa-shopping-bag" style="font-size:.68rem"></i>
        <span class="ofc-badge-num">${label}</span>
      </span>
      ${isFirst ? "" : `<button class="ofc-remove-btn" onclick="removeOrderCard('${cid}')"><i class="fas fa-times"></i> 삭제</button>`}
    </div>

    <!-- AI 캡처 추출 섹션 — 개편 1단계: 접는 구획 "구매캡처" (칸 아이디·순서는 그대로) -->
    <details class="of-fold" data-fold="photo" open>
    <summary class="of-fold-sum"><span class="of-fold-title">구매캡처 <span class="of-req">필수</span></span></summary>
    <div class="ofc-ai-section">
      <div class="of-img-zone" id="${cid}_imgZone"
           ondragover="event.preventDefault();this.classList.add('drag-over')"
           ondragleave="this.classList.remove('drag-over')"
           ondrop="onCardImgDrop(event,'${cid}')">
        <input type="file" accept="image/*" multiple id="${cid}_imgInput" onchange="onCardImgSelected(this,'${cid}')">
        <span class="oiz-icon">📷</span>
        <div class="oiz-title" style="font-size:.82rem">주문완료 화면을 캡처해 올려주세요</div>
        <div class="oiz-sub">구매 확인·리뷰비 정산의 <b>증빙 자료</b>입니다</div>
        <div class="oiz-sub" style="margin-top:3px;color:#3182f6">💡 올리시면 주문번호·결제금액이 자동 입력됩니다</div>
        <div class="oiz-sub" style="margin-top:3px">📷 한 화면에 다 안 담기면 <b>두 장을 한 번에</b> 골라 주세요(최대 2장 · 배송메세지까지)</div>
      </div>
      <div class="of-img-preview" id="${cid}_imgPreview" style="display:none;align-items:center;gap:10px;margin-bottom:8px">
        <div style="position:relative;flex-shrink:0">
          <img id="${cid}_imgThumb" src="" alt="주문캡처" style="width:72px;height:72px;object-fit:cover;border-radius:8px;border:1.5px solid #cce0fb">
          <button class="oip-remove" onclick="removeCardImg('${cid}')" title="이미지 제거"><i class="fas fa-times"></i></button>
        </div>
        <div class="of-img-info">
          <span id="${cid}_imgLabel" style="font-size:.75rem;color:#6B7280">이미지 첨부됨</span>
          <span class="of-img-actions"><button type="button" class="of-text-btn" onclick="_ofViewCapture('${cid}')">전체 보기</button><button type="button" class="of-text-btn" onclick="_ofChangeCapture('${cid}')">사진 변경</button></span>
        </div>
      </div>
      <!-- ★ 결정 288: 구매캡처 2장째(선택) — 아이폰 등은 구매내역이 한 화면에 다 안 담긴다(배송메세지 잘림).
           사진 칸에서 두 장을 한 번에 고르면 둘째 장이 여기 보인다(별도 추가 버튼 없음 · 사용자 요청 2026-10-16). -->
      <!-- ★ 결정 300: 필수 배송메세지가 확인되지 않아 막힌 주문 칸에만 보인다(평소엔 숨김 · 결정 288 의 "두 장 한 번에" 그대로). -->
      <div id="${cid}_img2Add" style="display:none;flex-direction:column;gap:8px;margin:0 0 8px;padding:10px 12px;border:1.5px solid #FCA5A5;border-radius:10px;background:#FEF2F2">
        <div style="font-size:.78rem;line-height:1.5;color:#991B1B">배송메세지가 확인되지 않았어요. 배송지와 배송메세지가 보이는 화면을 찍어 두 번째 사진으로 추가해 주세요.</div>
        <label style="display:inline-flex;align-items:center;justify-content:center;gap:6px;align-self:flex-start;padding:8px 14px;border-radius:8px;background:#DC2626;color:#fff;font-size:.8rem;font-weight:600;cursor:pointer">
          <i class="fas fa-plus"></i> 배송메세지 사진 추가
          <input type="file" accept="image/*" style="display:none" onchange="onCardImg2AddSelected(this,'${cid}')">
        </label>
      </div>
      <div class="of-img2" id="${cid}_img2Box" style="display:none;margin:-2px 0 8px">
        <div class="of-img-preview" id="${cid}_img2Preview" style="display:none;align-items:center;gap:10px">
          <div style="position:relative;flex-shrink:0">
            <img id="${cid}_img2Thumb" src="" alt="구매캡처 2장째" style="width:72px;height:72px;object-fit:cover;border-radius:8px;border:1.5px solid #cce0fb">
            <button class="oip-remove" onclick="removeCardImg2('${cid}')" title="2장째 제거"><i class="fas fa-times"></i></button>
          </div>
          <span id="${cid}_img2Label" style="font-size:.75rem;color:#6B7280">2장째 첨부됨</span>
        </div>
      </div>
      <div class="ofc-ai-loading" id="${cid}_aiLoading">
        <i class="fas fa-circle-notch fa-spin" style="flex-shrink:0"></i>
        <div style="flex:1;min-width:0">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
            <span>AI가 주문 정보를 분석하고 있습니다…</span>
            <span id="${cid}_aiCountdown" style="font-size:.9rem;font-weight:800;color:#3182f6;flex-shrink:0;min-width:18px;text-align:right"></span>
          </div>
          <div style="margin-top:5px;background:#cce0fb;border-radius:99px;height:3px;overflow:hidden">
            <div id="${cid}_aiBar" style="height:100%;background:#3182f6;width:100%;transition:width 1s linear;border-radius:99px"></div>
          </div>
        </div>
      </div>
      <div class="ofc-ai-result" id="${cid}_aiResult">
        <div class="of-ai-result-title"><i class="fas fa-magic"></i> AI 추출 결과 — 확인 후 적용하세요</div>
        <div class="of-ai-field"><span class="aif-label">주문번호</span><span class="aif-val" id="${cid}_aiOrder">-</span></div>
        <div class="of-ai-field"><span class="aif-label">수취인</span><span class="aif-val" id="${cid}_aiRecipient">-</span></div>
        <div class="of-ai-field"><span class="aif-label">전화번호</span><span class="aif-val" id="${cid}_aiPhone">-</span></div>
        <div class="of-ai-field"><span class="aif-label">주소</span><span class="aif-val" id="${cid}_aiAddress">-</span></div>
        <div class="of-ai-field"><span class="aif-label">결제금액</span><span class="aif-val" id="${cid}_aiPrice">-</span></div>
        <!-- ★ 별표 경고 배너 (쿠팡 캡처 등 *가 탐지될 때 표시) -->
        <div id="${cid}_asteriskWarn" style="display:none;margin:8px 0 6px;padding:9px 11px;background:#FEF2F2;border:1.5px solid #FCA5A5;border-radius:8px;font-size:.76rem;color:#991B1B;line-height:1.6">
          <i class="fas fa-exclamation-triangle" style="margin-right:5px;color:#EF4444"></i>
          <b>가려진(*) 글자를 실제 정보로 채워 주세요</b>
        </div>
        <button class="of-ai-apply-btn" id="${cid}_aiApplyBtn" onclick="applyCardAiResult('${cid}')">
          <i class="fas fa-check-circle"></i> 위 정보를 입력칸에 적용하기
        </button>
      </div>
      <div class="ofc-ai-error" id="${cid}_aiError">
        <div style="display:flex;align-items:flex-start;gap:5px;margin-bottom:5px">
          <i class="fas fa-exclamation-circle" style="margin-top:1px;flex-shrink:0;color:#DC2626"></i>
          <span id="${cid}_aiErrorMsg"></span>
        </div>
        <button id="${cid}_aiRetryBtn" onclick="_retryCardAi('${cid}')" style="display:none;padding:4px 12px;background:#DC2626;color:#fff;border:none;border-radius:6px;font-size:.74rem;font-weight:700;cursor:pointer;width:100%">
          <i class="fas fa-redo" style="margin-right:3px"></i>다시 분석하기
        </button>
      </div>
    </div>
    </details>

    <!-- 개편 1단계: 접는 구획 "주문 정보" — 상품·옵션·수량 → 주문번호 → 주문자 → 쇼핑몰 아이디 → 결제금액 → 아이디 저장 -->
    <details class="of-fold" data-fold="order" open>
    <summary class="of-fold-sum"><span class="of-fold-title">주문 정보</span></summary>

    <!-- ★ 2026-10-02 B안: 구매한 상품(상품 2종 이상인 작업 · 구매양식 링크 화면에서만 _ofpRender 가 채운다) -->
    <div class="ofp" id="${cid}_prodPick" hidden></div>

    <!-- 옵션 선택 (1번 카드에만 표시됨, JS로 동적 처리) -->
    ${isFirst ? `
    <div id="of_option_picker_wrap" style="display:none" class="of-option-picker">
      <div class="of-option-picker-title"><i class="fas fa-list-ul"></i> 본인의 옵션을 선택해주세요</div>
      <div style="font-size:.73rem;color:#6B7280;margin:-2px 0 6px 0">*선택이 되지 않는다면 배정된 옵션이므로 주문한 옵션과 일치하는지 확인후 제출하세요.</div>
      <div id="of_option_tabs" class="of-option-tabs"></div>
    </div>` : ""}
    ${isFirst && _EMBED_CTX && _EMBED_CTX.qty ? `
    <!-- ★ 결정 289 ③-다: 참여할 때 고른 구매수량 — 이 개수·금액대로 사야 한다(다르게 사면 제출 때 묻고, 다른 개수를 샀으면 제출할 수 없다) -->
    <div class="of-option-picker" id="of_qty_note">
      <div class="of-option-picker-title"><i class="fas fa-lock"></i> 참여한 구매수량</div>
      <div style="display:flex;align-items:center;gap:8px;padding:10px 12px;border:1.5px solid #3182f6;border-radius:10px;background:#e8f1fe">
        <b style="flex:1;font-size:.9rem">${_EMBED_CTX.qty}개 구매</b>
        ${_EMBED_CTX.qtyAmt ? `<span style="font-size:.8rem;font-weight:700;color:#1d4ed8">결제금액 ${_EMBED_CTX.qtyAmt.toLocaleString("ko-KR")}원</span>` : ""}
      </div>
      <div style="font-size:.62rem;color:#9CA3AF;margin-top:6px">이 개수대로 구매해 주세요. 개수를 바꾸려면 위 참여 화면의 [개수 바꾸기]를 이용하세요.</div>
    </div>` : ""}

    <!-- 주문번호 -->
    <div class="of-field">
      <label class="of-label" for="${cid}_orderNumber">${isNaverCard ? "네이버 주문번호" : "주문번호"}</label>
      <input id="${cid}_orderNumber" class="of-input" type="text" placeholder="캡처 분석 후 자동기입">
    </div>

    <!-- 주문자 (공유 가능) — ★ 기본은 감춤. 서버가 로그인한 리뷰어 이름으로 채운다.
         인애드명단 후보가 있는 탭에서만 of-orderer-on 클래스로 다시 보인다(CSS).
         ★ 이 주석에 백틱을 쓰지 말 것 — 템플릿 리터럴이 그 자리에서 끊긴다(실측 사고). -->
    ${isFirst ? `<div class="ofc-orderer-note"><i class="fas fa-user-check"></i>
      주문자는 로그인한 <b>본인 이름</b>으로 자동 기록됩니다.</div>` : ""}
    <div id="${cid}_ordererWrap" class="ofc-orderer-wrap ${lockClass}">
      ${isFirst ? `
      <div class="of-field">
        <label class="of-label of-label-required" for="of_orderer">주문자</label>
        <div class="of-autocomplete-wrap">
          <input id="of_orderer" class="of-input" type="text" placeholder="자신외 선택금지, 없으면 직접입력" autocomplete="off"
            oninput="onOrdererInput(this);_ofClearError('of_orderer')" onkeydown="onOrdererKeydown(event)" onfocus="onOrdererFocus()" onblur="onOrdererBlur()">
          <div id="of_orderer_list" class="of-autocomplete-list" role="listbox"></div>
        </div>
      </div>
      <div class="of-error-msg" id="of_orderer_err"><i class="fas fa-exclamation-circle"></i> 주문자는 필수 입력 항목입니다.</div>
      <div id="of_options_wrap" style="display:none;margin-bottom:12px;padding:10px 14px;background:#f2f7ff;border:1.5px solid #cce0fb;border-radius:10px">
        <div style="font-size:.68rem;font-weight:700;color:#3182f6;margin-bottom:8px;letter-spacing:.03em"><i class="fas fa-box-open" style="margin-right:4px"></i>주문 옵션 내역 (변경 불가)</div>
        <div id="of_options_body"></div>
      </div>` : `
      <div class="of-field">
        <label class="of-label of-label-required" for="${cid}_orderer">주문자</label>
        <input id="${cid}_orderer" class="of-input" type="text" placeholder="주문자 이름">
      </div>`}
    </div>

    <!-- 아이디 (필수, 각 건마다 별도) -->
    <div class="of-field">
      <label class="of-label of-label-required" for="${cid}_userId">쇼핑몰 아이디</label>
      <div class="of-field-control">
        <input id="${cid}_userId" class="of-input" type="text" placeholder="쇼핑몰 아이디" oninput="_ofClearError('${cid}_userId')">
        ${_savedOrderInfoMarkup(cid, "userId")}
      </div>
    </div>
    <div class="of-error-msg" id="${cid}_userId_err"><i class="fas fa-exclamation-circle"></i> 아이디는 필수 입력 항목입니다.</div>

    <!-- 결제금액 -->
    <div class="of-field">
      <label class="of-label of-label-required" for="${cid}_price">결제금액 (원)</label>
      <input id="${cid}_price" class="of-input" type="text" placeholder="결제한 금액 (예: 47,000)"
        oninput="formatPriceInput(this);this.classList.remove('ai-filled');this.dataset.userEdited='1';_ofClearError('${cid}_price')" inputmode="numeric">
    </div>

    <!-- 아이디 저장 — 주문 정보 맨 아래 (★ 칸 순서가 바뀌어 _EMBED_FORM_LAYOUT 을 2로 올렸다) -->
    <label class="of-save-id" style="display:flex;align-items:center;gap:6px;margin-top:6px;font-size:.7rem;color:#4B5563;cursor:pointer"><input id="${cid}_saveIdChk" type="checkbox" onchange="_selectShoppingIdSave('${cid}')"> 수정한 아이디를 이 명의에 저장</label>
    </details>

    <!-- 개편 1단계: 접는 구획 "받는 사람·배송지" — 저장된 배송정보(결정 475) → 수취인 → 연락처 → 배송주소 → 현재 참여 명의(두 줄) -->
    <details class="of-fold" data-fold="delivery" open>
    <summary class="of-fold-sum"><span class="of-fold-title">받는 사람·배송지</span></summary>

    <!-- 수취인 -->
    ${_savedDeliveryMarkup(cid)}
    ${_recentOrdersMarkup(cid)}
    <div class="of-field">
      <label class="of-label of-label-required" for="${cid}_recipient">수취인</label>
      <div class="of-field-control">
        <div class="of-input-status-wrap">
          <input id="${cid}_recipient" class="of-input" type="text" placeholder="수취인 이름" oninput="_clearSavedIdentitySelection('${cid}','recipient');_ofClearError('${cid}_recipient');_invalidateIdentityApproval('${cid}')">
        </div>
        ${_savedOrderInfoMarkup(cid, "recipient")}
        <span class="of-mask-note" id="${cid}_recipient_mask" hidden>가려진(*) 글자를 실제 정보로 채워 주세요</span>
      </div>
    </div>
    <!-- 연락처 -->
    <div class="of-field">
      <label class="of-label of-label-required" for="${cid}_phone">연락처</label>
      <div class="of-field-control">
        <div class="of-input-status-wrap">
          <input id="${cid}_phone" class="of-input" type="tel" placeholder="010-0000-0000" oninput="_clearSavedIdentitySelection('${cid}','phone');formatPhoneInput(this);_ofClearError('${cid}_phone');_invalidateIdentityApproval('${cid}')" maxlength="13">
        </div>
        ${_savedOrderInfoMarkup(cid, "phone")}
        <span class="of-mask-note" id="${cid}_phone_mask" hidden>가려진(*) 글자를 실제 정보로 채워 주세요</span>
      </div>
    </div>
    <!-- 배송주소 -->
    <div class="of-field of-field--stack">
      <label class="of-label of-label-required" for="${cid}_address">배송주소</label>
      <div class="of-field-control">
        ${_addressChipMarkup(cid)}
        <div class="of-input-status-wrap">
          <textarea id="${cid}_address" class="of-input of-textarea" rows="1" placeholder="배송받을 주소" oninput="_clearSavedIdentitySelection('${cid}','address');_ofClearError('${cid}_address');_invalidateIdentityApproval('${cid}');_syncAddressTools('${cid}',true)"></textarea>
        </div>
        ${_addressToolsMarkup(cid)}
        <span class="of-mask-note" id="${cid}_address_mask" hidden>가려진(*) 글자를 실제 정보로 채워 주세요</span>
      </div>
    </div>

    <!-- 현재 참여 명의 (두 줄) — 공고에서 열 때만 채워 보인다(직접 링크엔 명의 문맥이 없다). 아이디 두 개는 그대로. -->
    <div class="of-identity-block" id="${cid}_identityBlock">
      <div id="${cid}_identityWho" class="of-identity-context" aria-label="선택한 참여 명의 확인" hidden>
        <span class="of-identity-kicker">현재 참여 명의</span>
        <strong class="of-identity-name">선택한 참여 명의</strong>
        <span class="of-identity-kind">AI 확인</span>
        <span class="of-identity-help">AI가 캡처와 이 명의를 확인합니다.</span>
      </div>
      <div id="${cid}_identityStatus" style="display:none;border-radius:9px;padding:9px 11px;margin-bottom:8px;font-size:.75rem;line-height:1.55"></div>
    </div>
    </details>

    <!-- 개편 1단계: 접는 구획 "이번 주문의 입금 계좌" -->
    <details class="of-fold" data-fold="bank" open>
    <summary class="of-fold-sum"><span class="of-fold-title">이번 주문의 입금 계좌</span></summary>

    <!-- 은행/계좌/예금주 (공유 가능) -->
    <div id="${cid}_bankWrap" class="${lockClass}">
      ${isFirst ? `
      <div class="of-field">
        <label class="of-label of-label-required" for="of_bank">은행</label>
        <div class="of-autocomplete-wrap">
          <input id="of_bank" class="of-input" type="text" placeholder="은행명 (클릭시 선택도 가능)" autocomplete="off"
            oninput="onBankInput(this);_ofClearError('of_bank')" onkeydown="onBankKeydown(event)" onfocus="onBankFocus()" onblur="onBankBlur()">
          <div id="of_bank_list" class="of-autocomplete-list" role="listbox"></div>
        </div>
      </div>
      <div class="of-field">
        <label class="of-label of-label-required" for="of_account">계좌번호</label>
        <input id="of_account" class="of-input" type="text" placeholder="계좌번호" oninput="_ofClearError('of_account')">
      </div>
      <div class="of-field">
        <label class="of-label of-label-required" for="of_depositor">예금주</label>
        <div class="of-field-control">
          <input id="of_depositor" class="of-input" type="text" placeholder="예금주 이름" oninput="_ofClearError('of_depositor')">
          ${_savedBankAccountMarkup()}
        </div>
      </div>` : `
      <div class="of-field">
        <label class="of-label of-label-required" for="${cid}_bank">은행</label>
        <input id="${cid}_bank" class="of-input" type="text" placeholder="은행명" readonly style="background:#F9FAFB;color:var(--t3)" oninput="_ofClearError('${cid}_bank')">
      </div>
      <div class="of-field">
        <label class="of-label of-label-required" for="${cid}_account">계좌번호</label>
        <input id="${cid}_account" class="of-input" type="text" placeholder="계좌번호" readonly style="background:#F9FAFB;color:var(--t3)" oninput="_ofClearError('${cid}_account')">
      </div>
      <div class="of-field">
        <label class="of-label of-label-required" for="${cid}_depositor">예금주</label>
        <input id="${cid}_depositor" class="of-input" type="text" placeholder="예금주" readonly style="background:#F9FAFB;color:var(--t3)" oninput="_ofClearError('${cid}_depositor')">
      </div>`}
    </div>
    </details>

    <!-- 비고 (모든 카드에 표시) — 개편 1단계: 접는 구획 "비고"(처음부터 열림) -->
    <details class="of-fold" data-fold="memo" open>
    <summary class="of-fold-sum"><span class="of-fold-title">비고</span></summary>
    <div class="of-field of-field--stack" id="${cid}_memo_wrap">
      <label class="of-label" id="${cid}_memo_label" for="${cid}_memo">비고</label>
      <textarea id="${cid}_memo" class="of-input of-textarea" rows="1" placeholder="포스팅URL 또는 기타메모 입력"></textarea>
    </div>

    <div class="of-date-note" style="font-size:.7rem;color:var(--t3);padding:6px 8px;background:var(--bg);border-radius:6px;border:1px solid var(--border)">
      <i class="fas fa-info-circle" style="color:#6B7280;margin-right:3px"></i>날짜는 제출 시점 기준으로 자동 입력됩니다.
    </div>
    </details>

    ${!isFirst ? `
    <!-- 공유 체크 (하단 배치) -->
    <label class="ofc-same-row" id="${cid}_sameChkRow" for="${cid}_sameChk">
      <input type="checkbox" id="${cid}_sameChk" checked onchange="toggleSameInfo('${cid}')">
      <i class="fas fa-copy" style="font-size:.8rem"></i>
      <span class="ofc-same-orderer">주문자 / </span>은행 / 계좌 / 예금주를 1번째 주문과 동일하게 사용
    </label>` : ""}

    <!-- ★ v9.14: 소득신고 입력 (소득신고 모드일 때만 표시) -->
    <div id="${cid}_incomeBlock" style="display:none;margin-top:10px;padding:12px 14px;background:#f2f7ff;border:1.5px solid #6fa6f5;border-radius:10px">
      <div style="font-size:.73rem;font-weight:700;color:#1b64da;margin-bottom:8px;display:flex;align-items:center;justify-content:space-between">
        <span><i class="fas fa-id-card" style="margin-right:4px"></i>소득신고 정보</span>
        ${!isFirst ? `<label style="font-size:.68rem;font-weight:600;color:#1b64da;display:flex;align-items:center;gap:4px;cursor:pointer">
          <input type="checkbox" id="${cid}_incomeSameChk" checked onchange="_toggleIncomeSame('${cid}')">
          1번 주문과 동일
        </label>` : ""}
      </div>
      ${isFirst ? `
      <!-- 1번 카드: 명의자 선택 버튼 -->
      <div id="${cid}_incomePersonBtns" style="display:flex;flex-wrap:wrap;gap:5px;margin-bottom:8px"></div>` : ""}
      <div id="${cid}_incomeInputs" style="display:${isFirst ? "" : "none"};flex-direction:column;gap:6px">
        <div>
          <label style="font-size:.7rem;font-weight:700;color:#1b64da;display:block;margin-bottom:2px">소득신고명의 <span style="color:#EF4444">*</span></label>
          <input id="${cid}_incomeName" type="text" placeholder="소득신고 명의자 이름"
            style="width:100%;padding:7px 10px;border:1.5px solid #6fa6f5;border-radius:7px;font-size:.82rem;outline:none;font-family:inherit;box-sizing:border-box"
            onfocus="this.style.borderColor='#3182f6'" onblur="this.style.borderColor='#6fa6f5'">
        </div>
        <div>
          <label style="font-size:.7rem;font-weight:700;color:#1b64da;display:block;margin-bottom:2px">주민등록번호 <span style="color:#EF4444">*</span> <span style="font-weight:400;color:#9CA3AF">13자리</span></label>
          <input id="${cid}_residentNo" type="text" placeholder="000000-0000000" maxlength="14"
            style="width:100%;padding:7px 10px;border:1.5px solid #6fa6f5;border-radius:7px;font-size:.82rem;outline:none;font-family:inherit;box-sizing:border-box;letter-spacing:1px"
            onfocus="this.style.borderColor='#3182f6'" onblur="this.style.borderColor='#6fa6f5'"
            oninput="_formatCardResidentNo(this)">
          <div id="${cid}_residentNoHint" style="font-size:.66rem;color:#9CA3AF;margin-top:2px">숫자 13자리 자동 형식화</div>
        </div>
      </div>
    </div>
  </div>`;
}


// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// ★ v9.14: 소득신고 섹션 관련 함수
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/** 등록 모달용 주민등록번호 형식화 */
function _formatRegJuminNo(input) {
  let v = input.value.replace(/[^0-9]/g, "").slice(0, 13);
  if (v.length > 6) v = v.slice(0, 6) + "-" + v.slice(6);
  input.value = v;
}

/** 주민등록번호 자동 형식화 (000000-0000000) */
function _formatResidentNo(input) {
  let v = input.value.replace(/[^0-9]/g, "").slice(0, 13);
  if (v.length > 6) v = v.slice(0, 6) + "-" + v.slice(6);
  input.value = v;
  // 유효성 힌트
  const hint = document.getElementById("ofResidentNoHint");
  const digits = v.replace(/[^0-9]/g, "");
  if (hint) {
    if (digits.length === 13) {
      hint.textContent = "✅ 형식 올바름";
      hint.style.color = "#0ca678";
    } else if (digits.length > 0) {
      hint.textContent = `${digits.length}/13자리 입력됨`;
      hint.style.color = "#9CA3AF";
    } else {
      hint.textContent = "숫자 13자리 자동 형식화 (000000-0000000)";
      hint.style.color = "#9CA3AF";
    }
  }
}

/** 카드별 주민등록번호 자동 형식화 + 힌트 */
function _formatCardResidentNo(input) {
  let v = input.value.replace(/[^0-9]/g, "").slice(0, 13);
  if (v.length > 6) v = v.slice(0, 6) + "-" + v.slice(6);
  input.value = v;
  // cid 추출 (id 형식: {cid}_residentNo)
  const hintId = input.id.replace("_residentNo", "_residentNoHint");
  const hint = document.getElementById(hintId);
  const digits = v.replace(/[^0-9]/g, "");
  if (hint) {
    if (digits.length === 13) {
      hint.textContent = "✅ 형식 올바름";
      hint.style.color = "#0ca678";
    } else if (digits.length > 0) {
      hint.textContent = `${digits.length}/13자리 입력됨`;
      hint.style.color = "#9CA3AF";
    } else {
      hint.textContent = "숫자 13자리 자동 형식화";
      hint.style.color = "#9CA3AF";
    }
  }
}

/**
 * 카드의 "1번 주문과 동일" 체크박스 토글
 * - 체크: 입력란 숨기고 1번 카드 값 복사
 * - 해제: 입력란 표시 (독립 입력 가능)
 */
function _toggleIncomeSame(cid) {
  const chk = document.getElementById(cid + "_incomeSameChk");
  const inputsEl = document.getElementById(cid + "_incomeInputs");
  if (!chk || !inputsEl) return;

  if (chk.checked) {
    // 1번 카드 값 복사
    inputsEl.style.display = "none";
    _copyIncomeFromFirstCard(cid);
  } else {
    inputsEl.style.display = "flex";
  }
}

/** 1번 카드에서 소득정보 복사 */
function _copyIncomeFromFirstCard(targetCid) {
  const firstCid = _orderCardIds[0];
  if (!firstCid || firstCid === targetCid) return;
  const firstName  = (document.getElementById(firstCid + "_incomeName")?.value  || "");
  const firstJumin = (document.getElementById(firstCid + "_residentNo")?.value || "");
  const nameEl  = document.getElementById(targetCid + "_incomeName");
  const juminEl = document.getElementById(targetCid + "_residentNo");
  if (nameEl)  nameEl.value  = firstName;
  if (juminEl) juminEl.value = firstJumin;
}

/**
 * 소득신고 모드일 때 모든 카드의 incomeBlock을 표시하고 초기화
 * _initIncomeSection 대신 카드 단위로 처리
 */
function _initAllCardIncomeBlocks(incomeType, profileData) {
  if (incomeType !== "소득신고") return;

  _orderCardIds.forEach((cid, idx) => {
    const block = document.getElementById(cid + "_incomeBlock");
    if (!block) return;
    block.style.display = "";

    if (idx === 0) {
      // 1번 카드: 명의자 선택 버튼 생성
      _buildIncomePersonBtns(cid, profileData);
      // 기존 프로필 값 자동 채우기
      if (profileData) {
        const nameEl  = document.getElementById(cid + "_incomeName");
        const juminEl = document.getElementById(cid + "_residentNo");
        if (nameEl)  nameEl.value  = profileData.incomeName || "";
        if (juminEl) {
          let rn = (profileData.jumin || profileData.residentNo || "").replace(/[^0-9]/g, "");
          if (rn.length > 6) rn = rn.slice(0,6) + "-" + rn.slice(6);
          juminEl.value = rn;
          _formatCardResidentNo(juminEl);
        }
      }
    } else {
      // 2번째+ 카드: "1번과 동일" 기본 체크 → 값 복사
      const chk = document.getElementById(cid + "_incomeSameChk");
      const inputsEl = document.getElementById(cid + "_incomeInputs");
      if (chk && chk.checked && inputsEl) {
        inputsEl.style.display = "none";
        _copyIncomeFromFirstCard(cid);
      }
    }
  });
}

/** 카드의 명의자 선택 버튼 생성 (1번 카드 전용) */
function _buildIncomePersonBtns(cid, profileData) {
  const btnsWrap = document.getElementById(cid + "_incomePersonBtns");
  if (!btnsWrap) return;
  btnsWrap.innerHTML = "";

  const selfName = profileData?.name || "";
  const selfBtn = document.createElement("button");
  selfBtn.type = "button";
  selfBtn.textContent = "본인" + (selfName ? ` (${selfName})` : "");
  selfBtn.style.cssText = "padding:5px 10px;border:1.5px solid #6fa6f5;border-radius:16px;background:#e8f1fe;color:#1b64da;font-size:.72rem;font-weight:700;cursor:pointer";
  selfBtn.onclick = () => _selectCardIncomePerson(cid, selfBtn, profileData, -1);
  btnsWrap.appendChild(selfBtn);

  const subs = _parseSubAccounts(profileData?.subAccounts);
  subs.forEach((sub, idx) => {
    const subBtn = document.createElement("button");
    subBtn.type = "button";
    subBtn.textContent = sub.name + (sub.phone ? ` (${sub.phone.slice(-4)})` : "");
    subBtn.style.cssText = "padding:5px 10px;border:1.5px solid #D1D5DB;border-radius:16px;background:#fff;color:#374151;font-size:.72rem;font-weight:600;cursor:pointer";
    subBtn.onclick = () => _selectCardIncomePerson(cid, subBtn, profileData, idx);
    btnsWrap.appendChild(subBtn);
  });

  if (profileData) _selectCardIncomePerson(cid, selfBtn, profileData, -1);
}

/** 1번 카드 소득신고 명의자가 "본인"으로 골라져 있는가. 모르면 false — 세금 정보라 모르면 본인 칸을 덮지 않는다(결정 220). */
function _firstCardIncomeIsSelf() {
  const cid = _orderCardIds[0];
  const btnsWrap = cid ? document.getElementById(cid + "_incomePersonBtns") : null;
  return !!btnsWrap && btnsWrap.dataset.personIdx === "-1";
}

/** 카드에서 명의자 선택 시 입력란 자동 채우기 */
function _selectCardIncomePerson(cid, selectedBtn, profileData, personIdx) {
  const btnsWrap = document.getElementById(cid + "_incomePersonBtns");
  // ★ 고른 명의자(-1 = 본인, 0+ = 타계정 순번)를 기억한다 — 제출 뒤 본인 소득정보 저장 여부를 이것으로 정한다(결정 220).
  if (btnsWrap) btnsWrap.dataset.personIdx = String(personIdx);
  if (btnsWrap) {
    btnsWrap.querySelectorAll("button").forEach(b => {
      b.style.background   = "#fff";
      b.style.borderColor  = "#D1D5DB";
      b.style.color        = "#374151";
    });
    if (selectedBtn) {
      selectedBtn.style.background  = "#e8f1fe";
      selectedBtn.style.borderColor = "#3182f6";
      selectedBtn.style.color       = "#1b64da";
    }
  }

  let incomeName = "";
  let residentNo = "";

  if (personIdx === -1) {
    incomeName = profileData?.incomeName || "";
    residentNo = profileData?.jumin || profileData?.residentNo || "";
  } else {
    const sub = _parseSubAccounts(profileData?.subAccounts)[personIdx];
    if (sub) {
      incomeName = sub.incomeName || "";
      residentNo = sub.jumin || sub.residentNo || "";
    }
  }

  const nameEl  = document.getElementById(cid + "_incomeName");
  const juminEl = document.getElementById(cid + "_residentNo");
  if (nameEl)  nameEl.value = incomeName;
  if (juminEl) {
    let rn = residentNo.replace(/[^0-9]/g, "");
    if (rn.length > 6) rn = rn.slice(0,6) + "-" + rn.slice(6);
    juminEl.value = rn;
    _formatCardResidentNo(juminEl);
  }

  // 2번째+ 카드에도 동일 값 자동 복사 (동일 체크된 카드만)
  _orderCardIds.slice(1).forEach(subCid => {
    const subChk = document.getElementById(subCid + "_incomeSameChk");
    if (subChk?.checked) _copyIncomeFromFirstCard(subCid);
  });
}

/** 카드별 소득입력 유효성 검사 → { ok, incomeName, residentNo } */
function _validateCardIncomeInput(cid) {
  const incomeType = window._incomeType || "";
  if (incomeType !== "소득신고") return { ok: true, incomeName: "", residentNo: "" };

  const incomeName = (document.getElementById(cid + "_incomeName")?.value || "").trim();
  const residentNo = (document.getElementById(cid + "_residentNo")?.value || "").replace(/[^0-9]/g, "");

  if (!incomeName) {
    const el = document.getElementById(cid + "_incomeName");
    if (el) { el.style.borderColor = "#EF4444"; el.focus(); }
    showToast(`${cid === _orderCardIds[0] ? "1번" : ((_orderCardIds.indexOf(cid)+1)+"번")}주문: 소득신고명의를 입력해주세요.`, "warning");
    return { ok: false };
  }
  if (residentNo.length !== 13) {
    const el = document.getElementById(cid + "_residentNo");
    if (el) { el.style.borderColor = "#EF4444"; el.focus(); }
    showToast(`${cid === _orderCardIds[0] ? "1번" : ((_orderCardIds.indexOf(cid)+1)+"번")}주문: 주민등록번호 13자리를 정확히 입력해주세요.`, "warning");
    return { ok: false };
  }
  return { ok: true, incomeName, residentNo };
}

/** 소득신고 모드: 카드 추가 시 incomeBlock 표시 + "동일" 복사 */
function _onCardAddedIncome(cid, idx) {
  if (window._incomeType !== "소득신고") return;
  const block = document.getElementById(cid + "_incomeBlock");
  if (!block) return;
  block.style.display = "";

  if (idx > 0) {
    const chk = document.getElementById(cid + "_incomeSameChk");
    const inputsEl = document.getElementById(cid + "_incomeInputs");
    if (chk?.checked && inputsEl) {
      inputsEl.style.display = "none";
      _copyIncomeFromFirstCard(cid);
    }
  }
}

/** 소득신고 섹션 표시/숨김 + 명의자 버튼 생성
 *  ★ v9.14 갱신: 공통 섹션(ofIncomeSection) 숨기고 카드별 incomeBlock으로 위임
 */
function _initIncomeSection(incomeType, profileData) {
  // 공통 섹션은 더 이상 사용하지 않음 (카드별 incomeBlock으로 교체)
  const section = document.getElementById("ofIncomeSection");
  if (section) section.style.display = "none";

  if (incomeType !== "소득신고") return;

  // 카드별 초기화
  _initAllCardIncomeBlocks(incomeType, profileData);
}


/** 소득신고 입력값 유효성 검사 → { ok, incomeName, residentNo } */
function _validateIncomeInput() {
  const incomeType = window._incomeType || "";
  if (incomeType !== "소득신고") return { ok: true, incomeName: "", residentNo: "" };

  const incomeName = (document.getElementById("ofIncomeName")?.value || "").trim();
  const residentNo = (document.getElementById("ofResidentNo")?.value || "").replace(/[^0-9]/g, "");

  if (!incomeName) {
    _ofShowError("ofIncomeName");
    showToast("소득신고명의를 입력해주세요.", "warning");
    document.getElementById("ofIncomeName")?.scrollIntoView({ behavior: "smooth", block: "center" });
    return { ok: false };
  }
  if (residentNo.length !== 13) {
    _ofShowError("ofResidentNo");
    showToast("주민등록번호 13자리를 정확히 입력해주세요.", "warning");
    document.getElementById("ofResidentNo")?.scrollIntoView({ behavior: "smooth", block: "center" });
    return { ok: false };
  }
  return { ok: true, incomeName, residentNo };
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// ★ v9.14: 리뷰어 프로필 / 타계정 관리
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

// ★ 결정 358 후속 2(W8) — 내 정보(getReviewerProfile) 불러오기 순서 번호.
//   이 파일의 세 곳(인라인 내정보 · 구매양식 소득신고 칸 · 구매양식 계좌 자동완성)이 같은 window._reviewerProfile 에 쓴다.
//   ㉮ _reviewerProfileReqSeq/AppliedSeq — 요청을 시작한 순서. 더 나중에 시작한 요청의 응답이 이미 들어와 있으면
//      먼저 시작한 요청의 늦은 응답은 공유 프로필에 쓰지 않는다(옛 타계정 목록이 저장 기준이 되거나 화면을 덮지 않게).
//   ㉯ _inlineProfileGen — 인라인 내정보 화면 그리기 번호(다시 불러오기가 겹치면 옛 응답은 화면에 그리지 않는다).
//   ★ 번호를 하나로 합치지 않는다 — 로그인 직후 인라인과 구매양식 자동완성이 동시에 나가면 인라인 응답이 버려져 화면이 안 그려진다.
let _reviewerProfileReqSeq = 0, _reviewerProfileAppliedSeq = 0, _inlineProfileGen = 0;

/** 이 순서 번호의 응답을 공유 프로필에 써도 되나 — 더 나중에 시작한 요청의 응답이 이미 들어와 있으면 false. */
function _claimReviewerProfileSeq(seq) {
  if (seq < _reviewerProfileAppliedSeq) return false;
  _reviewerProfileAppliedSeq = seq;
  return true;
}

/** 서버에서 받은 내 정보 → 공유 프로필 모양(타계정 목록은 배열 · found:true = 이 목록이 타계정 저장 기준이 된다 · 결정 358). */
function _receivedReviewerProfile(res, prev) {
  const p = res.profile || {};
  return { ...(prev || {}), ...res, ...p, subAccounts: _parseSubAccounts(p.subAccounts), found: true };
}

/** 현재 인증된 리뷰어의 프로필 로드 → 소득신고 섹션 초기화 */
async function _loadReviewerProfileForForm() {
  const incomeType = window._incomeType || "";
  if (incomeType !== "소득신고") return;

  const auth = _getReviewerSession();
  if (!auth) return;

  const name   = auth.name   || "";
  const phone8 = auth.phone8 || "";
  if (!name || !phone8) return;

  const seq = ++_reviewerProfileReqSeq;
  try {
    const res = await gasGet({ action: "getReviewerProfile", name, phone8 });
    if (res?.ok && res.profile) {
      if (_claimReviewerProfileSeq(seq)) window._reviewerProfile = _receivedReviewerProfile(res);
      // 더 나중에 받은 내 정보가 이미 있으면 그것으로 칸을 채운다(늦게 온 옛 응답으로 덮지 않는다)
      _initIncomeSection(incomeType, window._reviewerProfile?.found === true ? window._reviewerProfile : _receivedReviewerProfile(res));
    } else {
      // 프로필 없어도 섹션은 표시 (직접 입력)
      _initIncomeSection(incomeType, null);
    }
  } catch(e) {
    console.warn("[loadReviewerProfile]", e.message);
    _initIncomeSection(incomeType, null);
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// ★ v9.14: 리뷰어 프로필 모달 관련 함수
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━


/** ★ 인라인 프로필 자동 로드 (로그인 후 메인 화면에 즉시 표시)
 *  ★ 결정 358 후속 2(W8) — 불러오기 실패는 「미등록」·0/10·「타계정이 있다면 반드시 추가하세요」가 아니라
 *    리뷰어 홈(index.html #pfLoadError)과 같은 오류 상자 + [다시 불러오기]. 본인 카드·타계정 칸·열린 폼은 숨기고
 *    타계정 저장은 잠근다(found=false → _subAccountsBase() null). 실패해도 토스트는 띄우지 않는다(구매양식 iframe 위로 튀지 않게). */
async function _loadInlineProfile() {
  const section = document.getElementById("inlineProfileSection");
  if (!section) return;

  const auth = _getReviewerSession();
  if (!auth) return;

  const name   = auth.name   || "";
  const phone8 = auth.phone8 || "";

  // 즉시 이름 표시 (API 응답 전)
  const nameEl = document.getElementById("inlineSelfName");
  if (nameEl) nameEl.textContent = name || "-";
  section.style.display = "";

  const gen = ++_inlineProfileGen;
  const seq = ++_reviewerProfileReqSeq;
  let res = null;
  try {
    res = await gasGet({ action: "getReviewerProfile", name, phone8 });
  } catch(e) {
    console.warn("[inlineProfile]", e.message);
    res = null;
  }
  if (gen !== _inlineProfileGen) return;   // 그사이 다시 불러오기가 시작됨 — 옛 응답은 화면에 그리지 않는다

  let p = null;
  if (res?.ok && res.profile && _claimReviewerProfileSeq(seq)) {
    window._reviewerProfile = _receivedReviewerProfile(res);
    p = window._reviewerProfile;
  } else if (window._reviewerProfile?.found === true && _reviewerProfileAppliedSeq > seq) {
    p = window._reviewerProfile;   // 더 나중에 시작한 요청(구매양식 쪽)이 이미 받아 둔 내 정보로 그린다
  }
  if (!p) {
    // 모르는 것을 「미등록」·0/10 으로 꾸미지 않는다 — 받은 목록이 없으니 타계정 저장도 잠근다.
    // 실패도 순서 번호를 차지한다 — 이보다 먼저 시작한 요청의 늦은 응답이 뒤늦게 기준이 되지 않게.
    _claimReviewerProfileSeq(seq);
    if (window._reviewerProfile) window._reviewerProfile.found = false;
    _showInlineProfileLoadError(true);
    return;
  }
  _showInlineProfileLoadError(false);

  try {
    if (nameEl) nameEl.textContent = p.name || name || "-";
    const phoneEl = document.getElementById("inlineSelfPhone");
    if (phoneEl) phoneEl.textContent = (typeof fmtPhone==='function'?fmtPhone(p.phone):p.phone) || "-";
    const incomeEl = document.getElementById("inlineSelfIncomeName");
    if (incomeEl) {
      const incVal = p.incomeType || "";
      incomeEl.textContent = incVal || "미등록";
      incomeEl.style.color = incVal ? "var(--t2)" : "#DC2626";
      const btnInc = document.getElementById("btnAddIncomeInfo");
      if (btnInc) btnInc.style.display = incVal ? "none" : "";
    }
    const juminEl = document.getElementById("inlineSelfJumin");
    if (juminEl) {
      const jd = (p.residentNum || "").replace(/[^0-9]/g, "");
      if (jd.length === 13) {
        juminEl.textContent = jd.slice(0,6) + "-" + jd.slice(6,7) + "••••••";
        juminEl.style.color = "var(--t2)";
      } else if (jd) {
        juminEl.textContent = "등록됨";
        juminEl.style.color = "var(--t2)";
      } else {
        juminEl.textContent = "미등록";
        juminEl.style.color = "#DC2626";
      }
      const btnJm = document.getElementById("btnAddJuminInfo");
      if (btnJm) btnJm.style.display = jd ? "none" : "";
    }
    // 타계정 목록 (인라인 렌더러 사용)
    _renderInlineSubList(_parseSubAccounts(p.subAccounts));
    await _loadSecureIdentityProfile();
  } catch(e) {
    console.warn("[inlineProfile]", e.message);
  }
}

/** 결정 358 후속 2(W8) — 내 정보 불러오기 실패 상자(리뷰어 홈 #pfLoadError 와 같은 모양·문구).
 *  실패면 본인 카드·타계정 칸·열린 폼을 숨기고, 성공이면 되돌린다. 상자가 없는 옛 search.html 이면 건너뛴다. */
function _showInlineProfileLoadError(show) {
  const box = document.getElementById("pfLoadError");
  if (box) box.style.display = show ? "" : "none";
  ["inlineSelfCard", "inlineSubSection"].forEach((id) => {
    const el = document.getElementById(id); if (el) el.style.display = show ? "none" : "";
  });
  if (show) {
    ["inlineIncomeForm", "inlineSubForm"].forEach((id) => {
      const el = document.getElementById(id); if (el) el.style.display = "none";
    });
  }
}

/** 오류 상자의 [다시 불러오기] */
async function reloadInlineProfile() {
  if (!_getReviewerSession()) { showToast("세션이 만료되었습니다.", "warning"); return; }
  const btn = document.getElementById("btnReloadProfile");
  if (btn) { btn.disabled = true; btn.textContent = "불러오는 중..."; }
  try { await _loadInlineProfile(); }
  finally { if (btn) { btn.disabled = false; btn.textContent = "다시 불러오기"; } }
}

async function _loadSecureIdentityProfile() {
  try {
    const response = await fetch(API_BASE_URL + "/api/reviewer/profile/secure", { headers: _getAuthHeaders() });
    const data = await response.json();
    if (!response.ok || !data?.ok || !Array.isArray(data.profile?.identities)) return;
    window._secureReviewerProfile = data.profile;
    const self = data.profile.identities.find(x => x.type === "self");
    const input = document.getElementById("inlineSelfShoppingId");
    if (input && self) {
      input.value = self.shoppingId || "";
      input.dataset.identityKey = self.identityKey || "self";
      input.dataset.savedValue = self.shoppingId || "";
    }
    _renderInlineSubList(_parseSubAccounts(window._reviewerProfile?.subAccounts));
  } catch (e) { console.warn("[secureProfile]", e.message); }
}

async function _saveIdentityShoppingId(position) {
  const input = position === 0
    ? document.getElementById("inlineSelfShoppingId")
    : document.getElementById("inlineSubShoppingId_" + (position - 1));
  if (!input?.dataset.identityKey) { showToast("명의 정보를 다시 불러온 뒤 저장해주세요.", "warning"); return; }
  try {
    const response = await fetch(API_BASE_URL + "/api/reviewer/profile/identities/"
      + encodeURIComponent(input.dataset.identityKey) + "/shopping-id", {
      method: "PATCH", headers: { "Content-Type": "application/json", ..._getAuthHeaders() },
      body: JSON.stringify({ shoppingId: input.value.trim() }),
    });
    const data = await response.json();
    if (!response.ok || !data?.ok) throw new Error(data?.error || "저장하지 못했습니다.");
    input.dataset.savedValue = data.shoppingId || "";
    showToast("아이디가 이 명의에 저장되었습니다.", "success");
    await _loadSecureIdentityProfile();
  } catch (e) { showToast(_rvFail("아이디를 저장하지 못했어요", e), "error"); }
}


/** 프로필 모달 데이터 렌더링 */
function _renderReviewerProfileModal(profile) {
  const name       = profile.name || "";
  const phone      = profile.phone || "";
  const incomeName = profile.incomeName || "";
  const jumin      = profile.jumin || profile.residentNo || "";
  const subs       = _parseSubAccounts(profile.subAccounts);

  document.getElementById("rpmSelfName").textContent       = name || "-";
  document.getElementById("rpmSelfPhone").textContent      = (typeof fmtPhone==='function'?fmtPhone(phone):phone) || "-";
  document.getElementById("rpmSelfIncomeName").textContent = incomeName || "미등록";
  // 주민번호 마스킹 표시: 앞6자리-뒤1자리만 표시
  const juminDigits = jumin.replace(/[^0-9]/g, "");
  document.getElementById("rpmSelfJumin").textContent      = juminDigits.length === 13
    ? juminDigits.slice(0,6) + "-" + juminDigits.slice(6,7) + "••••••"
    : (juminDigits ? "등록됨" : "미등록");

  // 타계정 목록 렌더링
  const subList = document.getElementById("rpmSubList");
  document.getElementById("rpmSubCount").textContent = subs.length + "/10";

  if (subs.length === 0) {
    subList.innerHTML = '<div style="text-align:center;padding:16px;color:var(--t3);font-size:.8rem">타계정이 있다면 타계정정보를 반드시 추가하세요..<br><span style="font-size:.72rem">우측 상단 "타계정 추가" 버튼으로 추가하세요.</span></div>';
    return;
  }

  subList.innerHTML = subs.map((sub, idx) => {
    const subJuminDigits = (sub.jumin || sub.residentNo || "").replace(/[^0-9]/g, "");
    const juminDisplay = subJuminDigits.length === 13
      ? subJuminDigits.slice(0,6) + "-" + subJuminDigits.slice(6,7) + "••••••"
      : (subJuminDigits ? "등록됨" : "-");
    return `
    <div style="background:#fff;border:1.5px solid #E5E7EB;border-radius:8px;padding:10px 12px;display:flex;align-items:center;gap:10px">
      <div style="flex:1;min-width:0">
        <div style="font-size:.82rem;font-weight:700;color:var(--t1);margin-bottom:2px">[${idx+1}] ${escHtml(sub.name)} <span style="font-weight:400;color:var(--t3);font-size:.72rem">${escHtml((typeof fmtPhone==='function'?fmtPhone(sub.phone||''):sub.phone||''))}</span></div>
        <div style="font-size:.72rem;color:var(--t3)">소득명의: <span style="color:var(--t2)">${escHtml(sub.incomeName||'-')}</span> &nbsp;|&nbsp; 주민번호: <span style="color:var(--t2)">${juminDisplay}</span></div>
      </div>
      <div style="display:flex;gap:4px;flex-shrink:0">
        <button onclick="editSubAccount(${idx})" style="padding:3px 8px;background:#EFF6FF;color:#2563EB;border:1.5px solid #93C5FD;border-radius:6px;font-size:.68rem;font-weight:700;cursor:pointer">수정</button>
        <button onclick="deleteSubAccount(${idx})" style="padding:3px 8px;background:#FEF2F2;color:#DC2626;border:1.5px solid #FECACA;border-radius:6px;font-size:.68rem;font-weight:700;cursor:pointer">삭제</button>
      </div>
    </div>`;
  }).join("");

  // 최대 10개 도달 시 추가 버튼 비활성화
  const addBtn = document.getElementById("btnAddSubAccount");
  if (addBtn) addBtn.disabled = subs.length >= 10;
}


/** 타계정 수정 폼 열기 */
function editSubAccount(idx) {
  const profile = window._reviewerProfile;
  const subs = _parseSubAccounts(profile?.subAccounts);
  if (idx < 0 || idx >= subs.length) return;
  const sub = subs[idx];

  document.getElementById("subAccountFormTitle").textContent = "타계정 수정 [" + (idx+1) + "]";
  document.getElementById("subAccountEditIdx").value = String(idx);
  document.getElementById("subAccName").value = sub.name || "";
  document.getElementById("subAccPhone").value = (sub.phone || "").replace(/[^0-9]/g, "");
  document.getElementById("subAccIncomeName").value = sub.incomeName || "";
  // 주민번호 복원 (편집 가능하도록 원본 숫자 표시)
  const jd = (sub.jumin || sub.residentNo || "").replace(/[^0-9]/g, "");
  let jv = jd;
  if (jv.length > 6) jv = jv.slice(0,6) + "-" + jv.slice(6);
  document.getElementById("subAccJumin").value = jv;
  document.getElementById("subAccountForm").style.display = "";
}


/** 타계정 삭제 */
async function deleteSubAccount(idx) {
  // ★ 결정 358 후속 — 서버에서 받은 목록이 있어야만 지운다(못 받은 화면의 빈 목록으로 통째 저장 금지).
  const base = _subAccountsBase();
  if (!base) { _subAccountsNotLoaded(); return; }
  if (!confirm((idx+1) + "번 타계정을 삭제하시겠습니까?")) return;

  const auth = _getReviewerSession() || {};
  const myName   = auth.name   || "";
  const myPhone8 = auth.phone8 || "";
  if (!myName || !myPhone8) { showToast("세션이 만료되었습니다.", "warning"); return; }

  const subs    = JSON.parse(JSON.stringify(base));
  if (idx < 0 || idx >= subs.length) return;
  subs.splice(idx, 1);

  try {
    // 기준 목록을 함께 보낸다 — 그사이 다른 곳에서 바뀌었으면 서버가 쓰지 않고 stale_sub_accounts.
    const res = await gasPost({
      action: "saveSubAccounts",
      name: myName,
      phone8: myPhone8,
      subAccounts: JSON.stringify(subs),
      baseSubAccounts: JSON.stringify(base)
    });
    if (res?.ok) {
      showToast("타계정이 삭제되었습니다.");
      _afterSubAccountsSaved(Array.isArray(res.subAccounts) ? res.subAccounts : subs);
      _renderReviewerProfileModal(window._reviewerProfile);
    } else if (res?.code === "stale_sub_accounts") {
      await _reloadAfterStaleSubAccounts(res);
      if (window._reviewerProfile) _renderReviewerProfileModal(window._reviewerProfile);
    } else {
      showToast(_rvFail("삭제하지 못했어요", res), "error");
    }
  } catch(e) {
    showToast(_rvFail("처리하지 못했어요", e), "error");
  }
}


/* ═══════════════════════════════════════════════════
   입력 포맷팅 유틸리티
   ═══════════════════════════════════════════════════ */

/** subAccounts 안전 파싱 (문자열/배열 모두 대응) */
function _parseSubAccounts(val) {
  if (!val) return [];
  if (Array.isArray(val)) return val;
  if (typeof val === 'string') { try { const arr = JSON.parse(val); return Array.isArray(arr) ? arr : []; } catch(_) { return []; } }
  return [];
}

/** ★ 결정 358 후속 — 타계정 저장의 기준 = 이 화면이 서버에서 **실제로 받은** 목록(`found:true` 일 때만 · 사본).
 *  못 받았으면 null → 추가·수정·삭제를 보내지 않는다. 빈 목록 기준으로 통째 저장하면 기존 타계정이 지워진다(사고 S1). */
function _subAccountsBase() {
  const p = window._reviewerProfile;
  if (!p || p.found !== true) return null;
  return JSON.parse(JSON.stringify(_parseSubAccounts(p.subAccounts)));
}

/** 타계정 한 칸의 이름(띄어쓰기 무시)+번호 뒤 8자리 — 그사이 목록이 바뀐 뒤 「수정하던 칸」을 다시 찾을 때 쓴다. */
function _subAccountSig(sub) {
  return String(sub && sub.name || "").replace(/\s+/g, "") + "|" + String(sub && sub.phone || "").replace(/[^0-9]/g, "").slice(-8);
}

/** 내 정보를 못 받은 화면에서 타계정을 고치려 할 때 — 보내지 않고 안내한 뒤 다시 불러온다(막다른 길 방지). */
function _subAccountsNotLoaded() {
  showToast("내정보를 아직 불러오지 못했어요. 다시 불러오는 중이니 잠시 뒤 다시 눌러 주세요.", "warning");
  if (typeof _loadInlineProfile === "function") _loadInlineProfile();
}

/** 타계정 저장·삭제 성공 뒤 — 서버가 돌려준 실제 저장 목록을 다음 기준으로(구버전 서버면 보낸 목록).
 *  명의 정보(쇼핑 아이디 짝)는 순번으로 짝지어 그리므로 옛 것을 비우고 다시 받는다(결정 358 ⑥과 같은 이유). */
function _afterSubAccountsSaved(subs) {
  if (!window._reviewerProfile) window._reviewerProfile = {};
  window._reviewerProfile.subAccounts = subs;
  window._secureReviewerProfile = null;
  _renderInlineSubList(subs);
  if (typeof _loadSecureIdentityProfile === "function") _loadSecureIdentityProfile();
}

/** 서버가 stale_sub_accounts 로 거절(쓰기 0) — 서버 안내를 보이고, 낡은 기준은 버린 뒤 내 정보를 다시 불러온다. */
async function _reloadAfterStaleSubAccounts(res) {
  showToast(_rvFail("", res, "타계정 정보가 그사이 바뀌었어요. 다시 불러온 뒤 한 번 더 저장해 주세요."), "error");
  if (window._reviewerProfile) window._reviewerProfile.found = false;   // 다시 받기 전에는 낡은 목록으로 저장하지 않는다
  if (typeof _loadInlineProfile === "function") await _loadInlineProfile();
}

/** 전화번호 뒤 8자리 자동 포맷 (0000-0000) */
function formatPhoneLast8(el) {
  let v = el.value.replace(/[^0-9]/g, "");
  if (v.length > 8) v = v.slice(0, 8);
  if (v.length > 4) v = v.slice(0, 4) + "-" + v.slice(4);
  el.value = v;
}

/** 주민번호 자동 포맷 (000000-0000000) */
function formatJumin(el) {
  let v = el.value.replace(/[^0-9]/g, "");
  if (v.length > 13) v = v.slice(0, 13);
  if (v.length > 6) v = v.slice(0, 6) + "-" + v.slice(6);
  el.value = v;
}

/* ═══════════════════════════════════════════════════
   인라인 소득명의/주민번호 등록 폼
   ═══════════════════════════════════════════════════ */

/** 소득명의/주민번호 입력폼 열기 */
function openIncomeInfoForm() {
  const form = document.getElementById("inlineIncomeForm");
  if (!form) return;
  // 기존 값 채우기
  const profile = window._reviewerProfile || {};
  document.getElementById("inlineIncomeNameInput").value = profile.incomeType || "";
  const jd = (profile.residentNum || "").replace(/[^0-9]/g, "");
  document.getElementById("inlineJuminInput").value = jd.length > 6 ? jd.slice(0,6)+"-"+jd.slice(6) : jd;
  form.style.display = "";
}

/** 소득명의/주민번호 입력폼 취소 */
function cancelIncomeInfoForm() {
  const form = document.getElementById("inlineIncomeForm");
  if (form) form.style.display = "none";
}

/** 소득명의/주민번호 저장 */
async function saveIncomeInfoInline() {
  const incomeName = (document.getElementById("inlineIncomeNameInput")?.value || "").trim();
  const juminRaw = (document.getElementById("inlineJuminInput")?.value || "").replace(/[^0-9]/g, "");

  if (!incomeName && !juminRaw) { showToast("소득명의 또는 주민번호를 입력해주세요.", "warning"); return; }
  if (juminRaw && juminRaw.length !== 13) { showToast("주민번호는 13자리 숫자여야 합니다.", "warning"); return; }

  const auth = _getReviewerSession() || {};
  const myName = auth.name || "";
  const myPhone8 = auth.phone8 || "";
  if (!myName || !myPhone8) { showToast("세션이 만료되었습니다.", "warning"); return; }

  const btn = document.getElementById("btnSaveIncomeInfo");
  if (btn) { btn.disabled = true; btn.textContent = "저장 중..."; }

  try {
    const res = await gasPost({
      action: "saveIncomeInfo",
      name: myName,
      phone8: myPhone8,
      incomeName: incomeName,
      residentNum: juminRaw
    });
    if (res?.ok) {
      showToast("소득명의/주민번호가 저장되었습니다.");
      // 화면 업데이트
      if (!window._reviewerProfile) window._reviewerProfile = {};
      if (incomeName) window._reviewerProfile.incomeType = incomeName;
      if (juminRaw) window._reviewerProfile.residentNum = juminRaw;

      const incomeEl = document.getElementById("inlineSelfIncomeName");
      if (incomeEl) {
        incomeEl.textContent = incomeName || "미등록";
        incomeEl.style.color = incomeName ? "var(--t2)" : "#DC2626";
        const btnInc = document.getElementById("btnAddIncomeInfo");
        if (btnInc) btnInc.style.display = incomeName ? "none" : "";
      }
      const juminEl = document.getElementById("inlineSelfJumin");
      if (juminEl) {
        if (juminRaw.length === 13) {
          juminEl.textContent = juminRaw.slice(0,6) + "-" + juminRaw.slice(6,7) + "••••••";
          juminEl.style.color = "var(--t2)";
        } else {
          juminEl.textContent = juminRaw ? "등록됨" : "미등록";
          juminEl.style.color = juminRaw ? "var(--t2)" : "#DC2626";
        }
        const btnJm = document.getElementById("btnAddJuminInfo");
        if (btnJm) btnJm.style.display = juminRaw ? "none" : "";
      }
      cancelIncomeInfoForm();
    } else {
      showToast(_rvFail("저장하지 못했어요", res), "error");
    }
  } catch(e) {
    showToast(_rvFail("처리하지 못했어요", e), "error");
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "저장"; }
  }
}

/* ═══════════════════════════════════════════════════
   인라인 타계정 추가/수정 (팝업 없이 직접 노출)
   ═══════════════════════════════════════════════════ */

/** 인라인 타계정 폼 토글 (추가 모드) */
/* ★ 결정 461 — 타계정 추가·수정 칸을 연 뒤 이름 칸을 화면 가운데로(리뷰어 홈 index.html 과 같은 함수 · 폼이 화면 아래에 열려 안 보이던 것). */
function _inlineSubFormReveal() {
  const inp = document.getElementById("inlineSubName");
  if (!inp) return;
  try { inp.focus({ preventScroll: true }); } catch (_) { inp.focus(); }
  if (inp.scrollIntoView) inp.scrollIntoView({ behavior: "smooth", block: "center" });
}

function toggleInlineSubForm() {
  const form = document.getElementById("inlineSubForm");
  if (!form) return;
  if (form.style.display !== "none") {
    form.style.display = "none";
    return;
  }
  // ★ 결정 358 후속 — 내 정보를 못 받은 화면에서는 추가 폼을 열지 않는다(「0/10 · 반드시 추가」를 믿고 추가하면 기존 타계정이 지워졌다).
  const base = _subAccountsBase();
  if (!base) { _subAccountsNotLoaded(); return; }
  // 현재 개수 체크
  const subs = base;
  if (subs.length >= 10) { showToast("타계정은 최대 10개까지 등록 가능합니다.", "warning"); return; }
  // 추가 모드로 초기화
  document.getElementById("inlineSubFormTitle").textContent = "타계정 추가";
  document.getElementById("inlineSubEditIdx").value = "-1";
  document.getElementById("inlineSubName").value = "";
  document.getElementById("inlineSubPhone").value = "";
  document.getElementById("inlineSubIncomeName").value = "";
  document.getElementById("inlineSubJumin").value = "";
  form.style.display = "";
  _inlineSubFormReveal();
}

/** 인라인 타계정 폼 수정 모드 열기 */
function editInlineSubAccount(idx) {
  const subs = _subAccountsBase();   // 결정 358 후속 — 받은 목록에서만 고친다
  if (!subs) { _subAccountsNotLoaded(); return; }
  if (idx < 0 || idx >= subs.length) return;
  const sub = subs[idx];
  const form = document.getElementById("inlineSubForm");
  if (!form) return;

  document.getElementById("inlineSubFormTitle").textContent = "타계정 수정 [" + (idx+1) + "]";
  document.getElementById("inlineSubEditIdx").value = String(idx);
  document.getElementById("inlineSubName").value = sub.name || "";
  // 전화번호: 010 제거 후 뒷8자리만 표시 (포맷 적용)
  const rawPhone = (sub.phone || "").replace(/[^0-9]/g, "");
  const last8 = rawPhone.startsWith("010") ? rawPhone.slice(3) : rawPhone.slice(-8);
  document.getElementById("inlineSubPhone").value = last8.length > 4 ? last8.slice(0,4)+"-"+last8.slice(4) : last8;
  document.getElementById("inlineSubIncomeName").value = sub.incomeName || "";
  const jd = (sub.jumin || sub.residentNo || "").replace(/[^0-9]/g, "");
  document.getElementById("inlineSubJumin").value = jd.length > 6 ? jd.slice(0,6)+"-"+jd.slice(6) : jd;
  form.style.display = "";
  _inlineSubFormReveal();
}

/** 인라인 타계정 폼 취소 */
function cancelInlineSubForm() {
  const form = document.getElementById("inlineSubForm");
  if (form) form.style.display = "none";
}

/** 인라인 타계정 삭제 */
async function deleteInlineSubAccount(idx) {
  // ★ 결정 358 후속 — 서버에서 받은 목록이 있어야만 지운다 + 그 목록을 기준으로 함께 보낸다.
  const base = _subAccountsBase();
  if (!base) { _subAccountsNotLoaded(); return; }
  if (!confirm((idx+1) + "번 타계정을 삭제하시겠습니까?")) return;
  const auth = _getReviewerSession() || {};
  const myName = auth.name || "";
  const myPhone8 = auth.phone8 || "";
  if (!myName || !myPhone8) { showToast("세션이 만료되었습니다.", "warning"); return; }

  const subs = JSON.parse(JSON.stringify(base));
  if (idx < 0 || idx >= subs.length) return;
  subs.splice(idx, 1);

  try {
    const res = await gasPost({ action: "saveSubAccounts", name: myName, phone8: myPhone8,
      subAccounts: JSON.stringify(subs), baseSubAccounts: JSON.stringify(base) });
    if (res?.ok) {
      showToast("타계정이 삭제되었습니다.");
      _afterSubAccountsSaved(Array.isArray(res.subAccounts) ? res.subAccounts : subs);
      cancelInlineSubForm();
    } else if (res?.code === "stale_sub_accounts") {
      // 쓰기 0 — 다시 불러온 목록에서 다시 고르게 한다. 순번이 바뀌었을 수 있어 열린 수정 폼은 닫는다(추가 폼의 입력은 둔다).
      if (parseInt(document.getElementById("inlineSubEditIdx")?.value || "-1", 10) >= 0) cancelInlineSubForm();
      await _reloadAfterStaleSubAccounts(res);
    } else {
      showToast(_rvFail("삭제하지 못했어요", res), "error");
    }
  } catch(e) { showToast(_rvFail("처리하지 못했어요", e), "error"); }
}

/** 인라인 타계정 저장 (추가/수정) */
/** ★ 결정 222(3-3) — 타계정 저장 확인 단계의 미리 알림. 지금은 막지 않는다(서버 명의 규칙은 관찰 모드).
 *  화면에서 알 수 있는 두 가지만: 본인과 이름·번호가 같은 칸 / 이미 있는 타계정과 같은 칸. 이름은 띄어쓰기 무시.
 *  다른 리뷰어 번호와 겹치는지는 개인정보라 화면에서 보지 않는다(서버가 판정). */
function _subIdentityHint(name, phone, editIdx) {
  const nk = (v) => String(v || "").replace(/\s+/g, "");
  const p8 = (v) => { const d = String(v || "").replace(/[^0-9]/g, ""); return d.length >= 8 ? d.slice(-8) : ""; };
  const sig = (n, p) => (nk(n) && p8(p)) ? nk(n) + "|" + p8(p) : "";
  const mine = sig(name, phone);
  if (!mine) return "";
  const prof = window._reviewerProfile || {};
  const auth = (typeof _getReviewerSession === "function" ? _getReviewerSession() : null) || {};
  const selfSig = sig(prof.name || auth.name, prof.phone || auth.phone8);
  const box = (msg) => `<div id="inlineSubHint" style="background:#FEF2F2;border:1px solid #FCA5A5;border-radius:8px;padding:9px 11px;margin-bottom:10px;font-size:.72rem;color:#B91C1C;line-height:1.55">${msg}</div>`;
  if (selfSig && mine === selfSig) {
    return box("⚠️ <strong>본인 정보와 같아요.</strong> 본인을 타계정으로 다시 등록하면 구매양식에서 명의 확인이 꼬일 수 있어요.<br>다른 배송지로 받으려면 <strong>구매양식 배송주소에 직접</strong> 적어 주세요.");
  }
  const subs = (typeof _parseSubAccounts === "function" ? _parseSubAccounts(prof.subAccounts) : []) || [];
  if (subs.some((s, i) => i !== editIdx && sig(s && s.name, s && s.phone) === mine)) {
    return box("⚠️ <strong>이미 같은 이름·번호의 타계정이 있어요.</strong> 같은 명의는 한 번만 등록해 주세요.");
  }
  return "";
}

/** ★ 결정 222(3-3 · Codex P2) — 확인 상자를 띄운 뒤 입력칸을 고치면 상자의 안내가 낡는다. 띄울 때의 값을 기억해 두고,
 *  저장확정 때 값이 달라졌으면 저장하지 않고 상자를 새 값으로 다시 띄운다(안내도 다시 계산). */
function _inlineSubSnapshot() {
  return ["inlineSubName", "inlineSubPhone", "inlineSubIncomeName", "inlineSubJumin", "inlineSubAddr",
    "inlineSubBankName", "inlineSubBankAccount", "inlineSubAccountHolder", "inlineSubEditIdx"]
    .map((id) => (document.getElementById(id)?.value || "").trim()).join("\u0001");
}

async function saveInlineSubAccount() {
  const name = (document.getElementById("inlineSubName")?.value || "").trim();
  const phoneLast8 = (document.getElementById("inlineSubPhone")?.value || "").replace(/[^0-9]/g, "");
  const phone = "010" + phoneLast8;
  const incomeName = (document.getElementById("inlineSubIncomeName")?.value || "").trim();
  const juminDigits = (document.getElementById("inlineSubJumin")?.value || "").replace(/[^0-9]/g, "");
  const editIdx = parseInt(document.getElementById("inlineSubEditIdx")?.value || "-1", 10);

  if (!name) { showToast("이름을 입력해주세요.", "warning"); return; }
  if (phoneLast8.length !== 8) { showToast("전화번호 뒷번호 8자리를 입력해주세요.", "warning"); return; }
  if (juminDigits && juminDigits.length !== 13) { showToast("주민번호는 13자리 숫자여야 합니다.", "warning"); return; }

  // ★ 확인 단계: 입력 정보를 보여주고 확인 요청
  const phoneFormatted = phone.slice(0,3) + "-" + phone.slice(3,7) + "-" + phone.slice(7);
  const juminFormatted = juminDigits ? (juminDigits.slice(0,6) + "-" + juminDigits.slice(6)) : "(미입력)";
  const formArea = document.getElementById("inlineSubForm");
  if (!formArea) return;

  // 기존 확인창이 있으면 제거
  const existingConfirm = document.getElementById("inlineSubConfirm");
  if (existingConfirm) existingConfirm.remove();

  const confirmHtml = `
    <div id="inlineSubConfirm" style="margin-top:12px;border:2px solid #F59E0B;border-radius:10px;padding:14px;background:#FFFBEB">
      <div style="font-size:.75rem;font-weight:700;color:#92400E;margin-bottom:10px;text-align:center">📋 입력 정보를 확인해주세요</div>
      <div style="background:#fff;border-radius:8px;padding:10px 12px;margin-bottom:10px;border:1px solid #FDE68A">
        <div style="display:flex;gap:6px;margin-bottom:5px">
          <span style="font-size:.7rem;color:var(--t3);min-width:55px">이름</span>
          <span style="font-size:.8rem;font-weight:700;color:var(--t1)">${escHtml(name)}</span>
        </div>
        <div style="display:flex;gap:6px;margin-bottom:5px">
          <span style="font-size:.7rem;color:var(--t3);min-width:55px">전화번호</span>
          <span style="font-size:.8rem;font-weight:700;color:#2563EB">${escHtml(phoneFormatted)}</span>
        </div>
        <div style="display:flex;gap:6px;margin-bottom:5px">
          <span style="font-size:.7rem;color:var(--t3);min-width:55px">소득명의</span>
          <span style="font-size:.8rem;color:var(--t2)">${escHtml(incomeName || '(미입력)')}</span>
        </div>
        <div style="display:flex;gap:6px">
          <span style="font-size:.7rem;color:var(--t3);min-width:55px">주민번호</span>
          <span style="font-size:.8rem;font-weight:700;color:#DC2626">${escHtml(juminFormatted)}</span>
        </div>
      </div>
      ${_subIdentityHint(name, phone, editIdx)}
      <div style="font-size:.7rem;color:#B45309;text-align:center;margin-bottom:10px;line-height:1.5">
        이 정보가 정확히 맞는지 확인해주세요<br>
        <strong>*전화번호 오타, 주민번호 오타 확인 필수</strong>
      </div>
      <div style="display:flex;gap:8px">
        <button onclick="document.getElementById('inlineSubConfirm').remove()" style="flex:1;padding:9px 0;background:#fff;color:var(--t2);border:1.5px solid #D1D5DB;border-radius:7px;font-size:.78rem;font-weight:600;cursor:pointer">수정하기</button>
        <button onclick="confirmSaveInlineSubAccount()" style="flex:1;padding:9px 0;background:#DC2626;color:#fff;border:none;border-radius:7px;font-size:.78rem;font-weight:700;cursor:pointer">저장확정</button>
      </div>
    </div>
  `;
  formArea.insertAdjacentHTML("beforeend", confirmHtml);
  document.getElementById("inlineSubConfirm").dataset.snap = _inlineSubSnapshot();
  // 확인창으로 스크롤
  document.getElementById("inlineSubConfirm").scrollIntoView({ behavior: "smooth", block: "center" });
}

/** 타계정 저장 확정 (확인 단계 후 실행) */
async function confirmSaveInlineSubAccount() {
  const _box = document.getElementById("inlineSubConfirm");
  if (_box && _box.dataset.snap !== undefined && _box.dataset.snap !== _inlineSubSnapshot()) {
    // 확인 상자를 띄운 뒤 값이 바뀌었다 — 바뀐 값으로 다시 확인받는다(저장하지 않음).
    showToast("입력이 바뀌어 다시 확인해 주세요");
    return saveInlineSubAccount();
  }
  const name = (document.getElementById("inlineSubName")?.value || "").trim();
  const phoneLast8 = (document.getElementById("inlineSubPhone")?.value || "").replace(/[^0-9]/g, "");
  const phone = "010" + phoneLast8;
  const incomeName = (document.getElementById("inlineSubIncomeName")?.value || "").trim();
  const juminDigits = (document.getElementById("inlineSubJumin")?.value || "").replace(/[^0-9]/g, "");
  const editIdx = parseInt(document.getElementById("inlineSubEditIdx")?.value || "-1", 10);

  const auth = _getReviewerSession() || {};
  const myName = auth.name || "";
  const myPhone8 = auth.phone8 || "";
  if (!myName || !myPhone8) { showToast("세션이 만료되었습니다.", "warning"); return; }

  // ★ 결정 358 후속 — 기준 = 서버에서 받은 목록. 못 받았으면 보내지 않는다(입력값은 그대로 둔다).
  const base = _subAccountsBase();
  if (!base) { _subAccountsNotLoaded(); return; }

  // 확인창 제거
  const confirmEl = document.getElementById("inlineSubConfirm");
  if (confirmEl) confirmEl.remove();

  const subs = JSON.parse(JSON.stringify(base));
  const editOrig = (editIdx >= 0 && editIdx < base.length) ? base[editIdx] : null;   // 그사이 바뀌면 이 칸을 새 목록에서 다시 찾는다
  const newSub = {
    name,
    phone: phone.slice(0,3) + "-" + phone.slice(3,7) + "-" + phone.slice(7),
    incomeName,
    jumin: juminDigits
  };

  if (editIdx >= 0 && editIdx < subs.length) {
    subs[editIdx] = { ...subs[editIdx], ...newSub }; // 공통 아이디 등 확장 필드 보존
  } else {
    if (subs.length >= 10) { showToast("타계정은 최대 10개까지 등록 가능합니다.", "warning"); return; }
    subs.push(newSub);
  }

  const btn = document.getElementById("btnInlineSubSave");
  if (btn) { btn.disabled = true; btn.textContent = "저장 중..."; }

  try {
    const res = await gasPost({ action: "saveSubAccounts", name: myName, phone8: myPhone8,
      subAccounts: JSON.stringify(subs), baseSubAccounts: JSON.stringify(base) });
    if (res?.ok) {
      // 결정 226·388 — 본계정으로 합친 칸을 다시 넣으려 했으면 서버가 저장하지 않고 알려 준다(종전엔 「추가되었습니다」로 덮였다).
      const _folded = Number(res.foldedSkipped) > 0;
      const _why = res.message || "본계정과 같은 번호의 타계정은 본계정으로 합쳐져 있어 다시 저장하지 않았어요.";
      showToast(!_folded ? (editIdx >= 0 ? "타계정이 수정되었습니다." : "타계정이 추가되었습니다.")
        : (editIdx >= 0 ? "타계정이 수정되었습니다. " + _why : _why), _folded ? "warning" : undefined);
      _afterSubAccountsSaved(Array.isArray(res.subAccounts) ? res.subAccounts : subs);
      cancelInlineSubForm();
      // 모달 쪽도 동기화 (열려있으면)
      if (typeof _renderReviewerProfileModal === "function" && document.getElementById("reviewerProfileModal")?.style.display === "flex") {
        _renderReviewerProfileModal(window._reviewerProfile);
      }
    } else if (res?.code === "stale_sub_accounts") {
      // 쓰기 0 — 서버 안내 + 다시 불러오기. 입력한 값은 폼에 그대로 둔다(다시 [저장]만 누르면 새 목록 기준으로 저장).
      await _reloadAfterStaleSubAccounts(res);
      if (editOrig) {
        // 수정 중이던 칸은 순번이 아니라 이름·번호로 새 목록에서 다시 찾는다(엉뚱한 칸을 덮지 않게).
        const fresh = _subAccountsBase();
        const at = fresh ? fresh.findIndex((s) => _subAccountSig(s) === _subAccountSig(editOrig)) : -1;
        if (at >= 0) {
          const idxEl = document.getElementById("inlineSubEditIdx");
          if (idxEl) idxEl.value = String(at);
          const titleEl = document.getElementById("inlineSubFormTitle");
          if (titleEl) titleEl.textContent = "타계정 수정 [" + (at+1) + "]";
        } else {
          // 없어졌거나(다른 곳에서 지움·이름/번호 변경) 다시 받지 못했으면 — 옛 순번으로 엉뚱한 칸을 덮지 않게 폼을 닫는다.
          cancelInlineSubForm();
          showToast(fresh ? "수정하던 타계정이 다른 곳에서 바뀌었거나 지워졌어요. 목록을 확인한 뒤 다시 수정해 주세요."
            : "내정보를 다시 불러오지 못했어요. 잠시 뒤 목록을 확인하고 다시 수정해 주세요.", "warning");
        }
      }
    } else {
      showToast(_rvFail("저장하지 못했어요", res), "error");
    }
  } catch(e) {
    showToast(_rvFail("처리하지 못했어요", e), "error");
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "저장"; }
  }
}

/** 인라인 타계정 목록 렌더링 */
function _renderInlineSubList(subs) {
  const countEl = document.getElementById("inlineSubCount");
  if (countEl) countEl.textContent = subs.length + "/10";
  const listEl = document.getElementById("inlineSubList");
  if (!listEl) return;

  if (subs.length === 0) {
    listEl.innerHTML = '<div style="text-align:center;padding:10px;color:var(--t3);font-size:.78rem">타계정이 있다면 타계정정보를 반드시 추가하세요.</div>';
    return;
  }
  listEl.innerHTML = subs.map((sub, idx) => {
    const subJd = (sub.jumin || sub.residentNo || "").replace(/[^0-9]/g, "");
    const jDisplay = subJd.length === 13
      ? subJd.slice(0,6) + "-" + subJd.slice(6,7) + "••••••"
      : (subJd ? "등록됨" : "-");
    const secureSub = (window._secureReviewerProfile?.identities || []).filter(x => x.type === "sub")[idx] || null;
    const shoppingId = secureSub?.shoppingId || sub.shoppingId || "";
    const identityKey = secureSub?.identityKey || "";
    return `<div style="background:#F9FAFB;border:1px solid #E5E7EB;border-radius:7px;padding:8px 10px;display:flex;align-items:center;gap:8px">
      <div style="flex:1;min-width:0">
        <div style="font-size:.8rem;font-weight:700;color:var(--t1);margin-bottom:2px">[${idx+1}] ${escHtml(sub.name)} <span style="font-weight:400;color:var(--t3);font-size:.7rem">${escHtml((typeof fmtPhone==='function'?fmtPhone(sub.phone||''):sub.phone||''))}</span></div>
        <div style="font-size:.68rem;color:var(--t3)">소득명의: <span style="color:var(--t2)">${escHtml(sub.incomeName||'-')}</span> | 주민번호: <span style="color:var(--t2)">${jDisplay}</span></div>
        <div style="display:flex;gap:5px;margin-top:5px"><input id="inlineSubShoppingId_${idx}" data-identity-key="${escHtml(identityKey)}" data-saved-value="${escHtml(shoppingId)}" value="${escHtml(shoppingId)}" type="text" maxlength="200" placeholder="쇼핑 아이디" style="min-width:0;flex:1;padding:5px 7px;border:1px solid #D1D5DB;border-radius:6px;font-size:.72rem"><button onclick="_saveIdentityShoppingId(${idx + 1})" style="padding:4px 8px;border:1px solid #93C5FD;border-radius:6px;background:#EFF6FF;color:#2563EB;font-size:.65rem;font-weight:700">저장</button></div>
      </div>
      <div style="display:flex;gap:4px;flex-shrink:0">
        <button onclick="editInlineSubAccount(${idx})" style="padding:3px 7px;background:#EFF6FF;color:#2563EB;border:1.5px solid #93C5FD;border-radius:6px;font-size:.65rem;font-weight:700;cursor:pointer">수정</button>
        <button onclick="deleteInlineSubAccount(${idx})" style="padding:3px 7px;background:#FEF2F2;color:#DC2626;border:1.5px solid #FECACA;border-radius:6px;font-size:.65rem;font-weight:700;cursor:pointer">삭제</button>
      </div>
    </div>`;
  }).join("");

  // 10개 도달 시 추가 버튼 비활성화
  const addBtn = document.getElementById("btnInlineAddSub");
  if (addBtn) addBtn.disabled = subs.length >= 10;
}

/** ── 주문카드 추가 ── */
/* ══════════════════════════════════════════════════════
   구매한 상품 선택 (2026-10-02 사용자 확정 B안)
   ──────────────────────────────────────────────────────
   구매양식 링크로 들어온 리뷰어는 상품을 고를 곳이 없어, 상품이 여럿인 작업에서 표에 미리 적힌
   상품이 그대로 남았다(고양이사료 51건 중 37건 불일치). 캡처를 올리면 서버가 읽은 상품을 그 작업
   상품 중 하나로 짝지어(productLabel) 미리 골라 두고, 리뷰어는 확인만 한다.
   ★ 선택지·짝짓기는 서버 단일 출처(listProductChoices·resolveProductLabel) — 여기엔 규칙 사본이 없다.
   ★ 처음엔 아무것도 고르지 않는다(1번 자동 선택 = 이번 사고의 재현).
   ★ 참여형 공고 화면(embed)·배치·네이버+쿠팡 모드는 대상 아님 — 상품은 홀드가 정한다.
   ★ onclick 에 상품명을 넣지 않는다 — 인덱스만(위임 리스너).
   ══════════════════════════════════════════════════════ */
const _OFP = { products: [], pick: {}, ai: {}, aiDone: {}, capName: {}, capOpt: {}, open: {}, bound: false };

function _ofpActive() {
  return _OFP.products.length >= 2 && !_EMBED_CTX && !_BATCH && !window._ncMode && !_PREVIEW_MODE;
}

async function _ofpLoad(sheetId, tabName) {
  _OFP.products = [];
  if (_EMBED_CTX || !sheetId || !tabName) return;
  try {
    const qs = new URLSearchParams({ sheetId, tabName }).toString();
    const r = await fetch(API_BASE_URL + "/api/tab/product-choices?" + qs);
    const j = await r.json();
    _OFP.products = (j && j.ok && Array.isArray(j.products)) ? j.products.map(x => String(x || "")).filter(Boolean) : [];
  } catch (e) {
    console.warn("[상품 선택] 선택지 조회 실패 — 종전 화면 유지:", e.message);
    _OFP.products = [];
  }
  _orderCardIds.forEach(_ofpRender);
}

function _ofpOnExtracted(cid, label, rawName, rawOption) {
  _OFP.capName[cid] = rawName || "";
  _OFP.capOpt[cid] = rawOption || "";   // ★ 결정 230: 캡처의 옵션 글자(사이즈·색상) — 참여 공고 제출 때 서버가 고른 상품과 대조
  _OFP.aiDone[cid] = true;
  const ok = label && _OFP.products.indexOf(label) >= 0 ? label : "";
  _OFP.ai[cid] = ok;
  // 리뷰어가 이미 직접 골랐으면 덮지 않는다(사람이 정한 값)
  if (ok && !_OFP.pick[cid]) { _OFP.pick[cid] = ok; _OFP.open[cid] = false; }
  _ofpRender(cid);
  if (_OFP.pick[cid] === ok && typeof _optionFullOnPick === "function") _optionFullOnPick(ok);   // ★ 결정 252: 캡처로 골라 둔 상품이 정원이 찼으면 안내
}

function _ofpOnCaptureCleared(cid) {
  if (_OFP.pick[cid] && _OFP.pick[cid] === _OFP.ai[cid]) delete _OFP.pick[cid];
  delete _OFP.ai[cid]; delete _OFP.aiDone[cid]; delete _OFP.capName[cid]; delete _OFP.capOpt[cid]; delete _OFP.open[cid];
  _ofpRender(cid);
}

/* ★ 결정 260 — 필수 배송메세지로 막힌 횟수(같은 작업·같은 주문번호). 두 번째부터 「직원 확인 요청」을 고를 수 있다.
   새로고침해도 이어지도록 sessionStorage 에 둔다(못 쓰면 메모리만 — 그래도 횟수는 센다). */
const _RDM_MEM = {};
function _rdmBump(tabName, orderNum) {
  const key = "rdm:" + String(tabName || "") + "|" + String(orderNum || "").replace(/[^0-9A-Za-z]/g, "");
  let n = (_RDM_MEM[key] || 0);
  try { n = Math.max(n, parseInt(sessionStorage.getItem(key) || "0", 10) || 0); } catch (_) {}
  n += 1;
  _RDM_MEM[key] = n;
  try { sessionStorage.setItem(key, String(n)); } catch (_) {}
  return n;
}

/* ★ 결정 230 — 「잘못 구매한 것 같아요」 확인 창(사용자 확정 2026-10-12: 고른 상품과 다른 상품을 샀으면 제출 불가).
   서버가 PRODUCT_MISMATCH(캡처 속 상품 ≠ 참여할 때 고른 상품)를 돌려주면 띄운다. 리뷰어가 고른 키를 돌려주고, 닫으면 null.
   · 「고른 상품을 샀어요」 → 그 키로 다시 제출(서버가 접수하고 담당자 확인용 기록을 남긴다)
   · 「캡처대로 다른 상품을 샀어요」 → 창 안에서 바로 "잘못 구매 · 제출할 수 없어요" 경고를 보이고, 그 키로 다시 보내
     **서버가 막는다**(PRODUCT_WRONG_PURCHASE — 화면을 믿지 않는다 · 담당자 확인용 기록).
   ★ 선택지는 서버가 준 두 개뿐 — 화면이 다른 값을 지어내지 않는다.
   ★ 참여 공고 화면 안(iframe — 내용 높이만큼 길어진다)에서는 화면 고정 창이 틀 한가운데(화면 밖)에 그려진다 →
     지금 보이는 자리에 놓는다(결정 399 공용 _ofFramePlace — 옛 _pmvPlace 사본 폐기 · 코드리뷰).
   ★ 결정 236 ④ mode="recheck" — 서버가 PRODUCT_PRICE_RECHECK("고른 상품이 맞다"고 했는데 결제금액이 다른 상품 가격)를
     돌려주면 같은 창으로 한 번 더 묻는다: "○○를 주문했다고 하셨지만 결제금액 N원은 △△ 결제금액이에요".
     닫기 = 「다시 확인할게요」(제출 안 함) · 고른 상품 = 다시 확인하고도 맞다(priceRecheckAck → 접수 + 담당자 확인 기록) ·
     금액이 같은 상품 = 잘못 구매(서버가 막는다). */
function _pmvAsk(res, orderNo, mode) {
  return new Promise((resolve) => {
    const cap = (res && res.captured) || {}, cho = (res && res.chosen) || {};
    if (!cap.key || !cho.key) { resolve(null); return; }
    const esc = (v) => (typeof escHtml === "function" ? escHtml(String(v || "")) : String(v || "").replace(/[&<>"']/g, ""));
    const choL = cho.label || cho.key, capL = cap.label || cap.key;
    const recheck = mode === "recheck";
    const qtyMode = mode === "qty";   // ★ 결정 289 ③-다: 고른 개수 ≠ 결제금액의 개수
    const paidTxt = esc(Number(res.paid || 0).toLocaleString("ko-KR"));
    const ov = document.createElement("div");
    ov.className = "modal-overlay pmv-overlay";
    ov.setAttribute("role", "dialog"); ov.setAttribute("aria-modal", "true"); ov.setAttribute("aria-labelledby", "pmvTitle");
    const opts = qtyMode
      ? [{ key: cho.key, label: choL + " 샀어요", tag: "참여할 때 고른 개수", wrong: false },
         { key: cap.key, label: capL + " 샀어요", tag: "결제금액이 같은 개수", wrong: true }]
      : [{ key: cho.key, label: choL, tag: "참여할 때 고른 상품", wrong: false },
         { key: cap.key, label: capL, tag: (recheck || res.basis === "price") ? "결제금액이 같은 상품" : "캡처에 보이는 상품", wrong: true }];
    ov.innerHTML =
      '<div class="modal-box pmv-box"><div class="modal-header pmv-head"><h3 id="pmvTitle">' + (orderNo ? orderNo + "번째 주문 · " : "")
      + (recheck ? '결제금액을 다시 확인해 주세요' : qtyMode ? '구매 개수를 확인해 주세요' : '잘못 구매한 것 같아요') + '</h3></div>'
      + '<div class="modal-body">'
      + (qtyMode
          ? '<p class="pmv-lead">참여할 때 <b>' + esc(choL) + '</b>를 고르셨는데, 결제금액 <b class="pmv-cap">' + paidTxt + '원</b>은 <b class="pmv-cap">' + esc(capL) + '</b> 결제금액이에요.</p>'
          : recheck
          ? '<p class="pmv-lead"><b>' + esc(choL) + '</b>를 주문했다고 하셨지만, 결제금액 <b class="pmv-cap">' + paidTxt + '원</b>은 <b class="pmv-cap">' + esc(capL) + '</b> 결제금액이에요. 잘못 구매한 것으로 보여요.</p>'
          : res.basis === "price"
          ? '<p class="pmv-lead">캡처의 결제금액 <b class="pmv-cap">' + paidTxt + '원</b>이 참여할 때 고른 <b>' + esc(choL) + '</b>가 아니라 <b class="pmv-cap">' + esc(capL) + '</b> 가격과 같아요.</p>'
          : '<p class="pmv-lead">참여할 때 고른 상품은 <b>' + esc(choL) + '</b>인데, 올린 주문 캡처에는 <b class="pmv-cap">' + esc(capL) + '</b>(으)로 보여요.</p>')
      + '<p class="pmv-q">' + (qtyMode ? '주문 내역을 확인하고, 실제로 산 개수를 골라 주세요.' : recheck ? '주문 내역을 다시 확인하고, 실제로 산 상품을 골라 주세요.' : '실제로 산 상품을 골라 주세요.') + '</p>'
      + '<div class="ofp-list pmv-list" role="radiogroup" aria-labelledby="pmvTitle">'
      + opts.map((o, k) => '<button type="button" class="ofp-opt' + (o.wrong ? ' pmv-wrong-opt' : '') + '" role="radio" aria-checked="false" data-pmv="' + k + '">'
          + '<span class="ofp-radio"></span><span class="ofp-nm">' + esc(o.label) + '</span><span class="ofp-match">' + o.tag + '</span></button>').join("")
      + '</div>'
      + '<div class="pmv-warn" role="alert" hidden><b>잘못 구매한 주문이에요.</b> ' + (qtyMode ? '참여할 때 고른 개수와 다르게 사서' : '참여할 때 고른 상품과 다른 상품을 사서') + ' 이 주문은 제출할 수 없어요. 담당자에게 문의해 주세요.</div>'
      + '<p class="pmv-note">' + (qtyMode
          ? '할인·쿠폰 때문에 금액만 같은 것이고 고른 개수를 샀다면 그대로 제출돼요. 담당자가 결제금액을 확인합니다.'
          : recheck
          ? '할인·쿠폰 때문에 금액만 같은 것이고 고른 상품이 맞다면 그대로 제출돼요. 담당자가 결제금액을 확인합니다.'
          : '캡처를 잘못 읽은 것이라면 참여할 때 고른 상품을 골라 주세요.') + '</p>'
      + '<div class="modal-actions"><button type="button" class="btn-ghost" data-pmv-cancel>' + (recheck ? '다시 확인할게요' : '취소') + '</button>'
      + '<button type="button" class="btn-primary" data-pmv-ok disabled>제출</button></div>'
      + '</div></div>';
    let sel = -1, done = false;
    const okBtn = ov.querySelector("[data-pmv-ok]"), warn = ov.querySelector(".pmv-warn"), note = ov.querySelector(".pmv-note");
    const finish = (v) => { if (done) return; done = true; try { ov.remove(); } catch (_) {} document.removeEventListener("keydown", onKey); resolve(v); };
    const onKey = (e) => { if (e.key === "Escape") finish(null); };
    ov.addEventListener("click", (e) => {
      const b = e.target.closest("[data-pmv]");
      if (b) {
        sel = Number(b.getAttribute("data-pmv"));
        ov.querySelectorAll("[data-pmv]").forEach(x => x.setAttribute("aria-checked", x === b ? "true" : "false"));
        const wrong = opts[sel].wrong;
        warn.hidden = !wrong; note.hidden = wrong;
        okBtn.disabled = false;
        okBtn.textContent = wrong ? "확인 (제출 안 됨)" : (recheck ? "이 상품이 맞아요 · 제출" : qtyMode ? "이 개수가 맞아요 · 제출" : "제출");
        okBtn.classList.toggle("pmv-btn-stop", wrong);
        // 페이지 공통 버튼 규칙(!important)이 이기지 않게 색은 그 자리에서 직접 준다
        if (wrong) okBtn.style.setProperty("background", "#d92d20", "important"); else okBtn.style.removeProperty("background");
        ov.querySelectorAll("[data-pmv] .ofp-radio").forEach((r, k) => {
          if (k === sel && wrong) { r.style.setProperty("background", "#d92d20", "important"); r.style.setProperty("border-color", "#d92d20", "important"); }
          else { r.style.removeProperty("background"); r.style.removeProperty("border-color"); }
        });
        return;
      }
      if (e.target.closest("[data-pmv-cancel]") || e.target === ov) { finish(null); return; }
      if (e.target.closest("[data-pmv-ok]") && sel >= 0) finish(opts[sel].key);
    });
    document.addEventListener("keydown", onKey);
    document.body.appendChild(ov);
    _ofFramePlace(ov);
    const first = ov.querySelector("[data-pmv]"); if (first) first.focus({ preventScroll: true });
  });
}

function _ofpRender(cid) {
  const box = document.getElementById(cid + "_prodPick");
  if (!box) return;
  if (!_ofpActive()) { box.hidden = true; box.innerHTML = ""; return; }
  if (!_OFP.bound) {
    _OFP.bound = true;
    document.addEventListener("click", function (ev) {
      const b = ev.target && ev.target.closest ? ev.target.closest("[data-ofp-cid]") : null;
      if (!b) return;
      const c = b.getAttribute("data-ofp-cid");
      if (b.hasAttribute("data-ofp-more")) { _OFP.open[c] = true; _ofpRender(c); return; }
      const i = Number(b.getAttribute("data-ofp-i"));
      if (!(i >= 0) || !_OFP.products[i]) return;
      _OFP.pick[c] = _OFP.products[i];
      _ofpRender(c);
      if (typeof _optionFullOnPick === "function") _optionFullOnPick(_OFP.pick[c]);   // ★ 결정 252: 정원 찬 상품이면 안내
    });
  }
  const P = _OFP.products, pick = _OFP.pick[cid] || "", ai = _OFP.ai[cid] || "";
  const icoOk = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="7" stroke="currentColor" stroke-width="1.5"/><path d="M5 8.2l2 2 4-4.4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const icoMiss = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="7" stroke="currentColor" stroke-width="1.5"/><path d="M8 4.5v4.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><circle cx="8" cy="11.2" r=".9" fill="currentColor"/></svg>';
  const row = (i) => {
    const on = P[i] === pick;
    return '<button type="button" class="ofp-opt" role="radio" aria-checked="' + (on ? "true" : "false") + '" data-ofp-cid="' + cid + '" data-ofp-i="' + i + '">'
      + '<span class="ofp-radio" aria-hidden="true"></span><span class="ofp-nm">' + _safeText(P[i]) + '</span>'
      // ★ 결정 252: 정원이 찬 상품은 "모집 끝" — 골라도 접수되지 않는다(서버도 거절)
      + (typeof _optionFullIs === "function" && _optionFullIs(P[i]) ? '<span class="ofp-match ofp-full" style="background:#FEE2E2;color:#B91C1C">모집 끝</span>' : "")
      + (ai && P[i] === ai ? '<span class="ofp-match">캡처와 일치</span>' : "") + "</button>";
  };
  let h = '<div class="ofp-lbl">구매한 상품 <span class="ofp-req">필수</span></div>';
  const collapsed = ai && pick === ai && !_OFP.open[cid];
  if (collapsed) {
    h += '<div class="ofp-read ok">' + icoOk + "<span>캡처에서 상품을 찾아 골라 두었어요. 맞는지 확인해주세요.</span></div>";
    h += '<div class="ofp-list" role="radiogroup" aria-label="구매한 상품">' + row(P.indexOf(ai)) + "</div>";
    h += '<button type="button" class="ofp-more" data-ofp-cid="' + cid + '" data-ofp-more="1">다른 상품을 샀어요</button>';
  } else {
    if (_OFP.aiDone[cid] && !ai) h += '<div class="ofp-read miss">' + icoMiss + "<span>캡처에서 상품명을 찾지 못했어요. 산 상품을 골라주세요.</span></div>";
    else if (!_OFP.aiDone[cid] && !pick) h += '<div class="ofp-hint">구매캡처를 올리면 산 상품을 찾아 골라 드려요.</div>';
    h += '<div class="ofp-list" role="radiogroup" aria-label="구매한 상품">' + P.map((_, i) => row(i)).join("") + "</div>";
    if (ai && pick && pick !== ai) h += '<div class="ofp-hint">캡처와 다르게 고르면 담당자에게 표시됩니다.</div>';
  }
  box.innerHTML = h;
  box.hidden = false;
}

function addOrderCard() {
  if (_orderCardIds.length >= MAX_ORDER_CARDS) {
    showToast("최대 " + MAX_ORDER_CARDS + "건까지만 추가할 수 있습니다.", "warning");
    return;
  }
  const cid = _newCardId();
  const idx = _orderCardIds.length;
  _orderCardIds.push(cid);
  _cardAiState[cid] = { abortCtrl: null, countdownId: null, lastBase64: "", lastMime: "", extracted: null };

  const wrap = document.getElementById("ofOrderCardsWrap");
  const tmp = document.createElement("div");
  tmp.innerHTML = _buildOrderCardHtml(cid, idx);
  const cardEl = tmp.firstElementChild;
  wrap.appendChild(cardEl);

  // 2번째~: 체크박스 동기화 초기값 설정
  if (idx > 0) { _syncSharedInfoToCard(cid); }

  // ★ v9.14: 소득신고 모드면 카드 incomeBlock 표시
  _onCardAddedIncome(cid, idx);

  if (_activeIdentityContext) {
    _renderSavedOrderInfoPickers();
    _renderSavedDelivery();
  }

  _updateCardCountBadge();
  _ofpRender(cid);
  // 스크롤 — 주문 칸이 탭으로 넘어가면(결정 353) 탭 줄로
  // ★ 결정 416 — 공고 화면 틀(embed) 안의 첫 주문 칸은 화면을 옮기지 않는다. 틀 안 scrollIntoView 는 부모 공고 화면까지 움직여
  //   참여 직후 새 단계 맨 위(남은 시간·상품·작업 내용)를 지나 주문 칸을 위쪽 띠 밑(화면 맨 위)에 붙였다 — 자리는 부모가 정한다.
  //   리뷰어가 더한 칸(두 번째부터)·직접 연 구매양식은 종전 그대로.
  if (idx === 0 && _EMBED_CTX && window.parent !== window) return;
  setTimeout(() => (document.getElementById("ofCardTabs") && !document.getElementById("ofCardTabs").hidden ? document.getElementById("ofCardTabs") : cardEl).scrollIntoView({ behavior: "smooth", block: "start" }), 100);
}

/** ── 주문카드 삭제 ── */
function removeOrderCard(cid) {
  if (_orderCardIds.length <= 1) return; // 첫 번째는 삭제 불가
  // AI 진행중이면 중단
  const st = _cardAiState[cid];
  if (st) { if (st.abortCtrl) st.abortCtrl.abort(); if (st.countdownId) clearInterval(st.countdownId); }
  delete _cardAiState[cid];
  _orderCardIds = _orderCardIds.filter(id => id !== cid);

  const el = document.getElementById(cid);
  if (el) el.remove();
  _updateCardCountBadge();
  if (typeof _ofPhChanged === "function") _ofPhChanged(cid);   // ★ 결정 427 — 지운 카드의 사진·「다시 넣어 주세요」도 거둔다
}

/** ── 공유 토글 (주문자/은행/예금주 동일 사용) ── */
function toggleSameInfo(cid) {
  const chk = document.getElementById(cid + "_sameChk");
  if (!chk) return;
  if (chk.checked) {
    _syncSharedInfoToCard(cid);
    _lockSharedFields(cid, true);
  } else {
    _lockSharedFields(cid, false);
  }
}

/** ── 1번 카드 값을 N번 카드에 복사 + 초록 AI 추출 색상 적용 ── */
function _syncSharedInfoToCard(cid) {
  const firstCid = _orderCardIds[0];
  if (!firstCid) return;
  // 주문자
  const firstOrderer = document.getElementById("of_orderer")?.value || "";
  const targetOrderer = document.getElementById(cid + "_orderer");
  if (targetOrderer) { targetOrderer.value = firstOrderer; _markCopied(targetOrderer, !!firstOrderer); }
  // 은행
  const firstBank = document.getElementById("of_bank")?.value || "";
  const targetBank = document.getElementById(cid + "_bank");
  if (targetBank) { targetBank.value = firstBank; _markCopied(targetBank, !!firstBank); }
  // 계좌
  const firstAccount = document.getElementById("of_account")?.value || "";
  const targetAccount = document.getElementById(cid + "_account");
  if (targetAccount) { targetAccount.value = firstAccount; _markCopied(targetAccount, !!firstAccount); }
  // 예금주
  const firstDepositor = document.getElementById("of_depositor")?.value || "";
  const targetDepositor = document.getElementById(cid + "_depositor");
  if (targetDepositor) { targetDepositor.value = firstDepositor; _markCopied(targetDepositor, !!firstDepositor); }
}

/** ── 복사된 필드에 초록 반영 표시 (혼동으로 말하여 ai-filled 공유) ── */
function _markCopied(el, haVal) {
  if (!el) return;
  if (haVal) { el.classList.add("ai-filled"); }
  else { el.classList.remove("ai-filled"); }
}

/** ── 공유 필드 잠금/해제 ── */
function _lockSharedFields(cid, lock) {
  ["ordererWrap","bankWrap"].forEach(suffix => {
    const el = document.getElementById(cid + "_" + suffix);
    if (!el) return;
    if (lock) {
      el.classList.add("ofc-same-fields-locked");
      // readonly + 초록 반영 표시
      [cid+"_orderer",cid+"_bank",cid+"_account",cid+"_depositor"].forEach(fid => {
        const f = document.getElementById(fid);
        if (f) {
          f.setAttribute("readonly","");
          f.style.background="";
          f.style.color="";
          // 값이 있으면 초록(ai-filled) 표시
          if (f.value) f.classList.add("ai-filled");
        }
      });
    } else {
      el.classList.remove("ofc-same-fields-locked");
      [cid+"_orderer",cid+"_bank",cid+"_account",cid+"_depositor"].forEach(fid => {
        const f = document.getElementById(fid);
        if (f) {
          f.removeAttribute("readonly");
          f.style.background="";
          f.style.color="";
          f.classList.remove("ai-filled", "ai-locked");
          f.readOnly = false;
        }
      });
    }
  });
}

/** ── 제출 직전 2번째~ 카드 공유 값 최종 동기화 ── */
function _syncAllSharedBeforeSubmit() {
  _orderCardIds.forEach((cid, idx) => {
    if (idx === 0) return;
    const chk = document.getElementById(cid + "_sameChk");
    if (chk && chk.checked) _syncSharedInfoToCard(cid);
  });
}

/* ══════════════════════════════════
   카드별 AI 이미지 처리
   ══════════════════════════════════ */

function onCardImgSelected(input, cid) {
  if (!input.files || !input.files[0]) return;
  _takeCardImgFiles([...input.files], cid);
}

/* 결정 288 — 사진 칸 하나에서 **한 번에 두 장까지** 받는다(사용자 요청 2026-10-16: 별도 추가 버튼 없이).
   고른 순서대로 첫 장 = 주인공(명의 확인·주문번호·금액) · 둘째 장 = 보탬(배송메세지 등). 세 장 이상이면 앞의 두 장만. */
function _takeCardImgFiles(files, cid) {
  const imgs = (files || []).filter(f => f && String(f.type || "").startsWith("image/"));
  if (!imgs.length) { showToast("이미지 파일만 업로드 가능합니다.", true); return; }
  if (imgs.length > 2) showToast("구매캡처는 최대 2장까지 올릴 수 있어 앞의 두 장만 받았습니다.");
  removeCardImg2(cid);
  if (imgs[0].size > 10 * 1024 * 1024) { showToast("이미지 크기는 10MB 이하여야 합니다.", true); return; }   // 첫 장이 거부되면 둘째 장도 받지 않는다
  // 둘째 장 판독은 첫 장 판독이 끝난 뒤에 — 그래야 첫 장에서 읽은 주문번호에 배송메세지 서명을 묶을 수 있다.
  if (imgs[1]) _setCardImg2(imgs[1], cid, { deferAi: true });
  const chain = _processCardImgFile(imgs[0], cid).then(() => {
    const st = _cardAiState[cid];
    if (st && st.img2 && !st.img2.memoToken && !st.img2.busy && !st.img2.tried) return _callCardExtractAi2(cid);
    if (st && st.img2 && st.img2.pending) return st.img2.pending;
  });
  // 제출이 기다릴 수 있게 남긴다 — 첫 장 판독 → 2장째 판독이 끝나기 전에 제출하면 2장째 배송메세지 서명이 빠진다(코드리뷰).
  if (imgs[1] && _cardAiState[cid]) _cardAiState[cid].img2Chain = chain;
}

function onCardImgDrop(e, cid) {
  e.preventDefault();
  const zone = document.getElementById(cid + "_imgZone");
  if (zone) zone.classList.remove("drag-over");
  const files = [...(e.dataTransfer?.files || [])];
  if (!files.length) { showToast("이미지 파일만 업로드 가능합니다.", true); return; }
  _takeCardImgFiles(files, cid);
}

function removeCardImg(cid) {
  _ofHideCaptureView(cid);
  const st = _cardAiState[cid];
  if (st) { if (st.abortCtrl) { st.abortCtrl.abort(); st.abortCtrl = null; } if (st.countdownId) { clearInterval(st.countdownId); st.countdownId = null; } st.analysisRequestId=(Number(st.analysisRequestId)||0)+1; st.lastBase64=""; st.lastMime=""; st.extracted=null; st.proofExtracted=null; st.extractToken=""; st.imageHash=""; st.deliveryMemoToken=""; st.priceParts=null; st.priceNote=""; st.approvalToken=""; st.priorApprovalToken=""; st.reviewToken=""; st.matchError=false; }
  if (st) { st.identityBusy = false; st.identityStatus = ""; st.identityCanManual = false; st.identityChecks = []; st.identityReasonCodes = []; st.savedIdentitySelections = {}; }
  _resetSavedIdentityPickerLabels(cid);
  _syncSubmissionIdentityAction();
  _ofpOnCaptureCleared(cid);
  removeCardImg2(cid); { const b2 = document.getElementById(cid + "_img2Box"); if (b2) b2.style.display = "none"; }   // 결정 288: 첫 장을 빼면 2장째도 함께 뺀다(2장째만 남는 주문을 만들지 않는다)
  { const a2 = document.getElementById(cid + "_img2Add"); if (a2) a2.style.display = "none"; }   // 결정 300: 첫 장이 없으면 「배송메세지 사진 추가」도 숨긴다
  const inp  = document.getElementById(cid + "_imgInput");  if (inp) inp.value = "";
  const prev = document.getElementById(cid + "_imgPreview"); if (prev) { prev.style.display="none"; document.getElementById(cid+"_imgThumb").src=""; }
  const zone = document.getElementById(cid + "_imgZone");   if (zone) zone.style.display = "";
  document.getElementById(cid+"_aiLoading").classList.remove("show");
  document.getElementById(cid+"_aiResult").classList.remove("show");
  document.getElementById(cid+"_aiError").style.display = "none";
  const identityStatus = document.getElementById(cid+"_identityStatus"); if (identityStatus) { identityStatus.style.display = "none"; identityStatus.innerHTML = ""; }
  const identityPanel = document.getElementById("orderIdentityAction");
  if (identityPanel?.dataset.cid === cid) { identityPanel.style.display = "none"; identityPanel.dataset.cid = ""; }
  // ★ ai-locked 필드 잠금 해제 헬퍼
  function _unlockAiField(fid) {
    const f = document.getElementById(fid);
    if (!f) return;
    f.classList.remove("ai-filled", "ai-locked");
    f.readOnly = false;
    f.removeAttribute("aria-readonly");
    f.removeAttribute("tabindex");
    f.style.paddingRight = "";
    // 자물쇠 배지 제거
    const badge = f.parentElement?.querySelector(".ai-lock-badge");
    if (badge) badge.remove();
    if (f.parentElement) f.parentElement.style.position = "";
  }
  [cid+"_recipient", cid+"_phone", cid+"_address",
   cid+"_orderNumber", cid+"_price"].forEach(_unlockAiField);
  _setPriceNote(cid, "");
  _addrState(cid).aiValue = null; _syncAddressTools(cid, false);
  // oninput 핸들러 복원 (price)
  const priceEl = document.getElementById(cid+"_price");
  if (priceEl) priceEl.setAttribute("oninput", `formatPriceInput(this);this.classList.remove('ai-filled');this.dataset.userEdited='1';_ofClearError('${cid}_price')`);
  if (typeof _ofPhChanged === "function") _ofPhChanged();   // ★ 결정 427
}

/* ══ 결정 288: 구매캡처 2장째(선택) ═══════════════════════════════════════════
   ★ 첫 장이 주인공이다 — 명의 확인·주문번호·결제금액 자동 입력은 종전대로 첫 장만 본다.
   ★ 2장째는 첫 장에 없는 정보만 보탠다: 배송메세지(서버 서명 · 주문번호에 묶임), 상품명(첫 장에서 못 읽었을 때만).
   ★ 판독이 실패해도 사진은 함께 제출된다(증빙 · 제출물 미리보기 2/2). */
function _setCardImg2(file, cid, opts = {}) {
  if (!file) return;
  if (!String(file.type || "").startsWith("image/")) { showToast("이미지 파일만 업로드 가능합니다.", true); return; }
  if (file.size > 10 * 1024 * 1024) { showToast("2장째 이미지가 10MB를 넘어 받지 않았습니다.", true); return; }
  const st = _cardAiState[cid]; if (!st) return;
  const reader = new FileReader();
  reader.onload = (ev) => {
    const dataUrl = ev.target.result;
    // 결정 300 — 첫 장과 똑같은 사진은 두 번째 사진으로 받지 않는다(배송메세지 화면을 따로 찍어야 한다).
    if (opts.rejectSameAsFirst && st.lastBase64 && String(dataUrl).split(",")[1] === st.lastBase64) {
      showToast("첫 번째 사진과 같은 사진이에요. 배송지·배송메세지가 보이는 화면을 따로 찍어 올려 주세요.", true); return;
    }
    _clearImg2Product(cid, st.img2);   // 바꾸기 전 2장째가 채운 상품 값은 같이 뺀다
    st.img2 = { dataUrl, mime: file.type || "image/jpeg", memoToken: "", capture2Token: "", req: ((st.img2 && st.img2.req) || 0) + 1, busy: false };
    const ad = document.getElementById(cid + "_img2Add"); if (ad) ad.style.display = "none";
    const th = document.getElementById(cid + "_img2Thumb"); if (th) th.src = dataUrl;
    const pv = document.getElementById(cid + "_img2Preview"); if (pv) pv.style.display = "flex";
    const bx = document.getElementById(cid + "_img2Box"); if (bx) bx.style.display = "";
    if (typeof _ofPhChanged === "function") _ofPhChanged();   // ★ 결정 427
    if (opts.deferAi) { const lb = document.getElementById(cid + "_img2Label"); if (lb) lb.textContent = "2장째 · 첫 장 확인 뒤 읽습니다"; }
    else _callCardExtractAi2(cid);
  };
  reader.readAsDataURL(file);
}

function removeCardImg2(cid) {
  const st = _cardAiState[cid];
  if (st) { _clearImg2Product(cid, st.img2); st.img2 = null; }
  const th = document.getElementById(cid + "_img2Thumb"); if (th) th.src = "";
  const pv = document.getElementById(cid + "_img2Preview"); if (pv) pv.style.display = "none";
  const bx = document.getElementById(cid + "_img2Box"); if (bx) bx.style.display = "none";
  const lb = document.getElementById(cid + "_img2Label"); if (lb) lb.textContent = "2장째 첨부됨";
  if (st && st.rdmNeedImg2) _rdmNeedImg2(cid);
  if (typeof _ofPhChanged === "function") _ofPhChanged();   // ★ 결정 427 — 사진을 뺐다(남은 사진이 없으면 떠나기 전 확인을 끈다)
}

/* ★ 결정 300 — 필수 배송메세지가 확인되지 않아 막힌 주문 칸에만 「배송메세지 사진 추가」 버튼을 보인다
   (평소에는 두 장을 한 번에 고르는 종전 방식 그대로 — 결정 288). 첫 장이 있고 두 번째 장이 없을 때만. */
function _rdmNeedImg2(cid) {
  const st = _cardAiState[cid]; if (!st) return;
  st.rdmNeedImg2 = true;
  if (st.img2 || !st.lastBase64) return;
  const ad = document.getElementById(cid + "_img2Add"); if (ad) ad.style.display = "flex";
}
function onCardImg2AddSelected(input, cid) {
  const f = input.files && input.files[0];
  input.value = "";
  if (!f) return;
  const st = _cardAiState[cid];
  if (!st || !st.lastBase64) { showToast("구매캡처(첫 번째 사진)를 먼저 올려 주세요.", true); return; }
  _setCardImg2(f, cid, { rejectSameAsFirst: true });
}

/* 2장째가 채운 상품명·옵션·자동 선택을 거둔다(코드리뷰) — 뺀 사진이 저장될 상품을 정하거나 상품 불일치 확인을 띄우면 안 된다.
   ★ 그 뒤 첫 장이 다시 읽혀 제 값을 넣었으면(값이 달라졌으면) 건드리지 않는다 · 리뷰어가 직접 고른 상품은 남긴다. */
function _clearImg2Product(cid, img) {
  if (!img || !img.gaveName || _OFP.capName[cid] !== img.gaveName) return;
  if (_OFP.pick[cid] && _OFP.pick[cid] === _OFP.ai[cid]) delete _OFP.pick[cid];
  _OFP.capName[cid] = ""; _OFP.capOpt[cid] = ""; _OFP.ai[cid] = "";
  _ofpRender(cid);
}

/* 판독이 도는 동안의 약속을 2장째에 붙여 둔다 — 제출이 끝날 때까지 기다린다(submitOrderForm). */
function _callCardExtractAi2(cid) {
  const img = _cardAiState[cid] && _cardAiState[cid].img2;
  const p = _callCardExtractAi2Run(cid);
  if (img) { img.pending = p; p.catch(() => {}).then(() => { if (img.pending === p) img.pending = null; }); }
  return p;
}

async function _callCardExtractAi2Run(cid) {
  const st = _cardAiState[cid]; const img = st && st.img2; if (!img || !img.dataUrl) return;
  const req = img.req;
  const lb = document.getElementById(cid + "_img2Label");
  const say = (t) => { if (lb && st.img2 === img && img.req === req) lb.textContent = t; };
  // 결정 300(Codex P2) — 두 장 한 번에 고를 때도 첫 장과 같은 사진은 두 번째 사진으로 받지 않는다(같은 캡처 두 장으로 직원 확인 요청을 여는 것을 막음).
  if (st.lastBase64 && String(img.dataUrl).split(",")[1] === st.lastBase64) {
    removeCardImg2(cid);
    showToast("두 번째 사진이 첫 번째와 같은 사진이라 뺐어요. 배송지·배송메세지가 보이는 화면을 따로 찍어 올려 주세요.", true);
    return;
  }
  img.busy = true; img.tried = true; say("2장째 · AI 확인 중…");
  const ctx = window._orderFormCtx || {};
  // 첫 장에서 AI 가 읽은 주문번호를 먼저(입력칸은 그다음) — 입력칸의 옛 값에 묶이면 제출 때 번호가 달라 배송메세지가 버려진다.
  const orderHint = String(st.extracted?.orderNumber || document.getElementById(cid + "_orderNumber")?.value || "").trim();
  let json = null;
  try {
    json = await gasPostUpload({ action: "extractOrderImage", imageBase64: img.dataUrl.split(",")[1], mimeType: img.mime,
      sheetId: ctx.sheetId || "", tabName: ctx.tabName || "", captureIndex: 2, orderNumberHint: orderHint }, 35000);
  } catch (_) { json = null; }
  if (st.img2 !== img || img.req !== req) return;   // 그 사이 바꾸거나 뺐다
  img.busy = false;
  img.capture2Token = (json && json.capture2Token) || "";   // 결정 300 — 판독을 못 해도 서버가 받았으면 있다
  if (json && json._transport) { say("2장째 · 사진을 서버로 보내지 못했어요 — 연결을 확인하고 이 사진을 빼고 다시 올려 주세요"); return; }
  if (!json || !json.ok) { say("2장째 첨부됨 · 내용은 읽지 못했지만 사진은 함께 제출됩니다"); return; }
  img.memoToken = json.deliveryMemoToken || "";
  // 상품명 — 첫 장에서 못 읽었을 때만 2장째 판독값을 쓴다(첫 장 값·리뷰어가 고른 상품은 덮지 않는다).
  if (typeof _ofpOnExtracted === "function" && !_OFP.capName[cid] && json.productName) {
    _ofpOnExtracted(cid, json.productLabel || "", json.productName || "", typeof json.productOption === "string" ? json.productOption : "");
    img.gaveName = json.productName;   // 이 사진을 빼면 거둔다(_clearImg2Product)
  }
  say(img.memoToken ? "2장째 첨부됨 · 배송메세지 확인 ✓" : "2장째 첨부됨 ✓");   // 서명이 있을 때만 "확인" — 제출 때 실제로 쓰이는 것만 말한다
}

/** ★ Promise 반환 — 일괄 첨부가 한 장씩 순차 처리(리미터 보호)하려면 완료를 기다려야 한다.
 *  기존 호출부(onCardImgSelected/onCardImgDrop)는 반환값을 쓰지 않으므로 동작 불변. */
function _processCardImgFile(file, cid) {
  if (file.size > 10 * 1024 * 1024) { showToast("이미지 크기는 10MB 이하여야 합니다.", true); return Promise.resolve(); }
  return new Promise(resolve => {
    const reader = new FileReader();
    reader.onerror = () => resolve();
    reader.onload = async function(ev) {
      try {
        const dataUrl = ev.target.result;
        document.getElementById(cid+"_imgThumb").src = dataUrl;
        document.getElementById(cid+"_imgPreview").style.display = "flex";
        document.getElementById(cid+"_imgZone").style.display = "none";
        if (typeof _ofPhChanged === "function") _ofPhChanged();   // ★ 결정 427 — 사진이 들어왔다: 떠나기 전 확인 · 다시 넣을 사진 안내에서 빼기
        document.getElementById(cid+"_aiResult").classList.remove("show");
        document.getElementById(cid+"_aiError").style.display = "none";
        const lbl = document.getElementById(cid+"_imgLabel"); if (lbl) lbl.textContent = file.name + " · AI 분석 중…";
        const base64 = dataUrl.split(",")[1];
        const mimeType = file.type || "image/jpeg";
        // ★ 배치: 새로고침 복원용 축소본을 첨부 시점에 한 번만 만든다(원본은 10MB까지 가능 = 저장 불가).
        if (_BATCH) {
          _BATCH.files[cid] = file;
          try {
            const small = await _batchShrinkDataUrl(dataUrl);
            if (small) { _BATCH.small[cid] = { dataUrl: small, extracted: null }; _batchSaveCaps(); }
          } catch (_) { /* 축소 실패는 첨부를 막지 않는다 */ }
        }
        await _callCardExtractAi(cid, base64, mimeType);
      } catch (_) { /* 개별 실패가 나머지 일괄 처리를 막지 않게 */ }
      resolve();
    };
    reader.readAsDataURL(file);
  });
}

function _retryCardAi(cid) {
  const st = _cardAiState[cid]; if (!st || !st.lastBase64) return;
  document.getElementById(cid+"_aiError").style.display = "none";
  document.getElementById(cid+"_aiResult").classList.remove("show");
  const lbl = document.getElementById(cid+"_imgLabel"); if (lbl) lbl.textContent = "AI 분석 중…";
  _callCardExtractAi(cid, st.lastBase64, st.lastMime);
}

async function _callCardExtractAi(cid, base64, mimeType) {
  const st = _cardAiState[cid]; if (!st) return;
  const requestId = (Number(st.analysisRequestId) || 0) + 1;
  st.analysisRequestId = requestId;
  // 새 캡처를 분석하기 시작하는 순간 이전 캡처의 추출/검토/승인 증명은 모두 폐기한다.
  // 새 분석이 실패해도 과거 승인토큰으로 제출되는 stale-capture 우회를 막는다.
  st.extracted = null; st.proofExtracted = null; st.extractToken = ""; st.imageHash = ""; st.deliveryMemoToken = "";
  st.priceParts = null; st.priceNote = "";   // 결제금액 부품·안내도 같이 비운다 — 새 판독이 실패해도 이전 사진의 금액 부품이 제출에 실리지 않게(Codex 리뷰 2026-12-08)
  st.approvalToken = ""; st.priorApprovalToken = ""; st.reviewToken = ""; st.matchError = false;
  st.savedIdentitySelections = {};
  _resetSavedIdentityPickerLabels(cid);
  st.identityBusy = true; st.identityCanManual = false; st.identityChecks = []; st.identityReasonCodes = [];
  const identityStatus = document.getElementById(cid + "_identityStatus");
  if (identityStatus) identityStatus.innerHTML = '<strong>캡처를 분석하고 있습니다. 잠시 기다려주세요.</strong>';
  _syncSubmissionIdentityAction(cid);
  const gasUrl = APP_CONFIG.GAS_WEB_APP_URL;
  if (!gasUrl) { st.identityBusy = false; _showCardAiError(cid, "GAS 웹앱 URL이 설정되지 않았습니다.", false); return; }
  st.lastBase64 = base64; st.lastMime = mimeType;
  st.captureTransportFail = false;

  // 로딩 UI 시작
  document.getElementById(cid+"_aiLoading").classList.add("show");
  document.getElementById(cid+"_aiError").style.display = "none";

  // 카운트다운
  if (st.countdownId) clearInterval(st.countdownId);
  let remaining = 35;
  const countEl = document.getElementById(cid+"_aiCountdown");
  const barEl   = document.getElementById(cid+"_aiBar");
  const tick = () => {
    if (countEl) { countEl.textContent = remaining; countEl.style.color = remaining<=3?"#DC2626":"#3182f6"; }
    if (barEl)   barEl.style.width = (remaining/35*100)+"%";
    remaining--;
  };
  tick();
  st.countdownId = setInterval(tick, 1000);

  // Abort
  if (st.abortCtrl) st.abortCtrl.abort();
  const abortCtrl = new AbortController();
  st.abortCtrl = abortCtrl;
  const tid = setTimeout(() => {
    abortCtrl.abort();
    if (st.abortCtrl === abortCtrl) st.abortCtrl = null;
  }, 35000);

  try {
    const _ofpCtx = window._orderFormCtx || {};
    // ★ 작업 좌표를 함께 보내면 서버가 캡처의 상품명을 그 작업 상품 중 하나로 짝지어 준다(productLabel)
    const payload = { action: "extractOrderImage", imageBase64: base64, mimeType,
                      sheetId: _ofpCtx.sheetId || "", tabName: _ofpCtx.tabName || "" };
    let json;
    try {
      // ★ [Node.js 이관] gasPostUpload()를 통해 API 서버로 전송 (업로드 진행률 표시)
      json = await gasPostUpload(payload, 35000);
      clearTimeout(tid);
      if (st.analysisRequestId !== requestId) return;
    } catch(fe) {
      clearTimeout(tid);
      if (st.analysisRequestId !== requestId) return;
      _stopCardCountdown(cid);
      document.getElementById(cid+"_aiLoading").classList.remove("show");
      // 결정 331 — 대기 시간(35초)은 위 상수가 정한다. 숫자를 문구에 다시 적지 않는다(종전 「15초」가 실제와 어긋났다).
      _showCardAiError(cid, fe.name==="AbortError" ? "⏱ AI가 잠시 응답하지 않아요. [다시 분석하기]를 누르거나 아래 칸을 직접 채워 주세요." : "이미지 전송 실패: "+fe.message, true);
      return;
    }
    _stopCardCountdown(cid);
    document.getElementById(cid+"_aiLoading").classList.remove("show");
    if (!json || json.error) {
      st.extractToken = json?.extractToken || "";
      st.imageHash = json?.imageHash || "";
      _showCardAiError(cid, json?.error||"알 수 없는 오류", true);
      // ★ 2026-10-30 — 사진이 서버에 닿지 못한 경우(연결 끊김·시간 초과)를 AI 실패로 안내하지 않는다(운영: 서버 판독 실패 0건인데 이 문구가 뜸).
      st.captureTransportFail = !!(json && json._transport);
      _renderIdentityMatchState(cid, "ERROR", [json && json._transport
        ? "사진을 서버로 보내지 못했어요. 인터넷 연결을 확인하고 「캡처 다시 분석하기」를 눌러 주세요."
        : "AI 분석을 완료하지 못했습니다."], !!st.extractToken);
      return;
    }

    // 결정 331 보강 — 「분석 완료 ✓」는 판독이 성공했을 때만(종전엔 오류 응답에도 먼저 찍혀 빨간 상자 옆에 남았다).
    const lblDone = document.getElementById(cid+"_imgLabel"); if (lblDone) lblDone.textContent = "분석 완료 ✓";
    st.extractToken = json.extractToken || "";
    st.imageHash = json.imageHash || "";
    st.deliveryMemoToken = json.deliveryMemoToken || "";   // 결정 245: 배송메세지 — 서버 서명 그대로 제출에 싣는다
    st.extracted = { orderNumber: json.orderNumber||"", recipient: json.recipient||"", phone: json.phone||"", address: json.address||"", price: json.price||"", orderer:json.orderer||"", store:json.store||"" };
    // 결제금액 규칙(2026-12-07): 서버가 「상품+배송비」로 계산한 금액의 안내 한 줄 · 읽은 부품(제출 때 서버가 같은 계산을 다시 해 직원용 표시·오경고 방지에 쓴다)
    st.priceNote = json.priceNote || "";
    //   imageHash = 이 부품이 어느 사진의 판독인지(서버가 명의 승인 서명의 지문과 대조한다)
    st.priceParts = json.payment && typeof json.payment === "object" ? { legacy: json.priceLegacy || "", payment: json.payment, imageHash: json.imageHash || "" } : null;
    _ofpOnExtracted(cid, json.productLabel || "", json.productName || "", typeof json.productOption === "string" ? json.productOption : "");
    // extractToken은 AI 원본 추출값의 해시에 결속된다. 서버가 가림정보를 보완한
    // st.extracted와 섞지 않고 재확인 때 동일 증명을 검증할 수 있도록 원본을 보존한다.
    st.proofExtracted = { ...st.extracted };
    await _matchCardIdentity(cid, requestId);
    if (st.analysisRequestId !== requestId) return;

    // 결정 288: 2장째를 먼저 올려 주문번호를 몰라 배송메세지 서명이 비었으면, 첫 장 판독이 끝난 지금 다시 읽는다.
    if (st.img2 && st.img2.dataUrl && !st.img2.memoToken && !st.img2.busy) _callCardExtractAi2(cid);

    // 주문번호 자동 입력
    if (st.extracted.orderNumber) {
      const orderEl = document.getElementById(cid+"_orderNumber");
      if (orderEl && !orderEl.value) { orderEl.value = st.extracted.orderNumber; orderEl.classList.add("ai-filled"); }
    }

    // ★ nc 모드에서 2번 카드(쿠팡) 업로드 시 동일인 검증 자동 실행
    if (window._ncMode && _orderCardIds.indexOf(cid) === 1) {
      _ncVerifyIdentity(cid, st.extracted);
    }
  } catch(err) {
    if (st.analysisRequestId !== requestId) return;
    _stopCardCountdown(cid);
    document.getElementById(cid+"_aiLoading").classList.remove("show");
    _showCardAiError(cid, _rvFail("", err), true);
  } finally {
    if (st.analysisRequestId === requestId) { st.identityBusy = false; _renderIdentityMatchState(cid, st.identityStatus || "ERROR", st.identityReasons || [], !!st.identityCanManual); }
  }
}

function _cardIdentityForm(cid) {
  return {
    recipient: (document.getElementById(cid + "_recipient")?.value || "").trim(),
    phone: (document.getElementById(cid + "_phone")?.value || "").trim(),
    address: (document.getElementById(cid + "_address")?.value || "").trim(),
  };
}

function _identityAddressDifference(cid) {
  const registered = String(_activeIdentityContext?.selectedIdentity?.address || "").trim();
  const entered = String(document.getElementById(cid + "_address")?.value || _cardAiState[cid]?.extracted?.address || "").trim();
  const normalize = (value) => value.replace(/\s+/g, "");
  return registered && entered && normalize(registered) !== normalize(entered) ? { registered, entered } : null;
}

function _identityIssues(cid) {
  const st = _cardAiState[cid] || {};
  const labels = { recipient:"수취인", phone:"연락처", address:"배송주소", price:"결제금액" };
  const issues = [];
  for (const [field, label] of Object.entries(labels)) {
    const el = document.getElementById(cid + "_" + field);
    if (!el) continue;
    const value = String(el.value || "").trim();
    if (!value) {
      const unread = st.proofExtracted && !String(st.proofExtracted[field] || "").trim();
      issues.push({ field, label, edit:true, reason:unread ? "캡처에서 읽지 못했습니다. 직접 입력해주세요." : "입력해주세요." });
    } else if (field !== "price" && _hasIdentityMask(value, field)) {
      issues.push({ field, label, edit:true, reason:_SD_MASK_MSG });
    } else if (!st.approvalToken && field === "address" && _identityAddressDifference(cid)) {
      issues.push({ field, label, edit:false, reason:"등록 주소와 다릅니다. 실제 배송지가 맞는지 확인해주세요." });
    } else if (!st.approvalToken) {
      const check = (st.identityChecks || []).find((item) => item.field === field && item.status !== "match");
      if (check && value === String(st.extracted?.[field] || "").trim()) {
        issues.push({ field, label, edit:check.status === "mismatch" && !st.identityCanManual, reason:check.reason });
      }
    }
  }
  return issues;
}

function _pointToIdentityField(cid, field) {
  if (!["recipient", "phone", "address", "price"].includes(field)) return;
  const el = document.getElementById(cid + "_" + field); if (!el) return;
  _ofReveal(el).scrollIntoView({ behavior:"smooth", block:"center" });
  el.focus({ preventScroll:true });
  // iframe 전체 높이가 커진 모바일 화면에서도 부모 스크롤을 해당 항목으로 옮긴다.
  if (window.parent !== window) window.parent.postMessage({ type:"purchase-field-focus", top:el.getBoundingClientRect().top + window.scrollY }, location.origin);
}

function _purchaseIdentityTarget() {
  for (const cid of _orderCardIds) {
    const st = _cardAiState[cid];
    if (!st || !(st.lastBase64 || st.extractToken || st.identityStatus)) continue;
    const issues = _identityIssues(cid);
    if (!st.approvalToken || issues.length) return { cid, st, issues };
  }
  return null;
}

function _purchasePrimaryAction() {
  if (window._submitOrderFormInProgress) return;
  const target = _purchaseIdentityTarget();
  if (target) {
    if (target.st.identityBusy) return;
    // 불일치 판정은 캡처에서 읽은 값으로 내려지므로 입력칸 수정으로는 풀리지 않는다.
    if (_identityNeedsNewCapture(target.st)) return _retrySubmissionIdentity(target.cid);
    const edit = target.issues.find((issue) => issue.edit);
    if (edit) { _pointToIdentityField(target.cid, edit.field); return; }
    if (!target.st.approvalToken) {
      if (target.st.identityCanManual) return _manualConfirmIdentity(target.cid);
      return _retrySubmissionIdentity(target.cid);
    }
  }
  confirmOrderSubmit();
}

function _syncSubmissionIdentityAction() {
  if (typeof _renderIdentityHead === "function") (_orderCardIds || []).forEach(_renderIdentityHead);
  if (!_EMBED_CTX || _PREVIEW_MODE) return;
  const panel = document.getElementById("orderIdentityAction");
  const btn = document.getElementById("btnOrderFormSubmit");
  const target = _purchaseIdentityTarget();
  if (panel) {
    panel.style.display = target ? "block" : "none";
    panel.dataset.cid = target?.cid || "";
    panel.innerHTML = target ? '<strong>' + (_orderCardIds.indexOf(target.cid) + 1) + '번째 주문</strong><div style="margin-top:8px">'
      + (document.getElementById(target.cid + "_identityStatus")?.innerHTML
        || (_identityNeedsNewCapture(target.st) ? _identityMismatchNotice(target.st) : "캡처 확인이 필요합니다.")) + '</div>' : "";
  }
  if (!btn || window._submitOrderFormInProgress) return;
  btn.onclick = _purchasePrimaryAction;
  btn.disabled = !!target?.st.identityBusy;
  btn.textContent = target?.st.identityBusy ? "확인 중…"
    : target && _identityNeedsNewCapture(target.st) ? "다른 캡처 올리기"
    : target && !target.st.approvalToken && target.st.identityCanManual && !target.issues.some((item) => item.edit)
      ? "내 주문이 맞습니다" : "제출";
}

// 명의 불일치는 같은 캡처를 다시 분석해도 결과가 같다(실사고 2026-09-24: 재분석 48회 반복·참여 만료).
// 불일치에서는 재분석 대신 다른 캡처를 고르게 한다. AI 분석 실패(ERROR)는 종전대로 재분석.
function _identityNeedsNewCapture(st) {
  return !!st && st.identityStatus === "MISMATCH" && !st.approvalToken;
}

function _identityMismatchNotice(st) {
  const name = String(_activeIdentityContext?.selectedIdentity?.name || "").trim();
  const who = name ? "참여한 명의(" + name + ")" : "참여한 명의";
  // 서버는 같은 이름의 중복 명의를 "다른 명의"로 보지 않는다(duplicate_name_identity) — 그래서
  // other_owner_identity_matches 는 이름이 다른 저장 명의와 맞은 경우에만 온다.
  const otherOwner = (st.identityReasonCodes || []).includes("other_owner_identity_matches");
  return '<div class="identity-mismatch-notice" style="margin-bottom:8px"><b>'
    + (otherOwner ? "다른 명의의 주문 캡처로 보입니다" : "캡처의 주문자가 참여한 명의와 다릅니다")
    + '</b><div>' + _safeText(otherOwner
      ? "이 캡처는 " + who + "가 아닌, 내정보에 저장된 다른 이름의 명의 주문으로 보입니다."
      : "캡처에서 읽은 주문자 이름이 " + who + "와 다릅니다.")
    + '</div><div>' + _safeText(who + "로 구매한 주문의 캡처를 올려주세요. 다른 명의로 구매했다면 그 명의로 다시 참여해야 합니다.")
    + '</div><div style="margin-top:4px;color:#6b7280">' + _safeText("캡처가 맞는데도 이 안내가 계속 뜨면 1:1문의로 알려주세요.")
    + '</div></div>';
}

function _retrySubmissionIdentity(cid) {
  const st = _cardAiState[cid];
  if (st?.identityBusy) return;
  _ofReveal(document.getElementById(cid + "_imgZone"));
  if (_identityNeedsNewCapture(st)) {
    const input = document.getElementById(cid + "_imgInput");
    if (input) { input.value = ""; input.click(); }
    return;
  }
  if (st?.lastBase64) _retryCardAi(cid);
  else document.getElementById(cid + "_imgInput")?.click();
}

function _renderIdentityMatchState(cid, status, reasons, canManual) {
  const st = _cardAiState[cid];
  if (!st) return;
  // 판정 상태는 안내 상자 유무와 무관하게 기록한다 — nc 모드 2번(쿠팡) 카드는 상자가 없어
  // 여기서 먼저 반환하면 MISMATCH 가 기록되지 않아 재분석 반복이 그대로 남는다.
  st.identityStatus = status; st.identityReasons = reasons || []; st.identityCanManual = canManual;
  const box = document.getElementById(cid + "_identityStatus");
  if (!box) { _syncSubmissionIdentityAction(); return; }
  const issues = _identityIssues(cid);
  for (const field of ["recipient", "phone", "address", "price"]) {
    const el = document.getElementById(cid + "_" + field); if (!el) continue;
    el.classList.toggle("identity-field-attention", issues.some((item) => item.field === field));
    if (!el.dataset.identityGuidanceBound) {
      el.dataset.identityGuidanceBound = "1";
      el.addEventListener("input", () => _renderIdentityMatchState(cid, st.identityStatus, st.identityReasons, st.identityCanManual));
    }
  }
  // 개편 1단계: 노란 상자 대신 명의 두 줄 아래 항목 목록(of-identity-issues). 문구·버튼은 종전 그대로.
  if (box.classList) box.classList.add("of-identity-issues");
  box.style.cssText = "";
  box.style.display = status === "MATCH" && !issues.length ? "none" : "block";
  box.innerHTML = issues.map((item) => '<button type="button" class="identity-issue-link" onclick="_pointToIdentityField(\'' + cid + '\',\'' + item.field + '\')"><b>'
    + item.label + '</b><div>' + _safeText(item.reason) + '</div><span>입력칸으로 이동 ↑</span></button>').join('');
  if (issues.some((item) => item.field === "address" && !item.edit)) {
    const diff = _identityAddressDifference(cid);
    if (diff) box.innerHTML += '<div style="overflow-wrap:anywhere"><b>등록 주소</b><br>' + _safeText(diff.registered) + '<br><b>주문 배송지</b><br>' + _safeText(diff.entered) + '</div>';
  }
  if (!issues.length && status !== "MATCH") box.innerHTML = '<div>' + _safeText((reasons || []).filter(Boolean).join(' · ') || '선택 명의의 주문인지 확인해주세요.') + '</div>';
  // 결정 308 — 사진이 서버에 못 닿으면 칸이 비어 빈칸 목록만 남고 이유가 가려진다(실측 2026-10-30). 그때만 이유를 목록 위에 붙인다.
  else if (status === "ERROR" && st.captureTransportFail && (reasons || []).filter(Boolean).length) box.innerHTML = '<div style="margin-bottom:8px"><b>' + _safeText(reasons.filter(Boolean).join(' · ')) + '</b></div>' + box.innerHTML;
  const needsNewCapture = _identityNeedsNewCapture(st);
  if (needsNewCapture) box.innerHTML = _identityMismatchNotice(st) + box.innerHTML;
  else if (!st.approvalToken && (st.identityReasonCodes || []).includes("duplicate_name_identity")) {
    const dupName = String(_activeIdentityContext?.selectedIdentity?.name || "").trim() || "같은";
    box.innerHTML = '<div style="margin-bottom:8px">' + _safeText("내정보에 " + dupName + " 이름의 명의가 두 번 저장돼 있어 자동으로 확인하지 못했습니다. 참여한 명의의 주문이 맞다면 [내 주문이 맞습니다]를 눌러주세요.") + '</div>' + box.innerHTML;
  }
  // 결정 226 — 가린 번호로 온 다른 이름 주문: 서버가 연락처를 내 번호로 채워 돌려준다(resolved). 내 번호면 확인 한 번으로 통과.
  else if (!st.approvalToken && (st.identityReasonCodes || []).includes("owner_phone_recipient_masked")) {
    box.innerHTML = '<div style="margin-bottom:8px">' + _safeText("받는 사람 이름이 내 이름과 달라요. 가려진 연락처를 내정보에 등록한 내 번호로 채웠어요. 내 번호로 받은 주문이 맞다면 [내 주문이 맞습니다]를 눌러주세요.") + '</div>' + box.innerHTML;
  }
  if (!st.approvalToken && !canManual && !st.identityBusy) box.innerHTML += '<button type="button" class="identity-issue-link" onclick="_retrySubmissionIdentity(\'' + cid + '\')">'
    + (needsNewCapture ? '다른 캡처 올리기' : st.lastBase64 ? '캡처 다시 분석하기' : '구매캡처 선택하기') + '</button>';
  _syncSubmissionIdentityAction();
}


async function _matchCardIdentity(cid, requestId) {
  const st = _cardAiState[cid]; if (!st?.extracted || !st.extractToken) return;
  try {
    await _loadOrderIdentityContext();
    if (requestId != null && st.analysisRequestId !== requestId) return;
    const response = await fetch(API_BASE_URL + "/api/reviewer/order-identity-match", {
      method: "POST", headers: { "Content-Type": "application/json", ..._getAuthHeaders() },
      body: JSON.stringify(_reviewerIdentityRequestBody({ extractToken: st.extractToken, extracted: st.extracted })),
    });
    const data = await response.json();
    if (requestId != null && st.analysisRequestId !== requestId) return;
    if (!response.ok || !data?.ok) {
      const error = new Error(data?.error || "명의를 확인하지 못했습니다.");
      error.canManualIdentityCheck = response.status >= 500;
      throw error;
    }
    st.matchError = false;
    st.approvalToken = data.approvalToken || "";
    st.priorApprovalToken = "";
    st.reviewToken = data.reviewToken || "";
    st.identityChecks = data.checks || [];
    st.identityReasonCodes = Array.isArray(data.reasonCodes) ? data.reasonCodes : [];
    if (data.resolved) st.extracted = { ...st.extracted, ...data.resolved };
    _showCardAiResult(cid, st.extracted);
    if (data.status === "MATCH" || data.status === "REVIEW") applyCardAiResult(cid);
    _renderIdentityMatchState(cid, data.status, data.reasons || [], data.status === "REVIEW" && !!st.reviewToken);
  } catch (err) {
    if (requestId != null && st.analysisRequestId !== requestId) return;
    st.approvalToken = "";
    // 인증·문맥·증명 오류(4xx)는 재로그인/재분석 대상이다. 서버/AI 장애와 네트워크
    // 실패만 수동 확인 대상으로 열고, 서버가 다시 결정적 불일치를 검사한다.
    st.matchError = err.canManualIdentityCheck !== false;
    _showCardAiResult(cid, st.extracted);
    _renderIdentityMatchState(cid, "ERROR", [err.message], !!(st.matchError && st.extractToken));
  }
}

async function _manualConfirmIdentity(cid) {
  const st = _cardAiState[cid]; if (!st) return;
  const mode = st.priorApprovalToken ? "form_edit"
    : (st.reviewToken ? "review" : (st.matchError && st.extracted ? "match_error" : "ai_error"));
  if (st.identityBusy) return;
  const edit = _identityIssues(cid).find((issue) => issue.edit);
  if (edit) { _pointToIdentityField(cid, edit.field); return; }
  const inputSnapshot = JSON.stringify({
    formFields: _cardIdentityForm(cid), savedIdentitySelections: _savedIdentitySelections(cid),
  });
  const requestId = st.analysisRequestId;
  st.identityBusy = true; _syncSubmissionIdentityAction();
  try {
    // 결정 398: 제출 버튼([내 주문이 맞습니다])에서 부르는 요청 — 무응답이면 「확인 중…」이 끝나지 않으므로 시간 제한 도우미로.
    const { response, data, error: netError } = await _ofPostJson("/api/reviewer/order-identity-match/manual-confirm", _reviewerIdentityRequestBody({
      mode, manualConfirmed: true, reviewToken: st.reviewToken || "",
      priorApprovalToken: st.priorApprovalToken || "",
      extractToken: st.extractToken || "",
      extracted: (mode === "form_edit" ? st.proofExtracted : st.extracted) || {},
      formFields: _cardIdentityForm(cid),
      savedIdentitySelections: _savedIdentitySelections(cid),
    }));
    if (netError) throw new Error(netError);   // 통신 실패 = 다시 눌러 볼 수 있게(needsAnalysis 아님 — 종전과 같음)
    if (!response.ok || !data?.ok || !data.approvalToken) {
      const error = new Error(_ofFriendlyErr(data?.error, "수동 확인을 저장하지 못했습니다."));
      error.needsAnalysis = ['IDENTITY_TOKEN_INVALID','EXTRACT_FIELDS_TAMPERED','IDENTITY_CONTEXT_CHANGED'].includes(data?.code);
      throw error;
    }
    if (st.analysisRequestId !== requestId || JSON.stringify({
      formFields: _cardIdentityForm(cid), savedIdentitySelections: _savedIdentitySelections(cid),
    }) !== inputSnapshot) {
      if (st.analysisRequestId === requestId) _renderIdentityMatchState(cid, "REVIEW", ["입력값이 변경되었습니다. 다시 확인해주세요."], true);
      return;
    }
    st.approvalToken = data.approvalToken || "";
    st.priorApprovalToken = "";
    st.reviewToken = "";
    st.matchError = false;
    _renderIdentityMatchState(cid, "MATCH", ["사용자가 주문 정보를 직접 확인했습니다."], false);
    // ★ 결정 517(블로그 3단계 E-3) — 이 첫 클릭은 「확인」일 뿐 접수가 아니다(결정 174·219·398 의 의도된 2단계). 시범 운영에서 화면 변화가 작아 「안 눌렸나」로 보였다 → 한 줄로 알린다(버튼 글자는 「제출」로 바뀐다).
    if (typeof showToast === "function") showToast("주문 정보를 확인했어요. 아래 [제출]을 눌러 접수해 주세요.", "success");
  } catch (err) {
    if (st.analysisRequestId !== requestId) return;
    _renderIdentityMatchState(cid, "ERROR", [_rvFail("", err)], !err.needsAnalysis);
    showToast(_rvFail("", err), "error");
  } finally { if (st.analysisRequestId === requestId) { st.identityBusy = false; _renderIdentityMatchState(cid, st.identityStatus || "ERROR", st.identityReasons || [], !!st.identityCanManual); } }
}

function _stopCardCountdown(cid) {
  const st = _cardAiState[cid]; if (!st) return;
  if (st.countdownId) { clearInterval(st.countdownId); st.countdownId = null; }
  const countEl = document.getElementById(cid+"_aiCountdown");
  const barEl   = document.getElementById(cid+"_aiBar");
  if (countEl) { countEl.textContent=""; countEl.style.color="#3182f6"; }
  if (barEl)   barEl.style.width = "100%";
}

/** 가림(*) 판정 — 화면 단일 출처 MaskedText(frontend/js/masked-text.js · 서버 한 벌과 같은 답). field: recipient | phone | address(없으면 이름·주소 규칙). */
function _hasIdentityMask(value, field) {
  return MaskedText.hasMask(value, field || "address");
}

/* 결제금액 규칙(2026-12-07) — 자동채움 금액 칸 아래 안내 한 줄(Q4). 칸이 AI 값 그대로면 보이고, 비우면(재분석·AI 값 해제) 지운다.
   ★ 금액 칸은 계속 고칠 수 있다 — 이 줄은 설명일 뿐 값을 바꾸지 않는다. */
function _setPriceNote(cid, text) {
  const input = document.getElementById(cid + "_price");
  if (!input) return;
  const host = input.parentElement;
  if (!host) return;
  let note = document.getElementById(cid + "_priceNote");
  if (!text) { if (note) note.remove(); return; }
  if (!note) {
    note = document.createElement("div");
    note.id = cid + "_priceNote";
    note.className = "of-price-note";
    host.insertAdjacentElement("afterend", note);
  }
  note.textContent = text;
}

function _showCardAiResult(cid, data) {
  const setV = (id, val) => { const el=document.getElementById(id); if(!el)return; el.textContent=val||"추출 실패"; val?el.classList.remove("empty"):el.classList.add("empty"); };
  setV(cid+"_aiOrder",     data.orderNumber);
  setV(cid+"_aiRecipient", data.recipient);
  setV(cid+"_aiPhone",     data.phone);
  setV(cid+"_aiAddress",   data.address);
  const prEl = document.getElementById(cid+"_aiPrice");
  if (prEl) { if(data.price){ prEl.textContent=Number(data.price).toLocaleString("ko-KR")+"원"; prEl.classList.remove("empty"); } else { prEl.textContent="추출 실패"; prEl.classList.add("empty"); } }
  document.getElementById(cid+"_aiResult").classList.add("show");
  document.getElementById(cid+"_aiError").style.display = "none";

  // ★ 별표(*) 탐지: 수취인/전화번호/주소에 * 포함 시 경고 표시 (적용은 허용)
  const hasAsterisk = _sdMaskedFields({ recipient: data.recipient, phone: data.phone, address: data.address }).length > 0;
  const asteriskWarnEl = document.getElementById(cid+"_asteriskWarn");
  if (asteriskWarnEl) asteriskWarnEl.style.display = hasAsterisk ? "block" : "none";

  const hasAny = data.orderNumber||data.recipient||data.phone||data.address;
  const applyBtn = document.getElementById(cid+"_aiApplyBtn");
  if (applyBtn) {
    applyBtn.disabled = !hasAny;
    if (hasAsterisk) {
      applyBtn.innerHTML = '<i class="fas fa-exclamation-triangle"></i> 위 정보를 입력칸에 적용하기';
      applyBtn.style.background = "#F59E0B";
    } else {
      applyBtn.innerHTML = '<i class="fas fa-check-circle"></i> 위 정보를 입력칸에 적용하기';
      applyBtn.style.background = "";
    }
  }
}

function _showCardAiError(cid, msg, showRetry) {
  const panel = document.getElementById("orderIdentityAction");
  if (panel?.dataset.cid === cid) {
    const st = _cardAiState[cid];
    _renderIdentityMatchState(cid, "ERROR", [msg], !!(st?.extractToken && !st.extracted));
  }
  const errEl = document.getElementById(cid+"_aiError"); if(!errEl) return;
  errEl.style.display = "block";
  const msgEl = document.getElementById(cid+"_aiErrorMsg"); if(msgEl) msgEl.textContent = msg;
  const retryBtn = document.getElementById(cid+"_aiRetryBtn");
  if(retryBtn) retryBtn.style.display = (showRetry && _cardAiState[cid]?.lastBase64) ? "block" : "none";
  const lbl = document.getElementById(cid+"_imgLabel"); if(lbl&&/분석 (중|완료)/.test(lbl.textContent)) lbl.textContent="분석 실패 ✗";   // 결정 331 보강 — 실패 상자 옆에 「분석 완료 ✓」를 남기지 않는다
}

/**
 * ★ AI 추출 결과 적용 + 수정 잠금
 *   적용된 필드: readonly + ai-locked 클래스 + 자물쇠 배지 삽입
 *   → 사용자가 값을 직접 수정할 수 없음
 */
function applyCardAiResult(cid) {
  const st = _cardAiState[cid]; if (!st || !st.extracted) return;
  const d = st.extracted;

  // ★ 별표(*) 탐지: 포함된 필드는 핑크색 표시 (적용은 허용)
  const hasAsterisk = _sdMaskedFields({ recipient: d.recipient, phone: d.phone, address: d.address }).length > 0;

  // ★ 잠금 적용 헬퍼: 값 채우기 + readonly + ai-locked + 자물쇠 배지
  // 별표 포함 필드: 핑크색 + 수정 가능 (잠금 X)
  const lockF = (id, val) => {
    if (!val) return;
    const el = document.getElementById(id);
    if (!el) return;
    el.value = val;
    const valHasAsterisk = _hasIdentityMask(val, id.slice(cid.length + 1));
    if (valHasAsterisk) {
      // 별표 포함: 핑크색 표시 + 수정 가능
      el.classList.add("ai-filled-asterisk");
      el.classList.remove("ai-filled", "ai-locked");
      el.readOnly = false;
      el.removeAttribute("tabindex");
      // ★ 실시간 별표 감지 핸들러: 별표 제거 시 녹색 전환
      el.addEventListener("input", function _asteriskWatch() {
        _invalidateIdentityApproval(cid);
        const curVal = el.value;
        const stillHas = _hasIdentityMask(curVal, id.slice(cid.length + 1));
        const badge = el.parentElement?.querySelector(".ai-lock-badge");
        if (stillHas) {
          el.classList.add("ai-filled-asterisk");
          el.classList.remove("ai-filled");
          if (badge) { badge.style.cssText = "background:#FFF1F2;color:#BE123C;border:1px solid #FDA4AF;position:absolute;right:8px;top:50%;transform:translateY(-50%);font-size:.62rem;padding:2px 8px;border-radius:6px;white-space:nowrap"; badge.innerHTML = '<i class="fas fa-exclamation-triangle"></i> 보완 필요'; }
        } else {
          el.classList.remove("ai-filled-asterisk");
          el.classList.add("ai-filled");
          if (badge) { badge.style.cssText = "background:#D1FAE5;color:#065F46;border:1px solid #6EE7B7;position:absolute;right:8px;top:50%;transform:translateY(-50%);font-size:.62rem;padding:2px 8px;border-radius:6px;white-space:nowrap"; badge.innerHTML = '<i class="fas fa-check-circle"></i> 수정완료'; }
        }
      });
      const parent = el.parentElement;
      if (parent && !parent.querySelector(".ai-lock-badge")) {
        el.style.paddingRight = "100px";
        const badge = document.createElement("span");
        badge.className = "ai-lock-badge";
        badge.style.cssText = "background:#FFF1F2;color:#BE123C;border:1px solid #FDA4AF;position:absolute;right:8px;top:50%;transform:translateY(-50%);font-size:.62rem;padding:2px 8px;border-radius:6px;white-space:nowrap";
        badge.innerHTML = '<i class="fas fa-exclamation-triangle"></i> 보완 필요';   // 결정 475 — 긴 안내 문장은 칸 아래 한 줄(_syncMaskNotes)이 맡는다
        parent.style.position = "relative";
        parent.appendChild(badge);
      }
    } else {
      // 별표 없음: 기존 잠금 로직
      el.classList.add("ai-filled", "ai-locked");
      el.readOnly = true;
      el.setAttribute("tabindex", "-1");
      el.oninput = null;
      el.setAttribute("oninput", "");
      const parent = el.parentElement;
      if (parent && !parent.querySelector(".ai-lock-badge")) {
        if (!parent.classList.contains("ai-lock-wrap")) {
          el.classList.add("ai-lock-input-padded");
          el.style.paddingRight = "80px";
        }
        const badge = document.createElement("span");
        badge.className = "ai-lock-badge";
        badge.innerHTML = '<i class="fas fa-lock"></i> AI 적용됨';
        parent.style.position = "relative";
        parent.appendChild(badge);
      }
    }
  };

  lockF(cid+"_recipient", d.recipient);
  lockF(cid+"_phone",     d.phone);
  lockF(cid+"_orderNumber", d.orderNumber);

  // ★ 주소는 AI 자동채우기만 하고 수정 가능 (잠금 없음)
  if (d.address) {
    const addrEl = document.getElementById(cid+"_address");
    if (addrEl) {
      addrEl.value = d.address;
      const addrHasAsterisk = _hasIdentityMask(d.address, "address");
      if (addrHasAsterisk) {
        addrEl.classList.add("ai-filled-asterisk");
        addrEl.classList.remove("ai-filled", "ai-locked");
      } else {
        addrEl.classList.add("ai-filled");
        addrEl.classList.remove("ai-locked", "ai-filled-asterisk");
      }
      // ★ 실시간 별표 감지(주소) — 표시는 배지가 아니라 칸 아래 일반 참고 문구(_syncAddressTools · 조각 5)
      addrEl.addEventListener("input", function() {
        const stillHas = _hasIdentityMask(addrEl.value, "address");
        addrEl.classList.toggle("ai-filled-asterisk", stillHas);
        addrEl.classList.toggle("ai-filled", !stillHas);
      });
      addrEl.parentElement?.querySelector(".ai-lock-badge")?.remove();
      addrEl.style.paddingRight = "";
      _addrState(cid).aiValue = d.address;
      _syncAddressTools(cid, false);
    }
  }

  if (d.price) {
    const el = document.getElementById(cid+"_price");
    if (el) {
      const dg = d.price.replace(/[^0-9]/g,"");
      if (dg) {
        el.value = Number(dg).toLocaleString("ko-KR");
        el.classList.add("ai-filled");
        el.classList.remove("ai-locked");
        el.readOnly = false;
        // oninput 핸들러 유지 (수정 가능)
        el.setAttribute("oninput", `formatPriceInput(this);this.classList.remove('ai-filled');this.dataset.userEdited='1';_ofClearError('${cid}_price')`);
        const parent = el.parentElement;
        if (parent && !parent.querySelector(".ai-lock-badge")) {
          el.style.paddingRight = "80px";
          const badge = document.createElement("span");
          badge.className = "ai-lock-badge";
          badge.style.cssText = "background:#D1FAE5;color:#065F46;border:1px solid #6EE7B7";
          badge.innerHTML = '<i class="fas fa-pencil-alt"></i> AI 적용됨';
          parent.style.position = "relative";
          parent.appendChild(badge);
        }
      }
    }
  }

  _setPriceNote(cid, d.price ? ((_cardAiState[cid] && _cardAiState[cid].priceNote) || "") : "");

  if (hasAsterisk) {
    showToast("⚠️ AI 추출 정보가 적용되었습니다. 별표(*) 포함 필드는 직접 수정해주세요." + (d.orderNumber ? " (주문번호: "+d.orderNumber+")" : ""), "warn");
  } else {
    showToast("✅ AI 추출 정보가 적용되었습니다. 주소는 직접 수정할 수 있습니다." + (d.orderNumber ? " (주문번호: "+d.orderNumber+")" : ""), "success");
  }

  const btn = document.getElementById(cid+"_aiApplyBtn");
  if (btn) {
    if (hasAsterisk) {
      btn.innerHTML='<i class="fas fa-exclamation-triangle"></i> 적용 완료 — *필드 수정 필요';
      btn.disabled=true;
      btn.style.background="#F59E0B";
    } else {
      btn.innerHTML='<i class="fas fa-lock"></i> 적용 완료 (잠금)';
      btn.disabled=true;
      btn.style.background="#12b886";
    }
  }

  // 적용 후 AI 추출 결과 카드 숨김
  const resultBox = document.getElementById(cid+"_aiResult");
  if (resultBox) resultBox.classList.remove("show");

  // ★ 배치: 이 사진의 수취인이 그 카드의 참여 명의와 다르면 표시하고 사람에게 해소를 맡긴다.
  //   (자동 재배치는 하지 않는다 — 잘못 옮기면 남의 명의로 주문이 접수된다)
  if (_BATCH) {
    try {
      if (_BATCH.small[cid]) { _BATCH.small[cid].extracted = d; _batchSaveCaps(); }
      _batchCheckIdentity(cid);
      _batchSaveForm();
    } catch (_) { /* 표시 실패가 적용을 되돌리지 않는다 */ }
  }
}


// ── 연락처 실시간 포맷: 숫자만 추출 후 000-0000-0000 형식 적용
function formatPhoneInput(el) {
  // 숫자만 추출
  const digits = el.value.replace(/\D/g, "").slice(0, 11);
  let formatted = digits;
  if (digits.length <= 3) {
    formatted = digits;
  } else if (digits.length <= 7) {
    formatted = digits.slice(0, 3) + "-" + digits.slice(3);
  } else {
    // 010-xxxx-xxxx (11자리) 또는 02-xxx-xxxx (10자리) 처리
    if (digits.startsWith("02")) {
      // 서울 지역번호 02: 02-XXXX-XXXX
      if (digits.length <= 9) {
        formatted = digits.slice(0, 2) + "-" + digits.slice(2, 5) + "-" + digits.slice(5);
      } else {
        formatted = digits.slice(0, 2) + "-" + digits.slice(2, 6) + "-" + digits.slice(6);
      }
    } else {
      // 010, 011, 016, 017, 018, 019, 031~ 등 3자리 국번
      if (digits.length <= 10) {
        formatted = digits.slice(0, 3) + "-" + digits.slice(3, 6) + "-" + digits.slice(6);
      } else {
        formatted = digits.slice(0, 3) + "-" + digits.slice(3, 7) + "-" + digits.slice(7);
      }
    }
  }
  // 커서 위치 보정을 위해 값만 교체
  el.value = formatted;
}

// ── 결제금액 실시간 쉼표 포맷: 숫자만 추출 후 1,000 단위 쉼표
function formatPriceInput(el) {
  const digits = el.value.replace(/[^\d]/g, "");
  if (!digits) { el.value = ""; return; }
  el.value = Number(digits).toLocaleString("ko-KR");
}

/**
 * [제출] 버튼 클릭 시 호출
 * 입력값 수집 → GAS submitOrderForm 호출 → 완료 화면 표시
 */
/** 필수 입력 오류 표시 헬퍼 */
/* ── 개편 1단계(시안 v18) 구매양식 도우미 ─────────────────────────────
 * 칸이 접힌 구획(details.of-fold) 안에 있으면 보여주기·스크롤 전에 그 구획을 먼저 연다.
 * 오류 표시(_ofShowError)·명의 칸 안내·캡처 선택·옵션/상품 고르기·별표 칸 이동이 모두 이걸 거친다. */
function _ofReveal(el) {
  // 주문이 여러 건이라 옆으로 넘기는 칸(탭)에 숨어 있으면 그 주문 칸을 먼저 보여 준다(결정 353).
  const card = el && el.closest ? el.closest("#ofOrderCardsWrap > .of-order-card") : null;
  if (card && card.classList.contains("of-card-off")) _ofShowCard(card.id, 0);
  for (let d = el && el.closest ? el.closest("details.of-fold") : null; d; d = d.parentElement ? d.parentElement.closest("details.of-fold") : null) d.open = true;
  return el;
}
/* ── 결정 353: 주문이 여러 건이면 아래로 늘어놓지 않고 위 탭(1번째·2번째…) + 옆으로 밀어 넘긴다 ──
 *  대상: 구매양식 링크의 [주문 추가] 카드, 네이버+쿠팡 두 카드. 동시진행(dual=1) 양식은 자체 화면이라 제외.
 *  ★ 칸은 숨기기만 한다(지우지 않음) — 검증·저장·제출은 모든 카드를 그대로 읽는다. 오류 칸은 _ofReveal 이 그 카드를 연다. */
let _ofActiveCard = "";
function _ofCardEls() {
  const wrap = document.getElementById("ofOrderCardsWrap");
  if (!wrap || new URLSearchParams(location.search).get("dual") === "1") return [];
  return [...wrap.children].filter((el) => el.classList && el.classList.contains("of-order-card") && /^oc_/.test(el.id));
}
function _ofRenderCardTabs() {
  const wrap = document.getElementById("ofOrderCardsWrap"); if (!wrap) return;
  const cards = _ofCardEls();
  let bar = document.getElementById("ofCardTabs");
  if (cards.length < 2) {
    if (bar) bar.hidden = true;
    cards.forEach((c) => c.classList.remove("of-card-off"));
    wrap.classList.remove("of-cards-tabbed");
    _ofActiveCard = cards[0] ? cards[0].id : "";
    return;
  }
  if (!bar) {
    bar = document.createElement("div"); bar.id = "ofCardTabs"; bar.className = "of-card-tabs"; bar.setAttribute("role", "tablist");
    bar.addEventListener("click", (e) => { const b = e.target.closest(".of-card-tab"); if (b) _ofShowCard(b.dataset.cid); });
    wrap.parentNode.insertBefore(bar, wrap);
  }
  bar.hidden = false; wrap.classList.add("of-cards-tabbed");
  // 위에 붙는 제목 줄 바로 아래에 탭 줄이 붙게(제목이 두 줄이면 더 내려온다)
  { const hd = document.getElementById("orderFormHeader"); const h = hd && getComputedStyle(hd).position === "sticky" ? hd.getBoundingClientRect().height : 0; bar.style.setProperty("--of-card-tabs-top", Math.round(h) + "px"); }
  if (!cards.some((c) => c.id === _ofActiveCard)) _ofActiveCard = cards[cards.length - 1].id;
  bar.innerHTML = cards.map((c, i) => {
    const raw = (c.querySelector(".ofc-badge-num")?.textContent || "").replace(/[^\p{L}\p{N}\s+·]/gu, "").trim();
    const label = /번째 주문$/.test(raw) || !raw ? (i + 1) + "번째 주문" : raw;
    const on = c.id === _ofActiveCard;
    return '<button type="button" role="tab" class="of-card-tab' + (on ? " on" : "") + '" data-cid="' + c.id + '" aria-selected="' + on + '">' + _safeText(label) + "</button>";
  }).join("");
  cards.forEach((c) => c.classList.toggle("of-card-off", c.id !== _ofActiveCard));
}
function _ofShowCard(cid, dir) {
  const cards = _ofCardEls(); if (cards.length < 2) return;
  const prev = cards.findIndex((c) => c.id === _ofActiveCard), next = cards.findIndex((c) => c.id === cid);
  if (next < 0) return;
  _ofActiveCard = cid;
  _ofRenderCardTabs();
  const el = document.getElementById(cid);
  const d = dir === undefined ? (next > prev ? 1 : -1) : dir;
  if (el && d) { el.classList.remove("of-slide-l", "of-slide-r"); void el.offsetWidth; el.classList.add(d > 0 ? "of-slide-l" : "of-slide-r"); }
}
function _ofCardStep(dir) {
  const cards = _ofCardEls(); if (cards.length < 2) return false;
  const i = cards.findIndex((c) => c.id === _ofActiveCard), n = cards[i + dir];
  if (n) _ofShowCard(n.id, dir);
  return true;
}
(function _ofWatchCards() {
  const start = () => {
    const wrap = document.getElementById("ofOrderCardsWrap"); if (!wrap) return;
    let before = new Set(_ofCardEls().map((c) => c.id));
    new MutationObserver(() => {
      const now = _ofCardEls(), added = now.find((c) => !before.has(c.id));
      before = new Set(now.map((c) => c.id));
      if (added && now.length > 1) _ofActiveCard = added.id;   // 방금 추가한 주문 칸을 보여 준다
      _ofRenderCardTabs();
    }).observe(wrap, { childList: true });
    _ofRenderCardTabs();
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();
/* 옆으로 밀기: 주문 칸이 여러 건이면 그 칸을 넘기고, 공고 화면 틀 안(명의 하나 = 칸 하나)이면 부모에게 "다음 명의"를 알린다.
 *  입력칸·목록·큰 사진 위에서 시작한 밀기는 무시(글자 선택·스크롤을 빼앗지 않게). */
(function _ofSwipe() {
  let sx = 0, sy = 0, st = 0, armed = false;
  document.addEventListener("touchstart", (e) => {
    const t = e.touches && e.touches[0];
    armed = !!t && e.touches.length === 1 && !(e.target.closest && e.target.closest("input, textarea, select, .of-saved-info-menu, .of-img-big, .of-autocomplete-list, [contenteditable]"));
    if (t) { sx = t.clientX; sy = t.clientY; st = Date.now(); }
  }, { passive: true });
  document.addEventListener("touchend", (e) => {
    if (!armed) return; armed = false;
    const t = e.changedTouches && e.changedTouches[0]; if (!t) return;
    const dx = t.clientX - sx, dy = t.clientY - sy;
    if (Date.now() - st > 700 || Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 2) return;
    const dir = dx < 0 ? 1 : -1;
    if (_ofCardStep(dir)) return;
    if (window.parent !== window && _EMBED_CTX) { try { window.parent.postMessage({ type: "purchase-swipe", dir }, location.origin); } catch (_) {} }
  }, { passive: true });
})();
/** 구매사진 [전체 보기] — 틀(iframe) 안에서는 화면 고정 창이 엉뚱한 곳에 뜨므로 사진 아래에 크게 펼친다. 누르면 닫힌다. */
function _ofViewCapture(cid) {
  const prev = document.getElementById(cid + "_imgPreview"), src = document.getElementById(cid + "_imgThumb")?.src || "";
  if (!prev || !src || src === location.href) return;
  let big = document.getElementById(cid + "_imgBig");
  if (big && !big.hidden) { big.hidden = true; return; }
  if (!big) {
    big = document.createElement("button"); big.type = "button"; big.id = cid + "_imgBig"; big.className = "of-img-big";
    big.setAttribute("aria-label", "구매캡처 크게 보기 — 누르면 닫힙니다");
    big.innerHTML = '<img alt="구매캡처 전체"><span>누르면 닫혀요</span>';
    big.onclick = () => { big.hidden = true; };
    prev.after(big);
  }
  big.querySelector("img").src = src; big.hidden = false;
  _ofCapBigInFrame(big);
}
/* ★ 결정 399 — 틀(iframe) 안에서 아주 긴 캡처(스크롤 캡처 등)를 펼치면 양식이 공고 화면의 틀 높이 상한(4,000px)을 넘어
 *   [구매양식 제출] 이 틀 속 스크롤로 숨었다(점검 2026-11-21 L3). 틀 안에서만: 펼친 사진 칸의 높이를 「보이는 높이의 1.5배
 *   (480~1,600px)」로 묶고 그 안에서 위아래로 넘겨 보게 한다(사진은 폭 그대로라 글자 크기 불변) · 펼친 사진은 한 번에 하나.
 *   상한을 올리지 않는 이유: 틀 안 화면은 min-height:100vh 라 틀이 한 번 커지면 줄지 않는다 — 상한이 유일한 멈춤 장치다.
 *   틀 밖(직접 링크)은 종전 그대로(페이지 자체가 스크롤된다). */
function _ofCapBigInFrame(big) {
  if (!big || window.parent === window) return;
  try {
    document.querySelectorAll(".of-img-big").forEach((b) => { if (b !== big) b.hidden = true; });
    const band = _ofVisibleBand();
    const vis = Math.max(1, band.bottom - band.top);
    big.style.maxHeight = Math.round(Math.min(1600, Math.max(480, vis * 1.5))) + "px";
    big.style.overflowY = "auto";
    big.style.webkitOverflowScrolling = "touch";
    const hint = big.querySelector("span");
    if (hint) { hint.style.position = "sticky"; hint.style.bottom = "0"; hint.style.background = "#f5f5f7"; }
  } catch (_) {}
}
function _ofHideCaptureView(cid) { const big = document.getElementById(cid + "_imgBig"); if (big) big.hidden = true; }
/** 구매사진 [사진 변경] — 사진 칸을 다시 누른 것과 같다. */
function _ofChangeCapture(cid) {
  _ofHideCaptureView(cid);
  const input = document.getElementById(cid + "_imgInput"); if (input) { input.value = ""; input.click(); }
}
/** 수취인·연락처·배송주소에 가림문자(*)가 있으면 칸 아래 "가려짐(*)" 표시. 값은 여러 경로(AI 적용·내 정보 선택·복원)로
 *  바뀌므로 입력 이벤트 + 짧은 주기 확인 두 가지로 맞춘다(화면 표시만 — 검증·제출은 종전 그대로). */
function _syncMaskNotes(cid) {
  for (const f of ["recipient", "phone", "address"]) {
    const note = document.getElementById(cid + "_" + f + "_mask"); if (!note) continue;
    const el = document.getElementById(cid + "_" + f);
    const masked = !!el && _hasIdentityMask(String(el.value || ""), f);
    if (note.hidden === masked) note.hidden = !masked;
    // 결정 475 — 가림(*)이 남은 칸은 빨갛게(채워야 제출된다). 실제 값으로 채우면 풀린다.
    if (el && el.classList.contains("is-mask-need") !== masked) el.classList.toggle("is-mask-need", masked);
  }
}
document.addEventListener("input", (e) => {
  const m = /^(.+)_(recipient|phone|address)$/.exec((e.target && e.target.id) || "");
  if (m) _syncMaskNotes(m[1]);
}, true);
/** 배송주소·비고는 한 줄로 시작해 내용만큼 늘어난다(시안 · 최대 220px, 넘으면 칸 안에서 스크롤). */
function _ofAutosize(el) {
  if (!el || el.tagName !== "TEXTAREA" || !el.closest("details.of-fold") || !el.getClientRects().length) return;
  const cs = getComputedStyle(el);
  el.style.height = "0px";
  const h = el.scrollHeight + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
  el.style.height = Math.max(parseFloat(cs.minHeight) || 0, Math.min(h, 220)) + "px";
  el.style.overflowY = h > 220 ? "auto" : "hidden";
}
document.addEventListener("input", (e) => { if (e.target && e.target.tagName === "TEXTAREA") _ofAutosize(e.target); }, true);
document.addEventListener("toggle", (e) => { if (e.target && e.target.matches && e.target.matches("details.of-fold") && e.target.open) e.target.querySelectorAll("textarea").forEach(_ofAutosize); }, true);
setInterval(() => {
  (typeof _orderCardIds !== "undefined" ? _orderCardIds : []).forEach((cid) => {
    _syncMaskNotes(cid);
    _sdRenderAsk(cid);
    for (const f of ["address", "memo"]) {
      const el = document.getElementById(cid + "_" + f);
      if (el && el.dataset.ofSizedValue !== el.value) { el.dataset.ofSizedValue = el.value; _ofAutosize(el); }
    }
  });
}, 800);
/** 현재 참여 명의 두 줄의 오른쪽 상태(✓ 명의 확인됨 / 확인 필요 N개)와 둘째 줄 문구. 판정은 종전 함수(_identityIssues)를 그대로 쓴다. */
function _renderIdentityHead(cid) {
  const who = document.getElementById(cid + "_identityWho"); if (!who || who.hidden) return;
  const st = _cardAiState[cid] || {};
  const flag = who.querySelector(".of-identity-flag"), help = who.querySelector(".of-identity-help");
  const hasCapture = !!(st.lastBase64 || st.extractToken || st.identityStatus);
  const issues = hasCapture ? _identityIssues(cid) : [];
  const ok = !!st.approvalToken && !issues.length;
  const box = document.getElementById(cid + "_identityStatus");
  const boxOpen = !!box && box.style.display !== "none" && !!box.innerHTML;
  if (flag) {
    flag.textContent = st.identityBusy ? "확인 중" : ok ? "✓ 명의 확인됨" : (hasCapture && (issues.length || boxOpen)) ? ("확인 필요" + (issues.length ? " " + issues.length + "개" : "")) : "";
    flag.dataset.state = ok ? "ok" : (flag.textContent && !st.identityBusy) ? "warn" : "";
  }
  if (help) help.textContent = ok ? "AI 대조 · 수취인·연락처·배송주소 모두 맞아요"
    : boxOpen ? "AI 대조 · 아래 내용을 확인해 주세요"
    : hasCapture ? "AI가 캡처와 이 명의를 대조하고 있어요"
    : "구매캡처를 올리면 AI가 이 명의와 대조해요";
}

function _ofShowError(inputId) {
  const el = document.getElementById(inputId);
  if (el) { el.classList.add("of-input--error"); _ofReveal(el); }
  const msg = document.getElementById(inputId + "_err");
  if (msg) msg.classList.add("visible");
}
/** 필수 입력 오류 해제 헬퍼 (입력 중 실시간 클리어) */
function _ofClearError(inputId) {
  const el = document.getElementById(inputId);
  if (el && el.value.trim()) {
    el.classList.remove("of-input--error");
    const msg = document.getElementById(inputId + "_err");
    if (msg) msg.classList.remove("visible");
  }
}

/* ══════════════════════════════════════════════════════
   ★ 신원/내정보 검증 (제출 전 사전검증)
   - 내정보(사용자명/전화/주소/계좌) 미등록 → 게이트 배너 + 차단
   - NEED_SUB_REGISTER → "타계정으로 등록할까요?" 다이얼로그 → 등록 후 진행
   - NEED_CONFIRM → 확인 다이얼로그 → identityConfirmed 마킹 후 진행
   - 사전검증 API 오류 시 fail-open (서버 /api/submit/order가 최종 방어)
   ══════════════════════════════════════════════════════ */
async function _runIdentityPrecheck(auth, orders) {
  const _handledIds = new Set();
  const _precheckPayload = () => ({
    action: "identityPrecheck",
    phone8: auth.phone8,
    orders: orders.map(o => ({
      recipient: o.recipient, phone: o.phone, address: o.address,
      bank: o.bank, account: o.account, depositor: o.depositor,
      extractedRecipient: o.extractedRecipient, extractedPhone: o.extractedPhone,
      extractedAddress: o.extractedAddress,
    })),
  });

  // 새 타계정들을 모두 저장한 뒤 같은 입력으로 전체를 한 번만 다시 판정한다. 카드마다
  // identityPrecheck를 호출하면 이미지 분석과 공유하는 분당 제한을 소진하므로 왕복은 최대 2회다.
  for (let pass = 0; pass < 2; pass++) {
    let pre;
    try {
      pre = await gasPost(_precheckPayload(), 30000);
    } catch (e) {
      console.warn("[identityPrecheck] 오류:", e.message);
      if (pass === 0) return true; // 첫 사전검증 장애는 기존처럼 서버 최종 게이트에 맡긴다.
      showToast("타계정 등록은 완료됐지만 정보를 다시 확인하지 못했습니다. 잠시 후 다시 제출해주세요.", "error");
      return false;
    }
    if (!pre || !pre.ok) {
      if (pass === 0) return true;
      showToast(_rvFail("", pre, "타계정 등록 후 정보를 다시 확인하지 못했습니다. 잠시 후 다시 제출해주세요."), "error");
      return false;
    }

    // ① 내정보 미등록 → 차단 + 게이트 배너
    if (Array.isArray(pre.profileMissing) && pre.profileMissing.length > 0) {
      _showProfileGateBanner(pre.profileMissing);
      showToast("내정보 미등록 항목: " + pre.profileMissing.join(", ") + " — 등록 후 제출할 수 있습니다.", "error");
      return false;
    }

    // ② 주문별 신원 판정 처리. 첫 판정에서 필요한 타계정을 모두 저장한 뒤 한 번만 재검증한다.
    let registeredAny = false;
    for (const r of (pre.results || [])) {
      if (r.status === "NEED_SUB_REGISTER") {
        const idn = r.identity || {};
        const _idKey = (idn.name || "").replace(/\s+/g, "") + "|" + (idn.phone || "").replace(/[^0-9]/g, "").slice(-8);
        if (_handledIds.has(_idKey)) {
          if (pass === 0) continue; // 같은 명의 주문이 여러 장이면 등록은 한 번만 한다.
          showToast("타계정 등록 후에도 입력 정보가 일치하지 않습니다. 이름과 연락처를 확인해주세요.", "error");
          return false;
        }
        if (pass > 0) {
          showToast("타계정 등록 후에도 입력 정보가 일치하지 않습니다. 이름과 연락처를 확인해주세요.", "error");
          return false;
        }
        const msg = "⚠️ 내정보와 다른 정보가 감지되었습니다.\n\n"
          + `이름: ${idn.name || "-"}\n연락처: ${(typeof fmtPhone==='function'?fmtPhone(idn.phone):idn.phone) || "-"}\n주소: ${idn.address || "-"}\n`
          + `계좌: ${idn.bankName || ""} ${idn.bankAccount || "-"} (${idn.accountHolder || "-"})\n\n`
          + "현재 입력값을 나의 타계정으로 등록할까요?\n(등록해야 제출을 계속할 수 있습니다)";
        if (!confirm(msg)) {
          showToast("제출이 취소되었습니다. 입력 정보를 다시 확인해주세요.", "warning");
          return false;
        }
        const reg = await _registerSubAccountFromOrder(auth, idn);
        if (!reg.ok) {
          showToast(_rvFail("", reg, "타계정 등록에 실패했습니다. 리뷰어 홈 > 내정보에서 확인해주세요."), "error");
          return false;
        }
        _handledIds.add(_idKey);
        showToast(reg.alreadyRegistered
          ? `타계정(${idn.name}) 등록 정보를 확인했습니다.`
          : `타계정(${idn.name}) 등록 완료 — 정보를 다시 확인합니다.`, "success");
        registeredAny = true;
        continue;
      }
      if (r.status === "NEED_CONFIRM") {
        if (orders[r.idx]?.identityConfirmed) continue;
        const msg = "⚠️ 등록된 내정보와 달라 보이는 항목이 있습니다.\n\n"
          + "- " + (r.reasons || []).join("\n- ")
          + "\n\n입력 정보가 정확한지 확인했으며 그대로 제출할까요?";
        if (!confirm(msg)) {
          showToast("제출이 취소되었습니다. 입력 정보를 다시 확인해주세요.", "warning");
          return false;
        }
        if (orders[r.idx]) orders[r.idx].identityConfirmed = true;
      }
    }
    if (pass === 0 && registeredAny) continue;
    return true;
  }

  showToast("타계정 정보를 확인하지 못했습니다. 입력값을 확인한 뒤 다시 제출해주세요.", "error");
  return false;
}

/** 신원 불일치 감지 시 현재 주문 입력값을 타계정으로 자동 등록
 *  ★ 결정 358 후속 — 저장 직전에 받은 목록을 기준(baseSubAccounts)으로 함께 보낸다. 받은 뒤 저장하기까지 그 짧은 사이에
 *    다른 곳(리뷰어 홈·다른 기기)에서 타계정이 바뀌면 서버가 쓰지 않는다(stale_sub_accounts) → **새로 받아 한 번 더**
 *    (사람에게 다시 묻지 않음 — 제출 흐름을 멈추지 않는다). 두 번 연속이면 서버 안내로 멈춘다(다른 등록 실패와 같은 처리).
 *    기준 없이 통째 저장하는 길로 되돌아가지 않는다 — 그 길이 다른 곳에서 고친 타계정을 덮어 지우는 사고다. */
async function _registerSubAccountFromOrder(auth, idn) {
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const prof = await gasGet({ action: "getReviewerProfile", name: auth.name, phone8: auth.phone8 });
      if (!prof?.ok || !prof.profile) {
        return { ok: false, code: prof?.code || "PROFILE_LOAD_FAILED", error: prof?.error || "내정보를 불러오지 못했습니다." };
      }
      const subs = Array.isArray(prof.profile.subAccounts) ? prof.profile.subAccounts : [];
      const base = JSON.parse(JSON.stringify(subs));   // 이 목록을 받고 고쳤다는 기준
      // 같은 전화번호가 이미 있으면 새 행을 추가하지 않는다. 이름까지 같으면 등록 완료로
      // 간주하고, 이름이 다르면 어느 값을 고쳐야 하는지 알려준다.
      const _n = (idn.name || "").replace(/\s+/g, "");
      const _p8 = (idn.phone || "").replace(/[^0-9]/g, "").slice(-8);
      if (!_n || _p8.length !== 8) {
        return { ok: false, code: "SUB_ACCOUNT_IDENTITY_REQUIRED", error: "타계정 이름과 연락처를 확인해주세요." };
      }
      const samePhone = subs.find(s => (s?.phone || "").replace(/[^0-9]/g, "").slice(-8) === _p8);
      if (samePhone) {
        const savedName = (samePhone?.name || "").trim();
        if (savedName.replace(/\s+/g, "") === _n) return { ok: true, alreadyRegistered: true };
        return {
          ok: false,
          code: "SUB_PHONE_NAME_MISMATCH",
          error: `이 연락처는 이미 타계정 '${savedName || "이름 미등록"}'으로 등록되어 있습니다. 입력 이름과 등록 이름을 확인해주세요.`,
        };
      }
      if (subs.length >= 10) {
        return { ok: false, code: "SUB_ACCOUNT_LIMIT", error: "타계정은 최대 10개까지 등록할 수 있습니다. 기존 타계정을 정리한 뒤 다시 시도해주세요." };
      }
      subs.push({
        name: (idn.name || "").trim(),
        phone: (idn.phone || "").trim(),
        incomeName: "", jumin: "",
        address: (idn.address || "").trim(),
        // ★ 타계정별 개별 계좌정보
        bankName: (idn.bankName || "").trim(),
        bankAccount: (idn.bankAccount || "").trim(),
        accountHolder: (idn.accountHolder || "").trim(),
      });
      // origin = 구매양식에서 등록했다는 표시(결정 224 — 관찰용, 동작 무변경)
      const r = await gasPost({ action: "saveSubAccounts", name: auth.name, phone8: auth.phone8, subAccounts: JSON.stringify(subs), baseSubAccounts: JSON.stringify(base), origin: "order_form" });
      if (r?.ok) {
        // 서버가 돌려준 실제 저장 목록(없으면 = 구버전 서버 → 보낸 목록)을 화면의 목록으로
        if (window._reviewerProfile) window._reviewerProfile.subAccounts = Array.isArray(r.subAccounts) ? r.subAccounts : subs;
        return { ok: true, registered: true };
      }
      if (r?.code === "stale_sub_accounts" && attempt === 0) continue;   // 그사이 바뀜 — 새로 받아 한 번 더
      return { ok: false, code: r?.code || "SUB_ACCOUNT_SAVE_FAILED", error: r?.error || "타계정 등록에 실패했습니다." };
    }
    return { ok: false, code: "SUB_ACCOUNT_SAVE_FAILED", error: "타계정 등록에 실패했습니다." };
  } catch (e) {
    console.warn("[subRegister] 실패:", e.message);
    return { ok: false, code: "SUB_ACCOUNT_SAVE_FAILED", error: e.message || "타계정 등록 중 오류가 발생했습니다." };
  }
}

/** 내정보 미등록 게이트 배너 표시 (구매양식 상단) */
function _showProfileGateBanner(missing) {
  const box = document.getElementById("ofProfileGate");
  if (!box) return;
  const items = (missing || []).map(m => `<b>${_safeText(m)}</b>`).join(", ");
  box.innerHTML =
    '<div style="font-size:.9rem;font-weight:700;margin-bottom:6px"><i class="fas fa-user-lock" style="margin-right:6px"></i>내정보 등록이 필요합니다</div>'
    + `<div style="font-size:.8rem;line-height:1.6;margin-bottom:10px">미등록 항목: ${items}<br>구매양식은 내정보(사용자명·전화번호·계좌)를 등록한 리뷰어만 제출할 수 있습니다.</div>`
    + '<a href="index.html#my" target="_blank" rel="noopener" style="display:inline-flex;align-items:center;gap:6px;padding:9px 16px;background:#DC2626;color:#fff;border-radius:9px;font-size:.82rem;font-weight:700;text-decoration:none"><i class="fas fa-id-card"></i> 내정보 등록하러 가기</a>'
    + '<span style="font-size:.72rem;color:#991B1B;margin-left:10px">등록 후 이 화면에서 다시 제출하면 됩니다.</span>';
  box.style.display = "block";
  box.scrollIntoView({ behavior: "smooth", block: "center" });
}

/** 구매양식 진입 시 내정보 완비 여부 미리 안내 (비차단 — 차단은 제출 시) */
async function _precheckProfileGateOnEntry(auth) {
  try {
    if (!auth || !auth.phone8) return;
    const pre = await gasPost({ action: "identityPrecheck", phone8: auth.phone8, orders: [] }, 15000);
    if (pre?.ok && Array.isArray(pre.profileMissing) && pre.profileMissing.length > 0) {
      _showProfileGateBanner(pre.profileMissing);
    }
  } catch (_) { /* 진입 안내는 best-effort */ }
}

/* ══════════════════════════════════════════════════════
   다건 일괄 제출 (submitOrderForm)
   ══════════════════════════════════════════════════════ */
/* ═══ 구매양식 제출 전 마지막 확인 팝업 (모든 제출 공통, [제출완료하기] 단독) ═══
   제출 버튼은 confirmOrderSubmit()을 호출 → 팝업 노출 → [제출완료하기] 시 실제 submitOrderForm() 실행.
   (내부 재제출은 submitOrderForm()을 직접 호출하므로 팝업을 거치지 않는다.) */
// ── 구매캡쳐 미첨부 게이트 ──
//   실측상 "캡처 미첨부" 알림의 85%가 진짜 미첨부였고, 원인은 화면이 캡처를 "(선택) 자동추출"로
//   보여줘 안 올려도 되는 줄 알았기 때문. 문구를 필수로 바꾸고(①) 제출 직전 한 번 더 붙잡는다.
//   ★ 강제 차단이 아니다 — 수기·재제출 등 정당한 무캡처 제출을 막으면 주문 자체가 유실된다.
function _cardsMissingCapture() {
  const out = [];
  for (const cid of (_orderCardIds || [])) {
    if (!document.getElementById(cid)) continue;            // 삭제된 카드 제외
    const src = document.getElementById(cid + "_imgThumb")?.src || "";
    if (!src.startsWith("data:")) out.push(cid);
  }
  return out;
}
function _closeCaptureGate() {
  const m = document.getElementById("captureGateModal"); if (m) m.style.display = "none";
}
function _captureGateAttach() {   // [지금 캡처 올리기] — 첫 미첨부 카드로 스크롤 + 파일 선택 열기
  _closeCaptureGate();
  const cid = (window._captureGateCids || [])[0]; if (!cid) return;
  const zone = document.getElementById(cid + "_imgZone");
  if (zone) { _ofReveal(zone); try { zone.scrollIntoView({ behavior: "smooth", block: "center" }); } catch (_) { zone.scrollIntoView(); } }
  setTimeout(() => { try { document.getElementById(cid + "_imgInput")?.click(); } catch (_) {} }, 320);
}
function _captureGateSkip() {     // [캡처 없이 제출] — 기존 확인 모달로 진행(완료화면·리뷰어홈에서 회수)
  _closeCaptureGate();
  window._captureSkipped = true;
  _openOrderConfirm();
}
function _openOrderConfirm() {
  const m = document.getElementById("orderConfirmModal");
  if (!m) { submitOrderForm(); return; }   // 모달 미존재(하위호환) 시 바로 제출
  m.style.display = "flex";
  _ofFramePlace(m);   // ★ 결정 399: 틀 안이면 지금 보이는 자리에(틀 밖은 무동작)
}
function confirmOrderSubmit() {
  if (window._submitOrderFormInProgress) { console.warn("[confirmOrderSubmit] 제출 진행 중 — 무시"); return; }
  const missing = _cardsMissingCapture();
  const gate = document.getElementById("captureGateModal");
  if (missing.length && gate) {                 // 게이트 모달이 없는 구버전은 기존 흐름 그대로(동작 불변)
    window._captureGateCids = missing;
    const msg = document.getElementById("captureGateMsg");
    if (msg && missing.length > 1) {
      msg.innerHTML = `주문 <b style="color:#111827">${missing.length}건</b>에 구매캡처가 없습니다.<br>`
        + `캡처는 <b style="color:#111827">구매 확인과 리뷰비 정산</b>에 쓰입니다.`;
    }
    gate.style.display = "flex";
    _ofFramePlace(gate);   // ★ 결정 399: 틀 안이면 지금 보이는 자리에(틀 밖은 무동작)
    return;
  }
  if (_PREVIEW_MODE) { _openOrderConfirm(); return; }
  window._captureSkipped = false;
  if (_EMBED_CTX && !_PREVIEW_MODE) { submitOrderForm(); return; }
  _openOrderConfirm();
}
function _closeOrderConfirm() {
  const m = document.getElementById("orderConfirmModal");
  if (m) m.style.display = "none";
}
function _proceedOrderSubmit() {
  _closeOrderConfirm();
  submitOrderForm();
}

/* ★ 결정 398 — 구매양식 제출 앞단(명의 문맥·무캡처 확인)의 통신 실패는 「실패」로 접고 쉬운 한국어로 알린다.
 *   맨 fetch + response.json() 은 끊김(TypeError)·HTML 502(SyntaxError)를 밖으로 던지고 무응답이면 끝없이 기다려
 *   「선택 명의 확인 중…」이 영원히 남았다(점검 2026-11-21 H2). 문구 단일 출처 = api.js apiFriendlyErrorMessage(결정 359). */
/* ★ 결정 473 — 리뷰어 화면 실패 문장 = api.js apiFailText 한 벌(원래 코드는 숨김 · 이유 없으면 「잠시 후 다시 시도해 주세요」). 옛 api.js 면 「앞말 — 원문」. */
function _rvFail(p, src, fb) {
  if (typeof apiFailText === "function") return apiFailText(p, src, fb, { code: false });
  const m = (src && typeof src === "object" ? (src.message || src.error) : src) || fb || "";
  return p ? p + (m ? " — " + m : "") : String(m);
}
function _ofFriendlyErr(err, fallback) {
  if (typeof apiFriendlyErrorMessage === "function") return apiFriendlyErrorMessage(err, fallback);
  return fallback || "인터넷 연결이 불안정해요. 잠시 후 다시 시도해 주세요.";   // 옛 api.js 가 캐시에 남은 경우
}
/** POST(또는 method) JSON — 예외를 던지지 않는다. 시간 제한 20초(본문 읽기까지). 결과 { response, data, error }: error 가 있으면 서버 판정을 받지 못한 것(끊김·시간 초과·JSON 아님). */
async function _ofPostJson(path, body, timeoutMs, method) {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs || 20000) : null;
  let response = null;
  try {
    response = await fetch(API_BASE_URL + path, {
      method: method || "POST", headers: { "Content-Type": "application/json", ..._getAuthHeaders() },
      body: JSON.stringify(body || {}), ...(controller ? { signal: controller.signal } : {}),
    });
    const data = await response.json();
    return { response, data, error: "" };
  } catch (e) {
    const info = { name: e && e.name, message: (e && e.message) || "", networkError: !response, timeout: !!(e && e.name === "AbortError") };
    return { response, data: null, error: _ofFriendlyErr(info, response
      ? "서버에 일시적인 문제가 있어요. 잠시 후 다시 시도해 주세요."
      : "인터넷 연결이 불안정해요. 잠시 후 다시 시도해 주세요.") };
  } finally { if (timer) clearTimeout(timer); }
}
/** 제출 함수 밖으로 던져진 예외의 마지막 정리 — 「제출 중」 표시(_submitOrderFormInProgress)를 반드시 푼다.
 *  ㉮ 주문 요청 전 = [제출] 다시 살림 ㉯ 보냈지만 접수 0건 = [재제출](종전 전체 실패와 같음 · 같은 참여 자리는 서버가 한 번만 받는다)
 *  ㉰ 이미 접수된 주문이 있으면 [제출]을 살리지 않는다(이중 제출 금지) — 표시만 풀고 새로고침을 안내한다. */
function _submitOrderFormEscaped(err, st) {
  try { console.error("[submitOrderForm] 예외로 중단:", err); } catch (_) {}
  if (!window._submitOrderFormInProgress) return;   // 이미 정리됐다(완료 화면 이후 등)
  if (st && st.okCount > 0) {
    window._submitOrderFormInProgress = false;
    const b = document.getElementById("btnOrderFormSubmit");
    if (b) { b.disabled = true; b.innerHTML = '<i class="fas fa-check"></i> 접수됨'; }
    showToast("주문은 접수됐어요. 다시 제출하지 마세요. 화면을 새로고침해 접수 내역을 확인해 주세요.", "warning");
    return;
  }
  if (st && typeof st.resetBtn === "function") st.resetBtn(st.sent ? '<i class="fas fa-redo"></i> 재제출' : undefined);
  else window._submitOrderFormInProgress = false;
  showToast(_ofFriendlyErr(err, "제출을 마치지 못했어요. 다시 눌러 주세요."), "error");
}

async function _prepareIdentityApprovals(orders) {
  if (!_EMBED_CTX || _PREVIEW_MODE) return true;
  try { await _loadOrderIdentityContext(); }
  catch (e) { showToast(_ofFriendlyErr(e, "참여 명의를 확인하지 못했습니다."), "error"); return false; }
  for (const order of orders) {
    const st = _cardAiState[order.cid] || {};
    const hasCapture = String(order.imgThumbSrc || "").startsWith("data:");
    if (hasCapture) {
      if (!st.approvalToken) {
        const panel = document.getElementById("orderIdentityAction");
        if (panel) panel.dataset.cid = order.cid;
        const source = document.getElementById(order.cid + "_identityStatus");
        if (!source?.innerHTML) _renderIdentityMatchState(order.cid, st.extractToken ? "REVIEW" : "ERROR",
          [st.extractToken ? "명의 확인을 완료해주세요." : "캡처 AI 분석을 다시 시도해주세요."],
          !!(st.priorApprovalToken || st.reviewToken || (st.extractToken && (!st.extracted || st.matchError))));
        _syncSubmissionIdentityAction(order.cid);
        panel?.focus({ preventScroll:true });
        panel?.scrollIntoView({ behavior:"smooth", block:"nearest" });
        showToast("제출 버튼 위의 명의 확인 영역에서 확인을 완료해주세요.", "warning");
        return false;
      }
      order.identityApprovalToken = st.approvalToken;
      continue;
    }
    if (!window._captureSkipped) {
      showToast("캡처 없이 제출하려면 예외 확인 버튼을 먼저 선택해주세요.", "warning");
      return false;
    }
    const { response, data, error } = await _ofPostJson("/api/reviewer/order-identity-match/manual-confirm", _reviewerIdentityRequestBody({
      mode:"no_capture", manualConfirmed:true,
      formFields:{ recipient:order.recipient, phone:order.phone, address:order.address },
    }));
    // 결정 398: 확인을 받지 못했으면(끊김·시간 초과·HTML 502) 제출하지 않는다(fail-closed) — 부르는 쪽이 버튼을 푼다.
    if (error) { showToast(error, "error"); return false; }
    if (!response.ok || !data?.ok) { showToast(_ofFriendlyErr(data?.error, "무캡처 확인에 실패했습니다."), "error"); return false; }
    order.identityApprovalToken = data.approvalToken;
  }
  return true;
}

async function _saveOrderShoppingIdIfRequested(order) {
  const checkbox = document.getElementById(order.cid + "_saveIdChk");
  if (!checkbox?.checked || !_activeIdentityContext?.selectedIdentity?.identityKey) return;
  // 결정 398: 주문 접수 뒤 제출 루프 안에서 기다리는 요청이다 — 무응답이면 「제출 중」이 끝나지 않으므로 시간 제한 도우미로.
  const { response, data, error } = await _ofPostJson("/api/reviewer/profile/identities/"
    + encodeURIComponent(_activeIdentityContext.selectedIdentity.identityKey) + "/shopping-id",
    { shoppingId: order.userId || "" }, 15000, "PATCH");
  if (error) throw new Error(error);
  if (!response.ok || !data?.ok) throw new Error(_ofFriendlyErr(data?.error, "아이디를 명의에 저장하지 못했습니다."));
  checkbox.checked = false;
}

/** 관리자 미리보기 전용 완료 처리. 주문·첨부·작업보드 API를 호출하지 않는다. */
function _finishPreviewSubmit() {
  _closeOrderConfirm();
  _embedPost({
    type: "order-submitted",
    simulation: true,
    successCount: 1,
    campaignHold: "simulation",
    results: [{ ok: true, simulation: true }],
  });
  showToast("가상 제출이 완료되었습니다. 실제 작업 기록은 남지 않습니다.", "success");
}

async function submitOrderForm() {
  if(_dualPurchaseController) return _dualPurchaseController.submitFromUi();
  if(_dualPurchaseLoading || (_EMBED_CTX && new URLSearchParams(location.search).get('dual')==='1')) { showToast('동시진행 정보를 확인하지 못했습니다. 새로고침해주세요.','error'); return; }
  // ★ 최종 방어선: 재제출 등 팝업을 건너뛰는 내부 호출까지 포함해 미리보기에서는 주문이 절대 생성되지 않는다.
  if (_PREVIEW_MODE) { _finishPreviewSubmit(); return; }
  // ★ 결정 243: 인기 공고 양식 — 카드 수가 남은 참여권보다 많으면 한 번 안내(막지 않음 · [참여하러 가기]를 고르면 제출하지 않고 이동)
  if (!(await _popularGateBeforeSubmit())) { try { location.href = "campaign.html?id=" + encodeURIComponent(_POPULAR_GATE.campaignId); } catch (_) {} return; }
  // ★ 결정 252: 정원이 찬 상품이면 한 번 안내(막지 않음 · [참여 가능한 상품 보기]를 고르면 제출하지 않고 공고로)
  const _ofr = await _optionFullBeforeSubmit();
  if (_ofr !== true) { if (_ofr === "go") { try { location.href = "campaign.html?id=" + encodeURIComponent(_OPTION_FULL.campaignId); } catch (_) {} } return; }
  window._capUploads = [];   // 캡처 첨부/업로드 추적 초기화(재제출 시 이전 결과 잔존 방지)
  if (window._submitOrderFormInProgress) { console.warn("[submitOrderForm] 진행 중 — 무시"); return; }
  window._submitOrderFormInProgress = true;
  const btn = document.getElementById("btnOrderFormSubmit");
  // ★ 결정 399: 「처리 중…」으로 바꾸기 전 버튼 글자를 기억해 두고, 제출 앞단에서 멈추면(결정 398 길) 그 글자로 되돌린다.
  //   예전엔 기본값 '제출' 로 되돌려 [구매양식 제출] 이 [제출] 로 바뀌었다. [재제출] 처럼 글자를 넘기는 길은 그대로.
  const _btnOrigHtml = btn ? btn.innerHTML : "";
  const _btnOrigBg = btn ? btn.style.background : "", _btnOrigColor = btn ? btn.style.color : "";
  if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 처리 중...'; }

  function _resetBtn(label) {
    window._submitOrderFormInProgress = false;
    if (btn) {
      btn.disabled = false;
      const _orig = (/처리 중/.test(_btnOrigHtml) ? "" : _btnOrigHtml) || '<i class="fas fa-paper-plane"></i> 구매양식 제출';
      btn.innerHTML = label || _orig;
      if (!label) {
        _syncSubmissionIdentityAction();
        // 틀 안에서는 명의 확인 줄 맞추기가 할 일이 없을 때 글자를 '제출' 로 덮는다 → 그때만 누르기 전 글자로 되돌린다
        //   (「내 주문이 맞습니다」·「다른 캡처 올리기」·「확인 중…」 같은 명의 확인 글자는 그대로 둔다).
        if (String(btn.textContent || "").trim() === "제출") btn.innerHTML = _orig;
      }
      // 재제출 모드가 아니면 스타일을 누르기 전 그대로(보통은 빈 값 = 초기화 · 이미 [재제출] 이었으면 그 빨간 모양 유지)
      if (!label) {
        btn.style.background = _btnOrigBg;
        btn.style.color = _btnOrigColor;
      }
    }
  }

  const ctx = window._orderFormCtx || {};
  // ★ 결정 398: 이 아래에서 어떤 예외가 나도 「제출 중」 표시를 남기지 않는다(맨 아래 catch → _submitOrderFormEscaped).
  //   _sofSent = 주문 요청을 한 번이라도 보냈나(결과를 모르면 [재제출] — 자동으로 다시 보내지 않는다) · successCount = 접수된 건수.
  let _sofSent = false;
  let successCount = 0;
  try {
  // 캠페인 구매양식은 캠페인·신청건·홀드 토큰으로 서버가 문맥을 확정한다.
  // 시트 ID·탭명·gid 및 레거시 GAS URL은 제출 조건이 아니다.

  // 날짜 생성
  const now = new Date();
  const days = ["일","월","화","수","목","금","토"];
  const dateStr = `${now.getMonth()+1} / ${now.getDate()} (${days[now.getDay()]})`;

  // 결정 288: 2장째 판독(그 앞의 첫 장 판독 포함)이 아직 돌고 있으면 끝날 때까지 기다린다(코드리뷰) —
  // 기다리지 않으면 2장째에만 보이는 배송메세지 서명이 빠진 채 제출된다. 판독 자체에 35초 제한이 있지만 한 번 더 상한을 둔다.
  {
    const waits = [];
    _orderCardIds.forEach(c => { const s = _cardAiState[c]; if (s && s.img2) { if (s.img2Chain) waits.push(s.img2Chain); if (s.img2.pending) waits.push(s.img2.pending); } });
    if (waits.length) {
      if (btn) btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 2장째 사진 확인 중...';
      await Promise.race([Promise.allSettled(waits), new Promise(r => setTimeout(r, 45000))]);
      if (btn) btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 처리 중...';
    }
  }

  // ── 제출 전 공유값 최종 동기화 ──
  _syncAllSharedBeforeSubmit();

  // ★ 배치: 사진 수취인 ≠ 참여 명의인 카드가 확인 없이 남아 있으면 제출하지 않는다
  //   (남의 명의로 주문이 접수되면 시트 행·정산 귀속·리뷰 매칭이 통째로 어긋난다)
  if (!_batchIdentityGuard()) { _resetBtn(); return; }
  // ★ 배치는 "1번과 동일"이 기본 해제라 빈 계좌칸만 1번 카드에서 채운다(주문자는 건드리지 않는다).
  //   필수값 검증보다 **먼저** 해야 한다 — 뒤에 두면 빈 계좌칸이 검증 오류로 잡힌다.
  if (_BATCH) _batchFillEmptyBankFromFirst();

  // ── 옵션 검사 (1번 카드 기준) ──
  const pickerWrap = document.getElementById("of_option_picker_wrap");
  if (pickerWrap && pickerWrap.style.display !== "none" && _selectedOptKey === null) {
    showToast("먼저 본인의 옵션을 선택해주세요.", "warning");
    _ofReveal(pickerWrap).scrollIntoView({ behavior: "smooth", block: "center" });
    _resetBtn(); return;
  }

  // ── ★ 리뷰어 옵션 드롭다운 검사 (matched=0 시 드롭다운 선택 필수) ──
  if (_reviewerSelectedOptions && !_selectedOptKey) {
    const unselected = Object.entries(_reviewerSelectedOptions).filter(([,v]) => !v);
    if (unselected.length > 0) {
      showToast("옵션을 선택해주세요: " + unselected.map(([k]) => k).join(", "), "warning");
      const pickerEl = document.getElementById("of_option_picker_wrap");
      if (pickerEl) _ofReveal(pickerEl).scrollIntoView({ behavior: "smooth", block: "center" });
      _resetBtn(); return;
    }
  }
  // ★ 2026-10-02 B안: 상품이 여럿인 작업은 카드마다 「구매한 상품」을 골라야 제출된다
  if (_ofpActive()) {
    const _ofpMiss = _orderCardIds.filter(c => !_OFP.pick[c]);
    if (_ofpMiss.length) {
      showToast("구매한 상품을 골라주세요.", "warning");
      _ofReveal(document.getElementById(_ofpMiss[0] + "_prodPick"))?.scrollIntoView({ behavior: "smooth", block: "center" });
      _resetBtn(); return;
    }
  }

  // ── 각 카드 입력값 수집 및 유효성 검사 ──
  const gv = id => (document.getElementById(id)?.value || "").trim();

  // 1번 카드 공통 값 (주문자/은행/예금주 원본)
  const firstCid  = _orderCardIds[0];
  const firstOrderer   = gv("of_orderer");
  const firstBank      = gv("of_bank");
  const firstAccount   = gv("of_account");
  const firstDepositor = gv("of_depositor");

  let hasError = false;

  // 주문자 필수 — ★ 칸이 보일 때만(감춰져 있으면 서버가 로그인 이름으로 채운다)
  if (_ordererPickerOn() && !firstOrderer) { _ofShowError("of_orderer"); hasError = true; }

  // ★ 주문번호·비고 제외 전 항목 필수 (카드별)
  //   - 주문자/은행/계좌/예금주는 "1번과 동일" 체크 시 1번 카드 값을 유효값으로 인정
  //   - nc모드 2번(쿠팡)도 캡처에서 확인한 수취인/연락처/주소를 독립 기록
  const _missingLabels = [];
  _orderCardIds.forEach((cid, idx) => {
    const isFirst = idx === 0;
    const isCoupangCard = window._ncMode && idx === 1;
    const chkSame = !isFirst && !isCoupangCard && document.getElementById(cid + "_sameChk")?.checked;

    // 각 카드 개별 필수: 아이디 / 수취인 / 연락처 / 배송주소 / 결제금액
    const perCard = [
      [cid + "_userId", "아이디"],
      [cid + "_price", "결제금액"],
    ];
    perCard.push([cid + "_recipient", "수취인"], [cid + "_phone", "연락처"], [cid + "_address", "배송주소"]);
    perCard.forEach(([id, label]) => {
      if (!gv(id)) { _ofShowError(id); _missingLabels.push(label); hasError = true; }
    });

    // 주문자/은행/계좌/예금주 — 공유 로직 반영한 유효값 기준
    if (!isFirst && !isCoupangCard && !chkSame) {
      if (_ordererPickerOn() && !gv(cid + "_orderer")) { _ofShowError(cid + "_orderer"); _missingLabels.push("주문자"); hasError = true; }
      if (!gv(cid + "_bank"))     { _ofShowError(cid + "_bank");     _missingLabels.push("은행"); hasError = true; }
      if (!gv(cid + "_account"))  { _ofShowError(cid + "_account");  _missingLabels.push("계좌"); hasError = true; }
      if (!gv(cid + "_depositor")){ _ofShowError(cid + "_depositor");_missingLabels.push("예금주"); hasError = true; }
    }
  });
  // 1번 카드(=공유 원본) 은행/계좌/예금주 필수
  if (!firstBank)      { _ofShowError("of_bank");      _missingLabels.push("은행"); hasError = true; }
  if (!firstAccount)   { _ofShowError("of_account");   _missingLabels.push("계좌"); hasError = true; }
  if (!firstDepositor) { _ofShowError("of_depositor"); _missingLabels.push("예금주"); hasError = true; }

  // ★ nc 모드: 쿠팡 결제금액 필수 + 동일인 검증 확인
  if (window._ncMode && _orderCardIds.length >= 2 && !_activeIdentityContext) {
    const coupangCid = _orderCardIds[1];
    const cpPrice = gv(coupangCid + "_price");
    if (!cpPrice) {
      _ofShowError(coupangCid + "_price");
      hasError = true;
    }
    const cpOrderNum = gv(coupangCid + "_orderNumber");
    if (!cpOrderNum) {
      _ofShowError(coupangCid + "_orderNumber");
      hasError = true;
    }
    // 동일인 검증 미통과 확인
    if (!window._ncVerifyPassed) {
      const manualEl = document.getElementById(coupangCid + "_manualCheck");
      const manualChk = document.getElementById(coupangCid + "_manualChk");
      if (!manualChk?.checked) {
        // 검증 박스가 표시되어 있는지 확인
        const verifyEl = document.getElementById(coupangCid + "_ncVerify");
        if (verifyEl && verifyEl.style.display !== "none") {
          showToast("⚠️ 쿠팡 캡처를 업로드하거나 수동 확인 체크박스를 선택해주세요.", "warning");
          verifyEl.scrollIntoView({ behavior: "smooth", block: "center" });
          _resetBtn(); return;
        }
      }
    }
  }

  if (hasError) {
    const firstErr = document.querySelector(".of-input--error");
    if (firstErr) _ofReveal(firstErr).scrollIntoView({ behavior: "smooth", block: "center" });
    const _uniqMissing = [...new Set(_missingLabels)];
    showToast(_uniqMissing.length
      ? "필수 항목을 입력해주세요: " + _uniqMissing.join(", ")
      : "필수 항목을 입력해주세요.", "warning");
    _resetBtn(); return;
  }

  // ★ 가림문자 포함 검사(결정 475): 별표가 남은 받는 분·연락처·주소는 **어느 길로 들어온 구매양식이든** 제출하지 않는다
  //   (공고 구매양식·직접 링크 공통 · 서버도 같은 판정으로 한 번 더 거절한다). 판정 = MaskedText 한 곳.
  {
    let maskField = null;
    for (const cid of _orderCardIds) {
      for (const f of ["recipient", "phone", "address"]) {
        const el = document.getElementById(cid + "_" + f);
        if (el && _hasIdentityMask(el.value, f)) {
          if (!maskField) maskField = el;
          el.classList.add("of-input--error");
          el.classList.add("is-mask-need");
        }
      }
    }
    if (maskField) {
      _ofReveal(maskField).scrollIntoView({ behavior: "smooth", block: "center" });
      try { maskField.focus({ preventScroll: true }); } catch (_) { /* noop */ }
      showToast(_SD_MASK_MSG, "warning");
      _resetBtn(); return;
    }
  }

  // ★ v9.14: 소득신고 유효성 검사 (카드별)
  if (window._incomeType === "소득신고") {
    for (let i = 0; i < _orderCardIds.length; i++) {
      const r = _validateCardIncomeInput(_orderCardIds[i]);
      if (!r.ok) { _resetBtn(); return; }
    }
  }
  const _incomeValid = _validateIncomeInput(); // 기존 공통 섹션 체크 (ofIncomeSection용 레거시)

  // 각 카드 페이로드 수집
  const orders = _orderCardIds.map((cid, idx) => {
    const isFirst = idx === 0;
    const isCoupangCard = window._ncMode && idx === 1; // nc 모드에서 2번 카드는 쿠팡
    const chk = !isFirst && !isCoupangCard && document.getElementById(cid+"_sameChk");
    const useSame = !isFirst && !isCoupangCard && chk?.checked;

    // 쿠팡 카드는 네이버 카드의 주문자/은행/예금주 재사용
    const orderer   = isCoupangCard ? firstOrderer   : (isFirst ? firstOrderer   : (useSame ? firstOrderer   : gv(cid+"_orderer")));
    const bank      = isCoupangCard ? firstBank      : (isFirst ? firstBank      : (useSame ? firstBank      : gv(cid+"_bank")));
    const account   = isCoupangCard ? firstAccount   : (isFirst ? firstAccount   : (useSame ? firstAccount   : gv(cid+"_account")));
    const depositor = isCoupangCard ? firstDepositor : (isFirst ? firstDepositor : (useSame ? firstDepositor : gv(cid+"_depositor")));

    const priceRaw = document.getElementById(cid+"_price")?.value || "";
    const price    = priceRaw.replace(/[^0-9]/g, "");

    // 각 쇼핑몰 캡처에서 확인한 값을 그대로 기록한다. 같은 장소라도 도로명/지번 표기가 다를 수 있어
    // 네이버 값을 쿠팡 카드에 복사하면 캡처 원문 보존 및 승인토큰 결속이 깨진다.
    const recipient = gv(cid+"_recipient");
    const phone     = gv(cid+"_phone");
    const address   = gv(cid+"_address");

    // ★ v9.14: 카드별 소득신고 정보 수집
    // - 1번 카드: 직접 입력값 사용
    // - 2번째+ 카드: "동일" 체크 시 1번 카드 값 복사, 해제 시 독립 입력값 사용
    let cardIncomeName = "";
    let cardResidentNo = "";
    if (window._incomeType === "소득신고") {
      const incBlock = document.getElementById(cid + "_incomeBlock");
      if (incBlock && incBlock.style.display !== "none") {
        // "동일" 체크 상태면 1번 카드 값 사용
        const incomeSameChk = document.getElementById(cid + "_incomeSameChk");
        if (!isFirst && incomeSameChk?.checked) {
          const firstCid = _orderCardIds[0];
          cardIncomeName = (document.getElementById(firstCid + "_incomeName")?.value || "").trim();
          cardResidentNo = (document.getElementById(firstCid + "_residentNo")?.value || "").replace(/[^0-9]/g, "");
        } else {
          cardIncomeName = (document.getElementById(cid + "_incomeName")?.value || "").trim();
          cardResidentNo = (document.getElementById(cid + "_residentNo")?.value || "").replace(/[^0-9]/g, "");
        }
        // 주민번호 형식화: 000000-0000000
        if (cardResidentNo.length === 13) {
          cardResidentNo = cardResidentNo.slice(0,6) + "-" + cardResidentNo.slice(6);
        }
      }
    }

    return {
      cid,                                    // ★ 배치: 카드↔홀드 앵커(제출 루프가 이 값으로 홀드를 찾는다)
      orderer,
      recipient,
      userId:         gv(cid+"_userId"),
      phone,
      address,
      bank, account, depositor, price,
      orderNum:       gv(cid+"_orderNumber"),
      memo:           gv(cid+"_memo"),
      // 배치는 카드(=명의)마다 참여 옵션이 다르다 — 홀드에 저장된 옵션을 그대로 싣는다(서버가 최종 권위).
      selectedOptKey: _BATCH ? ((_BATCH.byCid[cid] || {}).optionKey || "")
                             : (isFirst ? (_selectedOptKey || _buildReviewerOptKey() || "") : ""),
      imgThumbSrc:    document.getElementById(cid+"_imgThumb")?.src || "",
      mimeType:       (() => { const s=document.getElementById(cid+"_imgThumb")?.src||""; return s.startsWith("data:")?s.split(";")[0].split(":")[1]:""; })(),
      isCoupang:      isCoupangCard,  // GAS에서 쿠팡 컬럼 구분용
      ncMode:         !!window._ncMode,
      // ★ v9.14: 카드별 소득신고 정보
      incomeName:     cardIncomeName,
      residentNo:     cardResidentNo,
      // ★ 신원검증: 캡처 AI 추출값 스냅샷 (캡처 있으면 추출값 우선 대조 — 서버 정책)
      extractedRecipient: _cardAiState[cid]?.extracted?.recipient || "",
      extractedPhone:     _cardAiState[cid]?.extracted?.phone     || "",
      extractedAddress:   _cardAiState[cid]?.extracted?.address   || "",
      // ★ 2026-10-02 B안: 고른 상품 + 캡처에서 읽은 상품명(서버가 짝지어 다르면 로그에 남긴다)
      selectedProduct:    _ofpActive() ? (_OFP.pick[cid] || "") : "",
      productCaptureName: _ofpActive() ? (_OFP.capName[cid] || "") : "",
      // ★ 결정 230: 캡처 판독값 원본 — 참여 공고(홀드) 제출일 때만 아래 payload 가 싣는다
      productCaptureRaw:    _OFP.capName[cid] || "",
      productCaptureOptRaw: _OFP.capOpt[cid] || "",
      productCapturePriceRaw: (_cardAiState[cid] && _cardAiState[cid].extracted && _cardAiState[cid].extracted.price) || "",
      // 부품은 지금 판독(extracted)이 있고 그 사진의 것일 때만 싣는다(캡처를 바꾸거나 지운 뒤 남은 부품 방지 · Codex 리뷰 2026-12-08)
      productCapturePaymentRaw: (() => { const s0 = _cardAiState[cid]; return (s0 && s0.extracted && s0.priceParts && (!s0.priceParts.imageHash || s0.priceParts.imageHash === s0.imageHash)) ? JSON.stringify(s0.priceParts) : ""; })(),
      deliveryMemoToken:  (_cardAiState[cid] && _cardAiState[cid].deliveryMemoToken) || "",
      // ★ 결정 288: 구매캡처 두 번째 장(선택) — 사진과 그 사진에서 읽은 배송메세지 서명. 첫 장이 없으면 싣지 않는다.
      img2Src:            (document.getElementById(cid+"_imgThumb")?.src || "").startsWith("data:") ? (_cardAiState[cid]?.img2?.dataUrl || "") : "",
      img2Mime:           _cardAiState[cid]?.img2?.mime || "",
      deliveryMemoToken2: _cardAiState[cid]?.img2?.memoToken || "",
      // ★ 결정 300: 두 번째 사진을 서버가 받았다는 서명 — 필수 배송메세지 「직원 확인 요청」의 전제
      capture2Token:      _cardAiState[cid]?.img2?.capture2Token || "",
      identityConfirmed:  false
      ,saveShoppingId: !!document.getElementById(cid+"_saveIdChk")?.checked
    };
  });

  // ── 중복 검사 제거 (v2.16.7): 시트 기록 시점에서 서버가 자동 필터링 ──
  window._dupIgnored = false;
  window._dupPayload = null;

  // ═══ 내정보 게이트 + 신원 사전검증 (제출 전) ═══
  // 프로필(사용자명/전화/주소/계좌) 미등록 → 차단, 신원 불일치 → 타계정 등록/확인 다이얼로그
  if (_activeIdentityContext || (_EMBED_CTX && !_PREVIEW_MODE)) {
    if (btn) btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 선택 명의 확인 중...';
    const ready = await _prepareIdentityApprovals(orders);
    if (!ready) { _resetBtn(); return; }
  } else {
    const _idAuth = window._slotAuth || {};
    if (_idAuth.phone8) {
      if (btn) btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 내정보 대조 중...';
      const _goOn = await _runIdentityPrecheck(_idAuth, orders);
      if (!_goOn) { _resetBtn(); return; }
    }
  }

  if (btn) btn.innerHTML = `<i class="fas fa-spinner fa-spin"></i> 제출 중... (0/${orders.length})`;

  // ★★★ Phase 5: 슬롯 매칭 API 호출 (제출 전) — 15초 타임아웃 ★★★
  let slotInfo = null;
  const slotAuth = window._slotAuth || {};
  // ★ 배치는 이 왕복을 생략한다 — 서버가 항상 {mode:'append'} 를 즉시 반환하는 no-op 인데
  //   카드당 최대 15초 타임아웃이라 총 제출시간이 홀드 TTL 을 그대로 갉아먹는다(후행 건 지각 유발).
  if (!_BATCH && slotAuth.name && ctx.sheetId && ctx.tabName) {
    try {
      const slotPayload = {
        action: "findSlot",
        sheetId: ctx.sheetId,
        gid: ctx.gid || "",
        tabName: ctx.tabName,
        loginName: slotAuth.name,
        phone8: slotAuth.phone8 || "",
        profileName: orders[0]?.orderer || slotAuth.name
      };
      const slotRes = await gasPost(slotPayload, 15000);
      if (slotRes?.ok && slotRes.mode === 'slot' && slotRes.rowNumber) {
        slotInfo = slotRes;
        console.log("[슬롯매칭] 성공:", slotRes.matchType, "→ 행", slotRes.rowNumber, "인애드명:", slotRes.inadName);
      } else {
        console.log("[슬롯매칭] append 모드:", slotRes?.reason || "no slot");
      }
    } catch(slotErr) {
      console.warn("[슬롯매칭] API 오류 (append 모드로 진행):", slotErr.message);
    }
  }

  // ── 각 주문 순차 제출 ──
  const mirrorStatuses = [];   // ★ 제출 응답의 시트반영 상태(queued/failed/pending_no_row) 수집 → 완료화면 즉시 안내용

  const results = [];   // ★ 배치: 명의별 결과(부모 화면이 단수 값 하나로 거짓말하지 않게)
  for (let i = 0; i < orders.length; i++) {
    const o = orders[i];
    // ★ 배치: 이 카드에 결속된 홀드. 없으면(단건) 기존 _EMBED_CTX 경로 그대로.
    const bh = _BATCH ? _BATCH.byCid[o.cid] : null;
    if (bh && _BATCH.done[bh.app]) {           // 이미 제출된 명의(부분 실패 후 재제출) — 건너뛴다
      results.push({ phone8: bh.phone8, name: bh.name, ok: true, hold: "confirmed", skipped: true });
      continue;
    }
    if (bh && bh.expiresAt && Date.parse(bh.expiresAt) <= Date.now()) {
      results.push({ phone8: bh.phone8, name: bh.name, ok: false, error: "참여 시간이 만료됐어요(운영자 문의)" });
      _batchMarkExpired(o.cid);
      continue;
    }
    if (btn) btn.innerHTML = `<i class="fas fa-spinner fa-spin"></i> 제출 중... (${i+1}/${orders.length})`;

    // ★ Phase 5: 다건 제출 시 2번째+ 주문도 슬롯 매칭 (이전 제출로 캐시 무효화됨)
    let currentSlotInfo = (i === 0) ? slotInfo : null;
    if (!_BATCH && i > 0 && slotAuth.name && ctx.sheetId && ctx.tabName) {
      try {
        const slotPayload2 = {
          action: "findSlot",
          sheetId: ctx.sheetId,
          gid: ctx.gid || "",
          tabName: ctx.tabName,
          loginName: slotAuth.name,
          phone8: slotAuth.phone8 || "",
          profileName: o.orderer || slotAuth.name
        };
        const slotRes2 = await gasPost(slotPayload2, 15000);
        if (slotRes2?.ok && slotRes2.mode === 'slot' && slotRes2.rowNumber) {
          currentSlotInfo = slotRes2;
          console.log(`[슬롯매칭 ${i+1}] 성공:`, slotRes2.matchType, "→ 행", slotRes2.rowNumber);
        }
      } catch(slotErr2) { console.warn(`[슬롯매칭 ${i+1}] 오류:`, slotErr2.message); }
    }

    const payload = {
      action: "submitOrderForm",
      sheetId: ctx.sheetId, gid: ctx.gid||"", tabName: ctx.tabName,
      orderer: o.orderer, recipient: o.recipient, userId: o.userId,
      phone: o.phone, address: o.address,
      bank: o.bank, account: o.account, depositor: o.depositor,
      price: o.price, orderNum: o.orderNum, memo: o.memo,
      selectedOptKey: o.selectedOptKey, dateStr,
      isCoupang: o.isCoupang ? "true" : "false",
      ncMode: o.ncMode ? "true" : "false",
      // ★ v9.14: 카드별 소득신고 정보 (소득신고 진행방식인 경우에만 값 존재)
      incomeName: o.incomeName || "",
      jumin:      o.residentNo  || "",
      // ★ Phase 5: 슬롯 매칭 정보 (각 주문마다 개별 슬롯 매칭)
      slotRowNumber: currentSlotInfo ? currentSlotInfo.rowNumber : "",
      slotInadName: currentSlotInfo ? currentSlotInfo.inadName : "",
      loginPhone8: slotAuth.phone8 || "",
      loginName: slotAuth.name || "",
      // ★ 신원검증: 캡처 AI 추출값(있으면 서버가 이 값 우선 대조) + 사전확인 플래그
      extractedRecipient: o.extractedRecipient || "",
      extractedPhone:     o.extractedPhone     || "",
      extractedAddress:   o.extractedAddress   || "",
      selectedProduct:    o.selectedProduct    || "",
      // ★ 결정 230: 참여 공고(홀드) 제출이면 캡처에서 읽은 상품명·옵션을 함께 보낸다 — 서버가 고른 상품과 다르면
      //   PRODUCT_MISMATCH 로 되묻는다(아래). 홀드가 없는 구매양식은 종전 값(B안) 그대로.
      //   ★ 결정 237: 홀드 없는 제출도 캡처 원본 글자를 싣는다 — 상품을 고르지 않은 제출이면 서버가 이 글자로 한 상품이 확실할 때만
      //     상품 칸을 채운다(응답 뒤 · 서버의 홀드 대조(결정 230)는 홀드가 있을 때만이라 영향 없음).
      productCaptureName: o.productCaptureName || o.productCaptureRaw || "",
      productCaptureOption: o.productCaptureOptRaw || "",
      productCapturePrice:  (bh || (_EMBED_CTX && _EMBED_CTX.app)) ? (o.productCapturePriceRaw || "") : "",
      // ★ 읽은 부품이 없으면 키 자체를 싣지 않는다 — 종전 제출 payload 와 바이트까지 같게(dualChannelReviewerUi 가드).
      ...(((bh || (_EMBED_CTX && _EMBED_CTX.app)) && o.productCapturePaymentRaw) ? { productCapturePayment: o.productCapturePaymentRaw } : {}),
      // ★ 결정 245: 캡처에서 AI 가 읽은 배송메세지(서버 서명) — 서버가 서명에서만 글을 꺼내 주문에 남긴다.
      deliveryMemoToken:  o.deliveryMemoToken || "",
      // ★ 결정 288: 첫 장에 배송메세지가 없으면(잘림) 서버가 두 번째 장의 서명을 쓴다.
      deliveryMemoToken2: o.deliveryMemoToken2 || "",
      // ★ 결정 300: 두 번째 사진을 서버가 받았다는 서명(필수 배송메세지 직원 확인 요청은 이것이 있어야 받는다)
      capture2Token:      o.capture2Token || "",
      identityConfirmed:  o.identityConfirmed ? "true" : "false",
      identityApprovalToken: o.identityApprovalToken || "",
      // ★ 참여형 캠페인 홀드 확정 문맥(M2) — embed 진입일 때만 전송. 서버가 소유권 3중검증 후 확정
      //   배치는 **그 카드에 결속된 홀드**를 싣는다(요청 1건 = 홀드 1건이라는 서버 계약 그대로).
      ...(bh ? {
        campaignId: _EMBED_CTX.campId,
        campaignApplicationId: bh.app,
        holdToken: bh.holdToken,
        holdPhone8: bh.phone8,
      } : (_EMBED_CTX && _EMBED_CTX.app ? {
        campaignId: _EMBED_CTX.campId,
        campaignApplicationId: _EMBED_CTX.app,
        holdToken: _EMBED_CTX.holdToken,
        holdPhone8: _EMBED_CTX.holdPhone8,
      } : {}))
    };

    try {
      let res;
      // ★ 결정 398(L6): gasPost 는 끊김·시간 초과를 예외가 아니라 { ok:false, networkError } 로 돌려준다(결정 359) —
      //   예전의 "실패하면 1회 재시도" 분기는 실행된 적이 없다. 결과를 모르는 주문을 화면이 스스로 다시 보내지 않는다
      //   (홀드 없는 직접 링크 주문은 서버가 같은 주문을 가려 주지 못한다) → 실패 안내 + [재제출]을 사람이 누른다.
      _sofSent = true;
      res = await gasPost(payload, 30000);
      if (!res) throw new Error("서버 응답이 없습니다.");

      // ★ 결정 230: 캡처 속 상품이 고른 상품과 다르다 — 실제로 산 상품을 고르게 하고 그 값으로 다시 제출한다.
      //   (그 상품 자리가 없으면 서버가 PRODUCT_UNAVAILABLE 로 막고, 아래 공통 실패 처리가 그 문구를 보여준다)
      if (!res.ok && res.code === "PRODUCT_MISMATCH") {
        const picked = await _pmvAsk(res, orders.length > 1 ? (i + 1) : 0);
        if (!picked) {
          showToast((orders.length > 1 ? `${i+1}번째 주문은 ` : "") + "제출하지 않았어요. 산 상품을 확인한 뒤 다시 제출해 주세요.", "warning");
          results.push({ phone8: bh ? bh.phone8 : "", name: bh ? bh.name : "", ok: false, error: "산 상품 확인이 필요해 제출하지 않았어요" });
          continue;
        }
        payload.confirmedProductKey = picked;
        try { res = await gasPost(payload, 30000); } catch(_) { throw new Error("서버 연결 실패 (상품 확인 후 제출)"); }
        if (!res) throw new Error("서버 응답이 없습니다.");
      }
      // ★ 결정 236 ④: "고른 상품이 맞다"고 했는데 결제금액이 다른 상품 가격 — 한 번 더 묻는다.
      //   다시 확인하고도 맞다 → priceRecheckAck 로 접수(담당자 확인 기록) · 금액이 같은 상품 → 그 키로 보내 서버가 막는다 · 닫기 → 제출 안 함.
      if (!res.ok && res.code === "PRODUCT_PRICE_RECHECK") {
        const again = await _pmvAsk(res, orders.length > 1 ? (i + 1) : 0, "recheck");
        if (!again) {
          showToast((orders.length > 1 ? `${i+1}번째 주문은 ` : "") + "제출하지 않았어요. 주문 내역(결제금액)을 다시 확인한 뒤 제출해 주세요.", "warning");
          results.push({ phone8: bh ? bh.phone8 : "", name: bh ? bh.name : "", ok: false, error: "결제금액 확인이 필요해 제출하지 않았어요" });
          continue;
        }
        if (res.chosen && again === res.chosen.key) payload.priceRecheckAck = "true";
        else payload.confirmedProductKey = again;
        try { res = await gasPost(payload, 30000); } catch(_) { throw new Error("서버 연결 실패 (결제금액 확인 후 제출)"); }
        if (!res) throw new Error("서버 응답이 없습니다.");
      }
      // ★ 결정 289 ③-다: 결제금액이 고른 개수가 아니라 다른 개수의 금액 — 실제로 산 개수를 묻는다.
      //   고른 개수 = 그 개수로 다시 보내 접수(담당자 확인 기록) · 다른 개수 = 그 개수로 보내 서버가 막는다 · 닫기 = 제출 안 함.
      if (!res.ok && res.code === "PRODUCT_QTY_MISMATCH") {
        const _q = (v) => ({ key: String((v && v.qty) || ""), label: (v && v.label) || ((v && v.qty) + "개") });
        const pickedQty = await _pmvAsk({ paid: res.paid, chosen: _q(res.chosen), captured: _q(res.captured) }, orders.length > 1 ? (i + 1) : 0, "qty");
        if (!pickedQty) {
          showToast((orders.length > 1 ? `${i+1}번째 주문은 ` : "") + "제출하지 않았어요. 산 개수를 확인한 뒤 다시 제출해 주세요.", "warning");
          results.push({ phone8: bh ? bh.phone8 : "", name: bh ? bh.name : "", ok: false, error: "산 개수 확인이 필요해 제출하지 않았어요" });
          continue;
        }
        payload.confirmedPurchaseQty = pickedQty;
        try { res = await gasPost(payload, 30000); } catch(_) { throw new Error("서버 연결 실패 (개수 확인 후 제출)"); }
        if (!res) throw new Error("서버 응답이 없습니다.");
      }
      // ★ 결정 230: 잘못 구매(고른 상품과 다른 상품) — 서버가 막았다. 경고로 알리고 이 주문은 제출하지 않는다.
      // ★ 결정 252: 정원이 찬 상품 — 서버가 접수를 거절했다(화면 확인을 지나쳤거나 그사이 찬 경우). 이 주문은 제출하지 않는다.
      if (!res.ok && res.code === "OPTION_FULL") {
        const fmsg = res.error || "모집이 끝난 상품이라 접수할 수 없어요. 이미 결제했다면 쿠팡에서 주문을 취소해 주세요.";
        showToast((orders.length > 1 ? `${i+1}번째 주문: ` : "") + fmsg, "error");
        results.push({ phone8: bh ? bh.phone8 : "", name: bh ? bh.name : "", ok: false, error: "모집 끝 — " + fmsg });
        continue;
      }
      if (!res.ok && res.code === "PRODUCT_WRONG_PURCHASE") {
        const wmsg = res.error || "참여할 때 고른 상품과 다른 상품을 구매해 제출할 수 없어요. 담당자에게 문의해 주세요.";
        showToast((orders.length > 1 ? `${i+1}번째 주문: ` : "") + wmsg, "error");
        results.push({ phone8: bh ? bh.phone8 : "", name: bh ? bh.name : "", ok: false, error: "잘못 구매 — " + wmsg });
        continue;
      }

      // ★ 서버 신원게이트 판정 처리 (precheck와 판정이 달라진 경우의 탈출구 —
      //   예: 앞 주문 제출로 타계정 정보가 자동보강되어 뒤 주문 판정이 바뀐 경우)
      if (!res.ok && res.code === "NEED_CONFIRM") {
        const msgC = `⚠️ ${i+1}번째 주문: 등록된 내정보와 달라 보이는 항목이 있습니다.\n\n- `
          + (res.reasons || []).join("\n- ")
          + "\n\n입력 정보가 정확한지 확인했으며 그대로 제출할까요?";
        if (confirm(msgC)) {
          payload.identityConfirmed = "true";
          try { res = await gasPost(payload, 30000); } catch(_) { throw new Error("서버 연결 실패 (재확인 제출)"); }
        } else {
          showToast(`${i+1}번째 주문은 취소되었습니다. 정보 확인 후 이 주문만 다시 제출해주세요.`, "warning");
          results.push({ phone8: bh ? bh.phone8 : "", name: bh ? bh.name : "", ok: false, error: "정보 확인이 필요해 제출하지 않았어요" });
          continue;
        }
      } else if (!res.ok && res.code === "NEED_SUB_REGISTER") {
        const idn = res.identity || {};
        const msgR = `⚠️ ${i+1}번째 주문: 내정보와 다른 정보가 감지되었습니다.\n\n`
          + `이름: ${idn.name || "-"}\n연락처: ${(typeof fmtPhone==='function'?fmtPhone(idn.phone):idn.phone) || "-"}\n\n현재 입력값을 나의 타계정으로 등록하고 제출할까요?`;
        if (confirm(msgR)) {
          const reg2 = await _registerSubAccountFromOrder(window._slotAuth || {}, idn);
          if (reg2.ok) {
            try { res = await gasPost(payload, 30000); } catch(_) { throw new Error("서버 연결 실패 (타계정 등록 후 재제출)"); }
          } else {
            const regError = reg2.error || "타계정 등록에 실패했습니다. 내정보에서 확인해주세요.";
            showToast(regError, "error");
            results.push({ phone8: bh ? bh.phone8 : "", name: bh ? bh.name : "", ok: false, error: regError });
            continue;
          }
        } else {
          showToast(`${i+1}번째 주문은 취소되었습니다.`, "warning");
          results.push({ phone8: bh ? bh.phone8 : "", name: bh ? bh.name : "", ok: false, error: "타계정 등록을 하지 않아 제출하지 않았어요" });
          continue;
        }
      } else if (!res.ok && res.code === "PROFILE_INCOMPLETE") {
        _showProfileGateBanner(res.profileMissing || []);
        showToast("내정보 미등록으로 제출이 중단되었습니다. 등록 후 다시 제출해주세요.", "error");
        // ★ 남은 카드도 "실패"로 남긴다 — 결과 목록에서 조용히 사라지면 리뷰어가 제출된 줄 안다.
        for (let k = i; k < orders.length; k++) {
          const bk = _BATCH ? _BATCH.byCid[orders[k].cid] : null;
          results.push({ phone8: bk ? bk.phone8 : "", name: bk ? bk.name : "", ok: false, error: "내정보 등록 후 다시 제출해주세요" });
        }
        break; // 이후 주문도 동일하게 막히므로 중단
      }

      // ★ 결정 260: 공고의 필수 배송메세지(예: 00)가 캡처에서 확인되지 않았다 — 다시 캡처하게 한다.
      //   같은 주문번호로 두 번째부터 막히면 「직원 확인 요청」으로 받을 수 있다(작업보드 🚩 · 직원이 보고 반려).
      if (!res.ok && res.code === "DELIVERY_MEMO_REQUIRED") {
        const pre = orders.length > 1 ? `${i+1}번째 주문: ` : "";
        const n = _rdmBump(ctx.tabName, o.orderNum);
        let staff = false;
        // ★ 결정 300 — 직원 확인 요청은 두 번째 사진을 서버가 받은 뒤에만(서버도 같은 조건으로 막는다).
        //   없으면 그 주문 칸에 「배송메세지 사진 추가」 버튼을 보이고 다시 제출하게 한다.
        const has2 = !!o.capture2Token && res.needSecondCapture !== true;
        if (!has2) _rdmNeedImg2(o.cid);
        if (n >= 2 && has2) {
          staff = confirm(`${pre}배송메세지 「${res.required || ""}」이(가) 이번에도 캡처에서 확인되지 않았어요.\n\n`
            + `주문할 때 배송메세지를 분명히 넣었다면 「직원 확인 요청」으로 제출할 수 있어요.\n`
            + `직원이 캡처를 직접 확인하고, 배송메세지가 없으면 반려(주문 취소)될 수 있어요.\n\n직원 확인 요청으로 제출할까요?`);
        }
        if (!staff) {
          const rmsg = (res.error || "필수 배송메세지가 캡처에서 확인되지 않았어요.")
            + (has2 && n < 2 ? " 한 번 더 확인되지 않으면 직원 확인 요청으로 제출할 수 있어요." : "");
          showToast(pre + rmsg, "error");
          results.push({ phone8: bh ? bh.phone8 : "", name: bh ? bh.name : "", ok: false, error: "배송메세지 확인 필요 — " + rmsg });
          continue;
        }
        payload.deliveryMemoStaffReview = "true";
        try { res = await gasPost(payload, 30000); } catch(_) { throw new Error("서버 연결 실패 (직원 확인 요청 제출)"); }
        if (!res) throw new Error("서버 응답이 없습니다.");
      }
      // ★ 결정 319: 구매캡처 결제금액이 공고 결제금액과 다르다(서버 판정 · 쓰기 0).
      //   쿠팡 밖(CAPTURE_PRICE_DIFF) = 한 번 알리고 「그대로 제출」하면 접수(작업보드 🚩 — 담당자가 캡처 확인).
      //   쿠팡 30% 초과(CAPTURE_PRICE_OVER) = 막는다. 같은 주문번호로 두 번째부터 「직원 확인 요청」으로 받을 수 있다(결정 260 과 같은 탈출구).
      if (!res.ok && (res.code === "CAPTURE_PRICE_DIFF" || res.code === "CAPTURE_PRICE_OVER")) {
        const pre = orders.length > 1 ? `${i+1}번째 주문: ` : "";
        const why = String(res.error || "결제금액이 공고 결제금액과 달라요.").replace(/\s*\(화면을 새로고침한 뒤 다시 제출해 주세요\)\s*$/, "");
        let go = false, cpoN = 0;
        if (res.code === "CAPTURE_PRICE_DIFF") {
          go = confirm(`${pre}${why}\n\n주문 내역이 맞다면 그대로 제출할 수 있어요. 담당자가 구매캡처를 확인해요.\n\n그대로 제출할까요?`);
          if (go) payload.capturePriceAck = "true";
        } else {
          cpoN = _rdmBump("cpo|" + ctx.tabName, o.orderNum);
          if (cpoN >= 2) {
            go = confirm(`${pre}${why}\n\n주문 내역을 확인했는데도 맞다면 「직원 확인 요청」으로 제출할 수 있어요.\n`
              + `직원이 구매캡처를 직접 확인하고, 다른 상품·개수를 구매했으면 반려(주문 취소)될 수 있어요.\n\n직원 확인 요청으로 제출할까요?`);
            if (go) payload.capturePriceStaffReview = "true";
          }
        }
        if (!go) {
          const cmsg = why + (cpoN === 1 ? " 주문 내역이 맞는데도 한 번 더 막히면 직원 확인 요청으로 제출할 수 있어요." : "");
          showToast(pre + cmsg, "error");
          results.push({ phone8: bh ? bh.phone8 : "", name: bh ? bh.name : "", ok: false, error: "결제금액 확인 필요 — " + cmsg });
          continue;
        }
        try { res = await gasPost(payload, 30000); } catch(_) { throw new Error("서버 연결 실패 (결제금액 확인 후 제출)"); }
        if (!res) throw new Error("서버 응답이 없습니다.");
      }
      if (!res.ok && (res.code === "IDENTITY_APPROVAL_STALE" || res.code === "IDENTITY_CONTEXT_CHANGED")) {
        // ★ 조각 5: 명의 저장 정보가 바뀌어 승인이 낡았다 — 같은 토큰으로 재제출하면 영영 실패한다.
        //   명의 확인을 자동으로 다시 돌리고, 끝나면 다시 제출하게 한다.
        _recheckCardIdentity(o.cid);
        throw new Error("명의 정보가 바뀌어 다시 확인하고 있어요. 확인이 끝나면 다시 제출해주세요.");
      }
      if (!res.ok) throw new Error(res.error||"제출 실패");

      successCount++;
      if (o.saveShoppingId) {
        try { await _saveOrderShoppingIdIfRequested(o); }
        catch (saveErr) { showToast("주문은 접수됐지만 아이디 저장에 실패했습니다: " + saveErr.message, "warning"); }
      }
      // ★ DB-first: 이 시점에 주문은 서버 DB에 확정 저장됨. 시트 반영 상태를 수집(완료화면 안내용).
      mirrorStatuses.push(String(res.mirrorStatus || (res.queued ? "queued" : "")));
      // ★ 배치: 명의별 결과를 모은다. 단수 값 하나로 화면을 정하면 5건 중 4건이 지각이어도
      //   "참여 확정!"이 떠서 리뷰어가 미확정인 줄 모르고 창을 닫는다.
      results.push({ phone8: bh ? bh.phone8 : ((_EMBED_CTX && _EMBED_CTX.holdPhone8) || ""),
                     name: bh ? bh.name : "", ok: true, hold: res.campaignHold || null });
      if (bh) { _BATCH.done[bh.app] = true; _batchSaveDone(_BATCH.done); _batchMarkDone(o.cid); }
      // ★ 서버 멱등 통과(이미 접수된 홀드) — 캡처를 다시 올리면 Drive 에 중복 파일만 쌓인다.
      if (res.alreadySubmitted) continue;

      // ★ 이미지 업로드는 완전 비동기 (사용자 대기 없음) — 단, 진행/결과는 추적해 완료화면에 표시(③④).
      //   과거엔 실패해도 화면이 '성공'이라 리뷰어가 첨부됐다고 믿고 창을 닫았다.
      const _capSlot = { idx: i + 1, recipient: o.recipient || o.orderer || "",
                         has: !!(o.imgThumbSrc && o.imgThumbSrc.startsWith("data:")),
                         has2: !!(o.img2Src && o.img2Src.startsWith("data:")),   // 2026-10-30 — 참여 화면이 2장째 저장을 기다리게(아래 uploadsPending)
                         status: "none", osId: (res && res.orderSubmissionId) || "" };
      (window._capUploads = window._capUploads || []).push(_capSlot);
      if (o.imgThumbSrc && o.imgThumbSrc.startsWith("data:")) {
        _capSlot.status = "uploading";
        const _imgCtx = { dataUrl: o.imgThumbSrc, base64: o.imgThumbSrc.split(",")[1], mime: o.mimeType || "image/jpeg", recipient: o.recipient, orderer: o.orderer };
        const _osId = (res && res.orderSubmissionId) || "";
        const _idx = i + 1;
        /* ★★ 순차 큐: 카드별 업로드를 동시에 쏘면 무인증 IP 리미터(분당)에 한꺼번에 부딪혀
           **뒤 카드의 캡처가 통째로 유실**된다. 제출 자체는 막지 않으므로(await 없음) 리뷰어 대기 0. */
        /* 결정 288 — 구매캡처 업로드 한 장(첫 장 = captureIndex 1 · 두 번째 장 = 2). 축소·재시도 규칙은 두 장이 같다. 성공이면 true. */
        const _runCapUpload = async (_imgCtx, captureIndex) => {
          let b64 = _imgCtx.base64, mime = _imgCtx.mime;
          const _BUD = (window.ImageShrink && window.ImageShrink.UPLOAD_BUDGET) || 6000000;
          if (b64.length > _BUD && window.ImageShrink) {
            const small = await window.ImageShrink.fromDataUrl(_imgCtx.dataUrl, 1920, 0.8);
            const sb = small ? (small.split(",")[1] || "") : "";
            if (sb) { b64 = sb; mime = "image/jpeg"; }
          }
          const _ext = (m) => m==="image/png"?"png":m==="image/webp"?"webp":"jpg";
          const namePart = [_imgCtx.recipient||_imgCtx.orderer, _imgCtx.orderer!==_imgCtx.recipient?_imgCtx.orderer:""].filter(Boolean).join("_")||"주문캡처";
          const _capSession = res && res.captureSession;
          if (!_capSession || !_capSession.id || !_capSession.token) throw new Error("구매캡처 제출 세션을 발급받지 못했습니다.");
          const upPayload = { action:"uploadOrderImage", imageBase64:b64, mimeType:mime, fileName:namePart+"."+_ext(mime), displayName:ctx.displayName||"", tabName:ctx.tabName, round:ctx.round||"", sheetId:ctx.sheetId||"", orderSubmissionId:_osId, captureSessionId:_capSession.id, captureSessionToken:_capSession.token, captureIndex };
          let upJson = null, upErrLast = null, shrunkFor413 = false;
          for (let attempt = 0; attempt < 4; attempt++) {
            upJson = null;
            try { upJson = await gasPostUpload(upPayload, 180000); if (upJson?.ok) break; upErrLast = new Error(upJson?.error || "업로드 응답 오류"); }
            catch (e) { upErrLast = e; }
            const st = (upJson && upJson._httpStatus) || 0;
            const tooLarge = st === 413 || /too large|용량이 초과|entity\.too\.large/i.test(String((upJson && upJson.error) || ""));
            if (tooLarge && !shrunkFor413 && window.ImageShrink) {
              shrunkFor413 = true;
              const smaller = await window.ImageShrink.fromDataUrl(_imgCtx.dataUrl, 1280, 0.7);
              const sb2 = smaller ? (smaller.split(",")[1] || "") : "";
              if (sb2) { upPayload.imageBase64 = sb2; upPayload.mimeType = "image/jpeg"; upPayload.fileName = namePart + ".jpg"; continue; }
            }
            if (attempt >= 3) break;
            const wait = st === 429 ? 62000 : 1500 * Math.pow(2, attempt);
            await new Promise(r2 => setTimeout(r2, wait));
          }
          if (!upJson?.ok) console.warn(`[이미지 업로드 ${_idx}-${captureIndex}] 최종 실패:`, upErrLast && upErrLast.message);
          return upJson?.ok ? upJson : null;
        };
        /* ★★ 순차 큐: 카드별 업로드를 동시에 쏘면 무인증 IP 리미터(분당)에 한꺼번에 부딪혀
           **뒤 카드의 캡처가 통째로 유실**된다. 제출 자체는 막지 않으므로(await 없음) 리뷰어 대기 0.
           ★ 업로드 직전 축소(본문 상한) · 413 은 한 번 더 줄여 즉시 재시도 · 429 는 62초 대기 — 규칙은 _runCapUpload 한 곳.
           ★ 끝내 실패하면 조용히 넘어가지 않고 알린다 — 실패하면 서버가 "구매캡쳐 미첨부"로 감지해 잘못된 독촉이 나간다. */
        window._capUploadChain = (window._capUploadChain || Promise.resolve()).then(async () => {
          let first = null;
          try {
            first = await _runCapUpload(_imgCtx, 1);
            if (first) _capSlot.status = "ok";
            else {
              _capSlot.status = "fail";
              try { showToast(`${_idx}번째 주문의 구매캡처 업로드에 실패했습니다. 네트워크 확인 후 캡처를 다시 첨부해주세요.`, "error"); } catch(_) {}
            }
          } catch(upErr) { _capSlot.status = "fail"; console.warn(`[이미지 업로드 ${_idx}] 백그라운드 오류:`, upErr.message); }
          /* 결정 288 — 두 번째 장(선택)은 첫 장이 **성공한 뒤에만** 이어서 올린다(같은 세션 · 자기 칸에만 연결).
             ★ 첫 장 응답에 captureIndex 가 있어야(= 두 장을 아는 서버) 올린다 — 옛 서버는 둘째 장을 첫 장으로 볼 수 있다(배포 시차). */
          if (first && Number(first.captureIndex) === 1 && o.img2Src && o.img2Src.startsWith("data:")) {
            _capSlot.status2 = "uploading";
            try {
              const ok2 = await _runCapUpload({ dataUrl: o.img2Src, base64: o.img2Src.split(",")[1], mime: o.img2Mime || "image/jpeg", recipient: o.recipient, orderer: o.orderer }, 2);
              _capSlot.status2 = ok2 ? "ok" : "fail";
              if (!ok2) { try { showToast(`${_idx}번째 주문의 구매캡처 2장째 업로드에 실패했습니다 — 담당자에게 사진을 보내주세요.`, "error"); } catch(_) {} }
            } catch (e2) {
              _capSlot.status2 = "fail"; console.warn(`[이미지 업로드 ${_idx}-2] 백그라운드 오류:`, e2.message);
              try { showToast(`${_idx}번째 주문의 구매캡처 2장째 업로드에 실패했습니다 — 담당자에게 사진을 보내주세요.`, "error"); } catch(_) {}
            }
          }
          try { _renderCaptureChecklist(); } catch(_) {}   // 완료화면이 떠 있으면 즉시 반영
        }).catch(() => {});   // 한 건의 예외가 큐를 끊지 않게
      }
    } catch(err) {
      results.push({ phone8: bh ? bh.phone8 : "", name: bh ? bh.name : "", ok: false, error: err.message });
      // ★ err.message에 서버/AI 자유텍스트가 포함될 수 있어 escape (innerHTML 주입 방어)
      showCenterAlert(`❌ ${bh ? bh.name : (i+1) + "번째 주문"} 제출 실패 — ${_safeText(_rvFail("", err))}`);
      console.error(`[제출 ${i+1}] 오류:`, err);
    }
  }

  // ★ v9.14: 소득신고 정보 저장 (1번 카드 명의 기준으로 인애드명단에 영구 저장, 백그라운드)
  // ★★ 결정 220 — 1번 카드에서 **본인**을 골랐을 때만 본인 소득정보에 저장한다. 종전에는 타계정을 골라도
  //   그 사람의 소득명의·주민번호로 로그인 리뷰어 본인 칸을 덮었다(본인 주민번호 = 이름 다른 타계정 주민번호 25명).
  //   계좌는 같은 이유로 2026-08-19 에 빈 칸만 채우게 바꿨다(결정 141 보강). 타계정 소득정보는 내정보 타계정 칸에서 고친다.
  if (successCount > 0 && window._incomeType === "소득신고" && _firstCardIncomeIsSelf()) {
    try {
      const firstOrder = orders[0];
      const saveIncomeName = firstOrder?.incomeName || "";
      const saveJumin      = firstOrder?.residentNo  || "";
      if (saveIncomeName && saveJumin) {
        const authInc = _getReviewerSession() || {};
        const myPhone8Inc = authInc.phone8 || "";
        if (myPhone8Inc) {
          const incPayload = {
            action:     "saveIncomeInfo",
            phone8:     myPhone8Inc,
            incomeName: saveIncomeName,
            jumin:      saveJumin.replace(/[^0-9]/g, ""), // 숫자만 전송
            origin:     "order_form",   // 결정 224 — 관찰용 표시(동작 무변경)
          };
          gasPost(incPayload)
            .then(r => { if(r?.ok) console.log("[saveIncomeInfo] 저장 완료:", saveIncomeName); })
            .catch(e => console.warn("[saveIncomeInfo] 저장 실패:", e.message));
        }
      }
    } catch(incErr) { console.warn("[saveIncomeInfo] 오류:", incErr.message); }
  }

  // ★ 입금받을 계좌정보 저장 (1번 카드 은행/계좌/예금주 기준, 리뷰어 마스터에 영구 저장, 백그라운드)
  // ★★ onlyIfEmpty = 빈 칸일 때만 채운다(덮어쓰지 않는다). 1번 카드가 타계정 명의면 그 계좌가
  //   로그인 리뷰어의 마스터 계좌를 덮어 **본인 리뷰비가 타계정 계좌로 송금**된다(입금 대상 추출은
  //   본인 건에 reviewers.bank_account 를 그대로 쓴다). 계좌는 제출 필수 게이트(profileMissing)라
  //   이 호출이 닿는 시점엔 이미 등록돼 있어 사실상 덮어쓰기뿐이었다. 계좌 "변경"은 내정보 화면에서.
  if (successCount > 0 && (firstBank || firstAccount || firstDepositor)) {
    try {
      const authBank = _getReviewerSession() || {};
      const myPhone8Bank = authBank.phone8 || "";
      if (myPhone8Bank) {
        gasPost({
          action:        "saveBankInfo",
          phone8:        myPhone8Bank,
          bankName:      firstBank,
          bankAccount:   firstAccount,
          accountHolder: firstDepositor,
          onlyIfEmpty:   true,
        })
          .then(r => { if (r?.ok) console.log("[saveBankInfo] 저장 완료"); })
          .catch(e => console.warn("[saveBankInfo] 저장 실패:", e.message));
      }
    } catch(bankErr) { console.warn("[saveBankInfo] 오류:", bankErr.message); }
  }

  // 캡처폴더 URL은 업로드 서버가 세션에 고정된 작업 좌표로 직접 저장한다.

  window._submitOrderFormInProgress = false;

  // ★ 배치 부분 실패: 성공분은 카드가 잠기고 _BATCH.done 에 기록되어 재제출에서 건너뛴다.
  //   (서버 멱등 게이트가 최종 방어 — 탭을 닫았다 들어와도 중복 원장이 생기지 않는다)
  const _failedN = results.filter(r => !r.ok).length;
  if (_BATCH && _failedN) {
    _resetBtn(`<i class="fas fa-redo"></i> 실패한 ${_failedN}건 다시 제출`);
    const sb = document.getElementById("btnOrderFormSubmit");
    if (sb) {
      sb.style.background = "#DC2626"; sb.style.color = "#fff";
      sb.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    return;
  }

  if (successCount === 0) {
    // ★ 전체 실패 시: 재제출 안내 + 버튼 변경 + 스크롤
    _resetBtn('<i class="fas fa-redo"></i> 재제출');
    // 제출 버튼을 눈에 띄게 강조 + 스크롤
    const subBtn = document.getElementById("btnOrderFormSubmit");
    if (subBtn) {
      subBtn.style.background = "#DC2626";
      subBtn.style.color = "#fff";
      subBtn.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    return;
  }

  // 성공 후 플래그 초기화
  window._forceResubmit = false;
  if (typeof _ofPhSubmitted === "function") _ofPhSubmitted();   // ★ 결정 427 — 제출이 들어갔다: 떠나기 전 확인·다시 넣을 사진 안내·표시를 거둔다

  // ── 완료 화면 표시 ──
  const wrapEl   = document.getElementById("ofOrderCardsWrap");
  const addBtnEl = document.getElementById("btnAddOrderCard");
  const guideEl  = document.getElementById("ofFinalGuide");
  const doneEl   = document.getElementById("orderFormDone");
  const subBtn   = document.getElementById("btnOrderFormSubmit");
  if (wrapEl)   wrapEl.style.display   = "none";
  if (addBtnEl) addBtnEl.style.display = "none";
  if (guideEl)  guideEl.style.display  = "none";
  if (subBtn)   subBtn.style.display   = "none";
  { const tabsEl = document.getElementById("ofCardTabs"); if (tabsEl) tabsEl.hidden = true; }   // 결정 353: 주문 탭 줄도 함께 접는다
  const doneMsgEl = document.getElementById("orderFormDoneMsg");
  if (doneMsgEl) {
    const total = orders.length;
    const mirrorFailed = mirrorStatuses.some(s => s === 'failed' || s === 'pending_no_row');
    const headline = mirrorFailed
      ? `구매양식은 접수되었지만 <b>작업보드 반영 확인이 필요합니다.</b>`
      : total > 1
        ? `총 <b>${total}건</b> 중 <b>${successCount}건</b>이 정상제출 되었습니다.`
        : `구매양식이 정상제출 되었습니다.`;
    // ★ 제출완료 안내: 서버 저장 성공 확인 + 내정보/현황 안내 + 중복제출 방지("다시 제출하지 마세요").
    const reflectNote = mirrorFailed
      ? `<div style="margin-top:14px;padding:12px 14px;border-radius:10px;background:#FFF7ED;border:1px solid #FDBA74;text-align:left;line-height:1.6">`
        + `<div style="font-weight:800;color:#9A3412;margin-bottom:6px"><i class="fas fa-triangle-exclamation"></i> 주문은 저장됐지만 작업보드 반영을 확인하고 있습니다.</div>`
        + `<div style="font-size:.82rem;color:#7C2D12">다시 제출하지 마세요. 자동 복구 후에도 반영되지 않으면 운영자에게 문의해 주세요.</div></div>`
      : `<div style="margin-top:14px;padding:12px 14px;border-radius:10px;background:#ECFDF5;border:1px solid #A7F3D0;text-align:left;line-height:1.6">`
        + `<div style="display:inline-flex;align-items:center;gap:5px;font-weight:800;color:#065F46;font-size:.72rem;background:#D1FAE5;border:1px solid #A7F3D0;padding:3px 9px;border-radius:999px;margin-bottom:8px"><i class="fas fa-hard-drive"></i> 서버 저장 성공!</div>`
        + `<div style="font-size:.82rem;color:#334155"><b>내정보 / 현황</b>에서 참여한 내역을 확인하세요. 구글시트·리뷰내역 반영은 <b>몇 분</b> 걸릴 수 있으며 "구매양식 반영중"으로 먼저 표시됩니다.<br><b style="color:#B91C1C">이미 제출됐으니 다시 제출하지 마세요.</b></div>`
        + `</div>`;
    doneMsgEl.innerHTML = `${headline}${reflectNote}<div id="capChecklist" style="margin-top:12px"></div>`;
  }
  if (doneEl) doneEl.style.display = "";
  try { _renderCaptureChecklist(); } catch (_) {}   // ④ 캡처 첨부 여부를 완료화면에 못 박는다

  // ★ 임베드(M2): 부모(campaign.html)에 제출완료 통지 → 확정/운영자확인중 화면 전환. 저장해둔 입력값 정리.
  if (_EMBED_CTX) {
    try { sessionStorage.removeItem(_EMBED_FORM_KEY); if (_EMBED_FORM_ID_KEY) sessionStorage.removeItem(_EMBED_FORM_ID_KEY); _batchClearDraft(); } catch (_) { /* noop */ }
    // ★ 단수 campaignHold 는 "마지막 카드 값"이라 배치에서 항상 거짓말한다 → 성공분에서 파생한다.
    //   하나라도 confirmed 가 아니면 부모가 "운영자 확인 중"을 안내하도록 그 값을 올린다.
    const _okr = results.filter(r => r.ok);
    const _derived = !_okr.length ? null
      : (_okr.every(r => r.hold === "confirmed") ? "confirmed"
         : ((_okr.find(r => r.hold && r.hold !== "confirmed") || {}).hold || "late"));
    /* ★ 2026-10-30 — 사진 저장은 제출 뒤 뒤에서 첫 장 → 2장째 순서로 진행된다. 부모가 바로 「참여 확정」을 띄우고
       리뷰어가 「내 참여현황 보기」로 떠나면 2장째는 보내지지도 않았다(운영: 10/30 2장째 저장 0건 · 로컬 재현).
       아직 저장 중이면 부모에 알리고(uploadsPending), 끝나면 capture-uploads-done 을 보낸다 — 부모는 그동안 떠나는 버튼을 잠근다. */
    const _capList = window._capUploads || [];
    const _uploadsPending = _capList.some(x => x.status === "uploading" || x.status2 === "uploading" || (x.has2 && x.status === "ok" && !x.status2));
    _embedPost({ type: "order-submitted", successCount, campaignHold: _derived, results, uploadsPending: _uploadsPending });
    if (_uploadsPending && window._capUploadChain) {
      window._capUploadChain.then(() => {
        const failed = _capList.filter(x => x.status === "fail" || x.status2 === "fail").length;
        _embedPost({ type: "capture-uploads-done", failed });
      });
    }
  }
  } catch (_sofErr) {
    _submitOrderFormEscaped(_sofErr, { sent: _sofSent, okCount: successCount, resetBtn: _resetBtn });
  }
}

// ── ④ 완료화면 캡처 체크리스트 ──
//   "제출 완료"만 뜨면 캡처가 빠진 걸 리뷰어가 모른 채 창을 닫는다. 첨부/업로드 상태를 못 박고,
//   빠졌으면 그 자리에서 보완 경로를 준다. 업로드가 진행 중이면 "창을 닫지 마세요"를 함께 노출.
function _renderCaptureChecklist() {
  const host = document.getElementById("capChecklist");
  if (!host) return;                                  // 완료화면이 아직 안 떴으면 무시(업로드 콜백에서 재호출됨)
  const list = window._capUploads || [];
  if (!list.length) { host.innerHTML = ""; return; }

  const row = (icon, color, bg, line, title, sub) =>
    `<div style="display:flex;align-items:flex-start;gap:9px;background:${bg};border:1px solid ${line};border-radius:11px;padding:10px 12px;margin-bottom:6px;text-align:left">`
    + `<span style="width:20px;height:20px;border-radius:50%;background:${color};color:#fff;font-size:.68rem;font-weight:800;display:grid;place-items:center;flex:none;margin-top:1px">${icon}</span>`
    + `<span style="flex:1;min-width:0"><span style="font-size:.82rem;font-weight:700;display:block">${_safeText(title)}</span>`
    + `<span style="font-size:.72rem;color:#6B7280">${sub}</span></span></div>`;

  // 결정 288: 2장째도 센다(코드리뷰) — 첫 장만 보면 2장째가 실패·업로드 중이어도 "정상 보관"으로 보인다.
  const uploading = list.filter(x => x.status === "uploading" || (x.status === "ok" && x.status2 === "uploading")).length;
  const failed    = list.filter(x => x.status === "fail").length;
  const failed2   = list.filter(x => x.status === "ok" && x.status2 === "fail").length;
  const missing   = list.filter(x => !x.has).length;
  const okCount   = list.filter(x => x.status === "ok" && x.status2 !== "uploading" && x.status2 !== "fail").length;
  const many      = list.length > 1;

  let html = "";
  if (okCount)   html += row("✓", "#22C55E", "#F0FDF4", "#BBF7D0", `구매캡처 첨부 완료${many ? ` (${okCount}건)` : ""}`, "증빙이 정상 보관되었습니다");
  if (uploading) html += row("↑", "#3182f6", "#EBF3FE", "#cce0fb", `구매캡처 업로드 중${many ? ` (${uploading}건)` : ""}`, "<b>업로드가 끝날 때까지 창을 닫지 말아주세요</b>");
  if (failed)    html += row("!", "#E5484D", "#FEF2F2", "#FEE2E2", `구매캡처 업로드 실패${many ? ` (${failed}건)` : ""}`, "네트워크 확인 후 아래에서 다시 첨부해주세요");
  if (failed2)   html += row("!", "#E5484D", "#FEF2F2", "#FEE2E2", `구매캡처 2장째 업로드 실패${many ? ` (${failed2}건)` : ""}`, "첫 장은 보관됐어요 · <b>2장째 사진은 담당자에게 보내주세요</b>");
  if (missing)   html += row("!", "#E5484D", "#FEF2F2", "#FEE2E2", `구매캡처 미첨부${many ? ` (${missing}건)` : ""}`, "증빙이 없으면 <b>정산이 지연될 수 있어요</b>");

  if (missing || failed) {
    html += `<div style="font-size:.75rem;color:#6B7280;text-align:center;margin-top:9px;line-height:1.6">`
      + `📷 캡처는 <b style="color:#191F28">리뷰어 홈 → 내 참여</b>에서 언제든 첨부할 수 있습니다</div>`;
  }
  host.innerHTML = html;
}

/** ★ 제출 완료/실패 후 → 구매양식 입력 화면으로 복귀 */
function resetOrderFormForReentry() {
  // 완료 화면 숨기기
  const doneEl   = document.getElementById("orderFormDone");
  if (doneEl) doneEl.style.display = "none";

  // 입력 UI 다시 표시
  const wrapEl   = document.getElementById("ofOrderCardsWrap");
  const addBtnEl = document.getElementById("btnAddOrderCard");
  const guideEl  = document.getElementById("ofFinalGuide");
  const subBtn   = document.getElementById("btnOrderFormSubmit");
  if (wrapEl)   wrapEl.style.display   = "";
  if (addBtnEl) addBtnEl.style.display = "";
  if (guideEl)  guideEl.style.display  = "";
  if (subBtn)   { subBtn.style.display = ""; subBtn.disabled = false; subBtn.innerHTML = '<i class="fas fa-paper-plane"></i> 제출'; }

  // 재제출 플래그 초기화
  window._submitOrderFormInProgress = false;
}

/** search.html 인증을 신규 리뷰어 홈 세션으로 승계한다.
 *  일반 로그인은 localStorage, 관리자 홈 탭은 sessionStorage 격리를 그대로 유지한다. */
function _syncReviewerHomeSessionForReturn() {
  try {
    const auth = _getReviewerSession();
    if (!auth || !auth.name || !auth.phone8 || !auth.reviewerToken) return;
    const homeUser = {
      name: auth.name,
      phone8: auth.phone8,
      reviewerToken: auth.reviewerToken,
      loginAt: Date.now()
    };
    const reviewerStore = _getReviewerSessionStore();
    if (reviewerStore === sessionStorage) {
      sessionStorage.setItem("iad_reviewer_home_session", JSON.stringify({ ...homeUser, adminPreview: true }));
    } else {
      localStorage.setItem("iad_reviewer_user", JSON.stringify(homeUser));
    }
  } catch (_) { /* 이동은 유지하고 홈에서 재로그인을 안내한다 */ }
}

/* ★ 결정 417 — 리뷰어 등록 화면(search.html#register)에서 등록·로그인을 마친 뒤 갈 곳.
   · 공고 본인 확인 창의 [리뷰어 등록하기]로 왔으면(?returnCamp=<공고 id>) 그 공고로 — 형식 검증은 홈 returnCamp(결정 045)와 같은
     ^[A-Za-z0-9_-]{1,64}$ (공고 id 만 받아 같은 사이트 안 경로로만 간다 = 바깥 주소로 튕기는 길 없음).
   · 그 밖의 등록 화면 진입은 리뷰어 홈(/).
   · 구매양식 대기(_pendingOrderForm) · 틀 안(공고 화면 구매양식) · 등록 화면이 아닌 진입(관리자 이름검색·리뷰 제출)은 null = 종전 그대로. */
function _authDoneDest() {
  if (window._pendingOrderForm) return null;
  try { if (window.self !== window.top) return null; } catch (_) { return null; }
  if (location.hash !== "#register") return null;
  const id = new URLSearchParams(location.search).get("returnCamp");
  if (id && /^[A-Za-z0-9_-]{1,64}$/.test(id)) return "/campaign.html?id=" + encodeURIComponent(id);
  return "/";
}
/** 갈 곳이 있으면 홈 신원(iad_reviewer_user)을 같은 도우미로 적고 그 화면으로 바꿔 간다(방문 기록에 등록 화면을 남기지 않음). */
function _authDoneLeave() {
  const dest = _authDoneDest();
  if (!dest) return false;
  _syncReviewerHomeSessionForReturn();
  window.location.replace(dest);
  return true;
}

/** ★ 리뷰어 메인화면으로 이동 = 신규 포털(index.html)
 *  구 search.html 의 screenSearch(아이에이리뷰 리뷰내역 화면)는 더 이상 메인으로 쓰지 않는다. */
function goToReviewerMain(tab) {
  // 구매양식 입력 상태 정리 (혹시 모를 잔여 상태 초기화)
  try { resetOrderFormForReentry(); } catch (_) {}
  window._pendingOrderForm = false;
  // ★ 결정 413 — 리뷰 제출 화면에서 떠나면 이어서 보기 칸·beforeunload 를 끈다. 창 칸 위(일부만 제출된 완료 창)면
  //   새 칸을 쌓지 않고 들어온 칸(홈)으로 되돌아간다 — 쌓으면 홈에서 [뒤로]가 비운 제출 화면으로 튕긴다.
  if (window._enteredFromDirectSubmit) {
    if (_rvBackDepth() > 0) { _rvLeaveHome(false); return; }
    _rvDraftEnd(false);
  }
  _syncReviewerHomeSessionForReturn();
  // 신규 리뷰어 홈(index.html = 루트)으로 전체 페이지 이동.
  // 리뷰 제출 완료 버튼은 방금 제출한 건을 확인할 수 있게 리뷰내역 탭을 지정한다.
  window.location.href = tab === "review" ? "index.html#review" : "index.html";
}


/* ══════════════════════════════════════════════════════════
   탭설정 팝오버 & 저장 로직
══════════════════════════════════════════════════════════ */
let _tcCurrent = null; // 현재 편집 중인 탭 데이터

function openTcPopover(e, tcData) {
  e.stopPropagation();
  _tcCurrent = tcData;
  // ★ 디버그: 팝오버 열릴 때 tcData 확인 (브라우저 콘솔에서 확인)
  console.log("[TC] openTcPopover tcData:", JSON.stringify(tcData));
  const pop = document.getElementById("tcPopover");

  // 제목
  document.getElementById("tcPopTitle").textContent = tcData.tabName || "설정";

  // 담당자 옵션 선택 반영
  document.querySelectorAll("#tcOptManager .tc-opt").forEach(btn => {
    btn.classList.toggle("sel", btn.dataset.val === (tcData.manager || ""));
  });
  // 리뷰타입 옵션 선택 반영
  document.querySelectorAll("#tcOptReview .tc-opt").forEach(btn => {
    btn.classList.toggle("sel", btn.dataset.val === (tcData.reviewType || ""));
  });
  // 입금방식 옵션 선택 반영
  document.querySelectorAll("#tcOptPayment .tc-opt").forEach(btn => {
    btn.classList.toggle("sel", btn.dataset.val === (tcData.paymentType || ""));
  });
  // 상품명
  document.getElementById("tcDisplayInput").value = tcData.displayName || "";
  // 시간대 → 피커 초기화
  initTcTimePicker(tcData.timeRange || "");
  // 택대
  document.getElementById("tcTaekhapCheck").checked = !!tcData.taekhap;
  // 대량건
  document.getElementById("tcBulkCheck").checked = !!tcData.isBulk;

  // 위치 계산 (클릭 위치 기준)
  const x = e.clientX, y = e.clientY;
  pop.style.left = Math.min(x, window.innerWidth - 260) + "px";
  pop.style.top  = Math.min(y + 6, window.innerHeight - 440) + "px";
  pop.classList.add("open");
}

// ══════════════════════════════════════════════════════
// ══════════════════════════════════════════════════════
// ★ 주문시간대 커스텀 범위 피커 v2
//
//  모드 버튼: 미지정 / 자유 / 타임지정
//  - 미지정  → 그리드 비활성화, 저장값: ""
//  - 자유    → 그리드 비활성화, 저장값: "자유"
//  - 타임지정 → 그리드 활성화
//              1클릭 = 시작시간  → 저장값: "15:00 ~"
//              2클릭 = 종료시간  → 저장값: "15:00 ~ 16:30"
//              (같은 칸 재클릭 시 종료 선택 취소)
// ══════════════════════════════════════════════════════
const TC_TIME_SLOTS = (() => {
  const slots = [];
  for (let h = 0; h <= 23; h++) {
    for (const m of [0, 30]) {
      slots.push(String(h).padStart(2,"0") + ":" + String(m).padStart(2,"0"));
    }
  }
  return slots; // 48개 (자유 버튼은 모드 버튼으로 분리)
})();

let _tcTimeMode  = "";   // "" | "자유" | "timed"
let _tcTimeStart = null; // "HH:MM" 또는 null
let _tcTimeEnd   = null; // "HH:MM" 또는 null

/** 팝오버 열릴 때 기존 값으로 초기화 */
function initTcTimePicker(val) {
  _tcTimeStart = null;
  _tcTimeEnd   = null;

  if (!val || val === "") {
    _tcTimeMode = "";
  } else if (val === "자유") {
    _tcTimeMode = "자유";
  } else {
    // "HH:MM ~ HH:MM" 또는 "HH:MM ~" 또는 "HH:MM~HH:MM" 등 파싱
    _tcTimeMode = "timed";
    const clean = val.replace(/\s/g, "");          // 공백 제거
    const parts = clean.split("~");
    if (parts[0] && parts[0].includes(":")) _tcTimeStart = parts[0];
    if (parts[1] && parts[1].includes(":")) _tcTimeEnd   = parts[1];
  }

  // 그리드 셀 생성 (최초 1회 or 비어있을 때)
  const grid = document.getElementById("tcTimeGrid");
  if (!grid.children.length) {
    TC_TIME_SLOTS.forEach(slot => {
      const btn = document.createElement("button");
      btn.className   = "tc-time-cell";
      btn.textContent = slot;
      btn.type        = "button";
      btn.onclick     = () => onTcTimeClick(slot);
      grid.appendChild(btn);
    });
  }

  _syncTcTimePicker();
}


/** 그리드 셀 클릭 (타임지정 모드에서만 호출됨) */
function onTcTimeClick(slot) {
  if (!_tcTimeStart) {
    // 첫 클릭 → 시작 설정
    _tcTimeStart = slot;
    _tcTimeEnd   = null;
  } else if (!_tcTimeEnd) {
    if (slot === _tcTimeStart) {
      // 시작과 같은 칸 재클릭 → 시작 취소
      _tcTimeStart = null;
    } else if (slot < _tcTimeStart) {
      // 시작보다 이른 시간 → swap
      _tcTimeEnd   = _tcTimeStart;
      _tcTimeStart = slot;
    } else {
      // 두 번째 클릭 → 종료 설정
      _tcTimeEnd = slot;
    }
  } else {
    // 이미 시작+종료 모두 있음 → 처음부터 다시
    _tcTimeStart = slot;
    _tcTimeEnd   = null;
  }
  _syncTcTimePicker();
}


/** hidden input·UI 일괄 동기화 */
function _syncTcTimePicker() {
  const picker  = document.getElementById("tcTimePicker");
  const hint    = document.getElementById("tcTimeHint");
  const display = document.getElementById("tcTimeDisplay");
  const input   = document.getElementById("tcTimeInput");

  // ── 모드 버튼 sel 표시 ──────────────────────────────
  document.querySelectorAll("#tcOptTimeMode .tc-opt").forEach(btn => {
    btn.classList.toggle("sel", btn.dataset.val === _tcTimeMode);
  });

  // ── 그리드 활성·비활성 ──────────────────────────────
  const isTimed = (_tcTimeMode === "timed");
  picker.classList.toggle("tc-time-picker-disabled", !isTimed);

  // ── 셀 강조 표시 ────────────────────────────────────
  const cells = picker.querySelectorAll(".tc-time-cell");
  cells.forEach(btn => {
    const v = btn.textContent;
    btn.classList.remove("tc-sel-start","tc-sel-end","tc-in-range");
    if (!isTimed) return;
    if (v === _tcTimeStart && !_tcTimeEnd) btn.classList.add("tc-sel-start");
    else if (v === _tcTimeStart)           btn.classList.add("tc-sel-start");
    else if (v === _tcTimeEnd)             btn.classList.add("tc-sel-end");
    else if (_tcTimeStart && _tcTimeEnd && v > _tcTimeStart && v < _tcTimeEnd)
      btn.classList.add("tc-in-range");
  });

  // ── 힌트 텍스트 ─────────────────────────────────────
  if (!isTimed) {
    hint.textContent = _tcTimeMode === "자유"
      ? "시간 제한 없음"
      : "타임지정을 선택하면 활성화됩니다";
  } else if (!_tcTimeStart) {
    hint.textContent = "① 시작 시간을 클릭하세요";
  } else if (!_tcTimeEnd) {
    hint.textContent = "✔ " + _tcTimeStart + "~  ← 종료시간(선택사항)";
  } else {
    hint.textContent = "✔ " + _tcTimeStart + " ~ " + _tcTimeEnd;
  }

  // ── 저장값 및 상단 표시 ─────────────────────────────
  let saveVal = "";
  let dispStr = "";
  if (_tcTimeMode === "") {
    saveVal = "";
    dispStr = "";
  } else if (_tcTimeMode === "자유") {
    saveVal = "자유";
    dispStr = "자유";
  } else {
    // timed
    if (_tcTimeStart && _tcTimeEnd) {
      saveVal = _tcTimeStart + " ~ " + _tcTimeEnd;
      dispStr = saveVal;
    } else if (_tcTimeStart) {
      saveVal = _tcTimeStart + " ~";  // 시작만 선택된 상태
      dispStr = saveVal;
    } else {
      saveVal = "";
      dispStr = "";
    }
  }
  input.value         = saveVal;
  display.textContent = dispStr;
}

// 팝오버 UI만 닫고 _tcCurrent는 유지 (confirmTcSave 내부용)


// ★ tc-clickable 셀 클릭 → data-tc 파싱 → 팝오버 오픈 (onclick 속성 방식 대체)
document.addEventListener("click", function(e) {
  const cell = e.target.closest(".tc-clickable");
  if (!cell) return;
  const raw = cell.getAttribute("data-tc");
  if (!raw) return;
  let tcData;
  try { tcData = JSON.parse(raw); } catch(_) { return; }
  openTcPopover(e, tcData);
});

// 옵션 버튼 클릭 (단일 선택 토글)
document.addEventListener("click", function(e) {
  const opt = e.target.closest("#tcOptManager .tc-opt, #tcOptReview .tc-opt, #tcOptPayment .tc-opt");
  if (!opt) return;
  const group = opt.closest(".tc-option-row");
  group.querySelectorAll(".tc-opt").forEach(b => b.classList.remove("sel"));
  opt.classList.add("sel");
});


function closeKeyMenu() {
  const dd = document.getElementById('keyDropdown');
  if (dd) dd.style.display = 'none';
}
// 외부 클릭 시 드롭다운 닫기
document.addEventListener('click', function(e) {
  const wrap = document.getElementById('keyMenuWrap');
  if (wrap && !wrap.contains(e.target)) closeKeyMenu();
});


/*
 * GAS 웹앱은 긴 요청 시 302 리다이렉트 발생 → CORS 헤더 유실 문제
 * 해결: <script> 태그 JSONP 방식으로 완전 우회 (preflight 없음, CORS 무관)
 */
let _jsonpSeq = 0;
function _jsonpGet(fullUrl, timeoutMs) {
  return new Promise((resolve, reject) => {
    const cbName = "__gasCb" + (++_jsonpSeq) + "_" + Date.now();
    const script  = document.createElement("script");
    let   settled = false;
    const tid = setTimeout(() => {
      if (settled) return;
      settled = true;
      script.remove();
      delete window[cbName];
      reject(new Error("요청 시간 초과"));
    }, timeoutMs || 60000);

    window[cbName] = function(data) {
      if (settled) return;
      settled = true;
      clearTimeout(tid);
      script.remove();
      delete window[cbName];
      resolve(data);
    };

    // GAS에 callback 파라미터 추가
    const sep = fullUrl.includes("?") ? "&" : "?";
    script.src = fullUrl + sep + "callback=" + cbName;
    script.onerror = function() {
      if (settled) return;
      settled = true;
      clearTimeout(tid);
      script.remove();
      delete window[cbName];
      reject(new Error("스크립트 로드 실패 (GAS URL 확인)"));
    };
    document.head.appendChild(script);
  });
}

// ★ [Node.js 이관] api.js로 대체됨
// // async function gasGet(params, timeoutMs) {
//   const url = APP_CONFIG.GAS_WEB_APP_URL;
//   if (!url) throw new Error("GAS URL 없음");
//   const qs      = new URLSearchParams(params).toString();
//   const fullUrl = `${url}?${qs}`;
//   const json = await _jsonpGet(fullUrl, timeoutMs || 60000);
//   if (json && json.error) throw new Error(json.error);
//   return json;
// }
// async function gasPost(body) {
//   const url = APP_CONFIG.GAS_WEB_APP_URL;
//   if (!url) throw new Error("GAS URL 없음");
// 
//   // ★ 파일 데이터가 있거나, submitOrderForm 같이 데이터가 긴 action은 실제 fetch POST 사용
//   const hasFiles = body.files || body.fileBase64 || body.fileData;
//   const forcePost = hasFiles || ["submitOrderForm","checkDuplicateOrder","extractOrderImage","uploadOrderImage"].includes(body.action);
// 
//   if (forcePost) {
//     // ── 1차 시도: fetch POST (redirect:follow 로 GAS 302 리디렉션 자동 처리) ──
//     let lastFetchErr = null;
//     for (let attempt = 1; attempt <= 2; attempt++) {
//       try {
//         const resp = await fetch(url, {
//           method:   "POST",
//           headers:  { "Content-Type": "text/plain;charset=UTF-8" },
//           body:     JSON.stringify(body),
//           redirect: "follow"   // ★ GAS 302 리디렉션 자동 추적
//         });
//         if (!resp.ok) throw new Error("HTTP " + resp.status);
//         // GAS가 가끔 text/html을 반환하는 경우 대비 — JSON 파싱 방어
//         const text = await resp.text();
//         let json;
//         try { json = JSON.parse(text); }
//         catch (_) { throw new Error("서버 응답을 파싱할 수 없습니다 (HTML 반환 의심)"); }
//         if (json && json.error) throw new Error(json.error);
//         return json;
//       } catch (e) {
//         lastFetchErr = e;
//         if (attempt < 2) {
//           console.warn("[gasPost] fetch POST 1차 실패, 1.5초 후 재시도:", e.message);
//           await new Promise(r => setTimeout(r, 1500));
//         }
//       }
//     }
//     // fetch POST 2회 모두 실패 시 명확한 에러 throw
//     throw new Error(
//       (lastFetchErr?.message && lastFetchErr.message !== "Failed to fetch")
//         ? lastFetchErr.message
//         : "서버 연결에 실패했습니다. 네트워크를 확인하고 다시 시도해주세요."
//     );
//   }
// 
//   // ★ 단순 action 요청: JSONP(GET)로 CORS 우회
//   const params = { ...body, _method: "POST" };
//   const qs = new URLSearchParams(
//     Object.fromEntries(
//       Object.entries(params).map(([k,v]) =>
//         [k, typeof v === "object" ? JSON.stringify(v) : String(v)]
//       )
//     )
//   ).toString();
//   const fullUrl = `${url}?${qs}`;
//   const json = await _jsonpGet(fullUrl, 30000);
//   if (json && json.error) throw new Error(json.error);
//   return json;
// }

/* ── 유틸 ── */

/* ★★ 리뷰 캡처 축소 기준 — **값 단일 출처**(아래 ImageShrink 경로와 폴백이 같은 값을 쓴다).
   ★ 긴 변 1600px (사용자 확정 2026-09-22): 리뷰 캡처는 세로로 긴 모바일 스크린샷
     (예 1080×2400)이라 **가로 폭 기준으로는 한 번도 줄지 않았다** — 종전 `width > 1920`
     조건이 참이 되는 일이 없어 원본 해상도 그대로 올라갔고, Drive 업로드가 3~9초였다.
   ★ 품질 0.75 는 종전 그대로(바꾸지 않는다 — 한 번에 두 축을 흔들면 화질 문제의 원인을 못 가린다).
   ⚠ 이 값은 **AI 판정의 입력 화질**이기도 하다(1차 필터·2차 검수가 같은 이미지를 읽는다).
     더 낮추면 상품명·리뷰 본문 OCR 이 흔들린다 — 내리기 전에 실물로 확인할 것. */
const REVIEW_CAPTURE_MAX_PX  = 1600;
const REVIEW_CAPTURE_QUALITY = 0.75;

/* ★★ 결정 408 — 리뷰 사진을 **받는 규칙 단일 출처**(넣는 길 3곳 addFiles · _mrAddFiles · _csAddFiles 와 제출 두 길이 함께 쓴다).
   ★ 판정은 **실제로 보낼(줄인 뒤) 사진**으로 한다 — 종전엔 줄이기 전 원본 크기로 막아, 휴대폰 스크린숏 몇 장(원본 합 15MB↑ ·
     보낼 양 1MB 남짓)이 「총 용량 15MB 초과」로, 원본 11MB 캡처(줄이면 0.5MB)가 「10MB 초과」로 막혔다(점검 2026-11-24 M1).
   ★ 형식도 **보낼 내용**(앞 몇 바이트)으로 본다 — 받는 형식은 APP_CONFIG.ALLOWED_MIME(JPG·PNG·GIF·WebP) 그대로.
     휴대폰이 JPG 로 바꿔 줄 수 있는 사진(예 아이폰 HEIC)은 JPG 로 받고, 바꾸지 못한 파일은 쉬운 말로 돌려보낸다(L5 — 종전엔 단건만 형식을 봤다).
   ★ 서버가 진짜 관문이다(본문 상한 express.json 15mb · app.js) — 여기 값은 그 안에 들어오게 **앞에서 알려 주는** 것뿐, 서버 상한은 그대로 둔다.
     maxSendChars 는 한 번에 보내는 사진 글자(base64) 합 — 15MB 본문에서 이름·메모 등 나머지 칸 몫을 1MB 남긴다.
   ★ 장수 상한은 없다(화면·서버 어디에도 없었다 — 새로 만들지 않는다). 합계 상한이 사실상 그 역할을 한다. */
function _reviewPhotoRules() {
  return {
    types: APP_CONFIG.ALLOWED_MIME,           // 받는 형식(보낼 내용 기준)
    maxFileBytes: APP_CONFIG.MAX_FILE_SIZE,   // 한 장 — 줄인 뒤 보낼 크기(10MB)
    maxSendChars: 14 * 1024 * 1024,           // 한 번(한 칸·한 건) 보내는 사진 base64 글자 합 — 서버 본문 15MB 안
    maxOriginalBytes: 50 * 1024 * 1024,       // 줄이기 전 원본 — 휴대폰이 읽다가 멈추지 않게(종전 10MB 보다 넉넉히)
  };
}
/** 보낼 내용(base64) 앞머리로 형식을 본다 — 이름표(f.type)가 아니라 실제 바이트. 모르면 '' */
function _reviewPhotoSniff(b64) {
  const h = String(b64 || '').slice(0, 16);
  if (h.startsWith('/9j/')) return 'image/jpeg';
  if (h.startsWith('iVBORw0KGgo')) return 'image/png';
  if (h.startsWith('R0lGOD')) return 'image/gif';
  if (h.startsWith('UklGR') && /^UklGR.{6}XRUJQ/.test(h)) return 'image/webp';
  return '';
}
/** base64 글자 수 → 실제 바이트(대략) */
function _reviewPhotoBytes(b64) { return Math.floor(String(b64 || '').length * 3 / 4); }
function _reviewPhotoMB(bytes) { return Math.round(bytes / (1024 * 1024)) + 'MB'; }
function _reviewPhotoTypeHint() {
  const label = { 'image/jpeg': 'JPG', 'image/png': 'PNG', 'image/gif': 'GIF', 'image/webp': 'WebP' };
  return (_reviewPhotoRules().types || []).map(t => label[t] || t).join('·') + ' 사진만 올릴 수 있어요';
}
/** 한 번에 보낼 사진 묶음(한 칸·한 건)이 너무 큰지 — 넘으면 리뷰어가 읽을 안내, 아니면 ''.
 *  ★ 제출 두 길이 **올리기 전에** 부른다(업로드를 시작한 뒤 던지지 않는다 — 일부만 올라가지 않게). */
function _reviewPhotoSendCheck(list, where) {
  const R = _reviewPhotoRules();
  const files = Array.isArray(list) ? list : [];
  let chars = 0, big = -1, bigLen = -1;
  files.forEach((fo, i) => {
    const n = String((fo && fo.b64) || '').length;
    chars += n;
    if (n > bigLen) { bigLen = n; big = i; }
  });
  if (chars <= R.maxSendChars) return '';
  return `${where || ''}사진을 모두 합치면 한 번에 보낼 수 있는 크기를 넘어요. ` +
    `가장 큰 ${big + 1}번째 사진을 빼고 다시 제출해 주세요.`;
}
/** ★ 넣는 길 3곳의 공용 몸통 — 고른 파일을 줄인 뒤(보낼 모양으로) 규칙을 보고 list 에 넣는다. 넣은 장수를 돌려준다.
 *  넣지 못한 파일은 이유를 쉬운 말로 알린다(조용히 버리지 않는다). */
async function _reviewPhotoAdd(list, files) {
  _rvFailNoticeClear();   // ★ 결정 410 — 사진을 바꾸면 지난 실패 안내를 지운다(빼기 3곳도 같다)
  const R = _reviewPhotoRules();
  let added = 0;
  for (const f of (files || [])) {
    if (!f) continue;
    const name = f.name || '사진';
    const t = String(f.type || '');
    if (t && !t.startsWith('image/')) { showToast(`${name}: ${_reviewPhotoTypeHint()}`, "error"); continue; }
    if (f.size > R.maxOriginalBytes) {
      showToast(`${name}: 사진 파일이 너무 커서 넣지 못했어요(${_reviewPhotoMB(R.maxOriginalBytes)}까지). 화면을 나눠 캡처해 다시 넣어 주세요.`, "warning");
      continue;
    }
    let b64 = '';
    try {
      b64 = await compressImage(f);   // 보낼 모양(긴 변 1600px JPEG)으로 먼저 줄인다 — 판정은 그 다음
    } catch (e) {
      showToast(`${name}: 이미지 읽기 실패 (다시 선택해주세요)`, "error");
      continue;
    }
    const type = _reviewPhotoSniff(b64);
    if (!type || !(R.types || []).includes(type)) { showToast(`${name}: ${_reviewPhotoTypeHint()}`, "error"); continue; }
    if (_reviewPhotoBytes(b64) > R.maxFileBytes) {
      showToast(`${name}: 줄여도 ${_reviewPhotoMB(R.maxFileBytes)}가 넘어 넣지 못했어요. 화면을 나눠 캡처해 다시 넣어 주세요.`, "warning");
      continue;
    }
    const used = list.reduce((a, fo) => a + String((fo && fo.b64) || '').length, 0);
    if (used + b64.length > R.maxSendChars) {
      showToast(`${name}: 이 칸 사진을 모두 합치면 한 번에 보낼 수 있는 크기를 넘어 넣지 못했어요. 다른 사진을 빼고 다시 넣어 주세요.`, "warning");
      continue;
    }
    // size 는 종전처럼 원본 크기(기록용) — 크기 판정은 b64(보낼 내용)로만 한다. type = 보낼 내용의 실제 형식.
    list.push({ file: f, b64, size: f.size, type, name: f.name });
    added++;
  }
  return added;
}

/**
 * ★ 이미지 압축/리사이즈 (모바일 최적화)
 * - **긴 변** 기준 REVIEW_CAPTURE_MAX_PX 로 축소 (세로로 긴 캡처도 줄어든다)
 * - JPEG 품질 REVIEW_CAPTURE_QUALITY
 * - 원본 1MB 이하 JPEG 면 손대지 않는다(재인코딩은 화질만 깎는다)
 *
 * ★★ 축소 실행부 단일 출처 = `ImageShrink`(js/image-shrink.js) — 구매 캡처 업로드가
 *   쓰는 그 모듈이다. 여기서는 **긴 변 기준**(`{longest:true}`)으로 부르고,
 *   기존 소비처(구매 캡처 1920/0.8 · 배치 1080/0.6)는 인자를 안 넘겨 **가로 기준 그대로**다.
 * ★ 모듈을 못 불러온 페이지를 위한 폴백을 남긴다 — 축소가 통째로 빠지면 큰 캡처가
 *   서버 본문 상한(10MB)에 걸려 **증빙만 조용히 빠진다**(image-shrink.js 주석의 그 사고).
 */
function compressImage(file, maxPx = REVIEW_CAPTURE_MAX_PX, quality = REVIEW_CAPTURE_QUALITY) {
  // 1MB 이하이고 JPEG이면 압축 불필요
  if (file.size <= 1024 * 1024 && file.type === 'image/jpeg') return fileToBase64Raw(file);

  if (window.ImageShrink && typeof window.ImageShrink.fromFile === 'function') {
    return window.ImageShrink.fromFile(file, maxPx, quality, { longest: true })
      .then(r => (r && r.base64) ? r.base64 : fileToBase64Raw(file))
      .catch(() => fileToBase64Raw(file));
  }

  // ── 폴백: 모듈 미로드. 위와 **같은 상한·같은 긴 변 기준**으로 직접 줄인다 ──
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);

    img.onload = () => {
      URL.revokeObjectURL(url);

      let { width, height } = img;
      const scale = Math.min(1, maxPx / Math.max(width || 1, height || 1));
      if (scale < 1) {
        width  = Math.round(width  * scale);
        height = Math.round(height * scale);
      }

      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, width);
      canvas.height = Math.max(1, height);

      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

      // JPEG로 압축
      const dataUrl = canvas.toDataURL('image/jpeg', quality);
      const b64 = dataUrl.split(',')[1];
      if (!b64) {
        reject(new Error('이미지 압축 실패'));
        return;
      }

      const compressedSize = Math.round(b64.length * 0.75); // base64 → binary 크기 추정
      console.log(`[compress] ${file.name}: ${(file.size/1024).toFixed(0)}KB → ${(compressedSize/1024).toFixed(0)}KB (${canvas.width}x${canvas.height})`);

      resolve(b64);
    };

    img.onerror = () => {
      URL.revokeObjectURL(url);
      // 이미지 로드 실패 시 원본 Base64로 폴백
      fileToBase64Raw(file).then(resolve).catch(reject);
    };

    img.src = url;
  });
}

/** 원본 Base64 변환 (압축 없이) */
function fileToBase64Raw(file) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => {
      const result = r.result;
      if (!result || !result.includes(",")) {
        rej(new Error("파일 읽기 결과가 비어있습니다"));
        return;
      }
      res(result.split(",")[1]);
    };
    r.onerror = (ev) => rej(new Error("파일 읽기 오류: " + (ev?.target?.error?.message || "알 수 없는 오류")));
    r.onabort = () => rej(new Error("파일 읽기가 중단되었습니다"));
    r.readAsDataURL(file);
  });
}

function escHtml(s) {
  return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}
function showLoading(text="처리 중...") {
  const el = document.getElementById("loadingOverlay");
  const t  = document.getElementById("loadingText");
  if (t) t.textContent = text;
  el.classList.remove("fade-out"); el.style.display = "flex";
}
function hideLoading() {
  const el = document.getElementById("loadingOverlay");
  el.classList.add("fade-out");
  setTimeout(() => { el.style.display = "none"; el.classList.remove("fade-out"); }, 280);
}


function closeCheckFilesModal() {
  const modal = document.getElementById("checkFilesModal");
  if (modal) modal.classList.remove("open");
}

// ESC 키로 모달 닫기
document.addEventListener("keydown", e => {
  if (e.key === "Escape") closeCheckFilesModal();
});


/* ★ 결정 399 — 토스트는 이 함수 하나(점검 2026-11-21 L5). 예전엔 `showToast(msg, isErr)` 가 하나 더 있었고 뒤의 것이 이겨서
 *   `showToast(…, true)`(오류로 쓴 9곳 · api.js 의 오류 안내)가 검은 일반 안내로, `"warn"` 은 없는 모양으로 떴다.
 *   두 번째 값은 옛 참/거짓도 받는다: true → "error" · false/없음 → "info" · "warn" → "warning" · 모르는 값 → "info".
 *   틀(iframe) 안이면 토스트 상자를 지금 보이는 자리 아래 끝에 놓는다(_ofFramePlaceToast · 틀 밖은 종전 그대로). */
function _toastType(type) {
  if (type === true) return "error";
  if (type === "warn") return "warning";
  return (type === "error" || type === "success" || type === "warning" || type === "info") ? type : "info";
}
function showToast(msg, type="info", duration=3500) {
  const kind = _toastType(type);
  // ★ 결정 473 — 실패(오류 모양)는 리뷰어 실패 창 한 벌(api.js apiErrorDialog · 가운데 · [확인]을 눌러야 닫힘). 틀 안이면 보이는 자리로(결정 399).
  if (kind === "error" && typeof apiErrorDialog === "function") { apiErrorDialog(String(msg == null ? "" : msg), { place: _ofFramePlace }); return; }
  const c = document.getElementById("toastContainer");
  if (!c) return;
  const t = document.createElement("div");
  t.className = `toast ${kind}`;
  const icons = { error:"fa-circle-xmark", success:"fa-circle-check", warning:"fa-triangle-exclamation", info:"fa-circle-info" };
  t.innerHTML = `<i class="fas ${icons[kind]}"></i>${escHtml(msg)}`;
  c.appendChild(t);
  _ofFramePlaceToast(c);
  setTimeout(() => { t.style.transition="opacity .3s"; t.style.opacity="0"; setTimeout(()=>t.remove(),300); }, duration);
}

/** ★ 화면 중앙 팝업 알림 (에러/안내용) — 토스트 대신 화면 정중앙에 표시 */
function showCenterAlert(msg, duration=4000) {
  // ★ 결정 473 — 리뷰어 실패 창 한 벌로([확인]을 눌러야 닫힘 · 저절로 사라지지 않음). msg 는 HTML 조각일 수 있어 글자만 뽑는다(그려지지 않는 template 안에서).
  if (typeof apiErrorDialog === "function") {
    let text = String(msg == null ? "" : msg);
    try { const tp = document.createElement("template"); tp.innerHTML = text; text = tp.content.textContent; } catch (_) {}
    apiErrorDialog(text, { place: _ofFramePlace }); return;
  }
  // 기존 팝업 제거
  const old = document.getElementById("_centerAlertOverlay");
  if (old) old.remove();

  const overlay = document.createElement("div");
  overlay.id = "_centerAlertOverlay";
  overlay.style.cssText = "position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.35);padding:20px;animation:fadeIn .2s";
  overlay.classList.add("toss-overlay");
  overlay.innerHTML = `<div style="background:#fff;border-radius:14px;padding:24px 28px;max-width:320px;width:100%;text-align:center;box-shadow:0 8px 32px rgba(0,0,0,.18)">
    <div style="font-size:.95rem;font-weight:600;color:#DC2626;line-height:1.5;word-break:keep-all">${msg}</div>
    <button onclick="this.closest('#_centerAlertOverlay').remove()" style="margin-top:18px;padding:10px 32px;border:none;border-radius:8px;background:#DC2626;color:#fff;font-size:.9rem;font-weight:600;cursor:pointer">확인</button>
  </div>`;
  document.body.appendChild(overlay);
  _ofFramePlace(overlay);   // ★ 결정 399

  // 자동 닫기
  if (duration > 0) {
    setTimeout(() => { if (overlay.parentNode) overlay.remove(); }, duration);
  }
}

/* ══════════════════════════════════════════════
   검색 진단 모달 (searchAll GAS 응답 직접 조회)
   ══════════════════════════════════════════════ */


/* ══════════════════════════════════════════════
   집계 진단 모달 (dashboard GAS 응답 원본 조회)
   ══════════════════════════════════════════════ */


