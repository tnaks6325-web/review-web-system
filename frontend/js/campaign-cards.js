/* ═══════════════════════════════════════════════════════════
   campaign-cards.js — 참여형 캠페인 공용 카드 모듈 (M2)
   소비처: index.html(리뷰어 홈)·recruit.html(공유용 목록)
   서버가 내려주는 state(preopen/open/cutoff/daily_done/soft_full/closed)와
   serverNow/opensAt/closesAt/cutoffAt로 렌더 — 시계는 서버시간 오프셋 보정(기기 시계 불신).
   카드 탭 → campaign.html?id=… (참여·작업내용·제출은 전용 상세 페이지에서만)
═══════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  // 시트 관련 표기·버튼은 카드에서 전부 제거됐다(탈 구글시트) — 가상 시트ID 접두 사본도 필요 없다.

  let _serverOffsetMs = 0;          // serverNow - Date.now()
  let _tickTimer = null;
  let _onNeedRefresh = null;        // 카운트다운 0 도달 시 목록 재조회 콜백

  function _now() { return Date.now() + _serverOffsetMs; }

  function setServerNow(serverNowIso) {
    const t = Date.parse(serverNowIso || '');
    if (Number.isFinite(t)) _serverOffsetMs = t - Date.now();
  }

  /* ★ 배송유형 배지는 **기본형만** 그린다 — 회수·혼합은 부속정보가 붙은 문장으로 저장될 수 있어
     ('회수(회수택배사: CJ대한통운, 회수상품명칭: …)') 원문을 그대로 그리면 배지가 카드를 덮는다.
     ★★ **아는 어휘일 때만** 접는다 — 모르는 값('기타배송(박스)')을 괄호 앞에서 잘라내면
       그건 다듬기가 아니라 **정보 삭제**다. 판정 불가는 원문 그대로 통과시킨다.
     ★ 부속정보는 참여 후 작업내용에서 안내한다(참여 전 카드에 업체 물류 정보를 싣지 않는다). */
  const _DL_BASES = ['실배송', '빈박스', '택배발송대행', '직접배송(가구 등)', '회수', '혼합'];
  const _dlBadge = (v) => {
    const raw = String(v == null ? '' : v).trim();
    if (_DL_BASES.indexOf(raw) >= 0) return raw;
    const cut = raw.indexOf('(');
    if (cut <= 0) return raw;
    const head = raw.slice(0, cut).trim();
    return _DL_BASES.indexOf(head) >= 0 ? head : raw;
  };

  function _esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  /* 결정 354 — 카드 썸네일 빠른 길. 우리 가이드 사진 통로 주소만 drive-thumb 사다리(빠른 길 → 종전 주소),
     그 밖(쇼핑몰 CDN 등)·모듈 없음 = 종전과 같은 src 한 개. 서명은 목록 응답의 thumbs(seedThumbs).
     ★ 결정 443 — 사진을 못 불러오면 회색 칸 + 쇼핑백 그림 + 「사진을 불러오지 / 못했어요」.
       · 우리 통로 주소 = guideAttrs 세 번째 인자 → **사다리가 끝까지 실패했을 때만**(빠른 길 → 종전 주소 사이의 중간 실패는 부르지 않는다 = 깜빡임 0).
       · 쇼핑몰 주소 = onerror 한 번(재시도는 새로 만들지 않는다). 둘 다 onload 가 대체 칸을 끈다(swapIn 이 나중에 살려도 같다).
       · ★ <img> 는 지우거나 갈아 끼우지 않는다 — 클래스(pt-miss)만 켜고 끈다(결정 354 swapIn 이 되살릴 사진이 남아 있어야 한다). */
  function _ptImgAttrs(u) {
    const miss = 'CampCards._thumbMiss(this)';
    const ok = ' onload="CampCards._thumbOk(this)" data-pt-u="' + _esc(u) + '"';   // data-pt-u = 처음 주소(src 가 바뀌어도 같은 키로 기억·삭제)
    if (window.DriveThumb && DriveThumb.guideAttrs && DriveThumb.guideId(u)) return DriveThumb.guideAttrs(u, 400, miss) + ok;
    return ' src="' + _esc(u) + '" onerror="' + miss + '"' + ok;
  }
  /* 결정 443 — 이 페이지에서 못 불러온 사진 주소(페이지 수명만). 목록을 다시 그릴 때 새 <img> 가 또 실패하기 전까지 대체 칸이 꺼져 깜빡이지 않게
     처음부터 켜 둔다. 사진이 한 번이라도 뜨면(onload) 잊는다. */
  const _thumbDead = Object.create(null);
  function _thumbKey(img) { return img && img.getAttribute ? (img.getAttribute('data-pt-u') || '') : ''; }
  function _thumbHost(img) { return img && img.closest ? img.closest('.pthumb') : null; }
  /** <img> 가 (사다리 끝까지) 실패했다 → .pthumb 에 pt-miss. <img> 는 그대로 둔다. */
  function _thumbMiss(img) {
    const th = _thumbHost(img); if (!th) return;
    const k = _thumbKey(img); if (k) _thumbDead[k] = 1;
    th.classList.add('pt-miss');
  }
  /** 사진이 떴다(처음이든 swapIn 으로 되살아났든) → pt-miss 를 끄고 기억도 지운다. */
  function _thumbOk(img) {
    const th = _thumbHost(img); if (!th) return;
    const k = _thumbKey(img); if (k) delete _thumbDead[k];
    th.classList.remove('pt-miss');
  }
  // 쇼핑백 선 그림(시안 「모집안내-사진대체-3번-시안」 #opt3 그대로) — 이모지가 아니라 코드로 그린 그림. 장식이라 화면 읽기에서는 뺀다.
  const _FB_ICO = '<svg class="fb-ico" viewBox="0 0 48 48" width="40" height="40" fill="none" stroke="#9AA2AF" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 17h26l-1.8 20.6A3 3 0 0 1 32.2 40H15.8a3 3 0 0 1-3-2.4L11 17z"/><path d="M18 22v-6a6 6 0 0 1 12 0v6"/></svg>';
  /** 목록 응답(/api/campaign/list)이 실어 준 썸네일 서명(t)을 넣는다 — 카드를 그리기 전에 부른다. */
  function seedThumbs(j) {
    if (j && Array.isArray(j.thumbs) && window.DriveThumb && DriveThumb.seed) DriveThumb.seed(j.thumbs);
  }

  /* ★ 결정 434(모집안내 점검 L7) — 카드의 시각·날짜 글자는 휴대폰 시간대와 상관없이 **한국 시간**으로 그린다.
     종전엔 getHours()·getDate() 가 기기 시간대라 해외(LA)에서 「13:10~21:10」이 「20:10~04:10」으로 보였다.
     한국은 서머타임이 없어 +9시간 고정 = Asia/Seoul(저장소 관행 `9*3600*1000` 과 같은 방식 · Intl 없는 옛 브라우저도 같음).
     카운트다운(남은 시간)은 시각 차이라 시간대와 무관 — 종전 그대로(서버 시계 보정 _now). 값이 없거나 깨지면 null. */
  const _KST_MS = 9 * 3600 * 1000;
  function _kst(v) {
    if (v == null || v === '') return null;
    const t = (v instanceof Date ? v : new Date(v)).getTime();
    if (!isFinite(t)) return null;
    const k = new Date(t + _KST_MS);
    return { y: k.getUTCFullYear(), mo: k.getUTCMonth() + 1, d: k.getUTCDate(), h: k.getUTCHours(), mi: k.getUTCMinutes(), dow: k.getUTCDay() };
  }
  const _YO = ['일', '월', '화', '수', '목', '금', '토'];

  function _fmtHM(iso) {
    const k = _kst(iso);
    if (!k) return '';
    return String(k.h).padStart(2, '0') + ':' + String(k.mi).padStart(2, '0');
  }

  function _fmtCountdown(ms) {
    if (ms < 0) ms = 0;
    const s = Math.floor(ms / 1000);
    const hh = String(Math.floor((s % 86400) / 3600)).padStart(2, '0');
    const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    const days = Math.floor(s / 86400);
    // 24시간 이상(시작일 카운트다운)은 D-일수 병기
    return (days > 0 ? 'D-' + days + ' ' : '') + hh + ' : ' + mm + ' : ' + ss;
  }

  /** 'YYYY-MM-DD' → 'M/D(요일)' (일정 표기용). 값이 없으면 '' */
  function _fmtMD(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
    if (!m) return '';
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    return `${+m[2]}/${+m[3]}(${['일','월','화','수','목','금','토'][d.getUTCDay()]})`;
  }

  /**
   * 오늘 정원이 0인 관리자 카드의 사유 문구(라벨 + 설명).
   * ★★ "게시 전"으로 뭉뚱그리지 않는다 — 게시돼 운영 중인 공고를 미게시로 오해하게 만들고,
   *   담당자가 [📅 인원]으로 조절해야 할 상황(휴무일·0명 조절)을 놓치게 된다(사용자 신고).
   *   판정 재료는 전부 서버 상태엔진이 실어 준 값(state·stateReason) — 화면이 새로 세지 않는다.
   */
  /** 쉬는 날 미게시 라벨 — 서버가 실어 준 closedKind 로만 가른다(화면이 공휴일을 새로 판정하지 않는다).
   *  ★ closedKind 가 없으면(구버전 백엔드) 종전 문구 '주말 미게시' 그대로. */
  function _closedLabel(c) {
    return c && c.closedKind === 'holiday' ? '공휴일 미게시' : '주말 미게시';
  }
  /** 서버가 「다시 열지 않는다」(willResume=false)고 한 공고 — 쉬는 날 미게시 · 오픈 전 · 진행 없는 날이면 끝난 공고로 그린다(결정 172).
   *  ★ 상태도 함께 본다 — 관리자 미리보기의 「모집중 가정」(state:'open')까지 닫지 않는다. 값이 없으면(옛 서버) 종전 그대로. */
  function _noResume(c) {
    return c.willResume === false && (c.stateReason === 'weekend_unpublished' || c.stateReason === 'rest_day' || c.state === 'preopen');
  }
  function _zeroQuotaNote(c, isPre, isDraft) {
    if (isPre) return { label: '오픈 전', desc: '오픈하면 집계가 시작됩니다' };
    if (isDraft) return { label: '게시 전', desc: '게시하면 집계가 시작됩니다' };
    if (_noResume(c)) return { label: '모집 종료', desc: '끝났거나 모집 인원을 모두 채운 공고입니다' };
    if (c.stateReason === 'weekend_unpublished') {
      const resume = _fmtMD(c.resumesOn);
      const lab = _closedLabel(c);
      const what = c.closedKind === 'holiday' ? '공휴일' : '주말';
      return { label: lab, desc: resume ? `${what}에는 신청할 수 없습니다 · ${resume} 재개` : `${what}에는 신청할 수 없습니다 · 다음 진행일 재개` };
    }
    // 🧾 결정 485 — 영수증 참여 일정: 이 카드의 [📅 인원] 은 영수증에 없다(일정은 인트라넷 리뷰오더) — 문구가 없는 버튼을 가리키지 않는다
    if (c.work_kind === 'receipt' && c.stateReason === 'receipt_schedule_unknown') return { label: '일정 확인 중', desc: '참여 일정을 읽지 못해 잠시 닫혀 있습니다 — 잠시 뒤 다시 확인해 주세요' };
    if (c.work_kind === 'receipt' && c.stateReason === 'schedule_ended') return { label: '일정 종료', desc: '참여 일정의 마지막 날이 지났습니다 — 인트라넷 리뷰오더에서 일정에 날짜를 더하면 다시 열립니다' };
    if (c.work_kind === 'receipt' && c.stateReason === 'rest_day') {
      const nx = _fmtMD(c.nextWorkDate);
      return { label: '오늘 참여일 아님', desc: nx ? `일정에 없는 날입니다 · 다음 참여일 ${nx}` : '일정에 없는 날입니다' };
    }
    if (c.stateReason === 'rest_day') {
      const nx = _fmtMD(c.nextWorkDate);
      return { label: '오늘 휴무', desc: nx ? `오늘은 진행일이 아닙니다 · 다음 진행일 ${nx}` : '오늘은 진행일이 아닙니다' };
    }
    if (c.stateReason === 'schedule_ended') return { label: '일정 종료', desc: '시트 일정의 마지막 날짜가 지났습니다 — [📅 인원]에서 오늘 인원을 정하면 다시 열립니다' };
    if (c.state === 'soft_full') return { label: '총원 충족', desc: '총 모집 인원을 모두 채웠습니다' };
    if (c.state === 'closed') return { label: '모집 종료', desc: '마감된 공고입니다' };
    // ★ 조절 칩(pg-plan)이 같은 줄에서 이미 "조절"을 말하므로 라벨은 결과만 짧게 말한다
    if (c.planAdjusted === true) return { label: '오늘 0명', desc: '오늘은 모집하지 않도록 조절되어 있습니다 — [📅 인원]에서 변경' };
    return { label: '오늘 정원 0', desc: '오늘 배정된 인원이 없습니다 — [📅 인원]에서 조절' };
  }

  /** 오픈 안내 라벨: 오픈 시각이 오늘(KST·서버시간 보정)이면 "매일 HH:MM 오픈",
   *  미래 날짜(시작일 전 게시)면 "M/D(요일) 오픈"(자정 오픈은 시각 생략) */
  /** 오픈 "시점"만(뒤에 '오픈'·'다시 오픈'·'재개' 를 붙여 쓰는 조각) */
  function _fmtOpenWhen(iso) {
    const d = _kst(iso);
    if (!d) return '';
    const now = _kst(_now());   // 「오늘」도 한국 날짜(서버 시계 보정)
    const sameDay = !!now && d.y === now.y && d.mo === now.mo && d.d === now.d;
    if (sameDay) return '매일 ' + _fmtHM(iso);
    const hm = _fmtHM(iso);
    return d.mo + '/' + d.d + '(' + _YO[d.dow] + ')' + (hm === '00:00' ? '' : ' ' + hm);
  }
  function _fmtOpenLabel(iso) {
    const when = _fmtOpenWhen(iso);
    return when ? when + ' 오픈' : '';
  }

  function _injectStyles() {
    if (document.getElementById('campCardsCss')) return;
    const st = document.createElement('style');
    st.id = 'campCardsCss';
    st.textContent = `
      /* 참여형 카드 — 항상 2열(리뷰어 페이지 폭 안에 2개). 리뷰어 앱은 max-width로 폭이
         고정(index 440px·recruit 560px)이라 뷰포트 media로 열수를 늘리면(넓은 데스크톱에서
         공고 페이지를 볼 때) 고정폭 안에 3~4열이 욱여넣어져 카드가 짜부라진다 → 열수 고정.
         ★ 부모가 이미 grid(.rc-list.rc-view-card)여도 한 칸에 갇히지 않게 전체폭 점유(grid-column:1/-1). */
      .pcards-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-bottom:12px;grid-column:1/-1;width:100%;align-items:stretch}
      /* 관리자 모집공고 = 폭이 넓으므로 2열 고정이 아니라 너비만큼 채운다(리뷰어는 앱 폭이 고정이라 2열 유지) */
      .pcards-grid.pc-admin{grid-template-columns:repeat(auto-fill,minmax(258px,1fr));gap:12px}
      .pcard{position:relative;background:#fff;border:1px solid #E5E7EB;border-radius:14px;overflow:hidden;
        box-shadow:0 2px 10px rgba(var(--rv-ink-rgb,21,40,80),.06);cursor:pointer;display:flex;flex-direction:column;height:100%}
      .pcard.is-closed{opacity:.6;filter:grayscale(1)}
      .pcard.is-dim .pt-img,.pcard.is-dim .pt-ph{filter:grayscale(.35)}
      /* 썸네일: 정사각 전체 노출(잘림 없음) */
      .pcard .pthumb{position:relative;width:100%;aspect-ratio:1/1;background:var(--rv-paper,#F1F4FA);overflow:hidden}
      .pcard .pt-img{width:100%;height:100%;object-fit:contain;display:block}
      .pcard .pt-ph{width:100%;height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:7px;background:#eef0f3;color:#94A3B8;font-size:1.9rem}
      /* 결정 443 — 사진을 못 불러왔을 때(.pthumb.pt-miss) 회색 칸 + 쇼핑백 그림 + 「사진을 불러오지 / 못했어요」. 사진 없는 카드(.pt-ph)도 같은 칸·같은 그림 + 「사진 없는 공고」(사용자 확정 2026-11-30).
         ★ 대체 칸은 흐름 안(in-flow)에 둔다 — 행 보기는 .pthumb 가 position:static 이라 absolute 로 겹치면 카드 전체를 덮는다.
         ★ <img> 는 지우지 않고 1px·투명으로만 뺀다(결정 354 swapIn 이 나중에 되살릴 수 있게 · onload 가 pt-miss 를 끈다). 글자는 11px(.69rem) 이상(결정 441). */
      .pcard .pt-fb{display:none;width:100%;height:100%;flex-direction:column;align-items:center;justify-content:center;gap:7px;background:#eef0f3;text-align:center}
      .pcard .pthumb.pt-miss .pt-fb{display:flex}
      .pcard .pthumb.pt-miss .pt-img{position:absolute;width:1px;height:1px;opacity:0;pointer-events:none}
      .pcard .pt-ph .fb-ico,.pcard .pt-fb .fb-ico{flex:none}
      .pcard .pt-fb .fb-t,.pcard .pt-ph .fb-t{font-size:.69rem;font-weight:600;color:#6b7280;letter-spacing:-.01em;line-height:1.35;word-break:keep-all}
      /* 카운트다운 덮개(.pt-ovl)가 칸 가운데를 덮는 카드 — 글자도 그림도 숨긴다(카운트다운만 읽힌다. 옅게 남겨 캡처해 보니 덮개 밑에서 거의 안 보여 숨김이 더 깔끔 — 결정 443) */
      .pcard .pthumb.pt-hasovl .fb-t{display:none}
      .pcard .pthumb.pt-hasovl .fb-ico{display:none}
      /* 우측 상단: 채널·배송 배지 */
      .pcard .pt-badges{position:absolute;top:8px;right:8px;z-index:6;display:flex;gap:4px;flex-wrap:wrap;justify-content:flex-end;max-width:82%}
      .pcard .pt-badge{font-size:.6rem;font-weight:800;border-radius:6px;padding:2px 6px;box-shadow:0 1px 3px rgba(0,0,0,.16);white-space:nowrap}
      .pcard .pt-badge.ch{background:rgba(255,255,255,.95);color:var(--rv-link,#1550b8)}
      .pcard .pt-badge.dl{background:rgba(21,27,38,.76);color:#fff}
      .pcard .pt-badge.cr{background:#FFF7ED;color:#B45309;border:1px solid #FDBA74}
      /* 좌측 상단: 관리자수정 버튼 + 상태 리본 */
      .pcard .pt-topleft{position:absolute;top:8px;left:8px;z-index:6;display:flex;flex-direction:column;gap:4px;align-items:flex-start}
      /* ★ 왼쪽 위 표시와 오른쪽 위 배지가 함께 있는 카드(결정 467 추기) — 따로 띄우면 좁은 카드에서 서로 올라타 「Q&A」가 「모집 종료」에 가렸다.
         한 줄(.pt-top)에 나란히 놓아 배지는 남은 폭 안에서 접히고, 가장 긴 배지도 못 들어가면 통째로 다음 줄로 간다. 행 보기는 아래 자기 규칙(제목 위 칸에 흐름으로 놓는다). */
      .pcard .pt-top{position:absolute;top:8px;left:8px;right:8px;z-index:6;display:flex;flex-wrap:wrap;gap:4px;align-items:flex-start;pointer-events:none}
      .pcard .pt-top>*{pointer-events:auto}
      .pcard .pt-top .pt-topleft{position:static;flex:none;order:-1}
      .pcard .pt-top .pt-badges{position:static;flex:1 1 0;min-width:min-content;max-width:none}
      .pcard .pt-ribbon{font-size:.6rem;font-weight:900;border-radius:6px;padding:2px 7px;color:#fff}
      .pcard .pt-ribbon.done{background:#F59E0B}
      .pcard .pt-ribbon.closedr{background:#94A3B8}
      /* ★ 064 인기상품 배지 — 리뷰어 노출용(썸네일 좌상단, 리본과 세로 스택) */
      .pcard .pt-pop{font-size:.64rem;font-weight:900;border-radius:7px;padding:3px 8px;color:#fff;
        background:linear-gradient(135deg,#EF4444,#DC2626);box-shadow:0 2px 6px rgba(220,38,38,.4)}
      /* ═══ 행으로 보기(시안 C 티켓형) — CSS만으로 카드를 가로로 눕힌다 ═══
         ★ 렌더 경로를 하나로 유지하는 것이 핵심: cardHtml() 출력은 그대로 두고 표현만 바꾼다
           → 카운트다운 틱(data-camp-countdown)·상태 리본·[인기!]·별표·게이지·버튼이 자동으로 동일 동작.
           (행 전용 HTML을 따로 만들면 상태 규칙이 두 벌이 되어 반드시 드리프트한다)
         부모 .rc-list.rc-view-row 가 켜지면 적용 — index.html applyRecruitView()가 토글. */
      .rc-view-row .pcards-grid{grid-template-columns:minmax(0,1fr);gap:8px}
      /* ★ 왼쪽 92px = 썸네일(두 줄 다 차지) / 오른쪽 = 위 칸(표시·배지) + 아래 칸(본문). 위 칸은 최소 26px — 표시가 한 줄이면 종전 높이 그대로,
         두 줄로 접히면 그만큼 카드가 늘어난다(종전엔 떠 있어서 서로·제목 위에 올라탔다 · 결정 467 추기 2). */
      .rc-view-row .pcard{display:grid;grid-template-columns:92px minmax(0,1fr);grid-template-rows:minmax(26px,auto) 1fr;align-items:stretch;max-width:100%}
      /* 썸네일: 좌측 고정폭(정사각 해제). position:static 으로 낮춰 내부 절대배치가 .pcard 기준이 되게 */
      .rc-view-row .pcard .pthumb{position:static;width:92px;grid-area:1/1/3/2;aspect-ratio:auto;min-height:92px}
      .rc-view-row .pcard .pt-img{height:100%;object-fit:cover}
      .rc-view-row .pcard .pt-ph{height:100%;font-size:1.5rem}
      .rc-view-row .pcard .pt-ph,.rc-view-row .pcard .pt-fb{gap:5px}
      .rc-view-row .pcard .pt-ph .fb-ico,.rc-view-row .pcard .pt-fb .fb-ico{width:30px;height:30px}
      /* 카운트다운 오버레이는 썸네일 영역에만 (좌측 92px) — 카드와 동일한 "썸네일 위 카운트다운" */
      .rc-view-row .pcard .pt-ovl{right:auto;width:92px;padding:4px}
      .rc-view-row .pcard .pt-ovl .ot{font-size:.76rem}
      .rc-view-row .pcard .pt-ovl .ol,.rc-view-row .pcard .pt-ovl .lab{font-size:.53rem}
      .rc-view-row .pcard .pt-ovl .live-pill{font-size:.5rem;padding:1px 6px}
      /* 위 칸: 왼쪽 = [인기!]·상태 리본, 오른쪽 = 채널·배송 배지. 접히는 법은 카드 보기(.pt-top)와 같다 */
      .rc-view-row .pcard>:is(.pt-top,.pt-topleft,.pt-badges){position:static;grid-area:1/2;margin:7px 8px 1px 10px;max-width:none;align-self:start}
      .rc-view-row .pcard .pt-topleft{flex-direction:row;flex-wrap:wrap;gap:4px}
      /* 인기 배지: 이모지 글꼴 때문에 기본 줄높이가 커져 제목 윗부분을 덮었다(크롬 4px) → 줄높이 고정 */
      .rc-view-row .pcard .pt-pop{line-height:1.2}
      /* 재참여 띠(시안 A = 썸네일 하단 띠): 행 보기는 썸네일이 position:static 이라 띠가 카드 전체 폭으로
         번져 [참여하기]·안내문을 덮었다 → 카운트다운 오버레이(.pt-ovl)와 같이 좌측 92px 썸네일 안에만 */
      .rc-view-row .pcard .pt-sash{right:auto;width:92px;padding:4px 5px;flex-wrap:wrap;gap:2px 4px}
      .rc-view-row .pcard .pt-sash .ps-t{word-break:keep-all;line-height:1.25}
      .rc-view-row .pcard .peditchip{bottom:6px;left:6px;font-size:.55rem;padding:2px 6px}
      /* 행 보기에선 우하단에 [참여하기] 버튼이 와서 겹친다 → 수정 칩 위로 쌓는다 */
      .rc-view-row .pcard .pmochip{bottom:25px;left:6px;right:auto;font-size:.55rem;padding:2px 6px}
      /* 본문: 상단 여백은 위 칸(최소 26px)이 만든다. ★ min-width:0 필수 —
         격자 자식 기본값 min-width:auto 라 긴 제목이 줄지 않고 행 전체가 가로로 넘친다(말줄임도 안 먹음) */
      .rc-view-row .pcard .pbody{grid-area:2/2;padding:0 10px 9px;gap:4px;justify-content:center;min-width:0}
      .rc-view-row .pcard .ptitle{-webkit-line-clamp:1;font-size:.79rem;overflow:hidden;display:block;white-space:nowrap;text-overflow:ellipsis}
      .rc-view-row .pcard .pmeta{font-size:.65rem;gap:5px}
      /* 게이지: 라벨과 막대를 한 줄로 압축(행 높이 절약) */
      .rc-view-row .pcard .pgauge{flex-direction:row;align-items:center;gap:7px;margin-top:0}
      .rc-view-row .pcard .pg-row{flex:0 0 auto;gap:4px}
      .rc-view-row .pcard .pg-lb{display:none}
      .rc-view-row .pcard .pg-track{flex:1}
      .rc-view-row .pcard .pbtn{padding:8px 0;font-size:.74rem;margin-top:2px}
      .rc-view-row .pcard .pnote{font-size:.6rem}
      .rc-view-row .pcard .poptchip{margin-top:2px}
      /* 인기 설정은 관리자에게만: 썸네일 좌측 상단의 고정 이모지 ON/OFF 버튼 */
      .pcard .pt-pop-toggle{border:1px solid #FCA5A5;background:rgba(255,255,255,.95);color:#9CA3AF;border-radius:7px;
        padding:3px 7px;font-size:.64rem;font-weight:900;line-height:1.2;cursor:pointer;box-shadow:0 1px 4px rgba(0,0,0,.15)}
      .pcard .pt-pop-toggle.on{background:#FEE2E2;border-color:#F87171;color:#B91C1C}
      /* 관리자 수정 버튼: 썸네일 좌하단(상단 배지·리본과 겹치지 않게) */
      .pcard .peditchip{position:absolute;bottom:8px;left:8px;z-index:7;font-size:.6rem;font-weight:900;background:var(--rv-ink,#1B64DA);color:#fff;border:none;border-radius:6px;padding:3px 8px;cursor:pointer;box-shadow:0 1px 5px rgba(0,0,0,.3)}
      .pcard .peditchip:hover{background:var(--rv-ink,#1550b8)}
      /* 🧾 외부모집 수동제출(진짜 admin_token 전용) — 수정 칩 반대편에 둬서 서로 안 가린다 */
      .pcard .pmochip{position:absolute;bottom:8px;right:8px;z-index:7;font-size:.6rem;font-weight:900;background:#0F766E;color:#fff;border:none;border-radius:6px;padding:3px 8px;cursor:pointer;box-shadow:0 1px 5px rgba(0,0,0,.3)}
      .pcard .pmochip:hover{background:#0c5d57}
      /* 오버레이: 오픈전(회색) / 모집중 시간창(구매마감 카운트다운, 라이브) */
      .pcard .pt-ovl{position:absolute;inset:0;z-index:4;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;padding:6px;text-align:center}
      .pcard .pt-ovl.pre{background:rgba(24,30,45,.62);backdrop-filter:grayscale(1)}
      /* 아주 좁은 폰 — 위쪽 표시가 둘 다 있는 카드만 배지 안쪽 여백을 줄이고, 배지는 한 덩어리로 다음 줄에(한 개씩 세 줄로 쌓이면 가운데 글을 덮는다 · 결정 467 추기) */
      @media(max-width:360px){
        .pcards-grid .pcard .pt-top .pt-badges{flex-basis:auto;gap:3px}
        .pcards-grid .pcard .pt-top :is(.pt-badge,.pt-ribbon,.pt-pop){padding-left:4px;padding-right:4px}
      }
      /* 결정 467: 아주 좁은 폰(≤360 · 2열 카드 폭 ≈137px)은 오른쪽 위 배지가 두 줄로 접혀 가운데 「지금 참여 가능」 알약·카운트다운을 덮었다 — 그 폭에서만 오버레이 글을 사진 아래쪽으로 */
      @media(max-width:360px){.pcards-grid .pcard .pt-ovl.now{justify-content:flex-end;padding-bottom:10px}}
      .pcard .pt-ovl.now{background:linear-gradient(180deg,rgba(10,16,30,.26),rgba(10,16,30,.64))}
      .pcard .pt-ovl .ol{font-size:.6rem;font-weight:700;color:rgba(255,255,255,.86);letter-spacing:.04em}
      .pcard .pt-ovl .lab{font-size:.62rem;font-weight:800;color:rgba(255,255,255,.92)}
      .pcard .pt-ovl .ot{font-size:1.15rem;font-weight:900;color:#fff;font-variant-numeric:tabular-nums;letter-spacing:.02em;text-shadow:0 1px 8px rgba(0,0,0,.4)}
      .pcard .pt-ovl .live-pill{display:inline-flex;align-items:center;gap:4px;font-size:.56rem;font-weight:800;color:#fff;background:#12b886;border-radius:99px;padding:2px 8px;margin-bottom:1px}
      .pcard .pt-ovl .live-pill .dot{width:5px;height:5px;border-radius:50%;background:#fff;animation:pcBlink 1.1s ease-in-out infinite}
      @keyframes pcBlink{0%,100%{opacity:1}50%{opacity:.25}}
      @media(prefers-reduced-motion:reduce){.pcard .pt-ovl .live-pill .dot{animation:none}}
      .pcard .pbody{padding:9px 10px 10px;display:flex;flex-direction:column;gap:6px;flex:1}
      /* ★ 제목은 항상 두 줄 자리(1.3 × 2 = 2.6em). 한 줄짜리 제목만 카드가 짧아져 아래 요소가
         카드마다 다른 높이에 서던 문제를 막는다 — 고정 슬롯의 핵심. */
      .pcard .ptitle{font-size:.82rem;font-weight:800;color:#111827;margin:0;line-height:1.3;min-height:2.6em;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
      .pcard .pmeta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:.68rem;color:#6B7280;font-weight:600}
      /* 바로참여 배지 = 시간 표기 오른쪽 */
      .pcard .pt-live{font-size:.58rem;font-weight:800;color:#0B7A5B;background:#DDF5EC;border:1px solid rgba(18,184,134,.3);border-radius:5px;padding:1px 6px}
      .pcard .pt-fee{color:#111827;font-weight:700}
      /* 참여 인원 = 게이지(시안 A) */
      .pcard .pgauge{display:flex;flex-direction:column;gap:4px;margin-top:1px}
      .pcard .pg-row{display:flex;justify-content:space-between;align-items:baseline;font-size:.66rem}
      .pcard .pg-lb{color:#6B7280;font-weight:700}
      .pcard .pg-vl{font-weight:800;font-variant-numeric:tabular-nums;color:#111827}
      /* 게이지 줄 오른쪽 = [값][작업보드]. pg-row 는 space-between 2칸이라 버튼을 세 번째
         자식으로 넣으면 값이 가운데로 밀린다 → 오른쪽 둘을 한 묶음으로 감싼다.
         ★ 이 블록은 템플릿 리터럴 안이다 — 주석에 백틱·달러중괄호를 쓰면 CSS 가 그 자리에서
           끊기고 뒤가 JS 로 파싱된다(실측: ReferenceError). */
      .pcard .pg-rt{display:flex;align-items:baseline;gap:5px;min-width:0}
      .pcard .pgwb{flex:0 0 auto;align-self:center;border:1px solid #D3DAE6;background:#fff;color:var(--rv-link,#2563EB);
        border-radius:6px;font-size:.62rem;font-weight:800;line-height:1;padding:2px 5px;white-space:nowrap;cursor:pointer}
      .pcard .pgwb:hover{background:var(--rv-paper,#EFF4FF);border-color:var(--rv-line,#A9C2F5)}
      .pcard .pgwb[disabled]{opacity:.35;cursor:default;color:#6B7280}
      .pcard .pg-vl b{color:var(--rv-link,#1b64da);font-size:.86rem}
      .pcard .pgauge.full .pg-vl b{color:#B45309}
      .pcard .pg-carry{display:inline-block;margin-right:5px;padding:1px 5px;border-radius:5px;
        background:var(--rv-paper,#EEF2FF);color:var(--rv-link,#4338CA);font-size:.62rem;font-weight:800;vertical-align:1px}
      .pcard .pg-plan{display:inline-block;margin-right:5px;padding:1px 5px;border-radius:5px;
        background:#FEF3C7;color:#92400E;font-size:.62rem;font-weight:800;vertical-align:1px}
      /* 098: 이월 보류 칩(보라 — 파란 이월·노란 조절과 색 구분) · 클릭 = 원클릭 반영 확인창 */
      .pcard .pg-hold{display:inline-block;margin-right:5px;padding:1px 6px;border-radius:5px;cursor:pointer;
        background:var(--rv-paper,#EDE9FE);color:var(--rv-link,#6D28D9);border:1px solid var(--rv-line,#DDD6FE);font-size:.62rem;font-weight:800;vertical-align:1px}
      .pcard .pg-hold:hover{background:var(--rv-fill,#DDD6FE)}
      /* 표(주문 원장) 기준 총량 칩(2단계) — observe=앰버(관측), on=빨강(실제 마감) */
      .pcard .pg-tq{display:inline-block;margin-right:5px;padding:1px 6px;border-radius:5px;
        font-size:.56rem;font-weight:800;background:#FEF3C7;color:#92400E}
      .pcard .pg-tq.on{background:#FEE2E2;color:#B91C1C}
      /* 095: 차수 구분 줄(관리자 카드 전용) — 1차 200/200 완료 · 2차 12/100 · 총 212/300 */
      .pcard .prounds{display:flex;gap:5px;flex-wrap:wrap;align-items:center;margin:4px 0 0;font-size:.62rem;color:#6B7280}
      .pcard .prounds .rchip{background:#F1F5F9;border-radius:999px;padding:1px 7px;font-weight:800;color:#334155}
      .pcard .prounds .rchip.done{background:#DCFCE7;color:#166534}
      .pcard .pg-track{height:6px;border-radius:99px;background:#EEF1F7;border:1px solid #E5E7EB;overflow:hidden}
      .pcard .pg-fill{height:100%;border-radius:99px;background:linear-gradient(90deg,#3182f6,#1b64da)}
      .pcard .pgauge.full .pg-fill{background:linear-gradient(90deg,#F59E0B,#D97706)}
      /* ═══ 관리자 전용 레이어 (리뷰어 카드에는 렌더되지 않음) ═══ */
      /* 게이지 분해: 파랑=제출확정, 빗금 주황=지금 구매 중(유효 홀드) */
      .pcard .pg-seg{height:100%}
      .pcard .pg-seg.sub{background:linear-gradient(90deg,#3182f6,#1b64da)}
      .pcard .pgauge.full .pg-seg.sub{background:linear-gradient(90deg,#F59E0B,#D97706)}
      .pcard .pg-seg.hold{background:repeating-linear-gradient(45deg,#F59E0B,#F59E0B 4px,#FBBF24 4px,#FBBF24 8px);
        animation:pcHold 1.6s ease-in-out infinite}
      @keyframes pcHold{0%,100%{opacity:1}50%{opacity:.55}}
      .pcard .pg-key{display:flex;gap:10px;font-size:.6rem;font-weight:700;color:#6B7280;font-variant-numeric:tabular-nums}
      .pcard .pg-key span{display:inline-flex;align-items:center;gap:4px}
      .pcard .pg-key i{width:7px;height:7px;border-radius:2px;display:inline-block;font-style:normal}
      .pcard .pg-key i.sub{background:var(--rv-ink,#1b64da)}
      .pcard .pgauge.full .pg-key i.sub{background:#D97706}
      .pcard .pg-key i.hold{background:#F59E0B}
      .pcard .pg-key i.zero{background:#CBD5E1}
      .pcard .pg-key b{color:#111827}
      /* 스펙 두 줄 고정: 유입방식·결제방식·총 모집 / 연결 탭 */
      .pcard .pspec{display:flex;flex-direction:column;gap:4px;min-height:38px;border-top:1px solid var(--rv-line,#F1F4FA);padding-top:7px}
      .pcard .sp-row{display:flex;align-items:center;gap:4px;min-height:17px}
      .pcard .sp-chip{font-size:.58rem;font-weight:800;border-radius:5px;padding:2px 6px;white-space:nowrap;flex-shrink:0}
      .pcard .sp-chip.flow{background:var(--rv-paper,#EEF3FD);color:var(--rv-link,#1550b8)}
      .pcard .sp-chip.pay{background:var(--rv-paper,#F3F0FE);color:var(--rv-link,#6D28D9)}
      /* 칩은 접지 않는다(요구). 폭을 넘치면 좌우로 흘러가며 전부 보이게 한다 —
         단 **넘칠 때만** 움직인다(칩 2~3개인 평상시 카드는 정지 = 시선 분산 방지). */
      .pcard .sp-chipwrap{flex:1;min-width:0;overflow:hidden}
      .pcard .sp-chips{display:flex;gap:4px;width:max-content}
      .pcard .sp-row.ovf .sp-chips{animation:pcMarquee var(--mqd,7s) ease-in-out infinite alternate}
      @keyframes pcMarquee{0%,14%{transform:translateX(0)}86%,100%{transform:translateX(var(--mqx,0px))}}
      /* 움직임을 꺼둔 사용자에겐 애니메이션 대신 손으로 밀어볼 수 있게 */
      @media(prefers-reduced-motion:reduce){
        .pcard .sp-row.ovf .sp-chips{animation:none}
        .pcard .sp-chipwrap{overflow-x:auto;scrollbar-width:none}
        .pcard .sp-chipwrap::-webkit-scrollbar{display:none}
      }
      /* 총 모집 숫자는 어떤 경우에도 밀리지 않는다 */
      .pcard .sp-tot{margin-left:auto;font-size:.61rem;font-weight:800;color:#4B5563;font-variant-numeric:tabular-nums;white-space:nowrap;flex-shrink:0;padding-left:4px}
      .pcard .sp-tot b{color:#111827}
      .pcard .sp-link{font-size:.6rem;color:var(--rv-faint,#8A93A3);font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .pcard .sp-link.warn{color:#B42318;font-weight:800}
      /* 액션 바 — 항상 카드 맨 아래(margin-top:auto)라 카드 높이가 달라도 줄이 맞는다 */
      .pcard .pact{display:flex;align-items:center;gap:4px;border-top:1px solid var(--rv-line,#F1F4FA);padding-top:8px;margin-top:auto}
      .pcard .uic{position:relative;flex:1;min-width:0;background:#F5F7FB;border:1px solid #E8ECF4;border-radius:8px;
        padding:6px 3px;font-size:.62rem;font-weight:800;color:#4B5563;cursor:pointer;font-family:inherit;text-align:center;white-space:nowrap}
      .pcard .uic:hover{background:var(--rv-paper,#EEF3FD);color:var(--rv-link,#1b64da);border-color:var(--rv-line,#CFE0FB)}
      .pcard .uic.ctrl{background:var(--rv-paper,#F3F0FE);border-color:var(--rv-line,#DED5FB);color:var(--rv-link,#6D28D9)}
      .pcard .uic.ctrl:hover{background:var(--rv-paper,#E9E2FD);border-color:var(--rv-line,#C9BAF8);color:var(--rv-link,#5B21B6)}
      /* 빨간 원 = 지각 접수(결제했는데 자리 없음) 건수. 수동확정하면 사라진다. */
      .pcard .uic .bdg{position:absolute;top:-7px;right:-6px;min-width:17px;height:17px;border-radius:99px;
        background:#EF4444;color:#fff;font-size:.58rem;font-weight:900;line-height:17px;padding:0 4px;
        box-shadow:0 1px 4px rgba(220,38,38,.45);font-variant-numeric:tabular-nums}
      .pcard .uic .lbl{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      /* [⋯] 더보기 — 폭 고정(주 버튼이 남은 폭을 나눠 갖게) */
      .pcard .uic.more{flex:0 0 auto;width:26px;padding:6px 0;font-size:.78rem;line-height:1}
      .pcard .ppub{display:flex;align-items:center;gap:5px;font-size:.61rem;font-weight:800;color:#6B7280;white-space:nowrap;padding-left:2px}
      .pcard .psw{width:30px;height:17px;border-radius:99px;background:#12b886;position:relative;flex-shrink:0;cursor:pointer}
      .pcard .psw::after{content:"";position:absolute;top:2px;left:15px;width:13px;height:13px;border-radius:50%;background:#fff;transition:left .15s}
      .pcard .psw.off{background:#CBD5E1}
      .pcard .psw.off::after{left:2px}
      /* ── [⋯] 더보기 메뉴(body 직속) — 카드의 overflow:hidden 에 잘리지 않게 밖에 그린다.
         호스트 테마가 없는 화면에도 얹히므로 색은 var() 없이 리터럴로 고정한다. ── */
      .pcmenu{position:fixed;z-index:10080;background:#fff;border:1px solid #DDE3EE;border-radius:10px;
        box-shadow:0 10px 28px rgba(15,23,42,.18);padding:5px;min-width:158px}
      .pcmenu .pcmi{display:block;width:100%;text-align:left;border:0;background:none;font-family:inherit;
        font-size:.72rem;font-weight:700;color:#2B3241;padding:8px 10px;border-radius:7px;cursor:pointer;white-space:nowrap}
      .pcmenu .pcmi:hover:not(:disabled){background:#F2F5FB;color:#1b64da}
      .pcmenu .pcmi:disabled{opacity:.45;cursor:default}
      .pcmenu .pcmrow{display:flex;align-items:center}
      .pcmenu .pcmrow .pcmi{flex:1;min-width:0}
      .pcmenu .pchelp{flex:none;width:20px;height:20px;margin:0 6px 0 2px;padding:0;border:1px solid #C7CEDB;border-radius:50%;
        background:#fff;color:#6B7280;font-family:inherit;font-size:.66rem;font-weight:800;line-height:18px;text-align:center;cursor:pointer}
      .pcmenu .pchelp:hover{border-color:var(--rv-ink,#007aff);color:var(--rv-link,#007aff);background:var(--rv-paper,#F2F8FF)}
      .pchelpov{position:fixed;inset:0;z-index:10090;background:rgba(15,23,42,.6);display:flex;align-items:center;justify-content:center;padding:24px;cursor:zoom-out}
      .pchelpov img{display:block;max-width:min(1400px,94vw);max-height:90vh;border-radius:12px;box-shadow:0 20px 50px rgba(0,0,0,.35);background:#f5f5f7;cursor:default}
      .pchelpov .pchelpx{position:absolute;top:16px;right:18px;width:34px;height:34px;border:0;border-radius:50%;background:rgba(255,255,255,.92);
        color:#1d1d1f;font-size:18px;line-height:34px;text-align:center;cursor:pointer;font-family:inherit}
      .pchelpov .pchelpfail{background:#fff;border-radius:12px;padding:22px 26px;font-size:.8rem;color:#b42318;cursor:default}
      .pcard.pc-draft{border-style:dashed;border-color:#C7CEDB;background:#FCFCFD}
      /* 삭제 모드 — 켰을 때만 선택 오버레이. 평상시 카드에는 삭제 수단이 없다(오클릭 방지) */
      .pcard.pc-del{border-color:#F7BDBD}
      .pcard .pdelpick{position:absolute;inset:0;z-index:20;background:rgba(180,35,24,.06);cursor:pointer;
        display:flex;align-items:flex-start;justify-content:flex-end;padding:10px}
      .pcard .pdelpick .box{width:26px;height:26px;border-radius:8px;background:#fff;border:2px solid #E5A9A9;
        display:flex;align-items:center;justify-content:center;font-size:.8rem;color:transparent;font-weight:900}
      .pcard.pc-picked .pdelpick{background:rgba(180,35,24,.16)}
      .pcard.pc-picked .pdelpick .box{background:#B42318;border-color:#B42318;color:#fff}
      .pcard .pbtn{display:block;text-align:center;border:none;width:100%;background:linear-gradient(135deg,#3182f6,#1b64da);color:#fff;
        font-size:.76rem;font-weight:800;border-radius:9px;padding:9px;margin-top:auto;font-family:inherit;cursor:pointer}
      .pcard .pbtn.off{background:#EEF1F7;color:#94A3B8;cursor:default}
      .pcard .pnote{font-size:.6rem;color:var(--rv-faint,#9CA3AF);text-align:center}
      .cae-ovl{position:fixed;inset:0;z-index:100000;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;padding:16px}
      .cae-box{box-sizing:border-box;background:#fff;border-radius:16px;max-width:520px;width:100%;max-height:94vh;overflow-y:auto;padding:16px 18px;box-shadow:0 8px 30px rgba(0,0,0,.25)}
      .cae-box *{box-sizing:border-box}
      .cae-box h3{font-size:.95rem;font-weight:800;color:#111827;margin:0 0 10px;display:flex;align-items:center;gap:8px}
      .cae-lb{display:block;font-size:.7rem;font-weight:800;color:#4B5563;margin:9px 0 3px}
      .cae-in{width:100%;box-sizing:border-box;border:1.5px solid #E5E7EB;border-radius:8px;padding:8px 10px;font-size:.82rem;background:#fff;color:#111827}
      .cae-g2{display:grid;grid-template-columns:1fr 1fr;gap:8px}
      .cae-btn{border:none;cursor:pointer;border-radius:9px;font-weight:800;font-size:.8rem;padding:10px 14px}
      .cae-btn.pri{background:linear-gradient(135deg,#3182f6,#1b64da);color:#fff;flex:1}
      .cae-btn.gho{background:#EEF1F7;color:#4B5563}
      .cae-note{font-size:.64rem;color:var(--rv-faint,#9CA3AF);margin-top:3px}
      .cae-toast{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:100001;   /* 결정 469: 알림은 화면 한가운데 */
        background:#111827;color:#fff;
        font-size:.8rem;font-weight:700;border-radius:10px;padding:10px 16px;max-width:86vw;box-shadow:0 4px 16px rgba(0,0,0,.3)}
      .cae-toast.err{background:#DC2626}
      /* ★ 재참여(재구매) 기간 안내 — 썸네일 하단 띠(시안 A, 사용자 확정 2026-08-24).
         우상단 채널배지·좌상단 리본을 안 건드리고, 사진도 대부분 그대로 보인다. */
      .pcard .pt-sash{position:absolute;left:0;right:0;bottom:0;z-index:5;padding:6px 8px 7px;
        display:flex;align-items:center;justify-content:center;gap:6px;text-align:center}
      .pcard .pt-sash.lock{background:linear-gradient(0deg,rgba(30,41,59,.86),rgba(30,41,59,.7))}
      .pcard .pt-sash.lock .ps-t{color:#fff;font-size:.62rem;font-weight:800}
      .pcard .pt-sash.lock .ps-d{background:rgba(255,255,255,.18);color:#fff;font-size:.58rem;font-weight:900;
        border-radius:99px;padding:1px 8px;flex-shrink:0}
      .pcard .pt-sash.ready{background:linear-gradient(0deg,rgba(11,122,91,.88),rgba(18,184,134,.72))}
      .pcard .pt-sash.ready .ps-t{color:#fff;font-size:.64rem;font-weight:900}
      /* 결정 441 — 카드 제목은 진짜 링크(길게 눌러 새 탭 · 화면 읽기 프로그램). 모양은 제목 글자 그대로, 키보드로 올 때만 테두리 */
      .pcard .ptitle a{color:inherit;text-decoration:none;display:inline}
      .pcard .ptitle a:focus-visible{outline:2px solid var(--rv-ink,#3182f6);outline-offset:2px;border-radius:4px}
      .pcard .pbtn[tabindex="-1"]:focus-visible{outline:2px solid var(--rv-ink,#3182f6);outline-offset:2px}
      /* 결정 454 — 공고 화면 머리 카드 글자·누르는 곳 하한 (남은화면 점검 B · L12·L13)
         공고 화면 머리 카드(#preCard)는 .pcards-grid 밖이라 아래 441 하한이 안 닿았다(9~10.9px 글자 · 리본·배지·「오늘 구매마감까지」 등) → 같은 값(.69rem)을 #preCard 범위로.
         리뷰어 카드 [참여하기]는 누르는 자리 40px 이상(::after · 보이는 높이는 홈 30px · 공유 목록 33px 그대로). 관리자 격자(.pc-admin)는 :not 으로 제외 — 직원 화면 불변. ★ 이 값을 낮추지 않는다(완화 금지 — 결정 454). */
      #preCard .pcard .pt-badge, #preCard .pcard .pt-ribbon, #preCard .pcard .pt-pop, #preCard .pcard .pt-ovl .ol,
      #preCard .pcard .pt-ovl .lab, #preCard .pcard .pt-ovl .live-pill, #preCard .pcard .pt-live, #preCard .pcard .pt-fee,
      #preCard .pcard .pmeta, #preCard .pcard .pg-row, #preCard .pcard .pg-lb, #preCard .pcard .pg-vl,
      #preCard .pcard .pnote, #preCard .pcard .poptchip, #preCard .pcard .ppausechip{font-size:.69rem !important}
      /* [참여하기] — 보이는 높이는 그대로(홈 30px · 공유 목록 33px · 카드가 길어지지 않게), 누르는 자리(::after)만 위아래 6px 씩 넓혀 40px 이상 */
      .pcards-grid:not(.pc-admin) .pcard .pbtn{position:relative}
      .pcards-grid:not(.pc-admin) .pcard .pbtn::after{content:"";position:absolute;left:0;right:0;top:-6px;bottom:-6px}
      /* /결정 454 */
      /* 결정 441 — 리뷰어 카드 글자 하한(모집안내 점검 M7): 9~10px 글자를 손가락으로 읽기 어렵다 → 11px(.69rem) 이상.
         ★ 관리자 격자(.pc-admin)는 :not 으로 제외 — 직원 화면 불변. 위의 기존 규칙은 그대로 두고 아래에서 덮는다(행 보기 규칙도 이긴다). */
      .pcards-grid:not(.pc-admin) .pcard .pt-badge{font-size:.69rem}
      .pcards-grid:not(.pc-admin) .pcard .pt-ribbon{font-size:.69rem}
      .pcards-grid:not(.pc-admin) .pcard .pt-pop{font-size:.69rem}
      .pcards-grid:not(.pc-admin) .pcard .pt-ovl .ol{font-size:.69rem}
      .pcards-grid:not(.pc-admin) .pcard .pt-ovl .lab{font-size:.69rem}
      .pcards-grid:not(.pc-admin) .pcard .pt-ovl .live-pill{font-size:.69rem}
      .pcards-grid:not(.pc-admin) .pcard .pt-live{font-size:.69rem}
      .pcards-grid:not(.pc-admin) .pcard .pmeta{font-size:.69rem}
      .pcards-grid:not(.pc-admin) .pcard .pg-row{font-size:.69rem}
      .pcards-grid:not(.pc-admin) .pcard .pnote{font-size:.69rem}
      .pcards-grid:not(.pc-admin) .pcard .pt-sash.lock .ps-t{font-size:.69rem}
      .pcards-grid:not(.pc-admin) .pcard .pt-sash.lock .ps-d{font-size:.69rem}
      .pcards-grid:not(.pc-admin) .pcard .pt-sash.ready .ps-t{font-size:.69rem}
      .pcards-grid:not(.pc-admin) .pcard .ppausechip{font-size:.69rem !important}
      .pcards-grid:not(.pc-admin) .pcard .poptchip{font-size:.69rem !important}
    `;
    document.head.appendChild(st);
  }

  /** 'YYYY-MM-DD'가 아닌 일반 ISO 일시 → 'M/D(요일)'(한국 날짜 · 시각은 버림).
   *  재참여 가능일은 "참여 시각 + N일"이라 시:분까지 있는데, 안내 문구엔 날짜만 필요하다. */
  function _fmtDateKo(iso) {
    const d = _kst(iso);   // ★ 결정 434 — 재참여 가능일도 한국 날짜
    if (!d) return '';
    return d.mo + '/' + d.d + '(' + _YO[d.dow] + ')';
  }

  /** 참여형 카드 1장 HTML. c = /api/campaign/list 의 참여형 행.
   *  모바일 2열 그리드용 컴팩트 카드 — 썸네일 정사각 전체노출·우상단 채널/배송 배지·
   *  바로참여는 시간 오른쪽·참여인원 게이지(A)·상태별 오버레이/푸터.
   *  모집중(시간창 안)은 썸네일 중앙 "오늘 구매마감까지" 카운트다운(cutoffAt), 오픈전은 "오픈까지"(opensAt). */
  /** ★ 결정 259: 공고 전체 품절 멈춤 — 공개 목록은 soldoutPaused(서버 스위치 반영), 관리자 목록은 원본 칸. */
  function _soldoutPaused(c) { return !!(c && (c.soldoutPaused === true || c.soldout_paused_at)); }
  /** 재참여(재구매) 기간 — 이 리뷰어의 고를 수 있는 명의(login_only 제외)가 **모두** 잠겼나.
   *  값은 서버(GET /my-repurchase-status → 화면이 c.repurchase 로 붙임)가 준다. 없으면(조회 전·옛 서버) false. */
  function _repurchaseLocked(c) {
    const accts = (c && c.repurchase && Array.isArray(c.repurchase.accounts)) ? c.repurchase.accounts : [];
    const usable = accts.filter(a => a && a.status !== 'login_only');
    return usable.length > 0 && usable.every(a => a.status === 'locked');
  }
  /** 영수증이 모두 나간 영수증 공고(결정 434) — 버튼 「마감」과 정렬이 같이 본다. 참여 일정을 못 읽은 것(receipt_schedule_unknown)은 잠깐이라 넣지 않는다. */
  function _receiptFull(c) {
    return c.state === 'soft_full' && c.stateReason !== 'receipt_schedule_unknown' && (c.stateReason === 'receipt_full' || c.work_kind === 'receipt');
  }
  /**
   * ★★ 결정 432(모집안내 점검 M3·L1) — 「지금 이 사람이 이 카드로 할 수 있는 일」 **한 곳**.
   *   'join'            지금 참여할 수 있다(서버 상태 open · 품절 멈춤 아님 · 재참여 잠금 아님)
   *   'paused'          품절로 잠시 멈춤(결정 259 — 서버 apply 가 campaign_paused 로 막는다)
   *   'repurchase_wait' 재참여 대기(모든 명의가 재참여 기간 안 — 서버 apply 가 repurchase_window 로 막는다)
   *   'closed'          끝난 공고 — 서버 상태 closed, 또는 「다시 열지 않는다」(_noResume · 결정 172)로 「모집 종료」라 그리는 카드
   *   'receipt_full'    영수증이 모두 나간 영수증 공고 — 버튼이 「마감」인 카드(취소로 영수증이 돌아오면 서버 상태가 open 이 되어 저절로 풀린다)
   *   그 밖             서버 상태 그대로(preopen · cutoff · daily_done · soft_full · closed · weekend_unpublished …)
   * 사진 위 「● 지금 구매 가능」 띠 · 아래 버튼 · 「바로참여」 표시 · 목록 정렬 등급이 **이 값 하나**를 본다 —
   * 종전엔 띠는 state 만, 버튼은 멈춤·잠금까지, 정렬은 멈춤만 봐서 한 카드가 「지금 구매 가능」+「재참여 대기 중」을 함께 말했다.
   * ★ 관리자 카드(admin)는 종전대로 서버 상태만 본다(집계 화면 — 품절은 _pauseChip 이 따로 말한다 · 직원 화면 불변).
   */
  function reviewerNow(c, o) {
    if (!c) return '';
    if (_noResume(c)) return 'closed';
    if (_receiptFull(c)) return 'receipt_full';
    const st = c.state || '';
    if (st !== 'open') return st;
    if (o && o.admin) return 'join';
    if (_soldoutPaused(c)) return 'paused';
    if (_repurchaseLocked(c)) return 'repurchase_wait';
    return 'join';
  }
  /** ★ 결정 389 — 「원본 오더 삭제됨」 한 줄(관리자 카드 · 공고 수정 창이 같은 조각을 쓴다 — 문구 사본 0).
   *  모양·글자 = 홈 작업 목록의 같은 표시(workdesk 상태 칸 · 결정 254): 빨간 굵은 작은 글자, 배경 없음.
   *  값(sod) = 서버가 **직원 응답에만** 싣는 { deletedAt } — 지운 직원 이름은 오지도 않고 그리지도 않는다.
   *  값이 없으면 '' (옛 서버·조회 실패·해당 없음 = 아무것도 그리지 않는다). */
  function _sourceOrderDeletedHtml(sod, o) {
    if (!sod) return '';
    const d = sod.deletedAt ? _kst(sod.deletedAt) : null;   // ★ 결정 434 — 한국 날짜
    const at = d ? `${d.mo}/${d.d}` : '';
    const archived = !!(o && o.archived);
    const tip = `이 공고의 원본 오더가 삭제됐습니다${at ? '(' + at + ')' : ''}. 인트라넷에서 오더를 고쳐도 더 이상 이 공고에 반영되지 않습니다`
      + (archived ? '.' : ' — 공고는 보관하기 전까지 그대로 남으니, 필요 없으면 카드 [⋯] → [📦 보관]으로 내리세요.');
    return `<span class="pt-sod" style="display:inline-block;font-size:10.5px;color:var(--bad,#b91c1c);font-weight:700" title="${_esc(tip)}">원본 오더 삭제됨</span>`;
  }
  function _pauseChip(c) {
    if (!_soldoutPaused(c)) return '';
    return `<div class="ppausechip" style="font-size:.68rem;font-weight:700;color:#B45309;background:#FEF3C7;border-radius:7px;padding:4px 8px;margin-top:6px;display:inline-block">품절로 잠시 멈춤</div>`;
  }
  // ★ 결정 525 — 포토사진 「확정 전 N장」: 올렸지만 아직 확정된 묶음에 못 든 사진(서버가 센 photoUnconfirmed · 0 이면 키가 없어 줄도 없다 · 관리자 카드만).
  function _photoChip(c) {
    const n = Number(c && c.photoUnconfirmed) || 0;
    if (!(n > 0)) return '';
    return `<div class="pphotochip" title="${_esc('업체 사진이 올라와 있지만 아직 확정된 묶음에 들어가지 않았습니다. [⋯] 또는 수정 창의 [사진 추가 · 묶음 확인]에서 묶음을 확정해야 리뷰어에게 나갑니다.')}" style="font-size:.68rem;font-weight:700;color:#B45309;background:#FEF3C7;border-radius:7px;padding:4px 8px;margin-top:6px;display:inline-block">확정 전 <b>${n}</b>장</div>`;
  }
  // 카드 옵션 요약 칩(061 2단계): 옵션 N종 + 마감/임박 힌트. 상세는 campaign.html에서 옵션별 잔여 표시.
  function _optChip(c) {
    const opts = (c && c.options) || [];
    if (!opts.length) return '';
    if (c.work_kind === 'booking') return '';   // 📅 결정 409: 예약 공고는 매장 하나 — 고를 것은 날짜(공고 화면 날짜 칸)
    if (c.work_kind === 'receipt') return '';   // 🧾 결정 434: 영수증리뷰도 매장 하나 — 남은 수는 영수증 칩이 말한다
    const open = opts.filter(o => o.status === 'open').length;
    // ★ 결정 212: 순차진행의 대기(waiting) 선택지는 마감이 아니다 — "N종 마감"에 세지 않는다.
    // ★ 결정 229: 품절로 잠시 멈춘(paused) 선택지도 마감이 아니다 — 따로 센다(담당자가 다시 열 수 있다).
    const done = opts.filter(o => o.status !== 'open' && o.status !== 'waiting' && o.status !== 'paused').length;
    const paused = opts.filter(o => o.status === 'paused').length;
    const imminent = opts.some(o => o.status === 'open' && o.remaining != null && o.remaining <= 3);
    let hint = '';
    if (open === 0 && paused > 0 && done === 0) hint = '일시 멈춤';
    else if (open === 0) hint = '전체 마감';
    else if (paused > 0) hint = paused + '종 일시 멈춤' + (done > 0 ? ' · ' + done + '종 마감' : '');
    else if (done > 0) hint = done + '종 마감';
    else if (imminent) hint = '곧 마감';
    return `<div class="poptchip" style="font-size:.68rem;font-weight:700;color:#4B5563;background:#F3F4F6;border-radius:7px;padding:4px 8px;margin-top:6px;display:inline-block">🧩 옵션 ${opts.length}종${hint ? ` · <b style="color:#B45309">${_esc(hint)}</b>` : ''}</div>`;
  }

  /** 🧹 본문 정리 필요 판정(4칸 정리 개선 ④) — 기발행 공고 스냅샷에 작업오더 원문 덤프가 남았는가.
   *  ★ 판정 = "정리 함수를 돌려보고 달라지는가" — 감지 규칙을 따로 만들면 정리(스트립)와 갈라진다.
   *    정리 함수(_woStripReviewMeta/_woPickSections)는 work-order-detail.js 소유(단일 출처)라,
   *    그 모듈이 없는 호스트(리뷰어 페이지)에선 판정하지 않는다(false = 배지 미표시, fail-soft). */
  function _campNeedsFieldCleanup(c) {
    try {
      if (typeof _woStripReviewMeta !== 'function' || typeof _woPickSections !== 'function') return false;
      // 유의사항(공고 카드 공개 칸)에 내부 라벨·상품번호·옵션:결제금액 — 원문 덤프의 지문
      const notes = String(c.notes || '');
      const notesDirty = /\[(유입방식|유입가이드|링크유입|리뷰등록 가이드|리뷰가이드)\]/.test(notes)
        || /(?:쿠팡\s*)?상품번호\s*[:：]/.test(notes) || /▶\s*옵션\s*[:：]\s*결제금액\s*◀/.test(notes);
      // 리뷰가이드: 정리해 보고 달라지면 오염(줄 수 정규화 뒤 비교 — 공백 차이 오탐 방지)
      let wd = c.work_detail;
      if (typeof wd === 'string') { try { wd = JSON.parse(wd); } catch (_) { wd = {}; } }
      const norm = t => String(t || '').replace(/<br\s*\/?>/gi, '\n').replace(/\n{3,}/g, '\n\n').trim();
      const rg = norm(wd && wd.reviewGuide);
      const rgDirty = !!rg && _woStripReviewMeta(
        _woPickSections(rg, ['리뷰등록 가이드', '리뷰가이드', '리뷰 가이드'])) !== rg;
      return notesDirty || rgDirty;
    } catch (_) { return false; }
  }

  /** 관리자 카드 하단 = 스펙 두 줄(유입방식·결제방식·총 모집 / 연결 탭) */
  function _adminSpec(c) {
    const chips = [];
    // 유입방식 — 리뷰어 화면의 [상품 페이지 열기] 노출 규칙과 **같은 기준**으로 판정한다
    //   (카드는 링크유입이라는데 리뷰어 화면엔 버튼이 없는 식의 불일치 차단).
    //   모집공고에서 고른 구조값을 최우선으로 쓴다. 유입가이드 텍스트는 링크유입에도
    //   안내문으로 들어갈 수 있으므로, 텍스트 유무로 가이드유입으로 덮어쓰지 않는다.
    let _wd = c.work_detail;
    if (typeof _wd === 'string') { try { _wd = JSON.parse(_wd); } catch (_) { _wd = null; } }
    /* ★ 저장값이 없으면 서버가 실어 준 **작업오더 폴백**을 쓴다(관리자 목록 전용 필드) —
       리뷰어 화면(work-detail)이 이미 같은 폴백을 쓰므로, 없으면 카드만 '링크유입'으로 갈렸다.
       공개 목록 응답에는 이 필드가 없어 종전 동작 그대로. */
    const inflowType = (_wd && _wd.inflowType) || c.orderInflowType || '';
    /* 신규 공고는 공통 유입가이드가 없다. 안내 텍스트의 존재 여부로 링크유입을
       추론하면 선택지 전용 가이드만 있는 공고를 링크유입으로 오표기한다.
       명시값이 없는 오래된 공고에만 종전 URL 폴백을 남긴다. */
    const isLinkInflow = inflowType === 'link' || (!inflowType && !!c.landing_url);
    // ★ 결정 333 — 상품마다 유입방식이 섞인 공고(관리자 목록이 inflowMixed 를 싣는다 · 없으면 종전 칩)
    const _unitTip = Array.isArray(c.inflowUnits) && c.inflowUnits.length   // 마우스를 올리면 상품마다 한 줄(사용자 확정 「1」)
      ? ' title="' + _esc(c.inflowUnits.map(u => `${u.name} ${u.type === 'link' ? '링크유입' : '가이드유입'}`).join('\n')) + '"' : '';
    chips.push(c.inflowMixed === true
      ? '<span class="sp-chip flow"' + _unitTip + '>가이드+링크유입</span>'
      : (isLinkInflow
        ? '<span class="sp-chip flow">링크유입</span>'
        : '<span class="sp-chip flow">가이드유입</span>'));
    // 결제·리뷰 형태 배지(공고 등록 시 고른 값) — 접지 않고 전부 노출
    (c.badges || []).forEach(b => {
      // 과거 자동 저장값인 "사진 5장+"는 실제 설정이 아닌 레거시 보조값이라 카드에 노출하지 않는다.
      if (b && String(b) !== '사진 5장+') chips.push('<span class="sp-chip pay">' + _esc(b) + '</span>');
    });
    // 레거시 공고는 작업오더 모집인원을 표시용 총정원으로 내려준다.
    // 원본 recruit_total=0은 무제한 정책값이라 여기서 덮어쓰지 않는다.
    const total = Number(c.display_recruit_total) || Number(c.recruit_total) || 0;
    // ★ 결정 240: 폴백 분자도 바로 구매(공고 참여 없이 낸 주문)까지 — 구버전 서버(칸 없음)는 종전 값.
    const done = (c.ops && Number(c.ops.totalConfirmedAll != null ? c.ops.totalConfirmedAll : c.ops.totalConfirmed)) || 0;
    const appsDone = (c.ops && Number(c.ops.totalConfirmed)) || 0;
    // ★★ 1단계(표 기준 누적): 분자 = 작업보드 표의 "채워진 줄"(archiveSuggest.filled — 서버가
    //   rowNumbering.filledSql 로 센 값 = 작업보드 게이지와 같은 판정). null/부재 = 셀 수 없음 →
    //   종전(공고 확정)으로 폴백하고 툴팁이 그 사실을 말한다(0 위장·거짓 "표 기준" 표기 금지).
    // ★ 차이(표 ≠ 공고 확정)는 외부모집·수기 입력·지각 확정 대기 신호 — 툴팁이 병기해 신호를 남긴다.
    const sug = c.archiveSuggest;
    const tf = (sug && Number.isFinite(Number(sug.filled))) ? Number(sug.filled) : null;
    const n = tf != null ? tf : done;
    const tip = tf != null
      ? `작업보드 표에 채워진 줄 ${tf}줄 (표 ${Number(sug.total) || 0}줄) · 공고를 거쳐 확정된 건 ${appsDone}명 · 바로 구매 포함 확정 ${done}명`
      : (c.ops && c.ops.totalConfirmedAll != null && c.ops.directCountable
        ? `표 기준 집계를 받지 못해 확정 기준(바로 구매 포함 ${done}명 · 그중 공고 참여 ${appsDone}명)으로 표기 중`
        : '표 기준 집계를 받지 못해 공고 확정 기준으로 표기 중(바로 구매 미포함)');
    // ★ 출처는 툴팁이 말한다 — [표] 배지는 제거(사용자 확정 2026-08-20).
    const totTxt = `<span title="${_esc(tip)}">`
      + (total > 0 ? `총 <b>${n}</b>/${total}명` : (n ? `누적 <b>${n}</b>명` : '총 <b>0</b>명'))
      + '</span>';
    /* ★★ 시트 탭 연결 표기는 그리지 않는다 (탈 구글시트 · 사용자 확정 2026-08-19).
       리뷰웹시스템은 무시트라 담당자가 시트 탭을 고를 일이 없고, 공고의 작업보드는
       접수 또는 첫 주문 때 시스템이 확보한다(`campaignWorktable.ensureCampaignWorktable`).
       "미연결 · 나중에 연결 가능"은 이제 사실이 아닌 안내라 줄 자체를 없앤다. */
    return `<div class="pspec">
      <div class="sp-row"><div class="sp-chipwrap"><div class="sp-chips">${chips.join('')}</div></div><span class="sp-tot">${totTxt}</span></div>
      </div>`;
  }

  /**
   * 칩이 카드 폭을 넘치는 줄만 골라 흘러가게 한다(넘치지 않으면 정지).
   * 이동거리를 실측해 CSS 변수로 넘기고, 거리에 비례해 시간을 잡아 속도를 일정하게 유지한다.
   * 렌더 직후 폭이 0일 수 있어(레이아웃 전) 다음 프레임에 측정한다.
   */
  function _initChipMarquee(root) {
    const scope = root || document;
    requestAnimationFrame(() => {
      scope.querySelectorAll('.pcard .sp-row').forEach(row => {
        const wrap = row.querySelector('.sp-chipwrap');
        const chips = row.querySelector('.sp-chips');
        if (!wrap || !chips) return;
        const over = chips.scrollWidth - wrap.clientWidth;
        if (over > 2) {
          row.classList.add('ovf');
          chips.style.setProperty('--mqx', '-' + over + 'px');
          // 초당 약 26px + 양끝 정지시간 — 칩이 많을수록 길게 (읽을 시간 확보)
          chips.style.setProperty('--mqd', Math.min(18, Math.max(4, over / 26 + 2.6)).toFixed(1) + 's');
        } else {
          row.classList.remove('ovf');
        }
      });
    });
  }

  /** 관리자 카드 하단 = 액션 한 줄. 삭제는 없다(헤더 삭제 모드로 분리). */
  /* 095: 차수 구분 줄(관리자 카드 전용). 차수 2개 이상일 때만(구분이 의미 있을 때) —
     진행은 확정 순서대로 1차부터 차오른다(사용자 확정 "구분 표시 + 차수별 집계"). */
  function _roundsLine(c) {
    const rs = Array.isArray(c.rounds) ? c.rounds : [];
    if (rs.length < 2) return '';
    // ★ 결정 240: 차수 진행도 바로 구매까지 센 확정 수 — 구버전 서버(칸 없음)는 종전(공고 참여만).
    const conf = (c.ops && Number(c.ops.totalConfirmedAll != null ? c.ops.totalConfirmedAll : c.ops.totalConfirmed)) || 0;
    const sharedNote = c.ops && c.ops.directShared ? ' · 공유 작업이라 바로 구매는 나눌 수 없어 공고 참여만' : '';
    let prev = 0;
    const chips = rs.map(r => {
      const cnt = Number(r.count) || 0;
      const got = Math.max(0, Math.min(cnt, conf - prev));
      prev += cnt;
      const done = cnt > 0 && got >= cnt;
      return `<span class="rchip${done ? ' done' : ''}" title="${_esc((r.startDate ? r.startDate + ' 시작' : '') + (r.label ? ' · ' + r.label : ''))}">${r.roundNo}차 ${got}/${cnt}${done ? ' 완료' : ''}</span>`;
    }).join('');
    const total = Number(c.display_recruit_total) || Number(c.recruit_total) || prev;
    return `<div class="prounds">${chips}<span title="${_esc('바로 구매 포함 확정' + sharedNote)}">총 ${conf}/${total}</span></div>`;
  }

  /** [작업보드] 바로가기(새 탭) — 관리자 카드의 게이지 줄 오른쪽.
   *  ★ 재료는 이미 카드에 있는 연결 탭(linked_*) 뿐이고, 이동은 리뷰어 로그가 쓰는 딥링크
   *    (`workdesk.html#go={s,t,g}&sso=`) 재사용이라 **서버 변경 0**이다.
   *  ★ 작업표가 아직 없는 공고는 **비활성 + 사유**(눌러도 아무 일 없는 버튼을 두지 않는다).
   *  ★ 리뷰어 카드에는 그리지 않는다 — 호출부가 admin 분기 안에서만 부른다. */
  function _worktableBtn(c) {
    const stop = 'event.stopPropagation();event.preventDefault();';
    const linked = !!(c && c.linked_sheet_id && c.linked_tab_name);
    if (!linked) {
      return '<button type="button" class="pgwb" disabled title="이 공고에 연결된 작업표가 아직 없습니다 — 접수 또는 첫 주문 때 만들어집니다">작업보드</button>';
    }
    if (!_realAdminTok()) {
      return '<button type="button" class="pgwb" disabled title="작업보드는 관리자 로그인이 필요합니다">작업보드</button>';
    }
    return `<button type="button" class="pgwb" onclick="${stop}CampCards.openWorkdesk('${_esc(c.id)}')"
      title="작업보드를 새 탭으로 열기 — ${_esc(c.linked_tab_name)}">작업보드</button>`;
  }

  function _adminActions(c) {
    const id = _esc(c.id);
    const stop = 'event.stopPropagation();event.preventDefault();';
    // 빨간 원 = 지각 접수 건수(결제했는데 자리 없음 → 수동확정 필요). 0이면 원 없음.
    const late = (c.ops && Number(c.ops.late)) || 0;
    // 📝 127: 보라 원 = 블로그 승인 대기 건수 — blog 공고에서 "반드시 눌러야 하는" 신호는 승인 대기다.
    const blogPend = (c.ops && Number(c.ops.blogPending)) || 0;
    const ruleBad = (c.ops && Number(c.ops.ruleViolations)) || 0;
    // null = 위반 수를 확인하지 못함(조회 실패) — 0 으로 꾸미지 않고 회색 "?" (칸이 없는 구버전 서버는 undefined → 표시 없음)
    const ruleUnknown = !!(c.ops && c.participation_mode && c.ops.ruleViolations === null);
    const bdg = (late > 0 ? `<span class="bdg" title="지각 접수 ${late}건 — 수동확정이 필요합니다">${late}</span>` : '')
      + (blogPend > 0 ? `<span class="bdg bdg-blog" style="background:var(--rv-ink,#7C3AED)" title="블로그 참여 신청 ${blogPend}건 — 승인 대기 중">${blogPend}</span>` : '')
      // ★ 결정 242: 주황 원 = 공고 참여 규칙에 걸린 바로 구매 수(막지 않고 표시만) — 참여 관리의 바로 구매 목록에서 확인
      + (ruleBad > 0 ? `<span class="bdg bdg-rule" style="background:#EA580C" title="규칙 위반 바로 구매 ${ruleBad}건 — [로그] → 참여 관리의 바로 구매 목록에서 확인하세요(입금 여부는 담당자가 정합니다)">${ruleBad}</span>`
        : ruleUnknown ? '<span class="bdg bdg-rule" style="background:#9CA3AF" title="규칙 위반 바로 구매 수를 확인하지 못했습니다 — 잠시 후 새로고침해 주세요">?</span>' : '');
    const on = (c.status || 'draft') === 'active';
    const pubToggle = c.archived_at
      ? '<span class="ppub" title="보관된 공고입니다 — [⋯] → [↩ 보관 해제] 후 게시할 수 있어요">보관</span>'
      : (c.status === 'closed')
      ? '<span class="ppub">마감</span>'
      : `<span class="ppub">게시<span class="psw${on ? '' : ' off'}" onclick="${stop}toggleRecruitPublish('${id}',${on ? 'false' : 'true'},this)"></span></span>`;
    // 🚫 참여 리뷰어(공고별 블랙리스트 건별 관리, 091) — apply 게이트가 있는 참여형만 의미가 있다
    //   (레거시는 카톡 신청이라 차단 지점이 없음). 모듈 미로드 화면(리뷰어 홈 등)에는 버튼을 안 그린다.
    // ★ 결정 513: 항목 옆 [?] = 이 기능이 무엇인지 그림 한 장(/docs/help/reviewer-gate-guide.png)으로 연다.
    //   [?] 는 .pcmi 가 아니다 — 메뉴의 캡처 리스너(.pcmi 클릭 = 닫기)와 항목 동작(게이트 창 열기)에 섞이지 않게 형제로 둔다.
    const gateBtn = (c.participation_mode && typeof window !== 'undefined' && window.ReviewerGate)
      ? `<div class="pcmrow"><button type="button" class="pcmi" onclick="${stop}ReviewerGate.open('${id}')" title="이 공고에 투입할 수 없는 참여자(다른 공고 참여자 등)를 정합니다">🚫 타 공고 참여자 투입금지설정</button>`
        + `<button type="button" class="pchelp" onclick="${stop}CampCards.showHelp('gate')" title="이 기능이 무엇인지 그림으로 보기" aria-label="타 공고 참여자 투입금지설정 설명 보기">?</button></div>`
      : '';
    // 📅 인원조절(095) — 날짜별 모집 인원 조절·차수(물량 추가). apply 정원 게이트가 있는 참여형만
    //   의미가 있고(레거시는 dailyQuota 미사용), 모듈 미로드 화면에는 버튼을 안 그린다(게이트와 동일 규율).
    // ★ 결정 485(Q6) — 영수증리뷰 공고는 날짜별 건수를 일정(인트라넷 리뷰오더)이 정한다 → 이 조절 버튼을 안 그린다(서버도 같은 이유로 거절)
    const planBtn = (c.participation_mode && c.work_kind !== 'receipt' && typeof window !== 'undefined' && window.CampaignDailyPlan)
      ? `<button type="button" class="pcmi" onclick="${stop}CampaignDailyPlan.open('${id}')" title="날짜별 모집 인원 조절(오늘·미래) + 차수(물량 추가) 관리">📅 날짜별 인원 조절</button>`
      : '';
    // 👁 보기 = 리뷰어가 [참여하기]를 누르면 보는 화면(작업가이드·현금영수증 안내 포함) 미리보기.
    //   마감·투입완료·게시전 공고도 [모집중 가정] 토글로 전 과정 확인 — 기존 openReviewerPreview
    //   (campaign.html?preview=1, DB write 0) 재사용이라 홀드·정원 카운터를 오염시키지 않는다.
    //   참여형만(레거시 공고는 campaign.html이 리뷰어 홈으로 리다이렉트해 막다른 길).
    const viewBtn = c.participation_mode
      ? `<button type="button" class="uic" onclick="${stop}openReviewerPreview('${id}')" title="리뷰어가 참여하면 보는 화면 확인 (마감 공고 포함 · 참여 기록 안 남음)"><span class="lbl">👁 보기</span></button>`
      : `<button type="button" class="uic" disabled title="참여형 공고만 리뷰어 화면 미리보기를 지원합니다" style="opacity:.4;cursor:default"><span class="lbl">👁 보기</span></button>`;
    // ★★ 액션 줄은 **주 버튼 3개 + [⋯]** 만 둔다(시안 C — 사용자 확정 2026-08-07).
    //   종전엔 6개를 한 줄에 욱여넣어 라벨이 잘리고 「게시」 토글과 겹쳤다(실측: 카드 244px 중
    //   토글 57px 고정 → 버튼 하나에 27px 인데 글자는 35~48px 필요 = 6개 전부 넘침).
    //   ★ 버튼이 더 늘어도 [⋯] 안으로 들어가므로 **같은 방식으로 다시 깨지지 않는다**.
    //   ★ 로그의 빨간 배지(지각 접수 = 수동확정 필요)는 주 줄에 남긴다 — 목록에서 바로 보여야 한다.
    /* 📦 130 보관/보관 해제 — 카드 주 줄이 아니라 [⋯] 안에 둔다(주 줄은 3개 고정 규율).
       ★ 보관은 되돌릴 수 있지만 리뷰어 목록·참여를 닫으므로 **확인창을 거친다**(CampCards.toggleArchive). */
    const arcBtn = c.archived_at
      ? `<button type="button" class="pcmi" onclick="${stop}CampCards.toggleArchive('${id}',false)" title="목록으로 되돌립니다(리뷰어 노출·참여가 상태값대로 복구)">↩ 보관 해제</button>`
      : `<button type="button" class="pcmi" onclick="${stop}CampCards.toggleArchive('${id}',true)" title="끝난 공고를 목록에서 내립니다 — 데이터는 그대로 남고 언제든 되돌릴 수 있어요">📦 보관</button>`;
    /* ★ 결정 508 — 오픈채팅에 올릴 모집 글을 한 번에: [신청 링크 복사](참여형 공고) · [모집 안내문 복사](블로그 공고만).
       함수는 index-recruit.js 가 갖고 있다 — 그 모듈이 없는 화면에는 버튼을 그리지 않는다(눌러도 안 되는 버튼 금지, gateBtn 과 같은 규율). */
    const _hasCopy = c.participation_mode && typeof window !== 'undefined' && typeof window.campCopyApplyLink === 'function';
    const linkBtn = _hasCopy
      ? `<button type="button" class="pcmi" onclick="${stop}campCopyApplyLink('${id}')" title="리뷰어가 이 공고에 신청하는 주소를 복사합니다 — 오픈채팅에 붙여넣기">🔗 신청 링크 복사</button>`
      : '';
    const noticeBtn = (_hasCopy && c.work_kind === 'blog')
      ? `<button type="button" class="pcmi" onclick="${stop}campCopyRecruitNotice('${id}')" title="블로그체험단 모집 글(제공·인원·진행 순서·신청 링크)을 복사합니다">📋 모집 안내문 복사</button>`
      : '';
    _ACT_MORE[c.id] = [linkBtn, noticeBtn, planBtn, gateBtn, arcBtn].filter(Boolean).join('');
    return `<div class="pact">
      <button type="button" class="uic" onclick="${stop}openRecruitModal('${id}')"><span class="lbl">✏️ 수정</span></button>
      ${viewBtn}
      <button type="button" class="uic ctrl" onclick="${stop}openCampControlById('${id}')"><span class="lbl">🧾 로그</span>${bdg}</button>
      <button type="button" class="uic more" onclick="${stop}CampCards._more('${id}',this)"
        title="더보기 — 날짜별 인원 조절 · 타 공고 참여자 투입금지설정">⋯</button>
      ${pubToggle}
    </div>`;
  }

  /* ── [⋯] 더보기 메뉴 ────────────────────────────────────────────────
     ★★ **body 직속**이어야 한다 — `.pcard` 에 `overflow:hidden` 이 걸려 있어 카드 안에 그리면
       메뉴가 통째로 잘린다(모달·오버레이를 스크롤 컨테이너 밖에 두는 레포 규율과 같은 이유).
     ★ 색은 호스트 CSS 변수에 기대지 않는다(리터럴) — 이 모듈은 테마 없는 화면에도 얹힌다. */
  var _ACT_MORE = Object.create(null);   // 공고 id → 메뉴에 들어갈 버튼 HTML
  var _menuEl = null, _menuBound = false;

  function _ensureMenu() {
    if (_menuEl && document.body.contains(_menuEl)) return _menuEl;
    _menuEl = document.createElement('div');
    _menuEl.className = 'pcmenu';
    _menuEl.style.display = 'none';
    document.body.appendChild(_menuEl);
    // ★ 항목을 고르면 메뉴를 닫는다 — 항목 onclick 이 stopPropagation 을 하므로(카드 클릭 차단)
    //    아래 document 리스너까지 못 간다 → 이 요소에 캡처 단계로 건다(항목 핸들러보다 먼저 도달).
    //    닫기는 setTimeout 으로 미뤄 항목의 동작(모달 열기 등)이 먼저 끝나게 한다.
    _menuEl.addEventListener('click', function (e) {
      var it = e.target.closest && e.target.closest('.pcmi');
      if (it && !it.disabled) setTimeout(_closeMenu, 0);
    }, true);
    if (!_menuBound) {                     // ★ 리스너는 최상위에 한 번만(열 때마다 걸면 겹쳐 쌓인다)
      _menuBound = true;
      document.addEventListener('click', function (e) {
        if (!e.target.closest || !e.target.closest('.uic.more')) _closeMenu();
      });
      document.addEventListener('keydown', function (e) { if (e.key === 'Escape') _closeMenu(); });
      // 스크롤·리사이즈 시에는 닫는다 — body 직속이라 카드를 따라 움직이지 않는다
      window.addEventListener('scroll', _closeMenu, true);
      window.addEventListener('resize', _closeMenu);
    }
    return _menuEl;
  }
  function _closeMenu() {
    if (_menuEl) { _menuEl.style.display = 'none'; _menuEl.removeAttribute('data-for'); }
  }
  function _more(id, btn) {
    var m = _ensureMenu();
    if (m.dataset.for === id && m.style.display === 'block') { _closeMenu(); return; }   // 같은 버튼 = 토글
    var items = _ACT_MORE[id] || '';
    if (!items) { _closeMenu(); return; }
    m.innerHTML = items;
    m.dataset.for = id;
    m.style.visibility = 'hidden';
    m.style.display = 'block';
    var r = btn.getBoundingClientRect(), mw = m.offsetWidth, mh = m.offsetHeight;
    // 오른쪽 끝을 버튼에 맞추되 화면 밖으로 나가지 않게, 위가 좁으면 아래로 편다
    var left = Math.max(8, Math.min(window.innerWidth - mw - 8, r.right - mw));
    var top = r.top - mh - 6;
    if (top < 8) top = Math.min(window.innerHeight - mh - 8, r.bottom + 6);
    m.style.left = left + 'px';
    m.style.top = top + 'px';
    m.style.visibility = '';
  }

  /* 결정 512(사용자 확정 2026-12-21) — 블로그 공고에 빠른 포스팅 추가금 구간표가 있으면 원고료 금액 옆에 「+α」(리뷰어 화면 전용 · 직원 카드 불변 · 금액 없으면 없음).
     조각(blog-fast-bonus.js)이 없는 옛 캐시 화면은 그냥 안 그린다. */
  function _bfbAlpha(c, admin, fee) {
    try { return (!admin && fee && window.BlogFastBonus && window.BlogFastBonus.hasTiers(c && c.blog_fast_bonus)) ? window.BlogFastBonus.alphaHtml() : ''; }
    catch (_) { return ''; }
  }

  /* ── [?] 도움말 그림(결정 513) — 메뉴 항목 옆 [?] 를 누르면 그 기능 설명 그림 한 장을 화면 위에 띄운다.
     body 직속 · 배경/✕/Esc 로 닫힘 · 그림을 못 불러오면 빈 화면 대신 그 사실을 보여 준다. */
  var _HELP_IMG = { gate: { src: '/docs/help/reviewer-gate-guide.png', alt: '타 공고 참여자 투입금지설정 — B 작업을 만들 때 A 작업 참여자는 B 작업에 참여할 수 없게 막습니다' },
    // 결정 544 — 영수증리뷰(작업표 「영수증」·「참여일자」 머리글 · 공고 창 「참여 일정」). 세로 그림이라 폭을 480 으로 둔다.
    receiptSwap: { src: '/docs/help/receipt-swap.png', w: 480, alt: '영수증이 안 된다고 할 때. 작업표의 줄에서 마우스 오른쪽 버튼을 누릅니다. 참여자가 있는 줄은 다른 영수증으로 바꾸기, 아직 빈 줄은 이 영수증 쓰지 않기, 문제가 붙은 줄은 다시 쓰기입니다. 직원은 횟수 제한이 없고 리뷰어는 같은 공고에서 한 사람당 1번 바꿀 수 있습니다.' },
    receiptSameDay: { src: '/docs/help/receipt-same-day.png', w: 480, alt: '참여한 날 바로 제출. 새 영수증 오더는 참여한 당일이 리뷰 마감입니다. 다음 날에도 리뷰가 없으면 작업표의 참여일자 칸에 미제출로 표시됩니다. 늦게 내도 받습니다. 이미 3일이나 5일로 만든 오더는 원래 마감 그대로입니다.' },
    receiptCarry: { src: '/docs/help/receipt-carry.png', w: 480, alt: '못 채운 건수 이어받기. 어떤 날 건수가 모자라면 종료일 다음 날부터 자동으로 이어받습니다. 총 건수는 그대로입니다. 주말과 공휴일도 포함하고, 하루에 받는 수는 원래 일정에서 가장 많았던 날만큼입니다. 리뷰를 안 낸 참여자도 채운 것으로 셉니다. 남은 영수증이 없으면 이어받는 날도 참여할 수 없습니다. 12월 28일 전에 모자랐던 건수는 이어받지 않습니다.' } };
  var _helpEl = null;
  function _closeHelp() {
    if (_helpEl) { _helpEl.remove(); _helpEl = null; document.removeEventListener('keydown', _helpKey, true); }
  }
  function _helpKey(e) { if (e.key === 'Escape') { e.stopPropagation(); _closeHelp(); } }
  function showHelp(key) {
    var h = _HELP_IMG[key];
    _closeMenu();
    if (!h) return;
    _injectStyles();
    _closeHelp();
    var ov = document.createElement('div');
    ov.className = 'pchelpov';
    ov.setAttribute('role', 'dialog');
    ov.setAttribute('aria-label', h.alt);
    ov.innerHTML = '<button type="button" class="pchelpx" aria-label="닫기" title="닫기 (Esc)">✕</button>';
    var img = document.createElement('img');
    img.alt = h.alt;
    if (h.w) img.style.maxWidth = 'min(' + h.w + 'px,94vw)';
    img.onerror = function () {
      var f = document.createElement('div');
      f.className = 'pchelpfail';
      f.textContent = '설명 그림을 불러오지 못했습니다 — 잠시 후 다시 눌러 주세요.';
      img.replaceWith(f);
    };
    img.src = h.src;
    ov.appendChild(img);
    ov.addEventListener('click', function (e) { if (e.target === ov || e.target.closest('.pchelpx')) _closeHelp(); });
    document.body.appendChild(ov);
    _helpEl = ov;
    document.addEventListener('keydown', _helpKey, true);
  }

  /**
   * 공고 카드. 리뷰어 홈과 관리자 모집공고가 **이 함수 하나**로 그려진다
   * (따로 만들면 두 화면이 계속 어긋나므로 단일 출처로 묶는다).
   * @param {object} c   서버 목록 응답 1건
   * @param {object} [o] { admin:true } 이면 ⭐·게이지 분해·스펙·액션 레이어가 추가된다.
   */
  function cardHtml(c, o) {
    _injectStyles();   // ★ 카드 HTML만 쓰는 호출부(관리자 목록)도 CSS를 확실히 받게 — 폭 측정(칩 흐름)이 스타일 적용 후 이뤄져야 한다
    _cacheMoCtx(c);    // 외부모집 수동제출 문맥(연결 탭) 캐시 — 카드·로그 팝업이 같은 값을 본다
    const admin = !!(o && o.admin);
    const channel = c.channel === '직접입력' ? (c.channel_custom || '') : (c.channel || '');
    let deliveryFeeMix = c.delivery_review_fee_mix;
    if (typeof deliveryFeeMix === 'string') { try { deliveryFeeMix = JSON.parse(deliveryFeeMix); } catch (_) { deliveryFeeMix = []; } }
    const feeByType = (Array.isArray(deliveryFeeMix) ? deliveryFeeMix : []).reduce((out, row) => {
      const type = row && row.type;
      const amount = Number(row && (row.reviewFee ?? row.review_fee ?? row.fee));
      if ((type === 'real' || type === 'empty') && Number.isFinite(amount) && amount >= 0) out[type] = amount;
      return out;
    }, {});
    // 혼합 배송은 하나의 금액으로 축약하지 않는다. 입금관리의 행별 산정과 같은 두 값을
    // 카드·미리보기에도 보여, 실배송/빈박스 중 어느 설정이 적용되는지 숨기지 않는다.
    const fee = Object.prototype.hasOwnProperty.call(feeByType, 'real') && Object.prototype.hasOwnProperty.call(feeByType, 'empty')
      ? `실배송 ${feeByType.real.toLocaleString()}원 · 빈박스 ${feeByType.empty.toLocaleString()}원`
      : (c.review_fee ? Number(c.review_fee).toLocaleString() + '원' : '');
    // 다시 열지 않는 공고(끝났거나 총원이 찬 공고) = 끝난 공고로 그린다(재개·오픈·다음 진행일 날짜 없음).
    const noResume = _noResume(c);
    const isClosed = c.state === 'closed' || c.status === 'closed' || noResume;
    const isPre = c.state === 'preopen' && !noResume;
    const isDaily = c.state === 'daily_done' && !noResume;
    const now = reviewerNow(c, { admin });   // ★ 결정 432 — 띠·버튼·「바로참여」가 이 값 하나를 본다
    const quota = Number(c.dailyQuota) || 0;
    const today = Number(c.todayCount) || 0;
    // ★★ 표 기준 오늘 참여(사용자 확정 2026-08-10, B안) — **관리자 카드에서만** 이 값을 쓴다.
    //   ㉮ 관리자는 작업표와 같은 숫자를 봐야 한다(지각 참여·수기 입력·외부모집분이 표엔 있는데
    //      공고엔 없어 종전 표기가 표와 어긋났다 — docs/design-participation-count-mismatch.html).
    //   ㉯ ★ **리뷰어 카드는 종전(공고 기준) 그대로** — 리뷰어에게 보이는 잔여는 실제 참여 가능
    //      자리와 같아야 한다. 표 기준으로 바꾸면 "게이지는 찼는데 참여는 되는" 상태가 생긴다
    //      (참여 허용 판정은 여전히 공고 기준이다).
    //   ★ null = 셀 수 없음(연결 탭 없음·조회 실패·구버전 백엔드) → 종전 값으로 폴백하고 툴팁이 말한다.
    // ★★ **보는 사람이 운영자일 때만** 표 기준을 쓴다 — 관리자 모집공고 탭(admin:true) +
    //   리뷰어 홈·공고 목록을 **운영 권한으로 볼 때**. 판정은 `_adminTok()`(진짜 admin_token
    //   **또는** 마스터가 지정한 공고수정 허용명단의 스코프 토큰) — `✏️ 관리자 수정` 칩이
    //   뜨는 사람과 **같은 범위**다. 종전엔 `_realAdminTok()`(진짜 토큰만)이라, 스코프 토큰으로
    //   홈을 보는 담당자에게는 표 기준이 적용되지 않아 카드만 옛 숫자로 남았다(실측 신고).
    //   ★ 일반 리뷰어(토큰 없음)에게는 종전(공고 기준) 그대로 = 카드의 잔여가 실제 참여 가능 자리와 일치.
    const _seeFilled = admin || _adminTok();
    const todayFilled = (!_seeFilled || c.todayFilled == null) ? null : (Number(c.todayFilled) || 0);
    const isFull = quota > 0 && today >= quota;
    const pct = quota > 0 ? Math.max(3, Math.min(100, Math.round((today / quota) * 100))) : 0;

    // ★ 결정 443 — 사진 주소가 있으면 <img> + 숨은 대체 칸(실패하면 .pthumb.pt-miss 가 켠다), 아예 없으면 같은 회색 칸 + 같은 쇼핑백 그림(글자 없음).
    //   종전엔 사진 없음 = 🛍️ 이모지(기기마다 모양이 다름)였고 못 불러온 사진은 설명 없는 빈 칸 + 깨진 아이콘이었다.
    const thumbInner = c.thumbnail_url
      ? `<img class="pt-img"${_ptImgAttrs(c.thumbnail_url)} alt="" width="400" height="400" loading="lazy" decoding="async"><div class="pt-fb">${_FB_ICO}<span class="fb-t">사진을 불러오지<br>못했어요</span></div>`
      : `<div class="pt-ph">${_FB_ICO}<span class="fb-t">사진 없는 공고</span></div>`;
    const thumbCls = (c.thumbnail_url && _thumbDead[c.thumbnail_url] ? ' pt-miss' : '');
    // 인기상품만 관리자에게 ON/OFF로 제공한다. 별표 우선노출은 제거됐다.
    const popToggle = c.participation_mode && (admin || _realAdminTok())
      ? `<button type="button" class="pt-pop-toggle${c.is_popular === true ? ' on' : ''}" title="${c.is_popular === true ? '인기 설정 해제' : '인기 설정'}"
          onclick="event.stopPropagation();event.preventDefault();CampCards.togglePopular('${_esc(c.id)}', ${c.is_popular !== true})">🔥 ${c.is_popular === true ? 'ON' : 'OFF'}</button>`
      : '';
    // 🧾 현금영수증 대상 배지(D안 ① — 참여 전 인지). 서버가 연결 탭 income_type으로 판정한
    //   cashReceiptRequired === true 일 때만(필드 부재 = 구버전 백엔드/조회 실패 → 배지 없음).
    const crChip = c.cashReceiptRequired === true ? `<span class="pt-badge cr">🧾 현금영수증</span>` : '';
    // 📝 127: 블로그체험단 배지 — 서버가 준 work_kind 정확 일치(빈 값·필드 부재 = 리뷰 = 배지 없음)
    const isBlogCard = c.work_kind === 'blog';
    const blogChip = isBlogCard ? `<span class="pt-badge" style="background:var(--rv-ink,#7C3AED);color:#fff">📝 블로그</span>`
      // 💬 결정 321: Q&A체험단 배지(확정 2) — 같은 자리·같은 규칙(정확 일치)
      : c.work_kind === 'qna' ? `<span class="pt-badge" style="background:var(--rv-ink,#1b64da);color:#fff">Q&amp;A</span>`
      // 📅 결정 409: 네이버예약리뷰 배지 — 같은 자리·같은 규칙(정확 일치)
      : c.work_kind === 'booking' ? `<span class="pt-badge" style="background:#03C75A;color:#fff">📅 네이버 예약</span>`
      // 🧾 결정 434: 영수증리뷰 배지 + 남은 영수증(서버 receiptLeft = 아직 아무에게도 안 간 장 · 숫자만)
      : c.work_kind === 'receipt' ? `<span class="pt-badge" style="background:#0f766e;color:#fff">🧾 영수증리뷰</span>${typeof c.receiptLeft === 'number' && Number.isFinite(c.receiptLeft) ? `<span class="pt-badge" style="background:#ecfdf5;color:#065f46">영수증 ${Number(c.receiptLeft)}장 남음</span>` : ''}` : '';
    const badges = (channel || c.delivery_type || crChip || blogChip)
      ? `<div class="pt-badges">${blogChip}${channel ? `<span class="pt-badge ch">${_esc(channel)}</span>` : ''}${c.delivery_type ? `<span class="pt-badge dl">${_esc(_dlBadge(c.delivery_type))}</span>` : ''}${crChip}</div>`
      : '';
    const isDraft = admin && (c.status || 'draft') === 'draft';
    // 오늘 마감 카드는 썸네일 가운데 카운트다운 오버레이가 같은 말을 하므로 리본을 겹치지 않는다
    const dailyOverlay = isDaily && !!c.reopensAt;
    const ribbon = isDraft ? `<span class="pt-ribbon draftr">임시저장</span>`
                 : (isDaily && !dailyOverlay) ? `<span class="pt-ribbon done">오늘 마감</span>`
                 : isClosed ? `<span class="pt-ribbon closedr">모집 종료</span>` : '';
    // 리뷰어 홈에서만 쓰는 인라인 수정 칩 — 관리자 페이지는 하단 액션 바에 [수정]이 있어 불필요
    const editChip = (!admin && _adminTok())
      ? `<button type="button" class="peditchip" onclick="event.stopPropagation();event.preventDefault();CampCards.openAdminEdit('${_esc(c.id)}')">✏️ 관리자 수정</button>`
      : '';
    // 🧾 외부모집 수동제출 칩(리뷰어 홈 참여형 카드) — 카톡으로 모집한 외부 리뷰어의 구매양식을
    //   관리자가 그 자리에서 대리 제출한다. **진짜 admin_token 보유자에게만** 보여준다:
    //   리뷰어앱 공고수정 스코프 토큰(via:'reviewer_campaign')은 /api/manual-order/* 에 도달할 수
    //   없어(403) 버튼을 보여주면 막다른 길이 된다(별표 칩과 같은 규율).
    //   ★ 수동제출 모듈(window.ManualOrder)을 싣는 화면에서만 — 옛 입구(/api/manual-order)는 결정 186 54번에서
    //     제거돼 모듈은 리뷰웹시스템[3버전](/api/trackb/manual-order 재기준)만 싣는다. 리뷰어 홈·공고 상세엔 칩 없음.
    const moChip = (!admin && c.participation_mode && _realAdminTok() && window.ManualOrder)
      ? `<button type="button" class="pmochip" onclick="event.stopPropagation();event.preventDefault();CampCards.openManualOrder('${_esc(c.id)}')">🧾 외부모집 수동제출</button>`
      : '';
    // ★ 064: [인기!] 배지 — 관리자가 인기 설정한 공고(최근 1일 일반 제출완료 1건당 1건 참여 조건)
    const popBadge = c.is_popular === true ? `<span class="pt-pop">🔥 인기!</span>` : '';
    // ★ 085: 리뷰어 미노출(내부 테스트) 배지 — 관리자 화면에서만. 리뷰어 응답엔 이 필드가 없어
    //   렌더될 일이 없지만, admin 분기로 한 번 더 못 박는다(공개 뷰에 관리 레이어 유출 금지 규율).
    const hidBadge = (admin && c.reviewer_hidden === true)
      ? `<span class="pt-pop" style="background:#475569">🧪 리뷰어 숨김</span>` : '';
    // 🧹 본문 정리 필요(4칸 정리 개선 ④) — 기발행 공고의 유의사항/리뷰가이드에 작업오더 원문
    // 덤프가 남아 있으면 관리자에게만 표시. 수정 모달을 열면 같은 감지가 [🧹 정리]를 띄운다.
    const cleanBadge = (admin && _campNeedsFieldCleanup(c))
      ? `<span class="pt-pop" style="background:#B45309" title="유의사항·리뷰가이드에 작업오더 원문이 남아 있어요 — 수정 모달에서 🧹 정리">🧹 본문 정리</span>` : '';
    /* ★ 130: 보관(폐기) 표기 — 관리자 화면에서만(리뷰어 응답엔 archived_at 이 실리지 않고,
       보관된 공고는 애초에 공개 목록에서 빠진다). admin 분기로 한 번 더 못 박는다. */
    const arcBadge = (admin && c.archived_at)
      ? `<span class="pt-pop" style="background:#334155" title="보관된 공고 — 리뷰어 목록·참여가 모두 닫혔습니다. [⋯] 에서 되돌릴 수 있어요">📦 보관됨</span>` : '';
    /* 📦 보관 제안 — **작업표의 모든 줄이 채워졌을 때만**(사용자 확정 2026-08-19).
       ★ 자동으로 보관하지 않는다. 제안은 배지까지이고 실행은 사람이 [⋯] → [보관]을 누른다.
       ★ 판정 불가(archiveSuggest 없음·조회 실패)는 아무 말도 하지 않는다(0/0 을 "다 찼다"로 읽지 않는다). */
    const sug = admin && !c.archived_at && c.archiveSuggest && c.archiveSuggest.full === true ? c.archiveSuggest : null;
    const arcSuggestBadge = sug
      ? `<span class="pt-pop" style="background:#0F766E" title="작업표 ${sug.filled}/${sug.total}줄이 모두 채워졌습니다 — 모집이 끝났다면 [⋯] → [📦 보관]">📦 보관 제안</span>` : '';
    const topleft = (popToggle || ribbon || popBadge || hidBadge || cleanBadge || arcBadge || arcSuggestBadge)
      ? `<div class="pt-topleft">${popToggle}${arcBadge}${arcSuggestBadge}${hidBadge}${cleanBadge}${popBadge}${ribbon}</div>` : '';
    // 둘 다 있을 때만 한 줄로 묶는다(서로 자리를 비켜 준다). 하나뿐인 카드는 묶지 않는다. 썸네일 밖(.pcard 바로 아래)에 둔다 — 행 보기에서 제목 위 칸에 흐름으로 놓기 위해서(카드 보기는 .pcard 기준으로 떠 있어 자리가 같다). 적는 순서(배지 → 왼쪽 표시)는 종전대로 — 행 보기에서 위에 놓이는 쪽이 바뀌지 않게, 왼쪽 자리는 CSS order 가 정한다.
    const tops = (topleft && badges) ? `<div class="pt-top">${badges}${topleft}</div>` : badges + topleft;

    // 오버레이: 오픈 전(회색·오픈까지) / 모집 중 시간창(라이브·오늘 구매마감까지)
    /* ★ 주말 미게시(104) — 썸네일에 "재개까지" 카운트다운. 종전에는 이 상태에서 오버레이가 통째로
       사라져, 금요일에 본 "(토) 다시 오픈"이 토요일엔 아무 표기 없이 없어졌다(사용자 신고 ③).
       재개일(resumesOn/resumesAt)은 서버가 apply 게이트와 같은 판정으로 계산한 값을 그대로 쓴다. */
    const weekendUnpublished = c.stateReason === 'weekend_unpublished' && !noResume;
    let overlay = '';
    if (weekendUnpublished && c.resumesAt) {
      const wkLab = _fmtMD(c.resumesOn) ? _fmtMD(c.resumesOn) + ' 재개' : _fmtOpenLabel(c.resumesAt);
      overlay = `<div class="pt-ovl pre"><span class="ol">${_esc(_closedLabel(c))}</span><span class="ot" data-camp-countdown="${_esc(c.resumesAt)}">--:--:--</span><span class="ol">${_esc(wkLab)}</span></div>`;
    } else if (c.stateReason === 'rest_day' && c.opensAt && !noResume) {
      // 휴무일(주말·공휴일·다음 블록 대기) — 다음 진행일까지 카운트다운
      overlay = `<div class="pt-ovl pre"><span class="ol">다음 진행일까지</span><span class="ot" data-camp-countdown="${_esc(c.opensAt)}">--:--:--</span><span class="ol">${_esc(_fmtMD(c.nextWorkDate) || _fmtOpenWhen(c.opensAt))} 오픈</span></div>`;
    } else if (isPre) {
      overlay = `<div class="pt-ovl pre"><span class="ol">오픈까지</span><span class="ot" data-camp-countdown="${_esc(c.opensAt || '')}">--:--:--</span><span class="ol">${c.opensAt ? _esc(_fmtOpenLabel(c.opensAt)) : ''}</span></div>`;
    } else if (isDaily && c.reopensAt) {
      // 오늘 마감 = 썸네일을 덮어 회색으로 낮추고 가운데에 다시 열릴 때까지를 흰 글씨로 센다.
      // ★ 기준은 `reopensAt`(다음 오픈) — `opensAt`은 **오늘의** 오픈 시각이라 이미 지났다(카운트다운 0 고착).
      overlay = `<div class="pt-ovl pre"><span class="ol">오늘 마감</span><span class="ot" data-camp-countdown="${_esc(c.reopensAt)}">--:--:--</span><span class="ol">${_esc(_fmtOpenWhen(c.reopensAt))} 다시 오픈</span></div>`;
    } else if (now === 'join' && c.cutoffAt) {
      // ★ 결정 432: 품절 멈춤·재참여 대기 카드엔 「지금 구매 가능」 띠를 그리지 않는다(아래 버튼과 같은 말 — 한 카드 한 말).
      // 💬 결정 321: Q&A 는 구매가 없다 — 같은 카운트다운, 말만 "참여·신청"
      overlay = `<div class="pt-ovl now"><span class="live-pill"><span class="dot"></span>${(c.work_kind === 'qna' || c.work_kind === 'booking' || c.work_kind === 'receipt') ? '지금 참여 가능' : c.work_kind === 'blog' ? '지금 신청 가능' : '지금 구매 가능'}</span><span class="lab">${(c.work_kind === 'qna' || c.work_kind === 'booking' || c.work_kind === 'receipt' || c.work_kind === 'blog') ? '오늘 신청마감까지' : '오늘 구매마감까지'}</span><span class="ot" data-camp-countdown="${_esc(c.cutoffAt)}">--:--:--</span></div>`;
    }

    // ★ 재참여(재구매) 기간 안내(사용자 확정 2026-08-24) — 리뷰어 개인별. 관리자 카드는 집계
    //   화면이라 "내 참여 이력" 개념이 안 맞아 렌더하지 않는다. 서버 apply 게이트(같은 판정 —
    //   utils/repurchaseGuard)와 어긋나지 않게, 값은 항상 서버(GET /my-repurchase-status)가 준다.
    //   ★ c.repurchaseStatus 가 없으면(조회 전·평소 카드·구버전 백엔드) 아무것도 안 그린다.
    const repAccounts = (c.repurchase && Array.isArray(c.repurchase.accounts)) ? c.repurchase.accounts : [];
    // 타계정 로그인에서 형제 명의는 서버가 login_only로 내린다. 카드 잠금/안내 계산에서도
    // 선택 불가능한 형제 명의를 제외하고 실제 로그인 명의만 본다.
    const repUsable = repAccounts.filter(a => a && a.status !== 'login_only');
    const repReady = repUsable.filter(a => a.status === 'ready');
    const repLocked = repUsable.filter(a => a.status === 'locked');
    const repUnknown = repUsable.filter(a => a.status === 'unknown');
    let repurchaseSash = '';
    const repurchaseLocked = !admin && _repurchaseLocked(c);   // 판정은 reviewerNow 와 같은 함수(사본 0)
    if (!admin && repReady.length) repurchaseSash = `<div class="pt-sash ready"><span class="ps-t">✅ ${(repReady[0].type === 'sub' ? '타계정 ' : '본계정 ') + _esc(repReady[0].displayName || '')}로 재참여 가능</span></div>`;
    else if (!admin && repUnknown.length) repurchaseSash = '<div class="pt-sash lock"><span class="ps-t">타계정 참여 시 재참여 이력 확인</span></div>';
    else if (repurchaseLocked) {
      // 모든 명의가 잠겼다면 그중 가장 먼저 풀리는 명의의 시각을 안내한다.
      const d = repLocked.map(a => a.availableFrom).filter(Boolean)
        .sort((a, b) => new Date(a).getTime() - new Date(b).getTime())[0];
      const dLeft = Math.max(0, Math.ceil((new Date(d).getTime() - _now()) / 86400000));
      repurchaseSash = `<div class="pt-sash lock"><span class="ps-t">${_esc(_fmtDateKo(d))} 재참여 가능</span><span class="ps-d">D-${dLeft}</span></div>`;
    }

    const timeTxt = (c.opensAt && c.closesAt) ? _fmtHM(c.opensAt) + '~' + _fmtHM(c.closesAt)
                  : (c.time_range ? c.time_range : (c.participation_mode && !c.opensAt && c.work_kind !== 'receipt' && c.work_kind !== 'booking' ? '자율주문' : ''));   // ★ 결정 455(L2) — 영수증·예약은 주문이 없는 종류라 「자율주문」을 붙이지 않는다
    const timeIcon = (c.opensAt && c.closesAt) ? '🕑' : '⏱';

    // 비관리자 게이지 — 관리자 계정으로 보는 중이면 표 기준 숫자로 그린다(작업보드 툴바와 동기화).
    //   ★ todayFilled 는 위에서 이미 관리자 게이트를 통과한 값이라, 일반 리뷰어에겐 항상 null = 종전 동작.
    const pubN = (todayFilled != null) ? todayFilled : today;
    const pubFull = quota > 0 && pubN >= quota;
    const pubPct = quota > 0 ? Math.max(3, Math.min(100, Math.round((pubN / quota) * 100))) : 0;
    let gauge = (!isPre && !isClosed && quota > 0)
      ? `<div class="pgauge${pubFull ? ' full' : ''}"${todayFilled != null ? ` title="작업표에 오늘 채워진 줄 ${pubN}명 / 오늘 정원 ${quota}명 · 공고를 거쳐 확정된 건 ${today}명"` : ''}><div class="pg-row"><span class="pg-lb">오늘 모집</span><span class="pg-vl"><b>${pubN}</b> / ${quota}명${isDaily ? ' 완료' : ''}</span></div><div class="pg-track"><div class="pg-fill" style="width:${pubPct}%"></div></div></div>`
      : '';
    if (admin) {
      // [작업보드] 바로가기 — 게이지 유무·상태와 무관하게 **같은 자리**에 둔다(두 갈래 공용 조각)
      const wbBtn = _worktableBtn(c);
      // 관리자 게이지 = 같은 자리에 확정/진행중을 나눠 담는다(리뷰어는 단색 1구간).
      //   진행중 = 유효 홀드 = 지금 15분 타이머를 안고 구매 중인 사람 → 가장 시간에 민감한 값.
      const holdNow = (c.ops && Number(c.ops.holdNow)) || 0;
      // ★★ 칩(이월·조절·보류)은 게이지 유무와 **무관하게 먼저** 만든다 — 종전엔 오늘 정원이 0인
      //   카드(휴무일·일정 종료·총원 충족·0명 조절)가 자리표시자로 통째로 대체되면서 이 칩들이
      //   함께 사라져, 그 공고의 이월·보류가 화면 어디에도 안 보였다(사용자 신고 2026-08-07).
      // ★ 오픈 전·게시 전은 오늘 집계 자체가 없으므로 칩을 만들지 않는다(없는 숫자 표시 금지).
      const showChips = !isPre && !isDraft;
      // ★ 066: 전일 미달분 이월로 오늘 한도가 늘어난 경우 그 사실을 표시한다.
      //   안 보이면 "일건수를 20으로 저장했는데 25로 뜬다"가 버그로 오해된다.
      const carry = showChips ? (Number(c.carryAdded) || 0) : 0;
      const carryTip = carry > 0
        ? `<span class="pg-carry" title="전일까지 못 채운 ${carry}명이 오늘로 이월됐습니다. 오늘 다 채우면 내일은 원래 한도로 돌아갑니다.">+${carry} 이월</span>`
        : '';
      // ★ 095: 오늘이 명시 조절일이면 "이월"이 아니라 "조절"로 말한다 — 안 보이면
      //   "일건수 40인데 왜 20으로 뜨지"가 버그로 오해된다(서버가 조절일엔 carryAdded=0).
      // ★ "기본"은 그 공고의 평소 그날 인원 — 시트 일정 공고는 시트 행 수(todayBaseline)이지
      //   daily_limit 이 아니다(둘은 무관해서 툴팁이 거짓말이 된다).
      const baseN = (c.todayBaseline != null) ? Number(c.todayBaseline) : (Number(c.daily_limit) || 0);
      const planTip = (showChips && c.planAdjusted === true)
        ? `<span class="pg-plan" title="오늘 모집 인원이 ${Number(c.todayPlanned) || 0}명으로 조절되어 있습니다(기본 ${baseN}명) — [📅 인원]에서 변경">조절</span>`
        : '';
      // ★ 098: 이월 보류 칩 — 누르면 원클릭 반영 확인창(모듈 있을 때만 클릭 가능).
      //   carryHeld null = 계산 불가 → 칩 미표시(0으로 위장 금지 — 시안 확정).
      const heldN = (showChips && c.carryMode === 'hold' && c.carryHeld != null) ? Number(c.carryHeld) : null;
      const holdTip = (heldN !== null && heldN > 0)
        ? ((typeof window !== 'undefined' && window.CampaignDailyPlan)
          ? `<span class="pg-hold" onclick="event.stopPropagation();event.preventDefault();CampaignDailyPlan.quickApplyHeld('${_esc(c.id)}')" title="보류된 이월 ${heldN}명 — 누르면 오늘 정원에 반영할지 물어봅니다 (세부 선택은 [📅 인원])">⏸ 보류 ${heldN}</span>`
          : `<span class="pg-hold" title="보류된 이월 ${heldN}명 — 반영은 관리자 화면 [📅 인원]에서">⏸ 보류 ${heldN}</span>`)
        : '';
      // ★ 표(주문 원장) 기준 총량(2단계) — 서버 payload 가 있을 때만 그린다(없으면 한 글자도
      //   안 그린다 = 구버전 백엔드·조회 실패에서 "표 기준 적용 중"이라는 거짓 표시 금지).
      const tq = c.tableQuota;
      const tqChip = (showChips && tq && tq.wouldClose)
        ? (tq.mode === 'on'
          ? `<span class="pg-tq on" title="주문 원장 ${Number(tq.orders) || 0}건이 총모집을 채워 표 기준으로 마감 중입니다. 상태 저장이 아니라 주문이 줄면 자동 재오픈됩니다(게시 토글 무관).">표 기준 마감</span>`
          : `<span class="pg-tq" title="관측 모드: 표 기준을 켜면 이 공고는 마감됩니다(주문 원장 ${Number(tq.orders) || 0}건 ≥ 총모집). 지금은 표시만 하고 참여는 막지 않습니다.">표 기준이면 마감</span>`)
        : '';
      const chips = `${tqChip}${holdTip}${planTip}${carryTip}`;
      if (quota > 0 && !isPre) {
        const confirmedN = Math.max(0, today - holdNow);     // todayCount = 제출확정 + 유효홀드
        // 표기 숫자 = 표 기준(있으면). 게이지 채움·완료 판정도 같은 값을 따라간다(숫자와 색이 어긋나지 않게).
        const shownN = (todayFilled != null) ? todayFilled : confirmedN + holdNow;
        const shownFull = quota > 0 && shownN >= quota;
        const subPct = Math.min(100, Math.round((shownN / quota) * 100));
        const holdPct = Math.min(100 - subPct, Math.round((holdNow / quota) * 100));
        // ★ 차이(표 ≠ 공고 확정)는 지각 참여 확정 대기·수기 입력 신호다 — 표기를 표 기준으로 바꿔도
        //   그 신호를 잃지 않게 툴팁으로 남긴다(칩을 하나 더 만들면 좁은 카드가 넘친다).
        const gapTip = (todayFilled != null)
          ? `작업표에 오늘 채워진 줄 ${shownN}명 / 오늘 정원 ${quota}명`
            + (shownN !== confirmedN ? ` · 공고를 거쳐 확정된 건 ${confirmedN}명 — 차이 ${Math.abs(shownN - confirmedN)}명은 지각 참여 확정 대기 또는 수기 입력일 수 있습니다` : '')
          : `공고 기준(표 기준으로 세지 못했습니다) — 확정 ${confirmedN}명 · 진행중 ${holdNow}명`;
        gauge = `<div class="pgauge${shownFull ? ' full' : ''}" title="${_esc(gapTip)}">
          <div class="pg-row"><span class="pg-lb">${isDaily ? '오늘 모집' : '오늘 모집'}</span><span class="pg-rt"><span class="pg-vl">${chips}<b>${shownN}</b> / ${quota}명${shownFull ? ' 완료' : ''}</span>${wbBtn}</span></div>
          <div class="pg-track"><div class="pg-seg sub" style="width:${subPct}%"></div>${holdPct > 0 ? `<div class="pg-seg hold" style="width:${holdPct}%"></div>` : ''}</div>
          <div class="pg-key"><span><i class="sub"></i>${todayFilled != null ? '표' : '확정'} <b>${shownN}</b></span><span><i class="${holdNow > 0 ? 'hold' : 'zero'}"></i>진행중 <b>${holdNow}</b></span></div>
        </div>`;
      } else {
        // 오늘 집계가 없는 공고도 **자리는 지킨다**(카드 높이 일관) + **왜 없는지 사실대로 말한다**
        //   — 종전엔 게시된 공고에도 "게시 전"이라고 적어 미게시로 오해됐다.
        const z = _zeroQuotaNote(c, isPre, isDraft);
        gauge = `<div class="pgauge">
          <div class="pg-row"><span class="pg-lb">오늘 모집</span><span class="pg-rt"><span class="pg-vl">${chips}<span style="color:var(--rv-faint,#B6BDC9)">${z.label}</span></span>${wbBtn}</span></div>
          <div class="pg-track"></div>
          <div class="pg-key"><span style="color:var(--rv-faint,#B6BDC9)">${z.desc}</span></div>
        </div>`;
      }
    }

    // 시트 일정(063) 파생 표기: 휴무일이면 다음 진행일, 마감일 경과면 일정 종료
    const restDay = c.stateReason === 'rest_day' && !noResume;
    const ended = c.stateReason === 'schedule_ended';
    let footer = '';
    if (now === 'paused') {
      // ★ 결정 259: 서버(apply 게이트)가 막는다 — 버튼도 그 사실을 보여준다(열려 보이는데 눌러도 거부 금지).
      footer = `<button type="button" class="pbtn off">품절로 잠시 멈춤</button><div class="pnote">다시 열리면 참여할 수 있어요</div>`;
    } else if (now === 'repurchase_wait') {
      // ★ 참여는 실제로 서버(apply 게이트)에서 막히므로, 버튼도 그 사실을 보여준다 —
      //   안 그러면 "카드는 열려 보이는데 눌러도 거부"라는 헷갈리는 상태가 된다.
      footer = `<button type="button" class="pbtn off">재참여 대기 중</button><div class="pnote">재참여 가능일 이후 다시 참여할 수 있어요</div>`;
    } else if (now === 'join') footer = isBlogCard
      ? `<button type="button" class="pbtn go">신청하기</button><div class="pnote">블로그 주소 제출 → 관리자 승인 후 구매 진행</div>`
      : c.work_kind === 'qna'
        ? `<button type="button" class="pbtn go">참여하기</button><div class="pnote">구매 없음 · 문의 등록 후 캡처 제출</div>`
        : c.work_kind === 'booking'
          ? `<button type="button" class="pbtn go">참여하기</button><div class="pnote">날짜 골라 네이버 예약 · 방문 후 리뷰</div>`
          : c.work_kind === 'receipt'
            ? `<button type="button" class="pbtn go">참여하기</button><div class="pnote">참여하면 영수증 1장 · 매장 방문 후 영수증 리뷰</div>`
            : `<button type="button" class="pbtn go">참여하기</button>`;
    else if (weekendUnpublished) footer = `<button type="button" class="pbtn off">${_esc(_closedLabel(c))}</button><div class="pnote">${_esc(c.stateMessage || (_closedLabel(c) + ' · 다음 진행일 재개'))}</div>`;
    // 🧾 결정 485 — 영수증 참여 일정: 오늘이 일정에 없음 / 오늘 한도가 참 / 일정을 못 읽음(서버 stateReason 그대로 · 화면이 날짜를 새로 판정하지 않는다)
    else if (c.work_kind === 'receipt' && c.stateReason === 'receipt_schedule_unknown') footer = `<button type="button" class="pbtn off">참여 일정 확인 중</button><div class="pnote">잠시 뒤 다시 확인해 주세요</div>`;
    else if (c.work_kind === 'receipt' && (restDay || c.stateReason === 'receipt_day_full')) {
      const nx = _fmtMD(c.nextWorkDate);
      footer = `<button type="button" class="pbtn off">${restDay ? '오늘은 참여일이 아니에요' : '금일 완료'}</button><div class="pnote">${nx ? '다음 참여일 ' + _esc(nx) : '일정이 모두 끝났어요'}</div>`;
    }
    else if (c.state === 'cutoff') footer = `<button type="button" class="pbtn off">오늘 마감</button><div class="pnote">진행 중인 분은 ${_fmtHM(c.closesAt)}까지 제출</div>`;
    else if (ended) footer = `<button type="button" class="pbtn off">모집 종료</button><div class="pnote">${_esc(_fmtMD(c.endDate))} 일정이 끝났어요</div>`;
    else if (restDay) footer = `<button type="button" class="pbtn off">오늘은 진행 없음</button><div class="pnote">${c.nextWorkDate ? '다음 진행일 ' + _esc(_fmtMD(c.nextWorkDate)) : '다음 진행일 안내 예정'}</div>`;
    // ★ '내일'을 문구에 박아 두면 주말 제외·0명 조절 공고에서 거짓이 된다 — reopensAt(서버 판정) 우선. null = 다시 여는 날이 없다(일정 마지막 날 · 총원 충족) → 날짜 줄을 그리지 않는다. 값 자체가 없으면(옛 서버) 종전 문구.
    else if (isDaily) footer = `<button type="button" class="pbtn off">오늘 마감</button>${c.reopensAt === null ? '' : `<div class="pnote">${c.reopensAt ? _esc(_fmtOpenLabel(c.reopensAt)) : (c.opensAt ? '내일 ' + _fmtHM(c.opensAt) + ' 오픈' : '내일 다시 오픈')}</div>`}`;
    else if (_receiptFull(c)) footer = `<button type="button" class="pbtn off">마감</button><div class="pnote">영수증이 모두 나갔어요</div>`;   // 🧾 결정 434
    else if (c.state === 'soft_full') footer = `<button type="button" class="pbtn off">잔여 대기 중</button><div class="pnote">자리가 나면 다시 열려요</div>`;   // 결정 441(L2): 무엇을 기다리는지

    // ★ 결정 441(M7): 카드 안 단추(리뷰어 카드만)는 화면 읽기 프로그램이 「참여하기 단추」만 줄줄이 읽지 않게 공고 제목을 이름에 넣고,
    //   탭 키 순서는 제목 링크가 맡는다(같은 곳으로 가는 단추까지 서면 카드마다 두 번 선다). 눌러서 가는 동작은 종전(카드 전체 클릭) 그대로.
    if (!admin && footer) {
      const _ttl = _esc(c.title || '(제목 없음)');
      footer = footer.replace(/<button type="button" class="(pbtn [a-z]+)">([^<]*)<\/button>/g,
        (m, cls, label) => `<button type="button" class="${cls}" tabindex="-1" aria-label="${label} — ${_ttl}">${label}</button>`);
    }

    if (admin) {
      // 관리자: 카드 본문을 눌러도 이동하지 않는다(작업은 하단 액션 바로 명시적으로).
      //   삭제 모드일 때만 카드 전체가 선택 대상이 된다.
      const picked = !!(o && o.picked);
      const delMode = !!(o && o.delMode);
      const delOvl = delMode
        ? `<div class="pdelpick" onclick="event.stopPropagation();toggleRecruitDelPick('${_esc(c.id)}')"><span class="box">✓</span></div>`
        : '';
      // ★ 결정 389: 원본 오더가 지워진 공고 — 제목 바로 아래 한 줄(값이 없으면 한 글자도 그리지 않는다 · 관리자 카드에서만)
      const sodHtml = _sourceOrderDeletedHtml(c.sourceOrderDeleted, { archived: !!c.archived_at });
      // 임시저장은 '종료'가 아니라 작업 중인 공고 — 흑백 처리하면 리본·미연결 경고가 안 읽혀 제외한다.
      return `
      <article class="pcard${isClosed && !isDraft ? ' is-closed' : ''}${isDaily ? ' is-dim' : ''}${isDraft ? ' pc-draft' : ''}${delMode ? ' pc-del' : ''}${picked ? ' pc-picked' : ''}"
           data-camp-id="${_esc(c.id)}" style="cursor:default">
        ${delOvl}
        <div class="pthumb${thumbCls}${overlay ? ' pt-hasovl' : ''}">${thumbInner}${overlay}</div>${tops}
        <div class="pbody">
          <h3 class="ptitle">${_esc(c.title || '(제목 없음)')}</h3>${sodHtml ? `
          <div class="pt-sodrow" style="margin:-2px 0 4px;line-height:1.3">${sodHtml}</div>` : ''}
          <div class="pmeta">${timeTxt ? `<span>${timeIcon} ${_esc(timeTxt)}</span>` : ''}<span class="pt-live">${isBlogCard ? '승인제' : '바로참여'}</span>${fee ? `<span class="pt-fee">💰 ${_esc(fee)}${_bfbAlpha(c, admin, fee)}</span>` : ''}</div>
          ${_pauseChip(c)}
          ${_photoChip(c)}
          ${gauge}
          ${_roundsLine(c)}
          ${_adminSpec(c)}
          ${_adminActions(c)}
        </div>
      </article>`;
    }
    // ★ 결정 432(L1): 초록 「바로참여」는 지금 바로 참여할 수 있는 카드(now==='join')에만 — 종료·오늘 마감·오픈 전·멈춤·재참여 대기엔 없다.
    //   블로그 「승인제」는 종류를 말하는 글자라 그대로. 관리자 카드는 종전 그대로.
    return `
      <article class="pcard${isClosed ? ' is-closed' : ''}${isDaily ? ' is-dim' : ''}" data-camp-id="${_esc(c.id)}"
           onclick="location.href='campaign.html?id=${encodeURIComponent(c.id)}'">
        <div class="pthumb${thumbCls}${overlay ? ' pt-hasovl' : ''}">${thumbInner}${overlay}${repurchaseSash}${editChip}${moChip}</div>${tops}
        <div class="pbody">
          <h3 class="ptitle"><a href="campaign.html?id=${encodeURIComponent(c.id)}" onclick="event.stopPropagation()">${_esc(c.title || '(제목 없음)')}</a></h3>
          ${c.nowRecruiting ? `<div class="pt-now" style="font-size:.74rem;font-weight:700;color:var(--rv-link,#1D4ED8);margin:-2px 0 4px">지금 모집: ${_esc(c.nowRecruiting)}</div>` : ''}
          <div class="pmeta">${timeTxt ? `<span>${timeIcon} ${_esc(timeTxt)}</span>` : ''}${isBlogCard ? '<span class="pt-live">승인제</span>' : (now === 'join' ? '<span class="pt-live">바로참여</span>' : '')}${fee ? `<span class="pt-fee">💰 ${_esc(fee)}${_bfbAlpha(c, admin, fee)}</span>` : ''}</div>
          ${_optChip(c)}
          ${gauge}
          ${footer}
        </div>
      </article>`;
  }

  /**
   * 리뷰어 목록 정렬 — **지금 참여할 수 있는 공고가 위로**.
   *
   * 오늘 마감된 카드가 진행 중인 카드 사이에 섞여 있으면 리뷰어가 목록을 훑다가
   * 참여 가능한 공고를 놓친다. 서버 정렬(별표 → 최신)은 그대로 두고 **그 안에서만**
   * 상태 등급으로 안정 정렬한다(같은 등급이면 서버가 준 순서 유지 = 별표 우선노출 보존).
   *
   * 등급 0 지금 참여 가능 / 1 곧 열림·잔여 대기 / 2 오늘 마감(내일 다시 오픈) / 3 완전 종료
   */
  // ★ 결정 259·432: 품절로 멈춘 공고·재참여 대기 공고는 지금 참여할 수 없다 — 오늘 마감과 같은 등급(2).
  //   영수증이 모두 나간 공고(「마감」)도 2 — 「잔여 대기 중」(1)과 가른다(결정 172 추기 7).
  //   등급 재료 = reviewerNow(카드의 띠·버튼과 같은 함수). open 은 reviewerNow 가 join/paused/repurchase_wait 로 나눈다.
  const _AVAIL_RANK = { open: 0, join: 0, preopen: 1, soft_full: 1, paused: 2, repurchase_wait: 2, receipt_full: 2, cutoff: 2, daily_done: 2, weekend_unpublished: 2, closed: 3 };
  function sortByAvailability(list) {
    return (list || [])
      .map((c, i) => { const k = reviewerNow(c); return { c, i, r: _AVAIL_RANK[k] != null ? _AVAIL_RANK[k] : 1 }; })
      .sort((a, b) => (a.r - b.r) || (a.i - b.i))   // 안정 정렬(원래 순서를 tie-break로)
      .map(x => x.c);
  }

  /**
   * Q&A 공고를 맨 앞으로(결정 321 변경 · 사용자 확정 2026-11-03 「탭 구분 없이 첫 번째로」) — 안정 분할이라
   * Q&A 끼리·나머지 끼리는 들어온 순서(= sortByAvailability 결과)를 그대로 둔다.
   * ★ 끝난 Q&A(「모집 종료」)는 앞으로 올리지 않는다 — 정렬이 맨 아래로 내린 자리를 지킨다(결정 172 추기 6).
   */
  function qnaFirst(list) {
    const arr = list || [];
    const front = c => !!c && c.work_kind === 'qna' && reviewerNow(c) !== 'closed';
    return arr.filter(front).concat(arr.filter(c => !front(c)));
  }

  /** 여러 카드를 2열 그리드로 감싼 HTML(호출부에서 partHtml 대신 사용 가능) */
  function gridHtml(list) {
    const parts = sortByAvailability((list || []).filter(c => c.participation_mode));
    if (!parts.length) return '';
    return '<div class="pcards-grid">' + parts.map(cardHtml).join('') + '</div>';
  }

  /** 목록 렌더: 참여형만 골라 2열 그리드로 그려넣음. 반환 = 그린 카드 수 */
  function renderInto(el, list, serverNowIso, onNeedRefresh) {
    _injectStyles();
    _closeMenu();   // 목록을 다시 그리면 열려 있던 [⋯] 메뉴는 닫는다(가리키던 카드가 사라진다)
    if (serverNowIso) setServerNow(serverNowIso);
    _onNeedRefresh = onNeedRefresh || null;
    const parts = sortByAvailability((list || []).filter(c => c.participation_mode));
    if (!el) return 0;
    el.innerHTML = parts.length ? '<div class="pcards-grid">' + parts.map(cardHtml).join('') + '</div>' : '';
    _ensureTicker();
    return parts.length;
  }

  /** 1초 틱: 모든 [data-camp-countdown] 갱신. 0 도달 시 onNeedRefresh 1회 호출(상태 전환 재조회) */
  function _ensureTicker() {
    if (_tickTimer) return;
    _tickTimer = setInterval(() => {
      const els = document.querySelectorAll('[data-camp-countdown]');
      if (!els.length) { clearInterval(_tickTimer); _tickTimer = null; return; }
      let hitZero = false;
      els.forEach(e => {
        const target = Date.parse(e.getAttribute('data-camp-countdown') || '');
        if (!Number.isFinite(target)) { e.textContent = '--:--:--'; return; }
        const remain = target - _now();
        e.textContent = _fmtCountdown(remain);
        if (remain <= 0 && !e._campZeroFired) { e._campZeroFired = true; hitZero = true; }
      });
      if (hitZero && typeof _onNeedRefresh === 'function') {
        // 서버 목록 5초 캐시 동안 preopen이 유지되면 재렌더→플래그 소실→재조회가 반복될 수 있어 5초 스로틀(N1)
        const nowMs = Date.now();
        if (!_ensureTicker._lastZeroRefresh || nowMs - _ensureTicker._lastZeroRefresh > 5000) {
          _ensureTicker._lastZeroRefresh = nowMs;
          try { _onNeedRefresh(); } catch (_) { /* noop */ }
        }
      }
    }, 1000);
  }

  /** 문자열 렌더 경로용: 카드 HTML을 직접 innerHTML 했을 때 카운트다운 틱 시작 */
  function startTicker(onNeedRefresh) {
    _injectStyles();
    if (onNeedRefresh) _onNeedRefresh = onNeedRefresh;
    _ensureTicker();
  }

  /* ═══ 관리자 인라인 수정 (index.html·recruit.html 공용) ═══
     admin_token(세션/로컬)이 있으면 카드 클릭 = 수정 모달(리뷰어 화면은 모달 내 [👁] 링크),
     없으면 기존처럼 campaign.html 이동. 저장은 기존 PUT /api/campaign/admin/:id
     (COALESCE 병합 — 모달에 없는 필드는 미전송=유지)라 관리자 대시보드와 같은 원장
     (recruit_campaigns)에 즉시 동기화. 서버 무변경.
     ★ review_fee/max_slots/sort_order는 서버가 미전송을 0으로 강제(`|| 0`)하므로
       로드값을 그대로 항상 전송해 0-덮어쓰기를 방지한다. */

  /** ★ 064: 진짜 관리자 토큰만(별표 우선노출용) — 스코프 토큰(rapp_camp_edit_token)은
   *  서버가 /flags 를 차단(PUT 끝앵커 격리)하므로 별표 버튼 자체를 안 보여준다(눌러도 403인 버튼 금지). */
  function _realAdminTok() {
    try { return sessionStorage.getItem('admin_token') || localStorage.getItem('admin_token') || ''; }
    catch (_) { return ''; }
  }

  function _adminTok() {
    try {
      // 관리자 페이지 토큰(admin_token) 또는 리뷰어 앱 공고수정 스코프 토큰(마스터 허용명단 발급)
      return sessionStorage.getItem('admin_token') || localStorage.getItem('admin_token')
        || sessionStorage.getItem('rapp_camp_edit_token') || '';
    } catch (_) { return ''; }
  }
  /** 관리자 페이지에서 발급된 **진짜 admin 토큰**만(리뷰어앱 스코프 토큰 제외).
   *  미리보기 엔드포인트(GET /api/campaign/admin/:id/preview)는 adminOrMaster 라우트라
   *  via:'reviewer_campaign' 토큰은 authMiddleware에서 403 — 스코프 편집자를 그리로 보내면
   *  "권한이 필요해요" 막다른 길이 되므로 진짜 관리자일 때만 미리보기로 연결한다. */
  function _fullAdminTok() {
    try {
      return sessionStorage.getItem('admin_token') || localStorage.getItem('admin_token') || '';
    } catch (_) { return ''; }
  }
  function _apiBase() {
    return (typeof API_BASE_URL !== 'undefined' && API_BASE_URL) ? API_BASE_URL : '';
  }
  /** 공고 관리 API 베이스 — 화면마다 도달 가능한 경로가 다르다(index-recruit.js `_campApi`와 같은 장치).
   *   · 관리자 대시보드 / 리뷰어 앱 : /api/campaign/admin  (adminOrMaster)
   *   · 리뷰웹시스템[3버전]        : /api/trackb/campaigns (내부인 + 편집명단, 같은 핸들러에 위임)
   *  두 네임스페이스는 경로 모양이 같아 베이스 문자열만 갈아끼우면 된다. */
  function _campAdminBase() {
    return (typeof window !== 'undefined' && window.CAMPAIGN_ADMIN_API) || '/api/campaign/admin';
  }
  function _flagsUrl(campId) {
    return _apiBase() + _campAdminBase() + '/' + encodeURIComponent(campId) + '/flags';
  }
  /** ★ 130 보관/보관 해제 — 끝난 공고를 목록에서 내린다(데이터는 그대로).
   *  ★★ 경로는 호스트가 재기준한다(`_campAdminBase` — togglePopular 와 같은 장치):
   *     리뷰웹시스템[3버전]의 인트라넷 SSO 토큰은 `/api/trackb/*` 로만 도달 가능하다.
   *  ★ 판정을 화면에서 다시 하지 않는다 — 살아 있는 참여가 있으면 **서버가 사유와 함께 거부**하고
   *    화면은 그 문장을 그대로 보여준다(막다른 길 금지).
   *  ★ 확인창은 되돌릴 수 있다는 사실까지 말한다(조용한 파괴로 오해하지 않게). */
  async function toggleArchive(campId, archived) {
    const tok = _adminTok();
    if (!tok) { _toast('권한이 없습니다.', true); return; }
    /* ★ 문구는 "무엇이 닫히는가"를 정확히 말한다(사용자 신고 2026-08-19): 종전 '참여가 닫힙니다'는
       **이미 참여한 리뷰어의 참여까지 끊기는 것**으로 읽혔다. 실제로 닫히는 것은 **새 참여 신청**뿐이고,
       리뷰 내역·리뷰 제출·리뷰비 입금 경로(search.service·reviewer.routes·payment.service·submit.routes)에는
       보관 필터가 **한 곳도 없다** — 이 문장이 그 사실을 그대로 말해야 한다. */
    const msg = archived
      ? '이 공고를 보관할까요?\n\n· 리뷰어 공고 목록에서 빠지고 새 참여 신청이 닫힙니다\n· 이미 참여한 리뷰어는 영향 없습니다 — 리뷰내역·리뷰제출·리뷰비 입금 모두 그대로 진행됩니다\n· [⋯] → [↩ 보관 해제]로 언제든 되돌릴 수 있습니다'
      : '보관을 해제할까요?\n\n공고 상태(게시/임시저장/마감)대로 목록에 다시 나타납니다.';
    if (typeof window !== 'undefined' && window.confirm && !window.confirm(msg)) return;
    try {
      const res = await fetch(_apiBase() + _campAdminBase() + '/' + encodeURIComponent(campId) + '/archive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + tok },
        body: JSON.stringify({ archived: archived === true }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok || !j.ok) throw new Error(j.error || 'HTTP ' + res.status);
      _toast(archived ? '보관했습니다 — [📦 보관함]에서 볼 수 있어요.' : '보관을 해제했습니다.');
      if (typeof window.loadRecruitList === 'function') await window.loadRecruitList();
      else if (typeof window.loadRecruitPreview === 'function') await window.loadRecruitPreview();
    } catch (e) {
      _toast(_ccFail(archived ? '보관하지 못했습니다' : '보관을 해제하지 못했습니다', e), true);
    }
  }

  // 결정 472: 실패 문장은 api.js apiFailText 한 벌(「앞말 — 쉬운 이유 (원래 코드)」) — 없으면(검사 샌드박스 등) 「앞말 — 원문」
  function _ccFail(p, src, fb) {
    if (typeof apiFailText === 'function') return apiFailText(p, src, fb);
    var m = src == null ? '' : (typeof src === 'string' ? src : (src.message || src.error || '')); m = m || fb || '';
    return p ? p + (m ? ' — ' + m : '') : String(m);
  }
  // 결정 472: 실패 alert 도 작업보드 오류 창으로 — 없는 화면은 종전 alert
  function _ccErr(m) { if (typeof window !== 'undefined' && typeof window.toastErr === 'function') return window.toastErr(String(m == null ? '' : m)); alert(m); }
  function _toast(msg, isErr) {
    _injectStyles();
    // 결정 469: 직원 작업보드에 실려 있으면 실패는 그 화면의 오류 창 한 벌로([확인]을 눌러야 닫힘)
    if (isErr && typeof window !== 'undefined' && typeof window.toastErr === 'function') { window.toastErr(String(msg == null ? '' : msg)); return; }
    const t = document.createElement('div');
    t.className = 'cae-toast' + (isErr ? ' err' : '');
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 2600);
  }

  function _onCardClick(ev, id) {
    if (_adminTok()) {
      ev.preventDefault(); ev.stopPropagation();
      openAdminEdit(id);
      return;
    }
    location.href = 'campaign.html?id=' + encodeURIComponent(id);
  }

  let _caeLoaded = null; // { id, max_slots, sort_order } — 0-덮어쓰기 방지용 원본 보존

  function _caeEl() {
    _injectStyles();
    let ovl = document.getElementById('caeOvl');
    if (ovl) return ovl;
    ovl = document.createElement('div');
    ovl.id = 'caeOvl';
    ovl.className = 'cae-ovl';
    ovl.innerHTML = `
      <div class="cae-box">
        <h3>✏️ 공고 수정 <span style="flex:1"></span>
          <a id="caeViewLink" href="#" target="_blank" style="font-size:.7rem;font-weight:800;color:var(--rv-link,#1b64da);text-decoration:none">👁 리뷰어 화면</a></h3>
        <label class="cae-lb">공고 제목</label>
        <input id="cae_title" class="cae-in" type="text">
        <div class="cae-g2">
          <div><label class="cae-lb">상태</label>
            <select id="cae_status" class="cae-in">
              <option value="draft">임시저장</option>
              <option value="active">모집중</option>
              <option value="closed">마감</option>
            </select></div>
          <div><label class="cae-lb">배송 형태</label>
            <select id="cae_delivery" class="cae-in">
              <option value="">선택 안 함</option>
              <option value="실배송">실배송</option>
              <option value="빈박스">빈박스</option>
              <option value="택배발송대행">택배발송대행</option>
              <option value="직접배송(가구 등)">직접배송(가구 등)</option>
              <option value="회수">회수</option>
              <option value="혼합">혼합</option>
            </select></div>
        </div>
        <div class="cae-g2">
          <div><label class="cae-lb">리뷰비(원)</label><input id="cae_fee" class="cae-in" type="number" min="0" step="100"></div>
          <div><label class="cae-lb">시간 표기(텍스트)</label><input id="cae_time_range" class="cae-in" type="text" placeholder="예: 14~16시 · 자율주문"></div>
        </div>
        <div id="cae_window_row">
          <div class="cae-g2">
            <div><label class="cae-lb">구매시간 시작</label><input id="cae_ws" class="cae-in" type="time"></div>
            <div><label class="cae-lb">구매시간 종료</label><input id="cae_we" class="cae-in" type="time"></div>
          </div>
          <div class="cae-note">비워 두면 기존 설정 유지</div>
        </div>
        <div id="cae_window_auto" class="cae-note" style="display:none;color:#0ca678;font-weight:700">⏱ 자율주문(시간 표기에 "자유/자율" 포함) — 구매시간 지정이 필요 없습니다.</div>
        <div class="cae-g2">
          <div><label class="cae-lb">하루 진행 인원</label><input id="cae_daily" class="cae-in" type="number" min="0"></div>
          <div><label class="cae-lb">총 모집(0=무제한)</label><input id="cae_total" class="cae-in" type="number" min="0"></div>
        </div>
        <!-- ★ 098 이월 반영(자동/보류) — 허용명단 리뷰어(스코프 토큰)도 변경 가능(확정 ③).
             반영(보류분 열기)은 관리자 전용 API 라 여기서는 설정만 바꾼다(안내 문구가 말한다). -->
        <label class="cae-lb">이월 반영</label>
        <input id="cae_carry_mode" type="hidden" value="auto">
        <div style="display:inline-flex;border:1px solid #cbd5e1;border-radius:9px;overflow:hidden">
          <button type="button" id="cae_carry_auto" onclick="CampCards._caeCarry('auto')" style="border:0;background:var(--rv-ink,#2563EB);color:#fff;padding:6px 12px;font-size:.72rem;font-weight:700;cursor:pointer">자동 반영 (기본)</button>
          <button type="button" id="cae_carry_hold" onclick="CampCards._caeCarry('hold')" style="border:0;background:#fff;color:#64748B;padding:6px 12px;font-size:.72rem;font-weight:700;cursor:pointer">보류 후 수동 반영</button>
        </div>
        <div id="cae_carry_note" class="cae-note" style="display:none;color:var(--rv-link,#5B21B6)">⏸ 보류 = 미달분을 자동으로 얹지 않고 쌓아둡니다. 보류분 반영은 관리자 화면(카드 ⏸ 칩·[📅 인원])에서만 가능합니다 — 물량은 사라지지 않습니다(총량까지 계속 모집). ※ 시트 일정 공고는 정원을 시트가 정해 이 설정이 적용되지 않습니다.</div>
        <label class="cae-lb">랜딩(상품) URL</label>
        <div style="display:flex;gap:6px">
          <input id="cae_landing" class="cae-in" type="text" style="flex:1;min-width:0" placeholder="https://">
          <button type="button" id="caeProdFetch" class="cae-btn gho" style="white-space:nowrap" title="이 URL에서 상품명·가격·썸네일 자동 가져오기 (쿠팡은 봇차단으로 자동 불가)">가져오기</button>
          <button type="button" id="caeLandingOpen" class="cae-btn gho" style="white-space:nowrap" title="상품 페이지를 새 탭에서 열기 — 이미지 우클릭 → 이미지 주소 복사 후 아래 썸네일에 붙여넣기">바로가기</button>
        </div>
        <div class="cae-note">[가져오기]: 상품명·썸네일 자동 채움(쿠팡 외 몰). 쿠팡은 봇차단이라 썸네일은 페이지 열어 이미지주소 붙여넣기·수동입력.</div>
        <label class="cae-lb">썸네일 URL <span style="font-weight:400;color:#9CA3AF">(비우면 제거)</span></label>
        <input id="cae_thumb" class="cae-in" type="text" placeholder="상품 이미지 주소(coupangcdn 등) 붙여넣기">
        <div id="cae_thumb_prevwrap" style="display:none;margin-top:8px;text-align:center;background:#F3F4F6;border-radius:10px;padding:12px">
          <img id="cae_thumb_prev" alt="썸네일 미리보기" style="max-width:100%;max-height:200px;border-radius:8px;border:1px solid #E5E7EB;object-fit:contain">
        </div>
        <!-- 연결된 유입가이드 미리보기(읽기전용) — 관리자가 어떤 가이드가 걸려 있는지 육안 확인.
             실제 리뷰어 화면과 같은 공용 렌더러(js/campaign-workdetail.js)를 쓴다. -->
        <div id="cae_wd_sec" style="display:none;margin-top:14px;border-top:1px dashed #E5E7EB;padding-top:12px">
          <div class="cae-lb" style="display:flex;align-items:center;gap:6px">
            🧭 연결된 작업내용 <span style="font-weight:400;color:#9CA3AF">— 리뷰어가 참여 후 보는 내용(읽기전용)</span>
          </div>
          <div id="cae_wd_cards" style="max-height:340px;overflow-y:auto;background:var(--rv-paper,#F0F2FA);border-radius:12px;padding:10px;margin-top:6px"></div>
        </div>
        <div id="cae_wd_none" class="cae-note" style="display:none">연결된 작업내용이 없습니다 — 관리자 대시보드 → 캠페인 탭에서 등록할 수 있어요.</div>
        <div class="cae-note">채널·모집내용·작업내용 등 전체 항목 수정은 관리자 대시보드 → 캠페인 탭에서</div>
        <div style="display:flex;gap:8px;margin-top:14px">
          <button type="button" id="caeSave" class="cae-btn pri">저장</button>
          <button type="button" id="caeClose" class="cae-btn gho">닫기</button>
        </div>
      </div>`;
    // ★ 바깥 클릭으로는 닫히지 않음 — [닫기] 버튼으로만 닫는다(실수 닫힘 방지, 요구사항)
    ovl.querySelector('#caeClose').addEventListener('click', () => ovl.remove());
    ovl.querySelector('#caeSave').addEventListener('click', _caeSave);
    ovl.querySelector('#caeLandingOpen').addEventListener('click', () => {
      const u = _caeV('cae_landing').trim();
      if (/^https?:\/\//i.test(u)) window.open(u, '_blank', 'noopener');
      else _toast('열 수 있는 상품 URL이 없습니다.', true);
    });
    ovl.querySelector('#cae_thumb').addEventListener('input', _caeSyncPreview);
    ovl.querySelector('#cae_time_range').addEventListener('input', _caeToggleWindow);
    ovl.querySelector('#caeProdFetch').addEventListener('click', _caeFetchProduct);
    document.body.appendChild(ovl);
    return ovl;
  }

  function _caeV(id) { const el = document.getElementById(id); return el ? el.value : ''; }
  /**
   * 연결된 작업내용(유입가이드 등) 읽기전용 미리보기.
   * 실제 리뷰어 화면과 같은 공용 렌더러를 써서, 관리자가 "리뷰어에게 무엇이 보이는지"를
   * 그대로 확인할 수 있다. 응답에 work_detail이 없으면(리뷰어앱 스코프 토큰은 축약뷰라
   * 미포함) 조용히 안내만 — 저장 동작에는 영향 없음.
   */
  function _caeRenderWorkDetail(data) {
    const sec = document.getElementById('cae_wd_sec');
    const none = document.getElementById('cae_wd_none');
    const box = document.getElementById('cae_wd_cards');
    if (!sec || !box || !none) return;
    let wd = data && data.work_detail;
    if (typeof wd === 'string') { try { wd = JSON.parse(wd); } catch (_) { wd = null; } }
    const has = wd && (wd.productLines || wd.inflowGuideHtml || wd.reviewGuide || wd.specialNotes);
    if (!has || !window.CampWorkDetail) {
      sec.style.display = 'none';
      if (!window.CampWorkDetail) { none.style.display = 'none'; return; }
      // 응답에 필드 자체가 없음 = 권한 축약뷰 또는 구버전 백엔드 / 필드는 있는데 비었음 = 진짜 미등록.
      // 두 경우를 구분해야 "등록했는데 왜 안 보이지?"를 헛다리 짚지 않는다.
      none.textContent = (data && data.work_detail === undefined)
        ? '작업내용을 불러올 수 없습니다 — 권한이 제한된 계정이거나 서버가 갱신 중일 수 있어요.'
        : '연결된 작업내용이 없습니다 — 관리자 대시보드 → 캠페인 탭에서 등록할 수 있어요.';
      none.style.display = '';
      return;
    }
    none.style.display = 'none';
    sec.style.display = '';
    window.CampWorkDetail.renderInto(box, {
      workDetail: wd,
      landingUrl: data.landing_url || '',
      inflowType: '',
    }, { showOption: false, apiBase: _apiBase() });
  }

  function _caeSyncPreview() {
    const url = _caeV('cae_thumb').trim();
    const img = document.getElementById('cae_thumb_prev');
    const wrap = document.getElementById('cae_thumb_prevwrap');
    if (!img) return;
    if (url) { img.src = url; if (wrap) wrap.style.display = ''; }
    else if (wrap) { wrap.style.display = 'none'; }
  }
  // 시간 표기에 "자유/자율"이 포함되면 구매시간 시작/종료 입력 숨김(자율주문)
  function _caeIsAutoOrder() { return /자유|자율/.test(_caeV('cae_time_range')); }
  function _caeToggleWindow() {
    const auto = _caeIsAutoOrder();
    const row = document.getElementById('cae_window_row');
    const note = document.getElementById('cae_window_auto');
    if (row) row.style.display = auto ? 'none' : '';
    if (note) note.style.display = auto ? '' : 'none';
  }

  // 랜딩(상품) URL에서 상품명·가격·썸네일 자동 수집(쿠팡 외 몰). 쿠팡은 봇차단이라 hint 안내.
  //   상품명 → 공고 제목, 썸네일 → 썸네일 URL 자동 채움. 가격은 저장 항목이 없어 참고용(토스트).
  async function _caeFetchProduct() {
    const url = _caeV('cae_landing').trim();
    if (!url) { _toast('랜딩(상품) URL을 입력하세요.', true); return; }
    if (!/^https?:\/\//i.test(url)) { _toast('http(s):// 로 시작하는 URL을 입력하세요.', true); return; }
    _toast('상품 정보 가져오는 중...');
    try {
      const r = await fetch(_apiBase() + '/api/product/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + _adminTok() },
        body: JSON.stringify({ url }),
      });
      if (r.status === 401 || r.status === 403) { _toast('권한이 없거나 로그인이 만료되었습니다.', true); return; }
      const j = await r.json();
      const has = j && (j.name || j.price || j.thumbnail);
      if (j && j.ok && has) {
        if (j.name) document.getElementById('cae_title').value = j.name;
        if (j.thumbnail) { document.getElementById('cae_thumb').value = j.thumbnail; _caeSyncPreview(); }
        _toast('상품정보를 가져왔습니다' + (j.price ? ' (가격 ' + j.price + ' · 참고용)' : '') + '. [저장]으로 반영하세요.');
      } else {
        _toast((j && j.hint) || '상품 정보를 가져오지 못했습니다. 수동 입력하세요.', true);
      }
    } catch (e) { _toast(_ccFail('가져오기 실패', e), true); }
  }

  async function openAdminEdit(id) {
    const tok = _adminTok();
    if (!tok) return;
    let data = null;
    try {
      const r = await fetch(_apiBase() + '/api/campaign/' + encodeURIComponent(id), {
        headers: { 'Authorization': 'Bearer ' + tok },
      });
      const j = await r.json();
      if (!r.ok || !j.ok) throw new Error(j.error || '조회 실패');
      data = j.data;
    } catch (e) {
      _toast(_ccFail('공고 조회 실패', e), true);
      return;
    }
    // 공개 화이트리스트 응답(sort_order 없음) = 토큰 만료/무효 — 부분 프리필로 저장하면 오염되므로 차단
    if (!data || data.sort_order === undefined) {
      _toast('관리자 로그인이 만료되었습니다. /admin에서 다시 로그인해 주세요.', true);
      return;
    }
    _caeLoaded = { id: data.id, max_slots: data.max_slots || 0, sort_order: data.sort_order || 0 };
    const ovl = _caeEl();
    /* 👁 리뷰어 화면 — 관리자면 **미리보기 모드**로 연다(마감·오픈전 공고도 참여 전 → 작업가이드 →
       제출완료 전 과정 확인 가능. 일반 링크로 가면 마감 공고는 잠금 화면만 보인다).
       토큰은 프래그먼트(#tok=)로만 전달 — 서버 로그·Referer 미유출, 도착 즉시 주소창에서 제거된다.
       스코프 편집자는 preview 엔드포인트에 도달할 수 없으므로 기존 일반 링크 유지. */
    const _pvTok = _fullAdminTok();
    const _viewLink = ovl.querySelector('#caeViewLink');
    _viewLink.href = 'campaign.html?id=' + encodeURIComponent(data.id)
      + (_pvTok ? '&preview=1#tok=' + encodeURIComponent(_pvTok) : '');
    _viewLink.textContent = _pvTok ? '👁 리뷰어 화면 (미리보기)' : '👁 리뷰어 화면';
    _viewLink.title = _pvTok
      ? '마감된 공고도 리뷰어가 보는 전 과정을 확인할 수 있어요(읽기 전용 — 참여·제출은 차단)'
      : '리뷰어가 보는 공고 화면을 새 탭에서 엽니다';
    document.getElementById('cae_title').value = data.title || '';
    document.getElementById('cae_status').value = ['draft', 'active', 'closed'].includes(data.status) ? data.status : 'draft';
    document.getElementById('cae_delivery').value = data.delivery_type || '';
    document.getElementById('cae_fee').value = data.review_fee != null ? data.review_fee : '';
    document.getElementById('cae_time_range').value = data.time_range || '';
    document.getElementById('cae_ws').value = (data.window_start || '').slice(0, 5);
    document.getElementById('cae_we').value = (data.window_end || '').slice(0, 5);
    document.getElementById('cae_daily').value = data.daily_limit != null ? data.daily_limit : '';
    document.getElementById('cae_total').value = data.recruit_total != null ? data.recruit_total : '';
    document.getElementById('cae_landing').value = data.landing_url || '';
    document.getElementById('cae_thumb').value = data.thumbnail_url || '';
    _caeCarry(data.carry_mode === 'hold' ? 'hold' : 'auto', { silent: true });   // 098 프리필
    _caeSyncPreview();
    _caeRenderWorkDetail(data);
    _caeToggleWindow();
  }


  /* ⏸ 098 이월 반영 세그먼트(인라인 수정) — 보류를 직접 고른 순간에만 안내를 펼친다 */
  function _caeCarry(mode, opts) {
    const m = mode === 'hold' ? 'hold' : 'auto';
    const hid = document.getElementById('cae_carry_mode');
    if (hid) hid.value = m;
    const a = document.getElementById('cae_carry_auto');
    const h = document.getElementById('cae_carry_hold');
    if (a && h) {
      a.style.background = m === 'auto' ? 'var(--rv-ink,#2563EB)' : '#fff';
      a.style.color = m === 'auto' ? '#fff' : '#64748B';
      h.style.background = m === 'hold' ? 'var(--rv-ink,#7C3AED)' : '#fff';
      h.style.color = m === 'hold' ? '#fff' : '#64748B';
    }
    const note = document.getElementById('cae_carry_note');
    if (note) note.style.display = (m === 'hold' && !(opts && opts.silent)) ? '' : 'none';
  }

  async function _caeSave() {
    if (!_caeLoaded) return;
    const title = _caeV('cae_title').trim();
    if (!title) { _toast('공고 제목을 입력해주세요.', true); return; }
    const auto = _caeIsAutoOrder();  // 시간 표기에 자유/자율 → 자율주문(구매시간 비움)
    const payload = {
      title,
      status: _caeV('cae_status'),
      delivery_type: _caeV('cae_delivery'),
      review_fee: Number(_caeV('cae_fee')) || 0,
      time_range: _caeV('cae_time_range').trim(),
      max_slots: _caeLoaded.max_slots,     // 서버 `|| 0` 강제 필드 — 로드값 그대로 재전송(0-덮어쓰기 방지)
      sort_order: _caeLoaded.sort_order,
      thumbnail_url: _caeV('cae_thumb').trim(),
      landing_url: _caeV('cae_landing').trim(),
      // 자율주문이면 구매시간 명시적 비움(clear), 아니면 입력값(빈값=서버가 현재값 유지)
      auto_order: auto,
      window_start: auto ? null : (_caeV('cae_ws') || null),
      window_end: auto ? null : (_caeV('cae_we') || null),
      daily_limit: _caeV('cae_daily') === '' ? null : Number(_caeV('cae_daily')) || 0,
      recruit_total: _caeV('cae_total') === '' ? null : Number(_caeV('cae_total')) || 0,
      // ⏸ 098: 세그먼트 UI 가 있는 이 화면은 항상 명시 전송('auto'|'hold')
      carry_mode: _caeV('cae_carry_mode') === 'hold' ? 'hold' : 'auto',
    };
    const btn = document.getElementById('caeSave');
    btn.disabled = true; btn.textContent = '저장 중...';
    try {
      const r = await fetch(_apiBase() + '/api/campaign/admin/' + encodeURIComponent(_caeLoaded.id), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + _adminTok() },
        body: JSON.stringify(payload),
      });
      const j = await r.json();
      if (r.status === 401 || r.status === 403) throw new Error('관리자 로그인이 만료되었거나 권한이 없습니다. /admin에서 다시 로그인해 주세요.');
      if (!r.ok || !j.ok) throw new Error(j.error || '저장 실패');
      // ★ 저장해도 팝업은 유지 — [닫기] 버튼으로만 닫는다(요구사항). 목록만 갱신.
      _toast('저장되었습니다 — 관리자 대시보드와 동기화 완료. [닫기]로 닫으세요.');
      if (typeof _onNeedRefresh === 'function') { try { _onNeedRefresh(); } catch (_) { /* noop */ } }
    } catch (e) {
      _toast(_ccFail('저장 실패', e), true);
    } finally {
      btn.disabled = false; btn.textContent = '저장';
    }
  }

  /** ★ 인기상품 ON/OFF — POST /flags(adminOrMaster) 후 목록 재렌더.
   *  진짜 admin_token 전용(_realAdminTok — 스코프 토큰은 서버 403이라 버튼 미노출과 짝).
   *  성공 시: 홈이면 loadRecruitPreview() 재호출(서버가 /list 캐시를 즉시 무효화해 새 순서 반영),
   *  로더가 없는 화면(campaign.html 상세 등)은 버튼 상태만 제자리 갱신.
   *  ★★ 경로는 호스트가 재기준한다(`window.CAMPAIGN_ADMIN_API` — index-recruit.js `_campApi`와 같은 장치):
   *     리뷰웹시스템[3버전]은 인트라넷 SSO 토큰(`via:'intranet'`)을 쓰는데 그 토큰은 authMiddleware에서
   *     `/api/trackb/*` 로만 도달 가능하므로, 여기서 `/api/campaign/admin/...` 을 하드코딩하면
   *     인기 설정만 403("인트라넷 연동 계정은 …Track B…에서만")으로 죽는다. 전역 미설정 = 종전 경로. */
  async function togglePopular(campId, on) {
    const tok = _realAdminTok();
    if (!tok) return;
    // ON/OFF만 저장한다. 일반 모집 제출완료 이력으로 서버가 참여권을 판정한다.
    try {
      const res = await fetch(_flagsUrl(campId), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + tok },
        body: JSON.stringify({ popular: on === true }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok || !j.ok) throw new Error(j.error || 'HTTP ' + res.status);
      if (typeof window.updateRecruitPopularity === 'function' && window.updateRecruitPopularity(campId, on === true)) {
        // 관리자 모집공고: 목록 재요청 없이 해당 카드만 즉시 반영
      } else if (typeof window.loadRecruitPreview === 'function') {
        await window.loadRecruitPreview();   // 홈: 인기 상태 재렌더
      } else {
        // 상세 등 로더 없는 화면: 버튼만 제자리 갱신
        document.querySelectorAll('.pcard[data-camp-id="' + (window.CSS && CSS.escape ? CSS.escape(campId) : campId) + '"] .pt-pop-toggle')
          .forEach(b => { b.classList.toggle('on', on === true); b.textContent = on ? '🔥 ON' : '🔥 OFF'; });
      }
    } catch (e) {
      _ccErr(_ccFail('인기 설정 실패', e));
    }
  }

  /* ═══════════════════════════════════════════════════════════
     🧾 외부모집 수동제출 — 진입점 공용 배선

     카톡으로 모집한 외부 리뷰어의 구매양식을 관리자가 대리 제출한다. 실제 화면은
     `js/manual-order.js`의 공용 모달 하나(ManualOrder)이고, 여기서는 **연결 탭 문맥만**
     넘긴다. 문맥을 진입점마다 따로 구하면 화면마다 다른 탭에 쓰는 사고가 나므로
     단일 렌더러(cardHtml)가 캐시하고 여기서만 읽는다.

     ⚠ 리뷰어 홈의 공개 목록 응답에는 linked_* 가 없다(공개 화이트리스트 제외).
       그래서 캐시가 비면 관리자 조회(GET /api/campaign/:id — admin JWT면 전체 행)로 보충한다.
     ═══════════════════════════════════════════════════════════ */
  const _moCtx = {};

  function _cacheMoCtx(c) {
    if (!c || !c.id) return;
    const prev = _moCtx[String(c.id)] || {};
    const sheetId = c.linked_sheet_id || prev.sheetId || '';
    const tabName = c.linked_tab_name || prev.tabName || '';
    _moCtx[String(c.id)] = {
      sheetId, tabName,
      gid: c.linked_tab_gid || prev.gid || '',
      title: c.title || prev.title || '',
      // 정원 차감은 참여형에서만 의미가 있다 — 레거시 공고에 campaignId를 넘기면
      // 서버가 '참여형 아님'으로 건너뛰며 경고만 남기므로 애초에 안 넘긴다.
      participation: c.participation_mode === true || prev.participation === true,
    };
  }

  /** 연결 탭 문맥 보충 — 캐시에 없으면 관리자 조회로 채운다(수동제출·작업보드 바로가기 공용).
   *  ★ 화면마다 도달 가능한 경로가 다르다: 리뷰웹시스템[3버전]은 `/api/trackb/campaigns/:id`,
   *    관리자 대시보드는 공개 `/api/campaign/:id` + admin JWT(그 경로가 admin 이면 전체 행을 준다).
   *    `_campAdminBase()+'/'+id` 를 무조건 쓰면 admin 호스트엔 GET /admin/:id 가 없어 404 다. */
  async function _ensureCampCtx(id, tok) {
    let ctx = _moCtx[String(id)];
    if (ctx && ctx.sheetId && ctx.tabName) return ctx;
    const base = (typeof window !== 'undefined' && window.CAMPAIGN_ADMIN_API) || '';
    const url = base ? (base + '/' + encodeURIComponent(id))
                     : (_apiBase() + '/api/campaign/' + encodeURIComponent(id));
    try {
      const r = await fetch(url, { headers: { 'Authorization': 'Bearer ' + tok } });
      const j = await r.json();
      const row = j && j.ok && (j.data || j.campaign);
      if (row) { _cacheMoCtx(row); ctx = _moCtx[String(id)]; }
    } catch (_) { /* 호출부 안내로 수렴 */ }
    return ctx;
  }

  /** 작업보드를 새 탭으로 — 리뷰어 로그의 딥링크(`#go=`)와 **같은 방식**(신규 엔드포인트 0).
   *  ★★ `window.open` 은 **await 앞에서** 부른다 — 비동기 뒤에 열면 브라우저가 팝업으로 막는다
   *    (폴더 바로가기에서 실측한 규율). 문맥을 못 구하면 열어 둔 창을 닫고 사유를 말한다.
   *  ★ 토큰을 프래그먼트로 함께 넘긴다: 새 탭은 sessionStorage 를 물려받지 못해 로그인 화면으로
   *    떨어진다. 권한 확대가 아니다 — 새 탭도 서버 스코프 검증(canAccessTab)을 그대로 거친다. */
  async function openWorkdesk(id) {
    const tok = _realAdminTok();
    if (!tok) { alert('작업보드는 관리자 로그인이 필요합니다.'); return; }
    // ★★ 미리 여는 창에는 'noopener' 를 쓰지 않는다 — 그 옵션은 **핸들을 null 로 돌려주므로**
    //   주소를 넣지 못하고 빈 탭 + 진짜 탭이 **두 개** 열린다(실브라우저 실측). 대신 주소를 넣은
    //   직후 opener 를 끊어 같은 보호를 얻는다.
    let w = null;
    try { w = window.open('', '_blank'); } catch (_) { w = null; }
    const ctx = await _ensureCampCtx(id, tok);
    if (!ctx || !ctx.sheetId || !ctx.tabName) {
      try { if (w) w.close(); } catch (_) {}
      alert('이 공고에 연결된 작업표가 없어 작업보드를 열 수 없습니다.');
      return;
    }
    const payload = { s: ctx.sheetId, t: ctx.tabName, g: ctx.gid || '' };
    let url;
    try { url = new URL('workdesk.html', location.href).href; }
    catch (_) { url = 'workdesk.html'; }
    url += '#go=' + encodeURIComponent(JSON.stringify(payload)) + '&sso=' + encodeURIComponent(tok);
    if (w) {
      try { w.opener = null; } catch (_) {}
      try { w.location.replace(url); return; } catch (_) {}
    }
    window.open(url, '_blank', 'noopener');   // 팝업이 막힌 경우의 폴백
  }

  /** 공고 id로 외부모집 수동제출 모달 열기(카드 칩·로그 팝업 공용) */
  async function openManualOrder(id) {
    if (!window.ManualOrder) { _ccErr('수동제출 모듈을 불러오지 못했습니다 — 새로고침해 주세요.'); return; }
    const tok = _realAdminTok();
    if (!tok) { alert('관리자 로그인이 필요합니다.'); return; }
    // 공개 목록 응답엔 연결 탭이 없다 → 관리자 조회로 보충(작업보드 바로가기와 같은 헬퍼)
    const ctx = await _ensureCampCtx(id, tok);
    if (!ctx || !ctx.sheetId || !ctx.tabName) {
      alert('이 공고에 연결된 작업 탭이 없어 수동제출을 열 수 없습니다.\n공고 수정에서 연결 탭을 먼저 지정해 주세요.');
      return;
    }
    window.ManualOrder.open({
      sheetId: ctx.sheetId, tabName: ctx.tabName, gid: ctx.gid,
      campaignId: ctx.participation ? id : null,
      title: ctx.title || ctx.tabName,
    });
  }

  window.CampCards = { kst: _kst, renderInto, cardHtml, sourceOrderDeletedHtml: _sourceOrderDeletedHtml, seedThumbs, gridHtml, _thumbMiss, _thumbOk, _more, _closeMenu, showHelp, toggleArchive, setServerNow, startTicker, _fmtCountdown, _fmtHM, _fmtOpenLabel, _fmtMD, serverNow: _now, _onCardClick, openAdminEdit, togglePopular, openManualOrder, openWorkdesk, sortByAvailability, qnaFirst, initChipMarquee: _initChipMarquee, needsFieldCleanup: _campNeedsFieldCleanup, _caeCarry, reviewerNow };
})();
