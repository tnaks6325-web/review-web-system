/* ══════════════════════════════════════════════════════════════
   작업오더 상세 렌더러 (공유 모듈)

   원래 index-app.js(관리자 대시보드) 안에만 있던 작업오더 상세 본문 렌더와
   그 부속(URL 링크화 · 첨부 이미지 임베드 · 이미지 라이트박스 · 섹션 추출 ·
   작업담당 닉네임 매핑)을 **모듈로 뺐다**.
   리뷰웹시스템[3버전]에서도 같은 상세를 펼쳐 보여야 하는데, 사본을 만들면
   "관리자 화면엔 이미지가 뜨는데 작업보드엔 URL만 뜬다" 같은 드리프트가 난다
   (모집공고 모달을 공유 모듈로 뺀 것과 같은 규율).

   ★ 함수명·본문은 한 글자도 바꾸지 않았다 — index-app.js 의 호출부 4곳과
     onclick/onerror 문자열(woImageModal · _woImgError), 회귀가드가 이름으로 묶여 있다.
   ★ escHtml 은 호스트(index-app.js)에 있던 전역이라, 없는 화면(리뷰웹시스템[3버전])을 위해
     모듈이 같은 구현을 자체 보유한다 — 있으면 호스트 것을 그대로 쓴다(동작 불변).

   사용: <script src="js/work-order-detail.js"></script> 를 index-app.js **앞에** 로드.
   ══════════════════════════════════════════════════════════════ */
(function () {
  "use strict";

// 결정 472: 실패 문장은 api.js apiFailText 한 벌(「앞말 — 쉬운 이유 (원래 코드)」) — 없으면(검사 샌드박스 등) 「앞말 — 원문」
function _wodFail(p, src, fb) {
  if (typeof apiFailText === 'function') return apiFailText(p, src, fb);
  var m = src == null ? '' : (typeof src === 'string' ? src : (src.message || src.error || '')); m = m || fb || '';
  return p ? p + (m ? ' — ' + m : '') : String(m);
}
// 결정 472: 실패는 작업보드 오류 창([확인]을 눌러야 닫힘 · [오류 내용 복사]) — 없는 화면은 종전 alert
function _wodErr(m) { if (typeof window.toastErr === 'function') return window.toastErr(String(m == null ? '' : m)); alert(m); }

  /* escHtml — 호스트(index-app.js)의 것을 쓰되 **호출 시점에** 찾는다.
     ★ 로드 시점에 캡처하면 안 된다: 이 모듈은 index-app.js **앞에** 로드되므로
       그때는 window.escHtml 이 아직 없어 늘 폴백이 잡힌다. 폴백이 원본과 한 글자라도
       다르면(예: null 처리, 작은따옴표 이스케이프) 관리자 화면 출력이 조용히 달라진다.
     ★ 폴백은 index-app.js 의 escHtml 과 **동일 구현**(String(s) · & < > " 만). */
  function _escFallback(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function escHtml(s) {
    var h = (typeof window !== "undefined") && window.escHtml;
    return (typeof h === "function" && h !== escHtml) ? h(s) : _escFallback(s);
  }

// 텍스트 escape 후 http(s) URL만 링크화 (javascript: 등 차단)
function _woLinkify(text) {
  return escHtml(String(text == null ? "" : text))
    .replace(/(https?:\/\/[^\s<]+)/g,
      '<a href="$1" target="_blank" rel="noopener noreferrer" style="color:#0066cc;word-break:break-all">$1</a>');
}

// Drive URL에서 fileId 추출 (/file/d/ID, ?id=ID, /d/ID)
function _driveId(url) {
  const s = String(url);
  const m = s.match(/\/file\/d\/([-\w]{20,})/) || s.match(/[?&]id=([-\w]{20,})/) || s.match(/\/d\/([-\w]{20,})/);
  return m ? m[1] : null;
}

// 이미지 라이트박스(화면 내 팝업) — 화면맞춤으로 열고 [원본크기보기] 토글 제공
/* alt = 첫 주소(원본 빠른 길 o)가 실패하면 한 번 갈아 끼울 종전 원본 프록시 주소(결정 354 원본 빠른 길). 없으면 종전 동작. */
function woImageModal(url, alt) {
  let ov = document.getElementById("woImgModal");
  if (!ov) {
    ov = document.createElement("div");
    ov.id = "woImgModal";
    ov.style.cssText = "position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.82);display:none;align-items:center;justify-content:center;padding:24px;cursor:zoom-out;overflow:auto";
    ov.innerHTML =
      '<button id="woImgOrig" style="position:fixed;top:14px;right:60px;z-index:2;background:rgba(255,255,255,.16);color:#fff;border:1px solid rgba(255,255,255,.35);border-radius:8px;padding:6px 12px;font-size:13px;font-weight:600;cursor:pointer;backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px)">원본크기보기</button>'
      + '<span id="woImgClose" style="position:fixed;top:9px;right:18px;z-index:2;color:#fff;font-size:32px;line-height:1;cursor:pointer">&times;</span>'
      + '<img id="woImgModalImg" style="border-radius:8px;box-shadow:0 12px 48px rgba(0,0,0,.5);display:block;margin:auto">'
      + '<div id="woImgModalErr" style="display:none;color:#fff;font-size:14px;text-align:center;max-width:90vw;word-break:break-all"></div>';
    document.body.appendChild(ov);
    const im = ov.querySelector("#woImgModalImg");
    const er = ov.querySelector("#woImgModalErr");
    const btn = ov.querySelector("#woImgOrig");
    const fit = () => {
      im.style.maxWidth = "92vw"; im.style.maxHeight = "88vh"; im.style.width = "auto"; im.style.height = "auto"; im.style.cursor = "zoom-in";
      ov.style.alignItems = "center"; ov.style.justifyContent = "center"; ov.scrollTop = 0;
      btn.textContent = "원본크기보기"; ov._orig = false;
    };
    const orig = () => {
      im.style.maxWidth = "none"; im.style.maxHeight = "none"; im.style.cursor = "zoom-out";
      ov.style.alignItems = "flex-start"; ov.style.justifyContent = "flex-start";
      btn.textContent = "화면맞춤"; ov._orig = true;
    };
    ov._fit = fit; ov._toggle = () => { ov._orig ? fit() : orig(); };
    ov.addEventListener("click", () => { ov.style.display = "none"; });
    btn.addEventListener("click", e => { e.stopPropagation(); ov._toggle(); });
    ov.querySelector("#woImgClose").addEventListener("click", e => { e.stopPropagation(); ov.style.display = "none"; });
    im.addEventListener("click", e => { e.stopPropagation(); ov._toggle(); });
    er.addEventListener("click", e => e.stopPropagation());
    im.addEventListener("error", () => {
      if (ov._alt) { const a = ov._alt; ov._alt = ""; ov._lastUrl = a; im.src = a; return; }   // 빠른 길 실패 → 종전 원본(1회)
      im.style.display = "none"; btn.style.display = "none";
      const u = ov._lastUrl || im.src;
      const dbg = u + (u.indexOf("?") >= 0 ? "&" : "?") + "debug=1";
      er.innerHTML = "이미지를 불러올 수 없습니다.<br><span style='font-size:12px;opacity:.7'>" + u + "</span><br>"
        + "<a href='" + dbg + "' target='_blank' rel='noopener' style='color:#93c5fd'>🔧 진단 정보 보기</a>";
      er.style.display = "block";
    });
    im.addEventListener("load", () => { im.style.display = "block"; btn.style.display = "block"; er.style.display = "none"; });
    document.addEventListener("keydown", e => { if (e.key === "Escape") ov.style.display = "none"; });
  }
  ov._lastUrl = url;
  ov._alt = alt && alt !== url ? alt : "";
  ov.querySelector("#woImgModalErr").style.display = "none";
  const im = ov.querySelector("#woImgModalImg");
  ov._fit();                       // 항상 화면맞춤으로 시작
  im.style.display = "block";
  im.src = url;
  ov.style.display = "flex";
}

// 이미지 로드 실패 시 → 팝업으로 여는 링크로 대체
function _woImgError(img) {
  const a = document.createElement("a");
  a.href = "#"; a.textContent = "📎 첨부 이미지 보기";
  a.style.cssText = "color:#0066cc;cursor:pointer";
  const u = img.dataset.openurl || img.src;
  a.addEventListener("click", e => { e.preventDefault(); woImageModal(u); });
  img.replaceWith(a);
}

// 팝업으로 열리는 이미지 태그 (카드 내 미리보기 크기 제한)
// ★ 결정 354 — 카드 안 미리보기만 빠른 길(js/drive-thumb.js guideAttrs: 빠른 길 → 종전 주소 → _woImgError).
//   크게 보기(data-openurl)는 종전 원본 주소 그대로(결정 008). 모듈이 없으면 종전 태그와 글자까지 같다.
function _woImgTag(src, openUrl) {
  const a = (typeof window !== "undefined" && window.DriveThumb && DriveThumb.guideAttrs)
    ? DriveThumb.guideAttrs(src, 1600, "_woImgError(this)")
    : ` src="${escHtml(src)}" onerror="_woImgError(this)"`;
  return `<img${a} data-openurl="${escHtml(openUrl || src)}" style="max-width:min(100%,360px);max-height:240px;width:auto;height:auto;border-radius:8px;margin:4px 0;cursor:zoom-in;border:1px solid #E5E7EB" loading="lazy" title="클릭하면 크게 보기" onclick="woImageModal(this.dataset.openurl||this.src)">`;
}

// 평문 → 안전 HTML: 줄바꿈 보존, URL 링크화, Drive 파일 URL은 이미지로 자동 임베드
function _woTextToHtml(text) {
  const parts = String(text == null ? "" : text).split(/(https?:\/\/[^\s<]+)/g);
  let html = "";
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1) {
      const url = parts[i];
      const isProxy = /\/api\/order\/guide-image\/[-\w]{20,}/.test(url);
      const id = _driveId(url);
      if (isProxy) {
        html += _woImgTag(url, url);
      } else if (id) {
        html += _woImgTag(`https://drive.google.com/thumbnail?id=${id}&sz=w1600`, url);
      } else {
        html += `<a href="${escHtml(url)}" target="_blank" rel="noopener noreferrer" style="color:#0066cc;word-break:break-all">${escHtml(url)}</a>`;
      }
    } else {
      html += escHtml(parts[i]).replace(/\n/g, "<br>");
    }
  }
  return html;
}

// 유입가이드 본문 안전 렌더 — 평문(Drive URL 자동 임베드) / HTML(<img>) 양쪽 처리
function _woGuideHtml(raw) {
  if (!raw) return "";
  // HTML 태그가 없으면 평문으로 보고 Drive URL을 이미지로 임베드
  if (!/<[a-z][\s\S]*?>/i.test(raw)) return _woTextToHtml(raw);
  const tmp = document.createElement("div");
  tmp.innerHTML = raw;
  tmp.querySelectorAll("script,style,iframe,object,embed,link").forEach(n => n.remove());
  tmp.querySelectorAll("*").forEach(el => {
    [...el.attributes].forEach(a => {
      const n = a.name.toLowerCase();
      if (n.startsWith("on")) el.removeAttribute(a.name);
      if ((n === "href" || n === "src") && /^\s*javascript:/i.test(a.value)) el.removeAttribute(a.name);
    });
  });
  tmp.querySelectorAll("img").forEach(img => {
    img.style.maxWidth = "min(100%,360px)";
    img.style.maxHeight = "240px";
    img.style.width = "auto";
    img.style.height = "auto";
    img.style.borderRadius = "8px";
    img.style.margin = "4px 0";
    img.style.border = "1px solid #E5E7EB";
    img.style.cursor = "zoom-in";
    img.loading = "lazy";
    img.title = "클릭하면 크게 보기";
    // 새 탭 대신 팝업으로 열기 (부모 <a> 링크는 무력화)
    img.setAttribute("onclick", "woImageModal(this.src);return false;");
    const a = img.closest("a");
    if (a) { a.removeAttribute("target"); a.setAttribute("href", "javascript:void(0)"); }
  });
  return tmp.innerHTML;
}

/* ★ 용어 통일(사용자 확정 2026-09-22): 유입**방식** 이름은 "가이드유입"(모집공고 모달과 같은 말).
   ★ 가이드 **글 칸**의 이름은 여전히 "유입가이드" 다 — 그 칸에 "가이드유입"이라고 적으면 더 헷갈린다.
   ★ 저장값(`inflow_type`)은 종전 그대로 `guide`/`link` — 보이는 말만 바뀐다. */
const _INFLOW_LABEL = { guide: "가이드유입", link: "링크유입" };

// 인트라넷 옛 [라벨] 묶음 형식(~2026-08-11)에서 **인트라넷이 붙인** 머리말 — 이 칸들은 개별 필드로 이미 따로
// 보이므로 섹션째 버린다(운영 work_orders 의 review_guide·special_notes 머리말 전수 실측 2026-10-23).
// ★★ 여기 없는 머리말(「[키워드 가이드]」「[포토 가이드라인]」처럼 **사람이 직접 쓴 제목**)과 첫 머리말 **앞** 글은
//    사람이 쓴 내용이라 남긴다 — 종전엔 둘 다 버려 리뷰가이드가 통째로 빈 공고가 나왔다(결정 282 · 완화 금지).
// ★ 리뷰어 화면 campaign-workdetail.js 의 같은 목록과 한 글자도 다르면 안 된다(가드: guideSectionLabels.test.js).
const _WO_MACHINE_SECTION_LABELS = ["유입방식", "유입가이드", "유입가이드 첨부 이미지", "링크유입", "리뷰등록 가이드", "리뷰가이드", "리뷰 가이드",
  "특이사항", "배송유형", "물건비", "리뷰유형", "구매 시간대", "일일 진행건수", "합계", "담당AE", "상품/옵션/금액", "상품/옵션/건수",
  "옵션별 건수", "시트참조", "빈박스 택배대행"];

// 인트라넷이 review_guide/special_notes에 [헤더] 섹션으로 모든 항목을 중복 포함시켜 보내므로,
// 지정한 라벨(keepLabels)의 섹션은 머리말을 떼고 내용만, 인트라넷 자동 머리말 섹션은 버리고,
// 그 밖(첫 머리말 앞 글 · 모르는 머리말 섹션)은 머리말 줄째 그대로 남긴다.
// 섹션 헤더가 전혀 없으면(우리 키트/스태프의 평문) 원문 그대로 반환.
function _woPickSections(raw, keepLabels) {
  const text = String(raw == null ? "" : raw);
  if (!text.trim()) return "";
  if (!/\[[^\]]+\]/.test(text)) return text.trim();
  const norm = s => s.replace(/\s/g, "");
  const keep = keepLabels.map(norm);
  const machine = _WO_MACHINE_SECTION_LABELS.map(norm);
  const lines = text.split(/\r?\n/);
  const out = [];
  let take = true, buf = [];   // 첫 머리말 앞 글 = 사람이 쓴 내용(남긴다)
  const flush = () => { const c = buf.join("\n").trim(); if (take && c) out.push(c); buf = []; };
  for (const ln of lines) {
    const m = ln.match(/^\s*\[([^\]]+)\]\s*(.*)$/);
    if (m) {
      flush();
      const label = norm(m[1]);
      if (keep.some(k => label.includes(k))) { take = true; buf = m[2] ? [m[2]] : []; }
      else if (machine.includes(label)) { take = false; buf = []; }
      else { take = true; buf = [ln.trim()]; }   // 사람이 쓴 제목 — 머리말 줄째 남긴다
    } else {
      buf.push(ln);
    }
  }
  flush();
  return out.join("\n\n").trim();
}

// ── 카톡 ▶형식 렌더 (팀채팅방 게시 가독성) ──
function _woLinkHtml(url) {
  const u = (url == null) ? "" : String(url).trim();
  if (!u) return "";
  return /^https?:\/\//i.test(u)
    ? `<a href="${escHtml(u)}" target="_blank" rel="noopener noreferrer" style="color:#0066cc;word-break:break-all">${escHtml(u)}</a>`
    : escHtml(u);
}

// 한 줄 항목:  ▶ 라벨 : 값
function _woKv(label, val) {
  if (val == null || val === "") return "";
  return `<div style="font-size:.8rem;color:#1F2937;margin:2px 0;line-height:1.65;word-break:break-word"><span style="color:#0066cc;font-weight:700">▶</span> <b>${escHtml(label)}</b> : ${escHtml(String(val))}</div>`;
}

// 멀티라인 섹션:  ▶ 라벨 ◀  (다음 줄에 내용)
// 멀티라인/단일라인 자동: 1줄이면 '▶ 라벨 : 값', 2줄+면 '▶ 라벨 :' 후 줄바꿈
function _woSection(label, rawText, renderFn) {
  const txt = (rawText == null ? "" : String(rawText)).replace(/\s+$/, "");
  if (!txt.trim()) return "";
  const multi = /\n/.test(txt.trim());
  const inner = renderFn(txt);
  const lab = `<span style="color:#0066cc;font-weight:700">▶</span> <b>${escHtml(label)}</b> :`;
  if (!multi) {
    return `<div style="font-size:.8rem;color:#1F2937;margin:2px 0;line-height:1.65;word-break:break-word">${lab} ${inner}</div>`;
  }
  return `<div style="margin-top:4px"><div style="font-size:.8rem;color:#1F2937;line-height:1.6">${lab}</div><div style="font-size:.79rem;color:#374151;margin-top:1px;line-height:1.6;word-break:break-word">${inner}</div></div>`;
}

// 유입가이드 본문 정리: "[유입가이드 첨부 이미지]" 헤더, "1. xxx.png (..저장됨)" 파일정보 라인 제거
function _woCleanGuide(raw) {
  if (!raw || !String(raw).trim()) return "";
  return String(raw).split(/\r?\n/)
    .filter(ln => !/^\s*\[유입가이드\s*첨부\s*이미지\]\s*$/.test(ln))
    .filter(ln => !/^\s*\d+\.\s.*\(.*저장됨\)\s*$/.test(ln))
    .join("\n")
    .replace(/\n{2,}/g, "\n")
    .replace(/^\n+|\n+$/g, "")
    .trim();
}

function _woProductLines(o) {
  const lines = [];
  // 1) 구조화 JSON 우선
  let arr = null;
  try { const p = JSON.parse(o.product_options_json || "[]"); if (Array.isArray(p) && p.length) arr = p; } catch (_) {}
  if (arr) {
    for (const prod of arr) {
      const name = (prod.name || "").trim();
      const opts = Array.isArray(prod.options) ? prod.options : [];
      if (opts.length) {
        for (const op of opts) {
          const lab = (op.label || "").trim();
          const pay = Number(op.pay) || 0;
          lines.push(`${name}${lab ? " " + lab : ""}${pay ? " - 결제금액 " + pay.toLocaleString() + "원" : ""}`.trim());
        }
      } else {
        const pay = Number(prod.base && prod.base.pay) || 0;
        lines.push(`${name}${pay ? " - 결제금액 " + pay.toLocaleString() + "원" : ""}`.trim());
      }
    }
  } else {
    // 2) product_option 텍스트 파싱: "1. 상품명" + "- [옵션] / 결제금액 N원"
    const cleaned = _woCleanProductOption(o.product_option, o.product_url);
    if (!cleaned) return "";
    let curName = "", curHadOpt = false;
    const flushNameOnly = () => { if (curName && !curHadOpt) lines.push(curName); };
    for (const raw of cleaned.split(/\r?\n/)) {
      const t = raw.trim();
      if (!t) continue;
      const mName = t.match(/^\d+\.\s*(.+)$/);            // "1. 멀티비타민"
      if (mName) { flushNameOnly(); curName = mName[1].trim(); curHadOpt = false; continue; }
      const opt = t.replace(/^[-•]\s*/, "");              // "옵션 없음 / 결제금액 26,900원"
      const payM = opt.match(/결제금액\s*([\d,]+)\s*원/);
      const pay = payM ? payM[1] : "";
      // ★★ 옵션 **없는** 상품의 줄은 인트라넷이 "- 결제금액 22,000원 / 5명 / 소계 …" 로 만든다 —
      //   첫 '/'-조각이 곧 금액 표현이라 그대로 라벨로 쓰면
      //   "상품명 결제금액 22,000원 - 결제금액 22,000원" 오염 문장이 나오고(2026-08-07 우레온 실측),
      //   그 문장이 발행 표로 넘어가 **상품명 조각이 옵션명으로 승격**되는 사고의 재료가 된다.
      //   → 금액·건수 표현을 걷어낸 뒤 남는 글자가 있을 때만 옵션명으로 인정한다.
      let optLabel = opt.split("/")[0]
        .replace(/결제금액\s*[\d,]+\s*원?/g, "")
        .replace(/소계\s*[\d,]+\s*원?/g, "")
        .replace(/^[\s\-–·|]+|[\s\-–·|]+$/g, "")
        .trim();
      if (/^옵션\s*없음$/.test(optLabel)) optLabel = "";   // "옵션 없음" 생략
      if (/^[\d,]+\s*[명건원]?$/.test(optLabel)) optLabel = "";  // 숫자만 남은 조각(건수·금액 잔여) = 옵션명 아님
      lines.push(`${curName}${optLabel ? " " + optLabel : ""}${pay ? " - 결제금액 " + pay + "원" : ""}`.trim());
      curHadOpt = true;
    }
    flushNameOnly();
  }
  const clean = lines.filter(Boolean);
  if (!clean.length) return "";
  // 링크유입이면 상품 순서대로 유입링크를 같은 줄에 붙임
  let withUrl = clean;
  if (o.inflow_type === "link") {
    const urls = _woGuideUrls(o.inflow_guide);
    withUrl = clean.map((l, i) => urls[i] ? `${l} ${urls[i]}` : l);
  }
  if (withUrl.length === 1) return withUrl[0];               // 1개 → 인라인
  return withUrl.map((l, i) => `${i + 1}.${l}`).join("\n");  // 2개+ → 번호+줄바꿈
}

/**
 * ★★ 134 — 상세 펼침의 「선택지별 유입가이드」 블록.
 *
 * 복합 작업(상품A의 옵션1·옵션2 / 상품B)은 선택지마다 들어가는 길이 달라서 공통 가이드 하나로는
 * 표현되지 않는다. 그 값이 실려 왔는지 **접수 전에 눈으로 확인**할 수 있어야 한다.
 * ★ 원문(product_options_json)은 손대지 않는다 — 표시만 추가한다.
 * ★ 가이드가 하나도 없는 오더(지금까지의 전부)는 **빈 문자열** = 화면이 종전 그대로.
 */
function _woUnitGuideBlock(o) {
  let arr = null;
  try { const p = JSON.parse(o.product_options_json || "[]"); if (Array.isArray(p) && p.length) arr = p; } catch (_) { return ""; }
  if (!arr) return "";
  const units = [];
  for (const prod of arr) {
    const name = String(prod.name || "").trim();
    const opts = Array.isArray(prod.options) ? prod.options : [];
    if (opts.length) {
      for (const op of opts) {
        const lab = String(op.label || "").trim();
        units.push({ label: (name ? name + " · " : "") + (lab || "(옵션명 없음)"), g: _woUnitGuide(op) });
      }
    } else if (name) {
      units.push({ label: name, g: _woUnitGuide(_woProductUnitSrc(prod)) });
    }
  }
  const live = units.filter(u => u.g.html || u.g.images.length);
  if (!live.length) return "";
  const body = live.map(u =>
    '<div style="margin-top:6px">'
    + '<div style="font-size:.76rem;font-weight:800;color:#0066cc">' + escHtml(u.label) + '</div>'
    + '<div style="font-size:.79rem;color:#374151;line-height:1.6;word-break:break-word">' + u.g.html + '</div>'
    + u.g.images.map(src => '<img src="' + escHtml(src) + '" alt="선택지 유입가이드 이미지">').join('')
    + '</div>').join('');
  // ★ 전부 실려 왔는지 알 수 있게 **몇 개 중 몇 개**인지 말한다(일부만 온 것을 조용히 넘기지 않는다)
  const head = '<span style="color:#0066cc;font-weight:700">▶</span> <b>선택지별 유입가이드</b> '
    + '<span style="font-size:.74rem;color:#6B7280">(선택지 ' + units.length + '개 중 ' + live.length + '개)</span> :';
  return '<div style="margin-top:4px"><div style="font-size:.8rem;color:#1F2937;line-height:1.6">' + head + '</div>' + body + '</div>';
}

// 작업오더 상세 본문 (카드/간편보기 공용) — 카톡 ▶형식
function _woDetailHtml(o) {
  const prodText = _woProductLines(o);
  const guide = _woCleanGuide(o.inflow_guide);
  // 구조 첨부(090) — 유입 원문·리뷰가이드 원문에 이미 있는 URL(토큰)은 제외 = 이중 표기 없음
  const structDetailImgs = _woReviewImgHtml(_woGuideImages(o).join("\n"), String(o.inflow_guide || "") + String(o.review_guide || ""));
  // 칸별 첨부는 본문 URL 추출에 의존하지 않는다. 인트라넷이 보낸 guide_images의
  // review / notes 배열을 해당 상세 카드 바로 아래에 그대로 미리보기로 붙인다.
  const reviewDetailImgs = _woReviewImgHtml(_woGuideImages(o, "review").join("\n"), String(o.review_guide || ""));
  const notesDetailImgs = _woReviewImgHtml(_woGuideImages(o, "notes").join("\n"), String(o.special_notes || ""));
  const rg = _woPickSections(o.review_guide, ["리뷰등록 가이드", "리뷰가이드", "리뷰 가이드"]);
  const sn = _woPickSections(o.special_notes, ["특이사항"]);
  const txtR = t => _woLinkify(t).replace(/\n/g, "<br>");   // 텍스트(줄바꿈 보존)
  const urlR = t => _woLinkHtml(t);                          // 단일 URL
  const guideR = t => _woGuideHtml(t);                       // 가이드(이미지 임베드)
  return [
    // 담당AE = 인트라넷 표기 실명 우선, 없으면 제출 계정. 작업담당은 매핑 닉네임을 병기(065).
    _woKv("담당AE", o.manager_name || o.created_by),
    _woKv("작업담당", _woManagerLabel(o.work_manager)),
    // 계약건(088) — 인트라넷 리뷰오더 등록에서 고른 계약. 접수하면 이 계약이 정산에 자동 연결된다.
    //   ★ 값이 없는 과거 오더는 줄 자체가 안 나온다(_woKv 가 빈 값을 버림) = 종전 화면 그대로.
    _woKv("계약건", o.contract_number),
    // 체험단 종류(099) — 리뷰/블로그. ★ 빈 값(=리뷰, 기존 오더 전부)이면 줄 자체가 안 나온다
    //   = 종전 화면 그대로. 블로그 오더에서만 새 줄이 보인다.
    _woKv("체험단 종류", _woWorkKindLabel(o.work_kind)),
    _woSection("상품·옵션", prodText, txtR),
    // ★ 134 — 「상품·옵션」 바로 아래(같은 문맥)에 선택지별 가이드. 값 없으면 빈 문자열 = 종전 화면.
    _woUnitGuideBlock(o),
    // ★ 시작일 — 모집공고 발행 프리필이 **이 값을 그대로 복사**하는데(062, `_woCampaignPrefill`)
    //   상세 화면에는 없어서, 목록의 '제출/접수' 날짜와 공고의 '모집 시작일'이 다르면
    //   어디서 온 값인지 확인할 길이 없었다(2026-08-21 신고: 접수 8/19인데 공고 시작일 8/12).
    //   인트라넷 리뷰오더는 시작일을 월/일로 직접 입력하고 [이 오더로 다시 만들기]가 옛 값을
    //   그대로 채우므로 접수일과 다른 것이 정상일 수 있다 — 그래서 **보여만 준다**(경고 아님).
    //   ★ 값이 없는 과거 오더는 줄 자체가 안 나온다(_woKv 가 빈 값을 버림) = 종전 화면 그대로.
    _woKv("시작일", String(o.start_date || "").slice(0, 10)),
    _woKv("모집인원", o.recruit_count ? Number(o.recruit_count).toLocaleString() + "명" : ""),
    _woKv("일일진행건수", o.daily_count_text || o.daily_count),
    _woKv("구매채널", _woChannel(o)),
    _woKv("구매시간대", o.purchase_time),
    _woKv("유입방식", _INFLOW_LABEL[o.inflow_type] || o.inflow_keyword || ""),
    _woKv("배송유형", o.delivery_type),
    _woKv("리뷰타입", o.review_type),
    _woKv("물건비", o.goods_cost_type),
    _woSection("상품확인용URL", o.product_url, urlR),
    _woSection("작업시트탭URL", o.work_sheet_url, urlR),
    rg ? _woSection("리뷰가이드", rg, txtR) + reviewDetailImgs : reviewDetailImgs,
    sn ? _woSection("특이사항", sn, txtR) + notesDetailImgs : notesDetailImgs,
    o.inflow_type === "link"
      ? _woKv("유입방법", "링크유입")
      : (guide ? _woSection("유입가이드", guide, guideR)
               : (structDetailImgs ? _woSection("유입가이드", "첨부 이미지", txtR) : "")),
    // 구조 첨부(guide_images, 090) — 텍스트 안 URL 과 토큰 중복 제거라 과도기(양쪽 전송)엔 빈 값 = 종전 화면 그대로.
    //   인트라넷이 텍스트 블록을 끊는 시점부터 이 블록이 이미지를 담당한다.
    o.inflow_type === "link" ? "" : structDetailImgs,
  ].join("");
}

const WO_MANAGER_MAP = { '박세희': '만두', '박은비': '망고' };

const WO_MANAGER_UNDECIDED = ['랜덤', '랜덤배정', '미정'];

function _woManagerNick(raw) {
  const v = _woNormName(raw);
  if (!v) return "";
  if (v === "기타") return "기타";   // 만두·망고 둘 다 아닌 작업(예: 블로그 · 결정 374) — 서버 utils/workManager 와 같은 판정
  for (const [name, nick] of Object.entries(WO_MANAGER_MAP)) if (v.includes(name)) return nick;
  for (const nick of Object.values(WO_MANAGER_MAP)) if (v.includes(nick)) return nick;
  return "";
}

function _woManagerUndecided(raw) {
  const v = _woNormName(raw);
  return !!v && WO_MANAGER_UNDECIDED.some(u => v.includes(u));
}

/** 표시용: '박세희 (만두)' · '랜덤 (직접결정)' */
function _woManagerLabel(raw) {
  const v = String(raw || "").trim();
  if (!v) return "";
  if (_woManagerUndecided(v)) return v + " (직접결정)";
  const nick = _woManagerNick(v);
  return nick ? v + " (" + nick + ")" : v;
}

/* ── 체험단 종류(099) ───────────────────────────────────────────────
   서버 `utils/workKind.js` 의 최소 사본 — **회귀가드가 두 표의 일치를 고정**한다
   (workManager 사본 규율과 같다). 여기 라벨을 고치면 서버도 함께 고쳐야 한다.
   ★ 빈 값 = 리뷰체험단(기존 동작)이고, 상세 화면에서는 **줄 자체를 안 그린다** —
     기존 오더 전부에 "리뷰체험단" 이라는 새 줄이 갑자기 생기면 화면이 달라진다. */
const WO_KIND_LABELS = { review: '리뷰체험단', blog: '블로그체험단', qna: 'Q&A체험단', booking: '네이버예약리뷰', receipt: '영수증리뷰' };

/** 이 오더가 블로그체험단인가 — 판정 한 곳(배지·프리필·리뷰타입 숨김이 같은 답을 본다). */
function _woIsBlogKind(raw) {
  const v = String(raw == null ? '' : raw).trim();
  if (!v) return false;                       // 빈 값 = 리뷰(기존 동작)
  return v === 'blog' || /블로그|blog/i.test(v);
}

/** 이 오더가 Q&A체험단인가 — 서버 `isQnaKind` 와 같은 표기 규칙(블로그를 먼저 본다). */
function _woIsQnaKind(raw) {
  const v = String(raw == null ? '' : raw).trim();
  if (!v || _woIsBlogKind(v)) return false;
  return v === 'qna' || /q\s*[&\/]\s*a|\bqna\b|큐앤에이|문의\s*등록/i.test(v);
}

/** 이 오더가 네이버예약리뷰인가(결정 404) — 서버 `isBookingKind` 와 같은 표기 규칙(블로그 → Q&A 다음에 본다). */
function _woIsBookingKind(raw) {
  const v = String(raw == null ? '' : raw).trim();
  if (!v || _woIsBlogKind(v) || _woIsQnaKind(v)) return false;
  return v === 'booking' || /네이버\s*예약\s*리뷰|예약자\s*리뷰|예약리뷰|\bbooking\b/i.test(v);
}

/** 이 오더가 영수증리뷰인가(결정 418) — 서버 `isReceiptKind` 와 같은 표기 규칙(블로그 → Q&A → 예약리뷰 다음에 본다).
   ★ 현금영수증 글(`현금영수증 리뷰` = 상품 리뷰)을 먼저 지우고 본다 · lookbehind 금지(옛 사파리 문법 오류). */
function _woIsReceiptKind(raw) {
  const v = String(raw == null ? '' : raw).trim();
  if (!v || _woIsBlogKind(v) || _woIsQnaKind(v) || _woIsBookingKind(v)) return false;
  return v === 'receipt' || /(?:^|[^가-힣]|네이버)\s*영수증\s*(?:인증\s*)?리뷰|\breceipt\b/i.test(v.replace(/(?:현금|지출\s*증빙\s*용?)\s*영수증|\bcash[\s_-]*receipts?\b/gi, ' '));
}

/** 리뷰타입이 없는 체험단(블로그·Q&A·네이버예약리뷰·영수증리뷰)인가 — 프리필이 리뷰타입을 흘리지 않게. */
function _woHasNoReviewType(raw) { return _woIsBlogKind(raw) || _woIsQnaKind(raw) || _woIsBookingKind(raw) || _woIsReceiptKind(raw); }

/** 표시용 라벨. 빈 값이면 빈 문자열(= `_woKv` 가 줄을 버린다). */
function _woWorkKindLabel(raw) {
  const v = String(raw == null ? '' : raw).trim();
  if (!v) return "";
  return _woIsBlogKind(v) ? WO_KIND_LABELS.blog : _woIsQnaKind(v) ? WO_KIND_LABELS.qna
    : _woIsBookingKind(v) ? WO_KIND_LABELS.booking : _woIsReceiptKind(v) ? WO_KIND_LABELS.receipt : WO_KIND_LABELS.review;
}

// 상품·옵션 요약에서 아래 개별 필드와 중복되는 값 제거:
//  - [합계]/합계 라인(모집인원·총구입비), 구분선
//  - 상품 URL(= 상품확인용URL 필드와 중복) 및 바레 URL
function _woCleanProductOption(raw, productUrl) {
  if (!raw || !String(raw).trim()) return "";
  const pu = (productUrl || "").trim();
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const out = [];
  for (let ln of String(raw).split(/\r?\n/)) {
    const t = ln.trim();
    if (/^\[?\s*합계/.test(t)) continue;            // [합계]/합계 라인 제거
    if (/^소계\s*[:：]/.test(t)) continue;           // 독립 '소계:' 라인 제거(키트 형식)
    if (/^\[\s*상품/.test(t)) continue;              // [상품/옵션/건수] 헤더 제거(상위 라벨과 중복)
    if (/^[─—\-]{3,}$/.test(t)) continue;            // 구분선 제거
    ln = ln.replace(/\(\s*https?:\/\/[^)]*\)/g, "");  // (http URL) 제거
    if (pu) ln = ln.replace(new RegExp("\\(\\s*" + esc(pu) + "\\s*\\)", "g"), ""); // (상품URL) 제거
    ln = ln.replace(/\s*https?:\/\/\S+/g, "");        // 바레 URL 제거
    // 건수(N명/N건)·소계·라인합계 제거 — 옵션명+결제금액만 남김 (모집인원/총구입비는 아래 필드와 중복)
    ln = ln.replace(/\s*\/\s*소계\s*[\d,]+\s*원/g, "")
           .replace(/\s*\/\s*\d[\d,]*\s*[명건]/g, "")
           .replace(/\s*[×x]\s*\d[\d,]*\s*[명건]/g, "")
           .replace(/\s*=\s*[\d,]+\s*원/g, "")
           .replace(/\s*\/\s*$/, "");
    ln = ln.replace(/\(\s*\)/g, "").replace(/[ \t]{2,}/g, " ").replace(/[ \t]+$/, "");
    out.push(ln);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// inflow_guide 등에서 http(s) URL을 순서대로 추출
function _woGuideUrls(raw) {
  const urls = [];
  const re = /https?:\/\/[^\s<]+/g;
  let m;
  while ((m = re.exec(String(raw == null ? "" : raw)))) urls.push(m[0]);
  return urls;
}

function _woNormName(v) { return String(v || "").replace(/\s+/g, "").replace(/[()（）[\]]/g, ""); }

/* ══════════════════════════════════════════════════════════════
   작업오더 상태 표기·전이 + 모집공고 프리필 (공유 단일 출처)

   ★ 관리자 대시보드(index-app.js)와 리뷰웹시스템[3버전](workdesk.html)가 **같은 표·같은
     프리필 조립**을 쓴다. 사본을 두면 한 화면에서만 상태 이름이 바뀌거나
     "관리자에서 만든 공고와 작업보드에서 만든 공고의 프리필이 다르다"로 갈라진다
     (작업오더 상세 렌더러를 이 모듈로 뺀 것과 같은 규율).
   ★ 상태 라벨은 **비개발자가 읽는 말**이다 — 영문 상태값(submitted/reviewing…)을
     화면에 노출하지 않는다. 전이도 서버 ORDER_TRANSITIONS 와 같은 표만 제시한다.
   ══════════════════════════════════════════════════════════════ */
const WO_LABELS = {
  submitted:'접수대기', reviewing:'접수완료', await_chatroom:'채팅방대기',
  published:'공고발행', done:'완료', rejected:'반려', revision:'보완요청',
};
/* 상태 변경 버튼 아래 한 줄 설명 — "이걸 누르면 무슨 일이 일어나는가"를 한국어로.
   ★ 접수(탭 등록)는 [접수하기] 버튼이 한다. 여기서 '접수완료'로 바꾸는 것은 **표시만** 바꾸는 것이라
     그 사실을 문장에 그대로 적는다(수동 전이로 탭이 등록됐다고 착각하면 리뷰어 검색이 안 열린다). */
const WO_STATUS_HINTS = {
  submitted:      'AE가 제출한 상태로 되돌립니다.',
  reviewing:      '접수완료로 표시합니다. (시트·탭 등록은 [접수하기] 버튼이 합니다)',
  await_chatroom: '과거 채팅방대기 오더입니다. 보완·반려 또는 접수완료로 정리합니다.',
  published:      '모집공고가 게시된 상태입니다.',
  done:           '이 작업을 종료 처리합니다. 되돌릴 수 없습니다.',
  rejected:       '반려합니다. 사유를 적으면 AE에게 전달됩니다.',
  revision:       'AE에게 보완을 요청합니다. 사유를 적으면 그대로 전달됩니다.',
};
const WO_COLORS = {
  submitted:['#e8f1fe','#0066cc'], reviewing:['#DBEAFE','#0066cc'],
  await_chatroom:['#FEF3C7','#92400E'], published:['#e8f1fe','#0066cc'],
  done:['#D1FAE5','#065F46'], rejected:['#FEE2E2','#991B1B'], revision:['#FFEDD5','#9A3412'],
};

const WO_TRANSITIONS = {
  submitted:      ['reviewing', 'rejected', 'revision'],
  reviewing:      ['rejected', 'revision'],
  await_chatroom: ['reviewing', 'rejected', 'revision'],
  published:      ['done'],
  done:           [],
  rejected:       ['reviewing'],
  revision:       ['reviewing'],
};

/* ★★ 배송유형 6종 — 서버 `utils/deliveryType.DELIVERY_TYPES` 의 **최소 사본**(회귀가드가 일치를 고정).
   회수·혼합은 인트라넷이 `회수(회수택배사: …)` · `혼합(실배송 20건, 빈박스 80건)` 처럼 **문장**으로
   보내므로 정확일치 맵으로는 못 받는다 → 앞머리 토큰을 기본형으로 접는다(서버와 같은 규칙). */
const WO_DELIVERY_TYPES = ['실배송', '빈박스', '택배발송대행', '직접배송(가구 등)', '회수', '혼합'];
const _WO_DELIVERY_RULES = [
  { base: '택배발송대행', re: /^택배\s*발송\s*대행$/ },
  { base: '직접배송(가구 등)', re: /^직접\s*배송$/ },
  { base: '실배송',       re: /^실\s*배송$/ },
  { base: '빈박스',       re: /^빈\s*(?:택배|박스)$/ },   // 옛 표기 `빈택배` 도 읽어서 접는다
  { base: '회수',         re: /^회수\s*건?$/ },           // 옛 표기 `회수건`
  { base: '혼합',         re: /^(?:혼합|믹스|mix(?:ed)?)$/i },
];
/** 배송유형 문자열 → 기본형. 판정 불가면 '' (추측하지 않는다 — 틀린 값보다 빈 값). */
function _woDeliveryBase(v) {
  var s = String(v == null ? '' : v).trim();
  var cut = s.indexOf('(');
  var head = (cut >= 0 ? s.slice(0, cut) : s).trim();
  if (!head) return '';
  for (var i = 0; i < _WO_DELIVERY_RULES.length; i++)
    if (_WO_DELIVERY_RULES[i].re.test(head)) return _WO_DELIVERY_RULES[i].base;
  return '';
}

/* ★ 구매채널 = 상품 URL의 **호스트**로 판정한다.
   쿼리스트링까지 보면 `coupang.com/...?src=naver_ad` 같은 광고 링크를 네이버로 오판한다.
   채널은 현금영수증 발행방법 이미지·리뷰어 안내를 가르는 값이라 오판 비용이 크다.
   판정되지 않으면 빈 값 = 관리자가 직접 선택(틀린 값보다 빈 값). */
const WO_CHANNEL_HOSTS = [
  { re: /(^|\.)coupang\.com$|coupangcdn\.com$/i, val: '쿠팡' },
  { re: /(^|\.)naver\.com$|(^|\.)naver\.me$/i,   val: '네이버' },
  { re: /(^|\.)oliveyoung\.co\.kr$/i,            val: '올리브영' },
  /* ★ 카카오는 `makers.kakao.com` 만 잡는다 — `kakao.com` 전체를 잡으면
     톡스토어·선물하기 등 진행 방식이 다른 서비스까지 '카카오메이커스'로 오판한다. */
  { re: /(^|\.)makers\.kakao\.com$/i,            val: '카카오메이커스' },
];
function _woChannelFromUrl(url) {
  const u = String(url || '').trim();
  if (!u) return '';
  let host = '';
  try { host = new URL(/^https?:\/\//i.test(u) ? u : 'https://' + u).hostname; } catch (_) { return ''; }
  const hit = WO_CHANNEL_HOSTS.find(h => h.re.test(host));
  return hit ? hit.val : '';
}
/** 작업오더에서 채널 추정 — 상품 URL 우선, 없으면 유입가이드의 첫 링크 */
function _woChannel(o) {
  return String(o && o.purchase_channel || '').trim()
      || _woChannelFromUrl(o.product_url)
      || _woChannelFromUrl((typeof _woGuideUrls === "function" ? _woGuideUrls(o.inflow_guide)[0] : "") || "");
}

/** 작업오더가 명시한 진행상품 모드. 옛 오더는 빈 값으로 두고 기존 추론 규칙을 따른다.
 *  ★★ 134 — 복합 작업은 상품마다 모드가 다르다(상품A=옵션 있음 / 상품B=옵션 없음).
 *    그래서 **첫 상품만** 보던 종전 판정을 전 상품으로 넓힌다 — 하나라도 'opt' 면 표는 옵션 모드로 연다
 *    (상품 단위 줄은 행마다 `unitKind:'product'` 로 구분되므로 표 모드와 충돌하지 않는다).
 *  ★ 전부 'none' 이라고 **명시**했으면 그것도 신호다 — 'none' 을 돌려줘 옵션 칸 없는 표로 연다.
 *  ★ 명시가 하나도 없으면(구버전 오더) 빈 값 = 종전 추론 규칙(동작 불변).
 *
 *  ★★★ 상품이 둘 이상이면 전부 'none' 이어도 **'opt'** 다 (2026-08-24 실사고 · 사용자 확정)
 *    137 모델에서 선택 단위는 "리뷰어가 고르는 한 줄"이고 `unit_kind='product'` 인 상품은
 *    **그 상품 자체가 선택지 하나**다. 상품이 3개면 선택지도 3개이므로 표는 옵션 모드로 열어야 한다.
 *    'none' 으로 열면 발행 폼이 그 3줄을 옵션 원장에 **한 줄도 저장하지 않아**
 *    (`readOptRows` 가 `_prodMode() !== "opt"` 에서 조기 return) 상품별 유입가이드가 통째로
 *    사라지고, 리뷰어에게는 공고 공통 안내만 보인다(실측: 프리필엔 사진 3장이 그대로 실려 오는데
 *    저장 payload 의 options 가 `[]`).
 *    ★ 상품 1개 + 옵션 없음도, 그 상품에 전용 유입가이드가 있으면 'opt' 다.
 *      단일 선택지라 해도 가이드를 입력·저장할 원장이 필요하다. 이때 행은 여전히
 *      `unitKind:'product'` 이므로 옵션명이나 작업표 옵션 칸으로 오인하지 않는다.
 *      가이드가 없는 단일상품만 종전대로 'none'으로 둔다.
 *    ★ 옵션 칸이 화면에 뜨는 것은 표기일 뿐이고, 상품 단위 줄은 옵션명 칸을 비운 채
 *      `unitKind:'product'` 로 저장된다(`opt_key` = 상품명, 시트 옵션 칸에는 쓰지 않는다). */
function _woProductMode(o) {
  try {
    const products = JSON.parse(o.product_options_json || "[]");
    if (!Array.isArray(products) || !products.length) return "";
    const modes = products.map(p => String((p && p.product_mode) || ""));
    if (modes.some(m => m === "opt")) return "opt";
    if (modes.some(m => m === "none")) {
      if (products.length > 1) return "opt";
      // 단일상품 가이드도 상품별 가이드 편집·저장 영역의 대상이다.
      // `_woOptionRows`가 product 단위 행으로 만들고, opt 모드만 그 행을 campaign_options에 저장한다.
      const guide = _woUnitGuide(_woProductUnitSrc(products[0]));
      return (guide.html || guide.images.length) ? "opt" : "none";
    }
    return "";
  } catch (_) {
    return "";
  }
}

/** 선택지 전용 유입가이드 첨부 상한 — 모집공고 모달·서버 정화와 같은 값(넘겨 보내면 저장 때 잘린다). */
const _WO_UNIT_GUIDE_IMG_MAX = 4;

/**
 * ★★ 134 — 선택지(옵션 · 옵션 없는 상품) 하나에 실린 **유입가이드**를 모집공고 저장 형태로 정규화한다.
 *
 * 인트라넷은 평문 `guide` + 첨부 주소 `guide_images` 를 보낸다(product_options_json 안).
 * ★ 평문 → HTML 변환은 **공통 유입가이드와 같은 방식**(`_woPlainGuideToHtml`)을 쓴다 —
 *   사본을 두면 "공통 가이드는 사진이 뜨는데 선택지 가이드는 주소 글자만" 으로 갈린다.
 * ★ 첨부는 **우리 프록시 주소(https)만** 인정한다 — 임의 호스트가 리뷰어 화면의 `<img src>` 로
 *   그대로 나가는 경로를 만들지 않는다(서버가 최종 정화하지만 여기서도 좁힌다).
 * @returns {{html:string, images:string[]}}  값이 없으면 {html:'', images:[]} = 공통 가이드로 접힘
 */
/**
 * 옵션 없는 상품(= 그 상품 자체가 선택지 하나)의 유입가이드 원본을 고른다.
 * ★★ 인트라넷 계약(PRD §04-1)은 상품 가이드를 **상품 최상위**(`product.guide`)에 싣는다.
 *   `prod.base` 는 {pay,count,daily} 라 항상 존재하므로 `prod.base || prod` 로 읽으면
 *   **상품 단위 가이드가 통째로 유실**된다(테섭 실측: 선택지 3개 중 2개만 가이드가 붙었다).
 *   옛 초안이 base 에 실어 보낸 경우도 있어 그때만 base 를 본다.
 */
function _woProductUnitSrc(prod) {
  const p = prod || {};
  const base = p.base;
  if (base && typeof base === "object" && (base.guide || base.inflow_guide || base.guide_images)) return base;
  return p;
}

function _woUnitGuide(src) {
  const s = src || {};
  // ★ 계약(PRD §04-1)은 `guide: { text, images }` 객체다. 문자열로 온 경우(옛 초안·수기 편집)도
  //   그대로 글로 읽는다 — `String({})` 이 "[object Object]" 로 새는 것만은 막는다.
  const g = s.guide;
  const gObj = (g && typeof g === "object" && !Array.isArray(g)) ? g : null;
  const raw = String((gObj ? gObj.text : g) ?? s.inflow_guide ?? s.inflowGuide ?? "");
  let html = "";
  if (raw.trim()) {
    html = /<[a-z][^>]*>/i.test(raw)
      ? raw
      // ★ 첨부가 섞인 평문은 공통 유입가이드와 **같은 함수**로 변환한다(사진이 <img> 로 살아난다).
      //   그 함수는 **사진이 하나도 없으면 빈 문자열**을 돌려주므로(설계상 이미지 승격 전용),
      //   글자만 있는 가이드는 여기서 escape 해 보존한다 — 안 그러면 안내문이 통째로 사라진다.
      : ((typeof _woPlainGuideToHtml === "function" ? _woPlainGuideToHtml(raw) : "")
        || raw.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
             .replace(/"/g, "&quot;").replace(/\n/g, "<br>"));
  }
  const list = (gObj && gObj.images) ?? s.guide_images ?? s.guideImages ?? s.inflow_guide_images ?? [];
  const images = [];
  (Array.isArray(list) ? list : []).forEach(u => {
    const v = String(u || "").trim();
    if (!/^https:\/\/\S*\/api\/order\/guide-image\/[-\w]{20,}$/.test(v)) return;
    if (images.indexOf(v) < 0 && images.length < _WO_UNIT_GUIDE_IMG_MAX) images.push(v);
  });
  return { html, images };
}

/** 작업오더 product_options_json → 캠페인 옵션표 행 [{optKey,payAmount,recruitTotal,dailyLimit}].
 *  옵션 2개 이상일 때만 반환(단일=옵션 없는 상품). 정원·하루건수는 오더에 없어 0(관리자 입력). */
function _woOptionRows(o) {
  let arr = null;
  try { const p = JSON.parse(o.product_options_json || "[]"); if (Array.isArray(p) && p.length) arr = p; } catch (_) {}
  if (!arr) return [];
  /** 작업오더 옵션에 실린 혼합 리뷰 수량을 모집공고 옵션행 형식으로 안전하게 보존한다. */
  const optionReviewTypeMix = option => {
    let raw = option && (option.review_type_mix ?? option.reviewTypeMix);
    if (typeof raw === "string") {
      try { raw = JSON.parse(raw); } catch (_) { raw = []; }
    }
    if (!Array.isArray(raw)) return [];
    const allowed = { photo: true, text: true, confirm: true, star: true };
    const seen = new Set();
    return raw.reduce((mix, entry) => {
      const type = String(entry && entry.type || "").trim();
      const quantity = Math.max(0, Math.floor(Number(entry && entry.quantity) || 0));
      if (!allowed[type] || !quantity || seen.has(type)) return mix;
      seen.add(type);
      mix.push({ type, quantity });
      return mix;
    }, []);
  };
  // 옵션 없는 상품도 리뷰어가 고르는 선택지 하나다. 인트라넷의 상품별 혼합 조합은
  // base.review_type_mix 에 실리므로, 옵션 행과 같은 정화 규칙으로 모집공고 행에 보존한다.
  const productReviewTypeMix = prod => optionReviewTypeMix(prod && (prod.base || prod));
  const clean = s => String(s || "").replace(/\|/g, "").trim();
  const rows = [];
  for (const prod of arr) {
    const name = clean(prod.name);
    const opts = Array.isArray(prod.options) ? prod.options : [];
    // ★ 134 — 상품마다 자기 메인 URL 을 갖는다(복합 작업은 상품이 둘 이상이라
    //   공고 공통 랜딩 하나로는 "그 선택지의 상품 페이지"가 되지 않는다).
    const prodUrl = clean(prod.url || prod.product_url || "");
    // ★ 결정 333 — 상품별 유입방식('guide'|'link'). 상품마다 다를 때만 실린다 · 비면 '' = 공고 전체 값을 따른다(종전 동작).
    const prodInflow = (prod.inflow_type === "guide" || prod.inflow_type === "link") ? prod.inflow_type : "";
    const basePay = Number(prod.base && prod.base.pay) || 0;
    // ★ 인트라넷은 일건수를 `daily` 로 보낸다(reviewOrderOptionsPayload) — 그 키를 안 읽으면
  //   오더가 정한 하루 진행 인원이 항상 0 으로 떨어져 발행 자동점검이 계속 빨간 상태가 된다.
  const baseDaily = Math.max(0, Number(prod.base && (prod.base.daily_limit ?? prod.base.dailyLimit ?? prod.base.daily)) || 0);
    if (opts.length) {
      for (const op of opts) {
        const lab = clean(op.label);
        // "옵션 없음"류는 옵션명이 아니라 '옵션이 없다'는 서술 — 옵션 없는 상품 행으로 떨군다.
        const isNone = !lab || /^(옵션\s*없음|없음|단일(상품)?|해당\s*없음)$/.test(lab);
        // ★ 134 — 옵션에 붙은 유입가이드는 그 옵션이 곧 선택지이므로 그대로 따라간다.
        //   "옵션 없음"류로 떨어진 줄은 그 상품 자체가 선택지라 상품(base) 가이드를 쓴다.
        const ug = _woUnitGuide(isNone ? _woProductUnitSrc(prod) : op);
        rows.push({
          productName: name,
          // 옵션 없음으로 접힌 줄은 **상품 단위**(그 상품 자체가 선택지 하나)
          unitKind: isNone ? "product" : "option",
          inflowGuideHtml: ug.html,
          inflowGuideImages: ug.images,
          // ★ 옵션명에 상품명을 붙이지 않는다 — opt_key 는 시트 옵션열에 그대로 기입되므로
          //   상품명이 섞이면 리뷰형태(텍스트/포토리뷰) 칸이 상품명으로 덮이는 사고가 난다.
          optKey: isNone ? "" : lab,
          // 옵션 링크가 비면 그 상품의 메인 URL 로 접는다(공고 공통 랜딩으로 떨어지면 남의 상품이 열린다)
          optionUrl: clean(op.url || op.option_url || "") || prodUrl,
          // ★ 결정 277 — 그 줄이 속한 상품의 메인 주소(공고 창 상품 카드의 "상품 메인 URL" · 옵션 주소와 따로 저장)
          productUrl: prodUrl,
          payAmount: Number(op.pay) || basePay,
          // 옵션별 정원·일건수까지 오더 입력값을 그대로 모집공고 표에 적용한다.
          recruitTotal: Math.max(0, Number(op.count) || 0),
          dailyLimit: Math.max(0, Number(op.daily_limit ?? op.dailyLimit ?? op.daily) || 0),
          // "옵션 없음"은 옵션 행이 아니라 상품 자체 선택지다. 이 형태도 인트라넷이
          // base.review_type_mix 에 보낸 상품별 조합을 써야 발행 검증에서 재입력이 생기지 않는다.
          reviewTypeMix: isNone ? productReviewTypeMix(prod) : optionReviewTypeMix(op),
          inflowType: prodInflow,
        });
      }
    } else if (name) {
      // ★ 옵션이 없는 상품 — 상품명을 옵션명으로 승격시키지 않는다(상품명 칸으로만 간다).
      //   ★★ 134: 그 상품 자체가 리뷰어의 선택지 하나다(unitKind='product') — 자기 링크·가이드를 갖는다.
      const ug = _woUnitGuide(_woProductUnitSrc(prod));
      rows.push({
        productName: name, optKey: "", unitKind: "product",
        payAmount: basePay, optionUrl: prodUrl, productUrl: prodUrl,
        // ★ 옵션 줄이 `op.count` 를 그대로 쓰듯, 옵션 없는 상품도 오더가 정한 인원(base.count)을 따른다.
        //   0 으로 두면 그 선택지만 "무제한"이 되어 복합 작업의 정원 합계가 통째로 무너진다(테섭 실측).
        recruitTotal: Math.max(0, Number(prod.base && prod.base.count) || 0), dailyLimit: baseDaily,
        inflowGuideHtml: ug.html, inflowGuideImages: ug.images,
        reviewTypeMix: productReviewTypeMix(prod),
        inflowType: prodInflow,
      });
    }
  }
  // 서로 다른 상품에 같은 옵션명이 있을 때만 상품명을 붙여 구분(옵션명은 공고 안에서 유일해야 한다).
  const dup = new Map();
  rows.forEach(r => { if (r.optKey) dup.set(r.optKey, (dup.get(r.optKey) || 0) + 1); });
  rows.forEach(r => {
    if (r.optKey && dup.get(r.optKey) > 1 && r.productName) r.optKey = clean(r.productName + " " + r.optKey);
  });
  // 새 인트라넷 오더는 product_mode=opt 로 1개 옵션도 명시한다. 옛 오더는 종전처럼
  // 옵션이 2개 이상일 때만 옵션 작업으로 추론한다.
  //  → 종전대로 빈 배열을 돌려 텍스트 분해 경로(parseProductLinesToRows)로 넘긴다(동작 불변).
  // 이 함수는 작업오더 화면·단독 회귀 테스트에서도 실행된다. 별도 보조함수에 의존하지 않고
  // 같은 JSON에서 명시 모드를 읽어, 기존 오더의 2개 이상 추론 규칙과 함께 유지한다.
  // ★★ 134 — 상품마다 모드가 다를 수 있으므로 **어느 상품이든** 명시가 있으면 그 구조를 그대로 믿는다.
  //   (첫 상품만 보던 종전 판정은 "상품A=옵션 있음 / 상품B=옵션 없음" 복합 작업에서
  //    상품B 만 있는 순서로 오면 구조를 통째로 버렸다.)
  const explicitMode = arr.some(p => p && String(p.product_mode || ""));
  return explicitMode || rows.filter(r => r.optKey).length >= 2 ? rows : [];
}

// 평문 유입가이드 → 리뷰어 노출용 HTML: 첨부 이미지 URL(guide-image 프록시·Drive)을 실제 <img>로,
// 일반 URL은 <a>로. 이미지가 하나도 없으면 ""(기존 평문 경로 유지 — 동작 불변).
// "[유입가이드 첨부 이미지]" 헤더·"N. 파일명 (…저장됨)" 메타 라인은 _woCleanGuide로 제거.
// 서버 sanitize(allowedTags img/a…)와 campaign.html의 .wd-body img 스타일에 맞춘 무스타일 태그만 생성.
function _woPlainGuideToHtml(raw) {
  const cleaned = (typeof _woCleanGuide === "function") ? _woCleanGuide(raw) : String(raw || "");
  if (!cleaned.trim()) return "";
  const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const parts = cleaned.split(/(https?:\/\/[^\s<]+)/g);
  let html = "", hasImg = false;
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1) {
      const url = parts[i];
      const isProxy = /\/api\/order\/guide-image\/[-\w]{20,}/.test(url);
      const id = (typeof _driveId === "function") ? _driveId(url) : "";
      if (isProxy) { html += `<img src="${esc(url)}" alt="유입가이드 이미지">`; hasImg = true; }
      else if (id) { html += `<img src="https://drive.google.com/thumbnail?id=${id}&sz=w1600" alt="유입가이드 이미지">`; hasImg = true; }
      else html += `<a href="${esc(url)}">${esc(url)}</a>`;
    } else {
      html += esc(parts[i]).replace(/\n/g, "<br>");
    }
  }
  return hasImg ? html : "";
}

// review_guide의 [유입가이드 첨부 이미지] 등에 섞여온 첨부 이미지(guide-image 프록시·Drive)만 <img> HTML로.
// existingHtml에 이미 있는 URL은 스킵(중복 방지). 텍스트는 무시 — 이미지만 유입가이드로 승격.
function _woReviewImgHtml(raw, existingHtml) {
  const urls = (typeof _woGuideUrls === "function") ? _woGuideUrls(raw) : [];
  const seen = String(existingHtml || "");
  let out = ""; const used = {};
  for (const u of urls) {
    let src = "", tok = "";
    const pm = String(u).match(/\/api\/order\/guide-image\/([-\w]{20,})/);
    // 호스트는 신뢰 베이스(API_BASE_URL)로 재구성 — 매칭 URL의 임의 호스트를 그대로 쓰지 않음(Drive 분기와 동일)
    if (pm) { tok = pm[1]; src = (typeof API_BASE_URL !== "undefined" ? API_BASE_URL : "") + "/api/order/guide-image/" + tok; }
    else { const id = (typeof _driveId === "function") ? _driveId(u) : null; if (id) { src = "https://drive.google.com/thumbnail?id=" + id + "&sz=w1600"; tok = id; } }
    if (!src || !tok) continue;
    // 파일ID 토큰 기준 중복 제거(교차 오리진 프록시 URL 이중노출 방지)
    if (used[tok] || seen.indexOf(tok) >= 0) continue;
    used[tok] = 1;
    const esc = String(src).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    out += `<img src="${esc}" alt="유입가이드 이미지">`;
  }
  return out;
}

// guide_images(090 · 칸=칸 매핑 2단계) — 첨부 이미지 URL 배열. DB 는 JSON 문자열, 화면 전달은 배열일 수
// 있어 양쪽 다 받는다. 파싱 실패·비배열은 [](= 종전 텍스트 블록 승격 경로 폴백, 가산적).
function _woGuideImages(o, section) {
  try {
    const v = o && o.guide_images;
    if (!v) return [];
    const parsed = Array.isArray(v) || (v && typeof v === "object") ? v : JSON.parse(String(v));
    const arr = Array.isArray(parsed) ? (section && section !== "inflow" ? [] : parsed) : (parsed && parsed[section || "inflow"]);
    return Array.isArray(arr) ? arr.filter(u => typeof u === "string" && u.trim()) : [];
  } catch (_) { return []; }
}

// 발행 프리필용 유입가이드 HTML: inflow_guide 본문(이미지 포함) + 구조 첨부(guide_images, 090)
// + review_guide에 섞여온 첨부 이미지 승격. 셋 다 **파일ID 토큰 기준 중복 제거**라 인트라넷이
// 텍스트 블록과 배열을 함께 보내는 과도기에도 같은 이미지가 두 번 그려지지 않는다.
// 이미지가 하나도 없고 평문 유입가이드면 "" 반환(호출부가 wd_inflow_text 평문 경로 사용 = 기존 동작).
function _woBuildInflowHtml(o) {
  if (o.inflow_type === "link") return "";
  let base = "";
  if (o.inflow_guide) {
    base = /<[a-z][^>]*>/i.test(o.inflow_guide) ? o.inflow_guide
         : (typeof _woPlainGuideToHtml === "function" ? _woPlainGuideToHtml(o.inflow_guide) : "");
  }
  const structImgs = _woReviewImgHtml(_woGuideImages(o, "inflow").join("\n"), base);
  const imgs = structImgs + _woReviewImgHtml(o.review_guide, base + structImgs);
  if (!imgs) return base;   // 승격할 이미지 없음 → base 그대로(빈 문자열이면 평문 경로)
  // 이미지는 있는데 base가 비면(평문 inflow_guide·이미지 없음) 그 텍스트를 escape해 함께 보존
  if (!base && o.inflow_guide && !/<[a-z][^>]*>/i.test(o.inflow_guide)) {
    const cleaned = (typeof _woCleanGuide === "function") ? _woCleanGuide(o.inflow_guide) : String(o.inflow_guide || "");
    if (cleaned) base = cleaned.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "<br>");
  }
  return base + imgs;
}

/* 리뷰가이드 프리필용 메타 줄 스트립(4칸 정리 개선 ② — docs/design-campaign-field-cleanup.html):
   구조 필드가 이미 담당하는 값(유입 라벨·첨부 이미지 메타·상품번호·옵션:결제금액)이
   리뷰가이드 텍스트에 남아 리뷰어 화면에 이중 표기되던 것을 걷어낸다.
   ★ 줄 단위 · 패턴이 확실한 것만 지운다 — 본문 문장을 지우는 오탐이, 메타를 놓치는 것보다 나쁘다.
     (문장 속 '결제금액'·'상품번호를 확인' 같은 서술은 콜론·라벨 형식이 아니라 안 걸린다) */
function _woStripReviewMeta(raw) {
  if (!raw || !String(raw).trim()) return "";
  return String(raw).split(/\r?\n/)
    .filter(ln => !/^\s*\[(유입방식|유입가이드|링크유입)\]/.test(ln))                          // 유입 라벨 줄(전문 폴백 케이스)
    .filter(ln => !/^\s*\[[^\]]*첨부\s*이미지\]\s*$/.test(ln))                                 // [유입가이드 첨부 이미지]
    .filter(ln => !/^\s*\d+\.\s.*\((?:[^)]*(?:저장됨|업로드))[^)]*\)\s*$/.test(ln))            // 1. 파일명.png (29KB, Drive 저장됨)
    .filter(ln => !/^\s*https?:\/\/\S*(?:guide-image\/|drive\.google\.com)\S*\s*$/i.test(ln))  // 첨부 저장 주소 단독 줄
    .filter(ln => !/^\s*(?:쿠팡\s*)?상품번호\s*[:：]/.test(ln))                                // 쿠팡상품번호: …
    .filter(ln => !/^\s*▶\s*옵션\s*[:：]\s*결제금액\s*◀/.test(ln))                            // ▶옵션:결제금액◀…
    .join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// 작업오더의 첫 상품명·결제금액 → 공고 상품정보 기본값 (자동수집 실패해도 폼에 기본 표시)
function _woFirstProductInfo(o) {
  // 1) 구조화 JSON 우선
  try {
    const p = JSON.parse(o.product_options_json || "[]");
    if (Array.isArray(p) && p.length) {
      const prod = p[0] || {};
      const name = (prod.name || "").trim();
      const opts = Array.isArray(prod.options) ? prod.options : [];
      const pay = opts.length ? (Number(opts[0] && opts[0].pay) || 0) : (Number(prod.base && prod.base.pay) || 0);
      if (name || pay) return { name, price: pay ? pay.toLocaleString("ko-KR") + "원" : "" };
    }
  } catch (_) {}
  // 2) product_option 텍스트 폴백: "1. 상품명" 줄 + 첫 "결제금액 N원"
  const cleaned = (typeof _woCleanProductOption === "function")
    ? (_woCleanProductOption(o.product_option, o.product_url) || "")
    : String(o.product_option || "");
  const nm = cleaned.match(/^\s*\d+\.\s*(.+)$/m);
  const name = (nm ? nm[1] : (cleaned.split(/\r?\n/).map(s => s.trim()).find(s => s && !/^[-•]/.test(s)) || "")).trim();
  const pm = cleaned.match(/결제금액\s*([\d,]+)\s*원/);
  return { name, price: pm ? pm[1] + "원" : "" };
}

/* ★ 접수 가능 상태 = 서버 order.routes 의 ACCEPT_ELIGIBLE 과 같은 표.
   여기 없는 상태 = **이미 접수된 것**(접수 시 reviewing 으로 넘어간다) →
   화면은 [접수하기] 대신 [✓ 접수완료]를 비활성으로 보여 눌러도 아무 일 없는 버튼을 없앤다. */
const WO_ACCEPT_ELIGIBLE = ['submitted', 'revision', 'rejected'];
function _woAcceptable(o) { return WO_ACCEPT_ELIGIBLE.indexOf(String((o && o.status) || 'submitted')) >= 0; }
function _woAccepted(o) { return !_woAcceptable(o); }

/* ★★ 이 오더를 접수하면 **구글시트 없이 시스템 작업표로 등록되는가**(표시용 판정).
   ★★ 서버 `sheetlessAccept.resolveAcceptMode` 가 **항상 무시트**를 돌려주므로(v3_sheetless_only)
   여기도 항상 true 다. 종전엔 `work_sheet_url` 유무로 판정해, URL 이 실려 온(또는
   과거 잔재가 남은) 오더에서 화면이 **서버와 반대로** 말했다 — 접수 확인창은 "그 시트 탭이
   등록된다", 작업표 미리보기는 "아래 구성은 미적용"이라고 안내해 담당자가 조정을 포기했다
   (2026-08-19 신고). 판정은 여기 한 곳이므로 소비처 3곳(접수 확인창·버튼 툴팁·미리보기
   안내문)이 함께 정정된다.
   ★ 화면은 이 값을 **서버로 보내지 않는다**(표시 전용) — 최종 판정은 여전히 서버가 한다. */
function _woAcceptSheetless(o) {
  return true;
}


/* ══════════════════════════════════════════════════════════════
   작업오더 → 모집공고 발행폼 프리필 조립 (단일 출처)
   ★ 어떤 칸이 자동으로 차는지는 문서 `frontend/docs/작업오더-모집공고_자동반영_와이어프레임.html`
     와 회귀가드(tests/woCampaignMapDoc.test.js)가 함께 고정한다.
   ══════════════════════════════════════════════════════════════ */
/** 동시진행은 상품 하나 안의 설정이다. 선택지 두 줄로 나누거나 합계만 남기지 않는다. */
function _woDualChannelProduct(o) {
  let products;
  try { products = JSON.parse(o && o.product_options_json || "[]"); } catch (_) { return undefined; }
  if (!Array.isArray(products)) return undefined;
  const hasChannels = products.some(p => p && typeof p === "object" && Object.prototype.hasOwnProperty.call(p, "channels"));
  if (!hasChannels) return undefined;
  if (products.length !== 1) throw new Error("동시진행은 상품 하나만 지원합니다.");
  return products[0];
}

/** ★ 결정 517(블로그 3단계 D-1) — 블로그 공고의 구매시간 기본값.
 *  인트라넷 오더 작성 창은 **모든 종류**에 구매시간 `13:00 ~ 18:00` 을 기본으로 채워 보낸다. 블로그는 구매 날짜를 승인 때 정하므로
 *  (결정 509) 그 시간창이 공고에 그대로 실리면 신청이 하루 5시간만 열린다(409 daily_done · 「오늘 마감」).
 *  → 블로그 + (시간 비어 있음 | 인트라넷 기본값 그대로) = 「자유시간대」. 직원이 오더에 일부러 적은 다른 시간은 그대로(존중) ·
 *  공고 모달의 [시간 지정]으로 직원이 직접 고를 수도 있다. 블로그가 아닌 종류는 종전 그대로(`o.purchase_time || ""`). */
function _woPrefillPurchaseTime(o) {
  const raw = String(o.purchase_time == null ? "" : o.purchase_time);
  if (_woIsBlogKind(o.work_kind) && (!raw.trim() || raw.replace(/\s+/g, "") === "13:00~18:00")) return "자유시간대";
  return o.purchase_time || "";
}

function _woCampaignPrefill(o) {
  o = o || {};
  const _pi = (typeof _woFirstProductInfo === "function") ? _woFirstProductInfo(o) : { name: "", price: "" };
  const dualProduct = _woDualChannelProduct(o);
  // 유입가이드 HTML(본문 + review_guide에 섞여온 첨부 이미지 승격) — 아래 wd_inflow_html/text 분기에 공용
  const _wdInflowHtml = (typeof _woBuildInflowHtml === "function") ? _woBuildInflowHtml(o) : "";
  const prefill = {
    // ★ 공고 제목 = 상품명 우선(리뷰어 노출용 — 업체명·건수·배송유형 미노출), 없으면 오더 제목 폴백. 관리자 자유 수정 가능.
    title:         _pi.name || o.title || "",
    time_range:    _woPrefillPurchaseTime(o),   // ★ 결정 517 — 블로그 기본값은 자유시간대(다른 종류 불변)
    review_fee:    Number(o.review_fee ?? o.reviewFee ?? 0) || 0,
    max_slots:     o.recruit_count || 0,
    chat_url:      o.chat_room_url || "",
    delivery_type: _woDeliveryBase(o.delivery_type),
    // ★ 135: 회수·혼합 부속정보는 **기본형과 함께** 넘긴다 — 발행 폼이 그 값을 채우고
    //   사람이 확인한 뒤 저장하면 공고 원장에도 남는다(작업표 부속 열 보장의 재료).
    delivery_type_mix: o.delivery_type_mix || null,
    // ★ 240: 혼합 배송 실배송·빈박스 유형별 리뷰비 — 발행 폼 「유형별 리뷰비」 칸이 이 값으로 채워진다(사람이 확인 후 저장).
    delivery_review_fee_mix: o.delivery_review_fee_mix || null,
    recall_courier: o.recall_courier || "",
    recall_product: o.recall_product || "",
    // ★ 087: 리뷰타입 — 인트라넷 발주 폼의 값이 그대로 온다(`포토` · `구매확정` ·
    //   `혼합(포토 10건, 텍스트 20건, …)`). 표준 key 변환은 발행 폼이 하고 저장 시 서버가 다시 정규화한다.
    //   ★ 여기서 미리 변환하지 않는 이유 = 이 모듈은 상세 표시도 겸해 **원문**을 그대로 보여줘야 한다.
    //   ★ 099: 블로그체험단에는 리뷰타입이 없다(별도 축) — 프리필하지 않는다. Q&A체험단도 같다.
    //     여기서 값을 흘리면 발행 폼이 블로그 공고에 리뷰타입을 저장해 캡처 검수가 개입한다.
    review_type:   _woHasNoReviewType(o.work_kind) ? "" : (o.review_type || ""),
    review_type_mix: _woHasNoReviewType(o.work_kind) ? [] : (o.review_type_mix || []),
    // ★ 099: 체험단 종류 — 발행 폼이 그대로 저장한다(빈 값 = 리뷰 = 기존 동작).
    work_kind:     String(o.work_kind || "").trim(),
    product_url:   o.product_url || "",
    // 모집공고 썸네일(163) — 리뷰오더에서 고른 사진(우리 프록시 URL). 비면 종전처럼 상품정보 자동수집이 채운다.
    thumbnail_url: o.thumbnail_url || "",
    // ★ 상품정보 기본값 = 작업오더 입력 상품명·결제금액 (자동수집 성공 시 그 값으로 덮어씀)
    product_name:  _pi.name || "",
    price:         _pi.price || "",
    // ★ 유의사항(notes)은 프리필하지 않는다(4칸 정리 개선 ① — docs/design-campaign-field-cleanup.html 원인 1).
    //   공고 카드에 **참여 전 모두에게 공개**되는 칸인데 종전엔 "유입방식: ○○" + review_guide 원문 전체를
    //   붙여 넣어 상품번호·옵션:결제금액·내부 섹션 라벨까지 노출됐다(실측: 장수돌침대 공고).
    //   유입방식은 inflowType(구조 필드)이 이미 담당 — 공개용 안내는 관리자가 직접 쓴다.
    notes:         "",
    // ★ 086: 이체은행은 **값을 강제하지 않고 [자동]으로 둔다** — 서버가 이 오더의 물건비
    //   수취방식에서 파생하므로, 값을 박아두면 나중에 오더가 정정돼도 안 따라간다.
    //   여기서는 화면 안내 문구에 판정 근거만 보여준다.
    goods_cost_type: o.goods_cost_type || "",
    // ★ M3: 참여형 자동 프리필 — 작업오더 세부내용을 발행 폼 스냅샷으로 복사
    participation:  true,
    // ★ 062: 작업오더 시작일 → 발행폼 시작일 프리필(시작일 전 게시 시 "오픈 예정" 카운트다운)
    start_date:     (o.start_date || "").slice(0, 10),
    // 주말 제외는 작업오더가 원본이다. 모집공고에는 동일한 값을 보여 주되, 실제 주말 신청 차단은 서버가 강제한다.
    skip_weekends:  o.skip_weekends === true,
    // 결정 260·287: 필수 배송메세지(예: 00)는 오더·공고 양방향 공유 칸 — 발행 때 오더 값을 그대로 가져온다(빈 값 = 확인 안 함).
    required_delivery_memo: String(o.required_delivery_memo || "").replace(/\s+/g, " ").trim().slice(0, 30),
    // 구매캡처 결제금액 규칙(2026-12-07): 배송비 조건·금액·사전 협의 쿠폰 — 오더 값이 그대로 공고 칸이 된다(모르는 값 = 미설정 · 금액은 유료일 때만).
    shipping_fee_type: (o.shipping_fee_type === "free" || o.shipping_fee_type === "paid") ? o.shipping_fee_type : "",
    shipping_fee: o.shipping_fee_type === "paid" && /^\d{1,9}$/.test(String(o.shipping_fee == null ? "" : o.shipping_fee).replace(/[,\s원]/g, "")) ? String(o.shipping_fee).replace(/[,\s원]/g, "") : "",
    agreed_coupon: (o.agreed_coupon === "none" || o.agreed_coupon === "has") ? o.agreed_coupon : "",
    daily_limit:    o.daily_count || (String(o.daily_count_text || "").match(/\d+/) || [])[0] || "",  // 인트라넷 text형("일 10건") 폴백
    recruit_total:  o.recruit_count || 0,
    purchase_time:  _woPrefillPurchaseTime(o),
    // The intake value must reach the new-campaign inflow selector unchanged.
    // Older orders without a value retain the historical link-inflow default.
    inflowType:     o.inflow_type === "guide" ? "guide" : "link",
    wd_product:     (typeof _woProductLines === "function" ? (_woProductLines(o) || "") : "") || (o.product_option || ""),
    // ★ 리뷰 #2: inflow_guide는 HTML(에디터)·평문(인트라넷/레거시) 두 형태 실존 —
    //   태그가 실제로 있을 때만 raw HTML 경로(이미지 보존), 평문은 escape 경로(개행·'<옵션>' 안전)
    //   ★ 평문이라도 첨부 이미지 URL(guide-image/Drive)이 있으면 <img>로 변환해 raw 경로로 —
    //     + review_guide의 [유입가이드 첨부 이미지]에 섞여온 이미지도 유입가이드로 승격(_woBuildInflowHtml)
    wd_inflow_html: _wdInflowHtml,
    wd_inflow_text: o.inflow_type === "link"
      ? "링크유입 — 아래 [상품 페이지 열기] 버튼으로 진입해 구매를 진행하세요."
      : ((!_wdInflowHtml && o.inflow_guide && !/<[a-z][^>]*>/i.test(o.inflow_guide)) ? o.inflow_guide : ""),
    // ★ 리뷰가이드는 [리뷰등록 가이드] 섹션만 스냅샷 + 메타 줄 스트립(4칸 정리 개선 ②) —
    //   [라벨]이 하나도 없어 전문 폴백될 때도 첨부 파일명·저장 URL·상품번호·▶옵션:결제금액◀ 줄은
    //   걷어낸다(구조 필드가 이미 보여주는 값 — 리뷰어 화면 이중 표기의 원인 2·4).
    // 본문 textarea에는 글만 넣는다. 첨부 이미지는 아래 배열로 분리해 발행폼의
    // 사진 스트립에서 렌더한다. 여기서 <img>를 이어 붙이면 textarea에 태그가
    // 문자로 보이고, 저장 시 리뷰어 작업내용까지 태그 문자열로 남는다.
    wd_review:      _woStripReviewMeta(typeof _woPickSections === "function"
                      ? _woPickSections(o.review_guide, ["리뷰등록 가이드", "리뷰가이드", "리뷰 가이드"])
                      : (o.review_guide || "")),
    wd_review_images: _woGuideImages(o, "review"),
    wd_notes:       o.special_notes || "",
    wd_notes_images: _woGuideImages(o, "notes"),
    // ★ 상품 페이지 열기 버튼용 랜딩 — 링크유입일 때만(비링크는 product_url 폴백 제거 = 유입가이드형에 버튼 안 뜸)
    // ★ 결정 481 — 네이버예약리뷰·영수증리뷰는 링크유입이어도 비운다: 예약·플레이스 주소는 참여 뒤 매장 카드(bookingSlot/receiptSeat.place)
    //   한 곳에서만 준다(결정 409·434 — 공고 칸에 주소를 남기는 새 길을 만들지 않는다).
    landing_url:    (o.inflow_type === "link" && !_woIsBookingKind(o.work_kind) && !_woIsReceiptKind(o.work_kind))
                      ? (((typeof _woGuideUrls === "function" ? _woGuideUrls(o.inflow_guide)[0] : "") || "") || o.product_url || "")
                      : "",
    // 🧩 상품 옵션 프리필: 새 인트라넷의 명시 모드를 우선하고, 옛 오더는 기존 추론을 유지한다.
    options:        (typeof _woOptionRows === "function") ? _woOptionRows(o) : [],
    ...(dualProduct === undefined ? {} : { dualChannelProduct: dualProduct }),
    productMode:    (typeof _woProductMode === "function") ? _woProductMode(o) : "",
    // ★ 065: 구매채널 = 상품 URL 호스트 판정 / 담당자 = 작업담당 매핑(랜덤이면 빈 값=직접결정)
    channel:        _woChannel(o),
    manager:        _woManagerNick(o.work_manager),
    // ★ 접수 시 확정된 연결 탭 — work_sheet_url 은 제출 필수라 접수된 오더는 항상 값이 있다.
    //   탭이 리네임됐을 수 있으므로 gid 도 함께 넘겨 프론트가 gid 우선으로 재매칭한다.
    linked_sheet_id: o.linked_tab_sheet_id || "",
    linked_tab_name: o.linked_tab_name || "",
    linked_tab_gid:  o.linked_tab_gid || "",
    // ★ 미접수 오더 폴백 — 접수 전이라 linked_tab_*가 비어도 URL의 시트ID·gid로 찾아본다
    //   (같은 탭이 앞선 오더로 이미 등록돼 있으면 여기서 잡힌다)
    work_sheet_url:  o.work_sheet_url || "",
    // ★ 결정 409: 네이버예약리뷰 — 서버가 계약 단일 출처(bookingSpecFromWorkOrder)로 정규화해 붙인 예약 정보(booking_spec)를
    //   **그대로** 넘긴다(여기서 다시 해석하지 않는다). 발행 폼은 보기 전용 안내 카드로만 쓴다. 없으면 키 없음.
    ...((_woIsBookingKind(o.work_kind) && o.booking_spec && typeof o.booking_spec === "object") ? { booking: o.booking_spec } : {}),
    // ★ 결정 434: 영수증리뷰 — 서버가 계약 단일 출처(receiptSpecForScreen · 영수증 파일 번호 없음)로 붙인 매장 정보(receipt_spec)를 그대로
    ...((_woIsReceiptKind(o.work_kind) && o.receipt_spec && typeof o.receipt_spec === "object") ? { receipt: o.receipt_spec } : {}),
  };
  return prefill;
}

/* ══════════════════════════════════════════════════════════════
   작업오더 관리자 수정 모달 — 관리자 대시보드·리뷰웹시스템[3버전] 공용 한 벌.
   (시안: frontend/docs/작업오더_관리자수정_와이어프레임.html · 2026-08-05 확정)

   · 호스트가 opts.save(fields) 로 자기 API 경로를 주입한다(admin=orderAdminEdit /
     workdesk=/api/trackb/work-orders/edit) — 모달 사본을 두면 두 화면이 갈라진다.
   · 바뀐 필드만 전송(PATCH). 빈 값은 "변경 없음"(서버도 같은 규칙).
   · 편집 불가 3종(상태·계약건·작업시트탭URL)은 읽기 전용 표시만.
   · ★ 오더 값은 외부(인트라넷·AE) 문자열 — 전부 .value / textContent 로만 주입한다
     (innerHTML 보간 금지, M1 실측 XSS 규율). */
function woAdminEditModal(order, opts) {
  var o = order || {}, save = (opts || {}).save, onSaved = (opts || {}).onSaved;
  var old = document.getElementById("woAdminEditModal");
  if (old) old.remove();

  var initial = {};   // field → 초기값(문자열) — 저장 시 diff 의 기준
  var readers = {};   // field → 현재 화면 값을 읽는 함수

  function mk(tag, css, parent) {
    var n = document.createElement(tag);
    if (css) n.style.cssText = css;
    if (parent) parent.appendChild(n);
    return n;
  }
  function card(parent, title) {
    var c = mk("section", "border:1px solid #DCE5EF;border-radius:10px;margin-bottom:12px;overflow:hidden;background:#fff", parent);
    c.className = "wo-runtime-modal__section";
    var h = mk("div", "font-size:12px;font-weight:800;color:#26364E;background:#F7F9FC;padding:8px 12px;border-bottom:1px solid #E4EBF3", c);
    h.textContent = title;
    return mk("div", "display:block", c);
  }
  function label(parent, text) {
    var w = mk("label", "display:grid;grid-template-columns:154px minmax(0,1fr);align-items:stretch;min-height:40px;border-top:1px solid #E8EDF3;font-size:12px", parent);
    w.className = "wo-runtime-modal__row";
    var l = mk("span", "display:flex;align-items:center;padding:7px 10px;background:#F8FAFC;color:#526077;font-size:11px;font-weight:800", w);
    l.textContent = text;
    return w;
  }
  function field(parent, f, text, opts2) {
    opts2 = opts2 || {};
    var w = label(parent, text);
    var cur = o[f] == null ? "" : String(o[f]);
    if (f === "start_date") cur = cur.slice(0, 10);
    var inp;
    if (opts2.area) {
      inp = mk("textarea", "width:calc(100% - 16px);margin:5px 8px;border:1px solid #D6E0ED;border-radius:6px;padding:7px 9px;font-size:12px;min-height:62px;font-family:inherit;box-sizing:border-box", w);
    } else {
      inp = mk("input", "width:calc(100% - 16px);height:29px;margin:5px 8px;border:1px solid #D6E0ED;border-radius:6px;padding:0 9px;font-size:12px;box-sizing:border-box", w);
      inp.type = opts2.type || "text";
    }
    inp.value = cur;   // ★ 보간 금지 — 프로퍼티 대입만
    initial[f] = cur;
    readers[f] = function () { return inp.value; };
    if (opts2.hint) {
      var h = mk("div", "grid-column:2;font-size:10.5px;color:" + (opts2.warn ? "#A76013" : "#8491A4") + ";padding:0 8px 6px", w);
      h.textContent = opts2.hint;
    }
    return inp;
  }
  function pills(parent, f, text, values, opts2) {
    opts2 = opts2 || {};
    var w = label(parent, text);
    var cur = o[f] == null ? "" : String(o[f]);
    if (f === "work_manager") {
      var managerNick = _woManagerNick(cur);
      var canonical = values.find(function (v) { return managerNick && _woManagerNick(v.v) === managerNick; });
      if (canonical) cur = canonical.v;
      else if (_woManagerUndecided(cur)) cur = "랜덤";
    }
    if (f === "courier_proxy") cur = (o[f] === true || o[f] === "true") ? "true" : "false";
    var list = values.slice();
    // 현재 값이 목록 밖(레거시 표기)이면 지우지 않고 알약으로 함께 보여준다
    if (cur && !list.some(function (v) { return v.v === cur; })) list.push({ v: cur, l: cur });
    var row = mk("div", "display:flex;align-items:center;gap:5px;flex-wrap:wrap;padding:5px 8px", w);
    row.className = "wo-runtime-modal__choice";
    var sel = cur;
    var btns = [];
    list.forEach(function (it) {
      var b = mk("button", "", row);
      b.type = "button";
      b.textContent = it.l;
      b.addEventListener("click", function () { sel = it.v; paint(); });
      btns.push({ b: b, v: it.v });
    });
    function paint() {
      btns.forEach(function (x) {
        x.b.style.cssText = "font-size:11px;font-weight:700;min-height:27px;padding:4px 9px;border-radius:6px;cursor:pointer;transition:background .16s cubic-bezier(.22,1,.36,1),border-color .16s cubic-bezier(.22,1,.36,1),color .16s cubic-bezier(.22,1,.36,1);border:1px solid " +
          (x.v === sel ? "#B7CEF7;background:#EEF4FF;color:#0066cc" : "#D6E0ED;background:#fff;color:#5D6B81");
      });
    }
    paint();
    initial[f] = cur;
    readers[f] = function () { return sel; };
    if (opts2.hint) {
      var h = mk("div", "grid-column:2;font-size:10.5px;color:#8491A4;padding:0 8px 6px", w);
      h.textContent = opts2.hint;
    }
  }
  function roField(parent, text, value, full) {
    var w = label(parent, text);
    var v = mk("div", "margin:5px 8px;padding:6px 9px;border:1px solid #E1E8F0;border-radius:6px;font-size:12px;background:#F7F9FC;color:#78869A;word-break:break-all", w);
    v.textContent = value || "—";
  }

  var ov = mk("div", "position:fixed;inset:0;z-index:99998;background:rgba(23,34,55,.42);display:flex;align-items:center;justify-content:center;padding:18px");
  ov.id = "woAdminEditModal";
  var box = mk("div", "background:#fff;border-radius:14px;max-width:900px;width:100%;max-height:90vh;display:flex;flex-direction:column;box-shadow:0 18px 50px rgba(12,24,45,.24);overflow:hidden", ov);
  box.className = "wo-runtime-modal";

  var head = mk("div", "display:flex;justify-content:space-between;align-items:center;gap:10px;padding:13px 18px;border-bottom:1px solid #E5E7EB;background:#F9FAFB", box);
  var ht = mk("b", "font-size:14.5px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap", head);
  ht.textContent = "✏ 작업오더 관리자 수정 — " + (o.title || "");
  var xBtn = mk("button", "border:0;background:none;font-size:20px;color:#9CA3AF;cursor:pointer;flex:none", head);
  xBtn.type = "button"; xBtn.textContent = "✕";
  xBtn.addEventListener("click", function () { ov.remove(); });

  var body = mk("div", "padding:14px 18px;overflow-y:auto;background:#FBFCFE", box);

  /* ★★ 이 화면이 무엇인지 먼저 말한다 — 여기 값의 22칸 중 19칸이 모집공고와 겹치는데,
     **역할이 다르다**: 이 화면 = 발주서 원문(인트라넷 "보낸 오더" 카드가 실시간 조회) ·
     모집공고 = 리뷰어에게 보이는 값과 참여 정원. 안 밝히면 "여기서 고쳤는데 리뷰어 화면이
     그대로"라는 오해가 난다. 반대로 접수 전에는 **작업표 계획(열·행 수·날짜 분배)이 오직 이
     원장에서 나오므로** 여기가 유일한 창구다. */
  var linkedCamp = !!(o.linked_campaign_id && String(o.linked_campaign_id).trim());
  var banner = mk("div", "font-size:12px;line-height:1.6;border-radius:9px;padding:9px 12px;margin-bottom:12px;border:1px solid "
    + (linkedCamp ? "#BFDBFE;background:#EFF6FF;color:#1E3A8A" : "#BBF7D0;background:#F0FDF4;color:#14532D"), body);
  banner.innerHTML = linkedCamp
    ? "여기는 <b>발주서 원문</b>입니다 — 인트라넷 <b>보낸 오더</b> 카드가 이 값을 그대로 보여줍니다.<br>"
      + "이 오더에는 <b>모집공고가 연결돼 있어</b> 리뷰어 화면에 보이는 값과 참여 정원은 <b>공고</b>가 정합니다"
      + "(공고 총인원·일건수가 0일 때만 아래 값이 정원으로 쓰입니다).<br>"
      + "<b>여기서만 정하는 것</b> — 담당AE · 물건비(이체은행 자동분류) · 배송·택배대행(작업표 열 구성) · 작업표 계획."
    : "여기는 <b>발주서 원문</b>입니다 — 아직 모집공고가 없어 <b>이 값이 곧 작업표 계획(열·행 수·날짜 분배)과 정원의 기준</b>입니다.<br>"
      + "접수 전에 총 모집건수 · 일일 진행건수 · 시작일 · 옵션 · 리뷰타입을 여기서 맞춰 두세요.";

  /* 공고가 이기는 칸에는 그 사실을 한 줄로 덧붙인다(조용한 no-op 오해 방지). */
  function ch(base, what) {
    if (!linkedCamp) return base || "";
    var add = "리뷰어 화면·정원에는 연결된 모집공고의 " + what + " 값이 우선합니다.";
    return base ? (base + " " + add) : add;
  }

  var c1 = card(body, "📌 기본 정보");
  field(c1, "title", "작업명 *", { full: true, hint: "⚠ 접수된 오더의 작업명을 바꿔도 이미 등록된 시트 탭 이름은 바뀌지 않습니다.", warn: true });
  field(c1, "start_date", "시작일", { type: "date" });
  field(c1, "purchase_time", "구매시간대");
  field(c1, "manager_name", "담당AE");
  var canAssignManager = !!(opts && opts.canAssignManager);
  if (!o.source_review_order_id || (o.manager_edit_capable === true && canAssignManager)) {
    pills(c1, "work_manager", "작업담당", [
      { v: "박세희", l: "만두" }, { v: "박은비", l: "망고" }, { v: "기타", l: "기타" }, { v: "랜덤", l: "미지정" },
    ]);
  } else {
    roField(c1, "작업담당", _woManagerNick(o.work_manager) || "미지정");
  }

  var c2 = card(body, "📦 진행 조건");
  field(c2, "recruit_count", "총 모집건수", { type: "number", hint: ch("", "총인원") });
  field(c2, "daily_count", "일일 진행건수", { type: "number", hint: ch("", "일 모집인원") });
  pills(c2, "delivery_type", "배송유형", WO_DELIVERY_TYPES.map(function (v) { return { v: v, l: v }; }));
  pills(c2, "review_type", "리뷰타입", [
    { v: "포토", l: "포토" }, { v: "텍스트", l: "텍스트" }, { v: "구매확정", l: "구매확정" },
    { v: "별점", l: "별점" }, { v: "혼합", l: "혼합" },
  ], { hint: ch("", "리뷰타입") });
  pills(c2, "goods_cost_type", "물건비", [{ v: "현금", l: "현금" }, { v: "계산서", l: "계산서" }],
    { hint: "입금관리의 은행 자동분류(하나/케이뱅크)가 이 값을 따라갑니다." });

  var c3 = card(body, "🛍 상품 · 유입");
  field(c3, "product_url", "상품확인용 URL", { full: true });
  field(c3, "product_option", "상품 · 옵션 · 결제금액", { full: true, area: true });
  field(c3, "pay_amount", "결제금액(원)", { type: "number" });
  field(c3, "review_fee", "리뷰비(원)", { type: "number", hint: ch("모집공고 생성 시 같은 금액으로 자동 표시됩니다.", "리뷰비(구간표 포함)") });
  pills(c3, "inflow_type", "유입방식", [{ v: "guide", l: "가이드유입" }, { v: "link", l: "링크유입" }]);
  field(c3, "inflow_keyword", "유입 키워드", { full: true });
  field(c3, "inflow_guide", "유입가이드", { full: true, area: true, hint: "⚠ 내용을 수정하지 않으면 원본(첨부 이미지 포함)이 그대로 보존됩니다.", warn: true });

  var c4 = card(body, "📝 가이드 · 특이사항");
  field(c4, "review_guide", "리뷰등록 가이드", { full: true, area: true });
  field(c4, "special_notes", "특이사항", { full: true, area: true });

  var c5 = card(body, "🔒 수정할 수 없는 항목");
  var stLabel = (typeof WO_LABELS === "object" && WO_LABELS[o.status]) ? WO_LABELS[o.status] : (o.status || "");
  roField(c5, "상태", stLabel + " — 상태는 [상태 변경] 버튼이 담당");
  roField(c5, "계약건", o.contract_number || o.sales_id ? String(o.contract_number || o.sales_id) + " — 인트라넷 발주에서 확정" : "(없음)");
  roField(c5, "작업시트탭URL", (o.work_sheet_url || "(없음)") + " — 접수·작업표 생성이 관리", true);

  var foot = mk("div", "display:flex;justify-content:space-between;align-items:center;gap:10px;padding:12px 18px;border-top:1px solid #E5E7EB;background:#F9FAFB;flex-wrap:wrap", box);
  var note = mk("span", "font-size:11.5px;color:#15803D;font-weight:600", foot);
  note.textContent = "✅ 저장하면 인트라넷 \"보낸 오더\" 카드에도 자동 반영됩니다 (수정 알림 메모 전송)";
  var btnRow = mk("span", "display:flex;gap:8px", foot);
  var cancelBtn = mk("button", "font-size:12.5px;font-weight:700;padding:8px 16px;border-radius:8px;border:1.5px solid #D1D5DB;background:#fff;color:#374151;cursor:pointer", btnRow);
  cancelBtn.type = "button"; cancelBtn.textContent = "취소";
  cancelBtn.addEventListener("click", function () { ov.remove(); });
  var saveBtn = mk("button", "font-size:12.5px;font-weight:700;padding:8px 18px;border-radius:8px;border:1.5px solid #007aff;background:#007aff;color:#fff;cursor:pointer", btnRow);
  saveBtn.type = "button"; saveBtn.textContent = "저장";
  saveBtn.addEventListener("click", function () {
    // 바뀐 필드만 전송 — 빈 값은 "변경 없음"(서버와 같은 규칙이라 안 보내는 게 정직하다)
    var fields = {};
    var n = 0;
    for (var f in readers) {
      if (!Object.prototype.hasOwnProperty.call(readers, f)) continue;
      var v = readers[f]();
      if (v === initial[f]) continue;
      if (String(v).trim() === "") continue;   // 지움이 아니라 변경 없음
      fields[f] = v;
      n++;
    }
    if (!n) { alert("변경된 내용이 없습니다."); return; }
    if (typeof save !== "function") { alert("저장 경로가 연결되지 않았습니다."); return; }
    if (fields.work_manager !== undefined && o.source_review_order_id) {
      fields.manager_capable = 1;
      fields.manager_base_version = Number(o.sync_version);
    }
    saveBtn.disabled = true; saveBtn.textContent = "저장 중…";
    Promise.resolve().then(function () { return save(fields); }).then(function (r) {
      if (r && r.ok) {
        ov.remove();
        if (typeof onSaved === "function") onSaved(r);
      } else {
        saveBtn.disabled = false; saveBtn.textContent = "저장";
        _wodErr(_wodFail("저장 실패", r));
      }
    }).catch(function (e) {
      saveBtn.disabled = false; saveBtn.textContent = "저장";
      _wodErr(_wodFail("저장 실패", e));
    });
  });

  // 결정 462 — 직원 화면의 창 닫기 규칙(바깥·Esc · 직접 입력한 내용이 있으면 묻는다). 규칙이 없는 화면은 종전대로.
  // 버튼으로 고른 값(상태 등)은 칸 이벤트가 없어 — 실제 값 비교로 「바꾼 게 있나」를 알려 준다(PR 1931 리뷰 ①)
  if (typeof _ovCloseRule === "function") _ovCloseRule(ov, function () { ov.remove(); }, { isDirty: function () {
    for (var f in readers) { if (Object.prototype.hasOwnProperty.call(readers, f) && readers[f]() !== initial[f]) return true; }
    return false; } });
  else ov.addEventListener("click", function (e) { if (e.target === ov) ov.remove(); });
  document.body.appendChild(ov);
}

/* ══════════════════════════════════════════════════════════════
   접수 실패(gid 미발견) 탭 교정 팝업 — 관리자 대시보드·리뷰웹시스템[3버전] 공용.

   서버 /admin/accept 가 "gid=… 탭을 찾을 수 없음" 404 에 availableTabs(그 시트의
   실제 탭 목록)를 실어 주면, 사람이 올바른 탭을 골라 body.gid 로 재접수한다.
   ★ 자동 이름매칭 폴백은 두지 않는다 — 고르는 것은 항상 사람("잘못된 탭 연결이
     빈칸보다 나쁨" 규율). 서버는 고른 gid 로 work_sheet_url 까지 교정한다.
   ★ 탭명은 시트에서 온 외부 문자열 — onclick 문자열 보간 금지, DOM 생성 +
     addEventListener 로만 배선한다(M1 실측 XSS 규율). */
function woAcceptTabPicker(resp, onPick) {
  var tabs = (resp && resp.availableTabs) || [];
  var old = document.getElementById("woTabPickModal");
  if (old) old.remove();
  var ov = document.createElement("div");
  ov.id = "woTabPickModal";
  ov.style.cssText = "position:fixed;inset:0;z-index:99998;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;padding:20px";
  var box = document.createElement("div");
  box.style.cssText = "background:#fff;border-radius:12px;max-width:480px;width:100%;max-height:82vh;display:flex;flex-direction:column;box-shadow:0 16px 48px rgba(0,0,0,.3);overflow:hidden";
  var head = document.createElement("div");
  head.style.cssText = "padding:16px 18px 12px;border-bottom:1px solid #E5E7EB";
  var h = document.createElement("div");
  h.textContent = "⚠ 시트에 없는 탭 주소(gid=" + String(resp && resp.urlGid || "?") + ")";
  h.style.cssText = "font-size:15px;font-weight:700;color:#B91C1C;margin-bottom:6px";
  var p = document.createElement("div");
  p.textContent = "작업시트탭URL의 gid가 이 시트에 없습니다(탭을 지웠다 다시 만들면 gid가 바뀝니다). 아래에서 올바른 탭을 고르면 URL을 교정해 접수합니다.";
  p.style.cssText = "font-size:12.5px;color:#6B7280;line-height:1.5";
  head.appendChild(h); head.appendChild(p);
  var list = document.createElement("div");
  list.style.cssText = "overflow-y:auto;padding:10px 14px;display:flex;flex-direction:column;gap:6px";
  tabs.forEach(function (t) {
    var b = document.createElement("button");
    b.type = "button";
    b.textContent = (t.title || "(이름 없음)") + (t.hidden ? "  (숨김 탭)" : "");
    b.title = "gid=" + String(t.gid || "");
    b.style.cssText = "text-align:left;padding:10px 12px;border:1.5px solid #D1D5DB;border-radius:8px;background:#F9FAFB;font-size:13.5px;cursor:pointer";
    b.addEventListener("mouseenter", function () { b.style.background = "#EEF2FF"; b.style.borderColor = "#80bdff"; });
    b.addEventListener("mouseleave", function () { b.style.background = "#F9FAFB"; b.style.borderColor = "#D1D5DB"; });
    b.addEventListener("click", function () {
      if (!confirm('"' + (t.title || "") + '" 탭으로 접수할까요?\n\n작업오더의 시트탭URL도 이 탭 주소로 교정됩니다.')) return;
      ov.remove();
      if (typeof onPick === "function") onPick(String(t.gid || ""), t);
    });
    list.appendChild(b);
  });
  if (!tabs.length) {
    var empty = document.createElement("div");
    empty.textContent = "이 시트에서 탭 목록을 가져오지 못했습니다. 시트에서 올바른 탭 주소를 복사해 작업시트탭URL을 수정해주세요.";
    empty.style.cssText = "font-size:13px;color:#6B7280;padding:14px";
    list.appendChild(empty);
  }
  var foot = document.createElement("div");
  foot.style.cssText = "padding:10px 14px;border-top:1px solid #E5E7EB;text-align:right";
  var cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = "취소";
  cancel.style.cssText = "padding:8px 16px;border:1.5px solid #D1D5DB;border-radius:8px;background:#fff;font-size:13px;cursor:pointer";
  cancel.addEventListener("click", function () { ov.remove(); });
  foot.appendChild(cancel);
  box.appendChild(head); box.appendChild(list); box.appendChild(foot);
  ov.appendChild(box);
  // 결정 462 — 직원 화면의 창 닫기 규칙(바깥·Esc · 직접 입력한 내용이 있으면 묻는다). 규칙이 없는 화면은 종전대로.
  if (typeof _ovCloseRule === "function") _ovCloseRule(ov, function () { ov.remove(); });
  else ov.addEventListener("click", function (e) { if (e.target === ov) ov.remove(); });
  document.body.appendChild(ov);
}


/* ══════════════════════════════════════════════════════════════
   접수 실패(동일 이름 광고주) 확인 팝업 — 관리자 대시보드·리뷰웹시스템[3버전] 공용.

   서버 /admin/accept 가 409 에 advertiserNameConflict(인트라넷 광고주 + 이름이 같은
   기존 업체 후보)를 실어 주면, 사람이 "같은 업체입니다"를 확인해 body.linkAdvertiserId
   로 재접수한다. 서버는 그때만 기존 업체에 인트라넷 원본 ID 를 채운다(blank-only).
   ★ 자동 병합은 만들지 않는다 — 이름은 표시값이라 잘못 붙으면 그 업체의 작업 소유·
     정산 계약·광고주 접속 링크가 남에게 열린다. 고르는 것은 항상 사람이다.
   ★ 이미 다른 인트라넷 광고주에 연결된 후보는 **비활성 + 사유**(눌러도 서버가 거부한다).
   ★ 업체명·담당자는 외부 문자열 — onclick 문자열 보간 금지, DOM 생성 + addEventListener. */
/* 후보 업체의 사업자번호 줄 — "없음"과 "다름"은 전혀 다른 신호다.
   ★ 리뷰웹 업체는 업체관리에서 만들면 사업자번호 칸이 애초에 비어 있다(103 이전 개념).
     그걸 "사업자번호 없음"이라고만 적으면 **대조 실패(=다른 회사)** 로 읽혀, 사업자번호로
     확인하려던 판단을 오히려 방해한다(2026-08-19 사용자 지적) → 미등록임을 말하고
     연결하면 원본에서 채워진다는 사실까지 적는다.
   ★ 값이 있는데 원본과 **다르면** 그때는 눈에 띄게 경고한다(다른 회사일 수 있다).
     단 막지는 않는다 — 판단은 사람이 한다.
   ★ 비교는 숫자만(표기 차이 `365-87-02833` ↔ `36587202833` 를 다름으로 오판하지 않게).
   @returns {{text:string, tone:'plain'|'ok'|'warn'|'muted'}} */
function _woAdvBizLine(candidateBiz, sourceBiz) {
  var digits = function (v) { return String(v == null ? "" : v).replace(/[^0-9]/g, ""); };
  var c = String(candidateBiz == null ? "" : candidateBiz).trim();
  var srcRaw = String(sourceBiz == null ? "" : sourceBiz).trim();
  if (!c) {
    return srcRaw
      ? { text: "사업자번호 미등록 · 연결하면 원본에서 채워집니다", tone: "muted" }
      : { text: "사업자번호 미등록", tone: "muted" };
  }
  if (!srcRaw || !digits(srcRaw)) return { text: "사업자 " + c, tone: "plain" };
  if (digits(c) === digits(srcRaw)) return { text: "사업자 " + c + " · 원본과 일치", tone: "ok" };
  return { text: "⚠ 사업자 " + c + " · 원본(" + srcRaw + ")과 다릅니다", tone: "warn" };
}

function woAdvertiserLinkPicker(resp, onLink) {
  var c = (resp && resp.advertiserNameConflict) || {};
  var cands = c.candidates || [];
  var old = document.getElementById("woAdvLinkModal");
  if (old) old.remove();
  var ov = document.createElement("div");
  ov.id = "woAdvLinkModal";
  ov.style.cssText = "position:fixed;inset:0;z-index:99998;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;padding:20px";
  var box = document.createElement("div");
  box.style.cssText = "background:#fff;border-radius:12px;max-width:560px;width:100%;max-height:86vh;display:flex;flex-direction:column;box-shadow:0 16px 48px rgba(0,0,0,.3);overflow:hidden";

  var head = document.createElement("div");
  head.style.cssText = "padding:16px 18px 12px;border-bottom:1px solid #E5E7EB";
  var h = document.createElement("div");
  h.textContent = "⚠ 같은 업체로 보이는 업체가 이미 있습니다";
  h.style.cssText = "font-size:15px;font-weight:700;color:#B91C1C;margin-bottom:6px";
  var p = document.createElement("div");
  p.textContent = "이름이 같거나, 법인 표기(주식회사·(주))만 다르거나, 사업자번호가 같은 업체입니다. 그것만으로는 같은 회사인지 알 수 없어 자동으로 붙이지 않았습니다. 아래 업체가 이 광고주와 같은 회사라면 연결해 접수합니다(연결하면 이후 접수는 자동으로 이어집니다).";
  p.style.cssText = "font-size:12.5px;color:#6B7280;line-height:1.5";
  head.appendChild(h); head.appendChild(p);

  // 인트라넷 원본(비교 기준)
  var src = document.createElement("div");
  src.style.cssText = "margin:12px 14px 0;padding:10px 12px;border:1.5px solid #C7D2FE;background:#EEF2FF;border-radius:8px;font-size:12.5px;line-height:1.6";
  var srcT = document.createElement("div");
  srcT.textContent = "작업오더의 광고주 (인트라넷 원본)";
  srcT.style.cssText = "font-weight:700;color:#0066cc;margin-bottom:2px";
  var srcB = document.createElement("div");
  srcB.textContent = (c.name || "(이름 없음)")
    + (c.businessNumber ? "  ·  사업자 " + c.businessNumber : "")
    + (c.contact ? "  ·  " + c.contact : "");
  src.appendChild(srcT); src.appendChild(srcB);

  var list = document.createElement("div");
  list.style.cssText = "overflow-y:auto;padding:10px 14px;display:flex;flex-direction:column;gap:8px";
  cands.forEach(function (a) {
    var linked = String(a.intranetAdvertiserId || "");
    var row = document.createElement("div");
    row.style.cssText = "border:1.5px solid " + (linked ? "#E5E7EB" : "#D1D5DB") + ";border-radius:8px;padding:10px 12px;background:" + (linked ? "#F9FAFB" : "#fff");
    var t = document.createElement("div");
    t.textContent = (a.name || "(이름 없음)") + (a.status === "ended" ? "  (종료된 거래처)" : "");
    t.style.cssText = "font-size:13.5px;font-weight:700;color:#111827;margin-bottom:3px";
    // 사업자번호는 판단의 핵심 근거라 따로 한 줄(색으로 상태 구분).
    var biz = _woAdvBizLine(a.businessNumber, c.businessNumber);
    var bizEl = document.createElement("div");
    bizEl.textContent = biz.text;
    bizEl.style.cssText = "font-size:12px;line-height:1.5;margin-bottom:2px;color:"
      + (biz.tone === "ok" ? "#047857" : biz.tone === "warn" ? "#B91C1C" : "#6B7280")
      + (biz.tone === "warn" || biz.tone === "ok" ? ";font-weight:700" : "");
    var meta = document.createElement("div");
    var bits = [];
    if (a.contact) bits.push(a.contact);
    if (a.inadPm) bits.push("담당 " + a.inadPm);
    bits.push(a.ownedTabs == null ? "소유 작업 ?" : "소유 작업 " + a.ownedTabs + "건");
    meta.textContent = bits.join("  ·  ");
    meta.style.cssText = "font-size:12px;color:#6B7280;margin-bottom:8px;line-height:1.5";
    row.appendChild(t); row.appendChild(bizEl); row.appendChild(meta);

    var b = document.createElement("button");
    b.type = "button";
    if (linked) {
      b.disabled = true;
      b.textContent = "다른 인트라넷 광고주에 이미 연결됨";
      b.title = "원본 ID=" + linked;
      b.style.cssText = "width:100%;padding:9px 12px;border:1.5px solid #E5E7EB;border-radius:8px;background:#F3F4F6;color:#9CA3AF;font-size:13px;cursor:not-allowed";
    } else {
      b.textContent = "같은 업체입니다 · 연결하고 접수";
      b.style.cssText = "width:100%;padding:9px 12px;border:1.5px solid #007aff;border-radius:8px;background:#007aff;color:#fff;font-size:13px;font-weight:700;cursor:pointer";
      b.addEventListener("click", function () {
        if (!confirm('"' + (a.name || "") + '" 업체를 이 광고주의 원본으로 연결하고 접수할까요?\n\n· 이 업체가 인트라넷 광고주와 같은 회사일 때만 눌러주세요.\n· 연결 후에는 이 광고주의 작업오더가 이 업체로 자동 연결됩니다.')) return;
        ov.remove();
        if (typeof onLink === "function") onLink(String(a.id || ""), a);
      });
    }
    row.appendChild(b);
    list.appendChild(row);
  });
  if (!cands.length) {
    var empty = document.createElement("div");
    empty.textContent = "겹치는 업체 정보를 가져오지 못했습니다. 업체관리에서 비슷한 이름의 업체를 확인해 주세요.";
    empty.style.cssText = "font-size:13px;color:#6B7280;padding:14px";
    list.appendChild(empty);
  }

  var note = document.createElement("div");
  note.textContent = "다른 회사라면 연결하지 마세요. 업무포털 거래처 관리에서 기존 업체 이름을 구분되게 바꾼 뒤(법인 표기만 바꾸는 것으로는 구분되지 않습니다) 다시 접수하면 새 업체로 등록됩니다.";
  note.style.cssText = "margin:0 14px 10px;font-size:12px;color:#92400E;background:#FEF3C7;border-radius:8px;padding:9px 11px;line-height:1.5";

  var foot = document.createElement("div");
  foot.style.cssText = "padding:10px 14px;border-top:1px solid #E5E7EB;text-align:right";
  var cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = "취소";
  cancel.style.cssText = "padding:8px 16px;border:1.5px solid #D1D5DB;border-radius:8px;background:#fff;font-size:13px;cursor:pointer";
  cancel.addEventListener("click", function () { ov.remove(); });
  foot.appendChild(cancel);

  box.appendChild(head); box.appendChild(src); box.appendChild(list); box.appendChild(note); box.appendChild(foot);
  ov.appendChild(box);
  // 결정 462 — 직원 화면의 창 닫기 규칙(바깥·Esc · 직접 입력한 내용이 있으면 묻는다). 규칙이 없는 화면은 종전대로.
  if (typeof _ovCloseRule === "function") _ovCloseRule(ov, function () { ov.remove(); });
  else ov.addEventListener("click", function (e) { if (e.target === ov) ov.remove(); });
  document.body.appendChild(ov);
}

  // 전역 공개 — index-app.js 의 기존 호출부와 onclick/onerror 문자열이 이름 그대로 쓴다.
  //   (모듈 안에서 선언만 하면 admin 화면의 기존 호출이 전부 깨진다)
  var EXPORTS = {
    _woLinkify: _woLinkify, _driveId: _driveId, woImageModal: woImageModal,
    _woImgError: _woImgError, _woImgTag: _woImgTag, _woTextToHtml: _woTextToHtml,
    _woGuideHtml: _woGuideHtml, _woPickSections: _woPickSections, _woLinkHtml: _woLinkHtml,
    _woKv: _woKv, _woSection: _woSection, _woCleanGuide: _woCleanGuide,
    _woProductLines: _woProductLines, _woDetailHtml: _woDetailHtml,
    _woManagerNick: _woManagerNick, _woManagerUndecided: _woManagerUndecided,
    _woManagerLabel: _woManagerLabel,
    // 체험단 종류(099) — 배지·프리필·목록이 같은 판정을 쓴다(사본 금지)
    WO_KIND_LABELS: WO_KIND_LABELS, _woIsBlogKind: _woIsBlogKind, _woIsQnaKind: _woIsQnaKind, _woIsBookingKind: _woIsBookingKind, _woIsReceiptKind: _woIsReceiptKind, _woWorkKindLabel: _woWorkKindLabel,
    _woCleanProductOption: _woCleanProductOption, _woGuideUrls: _woGuideUrls, _woNormName: _woNormName,
    _INFLOW_LABEL: _INFLOW_LABEL, WO_MANAGER_MAP: WO_MANAGER_MAP,
    WO_MANAGER_UNDECIDED: WO_MANAGER_UNDECIDED,
    // ── 상태 표기·전이 + 발행 프리필(관리자 대시보드 ↔ 리뷰웹시스템[3버전] 공용) ──
    WO_LABELS: WO_LABELS, WO_STATUS_HINTS: WO_STATUS_HINTS, WO_COLORS: WO_COLORS,
    WO_TRANSITIONS: WO_TRANSITIONS, WO_ACCEPT_ELIGIBLE: WO_ACCEPT_ELIGIBLE,
    _woAcceptable: _woAcceptable, _woAccepted: _woAccepted,
    _woAcceptSheetless: _woAcceptSheetless,
    WO_DELIVERY_TYPES: WO_DELIVERY_TYPES, _woDeliveryBase: _woDeliveryBase, WO_CHANNEL_HOSTS: WO_CHANNEL_HOSTS,
    _woChannelFromUrl: _woChannelFromUrl, _woChannel: _woChannel,
    _woPlainGuideToHtml: _woPlainGuideToHtml, _woReviewImgHtml: _woReviewImgHtml,
    _woBuildInflowHtml: _woBuildInflowHtml, _woFirstProductInfo: _woFirstProductInfo,
    _woStripReviewMeta: _woStripReviewMeta, _woGuideImages: _woGuideImages,
    _woOptionRows: _woOptionRows, _woProductMode: _woProductMode, _woCampaignPrefill: _woCampaignPrefill,
    _woUnitGuide: _woUnitGuide, _woUnitGuideBlock: _woUnitGuideBlock,
    woAcceptTabPicker: woAcceptTabPicker,
    woAdvertiserLinkPicker: woAdvertiserLinkPicker, _woAdvBizLine: _woAdvBizLine,
    woAdminEditModal: woAdminEditModal,
  };
  for (var k in EXPORTS) if (Object.prototype.hasOwnProperty.call(EXPORTS, k)) window[k] = EXPORTS[k];
  window.WorkOrderDetail = EXPORTS;
})();
