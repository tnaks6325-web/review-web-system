/**
 * campaign-workdetail.js — 리뷰어가 "참여 후" 보는 작업내용 카드의 단일 렌더러.
 *
 * ★ 존재 이유: 관리자 미리보기를 따로 만들면 실제 리뷰어 화면과 어긋난다(모형과 실물의 분리).
 *   그래서 실제 리뷰어 페이지(campaign.html)와 관리자 미리보기(모집공고 모달·공고수정 모달)가
 *   **이 파일 하나**를 공유한다 — 렌더 코드가 같으므로 미리보기 = 실제 화면이 구조적으로 보장된다.
 *
 * 렌더 대상 = 작업내용 4카드: 상품·옵션·결제금액 / 유입가이드(+상품 페이지 열기) / 리뷰 가이드 / 특이사항.
 * 홀드 타이머·구매양식 iframe·참여취소 같은 "흐름" 요소는 호출부(campaign.html)가 유지한다.
 *
 * 색상은 호스트 페이지의 CSS 변수에 의존하지 않고 리터럴로 고정 — admin.html처럼 변수 체계가
 * 다른 페이지에 얹혀도 리뷰어 화면과 같은 모습이 나온다.
 */
(function () {
  'use strict';

  var CSS = ''
    + '.cwd-box{background:#FFFFFF;border:1px solid #E5E7EB;border-radius:14px;padding:14px;margin-bottom:12px;box-shadow:0 2px 12px rgba(0,0,0,.05)}'
    + '.cwd-tt{font-size:.78rem;font-weight:800;color:var(--rv-faint,#9CA3AF);margin-bottom:8px}'
    + '.cwd-body{font-size:.88rem;color:#111827;white-space:pre-wrap;word-break:break-word;line-height:1.65;font-family:\'Noto Sans KR\',sans-serif}'
    + '.cwd-body img{max-width:100%;border-radius:10px;margin:6px 0;display:block}'
    + '.cwd-muted{font-size:.76rem;color:var(--rv-faint,#9CA3AF)}'
    + '.cwd-btn{display:block;width:100%;text-align:center;border:none;cursor:pointer;background:#EEF1F7;color:#4B5563;'
    +   'font-size:.84rem;font-weight:800;border-radius:11px;padding:11px;font-family:inherit;margin-top:10px}'
    + '.cwd-note{font-size:.75rem;font-weight:700;color:var(--rv-link,#1b64da);background:var(--rv-paper,#EFF5FF);border-radius:8px;padding:6px 8px;margin-bottom:8px}'
    + '.cwd-opt{display:flex;align-items:center;gap:10px}'
    + '.cwd-opt .nm{font-size:.9rem;font-weight:800;color:#111827}'
    + '.cwd-opt .sub{font-size:.72rem;color:#4B5563;margin-top:2px}'
    + '.cwd-dual-link{box-sizing:border-box;text-decoration:none}';

  function _injectCss() {
    if (document.getElementById('cwd-style')) return;
    var s = document.createElement('style');
    s.id = 'cwd-style';
    s.textContent = CSS;
    document.head.appendChild(s);
  }

  function escAttr(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function driveId(url) {
    var s = String(url);
    var m = s.match(/\/file\/d\/([-\w]{20,})/) || s.match(/[?&]id=([-\w]{20,})/) || s.match(/\/d\/([-\w]{20,})/);
    return m ? m[1] : null;
  }

  /** 상품 라인 정규화 — 같은 결제금액이 여러 줄에 반복되면 한 줄로 모은다(표시 직전 정규화, 원문 불변)
   *  ★ 결정 289: qty = 리뷰어가 고른 구매수량 단계({purchaseQty, amount} — 서버 신청 기록). 있으면 1개 기준 금액을
   *    지우고 그 단계 금액 한 줄로 말한다 — 위 「구매수량」 칸과 금액이 둘로 갈리면 무엇을 결제할지 모른다(Codex P2 #1692). */
  function fmtProduct(wd, qty) {
    var base = String((wd && wd.productLines) || '').trim();
    if (qty && qty.purchaseQty != null) {
      var lines = base.split(/\n/)
        .map(function (ln) {
          return ln.replace(/\s*[-·/]?\s*결제금액\s*[\d,]+\s*원/g, '').replace(/[\s\-·/]+$/, '').trim();
        })
        .filter(Boolean).join('\n');
      var tail = (qty.amount != null ? '결제금액 ' + Number(qty.amount).toLocaleString() + '원 · ' : '')
        + Number(qty.purchaseQty) + '개 구매';
      return (lines ? lines + '\n' : '') + tail;
    }
    var payAmt = (wd && wd.payAmount) ? Number(wd.payAmount) : 0;
    if (!base && !payAmt) return '(등록된 상품 정보가 없어요)';
    var amtRe = /결제금액\s*([\d,]+)\s*원/g;
    var amounts = {}, count = 0, m;
    while ((m = amtRe.exec(base))) {
      var key = m[1].replace(/,/g, '');
      if (!amounts[key]) { amounts[key] = 1; count++; }
    }
    if (count === 1) {
      var amt = Number(Object.keys(amounts)[0]);
      var stripped = base.split(/\n/)
        .map(function (ln) {
          return ln.replace(/\s*[-·/]?\s*결제금액\s*[\d,]+\s*원/g, '').replace(/[\s\-·/]+$/, '').trim();
        })
        .filter(Boolean).join('\n');
      return (stripped ? stripped + '\n' : '') + '결제금액 ' + amt.toLocaleString() + '원';
    }
    // 금액이 여럿(다옵션) 또는 라인 내 금액 없음 → payAmount만 별도 줄로
    if (payAmt && count === 0) return (base ? base + '\n' : '') + '결제금액 ' + payAmt.toLocaleString() + '원';
    return base || '(등록된 상품 정보가 없어요)';
  }

  /* 인트라넷 옛 [라벨] 묶음의 자동 머리말 — work-order-detail.js _WO_MACHINE_SECTION_LABELS 와 **한 글자도 같아야 한다**
     (리뷰어 화면은 그 파일을 싣지 않아 사본을 둔다 · 가드: guideSectionLabels.test.js · 결정 282). */
  var MACHINE_SECTION_LABELS = ["유입방식", "유입가이드", "유입가이드 첨부 이미지", "링크유입", "리뷰등록 가이드", "리뷰가이드", "리뷰 가이드",
    "특이사항", "배송유형", "물건비", "리뷰유형", "구매 시간대", "일일 진행건수", "합계", "담당AE", "상품/옵션/금액", "상품/옵션/건수",
    "옵션별 건수", "시트참조", "빈박스 택배대행"];

  /** 리뷰가이드: [리뷰등록 가이드] 계열 섹션은 내용만, 자동 머리말 섹션은 버리고, 첫 머리말 앞 글·사람이 쓴 제목(「[키워드 가이드]」 등)은
   *  머리말 줄째 남긴다(결정 282). [라벨] 마커가 없으면 평문 전체 그대로(무변화). */
  function pickReviewOnly(raw) {
    var text = String(raw == null ? '' : raw);
    if (!text.trim()) return '';
    if (!/\[[^\]]+\]/.test(text)) return text.trim();
    var norm = function (s) { return s.replace(/\s/g, ''); };
    var keep = ['리뷰등록가이드', '리뷰가이드'];   // work-order-detail.js _woPickSections 와 동일 규율
    var machine = MACHINE_SECTION_LABELS.map(norm);
    var out = [], take = true, buf = [];   // 첫 머리말 앞 글 = 사람이 쓴 내용(남긴다)
    var flush = function () { var c = buf.join('\n').trim(); if (take && c) out.push(c); buf = []; };
    text.split(/\r?\n/).forEach(function (ln) {
      var mm = ln.match(/^\s*\[([^\]]+)\]\s*(.*)$/);
      if (mm) {
        flush();
        var label = norm(mm[1]);
        if (keep.some(function (k) { return label.indexOf(k) >= 0; })) { take = true; buf = mm[2] ? [mm[2]] : []; }
        else if (machine.indexOf(label) >= 0) { take = false; buf = []; }
        else { take = true; buf = [ln.trim()]; }   // 사람이 쓴 제목 — 머리말 줄째 남긴다
      } else buf.push(ln);
    });
    flush();
    return out.join('\n').trim();
  }

  /**
   * 리뷰가이드 원문에 섞여 온 첨부 이미지(guide-image 프록시·Drive)만 <img>로.
   * 유입 HTML에 이미 있으면 스킵 — 중복 판정은 파일ID 토큰 기준이라 같은 이미지가
   * 호스트만 다른 프록시 URL(pages↔railway)이어도 이중노출되지 않는다.
   */
  function extractGuideImages(raw, existingHtml, apiBase) {
    var base = apiBase != null ? apiBase : (typeof window.API_BASE_URL !== 'undefined' ? window.API_BASE_URL : '');
    var seen = String(existingHtml || '');
    var re = /https?:\/\/[^\s<)"']+/g;
    var m, html = '', used = {};
    while ((m = re.exec(String(raw || '')))) {
      var u = m[0], src = '', tok = '';
      var pm = u.match(/\/api\/order\/guide-image\/([-\w]{20,})/);
      // 호스트는 신뢰 베이스로 재구성 — 매칭 URL의 임의 호스트를 그대로 쓰지 않는다(Drive 분기와 동일)
      if (pm) { tok = pm[1]; src = base + '/api/order/guide-image/' + tok; }
      else { var id = driveId(u); if (id) { src = 'https://drive.google.com/thumbnail?id=' + id + '&sz=w1600'; tok = id; } }
      if (!src || !tok) continue;
      if (used[tok] || seen.indexOf(tok) >= 0) continue;
      used[tok] = 1;
      html += '<img src="' + escAttr(src) + '" alt="유입가이드 이미지">';
    }
    return html;
  }

  /**
   * 첨부 이미지 배열(work_detail.reviewGuideImages / specialNotesImages) → <img> HTML.
   *
   * ★ 유입가이드는 HTML 안에 <img>를 갖지만 리뷰가이드·특이사항은 **평문** 필드라
   *   사진을 배열로 따로 받는다(평문 칸을 HTML로 승격하면 기존 저장분의 '<옵션>' 같은
   *   꺾쇠 글자가 태그로 오인돼 삭제된다 — 서버 sanitizeGuideHtml.js 주석 참조).
   * ★ 호스트는 신뢰 베이스로 재구성 — 배열에 담긴 주소의 임의 호스트를 그대로 쓰지 않는다
   *   (extractGuideImages 와 같은 규율). 우리 프록시 형식이 아니면 그리지 않는다.
   *
   * ★★ `seenHtml` — **이미 그려질 HTML 에 있는 사진은 여기서 다시 그리지 않는다**(2026-08-25 실사고).
   *   선택지 전용 유입가이드는 편집 위젯이 같은 사진을 **안내글 HTML 안의 <img> 와 배열 양쪽에**
   *   저장한다(`_ugCompose` — 가산적이라 어느 한쪽이 정화에 걸려도 유실되지 않는 구조).
   *   그리는 쪽이 접지 않으면 1장을 넣어도 **화면에 2장**이 된다(실측).
   *   ★ 접는 판정은 extractGuideImages 와 **같은 방식**(파일ID 토큰이 그 HTML 에 있는가) —
   *     여기서 규칙을 새로 만들면 두 경로가 서로 다른 사진을 접는다.
   *   ★ **인자를 안 넘기면 종전 동작 100%**(리뷰가이드·특이사항은 평문 필드라 짝이 되는 HTML 이 없다).
   *   ★ 접는 것은 **정확히 그 토큰이 있을 때만** — 애매하면 그린다(사진이 사라지는 쪽이 더 나쁘다).
   * @param {string} [seenHtml] 이미 그려질 HTML(여기에 있는 사진은 건너뛴다)
   * @returns {{html:string, tokens:string[]}} tokens = 중복 판정용 파일ID
   */
  function imageListHtml(list, apiBase, alt, seenHtml) {
    var base = apiBase != null ? apiBase : (typeof window.API_BASE_URL !== 'undefined' ? window.API_BASE_URL : '');
    if (!list || !list.length) return { html: '', tokens: [] };
    var seen = String(seenHtml || '');
    var html = '', tokens = [], used = {};
    for (var i = 0; i < list.length; i++) {
      var m = String(list[i] || '').match(/\/api\/order\/guide-image\/([-\w]{20,})$/);
      if (!m || used[m[1]]) continue;
      used[m[1]] = 1;
      // ★ 토큰은 이미 본 것으로 기록해 둔다(안 그리더라도) — 아래 유입가이드 추출의 중복 판정 재료다
      tokens.push(m[1]);
      if (seen && seen.indexOf(m[1]) >= 0) continue;   // 이미 HTML 에 있는 사진 — 두 번 그리지 않는다
      html += '<img src="' + escAttr(base + '/api/order/guide-image/' + m[1]) + '" alt="' + escAttr(alt || '첨부 이미지') + '">';
    }
    return { html: html, tokens: tokens };
  }

  // 동시진행 전용 방어. 기존 상품/선택지 렌더의 값 해석은 바꾸지 않는다.
  function dualObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
  function dualInteger(v, min, max) {
    var n = typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : v;
    return typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
  }
  function dualHttpUrl(v) {
    if (typeof v !== 'string') return '';
    var s = v.trim();
    if (!/^https?:\/\//i.test(s) || /[\x00-\x1f\x7f]/.test(s)) return '';
    try {
      var u = new URL(s);
      return /^(https?:)$/.test(u.protocol) && u.hostname && !u.username && !u.password ? s : '';
    } catch (_) { return ''; }
  }
  function dualNotice(text) {
    return '<span class="cwd-muted">' + escAttr(text) + ' — 구매 전에 담당자에게 문의해 주세요.</span>';
  }
  function dualGuide(g, apiBase) {
    if (!dualObject(g)) return { html: dualNotice('가이드 확인 필요'), valid: false };
    var textOk = typeof g.text === 'string', imagesOk = Array.isArray(g.images);
    var html = textOk ? escAttr(g.text) : dualNotice('가이드 글 확인 필요');
    var badImage = !imagesOk, used = Object.create(null), imageCount = 0;
    var allowed = Object.create(null), images = [];
    var base = apiBase != null ? apiBase : (typeof window.API_BASE_URL !== 'undefined' ? window.API_BASE_URL : '');
    (imagesOk ? g.images : []).forEach(function (image) {
      var src = dualHttpUrl(image);
      if (!src) { badImage = true; return; }
      // 우리 프록시 토큰은 기존 헬퍼로 신뢰 API 주소에 재구성한다. 임의 호스트를 유지하지 않는다.
      var proxy = src.match(/\/api\/order\/guide-image\/([-\w]{20,})$/);
      var identity = proxy ? 'proxy:' + proxy[1] : src;
      if (Object.prototype.hasOwnProperty.call(allowed, identity)) return;
      var imageHtml;
      if (proxy) {
        if (base !== '' && !dualHttpUrl(base)) { badImage = true; return; }
        imageHtml = imageListHtml([src], base, '유입가이드 이미지').html;
      } else imageHtml = '<img src="' + escAttr(src) + '" alt="유입가이드 이미지" referrerpolicy="no-referrer">';
      allowed[identity] = imageHtml;
      images.push(identity);
      imageCount++;
    });
    // 결정 278: 평문 전체를 HTML로 승격하지 않고, 허용 사진 주소 한 줄만 그 자리에서 치환한다.
    if (textOk) html = g.text.split(/(\r?\n)/).map(function (line, index) {
      if (index % 2) return line; // 줄바꿈은 보존하되 단독 CR은 URL 안의 제어문자로 거부한다.
      var src = dualHttpUrl(line);
      if (!src || src !== line || /[\x00-\x1f\x7f]/.test(line)) return escAttr(line);
      var proxy = src.match(/\/api\/order\/guide-image\/([-\w]{20,})$/);
      var identity = proxy ? 'proxy:' + proxy[1] : src;
      if (!Object.prototype.hasOwnProperty.call(allowed, identity)) return escAttr(line);
      if (used[identity]) return '';
      used[identity] = true;
      return allowed[identity];
    }).join('');
    images.forEach(function (identity) { if (!used[identity]) html += allowed[identity]; });
    if (badImage) html += dualNotice('가이드 사진 확인 필요');
    var hasGuide = (textOk && !!g.text.trim()) || imageCount > 0;
    if (!hasGuide) html += dualNotice('가이드 확인 필요');
    return { html: html, valid: textOk && imagesOk && !badImage && !!hasGuide };
  }

  /** 동시진행은 상품 하나와 두 필수 구매처다. 선택지/대표 주소/공통 유입으로 접지 않는다.
   * 표시 검증일 뿐 모집/신청/구매 제출을 열지 않는다(결정 338). */
  function dualProductHtml(p, o, unsupported) {
    if (unsupported) return '<div class="cwd-box"><div class="cwd-tt">📦 네이버·쿠팡 동시진행</div>'
      + '<div class="cwd-body">' + dualNotice('이 유형의 동시진행 안내는 준비 중입니다') + '</div></div>';
    p = dualObject(p) ? p : {};
    var base = dualObject(p.base) ? p.base : {};
    var channels = dualObject(p.channels) ? p.channels : {};
    var nameOk = typeof p.name === 'string' && !!p.name.replace(/\|/g, '').trim() && p.name.trim().length <= 200;
    var total = dualInteger(base.pay, 0, 100000000), people = dualInteger(base.count, 1, 100000);
    var shapeOk = nameOk && people !== null && p.product_mode === 'none'
      && Array.isArray(p.options) && p.options.length === 0
      && !Object.prototype.hasOwnProperty.call(p, 'qty_tiers')
      && Object.keys(channels).length === 2;
    var entries = ['naver', 'coupang'].map(function (key) {
      var ch = Object.prototype.hasOwnProperty.call(channels, key) && dualObject(channels[key]) ? channels[key] : {};
      var inflow = ch.inflow_type === 'guide' || ch.inflow_type === 'link' ? ch.inflow_type : '';
      return { label: key === 'naver' ? '네이버' : '쿠팡', pay: dualInteger(ch.pay, 0, 100000000),
        inflow: inflow, url: dualHttpUrl(ch.url), guide: inflow === 'guide' ? dualGuide(ch.guide, o.apiBase) : null };
    });
    var sumOk = total !== null && entries.every(function (ch) { return ch.pay !== null; })
      && total === entries[0].pay + entries[1].pay;
    var ready = shapeOk && sumOk && entries.every(function (ch) {
      return ch.inflow && ch.url && (!ch.guide || ch.guide.valid);
    });
    var html = '<div class="cwd-box"><div class="cwd-tt">📦 상품 · 결제금액</div>'
      + '<div class="cwd-note">네이버·쿠팡 동시진행 — 두 구매처 모두 진행해야 해요.'
      // 정책 확정(결정 341 · 2026-11-06): 한쪽 품절·취소 = 진행 중단, 두 곳 받는 사람 일치(서버 dualPurchaseSubmission 이 판정).
      //   [참여 취소] 는 campaign.html 참여 화면의 실제 버튼, 「리뷰 내역 → 1:1 문의」 는 리뷰어 홈의 실제 창구다.
      + '<br>한 곳이라도 품절이면 진행할 수 없어요. 구매하지 말고, 이미 참여했다면 [참여 취소]를 눌러 주세요.'
      + '<br>구매 후 한 곳 주문이 취소되면 진행이 중단되고 리뷰비는 지급되지 않아요 — 리뷰내역 → 1:1문의로 담당자에게 알려 주세요.'
      + '<br>두 곳의 아이디는 달라도 되지만 받는 사람·연락처·배송 주소는 같아야 해요.</div>'
      + '<div class="cwd-body">' + (nameOk ? escAttr(p.name) : dualNotice('상품명 확인 필요')) + '\n'
      + (shapeOk && sumOk ? '합계 결제금액 ' + total.toLocaleString() + '원' : dualNotice('합계 결제금액 확인 필요'))
      + (!shapeOk ? '\n' + dualNotice('동시진행 상품 설정 확인 필요') : '') + '</div></div>';
    entries.forEach(function (ch) {
      html += '<div class="cwd-box"><div class="cwd-tt">🧭 ' + ch.label + ' · 구매처별 안내</div>'
        + '<div class="cwd-body">' + (ch.pay === null ? dualNotice('결제금액 확인 필요') : '결제금액 ' + ch.pay.toLocaleString() + '원')
        + '\n' + (ch.inflow === 'guide' ? '가이드유입\n' + ch.guide.html
          : ch.inflow === 'link' ? '링크유입' : dualNotice('유입방식 확인 필요'))
        + (!ch.url ? '\n' + dualNotice('상품 주소 확인 필요') : '') + '</div>';
      if (ready && ch.inflow === 'link' && o.showLanding !== false) {
        html += '<a class="cwd-btn cwd-dual-link" href="' + escAttr(ch.url) + '" target="_blank" rel="noopener noreferrer">🔗 '
          + ch.label + ' 상품 열기 (새 탭)</a>';
      }
      html += '</div>';
    });
    return html;
  }

  /**
   * 작업내용 카드 HTML.
   * @param {object} d  { workDetail, landingUrl, inflowType, selectedOption }
   * @param {object} o  { showLanding:bool(기본 true), showOption:bool(기본 true), apiBase }
   */
  function cardsHtml(d, o) {
    d = d || {}; o = o || {};
    var wd = d.workDetail || {};
    var dual = Object.prototype.hasOwnProperty.call(wd, 'dualChannelProduct');
    var html = '';
    // Q&A/별도 유형 등 미결 범위는 구매 안내로 확대하지 않는다.
    var dualUnsupported = o.showProduct === false || o.showInflow === false || d.type || d.campaignType || wd.type || wd.campaignType;
    if (dual && o.showProduct === false) html += dualProductHtml(wd.dualChannelProduct, o, true);

    // 내가 참여한 옵션(옵션 등록 캠페인만)
    var so = d.selectedOption;
    if (!dual && o.showOption !== false && so && so.optKey) {
      // ★ 134 — 옵션 없는 상품은 그 상품 자체가 선택지다(키가 곧 상품명) → 라벨을 바꿔 말한다.
      //   옵션 단위는 어느 상품의 옵션인지 함께 적는다(복합 작업은 상품이 둘 이상이라 옵션명만으론 못 가린다).
      var isProdUnit = so.unitKind === 'product';
      var soTitle = isProdUnit ? '✅ 내가 참여한 상품' : '✅ 내가 참여한 옵션';
      var sub = [
        (!isProdUnit && so.productName) ? ('상품 ' + so.productName) : '',
        so.payAmount ? ('결제금액 ' + Number(so.payAmount).toLocaleString() + '원') : '',
      ].filter(Boolean).join(' · ');
      html += '<div class="cwd-box" style="border-color:#3182f6">'
        + '<div class="cwd-tt" style="color:#1b64da">' + soTitle + '</div>'
        + '<div class="cwd-opt"><div><div class="nm">' + escAttr(so.optKey) + '</div>'
        + (sub ? '<div class="sub">' + escAttr(sub) + '</div>' : '') + '</div></div></div>';
    }

    // 상품 · 옵션 · 결제금액 — 💬 321: Q&A 는 구매가 없어 숨긴다(showProduct:false · 상품은 Q&A 카드가 보여 준다)
    if (o.showProduct !== false) {
      if (dual) html += dualProductHtml(wd.dualChannelProduct, o, dualUnsupported);
      else {
      html += '<div class="cwd-box"><div class="cwd-tt">📦 상품 · 옵션 · 결제금액</div>'
        + '<div class="cwd-body">' + escAttr(fmtProduct(wd, d.qty)) + '</div></div>';
      }
    }

    // 🧾 현금영수증 발행 안내 — 연결 탭 진행방식이 '현영'인 공고만(d.cashReceipt는 서버가 판정).
    //   결제 단계를 지나면 발행을 되돌리기 어려우므로 상품 카드 바로 아래(구매 전 시점)에 둔다.
    //   색상은 리터럴 고정(호스트 CSS 변수 미의존) — 다른 카드들과 같은 규율.
    var cr = d.cashReceipt;
    if (cr && cr.required) {
      html += '<div class="cwd-box" style="border-color:#F59E0B;background:#FFFBF2">'
        + '<div class="cwd-tt" style="color:#B45309">🧾 현금영수증 발행 안내 (필수)</div>'
        + '<div class="cwd-body" style="font-size:.82rem">결제 단계에서 <b>지출증빙 현금영수증</b>을 선택하고'
        + (cr.businessNo ? ' 사업자번호 <b>' + escAttr(cr.businessNo) + '</b>를 입력하세요.' : ' 안내된 사업자번호를 입력하세요.')
        + '</div>'
        + (cr.guideImageUrl ? '<img src="' + escAttr(cr.guideImageUrl) + '" alt="현금영수증 발행방법" style="margin-top:8px">' : '')
        + '<div style="font-size:.72rem;color:#B45309;font-weight:700;margin-top:8px">'
        + '⚠ 결제 화면을 지나기 전에 꼭 발행을 신청해 주세요 — 결제가 끝난 뒤에는 적용하기 어려워요.</div>'
        /* ★ D안(사용자 확정 2026-08-05): 발행확정(일련번호 부여)은 배송완료·구매확정 후 0~3일 —
           그래서 발행 내역 캡처는 구매양식 제출의 필수 항목이 아니고, 확정된 뒤에 따로 제출한다. */
        + '<div style="font-size:.72rem;color:#92400E;margin-top:4px">'
        + '📌 발행 내역 캡처는 발행이 확정된 뒤(배송완료·구매확정 후 0~3일) 제출하면 돼요 — 구매양식 제출 때 필수가 아니에요.</div>'
        + '</div>';
    }

    /* 🚚 필수 배송메세지 — 결정 386. 구매양식이 캡처에서 이 글자를 확인해 막으므로(결정 260) 결제 전에 보이게 상품 카드·현금영수증 안내 바로 아래(현영 안내가 상품 바로 뒤 자리를 지킨다 — cashReceiptGuide 가드).
       ★ 제목은 개편 배치(v18)의 접는 카드 표식(📦·🧭·📝·📌)으로 시작하지 않는다 — 접히거나 상품 카드로 오인되면 안 된다.
       ★ 값이 없으면(옛 서버 · 필수 글자 없는 공고) 카드째 없음 = 종전 HTML 그대로. Q&A(showProduct:false)는 구매가 없어 뺀다. */
    var rdm = String(d.requiredDeliveryMemo == null ? '' : d.requiredDeliveryMemo).trim();
    if (rdm && o.showProduct !== false) {
      html += '<div class="cwd-box" style="border:1px solid #FDBA74;background:#FFF7ED;border-radius:12px;padding:12px 14px;margin:10px 0">'
        + '<div class="cwd-tt" style="color:#C2410C">🚚 필수 배송메세지</div>'
        + '<div class="cwd-body" style="display:flex;align-items:center;gap:10px;font-size:1.02rem;font-weight:800;color:#1d1d1f">'
        + '<span class="cwd-memo-text" style="flex:1;min-width:0;word-break:break-all">' + escAttr(rdm) + '</span>'
        + '<button type="button" class="cwd-memo-copy" data-cwd-copy-memo="1" style="flex:none;border:1px solid #FDBA74;background:#fff;color:#C2410C;font:inherit;font-size:.8rem;font-weight:700;border-radius:8px;padding:5px 12px;cursor:pointer">복사</button>'
        + '</div>'
        + '<div style="font-size:clamp(.62rem,3.2vw,.74rem);color:#9A3412;margin-top:6px;line-height:1.5;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">'
        + '구매캡처에 이 배송메세지가 보여야 구매양식이 제출돼요.</div>'
        + '</div>';
    }

    // 리뷰가이드·특이사항 첨부 이미지(그 카드 안에 그린다 — 유입가이드 밑에 나오면
    // 리뷰어가 "구매 경로 안내"로 읽는다). 토큰은 아래 유입가이드 추출의 중복 판정에 넘긴다.
    var revPack = imageListHtml(wd.reviewGuideImages, o.apiBase, '리뷰 가이드 이미지');
    var notePack = imageListHtml(wd.specialNotesImages, o.apiBase, '특이사항 이미지');

    /**
     * 유입가이드 — ★★ 선택지 전용 가이드가 있으면 **그것만** 보여준다(134).
     *
     * 복합 작업(상품A의 옵션1 / 상품A의 옵션2 / 상품B)은 선택지마다 들어가는 길이 달라서
     * 공고 공통 가이드 하나로는 표현되지 않는다. 그래서 그 선택지에 가이드가 붙어 있으면
     * 그 사람에게는 그 가이드가 유일한 안내다.
     * ★ 비어 있으면 종전 공통 가이드로 접힌다 — 옵션은 있는데 가이드는 공통뿐인
     *   기존 공고가 그대로 동작해야 한다(가이드 0개 = 종전 동작 100%).
     * ★ 선택지 사진은 배열(inflowGuideImages)로도 오므로 HTML 뒤에 이어 붙이고,
     *   그 토큰을 아래 중복 판정에 함께 넘겨 같은 사진이 두 번 그려지지 않게 한다.
     */
    if (!dual) {
    var unitGuideHtml = (so && so.inflowGuideHtml) || '';
    // ★ 같은 사진이 안내글 HTML 과 배열 양쪽에 저장되므로(위 imageListHtml 주석) HTML 을 넘겨 접는다
    var unitPack = imageListHtml(so && so.inflowGuideImages, o.apiBase, '유입가이드 이미지', unitGuideHtml);
    var usingUnitGuide = !!(unitGuideHtml || unitPack.html);
    /* ★★ 결정 333 — 상품마다 유입방식이 다를 수 있다(한 공고에 가이드유입 상품 + 링크유입 상품).
       이 선택지에 유입방식이 적혀 있으면 그것이 이 사람의 유입방식이다(비면 공고 전체 값 = 종전 동작 그대로).
       ★ 링크유입 선택지는 공고 공통 가이드로 접지 않는다 — 섞인 공고의 공통 안내는 가이드유입 상품 몫이라,
         접으면 링크 상품 리뷰어가 남의 상품 검색 경로를 따라간다. */
    var unitInflow = (so && (so.inflowType === 'guide' || so.inflowType === 'link')) ? so.inflowType : '';
    var effInflow = unitInflow || d.inflowType || '';
    var guideHtml = usingUnitGuide ? (unitGuideHtml + unitPack.html)
      : (unitInflow === 'link'
        ? ((so && so.optionUrl)
          ? '링크유입 — 아래 버튼으로 상품 페이지에 들어가 구매를 진행하세요.'
          : '링크유입 상품인데 상품 주소가 아직 등록되지 않았어요 — 구매 전에 운영자에게 문의해 주세요.')
        : (wd.inflowGuideHtml || ''));
    // ★ seen 에 두 배열의 토큰을 함께 넘겨 같은 사진이 유입가이드 카드에 이중 노출되지 않게 한다
    //   (레거시 경로: 리뷰가이드 '평문'에 섞여 온 주소는 종전대로 유입가이드 카드에 붙는다 — 무회귀)
    var extraImgs = extractGuideImages(
      wd.reviewGuide || '',
      guideHtml + revPack.tokens.join(' ') + notePack.tokens.join(' '),
      o.apiBase);
    var hasGuide = !!(guideHtml || extraImgs);   // 치환 전에 판정(아래에서 안내문으로 바뀜)
    if (!hasGuide) {
      guideHtml = '<span class="cwd-muted">등록된 유입가이드가 없어요.</span>';
    }
    /**
     * 상품 페이지 열기 = **링크유입일 때만**.
     * ★ 가이드유입 공고에 이 버튼을 주면 리뷰어가 상품 페이지로 바로 들어가 버려,
     *   검색어·경유 경로를 지정한 유입가이드 첨부자료가 통째로 무의미해진다(유입 실패).
     *   그래서 유입방식이 불명일 때는 **유입가이드 내용이 있으면 가이드유입으로 간주**해 버튼을 숨긴다
     *   (작업오더 연결이 없는 수동 공고가 여기 해당 — 종전엔 불명이면 무조건 노출이었다).
     */
    // 과거 공고 중에는 작업오더 연결 정보가 빠져 inflowType이 비어 있지만, 안내문에는
    // "링크유입"이 남아 있다. 명시적으로 링크유입이라고 적힌 경우만 호환 처리한다.
    // ★ 판정 대상은 **지금 화면에 보이는 가이드** — 선택지 전용 가이드가 있는데 공고 공통 문구에
    //   "링크유입"이 남아 있다고 버튼을 열면, 그 선택지의 유입 경로 지정이 통째로 무의미해진다.
    var legacyLinkInflow = !effInflow
      && /링크\s*유입/.test(String(usingUnitGuide ? unitGuideHtml : (wd.inflowGuideHtml || '')).replace(/<[^>]*>/g, ' '));
    /* `inflowType`이 있는 신규 공고는 값만 단일 출처로 쓴다. 공통 가이드 제거 뒤
       비어 있는 안내를 링크유입으로 해석하면 가이드유입에서 잘못된 구매 버튼이 열린다.
       값이 없던 레거시 공고만 기존 문구/빈 안내 폴백을 허용한다. */
    var isLinkInflow = effInflow === 'link' || legacyLinkInflow || (!effInflow && !hasGuide);
    // 리뷰어 화면은 상품별 가이드의 본문·사진만 보여 준다. 선택지명 반복 문구는
    // 단일상품에서 상품 카드와 같은 이름을 세 번 노출시켜 읽기만 방해한다.
    // 단, 관리자 인라인 미리보기는 첫 선택지 가이드를 대표로 보여 주므로, 어떤
    // 선택지인지 확인할 수 있게 호출부가 명시한 경우에만 배지를 유지한다.
    // 💬 결정 321: Q&A체험단은 유입방식이 없다(상품 페이지 링크는 Q&A 카드가 따로 준다) — 호출부가 끌 때만 카드째 뺀다
    if (o.showInflow !== false) {
    html += '<div class="cwd-box"><div class="cwd-tt">🧭 유입가이드</div>'
      + (usingUnitGuide && o.showUnitGuideIdentity
        ? '<div class="cwd-note">📌 <b>' + escAttr(so.optKey) + '</b> 선택지 전용 안내예요.</div>'
        : '')
      + '<div class="cwd-body">' + guideHtml + extraImgs + '</div>';
    // 옵션 공고는 리뷰어가 참여 시 고른 옵션의 링크로 이동한다.
    // 옵션 링크가 비어 있는 기존 공고는 공고 공통 링크를 그대로 사용한다.
    var hasSelectedOptionUrl = !!(so && so.optionUrl);
    // ★ 결정 333 — 유입방식이 적힌 선택지는 공고 대표 주소로 접지 않는다(섞인 공고의 대표 주소는 다른 상품일 수 있다 — 남의 상품을 사게 된다)
    var landingUrl = (so && so.optionUrl) || (unitInflow ? '' : d.landingUrl);
    if (o.showLanding !== false && landingUrl && isLinkInflow) {
      html += '<button type="button" class="cwd-btn" data-cwd-landing="' + escAttr(landingUrl) + '">🔗 ' + (hasSelectedOptionUrl ? '선택 옵션 링크 열기' : '상품 페이지 열기') + ' (새 탭)</button>';
    }
    html += '</div>';
    }
    }

    // 리뷰 가이드 ([리뷰등록 가이드] 섹션만) + 첨부 이미지
    // ★ 사진만 있고 글이 비어도 카드를 낸다 — 안 그리면 관리자가 넣은 사진이 통째로 사라진다.
    //   글의 섹션 규칙(pickReviewOnly)은 그대로 — 사진은 섹션과 무관하게 이 카드에 나온다.
    var reviewOnly = pickReviewOnly(wd.reviewGuide);
    if (reviewOnly || revPack.html) {
      html += '<div class="cwd-box"><div class="cwd-tt">📝 리뷰 가이드</div>'
        + '<div class="cwd-body">' + escAttr(reviewOnly) + revPack.html + '</div></div>';
    }

    // 특이사항 + 첨부 이미지
    if (wd.specialNotes || notePack.html) {
      html += '<div class="cwd-box"><div class="cwd-tt">📌 특이사항</div>'
        + '<div class="cwd-body">' + escAttr(wd.specialNotes || '') + notePack.html + '</div></div>';
    }
    return html;
  }

  /* ── 개편 1단계(승인 시안 v18) — 리뷰어 참여 화면에서만 켜는 배치(o.layout === 'v18').
   *  ★ cardsHtml() 출력(관리자 미리보기·가드가 보는 HTML)은 그대로 두고, 그린 뒤 DOM 만 바꾼다:
   *    상품 카드 = 한 줄 묶음 + [전체 안내] / "작업 내용" 아래 특이사항(펼침)→유입(펼침)→리뷰 가이드(접힘).
   *    링크유입처럼 [상품 페이지 열기] 버튼이 든 유입 카드는 접지 않는다(구매 길을 숨기지 않게). */
  var V18_CSS = ''
    + '.cwd-v18 .cwd-box{background:none;border:0;border-radius:0;box-shadow:none;padding:0;margin:0}'
    + '.cwd-v18 .cwd-product{padding:12px 0;border-bottom:1px solid #d2d2d7}'
    + '.cwd-v18 .cwd-product>.cwd-tt{display:none}'
    + '.cwd-v18 .cwd-p-name{font-size:16px;font-weight:700;color:#1d1d1f;line-height:1.4;white-space:normal}'
    + '.cwd-v18 .cwd-p-meta{display:flex;align-items:baseline;gap:10px;margin-top:4px;color:#6e6e73;font-size:14px;white-space:normal}'
    + '.cwd-v18 .cwd-p-meta span{flex:1;min-width:0;white-space:pre-wrap}'
    + '.cwd-v18 .cwd-all{flex:0 0 auto;padding:2px 0;border:0;background:none;color:var(--rv-link,#0066cc);font:inherit;font-size:14px;font-weight:600;cursor:pointer}'
    + '.cwd-v18 .cwd-brief-title{margin:16px 0 2px;color:#1d1d1f;font-size:13px;font-weight:700}'
    + '.cwd-v18 details.cwd-fold{border-bottom:1px solid #e5e5ea}'
    + '.cwd-v18 details.cwd-fold:last-child{border-bottom:0}'
    + '.cwd-v18 details.cwd-fold>summary{display:flex;align-items:baseline;gap:8px;min-height:40px;padding:10px 0;margin:0;list-style:none;cursor:pointer;color:#1d1d1f;font-size:15px;font-weight:700}'
    + '.cwd-v18 details.cwd-fold>summary::-webkit-details-marker{display:none}'
    + '.cwd-v18 details.cwd-fold>summary::before{content:"";flex:0 0 auto;width:7px;height:7px;margin:0 3px 2px 1px;border-right:2px solid #3a3a3c;border-bottom:2px solid #3a3a3c;transform:rotate(-45deg);transition:transform .15s ease}'
    + '.cwd-v18 details.cwd-fold[open]>summary::before{transform:rotate(45deg);margin-bottom:5px}'
    + '.cwd-v18 .cwd-fold-title{flex:0 0 auto}'
    + '.cwd-v18 .cwd-fold-preview{flex:1;min-width:0;overflow:hidden;color:#6e6e73;font-size:14px;font-weight:400;text-overflow:ellipsis;white-space:nowrap}'
    + '.cwd-v18 details.cwd-fold[open] .cwd-fold-preview{display:none}'
    + '.cwd-v18 details.cwd-fold>.cwd-body,.cwd-v18 details.cwd-fold>.cwd-note,.cwd-v18 details.cwd-fold>.cwd-btn{margin-bottom:12px}'
    + '.cwd-v18 details.cwd-fold>.cwd-body{font-size:15px;color:#1d1d1f;line-height:1.6}'
    + '.cwd-v18 .cwd-landing-box{padding:10px 0 12px;border-bottom:1px solid #e5e5ea}'
    + '.cwd-v18 .cwd-landing-box>.cwd-tt{margin:0 0 6px;color:#1d1d1f;font-size:15px;font-weight:700}'
    + '.cwd-v18 .cwd-landing-box .cwd-btn{background:#fff;border:1px solid #d2d2d7;border-radius:10px;color:var(--rv-link,#0066cc);font-size:15px;font-weight:600}';

  function _plainTitle(box) {
    var t = box && box.querySelector('.cwd-tt');
    return t ? t.textContent.replace(/^[^\w가-힣]+/, '').trim() : '';
  }
  function _findBox(boxes, mark) {
    for (var i = 0; i < boxes.length; i++) {
      var t = boxes[i].querySelector('.cwd-tt');
      if (t && t.textContent.trim().indexOf(mark) === 0) return boxes[i];
    }
    return null;
  }
  function _foldBox(box, open, title) {
    var det = document.createElement('details');
    det.className = box.className + ' cwd-fold';
    if (box.getAttribute('style')) det.setAttribute('style', box.getAttribute('style'));
    if (open) det.open = true;
    var body = box.querySelector('.cwd-body');
    var imgs = box.querySelectorAll('img').length;
    var text = body ? body.textContent.replace(/\s+/g, ' ').trim() : '';
    var sum = document.createElement('summary');
    var st = document.createElement('span'); st.className = 'cwd-fold-title'; st.textContent = title;
    var sp = document.createElement('span'); sp.className = 'cwd-fold-preview';
    sp.textContent = (imgs ? '사진 ' + imgs + '장' + (text ? ' · ' : '') : '') + text.slice(0, 80);
    sum.appendChild(st); sum.appendChild(sp);
    det.appendChild(sum);
    var tt = box.querySelector('.cwd-tt'); if (tt) tt.parentNode.removeChild(tt);
    while (box.firstChild) det.appendChild(box.firstChild);
    box.parentNode.replaceChild(det, box);
    return det;
  }
  function _applyV18(el) {
    if (!document.getElementById('cwd-style-v18')) {
      var s = document.createElement('style'); s.id = 'cwd-style-v18'; s.textContent = V18_CSS; document.head.appendChild(s);
    }
    el.classList.add('cwd-v18');
    var boxes = Array.prototype.slice.call(el.children).filter(function (b) { return b.classList && b.classList.contains('cwd-box'); });
    var product = _findBox(boxes, '📦');
    var inflow = _findBox(boxes, '🧭');
    var review = _findBox(boxes, '📝');
    var notes = _findBox(boxes, '📌');
    var folds = [];
    if (product) {
      product.classList.add('cwd-product');
      var pb = product.querySelector('.cwd-body');
      if (pb) {
        var lines = pb.textContent.split(/\n/).map(function (x) { return x.trim(); }).filter(Boolean);
        pb.textContent = '';
        var nm = document.createElement('div'); nm.className = 'cwd-p-name'; nm.textContent = lines.shift() || '';
        var meta = document.createElement('div'); meta.className = 'cwd-p-meta';
        var rest = document.createElement('span'); rest.textContent = lines.join('\n');
        meta.appendChild(rest);
        if (inflow || review || notes) {
          var all = document.createElement('button'); all.type = 'button'; all.className = 'cwd-all'; all.textContent = '전체 안내';
          all.setAttribute('data-cwd-all', '1');
          meta.appendChild(all);
        }
        pb.appendChild(nm); pb.appendChild(meta);
      }
    }
    var anchor = notes || inflow || review;
    if (!anchor) return;
    var head = document.createElement('div'); head.className = 'cwd-brief-title'; head.textContent = '작업 내용';
    anchor.parentNode.insertBefore(head, anchor);
    var after = head;
    function place(node) { after.parentNode.insertBefore(node, after.nextSibling); after = node; }
    if (notes) { place(notes); folds.push(_foldBox(notes, true, _plainTitle(notes) || '특이사항')); after = folds[folds.length - 1]; }
    if (inflow) {
      place(inflow);
      if (inflow.querySelector('[data-cwd-landing]')) {
        inflow.classList.add('cwd-landing-box');
        var itt = inflow.querySelector('.cwd-tt'); if (itt) itt.textContent = '유입 · 링크유입';
        after = inflow;
      }
      else { folds.push(_foldBox(inflow, true, '유입 · 가이드유입')); after = folds[folds.length - 1]; }
    }
    if (review) { place(review); folds.push(_foldBox(review, false, _plainTitle(review) || '리뷰 가이드')); after = folds[folds.length - 1]; }
  }

  /* 결정 354 — 가이드 사진 빠른 길. 저장된 HTML·주소는 그대로 두고, **문서에 붙이기 전** 조각(template)에서
     가이드 사진 <img> 만 drive-thumb 로 갈아 끼운다(붙인 뒤 바꾸면 종전 주소를 이미 받기 시작한다).
     모듈이 없거나 template 를 못 쓰면 종전 그대로(innerHTML). 서명이 없으면 upgrade 가 아무것도 바꾸지 않는다. */
  function _fill(el, html) {
    var tpl = window.DriveThumb && DriveThumb.upgrade && document.createElement('template');
    if (!tpl || !('content' in tpl)) { el.innerHTML = html; return; }
    tpl.innerHTML = html;
    DriveThumb.upgrade(tpl.content, 1600);
    el.innerHTML = '';
    el.appendChild(tpl.content);
  }

  /* 🚚 필수 배송메세지 [복사] — 결정 386. 문구는 화면에 보이는 그 글자(span)에서 읽는다(속성에 따로 싣지 않는다).
     ★ 복사가 막힌 브라우저(권한 거부·기능 없음)는 문구를 선택해 두고 「길게 눌러 복사」로 알린다(Q&A 문구 복사와 같은 관용구). */
  function _copyMemo(btn) {
    var span = btn.parentNode && btn.parentNode.querySelector('.cwd-memo-text');
    var text = span ? String(span.textContent || '') : '';
    var done = function (label) {
      btn.textContent = label;
      clearTimeout(btn._cwdT);
      btn._cwdT = setTimeout(function () { btn.textContent = '복사'; }, 2000);
    };
    var fallback = function () {
      try {
        var r = document.createRange(); r.selectNodeContents(span);
        var sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
      } catch (_) {}
      done('길게 눌러 복사');
    };
    if (!text) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { done('복사됨'); }, fallback);
        return;
      }
    } catch (_) {}
    fallback();
  }

  /** 컨테이너에 렌더 + [상품 페이지 열기] 위임 처리(한 번만 바인딩) */
  function renderInto(el, d, o) {
    if (!el) return;
    _injectCss();
    _fill(el, cardsHtml(d, o));
    if (o && o.layout === 'v18') _applyV18(el); else el.classList.remove('cwd-v18');
    if (!el._cwdBound) {
      el._cwdBound = true;
      el.addEventListener('click', function (e) {
        var all = e.target.closest && e.target.closest('[data-cwd-all]');
        if (all) {   // [전체 안내] — 접힌 안내를 모두 펼친다(다시 누르면 특이사항만 남기고 접는다)
          var ds = el.querySelectorAll('details.cwd-fold');
          var anyClosed = Array.prototype.some.call(ds, function (x) { return !x.open; });
          Array.prototype.forEach.call(ds, function (x, i) { x.open = anyClosed || i === 0; });
          all.textContent = anyClosed ? '안내 접기' : '전체 안내';
          return;
        }
        var cp = e.target.closest && e.target.closest('[data-cwd-copy-memo]');
        if (cp) { _copyMemo(cp); return; }   // 🚚 필수 배송메세지 [복사] — 결정 386
        var b = e.target.closest && e.target.closest('[data-cwd-landing]');
        if (!b) return;
        var u = b.getAttribute('data-cwd-landing');
        if (/^https?:\/\//i.test(u)) window.open(u, '_blank', 'noopener');
      });
    }
  }

  window.CampWorkDetail = {
    renderInto: renderInto, cardsHtml: cardsHtml,
    fmtProduct: fmtProduct, pickReviewOnly: pickReviewOnly,
    extractGuideImages: extractGuideImages, imageListHtml: imageListHtml,
    escAttr: escAttr, driveId: driveId,
  };
})();
